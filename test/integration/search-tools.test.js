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

  it('enforces the 25,000-char output ceiling and default per-file match cap', async (t) => {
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
      path: 'big.txt',
      context_lines: 1
    });
    assert.equal(capped.isError, false);
    assertWithinBudget(capped.text, 25000, 'search_files');

    const perFile = await registry.callToolDetailed('search_files', {
      query: 'PAG_HIT_'
    });
    assert.match(perFile.text, /z_file1\.js/);
    assert.match(perFile.text, /z_file2\.js/);
    assert.match(perFile.text, /\+10 more matches/);
  });

  it('searches inside a git repo while respecting Secret Guard and .gitignore', async (t) => {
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
    assert.ok(['rg', 'js'].includes(res.meta?.backend), `Expected rg or js backend, got ${res.meta?.backend}`);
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

  it('throws SECRET_GUARD on search_files(.ssh), omits secrets from project_summary, and preserves @alias/ file_pattern and context_lines parity', async (t) => {
    const extraDir = createTempDir(t, 'emcp-srch-extra-');
    writeFiles(extraDir, {
      'src/util.js': 'const ALPHA = 1;\n',
      'other/readme.txt': 'ALPHA text\n'
    });
    const ctxLinesFile = [
      'line1',
      'HIT_ONE',
      'after_one_1',
      'HIT_TWO',
      'after_two_1',
      'after_two_2',
      'line7',
      'line8',
      'HIT_THREE',
      'after_three_1'
    ].join('\n') + '\n';

    const { registry } = createTestRegistry(t, {
      files: {
        '.env': 'ENV_SECRET=1\n',
        '.ssh/id_rsa': 'SSH_PRIVATE\n',
        'certs/prod.key': 'KEY_PRIVATE\n',
        'index.js': 'console.log("hi");\n',
        'ctx.txt': ctxLinesFile
      },
      extraRoots: [{ alias: 'lib', path: extraDir, readOnly: false }],
      protectSecrets: true
    });

    // search_files on sensitive directory throws SECRET_GUARD
    await assertRejectsCode(() => registry.callTool('search_files', { query: 'SSH', path: '.ssh' }), 'SECRET_GUARD');
    await assertRejectsCode(() => registry.callTool('search_files', { query: 'ENV', path: '.env' }), 'SECRET_GUARD');

    // project_summary excludes secret files from its tree
    const sumRes = await registry.callToolDetailed('project_summary', {});
    assert.equal(sumRes.isError, false);
    assert.equal(sumRes.text.includes('.env'), false);
    assert.equal(sumRes.text.includes('.key'), false);

    // @alias/ file_pattern works when searching inside @lib
    const aliasSearch = await registry.callToolDetailed('search_files', {
      query: 'ALPHA',
      path: '@lib',
      file_pattern: '@lib/src/*.js'
    });
    assert.match(aliasSearch.text, /@lib\/src\/util\.js/);
    assert.equal(aliasSearch.text.includes('readme.txt'), false);

    // ctx > 0 shows leading/trailing '-' context lines and '--' hunk separator across both directory and single-file paths
    const ctxFast = await registry.callToolDetailed('search_files', {
      query: 'HIT_ONE',
      context_lines: 2
    });
    assert.match(ctxFast.text, /1- line1/);
    assert.match(ctxFast.text, /2: HIT_ONE/);
    assert.match(ctxFast.text, /3- after_one_1/);
    assert.match(ctxFast.text, /4- HIT_TWO/);
    assert.equal(ctxFast.text.includes('HIT_THREE'), false);
    assert.equal(ctxFast.text.includes('line7'), false);

    const ctxJs = await registry.callToolDetailed('search_files', {
      query: 'HIT_ONE',
      path: 'ctx.txt',
      context_lines: 2
    });
    assert.match(ctxJs.text, /1- line1/);
    assert.match(ctxJs.text, /2: HIT_ONE/);
    assert.match(ctxJs.text, /3- after_one_1/);
    assert.match(ctxJs.text, /4- HIT_TWO/);
    assert.equal(ctxJs.text.includes('HIT_THREE'), false);
  });

  it('supports offset pagination, AbortSignal cancellation, centralized secret/path redaction, and actionable errors', async (t) => {
    const secretTok = 'SUPER_SECRET_TOKEN_XYZ_999';
    const { registry, dir } = createTestRegistry(t, {
      redactSecrets: (s) => String(s ?? '').replaceAll(secretTok, '[REDACTED]'),
      files: {
        'a.txt': 'PAGINATE_HIT\n',
        'b.txt': 'PAGINATE_HIT\n',
        'c.txt': 'PAGINATE_HIT\n',
        'leak.txt': `token=${secretTok}\n`
      }
    });
    fs.writeFileSync(path.join(dir, 'bin.dat'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

    // find_files offset pagination
    const f1 = await registry.callToolDetailed('find_files', { pattern: '*.txt', limit: 2, offset: 0 });
    assert.equal(f1.meta.matchCount, 2);
    assert.equal(f1.meta.totalMatches, 4);
    assert.equal(f1.meta.nextOffset, 2);
    assert.match(f1.text, /pass offset=2 to continue/);

    const f2 = await registry.callToolDetailed('find_files', { pattern: '*.txt', limit: 2, offset: 2 });
    assert.equal(f2.meta.matchCount, 2);
    assert.equal(f2.meta.nextOffset, undefined);

    const fPast = await registry.callToolDetailed('find_files', { pattern: '*.txt', limit: 2, offset: 99 });
    assert.equal(fPast.meta.matchCount, 0);
    assert.match(fPast.text, /No more matches/);

    // search_files offset pagination
    const sAll = await registry.callToolDetailed('search_files', { query: 'PAGINATE_HIT', files_only: true });
    assert.equal(sAll.meta.totalMatchingFiles, 3);
    const sPage2 = await registry.callToolDetailed('search_files', { query: 'PAGINATE_HIT', files_only: true, offset: 1 });
    assert.equal(sPage2.meta.offset, 1);
    assert.equal(sPage2.meta.matchedPaths.length, 2);
    const sPast = await registry.callToolDetailed('search_files', { query: 'PAGINATE_HIT', offset: 10 });
    assert.match(sPast.text, /No more matching files/);

    // AbortSignal propagation
    const ac = new AbortController();
    ac.abort();
    const sAborted = await registry.callToolDetailed('search_files', { query: 'PAGINATE_HIT' }, '', 'MCP', '', null, { signal: ac.signal });
    assert.match(sAborted.text, /search aborted/);
    const fAborted = await registry.callToolDetailed('find_files', { pattern: '*.txt' }, '', 'MCP', '', null, { signal: ac.signal });
    assert.match(fAborted.text, /search aborted/);

    // Centralized output guardrail redacts secrets even in read_files
    const readLeak = await registry.callToolDetailed('read_files', { path: 'leak.txt' });
    assert.equal(readLeak.text.includes(secretTok), false);
    assert.match(readLeak.text, /\[REDACTED\]/);

    // Actionable BINARY_FILE error suggests list_directory
    await assertRejectsCode(() => registry.callTool('read_files', { path: 'bin.dat' }), 'BINARY_FILE');
    await assert.rejects(() => registry.callTool('read_files', { path: 'bin.dat' }), /list_directory/);

    // Actionable READ_ONLY error lists available read-only presets
    const { registry: roReg } = createTestRegistry(t, {
      readOnly: true,
      presets: { check: { argv: ['node', '-v'], readOnly: true } },
      files: { 'a.txt': 'hi\n' }
    });
    await assert.rejects(
      () => roReg.callTool('write_files', { files: [{ path: 'a.txt', content: 'x' }] }),
      /Read-only presets available via run_preset: check/
    );
  });
});
