'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTestRegistry } = require('../helpers/workspace');
const { assertRejectsCode, assertNoUnpairedSurrogates, assertWithinBudget } = require('../helpers/assertions');

describe('file tools integration', () => {
  it('supports write_file, write_files, edit_file, move_file, delete_file, create_directory, list_directory, and project_summary', async (t) => {
    const { dir, registry } = createTestRegistry(t, {
      files: {
        'package.json': JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { test: 'node --test' } })
      }
    });

    await registry.callTool('write_file', { path: 'src/a.js', content: 'const x = 1;\n// line 2\n' });
    assert.equal(fs.readFileSync(path.join(dir, 'src/a.js'), 'utf8'), 'const x = 1;\n// line 2\n');

    await registry.callTool('write_files', {
      files: [
        { path: 'src/b.js', content: 'export const b = 2;\n' },
        { path: 'src/nested/c.js', content: 'export const c = 3;\n' }
      ]
    });
    assert.equal(fs.existsSync(path.join(dir, 'src/nested/c.js')), true);

    const editRes = await registry.callToolDetailed('edit_file', { path: 'src/a.js', old_text: 'const x = 1;', new_text: 'const x = 99;' });
    assert.equal(editRes.isError, false);
    assert.equal(fs.readFileSync(path.join(dir, 'src/a.js'), 'utf8'), 'const x = 99;\n// line 2\n');

    await registry.callTool('move_file', { from: 'src/b.js', to: 'src/b-moved.js' });
    assert.equal(fs.existsSync(path.join(dir, 'src/b.js')), false);
    assert.equal(fs.existsSync(path.join(dir, 'src/b-moved.js')), true);

    await registry.callTool('delete_file', { path: 'src/b-moved.js' });
    assert.equal(fs.existsSync(path.join(dir, 'src/b-moved.js')), false);

    const mk1 = await registry.callToolDetailed('create_directory', { path: 'fresh_dir' });
    assert.equal(mk1.isError, false);
    assert.equal(fs.existsSync(path.join(dir, 'fresh_dir')), true);
    const mk2 = await registry.callToolDetailed('create_directory', { path: 'fresh_dir' });
    assert.equal(mk2.isError, false);

    const list1 = await registry.callTool('list_directory', { path: '.', depth: 1 });
    assert.match(list1, /src\//);
    const list3 = await registry.callTool('list_directory', { path: '.', depth: 3 });
    assert.match(list3, /c\.js/);

    const summary = await registry.callTool('project_summary', {});
    assert.match(summary, /demo@1\.0\.0/);
  });

  it('reverts snapshots cleanly and enforces 409 conflict detection unless forced', async (t) => {
    const { dir, registry, snapshots, getLastCallId } = createTestRegistry(t, {
      files: { 'doc.txt': 'v1\n' }
    });

    await registry.callTool('edit_file', { path: 'doc.txt', old_text: 'v1', new_text: 'v2' });
    const editId = getLastCallId();
    assert.equal(fs.readFileSync(path.join(dir, 'doc.txt'), 'utf8'), 'v2\n');

    await snapshots.revertCallSnapshotAsync(editId, false);
    assert.equal(fs.readFileSync(path.join(dir, 'doc.txt'), 'utf8'), 'v1\n');

    // External modification triggers SNAPSHOT_CONFLICT (409)
    await registry.callTool('edit_file', { path: 'doc.txt', old_text: 'v1', new_text: 'v3' });
    const editId2 = getLastCallId();
    fs.writeFileSync(path.join(dir, 'doc.txt'), 'external_tamper\n');

    await assertRejectsCode(
      () => snapshots.revertCallSnapshotAsync(editId2, false),
      'SNAPSHOT_CONFLICT',
      { statusCode: 409, conflict: true }
    );

    const forced = await snapshots.revertCallSnapshotAsync(editId2, true);
    assert.equal(forced.callId, editId2);
    assert.equal(fs.readFileSync(path.join(dir, 'doc.txt'), 'utf8'), 'v1\n');
  });

  it('preserves CRLF on overwrites and edits, and rolls back atomic multi-file operations on error', async (t) => {
    const { dir, registry, snapshots, getLastCallId } = createTestRegistry(t, {
      files: {
        'win.txt': 'a\r\nb\r\n',
        'win2.txt': 'c\r\nd\r\n',
        'lf.txt': 'one\ntwo\n',
        'atomic.txt': 'original\n'
      }
    });
    fs.mkdirSync(path.join(dir, 'a_dir'), { recursive: true });

    await registry.callTool('write_file', { path: 'win.txt', content: 'x\ny\n' });
    assert.equal(fs.readFileSync(path.join(dir, 'win.txt'), 'utf8'), 'x\r\ny\r\n');

    await registry.callTool('write_files', {
      files: [
        { path: 'win.txt', content: 'p\nq\n' },
        { path: 'win2.txt', content: 'r\ns\n' }
      ]
    });
    assert.equal(fs.readFileSync(path.join(dir, 'win.txt'), 'utf8'), 'p\r\nq\r\n');

    // write_files rejects directory target up front without mutating earlier file
    await assert.rejects(() => registry.callTool('write_files', {
      files: [
        { path: 'atomic.txt', content: 'mutated\n' },
        { path: 'a_dir', content: 'cannot overwrite dir\n' }
      ]
    }), /directory/i);
    assert.equal(fs.readFileSync(path.join(dir, 'atomic.txt'), 'utf8'), 'original\n');

    // edit_files updates both files preserving EOL, and reverts together
    const efRes = await registry.callToolDetailed('edit_files', {
      edits: [
        { path: 'win.txt', old_text: 'p', new_text: 'p1\np2' },
        { path: 'lf.txt', old_text: 'two', new_text: 'two_updated' }
      ]
    });
    const efId = getLastCallId();
    assert.equal(efRes.meta.files.length, 2);
    assert.equal(fs.readFileSync(path.join(dir, 'win.txt'), 'utf8'), 'p1\r\np2\r\nq\r\n');
    assert.equal(fs.readFileSync(path.join(dir, 'lf.txt'), 'utf8'), 'one\ntwo_updated\n');

    // edit_files leaves disk untouched if a later edit fails
    await assertRejectsCode(() => registry.callTool('edit_files', {
      edits: [
        { path: 'win.txt', old_text: 'p1', new_text: 'SHOULD_NOT_LAND' },
        { path: 'lf.txt', old_text: 'MISSING', new_text: 'x' }
      ]
    }), 'EDIT_NOT_FOUND');
    assert.equal(fs.readFileSync(path.join(dir, 'win.txt'), 'utf8'), 'p1\r\np2\r\nq\r\n');

    await snapshots.revertCallSnapshotAsync(efId, false);
    assert.equal(fs.readFileSync(path.join(dir, 'win.txt'), 'utf8'), 'p\r\nq\r\n');
    assert.equal(fs.readFileSync(path.join(dir, 'lf.txt'), 'utf8'), 'one\ntwo\n');
  });

  it('enforces Secret Guard and .git internal protection across all mutation tools and respects protectSecrets=false', async (t) => {
    const { dir, state, registry, snapshots, getLastCallId } = createTestRegistry(t, {
      files: {
        '.env': 'SECRET=super_secret\n',
        'safe.txt': 'hello\n',
        '.aws/credentials': '[default]\naws_secret_access_key=abc\n'
      },
      protectSecrets: true,
      disableShell: true
    });
    fs.mkdirSync(path.join(dir, 'vendor_repo', 'sub', '.git'), { recursive: true });

    await assertRejectsCode(() => registry.callTool('move_file', { from: '.env', to: 'env_tmp.txt' }), 'SECRET_GUARD');
    await assertRejectsCode(() => registry.callTool('move_file', { from: 'safe.txt', to: '.env' }), 'SECRET_GUARD');
    await assertRejectsCode(() => registry.callTool('move_file', { from: '.aws', to: 'aws_bak' }), 'SECRET_GUARD');
    await assertRejectsCode(() => registry.callTool('write_file', { path: '.env', content: 'OVERWRITTEN=1\n' }), 'SECRET_GUARD');
    assert.equal(snapshots.getSnapshotMeta(getLastCallId()).canRevert, false);

    await assertRejectsCode(() => registry.callTool('write_files', {
      files: [{ path: 'ok.txt', content: 'no' }, { path: '.env', content: 'no' }]
    }), 'SECRET_GUARD');
    assert.equal(fs.existsSync(path.join(dir, 'ok.txt')), false);

    await assertRejectsCode(() => registry.callTool('delete_file', { path: '.env' }), 'SECRET_GUARD');
    await assertRejectsCode(() => registry.callTool('create_directory', { path: '.ssh/keys' }), 'SECRET_GUARD');
    await assertRejectsCode(() => registry.callTool('move_file', { from: 'vendor_repo', to: 'vendor_renamed' }), 'GIT_INTERNALS');

    // Secret Guard also blocks get_file_info on sensitive paths
    fs.mkdirSync(path.join(dir, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ssh', 'id_rsa'), 'PRIVATE_KEY_DATA\n', 'utf8');
    await assertRejectsCode(() => registry.callTool('get_file_info', { path: '.env' }), 'SECRET_GUARD');
    await assertRejectsCode(() => registry.callTool('get_file_info', { path: '.ssh/id_rsa' }), 'SECRET_GUARD');

    // Disabling Protect Secrets lifts Secret Guard
    state.protectSecrets = false;
    const envInfo = await registry.callToolDetailed('get_file_info', { path: '.env' });
    assert.equal(envInfo.isError, false);
    assert.match(envInfo.text, /"\.env"/);
    await registry.callTool('write_file', { path: '.env', content: 'UPDATED=1\n' });
    assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), 'UPDATED=1\n');
    await registry.callTool('move_file', { from: '.env', to: 'env_tmp.txt' });
    await registry.callTool('delete_file', { path: 'env_tmp.txt' });
    assert.equal(fs.existsSync(path.join(dir, 'env_tmp.txt')), false);
  });

  it('enforces read_files budgeting, surrogate safety, deduplication, partial errors, and file_outline/resource caps', async (t) => {
    const big15k = Array.from({ length: 200 }, (_, i) => `line_${String(i + 1).padStart(3, '0')}_${'a'.repeat(70)}`).join('\n');
    const big30k = Array.from({ length: 400 }, (_, i) => `big_${String(i + 1).padStart(3, '0')}_${'b'.repeat(70)}`).join('\n');
    const manyFns = Array.from({ length: 220 }, (_, i) => `function veryLongSymbolName_${String(i).padStart(3, '0')}_${'a'.repeat(110)}() {}`).join('\n');
    const { dir, registry } = createTestRegistry(t, {
      files: {
        'f1.txt': big15k,
        'f2.txt': big15k,
        'f3.txt': big15k,
        'f4.txt': big15k,
        'big30k.txt': big30k,
        'short.txt': 'keep-short-intact',
        'min.js': '😀'.repeat(40000),
        'multi.txt': Array.from({ length: 100 }, (_, i) => `row_${i + 1}: ${'x'.repeat(40)}`).join('\n') + '\n',
        'many.js': manyFns,
        'huge.txt': 'x'.repeat(75000)
      }
    });

    // Reject both paths & ranges
    await assert.rejects(() => registry.callTool('read_files', {
      paths: ['short.txt'],
      ranges: [{ path: 'short.txt', start_line: 1 }]
    }));

    // Multi-range on same file counts totalBytes once
    const expectedSize = fs.statSync(path.join(dir, 'multi.txt')).size;
    const rfMulti = await registry.callToolDetailed('read_files', {
      ranges: [
        { path: 'multi.txt', start_line: 1, end_line: 5 },
        { path: 'multi.txt', start_line: 50, end_line: 55 }
      ]
    });
    assert.equal(rfMulti.isError, false);
    assert.equal(rfMulti.meta.totalBytes, expectedSize);
    assert.equal(rfMulti.meta.partialErrors, 0);

    // Past-end start_line handled cleanly without inverted range
    const rfPast = await registry.callTool('read_files', {
      ranges: [{ path: 'short.txt', start_line: 100 }, { path: 'short.txt', start_line: 100, end_line: 120 }]
    });
    assert.equal(rfPast.includes('100-99'), false);

    // 4x 15KB + short in either order never starves short.txt and stays <= 60,000
    for (const paths of [['f1.txt', 'f2.txt', 'f3.txt', 'f4.txt', 'short.txt'], ['short.txt', 'f1.txt', 'f2.txt', 'f3.txt', 'f4.txt']]) {
      const res = await registry.callToolDetailed('read_files', { paths });
      assert.equal(res.isError, false);
      assertWithinBudget(res.text, 60000);
      assert.ok(res.text.includes('keep-short-intact'));
    }

    // 30KB + short fits within 60 KB without truncating
    const pairRes = await registry.callToolDetailed('read_files', { paths: ['big30k.txt', 'short.txt'] });
    assertWithinBudget(pairRes.text, 60000);
    assert.equal(pairRes.text.includes('[truncated at'), false);

    // Single-line minified UTF-16 surrogates never split
    const rfMin = await registry.callToolDetailed('read_file', { path: 'min.js' });
    assertWithinBudget(rfMin.text, 25000);
    assertNoUnpairedSurrogates(rfMin.text, 'read_file');

    const rfsMin = await registry.callToolDetailed('read_files', { paths: ['min.js', 'short.txt'] });
    assertWithinBudget(rfsMin.text, 60000);
    assertNoUnpairedSurrogates(rfsMin.text, 'read_files');
    assert.ok(rfsMin.text.includes('keep-short-intact'));

    // Partial failure -> isError: false; total failure -> isError: true
    const partial = await registry.callToolDetailed('read_files', { paths: ['short.txt', 'missing1.txt', 'missing2.txt'] });
    assert.equal(partial.isError, false);
    assert.equal(partial.meta.partialErrors, 2);
    const allFail = await registry.callToolDetailed('read_files', { paths: ['missing1.txt', 'missing2.txt'] });
    assert.equal(allFail.isError, true);

    // file_outline & readResource caps
    const outline = await registry.callToolDetailed('file_outline', { path: 'many.js' });
    assert.equal(outline.isError, false);
    assertWithinBudget(outline.text, 15000, 'file_outline');

    const res = await registry.readResource('easymcp://workspace/file/huge.txt');
    assertWithinBudget(res.contents[0].text, 60000, 'readResource');
  });

  it('supports edit_file batch edits, insert/replace_all/delete formatting, .gitattributes CRLF, and concurrent file lock serialization', async (t) => {
    const { dir, registry } = createTestRegistry(t, {
      files: {
        '.gitattributes': '* text=auto eol=crlf\n',
        'single.txt': 'only-one-line',
        'batch-edit.txt': 'l1\nl2\nl3\nl4\nl5\n',
        'multi.txt': 'foo\nbar\nfoo\nbaz\n',
        'lock.txt': 'slotA\nslotB\nslotC\n'
      }
    });

    // Rejects combining edits array with top-level params
    await assert.rejects(() => registry.callTool('edit_file', {
      path: 'batch-edit.txt',
      old_text: 'l1',
      edits: [{ old_text: 'l1', new_text: 'L1' }]
    }), /Cannot combine edits/);

    // Multi-edit batch with coordinate shift bullets
    const multiBatch = await registry.callToolDetailed('edit_file', {
      path: 'batch-edit.txt',
      edits: [
        { old_text: 'l2', new_text: 'l2a\nl2b' },
        { start_line: 4, end_line: 4, new_text: 'L4', expected_start: 'l4' }
      ]
    });
    assert.equal(multiBatch.isError, false);
    assert.match(multiBatch.text, /2 edits applied/);
    assert.equal(fs.readFileSync(path.join(dir, 'batch-edit.txt'), 'utf8'), 'l1\nl2a\nl2b\nl3\nL4\nl5\n');

    // insert_after_line, replace_all, and line deletion summary formatting
    const ins = await registry.callToolDetailed('edit_file', {
      path: 'multi.txt',
      insert_after_line: 1,
      new_text: 'inserted'
    });
    assert.match(ins.text, /inserted 1 line after line 1/);

    const repAll = await registry.callToolDetailed('edit_file', {
      path: 'multi.txt',
      old_text: 'foo',
      new_text: 'FOO',
      replace_all: true
    });
    assert.match(repAll.text, /2 occurrences replaced/);

    const delLine = await registry.callToolDetailed('edit_file', {
      path: 'multi.txt',
      start_line: 2,
      end_line: 2,
      new_text: ''
    });
    assert.match(delLine.text, /deleted lines 2–2/);

    // .gitattributes eol=crlf applied when single-line file gains newlines
    await registry.callTool('edit_file', { path: 'single.txt', old_text: 'only-one-line', new_text: 'line1\nline2' });
    assert.equal(fs.readFileSync(path.join(dir, 'single.txt'), 'utf8'), 'line1\r\nline2');

    // Concurrent edits on the same file are serialized cleanly by withFileLock
    await Promise.all([
      registry.callTool('edit_file', { path: 'lock.txt', old_text: 'slotA', new_text: 'A_DONE' }),
      registry.callTool('edit_file', { path: 'lock.txt', old_text: 'slotB', new_text: 'B_DONE' }),
      registry.callTool('edit_file', { path: 'lock.txt', old_text: 'slotC', new_text: 'C_DONE' })
    ]);
    assert.equal(fs.readFileSync(path.join(dir, 'lock.txt'), 'utf8'), 'A_DONE\nB_DONE\nC_DONE\n');
  });

  it('prevents duplicate insert_after_line retries via idempotency pre-check, emits multi-edit snippets, and aggregates edit_files errors', async (t) => {
    const { dir, registry } = createTestRegistry(t, {
      files: {
        'idemp.txt': 'first\nsecond\n',
        'multi-a.txt': 'a1\na2\na3\na4\n',
        'multi-b.txt': 'b1\nb2\nb3\n'
      }
    });

    // Identical insert_after_line retry within TTL must not duplicate the inserted line
    const firstIns = await registry.callToolDetailed('edit_file', {
      path: 'idemp.txt',
      insert_after_line: 1,
      new_text: 'INSERTED_ONCE'
    }, { sessionId: 'sess-idemp' });
    assert.equal(firstIns.isError, false);
    assert.equal(fs.readFileSync(path.join(dir, 'idemp.txt'), 'utf8'), 'first\nINSERTED_ONCE\nsecond\n');

    const retryIns = await registry.callToolDetailed('edit_file', {
      path: 'idemp.txt',
      insert_after_line: 1,
      new_text: 'INSERTED_ONCE'
    }, { sessionId: 'sess-idemp' });
    assert.equal(retryIns.isError, false);
    assert.match(retryIns.text, /idempotent retry/);
    assert.equal(fs.readFileSync(path.join(dir, 'idemp.txt'), 'utf8'), 'first\nINSERTED_ONCE\nsecond\n');

    // Multi-edit edit_file appends bounded post-edit snippets
    const multiSingleFile = await registry.callToolDetailed('edit_file', {
      path: 'multi-a.txt',
      edits: [
        { old_text: 'a1', new_text: 'A1_UPDATED' },
        { old_text: 'a4', new_text: 'A4_UPDATED' }
      ]
    });
    assert.equal(multiSingleFile.isError, false);
    assert.match(multiSingleFile.text, /\[Edit #1\]/);
    assert.match(multiSingleFile.text, /1\|A1_UPDATED/);
    assert.match(multiSingleFile.text, /\[Edit #2\]/);
    assert.match(multiSingleFile.text, /4\|A4_UPDATED/);

    // edit_files aggregates EDIT_NOT_FOUND across multiple files in one retryable error
    await assertRejectsCode(() => registry.callTool('edit_files', {
      edits: [
        { path: 'multi-a.txt', old_text: 'MISSING_IN_A', new_text: 'x' },
        { path: 'multi-b.txt', old_text: 'MISSING_IN_B', new_text: 'y' }
      ]
    }), 'EDIT_NOT_FOUND', /Multiple edits failed across files[\s\S]*multi-a\.txt[\s\S]*multi-b\.txt/);

    // edit_files appends bounded post-edit snippets for modified files
    const multiFilesOk = await registry.callToolDetailed('edit_files', {
      edits: [
        { path: 'multi-a.txt', old_text: 'a2', new_text: 'A2_NEW' },
        { path: 'multi-b.txt', old_text: 'b2', new_text: 'B2_NEW' }
      ]
    });
    assert.equal(multiFilesOk.isError, false);
    assert.match(multiFilesOk.text, /--- multi-a\.txt ---/);
    assert.match(multiFilesOk.text, /2\|A2_NEW/);
    assert.match(multiFilesOk.text, /--- multi-b\.txt ---/);
    assert.match(multiFilesOk.text, /2\|B2_NEW/);
  });

  it('strips UTF-8 BOM on reads/outlines/edits and validates positive line numbers in read_files', async (t) => {
    const { dir, registry } = createTestRegistry(t, {
      files: { 'plain.txt': 'l1\nl2\nl3\n' }
    });
    fs.writeFileSync(path.join(dir, 'bom.js'), Buffer.concat([
      Buffer.from([0xEF, 0xBB, 0xBF]),
      Buffer.from('function greet() {\n  return 1;\n}\n', 'utf8')
    ]));

    const readBom = await registry.callTool('read_file', { path: 'bom.js' });
    assert.equal(readBom.includes('\uFEFF'), false);
    assert.match(readBom, /1\|function greet\(\) \{/);

    const outlineBom = await registry.callTool('file_outline', { path: 'bom.js' });
    assert.match(outlineBom, /greet/);

    const editBom = await registry.callToolDetailed('edit_file', {
      path: 'bom.js',
      old_text: 'function greet() {',
      new_text: 'function greetUser() {'
    });
    assert.equal(editBom.isError, false);
    assert.match(fs.readFileSync(path.join(dir, 'bom.js'), 'utf8'), /^function greetUser\(\) \{/);

    // Invalid start_line / end_line in read_files reports validation error rather than clamping silently
    const badRange = await registry.callToolDetailed('read_files', {
      ranges: [{ path: 'plain.txt', start_line: 0, end_line: 2 }]
    });
    assert.equal(badRange.isError, true);
    assert.match(badRange.text, /positive integers/i);
  });

  it('handles move_file same-path no-ops, win32 case-only renames with revert, lock serialization, and past-EOF endLine >= startLine', async (t) => {
    const { dir, registry, snapshots } = createTestRegistry(t, {
      files: {
        'same.txt': 'keep me\n',
        'casefile.txt': 'case payload\n',
        'short.txt': 'l1\nl2\n',
        'race.txt': 'initial\n'
      }
    });

    // Past-EOF read_file and read_files keep endLine >= startLine
    const rfPast = await registry.callToolDetailed('read_file', { path: 'short.txt', start_line: 50, end_line: 60 });
    assert.equal(rfPast.isError, false);
    assert.equal(rfPast.meta.startLine, 50);
    assert.equal(rfPast.meta.endLine, 50);

    const rfsPast = await registry.callToolDetailed('read_files', { ranges: [{ path: 'short.txt', start_line: 50, end_line: 60 }] });
    assert.equal(rfsPast.isError, false);
    assert.equal(rfsPast.meta.files[0].startLine, 50);
    assert.equal(rfsPast.meta.files[0].endLine, 50);

    // Same-path move_file is an explicit no-op without mutating or snapshotting
    const sameRes = await registry.callToolDetailed('move_file', { from: 'same.txt', to: './same.txt' });
    assert.equal(sameRes.isError, false);
    assert.equal(sameRes.meta.unchanged, true);
    assert.equal(fs.readFileSync(path.join(dir, 'same.txt'), 'utf8'), 'keep me\n');

    // Case-only rename on Windows preserves snapshot revert cleanly
    if (process.platform === 'win32') {
      const caseRes = await registry.callToolDetailed('move_file', { from: 'casefile.txt', to: 'CaseFile.txt' });
      assert.equal(caseRes.isError, false);
      assert.equal(caseRes.meta.to, 'CaseFile.txt');
      assert.equal(fs.readdirSync(dir).includes('CaseFile.txt'), true);
      assert.equal(fs.readFileSync(path.join(dir, 'CaseFile.txt'), 'utf8'), 'case payload\n');
      const snapId = snapshots.listCallSnapshots?.()?.[0]?.callId;
      if (snapId) {
        await snapshots.revertCallSnapshotAsync(snapId, false);
        assert.equal(fs.readdirSync(dir).includes('casefile.txt'), true);
      }
    }

    // Concurrent write_file + delete_file on the same path serialize cleanly via withFileLock
    const results = await Promise.allSettled([
      registry.callToolDetailed('write_file', { path: 'race.txt', content: 'updated\n' }),
      registry.callToolDetailed('delete_file', { path: 'race.txt' })
    ]);
    assert.equal(results.every(r => r.status === 'fulfilled' && r.value.isError === false), true);
    assert.equal(fs.existsSync(path.join(dir, 'race.txt')), false);
  });

  it('populates diff metadata for write_file overwrites, write_files, and delete_file (including binary handling)', async (t) => {
    const { dir, registry } = createTestRegistry(t, {
      files: {
        'notes.txt': 'line one\nline two\n',
        'multi1.txt': 'alpha\n',
        'todel.txt': 'gone1\ngone2\n'
      }
    });
    fs.writeFileSync(path.join(dir, 'bin.dat'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    fs.writeFileSync(path.join(dir, 'delbin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x03]));

    const ow = await registry.callToolDetailed('write_file', { path: 'notes.txt', content: 'line one\nline TWO\nline three\n' });
    assert.equal(ow.isError, false);
    assert.equal(ow.meta.created, false);
    assert.equal(ow.meta.removedText, 'line one\nline two\n');
    assert.equal(ow.meta.insertedText, 'line one\nline TWO\nline three\n');
    assert.equal(ow.meta.addedLines, 2);
    assert.equal(ow.meta.removedLines, 1);

    const binOw = await registry.callToolDetailed('write_file', { path: 'bin.dat', content: 'now text\n' });
    assert.equal(binOw.isError, false);
    assert.equal(binOw.meta.binaryPrev, true);
    assert.equal(binOw.meta.insertedText, 'now text\n');

    const wf = await registry.callToolDetailed('write_files', {
      files: [
        { path: 'multi1.txt', content: 'beta\n' },
        { path: 'multi2.txt', content: 'fresh\nline2' }
      ]
    });
    assert.equal(wf.isError, false);
    assert.equal(wf.meta.files[0].removedText, 'alpha\n');
    assert.equal(wf.meta.files[0].insertedText, 'beta\n');
    assert.equal(wf.meta.files[1].created, true);
    assert.equal(wf.meta.files[1].removedText, '');
    assert.equal(wf.meta.addedLines, 3);
    assert.equal(wf.meta.removedLines, 1);

    const delTxt = await registry.callToolDetailed('delete_file', { path: 'todel.txt' });
    assert.equal(delTxt.isError, false);
    assert.equal(delTxt.meta.removedText, 'gone1\ngone2\n');
    assert.ok(delTxt.meta.removedLines >= 2);

    const delBin = await registry.callToolDetailed('delete_file', { path: 'delbin.dat' });
    assert.equal(delBin.isError, false);
    assert.equal(delBin.meta.binary, true);
    assert.equal(delBin.meta.removedText, undefined);
  });
});
