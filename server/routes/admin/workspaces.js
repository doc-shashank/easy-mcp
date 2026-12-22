'use strict';

const os = require('os');
const { HttpError } = require('../../security');
const { pickFolderNative, pickFileNative } = require('../../folder-picker');

async function handleWorkspaceAdminRoute(req, res, url, ctx) {
  if (req.method !== 'POST') return false;
  const {
    getWorkspaceManager,
    getOAuth,
    getTunnel,
    presets,
    resolveAdminWorkspace,
    scheduleDashboardPush,
    syncActiveTunnels,
    sendJson,
    readJsonBody
  } = ctx;

  const workspaceManager = getWorkspaceManager();
  const oauth = getOAuth();
  const tunnel = getTunnel();

  if (url.pathname === '/api/set-project') {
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

  if (url.pathname === '/api/pick-folder') {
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

  if (url.pathname === '/api/pick-file') {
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

  if (url.pathname === '/api/settings') {
    const body = await readJsonBody(req);
    const ws = resolveAdminWorkspace(url, body);
    const wsPatch = {};
    if (typeof body.readOnly === 'boolean') wsPatch.readOnly = body.readOnly;
    if (typeof body.disableShell === 'boolean') wsPatch.disableShell = body.disableShell;
    if (typeof body.skipJail === 'boolean') wsPatch.skipJail = body.skipJail;
    if (typeof body.protectSecrets === 'boolean') wsPatch.protectSecrets = body.protectSecrets;
    if (typeof body.includeTokenInLink === 'boolean') wsPatch.includeTokenInLink = body.includeTokenInLink;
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
      wsPatch.disabledTools = body.disabledTools.filter(n => typeof n === 'string' && validNames.has(n));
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

  if (url.pathname === '/api/tools') {
    const body = await readJsonBody(req);
    const ws = resolveAdminWorkspace(url, body);
    try {
      const result = ws.toggleTools({
        name: body.name,
        category: body.category,
        names: body.names,
        enabled: !!body.enabled
      });
      sendJson(res, 200, {
        success: true,
        workspaceId: ws.id,
        disabledTools: result.disabledTools,
        toolsCount: result.toolsCount
      });
    } catch (err) {
      const code = err instanceof HttpError ? err.statusCode : 400;
      sendJson(res, code, { success: false, error: err.message });
    }
    return true;
  }

  if (url.pathname === '/api/workspaces/create') {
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

  if (url.pathname === '/api/workspaces/rename') {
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

  if (url.pathname === '/api/workspaces/delete') {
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

  if (url.pathname === '/api/workspaces/rotate-token') {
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

  if (url.pathname === '/api/workspaces/roots/add') {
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

  if (url.pathname === '/api/workspaces/roots/update') {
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

  if (url.pathname === '/api/workspaces/roots/remove') {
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

  if (url.pathname === '/api/workspaces/folders/add') {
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

  if (url.pathname === '/api/workspaces/folders/remove') {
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

  return false;
}

module.exports = {
  handleWorkspaceAdminRoute
};
