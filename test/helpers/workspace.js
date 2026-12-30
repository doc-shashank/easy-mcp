'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { createPathGuard } = require('../../server/security');
const { createSnapshotStore } = require('../../server/snapshots');
const { createProfileManager } = require('../../server/profiles');
const { createToolRegistry } = require('../../server/tools');

function createTempDir(t, prefix = 'emcp-test-') {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (process.platform === 'win32' && typeof fs.realpathSync.native === 'function') {
    try { dir = fs.realpathSync.native(dir); } catch {}
  }
  if (t && typeof t.after === 'function') {
    t.after(() => {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
      } catch {}
    });
  }
  return dir;
}

function writeFiles(rootDir, files = {}) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(rootDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

function createGitHelper(t, cwd) {
  const gitCfg = path.join(createTempDir(t, 'emcp-gitcfg-'), 'empty.gitconfig');
  fs.writeFileSync(gitCfg, '', 'utf8');
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: gitCfg
  };
  return (...args) => execFileSync(
    'git',
    ['-c', 'core.autocrlf=false', '-c', 'init.defaultBranch=main', ...args],
    { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  );
}

function createGitRepo(t, files = {}, { initialCommit = true } = {}) {
  const dir = createTempDir(t, 'emcp-git-');
  const git = createGitHelper(t, dir);
  git('init');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  writeFiles(dir, files);
  if (initialCommit && Object.keys(files).length > 0) {
    git('add', '-A');
    git('commit', '-m', 'initial commit');
  }
  return { dir, git };
}

/**
 * Canonical zero-boilerplate tool registry harness with automatic cleanup
 * and deterministic call-ID tracking (no magic sequential snapshot numbers).
 */
function createTestRegistry(t, options = {}) {
  const dir = options.dir !== undefined ? options.dir : createTempDir(t, 'emcp-ws-');
  if (options.files && dir) {
    writeFiles(dir, options.files);
  }
  const homeDir = options.withProfiles ? createTempDir(t, 'emcp-prof-home-') : null;
  const profileManager = options.profileManager || (homeDir ? createProfileManager({ easyMcpHome: homeDir }) : null);

  const state = {
    projectRoot: dir,
    extraRoots: (options.extraRoots || []).map(r => ({ ...r })),
    readOnly: options.readOnly ?? false,
    disableShell: options.disableShell ?? true,
    skipJail: options.skipJail ?? false,
    protectSecrets: options.protectSecrets ?? true,
    disabledTools: new Set(options.disabledTools || []),
    presets: options.presets || {}
  };

  let seq = 0;
  let lastId = 0;
  const completedCalls = [];

  const pathGuard = createPathGuard({
    getProjectRoot: () => state.projectRoot,
    getExtraRoots: () => state.extraRoots,
    isSkipJail: () => state.skipJail,
    isDisableShell: () => state.disableShell,
    isProtectSecrets: () => state.protectSecrets
  });

  const snapshots = options.snapshots || createSnapshotStore({
    pathGuard,
    getProjectRoot: () => state.projectRoot,
    pushServerLog: () => {}
  });

  const registry = createToolRegistry({
    pathGuard,
    snapshots,
    getProjectRoot: () => state.projectRoot,
    getExtraRoots: () => state.extraRoots,
    setProjectAsync: async (p) => { state.projectRoot = path.resolve(p); return state.projectRoot; },
    isReadOnly: () => state.readOnly,
    isDisableShell: () => state.disableShell,
    isSkipJail: () => state.skipJail,
    isProtectSecrets: () => state.protectSecrets,
    getDisabledTools: () => state.disabledTools,
    getActiveProfile: profileManager ? () => profileManager.getActiveProfile() : (options.getActiveProfile || (() => null)),
    loadPresets: () => state.presets,
    redactSecrets: options.redactSecrets,
    now: options.now,
    sleep: options.sleep,
    subcallMinIntervalMs: options.subcallMinIntervalMs,
    fetchUrl: options.fetchUrl,
    nextCallId: () => { lastId = ++seq; return lastId; },
    onCallStarted: options.onCallStarted || (() => {}),
    onBatchProgress: options.onBatchProgress || null,
    onCallCompleted: (tool, ok, ms, extra) => {
      completedCalls.push({ tool, ok, ms, ...extra });
      if (typeof options.onCallCompleted === 'function') options.onCallCompleted(tool, ok, ms, extra);
    }
  });

  if (t && typeof t.after === 'function') {
    t.after(() => {
      try { registry.cliRunner.stopAllReplSessions('test-teardown'); } catch {}
      try { registry.stopAllJobs(); } catch {}
    });
  }

  return {
    dir,
    homeDir,
    state,
    pathGuard,
    snapshots,
    profileManager,
    registry,
    completedCalls,
    getLastCallId: () => lastId
  };
}

module.exports = {
  createTempDir,
  writeFiles,
  createGitHelper,
  createGitRepo,
  createTestRegistry
};
