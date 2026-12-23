'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { startTestServer } = require('../helpers/server');
const { createTempDir } = require('../helpers/workspace');
const { writeCliFixtures } = require('../helpers/fixtures');

const PKG_VERSION = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', 'package.json'), 'utf8')).version;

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

describe('profiles HTTP API, MCP gating, and REPL cleanup (in-process)', () => {
  it('lists built-ins, activates profiles, gates MCP tools/list & /call, reports package.json version, and auto-switches by project', async (t) => {
    const dirA = createTempDir(t, 'emcp-prof-api-a-');
    const dirB = createTempDir(t, 'emcp-prof-api-b-');
    const app = await startTestServer(t, { projectRoot: dirA, enableShell: true });

    const listRes = await app.admin('/api/profiles');
    assert.equal(listRes.status, 200);
    assert.equal(listRes.data.activeProfileId, 'default');
    assert.ok(listRes.data.profilesList.every(p => p.builtIn === true && p.modified === false));

    const actRes = await app.admin('/api/profiles/activate', { method: 'POST', body: { id: 'csharp', pinToProject: true } });
    assert.equal(actRes.status, 200);
    assert.equal(actRes.data.summary.activeProfileId, 'csharp');
    assert.equal(actRes.data.summary.activeProfileShellDisabled, true);

    const init = await app.mcp('initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1.0' } });
    assert.equal(init.data.result.serverInfo.version, PKG_VERSION);
    assert.match(init.data.result.instructions, /dotnet_build/);

    const tl = await app.mcp('tools/list');
    const names = new Set(tl.data.result.tools.map(x => x.name));
    assert.equal(names.has('dotnet_build'), true);
    assert.equal(names.has('execute_command'), false);

    assert.equal((await app.callTool('execute_command', { command: 'echo blocked' })).status, 400);
    assert.equal((await app.admin('/api/profiles/delete', { method: 'POST', body: { id: 'csharp' } })).status, 400);

    // Custom profile + project auto-switch
    assert.equal((await app.admin('/api/profiles/save', {
      method: 'POST',
      body: { profile: { id: 'minimal', name: 'Minimal', kind: 'custom', shellPolicy: 'disabled', readOnlyOverride: 'inherit', toolPolicy: { mode: 'allowlist', tools: ['read_files'] } } }
    })).status, 200);

    await app.admin('/api/profiles/project-binding', { method: 'POST', body: { autoSwitchByProject: true } });
    await app.admin('/api/set-project', { method: 'POST', body: { path: dirB } });
    await app.admin('/api/profiles/activate', { method: 'POST', body: { id: 'minimal', pinToProject: true } });

    await app.admin('/api/set-project', { method: 'POST', body: { path: dirA } });
    const dash = await app.admin('/api/dashboard');
    assert.equal(dash.data.version, PKG_VERSION);
    assert.equal(dash.data.profilesSummary.activeProfileId, 'csharp');

    assert.equal((await app.admin('/api/profiles/save', { method: 'POST', body: { profile: { ...listRes.data.profiles.csharp, name: 'Tampered' } } })).status, 400);
    assert.equal((await app.admin('/api/profiles/reset', { method: 'POST', body: { id: 'csharp' } })).status, 404);
    assert.equal((await app.admin('/api/profiles/activate', { method: 'POST', body: { id: 'cli-sandbox' } })).status, 400);
    assert.equal((await app.admin('/api/profiles/delete', { method: 'POST', body: { id: 'minimal' } })).status, 200);
  });

  it('rejects unconfirmed shell binaries and ReDoS prompt patterns, and selectively stops/preserves live REPLs on profile & folder changes', async (t) => {
    const dirA = createTempDir(t, 'emcp-cli-api-a-');
    const dirB = createTempDir(t, 'emcp-cli-api-b-');
    const fixDir = createTempDir(t, 'emcp-cli-api-fix-');
    const { replScript } = writeCliFixtures(fixDir);

    const app = await startTestServer(t, { projectRoot: dirA });
    const shellBinPath = process.platform === 'win32'
      ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')
      : '/bin/sh';

    const customCliId = 'ctm12345678';
    assert.equal((await app.admin('/api/profiles/save', {
      method: 'POST',
      body: {
        profile: {
          id: customCliId, name: 'CLI Sandbox - Fork', kind: 'cli_restricted', shellPolicy: 'disabled',
          readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] },
          cliTools: [{ identifier: 'bad-shell', executablePath: shellBinPath, mode: 'oneshot' }]
        }
      }
    })).status, 400);

    assert.equal((await app.admin('/api/profiles/save', {
      method: 'POST',
      body: {
        profile: {
          id: customCliId, name: 'CLI Sandbox - Fork', kind: 'cli_restricted', shellPolicy: 'disabled',
          readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] },
          cliTools: [{ identifier: 'bad-re', executablePath: process.execPath, mode: 'repl', promptPattern: '(a+)+$' }]
        }
      }
    })).status, 400);

    // Save valid custom CLI Sandbox fork & activate
    assert.equal((await app.admin('/api/profiles/save', {
      method: 'POST',
      body: {
        profile: {
          id: customCliId, name: 'CLI Sandbox - Fork', description: 'Modified from CLI Sandbox profile', kind: 'cli_restricted', shellPolicy: 'disabled',
          readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] },
          cliTools: [{ identifier: 'myrepl', executablePath: process.execPath, mode: 'repl', defaultArgs: [replScript], promptPattern: '^mock>\\s*$', idleTimeoutMs: 250, exitCommand: 'exit' }]
        }
      }
    })).status, 200);
    assert.equal((await app.admin('/api/profiles/activate', { method: 'POST', body: { id: customCliId } })).status, 200);

    const startReplAndGetPid = async () => {
      const res = await app.callTool('execute', { identifier: 'myrepl', command: 'pid' });
      assert.equal(res.status, 200);
      const pid = Number(String(res.data.result || '').match(/PID:(\d+)/)?.[1]);
      assert.ok(pid > 0 && isPidAlive(pid));
      return pid;
    };

    // Profile switch stops REPL
    const pid1 = await startReplAndGetPid();
    assert.equal((await app.admin('/api/profiles')).data.replSessions[0].pid, pid1);
    await app.admin('/api/profiles/activate', { method: 'POST', body: { id: 'default' } });
    assert.equal(await waitForPidExit(pid1), true);

    // Folder switch stops REPL
    await app.admin('/api/profiles/activate', { method: 'POST', body: { id: customCliId } });
    const pid2 = await startReplAndGetPid();
    await app.admin('/api/set-project', { method: 'POST', body: { path: dirB } });
    assert.equal(await waitForPidExit(pid2), true);

    // Explicit /api/cli/repl-stop stops REPL
    const pid3 = await startReplAndGetPid();
    const stopRes = await app.admin('/api/cli/repl-stop', { method: 'POST', body: { identifier: 'myrepl', profileId: customCliId } });
    assert.equal(stopRes.data.stopped, 1);
    assert.equal(await waitForPidExit(pid3), true);

    // Deleting inactive profile & saving unrelated changes keep REPL alive; disabling running tool stops it
    const pid4 = await startReplAndGetPid();
    await app.admin('/api/profiles/save', { method: 'POST', body: { profile: { id: 'temp-inactive', name: 'Temp', kind: 'custom' } } });
    await app.admin('/api/profiles/delete', { method: 'POST', body: { id: 'temp-inactive' } });
    assert.equal(isPidAlive(pid4), true);

    const cur = (await app.admin('/api/profiles')).data.profiles[customCliId];
    await app.admin('/api/profiles/save', {
      method: 'POST',
      body: {
        profile: {
          ...cur,
          description: 'Updated description',
          cliTools: [...cur.cliTools, { identifier: 'other-cli', executablePath: process.execPath, mode: 'oneshot', defaultArgs: ['-e', 'console.log(1)'], enabled: true }]
        }
      }
    });
    assert.equal(isPidAlive(pid4), true);

    const cur2 = (await app.admin('/api/profiles')).data.profiles[customCliId];
    await app.admin('/api/profiles/save', {
      method: 'POST',
      body: {
        profile: {
          ...cur2,
          cliTools: cur2.cliTools.map(c => (c.identifier === 'myrepl' ? { ...c, enabled: false } : c))
        }
      }
    });
    assert.equal(await waitForPidExit(pid4), true);
  });
});
