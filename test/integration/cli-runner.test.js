'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { ScopeError } = require('../../server/security');
const { createTestRegistry, createTempDir } = require('../helpers/workspace');
const { writeCliFixtures } = require('../helpers/fixtures');
const { assertRejectsCode } = require('../helpers/assertions');

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitForPidExit(pid, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise(r => setTimeout(r, 50));
  }
  return !isPidAlive(pid);
}

function setupCliSandbox(t, cliToolsFactory) {
  const fixDir = createTempDir(t, 'emcp-cli-fix-');
  const fixtures = writeCliFixtures(fixDir);
  const harness = createTestRegistry(t, { withProfiles: true, disableShell: true });
  const tools = cliToolsFactory(fixtures, harness.dir);
  const saved = harness.profileManager.saveProfile({
    ...harness.profileManager.getProfile('cli-sandbox'),
    id: 'ctm21000001',
    builtIn: false,
    name: 'CLI Sandbox - Fork',
    description: 'Modified from CLI Sandbox profile',
    cliTools: tools
  });
  harness.profileManager.activateProfile(saved.profile.id);
  return { ...harness, fixDir, fixtures };
}

const READ_AUTH = { scopes: new Set(['mcp:read']), scope: 'mcp:read' };
const SHELL_ONLY_AUTH = { scopes: new Set(['mcp:shell']), scope: 'mcp:shell' };
const SHELL_AUTH = { scopes: new Set(['mcp:read', 'mcp:shell']), scope: 'mcp:read mcp:shell' };

describe('CLI Sandbox access control and 3-mode execution engine', () => {
  it('enforces tool visibility, OAuth scopes, disabled/unknown identifiers, READ_ONLY, and batch available_paths', async (t) => {
    const { dir, state, registry } = setupCliSandbox(t, ({ oneshotScript }, projDir) => {
      const insideProjExe = path.join(projDir, 'local-cli.exe');
      fs.writeFileSync(insideProjExe, 'dummy', 'utf8');
      return [
        { identifier: 'one', executablePath: process.execPath, mode: 'oneshot', defaultArgs: [oneshotScript], enabled: true },
        { identifier: 'disabled-cli', executablePath: process.execPath, mode: 'oneshot', defaultArgs: [oneshotScript], enabled: false },
        { identifier: 'in-proj', executablePath: insideProjExe, mode: 'oneshot', defaultArgs: [], enabled: true }
      ];
    });

    const exposed = new Set(registry.toolList().map(x => x.name));
    assert.equal(exposed.has('available_paths'), true);
    assert.equal(exposed.has('execute'), true);
    assert.equal(exposed.has('execute_command'), false);

    await assertRejectsCode(() => registry.callToolDetailed('execute_command', { command: 'echo hi' }), 'PROFILE_BLOCKED');

    // available_paths lists enabled tools, hides disabled, requires mcp:read
    const pathsRes = await registry.callToolDetailed('available_paths', {}, '', 'TEST', '', READ_AUTH);
    assert.equal(pathsRes.isError, false);
    assert.match(pathsRes.text, /identifier: one/);
    assert.equal(pathsRes.text.includes('disabled-cli'), false);

    await assertRejectsCode(
      () => registry.callToolDetailed('available_paths', {}, '', 'TEST', '', SHELL_ONLY_AUTH),
      'INSUFFICIENT_SCOPE',
      (e) => { assert.ok(e instanceof ScopeError); assert.equal(e.requiredScope, 'mcp:read'); }
    );

    // available_paths inside batch preserves full executable path inside projectRoot
    const batchAvail = await registry.callToolDetailed('batch', { calls: [{ tool: 'available_paths', arguments: {} }] });
    assert.equal(batchAvail.isError, false);
    assert.ok(batchAvail.text.includes(path.join(dir, 'local-cli.exe')));
    assert.ok(batchAvail.text.includes(`Active folder: ${dir}`));

    // execute enforces mcp:shell, rejects unknown/arbitrary/disabled identifiers, and respects READ_ONLY
    await assertRejectsCode(
      () => registry.callToolDetailed('execute', { identifier: 'one', args: ['hi'] }, '', 'TEST', '', READ_AUTH),
      'INSUFFICIENT_SCOPE',
      { requiredScope: 'mcp:shell' }
    );
    await assert.rejects(() => registry.callToolDetailed('execute', { identifier: 'unknown-id' }, '', 'TEST', '', SHELL_AUTH), /Unknown CLI identifier/i);
    await assert.rejects(() => registry.callToolDetailed('execute', { identifier: process.execPath }, '', 'TEST', '', SHELL_AUTH), /Unknown CLI identifier/i);
    await assert.rejects(() => registry.callToolDetailed('execute', { identifier: 'disabled-cli' }, '', 'TEST', '', SHELL_AUTH), /currently disabled/i);

    state.readOnly = true;
    await assertRejectsCode(() => registry.callToolDetailed('execute', { identifier: 'one', args: ['hi'] }, '', 'TEST', '', SHELL_AUTH), 'READ_ONLY');
  });

  it('oneshot mode supports args, tokenized command, stdin, cwd, exit codes, operator rejection, and 8s dedup', async (t) => {
    const { dir, registry } = setupCliSandbox(t, ({ oneshotScript }) => [
      { identifier: 'one', executablePath: process.execPath, mode: 'oneshot', defaultArgs: [oneshotScript], enabled: true }
    ]);

    const rArgs = await registry.callToolDetailed('execute', { identifier: 'one', args: ['hello', 'world'] }, '', 'TEST', '', SHELL_AUTH);
    assert.equal(rArgs.isError, false);
    assert.match(rArgs.text, /ARGS:\["hello","world"\]/);

    const rCmd = await registry.callToolDetailed('execute', { identifier: 'one', command: 'alpha "two words"' }, '', 'TEST', '', SHELL_AUTH);
    assert.equal(rCmd.isError, false);
    assert.match(rCmd.text, /ARGS:\["alpha","two words"\]/);

    await assert.rejects(() => registry.callToolDetailed('execute', { identifier: 'one', command: 'a && b' }, '', 'TEST', '', SHELL_AUTH), /Shell operators/i);
    await assert.rejects(() => registry.callToolDetailed('execute', { identifier: 'one', args: ['a'], command: 'b' }, '', 'TEST', '', SHELL_AUTH), /either args or command/i);

    const rCwd = await registry.callToolDetailed('execute', { identifier: 'one', args: ['cwd'] }, '', 'TEST', '', SHELL_AUTH);
    assert.equal(fs.realpathSync(rCwd.text.split(/\r?\n/).pop().trim()).toLowerCase(), fs.realpathSync(dir).toLowerCase());

    const rFail = await registry.callToolDetailed('execute', { identifier: 'one', args: ['fail'] }, '', 'TEST', '', SHELL_AUTH);
    assert.equal(rFail.isError, true);
    assert.equal(rFail.meta.exitCode, 2);

    // Dedup, force bypass, and distinct stdin non-collision
    const inA1 = await registry.callToolDetailed('execute', { identifier: 'one', args: ['stdin'], input: 'INPUT_A' }, '', 'TEST', '', SHELL_AUTH);
    assert.match(inA1.text, /STDIN:INPUT_A/);
    const inADup = await registry.callToolDetailed('execute', { identifier: 'one', args: ['stdin'], input: 'INPUT_A' }, '', 'TEST', '', SHELL_AUTH);
    assert.equal(inADup.meta.cached, true);
    const inAForce = await registry.callToolDetailed('execute', { identifier: 'one', args: ['stdin'], input: 'INPUT_A', force: true }, '', 'TEST', '', SHELL_AUTH);
    assert.notEqual(inAForce.meta.cached, true);
    const inB = await registry.callToolDetailed('execute', { identifier: 'one', args: ['stdin'], input: 'INPUT_B' }, '', 'TEST', '', SHELL_AUTH);
    assert.notEqual(inB.meta.cached, true);
    assert.match(inB.text, /STDIN:INPUT_B/);
  });

  it('repl mode handles promptPattern, persistent state, reset/close, crash recovery, idle-settle, and forced in-flight close', async (t) => {
    const { registry } = setupCliSandbox(t, ({ replScript, hangReplScript }) => [
      { identifier: 'repl-prompt', executablePath: process.execPath, mode: 'repl', defaultArgs: [replScript], promptPattern: '^mock>\\s*$', idleTimeoutMs: 250, noOutputSettleMs: 1500, exitCommand: 'exit', enabled: true },
      { identifier: 'repl-idle', executablePath: process.execPath, mode: 'repl', defaultArgs: [replScript, '--no-prompt'], promptPattern: '', idleTimeoutMs: 200, noOutputSettleMs: 1500, exitCommand: 'exit', enabled: true },
      { identifier: 'hang-repl', executablePath: process.execPath, mode: 'repl', defaultArgs: [hangReplScript], promptPattern: '^mock>\\s*$', idleTimeoutMs: 10000, noOutputSettleMs: 15000, timeoutMs: 15000, exitCommand: 'exit', enabled: true }
    ]);

    const r1 = await registry.callToolDetailed('execute', { identifier: 'repl-prompt', command: 'set a 42' }, '', 'TEST', '', SHELL_AUTH);
    assert.equal(r1.isError, false);
    assert.match(r1.text, /OK a=42/);
    const pid1 = r1.meta.pid;
    assert.ok(pid1 > 0);

    const r2 = await registry.callToolDetailed('execute', { identifier: 'repl-prompt', command: 'get a' }, '', 'TEST', '', SHELL_AUTH);
    assert.match(r2.text, /VAL:42/);
    assert.equal(r2.meta.pid, pid1);

    await assert.rejects(() => registry.callToolDetailed('execute', { identifier: 'repl-prompt', args: ['--bad'] }, '', 'TEST', '', SHELL_AUTH), /already running/i);

    const stat = await registry.callToolDetailed('execute', { identifier: 'repl-prompt', action: 'session_status' }, '', 'TEST', '', SHELL_AUTH);
    assert.match(stat.text, new RegExp(`PID: ${pid1}`));

    const rReset = await registry.callToolDetailed('execute', { identifier: 'repl-prompt', action: 'reset_session', command: 'get a' }, '', 'TEST', '', SHELL_AUTH);
    assert.match(rReset.text, /VAL:UNDEF/);
    assert.notEqual(rReset.meta.pid, pid1);
    assert.equal(await waitForPidExit(pid1), true);

    const rCrash = await registry.callToolDetailed('execute', { identifier: 'repl-prompt', command: 'crash' }, '', 'TEST', '', SHELL_AUTH);
    assert.equal(rCrash.isError, true);
    assert.equal(rCrash.meta.exitCode, 9);

    const rRecover = await registry.callToolDetailed('execute', { identifier: 'repl-prompt', command: 'set b 99' }, '', 'TEST', '', SHELL_AUTH);
    assert.match(rRecover.text, /OK b=99/);
    await registry.callToolDetailed('execute', { identifier: 'repl-prompt', action: 'close_session' }, '', 'TEST', '', SHELL_AUTH);
    assert.equal(await waitForPidExit(rRecover.meta.pid), true);

    // Idle-settled REPL without promptPattern + silent turn
    const riStart = await registry.callToolDetailed('execute', { identifier: 'repl-idle', command: 'set warm 1' }, '', 'TEST', '', SHELL_AUTH);
    assert.match(riStart.text, /OK warm=1/);
    const riSilent = await registry.callToolDetailed('execute', { identifier: 'repl-idle', command: 'silent x 77' }, '', 'TEST', '', SHELL_AUTH);
    assert.equal(riSilent.isError, false);
    const riGet = await registry.callToolDetailed('execute', { identifier: 'repl-idle', command: 'get x' }, '', 'TEST', '', SHELL_AUTH);
    assert.match(riGet.text, /VAL:77/);
    await registry.callToolDetailed('execute', { identifier: 'repl-idle', action: 'close_session' }, '', 'TEST', '', SHELL_AUTH);
    assert.equal(await waitForPidExit(riStart.meta.pid), true);

    // Forced closeReplSession settles an in-flight hanging turn promptly
    await registry.callToolDetailed('execute', { identifier: 'hang-repl' }, '', 'TEST', '', SHELL_AUTH);
    const t0 = Date.now();
    const turnP = registry.callToolDetailed('execute', { identifier: 'hang-repl', command: 'hang', timeout_ms: 15000 }, '', 'TEST', '', SHELL_AUTH);
    await new Promise(r => setTimeout(r, 200));
    await registry.cliRunner.closeReplSession('ctm21000001::hang-repl', { reason: 'forced-close-test', graceful: false });
    const turnRes = await turnP;
    assert.ok(Date.now() - t0 < 4000);
    assert.equal(turnRes.isError, true);
    assert.match(turnRes.text, /forced-close-test/);
  });

  it('auto mode classifies fast oneshot, promotes prompting REPL, streams non-REPL, detaches with input, guards duplicates, and promotes on abort', async (t) => {
    const { registry } = setupCliSandbox(t, ({ oneshotScript, replScript, streamingOneshotScript, slowStdinScript, slowStreamScript }) => [
      { identifier: 'auto-fast', executablePath: process.execPath, mode: 'auto', defaultArgs: [oneshotScript], probeMs: 2500, enabled: true },
      { identifier: 'auto-repl', executablePath: process.execPath, mode: 'auto', defaultArgs: [replScript], probeMs: 450, idleTimeoutMs: 250, exitCommand: 'exit', enabled: true },
      { identifier: 'auto-stream', executablePath: process.execPath, mode: 'auto', defaultArgs: [streamingOneshotScript], probeMs: 450, enabled: true },
      { identifier: 'auto-stdin', executablePath: process.execPath, mode: 'auto', defaultArgs: [slowStdinScript], probeMs: 300, enabled: true },
      { identifier: 'auto-slow', executablePath: process.execPath, mode: 'auto', defaultArgs: [slowStreamScript], probeMs: 300, enabled: true }
    ]);

    const af = await registry.callToolDetailed('execute', { identifier: 'auto-fast', args: ['quick'] }, '', 'TEST', '', SHELL_AUTH);
    assert.equal(af.meta.mode, 'oneshot');
    assert.match(af.text, /ARGS:\["quick"\]/);

    const ar1 = await registry.callToolDetailed('execute', { identifier: 'auto-repl', command: 'set k 123' }, '', 'TEST', '', SHELL_AUTH);
    assert.equal(ar1.meta.mode, 'repl');
    assert.equal(ar1.meta.promoted, true);
    const ar2 = await registry.callToolDetailed('execute', { identifier: 'auto-repl', command: 'get k' }, '', 'TEST', '', SHELL_AUTH);
    assert.match(ar2.text, /VAL:123/);
    await registry.callToolDetailed('execute', { identifier: 'auto-repl', action: 'close_session' }, '', 'TEST', '', SHELL_AUTH);
    assert.equal(await waitForPidExit(ar1.meta.pid), true);

    const asRes = await registry.callToolDetailed('execute', { identifier: 'auto-stream', args: ['--stream'] }, '', 'TEST', '', SHELL_AUTH);
    assert.equal(asRes.meta.mode, 'oneshot');
    assert.match(asRes.text, /STREAM_DONE/);
    const asDedup = await registry.callToolDetailed('execute', { identifier: 'auto-stream', args: ['--stream'] }, '', 'TEST', '', SHELL_AUTH);
    assert.equal(asDedup.meta.cached, true);

    // auto + input + detach_after_ms
    const autoDetach = await registry.callToolDetailed('execute', { identifier: 'auto-stdin', input: 'hello-auto', detach_after_ms: 150 });
    assert.equal(autoDetach.isError, false);
    assert.equal(autoDetach.meta.detached, true);
    assert.ok(autoDetach.meta.jobId);
    await registry.callToolDetailed('background_job', { action: 'stop', id: autoDetach.meta.jobId });

    // Duplicate-launch guard within 2000ms
    const acDup = new AbortController();
    const firstP = registry.callToolDetailed('execute', { identifier: 'auto-slow', args: ['--dup'], detach_after_ms: 10000 }, '', 'TEST', '', null, { signal: acDup.signal });
    await new Promise(r => setTimeout(r, 80));
    await assert.rejects(() => registry.callToolDetailed('execute', { identifier: 'auto-slow', args: ['--dup'], detach_after_ms: 10000 }), /Duplicate launch/);
    acDup.abort();
    const firstRes = await firstP;
    if (firstRes.meta?.jobId) await registry.callToolDetailed('background_job', { action: 'stop', id: firstRes.meta.jobId });

    // Abort after decidedOneshot promotes to background job instead of killing
    const acPromote = new AbortController();
    const promP = registry.callToolDetailed('execute', { identifier: 'auto-slow', args: ['--promote'], detach_after_ms: 10000 }, '', 'TEST', '', null, { signal: acPromote.signal });
    setTimeout(() => acPromote.abort(), 500);
    const promRes = await promP;
    assert.equal(promRes.isError, false);
    assert.equal(promRes.meta.detached, true);
    assert.ok(promRes.meta.jobId);
    await registry.callToolDetailed('background_job', { action: 'stop', id: promRes.meta.jobId });
  });

  it('serializes concurrent initial repl/auto spawns without leaking child processes and avoids auto-mode command dedup poisoning', async (t) => {
    const { registry } = setupCliSandbox(t, ({ oneshotScript, replScript }) => [
      { identifier: 'repl-prompt', executablePath: process.execPath, mode: 'repl', defaultArgs: [replScript], promptPattern: '^mock>\\s*$', idleTimeoutMs: 250, noOutputSettleMs: 1500, exitCommand: 'exit', enabled: true },
      { identifier: 'auto-repl', executablePath: process.execPath, mode: 'auto', defaultArgs: [replScript], probeMs: 450, idleTimeoutMs: 250, exitCommand: 'exit', enabled: true },
      { identifier: 'auto-fast', executablePath: process.execPath, mode: 'auto', defaultArgs: [oneshotScript], probeMs: 2500, enabled: true }
    ]);

    // Concurrent initial REPL calls must share a single spawned session & PID
    const [rc1, rc2] = await Promise.all([
      registry.callToolDetailed('execute', { identifier: 'repl-prompt', command: 'pid' }, '', 'TEST', '', SHELL_AUTH),
      registry.callToolDetailed('execute', { identifier: 'repl-prompt', command: 'pid' }, '', 'TEST', '', SHELL_AUTH)
    ]);
    const rPid1 = Number(rc1.text.match(/PID:(\d+)/)?.[1]);
    const rPid2 = Number(rc2.text.match(/PID:(\d+)/)?.[1]);
    assert.ok(rPid1 > 0);
    assert.equal(rPid1, rPid2);
    assert.equal(registry.cliRunner.getRunningCount(), 1);
    await registry.callToolDetailed('execute', { identifier: 'repl-prompt', action: 'close_session' }, '', 'TEST', '', SHELL_AUTH);
    assert.equal(await waitForPidExit(rPid1), true);
    assert.equal(registry.cliRunner.getRunningCount(), 0);

    // Concurrent initial auto-REPL calls must also share a single spawned session & PID
    const [ac1, ac2] = await Promise.all([
      registry.callToolDetailed('execute', { identifier: 'auto-repl', command: 'pid' }, '', 'TEST', '', SHELL_AUTH),
      registry.callToolDetailed('execute', { identifier: 'auto-repl', command: 'pid' }, '', 'TEST', '', SHELL_AUTH)
    ]);
    const aPid1 = Number(ac1.text.match(/PID:(\d+)/)?.[1]);
    const aPid2 = Number(ac2.text.match(/PID:(\d+)/)?.[1]);
    assert.ok(aPid1 > 0);
    assert.equal(aPid1, aPid2);
    assert.equal(registry.cliRunner.getRunningCount(), 1);
    await registry.callToolDetailed('execute', { identifier: 'auto-repl', action: 'close_session' }, '', 'TEST', '', SHELL_AUTH);
    assert.equal(await waitForPidExit(aPid1), true);
    assert.equal(registry.cliRunner.getRunningCount(), 0);

    // auto-mode one-shot with distinct command strings must not collide in dedup cache and must warn clearly
    const c1 = await registry.callToolDetailed('execute', { identifier: 'auto-fast', command: 'alpha' }, '', 'TEST', '', SHELL_AUTH);
    assert.equal(c1.meta.mode, 'oneshot');
    assert.equal(c1.meta.commandIgnored, true);
    assert.match(c1.text, /command.*was not sent/i);

    const c2 = await registry.callToolDetailed('execute', { identifier: 'auto-fast', command: 'beta' }, '', 'TEST', '', SHELL_AUTH);
    assert.notEqual(c2.meta.cached, true);
    assert.equal(c2.meta.commandIgnored, true);
    assert.match(c2.text, /command.*was not sent/i);
  });

  it('excludes timed-out/aborted CLI runs from dedup cache, cancels pendingSessionSpawns cleanly, and disposes idleReaper', async (t) => {
    const slowBannerScript = path.join(createTempDir(t, 'emcp-cli-slowbanner-'), 'slow-repl.js');
    fs.writeFileSync(slowBannerScript, [
      'setTimeout(() => {',
      '  process.stdout.write("ready> ");',
      '  process.stdin.setEncoding("utf8");',
      '  process.stdin.on("data", (d) => {',
      '    if (d.trim() === "exit") process.exit(0);',
      '    process.stdout.write("ECHO:" + d.trim() + "\\nready> ");',
      '  });',
      '}, 500);'
    ].join('\n'));
    const slowOneshotScript = path.join(createTempDir(t, 'emcp-cli-slowone-'), 'slow-one.js');
    fs.writeFileSync(slowOneshotScript, 'setTimeout(() => console.log("CLI_SLOW_OK"), 1500);\n');

    const { registry } = setupCliSandbox(t, () => [
      { identifier: 'slow-one', executablePath: process.execPath, mode: 'oneshot', defaultArgs: [slowOneshotScript], timeoutMs: 1000, enabled: true },
      { identifier: 'slow-auto', executablePath: process.execPath, mode: 'auto', defaultArgs: [slowOneshotScript], probeMs: 300, timeoutMs: 1000, enabled: true },
      { identifier: 'slow-repl', executablePath: process.execPath, mode: 'repl', defaultArgs: [slowBannerScript], promptPattern: '^ready>\\s*$', idleTimeoutMs: 200, exitCommand: 'exit', enabled: true }
    ]);

    // 1. Timed-out oneshot must not poison the 8s dedup cache
    const o1 = await registry.callToolDetailed('execute', { identifier: 'slow-one', timeout_ms: 1000, detach_after_ms: 5000 }, '', 'TEST', '', SHELL_AUTH);
    assert.equal(o1.isError, true);
    assert.match(o1.text, /timed out/i);
    const o2 = await registry.callToolDetailed('execute', { identifier: 'slow-one', timeout_ms: 5000, detach_after_ms: 5000 }, '', 'TEST', '', SHELL_AUTH);
    assert.equal(o2.isError, false);
    assert.notEqual(o2.meta.cached, true);
    assert.match(o2.text, /CLI_SLOW_OK/);

    // 2. Aborted auto run (before decidedOneshot) must not poison the 8s dedup cache
    const ac = new AbortController();
    const a1P = registry.callToolDetailed('execute', { identifier: 'slow-auto', args: ['--abort-case'], timeout_ms: 5000, detach_after_ms: 5000 }, '', 'TEST', '', SHELL_AUTH, { signal: ac.signal });
    setTimeout(() => ac.abort(), 80);
    const a1 = await a1P;
    assert.equal(a1.isError, true);
    const a2 = await registry.callToolDetailed('execute', { identifier: 'slow-auto', args: ['--abort-case'], timeout_ms: 5000, detach_after_ms: 5000 }, '', 'TEST', '', SHELL_AUTH);
    assert.equal(a2.isError, false);
    assert.notEqual(a2.meta.cached, true);
    assert.match(a2.text, /CLI_SLOW_OK/);

    // 3. close_session during an in-flight pendingSessionSpawns cancels and awaits without leaving an orphan REPL
    const spawnP = registry.callToolDetailed('execute', { identifier: 'slow-repl', command: 'ping' }, '', 'TEST', '', SHELL_AUTH);
    await new Promise(r => setTimeout(r, 100));
    await registry.callToolDetailed('execute', { identifier: 'slow-repl', action: 'close_session' }, '', 'TEST', '', SHELL_AUTH);
    const spawnRes = await spawnP;
    assert.equal(spawnRes.meta.cancelled, true);
    assert.equal(registry.cliRunner.getRunningCount(), 0);

    // 4. dispose() clears idleReaper and stops active sessions
    const rOk = await registry.callToolDetailed('execute', { identifier: 'slow-repl', command: 'hello' }, '', 'TEST', '', SHELL_AUTH);
    assert.equal(rOk.isError, false);
    assert.equal(registry.cliRunner.getRunningCount(), 1);
    const stoppedCount = registry.cliRunner.dispose();
    assert.equal(stoppedCount, 1);
    assert.equal(registry.cliRunner.getRunningCount(), 0);
  });
});
