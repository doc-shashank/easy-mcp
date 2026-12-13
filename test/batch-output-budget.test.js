'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPathGuard } = require('../server/security');
const { createSnapshotStore } = require('../server/snapshots');
const { createToolRegistry } = require('../server/tools');

const marker = '\n[... truncated for batch budget]';
const read = (path, id) => ({ tool: 'read_file', id, arguments: { path, start_line: 1 } });
const bodies = text => text.split(/\n\n=== \[\d+\/\d+\] [^\n]+ ===\n/).slice(1);

function workspace(t, files, redactSecrets) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-budget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6 }));
  for (const [file, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), body);
  const policy = {
    getProjectRoot: () => dir,
    isSkipJail: () => false,
    isDisableShell: () => true,
    isProtectSecrets: () => true
  };
  const pathGuard = createPathGuard(policy);
  let seq = 0;
  return createToolRegistry({
    ...policy, pathGuard, redactSecrets,
    snapshots: createSnapshotStore({ pathGuard, getProjectRoot: policy.getProjectRoot, pushServerLog() {} }),
    isReadOnly: () => true, getDisabledTools: () => new Set(), loadPresets: () => ({}),
    nextCallId: () => ++seq, onCallStarted() {}, onCallCompleted() {}
  });
}

test('batch and read_batch retain both reads when the whole reply fits in either order', async t => {
  const registry = workspace(t, { 'long.txt': 'L'.repeat(7300) + '-end', 'short.txt': 'short' });
  const pair = [read('long.txt'), read('short.txt')];
  const originals = await Promise.all(pair.map(r => registry.callTool(r.tool, r.arguments)));
  for (const [tool, mode] of [['batch', 'parallel_reads'], ['batch', 'sequential'], ['read_batch']]) {
    for (const calls of [pair, [...pair].reverse()]) {
      const text = await registry.callTool(tool, { calls, ...(mode ? { mode } : {}), max_output_chars: 8000 });
      assert.ok(!text.includes(marker), tool + ': unnecessary truncation');
      assert.deepEqual(bodies(text), calls.map(r => originals[pair.indexOf(r)]));
    }
  }
});

test('batch charges the header, id, separators and marker to a single-step budget', async t => {
  const registry = workspace(t, { 'long.txt': 'x'.repeat(12000) });
  const text = await registry.callTool('batch', { calls: [read('long.txt', 'n'.repeat(80))], max_output_chars: 8000 });
  assert.ok(text.endsWith(marker));
  assert.equal(text.length, 8000);
});

test('read_batch counts its own header and truncation marker within the budget', async t => {
  const registry = workspace(t, { 'long.txt': 'x'.repeat(12000) });
  const text = await registry.callTool('read_batch', { calls: [read('long.txt')], max_output_chars: 8000 });
  assert.match(text, /^read_batch: 1\/1 succeeded/);
  assert.ok(text.endsWith(marker));
  assert.equal(text.length, 8000);
});

test('batch gives spare room to long reads fairly and preserves small bodies', async t => {
  const registry = workspace(t, { 'a.txt': 'a'.repeat(12500), 'b.txt': 'b'.repeat(9900), 'c.txt': 'keep me' });
  const calls = ['a.txt', 'b.txt', 'c.txt'].map(p => read(p));
  const text = await registry.callTool('batch', { calls, max_output_chars: 8001 });
  const [a, b, c] = bodies(text);
  assert.ok(a.endsWith(marker) && b.endsWith(marker));
  assert.ok(c.endsWith('keep me'));
  assert.ok(Math.abs(a.length - b.length) <= 1);
  assert.equal(text.length, 8001);
});

test('batch keeps all 15 labeled sections and markers inside the minimum budget', async t => {
  const registry = workspace(t, { 'long.txt': 'x'.repeat(9000) });
  const calls = Array.from({ length: 15 }, (_, i) => read('long.txt', String(i).padStart(80, 'n')));
  const text = await registry.callTool('batch', { calls, max_output_chars: 8000 });
  const parts = bodies(text);
  assert.equal(parts.length, 15);
  assert.ok(parts.every(s => s.endsWith(marker)));
  assert.ok(calls.every(({ id }, i) => text.includes('[' + (i + 1) + '/15] read_file (' + id + ')')));
  assert.equal(text.length, 8000);
});

test('batch does not split UTF-16 surrogate pairs at body or label boundaries', async t => {
  const registry = workspace(t, { 'a.txt': '😀'.repeat(5000), 'b.txt': 'X' + '😀'.repeat(5000) });
  for (const p of ['a.txt', 'b.txt']) {
    const text = await registry.callTool('batch', { calls: [read(p, 'a'.repeat(79) + '😀')], max_output_chars: 8000 });
    assert.ok(!/[\uD800-\uDFFF]/u.test(text), 'unpaired surrogate in output');
    assert.ok(text.endsWith(marker));
    assert.ok(text.length >= 7999 && text.length <= 8000);
  }
});

test('batch budgets after redaction, even if the replacement grows', async t => {
  const registry = workspace(t, { 'shrink.txt': 's'.repeat(9000) + ' end', 'grow.txt': 'expand' },
    s => s.replace(/s{9000}/, 'small').replace('expand', 'x'.repeat(9000)));
  const shrink = await registry.callTool('batch', { calls: [read('shrink.txt')], max_output_chars: 8000 });
  assert.ok(shrink.endsWith('small end'));
  const grow = await registry.callTool('batch', { calls: [read('grow.txt')], max_output_chars: 8000 });
  assert.ok(grow.endsWith(marker));
  assert.equal(grow.length, 8000);
});

test('batch preserves errors and skips after a budget-limited read', async t => {
  const registry = workspace(t, { 'large.txt': 'L'.repeat(15000), 'last.txt': 'not executed' });
  const calls = ['large.txt', 'missing.txt', 'last.txt'].map(p => read(p));
  const res = await registry.callToolDetailed('batch', { calls, mode: 'sequential', stop_on_error: true, max_output_chars: 8000 });
  assert.equal(res.isError, true);
  assert.match(res.error, /^\[2\/3\] read_file:/);
  assert.deepEqual(res.meta.stepSummaries.map(s => s.status), ['ok', 'error', 'skipped']);
  assert.match(res.text, / · ERROR /);
  assert.ok(res.text.endsWith('Skipped (stopped on prior error)'));
  assert.equal(res.text.length, 8000);
});

test('batch enforces the default and maximum budgets with ranged reads', async t => {
  const registry = workspace(t, { 'large.txt': 'L'.repeat(41000) });
  const calls = Array.from({ length: 3 }, () => read('large.txt'));
  for (const args of [{ calls }, { calls, max_output_chars: 100000 }]) {
    const text = await registry.callTool('batch', args);
    assert.equal(text.length, args.max_output_chars ?? 60000);
    assert.ok(bodies(text).every(s => s.endsWith(marker)));
  }
});
