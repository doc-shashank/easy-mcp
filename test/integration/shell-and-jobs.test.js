'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createTestRegistry, createTempDir } = require('../helpers/workspace');
const { assertRejectsCode, assertWithinBudget } = require('../helpers/assertions');
const { requireCapability } = require('../helpers/capabilities');

describe('shell execution, rate limiting, deduplication, and background jobs', () => {
  it('enforces max_output_chars strictly including the Exit code wrapper', async (t) => {
    const { registry } = createTestRegistry(t, { disableShell: false });
    const res = await registry.callToolDetailed('execute_command', {
      command: `"${process.execPath}" -e "for(let i=0;i<200;i++) console.log('src/a.ts('+i+'): error TS1000: ' + 'x'.repeat(60))"`,
      max_output_chars: 2000
    });
    assert.equal(res.isError, false);
    assert.match(res.text, /^Exit code: 0\n\n/);
    assertWithinBudget(res.text, 2000, 'execute_command');
  });

  it('coalesces duplicate running commands, rate-limits concurrent distinct commands, and tracks background_job lifecycle', async (t) => {
    const { registry } = createTestRegistry(t, { disableShell: false });

    const cmdSlow = `"${process.execPath}" -e "setTimeout(()=>{}, 3000)"`;
    const started = await registry.callToolDetailed('background_job', { action: 'start', command: cmdSlow });
    const jobId = started.meta.id;
    assert.ok(jobId);

    // Same command coalesces cleanly
    const coalesced = await registry.callToolDetailed('execute_command', { command: cmdSlow });
    assert.equal(coalesced.isError, false);
    assert.equal(coalesced.meta.coalesced, true);
    assert.equal(coalesced.meta.jobId, jobId);

    // Distinct command within 500ms rejected with RATE_LIMITED
    await assertRejectsCode(
      () => registry.callTool('execute_command', { command: `"${process.execPath}" -e "console.log(1)"` }),
      'RATE_LIMITED'
    );

    const listAll = await registry.callTool('background_job', { action: 'list' });
    assert.match(listAll, /\[running, pid \d+/);

    await registry.callTool('background_job', { action: 'stop', id: jobId });
    const listAfter = await registry.callTool('background_job', { action: 'list' });
    assert.match(listAfter, /\[stopped,/);
    assert.equal(await registry.callTool('background_job', { action: 'list', active_only: true }), 'No jobs.');
  });

  it('deduplicates rapid identical completed commands, bypasses with force:true, invalidates on file writes, and handles promoteNow coalescing', async (t) => {
    const { registry } = createTestRegistry(t, { disableShell: false });
    const fastCmd = `"${process.execPath}" -e "console.log('DEDUP_MARKER')"`;

    const r1 = await registry.callToolDetailed('execute_command', { command: fastCmd });
    assert.equal(r1.isError, false);
    assert.match(r1.text, /DEDUP_MARKER/);

    const r2 = await registry.callToolDetailed('execute_command', { command: fastCmd });
    assert.equal(r2.isError, false);
    assert.equal(r2.meta.cached, true);

    const r3 = await registry.callToolDetailed('execute_command', { command: fastCmd, force: true });
    assert.equal(r3.isError, false);
    assert.notEqual(r3.meta.cached, true);

    // File write invalidates dedup cache
    await registry.callToolDetailed('write_files', { files: [{ path: 'invalidate.txt', content: 'changed\n' }] });
    const r4 = await registry.callToolDetailed('execute_command', { command: fastCmd });
    assert.notEqual(r4.meta.cached, true);

    // Starting a background job right after identical execute_command exits succeeds cleanly
    const bgRes = await registry.callToolDetailed('background_job', { action: 'start', command: fastCmd });
    assert.equal(bgRes.isError, false);
    assert.ok(bgRes.meta.id);
    try { await registry.callTool('background_job', { action: 'stop', id: bgRes.meta.id }); } catch {}

    // promoteNow() coalescing: Call #1 settles immediately as detached when Call #2 promotes it
    const coalCmd = `"${process.execPath}" -e "setTimeout(() => console.log('COAL_OK'), 3000)"`;
    const tCoalStart = Date.now();
    const p1 = registry.callToolDetailed('execute_command', { command: coalCmd, detach_after_ms: 5000 });
    await new Promise(r => setTimeout(r, 80));
    const c2 = await registry.callToolDetailed('execute_command', { command: coalCmd, detach_after_ms: 5000 });
    const c1 = await p1;
    const settleElapsed = Date.now() - tCoalStart;
    assert.equal(c2.meta.coalesced, true);
    assert.ok(c2.meta.jobId);
    assert.equal(c1.isError, false);
    assert.equal(c1.meta.detached, true);
    assert.equal(c1.meta.jobId, c2.meta.jobId);
    assert.ok(settleElapsed < 2000, `Expected Call #1 to settle immediately on promoteNow, took ${settleElapsed}ms`);
    try { await registry.callTool('background_job', { action: 'stop', id: c2.meta.jobId }); } catch {}
  });

  it('caches completed detached jobs, rejects stale pre-edit coalescing, and warns on concurrent foreground overlap', async (t) => {
    const { registry } = createTestRegistry(t, { disableShell: false });

    // (1) Detached job populates 8s completed dedup cache once it exits cleanly
    const detCmd = `"${process.execPath}" -e "setTimeout(() => console.log('DETACHED_CACHE_OK'), 320)"`;
    const detStart = await registry.callToolDetailed('execute_command', { command: detCmd, detach_after_ms: 120 });
    assert.equal(detStart.meta.detached, true);
    assert.ok(detStart.meta.jobId);
    const waitDeadline = Date.now() + 5000;
    while (Date.now() < waitDeadline) {
      const st = await registry.callToolDetailed('background_job', { action: 'status', id: detStart.meta.jobId });
      if (st.meta.status === 'exited') break;
      await new Promise(r => setTimeout(r, 60));
    }
    const detReplay = await registry.callToolDetailed('execute_command', { command: detCmd });
    assert.equal(detReplay.isError, false);
    assert.equal(detReplay.meta.cached, true);
    assert.match(detReplay.text, /DETACHED_CACHE_OK/);

    // (2) Post-write execution refuses to coalesce onto a stale pre-edit running job
    const staleCmd = `"${process.execPath}" -e "setTimeout(() => {}, 4000)"`;
    const staleDet = await registry.callToolDetailed('execute_command', { command: staleCmd, detach_after_ms: 120 });
    assert.equal(staleDet.meta.detached, true);
    const staleJobId = staleDet.meta.jobId;
    await registry.callTool('write_files', { files: [{ path: 'edited_midrun.txt', content: 'updated\n' }] });
    await assertRejectsCode(
      () => registry.callTool('execute_command', { command: staleCmd }),
      'STALE_COMMAND_RUNNING'
    );
    await registry.callTool('background_job', { action: 'stop', id: staleJobId });

    // (3) Concurrent distinct foreground command after >500ms promotes Call #1 and warns Call #2
    const fgCmd1 = `"${process.execPath}" -e "setTimeout(() => console.log('FG1_DONE'), 4000)"`;
    const fgCmd2 = `"${process.execPath}" -e "console.log('FG2_DONE')"`;
    const fgP1 = registry.callToolDetailed('execute_command', { command: fgCmd1, detach_after_ms: 5000 });
    await new Promise(r => setTimeout(r, 600));
    const fg2 = await registry.callToolDetailed('execute_command', { command: fgCmd2 });
    const fg1 = await fgP1;
    assert.equal(fg1.meta.detached, true);
    assert.ok(fg1.meta.jobId);
    assert.equal(fg2.isError, false);
    assert.match(fg2.text, /FG2_DONE/);
    assert.match(fg2.text, /running in the foreground/);
    try { await registry.callTool('background_job', { action: 'stop', id: fg1.meta.jobId }); } catch {}
  });

  it('exposes background_job when shell is OFF only if detachable presets are enabled', (t) => {
    const withPresets = createTestRegistry(t, {
      disableShell: true,
      presets: { hello: [process.execPath, '-e', 'console.log(1)'] }
    });
    const namesOn = new Set(withPresets.registry.toolList().map(x => x.name));
    assert.equal(namesOn.has('run_preset'), true);
    assert.equal(namesOn.has('background_job'), true);

    const disabledPreset = createTestRegistry(t, {
      disableShell: true,
      presets: { hello: [process.execPath, '-e', 'console.log(1)'] },
      disabledTools: ['run_preset']
    });
    const namesOff = new Set(disabledPreset.registry.toolList().map(x => x.name));
    assert.equal(namesOff.has('run_preset'), false);
    assert.equal(namesOff.has('background_job'), false);
  });

  it('handles PowerShell pipe/regex quoting safely on Windows', async (t) => {
    if (!requireCapability(t, 'powershell')) return;
    const { registry } = createTestRegistry(t, { disableShell: false });
    const out = await registry.callTool('execute_command', {
      shell: 'powershell',
      command: `if ('alpha' -match '^(alpha|beta)$') { Write-Output 'PS_PIPE_OK' }`
    });
    assert.match(out, /PS_PIPE_OK/);
  });

  it('supports set_project only when jail is off and handles run_preset dedup, force bypass, and auto-detach', async (t) => {
    const nextDir = createTempDir(t, 'emcp-setproj-next-');
    const { state, registry } = createTestRegistry(t, {
      disableShell: true,
      skipJail: false,
      presets: {
        quick: [process.execPath, '-e', "console.log('PRESET_QUICK')"],
        slow: [process.execPath, '-e', "console.log('PRESET_SLOW_START'); setTimeout(()=>{}, 3000)"]
      }
    });

    // set_project blocked when jail is on, succeeds when skipJail is true
    await assertRejectsCode(() => registry.callTool('set_project', { path: nextDir }), 'TOOL_DISABLED');
    state.skipJail = true;
    const sp = await registry.callToolDetailed('set_project', { path: nextDir });
    assert.equal(sp.isError, false);
    assert.match(sp.text, /Project folder:/);
    assert.equal(state.projectRoot, nextDir);

    // run_preset deduplication and force:true bypass
    const p1 = await registry.callToolDetailed('run_preset', { name: 'quick' });
    assert.equal(p1.isError, false);
    assert.match(p1.text, /PRESET_QUICK/);
    const p2 = await registry.callToolDetailed('run_preset', { name: 'quick' });
    assert.equal(p2.meta.cached, true);
    assert.match(p2.text, /Deduplicated/);
    const p3 = await registry.callToolDetailed('run_preset', { name: 'quick', force: true });
    assert.notEqual(p3.meta.cached, true);

    // run_preset auto-detach -> background_job + coalescing + stop
    const slowDet = await registry.callToolDetailed('run_preset', { name: 'slow', detach_after_ms: 150 });
    assert.equal(slowDet.isError, false);
    assert.equal(slowDet.meta.detached, true);
    assert.ok(slowDet.meta.jobId);

    const slowCoal = await registry.callToolDetailed('run_preset', { name: 'slow' });
    assert.equal(slowCoal.meta.coalesced, true);
    assert.equal(slowCoal.meta.jobId, slowDet.meta.jobId);

    await registry.callTool('background_job', { action: 'stop', id: slowDet.meta.jobId });
  });

  it('excludes timed-out runs from the 8s dedup cache and protects finished background jobs from stop mutation', async (t) => {
    const { registry } = createTestRegistry(t, {
      disableShell: false,
      presets: {
        timeout_preset: [process.execPath, '-e', "setTimeout(()=>console.log('PRESET_DONE'), 800)"]
      }
    });

    // Timed-out execute_command must NOT poison the 8s dedup cache
    const slowCmd = `"${process.execPath}" -e "setTimeout(()=>console.log('CMD_DONE'), 800)"`;
    const t1 = await registry.callToolDetailed('execute_command', { command: slowCmd, timeout_ms: 150, detach_after_ms: 5000 });
    assert.equal(t1.isError, true);
    assert.match(t1.text, /timed out/i);

    const t2 = await registry.callToolDetailed('execute_command', { command: slowCmd, timeout_ms: 5000, detach_after_ms: 5000 });
    assert.equal(t2.isError, false);
    assert.notEqual(t2.meta.cached, true);
    assert.match(t2.text, /CMD_DONE/);

    // Timed-out run_preset must NOT poison the 8s dedup cache
    const p1 = await registry.callToolDetailed('run_preset', { name: 'timeout_preset', timeout_ms: 150, detach_after_ms: 5000 });
    assert.equal(p1.isError, true);
    assert.match(p1.text, /timed out/i);

    const p2 = await registry.callToolDetailed('run_preset', { name: 'timeout_preset', timeout_ms: 5000, detach_after_ms: 5000 });
    assert.equal(p2.isError, false);
    assert.notEqual(p2.meta.cached, true);
    assert.match(p2.text, /PRESET_DONE/);

    // background_job(action: "stop") on an already-exited job must not overwrite status/finishedAt
    const quickBg = await registry.callToolDetailed('background_job', {
      action: 'start',
      command: `"${process.execPath}" -e "console.log('BG_QUICK_OK')"`
    });
    assert.equal(quickBg.isError, false);
    const jobId = quickBg.meta.id;
    const job = registry.jobs.get(jobId);
    const deadline = Date.now() + 4000;
    while (job.status === 'running' && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 30));
    }
    assert.equal(job.status, 'exited');
    const prevFinishedAt = job.finishedAt;

    const stopFinished = await registry.callToolDetailed('background_job', { action: 'stop', id: jobId });
    assert.equal(stopFinished.isError, false);
    assert.equal(stopFinished.meta.alreadyFinished, true);
    assert.equal(stopFinished.meta.status, 'exited');
    assert.equal(job.status, 'exited');
    assert.equal(job.finishedAt, prevFinishedAt);
    assert.match(stopFinished.text, /already exited/i);
  });
});
