'use strict';

const net = require('net');

// ---------------------------------------------------------------------------
// SSRF protection helpers
// ---------------------------------------------------------------------------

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
  if (allZeroPrefix && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
  if (allZeroPrefix && (g[5] === 0xffff || g[5] === 0)) {
    const ipv4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
    return isPrivateIpv4(ipv4);
  }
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

// ---------------------------------------------------------------------------
// Sliding-window rate limiter
// ---------------------------------------------------------------------------

function getClientRateKey(req) {
  const h = (req && req.headers) || {};
  const cfIp = String(h['cf-connecting-ip'] || '').trim();
  if (cfIp) return 'cf:' + cfIp.slice(0, 128);
  const tsUser = String(h['tailscale-user-login'] || '').trim();
  if (tsUser) return 'ts:' + tsUser.slice(0, 128);
  const xff = String(h['x-forwarded-for'] || '').trim();
  if (xff) {
    const first = xff.split(',')[0].trim();
    if (first) return 'xff:' + first.slice(0, 128);
  }
  const sock = String(req?.socket?.remoteAddress || 'unknown').trim();
  return 'ip:' + sock.slice(0, 128);
}

/**
 * Sliding-window rate limiter tracking both per-key and global buckets so
 * rotating spoofed X-Forwarded-For headers cannot bypass global protection.
 */
function createRateLimiter({ windowMs = 60000, maxPerKey = 20, maxGlobal = 60, maxKeys = 1000, now: nowFn = Date.now } = {}) {
  const buckets = new Map(); // key -> number[]
  const globalHits = [];

  function pruneHits(arr, cutoff) {
    while (arr.length && arr[0] <= cutoff) arr.shift();
  }

  function retryAfterFor(arr, now, limit) {
    if (!arr || arr.length < limit || limit <= 0) return 0;
    const oldestRelevant = arr[arr.length - limit];
    const waitMs = (oldestRelevant + windowMs) - now;
    return Math.max(1, Math.ceil(waitMs / 1000));
  }

  function prune(now = nowFn()) {
    const cutoff = now - windowMs;
    pruneHits(globalHits, cutoff);
    for (const [k, arr] of buckets.entries()) {
      pruneHits(arr, cutoff);
      if (!arr.length) buckets.delete(k);
    }
  }

  function check(key, now = nowFn()) {
    const k = String(key || 'unknown');
    const cutoff = now - windowMs;
    pruneHits(globalHits, cutoff);
    const arr = buckets.get(k);
    if (arr) {
      pruneHits(arr, cutoff);
      if (!arr.length) buckets.delete(k);
    }
    const keyRetry = retryAfterFor(buckets.get(k), now, maxPerKey);
    const globalRetry = retryAfterFor(globalHits, now, maxGlobal);
    const retryAfterSec = Math.max(keyRetry, globalRetry);
    return { allowed: retryAfterSec === 0, retryAfterSec };
  }

  function appendHit(key, now) {
    const k = String(key || 'unknown');
    let arr = buckets.get(k);
    if (!arr) {
      if (buckets.size >= maxKeys) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) buckets.delete(oldestKey);
      }
      arr = [];
    } else {
      buckets.delete(k); // refresh insertion order
    }
    arr.push(now);
    buckets.set(k, arr);
    globalHits.push(now);
  }

  function record(key, now = nowFn()) {
    const cutoff = now - windowMs;
    pruneHits(globalHits, cutoff);
    const existing = buckets.get(String(key || 'unknown'));
    if (existing) pruneHits(existing, cutoff);
    appendHit(key, now);
    return check(key, now);
  }

  function consume(key, now = nowFn()) {
    const pre = check(key, now);
    if (!pre.allowed) return pre;
    appendHit(key, now);
    return { allowed: true, retryAfterSec: 0 };
  }

  return { check, record, consume, prune, _size: () => buckets.size };
}

// ---------------------------------------------------------------------------
// Host / loopback / tunnel header guards
// ---------------------------------------------------------------------------

function isLoopbackHost(host, port) {
  const h = String(host || '').toLowerCase();
  const p = Number(port);
  return h === `127.0.0.1:${p}` || h === `localhost:${p}` || h === `[::1]:${p}`
    || h === '127.0.0.1' || h === 'localhost' || h === '[::1]';
}

function hasTunnelHeaders(req) {
  const h = (req && req.headers) || {};
  return !!(h['cf-connecting-ip'] || h['cf-ray'] || h['x-forwarded-for'] || h['x-forwarded-host'] || h['forwarded'] || h['tailscale-user-login']);
}

function isLocalAdminRequest(req, port) {
  return isLoopbackHost(req?.headers?.host, port) && !hasTunnelHeaders(req);
}

function normalizeHostPort(hostStr, defaultPort = '') {
  const h = String(hostStr || '').trim().toLowerCase();
  if (!h) return '';
  if (defaultPort && h.endsWith(':' + defaultPort)) {
    return h.slice(0, -(defaultPort.length + 1));
  }
  return h;
}

function hostAllowed(req, port, publicUrls) {
  if (isLoopbackHost(req?.headers?.host, port)) return true;
  const list = Array.isArray(publicUrls) ? publicUrls : (publicUrls ? [publicUrls] : []);
  const reqHost = String(req?.headers?.host || '').trim().toLowerCase();
  if (!reqHost) return false;
  for (const candidate of list) {
    if (!candidate) continue;
    try {
      const u = new URL(candidate);
      const candHost = u.host.toLowerCase();
      if (reqHost === candHost) return true;
      const defPort = u.protocol === 'https:' ? '443' : (u.protocol === 'http:' ? '80' : '');
      if (defPort && normalizeHostPort(reqHost, defPort) === normalizeHostPort(candHost, defPort)) {
        return true;
      }
    } catch {}
  }
  return false;
}

module.exports = {
  isPrivateIpv4,
  expandIpv6,
  isPrivateIpv6,
  isPrivateHost,
  getClientRateKey,
  createRateLimiter,
  isLoopbackHost,
  hasTunnelHeaders,
  isLocalAdminRequest,
  hostAllowed
};
