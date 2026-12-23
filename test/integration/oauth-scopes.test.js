'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { startTestServer, pkcePair } = require('../helpers/server');
const { assertMcpToolOk, assertMcpToolError } = require('../helpers/assertions');

describe('OAuth 2.1 scopes, discovery, SSE scope binding, dashboard gating, and rate limits (in-process)', () => {
  it('gates dashboard routes over tunnel headers and publishes consistent 4-tier discovery metadata', async (t) => {
    const app = await startTestServer(t, { enableShell: true });

    for (const [assetPath, mimeRe] of [
      ['/', /text\/html/],
      ['/dashboard/style.css', /text\/css/],
      ['/dashboard/app.js', /javascript/],
      ['/dashboard/js/core/state.js', /javascript/]
    ]) {
      const okRes = await fetch(`${app.baseUrl}${assetPath}`);
      assert.equal(okRes.status, 200);
      assert.match(okRes.headers.get('content-type') || '', mimeRe);

      const blocked = await fetch(`${app.baseUrl}${assetPath}`, { headers: { 'cf-connecting-ip': '203.0.113.5' } });
      assert.equal(blocked.status, 404, `${assetPath} must return 404 over tunnel headers`);
    }

    // Unlisted /dashboard/js/* paths are not in the startup allowlist
    for (const unlisted of ['/dashboard/js/manifest.js', '/dashboard/js/nonexistent.js']) {
      const res = await fetch(`${app.baseUrl}${unlisted}`);
      assert.notEqual(res.status, 200, `${unlisted} must not be served`);
    }

    const expectedScopes = ['mcp', 'mcp:read', 'mcp:write', 'mcp:shell'];
    for (const wk of [
      '/.well-known/oauth-authorization-server',
      '/.well-known/openid-configuration',
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp'
    ]) {
      const r = await fetch(`${app.baseUrl}${wk}`);
      assert.equal(r.status, 200);
      const meta = await r.json();
      assert.deepEqual(meta.scopes_supported, expectedScopes);
      if (wk.includes('oauth-protected-resource')) {
        assert.match(String(meta.resource_name || ''), /^Easy MCP v\d+\.\d+\.\d+/);
      }
    }
  });

  it('enforces mcp:read scope across MCP, /call, batch fail-fast, SSE transports, and rejects refresh escalation', async (t) => {
    const app = await startTestServer(t, {
      enableShell: true,
      files: { 'hello.txt': 'world\n' }
    });

    const readGrant = await app.obtainOAuthToken({
      scope: 'mcp:read',
      onBeforeApprove: async ({ reqId }) => {
        const dash = await app.admin('/api/dashboard');
        const pending = dash.data.pendingOAuthRequests.find(p => p.reqId === reqId);
        assert.ok(pending);
        assert.equal(pending.scope, 'mcp:read');
      }
    });
    assert.equal(readGrant.token.scope, 'mcp:read');

    // Invalid scope rejected at /oauth/authorize
    const badAuth = new URL(`${app.baseUrl}/oauth/authorize`);
    badAuth.searchParams.set('client_id', readGrant.client.client_id);
    badAuth.searchParams.set('redirect_uri', 'https://client.example.com/callback');
    badAuth.searchParams.set('response_type', 'code');
    badAuth.searchParams.set('code_challenge', 'abc123');
    badAuth.searchParams.set('code_challenge_method', 'S256');
    badAuth.searchParams.set('scope', 'mcp:admin');
    const badAuthRes = await fetch(badAuth);
    assert.equal(badAuthRes.status, 400);
    assert.equal((await badAuthRes.json()).error, 'invalid_scope');

    // tools/list only includes read-accessible tools
    const listRes = await app.mcp('tools/list', {}, { bearer: readGrant.token.access_token });
    const names = new Set(listRes.data.result.tools.map(x => x.name));
    assert.equal(names.has('read_files'), true);
    assert.equal(names.has('batch'), true);
    assert.equal(names.has('write_files'), false);
    assert.equal(names.has('execute_command'), false);

    // Pure-read batch succeeds
    const readBatchOk = await app.mcp('tools/call', {
      name: 'batch',
      arguments: { calls: [{ tool: 'read_files', arguments: { path: 'hello.txt' } }, { tool: 'list_directory', arguments: { path: '.' } }] }
    }, { bearer: readGrant.token.access_token });
    assertMcpToolOk(readBatchOk);

    // Batch with write fails fast with 403 insufficient_scope on /call without writing
    const batchWriteDeny = await app.callTool('batch', {
      calls: [
        { tool: 'read_files', arguments: { path: 'hello.txt' } },
        { tool: 'write_files', arguments: { files: [{ path: 'nope.txt', content: 'x' }] } }
      ]
    }, { bearer: readGrant.token.access_token });
    assert.equal(batchWriteDeny.status, 403);
    assert.match(batchWriteDeny.headers.get('www-authenticate') || '', /insufficient_scope.*scope="mcp:write"/);
    assert.equal(fs.existsSync(path.join(app.workDir, 'nope.txt')), false);

    // background_job start/stop denied
    assertMcpToolError(
      await app.mcp('tools/call', { name: 'background_job', arguments: { action: 'start', command: 'echo hi' } }, { bearer: readGrant.token.access_token }),
      /Insufficient OAuth scope/
    );
    assertMcpToolError(
      await app.mcp('tools/call', { name: 'background_job', arguments: { action: 'stop', id: 'job#1' } }, { bearer: readGrant.token.access_token }),
      /Insufficient OAuth scope/
    );

    // Legacy SSE & Streamable SSE sessions stay bound to mcp:read
    const legacySse = await app.openSse('/sse', { bearer: readGrant.token.access_token });
    const legacyEp = await legacySse.nextEvent('endpoint');
    const legacyPost = await fetch(`${app.baseUrl}${legacyEp.data.trim()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'write_files', arguments: { files: [{ path: 'sse_nope.txt', content: 'x' }] } } })
    });
    assert.equal(legacyPost.status, 202);
    const legacyMsg = await legacySse.nextEvent('message');
    assert.equal(legacyMsg.json.result.isError, true);
    assert.equal(fs.existsSync(path.join(app.workDir, 'sse_nope.txt')), false);

    const streamSse = await app.openSse('/mcp', { bearer: readGrant.token.access_token });
    const streamEp = await streamSse.nextEvent('endpoint');
    const streamPost = await fetch(streamEp.data.trim(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'execute_command', arguments: { command: 'echo hi' } } })
    });
    assert.equal(streamPost.status, 200);
    assert.equal((await streamPost.json()).result.isError, true);

    // Refresh escalation rejected
    for (const escScope of ['mcp:write', 'mcp:shell', 'mcp']) {
      const rf = await fetch(`${app.baseUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: readGrant.client.client_id,
          refresh_token: readGrant.token.refresh_token,
          scope: escScope
        }).toString()
      });
      assert.equal(rf.status, 400);
      assert.equal((await rf.json()).error, 'invalid_scope');
    }
  });

  it('enforces mcp:write, mcp:shell, default mcp scopes, and scope narrowing via refresh_token', async (t) => {
    const app = await startTestServer(t, {
      enableShell: true,
      files: { 'hello.txt': 'world\n', '.git/config': '[core]\n' }
    });

    // mcp:write allows writes, blocks shell & .git internals
    const writeGrant = await app.obtainOAuthToken({ scope: 'mcp:write' });
    assertMcpToolOk(await app.mcp('tools/call', { name: 'write_files', arguments: { files: [{ path: 'created.txt', content: 'ok\n' }] } }, { bearer: writeGrant.token.access_token }));

    const writeBatchShell = await app.callTool('batch', {
      calls: [
        { tool: 'write_files', arguments: { files: [{ path: 'never.txt', content: 'x' }] } },
        { tool: 'execute_command', arguments: { command: 'echo no' } }
      ]
    }, { bearer: writeGrant.token.access_token });
    assert.equal(writeBatchShell.status, 403);
    assert.match(writeBatchShell.headers.get('www-authenticate') || '', /scope="mcp:shell"/);
    assert.equal(fs.existsSync(path.join(app.workDir, 'never.txt')), false);

    assertMcpToolError(
      await app.mcp('tools/call', { name: 'write_files', arguments: { files: [{ path: '.git/config', content: 'evil' }] } }, { bearer: writeGrant.token.access_token }),
      /git internals/i
    );

    // Narrow mcp:write -> mcp:read via refresh_token
    const narrowedRes = await fetch(`${app.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: writeGrant.client.client_id,
        refresh_token: writeGrant.token.refresh_token,
        scope: 'mcp:read'
      }).toString()
    });
    assert.equal(narrowedRes.status, 200);
    const narrowed = await narrowedRes.json();
    assert.equal(narrowed.scope, 'mcp:read');
    assertMcpToolError(await app.mcp('tools/call', { name: 'write_files', arguments: { files: [{ path: 'after.txt', content: 'no' }] } }, { bearer: narrowed.access_token }));

    // mcp:shell allows shell, denies file read
    const shellGrant = await app.obtainOAuthToken({ scope: 'mcp:shell' });
    const shellOut = assertMcpToolOk(await app.mcp('tools/call', { name: 'execute_command', arguments: { command: 'echo shell_ok' } }, { bearer: shellGrant.token.access_token }));
    assert.match(shellOut, /shell_ok/);

    const shellReadDeny = await app.callTool('read_files', { path: 'hello.txt' }, { bearer: shellGrant.token.access_token });
    assert.equal(shellReadDeny.status, 403);
    assert.match(shellReadDeny.headers.get('www-authenticate') || '', /scope="mcp:read"/);

    // Omitted scope defaults to full mcp
    const fullGrant = await app.obtainOAuthToken({ scope: undefined });
    assert.equal(fullGrant.token.scope, 'mcp');
    assertMcpToolOk(await app.mcp('tools/call', { name: 'execute_command', arguments: { command: 'echo full_ok' } }, { bearer: fullGrant.token.access_token }));
  });

  it('enforces rate limiting on /oauth/token and /mcp bearer failures, and isolates discovery probes from transportErrors', async (t) => {
    const app = await startTestServer(t, { enableShell: true });
    const fullGrant = await app.obtainOAuthToken({ scope: undefined });

    // Discovery probes return 401 with WWW-Authenticate and do NOT pollute transportErrors
    for (const method of ['POST', 'GET', 'HEAD']) {
      const probe = await fetch(`${app.baseUrl}/mcp`, { method, headers: { 'X-Forwarded-For': '198.51.100.20' } });
      assert.equal(probe.status, 401);
      assert.ok(probe.headers.get('www-authenticate'));
    }
    const authedHead = await fetch(`${app.baseUrl}/mcp`, { method: 'HEAD', headers: { Authorization: `Bearer ${fullGrant.token.access_token}` } });
    assert.equal(authedHead.status, 200);
    assert.equal((await app.admin('/api/dashboard')).data.transportErrors.length, 0);

    // Forged Bearer DOES record a transportError
    const badBearer = await fetch(`${app.baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: 'Bearer forged_invalid_token_xyz', 'X-Forwarded-For': '198.51.100.21' }
    });
    assert.equal(badBearer.status, 401);
    assert.ok((await app.admin('/api/dashboard')).data.transportErrors.some(e => e.status === 401 && e.path === '/mcp'));

    // /oauth/token repeated failures -> 429 + Retry-After
    let token429 = null;
    for (let i = 0; i < 20; i++) {
      const r = await fetch(`${app.baseUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': '198.51.100.10' },
        body: 'grant_type=authorization_code&client_id=bad&code=bad&redirect_uri=https://x/cb&code_verifier=v'
      });
      if (r.status === 429) { token429 = r; break; }
    }
    assert.ok(token429);
    assert.ok(Number(token429.headers.get('retry-after')) >= 1);

    // /mcp repeated bearer failures -> 429 + Retry-After
    let mcp429 = null;
    for (let i = 0; i < 25; i++) {
      const r = await fetch(`${app.baseUrl}/mcp`, {
        method: 'POST',
        headers: { Authorization: 'Bearer invalid_token', 'X-Forwarded-For': '198.51.100.20' }
      });
      if (r.status === 429) { mcp429 = r; break; }
    }
    assert.ok(mcp429);
    assert.ok(Number(mcp429.headers.get('retry-after')) >= 1);
  });

  it('pushes /api/events SSE dirty event with "oauth" when fallback POST /oauth/authorize approves a request', async (t) => {
    const app = await startTestServer(t);
    const sse = await app.openSse('/api/events', { headers: { 'X-Easy-Mcp-Admin': app.adminSecret } });
    await sse.nextEvent('ready');

    const reg = await fetch(`${app.baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Fallback Form Client',
        redirect_uris: ['https://client.example.com/cb'],
        token_endpoint_auth_method: 'none'
      })
    });
    assert.equal(reg.status, 201);
    const client = await reg.json();
    const { challenge } = pkcePair();
    const authUrl = new URL(`${app.baseUrl}/oauth/authorize`);
    authUrl.searchParams.set('client_id', client.client_id);
    authUrl.searchParams.set('redirect_uri', 'https://client.example.com/cb');
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('scope', 'mcp:read');
    const authHtml = await (await fetch(authUrl)).text();
    const reqId = authHtml.match(/name="req_id" value="([^"]+)"/)?.[1];
    assert.ok(reqId);

    // Drain initial dirty event from GET /oauth/authorize
    const firstDirty = await sse.nextEvent('dirty', 3000);
    assert.ok(firstDirty.json?.reasons?.includes('oauth'));

    // Submit fallback token form -> must emit another SSE dirty event with "oauth"
    const postRes = await fetch(`${app.baseUrl}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ req_id: reqId, decision: 'approve', token: app.masterToken }).toString()
    });
    assert.equal(postRes.status, 302);

    const postDirty = await sse.nextEvent('dirty', 3000);
    assert.ok(postDirty.json?.reasons?.includes('oauth'));
  });

  it('closes active OAuth /sse and /mcp streams, invalidates sseTokens on revocation, and sends CORS headers on /oauth/* routes', async (t) => {
    const app = await startTestServer(t, { files: { 'a.txt': 'ok\n' } });
    const ws2 = (await app.admin('/api/workspaces/create', {
      method: 'POST',
      body: { name: 'OAuth CORS WS', path: app.workDir }
    })).data.workspace;

    // CORS preflight & POST responses on root and workspace-scoped /oauth/* routes
    for (const p of ['/oauth/register', '/oauth/token', `/w/${ws2.id}/oauth/token`]) {
      const opt = await fetch(`${app.baseUrl}${p}`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://client.example.com', 'Access-Control-Request-Method': 'POST' }
      });
      assert.equal(opt.status, 204);
      assert.equal(opt.headers.get('access-control-allow-origin'), '*');
    }
    const regCors = await fetch(`${app.baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://client.example.com' },
      body: JSON.stringify({
        client_name: 'CORS Check',
        redirect_uris: ['https://client.example.com/cb'],
        token_endpoint_auth_method: 'none'
      })
    });
    assert.equal(regCors.status, 201);
    assert.equal(regCors.headers.get('access-control-allow-origin'), '*');

    // Obtain two OAuth clients on default workspace
    const grantA = await app.obtainOAuthToken({ scope: 'mcp:read', clientName: 'Client A' });
    const grantB = await app.obtainOAuthToken({ scope: 'mcp:read', clientName: 'Client B' });

    // Open /sse with Client A and /mcp SSE with Client B
    const sseA = await app.openSse('/sse', { headers: { Authorization: `Bearer ${grantA.token.access_token}` } });
    const epA = await sseA.nextEvent('endpoint', 3000);
    assert.ok(epA && epA.data);
    const epUrlA = new URL(epA.data, app.baseUrl);
    const sseTokenA = epUrlA.searchParams.get('token');
    const sseSidA = epUrlA.searchParams.get('sessionId');
    assert.ok(sseTokenA && sseSidA);

    const initB = await app.mcp('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'B', version: '1.0' } }, { bearer: grantB.token.access_token });
    const sidB = initB.headers.get('mcp-session-id');
    assert.ok(sidB);
    const sseB = await app.openSse('/mcp', { headers: { Authorization: `Bearer ${grantB.token.access_token}`, 'Mcp-Session-Id': sidB } });
    const epB = await sseB.nextEvent('endpoint', 3000);
    const epUrlB = new URL(epB.data, app.baseUrl);
    const sseTokenB = epUrlB.searchParams.get('token');
    assert.ok(sseTokenB);

    // Revoke Client A only -> Client A's sseToken is immediately invalidated (401), Client B remains active
    const revA = await app.admin('/api/revoke-oauth-client', { method: 'POST', body: { clientId: grantA.client.client_id } });
    assert.equal(revA.status, 200);
    const afterRevA = await fetch(`${app.baseUrl}/messages?sessionId=${encodeURIComponent(sseSidA)}&token=${encodeURIComponent(sseTokenA)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} })
    });
    assert.equal(afterRevA.status, 401);

    // Client B still works with its sseToken
    const stillB = await fetch(`${app.baseUrl}/mcp?sessionId=${encodeURIComponent(sidB)}&token=${encodeURIComponent(sseTokenB)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sidB },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} })
    });
    assert.equal(stillB.status, 200);

    // Revoke workspace OAuth -> Client B's sseToken and mcpSession are immediately invalidated
    const revWs = await app.admin('/api/revoke-oauth', { method: 'POST', body: { workspaceId: 'default' } });
    assert.equal(revWs.status, 200);
    const afterRevB = await fetch(`${app.baseUrl}/mcp?sessionId=${encodeURIComponent(sidB)}&token=${encodeURIComponent(sseTokenB)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sidB },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping', params: {} })
    });
    assert.equal(afterRevB.status, 401);
    assert.equal(app.srv.workspaceManager.getDefaultWorkspace().sessions.hasSession(sidB), false);
  });
});
