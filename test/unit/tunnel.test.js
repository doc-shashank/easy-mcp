'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const {
  isCloudflareQuicUdpError,
  friendlyCloudflareMessage,
  extractCloudflaredSha256,
  createTunnelManager
} = require('../../server/tunnel');
const { createTempDir } = require('../helpers/workspace');

function makeMockProc(pid = 4242) {
  const proc = new EventEmitter();
  proc.pid = pid;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killed = false;
  proc.kill = () => { proc.killed = true; };
  return proc;
}

function makeTunnelHarness(t, opts = {}) {
  const homeDir = createTempDir(t, 'emcp-tun-unit-');
  const pidFile = path.join(homeDir, 'server.pid');
  let config = { ...(opts.config || {}) };
  const logs = [];
  const stateChanges = [];
  let token = 'persistent_token_123456';
  let tokenSource = 'saved';
  let rotatedCount = 0;

  const mgr = createTunnelManager({
    easyMcpHome: homeDir,
    pidFile,
    port: 9494,
    loadConfig: () => config,
    saveConfig: (patch) => { config = { ...config, ...patch }; },
    getProjectRoot: () => homeDir,
    realpathOrAncestor: (p) => p,
    getToken: () => token,
    getTokenSource: () => tokenSource,
    getTokenExplicitOverride: () => false,
    restorePersistentToken: () => { token = 'persistent_token_123456'; tokenSource = 'saved'; },
    rotateMasterToken: ({ ephemeral }) => {
      rotatedCount++;
      token = `ephemeral_token_${rotatedCount}`;
      tokenSource = ephemeral ? 'ephemeral' : 'saved';
    },
    getCloudflareRotateToken: () => !!opts.rotateToken,
    isDefaultWorkspaceCloudflare: () => true,
    getIncludeTokenInLink: () => false,
    pushServerLog: (lvl, src, msg) => logs.push({ lvl, src, msg }),
    origConsoleWarn: () => {},
    origConsoleError: () => {},
    onStateChanged: (reason) => stateChanges.push(reason),
    spawnFn: opts.spawnFn,
    spawnSyncFn: opts.spawnSyncFn,
    execFileFn: opts.execFileFn || ((_f, _a, _o, cb) => cb(Object.assign(new Error('mock execFile not configured'), { code: 'ENOENT' }), '', '')),
    ensureCloudflaredFn: opts.ensureCloudflaredFn === undefined ? (async () => '/mock/cloudflared') : opts.ensureCloudflaredFn,
    env: opts.env || {}
  });

  t.after(() => mgr.stopTunnel());
  return { mgr, homeDir, pidFile, logs, stateChanges, getConfig: () => config, getToken: () => token, getRotatedCount: () => rotatedCount };
}

describe('tunnel error classification', () => {
  it('classifies QUIC/UDP failures and formats actionable messages', () => {
    assert.equal(isCloudflareQuicUdpError('ERR Serve tunnel error error="timeout: no recent network activity"'), true);
    assert.equal(isCloudflareQuicUdpError('ERR Failed to dial a quic connection error="failed to dial to edge with quic"'), true);
    assert.equal(isCloudflareQuicUdpError('failed to dial to edge with quic: wsasendto: unreachable network'), true);
    assert.equal(isCloudflareQuicUdpError('Registered tunnel connection connIndex=0'), false);

    assert.match(friendlyCloudflareMessage('Failed to dial a quic connection'), /HTTP\/2 protocol/);
    assert.match(friendlyCloudflareMessage('wsasendto: unreachable network'), /HTTP\/2 protocol/);
    assert.match(friendlyCloudflareMessage('Serve tunnel error'), /HTTP\/2 protocol/);
    assert.match(friendlyCloudflareMessage('dial tcp 198.41.192.1:7844: i/o timeout'), /internet or firewall/);
  });
});

describe('createTunnelManager lifecycle', () => {
  it('captures Cloudflare quick-tunnel URL from stderr, writes PID file, and falls back from QUIC to HTTP/2', async (t) => {
    const spawned = [];
    const spawnFn = (bin, args) => {
      const proc = makeMockProc(5000 + spawned.length);
      spawned.push({ bin, args, proc });
      return proc;
    };

    const { mgr, pidFile } = makeTunnelHarness(t, { spawnFn, env: { EASY_MCP_TUNNEL: 'cloudflare' } });
    await mgr.startTunnel('cloudflare');

    assert.equal(spawned.length, 1);
    assert.deepEqual(spawned[0].args, ['tunnel', '--url', 'http://127.0.0.1:9494']);
    assert.ok(fs.existsSync(pidFile));
    const pidRec = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
    assert.equal(pidRec.tunnelPid, 5000);

    // Emit two QUIC/UDP failures before URL acquisition -> triggers automatic HTTP/2 retry
    spawned[0].proc.stderr.emit('data', 'ERR Failed to dial a quic connection\n');
    spawned[0].proc.stderr.emit('data', 'ERR Serve tunnel error error="timeout"\n');
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));

    assert.equal(spawned[0].proc.killed, true);
    assert.equal(spawned.length, 2);
    assert.ok(spawned[1].args.includes('--protocol') && spawned[1].args.includes('http2'));

    // Second process emits the trycloudflare.com URL
    spawned[1].proc.stderr.emit('data', 'INF |  https://demo-unit-123.trycloudflare.com  |\n');
    assert.equal(mgr.getPublicUrl('cloudflare'), 'https://demo-unit-123.trycloudflare.com');
    assert.equal(mgr.getProviderState('cloudflare').active, true);

    mgr.stopTunnel();
    assert.equal(spawned[1].proc.killed, true);
    mgr.clearPidFile();
    assert.equal(fs.existsSync(pidFile), false);
  });

  it('starts Tailscale Funnel using execFileFn and persists lastFunnelHost', async (t) => {
    const calls = [];
    const execFileFn = (file, args, _opts, cb) => {
      calls.push({ file, args });
      if (args[0] === 'funnel' && args[1] === '--bg') return cb(null, '', '');
      if (args[0] === 'status' && args[1] === '--json') {
        return cb(null, JSON.stringify({ Self: { DNSName: 'mybox.tailnet.ts.net.' } }), '');
      }
      if (args[0] === 'funnel' && args.includes('off')) return cb(null, '', '');
      return cb(new Error('unexpected call'));
    };

    const { mgr, getConfig } = makeTunnelHarness(t, { execFileFn, env: { EASY_MCP_TUNNEL: 'funnel' } });
    await mgr.startTunnel('funnel');

    assert.equal(mgr.getPublicUrl('funnel'), 'https://mybox.tailnet.ts.net');
    assert.equal(getConfig().lastFunnelHost, 'mybox.tailnet.ts.net');

    await mgr.setTunnel('none');
    assert.equal(mgr.getProviderState('funnel').active, false);
    assert.ok(calls.some(c => c.file === 'tailscale' && c.args.includes('off')));
  });

  it('reports error state cleanly when Tailscale CLI is unavailable', async (t) => {
    const execFileFn = (_file, _args, _opts, cb) => cb(Object.assign(new Error('spawn tailscale ENOENT'), { code: 'ENOENT' }), '', '');
    const { mgr } = makeTunnelHarness(t, { execFileFn, env: { EASY_MCP_TUNNEL: 'none' } });

    await mgr.startTunnel('funnel');
    const st = mgr.getProviderState('funnel');
    assert.equal(st.active, false);
    assert.equal(st.url, '');
    assert.equal(st.severity, 'error');
    assert.equal(st.errorCode, 'TAILSCALE_NOT_INSTALLED');
    assert.match(st.error, /Tailscale is not installed/i);
    assert.equal(st.error.includes('ENOENT'), false);
  });

  it('findSystemTailscale ignores binaries inside projectRoot and accepts safe PATH binaries', (t) => {
    const safeBinDir = createTempDir(t, 'emcp-ts-safepath-');
    const projDir = createTempDir(t, 'emcp-ts-proj-');
    const exeName = process.platform === 'win32' ? 'tailscale.exe' : 'tailscale';
    const safeBin = path.join(safeBinDir, exeName);
    const hijackBin = path.join(projDir, exeName);
    fs.writeFileSync(safeBin, 'stub');
    fs.writeFileSync(hijackBin, 'stub');

    const homeDir = createTempDir(t, 'emcp-ts-home-');
    const mgr = createTunnelManager({
      easyMcpHome: homeDir,
      pidFile: path.join(homeDir, 'server.pid'),
      port: 9494,
      loadConfig: () => ({}),
      saveConfig: () => {},
      getProjectRoot: () => projDir,
      realpathOrAncestor: (p) => p,
      getToken: () => 'persistent_token_123456',
      getTokenSource: () => 'saved',
      getTokenExplicitOverride: () => false,
      restorePersistentToken: () => {},
      rotateMasterToken: () => {},
      getCloudflareRotateToken: () => false,
      isDefaultWorkspaceCloudflare: () => true,
      getIncludeTokenInLink: () => false,
      pushServerLog: () => {},
      origConsoleWarn: () => {},
      origConsoleError: () => {},
      env: { EASY_MCP_TUNNEL: 'none', PATH: `${projDir}${path.delimiter}${safeBinDir}` }
    });
    t.after(() => mgr.stopTunnel());

    const found = mgr.findSystemTailscale();
    assert.equal(fs.realpathSync(found).toLowerCase(), fs.realpathSync(safeBin).toLowerCase());
  });

  it('extractCloudflaredSha256 parses GitHub release asset digests and release-body checksums', () => {
    const shaA = 'a'.repeat(64);
    const shaB = 'b'.repeat(64);
    const shaC = 'c'.repeat(64);

    assert.deepEqual(
      extractCloudflaredSha256({
        assets: [{ name: 'cloudflared-linux-amd64', browser_download_url: 'https://example.com/cf', digest: `sha256:${shaA.toUpperCase()}` }]
      }, 'cloudflared-linux-amd64'),
      { url: 'https://example.com/cf', sha256: shaA }
    );

    assert.deepEqual(
      extractCloudflaredSha256({
        assets: [{ name: 'cloudflared-windows-amd64.exe', browser_download_url: 'https://example.com/cf.exe' }],
        body: `Checksums:\ncloudflared-windows-amd64.exe: ${shaB}\n`
      }, 'cloudflared-windows-amd64.exe'),
      { url: 'https://example.com/cf.exe', sha256: shaB }
    );

    assert.deepEqual(
      extractCloudflaredSha256({
        body: `${shaC}  cloudflared-darwin-arm64.tgz\n`
      }, 'cloudflared-darwin-arm64.tgz'),
      { url: '', sha256: shaC }
    );

    assert.deepEqual(extractCloudflaredSha256({ body: 'no hashes here' }, 'cloudflared-linux-amd64'), { url: '', sha256: '' });
  });

  it('findSystemCloudflared ignores binaries inside projectRoot and accepts safe PATH binaries', (t) => {
    const safeBinDir = createTempDir(t, 'emcp-cf-safepath-');
    const projDir = createTempDir(t, 'emcp-cf-proj-');
    const exeName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
    const stubPayload = Buffer.alloc(120 * 1024, 0x41);

    const safeBin = path.join(safeBinDir, exeName);
    const hijackBin = path.join(projDir, exeName);
    fs.writeFileSync(safeBin, stubPayload);
    fs.writeFileSync(hijackBin, stubPayload);

    const probed = [];
    const homeDir = createTempDir(t, 'emcp-cf-home-');
    const mgr = createTunnelManager({
      easyMcpHome: homeDir,
      pidFile: path.join(homeDir, 'server.pid'),
      port: 9494,
      loadConfig: () => ({}),
      saveConfig: () => {},
      getProjectRoot: () => projDir,
      realpathOrAncestor: (p) => p,
      getToken: () => 'persistent_token_123456',
      getTokenSource: () => 'saved',
      getTokenExplicitOverride: () => false,
      restorePersistentToken: () => {},
      rotateMasterToken: () => {},
      getCloudflareRotateToken: () => false,
      isDefaultWorkspaceCloudflare: () => true,
      getIncludeTokenInLink: () => false,
      pushServerLog: () => {},
      origConsoleWarn: () => {},
      origConsoleError: () => {},
      spawnSyncFn: (bin) => {
        probed.push(bin);
        return { status: 0 };
      },
      env: { EASY_MCP_TUNNEL: 'none', PATH: `${projDir}${path.delimiter}${safeBinDir}` }
    });
    t.after(() => mgr.stopTunnel());

    const found = mgr.findSystemCloudflared();
    assert.equal(fs.realpathSync(found).toLowerCase(), fs.realpathSync(safeBin).toLowerCase());
    assert.equal(probed.some(p => p.toLowerCase().includes(path.basename(projDir).toLowerCase())), false);
  });

  it('rotates ephemeral master token on Cloudflare start, restores on stop, supports protocol switch & dual sync', async (t) => {
    const spawned = [];
    const spawnFn = (bin, args) => {
      const proc = makeMockProc(6000 + spawned.length);
      spawned.push({ bin, args, proc });
      return proc;
    };
    const execFileFn = (_file, args, _opts, cb) => {
      if (args[0] === 'funnel' && args[1] === '--bg') return cb(null, '', '');
      if (args[0] === 'status' && args[1] === '--json') {
        return cb(null, JSON.stringify({ Self: { DNSName: 'dual.tailnet.ts.net.' } }), '');
      }
      if (args[0] === 'funnel' && args.includes('off')) return cb(null, '', '');
      return cb(null, '', '');
    };

    const { mgr, getToken, getRotatedCount, getConfig } = makeTunnelHarness(t, {
      spawnFn,
      execFileFn,
      rotateToken: true,
      env: { EASY_MCP_TUNNEL: 'none' }
    });

    await mgr.startProvider('cloudflare');
    assert.equal(getRotatedCount(), 1);
    assert.match(getToken(), /^ephemeral_token_1$/);

    // Switching protocol to http2 persists config and reconnects active provider
    await mgr.setCloudflareProtocol('http2');
    assert.equal(getConfig().cloudflareProtocol, 'http2');
    assert.equal(spawned.length, 2);
    assert.ok(spawned[1].args.includes('http2'));

    // Dual sync enables both cloudflare and funnel simultaneously
    await mgr.syncProviders(['cloudflare', 'funnel']);
    assert.equal(mgr.getTunnelMode(), 'both');
    assert.equal(mgr.getPublicUrl('funnel'), 'https://dual.tailnet.ts.net');

    // Stopping Cloudflare restores persistent token
    await mgr.stopProvider('cloudflare');
    assert.equal(getToken(), 'persistent_token_123456');
  });
});
