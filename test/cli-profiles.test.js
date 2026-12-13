'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const { createProfileManager, isShellBinaryPath, validatePromptPattern } = require('../server/profiles');
const { createPathGuard, ScopeError } = require('../server/security');
const { createSnapshotStore } = require('../server/snapshots');
const { createToolRegistry } = require('../server/tools');

const LOOPBACK = ['127', '0', '0', '1'].join('.');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, LOOPBACK, () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForServer(baseUrl) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/`);
      if (r.ok) return r.text();
    } catch {}
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error('Timed out waiting for Easy MCP server');
}

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise(r => setTimeout(r, 60));
  }
  return !isPidAlive(pid);
}

function writeFixtures(dir) {
  const oneshotScript = path.join(dir, 'oneshot-cli.js');
  fs.writeFileSync(oneshotScript, [
    "'use strict';",
    "const args = process.argv.slice(2);",
    "if (args[0] === 'fail') { console.error('INTENTIONAL_FAILURE'); process.exit(2); }",
    "if (args[0] === 'cwd') { console.log(process.cwd()); process.exit(0); }",
    "if (args[0] === 'envcheck') { console.log('SECRET=' + (process.env.EASY_MCP_TOKEN || 'SCRUBBED')); process.exit(0); }",
    "if (args[0] === 'stdin') {",
    "  let buf = '';",
    "  process.stdin.setEncoding('utf8');",
    "  process.stdin.on('data', d => { buf += d; });",
    "  process.stdin.on('end', () => { console.log('STDIN:' + buf.trim()); process.exit(0); });",
    "  return;",
    "}",
    "console.log('ARGS:' + JSON.stringify(args));"
  ].join('\n'), 'utf8');

  const replScript = path.join(dir, 'repl-cli.js');
  fs.writeFileSync(replScript, [
    "'use strict';",
    "const readline = require('readline');",
    "const usePrompt = !process.argv.includes('--no-prompt');",
    "const store = new Map();",
    "process.stdout.write('MOCK_REPL_READY\\n');",
    "if (usePrompt) process.stdout.write('mock> ');",
    "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
    "rl.on('line', (line) => {",
    "  const trimmed = line.trim();",
    "  if (trimmed === 'exit' || trimmed === 'quit') {",
    "    process.stdout.write('BYE\\n');",
    "    process.exit(0);",
    "  }",
    "  if (trimmed === 'crash') {",
    "    process.stderr.write('BOOM_CRASH\\n');",
    "    process.exit(9);",
    "  }",
    "  if (trimmed.startsWith('silent ')) {",
    "    const [, k, v] = trimmed.split(' ');",
    "    store.set(k, v);",
    "    return;",
    "  }",
    "  if (trimmed.startsWith('set ')) {",
    "    const [, k, v] = trimmed.split(' ');",
    "    store.set(k, v);",
    "    process.stdout.write('OK ' + k + '=' + v + '\\n');",
    "  } else if (trimmed.startsWith('get ')) {",
    "    const k = trimmed.slice(4).trim();",
    "    process.stdout.write('VAL:' + (store.has(k) ? store.get(k) : 'UNDEF') + '\\n');",
    "  } else if (trimmed === 'pid') {",
    "    process.stdout.write('PID:' + process.pid + '\\n');",
    "  } else if (trimmed) {",
    "    process.stdout.write('ECHO:' + trimmed + '\\n');",
    "  }",
    "  if (usePrompt) process.stdout.write('mock> ');",
    "});"
  ].join('\n'), 'utf8');

  const streamingOneshotScript = path.join(dir, 'stream-oneshot.js');
  fs.writeFileSync(streamingOneshotScript, [
    "'use strict';",
    "let step = 0;",
    "const iv = setInterval(() => {",
    "  step++;",
    "  console.log('PROGRESS_LINE_' + step);",
    "  if (step >= 5) {",
    "    clearInterval(iv);",
    "    console.log('STREAM_DONE');",
    "    process.exit(0);",
    "  }",
    "}, 150);"
  ].join('\n'), 'utf8');

  return { oneshotScript, replScript, streamingOneshotScript };
}

test('Phase 4: available_paths, execute access control, OAuth scopes, and 3-mode execution engine (oneshot, repl, auto)', async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-cli-home-'));
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-cli-proj-'));
  const fixDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-cli-fix-'));
  t.after(() => {
    try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(projDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(fixDir, { recursive: true, force: true }); } catch {}
  });

  const { oneshotScript, replScript, streamingOneshotScript } = writeFixtures(fixDir);

  let readOnly = false;
  let disableShell = true; // General shell is OFF!
  const mgr = createProfileManager({ easyMcpHome: tmpHome });

  const cliSandbox = {
    ...mgr.getProfile('cli-sandbox'),
    cliTools: [
      {
        identifier: 'one',
        executablePath: process.execPath,
        mode: 'oneshot',
        defaultArgs: [oneshotScript],
        description: 'One-shot test fixture',
        enabled: true
      },
      {
        identifier: 'disabled-cli',
        executablePath: process.execPath,
        mode: 'oneshot',
        defaultArgs: [oneshotScript],
        description: 'Should be hidden',
        enabled: false
      },
      {
        identifier: 'repl-prompt',
        executablePath: process.execPath,
        mode: 'repl',
        defaultArgs: [replScript],
        promptPattern: '^mock>\\s*$',
        idleTimeoutMs: 250,
        noOutputSettleMs: 350,
        exitCommand: 'exit',
        description: 'Prompting mock REPL',
        enabled: true
      },
      {
        identifier: 'repl-idle',
        executablePath: process.execPath,
        mode: 'repl',
        defaultArgs: [replScript, '--no-prompt'],
        promptPattern: '',
        idleTimeoutMs: 200,
        noOutputSettleMs: 350,
        exitCommand: 'exit',
        description: 'Idle-settled mock REPL without prompt',
        enabled: true
      },
      {
        identifier: 'auto-fast',
        executablePath: process.execPath,
        mode: 'auto',
        defaultArgs: [oneshotScript],
        probeMs: 600,
        description: 'Auto mode fast non-REPL',
        enabled: true
      },
      {
        identifier: 'auto-repl',
        executablePath: process.execPath,
        mode: 'auto',
        defaultArgs: [replScript],
        probeMs: 450,
        idleTimeoutMs: 250,
        exitCommand: 'exit',
        description: 'Auto mode prompting REPL',
        enabled: true
      },
      {
        identifier: 'auto-stream',
        executablePath: process.execPath,
        mode: 'auto',
        defaultArgs: [streamingOneshotScript],
        probeMs: 450,
        description: 'Auto mode streaming non-REPL',
        enabled: true
      }
    ]
  };
  mgr.saveProfile(cliSandbox);
  mgr.activateProfile('cli-sandbox');

  const guard = createPathGuard({
    getProjectRoot: () => projDir,
    isSkipJail: () => false,
    isDisableShell: () => disableShell,
    isProtectSecrets: () => true
  });
  const snaps = createSnapshotStore({ pathGuard: guard, getProjectRoot: () => projDir });
  const registry = createToolRegistry({
    pathGuard: guard,
    snapshots: snaps,
    getProjectRoot: () => projDir,
    setProjectAsync: async () => projDir,
    isReadOnly: () => readOnly,
    isDisableShell: () => disableShell,
    isSkipJail: () => false,
    isProtectSecrets: () => true,
    getDisabledTools: () => new Set(),
    getActiveProfile: () => mgr.getActiveProfile(),
    loadPresets: () => ({}),
    nextCallId: () => 1,
    onCallStarted: () => {},
    onCallCompleted: () => {}
  });
  t.after(() => registry.cliRunner.stopAllReplSessions('test-teardown'));

  // 1. Tool list visibility in CLI Sandbox
  const exposedNames = new Set(registry.toolList().map(x => x.name));
  assert.equal(exposedNames.has('available_paths'), true);
  assert.equal(exposedNames.has('execute'), true);
  assert.equal(exposedNames.has('execute_command'), false);
  assert.equal(exposedNames.has('dotnet_build'), false);

  // execute_command blocked with hint to use execute
  await assert.rejects(
    () => registry.callToolDetailed('execute_command', { command: 'echo hi' }),
    /disabled by the active profile.*execute/i
  );

  // 2. available_paths lists enabled tools, hides disabled tools, enforces mcp:read
  const readAuth = { scopes: new Set(['mcp:read']), scope: 'mcp:read' };
  const shellOnlyAuth = { scopes: new Set(['mcp:shell']), scope: 'mcp:shell' };
  const shellAuth = { scopes: new Set(['mcp:read', 'mcp:shell']), scope: 'mcp:read mcp:shell' };

  const pathsRes = await registry.callToolDetailed('available_paths', {}, '', 'TEST', '', readAuth);
  assert.equal(pathsRes.isError, false);
  assert.match(pathsRes.text, /identifier: one/);
  assert.match(pathsRes.text, /identifier: repl-prompt/);
  assert.match(pathsRes.text, new RegExp(path.dirname(process.execPath).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(pathsRes.text, /status: ready/);
  assert.doesNotMatch(pathsRes.text, /disabled-cli/);

  await assert.rejects(
    () => registry.callToolDetailed('available_paths', {}, '', 'TEST', '', shellOnlyAuth),
    (err) => err instanceof ScopeError && err.requiredScope === 'mcp:read'
  );

  // 3. execute enforces mcp:shell scope, rejects unknown/disabled/arbitrary paths, blocks under READ_ONLY
  await assert.rejects(
    () => registry.callToolDetailed('execute', { identifier: 'one', args: ['hi'] }, '', 'TEST', '', readAuth),
    (err) => err instanceof ScopeError && err.requiredScope === 'mcp:shell'
  );
  await assert.rejects(
    () => registry.callToolDetailed('execute', { identifier: 'unknown-id' }, '', 'TEST', '', shellAuth),
    /Unknown CLI identifier/i
  );
  await assert.rejects(
    () => registry.callToolDetailed('execute', { identifier: process.execPath }, '', 'TEST', '', shellAuth),
    /Unknown CLI identifier/i
  );
  await assert.rejects(
    () => registry.callToolDetailed('execute', { identifier: 'disabled-cli' }, '', 'TEST', '', shellAuth),
    /currently disabled/i
  );

  readOnly = true;
  await assert.rejects(
    () => registry.callToolDetailed('execute', { identifier: 'one', args: ['hi'] }, '', 'TEST', '', shellAuth),
    /read-only/i
  );
  readOnly = false;

  // 4. Mode 1 (oneshot): works with global DISABLE_SHELL=true, supports args, command tokenization, stdin, exit codes, cwd
  const oneArgs = await registry.callToolDetailed('execute', { identifier: 'one', args: ['hello', 'world'] }, '', 'TEST', '', shellAuth);
  assert.equal(oneArgs.isError, false);
  assert.match(oneArgs.text, /Exit code: 0/);
  assert.match(oneArgs.text, /ARGS:\["hello","world"\]/);

  const oneCmd = await registry.callToolDetailed('execute', { identifier: 'one', command: 'alpha "two words"' }, '', 'TEST', '', shellAuth);
  assert.equal(oneCmd.isError, false);
  assert.match(oneCmd.text, /ARGS:\["alpha","two words"\]/);

  // Reject shell operators in oneshot command & reject both args+command
  await assert.rejects(
    () => registry.callToolDetailed('execute', { identifier: 'one', command: 'alpha && beta' }, '', 'TEST', '', shellAuth),
    /Shell operators/i
  );
  await assert.rejects(
    () => registry.callToolDetailed('execute', { identifier: 'one', args: ['a'], command: 'b' }, '', 'TEST', '', shellAuth),
    /either args or command/i
  );

  // Stdin input
  const oneIn = await registry.callToolDetailed('execute', { identifier: 'one', args: ['stdin'], input: 'payload-42\n' }, '', 'TEST', '', shellAuth);
  assert.equal(oneIn.isError, false);
  assert.match(oneIn.text, /STDIN:payload-42/);

  // CWD === projectRoot
  const oneCwd = await registry.callToolDetailed('execute', { identifier: 'one', args: ['cwd'] }, '', 'TEST', '', shellAuth);
  assert.equal(oneCwd.isError, false);
  assert.equal(
    fs.realpathSync(oneCwd.text.split(/\r?\n/).pop().trim()).toLowerCase(),
    fs.realpathSync(projDir).toLowerCase()
  );

  // Non-zero exit code -> isError: true
  const oneFail = await registry.callToolDetailed('execute', { identifier: 'one', args: ['fail'] }, '', 'TEST', '', shellAuth);
  assert.equal(oneFail.isError, true);
  assert.equal(oneFail.meta.exitCode, 2);
  assert.match(oneFail.text, /INTENTIONAL_FAILURE/);

  // 5. Mode 2 (repl): promptPattern resolution, persistent state, session_status, reset_session, close_session, crash recovery
  const r1 = await registry.callToolDetailed('execute', { identifier: 'repl-prompt', command: 'set a 42' }, '', 'TEST', '', shellAuth);
  assert.equal(r1.isError, false);
  assert.match(r1.text, /OK a=42/);
  assert.match(r1.text, /\[repl: prompt ready\]/);
  const replPid1 = r1.meta.pid;
  assert.ok(replPid1 > 0);

  const r2 = await registry.callToolDetailed('execute', { identifier: 'repl-prompt', command: 'get a' }, '', 'TEST', '', shellAuth);
  assert.equal(r2.isError, false);
  assert.match(r2.text, /VAL:42/);
  assert.equal(r2.meta.pid, replPid1);

  // Reject args while REPL is running
  await assert.rejects(
    () => registry.callToolDetailed('execute', { identifier: 'repl-prompt', args: ['--bad'] }, '', 'TEST', '', shellAuth),
    /already running/i
  );

  // session_status reports running PID
  const rStat = await registry.callToolDetailed('execute', { identifier: 'repl-prompt', action: 'session_status' }, '', 'TEST', '', shellAuth);
  assert.equal(rStat.isError, false);
  assert.match(rStat.text, new RegExp(`PID: ${replPid1}`));

  // reset_session spawns fresh process and clears in-memory state
  const rReset = await registry.callToolDetailed('execute', { identifier: 'repl-prompt', action: 'reset_session', command: 'get a' }, '', 'TEST', '', shellAuth);
  assert.equal(rReset.isError, false);
  assert.match(rReset.text, /VAL:UNDEF/);
  assert.notEqual(rReset.meta.pid, replPid1);
  assert.equal(await waitForPidExit(replPid1), true);

  // Crash recovery: crash mid-turn returns isError: true, cleans session, next run spawns fresh REPL
  const rCrash = await registry.callToolDetailed('execute', { identifier: 'repl-prompt', command: 'crash' }, '', 'TEST', '', shellAuth);
  assert.equal(rCrash.isError, true);
  assert.equal(rCrash.meta.exited, true);
  assert.equal(rCrash.meta.exitCode, 9);
  const rRecover = await registry.callToolDetailed('execute', { identifier: 'repl-prompt', command: 'set b 99' }, '', 'TEST', '', shellAuth);
  assert.equal(rRecover.isError, false);
  assert.match(rRecover.text, /OK b=99/);
  const rClose = await registry.callToolDetailed('execute', { identifier: 'repl-prompt', action: 'close_session' }, '', 'TEST', '', shellAuth);
  assert.equal(rClose.isError, false);
  assert.equal(await waitForPidExit(rRecover.meta.pid), true);

  // Idle-settled REPL without promptPattern + zero-output settle
  const riStart = await registry.callToolDetailed('execute', { identifier: 'repl-idle', command: 'set warm 1' }, '', 'TEST', '', shellAuth);
  assert.equal(riStart.isError, false);
  assert.match(riStart.text, /OK warm=1/);
  assert.match(riStart.text, /settled after 200ms/i);
  const ri1 = await registry.callToolDetailed('execute', { identifier: 'repl-idle', command: 'silent x 77' }, '', 'TEST', '', shellAuth);
  assert.equal(ri1.isError, false);
  assert.match(ri1.text, /no output — REPL still running/i);
  const ri2 = await registry.callToolDetailed('execute', { identifier: 'repl-idle', command: 'get x' }, '', 'TEST', '', shellAuth);
  assert.equal(ri2.isError, false);
  assert.match(ri2.text, /VAL:77/);
  assert.match(ri2.text, /settled after 200ms/i);
  await registry.callToolDetailed('execute', { identifier: 'repl-idle', action: 'close_session' }, '', 'TEST', '', shellAuth);
  assert.equal(await waitForPidExit(riStart.meta.pid), true);

  // 6. Mode 3 (auto): fast non-REPL, prompting REPL auto-promotion, streaming long-running non-REPL
  const tAutoFast0 = Date.now();
  const af = await registry.callToolDetailed('execute', { identifier: 'auto-fast', args: ['quick'] }, '', 'TEST', '', shellAuth);
  const afMs = Date.now() - tAutoFast0;
  assert.equal(af.isError, false);
  assert.equal(af.meta.mode, 'oneshot');
  assert.match(af.text, /ARGS:\["quick"\]/);
  assert.ok(afMs < 3000, `Expected fast oneshot completion, took ${afMs}ms`);

  // Auto prompting REPL promotes and preserves state across calls
  const ar1 = await registry.callToolDetailed('execute', { identifier: 'auto-repl', command: 'set k 123' }, '', 'TEST', '', shellAuth);
  assert.equal(ar1.isError, false);
  assert.equal(ar1.meta.mode, 'repl');
  assert.equal(ar1.meta.promoted, true);
  assert.match(ar1.text, /OK k=123/);
  const ar2 = await registry.callToolDetailed('execute', { identifier: 'auto-repl', command: 'get k' }, '', 'TEST', '', shellAuth);
  assert.equal(ar2.isError, false);
  assert.equal(ar2.meta.mode, 'repl');
  assert.match(ar2.text, /VAL:123/);
  await registry.callToolDetailed('execute', { identifier: 'auto-repl', action: 'close_session' }, '', 'TEST', '', shellAuth);
  assert.equal(await waitForPidExit(ar1.meta.pid), true);

  // Auto streaming non-REPL stays oneshot until exit without false REPL promotion
  const asRes = await registry.callToolDetailed('execute', { identifier: 'auto-stream', args: ['--stream'] }, '', 'TEST', '', shellAuth);
  assert.equal(asRes.isError, false);
  assert.equal(asRes.meta.mode, 'oneshot');
  assert.equal(asRes.meta.exitCode, 0);
  assert.match(asRes.text, /PROGRESS_LINE_1/);
  assert.match(asRes.text, /STREAM_DONE/);

  // Auto-fresh oneshot dedup & force: true bypass
  const asDedup = await registry.callToolDetailed('execute', { identifier: 'auto-stream', args: ['--stream'] }, '', 'TEST', '', shellAuth);
  assert.equal(asDedup.isError, false);
  assert.equal(asDedup.meta.cached, true);
  assert.match(asDedup.text, /\[Deduplicated:/);
  const asForce = await registry.callToolDetailed('execute', { identifier: 'auto-stream', args: ['--stream'], force: true }, '', 'TEST', '', shellAuth);
  assert.equal(asForce.isError, false);
  assert.notEqual(asForce.meta.cached, true);

  // Oneshot 8s dedup, force: true bypass, and distinct stdin input non-collision
  const osIn1 = await registry.callToolDetailed('execute', { identifier: 'one', args: ['stdin'], input: 'INPUT_A' }, '', 'TEST', '', shellAuth);
  assert.equal(osIn1.isError, false);
  assert.match(osIn1.text, /INPUT_A/);
  const osIn1Dup = await registry.callToolDetailed('execute', { identifier: 'one', args: ['stdin'], input: 'INPUT_A' }, '', 'TEST', '', shellAuth);
  assert.equal(osIn1Dup.isError, false);
  assert.equal(osIn1Dup.meta.cached, true);
  assert.match(osIn1Dup.text, /\[Deduplicated:/);
  const osIn1Force = await registry.callToolDetailed('execute', { identifier: 'one', args: ['stdin'], input: 'INPUT_A', force: true }, '', 'TEST', '', shellAuth);
  assert.equal(osIn1Force.isError, false);
  assert.notEqual(osIn1Force.meta.cached, true);
  const osIn2 = await registry.callToolDetailed('execute', { identifier: 'one', args: ['stdin'], input: 'INPUT_B' }, '', 'TEST', '', shellAuth);
  assert.equal(osIn2.isError, false);
  assert.notEqual(osIn2.meta.cached, true);
  assert.match(osIn2.text, /INPUT_B/);
});

test('Phase 4: live server shell-binary confirmation guard, prompt regex validation, MCP initialize, and REPL cleanup on profile & folder switch', async (t) => {
  const projA = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-cli-srv-a-'));
  const projB = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-cli-srv-b-'));
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-cli-srv-home-'));
  const fixDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-cli-srv-fix-'));
  t.after(() => {
    try { fs.rmSync(projA, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(projB, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(fakeHome, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(fixDir, { recursive: true, force: true }); } catch {}
  });

  const { replScript } = writeFixtures(fixDir);

  // Unit validation sanity checks
  assert.equal(isShellBinaryPath('C:\\Windows\\System32\\cmd.exe'), true);
  assert.equal(isShellBinaryPath('/bin/bash'), true);
  assert.equal(isShellBinaryPath(process.execPath), false);
  assert.throws(() => validatePromptPattern('(a+)+$'), /catastrophic backtracking/i);

  const port = await getFreePort();
  const token = 'cli-phase4-token-' + Date.now();
  const baseUrl = `http://${LOOPBACK}:${port}`;

  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js'), projA], {
    env: {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      EASY_MCP_PORT: String(port),
      EASY_MCP_TOKEN: token,
      EASY_MCP_NO_TUNNEL: '1'
    },
    stdio: 'ignore'
  });
  t.after(() => { try { child.kill(); } catch {} });

  const html = await waitForServer(baseUrl);
  const adminMatch = html.match(/<meta name="easy-mcp-admin" content="([^"]+)"/);
  assert.ok(adminMatch, 'Expected admin token meta tag');
  const adminHeaders = { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': adminMatch[1] };

  // 1. Reject shell interpreter binary unless allowShellBinary: true
  const shellBinPath = process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')
    : '/bin/sh';
  const rejShell = await fetch(`${baseUrl}/api/profiles/save`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      profile: {
        id: 'cli-sandbox',
        name: 'CLI Sandbox',
        kind: 'cli_restricted',
        shellPolicy: 'disabled',
        readOnlyOverride: 'inherit',
        toolPolicy: { mode: 'all_except_disabled', tools: [] },
        cliTools: [{ identifier: 'bad-shell', executablePath: shellBinPath, mode: 'oneshot' }]
      }
    })
  });
  assert.equal(rejShell.status, 400);
  const rejShellJson = await rejShell.json();
  assert.match(rejShellJson.error, /shell interpreter.*allowShellBinary/i);

  // Reject unsafe backtracking promptPattern
  const rejRegex = await fetch(`${baseUrl}/api/profiles/save`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      profile: {
        id: 'cli-sandbox',
        name: 'CLI Sandbox',
        kind: 'cli_restricted',
        shellPolicy: 'disabled',
        readOnlyOverride: 'inherit',
        toolPolicy: { mode: 'all_except_disabled', tools: [] },
        cliTools: [{ identifier: 'bad-re', executablePath: process.execPath, mode: 'repl', promptPattern: '(a+)+$' }]
      }
    })
  });
  assert.equal(rejRegex.status, 400);
  const rejRegexJson = await rejRegex.json();
  assert.match(rejRegexJson.error, /catastrophic backtracking/i);

  // Save valid CLI Sandbox config & activate
  const saveOk = await fetch(`${baseUrl}/api/profiles/save`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      profile: {
        id: 'cli-sandbox',
        name: 'CLI Sandbox',
        kind: 'cli_restricted',
        shellPolicy: 'disabled',
        readOnlyOverride: 'inherit',
        toolPolicy: { mode: 'all_except_disabled', tools: [] },
        cliTools: [
          {
            identifier: 'myrepl',
            executablePath: process.execPath,
            mode: 'repl',
            defaultArgs: [replScript],
            promptPattern: '^mock>\\s*$',
            idleTimeoutMs: 250,
            exitCommand: 'exit',
            description: 'Live server mock REPL'
          }
        ]
      }
    })
  });
  assert.equal(saveOk.status, 200);
  const actRes = await fetch(`${baseUrl}/api/profiles/activate`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ id: 'cli-sandbox' })
  });
  assert.equal(actRes.status, 200);

  // 2. Verify MCP initialize mentions available_paths & execute
  const initRes = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } }
    })
  });
  assert.equal(initRes.status, 200);
  const initJson = await initRes.json();
  assert.match(initJson.result.instructions, /available_paths/i);
  assert.match(initJson.result.instructions, /execute/i);

  // 3. Start REPL via /call, verify PID alive, then switch profile -> PID must exit!
  const call1 = await fetch(`${baseUrl}/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ name: 'execute', arguments: { identifier: 'myrepl', command: 'pid' } })
  });
  assert.equal(call1.status, 200);
  const call1Json = await call1.json();
  const pidMatch1 = String(call1Json.result || '').match(/PID:(\d+)/);
  assert.ok(pidMatch1, `Expected PID in output: ${call1Json.result}`);
  const livePid1 = Number(pidMatch1[1]);
  assert.equal(isPidAlive(livePid1), true);

  // GET /api/profiles reports the running REPL session
  const profList = await (await fetch(`${baseUrl}/api/profiles`, { headers: adminHeaders })).json();
  assert.equal(profList.replSessions.length, 1);
  assert.equal(profList.replSessions[0].pid, livePid1);

  // Switching to Default profile must kill live REPL
  await fetch(`${baseUrl}/api/profiles/activate`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ id: 'default' })
  });
  assert.equal(await waitForPidExit(livePid1), true, 'REPL process must exit when switching profiles');

  // 4. Switch back to cli-sandbox, start REPL again, then switch active project folder -> PID must exit!
  await fetch(`${baseUrl}/api/profiles/activate`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ id: 'cli-sandbox' })
  });
  const call2 = await fetch(`${baseUrl}/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ name: 'execute', arguments: { identifier: 'myrepl', command: 'pid' } })
  });
  const call2Json = await call2.json();
  const pidMatch2 = String(call2Json.result || '').match(/PID:(\d+)/);
  assert.ok(pidMatch2);
  const livePid2 = Number(pidMatch2[1]);
  assert.equal(isPidAlive(livePid2), true);

  const setProjRes = await fetch(`${baseUrl}/api/set-project`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ path: projB })
  });
  assert.equal(setProjRes.status, 200);
  assert.equal(await waitForPidExit(livePid2), true, 'REPL process must exit when switching active project folder');

  // 5. Start REPL once more and stop via /api/cli/repl-stop
  const call3 = await fetch(`${baseUrl}/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ name: 'execute', arguments: { identifier: 'myrepl', command: 'pid' } })
  });
  const call3Json = await call3.json();
  const livePid3 = Number(String(call3Json.result || '').match(/PID:(\d+)/)[1]);
  assert.equal(isPidAlive(livePid3), true);

  const stopRes = await fetch(`${baseUrl}/api/cli/repl-stop`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ identifier: 'myrepl', profileId: 'cli-sandbox' })
  });
  assert.equal(stopRes.status, 200);
  const stopJson = await stopRes.json();
  assert.equal(stopJson.stopped, 1);
  assert.equal(await waitForPidExit(livePid3), true, 'REPL process must exit after /api/cli/repl-stop');

  // 6. Bug B5: Deleting an inactive custom profile & saving unrelated fields/tools on active profile must NOT kill running REPL; modifying/disabling the running CLI tool MUST stop it
  const call4 = await fetch(`${baseUrl}/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ name: 'execute', arguments: { identifier: 'myrepl', command: 'pid' } })
  });
  assert.equal(call4.status, 200);
  const livePid4 = Number(String((await call4.json()).result || '').match(/PID:(\d+)/)[1]);
  assert.equal(isPidAlive(livePid4), true);

  // Create and delete an inactive custom profile -> livePid4 must stay alive
  const createInactive = await fetch(`${baseUrl}/api/profiles/save`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      profile: {
        id: 'temp-inactive',
        name: 'Temp Inactive',
        kind: 'custom',
        description: 'Temporary inactive profile'
      }
    })
  });
  assert.equal(createInactive.status, 200);
  const delInactive = await fetch(`${baseUrl}/api/profiles/delete`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ id: 'temp-inactive' })
  });
  assert.equal(delInactive.status, 200);
  await new Promise(r => setTimeout(r, 150));
  assert.equal(isPidAlive(livePid4), true, 'Deleting an inactive custom profile must not kill active REPL');

  // Edit active cli-sandbox description and add a second CLI entry -> livePid4 must stay alive
  const curState = await (await fetch(`${baseUrl}/api/profiles`, { headers: adminHeaders })).json();
  const activeSandbox = curState.profiles['cli-sandbox'];
  const saveUnrelated = await fetch(`${baseUrl}/api/profiles/save`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      profile: {
        ...activeSandbox,
        description: 'Updated description without touching myrepl runtime config',
        cliTools: [
          ...activeSandbox.cliTools,
          {
            identifier: 'other-cli',
            executablePath: process.execPath,
            mode: 'oneshot',
            defaultArgs: ['-e', 'console.log("hi")'],
            enabled: true
          }
        ]
      }
    })
  });
  assert.equal(saveUnrelated.status, 200);
  await new Promise(r => setTimeout(r, 150));
  assert.equal(isPidAlive(livePid4), true, 'Adding another CLI entry or changing description must not kill untouched REPL');

  // Modify myrepl defaultArgs (or disable it) -> livePid4 MUST exit
  const curState2 = await (await fetch(`${baseUrl}/api/profiles`, { headers: adminHeaders })).json();
  const activeSandbox2 = curState2.profiles['cli-sandbox'];
  const saveModified = await fetch(`${baseUrl}/api/profiles/save`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      profile: {
        ...activeSandbox2,
        cliTools: activeSandbox2.cliTools.map((c) =>
          c.identifier === 'myrepl' ? { ...c, enabled: false } : c
        )
      }
    })
  });
  assert.equal(saveModified.status, 200);
  assert.equal(await waitForPidExit(livePid4), true, 'Disabling or modifying a running CLI tool must stop its REPL');
});

test('Phase A regression fixes: auto+input detach, available_paths in batch, runAutoFresh dup/abort, and closeReplSession in-flight', async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-pa-home-'));
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-pa-proj-'));
  const fixDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-pa-fix-'));
  t.after(() => {
    try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(projDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(fixDir, { recursive: true, force: true }); } catch {}
  });

  // Slow stdin-reading fixture (Bug B1)
  const slowStdinScript = path.join(fixDir, 'slow-stdin.js');
  fs.writeFileSync(slowStdinScript, [
    "'use strict';",
    "let buf = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', d => { buf += d; });",
    "process.stdin.on('end', () => {",
    "  console.log('GOT:' + buf.trim());",
    "  setTimeout(() => { console.log('DONE'); process.exit(0); }, 2500);",
    "});"
  ].join('\n'), 'utf8');

  // Streaming fixture for Bug B4 (abort after decidedOneshot) and Bug B6 (duplicate-launch guard)
  const slowStreamScript = path.join(fixDir, 'slow-stream.js');
  fs.writeFileSync(slowStreamScript, [
    "'use strict';",
    "let n = 0;",
    "const iv = setInterval(() => {",
    "  n++;",
    "  console.log('TICK_' + n);",
    "  if (n >= 40) { clearInterval(iv); process.exit(0); }",
    "}, 80);"
  ].join('\n'), 'utf8');

  // Unresponsive REPL fixture (Bug B3)
  const hangReplScript = path.join(fixDir, 'hang-repl.js');
  fs.writeFileSync(hangReplScript, [
    "'use strict';",
    "const readline = require('readline');",
    "process.stdout.write('READY\\nmock> ');",
    "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
    "rl.on('line', (line) => {",
    "  if (line.trim() === 'hang') {",
    "    process.stdout.write('HANGING_NOW\\n');",
    "    setInterval(() => {}, 1000);",
    "  }",
    "});"
  ].join('\n'), 'utf8');

  // Dummy tool inside projectRoot for Bug B2 (available_paths in batch must not redact projectRoot)
  const insideProjExe = path.join(projDir, 'local-cli.exe');
  fs.writeFileSync(insideProjExe, 'dummy', 'utf8');

  const mgr = createProfileManager({ easyMcpHome: tmpHome });
  const cliSandbox = {
    ...mgr.getProfile('cli-sandbox'),
    cliTools: [
      {
        identifier: 'auto-stdin',
        executablePath: process.execPath,
        mode: 'auto',
        defaultArgs: [slowStdinScript],
        probeMs: 300,
        enabled: true
      },
      {
        identifier: 'auto-stream',
        executablePath: process.execPath,
        mode: 'auto',
        defaultArgs: [slowStreamScript],
        probeMs: 300,
        enabled: true
      },
      {
        identifier: 'hang-repl',
        executablePath: process.execPath,
        mode: 'repl',
        defaultArgs: [hangReplScript],
        promptPattern: '^mock>\\s*$',
        idleTimeoutMs: 250,
        noOutputSettleMs: 15000,
        timeoutMs: 15000,
        exitCommand: 'exit',
        enabled: true
      },
      {
        identifier: 'in-proj-tool',
        executablePath: insideProjExe,
        mode: 'oneshot',
        defaultArgs: [],
        enabled: true
      }
    ]
  };
  mgr.saveProfile(cliSandbox);
  mgr.activateProfile('cli-sandbox');

  const guard = createPathGuard({
    getProjectRoot: () => projDir,
    isSkipJail: () => false,
    isDisableShell: () => true,
    isProtectSecrets: () => true
  });
  const snaps = createSnapshotStore({ pathGuard: guard, getProjectRoot: () => projDir });
  let callCounter = 1;
  const registry = createToolRegistry({
    pathGuard: guard,
    snapshots: snaps,
    getProjectRoot: () => projDir,
    setProjectAsync: async () => projDir,
    isReadOnly: () => false,
    isDisableShell: () => true,
    isSkipJail: () => false,
    isProtectSecrets: () => true,
    getDisabledTools: () => new Set(),
    getActiveProfile: () => mgr.getActiveProfile(),
    loadPresets: () => ({}),
    nextCallId: () => callCounter++,
    onCallStarted: () => {},
    onCallCompleted: () => {}
  });
  t.after(() => {
    registry.cliRunner.stopAllReplSessions('test-cleanup');
    registry.stopAllJobs();
  });

  // B2: available_paths inside batch preserves executable_path inside projectRoot
  const batchAvail = await registry.callToolDetailed('batch', {
    calls: [{ tool: 'available_paths', arguments: {} }]
  });
  assert.equal(batchAvail.isError, false);
  assert.ok(batchAvail.text.includes(insideProjExe), `Expected full path ${insideProjExe} inside batch available_paths output:\n${batchAvail.text}`);
  assert.ok(batchAvail.text.includes(`Active folder: ${projDir}`), `Expected Active folder: ${projDir} in batch output`);

  // B1: auto mode + input + detach_after_ms returns detached metadata cleanly with isError: false
  const autoDetach = await registry.callToolDetailed('execute', {
    identifier: 'auto-stdin',
    input: 'hello-auto',
    detach_after_ms: 150
  });
  assert.equal(autoDetach.isError, false, `Expected isError: false, got: ${autoDetach.text}`);
  assert.equal(autoDetach.meta.detached, true);
  assert.ok(autoDetach.meta.jobId, 'Expected detached jobId in meta');
  assert.ok(autoDetach.meta.pid > 0, 'Expected detached pid in meta');
  await registry.callToolDetailed('background_job', { action: 'stop', id: autoDetach.meta.jobId });

  // B6: runAutoFresh duplicate-launch guard rejects identical concurrent auto calls within 2000ms
  const acDup = new AbortController();
  const firstAutoP = registry.callToolDetailed('execute', {
    identifier: 'auto-stream',
    args: ['--dup-arg'],
    detach_after_ms: 10000
  }, '', 'TEST', '', null, { signal: acDup.signal });
  await new Promise(r => setTimeout(r, 80));
  await assert.rejects(
    () => registry.callToolDetailed('execute', {
      identifier: 'auto-stream',
      args: ['--dup-arg'],
      detach_after_ms: 10000
    }),
    /Duplicate launch/
  );
  acDup.abort();
  const firstAutoRes = await firstAutoP;
  if (firstAutoRes.meta?.jobId) {
    await registry.callToolDetailed('background_job', { action: 'stop', id: firstAutoRes.meta.jobId });
  }

  // B4: runAutoFresh abort after decidedOneshot promotes child to background job instead of killing
  const acPromote = new AbortController();
  const promoteP = registry.callToolDetailed('execute', {
    identifier: 'auto-stream',
    args: ['--abort-promote'],
    detach_after_ms: 10000
  }, '', 'TEST', '', null, { signal: acPromote.signal });
  setTimeout(() => acPromote.abort(), 550); // probeMs is 300ms -> decidedOneshot is true by 550ms
  const promoteRes = await promoteP;
  assert.equal(promoteRes.isError, false, `Expected promoted background job on abort, got: ${promoteRes.text}`);
  assert.equal(promoteRes.meta.detached, true);
  assert.ok(promoteRes.meta.jobId, 'Expected promoted jobId in meta');
  await registry.callToolDetailed('background_job', { action: 'stop', id: promoteRes.meta.jobId });

  // B3: closeReplSession while a turn is in-flight settles activeTurn promptly without waiting for timeoutMs
  const startHang = await registry.callToolDetailed('execute', { identifier: 'hang-repl' });
  assert.equal(startHang.isError, false);
  const t0 = Date.now();
  const turnP = registry.callToolDetailed('execute', {
    identifier: 'hang-repl',
    command: 'hang',
    timeout_ms: 15000
  });
  await new Promise(r => setTimeout(r, 150));
  await registry.cliRunner.closeReplSession('cli-sandbox::hang-repl', { reason: 'forced-close-test', graceful: false });
  const turnRes = await turnP;
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 4000, `Expected in-flight turn to settle promptly on closeReplSession, took ${elapsed}ms`);
  assert.equal(turnRes.isError, true);
  assert.match(turnRes.text, /forced-close-test/);
});
