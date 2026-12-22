'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTestRegistry, createGitRepo, createTempDir, createGitHelper, writeFiles } = require('../helpers/workspace');
const { assertNoSecretLeak, assertWithinBudget, assertRejectsCode } = require('../helpers/assertions');
const { requireCapability } = require('../helpers/capabilities');

describe('search_files and find_files integration', () => {
  it('skips protected secret files and .gitignore ** trees and rejects unsafe ReDoS regexes', async (t) => {
    const { registry } = createTestRegistry(t, {
      files: {
        '.env': 'FIND_ME=SECRET_VALUE_999\n',
        'src/app.js': 'const FIND_ME = "visible";\n',
        '.gitignore': 'ignored_tree/**\n',
        'ignored_tree/deep/nested/skip.js': 'const NEEDLE_GI = 1;\n'
      }
    });

    const res = await registry.callToolDetailed('search_files', { query: 'FIND_ME' });
    assert.equal(res.isError, false);
    assert.match(res.text, /src\/app\.js/);
    assertNoSecretLeak(res.text, ['SECRET_VALUE_999']);
    assert.match(res.text, /skipped 1 protected secret file/);

    const giRes = await registry.callToolDetailed('search_files', { query: 'NEEDLE_GI' });
    assert.equal(giRes.text.includes('skip.js'), false);

    await assert.rejects(
      () => registry.callTool('search_files', { query: '(a+)+$', regex: true }),
      /Unsafe regex/
    );
  });

  it('enforces the 25,000-char output ceiling, per-file match caps, and offset pagination', async (t) => {
    const huge = Array.from({ length: 400 }, (_, i) => `match_token_${i} ` + 'z'.repeat(180)).join('\n');
    const thirty = Array.from({ length: 30 }, (_, i) => `const PAG_HIT_${i} = ${i};`).join('\n') + '\n';
    const { registry } = createTestRegistry(t, {
      files: {
        'big.txt': huge,
        'z_file1.js': thirty,
        'z_file2.js': thirty
      }
    });

    const capped = await registry.callToolDetailed('search_files', {
      query: 'match_token_',
      max_matches_per_file: 100,
      context_lines: 1
    });
    assert.equal(capped.isError, false);
    assertWithinBudget(capped.text, 25000, 'search_files');

    const p1 = await registry.callToolDetailed('search_files', {
      query: 'PAG_HIT_',
      max_matches_per_file: 2,
      offset: 0
    });
    assert.match(p1.text, /z_file1\.js/);
    assert.match(p1.text, /z_file2\.js/);
    assert.match(p1.text, /\+28 more matches/);

    const p2 = await registry.callToolDetailed('search_files', {
      query: 'PAG_HIT_',
      max_matches_per_file: 2,
      offset: 1
    });
    assert.match(p2.text, /skipped first 1 matching file/);
  });

  it('uses fast backend (rg or git-grep) inside a git repo while respecting Secret Guard and .gitignore', async (t) => {
    if (!requireCapability(t, 'git')) return;
    const { dir, git } = createGitRepo(t, {
      'src/hello.js': 'const alpha = 1;\nconst FIND_FAST_TOKEN = 42;\nconst omega = 2;\n',
      '.gitignore': 'ignored_out/**\n'
    });
    writeFiles(dir, {
      '.env': 'FIND_FAST_TOKEN=super_secret_value\n',
      'ignored_out/sub/skip.js': 'const FIND_FAST_TOKEN = 0;\n'
    });
    git('status');

    const { registry } = createTestRegistry(t, { dir });
    const res = await registry.callToolDetailed('search_files', { query: 'FIND_FAST_TOKEN', context_lines: 1 });
    assert.ok(['rg', 'git-grep'].includes(res.meta?.backend), `Expected fast backend, got ${res.meta?.backend}`);
    assert.match(res.text, /src\/hello\.js/);
    assert.match(res.text, /2: const FIND_FAST_TOKEN = 42;/);
    assertNoSecretLeak(res.text, ['super_secret_value']);
    assert.equal(res.text.includes('skip.js'), false);
  });

  it('searches across git submodules while enforcing Secret Guard inside submodules', async (t) => {
    if (!requireCapability(t, 'gitSubmodule')) return;
    const subSrc = createTempDir(t, 'emcp-subsrc-');
    const subGit = createGitHelper(t, subSrc);
    subGit('init');
    subGit('config', 'user.email', 'test@example.com');
    subGit('config', 'user.name', 'Test');
    writeFiles(subSrc, { 'subfile.js': 'const SUB_NEEDLE = 101;\n' });
    subGit('add', 'subfile.js');
    subGit('commit', '-m', 'sub init');

    const { dir, git } = createGitRepo(t, { 'root.js': 'const SUB_NEEDLE = 1;\n' });
    git('-c', 'protocol.file.allow=always', 'submodule', 'add', subSrc, 'modules/sub');
    git('commit', '-m', 'add submodule');
    fs.writeFileSync(path.join(dir, 'modules', 'sub', '.env'), 'SUB_NEEDLE=secret_in_sub\n');

    const { registry } = createTestRegistry(t, { dir });
    const rootSearch = await registry.callToolDetailed('search_files', { query: 'SUB_NEEDLE' });
    assert.match(rootSearch.text, /root\.js/);
    assert.match(rootSearch.text, /modules\/sub\/subfile\.js/);
    assertNoSecretLeak(rootSearch.text, ['secret_in_sub']);

    const subSearch = await registry.callToolDetailed('search_files', { query: 'SUB_NEEDLE', path: 'modules/sub' });
    assert.match(subSearch.text, /modules\/sub\/subfile\.js/);
    assertNoSecretLeak(subSearch.text, ['secret_in_sub']);
  });

  it('enforces Secret Guard in list_directory and find_files and matches directory-segment file_pattern substrings under fast backends', async (t) => {
    const { registry, state } = createTestRegistry(t, {
      files: {
        '.env': 'SECRET=1\n',
        '.env.example': 'EXAMPLE=1\n',
        '.ssh/id_rsa': 'PRIVATE_KEY\n',
        '.aws/credentials': 'AWS_SECRET=1\n',
        'certs/server.key': 'KEY_DATA\n',
        'src/nested/service.js': 'export const DIR_SUBSTR_TOKEN = 7;\n'
      },
      protectSecrets: true
    });

    // list_directory blocks .ssh and omits sensitive files at depth 1 & depth 3 while preserving .env.example
    await assertRejectsCode(() => registry.callTool('list_directory', { path: '.ssh' }), 'SECRET_GUARD');
    const d1 = await registry.callTool('list_directory', { path: '.', depth: 1 });
    assert.equal(/\n\.env \(/.test(d1), false);
    assert.equal(d1.includes('.ssh/'), false);
    assert.match(d1, /\.env\.example/);
    const d3 = await registry.callTool('list_directory', { path: '.', depth: 3 });
    assert.equal(d3.includes('id_rsa'), false);
    assert.equal(d3.includes('credentials'), false);
    assert.equal(d3.includes('server.key'), false);
    assert.match(d3, /\.env\.example/);

    // find_files blocks .ssh and omits .env / *.key
    await assertRejectsCode(() => registry.callTool('find_files', { pattern: '*', path: '.ssh' }), 'SECRET_GUARD');
    const foundAll = await registry.callTool('find_files', { pattern: '*' });
    assert.equal(/\n\.env(\n|$)/.test(foundAll), false);
    assert.equal(foundAll.includes('server.key'), false);
    assert.equal(foundAll.includes('id_rsa'), false);
    assert.match(foundAll, /\.env\.example/);
    assert.match(foundAll, /skipped \d+ protected secret file/);

    // Disabling protectSecrets restores visibility
    state.protectSecrets = false;
    const foundUnprotected = await registry.callTool('find_files', { pattern: '*.key' });
    assert.match(foundUnprotected, /certs\/server\.key/);

    // Plain substring file_pattern matching directory segments works under fast backend (rg / git-grep)
    if (!requireCapability(t, 'git')) return;
    const { dir } = createGitRepo(t, {
      'src/nested/service.js': 'export const DIR_SUBSTR_TOKEN = 7;\n',
      'other/file.js': 'export const DIR_SUBSTR_TOKEN = 9;\n'
    });
    const repoReg = createTestRegistry(t, { dir }).registry;
    const byDir = await repoReg.callToolDetailed('search_files', { query: 'DIR_SUBSTR_TOKEN', file_pattern: 'src' });
    assert.match(byDir.text, /src\/nested\/service\.js/);
    assert.equal(byDir.text.includes('other/file.js'), false);

    const byNested = await repoReg.callToolDetailed('search_files', { query: 'DIR_SUBSTR_TOKEN', file_pattern: 'src/nested' });
    assert.match(byNested.text, /src\/nested\/service\.js/);
    assert.equal(byNested.text.includes('other/file.js'), false);
  });
});
