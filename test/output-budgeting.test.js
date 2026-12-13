'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ui = require('../dashboard/app.js');
const { createPathGuard } = require('../server/security');
const { createSnapshotStore } = require('../server/snapshots');
const { createToolRegistry, sliceCommandOutput } = require('../server/tools');

function setupWorkspace(t, files = {}, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-out-budget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6 }));
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  const policy = {
    getProjectRoot: () => dir,
    isSkipJail: () => false,
    isDisableShell: () => opts.disableShell ?? true,
    isProtectSecrets: () => opts.protectSecrets ?? true
  };
  const pathGuard = createPathGuard(policy);
  let seq = 0;
  const registry = createToolRegistry({
    ...policy,
    pathGuard,
    snapshots: createSnapshotStore({ pathGuard, getProjectRoot: policy.getProjectRoot, pushServerLog() {} }),
    isReadOnly: () => opts.readOnly ?? false,
    getDisabledTools: () => new Set(),
    loadPresets: () => ({}),
    nextCallId: () => ++seq,
    onCallStarted() {},
    onCallCompleted() {}
  });
  return { dir, registry };
}

test('sliceCommandOutput strictly obeys cap (including 2000-5000 with diagnostics and surrogate pairs)', () => {
  const diagBody = Array.from({ length: 120 }, (_, i) => `src/app.ts(${i}): error TS2345: Argument mismatch ${'😀'.repeat(20)}`).join('\n');
  const full = 'START\n' + diagBody + '\nEND';
  for (const cap of [2000, 4000, 5000, 16000]) {
    const out = sliceCommandOutput(full, cap);
    assert.ok(out.length <= cap, `Expected length <= ${cap}, got ${out.length}`);
    assert.match(out, /error TS2345/);
    assert.ok(!/[\uD800-\uDFFF]/u.test(out), `Unpaired surrogate at cap=${cap}`);
  }
});

test('execute_command enforces max_output_chars strictly including Exit code wrapper', async t => {
  const { registry } = setupWorkspace(t, {}, { disableShell: false });
  t.after(() => registry.stopAllJobs());
  const res = await registry.callToolDetailed('execute_command', {
    command: 'node -e "for(let i=0;i<200;i++) console.log(\'src/a.ts(\'+i+\'): error TS1000: \' + \'x\'.repeat(60))"',
    max_output_chars: 2000
  });
  assert.equal(res.isError, false);
  assert.match(res.text, /^Exit code: 0\n\n/);
  assert.ok(res.text.length <= 2000, `Expected <= 2000 chars, got ${res.text.length}`);
});

test('read_files preserves small files in any order and lets spare 60 KB budget flow to large files', async t => {
  const big15k = Array.from({ length: 200 }, (_, i) => `line_${String(i + 1).padStart(3, '0')}_${'a'.repeat(70)}`).join('\n');
  const big30k = Array.from({ length: 400 }, (_, i) => `big_${String(i + 1).padStart(3, '0')}_${'b'.repeat(70)}`).join('\n');
  const { registry } = setupWorkspace(t, {
    'f1.txt': big15k,
    'f2.txt': big15k,
    'f3.txt': big15k,
    'f4.txt': big15k,
    'big30k.txt': big30k,
    'short.txt': 'keep-short-intact'
  });

  // 4x 15KB + short in both orders: short must never be skipped, total <= 60,000
  for (const paths of [
    ['f1.txt', 'f2.txt', 'f3.txt', 'f4.txt', 'short.txt'],
    ['short.txt', 'f1.txt', 'f2.txt', 'f3.txt', 'f4.txt']
  ]) {
    const res = await registry.callToolDetailed('read_files', { paths });
    assert.equal(res.isError, false);
    assert.ok(res.text.length <= 60000, `Expected <= 60000, got ${res.text.length}`);
    assert.ok(res.text.includes('1|keep-short-intact'), 'short.txt was starved');
    assert.ok(!res.text.includes('skipped: cumulative'), 'unexpected skipped file');
  }

  // 30KB + short: whole reply fits within 60 KB without truncating the 30KB file
  const pairRes = await registry.callToolDetailed('read_files', { paths: ['big30k.txt', 'short.txt'] });
  assert.equal(pairRes.isError, false);
  assert.ok(pairRes.text.length <= 60000);
  assert.ok(!pairRes.text.includes('[truncated at'), '30KB file should not be truncated when 60KB budget fits');
  assert.ok(pairRes.text.includes('1|keep-short-intact'));
});

test('read_file and read_files cap single-line minified files safely without splitting surrogates', async t => {
  const minified = '😀'.repeat(40000); // 80,000 UTF-16 code units on 1 line
  const { registry } = setupWorkspace(t, { 'min.js': minified, 'short.txt': 'ok' });

  const rf = await registry.callToolDetailed('read_file', { path: 'min.js' });
  assert.equal(rf.isError, false);
  assert.ok(rf.text.length <= 25000, `read_file exceeded 25000: ${rf.text.length}`);
  assert.ok(!/[\uD800-\uDFFF]/u.test(rf.text), 'read_file split a surrogate pair');

  const rfs = await registry.callToolDetailed('read_files', { paths: ['min.js', 'short.txt'] });
  assert.equal(rfs.isError, false);
  assert.ok(rfs.text.length <= 60000, `read_files exceeded 60000: ${rfs.text.length}`);
  assert.ok(rfs.text.includes('1|ok'), 'short.txt should still be included');
  assert.ok(!/[\uD800-\uDFFF]/u.test(rfs.text), 'read_files split a surrogate pair');
});

test('search_files enforces 25,000-char ceiling even when the first matching file is huge', async t => {
  const hugeMatches = Array.from({ length: 400 }, (_, i) => `match_token_${i} ` + 'z'.repeat(180)).join('\n');
  const { registry } = setupWorkspace(t, { 'big.txt': hugeMatches });

  const res = await registry.callToolDetailed('search_files', {
    query: 'match_token_',
    max_matches_per_file: 100,
    context_lines: 1
  });
  assert.equal(res.isError, false);
  assert.ok(res.text.length <= 25000, `search_files exceeded 25000: ${res.text.length}`);
  assert.match(res.text, /=== big\.txt ===/);
});

test('git diff and git show preserve Secret Guard omission notice when output exceeds 25,000 chars', async t => {
  const { dir, registry } = setupWorkspace(t, {
    'app.txt': 'initial\n',
    '.env': 'SECRET_KEY=initial\n'
  }, { protectSecrets: true });

  execFileSync('git', ['init'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });

  // Modify both app.txt (>30KB diff) and .env
  const bigChange = Array.from({ length: 450 }, (_, i) => `added_line_${i}_${'q'.repeat(70)}`).join('\n') + '\n';
  fs.writeFileSync(path.join(dir, 'app.txt'), bigChange);
  fs.writeFileSync(path.join(dir, '.env'), 'SECRET_KEY=changed_secret_value\n');

  const diffRes = await registry.callToolDetailed('git', { action: 'diff' });
  assert.equal(diffRes.isError, false);
  assert.ok(diffRes.text.length <= 25000, `git diff exceeded 25000: ${diffRes.text.length}`);
  assert.match(diffRes.text, /\[note: omitted 1 protected secret file\(s\)\]/);
  assert.ok(!diffRes.text.includes('changed_secret_value'));

  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'big change'], { cwd: dir, stdio: 'pipe' });

  const showRes = await registry.callToolDetailed('git', { action: 'show', ref: 'HEAD', patch: true });
  assert.equal(showRes.isError, false);
  assert.ok(showRes.text.length <= 25000, `git show exceeded 25000: ${showRes.text.length}`);
  assert.match(showRes.text, /\[note: omitted 1 protected secret file\(s\)\]/);
  assert.ok(!showRes.text.includes('changed_secret_value'));
});

test('file_outline and readResource strictly obey 15,000 and 60,000 char caps', async t => {
  const manyFns = Array.from({ length: 220 }, (_, i) => `function veryLongSymbolName_${String(i).padStart(3, '0')}_${'a'.repeat(110)}() {}`).join('\n');
  const hugeFile = 'x'.repeat(75000);
  const { registry } = setupWorkspace(t, { 'many.js': manyFns, 'huge.txt': hugeFile });

  const outline = await registry.callToolDetailed('file_outline', { path: 'many.js' });
  assert.equal(outline.isError, false);
  assert.ok(outline.text.length <= 15000, `file_outline exceeded 15000: ${outline.text.length}`);

  const res = await registry.readResource('easymcp://workspace/file/huge.txt');
  assert.ok(res.contents[0].text.length <= 60000, `readResource exceeded 60000: ${res.contents[0].text.length}`);
  assert.match(res.contents[0].text, /\[truncated at 60,000 chars/);
});

test('dashboard get_file_info size formatting uses en-US commas consistently', () => {
  const html = ui.renderToolResult({
    tool: 'get_file_info',
    ok: true,
    result: JSON.stringify({ path: 'a.txt', type: 'file', size: 2048 })
  });
  assert.match(html, /2\.0 KB \(2,048 bytes\)/);
});
