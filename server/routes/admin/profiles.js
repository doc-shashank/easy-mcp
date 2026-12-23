'use strict';

const { HttpError } = require('../../security');
const { checkProfileExecutablePaths } = require('../../profiles');

async function handleProfilesAdminRoute(req, res, url, ctx) {
  const {
    getProfileManager,
    resolveAdminWorkspace,
    notifyWorkspacesOfProfileChange,
    pushServerLog,
    scheduleDashboardPush,
    sendJson,
    readJsonBody
  } = ctx;

  const profileManager = getProfileManager();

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
      const warnings = await checkProfileExecutablePaths(result.profile);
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

  return false;
}

module.exports = {
  handleProfilesAdminRoute
};
