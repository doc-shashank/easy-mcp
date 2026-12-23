'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createTestRegistry } = require('../helpers/workspace');
const { createFakeClock } = require('../helpers/clock');
const { assertNoUnpairedSurrogates, assertWithinBudget } = require('../helpers/assertions');

const MARKER = '\n[... truncated for batch budget]';
const readStep = (p, id) => ({ tool: 'read_files', id, arguments: { path: p, start_line: 1 } });
const splitSections = (text) => text.split(/\n\n=== \[\d+\/\d+\] [^\n]+ ===\n/).slice(1);

function makeBudgetRegistry(t, files, redactSecrets) {
  const clock = createFakeClock();
  return createTestRegistry(t, {
    files,
    readOnly: true,
    disableShell: true,
    redactSecrets,
    now: clock.now,
    sleep: clock.sleep
  }).registry;
}

describe('batch and batch_read output budgeting', () => {
  it('retains all reads without truncation when the total reply fits in either order', async (t) => {
    const registry = makeBudgetRegistry(t, { 'long.txt': 'L'.repeat(7300) + '-end', 'short.txt': 'short' });
    const pair = [readStep('long.txt'), readStep('short.txt')];
    const originals = await Promise.all(pair.map(r => registry.callTool(r.tool, r.arguments)));

    for (const [tool, mode] of [['batch', 'parallel_reads'], ['batch', 'sequential'], ['batch_read']]) {
      for (const calls of [pair, [...pair].reverse()]) {
        const text = await registry.callTool(tool, { calls, ...(mode ? { mode } : {}), max_output_chars: 8000 });
        assertWithinBudget(text, 8000);
        assert.equal(text.includes(MARKER), false, `${tool}: unexpected truncation`);
        assert.deepEqual(splitSections(text), calls.map(r => originals[pair.indexOf(r)]));
      }
    }
  });

  it('charges headers, ids, separators, and markers strictly inside max_output_chars for batch and batch_read', async (t) => {
    const registry = makeBudgetRegistry(t, { 'long.txt': 'x'.repeat(12000) });

    const bText = await registry.callTool('batch', { calls: [readStep('long.txt', 'n'.repeat(80))], max_output_chars: 8000 });
    assertWithinBudget(bText, 8000);
    assert.ok(bText.endsWith(MARKER));

    const brText = await registry.callTool('batch_read', { calls: [readStep('long.txt')], max_output_chars: 8000 });
    assertWithinBudget(brText, 8000);
    assert.match(brText, /^batch_read: 1\/1 succeeded/);
    assert.ok(brText.endsWith(MARKER));

    const bsText = await registry.callTool('batch_search', {
      calls: [{ tool: 'search_files', arguments: { query: 'x' } }],
      max_output_chars: 8000
    });
    assertWithinBudget(bsText, 8000);
    assert.match(bsText, /^batch_search: 1\/1 succeeded/);
  });

  it('allocates spare room fairly to long reads while keeping small reads intact', async (t) => {
    const registry = makeBudgetRegistry(t, { 'a.txt': 'a'.repeat(12500), 'b.txt': 'b'.repeat(9900), 'c.txt': 'keep me' });
    const text = await registry.callTool('batch', {
      calls: ['a.txt', 'b.txt', 'c.txt'].map(p => readStep(p)),
      max_output_chars: 8001
    });
    assertWithinBudget(text, 8001);
    const [a, b, c] = splitSections(text);
    assert.ok(a.endsWith(MARKER) && b.endsWith(MARKER));
    assert.ok(c.endsWith('keep me'));
    assert.ok(Math.abs(a.length - b.length) <= 1);
  });

  it('fits all 15 labeled sections inside the minimum 8000-char budget', async (t) => {
    const registry = makeBudgetRegistry(t, { 'long.txt': 'x'.repeat(9000) });
    const calls = Array.from({ length: 15 }, (_, i) => readStep('long.txt', String(i).padStart(80, 'n')));
    const text = await registry.callTool('batch', { calls, max_output_chars: 8000 });
    assertWithinBudget(text, 8000);
    const parts = splitSections(text);
    assert.equal(parts.length, 15);
    assert.ok(parts.every(s => s.endsWith(MARKER)));
  });

  it('never splits UTF-16 surrogate pairs at body or label boundaries', async (t) => {
    const registry = makeBudgetRegistry(t, { 'a.txt': '😀'.repeat(5000), 'b.txt': 'X' + '😀'.repeat(5000) });
    for (const p of ['a.txt', 'b.txt']) {
      const text = await registry.callTool('batch', { calls: [readStep(p, 'a'.repeat(79) + '😀')], max_output_chars: 8000 });
      assertWithinBudget(text, 8000);
      assertNoUnpairedSurrogates(text, `batch(${p})`);
      assert.ok(text.endsWith(MARKER));
    }
  });

  it('applies output budgeting after secret redaction even if replacement expands length', async (t) => {
    const registry = makeBudgetRegistry(
      t,
      { 'shrink.txt': 's'.repeat(9000) + ' end', 'grow.txt': 'expand' },
      s => s.replace(/s{9000}/, 'small').replace('expand', 'x'.repeat(9000))
    );
    const shrink = await registry.callTool('batch', { calls: [readStep('shrink.txt')], max_output_chars: 8000 });
    assert.ok(shrink.endsWith('small end'));

    const grow = await registry.callTool('batch', { calls: [readStep('grow.txt')], max_output_chars: 8000 });
    assertWithinBudget(grow, 8000);
    assert.ok(grow.endsWith(MARKER));
  });

  it('preserves error and skip sections after a budget-limited read and enforces default/max ceilings', async (t) => {
    const registry = makeBudgetRegistry(t, { 'large.txt': 'L'.repeat(41000), 'last.txt': 'not executed' });
    const res = await registry.callToolDetailed('batch', {
      calls: ['large.txt', 'missing.txt', 'last.txt'].map(p => readStep(p)),
      mode: 'sequential',
      stop_on_error: true,
      max_output_chars: 8000
    });
    assert.equal(res.isError, true);
    assert.deepEqual(res.meta.stepSummaries.map(s => s.status), ['ok', 'error', 'skipped']);
    assertWithinBudget(res.text, 8000);
    assert.ok(res.text.endsWith('Skipped (stopped on prior error)'));

    const calls = Array.from({ length: 3 }, () => readStep('large.txt'));
    for (const [args, cap] of [[{ calls }, 60000], [{ calls, max_output_chars: 100000 }, 100000]]) {
      const text = await registry.callTool('batch', args);
      assertWithinBudget(text, cap);
      assert.ok(splitSections(text).every(s => s.endsWith(MARKER)));
    }
  });
});
