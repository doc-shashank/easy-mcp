'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { createTestRegistry, createTempDir, writeFiles } = require('../helpers/workspace');
const { assertRejectsCode, assertWithinBudget } = require('../helpers/assertions');
const { startTestServer } = require('../helpers/server');
const { formatCallSummary } = require('../../server/tools');
const { extractFileOutline, findEnclosingOutlineSymbol } = require('../../server/tools/shared/fs-helpers');

describe('agent-turn-saving tooling upgrades and bug fixes', () => {
  it('findBraceBlockEnd handles Rust lifetimes and JS quote regexes accurately', () => {
    const rsSrc = [
      "pub fn borrow<'a>(input: &'a str) -> &'a str {",
      "    let trimmed = input.trim();",
      "    trimmed",
      "}",
      "",
      "pub fn second() -> usize {",
      "    42",
      "}"
    ].join('\n');
    const rsOut = extractFileOutline(rsSrc, '/tmp/lib.rs', Infinity);
    assert.equal(rsOut.entries.length, 2);
    assert.equal(rsOut.entries[0].name, 'borrow');
    assert.equal(rsOut.entries[0].startLine, 1);
    assert.equal(rsOut.entries[0].endLine, 4);
    assert.equal(rsOut.entries[1].name, 'second');
    assert.equal(rsOut.entries[1].startLine, 6);
    assert.equal(rsOut.entries[1].endLine, 8);

    const enc = findEnclosingOutlineSymbol(rsSrc, '/tmp/lib.rs', 2);
    assert.equal(enc?.name, 'borrow');
    assert.equal(enc?.startLine, 1);
    assert.equal(enc?.endLine, 4);

    const jsSrc = [
      'function parseQuote(s) {',
      '  const m = s.match(/[\'"]/);',
      '  return m ? m[0] : "";',
      '}',
      'function after() {',
      '  return 1;',
      '}'
    ].join('\n');
    const jsOut = extractFileOutline(jsSrc, '/tmp/a.js', Infinity);
    assert.equal(jsOut.entries[0].name, 'parseQuote');
    assert.equal(jsOut.entries[0].endLine, 4);
    assert.equal(jsOut.entries[1].name, 'after');
    assert.equal(jsOut.entries[1].startLine, 5);
  });

  it('background_job(status) defaults wait_ms to 10s when running and supports wait_ms: 0 for instant check', async (t) => {
    const { registry } = createTestRegistry(t, { disableShell: false });
    const fastExit = await registry.callToolDetailed('background_job', {
      action: 'start',
      command: `"${process.execPath}" -e "setTimeout(() => { console.log('WAIT_DEFAULT_DONE'); process.exit(0); }, 250)"`
    });
    const jobId = fastExit.meta.id;
    assert.ok(jobId);

    // Omitting wait_ms waits automatically and returns exited in a single call
    const st = await registry.callToolDetailed('background_job', { action: 'status', id: jobId });
    assert.equal(st.meta.status, 'exited');
    assert.equal(st.meta.exitCode, 0);
    assert.match(st.text, /WAIT_DEFAULT_DONE/);
    assert.equal(typeof st.meta.waitedMs, 'number');

    // Explicit wait_ms: 0 returns immediately on a long-running job
    const slowJob = await registry.callToolDetailed('background_job', {
      action: 'start',
      command: `"${process.execPath}" -e "setTimeout(() => {}, 8000)"`
    });
    const t0 = Date.now();
    const inst = await registry.callToolDetailed('background_job', {
      action: 'status',
      id: slowJob.meta.id,
      wait_ms: 0
    });
    assert.ok(Date.now() - t0 < 2000, 'wait_ms: 0 should return immediately');
    assert.equal(inst.meta.status, 'running');
    assert.equal(inst.meta.waitedMs, undefined);
    await registry.callTool('background_job', { action: 'stop', id: slowJob.meta.id });
  });

  it('read_file supports multi-slice ranges and symbols with mutual exclusion and 60 KB budget', async (t) => {
    const src = [
      'function alpha() {',
      '  return "ALPHA_VAL";',
      '}',
      '',
      'function beta() {',
      '  return "BETA_VAL";',
      '}',
      '',
      'function gamma() {',
      '  return "GAMMA_VAL";',
      '}'
    ].join('\n');
    const { registry } = createTestRegistry(t, { files: { 'mod.js': src } });

    const byRanges = await registry.callToolDetailed('read_file', {
      path: 'mod.js',
      ranges: [{ start_line: 1, end_line: 3 }, { symbol: 'gamma' }]
    });
    assert.equal(byRanges.isError, false);
    assert.match(byRanges.text, /ALPHA_VAL/);
    assert.match(byRanges.text, /GAMMA_VAL/);
    assert.doesNotMatch(byRanges.text, /BETA_VAL/);
    assert.equal(byRanges.meta.sliceCount, 2);

    const bySymbols = await registry.callToolDetailed('read_file', {
      path: 'mod.js',
      symbols: ['alpha', 'beta']
    });
    assert.equal(bySymbols.isError, false);
    assert.match(bySymbols.text, /ALPHA_VAL/);
    assert.match(bySymbols.text, /BETA_VAL/);
    assert.equal(bySymbols.meta.sliceCount, 2);

    await assertRejectsCode(
      () => registry.callTool('read_file', { path: 'mod.js', start_line: 1, ranges: [{ start_line: 1, end_line: 2 }] }),
      'VALIDATION_ERROR'
    );
    await assertRejectsCode(
      () => registry.callTool('read_file', { path: 'mod.js', ranges: [{ start_line: 1, end_line: 2 }], symbols: ['alpha'] }),
      'VALIDATION_ERROR'
    );
  });

  it('file_outline supports batch paths, query filtering past symbol 200, and Secret Guard isolation', async (t) => {
    const manyFns = [];
    for (let i = 1; i <= 215; i++) {
      manyFns.push(`function fn_${i}() { return ${i}; }`);
    }
    manyFns.push('function targetLateSymbol() { return "FOUND_LATE"; }');

    const { registry } = createTestRegistry(t, {
      files: {
        'many.js': manyFns.join('\n'),
        'small.js': 'function helperOne() { return 1; }\nfunction targetSmall() { return 2; }\n',
        '.env': 'SECRET_KEY=topsecret\n'
      }
    });

    // Single file query finds symbol #216 past the 200-symbol cap
    const qSingle = await registry.callToolDetailed('file_outline', {
      path: 'many.js',
      query: 'targetLate'
    });
    assert.equal(qSingle.isError, false);
    assert.match(qSingle.text, /targetLateSymbol/);
    assert.equal(qSingle.meta.symbolCount, 1);

    // Batch paths + query + Secret Guard partial error isolation
    const qBatch = await registry.callToolDetailed('file_outline', {
      paths: ['many.js', 'small.js', '.env'],
      query: 'target'
    });
    assert.equal(qBatch.isError, false);
    assert.match(qBatch.text, /targetLateSymbol/);
    assert.match(qBatch.text, /targetSmall/);
    assert.match(qBatch.text, /\[error\]/);
    assert.equal(qBatch.meta.partialErrors, 1);
    assert.deepEqual(qBatch.meta.paths, ['many.js', 'small.js']);

    await assertRejectsCode(
      () => registry.callTool('file_outline', { path: 'small.js', paths: ['many.js'] }),
      'VALIDATION_ERROR'
    );
    await assertRejectsCode(
      () => registry.callTool('file_outline', {}),
      'VALIDATION_ERROR'
    );
  });

  it('search_files supports context_lines up to 15, include_symbol, expand_symbol, and meta.matchedPaths', async (t) => {
    const lines = [];
    for (let i = 1; i <= 12; i++) lines.push(`// header ${i}`);
    lines.push('function computeInvoice(x) {');
    lines.push('  const rate = 2;');
    lines.push('  return x * rate + MAGIC_NEEDLE;');
    lines.push('}');
    for (let i = 1; i <= 12; i++) lines.push(`// footer ${i}`);

    const { registry } = createTestRegistry(t, {
      files: {
        'billing.js': lines.join('\n') + '\n',
        'other.js': 'const ref = MAGIC_NEEDLE;\n'
      }
    });

    const ctxRes = await registry.callToolDetailed('search_files', {
      query: 'MAGIC_NEEDLE',
      context_lines: 12
    });
    assert.equal(ctxRes.isError, false);
    assert.match(ctxRes.text, /header 3/);
    assert.match(ctxRes.text, /footer 10/);
    assert.ok(Array.isArray(ctxRes.meta.matchedPaths));
    assert.ok(ctxRes.meta.matchedPaths.includes('billing.js'));

    const incSym = await registry.callToolDetailed('search_files', {
      query: 'MAGIC_NEEDLE',
      include_symbol: true
    });
    assert.equal(incSym.isError, false);
    assert.match(incSym.text, /\[in computeInvoice \(L13-L16\)\]/);

    const expSym = await registry.callToolDetailed('search_files', {
      query: 'MAGIC_NEEDLE',
      expand_symbol: true
    });
    assert.equal(expSym.isError, false);
    assert.match(expSym.text, /--- computeInvoice \(L13-L16\) ---/);
    assert.match(expSym.text, /14\|  const rate = 2;/);
    assertWithinBudget(expSym.text, 25000);

    await assertRejectsCode(
      () => registry.callTool('search_files', { query: 'MAGIC_NEEDLE', files_only: true, expand_symbol: true }),
      'VALIDATION_ERROR'
    );
    await assertRejectsCode(
      () => registry.callTool('search_files', { query: 'MAGIC_NEEDLE', context_lines: 16 }),
      'VALIDATION_ERROR'
    );
  });

  it('project_summary supports subdirectory/@alias path, inline scripts, and Read-Only-aware presets', async (t) => {
    const extraDir = createTempDir(t, 'emcp-sum-extra-');
    writeFiles(extraDir, {
      'package.json': JSON.stringify({
        name: 'extra-pkg',
        scripts: { build: 'tsc -b', test: 'node --test' }
      }, null, 2),
      'index.js': 'console.log(1);\n'
    });

    const { registry } = createTestRegistry(t, {
      readOnly: true,
      extraRoots: [{ alias: 'libs', path: extraDir, readOnly: true }],
      presets: {
        ro_check: { argv: ['node', '-v'], readOnly: true, description: 'Read-only check' },
        rw_deploy: { argv: ['node', '-e', '1'], readOnly: false, description: 'Write deploy' }
      },
      files: {
        'packages/web/package.json': JSON.stringify({
          name: 'web-app',
          scripts: { dev: 'vite', lint: 'eslint .' }
        }, null, 2),
        'packages/web/app.js': 'export const ok = true;\n'
      }
    });

    const subSum = await registry.callToolDetailed('project_summary', { path: 'packages/web' });
    assert.equal(subSum.isError, false);
    assert.match(subSum.text, /scope: packages\/web/);
    assert.match(subSum.text, /Scripts \(package\.json\):/);
    assert.match(subSum.text, /- dev: vite/);
    assert.match(subSum.text, /ro_check \[read-only\]/);
    assert.doesNotMatch(subSum.text, /rw_deploy/);

    const aliasSum = await registry.callToolDetailed('project_summary', { path: '@libs' });
    assert.equal(aliasSum.isError, false);
    assert.match(aliasSum.text, /- build: tsc -b/);
  });

  it('edit_file and edit_files support symbol scoping, CRLF preservation, dry_run, and continue_on_error', async (t) => {
    const crlfSrc = [
      'function first() {',
      '  return 1;',
      '}',
      '',
      'function second() {',
      '  return 1;',
      '}'
    ].join('\r\n') + '\r\n';

    const { registry, dir: rootDir } = createTestRegistry(t, {
      files: {
        'dup.js': crlfSrc,
        'good.js': 'const a = 1;\n',
        'bad.js': 'const b = 2;\n'
      }
    });

    // dry_run does not modify disk or poison subsequent real edit
    const dryRes = await registry.callToolDetailed('edit_files', {
      path: 'dup.js',
      edits: [{ symbol: 'second', old_text: 'return 1;', new_text: 'return 2;' }],
      dry_run: true
    });
    assert.equal(dryRes.isError, false);
    assert.equal(dryRes.meta.dryRun, true);
    assert.match(dryRes.text, /\[DRY RUN/);
    assert.match(dryRes.text, /-  return 1;/);
    assert.match(dryRes.text, /\+  return 2;/);
    assert.equal(fs.readFileSync(path.join(rootDir, 'dup.js'), 'utf8'), crlfSrc);

    // Real symbol-scoped edit modifies ONLY second() and preserves CRLF
    const realRes = await registry.callToolDetailed('edit_files', {
      path: 'dup.js',
      edits: [{ symbol: 'second', old_text: 'return 1;', new_text: 'return 2;' }]
    });
    assert.equal(realRes.isError, false);
    const updatedDup = fs.readFileSync(path.join(rootDir, 'dup.js'), 'utf8');
    assert.ok(updatedDup.includes('function first() {\r\n  return 1;\r\n}'));
    assert.ok(updatedDup.includes('function second() {\r\n  return 2;\r\n}'));

    // edit_files continue_on_error writes good.js and reports bad.js
    const partialRes = await registry.callToolDetailed('edit_files', {
      continue_on_error: true,
      edits: [
        { path: 'good.js', old_text: 'const a = 1;', new_text: 'const a = 10;' },
        { path: 'bad.js', old_text: 'const DOES_NOT_EXIST = 999;', new_text: 'const x = 1;' }
      ]
    });
    assert.equal(partialRes.isError, false);
    assert.equal(partialRes.meta.partialErrors, 1);
    assert.deepEqual(partialRes.meta.failedFiles, ['bad.js']);
    assert.match(partialRes.text, /\[Failed files \(1\)\]/);
    assert.equal(fs.readFileSync(path.join(rootDir, 'good.js'), 'utf8'), 'const a = 10;\n');
    assert.equal(fs.readFileSync(path.join(rootDir, 'bad.js'), 'utf8'), 'const b = 2;\n');
  });

  it('replace_in_files supports literal $-safe replace, regex capture replace, dry_run, fail-closed max_files, and unified Undo', async (t) => {
    const { registry, dir: rootDir, snapshots, getLastCallId } = createTestRegistry(t, {
      files: {
        'a.js': 'const price = OLD_PRICE;\r\n',
        'b.js': 'const other = OLD_PRICE;\n',
        'c.js': 'const third = OLD_PRICE;\n',
        '.env': 'OLD_PRICE=secret\n'
      }
    });

    // Rejects multiline queries (must use edit_files)
    await assertRejectsCode(
      () => registry.callTool('replace_in_files', { query: 'line1\nline2', replacement: 'x' }),
      'VALIDATION_ERROR'
    );

    // Fail-closed when matched files > max_files
    await assertRejectsCode(
      () => registry.callTool('replace_in_files', { query: 'OLD_PRICE', replacement: '$100', max_files: 2 }),
      'MAX_FILES_EXCEEDED'
    );
    assert.equal(fs.readFileSync(path.join(rootDir, 'a.js'), 'utf8'), 'const price = OLD_PRICE;\r\n');

    // dry_run previews up to max_files without writing
    const dryRep = await registry.callToolDetailed('replace_in_files', {
      query: 'OLD_PRICE',
      replacement: '$100',
      max_files: 2,
      dry_run: true
    });
    assert.equal(dryRep.isError, false);
    assert.equal(dryRep.meta.dryRun, true);
    assert.match(dryRep.text, /\[DRY RUN/);
    assert.equal(fs.readFileSync(path.join(rootDir, 'a.js'), 'utf8'), 'const price = OLD_PRICE;\r\n');

    // Literal replace preserves $100 verbatim, preserves CRLF on a.js, skips .env
    const litRep = await registry.callToolDetailed('replace_in_files', {
      query: 'OLD_PRICE',
      replacement: '$100 ($&)'
    });
    assert.equal(litRep.isError, false);
    assert.equal(litRep.meta.fileCount, 3);
    assert.equal(litRep.meta.replacements, 3);
    assert.equal(fs.readFileSync(path.join(rootDir, 'a.js'), 'utf8'), 'const price = $100 ($&);\r\n');
    assert.equal(fs.readFileSync(path.join(rootDir, 'b.js'), 'utf8'), 'const other = $100 ($&);\n');
    assert.equal(fs.readFileSync(path.join(rootDir, '.env'), 'utf8'), 'OLD_PRICE=secret\n');

    // Unified 1-click Undo restores all 3 files
    const rev = await snapshots.revertCallSnapshotAsync(getLastCallId());
    assert.equal(rev.revertedCount, 3);
    assert.equal(fs.readFileSync(path.join(rootDir, 'a.js'), 'utf8'), 'const price = OLD_PRICE;\r\n');
    assert.equal(fs.readFileSync(path.join(rootDir, 'b.js'), 'utf8'), 'const other = OLD_PRICE;\n');

    // Regex replace with capture group $1
    const rxRep = await registry.callToolDetailed('replace_in_files', {
      query: 'const (\\w+) = OLD_PRICE;',
      replacement: 'let $1 = NEW_PRICE;',
      regex: true
    });
    assert.equal(rxRep.isError, false);
    assert.equal(fs.readFileSync(path.join(rootDir, 'b.js'), 'utf8'), 'let other = NEW_PRICE;\n');
  });

  it('batch and batch_read support run_if conditionals and typed from_step piping', async (t) => {
    const { registry } = createTestRegistry(t, {
      files: {
        'src/one.js': 'function alphaPipe() { return "PIPE_TOKEN"; }\n',
        'src/two.js': 'function betaPipe() { return "PIPE_TOKEN"; }\n'
      }
    });

    // Typed from_step piping in batch_read: search_files -> read_files & find_files -> file_outline
    const piped = await registry.callToolDetailed('batch_read', {
      calls: [
        { id: 's1', tool: 'search_files', arguments: { query: 'PIPE_TOKEN', files_only: true } },
        { id: 'r1', tool: 'read_files', from_step: 's1', max_paths: 5 },
        { id: 'f1', tool: 'find_files', arguments: { pattern: '*.js', path: 'src' } },
        { id: 'o1', tool: 'file_outline', from_step: 'f1' }
      ]
    });
    assert.equal(piped.isError, false);
    assert.equal(piped.meta.okCount, 4);
    assert.match(piped.text, /alphaPipe/);
    assert.match(piped.text, /betaPipe/);

    // Empty-match from_step skips cleanly instead of erroring
    const emptyPipe = await registry.callToolDetailed('batch_read', {
      calls: [
        { id: 's0', tool: 'search_files', arguments: { query: 'NO_SUCH_TOKEN_XYZ' } },
        { id: 'r0', tool: 'read_files', from_step: 's0' }
      ]
    });
    assert.equal(emptyPipe.isError, false);
    assert.equal(emptyPipe.meta.okCount, 1);
    assert.equal(emptyPipe.meta.skippedCount, 1);
    assert.match(emptyPipe.text, /no paths from step "s0"/);

    // run_if: "on_error" runs even after stop_on_error is triggered; "on_success" skips; "always" runs
    const condBatch = await registry.callToolDetailed('batch', {
      stop_on_error: true,
      calls: [
        { id: 'fail', tool: 'read_file', arguments: { path: 'missing_file.js' } },
        { id: 'skip_ok', tool: 'read_file', arguments: { path: 'src/one.js' }, run_if: 'on_success' },
        { id: 'diag', tool: 'find_files', arguments: { pattern: '*.js' }, run_if: 'on_error' },
        { id: 'cleanup', tool: 'get_file_info', arguments: { path: 'src/one.js' }, run_if: 'always' }
      ]
    });
    assert.equal(condBatch.meta.failedCount, 1);
    assert.equal(condBatch.meta.skippedCount, 1);
    assert.equal(condBatch.meta.okCount, 2);
    assert.equal(condBatch.meta.steps[1].skipped, true);
    assert.equal(condBatch.meta.steps[2].ok, true);
    assert.equal(condBatch.meta.steps[3].ok, true);

    // Pass-2 static rejections for invalid from_step
    await assertRejectsCode(
      () => registry.callTool('batch_read', {
        calls: [
          { id: 'r', tool: 'read_files', from_step: 'later' },
          { id: 'later', tool: 'find_files', arguments: { pattern: '*.js' } }
        ]
      }),
      'VALIDATION_ERROR'
    );
    await assertRejectsCode(
      () => registry.callTool('batch_read', {
        calls: [
          { id: 's', tool: 'search_files', arguments: { query: 'PIPE_TOKEN' } },
          { id: 'r', tool: 'read_files', from_step: 's', arguments: { paths: ['src/one.js'] } }
        ]
      }),
      'VALIDATION_ERROR'
    );
  });

  it('write_files formatSummary uses Wrote on overwrite and initialize reflects 20s detach guidance', async (t) => {
    assert.equal(formatCallSummary('write_files', { files: [{ path: 'a.js' }] }, { files: [{ path: 'a.js', created: false, lines: 5 }] }), 'Wrote a.js +5');
    assert.equal(formatCallSummary('write_files', { files: [{ path: 'a.js' }] }, { files: [{ path: 'a.js', created: true, lines: 5 }] }), 'Created a.js +5');

    const app = await startTestServer(t, { files: { 'hello.txt': 'hi\n' } });
    const init = await app.mcp('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
    assert.equal(init.status, 200);
    const instr = init.data?.result?.instructions || '';
    assert.match(instr, /default 20s, max 25s/);
    assert.match(instr, /wait_ms: 25000/);
    assert.match(instr, /run_if: "on_error"/);
  });
});
