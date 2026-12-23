'use strict';

const fs = require('fs');
const path = require('path');

const { HttpError, createPathGuard } = require('../security');
const { createSnapshotStore } = require('../snapshots');
const { createToolRegistry } = require('../tools');
const { createSessionStore } = require('../mcp/session-store');
const { writePrivateJsonAtomic, readJsonFileSafe } = require('../storage/atomic-file');
const { RESULT_PREVIEW_TOOLS, createCallHistory } = require('../telemetry/call-history');
const {
  WORKSPACES_SCHEMA_VERSION,
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_ROUTE_ID,
  DEFAULT_WORKSPACE_NAME,
  VALID_WORKSPACE_ID_RE,
  MAX_WORKSPACES,
  MAX_EXTRA_ROOTS,
  VALID_TOKEN_RE,
  normalizeTunnelMode,
  sanitizePersistedName,
  folderBaseName,
  rawFolderDisplayName,
  dirExistsSync,
  canonicalDirKey,
  validateWorkspaceName,
  normalizeAndValidateAlias,
  generateInstantToken,
  generateWorkspaceId,
  sanitizeDisabledTools,
  sanitizePersistedExtraRoots,
  validateExtraRootInput,
  deriveUniqueAlias,
  persistWorkspacesFile
} = require('./workspace-store');

function createWorkspaceManager({
  easyMcpHome,
  initialProjectRoot,
  hasExplicitProjectRoot = false,
  initialReadOnly = false,
  initialDisableShell = true,
  initialSkipJail = false,
  initialProtectSecrets = true,
  hasReadOnlyOverride = false,
  hasProtectSecretsOverride = false,
  initialDisabledTools = new Set(),
  initialTunnelMode = 'cloudflare',
  hasTunnelModeOverride = false,
  initialIncludeTokenInLink = false,
  legacyRecentProjects = [],
  profileManager,
  loadPresetsDetailedForRoot = () => ({ globalPresets: {}, workspacePresets: {}, effectivePresets: {}, projectKey: '' }),
  registerRedactSecret = () => {},
  redactLogSecrets = (s) => String(s ?? ''),
  pushServerLog = () => {},
  scheduleDashboardPush = () => {},
  nextCallId
} = {}) {
  const workspacesFile = path.join(easyMcpHome, 'workspaces.json');
  const mcpSessionsFile = path.join(easyMcpHome, 'mcp-sessions.json');
  const workspaces = new Map();
  let localCallSeq = 0;
  let mcpSessionsSaveTimer = null;

  function savePersistedMcpSessionsSync() {
    if (mcpSessionsSaveTimer) {
      clearTimeout(mcpSessionsSaveTimer);
      mcpSessionsSaveTimer = null;
    }
    try {
      const byWorkspace = {};
      for (const [wsId, ws] of workspaces) {
        const entries = ws.sessions && typeof ws.sessions.exportMcpSessions === 'function'
          ? ws.sessions.exportMcpSessions()
          : {};
        if (Object.keys(entries).length > 0) {
          byWorkspace[wsId] = entries;
        }
      }
      writePrivateJsonAtomic(mcpSessionsFile, { version: 1, workspaces: byWorkspace });
    } catch {}
  }

  function scheduleSaveMcpSessions() {
    if (mcpSessionsSaveTimer) return;
    mcpSessionsSaveTimer = setTimeout(() => {
      mcpSessionsSaveTimer = null;
      savePersistedMcpSessionsSync();
    }, 1500);
    if (typeof mcpSessionsSaveTimer.unref === 'function') mcpSessionsSaveTimer.unref();
  }

  function handleSessionPersist({ immediate = false } = {}) {
    if (immediate) savePersistedMcpSessionsSync();
    else scheduleSaveMcpSessions();
  }

  function loadPersistedMcpSessions() {
    const parsed = readJsonFileSafe(mcpSessionsFile, null);
    const byWorkspace = parsed && typeof parsed === 'object' && parsed.workspaces && typeof parsed.workspaces === 'object'
      ? parsed.workspaces
      : null;
    if (!byWorkspace) return;
    for (const [wsId, sessionsObj] of Object.entries(byWorkspace)) {
      const ws = workspaces.get(wsId);
      if (ws && ws.sessions && typeof ws.sessions.importMcpSessions === 'function') {
        ws.sessions.importMcpSessions(sessionsObj);
      }
    }
  }

  function allocateCallId() {
    if (typeof nextCallId === 'function') return nextCallId();
    return ++localCallSeq;
  }

  function isActivatableProfile(profile) {
    if (!profile) return false;
    return profile.activatable !== false;
  }

  function resolveValidProfileId(requestedId, fallbackId = 'default') {
    const rawCandidate = typeof requestedId === 'string' && requestedId.trim() ? requestedId.trim() : '';
    const migratedMap = (profileManager && typeof profileManager.getMigratedBuiltInMap === 'function')
      ? profileManager.getMigratedBuiltInMap()
      : null;
    const candidate = (migratedMap && rawCandidate && migratedMap[rawCandidate.toLowerCase()]) || rawCandidate;
    if (candidate && profileManager && typeof profileManager.getProfile === 'function') {
      const p = profileManager.getProfile(candidate);
      if (p && isActivatableProfile(p)) return candidate;
    }
    if (fallbackId && profileManager && typeof profileManager.getProfile === 'function') {
      const fb = profileManager.getProfile(fallbackId);
      if (fb && isActivatableProfile(fb)) return fallbackId;
    }
    return 'default';
  }

  function getActiveProfileForId(profileId) {
    if (profileManager) {
      if (typeof profileManager.getProfile === 'function') {
        const p = profileManager.getProfile(profileId);
        if (p) return p;
        const def = profileManager.getProfile('default');
        if (def) return def;
      }
      if (typeof profileManager.getActiveProfile === 'function') {
        return profileManager.getActiveProfile();
      }
    }
    return {
      id: 'default',
      name: 'Default',
      kind: 'standard',
      builtIn: true,
      shellPolicy: 'inherit',
      readOnlyOverride: 'inherit',
      toolPolicy: { mode: 'all_except_disabled', tools: [] }
    };
  }

  function save() {
    persistWorkspacesFile(workspacesFile, workspaces);
  }

  function buildWorkspaceContext(cfg) {
    const isDefault = cfg.id === DEFAULT_WORKSPACE_ID;
    const rawPrimary = typeof cfg.primaryRoot === 'string' ? cfg.primaryRoot.trim() : '';
    const resolvedRoot = rawPrimary ? path.resolve(rawPrimary) : '';

    const sessions = createSessionStore({ scheduleDashboardPush, onPersist: handleSessionPersist });
    const telemetry = createCallHistory({
      workspaceId: cfg.id,
      allocateCallId,
      redactLogSecrets,
      pushServerLog,
      noteSessionActivity: sessions.noteSessionActivity,
      scheduleDashboardPush
    });

    const ws = {
      id: cfg.id,
      isDefault,
      name: cfg.name,
      createdAt: cfg.createdAt || new Date().toISOString(),
      projectRoot: resolvedRoot,
      primaryReadOnly: Boolean(resolvedRoot && cfg.primaryReadOnly),
      rootMissing: resolvedRoot ? !dirExistsSync(resolvedRoot) : false,
      extraRoots: Array.isArray(cfg.extraRoots) ? cfg.extraRoots : [],
      profileId: resolveValidProfileId(cfg.profileId, 'default'),
      readOnly: !!cfg.readOnly,
      // SECURITY INVARIANT: non-default workspaces always start with shell off & jail on
      disableShell: isDefault ? !!cfg.disableShell : true,
      skipJail: isDefault ? !!cfg.skipJail : false,
      protectSecrets: cfg.protectSecrets !== false,
      tunnelMode: normalizeTunnelMode(cfg.tunnelMode, isDefault ? normalizeTunnelMode(initialTunnelMode, 'cloudflare') : 'none'),
      includeTokenInLink: !!cfg.includeTokenInLink,
      disabledTools: sanitizeDisabledTools(cfg.disabledTools),
      instantToken: cfg.instantToken || null,

      sessions,
      telemetry,

      // Collaborator-backed views
      recentCalls: telemetry.recentCalls,
      inFlightCalls: telemetry.inFlightCalls,
      recentRpcCalls: telemetry.recentRpcCalls,
      mcpSessions: sessions.mcpSessions,
      sseSessions: sessions.sseSessions,
      sseSessionTokens: sessions.sseSessionTokens,
      sseSessionMeta: sessions.sseSessionMeta,
      sessionEvents: sessions.sessionEvents,

      pathGuard: null,
      snapshots: null,
      toolRegistry: null
    };

    Object.defineProperties(ws, {
      primaryRoot: {
        enumerable: false,
        configurable: true,
        get() { return ws.projectRoot; },
        set(v) { ws.projectRoot = v; }
      },
      startedAt: {
        enumerable: true,
        configurable: true,
        get() { return telemetry.startedAt; },
        set(v) { telemetry.startedAt = v; }
      },
      totalCalls: {
        enumerable: true,
        configurable: true,
        get() { return telemetry.totalCalls; },
        set(v) { telemetry.totalCalls = v; }
      },
      totalErrors: {
        enumerable: true,
        configurable: true,
        get() { return telemetry.totalErrors; },
        set(v) { telemetry.totalErrors = v; }
      }
    });

    if (ws.instantToken) {
      registerRedactSecret(ws.instantToken);
    }

    ws.hasActiveFolder = () => Boolean(ws.projectRoot && ws.projectRoot.trim());
    ws.getActiveProfile = () => getActiveProfileForId(ws.profileId);

    ws.getExtraRootsWithStatus = () => ws.extraRoots.map(r => {
      const missing = !dirExistsSync(r.path);
      r.missing = missing;
      return {
        alias: r.alias,
        path: r.path,
        readOnly: !!r.readOnly,
        missing
      };
    });

    ws.getFoldersList = () => {
      const out = [];
      if (ws.projectRoot) {
        const missing = !dirExistsSync(ws.projectRoot);
        ws.rootMissing = missing;
        out.push({
          index: 0,
          isPrimary: true,
          alias: '',
          name: rawFolderDisplayName(ws.projectRoot, ws.projectRoot),
          path: ws.projectRoot,
          readOnly: !!(ws.readOnly || ws.primaryReadOnly),
          missing
        });
      } else {
        ws.rootMissing = false;
      }
      ws.getExtraRootsWithStatus().forEach((r, i) => {
        out.push({
          index: (ws.projectRoot ? 1 : 0) + i,
          isPrimary: false,
          alias: r.alias,
          name: rawFolderDisplayName(r.path, r.alias),
          path: r.path,
          readOnly: !!r.readOnly,
          missing: !!r.missing
        });
      });
      return out;
    };

    // Delegate session & telemetry lifecycle operations
    ws.logSessionEvent = sessions.logEvent;
    ws.noteSessionActivity = sessions.noteSessionActivity;
    ws.pruneIdleSessions = sessions.pruneIdleSessions;
    ws.closeSseSession = sessions.closeSseSession;
    ws.revokeOAuthSessions = sessions.revokeOAuthSessions;
    ws.clearTrackedSessions = sessions.clear;
    ws.broadcastToolsListChanged = sessions.broadcastToolsListChanged;
    ws.broadcastResourcesListChanged = sessions.broadcastResourcesListChanged;

    ws.pruneRecentRpcCalls = telemetry.pruneRecentRpcCalls;
    ws.recordCall = telemetry.recordCall;

    ws.stopActiveReplSessions = (reason = '') => {
      if (ws.toolRegistry && ws.toolRegistry.cliRunner && typeof ws.toolRegistry.cliRunner.stopAllReplSessions === 'function') {
        ws.toolRegistry.cliRunner.stopAllReplSessions(reason || 'reset');
      }
    };

    ws.setProjectAsync = async (p) => {
      if (typeof p !== 'string' || !p.trim() || /[\r\n\0]/.test(p)) {
        throw new Error('Folder path must be a non-empty string');
      }
      const abs = path.resolve(p.trim());
      let st;
      try { st = await fs.promises.stat(abs); } catch { st = null; }
      if (!st || !st.isDirectory()) throw new Error(`Not a folder: ${p}`);
      const nextKey = canonicalDirKey(abs);
      const collidingExtra = ws.extraRoots.find(r => canonicalDirKey(r.path) === nextKey);
      if (collidingExtra) {
        const err = new Error(`Folder is already mounted as extra root "@${collidingExtra.alias}". Unmount "@${collidingExtra.alias}" before setting it as the primary workspace folder.`);
        err.code = 'ROOT_COLLISION';
        throw err;
      }
      const prevRoot = ws.projectRoot;
      const changed = abs !== prevRoot;
      ws.projectRoot = abs;
      ws.primaryReadOnly = false;
      ws.rootMissing = false;
      if (changed) {
        ws.stopActiveReplSessions('project-changed');
        if (ws.toolRegistry && typeof ws.toolRegistry.clearCommandDedupCache === 'function') {
          ws.toolRegistry.clearCommandDedupCache();
        }
        if (profileManager) {
          try {
            const pState = typeof profileManager.getState === 'function' ? profileManager.getState() : null;
            if (pState && pState.autoSwitchByProject && typeof profileManager.getPinnedProfileIdForProject === 'function') {
              const pinned = profileManager.getPinnedProfileIdForProject(abs);
              if (pinned) {
                const prof = profileManager.getProfile(pinned);
                if (prof && isActivatableProfile(prof) && prof.id !== ws.profileId) {
                  ws.profileId = prof.id;
                  if (ws.isDefault && typeof profileManager.activateProfile === 'function') {
                    profileManager.activateProfile(prof.id);
                  }
                  pushServerLog('info', 'server', `Auto-switched workspace "${ws.name}" profile to "${prof.name}" for folder ${abs}`, { workspaceId: ws.id });
                }
              }
            }
          } catch {}
        }
        save();
        sessions.broadcastToolsListChanged();
        sessions.broadcastResourcesListChanged();
      }
      scheduleDashboardPush('project');
      return ws.projectRoot;
    };

    ws.updateSettings = (patch = {}) => {
      if (!patch || typeof patch !== 'object') return ws;
      let policyChanged = false;
      let anyChanged = false;

      if (typeof patch.readOnly === 'boolean' && patch.readOnly !== ws.readOnly) {
        ws.readOnly = patch.readOnly;
        policyChanged = true;
        anyChanged = true;
      }
      if (typeof patch.disableShell === 'boolean' && patch.disableShell !== ws.disableShell) {
        ws.disableShell = patch.disableShell;
        policyChanged = true;
        anyChanged = true;
      }
      if (typeof patch.skipJail === 'boolean' && patch.skipJail !== ws.skipJail) {
        ws.skipJail = patch.skipJail;
        policyChanged = true;
        anyChanged = true;
      }
      if (typeof patch.protectSecrets === 'boolean' && patch.protectSecrets !== ws.protectSecrets) {
        ws.protectSecrets = patch.protectSecrets;
        policyChanged = true;
        anyChanged = true;
      }
      if (typeof patch.tunnelMode === 'string') {
        const nextTun = normalizeTunnelMode(patch.tunnelMode, '');
        if (!nextTun) throw new HttpError(400, `Invalid tunnel mode: ${patch.tunnelMode}`);
        if (nextTun !== ws.tunnelMode) {
          ws.tunnelMode = nextTun;
          anyChanged = true;
        }
      }
      if (typeof patch.includeTokenInLink === 'boolean' && patch.includeTokenInLink !== ws.includeTokenInLink) {
        ws.includeTokenInLink = patch.includeTokenInLink;
        anyChanged = true;
      }
      if (patch.disabledTools !== undefined) {
        ws.disabledTools = sanitizeDisabledTools(patch.disabledTools);
        policyChanged = true;
        anyChanged = true;
      }

      if (anyChanged) {
        // Note: serializeWorkspaceForDisk omits disableShell and skipJail so
        // disableShell: false and skipJail: true are NEVER persisted to disk.
        save();
      }
      if (policyChanged) {
        sessions.broadcastToolsListChanged();
      }
      scheduleDashboardPush('settings');
      return ws;
    };

    ws.toggleTools = ({ name, category, names, enabled } = {}) => {
      const enableFlag = !!enabled;
      const validMap = new Map(ws.toolRegistry.TOOLS.map(t => [t.name, t]));
      let changed = false;
      if (typeof name === 'string') {
        const toolObj = validMap.get(name);
        if (!toolObj) throw new HttpError(400, `Unknown tool: ${name}`);
        const vis = ws.toolRegistry.getToolVisibility(toolObj);
        if (vis.profileBlocked || vis.policyHidden) {
          throw new HttpError(
            400,
            vis.profileBlocked
              ? `Tool "${name}" is blocked by the active profile and cannot be toggled.`
              : `Tool "${name}" is hidden by current dashboard settings and cannot be toggled.`
          );
        }
        if (enableFlag) changed = ws.disabledTools.delete(name);
        else if (!ws.disabledTools.has(name)) { ws.disabledTools.add(name); changed = true; }
      } else if (typeof category === 'string') {
        for (const t of ws.toolRegistry.TOOLS) {
          if ((t.category || 'Other') !== category) continue;
          const vis = ws.toolRegistry.getToolVisibility(t);
          if (vis.profileBlocked || vis.policyHidden) continue;
          if (enableFlag) { if (ws.disabledTools.delete(t.name)) changed = true; }
          else { if (!ws.disabledTools.has(t.name)) { ws.disabledTools.add(t.name); changed = true; } }
        }
      } else if (Array.isArray(names)) {
        for (const n of names) {
          const toolObj = validMap.get(n);
          if (!toolObj) continue;
          const vis = ws.toolRegistry.getToolVisibility(toolObj);
          if (vis.profileBlocked || vis.policyHidden) continue;
          if (enableFlag) { if (ws.disabledTools.delete(n)) changed = true; }
          else { if (!ws.disabledTools.has(n)) { ws.disabledTools.add(n); changed = true; } }
        }
      } else {
        throw new HttpError(400, 'Provide name, category, or names with enabled boolean');
      }
      if (changed) {
        save();
        sessions.broadcastToolsListChanged();
        scheduleDashboardPush('tools');
      }
      return {
        changed,
        disabledTools: [...ws.disabledTools],
        toolsCount: ws.toolRegistry.toolList().length
      };
    };

    ws.setProfileId = (profileId) => {
      const targetId = String(profileId || '').trim();
      if (!targetId) throw new HttpError(400, 'Profile id is required');
      let normalizedId = targetId.toLowerCase();
      if (profileManager && typeof profileManager.getProfile === 'function') {
        const targetProf = profileManager.getProfile(targetId);
        if (!targetProf) {
          throw new HttpError(400, `Unknown profile: ${targetId}`);
        }
        if (!isActivatableProfile(targetProf)) {
          throw new HttpError(400, `Built-in profile "${targetProf.name}" cannot be activated directly. Click Modify to fork it into a custom profile first.`);
        }
        normalizedId = targetProf.id;
      }
      const changed = ws.profileId !== normalizedId;
      ws.profileId = normalizedId;
      ws.stopActiveReplSessions('profile-changed');
      save();
      if (changed) {
        sessions.broadcastToolsListChanged();
      }
      scheduleDashboardPush('profiles');
      return ws.getActiveProfile();
    };

    ws.softRestart = () => {
      ws.stopActiveReplSessions('soft-restart');
      if (ws.toolRegistry && typeof ws.toolRegistry.resetJobs === 'function') {
        ws.toolRegistry.resetJobs();
      }
      sessions.clear();
      telemetry.reset();
      if (ws.snapshots && typeof ws.snapshots.clearSnapshots === 'function') {
        ws.snapshots.clearSnapshots();
      }
      pushServerLog('info', 'server', `Workspace "${ws.name}" (${ws.id}) quick restart (sessions, history and jobs cleared)`, { workspaceId: ws.id });
      scheduleDashboardPush('restart');
    };

    ws.dispose = ({ keepPersisted = false } = {}) => {
      if (ws.toolRegistry && ws.toolRegistry.cliRunner && typeof ws.toolRegistry.cliRunner.dispose === 'function') {
        ws.toolRegistry.cliRunner.dispose();
      } else {
        ws.stopActiveReplSessions('dispose');
      }
      if (ws.toolRegistry && typeof ws.toolRegistry.stopAllJobs === 'function') {
        ws.toolRegistry.stopAllJobs();
      }
      sessions.clear({ keepPersisted });
      telemetry.clearInFlight();
    };

    ws.pathGuard = createPathGuard({
      getProjectRoot: () => ws.projectRoot,
      getExtraRoots: () => ws.extraRoots,
      isPrimaryReadOnly: () => !!ws.primaryReadOnly,
      isSkipJail: () => ws.skipJail,
      isDisableShell: () => ws.disableShell,
      isProtectSecrets: () => ws.protectSecrets
    });

    ws.snapshots = createSnapshotStore({
      pathGuard: ws.pathGuard,
      getProjectRoot: () => ws.projectRoot,
      pushServerLog
    });

    ws.toolRegistry = createToolRegistry({
      pathGuard: ws.pathGuard,
      snapshots: ws.snapshots,
      getProjectRoot: () => ws.projectRoot,
      getExtraRoots: () => ws.getExtraRootsWithStatus().filter(r => !r.missing),
      setProjectAsync: (p) => ws.setProjectAsync(p),
      isReadOnly: () => ws.readOnly,
      isPrimaryReadOnly: () => !!ws.primaryReadOnly,
      hasWritableExtraRoot: () => ws.extraRoots.some(r => !r.readOnly && !r.missing),
      isDisableShell: () => ws.disableShell,
      isSkipJail: () => ws.skipJail,
      isProtectSecrets: () => ws.protectSecrets,
      getDisabledTools: () => ws.disabledTools,
      getActiveProfile: () => ws.getActiveProfile(),
      loadPresets: () => {
        const detailed = loadPresetsDetailedForRoot(ws.projectRoot, ws.id);
        return (detailed && detailed.effectivePresets) ? detailed.effectivePresets : {};
      },
      redactSecrets: redactLogSecrets,
      onLog: (level, text) => pushServerLog(level || 'info', 'server', text, { workspaceId: ws.id }),
      nextCallId: allocateCallId,
      onJobsChanged: () => scheduleDashboardPush('jobs'),
      onJobActivity: () => scheduleDashboardPush('jobs'),
      onReplStateChanged: () => scheduleDashboardPush('repl'),
      onCallStarted: telemetry.recordCallStarted,
      onBatchProgress: () => scheduleDashboardPush('batch'),
      onCallCompleted: telemetry.recordCallCompleted
    });

    return ws;
  }

  function loadAll() {
    let raw = null;
    let fileExists = false;
    try {
      const text = fs.readFileSync(workspacesFile, 'utf8');
      fileExists = true;
      raw = JSON.parse(text);
    } catch {
      raw = null;
    }

    const persistedList = (raw && Array.isArray(raw.workspaces)) ? raw.workspaces : [];
    const savedDefault = persistedList.find(item => item && typeof item === 'object' && item.id === DEFAULT_WORKSPACE_ID) || null;
    let needsSave = !fileExists || !raw || !savedDefault || savedDefault.name !== DEFAULT_WORKSPACE_NAME;

    // 1. Always ensure 'default' exists first.
    const fallbackDefaultRoot = path.resolve(String(initialProjectRoot || process.cwd()));
    const hasSavedDefaultRoot = !hasExplicitProjectRoot && savedDefault && typeof savedDefault.primaryRoot === 'string';
    const savedDefaultTrimmed = hasSavedDefaultRoot ? savedDefault.primaryRoot.trim() : '';
    const defaultRoot = hasSavedDefaultRoot
      ? (savedDefaultTrimmed ? path.resolve(savedDefaultTrimmed) : '')
      : fallbackDefaultRoot;
    const defaultProfileSeed = (profileManager && typeof profileManager.getActiveProfile === 'function')
      ? (profileManager.getActiveProfile()?.id || 'default')
      : 'default';
    const normalizedInitialTunnel = normalizeTunnelMode(initialTunnelMode, 'cloudflare');

    const resolvedDefaultProfileId = resolveValidProfileId(savedDefault ? savedDefault.profileId : defaultProfileSeed, 'default');
    if (savedDefault && savedDefault.profileId && savedDefault.profileId !== resolvedDefaultProfileId) {
      needsSave = true;
    }
    const defaultCfg = {
      id: DEFAULT_WORKSPACE_ID,
      name: DEFAULT_WORKSPACE_NAME,
      primaryRoot: defaultRoot,
      primaryReadOnly: Boolean(defaultRoot && !hasExplicitProjectRoot && savedDefault?.primaryReadOnly),
      extraRoots: defaultRoot ? sanitizePersistedExtraRoots(savedDefault?.extraRoots, defaultRoot) : [],
      profileId: resolvedDefaultProfileId,
      readOnly: (hasReadOnlyOverride || initialReadOnly === true)
        ? !!initialReadOnly
        : (savedDefault && typeof savedDefault.readOnly === 'boolean' ? savedDefault.readOnly : !!initialReadOnly),
      disableShell: !!initialDisableShell,
      skipJail: !!initialSkipJail,
      protectSecrets: (hasProtectSecretsOverride || initialProtectSecrets === false)
        ? initialProtectSecrets !== false
        : (savedDefault && typeof savedDefault.protectSecrets === 'boolean' ? savedDefault.protectSecrets : initialProtectSecrets !== false),
      disabledTools: savedDefault && Array.isArray(savedDefault.disabledTools)
        ? savedDefault.disabledTools
        : initialDisabledTools,
      tunnelMode: hasTunnelModeOverride
        ? normalizedInitialTunnel
        : ((savedDefault && typeof savedDefault.tunnelMode === 'string')
          ? normalizeTunnelMode(savedDefault.tunnelMode, normalizedInitialTunnel)
          : normalizedInitialTunnel),
      includeTokenInLink: (savedDefault && typeof savedDefault.includeTokenInLink === 'boolean')
        ? savedDefault.includeTokenInLink
        : !!initialIncludeTokenInLink,
      instantToken: (() => {
        const savedTok = typeof savedDefault?.instantToken === 'string' ? savedDefault.instantToken.trim() : '';
        if (VALID_TOKEN_RE.test(savedTok)) return savedTok;
        needsSave = true;
        return generateInstantToken();
      })(),
      createdAt: (typeof savedDefault?.createdAt === 'string' && savedDefault.createdAt)
        ? savedDefault.createdAt
        : new Date().toISOString()
    };

    const defaultWs = buildWorkspaceContext(defaultCfg);
    workspaces.set(DEFAULT_WORKSPACE_ID, defaultWs);

    // 2. Restore persisted non-default workspaces.
    for (const item of persistedList) {
      if (workspaces.size >= MAX_WORKSPACES) break;
      if (!item || typeof item !== 'object') continue;
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      if (!id || id === DEFAULT_WORKSPACE_ID || !VALID_WORKSPACE_ID_RE.test(id)) continue;
      if (workspaces.has(id)) continue;

      const hasSavedPrimaryStr = typeof item.primaryRoot === 'string';
      const rawPrimary = hasSavedPrimaryStr ? item.primaryRoot.trim() : fallbackDefaultRoot;
      const absPrimary = rawPrimary ? path.resolve(rawPrimary) : '';

      let token = typeof item.instantToken === 'string' ? item.instantToken.trim() : '';
      if (!VALID_TOKEN_RE.test(token)) {
        token = generateInstantToken();
        needsSave = true;
      }

      const resolvedWsProfileId = resolveValidProfileId(item.profileId, 'default');
      if (item.profileId && item.profileId !== resolvedWsProfileId) {
        needsSave = true;
      }
      const wsCfg = {
        id,
        name: sanitizePersistedName(item.name, absPrimary ? folderBaseName(absPrimary, id) : id),
        primaryRoot: absPrimary,
        primaryReadOnly: Boolean(absPrimary && item.primaryReadOnly),
        extraRoots: absPrimary ? sanitizePersistedExtraRoots(item.extraRoots, absPrimary) : [],
        profileId: resolvedWsProfileId,
        readOnly: !!item.readOnly,
        // SECURITY INVARIANT: always reset shell off & jail on at startup
        disableShell: true,
        skipJail: false,
        protectSecrets: item.protectSecrets !== false,
        disabledTools: Array.isArray(item.disabledTools) ? item.disabledTools : [],
        tunnelMode: typeof item.tunnelMode === 'string'
          ? normalizeTunnelMode(item.tunnelMode, 'none')
          : normalizedInitialTunnel,
        includeTokenInLink: typeof item.includeTokenInLink === 'boolean'
          ? item.includeTokenInLink
          : false,
        instantToken: token,
        createdAt: (typeof item.createdAt === 'string' && item.createdAt)
          ? item.createdAt
          : new Date().toISOString()
      };

      const ws = buildWorkspaceContext(wsCfg);
      workspaces.set(id, ws);
      if (ws.rootMissing) {
        pushServerLog('warn', 'server', `Workspace "${ws.name}" (${ws.id}) primary folder is missing: ${ws.projectRoot}`, { workspaceId: ws.id });
      }
    }

    // 3. One-time pre-v3.0.0 migration: turn remaining valid recent-projects folders into local-only workspaces.
    if (!fileExists && Array.isArray(legacyRecentProjects) && legacyRecentProjects.length > 0) {
      const seenRoots = new Set(defaultRoot ? [canonicalDirKey(defaultRoot)] : []);
      let migratedCount = 0;
      for (const rawDir of legacyRecentProjects) {
        if (workspaces.size >= MAX_WORKSPACES) break;
        if (typeof rawDir !== 'string' || !rawDir.trim() || /[\r\n\0]/.test(rawDir)) continue;
        const absDir = path.resolve(rawDir.trim());
        if (!dirExistsSync(absDir)) continue;
        const dirKey = canonicalDirKey(absDir);
        if (seenRoots.has(dirKey)) continue;
        seenRoots.add(dirKey);

        const id = generateWorkspaceId(workspaces);
        const token = generateInstantToken();
        const migratedWs = buildWorkspaceContext({
          id,
          name: folderBaseName(absDir, id),
          primaryRoot: absDir,
          extraRoots: [],
          profileId: 'default',
          readOnly: false,
          disableShell: true,
          skipJail: false,
          protectSecrets: true,
          disabledTools: [],
          tunnelMode: 'none',
          includeTokenInLink: false,
          instantToken: token,
          createdAt: new Date().toISOString()
        });
        workspaces.set(id, migratedWs);
        migratedCount++;
        needsSave = true;
      }
      if (migratedCount > 0) {
        pushServerLog('info', 'server', `Migrated ${migratedCount} recent folder(s) into local-only workspaces`);
      }
    }

    if (needsSave) {
      try { save(); } catch (err) {
        pushServerLog('warn', 'server', `Could not persist initial workspaces.json: ${err?.message || 'write error'}`);
      }
    }
  }

  function normalizeWorkspaceLookupId(id) {
    const clean = String(id || '').trim();
    return clean === DEFAULT_WORKSPACE_ROUTE_ID ? DEFAULT_WORKSPACE_ID : clean;
  }

  function requireWorkspace(id) {
    const ws = workspaces.get(normalizeWorkspaceLookupId(id));
    if (!ws) throw new HttpError(404, `Unknown workspace: ${id || '(empty)'}`);
    return ws;
  }

  function listWorkspaces() {
    return [...workspaces.values()];
  }

  function listSummaries({ refreshMissing = false } = {}) {
    return [...workspaces.values()].map(ws => {
      if (refreshMissing) {
        ws.rootMissing = ws.projectRoot ? !dirExistsSync(ws.projectRoot) : false;
      }
      return {
        id: ws.id,
        name: ws.name,
        isDefault: ws.isDefault,
        primaryRoot: ws.projectRoot,
        rootMissing: ws.rootMissing,
        extraRootsCount: ws.extraRoots.length,
        foldersCount: (ws.projectRoot ? 1 : 0) + ws.extraRoots.length,
        activeProfileId: ws.getActiveProfile().id,
        readOnly: ws.readOnly,
        disableShell: ws.disableShell,
        skipJail: ws.skipJail,
        protectSecrets: ws.protectSecrets,
        tunnelMode: ws.tunnelMode,
        includeTokenInLink: !!ws.includeTokenInLink,
        activeSessions: ws.sessions.getActiveCount(),
        inFlightCalls: ws.telemetry.inFlightCalls.size,
        totalCalls: ws.telemetry.totalCalls,
        totalErrors: ws.telemetry.totalErrors
      };
    });
  }

  function getWorkspace(id) {
    return workspaces.get(normalizeWorkspaceLookupId(id)) || null;
  }

  function getDefaultWorkspace() {
    return workspaces.get(DEFAULT_WORKSPACE_ID);
  }

  function hasWorkspace(id) {
    return workspaces.has(normalizeWorkspaceLookupId(id));
  }

  function createWorkspace({
    name,
    primaryRoot = '',
    extraRoots = [],
    profileId = 'default',
    readOnly = false,
    protectSecrets = true,
    tunnelMode = 'none',
    includeTokenInLink = false
  } = {}) {
    if (workspaces.size >= MAX_WORKSPACES) {
      throw new HttpError(400, `Maximum of ${MAX_WORKSPACES} workspaces reached`);
    }
    const cleanName = validateWorkspaceName(name);
    let rawPrimary = typeof primaryRoot === 'string' ? primaryRoot.trim() : '';
    let remainingExtras = Array.isArray(extraRoots) ? extraRoots.slice() : [];
    let promotedPrimaryReadOnly = false;
    if (!rawPrimary && remainingExtras.length > 0) {
      const first = remainingExtras.shift();
      rawPrimary = (first && typeof first.path === 'string') ? first.path.trim() : '';
      promotedPrimaryReadOnly = !!(first && first.readOnly);
    }
    let absPrimary = '';
    if (rawPrimary) {
      if (/[\r\n\0]/.test(rawPrimary)) {
        throw new HttpError(400, 'primaryRoot must be a valid directory path');
      }
      absPrimary = path.resolve(rawPrimary);
      if (!dirExistsSync(absPrimary)) {
        throw new HttpError(400, `Not a folder: ${rawPrimary}`);
      }
    }
    const targetProfileId = String(profileId || 'default').trim() || 'default';
    if (profileManager && typeof profileManager.getProfile === 'function') {
      const targetProf = profileManager.getProfile(targetProfileId);
      if (!targetProf) {
        throw new HttpError(400, `Unknown profile: ${targetProfileId}`);
      }
      if (!isActivatableProfile(targetProf)) {
        throw new HttpError(400, `Built-in profile "${targetProf.name}" cannot be activated directly. Fork it into a custom profile first.`);
      }
    }
    const cleanTunnelMode = normalizeTunnelMode(tunnelMode, '');
    if (!cleanTunnelMode) {
      throw new HttpError(400, `Invalid tunnel mode: ${tunnelMode}`);
    }

    const validatedExtra = absPrimary
      ? validateExtraRootInput({ projectRoot: absPrimary }, remainingExtras)
      : [];
    const id = generateWorkspaceId(workspaces);
    const instantToken = generateInstantToken();

    const ws = buildWorkspaceContext({
      id,
      name: cleanName,
      primaryRoot: absPrimary,
      primaryReadOnly: promotedPrimaryReadOnly,
      extraRoots: validatedExtra,
      profileId: targetProfileId,
      readOnly: !!readOnly,
      disableShell: true,
      skipJail: false,
      protectSecrets: protectSecrets !== false,
      disabledTools: [],
      tunnelMode: cleanTunnelMode,
      includeTokenInLink: !!includeTokenInLink,
      instantToken,
      createdAt: new Date().toISOString()
    });

    workspaces.set(id, ws);
    save();
    pushServerLog('info', 'server', `Created workspace "${ws.name}" (${ws.id}) -> ${ws.projectRoot || '(no active folder)'}`, { workspaceId: ws.id });
    scheduleDashboardPush('workspaces');
    return ws;
  }

  function renameWorkspace(id, name) {
    const ws = requireWorkspace(id);
    if (ws.id === DEFAULT_WORKSPACE_ID) {
      throw new HttpError(400, 'Cannot rename the default workspace', 'DEFAULT_WORKSPACE_PROTECTED');
    }
    const cleanName = validateWorkspaceName(name);
    ws.name = cleanName;
    save();
    scheduleDashboardPush('workspaces');
    return ws;
  }

  function deleteWorkspace(id) {
    const ws = requireWorkspace(id);
    if (ws.id === DEFAULT_WORKSPACE_ID) {
      throw new HttpError(400, 'Cannot delete the default workspace', 'DEFAULT_WORKSPACE_PROTECTED');
    }
    ws.dispose();
    workspaces.delete(ws.id);
    save();
    pushServerLog('info', 'server', `Deleted workspace "${ws.name}" (${ws.id})`);
    scheduleDashboardPush('workspaces');
    return { deleted: true, id: ws.id };
  }

  function rotateWorkspaceToken(id) {
    const ws = requireWorkspace(id);
    const fresh = generateInstantToken();
    ws.instantToken = fresh;
    registerRedactSecret(fresh);
    const closedSessions = ws.sessions.clear();
    save();
    pushServerLog('info', 'server', `Rotated workspace token for "${ws.name}" (${ws.id})`, { workspaceId: ws.id });
    scheduleDashboardPush('workspaces');
    return { workspaceId: ws.id, token: fresh, closedSessions };
  }

  function addExtraRoot(id, { alias, path: rootPath, readOnly = false } = {}) {
    const ws = requireWorkspace(id);
    if (ws.extraRoots.length >= MAX_EXTRA_ROOTS) {
      throw new HttpError(400, `Maximum of ${MAX_EXTRA_ROOTS} extra roots per workspace reached`);
    }
    const cleanAlias = normalizeAndValidateAlias(alias);
    const aliasKey = cleanAlias.toLowerCase();
    if (ws.extraRoots.some(r => r.alias.toLowerCase() === aliasKey)) {
      throw new HttpError(400, `Root alias "${cleanAlias}" already exists in this workspace`);
    }
    const rawPath = typeof rootPath === 'string' ? rootPath.trim() : '';
    if (!rawPath || /[\r\n\0]/.test(rawPath)) {
      throw new HttpError(400, 'Root path must be a valid directory path');
    }
    const absPath = path.resolve(rawPath);
    if (!dirExistsSync(absPath)) {
      throw new HttpError(400, `Not a folder: ${rootPath}`);
    }
    const targetKey = canonicalDirKey(absPath);
    if (ws.projectRoot && targetKey === canonicalDirKey(ws.projectRoot)) {
      throw new HttpError(400, 'Extra root path matches the primary workspace root');
    }
    if (ws.extraRoots.some(r => canonicalDirKey(r.path) === targetKey)) {
      throw new HttpError(400, 'Extra root path is already mounted in this workspace');
    }
    const entry = {
      alias: cleanAlias,
      path: absPath,
      readOnly: !!readOnly,
      missing: false
    };
    ws.extraRoots.push(entry);
    save();
    ws.sessions.broadcastToolsListChanged();
    ws.sessions.broadcastResourcesListChanged();
    scheduleDashboardPush('workspaces');
    return { alias: entry.alias, path: entry.path, readOnly: entry.readOnly, missing: false };
  }

  function updateExtraRoot(id, alias, { readOnly, newAlias } = {}) {
    const ws = requireWorkspace(id);
    const targetKey = String(alias || '').trim().toLowerCase();
    const entry = ws.extraRoots.find(r => r.alias.toLowerCase() === targetKey);
    if (!entry) {
      throw new HttpError(404, `Extra root "${alias}" not found in workspace "${ws.id}"`);
    }
    if (newAlias !== undefined && newAlias !== null && String(newAlias).trim() !== '') {
      const cleanNew = normalizeAndValidateAlias(newAlias);
      const newKey = cleanNew.toLowerCase();
      if (newKey !== entry.alias.toLowerCase() && ws.extraRoots.some(r => r.alias.toLowerCase() === newKey)) {
        throw new HttpError(400, `Root alias "${cleanNew}" already exists in this workspace`);
      }
      entry.alias = cleanNew;
    }
    if (typeof readOnly === 'boolean') {
      entry.readOnly = readOnly;
    }
    entry.missing = !dirExistsSync(entry.path);
    save();
    ws.sessions.broadcastToolsListChanged();
    ws.sessions.broadcastResourcesListChanged();
    scheduleDashboardPush('workspaces');
    return { alias: entry.alias, path: entry.path, readOnly: entry.readOnly, missing: entry.missing };
  }

  function removeExtraRoot(id, alias) {
    const ws = requireWorkspace(id);
    const targetKey = String(alias || '').trim().toLowerCase();
    const idx = ws.extraRoots.findIndex(r => r.alias.toLowerCase() === targetKey);
    if (idx < 0) {
      throw new HttpError(404, `Extra root "${alias}" not found in workspace "${ws.id}"`);
    }
    const [removed] = ws.extraRoots.splice(idx, 1);
    save();
    ws.sessions.broadcastToolsListChanged();
    ws.sessions.broadcastResourcesListChanged();
    scheduleDashboardPush('workspaces');
    return { removed: true, alias: removed.alias };
  }

  async function addFolder(id, rawPath) {
    const ws = requireWorkspace(id);
    const cleanPath = typeof rawPath === 'string' ? rawPath.trim() : '';
    if (!cleanPath || /[\r\n\0]/.test(cleanPath)) {
      throw new HttpError(400, 'Folder path must be a valid directory path');
    }
    const absPath = path.resolve(cleanPath);
    if (!dirExistsSync(absPath)) {
      throw new HttpError(400, `Not a folder: ${rawPath}`);
    }
    const targetKey = canonicalDirKey(absPath);
    if (ws.projectRoot && targetKey === canonicalDirKey(ws.projectRoot)) {
      throw new HttpError(400, 'Folder is already in this workspace');
    }
    if (ws.extraRoots.some(r => canonicalDirKey(r.path) === targetKey)) {
      throw new HttpError(400, 'Folder is already in this workspace');
    }
    if (!ws.projectRoot) {
      await ws.setProjectAsync(absPath);
      return {
        isPrimary: true,
        alias: '',
        path: ws.projectRoot,
        name: rawFolderDisplayName(ws.projectRoot, ws.projectRoot),
        folders: ws.getFoldersList()
      };
    }
    if (ws.extraRoots.length >= MAX_EXTRA_ROOTS) {
      throw new HttpError(400, `Maximum of ${MAX_EXTRA_ROOTS + 1} folders per workspace reached`);
    }
    const alias = deriveUniqueAlias(ws, absPath);
    const entry = {
      alias,
      path: absPath,
      readOnly: false,
      missing: false
    };
    ws.extraRoots.push(entry);
    save();
    ws.sessions.broadcastToolsListChanged();
    ws.sessions.broadcastResourcesListChanged();
    scheduleDashboardPush('workspaces');
    return {
      isPrimary: false,
      alias: entry.alias,
      path: entry.path,
      name: rawFolderDisplayName(entry.path, entry.alias),
      folders: ws.getFoldersList()
    };
  }

  function removeFolder(id, { index, path: targetPath, alias } = {}) {
    const ws = requireWorkspace(id);
    let removePrimary = false;
    let extraIdx = -1;

    if (Number.isInteger(index)) {
      if (index === 0) {
        if (!ws.projectRoot) throw new HttpError(404, 'No folder at index 0');
        removePrimary = true;
      } else if (index >= 1) {
        extraIdx = index - (ws.projectRoot ? 1 : 0);
        if (extraIdx < 0 || extraIdx >= ws.extraRoots.length) {
          throw new HttpError(404, `No folder at index ${index}`);
        }
      } else {
        throw new HttpError(400, 'Invalid folder index');
      }
    } else if (typeof alias === 'string' && alias.trim()) {
      const aliasKey = alias.trim().toLowerCase();
      extraIdx = ws.extraRoots.findIndex(r => r.alias.toLowerCase() === aliasKey);
      if (extraIdx < 0) {
        throw new HttpError(404, `Folder alias "${alias}" not found in workspace "${ws.id}"`);
      }
    } else if (typeof targetPath === 'string' && targetPath.trim()) {
      const targetKey = canonicalDirKey(targetPath.trim());
      if (ws.projectRoot && canonicalDirKey(ws.projectRoot) === targetKey) {
        removePrimary = true;
      } else {
        extraIdx = ws.extraRoots.findIndex(r => canonicalDirKey(r.path) === targetKey);
        if (extraIdx < 0) {
          throw new HttpError(404, `Folder "${targetPath}" not found in workspace "${ws.id}"`);
        }
      }
    } else {
      throw new HttpError(400, 'Provide index, path, or alias to remove a folder');
    }

    let removedPath = '';
    if (removePrimary) {
      removedPath = ws.projectRoot;
      ws.stopActiveReplSessions('project-changed');
      if (ws.toolRegistry && typeof ws.toolRegistry.clearCommandDedupCache === 'function') {
        ws.toolRegistry.clearCommandDedupCache();
      }
      if (ws.extraRoots.length > 0) {
        const promoted = ws.extraRoots.shift();
        ws.projectRoot = promoted.path;
        ws.primaryReadOnly = !!promoted.readOnly;
        ws.rootMissing = !dirExistsSync(ws.projectRoot);
      } else {
        ws.projectRoot = '';
        ws.primaryReadOnly = false;
        ws.rootMissing = false;
      }
    } else {
      const [removed] = ws.extraRoots.splice(extraIdx, 1);
      removedPath = removed.path;
    }

    save();
    ws.sessions.broadcastToolsListChanged();
    ws.sessions.broadcastResourcesListChanged();
    scheduleDashboardPush('project');
    return {
      removed: true,
      removedPath,
      project: ws.projectRoot,
      extraRoots: ws.getExtraRootsWithStatus(),
      folders: ws.getFoldersList()
    };
  }

  function pruneAllIdleSessions() {
    for (const ws of workspaces.values()) {
      ws.sessions.pruneIdleSessions();
      ws.telemetry.pruneRecentRpcCalls();
    }
  }

  function stopAll() {
    savePersistedMcpSessionsSync();
    for (const ws of workspaces.values()) {
      try { ws.dispose({ keepPersisted: true }); } catch {}
    }
  }

  loadAll();
  loadPersistedMcpSessions();

  return {
    workspacesFile,
    listWorkspaces,
    listSummaries,
    getWorkspace,
    getDefaultWorkspace,
    hasWorkspace,
    createWorkspace,
    renameWorkspace,
    deleteWorkspace,
    rotateWorkspaceToken,
    addExtraRoot,
    updateExtraRoot,
    removeExtraRoot,
    addFolder,
    removeFolder,
    save,
    pruneAllIdleSessions,
    stopAll
  };
}

module.exports = {
  WORKSPACES_SCHEMA_VERSION,
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_ROUTE_ID,
  DEFAULT_WORKSPACE_NAME,
  VALID_WORKSPACE_ID_RE,
  MAX_WORKSPACES,
  MAX_EXTRA_ROOTS,
  RESULT_PREVIEW_TOOLS,
  createWorkspaceManager
};
