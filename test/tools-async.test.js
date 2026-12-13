'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { createPathGuard } = require('../server/security');
const { createSnapshotStore } = require('../server/snapshots');
const { DEFAULT_DETACH_AFTER_MS, createToolRegistry, sliceCommandOutput, findClosestRegion } = require('../server/tools');

function setupWorkspace(t, { disableShell = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-async-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); } catch {}
  });

  let seq = 0;
  const pathGuard = createPathGuard({
    getProjectRoot: () => dir,
    isSkipJail: () => false,
    isDisableShell: () => disableShell,
    isProtectSecrets: () => true
  });
  const snapshots = createSnapshotStore({
    pathGuard,
    getProjectRoot: () => dir,
    pushServerLog: () => {}
  });
  const registry = createToolRegistry({
    pathGuard,
    snapshots,
    getProjectRoot: () => dir,
    setProjectAsync: async () => dir,
    isReadOnly: () => false,
    isDisableShell: () => disableShell,
    isSkipJail: () => false,
    isProtectSecrets: () => true,
    getDisabledTools: () => new Set(),
    loadPresets: () => ({}),
    nextCallId: () => ++seq,
    onCallStarted: () => {},
    onCallCompleted: () => {}
  });

  return { dir, snapshots, registry };
}

test('async file tools, directory traversal, search secret skipping, and snapshot revert', async (t) => {
  const { dir, snapshots, registry } = setupWorkspace(t);

  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { test: 'node --test' } }));
  fs.writeFileSync(path.join(dir, '.env'), 'FIND_ME_SECRET=12345\n');

  // write_file
  const w1 = await registry.callTool('write_file', { path: 'src/a.js', content: 'const x = 1;\n// FIND_ME_SECRET\n' });
  assert.match(w1, /Created src\/a\.js/);

  // write_files
  const w2 = await registry.callTool('write_files', {
    files: [
      { path: 'src/b.js', content: 'export const b = 2;\n' },
      { path: 'src/nested/c.js', content: 'export const c = 3;\n' }
    ]
  });
  assert.match(w2, /Created src\/b\.js/);
  assert.match(w2, /Created src\/nested\/c\.js/);

  // edit_file + snapshot revert + conflict handling + surrounding context snippet
  const e1 = await registry.callTool('edit_file', { path: 'src/a.js', old_text: 'const x = 1;', new_text: 'const x = 99;' });
  assert.match(e1, /Edited src\/a\.js/);
  assert.match(e1, /1\|const x = 99;/);
  assert.match(e1, /2\|\/\/ FIND_ME_SECRET/);
  assert.match(fs.readFileSync(path.join(dir, 'src/a.js'), 'utf8'), /const x = 99;/);

  // Normal revert works for call #3 (edit_file)
  const rev1 = await snapshots.revertCallSnapshotAsync(3, false);
  assert.equal(rev1.callId, 3);
  assert.match(fs.readFileSync(path.join(dir, 'src/a.js'), 'utf8'), /const x = 1;/);

  // Conflict detection on call #1 revert
  await registry.callTool('write_file', { path: 'conflict.txt', content: 'v1\n' });
  const c4 = await registry.callTool('edit_file', { path: 'conflict.txt', old_text: 'v1', new_text: 'v2' });
  assert.match(c4, /Edited/);
  fs.writeFileSync(path.join(dir, 'conflict.txt'), 'external_change\n');
  await assert.rejects(snapshots.revertCallSnapshotAsync(5, false), /modified after call/);
  const forced = await snapshots.revertCallSnapshotAsync(5, true);
  assert.equal(forced.callId, 5);
  assert.equal(fs.readFileSync(path.join(dir, 'conflict.txt'), 'utf8'), 'v1\n');

  // move_file + delete_file
  await registry.callTool('move_file', { from: 'conflict.txt', to: 'moved.txt' });
  assert.equal(fs.existsSync(path.join(dir, 'moved.txt')), true);
  await registry.callTool('delete_file', { path: 'moved.txt' });
  assert.equal(fs.existsSync(path.join(dir, 'moved.txt')), false);

  // list_directory depth 1 and depth 3
  const list1 = await registry.callTool('list_directory', { path: '.', depth: 1 });
  assert.match(list1, /src\//);
  const list3 = await registry.callTool('list_directory', { path: '.', depth: 3 });
  assert.match(list3, /nested\//);
  assert.match(list3, /c\.js/);

  // project_summary
  const summary = await registry.callTool('project_summary', {});
  assert.match(summary, /Node\.js \(package\.json\): demo@1\.0\.0/);

  // search_files skips .env and reports note
  const search = await registry.callTool('search_files', { query: 'FIND_ME_SECRET' });
  assert.match(search, /src\/a\.js/);
  assert.doesNotMatch(search, /=12345/);
  assert.match(search, /skipped 1 protected secret file/);

  // Regression (Bug 2): recursive .git guard blocks moving a parent folder containing a nested .git dir
  fs.mkdirSync(path.join(dir, 'vendor_repo', 'sub', '.git'), { recursive: true });
  await assert.rejects(
    registry.callTool('move_file', { from: 'vendor_repo', to: 'vendor_renamed' }),
    /\.git internals/
  );

  // Regression (Bug 6): .gitignore ** glob matches across nested directories
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored_tree/**\n');
  fs.mkdirSync(path.join(dir, 'ignored_tree', 'deep', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'ignored_tree', 'deep', 'nested', 'skip.js'), 'const NEEDLE_GITIGNORE = 1;\n');
  const giSearch = await registry.callTool('search_files', { query: 'NEEDLE_GITIGNORE' });
  assert.doesNotMatch(giSearch, /skip\.js/);

  // Regression (Bug 7): edit_file Pass 1 preserves CRLF when single-line old_text is replaced with multiline new_text
  fs.writeFileSync(path.join(dir, 'crlf.txt'), 'line1\r\nline2\r\nline3\r\n');
  await registry.callTool('edit_file', { path: 'crlf.txt', old_text: 'line2', new_text: 'line2a\nline2b' });
  assert.equal(fs.readFileSync(path.join(dir, 'crlf.txt'), 'utf8'), 'line1\r\nline2a\r\nline2b\r\nline3\r\n');

  // Regression (Bug 8): read_files handles start_line > total cleanly without inverted range or spurious error
  const rfPastEnd = await registry.callTool('read_files', {
    ranges: [
      { path: 'crlf.txt', start_line: 100 },
      { path: 'crlf.txt', start_line: 100, end_line: 120 }
    ]
  });
  assert.match(rfPastEnd, /requested start_line 100 is past end of file/);
  assert.doesNotMatch(rfPastEnd, /100-99/);

  // Regression (Bug 9): write_files rejects directory target up front without mutating earlier files
  fs.mkdirSync(path.join(dir, 'a_dir'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'atomic_check.txt'), 'original\n');
  await assert.rejects(
    registry.callTool('write_files', {
      files: [
        { path: 'atomic_check.txt', content: 'mutated\n' },
        { path: 'a_dir', content: 'cannot overwrite dir\n' }
      ]
    }),
    /directory/i
  );
  assert.equal(fs.readFileSync(path.join(dir, 'atomic_check.txt'), 'utf8'), 'original\n');

  // Regression (Bug 14): search_files rejects catastrophic-backtracking regex
  await assert.rejects(
    registry.callTool('search_files', { query: '(a+)+$', regex: true }),
    /Unsafe regex/
  );

  // Regression (Bug 18c): edit_file rejects mutually exclusive mode params
  await assert.rejects(
    registry.callTool('edit_file', { path: 'crlf.txt', old_text: 'line1', start_line: 1, new_text: 'x' }),
    /Cannot combine old_text/
  );
  await assert.rejects(
    registry.callTool('edit_file', { path: 'crlf.txt', insert_after_line: 1, start_line: 1, new_text: 'x' }),
    /Cannot combine insert_after_line/
  );

  // Tool schema quality: every tool has a title in toolList() and every parameter has a description
  for (const t of registry.TOOLS) {
    const props = t.inputSchema && t.inputSchema.properties;
    if (props && typeof props === 'object') {
      for (const [k, spec] of Object.entries(props)) {
        assert.ok(spec && typeof spec.description === 'string' && spec.description.trim().length > 0, `Missing description for ${t.name}.${k}`);
      }
    }
  }
  for (const entry of registry.toolList()) {
    assert.ok(typeof entry.title === 'string' && entry.title.trim().length > 0, `Missing title in toolList() for ${entry.name}`);
  }

  // Auto-detach default is 10s (10000ms) across constant and tool schemas
  assert.equal(DEFAULT_DETACH_AFTER_MS, 10000);
  for (const toolName of ['execute_command', 'run_preset']) {
    const tool = registry.TOOLS.find(t => t.name === toolName);
    assert.ok(tool, `Missing tool ${toolName}`);
    assert.match(tool.description, /default 10s/);
    assert.match(tool.inputSchema.properties.detach_after_ms.description, /default 10000/);
  }
});

test('search_files uses fast backend (rg or git-grep) inside a git repo while enforcing Secret Guard', async (t) => {
  const { dir, registry } = setupWorkspace(t);
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');

  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'hello.js'), 'const alpha = 1;\nconst FIND_FAST_TOKEN = 42;\nconst omega = 2;\n');
  fs.writeFileSync(path.join(dir, '.env'), 'FIND_FAST_TOKEN=super_secret_value\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored_out/**\n');
  fs.mkdirSync(path.join(dir, 'ignored_out', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'ignored_out', 'sub', 'skip.js'), 'const FIND_FAST_TOKEN = 0;\n');
  git('add', 'src/hello.js', '.gitignore');
  git('commit', '-m', 'init');

  const res = await registry.callToolDetailed('search_files', { query: 'FIND_FAST_TOKEN', context_lines: 1 });
  assert.ok(res.meta && (res.meta.backend === 'rg' || res.meta.backend === 'git-grep'), `Expected fast backend, got ${res.meta?.backend}`);
  assert.match(res.text, /=== src\/hello\.js ===/);
  assert.match(res.text, /1- const alpha = 1;/);
  assert.match(res.text, /2: const FIND_FAST_TOKEN = 42;/);
  assert.match(res.text, /3- const omega = 2;/);
  assert.doesNotMatch(res.text, /super_secret_value/);
  assert.doesNotMatch(res.text, /skip\.js/);
  assert.match(res.text, /skipped 1 protected secret file/);
});

test('search_files and git support submodules while enforcing Secret Guard, per-file caps, and offset pagination', async (t) => {
  const { dir, registry } = setupWorkspace(t);
  const subSrc = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-subsrc-'));
  t.after(() => fs.rmSync(subSrc, { recursive: true, force: true }));

  const runGitIn = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  runGitIn(subSrc, 'init');
  runGitIn(subSrc, 'config', 'user.email', 'test@example.com');
  runGitIn(subSrc, 'config', 'user.name', 'Test User');
  fs.writeFileSync(path.join(subSrc, 'subfile.js'), 'const SUB_NEEDLE = 101;\n');
  runGitIn(subSrc, 'add', 'subfile.js');
  runGitIn(subSrc, 'commit', '-m', 'sub init');

  runGitIn(dir, 'init');
  runGitIn(dir, 'config', 'user.email', 'test@example.com');
  runGitIn(dir, 'config', 'user.name', 'Test User');
  fs.writeFileSync(path.join(dir, 'root.js'), 'const SUB_NEEDLE = 1;\n');
  runGitIn(dir, 'add', 'root.js');
  runGitIn(dir, 'commit', '-m', 'root init');
  runGitIn(dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', subSrc, 'modules/sub');
  runGitIn(dir, 'commit', '-m', 'add submodule');

  // Put a secret file inside the submodule
  fs.writeFileSync(path.join(dir, 'modules', 'sub', '.env'), 'SUB_NEEDLE=secret_in_sub\n');

  // Root-level search finds both root.js and submodule file, skipping submodule .env
  const rootSearch = await registry.callToolDetailed('search_files', { query: 'SUB_NEEDLE' });
  assert.match(rootSearch.text, /root\.js/);
  assert.match(rootSearch.text, /modules\/sub\/subfile\.js/);
  assert.doesNotMatch(rootSearch.text, /secret_in_sub/);

  // Scoped search inside submodule works
  const subSearch = await registry.callToolDetailed('search_files', { query: 'SUB_NEEDLE', path: 'modules/sub' });
  assert.match(subSearch.text, /modules\/sub\/subfile\.js/);
  assert.doesNotMatch(subSearch.text, /secret_in_sub/);

  // git with repo_path operates on the submodule and still enforces Secret Guard + Jail
  fs.writeFileSync(path.join(dir, 'modules', 'sub', 'subfile.js'), 'const SUB_NEEDLE = 202;\n');
  const subStatus = await registry.callTool('git', { action: 'status', repo_path: 'modules/sub' });
  assert.match(subStatus, /subfile\.js/);
  const subDiff = await registry.callTool('git', { action: 'diff', repo_path: 'modules/sub' });
  assert.match(subDiff, /202/);
  const subLog = await registry.callTool('git', { action: 'log', repo_path: 'modules/sub', limit: 5 });
  assert.match(subLog, /sub init/);
  await assert.rejects(
    registry.callTool('git', { action: 'diff', repo_path: 'modules/sub', path: '.env' }),
    /Secret Guard/
  );
  await assert.rejects(
    registry.callTool('git', { action: 'diff', repo_path: 'modules/sub', path: '../root.js' }),
    /escapes repository/
  );

  // Per-file cap + offset pagination prevent starvation across files
  const manyLines = Array.from({ length: 30 }, (_, i) => `const PAGINATE_HIT_${i} = ${i};`).join('\n') + '\n';
  fs.writeFileSync(path.join(dir, 'z_file1.js'), manyLines);
  fs.writeFileSync(path.join(dir, 'z_file2.js'), manyLines);
  const page1 = await registry.callToolDetailed('search_files', {
    query: 'PAGINATE_HIT_',
    max_matches_per_file: 2,
    offset: 0
  });
  assert.match(page1.text, /z_file1\.js/);
  assert.match(page1.text, /z_file2\.js/);
  assert.match(page1.text, /\+28 more matches/);
  const page2 = await registry.callToolDetailed('search_files', {
    query: 'PAGINATE_HIT_',
    max_matches_per_file: 2,
    offset: 1
  });
  assert.match(page2.text, /skipped first 1 matching file\(s\) via offset/);
});

test('CRLF preservation, edit_files atomicity/rollback/revert, read_files partial errors, IDF closest region, and diagnostic slicing', async (t) => {
  const { dir, snapshots, registry } = setupWorkspace(t);

  // write_file & write_files preserve CRLF when overwriting existing CRLF files
  fs.writeFileSync(path.join(dir, 'win.txt'), 'a\r\nb\r\n');
  fs.writeFileSync(path.join(dir, 'win2.txt'), 'c\r\nd\r\n');
  await registry.callTool('write_file', { path: 'win.txt', content: 'x\ny\n' });
  assert.equal(fs.readFileSync(path.join(dir, 'win.txt'), 'utf8'), 'x\r\ny\r\n');
  await registry.callTool('write_files', {
    files: [
      { path: 'win.txt', content: 'p\nq\n' },
      { path: 'win2.txt', content: 'r\ns\n' }
    ]
  });
  assert.equal(fs.readFileSync(path.join(dir, 'win.txt'), 'utf8'), 'p\r\nq\r\n');
  assert.equal(fs.readFileSync(path.join(dir, 'win2.txt'), 'utf8'), 'r\r\ns\r\n');

  // edit_files atomically updates multiple files (preserving EOL) and reverts via snapshots
  fs.writeFileSync(path.join(dir, 'lf.txt'), 'one\ntwo\n');
  const efRes = await registry.callToolDetailed('edit_files', {
    edits: [
      { path: 'win.txt', old_text: 'p', new_text: 'p1\np2' },
      { path: 'lf.txt', old_text: 'two', new_text: 'two_updated' }
    ]
  });
  assert.equal(fs.readFileSync(path.join(dir, 'win.txt'), 'utf8'), 'p1\r\np2\r\nq\r\n');
  assert.equal(fs.readFileSync(path.join(dir, 'lf.txt'), 'utf8'), 'one\ntwo_updated\n');
  assert.equal(efRes.meta.files.length, 2);

  // edit_files rolls back / does not write any file if a later edit fails
  await assert.rejects(
    registry.callTool('edit_files', {
      edits: [
        { path: 'win.txt', old_text: 'p1', new_text: 'SHOULD_NOT_LAND' },
        { path: 'lf.txt', old_text: 'DOES_NOT_EXIST', new_text: 'x' }
      ]
    }),
    /old_text not found/
  );
  assert.equal(fs.readFileSync(path.join(dir, 'win.txt'), 'utf8'), 'p1\r\np2\r\nq\r\n');

  // Snapshot revert restores both files from edit_files (call #3)
  await snapshots.revertCallSnapshotAsync(3, false);
  assert.equal(fs.readFileSync(path.join(dir, 'win.txt'), 'utf8'), 'p\r\nq\r\n');
  assert.equal(fs.readFileSync(path.join(dir, 'lf.txt'), 'utf8'), 'one\ntwo\n');

  // read_files partial failure returns isError: false, total failure returns isError: true
  const rfPartial = await registry.callToolDetailed('read_files', { paths: ['lf.txt', 'nope1.txt', 'nope2.txt'] });
  assert.equal(rfPartial.isError, false);
  assert.match(rfPartial.text, /read_files: 1 succeeded, 2 failed/);
  assert.match(rfPartial.text, /1\|one/);
  assert.match(rfPartial.text, /\[error\]/);
  const rfAllFail = await registry.callToolDetailed('read_files', { paths: ['nope1.txt', 'nope2.txt'] });
  assert.equal(rfAllFail.isError, true);

  // findClosestRegion prefers rare identifier lines over boilerplate & returns null on zero meaningful match
  const bigLines = [];
  for (let i = 0; i < 40; i++) {
    bigLines.push('const value = true;');
    bigLines.push('{');
    bigLines.push('  return;');
    bigLines.push('}');
  }
  bigLines.push('function computeUniqueSpectrogramDelta(bins) {', '  return bins.length;', '}');
  const bigText = bigLines.join('\n');
  const hitRegion = findClosestRegion(bigText, 'function computeUniqueSpectrogramDelta(bins) {\n  return 0;\n}');
  assert.ok(hitRegion);
  assert.match(hitRegion.snippet, /computeUniqueSpectrogramDelta/);
  const noRegion = findClosestRegion(bigText, '{\n  totallyMissingIdentifierXYZ();\n}');
  assert.equal(noRegion, null);

  // sliceCommandOutput preserves middle compiler/test error lines
  const headPad = Array.from({ length: 120 }, (_, i) => `Build step ${i}: compiling normal file_${i}.cs...`).join('\n');
  const midErr = '\nsrc/Parser.cs(42,10): error CS1002: ; expected\nsrc/App.ts(10,5): error TS2322: Type string is not assignable.\n';
  const tailPad = Array.from({ length: 300 }, (_, i) => `Tail summary line ${i}: copying output artifact_${i}.dll...`).join('\n');
  const sliced = sliceCommandOutput(headPad + midErr + tailPad, 16000);
  assert.match(sliced, /extracted 2 error\/failure diagnostic line\(s\) from middle/);
  assert.match(sliced, /error CS1002/);
  assert.match(sliced, /error TS2322/);
});

test('shell rate limiting, background_job list metadata/active_only, and PowerShell quoting', async (t) => {
  const { registry } = setupWorkspace(t, { disableShell: false });

  // Launch a slow background job and verify 500ms / 2000ms running-command guards
  const cmdSlow = `"${process.execPath}" -e "setTimeout(()=>{}, 3000)"`;
  const j1 = await registry.callToolDetailed('background_job', { action: 'start', command: cmdSlow });
  const jobId = j1.meta.id;
  t.after(async () => {
    try { await registry.callTool('background_job', { action: 'stop', id: jobId }); } catch {}
  });

  // Same command while running coalesces gracefully to the active jobId
  const coalescedSame = await registry.callToolDetailed('execute_command', { command: cmdSlow });
  assert.equal(coalescedSame.isError, false);
  assert.match(coalescedSame.text, /\[Coalesced: exact same command is already running as job#\d+/);
  assert.equal(coalescedSame.meta.jobId, jobId);
  // Different command within 500ms is rejected
  await assert.rejects(
    registry.callTool('execute_command', { command: `"${process.execPath}" -e "console.log(1)"` }),
    /Rate limited: another command/
  );

  // background_job(list) reports status, pid, startedAt, elapsed/duration, and supports active_only
  const listAll = await registry.callTool('background_job', { action: 'list' });
  assert.match(listAll, /\[running, pid \d+, started .*?, elapsed /);

  await registry.callTool('background_job', { action: 'stop', id: jobId });
  const listAfterStop = await registry.callTool('background_job', { action: 'list' });
  assert.match(listAfterStop, /\[stopped, started .*?, duration /);
  const listActiveOnly = await registry.callTool('background_job', { action: 'list', active_only: true });
  assert.equal(listActiveOnly, 'No jobs.');

  // Sequential commands run immediately once previous command exits
  const seq1 = await registry.callTool('execute_command', { command: `"${process.execPath}" -e "console.log('SEQ1')"` });
  const seq2 = await registry.callTool('execute_command', { command: `"${process.execPath}" -e "console.log('SEQ2')"` });
  assert.match(seq1, /SEQ1/);
  assert.match(seq2, /SEQ2/);

  if (process.platform === 'win32') {
    const ps = await registry.callTool('execute_command', {
      shell: 'powershell',
      command: `if ('alpha' -match '^(alpha|beta)$') { Write-Output 'PS_PIPE_OK' }`
    });
    assert.match(ps, /PS_PIPE_OK/);
  }
});

test('Phase 1: read_files mutual exclusion, deduplication, and 60 KB cap skipped vs failed accounting', async (t) => {
  const { dir, registry } = setupWorkspace(t);

  // Reject passing both paths and ranges simultaneously
  fs.writeFileSync(path.join(dir, 'a.txt'), 'alpha\nbeta\ngamma\n');
  await assert.rejects(
    registry.callTool('read_files', {
      paths: ['a.txt'],
      ranges: [{ path: 'a.txt', start_line: 1, end_line: 2 }]
    }),
    /Provide either paths or ranges, not both/
  );

  // Multi-range reads on the same file only count file size once in totalBytes
  const multiContent = Array.from({ length: 100 }, (_, i) => `row_${i + 1}: ${'x'.repeat(40)}`).join('\n') + '\n';
  fs.writeFileSync(path.join(dir, 'multi.txt'), multiContent);
  const expectedSize = fs.statSync(path.join(dir, 'multi.txt')).size;
  const rfMulti = await registry.callToolDetailed('read_files', {
    ranges: [
      { path: 'multi.txt', start_line: 1, end_line: 5 },
      { path: 'multi.txt', start_line: 50, end_line: 55 },
      { path: 'multi.txt', start_line: 90, end_line: 95 }
    ]
  });
  assert.equal(rfMulti.isError, false);
  assert.equal(rfMulti.meta.totalBytes, expectedSize);
  assert.equal(rfMulti.meta.skippedCount, 0);
  assert.equal(rfMulti.meta.partialErrors, 0);
  assert.match(rfMulti.text, /1\|row_1:/);
  assert.match(rfMulti.text, /50\|row_50:/);
  assert.match(rfMulti.text, /90\|row_90:/);

  // Reaching 60 KB cumulative output cap fairly budgets all 6 files within 60,000 chars without skipping
  const bigChunk = Array.from({ length: 200 }, (_, i) => `L${String(i + 1).padStart(3, '0')}:${'Z'.repeat(80)}`).join('\n') + '\n';
  for (let i = 1; i <= 6; i++) {
    fs.writeFileSync(path.join(dir, `big_${i}.txt`), bigChunk);
  }
  const rfCap = await registry.callToolDetailed('read_files', {
    paths: ['big_1.txt', 'big_2.txt', 'big_3.txt', 'big_4.txt', 'big_5.txt', 'big_6.txt']
  });
  assert.equal(rfCap.isError, false);
  assert.equal(rfCap.meta.hadError, false);
  assert.equal(rfCap.meta.partialErrors, 0);
  assert.equal(rfCap.meta.skippedCount, 0);
  assert.ok(rfCap.text.length <= 60000, `Expected <= 60000 chars, got ${rfCap.text.length}`);
  assert.match(rfCap.text, /===== big_6\.txt /);
  assert.doesNotMatch(rfCap.text, /failed/);

  // Mixed success + failure under 60 KB cap reports partial failure accurately and stays within 60,000 chars
  const rfMixed = await registry.callToolDetailed('read_files', {
    paths: ['big_1.txt', 'missing_file.txt', 'big_2.txt', 'big_3.txt', 'big_4.txt', 'big_5.txt', 'big_6.txt']
  });
  assert.equal(rfMixed.isError, false);
  assert.equal(rfMixed.meta.hadError, true);
  assert.equal(rfMixed.meta.partialErrors, 1);
  assert.equal(rfMixed.meta.skippedCount, 0);
  assert.ok(rfMixed.text.length <= 60000, `Expected <= 60000 chars, got ${rfMixed.text.length}`);
  assert.match(rfMixed.text, /read_files: 6 succeeded, 1 failed/);
});

test('Phase 1: edit_file and edit_files automatic line-offset resolution, telemetry, and edge cases', async (t) => {
  const { dir, registry } = setupWorkspace(t);
  const makeLines = (n, eol = '\n') => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join(eol) + eol;

  // 1. Pure line-range batch: edit lines 4-6 (+2 lines) + edit line 18 -> lands at line 20
  fs.writeFileSync(path.join(dir, 'pure.txt'), makeLines(25));
  const pureRes = await registry.callToolDetailed('edit_file', {
    path: 'pure.txt',
    edits: [
      { start_line: 4, end_line: 6, new_text: 'r4\nr5\nr6\nr7\nr8', expected_start: 'line 4', expected_end: 'line 6' },
      { start_line: 18, end_line: 18, new_text: 'UPDATED_18', expected_start: 'line 18' }
    ]
  });
  const pureLines = fs.readFileSync(path.join(dir, 'pure.txt'), 'utf8').split('\n');
  assert.equal(pureLines[19], 'UPDATED_18'); // 1-based line 20
  assert.equal(pureLines[17], 'line 16');    // original line 16 untouched
  assert.equal(pureRes.meta.edits[1].finalStartLine, 20);
  assert.equal(pureRes.meta.edits[1].lineShift, 2);
  assert.match(pureRes.text, /net \+2 lines/);
  assert.match(pureRes.text, /orig line 18 -> final line 20 \[shifted \+2\]/);

  // 2. Mixed old_text + start_line batch: Edit #1 (old_text lines 4-6, +2 lines) + Edit #2 (start_line: 18) -> resolves to line 20
  fs.writeFileSync(path.join(dir, 'mixed1.txt'), makeLines(25));
  const m1 = await registry.callToolDetailed('edit_file', {
    path: 'mixed1.txt',
    edits: [
      { old_text: 'line 4\nline 5\nline 6', new_text: 'a\nb\nc\nd\ne' },
      { start_line: 18, end_line: 18, new_text: 'MIXED_18', expected_start: 'line 18' }
    ]
  });
  const m1Lines = fs.readFileSync(path.join(dir, 'mixed1.txt'), 'utf8').split('\n');
  assert.equal(m1Lines[19], 'MIXED_18');
  assert.equal(m1Lines[17], 'line 16');
  assert.equal(m1.meta.edits[1].lineShift, 2);
  assert.equal(m1.meta.edits[1].finalStartLine, 20);

  // Verify shifted expected_start mismatch includes diagnostic auto-shift note
  fs.writeFileSync(path.join(dir, 'mixed_err.txt'), makeLines(25));
  await assert.rejects(
    registry.callTool('edit_file', {
      path: 'mixed_err.txt',
      edits: [
        { old_text: 'line 4\nline 5\nline 6', new_text: 'a\nb\nc\nd\ne' },
        { start_line: 18, end_line: 18, new_text: 'X', expected_start: 'WRONG_ANCHOR' }
      ]
    }),
    /original target line 18 auto-shifted by \+2 to line 20/
  );

  // 3. Mixed old_text deletion (-3 lines) + insert_after_line below -> shifts upward by -3
  fs.writeFileSync(path.join(dir, 'mixed_del.txt'), makeLines(20));
  const mDel = await registry.callToolDetailed('edit_file', {
    path: 'mixed_del.txt',
    edits: [
      { old_text: 'line 4\nline 5\nline 6\n', new_text: '' },
      { insert_after_line: 15, new_text: 'INSERTED_AFTER_15', expected_start: 'line 15' }
    ]
  });
  const mDelLines = fs.readFileSync(path.join(dir, 'mixed_del.txt'), 'utf8').split('\n');
  assert.equal(mDelLines[11], 'line 15');          // orig line 15 moved to line 12
  assert.equal(mDelLines[12], 'INSERTED_AFTER_15'); // inserted at line 13
  assert.equal(mDelLines[13], 'line 16');
  assert.equal(mDel.meta.edits[1].lineShift, -3);
  assert.equal(mDel.meta.edits[1].finalStartLine, 13);

  // Edge case: deleting lines 1..17 and editing original line 18 -> shifts to line 1
  fs.writeFileSync(path.join(dir, 'del_top.txt'), makeLines(20));
  const topBlock = Array.from({ length: 17 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  await registry.callTool('edit_file', {
    path: 'del_top.txt',
    edits: [
      { old_text: topBlock, new_text: '' },
      { start_line: 18, end_line: 18, new_text: 'NOW_LINE_1', expected_start: 'line 18' }
    ]
  });
  const delTopLines = fs.readFileSync(path.join(dir, 'del_top.txt'), 'utf8').split('\n');
  assert.equal(delTopLines[0], 'NOW_LINE_1');
  assert.equal(delTopLines[1], 'line 19');

  // 4. Mixed replace_all: true (matches above and below target) + start_line in the middle -> shifts only by occurrences above
  const repArr = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  repArr[1] = 'MARKER';  // line 2
  repArr[9] = 'MARKER';  // line 10
  repArr[24] = 'MARKER'; // line 25
  fs.writeFileSync(path.join(dir, 'rep_all.txt'), repArr.join('\n') + '\n');
  const repRes = await registry.callToolDetailed('edit_file', {
    path: 'rep_all.txt',
    edits: [
      { old_text: 'MARKER', new_text: 'M_A\nM_B', replace_all: true },
      { start_line: 18, end_line: 18, new_text: 'MIDDLE_18', expected_start: 'line 18' }
    ]
  });
  const repLines = fs.readFileSync(path.join(dir, 'rep_all.txt'), 'utf8').split('\n');
  assert.equal(repRes.meta.edits[1].lineShift, 2);
  assert.equal(repRes.meta.edits[1].finalStartLine, 20);
  assert.equal(repLines[19], 'MIDDLE_18'); // shifted by +2 (lines 2 & 10), NOT +3
  assert.equal(repLines[26], 'M_A');       // line 25 shifted by +2 to line 27
  assert.equal(repLines[27], 'M_B');

  // 5. Out-of-order mixed edits: bottom old_text (+5), top start_line (-2), lower start_line (+3 net)
  fs.writeFileSync(path.join(dir, 'ooo.txt'), makeLines(35));
  const oooRes = await registry.callToolDetailed('edit_file', {
    path: 'ooo.txt',
    edits: [
      { old_text: 'line 20\nline 21\nline 22', new_text: 'p1\np2\np3\np4\np5\np6\np7\np8' }, // +5
      { start_line: 4, end_line: 6, new_text: 'TOP_COLLAPSED', expected_start: 'line 4', expected_end: 'line 6' }, // -2
      { start_line: 30, end_line: 30, new_text: 'BOTTOM_30', expected_start: 'line 30' }
    ]
  });
  const oooLines = fs.readFileSync(path.join(dir, 'ooo.txt'), 'utf8').split('\n');
  assert.equal(oooLines[3], 'TOP_COLLAPSED');  // line 4
  assert.equal(oooLines[17], 'p1');            // orig line 20 shifted by -2 -> line 18
  assert.equal(oooLines[24], 'p8');            // final end line 25
  assert.equal(oooLines[32], 'BOTTOM_30');     // orig line 30 shifted by +3 -> line 33
  assert.equal(oooRes.meta.edits[0].finalStartLine, 18);
  assert.equal(oooRes.meta.edits[0].finalEndLine, 25);
  assert.equal(oooRes.meta.edits[1].lineShift, 0);
  assert.equal(oooRes.meta.edits[2].lineShift, 3);
  assert.equal(oooRes.meta.edits[2].finalStartLine, 33);

  // 6. Overlapping old_text + start_line rejected without writing to disk
  const origOverlap = makeLines(15);
  fs.writeFileSync(path.join(dir, 'overlap.txt'), origOverlap);
  await assert.rejects(
    registry.callTool('edit_file', {
      path: 'overlap.txt',
      edits: [
        { old_text: 'line 5\nline 6\nline 7', new_text: 'replaced' },
        { start_line: 6, end_line: 8, new_text: 'conflict' }
      ]
    }),
    /Overlapping edits detected/
  );
  assert.equal(fs.readFileSync(path.join(dir, 'overlap.txt'), 'utf8'), origOverlap);

  // 7. line_coords: 'sequential' disables auto-shifting when requested
  fs.writeFileSync(path.join(dir, 'seq.txt'), makeLines(10));
  await registry.callTool('edit_file', {
    path: 'seq.txt',
    line_coords: 'sequential',
    edits: [
      { old_text: 'line 2', new_text: 'line 2a\nline 2b\nline 2c' }, // +2 lines -> orig line 5 is now line 7
      { start_line: 7, end_line: 7, new_text: 'SEQ_HIT_ORIG_5', expected_start: 'line 5' }
    ]
  });
  const seqLines = fs.readFileSync(path.join(dir, 'seq.txt'), 'utf8').split('\n');
  assert.equal(seqLines[6], 'SEQ_HIT_ORIG_5');

  // Invalid line_coords enum value rejected by schema validation
  await assert.rejects(
    registry.callTool('edit_file', { path: 'seq.txt', line_coords: 'invalid_mode', old_text: 'line 1', new_text: 'x' }),
    /Invalid line_coords: expected one of original, sequential/
  );

  // 8. start_line: 1, end_line: 0 validates expected_start against line 1 + empty file safety
  fs.writeFileSync(path.join(dir, 'top_anchor.txt'), 'HEADER\nbody\n');
  await assert.rejects(
    registry.callTool('edit_file', {
      path: 'top_anchor.txt',
      start_line: 1,
      end_line: 0,
      expected_start: 'NOT_HEADER',
      new_text: 'PREPENDED'
    }),
    /expected_start mismatch at top/
  );
  await registry.callTool('edit_file', {
    path: 'top_anchor.txt',
    start_line: 1,
    end_line: 0,
    expected_start: 'HEADER',
    new_text: 'PREPENDED'
  });
  assert.equal(fs.readFileSync(path.join(dir, 'top_anchor.txt'), 'utf8'), 'PREPENDED\nHEADER\nbody\n');

  fs.writeFileSync(path.join(dir, 'empty.txt'), '');
  await assert.rejects(
    registry.callTool('edit_file', {
      path: 'empty.txt',
      insert_after_line: 0,
      expected_start: 'SOMETHING',
      new_text: 'first'
    }),
    /expected_start mismatch at top/
  );
  await registry.callTool('edit_file', {
    path: 'empty.txt',
    insert_after_line: 0,
    new_text: 'first'
  });
  assert.equal(fs.readFileSync(path.join(dir, 'empty.txt'), 'utf8'), 'first\n');

  // 9. edit_files interleaved mixed edits across files + CRLF preservation + shift telemetry
  fs.writeFileSync(path.join(dir, 'ef_a.txt'), makeLines(20, '\r\n'));
  fs.writeFileSync(path.join(dir, 'ef_b.txt'), makeLines(10, '\n'));
  const efMixed = await registry.callToolDetailed('edit_files', {
    edits: [
      { path: 'ef_a.txt', old_text: 'line 3\nline 4', new_text: 'x1\nx2\nx3\nx4' }, // +2 on CRLF file
      { path: 'ef_b.txt', old_text: 'line 2', new_text: 'B_TWO' },
      { path: 'ef_a.txt', start_line: 15, end_line: 15, new_text: 'EF_A_15', expected_start: 'line 15' }
    ]
  });
  const efALines = fs.readFileSync(path.join(dir, 'ef_a.txt'), 'utf8');
  assert.ok(efALines.includes('\r\n'), 'CRLF must be preserved');
  assert.equal(efALines.split('\r\n')[16], 'EF_A_15'); // orig line 15 -> line 17
  assert.match(efMixed.text, /orig line 15 -> final line 17 \[shifted \+2\]/);
});

test('Phase 2: batch meta-tool wave execution, pre-validation, snapshot merging, and shell sequencing', async (t) => {
  const completedCalls = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-batch-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); } catch {}
  });

  let seq = 0;
  const pathGuard = createPathGuard({
    getProjectRoot: () => dir,
    isSkipJail: () => false,
    isDisableShell: () => false,
    isProtectSecrets: () => true
  });
  const snapshots = createSnapshotStore({
    pathGuard,
    getProjectRoot: () => dir,
    pushServerLog: () => {}
  });
  const registry = createToolRegistry({
    pathGuard,
    snapshots,
    getProjectRoot: () => dir,
    setProjectAsync: async () => dir,
    isReadOnly: () => false,
    isDisableShell: () => false,
    isSkipJail: () => false,
    isProtectSecrets: () => true,
    getDisabledTools: () => new Set(),
    loadPresets: () => ({}),
    nextCallId: () => ++seq,
    onCallStarted: () => {},
    onCallCompleted: (tool, ok, ms, extra) => completedCalls.push({ tool, ok, id: extra.id, meta: extra.meta })
  });

  // batch must NOT be marked readOnlyHint in toolList annotations
  const batchMetaEntry = registry.toolList().find(x => x.name === 'batch');
  assert.ok(batchMetaEntry);
  assert.equal(batchMetaEntry.annotations.readOnlyHint, false);
  assert.equal(batchMetaEntry.annotations.destructiveHint, true);

  fs.writeFileSync(path.join(dir, 'alpha.txt'), 'hello alpha\nversion=1\n');
  fs.writeFileSync(path.join(dir, 'beta.txt'), 'hello beta\n');

  // 1. Mixed batch: wave 1 (parallel reads: read_file + search_files), wave 2 (edit_file barrier), wave 3 (read_file verifying updated content)
  const mixedRes = await registry.callToolDetailed('batch', {
    calls: [
      { id: 'r1', tool: 'read_file', arguments: { path: 'alpha.txt' } },
      { id: 's1', tool: 'search_files', arguments: { query: 'version=1' } },
      { id: 'e1', tool: 'edit_file', arguments: { path: 'alpha.txt', old_text: 'version=1', new_text: 'version=2\nextra=true' } },
      { id: 'r2', tool: 'read_file', arguments: { path: 'alpha.txt' } }
    ]
  });
  assert.equal(mixedRes.isError, false);
  assert.match(mixedRes.text, /^batch: 4\/4 succeeded \(0 failed, 0 skipped\)/);
  assert.match(mixedRes.text, /=== \[1\/4\] read_file \(r1\) · ok/);
  assert.match(mixedRes.text, /=== \[4\/4\] read_file \(r2\) · ok[\s\S]*version=2[\s\S]*extra=true/);
  assert.equal(mixedRes.meta.hasWrites, true);
  assert.equal(mixedRes.meta.addedLines, 2);
  assert.equal(mixedRes.meta.removedLines, 1);
  assert.equal(mixedRes.meta.steps.length, 4);
  // Only 1 top-level completed call row (sub-calls must not pollute recentCalls)
  assert.equal(completedCalls.length, 1);
  assert.equal(completedCalls[0].tool, 'batch');

  // 2. Nested batch rejected up front with zero side effects
  await assert.rejects(
    registry.callToolDetailed('batch', {
      calls: [
        { tool: 'write_file', arguments: { path: 'nested_should_not_exist.txt', content: 'nope' } },
        { tool: 'batch', arguments: { calls: [{ tool: 'read_file', arguments: { path: 'alpha.txt' } }] } }
      ]
    }),
    /Nested batch calls are not allowed/
  );
  assert.equal(fs.existsSync(path.join(dir, 'nested_should_not_exist.txt')), false);

  // 3. Pre-validation rejects invalid sub-call #2 before executing mutating sub-call #1
  await assert.rejects(
    registry.callToolDetailed('batch', {
      calls: [
        { tool: 'write_file', arguments: { path: 'preval_should_not_exist.txt', content: 'nope' } },
        { tool: 'read_file', arguments: {} } // missing required path
      ]
    }),
    /Missing required argument: path/
  );
  assert.equal(fs.existsSync(path.join(dir, 'preval_should_not_exist.txt')), false);

  // 4a. Unified Undo snapshot: two edits to the same file revert cleanly to pre-batch state
  fs.writeFileSync(path.join(dir, 'same.txt'), 'A\nB\nC\n');
  const beforeSameId = seq;
  const twoEditsRes = await registry.callToolDetailed('batch', {
    calls: [
      { tool: 'edit_file', arguments: { path: 'same.txt', old_text: 'A', new_text: 'A1' } },
      { tool: 'edit_file', arguments: { path: 'same.txt', old_text: 'C', new_text: 'C1' } }
    ]
  });
  const twoEditsId = beforeSameId + 1;
  assert.equal(twoEditsRes.isError, false);
  assert.equal(fs.readFileSync(path.join(dir, 'same.txt'), 'utf8'), 'A1\nB\nC1\n');
  assert.equal(snapshots.getSnapshotMeta(twoEditsId).canRevert, true);
  await snapshots.revertCallSnapshotAsync(twoEditsId, false);
  assert.equal(fs.readFileSync(path.join(dir, 'same.txt'), 'utf8'), 'A\nB\nC\n');

  // 4b. Unified Undo snapshot: edits across two files (edit existing + create new) revert cleanly
  fs.writeFileSync(path.join(dir, 'f1.txt'), 'orig1\n');
  const multiFileId = seq + 1;
  await registry.callToolDetailed('batch', {
    calls: [
      { tool: 'edit_file', arguments: { path: 'f1.txt', old_text: 'orig1', new_text: 'mod1' } },
      { tool: 'write_file', arguments: { path: 'f2_created.txt', content: 'brand new\n' } }
    ]
  });
  assert.equal(fs.readFileSync(path.join(dir, 'f1.txt'), 'utf8'), 'mod1\n');
  assert.equal(fs.existsSync(path.join(dir, 'f2_created.txt')), true);
  await snapshots.revertCallSnapshotAsync(multiFileId, false);
  assert.equal(fs.readFileSync(path.join(dir, 'f1.txt'), 'utf8'), 'orig1\n');
  assert.equal(fs.existsSync(path.join(dir, 'f2_created.txt')), false);

  // 4c. Unified Undo snapshot: edit_file followed by move_file on same file (supersededInBatch avoids false conflict)
  fs.writeFileSync(path.join(dir, 'move_src.txt'), 'initial move content\n');
  const editMoveId = seq + 1;
  const editMoveRes = await registry.callToolDetailed('batch', {
    calls: [
      { tool: 'edit_file', arguments: { path: 'move_src.txt', old_text: 'initial', new_text: 'edited' } },
      { tool: 'move_file', arguments: { from: 'move_src.txt', to: 'move_dst.txt' } }
    ]
  });
  assert.equal(editMoveRes.isError, false);
  assert.equal(fs.existsSync(path.join(dir, 'move_src.txt')), false);
  assert.equal(fs.readFileSync(path.join(dir, 'move_dst.txt'), 'utf8'), 'edited move content\n');
  await snapshots.revertCallSnapshotAsync(editMoveId, false);
  assert.equal(fs.existsSync(path.join(dir, 'move_dst.txt')), false);
  assert.equal(fs.readFileSync(path.join(dir, 'move_src.txt'), 'utf8'), 'initial move content\n');

  // 4d. Unified Undo snapshot: move_file followed by edit_file on destination (supersededDstInBatch avoids false conflict,
  // while external tampering after batch STILL triggers 409 conflict!)
  fs.writeFileSync(path.join(dir, 'm2_src.txt'), 'before move\n');
  const moveEditId = seq + 1;
  await registry.callToolDetailed('batch', {
    calls: [
      { tool: 'move_file', arguments: { from: 'm2_src.txt', to: 'm2_dst.txt' } },
      { tool: 'edit_file', arguments: { path: 'm2_dst.txt', old_text: 'before', new_text: 'after' } }
    ]
  });
  assert.equal(fs.readFileSync(path.join(dir, 'm2_dst.txt'), 'utf8'), 'after move\n');
  // Tamper externally -> must conflict
  fs.writeFileSync(path.join(dir, 'm2_dst.txt'), 'external tamper\n');
  await assert.rejects(
    snapshots.revertCallSnapshotAsync(moveEditId, false),
    (err) => err && err.statusCode === 409 && err.conflict === true
  );
  // Restore post-batch content -> non-force revert now succeeds and restores m2_src.txt
  fs.writeFileSync(path.join(dir, 'm2_dst.txt'), 'after move\n');
  await snapshots.revertCallSnapshotAsync(moveEditId, false);
  assert.equal(fs.existsSync(path.join(dir, 'm2_dst.txt')), false);
  assert.equal(fs.readFileSync(path.join(dir, 'm2_src.txt'), 'utf8'), 'before move\n');

  // 5. Mid-batch failure with stop_on_error: true still snapshots earlier completed writes & skips remaining steps
  fs.writeFileSync(path.join(dir, 'partial_w.txt'), 'orig partial\n');
  const midFailId = seq + 1;
  const midFailRes = await registry.callToolDetailed('batch', {
    stop_on_error: true,
    calls: [
      { tool: 'edit_file', arguments: { path: 'partial_w.txt', old_text: 'orig', new_text: 'changed' } },
      { tool: 'read_file', arguments: { path: 'does_not_exist_999.txt' } },
      { tool: 'write_file', arguments: { path: 'never_reached.txt', content: 'x' } }
    ]
  });
  assert.equal(midFailRes.isError, true);
  assert.match(midFailRes.text, /^batch: 1\/3 succeeded \(1 failed, 1 skipped\)/);
  assert.match(midFailRes.text, /=== \[3\/3\] write_file · SKIPPED/);
  assert.equal(fs.existsSync(path.join(dir, 'never_reached.txt')), false);
  assert.equal(fs.readFileSync(path.join(dir, 'partial_w.txt'), 'utf8'), 'changed partial\n');
  assert.equal(snapshots.getSnapshotMeta(midFailId).canRevert, true);
  await snapshots.revertCallSnapshotAsync(midFailId, false);
  assert.equal(fs.readFileSync(path.join(dir, 'partial_w.txt'), 'utf8'), 'orig partial\n');

  // 6. Partial read-only failure defaults stop_on_error to false and sets isError: false
  const partialReadRes = await registry.callToolDetailed('batch', {
    calls: [
      { tool: 'read_file', arguments: { path: 'missing_ro.txt' } },
      { tool: 'read_file', arguments: { path: 'beta.txt' } }
    ]
  });
  assert.equal(partialReadRes.isError, false);
  assert.match(partialReadRes.text, /^batch: 1\/2 succeeded \(1 failed, 0 skipped\)/);
  assert.match(partialReadRes.text, /hello beta/);

  // 7. Fair output budgeting truncates huge step while preserving subsequent step
  const bigFileContent = Array.from({ length: 400 }, (_, i) => `row_${i}_${'x'.repeat(30)}`).join('\n') + '\n';
  fs.writeFileSync(path.join(dir, 'huge.txt'), bigFileContent);
  const budgetRes = await registry.callToolDetailed('batch', {
    max_output_chars: 8000,
    calls: [
      { tool: 'read_file', arguments: { path: 'huge.txt' } },
      { tool: 'read_file', arguments: { path: 'beta.txt' } }
    ]
  });
  assert.equal(budgetRes.isError, false);
  assert.match(budgetRes.text, /\[\.\.\. truncated for batch budget\]/);
  assert.match(budgetRes.text, /hello beta/);

  // 8. Sequential shell commands in batch do not falsely trigger 500ms concurrent shell rate limit
  const shellBatchRes = await registry.callToolDetailed('batch', {
    mode: 'sequential',
    calls: [
      { tool: 'execute_command', arguments: { command: 'echo BATCH_CMD_1' } },
      { tool: 'execute_command', arguments: { command: 'echo BATCH_CMD_2' } }
    ]
  });
  assert.equal(shellBatchRes.isError, false);
  assert.match(shellBatchRes.text, /BATCH_CMD_1/);
  assert.match(shellBatchRes.text, /BATCH_CMD_2/);

  // 9. project_summary inside batch preserves Project: workspace path (Bug B2)
  const projSumBatch = await registry.callToolDetailed('batch', {
    calls: [{ tool: 'project_summary', arguments: {} }]
  });
  assert.equal(projSumBatch.isError, false);
  assert.ok(projSumBatch.text.includes(`Project: ${dir}`), `Expected Project: ${dir} in batch output`);
});

test('Phase C: batch >=100ms sub-call pacing, abort responsiveness, and natural command rate limiting', async (t) => {
  const { dir, registry } = setupWorkspace(t, { disableShell: false });
  t.after(() => {
    registry.stopAllJobs();
  });

  fs.writeFileSync(path.join(dir, 'p1.txt'), 'one\n');
  fs.writeFileSync(path.join(dir, 'p2.txt'), 'two\n');
  fs.writeFileSync(path.join(dir, 'p3.txt'), 'three\n');

  // 1. Sequential mode enforces >= 100ms between consecutive sub-calls
  const seqT0 = Date.now();
  const seqBatch = await registry.callToolDetailed('batch', {
    mode: 'sequential',
    calls: [
      { tool: 'read_file', arguments: { path: 'p1.txt' } },
      { tool: 'read_file', arguments: { path: 'p2.txt' } },
      { tool: 'read_file', arguments: { path: 'p3.txt' } }
    ]
  });
  const seqElapsed = Date.now() - seqT0;
  assert.equal(seqBatch.isError, false);
  assert.equal(seqBatch.meta.subcallMinIntervalMs, 100);
  assert.ok(seqElapsed >= 200, `Expected sequential 3-step batch to take >= 200ms, took ${seqElapsed}ms`);
  assert.ok(seqBatch.meta.steps[1].offsetMs - seqBatch.meta.steps[0].offsetMs >= 100,
    `Expected gap >= 100ms between steps 0 and 1, got ${seqBatch.meta.steps[1].offsetMs - seqBatch.meta.steps[0].offsetMs}ms`);
  assert.ok(seqBatch.meta.steps[2].offsetMs - seqBatch.meta.steps[1].offsetMs >= 100,
    `Expected gap >= 100ms between steps 1 and 2, got ${seqBatch.meta.steps[2].offsetMs - seqBatch.meta.steps[1].offsetMs}ms`);

  // 2. parallel_reads mode staggers sub-call dispatches by >= 100ms
  const parT0 = Date.now();
  const parBatch = await registry.callToolDetailed('batch', {
    mode: 'parallel_reads',
    calls: [
      { tool: 'read_file', arguments: { path: 'p1.txt' } },
      { tool: 'read_file', arguments: { path: 'p2.txt' } },
      { tool: 'read_file', arguments: { path: 'p3.txt' } }
    ]
  });
  const parElapsed = Date.now() - parT0;
  assert.equal(parBatch.isError, false);
  assert.equal(parBatch.meta.subcallMinIntervalMs, 100);
  assert.ok(parElapsed >= 200, `Expected parallel_reads 3-step batch to take >= 200ms, took ${parElapsed}ms`);
  const sortedOffsets = parBatch.meta.steps.map(s => s.offsetMs).sort((a, b) => a - b);
  assert.ok(sortedOffsets[1] - sortedOffsets[0] >= 100,
    `Expected staggered gap >= 100ms between parallel dispatches 0 and 1, got ${sortedOffsets[1] - sortedOffsets[0]}ms`);
  assert.ok(sortedOffsets[2] - sortedOffsets[1] >= 100,
    `Expected staggered gap >= 100ms between parallel dispatches 1 and 2, got ${sortedOffsets[2] - sortedOffsets[1]}ms`);

  // 3. Single-step batch incurs no artificial 100ms pacing delay
  const singleBatch = await registry.callToolDetailed('batch', {
    calls: [{ tool: 'read_file', arguments: { path: 'p1.txt' } }]
  });
  assert.equal(singleBatch.isError, false);
  assert.ok(singleBatch.meta.steps[0].offsetMs < 50,
    `Expected single-step batch to start immediately without 100ms wait, offsetMs=${singleBatch.meta.steps[0].offsetMs}`);

  // 4. Abort during 100ms pacing wait skips remaining steps promptly without hanging
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 30);
  const abortT0 = Date.now();
  const abortBatch = await registry.callToolDetailed('batch', {
    mode: 'sequential',
    calls: [
      { tool: 'read_file', arguments: { path: 'p1.txt' } },
      { tool: 'read_file', arguments: { path: 'p2.txt' } },
      { tool: 'read_file', arguments: { path: 'p3.txt' } },
      { tool: 'read_file', arguments: { path: 'p1.txt' } }
    ]
  }, '', 'TEST', '', null, { signal: ac.signal });
  const abortElapsed = Date.now() - abortT0;
  assert.ok(abortElapsed < 350, `Expected aborted batch to settle promptly, took ${abortElapsed}ms`);
  assert.ok(abortBatch.meta.skippedCount >= 2, `Expected remaining steps skipped on abort, got skippedCount=${abortBatch.meta.skippedCount}`);
  assert.match(abortBatch.text, /SKIPPED[\s\S]*Skipped \(aborted\)/);

  // 5. Natural command rate limiting inside batch: different command within 500ms
  const cmdSlowA = `"${process.execPath}" -e "setTimeout(()=>{}, 4000)"`;
  const cmdOther = `"${process.execPath}" -e "console.log('OTHER_CMD')"`;
  const rlDiff = await registry.callToolDetailed('batch', {
    calls: [
      { tool: 'background_job', arguments: { action: 'start', command: cmdSlowA } },
      { tool: 'execute_command', arguments: { command: cmdOther } }
    ]
  });
  const diffJobId = rlDiff.meta.steps[0]?.meta?.id;
  if (diffJobId) {
    try { await registry.callTool('background_job', { action: 'stop', id: diffJobId }); } catch {}
  }
  assert.equal(rlDiff.meta.steps[0].ok, true);
  assert.equal(rlDiff.meta.steps[1].ok, false);
  assert.match(rlDiff.meta.steps[1].error, /Rate limited: another command/);

  // 6. Natural command rate limiting inside batch: identical command within 2000ms
  const cmdSlowB = `"${process.execPath}" -e "setTimeout(()=>{}, 4001)"`;
  const rlSame = await registry.callToolDetailed('batch', {
    calls: [
      { tool: 'background_job', arguments: { action: 'start', command: cmdSlowB } },
      { tool: 'execute_command', arguments: { command: cmdSlowB } }
    ]
  });
  const sameJobId = rlSame.meta.steps[0]?.meta?.id;
  if (sameJobId) {
    try { await registry.callTool('background_job', { action: 'stop', id: sameJobId }); } catch {}
  }
  assert.equal(rlSame.meta.steps[0].ok, true);
  assert.equal(rlSame.meta.steps[1].ok, true);
  assert.equal(rlSame.meta.steps[1].meta?.coalesced, true);
  assert.equal(rlSame.meta.steps[1].meta?.jobId, sameJobId);

  // 7. Fast sequential commands in batch succeed cleanly after >= 100ms pacing
  const fastCmds = await registry.callToolDetailed('batch', {
    calls: [
      { tool: 'execute_command', arguments: { command: 'echo PACE_CMD_1' } },
      { tool: 'execute_command', arguments: { command: 'echo PACE_CMD_2' } }
    ]
  });
  assert.equal(fastCmds.isError, false);
  assert.match(fastCmds.text, /PACE_CMD_1/);
  assert.match(fastCmds.text, /PACE_CMD_2/);
  assert.ok(fastCmds.meta.steps[1].offsetMs - fastCmds.meta.steps[0].offsetMs >= 100);
});

test('all JS files pass syntax check and tools/snapshots avoid fs.*Sync', () => {
  const root = path.resolve(__dirname, '..');
  const collectJsRel = (relDir) => {
    const out = [];
    for (const entry of fs.readdirSync(path.join(root, relDir), { withFileTypes: true })) {
      const rel = path.join(relDir, entry.name);
      if (entry.isDirectory()) out.push(...collectJsRel(rel));
      else if (entry.isFile() && entry.name.endsWith('.js')) out.push(rel);
    }
    return out;
  };
  const jsFiles = [
    'easy-mcp.js',
    'server.js',
    path.join('dashboard', 'app.js'),
    ...collectJsRel('server')
  ];
  for (const rel of jsFiles) {
    execFileSync(process.execPath, ['--check', path.join(root, rel)], { stdio: 'pipe' });
  }

  const syncRe = /\bfs\.\w*Sync\b|\.(?:exists|stat|lstat|readFile|writeFile|readdir|mkdir|unlink|rename|rm|chmod|realpath|readlink)Sync\b/;
  const asyncOnlyFiles = [
    ...collectJsRel(path.join('server', 'tools')),
    path.join('server', 'snapshots.js'),
    path.join('server', 'cli-runner.js')
  ];
  for (const rel of asyncOnlyFiles) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.equal(syncRe.test(content), false, `${rel} must not contain synchronous fs.*Sync calls`);
  }
});

test('v2.7.0 harness: annotations, read_batch, background_job visibility, mandatory detach clamp, dedup, and edit_file Pass 4', async (t) => {
  const { clampDetachAfterMs, MIN_DETACH_AFTER_MS, MAX_DETACH_AFTER_MS } = require('../server/tools');
  assert.equal(clampDetachAfterMs(undefined), 10000);
  assert.equal(clampDetachAfterMs(0), 10000);
  assert.equal(clampDetachAfterMs(-5), 10000);
  assert.equal(clampDetachAfterMs(600000), MAX_DETACH_AFTER_MS);
  assert.equal(clampDetachAfterMs(50), MIN_DETACH_AFTER_MS);
  assert.equal(clampDetachAfterMs(5000), 5000);

  // 1. Annotations matrix & read_batch enforcement
  const { dir, registry } = setupWorkspace(t, { disableShell: false });
  const tools = registry.toolList();
  const byName = Object.fromEntries(tools.map(x => [x.name, x]));
  assert.equal(byName.read_batch.annotations.readOnlyHint, true);
  assert.equal(byName.read_batch.annotations.destructiveHint, false);
  assert.equal(byName.read_batch.annotations.idempotentHint, true);
  assert.equal(byName.edit_file.annotations.destructiveHint, false);
  assert.equal(byName.create_directory.annotations.destructiveHint, false);
  assert.equal(byName.create_directory.annotations.idempotentHint, true);
  assert.equal(byName.delete_file.annotations.destructiveHint, true);
  assert.equal(byName.execute_command.annotations.destructiveHint, true);

  fs.writeFileSync(path.join(dir, 'sample.txt'), 'line1\nline2\n');
  const rbOk = await registry.callToolDetailed('read_batch', {
    calls: [{ tool: 'read_file', arguments: { path: 'sample.txt' } }]
  });
  assert.equal(rbOk.isError, false);
  assert.match(rbOk.text, /line1/);

  await assert.rejects(
    registry.callTool('read_batch', {
      calls: [{ tool: 'write_file', arguments: { path: 'bad.txt', content: 'x' } }]
    }),
    /not read-only/
  );

  // 2. background_job visible when Shell is OFF if presets are configured
  const presetReg = createToolRegistry({
    pathGuard: createPathGuard(() => dir, () => false, () => true),
    snapshots: createSnapshotStore({ maxSnapshots: 5, maxBytes: 1024 * 1024 }),
    getProjectRoot: () => dir,
    setProjectAsync: async () => dir,
    isReadOnly: () => false,
    isDisableShell: () => true,
    isSkipJail: () => false,
    isProtectSecrets: () => true,
    getDisabledTools: () => new Set(),
    loadPresets: () => ({ hello: ['node', '-e', 'console.log(1)'] }),
    nextCallId: () => 1,
    onCallStarted: () => {},
    onCallCompleted: () => {}
  });
  const presetTools = presetReg.toolList().map(x => x.name);
  assert.ok(presetTools.includes('run_preset'));
  assert.ok(presetTools.includes('background_job'));

  // 3. Post-completion 8s deduplication & force: true bypass
  const fastCmd = `"${process.execPath}" -e "console.log('DEDUP_TEST')"`;
  const run1 = await registry.callToolDetailed('execute_command', { command: fastCmd });
  assert.equal(run1.isError, false);
  assert.match(run1.text, /DEDUP_TEST/);
  const run2 = await registry.callToolDetailed('execute_command', { command: fastCmd });
  assert.equal(run2.isError, false);
  assert.match(run2.text, /\[Deduplicated:/);
  const run3 = await registry.callToolDetailed('execute_command', { command: fastCmd, force: true });
  assert.equal(run3.isError, false);
  assert.doesNotMatch(run3.text, /\[Deduplicated:/);

  // 4. edit_file rejects conflicting top-level + edits[] and supports Pass 4 uniform indentation delta
  fs.writeFileSync(path.join(dir, 'indent.js'), 'function demo() {\n    const a = 1;\n    const b = 2;\n    return a + b;\n}\n');
  await assert.rejects(
    registry.callTool('edit_file', {
      path: 'indent.js',
      old_text: 'const a = 1;',
      new_text: 'const a = 10;',
      edits: [{ old_text: 'const b = 2;', new_text: 'const b = 20;' }]
    }),
    /Cannot combine edits:/
  );
  const indentRes = await registry.callToolDetailed('edit_file', {
    path: 'indent.js',
    old_text: '  const a = 1;\n  const b = 2;',
    new_text: '  const a = 10;\n  const b = 20;'
  });
  assert.equal(indentRes.isError, false);
  assert.equal(indentRes.meta.edits[0].mode, 'indent-adjusted');
  const updatedIndent = fs.readFileSync(path.join(dir, 'indent.js'), 'utf8');
  assert.match(updatedIndent, /    const a = 10;\n    const b = 20;/);

  // 5. Pass 4 mixed tab+space indentation preserves leading prefix order (add & remove)
  fs.writeFileSync(path.join(dir, 'mixed.js'), 'function m() {\n  \tconst x = 1;\n  \tconst y = 2;\n}\n');
  const mixedAdd = await registry.callToolDetailed('edit_file', {
    path: 'mixed.js',
    old_text: '\tconst x = 1;\n\tconst y = 2;',
    new_text: '\tconst x = 11;\n\tconst y = 22;'
  });
  assert.equal(mixedAdd.isError, false);
  assert.equal(mixedAdd.meta.edits[0].mode, 'indent-adjusted');
  assert.match(fs.readFileSync(path.join(dir, 'mixed.js'), 'utf8'), /  \tconst x = 11;\n  \tconst y = 22;/);

  const mixedRem = await registry.callToolDetailed('edit_file', {
    path: 'mixed.js',
    old_text: '    \tconst x = 11;\n    \tconst y = 22;',
    new_text: '    \tconst x = 111;\n    \tconst y = 222;'
  });
  assert.equal(mixedRem.isError, false);
  assert.equal(mixedRem.meta.edits[0].mode, 'indent-adjusted');
  assert.match(fs.readFileSync(path.join(dir, 'mixed.js'), 'utf8'), /  \tconst x = 111;\n  \tconst y = 222;/);

  // 6. File write invalidates post-completion 8s dedup cache
  const invCmd = `"${process.execPath}" -e "console.log('INV_CHECK')"`;
  const inv1 = await registry.callToolDetailed('execute_command', { command: invCmd });
  assert.equal(inv1.isError, false);
  await registry.callToolDetailed('write_file', { path: 'invalidate-trigger.txt', content: 'changed' });
  const inv2 = await registry.callToolDetailed('execute_command', { command: invCmd });
  assert.equal(inv2.isError, false);
  assert.doesNotMatch(inv2.text, /\[Deduplicated:/);

  // 7. startJob right after identical execute_command exits within 8s does not crash
  const bgAfterExitCmd = `"${process.execPath}" -e "console.log('BG_AFTER_EXIT')"`;
  const ex1 = await registry.callToolDetailed('execute_command', { command: bgAfterExitCmd });
  assert.equal(ex1.isError, false);
  const bgStart = await registry.callToolDetailed('background_job', { action: 'start', command: bgAfterExitCmd });
  assert.equal(bgStart.isError, false);
  assert.ok(bgStart.meta.id);
  try { await registry.callTool('background_job', { action: 'stop', id: bgStart.meta.id }); } catch {}

  // 8. promoteNow() coalescing: Call #1 settles normally if child exits before detach_after_ms
  const coalCmd = `"${process.execPath}" -e "setTimeout(() => console.log('COAL_OK'), 350)"`;
  const pCall1 = registry.callToolDetailed('execute_command', { command: coalCmd, detach_after_ms: 5000 });
  await new Promise(r => setTimeout(r, 80));
  const call2 = await registry.callToolDetailed('execute_command', { command: coalCmd, detach_after_ms: 5000 });
  const call1 = await pCall1;
  assert.equal(call2.isError, false);
  assert.equal(call2.meta.coalesced, true);
  assert.ok(call2.meta.jobId);
  assert.equal(call1.isError, false);
  assert.equal(call1.meta.exitCode, 0);
  assert.match(call1.text, /COAL_OK/);

  // 9. hasDetachableToolsActive hides background_job when run_preset is disabled
  const disabledPresetReg = createToolRegistry({
    pathGuard: createPathGuard(() => dir, () => false, () => true),
    snapshots: createSnapshotStore({ maxSnapshots: 5, maxBytes: 1024 * 1024 }),
    getProjectRoot: () => dir,
    setProjectAsync: async () => dir,
    isReadOnly: () => false,
    isDisableShell: () => true,
    isSkipJail: () => false,
    isProtectSecrets: () => true,
    getDisabledTools: () => new Set(['run_preset']),
    loadPresets: () => ({ hello: ['node', '-e', 'console.log(1)'] }),
    nextCallId: () => 1,
    onCallStarted: () => {},
    onCallCompleted: () => {}
  });
  const disabledPresetTools = disabledPresetReg.toolList().map(x => x.name);
  assert.equal(disabledPresetTools.includes('run_preset'), false);
  assert.equal(disabledPresetTools.includes('background_job'), false);
});
