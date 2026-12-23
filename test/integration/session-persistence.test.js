'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { startTestServer } = require('../helpers/server');
const { createTempDir } = require('../helpers/workspace');

describe('MCP session persistence across restarts (in-process)', () => {
  it('persists default workspace Streamable HTTP sessions across restart and rejects expired entries', async (t) => {
    const easyMcpHome = createTempDir(t, 'easymcp-sess-home-');
    const projectRoot = createTempDir(t, 'easymcp-sess-proj-');

    const app1 = await startTestServer(t, { easyMcpHome, projectRoot });
    const init = await app1.mcp('initialize', { protocolVersion: '2025-03-26' });
    assert.equal(init.status, 200);
    const sid = init.headers.get('mcp-session-id');
    assert.ok(sid && sid.length >= 16, 'expected Mcp-Session-Id from initialize');

    // Make one call so the session moves from probe TTL to full idle TTL
    const list1 = await app1.mcp('tools/list', {}, { sessionId: sid });
    assert.equal(list1.status, 200);

    await app1.srv.close();

    const sessFile = path.join(easyMcpHome, 'mcp-sessions.json');
    assert.equal(fs.existsSync(sessFile), true, 'expected mcp-sessions.json to exist after shutdown');

    // Inject an already-expired session (>8h idle) alongside the valid one
    const saved = JSON.parse(fs.readFileSync(sessFile, 'utf8'));
    const expiredSid = 'deadbeefdeadbeefdeadbeefdeadbeef';
    saved.workspaces.default[expiredSid] = {
      createdAt: Date.now() - 10 * 60 * 60 * 1000,
      lastActivity: Date.now() - 10 * 60 * 60 * 1000,
      calls: 3,
      authKind: 'token',
      clientId: null
    };
    fs.writeFileSync(sessFile, JSON.stringify(saved, null, 2), 'utf8');

    // Restart with the same easyMcpHome + projectRoot
    const app2 = await startTestServer(t, { easyMcpHome, projectRoot, token: app1.masterToken });

    const list2 = await app2.mcp('tools/list', {}, { sessionId: sid });
    assert.equal(list2.status, 200, 'persisted session should remain valid after server restart');

    const expiredRes = await app2.mcp('tools/list', {}, { sessionId: expiredSid });
    assert.equal(expiredRes.status, 404, 'expired persisted session should be pruned on load');
  });

  it('persists secondary workspace sessions scoped strictly to their workspace', async (t) => {
    const easyMcpHome = createTempDir(t, 'easymcp-ws-sess-home-');
    const projectRoot = createTempDir(t, 'easymcp-ws-sess-proj1-');
    const ws2Root = createTempDir(t, 'easymcp-ws-sess-proj2-');

    const app1 = await startTestServer(t, { easyMcpHome, projectRoot });
    const created = await app1.admin('/api/workspaces/create', {
      method: 'POST',
      body: { name: 'Secondary', path: ws2Root }
    });
    assert.equal(created.status, 200);
    const wsId = created.data.workspace.id;
    const wsToken = created.data.workspace.workspaceToken;

    const init2 = await fetch(`${app1.baseUrl}/w/${wsId}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${wsToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })
    });
    assert.equal(init2.status, 200);
    const wsSid = init2.headers.get('mcp-session-id');
    assert.ok(wsSid && wsSid.length >= 16);

    await app1.srv.close();

    const app2 = await startTestServer(t, { easyMcpHome, projectRoot, token: app1.masterToken });

    // Valid on its own workspace
    const okRes = await fetch(`${app2.baseUrl}/w/${wsId}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${wsToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'Mcp-Session-Id': wsSid
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} })
    });
    assert.equal(okRes.status, 200);

    // Must NOT leak into the default workspace
    const crossRes = await app2.mcp('ping', {}, { sessionId: wsSid });
    assert.equal(crossRes.status, 404);
  });

  it('clears persisted sessions on DELETE /mcp and Clear Sessions', async (t) => {
    const easyMcpHome = createTempDir(t, 'easymcp-clear-home-');
    const projectRoot = createTempDir(t, 'easymcp-clear-proj-');

    const app1 = await startTestServer(t, { easyMcpHome, projectRoot });
    const initA = await app1.mcp('initialize', { protocolVersion: '2025-03-26' });
    const sidA = initA.headers.get('mcp-session-id');
    const initB = await app1.mcp('initialize', { protocolVersion: '2025-03-26' });
    const sidB = initB.headers.get('mcp-session-id');

    // Explicit DELETE removes sidA
    const delRes = await fetch(`${app1.baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${app1.masterToken}`, 'Mcp-Session-Id': sidA }
    });
    assert.equal(delRes.status, 200);

    // Dashboard Clear Sessions removes sidB
    const clrRes = await app1.admin('/api/clear-sessions', { method: 'POST', body: {} });
    assert.equal(clrRes.status, 200);

    await app1.srv.close();

    const app2 = await startTestServer(t, { easyMcpHome, projectRoot, token: app1.masterToken });
    assert.equal((await app2.mcp('ping', {}, { sessionId: sidA })).status, 404);
    assert.equal((await app2.mcp('ping', {}, { sessionId: sidB })).status, 404);
  });
});
