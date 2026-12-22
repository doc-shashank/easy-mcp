'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

function createLifecycleController({
  getWorkspaceManager,
  getTunnel,
  getOAuth,
  getAdminRouter,
  getServer,
  getBoundPort,
  defaultPort,
  isExplicitTokenOverride,
  getToken,
  getDesiredTunnelProviders,
  resetObservability,
  scheduleDashboardPush
}) {
  function softRestart(ws) {
    const workspaceManager = getWorkspaceManager();
    const target = ws || workspaceManager.getDefaultWorkspace();
    target.softRestart();
    if (target.isDefault) {
      resetObservability();
    }
    scheduleDashboardPush('restart');
  }

  function softRestartAll() {
    const workspaceManager = getWorkspaceManager();
    for (const w of workspaceManager.listWorkspaces()) {
      w.softRestart();
    }
    resetObservability();
    scheduleDashboardPush('restart');
  }

  function scheduleFullRestart() {
    const workspaceManager = getWorkspaceManager();
    const tunnel = getTunnel();
    const oauth = getOAuth();
    const adminRouter = getAdminRouter();
    const server = getServer();

    const defaultWs = workspaceManager.getDefaultWorkspace();
    const launcher = path.join(__dirname, '..', '..', 'easy-mcp.js');
    const desiredTunnels = getDesiredTunnelProviders();
    const cmd = fs.existsSync(launcher)
      ? [
          process.execPath,
          launcher,
          ...(defaultWs.projectRoot ? [defaultWs.projectRoot] : []),
          '--port', String(getBoundPort() || defaultPort),
          '--no-open',
          ...(defaultWs.readOnly ? ['--read-only'] : []),
          ...(!defaultWs.disableShell ? ['--enable-shell'] : []),
          ...(!defaultWs.protectSecrets ? ['--allow-secrets'] : []),
          ...(defaultWs.skipJail ? ['--dangerously-skip-jail'] : []),
          ...(desiredTunnels.size === 0 ? ['--no-tunnel'] : [])
        ]
      : [process.execPath, path.join(__dirname, '..', 'index.js'), ...process.argv.slice(2)];

    const restartEnv = { ...process.env };
    delete restartEnv.EASY_MCP_TUNNEL;
    delete restartEnv.EASY_MCP_TUNNEL_EXPLICIT;
    const token = getToken();
    if (isExplicitTokenOverride() && token) {
      restartEnv.EASY_MCP_TOKEN = token;
      restartEnv.EASY_MCP_TOKEN_EXPLICIT = '1';
    } else {
      delete restartEnv.EASY_MCP_TOKEN;
      delete restartEnv.EASY_MCP_TOKEN_EXPLICIT;
    }

    const helper = [
      "const cp=require('child_process');",
      "setTimeout(()=>{ try {",
      "const c=cp.spawn(process.argv[1],process.argv.slice(2),{detached:true,stdio:'ignore',windowsHide:true,env:process.env});",
      "c.unref(); } catch(e){ console.error('restart spawn failed:',e.message); } }, 1500);"
    ].join('\n');

    try {
      const p = spawn(process.execPath, ['-e', helper, ...cmd], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: restartEnv
      });
      p.unref();
    } catch (err) {
      console.error('Could not schedule restart:', err.message);
    }

    console.log('Dashboard: full restart requested — process will exit');
    workspaceManager.stopAll();
    if (adminRouter) adminRouter.closeAllDashboardSse();
    setTimeout(() => {
      try { tunnel.stopTunnel(); } catch {}
      tunnel.clearPidFile();
      oauth.saveOAuthSync();
      try {
        server.close(() => process.exit(0));
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      } catch { process.exit(0); }
      setTimeout(() => process.exit(0), 500).unref();
    }, 300);
  }

  return {
    softRestart,
    softRestartAll,
    scheduleFullRestart
  };
}

module.exports = {
  createLifecycleController
};
