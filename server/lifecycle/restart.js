'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { spawnStandbyProcess } = require('./standby');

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
  getAdminSecret = () => '',
  easyMcpHome = '',
  version = '0.0.0',
  canSpawnStandby = () => false,
  isHeadless = () => false,
  isSupervised = () => false,
  closeServer,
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

  function performProcessExit(signal) {
    if (typeof closeServer === 'function') {
      closeServer({ exitProcess: true, signal });
      return;
    }
    const workspaceManager = getWorkspaceManager();
    const tunnel = getTunnel();
    const oauth = getOAuth();
    const adminRouter = getAdminRouter();
    const server = getServer();

    workspaceManager.stopAll();
    if (adminRouter) adminRouter.closeAllDashboardSse();
    try { tunnel.stopTunnel(); } catch {}
    tunnel.clearPidFile();
    oauth.saveOAuthSync();
    try {
      server.close(() => process.exit(0));
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    } catch { process.exit(0); }
    setTimeout(() => process.exit(0), 500).unref();
  }

  function scheduleShutdown(reason = 'dashboard', { handoffStandby = false } = {}) {
    const adminRouter = getAdminRouter();
    if (adminRouter && typeof adminRouter.suppressAutoShutdown === 'function') {
      adminRouter.suppressAutoShutdown();
    }

    if (handoffStandby && canSpawnStandby()) {
      const workspaceManager = getWorkspaceManager();
      const defaultWs = workspaceManager.getDefaultWorkspace();
      const desiredTunnels = getDesiredTunnelProviders();
      const port = getBoundPort() || defaultPort;
      const token = getToken();
      const tokenOverride = isExplicitTokenOverride() && token ? token : null;
      try {
        spawnStandbyProcess({
          port,
          adminSecret: getAdminSecret(),
          version,
          easyMcpHome,
          projectRoot: defaultWs.projectRoot || '',
          readOnly: !!defaultWs.readOnly,
          noTunnel: desiredTunnels.size === 0,
          headless: !!isHeadless(),
          tokenOverride
        });
      } catch (err) {
        console.error('Could not spawn standby listener:', err.message);
      }
    }

    const supervised = isSupervised() && typeof process.send === 'function' && process.connected;
    if (supervised) {
      try {
        process.send({ type: 'shutdown-requested', reason: String(reason || 'dashboard') });
      } catch {}
    }

    console.log(`Easy MCP: server shutdown requested (${reason}) — process will exit`);
    setTimeout(() => performProcessExit(reason), 150).unref();
  }

  function scheduleFullRestart() {
    const workspaceManager = getWorkspaceManager();
    const adminRouter = getAdminRouter();
    if (adminRouter && typeof adminRouter.suppressAutoShutdown === 'function') {
      adminRouter.suppressAutoShutdown();
    }

    const defaultWs = workspaceManager.getDefaultWorkspace();
    const desiredTunnels = getDesiredTunnelProviders();
    const port = getBoundPort() || defaultPort;
    const token = getToken();
    const tokenOverride = isExplicitTokenOverride() && token ? token : null;
    const headless = !!isHeadless();

    // Preferred path: when running under easy-mcp.js supervisor with IPC, hand off
    // the restart parameters in-place so the supervisor respawns server/index.js
    // in the same terminal (or headless supervisor) without opening a new console window.
    const supervised = isSupervised() && typeof process.send === 'function' && process.connected;
    if (supervised) {
      try {
        process.send({
          type: 'full-restart',
          port,
          projectRoot: defaultWs.projectRoot || '',
          readOnly: !!defaultWs.readOnly,
          enableShell: !defaultWs.disableShell,
          allowSecrets: !defaultWs.protectSecrets,
          skipJail: !!defaultWs.skipJail,
          noTunnel: desiredTunnels.size === 0,
          headless,
          tokenOverride
        });
        console.log('Dashboard: full restart requested — handing off to supervisor');
        setTimeout(() => performProcessExit('full-restart'), 150).unref();
        return;
      } catch (err) {
        console.error('IPC restart handoff failed, falling back to detached spawn:', err.message);
      }
    }

    // Fallback path: unsupervised direct launch (e.g. `node server.js`)
    const launcher = path.join(__dirname, '..', '..', 'easy-mcp.js');
    const cmd = fs.existsSync(launcher)
      ? [
          process.execPath,
          launcher,
          ...(defaultWs.projectRoot ? [defaultWs.projectRoot] : []),
          '--port', String(port),
          '--no-open',
          ...(defaultWs.readOnly ? ['--read-only'] : []),
          ...(!defaultWs.disableShell ? ['--enable-shell'] : []),
          ...(!defaultWs.protectSecrets ? ['--allow-secrets'] : []),
          ...(defaultWs.skipJail ? ['--dangerously-skip-jail'] : []),
          ...(desiredTunnels.size === 0 ? ['--no-tunnel'] : []),
          ...(headless ? ['--headless', '--headless-child'] : [])
        ]
      : [process.execPath, path.join(__dirname, '..', 'index.js'), ...process.argv.slice(2)];

    const restartEnv = { ...process.env };
    delete restartEnv.EASY_MCP_TUNNEL;
    delete restartEnv.EASY_MCP_TUNNEL_EXPLICIT;
    delete restartEnv.EASY_MCP_SUPERVISED;
    delete restartEnv.EASY_MCP_SUPERVISOR_PID;
    if (headless) {
      restartEnv.EASY_MCP_HEADLESS = '1';
    } else {
      delete restartEnv.EASY_MCP_HEADLESS;
    }
    if (tokenOverride) {
      restartEnv.EASY_MCP_TOKEN = tokenOverride;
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
    setTimeout(() => performProcessExit('full-restart'), 300).unref();
  }

  return {
    softRestart,
    softRestartAll,
    scheduleFullRestart,
    scheduleShutdown
  };
}

module.exports = {
  createLifecycleController
};
