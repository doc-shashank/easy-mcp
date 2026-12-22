'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  HttpError,
  NO_ACTIVE_FOLDER_ERROR,
  parsePresetCommand,
  normalizePresetSpec
} = require('../security');
const { pickFolderNative, pickFileNative } = require('../folder-picker');
const {
  TOOL_CATEGORIES,
  FRIENDLY_TOOL_NAMES,
  stripAnsi
} = require('../tools');

const GITHUB_REPO_URL = 'https://github.com/doc-shashank/easy-mcp';
const RELEASE_NOTES_PATH = path.join(__dirname, '..', '..', 'RELEASE_NOTES.md');
const dashboardDir = path.join(__dirname, '..', '..', 'dashboard');
const { DASHBOARD_SCRIPTS } = require('../../dashboard/js/manifest');
const DASHBOARD_HTML = fs.readFileSync(path.join(dashboardDir, 'index.html'), 'utf8');
const DASHBOARD_CSS = fs.readFileSync(path.join(dashboardDir, 'style.css'), 'utf8');
const DASHBOARD_JS_FILES = new Map();
const dashboardJsParts = [];
for (const rel of DASHBOARD_SCRIPTS) {
  const src = fs.readFileSync(path.join(dashboardDir, 'js', rel), 'utf8');
  DASHBOARD_JS_FILES.set('/dashboard/js/' + rel, src);
  dashboardJsParts.push(`/* === dashboard/js/${rel} === */\n${src}`);
}
const DASHBOARD_JS = dashboardJsParts.join('\n\n');

const MAX_DASHBOARD_SSE = 8;

function isAdminRoutePath(pathname) {
  return pathname === '/'
    || pathname === '/dashboard'
    || pathname === '/dashboard/style.css'
    || pathname === '/dashboard/app.js'
    || DASHBOARD_JS_FILES.has(pathname)
    || pathname.startsWith('/api/');
}

function createAdminRouter({
  version,
  port,
  getBoundPort,
  adminSecret,
  getMasterToken,
  getTokenMeta,
  getWorkspaceManager,
  getProfileManager,
  getOAuth,
  getTunnel,
  presets,
  disabledTools,
  saveDisabledTools,
  serverLogs,
  transportErrors,
  isShuttingDown,
  isNoTunnelBoot = () => false,
  redactLogSecrets,
  pushServerLog,
  syncActiveTunnels,
  notifyWorkspacesOfProfileChange,
  rotateMasterToken,
  softRestart,
  scheduleFullRestart,
  sendJson,
  readJsonBody
}) {
  const dashboardSseClients = new Set(); // Set<{ res, keepAlive }>
  const serverStartedAt = new Date().toISOString();
  let dashboardPushSeq = 0;
  let dashboardPushTimer = null;
  const pendingDashboardPushReasons = new Set();
  let isBroadcastingDashboard = false;

  function closeDashboardSseClient(client) {
    if (!client) return;
    dashboardSseClients.delete(client);
    if (client.keepAlive) {
      clearInterval(client.keepAlive);
      client.keepAlive = null;
    }
    try {
      if (client.res && !client.res.writableEnded && !client.res.destroyed) client.res.end();
    } catch {}
  }

  function closeAllDashboardSse() {
    if (dashboardPushTimer) {
      clearTimeout(dashboardPushTimer);
      dashboardPushTimer = null;
    }
    pendingDashboardPushReasons.clear();
    for (const client of [...dashboardSseClients]) {
      closeDashboardSseClient(client);
    }
  }

  function flushDashboardPush() {
    dashboardPushTimer = null;
    if (isBroadcastingDashboard || dashboardSseClients.size === 0) {
      pendingDashboardPushReasons.clear();
      return;
    }
    isBroadcastingDashboard = true;
    const reasons = [...pendingDashboardPushReasons];
    pendingDashboardPushReasons.clear();
    const payload = `event: dirty\ndata: ${JSON.stringify({ seq: ++dashboardPushSeq, reasons })}\n\n`;
    try {
      for (const client of [...dashboardSseClients]) {
        const r = client.res;
        if (!r || r.writableEnded || r.destroyed) {
          closeDashboardSseClient(client);
          continue;
        }
        try {
          r.write(payload);
        } catch {
          closeDashboardSseClient(client);
        }
      }
    } finally {
      isBroadcastingDashboard = false;
    }
  }

  function scheduleDashboardPush(reason = 'state') {
    if (isShuttingDown() || dashboardSseClients.size === 0 || isBroadcastingDashboard) return;
    if (reason) pendingDashboardPushReasons.add(String(reason));
    if (dashboardPushTimer) return;
    dashboardPushTimer = setTimeout(flushDashboardPush, 100);
    if (typeof dashboardPushTimer.unref === 'function') dashboardPushTimer.unref();
  }

  function resolveAdminWorkspace(url, body = null) {
    const rawId = (body && typeof body.workspaceId === 'string' && body.workspaceId.trim())
      || url.searchParams.get('ws')
      || 'default';
    const ws = getWorkspaceManager().getWorkspace(rawId);
    if (!ws) throw new HttpError(404, `Unknown workspace: ${rawId}`);
    return ws;
  }

  function dashboardData(wsId = 'default') {
    const workspaceManager = getWorkspaceManager();
    const profileManager = getProfileManager();
    const oauth = getOAuth();
    const tunnel = getTunnel();
    const masterToken = getMasterToken();
    const boundPort = getBoundPort() || port;
    const { tokenSource, activeKeyId, activeKeyName, persistentKeyId } = getTokenMeta();

    const ws = workspaceManager.getWorkspace(wsId) || workspaceManager.getDefaultWorkspace();
    ws.pruneIdleSessions();
    if (ws.projectRoot) {
      try {
        ws.rootMissing = !fs.statSync(ws.projectRoot).isDirectory();
      } catch {
        ws.rootMissing = true;
      }
    } else {
      ws.rootMissing = false;
    }
    const oauthState = oauth.getDashboardOAuthState(ws.id);
    const {
      approvedClients,
      pendingApprovals,
      allPendingApprovals,
      pendingCountsByWorkspace,
      oauthActiveAccessTokens,
      oauthActiveRefreshTokens
    } = oauthState;
    const exposedTools = ws.toolRegistry.toolList();
    const exposedNames = new Set(exposedTools.map(t => t.name));
    const sessionMap = new Map();
    for (const [id, m] of ws.mcpSessions.entries()) {
      const created = m.createdAt || Date.now();
      const last = m.lastActivity || created;
      sessionMap.set(id, {
        kind: 'streamable-http',
        id: id.slice(0, 8),
        createdAt: new Date(created).toISOString(),
        lastActivity: new Date(last).toISOString(),
        calls: m.calls || 0,
        _ts: last,
        _created: created
      });
    }
    for (const [id, m] of ws.sseSessionMeta.entries()) {
      const created = m.createdAt || Date.now();
      const last = m.lastActivity || created;
      const existing = sessionMap.get(id);
      if (existing) {
        const mergedCreated = Math.min(existing._created, created);
        const mergedLast = Math.max(existing._ts, last);
        existing.kind = 'streamable-http+sse';
        existing.createdAt = new Date(mergedCreated).toISOString();
        existing.lastActivity = new Date(mergedLast).toISOString();
        existing.calls = (existing.calls || 0) + (m.calls || 0);
        existing._created = mergedCreated;
        existing._ts = mergedLast;
      } else {
        sessionMap.set(id, {
          kind: m.kind,
          id: id.slice(0, 8),
          createdAt: new Date(created).toISOString(),
          lastActivity: new Date(last).toISOString(),
          calls: m.calls || 0,
          _ts: last,
          _created: created
        });
      }
    }
    const sessions = [...sessionMap.values()]
      .sort((a, b) => b._ts - a._ts)
      .map(({ _ts, _created, ...s }) => s);

    const cfState = tunnel.getProviderState('cloudflare');
    const funnelState = tunnel.getProviderState('funnel');
    const wsProviderState = (ws.tunnelMode === 'cloudflare' || ws.tunnelMode === 'funnel')
      ? tunnel.getProviderState(ws.tunnelMode)
      : { active: false, url: '', error: '', severity: '' };
    const activeProviders = tunnel.getActiveProviders();
    const noTunnelBoot = !!isNoTunnelBoot();
    const wsTunnelDisabledAtBoot = noTunnelBoot && (ws.tunnelMode === 'cloudflare' || ws.tunnelMode === 'funnel') && !wsProviderState.active && !wsProviderState.error;
    const tunnelError = wsProviderState.error || (wsTunnelDisabledAtBoot ? 'Tunnel disabled at startup (--no-tunnel)' : '');
    const tunnelErrorSeverity = wsProviderState.error
      ? (wsProviderState.severity || '')
      : (wsTunnelDisabledAtBoot ? 'warn' : '');
    const tunnelErrorCode = wsProviderState.error
      ? (wsProviderState.errorCode || '')
      : (wsTunnelDisabledAtBoot ? 'NO_TUNNEL_BOOT' : '');
    const presetsInfo = presets.loadPresetsDetailed(ws.projectRoot, ws.id);
    const replSessions = ws.toolRegistry.cliRunner ? ws.toolRegistry.cliRunner.listReplSessions() : [];
    const profilesSummary = profileManager.getSummary(ws.projectRoot, {
      replRunningCount: replSessions.length,
      activeProfileId: ws.profileId
    });
    const profilesState = {
      ...profileManager.getState(),
      activeProfileId: ws.profileId
    };
    const mcpPath = ws.isDefault ? '/mcp' : `/w/${ws.id}/mcp`;
    const activeTok = ws.isDefault ? masterToken : ws.instantToken;
    const activeServerTunnel = tunnel.getTunnelMode();
    const wsProviderActive = (ws.tunnelMode === 'cloudflare' || ws.tunnelMode === 'funnel') && !!wsProviderState.active;
    const wsPublicUrl = wsProviderActive ? (wsProviderState.url || tunnel.getPublicUrl(ws.tunnelMode) || '') : '';
    const wsTunnelExposed = wsProviderActive && !!wsPublicUrl;
    const localOrigin = `http://127.0.0.1:${boundPort}`;
    const exposedPublicBase = (wsTunnelExposed && wsPublicUrl) ? `${wsPublicUrl}${mcpPath}` : null;
    const exposedPublicUrl = (wsTunnelExposed && wsPublicUrl) ? `${wsPublicUrl}${mcpPath}${activeTok ? '/' + activeTok : ''}` : null;

    const folders = ws.getFoldersList();

    return {
      status: 'online',
      version,
      workspaceId: ws.id,
      workspaceName: ws.name,
      isDefaultWorkspace: ws.isDefault,
      rootMissing: !!ws.rootMissing,
      extraRoots: ws.getExtraRootsWithStatus(),
      folders,
      workspaceToken: ws.isDefault ? null : ws.instantToken,
      localPort: boundPort,
      workspaces: workspaceManager.listSummaries({ refreshMissing: true }).map(s => {
        const sState = (s.tunnelMode === 'cloudflare' || s.tunnelMode === 'funnel')
          ? tunnel.getProviderState(s.tunnelMode)
          : { active: false, url: '' };
        const sActive = (s.tunnelMode === 'cloudflare' || s.tunnelMode === 'funnel') && !!sState.active;
        const sUrl = sActive ? (sState.url || tunnel.getPublicUrl(s.tunnelMode) || '') : '';
        return {
          ...s,
          tunnelExposed: sActive && !!sUrl,
          pendingOAuthCount: (pendingCountsByWorkspace && pendingCountsByWorkspace[s.id]) || 0
        };
      }),
      project: ws.projectRoot,
      readOnly: ws.readOnly,
      disableShell: ws.disableShell,
      skipJail: ws.skipJail,
      protectSecrets: ws.protectSecrets,
      profilesSummary,
      profilesState,
      replSessions,
      globalPresets: presetsInfo.globalPresets,
      workspacePresets: presetsInfo.workspacePresets,
      effectivePresets: presetsInfo.effectivePresets,
      presetsCount: Object.keys(presetsInfo.effectivePresets).length,
      toolsCount: exposedTools.length,
      toolLabels: FRIENDLY_TOOL_NAMES,
      toolCategories: TOOL_CATEGORIES,
      allTools: ws.toolRegistry.TOOLS.map(t => {
        const vis = ws.toolRegistry.getToolVisibility(t);
        return {
          name: t.name,
          friendlyName: FRIENDLY_TOOL_NAMES[t.name] || t.name,
          category: t.category || 'Other',
          summary: ws.toolRegistry.toolSummaryOf(t),
          description: t.description,
          write: !!t.write,
          shell: !!(t.shell || t.name === 'background_job'),
          profileExec: !!t.profileExec,
          profileKinds: t.profileKinds || null,
          profileBlocked: !!vis.profileBlocked,
          profileBlockReason: vis.profileBlockReason || null,
          policyHidden: !!vis.policyHidden,
          params: ws.toolRegistry.toolParamsOf(t),
          disabled: ws.disabledTools.has(t.name),
          hidden: !exposedNames.has(t.name)
        };
      }),
      activeSessions: sessions.length,
      sessions,
      sessionEvents: ws.sessionEvents.slice(0, 30),
      startedAt: new Date(ws.startedAt).toISOString(),
      serverStartedAt,
      totalCalls: ws.totalCalls,
      totalErrors: ws.totalErrors,
      inFlightCalls: [...ws.inFlightCalls.values()].sort((a, b) => b.id - a.id).map(c => ({
        id: c.id,
        ts: c.ts,
        tool: c.tool,
        summary: c.summary,
        ...(Array.isArray(c.summaryTokens) ? { summaryTokens: c.summaryTokens } : {}),
        elapsedMs: Date.now() - c.startedAt,
        sessionId: c.sessionId,
        source: c.source,
        ...(c.totalSteps != null ? { totalSteps: c.totalSteps } : {}),
        ...(Array.isArray(c.liveSteps) ? { liveSteps: c.liveSteps } : {})
      })),
      transportErrors: transportErrors.slice(0, 40),
      jobs: [...ws.toolRegistry.jobs.values()].map(j => ({
        id: j.id,
        command: j.command,
        pid: j.pid ?? null,
        status: j.status,
        exitCode: j.exitCode ?? null,
        startedAt: j.startedAt,
        finishedAt: j.finishedAt ?? null
      })),
      tunnelMode: activeServerTunnel,
      activeTunnels: activeProviders,
      tunnels: {
        cloudflare: { active: cfState.active, url: cfState.url || null, error: cfState.error || null, severity: cfState.severity || null },
        funnel: { active: funnelState.active, url: funnelState.url || null, error: funnelState.error || null, severity: funnelState.severity || null }
      },
      workspaceTunnelMode: ws.tunnelMode,
      noTunnelBoot,
      tunnelExposed: wsTunnelExposed,
      tailscaleInstalled: tunnel.isTailscaleAvailable().available,
      cloudflareProtocol: tunnel.getCloudflareProtocol(),
      tunnelError: tunnelError || null,
      tunnelErrorSeverity: tunnelError ? (tunnelErrorSeverity || 'error') : null,
      tunnelErrorCode: tunnelError ? (tunnelErrorCode || null) : null,
      mcpBaseUrl: exposedPublicBase,
      mcpUrl: exposedPublicUrl,
      localMcpBaseUrl: `${localOrigin}${mcpPath}`,
      localMcpUrl: `${localOrigin}${mcpPath}${activeTok ? '/' + activeTok : ''}`,
      includeTokenInLink: !!ws.includeTokenInLink,
      tokenSource,
      activeKeyId,
      activeKeyName,
      persistentKeyId,
      pendingOAuthRequests: pendingApprovals,
      allPendingOAuthRequests: allPendingApprovals,
      oauthApprovedClients: approvedClients.length,
      oauthClients: approvedClients,
      oauthActiveAccessTokens,
      oauthActiveRefreshTokens,
      oauthActiveTokens: oauthActiveAccessTokens + oauthActiveRefreshTokens,
      masterToken,
      serverLogs: serverLogs.slice(-250),
      recentCalls: ws.recentCalls.map(({ argsFull, errorFull, resultFull, ua, ...summary }) => {
        const snap = ws.snapshots.getSnapshotMeta(summary.id);
        let compactMeta = summary.meta;
        if (summary.meta && typeof summary.meta === 'object') {
          if (summary.tool === 'batch' || summary.tool === 'batch_read' || summary.tool === 'batch_search') {
            compactMeta = { ...summary.meta, steps: undefined };
          } else if (summary.tool === 'write_file' || summary.tool === 'delete_file') {
            const { removedText, insertedText, ...rest } = summary.meta;
            compactMeta = rest;
          } else if (summary.tool === 'write_files' && Array.isArray(summary.meta.files)) {
            compactMeta = {
              ...summary.meta,
              files: summary.meta.files.map(({ removedText, insertedText, ...rest }) => rest)
            };
          } else if (summary.tool === 'edit_file' && Array.isArray(summary.meta.edits)) {
            const { edits, ...rest } = summary.meta;
            compactMeta = rest;
          } else if (summary.tool === 'edit_files' && Array.isArray(summary.meta.files)) {
            compactMeta = {
              ...summary.meta,
              files: summary.meta.files.map(({ edits, ...rest }) => rest)
            };
          }
        }
        return {
          ...summary,
          meta: compactMeta,
          canRevert: snap.canRevert,
          reverted: snap.reverted,
          partialReverted: snap.partialReverted,
          revertedCount: snap.revertedCount,
          totalEntryCount: snap.totalEntryCount
        };
      })
    };
  }

  async function handleAdminRoute(req, res, url) {
    const workspaceManager = getWorkspaceManager();
    const profileManager = getProfileManager();
    const oauth = getOAuth();
    const tunnel = getTunnel();

    // Dashboard static assets
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/dashboard')) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "frame-ancestors 'none'"
      });
      res.end(
        DASHBOARD_HTML
          .replace('__EASY_MCP_ADMIN__', adminSecret)
          .replace(/__EASY_MCP_VERSION__/g, version)
      );
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/dashboard/style.css') {
      res.writeHead(200, {
        'Content-Type': 'text/css; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      res.end(DASHBOARD_CSS);
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/dashboard/app.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      res.end(DASHBOARD_JS);
      return true;
    }
    if (req.method === 'GET' && DASHBOARD_JS_FILES.has(url.pathname)) {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      res.end(DASHBOARD_JS_FILES.get(url.pathname));
      return true;
    }

    // Admin API routes
    if (req.method === 'GET' && url.pathname === '/api/events') {
      if (req.socket) {
        req.socket.setTimeout(0);
        req.socket.setKeepAlive(true, 10000);
        req.socket.setNoDelay(true);
      }
      if (typeof res.setTimeout === 'function') res.setTimeout(0);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      if (dashboardSseClients.size >= MAX_DASHBOARD_SSE) {
        const oldest = dashboardSseClients.values().next().value;
        if (oldest) closeDashboardSseClient(oldest);
      }
      const client = { res, keepAlive: null };
      dashboardSseClients.add(client);
      const cleanup = () => closeDashboardSseClient(client);
      req.on('close', cleanup);
      res.on('close', cleanup);
      res.on('error', cleanup);
      try {
        res.write(`event: ready\ndata: ${JSON.stringify({ seq: dashboardPushSeq })}\n\n`);
      } catch {
        cleanup();
        return true;
      }
      client.keepAlive = setInterval(() => {
        if (res.writableEnded || res.destroyed) return cleanup();
        try { res.write(': keepalive\n\n'); } catch { cleanup(); }
      }, 20000);
      if (typeof client.keepAlive.unref === 'function') client.keepAlive.unref();
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/dashboard') {
      const ws = resolveAdminWorkspace(url);
      sendJson(res, 200, dashboardData(ws.id));
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/release-notes') {
      let markdown = '';
      try {
        markdown = fs.readFileSync(RELEASE_NOTES_PATH, 'utf8');
      } catch {
        markdown = `# Easy MCP v${version}\n\nRelease notes are not bundled for this build yet. Check GitHub Releases for details.`;
      }
      sendJson(res, 200, {
        version,
        githubUrl: GITHUB_REPO_URL,
        releaseUrl: `${GITHUB_REPO_URL}/releases/tag/v${version}`,
        markdown
      });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/call-details') {
      const id = Number(url.searchParams.get('id'));
      const rawWs = url.searchParams.get('ws') || '';
      const primaryWs = (rawWs && workspaceManager.getWorkspace(rawWs)) || workspaceManager.getDefaultWorkspace();
      const searchOrder = [primaryWs, ...workspaceManager.listWorkspaces().filter(w => w.id !== primaryWs.id)];
      for (const w of searchOrder) {
        const live = w.inFlightCalls.get(id);
        if (live) {
          sendJson(res, 200, {
            running: true,
            workspaceId: w.id,
            id: live.id,
            ts: live.ts,
            tool: live.tool,
            summary: live.summary,
            elapsedMs: Date.now() - live.startedAt,
            sessionId: live.sessionId,
            source: live.source,
            ua: live.ua,
            args: live.argsFull || live.args || '{}',
            output: redactLogSecrets(stripAnsi(live.liveLog || '')),
            detachedJobId: live.detachedJobId || null,
            ...(live.totalSteps != null ? { totalSteps: live.totalSteps } : {}),
            ...(Array.isArray(live.liveSteps) ? { liveSteps: live.liveSteps } : {})
          });
          return true;
        }
      }
      for (const w of searchOrder) {
        const c = w.recentCalls.find(x => x.id === id);
        if (c) {
          const snap = w.snapshots.getSnapshotMeta(c.id);
          sendJson(res, 200, {
            running: false,
            workspaceId: w.id,
            id: c.id, ts: c.ts, tool: c.tool, ok: c.ok, ms: c.ms,
            summary: c.summary, meta: c.meta,
            sessionId: c.sessionId, source: c.source, ua: c.ua,
            args: c.argsFull, error: c.errorFull, result: c.resultFull || '',
            ...snap
          });
          return true;
        }
      }
      sendJson(res, 404, { error: 'Call not found' });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/revert-call') {
      const body = await readJsonBody(req);
      const ws = resolveAdminWorkspace(url, body);
      const id = Number(body.id);
      if (!Number.isInteger(id) || id <= 0) { sendJson(res, 400, { success: false, error: 'Valid numeric call id is required' }); return true; }
      try {
        const opts = Array.isArray(body.entryIndices) ? { entryIndices: body.entryIndices } : {};
        const result = await ws.snapshots.revertCallSnapshotAsync(id, !!body.force, opts);
        if (ws.toolRegistry && typeof ws.toolRegistry.clearCommandDedupCache === 'function') {
          ws.toolRegistry.clearCommandDedupCache();
        }
        scheduleDashboardPush('revert');
        sendJson(res, 200, { success: true, ...result });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        sendJson(res, code, { success: false, conflict: !!err.conflict, conflicts: err.conflicts || undefined, error: err.message });
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/restart') {
      const body = await readJsonBody(req);
      const { mode } = body;
      if (mode !== 'soft' && mode !== 'hard') { sendJson(res, 400, { success: false, error: 'mode must be soft or hard' }); return true; }
      if (mode === 'soft') {
        const ws = resolveAdminWorkspace(url, body);
        softRestart(ws);
        sendJson(res, 200, { success: true, mode: 'soft', workspaceId: ws.id, reload: true });
        return true;
      }
      sendJson(res, 200, { success: true, mode: 'hard', reload: true, tunnelUrlChanges: tunnel.getProviderState('cloudflare').active });
      scheduleFullRestart();
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/set-project') {
      const body = await readJsonBody(req);
      const ws = resolveAdminWorkspace(url, body);
      try {
        await ws.setProjectAsync(body.path);
        sendJson(res, 200, { success: true, project: ws.projectRoot, workspaceId: ws.id });
      } catch (err) {
        sendJson(res, 400, { success: false, error: err.message });
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/pick-folder') {
      let body = {};
      try { body = await readJsonBody(req); } catch {}
      const ws = resolveAdminWorkspace(url, body);
      const ac = new AbortController();
      req.on('close', () => { if (!res.writableEnded) ac.abort(); });
      const result = await pickFolderNative(ws.projectRoot || os.homedir(), { signal: ac.signal });
      if (result.status === 'ok') {
        if (body && body.mode === 'pick-only') {
          sendJson(res, 200, { success: true, status: 'ok', path: result.path });
          return true;
        }
        try {
          await ws.setProjectAsync(result.path);
          sendJson(res, 200, { success: true, status: 'ok', project: ws.projectRoot, workspaceId: ws.id });
        } catch (err) {
          sendJson(res, 400, { success: false, status: 'error', error: err.message });
        }
        return true;
      }
      sendJson(res, 200, { success: false, status: result.status, error: result.error || null });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/pick-file') {
      let body = {};
      try { body = await readJsonBody(req); } catch {}
      const ws = resolveAdminWorkspace(url, body);
      const initDir = (body && typeof body.initialDir === 'string' && body.initialDir.trim())
        ? body.initialDir.trim()
        : (ws.projectRoot || os.homedir());
      const ac = new AbortController();
      req.on('close', () => { if (!res.writableEnded) ac.abort(); });
      const result = await pickFileNative(initDir, { signal: ac.signal });
      if (result.status === 'ok') {
        sendJson(res, 200, { success: true, status: 'ok', path: result.path });
        return true;
      }
      sendJson(res, 200, { success: false, status: result.status, path: null, error: result.error || null });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/set-tunnel') {
      const body = await readJsonBody(req);
      const { mode, reconnect } = body;
      const ws = resolveAdminWorkspace(url, body);
      try {
        if (!['cloudflare', 'funnel', 'none'].includes(mode)) {
          throw new Error('Unknown tunnel mode: ' + mode);
        }
        if (mode === 'funnel' && !tunnel.isTailscaleAvailable().available) {
          sendJson(res, 200, {
            success: false,
            code: 'TAILSCALE_NOT_INSTALLED',
            workspaceId: ws.id,
            workspaceTunnelMode: ws.tunnelMode,
            tunnelMode: tunnel.getTunnelMode(),
            activeTunnels: tunnel.getActiveProviders(),
            publicUrl: ws.tunnelMode === 'none' ? null : (tunnel.getProviderState(ws.tunnelMode).url || null),
            error: 'Tailscale is not installed on this machine. Install it from https://tailscale.com/download.'
          });
          return true;
        }
        ws.updateSettings({ tunnelMode: mode });
        if (reconnect && (mode === 'cloudflare' || mode === 'funnel')) {
          await tunnel.reconnectProvider(mode);
        } else {
          await syncActiveTunnels();
        }
        const pState = (mode === 'cloudflare' || mode === 'funnel') ? tunnel.getProviderState(mode) : { url: '', error: '' };
        scheduleDashboardPush('tunnel');
        sendJson(res, 200, {
          success: mode === 'none' ? true : !pState.error,
          workspaceId: ws.id,
          workspaceTunnelMode: ws.tunnelMode,
          tunnelMode: tunnel.getTunnelMode(),
          activeTunnels: tunnel.getActiveProviders(),
          publicUrl: (mode === 'none' ? null : (pState.url || null)),
          error: mode === 'none' ? null : (pState.error || null)
        });
      } catch (err) {
        sendJson(res, 200, {
          success: false,
          workspaceId: ws.id,
          workspaceTunnelMode: ws.tunnelMode,
          tunnelMode: tunnel.getTunnelMode(),
          activeTunnels: tunnel.getActiveProviders(),
          error: err.message
        });
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/settings') {
      const body = await readJsonBody(req);
      const ws = resolveAdminWorkspace(url, body);
      const wsPatch = {};
      if (typeof body.readOnly === 'boolean') wsPatch.readOnly = body.readOnly;
      if (typeof body.disableShell === 'boolean') wsPatch.disableShell = body.disableShell;
      if (typeof body.skipJail === 'boolean') wsPatch.skipJail = body.skipJail;
      if (typeof body.protectSecrets === 'boolean') wsPatch.protectSecrets = body.protectSecrets;
      if (typeof body.includeTokenInLink === 'boolean') {
        wsPatch.includeTokenInLink = body.includeTokenInLink;
        if (ws.isDefault) {
          presets.saveConfig({ includeTokenInLink: body.includeTokenInLink });
        }
      }
      if (body.cloudflareProtocol === 'auto' || body.cloudflareProtocol === 'http2') {
        try {
          await tunnel.setCloudflareProtocol(body.cloudflareProtocol);
        } catch (err) {
          sendJson(res, 400, { success: false, error: err.message });
          return true;
        }
      }
      if (Array.isArray(body.disabledTools)) {
        const validNames = new Set(ws.toolRegistry.TOOLS.map(t => t.name));
        const filtered = body.disabledTools.filter(n => typeof n === 'string' && validNames.has(n));
        wsPatch.disabledTools = filtered;
        if (ws.isDefault) {
          disabledTools.clear();
          for (const n of filtered) disabledTools.add(n);
          saveDisabledTools();
        }
      }
      ws.updateSettings(wsPatch);
      scheduleDashboardPush('settings');
      sendJson(res, 200, {
        success: true,
        workspaceId: ws.id,
        readOnly: ws.readOnly,
        disableShell: ws.disableShell,
        skipJail: ws.skipJail,
        protectSecrets: ws.protectSecrets,
        workspaceTunnelMode: ws.tunnelMode,
        includeTokenInLink: !!ws.includeTokenInLink,
        cloudflareProtocol: tunnel.getCloudflareProtocol(),
        disabledTools: [...ws.disabledTools]
      });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/tools') {
      const body = await readJsonBody(req);
      const ws = resolveAdminWorkspace(url, body);
      const enabled = !!body.enabled;
      const validMap = new Map(ws.toolRegistry.TOOLS.map(t => [t.name, t]));
      let changed = false;
      if (typeof body.name === 'string') {
        const toolObj = validMap.get(body.name);
        if (!toolObj) { sendJson(res, 400, { success: false, error: `Unknown tool: ${body.name}` }); return true; }
        const vis = ws.toolRegistry.getToolVisibility(toolObj);
        if (vis.profileBlocked || vis.policyHidden) {
          sendJson(res, 400, {
            success: false,
            error: vis.profileBlocked
              ? `Tool "${body.name}" is blocked by the active profile and cannot be toggled.`
              : `Tool "${body.name}" is hidden by current dashboard settings and cannot be toggled.`
          });
          return true;
        }
        if (enabled) changed = ws.disabledTools.delete(body.name);
        else if (!ws.disabledTools.has(body.name)) { ws.disabledTools.add(body.name); changed = true; }
      } else if (typeof body.category === 'string') {
        for (const t of ws.toolRegistry.TOOLS) {
          if ((t.category || 'Other') !== body.category) continue;
          const vis = ws.toolRegistry.getToolVisibility(t);
          if (vis.profileBlocked || vis.policyHidden) continue;
          if (enabled) { if (ws.disabledTools.delete(t.name)) changed = true; }
          else { if (!ws.disabledTools.has(t.name)) { ws.disabledTools.add(t.name); changed = true; } }
        }
      } else if (Array.isArray(body.names)) {
        for (const n of body.names) {
          const toolObj = validMap.get(n);
          if (!toolObj) continue;
          const vis = ws.toolRegistry.getToolVisibility(toolObj);
          if (vis.profileBlocked || vis.policyHidden) continue;
          if (enabled) { if (ws.disabledTools.delete(n)) changed = true; }
          else { if (!ws.disabledTools.has(n)) { ws.disabledTools.add(n); changed = true; } }
        }
      } else {
        sendJson(res, 400, { success: false, error: 'Provide name, category, or names with enabled boolean' });
        return true;
      }
      if (changed) {
        workspaceManager.save();
        if (ws.isDefault) {
          disabledTools.clear();
          for (const n of ws.disabledTools) disabledTools.add(n);
          saveDisabledTools();
        }
        ws.broadcastToolsListChanged();
        scheduleDashboardPush('tools');
      }
      sendJson(res, 200, { success: true, workspaceId: ws.id, disabledTools: [...ws.disabledTools], toolsCount: ws.toolRegistry.toolList().length });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/job-logs') {
      const ws = resolveAdminWorkspace(url);
      const id = url.searchParams.get('id') || '';
      const info = ws.toolRegistry.getJobLog(id);
      if (!info) { sendJson(res, 404, { success: false, error: 'Job not found' }); return true; }
      sendJson(res, 200, { success: true, ...info });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/presets/suggestions') {
      const ws = resolveAdminWorkspace(url);
      const suggestions = await presets.detectPresetSuggestionsAsync(ws.projectRoot, ws.getExtraRootsWithStatus().filter(r => !r.missing));
      sendJson(res, 200, { success: true, suggestions });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/presets/save') {
      const body = await readJsonBody(req);
      const ws = resolveAdminWorkspace(url, body);
      try {
        const argv = Array.isArray(body.argv) ? body.argv : parsePresetCommand(body.command);
        const result = presets.saveScopedPreset({
          scope: body.scope || 'workspace',
          name: body.name,
          originalName: body.originalName,
          argv,
          description: body.description,
          cwd: body.cwd,
          readOnly: !!body.readOnly,
          allowShellBinary: !!body.allowShellBinary,
          ws
        });
        sendJson(res, 200, {
          success: true,
          saved: result.saved,
          workspacePresets: result.workspacePresets,
          globalPresets: result.globalPresets,
          effectivePresets: result.effectivePresets
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        sendJson(res, code, { success: false, ...(err.code ? { code: err.code } : {}), error: err.message });
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/presets/delete') {
      const body = await readJsonBody(req);
      const ws = resolveAdminWorkspace(url, body);
      try {
        const result = presets.deleteScopedPreset({ scope: body.scope || 'workspace', name: body.name, ws });
        sendJson(res, 200, {
          success: true,
          workspacePresets: result.workspacePresets,
          globalPresets: result.globalPresets,
          effectivePresets: result.effectivePresets
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        sendJson(res, code, { success: false, ...(err.code ? { code: err.code } : {}), error: err.message });
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/presets/test') {
      const body = await readJsonBody(req);
      const ws = resolveAdminWorkspace(url, body);
      try {
        const info = presets.loadPresetsDetailed(ws.projectRoot, ws.id);
        const name = String(body.name || '').trim();
        let entry = null;
        if (body.scope === 'global') entry = info.globalPresets[name];
        else if (body.scope === 'workspace') entry = info.workspacePresets[name];
        else if (name) entry = info.effectivePresets[name];
        if (!entry) { sendJson(res, 404, { success: false, error: `Unknown preset: ${name || '(empty)'}` }); return true; }
        if (!ws.projectRoot) { sendJson(res, 400, { success: false, error: NO_ACTIVE_FOLDER_ERROR }); return true; }
        const rootSt = await fs.promises.stat(ws.projectRoot).catch(() => null);
        if (!rootSt || !rootSt.isDirectory()) {
          ws.rootMissing = true;
          sendJson(res, 400, {
            success: false,
            code: 'ROOT_UNAVAILABLE',
            error: 'Workspace primary folder is unavailable (folder does not exist on disk).'
          });
          return true;
        }
        const spec = normalizePresetSpec(entry);
        let effCwd = null;
        if (spec.cwd) {
          effCwd = ws.pathGuard.resolveInProject(spec.cwd);
          const st = await fs.promises.stat(effCwd).catch(() => null);
          if (!st || !st.isDirectory()) {
            sendJson(res, 400, { success: false, error: `Working directory not found: ${spec.cwd}` });
            return true;
          }
        }
        const t0 = Date.now();
        const r = await ws.toolRegistry.runPresetDirect(spec.argv, 30000, 30000, `test:${name}`, false, {
          cwd: effCwd,
          force: true,
          disableAutoDetach: true
        });
        const ms = Date.now() - t0;
        const cleanOut = redactLogSecrets(String(r.output || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, ''));
        sendJson(res, 200, {
          success: true,
          name,
          exitCode: r.exitCode,
          timedOut: !!r.timedOut,
          output: cleanOut.slice(0, 15000),
          ms
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        sendJson(res, code, { success: false, error: err.message });
      }
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/profiles') {
      const ws = resolveAdminWorkspace(url);
      const pState = { ...profileManager.getState(), activeProfileId: ws.profileId };
      const replSessions = ws.toolRegistry.cliRunner ? ws.toolRegistry.cliRunner.listReplSessions() : [];
      const cliPathStatuses = {};
      for (const prof of Object.values(pState.profiles || {})) {
        if (prof.kind !== 'cli_restricted' || !Array.isArray(prof.cliTools)) continue;
        for (const entry of prof.cliTools) {
          const k = `${prof.id}::${String(entry.identifier || '').toLowerCase()}`;
          cliPathStatuses[k] = await ws.toolRegistry.cliRunner.checkEntryStatus(entry);
        }
      }
      sendJson(res, 200, {
        success: true,
        ...pState,
        summary: profileManager.getSummary(ws.projectRoot, { replRunningCount: replSessions.length, activeProfileId: ws.profileId }),
        replSessions,
        cliPathStatuses
      });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/profiles/activate') {
      const body = await readJsonBody(req);
      const ws = resolveAdminWorkspace(url, body);
      try {
        const prevProfile = ws.getActiveProfile();
        const previousId = prevProfile ? prevProfile.id : ws.profileId;
        const targetId = String(body.id || '').trim().toLowerCase();
        const profile = ws.setProfileId(targetId);
        if (ws.isDefault) {
          profileManager.activateProfile(targetId, {
            pinToProject: !!body.pinToProject,
            projectRoot: ws.projectRoot
          });
        } else if (body.pinToProject) {
          profileManager.setProjectBinding({
            pinCurrentProject: true,
            projectRoot: ws.projectRoot,
            profileId: targetId
          });
        }
        const changed = previousId !== profile.id;
        if (changed) {
          pushServerLog('info', 'server', `Workspace "${ws.name}": switched active profile to "${profile.name}" (${profile.id})`, { workspaceId: ws.id });
        }
        const replSessions = ws.toolRegistry.cliRunner ? ws.toolRegistry.cliRunner.listReplSessions() : [];
        sendJson(res, 200, {
          success: true,
          changed,
          previousId,
          profile,
          state: { ...profileManager.getState(), activeProfileId: ws.profileId },
          summary: profileManager.getSummary(ws.projectRoot, { replRunningCount: replSessions.length, activeProfileId: ws.profileId }),
          replSessions,
          toolsCount: ws.toolRegistry.toolList().length
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        sendJson(res, code, { success: false, error: err.message, ...(err.code ? { code: err.code } : {}) });
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/profiles/save') {
      const body = await readJsonBody(req);
      const ws = resolveAdminWorkspace(url, body);
      try {
        const prevProfile = body?.profile?.id ? profileManager.getProfile(body.profile.id) : null;
        const result = profileManager.saveProfile(body.profile);
        notifyWorkspacesOfProfileChange(result.profile.id, { prevProfile, nextProfile: result.profile, mode: 'updated' });
        const warnings = [];
        const cliPathStatuses = {};
        if (result.profile.kind === 'cli_restricted' && Array.isArray(result.profile.cliTools)) {
          for (const entry of result.profile.cliTools) {
            const st = await ws.toolRegistry.cliRunner.checkEntryStatus(entry);
            cliPathStatuses[`${result.profile.id}::${entry.identifier.toLowerCase()}`] = st;
            if (st !== 'ready') {
              warnings.push(`Executable for "${entry.identifier}" not found on disk: ${entry.executablePath}`);
            }
          }
        }
        pushServerLog('info', 'server', `${result.created ? 'Created' : 'Updated'} profile "${result.profile.name}" (${result.profile.id})`);
        const replSessions = ws.toolRegistry.cliRunner ? ws.toolRegistry.cliRunner.listReplSessions() : [];
        sendJson(res, 200, {
          success: true,
          ...result,
          warnings,
          cliPathStatuses,
          state: { ...profileManager.getState(), activeProfileId: ws.profileId },
          summary: profileManager.getSummary(ws.projectRoot, { replRunningCount: replSessions.length, activeProfileId: ws.profileId }),
          replSessions,
          toolsCount: ws.toolRegistry.toolList().length
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        sendJson(res, code, { success: false, error: err.message, ...(err.code ? { code: err.code } : {}) });
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/profiles/delete') {
      const body = await readJsonBody(req);
      const ws = resolveAdminWorkspace(url, body);
      try {
        const result = profileManager.deleteProfile(body.id);
        notifyWorkspacesOfProfileChange(result.deletedId, { mode: 'deleted' });
        pushServerLog('info', 'server', `Deleted profile "${result.deletedId}"${result.fellBackToDefault ? ' (reverted active profile to Default)' : ''}`);
        const replSessions = ws.toolRegistry.cliRunner ? ws.toolRegistry.cliRunner.listReplSessions() : [];
        sendJson(res, 200, {
          success: true,
          ...result,
          state: { ...profileManager.getState(), activeProfileId: ws.profileId },
          summary: profileManager.getSummary(ws.projectRoot, { replRunningCount: replSessions.length, activeProfileId: ws.profileId }),
          replSessions,
          toolsCount: ws.toolRegistry.toolList().length
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        sendJson(res, code, { success: false, error: err.message });
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/profiles/project-binding') {
      const body = await readJsonBody(req);
      const ws = resolveAdminWorkspace(url, body);
      try {
        const result = profileManager.setProjectBinding({
          autoSwitchByProject: typeof body.autoSwitchByProject === 'boolean' ? body.autoSwitchByProject : undefined,
          pinCurrentProject: !!body.pinCurrentProject,
          unpinCurrentProject: !!body.unpinCurrentProject,
          profileId: body.profileId || ws.profileId,
          projectRoot: ws.projectRoot
        });
        const replSessions = ws.toolRegistry.cliRunner ? ws.toolRegistry.cliRunner.listReplSessions() : [];
        scheduleDashboardPush('profiles');
        sendJson(res, 200, {
          success: true,
          ...result,
          state: { ...profileManager.getState(), activeProfileId: ws.profileId },
          summary: profileManager.getSummary(ws.projectRoot, { replRunningCount: replSessions.length, activeProfileId: ws.profileId })
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        sendJson(res, code, { success: false, error: err.message });
      }
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/cli/repl-logs') {
      const ws = resolveAdminWorkspace(url);
      const key = url.searchParams.get('key') || '';
      const info = ws.toolRegistry.cliRunner && typeof ws.toolRegistry.cliRunner.getReplLogs === 'function'
        ? ws.toolRegistry.cliRunner.getReplLogs(key)
        : null;
      if (!info) { sendJson(res, 404, { success: false, error: 'REPL session not found or already closed' }); return true; }
      sendJson(res, 200, { success: true, ...info });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/cli/repl-stop') {
      const body = await readJsonBody(req);
      const ws = resolveAdminWorkspace(url, body);
      try {
        let stopped = 0;
        if (body && body.all) {
          stopped = ws.toolRegistry.cliRunner.stopAllReplSessions('dashboard-stop-all');
        } else if (body && typeof body.key === 'string' && body.key.trim()) {
          const r = await ws.toolRegistry.cliRunner.closeReplSession(body.key.trim(), { reason: 'dashboard-stop', graceful: true });
          stopped = r.closed ? 1 : 0;
        } else if (body && typeof body.identifier === 'string' && body.identifier.trim()) {
          const pid = String(body.profileId || ws.getActiveProfile().id || 'default').toLowerCase();
          const k = `${pid}::${body.identifier.trim().toLowerCase()}`;
          const r = await ws.toolRegistry.cliRunner.closeReplSession(k, { reason: 'dashboard-stop', graceful: true });
          stopped = r.closed ? 1 : 0;
        } else {
          throw new Error('Provide key, identifier, or all: true');
        }
        scheduleDashboardPush('repl');
        sendJson(res, 200, {
          success: true,
          stopped,
          replSessions: ws.toolRegistry.cliRunner.listReplSessions()
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        sendJson(res, code, { success: false, error: err.message });
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/stop-job') {
      const body = await readJsonBody(req);
      const ws = resolveAdminWorkspace(url, body);
      const job = ws.toolRegistry.jobs.get(body.id);
      if (!job) { sendJson(res, 404, { success: false, error: 'Unknown job' }); return true; }
      if (job.status !== 'running') {
        sendJson(res, 200, { success: true, alreadyFinished: true, status: job.status });
        return true;
      }
      job.status = 'stopped';
      job.finishedAt = new Date().toISOString();
      ws.toolRegistry.killJob(job);
      ws.toolRegistry.pruneFinishedJobs();
      scheduleDashboardPush('jobs');
      sendJson(res, 200, { success: true });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/clear-sessions') {
      const body = await readJsonBody(req);
      const ws = resolveAdminWorkspace(url, body);
      const cleared = ws.clearTrackedSessions();
      scheduleDashboardPush('sessions');
      sendJson(res, 200, { success: true, cleared });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/clear-transport-errors') {
      const cleared = transportErrors.length;
      transportErrors.length = 0;
      scheduleDashboardPush('transport');
      sendJson(res, 200, { success: true, cleared });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/clear-console') {
      const cleared = serverLogs.length;
      serverLogs.length = 0;
      scheduleDashboardPush('logs');
      sendJson(res, 200, { success: true, cleared });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/revoke-oauth') {
      const body = await readJsonBody(req);
      if (body && body.allWorkspaces === true) {
        const { revokedClients, revokedTokens } = oauth.revokeAllOAuthState();
        console.log(`Dashboard: revoked OAuth state across all workspaces (${revokedClients} clients, ${revokedTokens} tokens)`);
        sendJson(res, 200, { success: true, allWorkspaces: true, revokedClients, revokedTokens });
        return true;
      }
      const ws = resolveAdminWorkspace(url, body);
      const { revokedClients, revokedTokens } = oauth.revokeWorkspaceOAuthState(ws.id);
      console.log(`Dashboard: revoked OAuth state for workspace "${ws.name}" (${revokedClients} clients, ${revokedTokens} tokens)`);
      sendJson(res, 200, { success: true, workspaceId: ws.id, revokedClients, revokedTokens });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/workspaces/create') {
      const body = await readJsonBody(req);
      const requestedTunnelMode = body.tunnelMode !== undefined ? body.tunnelMode : 'none';
      if (requestedTunnelMode === 'funnel' && !tunnel.isTailscaleAvailable().available) {
        sendJson(res, 400, {
          success: false,
          code: 'TAILSCALE_NOT_INSTALLED',
          error: 'Tailscale is not installed or not on PATH. Install Tailscale or choose Cloudflare / Local Only.'
        });
        return true;
      }
      try {
        const created = workspaceManager.createWorkspace({
          name: body.name,
          primaryRoot: body.path || body.primaryRoot || '',
          profileId: body.profileId,
          readOnly: body.readOnly,
          protectSecrets: body.protectSecrets,
          tunnelMode: requestedTunnelMode,
          includeTokenInLink: !!body.includeTokenInLink,
          extraRoots: Array.isArray(body.extraRoots) ? body.extraRoots : []
        });
        let tunnelWarning = null;
        if (created.tunnelMode === 'cloudflare' || created.tunnelMode === 'funnel') {
          try {
            await syncActiveTunnels();
            tunnelWarning = tunnel.getProviderState(created.tunnelMode).error || null;
          } catch (tunErr) {
            tunnelWarning = tunErr?.message || 'Tunnel setup failed';
          }
        }
        sendJson(res, 200, {
          success: true,
          tunnelWarning,
          workspace: {
            id: created.id,
            name: created.name,
            isDefault: created.isDefault,
            primaryRoot: created.projectRoot,
            extraRoots: created.getExtraRootsWithStatus(),
            folders: created.getFoldersList(),
            profileId: created.profileId,
            readOnly: created.readOnly,
            disableShell: created.disableShell,
            skipJail: created.skipJail,
            protectSecrets: created.protectSecrets,
            tunnelMode: created.tunnelMode,
            includeTokenInLink: !!created.includeTokenInLink,
            workspaceToken: created.instantToken
          }
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        sendJson(res, code, { success: false, error: err.message });
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/workspaces/rename') {
      const body = await readJsonBody(req);
      try {
        const ws = workspaceManager.renameWorkspace(body.workspaceId, body.name);
        sendJson(res, 200, { success: true, workspaceId: ws.id, name: ws.name });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        sendJson(res, code, { success: false, error: err.message });
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/workspaces/delete') {
      const body = await readJsonBody(req);
      try {
        const targetId = String(body.workspaceId || '').trim();
        if (!targetId) throw new HttpError(400, 'workspaceId is required');
        const ws = workspaceManager.getWorkspace(targetId);
        if (!ws) throw new HttpError(404, `Unknown workspace: ${targetId}`);
        if (ws.isDefault) throw new HttpError(400, 'Cannot delete the default workspace', 'DEFAULT_WORKSPACE_PROTECTED');
        oauth.revokeWorkspaceOAuthState(ws.id);
        presets.deleteAllWorkspacePresets(ws.id);
        workspaceManager.deleteWorkspace(ws.id);
        await syncActiveTunnels().catch(() => {});
        sendJson(res, 200, { success: true, deletedId: ws.id });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        sendJson(res, code, { success: false, ...(err.code ? { code: err.code } : {}), error: err.message });
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/workspaces/rotate-token') {
      const body = await readJsonBody(req);
      try {
        const result = workspaceManager.rotateWorkspaceToken(body.workspaceId);
        sendJson(res, 200, { success: true, ...result });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        sendJson(res, code, { success: false, error: err.message });
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/workspaces/roots/add') {
      const body = await readJsonBody(req);
      try {
        const ws = resolveAdminWorkspace(url, body);
        workspaceManager.addExtraRoot(ws.id, {
          alias: body.alias,
          path: body.path,
          readOnly: body.readOnly
        });
        sendJson(res, 200, { success: true, extraRoots: ws.getExtraRootsWithStatus() });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        sendJson(res, code, { success: false, error: err.message });
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/workspaces/roots/update') {
      const body = await readJsonBody(req);
      try {
        const ws = resolveAdminWorkspace(url, body);
        workspaceManager.updateExtraRoot(ws.id, body.alias, {
          readOnly: body.readOnly,
          newAlias: body.newAlias
        });
        sendJson(res, 200, { success: true, extraRoots: ws.getExtraRootsWithStatus() });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        sendJson(res, code, { success: false, error: err.message });
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/workspaces/roots/remove') {
      const body = await readJsonBody(req);
      try {
        const ws = resolveAdminWorkspace(url, body);
        workspaceManager.removeExtraRoot(ws.id, body.alias);
        sendJson(res, 200, { success: true, extraRoots: ws.getExtraRootsWithStatus() });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        sendJson(res, code, { success: false, error: err.message });
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/workspaces/folders/add') {
      const body = await readJsonBody(req);
      try {
        const ws = resolveAdminWorkspace(url, body);
        const added = await workspaceManager.addFolder(ws.id, body.path);
        sendJson(res, 200, {
          success: true,
          added,
          project: ws.projectRoot,
          extraRoots: ws.getExtraRootsWithStatus(),
          folders: ws.getFoldersList()
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        sendJson(res, code, { success: false, error: err.message });
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/workspaces/folders/remove') {
      const body = await readJsonBody(req);
      try {
        const ws = resolveAdminWorkspace(url, body);
        const resRem = workspaceManager.removeFolder(ws.id, {
          index: Number.isInteger(body.index) ? body.index : undefined,
          path: body.path,
          alias: body.alias
        });
        sendJson(res, 200, { success: true, ...resRem });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        sendJson(res, code, { success: false, error: err.message });
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/oauth/decide') {
      const { reqId, decision } = await readJsonBody(req);
      if (!reqId || typeof reqId !== 'string' || (decision !== 'approve' && decision !== 'deny')) {
        sendJson(res, 400, { success: false, error: 'reqId and decision (approve|deny) are required' });
        return true;
      }
      const outcome = oauth.decidePendingRequest(reqId, decision);
      if (!outcome.ok) {
        sendJson(res, outcome.status, { success: false, error: outcome.error });
        return true;
      }
      if (outcome.status === 'denied') {
        console.log(`Dashboard: denied OAuth request from ${outcome.pending.clientName || outcome.pending.redirectHost}`);
        sendJson(res, 200, { success: true, status: 'denied' });
        return true;
      }
      console.log(`Dashboard: approved OAuth client ${outcome.client.name || outcome.pending.clientId} (${outcome.pending.redirectHost}, scope: ${outcome.pending.scope || 'mcp'})`);
      sendJson(res, 200, { success: true, status: 'approved' });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/keys/rotate') {
      const body = await readJsonBody(req);
      const stats = rotateMasterToken({
        revokeOAuthAndSessions: body.revokeOAuthAndSessions !== false
      });
      sendJson(res, 200, { success: true, ...stats });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/revoke-oauth-client') {
      const body = await readJsonBody(req);
      const { clientId } = body;
      if (!clientId || typeof clientId !== 'string') {
        sendJson(res, 400, { success: false, error: 'clientId is required' });
        return true;
      }
      const expectedWs = (typeof body.workspaceId === 'string' && body.workspaceId.trim())
        ? body.workspaceId.trim()
        : (url.searchParams.get('ws') || null);
      const revoked = oauth.revokeOAuthClient(clientId, expectedWs);
      if (!revoked) { sendJson(res, 404, { success: false, error: 'OAuth client not found' }); return true; }
      console.log(`Dashboard: revoked OAuth client ${clientId} (${revoked.client.name || 'Unnamed'}, ${revoked.revokedTokens} tokens)`);
      sendJson(res, 200, { success: true, clientId, revokedTokens: revoked.revokedTokens });
      return true;
    }

    return false;
  }

  return {
    isAdminRoutePath,
    scheduleDashboardPush,
    closeAllDashboardSse,
    dashboardData,
    handleAdminRoute
  };
}

module.exports = {
  isAdminRoutePath,
  createAdminRouter
};
