'use strict';

const { HttpError } = require('../../security');
const { isAdminAssetPath, handleAssetRoute } = require('./assets');
const { buildDashboardData } = require('./dashboard-view');
const { handleWorkspaceAdminRoute } = require('./workspaces');
const { handleProfilesAdminRoute } = require('./profiles');
const { handlePresetsAdminRoute } = require('./presets');
const { handleSecurityAdminRoute } = require('./security');
const { handleRuntimeAdminRoute } = require('./runtime');

const MAX_DASHBOARD_SSE = 8;

function isAdminRoutePath(pathname) {
  return isAdminAssetPath(pathname) || pathname.startsWith('/api/');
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
  serverLogs,
  transportErrors,
  isShuttingDown,
  isNoTunnelBoot = () => false,
  isHeadless = () => false,
  headlessGraceMs = 4500,
  redactLogSecrets,
  pushServerLog,
  syncActiveTunnels,
  getEnabledTunnelProviders = () => new Set(),
  setGlobalTunnelProvider,
  refreshGlobalTunnelProvider,
  setCloudflareProtocolGlobal,
  notifyWorkspacesOfProfileChange,
  rotateMasterToken,
  softRestart,
  softRestartAll,
  scheduleFullRestart,
  scheduleShutdown,
  sendJson,
  readJsonBody
}) {
  const dashboardSseClients = new Set(); // Set<{ res, keepAlive }>
  const serverStartedAt = new Date().toISOString();
  let dashboardPushSeq = 0;
  let dashboardPushTimer = null;
  const pendingDashboardPushReasons = new Set();
  let isBroadcastingDashboard = false;
  let hadDashboardSseClient = false;
  let headlessShutdownTimer = null;
  let suppressHeadlessAutoShutdown = false;

  function cancelHeadlessShutdownTimer() {
    if (headlessShutdownTimer) {
      clearTimeout(headlessShutdownTimer);
      headlessShutdownTimer = null;
    }
  }

  function suppressAutoShutdown() {
    suppressHeadlessAutoShutdown = true;
    cancelHeadlessShutdownTimer();
  }

  function maybeScheduleHeadlessAutoShutdown() {
    if (!isHeadless() || !hadDashboardSseClient || dashboardSseClients.size > 0) return;
    if (isShuttingDown() || suppressHeadlessAutoShutdown) return;
    if (headlessShutdownTimer || typeof scheduleShutdown !== 'function') return;
    headlessShutdownTimer = setTimeout(() => {
      headlessShutdownTimer = null;
      if (dashboardSseClients.size > 0 || isShuttingDown() || suppressHeadlessAutoShutdown) return;
      scheduleShutdown('dashboard-closed');
    }, headlessGraceMs);
    if (typeof headlessShutdownTimer.unref === 'function') headlessShutdownTimer.unref();
  }

  function closeDashboardSseClient(client) {
    if (!client) return;
    const removed = dashboardSseClients.delete(client);
    if (client.keepAlive) {
      clearInterval(client.keepAlive);
      client.keepAlive = null;
    }
    try {
      if (client.res && !client.res.writableEnded && !client.res.destroyed) client.res.end();
    } catch {}
    if (removed) {
      maybeScheduleHeadlessAutoShutdown();
    }
  }

  function closeAllDashboardSse() {
    cancelHeadlessShutdownTimer();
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

  const routeCtx = {
    version,
    port,
    serverStartedAt,
    adminSecret,
    getBoundPort,
    getMasterToken,
    getTokenMeta,
    getWorkspaceManager,
    getProfileManager,
    getOAuth,
    getTunnel,
    presets,
    serverLogs,
    transportErrors,
    isNoTunnelBoot,
    isHeadless,
    redactLogSecrets,
    pushServerLog,
    scheduleDashboardPush,
    resolveAdminWorkspace,
    syncActiveTunnels,
    getEnabledTunnelProviders,
    setGlobalTunnelProvider,
    refreshGlobalTunnelProvider,
    setCloudflareProtocolGlobal,
    notifyWorkspacesOfProfileChange,
    rotateMasterToken,
    softRestart,
    softRestartAll,
    scheduleFullRestart,
    scheduleShutdown,
    sendJson,
    readJsonBody
  };

  function dashboardData(wsId = 'default') {
    return buildDashboardData(wsId, routeCtx);
  }

  function handleEventsStream(req, res) {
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
    hadDashboardSseClient = true;
    cancelHeadlessShutdownTimer();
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

  async function handleAdminRoute(req, res, url) {
    if (handleAssetRoute(req, res, url, routeCtx)) return true;

    if (req.method === 'GET' && url.pathname === '/api/events') {
      return handleEventsStream(req, res);
    }
    if (req.method === 'GET' && url.pathname === '/api/dashboard') {
      const ws = resolveAdminWorkspace(url);
      sendJson(res, 200, dashboardData(ws.id));
      return true;
    }

    if (await handleRuntimeAdminRoute(req, res, url, routeCtx)) return true;
    if (await handleWorkspaceAdminRoute(req, res, url, routeCtx)) return true;
    if (await handlePresetsAdminRoute(req, res, url, routeCtx)) return true;
    if (await handleProfilesAdminRoute(req, res, url, routeCtx)) return true;
    if (await handleSecurityAdminRoute(req, res, url, routeCtx)) return true;

    return false;
  }

  return {
    isAdminRoutePath,
    scheduleDashboardPush,
    closeAllDashboardSse,
    suppressAutoShutdown,
    dashboardData,
    handleAdminRoute
  };
}

module.exports = {
  isAdminRoutePath,
  createAdminRouter
};
