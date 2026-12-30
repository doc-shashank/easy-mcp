'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { startTestServer, rawHttpRequest, pkcePair } = require('../helpers/server');
const { createTempDir } = require('../helpers/workspace');
const { hostAllowed } = require('../../server/security/network-guard');
const { createTunnelManager } = require('../../server/tunnel');

describe('Phase 0 [Group A] — MCP protocol, OAuth, CORS & host interoperability (#1–#9)', () => {
  it('[#1] negotiates future YYYY-MM-DD protocolVersion down to 2025-11-25 instead of rejecting with -32602', async (t) => {
    const app = await startTestServer(t);

    const res = await app.mcp('initialize', {
      protocolVersion: '2026-06-01',
      capabilities: {},
      clientInfo: { name: 'Claude', version: '1.0' }
    });

    assert.equal(res.status, 200);
    assert.equal(res.data.error, undefined, 'Future protocolVersion should negotiate down, not error');
    assert.equal(res.data.result?.protocolVersion, '2025-11-25');
    assert.ok(res.headers.get('mcp-session-id'), 'Negotiated initialize should issue Mcp-Session-Id');
    assert.equal(res.data.result?.serverInfo?.title, 'Easy MCP');

    // Older protocolVersion (2024-11-05) should omit newer serverInfo.title field
    const legacyRes = await app.mcp('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'LegacyClient', version: '1.0' }
    });
    assert.equal(legacyRes.status, 200);
    assert.equal(legacyRes.data.result?.protocolVersion, '2024-11-05');
    assert.equal(legacyRes.data.result?.serverInfo?.title, undefined);
  });

  it('[#2] suppresses legacy SSE event: endpoint and event: ping frames on modern Streamable HTTP GET /mcp', async (t) => {
    const app = await startTestServer(t);

    const initRes = await app.mcp('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'Claude', version: '1.0' }
    });
    const sid = initRes.headers.get('mcp-session-id');
    assert.ok(sid);

    const controller = new AbortController();
    t.after(() => { try { controller.abort(); } catch {} });
    const res = await fetch(`${app.baseUrl}/mcp`, {
      headers: {
        Authorization: `Bearer ${app.masterToken}`,
        Accept: 'text/event-stream',
        'Mcp-Session-Id': sid,
        'MCP-Protocol-Version': '2025-11-25'
      },
      signal: controller.signal
    });
    assert.equal(res.status, 200, `Expected 200 from Streamable HTTP GET /mcp, got ${res.status}`);
    const reader = res.body.getReader();
    t.after(() => { try { reader.cancel().catch(() => {}); } catch {} });
    const decoder = new TextDecoder();
    let chunk = '';
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !chunk.includes(': connected') && !chunk.includes('event: endpoint')) {
      const rem = Math.max(25, deadline - Date.now());
      const next = await Promise.race([
        reader.read(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('Timed out reading GET /mcp SSE stream')), rem))
      ]);
      if (next.done) break;
      chunk += decoder.decode(next.value, { stream: true });
    }
    assert.equal(
      chunk.includes('event: endpoint'),
      false,
      'Modern Streamable HTTP GET /mcp must not emit legacy event: endpoint frame'
    );
    assert.equal(
      chunk.includes('event: ping'),
      false,
      'Modern Streamable HTTP GET /mcp must not emit legacy event: ping frame'
    );
    assert.match(chunk, /: connected/, 'Expected SSE comment heartbeat (: connected)');
  });

  it('[#3] returns Mcp-Session-Id on POST /mcp 202 Accepted and wraps SSE-only Accept responses', async (t) => {
    const app = await startTestServer(t);

    const initRes = await app.mcp('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'Claude', version: '1.0' }
    });
    const sid = initRes.headers.get('mcp-session-id');
    assert.ok(sid);

    // Notification returns 202 and must echo Mcp-Session-Id
    const notifRes = await fetch(`${app.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${app.masterToken}`,
        'Content-Type': 'application/json',
        'Mcp-Session-Id': sid
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
    });
    assert.equal(notifRes.status, 202);
    assert.equal(
      notifRes.headers.get('mcp-session-id'),
      sid,
      'POST /mcp 202 Accepted must preserve Mcp-Session-Id header'
    );

    // SSE-only Accept header without application/json or */* must return text/event-stream
    const sseOnlyRes = await fetch(`${app.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${app.masterToken}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'Mcp-Session-Id': sid
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping', params: {} })
    });
    assert.equal(sseOnlyRes.status, 200);
    assert.match(
      sseOnlyRes.headers.get('content-type') || '',
      /text\/event-stream/i,
      'POST /mcp with Accept: text/event-stream only must respond as SSE'
    );
    const bodyText = await sseOnlyRes.text();
    assert.match(bodyText, /event:\s*message[\s\S]*data:\s*\{/);
  });

  it('[#4] serves /mcp and /sse-suffixed .well-known OAuth discovery routes (root and workspace)', async (t) => {
    const app = await startTestServer(t);
    const wsRes = await app.admin('/api/workspaces/create', {
      method: 'POST',
      body: { name: 'OAuth Suffix WS', primaryRoot: app.workDir }
    });
    assert.equal(wsRes.status, 200);
    const wsId = wsRes.data.workspace.id;

    const routes = [
      '/.well-known/oauth-authorization-server/mcp',
      '/.well-known/oauth-authorization-server/sse',
      '/.well-known/openid-configuration/mcp',
      '/.well-known/openid-configuration/sse',
      `/.well-known/oauth-authorization-server/w/${wsId}/mcp`,
      `/.well-known/oauth-authorization-server/w/${wsId}/sse`,
      `/.well-known/openid-configuration/w/${wsId}/mcp`
    ];

    for (const r of routes) {
      const res = await fetch(`${app.baseUrl}${r}`);
      assert.equal(res.status, 200, `Expected 200 for OAuth discovery route ${r}, got ${res.status}`);
      const meta = await res.json();
      assert.ok(meta.authorization_endpoint, `${r} missing authorization_endpoint`);
      assert.ok(meta.token_endpoint, `${r} missing token_endpoint`);
    }
  });

  it('[#5] URL-decodes HTTP Basic Auth credentials at /oauth/token per RFC 6749 §2.3.1', async (t) => {
    const app = await startTestServer(t);
    const redirectUri = 'https://client.example.com/callback';

    const regRes = await fetch(`${app.baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Confidential Basic Client',
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'client_secret_basic'
      })
    });
    assert.equal(regRes.status, 201);
    const client = await regRes.json();
    assert.ok(client.client_id && client.client_secret, 'Expected client_id and client_secret');

    const { verifier, challenge } = pkcePair();
    const authUrl = new URL(`${app.baseUrl}/oauth/authorize`);
    authUrl.searchParams.set('client_id', client.client_id);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('state', 'basic-rfc6749');

    const authRes = await fetch(authUrl);
    assert.equal(authRes.status, 200);
    const authHtml = await authRes.text();
    const reqId = authHtml.match(/name="req_id" value="([^"]+)"/)?.[1];
    assert.ok(reqId);

    const dec = await app.admin('/api/oauth/decide', { method: 'POST', body: { reqId, decision: 'approve' } });
    assert.equal(dec.status, 200);

    const compRes = await fetch(`${app.baseUrl}/oauth/authorize/complete?req_id=${encodeURIComponent(reqId)}`, {
      redirect: 'manual'
    });
    const code = new URL(compRes.headers.get('location')).searchParams.get('code');
    assert.ok(code);

    // Percent-encode first char of client_id and client_secret (valid RFC 6749 §2.3.1 encoding)
    const pctEncodeFirst = (s) => '%' + s.charCodeAt(0).toString(16).padStart(2, '0') + s.slice(1);
    const encodedPair = `${pctEncodeFirst(client.client_id)}:${pctEncodeFirst(client.client_secret)}`;
    const basicHeader = 'Basic ' + Buffer.from(encodedPair, 'utf8').toString('base64');

    const tokForm = new URLSearchParams({
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
      code,
      code_verifier: verifier
    });
    const tokRes = await fetch(`${app.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: basicHeader
      },
      body: tokForm.toString()
    });
    assert.equal(tokRes.status, 200, `Expected 200 for URL-encoded Basic Auth, got ${tokRes.status}`);
    const token = await tokRes.json();
    assert.ok(token.access_token);
  });

  it('[#6] exposes WWW-Authenticate and MCP-Protocol-Version in CORS headers on /mcp', async (t) => {
    const app = await startTestServer(t);

    const res = await fetch(`${app.baseUrl}/mcp`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://claude.ai' }
    });
    assert.equal(res.status, 204);
    const expose = res.headers.get('access-control-expose-headers') || '';
    const allow = res.headers.get('access-control-allow-headers') || '';
    assert.match(expose, /\bWWW-Authenticate\b/, `Expected WWW-Authenticate in Access-Control-Expose-Headers, got: ${expose}`);
    assert.match(expose, /\bMCP-Protocol-Version\b/, `Expected MCP-Protocol-Version in Access-Control-Expose-Headers, got: ${expose}`);
    assert.match(allow, /\bMCP-Protocol-Version\b/, `Expected MCP-Protocol-Version in Access-Control-Allow-Headers, got: ${allow}`);
  });

  it('[#7] normalizes explicit :443/:80 ports in hostAllowed and tunnel matchRequestProvider (plus X-Forwarded-Host and *.ts.net)', (t) => {
    assert.equal(
      hostAllowed({ headers: { host: 'demo.tail123.ts.net:443' } }, 9494, ['https://demo.tail123.ts.net']),
      true,
      'hostAllowed must match https host with explicit :443 port'
    );
    assert.equal(
      hostAllowed({ headers: { host: 'demo.example.com:80' } }, 9494, ['http://demo.example.com']),
      true,
      'hostAllowed must match http host with explicit :80 port'
    );
    assert.equal(
      hostAllowed({ headers: { host: 'evil.example.com:443' } }, 9494, ['https://demo.tail123.ts.net']),
      false,
      'hostAllowed must still reject unrelated hosts'
    );

    const homeDir = createTempDir(t, 'emcp-tun-host-');
    let cfg = {};
    const mgr = createTunnelManager({
      easyMcpHome: homeDir,
      pidFile: path.join(homeDir, 'tunnel.pid'),
      port: 9494,
      loadConfig: () => cfg,
      saveConfig: (p) => { cfg = { ...cfg, ...p }; },
      getProjectRoot: () => homeDir,
      realpathOrAncestor: (p) => p,
      getToken: () => 'tok_123456789012',
      getIncludeTokenInLink: () => false,
      pushServerLog: () => {},
      origConsoleWarn: () => {},
      origConsoleError: () => {},
      onStateChanged: () => {},
      env: {
        EASY_MCP_FUNNEL_URL: 'https://box.tail999.ts.net',
        EASY_MCP_CLOUDFLARE_URL: 'https://demo-cf.trycloudflare.com'
      }
    });
    t.after(() => mgr.stopTunnel());

    assert.equal(
      mgr.matchRequestProvider({ headers: { host: 'box.tail999.ts.net:443' } }),
      'funnel',
      'matchRequestProvider must match funnel URL with explicit :443'
    );
    assert.equal(
      mgr.matchRequestProvider({ headers: { host: '127.0.0.1:9494', 'x-forwarded-host': 'demo-cf.trycloudflare.com:443' } }),
      'cloudflare',
      'matchRequestProvider must inspect X-Forwarded-Host'
    );
    assert.equal(
      mgr.matchRequestProvider({ headers: { host: 'other.tailabc.ts.net:8443' } }),
      'funnel',
      'matchRequestProvider must fall back to *.ts.net detection for funnel'
    );
  });

  it('[#8] keeps unauthenticated DELETE /mcp cleanup retries quiet without tripping 429 rate limits or logging transport errors', async (t) => {
    const app = await startTestServer(t);

    for (let i = 0; i < 25; i++) {
      const res = await rawHttpRequest({
        port: app.port,
        method: 'DELETE',
        path: '/mcp',
        headers: { Host: `127.0.0.1:${app.port}` }
      });
      assert.equal(
        res.status,
        401,
        `Unauthenticated DELETE /mcp #${i + 1} should stay 401 (not 429 rate-limited), got ${res.status}`
      );
    }

    const dash = await app.admin('/api/dashboard');
    assert.equal(dash.status, 200);
    const errs = Array.isArray(dash.data.transportErrors) ? dash.data.transportErrors : [];
    assert.equal(
      errs.filter((e) => String(e.method || '').toUpperCase() === 'DELETE').length,
      0,
      'Unauthenticated DELETE /mcp should not flood transportErrors'
    );
  });

  it('[#9] permits inline data: SVG favicons in /oauth/authorize CSP header', async (t) => {
    const app = await startTestServer(t);
    const redirectUri = 'https://client.example.com/callback';

    const regRes = await fetch(`${app.baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'CSP Check Client',
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none'
      })
    });
    const client = await regRes.json();
    const { challenge } = pkcePair();
    const authUrl = new URL(`${app.baseUrl}/oauth/authorize`);
    authUrl.searchParams.set('client_id', client.client_id);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');

    const authRes = await fetch(authUrl);
    assert.equal(authRes.status, 200);
    const csp = authRes.headers.get('content-security-policy') || '';
    assert.match(csp, /img-src\s+data:/i, `Expected img-src data: in OAuth CSP, got: ${csp}`);
  });
});
