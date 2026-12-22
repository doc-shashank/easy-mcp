'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { createServer } = require('../../server/index');
const { createTempDir, writeFiles } = require('./workspace');

function pkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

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

/**
 * Starts an isolated in-process Easy MCP server bound to ephemeral port 0
 * (zero subprocess overhead, zero port-reservation TOCTOU race, full coverage).
 */
async function startTestServer(t, options = {}) {
  const homeDir = options.easyMcpHome || createTempDir(t, 'emcp-srv-home-');
  const workDir = options.projectRoot !== undefined ? options.projectRoot : createTempDir(t, 'emcp-srv-work-');
  if (options.files && workDir) {
    writeFiles(workDir, options.files);
  }
  const masterToken = options.token || `test_master_token_${crypto.randomBytes(8).toString('hex')}`;

  const srv = createServer({
    port: 0,
    easyMcpHome: homeDir,
    projectRoot: workDir,
    argv: options.argv,
    env: options.env,
    token: masterToken,
    tokenExplicit: options.tokenExplicit ?? true,
    noTunnel: options.noTunnel ?? true,
    tunnelMode: options.tunnelMode,
    cloudflareUrl: options.cloudflareUrl,
    funnelUrl: options.funnelUrl,
    publicUrl: options.publicUrl,
    tailscaleBinFn: options.tailscaleBinFn,
    enableShell: options.enableShell ?? false,
    readOnly: options.readOnly,
    skipJail: options.skipJail,
    allowSecrets: options.allowSecrets,
    headless: options.headless,
    headlessGraceMs: options.headlessGraceMs,
    interceptConsole: false,
    registerSignalHandlers: false,
    writePidFile: false,
    scrubBootstrapEnv: false
  });

  const { port, baseUrl } = await srv.start();
  if (t && typeof t.after === 'function') {
    t.after(() => srv.close());
  }

  const adminSecret = srv.getAdminSecret();

  async function admin(route, { method = 'GET', body, headers = {} } = {}) {
    const h = { 'X-Easy-Mcp-Admin': adminSecret, ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}${route}`, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, data, text };
  }

  async function mcp(method, params = {}, { workspaceId = 'default', bearer = masterToken, sessionId = null, headers = {}, id = 1, rawBody = null } = {}) {
    const prefix = workspaceId === 'default' ? '' : `/w/${workspaceId}`;
    const h = { 'Content-Type': 'application/json', ...headers };
    if (bearer) h.Authorization = `Bearer ${bearer}`;
    if (sessionId !== null) h['Mcp-Session-Id'] = sessionId;
    const payload = rawBody !== null ? rawBody : { jsonrpc: '2.0', id, method, params };
    const res = await fetch(`${baseUrl}${prefix}/mcp`, {
      method: 'POST',
      headers: h,
      body: JSON.stringify(payload)
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, data, text };
  }

  async function callTool(name, args = {}, { workspaceId = 'default', bearer = masterToken, headers = {} } = {}) {
    const prefix = workspaceId === 'default' ? '' : `/w/${workspaceId}`;
    const h = { 'Content-Type': 'application/json', ...headers };
    if (bearer) h.Authorization = `Bearer ${bearer}`;
    const res = await fetch(`${baseUrl}${prefix}/call`, {
      method: 'POST',
      headers: h,
      body: JSON.stringify({ name, arguments: args })
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, data, text };
  }

  async function obtainOAuthToken({
    workspaceId = 'default',
    scope,
    clientName = `Test Client (${scope || 'default'})`,
    redirectUri = 'https://client.example.com/callback',
    onBeforeApprove
  } = {}) {
    const wsPrefix = workspaceId === 'default' ? '' : `/w/${workspaceId}`;
    const expectedIssuer = workspaceId === 'default' ? baseUrl : `${baseUrl}/w/${workspaceId}`;

    const regRes = await fetch(`${baseUrl}${wsPrefix}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: clientName,
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
        ...(scope !== undefined ? { scope } : {})
      })
    });
    assert.equal(regRes.status, 201, `OAuth register failed (${regRes.status})`);
    const client = await regRes.json();

    const { verifier, challenge } = pkcePair();
    const authUrl = new URL(`${baseUrl}${wsPrefix}/oauth/authorize`);
    authUrl.searchParams.set('client_id', client.client_id);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('state', `st-${workspaceId}`);
    if (scope !== undefined) authUrl.searchParams.set('scope', scope);

    const authRes = await fetch(authUrl);
    assert.equal(authRes.status, 200, `OAuth authorize failed (${authRes.status})`);
    const authHtml = await authRes.text();
    const reqMatch = authHtml.match(/name="req_id" value="([^"]+)"/);
    assert.ok(reqMatch, 'authorize HTML must contain req_id');
    const reqId = reqMatch[1];

    if (typeof onBeforeApprove === 'function') {
      await onBeforeApprove({ reqId, authHtml, client });
    }

    const dec = await admin('/api/oauth/decide', { method: 'POST', body: { reqId, decision: 'approve' } });
    assert.equal(dec.status, 200);
    assert.equal(dec.data.status, 'approved');

    const compRes = await fetch(`${baseUrl}${wsPrefix}/oauth/authorize/complete?req_id=${encodeURIComponent(reqId)}`, {
      redirect: 'manual'
    });
    assert.equal(compRes.status, 302);
    const loc = new URL(compRes.headers.get('location'));
    const code = loc.searchParams.get('code');
    assert.ok(code, 'OAuth redirect must contain authorization code');
    assert.equal(loc.searchParams.get('state'), `st-${workspaceId}`);
    assert.equal(loc.searchParams.get('iss'), expectedIssuer);

    const tokForm = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: client.client_id,
      redirect_uri: redirectUri,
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
    return { client, token, reqId, issuer: expectedIssuer, authHtml };
  }

  async function openSse(routePath, { bearer = null, adminAuth = false, headers = {} } = {}) {
    const controller = new AbortController();
    const h = { Accept: 'text/event-stream', ...headers };
    if (bearer) h.Authorization = `Bearer ${bearer}`;
    if (adminAuth) h['X-Easy-Mcp-Admin'] = adminSecret;
    const url = routePath.startsWith('http') ? routePath : `${baseUrl}${routePath}`;
    const res = await fetch(url, { headers: h, signal: controller.signal });
    assert.equal(res.status, 200, `SSE open failed (${res.status}) for ${routePath}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';

    async function nextEvent(targetEvent = null, timeoutMs = 4000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const idx = buf.indexOf('\n\n');
        if (idx !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const evMatch = block.match(/^event:\s*(.+)$/m);
          const dataLines = [...block.matchAll(/^data:\s*(.*)$/gm)].map(m => m[1]);
          const event = evMatch ? evMatch[1].trim() : 'message';
          const data = dataLines.join('\n');
          if (!targetEvent || event === targetEvent) {
            let json = null;
            try { json = JSON.parse(data); } catch {}
            return { event, data, json, raw: block };
          }
          continue;
        }
        const remaining = Math.max(25, deadline - Date.now());
        const chunk = await Promise.race([
          reader.read(),
          new Promise((_, rej) => setTimeout(() => rej(new Error(`Timed out waiting for SSE ${targetEvent || 'event'}`)), remaining))
        ]);
        if (chunk.done) throw new Error('SSE stream ended prematurely');
        buf += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, '\n');
      }
      throw new Error(`Timed out waiting for SSE ${targetEvent || 'event'}`);
    }

    const close = () => {
      try { reader.cancel().catch(() => {}); } catch {}
      try { controller.abort(); } catch {}
    };
    if (t && typeof t.after === 'function') t.after(close);

    return { res, nextEvent, close };
  }

  return {
    srv,
    port,
    baseUrl,
    homeDir,
    workDir,
    adminSecret,
    masterToken,
    admin,
    mcp,
    callTool,
    obtainOAuthToken,
    openSse,
    rawHttp: (reqOpts) => rawHttpRequest({ port, ...reqOpts })
  };
}

/**
 * Spawns the real CLI server process (for e2e tests only), capturing stdout/stderr
 * so failures include full server diagnostics, and awaiting exit on teardown.
 */
async function spawnServerProcess(t, { entry = 'server/index.js', args = [], env = {} } = {}) {
  const entryPath = path.resolve(__dirname, '..', '..', entry);
  let stdout = '';
  let stderr = '';
  const child = spawn(process.execPath, [entryPath, ...args], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', d => { stdout += d.toString('utf8'); });
  child.stderr.on('data', d => { stderr += d.toString('utf8'); });

  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          resolve();
        }, 2500);
        timer.unref();
        child.once('exit', () => { clearTimeout(timer); resolve(); });
        try { child.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
      });
    }
  };

  if (t && typeof t.after === 'function') {
    t.after(stop);
  }

  async function waitUntilListening(timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const m = stdout.match(/Easy MCP server on (http:\/\/127\.0\.0\.1:(\d+))/);
      if (m) return { baseUrl: m[1], port: Number(m[2]) };
      if (child.exitCode !== null) {
        throw new Error(`Server exited early with code ${child.exitCode}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
      }
      await new Promise(r => setTimeout(r, 40));
    }
    throw new Error(`Timed out waiting for server startup\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  }

  return {
    child,
    stop,
    waitUntilListening,
    getStdout: () => stdout,
    getStderr: () => stderr
  };
}

module.exports = {
  pkcePair,
  rawHttpRequest,
  startTestServer,
  spawnServerProcess
};
