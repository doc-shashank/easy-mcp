'use strict';

const fs = require('fs');
const https = require('https');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync, execFile } = require('child_process');
const { safeEqual } = require('./security');

const CF_QUIC_UDP_ERR_RE = /Serve tunnel error|Failed to dial a quic connection|failed to dial to edge with quic|datagram manager error|unreachable network/i;
const CF_BENIGN_STREAM_CANCEL_RE = /\bcanceled by remote with error code 0\b/i;
const CF_HARMLESS_WARN_RE = /failed to sufficiently increase receive buffer size|UDP-Buffer-Sizes|Thank you for trying Cloudflare Tunnel|Your version .* is outdated|Cannot determine default origin certificate path/i;
const CF_RATE_LIMIT_RE = /\b429\b|too many requests|rate.?limit|\berror code:\s*1015\b/i;

function isCloudflareQuicUdpError(raw) {
  const s = String(raw || '');
  if (CF_HARMLESS_WARN_RE.test(s)) return false;
  return CF_QUIC_UDP_ERR_RE.test(s);
}

function isBenignCloudflareStreamCancel(raw) {
  return CF_BENIGN_STREAM_CANCEL_RE.test(String(raw || ''));
}

function formatRetryAfterSeconds(totalSeconds) {
  const sec = Math.max(1, Math.round(totalSeconds));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  if (m > 0) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  return `${s}s`;
}

function extractCloudflareRetryAfter(raw) {
  const s = String(raw || '');
  if (!s) return '';
  // Match Go-style compound durations (e.g. "1m30s", "2m0s", "45s", "1h2m3s") or prose durations ("30 seconds", "2 minutes") or bare Retry-After seconds ("Retry-After: 60")
  const patterns = [
    /retry[- ]?after\s*[:=]?\s*(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)\b/i,
    /(?:retrying|try again)\s+(?:in|after)\s+(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)\b/i,
    /retry[- ]?after\s*[:=]?\s*(\d+)\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)?\b/i,
    /(?:retrying|try again)\s+(?:in|after)\s+(\d+)\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/i
  ];
  for (let i = 0; i < patterns.length; i++) {
    const m = s.match(patterns[i]);
    if (!m) continue;
    if (i <= 1) {
      const h = Number(m[1] || 0);
      const min = Number(m[2] || 0);
      const sec = Number(m[3] || 0);
      const total = h * 3600 + min * 60 + sec;
      if (total > 0) return formatRetryAfterSeconds(total);
    } else {
      const val = Number(m[1] || 0);
      if (!Number.isFinite(val) || val <= 0) continue;
      const unit = String(m[2] || 's').toLowerCase();
      if (unit.startsWith('h')) return formatRetryAfterSeconds(val * 3600);
      if (unit.startsWith('m')) return formatRetryAfterSeconds(val * 60);
      return formatRetryAfterSeconds(val);
    }
  }
  return '';
}

function friendlyCloudflareMessage(raw, { exitedAfterReady = false, launchError = false, protocol = 'auto', fallbackAttempted = false } = {}) {
  const s = String(raw || '');
  const alreadyHttp2 = protocol === 'http2' || !!fallbackAttempted;
  if (launchError) return "Couldn't start cloudflared — check Console.";
  if (/cloudflared.*(download|SHA-256|extract|binary)|(download|SHA-256|checksum).*cloudflared|Release page|Metadata request timed out/i.test(s)) {
    return 'Failed to download cloudflared — check Console.';
  }
  if (CF_RATE_LIMIT_RE.test(s)) {
    const retryAfter = extractCloudflareRetryAfter(s);
    if (retryAfter) return `Cloudflare rate-limited (retry after ${retryAfter}) — or switch to Tailscale.`;
    return 'Cloudflare rate-limited — wait a minute or switch to Tailscale.';
  }
  if (/connection refused/i.test(s) && /127\.0\.0\.1|localhost|origin/i.test(s)) return 'Local server not responding — try Quick Restart.';
  if (!CF_HARMLESS_WARN_RE.test(s) && /quic|failed to dial.*udp|\budp\b|datagram manager error|unreachable network/i.test(s)) {
    return alreadyHttp2
      ? 'Cloudflare tunnel blocked by network/VPN (HTTP/2) — check firewall or switch to Tailscale.'
      : 'Cloudflare QUIC/UDP blocked by network/VPN — try HTTP/2 protocol or Tailscale.';
  }
  if (/serve tunnel error/i.test(s)) {
    return alreadyHttp2
      ? 'Cloudflare tunnel error (HTTP/2) — try Refresh or switch to Tailscale.'
      : 'Cloudflare tunnel error (QUIC/network) — try HTTP/2 protocol or Refresh.';
  }
  if (/no such host|network is unreachable|i\/o timeout|dial tcp|no route to host/i.test(s)) return "Can't reach Cloudflare — check internet or firewall.";
  if (exitedAfterReady) return 'Cloudflare tunnel dropped — click Refresh for a new link.';
  return 'Cloudflare tunnel error — check Console.';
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

function createTunnelManager({
  easyMcpHome,
  pidFile,
  port,
  getBoundPort = null,
  supervisorPid = null,
  headless = false,
  loadConfig,
  saveConfig,
  getProjectRoot,
  realpathOrAncestor,
  getToken,
  getIncludeTokenInLink,
  pushServerLog,
  origConsoleWarn = console.warn.bind(console),
  origConsoleError = console.error.bind(console),
  onStateChanged = () => {},
  spawnFn = spawn,
  spawnSyncFn = spawnSync,
  execFileFn = execFile,
  ensureCloudflaredFn = null,
  tailscaleBinFn = null,
  env = process.env
}) {
  const runExecFileAsync = (file, fargs, opts = {}) => new Promise((resolve, reject) => {
    execFileFn(file, fargs, opts, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
  });

  const overridePublicUrl = (env.EASY_MCP_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const overrideCloudflareUrl = (env.EASY_MCP_CLOUDFLARE_URL || '').trim().replace(/\/+$/, '');
  const overrideFunnelUrl = (env.EASY_MCP_FUNNEL_URL || '').trim().replace(/\/+$/, '');

  let initialMode = env.EASY_MCP_TUNNEL || loadConfig().tunnel || 'cloudflare';
  if (!['cloudflare', 'funnel', 'none', 'both'].includes(initialMode)) initialMode = 'cloudflare';
  let cloudflareProtocol = env.EASY_MCP_CF_PROTOCOL || loadConfig().cloudflareProtocol || 'auto';
  if (cloudflareProtocol !== 'auto' && cloudflareProtocol !== 'http2') cloudflareProtocol = 'auto';

  const providers = {
    cloudflare: {
      active: false,
      url: overrideCloudflareUrl || '',
      proc: null,
      error: '',
      severity: '',
      errorCode: '',
      gen: 0
    },
    funnel: {
      active: false,
      url: overrideFunnelUrl || '',
      proc: null,
      error: '',
      severity: '',
      errorCode: '',
      gen: 0
    }
  };

  if (!providers.funnel.url) {
    const cachedHost = String(env.EASY_MCP_FUNNEL_HOST || loadConfig().lastFunnelHost || '').trim().replace(/\.$/, '');
    if (cachedHost && (initialMode === 'funnel' || initialMode === 'both')) {
      providers.funnel.url = 'https://' + cachedHost;
    }
  }

  let cloudflaredDownloadPromise = null;

  function setProviderStatus(provider, msg, severity = 'error', errorCode = '') {
    const slot = providers[provider];
    if (!slot) return;
    slot.error = msg ? String(msg) : '';
    slot.severity = slot.error ? (severity === 'warn' ? 'warn' : 'error') : '';
    slot.errorCode = slot.error ? String(errorCode || '') : '';
    try { onStateChanged('tunnel'); } catch {}
  }

  function setTunnelStatus(msg, severity = 'error', provider = null) {
    const target = provider && providers[provider]
      ? provider
      : (providers.cloudflare.active ? 'cloudflare' : (providers.funnel.active ? 'funnel' : 'cloudflare'));
    setProviderStatus(target, msg, severity);
  }

  function writePidFile() {
    try {
      fs.mkdirSync(easyMcpHome, { recursive: true, mode: 0o700 });
      const tmp = pidFile + '.tmp.' + process.pid;
      const actualPort = (typeof getBoundPort === 'function' && getBoundPort()) || port;
      const payload = {
        serverPid: process.pid,
        tunnelPid: providers.cloudflare.proc?.pid || null,
        port: actualPort,
        ...(supervisorPid ? { supervisorPid } : {}),
        ...(headless ? { headless: true } : {})
      };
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

  function cloudflaredPath() {
    return path.join(easyMcpHome, 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
  }

  function findSystemCloudflared() {
    const pathEnv = env.PATH || env.Path || process.env.PATH || process.env.Path || '';
    if (!pathEnv) return '';
    const exeName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
    const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
    // Never execute a binary from CWD or the project folder (prevents Windows CWD hijacking).
    const blockedDirs = [];
    for (const d of [process.cwd(), getProjectRoot()]) {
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
        const r = spawnSyncFn(binReal, ['--version'], { shell: false, windowsHide: true, stdio: 'ignore', timeout: 5000 });
        if (r && r.status === 0) return binReal;
      } catch {}
    }
    return '';
  }

  function findSystemTailscale() {
    const pathEnv = env.PATH || env.Path || process.env.PATH || process.env.Path || '';
    const exeName = process.platform === 'win32' ? 'tailscale.exe' : 'tailscale';
    const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const blockedDirs = [];
    for (const d of [process.cwd(), getProjectRoot()]) {
      if (!d) continue;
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
    const candidates = [];
    if (pathEnv) {
      for (const rawEntry of pathEnv.split(path.delimiter)) {
        const entry = rawEntry.trim().replace(/^"|"$/g, '');
        if (!entry || !path.isAbsolute(entry)) continue;
        let dirReal;
        try { dirReal = fs.realpathSync(entry); } catch { continue; }
        const key = norm(dirReal);
        if (seen.has(key) || isBlocked(dirReal)) continue;
        seen.add(key);
        candidates.push(path.join(dirReal, exeName));
      }
    }
    if (process.platform === 'win32') {
      const pf = env.ProgramFiles || process.env.ProgramFiles || 'C:\\Program Files';
      const pf86 = env['ProgramFiles(x86)'] || process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
      candidates.push(
        path.join(pf, 'Tailscale', 'tailscale.exe'),
        path.join(pf86, 'Tailscale', 'tailscale.exe')
      );
    } else if (process.platform === 'darwin') {
      candidates.push(
        '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
        '/opt/homebrew/bin/tailscale',
        '/usr/local/bin/tailscale'
      );
    }
    for (const candidate of candidates) {
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        const binReal = fs.realpathSync(candidate);
        if (isBlocked(path.dirname(binReal))) continue;
        return binReal;
      } catch {}
    }
    return '';
  }

  function resolveTailscaleBin() {
    if (typeof tailscaleBinFn === 'function') return String(tailscaleBinFn() || '');
    if (execFileFn !== execFile) return 'tailscale';
    return findSystemTailscale();
  }

  function isTailscaleAvailable() {
    if (overrideFunnelUrl) return { available: true, bin: 'tailscale' };
    const bin = resolveTailscaleBin();
    return { available: !!bin, bin };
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

  function killCloudflareProc() {
    const slot = providers.cloudflare;
    slot.gen++;
    const proc = slot.proc;
    slot.proc = null;
    if (proc) {
      try {
        if (process.platform === 'win32' && proc.pid && spawnFn === spawn && execFileFn === execFile) {
          execFileFn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => {});
        } else {
          proc.kill();
        }
      } catch {}
    }
    writePidFile();
  }

  function stopTunnel() {
    killCloudflareProc();
    providers.cloudflare.active = false;
    providers.cloudflare.url = overrideCloudflareUrl || '';
    providers.funnel.gen++;
    providers.funnel.active = false;
    providers.funnel.url = overrideFunnelUrl || '';
  }

  async function disableTailscaleFunnel() {
    const tsBin = resolveTailscaleBin() || 'tailscale';
    try {
      await runExecFileAsync(tsBin, ['funnel', '--https=443', 'off'], { timeout: 15000, windowsHide: true });
      return '';
    } catch {
      try {
        await runExecFileAsync(tsBin, ['funnel', 'off'], { timeout: 15000, windowsHide: true });
        return '';
      } catch {
        const msg = `Could not disable Tailscale Funnel automatically — port ${port} may still be publicly routed. Run "tailscale funnel off" manually.`;
        console.warn(msg);
        return msg;
      }
    }
  }

  async function stopProvider(provider, { disableFunnelRemote = true } = {}) {
    const slot = providers[provider];
    if (!slot) return '';
    const wasActive = slot.active;
    slot.active = false;
    setProviderStatus(provider, '', '');
    if (provider === 'cloudflare') {
      killCloudflareProc();
      slot.url = overrideCloudflareUrl || '';
      if (wasActive) pushServerLog('info', 'tunnel', 'Cloudflare tunnel stopped');
      try { onStateChanged('tunnel'); } catch {}
      return '';
    }
    if (provider === 'funnel') {
      slot.gen++;
      slot.url = overrideFunnelUrl || '';
      let warn = '';
      if (wasActive && disableFunnelRemote && !overrideFunnelUrl) {
        warn = await disableTailscaleFunnel();
      }
      if (wasActive) pushServerLog('info', 'tunnel', 'Tailscale Funnel stopped');
      try { onStateChanged('tunnel'); } catch {}
      return warn;
    }
    return '';
  }

  async function startProvider(provider, { protocolOverride = null, fallbackAttempted = false } = {}) {
    if (provider !== 'cloudflare' && provider !== 'funnel') return;
    const slot = providers[provider];
    const gen = ++slot.gen;
    slot.active = true;
    setProviderStatus(provider, '', '');

    if (provider === 'funnel') {
      if (overrideFunnelUrl) {
        slot.url = overrideFunnelUrl;
        try { onStateChanged('tunnel'); } catch {}
        pushServerLog('ok', 'tunnel', `Tailscale Funnel ready (override): ${slot.url}`);
        return;
      }
      pushServerLog('info', 'tunnel', `Configuring Tailscale Funnel for 127.0.0.1:${port}...`);
      const tsBin = resolveTailscaleBin() || 'tailscale';
      let funnelStartErr = '';
      let funnelFailed = false;
      let funnelNotInstalled = false;
      try {
        await runExecFileAsync(tsBin, ['funnel', '--bg', String(port)], { timeout: 20000, windowsHide: true });
      } catch (err) {
        funnelFailed = true;
        if (err && err.code === 'ENOENT') funnelNotInstalled = true;
        funnelStartErr = String(err.stderr || err.stdout || err.message || '').trim().split(/\r?\n/)[0] || 'command failed';
      }
      if (gen !== slot.gen || !slot.active) return;
      if (funnelFailed) {
        slot.active = false;
        slot.url = '';
        const msg = funnelNotInstalled
          ? 'Tailscale is not installed on this machine. Install it from https://tailscale.com/download or switch to Cloudflare / Local Only.'
          : `Tailscale Funnel failed: ${funnelStartErr}`;
        setProviderStatus('funnel', msg, 'error', funnelNotInstalled ? 'TAILSCALE_NOT_INSTALLED' : 'FUNNEL_FAILED');
        pushServerLog('error', 'tunnel', msg);
        origConsoleError(msg);
        return;
      }
      let dnsName = '';
      try {
        const { stdout } = await runExecFileAsync(tsBin, ['status', '--json'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
        dnsName = JSON.parse(stdout || '{}').Self?.DNSName?.replace(/\.$/, '') || '';
      } catch (err) {
        if (err && err.code === 'ENOENT') funnelNotInstalled = true;
      }
      if (gen !== slot.gen || !slot.active) return;
      dnsName = dnsName || env.EASY_MCP_FUNNEL_HOST || '';
      if (!dnsName) {
        slot.active = false;
        slot.url = '';
        const msg = funnelNotInstalled
          ? 'Tailscale is not installed on this machine. Install it from https://tailscale.com/download or switch to Cloudflare / Local Only.'
          : 'Tailscale not found or not signed in. Install: https://tailscale.com/download';
        setProviderStatus('funnel', msg, 'error', funnelNotInstalled ? 'TAILSCALE_NOT_INSTALLED' : '');
        pushServerLog('error', 'tunnel', msg);
        origConsoleError(msg);
        return;
      }
      slot.url = 'https://' + dnsName;
      try { onStateChanged('tunnel'); } catch {}
      try { saveConfig({ lastFunnelHost: dnsName }); }
      catch (err) { pushServerLog('warn', 'tunnel', `Could not persist lastFunnelHost: ${err?.message || err}`); }
      pushServerLog('ok', 'tunnel', `Tailscale Funnel ready: ${slot.url}`);
      const tok = getToken();
      console.log(`MCP link (Tailscale):  ${slot.url}/w/ws_default/mcp${getIncludeTokenInLink() && tok ? '/' + tok : ''}`);
      return;
    }

    // cloudflare
    if (overrideCloudflareUrl) {
      slot.url = overrideCloudflareUrl;
      try { onStateChanged('tunnel'); } catch {}
      pushServerLog('ok', 'tunnel', `Cloudflare tunnel ready (override): ${slot.url}`);
      return;
    }
    const effectiveProtocol = (protocolOverride === 'auto' || protocolOverride === 'http2') ? protocolOverride : cloudflareProtocol;
    const cfArgs = ['tunnel'];
    if (effectiveProtocol === 'http2') cfArgs.push('--protocol', 'http2');
    cfArgs.push('--url', `http://127.0.0.1:${port}`);
    pushServerLog('info', 'tunnel', `Starting Cloudflare quick tunnel (${effectiveProtocol.toUpperCase()}) to 127.0.0.1:${port}...`);
    let bin;
    let proc;
    try {
      bin = ensureCloudflaredFn ? await ensureCloudflaredFn() : await ensureCloudflared();
      if (gen !== slot.gen || !slot.active) return;
      proc = spawnFn(bin, cfArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      if (gen === slot.gen) slot.active = false;
      throw err;
    }
    slot.proc = proc;
    writePidFile();
    let outputBuf = '';
    let lastErrLine = '';
    let lastHighSignalErr = '';
    let quicUdpErrors = 0;
    let fallbackRestarting = false;
    const onData = (d) => {
      if (gen !== slot.gen || slot.proc !== proc) return;
      const chunk = String(d);
      outputBuf = (outputBuf + chunk).slice(-16384);
      for (const rawLine of chunk.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (/Registered tunnel connection/i.test(line)) {
          quicUdpErrors = 0;
          lastErrLine = '';
          lastHighSignalErr = '';
          if (slot.error) setProviderStatus('cloudflare', '', '');
        }
        if (isBenignCloudflareStreamCancel(line)) {
          pushServerLog('info', 'tunnel', `[cloudflared] ${line.slice(0, 260)}`);
          continue;
        }
        if (/\b(ERR|WRN|error|failed|unable)\b/i.test(line) || isCloudflareQuicUdpError(line) || CF_RATE_LIMIT_RE.test(line)) {
          const clipped = line.slice(0, 260);
          const isHarmlessWarn = CF_HARMLESS_WARN_RE.test(line) && !/\bERR\b/.test(line);
          if (!isHarmlessWarn) {
            lastErrLine = clipped;
            if (CF_RATE_LIMIT_RE.test(line) || /\bERR\b/.test(line) || isCloudflareQuicUdpError(line)) {
              // Preserve Retry-After if it appeared on the previous high-signal line or this line
              if (CF_RATE_LIMIT_RE.test(lastHighSignalErr) && !CF_RATE_LIMIT_RE.test(line) && extractCloudflareRetryAfter(line)) {
                lastHighSignalErr = `${lastHighSignalErr} ${clipped}`;
              } else if (!CF_RATE_LIMIT_RE.test(lastHighSignalErr) || CF_RATE_LIMIT_RE.test(line)) {
                lastHighSignalErr = clipped;
              }
            }
          }
          pushServerLog(/\b(ERR|error|failed)\b/i.test(line) && !isHarmlessWarn ? 'error' : 'warn', 'tunnel', `[cloudflared] ${clipped}`);
          if (!slot.url) {
            if (CF_RATE_LIMIT_RE.test(line) || (CF_RATE_LIMIT_RE.test(lastHighSignalErr) && extractCloudflareRetryAfter(line))) {
              setProviderStatus('cloudflare', friendlyCloudflareMessage(lastHighSignalErr || clipped, { protocol: effectiveProtocol, fallbackAttempted }), 'warn');
            } else if (effectiveProtocol === 'auto' && !fallbackAttempted && isCloudflareQuicUdpError(line)) {
              quicUdpErrors++;
              if (quicUdpErrors >= 2 && !fallbackRestarting) {
                fallbackRestarting = true;
                pushServerLog('warn', 'tunnel', 'QUIC/UDP 7844 unreachable — retrying Cloudflare tunnel over HTTP/2 (TCP)');
                killCloudflareProc();
                slot.url = '';
                startProvider('cloudflare', { protocolOverride: 'http2', fallbackAttempted: true }).catch(err => {
                  setProviderStatus('cloudflare', friendlyCloudflareMessage(err?.message || '', { protocol: 'http2', fallbackAttempted: true }), 'error');
                  pushServerLog('error', 'tunnel', `Cloudflare HTTP/2 fallback failed: ${err?.message || err}`);
                });
                return;
              }
            } else if (/no such host|network is unreachable|i\/o timeout|dial tcp|no route to host/i.test(line)) {
              setProviderStatus('cloudflare', friendlyCloudflareMessage(clipped, { protocol: effectiveProtocol, fallbackAttempted }), 'warn');
            }
          } else {
            if (/connection refused/i.test(line) && /127\.0\.0\.1|localhost|origin/i.test(line)) {
              setProviderStatus('cloudflare', 'Local server not responding — try Quick Restart.', 'error');
            } else if (isCloudflareQuicUdpError(line)) {
              setProviderStatus(
                'cloudflare',
                effectiveProtocol === 'http2' || fallbackAttempted
                  ? 'Cloudflare tunnel unreachable — reconnecting (check firewall or switch to Tailscale if persistent).'
                  : 'Cloudflare QUIC/UDP unreachable — reconnecting (try HTTP/2 protocol or Refresh if persistent).',
                'warn'
              );
            } else if (/unregistered|connection reset|context canceled|EOF|broken pipe|retrying|failed to serve quic/i.test(line)) {
              setProviderStatus('cloudflare', 'Cloudflare reconnecting — active sessions may briefly drop.', 'warn');
            }
          }
        }
      }
      if (!slot.url) {
        const m = outputBuf.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/);
        if (m) {
          slot.url = m[0];
          lastErrLine = '';
          lastHighSignalErr = '';
          try { onStateChanged('tunnel'); } catch {}
          if (slot.severity === 'warn') setProviderStatus('cloudflare', '', '');
          pushServerLog('ok', 'tunnel', `Cloudflare tunnel ready: ${slot.url}`);
          const tok = getToken();
          console.log(`MCP link (Cloudflare):  ${slot.url}/w/ws_default/mcp${getIncludeTokenInLink() && tok ? '/' + tok : ''}`);
        }
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('error', (err) => {
      if (gen !== slot.gen || slot.proc !== proc) return;
      slot.proc = null;
      slot.active = false;
      writePidFile();
      const rawMsg = `Cloudflare tunnel failed to launch: ${err.message}`;
      setProviderStatus('cloudflare', friendlyCloudflareMessage(err.message, { launchError: true, protocol: effectiveProtocol, fallbackAttempted }), 'error');
      pushServerLog('error', 'tunnel', rawMsg);
      origConsoleError(rawMsg);
    });
    proc.on('exit', (code, signal) => {
      if (gen !== slot.gen || slot.proc !== proc) return;
      slot.proc = null;
      slot.active = false;
      writePidFile();
      const diagnostic = lastHighSignalErr || lastErrLine;
      if (!slot.url) {
        const rawMsg = diagnostic
          ? `Cloudflare tunnel exited (${code ?? signal}): ${diagnostic}`
          : `Cloudflare tunnel failed to start (exit ${code ?? signal}, no internet route?)`;
        const msgSource = CF_RATE_LIMIT_RE.test(outputBuf) && !CF_RATE_LIMIT_RE.test(diagnostic)
          ? outputBuf.slice(-2048)
          : (diagnostic || rawMsg);
        setProviderStatus('cloudflare', friendlyCloudflareMessage(msgSource, { protocol: effectiveProtocol, fallbackAttempted }), 'error');
        pushServerLog('error', 'tunnel', rawMsg);
        origConsoleError(rawMsg);
      } else {
        slot.url = '';
        setProviderStatus('cloudflare', friendlyCloudflareMessage(diagnostic, { exitedAfterReady: true, protocol: effectiveProtocol, fallbackAttempted }), 'error');
        pushServerLog('warn', 'tunnel', `Cloudflare tunnel exited (code ${code ?? signal})`);
      }
    });
  }

  function getActiveProviders() {
    const out = [];
    if (providers.cloudflare.active) out.push('cloudflare');
    if (providers.funnel.active) out.push('funnel');
    return out;
  }

  function getTunnelMode() {
    const active = getActiveProviders();
    if (active.length === 2) return 'both';
    if (active.length === 1) return active[0];
    return 'none';
  }

  function persistTunnelConfig() {
    const mode = getTunnelMode();
    try { saveConfig({ tunnel: mode === 'both' ? 'cloudflare' : mode, activeTunnels: getActiveProviders() }); }
    catch (err) { pushServerLog('warn', 'tunnel', `Could not persist tunnel mode: ${err?.message || err}`); }
  }

  async function syncProviders(desired) {
    const want = new Set([...(desired || [])].filter(p => p === 'cloudflare' || p === 'funnel'));
    const tasks = [];
    for (const p of ['cloudflare', 'funnel']) {
      if (want.has(p)) {
        const slot = providers[p];
        const needsStart = !slot.active || (p === 'cloudflare' && !slot.proc && !overrideCloudflareUrl && !slot.url);
        if (needsStart) {
          tasks.push(startProvider(p).catch(err => {
            setProviderStatus(p, p === 'cloudflare' ? friendlyCloudflareMessage(err?.message || '') : (err?.message || 'Tunnel failed'), 'error');
            pushServerLog('error', 'tunnel', `${p} startup failed: ${err?.message || err}`);
          }));
        }
      } else if (providers[p].active) {
        tasks.push(stopProvider(p).then(warn => {
          if (warn) pushServerLog('warn', 'tunnel', warn);
        }));
      }
    }
    await Promise.all(tasks);
    persistTunnelConfig();
    try { onStateChanged('tunnel'); } catch {}
  }

  async function reconnectProvider(provider) {
    if (provider !== 'cloudflare' && provider !== 'funnel') {
      throw new Error('Unknown tunnel provider: ' + provider);
    }
    await stopProvider(provider, { disableFunnelRemote: false });
    await startProvider(provider);
    persistTunnelConfig();
  }

  async function startTunnel(mode, opts = {}) {
    if (mode === 'none') {
      await syncProviders([]);
      pushServerLog('info', 'tunnel', 'Tunnel disabled (--no-tunnel / local only)');
      return;
    }
    if (mode === 'both') {
      await syncProviders(['cloudflare', 'funnel']);
      return;
    }
    await startProvider(mode, opts);
    persistTunnelConfig();
  }

  async function setTunnel(mode) {
    if (!['cloudflare', 'funnel', 'none', 'both'].includes(mode)) throw new Error('Unknown tunnel mode: ' + mode);
    if (mode === 'none') {
      await syncProviders([]);
      return;
    }
    if (mode === 'both') {
      await syncProviders(['cloudflare', 'funnel']);
      return;
    }
    await syncProviders([mode]);
  }

  async function setCloudflareProtocol(proto) {
    if (proto !== 'auto' && proto !== 'http2') throw new Error('cloudflareProtocol must be "auto" or "http2"');
    cloudflareProtocol = proto;
    try { saveConfig({ cloudflareProtocol: proto }); }
    catch (err) { pushServerLog('warn', 'tunnel', `Could not persist cloudflareProtocol: ${err?.message || err}`); }
    if (providers.cloudflare.active) {
      await reconnectProvider('cloudflare');
    }
  }

  function getProviderState(provider) {
    const slot = providers[provider];
    if (!slot) return { active: false, url: '', error: '', severity: '', errorCode: '' };
    return {
      active: !!slot.active,
      url: slot.url || '',
      error: slot.error || '',
      severity: slot.severity || '',
      errorCode: slot.errorCode || ''
    };
  }

  function getPublicUrl(provider = null) {
    if (provider === 'cloudflare') {
      return providers.cloudflare.url || overrideCloudflareUrl || (overridePublicUrl && !/\.ts\.net(?:$|\/|:)/i.test(overridePublicUrl) ? overridePublicUrl : '');
    }
    if (provider === 'funnel') {
      return providers.funnel.url || overrideFunnelUrl || (overridePublicUrl && /\.ts\.net(?:$|\/|:)/i.test(overridePublicUrl) ? overridePublicUrl : '');
    }
    return providers.cloudflare.url || providers.funnel.url || overrideCloudflareUrl || overrideFunnelUrl || overridePublicUrl || '';
  }

  function getActivePublicUrls() {
    const cfUrl = (providers.cloudflare.active && providers.cloudflare.url) ? providers.cloudflare.url : overrideCloudflareUrl;
    const tsUrl = (providers.funnel.active && providers.funnel.url) ? providers.funnel.url : overrideFunnelUrl;
    const list = [];
    for (const u of [cfUrl, tsUrl, overridePublicUrl]) {
      if (u && !list.includes(u)) list.push(u);
    }
    return { cloudflare: cfUrl || '', funnel: tsUrl || '', list };
  }

  function matchRequestProvider(req) {
    const rawHost = String(req?.headers?.host || '').trim().toLowerCase();
    const rawXfh = String(req?.headers?.['x-forwarded-host'] || '').split(',')[0].trim().toLowerCase();
    const reqHosts = [rawHost, rawXfh].filter(Boolean);
    const stripDefaultPort = (h, proto) => {
      if (!h) return '';
      if (proto === 'https:' && h.endsWith(':443')) return h.slice(0, -4);
      if (proto === 'http:' && h.endsWith(':80')) return h.slice(0, -3);
      return h;
    };
    const matchUrl = (u) => {
      if (!u || !reqHosts.length) return false;
      try {
        const parsed = new URL(u);
        const candHost = parsed.host.toLowerCase();
        const candNorm = stripDefaultPort(candHost, parsed.protocol);
        return reqHosts.some(h => h === candHost || stripDefaultPort(h, parsed.protocol) === candNorm);
      } catch { return false; }
    };
    const cfCandidate = (providers.cloudflare.active && providers.cloudflare.url) || overrideCloudflareUrl;
    const tsCandidate = (providers.funnel.active && providers.funnel.url) || overrideFunnelUrl;
    if (matchUrl(cfCandidate)) return 'cloudflare';
    if (matchUrl(tsCandidate)) return 'funnel';
    if (matchUrl(overridePublicUrl)) {
      return /\.ts\.net(?:$|\/|:)/i.test(overridePublicUrl) ? 'funnel' : 'cloudflare';
    }
    if (req?.headers && (req.headers['cf-ray'] || req.headers['cf-connecting-ip'])) {
      return 'cloudflare';
    }
    if (req?.headers && (req.headers['tailscale-user-login'] || reqHosts.some(h => /\.ts\.net(?::\d+)?$/i.test(h)))) {
      return 'funnel';
    }
    return null;
  }

  function getTunnelError(provider = null) {
    if (provider && providers[provider]) return providers[provider].error || '';
    return providers.cloudflare.error || providers.funnel.error || '';
  }

  function getTunnelErrorSeverity(provider = null) {
    if (provider && providers[provider]) return providers[provider].severity || '';
    if (providers.cloudflare.error) return providers.cloudflare.severity || 'error';
    if (providers.funnel.error) return providers.funnel.severity || 'error';
    return '';
  }

  return {
    getPublicUrl,
    getActivePublicUrls,
    getActiveProviders,
    getProviderState,
    matchRequestProvider,
    getTunnelMode,
    getCloudflareProtocol: () => cloudflareProtocol,
    setCloudflareProtocol,
    getTunnelError,
    getTunnelErrorSeverity,
    setTunnelStatus,
    setProviderStatus,
    friendlyCloudflareMessage,
    isCloudflareQuicUdpError,
    isBenignCloudflareStreamCancel,
    writePidFile,
    clearPidFile,
    startProvider,
    stopProvider,
    syncProviders,
    reconnectProvider,
    startTunnel,
    stopTunnel,
    setTunnel,
    findSystemCloudflared,
    findSystemTailscale,
    isTailscaleAvailable
  };
}

module.exports = {
  isCloudflareQuicUdpError,
  isBenignCloudflareStreamCancel,
  extractCloudflareRetryAfter,
  friendlyCloudflareMessage,
  extractCloudflaredSha256,
  createTunnelManager
};
