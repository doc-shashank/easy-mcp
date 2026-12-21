'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createTestRegistry } = require('../helpers/workspace');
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
    await registry.callToolDetailed('write_file', { path: 'invalidate.txt', content: 'changed\n' });
    const r4 = await registry.callToolDetailed('execute_command', { command: fastCmd });
    assert.notEqual(r4.meta.cached, true);

    // Starting a background job right after identical execute_command exits succeeds cleanly
    const bgRes = await registry.callToolDetailed('background_job', { action: 'start', command: fastCmd });
    assert.equal(bgRes.isError, false);
    assert.ok(bgRes.meta.id);
    try { await registry.callTool('background_job', { action: 'stop', id: bgRes.meta.id }); } catch {}

    // promoteNow() coalescing: Call #1 still settles normally if process exits before detach_after_ms
    const coalCmd = `"${process.execPath}" -e "setTimeout(() => console.log('COAL_OK'), 350)"`;
    const p1 = registry.callToolDetailed('execute_command', { command: coalCmd, detach_after_ms: 5000 });
    await new Promise(r => setTimeout(r, 80));
    const c2 = await registry.callToolDetailed('execute_command', { command: coalCmd, detach_after_ms: 5000 });
    const c1 = await p1;
    assert.equal(c2.meta.coalesced, true);
    assert.ok(c2.meta.jobId);
    assert.equal(c1.isError, false);
    assert.equal(c1.meta.exitCode, 0);
    assert.match(c1.text, /COAL_OK/);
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
});
