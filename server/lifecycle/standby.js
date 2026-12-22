'use strict';

/*
 * Easy MCP — Headless Port-Handoff Standby Listener
 *
 * Binds 127.0.0.1:<port> ONLY after the user explicitly shuts down the main
 * Easy MCP server from the local dashboard, allowing one-click recovery via
 * "Start Server" without putting a reverse proxy in front of live MCP traffic.
 *
 * Security invariants:
 * - Receives ADMIN_SECRET and respawn config strictly over stdin (never CLI args or disk).
 * - Loopback-only (`127.0.0.1`, `exclusive: true`), rejects proxied/tunneled headers and
 *   non-loopback Host headers via `isLocalAdminRequest`.
 * - Requires `X-Easy-Mcp-Admin` (constant-time `safeEqual`) on all `/api/*` routes; no CORS.
 * - Clickjacking protection (`X-Frame-Options: DENY`, `frame-ancestors 'none'`).
 * - `POST /api/start` ignores request body and respawns with fail-closed safe defaults
 *   (Shell OFF, Workspace Jail ON, Secret Guard ON).
 * - Auto-exits if no dashboard connects within `initialConnectTimeoutMs` (15s) or once
 *   all dashboard SSE clients disconnect for `disconnectGraceMs` (3s).
 */

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const { safeEqual, isLocalAdminRequest } = require('../security');

const MAX_STANDBY_SSE = 8;
const DASHBOARD_DIR = path.join(__dirname, '..', '..', 'dashboard');
const DASHBOARD_HTML_PATH = path.join(DASHBOARD_DIR, 'index.html');
const DASHBOARD_CSS_PATH = path.join(DASHBOARD_DIR, 'style.css');

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildSafeRespawnSpec(config = {}) {
  const launcher = path.join(__dirname, '..', '..', 'easy-mcp.js');
  const port = Number.isInteger(Number(config.port)) && Number(config.port) > 0 ? Number(config.port) : 9494;
  const projectRoot = typeof config.projectRoot === 'string' && config.projectRoot.trim() ? config.projectRoot.trim() : '';

  // Fail-closed: NEVER carry over dangerous flags (--enable-shell, --dangerously-skip-jail, --allow-secrets)
  const args = [
    launcher,
    ...(projectRoot ? [projectRoot] : []),
    '--port', String(port),
    '--no-open',
    '--headless',
    ...(config.readOnly ? ['--read-only'] : []),
    ...(config.noTunnel ? ['--no-tunnel'] : [])
  ];

  const env = { ...process.env };
  delete env.EASY_MCP_TUNNEL;
  delete env.EASY_MCP_TUNNEL_EXPLICIT;
  delete env.EASY_MCP_SUPERVISED;
  delete env.EASY_MCP_SUPERVISOR_PID;
  delete env.EASY_MCP_HEADLESS;
  delete env.EASY_MCP_ENABLE_SHELL;
  delete env.EASY_MCP_SKIP_JAIL;
  delete env.EASY_MCP_PROTECT_SECRETS;
  if (typeof config.easyMcpHome === 'string' && config.easyMcpHome.trim()) {
    env.EASY_MCP_HOME = config.easyMcpHome.trim();
  }
  if (typeof config.tokenOverride === 'string' && config.tokenOverride.trim()) {
    env.EASY_MCP_TOKEN = config.tokenOverride.trim();
    env.EASY_MCP_TOKEN_EXPLICIT = '1';
  } else {
    delete env.EASY_MCP_TOKEN;
    delete env.EASY_MCP_TOKEN_EXPLICIT;
  }

  return { execPath: process.execPath, args, env };
}

function defaultSpawnRespawn(config) {
  const spec = buildSafeRespawnSpec(config);
  const child = spawn(spec.execPath, spec.args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: spec.env
  });
  child.unref();
  return child;
}

function renderStandbyHtml({ version = '0.0.0', adminSecret = '' }) {
  const safeVer = escapeHtml(version);
  const safeSecret = escapeHtml(adminSecret);
  const template = fs.readFileSync(DASHBOARD_HTML_PATH, 'utf8');
  const standbyScript = `<script>
(function(){
  const admin = document.querySelector('meta[name="easy-mcp-admin"]')?.content || '';
  const wsPanel = document.getElementById('landingWorkspacesPanel');
  const standbyPanel = document.getElementById('landingStandbyPanel');
  if (wsPanel) wsPanel.setAttribute('aria-hidden', 'true');
  if (standbyPanel) standbyPanel.setAttribute('aria-hidden', 'false');
  let starting = false;

  async function keepStandbyAlive(){
    while (!starting) {
      try {
        const res = await fetch('/api/events', {
          headers: { 'X-Easy-Mcp-Admin': admin, 'Accept': 'text/event-stream' },
          cache: 'no-store'
        });
        if (!res.ok || !res.body) break;
        const reader = res.body.getReader();
        while (!starting) {
          const { done } = await reader.read();
          if (done) break;
        }
      } catch {}
      if (starting) break;
      await new Promise(r => setTimeout(r, 1500));
    }
  }
  keepStandbyAlive();

  window.startServerFromStandby = async function(btn){
    if (starting) return;
    starting = true;
    const startBtn = btn || document.getElementById('standbyStartServerBtn');
    const msg = document.getElementById('standbyStatusMsg');
    if (startBtn) startBtn.disabled = true;
    if (msg) msg.textContent = 'Starting Easy MCP server…';
    try {
      const res = await fetch('/api/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': admin },
        body: '{}'
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.success === false) throw new Error(data.error || ('HTTP ' + res.status));
      await new Promise(r => setTimeout(r, 800));
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        try {
          const probe = await fetch('/', { cache: 'no-store' });
          if (probe.ok) {
            const html = await probe.text();
            if (!html.includes('name="easy-mcp-standby"')) {
              if (msg) msg.textContent = 'Easy MCP is back online — reloading…';
              setTimeout(() => location.reload(), 200);
              return;
            }
          }
        } catch {}
        await new Promise(r => setTimeout(r, 500));
      }
      if (msg) msg.textContent = 'Server did not respond in time. Try launching Easy MCP from your terminal or shortcut.';
      if (startBtn) startBtn.disabled = false;
      starting = false;
    } catch (err) {
      if (msg) msg.textContent = 'Could not start server: ' + (err && err.message ? err.message : 'network error');
      if (startBtn) startBtn.disabled = false;
      starting = false;
    }
  };
})();
</script>`;

  let html = template
    .replace('__EASY_MCP_ADMIN__', safeSecret)
    .replace(/__EASY_MCP_VERSION__/g, safeVer)
    .replace(
      /(<meta name="easy-mcp-admin"[^>]*>)/,
      '$1\n<meta name="easy-mcp-standby" content="1">'
    )
    .replace(
      'id="landingView" class="stage-view is-active"',
      'id="landingView" class="stage-view is-active is-standby"'
    )
    .replace(/<script[^>]*src="\/dashboard\/app\.js"[^>]*><\/script>/i, '');

  return html.replace('</body>', `${standbyScript}\n</body>`);
}

function createStandbyServer(options = {}) {
  const port = Number.isInteger(Number(options.port)) && Number(options.port) >= 0 ? Number(options.port) : 9494;
  const adminSecret = typeof options.adminSecret === 'string' && options.adminSecret.length >= 16
    ? options.adminSecret
    : crypto.randomBytes(32).toString('hex');
  const version = String(options.version || '0.0.0');
  const easyMcpHome = options.easyMcpHome || process.env.EASY_MCP_HOME || path.join(os.homedir(), '.easy-mcp');
  const pidFile = path.join(easyMcpHome, 'server.pid');
  const initialConnectTimeoutMs = Number.isFinite(options.initialConnectTimeoutMs) && options.initialConnectTimeoutMs >= 0
    ? options.initialConnectTimeoutMs
    : 15000;
  const disconnectGraceMs = Number.isFinite(options.disconnectGraceMs) && options.disconnectGraceMs >= 0
    ? options.disconnectGraceMs
    : 3000;
  const shouldWritePidFile = !!options.writePidFile;
  const exitProcess = !!options.exitProcess;
  const spawnRespawn = typeof options.spawnRespawn === 'function' ? options.spawnRespawn : defaultSpawnRespawn;

  const sseClients = new Set();
  let boundPort = port;
  let hadClient = false;
  let closing = false;
  let starting = false;
  let initialConnectTimer = null;
  let disconnectGraceTimer = null;

  function writeStandbyPidFile() {
    if (!shouldWritePidFile) return;
    try {
      fs.mkdirSync(easyMcpHome, { recursive: true, mode: 0o700 });
      const tmp = `${pidFile}.tmp.${process.pid}`;
      const payload = { standbyPid: process.pid, port: boundPort, standby: true };
      fs.writeFileSync(tmp, JSON.stringify(payload) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, pidFile);
      if (process.platform !== 'win32') fs.chmodSync(pidFile, 0o600);
    } catch {}
  }

  function clearStandbyPidFile() {
    if (!shouldWritePidFile) return;
    try {
      const rec = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
      if (rec && rec.standbyPid === process.pid) fs.unlinkSync(pidFile);
    } catch {}
  }

  function clearTimers() {
    if (initialConnectTimer) { clearTimeout(initialConnectTimer); initialConnectTimer = null; }
    if (disconnectGraceTimer) { clearTimeout(disconnectGraceTimer); disconnectGraceTimer = null; }
  }

  function sendJson(res, statusCode, obj) {
    if (res.writableEnded || res.destroyed) return;
    const body = JSON.stringify(obj);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store'
    });
    res.end(body);
  }

  function closeSseClient(client) {
    if (!client) return;
    const removed = sseClients.delete(client);
    if (client.keepAlive) {
      clearInterval(client.keepAlive);
      client.keepAlive = null;
    }
    try {
      if (client.res && !client.res.writableEnded && !client.res.destroyed) client.res.end();
    } catch {}
    if (removed && hadClient && sseClients.size === 0 && !closing && !starting && !disconnectGraceTimer) {
      disconnectGraceTimer = setTimeout(() => {
        disconnectGraceTimer = null;
        if (sseClients.size === 0 && !closing && !starting) {
          close({ shouldExit: exitProcess });
        }
      }, disconnectGraceMs);
      if (typeof disconnectGraceTimer.unref === 'function') disconnectGraceTimer.unref();
    }
  }

  const server = http.createServer((req, res) => {
    if (!isLocalAdminRequest(req, boundPort)) {
      sendJson(res, 403, { error: 'Standby interface is restricted to local loopback requests' });
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);
    } catch {
      sendJson(res, 400, { error: 'Invalid URL' });
      return;
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/dashboard')) {
      const html = renderStandbyHtml({ version, adminSecret });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(html),
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "frame-ancestors 'none'"
      });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/dashboard/style.css') {
      const css = fs.readFileSync(DASHBOARD_CSS_PATH, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/css; charset=utf-8',
        'Content-Length': Buffer.byteLength(css),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      res.end(css);
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      const provided = String(req.headers['x-easy-mcp-admin'] || '');
      if (!provided || !safeEqual(provided, adminSecret)) {
        sendJson(res, 401, { error: 'Invalid or missing X-Easy-Mcp-Admin header' });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/dashboard') {
        sendJson(res, 200, {
          stopped: true,
          standby: true,
          version,
          localPort: boundPort,
          headless: !!options.headless
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/events') {
        if (req.socket) {
          req.socket.setTimeout(0);
          req.socket.setKeepAlive(true, 10000);
          req.socket.setNoDelay(true);
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no'
        });
        if (sseClients.size >= MAX_STANDBY_SSE) {
          const oldest = sseClients.values().next().value;
          if (oldest) closeSseClient(oldest);
        }
        const client = { res, keepAlive: null };
        sseClients.add(client);
        hadClient = true;
        clearTimers();
        const cleanup = () => closeSseClient(client);
        req.on('close', cleanup);
        res.on('close', cleanup);
        res.on('error', cleanup);
        try {
          res.write('event: stopped\ndata: {"stopped":true}\n\n');
        } catch {
          cleanup();
          return;
        }
        client.keepAlive = setInterval(() => {
          if (res.writableEnded || res.destroyed) return cleanup();
          try { res.write(': keepalive\n\n'); } catch { cleanup(); }
        }, 20000);
        if (typeof client.keepAlive.unref === 'function') client.keepAlive.unref();
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/start') {
        // Ignore request body completely — never accept flags/paths from HTTP input
        req.resume();
        if (starting) {
          sendJson(res, 200, { success: true, starting: true });
          return;
        }
        starting = true;
        clearTimers();
        sendJson(res, 200, { success: true, starting: true });
        setTimeout(async () => {
          await close({ shouldExit: false });
          try {
            spawnRespawn({
              port: boundPort,
              easyMcpHome,
              projectRoot: options.projectRoot,
              readOnly: !!options.readOnly,
              noTunnel: !!options.noTunnel,
              tokenOverride: options.tokenOverride || null
            });
          } catch {}
          if (exitProcess) process.exit(0);
        }, 80).unref();
        return;
      }

      sendJson(res, 404, { error: 'Standby mode only handles server start/status' });
      return;
    }

    sendJson(res, 503, { error: 'Easy MCP server is stopped' });
  });

  function close({ shouldExit = false } = {}) {
    if (closing) return Promise.resolve();
    closing = true;
    clearTimers();
    for (const c of [...sseClients]) {
      sseClients.delete(c);
      if (c.keepAlive) { clearInterval(c.keepAlive); c.keepAlive = null; }
      try { if (c.res && !c.res.writableEnded && !c.res.destroyed) c.res.end(); } catch {}
    }
    clearStandbyPidFile();
    return new Promise((resolve) => {
      const forceTimer = setTimeout(() => {
        if (shouldExit) process.exit(0);
        resolve();
      }, 1000);
      forceTimer.unref();
      try {
        server.close(() => {
          clearTimeout(forceTimer);
          if (shouldExit) process.exit(0);
          resolve();
        });
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      } catch {
        clearTimeout(forceTimer);
        if (shouldExit) process.exit(0);
        resolve();
      }
    });
  }

  function start({ retryMs = 0 } = {}) {
    const deadline = Date.now() + Math.max(0, Number(retryMs) || 0);
    return new Promise((resolve, reject) => {
      const attempt = () => {
        const onError = (err) => {
          if (err && err.code === 'EADDRINUSE' && Date.now() < deadline) {
            setTimeout(attempt, 100);
            return;
          }
          reject(err);
        };
        server.once('error', onError);
        server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
          server.removeListener('error', onError);
          boundPort = server.address()?.port || port;
          writeStandbyPidFile();
          if (initialConnectTimeoutMs > 0) {
            initialConnectTimer = setTimeout(() => {
              initialConnectTimer = null;
              if (!hadClient && !closing && !starting) {
                close({ shouldExit: exitProcess });
              }
            }, initialConnectTimeoutMs);
            if (typeof initialConnectTimer.unref === 'function') initialConnectTimer.unref();
          }
          resolve({ port: boundPort, baseUrl: `http://127.0.0.1:${boundPort}` });
        });
      };
      attempt();
    });
  }

  return {
    server,
    start,
    close,
    getPort: () => boundPort,
    getAdminSecret: () => adminSecret
  };
}

function spawnStandbyProcess(config) {
  const child = spawn(process.execPath, [__filename], {
    detached: true,
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    env: process.env
  });
  try {
    child.stdin.end(JSON.stringify(config || {}));
  } catch {}
  child.unref();
  return child;
}

function readStdinJson(timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('Timed out waiting for standby config on stdin'));
    }, timeoutMs);
    timer.unref();
    process.stdin.on('data', d => chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
    process.stdin.on('end', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (err) {
        reject(err);
      }
    });
    process.stdin.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

if (require.main === module) {
  readStdinJson()
    .then(async (cfg) => {
      const standby = createStandbyServer({
        ...cfg,
        writePidFile: true,
        exitProcess: true
      });
      const onSig = () => standby.close({ shouldExit: true });
      process.on('SIGINT', onSig);
      process.on('SIGTERM', onSig);
      await standby.start({ retryMs: 4000 });
    })
    .catch(() => {
      process.exit(1);
    });
}

module.exports = {
  buildSafeRespawnSpec,
  renderStandbyHtml,
  createStandbyServer,
  spawnStandbyProcess
};
