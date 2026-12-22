#!/usr/bin/env node
/*
 * Easy MCP — server composition root
 *
 * Wires config/keystore, presets, workspaces, profiles, tunnels, OAuth 2.1,
 * local dashboard/admin routes, and MCP Streamable HTTP / SSE transports.
 * Binds 127.0.0.1 only; remote access goes through the configured tunnel.
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const os = require('os');
const crypto = require('crypto');

const {
  HttpError,
  safeEqual,
  realpathOrAncestor,
  isLoopbackHost,
  isLocalAdminRequest,
  hostAllowed
} = require('./security');
const { createTunnelManager } = require('./tunnel');
const { createOAuthManager, isOAuthPublicPath } = require('./oauth');
const { createProfileManager } = require('./profiles');
const { createWorkspaceManager } = require('./workspaces');
const { createPresetStore } = require('./presets');
const { createAdminRouter, isAdminRoutePath } = require('./routes/admin');
const { createMcpRouter, parseTransportRoute, extractOAuthWorkspaceId } = require('./routes/mcp');

let VERSION = '0.0.0';
try {
  VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version || VERSION;
} catch {}

const MAX_SERVER_LOGS = 300;
const VALUE_FLAGS = new Set(['--port', '--token']);
const VALID_TOKEN_RE = /^[A-Za-z0-9._~-]{12,256}$/;
const MAX_SAVED_KEYS = 50;

function sendJson(res, code, obj) {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) {
    try { res.end(); } catch {}
    return;
  }
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req, maxBytes = 10_000_000, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    let timer = null;
    const armTimer = () => {
      if (timer) clearTimeout(timer);
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          finish(new HttpError(408, 'Request body read timed out'));
          try { req.destroy(); } catch {}
        }, timeoutMs);
      }
    };
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    armTimer();
    req.on('data', d => {
      if (settled) return;
      armTimer();
      const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
      total += buf.length;
      if (total > maxBytes) {
        req.pause();
        finish(new HttpError(413, 'Request body too large'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')));
    req.on('error', err => finish(err));
    req.on('aborted', () => finish(new HttpError(400, 'Request aborted')));
  });
}

async function readJsonBody(req, maxBytes = 10_000_000) {
  const raw = await readBody(req, maxBytes);
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

function createServer(options = {}) {
  const args = Array.isArray(options.argv) ? options.argv : [];
  const baseEnv = options.env || {};
  const env = {
    ...baseEnv,
    ...(options.tunnelMode !== undefined ? { EASY_MCP_TUNNEL: options.tunnelMode } : {}),
    ...(options.noTunnel ? { EASY_MCP_TUNNEL: 'none' } : {}),
    ...(options.cloudflareUrl !== undefined ? { EASY_MCP_CLOUDFLARE_URL: options.cloudflareUrl } : {}),
    ...(options.funnelUrl !== undefined ? { EASY_MCP_FUNNEL_URL: options.funnelUrl } : {}),
    ...(options.publicUrl !== undefined ? { EASY_MCP_PUBLIC_URL: options.publicUrl } : {})
  };
  const interceptConsole = !!options.interceptConsole;
  const registerSignalHandlers = !!options.registerSignalHandlers;
  const shouldWritePidFile = !!options.writePidFile;
  const scrubBootstrapEnv = !!options.scrubBootstrapEnv;

  let logSeq = 0;
  const serverLogs = [];
  const transportErrors = [];
  const REDACT_SECRETS = [];
  let shuttingDown = false;
  let adminRouter = null;

  function scheduleDashboardPush(reason = 'state') {
    if (adminRouter) adminRouter.scheduleDashboardPush(reason);
  }

  function redactLogSecrets(text) {
    let out = String(text ?? '');
    for (const secret of REDACT_SECRETS) {
      if (secret && out.includes(secret)) out = out.split(secret).join('<redacted>');
    }
    return out;
  }

  function pushServerLog(level, source, text, extra = {}) {
    const clean = redactLogSecrets(text).replace(/\r\n/g, '\n').trimEnd();
    if (!clean) return;
    serverLogs.push({
      id: ++logSeq,
      ts: new Date().toISOString(),
      level: level || 'info',
      source: source || 'server',
      text: clean.slice(0, 2000),
      ...(extra.callId ? { callId: extra.callId } : {}),
      ...(extra.workspaceId ? { workspaceId: extra.workspaceId } : {})
    });
    if (serverLogs.length > MAX_SERVER_LOGS) serverLogs.splice(0, serverLogs.length - MAX_SERVER_LOGS);
    scheduleDashboardPush('logs');
  }

  function recordTransportError(req, status, message, extra = {}) {
    let cleanPath = '';
    try {
      const rawUrl = String(req?.url || '');
      cleanPath = rawUrl.split('?')[0].replace(/^((?:\/w\/[^/]+)?\/mcp)\/[^/]+$/, '$1/<token>');
    } catch {}
    transportErrors.unshift({
      ts: new Date().toISOString(),
      method: String(req?.method || ''),
      path: cleanPath || '/',
      status: Number(status) || 0,
      message: String(message || 'Transport error').slice(0, 400),
      bytes: Number(extra.bytes ?? req?.headers?.['content-length'] ?? 0) || 0,
      host: String(req?.headers?.host || '').slice(0, 120),
      ua: String(req?.headers?.['user-agent'] || '').slice(0, 120)
    });
    if (transportErrors.length > 60) transportErrors.length = 60;
    pushServerLog('error', 'http', `${String(req?.method || 'REQ')} ${cleanPath || '/'} -> HTTP ${Number(status) || 0}: ${String(message || 'Transport error').slice(0, 240)}`);
  }

  const origConsoleLog = console.log.bind(console);
  const origConsoleWarn = console.warn.bind(console);
  const origConsoleError = console.error.bind(console);
  function formatConsoleArgs(parts) {
    return parts.map(p => (typeof p === 'string' ? p : (() => { try { return JSON.stringify(p); } catch { return String(p); } })())).join(' ');
  }
  if (interceptConsole) {
    console.log = (...parts) => { origConsoleLog(...parts); pushServerLog('info', 'server', formatConsoleArgs(parts)); };
    console.warn = (...parts) => { origConsoleWarn(...parts); pushServerLog('warn', 'server', formatConsoleArgs(parts)); };
    console.error = (...parts) => { origConsoleError(...parts); pushServerLog('error', 'server', formatConsoleArgs(parts)); };
  }

  // CLI flags & port
  function argValue(name, fallback) {
    const i = args.indexOf(name);
    if (i >= 0 && i + 1 < args.length && !args[i + 1].startsWith('--')) return args[i + 1];
    return fallback;
  }
  function findPositionalArg(argv) {
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      if (VALUE_FLAGS.has(a)) {
        if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) i++;
        continue;
      }
      if (a.startsWith('--')) continue;
      return a;
    }
    return '';
  }

  const rawPort = options.port !== undefined ? String(options.port) : (env.EASY_MCP_PORT || argValue('--port', '9494'));
  const PORT = Number(rawPort);
  let boundPort = PORT;
  if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) {
    const err = new Error(`Invalid port: ${rawPort}`);
    err.code = 'INVALID_PORT';
    if (registerSignalHandlers) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }

  const easyMcpHome = options.easyMcpHome || env.EASY_MCP_HOME || path.join(os.homedir(), '.easy-mcp');
  const pidFile = path.join(easyMcpHome, 'server.pid');
  const keysFile = path.join(easyMcpHome, 'keys.json');
  const tokenFile = path.join(easyMcpHome, 'token');
  const recentFile = path.join(easyMcpHome, 'recent-projects.json');

  function writePrivateFile(filePath, content) {
    fs.mkdirSync(easyMcpHome, { recursive: true, mode: 0o700 });
    const tmp = filePath + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.renameSync(tmp, filePath);
    if (process.platform !== 'win32') fs.chmodSync(filePath, 0o600);
  }
  function registerRedactSecret(secret) {
    if (typeof secret === 'string' && secret.length >= 8 && !REDACT_SECRETS.includes(secret)) {
      REDACT_SECRETS.push(secret);
    }
  }

  // Master token keystore
  const TOKEN_EXPLICIT_OVERRIDE = options.tokenExplicit !== undefined
    ? !!options.tokenExplicit
    : (options.token !== undefined ? true : (env.EASY_MCP_TOKEN_EXPLICIT === '1' || !!argValue('--token', '')));
  let TOKEN = options.token !== undefined ? String(options.token) : (env.EASY_MCP_TOKEN || argValue('--token', ''));
  let keyStore = { activeKeyId: null, keys: [] };
  let tokenSource = 'saved'; // 'saved' | 'cli'
  let activeKeyId = null;

  function getPersistentActiveKey() {
    return keyStore.keys.find(k => k.id === keyStore.activeKeyId) || keyStore.keys[0] || null;
  }
  function saveKeyStore() {
    try {
      writePrivateFile(keysFile, JSON.stringify(keyStore, null, 2) + '\n');
      const active = getPersistentActiveKey();
      if (active && active.token) writePrivateFile(tokenFile, active.token + '\n');
    } catch {}
  }
  function applyRuntimeToken(nextToken, source, keyId) {
    TOKEN = nextToken;
    tokenSource = source;
    activeKeyId = keyId || null;
    registerRedactSecret(nextToken);
  }
  function loadKeyStore(fallbackToken) {
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(keysFile, 'utf8')); } catch {}
    const cleaned = [];
    const seenTokens = new Set();
    if (raw && Array.isArray(raw.keys)) {
      for (const item of raw.keys) {
        if (!item || typeof item !== 'object') continue;
        const tok = String(item.token || '').trim();
        if (!VALID_TOKEN_RE.test(tok) || seenTokens.has(tok)) continue;
        seenTokens.add(tok);
        const id = (typeof item.id === 'string' && item.id.trim()) ? item.id.trim() : ('key_' + crypto.randomBytes(6).toString('hex'));
        const name = String(item.name || 'Saved Key').trim().slice(0, 60) || 'Saved Key';
        const createdAt = (typeof item.createdAt === 'string' && item.createdAt) ? item.createdAt : new Date().toISOString();
        cleaned.push({ id, name, token: tok, createdAt });
        if (cleaned.length >= MAX_SAVED_KEYS) break;
      }
    }
    if (!cleaned.length) {
      let initial = VALID_TOKEN_RE.test(String(fallbackToken || '').trim()) ? String(fallbackToken).trim() : '';
      if (!initial) {
        try {
          const fromDisk = fs.readFileSync(tokenFile, 'utf8').trim();
          if (VALID_TOKEN_RE.test(fromDisk)) initial = fromDisk;
        } catch {}
      }
      if (!initial) initial = crypto.randomBytes(24).toString('hex');
      cleaned.push({ id: 'key_default', name: 'Default Token', token: initial, createdAt: new Date().toISOString() });
      keyStore = { activeKeyId: 'key_default', keys: cleaned };
      saveKeyStore();
    } else {
      const requestedActive = raw && typeof raw.activeKeyId === 'string' && cleaned.some(k => k.id === raw.activeKeyId)
        ? raw.activeKeyId
        : cleaned[0].id;
      keyStore = { activeKeyId: requestedActive, keys: cleaned };
    }
    for (const k of keyStore.keys) registerRedactSecret(k.token);
  }

  loadKeyStore(!TOKEN_EXPLICIT_OVERRIDE ? TOKEN : '');
  if (TOKEN_EXPLICIT_OVERRIDE && TOKEN) {
    applyRuntimeToken(TOKEN, 'cli', null);
  } else {
    const k = getPersistentActiveKey();
    if (k) applyRuntimeToken(k.token, 'saved', k.id);
  }

  if (scrubBootstrapEnv) {
    delete process.env.EASY_MCP_TOKEN;
    delete process.env.EASY_MCP_TOKEN_EXPLICIT;
  }

  const ADMIN_SECRET = crypto.randomBytes(32).toString('hex');
  registerRedactSecret(ADMIN_SECRET);

  // Initial startup seed values (runtime state lives on workspaceManager)
  const HAS_READ_ONLY_OVERRIDE = options.readOnly !== undefined || args.includes('--read-only') || env.EASY_MCP_READ_ONLY !== undefined;
  const HAS_PROTECT_SECRETS_OVERRIDE = options.allowSecrets !== undefined || args.includes('--allow-secrets') || env.EASY_MCP_PROTECT_SECRETS !== undefined;
  const INITIAL_DISABLE_SHELL = options.enableShell !== undefined
    ? !options.enableShell
    : (!args.includes('--enable-shell') && env.EASY_MCP_ENABLE_SHELL !== '1');
  const INITIAL_READ_ONLY = options.readOnly !== undefined
    ? !!options.readOnly
    : (args.includes('--read-only') || env.EASY_MCP_READ_ONLY === '1');
  const INITIAL_SKIP_JAIL = options.skipJail !== undefined
    ? !!options.skipJail
    : (args.includes('--dangerously-skip-jail') || env.EASY_MCP_SKIP_JAIL === '1');
  const INITIAL_PROTECT_SECRETS = options.allowSecrets !== undefined
    ? !options.allowSecrets
    : (!args.includes('--allow-secrets') && env.EASY_MCP_PROTECT_SECRETS !== '0');
  const HAS_EXPLICIT_PROJECT_ROOT = Boolean(
    options.projectRoot !== undefined
    || env.EASY_MCP_PROJECT_EXPLICIT === '1'
    || (Boolean(env.EASY_MCP_PROJECT) && env.EASY_MCP_PROJECT_EXPLICIT !== '0')
    || findPositionalArg(args)
  );
  const INITIAL_PROJECT_ROOT = options.projectRoot !== undefined
    ? (options.projectRoot ? path.resolve(options.projectRoot) : '')
    : path.resolve(env.EASY_MCP_PROJECT || findPositionalArg(args) || process.cwd());

  let callSeq = 0;
  let oauth = null;
  let workspaceManager = null;

  const presets = createPresetStore({
    easyMcpHome,
    getDefaultProjectRoot: () => (workspaceManager ? workspaceManager.getDefaultWorkspace().projectRoot : INITIAL_PROJECT_ROOT),
    getWorkspaceManager: () => workspaceManager,
    pushServerLog,
    scheduleDashboardPush
  });

  const INITIAL_INCLUDE_TOKEN_IN_LINK = presets.loadConfig().includeTokenInLink === true;
  const rawDisabled = presets.loadConfig().disabledTools;
  const disabledTools = new Set(Array.isArray(rawDisabled) ? rawDisabled.filter(x => typeof x === 'string' && x.length > 0) : []);
  function saveDisabledTools() {
    presets.saveConfig({ disabledTools: [...disabledTools].sort() });
  }

  let legacyRecentFolders = [];
  try {
    const list = JSON.parse(fs.readFileSync(recentFile, 'utf8'));
    if (Array.isArray(list)) legacyRecentFolders = list.filter(x => typeof x === 'string');
  } catch {}

  const cliNoTunnel = !!options.noTunnel || args.includes('--no-tunnel');
  const cliTunnelMode = cliNoTunnel
    ? 'none'
    : (args.includes('--funnel') ? 'funnel' : (args.includes('--cloudflare') ? 'cloudflare' : ''));
  const hasTunnelModeOverride = options.tunnelMode !== undefined
    || cliNoTunnel
    || args.includes('--funnel')
    || args.includes('--cloudflare')
    || env.EASY_MCP_TUNNEL_EXPLICIT === '1'
    || (typeof env.EASY_MCP_TUNNEL === 'string' && env.EASY_MCP_TUNNEL !== '');
  const noTunnelBoot = cliNoTunnel || env.EASY_MCP_TUNNEL === 'none';

  const initialTunnelModeSeed = (() => {
    const raw = cliTunnelMode || env.EASY_MCP_TUNNEL || presets.loadConfig().tunnel || 'cloudflare';
    return ['cloudflare', 'funnel', 'none'].includes(raw) ? raw : 'cloudflare';
  })();

  function notifyWorkspacesOfProfileChange(profileId, { prevProfile = null, nextProfile = null, mode = 'updated' } = {}) {
    const targetId = String(profileId || '').trim().toLowerCase();
    for (const w of workspaceManager.listWorkspaces()) {
      const wProfId = String(w.profileId || 'default').trim().toLowerCase();
      if (mode === 'deleted') {
        if (wProfId === targetId) {
          w.profileId = 'default';
          w.stopActiveReplSessions('profile-deleted');
          w.broadcastToolsListChanged();
        }
      } else if (wProfId === targetId) {
        if (w.toolRegistry && w.toolRegistry.cliRunner) {
          w.toolRegistry.cliRunner.stopAffectedReplSessions(targetId, prevProfile, nextProfile, 'profile-updated');
        }
        w.broadcastToolsListChanged();
      }
    }
    if (mode === 'deleted') workspaceManager.save();
    scheduleDashboardPush('profiles');
  }

  const profileManager = createProfileManager({
    easyMcpHome,
    projectKeyOf: presets.presetProjectKey,
    onLog: (level, text) => pushServerLog(level || 'info', 'server', text)
  });

  workspaceManager = createWorkspaceManager({
    easyMcpHome,
    initialProjectRoot: INITIAL_PROJECT_ROOT,
    hasExplicitProjectRoot: HAS_EXPLICIT_PROJECT_ROOT,
    initialReadOnly: INITIAL_READ_ONLY,
    initialDisableShell: INITIAL_DISABLE_SHELL,
    initialSkipJail: INITIAL_SKIP_JAIL,
    initialProtectSecrets: INITIAL_PROTECT_SECRETS,
    hasReadOnlyOverride: HAS_READ_ONLY_OVERRIDE,
    hasProtectSecretsOverride: HAS_PROTECT_SECRETS_OVERRIDE,
    initialDisabledTools: disabledTools,
    initialTunnelMode: initialTunnelModeSeed,
    hasTunnelModeOverride,
    initialIncludeTokenInLink: INITIAL_INCLUDE_TOKEN_IN_LINK,
    legacyRecentProjects: legacyRecentFolders,
    profileManager,
    loadPresetsDetailedForRoot: presets.loadPresetsDetailed,
    registerRedactSecret,
    redactLogSecrets,
    pushServerLog,
    scheduleDashboardPush,
    nextCallId: () => ++callSeq
  });

  presets.migrateLegacyProjectPresetsOnce();

  function rotateMasterToken({ revokeOAuthAndSessions = true } = {}) {
    const fresh = crypto.randomBytes(24).toString('hex');
    const current = getPersistentActiveKey();
    if (current) {
      current.token = fresh;
      current.createdAt = new Date().toISOString();
      keyStore.activeKeyId = current.id;
      saveKeyStore();
      applyRuntimeToken(fresh, 'saved', current.id);
    } else {
      const entry = { id: 'key_' + crypto.randomBytes(6).toString('hex'), name: 'Default Token', token: fresh, createdAt: new Date().toISOString() };
      keyStore.keys.push(entry);
      keyStore.activeKeyId = entry.id;
      saveKeyStore();
      applyRuntimeToken(fresh, 'saved', entry.id);
    }
    let closedSessions = 0;
    let revokedClients = 0;
    let revokedTokens = 0;
    if (revokeOAuthAndSessions) {
      closedSessions = workspaceManager.getDefaultWorkspace().clearTrackedSessions();
      if (oauth) ({ revokedClients, revokedTokens } = oauth.revokeWorkspaceOAuthState('default'));
    }
    scheduleDashboardPush('security');
    console.log(`Security: master token rotated (closed ${closedSessions} session(s), revoked ${revokedClients} OAuth client(s) / ${revokedTokens} token(s))`);
    return { closedSessions, revokedClients, revokedTokens };
  }

  const tunnel = createTunnelManager({
    easyMcpHome,
    pidFile,
    port: PORT,
    loadConfig: presets.loadConfig,
    saveConfig: presets.saveConfig,
    getProjectRoot: () => workspaceManager.getDefaultWorkspace().projectRoot,
    realpathOrAncestor,
    getToken: () => TOKEN,
    getIncludeTokenInLink: () => !!workspaceManager.getDefaultWorkspace().includeTokenInLink,
    pushServerLog,
    origConsoleWarn,
    origConsoleError,
    onStateChanged: () => scheduleDashboardPush('tunnel'),
    tailscaleBinFn: typeof options.tailscaleBinFn === 'function' ? options.tailscaleBinFn : null,
    env
  });

  function getDesiredTunnelProviders() {
    const want = new Set();
    for (const w of workspaceManager.listWorkspaces()) {
      if (w.tunnelMode === 'cloudflare' || w.tunnelMode === 'funnel') want.add(w.tunnelMode);
    }
    return want;
  }

  async function syncActiveTunnels() {
    await tunnel.syncProviders(getDesiredTunnelProviders());
  }

  function getPublicUrlForRequest(req, wsId = 'default') {
    const matched = tunnel.matchRequestProvider(req);
    if (matched) {
      const matchedUrl = tunnel.getPublicUrl(matched);
      if (matchedUrl) return matchedUrl;
    }
    const ws = workspaceManager.getWorkspace(wsId);
    if (ws && (ws.tunnelMode === 'cloudflare' || ws.tunnelMode === 'funnel')) {
      const st = tunnel.getProviderState(ws.tunnelMode);
      if (st.active && st.url) return st.url;
    }
    return tunnel.getPublicUrl() || '';
  }

  oauth = createOAuthManager({
    easyMcpHome,
    version: VERSION,
    port: PORT,
    getPort: () => boundPort,
    getMasterToken: (wsId = 'default') => {
      const w = workspaceManager.getWorkspace(wsId);
      return (!w || w.isDefault) ? TOKEN : (w.instantToken || '');
    },
    hasWorkspace: (wsId) => workspaceManager.hasWorkspace(wsId),
    getWorkspaceInfo: (wsId) => {
      const w = workspaceManager.getWorkspace(wsId);
      return w ? { id: w.id, name: w.name, projectRoot: w.projectRoot } : null;
    },
    getPublicUrl: () => tunnel.getPublicUrl(),
    getPublicUrlForRequest,
    sendJson,
    readBody,
    pushServerLog,
    onStateChanged: () => scheduleDashboardPush('oauth'),
    onOAuthRevoked: ({ scope, workspaceId, clientId } = {}) => {
      if (scope === 'all') {
        for (const w of workspaceManager.listWorkspaces()) {
          w.revokeOAuthSessions(null);
        }
        return;
      }
      const w = workspaceManager.getWorkspace(workspaceId || 'default');
      if (w) w.revokeOAuthSessions(clientId || null);
    }
  });

  function softRestart(ws) {
    const target = ws || workspaceManager.getDefaultWorkspace();
    target.softRestart();
    if (target.isDefault) {
      transportErrors.length = 0;
      serverLogs.length = 0;
      logSeq = 0;
    }
    scheduleDashboardPush('restart');
  }

  let server = null;

  function scheduleFullRestart() {
    const defaultWs = workspaceManager.getDefaultWorkspace();
    const launcher = path.join(__dirname, '..', 'easy-mcp.js');
    const desiredTunnels = getDesiredTunnelProviders();
    const cmd = fs.existsSync(launcher)
      ? [
          process.execPath,
          launcher,
          ...(defaultWs.projectRoot ? [defaultWs.projectRoot] : []),
          '--port', String(boundPort || PORT),
          '--no-open',
          ...(defaultWs.readOnly ? ['--read-only'] : []),
          ...(!defaultWs.disableShell ? ['--enable-shell'] : []),
          ...(!defaultWs.protectSecrets ? ['--allow-secrets'] : []),
          ...(defaultWs.skipJail ? ['--dangerously-skip-jail'] : []),
          ...(desiredTunnels.size === 0 ? ['--no-tunnel'] : [])
        ]
      : [process.execPath, path.join(__dirname, 'index.js'), ...process.argv.slice(2)];
    const restartEnv = { ...process.env };
    delete restartEnv.EASY_MCP_TUNNEL;
    delete restartEnv.EASY_MCP_TUNNEL_EXPLICIT;
    if (TOKEN_EXPLICIT_OVERRIDE && TOKEN) {
      restartEnv.EASY_MCP_TOKEN = TOKEN;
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

  adminRouter = createAdminRouter({
    version: VERSION,
    port: PORT,
    getBoundPort: () => boundPort,
    adminSecret: ADMIN_SECRET,
    getMasterToken: () => TOKEN,
    getTokenMeta: () => {
      const activeKeyObj = activeKeyId ? keyStore.keys.find(k => k.id === activeKeyId) : null;
      return {
        tokenSource,
        activeKeyId,
        activeKeyName: activeKeyObj ? activeKeyObj.name : null,
        persistentKeyId: keyStore.activeKeyId
      };
    },
    getWorkspaceManager: () => workspaceManager,
    getProfileManager: () => profileManager,
    getOAuth: () => oauth,
    getTunnel: () => tunnel,
    presets,
    disabledTools,
    saveDisabledTools,
    serverLogs,
    transportErrors,
    isShuttingDown: () => shuttingDown,
    isNoTunnelBoot: () => noTunnelBoot,
    redactLogSecrets,
    pushServerLog,
    syncActiveTunnels,
    notifyWorkspacesOfProfileChange,
    rotateMasterToken,
    softRestart,
    scheduleFullRestart,
    sendJson,
    readJsonBody
  });

  const mcpRouter = createMcpRouter({
    version: VERSION,
    getWorkspaceManager: () => workspaceManager,
    getOAuth: () => oauth,
    getTunnel: () => tunnel,
    getMasterToken: () => TOKEN,
    loadPresetsDetailed: presets.loadPresetsDetailed,
    getPublicUrlForRequest,
    sendJson,
    readBody,
    readJsonBody,
    pushServerLog,
    recordTransportError
  });

  server = http.createServer(async (req, res) => {
    try {
      let url;
      try {
        url = new URL(req.url, 'http://127.0.0.1');
      } catch {
        throw new HttpError(400, 'Malformed request URL');
      }

      const transportRoute = parseTransportRoute(url.pathname);
      if (transportRoute && transportRoute.pathToken) {
        req._pathToken = transportRoute.pathToken;
      }
      const canonicalPath = transportRoute ? transportRoute.canonicalPath : url.pathname;
      const activeWs = transportRoute ? workspaceManager.getWorkspace(transportRoute.wsId) : null;

      const activePublicUrls = tunnel.getActivePublicUrls();
      const listenPort = server.address()?.port || PORT;

      // Browser-to-localhost hardening
      if (req.headers['access-control-request-private-network'] === 'true') { res.writeHead(403); return res.end(); }
      if (!hostAllowed(req, listenPort, activePublicUrls.list)) { res.writeHead(403); return res.end(); }
      if (isLoopbackHost(req.headers.host, listenPort) && req.method !== 'GET' && req.method !== 'HEAD' && req.headers['sec-fetch-site'] === 'cross-site') {
        res.writeHead(403);
        return res.end();
      }

      const corsPath = (transportRoute && (canonicalPath === '/mcp' || canonicalPath === '/sse' || canonicalPath === '/messages'))
        || url.pathname.startsWith('/.well-known/')
        || /^\/w\/[^/]+\/\.well-known\//.test(url.pathname)
        || url.pathname.startsWith('/oauth/')
        || /^\/w\/[^/]+\/oauth\//.test(url.pathname);
      if (corsPath) {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, DELETE, HEAD');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id, x-easy-mcp-token, mcp-protocol-version, mcp-method, mcp-name, *');
        res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, *');
        res.setHeader('Access-Control-Max-Age', '86400');
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        return res.end();
      }

      const isAdminRoute = isAdminRoutePath(url.pathname);
      if (isAdminRoute) {
        if (!isLocalAdminRequest(req, listenPort)) return sendJson(res, 404, { error: 'Not found' });
        if (url.pathname.startsWith('/api/') && !safeEqual(req.headers['x-easy-mcp-admin'] || '', ADMIN_SECRET)) {
          return sendJson(res, 401, { error: 'Unauthorized' });
        }
        if (await adminRouter.handleAdminRoute(req, res, url)) return;
        return sendJson(res, 404, { error: 'Not found' });
      }

      const isPublic = isOAuthPublicPath(url.pathname);
      if (!isPublic) {
        if (!mcpRouter.authenticateTransportRequest(req, res, url, transportRoute, activeWs, listenPort)) return;
      } else if (!isLocalAdminRequest(req, listenPort)) {
        const oauthWsId = extractOAuthWorkspaceId(url.pathname);
        const oauthWs = workspaceManager.getWorkspace(oauthWsId);
        if (oauthWs && !mcpRouter.isWorkspaceExposedOnRequest(oauthWs, req, listenPort)) {
          return sendJson(res, 403, { error: 'Workspace is not exposed on the active tunnel' });
        }
      }

      if (await oauth.handleOAuthRoute(req, res, url)) return;
      if (await mcpRouter.handleMcpRoute(req, res, url, transportRoute, activeWs, listenPort)) return;

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const code = err instanceof HttpError ? err.statusCode : 500;
      const rawUrl = String(req?.url || '');
      if (/^(?:\/w\/[^/]+)?\/(mcp|sse|messages|call)(\/|\?|$)/.test(rawUrl)) {
        recordTransportError(req, code, err.message);
      }
      if (res.headersSent) {
        try {
          if (!res.writableEnded && !res.destroyed) {
            if (req._streamedSse) {
              const errPayload = { jsonrpc: '2.0', id: null, error: { code: -32603, message: err?.message || 'Internal error' } };
              res.write(`event: message\ndata: ${JSON.stringify(errPayload)}\n\n`);
            }
            res.end();
          }
        } catch {}
        return;
      }
      if (code === 413) {
        res.setHeader('Connection', 'close');
        sendJson(res, code, { error: err.message });
        res.once('finish', () => { try { req.destroy(); } catch {} });
        return;
      }
      return sendJson(res, code, { error: err.message });
    }
  });

  const cleanupTimer = setInterval(() => {
    workspaceManager.pruneAllIdleSessions();
    oauth.pruneOAuthTokens();
    oauth.prunePendingOAuthRequests();
    oauth.pruneRateLimiters();
    mcpRouter.pruneRateLimiters();
  }, 60000);
  cleanupTimer.unref();

  let sigintHandler = null;
  let sigtermHandler = null;

  async function close({ exitProcess = false, signal = '' } = {}) {
    if (shuttingDown) return;
    shuttingDown = true;
    if (signal) origConsoleLog(`Easy MCP shutting down (${signal})…`);
    clearInterval(cleanupTimer);
    if (sigintHandler) { process.removeListener('SIGINT', sigintHandler); sigintHandler = null; }
    if (sigtermHandler) { process.removeListener('SIGTERM', sigtermHandler); sigtermHandler = null; }
    if (interceptConsole) {
      console.log = origConsoleLog;
      console.warn = origConsoleWarn;
      console.error = origConsoleError;
    }
    try { tunnel.stopTunnel(); } catch {}
    if (shouldWritePidFile) tunnel.clearPidFile();
    workspaceManager.stopAll();
    adminRouter.closeAllDashboardSse();
    oauth.saveOAuthSync();
    await new Promise((resolve) => {
      const forceTimer = setTimeout(() => {
        if (exitProcess) process.exit(0);
        resolve();
      }, 1000);
      forceTimer.unref();
      try {
        server.close(() => {
          clearTimeout(forceTimer);
          if (exitProcess) process.exit(0);
          resolve();
        });
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      } catch {
        clearTimeout(forceTimer);
        if (exitProcess) process.exit(0);
        resolve();
      }
    });
  }

  function shutdown(signal) {
    close({ exitProcess: true, signal });
  }

  if (registerSignalHandlers) {
    sigintHandler = () => shutdown('SIGINT');
    sigtermHandler = () => shutdown('SIGTERM');
    process.on('SIGINT', sigintHandler);
    process.on('SIGTERM', sigtermHandler);
  }

  server.requestTimeout = 0;
  server.keepAliveTimeout = 65000;

  function start() {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        if (registerSignalHandlers && err.code === 'EADDRINUSE') {
          console.error(`Port ${PORT} is already in use — Easy MCP may already be running. Stop the old instance or use --port <n>.`);
          process.exit(1);
        }
        reject(err);
      };
      server.once('error', onError);
      server.listen(PORT, '127.0.0.1', () => {
        server.removeListener('error', onError);
        const actualPort = server.address()?.port || PORT;
        boundPort = actualPort;
        if (shouldWritePidFile) tunnel.writePidFile();
        const baseUrl = `http://127.0.0.1:${actualPort}`;
        if (interceptConsole || registerSignalHandlers) {
          console.log(`Easy MCP server on ${baseUrl} — project: ${workspaceManager.getDefaultWorkspace().projectRoot || '(no active folder)'}`);
        }
        if (noTunnelBoot) {
          pushServerLog('info', 'tunnel', 'Tunnel disabled at startup (--no-tunnel / local only)');
        } else {
          syncActiveTunnels().catch(err => {
            origConsoleError(`Tunnel startup failed: ${err.message}`);
          });
        }
        if ((interceptConsole || registerSignalHandlers) && workspaceManager.getDefaultWorkspace().skipJail) {
          console.log('WARNING: --dangerously-skip-jail is ON. The AI can access the whole machine.');
        }
        resolve({ port: actualPort, baseUrl });
      });
    });
  }

  return {
    server,
    start,
    close,
    getPort: () => boundPort,
    getBaseUrl: () => `http://127.0.0.1:${boundPort}`,
    getAdminSecret: () => ADMIN_SECRET,
    getMasterToken: () => TOKEN,
    workspaceManager,
    profileManager,
    oauth,
    tunnel
  };
}

function startFromCli() {
  const instance = createServer({
    argv: process.argv.slice(2),
    env: process.env,
    interceptConsole: true,
    registerSignalHandlers: true,
    writePidFile: true,
    scrubBootstrapEnv: true
  });
  instance.start().catch((err) => {
    console.error(err && err.message ? err.message : String(err));
    process.exit(1);
  });
  return instance;
}

if (require.main === module) {
  startFromCli();
}

module.exports = {
  createServer,
  startFromCli
};
