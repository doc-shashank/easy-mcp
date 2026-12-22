'use strict';

const fs = require('fs');
const {
  HttpError,
  NO_ACTIVE_FOLDER_ERROR
} = require('../../security');
const { parsePresetCommand, normalizePresetSpec } = require('../../presets');
const { stripAnsi } = require('../../tools');

async function handlePresetsAdminRoute(req, res, url, ctx) {
  const {
    presets,
    resolveAdminWorkspace,
    redactLogSecrets,
    sendJson,
    readJsonBody
  } = ctx;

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
      const cleanOut = redactLogSecrets(stripAnsi(String(r.output || '')));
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

  return false;
}

module.exports = {
  handlePresetsAdminRoute
};
