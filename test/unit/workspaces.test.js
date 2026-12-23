'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createWorkspaceManager, DEFAULT_WORKSPACE_ID } = require('../../server/workspaces');
const { createProfileManager } = require('../../server/profiles');
const { createTempDir, writeFiles } = require('../helpers/workspace');
const { assertThrowsCode, assertRejectsCode } = require('../helpers/assertions');

describe('createWorkspaceManager unit behavior', () => {
  it('persists safe workspace settings, never persists unsafe flags, resets them on reload, and tolerates missing folders', (t) => {
    const homeDir = createTempDir(t, 'emcp-ws-home-');
    const defaultDir = createTempDir(t, 'emcp-ws-def-');
    const projBDir = createTempDir(t, 'emcp-ws-b-');
    const extraSpecsDir = createTempDir(t, 'emcp-ws-specs-');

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

    assertThrowsCode(() => mgr1.deleteWorkspace('default'), 'DEFAULT_WORKSPACE_PROTECTED');
    assertThrowsCode(() => mgr1.renameWorkspace('default', 'Custom Default'), 'DEFAULT_WORKSPACE_PROTECTED');
    assert.ok(defWs.instantToken && defWs.instantToken.length >= 24, 'Default Workspace has its own persisted workspace token');
    const prevDefToken = defWs.instantToken;
    const rotDef = mgr1.rotateWorkspaceToken('default');
    assert.equal(rotDef.workspaceId, 'default');
    assert.notEqual(rotDef.token, prevDefToken);
    assert.equal(mgr1.getWorkspace('ws_default'), defWs);
    assert.equal(mgr1.getDefaultWorkspace().name, 'Default Workspace');

    const wsB = mgr1.createWorkspace({
      name: 'Project Beta',
      primaryRoot: projBDir,
      extraRoots: [{ alias: 'specs', path: extraSpecsDir, readOnly: true }],
      profileId: 'default',
      readOnly: true,
      protectSecrets: false
    });
    assert.match(wsB.id, /^ws_[a-f0-9]{6}$/);
    assert.equal(wsB.disableShell, true);
    assert.equal(wsB.skipJail, false);
    assert.ok(wsB.instantToken.length >= 24);

    wsB.updateSettings({ disabledTools: ['delete_file', 'move_file'], disableShell: false, skipJail: true });
    assert.equal(wsB.disableShell, false);
    assert.equal(wsB.skipJail, true);

    const disk = JSON.parse(fs.readFileSync(path.join(homeDir, 'workspaces.json'), 'utf8'));
    assert.equal(disk.version, 1);
    const diskB = disk.workspaces.find(w => w.id === wsB.id);
    assert.ok(diskB);
    assert.equal('disableShell' in diskB, false);
    assert.equal('skipJail' in diskB, false);
    assert.equal('revokeOnFolderSwitch' in diskB, false);
    assert.deepEqual(diskB.disabledTools, ['delete_file', 'move_file']);

    const originalId = wsB.id;
    mgr1.renameWorkspace(originalId, 'Beta Renamed');
    assert.equal(mgr1.getWorkspace(originalId).name, 'Beta Renamed');
    mgr1.stopAll();

    // Remove folders on disk before reloading
    fs.rmSync(projBDir, { recursive: true, force: true });
    fs.rmSync(extraSpecsDir, { recursive: true, force: true });

    const mgr2 = createWorkspaceManager({ easyMcpHome: homeDir, initialProjectRoot: defaultDir });
    t.after(() => mgr2.stopAll());

    const reloaded = mgr2.getWorkspace(originalId);
    assert.ok(reloaded);
    assert.equal(reloaded.name, 'Beta Renamed');
    assert.equal(reloaded.instantToken, wsB.instantToken);
    assert.equal(reloaded.disableShell, true);
    assert.equal(reloaded.skipJail, false);
    assert.equal(reloaded.rootMissing, true);
    const extras = reloaded.getExtraRootsWithStatus();
    assert.equal(extras.length, 1);
    assert.equal(extras[0].missing, true);
  });

  it('fails closed on missing roots, blocks extra-root collision in setProjectAsync, and restores default safe toggles', async (t) => {
    const homeDir = createTempDir(t, 'emcp-ws-reg-home-');
    const base = createTempDir(t, 'emcp-ws-reg-base-');
    const primary = path.join(base, 'primary');
    const extraLive = path.join(base, 'extra-live');
    const extraMissing = path.join(base, 'extra-missing');
    const primaryMissing = path.join(base, 'primary-missing');
    fs.mkdirSync(primary, { recursive: true });
    fs.mkdirSync(extraLive, { recursive: true });
    writeFiles(base, { 'sibling.txt': 'DO_NOT_LEAK\n' });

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

    const mgr = createWorkspaceManager({ easyMcpHome: homeDir, initialProjectRoot: primary });
    t.after(() => mgr.stopAll());

    const def = mgr.getDefaultWorkspace();
    assert.equal(def.readOnly, true);
    assert.equal(def.protectSecrets, false);
    assertThrowsCode(() => def.pathGuard.resolveInProject('@gone/file.txt', { write: true }), 'ROOT_UNAVAILABLE');
    await assertRejectsCode(() => def.setProjectAsync(extraLive), 'ROOT_COLLISION');

    const missingWs = mgr.getWorkspace('ws_aabbcc');
    assert.equal(missingWs.rootMissing, true);
    assertThrowsCode(() => missingWs.pathGuard.resolveInProject('sibling.txt'), 'ROOT_UNAVAILABLE');
  });

  it('migrates legacy recent folders once into local-only workspaces without re-creating deleted ones', (t) => {
    const homeDir = createTempDir(t, 'emcp-mig-home-');
    const base = createTempDir(t, 'emcp-mig-base-');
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
    assert.equal(all.length, 3);
    const def = mgr1.getDefaultWorkspace();
    assert.equal(def.name, 'Default Workspace');
    assert.equal(def.tunnelMode, 'funnel');
    assert.equal(def.includeTokenInLink, true);

    const migA = all.find(w => w.projectRoot === path.resolve(recentA));
    const migB = all.find(w => w.projectRoot === path.resolve(recentB));
    assert.ok(migA && !migA.isDefault);
    assert.ok(migB && !migB.isDefault);
    for (const m of [migA, migB]) {
      assert.equal(m.tunnelMode, 'none');
      assert.equal(m.disableShell, true);
      assert.equal(m.protectSecrets, true);
      assert.equal(m.includeTokenInLink, false);
    }

    mgr1.deleteWorkspace(migB.id);
    mgr1.stopAll();

    const mgr2 = createWorkspaceManager({
      easyMcpHome: homeDir,
      initialProjectRoot: activeDir,
      legacyRecentProjects: [activeDir, recentA, recentB]
    });
    t.after(() => mgr2.stopAll());
    assert.equal(mgr2.listWorkspaces().length, 2);
  });

  it('persists folder-less workspaces cleanly across reloads', (t) => {
    const homeDir = createTempDir(t, 'emcp-fl-home-');
    const dirDef = createTempDir(t, 'emcp-fl-def-');

    const mgr1 = createWorkspaceManager({ easyMcpHome: homeDir, initialProjectRoot: dirDef });
    const emptyWs = mgr1.createWorkspace({ name: 'Empty Sandbox', primaryRoot: '' });
    assert.equal(emptyWs.projectRoot, '');
    assert.equal(emptyWs.rootMissing, false);
    assert.equal(emptyWs.hasActiveFolder(), false);
    assert.equal(mgr1.listSummaries().find(s => s.id === emptyWs.id).foldersCount, 0);
    mgr1.stopAll();

    const mgr2 = createWorkspaceManager({ easyMcpHome: homeDir, initialProjectRoot: dirDef });
    t.after(() => mgr2.stopAll());
    const reloaded = mgr2.getWorkspace(emptyWs.id);
    assert.ok(reloaded);
    assert.equal(reloaded.projectRoot, '');
    assert.equal(reloaded.hasActiveFolder(), false);
  });

  it('does not expose resetWorkspace (workspace reset option removed)', (t) => {
    const homeDir = createTempDir(t, 'emcp-norst-home-');
    const primary = createTempDir(t, 'emcp-norst-prim-');
    const mgr = createWorkspaceManager({ easyMcpHome: homeDir, initialProjectRoot: primary });
    t.after(() => mgr.stopAll());
    assert.equal(mgr.resetWorkspace, undefined);
  });

  it('preserves readOnly flag when promoting a read-only extra root to primary and persists it across reload', async (t) => {
    const homeDir = createTempDir(t, 'emcp-promo-home-');
    const base = createTempDir(t, 'emcp-promo-base-');
    const primary = path.join(base, 'primary');
    const specs = path.join(base, 'specs');
    const rw2 = path.join(base, 'rw2');
    fs.mkdirSync(primary, { recursive: true });
    fs.mkdirSync(specs, { recursive: true });
    fs.mkdirSync(rw2, { recursive: true });
    writeFiles(specs, { 'spec.md': 'immutable\n' });
    writeFiles(rw2, { 'note.txt': 'mutable\n' });

    const mgr1 = createWorkspaceManager({ easyMcpHome: homeDir, initialProjectRoot: primary });
    const ws = mgr1.createWorkspace({
      name: 'Promotion Test',
      primaryRoot: primary,
      extraRoots: [
        { alias: 'specs', path: specs, readOnly: true },
        { alias: 'rw2', path: rw2, readOnly: false }
      ]
    });
    const removed = mgr1.removeFolder(ws.id, { index: 0 });
    assert.equal(removed.project, path.resolve(specs));
    assert.equal(removed.folders[0].readOnly, true);
    assert.equal(ws.primaryReadOnly, true);

    await assertRejectsCode(() => ws.toolRegistry.callTool('write_files', { files: [{ path: 'blocked.txt', content: 'no' }] }), 'READ_ONLY');
    await ws.toolRegistry.callTool('write_files', { files: [{ path: '@rw2/allowed.txt', content: 'yes\n' }] });
    assert.equal(fs.readFileSync(path.join(rw2, 'allowed.txt'), 'utf8'), 'yes\n');
    mgr1.stopAll();

    const mgr2 = createWorkspaceManager({ easyMcpHome: homeDir, initialProjectRoot: primary });
    t.after(() => mgr2.stopAll());
    const reloaded = mgr2.getWorkspace(ws.id);
    assert.equal(reloaded.projectRoot, path.resolve(specs));
    assert.equal(reloaded.primaryReadOnly, true);
    assert.equal(reloaded.getFoldersList()[0].readOnly, true);
    await assertRejectsCode(() => reloaded.toolRegistry.callTool('write_files', { files: [{ path: 'still-blocked.txt', content: 'no' }] }), 'READ_ONLY');
    await reloaded.toolRegistry.callTool('write_files', { files: [{ path: '@rw2/still-allowed.txt', content: 'ok\n' }] });
  });

  it('preserves Default Workspace saved primaryRoot (non-empty and empty) across reload when hasExplicitProjectRoot is false', async (t) => {
    const homeDir = createTempDir(t, 'emcp-defpers-home-');
    const initialDir = createTempDir(t, 'emcp-defpers-init-');
    const changedDir = createTempDir(t, 'emcp-defpers-changed-');

    const mgr1 = createWorkspaceManager({ easyMcpHome: homeDir, initialProjectRoot: initialDir, hasExplicitProjectRoot: false });
    await mgr1.getDefaultWorkspace().setProjectAsync(changedDir);
    mgr1.stopAll();

    // Without explicit CLI root, saved primaryRoot must win over fallback initialProjectRoot
    const mgr2 = createWorkspaceManager({ easyMcpHome: homeDir, initialProjectRoot: initialDir, hasExplicitProjectRoot: false });
    assert.equal(mgr2.getDefaultWorkspace().projectRoot, path.resolve(changedDir));

    // Removing the only folder makes Default Workspace folder-less and persists across reload
    mgr2.removeFolder(DEFAULT_WORKSPACE_ID, { index: 0 });
    assert.equal(mgr2.getDefaultWorkspace().projectRoot, '');
    mgr2.stopAll();

    const mgr3 = createWorkspaceManager({ easyMcpHome: homeDir, initialProjectRoot: initialDir, hasExplicitProjectRoot: false });
    t.after(() => mgr3.stopAll());
    assert.equal(mgr3.getDefaultWorkspace().projectRoot, '');
  });

  it('expires 0-call probes after 15m, keeps active sessions alive past 45m until 8h, protects open SSE-bound sessions, and clears sessions on token rotation', (t) => {
    const homeDir = createTempDir(t, 'emcp-sess-home-');
    const dirDef = createTempDir(t, 'emcp-sess-def-');
    const dirB = createTempDir(t, 'emcp-sess-b-');

    const mgr = createWorkspaceManager({ easyMcpHome: homeDir, initialProjectRoot: dirDef });
    t.after(() => mgr.stopAll());

    const ws = mgr.getDefaultWorkspace();
    const now = Date.now();
    const MIN = 60 * 1000;
    const HOUR = 60 * MIN;

    // 0-call probe older than 15m should expire
    ws.sessions.mcpSessions.set('probe_old', { createdAt: now - 16 * MIN, lastActivity: now - 16 * MIN, calls: 0 });
    // 0-call probe within 15m should survive
    ws.sessions.mcpSessions.set('probe_fresh', { createdAt: now - 10 * MIN, lastActivity: now - 10 * MIN, calls: 0 });
    // Active session (calls > 0) at 2h idle (past legacy 45m, under 8h) should survive
    ws.sessions.mcpSessions.set('active_2h', { createdAt: now - 2 * HOUR, lastActivity: now - 2 * HOUR, calls: 3 });
    // Active session (calls > 0) past 8h idle should expire
    ws.sessions.mcpSessions.set('active_9h', { createdAt: now - 9 * HOUR, lastActivity: now - 9 * HOUR, calls: 5 });
    // Active session past 8h idle BUT bound to an open SSE stream must survive
    ws.sessions.mcpSessions.set('active_sse_9h', { createdAt: now - 9 * HOUR, lastActivity: now - 9 * HOUR, calls: 2 });
    ws.sessions.sseSessions.set('active_sse_9h', { writableEnded: false, destroyed: false, end() {} });

    ws.sessions.pruneIdleSessions();

    assert.equal(ws.sessions.mcpSessions.has('probe_old'), false);
    assert.equal(ws.sessions.mcpSessions.has('probe_fresh'), true);
    assert.equal(ws.sessions.mcpSessions.has('active_2h'), true);
    assert.equal(ws.sessions.mcpSessions.has('active_9h'), false);
    assert.equal(ws.sessions.mcpSessions.has('active_sse_9h'), true);

    // Non-default workspace token rotation clears tracked sessions
    const wsB = mgr.createWorkspace({ name: 'Rotate Sess', primaryRoot: dirB });
    wsB.sessions.mcpSessions.set('wsb_sess', { createdAt: now, lastActivity: now, calls: 1 });
    let sseEnded = false;
    wsB.sessions.sseSessions.set('wsb_sse', { writableEnded: false, destroyed: false, end() { sseEnded = true; } });
    const rot = mgr.rotateWorkspaceToken(wsB.id);
    assert.equal(rot.closedSessions, 2);
    assert.equal(wsB.sessions.mcpSessions.size, 0);
    assert.equal(wsB.sessions.sseSessions.size, 0);
    assert.equal(sseEnded, true);

    // Out-of-order completion still maintains strict descending call-id order and preserves startedAt
    ws.telemetry.recordCall('read_file', true, 12, { id: 120, startedAt: now - 5000, args: { path: 'a.js' } });
    ws.telemetry.recordCall('read_file', true, 15, { id: 122, startedAt: now - 3000, args: { path: 'c.js' } });
    ws.telemetry.recordCall('execute_command', true, 8000, { id: 119, startedAt: now - 9000, args: { command: 'npm test' }, meta: { command: 'npm test', detached: true, jobId: 'job#1' } });
    ws.telemetry.recordCall('read_file', true, 10, { id: 121, startedAt: now - 4000, args: { path: 'b.js' } });
    assert.deepEqual(ws.telemetry.recentCalls.map(c => c.id), [122, 121, 120, 119]);
    assert.equal(ws.telemetry.recentCalls[3].startedAt, now - 9000);
    assert.match(ws.telemetry.recentCalls[3].summary, /Dispatched to Job#1/);
  });

  it('enforces primaryReadOnly policy gating, ecosystem tool writability, setProfileId normalization, autoSwitchByProject sync, and tunnel overrides', async (t) => {
    const homeDir = createTempDir(t, 'emcp-ws-ro-home-');
    const defDir = createTempDir(t, 'emcp-ws-ro-def-');
    const roDir = createTempDir(t, 'emcp-ws-ro-dir-');
    const rwDir = createTempDir(t, 'emcp-ws-rw-dir-');
    const pinDir = createTempDir(t, 'emcp-ws-pin-dir-');
    writeFiles(roDir, { 'a.txt': 'ro\n' });
    writeFiles(rwDir, { 'b.txt': 'rw\n' });

    const profileManager = createProfileManager({ easyMcpHome: homeDir });
    const mgr = createWorkspaceManager({
      easyMcpHome: homeDir,
      initialProjectRoot: defDir,
      initialTunnelMode: 'cloudflare',
      profileManager
    });
    t.after(() => mgr.stopAll());

    // 1. createWorkspace with empty primaryRoot promotes read-only extra root with primaryReadOnly=true
    // Without any writable extra roots, effReadOnly becomes true and hides write tools
    const wsRoOnly = mgr.createWorkspace({
      name: 'RO Promoted Only',
      primaryRoot: '',
      extraRoots: [{ alias: 'ro', path: roDir, readOnly: true }]
    });
    assert.equal(wsRoOnly.primaryReadOnly, true);
    assert.equal(wsRoOnly.toolRegistry.getEffectivePolicy().effReadOnly, true);
    const roOnlyTools = new Set(wsRoOnly.toolRegistry.toolList().map(x => x.name));
    assert.equal(roOnlyTools.has('write_files'), false);
    assert.equal(roOnlyTools.has('read_files'), true);

    // 2. Promoted read-only primary + writable extra root keeps effReadOnly=false so @rw writes work,
    // while primary writes and arg-less mutating ecosystem tools are blocked with READ_ONLY
    const wsMixed = mgr.createWorkspace({
      name: 'RO Primary + RW Extra',
      primaryRoot: '',
      extraRoots: [
        { alias: 'ro', path: roDir, readOnly: true },
        { alias: 'rw', path: rwDir, readOnly: false }
      ]
    });
    assert.equal(wsMixed.primaryReadOnly, true);
    assert.equal(wsMixed.toolRegistry.getEffectivePolicy().effReadOnly, false);
    const mixedTools = new Set(wsMixed.toolRegistry.toolList().map(x => x.name));
    assert.equal(mixedTools.has('write_files'), true);
    await assertRejectsCode(() => wsMixed.toolRegistry.callTool('write_files', { files: [{ path: 'x.txt', content: 'no' }] }), 'READ_ONLY');
    await wsMixed.toolRegistry.callTool('write_files', { files: [{ path: '@rw/ok.txt', content: 'yes' }] });
    assert.equal(fs.readFileSync(path.join(rwDir, 'ok.txt'), 'utf8'), 'yes');

    // Arg-less mutating ecosystem tools check assertWritable(primaryRoot)
    wsMixed.setProfileId('CSharp');
    assert.equal(wsMixed.profileId, 'csharp');
    await assertRejectsCode(() => wsMixed.toolRegistry.callTool('dotnet_format', {}), 'READ_ONLY');
    await assertRejectsCode(() => wsMixed.toolRegistry.callTool('dotnet_project', { action: 'restore' }), 'READ_ONLY');
    await assertRejectsCode(() => wsMixed.toolRegistry.callTool('dotnet_project', { action: 'clean' }), 'READ_ONLY');
    wsMixed.setProfileId('rust');
    await assertRejectsCode(() => wsMixed.toolRegistry.callTool('cargo_lint', { action: 'fmt' }), 'READ_ONLY');
    wsMixed.setProfileId('python');
    await assertRejectsCode(() => wsMixed.toolRegistry.callTool('python_lint', { action: 'format' }), 'READ_ONLY');
    await assertRejectsCode(() => wsMixed.toolRegistry.callTool('python_lint', { action: 'check', fix: true }), 'READ_ONLY');

    // 3. setProjectAsync rejects empty/whitespace/control paths
    const defWs = mgr.getDefaultWorkspace();
    await assert.rejects(() => defWs.setProjectAsync(''), /non-empty string/i);
    await assert.rejects(() => defWs.setProjectAsync('   '), /non-empty string/i);
    await assert.rejects(() => defWs.setProjectAsync('foo\nbar'), /non-empty string/i);

    // 4. autoSwitchByProject syncs profileManager for default workspace and skips non-activatable cli-sandbox
    profileManager.setProjectBinding({ autoSwitchByProject: true, pinCurrentProject: true, projectRoot: pinDir, profileId: 'node' });
    await defWs.setProjectAsync(pinDir);
    assert.equal(defWs.profileId, 'node');
    assert.equal(profileManager.getActiveProfile().id, 'node');

    // Tamper pin on disk to non-activatable built-in cli-sandbox -> must not switch
    const pinDir2 = createTempDir(t, 'emcp-ws-pin2-');
    profileManager.setProjectBinding({ pinCurrentProject: true, projectRoot: pinDir2, profileId: 'default' });
    const profFile = path.join(homeDir, 'profiles.json');
    const profJson = JSON.parse(fs.readFileSync(profFile, 'utf8'));
    for (const k of Object.keys(profJson.projectPins || {})) {
      if (k.toLowerCase().includes(path.basename(pinDir2).toLowerCase())) profJson.projectPins[k] = 'cli-sandbox';
    }
    fs.writeFileSync(profFile, JSON.stringify(profJson, null, 2));
    const pm2 = createProfileManager({ easyMcpHome: homeDir });
    const mgr2 = createWorkspaceManager({
      easyMcpHome: homeDir,
      initialProjectRoot: defDir,
      initialTunnelMode: 'none',
      hasTunnelModeOverride: true,
      profileManager: pm2
    });
    t.after(() => mgr2.stopAll());
    // hasTunnelModeOverride forces 'none' over saved 'cloudflare'
    assert.equal(mgr2.getDefaultWorkspace().tunnelMode, 'none');
    await mgr2.getDefaultWorkspace().setProjectAsync(pinDir2);
    assert.notEqual(mgr2.getDefaultWorkspace().profileId, 'cli-sandbox');
  });
});
