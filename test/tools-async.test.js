'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { createPathGuard } = require('../server/security');
const { createSnapshotStore } = require('../server/snapshots');
const { createToolRegistry } = require('../server/tools');

function setupWorkspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-async-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let seq = 0;
  const pathGuard = createPathGuard({
    getProjectRoot: () => dir,
    isSkipJail: () => false,
    isDisableShell: () => true,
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
    isDisableShell: () => true,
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

  // edit_file + snapshot revert + conflict handling
  const e1 = await registry.callTool('edit_file', { path: 'src/a.js', old_text: 'const x = 1;', new_text: 'const x = 99;' });
  assert.match(e1, /Edited src\/a\.js/);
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
});

test('all JS files pass syntax check and tools/snapshots avoid fs.*Sync', () => {
  const root = path.resolve(__dirname, '..');
  const jsFiles = [
    'easy-mcp.js',
    'server.js',
    path.join('dashboard', 'app.js'),
    ...fs.readdirSync(path.join(root, 'server'))
      .filter(f => f.endsWith('.js'))
      .map(f => path.join('server', f))
  ];
  for (const rel of jsFiles) {
    execFileSync(process.execPath, ['--check', path.join(root, rel)], { stdio: 'pipe' });
  }

  const syncRe = /\bfs\.\w*Sync\b|\.(?:exists|stat|lstat|readFile|writeFile|readdir|mkdir|unlink|rename|rm|chmod|realpath|readlink)Sync\b/;
  for (const rel of [path.join('server', 'tools.js'), path.join('server', 'snapshots.js')]) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.equal(syncRe.test(content), false, `${rel} must not contain synchronous fs.*Sync calls`);
  }
});
