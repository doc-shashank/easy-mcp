'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const {
  isSensitiveRelPath,
  createPathGuard,
  createRateLimiter,
  buildSafeChildEnv,
  parsePresetCommand,
  validatePresetEntry
} = require('../server/security');
const { createSnapshotStore } = require('../server/snapshots');
const { createToolRegistry } = require('../server/tools');
const { friendlyCloudflareMessage, isCloudflareQuicUdpError } = require('../server/tunnel');

function makeTempProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-sec-'));
}

function makeHarness(rootDir, { protectSecrets = true, disableShell = true, readOnly = false, skipJail = false } = {}) {
  let root = rootDir;
  let seq = 0;
  const state = { protectSecrets, disableShell, readOnly, skipJail };
  const pathGuard = createPathGuard({
    getProjectRoot: () => root,
    isSkipJail: () => state.skipJail,
    isDisableShell: () => state.disableShell,
    isProtectSecrets: () => state.protectSecrets
  });
  const snapshots = createSnapshotStore({
    pathGuard,
    getProjectRoot: () => root,
    pushServerLog: () => {}
  });
  const registry = createToolRegistry({
    pathGuard,
    snapshots,
    getProjectRoot: () => root,
    setProjectAsync: async (p) => { root = path.resolve(p); return root; },
    isReadOnly: () => state.readOnly,
    isDisableShell: () => state.disableShell,
    isSkipJail: () => state.skipJail,
    isProtectSecrets: () => state.protectSecrets,
    getDisabledTools: () => new Set(),
    loadPresets: () => ({}),
    nextCallId: () => ++seq,
    onCallStarted: () => {},
    onCallCompleted: () => {}
  });
  return { state, pathGuard, snapshots, registry };
}

test('isSensitiveRelPath blocks secrets and permits safe templates/public keys', () => {
  const blocked = [
    '.env',
    '.env.local',
    '.env.production',
    'config/.env.staging',
    '.npmrc',
    'id_rsa',
    'keys/id_ed25519',
    'certs/tls.key',
    'certs/cert.pem',
    '.ssh/config',
    '.ssh/authorized_keys',
    '.aws/credentials',
    'sub/.env.:secretStream',
    'sub/.env.  ',
    '.ENV.'
  ];
  for (const p of blocked) {
    assert.equal(isSensitiveRelPath(p), true, `Expected sensitive: ${p}`);
  }

  const allowed = [
    '.env.example',
    '.env.sample',
    '.env.template',
    '.env.dist',
    '.env.defaults',
    '.env.schema',
    'keys/id_rsa.pub',
    'deploy.pub',
    'src/index.js'
  ];
  for (const p of allowed) {
    assert.equal(isSensitiveRelPath(p), false, `Expected safe: ${p}`);
  }
});

test('isSensitivePath detects symlink / junction aliasing to secret directory', (t) => {
  const dir = makeTempProject();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(dir, '.ssh'));
  fs.writeFileSync(path.join(dir, '.ssh', 'id_rsa'), 'PRIVATE');
  const linkPath = path.join(dir, 'public_alias');
  try {
    fs.symlinkSync(path.join(dir, '.ssh'), linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    if (err && err.code === 'EPERM') return;
    throw err;
  }
  const { pathGuard } = makeHarness(dir);
  const aliased = pathGuard.resolveInProject('public_alias/id_rsa');
  assert.equal(pathGuard.isSensitivePath(aliased), true);
  assert.throws(() => pathGuard.assertNotSensitive(aliased), /Secret Guard/);
});

test('file mutation tools enforce Secret Guard and respect PROTECT_SECRETS=false', async (t) => {
  const dir = makeTempProject();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(dir, '.env'), 'SECRET=super_secret\n');
  fs.writeFileSync(path.join(dir, 'safe.txt'), 'hello\n');
  fs.mkdirSync(path.join(dir, '.aws'));
  fs.writeFileSync(path.join(dir, '.aws', 'credentials'), '[default]\naws_secret_access_key=abc\n');

  const { state, registry, snapshots } = makeHarness(dir);

  // move_file bypass attempts
  await assert.rejects(
    registry.callTool('move_file', { from: '.env', to: 'env_tmp.txt' }),
    /Secret Guard/
  );
  assert.equal(fs.existsSync(path.join(dir, '.env')), true);
  assert.equal(fs.existsSync(path.join(dir, 'env_tmp.txt')), false);

  await assert.rejects(
    registry.callTool('move_file', { from: 'safe.txt', to: '.env' }),
    /Secret Guard/
  );
  assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), 'SECRET=super_secret\n');
  assert.equal(fs.readFileSync(path.join(dir, 'safe.txt'), 'utf8'), 'hello\n');

  // Directory-move smuggling (.aws -> aws_bak)
  await assert.rejects(
    registry.callTool('move_file', { from: '.aws', to: 'aws_bak' }),
    /Secret Guard/
  );
  assert.equal(fs.existsSync(path.join(dir, '.aws', 'credentials')), true);
  assert.equal(fs.existsSync(path.join(dir, 'aws_bak')), false);

  // write_file blocked without mutating or snapshotting secret content
  await assert.rejects(
    registry.callTool('write_file', { path: '.env', content: 'OVERWRITTEN=1\n' }),
    /Secret Guard/
  );
  assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), 'SECRET=super_secret\n');
  assert.equal(snapshots.getSnapshotMeta(4).canRevert, false);

  // write_files atomic pre-validation prevents partial creation
  await assert.rejects(
    registry.callTool('write_files', {
      files: [
        { path: 'ok.txt', content: 'should not be written' },
        { path: '.env', content: 'HACKED=1' }
      ]
    }),
    /Secret Guard/
  );
  assert.equal(fs.existsSync(path.join(dir, 'ok.txt')), false);

  // delete_file blocked
  await assert.rejects(
    registry.callTool('delete_file', { path: '.env' }),
    /Secret Guard/
  );
  assert.equal(fs.existsSync(path.join(dir, '.env')), true);

  // create_directory on .ssh blocked
  await assert.rejects(
    registry.callTool('create_directory', { path: '.ssh/keys' }),
    /Secret Guard/
  );
  assert.equal(fs.existsSync(path.join(dir, '.ssh')), false);

  // Disabling Protect Secrets allows the same mutations
  state.protectSecrets = false;
  await registry.callTool('write_file', { path: '.env', content: 'UPDATED=1\n' });
  assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), 'UPDATED=1\n');
  await registry.callTool('move_file', { from: '.env', to: 'env_tmp.txt' });
  assert.equal(fs.existsSync(path.join(dir, 'env_tmp.txt')), true);
  await registry.callTool('delete_file', { path: 'env_tmp.txt' });
  assert.equal(fs.existsSync(path.join(dir, 'env_tmp.txt')), false);
});

test('createRateLimiter enforces per-key, global anti-spoofing, Retry-After, expiry, and maxKeys', async () => {
  const limiter = createRateLimiter({ windowMs: 80, maxPerKey: 2, maxGlobal: 4, maxKeys: 3 });

  assert.equal(limiter.consume('ip1').allowed, true);
  assert.equal(limiter.consume('ip1').allowed, true);
  const blockedKey = limiter.consume('ip1');
  assert.equal(blockedKey.allowed, false);
  assert.ok(blockedKey.retryAfterSec >= 1);

  // Different keys share global cap (prevents X-Forwarded-For spoofing)
  assert.equal(limiter.consume('ip2').allowed, true);
  assert.equal(limiter.consume('ip3').allowed, true);
  const blockedGlobal = limiter.consume('ip4');
  assert.equal(blockedGlobal.allowed, false);
  assert.ok(blockedGlobal.retryAfterSec >= 1);

  // Bounded bucket cardinality
  assert.ok(limiter._size() <= 3);

  // Window expiry restores quota
  await new Promise(r => setTimeout(r, 110));
  limiter.prune();
  assert.equal(limiter.consume('ip1').allowed, true);
  assert.ok(limiter._size() <= 3);
});

test('buildSafeChildEnv strips EASY_MCP_* vars and parsePresetCommand / validatePresetEntry enforce shell:false safety', () => {
  const scrubbed = buildSafeChildEnv({
    PATH: '/usr/bin',
    LOCALAPPDATA: 'C:\\Users\\Test\\AppData\\Local',
    EASY_MCP_TOKEN: 'secret_token',
    easy_mcp_home: '/tmp/home',
    EASY_MCP_PORT: '9494',
    CUSTOM_VAR: 'keep'
  });
  assert.equal(scrubbed.PATH, '/usr/bin');
  assert.equal(scrubbed.LOCALAPPDATA, 'C:\\Users\\Test\\AppData\\Local');
  assert.equal(scrubbed.CUSTOM_VAR, 'keep');
  assert.equal('EASY_MCP_TOKEN' in scrubbed, false);
  assert.equal('easy_mcp_home' in scrubbed, false);
  assert.equal('EASY_MCP_PORT' in scrubbed, false);

  assert.deepEqual(parsePresetCommand('npm test'), ['npm', 'test']);
  assert.deepEqual(parsePresetCommand('node -e "console.log(\\"hi\\")"'), ['node', '-e', 'console.log("hi")']);
  assert.deepEqual(parsePresetCommand("pytest -k 'unit test'"), ['pytest', '-k', 'unit test']);
  assert.deepEqual(parsePresetCommand('node C:\\proj\\run.js'), ['node', 'C:\\proj\\run.js']);

  for (const bad of ['', '   ', 'npm test && whoami', 'a; b', 'a | b', 'a > out.txt', 'echo `id`', 'echo $(id)', '"unclosed', 'line1\nline2']) {
    assert.throws(() => parsePresetCommand(bad), /Error|not allowed|empty|single line|Unclosed/i);
  }

  assert.deepEqual(validatePresetEntry('test:unit', ['node', '--test']), { name: 'test:unit', argv: ['node', '--test'] });
  assert.throws(() => validatePresetEntry('bad name!', ['node']), /Preset name/);
  assert.throws(() => validatePresetEntry('ok', []), /1 to 64/);
});

test('live server scrubs EASY_MCP_* from child processes, redacts tokens in outputs, and enforces presets API', async (t) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-sec-home-'));
  const workA = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-sec-worka-'));
  const workB = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-sec-workb-'));
  fs.writeFileSync(path.join(workA, 'package.json'), JSON.stringify({ name: 'proj-a', scripts: { test: 'node --version', lint: 'node --version' } }));
  fs.writeFileSync(path.join(workB, 'Cargo.toml'), '[package]\nname = "proj_b"\n');

  const port = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });

  const masterToken = 'super_secret_master_token_987654';
  const serverEntry = path.resolve(__dirname, '..', 'server', 'index.js');
  const child = spawn(process.execPath, [serverEntry, workA, '--port', String(port), '--no-tunnel'], {
    env: {
      ...process.env,
      EASY_MCP_HOME: homeDir,
      EASY_MCP_PORT: String(port),
      EASY_MCP_TOKEN: masterToken,
      EASY_MCP_TOKEN_EXPLICIT: '1',
      EASY_MCP_TUNNEL: 'none'
    },
    stdio: 'ignore'
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1500);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
        try { child.kill(); } catch { clearTimeout(timer); resolve(); }
      });
    }
    try { fs.rmSync(homeDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(workA, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(workB, { recursive: true, force: true }); } catch {}
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  let html = '';
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/`);
      if (r.ok) { html = await r.text(); break; }
    } catch {}
    await new Promise(r => setTimeout(r, 80));
  }
  const adminSecret = html.match(/<meta name="easy-mcp-admin" content="([^"]+)">/)?.[1];
  assert.ok(adminSecret);

  // Admin gating on new presets routes
  const unauthSave = await fetch(`${baseUrl}/api/presets/save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: 'project', name: 'x', command: 'node --version' })
  });
  assert.equal(unauthSave.status, 401);

  const tunBlocked = await fetch(`${baseUrl}/api/presets/suggestions`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret, 'cf-connecting-ip': '203.0.113.9' }
  });
  assert.equal(tunBlocked.status, 404);

  // Suggestions for workA (package.json)
  const suggRes = await fetch(`${baseUrl}/api/presets/suggestions`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret }
  });
  assert.equal(suggRes.status, 200);
  const suggJson = await suggRes.json();
  assert.ok(suggJson.suggestions.some(s => s.name === 'test' && s.argv[0] === 'npm'));

  // Save global + project presets (while Shell is OFF!)
  const saveGlobal = await fetch(`${baseUrl}/api/presets/save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': adminSecret },
    body: JSON.stringify({
      scope: 'global',
      name: 'envcheck',
      argv: [process.execPath, '-e', "console.log('GLOBAL:' + Object.keys(process.env).filter(k=>/^EASY_MCP_/i.test(k)).join(','))"]
    })
  });
  assert.equal(saveGlobal.status, 200);

  const saveProj = await fetch(`${baseUrl}/api/presets/save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': adminSecret },
    body: JSON.stringify({
      scope: 'project',
      name: 'envcheck',
      argv: [process.execPath, '-e', "console.log('PROJECT:' + Object.keys(process.env).filter(k=>/^EASY_MCP_/i.test(k)).join(','))"]
    })
  });
  assert.equal(saveProj.status, 200);

  // Also test token redaction in run_preset
  const saveRedact = await fetch(`${baseUrl}/api/presets/save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': adminSecret },
    body: JSON.stringify({
      scope: 'global',
      name: 'echo_secret',
      argv: [process.execPath, '-e', `console.log(${JSON.stringify(masterToken)})`]
    })
  });
  assert.equal(saveRedact.status, 200);

  const callTool = async (name, args) => {
    const r = await fetch(`${baseUrl}/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${masterToken}` },
      body: JSON.stringify({ name, arguments: args })
    });
    return { status: r.status, json: await r.json() };
  };

  // run_preset works while Shell is OFF, project overrides global, and EASY_MCP_* is absent
  const pRun = await callTool('run_preset', { name: 'envcheck' });
  assert.equal(pRun.status, 200);
  assert.match(pRun.json.result, /PROJECT:$/m);

  // run_preset redacts masterToken in MCP response
  const pRed = await callTool('run_preset', { name: 'echo_secret' });
  assert.equal(pRed.status, 200);
  assert.equal(pRed.json.result.includes(masterToken), false);
  assert.match(pRed.json.result, /<redacted>/);

  // /api/presets/test executes and returns clean output
  const testRes = await fetch(`${baseUrl}/api/presets/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': adminSecret },
    body: JSON.stringify({ scope: 'project', name: 'envcheck' })
  });
  assert.equal(testRes.status, 200);
  const testJson = await testRes.json();
  assert.equal(testJson.exitCode, 0);
  assert.match(testJson.output, /^PROJECT:$/);

  // Windows .cmd shim execution via run_preset (npm --version)
  if (process.platform === 'win32') {
    const saveNpm = await fetch(`${baseUrl}/api/presets/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': adminSecret },
      body: JSON.stringify({ scope: 'project', name: 'npmver', command: 'npm --version' })
    });
    assert.equal(saveNpm.status, 200);
    const npmRun = await callTool('run_preset', { name: 'npmver' });
    assert.equal(npmRun.status, 200);
    assert.match(npmRun.json.result, /Exit code: 0/);
  }

  // Switch project to workB -> global preset takes effect and project preset from workA is gone
  const sw = await fetch(`${baseUrl}/api/set-project`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': adminSecret },
    body: JSON.stringify({ path: workB })
  });
  assert.equal(sw.status, 200);
  const pRunB = await callTool('run_preset', { name: 'envcheck' });
  assert.equal(pRunB.status, 200);
  assert.match(pRunB.json.result, /GLOBAL:$/m);

  // Enable shell and verify execute_command & background_job scrub EASY_MCP_* and redact tokens
  await fetch(`${baseUrl}/api/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': adminSecret },
    body: JSON.stringify({ disableShell: false })
  });

  const cmdEnv = await callTool('execute_command', {
    command: `"${process.execPath}" -e "console.log('KEYS=' + Object.keys(process.env).filter(k=>/^EASY_MCP_/i.test(k)).join(',')); console.log('${masterToken}')"`
  });
  assert.equal(cmdEnv.status, 200);
  assert.match(cmdEnv.json.result, /Exit code: 0/);
  assert.match(cmdEnv.json.result, /KEYS=$/m);
  assert.equal(cmdEnv.json.result.includes(masterToken), false);
  assert.match(cmdEnv.json.result, /<redacted>/);

  const jobStart = await callTool('background_job', {
    action: 'start',
    command: `"${process.execPath}" -e "console.log('JOB_KEYS=' + Object.keys(process.env).filter(k=>/^EASY_MCP_/i.test(k)).join(',')); console.log('${masterToken}'); setTimeout(()=>{}, 800)"`
  });
  assert.equal(jobStart.status, 200);
  const jobId = jobStart.json.result.match(/Started (job#\d+)/)?.[1];
  assert.ok(jobId);
  await new Promise(r => setTimeout(r, 250));
  const jStat = await callTool('background_job', { action: 'status', id: jobId });
  assert.equal(jStat.status, 200);
  assert.match(jStat.json.result, /JOB_KEYS=$/m);
  assert.equal(jStat.json.result.includes(masterToken), false);
  assert.match(jStat.json.result, /<redacted>/);
  await callTool('background_job', { action: 'stop', id: jobId });

  // Delete preset
  const delProj = await fetch(`${baseUrl}/api/presets/delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': adminSecret },
    body: JSON.stringify({ scope: 'global', name: 'echo_secret' })
  });
  assert.equal(delProj.status, 200);
});

test('isCloudflareQuicUdpError and friendlyCloudflareMessage classify QUIC/UDP network failures', () => {
  assert.equal(isCloudflareQuicUdpError('ERR Serve tunnel error error="timeout: no recent network activity"'), true);
  assert.equal(isCloudflareQuicUdpError('ERR Failed to dial a quic connection error="failed to dial to edge with quic"'), true);
  assert.equal(isCloudflareQuicUdpError('failed to dial to edge with quic: datagram manager error: wsasendto: A socket operation was attempted to an unreachable network.'), true);
  assert.equal(isCloudflareQuicUdpError('Registered tunnel connection connIndex=0'), false);

  assert.match(friendlyCloudflareMessage('Failed to dial a quic connection'), /HTTP\/2 protocol/);
  assert.match(friendlyCloudflareMessage('wsasendto: unreachable network'), /HTTP\/2 protocol/);
  assert.match(friendlyCloudflareMessage('Serve tunnel error'), /HTTP\/2 protocol/);
  assert.match(friendlyCloudflareMessage('dial tcp 198.41.192.1:7844: i/o timeout'), /internet or firewall/);
});
