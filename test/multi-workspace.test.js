'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');

const { createWorkspaceManager, DEFAULT_WORKSPACE_ID } = require('../server/workspaces');
const { hostAllowed } = require('../server/security');
const { computeDashboardTitle, sanitizeMountAlias } = require('../dashboard/app');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForServer(baseUrl) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
      if (r.ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error('Timed out waiting for Easy MCP server to start');
}

function pkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (t) {
    t.after(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    });
  }
  return dir;
}

async function adminJson(baseUrl, adminSecret, route, { method = 'GET', body } = {}) {
  const headers = { 'X-Easy-Mcp-Admin': adminSecret };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const data = await res.json();
  return { status: res.status, data };
}

async function rpcPost(url, bearer, method, params = {}, id = 1) {
  const headers = { 'Content-Type': 'application/json' };
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, headers: res.headers, data };
}

async function obtainWorkspaceOAuthToken(baseUrl, adminSecret, workspaceId, { clientName = 'Test Client', onBeforeApprove } = {}) {
  const wsPrefix = workspaceId === 'default' ? '' : `/w/${workspaceId}`;
  const expectedIssuer = workspaceId === 'default' ? baseUrl : `${baseUrl}/w/${workspaceId}`;

  const regRes = await fetch(`${baseUrl}${wsPrefix}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: ['https://client.example.com/callback'],
      token_endpoint_auth_method: 'none',
      scope: 'mcp'
    })
  });
  assert.equal(regRes.status, 201);
  const client = await regRes.json();

  const { verifier, challenge } = pkcePair();
  const authUrl = new URL(`${baseUrl}${wsPrefix}/oauth/authorize`);
  authUrl.searchParams.set('client_id', client.client_id);
  authUrl.searchParams.set('redirect_uri', 'https://client.example.com/callback');
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('state', `st-${workspaceId}`);
  authUrl.searchParams.set('scope', 'mcp');

  const authRes = await fetch(authUrl);
  assert.equal(authRes.status, 200);
  const authHtml = await authRes.text();
  if (workspaceId === 'default') {
    assert.match(authHtml, /Approve with Master Token instead/);
  } else {
    assert.match(authHtml, /Approve with Workspace Token instead/);
  }
  const reqMatch = authHtml.match(/name="req_id" value="([^"]+)"/);
  assert.ok(reqMatch, 'authorize HTML should include req_id');
  const reqId = reqMatch[1];

  if (typeof onBeforeApprove === 'function') {
    await onBeforeApprove(reqId);
  }

  const dec = await adminJson(baseUrl, adminSecret, '/api/oauth/decide', {
    method: 'POST',
    body: { reqId, decision: 'approve' }
  });
  assert.equal(dec.status, 200);
  assert.equal(dec.data.status, 'approved');

  const compRes = await fetch(`${baseUrl}${wsPrefix}/oauth/authorize/complete?req_id=${encodeURIComponent(reqId)}`, {
    redirect: 'manual'
  });
  assert.equal(compRes.status, 302);
  const loc = new URL(compRes.headers.get('location'));
  const code = loc.searchParams.get('code');
  assert.ok(code, 'authorization redirect must include code');
  assert.equal(loc.searchParams.get('state'), `st-${workspaceId}`);
  assert.equal(loc.searchParams.get('iss'), expectedIssuer, 'RFC 9207 iss must match workspace issuer');

  const tokForm = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: client.client_id,
    redirect_uri: 'https://client.example.com/callback',
    code,
    code_verifier: verifier
  });
  const tokRes = await fetch(`${baseUrl}${wsPrefix}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: tokForm.toString()
  });
  assert.equal(tokRes.status, 200);
  const token = await tokRes.json();
  assert.ok(token.access_token);
  return { client, token, reqId, issuer: expectedIssuer };
}

async function openLegacySseAndWaitForEndpoint(sseUrl, bearer) {
  const controller = new AbortController();
  const res = await fetch(sseUrl, {
    headers: {
      Authorization: `Bearer ${bearer}`,
      Accept: 'text/event-stream'
    },
    signal: controller.signal
  });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';

  async function readNextMatching(regex, label) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const m = buf.match(regex);
      if (m) {
        buf = buf.slice(m.index + m[0].length);
        return m;
      }
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
    }
    throw new Error(`Timed out waiting for SSE ${label}; buffered=${buf.slice(0, 300)}`);
  }

  const epMatch = await readNextMatching(/event:\s*endpoint\r?\ndata:\s*([^\r\n]+)/, 'endpoint');
  return {
    endpoint: epMatch[1].trim(),
    async waitForMessage() {
      const msgMatch = await readNextMatching(/event:\s*message\r?\ndata:\s*([^\r\n]+)/, 'message');
      return JSON.parse(msgMatch[1]);
    },
    close() {
      try { reader.cancel().catch(() => {}); } catch {}
      controller.abort();
    }
  };
}

test('workspaces.json persistence, safe startup resets, missing folder resilience, and default guards', (t) => {
  const homeDir = makeTempDir(t, 'emcp-ws-home-');
  const defaultDir = makeTempDir(t, 'emcp-ws-def-');
  const projBDir = makeTempDir(t, 'emcp-ws-b-');
  const extraSpecsDir = makeTempDir(t, 'emcp-ws-specs-');

  const mgr1 = createWorkspaceManager({
    easyMcpHome: homeDir,
    initialProjectRoot: defaultDir,
    initialReadOnly: false,
    initialDisableShell: true,
    initialSkipJail: false,
    initialProtectSecrets: true
  });
  t.after(() => mgr1.stopAll());

  const defWs = mgr1.getDefaultWorkspace();
  assert.equal(defWs.id, DEFAULT_WORKSPACE_ID);
  assert.equal(defWs.isDefault, true);

  // Reject deleting default or rotating default's workspace token
  assert.throws(() => mgr1.deleteWorkspace('default'), /default workspace/i);
  assert.throws(() => mgr1.rotateWorkspaceToken('default'), /default workspace/i);

  // Create non-default workspace with immutable ws_<6-hex> ID
  const wsB = mgr1.createWorkspace({
    name: 'Project Beta',
    primaryRoot: projBDir,
    extraRoots: [{ alias: 'specs', path: extraSpecsDir, readOnly: true }],
    profileId: 'default',
    readOnly: true,
    protectSecrets: false
  });
  assert.match(wsB.id, /^ws_[a-f0-9]{6}$/);
  assert.equal(wsB.isDefault, false);
  assert.equal(wsB.disableShell, true);
  assert.equal(wsB.skipJail, false);
  assert.ok(typeof wsB.instantToken === 'string' && wsB.instantToken.length >= 24);

  // Add a disabled tool and attempt to enable unsafe runtime flags
  wsB.updateSettings({
    disabledTools: ['delete_file', 'move_file'],
    disableShell: false,
    skipJail: true
  });
  assert.equal(wsB.disableShell, false);
  assert.equal(wsB.skipJail, true);

  // Verify persisted JSON contains safe fields and NEVER persists unsafe flags
  const persistedPath = path.join(homeDir, 'workspaces.json');
  assert.ok(fs.existsSync(persistedPath));
  const disk = JSON.parse(fs.readFileSync(persistedPath, 'utf8'));
  assert.equal(disk.version, 1);
  const diskDef = disk.workspaces.find(w => w.id === 'default');
  const diskB = disk.workspaces.find(w => w.id === wsB.id);
  assert.ok(diskDef, 'default workspace must be persisted');
  assert.ok(diskB, 'created workspace must be persisted');
  assert.equal(diskB.name, 'Project Beta');
  assert.equal(diskB.primaryRoot, path.resolve(projBDir));
  assert.deepEqual(diskB.extraRoots, [
    { alias: 'specs', path: path.resolve(extraSpecsDir), readOnly: true }
  ]);
  assert.equal(diskB.profileId, 'default');
  assert.equal(diskB.readOnly, true);
  assert.equal(diskB.protectSecrets, false);
  assert.deepEqual(diskB.disabledTools, ['delete_file', 'move_file']);
  assert.equal('revokeOnFolderSwitch' in diskB, false, 'revokeOnFolderSwitch must no longer be persisted');
  assert.equal(diskB.instantToken, wsB.instantToken);
  assert.equal('disableShell' in diskB, false, 'disableShell must never be persisted');
  assert.equal('skipJail' in diskB, false, 'skipJail must never be persisted');

  // Rename preserves immutable ID
  const originalId = wsB.id;
  mgr1.renameWorkspace(wsB.id, 'Beta Renamed');
  assert.equal(mgr1.getWorkspace(originalId).name, 'Beta Renamed');
  mgr1.stopAll();

  // Delete saved workspace primary and extraRoot folders on disk before reloading
  fs.rmSync(projBDir, { recursive: true, force: true });
  fs.rmSync(extraSpecsDir, { recursive: true, force: true });

  // Reloading must NOT crash, resets unsafe flags, and marks missing folders
  const mgr2 = createWorkspaceManager({
    easyMcpHome: homeDir,
    initialProjectRoot: defaultDir,
    initialReadOnly: false,
    initialDisableShell: true,
    initialSkipJail: false,
    initialProtectSecrets: true
  });
  t.after(() => mgr2.stopAll());

  assert.equal(mgr2.getDefaultWorkspace().id, 'default');
  const reloadedB = mgr2.getWorkspace(originalId);
  assert.ok(reloadedB, 'reloaded workspace must still exist');
  assert.equal(reloadedB.name, 'Beta Renamed');
  assert.equal(reloadedB.instantToken, wsB.instantToken);
  assert.equal(reloadedB.readOnly, true);
  assert.equal(reloadedB.protectSecrets, false);
  assert.deepEqual([...reloadedB.disabledTools].sort(), ['delete_file', 'move_file']);
  assert.equal(reloadedB.disableShell, true, 'non-default workspace must reset disableShell=true on startup');
  assert.equal(reloadedB.skipJail, false, 'non-default workspace must reset skipJail=false on startup');
  assert.equal(reloadedB.rootMissing, true, 'missing primary folder must set rootMissing=true');
  const extraStatus = reloadedB.getExtraRootsWithStatus();
  assert.equal(extraStatus.length, 1);
  assert.equal(extraStatus[0].alias, 'specs');
  assert.equal(extraStatus[0].missing, true, 'missing extraRoot folder must set missing=true');
});

test('live multi-workspace routing, cross-workspace auth isolation, OAuth 2.1 PKCE, folder switch survival & revocation', async (t) => {
  const tempDirs = [];
  const mkDir = (prefix) => {
    const d = makeTempDir(null, prefix);
    tempDirs.push(d);
    return d;
  };
  const homeDir = mkDir('emcp-mw-home-');
  const dirDefault = mkDir('emcp-mw-def-');
  const dirB = mkDir('emcp-mw-b-');
  const dirB2 = mkDir('emcp-mw-b2-');
  const dirC = mkDir('emcp-mw-c-');
  const dirExtra = mkDir('emcp-mw-extra-');

  fs.writeFileSync(path.join(dirDefault, 'default-only.txt'), 'from-default\n');
  fs.writeFileSync(path.join(dirB, 'beta-only.txt'), 'from-beta\n');
  fs.writeFileSync(path.join(dirB2, 'beta2-only.txt'), 'from-beta-v2\n');
  fs.writeFileSync(path.join(dirC, 'gamma-only.txt'), 'from-gamma\n');
  fs.writeFileSync(path.join(dirExtra, 'spec.md'), 'shared-spec-content\n');

  const port = await getFreePort();
  const masterToken = 'default_master_token_1234567890';
  const serverEntry = path.resolve(__dirname, '..', 'server', 'index.js');

  let stderrBuf = '';
  const child = spawn(process.execPath, [serverEntry, dirDefault, '--port', String(port), '--no-tunnel'], {
    env: {
      ...process.env,
      EASY_MCP_HOME: homeDir,
      EASY_MCP_PORT: String(port),
      EASY_MCP_TOKEN: masterToken,
      EASY_MCP_TOKEN_EXPLICIT: '1',
      EASY_MCP_TUNNEL: 'none'
    },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  child.stderr.on('data', chunk => { stderrBuf += chunk.toString(); });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      try { child.kill(); } catch {}
      await Promise.race([exited, new Promise(r => setTimeout(r, 3000))]);
    }
    for (const d of tempDirs) {
      try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    }
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  await waitForServer(baseUrl);

  // Extract ADMIN_SECRET from GET /dashboard
  const dashPage = await fetch(`${baseUrl}/dashboard`);
  assert.equal(dashPage.status, 200);
  const dashHtml = await dashPage.text();
  const adminMatch = dashHtml.match(/<meta name="easy-mcp-admin" content="([^"]+)">/);
  assert.ok(adminMatch, 'dashboard HTML must embed admin meta tag');
  const adminSecret = adminMatch[1];

  // --- Admin API Workspace Lifecycle ---
  const createB = await adminJson(baseUrl, adminSecret, '/api/workspaces/create', {
    method: 'POST',
    body: { name: 'Workspace B', path: dirB }
  });
  assert.equal(createB.status, 200, stderrBuf);
  assert.equal(createB.data.success, true);
  const wsBId = createB.data.workspace.id;
  let wsBToken = createB.data.workspace.workspaceToken;
  assert.match(wsBId, /^ws_[a-f0-9]{6}$/);
  assert.ok(wsBToken && wsBToken !== masterToken);

  const createC = await adminJson(baseUrl, adminSecret, '/api/workspaces/create', {
    method: 'POST',
    body: { name: 'Workspace C', path: dirC }
  });
  assert.equal(createC.status, 200);
  const wsCId = createC.data.workspace.id;
  const wsCToken = createC.data.workspace.workspaceToken;
  assert.match(wsCId, /^ws_[a-f0-9]{6}$/);
  assert.notEqual(wsCId, wsBId);

  // Rename preserves ID
  const renB = await adminJson(baseUrl, adminSecret, '/api/workspaces/rename', {
    method: 'POST',
    body: { workspaceId: wsBId, name: 'Beta App' }
  });
  assert.equal(renB.status, 200);
  assert.equal(renB.data.workspaceId, wsBId);
  assert.equal(renB.data.name, 'Beta App');

  // Extra roots add -> update -> remove -> re-add as readOnly:true
  const addRoot = await adminJson(baseUrl, adminSecret, '/api/workspaces/roots/add', {
    method: 'POST',
    body: { workspaceId: wsBId, alias: 'specs', path: dirExtra, readOnly: true }
  });
  assert.equal(addRoot.status, 200);
  assert.equal(addRoot.data.extraRoots.length, 1);
  assert.equal(addRoot.data.extraRoots[0].alias, 'specs');
  assert.equal(addRoot.data.extraRoots[0].readOnly, true);

  const updRoot = await adminJson(baseUrl, adminSecret, '/api/workspaces/roots/update', {
    method: 'POST',
    body: { workspaceId: wsBId, alias: 'specs', readOnly: false }
  });
  assert.equal(updRoot.status, 200);
  assert.equal(updRoot.data.extraRoots[0].readOnly, false);

  const remRoot = await adminJson(baseUrl, adminSecret, '/api/workspaces/roots/remove', {
    method: 'POST',
    body: { workspaceId: wsBId, alias: 'specs' }
  });
  assert.equal(remRoot.status, 200);
  assert.equal(remRoot.data.extraRoots.length, 0);

  const reAddRoot = await adminJson(baseUrl, adminSecret, '/api/workspaces/roots/add', {
    method: 'POST',
    body: { workspaceId: wsBId, alias: 'specs', path: dirExtra, readOnly: true }
  });
  assert.equal(reAddRoot.status, 200);
  assert.equal(reAddRoot.data.extraRoots.length, 1);
  assert.equal(reAddRoot.data.extraRoots[0].readOnly, true);

  // Independent settings: readOnly:true on Workspace B while default stays writable
  const setBReadOnly = await adminJson(baseUrl, adminSecret, '/api/settings', {
    method: 'POST',
    body: { workspaceId: wsBId, readOnly: true }
  });
  assert.equal(setBReadOnly.status, 200);

  const dashDefault = await adminJson(baseUrl, adminSecret, '/api/dashboard?ws=default');
  assert.equal(dashDefault.status, 200);
  assert.equal(dashDefault.data.workspaceId, 'default');
  assert.equal(dashDefault.data.readOnly, false);
  assert.equal(dashDefault.data.workspaces.length, 3);

  const dashB = await adminJson(baseUrl, adminSecret, `/api/dashboard?ws=${wsBId}`);
  assert.equal(dashB.status, 200);
  assert.equal(dashB.data.workspaceId, wsBId);
  assert.equal(dashB.data.workspaceName, 'Beta App');
  assert.equal(dashB.data.isDefaultWorkspace, false);
  assert.equal(dashB.data.readOnly, true);
  assert.equal(dashB.data.workspaceToken, wsBToken);
  assert.equal(dashB.data.localPort, port);
  assert.equal(dashB.data.extraRoots.length, 1);
  assert.equal(dashB.data.extraRoots[0].alias, 'specs');
  assert.ok(dashB.data.workspaces.some(w => w.id === wsBId && w.name === 'Beta App'));

  // Verify GET /w/<wsB>/mcp info endpoint reports Workspace B metadata
  const infoB = await fetch(`${baseUrl}/w/${wsBId}/mcp`, {
    headers: { Authorization: `Bearer ${wsBToken}`, Accept: 'application/json' }
  });
  assert.equal(infoB.status, 200);
  const infoBJson = await infoB.json();
  assert.equal(infoBJson.workspaceId, wsBId);
  assert.equal(infoBJson.workspaceName, 'Beta App');

  // --- MCP Streamable HTTP + URL-Token + Legacy SSE Routing ---
  // Default /mcp reads dirDefault and CANNOT see dirB
  const defRead = await rpcPost(`${baseUrl}/mcp`, masterToken, 'tools/call', {
    name: 'read_file',
    arguments: { path: 'default-only.txt' }
  });
  assert.equal(defRead.status, 200);
  assert.match(JSON.stringify(defRead.data.result), /from-default/);

  const defCannotSeeB = await rpcPost(`${baseUrl}/mcp`, masterToken, 'tools/call', {
    name: 'read_file',
    arguments: { path: 'beta-only.txt' }
  });
  assert.equal(defCannotSeeB.status, 200);
  assert.equal(defCannotSeeB.data.result.isError, true);

  // Default remains writable while B is readOnly
  const defWrite = await rpcPost(`${baseUrl}/mcp`, masterToken, 'tools/call', {
    name: 'write_file',
    arguments: { path: 'def-write.txt', content: 'ok' }
  });
  assert.equal(defWrite.status, 200);
  assert.ok(!defWrite.data.result.isError);
  assert.equal(fs.readFileSync(path.join(dirDefault, 'def-write.txt'), 'utf8'), 'ok');

  // Workspace B initialize exposes dirB and @specs in instructions
  const initB = await rpcPost(`${baseUrl}/w/${wsBId}/mcp`, wsBToken, 'initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'mw-test', version: '1.0' }
  });
  assert.equal(initB.status, 200);
  assert.ok(initB.data.result.instructions.includes(path.resolve(dirB)));
  assert.match(initB.data.result.instructions, /@specs/);

  // Workspace B reads dirB and @specs via Authorization header
  const bRead = await rpcPost(`${baseUrl}/w/${wsBId}/mcp`, wsBToken, 'tools/call', {
    name: 'read_file',
    arguments: { path: 'beta-only.txt' }
  });
  assert.equal(bRead.status, 200);
  assert.match(JSON.stringify(bRead.data.result), /from-beta/);

  const bReadSpec = await rpcPost(`${baseUrl}/w/${wsBId}/mcp`, wsBToken, 'tools/call', {
    name: 'read_file',
    arguments: { path: '@specs/spec.md' }
  });
  assert.equal(bReadSpec.status, 200);
  assert.match(JSON.stringify(bReadSpec.data.result), /shared-spec-content/);

  // Workspace B URL-token route /w/<wsB>/mcp/<wsBToken> also works
  const bUrlTokRead = await rpcPost(`${baseUrl}/w/${wsBId}/mcp/${wsBToken}`, null, 'tools/call', {
    name: 'read_file',
    arguments: { path: '@specs/spec.md' }
  });
  assert.equal(bUrlTokRead.status, 200);
  assert.match(JSON.stringify(bUrlTokRead.data.result), /shared-spec-content/);

  // Workspace B cannot write while readOnly:true
  const bWriteBlocked = await rpcPost(`${baseUrl}/w/${wsBId}/mcp`, wsBToken, 'tools/call', {
    name: 'write_file',
    arguments: { path: 'nope.txt', content: 'denied' }
  });
  assert.equal(bWriteBlocked.status, 200);
  assert.equal(bWriteBlocked.data.result.isError, true);
  assert.equal(fs.existsSync(path.join(dirB, 'nope.txt')), false);

  // Legacy SSE on /w/<wsB>/sse -> POST /w/<wsB>/messages
  const sse = await openLegacySseAndWaitForEndpoint(`${baseUrl}/w/${wsBId}/sse`, wsBToken);
  try {
    assert.match(sse.endpoint, new RegExp(`^/w/${wsBId}/messages\\?token=[^&]+&sessionId=.+`));
    const msgRes = await fetch(`${baseUrl}${sse.endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${wsBToken}`
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: { name: 'read_file', arguments: { path: 'beta-only.txt' } }
      })
    });
    assert.equal(msgRes.status, 202);
    const sseReply = await sse.waitForMessage();
    assert.equal(sseReply.id, 99);
    assert.match(JSON.stringify(sseReply.result), /from-beta/);
  } finally {
    sse.close();
  }

  // Unknown workspace returns 404
  const unknownRes = await rpcPost(`${baseUrl}/w/ws_000000/mcp`, wsBToken, 'ping');
  assert.equal(unknownRes.status, 404);

  // --- Strict Cross-Workspace Auth Isolation ---
  assert.equal((await rpcPost(`${baseUrl}/w/${wsBId}/mcp`, masterToken, 'ping')).status, 401);
  assert.equal((await rpcPost(`${baseUrl}/mcp`, wsBToken, 'ping')).status, 401);
  assert.equal((await rpcPost(`${baseUrl}/w/${wsCId}/mcp`, wsBToken, 'ping')).status, 401);

  // Rotating wsB token invalidates old wsB token, accepts new one, leaves default intact
  const oldWsBToken = wsBToken;
  const rotRes = await adminJson(baseUrl, adminSecret, '/api/workspaces/rotate-token', {
    method: 'POST',
    body: { workspaceId: wsBId }
  });
  assert.equal(rotRes.status, 200);
  wsBToken = rotRes.data.token;
  assert.ok(wsBToken && wsBToken !== oldWsBToken);
  assert.equal((await rpcPost(`${baseUrl}/w/${wsBId}/mcp`, oldWsBToken, 'ping')).status, 401);
  assert.equal((await rpcPost(`${baseUrl}/w/${wsBId}/mcp`, wsBToken, 'ping')).status, 200);
  assert.equal((await rpcPost(`${baseUrl}/mcp`, masterToken, 'ping')).status, 200);

  // --- Workspace-Scoped OAuth 2.1 Discovery & PKCE Flow ---
  const unauthB = await rpcPost(`${baseUrl}/w/${wsBId}/mcp`, null, 'ping');
  assert.equal(unauthB.status, 401);
  const wwwAuth = unauthB.headers.get('www-authenticate') || '';
  assert.ok(
    wwwAuth.includes(`/.well-known/oauth-protected-resource/w/${wsBId}/mcp`),
    `WWW-Authenticate should reference workspace protected resource metadata, got: ${wwwAuth}`
  );

  const prRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/w/${wsBId}/mcp`);
  assert.equal(prRes.status, 200);
  const prJson = await prRes.json();
  assert.deepEqual(prJson.authorization_servers, [`${baseUrl}/w/${wsBId}`]);

  for (const asUrl of [
    `${baseUrl}/w/${wsBId}/.well-known/oauth-authorization-server`,
    `${baseUrl}/.well-known/oauth-authorization-server/w/${wsBId}`
  ]) {
    const asRes = await fetch(asUrl);
    assert.equal(asRes.status, 200, asUrl);
    const asJson = await asRes.json();
    assert.equal(asJson.issuer, `${baseUrl}/w/${wsBId}`);
    assert.equal(asJson.authorization_endpoint, `${baseUrl}/w/${wsBId}/oauth/authorize`);
    assert.equal(asJson.token_endpoint, `${baseUrl}/w/${wsBId}/oauth/token`);
    assert.equal(asJson.registration_endpoint, `${baseUrl}/w/${wsBId}/oauth/register`);
  }

  // Authorize OAuth token on wsB and verify cross-tab pending approval visibility from default dashboard
  const oauthB = await obtainWorkspaceOAuthToken(baseUrl, adminSecret, wsBId, {
    clientName: 'Beta OAuth Client',
    async onBeforeApprove(reqId) {
      const d = await adminJson(baseUrl, adminSecret, '/api/dashboard?ws=default');
      assert.equal(d.status, 200);
      const pending = d.data.allPendingOAuthRequests.find(p => p.reqId === reqId);
      assert.ok(pending, 'default dashboard must expose wsB pending request in allPendingOAuthRequests');
      assert.equal(pending.workspaceId, wsBId);
      assert.equal(pending.workspaceName, 'Beta App');
      const wsSummary = d.data.workspaces.find(w => w.id === wsBId);
      assert.ok(wsSummary);
      assert.equal(wsSummary.pendingOAuthCount, 1);
    }
  });

  // Cross-workspace OAuth token isolation
  const bOAuthOk = await rpcPost(`${baseUrl}/w/${wsBId}/mcp`, oauthB.token.access_token, 'tools/call', {
    name: 'read_file',
    arguments: { path: 'beta-only.txt' }
  });
  assert.equal(bOAuthOk.status, 200);
  assert.match(JSON.stringify(bOAuthOk.data.result), /from-beta/);
  assert.equal((await rpcPost(`${baseUrl}/mcp`, oauthB.token.access_token, 'ping')).status, 401);
  assert.equal((await rpcPost(`${baseUrl}/w/${wsCId}/mcp`, oauthB.token.access_token, 'ping')).status, 401);

  // Separately authorize default and wsC OAuth tokens for survival/isolation checks
  const oauthDefault = await obtainWorkspaceOAuthToken(baseUrl, adminSecret, 'default', {
    clientName: 'Default OAuth Client'
  });
  const oauthC = await obtainWorkspaceOAuthToken(baseUrl, adminSecret, wsCId, {
    clientName: 'Gamma OAuth Client'
  });

  // --- Folder Switch OAuth Survival ---
  const switchSurvive = await adminJson(baseUrl, adminSecret, '/api/set-project', {
    method: 'POST',
    body: { workspaceId: wsBId, path: dirB2 }
  });
  assert.equal(switchSurvive.status, 200);
  const bAfterSwitch = await rpcPost(`${baseUrl}/w/${wsBId}/mcp`, oauthB.token.access_token, 'tools/call', {
    name: 'read_file',
    arguments: { path: 'beta2-only.txt' }
  });
  assert.equal(bAfterSwitch.status, 200, 'OAuth token must survive folder switch');
  assert.match(JSON.stringify(bAfterSwitch.data.result), /from-beta-v2/);

  const switchBack = await adminJson(baseUrl, adminSecret, '/api/set-project', {
    method: 'POST',
    body: { workspaceId: wsBId, path: dirB }
  });
  assert.equal(switchBack.status, 200);
  assert.equal((await rpcPost(`${baseUrl}/w/${wsBId}/mcp`, oauthB.token.access_token, 'ping')).status, 200);
  assert.equal((await rpcPost(`${baseUrl}/mcp`, oauthDefault.token.access_token, 'ping')).status, 200);
  assert.equal((await rpcPost(`${baseUrl}/w/${wsCId}/mcp`, oauthC.token.access_token, 'ping')).status, 200);

  // --- Per-Workspace Explicit Revocation & Deletion ---
  // Revoking wsC's client while targeting 'default' workspace must not succeed (404)
  const wrongWsRev = await adminJson(baseUrl, adminSecret, '/api/revoke-oauth-client', {
    method: 'POST',
    body: { clientId: oauthC.client.client_id, workspaceId: 'default' }
  });
  assert.equal(wrongWsRev.status, 404);
  assert.equal((await rpcPost(`${baseUrl}/w/${wsCId}/mcp`, oauthC.token.access_token, 'ping')).status, 200);

  const revC = await adminJson(baseUrl, adminSecret, '/api/revoke-oauth', {
    method: 'POST',
    body: { workspaceId: wsCId }
  });
  assert.equal(revC.status, 200);
  assert.equal((await rpcPost(`${baseUrl}/w/${wsCId}/mcp`, oauthC.token.access_token, 'ping')).status, 401);
  assert.equal((await rpcPost(`${baseUrl}/mcp`, oauthDefault.token.access_token, 'ping')).status, 200);

  const delC = await adminJson(baseUrl, adminSecret, '/api/workspaces/delete', {
    method: 'POST',
    body: { workspaceId: wsCId }
  });
  assert.equal(delC.status, 200);
  assert.equal(delC.data.deletedId, wsCId);
  assert.equal((await rpcPost(`${baseUrl}/w/${wsCId}/mcp`, wsCToken, 'ping')).status, 404);
});

test('computeDashboardTitle formats default, non-default, port fallback, and empty states', () => {
  // Prefers workspaceName over project folder basename
  assert.equal(
    computeDashboardTitle({ isDefaultWorkspace: true, workspaceName: 'Default', project: '/home/dev/my-repo', localPort: 3456 }, {}),
    'Easy MCP · Default [3456]'
  );
  // Falls back to Windows path basename when workspaceName is absent
  assert.equal(
    computeDashboardTitle({ isDefaultWorkspace: true, project: 'C:\\Work\\alpha-app\\', localPort: 8080 }, {}),
    'Easy MCP · alpha-app [8080]'
  );
  // Non-default workspace prefers workspaceName over folder basename
  assert.equal(
    computeDashboardTitle({ isDefaultWorkspace: false, workspaceName: 'Client Beta', project: '/tmp/unrelated-dir', localPort: 4000 }, {}),
    'Easy MCP · Client Beta [4000]'
  );
  // Folder-less workspace uses workspaceName cleanly
  assert.equal(
    computeDashboardTitle({ isDefaultWorkspace: false, workspaceName: 'Empty WS', project: '', localPort: 4000 }, {}),
    'Easy MCP · Empty WS [4000]'
  );
  // Falls back to loc.port when localPort is absent
  assert.equal(
    computeDashboardTitle({ isDefaultWorkspace: false, workspaceName: 'Docs' }, { port: '5123' }),
    'Easy MCP · Docs [5123]'
  );
  // Empty dashboard payload with no port
  assert.equal(computeDashboardTitle({}, {}), 'Easy MCP');
  // Empty label with loc.port fallback
  assert.equal(computeDashboardTitle(null, { port: '9001' }), 'Easy MCP [9001]');
});

test('workspace regression fixes: missing extraRoot fails closed, setProjectAsync blocks extraRoot collision, default persists safe toggles, and sanitizeMountAlias obeys 32-char limit', async (t) => {
  const homeDir = makeTempDir(t, 'emcp-ws-reg-home-');
  const base = makeTempDir(t, 'emcp-ws-reg-base-');
  const primary = path.join(base, 'primary');
  const extraLive = path.join(base, 'extra-live');
  const extraMissing = path.join(base, 'extra-missing');
  const primaryMissing = path.join(base, 'primary-missing');
  fs.mkdirSync(primary, { recursive: true });
  fs.mkdirSync(extraLive, { recursive: true });
  fs.writeFileSync(path.join(base, 'sibling.txt'), 'DO_NOT_LEAK\n');

  fs.writeFileSync(path.join(homeDir, 'workspaces.json'), JSON.stringify({
    version: 1,
    workspaces: [
      {
        id: 'default',
        name: 'Default',
        primaryRoot: primary,
        extraRoots: [
          { alias: 'live', path: extraLive, readOnly: true },
          { alias: 'gone', path: extraMissing, readOnly: true }
        ],
        readOnly: true,
        protectSecrets: false
      },
      {
        id: 'ws_aabbcc',
        name: 'Missing Primary',
        primaryRoot: primaryMissing,
        extraRoots: []
      }
    ]
  }, null, 2));

  const mgr = createWorkspaceManager({
    easyMcpHome: homeDir,
    initialProjectRoot: primary
  });
  t.after(() => mgr.stopAll());

  const def = mgr.getDefaultWorkspace();
  // Default restores persisted readOnly & protectSecrets when no CLI override was given
  assert.equal(def.readOnly, true);
  assert.equal(def.protectSecrets, false);
  // Missing extraRoot must fail closed instead of falling through to primaryRoot/@gone
  assert.throws(() => def.pathGuard.resolveInProject('@gone/file.txt', { write: true }), /Mounted root "@gone" is unavailable/i);
  // Switching primaryRoot to collide with an already-mounted extraRoot must be rejected
  await assert.rejects(() => def.setProjectAsync(extraLive), /already mounted as extra root "@live"/i);

  // Missing non-default primaryRoot must fail closed and never escape to parent directory
  const missingWs = mgr.getWorkspace('ws_aabbcc');
  assert.equal(missingWs.rootMissing, true);
  assert.throws(() => missingWs.pathGuard.resolveInProject('sibling.txt'), /primary folder is unavailable/i);

  // sanitizeMountAlias strictly obeys server 32-char and leading-alnum rules
  const longAlias = sanitizeMountAlias('---My Very Long Folder Name That Exceeds Thirty Two Characters---');
  assert.ok(longAlias.length <= 32, `Expected <= 32 chars, got ${longAlias.length}`);
  assert.match(longAlias, /^[a-z0-9][a-z0-9_-]{0,31}$/);
});

test('pre-v3.0.0 migration promotes active folder with inherited settings and converts recent folders to local-only workspaces once', (t) => {
  const homeDir = makeTempDir(t, 'emcp-mig-home-');
  const base = makeTempDir(t, 'emcp-mig-base-');
  const activeDir = path.join(base, 'active-project');
  const recentA = path.join(base, 'notes-repo');
  const recentB = path.join(base, 'side-tool');
  const missingRecent = path.join(base, 'deleted-folder');
  fs.mkdirSync(activeDir, { recursive: true });
  fs.mkdirSync(recentA, { recursive: true });
  fs.mkdirSync(recentB, { recursive: true });

  const mgr1 = createWorkspaceManager({
    easyMcpHome: homeDir,
    initialProjectRoot: activeDir,
    initialReadOnly: true,
    initialProtectSecrets: false,
    initialTunnelMode: 'funnel',
    initialIncludeTokenInLink: true,
    legacyRecentProjects: [activeDir, recentA, recentB, recentA, missingRecent]
  });
  t.after(() => mgr1.stopAll());

  const all = mgr1.listWorkspaces();
  assert.equal(all.length, 3, 'Expected active folder + 2 unique existing recent folders');

  const def = mgr1.getDefaultWorkspace();
  assert.equal(def.name, 'active-project');
  assert.equal(def.readOnly, true);
  assert.equal(def.protectSecrets, false);
  assert.equal(def.tunnelMode, 'funnel');
  assert.equal(def.includeTokenInLink, true);

  const migratedA = all.find(w => w.projectRoot === path.resolve(recentA));
  const migratedB = all.find(w => w.projectRoot === path.resolve(recentB));
  assert.ok(migratedA && !migratedA.isDefault);
  assert.ok(migratedB && !migratedB.isDefault);
  assert.equal(migratedA.name, 'notes-repo');
  assert.equal(migratedB.name, 'side-tool');
  for (const m of [migratedA, migratedB]) {
    assert.equal(m.profileId, 'default');
    assert.equal(m.readOnly, false);
    assert.equal(m.protectSecrets, true);
    assert.equal(m.disableShell, true);
    assert.equal(m.skipJail, false);
    assert.equal(m.tunnelMode, 'none');
    assert.equal(m.includeTokenInLink, false);
  }

  // Deleting a migrated workspace and restarting must NOT re-migrate it from legacyRecentProjects
  mgr1.deleteWorkspace(migratedB.id);
  mgr1.stopAll();

  const mgr2 = createWorkspaceManager({
    easyMcpHome: homeDir,
    initialProjectRoot: activeDir,
    initialTunnelMode: 'funnel',
    initialIncludeTokenInLink: true,
    legacyRecentProjects: [activeDir, recentA, recentB]
  });
  t.after(() => mgr2.stopAll());

  assert.equal(mgr2.listWorkspaces().length, 2, 'Deleted migrated workspace must not be recreated on next start');
  assert.equal(mgr2.getDefaultWorkspace().tunnelMode, 'funnel');
  assert.equal(mgr2.getDefaultWorkspace().includeTokenInLink, true);
});

test('live per-workspace tunnel exposure blocks tunneled requests to local-only workspaces and persists per-workspace link mode', async (t) => {
  const homeDir = makeTempDir(t, 'emcp-tun-home-');
  const dirDef = makeTempDir(t, 'emcp-tun-def-');
  const dirLocal = makeTempDir(t, 'emcp-tun-local-');

  const port = await getFreePort();
  const masterToken = 'tunnel_exposure_master_token_123456';
  const serverEntry = path.resolve(__dirname, '..', 'server', 'index.js');
  const child = spawn(process.execPath, [serverEntry, dirDef, '--port', String(port), '--no-tunnel'], {
    env: {
      ...process.env,
      EASY_MCP_HOME: homeDir,
      EASY_MCP_PORT: String(port),
      EASY_MCP_TOKEN: masterToken,
      EASY_MCP_TOKEN_EXPLICIT: '1',
      EASY_MCP_TUNNEL: 'none',
      EASY_MCP_PUBLIC_URL: 'https://demo.trycloudflare.com'
    },
    stdio: 'ignore'
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      try { child.kill(); } catch {}
      await Promise.race([exited, new Promise(r => setTimeout(r, 3000))]);
    }
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  await waitForServer(baseUrl);
  const dashHtml = await (await fetch(`${baseUrl}/dashboard`)).text();
  const adminSecret = dashHtml.match(/<meta name="easy-mcp-admin" content="([^"]+)">/)?.[1];
  assert.ok(adminSecret);

  const created = await adminJson(baseUrl, adminSecret, '/api/workspaces/create', {
    method: 'POST',
    body: { name: 'Local Vault', path: dirLocal, tunnelMode: 'none', includeTokenInLink: true }
  });
  assert.equal(created.status, 200);
  const wsId = created.data.workspace.id;
  const wsTok = created.data.workspace.workspaceToken;
  assert.equal(created.data.workspace.tunnelMode, 'none');
  assert.equal(created.data.workspace.includeTokenInLink, true);

  // Dashboard payload reflects per-workspace tunnelMode & includeTokenInLink independently of default
  const dashLocal = await adminJson(baseUrl, adminSecret, `/api/dashboard?ws=${wsId}`);
  assert.equal(dashLocal.data.workspaceTunnelMode, 'none');
  assert.equal(dashLocal.data.tunnelExposed, false);
  assert.equal(dashLocal.data.includeTokenInLink, true);
  assert.equal(dashLocal.data.mcpBaseUrl, null);
  assert.match(dashLocal.data.localMcpBaseUrl, new RegExp(`/w/${wsId}/mcp$`));

  const dashDef = await adminJson(baseUrl, adminSecret, '/api/dashboard?ws=default');
  assert.equal(dashDef.data.includeTokenInLink, false);

  // Direct loopback request succeeds
  const localPing = await rpcPost(`${baseUrl}/w/${wsId}/mcp`, wsTok, 'ping');
  assert.equal(localPing.status, 200);

  // Simulated tunneled request (X-Forwarded-For present with public tunnel configured) is rejected fail-closed with 403 on MCP and OAuth
  const tunMcp = await fetch(`${baseUrl}/w/${wsId}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${wsTok}`,
      'X-Forwarded-For': '203.0.113.10'
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} })
  });
  assert.equal(tunMcp.status, 403);

  const tunOAuth = await fetch(`${baseUrl}/w/${wsId}/oauth/register`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-For': '203.0.113.10'
    },
    body: JSON.stringify({ client_name: 'Remote Probe', redirect_uris: ['https://client.example.com/cb'] })
  });
  assert.equal(tunOAuth.status, 403);
});

function rawHttpRequest({ port, method = 'GET', path: reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

test('dual Cloudflare + Tailscale Funnel workspaces run concurrently with host-matched routing and OAuth discovery', async (t) => {
  // Unit check: hostAllowed accepts both single URL string and array of dual URLs
  assert.equal(hostAllowed({ headers: { host: 'cf-demo.trycloudflare.com' } }, 9494, ['https://cf-demo.trycloudflare.com', 'https://box.tailnet.ts.net']), true);
  assert.equal(hostAllowed({ headers: { host: 'box.tailnet.ts.net' } }, 9494, ['https://cf-demo.trycloudflare.com', 'https://box.tailnet.ts.net']), true);
  assert.equal(hostAllowed({ headers: { host: 'evil.example.com' } }, 9494, ['https://cf-demo.trycloudflare.com', 'https://box.tailnet.ts.net']), false);

  const homeDir = makeTempDir(t, 'emcp-dual-home-');
  const dirCf = makeTempDir(t, 'emcp-dual-cf-');
  const dirTs = makeTempDir(t, 'emcp-dual-ts-');
  const dirLocal = makeTempDir(t, 'emcp-dual-local-');

  const port = await getFreePort();
  const masterToken = 'dual_tunnel_master_token_123456';
  const serverEntry = path.resolve(__dirname, '..', 'server', 'index.js');
  const cfOrigin = 'https://cf-demo.trycloudflare.com';
  const tsOrigin = 'https://box.tailnet.ts.net';

  const child = spawn(process.execPath, [serverEntry, dirCf, '--port', String(port)], {
    env: {
      ...process.env,
      EASY_MCP_HOME: homeDir,
      EASY_MCP_PORT: String(port),
      EASY_MCP_TOKEN: masterToken,
      EASY_MCP_TOKEN_EXPLICIT: '1',
      EASY_MCP_TUNNEL: 'cloudflare',
      EASY_MCP_CLOUDFLARE_URL: cfOrigin,
      EASY_MCP_FUNNEL_URL: tsOrigin
    },
    stdio: 'ignore'
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      try { child.kill(); } catch {}
      await Promise.race([exited, new Promise(r => setTimeout(r, 3000))]);
    }
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  await waitForServer(baseUrl);
  const dashHtml = await (await fetch(`${baseUrl}/dashboard`)).text();
  const adminSecret = dashHtml.match(/<meta name="easy-mcp-admin" content="([^"]+)">/)?.[1];
  assert.ok(adminSecret);

  // Create Tailscale Funnel workspace & Local-only workspace alongside default Cloudflare workspace
  const createdTs = await adminJson(baseUrl, adminSecret, '/api/workspaces/create', {
    method: 'POST',
    body: { name: 'Tailscale App', path: dirTs, tunnelMode: 'funnel', includeTokenInLink: false }
  });
  assert.equal(createdTs.status, 200);
  const tsWsId = createdTs.data.workspace.id;
  const tsWsTok = createdTs.data.workspace.workspaceToken;

  const createdLocal = await adminJson(baseUrl, adminSecret, '/api/workspaces/create', {
    method: 'POST',
    body: { name: 'Local Secret', path: dirLocal, tunnelMode: 'none', includeTokenInLink: false }
  });
  assert.equal(createdLocal.status, 200);
  const localWsId = createdLocal.data.workspace.id;
  const localWsTok = createdLocal.data.workspace.workspaceToken;

  // Both Cloudflare and Tailscale workspaces report exposed simultaneously with distinct public origins
  const dashCf = await adminJson(baseUrl, adminSecret, '/api/dashboard?ws=default');
  assert.equal(dashCf.data.tunnelMode, 'both');
  assert.deepEqual(dashCf.data.activeTunnels.sort(), ['cloudflare', 'funnel']);
  assert.equal(dashCf.data.tunnelExposed, true);
  assert.equal(dashCf.data.mcpBaseUrl, `${cfOrigin}/mcp`);

  const dashTs = await adminJson(baseUrl, adminSecret, `/api/dashboard?ws=${tsWsId}`);
  assert.equal(dashTs.data.tunnelMode, 'both');
  assert.equal(dashTs.data.tunnelExposed, true);
  assert.equal(dashTs.data.mcpBaseUrl, `${tsOrigin}/w/${tsWsId}/mcp`);

  const dashLocal = await adminJson(baseUrl, adminSecret, `/api/dashboard?ws=${localWsId}`);
  assert.equal(dashLocal.data.tunnelExposed, false);
  assert.equal(dashLocal.data.mcpBaseUrl, null);

  // Host-matched routing: Cloudflare host reaches Cloudflare workspace ONLY
  const cfToDefault = await rawHttpRequest({
    port, method: 'POST', path: '/mcp',
    headers: { Host: 'cf-demo.trycloudflare.com', 'Content-Type': 'application/json', Authorization: `Bearer ${masterToken}` },
    body: { jsonrpc: '2.0', id: 1, method: 'ping', params: {} }
  });
  assert.equal(cfToDefault.status, 200);

  const cfToTs = await rawHttpRequest({
    port, method: 'POST', path: `/w/${tsWsId}/mcp`,
    headers: { Host: 'cf-demo.trycloudflare.com', 'Content-Type': 'application/json', Authorization: `Bearer ${tsWsTok}` },
    body: { jsonrpc: '2.0', id: 2, method: 'ping', params: {} }
  });
  assert.equal(cfToTs.status, 403);

  const cfToLocal = await rawHttpRequest({
    port, method: 'POST', path: `/w/${localWsId}/mcp`,
    headers: { Host: 'cf-demo.trycloudflare.com', 'Content-Type': 'application/json', Authorization: `Bearer ${localWsTok}` },
    body: { jsonrpc: '2.0', id: 3, method: 'ping', params: {} }
  });
  assert.equal(cfToLocal.status, 403);

  // Host-matched routing: Tailscale host reaches Tailscale workspace ONLY
  const tsToTs = await rawHttpRequest({
    port, method: 'POST', path: `/w/${tsWsId}/mcp`,
    headers: { Host: 'box.tailnet.ts.net', 'Content-Type': 'application/json', Authorization: `Bearer ${tsWsTok}` },
    body: { jsonrpc: '2.0', id: 4, method: 'ping', params: {} }
  });
  assert.equal(tsToTs.status, 200);

  const tsToDefault = await rawHttpRequest({
    port, method: 'POST', path: '/mcp',
    headers: { Host: 'box.tailnet.ts.net', 'Content-Type': 'application/json', Authorization: `Bearer ${masterToken}` },
    body: { jsonrpc: '2.0', id: 5, method: 'ping', params: {} }
  });
  assert.equal(tsToDefault.status, 403);

  const tsToLocal = await rawHttpRequest({
    port, method: 'POST', path: `/w/${localWsId}/mcp`,
    headers: { Host: 'box.tailnet.ts.net', 'Content-Type': 'application/json', Authorization: `Bearer ${localWsTok}` },
    body: { jsonrpc: '2.0', id: 6, method: 'ping', params: {} }
  });
  assert.equal(tsToLocal.status, 403);

  // Unknown host is rejected with 403
  const evilHost = await rawHttpRequest({
    port, method: 'GET', path: '/.well-known/oauth-protected-resource',
    headers: { Host: 'evil.example.com' }
  });
  assert.equal(evilHost.status, 403);

  // OAuth discovery reflects the matched tunnel origin per host
  const cfPr = await rawHttpRequest({
    port, method: 'GET', path: '/.well-known/oauth-protected-resource',
    headers: { Host: 'cf-demo.trycloudflare.com' }
  });
  assert.equal(cfPr.status, 200);
  assert.equal(cfPr.json.resource, `${cfOrigin}/mcp`);
  assert.deepEqual(cfPr.json.authorization_servers, [cfOrigin]);

  const tsPr = await rawHttpRequest({
    port, method: 'GET', path: `/.well-known/oauth-protected-resource/w/${tsWsId}/mcp`,
    headers: { Host: 'box.tailnet.ts.net' }
  });
  assert.equal(tsPr.status, 200);
  assert.equal(tsPr.json.resource, `${tsOrigin}/w/${tsWsId}/mcp`);
  assert.deepEqual(tsPr.json.authorization_servers, [`${tsOrigin}/w/${tsWsId}`]);

  const tsAuthMeta = await rawHttpRequest({
    port, method: 'GET', path: `/w/${tsWsId}/.well-known/oauth-authorization-server`,
    headers: { Host: 'box.tailnet.ts.net' }
  });
  assert.equal(tsAuthMeta.status, 200);
  assert.equal(tsAuthMeta.json.issuer, `${tsOrigin}/w/${tsWsId}`);
  assert.equal(tsAuthMeta.json.authorization_endpoint, `${tsOrigin}/w/${tsWsId}/oauth/authorize`);
});

test('folder-less workspace persistence, tool blocking, and unified /api/workspaces/folders/add|remove promotion', async (t) => {
  const homeDir = makeTempDir(t, 'emcp-fl-home-');
  const dirDef = makeTempDir(t, 'emcp-fl-def-');
  const dirOne = makeTempDir(t, 'emcp-fl-one-');
  const dirTwo = makeTempDir(t, 'emcp-fl-two-');
  fs.writeFileSync(path.join(dirOne, 'one.txt'), 'folder-one\n');
  fs.writeFileSync(path.join(dirTwo, 'two.txt'), 'folder-two\n');

  // 1. Unit persistence check: folder-less workspace persists primaryRoot: '' across restarts
  const mgr1 = createWorkspaceManager({ easyMcpHome: homeDir, initialProjectRoot: dirDef });
  const emptyWs = mgr1.createWorkspace({ name: 'Empty Sandbox', primaryRoot: '' });
  assert.equal(emptyWs.projectRoot, '');
  assert.equal(emptyWs.rootMissing, false);
  assert.equal(emptyWs.hasActiveFolder(), false);
  assert.equal(mgr1.listSummaries().find(s => s.id === emptyWs.id).foldersCount, 0);
  mgr1.stopAll();

  const mgr2 = createWorkspaceManager({ easyMcpHome: homeDir, initialProjectRoot: dirDef });
  t.after(() => mgr2.stopAll());
  const reloadedEmpty = mgr2.getWorkspace(emptyWs.id);
  assert.ok(reloadedEmpty);
  assert.equal(reloadedEmpty.projectRoot, '');
  assert.equal(reloadedEmpty.rootMissing, false);
  assert.equal(reloadedEmpty.hasActiveFolder(), false);

  // 2. Live server check: creating folder-less workspace via HTTP, blocking ALL tools, and unified add/remove promotion
  const port = await getFreePort();
  const masterToken = 'folderless_test_master_token_123456';
  const serverEntry = path.resolve(__dirname, '..', 'server', 'index.js');
  const child = spawn(process.execPath, [serverEntry, dirDef, '--port', String(port), '--no-tunnel'], {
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
      const exited = new Promise(resolve => child.once('exit', resolve));
      try { child.kill(); } catch {}
      await Promise.race([exited, new Promise(r => setTimeout(r, 3000))]);
    }
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  await waitForServer(baseUrl);
  const dashHtml = await (await fetch(`${baseUrl}/dashboard`)).text();
  const adminSecret = dashHtml.match(/<meta name="easy-mcp-admin" content="([^"]+)">/)?.[1];
  assert.ok(adminSecret);

  // Create folder-less workspace via API
  const createRes = await adminJson(baseUrl, adminSecret, '/api/workspaces/create', {
    method: 'POST',
    body: { name: 'Blank WS', path: '' }
  });
  assert.equal(createRes.status, 200);
  assert.equal(createRes.data.success, true);
  assert.equal(createRes.data.workspace.primaryRoot, '');
  assert.deepEqual(createRes.data.workspace.folders, []);
  const wsId = createRes.data.workspace.id;
  const wsTok = createRes.data.workspace.workspaceToken;

  // initialize instructs AI that no active folder is set
  const initRes = await rpcPost(`${baseUrl}/w/${wsId}/mcp`, wsTok, 'initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'fl-test', version: '1.0' }
  });
  assert.equal(initRes.status, 200);
  assert.match(initRes.data.result.instructions, /No active folder is currently set/i);

  // Every tool call returns actionable error instructing AI to ask user to add an active folder
  for (const [toolName, toolArgs] of [
    ['read_file', { path: 'one.txt' }],
    ['list_directory', { path: '.' }],
    ['project_summary', {}],
    ['fetch_url', { url: 'https://example.com' }],
    ['batch', { calls: [{ tool: 'list_directory', arguments: { path: '.' } }] }]
  ]) {
    const callRes = await rpcPost(`${baseUrl}/w/${wsId}/mcp`, wsTok, 'tools/call', {
      name: toolName,
      arguments: toolArgs
    });
    assert.equal(callRes.status, 200);
    assert.equal(callRes.data.result.isError, true, `${toolName} must fail on folder-less workspace`);
    assert.match(
      callRes.data.result.content[0].text,
      /No active folder is set.*add an active folder in the Easy MCP dashboard/i,
      `${toolName} error must instruct agent to ask user to add an active folder`
    );
  }

  // resources/list is empty and resources/read fails with actionable message
  const resList = await rpcPost(`${baseUrl}/w/${wsId}/mcp`, wsTok, 'resources/list', {});
  assert.deepEqual(resList.data.result.resources, []);
  const resRead = await rpcPost(`${baseUrl}/w/${wsId}/mcp`, wsTok, 'resources/read', { uri: 'easymcp://workspace/summary' });
  assert.match(resRead.data.error.message, /No active folder is set/i);

  // Unified /api/workspaces/folders/add: 1st becomes primaryRoot, 2nd becomes auto-aliased extraRoot (readOnly: false)
  const add1 = await adminJson(baseUrl, adminSecret, '/api/workspaces/folders/add', {
    method: 'POST',
    body: { workspaceId: wsId, path: dirOne }
  });
  assert.equal(add1.status, 200);
  assert.equal(add1.data.project, path.resolve(dirOne));
  assert.equal(add1.data.folders.length, 1);
  assert.equal(add1.data.folders[0].isPrimary, true);

  const add2 = await adminJson(baseUrl, adminSecret, '/api/workspaces/folders/add', {
    method: 'POST',
    body: { workspaceId: wsId, path: dirTwo }
  });
  assert.equal(add2.status, 200);
  assert.equal(add2.data.folders.length, 2);
  assert.equal(add2.data.extraRoots.length, 1);
  assert.equal(add2.data.extraRoots[0].readOnly, false);

  // Duplicate add rejected
  const dupAdd = await adminJson(baseUrl, adminSecret, '/api/workspaces/folders/add', {
    method: 'POST',
    body: { workspaceId: wsId, path: dirOne }
  });
  assert.equal(dupAdd.status, 400);

  // Tools now work on primary folder
  const okRead = await rpcPost(`${baseUrl}/w/${wsId}/mcp`, wsTok, 'tools/call', {
    name: 'read_file',
    arguments: { path: 'one.txt' }
  });
  assert.equal(okRead.status, 200);
  assert.equal(okRead.data.result.isError, false);
  assert.match(okRead.data.result.content[0].text, /folder-one/);

  // Removing index 0 promotes dirTwo to primaryRoot
  const rem0 = await adminJson(baseUrl, adminSecret, '/api/workspaces/folders/remove', {
    method: 'POST',
    body: { workspaceId: wsId, index: 0 }
  });
  assert.equal(rem0.status, 200);
  assert.equal(rem0.data.project, path.resolve(dirTwo));
  assert.equal(rem0.data.extraRoots.length, 0);
  assert.equal(rem0.data.folders.length, 1);

  const promotedRead = await rpcPost(`${baseUrl}/w/${wsId}/mcp`, wsTok, 'tools/call', {
    name: 'read_file',
    arguments: { path: 'two.txt' }
  });
  assert.equal(promotedRead.status, 200);
  assert.equal(promotedRead.data.result.isError, false);
  assert.match(promotedRead.data.result.content[0].text, /folder-two/);

  // Removing last remaining folder returns workspace to folder-less and blocks tools again
  const remLast = await adminJson(baseUrl, adminSecret, '/api/workspaces/folders/remove', {
    method: 'POST',
    body: { workspaceId: wsId, index: 0 }
  });
  assert.equal(remLast.status, 200);
  assert.equal(remLast.data.project, '');
  assert.deepEqual(remLast.data.folders, []);

  const blockedAgain = await rpcPost(`${baseUrl}/w/${wsId}/mcp`, wsTok, 'tools/call', {
    name: 'read_file',
    arguments: { path: 'two.txt' }
  });
  assert.equal(blockedAgain.status, 200);
  assert.equal(blockedAgain.data.result.isError, true);
  assert.match(blockedAgain.data.result.content[0].text, /No active folder is set/i);
});
