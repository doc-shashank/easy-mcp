#!/usr/bin/env node
/*
 * Easy MCP — server
 *
 * A small, dependency-free MCP server that exposes one local project folder
 * to web AI clients, plus a local-only web dashboard for the human running it.
 *
 * Routes:
 *   MCP / Tool routes (token or OAuth Bearer gated):
 *     POST/GET/DELETE /mcp      Streamable HTTP & SSE MCP transport (also /mcp/<token>)
 *     GET  /sse                 Legacy MCP SSE transport (endpoint event -> /messages)
 *     POST /messages            Legacy MCP SSE transport messages
 *     POST /call                { name, arguments } convenience tool call
 *   OAuth 2.1 routes (discovery + master-token-gated consent):
 *     GET  /.well-known/oauth-authorization-server, /.well-known/openid-configuration
 *     GET  /.well-known/oauth-protected-resource[/*]
 *     POST /oauth/register
 *     GET/POST /oauth/authorize (requires master TOKEN approval)
 *     POST /oauth/token
 *   Local dashboard routes (loopback only + per-process X-Easy-Mcp-Admin):
 *     GET  /, /dashboard        Dashboard HTML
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
 *     POST /api/restart         Soft or hard server restart
 *
 * Auth: Authorization: Bearer <token>, x-easy-mcp-token header, ?token=, or /mcp/<token>.
 * Binds 127.0.0.1 only; remote access goes through the tunnel.
 */
'use strict';

const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync, execFile } = require('child_process');
const os = require('os');
const crypto = require('crypto');
const dns = require('dns');

let VERSION = '0.0.0';
try { VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || VERSION; } catch {}

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

// ---------------------------------------------------------------------------
// Live server/tool shell console ring buffer (surfaced in dashboard drawer)
// ---------------------------------------------------------------------------
const MAX_SERVER_LOGS = 300;
let logSeq = 0;
const serverLogs = []; // { id, ts, level, source, text, callId? }
const REDACT_SECRETS = [];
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
    ...(extra.callId ? { callId: extra.callId } : {})
  });
  if (serverLogs.length > MAX_SERVER_LOGS) serverLogs.splice(0, serverLogs.length - MAX_SERVER_LOGS);
}
const origConsoleLog = console.log.bind(console);
const origConsoleWarn = console.warn.bind(console);
const origConsoleError = console.error.bind(console);
function formatConsoleArgs(parts) {
  return parts.map(p => (typeof p === 'string' ? p : (() => { try { return JSON.stringify(p); } catch { return String(p); } })())).join(' ');
}
console.log = (...parts) => { origConsoleLog(...parts); pushServerLog('info', 'server', formatConsoleArgs(parts)); };
console.warn = (...parts) => { origConsoleWarn(...parts); pushServerLog('warn', 'server', formatConsoleArgs(parts)); };
console.error = (...parts) => { origConsoleError(...parts); pushServerLog('error', 'server', formatConsoleArgs(parts)); };

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
const VALUE_FLAGS = new Set(['--port', '--token']);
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
const rawPort = process.env.EASY_MCP_PORT || argValue('--port', '9494');
const PORT = Number(rawPort);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(`Invalid port: ${rawPort}`);
  process.exit(1);
}
const VALID_TOKEN_RE = /^[A-Za-z0-9._~-]{12,256}$/;
const MAX_SAVED_KEYS = 50;
const easyMcpHome = path.join(os.homedir(), '.easy-mcp');
const configFile = path.join(easyMcpHome, 'config.json');
const pidFile = path.join(easyMcpHome, 'server.pid');
const keysFile = path.join(easyMcpHome, 'keys.json');
const tokenFile = path.join(easyMcpHome, 'token');
function loadConfig() { try { return JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch { return {}; } }
function saveConfig(patch) {
  try {
    fs.mkdirSync(easyMcpHome, { recursive: true, mode: 0o700 });
    const tmp = configFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ ...loadConfig(), ...patch }, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, configFile);
  } catch {}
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

const TOKEN_EXPLICIT_OVERRIDE = process.env.EASY_MCP_TOKEN_EXPLICIT === '1' || !!argValue('--token', '');
let TOKEN = process.env.EASY_MCP_TOKEN || argValue('--token', '');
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
// Per-process secret for the local dashboard control plane (/api/*). Embedded
// in the dashboard HTML, which is only served to loopback requests.
const ADMIN_SECRET = crypto.randomBytes(32).toString('hex');
registerRedactSecret(ADMIN_SECRET);

let INCLUDE_TOKEN_IN_LINK = loadConfig().includeTokenInLink === true;
let CLOUDFLARE_ROTATE_TOKEN = loadConfig().cloudflareRotateToken === true;

function revokeAllOAuthState() {
  const revokedTokens = oauthTokens.size;
  const revokedClients = oauthClients.size;
  oauthTokens.clear();
  oauthClients.clear();
  oauthCodes.clear();
  pendingOAuthRequests.clear();
  saveOAuth();
  return { revokedClients, revokedTokens };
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
    closedSessions = clearTrackedSessions();
    ({ revokedClients, revokedTokens } = revokeAllOAuthState());
  }
  console.log(`Security: master token rotated (${ephemeral ? 'ephemeral' : 'persistent'}; closed ${closedSessions} session(s), revoked ${revokedClients} OAuth client(s) / ${revokedTokens} token(s))`);
  return { closedSessions, revokedClients, revokedTokens };
}
function sha256hex(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && ba.length > 0 && crypto.timingSafeEqual(ba, bb);
}
// Shell is OFF by default. Modern web models reason and search on their own
// cloud VMs; Easy MCP only syncs files. Shell is an opt-in for local test
// runs: --enable-shell at startup, or the dashboard toggle at runtime.
// (--disable-shell is still accepted for compatibility; it is the default.)
let DISABLE_SHELL = !args.includes('--enable-shell') && process.env.EASY_MCP_ENABLE_SHELL !== '1';
let READ_ONLY = args.includes('--read-only') || process.env.EASY_MCP_READ_ONLY === '1';
let SKIP_JAIL = args.includes('--dangerously-skip-jail') || process.env.EASY_MCP_SKIP_JAIL === '1';
let PROTECT_SECRETS = !args.includes('--allow-secrets') && process.env.EASY_MCP_PROTECT_SECRETS !== '0';
let projectRoot = path.resolve(process.env.EASY_MCP_PROJECT || findPositionalArg(args) || process.cwd());
let publicUrl = (process.env.EASY_MCP_PUBLIC_URL || '').replace(/\/+$/, '');

// ---------------------------------------------------------------------------
// Tunnel manager — Cloudflare quick tunnel (default) or Tailscale Funnel
// (persistent link). Mode persists in ~/.easy-mcp/config.json.
// ---------------------------------------------------------------------------
function loadPresets() {
  const raw = loadConfig().presets;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!k || typeof k !== 'string') continue;
    if (Array.isArray(v) && v.length > 0 && v.every(x => typeof x === 'string' && x.length > 0)) {
      out[k] = v;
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
function writePidFile() {
  try {
    fs.mkdirSync(easyMcpHome, { recursive: true, mode: 0o700 });
    const tmp = pidFile + '.tmp.' + process.pid;
    const payload = { serverPid: process.pid, tunnelPid: tunnelProc?.pid || null, port: PORT };
    fs.writeFileSync(tmp, JSON.stringify(payload) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, pidFile);
    if (process.platform !== 'win32') fs.chmodSync(pidFile, 0o600);
  } catch {}
}
function clearPidFile() {
  try {
    const rec = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
    if (rec && rec.serverPid === process.pid) fs.unlinkSync(pidFile);
  } catch {}
}
let tunnelMode = process.env.EASY_MCP_TUNNEL || loadConfig().tunnel || 'cloudflare';
if (!['cloudflare', 'funnel', 'none'].includes(tunnelMode)) tunnelMode = 'cloudflare';
if (!publicUrl && tunnelMode === 'funnel') {
  const cachedHost = String(process.env.EASY_MCP_FUNNEL_HOST || loadConfig().lastFunnelHost || '').trim().replace(/\.$/, '');
  if (cachedHost) publicUrl = 'https://' + cachedHost;
}
let tunnelProc = null;
let tunnelError = '';
let tunnelErrorSeverity = ''; // '' | 'warn' | 'error'
let tunnelGen = 0;
let cloudflaredDownloadPromise = null;

function setTunnelStatus(msg, severity = 'error') {
  tunnelError = msg ? String(msg) : '';
  tunnelErrorSeverity = tunnelError ? (severity === 'warn' ? 'warn' : 'error') : '';
}

function friendlyCloudflareMessage(raw, { exitedAfterReady = false, launchError = false } = {}) {
  const s = String(raw || '');
  if (launchError) return "Couldn't start cloudflared — check Console.";
  if (/cloudflared (download|SHA-256|extract|binary)/i.test(s)) return 'Failed to download cloudflared — check Console.';
  if (/\b429\b|too many requests|rate.?limit/i.test(s)) return 'Cloudflare rate-limited — wait a minute or switch to Tailscale.';
  if (/connection refused/i.test(s) && /127\.0\.0\.1|localhost|origin/i.test(s)) return 'Local server not responding — try Quick Restart.';
  if (/quic|failed to dial.*udp|\budp\b/i.test(s)) return 'Cloudflare blocked by network/VPN — try Tailscale.';
  if (/no such host|network is unreachable|i\/o timeout|dial tcp|no route to host/i.test(s)) return "Can't reach Cloudflare — check internet or firewall.";
  if (exitedAfterReady) return 'Cloudflare tunnel dropped — reconnect for a new link.';
  return 'Cloudflare tunnel error — check Console.';
}

function execFileAsync(file, fargs, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, fargs, opts, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

function cloudflaredPath() {
  return path.join(easyMcpHome, 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
}
function findSystemCloudflared() {
  const pathEnv = process.env.PATH || process.env.Path || '';
  if (!pathEnv) return '';
  const exeName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  // Never execute a binary from CWD or the project folder (prevents Windows CWD hijacking).
  const blockedDirs = [];
  for (const d of [process.cwd(), projectRoot]) {
    try {
      const rp = realpathOrAncestor(path.resolve(d));
      blockedDirs.push(norm(rp));
    } catch {}
  }
  const isBlocked = (dir) => {
    const nd = norm(dir);
    return blockedDirs.some(b => nd === b || nd.startsWith(b.endsWith(path.sep) ? b : b + path.sep));
  };
  const seen = new Set();
  for (const rawEntry of pathEnv.split(path.delimiter)) {
    const entry = rawEntry.trim().replace(/^"|"$/g, '');
    if (!entry || !path.isAbsolute(entry)) continue;
    let dirReal;
    try { dirReal = fs.realpathSync(entry); } catch { continue; }
    const key = norm(dirReal);
    if (seen.has(key) || isBlocked(dirReal)) continue;
    seen.add(key);
    const candidate = path.join(dirReal, exeName);
    try {
      const st = fs.statSync(candidate);
      if (!st.isFile() || st.size <= 100000) continue;
      const binReal = fs.realpathSync(candidate);
      if (isBlocked(path.dirname(binReal))) continue;
      const r = spawnSync(binReal, ['--version'], { shell: false, windowsHide: true, stdio: 'ignore', timeout: 5000 });
      if (r && r.status === 0) return binReal;
    } catch {}
  }
  return '';
}
function fetchTextHttpsGitHub(startUrl, timeoutMs = 15000, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const get = (url, hops) => {
      if (hops > 5) return reject(new Error('Too many redirects'));
      let parsed;
      try { parsed = new URL(url); } catch { return reject(new Error('Invalid URL')); }
      if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') {
        return reject(new Error('Unexpected host in GitHub release lookup'));
      }
      const req = https.get(url, { headers: { 'User-Agent': 'easy-mcp' }, timeout: timeoutMs }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          return get(new URL(res.headers.location, url).toString(), hops + 1);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        const chunks = [];
        let total = 0;
        res.on('data', d => {
          total += d.length;
          if (total > maxBytes) { res.destroy(); return reject(new Error('Release page too large')); }
          chunks.push(d);
        });
        res.on('end', () => resolve({ finalUrl: url, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      });
      req.on('timeout', () => { req.destroy(); reject(new Error('Release page request timed out')); });
      req.on('error', reject);
    };
    get(startUrl, 0);
  });
}
function fetchJsonHttps(url, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'easy-mcp', Accept: 'application/vnd.github+json' }, timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const chunks = [];
      let total = 0;
      res.on('data', d => {
        total += d.length;
        if (total > 2 * 1024 * 1024) { res.destroy(); return reject(new Error('Release metadata too large')); }
        chunks.push(d);
      });
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (e) { reject(e); }
      });
      res.on('error', reject);
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('Metadata request timed out')); });
    req.on('error', reject);
  });
}
function extractCloudflaredSha256(release, assetName) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const asset = assets.find(a => a && a.name === assetName);
  if (asset && typeof asset.digest === 'string') {
    const m = asset.digest.match(/^sha256:([0-9a-f]{64})$/i);
    if (m) return { url: asset.browser_download_url, sha256: m[1].toLowerCase() };
  }
  const body = String(release?.body || '');
  const escaped = assetName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m1 = body.match(new RegExp(escaped + '\\s*[:\\-|\\s]+([0-9a-f]{64})\\b', 'i'));
  const m2 = body.match(new RegExp('\\b([0-9a-f]{64})\\s+[\\*\\s]*' + escaped + '\\b', 'i'));
  const sha = (m1 && m1[1]) || (m2 && m2[1]) || '';
  return { url: asset?.browser_download_url || '', sha256: sha.toLowerCase() };
}
function ensureCloudflared() {
  const bin = cloudflaredPath();
  if (fs.existsSync(bin)) {
    try {
      if (fs.statSync(bin).size > 100000) return Promise.resolve(bin);
      fs.unlinkSync(bin);
    } catch {}
  }
  const sysBin = findSystemCloudflared();
  if (sysBin) {
    pushServerLog('info', 'tunnel', `Using system cloudflared: ${sysBin}`);
    return Promise.resolve(sysBin);
  }
  if (cloudflaredDownloadPromise) return cloudflaredDownloadPromise;
  const name = process.platform === 'win32' ? 'cloudflared-windows-amd64.exe'
    : process.platform === 'darwin' ? (process.arch === 'arm64' ? 'cloudflared-darwin-arm64.tgz' : 'cloudflared-darwin-amd64.tgz')
    : (process.arch === 'arm64' ? 'cloudflared-linux-arm64' : 'cloudflared-linux-amd64');
  fs.mkdirSync(path.dirname(bin), { recursive: true, mode: 0o700 });
  const tmp = bin + '.tmp.' + process.pid;
  const extractDir = tmp + '.dir';

  cloudflaredDownloadPromise = (async () => {
    let downloadUrl = '';
    let expectedSha = '';
    try {
      const release = await fetchJsonHttps('https://api.github.com/repos/cloudflare/cloudflared/releases/latest', 15000);
      const parsed = extractCloudflaredSha256(release, name);
      downloadUrl = parsed.url;
      expectedSha = parsed.sha256;
    } catch (metaErr) {
      pushServerLog('warn', 'tunnel', `GitHub release API unavailable (${metaErr.message}); checking GitHub web release page for checksum...`);
    }
    if (!downloadUrl || !expectedSha) {
      const web = await fetchTextHttpsGitHub('https://github.com/cloudflare/cloudflared/releases/latest', 15000);
      const tagMatch = web.finalUrl.match(/^https:\/\/github\.com\/cloudflare\/cloudflared\/releases\/tag\/([A-Za-z0-9._-]+)$/);
      const parsedWeb = extractCloudflaredSha256({ body: web.body }, name);
      if (tagMatch && parsedWeb.sha256) {
        downloadUrl = `https://github.com/cloudflare/cloudflared/releases/download/${encodeURIComponent(tagMatch[1])}/${name}`;
        expectedSha = parsedWeb.sha256;
      }
    }
    if (!downloadUrl || !expectedSha) {
      throw new Error(`Could not verify SHA-256 checksum for ${name} from Cloudflare GitHub release`);
    }
    pushServerLog('info', 'tunnel', `Downloading ${name}...`);
    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        if (err) {
          try { fs.unlinkSync(tmp); } catch {}
          try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch {}
          return reject(err);
        }
        resolve();
      };
      const get = (url, hops) => {
        if (hops > 5) return done(new Error('cloudflared download: too many redirects'));
        if (!/^https:\/\//.test(url)) return done(new Error('cloudflared download: non-HTTPS URL blocked'));
        const req = https.get(url, { headers: { 'User-Agent': 'easy-mcp' }, timeout: 60000 }, (res) => {
          if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
            res.resume();
            return get(new URL(res.headers.location, url).toString(), hops + 1);
          }
          if (res.statusCode !== 200) {
            res.resume();
            return done(new Error('cloudflared download failed: HTTP ' + res.statusCode));
          }
          const hash = crypto.createHash('sha256');
          const out = fs.createWriteStream(tmp, { mode: 0o600 });
          let writeFinished = false;
          res.on('data', chunk => hash.update(chunk));
          res.pipe(out);
          out.on('finish', () => { writeFinished = true; });
          // Wait for 'close' (not 'finish') so the OS file handle is fully released
          // before renaming on Windows, and retry briefly on AV/Defender EBUSY/EPERM.
          out.on('close', () => {
            if (!writeFinished || settled) return;
            const actualSha = hash.digest('hex').toLowerCase();
            if (!expectedSha || !safeEqual(actualSha, expectedSha)) {
              return done(new Error(`cloudflared SHA-256 mismatch (expected ${expectedSha.slice(0, 12)}…, got ${actualSha.slice(0, 12)}…)`));
            }
            const finalize = (attemptsLeft) => {
              try {
                if (name.endsWith('.tgz')) {
                  fs.mkdirSync(extractDir, { recursive: true, mode: 0o700 });
                  const r = spawnSync('tar', ['-xzf', tmp, '-C', extractDir], { stdio: 'ignore' });
                  if (r.status !== 0) return done(new Error('cloudflared extract failed'));
                  const extracted = path.join(extractDir, 'cloudflared');
                  if (!fs.existsSync(extracted)) return done(new Error('cloudflared binary missing in archive'));
                  if (process.platform !== 'win32') fs.chmodSync(extracted, 0o755);
                  fs.renameSync(extracted, bin);
                  try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch {}
                  try { fs.unlinkSync(tmp); } catch {}
                } else {
                  if (process.platform !== 'win32') fs.chmodSync(tmp, 0o755);
                  fs.renameSync(tmp, bin);
                }
                pushServerLog('ok', 'tunnel', `cloudflared ready (${bin})`);
                done();
              } catch (e) {
                if (attemptsLeft > 0 && (e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES')) {
                  return setTimeout(() => finalize(attemptsLeft - 1), 250);
                }
                done(e);
              }
            };
            finalize(8);
          });
          out.on('error', done);
          res.on('error', done);
        });
        req.on('timeout', () => { req.destroy(); done(new Error('cloudflared download timed out')); });
        req.on('error', done);
      };
      get(downloadUrl, 0);
    });
    return bin;
  })().finally(() => { cloudflaredDownloadPromise = null; });

  return cloudflaredDownloadPromise;
}

function stopTunnel() {
  tunnelGen++;
  const proc = tunnelProc;
  tunnelProc = null;
  if (proc) {
    try {
      if (process.platform === 'win32' && proc.pid) {
        execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => {});
      } else {
        proc.kill();
      }
    } catch {}
  }
  writePidFile();
  // Note: On normal process exit, Funnel is left ON in tailscaled so the
  // persistent link survives restarts; switching away from Funnel via
  // setTunnel() actively disables it.
  publicUrl = '';
}

async function startTunnel(mode) {
  const gen = ++tunnelGen;
  setTunnelStatus('', '');
  if (mode === 'none') {
    tunnelMode = 'none';
    if (tokenSource === 'ephemeral' && !TOKEN_EXPLICIT_OVERRIDE) restorePersistentToken();
    pushServerLog('info', 'tunnel', 'Tunnel disabled (--no-tunnel / local only)');
    return;
  }
  if (mode === 'funnel') {
    tunnelMode = 'funnel';
    if (tokenSource === 'ephemeral' && !TOKEN_EXPLICIT_OVERRIDE) restorePersistentToken();
    pushServerLog('info', 'tunnel', `Configuring Tailscale Funnel for 127.0.0.1:${PORT}...`);
    let funnelStartErr = '';
    try {
      await execFileAsync('tailscale', ['funnel', '--bg', String(PORT)], { timeout: 20000, windowsHide: true });
    } catch (err) {
      funnelStartErr = String(err.stderr || err.stdout || err.message || '').trim().split(/\r?\n/)[0];
      pushServerLog('warn', 'tunnel', `tailscale funnel --bg ${PORT} failed: ${funnelStartErr}`);
      origConsoleWarn(`Tailscale Funnel warning: ${funnelStartErr}`);
    }
    if (gen !== tunnelGen) return;
    let dnsName = '';
    try {
      const { stdout } = await execFileAsync('tailscale', ['status', '--json'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
      dnsName = JSON.parse(stdout || '{}').Self?.DNSName?.replace(/\.$/, '') || '';
    } catch {}
    if (gen !== tunnelGen) return;
    dnsName = dnsName || process.env.EASY_MCP_FUNNEL_HOST || '';
    if (!dnsName) {
      const msg = funnelStartErr
        ? `Tailscale Funnel failed: ${funnelStartErr}`
        : 'Tailscale not found or not signed in. Install: https://tailscale.com/download';
      setTunnelStatus(msg, 'error');
      pushServerLog('error', 'tunnel', msg);
      origConsoleError(msg);
      return;
    }
    publicUrl = 'https://' + dnsName;
    saveConfig({ lastFunnelHost: dnsName });
    if (funnelStartErr) {
      setTunnelStatus(`Tailscale Funnel warning: ${funnelStartErr}`, 'warn');
    }
    pushServerLog('ok', 'tunnel', `Tailscale Funnel ready: ${publicUrl}`);
    console.log(`MCP link:  ${publicUrl}/mcp${INCLUDE_TOKEN_IN_LINK && TOKEN ? '/' + TOKEN : ''}`);
    return;
  }
  // cloudflare
  tunnelMode = 'cloudflare';
  if (CLOUDFLARE_ROTATE_TOKEN && !TOKEN_EXPLICIT_OVERRIDE) {
    rotateMasterToken({ revokeOAuthAndSessions: false, saveToActiveKey: false, ephemeral: true });
    pushServerLog('info', 'tunnel', 'Generated fresh ephemeral master token for Cloudflare tunnel');
  } else if (tokenSource === 'ephemeral' && !TOKEN_EXPLICIT_OVERRIDE) {
    restorePersistentToken();
  }
  pushServerLog('info', 'tunnel', `Starting Cloudflare quick tunnel to 127.0.0.1:${PORT}...`);
  const bin = await ensureCloudflared();
  if (gen !== tunnelGen) return;
  const proc = spawn(bin, ['tunnel', '--url', `http://127.0.0.1:${PORT}`], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  tunnelProc = proc;
  writePidFile();
  let outputBuf = '';
  let lastErrLine = '';
  const onData = (d) => {
    if (gen !== tunnelGen || tunnelProc !== proc) return;
    const chunk = String(d);
    outputBuf = (outputBuf + chunk).slice(-16384);
    for (const rawLine of chunk.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/Registered tunnel connection/i.test(line)) {
        if (tunnelErrorSeverity === 'warn') setTunnelStatus('', '');
      }
      if (/\b(ERR|WRN|error|failed|unable)\b/i.test(line)) {
        lastErrLine = line.slice(0, 260);
        pushServerLog(/\b(ERR|error|failed)\b/i.test(line) ? 'error' : 'warn', 'tunnel', `[cloudflared] ${lastErrLine}`);
        if (publicUrl) {
          if (/connection refused/i.test(line) && /127\.0\.0\.1|localhost|origin/i.test(line)) {
            setTunnelStatus('Local server not responding — try Quick Restart.', 'error');
          } else if (/unregistered|connection reset|context canceled|EOF|broken pipe|retrying|failed to serve quic/i.test(line)) {
            setTunnelStatus('Cloudflare reconnecting — active sessions may briefly drop.', 'warn');
          }
        }
      }
    }
    if (!publicUrl) {
      const m = outputBuf.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/);
      if (m) {
        publicUrl = m[0];
        if (tunnelErrorSeverity === 'warn') setTunnelStatus('', '');
        pushServerLog('ok', 'tunnel', `Cloudflare tunnel ready: ${publicUrl}`);
        console.log(`MCP link:  ${publicUrl}/mcp${INCLUDE_TOKEN_IN_LINK && TOKEN ? '/' + TOKEN : ''}`);
      }
    }
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  proc.on('error', (err) => {
    if (gen !== tunnelGen || tunnelProc !== proc) return;
    tunnelProc = null;
    writePidFile();
    const rawMsg = `Cloudflare tunnel failed to launch: ${err.message}`;
    setTunnelStatus(friendlyCloudflareMessage(err.message, { launchError: true }), 'error');
    pushServerLog('error', 'tunnel', rawMsg);
    origConsoleError(rawMsg);
  });
  proc.on('exit', (code, signal) => {
    if (gen !== tunnelGen || tunnelProc !== proc) return;
    tunnelProc = null;
    writePidFile();
    if (!publicUrl) {
      const rawMsg = lastErrLine
        ? `Cloudflare tunnel exited (${code ?? signal}): ${lastErrLine}`
        : `Cloudflare tunnel failed to start (exit ${code ?? signal}, no internet route?)`;
      setTunnelStatus(friendlyCloudflareMessage(lastErrLine || rawMsg), 'error');
      pushServerLog('error', 'tunnel', rawMsg);
      origConsoleError(rawMsg);
    } else {
      publicUrl = '';
      setTunnelStatus(friendlyCloudflareMessage(lastErrLine, { exitedAfterReady: true }), 'error');
      pushServerLog('warn', 'tunnel', `Cloudflare tunnel exited (code ${code ?? signal})`);
    }
  });
}

async function disableTailscaleFunnel() {
  try {
    await execFileAsync('tailscale', ['funnel', '--https=443', 'off'], { timeout: 15000, windowsHide: true });
    return '';
  } catch {
    try {
      await execFileAsync('tailscale', ['funnel', 'off'], { timeout: 15000, windowsHide: true });
      return '';
    } catch {
      const msg = `Could not disable Tailscale Funnel automatically — port ${PORT} may still be publicly routed. Run "tailscale funnel off" manually.`;
      console.warn(msg);
      return msg;
    }
  }
}

async function setTunnel(mode) {
  if (!['cloudflare', 'funnel', 'none'].includes(mode)) throw new Error('Unknown tunnel mode: ' + mode);
  const prevMode = tunnelMode;
  stopTunnel();
  let funnelOffWarning = '';
  if (prevMode === 'funnel' && mode !== 'funnel') {
    funnelOffWarning = await disableTailscaleFunnel();
  }
  saveConfig({ tunnel: mode });
  await startTunnel(mode);
  if (funnelOffWarning && !tunnelError) setTunnelStatus(funnelOffWarning, 'warn');
}
let startedAt = Date.now();
const recentFile = path.join(easyMcpHome, 'recent-projects.json');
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
const recentProjects = [...new Set([projectRoot, ...loadRecents()])].slice(0, 12);

// ---------------------------------------------------------------------------
// Stats / activity
// ---------------------------------------------------------------------------

let totalCalls = 0;
let totalErrors = 0;
let callSeq = 0;
const recentCalls = []; // { id, ts, tool, ok, ms, args, summary, meta, error, sessionId }
const inFlightCalls = new Map(); // id -> { id, ts, startedAt, tool, summary, args, sessionId, source, ua }
const transportErrors = []; // { ts, method, path, status, message, bytes, host, ua }

// In-memory snapshot ring buffer for 1-click Undo / Revert in the Call Detail Drawer.
const MAX_SNAPSHOTS = 30;
const MAX_SNAPSHOT_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_SINGLE_SNAPSHOT_BYTES = 5 * 1024 * 1024;
const callSnapshots = new Map(); // callId -> { callId, ts, tool, projectRoot, totalBytes, reverted, revertedAt, unavailableReason, entries }

function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function snapshotTotalBytes() {
  let sum = 0;
  for (const s of callSnapshots.values()) sum += s.totalBytes || 0;
  return sum;
}
function pruneCallSnapshots() {
  while (callSnapshots.size > MAX_SNAPSHOTS || snapshotTotalBytes() > MAX_SNAPSHOT_TOTAL_BYTES) {
    const oldestKey = callSnapshots.keys().next().value;
    if (oldestKey === undefined) break;
    callSnapshots.delete(oldestKey);
  }
}
function recordCallSnapshot(callId, tool, entries, unavailableReason = '') {
  if (!callId) return;
  const list = Array.isArray(entries) ? entries : [];
  let bytes = 0;
  for (const e of list) {
    if (e && Buffer.isBuffer(e.prevBuf)) bytes += e.prevBuf.length;
    if (e && Buffer.isBuffer(e.dstPrevBuf)) bytes += e.dstPrevBuf.length;
  }
  if (!unavailableReason && bytes > MAX_SNAPSHOT_TOTAL_BYTES) {
    unavailableReason = `Snapshot skipped (${formatBytesShort(bytes)} exceeds ${formatBytesShort(MAX_SNAPSHOT_TOTAL_BYTES)} ring buffer limit)`;
  }
  callSnapshots.set(callId, {
    callId,
    ts: new Date().toISOString(),
    tool,
    projectRoot,
    totalBytes: unavailableReason ? 0 : bytes,
    reverted: false,
    revertedAt: null,
    unavailableReason: unavailableReason || '',
    entries: unavailableReason ? [] : list
  });
  pruneCallSnapshots();
}
function getSnapshotMeta(callId) {
  const s = callSnapshots.get(callId);
  if (!s) return { canRevert: false, reverted: false, revertedAt: null, revertNote: '' };
  return {
    canRevert: !s.reverted && Array.isArray(s.entries) && s.entries.length > 0 && !s.unavailableReason,
    reverted: !!s.reverted,
    revertedAt: s.revertedAt || null,
    revertNote: s.unavailableReason || ''
  };
}
function revertCallSnapshot(callId, force = false) {
  const snap = callSnapshots.get(callId);
  if (!snap) throw new HttpError(404, 'No snapshot available for this call (it may have been evicted or is read-only)');
  if (snap.reverted) throw new HttpError(400, `Call #${callId} was already reverted at ${snap.revertedAt}`);
  if (snap.unavailableReason || !snap.entries || !snap.entries.length) {
    throw new HttpError(400, snap.unavailableReason || 'Snapshot is not revertible');
  }
  if (snap.projectRoot !== projectRoot) {
    throw new HttpError(400, `Cannot revert call #${callId}: active project folder changed (was "${snap.projectRoot}")`);
  }

  // Re-validate every target path against jail & git-internal guards
  for (const e of snap.entries) {
    if (e.kind === 'file') {
      resolveInProject(e.abs);
      assertNotGitInternal(e.abs);
    } else if (e.kind === 'move') {
      resolveInProject(e.srcAbs);
      resolveInProject(e.dstAbs);
      assertNotGitInternal(e.srcAbs);
      assertNotGitInternal(e.dstAbs);
    }
  }

  // Conflict detection: verify file(s) on disk match the post-call state unless force === true
  if (!force) {
    const conflicts = [];
    for (const e of snap.entries) {
      if (e.kind === 'file') {
        const existsNow = fs.existsSync(e.abs);
        if (e.postHash === null) {
          // Call deleted this file; conflict if something recreated it
          if (existsNow) conflicts.push(e.rel);
        } else {
          if (!existsNow) {
            conflicts.push(e.rel);
          } else {
            try {
              const curHash = sha256Buf(fs.readFileSync(e.abs));
              if (curHash !== e.postHash) conflicts.push(e.rel);
            } catch {
              conflicts.push(e.rel);
            }
          }
        }
      } else if (e.kind === 'move') {
        if (!fs.existsSync(e.dstAbs) || fs.existsSync(e.srcAbs)) {
          conflicts.push(`${e.srcRel} → ${e.dstRel}`);
        } else if (e.postHash) {
          try {
            const curHash = sha256Buf(fs.readFileSync(e.dstAbs));
            if (curHash !== e.postHash) conflicts.push(e.dstRel);
          } catch {
            conflicts.push(e.dstRel);
          }
        }
      }
    }
    if (conflicts.length) {
      const err = new HttpError(409, `File(s) modified after call #${callId}: ${conflicts.join(', ')}. Force revert?`);
      err.conflict = true;
      throw err;
    }
  }

  // Apply revert in reverse order
  const revertedPaths = [];
  for (let i = snap.entries.length - 1; i >= 0; i--) {
    const e = snap.entries[i];
    if (e.kind === 'file') {
      if (e.existed) {
        fs.mkdirSync(path.dirname(e.abs), { recursive: true });
        fs.writeFileSync(e.abs, e.prevBuf);
        revertedPaths.push(`restored ${e.rel}`);
      } else {
        if (fs.existsSync(e.abs)) {
          fs.unlinkSync(e.abs);
          revertedPaths.push(`removed ${e.rel}`);
        } else {
          revertedPaths.push(`${e.rel} (already absent)`);
        }
      }
    } else if (e.kind === 'move') {
      if (fs.existsSync(e.dstAbs)) {
        fs.mkdirSync(path.dirname(e.srcAbs), { recursive: true });
        fs.renameSync(e.dstAbs, e.srcAbs);
      }
      if (e.dstExisted && Buffer.isBuffer(e.dstPrevBuf)) {
        fs.mkdirSync(path.dirname(e.dstAbs), { recursive: true });
        fs.writeFileSync(e.dstAbs, e.dstPrevBuf);
      }
      revertedPaths.push(`moved back ${e.dstRel} → ${e.srcRel}`);
    }
  }

  snap.reverted = true;
  snap.revertedAt = new Date().toISOString();
  pushServerLog('warn', 'server', `Reverted call #${callId} (${snap.tool}${force ? ', forced' : ''}): ${revertedPaths.join(', ')}`, { callId });
  return { callId, revertedAt: snap.revertedAt, details: revertedPaths };
}

function recordTransportError(req, status, message, extra = {}) {
  let cleanPath = '';
  try {
    const rawUrl = String(req?.url || '');
    cleanPath = rawUrl.split('?')[0].replace(/^(\/mcp)\/[^/]+$/, '$1/<token>');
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

function formatBytesShort(n) {
  const b = Number(n) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

function formatCallSummary(tool, toolArgs, meta) {
  const a = (toolArgs && typeof toolArgs === 'object') ? toolArgs : {};
  const m = (meta && typeof meta === 'object') ? meta : {};
  switch (tool) {
    case 'read_file': {
      const p = m.path || a.path || '(unknown)';
      if (m.ranged || a.start_line !== undefined || a.end_line !== undefined) {
        const s = m.startLine ?? a.start_line ?? 1;
        const e = m.endLine ?? a.end_line ?? m.totalLines ?? 'end';
        return `Read: ${p} (lines ${s}–${e})`;
      }
      return m.totalLines != null ? `Read: ${p} (${m.totalLines} lines)` : `Read: ${p}`;
    }
    case 'read_files': {
      const list = Array.isArray(m.paths)
        ? m.paths
        : (Array.isArray(a.ranges)
          ? a.ranges.map(r => r?.path).filter(Boolean)
          : (Array.isArray(a.paths) ? a.paths : []));
      const preview = list.slice(0, 3).join(', ') + (list.length > 3 ? ` +${list.length - 3} more` : '');
      return `Read ${list.length} file${list.length === 1 ? '' : 's'}${preview ? ': ' + preview : ''}`;
    }
    case 'file_outline': {
      const p = m.path || a.path || '(unknown)';
      return m.symbolCount != null ? `Outline: ${p} (${m.symbolCount} symbol${m.symbolCount === 1 ? '' : 's'})` : `Outline: ${p}`;
    }
    case 'write_file': {
      const p = m.path || a.path || '(unknown)';
      const verb = m.created === true ? 'Created' : 'Wrote';
      if (m.lines != null && m.bytes != null) {
        return `${verb}: ${p} (${m.lines} lines · ${formatBytesShort(m.bytes)})`;
      }
      return `${verb}: ${p}`;
    }
    case 'write_files': {
      const list = Array.isArray(m.files)
        ? m.files.map(x => x.path)
        : (Array.isArray(a.files) ? a.files.map(x => x?.path).filter(Boolean) : []);
      const preview = list.slice(0, 3).join(', ') + (list.length > 3 ? ` +${list.length - 3} more` : '');
      return `Wrote ${list.length} file${list.length === 1 ? '' : 's'}${preview ? ': ' + preview : ''}`;
    }
    case 'edit_file': {
      const p = m.path || a.path || '(unknown)';
      if (Array.isArray(m.edits) && m.edits.length === 1) {
        const e = m.edits[0];
        if (e.mode === 'insert-after') return `Inserted in ${p} (after line ${e.afterLine})`;
        if (e.occurrences > 1) return `Edited: ${p} (${e.occurrences} replacements)`;
        return `Edited: ${p} (lines ${e.startLine}–${e.endLine})`;
      }
      if (Array.isArray(m.edits) && m.edits.length > 1) {
        return `Edited: ${p} (${m.edits.length} edits)`;
      }
      const n = Array.isArray(a.edits) ? a.edits.length : 1;
      return n > 1 ? `Edited: ${p} (${n} edits)` : `Edited: ${p}`;
    }
    case 'delete_file':
      return `Deleted: ${m.path || a.path || '(unknown)'}`;
    case 'move_file':
      return `Moved: ${m.from || a.from || '?'} → ${m.to || a.to || '?'}`;
    case 'create_directory':
      return `Created folder: ${m.path || a.path || '(unknown)'}`;
    case 'list_directory': {
      const p = m.path || a.path || '.';
      const d = m.depth || a.depth;
      const dirDisp = p === '.' ? './' : (p.endsWith('/') ? p : p + '/');
      return `Listed folder: ${dirDisp}${d && d > 1 ? ` (depth ${d})` : ''}`;
    }
    case 'search_files': {
      const q = String(m.query ?? a.query ?? '').slice(0, 60);
      const p = m.path || a.path || '.';
      const cnt = m.matchCount != null ? ` (${m.matchCount} match${m.matchCount === 1 ? '' : 'es'})` : '';
      return `Searched: "${q}" in ${p}${cnt}`;
    }
    case 'find_files': {
      const pat = String(m.pattern ?? a.pattern ?? '').slice(0, 60);
      const p = m.path || a.path || '.';
      const cnt = m.matchCount != null ? ` (${m.matchCount} match${m.matchCount === 1 ? '' : 'es'})` : '';
      return `Found files: ${pat} in ${p}${cnt}`;
    }
    case 'get_file_info':
      return `File info: ${m.path || a.path || '(unknown)'}`;
    case 'execute_command': {
      const cmd = String(m.command ?? a.command ?? '').slice(0, 80);
      const ex = m.exitCode != null ? ` (exit ${m.exitCode})` : '';
      return `Ran command: ${cmd}${ex}`;
    }
    case 'start_job': {
      const cmd = String(m.command ?? a.command ?? '').slice(0, 80);
      return `Started job: ${cmd}${m.id ? ` (${m.id})` : ''}`;
    }
    case 'stop_job':
      return `Stopped: ${m.id || a.id || '(unknown)'}`;
    case 'job_status':
      return `Job status: ${m.id || a.id || '(unknown)'}${m.status ? ` (${m.status})` : ''}`;
    case 'list_jobs':
      return `Listed jobs${m.count != null ? ` (${m.count})` : ''}`;
    case 'git_status':
      return 'Git status';
    case 'git_diff': {
      const p = m.path || a.path || '';
      const flags = [((m.staged ?? a.staged) ? 'staged' : ''), ((m.stat_only ?? a.stat_only) ? 'stat' : '')].filter(Boolean);
      return `Git diff${p ? ': ' + p : ''}${flags.length ? ` (${flags.join(', ')})` : ''}`;
    }
    case 'git_log': {
      const p = m.path || a.path || '';
      const lim = m.limit || a.limit;
      return `Git log${p ? ': ' + p : ''}${lim ? ` (last ${lim})` : ''}`;
    }
    case 'git_show': {
      const ref = m.ref || a.ref || 'HEAD';
      return `Git show: ${ref}${(m.patch ?? a.patch) ? ' (patch)' : ''}`;
    }
    case 'git_branches':
      return 'Git branches';
    case 'project_summary':
      return `Project summary${m.fileCount != null ? ` (${m.fileCount} files)` : ''}`;
    case 'fetch_url': {
      const raw = String(m.url || a.url || '');
      let disp = raw;
      try { const u = new URL(raw); disp = u.host + (u.pathname === '/' ? '' : u.pathname); } catch {}
      return `Fetched URL: ${disp.slice(0, 90)}`;
    }
    case 'run_preset': {
      const name = m.name || a.name || '(unknown)';
      const ex = m.exitCode != null ? ` (exit ${m.exitCode})` : '';
      return `Ran preset: ${name}${ex}`;
    }
    case 'get_current_project':
      return 'Get current project';
    case 'set_project':
      return `Switched project: ${m.project || a.path || ''}`;
    default:
      return String(tool || 'tool');
  }
}

function recordCall(tool, ok, ms, extra = {}) {
  totalCalls++;
  if (!ok) totalErrors++;
  let args = '';
  try { args = JSON.stringify(extra.args ?? {}); } catch { args = String(extra.args); }
  const fullArgs = args.slice(0, 20000);
  const fullError = extra.error ? String(extra.error).slice(0, 20000) : '';
  const summary = extra.summary || formatCallSummary(tool, extra.args, extra.meta);
  const callId = extra.id || ++callSeq;
  recentCalls.unshift({
    id: callId,
    ts: extra.ts || new Date().toISOString(),
    tool,
    ok,
    ms,
    summary: String(summary || '').slice(0, 300),
    meta: extra.meta || null,
    args: fullArgs.slice(0, 400),
    error: fullError.slice(0, 600),
    argsFull: fullArgs,
    errorFull: fullError,
    sessionId: extra.sessionId ? String(extra.sessionId).slice(0, 8) : '',
    source: extra.source || 'MCP',
    ua: String(extra.userAgent || '').slice(0, 200)
  });
  if (recentCalls.length > 150) recentCalls.length = 150;
  const logText = ok
    ? `$ ${tool} — ${String(summary || tool).slice(0, 220)} (${ms} ms)`
    : `$ ${tool} — FAILED (${ms} ms): ${fullError.split(/\r?\n/)[0].slice(0, 240)}`;
  pushServerLog(ok ? 'ok' : 'error', 'tool', logText, { callId });
  noteSessionActivity(extra.sessionId);
}

// ---------------------------------------------------------------------------
// Path jail
// ---------------------------------------------------------------------------

function realpathOrAncestor(abs) {
  let cur = abs;
  for (;;) {
    try { return fs.realpathSync(cur); } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) return cur;
    cur = parent;
  }
}

// Resolves symlinks along every path component — including dangling symlinks
// whose targets do not exist yet — so a symlink inside the project cannot
// smuggle writes outside the folder jail.
function resolveCanonicalPath(absPath) {
  try { return fs.realpathSync(absPath); } catch {}
  let parsed = path.parse(absPath);
  let cur = parsed.root;
  let queue = absPath.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
  let hops = 0;
  while (queue.length > 0) {
    const seg = queue.shift();
    const next = path.join(cur, seg);
    let st;
    try {
      st = fs.lstatSync(next);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        return path.join(next, ...queue);
      }
      cur = next;
      continue;
    }
    if (st.isSymbolicLink()) {
      if (++hops > 40) throw new Error('Too many levels of symbolic links');
      const target = fs.readlinkSync(next);
      const resolved = path.resolve(cur, target);
      parsed = path.parse(resolved);
      cur = parsed.root;
      const rSegs = resolved.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
      queue = [...rSegs, ...queue];
    } else if (process.platform === 'win32' && typeof fs.realpathSync.native === 'function') {
      try { cur = fs.realpathSync.native(next); } catch { cur = next; }
    } else {
      cur = next;
    }
  }
  return cur;
}

function isOutsideRoot(root, target) {
  const rel = process.platform === 'win32'
    ? path.relative(root.toLowerCase(), target.toLowerCase())
    : path.relative(root, target);
  return rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel);
}

function assertSafeWin32Path(candidate, raw) {
  if (process.platform !== 'win32') return;
  const afterRoot = candidate.slice(path.parse(candidate).root.length);
  if (afterRoot.includes(':')) {
    throw new Error('Invalid path: alternate data streams are not allowed');
  }
  const rawSegs = raw.replace(/^[a-zA-Z]:/, '').split(/[\\/]+/).filter(Boolean);
  for (const seg of rawSegs) {
    if (seg !== '.' && seg !== '..' && /[. ]+$/.test(seg)) {
      throw new Error('Invalid path: trailing dots or spaces are not allowed on Windows');
    }
  }
}

function resolveInProject(p) {
  const raw = String(p || '.');
  if (raw.includes('\0')) throw new Error('Invalid path');
  if (SKIP_JAIL) return path.resolve(projectRoot, raw); // --dangerously-skip-jail: any path on the machine
  const root = realpathOrAncestor(projectRoot);
  // Resolve relative paths against canonical root (fixes symlinked projectRoot
  // such as /tmp -> /private/tmp on macOS or junctions on Windows).
  const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
  assertSafeWin32Path(candidate, raw);
  const canonical = resolveCanonicalPath(candidate);
  if (isOutsideRoot(root, canonical)) {
    throw new Error(`Path escapes project folder: ${p}`);
  }
  return canonical;
}

// When the shell is disabled, writes into .git internals could smuggle command
// execution back in through git itself (config keys, hooks, attributes, gitdir).
// Block .git and any file inside it (case-insensitively, normalizing Windows
// trailing dots/spaces and ADS) plus .gitmodules/.gitattributes.
function assertNotGitInternal(abs) {
  if (!DISABLE_SHELL) return;
  const root = realpathOrAncestor(projectRoot);
  const canonical = resolveCanonicalPath(abs);
  const rel = path.relative(root, canonical).split(path.sep).join('/');
  const segments = rel.split('/').filter(Boolean);
  for (const seg of segments) {
    if (process.platform === 'win32' && seg.includes(':')) {
      throw new Error('Writing git internals is blocked while the shell is disabled');
    }
    const norm = seg.split(':')[0].toLowerCase().replace(/[. ]+$/, '');
    if (norm === '.git' || norm === '.gitmodules' || norm === '.gitattributes') {
      throw new Error('Writing git internals is blocked while the shell is disabled');
    }
  }
}

// Sensitive file / .env Secret Guard (ON by default; --allow-secrets or dashboard toggle to override).
const SAFE_SECRET_ALLOWLIST = new Set([
  '.env.example', '.env.sample', '.env.template', '.env.dist', '.env.defaults', '.env.schema'
]);
const SENSITIVE_EXTS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.kdbx']);
const SENSITIVE_BASENAMES = new Set([
  'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa',
  '.npmrc', '.pypirc', '.netrc', '.htpasswd', '.pgpass',
  'master.key', 'credentials.yml.enc'
]);

function isSensitivePath(abs) {
  const root = realpathOrAncestor(projectRoot);
  const canonical = resolveCanonicalPath(abs);
  const relRaw = path.relative(root, canonical).split(path.sep).join('/');
  const segs = relRaw.split('/').filter(Boolean).map(s => s.split(':')[0].toLowerCase().replace(/[. ]+$/, ''));
  if (!segs.length) return false;
  const base = segs[segs.length - 1];
  // Safe allowlist: templates and public keys are never blocked
  if (SAFE_SECRET_ALLOWLIST.has(base) || base.endsWith('.pub')) return false;
  // Subpaths: .ssh/... or .aws/credentials
  if (segs.includes('.ssh')) return true;
  for (let i = 0; i < segs.length - 1; i++) {
    if (segs[i] === '.aws' && segs[i + 1] === 'credentials') return true;
  }
  // Exact sensitive basenames
  if (SENSITIVE_BASENAMES.has(base)) return true;
  // .env or .env.*
  if (base === '.env' || base.startsWith('.env.')) return true;
  // Sensitive extensions
  const ext = path.extname(base);
  if (ext && SENSITIVE_EXTS.has(ext)) return true;
  return false;
}

function assertNotSensitive(abs) {
  if (!PROTECT_SECRETS) return;
  if (isSensitivePath(abs)) {
    throw new Error(`Access to sensitive file "${relOf(abs)}" is blocked by Secret Guard. Ask the user to disable "Protect Secrets" in the Easy MCP dashboard if needed.`);
  }
}

function relOf(abs) {
  const root = realpathOrAncestor(projectRoot);
  const r = path.relative(root, abs);
  if (r === '..' || r.startsWith('..' + path.sep) || path.isAbsolute(r)) {
    const r2 = path.relative(projectRoot, abs);
    if (r2 === '..' || r2.startsWith('..' + path.sep) || path.isAbsolute(r2)) return abs.split(path.sep).join('/');
    return r2 === '' ? '.' : r2.split(path.sep).join('/');
  }
  return r === '' ? '.' : r.split(path.sep).join('/');
}

// ---------------------------------------------------------------------------
// Background jobs
// ---------------------------------------------------------------------------

const jobs = new Map(); // id -> { id, command, pid, startedAt, status, exitCode, log }
const MAX_FINISHED_JOBS = 20;
const MAX_RUNNING_JOBS = 10;

function pruneFinishedJobs() {
  const finished = [...jobs.values()].filter(j => j.status !== 'running');
  if (finished.length <= MAX_FINISHED_JOBS) return;
  for (const j of finished.slice(0, finished.length - MAX_FINISHED_JOBS)) {
    jobs.delete(j.id);
  }
}

// Kill the whole process tree: on Windows via taskkill /T, on Unix via negative
// PID process group (requires spawning with detached: true).
function killJob(job) {
  if (!job || !job.pid) return;
  if (process.platform === 'win32') {
    try { execFile('taskkill', ['/PID', String(job.pid), '/T', '/F'], { windowsHide: true }, () => {}); return; } catch {}
  }
  try { process.kill(-job.pid, 'SIGTERM'); } catch {
    try { process.kill(job.pid, 'SIGTERM'); } catch {}
  }
  setTimeout(() => {
    try { process.kill(-job.pid, 'SIGKILL'); } catch {
      try { process.kill(job.pid, 'SIGKILL'); } catch {}
    }
  }, 1500).unref();
}
let jobSeq = 0;

function shellCommand(command) {
  return process.platform === 'win32'
    ? { file: 'cmd.exe', args: ['/d', '/s', '/c', command] }
    : { file: '/bin/sh', args: ['-c', command] };
}

function startJob(command) {
  let running = 0;
  for (const j of jobs.values()) { if (j.status === 'running') running++; }
  if (running >= MAX_RUNNING_JOBS) {
    throw new Error(`Too many concurrent background jobs (limit ${MAX_RUNNING_JOBS}); stop an existing job first`);
  }
  const id = `job-${++jobSeq}`;
  const { file, args: sargs } = shellCommand(command);
  const child = spawn(file, sargs, { cwd: projectRoot, windowsHide: true, detached: process.platform !== 'win32' });
  const job = { id, command, pid: child.pid, startedAt: new Date().toISOString(), status: 'running', exitCode: null, log: '' };
  const push = d => { job.log += d.toString(); if (job.log.length > 200000) job.log = job.log.slice(-200000); };
  child.stdout.on('data', push);
  child.stderr.on('data', push);
  child.on('close', code => {
    if (job.status === 'running') job.status = 'exited';
    job.exitCode = code;
    pruneFinishedJobs();
  });
  child.on('error', err => {
    if (job.status === 'running') job.status = 'error';
    job.log += `\n${err.message}`;
    pruneFinishedJobs();
  });
  jobs.set(id, job);
  return job;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.next', '.nuxt', 'dist', 'build', 'out',
  '__pycache__', '.venv', 'venv', 'target', 'vendor', 'coverage',
  '.cache', '.turbo', '.svelte-kit', '.parcel-cache'
]);
const MAX_WALK_FILES = 5000;
const MAX_WALK_DEPTH = 12;

const NOISY_SEARCH_BASENAMES = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'cargo.lock',
  'poetry.lock', 'gemfile.lock', 'composer.lock', 'go.sum'
]);
function isNoisySearchFile(rel) {
  const low = String(rel || '').toLowerCase();
  const base = path.posix.basename(low.replace(/\\/g, '/'));
  if (NOISY_SEARCH_BASENAMES.has(base)) return true;
  if (base.endsWith('.min.js') || base.endsWith('.min.css') || base.endsWith('.map') || base.endsWith('.bundle.js')) return true;
  return false;
}

function loadGitignoreMatcher(root) {
  let raw = '';
  try { raw = fs.readFileSync(path.join(root, '.gitignore'), 'utf8'); } catch { return null; }
  const rules = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const dirOnly = line.endsWith('/');
    if (dirOnly) line = line.slice(0, -1);
    const anchored = line.startsWith('/');
    if (anchored) line = line.slice(1);
    if (!line) continue;
    const hasSlash = line.includes('/');
    const reSrc = line
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*\//g, '(?:.+/)?')
      .replace(/\*\*/g, '.*')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]');
    const re = (anchored || hasSlash)
      ? new RegExp('^' + reSrc + '(?:/.*)?$')
      : new RegExp('(?:^|/)' + reSrc + '(?:/.*)?$');
    rules.push({ dirOnly, re });
  }
  if (!rules.length) return null;
  return (relPosix, isDir) => {
    const clean = relPosix.replace(/^\/+/, '');
    for (const r of rules) {
      if (r.dirOnly && !isDir) continue;
      if (r.re.test(clean)) return true;
    }
    return false;
  };
}

async function walkFiles(dir, state = null, depth = 0, useGitignore = true) {
  if (!state) {
    const root = realpathOrAncestor(projectRoot);
    state = {
      files: [],
      truncated: false,
      root,
      ignore: useGitignore ? loadGitignoreMatcher(root) : null
    };
  }
  if (depth > MAX_WALK_DEPTH || state.files.length >= MAX_WALK_FILES) {
    state.truncated = true;
    return state;
  }
  let entries;
  try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return state; }
  for (const e of entries) {
    if (state.files.length >= MAX_WALK_FILES) { state.truncated = true; break; }
    if (e.isDirectory() && SKIP_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    const isDir = e.isDirectory();
    if (state.ignore) {
      const relPosix = path.relative(state.root, full).split(path.sep).join('/');
      if (relPosix && !relPosix.startsWith('..') && state.ignore(relPosix, isDir)) continue;
    }
    if (isDir) await walkFiles(full, state, depth + 1, useGitignore);
    else if (e.isFile()) state.files.push(full);
  }
  return state;
}

// Output hygiene helpers
const LOCKFILE_EXCLUDES = [
  ':!package-lock.json', ':!yarn.lock', ':!pnpm-lock.yaml', ':!Cargo.lock',
  ':!poetry.lock', ':!Gemfile.lock', ':!composer.lock', ':!go.sum',
  ':!*.min.js', ':!*.min.css', ':!*.map'
];

function stripAnsi(str) {
  return String(str ?? '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

function sliceHeadTail(str, headChars = 3000, tailChars = 12000) {
  const clean = stripAnsi(str);
  if (clean.length <= headChars + tailChars + 200) return clean;
  const omitted = clean.slice(headChars, clean.length - tailChars);
  const omittedLines = omitted.split('\n').length;
  return `${clean.slice(0, headChars)}\n\n[... omitted ${omitted.length.toLocaleString('en-US')} chars (${omittedLines.toLocaleString('en-US')} lines) ...]\n\n${clean.slice(clean.length - tailChars)}`;
}

function decodeHtmlEntities(str) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', copy: '©' };
  return String(str).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code) => {
    const low = code.toLowerCase();
    if (named[low] !== undefined) return named[low];
    if (low.startsWith('#x')) {
      const n = parseInt(low.slice(2), 16);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    if (low.startsWith('#')) {
      const n = parseInt(low.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return m;
  });
}

function htmlToReadableText(html) {
  let s = String(html ?? '');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<(script|style|svg|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, '\n');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer|nav|main|aside|blockquote|pre|dt|dd|table)>/gi, '\n');
  s = s.replace(/<(li|h[1-6]|p|div|tr)\b[^>]*>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');
  s = decodeHtmlEntities(s);
  const lines = s.split(/\r?\n/).map(l => l.replace(/[ \t]+/g, ' ').trim());
  const out = [];
  let blankRun = 0;
  for (const l of lines) {
    if (!l) {
      blankRun++;
      if (blankRun <= 2) out.push('');
    } else {
      blankRun = 0;
      out.push(l);
    }
  }
  return out.join('\n').trim();
}

// Simple wildcard matcher for find_files (* = any run, ? = one char).
function globToRegExp(pattern) {
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp('^' + escaped + '$', 'i');
}

const MAX_READ_BYTES = 10 * 1024 * 1024;
function bufferToUtf8Text(buf) {
  if (buf.subarray(0, 8192).includes(0)) throw new Error('Binary file, cannot read as text');
  return buf.toString('utf8');
}
function readTextFile(abs) {
  const size = fs.statSync(abs).size;
  if (size > MAX_READ_BYTES) throw new Error(`File too large to read as text (${(size / 1048576).toFixed(1)} MB, limit 10 MB)`);
  return bufferToUtf8Text(fs.readFileSync(abs));
}
async function readTextFileAsync(abs, maxBytes = MAX_READ_BYTES) {
  const st = await fs.promises.stat(abs);
  if (st.size > maxBytes) throw new Error(`File too large to read as text (${(st.size / 1048576).toFixed(1)} MB)`);
  return bufferToUtf8Text(await fs.promises.readFile(abs));
}

function runCommand(command, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const { file, args: sargs } = shellCommand(command);
    const child = spawn(file, sargs, { cwd: projectRoot, windowsHide: true, detached: process.platform !== 'win32' });
    let out = '';
    const push = d => { out += d.toString(); if (out.length > 300000) out = out.slice(-300000); };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    const timer = setTimeout(() => { killJob({ pid: child.pid }); out += '\n[timed out]'; }, timeoutMs);
    child.on('close', code => { clearTimeout(timer); resolve({ exitCode: code, output: out.trim() }); });
    child.on('error', err => { clearTimeout(timer); resolve({ exitCode: -1, output: err.message }); });
  });
}

// Runs a human-allowlisted command from ~/.easy-mcp/config.json ("presets")
// with shell: false, allowing safe test/build runs while Shell stays OFF.
function runPreset(presetName, timeoutMs = 120000) {
  const presets = loadPresets();
  const names = Object.keys(presets);
  if (!names.length) throw new Error('No presets configured in ~/.easy-mcp/config.json');
  const argv = presets[presetName];
  if (!argv) throw new Error(`Unknown preset "${presetName}". Available presets: ${names.join(', ')}`);
  const [file, ...pargs] = argv;
  return new Promise((resolve) => {
    const child = spawn(file, pargs, { cwd: projectRoot, shell: false, windowsHide: true, detached: process.platform !== 'win32' });
    let out = '';
    const push = d => { out += d.toString(); if (out.length > 300000) out = out.slice(-300000); };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    const timer = setTimeout(() => { killJob({ pid: child.pid }); out += '\n[timed out]'; }, timeoutMs);
    child.on('close', code => { clearTimeout(timer); resolve({ exitCode: code, output: out.trim() }); });
    child.on('error', err => { clearTimeout(timer); resolve({ exitCode: -1, output: err.message }); });
  });
}

// git runs WITHOUT a shell (argv array), so tool input can never become a
// command. Anti-execution flags stop git config/attributes from spawning
// external programs (pager, fsmonitor, external diff drivers).
function runGit(gitArgs, timeoutMs = 30000) {
  const safeArgs = ['--no-pager', '-c', 'core.pager=cat', '-c', 'core.fsmonitor=false', '-c', 'diff.external=', ...gitArgs];
  const env = { ...process.env };
  if (!SKIP_JAIL) env.GIT_CEILING_DIRECTORIES = path.dirname(realpathOrAncestor(projectRoot));
  return new Promise((resolve) => {
    execFile('git', safeArgs, { cwd: projectRoot, shell: false, windowsHide: true, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, env }, (err, stdout, stderr) => {
      if (err && err.code === 'ENOENT') return resolve({ exitCode: -1, output: 'git not found on this machine' });
      resolve({ exitCode: err ? (typeof err.code === 'number' ? err.code : -1) : 0, output: ((stdout || '') + (stderr || '')).trim() });
    });
  });
}

function resolveGitPath(p) {
  if (String(p).includes('\0')) throw new Error('Invalid path');
  const abs = resolveInProject(p);
  const root = realpathOrAncestor(projectRoot);
  const rel = path.relative(root, abs).split(path.sep).join('/');
  if (rel === '' || rel === '.') return '.';
  if (rel === '..' || rel.startsWith('../') || path.isAbsolute(rel) || rel.startsWith(':')) {
    throw new Error(`Path escapes project folder: ${p}`);
  }
  return rel;
}

// fetch_url runs on this machine, so it must never reach private addresses
// (loopback, LAN, CGNAT/Tailscale, link-local, multicast, reserved).
function isPrivateIpv4(ip) {
  const m = String(ip).match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (a > 255 || b > 255 || c > 255 || d > 255) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale 100.64.0.0/10
  if (a === 169 && b === 254) return true;           // link-local
  if (a === 172 && b >= 16 && b <= 31) return true;  // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;           // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;                         // multicast (224+) & reserved (240+)
  return false;
}

function expandIpv6(ip) {
  let s = String(ip).toLowerCase().split('%')[0];
  // Convert trailing dotted-quad IPv4 to two hex groups
  const v4 = s.match(/:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (v4) {
    const parts = v4[1].split('.').map(Number);
    if (parts.some(n => n > 255)) return null;
    const hi = ((parts[0] << 8) | parts[1]).toString(16);
    const lo = ((parts[2] << 8) | parts[3]).toString(16);
    s = s.slice(0, s.length - v4[1].length) + `${hi}:${lo}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const nums = groups.map(g => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return nums.some(Number.isNaN) ? null : nums;
}

function isPrivateIpv6(ip) {
  const g = expandIpv6(ip);
  if (!g) return true; // fail closed on unparseable IPv6
  const allZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
  // Unspecified (::) and loopback (::1)
  if (allZeroPrefix && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
  // IPv4-mapped (::ffff:0:0/96) or IPv4-compatible (::/96)
  if (allZeroPrefix && (g[5] === 0xffff || g[5] === 0)) {
    const ipv4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
    return isPrivateIpv4(ipv4);
  }
  // NAT64 well-known prefix (64:ff9b::/96)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    const ipv4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
    return isPrivateIpv4(ipv4);
  }
  if ((g[0] & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((g[0] & 0xffc0) === 0xfec0) return true; // deprecated site-local fec0::/10
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast ff00::/8
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  return false;
}

function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  const ipVer = net.isIP(h);
  if (ipVer === 4) return isPrivateIpv4(h);
  if (ipVer === 6) return isPrivateIpv6(h);
  return false;
}

function fetchUrl(url, hops = 0, maxDownloadBytes = 500000) {
  return new Promise((resolve, reject) => {
    if (!/^https:\/\//.test(url)) return reject(new Error('Only https:// URLs are allowed'));
    let parsedUrl;
    try { parsedUrl = new URL(url); } catch { return reject(new Error('Invalid URL')); }
    const host = parsedUrl.hostname.replace(/^\[|\]$/g, '');
    if (isPrivateHost(host)) return reject(new Error('Blocked: private/loopback addresses are not allowed'));
    if (hops > 5) return reject(new Error('Too many redirects (limit 5)'));

    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(value);
    };

    // Resolve DNS once, fail closed on lookup error, and pin the validated IP
    // in https.get's lookup option to prevent DNS-rebinding (TOCTOU) attacks.
    const resolveTarget = net.isIP(host)
      ? Promise.resolve([{ address: host, family: net.isIP(host) }])
      : dns.promises.lookup(host, { all: true });

    resolveTarget.then(addrs => {
      if (!addrs || !addrs.length) return finish(new Error('DNS lookup returned no addresses'));
      if (addrs.some(a => isPrivateHost(a.address))) {
        return finish(new Error('Blocked: host resolves to a private/loopback address'));
      }
      const pinned = addrs[0];
      const pinnedLookup = (_hostname, options, cb) => {
        if (typeof options === 'function') return options(null, pinned.address, pinned.family);
        if (options && options.all) return cb(null, [{ address: pinned.address, family: pinned.family }]);
        return cb(null, pinned.address, pinned.family);
      };
      const req = https.get(url, { headers: { 'User-Agent': 'easy-mcp' }, timeout: 20000, lookup: pinnedLookup }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          let nextUrl;
          try { nextUrl = new URL(res.headers.location, url).toString(); }
          catch { return finish(new Error('Invalid redirect URL')); }
          return fetchUrl(nextUrl, hops + 1, maxDownloadBytes).then(v => finish(null, v), e => finish(e));
        }
        const statusCode = res.statusCode || 0;
        const contentType = String(res.headers['content-type'] || '').split(';')[0].trim();
        let body = '';
        res.setEncoding('utf8');
        res.on('data', d => {
          body += d;
          if (body.length >= maxDownloadBytes) {
            const clipped = body.slice(0, maxDownloadBytes);
            res.destroy();
            finish(null, { statusCode, contentType, finalUrl: url, body: clipped });
          }
        });
        res.on('end', () => finish(null, { statusCode, contentType, finalUrl: url, body: body.slice(0, maxDownloadBytes) }));
        res.on('error', err => finish(err));
      });
      req.on('timeout', () => { req.destroy(); finish(new Error('Request timed out')); });
      req.on('error', err => finish(err));
    }).catch(err => finish(new Error(`DNS lookup failed: ${err.message}`)));
  });
}

const MAX_READ_FILES_BATCH = 20;
const MAX_READ_FILES_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_TREE_ENTRIES = 500;

function listDirectoryTree(rootDir, maxDepth, maxEntries = MAX_TREE_ENTRIES) {
  const lines = [];
  let count = 0;
  let truncated = false;
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => {
      const ad = a.isDirectory() ? 0 : 1;
      const bd = b.isDirectory() ? 0 : 1;
      return ad - bd || a.name.localeCompare(b.name);
    });
    const indent = '  '.repeat(depth);
    for (const e of entries) {
      if (count >= maxEntries) { truncated = true; return; }
      count++;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) {
          lines.push(`${indent}${e.name}/ (skipped)`);
          continue;
        }
        lines.push(`${indent}${e.name}/`);
        if (depth + 1 < maxDepth) walk(full, depth + 1);
      } else {
        let size = 0; try { size = fs.statSync(full).size; } catch {}
        lines.push(`${indent}${e.name} (${formatBytesShort(size)})`);
      }
    }
  };
  walk(rootDir, 0);
  if (truncated) lines.push(`\n[note: output capped at ${maxEntries} entries]`);
  return lines;
}

function extractFileOutline(text, absPath) {
  const ext = path.extname(absPath).toLowerCase();
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const symbols = [];
  const MAX_SYMBOLS = 200;
  const MAX_OUTLINE_CHARS = 15000;
  let chars = 0;
  let truncated = false;
  const push = (lineNum, label) => {
    if (symbols.length >= MAX_SYMBOLS || chars >= MAX_OUTLINE_CHARS) {
      truncated = true;
      return false;
    }
    const clean = label.trim().replace(/\s+/g, ' ').slice(0, 140);
    const entry = `${lineNum}: ${clean}`;
    symbols.push(entry);
    chars += entry.length + 1;
    return true;
  };

  if (ext === '.json') {
    let depth = 0;
    let inStr = false;
    let escNext = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (depth === 1) {
        const m = line.match(/^\s*"([^"]+)"\s*:/);
        if (m && !push(i + 1, `"${m[1]}"`)) break;
      }
      for (let j = 0; j < line.length; j++) {
        const ch = line[j];
        if (escNext) { escNext = false; continue; }
        if (ch === '\\' && inStr) { escNext = true; continue; }
        if (ch === '"') { inStr = !inStr; continue; }
        if (!inStr) {
          if (ch === '{') depth++;
          else if (ch === '}') depth = Math.max(0, depth - 1);
        }
      }
    }
  } else if (ext === '.md' || ext === '.mdx') {
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/^\s*```/.test(l)) { inFence = !inFence; continue; }
      if (!inFence && /^#{1,4}\s+\S/.test(l)) {
        if (!push(i + 1, l)) break;
      }
    }
  } else if (ext === '.py') {
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/^\s*(?:async\s+def|def|class)\s+[A-Za-z_]\w*/.test(l)) {
        if (!push(i + 1, l.replace(/:\s*$/, ''))) break;
      }
    }
  } else if (ext === '.go') {
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/^\s*(?:func\s+|type\s+[A-Za-z_]\w*\s+(?:struct|interface)\b)/.test(l)) {
        if (!push(i + 1, l.replace(/\s*\{\s*$/, ''))) break;
      }
    }
  } else if (ext === '.rs') {
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|impl|mod)\b/.test(l)) {
        if (!push(i + 1, l.replace(/\s*\{\s*$/, ''))) break;
      }
    }
  } else if (['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs'].includes(ext)) {
    const jsSkip = new Set(['if', 'for', 'while', 'switch', 'catch', 'else', 'return', 'new', 'throw', 'await']);
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      const trimmed = l.trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
      let matched = false;
      if (/^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?\s+[A-Za-z_$][\w$]*|class\s+[A-Za-z_$][\w$]*|interface\s+[A-Za-z_$][\w$]*|type\s+[A-Za-z_$][\w$]*\s*=|enum\s+[A-Za-z_$][\w$]*)/.test(trimmed)) {
        matched = true;
      } else if (/^(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.test(l)) {
        matched = true;
      } else if (/^export\s+(?:const|let|var)\s+[A-Za-z_$][\w$]*/.test(trimmed)) {
        matched = true;
      } else if (/^(?:  |\t)(?:public|private|protected|static|readonly|async|get|set|\s)*([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*(?::[^{;]+)?\{/.test(l)) {
        const m = l.match(/([A-Za-z_$][\w$]*)\s*\(/);
        if (m && !jsSkip.has(m[1])) matched = true;
      }
      if (matched) {
        if (!push(i + 1, trimmed.replace(/\s*\{\s*$/, ''))) break;
      }
    }
  } else {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (/^(?:export\s+)?(?:public\s+|private\s+|protected\s+)?(?:static\s+)?(?:async\s+)?(?:class|function|def|func|fn|struct|interface|enum|trait|module)\s+[A-Za-z_$][\w$]*/.test(trimmed)) {
        if (!push(i + 1, trimmed.replace(/\s*\{\s*$/, ''))) break;
      }
    }
  }
  return { symbols, truncated, totalLines: lines.length };
}

function detectProjectManifests(rootDir) {
  const notes = [];
  try {
    const pkgPath = path.join(rootDir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? Object.keys(pkg.scripts) : [];
      notes.push(`Node.js (package.json): ${pkg.name || '(unnamed)'}${pkg.version ? '@' + pkg.version : ''}${scripts.length ? ' · Scripts: ' + scripts.join(', ') : ''}`);
    }
  } catch {}
  try {
    const pyPath = path.join(rootDir, 'pyproject.toml');
    if (fs.existsSync(pyPath)) {
      const txt = fs.readFileSync(pyPath, 'utf8').slice(0, 8192);
      const m = txt.match(/^\s*name\s*=\s*["']([^"']+)["']/m);
      notes.push(`Python (pyproject.toml)${m ? ': ' + m[1] : ''}`);
    }
  } catch {}
  try {
    const cargoPath = path.join(rootDir, 'Cargo.toml');
    if (fs.existsSync(cargoPath)) {
      const txt = fs.readFileSync(cargoPath, 'utf8').slice(0, 8192);
      const m = txt.match(/^\s*name\s*=\s*["']([^"']+)["']/m);
      notes.push(`Rust (Cargo.toml)${m ? ': ' + m[1] : ''}`);
    }
  } catch {}
  try {
    const goPath = path.join(rootDir, 'go.mod');
    if (fs.existsSync(goPath)) {
      const txt = fs.readFileSync(goPath, 'utf8').slice(0, 2048);
      const m = txt.match(/^\s*module\s+(\S+)/m);
      notes.push(`Go (go.mod)${m ? ': ' + m[1] : ''}`);
    }
  } catch {}
  try {
    const makePath = path.join(rootDir, 'Makefile');
    if (fs.existsSync(makePath)) {
      const txt = fs.readFileSync(makePath, 'utf8').slice(0, 16384);
      const targets = [...txt.matchAll(/^([A-Za-z0-9_.-]+)\s*:/gm)].map(m => m[1]).filter(t => !t.startsWith('.')).slice(0, 12);
      notes.push(`Makefile${targets.length ? ' · Targets: ' + targets.join(', ') : ''}`);
    }
  } catch {}
  return notes;
}

function suggestNearbyFiles(absTarget) {
  try {
    const dir = path.dirname(absTarget);
    const base = path.basename(absTarget).toLowerCase();
    const baseStem = path.parse(base).name;
    const baseExt = path.extname(base);
    const entries = fs.readdirSync(dir);
    if (!entries.length) return '';
    const scored = entries.map(name => {
      const low = name.toLowerCase();
      const stem = path.parse(low).name;
      let score = 0;
      if (low === base) score += 100;
      if (base.length >= 3 && (low.startsWith(base.slice(0, 3)) || base.startsWith(low.slice(0, 3)))) score += 30;
      if (baseStem && stem && (low.includes(baseStem) || baseStem.includes(stem))) score += 25;
      if (baseExt && path.extname(low) === baseExt) score += 10;
      return { name, score };
    }).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    const top = scored.slice(0, 5).map(x => x.name);
    const relDir = relOf(dir);
    return ` Nearby files in ${relDir === '.' ? '.' : relDir + '/'}: ${top.join(', ')}`;
  } catch {
    return '';
  }
}

function lineSpanAt(text, index, length) {
  const startLine = text.slice(0, index).split('\n').length;
  const spanLines = text.slice(index, index + length).split('\n').length;
  return { startLine, endLine: startLine + spanLines - 1 };
}

function findAllOccurrences(haystack, needle) {
  const positions = [];
  let idx = haystack.indexOf(needle);
  while (idx >= 0) {
    positions.push(idx);
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return positions;
}

function findClosestRegion(normText, normOld) {
  const fileLines = normText.split('\n');
  if (!fileLines.length || (fileLines.length === 1 && fileLines[0] === '')) return null;
  const oldLines = normOld.split('\n');
  const trimmedOldSet = new Set(oldLines.map(l => l.trim()).filter(Boolean));
  const trimmedOldArr = [...trimmedOldSet];
  const tokens = new Set((normOld.match(/[A-Za-z0-9_$-]{3,}/g) || []).map(t => t.toLowerCase()));
  if (!trimmedOldArr.length && !tokens.size) return null;

  const scores = new Float64Array(fileLines.length);
  for (let i = 0; i < fileLines.length; i++) {
    const trimmed = fileLines[i].trim();
    if (!trimmed) continue;
    let s = 0;
    if (trimmedOldSet.has(trimmed)) s += 12;
    else {
      for (const ol of trimmedOldArr) {
        if (ol.length >= 4 && (trimmed.includes(ol) || ol.includes(trimmed))) {
          s += 6;
          break;
        }
      }
    }
    if (tokens.size) {
      const lineToks = trimmed.match(/[A-Za-z0-9_$-]{3,}/g) || [];
      let hits = 0;
      for (const t of lineToks) {
        if (tokens.has(t.toLowerCase())) hits++;
      }
      s += Math.min(hits, 6);
    }
    scores[i] = s;
  }

  const winSize = Math.min(fileLines.length, Math.max(Math.min(oldLines.length + 4, 14), 6));
  let curSum = 0;
  for (let i = 0; i < winSize; i++) curSum += scores[i];
  let bestSum = curSum;
  let bestStart = 0;
  for (let i = winSize; i < fileLines.length; i++) {
    curSum += scores[i] - scores[i - winSize];
    if (curSum > bestSum) {
      bestSum = curSum;
      bestStart = i - winSize + 1;
    }
  }
  if (bestSum <= 0) return null;
  const startLine = bestStart + 1;
  const endLine = Math.min(fileLines.length, bestStart + winSize);
  const snippet = fileLines
    .slice(bestStart, endLine)
    .map((l, idx) => `  ${String(startLine + idx).padStart(4)} | ${l.length > 160 ? l.slice(0, 157) + '...' : l}`)
    .join('\n');
  return { startLine, endLine, snippet };
}

function applySingleEdit(text, o, n, replaceAll, prefix, relPath) {
  const hadCrlf = /\r\n/.test(text);

  // Pass 1: Exact match
  const exactPos = findAllOccurrences(text, o);
  if (exactPos.length > 0) {
    if (!replaceAll && exactPos.length > 1) {
      const lines = exactPos.map(pos => text.slice(0, pos).split('\n').length);
      throw new Error(`${prefix}old_text matched ${lines.length} times in ${relPath} (lines ${lines.join(', ')}). Include 2–3 surrounding lines so the match is unique, or pass replace_all: true.`);
    }
    const { startLine, endLine } = lineSpanAt(text, exactPos[0], o.length);
    const updated = replaceAll ? text.split(o).join(n) : (text.slice(0, exactPos[0]) + n + text.slice(exactPos[0] + o.length));
    return {
      text: updated,
      info: {
        startLine, endLine, oldLines: o.split('\n').length, newLines: n.split('\n').length,
        occurrences: exactPos.length, mode: 'exact',
        removedText: o.slice(0, 8000), insertedText: n.slice(0, 8000)
      }
    };
  }

  // Pass 2: Line-ending normalization (\r\n vs \n)
  const normText = text.replace(/\r\n/g, '\n');
  const normOld = o.replace(/\r\n/g, '\n');
  const normNew = n.replace(/\r\n/g, '\n');
  const normPos = findAllOccurrences(normText, normOld);
  if (normPos.length > 0) {
    if (!replaceAll && normPos.length > 1) {
      const lines = normPos.map(pos => normText.slice(0, pos).split('\n').length);
      throw new Error(`${prefix}old_text matched ${lines.length} times in ${relPath} (lines ${lines.join(', ')}). Include 2–3 surrounding lines so the match is unique, or pass replace_all: true.`);
    }
    const { startLine, endLine } = lineSpanAt(normText, normPos[0], normOld.length);
    let updated = replaceAll ? normText.split(normOld).join(normNew) : (normText.slice(0, normPos[0]) + normNew + normText.slice(normPos[0] + normOld.length));
    if (hadCrlf) updated = updated.replace(/\n/g, '\r\n');
    return {
      text: updated,
      info: {
        startLine, endLine, oldLines: normOld.split('\n').length, newLines: normNew.split('\n').length,
        occurrences: normPos.length, mode: 'eol-normalized',
        removedText: normOld.slice(0, 8000), insertedText: normNew.slice(0, 8000)
      }
    };
  }

  // Pass 3: Trailing-whitespace tolerance (line-by-line trimEnd)
  const fileLines = normText.split('\n');
  const oldLines = normOld.split('\n');
  const trimmedFileLines = fileLines.map(l => l.replace(/[ \t]+$/g, ''));
  const trimmedOldLines = oldLines.map(l => l.replace(/[ \t]+$/g, ''));
  const matchedStarts = [];
  if (trimmedOldLines.length > 0 && trimmedOldLines.length <= trimmedFileLines.length) {
    for (let i = 0; i <= trimmedFileLines.length - trimmedOldLines.length; i++) {
      let ok = true;
      for (let j = 0; j < trimmedOldLines.length; j++) {
        if (trimmedFileLines[i + j] !== trimmedOldLines[j]) { ok = false; break; }
      }
      if (ok) {
        matchedStarts.push(i);
        i += trimmedOldLines.length - 1;
      }
    }
  }
  if (matchedStarts.length > 0) {
    if (!replaceAll && matchedStarts.length > 1) {
      const lines = matchedStarts.map(idx => idx + 1);
      throw new Error(`${prefix}old_text matched ${lines.length} times in ${relPath} (lines ${lines.join(', ')}). Include 2–3 surrounding lines so the match is unique, or pass replace_all: true.`);
    }
    const newLinesArr = normNew.split('\n');
    const outLines = [];
    let cursor = 0;
    for (const st of matchedStarts) {
      outLines.push(...fileLines.slice(cursor, st), ...newLinesArr);
      cursor = st + trimmedOldLines.length;
    }
    outLines.push(...fileLines.slice(cursor));
    let updated = outLines.join('\n');
    if (hadCrlf) updated = updated.replace(/\n/g, '\r\n');
    return {
      text: updated,
      info: {
        startLine: matchedStarts[0] + 1,
        endLine: matchedStarts[0] + trimmedOldLines.length,
        oldLines: trimmedOldLines.length,
        newLines: newLinesArr.length,
        occurrences: matchedStarts.length,
        mode: 'trailing-ws-trimmed',
        removedText: fileLines.slice(matchedStarts[0], matchedStarts[0] + trimmedOldLines.length).join('\n').slice(0, 8000),
        insertedText: normNew.slice(0, 8000)
      }
    };
  }

  // Not found in any pass: build self-healing diagnostic error
  const closest = findClosestRegion(normText, normOld);
  if (closest) {
    throw new Error(
      `${prefix}old_text not found in ${relPath} (${fileLines.length} lines). Closest region on disk (lines ${closest.startLine}–${closest.endLine}):\n` +
      `${closest.snippet}\n` +
      `Hint: The file may have changed or never been written. Call read_file to inspect the current content, or retry edit_file using the exact lines above.`
    );
  }
  throw new Error(
    `${prefix}old_text not found in ${relPath} (${fileLines.length} lines).\n` +
    `Hint: The file may have changed or never been written. Call read_file to inspect the current content before retrying edit_file.`
  );
}

function formatLineContext(lines, startLine, endLine) {
  const from = Math.max(1, startLine - 2);
  const to = Math.min(lines.length, endLine + 2);
  const out = [];
  for (let ln = from; ln <= to; ln++) {
    out.push(`${ln}|${lines[ln - 1]}`);
  }
  return out.join('\n');
}

function parseLineRangeItem(lines, item, prefix, relPath) {
  const total = lines.length;
  const hasInsertAfter = item.insert_after_line !== undefined && item.insert_after_line !== null;
  const hasStart = item.start_line !== undefined && item.start_line !== null;
  if (!hasInsertAfter && !hasStart) {
    throw new Error(`${prefix}Provide either old_text + new_text (search/replace mode) OR start_line[/end_line] or insert_after_line + new_text (line-range mode).`);
  }
  if (typeof item.new_text !== 'string') {
    throw new Error(`${prefix}new_text must be a string`);
  }
  const expectedStart = item.expected_start !== undefined && item.expected_start !== null ? String(item.expected_start).trim() : '';
  const expectedEnd = item.expected_end !== undefined && item.expected_end !== null ? String(item.expected_end).trim() : '';

  if (hasInsertAfter) {
    const after = Math.floor(Number(item.insert_after_line));
    if (!Number.isFinite(after) || after < 0 || after > total) {
      throw new Error(`${prefix}insert_after_line (${item.insert_after_line}) is out of bounds for ${relPath} (0..${total}).`);
    }
    if (expectedStart) {
      if (after === 0) {
        const firstLine = lines[0] ?? '';
        if (firstLine.trim() !== expectedStart && !firstLine.trim().includes(expectedStart)) {
          throw new Error(`${prefix}expected_start mismatch at top of ${relPath}:\nExpected: ${expectedStart}\nActual:\n${formatLineContext(lines, 1, 2)}`);
        }
      } else {
        const anchor = lines[after - 1] ?? '';
        if (anchor.trim() !== expectedStart && !anchor.trim().includes(expectedStart)) {
          throw new Error(`${prefix}expected_start mismatch at line ${after} of ${relPath}:\nExpected: ${expectedStart}\nActual context:\n${formatLineContext(lines, after, after)}`);
        }
      }
    }
    return {
      mode: 'insert-after',
      afterLine: after,
      spliceIndex: after,
      deleteCount: 0,
      rangeStart: after,
      rangeEnd: after,
      sortKey: after + 0.5,
      newText: item.new_text
    };
  }

  const start = Math.floor(Number(item.start_line));
  const end = (item.end_line !== undefined && item.end_line !== null) ? Math.floor(Number(item.end_line)) : start;
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    throw new Error(`${prefix}start_line and end_line must be integers`);
  }
  // Support end_line === start_line - 1 as insertion before start_line
  if (end === start - 1) {
    if (start < 1 || start > total + 1) {
      throw new Error(`${prefix}start_line (${start}) is out of bounds for ${relPath} (1..${total + 1}).`);
    }
    const after = start - 1;
    if (expectedStart && after > 0) {
      const anchor = lines[after - 1] ?? '';
      if (anchor.trim() !== expectedStart && !anchor.trim().includes(expectedStart)) {
        throw new Error(`${prefix}expected_start mismatch at line ${after} of ${relPath}:\nExpected: ${expectedStart}\nActual context:\n${formatLineContext(lines, after, after)}`);
      }
    }
    return {
      mode: 'insert-after',
      afterLine: after,
      spliceIndex: after,
      deleteCount: 0,
      rangeStart: after,
      rangeEnd: after,
      sortKey: after + 0.5,
      newText: item.new_text
    };
  }
  if (start < 1 || end < start || end > total) {
    throw new Error(`${prefix}Line range ${start}..${end} is out of bounds for ${relPath} (1..${total}).`);
  }
  if (expectedStart) {
    const actualStart = lines[start - 1] ?? '';
    if (actualStart.trim() !== expectedStart && !actualStart.trim().includes(expectedStart)) {
      throw new Error(`${prefix}expected_start mismatch at line ${start} of ${relPath}:\nExpected: ${expectedStart}\nActual context:\n${formatLineContext(lines, start, end)}`);
    }
  }
  if (expectedEnd) {
    const actualEnd = lines[end - 1] ?? '';
    if (actualEnd.trim() !== expectedEnd && !actualEnd.trim().includes(expectedEnd)) {
      throw new Error(`${prefix}expected_end mismatch at line ${end} of ${relPath}:\nExpected: ${expectedEnd}\nActual context:\n${formatLineContext(lines, start, end)}`);
    }
  }
  return {
    mode: 'line-range',
    startLine: start,
    endLine: end,
    spliceIndex: start - 1,
    deleteCount: end - start + 1,
    rangeStart: start,
    rangeEnd: end,
    sortKey: start,
    newText: item.new_text
  };
}

function applyParsedLineEdit(lines, spec) {
  const normNew = spec.newText.replace(/\r\n/g, '\n');
  const removedSlice = lines.slice(spec.spliceIndex, spec.spliceIndex + spec.deleteCount);
  let insertLines;
  if (spec.mode === 'line-range' && normNew === '') {
    // Clean deletion: splice out lines without leaving a blank line
    insertLines = [];
  } else {
    insertLines = normNew.split('\n');
  }
  const nextLines = [...lines.slice(0, spec.spliceIndex), ...insertLines, ...lines.slice(spec.spliceIndex + spec.deleteCount)];
  return {
    lines: nextLines,
    info: {
      startLine: spec.mode === 'insert-after' ? spec.afterLine + 1 : spec.startLine,
      endLine: spec.mode === 'insert-after' ? spec.afterLine + insertLines.length : spec.endLine,
      afterLine: spec.mode === 'insert-after' ? spec.afterLine : undefined,
      oldLines: spec.deleteCount,
      newLines: insertLines.length,
      occurrences: 1,
      mode: spec.mode,
      removedText: removedSlice.join('\n').slice(0, 8000),
      insertedText: insertLines.join('\n').slice(0, 8000)
    }
  };
}

function applyLineRangeEdit(text, item, prefix, relPath) {
  const hadCrlf = /\r\n/.test(text);
  const normText = text.replace(/\r\n/g, '\n');
  const lines = normText.split('\n');
  const spec = parseLineRangeItem(lines, item, prefix, relPath);
  const res = applyParsedLineEdit(lines, spec);
  let updated = res.lines.join('\n');
  if (hadCrlf) updated = updated.replace(/\n/g, '\r\n');
  return { text: updated, info: res.info };
}

const TOOLS = [
  {
    name: 'read_file',
    category: 'File Read',
    description: 'Read a UTF-8 text file from the project folder. Returns compact line-numbered content (N|line). Full reads soft-cap at 350 lines / 25 KB; pass start_line and end_line (1-based inclusive) to read specific slices (capped at 1,000 lines / 60 KB per call).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        start_line: { type: 'number' },
        end_line: { type: 'number' }
      },
      required: ['path']
    },
    run: ({ path: p, start_line, end_line }) => {
      const abs = resolveInProject(p);
      assertNotSensitive(abs);
      let rawText;
      try {
        rawText = readTextFile(abs);
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          throw new Error(`Not found: ${p}.${suggestNearbyFiles(abs)}`);
        }
        throw err;
      }
      const lines = rawText.replace(/\r\n/g, '\n').split('\n');
      const total = lines.length;
      const parseLineNum = (v, fallback) => {
        if (v === undefined || v === null) return fallback;
        const n = Math.floor(Number(v));
        if (!Number.isFinite(n) || n < 1) throw new Error('start_line and end_line must be positive integers');
        return n;
      };
      const ranged = start_line !== undefined || end_line !== undefined;
      const start = parseLineNum(start_line, 1);
      const rawEnd = parseLineNum(end_line, total);
      if (rawEnd < start) throw new Error('end_line must be >= start_line');
      const rel = relOf(abs);
      if (start > total) {
        return {
          text: `File: ${rel} (${total} lines — requested start_line ${start} is past end of file)`,
          meta: { path: rel, startLine: start, endLine: total, totalLines: total, ranged }
        };
      }
      const maxLines = ranged ? 1000 : 350;
      const maxChars = ranged ? 60000 : 25000;
      const requestedEnd = Math.min(total, rawEnd);
      const outLines = [];
      let charCount = 0;
      let actualEnd = start - 1;
      let capped = false;
      for (let ln = start; ln <= requestedEnd; ln++) {
        if (outLines.length >= maxLines) { capped = true; break; }
        const formatted = `${ln}|${lines[ln - 1]}`;
        if (outLines.length > 0 && charCount + formatted.length + 1 > maxChars) { capped = true; break; }
        outLines.push(formatted);
        charCount += formatted.length + 1;
        actualEnd = ln;
      }
      const header = (ranged || capped)
        ? `File: ${rel} (lines ${start}-${actualEnd} of ${total})`
        : `File: ${rel} (${total} lines)`;
      let footer = '';
      if (capped) {
        footer = ranged
          ? `\n\n[Showing lines ${start}-${actualEnd} of ${total} (capped at ${maxLines} lines / ${(maxChars / 1000).toFixed(0)} KB). Pass start_line=${actualEnd + 1} to continue.]`
          : `\n\n[Showing lines ${start}-${actualEnd} of ${total}. Pass start_line/end_line to read more, or use file_outline / search_files to jump to a specific symbol.]`;
      }
      return {
        text: `${header}\n\n${outLines.join('\n')}${footer}`,
        meta: { path: rel, startLine: start, endLine: actualEnd, totalLines: total, ranged }
      };
    }
  },
  {
    name: 'read_files',
    category: 'File Read',
    description: 'Read several text files at once (up to 20 files). Pass paths: [string] for whole files or ranges: [{ path, start_line?, end_line? }] for targeted slices. Compact N| line numbers; soft-capped at 15 KB/file and 60 KB total.',
    inputSchema: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' } },
        ranges: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              start_line: { type: 'number' },
              end_line: { type: 'number' }
            },
            required: ['path']
          }
        }
      }
    },
    run: async ({ paths, ranges }) => {
      const items = [];
      if (Array.isArray(ranges) && ranges.length) {
        for (const r of ranges) {
          if (!r || typeof r.path !== 'string') throw new Error('Each entry in ranges must have a string path');
          items.push({ path: r.path, start_line: r.start_line, end_line: r.end_line });
        }
      } else if (Array.isArray(paths) && paths.length) {
        for (const p of paths) items.push({ path: p });
      } else {
        throw new Error('Provide a non-empty paths array or ranges array');
      }
      if (items.length > MAX_READ_FILES_BATCH) {
        throw new Error(`Too many files in read_files (limit ${MAX_READ_FILES_BATCH} per call)`);
      }
      const PER_FILE_CHARS = 15000;
      const CUMULATIVE_CHARS = 60000;
      let totalBytes = 0;
      let totalChars = 0;
      const out = [];
      const readPaths = [];
      for (const item of items) {
        const p = item.path;
        if (totalChars >= CUMULATIVE_CHARS) {
          out.push(`===== ${p} =====\n[skipped: cumulative 60 KB output limit reached]`);
          continue;
        }
        try {
          const abs = resolveInProject(p);
          assertNotSensitive(abs);
          const st = await fs.promises.stat(abs);
          if (st.size > MAX_READ_BYTES) {
            throw new Error(`File too large to read as text (${(st.size / 1048576).toFixed(1)} MB, limit 10 MB)`);
          }
          if (totalBytes + st.size > MAX_READ_FILES_TOTAL_BYTES) {
            throw new Error(`Cumulative read_files size limit (${MAX_READ_FILES_TOTAL_BYTES / 1048576} MB) exceeded`);
          }
          totalBytes += st.size;
          const text = bufferToUtf8Text(await fs.promises.readFile(abs));
          const lines = text.replace(/\r\n/g, '\n').split('\n');
          const total = lines.length;
          const start = item.start_line != null ? Math.max(1, Math.floor(Number(item.start_line)) || 1) : 1;
          const rawEnd = item.end_line != null ? Math.floor(Number(item.end_line)) : total;
          if (!Number.isFinite(rawEnd) || rawEnd < start) throw new Error('end_line must be >= start_line');
          const end = Math.min(total, rawEnd);
          const rel = relOf(abs);
          readPaths.push(rel);
          const budget = Math.min(PER_FILE_CHARS, CUMULATIVE_CHARS - totalChars);
          const formatted = [];
          let fileChars = 0;
          let actualEnd = start - 1;
          let capped = false;
          for (let ln = start; ln <= end; ln++) {
            const lineStr = `${ln}|${lines[ln - 1]}`;
            if (formatted.length > 0 && fileChars + lineStr.length + 1 > budget) { capped = true; break; }
            formatted.push(lineStr);
            fileChars += lineStr.length + 1;
            actualEnd = ln;
          }
          const rangeLabel = (item.start_line != null || item.end_line != null || capped)
            ? ` (lines ${start}-${actualEnd} of ${total})`
            : ` (${total} lines)`;
          const note = capped ? `\n[truncated at ${formatBytesShort(fileChars)} — use read_file with start_line=${actualEnd + 1}]` : '';
          const block = `===== ${rel}${rangeLabel} =====\n${formatted.join('\n')}${note}`;
          out.push(block);
          totalChars += block.length + 2;
        } catch (e) {
          const block = `===== ${p} =====\n[error] ${e.message}`;
          out.push(block);
          totalChars += block.length + 2;
        }
      }
      return {
        text: out.join('\n\n'),
        meta: { paths: readPaths.length ? readPaths : items.map(x => String(x.path)), totalBytes }
      };
    }
  },
  {
    name: 'file_outline',
    category: 'File Read',
    description: 'Extract structural symbols (functions, classes, methods, exports, headings, or top-level JSON keys) with 1-based line numbers from a file without reading the entire body. Supports JS/TS, Python, Go, Rust, Markdown, JSON, and generic source files.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' }
      },
      required: ['path']
    },
    run: ({ path: p }) => {
      const abs = resolveInProject(p);
      assertNotSensitive(abs);
      let rawText;
      try {
        rawText = readTextFile(abs);
      } catch (err) {
        if (err && err.code === 'ENOENT') throw new Error(`Not found: ${p}.${suggestNearbyFiles(abs)}`);
        throw err;
      }
      const rel = relOf(abs);
      const { symbols, truncated, totalLines } = extractFileOutline(rawText, abs);
      const header = `Outline: ${rel} (${symbols.length} symbol${symbols.length === 1 ? '' : 's'}, ${totalLines} lines)`;
      const body = symbols.length ? symbols.join('\n') : '(no top-level symbols detected)';
      const note = truncated ? '\n\n[note: outline capped at 200 symbols / 15 KB]' : '';
      return {
        text: `${header}\n\n${body}${note}`,
        meta: { path: rel, symbolCount: symbols.length, totalLines }
      };
    }
  },
  {
    name: 'write_file',
    category: 'File Write',
    description: 'Create or overwrite a text file in the project folder.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
    write: true,
    run: ({ path: p, content }, ctx) => {
      if (typeof content !== 'string') throw new Error('content must be a string');
      const abs = resolveInProject(p);
      assertNotGitInternal(abs);
      const existed = fs.existsSync(abs);
      let prevBuf = null;
      let snapReason = '';
      if (existed) {
        try {
          const st = fs.statSync(abs);
          if (st.size <= MAX_SINGLE_SNAPSHOT_BYTES) prevBuf = fs.readFileSync(abs);
          else snapReason = `Previous file exceeded ${formatBytesShort(MAX_SINGLE_SNAPSHOT_BYTES)} snapshot limit`;
        } catch (e) {
          snapReason = `Could not snapshot previous file: ${e.message}`;
        }
      }
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      const newBuf = Buffer.from(content, 'utf8');
      fs.writeFileSync(abs, newBuf);
      const rel = relOf(abs);
      if (ctx?.recordSnapshot) {
        ctx.recordSnapshot(
          snapReason ? [] : [{ kind: 'file', abs, rel, existed, prevBuf, postHash: sha256Buf(newBuf) }],
          snapReason
        );
      }
      const bytes = newBuf.length;
      const lines = content.length === 0 ? 0 : content.split('\n').length;
      return {
        text: `${existed ? 'Wrote' : 'Created'} ${rel} (${lines} lines, ${bytes.toLocaleString('en-US')} bytes)`,
        meta: { path: rel, bytes, lines, created: !existed }
      };
    }
  },
  {
    name: 'write_files',
    category: 'File Write',
    description: 'Create or overwrite several text files at once.',
    inputSchema: { type: 'object', properties: { files: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } } }, required: ['files'] },
    write: true,
    run: ({ files }, ctx) => {
      if (!Array.isArray(files)) throw new Error('files must be an array of { path, content } objects');
      const metaFiles = [];
      const snapEntries = [];
      let snapReason = '';
      const linesOut = files.map(f => {
        if (!f || typeof f.path !== 'string' || typeof f.content !== 'string') {
          throw new Error('Each entry in files must have string path and content');
        }
        const abs = resolveInProject(f.path);
        assertNotGitInternal(abs);
        const existed = fs.existsSync(abs);
        let prevBuf = null;
        if (existed && !snapReason) {
          try {
            const st = fs.statSync(abs);
            if (st.size <= MAX_SINGLE_SNAPSHOT_BYTES) prevBuf = fs.readFileSync(abs);
            else snapReason = `Previous file ${relOf(abs)} exceeded ${formatBytesShort(MAX_SINGLE_SNAPSHOT_BYTES)} snapshot limit`;
          } catch (e) {
            snapReason = `Could not snapshot ${relOf(abs)}: ${e.message}`;
          }
        }
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        const newBuf = Buffer.from(f.content, 'utf8');
        fs.writeFileSync(abs, newBuf);
        const rel = relOf(abs);
        if (!snapReason) {
          snapEntries.push({ kind: 'file', abs, rel, existed, prevBuf, postHash: sha256Buf(newBuf) });
        }
        const bytes = newBuf.length;
        const lines = f.content.length === 0 ? 0 : f.content.split('\n').length;
        metaFiles.push({ path: rel, bytes, lines, created: !existed });
        return `${existed ? 'Wrote' : 'Created'} ${rel} (${lines} lines, ${bytes.toLocaleString('en-US')} bytes)`;
      });
      if (ctx?.recordSnapshot) {
        ctx.recordSnapshot(snapReason ? [] : snapEntries, snapReason);
      }
      return { text: linesOut.join('\n'), meta: { files: metaFiles } };
    }
  },
  {
    name: 'edit_file',
    category: 'File Write',
    description: 'Edit a file using either search/replace (old_text + new_text with exact/CRLF/trailing-ws matching) OR line-range mode (start_line[/end_line] or insert_after_line + new_text, with optional expected_start/expected_end safety guards). Pass edits: [...] for atomic multi-edits (pure line-range batches apply bottom-up automatically; mixed batches apply sequentially). Passing new_text: "" in line-range mode cleanly deletes those lines.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        old_text: { type: 'string' },
        new_text: { type: 'string' },
        replace_all: { type: 'boolean' },
        start_line: { type: 'number' },
        end_line: { type: 'number' },
        insert_after_line: { type: 'number' },
        expected_start: { type: 'string' },
        expected_end: { type: 'string' },
        edits: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              old_text: { type: 'string' },
              new_text: { type: 'string' },
              replace_all: { type: 'boolean' },
              start_line: { type: 'number' },
              end_line: { type: 'number' },
              insert_after_line: { type: 'number' },
              expected_start: { type: 'string' },
              expected_end: { type: 'string' }
            },
            required: ['new_text']
          }
        }
      },
      required: ['path']
    },
    write: true,
    run: ({ path: p, old_text, new_text, replace_all, start_line, end_line, insert_after_line, expected_start, expected_end, edits }, ctx) => {
      let list;
      if (edits !== undefined) {
        if (!Array.isArray(edits) || edits.length === 0) throw new Error('edits must be a non-empty array of edit objects');
        if (edits.length > 50) throw new Error('Too many edits in one call (limit 50)');
        list = edits;
      } else {
        list = [{ old_text, new_text, replace_all, start_line, end_line, insert_after_line, expected_start, expected_end }];
      }
      const abs = resolveInProject(p);
      assertNotSensitive(abs);
      assertNotGitInternal(abs);
      const rel = relOf(abs);
      let origText;
      try {
        origText = readTextFile(abs);
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          throw new Error(`File "${rel}" does not exist yet. Use write_file to create it.${suggestNearbyFiles(abs)}`);
        }
        throw err;
      }

      const isLineItem = (it) => it && it.old_text === undefined && (it.start_line !== undefined || it.insert_after_line !== undefined);
      const allLineMode = list.length > 0 && list.every(isLineItem);
      let text = origText;
      const applied = [];

      if (allLineMode) {
        const hadCrlf = /\r\n/.test(origText);
        const origLines = origText.replace(/\r\n/g, '\n').split('\n');
        // Validate every item against original line numbers first
        const parsed = list.map((item, idx) => ({
          idx,
          spec: parseLineRangeItem(origLines, item, list.length > 1 ? `Edit #${idx + 1}: ` : '', rel)
        }));
        // Check for overlapping ranges before applying anything
        for (let i = 0; i < parsed.length; i++) {
          for (let j = i + 1; j < parsed.length; j++) {
            const a = parsed[i].spec;
            const b = parsed[j].spec;
            let overlap = false;
            if (a.mode === 'line-range' && b.mode === 'line-range') {
              overlap = a.rangeStart <= b.rangeEnd && b.rangeStart <= a.rangeEnd;
            } else if (a.mode === 'insert-after' && b.mode === 'insert-after') {
              overlap = a.afterLine === b.afterLine;
            } else {
              const ins = a.mode === 'insert-after' ? a : b;
              const rng = a.mode === 'line-range' ? a : b;
              // Inserting strictly inside a replaced range is ambiguous
              overlap = ins.afterLine >= rng.rangeStart && ins.afterLine < rng.rangeEnd;
            }
            if (overlap) {
              throw new Error(`Overlapping line edits detected between Edit #${parsed[i].idx + 1} and Edit #${parsed[j].idx + 1} in ${rel}. Combine them or use non-overlapping ranges.`);
            }
          }
        }
        // Apply bottom-up so earlier edits never shift line numbers of later edits
        const ordered = [...parsed].sort((a, b) => b.spec.sortKey - a.spec.sortKey);
        let curLines = origLines;
        const infoByIdx = new Array(list.length);
        for (const entry of ordered) {
          const res = applyParsedLineEdit(curLines, entry.spec);
          curLines = res.lines;
          infoByIdx[entry.idx] = res.info;
        }
        for (const info of infoByIdx) applied.push(info);
        text = curLines.join('\n');
        if (hadCrlf) text = text.replace(/\n/g, '\r\n');
      } else {
        for (let i = 0; i < list.length; i++) {
          const item = list[i];
          const prefix = list.length > 1 ? `Edit #${i + 1}: ` : '';
          if (item && item.old_text !== undefined) {
            const o = item.old_text;
            const n = item.new_text;
            const repAll = !!(item.replace_all ?? replace_all);
            if (typeof o !== 'string' || o.length === 0) throw new Error(`${prefix}old_text must be a non-empty string`);
            if (typeof n !== 'string') throw new Error(`${prefix}new_text must be a string`);
            const res = applySingleEdit(text, o, n, repAll, prefix, rel);
            text = res.text;
            applied.push(res.info);
          } else {
            const res = applyLineRangeEdit(text, item || {}, prefix, rel);
            text = res.text;
            applied.push(res.info);
          }
        }
      }

      const newBuf = Buffer.from(text, 'utf8');
      fs.writeFileSync(abs, newBuf);
      if (ctx?.recordSnapshot) {
        const prevBuf = Buffer.from(origText, 'utf8');
        if (prevBuf.length <= MAX_SINGLE_SNAPSHOT_BYTES) {
          ctx.recordSnapshot([{ kind: 'file', abs, rel, existed: true, prevBuf, postHash: sha256Buf(newBuf) }]);
        } else {
          ctx.recordSnapshot([], `File exceeded ${formatBytesShort(MAX_SINGLE_SNAPSHOT_BYTES)} snapshot limit`);
        }
      }
      let msg;
      if (applied.length > 1) {
        msg = `Edited ${rel} (${applied.length} edits applied)`;
      } else {
        const e = applied[0];
        if (e.mode === 'insert-after') {
          msg = `Edited ${rel} (inserted ${e.newLines} line${e.newLines === 1 ? '' : 's'} after line ${e.afterLine})`;
        } else if (e.occurrences > 1) {
          msg = `Edited ${rel} (${e.occurrences} occurrences replaced)`;
        } else if (e.newLines === 0) {
          msg = `Edited ${rel} (deleted lines ${e.startLine}–${e.endLine})`;
        } else {
          msg = `Edited ${rel} (lines ${e.startLine}–${e.endLine} replaced with ${e.newLines} line${e.newLines === 1 ? '' : 's'})`;
        }
      }
      return { text: msg, meta: { path: rel, edits: applied } };
    }
  },
  {
    name: 'list_directory',
    category: 'File Read',
    description: 'List files and folders in a project directory in compact format (dirs/, files with short sizes). Optionally pass depth (1-4, default 1) for a recursive tree view (skips node_modules/.git/dist/etc.).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        depth: { type: 'number' }
      }
    },
    run: ({ path: p, depth }) => {
      const abs = resolveInProject(p || '.');
      const d = Math.max(1, Math.min(Math.floor(Number(depth) || 1), 4));
      const rel = relOf(abs);
      if (d === 1) {
        const entries = fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => {
          const ad = a.isDirectory() ? 0 : 1;
          const bd = b.isDirectory() ? 0 : 1;
          return ad - bd || a.name.localeCompare(b.name);
        });
        const lines = entries.map(e => {
          const full = path.join(abs, e.name);
          if (e.isDirectory()) return `${e.name}/`;
          let size = 0; try { size = fs.statSync(full).size; } catch {}
          return `${e.name} (${formatBytesShort(size)})`;
        });
        return {
          text: `Directory: ${rel}\n\n${lines.join('\n') || '(empty)'}`,
          meta: { path: rel, depth: 1, count: entries.length }
        };
      }
      const lines = listDirectoryTree(abs, d);
      return {
        text: `Directory: ${rel} (depth ${d})\n\n${lines.join('\n') || '(empty)'}`,
        meta: { path: rel, depth: d, count: lines.length }
      };
    }
  },
  {
    name: 'search_files',
    category: 'File Read',
    description: 'Search file contents across the project (respects .gitignore, skips build/lock/minified/binary files and protected secrets). Results are grouped by file and capped at 200 matches / 25 KB. Supports literal or regex search, case_insensitive, file_pattern, context_lines (0-5), and files_only.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        path: { type: 'string' },
        case_insensitive: { type: 'boolean' },
        regex: { type: 'boolean' },
        file_pattern: { type: 'string' },
        context_lines: { type: 'number' },
        files_only: { type: 'boolean' }
      },
      required: ['query']
    },
    run: async ({ query, path: p, case_insensitive, regex, file_pattern, context_lines, files_only }) => {
      if (typeof query !== 'string' || !query.length) throw new Error('query must be a non-empty string');
      let searchRe = null;
      if (regex) {
        if (query.length > 200) throw new Error('Regex query too long (limit 200 chars)');
        try { searchRe = new RegExp(query, case_insensitive ? 'i' : ''); }
        catch (e) { throw new Error(`Invalid regex: ${e.message}`); }
      }
      const needle = case_insensitive ? query.toLowerCase() : query;
      const ctx = Math.max(0, Math.min(Math.floor(Number(context_lines) || 0), 5));
      let fileRe = null;
      let fileNeedle = '';
      if (file_pattern) {
        const fp = String(file_pattern);
        if (/[*?]/.test(fp)) fileRe = globToRegExp(fp);
        else fileNeedle = fp.toLowerCase();
      }
      const base = resolveInProject(p || '.');
      const isDir = (await fs.promises.stat(base)).isDirectory();
      const { files, truncated } = isDir ? await walkFiles(base) : { files: [base], truncated: false };
      const blocks = [];
      let totalChars = 0;
      let matchCount = 0;
      let skippedSecrets = 0;
      let charCapped = false;
      const MAX_MATCHES = 200;
      const MAX_SEARCH_OUTPUT_CHARS = 25000;
      for (const f of files) {
        if (matchCount >= MAX_MATCHES || charCapped) break;
        const rel = relOf(f);
        if (PROTECT_SECRETS && isSensitivePath(f)) {
          skippedSecrets++;
          continue;
        }
        if (isDir && isNoisySearchFile(rel)) continue;
        if (fileRe || fileNeedle) {
          const name = path.basename(f);
          const ok = fileRe ? (fileRe.test(rel) || fileRe.test(name)) : rel.toLowerCase().includes(fileNeedle);
          if (!ok) continue;
        }
        let text;
        try { text = await readTextFileAsync(f, 2 * 1024 * 1024); } catch { continue; }
        const quickHit = searchRe
          ? searchRe.test(text)
          : (case_insensitive ? text.toLowerCase().includes(needle) : text.includes(needle));
        if (!quickHit) continue;
        const lines = text.replace(/\r\n/g, '\n').split('\n');
        const matchedIdx = [];
        for (let i = 0; i < lines.length && matchCount < MAX_MATCHES; i++) {
          const lineHit = searchRe
            ? searchRe.test(lines[i])
            : (case_insensitive ? lines[i].toLowerCase().includes(needle) : lines[i].includes(needle));
          if (lineHit) {
            matchedIdx.push(i);
            matchCount++;
          }
        }
        if (!matchedIdx.length) continue;
        if (files_only) {
          const entry = `${rel} (${matchedIdx.length} match${matchedIdx.length === 1 ? '' : 'es'})`;
          if (blocks.length > 0 && totalChars + entry.length + 1 > MAX_SEARCH_OUTPUT_CHARS) { charCapped = true; break; }
          blocks.push(entry);
          totalChars += entry.length + 1;
          continue;
        }
        const fileLinesOut = [`=== ${rel} ===`];
        if (ctx === 0) {
          for (const i of matchedIdx) {
            fileLinesOut.push(`${i + 1}: ${lines[i].trim().slice(0, 200)}`);
          }
        } else {
          const matchSet = new Set(matchedIdx);
          const ranges = [];
          for (const i of matchedIdx) {
            const s = Math.max(0, i - ctx);
            const e = Math.min(lines.length - 1, i + ctx);
            if (ranges.length && s <= ranges[ranges.length - 1][1] + 1) {
              ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], e);
            } else {
              ranges.push([s, e]);
            }
          }
          for (let rIdx = 0; rIdx < ranges.length; rIdx++) {
            const [s, e] = ranges[rIdx];
            if (rIdx > 0) fileLinesOut.push('--');
            for (let i = s; i <= e; i++) {
              const sep = matchSet.has(i) ? ':' : '-';
              fileLinesOut.push(`${i + 1}${sep} ${lines[i].trimEnd().slice(0, 200)}`);
            }
          }
        }
        const block = fileLinesOut.join('\n');
        if (blocks.length > 0 && totalChars + block.length + 2 > MAX_SEARCH_OUTPUT_CHARS) {
          charCapped = true;
          break;
        }
        blocks.push(block);
        totalChars += block.length + 2;
      }
      const notes = [];
      if (matchCount >= MAX_MATCHES) notes.push(`results capped at ${MAX_MATCHES} matches`);
      if (charCapped) notes.push(`output capped at ${MAX_SEARCH_OUTPUT_CHARS.toLocaleString('en-US')} chars — pass path, file_pattern, or files_only:true to narrow`);
      if (skippedSecrets > 0) notes.push(`skipped ${skippedSecrets} protected secret file${skippedSecrets === 1 ? '' : 's'}`);
      if (truncated) notes.push(`scan reached ${MAX_WALK_FILES}-file / depth-${MAX_WALK_DEPTH} limit; results may be incomplete`);
      const note = notes.length ? `\n\n[note: ${notes.join('; ')}]` : '';
      const sep = files_only ? '\n' : '\n\n';
      return {
        text: (blocks.length ? blocks.join(sep) : 'No matches.') + note,
        meta: { query, path: relOf(base), matchCount, filesOnly: !!files_only }
      };
    }
  },
  {
    name: 'get_file_info',
    category: 'File Read',
    description: 'Get size, type and timestamps for a file or folder.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    run: ({ path: p }) => {
      const abs = resolveInProject(p);
      let st;
      try {
        st = fs.statSync(abs);
      } catch (err) {
        if (err && err.code === 'ENOENT') throw new Error(`Not found: ${p}.${suggestNearbyFiles(abs)}`);
        throw err;
      }
      const rel = relOf(abs);
      return {
        text: JSON.stringify({ path: rel, type: st.isDirectory() ? 'directory' : 'file', size: st.size, modified: st.mtime.toISOString(), created: st.birthtime.toISOString() }, null, 2),
        meta: { path: rel, type: st.isDirectory() ? 'directory' : 'file', size: st.size }
      };
    }
  },
  {
    name: 'delete_file',
    category: 'File Write',
    description: 'Delete a single file in the project folder. Fails if the path is a folder or does not exist.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    write: true,
    run: ({ path: p }, ctx) => {
      const abs = resolveInProject(p);
      assertNotGitInternal(abs);
      let st;
      try { st = fs.statSync(abs); } catch { throw new Error(`Not found: ${p}.${suggestNearbyFiles(abs)}`); }
      if (st.isDirectory()) throw new Error('delete_file only deletes files, not folders');
      if (realpathOrAncestor(abs) === realpathOrAncestor(projectRoot)) throw new Error('Cannot delete the project folder itself');
      let prevBuf = null;
      let snapReason = '';
      if (st.size <= MAX_SINGLE_SNAPSHOT_BYTES) {
        try { prevBuf = fs.readFileSync(abs); } catch (e) { snapReason = `Could not snapshot deleted file: ${e.message}`; }
      } else {
        snapReason = `Deleted file exceeded ${formatBytesShort(MAX_SINGLE_SNAPSHOT_BYTES)} snapshot limit`;
      }
      fs.unlinkSync(abs);
      const rel = relOf(abs);
      if (ctx?.recordSnapshot) {
        ctx.recordSnapshot(
          snapReason ? [] : [{ kind: 'file', abs, rel, existed: true, prevBuf, postHash: null }],
          snapReason
        );
      }
      return { text: `Deleted ${rel}`, meta: { path: rel } };
    }
  },
  {
    name: 'move_file',
    category: 'File Write',
    description: 'Move or rename a file in the project folder (from -> to). Missing parent folders of the destination are created.',
    inputSchema: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'] },
    write: true,
    run: ({ from, to }, ctx) => {
      if (!from || !to) throw new Error('Both from and to paths are required');
      const src = resolveInProject(from);
      const dst = resolveInProject(to);
      assertNotGitInternal(src);
      assertNotGitInternal(dst);
      if (realpathOrAncestor(src) === realpathOrAncestor(projectRoot)) throw new Error('Cannot move the project folder itself');
      if (!fs.existsSync(src)) throw new Error(`Not found: ${from}.${suggestNearbyFiles(src)}`);
      const srcStat = fs.statSync(src);
      if (DISABLE_SHELL && srcStat.isDirectory() && fs.existsSync(path.join(src, '.git'))) {
        throw new Error('Moving a directory containing .git is blocked while the shell is disabled');
      }
      const dstExisted = fs.existsSync(dst);
      let dstPrevBuf = null;
      let postHash = null;
      let snapReason = '';
      if (dstExisted) {
        try {
          const dstStat = fs.statSync(dst);
          if (dstStat.isFile() && dstStat.size <= MAX_SINGLE_SNAPSHOT_BYTES) dstPrevBuf = fs.readFileSync(dst);
          else snapReason = `Overwritten destination exceeded ${formatBytesShort(MAX_SINGLE_SNAPSHOT_BYTES)} or is a directory`;
        } catch (e) {
          snapReason = `Could not snapshot destination: ${e.message}`;
        }
      }
      if (!snapReason && srcStat.isFile() && srcStat.size <= MAX_SINGLE_SNAPSHOT_BYTES) {
        try { postHash = sha256Buf(fs.readFileSync(src)); } catch {}
      }
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(src, dst);
      const srcRel = relOf(src);
      const dstRel = relOf(dst);
      if (ctx?.recordSnapshot) {
        ctx.recordSnapshot(
          snapReason ? [] : [{ kind: 'move', srcAbs: src, srcRel, dstAbs: dst, dstRel, dstExisted, dstPrevBuf, postHash }],
          snapReason
        );
      }
      return { text: `Moved ${srcRel} -> ${dstRel}`, meta: { from: srcRel, to: dstRel } };
    }
  },
  {
    name: 'create_directory',
    category: 'File Write',
    description: 'Create a directory (and any missing parents) inside the project folder.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    write: true,
    run: ({ path: p }) => {
      const abs = resolveInProject(p);
      assertNotGitInternal(abs);
      fs.mkdirSync(abs, { recursive: true });
      const rel = relOf(abs);
      return { text: `Created directory ${rel}`, meta: { path: rel } };
    }
  },
  {
    name: 'find_files',
    category: 'File Read',
    description: 'Find files by name or path (unlike search_files, which searches contents). Supports * and ? wildcards, case-insensitive.',
    inputSchema: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' }, limit: { type: 'number' } }, required: ['pattern'] },
    run: async ({ pattern, path: p, limit }) => {
      if (!pattern) throw new Error('pattern is required');
      const base = resolveInProject(p || '.');
      const isDir = (await fs.promises.stat(base)).isDirectory();
      const { files, truncated } = isDir ? await walkFiles(base) : { files: [base], truncated: false };
      const cap = Math.max(1, Math.min(Number(limit) || 200, 500));
      const wildcard = /[*?]/.test(String(pattern));
      const re = wildcard ? globToRegExp(pattern) : null;
      const needle = String(pattern).toLowerCase();
      const hits = [];
      for (const f of files) {
        const rel = relOf(f);
        const name = path.basename(f);
        const matched = re ? re.test(rel) || re.test(name) : rel.toLowerCase().includes(needle);
        if (matched) hits.push(rel);
        if (hits.length >= cap) break;
      }
      const note = truncated ? `\n\n[note: scan reached ${MAX_WALK_FILES}-file / depth-${MAX_WALK_DEPTH} limit; results may be incomplete]` : '';
      return {
        text: (hits.length ? `${hits.length} match(es):\n` + hits.join('\n') : 'No matches.') + note,
        meta: { pattern, path: relOf(base), matchCount: hits.length }
      };
    }
  },
  {
    name: 'execute_command',
    category: 'Shell',
    description: 'Run a shell command inside the project folder (cmd on Windows, sh elsewhere). Returns exit code and ANSI-stripped output (head+tail sliced if very long). Shell is OFF by default — if this errors, ask the user to enable Shell in the Easy MCP dashboard.',
    inputSchema: { type: 'object', properties: { command: { type: 'string' }, timeout_ms: { type: 'number' } }, required: ['command'] },
    shell: true,
    run: async ({ command, timeout_ms }) => {
      const r = await runCommand(command, Math.min(Number(timeout_ms) || 120000, 600000));
      const clean = sliceHeadTail(r.output, 3000, 12000);
      return {
        text: `Exit code: ${r.exitCode}\n\n${clean || '(no output)'}`,
        meta: { command, exitCode: r.exitCode }
      };
    }
  },
  {
    name: 'start_job',
    category: 'Shell',
    description: 'Start a long-running background command (dev server, watcher). Returns a job id.',
    inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    shell: true,
    run: ({ command }) => {
      const job = startJob(command);
      return { text: `Started ${job.id} (pid ${job.pid}): ${command}`, meta: { id: job.id, pid: job.pid, command } };
    }
  },
  {
    name: 'job_status',
    category: 'Shell',
    description: 'Check a background job status and recent output (ANSI-stripped).',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: ({ id }) => {
      const job = jobs.get(id);
      if (!job) throw new Error(`Unknown job: ${id}`);
      const cleanLog = stripAnsi(job.log).slice(-6000);
      return {
        text: `${job.id}: ${job.status}${job.exitCode !== null ? ` (exit ${job.exitCode})` : ''}\nCommand: ${job.command}\nStarted: ${job.startedAt}\n\n${cleanLog || '(no output yet)'}`,
        meta: { id: job.id, status: job.status, exitCode: job.exitCode }
      };
    }
  },
  {
    name: 'stop_job',
    category: 'Shell',
    description: 'Stop a background job.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: ({ id }) => {
      const job = jobs.get(id);
      if (!job) throw new Error(`Unknown job: ${id}`);
      job.status = 'stopped';
      killJob(job);
      pruneFinishedJobs();
      return { text: `Stopped ${id}`, meta: { id } };
    }
  },
  {
    name: 'list_jobs',
    category: 'Shell',
    description: 'List background jobs.',
    inputSchema: { type: 'object', properties: {} },
    run: () => ({
      text: jobs.size ? [...jobs.values()].map(j => `${j.id}: ${j.status} — ${j.command}`).join('\n') : 'No jobs.',
      meta: { count: jobs.size }
    })
  },
  {
    name: 'git_status',
    category: 'Git',
    description: 'Run git status in the project folder.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => (await runGit(['status', '--short', '--branch'])).output || '(clean)'
  },
  {
    name: 'git_diff',
    category: 'Git',
    description: 'Run git diff in the project folder (optionally for one path). Automatically excludes lockfiles/minified files unless a specific path is passed, and caps output at 25 KB. Supports staged:true (--cached) and stat_only:true (--stat).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        staged: { type: 'boolean' },
        stat_only: { type: 'boolean' }
      }
    },
    run: async ({ path: p, staged, stat_only }) => {
      const gargs = ['diff', '--no-ext-diff', '--no-textconv'];
      if (staged) gargs.push('--cached');
      if (stat_only) gargs.push('--stat');
      const rel = p ? resolveGitPath(p) : '';
      if (rel) gargs.push('--', rel);
      else gargs.push('--', '.', ...LOCKFILE_EXCLUDES);
      let out = (await runGit(gargs)).output || '(no diff)';
      if (out.length > 25000) {
        out = out.slice(0, 25000) + '\n\n[output truncated at 25,000 chars — pass path or stat_only:true to narrow down]';
      }
      return {
        text: out,
        meta: { path: rel || '', staged: !!staged, stat_only: !!stat_only }
      };
    }
  },
  {
    name: 'git_log',
    category: 'Git',
    description: 'Show recent git commits (oneline with branch decoration). Optionally limit to one path.',
    inputSchema: { type: 'object', properties: { limit: { type: 'number' }, path: { type: 'string' } } },
    run: async ({ limit, path: p }) => {
      const n = Math.max(1, Math.min(Number(limit) || 20, 100));
      const gargs = ['log', '--oneline', '--decorate', '-n', String(n)];
      const rel = p ? resolveGitPath(p) : '';
      if (rel) gargs.push('--', rel);
      return {
        text: (await runGit(gargs)).output || '(no commits yet)',
        meta: { limit: n, path: rel || '' }
      };
    }
  },
  {
    name: 'git_show',
    category: 'Git',
    description: 'Show a git commit (message and diffstat by default). Pass patch:true for the full patch (capped at 25 KB).',
    inputSchema: { type: 'object', properties: { ref: { type: 'string' }, patch: { type: 'boolean' } } },
    run: async ({ ref, patch }) => {
      const rev = String(ref || 'HEAD').trim();
      // argv array means no shell, but a leading '-' could still be parsed as a
      // git option — reject it explicitly.
      if (!rev || rev.startsWith('-') || rev.includes('\0') || /[\r\n]/.test(rev)) throw new Error('Invalid git ref');
      const gargs = ['show', '--no-ext-diff', '--no-textconv', '--format=fuller', '--stat'];
      if (patch) gargs.push('-p');
      gargs.push(rev);
      let out = (await runGit(gargs)).output || '(no output)';
      if (out.length > 25000) {
        out = out.slice(0, 25000) + '\n\n[output truncated at 25,000 chars — pass patch:false to see diffstat only]';
      }
      return {
        text: out,
        meta: { ref: rev, patch: !!patch }
      };
    }
  },
  {
    name: 'git_branches',
    category: 'Git',
    description: 'List local and remote git branches.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => (await runGit(['branch', '-a', '--no-color'])).output || '(no branches)'
  },
  {
    name: 'project_summary',
    category: 'File Read',
    description: 'Get a one-shot overview of the project: file count, detected manifests/scripts, 2-level directory tree, common file types, and git status. Useful for orienting in a new project with a single call.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => {
      const { files, truncated } = await walkFiles(projectRoot);
      const extCounts = {};
      for (const f of files) {
        const ext = path.extname(f).toLowerCase() || '(none)';
        extCounts[ext] = (extCounts[ext] || 0) + 1;
      }
      const exts = Object.entries(extCounts).sort((a, b) => b[1] - a[1]).slice(0, 12)
        .map(([e, n]) => `${e}: ${n}`).join(', ') || '(none)';
      const treeLines = listDirectoryTree(projectRoot, 2, 80);
      const manifests = detectProjectManifests(projectRoot);
      const git = await runGit(['status', '--short', '--branch']);
      const sections = [
        `Project: ${projectRoot}`,
        `Files (recursive; respects .gitignore & skips build/vendor dirs): ${files.length}${truncated ? ' (capped)' : ''}`,
        `Common file types: ${exts}`
      ];
      if (manifests.length) sections.push(`Detected stack / manifests:\n${manifests.map(m => '- ' + m).join('\n')}`);
      sections.push(`Git:\n${git.output.split('\n').slice(0, 20).join('\n') || '(not a git repo / clean)'}`);
      sections.push(`Tree (depth 2, max 80 entries):\n${treeLines.join('\n') || '(empty)'}`);
      return {
        text: sections.join('\n\n'),
        meta: { fileCount: files.length, truncated }
      };
    }
  },
  {
    name: 'fetch_url',
    category: 'Web',
    description: 'Fetch an https URL (documentation, API reference) and return readable text (HTML boilerplate stripped automatically unless raw:true). Default max_chars is 25,000 (up to 100,000).',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        max_chars: { type: 'number' },
        raw: { type: 'boolean' }
      },
      required: ['url']
    },
    run: async ({ url, max_chars, raw }) => {
      const cap = Math.max(500, Math.min(Math.floor(Number(max_chars) || 25000), 100000));
      const res = await fetchUrl(url, 0, 500000);
      const isHtml = /text\/html|application\/xhtml/i.test(res.contentType || '');
      let text = (!raw && isHtml) ? htmlToReadableText(res.body) : res.body;
      const totalChars = text.length;
      let note = '';
      if (totalChars > cap) {
        text = text.slice(0, cap);
        note = `\n\n[output truncated at ${cap.toLocaleString('en-US')} of ${totalChars.toLocaleString('en-US')} chars — pass max_chars up to 100000${isHtml && !raw ? ' or raw:true' : ''} if needed]`;
      }
      const header = `URL: ${res.finalUrl} (HTTP ${res.statusCode}, ${res.contentType || 'unknown'}${isHtml && !raw ? ', extracted text' : ''})`;
      return {
        text: `${header}\n\n${text}${note}`,
        meta: { url: res.finalUrl, statusCode: res.statusCode, contentType: res.contentType }
      };
    }
  },
  {
    name: 'run_preset',
    category: 'Shell',
    description: 'Run a human-allowlisted preset command configured in ~/.easy-mcp/config.json (executed without a shell; ANSI-stripped and head+tail sliced).',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        timeout_ms: { type: 'number' }
      },
      required: ['name']
    },
    preset: true,
    run: async ({ name, timeout_ms }) => {
      const r = await runPreset(String(name || ''), Math.min(Number(timeout_ms) || 120000, 600000));
      const clean = sliceHeadTail(r.output, 3000, 12000);
      return {
        text: `Exit code: ${r.exitCode}\n\n${clean || '(no output)'}`,
        meta: { name, exitCode: r.exitCode }
      };
    }
  },
  {
    name: 'get_current_project',
    category: 'File Read',
    description: 'Return the current project folder.',
    inputSchema: { type: 'object', properties: {} },
    run: () => ({ text: projectRoot, meta: { project: projectRoot } })
  },
  {
    name: 'set_project',
    category: 'File Write',
    description: 'Switch the project folder all tools operate on.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    run: ({ path: p }) => { setProject(p); return { text: `Project folder: ${projectRoot}`, meta: { project: projectRoot } }; }
  }
];

const FRIENDLY_TOOL_NAMES = {
  read_file: 'Read Single File',
  read_files: 'Read Multiple Files',
  file_outline: 'File Outline',
  write_file: 'Write Single File',
  write_files: 'Write Multiple Files',
  edit_file: 'Edit File',
  list_directory: 'List Directory',
  search_files: 'Search Files',
  get_file_info: 'Get File Info',
  delete_file: 'Delete File',
  move_file: 'Move / Rename File',
  create_directory: 'Create Directory',
  find_files: 'Find Files by Name',
  execute_command: 'Execute Command',
  start_job: 'Start Background Job',
  job_status: 'Check Job Status',
  stop_job: 'Stop Background Job',
  list_jobs: 'List Background Jobs',
  git_status: 'Git Status',
  git_diff: 'Git Diff',
  git_log: 'Git Commit Log',
  git_show: 'Show Git Commit',
  git_branches: 'List Git Branches',
  fetch_url: 'Fetch URL',
  run_preset: 'Run Allowlisted Preset',
  get_current_project: 'Get Current Project',
  set_project: 'Set Project',
  project_summary: 'Project Summary'
};

const TOOL_SUMMARIES = {
  read_file: 'Read a UTF-8 text file or a specific 1-based line slice with line numbers.',
  read_files: 'Batch-read up to 20 files or targeted line ranges in a single call.',
  file_outline: 'Extract functions, classes, exports, or headings with line numbers.',
  write_file: 'Create or overwrite a single text file inside the project folder.',
  write_files: 'Create or overwrite multiple text files atomically in one call.',
  edit_file: 'Apply search/replace or line-range edits (with optional batch edits).',
  list_directory: 'List files and subdirectories in a folder with compact sizes.',
  search_files: 'Search file contents across the project with optional regex and filters.',
  get_file_info: 'Get size, file/directory type, and timestamps for a path.',
  delete_file: 'Delete a single file inside the project folder (reversible via Undo).',
  move_file: 'Move or rename a file or folder inside the project directory.',
  create_directory: 'Create a folder and any missing parent directories.',
  find_files: 'Find files by filename or wildcard path pattern.',
  execute_command: 'Run a shell command inside the project folder (requires Shell ON).',
  start_job: 'Start a long-running background shell command and return a job id.',
  job_status: 'Check a background job status and view its recent output.',
  stop_job: 'Stop a running background job by job id.',
  list_jobs: 'List active and recent background jobs.',
  git_status: 'Show short git working tree status and current branch.',
  git_diff: 'Show git diff for the workspace or a path (supports staged & stat-only).',
  git_log: 'Show recent git commits with branch decorations.',
  git_show: 'Show a git commit message and diffstat (or full patch).',
  git_branches: 'List local and remote git branches.',
  fetch_url: 'Fetch a public HTTPS URL and extract readable text or raw content.',
  run_preset: 'Run a human-allowlisted preset command from ~/.easy-mcp/config.json.',
  get_current_project: 'Return the active project workspace folder path.',
  set_project: 'Switch the active project folder (available only when jail is off).',
  project_summary: 'Get a one-shot overview: file counts, stack manifests, tree, and git status.'
};
function toolSummaryOf(t) {
  if (TOOL_SUMMARIES[t.name]) return TOOL_SUMMARIES[t.name];
  const first = String(t.description || '').split(/(?<=\.)\s+/)[0] || '';
  return first.length > 110 ? first.slice(0, 107) + '…' : first;
}
function toolParamsOf(t) {
  const props = t.inputSchema && t.inputSchema.properties;
  if (!props || typeof props !== 'object') return [];
  const reqSet = new Set(Array.isArray(t.inputSchema.required) ? t.inputSchema.required : []);
  return Object.entries(props).map(([name, spec]) => ({
    name,
    type: (spec && spec.type) ? String(spec.type) : 'any',
    required: reqSet.has(name),
    description: (spec && spec.description) ? String(spec.description) : ''
  }));
}

function setProject(p) {
  const abs = path.resolve(String(p));
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error(`Not a folder: ${p}`);
  projectRoot = abs;
  const i = recentProjects.indexOf(abs);
  if (i >= 0) recentProjects.splice(i, 1);
  recentProjects.unshift(abs);
  if (recentProjects.length > 12) recentProjects.length = 12;
  saveRecents();
}

function removeRecentProject(p) {
  const target = String(p || '');
  if (!target) throw new Error('Missing workspace path');
  const abs = path.resolve(target);
  if (abs === projectRoot || target === projectRoot) {
    throw new Error('Cannot remove the currently active workspace');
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

const READ_ONLY_TOOLS = new Set(['read_file', 'read_files', 'file_outline', 'list_directory', 'search_files', 'get_file_info', 'find_files', 'job_status', 'list_jobs', 'git_status', 'git_diff', 'git_log', 'git_show', 'git_branches', 'project_summary', 'fetch_url', 'get_current_project']);
const TOOL_CATEGORIES = ['File Read', 'File Write', 'Git', 'Web', 'Shell'];
function broadcastToolsListChanged() {
  const payload = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n\n`;
  for (const res of sseSessions.values()) {
    try { res.write(payload); } catch {}
  }
}
function toolList() {
  // The AI must not move its own jail: set_project is hidden while the folder
  // jail is on (the human switches projects in the dashboard instead).
  // run_preset is hidden unless presets are configured in ~/.easy-mcp/config.json.
  const presetNames = Object.keys(loadPresets());
  return TOOLS.filter(t => {
    if (!SKIP_JAIL && t.name === 'set_project') return false;
    if (t.name === 'run_preset' && presetNames.length === 0) return false;
    if (disabledTools.has(t.name)) return false;
    return true;
  }).map(t => ({
    name: t.name,
    description: t.name === 'run_preset'
      ? `${t.description} Available presets: ${presetNames.join(', ')}.`
      : t.description,
    inputSchema: t.inputSchema,
    annotations: READ_ONLY_TOOLS.has(t.name)
      ? { readOnlyHint: true, destructiveHint: false, openWorldHint: t.name === 'fetch_url' }
      : { readOnlyHint: false, destructiveHint: true, openWorldHint: false }
  }));
}

async function callTool(name, toolArgs, sessionId, source, userAgent) {
  const t0 = Date.now();
  const id = ++callSeq;
  const ts = new Date().toISOString();
  let argsPreview = '';
  try { argsPreview = JSON.stringify(toolArgs ?? {}).slice(0, 400); } catch { argsPreview = String(toolArgs).slice(0, 400); }
  inFlightCalls.set(id, {
    id,
    ts,
    startedAt: t0,
    tool: String(name || '(unknown)'),
    summary: formatCallSummary(name, toolArgs, null),
    args: argsPreview,
    sessionId: sessionId ? String(sessionId).slice(0, 8) : '',
    source: source || 'MCP',
    ua: String(userAgent || '').slice(0, 200)
  });
  try {
    const tool = TOOLS.find(t => t.name === name);
    if (!tool) throw new Error(`Unknown tool: ${name}`);
    if (disabledTools.has(name)) throw new Error(`Tool "${name}" is currently disabled in the Easy MCP dashboard`);
    if (name === 'set_project' && !SKIP_JAIL) throw new Error('set_project is disabled while the folder jail is on; switch projects in the Easy MCP dashboard');
    if (READ_ONLY && (tool.write || tool.shell || tool.preset)) throw new Error('Server is read-only (file writes and command execution are blocked)');
    if (DISABLE_SHELL && tool.shell) throw new Error('Shell is off (the default). If you need to run tests or a build, ask the user to turn on Shell in the Easy MCP dashboard.');
    const ctx = {
      callId: id,
      recordSnapshot: (entries, unavailableReason) => recordCallSnapshot(id, name, entries, unavailableReason)
    };
    const raw = await tool.run(toolArgs || {}, ctx);
    const isRich = raw && typeof raw === 'object' && typeof raw.text === 'string';
    const text = isRich ? raw.text : String(raw);
    const meta = isRich ? (raw.meta || null) : null;
    recordCall(name, true, Date.now() - t0, { id, ts, args: toolArgs, meta, sessionId, source, userAgent });
    return text;
  } catch (err) {
    recordCall(name, false, Date.now() - t0, { id, ts, args: toolArgs, error: err.message, sessionId, source, userAgent });
    throw err;
  } finally {
    inFlightCalls.delete(id);
  }
}

// ---------------------------------------------------------------------------
// MCP JSON-RPC
// ---------------------------------------------------------------------------

async function handleRpc(msg, sessionId, source, userAgent) {
  const { id, method, params } = msg || {};
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: params?.protocolVersion || '2025-03-26',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'Easy MCP', version: VERSION }
      });
    case 'notifications/initialized':
      return null;
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: toolList() });
    case 'tools/call': {
      try {
        const text = await callTool(params?.name, params?.arguments, sessionId, source, userAgent);
        return reply({ content: [{ type: 'text', text }], isError: false });
      } catch (err) {
        return reply({ content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true });
      }
    }
    default:
      return id === undefined ? null : fail(-32601, `Method not found: ${method}`);
  }
}

// ---------------------------------------------------------------------------
// SSE & Streamable HTTP sessions
// ---------------------------------------------------------------------------

const SESSION_IDLE_MS = 45 * 60 * 1000;      // 45 minutes for active HTTP sessions
const SESSION_PROBE_IDLE_MS = 2 * 60 * 1000; // 2 minutes for 0-call init probes
const MAX_MCP_SESSIONS = 50;
const MAX_SSE_SESSIONS = 50;
const MAX_RPC_BATCH = 25;

const sseSessions = new Map(); // sessionId -> res (legacy / streamable SSE)
const sseSessionTokens = new Map(); // sessionId -> per-session token sent in SSE endpoint URLs (never the master TOKEN)
const mcpSessions = new Map(); // sessionId -> { createdAt, lastActivity, calls } (Streamable HTTP)
const sseSessionMeta = new Map(); // sessionId -> { kind, createdAt, lastActivity, calls }
const sessionEvents = []; // { ts, kind, action, id }
function logSessionEvent(kind, action, id) {
  sessionEvents.unshift({ ts: new Date().toISOString(), kind, action, id: String(id).slice(0, 8) });
  if (sessionEvents.length > 60) sessionEvents.length = 60;
}
function noteSessionActivity(sessionId) {
  if (!sessionId) return;
  const m = mcpSessions.get(sessionId) || sseSessionMeta.get(sessionId);
  if (m) { m.lastActivity = Date.now(); m.calls = (m.calls || 0) + 1; }
}
function pruneIdleSessions() {
  const now = Date.now();
  for (const [id, m] of mcpSessions) {
    const idleLimit = (m.calls || 0) > 0 ? SESSION_IDLE_MS : SESSION_PROBE_IDLE_MS;
    if (now - (m.lastActivity || m.createdAt) > idleLimit) {
      mcpSessions.delete(id);
      logSessionEvent('streamable-http', 'expired', id);
    }
  }
  if (mcpSessions.size > MAX_MCP_SESSIONS) {
    const oldest = [...mcpSessions.entries()].sort((a, b) => (a[1].lastActivity || a[1].createdAt) - (b[1].lastActivity || b[1].createdAt));
    for (const [id] of oldest.slice(0, mcpSessions.size - MAX_MCP_SESSIONS)) {
      mcpSessions.delete(id);
      logSessionEvent('streamable-http', 'evicted', id);
    }
  }
}
function clearTrackedSessions() {
  const count = mcpSessions.size + sseSessions.size;
  for (const res of sseSessions.values()) { try { res.end(); } catch {} }
  sseSessions.clear();
  sseSessionTokens.clear();
  mcpSessions.clear();
  sseSessionMeta.clear();
  sessionEvents.length = 0;
  return count;
}

// ---------------------------------------------------------------------------
// Dashboard restart
// ---------------------------------------------------------------------------

// "Quick restart" clears runtime activity without dropping the listener or the
// tunnel, so the dashboard link and the AI connector link stay valid.
function softRestart() {
  for (const [id, job] of jobs) {
    if (job.status === 'running') killJob(job);
  }
  jobs.clear();
  jobSeq = 0;
  clearTrackedSessions();
  recentCalls.length = 0;
  callSnapshots.clear();
  transportErrors.length = 0;
  serverLogs.length = 0;
  logSeq = 0;
  totalCalls = 0;
  totalErrors = 0;
  callSeq = 0;
  startedAt = Date.now();
  console.log('Dashboard: quick restart (sessions, history and jobs cleared)');
}

// "Full restart" re-reads the code from disk. A helper process waits for this
// process to release its port, then launches a detached replacement preserving
// current dashboard state (project folder, toggles, tunnel mode in config.json).
function scheduleFullRestart() {
  const launcher = path.join(__dirname, 'easy-mcp.js');
  const cmd = fs.existsSync(launcher)
    ? [
        process.execPath,
        launcher,
        projectRoot,
        '--port', String(PORT),
        '--no-open',
        ...(READ_ONLY ? ['--read-only'] : []),
        ...(!DISABLE_SHELL ? ['--enable-shell'] : []),
        ...(!PROTECT_SECRETS ? ['--allow-secrets'] : []),
        ...(SKIP_JAIL ? ['--dangerously-skip-jail'] : []),
        ...(tunnelMode === 'none' ? ['--no-tunnel'] : [])
      ]
    : [process.execPath, __filename, ...process.argv.slice(2)];
  const restartEnv = { ...process.env };
  delete restartEnv.EASY_MCP_TUNNEL; // Respect ~/.easy-mcp/config.json (or --no-tunnel flag above)
  if (!TOKEN_EXPLICIT_OVERRIDE) {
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
  setTimeout(() => {
    try { stopTunnel(); } catch {}
    clearPidFile();
    saveOAuthSync();
    try {
      server.close(() => process.exit(0));
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    } catch { process.exit(0); }
    setTimeout(() => process.exit(0), 500).unref();
  }, 300);
}

// ---------------------------------------------------------------------------
// Native folder picker (server runs on the user's own machine)
// ---------------------------------------------------------------------------

let activePicker = null;

const WIN32_MODERN_PICKER_PS = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$initDir = $env:EASY_MCP_PICK_INIT
$f = New-Object System.Windows.Forms.Form
$f.TopMost = $true
$f.StartPosition = 'CenterScreen'
$f.FormBorderStyle = 'None'
$f.Width = 1
$f.Height = 1
$f.Opacity = 0
$f.ShowInTaskbar = $true
$f.Text = 'Select project folder'
$f.Show()
$f.Activate()
try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class EasyMcpModernFolderPicker {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
  private class FileOpenDialogRCW {}

  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IFileDialog {
    [PreserveSig] uint Show(IntPtr parent);
    void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
    void SetFileTypeIndex(uint iFileType);
    void GetFileTypeIndex(out uint piFileType);
    void Advise(IntPtr pfde, out uint pdwCookie);
    void Unadvise(uint dwCookie);
    void SetOptions(uint fos);
    void GetOptions(out uint pfos);
    void SetDefaultFolder(IShellItem psi);
    void SetFolder(IShellItem psi);
    void GetFolder(out IShellItem ppsi);
    void GetCurrentSelection(out IShellItem ppsi);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
    void GetResult(out IShellItem ppsi);
    void AddPlace(IShellItem psi, int alignment);
    void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
    void Close(int hr);
    void SetClientGuid(ref Guid guid);
    void ClearClientData();
    void SetFilter(IntPtr pFilter);
  }

  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IShellItem {
    void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
    void GetParent(out IShellItem ppsi);
    void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
    void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
    void Compare(IShellItem psi, uint hint, out int piOrder);
  }

  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = true)]
  private static extern int SHCreateItemFromParsingName(string pszPath, IntPtr pbc, ref Guid riid, out IShellItem ppv);

  public static string Pick(IntPtr owner, string title, string initialDir, out bool cancelled) {
    cancelled = false;
    var dlg = (IFileDialog)new FileOpenDialogRCW();
    try {
      uint opts;
      dlg.GetOptions(out opts);
      dlg.SetOptions(opts | 0x00000020u | 0x00000040u | 0x00000008u | 0x00000800u);
      dlg.SetTitle(title);
      if (!string.IsNullOrEmpty(initialDir) && System.IO.Directory.Exists(initialDir)) {
        Guid iid = typeof(IShellItem).GUID;
        IShellItem initItem;
        if (SHCreateItemFromParsingName(initialDir, IntPtr.Zero, ref iid, out initItem) == 0 && initItem != null) {
          try { dlg.SetFolder(initItem); } finally { Marshal.ReleaseComObject(initItem); }
        }
      }
      uint hr = dlg.Show(owner);
      if (hr == 0x800704C7u) { cancelled = true; return null; }
      if (hr != 0u) Marshal.ThrowExceptionForHR((int)hr);
      IShellItem result;
      dlg.GetResult(out result);
      try {
        string path;
        result.GetDisplayName(0x80058000u, out path);
        return path;
      } finally {
        Marshal.ReleaseComObject(result);
      }
    } finally {
      Marshal.ReleaseComObject(dlg);
    }
  }
}
'@
  $cancelled = $false
  $picked = [EasyMcpModernFolderPicker]::Pick($f.Handle, 'Select project folder', $initDir, [ref]$cancelled)
  if ($cancelled) { exit 2 }
  if ($picked) { [Console]::Out.Write($picked); exit 0 }
  exit 2
} catch {
  $d = New-Object System.Windows.Forms.FolderBrowserDialog
  $d.Description = 'Select project folder'
  $d.ShowNewFolderButton = $true
  if ($initDir -and (Test-Path -LiteralPath $initDir)) { $d.SelectedPath = $initDir }
  try {
    if ($d.ShowDialog($f) -eq [System.Windows.Forms.DialogResult]::OK) {
      [Console]::Out.Write($d.SelectedPath)
      exit 0
    } else {
      exit 2
    }
  } finally {
    $d.Dispose()
  }
} finally {
  $f.Close()
  $f.Dispose()
}
`;

function pickFolderNative({ signal, timeoutMs = 90000 } = {}) {
  if (activePicker) return Promise.resolve({ status: 'busy', path: null });
  return new Promise((resolve) => {
    const initDir = (projectRoot && fs.existsSync(projectRoot)) ? projectRoot : os.homedir();
    const pickerEnv = { ...process.env, EASY_MCP_PICK_INIT: initDir };
    const candidates = [];
    if (process.platform === 'win32') {
      const sysRoot = process.env.SystemRoot || 'C:\\Windows';
      const psExe = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const encoded = Buffer.from(WIN32_MODERN_PICKER_PS, 'utf16le').toString('base64');
      candidates.push({
        file: psExe,
        args: ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-STA', '-EncodedCommand', encoded]
      });
    } else if (process.platform === 'darwin') {
      candidates.push({
        file: 'osascript',
        args: ['-e', 'set initPath to system attribute "EASY_MCP_PICK_INIT"\ntry\nPOSIX path of (choose folder with prompt "Select project folder" default location (POSIX file initPath))\non error number -128\nerror number -128\non error\nPOSIX path of (choose folder with prompt "Select project folder")\nend try']
      });
    } else {
      const initSlash = initDir.endsWith('/') ? initDir : initDir + '/';
      candidates.push({ file: 'zenity', args: ['--file-selection', '--directory', '--title=Select project folder', `--filename=${initSlash}`] });
      candidates.push({ file: 'kdialog', args: ['--getexistingdirectory', initDir, '--title', 'Select project folder'] });
    }

    let settled = false, timedOut = false, aborted = false;
    let currentChild = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (activePicker === currentChild) activePicker = null;
      resolve(result);
    };
    const killChild = () => { try { currentChild?.kill(); } catch {} };
    const onAbort = () => { aborted = true; killChild(); finish({ status: 'cancelled', path: null }); };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => { timedOut = true; killChild(); finish({ status: 'timeout', path: null }); }, timeoutMs);

    const launchCandidate = (idx) => {
      if (settled) return;
      const spec = candidates[idx];
      const child = spawn(spec.file, spec.args, { windowsHide: true, env: pickerEnv, stdio: ['ignore', 'pipe', 'pipe'] });
      currentChild = child;
      activePicker = child;
      let out = '', err = '';
      child.stdout.on('data', d => { out += d.toString('utf8'); });
      child.stderr.on('data', d => { if (err.length < 8192) err += d.toString('utf8'); });
      child.on('error', e => {
        if (e && e.code === 'ENOENT' && idx + 1 < candidates.length) {
          return launchCandidate(idx + 1);
        }
        finish({ status: 'error', path: null, error: e.message });
      });
      child.on('close', (code) => {
        if (timedOut || aborted || currentChild !== child) return;
        const picked = out.trim();
        if (code === 0 && picked) return finish({ status: 'ok', path: picked });
        const isCancel =
          (process.platform === 'win32' && (code === 2 || (code === 0 && !picked && !err.trim()))) ||
          (process.platform === 'darwin' && code === 1 && err.includes('-128')) ||
          (process.platform !== 'win32' && process.platform !== 'darwin' && code === 1);
        if (isCancel) return finish({ status: 'cancelled', path: null });
        const detail = err.trim() || `Picker exited with code ${code}`;
        console.error('[pick-folder] failed:', detail);
        finish({ status: 'error', path: null, error: detail });
      });
    };
    launchCandidate(0);
  });
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

function sendJson(res, code, obj) {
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
        finish(new HttpError(413, 'Request body too large'));
        req.resume();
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
const PUBLIC_PATHS = new Set([
  '/.well-known/oauth-authorization-server',
  '/.well-known/openid-configuration',
  '/.well-known/oauth-protected-resource',
  '/oauth/register',
  '/oauth/authorize',
  '/oauth/authorize/status',
  '/oauth/authorize/complete',
  '/oauth/token'
]);
function isPublicPath(p) {
  return PUBLIC_PATHS.has(p) || p.startsWith('/.well-known/oauth-protected-resource/');
}
function bearerOf(req, url) {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7)
    : (req.headers['x-easy-mcp-token'] || url.searchParams.get('token') || req._pathToken || '');
}
function authorized(req, url) {
  if (!TOKEN) return false; // fail closed
  const given = bearerOf(req, url);
  if (!given) return false;
  if (safeEqual(given, TOKEN)) return true;
  const sid = url.searchParams.get('sessionId');
  if (sid && sseSessionTokens.has(sid) && safeEqual(given, sseSessionTokens.get(sid))) return true;
  const rec = oauthTokens.get(sha256hex(given));
  if (rec && rec.type === 'access' && (!rec.exp || rec.exp > Date.now())) {
    const now = Date.now();
    if (!rec.lastUsedAt || now - rec.lastUsedAt > 60000) {
      rec.lastUsedAt = now;
      const client = rec.clientId ? oauthClients.get(rec.clientId) : null;
      if (client) client.lastUsedAt = now;
      saveOAuth();
    }
    return true;
  }
  return false;
}
// Dashboard control plane: loopback Host + no tunnel/proxy headers. (Both
// cloudflared and Tailscale Funnel proxy from 127.0.0.1, so the socket IP
// alone cannot tell local from remote — Host + proxy headers can.)
function isLoopbackHost(host) {
  const h = String(host || '').toLowerCase();
  return h === `127.0.0.1:${PORT}` || h === `localhost:${PORT}` || h === `[::1]:${PORT}` || h === '127.0.0.1' || h === 'localhost' || h === '[::1]';
}
function hasTunnelHeaders(req) {
  const h = req.headers;
  return !!(h['cf-connecting-ip'] || h['cf-ray'] || h['x-forwarded-for'] || h['x-forwarded-host'] || h['forwarded'] || h['tailscale-user-login']);
}
function isLocalAdminRequest(req) {
  return isLoopbackHost(req.headers.host) && !hasTunnelHeaders(req);
}
function hostAllowed(req) {
  if (isLoopbackHost(req.headers.host)) return true;
  if (publicUrl) {
    try { return String(req.headers.host || '').toLowerCase() === new URL(publicUrl).host.toLowerCase(); } catch {}
  }
  return false;
}

function dashboardData() {
  pruneIdleSessions();
  pruneOAuthTokens();
  prunePendingOAuthRequests();
  const exposedTools = toolList();
  const exposedNames = new Set(exposedTools.map(t => t.name));
  const sessions = [
    ...[...mcpSessions.entries()].map(([id, m]) => ({
      kind: 'streamable-http', id: id.slice(0, 8),
      createdAt: new Date(m.createdAt).toISOString(),
      lastActivity: new Date(m.lastActivity || m.createdAt).toISOString(),
      calls: m.calls || 0,
      _ts: m.lastActivity || m.createdAt
    })),
    ...[...sseSessionMeta.entries()].map(([id, m]) => ({
      kind: m.kind, id: id.slice(0, 8),
      createdAt: new Date(m.createdAt).toISOString(),
      lastActivity: new Date(m.lastActivity || m.createdAt).toISOString(),
      calls: m.calls || 0,
      _ts: m.lastActivity || m.createdAt
    }))
  ].sort((a, b) => b._ts - a._ts).map(({ _ts, ...s }) => s);

  const now = Date.now();
  let oauthActiveAccessTokens = 0;
  let oauthActiveRefreshTokens = 0;
  const clientAccessExp = new Map();
  const clientHasRefresh = new Set();
  for (const rec of oauthTokens.values()) {
    if (!rec || (rec.exp && rec.exp <= now)) continue;
    if (rec.type === 'access') {
      oauthActiveAccessTokens++;
      if (rec.clientId && rec.exp) {
        const prev = clientAccessExp.get(rec.clientId) || 0;
        if (rec.exp > prev) clientAccessExp.set(rec.clientId, rec.exp);
      }
    } else if (rec.type === 'refresh') {
      oauthActiveRefreshTokens++;
      if (rec.clientId) clientHasRefresh.add(rec.clientId);
    }
  }
  const approvedClients = [...oauthClients.entries()]
    .filter(([, c]) => c && c.authorizedAt)
    .map(([id, c]) => ({
      id,
      name: c.name || (Array.isArray(c.redirectHosts) && c.redirectHosts[0]) || 'Unnamed MCP Client',
      clientUri: c.clientUri || '',
      redirectHosts: Array.isArray(c.redirectHosts) ? c.redirectHosts : [],
      authorizedAt: new Date(c.authorizedAt).toISOString(),
      lastUsedAt: c.lastUsedAt ? new Date(c.lastUsedAt).toISOString() : null,
      accessTokenExpiresAt: clientAccessExp.has(id) ? new Date(clientAccessExp.get(id)).toISOString() : null,
      hasRefreshToken: clientHasRefresh.has(id)
    }))
    .sort((a, b) => new Date(b.authorizedAt).getTime() - new Date(a.authorizedAt).getTime());

  const pendingApprovals = [...pendingOAuthRequests.entries()]
    .filter(([, p]) => p && p.status === 'pending' && p.exp > now)
    .map(([reqId, p]) => ({
      reqId,
      verifyCode: p.verifyCode,
      clientId: p.clientId,
      clientName: p.clientName || p.redirectHost || 'Unnamed MCP Client',
      clientUri: p.clientUri || '',
      redirectHost: p.redirectHost || '',
      redirectUri: p.redirectUri,
      isLoopback: !!p.isLoopback,
      createdAt: new Date(p.createdAt || now).toISOString(),
      expiresAt: new Date(p.exp).toISOString()
    }))
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  const activeKeyObj = activeKeyId ? keyStore.keys.find(k => k.id === activeKeyId) : null;

  return {
    status: 'online',
    version: VERSION,
    project: projectRoot,
    recentProjects,
    readOnly: READ_ONLY,
    disableShell: DISABLE_SHELL,
    skipJail: SKIP_JAIL,
    protectSecrets: PROTECT_SECRETS,
    toolsCount: exposedTools.length,
    toolLabels: FRIENDLY_TOOL_NAMES,
    toolCategories: TOOL_CATEGORIES,
    allTools: TOOLS.map(t => ({
      name: t.name,
      category: t.category || 'Other',
      summary: toolSummaryOf(t),
      description: t.description,
      write: !!t.write,
      shell: !!t.shell,
      params: toolParamsOf(t),
      disabled: disabledTools.has(t.name),
      hidden: !exposedNames.has(t.name)
    })),
    activeSessions: sessions.length,
    sessions,
    sessionEvents: sessionEvents.slice(0, 30),
    startedAt: new Date(startedAt).toISOString(),
    totalCalls,
    totalErrors,
    inFlightCalls: [...inFlightCalls.values()].sort((a, b) => b.id - a.id).map(c => ({
      id: c.id,
      ts: c.ts,
      tool: c.tool,
      summary: c.summary,
      elapsedMs: Date.now() - c.startedAt,
      sessionId: c.sessionId,
      source: c.source
    })),
    transportErrors: transportErrors.slice(0, 40),
    jobs: [...jobs.values()].map(j => ({ id: j.id, command: j.command, status: j.status, startedAt: j.startedAt })),
    tunnelMode,
    tunnelError: tunnelError || null,
    tunnelErrorSeverity: tunnelError ? (tunnelErrorSeverity || 'error') : null,
    mcpBaseUrl: publicUrl ? `${publicUrl}/mcp` : null,
    mcpUrl: publicUrl ? `${publicUrl}/mcp${TOKEN ? '/' + TOKEN : ''}` : null,
    includeTokenInLink: INCLUDE_TOKEN_IN_LINK,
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
    oauthApprovedClients: approvedClients.length,
    oauthClients: approvedClients,
    oauthActiveAccessTokens,
    oauthActiveRefreshTokens,
    oauthActiveTokens: oauthActiveAccessTokens + oauthActiveRefreshTokens,
    masterToken: TOKEN,
    serverLogs: serverLogs.slice(-250),
    recentCalls: recentCalls.map(({ argsFull, errorFull, ua, ...summary }) => {
      const snap = getSnapshotMeta(summary.id);
      return { ...summary, canRevert: snap.canRevert, reverted: snap.reverted };
    })
  };
}

const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Easy MCP</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Cinzel+Decorative:wght@700;900&family=Cinzel:wght@600;700;900&family=Plus+Jakarta+Sans:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>
  :root {
    color-scheme: dark light;
    --bg: #0d0c0a;
    --card: #151311;
    --card-elevated: #1a1715;
    --border: #29241f;
    --border-hover: #423930;
    --text: #f5f0eb;
    --muted: #96897b;
    --gold: #f59e0b;
    --flame: #ea580c;
    --flame-dark: #9a2c04;
    --ok: #22c55e;
    --err: #ef4444;
    --accent-glow: rgba(234, 88, 12, 0.18);
    --gold-glow: rgba(245, 158, 11, 0.15);
    --input-bg: #100f0d;
    --radius: 14px;
    --radius-sm: 8px;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #faf7f2;
      --card: #ffffff;
      --card-elevated: #fcfbfa;
      --border: #e8e0d5;
      --border-hover: #cbbfb0;
      --text: #1d1916;
      --muted: #847566;
      --input-bg: #f5f0e8;
      --accent-glow: rgba(234, 88, 12, 0.08);
      --gold-glow: rgba(245, 158, 11, 0.08);
    }
  }

  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: 'Plus Jakarta Sans', system-ui, -apple-system, sans-serif;
    background: var(--bg);
    color: var(--text);
    -webkit-font-smoothing: antialiased;
    min-height: 100vh;
    padding: 36px 20px 60px;
    background-image: 
      radial-gradient(ellipse 60% 40% at 50% -10%, rgba(234, 88, 12, 0.12), transparent 70%),
      radial-gradient(circle at 10% 20%, rgba(245, 158, 11, 0.04), transparent 40%);
  }

  .container {
    max-width: 960px;
    margin: 0 auto;
  }

  /* Hero Section */
  .hero {
    text-align: center;
    padding: 10px 0 32px;
    position: relative;
  }
  .hero-badge {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 5px 14px;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--gold);
    box-shadow: 0 2px 10px var(--gold-glow);
    margin-bottom: 14px;
    max-width: min(100%, 760px);
  }
  .hero-badge #statusLine {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .hero-badge .status-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--ok);
    box-shadow: 0 0 8px var(--ok);
    animation: pulse 2.2s infinite ease-in-out;
  }
  @keyframes pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.4; transform: scale(0.85); }
  }

  /* Mortal Kombat Inspired Title */
  .logo-mk {
    font-family: 'Cinzel Decorative', 'Cinzel', serif;
    font-size: 42px;
    font-weight: 900;
    letter-spacing: 0.18em;
    text-transform: uppercase;
    background: linear-gradient(180deg, #FFF7ED 0%, #FDE68A 25%, #F59E0B 55%, #D9480F 82%, #7C1D05 100%);
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
    filter: drop-shadow(0 4px 18px rgba(217, 72, 15, 0.35));
    line-height: 1.1;
    margin-bottom: 10px;
    position: relative;
    display: inline-block;
  }
  .logo-mk::after {
    content: '';
    position: absolute;
    bottom: -6px;
    left: 20%;
    right: 20%;
    height: 1.5px;
    background: linear-gradient(90deg, transparent, var(--flame), var(--gold), transparent);
  }

  .hero-subtitle {
    font-size: 14.5px;
    font-weight: 500;
    color: var(--muted);
    letter-spacing: 0.02em;
    margin-top: 14px;
  }
  .hero-subtitle strong {
    color: var(--text);
    font-weight: 600;
  }
  .hero-subtitle .glow-text {
    background: linear-gradient(135deg, #F59E0B, #EA580C);
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
    font-weight: 700;
  }

  /* Grid Layout (Desktop 2-column) */
  .grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 16px;
  }
  .grid > * { min-width: 0; }
  .span-full {
    grid-column: 1 / -1;
  }
  @media (max-width: 720px) {
    .grid { grid-template-columns: 1fr; }
    .span-full { grid-column: auto; }
    .logo-mk { font-size: 32px; letter-spacing: 0.12em; }
    .oauth-clients-list { min-height: 0; }
  }
  .workspace-card, .security-card {
    display: flex;
    flex-direction: column;
  }
  .security-card .telemetry-row {
    margin-top: auto;
    padding-top: 14px;
    border-top: 1px solid var(--border);
  }

  /* Cards */
  .card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    min-width: 0;
    padding: 22px;
    transition: all 0.2s ease;
    position: relative;
    box-shadow: 0 4px 20px rgba(0,0,0,0.15);
  }
  .card:hover {
    border-color: var(--border-hover);
    box-shadow: 0 6px 24px var(--accent-glow);
  }
  .card-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 16px;
  }
  .card-title {
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.12em;
    color: var(--muted);
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .card-title svg {
    color: var(--gold);
    width: 14px;
    height: 14px;
  }
  .card-title .title-sep { color: var(--border-hover); font-weight: 400; }
  .card-title .folder-name {
    text-transform: none;
    letter-spacing: 0;
    color: var(--gold);
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* Input & Button Groups */
  .input-row {
    display: flex;
    gap: 8px;
  }
  .input-text {
    flex: 1;
    min-width: 0;
    padding: 11px 14px;
    background: var(--input-bg);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text);
    font-family: 'JetBrains Mono', monospace;
    font-size: 12px;
    outline: none;
    transition: border-color 0.15s, box-shadow 0.15s;
  }
  .input-text:focus {
    border-color: var(--gold);
    box-shadow: 0 0 0 2px var(--gold-glow);
  }

  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    padding: 10px 18px;
    font-family: 'Plus Jakarta Sans', sans-serif;
    font-size: 12.5px;
    font-weight: 600;
    border-radius: var(--radius-sm);
    cursor: pointer;
    border: 1px solid var(--border);
    background: var(--card-elevated);
    color: var(--text);
    transition: all 0.15s ease;
    white-space: nowrap;
    text-decoration: none;
  }
  .btn:hover {
    background: var(--border-hover);
    transform: translateY(-1px);
  }
  .btn-primary {
    background: linear-gradient(135deg, #f59e0b, #d9480f);
    border-color: #d9480f;
    color: #fff;
    box-shadow: 0 2px 10px rgba(217, 72, 15, 0.3);
  }
  .btn-primary:hover {
    background: linear-gradient(135deg, #fbbf24, #ea580c);
    box-shadow: 0 4px 14px rgba(217, 72, 15, 0.45);
  }
  .btn-danger-ghost { border-color: rgba(229,72,77,.45); color: #f07174; }
  .btn-danger-ghost:hover { background: rgba(229,72,77,.12); }
  .btn:disabled { opacity: .55; cursor: not-allowed; transform: none; }
  .tun-group { display: inline-flex; border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
  .tun-btn {
    padding: 7px 14px; font-size: 12.5px; border: none; cursor: pointer;
    background: transparent; color: inherit; font-family: inherit; font-weight: 400;
    transition: background 0.15s ease, color 0.15s ease;
  }
  .tun-btn.active {
    background: linear-gradient(135deg, var(--gold), var(--flame));
    color: #fff; font-weight: 600;
  }
  .session-controls { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .check-pill {
    display: inline-flex; align-items: center; gap: 5px; font-size: 11px;
    color: var(--muted); cursor: pointer; user-select: none;
  }
  .check-pill input { accent-color: var(--gold); cursor: pointer; }

  /* Quick Connect Connectors Strip */
  .connectors-strip {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: 10px;
    margin-top: 14px;
  }
  .connector-card {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 11px 15px;
    border-radius: var(--radius-sm);
    background: var(--card-elevated);
    border: 1px solid var(--border);
    color: var(--text);
    text-decoration: none;
    transition: all 0.15s ease;
  }
  .connector-card:hover {
    transform: translateY(-2px);
    border-color: var(--gold);
    box-shadow: 0 4px 14px rgba(0,0,0,0.25);
  }
  .connector-card svg {
    width: 22px;
    height: 22px;
    flex-shrink: 0;
  }
  .connector-info {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .connector-info .c-name {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text);
    line-height: 1.2;
  }
  .connector-info .c-step {
    font-size: 10px;
    color: var(--muted);
    margin-top: 3px;
    letter-spacing: 0.02em;
    font-family: 'JetBrains Mono', monospace;
  }

  /* Recent Projects */
  .recents-label {
    font-size: 10.5px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.1em;
    color: var(--muted);
    margin: 16px 0 8px;
  }
  .recent-item {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    padding: 0 8px 0 0;
    margin-bottom: 5px;
    background: var(--input-bg);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text);
    font-family: 'JetBrains Mono', monospace;
    font-size: 11.5px;
    transition: all 0.15s;
    overflow: hidden;
  }
  .recent-select {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    text-align: left;
    padding: 9px 12px;
    background: none;
    border: none;
    color: inherit;
    font: inherit;
    cursor: pointer;
    overflow: hidden;
  }
  .recent-item .recent-path {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .recent-del {
    flex-shrink: 0;
    width: 22px;
    height: 22px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid transparent;
    border-radius: 5px;
    background: transparent;
    color: var(--muted);
    font-size: 14px;
    line-height: 1;
    cursor: pointer;
    opacity: 0.55;
    transition: all 0.15s;
  }
  .recent-item:hover .recent-del { opacity: 1; }
  .recent-del:hover {
    color: #f07174;
    border-color: rgba(229,72,77,.45);
    background: rgba(229,72,77,.12);
  }
  .recent-item:hover {
    background: var(--card-elevated);
    border-color: var(--muted);
  }
  .recent-item.active {
    border-color: var(--gold);
    background: rgba(245, 158, 11, 0.08);
  }
  .recent-item .tag {
    margin-left: auto;
    flex-shrink: 0;
    font-family: 'Plus Jakarta Sans', sans-serif;
    font-size: 9px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: #fff;
    padding: 2px 7px;
    background: linear-gradient(135deg, #f59e0b, #ea580c);
    border-radius: 4px;
  }

  /* Toggle Settings */
  .toggle-group {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .toggle-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 10px 0;
    border-bottom: 1px solid var(--border);
  }
  .toggle-item:last-child {
    border-bottom: none;
    padding-bottom: 0;
  }
  .toggle-item:first-child {
    padding-top: 0;
  }
  .toggle-meta .t-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
  }
  .toggle-meta .t-desc {
    font-size: 11.5px;
    color: var(--muted);
    margin-top: 2px;
  }

  /* Hover tooltip on toggle rows */
  .toggle-item { position: relative; }
  .toggle-item[data-tip]:hover::after {
    content: attr(data-tip);
    position: absolute;
    left: 0;
    bottom: calc(100% + 6px);
    max-width: 320px;
    background: var(--card, #171512);
    color: var(--text);
    border: 1px solid rgba(245,158,11,.45);
    border-radius: 10px;
    padding: 8px 10px;
    font-size: 11.5px;
    line-height: 1.45;
    box-shadow: 0 10px 30px rgba(0,0,0,.45);
    z-index: 50;
    pointer-events: none;
  }

  /* First-visit intro */
  #introOverlay {
    position: fixed; inset: 0; z-index: 1000;
    background: rgba(0,0,0,.55);
    display: none; align-items: center; justify-content: center;
    padding: 16px;
  }
  #introCard {
    max-width: 560px; width: 100%;
    background: var(--card, #171512);
    border: 1px solid rgba(245,158,11,.45);
    border-radius: 16px;
    padding: 22px 24px;
    box-shadow: 0 16px 48px rgba(0,0,0,.5);
  }
  #introCard h2 { font-size: 18px; margin: 0 0 12px; color: var(--text); }
  #introCard p { font-size: 13px; line-height: 1.55; color: var(--muted); margin: 0 0 10px; }
  #introCard strong { color: var(--text); }

  /* Switch */
  .switch {
    position: relative;
    width: 44px;
    height: 24px;
    flex-shrink: 0;
    margin-left: 14px;
  }
  .switch input {
    opacity: 0;
    width: 0;
    height: 0;
  }
  .slider {
    position: absolute;
    cursor: pointer;
    inset: 0;
    background: var(--border);
    border-radius: 24px;
    transition: background 0.2s ease;
  }
  .slider::before {
    content: '';
    position: absolute;
    width: 18px;
    height: 18px;
    left: 3px;
    bottom: 3px;
    background: #fff;
    border-radius: 50%;
    transition: transform 0.2s ease;
    box-shadow: 0 1px 3px rgba(0,0,0,0.3);
  }
  .switch input:checked + .slider {
    background: linear-gradient(135deg, var(--gold), var(--flame));
  }
  .switch input:checked + .slider::before {
    transform: translateX(20px);
  }
  .switch.danger input:checked + .slider {
    background: var(--err);
  }

  /* Warning Bar */
  .danger-alert {
    display: none;
    background: rgba(239, 68, 68, 0.1);
    border: 1px solid var(--err);
    border-radius: var(--radius);
    padding: 13px 18px;
    font-size: 12.5px;
    color: #fca5a5;
    margin-bottom: 16px;
    line-height: 1.5;
  }

  /* Telemetry Grid */
  .telemetry-row {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    text-align: center;
  }
  .telemetry-col {
    padding: 6px 12px;
  }
  .telemetry-col:not(:last-child) {
    border-right: 1px solid var(--border);
  }
  .telemetry-val {
    font-size: 22px;
    font-weight: 800;
    letter-spacing: -0.02em;
    color: var(--text);
  }
  .telemetry-lbl {
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.1em;
    color: var(--muted);
    margin-top: 3px;
  }
  .telemetry-clickable { cursor: pointer; border-radius: 6px; }
  .telemetry-clickable:hover { background: rgba(245,158,11,.08); }
  .telemetry-clickable:hover .telemetry-val { color: var(--gold); }
  .tool-info-area { flex: 1; min-width: 0; cursor: default; padding-right: 10px; }
  .tool-desc {
    color: var(--muted); font-size: 11px; line-height: 1.45; margin-top: 4px;
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
  }
  #toolHoverCard {
    display: none; position: fixed; z-index: 2050;
    right: calc(min(540px, 94vw) + 14px);
    width: min(390px, calc(100vw - min(540px, 94vw) - 30px));
    max-height: min(74vh, 520px); overflow: auto; overscroll-behavior: contain;
    background: var(--card); border: 1px solid rgba(245,158,11,.5);
    border-radius: 14px; padding: 16px 18px;
    box-shadow: 0 14px 40px rgba(0,0,0,.58);
    opacity: 0;
    transition: top 0.2s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.16s ease;
  }
  #toolHoverCard.visible { opacity: 1; }
  @media (max-width: 860px) {
    #toolHoverCard { right: 16px; width: min(360px, calc(100vw - 32px)); }
  }
  .thc-head { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; margin-bottom: 8px; }
  .thc-title { font-size: 14px; font-weight: 700; color: var(--text); }
  .thc-desc { font-size: 12px; line-height: 1.55; color: var(--text); opacity: .92; margin-bottom: 12px; }
  .thc-sec { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: .1em; color: var(--muted); margin-bottom: 6px; }
  .thc-params { display: flex; flex-direction: column; gap: 6px; }
  .thc-param {
    background: var(--input-bg); border: 1px solid var(--border); border-radius: 8px;
    padding: 7px 10px; font-size: 11px;
  }
  .thc-param-top { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-family: 'JetBrains Mono', monospace; }
  .thc-param-desc { color: var(--muted); margin-top: 3px; line-height: 1.4; }

  /* Background jobs */
  .jobs-panel {
    display: none;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12px;
  }
  th, td {
    padding: 9px 12px;
    text-align: left;
    border-bottom: 1px solid var(--border);
  }
  th {
    color: var(--muted);
    font-weight: 700;
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.08em;
  }

  /* History panels */
  .scroll-box { max-height: 260px; overflow: auto; }
  .pill {
    display: inline-block; padding: 2px 8px; border-radius: 999px;
    font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: .05em;
  }
  .pill.ok { color: #86efac; background: rgba(34,197,94,.15); }
  .pill.err { color: #fca5a5; background: rgba(239,68,68,.15); }
  .pill.info { color: #fcd34d; background: rgba(245,158,11,.15); }
  .pill.run { color: #93c5fd; background: rgba(59,130,246,.18); animation: pulse 1.3s infinite ease-in-out; }
  .mono { font-family: 'JetBrains Mono', monospace; font-size: 11px; }
  .muted { color: var(--muted); }
  .detail { max-width: 440px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .empty { color: var(--muted); text-align: center; padding: 14px; }
  .disclaimer { margin-top: 22px; text-align: center; font-size: 10.5px; line-height: 1.6; color: var(--muted); opacity: .85; }
  tr:hover td { background: rgba(245,158,11,.04); }

  /* OAuth approved clients list */
  .oauth-clients-list { display: flex; flex-direction: column; gap: 6px; min-height: 138px; margin-top: -4px; margin-bottom: 10px; }
  .oauth-client-compact {
    display: flex; align-items: center; width: 100%; text-align: left;
    padding: 7px 11px; border-radius: 8px; background: var(--input-bg);
    border: 1px solid var(--border); color: var(--text);
    cursor: pointer; transition: border-color .15s, background .15s;
  }
  .oauth-client-compact:hover { border-color: var(--gold); background: var(--card-elevated); }
  .oauth-client-more {
    align-self: flex-start; background: none; border: none; padding: 2px 4px;
    font-family: inherit; font-size: 11.5px; font-weight: 600; color: var(--gold); cursor: pointer;
  }
  .oauth-client-more:hover { text-decoration: underline; }
  .oauth-clients-empty { font-size: 11.5px; color: var(--muted); padding: 8px 2px; }
  #oauthDrawerBody .oauth-drawer-list { display: flex; flex-direction: column; gap: 10px; }
  .oauth-client-item {
    display: flex; flex-direction: column; gap: 7px;
    padding: 10px 12px; border-radius: 10px; background: var(--input-bg);
    border: 1px solid var(--border); font-size: 11.5px;
  }
  .oauth-client-item.focused { border-color: var(--gold); box-shadow: 0 0 0 1px rgba(245,158,11,.35); }
  .oauth-client-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .oauth-client-title { display: flex; align-items: center; gap: 7px; min-width: 0; flex-wrap: wrap; }
  .oauth-client-name { font-weight: 600; font-size: 12.5px; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .oauth-client-id { font-family: 'JetBrains Mono', monospace; font-size: 10px; color: var(--muted); background: var(--card); border: 1px solid var(--border); padding: 1px 6px; border-radius: 5px; }
  .oauth-client-hosts { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-family: 'JetBrains Mono', monospace; font-size: 10.5px; color: var(--muted); }
  .oauth-host-chip { background: rgba(255,255,255,.03); border: 1px solid var(--border); padding: 2px 7px; border-radius: 5px; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .oauth-client-stats { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 10.5px; color: var(--muted); font-family: 'JetBrains Mono', monospace; }

  /* Category chips & tool toggles in drawer */
  .cat-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 14px; }
  .cat-chip {
    padding: 4px 10px; border-radius: 999px; font-size: 11px; font-weight: 600;
    border: 1px solid var(--border); background: var(--input-bg); color: var(--text);
    cursor: pointer; transition: all 0.15s ease;
  }
  .cat-chip:hover { border-color: var(--gold); }
  .cat-chip.on { border-color: rgba(245,158,11,.55); background: rgba(245,158,11,.12); color: #fcd34d; }
  .cat-chip.partial { border-color: rgba(245,158,11,.35); color: var(--text); }
  .cat-chip.off { opacity: 0.55; color: var(--muted); }
  .tool-row-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }

  /* Diff & structured call drawer blocks */
  .diff-block {
    background: var(--input-bg); border: 1px solid var(--border); border-radius: 8px;
    font-family: 'JetBrains Mono', monospace; font-size: 11px; line-height: 1.5;
    max-height: 280px; overflow: auto; margin-top: 6px;
  }
  .diff-hdr { padding: 5px 10px; font-size: 10px; color: var(--muted); border-bottom: 1px solid var(--border); background: rgba(255,255,255,.02); }
  .diff-del { background: rgba(239,68,68,.14); color: #fca5a5; padding: 1px 10px; white-space: pre-wrap; overflow-wrap: anywhere; }
  .diff-add { background: rgba(34,197,94,.14); color: #86efac; padding: 1px 10px; white-space: pre-wrap; overflow-wrap: anywhere; }
  details.raw-json { margin-top: 12px; }
  details.raw-json > summary {
    cursor: pointer; font-size: 10px; font-weight: 700; text-transform: uppercase;
    letter-spacing: .1em; color: var(--muted); user-select: none; padding: 6px 0;
  }
  details.raw-json > summary:hover { color: var(--gold); }

  /* Clickable tool name + call detail drawer */
  .tool-link {
    background: none; border: none; padding: 0; cursor: pointer; color: var(--gold);
    font: inherit; text-decoration: underline dotted; text-underline-offset: 2px;
  }
  .tool-link:hover { color: var(--flame); }
  body.scroll-locked { overflow: hidden; }
  #callDrawerOverlay, #toolDrawerOverlay, #consoleDrawerOverlay, #securityDrawerOverlay, #oauthDrawerOverlay { display: none; position: fixed; inset: 0; z-index: 1999; background: rgba(0,0,0,.5); }
  #callDrawer, #toolDrawer, #consoleDrawer, #securityDrawer, #oauthDrawer {
    position: fixed; top: 0; left: 0; bottom: 0; z-index: 2000;
    width: min(540px, 94vw); background: var(--card); border-right: 1px solid var(--border);
    box-shadow: 8px 0 32px rgba(0,0,0,.45); padding: 24px;
    transform: translateX(-105%); transition: transform .22s ease; overflow: auto;
    overscroll-behavior: contain;
  }
  #toolDrawer, #consoleDrawer, #securityDrawer, #oauthDrawer {
    left: auto; right: 0; border-right: none; border-left: 1px solid var(--border);
    box-shadow: -8px 0 32px rgba(0,0,0,.45); transform: translateX(105%);
  }
  #consoleDrawer {
    width: min(680px, 96vw);
    display: flex; flex-direction: column;
    background: #0b0a09; color: #ece7df;
    padding: 18px 20px; overflow: hidden;
  }
  #callDrawer.open, #toolDrawer.open, #consoleDrawer.open, #securityDrawer.open, #oauthDrawer.open { transform: translateX(0); }

  /* Top-right floating action stack (Console + Security) */
  .fab-stack {
    position: fixed; top: 18px; right: 20px; z-index: 1200;
    display: flex; flex-direction: column; align-items: flex-end; gap: 8px;
  }
  .shell-fab {
    display: inline-flex; align-items: center; gap: 8px;
    padding: 8px 13px; border-radius: 999px;
    background: var(--card); color: var(--text);
    border: 1px solid var(--border);
    box-shadow: 0 4px 18px rgba(0,0,0,.35);
    font-family: 'JetBrains Mono', monospace; font-size: 11.5px; font-weight: 600;
    cursor: pointer; transition: all 0.15s ease;
  }
  .shell-fab:hover {
    border-color: var(--gold); color: var(--gold);
    transform: translateY(-1px);
    box-shadow: 0 6px 22px var(--accent-glow);
  }
  .shell-fab .shell-badge {
    display: inline-flex; align-items: center; justify-content: center;
    min-width: 18px; height: 18px; padding: 0 6px; border-radius: 999px;
    font-size: 10px; font-weight: 700;
    background: rgba(245,158,11,.16); color: var(--gold);
    max-width: 110px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .shell-fab .shell-badge.has-err {
    background: rgba(239,68,68,.22); color: #fca5a5;
  }

  /* Security Sidepanel & Modals */
  .sec-section { margin-bottom: 18px; padding-bottom: 16px; border-bottom: 1px solid var(--border); }
  .sec-section:last-child { border-bottom: none; margin-bottom: 0; padding-bottom: 0; }
  .sec-title {
    font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .1em;
    color: var(--muted); margin-bottom: 10px; display: flex; align-items: center; justify-content: space-between; gap: 8px;
  }
  .key-list { display: flex; flex-direction: column; gap: 8px; margin-bottom: 12px; }
  .key-item {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    padding: 10px 12px; border-radius: 10px; background: var(--input-bg); border: 1px solid var(--border);
  }
  .key-item.active { border-color: var(--gold); background: rgba(245,158,11,.08); }
  .key-meta { min-width: 0; flex: 1; }
  .key-name { font-size: 12.5px; font-weight: 600; color: var(--text); display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .key-preview { font-family: 'JetBrains Mono', monospace; font-size: 11px; color: var(--muted); margin-top: 3px; }
  .key-actions { display: flex; gap: 6px; flex-shrink: 0; }
  .key-form {
    background: var(--input-bg); border: 1px solid var(--border); border-radius: 10px;
    padding: 14px; display: flex; flex-direction: column; gap: 10px;
  }
  .key-form .input-text { padding: 9px 12px; font-size: 12px; }
  .key-form .input-row { align-items: stretch; }
  .key-form-foot { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding-top: 2px; }
  #keyFormMsg { font-size: 11.5px; line-height: 1.4; }
  #keyFormMsg:empty { display: none; }
  .lifetime-list { display: flex; flex-direction: column; gap: 7px; font-size: 11.5px; color: var(--muted); }
  .lifetime-row { display: flex; justify-content: space-between; gap: 10px; padding: 6px 9px; border-radius: 7px; background: var(--input-bg); border: 1px solid var(--border); }
  .lifetime-row strong { color: var(--text); font-weight: 600; }

  #oauthApprovalOverlay, #rotateTokenOverlay {
    position: fixed; inset: 0; z-index: 2500;
    background: rgba(0,0,0,.65); display: none; align-items: center; justify-content: center; padding: 16px;
  }
  .modal-card {
    max-width: 490px; width: 100%; background: var(--card);
    border: 1px solid rgba(245,158,11,.55); border-radius: 16px;
    padding: 22px 24px; box-shadow: 0 18px 54px rgba(0,0,0,.6);
  }
  .modal-card h2 { font-size: 17px; margin: 0 0 10px; color: var(--text); }
  .modal-card p { font-size: 12.5px; line-height: 1.5; color: var(--muted); margin: 0 0 12px; }
  .verify-code-box {
    text-align: center; background: var(--input-bg); border: 1px solid rgba(245,158,11,.45);
    border-radius: 10px; padding: 10px 14px; margin: 10px 0 14px;
  }
  .verify-code-val {
    font-family: 'JetBrains Mono', monospace; font-size: 24px; font-weight: 800;
    letter-spacing: .18em; color: var(--gold); margin-top: 3px;
  }
  .modal-warn {
    background: rgba(239,68,68,.12); border: 1px solid rgba(239,68,68,.5); color: #fca5a5;
    border-radius: 9px; padding: 10px 12px; font-size: 12px; line-height: 1.45; margin-bottom: 12px;
  }

  /* Terminal console internals */
  .term-toolbar {
    display: flex; align-items: center; justify-content: space-between;
    gap: 8px; flex-wrap: wrap; margin-bottom: 12px;
  }
  .term-filters { display: flex; gap: 6px; flex-wrap: wrap; }
  .term-filter {
    padding: 4px 10px; border-radius: 999px; font-size: 11px; font-weight: 600;
    border: 1px solid #2b2621; background: #141210; color: #a79a8c;
    cursor: pointer; font-family: 'JetBrains Mono', monospace;
  }
  .term-filter:hover { border-color: var(--gold); color: #f5f0eb; }
  .term-filter.active {
    border-color: rgba(245,158,11,.6); background: rgba(245,158,11,.14); color: #fcd34d;
  }
  .term-viewport {
    flex: 1; min-height: 0; overflow: auto;
    background: #070606; border: 1px solid #241f1b; border-radius: 10px;
    padding: 12px 14px; font-family: 'JetBrains Mono', monospace;
    font-size: 11.5px; line-height: 1.55;
  }
  .term-line {
    display: flex; align-items: flex-start; gap: 8px;
    padding: 3px 4px; border-radius: 4px; word-break: break-word;
  }
  .term-line:hover { background: rgba(255,255,255,.035); }
  .term-line.clickable { cursor: pointer; }
  .term-ts { color: #6e6357; flex-shrink: 0; user-select: none; }
  .term-src {
    flex-shrink: 0; font-size: 10px; font-weight: 700; text-transform: uppercase;
    padding: 0 6px; border-radius: 4px; line-height: 1.7;
  }
  .term-src.tool { background: rgba(245,158,11,.14); color: #fcd34d; }
  .term-src.tunnel { background: rgba(59,130,246,.16); color: #93c5fd; }
  .term-src.http { background: rgba(239,68,68,.18); color: #fca5a5; }
  .term-src.server { background: rgba(148,163,184,.16); color: #cbd5e1; }
  .term-msg { white-space: pre-wrap; overflow-wrap: anywhere; flex: 1; }
  .term-line.lvl-ok .term-msg { color: #86efac; }
  .term-line.lvl-warn .term-msg { color: #fcd34d; }
  .term-line.lvl-error .term-msg { color: #fca5a5; }
  .term-line.lvl-info .term-msg { color: #e5dfd7; }
  .term-line.lvl-run .term-msg { color: #93c5fd; }
  .term-foot {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    margin-top: 10px; font-size: 11px; color: #8c7f72;
    font-family: 'JetBrains Mono', monospace;
  }
  @media (max-width: 720px) {
    .fab-stack { top: 10px; right: 10px; }
    .shell-fab { padding: 6px 10px; font-size: 11px; }
  }
  .drawer-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 18px; }
  .drawer-head h2 { font-size: 15px; }
  .detail-row { border-bottom: 1px solid var(--border); padding: 10px 0; }
  .detail-row .k { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: .1em; color: var(--muted); }
  .detail-row .v { margin-top: 5px; }
  .detail-pre {
    white-space: pre-wrap; overflow-wrap: anywhere; font-size: 11px; line-height: 1.5;
    background: var(--input-bg); border: 1px solid var(--border); border-radius: 8px;
    padding: 10px; max-height: 320px; overflow: auto;
  }

  #msg {
    color: var(--err);
    font-size: 12px;
    margin-top: 6px;
    min-height: 16px;
  }
</style>
</head>
<body>
<div class="fab-stack">
  <button type="button" class="shell-fab" id="consoleFab" onclick="openConsoleDrawer()" title="Open live server & tool execution shell console">
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>
    <span>Console</span>
    <span class="shell-badge" id="consoleBadge">0</span>
  </button>
  <button type="button" class="shell-fab" id="securityFab" onclick="openSecurityDrawer()" title="Manage master tokens, saved tokens, and link security">
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.1"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
    <span>Security</span>
    <span class="shell-badge" id="securityBadge">Token</span>
  </button>
</div>
<div class="container">
  
  <!-- Hero Section -->
  <header class="hero">
    <div class="hero-badge">
      <span class="status-dot"></span>
      <span id="statusLine">INITIALIZING...</span>
    </div>
    <br>
    <div class="logo-mk">EASY MCP</div>
    <p class="hero-subtitle">
      One <span class="glow-text">MCP</span> endpoint for every web AI client.
    </p>
  </header>

  <!-- Danger banner if jail disabled -->
  <div class="danger-alert" id="jailWarn">
    <strong>⚠ CRITICAL SECURITY ALERT:</strong> Folder jail is completely disabled (<kbd>--dangerously-skip-jail</kbd>). Connected AI clients have unrestrained read, write, and command execution access to the entire file system.
  </div>

  <div class="grid">

    <!-- Card 1: MCP Tunnel Endpoint & Integrations (Full Width) -->
    <div class="card span-full">
      <div class="card-header">
        <div class="card-title">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
          Direct MCP Tunnel Endpoint
        </div>
        <span style="font-size: 11px; color: var(--muted);" id="stUptime">⏱ Uptime: --</span>
      </div>

      <div class="input-row">
        <input type="text" class="input-text" id="mcpUrl" readonly value="(establishing tunnel...)">
        <button class="btn btn-primary" id="copyLinkBtn" onclick="copyEl('mcpUrl', this)" title="Copy the active endpoint link shown in the field">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
          Copy Link
        </button>
      </div>

      <div style="display:flex; align-items:center; gap:10px; margin-top:12px; flex-wrap:wrap;">
        <span style="font-size:12px; color:var(--muted);">Link:</span>
        <div class="tun-group">
          <button id="linkModeUrlOnly" class="tun-btn" onclick="setLinkMode(false)" title="Copy bare /mcp URL — AI clients authenticate via OAuth 2.1 Yes/No approval on this dashboard">URL Only · OAuth 2.1</button>
          <button id="linkModeWithToken" class="tun-btn" onclick="setLinkMode(true)" title="Append master token to URL for instant access without OAuth">URL + Token · Instant</button>
        </div>
        <button type="button" class="btn btn-danger-ghost" style="padding:7px 12px; font-size:12px;" onclick="openRotateModal()" title="Generate a new master token immediately">Rotate Token</button>
      </div>

      <div style="display:flex; align-items:center; gap:10px; margin-top:10px; flex-wrap:wrap;">
        <span style="font-size:12px; color:var(--muted);">Tunnel:</span>
        <div class="tun-group">
          <button id="tunCloudflare" class="tun-btn" onclick="setTunnel('cloudflare')">Cloudflare</button>
          <button id="tunFunnel" class="tun-btn" onclick="setTunnel('funnel')">Tailscale · persistent link</button>
        </div>
        <span id="tunError" style="font-size:12px; color:#e5484d;"></span>
        <button type="button" class="btn" id="tunReconnectBtn" style="display:none; padding:5px 10px; font-size:11.5px;" onclick="setTunnel('cloudflare')">Reconnect</button>
      </div>

      <div style="display:flex; align-items:center; gap:10px; margin-top:12px; flex-wrap:wrap;">
        <span style="font-size:12px; color:var(--muted);">Server:</span>
        <button type="button" class="btn" id="restartQuickBtn" style="padding:7px 12px; font-size:12px;" onclick="restartServer('soft')" title="Keep this link. Clear sessions, call history and jobs, then reload.">Quick Restart</button>
        <button type="button" class="btn btn-danger-ghost" id="restartFullBtn" style="padding:7px 12px; font-size:12px;" onclick="confirmFullRestart()" title="Reload code from disk. The tunnel URL will change.">Full Restart</button>
        <span id="restartMsg" style="font-size:12px; color:var(--muted);"></span>
      </div>

      <div class="connectors-strip">
        <!-- Claude Web / Plugins -->
        <a class="connector-card" href="https://claude.ai/plugins" target="_blank" rel="noopener noreferrer" title="Add custom MCP connector to Claude">
          <svg viewBox="0 0 24 24" fill="none"><rect width="24" height="24" rx="5" fill="#D97757"/><g transform="translate(3.2 3.2) scale(0.733)"><path d="M17.3041 3.541h-3.6718l6.696 16.918H24Zm-10.6082 0L0 20.459h3.7442l1.3693-3.5527h7.0052l1.3693 3.5528h3.7442L10.5363 3.5409Zm-.3712 10.2232 2.2914-5.9456 2.2914 5.9456Z" fill="#FFF"/></g></svg>
          <div class="connector-info">
            <span class="c-name">Claude Plugins</span>
            <span class="c-step">Add › Add custom connector</span>
          </div>
        </a>

        <!-- ChatGPT Plugins -->
        <a class="connector-card" href="https://chatgpt.com/plugins" target="_blank" rel="noopener noreferrer" title="Add custom MCP server to ChatGPT">
          <svg viewBox="0 0 24 24" fill="none"><rect width="24" height="24" rx="5" fill="#10A37F"/><g transform="translate(3.2 3.2) scale(0.733)"><path d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z" fill="#FFF"/></g></svg>
          <div class="connector-info">
            <span class="c-name">ChatGPT Plugins</span>
            <span class="c-step">Add › Add custom MCP server</span>
          </div>
        </a>

        <!-- Gemini Connectors -->
        <a class="connector-card" href="https://gemini.google.com/customize/connectors" target="_blank" rel="noopener noreferrer" title="Add connector to Gemini">
          <svg viewBox="0 0 24 24" fill="none"><rect width="24" height="24" rx="5" fill="#1E293B"/><g transform="translate(3.2 3.2) scale(0.733)"><path d="M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81" fill="url(#geminiGrad)"/></g><defs><linearGradient id="geminiGrad" x1="3" y1="3" x2="21" y2="21"><stop stop-color="#4285F4"/><stop offset="0.5" stop-color="#9B72CB"/><stop offset="1" stop-color="#D96570"/></linearGradient></defs></svg>
          <div class="connector-info">
            <span class="c-name">Gemini Connectors</span>
            <span class="c-step">Add connector</span>
          </div>
        </a>
      </div>
    </div>

    <!-- Card 2: Active Workspace (Left Column) -->
    <div class="card workspace-card">
      <div class="card-header">
        <div class="card-title">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
          Active Project Workspace
          <span class="title-sep">|</span><span class="folder-name mono" id="activeFolderName" title="">—</span>
        </div>
      </div>

      <div class="input-row">
        <input type="text" class="input-text" id="projectPath" placeholder="C:\\path\\to\\project" onkeydown="if(event.key==='Enter') setProject()">
        <button class="btn" id="pickBtn" onclick="pickFolder(this)">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 7v10a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-6l-2-2H5a2 2 0 0 0-2 2z"/></svg>
          Browse
        </button>
      </div>

      <div class="recents-label">Recent Workspaces</div>
      <div id="recent"></div>
      <div id="msg"></div>
    </div>

    <!-- Card 3: Security & Policies (Right Column) -->
    <div class="card security-card">
      <div class="card-header">
        <div class="card-title">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
          Security & Access Policies
        </div>
      </div>

      <div class="toggle-group">
        <div class="toggle-item" data-tip="The AI can read and search files but cannot write, edit, delete, or run shell/preset commands. Good for code review and Q&A sessions.">
          <div class="toggle-meta">
            <div class="t-title">Read-Only Mode</div>
            <div class="t-desc">Prohibits all file writes, deletions, and command execution</div>
          </div>
          <label class="switch">
            <input type="checkbox" id="togReadOnly" onchange="saveSetting('readOnly', this.checked)">
            <span class="slider"></span>
          </label>
        </div>

        <div class="toggle-item" data-tip="Shell is off by default. The model reasons and searches on its own cloud VM; Easy MCP only syncs files. Turn shell on only for local test runs or builds — the model will ask when it needs it.">
          <div class="toggle-meta">
            <div class="t-title">Disable Shell Execution</div>
            <div class="t-desc">Shell is OFF by default. Models reason and search on their own cloud VMs — Easy MCP only syncs files. Turn shell on only when the model needs to run tests or a build on this machine.</div>
          </div>
          <label class="switch">
            <input type="checkbox" id="togDisableShell" onchange="saveSetting('disableShell', this.checked)">
            <span class="slider"></span>
          </label>
        </div>

        <div class="toggle-item" data-tip="Blocks the AI from reading, outlining, searching, or editing sensitive files (.env, private keys, certificates, credentials) while still allowing safe templates like .env.example and *.pub.">
          <div class="toggle-meta">
            <div class="t-title">Protect Secrets (<code>.env</code>, keys)</div>
            <div class="t-desc">Blocks access to <code>.env</code>, private keys (<code>.pem</code>/<code>.key</code>), and credential files</div>
          </div>
          <label class="switch">
            <input type="checkbox" id="togProtectSecrets" onchange="saveSetting('protectSecrets', this.checked)">
            <span class="slider"></span>
          </label>
        </div>

        <div class="toggle-item" data-tip="Removes the folder jail: the AI can reach the whole filesystem instead of just the project folder. Only for isolated VMs or a VPS. Dangerous on your main machine.">
          <div class="toggle-meta">
            <div class="t-title" style="color: var(--err);">⚠ Disable Folder Jail</div>
            <div class="t-desc">Allows AI to access the entire filesystem instead of just the project folder. <strong>Dangerous.</strong></div>
          </div>
          <label class="switch danger">
            <input type="checkbox" id="togSkipJail" onchange="toggleJail(this.checked)">
            <span class="slider"></span>
          </label>
        </div>

        <div class="toggle-item" data-tip="OAuth clients ask for Yes/No approval on this dashboard (or master token fallback). Access tokens expire in 24h; refresh tokens persist until revoked.">
          <div class="toggle-meta">
            <div class="t-title">OAuth Access &amp; Consent</div>
            <div class="t-desc" id="oauthSummary"><div>0 approved clients</div><div>0 access · 0 refresh</div></div>
          </div>
          <div style="display:flex; gap:6px; flex-shrink:0; margin-left:14px; flex-wrap:wrap;">
            <button class="btn" type="button" style="padding:6px 10px; font-size:11px;" onclick="copyMasterToken(this)">Copy Master Token</button>
            <button class="btn btn-danger-ghost" type="button" id="revokeOAuthBtn" style="padding:6px 10px; font-size:11px;" onclick="revokeOAuth(this)">Revoke All</button>
          </div>
        </div>
        <div id="oauthClientsList" class="oauth-clients-list"></div>
      </div>

      <div class="telemetry-row">
        <div class="telemetry-col">
          <div class="telemetry-val" id="stCalls">0</div>
          <div class="telemetry-lbl">Total Calls</div>
        </div>
        <div class="telemetry-col">
          <div class="telemetry-val" id="stErrors">0</div>
          <div class="telemetry-lbl">Errors Encountered</div>
        </div>
        <div class="telemetry-col">
          <div class="telemetry-val" id="stSessions">0</div>
          <div class="telemetry-lbl">Active Sessions</div>
        </div>
        <div class="telemetry-col telemetry-clickable" id="toolsCell" title="View registered tools" onclick="openToolList()">
          <div class="telemetry-val" id="stTools">26</div>
          <div class="telemetry-lbl">Registered Tools</div>
        </div>
      </div>
    </div>

    <!-- Card 5: Background Jobs (Conditionally shown) -->
    <div class="card span-full jobs-panel" id="jobsCard">
      <div class="card-header">
        <div class="card-title">Active Background Jobs</div>
      </div>
      <table><tbody id="jobsBody"></tbody></table>
    </div>

    <!-- Card: Recent tool call history -->
    <div class="card span-full">
      <div class="card-header">
        <div class="card-title">Recent Tool Calls <span class="muted mono" id="callsCount">(0)</span></div>
        <span style="font-size:11px;color:var(--muted);">newest first · last 150</span>
      </div>
      <div class="scroll-box">
        <table>
          <thead><tr><th>#</th><th>Time</th><th>Tool</th><th>Source</th><th>Status</th><th>Duration</th><th>Details</th></tr></thead>
          <tbody id="callsBody"></tbody>
        </table>
      </div>
    </div>

    <!-- Card: Active sessions + session event history -->
    <div class="card span-full">
      <div class="card-header">
        <div class="card-title">Active Sessions <span class="muted mono" id="sessionsCount">(0)</span><span style="font-size:11px;color:var(--muted);text-transform:none;letter-spacing:0;font-weight:400;">· auto-expires after 45m idle</span></div>
        <div class="session-controls">
          <label class="check-pill" title="Hide 0-call initialize handshakes and health probes">
            <input type="checkbox" id="hideZeroCall" onchange="renderSessions(lastDashboard)">
            Hide 0-call
          </label>
          <button class="btn" type="button" style="padding:4px 10px;font-size:11px;" onclick="clearSessions(this)">Clear</button>
        </div>
      </div>
      <div class="scroll-box">
        <table>
          <thead><tr><th>Transport</th><th>Session</th><th>Created</th><th>Last activity</th><th>Calls</th></tr></thead>
          <tbody id="sessionsBody"></tbody>
        </table>
      </div>
      <div class="recents-label">Session events</div>
      <div id="sessionEvents" class="mono muted" style="font-size:11px;line-height:1.7;max-height:120px;overflow:auto;"></div>
    </div>

    <!-- Card: Transport & HTTP errors -->
    <div class="card span-full" id="transportCard" style="display:none;">
      <div class="card-header">
        <div class="card-title">Transport &amp; HTTP Errors <span class="muted mono" id="transportCount">(0)</span></div>
        <div class="session-controls">
          <span style="font-size:11px;color:var(--muted);">400 / 401 / 413 / aborted requests on MCP endpoints</span>
          <button class="btn" type="button" style="padding:4px 10px;font-size:11px;" onclick="clearTransportErrors(this)">Clear</button>
        </div>
      </div>
      <div class="scroll-box">
        <table>
          <thead><tr><th>Time</th><th>Status</th><th>Endpoint</th><th>Size</th><th>Details</th></tr></thead>
          <tbody id="transportBody"></tbody>
        </table>
      </div>
    </div>

  </div>

  <p class="disclaimer">Logos identify connection destinations only. Claude is a trademark of Anthropic PBC; ChatGPT / OpenAI marks are trademarks of OpenAI OpCo, LLC; Gemini is a trademark of Google LLC.<br>Easy MCP is not affiliated with, endorsed by, sponsored by, or approved by Anthropic, OpenAI or Google.</p>
</div>

<!-- First-visit intro -->
<div id="introOverlay">
  <div id="introCard">
    <h2>Welcome to Easy MCP</h2>
    <p>Easy MCP connects this folder to your web AI through the <strong>built-in MCP connector</strong> of Gemini, Claude or ChatGPT — the standard, official way those clients talk to tools. <strong>No wrapper, no proxy, no browser automation, no cookies, no login scraping.</strong> You chat in the web AI yourself; the model calls these tools through its own connector.</p>
    <p>What the tools do is replace manual hand operations: reading a file, editing code, listing a folder — the same things you would copy-paste by hand, automated.</p>
    <p>All reasoning and web search happen on the model's cloud infrastructure. <strong>Nothing runs on this machine unless you grant it:</strong> file access is jailed to your project folder, and shell is off by default — it is almost only needed to run tests, and the model will ask when it does.</p>
    <p>Keep your MCP link private — it is the key to this folder.</p>
    <button class="btn" onclick="closeIntro()" style="margin-top:6px;padding:9px 22px;">Got it</button>
  </div>
</div>

<script>
const ADMIN = '__EASY_MCP_ADMIN__';

function esc(s){ return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

function folderNameOf(p){
  const parts = String(p || '').split(/[\\\\/]/).filter(Boolean);
  return parts.pop() || String(p || '');
}

function prettyJson(s){
  try { return JSON.stringify(JSON.parse(s), null, 2); } catch (e) { return String(s || ''); }
}
function detailRow(k, v, pre){
  return '<div class="detail-row"><div class="k">' + esc(k) + '</div>' +
    '<div class="v' + (pre ? ' detail-pre mono' : ' mono') + '">' + esc(v) + '</div></div>';
}
function detailHtmlRow(k, html){
  return '<div class="detail-row"><div class="k">' + esc(k) + '</div><div class="v">' + html + '</div></div>';
}
function renderDiffBlock(label, oldText, newText){
  const delLines = String(oldText ?? '').split('\\n').map(l => '<div class="diff-del">- ' + esc(l) + '</div>').join('');
  const addLines = String(newText ?? '').split('\\n').map(l => '<div class="diff-add">+ ' + esc(l) + '</div>').join('');
  return '<div class="diff-block"><div class="diff-hdr">' + esc(label) + '</div>' + delLines + addLines + '</div>';
}
function renderStructuredArgs(tool, parsedArgs, meta){
  const a = (parsedArgs && typeof parsedArgs === 'object') ? parsedArgs : {};
  const m = (meta && typeof meta === 'object') ? meta : {};
  let html = '';
  if (tool === 'edit_file') {
    const p = m.path || a.path || '';
    if (p) html += detailRow('Target File', p);
    const items = Array.isArray(a.edits) && a.edits.length ? a.edits : [{ old_text: a.old_text, new_text: a.new_text, start_line: a.start_line, end_line: a.end_line, insert_after_line: a.insert_after_line }];
    const blocks = items.map((it, idx) => {
      const mInfo = Array.isArray(m.edits) ? m.edits[idx] : null;
      let lineTag = '';
      if (mInfo && mInfo.mode === 'insert-after') lineTag = ' (inserted after line ' + mInfo.afterLine + ')';
      else if (mInfo && mInfo.startLine) lineTag = ' (lines ' + mInfo.startLine + '–' + mInfo.endLine + ')';
      const title = (items.length > 1 ? 'Edit #' + (idx + 1) : 'Changes') + lineTag;
      const beforeText = (mInfo && mInfo.removedText !== undefined) ? mInfo.removedText : it?.old_text;
      const afterText = (mInfo && mInfo.insertedText !== undefined) ? mInfo.insertedText : it?.new_text;
      return renderDiffBlock(title, beforeText, afterText);
    }).join('');
    html += detailHtmlRow('Diff', blocks);
  } else if (tool === 'write_file') {
    const p = m.path || a.path || '';
    if (p) html += detailRow('Target File', p + (m.lines != null ? ' (' + m.lines + ' lines)' : ''));
    if (typeof a.content === 'string') html += detailRow('File Content', a.content, true);
  } else if (tool === 'write_files' && Array.isArray(a.files)) {
    html += a.files.map((f, idx) =>
      detailRow('File #' + (idx + 1) + ': ' + (f?.path || ''), String(f?.content ?? ''), true)
    ).join('');
  } else if (tool === 'execute_command' || tool === 'start_job') {
    if (a.command) html += detailRow('Shell Command', '$ ' + a.command, true);
    if (a.timeout_ms) html += detailRow('Timeout', a.timeout_ms + ' ms');
  } else if (tool === 'fetch_url' && a.url) {
    const safeUrl = /^https:\\/\\//i.test(String(a.url)) ? String(a.url) : '';
    if (safeUrl) {
      html += detailHtmlRow('URL', '<a class="tool-link mono" href="' + esc(safeUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(safeUrl) + '</a>');
    } else {
      html += detailRow('URL', String(a.url));
    }
  } else if (tool === 'read_file') {
    if (a.path) html += detailRow('File', a.path);
    if (a.start_line != null || a.end_line != null) {
      html += detailRow('Line Range', (a.start_line ?? 1) + ' – ' + (a.end_line ?? 'end'));
    }
  } else if (tool === 'read_files' && (Array.isArray(a.paths) || Array.isArray(a.ranges))) {
    const list = Array.isArray(a.ranges)
      ? a.ranges.map(r => (r?.path || '?') + (r?.start_line != null || r?.end_line != null ? ' (lines ' + (r?.start_line ?? 1) + '–' + (r?.end_line ?? 'end') + ')' : ''))
      : a.paths;
    html += detailRow('Files (' + list.length + ')', list.join('\\n'), true);
  } else if (tool === 'file_outline') {
    if (a.path) html += detailRow('File', a.path);
    if (m.symbolCount != null) html += detailRow('Symbols', String(m.symbolCount) + (m.totalLines != null ? ' (' + m.totalLines + ' lines)' : ''));
  } else if (tool === 'search_files') {
    if (a.query) html += detailRow('Query', a.query);
    if (a.path) html += detailRow('Scope', a.path);
    if (a.file_pattern) html += detailRow('File Pattern', a.file_pattern);
    if (m.matchCount != null) html += detailRow('Matches', String(m.matchCount));
  } else if (tool === 'find_files') {
    if (a.pattern) html += detailRow('Pattern', a.pattern);
    if (a.path) html += detailRow('Scope', a.path);
    if (m.matchCount != null) html += detailRow('Matches', String(m.matchCount));
  } else if (tool === 'move_file') {
    if (a.from || a.to) html += detailRow('Move', (a.from || '?') + ' → ' + (a.to || '?'));
  } else if (a.path) {
    html += detailRow('Path', a.path);
  }
  return html;
}
async function revertCall(id, btn){
  if (!confirm('Revert the file change(s) made by call #' + id + '?')) return;
  if (btn) { btn.disabled = true; btn.textContent = 'Reverting…'; }
  try {
    let res = await fetch('/api/revert-call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ id, force: false })
    });
    let d = await res.json();
    if (res.status === 409 && d.conflict) {
      const yes = confirm((d.error || ('This file was edited again after call #' + id + '.')) + '\\n\\nForce revert anyway?');
      if (!yes) {
        if (btn) { btn.disabled = false; btn.textContent = 'Revert this change'; }
        return;
      }
      res = await fetch('/api/revert-call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
        body: JSON.stringify({ id, force: true })
      });
      d = await res.json();
    }
    if (!res.ok || !d.success) {
      alert('Revert failed: ' + (d.error || 'Unknown error'));
      if (btn) { btn.disabled = false; btn.textContent = 'Revert this change'; }
      return;
    }
    await tick();
    await openCallDetail(id);
  } catch (e) {
    alert('Revert failed: ' + e.message);
    if (btn) { btn.disabled = false; btn.textContent = 'Revert this change'; }
  }
}
function syncBodyScrollLock(){
  const anyDrawer = !!document.querySelector('#callDrawer.open, #toolDrawer.open, #consoleDrawer.open, #securityDrawer.open, #oauthDrawer.open');
  const anyModal = ['oauthApprovalOverlay', 'rotateTokenOverlay', 'introOverlay'].some(id => {
    const el = document.getElementById(id);
    return el && el.style.display && el.style.display !== 'none';
  });
  document.body.classList.toggle('scroll-locked', anyDrawer || anyModal);
}
async function openCallDetail(id){
  const drawer = document.getElementById('callDrawer');
  const overlay = document.getElementById('callDrawerOverlay');
  const body = document.getElementById('callDrawerBody');
  body.innerHTML = '<div class="muted mono">Loading…</div>';
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  overlay.style.display = 'block';
  syncBodyScrollLock();
  try {
    const r = await fetch('/api/call-details?id=' + encodeURIComponent(id), { headers: { 'X-Easy-Mcp-Admin': ADMIN } });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || 'Not found');
    let parsedArgs = null;
    try { parsedArgs = JSON.parse(d.args || '{}'); } catch (e) {}
    const structured = renderStructuredArgs(d.tool, parsedArgs, d.meta);
    let undoHtml = '';
    if (d.reverted) {
      undoHtml = detailHtmlRow('Undo / Snapshot', '<span class="pill info">Reverted</span> <span class="mono muted">' + esc(d.revertedAt ? clock(d.revertedAt) : '') + '</span>');
    } else if (d.canRevert) {
      undoHtml = detailHtmlRow('Undo / Snapshot', '<button type="button" class="btn btn-danger-ghost" style="padding:6px 12px;font-size:11.5px;" onclick="revertCall(' + d.id + ', this)">Revert this change</button>');
    } else if (d.revertNote) {
      undoHtml = detailRow('Undo / Snapshot', d.revertNote);
    }
    body.innerHTML =
      undoHtml +
      (d.summary ? detailRow('Summary', d.summary) : '') +
      detailRow('Call', '#' + d.id + ' · ' + (d.ok ? 'OK' : 'ERROR') + ' · ' + d.ms + ' ms') +
      detailRow('Time', d.ts) +
      detailRow('Tool', d.tool + ' (' + (d.source || 'MCP') + ')') +
      (d.sessionId ? detailRow('Session', d.sessionId) : '') +
      (d.ua ? detailRow('Client (User-Agent)', d.ua, true) : '') +
      structured +
      (d.ok ? '' : detailRow('Error', d.error || '(no error message)', true)) +
      '<details class="raw-json"' + (structured ? '' : ' open') + '>' +
      '<summary>Raw JSON arguments</summary>' +
      '<div class="v detail-pre mono">' + esc(prettyJson(d.args || '')) + '</div></details>';
  } catch (e) {
    body.innerHTML = '<div class="pill err">Error</div>' + detailRow('Details', e.message, true);
  }
}
function closeCallDetail(){
  const drawer = document.getElementById('callDrawer');
  drawer.classList.remove('open');
  drawer.setAttribute('aria-hidden', 'true');
  document.getElementById('callDrawerOverlay').style.display = 'none';
  syncBodyScrollLock();
}
let lastDashboard = null;
async function toggleSingleTool(name, enabled){
  try {
    await fetch('/api/tools', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ name, enabled })
    });
    await tick();
    renderToolList(lastDashboard);
  } catch (e) {
    console.error('Tool toggle failed', e);
  }
}
async function toggleToolCategory(category, enabled){
  try {
    await fetch('/api/tools', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ category, enabled })
    });
    await tick();
    renderToolList(lastDashboard);
  } catch (e) {
    console.error('Category toggle failed', e);
  }
}
function renderToolList(d){
  if (!d) return;
  const labels = d.toolLabels || {};
  const body = document.getElementById('toolDrawerBody');
  const list = d.allTools || [];
  const cats = d.toolCategories || ['File Read', 'File Write', 'Git', 'Web', 'Shell'];
  const chipsHtml = '<div class="cat-chips">' + cats.map(cat => {
    const inCat = list.filter(t => t.category === cat);
    if (!inCat.length) return '';
    const onCount = inCat.filter(t => !t.disabled).length;
    const allOn = onCount === inCat.length;
    const cls = allOn ? 'on' : (onCount > 0 ? 'partial' : 'off');
    return '<button type="button" class="cat-chip ' + cls + '" data-tool-cat="' + esc(cat) + '" data-cat-next="' + (allOn ? '0' : '1') + '" title="Toggle all ' + esc(cat) + ' tools">' +
      esc(cat) + ' (' + onCount + '/' + inCat.length + ')</button>';
  }).join('') + '</div>';
  body.innerHTML = '<div class="muted mono" style="margin-bottom:10px">' + list.length + ' registered · ' + d.toolsCount + ' exposed to AI</div>' +
    chipsHtml +
    (list.length ? list.map(t =>
      '<div class="detail-row" data-tool-hover="' + esc(t.name) + '"><div class="tool-row-head">' +
      '<div class="tool-info-area">' +
      '<div class="v"><strong>' + esc(labels[t.name] || t.name) + '</strong> ' +
      '<span class="pill info">' + esc(t.name) + '</span>' +
      (t.disabled ? ' <span class="pill err">disabled</span>' : (t.hidden ? ' <span class="pill err">hidden from AI</span>' : '')) +
      '</div><div class="tool-desc">' + esc(t.summary || t.description || '') + '</div></div>' +
      '<label class="switch" style="transform:scale(0.84);transform-origin:right center;" title="Enable or disable ' + esc(t.name) + '">' +
      '<input type="checkbox"' + (!t.disabled ? ' checked' : '') + ' data-toggle-tool="' + esc(t.name) + '">' +
      '<span class="slider"></span></label></div></div>'
    ).join('') : '<div class="muted">No tools registered.</div>');
}
let toolHoverTimer = null;
let toolHideTimer = null;
let hoveredToolName = '';
let shownToolName = '';
function showToolHoverCard(name, anchorEl){
  const list = (lastDashboard && lastDashboard.allTools) || [];
  const t = list.find(x => x.name === name);
  const card = document.getElementById('toolHoverCard');
  if (!t || !card || !anchorEl) return;
  const wasOpen = !!shownToolName && card.style.display === 'block';
  const labels = (lastDashboard && lastDashboard.toolLabels) || {};
  const params = Array.isArray(t.params) ? t.params : [];
  const pills = '<span class="pill info">' + esc(t.name) + '</span>' +
    '<span class="pill" style="background:rgba(255,255,255,.06);color:var(--muted);">' + esc(t.category || 'Other') + '</span>' +
    (t.write ? '<span class="pill info">Write</span>' : '') +
    (t.shell ? '<span class="pill err">Shell</span>' : '') +
    (t.disabled ? '<span class="pill err">Disabled</span>' : (t.hidden ? '<span class="pill err">Hidden from AI</span>' : ''));
  const paramsHtml = params.length
    ? '<div class="thc-sec">Parameters</div><div class="thc-params">' + params.map(p =>
        '<div class="thc-param"><div class="thc-param-top">' +
        '<strong>' + esc(p.name) + '</strong>' +
        '<span class="muted">' + esc(p.type || 'any') + '</span>' +
        (p.required ? '<span class="pill info">required</span>' : '<span class="muted">optional</span>') +
        '</div>' + (p.description ? '<div class="thc-param-desc">' + esc(p.description) + '</div>' : '') + '</div>'
      ).join('') + '</div>'
    : '<div class="thc-sec">Parameters</div><div class="muted" style="font-size:11px;">No parameters required.</div>';
  card.innerHTML =
    '<div class="thc-head"><span class="thc-title">' + esc(labels[t.name] || t.name) + '</span>' + pills + '</div>' +
    '<div class="thc-desc">' + esc(t.description || '') + '</div>' +
    paramsHtml;
  card.scrollTop = 0;
  const rect = anchorEl.getBoundingClientRect();
  if (!wasOpen) {
    card.style.transition = 'none';
    card.style.visibility = 'hidden';
    card.style.display = 'block';
    const h = card.offsetHeight || 240;
    const top = Math.max(16, Math.min(rect.top, window.innerHeight - h - 16));
    card.style.top = top + 'px';
    void card.offsetHeight;
    card.style.transition = '';
    card.style.visibility = 'visible';
    card.classList.add('visible');
  } else {
    card.style.display = 'block';
    card.style.visibility = 'visible';
    card.classList.add('visible');
    const h = card.offsetHeight || 240;
    const top = Math.max(16, Math.min(rect.top, window.innerHeight - h - 16));
    card.style.top = top + 'px';
  }
  card.setAttribute('aria-hidden', 'false');
  shownToolName = name;
}
function hideToolHoverCard(){
  if (toolHoverTimer) { clearTimeout(toolHoverTimer); toolHoverTimer = null; }
  if (toolHideTimer) { clearTimeout(toolHideTimer); toolHideTimer = null; }
  hoveredToolName = '';
  shownToolName = '';
  const card = document.getElementById('toolHoverCard');
  if (card) {
    card.classList.remove('visible');
    card.style.display = 'none';
    card.setAttribute('aria-hidden', 'true');
  }
}
function openToolList(){
  renderToolList(lastDashboard);
  const drawer = document.getElementById('toolDrawer');
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  document.getElementById('toolDrawerOverlay').style.display = 'block';
  syncBodyScrollLock();
}
function closeToolList(){
  hideToolHoverCard();
  const drawer = document.getElementById('toolDrawer');
  drawer.classList.remove('open');
  drawer.setAttribute('aria-hidden', 'true');
  document.getElementById('toolDrawerOverlay').style.display = 'none';
  syncBodyScrollLock();
}
let consoleFilter = 'all';
let prevConsoleKey = '';
function openConsoleDrawer(){
  const drawer = document.getElementById('consoleDrawer');
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  document.getElementById('consoleDrawerOverlay').style.display = 'block';
  prevConsoleKey = '';
  renderConsole(lastDashboard);
  syncBodyScrollLock();
}
function closeConsoleDrawer(){
  const drawer = document.getElementById('consoleDrawer');
  drawer.classList.remove('open');
  drawer.setAttribute('aria-hidden', 'true');
  document.getElementById('consoleDrawerOverlay').style.display = 'none';
  syncBodyScrollLock();
}
function setConsoleFilter(mode){
  consoleFilter = mode || 'all';
  document.querySelectorAll('#consoleFilters .term-filter').forEach(b => {
    b.classList.toggle('active', b.dataset.cfilter === consoleFilter);
  });
  prevConsoleKey = '';
  renderConsole(lastDashboard);
}
function filterConsoleEntries(logs){
  if (consoleFilter === 'tool') return logs.filter(l => l.source === 'tool');
  if (consoleFilter === 'server') return logs.filter(l => l.source !== 'tool');
  if (consoleFilter === 'error') return logs.filter(l => l.level === 'error' || l.level === 'warn');
  return logs;
}
function renderConsole(d){
  if (!d) return;
  const logs = d.serverLogs || [];
  const inFlight = d.inFlightCalls || [];
  const errCount = logs.filter(l => l.level === 'error').length;
  const badge = document.getElementById('consoleBadge');
  if (badge) {
    badge.textContent = errCount > 0 ? (errCount + ' err') : String(logs.length);
    badge.classList.toggle('has-err', errCount > 0);
  }
  const drawer = document.getElementById('consoleDrawer');
  if (!drawer || !drawer.classList.contains('open')) return;
  const filtered = filterConsoleEntries(logs);
  const showRunning = consoleFilter === 'all' || consoleFilter === 'tool';
  const liveEntries = showRunning ? [...inFlight].reverse() : [];
  const lastId = filtered.length ? filtered[filtered.length - 1].id : 0;
  const key = consoleFilter + '|' + filtered.length + '|' + lastId + '|' + liveEntries.map(c => c.id + ':' + c.elapsedMs).join(',');
  if (key === prevConsoleKey) return;
  prevConsoleKey = key;

  const vp = document.getElementById('consoleViewport');
  const rows = filtered.map(l => {
    const src = ['tool', 'tunnel', 'http', 'server'].includes(l.source) ? l.source : 'server';
    const lvl = ['ok', 'warn', 'error', 'info'].includes(l.level) ? l.level : 'info';
    const clickAttr = l.callId ? ' class="term-line lvl-' + lvl + ' clickable" data-console-call="' + l.callId + '" title="Open call #' + l.callId + ' details"' : ' class="term-line lvl-' + lvl + '"';
    return '<div' + clickAttr + '>' +
      '<span class="term-ts">' + esc(clock(l.ts)) + '</span>' +
      '<span class="term-src ' + src + '">' + esc(src) + '</span>' +
      '<span class="term-msg">' + esc(l.text) + '</span></div>';
  });
  for (const c of liveEntries) {
    rows.push(
      '<div class="term-line lvl-run">' +
      '<span class="term-ts">' + esc(clock(c.ts)) + '</span>' +
      '<span class="term-src tool">tool</span>' +
      '<span class="term-msg">$ ' + esc(c.tool) + ' — ' + esc(c.summary || c.tool) + ' [running ' + c.elapsedMs + ' ms…]</span></div>'
    );
  }
  vp.innerHTML = rows.length ? rows.join('') : '<div class="muted">No console entries match this filter.</div>';
  const metaEl = document.getElementById('consoleMeta');
  if (metaEl) metaEl.textContent = filtered.length + ' line' + (filtered.length === 1 ? '' : 's') + (errCount ? ' · ' + errCount + ' error' + (errCount === 1 ? '' : 's') : '');
  const auto = document.getElementById('consoleAutoScroll');
  if (auto && auto.checked) vp.scrollTop = vp.scrollHeight;
}
async function copyConsoleLog(btn){
  const logs = filterConsoleEntries((lastDashboard && lastDashboard.serverLogs) || []);
  const text = logs.map(l => '[' + l.ts + '] [' + l.source + '/' + l.level + '] ' + l.text).join('\\n');
  try {
    await navigator.clipboard.writeText(text || '(empty)');
    const orig = btn.textContent;
    btn.textContent = 'Copied!';
    setTimeout(() => { btn.textContent = orig; }, 1200);
  } catch (e) {}
}
async function clearConsoleLog(btn){
  if (btn) btn.disabled = true;
  try {
    await fetch('/api/clear-console', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: '{}'
    });
    prevConsoleKey = '';
    tick();
  } finally {
    if (btn) btn.disabled = false;
  }
}
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { hideToolHoverCard(); closeCallDetail(); closeToolList(); closeConsoleDrawer(); closeSecurityDrawer(); closeOAuthDrawer(); closeRotateModal(); }
});
document.addEventListener('mouseover', (e) => {
  const card = e.target.closest('#toolHoverCard');
  if (card) {
    if (toolHideTimer) { clearTimeout(toolHideTimer); toolHideTimer = null; }
    return;
  }
  const area = e.target.closest('#toolDrawerBody [data-tool-hover]');
  if (!area) return;
  if (toolHideTimer) { clearTimeout(toolHideTimer); toolHideTimer = null; }
  const name = area.dataset.toolHover;
  if (!name) return;
  if (shownToolName === name) {
    hoveredToolName = name;
    return;
  }
  if (shownToolName) {
    if (toolHoverTimer) { clearTimeout(toolHoverTimer); toolHoverTimer = null; }
    hoveredToolName = name;
    showToolHoverCard(name, area);
    return;
  }
  if (hoveredToolName === name && toolHoverTimer) return;
  if (toolHoverTimer) { clearTimeout(toolHoverTimer); toolHoverTimer = null; }
  hoveredToolName = name;
  toolHoverTimer = setTimeout(() => {
    toolHoverTimer = null;
    if (hoveredToolName === name) showToolHoverCard(name, area);
  }, 1000);
});
document.addEventListener('mouseout', (e) => {
  const area = e.target.closest('#toolDrawerBody [data-tool-hover]');
  if (area && (!e.relatedTarget || !area.contains(e.relatedTarget))) {
    if (toolHoverTimer) { clearTimeout(toolHoverTimer); toolHoverTimer = null; }
    hoveredToolName = '';
    if (shownToolName) {
      if (toolHideTimer) clearTimeout(toolHideTimer);
      toolHideTimer = setTimeout(() => {
        toolHideTimer = null;
        hideToolHoverCard();
      }, 260);
    }
    return;
  }
  const card = e.target.closest('#toolHoverCard');
  if (card && (!e.relatedTarget || !card.contains(e.relatedTarget))) {
    if (toolHideTimer) clearTimeout(toolHideTimer);
    toolHideTimer = setTimeout(() => {
      toolHideTimer = null;
      hideToolHoverCard();
    }, 180);
  }
});
document.addEventListener('scroll', (e) => {
  if (e.target && e.target.id === 'toolDrawer') hideToolHoverCard();
}, true);

function clock(iso){ try { return new Date(iso).toLocaleTimeString(); } catch (e) { return String(iso); } }
function timeAgo(iso){
  const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return s + 's ago';
  if (s < 3600) return Math.floor(s / 60) + 'm ago';
  if (s < 86400) return Math.floor(s / 3600) + 'h ago';
  return Math.floor(s / 86400) + 'd ago';
}

function copyEl(id, btn){
  const el = document.getElementById(id);
  el.select();
  navigator.clipboard.writeText(el.value).then(() => {
    const orig = btn.innerHTML;
    btn.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="20 6 9 17 4 12"/></svg> Copied!';
    setTimeout(() => { btn.innerHTML = orig; }, 1400);
  });
}

async function setLinkMode(includeToken){
  await saveSetting('includeTokenInLink', !!includeToken);
}

function openSecurityDrawer(){
  renderSecurity(lastDashboard);
  const drawer = document.getElementById('securityDrawer');
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  document.getElementById('securityDrawerOverlay').style.display = 'block';
  syncBodyScrollLock();
}
function closeSecurityDrawer(){
  const drawer = document.getElementById('securityDrawer');
  drawer.classList.remove('open');
  drawer.setAttribute('aria-hidden', 'true');
  document.getElementById('securityDrawerOverlay').style.display = 'none';
  syncBodyScrollLock();
}
function renderOAuthDrawer(d, focusClientId){
  const body = document.getElementById('oauthDrawerBody');
  if (!body) return;
  const list = (d && d.oauthClients) || [];
  const oc = (d && d.oauthApprovedClients) || list.length;
  const at = (d && d.oauthActiveAccessTokens) ?? 0;
  const rt = (d && d.oauthActiveRefreshTokens) ?? 0;
  const summaryHtml = '<div class="muted mono" style="margin-bottom:12px;">' +
    oc + ' approved client' + (oc === 1 ? '' : 's') + ' · ' + at + ' access · ' + rt + ' refresh</div>';
  if (!list.length) {
    body.innerHTML = summaryHtml + '<div class="muted" style="font-size:12px;">No approved OAuth clients.</div>';
    return;
  }
  const itemsHtml = list.map(c => {
    const hosts = Array.isArray(c.redirectHosts) ? c.redirectHosts.filter(Boolean) : [];
    const hostsHtml = hosts.length
      ? '<div class="oauth-client-hosts">' + hosts.map(h => '<span class="oauth-host-chip">' + esc(h) + '</span>').join('') + '</div>'
      : '';
    const stats = ['Approved ' + timeAgo(c.authorizedAt)];
    if (c.lastUsedAt) stats.push('Used ' + timeAgo(c.lastUsedAt));
    if (c.accessTokenExpiresAt) {
      const remMs = new Date(c.accessTokenExpiresAt).getTime() - Date.now();
      if (remMs > 0) stats.push('Access expires in ' + Math.max(1, Math.round(remMs / 3600000)) + 'h');
    } else if (c.hasRefreshToken) {
      stats.push('Refresh active');
    }
    const isFocused = focusClientId && c.id === focusClientId;
    return '<div class="oauth-client-item' + (isFocused ? ' focused' : '') + '" data-oauth-drawer-id="' + esc(c.id) + '">' +
      '<div class="oauth-client-head">' +
      '<div class="oauth-client-title"><span class="oauth-client-name" title="' + esc(c.name) + '">' + esc(c.name) + '</span>' +
      '<span class="oauth-client-id" title="' + esc(c.id) + '">' + esc(c.id.slice(0, 12) + '…') + '</span></div>' +
      '<button type="button" class="btn btn-danger-ghost" style="padding:4px 9px;font-size:10.5px;flex-shrink:0;" data-revoke-client="' + esc(c.id) + '">Revoke</button>' +
      '</div>' +
      hostsHtml +
      '<div class="oauth-client-stats">' + stats.map(s => '<span>' + esc(s) + '</span>').join('<span>·</span>') + '</div>' +
      '</div>';
  }).join('');
  body.innerHTML = summaryHtml + '<div class="oauth-drawer-list">' + itemsHtml + '</div>';
  if (focusClientId) {
    const focusedEl = [...body.querySelectorAll('[data-oauth-drawer-id]')].find(el => el.dataset.oauthDrawerId === focusClientId);
    if (focusedEl && focusedEl.scrollIntoView) focusedEl.scrollIntoView({ block: 'nearest' });
  }
}
function openOAuthDrawer(focusClientId){
  renderOAuthDrawer(lastDashboard, focusClientId);
  const drawer = document.getElementById('oauthDrawer');
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  document.getElementById('oauthDrawerOverlay').style.display = 'block';
  syncBodyScrollLock();
}
function closeOAuthDrawer(){
  const drawer = document.getElementById('oauthDrawer');
  if (!drawer) return;
  drawer.classList.remove('open');
  drawer.setAttribute('aria-hidden', 'true');
  const ov = document.getElementById('oauthDrawerOverlay');
  if (ov) ov.style.display = 'none';
  syncBodyScrollLock();
}
function toggleMaskMasterToken(btn){
  const inp = document.getElementById('secMasterToken');
  if (!inp) return;
  const show = inp.type === 'password';
  inp.type = show ? 'text' : 'password';
  if (btn) btn.textContent = show ? 'Hide' : 'Show';
}
function maskPreview(tok){
  const s = String(tok || '');
  if (s.length <= 10) return '••••••••';
  return s.slice(0, 6) + '…' + s.slice(-4);
}
function generateRandomKeyInput(){
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
  const el = document.getElementById('newKeyValue');
  if (el) el.value = hex;
}
function setKeyFormMsg(text, isOk){
  const el = document.getElementById('keyFormMsg');
  if (!el) return;
  el.textContent = text || '';
  el.style.color = isOk ? 'var(--ok)' : 'var(--err)';
}
async function addSavedKey(btn){
  const nameEl = document.getElementById('newKeyName');
  const valEl = document.getElementById('newKeyValue');
  const actEl = document.getElementById('newKeyActivate');
  const name = (nameEl?.value || '').trim();
  const token = (valEl?.value || '').trim();
  if (!name) return setKeyFormMsg('Enter a token name first.');
  if (btn) btn.disabled = true;
  setKeyFormMsg('');
  try {
    const res = await fetch('/api/keys/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ name, token, activate: actEl ? actEl.checked : true })
    });
    const d = await res.json();
    if (!res.ok || !d.success) return setKeyFormMsg(d.error || 'Failed to save token');
    if (nameEl) nameEl.value = '';
    if (valEl) valEl.value = '';
    setKeyFormMsg('Stored "' + name + '"' + (d.active ? ' and activated.' : '.'), true);
    tick();
  } catch (e) {
    setKeyFormMsg('Error: ' + e.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}
async function selectSavedKey(id, btn){
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/keys/select', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ id })
    });
    const d = await res.json();
    if (!res.ok || !d.success) setKeyFormMsg(d.error || 'Failed to select token');
    else {
      const dispName = (id === 'key_default' || String(d.activeKeyName || '').toLowerCase() === 'default key') ? 'Default Token' : d.activeKeyName;
      setKeyFormMsg('Active master token switched to "' + dispName + '".', true);
    }
    tick();
  } finally {
    if (btn) btn.disabled = false;
  }
}
async function deleteSavedKey(id, btn){
  if (!confirm('Delete this stored master token?')) return;
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/keys/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ id })
    });
    const d = await res.json();
    if (!res.ok || !d.success) setKeyFormMsg(d.error || 'Failed to delete token');
    else setKeyFormMsg('Token deleted.', true);
    tick();
  } finally {
    if (btn) btn.disabled = false;
  }
}
async function copySavedKey(id, btn){
  const keys = (lastDashboard && lastDashboard.savedKeys) || [];
  const k = keys.find(x => x.id === id);
  if (!k || !k.token) return;
  try {
    await navigator.clipboard.writeText(k.token);
    if (btn) {
      const orig = btn.textContent;
      btn.textContent = 'Copied!';
      setTimeout(() => { btn.textContent = orig; }, 1200);
    }
  } catch (e) {}
}

function openRotateModal(){
  const cb = document.getElementById('rotSeverAll');
  if (cb) cb.checked = true;
  const msg = document.getElementById('rotateModalMsg');
  if (msg) msg.textContent = '';
  document.getElementById('rotateTokenOverlay').style.display = 'flex';
  syncBodyScrollLock();
}
function closeRotateModal(){
  const ov = document.getElementById('rotateTokenOverlay');
  if (ov) ov.style.display = 'none';
  syncBodyScrollLock();
}
async function confirmRotateToken(btn){
  const sever = !!document.getElementById('rotSeverAll')?.checked;
  if (btn) { btn.disabled = true; btn.textContent = 'Rotating…'; }
  try {
    const res = await fetch('/api/keys/rotate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ revokeOAuthAndSessions: sever, saveToActiveKey: true })
    });
    const d = await res.json();
    if (!res.ok || !d.success) {
      const msg = document.getElementById('rotateModalMsg');
      if (msg) msg.textContent = d.error || 'Rotation failed';
      return;
    }
    closeRotateModal();
    setKeyFormMsg(sever ? 'Master token rotated; active sessions & OAuth clients severed.' : 'Master token rotated.', true);
    tick();
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Rotate Master Token Now'; }
  }
}

let prevKeysKey = '';
function renderSecurity(d){
  if (!d) return;
  const isDefaultTok = d.activeKeyId === 'key_default' || String(d.activeKeyName || '').toLowerCase() === 'default key';
  const activeDispName = isDefaultTok ? 'Default Token' : (d.activeKeyName || 'Token');
  const badge = document.getElementById('securityBadge');
  if (badge) {
    badge.textContent = d.tokenSource === 'ephemeral' ? 'Ephemeral' : (d.tokenSource === 'cli' ? 'CLI' : activeDispName);
  }
  const srcEl = document.getElementById('secTokenSource');
  if (srcEl) {
    if (d.tokenSource === 'ephemeral') srcEl.innerHTML = '<span class="pill info">Ephemeral · Cloudflare</span>';
    else if (d.tokenSource === 'cli') srcEl.innerHTML = '<span class="pill info">CLI --token override</span>';
    else if (isDefaultTok) srcEl.innerHTML = '<span class="pill ok">Default Saved Token</span>';
    else srcEl.innerHTML = '<span class="pill ok">Saved Token: ' + esc(activeDispName) + '</span>';
  }
  const tokInp = document.getElementById('secMasterToken');
  if (tokInp && d.masterToken) tokInp.value = d.masterToken;
  const togInc = document.getElementById('togSecIncludeToken');
  if (togInc) togInc.checked = !!d.includeTokenInLink;
  const togCf = document.getElementById('togSecCfRotate');
  if (togCf) togCf.checked = !!d.cloudflareRotateToken;

  const keys = d.savedKeys || [];
  const kKey = JSON.stringify(keys.map(k => [k.id, k.name, k.isPersistentActive, k.isRuntimeActive, k.createdAt]));
  if (kKey !== prevKeysKey) {
    prevKeysKey = kKey;
    const listEl = document.getElementById('savedKeysList');
    if (listEl) {
      listEl.innerHTML = keys.length ? keys.map(k => {
        const dispName = (k.id === 'key_default' || String(k.name || '').toLowerCase() === 'default key') ? 'Default Token' : k.name;
        const badges = (k.isRuntimeActive ? '<span class="pill ok">active</span>' : '') +
          (!k.isRuntimeActive && k.isPersistentActive ? '<span class="pill info">persistent default</span>' : '');
        const disableDel = keys.length <= 1 || k.isRuntimeActive || k.isPersistentActive;
        return '<div class="key-item' + (k.isRuntimeActive ? ' active' : '') + '">' +
          '<div class="key-meta">' +
          '<div class="key-name">' + esc(dispName) + ' ' + badges + '</div>' +
          '<div class="key-preview">Added ' + timeAgo(k.createdAt) + '</div>' +
          '</div>' +
          '<div class="key-actions">' +
          (!k.isRuntimeActive ? '<button type="button" class="btn" style="padding:4px 9px;font-size:11px;" data-key-select="' + esc(k.id) + '">Use</button>' : '') +
          '<button type="button" class="btn" style="padding:4px 9px;font-size:11px;" data-key-copy="' + esc(k.id) + '">Copy</button>' +
          '<button type="button" class="btn btn-danger-ghost" style="padding:4px 9px;font-size:11px;"' + (disableDel ? ' disabled title="Switch to another token before deleting"' : '') + ' data-key-delete="' + esc(k.id) + '">Delete</button>' +
          '</div></div>';
      }).join('') : '<div class="muted">No saved tokens.</div>';
    }
  }
}

let prevPendingOAuthKey = '';
function renderPendingOAuth(d){
  const list = (d && d.pendingOAuthRequests) || [];
  const ov = document.getElementById('oauthApprovalOverlay');
  if (!ov) return;
  if (!list.length) {
    if (ov.style.display !== 'none') ov.style.display = 'none';
    prevPendingOAuthKey = '';
    if (document.title !== 'Easy MCP') document.title = 'Easy MCP';
    syncBodyScrollLock();
    return;
  }
  const req = list[0];
  document.title = 'Approval Needed (' + req.verifyCode + ') — Easy MCP';
  const remSec = Math.max(0, Math.floor((new Date(req.expiresAt).getTime() - Date.now()) / 1000));
  const timerEl = document.getElementById('oauthPopTimer');
  if (timerEl) timerEl.textContent = 'Expires in ' + Math.floor(remSec / 60) + 'm ' + (remSec % 60) + 's' + (list.length > 1 ? ' · +' + (list.length - 1) + ' more queued' : '');
  const key = req.reqId + '|' + req.verifyCode + '|' + list.length;
  if (key !== prevPendingOAuthKey) {
    prevPendingOAuthKey = key;
    document.getElementById('oauthPopCode').textContent = req.verifyCode || '------';
    document.getElementById('oauthPopClient').textContent = req.clientName || req.redirectHost || 'Unnamed MCP Client';
    document.getElementById('oauthPopHost').textContent = req.redirectHost || '';
    document.getElementById('oauthPopUri').textContent = req.redirectUri || '';
    const warnEl = document.getElementById('oauthPopLoopback');
    if (warnEl) warnEl.style.display = req.isLoopback ? 'block' : 'none';
    const yesBtn = document.getElementById('oauthPopYes');
    const noBtn = document.getElementById('oauthPopNo');
    if (yesBtn) { yesBtn.dataset.reqId = req.reqId; yesBtn.disabled = false; yesBtn.textContent = 'Yes — Approve Access'; }
    if (noBtn) { noBtn.dataset.reqId = req.reqId; noBtn.disabled = false; noBtn.textContent = 'No — Deny'; }
  }
  ov.style.display = 'flex';
  syncBodyScrollLock();
}
async function decideOAuth(decision, btn){
  const reqId = btn && btn.dataset ? btn.dataset.reqId : '';
  if (!reqId) return;
  const yesBtn = document.getElementById('oauthPopYes');
  const noBtn = document.getElementById('oauthPopNo');
  if (yesBtn) yesBtn.disabled = true;
  if (noBtn) noBtn.disabled = true;
  try {
    await fetch('/api/oauth/decide', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ reqId, decision })
    });
    prevPendingOAuthKey = '';
    await tick();
  } catch (e) {
    if (yesBtn) yesBtn.disabled = false;
    if (noBtn) noBtn.disabled = false;
  }
}

async function setTunnel(mode){
  document.getElementById('mcpUrl').value = '(switching tunnel...)';
  const te = document.getElementById('tunError');
  const rb = document.getElementById('tunReconnectBtn');
  if (te) te.textContent = '';
  if (rb) rb.style.display = 'none';
  await fetch('/api/set-tunnel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
    body: JSON.stringify({ mode })
  });
  tick();
}

let restartPending = false;
function restartNote(text){ document.getElementById('restartMsg').textContent = text; }
async function restartServer(mode){
  if (restartPending) return;
  restartPending = true;
  document.getElementById('restartQuickBtn').disabled = true;
  document.getElementById('restartFullBtn').disabled = true;
  restartNote(mode === 'soft' ? 'Restarting (keeping this link)…' : 'Restarting process…');
  try {
    const res = await fetch('/api/restart', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ mode })
    });
    const d = await res.json();
    if (!d.success) throw new Error(d.error || 'Restart failed');
    if (mode === 'soft') {
      restartNote('Done — reloading…');
      setTimeout(() => location.reload(), 300);
      return;
    }
    restartNote('Waiting for the new process…');
    await waitForRestart();
  } catch (e) {
    if (mode === 'soft') {
      restartNote('Restart failed: ' + e.message);
      restartPending = false;
      document.getElementById('restartQuickBtn').disabled = false;
      document.getElementById('restartFullBtn').disabled = false;
    } else {
      await waitForRestart();
    }
  }
}
function confirmFullRestart(){
  if (!confirm('Full restart re-reads the server code from disk. The Cloudflare tunnel URL changes, so this dashboard link and your AI connector link may stop working. Continue?')) return;
  restartServer('hard');
}
async function waitForRestart(){
  const note = document.getElementById('restartMsg');
  // Give the old process time to release its port before probing.
  await new Promise(r => setTimeout(r, 2500));
  const started = Date.now();
  while (Date.now() - started < 20000) {
    try {
      // Do NOT use the admin secret here: a full restart rotates it, so the
      // page's cached secret would be rejected by the new process forever.
      const res = await fetch('/', { cache: 'no-store' });
      if (res.ok) {
        note.textContent = 'Back online — reloading…';
        setTimeout(() => location.reload(), 300);
        return;
      }
    } catch (e) {}
    await new Promise(r => setTimeout(r, 700));
  }
  note.textContent = 'Server restarted, but this link may be stale. If the page stops working, open the new dashboard link printed in the launcher/console.';
  restartPending = false;
  document.getElementById('restartQuickBtn').disabled = false;
  document.getElementById('restartFullBtn').disabled = false;
}

async function setProject(pathOverride){
  const p = pathOverride || document.getElementById('projectPath').value.trim();
  if (!p) return;
  const res = await fetch('/api/set-project', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
    body: JSON.stringify({ path: p })
  });
  const d = await res.json();
  document.getElementById('msg').textContent = d.success ? '' : (d.error || 'Failed to update folder');
  tick();
}

async function pickFolder(btn){
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = 'Browsing...';
  document.getElementById('msg').textContent = '';
  const hintTimer = setTimeout(() => {
    document.getElementById('msg').textContent = 'Dialog open — check your taskbar if you don\\'t see it, or paste a path directly.';
  }, 5000);
  try {
    const res = await fetch('/api/pick-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: '{}'
    });
    const d = await res.json();
    if (d.success) {
      document.getElementById('msg').textContent = '';
    } else if (d.status === 'cancelled') {
      document.getElementById('msg').textContent = '';
    } else if (d.status === 'busy') {
      document.getElementById('msg').textContent = 'Folder picker is already open — check your taskbar.';
    } else {
      document.getElementById('msg').textContent = 'Couldn\\'t open folder picker. Please paste the folder path directly.';
    }
  } catch (e) {
    document.getElementById('msg').textContent = 'Folder picker failed';
  }
  clearTimeout(hintTimer);
  btn.disabled = false;
  btn.innerHTML = orig;
  tick();
}

async function saveSetting(key, value){
  try {
    const body = {};
    body[key] = value;
    await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify(body)
    });
    tick();
  } catch (e) {
    console.error('Settings update failed', e);
  }
}

async function toggleJail(checked){
  if (checked) {
    const yes = confirm(
      '⚠ DANGEROUS: This will disable the folder jail.\\n\\n' +
      'Connected AI clients will be able to read, write, and execute commands ANYWHERE on this machine — not just inside the project folder.\\n\\n' +
      'Are you absolutely sure?'
    );
    if (!yes) {
      document.getElementById('togSkipJail').checked = false;
      return;
    }
  }
  await saveSetting('skipJail', checked);
}

async function stopJob(id){
  await fetch('/api/stop-job', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
    body: JSON.stringify({ id })
  });
  tick();
}

async function clearSessions(btn){
  btn.disabled = true;
  try {
    await fetch('/api/clear-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: '{}'
    });
    tick();
  } finally {
    btn.disabled = false;
  }
}

async function copyMasterToken(btn){
  const tok = lastDashboard && lastDashboard.masterToken;
  if (!tok) return;
  try {
    await navigator.clipboard.writeText(tok);
    const orig = btn.textContent;
    btn.textContent = 'Copied!';
    setTimeout(() => { btn.textContent = orig; }, 1400);
  } catch (e) {}
}

async function revokeOAuth(btn){
  if (!confirm('Revoke all OAuth clients and access/refresh tokens? Connected OAuth clients will need to re-authorize with your master token.')) return;
  btn.disabled = true;
  try {
    await fetch('/api/revoke-oauth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: '{}'
    });
    tick();
  } finally {
    btn.disabled = false;
  }
}

async function revokeOAuthClient(clientId, btn){
  if (!confirm('Revoke this OAuth client and its tokens?')) return;
  if (btn) btn.disabled = true;
  try {
    await fetch('/api/revoke-oauth-client', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ clientId })
    });
    tick();
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function clearTransportErrors(btn){
  if (btn) btn.disabled = true;
  try {
    await fetch('/api/clear-transport-errors', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: '{}'
    });
    tick();
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function removeRecentProject(p, btn){
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/remove-recent-project', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ path: p })
    });
    const d = await res.json();
    if (!res.ok || !d.success) {
      const msgEl = document.getElementById('msg');
      if (msgEl) msgEl.textContent = d.error || 'Could not remove workspace';
      return;
    }
    tick();
  } catch (e) {
    const msgEl = document.getElementById('msg');
    if (msgEl) msgEl.textContent = e.message;
  } finally {
    if (btn) btn.disabled = false;
  }
}
document.getElementById('recent').addEventListener('click', (e) => {
  const rem = e.target.closest('button[data-remove-recent]');
  if (rem) return removeRecentProject(rem.dataset.removeRecent, rem);
  const btn = e.target.closest('button[data-path]');
  if (btn) setProject(btn.dataset.path);
});
document.getElementById('jobsBody').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-job-id]');
  if (btn) stopJob(btn.dataset.jobId);
});
document.addEventListener('click', (e) => {
  const openClientBtn = e.target.closest('#oauthClientsList [data-open-oauth-client]');
  if (openClientBtn) return openOAuthDrawer(openClientBtn.dataset.openOauthClient);
  const moreClientsBtn = e.target.closest('#oauthClientsList [data-open-oauth-drawer]');
  if (moreClientsBtn) return openOAuthDrawer();
  const revokeDrawerBtn = e.target.closest('#oauthDrawerBody button[data-revoke-client]');
  if (revokeDrawerBtn) return revokeOAuthClient(revokeDrawerBtn.dataset.revokeClient, revokeDrawerBtn);
  const sel = e.target.closest('#savedKeysList button[data-key-select]');
  if (sel) return selectSavedKey(sel.dataset.keySelect, sel);
  const cp = e.target.closest('#savedKeysList button[data-key-copy]');
  if (cp) return copySavedKey(cp.dataset.keyCopy, cp);
  const del = e.target.closest('#savedKeysList button[data-key-delete]');
  if (del) return deleteSavedKey(del.dataset.keyDelete, del);
  const chip = e.target.closest('#toolDrawerBody button[data-tool-cat]');
  if (chip) return toggleToolCategory(chip.dataset.toolCat, chip.dataset.catNext === '1');
  const row = e.target.closest('#consoleViewport [data-console-call]');
  if (row) return openCallDetail(Number(row.dataset.consoleCall));
});
document.addEventListener('change', (e) => {
  const cb = e.target.closest('#toolDrawerBody input[data-toggle-tool]');
  if (cb) toggleSingleTool(cb.dataset.toggleTool, cb.checked);
});

function renderSessions(d){
  if (!d) return;
  const hideZero = !!document.getElementById('hideZeroCall')?.checked;
  const all = d.sessions || [];
  const visible = hideZero ? all.filter(s => (s.calls || 0) > 0) : all;
  const hiddenCount = all.length - visible.length;
  document.getElementById('sessionsCount').textContent = '(' + visible.length + (hiddenCount ? ' · ' + hiddenCount + ' hidden' : '') + ')';
  const sb = document.getElementById('sessionsBody');
  sb.innerHTML = visible.length ? visible.map(s =>
    '<tr><td class="mono"><span class="pill info">' + esc(s.kind) + '</span></td>' +
    '<td class="mono" title="' + esc(s.id) + '">' + esc(s.id) + '</td>' +
    '<td class="mono muted">' + timeAgo(s.createdAt) + '</td>' +
    '<td class="mono muted">' + timeAgo(s.lastActivity) + '</td>' +
    '<td class="mono">' + s.calls + '</td></tr>'
  ).join('') : '<tr><td colspan="5" class="empty">' + (hiddenCount ? 'No sessions with tool calls (' + hiddenCount + ' 0-call probe' + (hiddenCount === 1 ? '' : 's') + ' hidden).' : 'No active sessions.') + '</td></tr>';
}

let serverStartedAt = null;
function fmtUptime(s){
  if (s < 60) return s + 's';
  if (s < 3600) return Math.floor(s/60) + 'm ' + (s%60) + 's';
  return Math.floor(s/3600) + 'h ' + Math.floor((s%3600)/60) + 'm';
}
function tickUptime(){
  if (!serverStartedAt) return;
  const started = new Date(serverStartedAt).getTime();
  if (!isFinite(started)) return;
  const el = document.getElementById('stUptime');
  if (el) el.textContent = '⏱ Uptime: ' + fmtUptime(Math.floor((Date.now() - started) / 1000));
}

let prevRecentsKey = '';
let prevCallsKey = '';
let prevEventsKey = '';
let prevJobsKey = '';
let prevOAuthKey = '';
let prevTransportKey = '';

function fmtBytesShort(n){
  const b = Number(n) || 0;
  if (!b) return '—';
  if (b < 1024) return b + ' B';
  if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
  return (b / 1048576).toFixed(1) + ' MB';
}

async function tick(){
  if (document.hidden) return;
  try {
    const res = await fetch('/api/dashboard', { headers: { 'X-Easy-Mcp-Admin': ADMIN } });
    const d = await res.json();
    lastDashboard = d;

    // Status line in badge
    const folder = folderNameOf(d.project);
    const badgeParts = ['ONLINE', 'v' + (d.version || '?'), folder];
    if (d.readOnly) badgeParts.push('READ-ONLY');
    if (d.disableShell) badgeParts.push('SHELL OFF');
    if (d.protectSecrets === false) badgeParts.push('SECRETS UNGUARDED');
    if (d.skipJail) badgeParts.push('JAIL BYPASSED');
    const statusLine = document.getElementById('statusLine');
    statusLine.textContent = badgeParts.join(' · ');
    statusLine.title = 'Project: ' + d.project;
    statusLine.closest('.hero-badge').title = 'Project: ' + d.project;
    const activeFolder = document.getElementById('activeFolderName');
    if (activeFolder) {
      activeFolder.textContent = folder;
      activeFolder.title = d.project;
      activeFolder.closest('.card-title').title = 'Project: ' + d.project;
    }

    document.getElementById('jailWarn').style.display = d.skipJail ? 'block' : 'none';
    document.getElementById('togReadOnly').checked = d.readOnly;
    document.getElementById('togDisableShell').checked = d.disableShell;
    const tps = document.getElementById('togProtectSecrets');
    if (tps) tps.checked = d.protectSecrets !== false;
    document.getElementById('togSkipJail').checked = d.skipJail;
    const osEl = document.getElementById('oauthSummary');
    if (osEl) {
      const oc = Number(d.oauthApprovedClients) || 0;
      const at = Number(d.oauthActiveAccessTokens) || 0;
      const rt = Number(d.oauthActiveRefreshTokens) || 0;
      osEl.innerHTML = '<div>' + oc + ' approved client' + (oc === 1 ? '' : 's') + '</div><div>' + at + ' access · ' + rt + ' refresh</div>';
    }
    const clientsList = d.oauthClients || [];
    const oauthKey = JSON.stringify([d.oauthApprovedClients || 0, d.oauthActiveAccessTokens ?? 0, d.oauthActiveRefreshTokens ?? 0, clientsList]);
    if (oauthKey !== prevOAuthKey) {
      prevOAuthKey = oauthKey;
      const ocl = document.getElementById('oauthClientsList');
      if (ocl) {
        if (!clientsList.length) {
          ocl.innerHTML = '<div class="oauth-clients-empty">No approved OAuth clients</div>';
        } else {
          const visibleClients = clientsList.slice(0, 3);
          const overflowCount = Math.max(0, clientsList.length - 3);
          ocl.innerHTML = visibleClients.map(c =>
            '<button type="button" class="oauth-client-compact" data-open-oauth-client="' + esc(c.id) + '" title="View details for ' + esc(c.name) + '">' +
            '<span class="oauth-client-name">' + esc(c.name) + '</span></button>'
          ).join('') + (overflowCount > 0
            ? '<button type="button" class="oauth-client-more" data-open-oauth-drawer="1" title="View all ' + clientsList.length + ' approved clients">...more</button>'
            : '');
        }
      }
      const oauthDrawerEl = document.getElementById('oauthDrawer');
      if (oauthDrawerEl && oauthDrawerEl.classList.contains('open')) renderOAuthDrawer(d);
    }

    const displayedEndpoint = d.includeTokenInLink ? d.mcpUrl : d.mcpBaseUrl;
    document.getElementById('mcpUrl').value = displayedEndpoint || '(tunnel starting...)';
    const lmUrl = document.getElementById('linkModeUrlOnly'), lmTok = document.getElementById('linkModeWithToken');
    if (lmUrl && lmTok) {
      lmUrl.classList.toggle('active', !d.includeTokenInLink);
      lmTok.classList.toggle('active', !!d.includeTokenInLink);
    }
    const tc = document.getElementById('tunCloudflare'), tf = document.getElementById('tunFunnel');
    if (tc && tf) {
      tc.classList.toggle('active', d.tunnelMode === 'cloudflare');
      tf.classList.toggle('active', d.tunnelMode === 'funnel');
    }
    const te = document.getElementById('tunError');
    if (te) {
      te.textContent = d.tunnelError || '';
      te.style.color = d.tunnelErrorSeverity === 'warn' ? 'var(--gold)' : '#e5484d';
    }
    const rb = document.getElementById('tunReconnectBtn');
    if (rb) rb.style.display = (d.tunnelMode === 'cloudflare' && d.tunnelError && d.tunnelErrorSeverity === 'error') ? 'inline-flex' : 'none';

    const pp = document.getElementById('projectPath');
    if (document.activeElement !== pp) pp.value = d.project;

    // Recents (safe data-path attribute + click delegation; no inline JS string concat)
    const recentsSlice = d.recentProjects.slice(0, 12);
    const recentsKey = d.project + '|' + recentsSlice.join('\\0');
    if (recentsKey !== prevRecentsKey) {
      prevRecentsKey = recentsKey;
      document.getElementById('recent').innerHTML = recentsSlice.map(p =>
        '<div class="recent-item' + (p === d.project ? ' active' : '') + '">' +
        '<button type="button" class="recent-select" title="' + esc(p) + '" data-path="' + esc(p) + '">' +
        '<span class="recent-path" title="' + esc(p) + '">' + esc(folderNameOf(p)) + '</span>' +
        '</button>' +
        (p === d.project
          ? '<span class="tag">CURRENT</span>'
          : '<button type="button" class="recent-del" data-remove-recent="' + esc(p) + '" title="Remove from recent workspaces" aria-label="Remove from recent workspaces">×</button>') +
        '</div>'
      ).join('');
    }

    // Telemetry
    serverStartedAt = d.startedAt || serverStartedAt;
    tickUptime();
    const elCalls = document.getElementById('stCalls'); if (elCalls) elCalls.textContent = d.totalCalls;
    document.getElementById('stErrors').textContent = d.totalErrors;
    document.getElementById('stSessions').textContent = d.activeSessions;
    document.getElementById('stTools').textContent = d.toolsCount;

    // Recent tool calls (live in-flight rows + human-readable summaries)
    const activeCalls = d.inFlightCalls || [];
    document.getElementById('callsCount').textContent = '(' + d.recentCalls.length + (activeCalls.length ? ' · ' + activeCalls.length + ' running' : '') + ')';
    const revIds = d.recentCalls.filter(c => c.reverted).map(c => c.id).join(',');
    const callsKey = activeCalls.length
      ? ('live:' + activeCalls.map(c => c.id + ':' + c.elapsedMs).join(',') + '|rev:' + revIds)
      : ((d.recentCalls.length ? (d.recentCalls[0].id + ':' + d.recentCalls.length) : '0') + '|rev:' + revIds);
    if (callsKey !== prevCallsKey) {
      prevCallsKey = callsKey;
      const cb = document.getElementById('callsBody');
      const liveRows = activeCalls.map(c => {
        const detail = c.summary || c.tool;
        return '<tr><td class="mono muted">#' + c.id + '</td>' +
          '<td class="mono" title="' + esc(c.ts) + '">' + clock(c.ts) + '</td>' +
          '<td class="mono"><strong>' + esc(c.tool) + '</strong>' +
          (c.sessionId ? ' <span class="muted">/' + esc(c.sessionId) + '</span>' : '') + '</td>' +
          '<td><span class="pill info">' + esc(c.source || 'MCP') + '</span></td>' +
          '<td><span class="pill run">running</span></td>' +
          '<td class="mono">' + c.elapsedMs + ' ms</td>' +
          '<td class="detail mono" title="' + esc(detail) + '">' + esc(detail) + '</td></tr>';
      });
      const doneRows = d.recentCalls.map(c => {
        const detail = c.ok ? (c.summary || c.args || '—') : c.error;
        const statusHtml = '<span class="pill ' + (c.ok ? 'ok' : 'err') + '">' + (c.ok ? 'ok' : 'error') + '</span>' +
          (c.reverted ? ' <span class="pill info">reverted</span>' : '');
        return '<tr><td class="mono muted">#' + c.id + '</td>' +
          '<td class="mono" title="' + esc(c.ts) + '">' + clock(c.ts) + '</td>' +
          '<td class="mono"><button class="tool-link" type="button" title="View call details" onclick="openCallDetail(' + c.id + ')">' + esc(c.tool) + '</button>' +
          (c.sessionId ? ' <span class="muted">/' + esc(c.sessionId) + '</span>' : '') + '</td>' +
          '<td><span class="pill info">' + esc(c.source || 'MCP') + '</span></td>' +
          '<td>' + statusHtml + '</td>' +
          '<td class="mono">' + c.ms + ' ms</td>' +
          '<td class="detail mono" title="' + esc(detail) + '">' + esc(detail) + '</td></tr>';
      });
      const allRows = [...liveRows, ...doneRows];
      cb.innerHTML = allRows.length ? allRows.join('') : '<tr><td colspan="7" class="empty">No tool calls yet.</td></tr>';
    }

    // Transport & HTTP errors
    const tErrors = d.transportErrors || [];
    const tCard = document.getElementById('transportCard');
    if (tCard) {
      tCard.style.display = tErrors.length ? 'block' : 'none';
      const tcEl = document.getElementById('transportCount');
      if (tcEl) tcEl.textContent = '(' + tErrors.length + ')';
      const tKey = JSON.stringify(tErrors);
      if (tKey !== prevTransportKey) {
        prevTransportKey = tKey;
        document.getElementById('transportBody').innerHTML = tErrors.map(e =>
          '<tr><td class="mono" title="' + esc(e.ts) + '">' + clock(e.ts) + '</td>' +
          '<td><span class="pill err">HTTP ' + esc(e.status) + '</span></td>' +
          '<td class="mono">' + esc(e.method + ' ' + e.path) + '</td>' +
          '<td class="mono muted">' + fmtBytesShort(e.bytes) + '</td>' +
          '<td class="detail mono" title="' + esc(e.message + (e.ua ? ' · UA: ' + e.ua : '')) + '">' + esc(e.message) + '</td></tr>'
        ).join('');
      }
    }

    // Active sessions + session events
    renderSessions(d);
    const eventsKey = JSON.stringify(d.sessionEvents || []);
    if (eventsKey !== prevEventsKey) {
      prevEventsKey = eventsKey;
      document.getElementById('sessionEvents').innerHTML = (d.sessionEvents || []).map(e =>
        '<div>' + clock(e.ts) + ' · ' + esc(e.kind) + ' <span class="pill info">' + esc(e.action) + '</span> <span class="muted">' + esc(e.id) + '</span></div>'
      ).join('') || '<div class="muted">No session events yet.</div>';
    }

    // Live shell console drawer & badge
    renderConsole(d);
    renderSecurity(d);
    renderPendingOAuth(d);

    // Background jobs
    const jobsCard = document.getElementById('jobsCard');
    jobsCard.style.display = d.jobs.length ? 'block' : 'none';
    const jobsKey = JSON.stringify(d.jobs);
    if (jobsKey !== prevJobsKey) {
      prevJobsKey = jobsKey;
      document.getElementById('jobsBody').innerHTML = d.jobs.map(j =>
        '<tr><td>' + esc(j.id) + '</td><td><code>' + esc(j.command) + '</code></td><td>' + esc(j.status) + '</td><td>' +
        (j.status === 'running' ? '<button type="button" class="btn" style="padding:4px 10px;font-size:11px;" data-job-id="' + esc(j.id) + '">Stop</button>' : '') +
        '</td></tr>'
      ).join('');
    }

  } catch (e) {
    document.getElementById('statusLine').textContent = 'SERVER DISCONNECTED';
  }
}

document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });

function closeIntro(){
  try { localStorage.setItem('emcp-intro-seen', '1'); } catch (e) {}
  document.getElementById('introOverlay').style.display = 'none';
  syncBodyScrollLock();
}
try {
  if (!localStorage.getItem('emcp-intro-seen')) {
    document.getElementById('introOverlay').style.display = 'flex';
    syncBodyScrollLock();
  }
} catch (e) {}

tick();
tickUptime();
setInterval(tick, 2000);
setInterval(tickUptime, 1000);
</script>

<div id="callDrawerOverlay" onclick="closeCallDetail()"></div>
<aside id="callDrawer" aria-hidden="true">
  <div class="drawer-head">
    <h2>Tool call details</h2>
    <button class="btn" type="button" onclick="closeCallDetail()">Close</button>
  </div>
  <div id="callDrawerBody"></div>
</aside>

<div id="toolDrawerOverlay" onclick="closeToolList()"></div>
<aside id="toolDrawer" aria-hidden="true">
  <div class="drawer-head">
    <h2>Registered Tools</h2>
    <button class="btn" type="button" onclick="closeToolList()">Close</button>
  </div>
  <div id="toolDrawerBody"></div>
</aside>
<div id="toolHoverCard" aria-hidden="true"></div>

<div id="consoleDrawerOverlay" onclick="closeConsoleDrawer()"></div>
<aside id="consoleDrawer" aria-hidden="true">
  <div class="drawer-head" style="margin-bottom:12px;">
    <h2 style="font-family:'JetBrains Mono',monospace;display:flex;align-items:center;gap:8px;color:#f5f0eb;">
      <span style="color:var(--gold);">&gt;_</span> Easy MCP Console
    </h2>
    <div style="display:flex;gap:6px;">
      <button class="btn" type="button" style="padding:6px 10px;font-size:11px;" onclick="copyConsoleLog(this)">Copy</button>
      <button class="btn btn-danger-ghost" type="button" style="padding:6px 10px;font-size:11px;" onclick="clearConsoleLog(this)">Clear</button>
      <button class="btn" type="button" style="padding:6px 10px;font-size:11px;" onclick="closeConsoleDrawer()">Close</button>
    </div>
  </div>
  <div class="term-toolbar">
    <div class="term-filters" id="consoleFilters">
      <button type="button" class="term-filter active" data-cfilter="all" onclick="setConsoleFilter('all')">All</button>
      <button type="button" class="term-filter" data-cfilter="tool" onclick="setConsoleFilter('tool')">Tool Calls</button>
      <button type="button" class="term-filter" data-cfilter="server" onclick="setConsoleFilter('server')">Server / Tunnel</button>
      <button type="button" class="term-filter" data-cfilter="error" onclick="setConsoleFilter('error')">Errors</button>
    </div>
    <label class="check-pill" style="color:#a79a8c;">
      <input type="checkbox" id="consoleAutoScroll" checked>
      Follow tail
    </label>
  </div>
  <div class="term-viewport" id="consoleViewport">
    <div class="muted">Waiting for server &amp; tool activity…</div>
  </div>
  <div class="term-foot">
    <span id="consoleMeta">0 lines</span>
    <span>Click any tool line for full arguments &amp; diff</span>
  </div>
</aside>

<div id="securityDrawerOverlay" onclick="closeSecurityDrawer()"></div>
<aside id="securityDrawer" aria-hidden="true">
  <div class="drawer-head">
    <h2>Security &amp; Master Tokens</h2>
    <button class="btn" type="button" onclick="closeSecurityDrawer()">Close</button>
  </div>

  <div class="sec-section">
    <div class="sec-title">
      <span>Active Master Token</span>
      <span id="secTokenSource"><span class="pill ok">Saved Token</span></span>
    </div>
    <div class="input-row">
      <input type="password" class="input-text" id="secMasterToken" readonly value="">
      <button class="btn" type="button" style="padding:8px 12px;font-size:11.5px;" onclick="toggleMaskMasterToken(this)">Show</button>
      <button class="btn" type="button" style="padding:8px 12px;font-size:11.5px;" onclick="copyMasterToken(this)">Copy</button>
    </div>
    <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:10px;flex-wrap:wrap;">
      <span class="muted" style="font-size:11px;">Persists across runs until rotated or switched.</span>
      <button class="btn btn-danger-ghost" type="button" style="padding:7px 12px;font-size:11.5px;" onclick="openRotateModal()">Rotate Token</button>
    </div>
  </div>

  <div class="sec-section">
    <div class="sec-title"><span>Link &amp; Tunnel Settings</span></div>
    <div class="toggle-group">
      <div class="toggle-item" style="padding:6px 0;" data-tip="When OFF, Copy Link copies only /mcp so AI clients use the OAuth 2.1 Yes/No dashboard popup. When ON, appends /<token> for instant access.">
        <div class="toggle-meta">
          <div class="t-title">Include Master Token in MCP Link</div>
          <div class="t-desc">OFF = Triggers OAuth 2.1 · ON = Instant</div>
        </div>
        <label class="switch">
          <input type="checkbox" id="togSecIncludeToken" onchange="saveSetting('includeTokenInLink', this.checked)">
          <span class="slider"></span>
        </label>
      </div>
      <div class="toggle-item" style="padding:6px 0;" data-tip="Optional: mint a fresh ephemeral master token whenever a Cloudflare quick tunnel URL is created/renewed without overwriting your saved tokens.">
        <div class="toggle-meta">
          <div class="t-title">Auto-Rotate on Cloudflare Renewal</div>
          <div class="t-desc">Generates a transient master token that rotates every Cloudflare tunnel run</div>
        </div>
        <label class="switch">
          <input type="checkbox" id="togSecCfRotate" onchange="saveSetting('cloudflareRotateToken', this.checked)">
          <span class="slider"></span>
        </label>
      </div>
    </div>
  </div>

  <div class="sec-section">
    <div class="sec-title">
      <span>Stored Master Tokens</span>
      <span class="mono muted" style="font-size:10px;">~/.easy-mcp/keys.json</span>
    </div>
    <div id="savedKeysList" class="key-list"></div>
    <div class="key-form">
      <div style="font-size:12px;font-weight:600;color:var(--text);">Store New Token</div>
      <input type="text" class="input-text" id="newKeyName" maxlength="60" placeholder="Token name (e.g. Tailscale Permanent, Work Token)">
      <div class="input-row">
        <input type="text" class="input-text" id="newKeyValue" placeholder="Paste token (12–256 URL-safe chars) or Generate">
        <button class="btn" type="button" style="padding:0 14px;font-size:12px;" onclick="generateRandomKeyInput()">Generate</button>
      </div>
      <div class="key-form-foot">
        <label class="check-pill" style="font-size:11.5px;">
          <input type="checkbox" id="newKeyActivate" checked>
          Set as active master token immediately
        </label>
        <button class="btn btn-primary" type="button" style="padding:8px 16px;font-size:12px;" onclick="addSavedKey(this)">Store Token</button>
      </div>
      <div id="keyFormMsg"></div>
    </div>
  </div>

  <div class="sec-section">
    <div class="sec-title"><span>Token Lifetimes</span></div>
    <div class="lifetime-list">
      <div class="lifetime-row"><strong>Master Token</strong><span>Persistent until rotated / switched</span></div>
      <div class="lifetime-row"><strong>OAuth Access Token</strong><span>Expires in 24 hours (auto-renewed)</span></div>
      <div class="lifetime-row"><strong>OAuth Refresh Token</strong><span>Persists until revoked</span></div>
      <div class="lifetime-row"><strong>SSE Session Token</strong><span>Ephemeral per stream (RAM only)</span></div>
    </div>
  </div>
</aside>

<div id="oauthDrawerOverlay" onclick="closeOAuthDrawer()"></div>
<aside id="oauthDrawer" aria-hidden="true">
  <div class="drawer-head">
    <h2>Approved OAuth Clients</h2>
    <div style="display:flex;gap:6px;">
      <button class="btn btn-danger-ghost" type="button" style="padding:6px 10px;font-size:11px;" onclick="revokeOAuth(this)">Revoke All</button>
      <button class="btn" type="button" onclick="closeOAuthDrawer()">Close</button>
    </div>
  </div>
  <div id="oauthDrawerBody"></div>
</aside>

<div id="oauthApprovalOverlay">
  <div class="modal-card">
    <h2>Approve MCP Client Access?</h2>
    <p>An AI client is requesting OAuth 2.1 access to your Easy MCP server. Confirm the details and verification code match your browser tab:</p>
    <div class="verify-code-box">
      <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.1em;color:var(--muted);">Verification Code</div>
      <div class="verify-code-val" id="oauthPopCode">------</div>
    </div>
    <div style="background:var(--input-bg);border:1px solid var(--border);border-radius:9px;padding:10px 12px;font-size:12px;margin-bottom:10px;word-break:break-all;">
      <div><strong>Client:</strong> <span id="oauthPopClient">—</span></div>
      <div style="margin-top:4px;"><strong>Redirect Host:</strong> <code id="oauthPopHost">—</code></div>
      <div style="margin-top:4px;"><strong>Callback URI:</strong> <code id="oauthPopUri">—</code></div>
    </div>
    <div class="modal-warn" id="oauthPopLoopback" style="display:none;">
      <strong>Localhost callback:</strong> Only approve if you just started this login yourself on this machine.
    </div>
    <div id="oauthPopTimer" class="mono muted" style="font-size:11px;margin-bottom:12px;"></div>
    <div style="display:flex;gap:10px;">
      <button type="button" class="btn" id="oauthPopNo" style="flex:1;" onclick="decideOAuth('deny', this)">No — Deny</button>
      <button type="button" class="btn btn-primary" id="oauthPopYes" style="flex:1;" onclick="decideOAuth('approve', this)">Yes — Approve Access</button>
    </div>
  </div>
</div>

<div id="rotateTokenOverlay" onclick="if(event.target===this) closeRotateModal()">
  <div class="modal-card">
    <h2 style="color:var(--err);">Rotate Master Token?</h2>
    <div class="modal-warn">
      <strong>Warning:</strong> Rotating immediately replaces your active Master Token. All existing <strong>Tailscale Funnel</strong> and <strong>Cloudflare</strong> direct token links (<code>/mcp/&lt;token&gt;</code>) will stop working and require updating.
    </div>
    <label class="check-pill" style="color:var(--text);font-size:12px;align-items:flex-start;margin-bottom:14px;">
      <input type="checkbox" id="rotSeverAll" checked style="margin-top:2px;">
      <span>Sever all active connections &amp; revoke all OAuth clients/tokens (all connected Tailscale &amp; Cloudflare clients must re-login)</span>
    </label>
    <div id="rotateModalMsg" style="font-size:12px;color:var(--err);margin-bottom:8px;"></div>
    <div style="display:flex;gap:10px;">
      <button type="button" class="btn" style="flex:1;" onclick="closeRotateModal()">Cancel</button>
      <button type="button" class="btn btn-danger-ghost" style="flex:1;background:rgba(239,68,68,.16);" onclick="confirmRotateToken(this)">Rotate Master Token Now</button>
    </div>
  </div>
</div>
</body>
</html>`;

// OAuth client/token stores (persisted with hashed secrets — the master
// TOKEN is never handed out by /oauth/register or /oauth/token anymore).
const oauthClientsFile = path.join(easyMcpHome, 'oauth-clients.json');
const oauthTokensFile = path.join(easyMcpHome, 'oauth-tokens.json');
function loadOAuthStore(file) { try { return new Map(Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')))); } catch { return new Map(); } }
const oauthClients = loadOAuthStore(oauthClientsFile); // client_id -> { secretHash, redirect_uris, authMethod, createdAt, authorizedAt }
const oauthTokens = loadOAuthStore(oauthTokensFile);   // sha256(token) -> { type, clientId, exp, createdAt }
function pruneOAuthTokens() {
  const now = Date.now();
  for (const [hash, rec] of oauthTokens) {
    if (rec && rec.exp && rec.exp <= now) oauthTokens.delete(hash);
  }
}
pruneOAuthTokens();
let oauthSaveQueued = false;
let oauthSaveInFlight = false;
async function flushOAuthWrites() {
  if (oauthSaveInFlight) { oauthSaveQueued = true; return; }
  oauthSaveInFlight = true;
  try {
    do {
      oauthSaveQueued = false;
      pruneOAuthTokens();
      const clientsSnap = JSON.stringify(Object.fromEntries(oauthClients));
      const tokensSnap = JSON.stringify(Object.fromEntries(oauthTokens));
      await fs.promises.mkdir(easyMcpHome, { recursive: true, mode: 0o700 });
      for (const [file, data] of [[oauthClientsFile, clientsSnap], [oauthTokensFile, tokensSnap]]) {
        const tmp = file + '.tmp';
        await fs.promises.writeFile(tmp, data, { mode: 0o600 });
        await fs.promises.rename(tmp, file);
        if (process.platform !== 'win32') await fs.promises.chmod(file, 0o600);
      }
    } while (oauthSaveQueued);
  } catch {} finally {
    oauthSaveInFlight = false;
  }
}
function saveOAuth() {
  pruneOAuthTokens();
  flushOAuthWrites();
}
function saveOAuthSync() {
  pruneOAuthTokens();
  try {
    fs.mkdirSync(easyMcpHome, { recursive: true, mode: 0o700 });
    for (const [file, map] of [[oauthClientsFile, oauthClients], [oauthTokensFile, oauthTokens]]) {
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(map)), { mode: 0o600 });
      fs.renameSync(tmp, file);
      if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
    }
  } catch {}
}
function pruneOAuthClients() {
  if (oauthClients.size <= 100) return;
  const activeClientIds = new Set();
  const now = Date.now();
  for (const rec of oauthTokens.values()) {
    if (rec && rec.clientId && (!rec.exp || rec.exp > now)) activeClientIds.add(rec.clientId);
  }
  // Evict unauthorized registrations first so unauthenticated /oauth/register
  // traffic cannot evict legitimate approved clients.
  const unauthorized = [];
  const authorizedList = [];
  for (const entry of oauthClients.entries()) {
    const [id, c] = entry;
    if (c.authorizedAt || activeClientIds.has(id)) authorizedList.push(entry);
    else unauthorized.push(entry);
  }
  unauthorized.sort((a, b) => (a[1].createdAt || 0) - (b[1].createdAt || 0));
  authorizedList.sort((a, b) => (a[1].createdAt || 0) - (b[1].createdAt || 0));
  const excess = oauthClients.size - 100;
  const toDelete = [...unauthorized, ...authorizedList].slice(0, excess);
  for (const [id] of toDelete) oauthClients.delete(id);
}
const registerHits = [];
function registerRateOk() {
  const now = Date.now();
  while (registerHits.length && registerHits[0] < now - 60000) registerHits.shift();
  if (registerHits.length >= 20) return false;
  registerHits.push(now);
  return true;
}
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function isLoopbackRedirectHost(hostname) {
  return ['127.0.0.1', 'localhost', '[::1]'].includes(String(hostname || '').toLowerCase());
}
function validRedirectUri(u) {
  try {
    const x = new URL(String(u));
    if (x.hash || x.username || x.password) return false;
    if (x.protocol === 'https:') return true;
    return x.protocol === 'http:' && isLoopbackRedirectHost(x.hostname);
  } catch { return false; }
}
// OAuth 2.1 / RFC 8252 redirect URI matching: exact match for https URIs,
// and exact match modulo dynamic port for native loopback http URIs.
function redirectUriMatches(registered, candidate) {
  if (registered === candidate) return true;
  try {
    const a = new URL(registered);
    const b = new URL(candidate);
    if (a.protocol !== 'http:' || b.protocol !== 'http:') return false;
    if (!isLoopbackRedirectHost(a.hostname) || a.hostname.toLowerCase() !== b.hostname.toLowerCase()) return false;
    return a.pathname === b.pathname && a.search === b.search && !b.hash && !b.username && !b.password;
  } catch { return false; }
}
const oauthCodes = new Map(); // code -> { exp, challenge, method, clientId, redirectUri }
const pendingOAuthRequests = new Map(); // reqId -> { verifyCode, clientId, clientName, clientUri, redirectUri, redirectHost, isLoopback, state, challenge, method, status, code, createdAt, exp }
const authFailHits = [];
function authAttemptAllowed() {
  const now = Date.now();
  while (authFailHits.length && authFailHits[0] < now - 60000) authFailHits.shift();
  return authFailHits.length < 10;
}
function noteAuthFailure() {
  authFailHits.push(Date.now());
}
function generateVerifyCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let raw = '';
  for (let i = 0; i < 6; i++) raw += alphabet[bytes[i] % alphabet.length];
  return raw.slice(0, 3) + '-' + raw.slice(3, 6);
}
function prunePendingOAuthRequests() {
  const now = Date.now();
  for (const [k, v] of pendingOAuthRequests) {
    if (!v || v.exp <= now) pendingOAuthRequests.delete(k);
  }
}
function buildOAuthRedirectUrl(pending, req, { code, error }) {
  const issBase = publicUrl || `http://${req.headers.host || '127.0.0.1:' + PORT}`;
  const target = new URL(pending.redirectUri);
  if (pending.state) target.searchParams.set('state', pending.state);
  target.searchParams.set('iss', issBase);
  if (code) target.searchParams.set('code', code);
  else if (error) target.searchParams.set('error', error);
  return target.toString();
}
function renderAuthorizePage(res, statusCode, { reqId, verifyCode, clientId, clientName, clientUri, redirectUri, error, showFallbackOpen }) {
  const parsed = new URL(redirectUri);
  const isLoopback = parsed.protocol === 'http:' && isLoopbackRedirectHost(parsed.hostname);
  const displayName = clientName || parsed.host || 'Unnamed MCP Client';
  const nonce = crypto.randomBytes(16).toString('base64');
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorize Easy MCP</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#0d0c0a;color:#f5f0eb;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px}
.box{max-width:480px;width:100%;background:#151311;border:1px solid #29241f;border-radius:14px;padding:24px;box-sizing:border-box}
h1{font-size:18px;margin:0 0 12px}p{font-size:13px;color:#96897b;line-height:1.5;margin:0 0 12px}code{color:#f59e0b;word-break:break-all;font-family:monospace}
.meta{background:#100f0d;border:1px solid #29241f;border-radius:8px;padding:10px 12px;margin:0 0 14px;font-size:12px;color:#d6cdc2;word-break:break-all}
.meta div+div{margin-top:6px}.warn{background:rgba(245,158,11,.12);border:1px solid rgba(245,158,11,.45);color:#fcd34d;border-radius:8px;padding:9px 11px;font-size:12px;margin:0 0 14px;line-height:1.45}
.err{background:rgba(239,68,68,.12);border:1px solid #ef4444;color:#fca5a5;border-radius:8px;padding:9px 11px;font-size:12px;margin:0 0 14px;line-height:1.45}
.dash-wait{background:rgba(245,158,11,.08);border:1px solid rgba(245,158,11,.35);border-radius:10px;padding:14px;margin:0 0 14px;text-align:center}
.dash-wait-title{font-size:13px;font-weight:700;color:#f5f0eb;margin-bottom:6px}
.verify-code{display:inline-block;font-family:monospace;font-size:24px;font-weight:800;letter-spacing:.18em;color:#f59e0b;background:#0d0c0a;border:1px solid rgba(245,158,11,.45);border-radius:8px;padding:8px 16px;margin:8px 0}
.dash-status{font-size:12px;color:#d6cdc2;margin-top:6px}
details{margin-top:12px;border-top:1px solid #29241f;padding-top:12px}
summary{cursor:pointer;font-size:12px;color:#96897b;user-select:none}summary:hover{color:#f59e0b}
input[type=password]{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #29241f;background:#100f0d;color:#f5f0eb;font-family:monospace;font-size:13px;margin:8px 0 12px}
.row{display:flex;gap:10px}button{flex:1;padding:10px;border-radius:8px;border:1px solid #29241f;cursor:pointer;font-weight:600;font-size:13px}
.ok{background:#d9480f;border-color:#d9480f;color:#fff}.no{background:#1a1715;color:#f5f0eb}</style></head>
<body><div class="box">
<h1>Authorize MCP Client</h1>
<p><strong>${escapeHtml(displayName)}</strong> is requesting access to your Easy MCP server. Verify the destination below before approving:</p>
<div class="meta">
<div><strong>Client Name:</strong> <code>${escapeHtml(displayName)}</code></div>
<div><strong>Client ID:</strong> <code>${escapeHtml(clientId)}</code></div>
${clientUri ? `<div><strong>Client URI:</strong> <code>${escapeHtml(clientUri)}</code></div>` : ''}
<div><strong>Redirect Host:</strong> <code>${escapeHtml(parsed.host)}</code></div>
<div><strong>Callback URI:</strong> <code>${escapeHtml(redirectUri)}</code></div>
</div>
${isLoopback ? '<div class="warn"><strong>Localhost callback:</strong> This client redirects to a local loopback address. Only approve if you just started this authorization yourself on this machine.</div>' : ''}
${error ? `<div class="err">${escapeHtml(error)}</div>` : ''}
<div class="dash-wait">
<div class="dash-wait-title">Confirm in your local Easy MCP Dashboard</div>
<p style="margin:0 0 4px;">Match this verification code in the popup on <code>http://127.0.0.1:${PORT}/</code> and click <strong>Yes</strong>:</p>
<div class="verify-code">${escapeHtml(verifyCode || '------')}</div>
<div class="dash-status" id="authStatus">Waiting for Yes / No confirmation in your Easy MCP dashboard…</div>
<noscript><p class="warn" style="margin-top:10px;">JavaScript is disabled. After confirming in the dashboard, <a style="color:#f59e0b" href="/oauth/authorize/complete?req_id=${encodeURIComponent(reqId)}">click here to continue</a>.</p></noscript>
</div>
<details${showFallbackOpen ? ' open' : ''}>
<summary>Can't access local dashboard? Approve with Master Token instead</summary>
<p style="margin-top:10px;">Paste your Easy MCP master token (from the Security sidepanel or <code>~/.easy-mcp/token</code>):</p>
<form method="POST" action="/oauth/authorize">
<input type="hidden" name="req_id" value="${escapeHtml(reqId)}">
<input type="password" name="token" placeholder="Paste Easy MCP master token" autocomplete="off" required>
<div class="row">
<button type="submit" name="decision" value="deny" class="no" formnovalidate>Deny</button>
<button type="submit" name="decision" value="approve" class="ok">Approve Access</button>
</div></form></details>
<script nonce="${nonce}">
(function(){
  var reqId = ${JSON.stringify(reqId)};
  var statusEl = document.getElementById('authStatus');
  var timer = setInterval(function(){
    fetch('/oauth/authorize/status?req_id=' + encodeURIComponent(reqId), { cache: 'no-store' })
      .then(function(r){ return r.json(); })
      .then(function(d){
        if (!d || d.status === 'pending') return;
        clearInterval(timer);
        if (d.status === 'approved' || d.status === 'denied') {
          if (statusEl) statusEl.textContent = d.status === 'approved' ? 'Approved — redirecting back to client…' : 'Denied — redirecting back to client…';
          window.location.replace('/oauth/authorize/complete?req_id=' + encodeURIComponent(reqId));
        } else if (d.status === 'expired') {
          if (statusEl) statusEl.textContent = 'Authorization request expired. Please restart from your AI client.';
        }
      })
      .catch(function(){});
  }, 1500);
})();
</script>
</div></body></html>`;
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Pragma': 'no-cache',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'`
  });
  return res.end(html);
}
const server = http.createServer(async (req, res) => {
  try {
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
      // Token-in-path form: /mcp/<token> (one-paste link, no '?' for strict URL fields)
      const pathTokenMatch = url.pathname.match(/^\/mcp\/([^/]+)$/);
      if (pathTokenMatch) {
        req._pathToken = decodeURIComponent(pathTokenMatch[1]);
        url.pathname = '/mcp';
      }
    } catch {
      throw new HttpError(400, 'Malformed request URL');
    }

    // Browser-to-localhost hardening: block Private Network Access preflights,
    // DNS-rebinding Host headers, and cross-site form/fetch posts to loopback.
    if (req.headers['access-control-request-private-network'] === 'true') { res.writeHead(403); return res.end(); }
    if (!hostAllowed(req)) { res.writeHead(403); return res.end(); }
    if (isLoopbackHost(req.headers.host) && req.method !== 'GET' && req.method !== 'HEAD' && req.headers['sec-fetch-site'] === 'cross-site') { res.writeHead(403); return res.end(); }

    // CORS only where web MCP clients need it — never on /oauth/* or /api/*,
    // and never a reflected origin (that let any website read responses).
    const corsPath = url.pathname === '/mcp' || url.pathname === '/sse' || url.pathname === '/messages' || url.pathname.startsWith('/.well-known/');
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

    const isAdminRoute = url.pathname === '/' || url.pathname === '/dashboard' || url.pathname.startsWith('/api/');
    if (isAdminRoute) {
      // Dashboard control plane: local browser only — never through the
      // tunnel, never with an MCP/OAuth token.
      if (!isLocalAdminRequest(req)) return sendJson(res, 404, { error: 'Not found' });
      if (url.pathname.startsWith('/api/') && !safeEqual(req.headers['x-easy-mcp-admin'] || '', ADMIN_SECRET)) {
        return sendJson(res, 401, { error: 'Unauthorized' });
      }
    } else if (!isPublicPath(url.pathname) && !authorized(req, url)) {
      if (url.pathname === '/mcp' || url.pathname === '/sse' || url.pathname === '/messages' || url.pathname === '/call') {
        const hasToken = !!bearerOf(req, url);
        recordTransportError(req, 401, hasToken ? 'Unauthorized (invalid or expired token)' : 'Unauthorized (missing bearer token)');
      }
      if (url.pathname === '/mcp') {
        const base = publicUrl || `http://${req.headers.host || '127.0.0.1:' + PORT}`;
        res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`);
      }
      return sendJson(res, 401, { error: 'Unauthorized' });
    }

    if (url.pathname === '/.well-known/oauth-authorization-server' || url.pathname === '/.well-known/openid-configuration') {
      const base = publicUrl || `http://${req.headers.host || '127.0.0.1:' + PORT}`;
      return sendJson(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        registration_endpoint: `${base}/oauth/register`,
        scopes_supported: ['mcp', 'mcp:read', 'mcp:write'],
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none'],
        authorization_response_iss_parameter_supported: true
      });
    }

    if (url.pathname === '/.well-known/oauth-protected-resource' || url.pathname.startsWith('/.well-known/oauth-protected-resource/')) {
      const base = publicUrl || `http://${req.headers.host || '127.0.0.1:' + PORT}`;
      const suffix = url.pathname.slice('/.well-known/oauth-protected-resource'.length) || '/mcp';
      return sendJson(res, 200, {
        resource: `${base}${suffix}`,
        authorization_servers: [base],
        bearer_methods_supported: ['header'],
        scopes_supported: ['mcp']
      });
    }

    if (url.pathname === '/oauth/register' && req.method === 'POST') {
      if (!registerRateOk()) return sendJson(res, 429, { error: 'rate_limited', error_description: 'Too many registrations, try again in a minute' });
      let meta = {};
      try { meta = JSON.parse(await readBody(req, 65536) || '{}'); } catch {}
      const rawUris = Array.isArray(meta.redirect_uris) ? meta.redirect_uris : [];
      const redirectUris = rawUris.filter(u => validRedirectUri(u));
      if (!rawUris.length || redirectUris.length !== rawUris.length) {
        return sendJson(res, 400, { error: 'invalid_redirect_uri', error_description: 'At least one valid https (or http loopback) redirect_uri is required' });
      }
      const authMethod = ['none', 'client_secret_post', 'client_secret_basic'].includes(meta.token_endpoint_auth_method) ? meta.token_endpoint_auth_method : 'client_secret_post';
      const clientName = String(meta.client_name || '').trim().slice(0, 120);
      const clientUri = String(meta.client_uri || '').trim().slice(0, 300);
      const redirectHosts = [...new Set(redirectUris.map(u => { try { return new URL(u).host; } catch { return ''; } }).filter(Boolean))];
      const clientId = 'mcp_' + crypto.randomBytes(16).toString('hex');
      const clientSecret = authMethod === 'none' ? '' : crypto.randomBytes(32).toString('hex');
      oauthClients.set(clientId, {
        name: clientName || redirectHosts[0] || 'Unnamed MCP Client',
        clientUri,
        redirectHosts,
        secretHash: clientSecret ? sha256hex(clientSecret) : '',
        redirect_uris: redirectUris,
        authMethod,
        createdAt: Date.now()
      });
      pruneOAuthClients();
      saveOAuth();
      const out = {
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_secret_expires_at: 0,
        redirect_uris: redirectUris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: authMethod,
        scope: 'mcp'
      };
      if (clientName) out.client_name = clientName;
      if (clientUri) out.client_uri = clientUri;
      if (clientSecret) out.client_secret = clientSecret;
      return sendJson(res, 201, out);
    }

    if (url.pathname === '/oauth/authorize') {
      if (req.method === 'GET') {
        const redirectUri = url.searchParams.get('redirect_uri') || '';
        const state = url.searchParams.get('state') || '';
        const clientId = url.searchParams.get('client_id') || '';
        const challenge = url.searchParams.get('code_challenge') || '';
        const method = url.searchParams.get('code_challenge_method') || '';
        const client = oauthClients.get(clientId);

        if (!client) return sendJson(res, 400, { error: 'invalid_client', error_description: 'Unknown client_id — register first' });
        if (url.searchParams.get('response_type') !== 'code') return sendJson(res, 400, { error: 'unsupported_response_type' });
        const uriOk = !!redirectUri && Array.isArray(client.redirect_uris) && client.redirect_uris.some(u => redirectUriMatches(u, redirectUri));
        if (!uriOk) return sendJson(res, 400, { error: 'invalid_redirect_uri' });
        if (!challenge || method !== 'S256') {
          return sendJson(res, 400, { error: 'invalid_request', error_description: 'PKCE with code_challenge_method=S256 is required' });
        }

        const now = Date.now();
        prunePendingOAuthRequests();
        while (pendingOAuthRequests.size >= 100) {
          const oldestKey = pendingOAuthRequests.keys().next().value;
          pendingOAuthRequests.delete(oldestKey);
        }

        const parsedRedirect = new URL(redirectUri);
        const reqId = crypto.randomBytes(24).toString('hex');
        const verifyCode = generateVerifyCode();
        pendingOAuthRequests.set(reqId, {
          verifyCode,
          clientId,
          clientName: client.name || '',
          clientUri: client.clientUri || '',
          redirectUri,
          redirectHost: parsedRedirect.host,
          isLoopback: parsedRedirect.protocol === 'http:' && isLoopbackRedirectHost(parsedRedirect.hostname),
          state,
          challenge,
          method: 'S256',
          status: 'pending',
          code: null,
          createdAt: now,
          exp: now + 300000
        });
        pushServerLog('info', 'server', `OAuth approval requested by ${client.name || parsedRedirect.host} (code ${verifyCode})`);
        return renderAuthorizePage(res, 200, {
          reqId,
          verifyCode,
          clientId,
          clientName: client.name || '',
          clientUri: client.clientUri || '',
          redirectUri,
          error: '',
          showFallbackOpen: false
        });
      }

      if (req.method === 'POST') {
        if (!authAttemptAllowed()) {
          return sendJson(res, 429, { error: 'rate_limited', error_description: 'Too many failed authorization attempts, try again in a minute' });
        }
        const form = new URLSearchParams(await readBody(req, 16384));
        const reqId = form.get('req_id') || '';
        const decision = form.get('decision') || '';
        const submittedToken = (form.get('token') || '').trim();

        const pending = pendingOAuthRequests.get(reqId);
        if (!pending || pending.exp < Date.now() || pending.status !== 'pending') {
          pendingOAuthRequests.delete(reqId);
          return sendJson(res, 400, { error: 'invalid_request', error_description: 'Authorization session expired; please restart from your AI client' });
        }

        if (decision !== 'approve') {
          pendingOAuthRequests.delete(reqId);
          res.writeHead(302, { Location: buildOAuthRedirectUrl(pending, req, { error: 'access_denied' }), 'Cache-Control': 'no-store' });
          return res.end();
        }

        if (!safeEqual(submittedToken, TOKEN)) {
          noteAuthFailure();
          if (!authAttemptAllowed()) {
            pendingOAuthRequests.delete(reqId);
            return sendJson(res, 429, { error: 'rate_limited', error_description: 'Too many failed authorization attempts, try again in a minute' });
          }
          return renderAuthorizePage(res, 403, {
            reqId,
            verifyCode: pending.verifyCode,
            clientId: pending.clientId,
            clientName: pending.clientName || oauthClients.get(pending.clientId)?.name || '',
            clientUri: pending.clientUri || oauthClients.get(pending.clientId)?.clientUri || '',
            redirectUri: pending.redirectUri,
            error: 'Invalid Easy MCP token. Copy the master token from the Security sidepanel and try again.',
            showFallbackOpen: true
          });
        }

        pendingOAuthRequests.delete(reqId);
        const client = oauthClients.get(pending.clientId);
        if (!client) return sendJson(res, 400, { error: 'invalid_client', error_description: 'Client registration no longer exists' });
        client.authorizedAt = Date.now();
        saveOAuth();

        const code = crypto.randomBytes(32).toString('hex');
        oauthCodes.set(code, {
          exp: Date.now() + 60000,
          challenge: pending.challenge,
          method: 'S256',
          clientId: pending.clientId,
          redirectUri: pending.redirectUri
        });
        if (oauthCodes.size > 100) { for (const [k, v] of oauthCodes) { if (v.exp < Date.now()) oauthCodes.delete(k); } }

        res.writeHead(302, { Location: buildOAuthRedirectUrl(pending, req, { code }), 'Cache-Control': 'no-store' });
        return res.end();
      }

      return sendJson(res, 405, { error: 'method_not_allowed' });
    }

    if (url.pathname === '/oauth/authorize/status' && req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      const reqId = url.searchParams.get('req_id') || '';
      const pending = pendingOAuthRequests.get(reqId);
      if (!pending || pending.exp <= Date.now()) {
        if (pending) pendingOAuthRequests.delete(reqId);
        return sendJson(res, 200, { status: 'expired' });
      }
      return sendJson(res, 200, { status: pending.status });
    }

    if (url.pathname === '/oauth/authorize/complete' && req.method === 'GET') {
      const reqId = url.searchParams.get('req_id') || '';
      const pending = pendingOAuthRequests.get(reqId);
      if (!pending || pending.exp <= Date.now()) {
        if (pending) pendingOAuthRequests.delete(reqId);
        return sendJson(res, 400, { error: 'invalid_request', error_description: 'Authorization request expired or already completed' });
      }
      if (pending.status === 'pending') {
        return sendJson(res, 409, { error: 'authorization_pending', error_description: 'Still waiting for dashboard approval' });
      }
      pendingOAuthRequests.delete(reqId);
      const loc = pending.status === 'approved' && pending.code
        ? buildOAuthRedirectUrl(pending, req, { code: pending.code })
        : buildOAuthRedirectUrl(pending, req, { error: 'access_denied' });
      res.writeHead(302, { Location: loc, 'Cache-Control': 'no-store' });
      return res.end();
    }

    if (url.pathname === '/oauth/token' && req.method === 'POST') {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
      const raw = await readBody(req, 65536);
      const form = new URLSearchParams(raw);
      let secret = form.get('client_secret') || '';
      let clientId = form.get('client_id') || '';
      const basic = req.headers.authorization || '';
      if (basic.startsWith('Basic ')) {
        try {
          const [id, ...rest] = Buffer.from(basic.slice(6), 'base64').toString().split(':');
          if (!clientId) clientId = id;
          if (!secret) secret = rest.join(':');
        } catch {}
      }
      const grantType = form.get('grant_type') || 'authorization_code';
      const mintTokens = (cid, keepRefresh) => {
        // Keep at most 1 prior access token per client so in-flight requests
        // around a refresh succeed while oauth-tokens.json stays bounded.
        const priorAccess = [];
        for (const [h, rec] of oauthTokens.entries()) {
          if (rec && rec.type === 'access' && rec.clientId === cid) priorAccess.push([h, rec.createdAt || 0]);
        }
        if (priorAccess.length > 1) {
          priorAccess.sort((a, b) => a[1] - b[1]);
          for (const [h] of priorAccess.slice(0, priorAccess.length - 1)) oauthTokens.delete(h);
        }
        const access = 'emcp_at_' + crypto.randomBytes(32).toString('hex');
        oauthTokens.set(sha256hex(access), { type: 'access', clientId: cid, exp: Date.now() + 86400000, createdAt: Date.now() });
        let refresh = keepRefresh;
        if (!refresh) {
          refresh = 'emcp_rt_' + crypto.randomBytes(32).toString('hex');
          oauthTokens.set(sha256hex(refresh), { type: 'refresh', clientId: cid, exp: 0, createdAt: Date.now() });
        }
        saveOAuth();
        return { access_token: access, token_type: 'Bearer', expires_in: 86400, refresh_token: refresh, scope: 'mcp' };
      };
      if (grantType === 'refresh_token') {
        const rt = form.get('refresh_token') || '';
        const rtHash = rt ? sha256hex(rt) : '';
        const rec = rtHash ? oauthTokens.get(rtHash) : null;
        if (!rec || rec.type !== 'refresh') {
          return sendJson(res, 401, { error: 'invalid_grant', error_description: 'Unknown refresh token' });
        }
        if (clientId && clientId !== rec.clientId) {
          return sendJson(res, 401, { error: 'invalid_grant', error_description: 'Refresh token was issued to another client' });
        }
        const client = oauthClients.get(rec.clientId);
        if (!client) {
          return sendJson(res, 401, { error: 'invalid_client', error_description: 'Unknown client' });
        }
        if (client.authMethod !== 'none' && (!secret || !safeEqual(sha256hex(secret), client.secretHash))) {
          return sendJson(res, 401, { error: 'invalid_client', error_description: 'Client secret mismatch' });
        }
        // OAuth 2.1: rotate refresh tokens for public clients.
        if (client.authMethod === 'none') {
          oauthTokens.delete(rtHash);
          return sendJson(res, 200, mintTokens(rec.clientId, ''));
        }
        return sendJson(res, 200, mintTokens(rec.clientId, rt));
      }
      if (grantType !== 'authorization_code') {
        return sendJson(res, 400, { error: 'unsupported_grant_type' });
      }
      const code = form.get('code') || '';
      const rec = oauthCodes.get(code);
      if (code) oauthCodes.delete(code); // single-use
      if (!rec || rec.exp < Date.now()) {
        return sendJson(res, 401, { error: 'invalid_grant', error_description: 'Unknown or expired code' });
      }
      if (!clientId || rec.clientId !== clientId) {
        return sendJson(res, 401, { error: 'invalid_grant', error_description: 'client_id missing or mismatch' });
      }
      const redirectUri = form.get('redirect_uri') || '';
      if (!redirectUri || redirectUri !== rec.redirectUri) {
        return sendJson(res, 401, { error: 'invalid_grant', error_description: 'redirect_uri missing or mismatch' });
      }
      const verifier = form.get('code_verifier') || '';
      const computedChallenge = verifier ? crypto.createHash('sha256').update(verifier).digest('base64url') : '';
      const pkceOk = !!verifier && safeEqual(computedChallenge, rec.challenge);
      const client = oauthClients.get(rec.clientId);
      if (!client) {
        return sendJson(res, 401, { error: 'invalid_client', error_description: 'Unknown client' });
      }
      const secretOk = client.authMethod === 'none'
        ? true
        : (!!secret && safeEqual(sha256hex(secret), client.secretHash));
      if (!pkceOk || !secretOk) {
        return sendJson(res, 401, { error: 'invalid_client', error_description: 'PKCE verifier or client secret mismatch' });
      }
      return sendJson(res, 200, mintTokens(rec.clientId, ''));
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/dashboard')) {
      // no-store: the page embeds a per-process admin secret; a cached copy
      // from a previous run would silently break every dashboard action.
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "frame-ancestors 'none'"
      });
      return res.end(DASHBOARD_HTML.replace('__EASY_MCP_ADMIN__', ADMIN_SECRET));
    }
    if (req.method === 'GET' && url.pathname === '/api/dashboard') {
      return sendJson(res, 200, dashboardData());
    }
    if (req.method === 'GET' && url.pathname === '/api/call-details') {
      const id = Number(url.searchParams.get('id'));
      const c = recentCalls.find(x => x.id === id);
      if (!c) return sendJson(res, 404, { error: 'Call not found' });
      const snap = getSnapshotMeta(c.id);
      return sendJson(res, 200, {
        id: c.id, ts: c.ts, tool: c.tool, ok: c.ok, ms: c.ms,
        summary: c.summary, meta: c.meta,
        sessionId: c.sessionId, source: c.source, ua: c.ua,
        args: c.argsFull, error: c.errorFull,
        ...snap
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/revert-call') {
      const body = await readJsonBody(req);
      const id = Number(body.id);
      if (!Number.isInteger(id) || id <= 0) return sendJson(res, 400, { success: false, error: 'Valid numeric call id is required' });
      try {
        const result = revertCallSnapshot(id, !!body.force);
        return sendJson(res, 200, { success: true, ...result });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, conflict: !!err.conflict, error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/restart') {
      const { mode } = await readJsonBody(req);
      if (mode !== 'soft' && mode !== 'hard') return sendJson(res, 400, { success: false, error: 'mode must be soft or hard' });
      if (mode === 'soft') {
        softRestart();
        return sendJson(res, 200, { success: true, mode: 'soft', reload: true });
      }
      sendJson(res, 200, { success: true, mode: 'hard', reload: true, tunnelUrlChanges: tunnelMode !== 'none' });
      scheduleFullRestart();
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/set-project') {
      const { path: p } = await readJsonBody(req);
      try { setProject(p); return sendJson(res, 200, { success: true, project: projectRoot }); }
      catch (err) { return sendJson(res, 400, { success: false, error: err.message }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/remove-recent-project') {
      const { path: p } = await readJsonBody(req);
      try { return sendJson(res, 200, { success: true, ...removeRecentProject(p) }); }
      catch (err) { return sendJson(res, 400, { success: false, error: err.message }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/pick-folder') {
      const ac = new AbortController();
      req.on('close', () => { if (!res.writableEnded) ac.abort(); });
      const result = await pickFolderNative({ signal: ac.signal });
      if (result.status === 'ok') {
        try { setProject(result.path); return sendJson(res, 200, { success: true, status: 'ok', project: projectRoot }); }
        catch (err) { return sendJson(res, 400, { success: false, status: 'error', error: err.message }); }
      }
      return sendJson(res, 200, { success: false, status: result.status, error: result.error || null });
    }
    if (req.method === 'POST' && url.pathname === '/api/set-tunnel') {
      const { mode } = await readJsonBody(req);
      try {
        await setTunnel(mode);
        return sendJson(res, 200, { success: !tunnelError, tunnelMode, publicUrl: publicUrl || null, error: tunnelError || null });
      } catch (err) {
        return sendJson(res, 200, { success: false, tunnelMode, error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/settings') {
      const body = await readJsonBody(req);
      let toolsChanged = false;
      if (typeof body.readOnly === 'boolean') { READ_ONLY = body.readOnly; toolsChanged = true; }
      if (typeof body.disableShell === 'boolean') { DISABLE_SHELL = body.disableShell; toolsChanged = true; }
      if (typeof body.skipJail === 'boolean') { SKIP_JAIL = body.skipJail; toolsChanged = true; }
      if (typeof body.protectSecrets === 'boolean') { PROTECT_SECRETS = body.protectSecrets; }
      if (typeof body.includeTokenInLink === 'boolean') {
        INCLUDE_TOKEN_IN_LINK = body.includeTokenInLink;
        saveConfig({ includeTokenInLink: INCLUDE_TOKEN_IN_LINK });
      }
      if (typeof body.cloudflareRotateToken === 'boolean') {
        CLOUDFLARE_ROTATE_TOKEN = body.cloudflareRotateToken;
        saveConfig({ cloudflareRotateToken: CLOUDFLARE_ROTATE_TOKEN });
      }
      if (Array.isArray(body.disabledTools)) {
        const validNames = new Set(TOOLS.map(t => t.name));
        disabledTools.clear();
        for (const n of body.disabledTools) {
          if (typeof n === 'string' && validNames.has(n)) disabledTools.add(n);
        }
        saveDisabledTools();
        toolsChanged = true;
      }
      if (toolsChanged) broadcastToolsListChanged();
      return sendJson(res, 200, {
        success: true,
        readOnly: READ_ONLY,
        disableShell: DISABLE_SHELL,
        skipJail: SKIP_JAIL,
        protectSecrets: PROTECT_SECRETS,
        includeTokenInLink: INCLUDE_TOKEN_IN_LINK,
        cloudflareRotateToken: CLOUDFLARE_ROTATE_TOKEN,
        disabledTools: [...disabledTools]
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/tools') {
      const body = await readJsonBody(req);
      const enabled = !!body.enabled;
      const validMap = new Map(TOOLS.map(t => [t.name, t]));
      let changed = false;
      if (typeof body.name === 'string') {
        if (!validMap.has(body.name)) return sendJson(res, 400, { success: false, error: `Unknown tool: ${body.name}` });
        if (enabled) changed = disabledTools.delete(body.name);
        else if (!disabledTools.has(body.name)) { disabledTools.add(body.name); changed = true; }
      } else if (typeof body.category === 'string') {
        for (const t of TOOLS) {
          if ((t.category || 'Other') !== body.category) continue;
          if (enabled) { if (disabledTools.delete(t.name)) changed = true; }
          else { if (!disabledTools.has(t.name)) { disabledTools.add(t.name); changed = true; } }
        }
      } else if (Array.isArray(body.names)) {
        for (const n of body.names) {
          if (!validMap.has(n)) continue;
          if (enabled) { if (disabledTools.delete(n)) changed = true; }
          else { if (!disabledTools.has(n)) { disabledTools.add(n); changed = true; } }
        }
      } else {
        return sendJson(res, 400, { success: false, error: 'Provide name, category, or names with enabled boolean' });
      }
      if (changed) {
        saveDisabledTools();
        broadcastToolsListChanged();
      }
      return sendJson(res, 200, { success: true, disabledTools: [...disabledTools], toolsCount: toolList().length });
    }
    if (req.method === 'POST' && url.pathname === '/api/stop-job') {
      const { id } = await readJsonBody(req);
      const job = jobs.get(id);
      if (!job) return sendJson(res, 404, { success: false, error: 'Unknown job' });
      job.status = 'stopped';
      killJob(job);
      pruneFinishedJobs();
      return sendJson(res, 200, { success: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/clear-sessions') {
      const cleared = clearTrackedSessions();
      return sendJson(res, 200, { success: true, cleared });
    }
    if (req.method === 'POST' && url.pathname === '/api/clear-transport-errors') {
      const cleared = transportErrors.length;
      transportErrors.length = 0;
      return sendJson(res, 200, { success: true, cleared });
    }
    if (req.method === 'POST' && url.pathname === '/api/clear-console') {
      const cleared = serverLogs.length;
      serverLogs.length = 0;
      return sendJson(res, 200, { success: true, cleared });
    }
    if (req.method === 'POST' && url.pathname === '/api/revoke-oauth') {
      const { revokedClients, revokedTokens } = revokeAllOAuthState();
      console.log(`Dashboard: revoked OAuth state (${revokedClients} clients, ${revokedTokens} tokens)`);
      return sendJson(res, 200, { success: true, revokedClients, revokedTokens });
    }
    if (req.method === 'POST' && url.pathname === '/api/oauth/decide') {
      const { reqId, decision } = await readJsonBody(req);
      if (!reqId || typeof reqId !== 'string' || (decision !== 'approve' && decision !== 'deny')) {
        return sendJson(res, 400, { success: false, error: 'reqId and decision (approve|deny) are required' });
      }
      prunePendingOAuthRequests();
      const pending = pendingOAuthRequests.get(reqId);
      if (!pending || pending.exp <= Date.now() || pending.status !== 'pending') {
        if (pending && pending.exp <= Date.now()) pendingOAuthRequests.delete(reqId);
        return sendJson(res, 404, { success: false, error: 'Authorization request expired or already handled' });
      }
      if (decision === 'deny') {
        pending.status = 'denied';
        pending.exp = Date.now() + 60000;
        console.log(`Dashboard: denied OAuth request from ${pending.clientName || pending.redirectHost}`);
        return sendJson(res, 200, { success: true, status: 'denied' });
      }
      const client = oauthClients.get(pending.clientId);
      if (!client) {
        pendingOAuthRequests.delete(reqId);
        return sendJson(res, 400, { success: false, error: 'Client registration no longer exists' });
      }
      client.authorizedAt = Date.now();
      const code = crypto.randomBytes(32).toString('hex');
      oauthCodes.set(code, {
        exp: Date.now() + 60000,
        challenge: pending.challenge,
        method: 'S256',
        clientId: pending.clientId,
        redirectUri: pending.redirectUri
      });
      if (oauthCodes.size > 100) { for (const [k, v] of oauthCodes) { if (v.exp < Date.now()) oauthCodes.delete(k); } }
      pending.status = 'approved';
      pending.code = code;
      pending.exp = Date.now() + 60000;
      saveOAuth();
      console.log(`Dashboard: approved OAuth client ${client.name || pending.clientId} (${pending.redirectHost})`);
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
      const { clientId } = await readJsonBody(req);
      if (!clientId || typeof clientId !== 'string') {
        return sendJson(res, 400, { success: false, error: 'clientId is required' });
      }
      const client = oauthClients.get(clientId);
      if (!client) return sendJson(res, 404, { success: false, error: 'OAuth client not found' });
      oauthClients.delete(clientId);
      let revokedTokens = 0;
      for (const [hash, rec] of oauthTokens.entries()) {
        if (rec && rec.clientId === clientId) {
          oauthTokens.delete(hash);
          revokedTokens++;
        }
      }
      for (const [code, rec] of oauthCodes.entries()) {
        if (rec && rec.clientId === clientId) oauthCodes.delete(code);
      }
      for (const [rid, rec] of pendingOAuthRequests.entries()) {
        if (rec && rec.clientId === clientId) pendingOAuthRequests.delete(rid);
      }
      saveOAuth();
      console.log(`Dashboard: revoked OAuth client ${clientId} (${client.name || 'Unnamed'}, ${revokedTokens} tokens)`);
      return sendJson(res, 200, { success: true, clientId, revokedTokens });
    }
    if (req.method === 'POST' && url.pathname === '/call') {
      const { name, arguments: toolArgs } = await readJsonBody(req);
      try { return sendJson(res, 200, { success: true, result: await callTool(name, toolArgs, undefined, 'Direct', req.headers['user-agent'] || '') }); }
      catch (err) { return sendJson(res, 400, { success: false, error: err.message }); }
    }
    if (url.pathname === '/mcp' && req.method === 'POST') {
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
      const isInit = messages.some(m => m && m.method === 'initialize');
      let sessionId = req.headers['mcp-session-id'];
      if (isInit) {
        pruneIdleSessions();
        sessionId = crypto.randomBytes(16).toString('hex');
        mcpSessions.set(sessionId, { createdAt: Date.now(), lastActivity: Date.now(), calls: 0 });
        logSessionEvent('streamable-http', 'opened', sessionId);
      } else if (sessionId && mcpSessions.has(sessionId)) {
        mcpSessions.get(sessionId).lastActivity = Date.now();
      }
      const sseId = url.searchParams.get('sessionId') || sessionId;
      const source = url.searchParams.get('sessionId') ? 'SSE' : 'MCP';
      const ua = req.headers['user-agent'] || '';
      const outs = [];
      for (const m of messages) {
        const out = await handleRpc(m, sseId, source, ua);
        if (out) outs.push(out);
      }
      if (!outs.length) { res.writeHead(202); return res.end(); }
      const payload = Array.isArray(parsed) ? outs : outs[0];
      const sseRes = sseId && sseSessions.get(sseId);
      if (sseRes) { try { sseRes.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`); } catch {} }
      const body = JSON.stringify(payload);
      const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) };
      if (sessionId) headers['Mcp-Session-Id'] = sessionId;
      res.writeHead(200, headers);
      return res.end(body);
    }
    if (url.pathname === '/mcp' && req.method === 'GET') {
      const accept = req.headers.accept || '';
      if (!accept.includes('text/event-stream')) {
        // Plain GET (e.g. URL validators): answer with a JSON status of exposed tools only.
        const exposed = toolList();
        return sendJson(res, 200, {
          status: 'online',
          service: 'Easy MCP',
          protocolVersion: '2025-03-26',
          toolsCount: exposed.length,
          tools: exposed.map(t => t.name)
        });
      }
      // Prefer configured publicUrl over untrusted X-Forwarded-Host headers.
      const base = publicUrl || `http://${req.headers.host || '127.0.0.1:' + PORT}`;
      openSseStream(req, res, {
        kind: 'streamable-sse',
        idBytes: 16,
        padProxy: true,
        pingMs: 20000,
        pingEvent: true,
        endpointOf: (id, tok) => `${base}/mcp?sessionId=${id}&token=${tok}`
      });
      return;
    }
    if (url.pathname === '/mcp' && req.method === 'DELETE') {
      const sessionId = req.headers['mcp-session-id'];
      if (sessionId) {
        mcpSessions.delete(sessionId);
        sseSessionMeta.delete(sessionId);
        logSessionEvent('streamable-http', 'closed', sessionId);
      }
      res.writeHead(200);
      return res.end();
    }
    if (req.method === 'GET' && url.pathname === '/sse') {
      openSseStream(req, res, {
        kind: 'legacy-sse',
        idBytes: 8,
        padProxy: false,
        pingMs: 25000,
        pingEvent: false,
        endpointOf: (id, tok) => `/messages?token=${tok}&sessionId=${id}`
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/messages') {
      const sessionId = url.searchParams.get('sessionId');
      const sse = sseSessions.get(sessionId);
      const msg = await readJsonBody(req);
      const out = await handleRpc(msg, sessionId, 'Legacy SSE', req.headers['user-agent'] || '');
      if (out && sse) {
        try { sse.write(`event: message\ndata: ${JSON.stringify(out)}\n\n`); } catch {}
      }
      res.writeHead(202);
      return res.end();
    }
    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    const code = err instanceof HttpError ? err.statusCode : 500;
    const rawUrl = String(req?.url || '');
    if (/^\/(mcp|sse|messages|call)(\/|\?|$)/.test(rawUrl)) {
      recordTransportError(req, code, err.message);
    }
    return sendJson(res, code, { error: err.message });
  }
});

function openSseStream(req, res, { kind, idBytes, padProxy, pingMs, pingEvent, endpointOf }) {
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
  res.writeHead(200, headers);

  const sseId = crypto.randomBytes(idBytes).toString('hex');
  const sseToken = crypto.randomBytes(16).toString('hex');
  if (sseSessions.size >= MAX_SSE_SESSIONS) {
    const oldest = [...sseSessionMeta.entries()].sort((a, b) => (a[1].lastActivity || a[1].createdAt) - (b[1].lastActivity || b[1].createdAt));
    for (const [oldId] of oldest.slice(0, sseSessions.size - MAX_SSE_SESSIONS + 1)) {
      const oldRes = sseSessions.get(oldId);
      const oldKind = sseSessionMeta.get(oldId)?.kind || 'sse';
      sseSessions.delete(oldId);
      sseSessionTokens.delete(oldId);
      sseSessionMeta.delete(oldId);
      try { oldRes?.end(); } catch {}
      logSessionEvent(oldKind, 'evicted', oldId);
    }
  }
  sseSessions.set(sseId, res);
  sseSessionTokens.set(sseId, sseToken);
  sseSessionMeta.set(sseId, { kind, createdAt: Date.now(), lastActivity: Date.now(), calls: 0 });
  logSessionEvent(kind, 'opened', sseId);

  let closed = false;
  let ping = null;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (ping) clearInterval(ping);
    sseSessions.delete(sseId);
    sseSessionTokens.delete(sseId);
    if (sseSessionMeta.delete(sseId)) logSessionEvent(kind, 'closed', sseId);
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

const cleanupTimer = setInterval(() => {
  pruneIdleSessions();
  pruneOAuthTokens();
  prunePendingOAuthRequests();
}, 60000);
cleanupTimer.unref();

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Easy MCP shutting down (${signal})…`);
  clearInterval(cleanupTimer);
  try { stopTunnel(); } catch {}
  clearPidFile();
  for (const job of jobs.values()) {
    if (job.status === 'running') {
      job.status = 'stopped';
      killJob(job);
    }
  }
  clearTrackedSessions();
  saveOAuthSync();
  try {
    server.close(() => process.exit(0));
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  } catch { process.exit(0); }
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use — Easy MCP may already be running. Stop the old instance or use --port <n>.`);
    process.exit(1);
  }
  throw err;
});
server.requestTimeout = 0;
server.keepAliveTimeout = 65000;
server.listen(PORT, '127.0.0.1', () => {
  writePidFile();
  console.log(`Easy MCP server on http://127.0.0.1:${PORT} — project: ${projectRoot}`);
  startTunnel(tunnelMode).catch(err => {
    setTunnelStatus(tunnelMode === 'cloudflare' ? friendlyCloudflareMessage(err.message) : err.message, 'error');
    console.error(`Tunnel startup failed: ${err.message}`);
  });
  if (SKIP_JAIL) console.log('WARNING: --dangerously-skip-jail is ON. The AI can access the whole machine.');
});
