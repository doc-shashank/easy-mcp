#!/usr/bin/env node
/*
 * Easy MCP — launcher
 *
 * Starts the MCP server, opens a Cloudflare quick tunnel (or Tailscale Funnel),
 * and opens the local web dashboard in your browser.
 *
 * Usage:
 *   node easy-mcp.js [project-folder] [--port 9494] [--funnel] [--cloudflare] [--no-tunnel]
 *                    [--no-open] [--headless] [--read-only] [--enable-shell] [--allow-secrets]
 *                    [--token <token>] [--rotate-token] [--dangerously-skip-jail]
 *   node easy-mcp.js status
 *   node easy-mcp.js stop
 */
'use strict';

const { spawn, spawnSync, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const https = require('https');

let VERSION = '0.0.0';
try { VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || VERSION; } catch {}

const easyMcpHome = process.env.EASY_MCP_HOME || path.join(os.homedir(), '.easy-mcp');

function isNewerSemver(latest, current) {
  const parse = (v) => String(v || '').replace(/^v/i, '').split('-')[0].split('.').map(n => Number.parseInt(n, 10) || 0);
  const a = parse(latest);
  const b = parse(current);
  const len = Math.max(a.length, b.length, 3);
  for (let i = 0; i < len; i++) {
    const av = a[i] || 0;
    const bv = b[i] || 0;
    if (av !== bv) return av > bv;
  }
  return false;
}

// npx caches the downloaded tarball, so an installed copy never updates
// itself. Check GitHub for a newer release (or a newer build of the same
// version) and tell the user how to refresh. Silent on any failure.
function checkForUpdate() {
  const configFile = path.join(easyMcpHome, 'config.json');
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch {}
  const req = https.get('https://api.github.com/repos/doc-shashank/easy-mcp/releases/latest', { headers: { 'User-Agent': 'easy-mcp' }, timeout: 4000 }, (res) => {
    let body = '';
    res.on('data', d => { body += d; });
    res.on('end', () => {
      try {
        const rel = JSON.parse(body);
        const rawTag = String(rel.tag_name || '').trim();
        const latest = rawTag.replace(/^v/i, '');
        const tag = rawTag || `v${latest}`;
        const relId = rel.id;
        const seenId = cfg.lastSeenReleaseId;
        const newer = latest && (isNewerSemver(latest, VERSION) || (latest === VERSION && seenId && relId && relId !== seenId));
        if (newer) {
          const repoUrl = 'https://github.com/doc-shashank/easy-mcp';
          console.log(`\nUpdate available: v${latest} (you have v${VERSION}).`);
          console.log(`To update, run: npx -y ${repoUrl}/archive/refs/tags/${tag}.tar.gz`);
          console.log('Or if running from a cloned repo, run: git pull');
        }
        if (relId && relId !== seenId) {
          let latestCfg = {};
          try { latestCfg = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch {}
          latestCfg.lastSeenReleaseId = relId;
          const tmp = `${configFile}.tmp.${process.pid}.${Date.now()}`;
          try {
            fs.mkdirSync(easyMcpHome, { recursive: true, mode: 0o700 });
            fs.writeFileSync(tmp, JSON.stringify(latestCfg, null, 2) + '\n', { mode: 0o600 });
            fs.renameSync(tmp, configFile);
          } catch {
            try { fs.unlinkSync(tmp); } catch {}
          }
        }
      } catch {}
    });
  });
  req.on('error', () => {});
  req.on('timeout', () => req.destroy());
}

const VALUE_FLAGS = new Set(['--port', '--token']);
function argValueFrom(argv, name, fallback) {
  const i = argv.indexOf(name);
  if (i >= 0 && i + 1 < argv.length && !argv[i + 1].startsWith('--')) return argv[i + 1];
  return fallback;
}
function findPositionalArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (VALUE_FLAGS.has(a)) {
      if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    return a;
  }
  return '';
}

function formatHelpText(version = VERSION) {
  return [
    `Easy MCP v${version}`,
    'Connect a local project folder to web AI clients over MCP.',
    '',
    'Usage:',
    '  easy-mcp [folder] [options]',
    '  easy-mcp status',
    '  easy-mcp stop',
    '',
    'Subcommands:',
    '  status                   Show running server status, dashboard URL, PID, and log path',
    '  stop                     Stop any running Easy MCP server, standby, and tunnel processes',
    '  help                     Show this help message',
    '',
    'Options:',
    '  --port <n>               Local dashboard & server bind port (default: 9494)',
    '  --cloudflare             Expose via Cloudflare Quick Tunnel (default)',
    '  --funnel                 Expose via Tailscale Funnel (persistent URL)',
    '  --no-tunnel              Localhost-only mode (no public tunnel)',
    '  --headless               Run detached in the background (--background, --daemon)',
    '  --read-only              Block file writes, deletions, and command execution',
    '  --enable-shell           Start with arbitrary Shell execution enabled (OFF by default)',
    '  --allow-secrets          Start with Secret Guard disabled (ON by default)',
    '  --token <token>          Use an explicit master token (12-256 safe chars)',
    '  --rotate-token           Mint a new master token and revoke existing OAuth sessions',
    '  --dangerously-skip-jail  Disable folder jail (allows machine-wide access)',
    '  --no-open                Do not auto-open the dashboard in your browser',
    '  -v, --version            Print version and exit',
    '  -h, --help               Show this help message and exit'
  ].join('\n');
}

function parseCliArgs(argv, cwd = process.cwd()) {
  const list = Array.isArray(argv) ? argv : [];
  const first = list[0];
  const isHelp = list.includes('--help') || list.includes('-h') || first === 'help';
  const isVersion = !isHelp && (list.includes('--version') || list.includes('-v'));
  const command = isHelp
    ? 'help'
    : isVersion
      ? 'version'
      : ((first === 'status' || first === 'stop') ? first : '');
  const argList = (first === 'status' || first === 'stop' || first === 'help') ? list.slice(1) : list;
  let port = 9494;
  if (command !== 'help' && command !== 'version') {
    const rawPort = argValueFrom(argList, '--port', '9494');
    port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      const err = new Error(`Invalid --port value: ${rawPort}`);
      err.code = 'INVALID_PORT';
      throw err;
    }
  }
  const noTunnel = argList.includes('--no-tunnel');
  const tunnelMode = noTunnel ? 'none' : argList.includes('--funnel') ? 'funnel' : argList.includes('--cloudflare') ? 'cloudflare' : '';
  const skipJail = argList.includes('--dangerously-skip-jail');
  const headless = argList.includes('--headless') || argList.includes('--background') || argList.includes('--daemon');
  const headlessChild = argList.includes('--headless-child');
  const projectArg = command ? '' : findPositionalArg(argList);
  const projectDir = path.resolve(cwd, projectArg || (skipJail ? path.parse(cwd).root : '.'));
  return {
    command,
    port,
    token: argValueFrom(argList, '--token', ''),
    rotateToken: argList.includes('--rotate-token'),
    noTunnel,
    tunnelMode,
    noOpen: argList.includes('--no-open'),
    headless,
    headlessChild,
    readOnly: argList.includes('--read-only'),
    enableShell: argList.includes('--enable-shell'),
    disableShell: argList.includes('--disable-shell'),
    allowSecrets: argList.includes('--allow-secrets'),
    skipJail,
    projectArg,
    projectDir
  };
}

const args = process.argv.slice(2);
function argValue(name, fallback) {
  return argValueFrom(args, name, fallback);
}

let COMMAND = '';
let PORT = 9494;
let TOKEN = '';
let TOKEN_EXPLICIT = false;
let NO_TUNNEL = false;
let TUNNEL_MODE = '';
let NO_OPEN = false;
let HEADLESS = false;
let HEADLESS_CHILD = false;
let projectArg = '';
let SKIP_JAIL = false;
let projectDir = process.cwd();

const VALID_TOKEN_RE = /^[A-Za-z0-9._~-]{12,256}$/;

function writeSecretFile(filePath, content, homeDir = easyMcpHome) {
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
  if (process.platform !== 'win32') fs.chmodSync(filePath, 0o600);
}

function loadToken({ argv = args, env = process.env, homeDir = easyMcpHome } = {}) {
  const rotate = argv.includes('--rotate-token');
  if (rotate) {
    for (const f of ['oauth-tokens.json', 'oauth-clients.json']) {
      try { fs.unlinkSync(path.join(homeDir, f)); } catch {}
    }
  }
  const fromCli = argValueFrom(argv, '--token', '');
  const fromEnv = env.EASY_MCP_TOKEN || '';
  if (fromCli || fromEnv) return { token: fromCli || fromEnv, explicit: true };

  const tokenFile = path.join(homeDir, 'token');
  const keysFile = path.join(homeDir, 'keys.json');
  let keyStore = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(keysFile, 'utf8'));
    if (parsed && Array.isArray(parsed.keys)) keyStore = parsed;
  } catch {}

  if (!rotate) {
    if (keyStore) {
      const activeKey = keyStore.keys.find(k => k && k.id === keyStore.activeKeyId && VALID_TOKEN_RE.test(String(k.token || '').trim()))
        || keyStore.keys.find(k => k && VALID_TOKEN_RE.test(String(k.token || '').trim()));
      if (activeKey) return { token: String(activeKey.token).trim(), explicit: false };
    }
    try {
      const saved = fs.readFileSync(tokenFile, 'utf8').trim();
      if (VALID_TOKEN_RE.test(saved)) return { token: saved, explicit: false };
    } catch {}
  }

  const fresh = crypto.randomBytes(24).toString('hex');
  try { writeSecretFile(tokenFile, fresh + '\n', homeDir); } catch {}
  if (rotate && keyStore) {
    try {
      const nowIso = new Date().toISOString();
      const idx = keyStore.keys.findIndex(k => k && k.id === keyStore.activeKeyId);
      if (idx >= 0) {
        keyStore.keys[idx].token = fresh;
        keyStore.keys[idx].createdAt = nowIso;
      } else {
        const newId = 'key_' + crypto.randomBytes(6).toString('hex');
        keyStore.keys.push({ id: newId, name: 'Rotated Key', token: fresh, createdAt: nowIso });
        keyStore.activeKeyId = newId;
      }
      writeSecretFile(keysFile, JSON.stringify(keyStore, null, 2) + '\n', homeDir);
    } catch {}
  }
  return { token: fresh, explicit: false };
}
function initCliState() {
  const parsed = parseCliArgs(args, process.cwd());
  COMMAND = parsed.command;
  PORT = parsed.port;
  NO_TUNNEL = parsed.noTunnel;
  TUNNEL_MODE = parsed.tunnelMode;
  NO_OPEN = parsed.noOpen;
  HEADLESS = parsed.headless;
  HEADLESS_CHILD = parsed.headlessChild;
  projectArg = parsed.projectArg;
  SKIP_JAIL = parsed.skipJail;
  projectDir = parsed.projectDir;
  if (!COMMAND) {
    const loaded = loadToken();
    TOKEN = loaded.token;
    TOKEN_EXPLICIT = loaded.explicit;
  }
}

function openBrowser(url) {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/$/.test(url)) return;
  const cmd = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const cmdArgs = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  execFile(cmd, cmdArgs, () => {});
}

function findFreePort(start) {
  return new Promise((resolve) => {
    const tryPort = (port, left) => {
      const srv = require('net').createServer();
      srv.once('error', () => { if (left > 0) tryPort(port + 1, left - 1); else resolve(start); });
      srv.once('listening', () => srv.close(() => resolve(port)));
      srv.listen(port, '127.0.0.1');
    };
    tryPort(start, 20);
  });
}

async function waitForPidsExit(pids, timeoutMs = 2500) {
  if (!pids || !pids.length) return;
  const deadline = Date.now() + timeoutMs;
  const remaining = new Set(pids);
  while (remaining.size > 0 && Date.now() < deadline) {
    for (const pid of [...remaining]) {
      try {
        process.kill(pid, 0);
      } catch (err) {
        if (err && err.code !== 'EPERM') remaining.delete(pid);
      }
    }
    if (remaining.size === 0) return;
    await new Promise(r => setTimeout(r, 50));
  }
  for (const pid of remaining) {
    try {
      if (process.platform === 'win32') {
        const tk = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        if (tk.status !== 0) process.kill(pid);
      } else {
        process.kill(pid, 'SIGKILL');
      }
    } catch {}
  }
}

function getProcessCommandLine(pid) {
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `$p = $null; try { $p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction Stop } catch {}; if ($p -and $p.CommandLine) { $p.CommandLine } else { $gp = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($gp) { "procname:" + $gp.ProcessName } }`
      ], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
      if (r.status === 0 && typeof r.stdout === 'string') return r.stdout.trim();
      return '';
    }
    const r = spawnSync('ps', ['-p', String(pid), '-o', 'args='], { encoding: 'utf8', timeout: 2500 });
    if (r.status === 0 && typeof r.stdout === 'string') return r.stdout.trim();
  } catch {}
  return '';
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return !!(err && err.code === 'EPERM');
  }
}

function isExpectedEasyMcpProcess(pid, role) {
  const cmd = getProcessCommandLine(pid).toLowerCase();
  if (!cmd) return false;
  if (cmd.startsWith('procname:')) {
    const name = cmd.slice('procname:'.length).trim();
    if (role === 'server' || role === 'supervisor' || role === 'standby') return name === 'node' || name === 'node.exe';
    if (role === 'tunnel') return name.includes('cloudflared') || name.includes('tailscale');
    return false;
  }
  if (role === 'standby') {
    return cmd.includes('node') && (cmd.includes('standby.js') || cmd.includes('easy-mcp'));
  }
  if (role === 'server' || role === 'supervisor') {
    return cmd.includes('node') && (cmd.includes('easy-mcp') || cmd.includes('server\\index.js') || cmd.includes('server/index.js'));
  }
  if (role === 'tunnel') {
    return cmd.includes('cloudflared') || cmd.includes('tailscale');
  }
  return false;
}

function killOldInstances(homeDir = easyMcpHome) {
  // One Easy MCP at a time: stop only the previous Easy MCP instance recorded
  // in ~/.easy-mcp/server.pid after verifying process identity to avoid PID-reuse hazards.
  const pidFile = path.join(homeDir, 'server.pid');
  let rec = null;
  try { rec = JSON.parse(fs.readFileSync(pidFile, 'utf8')); } catch {}
  if (!rec || typeof rec !== 'object') return [];
  const targets = [
    { pid: rec.supervisorPid, role: 'supervisor' },
    { pid: rec.standbyPid, role: 'standby' },
    { pid: rec.tunnelPid, role: 'tunnel' },
    { pid: rec.serverPid, role: 'server' }
  ].filter(t => Number.isInteger(t.pid) && t.pid > 0 && t.pid !== process.pid);
  const seen = new Set();
  const killed = [];
  for (const { pid, role } of targets) {
    if (seen.has(pid)) continue;
    seen.add(pid);
    if (!isExpectedEasyMcpProcess(pid, role)) continue;
    killed.push(pid);
    try {
      if (process.platform === 'win32') {
        const tk = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        if (tk.status !== 0) process.kill(pid);
      } else {
        process.kill(pid, 'SIGTERM');
      }
    } catch {}
  }
  try { fs.unlinkSync(pidFile); } catch {}
  return killed;
}

function getInstanceStatus(homeDir = easyMcpHome) {
  const pidFile = path.join(homeDir, 'server.pid');
  let rec = null;
  try { rec = JSON.parse(fs.readFileSync(pidFile, 'utf8')); } catch {}
  if (!rec || typeof rec !== 'object') {
    return { running: false, pidFile, logFile: path.join(homeDir, 'server.log') };
  }
  const serverPid = Number.isInteger(rec.serverPid) && rec.serverPid > 0 ? rec.serverPid : null;
  const alive = !!(serverPid && isPidAlive(serverPid) && isExpectedEasyMcpProcess(serverPid, 'server'));
  if (!alive) {
    const standbyPid = Number.isInteger(rec.standbyPid) && rec.standbyPid > 0 ? rec.standbyPid : null;
    if (rec.standby && standbyPid && isPidAlive(standbyPid) && isExpectedEasyMcpProcess(standbyPid, 'standby')) {
      return {
        running: false,
        standby: true,
        standbyPid,
        port: rec.port || 9494,
        pidFile,
        logFile: path.join(homeDir, 'server.log')
      };
    }
    try { fs.unlinkSync(pidFile); } catch {}
    return { running: false, standby: false, pidFile, logFile: path.join(homeDir, 'server.log') };
  }
  const supervisorPid = Number.isInteger(rec.supervisorPid) && rec.supervisorPid > 0 && isPidAlive(rec.supervisorPid)
    ? rec.supervisorPid
    : null;
  const tunnelPid = Number.isInteger(rec.tunnelPid) && rec.tunnelPid > 0 && isPidAlive(rec.tunnelPid)
    ? rec.tunnelPid
    : null;
  return {
    running: true,
    serverPid,
    supervisorPid,
    tunnelPid,
    port: rec.port || 9494,
    headless: !!rec.headless,
    pidFile,
    logFile: path.join(homeDir, 'server.log')
  };
}

function runStatusCommand(homeDir = easyMcpHome) {
  const st = getInstanceStatus(homeDir);
  if (!st.running) {
    if (st.standby) {
      console.log(`Easy MCP is stopped (standby listener active on http://127.0.0.1:${st.port}/, PID ${st.standbyPid}).`);
      return 1;
    }
    console.log('Easy MCP is not running.');
    return 1;
  }
  console.log(`Easy MCP is running (v${VERSION}).`);
  console.log(`PID:        ${st.serverPid}${st.supervisorPid ? ` (supervisor: ${st.supervisorPid})` : ''}`);
  console.log(`Dashboard:  http://127.0.0.1:${st.port}/`);
  console.log(`Mode:       ${st.headless ? 'headless (auto-shuts down when dashboard closes)' : 'standard'}`);
  if (st.headless) console.log(`Log file:   ${st.logFile}`);
  return 0;
}

async function runStopCommand(homeDir = easyMcpHome) {
  const killed = killOldInstances(homeDir);
  if (killed.length === 0) {
    console.log('Easy MCP is not running.');
    return 0;
  }
  await waitForPidsExit(killed, 2500);
  console.log(`Stopped Easy MCP (PID ${killed.join(', ')}).`);
  return 0;
}

function launchHeadlessBackground() {
  fs.mkdirSync(easyMcpHome, { recursive: true, mode: 0o700 });
  const logFile = path.join(easyMcpHome, 'server.log');
  const logFd = fs.openSync(logFile, 'a', 0o600);
  try {
    const childArgs = [__filename, ...args.filter(a => a !== '--headless-child'), '--headless-child'];
    const child = spawn(process.execPath, childArgs, {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', logFd, logFd],
      env: process.env
    });
    child.unref();
    console.log(`Easy MCP v${VERSION} started in headless mode (PID ${child.pid}).`);
    console.log(`Logs: ${logFile}`);
  } finally {
    try { fs.closeSync(logFd); } catch {}
  }
}

function buildRestartArgs(origArgs, resolvedPort) {
  const out = [];
  for (let i = 0; i < origArgs.length; i++) {
    const a = origArgs[i];
    if (a === '--rotate-token') continue; // Never rotate again on Full Restart
    if (a === '--port') {
      if (i + 1 < origArgs.length && !origArgs[i + 1].startsWith('--')) i++;
      continue;
    }
    out.push(a);
  }
  out.push('--port', String(resolvedPort));
  return out;
}

async function main() {
  initCliState();
  if (COMMAND === 'help') {
    console.log(formatHelpText(VERSION));
    process.exit(0);
    return;
  }
  if (COMMAND === 'version') {
    console.log(`easy-mcp v${VERSION}`);
    process.exit(0);
    return;
  }
  if (COMMAND === 'status') {
    process.exit(runStatusCommand());
    return;
  }
  if (COMMAND === 'stop') {
    const code = await runStopCommand();
    process.exit(code);
    return;
  }
  if (HEADLESS && !HEADLESS_CHILD) {
    launchHeadlessBackground();
    return;
  }

  const oldPids = killOldInstances();
  await waitForPidsExit(oldPids, 2500);
  PORT = await findFreePort(PORT);
  if (!fs.existsSync(projectDir)) {
    console.error(`Project folder does not exist: ${projectDir}`);
    process.exit(1);
  }

  let runSpec = {
    port: PORT,
    projectDir,
    hasExplicitProject: Boolean(projectArg || SKIP_JAIL),
    readOnly: args.includes('--read-only'),
    enableShell: args.includes('--enable-shell'),
    disableShell: args.includes('--disable-shell'),
    allowSecrets: args.includes('--allow-secrets'),
    skipJail: SKIP_JAIL,
    tunnelMode: TUNNEL_MODE,
    token: TOKEN,
    tokenExplicit: TOKEN_EXPLICIT,
    headless: HEADLESS,
    openBrowserOnReady: !NO_OPEN
  };

  let activeServer = null;
  let pendingRestart = null;
  let shutdownRequested = false;
  let stopping = false;

  console.log(`Easy MCP v${VERSION}${HEADLESS ? ' (headless)' : ''}`);
  console.log(`Project:   ${runSpec.projectDir}`);
  checkForUpdate();
  if (runSpec.skipJail) console.log('WARNING: --dangerously-skip-jail is ON. The AI can read, write and run commands anywhere on this machine.');
  console.log(`Dashboard: http://127.0.0.1:${runSpec.port}/`);
  if (!HEADLESS) console.log('Press Ctrl+C to stop.');

  function spawnServerChild(spec) {
    const serverArgs = [path.join(__dirname, 'server', 'index.js')];
    if (spec.readOnly) serverArgs.push('--read-only');
    if (spec.enableShell) serverArgs.push('--enable-shell');
    if (spec.disableShell) serverArgs.push('--disable-shell');
    if (spec.allowSecrets) serverArgs.push('--allow-secrets');
    if (spec.skipJail) serverArgs.push('--dangerously-skip-jail');
    if (spec.headless) serverArgs.push('--headless');

    const childEnv = {
      ...process.env,
      EASY_MCP_PORT: String(spec.port),
      EASY_MCP_TOKEN: spec.token,
      EASY_MCP_PROJECT: spec.projectDir,
      EASY_MCP_PROJECT_EXPLICIT: spec.hasExplicitProject ? '1' : '0',
      EASY_MCP_SUPERVISED: '1',
      EASY_MCP_SUPERVISOR_PID: String(process.pid)
    };
    if (spec.headless) {
      childEnv.EASY_MCP_HEADLESS = '1';
    } else {
      delete childEnv.EASY_MCP_HEADLESS;
    }
    if (spec.tokenExplicit) {
      childEnv.EASY_MCP_TOKEN_EXPLICIT = '1';
    } else {
      delete childEnv.EASY_MCP_TOKEN_EXPLICIT;
    }
    if (spec.tunnelMode) {
      childEnv.EASY_MCP_TUNNEL = spec.tunnelMode;
      childEnv.EASY_MCP_TUNNEL_EXPLICIT = '1';
    } else {
      delete childEnv.EASY_MCP_TUNNEL;
      delete childEnv.EASY_MCP_TUNNEL_EXPLICIT;
    }

    const server = spawn(process.execPath, serverArgs, {
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true
    });
    activeServer = server;

    const localDashboard = `http://127.0.0.1:${spec.port}/`;
    let browserOpened = false;
    let stdoutBuf = '';
    const openOnce = () => {
      if (browserOpened || !spec.openBrowserOnReady) return;
      browserOpened = true;
      openBrowser(localDashboard);
    };

    server.stdout.on('data', d => {
      process.stdout.write(d);
      if (!browserOpened && spec.openBrowserOnReady) {
        stdoutBuf = (stdoutBuf + String(d)).slice(-4096);
        if (stdoutBuf.includes('Easy MCP server on http://')) openOnce();
      }
    });
    server.stderr.on('data', d => process.stderr.write(d));
    if (spec.openBrowserOnReady) setTimeout(openOnce, 3000).unref();

    server.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'full-restart') {
        pendingRestart = msg;
      } else if (msg.type === 'shutdown-requested') {
        shutdownRequested = true;
      }
    });

    server.on('exit', (code) => {
      if (activeServer === server) activeServer = null;
      if (pendingRestart && !stopping && !shutdownRequested) {
        const req = pendingRestart;
        pendingRestart = null;
        const reloadedToken = req.tokenOverride
          ? { token: String(req.tokenOverride), explicit: true }
          : loadToken({ argv: [], env: {} });
        const nextSpec = {
          port: Number.isInteger(req.port) && req.port > 0 ? req.port : spec.port,
          projectDir: (typeof req.projectRoot === 'string' && req.projectRoot && fs.existsSync(req.projectRoot))
            ? req.projectRoot
            : spec.projectDir,
          hasExplicitProject: Boolean(req.projectRoot),
          readOnly: !!req.readOnly,
          enableShell: !!req.enableShell,
          disableShell: !req.enableShell,
          allowSecrets: !!req.allowSecrets,
          skipJail: !!req.skipJail,
          tunnelMode: req.noTunnel ? 'none' : '',
          token: reloadedToken.token,
          tokenExplicit: reloadedToken.explicit,
          headless: req.headless !== undefined ? !!req.headless : spec.headless,
          openBrowserOnReady: false
        };
        runSpec = nextSpec;
        console.log('\n[easy-mcp] Full restart requested — respawning server in place...');
        spawnServerChild(nextSpec);
        return;
      }
      process.exit(code ?? 0);
    });
  }

  const stop = () => {
    if (stopping) return;
    stopping = true;
    pendingRestart = null;
    const child = activeServer;
    if (!child || child.exitCode !== null) {
      process.exit(0);
      return;
    }
    let sentIpc = false;
    if (child.connected && typeof child.send === 'function') {
      try {
        child.send({ type: 'shutdown' });
        sentIpc = true;
      } catch {}
    }
    if (!sentIpc && process.platform !== 'win32') {
      try { child.kill('SIGTERM'); } catch {}
    }
    const forceTimer = setTimeout(() => {
      try {
        if (process.platform === 'win32' && child.pid) {
          spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } else if (child.pid) {
          child.kill('SIGKILL');
        }
      } catch {}
      process.exit(0);
    }, 2000);
    forceTimer.unref();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  spawnServerChild(runSpec);
}

if (require.main === module) {
  main().catch(err => { console.error(err.message); process.exit(1); });
}

module.exports = {
  VALUE_FLAGS,
  isNewerSemver,
  findPositionalArg,
  formatHelpText,
  parseCliArgs,
  buildRestartArgs,
  loadToken
};
