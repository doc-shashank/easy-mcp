'use strict';

const { HttpError } = require('../../security');
const { stripAnsi } = require('../../tools');

async function handleRuntimeAdminRoute(req, res, url, ctx) {
  const {
    getWorkspaceManager,
    getTunnel,
    serverLogs,
    transportErrors,
    resolveAdminWorkspace,
    redactLogSecrets,
    scheduleDashboardPush,
    syncActiveTunnels,
    getEnabledTunnelProviders,
    setGlobalTunnelProvider,
    refreshGlobalTunnelProvider,
    setCloudflareProtocolGlobal,
    softRestart,
    softRestartAll,
    scheduleFullRestart,
    scheduleShutdown,
    sendJson,
    readJsonBody
  } = ctx;

  const workspaceManager = getWorkspaceManager();
  const tunnel = getTunnel();

  if (req.method === 'GET' && url.pathname === '/api/call-details') {
    const id = Number(url.searchParams.get('id'));
    const rawWs = url.searchParams.get('ws') || '';
    const primaryWs = (rawWs && workspaceManager.getWorkspace(rawWs)) || workspaceManager.getDefaultWorkspace();
    const searchOrder = [primaryWs, ...workspaceManager.listWorkspaces().filter(w => w.id !== primaryWs.id)];
    for (const w of searchOrder) {
      const live = w.telemetry.getInFlight(id);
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
      const c = w.telemetry.findRecentCall(id);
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
    const { mode, scope } = body;
    if (mode !== 'soft' && mode !== 'hard') { sendJson(res, 400, { success: false, error: 'mode must be soft or hard' }); return true; }
    if (mode === 'soft') {
      const explicitWsId = (typeof body.workspaceId === 'string' && body.workspaceId.trim()) || url.searchParams.get('ws') || '';
      if (scope === 'all' || (!explicitWsId && typeof softRestartAll === 'function')) {
        softRestartAll();
        sendJson(res, 200, { success: true, mode: 'soft', scope: 'all', reload: true });
        return true;
      }
      const ws = resolveAdminWorkspace(url, body);
      softRestart(ws);
      sendJson(res, 200, { success: true, mode: 'soft', workspaceId: ws.id, reload: true });
      return true;
    }
    sendJson(res, 200, { success: true, mode: 'hard', reload: true, tunnelUrlChanges: tunnel.getProviderState('cloudflare').active });
    scheduleFullRestart();
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/shutdown') {
    if (typeof scheduleShutdown !== 'function') {
      sendJson(res, 501, { success: false, error: 'Shutdown handler unavailable' });
      return true;
    }
    sendJson(res, 200, { success: true, shuttingDown: true, standby: true });
    scheduleShutdown('dashboard', { handoffStandby: true });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/tunnels/set') {
    const body = await readJsonBody(req);
    const provider = String(body.provider || '').trim().toLowerCase();
    const enabled = !!body.enabled;
    try {
      const outcome = await setGlobalTunnelProvider(provider, enabled);
      const enabledSet = getEnabledTunnelProviders();
      sendJson(res, 200, {
        ...outcome,
        tunnelMode: tunnel.getTunnelMode(),
        activeTunnels: tunnel.getActiveProviders(),
        enabledTunnels: {
          cloudflare: enabledSet.has('cloudflare'),
          funnel: enabledSet.has('funnel')
        },
        tailscaleInstalled: tunnel.isTailscaleAvailable().available
      });
    } catch (err) {
      const code = err instanceof HttpError ? err.statusCode : 400;
      sendJson(res, code, { success: false, error: err.message });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/tunnels/refresh') {
    const body = await readJsonBody(req);
    const provider = String(body.provider || '').trim().toLowerCase();
    const probeOnly = !!body.probeOnly;
    try {
      const outcome = await refreshGlobalTunnelProvider(provider, { probeOnly });
      const enabledSet = getEnabledTunnelProviders();
      sendJson(res, 200, {
        ...outcome,
        tunnelMode: tunnel.getTunnelMode(),
        activeTunnels: tunnel.getActiveProviders(),
        enabledTunnels: {
          cloudflare: enabledSet.has('cloudflare'),
          funnel: enabledSet.has('funnel')
        },
        tailscaleInstalled: tunnel.isTailscaleAvailable().available
      });
    } catch (err) {
      const code = err instanceof HttpError ? err.statusCode : 400;
      sendJson(res, code, { success: false, error: err.message });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/tunnels/settings') {
    const body = await readJsonBody(req);
    const proto = String(body.cloudflareProtocol || '').trim().toLowerCase();
    try {
      const outcome = await setCloudflareProtocolGlobal(proto);
      sendJson(res, 200, outcome);
    } catch (err) {
      const code = err instanceof HttpError ? err.statusCode : 400;
      sendJson(res, code, { success: false, error: err.message });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/set-tunnel') {
    const body = await readJsonBody(req);
    const { mode } = body;
    const ws = resolveAdminWorkspace(url, body);
    try {
      if (!['cloudflare', 'funnel', 'none'].includes(mode)) {
        throw new Error('Unknown tunnel mode: ' + mode);
      }
      ws.updateSettings({ tunnelMode: mode });
      const enabledSet = getEnabledTunnelProviders();
      const pState = (mode === 'cloudflare' || mode === 'funnel') ? tunnel.getProviderState(mode) : { active: false, url: '', error: '' };
      scheduleDashboardPush('tunnel');
      sendJson(res, 200, {
        success: true,
        workspaceId: ws.id,
        workspaceTunnelMode: ws.tunnelMode,
        tunnelMode: tunnel.getTunnelMode(),
        activeTunnels: tunnel.getActiveProviders(),
        enabledTunnels: {
          cloudflare: enabledSet.has('cloudflare'),
          funnel: enabledSet.has('funnel')
        },
        providerEnabled: mode === 'none' ? true : enabledSet.has(mode),
        publicUrl: (mode === 'none' || !pState.active) ? null : (pState.url || null),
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

  if (req.method === 'GET' && url.pathname === '/api/job-logs') {
    const ws = resolveAdminWorkspace(url);
    const id = url.searchParams.get('id') || '';
    const info = ws.toolRegistry.getJobLog(id);
    if (!info) { sendJson(res, 404, { success: false, error: 'Job not found' }); return true; }
    sendJson(res, 200, { success: true, ...info });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/stop-job') {
    const body = await readJsonBody(req);
    const ws = resolveAdminWorkspace(url, body);
    const normId = (typeof ws.toolRegistry.normalizeJobId === 'function' ? ws.toolRegistry.normalizeJobId(body.id) : '') || body.id;
    const job = ws.toolRegistry.jobs.get(normId);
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

  if (req.method === 'POST' && url.pathname === '/api/clear-sessions') {
    const body = await readJsonBody(req);
    const ws = resolveAdminWorkspace(url, body);
    const cleared = ws.sessions.clear();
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

  return false;
}

module.exports = {
  handleRuntimeAdminRoute
};
