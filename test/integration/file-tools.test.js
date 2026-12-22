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
});
