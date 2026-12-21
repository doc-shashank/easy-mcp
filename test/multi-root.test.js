'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  validateRootAlias,
  createPathGuard
} = require('../server/security');
const { createSnapshotStore } = require('../server/snapshots');
const { createToolRegistry } = require('../server/tools');

function makeTempDir(prefix = 'emcp-mr-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMultiRootHarness({
  primaryRoot,
  extraRoots = [],
  protectSecrets = true,
  disableShell = true,
  readOnly = false,
  skipJail = false
}) {
  let root = primaryRoot;
  let seq = 0;
  const state = {
    extraRoots: extraRoots.map(r => ({ ...r })),
    protectSecrets,
    disableShell,
    readOnly,
    skipJail
  };
  const getExtraRoots = () => state.extraRoots;
  const pathGuard = createPathGuard({
    getProjectRoot: () => root,
    getExtraRoots,
    isSkipJail: () => state.skipJail,
    isDisableShell: () => state.disableShell,
    isProtectSecrets: () => state.protectSecrets
  });
  const snapshots = createSnapshotStore({
    pathGuard,
    getProjectRoot: () => root,
    pushServerLog: () => {}
  });
  const registry = createToolRegistry({
    pathGuard,
    snapshots,
    getProjectRoot: () => root,
    getExtraRoots,
    setProjectAsync: async (p) => { root = path.resolve(p); return root; },
    isReadOnly: () => state.readOnly,
    isDisableShell: () => state.disableShell,
    isSkipJail: () => state.skipJail,
    isProtectSecrets: () => state.protectSecrets,
    getDisabledTools: () => new Set(),
    loadPresets: () => ({}),
    nextCallId: () => ++seq,
    onCallStarted: () => {},
    onCallCompleted: () => {}
  });
  return { state, pathGuard, snapshots, registry };
}

test('validateRootAlias accepts valid aliases, normalizes case, and rejects invalid/reserved values', () => {
  assert.equal(validateRootAlias('specs'), 'specs');
  assert.equal(validateRootAlias('docs_2'), 'docs_2');
  assert.equal(validateRootAlias('shared-lib'), 'shared-lib');
  assert.equal(validateRootAlias('  Shared_Lib-1  '), 'shared_lib-1');
  assert.equal(validateRootAlias('A'.repeat(32)), 'a'.repeat(32));

  const invalid = [
    '',
    '   ',
    null,
    undefined,
    '-leading',
    '_leading',
    '@specs',
    'bad/alias',
    'bad\\alias',
    'has space',
    'a.b',
    'a'.repeat(33),
    'default',
    'DEFAULT',
    'primary',
    'Primary'
  ];
  for (const raw of invalid) {
    assert.throws(() => validateRootAlias(raw), Error, `Expected rejection for alias: ${String(raw)}`);
  }
});

test('createPathGuard resolves @alias paths, canonical extra-root paths, blocks escapes and missing roots, and preserves @scope folders', (t) => {
  const base = makeTempDir('emcp-mr-guard-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const primary = path.join(base, 'primary');
  const specs = path.join(base, 'specs');
  const outside = path.join(base, 'outside');
  const missing = path.join(base, 'does-not-exist');

  fs.mkdirSync(path.join(primary, '@babel'), { recursive: true });
  fs.mkdirSync(path.join(primary, 'a'), { recursive: true });
  fs.writeFileSync(path.join(primary, '@babel', 'index.js'), 'export const babel = true;\n');
  fs.writeFileSync(path.join(primary, 'a', 'b.js'), 'export const b = 1;\n');

  fs.mkdirSync(path.join(specs, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(specs, 'file.txt'), 'spec file\n');
  fs.writeFileSync(path.join(specs, 'sub', 'file.txt'), 'nested spec file\n');

  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'outside.txt'), 'secret outside\n');

  const specsCanon = fs.realpathSync(specs);
  const primaryCanon = fs.realpathSync(primary);

  const { pathGuard } = makeMultiRootHarness({
    primaryRoot: primary,
    extraRoots: [
      { alias: 'specs', path: specs, readOnly: true },
      { alias: 'missing', path: missing, readOnly: false }
    ]
  });

  // @alias, nested forward/backslash, case-insensitive alias lookup
  assert.equal(pathGuard.resolveInProject('@specs'), specsCanon);
  assert.equal(pathGuard.resolveInProject('@specs/sub/file.txt'), path.join(specsCanon, 'sub', 'file.txt'));
  assert.equal(pathGuard.resolveInProject('@specs\\sub\\file.txt'), path.join(specsCanon, 'sub', 'file.txt'));
  assert.equal(pathGuard.resolveInProject('@SPECS/file.txt'), path.join(specsCanon, 'file.txt'));

  // Canonical absolute path inside mounted extra root accepted when jail is ON
  assert.equal(
    pathGuard.resolveInProject(path.join(specsCanon, 'sub', 'file.txt')),
    path.join(specsCanon, 'sub', 'file.txt')
  );

  // Path outside both primary and extra roots is rejected
  assert.throws(
    () => pathGuard.resolveInProject(path.join(outside, 'outside.txt')),
    /Path escapes project folder/
  );

  // Escape attempts from mounted extra root are rejected
  assert.throws(
    () => pathGuard.resolveInProject('@specs/../outside/outside.txt'),
    /Path escapes mounted root "@specs"/
  );
  assert.throws(
    () => pathGuard.resolveInProject('@specs/C:/Windows'),
    /Invalid path inside mounted root "@specs"/
  );
  assert.throws(
    () => pathGuard.resolveInProject('@specs//etc/passwd'),
    /Invalid path inside mounted root "@specs"/
  );

  // Nonexistent mounted extra root fails closed instead of walking up to parent dir
  assert.throws(
    () => pathGuard.resolveInProject('@missing'),
    /Mounted root "@missing" is unavailable/
  );
  assert.throws(
    () => pathGuard.resolveInProject('@missing/sub/file.txt'),
    /Mounted root "@missing" is unavailable/
  );

  // Non-matching @scope directory inside primaryRoot resolves cleanly inside primaryRoot
  assert.equal(
    pathGuard.resolveInProject('@babel/index.js'),
    path.join(primaryCanon, '@babel', 'index.js')
  );
  assert.equal(pathGuard.relOf(path.join(primaryCanon, '@babel', 'index.js')), '@babel/index.js');

  // relOf formats primary and extra root paths accurately
  assert.equal(pathGuard.relOf(path.join(primaryCanon, 'a', 'b.js')), 'a/b.js');
  assert.equal(pathGuard.relOf(specsCanon), '@specs');
  assert.equal(pathGuard.relOf(path.join(specsCanon, 'a', 'b.js')), '@specs/a/b.js');

  // isWorkspaceRoot identifies primary and mounted extra roots only
  assert.equal(pathGuard.isWorkspaceRoot(primaryCanon), true);
  assert.equal(pathGuard.isWorkspaceRoot(specsCanon), true);
  assert.equal(pathGuard.isWorkspaceRoot(path.join(specsCanon, 'sub')), false);
  assert.equal(pathGuard.isWorkspaceRoot(path.join(primaryCanon, 'a')), false);
  assert.equal(pathGuard.isWorkspaceRoot(outside), false);
});

test('createPathGuard rejects symlink escape inside mounted extra root', (t) => {
  const base = makeTempDir('emcp-mr-sym-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const primary = path.join(base, 'primary');
  const specs = path.join(base, 'specs');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(primary, { recursive: true });
  fs.mkdirSync(specs, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const secretOutside = path.join(outside, 'secret.txt');
  fs.writeFileSync(secretOutside, 'TOP_SECRET\n');

  const linkFile = path.join(specs, 'escape-link.txt');
  try {
    fs.symlinkSync(secretOutside, linkFile, 'file');
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
      t.skip('OS does not permit creating file symlinks without elevated privileges');
      return;
    }
    throw err;
  }

  const { pathGuard } = makeMultiRootHarness({
    primaryRoot: primary,
    extraRoots: [{ alias: 'specs', path: specs, readOnly: true }]
  });

  assert.throws(
    () => pathGuard.resolveInProject('@specs/escape-link.txt'),
    /Path escapes mounted root "@specs"/
  );
});

test('per-root read-only enforcement, mounted root deletion/move protection, and snapshot revert', async (t) => {
  const base = makeTempDir('emcp-mr-ro-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const primary = path.join(base, 'primary');
  const specs = path.join(base, 'specs');
  const rw = path.join(base, 'rw');

  fs.mkdirSync(path.join(specs, 'docs'), { recursive: true });
  fs.mkdirSync(primary, { recursive: true });
  fs.mkdirSync(path.join(rw, 'sub'), { recursive: true });

  fs.writeFileSync(path.join(specs, 'spec.md'), '# Spec v1\nline two\n');
  fs.writeFileSync(path.join(specs, 'other.md'), 'other spec\n');
  fs.writeFileSync(path.join(rw, 'note.txt'), 'original note\nline two\n');
  fs.writeFileSync(path.join(rw, 'keep.txt'), 'keep me\n');

  const { state, registry, snapshots } = makeMultiRootHarness({
    primaryRoot: primary,
    extraRoots: [
      { alias: 'specs', path: specs, readOnly: true },
      { alias: 'rw', path: rw, readOnly: false }
    ]
  });

  // Reading succeeds in both @specs and @rw
  const specText = await registry.callTool('read_file', { path: '@specs/spec.md' });
  assert.match(specText, /# Spec v1/);
  const rwText = await registry.callTool('read_file', { path: '@rw/note.txt' });
  assert.match(rwText, /original note/);

  const specList = await registry.callTool('list_directory', { path: '@specs' });
  assert.match(specList, /spec\.md/);
  const rwList = await registry.callTool('list_directory', { path: '@rw' });
  assert.match(rwList, /note\.txt/);

  const specInfo = await registry.callTool('get_file_info', { path: '@specs/spec.md' });
  assert.match(specInfo, /@specs\/spec\.md/);
  const rwInfo = await registry.callTool('get_file_info', { path: '@rw/note.txt' });
  assert.match(rwInfo, /@rw\/note\.txt/);

  // All mutating tools blocked on read-only @specs
  await assert.rejects(
    registry.callTool('write_file', { path: '@specs/new.md', content: 'nope' }),
    /read-only/i
  );
  await assert.rejects(
    registry.callTool('write_files', {
      files: [
        { path: '@rw/atomic-check.txt', content: 'should not be created' },
        { path: '@specs/new2.md', content: 'nope' }
      ]
    }),
    /read-only/i
  );
  assert.equal(fs.existsSync(path.join(rw, 'atomic-check.txt')), false);

  await assert.rejects(
    registry.callTool('edit_file', { path: '@specs/spec.md', old_text: '# Spec v1', new_text: '# Hacked' }),
    /read-only/i
  );
  await assert.rejects(
    registry.callTool('edit_files', {
      edits: [
        { path: '@rw/note.txt', old_text: 'original note', new_text: 'should not persist' },
        { path: '@specs/spec.md', old_text: '# Spec v1', new_text: '# Hacked' }
      ]
    }),
    /read-only/i
  );
  assert.equal(fs.readFileSync(path.join(rw, 'note.txt'), 'utf8'), 'original note\nline two\n');

  await assert.rejects(
    registry.callTool('delete_file', { path: '@specs/spec.md' }),
    /read-only/i
  );
  // move_file: src in RO
  await assert.rejects(
    registry.callTool('move_file', { from: '@specs/spec.md', to: '@rw/stolen.md' }),
    /read-only/i
  );
  // move_file: dst in RO
  await assert.rejects(
    registry.callTool('move_file', { from: '@rw/keep.txt', to: '@specs/injected.txt' }),
    /read-only/i
  );
  // move_file: both in RO
  await assert.rejects(
    registry.callTool('move_file', { from: '@specs/spec.md', to: '@specs/renamed.md' }),
    /read-only/i
  );
  await assert.rejects(
    registry.callTool('create_directory', { path: '@specs/newdir' }),
    /read-only/i
  );
  assert.equal(fs.readFileSync(path.join(specs, 'spec.md'), 'utf8'), '# Spec v1\nline two\n');
  assert.equal(fs.existsSync(path.join(specs, 'newdir')), false);

  // Deleting or moving @rw itself is blocked
  await assert.rejects(
    registry.callTool('delete_file', { path: '@rw' }),
    /only deletes files|mounted root/i
  );
  await assert.rejects(
    registry.callTool('move_file', { from: '@rw', to: 'rw-moved' }),
    /Cannot move a mounted root folder/
  );
  await assert.rejects(
    registry.callTool('move_file', { from: '@rw/keep.txt', to: '@rw' }),
    /Cannot overwrite a workspace root folder/
  );

  // Mutating tools succeed on read-write @rw
  await registry.callTool('create_directory', { path: '@rw/created-dir' });
  assert.equal(fs.existsSync(path.join(rw, 'created-dir')), true);

  await registry.callTool('write_file', { path: '@rw/created-dir/a.txt', content: 'alpha\n' });
  assert.equal(fs.readFileSync(path.join(rw, 'created-dir', 'a.txt'), 'utf8'), 'alpha\n');

  await registry.callTool('write_files', {
    files: [
      { path: '@rw/b.txt', content: 'beta\n' },
      { path: '@rw/c.txt', content: 'gamma\n' }
    ]
  });
  assert.equal(fs.readFileSync(path.join(rw, 'b.txt'), 'utf8'), 'beta\n');
  assert.equal(fs.readFileSync(path.join(rw, 'c.txt'), 'utf8'), 'gamma\n');

  const editCall = await registry.callToolDetailed('edit_file', {
    path: '@rw/note.txt',
    old_text: 'original note',
    new_text: 'edited note'
  });
  assert.match(editCall.text, /@rw\/note\.txt/);
  assert.equal(fs.readFileSync(path.join(rw, 'note.txt'), 'utf8'), 'edited note\nline two\n');

  // Identify the snapshot callId for edit_file on @rw/note.txt
  let editCallId = null;
  for (let i = 1; i <= 40; i++) {
    const meta = snapshots.getSnapshotMeta(i);
    if (meta.canRevert && meta.entries.some(e => e.rel === '@rw/note.txt')) {
      editCallId = i;
      break;
    }
  }
  assert.ok(editCallId, 'Expected revertible snapshot for @rw/note.txt edit');

  // Flip @rw to readOnly: true -> revert must be blocked
  const rwEntry = state.extraRoots.find(r => r.alias === 'rw');
  rwEntry.readOnly = true;
  await assert.rejects(
    snapshots.revertCallSnapshotAsync(editCallId),
    /read-only/i
  );
  assert.equal(fs.readFileSync(path.join(rw, 'note.txt'), 'utf8'), 'edited note\nline two\n');

  // Flip @rw back to readOnly: false -> revert succeeds and restores original file
  rwEntry.readOnly = false;
  const revertRes = await snapshots.revertCallSnapshotAsync(editCallId);
  assert.equal(revertRes.callId, editCallId);
  assert.equal(fs.readFileSync(path.join(rw, 'note.txt'), 'utf8'), 'original note\nline two\n');

  // Also verify revert of a created file in @rw deletes it
  const createCallRes = await registry.callToolDetailed('write_file', {
    path: '@rw/temp-snap.txt',
    content: 'temporary\n'
  });
  assert.match(createCallRes.text, /@rw\/temp-snap\.txt/);
  let createCallId = null;
  for (let i = 1; i <= 50; i++) {
    const meta = snapshots.getSnapshotMeta(i);
    if (meta.canRevert && meta.entries.some(e => e.rel === '@rw/temp-snap.txt')) {
      createCallId = i;
      break;
    }
  }
  assert.ok(createCallId, 'Expected revertible snapshot for @rw/temp-snap.txt write');
  await snapshots.revertCallSnapshotAsync(createCallId);
  assert.equal(fs.existsSync(path.join(rw, 'temp-snap.txt')), false);

  // Move and delete succeed inside @rw
  await registry.callTool('move_file', { from: '@rw/b.txt', to: '@rw/b-moved.txt' });
  assert.equal(fs.existsSync(path.join(rw, 'b-moved.txt')), true);
  await registry.callTool('delete_file', { path: '@rw/b-moved.txt' });
  assert.equal(fs.existsSync(path.join(rw, 'b-moved.txt')), false);

  await registry.callTool('edit_files', {
    edits: [
      { path: '@rw/note.txt', old_text: 'original note', new_text: 'batch edited' },
      { path: '@rw/c.txt', old_text: 'gamma', new_text: 'gamma-2' }
    ]
  });
  assert.equal(fs.readFileSync(path.join(rw, 'note.txt'), 'utf8'), 'batch edited\nline two\n');
  assert.equal(fs.readFileSync(path.join(rw, 'c.txt'), 'utf8'), 'gamma-2\n');
});

test('Secret Guard and .git internal protection apply inside mounted extra roots', async (t) => {
  const base = makeTempDir('emcp-mr-sec-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const primary = path.join(base, 'primary');
  const specs = path.join(base, 'specs');
  const rw = path.join(base, 'rw');

  fs.mkdirSync(primary, { recursive: true });
  fs.mkdirSync(path.join(specs, '.ssh'), { recursive: true });
  fs.mkdirSync(path.join(rw, '.ssh'), { recursive: true });
  fs.mkdirSync(path.join(rw, '.git'), { recursive: true });

  fs.writeFileSync(path.join(specs, '.env'), 'SECRET_TOKEN=SPEC_SECRET_XYZ\n');
  fs.writeFileSync(path.join(specs, '.env.example'), 'SECRET_TOKEN=example_value\n');
  fs.writeFileSync(path.join(specs, '.ssh', 'id_rsa'), 'PRIVATE SPEC KEY\n');

  fs.writeFileSync(path.join(rw, '.env'), 'SECRET_TOKEN=RW_SECRET_XYZ\n');
  fs.writeFileSync(path.join(rw, '.env.example'), 'SECRET_TOKEN=rw_example_value\n');
  fs.writeFileSync(path.join(rw, '.ssh', 'id_rsa'), 'PRIVATE RW KEY\n');
  fs.writeFileSync(path.join(rw, '.git', 'config'), '[core]\n  bare = false\n');

  const { registry } = makeMultiRootHarness({
    primaryRoot: primary,
    extraRoots: [
      { alias: 'specs', path: specs, readOnly: true },
      { alias: 'rw', path: rw, readOnly: false }
    ],
    protectSecrets: true,
    disableShell: true
  });

  // Reading secrets in @specs and @rw is blocked
  await assert.rejects(registry.callTool('read_file', { path: '@specs/.env' }), /Secret Guard/);
  await assert.rejects(registry.callTool('read_file', { path: '@specs/.ssh/id_rsa' }), /Secret Guard/);
  await assert.rejects(registry.callTool('read_file', { path: '@rw/.env' }), /Secret Guard/);
  await assert.rejects(registry.callTool('read_file', { path: '@rw/.ssh/id_rsa' }), /Secret Guard/);

  // .env.example is allowed in both mounted extra roots
  const specExample = await registry.callTool('read_file', { path: '@specs/.env.example' });
  assert.match(specExample, /example_value/);
  const rwExample = await registry.callTool('read_file', { path: '@rw/.env.example' });
  assert.match(rwExample, /rw_example_value/);

  // Searching inside @specs and @rw skips .env secrets
  const specSearch = await registry.callTool('search_files', { query: 'SECRET_TOKEN', path: '@specs' });
  assert.equal(specSearch.includes('SPEC_SECRET_XYZ'), false);
  assert.match(specSearch, /@specs\/\.env\.example/);

  const rwSearch = await registry.callTool('search_files', { query: 'SECRET_TOKEN', path: '@rw' });
  assert.equal(rwSearch.includes('RW_SECRET_XYZ'), false);
  assert.match(rwSearch, /@rw\/\.env\.example/);

  // Writing .git/config inside @rw is blocked while shell is disabled
  await assert.rejects(
    registry.callTool('write_file', { path: '@rw/.git/config', content: '[core]\n  fsmonitor = evil\n' }),
    /git internals/i
  );
  assert.equal(fs.readFileSync(path.join(rw, '.git', 'config'), 'utf8'), '[core]\n  bare = false\n');
});

test('list_directory, project_summary, search_files, find_files, and workspace summary resource support multi-root', async (t) => {
  const base = makeTempDir('emcp-mr-search-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const primary = path.join(base, 'primary');
  const specs = path.join(base, 'specs');
  const rw = path.join(base, 'rw');

  fs.mkdirSync(primary, { recursive: true });
  fs.mkdirSync(specs, { recursive: true });
  fs.mkdirSync(rw, { recursive: true });

  fs.writeFileSync(path.join(primary, 'app.js'), 'const token = "COMMON_NEEDLE_PRIMARY";\n');
  fs.writeFileSync(path.join(primary, 'shared-needle.txt'), 'SHARED_TOKEN in primary\n');

  fs.writeFileSync(path.join(specs, 'architecture.md'), 'SHARED_TOKEN in specs doc\n');
  fs.writeFileSync(path.join(specs, 'spec-needle.txt'), 'SPEC_ONLY\n');
  fs.writeFileSync(path.join(specs, '.env'), 'SHARED_TOKEN=SHOULD_NOT_LEAK\n');
  fs.writeFileSync(path.join(specs, '.gitignore'), 'ignored.log\n');
  fs.writeFileSync(path.join(specs, 'ignored.log'), 'SHARED_TOKEN in ignored log\n');

  fs.writeFileSync(path.join(rw, 'notes.md'), 'SHARED_TOKEN in rw doc\n');
  fs.writeFileSync(path.join(rw, 'rw-needle.txt'), 'RW_ONLY\n');
  fs.writeFileSync(path.join(rw, '.env'), 'SHARED_TOKEN=SHOULD_NOT_LEAK_RW\n');
  fs.writeFileSync(path.join(rw, '.gitignore'), '*.tmp\n');
  fs.writeFileSync(path.join(rw, 'scratch.tmp'), 'SHARED_TOKEN in ignored tmp\n');

  const { registry } = makeMultiRootHarness({
    primaryRoot: primary,
    extraRoots: [
      { alias: 'specs', path: specs, readOnly: true },
      { alias: 'rw', path: rw, readOnly: false }
    ]
  });

  // list_directory(".") includes Mounted extra folders with modes
  const rootList = await registry.callTool('list_directory', { path: '.' });
  assert.match(rootList, /Mounted extra folders/);
  assert.match(rootList, /@specs.*\[read-only\]/);
  assert.match(rootList, /@rw.*\[read-write\]/);

  // list_directory("@specs") lists files inside @specs
  const specsList = await registry.callTool('list_directory', { path: '@specs' });
  assert.match(specsList, /Directory: @specs/);
  assert.match(specsList, /architecture\.md/);

  // project_summary includes Mounted extra folders and meta.extraRoots
  const summaryRes = await registry.callToolDetailed('project_summary', {});
  assert.match(summaryRes.text, /Mounted extra folders/);
  assert.match(summaryRes.text, /@specs/);
  assert.match(summaryRes.text, /@rw/);
  assert.equal(summaryRes.meta.extraRoots, 2);

  // readResource('easymcp://workspace/summary') includes mounted extra folders
  const resource = await registry.readResource('easymcp://workspace/summary');
  assert.equal(resource.contents.length, 1);
  assert.match(resource.contents[0].text, /Mounted extra folders/);
  assert.match(resource.contents[0].text, /@specs/);
  assert.match(resource.contents[0].text, /@rw/);

  // search_files default path "." searches ONLY primaryRoot and emits hint note
  const defaultSearch = await registry.callTool('search_files', { query: 'SHARED_TOKEN', path: '.' });
  assert.match(defaultSearch, /shared-needle\.txt/);
  assert.equal(defaultSearch.includes('architecture.md'), false);
  assert.equal(defaultSearch.includes('notes.md'), false);
  assert.match(defaultSearch, /extra roots not searched.*@specs.*@rw/);

  // search_files path "@specs" searches @specs, labels matches @specs/..., and skips @specs/.env
  const specsSearch = await registry.callTool('search_files', { query: 'SHARED_TOKEN', path: '@specs' });
  assert.match(specsSearch, /@specs\/architecture\.md/);
  assert.equal(specsSearch.includes('SHOULD_NOT_LEAK'), false);
  assert.equal(specsSearch.includes('notes.md'), false);

  // search_files all_roots: true searches all mounted roots, skips .env and .gitignore'd files
  const allSearch = await registry.callTool('search_files', { query: 'SHARED_TOKEN', all_roots: true });
  assert.match(allSearch, /shared-needle\.txt/);
  assert.match(allSearch, /@specs\/architecture\.md/);
  assert.match(allSearch, /@rw\/notes\.md/);
  assert.equal(allSearch.includes('SHOULD_NOT_LEAK'), false);
  assert.equal(allSearch.includes('SHOULD_NOT_LEAK_RW'), false);
  assert.equal(allSearch.includes('ignored.log'), false);
  assert.equal(allSearch.includes('scratch.tmp'), false);

  // find_files default path "." searches ONLY primaryRoot and emits hint note
  const defaultFind = await registry.callTool('find_files', { pattern: '*needle*', path: '.' });
  assert.match(defaultFind, /shared-needle\.txt/);
  assert.equal(defaultFind.includes('spec-needle.txt'), false);
  assert.equal(defaultFind.includes('rw-needle.txt'), false);
  assert.match(defaultFind, /extra roots not searched.*@specs.*@rw/);

  // find_files path "@specs" finds files labeled @specs/...
  const specsFind = await registry.callTool('find_files', { pattern: '*needle*', path: '@specs' });
  assert.match(specsFind, /@specs\/spec-needle\.txt/);
  assert.equal(specsFind.includes('shared-needle.txt'), false);

  // find_files all_roots: true finds matching files across all mounted roots
  const allFind = await registry.callTool('find_files', { pattern: '*needle*', all_roots: true });
  assert.match(allFind, /shared-needle\.txt/);
  assert.match(allFind, /@specs\/spec-needle\.txt/);
  assert.match(allFind, /@rw\/rw-needle\.txt/);

  // Strict 25,000-char ceiling for search_files with all_roots: true
  const bigLine = 'BIG_CEILING_HIT ' + 'x'.repeat(180);
  for (let i = 0; i < 20; i++) {
    const content = Array.from({ length: 15 }, () => bigLine).join('\n') + '\n';
    const targetDir = i % 3 === 0 ? primary : (i % 3 === 1 ? specs : rw);
    fs.writeFileSync(path.join(targetDir, `big-${i}.txt`), content);
  }
  const cappedSearch = await registry.callTool('search_files', { query: 'BIG_CEILING_HIT', all_roots: true });
  assert.ok(cappedSearch.length <= 25000, `Expected <= 25000 chars, got ${cappedSearch.length}`);
  assert.match(cappedSearch, /capped/i);
});

test('missing primaryRoot fails closed without escaping to parent dir, and redactProjectRoot redacts extraRoots', async (t) => {
  const { redactProjectRoot } = require('../server/tools/shared/output');
  const { execFileSync } = require('child_process');
  const base = makeTempDir('emcp-mr-regress-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const deletedPrimary = path.join(base, 'deleted-primary');
  const liveExtra = path.join(base, 'live-extra');
  fs.mkdirSync(liveExtra, { recursive: true });
  fs.writeFileSync(path.join(base, 'parent-secret.txt'), 'PARENT_SECRET_DATA\n');
  fs.writeFileSync(path.join(liveExtra, 'ok.txt'), 'extra ok\n');

  const { pathGuard, registry } = makeMultiRootHarness({
    primaryRoot: deletedPrimary,
    extraRoots: [{ alias: 'live', path: liveExtra, readOnly: true }]
  });

  // Missing primaryRoot MUST NOT resolve sibling files in parent directory
  assert.throws(() => pathGuard.resolveInProject('.'), /primary folder is unavailable/i);
  assert.throws(() => pathGuard.resolveInProject('parent-secret.txt'), /primary folder is unavailable/i);
  assert.throws(() => pathGuard.resolveInProject('new.txt', { write: true }), /primary folder is unavailable/i);
  await assert.rejects(() => registry.callTool('read_file', { path: 'parent-secret.txt' }), /primary folder is unavailable/i);
  await assert.rejects(() => registry.callTool('list_directory', { path: '.' }), /primary folder is unavailable/i);
  await assert.rejects(() => registry.callTool('project_summary', {}), /primary folder is unavailable/i);

  // Live @alias extra root still enforces read-only and works safely
  assert.equal(await registry.callTool('read_file', { path: '@live/ok.txt' }).then(s => s.includes('extra ok')), true);
  await assert.rejects(() => registry.callTool('write_file', { path: '@live/x.txt', content: 'no' }), /read-only/i);

  // redactProjectRoot redacts mounted extra root host paths to @alias/...
  const liveExtraCanon = fs.realpathSync(liveExtra);
  const leaked = `Failed reading ${path.join(liveExtraCanon, 'sub', 'file.txt')} and ${liveExtra}`;
  const redacted = redactProjectRoot(leaked, deletedPrimary, deletedPrimary, [
    { alias: 'live', path: liveExtra, canonicalPath: liveExtraCanon }
  ]);
  assert.equal(redacted.includes(liveExtra), false);
  assert.equal(redacted.includes(liveExtraCanon), false);
  assert.match(redacted, /@live\/sub[\\/]file\.txt/);
  assert.match(redacted, /and @live$/);

  // git(repo_path: "@extra") must not traverse above @extra into a parent git repository
  const gitBase = makeTempDir('emcp-mr-gitceil-');
  t.after(() => fs.rmSync(gitBase, { recursive: true, force: true }));
  const primary2 = path.join(gitBase, 'primary');
  const outerRepo = path.join(gitBase, 'outer-repo');
  const nestedExtra = path.join(outerRepo, 'sub-extra');
  fs.mkdirSync(primary2, { recursive: true });
  fs.mkdirSync(nestedExtra, { recursive: true });
  fs.writeFileSync(path.join(outerRepo, 'outer-file.txt'), 'outer\n');
  fs.writeFileSync(path.join(nestedExtra, 'inner.txt'), 'inner\n');
  try {
    execFileSync('git', ['init'], { cwd: outerRepo, stdio: 'ignore' });
  } catch {
    return; // skip if git unavailable
  }
  const h2 = makeMultiRootHarness({
    primaryRoot: primary2,
    extraRoots: [{ alias: 'sub', path: nestedExtra, readOnly: true }]
  });
  await assert.rejects(
    () => h2.registry.callTool('git', { action: 'status', repo_path: '@sub' }),
    /not a git repository/i
  );
});
