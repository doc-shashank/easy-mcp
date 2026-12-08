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

function setupGitRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-git-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');

  fs.mkdirSync(path.join(dir, 'certs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'app.js'), 'const a = 1;\n');
  fs.writeFileSync(path.join(dir, '.env'), 'API_KEY=initial_secret_value\n');
  fs.writeFileSync(path.join(dir, '.env.example'), 'API_KEY=changeme\n');
  fs.writeFileSync(path.join(dir, 'certs', 'server.key'), 'PRIVATE_KEY_INITIAL\n');

  git('add', '-A');
  git('commit', '-m', 'initial commit with secrets and templates');

  // Create unstaged changes
  fs.writeFileSync(path.join(dir, 'app.js'), 'const a = 2;\n');
  fs.writeFileSync(path.join(dir, '.env'), 'API_KEY=unstaged_secret_value\n');
  fs.writeFileSync(path.join(dir, '.env.example'), 'API_KEY=example_updated\n');
  fs.writeFileSync(path.join(dir, 'certs', 'server.key'), 'PRIVATE_KEY_UNSTAGED\n');

  // Stage a copy, then modify working tree again
  git('add', 'app.js', '.env', '.env.example', 'certs/server.key');
  fs.writeFileSync(path.join(dir, '.env'), 'API_KEY=working_tree_secret_value\n');
  fs.writeFileSync(path.join(dir, 'app.js'), 'const a = 3;\n');

  let protectSecrets = true;
  let seq = 0;
  const pathGuard = createPathGuard({
    getProjectRoot: () => dir,
    isSkipJail: () => false,
    isDisableShell: () => true,
    isProtectSecrets: () => protectSecrets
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
    isProtectSecrets: () => protectSecrets,
    getDisabledTools: () => new Set(),
    loadPresets: () => ({}),
    nextCallId: () => ++seq,
    onCallStarted: () => {},
    onCallCompleted: () => {}
  });

  const blobSha = git('rev-parse', 'HEAD:.env').trim();
  return {
    dir,
    blobSha,
    registry,
    setProtectSecrets: (v) => { protectSecrets = v; }
  };
}

test('git diff omits secret files and blocks direct secret paths while keeping safe files visible', async (t) => {
  const { registry, setProtectSecrets } = setupGitRepo(t);

  // Unstaged diff without path
  const diffAll = await registry.callTool('git', { action: 'diff' });
  assert.match(diffAll, /app\.js/);
  assert.doesNotMatch(diffAll, /working_tree_secret_value/);
  assert.doesNotMatch(diffAll, /b\/\.env\b/);
  assert.match(diffAll, /omitted 1 protected secret file/);

  // Diff with directory path "."
  const diffDot = await registry.callTool('git', { action: 'diff', path: '.' });
  assert.match(diffDot, /app\.js/);
  assert.doesNotMatch(diffDot, /working_tree_secret_value/);
  assert.match(diffDot, /omitted 1 protected secret file/);

  // Staged diff omits both .env and certs/server.key, keeps app.js & .env.example
  const diffStaged = await registry.callTool('git', { action: 'diff', staged: true });
  assert.match(diffStaged, /app\.js/);
  assert.match(diffStaged, /\.env\.example/);
  assert.doesNotMatch(diffStaged, /unstaged_secret_value/);
  assert.doesNotMatch(diffStaged, /PRIVATE_KEY_UNSTAGED/);
  assert.match(diffStaged, /omitted 2 protected secret file/);

  // Direct secret path queries are rejected
  await assert.rejects(registry.callTool('git', { action: 'diff', path: '.env' }), /Secret Guard/);
  await assert.rejects(registry.callTool('git', { action: 'diff', path: 'certs/server.key', staged: true }), /Secret Guard/);

  // Safe template direct diff works
  const diffExample = await registry.callTool('git', { action: 'diff', path: '.env.example', staged: true });
  assert.match(diffExample, /example_updated/);

  // Disabling Protect Secrets restores visibility
  setProtectSecrets(false);
  const diffEnvUnprotected = await registry.callTool('git', { action: 'diff', path: '.env' });
  assert.match(diffEnvUnprotected, /working_tree_secret_value/);
});

test('git show omits secret files from commits (including colon-containing refs) and blocks HEAD:.env and raw blob SHAs', async (t) => {
  const { registry, blobSha, setProtectSecrets } = setupGitRepo(t);

  const showStat = await registry.callTool('git', { action: 'show', ref: 'HEAD', patch: false });
  assert.match(showStat, /app\.js/);
  assert.match(showStat, /\.env\.example/);
  assert.doesNotMatch(showStat, /certs\/server\.key/);
  assert.doesNotMatch(showStat, /\s\.env\s+\|/);
  assert.match(showStat, /omitted 2 protected secret file/);

  const showPatch = await registry.callTool('git', { action: 'show', ref: 'HEAD', patch: true });
  assert.match(showPatch, /app\.js/);
  assert.match(showPatch, /changeme/);
  assert.doesNotMatch(showPatch, /initial_secret_value/);
  assert.doesNotMatch(showPatch, /PRIVATE_KEY_INITIAL/);
  assert.match(showPatch, /omitted 2 protected secret file/);

  // Regression (Bug 1): commit refs containing ":" (e.g., HEAD^{/initial} or reflog date) must still omit/redact secrets
  const showColonRef = await registry.callTool('git', { action: 'show', ref: 'HEAD@{2099-01-01 00:00:00}', patch: true });
  assert.match(showColonRef, /app\.js/);
  assert.doesNotMatch(showColonRef, /initial_secret_value/);
  assert.doesNotMatch(showColonRef, /PRIVATE_KEY_INITIAL/);
  assert.match(showColonRef, /omitted 2 protected secret file/);

  // Block <rev>:<path> to secret and allow <rev>:<safe template>
  await assert.rejects(registry.callTool('git', { action: 'show', ref: 'HEAD:.env' }), /Secret Guard/);
  const showExample = await registry.callTool('git', { action: 'show', ref: 'HEAD:.env.example' });
  assert.match(showExample, /changeme/);

  // Block raw blob SHA of secret
  await assert.rejects(registry.callTool('git', { action: 'show', ref: blobSha }), /Secret Guard/);

  // Disabling Protect Secrets restores full access
  setProtectSecrets(false);
  const showEnv = await registry.callTool('git', { action: 'show', ref: 'HEAD:.env' });
  assert.match(showEnv, /initial_secret_value/);
});
