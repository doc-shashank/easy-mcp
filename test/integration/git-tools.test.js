'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { findSensitiveGitPaths, redactSensitiveDiffOutput } = require('../../server/tools/core/git');
const { createTestRegistry, createGitRepo, createTempDir, createGitHelper, writeFiles } = require('../helpers/workspace');
const { assertRejectsCode, assertNoSecretLeak, assertWithinBudget } = require('../helpers/assertions');
const { requireCapability } = require('../helpers/capabilities');

function setupSecretGitRepo(t) {
  const { dir, git } = createGitRepo(t, {
    'app.js': 'const a = 1;\n',
    '.env': 'API_KEY=initial_secret_value\n',
    '.env.example': 'API_KEY=changeme\n',
    'certs/server.key': 'PRIVATE_KEY_INITIAL\n'
  });

  // Unstaged + staged + working-tree edits
  writeFiles(dir, {
    'app.js': 'const a = 2;\n',
    '.env': 'API_KEY=unstaged_secret_value\n',
    '.env.example': 'API_KEY=example_updated\n',
    'certs/server.key': 'PRIVATE_KEY_UNSTAGED\n'
  });
  git('add', 'app.js', '.env', '.env.example', 'certs/server.key');
  writeFiles(dir, {
    '.env': 'API_KEY=working_tree_secret_value\n',
    'app.js': 'const a = 3;\n'
  });

  const blobSha = git('rev-parse', 'HEAD:.env').trim();
  const harness = createTestRegistry(t, { dir, protectSecrets: true, disableShell: true });
  return { ...harness, git, blobSha };
}

describe('git tool Secret Guard, caps, and repo_path boundaries', () => {
  it('git diff omits secret files, blocks direct secret paths, permits safe templates, and respects protectSecrets=false', async (t) => {
    if (!requireCapability(t, 'git')) return;
    const { state, registry } = setupSecretGitRepo(t);

    const diffAll = await registry.callTool('git', { action: 'diff' });
    assert.match(diffAll, /app\.js/);
    assertNoSecretLeak(diffAll, ['working_tree_secret_value']);
    assert.match(diffAll, /omitted 1 protected secret file/);

    const diffDot = await registry.callTool('git', { action: 'diff', path: '.' });
    assertNoSecretLeak(diffDot, ['working_tree_secret_value']);

    const diffStaged = await registry.callTool('git', { action: 'diff', staged: true });
    assert.match(diffStaged, /app\.js/);
    assert.match(diffStaged, /\.env\.example/);
    assertNoSecretLeak(diffStaged, ['unstaged_secret_value', 'PRIVATE_KEY_UNSTAGED']);
    assert.match(diffStaged, /omitted 2 protected secret file/);

    await assertRejectsCode(() => registry.callTool('git', { action: 'diff', path: '.env' }), 'SECRET_GUARD');
    await assertRejectsCode(() => registry.callTool('git', { action: 'diff', path: 'certs/server.key', staged: true }), 'SECRET_GUARD');

    const diffExample = await registry.callTool('git', { action: 'diff', path: '.env.example', staged: true });
    assert.match(diffExample, /example_updated/);

    state.protectSecrets = false;
    const diffUnprotected = await registry.callTool('git', { action: 'diff', path: '.env' });
    assert.match(diffUnprotected, /working_tree_secret_value/);
  });

  it('git show omits secrets from commits (including colon-containing refs) and blocks HEAD:.env and raw blob SHAs', async (t) => {
    if (!requireCapability(t, 'git')) return;
    const { state, registry, blobSha } = setupSecretGitRepo(t);

    const showStat = await registry.callTool('git', { action: 'show', ref: 'HEAD', patch: false });
    assert.match(showStat, /app\.js/);
    assert.match(showStat, /\.env\.example/);
    assert.equal(showStat.includes('certs/server.key'), false);
    assert.match(showStat, /omitted 2 protected secret file/);

    const showPatch = await registry.callTool('git', { action: 'show', ref: 'HEAD', patch: true });
    assertNoSecretLeak(showPatch, ['initial_secret_value', 'PRIVATE_KEY_INITIAL']);
    assert.match(showPatch, /changeme/);

    // Commit refs containing ":" must still redact secrets
    const showColonRef = await registry.callTool('git', { action: 'show', ref: 'HEAD@{2099-01-01 00:00:00}', patch: true });
    assertNoSecretLeak(showColonRef, ['initial_secret_value', 'PRIVATE_KEY_INITIAL']);

    await assertRejectsCode(() => registry.callTool('git', { action: 'show', ref: 'HEAD:.env' }), 'SECRET_GUARD');
    await assertRejectsCode(() => registry.callTool('git', { action: 'show', ref: blobSha }), 'SECRET_GUARD');

    const showExample = await registry.callTool('git', { action: 'show', ref: 'HEAD:.env.example' });
    assert.match(showExample, /changeme/);

    state.protectSecrets = false;
    const showEnv = await registry.callTool('git', { action: 'show', ref: 'HEAD:.env' });
    assert.match(showEnv, /initial_secret_value/);
  });

  it('preserves Secret Guard omission notice when git diff or git show exceeds the 25,000-char cap', async (t) => {
    if (!requireCapability(t, 'git')) return;
    const { dir, git } = createGitRepo(t, { 'app.txt': 'initial\n', '.env': 'SECRET_KEY=initial\n' });
    const bigChange = Array.from({ length: 450 }, (_, i) => `added_line_${i}_${'q'.repeat(70)}`).join('\n') + '\n';
    writeFiles(dir, { 'app.txt': bigChange, '.env': 'SECRET_KEY=changed_secret_value\n' });

    const { registry } = createTestRegistry(t, { dir, protectSecrets: true });
    const diffRes = await registry.callToolDetailed('git', { action: 'diff' });
    assert.equal(diffRes.isError, false);
    assertWithinBudget(diffRes.text, 25000, 'git diff');
    assert.match(diffRes.text, /omitted 1 protected secret file/);
    assertNoSecretLeak(diffRes.text, ['changed_secret_value']);

    git('add', '.');
    git('commit', '-m', 'big change');

    const showRes = await registry.callToolDetailed('git', { action: 'show', ref: 'HEAD', patch: true });
    assert.equal(showRes.isError, false);
    assertWithinBudget(showRes.text, 25000, 'git show');
    assert.match(showRes.text, /omitted 1 protected secret file/);
    assertNoSecretLeak(showRes.text, ['changed_secret_value']);
  });

  it('operates on submodules via repo_path while enforcing Secret Guard and repository boundary', async (t) => {
    if (!requireCapability(t, 'gitSubmodule')) return;
    const subSrc = createTempDir(t, 'emcp-gitsub-');
    const subGit = createGitHelper(t, subSrc);
    subGit('init');
    subGit('config', 'user.email', 'test@example.com');
    subGit('config', 'user.name', 'Test');
    writeFiles(subSrc, { 'subfile.js': 'const v = 1;\n' });
    subGit('add', 'subfile.js');
    subGit('commit', '-m', 'sub init');

    const { dir, git } = createGitRepo(t, { 'root.js': 'const r = 1;\n' });
    git('-c', 'protocol.file.allow=always', 'submodule', 'add', subSrc, 'modules/sub');
    git('commit', '-m', 'add submodule');
    fs.writeFileSync(path.join(dir, 'modules', 'sub', '.env'), 'SECRET=1\n');
    fs.writeFileSync(path.join(dir, 'modules', 'sub', 'subfile.js'), 'const v = 2;\n');

    const { registry } = createTestRegistry(t, { dir });
    assert.match(await registry.callTool('git', { action: 'status', repo_path: 'modules/sub' }), /subfile\.js/);
    assert.match(await registry.callTool('git', { action: 'diff', repo_path: 'modules/sub' }), /const v = 2;/);
    assert.match(await registry.callTool('git', { action: 'log', repo_path: 'modules/sub', limit: 5 }), /sub init/);

    await assertRejectsCode(() => registry.callTool('git', { action: 'diff', repo_path: 'modules/sub', path: '.env' }), 'SECRET_GUARD');
    await assert.rejects(() => registry.callTool('git', { action: 'diff', repo_path: 'modules/sub', path: '../root.js' }), /escapes repository/i);
  });

  it('supports git log, git branches, blocks tree objects containing secrets, and detects renamed/quoted secret paths', async (t) => {
    if (!requireCapability(t, 'git')) return;
    const { registry, git } = setupSecretGitRepo(t);

    // git log with limit, path filter, and invalid limit rejection
    const logAll = await registry.callTool('git', { action: 'log', limit: 5 });
    assert.match(logAll, /initial commit/);
    const logPath = await registry.callTool('git', { action: 'log', path: 'app.js', limit: 1 });
    assert.match(logPath, /initial commit/);
    await assert.rejects(() => registry.callTool('git', { action: 'log', limit: 0 }), /integer between 1 and 100/i);

    // git branches
    const branches = await registry.callTool('git', { action: 'branches' });
    assert.match(branches, /\*\s+main/);

    // git show on tree object containing secrets is blocked by Secret Guard
    const rootTreeSha = git('rev-parse', 'HEAD^{tree}').trim();
    await assertRejectsCode(() => registry.callTool('git', { action: 'show', ref: rootTreeSha }), 'SECRET_GUARD');
    await assertRejectsCode(() => registry.callTool('git', { action: 'show', ref: 'HEAD:certs' }), 'SECRET_GUARD');

    // findSensitiveGitPaths detects rename (R) and copy (C) touching secrets
    const renameOut = ['R100', 'public.txt', '.env', 'C090', 'certs/server.key', 'copy.txt', 'M', 'app.js'].join('\0') + '\0';
    const found = findSensitiveGitPaths(renameOut);
    assert.equal(found.includes('.env'), true);
    assert.equal(found.includes('certs/server.key'), true);
    assert.equal(found.includes('app.js'), false);

    // redactSensitiveDiffOutput strips quoted-path secret sections while preserving safe sections
    const quotedDiff = [
      'diff --git "a/my dir/.env" "b/my dir/.env"',
      '--- "a/my dir/.env"',
      '+++ "b/my dir/.env"',
      '+API_SECRET=SHOULD_BE_STRIPPED',
      'diff --git a/app.js b/app.js',
      '--- a/app.js',
      '+++ b/app.js',
      '+const visible = true;'
    ].join('\n');
    const redacted = redactSensitiveDiffOutput(quotedDiff);
    assertNoSecretLeak(redacted, ['SHOULD_BE_STRIPPED']);
    assert.match(redacted, /const visible = true;/);
  });

  it('blocks Secret Guard bypass when renaming or copying a secret file (.env -> public.txt) in git diff and git show', async (t) => {
    if (!requireCapability(t, 'git')) return;
    const { dir, git } = createGitRepo(t, {
      '.env': 'SUPER_SECRET_RENAME_TOKEN=TOP_SECRET_999\n',
      'app.js': 'export const ok = 1;\n'
    });
    const { registry } = createTestRegistry(t, { dir, protectSecrets: true });

    // Rename .env -> public.txt (staged rename R100)
    git('mv', '.env', 'public.txt');
    const stagedAll = await registry.callTool('git', { action: 'diff', staged: true });
    assertNoSecretLeak(stagedAll, ['TOP_SECRET_999', 'SUPER_SECRET_RENAME_TOKEN']);
    assert.match(stagedAll, /omitted \d+ protected secret/);

    // Direct path filter on the renamed destination must still redact/omit secret content
    const stagedPublic = await registry.callTool('git', { action: 'diff', staged: true, path: 'public.txt' });
    assertNoSecretLeak(stagedPublic, ['TOP_SECRET_999', 'SUPER_SECRET_RENAME_TOKEN']);

    // Commit the rename -> git show with patch must also omit both source and destination
    git('commit', '-m', 'rename env to public');
    const shown = await registry.callTool('git', { action: 'show', ref: 'HEAD', patch: true });
    assertNoSecretLeak(shown, ['TOP_SECRET_999', 'SUPER_SECRET_RENAME_TOKEN']);
    assert.match(shown, /omitted \d+ protected secret/);

    // Unit-level verification: findSensitiveGitPaths adds BOTH sides on R/C when either side is sensitive
    const both = findSensitiveGitPaths(['R100', '.env', 'public.txt', 'C100', 'certs/server.key', 'copied.txt'].join('\0') + '\0');
    assert.equal(both.includes('.env'), true);
    assert.equal(both.includes('public.txt'), true);
    assert.equal(both.includes('certs/server.key'), true);
    assert.equal(both.includes('copied.txt'), true);
  });
});
