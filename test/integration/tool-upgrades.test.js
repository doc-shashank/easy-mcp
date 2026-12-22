'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTestRegistry, createTempDir, createGitRepo, writeFiles } = require('../helpers/workspace');
const { assertRejectsCode } = require('../helpers/assertions');
const { requireCapability } = require('../helpers/capabilities');
const { tools: webTools, htmlToReadableText } = require('../../server/tools/core/web');

describe('tool upgrades integration suite', () => {
  it('background_job(status) supports wait_ms, incremental offset, and diagnostic-preserving slicing', async (t) => {
    const { registry } = createTestRegistry(t, { disableShell: false });
    // Start a short-lived job that emits an early error followed by >8 KB of trailing output
    const script = [
      'console.log("START_MARKER");',
      'console.error("src/app.js:12: error TS2345: Argument of type number is not assignable");',
      'for (let i = 0; i < 200; i++) console.log("teardown line " + i + " " + "x".repeat(40));',
      'setTimeout(() => { console.log("FINAL_DONE_LINE"); process.exit(0); }, 350);'
    ].join(' ');
    const started = await registry.callToolDetailed('background_job', {
      action: 'start',
      command: `"${process.execPath}" -e ${JSON.stringify(script)}`
    });
    assert.equal(started.isError, false);
    const jobId = started.meta.id;
    assert.ok(jobId);

    // Wait for completion in a single status call via wait_ms
    const st1 = await registry.callToolDetailed('background_job', {
      action: 'status',
      id: jobId,
      wait_ms: 5000,
      max_output_chars: 4000
    });
    assert.equal(st1.meta.status, 'exited');
    assert.equal(st1.meta.exitCode, 0);
    assert.equal(typeof st1.meta.log_offset, 'number');
    assert.ok(st1.meta.log_offset > 8000);
    // Diagnostic-preserving slice keeps the early TS2345 error despite >8 KB trailing noise!
    assert.match(st1.text, /error TS2345/);
    assert.match(st1.text, /FINAL_DONE_LINE/);
    assert.ok(st1.text.length <= 4000);

    // Incremental offset at log_offset returns no new output
    const st2 = await registry.callToolDetailed('background_job', {
      action: 'status',
      id: jobId,
      offset: st1.meta.log_offset
    });
    assert.match(st2.text, /\(no new output\)/);
  });

  it('execute_command and background_job(start) support jail-checked cwd including @alias roots', async (t) => {
    const extraDir = createTempDir(t, 'emcp-shell-extra-');
    writeFiles(extraDir, { 'extra-marker.txt': 'from-extra\n' });
    const { registry } = createTestRegistry(t, {
      disableShell: false,
      extraRoots: [{ alias: 'shared', path: extraDir, readOnly: false }],
      files: {
        'packages/api/marker.txt': 'from-api\n'
      }
    });

    const r1 = await registry.callToolDetailed('execute_command', {
      command: `"${process.execPath}" -e "console.log(process.cwd())"`,
      cwd: 'packages/api'
    });
    assert.equal(r1.isError, false);
    assert.equal(r1.meta.cwd, 'packages/api');
    assert.ok(r1.text.toLowerCase().includes(path.join('packages', 'api').toLowerCase()));

    const r2 = await registry.callToolDetailed('execute_command', {
      command: `"${process.execPath}" -e "console.log(require('fs').existsSync('extra-marker.txt'))"`,
      cwd: '@shared'
    });
    assert.equal(r2.isError, false);
    assert.equal(r2.meta.cwd, '@shared');
    assert.match(r2.text, /true/);

    // Jail escape must be rejected
    await assert.rejects(() => registry.callToolDetailed('execute_command', {
      command: `"${process.execPath}" -e "console.log(1)"`,
      cwd: '..'
    }));

    // Non-directory cwd must fail with VALIDATION_ERROR
    await assertRejectsCode(() => registry.callToolDetailed('execute_command', {
      command: `"${process.execPath}" -e "console.log(1)"`,
      cwd: 'packages/api/marker.txt'
    }), 'VALIDATION_ERROR');
  });

  it('find_files and search_files support exclude_pattern and fast multi-root search', async (t) => {
    const extraDir = createTempDir(t, 'emcp-search-extra-');
    writeFiles(extraDir, {
      'src/util.js': 'const NEEDLE_TOKEN = 42;\n',
      'src/util.test.js': 'const NEEDLE_TOKEN = 99;\n'
    });
    const { registry } = createTestRegistry(t, {
      extraRoots: [{ alias: 'lib', path: extraDir, readOnly: false }],
      files: {
        'src/main.js': 'const NEEDLE_TOKEN = 1;\n',
        'src/main.test.js': 'const NEEDLE_TOKEN = 2;\n',
        'fixtures/sample.js': 'const NEEDLE_TOKEN = 3;\n'
      }
    });

    // find_files with exclude_pattern array
    const found = await registry.callToolDetailed('find_files', {
      pattern: '*.js',
      all_roots: true,
      exclude_pattern: ['*.test.js', 'fixtures/**']
    });
    assert.equal(found.isError, false);
    assert.ok(found.meta.matches.includes('src/main.js'));
    assert.ok(found.meta.matches.includes('@lib/src/util.js'));
    assert.equal(found.meta.matches.some(m => m.endsWith('.test.js') || m.includes('fixtures/')), false);

    // search_files with all_roots + exclude_pattern
    const searched = await registry.callToolDetailed('search_files', {
      query: 'NEEDLE_TOKEN',
      all_roots: true,
      exclude_pattern: ['*.test.js', 'fixtures/**']
    });
    assert.equal(searched.isError, false);
    assert.match(searched.text, /src\/main\.js/);
    assert.match(searched.text, /@lib\/src\/util\.js/);
    assert.doesNotMatch(searched.text, /\.test\.js/);
    assert.doesNotMatch(searched.text, /fixtures\/sample\.js/);
  });

  it('git supports ref-to-ref diff, blame with line range, and log grep/search filters', async (t) => {
    if (!requireCapability(t, 'git')) return;
    const { dir, git } = createGitRepo(t, {
      'app.js': 'function alpha() {\n  return 1;\n}\n',
      '.env': 'SECRET_KEY=topsecret\n'
    });
    fs.writeFileSync(path.join(dir, 'app.js'), 'function alpha() {\n  return 2;\n}\nfunction beta() {\n  return "PICKAXE_MARKER";\n}\n');
    fs.writeFileSync(path.join(dir, '.env'), 'SECRET_KEY=updatedsecret\n');
    git('add', 'app.js', '.env');
    git('commit', '-m', 'feat: add beta function');

    const { registry } = createTestRegistry(t, { dir });

    // Ref-to-ref diff (HEAD~1 to HEAD) with Secret Guard active
    const diffRes = await registry.callToolDetailed('git', {
      action: 'diff',
      base: 'HEAD~1',
      ref: 'HEAD'
    });
    assert.equal(diffRes.isError, false);
    assert.match(diffRes.text, /PICKAXE_MARKER/);
    assert.doesNotMatch(diffRes.text, /updatedsecret/);
    assert.match(diffRes.text, /omitted 1 protected secret file/);

    // git blame with line range
    const blameRes = await registry.callToolDetailed('git', {
      action: 'blame',
      path: 'app.js',
      start_line: 4,
      end_line: 6
    });
    assert.equal(blameRes.isError, false);
    assert.match(blameRes.text, /PICKAXE_MARKER/);
    assert.doesNotMatch(blameRes.text, /function alpha/);

    // git blame on secret file blocked by Secret Guard
    await assertRejectsCode(() => registry.callToolDetailed('git', {
      action: 'blame',
      path: '.env'
    }), 'SECRET_GUARD');

    // git log with grep
    const grepRes = await registry.callToolDetailed('git', {
      action: 'log',
      grep: 'beta'
    });
    assert.equal(grepRes.isError, false);
    assert.match(grepRes.text, /add beta function/);
    assert.doesNotMatch(grepRes.text, /initial commit/);

    // git log with pickaxe search (-S)
    const searchRes = await registry.callToolDetailed('git', {
      action: 'log',
      search: 'PICKAXE_MARKER'
    });
    assert.equal(searchRes.isError, false);
    assert.match(searchRes.text, /add beta function/);
    assert.doesNotMatch(searchRes.text, /initial commit/);
  });

  it('file_outline reports line spans and read_file/read_files support symbol reads', async (t) => {
    const { registry } = createTestRegistry(t, {
      files: {
        'math.js': [
          'function add(a, b) {',
          '  return a + b;',
          '}',
          '',
          'function multiply(a, b) {',
          '  const res = a * b;',
          '  return res;',
          '}',
          ''
        ].join('\n')
      }
    });

    const outline = await registry.callToolDetailed('file_outline', { path: 'math.js' });
    assert.equal(outline.isError, false);
    assert.match(outline.text, /1-3: function add\(a, b\)/);
    assert.match(outline.text, /5-8: function multiply\(a, b\)/);

    const symRead = await registry.callToolDetailed('read_file', { path: 'math.js', symbol: 'multiply' });
    assert.equal(symRead.isError, false);
    assert.equal(symRead.meta.startLine, 5);
    assert.equal(symRead.meta.endLine, 8);
    assert.equal(symRead.meta.symbol, 'multiply');
    assert.match(symRead.text, /5\|function multiply/);
    assert.doesNotMatch(symRead.text, /function add/);

    const batchSym = await registry.callToolDetailed('read_files', {
      ranges: [{ path: 'math.js', symbol: 'add' }]
    });
    assert.equal(batchSym.isError, false);
    assert.match(batchSym.text, /1\|function add/);
    assert.doesNotMatch(batchSym.text, /function multiply/);

    await assertRejectsCode(() => registry.callToolDetailed('read_file', {
      path: 'math.js',
      symbol: 'nonExistent'
    }), 'SYMBOL_NOT_FOUND');

    await assertRejectsCode(() => registry.callToolDetailed('read_file', {
      path: 'math.js',
      symbol: 'add',
      start_line: 1
    }), 'VALIDATION_ERROR');
  });

  it('fetch_url preserves Markdown headings/code/links and paginates with offset', async () => {
    const sampleHtml = [
      '<html><body>',
      '<h1>API Guide</h1>',
      '<p>See <a href="/docs/auth">Auth Docs</a> for details.</p>',
      '<pre><code class="language-python">def greet(name):\n    if name:\n        return f"hi {name}"\n</code></pre>',
      '<p>' + 'Documentation body text. '.repeat(60) + '</p>',
      '</body></html>'
    ].join('\n');

    const md = htmlToReadableText(sampleHtml, 'https://example.com/guide');
    assert.match(md, /^# API Guide/m);
    assert.match(md, /\[Auth Docs\]\(https:\/\/example\.com\/docs\/auth\)/);
    assert.match(md, /```python\ndef greet\(name\):\n    if name:\n        return f"hi \{name\}"\n```/);

    const fetchTool = webTools.find(x => x.name === 'fetch_url');
    const mockDeps = {
      fetchUrl: async (u) => ({
        statusCode: 200,
        contentType: 'text/html',
        finalUrl: u,
        body: sampleHtml
      })
    };

    const page1 = await fetchTool.run({
      url: 'https://example.com/guide',
      max_chars: 600
    }, null, mockDeps);
    assert.equal(page1.isError, false);
    assert.ok(page1.text.length <= 600);
    assert.equal(typeof page1.meta.nextOffset, 'number');
    assert.match(page1.text, /pass offset=\d+ to continue/);

    const page2 = await fetchTool.run({
      url: 'https://example.com/guide',
      max_chars: 600,
      offset: page1.meta.nextOffset
    }, null, mockDeps);
    assert.equal(page2.isError, false);
    assert.equal(page2.meta.offset, page1.meta.nextOffset);
    assert.ok(page2.text.length <= 600);
    assert.match(page2.text, /Documentation body text\./);
  });

  it('allows pure read-only profile tool actions in Read-Only mode while blocking mutating actions', async (t) => {
    const { registry, profileManager } = createTestRegistry(t, {
      withProfiles: true,
      readOnly: true,
      files: {
        'package.json': JSON.stringify({ name: 'demo', scripts: { build: 'echo build', test: 'node --test' } }, null, 2)
      }
    });
    assert.ok(profileManager);
    profileManager.activateProfile('node');

    // node_script(list_only: true) works in Read-Only mode
    const listed = await registry.callToolDetailed('node_script', { list_only: true });
    assert.equal(listed.isError, false);
    assert.match(listed.text, /- build: echo build/);

    // node_script(script: "build") is blocked with READ_ONLY
    await assertRejectsCode(() => registry.callToolDetailed('node_script', { script: 'build' }), 'READ_ONLY');

    // node_test is blocked with READ_ONLY
    await assertRejectsCode(() => registry.callToolDetailed('node_test', {}), 'READ_ONLY');

    // node_script and node_typecheck remain visible in toolList() during Read-Only mode; node_test is hidden
    const visibleNames = registry.toolList().map(x => x.name);
    assert.ok(visibleNames.includes('node_script'));
    assert.ok(visibleNames.includes('node_typecheck'));
    assert.equal(visibleNames.includes('node_test'), false);
  });
});
