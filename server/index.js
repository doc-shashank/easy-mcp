#!/usr/bin/env node
/*
 * Easy MCP — server composition root
 *
 * A small, dependency-free MCP server that exposes one local project folder
 * to web AI clients, plus a local-only web dashboard for the human running it.
 *
 * Routes:
 *   MCP / Tool routes (token or OAuth Bearer gated, bearer-failure rate-limited):
 *     POST/GET/DELETE /mcp      Streamable HTTP & SSE MCP transport (also /mcp/<token>)
 *     GET  /sse                 Legacy MCP SSE transport (endpoint event -> /messages)
 *     POST /messages            Legacy MCP SSE transport messages
 *     POST /call                { name, arguments } convenience tool call
 *   OAuth 2.1 routes (discovery + master-token / dashboard consent, scoped & rate-limited):
 *     GET  /.well-known/oauth-authorization-server, /.well-known/openid-configuration
 *     GET  /.well-known/oauth-protected-resource[/*]
 *     POST /oauth/register
 *     GET/POST /oauth/authorize (requires dashboard or master TOKEN approval)
 *     GET  /oauth/authorize/status, /oauth/authorize/complete
 *     POST /oauth/token
 *   Local dashboard routes (loopback only + per-process X-Easy-Mcp-Admin):
 *     GET  /, /dashboard        Dashboard HTML
 *     GET  /dashboard/style.css, /dashboard/app.js
 *     GET  /api/dashboard       Dashboard telemetry JSON
 *     GET  /api/call-details    Full call arguments & error details by id
 *     POST /api/set-project     Switch active project folder
 *     POST /api/pick-folder     Native OS folder picker
 *     POST /api/set-tunnel      Switch tunnel mode (cloudflare / funnel / none)
 *     POST /api/settings        Toggle readOnly / disableShell / skipJail / protectSecrets / disabledTools
 *     POST /api/tools           Toggle individual tools or tool categories
 *     POST /api/revert-call     Revert a recent file mutation using its in-memory snapshot
 *     POST /api/stop-job        Stop a background job
 *     POST /api/clear-sessions  Clear tracked sessions & session event log
 *     POST /api/clear-transport-errors Clear recorded HTTP/transport errors
 *     POST /api/clear-console   Clear live server/tool shell console history
 *     POST /api/revoke-oauth    Revoke all OAuth clients & tokens
 *     POST /api/revoke-oauth-client Revoke a single OAuth client & its tokens
 *     POST /api/oauth/decide    Approve/deny pending OAuth login in dashboard
 *     POST /api/keys/add|select|delete|rotate Manage saved master tokens
 *     POST /api/restart         Soft or hard server restart
 *
 * Auth: Authorization: Bearer <token>, x-easy-mcp-token header, ?token=, or /mcp/<token>.
 * Binds 127.0.0.1 only; remote access goes through the tunnel.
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
  ScopeError,
  NO_ACTIVE_FOLDER_ERROR,
  safeEqual,
  realpathOrAncestor,
  getClientRateKey,
  createRateLimiter,
  isLoopbackHost,
  isLocalAdminRequest,
  hostAllowed,
  parsePresetCommand,
  validatePresetEntry,
  normalizePresetSpec
} = require('./security');
const { createTunnelManager } = require('./tunnel');
const { pickFolderNative, pickFileNative } = require('./folder-picker');
const { createOAuthManager, scopeAllowsRead, isOAuthPublicPath } = require('./oauth');
const { createProfileManager } = require('./profiles');
const { createWorkspaceManager } = require('./workspaces');
const {
  READ_ONLY_TOOLS,
  TOOL_CATEGORIES,
  FRIENDLY_TOOL_NAMES,
  stripAnsi
} = require('./tools');

let VERSION = '0.0.0';
try {
  VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version || VERSION;
} catch {}

const GITHUB_REPO_URL = 'https://github.com/doc-shashank/easy-mcp';
const RELEASE_NOTES_PATH = path.join(__dirname, '..', 'RELEASE_NOTES.md');
const dashboardDir = path.join(__dirname, '..', 'dashboard');
const DASHBOARD_HTML = fs.readFileSync(path.join(dashboardDir, 'index.html'), 'utf8');
const DASHBOARD_CSS = fs.readFileSync(path.join(dashboardDir, 'style.css'), 'utf8');
const DASHBOARD_JS = fs.readFileSync(path.join(dashboardDir, 'app.js'), 'utf8');

const MAX_SERVER_LOGS = 300;
const MAX_DASHBOARD_SSE = 8;
const VALUE_FLAGS = new Set(['--port', '--token']);
const VALID_TOKEN_RE = /^[A-Za-z0-9._~-]{12,256}$/;
const MAX_SAVED_KEYS = 50;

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
  const REDACT_SECRETS = [];
  let shuttingDown = false;

  // ---------------------------------------------------------------------------
  // Dashboard SSE push broadcaster (coalesced "dirty" notifications)
  // ---------------------------------------------------------------------------
  const dashboardSseClients = new Set(); // Set<{ res, keepAlive }>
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
  if (shuttingDown || dashboardSseClients.size === 0 || isBroadcastingDashboard) return;
  if (reason) pendingDashboardPushReasons.add(String(reason));
  if (dashboardPushTimer) return;
  dashboardPushTimer = setTimeout(flushDashboardPush, 100);
  if (typeof dashboardPushTimer.unref === 'function') dashboardPushTimer.unref();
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

// ---------------------------------------------------------------------------
// Config, CLI flags, keystore & runtime settings
// ---------------------------------------------------------------------------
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
const configFile = path.join(easyMcpHome, 'config.json');
const pidFile = path.join(easyMcpHome, 'server.pid');
const keysFile = path.join(easyMcpHome, 'keys.json');
const tokenFile = path.join(easyMcpHome, 'token');
const recentFile = path.join(easyMcpHome, 'recent-projects.json');

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch { return {}; }
}
function saveConfig(patch) {
  const tmp = `${configFile}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.mkdirSync(easyMcpHome, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, JSON.stringify({ ...loadConfig(), ...patch }, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, configFile);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw new HttpError(500, `Failed to save config: ${err?.message || 'write error'}`);
  }
}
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

const TOKEN_EXPLICIT_OVERRIDE = options.tokenExplicit !== undefined
  ? !!options.tokenExplicit
  : (options.token !== undefined ? true : (env.EASY_MCP_TOKEN_EXPLICIT === '1' || !!argValue('--token', '')));
let TOKEN = options.token !== undefined ? String(options.token) : (env.EASY_MCP_TOKEN || argValue('--token', ''));
let keyStore = { activeKeyId: null, keys: [] };
let tokenSource = 'saved'; // 'saved' | 'ephemeral' | 'cli'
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
function restorePersistentToken() {
  const k = getPersistentActiveKey();
  if (k) applyRuntimeToken(k.token, 'saved', k.id);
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
  restorePersistentToken();
}

if (scrubBootstrapEnv) {
  // Scrub internal bootstrap secrets from server process.env so child shells never inherit them
  delete process.env.EASY_MCP_TOKEN;
  delete process.env.EASY_MCP_TOKEN_EXPLICIT;
  delete process.env.EASY_MCP_LAUNCH_CMD;
}

// Per-process secret for the local dashboard control plane (/api/*).
const ADMIN_SECRET = crypto.randomBytes(32).toString('hex');
registerRedactSecret(ADMIN_SECRET);

let INCLUDE_TOKEN_IN_LINK = loadConfig().includeTokenInLink === true;
let CLOUDFLARE_ROTATE_TOKEN = loadConfig().cloudflareRotateToken === true;

const HAS_READ_ONLY_OVERRIDE = options.readOnly !== undefined || args.includes('--read-only') || env.EASY_MCP_READ_ONLY !== undefined;
const HAS_PROTECT_SECRETS_OVERRIDE = options.allowSecrets !== undefined || args.includes('--allow-secrets') || env.EASY_MCP_PROTECT_SECRETS !== undefined;
let DISABLE_SHELL = options.enableShell !== undefined
  ? !options.enableShell
  : (!args.includes('--enable-shell') && env.EASY_MCP_ENABLE_SHELL !== '1');
let READ_ONLY = options.readOnly !== undefined
  ? !!options.readOnly
  : (args.includes('--read-only') || env.EASY_MCP_READ_ONLY === '1');
let SKIP_JAIL = options.skipJail !== undefined
  ? !!options.skipJail
  : (args.includes('--dangerously-skip-jail') || env.EASY_MCP_SKIP_JAIL === '1');
let PROTECT_SECRETS = options.allowSecrets !== undefined
  ? !options.allowSecrets
  : (!args.includes('--allow-secrets') && env.EASY_MCP_PROTECT_SECRETS !== '0');
const HAS_EXPLICIT_PROJECT_ROOT = Boolean(options.projectRoot !== undefined || env.EASY_MCP_PROJECT || findPositionalArg(args));
let projectRoot = options.projectRoot !== undefined
  ? (options.projectRoot ? path.resolve(options.projectRoot) : '')
  : path.resolve(env.EASY_MCP_PROJECT || findPositionalArg(args) || process.cwd());

const MAX_GLOBAL_PRESETS = 100;
const MAX_PROJECT_PRESETS = 100;
const MAX_WORKSPACE_PRESETS = 100;
const MAX_PRESET_PROJECTS = 200;

function defaultProjectRootPath() {
  return workspaceManager ? workspaceManager.getDefaultWorkspace().projectRoot : projectRoot;
}

function presetProjectKey(dir) {
  const root = dir || defaultProjectRootPath();
  const canon = realpathOrAncestor(path.resolve(String(root)));
  return process.platform === 'win32' ? canon.toLowerCase() : canon;
}

function serializePresetForDisk(clean) {
  const hasMeta = !!(clean.description || clean.cwd || clean.readOnly || clean.allowShellBinary);
  if (!hasMeta) return clean.argv;
  const out = { argv: clean.argv };
  if (clean.description) out.description = clean.description;
  if (clean.cwd) out.cwd = clean.cwd;
  if (clean.readOnly) out.readOnly = true;
  if (clean.allowShellBinary) out.allowShellBinary = true;
  return out;
}

function normalizePresetMap(raw, limit = 100) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (count >= limit) break;
    try {
      const clean = validatePresetEntry(k, v);
      out[clean.name] = normalizePresetSpec(clean);
      count++;
    } catch {}
  }
  return out;
}

function serializePresetMapForDisk(normMap) {
  const out = {};
  for (const [name, spec] of Object.entries(normMap || {})) {
    out[name] = serializePresetForDisk(spec);
  }
  return out;
}

function loadPresetsDetailed(dir, wsId = '') {
  const targetDir = (dir === undefined) ? defaultProjectRootPath() : dir;
  const cfg = loadConfig();
  const globalPresets = normalizePresetMap(cfg.presets, MAX_GLOBAL_PRESETS);
  const rawAllWs = (cfg.workspacePresets && typeof cfg.workspacePresets === 'object' && !Array.isArray(cfg.workspacePresets))
    ? cfg.workspacePresets
    : {};
  const resolvedWsId = typeof wsId === 'string' && wsId.trim() ? wsId.trim() : '';
  const workspacePresets = resolvedWsId ? normalizePresetMap(rawAllWs[resolvedWsId], MAX_WORKSPACE_PRESETS) : {};

  let projectKey = '';
  let projectPresets = {};
  if (targetDir && typeof targetDir === 'string' && targetDir.trim()) {
    projectKey = presetProjectKey(targetDir);
    const rawAllProj = (cfg.projectPresets && typeof cfg.projectPresets === 'object' && !Array.isArray(cfg.projectPresets))
      ? cfg.projectPresets
      : {};
    let rawProj = rawAllProj[projectKey];
    if (!rawProj && process.platform === 'win32') {
      for (const [k, v] of Object.entries(rawAllProj)) {
        if (k.toLowerCase() === projectKey) { rawProj = v; break; }
      }
    }
    projectPresets = normalizePresetMap(rawProj, MAX_PROJECT_PRESETS);
  }
  const effectivePresets = { ...globalPresets, ...projectPresets, ...workspacePresets };
  return { globalPresets, projectPresets, workspacePresets, effectivePresets, projectKey, workspaceId: resolvedWsId };
}

function loadPresets(dir, wsId = '') {
  return loadPresetsDetailed(dir, wsId).effectivePresets;
}

function broadcastPresetsChanged(scope, key, targetWs) {
  if (scope === 'global') {
    for (const w of workspaceManager.listWorkspaces()) w.broadcastToolsListChanged();
    return;
  }
  if (scope === 'workspace') {
    if (targetWs) targetWs.broadcastToolsListChanged();
    return;
  }
  let matched = false;
  for (const w of workspaceManager.listWorkspaces()) {
    if (w.projectRoot && presetProjectKey(w.projectRoot) === key) {
      w.broadcastToolsListChanged();
      matched = true;
    }
  }
  if (!matched && targetWs) targetWs.broadcastToolsListChanged();
}

function saveScopedPreset({ scope, name, originalName, argv, description, cwd, readOnly, allowShellBinary, ws }) {
  if (scope !== 'global' && scope !== 'project' && scope !== 'workspace') {
    throw new HttpError(400, 'scope must be "workspace", "project", or "global"');
  }
  const targetWs = ws || workspaceManager.getDefaultWorkspace();
  if (scope === 'project' && !targetWs.projectRoot) {
    throw new HttpError(400, 'Add an active folder to this workspace before saving project-scoped presets (or use Workspace/Global scope).');
  }
  let clean;
  try {
    clean = validatePresetEntry(name, {
      argv,
      description,
      cwd,
      readOnly: !!readOnly,
      allowShellBinary: !!allowShellBinary
    }, { strict: true });
  } catch (err) {
    throw new HttpError(400, err.message, err.code || '');
  }
  if (clean.cwd && targetWs.projectRoot) {
    try {
      targetWs.pathGuard.resolveInProject(clean.cwd);
    } catch (err) {
      throw new HttpError(400, `Invalid preset cwd "${clean.cwd}": ${err.message}`, err.code || 'INVALID_PRESET');
    }
  }
  const cfg = loadConfig();
  const orig = typeof originalName === 'string' ? originalName.trim() : '';
  const key = targetWs.projectRoot ? presetProjectKey(targetWs.projectRoot) : '';

  if (scope === 'global') {
    const next = normalizePresetMap(cfg.presets, MAX_GLOBAL_PRESETS);
    if (orig && orig !== clean.name) delete next[orig];
    if (!Object.prototype.hasOwnProperty.call(next, clean.name) && Object.keys(next).length >= MAX_GLOBAL_PRESETS) {
      throw new HttpError(400, `Maximum of ${MAX_GLOBAL_PRESETS} global presets reached`);
    }
    next[clean.name] = normalizePresetSpec(clean);
    saveConfig({ presets: serializePresetMapForDisk(next) });
  } else if (scope === 'workspace') {
    const rawAllWs = (cfg.workspacePresets && typeof cfg.workspacePresets === 'object' && !Array.isArray(cfg.workspacePresets))
      ? { ...cfg.workspacePresets }
      : {};
    const cur = normalizePresetMap(rawAllWs[targetWs.id], MAX_WORKSPACE_PRESETS);
    if (orig && orig !== clean.name) delete cur[orig];
    if (!Object.prototype.hasOwnProperty.call(cur, clean.name) && Object.keys(cur).length >= MAX_WORKSPACE_PRESETS) {
      throw new HttpError(400, `Maximum of ${MAX_WORKSPACE_PRESETS} presets per workspace reached`);
    }
    cur[clean.name] = normalizePresetSpec(clean);
    rawAllWs[targetWs.id] = serializePresetMapForDisk(cur);
    saveConfig({ workspacePresets: rawAllWs });
  } else {
    const rawAllProj = (cfg.projectPresets && typeof cfg.projectPresets === 'object' && !Array.isArray(cfg.projectPresets))
      ? { ...cfg.projectPresets }
      : {};
    let existingBucket = rawAllProj[key];
    if (process.platform === 'win32') {
      for (const k of Object.keys(rawAllProj)) {
        if (k !== key && k.toLowerCase() === key) {
          existingBucket = existingBucket || rawAllProj[k];
          delete rawAllProj[k];
        }
      }
    }
    const cur = normalizePresetMap(existingBucket, MAX_PROJECT_PRESETS);
    if (orig && orig !== clean.name) delete cur[orig];
    if (!Object.prototype.hasOwnProperty.call(cur, clean.name) && Object.keys(cur).length >= MAX_PROJECT_PRESETS) {
      throw new HttpError(400, `Maximum of ${MAX_PROJECT_PRESETS} presets per project reached`);
    }
    if (!Object.prototype.hasOwnProperty.call(rawAllProj, key) && Object.keys(rawAllProj).length >= MAX_PRESET_PROJECTS) {
      throw new HttpError(400, `Maximum of ${MAX_PRESET_PROJECTS} project preset workspaces reached`);
    }
    cur[clean.name] = normalizePresetSpec(clean);
    rawAllProj[key] = serializePresetMapForDisk(cur);
    saveConfig({ projectPresets: rawAllProj });
  }
  broadcastPresetsChanged(scope, key, targetWs);
  scheduleDashboardPush('presets');
  pushServerLog('info', 'server', `Preset saved (${scope}): ${clean.name} -> ${clean.argv.join(' ')}`, { workspaceId: targetWs.id });
  return { ...loadPresetsDetailed(targetWs.projectRoot, targetWs.id), saved: normalizePresetSpec(clean) };
}

function deleteScopedPreset({ scope, name, ws }) {
  if (scope !== 'global' && scope !== 'project' && scope !== 'workspace') {
    throw new HttpError(400, 'scope must be "workspace", "project", or "global"');
  }
  const targetWs = ws || workspaceManager.getDefaultWorkspace();
  if (scope === 'project' && !targetWs.projectRoot) {
    throw new HttpError(400, 'No active folder is set for this workspace.');
  }
  const targetName = String(name || '').trim();
  if (!targetName) throw new HttpError(400, 'Preset name is required');
  const cfg = loadConfig();
  const key = targetWs.projectRoot ? presetProjectKey(targetWs.projectRoot) : '';
  let removed = false;

  if (scope === 'global') {
    const next = normalizePresetMap(cfg.presets, MAX_GLOBAL_PRESETS);
    if (Object.prototype.hasOwnProperty.call(next, targetName)) {
      delete next[targetName];
      removed = true;
      saveConfig({ presets: serializePresetMapForDisk(next) });
    }
  } else if (scope === 'workspace') {
    const rawAllWs = (cfg.workspacePresets && typeof cfg.workspacePresets === 'object' && !Array.isArray(cfg.workspacePresets))
      ? { ...cfg.workspacePresets }
      : {};
    const cur = normalizePresetMap(rawAllWs[targetWs.id], MAX_WORKSPACE_PRESETS);
    if (Object.prototype.hasOwnProperty.call(cur, targetName)) {
      delete cur[targetName];
      removed = true;
      if (Object.keys(cur).length === 0) delete rawAllWs[targetWs.id];
      else rawAllWs[targetWs.id] = serializePresetMapForDisk(cur);
      saveConfig({ workspacePresets: rawAllWs });
    }
  } else {
    const rawAllProj = (cfg.projectPresets && typeof cfg.projectPresets === 'object' && !Array.isArray(cfg.projectPresets))
      ? { ...cfg.projectPresets }
      : {};
    let existingBucket = rawAllProj[key];
    if (process.platform === 'win32') {
      for (const k of Object.keys(rawAllProj)) {
        if (k !== key && k.toLowerCase() === key) {
          existingBucket = existingBucket || rawAllProj[k];
          delete rawAllProj[k];
        }
      }
    }
    const cur = normalizePresetMap(existingBucket, MAX_PROJECT_PRESETS);
    if (Object.prototype.hasOwnProperty.call(cur, targetName)) {
      delete cur[targetName];
      removed = true;
      if (Object.keys(cur).length === 0) delete rawAllProj[key];
      else rawAllProj[key] = serializePresetMapForDisk(cur);
      saveConfig({ projectPresets: rawAllProj });
    }
  }
  if (!removed) throw new HttpError(404, `Preset "${targetName}" not found in ${scope} scope`);
  broadcastPresetsChanged(scope, key, targetWs);
  scheduleDashboardPush('presets');
  pushServerLog('info', 'server', `Preset deleted (${scope}): ${targetName}`, { workspaceId: targetWs.id });
  return loadPresetsDetailed(targetWs.projectRoot, targetWs.id);
}

function deleteAllWorkspacePresets(wsId) {
  if (!wsId) return;
  const cfg = loadConfig();
  const rawAllWs = (cfg.workspacePresets && typeof cfg.workspacePresets === 'object' && !Array.isArray(cfg.workspacePresets))
    ? { ...cfg.workspacePresets }
    : {};
  if (!Object.prototype.hasOwnProperty.call(rawAllWs, wsId)) return;
  delete rawAllWs[wsId];
  saveConfig({ workspacePresets: rawAllWs });
}

function migrateLegacyProjectPresetsOnce() {
  const cfg = loadConfig();
  if (cfg.presetsMigratedToWorkspaces) return;
  const rawAllProj = (cfg.projectPresets && typeof cfg.projectPresets === 'object' && !Array.isArray(cfg.projectPresets))
    ? cfg.projectPresets
    : null;
  if (!rawAllProj || Object.keys(rawAllProj).length === 0) return;

  const rawAllWs = (cfg.workspacePresets && typeof cfg.workspacePresets === 'object' && !Array.isArray(cfg.workspacePresets))
    ? { ...cfg.workspacePresets }
    : {};
  const wsByRootKey = new Map();
  for (const w of workspaceManager.listWorkspaces()) {
    if (w.projectRoot) {
      const k = presetProjectKey(w.projectRoot);
      if (!wsByRootKey.has(k)) wsByRootKey.set(k, w.id);
    }
  }

  let migratedCount = 0;
  for (const [projKey, bucket] of Object.entries(rawAllProj)) {
    const normKey = process.platform === 'win32' ? projKey.toLowerCase() : projKey;
    const targetWsId = wsByRootKey.get(normKey) || 'default';
    const existing = normalizePresetMap(rawAllWs[targetWsId], MAX_WORKSPACE_PRESETS);
    const incoming = normalizePresetMap(bucket, MAX_PROJECT_PRESETS);
    for (const [pName, pSpec] of Object.entries(incoming)) {
      if (!Object.prototype.hasOwnProperty.call(existing, pName) && Object.keys(existing).length < MAX_WORKSPACE_PRESETS) {
        existing[pName] = pSpec;
        migratedCount++;
      }
    }
    if (Object.keys(existing).length > 0) {
      rawAllWs[targetWsId] = serializePresetMapForDisk(existing);
    }
  }
  try {
    saveConfig({ workspacePresets: rawAllWs, projectPresets: {}, presetsMigratedToWorkspaces: true });
    if (migratedCount > 0) {
      pushServerLog('info', 'server', `Migrated ${migratedCount} legacy folder preset(s) into workspace presets`);
    }
  } catch {}
}

function isLikelyReadOnlyScriptName(name) {
  return /^(?:lint|typecheck|check|verify|validate|fmt:check|format:check|audit)$/i.test(String(name || '').trim());
}

async function detectPresetSuggestionsForSingleDirAsync(rootDir, { cwd = '', prefix = '' } = {}) {
  if (!rootDir || typeof rootDir !== 'string' || !rootDir.trim()) return [];
  const suggestions = [];
  const seenNames = new Set();
  const addSuggestion = (name, argv, source, { readOnly = false } = {}) => {
    const baseName = String(name || '').trim().replace(/[^A-Za-z0-9._:-]+/g, '-').replace(/^-+|-+$/g, '');
    const cleanName = prefix ? `${prefix}:${baseName}` : baseName;
    if (!baseName || seenNames.has(cleanName)) return;
    try {
      const valid = validatePresetEntry(cleanName, { argv, cwd, readOnly });
      seenNames.add(valid.name);
      suggestions.push({
        name: valid.name,
        argv: valid.argv,
        source: prefix ? `${prefix}/${source}` : source,
        ...(valid.cwd ? { cwd: valid.cwd } : {}),
        ...(valid.readOnly ? { readOnly: true } : {})
      });
    } catch {}
  };

  try {
    const pkgRaw = await fs.promises.readFile(path.join(rootDir, 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgRaw);
    const scripts = pkg && pkg.scripts && typeof pkg.scripts === 'object' ? Object.keys(pkg.scripts) : [];
    let pm = 'npm';
    try { await fs.promises.access(path.join(rootDir, 'pnpm-lock.yaml')); pm = 'pnpm'; } catch {
      try { await fs.promises.access(path.join(rootDir, 'yarn.lock')); pm = 'yarn'; } catch {}
    }
    for (const s of scripts.slice(0, 12)) {
      const argv = (pm === 'npm' && (s === 'test' || s === 'start')) ? ['npm', s] : [pm, 'run', s];
      addSuggestion(s, argv, `package.json (${pm})`, { readOnly: isLikelyReadOnlyScriptName(s) });
    }
  } catch {}

  try {
    await fs.promises.access(path.join(rootDir, 'pyproject.toml'));
    addSuggestion('pytest', ['pytest'], 'pyproject.toml');
  } catch {
    try {
      await fs.promises.access(path.join(rootDir, 'pytest.ini'));
      addSuggestion('pytest', ['pytest'], 'pytest.ini');
    } catch {}
  }

  try {
    await fs.promises.access(path.join(rootDir, 'Cargo.toml'));
    addSuggestion('cargo-check', ['cargo', 'check'], 'Cargo.toml', { readOnly: true });
    addSuggestion('cargo-test', ['cargo', 'test'], 'Cargo.toml');
    addSuggestion('cargo-build', ['cargo', 'build'], 'Cargo.toml');
  } catch {}

  try {
    await fs.promises.access(path.join(rootDir, 'go.mod'));
    addSuggestion('go-test', ['go', 'test', './...'], 'go.mod');
  } catch {}

  try {
    const mk = (await fs.promises.readFile(path.join(rootDir, 'Makefile'), 'utf8')).slice(0, 16384);
    const targets = [...mk.matchAll(/^([A-Za-z0-9_.-]+)\s*:/gm)].map(m => m[1]).filter(t => !t.startsWith('.')).slice(0, 8);
    for (const t of targets) {
      addSuggestion(t, ['make', t], 'Makefile', { readOnly: isLikelyReadOnlyScriptName(t) });
    }
  } catch {}

  try {
    const entries = await fs.promises.readdir(rootDir, { withFileTypes: true });
    const names = entries.filter(e => e.isFile()).map(e => e.name);
    const dotnetFile = names.find(n => /\.(sln|csproj|fsproj)$/i.test(n));
    if (dotnetFile) {
      addSuggestion('dotnet-build', ['dotnet', 'build', '--nologo', '-v', 'minimal'], dotnetFile);
      addSuggestion('dotnet-test', ['dotnet', 'test', '--nologo'], dotnetFile);
      addSuggestion('dotnet-format', ['dotnet', 'format', '--verify-no-changes'], dotnetFile, { readOnly: true });
    }
    if (names.includes('pom.xml')) {
      addSuggestion('mvn-test', ['mvn', 'test'], 'pom.xml');
      addSuggestion('mvn-build', ['mvn', 'package', '-DskipTests'], 'pom.xml');
    }
    if (names.includes('build.gradle') || names.includes('build.gradle.kts')) {
      const src = names.includes('build.gradle.kts') ? 'build.gradle.kts' : 'build.gradle';
      addSuggestion('gradle-test', ['gradle', 'test'], src);
      addSuggestion('gradle-build', ['gradle', 'build'], src);
    }
    if (names.includes('CMakeLists.txt')) {
      addSuggestion('cmake-build', ['cmake', '--build', 'build'], 'CMakeLists.txt');
      addSuggestion('ctest', ['ctest', '--test-dir', 'build', '--output-on-failure'], 'CMakeLists.txt');
    }
  } catch {}

  return suggestions;
}

async function detectPresetSuggestionsAsync(rootDir = projectRoot, extraRoots = []) {
  const out = await detectPresetSuggestionsForSingleDirAsync(rootDir);
  const seen = new Set(out.map(s => s.name));
  if (Array.isArray(extraRoots)) {
    for (const r of extraRoots) {
      if (!r || !r.alias || !r.path || r.missing) continue;
      const sub = await detectPresetSuggestionsForSingleDirAsync(r.path, { cwd: '@' + r.alias, prefix: r.alias });
      for (const item of sub) {
        if (seen.has(item.name)) continue;
        seen.add(item.name);
        out.push(item);
      }
    }
  }
  return out;
}

function loadDisabledTools() {
  const raw = loadConfig().disabledTools;
  if (!Array.isArray(raw)) return new Set();
  return new Set(raw.filter(x => typeof x === 'string' && x.length > 0));
}
const disabledTools = loadDisabledTools();
function saveDisabledTools() {
  saveConfig({ disabledTools: [...disabledTools].sort() });
}

function loadRecents() {
  try {
    const list = JSON.parse(fs.readFileSync(recentFile, 'utf8'));
    return Array.isArray(list) ? list.filter(x => typeof x === 'string') : [];
  } catch { return []; }
}
function saveRecents() {
  try {
    fs.mkdirSync(path.dirname(recentFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(recentFile, JSON.stringify(recentProjects.slice(0, 12), null, 2), { mode: 0o600 });
  } catch {}
}
const legacyRecentFolders = loadRecents();
const recentProjects = [...new Set([projectRoot, ...legacyRecentFolders])].slice(0, 12);
const initialTunnelModeSeed = (() => {
  const raw = env.EASY_MCP_TUNNEL || loadConfig().tunnel || 'cloudflare';
  return ['cloudflare', 'funnel', 'none'].includes(raw) ? raw : 'cloudflare';
})();

let callSeq = 0;
let oauth = null;
let workspaceManager = null;

function onRecentProjectAdded(abs) {
  if (!abs) return;
  const i = recentProjects.indexOf(abs);
  if (i >= 0) recentProjects.splice(i, 1);
  recentProjects.unshift(abs);
  if (recentProjects.length > 12) recentProjects.length = 12;
  saveRecents();
}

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
    } else if (mode === 'reset') {
      if (wProfId === targetId) {
        w.stopActiveReplSessions('profile-reset');
        w.broadcastToolsListChanged();
      }
    } else if (wProfId === targetId) {
      if (w.toolRegistry && w.toolRegistry.cliRunner) {
        w.toolRegistry.cliRunner.stopAffectedReplSessions(targetId, prevProfile, nextProfile, 'profile-updated');
      }
      w.broadcastToolsListChanged();
    }
  }
  if (mode === 'deleted') {
    workspaceManager.save();
  }
  scheduleDashboardPush('profiles');
}

const profileManager = createProfileManager({
  easyMcpHome,
  projectKeyOf: presetProjectKey,
  onLog: (level, text) => pushServerLog(level || 'info', 'server', text)
});

workspaceManager = createWorkspaceManager({
  easyMcpHome,
  initialProjectRoot: projectRoot,
  hasExplicitProjectRoot: HAS_EXPLICIT_PROJECT_ROOT,
  initialReadOnly: READ_ONLY,
  initialDisableShell: DISABLE_SHELL,
  initialSkipJail: SKIP_JAIL,
  initialProtectSecrets: PROTECT_SECRETS,
  hasReadOnlyOverride: HAS_READ_ONLY_OVERRIDE,
  hasProtectSecretsOverride: HAS_PROTECT_SECRETS_OVERRIDE,
  initialDisabledTools: disabledTools,
  initialTunnelMode: initialTunnelModeSeed,
  initialIncludeTokenInLink: INCLUDE_TOKEN_IN_LINK,
  legacyRecentProjects: legacyRecentFolders,
  profileManager,
  loadPresetsDetailedForRoot: loadPresetsDetailed,
  onRecentProjectAdded,
  registerRedactSecret,
  redactLogSecrets,
  pushServerLog,
  scheduleDashboardPush,
  nextCallId: () => ++callSeq
});

migrateLegacyProjectPresetsOnce();

function removeRecentProject(p) {
  const target = String(p || '');
  if (!target) throw new Error('Missing workspace path');
  const abs = path.resolve(target);
  const activeWs = workspaceManager.listWorkspaces().find(w => w.projectRoot === abs || w.projectRoot === target);
  if (activeWs) {
    throw new Error(`Cannot remove a folder currently active in workspace "${activeWs.name}"`);
  }
  const before = recentProjects.length;
  for (let i = recentProjects.length - 1; i >= 0; i--) {
    const entry = recentProjects[i];
    if (entry === target || path.resolve(entry) === abs) {
      recentProjects.splice(i, 1);
    }
  }
  const removed = recentProjects.length !== before;
  if (removed) saveRecents();
  return { removed, recentProjects };
}

// ---------------------------------------------------------------------------
// Transport limits, errors, tunnel & OAuth
// ---------------------------------------------------------------------------
const transportErrors = [];
const MAX_SSE_SESSIONS = 50;
const MAX_RPC_BATCH = 25;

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

function rotateMasterToken({ revokeOAuthAndSessions = true, saveToActiveKey = true, ephemeral = false } = {}) {
  const fresh = crypto.randomBytes(24).toString('hex');
  if (ephemeral) {
    applyRuntimeToken(fresh, 'ephemeral', null);
  } else if (saveToActiveKey) {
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
  } else {
    applyRuntimeToken(fresh, 'ephemeral', null);
  }
  let closedSessions = 0;
  let revokedClients = 0;
  let revokedTokens = 0;
  if (revokeOAuthAndSessions) {
    closedSessions = workspaceManager.getDefaultWorkspace().clearTrackedSessions();
    if (oauth) ({ revokedClients, revokedTokens } = oauth.revokeWorkspaceOAuthState('default'));
  }
  console.log(`Security: master token rotated (${ephemeral ? 'ephemeral' : 'persistent'}; closed ${closedSessions} session(s), revoked ${revokedClients} OAuth client(s) / ${revokedTokens} token(s))`);
  return { closedSessions, revokedClients, revokedTokens };
}

const tunnel = createTunnelManager({
  easyMcpHome,
  pidFile,
  port: PORT,
  loadConfig,
  saveConfig,
  getProjectRoot: () => workspaceManager.getDefaultWorkspace().projectRoot,
  realpathOrAncestor,
  getToken: () => TOKEN,
  getTokenSource: () => tokenSource,
  getTokenExplicitOverride: () => TOKEN_EXPLICIT_OVERRIDE,
  restorePersistentToken,
  rotateMasterToken,
  getCloudflareRotateToken: () => CLOUDFLARE_ROTATE_TOKEN,
  isDefaultWorkspaceCloudflare: () => workspaceManager.getDefaultWorkspace().tunnelMode === 'cloudflare',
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
    if (w.tunnelMode === 'cloudflare' || w.tunnelMode === 'funnel') {
      want.add(w.tunnelMode);
    }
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

// ---------------------------------------------------------------------------
// HTTP plumbing & Auth
// ---------------------------------------------------------------------------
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
  onStateChanged: () => scheduleDashboardPush('oauth')
});

const bearerFailLimiter = createRateLimiter({ windowMs: 60000, maxPerKey: 20, maxGlobal: 60 });

function isPublicPath(p) {
  return isOAuthPublicPath(p);
}

const WS_TRANSPORT_RE = /^\/w\/(ws_[a-f0-9]{6,12})(\/(mcp|sse|messages|call)(?:\/([^/]+))?)$/;
const ROOT_MCP_TOKEN_RE = /^\/mcp\/([^/]+)$/;
const WS_PATH_PREFIX_RE = /^\/w\/([^/]+)(?:\/|$)/;
const WS_OAUTH_ANY_RE = /\/w\/(ws_[a-f0-9]{6,12})(?:\/|$)/;

function extractOAuthWorkspaceId(pathname) {
  if (typeof pathname !== 'string') return 'default';
  const m = WS_OAUTH_ANY_RE.exec(pathname);
  return m ? m[1] : 'default';
}

function isWorkspaceExposedOnRequest(ws, req, listenPort) {
  if (!ws) return false;
  if (isLocalAdminRequest(req, listenPort)) return true;
  const activeProviders = tunnel.getActiveProviders();
  const hasPublicTunnel = activeProviders.length > 0 || !!tunnel.getPublicUrl();
  if (!hasPublicTunnel) return true;
  if (ws.tunnelMode === 'none') return false;
  const reqProvider = tunnel.matchRequestProvider(req);
  if (reqProvider === 'cloudflare' || reqProvider === 'funnel') {
    const st = tunnel.getProviderState(reqProvider);
    return ws.tunnelMode === reqProvider && (st.active || !!tunnel.getPublicUrl(reqProvider));
  }
  return activeProviders.includes(ws.tunnelMode);
}

function parseTransportRoute(pathname) {
  if (typeof pathname !== 'string') return null;
  const wsMatch = WS_TRANSPORT_RE.exec(pathname);
  if (wsMatch) {
    const wsId = wsMatch[1];
    const canonicalPath = '/' + wsMatch[3];
    const rawToken = wsMatch[4];
    if (rawToken !== undefined && canonicalPath !== '/mcp') return null;
    return {
      wsId,
      canonicalPath,
      pathToken: rawToken ? decodeURIComponent(rawToken) : ''
    };
  }
  const rootTok = ROOT_MCP_TOKEN_RE.exec(pathname);
  if (rootTok) {
    return {
      wsId: 'default',
      canonicalPath: '/mcp',
      pathToken: decodeURIComponent(rootTok[1])
    };
  }
  if (pathname === '/mcp' || pathname === '/sse' || pathname === '/messages' || pathname === '/call') {
    return { wsId: 'default', canonicalPath: pathname, pathToken: '' };
  }
  return null;
}

function bearerOf(req, url) {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7)
    : (req.headers['x-easy-mcp-token'] || url.searchParams.get('token') || req._pathToken || '');
}

const ALL_MASTER_SCOPES = new Set(['mcp', 'mcp:read', 'mcp:write', 'mcp:shell']);
function authorized(req, url, ws) {
  if (!ws) return null;
  const expectedToken = ws.isDefault ? TOKEN : (ws.instantToken || '');
  if (!expectedToken) return null; // fail closed
  const given = bearerOf(req, url);
  if (!given) return null;
  if (safeEqual(given, expectedToken)) {
    return {
      ok: true,
      kind: ws.isDefault ? 'master' : 'workspace',
      clientId: null,
      scope: 'mcp',
      scopes: ALL_MASTER_SCOPES,
      workspaceId: ws.id
    };
  }
  const sid = url.searchParams.get('sessionId');
  const sseAuth = sid ? ws.sseSessionTokens.get(sid) : null;
  if (sseAuth && safeEqual(given, sseAuth.token)) {
    return {
      ok: true,
      kind: sseAuth.kind || 'sse',
      clientId: sseAuth.clientId || null,
      scope: sseAuth.scope,
      scopes: sseAuth.scopes,
      workspaceId: ws.id
    };
  }
  return oauth.verifyOAuthBearer(given, ws.id);
}

// ---------------------------------------------------------------------------
// Dashboard restart helpers
// ---------------------------------------------------------------------------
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
  closeAllDashboardSse();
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

// ---------------------------------------------------------------------------
// Dashboard state & MCP JSON-RPC
// ---------------------------------------------------------------------------
function dashboardData(wsId = 'default') {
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
  const sessions = [
    ...[...ws.mcpSessions.entries()].map(([id, m]) => ({
      kind: 'streamable-http', id: id.slice(0, 8),
      createdAt: new Date(m.createdAt).toISOString(),
      lastActivity: new Date(m.lastActivity || m.createdAt).toISOString(),
      calls: m.calls || 0,
      _ts: m.lastActivity || m.createdAt
    })),
    ...[...ws.sseSessionMeta.entries()].map(([id, m]) => ({
      kind: m.kind, id: id.slice(0, 8),
      createdAt: new Date(m.createdAt).toISOString(),
      lastActivity: new Date(m.lastActivity || m.createdAt).toISOString(),
      calls: m.calls || 0,
      _ts: m.lastActivity || m.createdAt
    }))
  ].sort((a, b) => b._ts - a._ts).map(({ _ts, ...s }) => s);

  const activeKeyObj = activeKeyId ? keyStore.keys.find(k => k.id === activeKeyId) : null;
  const cfState = tunnel.getProviderState('cloudflare');
  const funnelState = tunnel.getProviderState('funnel');
  const wsProviderState = (ws.tunnelMode === 'cloudflare' || ws.tunnelMode === 'funnel')
    ? tunnel.getProviderState(ws.tunnelMode)
    : { active: false, url: '', error: '', severity: '' };
  const activeProviders = tunnel.getActiveProviders();
  const tunnelError = wsProviderState.error || '';
  const tunnelErrorSeverity = wsProviderState.severity || '';
  const tunnelErrorCode = wsProviderState.errorCode || '';
  const presetsInfo = loadPresetsDetailed(ws.projectRoot, ws.id);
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
  const activeTok = ws.isDefault ? TOKEN : ws.instantToken;
  const activeServerTunnel = tunnel.getTunnelMode();
  const wsTunnelExposed = (ws.tunnelMode === 'cloudflare' || ws.tunnelMode === 'funnel') && wsProviderState.active;
  const wsPublicUrl = wsTunnelExposed ? (wsProviderState.url || tunnel.getPublicUrl(ws.tunnelMode) || '') : '';
  const localOrigin = `http://127.0.0.1:${boundPort || PORT}`;
  const exposedPublicBase = (wsTunnelExposed && wsPublicUrl) ? `${wsPublicUrl}${mcpPath}` : null;
  const exposedPublicUrl = (wsTunnelExposed && wsPublicUrl) ? `${wsPublicUrl}${mcpPath}${activeTok ? '/' + activeTok : ''}` : null;

  const folders = ws.getFoldersList();

  return {
    status: 'online',
    version: VERSION,
    workspaceId: ws.id,
    workspaceName: ws.name,
    isDefaultWorkspace: ws.isDefault,
    rootMissing: !!ws.rootMissing,
    extraRoots: ws.getExtraRootsWithStatus(),
    folders,
    workspaceToken: ws.isDefault ? null : ws.instantToken,
    localPort: boundPort || PORT,
    workspaces: workspaceManager.listSummaries().map(s => {
      const sState = (s.tunnelMode === 'cloudflare' || s.tunnelMode === 'funnel')
        ? tunnel.getProviderState(s.tunnelMode)
        : { active: false };
      return {
        ...s,
        tunnelExposed: (s.tunnelMode === 'cloudflare' || s.tunnelMode === 'funnel') && !!sState.active,
        pendingOAuthCount: (pendingCountsByWorkspace && pendingCountsByWorkspace[s.id]) || 0
      };
    }),
    project: ws.projectRoot,
    recentProjects,
    readOnly: ws.readOnly,
    disableShell: ws.disableShell,
    skipJail: ws.skipJail,
    protectSecrets: ws.protectSecrets,
    profilesSummary,
    profilesState,
    replSessions,
    globalPresets: presetsInfo.globalPresets,
    projectPresets: presetsInfo.projectPresets,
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
    totalCalls: ws.totalCalls,
    totalErrors: ws.totalErrors,
    inFlightCalls: [...ws.inFlightCalls.values()].sort((a, b) => b.id - a.id).map(c => ({
      id: c.id,
      ts: c.ts,
      tool: c.tool,
      summary: c.summary,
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
    cloudflareRotateToken: CLOUDFLARE_ROTATE_TOKEN,
    tokenSource,
    activeKeyId,
    activeKeyName: activeKeyObj ? activeKeyObj.name : null,
    persistentKeyId: keyStore.activeKeyId,
    savedKeys: keyStore.keys.map(k => ({
      id: k.id,
      name: k.name,
      token: k.token,
      createdAt: k.createdAt,
      isPersistentActive: k.id === keyStore.activeKeyId,
      isRuntimeActive: safeEqual(k.token, TOKEN)
    })),
    pendingOAuthRequests: pendingApprovals,
    allPendingOAuthRequests: allPendingApprovals,
    oauthApprovedClients: approvedClients.length,
    oauthClients: approvedClients,
    oauthActiveAccessTokens,
    oauthActiveRefreshTokens,
    oauthActiveTokens: oauthActiveAccessTokens + oauthActiveRefreshTokens,
    masterToken: TOKEN,
    serverLogs: serverLogs.slice(-250),
    recentCalls: ws.recentCalls.map(({ argsFull, errorFull, resultFull, ua, ...summary }) => {
      const snap = ws.snapshots.getSnapshotMeta(summary.id);
      const compactMeta = ((summary.tool === 'batch' || summary.tool === 'read_batch') && summary.meta && typeof summary.meta === 'object')
        ? { ...summary.meta, steps: undefined }
        : summary.meta;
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

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const RPC_DEDUP_TTL_MS = 60000;

async function handleRpc(ws, msg, sessionId, source, userAgent, authCtx, signal = null, rpcOpts = {}) {
  const { id, method, params } = msg || {};
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  switch (method) {
    case 'initialize': {
      if (!params || typeof params !== 'object' || Array.isArray(params)) {
        return fail(-32602, 'Invalid params: expected object with protocolVersion');
      }
      const pv = params.protocolVersion;
      if (typeof pv !== 'string' || !SUPPORTED_PROTOCOL_VERSIONS.has(pv)) {
        return fail(-32602, `Unsupported protocolVersion ${JSON.stringify(pv)}. Supported: ${[...SUPPORTED_PROTOCOL_VERSIONS].join(', ')}`);
      }
      const presetNames = Object.keys(loadPresetsDetailed(ws.projectRoot, ws.id).effectivePresets);
      const { profile: activeProfile, effReadOnly, effDisableShell } = ws.toolRegistry.getEffectivePolicy();
      const policyNotes = [`Active profile: ${activeProfile.name}`];
      if (activeProfile.kind === 'csharp') {
        policyNotes.push('Use structured dotnet_build, dotnet_test, dotnet_format, and dotnet_project tools for .NET workflows');
      } else if (activeProfile.kind === 'rust') {
        policyNotes.push('Use structured cargo_check, cargo_build, cargo_test, and cargo_lint tools for Rust / Cargo workflows');
      } else if (activeProfile.kind === 'node') {
        policyNotes.push('Use structured node_script, node_test, and node_typecheck tools for Node.js / TypeScript workflows');
      } else if (activeProfile.kind === 'python') {
        policyNotes.push('Use structured python_test, python_lint, and python_typecheck tools for Python workflows');
      } else if (activeProfile.kind === 'cli_restricted') {
        policyNotes.push('Restricted CLI Sandbox profile is active; call available_paths to inspect configured CLI executables and use execute to run them instead of arbitrary shell');
      }
      if (effReadOnly) {
        policyNotes.push(activeProfile.readOnlyOverride === 'force_read_only' && !ws.readOnly
          ? `Read-Only mode is enforced by profile "${activeProfile.name}" (file writes and command execution are disabled)`
          : 'Read-Only mode is ON (file writes and command execution are disabled)');
      }
      if (effDisableShell) {
        if (activeProfile.kind === 'csharp') {
          policyNotes.push('Arbitrary shell is OFF by profile; prefer dotnet_build, dotnet_test, dotnet_format, and dotnet_project');
        } else if (activeProfile.kind === 'rust') {
          policyNotes.push('Arbitrary shell is OFF by profile; prefer cargo_check, cargo_build, cargo_test, and cargo_lint');
        } else if (activeProfile.kind === 'node') {
          policyNotes.push('Arbitrary shell is OFF by profile; prefer node_script, node_test, and node_typecheck');
        } else if (activeProfile.kind === 'python') {
          policyNotes.push('Arbitrary shell is OFF by profile; prefer python_test, python_lint, and python_typecheck');
        } else if (activeProfile.kind === 'cli_restricted') {
          policyNotes.push('Arbitrary shell is OFF by profile; use available_paths and execute for allowlisted CLI executables');
        } else if (presetNames.length) {
          policyNotes.push(`Arbitrary shell is OFF; use run_preset (${presetNames.join(', ')}) for allowlisted commands`);
        } else {
          policyNotes.push('Arbitrary shell is OFF (ask the user to enable Shell in the Easy MCP dashboard if command execution is needed)');
        }
      }
      const exposedTools = ws.toolRegistry.toolList(authCtx);
      const hasReadBatch = exposedTools.some(t => t.name === 'read_batch');
      const hasBatch = exposedTools.some(t => t.name === 'batch');
      const protocolRules = [
        'Always read files (read_file/read_files) before editing them',
        'For edit_file/edit_files, prefer old_text + new_text with 2–3 lines of surrounding context and never combine old_text with start_line/end_line/insert_after_line',
        hasReadBatch
          ? 'Prefer read_batch for parallel read-only exploration; use batch only when combining mutations'
          : (hasBatch ? 'Prefer batch meta tool for read only tasks' : ''),
        'Long-running commands automatically detach to background_job (default 10s, max 25s, cannot be disabled); never re-run a detached command — poll background_job(action: "status", id) until finished, and use background_job(action: "start") directly for dev servers or watchers',
        'On Windows, pass shell: "powershell" to execute_command when using pipes, regexes, or complex quoting'
      ].filter(Boolean);
      const liveExtraRoots = ws.getExtraRootsWithStatus().filter(r => !r.missing);
      const extraRootsNote = liveExtraRoots.length > 0
        ? `Mounted extra folders: ${liveExtraRoots.map(r => `@${r.alias}${r.readOnly ? ' [read-only]' : ''}`).join(', ')} — access via "@alias/path"`
        : null;
      const folderInstruction = ws.projectRoot
        ? `Active project workspace: ${ws.projectRoot}`
        : 'No active folder is currently set for this workspace; if the user asks to work on files or run tools, instruct them to add an active folder in the Easy MCP dashboard first';
      const instructions = [
        ws.isDefault ? null : `Workspace: ${ws.name}`,
        folderInstruction,
        extraRootsNote,
        ...policyNotes,
        ...protocolRules
      ].filter(Boolean).join('. ') + '.';
      return reply({
        protocolVersion: pv,
        capabilities: {
          tools: { listChanged: true },
          prompts: { listChanged: true },
          resources: { subscribe: false, listChanged: true }
        },
        serverInfo: { name: 'Easy MCP', version: VERSION },
        instructions
      });
    }
    case 'notifications/initialized':
      return null;
    case 'ping':
      return reply({});
    case 'tools/list': {
      if (params !== undefined && params !== null) {
        if (typeof params !== 'object' || Array.isArray(params)) {
          return fail(-32602, 'Invalid params: expected object');
        }
        const keys = Object.keys(params);
        for (const k of keys) {
          if (k !== 'cursor') return fail(-32602, `Invalid params: unexpected property "${k}"`);
        }
        if (params.cursor !== undefined && params.cursor !== null) {
          return fail(-32602, 'Invalid cursor');
        }
      }
      return reply({ tools: ws.toolRegistry.toolList(authCtx) });
    }
    case 'tools/call': {
      if (!params || typeof params !== 'object' || Array.isArray(params)) {
        return fail(-32602, 'Invalid params: expected object with name and arguments');
      }
      if (typeof params.name !== 'string' || !params.name.trim()) {
        return fail(-32602, 'Invalid params: name must be a non-empty string');
      }
      if (params.arguments !== undefined && (params.arguments === null || typeof params.arguments !== 'object' || Array.isArray(params.arguments))) {
        return fail(-32602, 'Invalid params: arguments must be an object');
      }
      ws.pruneRecentRpcCalls();
      let callSig = '';
      try {
        callSig = crypto.createHash('sha256')
          .update(JSON.stringify({ name: params.name, arguments: params.arguments ?? {} }))
          .digest('hex')
          .slice(0, 16);
      } catch {}
      const authKey = sessionId || (authCtx?.clientId ? `client:${authCtx.clientId}` : 'master');
      const rpcKey = (id !== undefined && id !== null && callSig)
        ? `${authKey}:${typeof id}:${String(id)}:${callSig}`
        : '';
      if (rpcKey) {
        const existing = ws.recentRpcCalls.get(rpcKey);
        if (existing) {
          if (existing.inFlight) {
            pushServerLog('warn', 'server', `Coalesced in-flight duplicate JSON-RPC tools/call id=${String(id)} (${params.name})`, { workspaceId: ws.id });
            const coalescedResult = await existing.promise;
            return reply(coalescedResult);
          }
          if (sessionId && (Date.now() - existing.ts <= RPC_DEDUP_TTL_MS)) {
            pushServerLog('warn', 'server', `Coalesced duplicate JSON-RPC tools/call id=${String(id)} (${params.name})`, { workspaceId: ws.id });
            return reply(existing.result);
          }
        }
      }
      const rawProgressToken = params._meta ? params._meta.progressToken : null;
      const progressToken = (typeof rawProgressToken === 'string' || (typeof rawProgressToken === 'number' && Number.isFinite(rawProgressToken)))
        ? rawProgressToken
        : null;
      const stopProgress = (progressToken !== null && typeof rpcOpts.startProgress === 'function')
        ? rpcOpts.startProgress(progressToken, params.name)
        : null;
      const execPromise = (async () => {
        try {
          const res = await ws.toolRegistry.callToolDetailed(params.name, params.arguments, sessionId, source, userAgent, authCtx, { signal });
          return { content: [{ type: 'text', text: res.text }], isError: !!res.isError };
        } catch (err) {
          return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
        } finally {
          if (typeof stopProgress === 'function') {
            try { stopProgress(); } catch {}
          }
        }
      })();
      if (rpcKey) {
        ws.recentRpcCalls.set(rpcKey, { inFlight: true, promise: execPromise, ts: Date.now() });
        ws.pruneRecentRpcCalls();
      }
      const rpcResult = await execPromise;
      if (rpcKey) {
        ws.recentRpcCalls.set(rpcKey, { inFlight: false, result: rpcResult, ts: Date.now() });
        ws.pruneRecentRpcCalls();
      }
      return reply(rpcResult);
    }
    case 'prompts/list': {
      if (authCtx && authCtx.scopes && !scopeAllowsRead(authCtx.scopes)) {
        return fail(-32003, 'Insufficient OAuth scope for prompts/list (requires "mcp:read")');
      }
      return reply({ prompts: ws.toolRegistry.listPrompts() });
    }
    case 'prompts/get': {
      if (authCtx && authCtx.scopes && !scopeAllowsRead(authCtx.scopes)) {
        return fail(-32003, 'Insufficient OAuth scope for prompts/get (requires "mcp:read")');
      }
      if (!params || typeof params !== 'object' || Array.isArray(params) || typeof params.name !== 'string' || !params.name.trim()) {
        return fail(-32602, 'Invalid params: expected object with non-empty name');
      }
      try {
        const res = await ws.toolRegistry.getPrompt(params.name, params.arguments);
        return reply(res);
      } catch (err) {
        return fail(-32602, err.message);
      }
    }
    case 'resources/list': {
      if (authCtx && authCtx.scopes && !scopeAllowsRead(authCtx.scopes)) {
        return fail(-32003, 'Insufficient OAuth scope for resources/list (requires "mcp:read")');
      }
      return reply({ resources: await ws.toolRegistry.listResources() });
    }
    case 'resources/templates/list': {
      if (authCtx && authCtx.scopes && !scopeAllowsRead(authCtx.scopes)) {
        return fail(-32003, 'Insufficient OAuth scope for resources/templates/list (requires "mcp:read")');
      }
      return reply({ resourceTemplates: ws.toolRegistry.listResourceTemplates() });
    }
    case 'resources/read': {
      if (authCtx && authCtx.scopes && !scopeAllowsRead(authCtx.scopes)) {
        return fail(-32003, 'Insufficient OAuth scope for resources/read (requires "mcp:read")');
      }
      if (!params || typeof params !== 'object' || Array.isArray(params) || typeof params.uri !== 'string' || !params.uri.trim()) {
        return fail(-32602, 'Invalid params: expected object with non-empty uri');
      }
      try {
        const res = await ws.toolRegistry.readResource(params.uri);
        return reply(res);
      } catch (err) {
        return fail(-32002, err.message);
      }
    }
    default:
      return id === undefined ? null : fail(-32601, `Method not found: ${method}`);
  }
}

function openSseStream(ws, req, res, { kind, idBytes, padProxy, pingMs, pingEvent, endpointOf, authCtx, existingSessionId = '' }) {
  if (req.socket) {
    req.socket.setTimeout(0);
    req.socket.setKeepAlive(true, 10000);
    req.socket.setNoDelay(true);
  }
  if (typeof res.setTimeout === 'function') res.setTimeout(0);
  const headers = {
    'Content-Type': 'text/event-stream',
    'Cache-Control': padProxy ? 'no-cache, no-transform' : 'no-cache',
    Connection: 'keep-alive'
  };
  if (padProxy) headers['X-Accel-Buffering'] = 'no';
  if (existingSessionId) headers['Mcp-Session-Id'] = existingSessionId;
  res.writeHead(200, headers);

  const sseId = existingSessionId || crypto.randomBytes(idBytes).toString('hex');
  const sseToken = crypto.randomBytes(16).toString('hex');
  if (ws.sseSessions.has(sseId)) {
    ws.closeSseSession(sseId, 'replaced');
  }
  if (ws.sseSessions.size >= MAX_SSE_SESSIONS) {
    const oldest = [...ws.sseSessionMeta.entries()].sort((a, b) => (a[1].lastActivity || a[1].createdAt) - (b[1].lastActivity || b[1].createdAt));
    for (const [oldId] of oldest.slice(0, ws.sseSessions.size - MAX_SSE_SESSIONS + 1)) {
      const oldRes = ws.sseSessions.get(oldId);
      const oldKind = ws.sseSessionMeta.get(oldId)?.kind || 'sse';
      ws.sseSessions.delete(oldId);
      ws.sseSessionTokens.delete(oldId);
      ws.sseSessionMeta.delete(oldId);
      try { oldRes?.end(); } catch {}
      ws.logSessionEvent(oldKind, 'evicted', oldId);
    }
  }
  ws.sseSessions.set(sseId, res);
  ws.sseSessionTokens.set(sseId, {
    token: sseToken,
    kind: authCtx?.kind || (ws.isDefault ? 'master' : 'workspace'),
    clientId: authCtx?.clientId || null,
    scope: authCtx?.scope || 'mcp',
    scopes: authCtx?.scopes || ALL_MASTER_SCOPES
  });
  ws.sseSessionMeta.set(sseId, { kind, createdAt: Date.now(), lastActivity: Date.now(), calls: 0 });
  ws.logSessionEvent(kind, 'opened', sseId);

  let closed = false;
  let ping = null;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (ping) clearInterval(ping);
    if (ws.sseSessions.get(sseId) === res) {
      ws.sseSessions.delete(sseId);
      ws.sseSessionTokens.delete(sseId);
      if (ws.sseSessionMeta.delete(sseId)) ws.logSessionEvent(kind, 'closed', sseId);
    }
  };

  try {
    if (padProxy) res.write(`: ${' '.repeat(4096)}\n\n`);
    res.write(`event: endpoint\ndata: ${endpointOf(sseId, sseToken)}\n\n`);
  } catch {
    cleanup();
    return;
  }

  ping = setInterval(() => {
    if (closed || res.writableEnded || res.destroyed) return cleanup();
    try {
      res.write(': ping\n\n');
      if (pingEvent) res.write('event: ping\ndata: {}\n\n');
    } catch {
      cleanup();
    }
  }, pingMs);

  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
function resolveAdminWorkspace(url, body = null) {
  const rawId = (body && typeof body.workspaceId === 'string' && body.workspaceId.trim())
    || url.searchParams.get('ws')
    || 'default';
  const ws = workspaceManager.getWorkspace(rawId);
  if (!ws) throw new HttpError(404, `Unknown workspace: ${rawId}`);
  return ws;
}

const server = http.createServer(async (req, res) => {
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
      || /^\/w\/[^/]+\/\.well-known\//.test(url.pathname);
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

    const isAdminRoute = url.pathname === '/'
      || url.pathname === '/dashboard'
      || url.pathname === '/dashboard/style.css'
      || url.pathname === '/dashboard/app.js'
      || url.pathname.startsWith('/api/');

    if (isAdminRoute) {
      if (!isLocalAdminRequest(req, listenPort)) return sendJson(res, 404, { error: 'Not found' });
      if (url.pathname.startsWith('/api/') && !safeEqual(req.headers['x-easy-mcp-admin'] || '', ADMIN_SECRET)) {
        return sendJson(res, 401, { error: 'Unauthorized' });
      }
    } else if (!isPublicPath(url.pathname)) {
      if (transportRoute && !activeWs) {
        return sendJson(res, 404, { error: 'Workspace not found' });
      }
      if (!transportRoute && WS_PATH_PREFIX_RE.test(url.pathname)) {
        return sendJson(res, 404, { error: 'Workspace not found' });
      }
      const authTargetWs = activeWs || workspaceManager.getDefaultWorkspace();
      if (!isWorkspaceExposedOnRequest(authTargetWs, req, listenPort)) {
        if (transportRoute) recordTransportError(req, 403, `Workspace "${authTargetWs.name}" is not exposed on the active tunnel`);
        return sendJson(res, 403, { error: 'Workspace is not exposed on the active tunnel' });
      }
      const rateKey = getClientRateKey(req);
      const isProtectedTransport = !!transportRoute;
      const preCheck = bearerFailLimiter.check(rateKey);
      if (!preCheck.allowed) {
        if (isProtectedTransport) recordTransportError(req, 429, 'Rate limit exceeded (too many authentication failures)');
        res.setHeader('Retry-After', String(preCheck.retryAfterSec));
        return sendJson(res, 429, { error: 'rate_limited', error_description: 'Too many authentication failures, try again in a minute' });
      }

      const authCtx = authorized(req, url, authTargetWs);
      if (!authCtx) {
        const failRes = bearerFailLimiter.record(rateKey);
        if (!failRes.allowed) {
          if (isProtectedTransport) recordTransportError(req, 429, 'Rate limit exceeded (too many authentication failures)');
          res.setHeader('Retry-After', String(failRes.retryAfterSec));
          return sendJson(res, 429, { error: 'rate_limited', error_description: 'Too many authentication failures, try again in a minute' });
        }
        const given = bearerOf(req, url);
        const hasToken = !!given;
        if (isProtectedTransport) {
          const cleanPath = String(url.pathname || '/').replace(/^((?:\/w\/[^/]+)?\/mcp)\/[^/]+$/, '$1/<token>');
          if (canonicalPath === '/mcp' && !hasToken && ['GET', 'HEAD', 'POST'].includes(req.method)) {
            pushServerLog('info', 'http', `${req.method} ${cleanPath} -> HTTP 401 (OAuth discovery / client probe)`, { workspaceId: authTargetWs.id });
            authTargetWs.logSessionEvent('mcp', 'oauth-probe', rateKey);
          } else if (hasToken && oauth.isExpiredOAuthToken(given, authTargetWs.id)) {
            pushServerLog('warn', 'http', `${req.method} ${cleanPath} -> HTTP 401 (Expired OAuth access token — awaiting refresh)`, { workspaceId: authTargetWs.id });
            authTargetWs.logSessionEvent('oauth', 'token-expired', rateKey);
          } else {
            recordTransportError(req, 401, hasToken ? 'Unauthorized (invalid or expired token)' : 'Unauthorized (missing bearer token)');
          }
        }
        if (canonicalPath === '/mcp') {
          const reqPublicUrl = getPublicUrlForRequest(req, authTargetWs.id);
          const base = reqPublicUrl || `http://${req.headers.host || '127.0.0.1:' + listenPort}`;
          const prSuffix = authTargetWs.isDefault ? '' : `/w/${authTargetWs.id}/mcp`;
          res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource${prSuffix}"`);
        }
        if (req.method === 'HEAD') {
          res.writeHead(401);
          return res.end();
        }
        return sendJson(res, 401, { error: 'Unauthorized' });
      }
      req._auth = authCtx;
    }

    if (isPublicPath(url.pathname) && !isLocalAdminRequest(req, listenPort)) {
      const oauthWsId = extractOAuthWorkspaceId(url.pathname);
      const oauthWs = workspaceManager.getWorkspace(oauthWsId);
      if (oauthWs && !isWorkspaceExposedOnRequest(oauthWs, req, listenPort)) {
        return sendJson(res, 403, { error: 'Workspace is not exposed on the active tunnel' });
      }
    }

    if (await oauth.handleOAuthRoute(req, res, url)) {
      return;
    }

    // Dashboard routes
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/dashboard')) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "frame-ancestors 'none'"
      });
      return res.end(
        DASHBOARD_HTML
          .replace('__EASY_MCP_ADMIN__', ADMIN_SECRET)
          .replace(/__EASY_MCP_VERSION__/g, VERSION)
      );
    }
    if (req.method === 'GET' && url.pathname === '/dashboard/style.css') {
      res.writeHead(200, {
        'Content-Type': 'text/css; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      return res.end(DASHBOARD_CSS);
    }
    if (req.method === 'GET' && url.pathname === '/dashboard/app.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      return res.end(DASHBOARD_JS);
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
        return;
      }
      client.keepAlive = setInterval(() => {
        if (res.writableEnded || res.destroyed) return cleanup();
        try { res.write(': keepalive\n\n'); } catch { cleanup(); }
      }, 20000);
      if (typeof client.keepAlive.unref === 'function') client.keepAlive.unref();
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/dashboard') {
      const ws = resolveAdminWorkspace(url);
      return sendJson(res, 200, dashboardData(ws.id));
    }
    if (req.method === 'GET' && url.pathname === '/api/release-notes') {
      let markdown = '';
      try {
        markdown = fs.readFileSync(RELEASE_NOTES_PATH, 'utf8');
      } catch {
        markdown = `# Easy MCP v${VERSION}\n\nRelease notes are not bundled for this build yet. Check GitHub Releases for details.`;
      }
      return sendJson(res, 200, {
        version: VERSION,
        githubUrl: GITHUB_REPO_URL,
        releaseUrl: `${GITHUB_REPO_URL}/releases/tag/v${VERSION}`,
        markdown
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/call-details') {
      const id = Number(url.searchParams.get('id'));
      const rawWs = url.searchParams.get('ws') || '';
      const primaryWs = (rawWs && workspaceManager.getWorkspace(rawWs)) || workspaceManager.getDefaultWorkspace();
      const searchOrder = [primaryWs, ...workspaceManager.listWorkspaces().filter(w => w.id !== primaryWs.id)];
      for (const w of searchOrder) {
        const live = w.inFlightCalls.get(id);
        if (live) {
          return sendJson(res, 200, {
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
            detachedJobId: live.detachedJobId || null
          });
        }
      }
      for (const w of searchOrder) {
        const c = w.recentCalls.find(x => x.id === id);
        if (c) {
          const snap = w.snapshots.getSnapshotMeta(c.id);
          return sendJson(res, 200, {
            running: false,
            workspaceId: w.id,
            id: c.id, ts: c.ts, tool: c.tool, ok: c.ok, ms: c.ms,
            summary: c.summary, meta: c.meta,
            sessionId: c.sessionId, source: c.source, ua: c.ua,
            args: c.argsFull, error: c.errorFull, result: c.resultFull || '',
            ...snap
          });
        }
      }
      return sendJson(res, 404, { error: 'Call not found' });
    }
    if (req.method === 'POST' && url.pathname === '/api/revert-call') {
      const body = await readJsonBody(req);
      const ws = resolveAdminWorkspace(url, body);
      const id = Number(body.id);
      if (!Number.isInteger(id) || id <= 0) return sendJson(res, 400, { success: false, error: 'Valid numeric call id is required' });
      try {
        const opts = Array.isArray(body.entryIndices) ? { entryIndices: body.entryIndices } : {};
        const result = await ws.snapshots.revertCallSnapshotAsync(id, !!body.force, opts);
        if (ws.toolRegistry && typeof ws.toolRegistry.clearCommandDedupCache === 'function') {
          ws.toolRegistry.clearCommandDedupCache();
        }
        scheduleDashboardPush('revert');
        return sendJson(res, 200, { success: true, ...result });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, conflict: !!err.conflict, conflicts: err.conflicts || undefined, error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/restart') {
      const body = await readJsonBody(req);
      const { mode } = body;
      if (mode !== 'soft' && mode !== 'hard') return sendJson(res, 400, { success: false, error: 'mode must be soft or hard' });
      if (mode === 'soft') {
        const ws = resolveAdminWorkspace(url, body);
        softRestart(ws);
        return sendJson(res, 200, { success: true, mode: 'soft', workspaceId: ws.id, reload: true });
      }
      sendJson(res, 200, { success: true, mode: 'hard', reload: true, tunnelUrlChanges: tunnel.getProviderState('cloudflare').active });
      scheduleFullRestart();
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/set-project') {
      const body = await readJsonBody(req);
      const ws = resolveAdminWorkspace(url, body);
      try {
        await ws.setProjectAsync(body.path);
        return sendJson(res, 200, { success: true, project: ws.projectRoot, workspaceId: ws.id });
      } catch (err) {
        return sendJson(res, 400, { success: false, error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/remove-recent-project') {
      const { path: p } = await readJsonBody(req);
      try {
        const out = removeRecentProject(p);
        scheduleDashboardPush('project');
        return sendJson(res, 200, { success: true, ...out });
      } catch (err) { return sendJson(res, 400, { success: false, error: err.message }); }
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
          return sendJson(res, 200, { success: true, status: 'ok', path: result.path });
        }
        try {
          await ws.setProjectAsync(result.path);
          return sendJson(res, 200, { success: true, status: 'ok', project: ws.projectRoot, workspaceId: ws.id });
        } catch (err) {
          return sendJson(res, 400, { success: false, status: 'error', error: err.message });
        }
      }
      return sendJson(res, 200, { success: false, status: result.status, error: result.error || null });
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
        return sendJson(res, 200, { success: true, status: 'ok', path: result.path });
      }
      return sendJson(res, 200, { success: false, status: result.status, path: null, error: result.error || null });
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
          return sendJson(res, 200, {
            success: false,
            code: 'TAILSCALE_NOT_INSTALLED',
            workspaceId: ws.id,
            workspaceTunnelMode: ws.tunnelMode,
            tunnelMode: tunnel.getTunnelMode(),
            activeTunnels: tunnel.getActiveProviders(),
            publicUrl: ws.tunnelMode === 'none' ? null : (tunnel.getProviderState(ws.tunnelMode).url || null),
            error: 'Tailscale is not installed on this machine. Install it from https://tailscale.com/download.'
          });
        }
        ws.updateSettings({ tunnelMode: mode });
        if (reconnect && (mode === 'cloudflare' || mode === 'funnel')) {
          await tunnel.reconnectProvider(mode);
        } else {
          await syncActiveTunnels();
        }
        const pState = (mode === 'cloudflare' || mode === 'funnel') ? tunnel.getProviderState(mode) : { url: '', error: '' };
        scheduleDashboardPush('tunnel');
        return sendJson(res, 200, {
          success: mode === 'none' ? true : !pState.error,
          workspaceId: ws.id,
          workspaceTunnelMode: ws.tunnelMode,
          tunnelMode: tunnel.getTunnelMode(),
          activeTunnels: tunnel.getActiveProviders(),
          publicUrl: (mode === 'none' ? null : (pState.url || null)),
          error: mode === 'none' ? null : (pState.error || null)
        });
      } catch (err) {
        return sendJson(res, 200, {
          success: false,
          workspaceId: ws.id,
          workspaceTunnelMode: ws.tunnelMode,
          tunnelMode: tunnel.getTunnelMode(),
          activeTunnels: tunnel.getActiveProviders(),
          error: err.message
        });
      }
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
          INCLUDE_TOKEN_IN_LINK = body.includeTokenInLink;
          saveConfig({ includeTokenInLink: INCLUDE_TOKEN_IN_LINK });
        }
      }
      if (typeof body.cloudflareRotateToken === 'boolean') {
        CLOUDFLARE_ROTATE_TOKEN = body.cloudflareRotateToken;
        saveConfig({ cloudflareRotateToken: CLOUDFLARE_ROTATE_TOKEN });
      }
      if (body.cloudflareProtocol === 'auto' || body.cloudflareProtocol === 'http2') {
        try {
          await tunnel.setCloudflareProtocol(body.cloudflareProtocol);
        } catch (err) {
          return sendJson(res, 400, { success: false, error: err.message });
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
      if (ws.isDefault) {
        READ_ONLY = ws.readOnly;
        DISABLE_SHELL = ws.disableShell;
        SKIP_JAIL = ws.skipJail;
        PROTECT_SECRETS = ws.protectSecrets;
      }
      scheduleDashboardPush('settings');
      return sendJson(res, 200, {
        success: true,
        workspaceId: ws.id,
        readOnly: ws.readOnly,
        disableShell: ws.disableShell,
        skipJail: ws.skipJail,
        protectSecrets: ws.protectSecrets,
        workspaceTunnelMode: ws.tunnelMode,
        includeTokenInLink: !!ws.includeTokenInLink,
        cloudflareRotateToken: CLOUDFLARE_ROTATE_TOKEN,
        cloudflareProtocol: tunnel.getCloudflareProtocol(),
        disabledTools: [...ws.disabledTools]
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/tools') {
      const body = await readJsonBody(req);
      const ws = resolveAdminWorkspace(url, body);
      const enabled = !!body.enabled;
      const validMap = new Map(ws.toolRegistry.TOOLS.map(t => [t.name, t]));
      let changed = false;
      if (typeof body.name === 'string') {
        const toolObj = validMap.get(body.name);
        if (!toolObj) return sendJson(res, 400, { success: false, error: `Unknown tool: ${body.name}` });
        const vis = ws.toolRegistry.getToolVisibility(toolObj);
        if (vis.profileBlocked || vis.policyHidden) {
          return sendJson(res, 400, {
            success: false,
            error: vis.profileBlocked
              ? `Tool "${body.name}" is blocked by the active profile and cannot be toggled.`
              : `Tool "${body.name}" is hidden by current dashboard settings and cannot be toggled.`
          });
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
        return sendJson(res, 400, { success: false, error: 'Provide name, category, or names with enabled boolean' });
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
      return sendJson(res, 200, { success: true, workspaceId: ws.id, disabledTools: [...ws.disabledTools], toolsCount: ws.toolRegistry.toolList().length });
    }
    if (req.method === 'GET' && url.pathname === '/api/job-logs') {
      const ws = resolveAdminWorkspace(url);
      const id = url.searchParams.get('id') || '';
      const info = ws.toolRegistry.getJobLog(id);
      if (!info) return sendJson(res, 404, { success: false, error: 'Job not found' });
      return sendJson(res, 200, { success: true, ...info });
    }
    if (req.method === 'GET' && url.pathname === '/api/presets/suggestions') {
      const ws = resolveAdminWorkspace(url);
      const suggestions = await detectPresetSuggestionsAsync(ws.projectRoot, ws.getExtraRootsWithStatus().filter(r => !r.missing));
      return sendJson(res, 200, { success: true, suggestions });
    }
    if (req.method === 'POST' && url.pathname === '/api/presets/save') {
      const body = await readJsonBody(req);
      const ws = resolveAdminWorkspace(url, body);
      try {
        const argv = Array.isArray(body.argv) ? body.argv : parsePresetCommand(body.command);
        const result = saveScopedPreset({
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
        return sendJson(res, 200, {
          success: true,
          saved: result.saved,
          workspacePresets: result.workspacePresets,
          globalPresets: result.globalPresets,
          projectPresets: result.projectPresets,
          effectivePresets: result.effectivePresets
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, ...(err.code ? { code: err.code } : {}), error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/presets/delete') {
      const body = await readJsonBody(req);
      const ws = resolveAdminWorkspace(url, body);
      try {
        const result = deleteScopedPreset({ scope: body.scope || 'workspace', name: body.name, ws });
        return sendJson(res, 200, {
          success: true,
          workspacePresets: result.workspacePresets,
          globalPresets: result.globalPresets,
          projectPresets: result.projectPresets,
          effectivePresets: result.effectivePresets
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, ...(err.code ? { code: err.code } : {}), error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/presets/test') {
      const body = await readJsonBody(req);
      const ws = resolveAdminWorkspace(url, body);
      try {
        const info = loadPresetsDetailed(ws.projectRoot, ws.id);
        const name = String(body.name || '').trim();
        let entry = null;
        if (body.scope === 'global') entry = info.globalPresets[name];
        else if (body.scope === 'workspace') entry = info.workspacePresets[name];
        else if (body.scope === 'project') entry = info.projectPresets[name];
        else if (name) entry = info.effectivePresets[name];
        if (!entry) return sendJson(res, 404, { success: false, error: `Unknown preset: ${name || '(empty)'}` });
        if (!ws.projectRoot) return sendJson(res, 400, { success: false, error: NO_ACTIVE_FOLDER_ERROR });
        const spec = normalizePresetSpec(entry);
        let effCwd = null;
        if (spec.cwd) {
          effCwd = ws.pathGuard.resolveInProject(spec.cwd);
          const st = await fs.promises.stat(effCwd).catch(() => null);
          if (!st || !st.isDirectory()) {
            return sendJson(res, 400, { success: false, error: `Working directory not found: ${spec.cwd}` });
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
        return sendJson(res, 200, {
          success: true,
          name,
          exitCode: r.exitCode,
          timedOut: !!r.timedOut,
          output: cleanOut.slice(0, 15000),
          ms
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, error: err.message });
      }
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
      return sendJson(res, 200, {
        success: true,
        ...pState,
        summary: profileManager.getSummary(ws.projectRoot, { replRunningCount: replSessions.length, activeProfileId: ws.profileId }),
        replSessions,
        cliPathStatuses
      });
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
        return sendJson(res, 200, {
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
        return sendJson(res, code, { success: false, error: err.message });
      }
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
        return sendJson(res, 200, {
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
        return sendJson(res, code, { success: false, error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/profiles/delete') {
      const body = await readJsonBody(req);
      const ws = resolveAdminWorkspace(url, body);
      try {
        const result = profileManager.deleteProfile(body.id);
        notifyWorkspacesOfProfileChange(result.deletedId, { mode: 'deleted' });
        pushServerLog('info', 'server', `Deleted profile "${result.deletedId}"${result.fellBackToDefault ? ' (reverted active profile to Default)' : ''}`);
        const replSessions = ws.toolRegistry.cliRunner ? ws.toolRegistry.cliRunner.listReplSessions() : [];
        return sendJson(res, 200, {
          success: true,
          ...result,
          state: { ...profileManager.getState(), activeProfileId: ws.profileId },
          summary: profileManager.getSummary(ws.projectRoot, { replRunningCount: replSessions.length, activeProfileId: ws.profileId }),
          replSessions,
          toolsCount: ws.toolRegistry.toolList().length
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/profiles/reset') {
      const body = await readJsonBody(req);
      const ws = resolveAdminWorkspace(url, body);
      try {
        const result = profileManager.resetBuiltInProfile(body.id);
        notifyWorkspacesOfProfileChange(result.profile.id, { mode: 'reset' });
        pushServerLog('info', 'server', `Reset built-in profile "${result.profile.name}" to factory defaults`);
        const replSessions = ws.toolRegistry.cliRunner ? ws.toolRegistry.cliRunner.listReplSessions() : [];
        return sendJson(res, 200, {
          success: true,
          ...result,
          state: { ...profileManager.getState(), activeProfileId: ws.profileId },
          summary: profileManager.getSummary(ws.projectRoot, { replRunningCount: replSessions.length, activeProfileId: ws.profileId }),
          replSessions,
          toolsCount: ws.toolRegistry.toolList().length
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, error: err.message });
      }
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
        return sendJson(res, 200, {
          success: true,
          ...result,
          state: { ...profileManager.getState(), activeProfileId: ws.profileId },
          summary: profileManager.getSummary(ws.projectRoot, { replRunningCount: replSessions.length, activeProfileId: ws.profileId })
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, error: err.message });
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/cli/repl-logs') {
      const ws = resolveAdminWorkspace(url);
      const key = url.searchParams.get('key') || '';
      const info = ws.toolRegistry.cliRunner && typeof ws.toolRegistry.cliRunner.getReplLogs === 'function'
        ? ws.toolRegistry.cliRunner.getReplLogs(key)
        : null;
      if (!info) return sendJson(res, 404, { success: false, error: 'REPL session not found or already closed' });
      return sendJson(res, 200, { success: true, ...info });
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
        return sendJson(res, 200, {
          success: true,
          stopped,
          replSessions: ws.toolRegistry.cliRunner.listReplSessions()
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/stop-job') {
      const body = await readJsonBody(req);
      const ws = resolveAdminWorkspace(url, body);
      const job = ws.toolRegistry.jobs.get(body.id);
      if (!job) return sendJson(res, 404, { success: false, error: 'Unknown job' });
      job.status = 'stopped';
      ws.toolRegistry.killJob(job);
      ws.toolRegistry.pruneFinishedJobs();
      scheduleDashboardPush('jobs');
      return sendJson(res, 200, { success: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/clear-sessions') {
      const body = await readJsonBody(req);
      const ws = resolveAdminWorkspace(url, body);
      const cleared = ws.clearTrackedSessions();
      scheduleDashboardPush('sessions');
      return sendJson(res, 200, { success: true, cleared });
    }
    if (req.method === 'POST' && url.pathname === '/api/clear-transport-errors') {
      const cleared = transportErrors.length;
      transportErrors.length = 0;
      scheduleDashboardPush('transport');
      return sendJson(res, 200, { success: true, cleared });
    }
    if (req.method === 'POST' && url.pathname === '/api/clear-console') {
      const cleared = serverLogs.length;
      serverLogs.length = 0;
      scheduleDashboardPush('logs');
      return sendJson(res, 200, { success: true, cleared });
    }
    if (req.method === 'POST' && url.pathname === '/api/revoke-oauth') {
      const body = await readJsonBody(req);
      if (body && body.allWorkspaces === true) {
        const { revokedClients, revokedTokens } = oauth.revokeAllOAuthState();
        console.log(`Dashboard: revoked OAuth state across all workspaces (${revokedClients} clients, ${revokedTokens} tokens)`);
        return sendJson(res, 200, { success: true, allWorkspaces: true, revokedClients, revokedTokens });
      }
      const ws = resolveAdminWorkspace(url, body);
      const { revokedClients, revokedTokens } = oauth.revokeWorkspaceOAuthState(ws.id);
      console.log(`Dashboard: revoked OAuth state for workspace "${ws.name}" (${revokedClients} clients, ${revokedTokens} tokens)`);
      return sendJson(res, 200, { success: true, workspaceId: ws.id, revokedClients, revokedTokens });
    }
    if (req.method === 'POST' && url.pathname === '/api/workspaces/create') {
      const body = await readJsonBody(req);
      try {
        const created = workspaceManager.createWorkspace({
          name: body.name,
          primaryRoot: body.path || body.primaryRoot || '',
          profileId: body.profileId,
          readOnly: body.readOnly,
          protectSecrets: body.protectSecrets,
          tunnelMode: body.tunnelMode !== undefined ? body.tunnelMode : 'none',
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
        return sendJson(res, 200, {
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
        return sendJson(res, code, { success: false, error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/workspaces/rename') {
      const body = await readJsonBody(req);
      try {
        const ws = workspaceManager.renameWorkspace(body.workspaceId, body.name);
        return sendJson(res, 200, { success: true, workspaceId: ws.id, name: ws.name });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, error: err.message });
      }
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
        deleteAllWorkspacePresets(ws.id);
        workspaceManager.deleteWorkspace(ws.id);
        await syncActiveTunnels().catch(() => {});
        return sendJson(res, 200, { success: true, deletedId: ws.id });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, ...(err.code ? { code: err.code } : {}), error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/workspaces/reset') {
      const body = await readJsonBody(req);
      try {
        const targetId = String(body.workspaceId || 'default').trim();
        const ws = workspaceManager.getWorkspace(targetId);
        if (!ws) throw new HttpError(404, `Unknown workspace: ${targetId}`);
        oauth.revokeWorkspaceOAuthState(ws.id);
        deleteAllWorkspacePresets(ws.id);
        workspaceManager.resetWorkspace(ws.id);
        await syncActiveTunnels().catch(() => {});
        return sendJson(res, 200, { success: true, workspaceId: ws.id, name: ws.name });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, ...(err.code ? { code: err.code } : {}), error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/workspaces/rotate-token') {
      const body = await readJsonBody(req);
      try {
        const result = workspaceManager.rotateWorkspaceToken(body.workspaceId);
        return sendJson(res, 200, { success: true, ...result });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, error: err.message });
      }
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
        return sendJson(res, 200, { success: true, extraRoots: ws.getExtraRootsWithStatus() });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/workspaces/roots/update') {
      const body = await readJsonBody(req);
      try {
        const ws = resolveAdminWorkspace(url, body);
        workspaceManager.updateExtraRoot(ws.id, body.alias, {
          readOnly: body.readOnly,
          newAlias: body.newAlias
        });
        return sendJson(res, 200, { success: true, extraRoots: ws.getExtraRootsWithStatus() });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/workspaces/roots/remove') {
      const body = await readJsonBody(req);
      try {
        const ws = resolveAdminWorkspace(url, body);
        workspaceManager.removeExtraRoot(ws.id, body.alias);
        return sendJson(res, 200, { success: true, extraRoots: ws.getExtraRootsWithStatus() });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/workspaces/folders/add') {
      const body = await readJsonBody(req);
      try {
        const ws = resolveAdminWorkspace(url, body);
        const added = await workspaceManager.addFolder(ws.id, body.path);
        return sendJson(res, 200, {
          success: true,
          added,
          project: ws.projectRoot,
          extraRoots: ws.getExtraRootsWithStatus(),
          folders: ws.getFoldersList()
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, error: err.message });
      }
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
        return sendJson(res, 200, {
          success: true,
          ...resRem
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/oauth/decide') {
      const { reqId, decision } = await readJsonBody(req);
      if (!reqId || typeof reqId !== 'string' || (decision !== 'approve' && decision !== 'deny')) {
        return sendJson(res, 400, { success: false, error: 'reqId and decision (approve|deny) are required' });
      }
      const outcome = oauth.decidePendingRequest(reqId, decision);
      if (!outcome.ok) {
        return sendJson(res, outcome.status, { success: false, error: outcome.error });
      }
      if (outcome.status === 'denied') {
        console.log(`Dashboard: denied OAuth request from ${outcome.pending.clientName || outcome.pending.redirectHost}`);
        return sendJson(res, 200, { success: true, status: 'denied' });
      }
      console.log(`Dashboard: approved OAuth client ${outcome.client.name || outcome.pending.clientId} (${outcome.pending.redirectHost}, scope: ${outcome.pending.scope || 'mcp'})`);
      return sendJson(res, 200, { success: true, status: 'approved' });
    }
    if (req.method === 'POST' && url.pathname === '/api/keys/add') {
      const { name, token, activate } = await readJsonBody(req);
      const cleanName = String(name || '').trim().slice(0, 60);
      if (!cleanName) return sendJson(res, 400, { success: false, error: 'Key name is required' });
      const cleanToken = String(token || '').trim() || crypto.randomBytes(24).toString('hex');
      if (!VALID_TOKEN_RE.test(cleanToken)) {
        return sendJson(res, 400, { success: false, error: 'Key must be 12–256 URL-safe characters (A-Z, a-z, 0-9, ., _, ~, -)' });
      }
      if (keyStore.keys.length >= MAX_SAVED_KEYS) {
        return sendJson(res, 400, { success: false, error: `Maximum of ${MAX_SAVED_KEYS} saved keys reached` });
      }
      if (keyStore.keys.some(k => safeEqual(k.token, cleanToken))) {
        return sendJson(res, 409, { success: false, error: 'That key value is already stored in your keyring' });
      }
      const entry = {
        id: 'key_' + crypto.randomBytes(6).toString('hex'),
        name: cleanName,
        token: cleanToken,
        createdAt: new Date().toISOString()
      };
      keyStore.keys.push(entry);
      registerRedactSecret(entry.token);
      const shouldActivate = activate !== false;
      if (shouldActivate) {
        keyStore.activeKeyId = entry.id;
        applyRuntimeToken(entry.token, 'saved', entry.id);
      }
      saveKeyStore();
      console.log(`Dashboard: stored master key "${entry.name}"${shouldActivate ? ' (set active)' : ''}`);
      return sendJson(res, 200, { success: true, key: { id: entry.id, name: entry.name, createdAt: entry.createdAt }, active: shouldActivate });
    }
    if (req.method === 'POST' && url.pathname === '/api/keys/select') {
      const { id } = await readJsonBody(req);
      const key = typeof id === 'string' ? keyStore.keys.find(k => k.id === id) : null;
      if (!key) return sendJson(res, 404, { success: false, error: 'Saved key not found' });
      keyStore.activeKeyId = key.id;
      applyRuntimeToken(key.token, 'saved', key.id);
      saveKeyStore();
      console.log(`Dashboard: switched active master key to "${key.name}"`);
      return sendJson(res, 200, { success: true, activeKeyId: key.id, activeKeyName: key.name });
    }
    if (req.method === 'POST' && url.pathname === '/api/keys/delete') {
      const { id } = await readJsonBody(req);
      const idx = typeof id === 'string' ? keyStore.keys.findIndex(k => k.id === id) : -1;
      if (idx < 0) return sendJson(res, 404, { success: false, error: 'Saved key not found' });
      if (keyStore.keys.length <= 1) {
        return sendJson(res, 400, { success: false, error: 'Cannot delete the only saved master key' });
      }
      const key = keyStore.keys[idx];
      if (safeEqual(key.token, TOKEN) || key.id === keyStore.activeKeyId) {
        return sendJson(res, 400, { success: false, error: 'Select another key as active before deleting this key' });
      }
      keyStore.keys.splice(idx, 1);
      saveKeyStore();
      console.log(`Dashboard: deleted saved master key "${key.name}"`);
      return sendJson(res, 200, { success: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/keys/rotate') {
      const body = await readJsonBody(req);
      const stats = rotateMasterToken({
        revokeOAuthAndSessions: body.revokeOAuthAndSessions !== false,
        saveToActiveKey: body.saveToActiveKey !== false,
        ephemeral: false
      });
      return sendJson(res, 200, { success: true, ...stats });
    }
    if (req.method === 'POST' && url.pathname === '/api/revoke-oauth-client') {
      const body = await readJsonBody(req);
      const { clientId } = body;
      if (!clientId || typeof clientId !== 'string') {
        return sendJson(res, 400, { success: false, error: 'clientId is required' });
      }
      const expectedWs = (typeof body.workspaceId === 'string' && body.workspaceId.trim())
        ? body.workspaceId.trim()
        : (url.searchParams.get('ws') || null);
      const revoked = oauth.revokeOAuthClient(clientId, expectedWs);
      if (!revoked) return sendJson(res, 404, { success: false, error: 'OAuth client not found' });
      console.log(`Dashboard: revoked OAuth client ${clientId} (${revoked.client.name || 'Unnamed'}, ${revoked.revokedTokens} tokens)`);
      return sendJson(res, 200, { success: true, clientId, revokedTokens: revoked.revokedTokens });
    }

    // MCP & direct call routes (scoped to activeWs)
    if (req.method === 'POST' && canonicalPath === '/call' && activeWs) {
      const { name, arguments: toolArgs } = await readJsonBody(req);
      const reqAbort = new AbortController();
      const onResClose = () => { if (!res.writableEnded) reqAbort.abort(); };
      res.once('close', onResClose);
      try {
        const resObj = await activeWs.toolRegistry.callToolDetailed(name, toolArgs, undefined, 'Direct', req.headers['user-agent'] || '', req._auth, { signal: reqAbort.signal });
        if (resObj.isError) {
          return sendJson(res, 400, { success: false, result: resObj.text, error: resObj.error || resObj.text });
        }
        return sendJson(res, 200, { success: true, result: resObj.text });
      } catch (err) {
        if (err instanceof ScopeError || err?.statusCode === 403) {
          res.setHeader('WWW-Authenticate', `Bearer error="insufficient_scope", scope="${err.requiredScope || 'mcp'}"`);
          return sendJson(res, 403, { success: false, error: err.message });
        }
        return sendJson(res, 400, { success: false, error: err.message });
      } finally {
        res.removeListener('close', onResClose);
      }
    }
    if (canonicalPath === '/mcp' && activeWs && req.method === 'POST') {
      const raw = await readBody(req);
      let parsed;
      try { parsed = JSON.parse(raw || '{}'); } catch {
        recordTransportError(req, 400, 'JSON-RPC Parse error (-32700)', { bytes: Buffer.byteLength(raw || '') });
        return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
      const messages = Array.isArray(parsed) ? parsed : [parsed];
      if (messages.length > MAX_RPC_BATCH) {
        recordTransportError(req, 400, `JSON-RPC batch too large (${messages.length} > ${MAX_RPC_BATCH})`, { bytes: Buffer.byteLength(raw || '') });
        return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: `JSON-RPC batch too large (limit ${MAX_RPC_BATCH})` } });
      }
      activeWs.pruneIdleSessions();
      const isInit = messages.some(m => m && m.method === 'initialize');
      const headerSessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : '';
      let sessionId = '';
      if (!isInit && headerSessionId) {
        if (!activeWs.mcpSessions.has(headerSessionId) && !activeWs.sseSessions.has(headerSessionId)) {
          recordTransportError(req, 404, 'Unknown or expired Mcp-Session-Id');
          return sendJson(res, 404, {
            jsonrpc: '2.0',
            id: (!Array.isArray(parsed) && parsed && parsed.id !== undefined) ? parsed.id : null,
            error: { code: -32001, message: 'Session not found or expired' }
          });
        }
        sessionId = headerSessionId;
        if (activeWs.mcpSessions.has(sessionId)) activeWs.mcpSessions.get(sessionId).lastActivity = Date.now();
        if (activeWs.sseSessionMeta.has(sessionId)) activeWs.sseSessionMeta.get(sessionId).lastActivity = Date.now();
      }
      const querySseId = url.searchParams.get('sessionId');
      const sseId = querySseId || sessionId;
      if (sseId && activeWs.sseSessionMeta.has(sseId)) activeWs.sseSessionMeta.get(sseId).lastActivity = Date.now();
      const source = querySseId ? 'SSE' : 'MCP';
      const ua = req.headers['user-agent'] || '';

      // If client accepts text/event-stream and RPC runs >2s (or immediately when progressToken is supplied),
      // upgrade to SSE with keep-alive pings / MCP notifications/progress so proxies and clients know the call was received.
      const acceptHdr = String(req.headers.accept || '');
      const canStreamSse = !isInit && !querySseId && acceptHdr.includes('text/event-stream') && messages.some(m => m && m.id !== undefined);
      let streamedSse = false;
      let sseUpgradeTimer = null;
      let ssePingTimer = null;
      const activeProgressTimers = new Set();
      const cleanupSseTimers = () => {
        if (sseUpgradeTimer) { clearTimeout(sseUpgradeTimer); sseUpgradeTimer = null; }
        if (ssePingTimer) { clearInterval(ssePingTimer); ssePingTimer = null; }
        for (const t of activeProgressTimers) clearInterval(t);
        activeProgressTimers.clear();
      };
      const upgradeToSse = () => {
        if (streamedSse || !canStreamSse || res.headersSent || res.writableEnded || res.destroyed) return streamedSse;
        if (sseUpgradeTimer) { clearTimeout(sseUpgradeTimer); sseUpgradeTimer = null; }
        streamedSse = true;
        req._streamedSse = true;
        const sseHeaders = {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no'
        };
        if (sessionId) sseHeaders['Mcp-Session-Id'] = sessionId;
        try {
          res.writeHead(200, sseHeaders);
          res.write(': ping\n\n');
          ssePingTimer = setInterval(() => {
            if (res.writableEnded || res.destroyed) { cleanupSseTimers(); return; }
            try { res.write(': ping\n\n'); } catch { cleanupSseTimers(); }
          }, 15000);
          if (typeof ssePingTimer.unref === 'function') ssePingTimer.unref();
        } catch {}
        return streamedSse;
      };
      const emitSseNotification = (obj) => {
        const frame = `event: message\ndata: ${JSON.stringify(obj)}\n\n`;
        const legacySseRes = querySseId && activeWs.sseSessions.get(querySseId);
        if (legacySseRes) {
          try { legacySseRes.write(frame); } catch {}
        }
        if (streamedSse && !res.writableEnded && !res.destroyed) {
          try { res.write(frame); } catch {}
        }
      };
      const startProgress = (progressToken, toolName) => {
        const hasLegacySse = !!(querySseId && activeWs.sseSessions.get(querySseId));
        if (!canStreamSse && !hasLegacySse) return null;
        if (canStreamSse) upgradeToSse();
        let tick = 0;
        emitSseNotification({
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: { progressToken, progress: tick, message: `Received tools/call: ${toolName}` }
        });
        const iv = setInterval(() => {
          const legacySseRes = hasLegacySse ? activeWs.sseSessions.get(querySseId) : null;
          const closed = hasLegacySse
            ? (!legacySseRes || legacySseRes.writableEnded || legacySseRes.destroyed)
            : (res.writableEnded || res.destroyed);
          if (closed) {
            clearInterval(iv);
            activeProgressTimers.delete(iv);
            return;
          }
          tick += 1;
          emitSseNotification({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: { progressToken, progress: tick, message: `Running ${toolName}...` }
          });
        }, 10000);
        if (typeof iv.unref === 'function') iv.unref();
        activeProgressTimers.add(iv);
        return () => {
          clearInterval(iv);
          activeProgressTimers.delete(iv);
        };
      };
      if (canStreamSse) {
        res.once('close', cleanupSseTimers);
        sseUpgradeTimer = setTimeout(upgradeToSse, 2000);
        if (typeof sseUpgradeTimer.unref === 'function') sseUpgradeTimer.unref();
      }

      const isReadOnlyRpcMsg = (m) => {
        if (!m || typeof m !== 'object') return false;
        if (['ping', 'tools/list', 'prompts/list', 'prompts/get', 'resources/list', 'resources/templates/list', 'resources/read'].includes(m.method)) return true;
        if (m.method === 'tools/call' && m.params && typeof m.params.name === 'string' && READ_ONLY_TOOLS.has(m.params.name)) return true;
        return false;
      };

      const reqAbort = new AbortController();
      const onResClose = () => { if (!res.writableEnded) reqAbort.abort(); };
      res.once('close', onResClose);

      let outs = [];
      try {
        if (messages.length > 1 && messages.every(isReadOnlyRpcMsg)) {
          const results = await Promise.all(messages.map(m => handleRpc(activeWs, m, sseId, source, ua, req._auth, reqAbort.signal, { startProgress })));
          outs = results.filter(Boolean);
        } else {
          for (const m of messages) {
            const out = await handleRpc(activeWs, m, sseId, source, ua, req._auth, reqAbort.signal, { startProgress });
            if (out) outs.push(out);
          }
        }
      } finally {
        res.removeListener('close', onResClose);
        cleanupSseTimers();
        res.removeListener('close', cleanupSseTimers);
      }

      if (isInit && outs.some(o => o && o.result && !o.error)) {
        sessionId = crypto.randomBytes(16).toString('hex');
        activeWs.mcpSessions.set(sessionId, { createdAt: Date.now(), lastActivity: Date.now(), calls: 0 });
        activeWs.logSessionEvent('streamable-http', 'opened', sessionId);
      }
      if (!outs.length) {
        if (streamedSse) { try { res.end(); } catch {} return; }
        res.writeHead(202); return res.end();
      }
      const payload = Array.isArray(parsed) ? outs : outs[0];
      const sseRes = querySseId && activeWs.sseSessions.get(querySseId);
      if (sseRes) { try { sseRes.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`); } catch {} }
      if (streamedSse) {
        try {
          if (!res.writableEnded && !res.destroyed) {
            res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
            res.end();
          }
        } catch {}
        return;
      }
      const body = JSON.stringify(payload);
      const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) };
      if (sessionId) headers['Mcp-Session-Id'] = sessionId;
      res.writeHead(200, headers);
      return res.end(body);
    }
    if (canonicalPath === '/mcp' && activeWs && req.method === 'HEAD') {
      res.writeHead(200);
      return res.end();
    }
    if (canonicalPath === '/mcp' && activeWs && req.method === 'GET') {
      const accept = req.headers.accept || '';
      if (!accept.includes('text/event-stream')) {
        const exposed = activeWs.toolRegistry.toolList(req._auth);
        return sendJson(res, 200, {
          status: 'online',
          service: 'Easy MCP',
          workspaceId: activeWs.id,
          workspaceName: activeWs.name,
          protocolVersion: '2025-03-26',
          toolsCount: exposed.length,
          tools: exposed.map(t => t.name)
        });
      }
      const headerSessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : '';
      if (headerSessionId && !activeWs.mcpSessions.has(headerSessionId) && !activeWs.sseSessions.has(headerSessionId)) {
        recordTransportError(req, 404, 'Unknown or expired Mcp-Session-Id on GET /mcp');
        return sendJson(res, 404, { error: 'Session not found or expired' });
      }
      const reqPublicUrl = getPublicUrlForRequest(req, activeWs.id);
      const base = reqPublicUrl || `http://${req.headers.host || '127.0.0.1:' + listenPort}`;
      const wsPrefix = activeWs.isDefault ? '' : `/w/${activeWs.id}`;
      openSseStream(activeWs, req, res, {
        kind: 'streamable-sse',
        idBytes: 16,
        padProxy: true,
        pingMs: 20000,
        pingEvent: true,
        authCtx: req._auth,
        existingSessionId: headerSessionId,
        endpointOf: (id, tok) => `${base}${wsPrefix}/mcp?sessionId=${id}&token=${tok}`
      });
      return;
    }
    if (canonicalPath === '/mcp' && activeWs && req.method === 'DELETE') {
      const sessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : '';
      if (!sessionId || (!activeWs.mcpSessions.has(sessionId) && !activeWs.sseSessionMeta.has(sessionId) && !activeWs.sseSessions.has(sessionId))) {
        return sendJson(res, 404, { error: 'Session not found' });
      }
      const hadMcp = activeWs.mcpSessions.delete(sessionId);
      const hadSse = activeWs.closeSseSession(sessionId, 'closed');
      if (hadMcp && !hadSse) activeWs.logSessionEvent('streamable-http', 'closed', sessionId);
      res.writeHead(200);
      return res.end();
    }
    if (req.method === 'GET' && canonicalPath === '/sse' && activeWs) {
      const wsPrefix = activeWs.isDefault ? '' : `/w/${activeWs.id}`;
      openSseStream(activeWs, req, res, {
        kind: 'legacy-sse',
        idBytes: 8,
        padProxy: false,
        pingMs: 25000,
        pingEvent: false,
        authCtx: req._auth,
        endpointOf: (id, tok) => `${wsPrefix}/messages?token=${tok}&sessionId=${id}`
      });
      return;
    }
    if (req.method === 'POST' && canonicalPath === '/messages' && activeWs) {
      const sessionId = url.searchParams.get('sessionId');
      const sse = sessionId ? activeWs.sseSessions.get(sessionId) : null;
      if (!sessionId || !sse) {
        return sendJson(res, 404, { error: 'Session not found' });
      }
      const msg = await readJsonBody(req);
      const reqAbort = new AbortController();
      const onResClose = () => { if (!res.writableEnded) reqAbort.abort(); };
      res.once('close', onResClose);
      let out;
      try {
        out = await handleRpc(activeWs, msg, sessionId, 'Legacy SSE', req.headers['user-agent'] || '', req._auth, reqAbort.signal);
      } finally {
        res.removeListener('close', onResClose);
      }
      if (out && !sse.writableEnded && !sse.destroyed) {
        try { sse.write(`event: message\ndata: ${JSON.stringify(out)}\n\n`); } catch {}
      }
      res.writeHead(202);
      return res.end();
    }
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
  bearerFailLimiter.prune();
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
  closeAllDashboardSse();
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
      const noTunnelBoot = !!options.noTunnel || args.includes('--no-tunnel') || env.EASY_MCP_TUNNEL === 'none';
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
