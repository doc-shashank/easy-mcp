'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTestRegistry, createTempDir, createGitHelper, writeFiles } = require('../helpers/workspace');
const { assertRejectsCode, assertNoSecretLeak, assertWithinBudget } = require('../helpers/assertions');
const { requireCapability } = require('../helpers/capabilities');

describe('multi-root workspace tools integration', () => {
  it('enforces per-root read-only locks, protects mounted root folders from delete/move, and supports snapshot revert', async (t) => {
    const base = createTempDir(t, 'emcp-mr-');
    const primary = path.join(base, 'primary');
    const specs = path.join(base, 'specs');
    const rw = path.join(base, 'rw');
    fs.mkdirSync(primary, { recursive: true });
    writeFiles(specs, { 'spec.md': '# Spec v1\nline two\n', 'other.md': 'other\n' });
    writeFiles(rw, { 'note.txt': 'original note\nline two\n', 'keep.txt': 'keep me\n' });

    const { state, registry, snapshots, getLastCallId } = createTestRegistry(t, {
      dir: primary,
      extraRoots: [
        { alias: 'specs', path: specs, readOnly: true },
        { alias: 'rw', path: rw, readOnly: false }
      ]
    });

    // Reading works across both roots
    assert.match(await registry.callTool('read_file', { path: '@specs/spec.md' }), /# Spec v1/);
    assert.match(await registry.callTool('read_file', { path: '@rw/note.txt' }), /original note/);
    assert.match(await registry.callTool('get_file_info', { path: '@specs/spec.md' }), /@specs\/spec\.md/);

    // All mutations blocked on read-only @specs (including atomic multi-file writes/edits)
    await assertRejectsCode(() => registry.callTool('write_file', { path: '@specs/new.md', content: 'no' }), 'READ_ONLY');
    await assertRejectsCode(() => registry.callTool('write_files', {
      files: [{ path: '@rw/atomic.txt', content: 'no' }, { path: '@specs/new2.md', content: 'no' }]
    }), 'READ_ONLY');
    assert.equal(fs.existsSync(path.join(rw, 'atomic.txt')), false);

    await assertRejectsCode(() => registry.callTool('edit_file', { path: '@specs/spec.md', old_text: '# Spec v1', new_text: 'x' }), 'READ_ONLY');
    await assertRejectsCode(() => registry.callTool('edit_files', {
      edits: [
        { path: '@rw/note.txt', old_text: 'original note', new_text: 'no' },
        { path: '@specs/spec.md', old_text: '# Spec v1', new_text: 'no' }
      ]
    }), 'READ_ONLY');
    assert.equal(fs.readFileSync(path.join(rw, 'note.txt'), 'utf8'), 'original note\nline two\n');

    await assertRejectsCode(() => registry.callTool('delete_file', { path: '@specs/spec.md' }), 'READ_ONLY');
    await assertRejectsCode(() => registry.callTool('move_file', { from: '@specs/spec.md', to: '@rw/stolen.md' }), 'READ_ONLY');
    await assertRejectsCode(() => registry.callTool('move_file', { from: '@rw/keep.txt', to: '@specs/injected.txt' }), 'READ_ONLY');
    await assertRejectsCode(() => registry.callTool('create_directory', { path: '@specs/newdir' }), 'READ_ONLY');

    // Deleting/moving the mounted root itself is blocked
    await assert.rejects(() => registry.callTool('delete_file', { path: '@rw' }), /only deletes files|mounted root/i);
    await assert.rejects(() => registry.callTool('move_file', { from: '@rw', to: 'rw-moved' }), /mounted root/i);
    await assert.rejects(() => registry.callTool('move_file', { from: '@rw/keep.txt', to: '@rw' }), /workspace root/i);

    // Mutations succeed on @rw and snapshot revert respects dynamic readOnly flag
    await registry.callTool('create_directory', { path: '@rw/created-dir' });
    await registry.callTool('write_file', { path: '@rw/created-dir/a.txt', content: 'alpha\n' });
    assert.equal(fs.readFileSync(path.join(rw, 'created-dir', 'a.txt'), 'utf8'), 'alpha\n');

    await registry.callToolDetailed('edit_file', { path: '@rw/note.txt', old_text: 'original note', new_text: 'edited note' });
    const editCallId = getLastCallId();
    assert.equal(fs.readFileSync(path.join(rw, 'note.txt'), 'utf8'), 'edited note\nline two\n');

    const rwEntry = state.extraRoots.find(r => r.alias === 'rw');
    rwEntry.readOnly = true;
    await assertRejectsCode(() => snapshots.revertCallSnapshotAsync(editCallId), 'READ_ONLY');

    rwEntry.readOnly = false;
    await snapshots.revertCallSnapshotAsync(editCallId);
    assert.equal(fs.readFileSync(path.join(rw, 'note.txt'), 'utf8'), 'original note\nline two\n');

    // Reverting created file in @rw deletes it
    await registry.callToolDetailed('write_file', { path: '@rw/temp-snap.txt', content: 'tmp\n' });
    const createCallId = getLastCallId();
    await snapshots.revertCallSnapshotAsync(createCallId);
    assert.equal(fs.existsSync(path.join(rw, 'temp-snap.txt')), false);
  });

  it('enforces Secret Guard and .git internal protection inside mounted extra roots', async (t) => {
    const base = createTempDir(t, 'emcp-mr-sec-');
    const primary = path.join(base, 'primary');
    const specs = path.join(base, 'specs');
    const rw = path.join(base, 'rw');
    fs.mkdirSync(primary, { recursive: true });
    writeFiles(specs, { '.env': 'SECRET_TOKEN=SPEC_SECRET_XYZ\n', '.env.example': 'SECRET_TOKEN=example\n', '.ssh/id_rsa': 'KEY\n' });
    writeFiles(rw, { '.env': 'SECRET_TOKEN=RW_SECRET_XYZ\n', '.env.example': 'SECRET_TOKEN=rw_example\n', '.git/config': '[core]\n' });

    const { registry } = createTestRegistry(t, {
      dir: primary,
      extraRoots: [
        { alias: 'specs', path: specs, readOnly: true },
        { alias: 'rw', path: rw, readOnly: false }
      ]
    });

    await assertRejectsCode(() => registry.callTool('read_file', { path: '@specs/.env' }), 'SECRET_GUARD');
    await assertRejectsCode(() => registry.callTool('read_file', { path: '@specs/.ssh/id_rsa' }), 'SECRET_GUARD');
    await assertRejectsCode(() => registry.callTool('read_file', { path: '@rw/.env' }), 'SECRET_GUARD');
    await assertRejectsCode(() => registry.callTool('write_file', { path: '@rw/.git/config', content: 'evil' }), 'GIT_INTERNALS');

    const specSearch = await registry.callTool('search_files', { query: 'SECRET_TOKEN', path: '@specs' });
    assertNoSecretLeak(specSearch, ['SPEC_SECRET_XYZ']);
    assert.match(specSearch, /@specs\/\.env\.example/);
  });

  it('supports multi-root list_directory, project_summary, resource summary, search_files/find_files all_roots, and 25KB ceiling', async (t) => {
    const base = createTempDir(t, 'emcp-mr-search-');
    const primary = path.join(base, 'primary');
    const specs = path.join(base, 'specs');
    const rw = path.join(base, 'rw');
    writeFiles(primary, { 'shared-needle.txt': 'SHARED_TOKEN in primary\n' });
    writeFiles(specs, {
      'architecture.md': 'SHARED_TOKEN in specs\n',
      'spec-needle.txt': 'SPEC\n',
      '.env': 'SHARED_TOKEN=LEAK_SPEC\n',
      '.gitignore': 'ignored.log\n',
      'ignored.log': 'SHARED_TOKEN ignored\n'
    });
    writeFiles(rw, {
      'notes.md': 'SHARED_TOKEN in rw\n',
      'rw-needle.txt': 'RW\n',
      '.env': 'SHARED_TOKEN=LEAK_RW\n',
      '.gitignore': '*.tmp\n',
      'scratch.tmp': 'SHARED_TOKEN tmp\n'
    });

    const { registry } = createTestRegistry(t, {
      dir: primary,
      extraRoots: [
        { alias: 'specs', path: specs, readOnly: true },
        { alias: 'rw', path: rw, readOnly: false }
      ]
    });

    const rootList = await registry.callTool('list_directory', { path: '.' });
    assert.match(rootList, /@specs.*\[read-only\]/);
    assert.match(rootList, /@rw.*\[read-write\]/);

    const summary = await registry.callToolDetailed('project_summary', {});
    assert.equal(summary.meta.extraRoots, 2);

    const resource = await registry.readResource('easymcp://workspace/summary');
    assert.match(resource.contents[0].text, /@specs/);
    assert.match(resource.contents[0].text, /@rw/);

    // Default "." searches primary only and emits hint
    const defSearch = await registry.callTool('search_files', { query: 'SHARED_TOKEN', path: '.' });
    assert.match(defSearch, /shared-needle\.txt/);
    assert.equal(defSearch.includes('architecture.md'), false);
    assert.match(defSearch, /@specs/);

    // all_roots: true searches all roots while skipping secrets and .gitignore files
    const allSearch = await registry.callTool('search_files', { query: 'SHARED_TOKEN', all_roots: true });
    assert.match(allSearch, /shared-needle\.txt/);
    assert.match(allSearch, /@specs\/architecture\.md/);
    assert.match(allSearch, /@rw\/notes\.md/);
    assertNoSecretLeak(allSearch, ['LEAK_SPEC', 'LEAK_RW']);
    assert.equal(allSearch.includes('ignored.log'), false);
    assert.equal(allSearch.includes('scratch.tmp'), false);

    // find_files all_roots: true
    const allFind = await registry.callTool('find_files', { pattern: '*needle*', all_roots: true });
    assert.match(allFind, /shared-needle\.txt/);
    assert.match(allFind, /@specs\/spec-needle\.txt/);
    assert.match(allFind, /@rw\/rw-needle\.txt/);

    // Strict 25,000-char ceiling across all_roots
    const bigLine = 'BIG_CEILING_HIT ' + 'x'.repeat(180);
    for (let i = 0; i < 18; i++) {
      const targetDir = i % 3 === 0 ? primary : (i % 3 === 1 ? specs : rw);
      fs.writeFileSync(path.join(targetDir, `big-${i}.txt`), Array.from({ length: 15 }, () => bigLine).join('\n') + '\n');
    }
    const capped = await registry.callTool('search_files', { query: 'BIG_CEILING_HIT', all_roots: true });
    assertWithinBudget(capped, 25000, 'all_roots search_files');
  });

  it('prevents git(repo_path: "@extra") from traversing above mounted root into an outer git repo', async (t) => {
    if (!requireCapability(t, 'git')) return;
    const base = createTempDir(t, 'emcp-mr-gitceil-');
    const primary = path.join(base, 'primary');
    const outerRepo = path.join(base, 'outer-repo');
    const nestedExtra = path.join(outerRepo, 'sub-extra');
    fs.mkdirSync(primary, { recursive: true });
    writeFiles(outerRepo, { 'outer.txt': 'outer\n', 'sub-extra/inner.txt': 'inner\n' });

    const git = createGitHelper(t, outerRepo);
    git('init');

    const { registry } = createTestRegistry(t, {
      dir: primary,
      extraRoots: [{ alias: 'sub', path: nestedExtra, readOnly: true }]
    });
    await assert.rejects(
      () => registry.callTool('git', { action: 'status', repo_path: '@sub' }),
      /not a git repository/i
    );
  });
});
