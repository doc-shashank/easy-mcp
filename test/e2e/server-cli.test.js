'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, writeFiles } = require('../helpers/workspace');
const { spawnServerProcess } = require('../helpers/server');
const { writeCliFixtures } = require('../helpers/fixtures');

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitForPidExit(pid, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise(r => setTimeout(r, 50));
  }
  return !isPidAlive(pid);
}

describe('CLI server process E2E smoke tests', () => {
  it('boots via server.js entrypoint, binds port 0, serves dashboard and MCP, writes PID file, and shuts down cleanly', async (t) => {
    const homeDir = createTempDir(t, 'emcp-e2e-home-');
    const workDir = createTempDir(t, 'emcp-e2e-work-');
    writeFiles(workDir, { 'hello.txt': 'from-e2e-process\n' });

    const token = 'e2e_smoke_master_token_123456';
    const proc = await spawnServerProcess(t, {
      entry: 'server.js',
      args: [workDir, '--port', '0', '--no-tunnel'],
      env: {
        EASY_MCP_HOME: homeDir,
        EASY_MCP_TOKEN: token,
        EASY_MCP_TOKEN_EXPLICIT: '1',
        EASY_MCP_TUNNEL: 'none'
      }
    });

    const { baseUrl, port } = await proc.waitUntilListening();
    assert.ok(port > 0);

    // Dashboard serves HTML with injected version & admin secret
    const dashRes = await fetch(`${baseUrl}/`);
    assert.equal(dashRes.status, 200);
    const html = await dashRes.text();
    assert.equal(html.includes('__EASY_MCP_VERSION__'), false);
    assert.match(html, /<meta name="easy-mcp-admin" content="[a-f0-9]{64}">/);

    // PID file records live server PID
    const pidFile = path.join(homeDir, 'server.pid');
    assert.equal(fs.existsSync(pidFile), true);
    const pidRec = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
    assert.equal(pidRec.serverPid, proc.child.pid);

    // MCP tools/call works end-to-end over HTTP
    const rpcRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'hello.txt' } } })
    });
    assert.equal(rpcRes.status, 200);
    const rpcJson = await rpcRes.json();
    assert.equal(rpcJson.result.isError, false);
    assert.match(rpcJson.result.content[0].text, /from-e2e-process/);

    await proc.stop();
    assert.equal(await waitForPidExit(proc.child.pid), true);
  });

  it('terminates spawned child REPL processes when server/index.js shuts down or switches profiles', async (t) => {
    const homeDir = createTempDir(t, 'emcp-e2e-repl-home-');
    const workDir = createTempDir(t, 'emcp-e2e-repl-work-');
    const fixDir = createTempDir(t, 'emcp-e2e-repl-fix-');
    const { replScript } = writeCliFixtures(fixDir);

    const token = 'e2e_repl_master_token_123456';
    const proc = await spawnServerProcess(t, {
      entry: 'server/index.js',
      args: [workDir, '--port', '0', '--no-tunnel'],
      env: {
        EASY_MCP_HOME: homeDir,
        EASY_MCP_TOKEN: token,
        EASY_MCP_TOKEN_EXPLICIT: '1',
        EASY_MCP_TUNNEL: 'none'
      }
    });

    const { baseUrl } = await proc.waitUntilListening();
    const html = await (await fetch(`${baseUrl}/`)).text();
    const adminSecret = html.match(/<meta name="easy-mcp-admin" content="([^"]+)">/)?.[1];
    assert.ok(adminSecret);
    const adminHeaders = { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': adminSecret };

    const customCliId = 'ctm22000001';
    await fetch(`${baseUrl}/api/profiles/save`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        profile: {
          id: customCliId, name: 'CLI Sandbox - Fork', description: 'Modified from CLI Sandbox profile', kind: 'cli_restricted', shellPolicy: 'disabled',
          readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] },
          cliTools: [{ identifier: 'e2erepl', executablePath: process.execPath, mode: 'repl', defaultArgs: [replScript], promptPattern: '^mock>\\s*$', idleTimeoutMs: 250, exitCommand: 'exit' }]
        }
      })
    });
    await fetch(`${baseUrl}/api/profiles/activate`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: customCliId })
    });

    const callRes = await fetch(`${baseUrl}/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ name: 'execute', arguments: { identifier: 'e2erepl', command: 'pid' } })
    });
    assert.equal(callRes.status, 200);
    const replPid = Number(String((await callRes.json()).result || '').match(/PID:(\d+)/)?.[1]);
    assert.ok(replPid > 0 && isPidAlive(replPid));

    // Switching profile must terminate the child REPL OS process
    await fetch(`${baseUrl}/api/profiles/activate`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: 'default' })
    });
    assert.equal(await waitForPidExit(replPid), true, 'Child REPL process must exit on profile switch');

    await proc.stop();
  });

  it('preserves saved Default Workspace primaryRoot when started without an explicit folder argument', async (t) => {
    const homeDir = createTempDir(t, 'emcp-e2e-defroot-home-');
    const savedDir = createTempDir(t, 'emcp-e2e-defroot-saved-');
    const fallbackDir = createTempDir(t, 'emcp-e2e-defroot-fallback-');
    writeFiles(savedDir, { 'marker.txt': 'SAVED_PRIMARY_ROOT_OK\n' });
    writeFiles(fallbackDir, { 'marker.txt': 'WRONG_FALLBACK_ROOT\n' });

    fs.writeFileSync(path.join(homeDir, 'workspaces.json'), JSON.stringify({
      version: 1,
      workspaces: [
        {
          id: 'default',
          name: 'Default Workspace',
          primaryRoot: savedDir,
          extraRoots: []
        }
      ]
    }, null, 2), 'utf8');

    const token = 'e2e_defroot_master_token_123456';
    const proc = await spawnServerProcess(t, {
      entry: 'server/index.js',
      args: ['--port', '0', '--no-tunnel'],
      env: {
        EASY_MCP_HOME: homeDir,
        EASY_MCP_TOKEN: token,
        EASY_MCP_TOKEN_EXPLICIT: '1',
        EASY_MCP_TUNNEL: 'none',
        EASY_MCP_PROJECT: fallbackDir,
        EASY_MCP_PROJECT_EXPLICIT: '0'
      }
    });

    const { baseUrl } = await proc.waitUntilListening();
    const rpcRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'marker.txt' } } })
    });
    assert.equal(rpcRes.status, 200);
    const rpcJson = await rpcRes.json();
    assert.equal(rpcJson.result.isError, false);
    assert.match(rpcJson.result.content[0].text, /SAVED_PRIMARY_ROOT_OK/);

    await proc.stop();
  });
});
