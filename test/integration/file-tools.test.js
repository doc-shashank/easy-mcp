'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTestRegistry } = require('../helpers/workspace');
const { assertRejectsCode, assertNoUnpairedSurrogates, assertWithinBudget } = require('../helpers/assertions');

describe('file tools integration', () => {
  it('supports write_files, edit_files, move_file, delete_file, list_directory, and project_summary', async (t) => {
    const { dir, registry } = createTestRegistry(t, {
      files: {
        'package.json': JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { test: 'node --test' } })
      }
    });

    await registry.callTool('write_files', { files: [{ path: 'src/a.js', content: 'const x = 1;\n// line 2\n' }] });
    assert.equal(fs.readFileSync(path.join(dir, 'src/a.js'), 'utf8'), 'const x = 1;\n// line 2\n');

    await registry.callTool('write_files', {
      files: [
        { path: 'src/b.js', content: 'export const b = 2;\n' },
        { path: 'src/nested/c.js', content: 'export const c = 3;\n' }
      ]
    });
    assert.equal(fs.existsSync(path.join(dir, 'src/nested/c.js')), true);

    const editRes = await registry.callToolDetailed('edit_files', { path: 'src/a.js', edits: [{ old_text: 'const x = 1;', new_text: 'const x = 99;' }] });
    assert.equal(editRes.isError, false);
    assert.equal(fs.readFileSync(path.join(dir, 'src/a.js'), 'utf8'), 'const x = 99;\n// line 2\n');

    await registry.callTool('move_file', { from: 'src/b.js', to: 'src/b-moved.js' });
    assert.equal(fs.existsSync(path.join(dir, 'src/b.js')), false);
    assert.equal(fs.existsSync(path.join(dir, 'src/b-moved.js')), true);

    await registry.callTool('delete_file', { path: 'src/b-moved.js' });
    assert.equal(fs.existsSync(path.join(dir, 'src/b-moved.js')), false);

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

    await registry.callTool('edit_files', { path: 'doc.txt', edits: [{ old_text: 'v1', new_text: 'v2' }] });
    const editId = getLastCallId();
    assert.equal(fs.readFileSync(path.join(dir, 'doc.txt'), 'utf8'), 'v2\n');

    await snapshots.revertCallSnapshotAsync(editId, false);
    assert.equal(fs.readFileSync(path.join(dir, 'doc.txt'), 'utf8'), 'v1\n');

    // External modification triggers SNAPSHOT_CONFLICT (409)
    await registry.callTool('edit_files', { path: 'doc.txt', edits: [{ old_text: 'v1', new_text: 'v3' }] });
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

    await registry.callTool('write_files', { overwrite: true, files: [{ path: 'win.txt', content: 'x\ny\n' }] });
    assert.equal(fs.readFileSync(path.join(dir, 'win.txt'), 'utf8'), 'x\r\ny\r\n');

    await registry.callTool('write_files', {
      overwrite: true,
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
    await assertRejectsCode(() => registry.callTool('write_files', { files: [{ path: '.env', content: 'OVERWRITTEN=1\n' }] }), 'SECRET_GUARD');
    assert.equal(snapshots.getSnapshotMeta(getLastCallId()).canRevert, false);

    await assertRejectsCode(() => registry.callTool('write_files', {
      files: [{ path: 'ok.txt', content: 'no' }, { path: '.env', content: 'no' }]
    }), 'SECRET_GUARD');
    assert.equal(fs.existsSync(path.join(dir, 'ok.txt')), false);

    await assertRejectsCode(() => registry.callTool('delete_file', { path: '.env' }), 'SECRET_GUARD');
    await assertRejectsCode(() => registry.callTool('move_file', { from: 'vendor_repo', to: 'vendor_renamed' }), 'GIT_INTERNALS');

    // Secret Guard also blocks list_directory on sensitive file paths
    fs.mkdirSync(path.join(dir, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.ssh', 'id_rsa'), 'PRIVATE_KEY_DATA\n', 'utf8');
    await assertRejectsCode(() => registry.callTool('list_directory', { path: '.env' }), 'SECRET_GUARD');
    await assertRejectsCode(() => registry.callTool('list_directory', { path: '.ssh/id_rsa' }), 'SECRET_GUARD');

    // Disabling Protect Secrets lifts Secret Guard
    state.protectSecrets = false;
    const envInfo = await registry.callToolDetailed('list_directory', { path: '.env' });
    assert.equal(envInfo.isError, false);
    assert.match(envInfo.text, /File: \.env/);
    assert.match(envInfo.text, /Type: file/);
    await registry.callTool('write_files', { overwrite: true, files: [{ path: '.env', content: 'UPDATED=1\n' }] });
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
    const rfMin = await registry.callToolDetailed('read_files', { path: 'min.js' });
    assertWithinBudget(rfMin.text, 25000);
    assertNoUnpairedSurrogates(rfMin.text, 'read_files');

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

  it('supports edit_files top-level path default, replace_all, EOL preservation, and concurrent file lock serialization', async (t) => {
    const { dir, registry } = createTestRegistry(t, {
      files: {
        'crlf.txt': 'first\r\nsecond\r\n',
        'single.txt': 'only-one-line',
        'batch-edit.txt': 'l1\nl2\nl3\nl4\nl5\n',
        'multi.txt': 'foo\nbar\nfoo\nbaz\n',
        'lock.txt': 'slotA\nslotB\nslotC\n'
      }
    });

    // Rejects edit missing both item.path and top-level path
    await assertRejectsCode(() => registry.callTool('edit_files', {
      edits: [{ old_text: 'l1', new_text: 'L1' }]
    }), 'VALIDATION_ERROR');

    // Multi-edit batch with top-level path default
    const multiBatch = await registry.callToolDetailed('edit_files', {
      path: 'batch-edit.txt',
      edits: [
        { old_text: 'l2', new_text: 'l2a\nl2b' },
        { old_text: 'l4', new_text: 'L4' }
      ]
    });
    assert.equal(multiBatch.isError, false);
    assert.match(multiBatch.text, /2 edits/);
    assert.equal(fs.readFileSync(path.join(dir, 'batch-edit.txt'), 'utf8'), 'l1\nl2a\nl2b\nl3\nL4\nl5\n');

    // replace_all and text deletion
    const repAll = await registry.callToolDetailed('edit_files', {
      path: 'multi.txt',
      edits: [{ old_text: 'foo', new_text: 'FOO', replace_all: true }]
    });
    assert.equal(repAll.isError, false);
    assert.equal(fs.readFileSync(path.join(dir, 'multi.txt'), 'utf8'), 'FOO\nbar\nFOO\nbaz\n');

    const delLine = await registry.callToolDetailed('edit_files', {
      path: 'multi.txt',
      edits: [{ old_text: 'bar\n', new_text: '' }]
    });
    assert.equal(delLine.isError, false);
    assert.equal(fs.readFileSync(path.join(dir, 'multi.txt'), 'utf8'), 'FOO\nFOO\nbaz\n');

    // Existing CRLF file preserves CRLF on write_files overwrite; single-line file keeps caller LF
    await registry.callTool('write_files', { overwrite: true, files: [{ path: 'crlf.txt', content: 'a\nb\n' }] });
    assert.equal(fs.readFileSync(path.join(dir, 'crlf.txt'), 'utf8'), 'a\r\nb\r\n');
    await registry.callTool('edit_files', { path: 'single.txt', edits: [{ old_text: 'only-one-line', new_text: 'line1\nline2' }] });
    assert.equal(fs.readFileSync(path.join(dir, 'single.txt'), 'utf8'), 'line1\nline2');

    // Concurrent edits on the same file are serialized cleanly by withFileLock
    await Promise.all([
      registry.callTool('edit_files', { path: 'lock.txt', edits: [{ old_text: 'slotA', new_text: 'A_DONE' }] }),
      registry.callTool('edit_files', { path: 'lock.txt', edits: [{ old_text: 'slotB', new_text: 'B_DONE' }] }),
      registry.callTool('edit_files', { path: 'lock.txt', edits: [{ old_text: 'slotC', new_text: 'C_DONE' }] })
    ]);
    assert.equal(fs.readFileSync(path.join(dir, 'lock.txt'), 'utf8'), 'A_DONE\nB_DONE\nC_DONE\n');
  });

  it('fails fast on edit_files mismatches across multiple files and returns compact confirmations on success', async (t) => {
    const { dir, registry } = createTestRegistry(t, {
      files: {
        'multi-a.txt': 'a1\na2\na3\na4\n',
        'multi-b.txt': 'b1\nb2\nb3\n'
      }
    });

    // Multi-edit edit_files returns compact confirmation without echoing full file contents
    const multiSingleFile = await registry.callToolDetailed('edit_files', {
      path: 'multi-a.txt',
      edits: [
        { old_text: 'a1', new_text: 'A1_UPDATED' },
        { old_text: 'a4', new_text: 'A4_UPDATED' }
      ]
    });
    assert.equal(multiSingleFile.isError, false);
    assert.match(multiSingleFile.text, /Edited multi-a\.txt \(2 edits/);
    assert.equal(fs.readFileSync(path.join(dir, 'multi-a.txt'), 'utf8'), 'A1_UPDATED\na2\na3\nA4_UPDATED\n');

    // edit_files fails fast on the first EDIT_NOT_FOUND without mutating any files
    await assertRejectsCode(() => registry.callTool('edit_files', {
      edits: [
        { path: 'multi-a.txt', old_text: 'MISSING_IN_A', new_text: 'x' },
        { path: 'multi-b.txt', old_text: 'b2', new_text: 'B2_SHOULD_NOT_WRITE' }
      ]
    }), 'EDIT_NOT_FOUND', /Edit #1 \(multi-a\.txt\): old_text not found/);
    assert.equal(fs.readFileSync(path.join(dir, 'multi-b.txt'), 'utf8'), 'b1\nb2\nb3\n');

    const multiFilesOk = await registry.callToolDetailed('edit_files', {
      edits: [
        { path: 'multi-a.txt', old_text: 'a2', new_text: 'A2_NEW' },
        { path: 'multi-b.txt', old_text: 'b2', new_text: 'B2_NEW' }
      ]
    });
    assert.equal(multiFilesOk.isError, false);
    assert.match(multiFilesOk.text, /Edited multi-a\.txt/);
    assert.match(multiFilesOk.text, /Edited multi-b\.txt/);
    assert.equal(fs.readFileSync(path.join(dir, 'multi-a.txt'), 'utf8'), 'A1_UPDATED\nA2_NEW\na3\nA4_UPDATED\n');
    assert.equal(fs.readFileSync(path.join(dir, 'multi-b.txt'), 'utf8'), 'b1\nB2_NEW\nb3\n');
  });

  it('strips UTF-8 BOM on reads/outlines, preserves BOM on edits and Undo, and validates positive line numbers in read_files', async (t) => {
    const { dir, registry, snapshots, getLastCallId } = createTestRegistry(t, {
      files: { 'plain.txt': 'l1\nl2\nl3\n' }
    });
    const origBomBuf = Buffer.concat([
      Buffer.from([0xEF, 0xBB, 0xBF]),
      Buffer.from('function greet() {\n  return 1;\n}\n', 'utf8')
    ]);
    fs.writeFileSync(path.join(dir, 'bom.js'), origBomBuf);

    const readBom = await registry.callTool('read_files', { path: 'bom.js' });
    assert.equal(readBom.includes('\uFEFF'), false);
    assert.match(readBom, /1\|function greet\(\) \{/);

    const outlineBom = await registry.callTool('file_outline', { path: 'bom.js' });
    assert.match(outlineBom, /greet/);

    const editBom = await registry.callToolDetailed('edit_files', {
      path: 'bom.js',
      edits: [{ old_text: 'function greet() {', new_text: 'function greetUser() {' }]
    });
    assert.equal(editBom.isError, false);
    const editedRaw = fs.readFileSync(path.join(dir, 'bom.js'));
    assert.deepEqual(editedRaw.subarray(0, 3), Buffer.from([0xEF, 0xBB, 0xBF]), 'UTF-8 BOM must be preserved on edit');
    assert.match(editedRaw.subarray(3).toString('utf8'), /^function greetUser\(\) \{/);

    // Undo restores exact original BOM bytes
    await snapshots.revertCallSnapshotAsync(getLastCallId(), false);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'bom.js')), origBomBuf);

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

    // Past-EOF read_files and read_files keep endLine >= startLine
    const rfPast = await registry.callToolDetailed('read_files', { path: 'short.txt', start_line: 50, end_line: 60 });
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

    // Case-only rename on Windows preserves snapshot revert cleanly without false 409 conflict
    if (process.platform === 'win32') {
      const caseRes = await registry.callToolDetailed('move_file', { from: 'casefile.txt', to: 'CaseFile.txt' });
      assert.equal(caseRes.isError, false);
      assert.equal(caseRes.meta.to, 'CaseFile.txt');
      assert.equal(fs.readdirSync(dir).includes('CaseFile.txt'), true);
      assert.equal(fs.readFileSync(path.join(dir, 'CaseFile.txt'), 'utf8'), 'case payload\n');
    }

    // move_file rejects moving a directory into itself (without leaving orphan subdirs) and rejects overwriting existing files or directories
    fs.mkdirSync(path.join(dir, 'folderA'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'folderB'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'folderA', 'f.txt'), 'a\n');
    await assertRejectsCode(() => registry.callTool('move_file', { from: 'folderA', to: 'folderA/sub/moved' }), 'VALIDATION_ERROR');
    assert.equal(fs.existsSync(path.join(dir, 'folderA', 'sub')), false, 'Failed self-move must not leave orphan parent dirs');
    await assertRejectsCode(() => registry.callTool('move_file', { from: 'folderA', to: 'folderB' }), 'EISDIR');
    await assertRejectsCode(() => registry.callTool('move_file', { from: 'same.txt', to: 'folderB' }), 'EISDIR');
    await assertRejectsCode(() => registry.callTool('move_file', { from: 'same.txt', to: 'short.txt' }), 'EEXIST');

    // Concurrent write_files + delete_file on the same path serialize cleanly via withFileLock
    const results = await Promise.allSettled([
      registry.callToolDetailed('write_files', { overwrite: true, files: [{ path: 'race.txt', content: 'updated\n' }] }),
      registry.callToolDetailed('delete_file', { path: 'race.txt' })
    ]);
    assert.equal(results.every(r => r.status === 'fulfilled' && r.value.isError === false), true);
    assert.equal(fs.existsSync(path.join(dir, 'race.txt')), false);
  });

  it('populates diff metadata for write_files overwrites and delete_file (including binary handling)', async (t) => {
    const { dir, registry } = createTestRegistry(t, {
      files: {
        'notes.txt': 'line one\nline two\n',
        'multi1.txt': 'alpha\n',
        'todel.txt': 'gone1\ngone2\n'
      }
    });
    fs.writeFileSync(path.join(dir, 'bin.dat'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    fs.writeFileSync(path.join(dir, 'delbin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x03]));

    const ow = await registry.callToolDetailed('write_files', { overwrite: true, files: [{ path: 'notes.txt', content: 'line one\nline TWO\nline three\n' }] });
    assert.equal(ow.isError, false);
    assert.equal(ow.meta.files[0].created, false);
    assert.equal(ow.meta.files[0].removedText, 'line one\nline two\n');
    assert.equal(ow.meta.files[0].insertedText, 'line one\nline TWO\nline three\n');
    assert.equal(ow.meta.addedLines, 2);
    assert.equal(ow.meta.removedLines, 1);

    const binOw = await registry.callToolDetailed('write_files', { overwrite: true, files: [{ path: 'bin.dat', content: 'now text\n' }] });
    assert.equal(binOw.isError, false);
    assert.equal(binOw.meta.files[0].binaryPrev, true);
    assert.equal(binOw.meta.files[0].insertedText, 'now text\n');

    const wf = await registry.callToolDetailed('write_files', {
      overwrite: true,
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
