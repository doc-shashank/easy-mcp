'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTestRegistry, createGitRepo, createTempDir, createGitHelper, writeFiles } = require('../helpers/workspace');
const { assertNoSecretLeak, assertWithinBudget } = require('../helpers/assertions');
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
});
