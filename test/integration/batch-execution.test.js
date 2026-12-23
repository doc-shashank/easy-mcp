'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTestRegistry } = require('../helpers/workspace');
const { createFakeClock } = require('../helpers/clock');
const { assertRejectsCode } = require('../helpers/assertions');

describe('batch and batch_read execution, snapshots, and pacing', () => {
  it('executes mixed read/write waves, records a single top-level call, and preserves project_summary path', async (t) => {
    const clock = createFakeClock();
    const { dir, registry, completedCalls } = createTestRegistry(t, {
      files: { 'alpha.txt': 'hello alpha\nversion=1\n', 'beta.txt': 'hello beta\n' },
      now: clock.now,
      sleep: clock.sleep
    });

    const res = await registry.callToolDetailed('batch', {
      calls: [
        { id: 'r1', tool: 'read_files', arguments: { path: 'alpha.txt' } },
        { id: 's1', tool: 'search_files', arguments: { query: 'version=1' } },
        { id: 'e1', tool: 'edit_files', arguments: { path: 'alpha.txt', edits: [{ old_text: 'version=1', new_text: 'version=2\nextra=true' }] } },
        { id: 'r2', tool: 'read_files', arguments: { path: 'alpha.txt' } }
      ]
    });

    assert.equal(res.isError, false);
    assert.equal(res.meta.hasWrites, true);
    assert.equal(res.meta.addedLines, 2);
    assert.equal(res.meta.removedLines, 1);
    assert.equal(res.meta.steps.length, 4);
    assert.equal(completedCalls.length, 1);
    assert.equal(completedCalls[0].tool, 'batch');
    assert.match(res.text, /version=2/);

    const projSum = await registry.callToolDetailed('batch', {
      calls: [{ tool: 'project_summary', arguments: {} }]
    });
    assert.equal(projSum.isError, false);
    assert.ok(projSum.text.includes(`Project: ${dir}`));
  });

  it('rejects nested batches, non-read-only calls in batch_read, and invalid sub-calls before side effects', async (t) => {
    const { dir, registry } = createTestRegistry(t, { files: { 'a.txt': 'ok\n' } });

    await assertRejectsCode(() => registry.callToolDetailed('batch', {
      calls: [
        { tool: 'write_files', arguments: { files: [{ path: 'never1.txt', content: 'x' }] } },
        { tool: 'batch', arguments: { calls: [{ tool: 'read_files', arguments: { path: 'a.txt' } }] } }
      ]
    }), 'NESTED_BATCH');
    assert.equal(fs.existsSync(path.join(dir, 'never1.txt')), false);

    await assertRejectsCode(() => registry.callToolDetailed('batch_read', {
      calls: [{ tool: 'write_files', arguments: { files: [{ path: 'never2.txt', content: 'x' }] } }]
    }), 'BATCH_NON_READONLY');

    // batch_search executes search_files + find_files in parallel and rejects non-search tools
    const bsRes = await registry.callToolDetailed('batch_search', {
      calls: [
        { id: 's1', tool: 'search_files', arguments: { query: 'ok' } },
        { id: 'f1', tool: 'find_files', arguments: { pattern: '*.txt' } }
      ]
    });
    assert.equal(bsRes.isError, false);
    assert.match(bsRes.text, /^batch_search: 2\/2 succeeded/);
    assert.match(bsRes.text, /a\.txt/);

    await assertRejectsCode(() => registry.callToolDetailed('batch_search', {
      calls: [{ tool: 'read_files', arguments: { path: 'a.txt' } }]
    }), 'VALIDATION_ERROR');

    await assertRejectsCode(() => registry.callToolDetailed('batch', {
      calls: [{ tool: 'batch_search', arguments: { calls: [{ tool: 'find_files', arguments: { pattern: '*' } }] } }]
    }), 'NESTED_BATCH');

    await assertRejectsCode(() => registry.callToolDetailed('batch', {
      calls: [
        { tool: 'write_files', arguments: { files: [{ path: 'never3.txt', content: 'x' }] } },
        { tool: 'read_files', arguments: { path: '' } }
      ]
    }), 'VALIDATION_ERROR');
    assert.equal(fs.existsSync(path.join(dir, 'never3.txt')), false);
  });

  it('merges unified undo snapshots across multi-edit, edit+create, edit+move, move+edit (with tamper conflict), and mid-batch failures', async (t) => {
    const clock = createFakeClock();
    const { dir, registry, snapshots, getLastCallId } = createTestRegistry(t, {
      files: {
        'same.txt': 'A\nB\nC\n',
        'f1.txt': 'orig1\n',
        'move_src.txt': 'initial move\n',
        'm2_src.txt': 'before move\n',
        'partial.txt': 'orig partial\n'
      },
      now: clock.now,
      sleep: clock.sleep
    });

    // Two edits to the same file
    await registry.callToolDetailed('batch', {
      calls: [
        { tool: 'edit_files', arguments: { path: 'same.txt', edits: [{ old_text: 'A', new_text: 'A1' }] } },
        { tool: 'edit_files', arguments: { path: 'same.txt', edits: [{ old_text: 'C', new_text: 'C1' }] } }
      ]
    });
    const sameId = getLastCallId();
    assert.equal(fs.readFileSync(path.join(dir, 'same.txt'), 'utf8'), 'A1\nB\nC1\n');
    await snapshots.revertCallSnapshotAsync(sameId, false);
    assert.equal(fs.readFileSync(path.join(dir, 'same.txt'), 'utf8'), 'A\nB\nC\n');

    // Edit + create
    await registry.callToolDetailed('batch', {
      calls: [
        { tool: 'edit_files', arguments: { path: 'f1.txt', edits: [{ old_text: 'orig1', new_text: 'mod1' }] } },
        { tool: 'write_files', arguments: { files: [{ path: 'f2_new.txt', content: 'new\n' }] } }
      ]
    });
    const multiId = getLastCallId();
    await snapshots.revertCallSnapshotAsync(multiId, false);
    assert.equal(fs.readFileSync(path.join(dir, 'f1.txt'), 'utf8'), 'orig1\n');
    assert.equal(fs.existsSync(path.join(dir, 'f2_new.txt')), false);

    // Edit + move
    await registry.callToolDetailed('batch', {
      calls: [
        { tool: 'edit_files', arguments: { path: 'move_src.txt', edits: [{ old_text: 'initial', new_text: 'edited' }] } },
        { tool: 'move_file', arguments: { from: 'move_src.txt', to: 'move_dst.txt' } }
      ]
    });
    const editMoveId = getLastCallId();
    await snapshots.revertCallSnapshotAsync(editMoveId, false);
    assert.equal(fs.existsSync(path.join(dir, 'move_dst.txt')), false);
    assert.equal(fs.readFileSync(path.join(dir, 'move_src.txt'), 'utf8'), 'initial move\n');

    // Move + edit -> external tamper triggers 409 SNAPSHOT_CONFLICT, restoring matches allows revert
    await registry.callToolDetailed('batch', {
      calls: [
        { tool: 'move_file', arguments: { from: 'm2_src.txt', to: 'm2_dst.txt' } },
        { tool: 'edit_files', arguments: { path: 'm2_dst.txt', edits: [{ old_text: 'before', new_text: 'after' }] } }
      ]
    });
    const moveEditId = getLastCallId();
    fs.writeFileSync(path.join(dir, 'm2_dst.txt'), 'external tamper\n');
    await assertRejectsCode(() => snapshots.revertCallSnapshotAsync(moveEditId, false), 'SNAPSHOT_CONFLICT', { statusCode: 409, conflict: true });

    fs.writeFileSync(path.join(dir, 'm2_dst.txt'), 'after move\n');
    await snapshots.revertCallSnapshotAsync(moveEditId, false);
    assert.equal(fs.existsSync(path.join(dir, 'm2_dst.txt')), false);
    assert.equal(fs.readFileSync(path.join(dir, 'm2_src.txt'), 'utf8'), 'before move\n');

    // Mid-batch failure with stop_on_error: true snapshots earlier write & skips later write
    const midFail = await registry.callToolDetailed('batch', {
      stop_on_error: true,
      calls: [
        { tool: 'edit_files', arguments: { path: 'partial.txt', edits: [{ old_text: 'orig', new_text: 'changed' }] } },
        { tool: 'read_files', arguments: { path: 'missing_999.txt' } },
        { tool: 'write_files', arguments: { files: [{ path: 'never_reached.txt', content: 'x' }] } }
      ]
    });
    const midId = getLastCallId();
    assert.equal(midFail.isError, true);
    assert.deepEqual(midFail.meta.stepSummaries.map(s => s.status), ['ok', 'error', 'skipped']);
    assert.equal(fs.existsSync(path.join(dir, 'never_reached.txt')), false);
    await snapshots.revertCallSnapshotAsync(midId, false);
    assert.equal(fs.readFileSync(path.join(dir, 'partial.txt'), 'utf8'), 'orig partial\n');
  });

  it('enforces >=100ms sub-call pacing deterministically via injectable clock and skips remaining steps on abort', async (t) => {
    const clock = createFakeClock(100_000);
    const { registry } = createTestRegistry(t, {
      files: { 'p1.txt': '1\n', 'p2.txt': '2\n', 'p3.txt': '3\n' },
      now: clock.now,
      sleep: clock.sleep
    });

    // Sequential pacing (3 steps -> 2x 100ms sleeps)
    const seqRes = await registry.callToolDetailed('batch', {
      mode: 'sequential',
      calls: [
        { tool: 'read_files', arguments: { path: 'p1.txt' } },
        { tool: 'read_files', arguments: { path: 'p2.txt' } },
        { tool: 'read_files', arguments: { path: 'p3.txt' } }
      ]
    });
    assert.equal(seqRes.isError, false);
    assert.equal(seqRes.meta.subcallMinIntervalMs, 100);
    assert.deepEqual(clock.sleeps, [100, 100]);

    // Single-step batch incurs zero pacing sleep
    clock.sleeps.length = 0;
    const singleRes = await registry.callToolDetailed('batch', {
      calls: [{ tool: 'read_files', arguments: { path: 'p1.txt' } }]
    });
    assert.equal(singleRes.isError, false);
    assert.deepEqual(clock.sleeps, []);

    // Parallel local read-only waves (batch_read / batch_search) skip 100ms pacing
    clock.sleeps.length = 0;
    const fastReadBatch = await registry.callToolDetailed('batch_read', {
      calls: [
        { tool: 'read_files', arguments: { path: 'p1.txt' } },
        { tool: 'read_files', arguments: { path: 'p2.txt' } },
        { tool: 'read_files', arguments: { path: 'p3.txt' } }
      ]
    });
    assert.equal(fastReadBatch.isError, false);
    assert.deepEqual(clock.sleeps, []);

    // Abort during sleep skips remaining steps immediately
    const ac = new AbortController();
    let sleepCount = 0;
    const abortReg = createTestRegistry(t, {
      files: { 'p1.txt': '1\n', 'p2.txt': '2\n', 'p3.txt': '3\n' },
      now: clock.now,
      sleep: async (ms, signal) => {
        sleepCount++;
        if (sleepCount === 1) { ac.abort(); return false; }
        return clock.sleep(ms, signal);
      }
    }).registry;

    const aborted = await abortReg.callToolDetailed('batch', {
      mode: 'sequential',
      calls: [
        { tool: 'read_files', arguments: { path: 'p1.txt' } },
        { tool: 'read_files', arguments: { path: 'p2.txt' } },
        { tool: 'read_files', arguments: { path: 'p3.txt' } }
      ]
    }, '', 'TEST', '', null, { signal: ac.signal });
    assert.equal(aborted.meta.okCount, 1);
    assert.equal(aborted.meta.skippedCount, 2);
  });

  it('enforces natural command rate limiting and coalescing inside batch', async (t) => {
    const clock = createFakeClock(100_000);
    const { registry } = createTestRegistry(t, {
      disableShell: false,
      now: clock.now,
      sleep: clock.sleep
    });

    // Different command within 500ms of active background job -> rate limited
    const cmdSlowA = `"${process.execPath}" -e "setTimeout(()=>{}, 4000)"`;
    const cmdOther = `"${process.execPath}" -e "console.log('OTHER')"`;
    const rlDiff = await registry.callToolDetailed('batch', {
      calls: [
        { tool: 'background_job', arguments: { action: 'start', command: cmdSlowA } },
        { tool: 'execute_command', arguments: { command: cmdOther } }
      ]
    });
    const jobA = rlDiff.meta.steps[0]?.meta?.id;
    if (jobA) await registry.callTool('background_job', { action: 'stop', id: jobA });
    assert.equal(rlDiff.meta.steps[0].ok, true);
    assert.equal(rlDiff.meta.steps[1].ok, false);
    assert.match(rlDiff.meta.steps[1].error, /Rate limited/);

    // Identical command while running -> coalesced
    const cmdSlowB = `"${process.execPath}" -e "setTimeout(()=>{}, 4001)"`;
    const rlSame = await registry.callToolDetailed('batch', {
      calls: [
        { tool: 'background_job', arguments: { action: 'start', command: cmdSlowB } },
        { tool: 'execute_command', arguments: { command: cmdSlowB } }
      ]
    });
    const jobB = rlSame.meta.steps[0]?.meta?.id;
    if (jobB) await registry.callTool('background_job', { action: 'stop', id: jobB });
    assert.equal(rlSame.meta.steps[1].ok, true);
    assert.equal(rlSame.meta.steps[1].meta?.coalesced, true);
    assert.equal(rlSame.meta.steps[1].meta?.jobId, jobB);

    // Fast sequential shell commands succeed cleanly
    const fast = await registry.callToolDetailed('batch', {
      mode: 'sequential',
      calls: [
        { tool: 'execute_command', arguments: { command: 'echo BATCH_CMD_1' } },
        { tool: 'execute_command', arguments: { command: 'echo BATCH_CMD_2' } }
      ]
    });
    assert.equal(fast.isError, false);
    assert.match(fast.text, /BATCH_CMD_1/);
    assert.match(fast.text, /BATCH_CMD_2/);
    assert.match(fast.meta.steps[0].output, /BATCH_CMD_1/);
    assert.match(fast.meta.steps[1].output, /BATCH_CMD_2/);
    assert.equal(typeof fast.meta.steps[0].offsetMs, 'number');
    assert.equal(typeof fast.meta.steps[1].offsetMs, 'number');
  });
});
