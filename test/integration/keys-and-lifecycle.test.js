'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { startTestServer } = require('../helpers/server');
const { createTempDir } = require('../helpers/workspace');
const { assertNoSecretLeak } = require('../helpers/assertions');

describe('master key rotation API and control-plane lifecycle endpoints (in-process)', () => {
  it('rotates active master token via /api/keys/rotate with redaction and global OAuth revocation while Default Workspace rotates its own isolated token', async (t) => {
    const dirSecondary = createTempDir(t, 'emcp-keys-ws2-');
    const app = await startTestServer(t, {
      tokenExplicit: false,
      enableShell: true
    });

    const dash0 = (await app.admin('/api/dashboard')).data;
    const initialKeyId = dash0.activeKeyId;
    assert.ok(initialKeyId);
    const initialToken = dash0.masterToken;
    assert.ok(initialToken && initialToken.length >= 24);
    assert.equal(dash0.savedKeys, undefined, '/api/dashboard must not expose plaintext savedKeys');
    assert.equal(dash0.recentProjects, undefined, '/api/dashboard must not expose legacy recentProjects');

    // Custom master-key management endpoints have been removed
    assert.equal((await app.admin('/api/keys/add', { method: 'POST', body: { name: 'Custom', token: 'custom_secondary_key_abcdef123456' } })).status, 404);
    assert.equal((await app.admin('/api/keys/select', { method: 'POST', body: { id: initialKeyId } })).status, 404);
    assert.equal((await app.admin('/api/keys/delete', { method: 'POST', body: { id: initialKeyId } })).status, 404);

    // Active master token works and is redacted from command output
    assert.equal((await app.mcp('ping', {}, { bearer: initialToken })).status, 200);
    const echoRes = await app.callTool(
      'execute_command',
      { command: `"${process.execPath}" -e "console.log('${initialToken}')"` },
      { bearer: initialToken }
    );
    assert.equal(echoRes.status, 200);
    assertNoSecretLeak(echoRes.data.result, [initialToken]);
    assert.match(echoRes.data.result, /<redacted>/);

    // Seed an active MCP session, default OAuth client/token, and secondary workspace OAuth client/token
    const initDef = await app.mcp('initialize', { protocolVersion: '2025-03-26' }, { bearer: initialToken });
    const defSid = initDef.headers.get('mcp-session-id');
    assert.ok(defSid);

    const oauthDef = await app.obtainOAuthToken({ workspaceId: 'default', scope: 'mcp' });
    const ws2 = (await app.admin('/api/workspaces/create', { method: 'POST', body: { name: 'WS2', path: dirSecondary } })).data.workspace;
    const oauthWs2 = await app.obtainOAuthToken({ workspaceId: ws2.id, scope: 'mcp' });

    // Default Workspace has its own rotatable workspaceToken independent from Master Token
    assert.ok(dash0.workspaceToken && dash0.workspaceToken.length >= 24);
    assert.notEqual(dash0.workspaceToken, initialToken);
    assert.equal((await app.rawHttp({
      method: 'POST',
      path: `/w/ws_default/mcp/${dash0.workspaceToken}`,
      headers: { 'Content-Type': 'application/json' },
      body: { jsonrpc: '2.0', id: 1, method: 'ping', params: {} }
    })).status, 200);

    // Rotate Default Workspace token -> invalidates old workspace token without affecting Master Token or WS2
    const rotDefWs = await app.admin('/api/workspaces/rotate-token', { method: 'POST', body: { workspaceId: 'default' } });
    assert.equal(rotDefWs.status, 200);
    assert.notEqual(rotDefWs.data.token, dash0.workspaceToken);
    assert.equal((await app.rawHttp({
      method: 'POST',
      path: `/w/ws_default/mcp/${dash0.workspaceToken}`,
      headers: { 'Content-Type': 'application/json' },
      body: { jsonrpc: '2.0', id: 2, method: 'ping', params: {} }
    })).status, 401);
    assert.equal((await app.rawHttp({
      method: 'POST',
      path: `/w/ws_default/mcp/${rotDefWs.data.token}`,
      headers: { 'Content-Type': 'application/json' },
      body: { jsonrpc: '2.0', id: 3, method: 'ping', params: {} }
    })).status, 200);

    // Rotate master token -> invalidates old master token, closes sessions & revokes OAuth across ALL workspaces
    const rot = await app.admin('/api/keys/rotate', { method: 'POST', body: { revokeOAuthAndSessions: true, saveToActiveKey: true } });
    assert.equal(rot.status, 200);
    assert.ok(rot.data.closedSessions >= 0);
    assert.equal(rot.data.revokedClients, 2);
    assert.ok(rot.data.revokedTokens >= 2);

    const diskAfterRot = JSON.parse(fs.readFileSync(path.join(app.homeDir, 'keys.json'), 'utf8'));
    const rotatedToken = diskAfterRot.keys.find(k => k.id === initialKeyId).token;
    assert.notEqual(rotatedToken, initialToken);
    assert.equal((await app.mcp('ping', {}, { bearer: initialToken })).status, 401);
    assert.equal((await app.mcp('ping', {}, { bearer: oauthDef.token.access_token })).status, 401);
    assert.equal((await app.mcp('ping', {}, { workspaceId: ws2.id, bearer: oauthWs2.token.access_token })).status, 401);
    assert.equal((await app.mcp('ping', {}, { bearer: rotatedToken })).status, 200);

    // Global Quick Restart (scope: 'all') clears sessions across all workspaces
    await app.mcp('initialize', { protocolVersion: '2025-03-26' }, { workspaceId: ws2.id, bearer: ws2.workspaceToken });
    const qRes = await app.admin('/api/restart', { method: 'POST', body: { mode: 'soft', scope: 'all' } });
    assert.equal(qRes.status, 200);
    assert.equal(qRes.data.scope, 'all');
    const ws2AfterRestart = (await app.admin(`/api/dashboard?ws=${ws2.id}`)).data;
    assert.equal(ws2AfterRestart.activeSessions, 0);
  });

  it('supports /api/job-logs, /api/stop-job, /api/clear-*, /api/restart (soft), /api/set-tunnel, and rejects removed /api/remove-recent-project', async (t) => {
    const dirA = createTempDir(t, 'emcp-life-a-');
    const dirB = createTempDir(t, 'emcp-life-b-');
    const app = await startTestServer(t, { projectRoot: dirA, enableShell: true });

    // Start a background job, inspect via /api/job-logs (with master-token redaction), then stop via /api/stop-job
    const started = await app.callTool('background_job', {
      action: 'start',
      command: `"${process.execPath}" -e "console.log('JOB_LOG_MARKER_${app.masterToken}'); setTimeout(()=>{}, 5000)"`
    });
    const jobId = started.data.result.match(/Started (job#\d+)/)?.[1];
    assert.ok(jobId);

    assert.equal((await app.admin('/api/job-logs?id=job%23999')).status, 404);
    let jLog = null;
    const logDeadline = Date.now() + 5000;
    while (Date.now() < logDeadline) {
      jLog = await app.admin(`/api/job-logs?id=${encodeURIComponent(jobId)}`);
      if (jLog.status === 200 && /JOB_LOG_MARKER_/.test(jLog.data.log || '')) break;
      await new Promise(r => setTimeout(r, 80));
    }
    assert.equal(jLog.status, 200);
    assert.match(jLog.data.log, /JOB_LOG_MARKER_/);
    assertNoSecretLeak(jLog.data.log, [app.masterToken]);

    assert.equal((await app.admin('/api/stop-job', { method: 'POST', body: { id: 'job#999' } })).status, 404);
    assert.equal((await app.admin('/api/stop-job', { method: 'POST', body: { id: jobId } })).status, 200);

    // /api/clear-sessions, /api/clear-transport-errors, /api/clear-console
    const init = await app.mcp('initialize', { protocolVersion: '2025-03-26' });
    assert.ok(init.headers.get('mcp-session-id'));
    await fetch(`${app.baseUrl}/mcp`, { method: 'POST', headers: { Authorization: 'Bearer bad_token_for_err' } });

    const beforeClear = (await app.admin('/api/dashboard')).data;
    assert.ok(beforeClear.sessions.length >= 1);
    assert.ok(beforeClear.transportErrors.length >= 1);

    const clrSess = await app.admin('/api/clear-sessions', { method: 'POST', body: {} });
    assert.equal(clrSess.status, 200);
    assert.ok(clrSess.data.cleared >= 1);

    const clrErr = await app.admin('/api/clear-transport-errors', { method: 'POST', body: {} });
    assert.equal(clrErr.status, 200);
    assert.ok(clrErr.data.cleared >= 1);

    const clrCon = await app.admin('/api/clear-console', { method: 'POST', body: {} });
    assert.equal(clrCon.status, 200);

    const afterClear = (await app.admin('/api/dashboard')).data;
    assert.equal(afterClear.sessions.length, 0);
    assert.equal(afterClear.transportErrors.length, 0);

    // /api/restart validation & soft mode
    assert.equal((await app.admin('/api/restart', { method: 'POST', body: { mode: 'invalid' } })).status, 400);
    await app.mcp('initialize', { protocolVersion: '2025-03-26' });
    await fetch(`${app.baseUrl}/mcp`, { method: 'POST', headers: { Authorization: 'Bearer bad_token_2' } });
    const soft = await app.admin('/api/restart', { method: 'POST', body: { mode: 'soft' } });
    assert.equal(soft.status, 200);
    assert.equal(soft.data.mode, 'soft');
    assert.equal(soft.data.reload, true);
    const afterSoft = (await app.admin('/api/dashboard')).data;
    assert.equal(afterSoft.sessions.length, 0);
    assert.equal(afterSoft.transportErrors.length, 0);

    // Legacy /api/remove-recent-project endpoint has been removed
    assert.equal((await app.admin('/api/set-project', { method: 'POST', body: { path: dirB } })).status, 200);
    assert.equal((await app.admin('/api/remove-recent-project', { method: 'POST', body: { path: dirA } })).status, 404);

    // /api/set-tunnel: rejects unknown mode and switches cleanly to 'none'
    const badTun = await app.admin('/api/set-tunnel', { method: 'POST', body: { mode: 'wireguard' } });
    assert.equal(badTun.status, 200);
    assert.equal(badTun.data.success, false);
    assert.match(badTun.data.error, /Unknown tunnel mode/);

    const noneTun = await app.admin('/api/set-tunnel', { method: 'POST', body: { mode: 'none' } });
    assert.equal(noneTun.status, 200);
    assert.equal(noneTun.data.success, true);
    assert.equal(noneTun.data.workspaceTunnelMode, 'none');
    assert.equal(noneTun.data.publicUrl, null);
  });

  it('supports /api/shutdown and auto-shuts down on dashboard SSE close in headless mode only', async (t) => {
    // 1. Non-headless server stays alive when dashboard SSE closes
    const normalApp = await startTestServer(t, { headless: false, headlessGraceMs: 80 });
    const dashNormal = (await normalApp.admin('/api/dashboard')).data;
    assert.equal(dashNormal.headless, false);

    const ac1 = new AbortController();
    const sse1 = await fetch(`${normalApp.baseUrl}/api/events`, {
      headers: { 'X-Easy-Mcp-Admin': normalApp.adminSecret },
      signal: ac1.signal
    });
    assert.equal(sse1.status, 200);
    ac1.abort();
    await new Promise(r => setTimeout(r, 200));
    assert.equal((await normalApp.admin('/api/dashboard')).status, 200, 'Non-headless server must stay up after dashboard closes');

    // 2. Headless server shuts down automatically after last dashboard SSE disconnects
    const headlessApp = await startTestServer(t, { headless: true, headlessGraceMs: 120 });
    const dashHeadless = (await headlessApp.admin('/api/dashboard')).data;
    assert.equal(dashHeadless.headless, true);

    const ac2 = new AbortController();
    const sse2 = await fetch(`${headlessApp.baseUrl}/api/events`, {
      headers: { 'X-Easy-Mcp-Admin': headlessApp.adminSecret },
      signal: ac2.signal
    });
    assert.equal(sse2.status, 200);
    ac2.abort();

    // Wait for grace period + shutdown delay (120ms + 150ms)
    const closedDeadline = Date.now() + 3000;
    let isListening = true;
    while (Date.now() < closedDeadline) {
      if (!headlessApp.srv.server.listening) {
        isListening = false;
        break;
      }
      await new Promise(r => setTimeout(r, 40));
    }
    assert.equal(isListening, false, 'Headless server must shut down automatically when last dashboard SSE closes');

    // 3. Explicit POST /api/shutdown closes the server cleanly
    const shutApp = await startTestServer(t, { headless: false });
    const shutRes = await shutApp.admin('/api/shutdown', { method: 'POST', body: {} });
    assert.equal(shutRes.status, 200);
    assert.equal(shutRes.data.success, true);
    assert.equal(shutRes.data.shuttingDown, true);

    const shutDeadline = Date.now() + 3000;
    let stillListening = true;
    while (Date.now() < shutDeadline) {
      if (!shutApp.srv.server.listening) {
        stillListening = false;
        break;
      }
      await new Promise(r => setTimeout(r, 40));
    }
    assert.equal(stillListening, false, 'Server must close after POST /api/shutdown');
  });

  it('enforces standby security guards, fail-closed respawn flags, and auto-exit timers', async (t) => {
    const http = require('node:http');
    const { buildSafeRespawnSpec, createStandbyServer } = require('../../server/lifecycle/standby');

    // 1. buildSafeRespawnSpec is strictly fail-closed
    const spec = buildSafeRespawnSpec({
      port: 9511,
      projectRoot: '/tmp/proj',
      readOnly: true,
      noTunnel: true,
      enableShell: true,
      skipJail: true,
      allowSecrets: true
    });
    assert.equal(spec.args.includes('--read-only'), true);
    assert.equal(spec.args.includes('--no-tunnel'), true);
    assert.equal(spec.args.includes('--headless'), true);
    assert.equal(spec.args.includes('--no-open'), true);
    assert.equal(spec.args.includes('--enable-shell'), false);
    assert.equal(spec.args.includes('--dangerously-skip-jail'), false);
    assert.equal(spec.args.includes('--allow-secrets'), false);

    // 2. Security headers, tunnel rejection, auth, and POST /api/start
    let respawnCalledWith = null;
    const standby = createStandbyServer({
      port: 0,
      adminSecret: 'a'.repeat(64),
      version: '3.0.0-test',
      easyMcpHome: createTempDir(t, 'emcp-standby-home-'),
      projectRoot: createTempDir(t, 'emcp-standby-work-'),
      readOnly: true,
      noTunnel: true,
      initialConnectTimeoutMs: 5000,
      disconnectGraceMs: 5000,
      spawnRespawn: (cfg) => { respawnCalledWith = cfg; }
    });
    const { port, baseUrl } = await standby.start();
    t.after(() => standby.close());

    // Clickjacking headers & no CORS on GET /
    const pageRes = await fetch(`${baseUrl}/`);
    assert.equal(pageRes.status, 200);
    assert.equal(pageRes.headers.get('x-frame-options'), 'DENY');
    assert.match(pageRes.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
    assert.equal(pageRes.headers.get('access-control-allow-origin'), null);
    const pageHtml = await pageRes.text();
    assert.match(pageHtml, /name="easy-mcp-standby" content="1"/);

    // Rejects tunnel headers & non-loopback Host with 403
    const tunRes = await fetch(`${baseUrl}/api/dashboard`, {
      headers: { 'X-Easy-Mcp-Admin': 'a'.repeat(64), 'X-Forwarded-For': '203.0.113.10' }
    });
    assert.equal(tunRes.status, 403);

    const badHostStatus = await new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port, path: '/', headers: { Host: 'evil.example.com' } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(badHostStatus, 403);

    // Rejects missing/wrong admin secret with 401
    assert.equal((await fetch(`${baseUrl}/api/start`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/start`, { method: 'POST', headers: { 'X-Easy-Mcp-Admin': 'b'.repeat(64) } })).status, 401);

    // Valid POST /api/start closes standby and calls spawnRespawn ignoring body flags
    const startRes = await fetch(`${baseUrl}/api/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': 'a'.repeat(64) },
      body: JSON.stringify({ enableShell: true, skipJail: true, projectRoot: 'C:\\Windows' })
    });
    assert.equal(startRes.status, 200);
    const waitStart = Date.now() + 2000;
    while (!respawnCalledWith && Date.now() < waitStart) {
      await new Promise(r => setTimeout(r, 30));
    }
    assert.ok(respawnCalledWith, 'POST /api/start must invoke spawnRespawn');
    assert.equal(respawnCalledWith.readOnly, true);
    assert.equal(respawnCalledWith.noTunnel, true);
    assert.notEqual(respawnCalledWith.projectRoot, 'C:\\Windows');
    assert.equal(standby.server.listening, false);

    // 3. Auto-closes when no SSE client connects within initialConnectTimeoutMs
    const idleStandby = createStandbyServer({
      port: 0,
      adminSecret: 'c'.repeat(64),
      easyMcpHome: createTempDir(t, 'emcp-standby-idle-'),
      initialConnectTimeoutMs: 120,
      disconnectGraceMs: 5000
    });
    await idleStandby.start();
    t.after(() => idleStandby.close());
    const idleDeadline = Date.now() + 2000;
    while (idleStandby.server.listening && Date.now() < idleDeadline) {
      await new Promise(r => setTimeout(r, 30));
    }
    assert.equal(idleStandby.server.listening, false, 'Standby must auto-exit when no dashboard connects');

    // 4. Auto-closes when last SSE client disconnects for disconnectGraceMs
    const graceStandby = createStandbyServer({
      port: 0,
      adminSecret: 'd'.repeat(64),
      easyMcpHome: createTempDir(t, 'emcp-standby-grace-'),
      initialConnectTimeoutMs: 5000,
      disconnectGraceMs: 120
    });
    const graceInfo = await graceStandby.start();
    t.after(() => graceStandby.close());
    const ac = new AbortController();
    const sse = await fetch(`${graceInfo.baseUrl}/api/events`, {
      headers: { 'X-Easy-Mcp-Admin': 'd'.repeat(64) },
      signal: ac.signal
    });
    assert.equal(sse.status, 200);
    ac.abort();
    const graceDeadline = Date.now() + 2000;
    while (graceStandby.server.listening && Date.now() < graceDeadline) {
      await new Promise(r => setTimeout(r, 30));
    }
    assert.equal(graceStandby.server.listening, false, 'Standby must auto-exit after last SSE client disconnects');
  });
});
