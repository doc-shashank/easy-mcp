'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createWorkspaceManager, DEFAULT_WORKSPACE_ID } = require('../../server/workspaces');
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
    assertThrowsCode(() => mgr1.rotateWorkspaceToken('default'), 'DEFAULT_WORKSPACE_PROTECTED');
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

  it('resetWorkspace clears folders, extra roots, and settings back to safe defaults while preserving Default Workspace name', (t) => {
    const homeDir = createTempDir(t, 'emcp-rst-home-');
    const primary = createTempDir(t, 'emcp-rst-prim-');
    const extra = createTempDir(t, 'emcp-rst-ext-');

    const mgr = createWorkspaceManager({
      easyMcpHome: homeDir,
      initialProjectRoot: primary,
      initialReadOnly: true,
      initialDisableShell: false,
      initialProtectSecrets: false
    });
    t.after(() => mgr.stopAll());

    mgr.addExtraRoot('default', { alias: 'docs', path: extra, readOnly: true });
    const reset = mgr.resetWorkspace('default');
    assert.equal(reset.name, 'Default Workspace');
    assert.equal(reset.projectRoot, '');
    assert.deepEqual(reset.extraRoots, []);
    assert.equal(reset.readOnly, false);
    assert.equal(reset.disableShell, true);
    assert.equal(reset.skipJail, false);
    assert.equal(reset.protectSecrets, true);
    assert.equal(reset.profileId, 'default');
  });
});
