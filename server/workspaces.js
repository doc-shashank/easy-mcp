'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const security = require('./security');
const { HttpError, createPathGuard, realpathOrAncestor } = security;
const { createSnapshotStore } = require('./snapshots');
const { createToolRegistry, formatCallSummary, formatCallSummaryTokens } = require('./tools');

const WORKSPACES_SCHEMA_VERSION = 1;
const DEFAULT_WORKSPACE_ID = 'default';
const DEFAULT_WORKSPACE_NAME = 'Default Workspace';
const VALID_WORKSPACE_ID_RE = /^(?:default|ws_[a-f0-9]{6,12})$/;
const MAX_WORKSPACES = 20;
const MAX_EXTRA_ROOTS = 12;

const MAX_RECENT_CALLS = 120;
const MAX_SESSION_EVENTS = 60;
const MAX_MCP_SESSIONS = 50;
const SESSION_IDLE_MS = 8 * 60 * 60 * 1000;
const SESSION_PROBE_IDLE_MS = 15 * 60 * 1000;
const RPC_DEDUP_TTL_MS = 60000;
const RPC_DEDUP_MAX = 200;

const VALID_TOKEN_RE = /^[A-Za-z0-9._~-]{12,256}$/;
const VALID_TUNNEL_MODES = new Set(['cloudflare', 'funnel', 'none']);
const FALLBACK_ROOT_ALIAS_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const RESERVED_ROOT_ALIASES = new Set(['primary', 'default']);

function normalizeTunnelMode(raw, fallback = 'none') {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return VALID_TUNNEL_MODES.has(s) ? s : fallback;
}

function folderBaseName(dir, fallback = 'Default') {
  const clean = String(dir || '').replace(/[\\/]+$/, '');
  const base = path.basename(clean);
  return sanitizePersistedName(base, fallback);
}

function rawFolderDisplayName(dir, fallback = '') {
  const clean = String(dir || '').replace(/[\\/]+$/, '');
  const base = path.basename(clean);
  return base || clean || fallback;
}

const RESULT_PREVIEW_TOOLS = new Set([
  'execute_command', 'run_preset', 'background_job',
  'project_summary', 'list_directory', 'find_files', 'get_file_info', 'git',
  'dotnet_build', 'dotnet_test', 'dotnet_format', 'dotnet_project',
  'cargo_check', 'cargo_build', 'cargo_test', 'cargo_lint',
  'node_script', 'node_test', 'node_typecheck',
  'python_test', 'python_lint', 'python_typecheck',
  'available_paths', 'execute',
  'batch', 'batch_read', 'batch_search'
]);

function dirExistsSync(p) {
  try {
    if (!p || typeof p !== 'string') return false;
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function canonicalDirKey(dir) {
  const abs = path.resolve(String(dir || ''));
  const canon = dirExistsSync(abs) ? realpathOrAncestor(abs) : abs;
  return process.platform === 'win32' ? canon.toLowerCase() : canon;
}

function validateWorkspaceName(raw) {
  const s = String(raw ?? '').trim();
  if (!s) throw new HttpError(400, 'Workspace name is required');
  if (/[\r\n\0]/.test(s)) throw new HttpError(400, 'Workspace name must be a single line');
  if (s.length > 40) throw new HttpError(400, 'Workspace name must be at most 40 characters');
  return s;
}

function sanitizePersistedName(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const s = raw.replace(/[\r\n\0]+/g, ' ').trim().slice(0, 40);
  return s || fallback;
}

function normalizeAndValidateAlias(rawAlias) {
  let clean;
  if (typeof security.validateRootAlias === 'function') {
    try {
      clean = String(security.validateRootAlias(rawAlias)).trim();
    } catch (err) {
      throw new HttpError(400, err?.message || 'Invalid root alias');
    }
  } else {
    clean = String(rawAlias ?? '').trim();
    if (!FALLBACK_ROOT_ALIAS_RE.test(clean)) {
      throw new HttpError(400, 'Root alias must match /^[a-z0-9][a-z0-9_-]{0,31}$/i');
    }
  }
  if (RESERVED_ROOT_ALIASES.has(clean.toLowerCase())) {
    throw new HttpError(400, `Root alias "${clean}" is reserved`);
  }
  return clean;
}

function generateInstantToken() {
  return crypto.randomBytes(24).toString('hex');
}

function generateWorkspaceId(existing) {
  for (let i = 0; i < 64; i++) {
    const id = 'ws_' + crypto.randomBytes(3).toString('hex');
    if (!existing.has(id)) return id;
  }
  // Extremely unlikely fallback within VALID_WORKSPACE_ID_RE
  return 'ws_' + crypto.randomBytes(6).toString('hex');
}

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
  const workspaces = new Map();
  let localCallSeq = 0;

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

  function sanitizeDisabledTools(raw) {
    const out = new Set();
    if (!raw) return out;
    const iter = raw instanceof Set ? raw : (Array.isArray(raw) ? raw : []);
    for (const item of iter) {
      if (typeof item === 'string' && item.trim().length > 0) {
        out.add(item.trim());
      }
    }
    return out;
  }

  function sanitizePersistedExtraRoots(rawRoots, primaryRoot) {
    const out = [];
    if (!Array.isArray(rawRoots)) return out;
    const seenAliases = new Set();
    const seenPaths = new Set();
    if (primaryRoot) {
      seenPaths.add(canonicalDirKey(primaryRoot));
    }
    for (const item of rawRoots) {
      if (out.length >= MAX_EXTRA_ROOTS) break;
      if (!item || typeof item !== 'object') continue;
      let alias;
      try {
        alias = normalizeAndValidateAlias(item.alias);
      } catch {
        continue;
      }
      const aliasKey = alias.toLowerCase();
      if (seenAliases.has(aliasKey)) continue;
      const rawPath = typeof item.path === 'string' ? item.path.trim() : '';
      if (!rawPath || /[\r\n\0]/.test(rawPath)) continue;
      const absPath = path.resolve(rawPath);
      const pathKey = canonicalDirKey(absPath);
      if (seenPaths.has(pathKey)) continue;
      seenAliases.add(aliasKey);
      seenPaths.add(pathKey);
      out.push({
        alias,
        path: absPath,
        readOnly: !!item.readOnly,
        missing: !dirExistsSync(absPath)
      });
    }
    return out;
  }

  function validateExtraRootInput(ws, rawRoots) {
    if (!Array.isArray(rawRoots)) {
      throw new HttpError(400, 'extraRoots must be an array');
    }
    if (rawRoots.length > MAX_EXTRA_ROOTS) {
      throw new HttpError(400, `Maximum of ${MAX_EXTRA_ROOTS} extra roots per workspace reached`);
    }
    const out = [];
    const seenAliases = new Set();
    const seenPaths = new Set(ws.projectRoot ? [canonicalDirKey(ws.projectRoot)] : []);
    for (const item of rawRoots) {
      if (!item || typeof item !== 'object') {
        throw new HttpError(400, 'Each extra root must be an object with alias and path');
      }
      const alias = normalizeAndValidateAlias(item.alias);
      const aliasKey = alias.toLowerCase();
      if (seenAliases.has(aliasKey)) {
        throw new HttpError(400, `Duplicate root alias "${alias}"`);
      }
      const rawPath = typeof item.path === 'string' ? item.path.trim() : '';
      if (!rawPath || /[\r\n\0]/.test(rawPath)) {
        throw new HttpError(400, `Extra root "${alias}": valid directory path is required`);
      }
      const absPath = path.resolve(rawPath);
      if (!dirExistsSync(absPath)) {
        throw new HttpError(400, `Extra root "${alias}": not a folder: ${rawPath}`);
      }
      const pathKey = canonicalDirKey(absPath);
      if (seenPaths.has(pathKey)) {
        throw new HttpError(400, `Extra root "${alias}" duplicates an existing root path`);
      }
      seenAliases.add(aliasKey);
      seenPaths.add(pathKey);
      out.push({
        alias,
        path: absPath,
        readOnly: !!item.readOnly,
        missing: false
      });
    }
    return out;
  }

  function serializeWorkspaceForDisk(ws) {
    return {
      id: ws.id,
      name: ws.name,
      primaryRoot: ws.projectRoot,
      ...(ws.primaryReadOnly ? { primaryReadOnly: true } : {}),
      extraRoots: ws.extraRoots.map(r => ({
        alias: r.alias,
        path: r.path,
        readOnly: !!r.readOnly
      })),
      profileId: ws.profileId || 'default',
      readOnly: !!ws.readOnly,
      protectSecrets: !!ws.protectSecrets,
      disabledTools: [...ws.disabledTools].sort(),
      tunnelMode: normalizeTunnelMode(ws.tunnelMode, ws.isDefault ? 'cloudflare' : 'none'),
      includeTokenInLink: !!ws.includeTokenInLink,
      instantToken: ws.isDefault ? null : (ws.instantToken || null),
      createdAt: ws.createdAt
    };
  }

  function save() {
    const payload = {
      version: WORKSPACES_SCHEMA_VERSION,
      workspaces: [...workspaces.values()].map(serializeWorkspaceForDisk)
    };
    const tmp = `${workspacesFile}.tmp.${process.pid}.${Date.now()}`;
    try {
      fs.mkdirSync(easyMcpHome, { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, workspacesFile);
      if (process.platform !== 'win32') fs.chmodSync(workspacesFile, 0o600);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch {}
      throw new HttpError(500, `Failed to save workspaces: ${err?.message || 'write error'}`);
    }
  }

  function buildWorkspaceContext(cfg) {
    const isDefault = cfg.id === DEFAULT_WORKSPACE_ID;
    const rawPrimary = typeof cfg.primaryRoot === 'string' ? cfg.primaryRoot.trim() : '';
    const resolvedRoot = rawPrimary ? path.resolve(rawPrimary) : '';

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
      instantToken: isDefault ? null : (cfg.instantToken || null),

      startedAt: Date.now(),
      totalCalls: 0,
      totalErrors: 0,
      recentCalls: [],
      inFlightCalls: new Map(),
      recentRpcCalls: new Map(),
      mcpSessions: new Map(),
      sseSessions: new Map(),
      sseSessionTokens: new Map(),
      sseSessionMeta: new Map(),
      sessionEvents: [],

      pathGuard: null,
      snapshots: null,
      toolRegistry: null
    };

    Object.defineProperty(ws, 'primaryRoot', {
      enumerable: false,
      configurable: true,
      get() { return ws.projectRoot; },
      set(v) { ws.projectRoot = v; }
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

    ws.logSessionEvent = (kind, action, id) => {
      ws.sessionEvents.unshift({
        ts: new Date().toISOString(),
        kind,
        action,
        id: String(id).slice(0, 8)
      });
      if (ws.sessionEvents.length > MAX_SESSION_EVENTS) {
        ws.sessionEvents.length = MAX_SESSION_EVENTS;
      }
      scheduleDashboardPush('sessions');
    };

    ws.noteSessionActivity = (sessionId) => {
      if (!sessionId) return;
      const now = Date.now();
      const mcpM = ws.mcpSessions.get(sessionId);
      const sseM = ws.sseSessionMeta.get(sessionId);
      if (mcpM) {
        mcpM.lastActivity = now;
        mcpM.calls = (mcpM.calls || 0) + 1;
        if (sseM) sseM.lastActivity = now;
      } else if (sseM) {
        sseM.lastActivity = now;
        sseM.calls = (sseM.calls || 0) + 1;
      }
    };

    ws.pruneIdleSessions = () => {
      const now = Date.now();
      for (const [id, m] of ws.mcpSessions) {
        if (ws.sseSessions.has(id)) continue;
        const idleLimit = (m.calls || 0) > 0 ? SESSION_IDLE_MS : SESSION_PROBE_IDLE_MS;
        if (now - (m.lastActivity || m.createdAt) > idleLimit) {
          ws.mcpSessions.delete(id);
          ws.logSessionEvent('streamable-http', 'expired', id);
        }
      }
      if (ws.mcpSessions.size > MAX_MCP_SESSIONS) {
        const oldest = [...ws.mcpSessions.entries()]
          .filter(([id]) => !ws.sseSessions.has(id))
          .sort((a, b) => (a[1].lastActivity || a[1].createdAt) - (b[1].lastActivity || b[1].createdAt));
        for (const [id] of oldest.slice(0, ws.mcpSessions.size - MAX_MCP_SESSIONS)) {
          ws.mcpSessions.delete(id);
          ws.logSessionEvent('streamable-http', 'evicted', id);
        }
      }
    };

    ws.closeSseSession = (sessionId, action = 'closed') => {
      const sseRes = ws.sseSessions.get(sessionId);
      const meta = ws.sseSessionMeta.get(sessionId);
      const hadAny =
        ws.sseSessions.delete(sessionId) |
        ws.sseSessionTokens.delete(sessionId) |
        ws.sseSessionMeta.delete(sessionId);
      if (sseRes) {
        try { if (!sseRes.writableEnded && !sseRes.destroyed) sseRes.end(); } catch {}
      }
      if (hadAny) ws.logSessionEvent(meta?.kind || 'sse', action, sessionId);
      return !!hadAny;
    };

    ws.revokeOAuthSessions = (clientId = null) => {
      let closed = 0;
      for (const [sid, entry] of [...ws.sseSessionTokens.entries()]) {
        if (entry && entry.kind === 'oauth' && (!clientId || entry.clientId === clientId)) {
          if (ws.closeSseSession(sid, 'revoked')) closed++;
        }
      }
      for (const [sid, meta] of [...ws.mcpSessions.entries()]) {
        if (meta && meta.authKind === 'oauth' && (!clientId || meta.clientId === clientId)) {
          ws.mcpSessions.delete(sid);
          ws.logSessionEvent('streamable-http', 'revoked', sid);
          if (ws.sseSessions.has(sid) || ws.sseSessionTokens.has(sid) || ws.sseSessionMeta.has(sid)) {
            ws.closeSseSession(sid, 'revoked');
          }
          closed++;
        }
      }
      return closed;
    };

    ws.clearTrackedSessions = () => {
      const count = new Set([...ws.mcpSessions.keys(), ...ws.sseSessions.keys()]).size;
      for (const res of ws.sseSessions.values()) {
        try { if (!res.writableEnded && !res.destroyed) res.end(); } catch {}
      }
      ws.sseSessions.clear();
      ws.sseSessionTokens.clear();
      ws.mcpSessions.clear();
      ws.sseSessionMeta.clear();
      ws.sessionEvents.length = 0;
      return count;
    };

    ws.pruneRecentRpcCalls = () => {
      const now = Date.now();
      for (const [k, entry] of ws.recentRpcCalls.entries()) {
        if (!entry.inFlight && now - entry.ts > RPC_DEDUP_TTL_MS) {
          ws.recentRpcCalls.delete(k);
        }
      }
      while (ws.recentRpcCalls.size > RPC_DEDUP_MAX) {
        const oldestKey = ws.recentRpcCalls.keys().next().value;
        if (oldestKey === undefined) break;
        ws.recentRpcCalls.delete(oldestKey);
      }
    };

    ws.broadcastToolsListChanged = () => {
      const payload = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n\n`;
      for (const res of ws.sseSessions.values()) {
        try { res.write(payload); } catch {}
      }
      scheduleDashboardPush('tools');
    };

    ws.broadcastResourcesListChanged = () => {
      const payload = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' })}\n\n`;
      for (const res of ws.sseSessions.values()) {
        try { res.write(payload); } catch {}
      }
    };

    ws.stopActiveReplSessions = (reason = '') => {
      if (ws.toolRegistry && ws.toolRegistry.cliRunner && typeof ws.toolRegistry.cliRunner.stopAllReplSessions === 'function') {
        ws.toolRegistry.cliRunner.stopAllReplSessions(reason || 'reset');
      }
    };

    ws.recordCall = (tool, ok, ms, extra = {}) => {
      ws.totalCalls++;
      if (!ok) ws.totalErrors++;
      let argsStr = '';
      try { argsStr = JSON.stringify(extra.args ?? {}); } catch { argsStr = String(extra.args); }
      const fullArgs = argsStr.slice(0, 20000);
      const fullError = extra.error ? String(extra.error).slice(0, 20000) : '';
      const fullResult = (ok && RESULT_PREVIEW_TOOLS.has(tool) && extra.result != null)
        ? redactLogSecrets(String(extra.result)).slice(0, 20000)
        : '';
      const summaryTokens = formatCallSummaryTokens(tool, extra.args, extra.meta);
      const summary = extra.summary || formatCallSummary(tool, extra.args, extra.meta);
      const callId = extra.id || allocateCallId();
      const tsVal = extra.ts || new Date().toISOString();
      const startedAtVal = typeof extra.startedAt === 'number' && Number.isFinite(extra.startedAt)
        ? extra.startedAt
        : (Date.parse(tsVal) || Date.now());
      const entry = {
        id: callId,
        ts: tsVal,
        startedAt: startedAtVal,
        tool,
        ok,
        ms,
        summary: String(summary || '').slice(0, 300),
        summaryTokens,
        meta: extra.meta || null,
        args: fullArgs.slice(0, 400),
        error: fullError.slice(0, 600),
        argsFull: fullArgs,
        errorFull: fullError,
        resultFull: fullResult,
        sessionId: extra.sessionId ? String(extra.sessionId).slice(0, 8) : '',
        source: extra.source || 'MCP',
        ua: String(extra.userAgent || '').slice(0, 200),
        workspaceId: ws.id
      };
      // Maintain strict descending call-id (start-time) order even when long calls finish after later ones
      let insertIdx = 0;
      const numericCallId = Number(callId);
      while (insertIdx < ws.recentCalls.length && Number(ws.recentCalls[insertIdx].id) > numericCallId) {
        insertIdx++;
      }
      ws.recentCalls.splice(insertIdx, 0, entry);
      if (ws.recentCalls.length > MAX_RECENT_CALLS) {
        ws.recentCalls.length = MAX_RECENT_CALLS;
      }
      const logText = ok
        ? `$ ${tool} — ${String(summary || tool).slice(0, 220)} (${ms} ms)`
        : `$ ${tool} — FAILED (${ms} ms): ${fullError.split(/\r?\n/)[0].slice(0, 240)}`;
      pushServerLog(ok ? 'ok' : 'error', 'tool', logText, { callId, workspaceId: ws.id });
      ws.noteSessionActivity(extra.sessionId);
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
        // Auto-switch workspace-scoped profile if enabled and a pin exists for this folder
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
        ws.broadcastToolsListChanged();
        ws.broadcastResourcesListChanged();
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
        ws.broadcastToolsListChanged();
      }
      scheduleDashboardPush('settings');
      return ws;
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
        ws.broadcastToolsListChanged();
      }
      scheduleDashboardPush('profiles');
      return ws.getActiveProfile();
    };

    ws.softRestart = () => {
      ws.stopActiveReplSessions('soft-restart');
      if (ws.toolRegistry && typeof ws.toolRegistry.resetJobs === 'function') {
        ws.toolRegistry.resetJobs();
      }
      ws.clearTrackedSessions();
      ws.recentCalls.length = 0;
      ws.inFlightCalls.clear();
      ws.recentRpcCalls.clear();
      if (ws.snapshots && typeof ws.snapshots.clearSnapshots === 'function') {
        ws.snapshots.clearSnapshots();
      }
      ws.totalCalls = 0;
      ws.totalErrors = 0;
      ws.startedAt = Date.now();
      pushServerLog('info', 'server', `Workspace "${ws.name}" (${ws.id}) quick restart (sessions, history and jobs cleared)`, { workspaceId: ws.id });
      scheduleDashboardPush('restart');
    };

    ws.dispose = () => {
      if (ws.toolRegistry && ws.toolRegistry.cliRunner && typeof ws.toolRegistry.cliRunner.dispose === 'function') {
        ws.toolRegistry.cliRunner.dispose();
      } else {
        ws.stopActiveReplSessions('dispose');
      }
      if (ws.toolRegistry && typeof ws.toolRegistry.stopAllJobs === 'function') {
        ws.toolRegistry.stopAllJobs();
      }
      ws.clearTrackedSessions();
      ws.inFlightCalls.clear();
      ws.recentRpcCalls.clear();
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
      onCallStarted: (entry) => {
        ws.inFlightCalls.set(entry.id, entry);
        scheduleDashboardPush('calls');
      },
      onBatchProgress: () => scheduleDashboardPush('batch'),
      onCallCompleted: (name, ok, ms, extra) => {
        ws.inFlightCalls.delete(extra.id);
        ws.recordCall(name, ok, ms, extra);
        scheduleDashboardPush('calls');
      }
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
      instantToken: null,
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

  function requireWorkspace(id) {
    const ws = workspaces.get(String(id || ''));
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
        activeSessions: new Set([...ws.mcpSessions.keys(), ...ws.sseSessions.keys()]).size,
        inFlightCalls: ws.inFlightCalls.size,
        totalCalls: ws.totalCalls,
        totalErrors: ws.totalErrors
      };
    });
  }

  function getWorkspace(id) {
    return workspaces.get(String(id || '')) || null;
  }

  function getDefaultWorkspace() {
    return workspaces.get(DEFAULT_WORKSPACE_ID);
  }

  function hasWorkspace(id) {
    return workspaces.has(String(id || ''));
  }

  function deriveUniqueAlias(ws, folderPath) {
    const baseRaw = rawFolderDisplayName(folderPath, 'folder');
    let base = String(baseRaw || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^[^a-z0-9]+|[-_]+$/g, '')
      .slice(0, 32);
    if (!base || RESERVED_ROOT_ALIASES.has(base)) {
      base = 'folder';
    }
    const used = new Set((ws && Array.isArray(ws.extraRoots) ? ws.extraRoots : []).map(r => String(r.alias || '').toLowerCase()));
    if (!used.has(base) && !RESERVED_ROOT_ALIASES.has(base)) {
      return base;
    }
    for (let n = 2; n < 1000; n++) {
      const suffix = '-' + n;
      const candidate = base.slice(0, Math.max(1, 32 - suffix.length)).replace(/[-_]+$/, '') + suffix;
      if (!used.has(candidate) && !RESERVED_ROOT_ALIASES.has(candidate)) {
        return candidate;
      }
    }
    return 'folder-' + crypto.randomBytes(3).toString('hex');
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
    if (ws.id === DEFAULT_WORKSPACE_ID) {
      throw new HttpError(400, 'Cannot rotate instant token for the default workspace', 'DEFAULT_WORKSPACE_PROTECTED');
    }
    const fresh = generateInstantToken();
    ws.instantToken = fresh;
    registerRedactSecret(fresh);
    const closedSessions = ws.clearTrackedSessions();
    save();
    pushServerLog('info', 'server', `Rotated instant token for workspace "${ws.name}" (${ws.id})`, { workspaceId: ws.id });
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
    ws.broadcastToolsListChanged();
    ws.broadcastResourcesListChanged();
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
    ws.broadcastToolsListChanged();
    ws.broadcastResourcesListChanged();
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
    ws.broadcastToolsListChanged();
    ws.broadcastResourcesListChanged();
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
    ws.broadcastToolsListChanged();
    ws.broadcastResourcesListChanged();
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
    ws.broadcastToolsListChanged();
    ws.broadcastResourcesListChanged();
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
      ws.pruneIdleSessions();
      ws.pruneRecentRpcCalls();
    }
  }

  function stopAll() {
    for (const ws of workspaces.values()) {
      try { ws.dispose(); } catch {}
    }
  }

  loadAll();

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
  DEFAULT_WORKSPACE_NAME,
  VALID_WORKSPACE_ID_RE,
  MAX_WORKSPACES,
  MAX_EXTRA_ROOTS,
  RESULT_PREVIEW_TOOLS,
  createWorkspaceManager
};
