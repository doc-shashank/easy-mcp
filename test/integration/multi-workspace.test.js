'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { startTestServer } = require('../helpers/server');
const { createTempDir, writeFiles } = require('../helpers/workspace');
const { assertMcpToolOk, assertMcpToolError } = require('../helpers/assertions');

describe('multi-workspace routing, isolation, OAuth, dual tunnels, and folder-less workspaces (in-process)', () => {
  it('routes workspaces independently, enforces strict cross-workspace token & OAuth isolation, supports legacy SSE, rotation, folder-switch OAuth survival, and per-workspace revocation', async (t) => {
    const dirDefault = createTempDir(t, 'emcp-mw-def-');
    const dirB = createTempDir(t, 'emcp-mw-b-');
    const dirB2 = createTempDir(t, 'emcp-mw-b2-');
    const dirC = createTempDir(t, 'emcp-mw-c-');
    const dirExtra = createTempDir(t, 'emcp-mw-extra-');

    writeFiles(dirDefault, { 'default-only.txt': 'from-default\n' });
    writeFiles(dirB, { 'beta-only.txt': 'from-beta\n' });
    writeFiles(dirB2, { 'beta2-only.txt': 'from-beta-v2\n' });
    writeFiles(dirC, { 'gamma-only.txt': 'from-gamma\n' });
    writeFiles(dirExtra, { 'spec.md': 'shared-spec-content\n' });

    const app = await startTestServer(t, { projectRoot: dirDefault });

    // Create workspaces B and C, rename B, manage extra roots
    const createB = await app.admin('/api/workspaces/create', { method: 'POST', body: { name: 'Workspace B', path: dirB } });
    assert.equal(createB.status, 200);
    const wsBId = createB.data.workspace.id;
    let wsBToken = createB.data.workspace.workspaceToken;
    assert.match(wsBId, /^ws_[a-f0-9]{6}$/);
    assert.notEqual(wsBToken, app.masterToken);

    const createC = await app.admin('/api/workspaces/create', { method: 'POST', body: { name: 'Workspace C', path: dirC } });
    assert.equal(createC.status, 200);
    const wsCId = createC.data.workspace.id;
    const wsCToken = createC.data.workspace.workspaceToken;

    assert.equal((await app.admin('/api/workspaces/rename', { method: 'POST', body: { workspaceId: wsBId, name: 'Beta App' } })).data.name, 'Beta App');

    // Extra roots lifecycle: add -> update -> remove -> re-add
    assert.equal((await app.admin('/api/workspaces/roots/add', { method: 'POST', body: { workspaceId: wsBId, alias: 'specs', path: dirExtra, readOnly: true } })).data.extraRoots.length, 1);
    assert.equal((await app.admin('/api/workspaces/roots/update', { method: 'POST', body: { workspaceId: wsBId, alias: 'specs', readOnly: false } })).data.extraRoots[0].readOnly, false);
    assert.equal((await app.admin('/api/workspaces/roots/remove', { method: 'POST', body: { workspaceId: wsBId, alias: 'specs' } })).data.extraRoots.length, 0);
    assert.equal((await app.admin('/api/workspaces/roots/add', { method: 'POST', body: { workspaceId: wsBId, alias: 'specs', path: dirExtra, readOnly: true } })).data.extraRoots[0].readOnly, true);

    // Independent readOnly on B while default stays writable
    assert.equal((await app.admin('/api/settings', { method: 'POST', body: { workspaceId: wsBId, readOnly: true } })).status, 200);
    assert.equal((await app.admin('/api/dashboard?ws=default')).data.readOnly, false);
    const dashB = await app.admin(`/api/dashboard?ws=${wsBId}`);
    assert.equal(dashB.data.readOnly, true);
    assert.equal(dashB.data.workspaceName, 'Beta App');
    assert.equal(dashB.data.localPort, app.port);

    // MCP isolation: default reads default only, B reads B & @specs, URL-token route works
    assert.match(assertMcpToolOk(await app.mcp('tools/call', { name: 'read_files', arguments: { path: 'default-only.txt' } })), /from-default/);
    assertMcpToolError(await app.mcp('tools/call', { name: 'read_files', arguments: { path: 'beta-only.txt' } }));
    assertMcpToolOk(await app.mcp('tools/call', { name: 'write_files', arguments: { files: [{ path: 'def-write.txt', content: 'ok' }] } }));
    assert.equal(fs.readFileSync(path.join(dirDefault, 'def-write.txt'), 'utf8'), 'ok');

    const initB = await app.mcp('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'mw', version: '1.0' } }, { workspaceId: wsBId, bearer: wsBToken });
    assert.ok(initB.data.result.instructions.includes(path.resolve(dirB)));
    assert.match(initB.data.result.instructions, /@specs/);

    assert.match(assertMcpToolOk(await app.mcp('tools/call', { name: 'read_files', arguments: { path: 'beta-only.txt' } }, { workspaceId: wsBId, bearer: wsBToken })), /from-beta/);
    assert.match(assertMcpToolOk(await app.mcp('tools/call', { name: 'read_files', arguments: { path: '@specs/spec.md' } }, { workspaceId: wsBId, bearer: wsBToken })), /shared-spec-content/);

    const urlTokRes = await fetch(`${app.baseUrl}/w/${wsBId}/mcp/${wsBToken}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_files', arguments: { path: '@specs/spec.md' } } })
    });
    assert.equal(urlTokRes.status, 200);
    assert.match((await urlTokRes.json()).result.content[0].text, /shared-spec-content/);

    // B blocks writes while readOnly
    assertMcpToolError(await app.mcp('tools/call', { name: 'write_files', arguments: { files: [{ path: 'nope.txt', content: 'no' }] } }, { workspaceId: wsBId, bearer: wsBToken }));
    assert.equal(fs.existsSync(path.join(dirB, 'nope.txt')), false);

    // Legacy SSE on /w/<wsB>/sse
    const sse = await app.openSse(`/w/${wsBId}/sse`, { bearer: wsBToken });
    const ep = (await sse.nextEvent('endpoint')).data.trim();
    assert.match(ep, new RegExp(`^/w/${wsBId}/messages\\?token=[^&]+&sessionId=.+`));
    const ssePost = await fetch(`${app.baseUrl}${ep}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${wsBToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'read_files', arguments: { path: 'beta-only.txt' } } })
    });
    assert.equal(ssePost.status, 202);
    const sseMsg = await sse.nextEvent('message');
    assert.equal(sseMsg.json.id, 99);
    assert.match(sseMsg.json.result.content[0].text, /from-beta/);
    sse.close();

    // Unknown workspace -> 404; cross-workspace tokens -> 401
    assert.equal((await app.mcp('ping', {}, { workspaceId: 'ws_000000', bearer: wsBToken })).status, 404);
    assert.equal((await app.mcp('ping', {}, { workspaceId: wsBId, bearer: app.masterToken })).status, 401);
    assert.equal((await app.mcp('ping', {}, { workspaceId: 'default', bearer: wsBToken })).status, 401);
    assert.equal((await app.mcp('ping', {}, { workspaceId: wsCId, bearer: wsBToken })).status, 401);

    // Token rotation invalidates old token only
    const oldToken = wsBToken;
    const rot = await app.admin('/api/workspaces/rotate-token', { method: 'POST', body: { workspaceId: wsBId } });
    wsBToken = rot.data.token;
    assert.equal((await app.mcp('ping', {}, { workspaceId: wsBId, bearer: oldToken })).status, 401);
    assert.equal((await app.mcp('ping', {}, { workspaceId: wsBId, bearer: wsBToken })).status, 200);
    assert.equal((await app.mcp('ping', {})).status, 200);

    // Workspace-scoped OAuth 2.1 discovery, cross-tab pending approval, isolation, folder switch survival, and revocation
    const unauthB = await app.mcp('ping', {}, { workspaceId: wsBId, bearer: null });
    assert.equal(unauthB.status, 401);
    assert.ok((unauthB.headers.get('www-authenticate') || '').includes(`/.well-known/oauth-protected-resource/w/${wsBId}/mcp`));

    const oauthB = await app.obtainOAuthToken({
      workspaceId: wsBId,
      scope: 'mcp',
      onBeforeApprove: async ({ reqId }) => {
        const d = await app.admin('/api/dashboard?ws=default');
        const pending = d.data.allPendingOAuthRequests.find(p => p.reqId === reqId);
        assert.ok(pending);
        assert.equal(pending.workspaceId, wsBId);
      }
    });
    assert.match(assertMcpToolOk(await app.mcp('tools/call', { name: 'read_files', arguments: { path: 'beta-only.txt' } }, { workspaceId: wsBId, bearer: oauthB.token.access_token })), /from-beta/);
    assert.equal((await app.mcp('ping', {}, { workspaceId: 'default', bearer: oauthB.token.access_token })).status, 401);
    assert.equal((await app.mcp('ping', {}, { workspaceId: wsCId, bearer: oauthB.token.access_token })).status, 401);

    const oauthDef = await app.obtainOAuthToken({ workspaceId: 'default', scope: 'mcp' });
    const oauthC = await app.obtainOAuthToken({ workspaceId: wsCId, scope: 'mcp' });

    // Folder switch preserves OAuth token
    assert.equal((await app.admin('/api/set-project', { method: 'POST', body: { workspaceId: wsBId, path: dirB2 } })).status, 200);
    assert.match(assertMcpToolOk(await app.mcp('tools/call', { name: 'read_files', arguments: { path: 'beta2-only.txt' } }, { workspaceId: wsBId, bearer: oauthB.token.access_token })), /from-beta-v2/);

    // Scoped revocation & workspace deletion
    assert.equal((await app.admin('/api/revoke-oauth-client', { method: 'POST', body: { clientId: oauthC.client.client_id, workspaceId: 'default' } })).status, 404);
    assert.equal((await app.admin('/api/revoke-oauth', { method: 'POST', body: { workspaceId: wsCId } })).status, 200);
    assert.equal((await app.mcp('ping', {}, { workspaceId: wsCId, bearer: oauthC.token.access_token })).status, 401);
    assert.equal((await app.mcp('ping', {}, { workspaceId: 'default', bearer: oauthDef.token.access_token })).status, 200);

    assert.equal((await app.admin('/api/workspaces/delete', { method: 'POST', body: { workspaceId: wsCId } })).status, 200);
    assert.equal((await app.mcp('ping', {}, { workspaceId: wsCId, bearer: wsCToken })).status, 404);
  });

  it('blocks tunneled requests to local-only workspaces and routes dual Cloudflare + Tailscale Funnel workspaces by Host', async (t) => {
    const dirCf = createTempDir(t, 'emcp-dual-cf-');
    const dirTs = createTempDir(t, 'emcp-dual-ts-');
    const dirLocal = createTempDir(t, 'emcp-dual-local-');

    const cfOrigin = 'https://cf-demo.trycloudflare.com';
    const tsOrigin = 'https://box.tailnet.ts.net';

    const app = await startTestServer(t, {
      projectRoot: dirCf,
      noTunnel: false,
      tunnelMode: 'cloudflare',
      cloudflareUrl: cfOrigin,
      funnelUrl: tsOrigin
    });

    const tsWs = (await app.admin('/api/workspaces/create', {
      method: 'POST',
      body: { name: 'Tailscale App', path: dirTs, tunnelMode: 'funnel', includeTokenInLink: false }
    })).data.workspace;
    const localWs = (await app.admin('/api/workspaces/create', {
      method: 'POST',
      body: { name: 'Local Vault', path: dirLocal, tunnelMode: 'none', includeTokenInLink: true }
    })).data.workspace;

    // Enable Tailscale Funnel globally via Landing Page global tunnel API (workspace creation no longer mutates global tunnels)
    const enableFunnel = await app.admin('/api/tunnels/set', {
      method: 'POST',
      body: { provider: 'funnel', enabled: true }
    });
    assert.equal(enableFunnel.status, 200);
    assert.equal(enableFunnel.data.success, true);

    // Dashboard exposure metadata (Default Workspace now uses /w/ws_default/mcp)
    const dashCf = (await app.admin('/api/dashboard?ws=default')).data;
    assert.equal(dashCf.tunnelMode, 'both');
    assert.deepEqual(dashCf.activeTunnels.sort(), ['cloudflare', 'funnel']);
    assert.equal(dashCf.mcpBaseUrl, `${cfOrigin}/w/ws_default/mcp`);
    assert.equal(dashCf.tunnels.cloudflare.url, cfOrigin);
    assert.equal(dashCf.tunnels.funnel.url, tsOrigin);

    const dashTs = (await app.admin(`/api/dashboard?ws=${tsWs.id}`)).data;
    assert.equal(dashTs.mcpBaseUrl, `${tsOrigin}/w/${tsWs.id}/mcp`);

    const dashLocal = (await app.admin(`/api/dashboard?ws=${localWs.id}`)).data;
    assert.equal(dashLocal.tunnelExposed, false);
    assert.equal(dashLocal.mcpBaseUrl, null);
    assert.equal(dashLocal.includeTokenInLink, true);

    // Local loopback reaches local-only workspace, but forwarded request is 403 fail-closed
    assert.equal((await app.mcp('ping', {}, { workspaceId: localWs.id, bearer: localWs.workspaceToken })).status, 200);
    assert.equal((await app.mcp('ping', {}, { workspaceId: localWs.id, bearer: localWs.workspaceToken, headers: { 'X-Forwarded-For': '203.0.113.10' } })).status, 403);

    // Host-matched routing: Cloudflare host reaches default (/w/ws_default/mcp AND legacy /mcp) only; Tailscale host reaches tsWs only; unknown host 403
    const pingBody = { jsonrpc: '2.0', id: 1, method: 'ping', params: {} };
    assert.equal((await app.rawHttp({ method: 'POST', path: '/w/ws_default/mcp', headers: { Host: 'cf-demo.trycloudflare.com', 'Content-Type': 'application/json', Authorization: `Bearer ${dashCf.workspaceToken}` }, body: pingBody })).status, 200);
    assert.equal((await app.rawHttp({ method: 'POST', path: '/mcp', headers: { Host: 'cf-demo.trycloudflare.com', 'Content-Type': 'application/json', Authorization: `Bearer ${app.masterToken}` }, body: pingBody })).status, 200);
    assert.equal((await app.rawHttp({ method: 'POST', path: `/w/${tsWs.id}/mcp`, headers: { Host: 'cf-demo.trycloudflare.com', 'Content-Type': 'application/json', Authorization: `Bearer ${tsWs.workspaceToken}` }, body: pingBody })).status, 403);
    assert.equal((await app.rawHttp({ method: 'POST', path: `/w/${localWs.id}/mcp`, headers: { Host: 'cf-demo.trycloudflare.com', 'Content-Type': 'application/json', Authorization: `Bearer ${localWs.workspaceToken}` }, body: pingBody })).status, 403);

    assert.equal((await app.rawHttp({ method: 'POST', path: `/w/${tsWs.id}/mcp`, headers: { Host: 'box.tailnet.ts.net', 'Content-Type': 'application/json', Authorization: `Bearer ${tsWs.workspaceToken}` }, body: pingBody })).status, 200);
    assert.equal((await app.rawHttp({ method: 'POST', path: '/w/ws_default/mcp', headers: { Host: 'box.tailnet.ts.net', 'Content-Type': 'application/json', Authorization: `Bearer ${dashCf.workspaceToken}` }, body: pingBody })).status, 403);
    assert.equal((await app.rawHttp({ method: 'POST', path: '/mcp', headers: { Host: 'box.tailnet.ts.net', 'Content-Type': 'application/json', Authorization: `Bearer ${app.masterToken}` }, body: pingBody })).status, 403);
    assert.equal((await app.rawHttp({ method: 'GET', path: '/.well-known/oauth-protected-resource', headers: { Host: 'evil.example.com' } })).status, 403);

    // Host-matched OAuth discovery origins (both /w/ws_default/mcp and legacy /mcp alias)
    const cfWsDefPr = await app.rawHttp({ method: 'GET', path: '/.well-known/oauth-protected-resource/w/ws_default/mcp', headers: { Host: 'cf-demo.trycloudflare.com' } });
    assert.equal(cfWsDefPr.status, 200);
    assert.equal(cfWsDefPr.json.resource, `${cfOrigin}/w/ws_default/mcp`);
    assert.deepEqual(cfWsDefPr.json.authorization_servers, [`${cfOrigin}/w/ws_default`]);
    const cfWsDefAs = await app.rawHttp({ method: 'GET', path: '/w/ws_default/.well-known/oauth-authorization-server', headers: { Host: 'cf-demo.trycloudflare.com' } });
    assert.equal(cfWsDefAs.status, 200);
    assert.equal(cfWsDefAs.json.issuer, `${cfOrigin}/w/ws_default`);

    const cfPr = await app.rawHttp({ method: 'GET', path: '/.well-known/oauth-protected-resource', headers: { Host: 'cf-demo.trycloudflare.com' } });
    assert.equal(cfPr.json.resource, `${cfOrigin}/mcp`);
    const tsPr = await app.rawHttp({ method: 'GET', path: `/.well-known/oauth-protected-resource/w/${tsWs.id}/mcp`, headers: { Host: 'box.tailnet.ts.net' } });
    assert.equal(tsPr.json.resource, `${tsOrigin}/w/${tsWs.id}/mcp`);
  });

  it('blocks all tools on folder-less workspaces and promotes/demotes folders via /api/workspaces/folders/add|remove', async (t) => {
    const dirOne = createTempDir(t, 'emcp-fl-one-');
    const dirTwo = createTempDir(t, 'emcp-fl-two-');
    writeFiles(dirOne, { 'one.txt': 'folder-one\n' });
    writeFiles(dirTwo, { 'two.txt': 'folder-two\n' });

    const app = await startTestServer(t);
    const created = (await app.admin('/api/workspaces/create', { method: 'POST', body: { name: 'Blank WS', path: '' } })).data.workspace;
    assert.equal(created.primaryRoot, '');
    assert.deepEqual(created.folders, []);

    const init = await app.mcp('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fl', version: '1.0' } }, { workspaceId: created.id, bearer: created.workspaceToken });
    assert.match(init.data.result.instructions, /No active folder is currently set/i);

    for (const [tool, args] of [['read_files', { path: 'one.txt' }], ['list_directory', { path: '.' }], ['project_summary', {}], ['fetch_url', { url: 'https://example.com' }]]) {
      assertMcpToolError(
        await app.mcp('tools/call', { name: tool, arguments: args }, { workspaceId: created.id, bearer: created.workspaceToken }),
        /No active folder is set/i
      );
    }

    assert.deepEqual((await app.mcp('resources/list', {}, { workspaceId: created.id, bearer: created.workspaceToken })).data.result.resources, []);

    // Add 1st folder -> primaryRoot; 2nd -> extraRoot; duplicate -> 400
    const add1 = await app.admin('/api/workspaces/folders/add', { method: 'POST', body: { workspaceId: created.id, path: dirOne } });
    assert.equal(add1.data.project, path.resolve(dirOne));
    const add2 = await app.admin('/api/workspaces/folders/add', { method: 'POST', body: { workspaceId: created.id, path: dirTwo } });
    assert.equal(add2.data.folders.length, 2);
    assert.equal((await app.admin('/api/workspaces/folders/add', { method: 'POST', body: { workspaceId: created.id, path: dirOne } })).status, 400);

    assert.match(assertMcpToolOk(await app.mcp('tools/call', { name: 'read_files', arguments: { path: 'one.txt' } }, { workspaceId: created.id, bearer: created.workspaceToken })), /folder-one/);

    // Remove index 0 -> promotes dirTwo to primaryRoot
    const rem0 = await app.admin('/api/workspaces/folders/remove', { method: 'POST', body: { workspaceId: created.id, index: 0 } });
    assert.equal(rem0.data.project, path.resolve(dirTwo));
    assert.match(assertMcpToolOk(await app.mcp('tools/call', { name: 'read_files', arguments: { path: 'two.txt' } }, { workspaceId: created.id, bearer: created.workspaceToken })), /folder-two/);

    // Remove last folder -> back to folder-less, tools blocked again
    assert.equal((await app.admin('/api/workspaces/folders/remove', { method: 'POST', body: { workspaceId: created.id, index: 0 } })).data.project, '');
    assertMcpToolError(await app.mcp('tools/call', { name: 'read_files', arguments: { path: 'two.txt' } }, { workspaceId: created.id, bearer: created.workspaceToken }), /No active folder is set/i);
  });

  it('refreshes rootMissing across all workspace summaries and requires a live URL for tunnelExposed', async (t) => {
    const dirDefault = createTempDir(t, 'emcp-rm-def-');
    const dirEphemeral = createTempDir(t, 'emcp-rm-eph-');
    const app = await startTestServer(t, { projectRoot: dirDefault });

    const created = (await app.admin('/api/workspaces/create', {
      method: 'POST',
      body: { name: 'Ephemeral WS', path: dirEphemeral, tunnelMode: 'none' }
    })).data.workspace;

    // Delete the non-selected workspace directory on disk while viewing default workspace
    fs.rmSync(dirEphemeral, { recursive: true, force: true });

    // Bug #12: /api/dashboard for default workspace must still report rootMissing: true for Ephemeral WS
    const dashDef = (await app.admin('/api/dashboard?ws=default')).data;
    const ephSummary = dashDef.workspaces.find(w => w.id === created.id);
    assert.ok(ephSummary);
    assert.equal(ephSummary.rootMissing, true);

    // Bug #44: serverStartedAt stays identical across workspaces while startedAt may differ
    const dashEph = (await app.admin(`/api/dashboard?ws=${created.id}`)).data;
    assert.equal(dashEph.serverStartedAt, dashDef.serverStartedAt);

    // Bug #11: tunnelExposed must be false when no active URL exists
    assert.equal(dashDef.tunnelExposed, false);
    assert.equal(ephSummary.tunnelExposed, false);
  });

  it('rejects empty set-project paths, notes primaryReadOnly in initialize, and respects CLI --no-tunnel overrides', async (t) => {
    const homeDir = createTempDir(t, 'emcp-tun-cli-home-');
    const defDir = createTempDir(t, 'emcp-tun-cli-def-');
    const roDir = createTempDir(t, 'emcp-tun-cli-ro-');
    const rwDir = createTempDir(t, 'emcp-tun-cli-rw-');
    writeFiles(roDir, { 'r.txt': 'read-only\n' });
    writeFiles(rwDir, { 'w.txt': 'writable\n' });

    // First boot persists cloudflare on default and on a secondary workspace
    const app1 = await startTestServer(t, { easyMcpHome: homeDir, projectRoot: defDir, noTunnel: false, tunnelMode: 'cloudflare', cloudflareUrl: 'https://boot1.trycloudflare.com' });
    const dashDef1 = (await app1.admin('/api/dashboard?ws=default')).data;
    assert.equal(dashDef1.workspaceTunnelMode, 'cloudflare');
    const wsCf = (await app1.admin('/api/workspaces/create', {
      method: 'POST',
      body: { name: 'CF Persisted', path: rwDir, tunnelMode: 'cloudflare' }
    })).data.workspace;

    // Empty/whitespace path in /api/set-project returns 400
    assert.equal((await app1.admin('/api/set-project', { method: 'POST', body: { path: '' } })).status, 400);
    assert.equal((await app1.admin('/api/set-project', { method: 'POST', body: { path: '   ' } })).status, 400);

    // Promoted primaryReadOnly + writable extra root reports primaryReadOnly in initialize instructions
    const wsMixed = (await app1.admin('/api/workspaces/create', {
      method: 'POST',
      body: {
        name: 'Mixed RO',
        path: '',
        extraRoots: [
          { alias: 'ro', path: roDir, readOnly: true },
          { alias: 'rw', path: rwDir, readOnly: false }
        ]
      }
    })).data.workspace;
    const initMixed = await app1.mcp('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'm', version: '1.0' } }, { workspaceId: wsMixed.id, bearer: wsMixed.workspaceToken });
    assert.match(initMixed.data.result.instructions, /Primary project folder is read-only/i);

    await app1.srv.close();

    // Second boot with CLI --no-tunnel overrides saved default tunnelMode and flags noTunnelBoot for non-default CF workspace
    const app2 = await startTestServer(t, { easyMcpHome: homeDir, projectRoot: defDir, argv: ['--no-tunnel'], noTunnel: false, tunnelMode: undefined });
    const dashDef2 = (await app2.admin('/api/dashboard?ws=default')).data;
    assert.equal(dashDef2.workspaceTunnelMode, 'none');
    assert.equal(dashDef2.noTunnelBoot, true);

    const dashCf2 = (await app2.admin(`/api/dashboard?ws=${wsCf.id}`)).data;
    assert.equal(dashCf2.noTunnelBoot, true);
    assert.equal(dashCf2.tunnelExposed, false);
    assert.match(String(dashCf2.tunnelError || ''), /disabled at startup/i);
    assert.equal(dashCf2.tunnelErrorSeverity, 'warn');
  });
});
