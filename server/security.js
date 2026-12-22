'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');

function codedError(code, message, extra = null) {
  const err = new Error(message);
  err.code = code;
  if (extra && typeof extra === 'object') Object.assign(err, extra);
  return err;
}

class HttpError extends Error {
  constructor(statusCode, message, code = '') {
    super(message);
    this.statusCode = statusCode;
    if (code) this.code = code;
  }
}

class ScopeError extends HttpError {
  constructor(requiredScope, message) {
    super(403, message, 'INSUFFICIENT_SCOPE');
    this.name = 'ScopeError';
    this.requiredScope = requiredScope || 'mcp';
  }
}

function sha256hex(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && ba.length > 0 && crypto.timingSafeEqual(ba, bb);
}

// ---------------------------------------------------------------------------
// Secret Guard constants & pure path matching
// ---------------------------------------------------------------------------

const SAFE_SECRET_ALLOWLIST = new Set([
  '.env.example', '.env.sample', '.env.template', '.env.dist', '.env.defaults', '.env.schema'
]);
const SENSITIVE_EXTS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.kdbx']);
const SENSITIVE_BASENAMES = new Set([
  'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa',
  '.npmrc', '.pypirc', '.netrc', '.htpasswd', '.pgpass',
  'master.key', 'credentials.yml.enc'
]);

function normalizeSecretSegments(relPosix) {
  return String(relPosix || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .map(s => s.split(':')[0].toLowerCase().replace(/[. ]+$/, ''));
}

/**
 * Pure Secret Guard path classifier on a slash-delimited relative (or arbitrary) path.
 * Normalizes Windows NTFS alternate data streams (`:stream`) and trailing dots/spaces.
 */
function isSensitiveRelPath(relPosix) {
  const segs = normalizeSecretSegments(relPosix);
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
  const ext = path.posix.extname(base);
  if (ext && SENSITIVE_EXTS.has(ext)) return true;
  return false;
}

function hasGitInternalSegment(relPosix) {
  const segs = String(relPosix || '').replace(/\\/g, '/').split('/').filter(Boolean);
  for (const seg of segs) {
    if (process.platform === 'win32' && seg.includes(':')) return true;
    const norm = seg.split(':')[0].toLowerCase().replace(/[. ]+$/, '');
    if (norm === '.git' || norm === '.gitmodules' || norm === '.gitattributes') return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Path jail & Secret Guard factory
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

/**
 * Resolves symlinks along every path component — including dangling symlinks
 * whose targets do not exist yet — so a symlink inside the project cannot
 * smuggle writes outside the folder jail.
 */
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
    throw codedError('INVALID_PATH', 'Invalid path: alternate data streams are not allowed');
  }
  const rawSegs = raw.replace(/^[a-zA-Z]:/, '').split(/[\\/]+/).filter(Boolean);
  for (const seg of rawSegs) {
    if (seg !== '.' && seg !== '..' && /[. ]+$/.test(seg)) {
      throw codedError('INVALID_PATH', 'Invalid path: trailing dots or spaces are not allowed on Windows');
    }
  }
}

const VALID_ROOT_ALIAS_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const RESERVED_ROOT_ALIASES = new Set(['default', 'primary']);
const NO_ACTIVE_FOLDER_ERROR =
  'No active folder is set for this workspace. Please instruct the user to add an active folder in the Easy MCP dashboard first before calling tools.';

function validateRootAlias(raw) {
  const clean = String(raw ?? '').trim();
  if (!clean) throw codedError('INVALID_ALIAS', 'Root alias cannot be empty');
  if (!VALID_ROOT_ALIAS_RE.test(clean)) {
    throw codedError('INVALID_ALIAS', 'Root alias must be 1–32 characters (letters, digits, _, -), starting with a letter or digit');
  }
  const lower = clean.toLowerCase();
  if (RESERVED_ROOT_ALIASES.has(lower)) {
    throw codedError('INVALID_ALIAS', `Root alias "${clean}" is reserved`);
  }
  return lower;
}

function createPathGuard({ getProjectRoot, getExtraRoots = () => [], isPrimaryReadOnly = () => false, isSkipJail, isDisableShell, isProtectSecrets }) {
  function pathsEqual(a, b) {
    const na = path.resolve(a);
    const nb = path.resolve(b);
    return process.platform === 'win32'
      ? na.toLowerCase() === nb.toLowerCase()
      : na === nb;
  }

  function getMountedRoots() {
    const rawProjectRoot = getProjectRoot();
    const projectRootStr = typeof rawProjectRoot === 'string' ? rawProjectRoot.trim() : '';
    let primary;
    if (!projectRootStr) {
      primary = {
        isPrimary: true,
        alias: '',
        path: '',
        canonicalPath: '',
        readOnly: false,
        missing: true,
        unset: true
      };
    } else {
      const resolvedPrimary = path.resolve(projectRootStr);
      let primaryMissing = false;
      let primaryCanonical = resolvedPrimary;
      try {
        const st = fs.statSync(resolvedPrimary);
        if (st.isDirectory()) {
          primaryCanonical = fs.realpathSync(resolvedPrimary);
        } else {
          primaryMissing = true;
        }
      } catch {
        primaryMissing = true;
      }
      primary = {
        isPrimary: true,
        alias: '',
        path: resolvedPrimary,
        canonicalPath: primaryCanonical,
        readOnly: !!(typeof isPrimaryReadOnly === 'function' && isPrimaryReadOnly()),
        missing: primaryMissing,
        unset: false
      };
    }
    const roots = [primary];
    const extras = (typeof getExtraRoots === 'function' ? getExtraRoots() : []) || [];
    if (Array.isArray(extras)) {
      for (const entry of extras) {
        if (!entry || typeof entry !== 'object') continue;
        const alias = String(entry.alias ?? '').trim().toLowerCase();
        const rawPath = String(entry.path ?? '').trim();
        if (!alias || !rawPath) continue;
        const resolvedPath = path.resolve(rawPath);
        let missing = false;
        let canonicalPath = resolvedPath;
        try {
          const st = fs.statSync(resolvedPath);
          if (st.isDirectory()) {
            canonicalPath = fs.realpathSync(resolvedPath);
          } else {
            missing = true;
          }
        } catch {
          missing = true;
        }
        roots.push({
          isPrimary: false,
          alias,
          path: resolvedPath,
          canonicalPath,
          readOnly: !!entry.readOnly,
          missing
        });
      }
    }
    return roots;
  }

  function rootOf(abs) {
    if (!abs) return null;
    const resolved = path.resolve(String(abs));
    const canonical = resolveCanonicalPath(resolved);
    const roots = getMountedRoots();
    let best = null;
    for (const entry of roots) {
      if (entry.missing || entry.unset || !entry.canonicalPath) continue;
      if (!isOutsideRoot(entry.canonicalPath, canonical)) {
        if (!best || entry.canonicalPath.length > best.canonicalPath.length) {
          best = entry;
        }
      }
    }
    return best;
  }

  function isWorkspaceRoot(abs) {
    if (!abs) return false;
    const canonical = resolveCanonicalPath(path.resolve(String(abs)));
    const roots = getMountedRoots();
    return roots.some(entry => !entry.missing && !entry.unset && entry.canonicalPath && pathsEqual(entry.canonicalPath, canonical));
  }

  function assertWritable(abs) {
    const entry = rootOf(abs);
    if (entry && entry.readOnly) {
      if (entry.isPrimary) {
        throw codedError('READ_ONLY', 'Access denied: primary workspace folder is read-only.');
      }
      throw codedError('READ_ONLY', `Access denied: mounted root "@${entry.alias}" is read-only.`, { alias: entry.alias });
    }
  }

  function owningRootCanonical(abs) {
    const entry = rootOf(abs);
    if (entry) return entry.canonicalPath;
    const primary = getMountedRoots()[0];
    if (!primary || primary.unset) return '';
    return primary.missing ? primary.path : primary.canonicalPath;
  }

  function relOf(abs) {
    if (!abs) return '.';
    const projectRoot = getProjectRoot();
    const entry = rootOf(abs);
    if (entry && !entry.isPrimary) {
      const canonical = resolveCanonicalPath(path.resolve(String(abs)));
      let r = path.relative(entry.canonicalPath, canonical);
      if (r === '..' || r.startsWith('..' + path.sep) || path.isAbsolute(r)) {
        r = path.relative(entry.path, abs);
      }
      const posix = r.split(path.sep).join('/');
      return (posix === '' || posix === '.') ? '@' + entry.alias : '@' + entry.alias + '/' + posix;
    }
    const primary = getMountedRoots()[0];
    if (!primary || primary.unset || !projectRoot) {
      return String(abs).split(path.sep).join('/');
    }
    const root = primary.missing ? primary.path : primary.canonicalPath;
    const r = path.relative(root, abs);
    if (r === '..' || r.startsWith('..' + path.sep) || path.isAbsolute(r)) {
      const r2 = path.relative(projectRoot, abs);
      if (r2 === '..' || r2.startsWith('..' + path.sep) || path.isAbsolute(r2)) return abs.split(path.sep).join('/');
      return r2 === '' ? '.' : r2.split(path.sep).join('/');
    }
    return r === '' ? '.' : r.split(path.sep).join('/');
  }

  function resolveInProject(p, opts = {}) {
    const raw = String(p || '.');
    if (raw.includes('\0')) throw codedError('INVALID_PATH', 'Invalid path');
    const roots = getMountedRoots();
    const primary = roots[0];
    if (!primary || primary.unset) {
      throw codedError('NO_ACTIVE_FOLDER', NO_ACTIVE_FOLDER_ERROR);
    }
    const extraRoots = roots.slice(1);
    const skipJail = isSkipJail();

    const aliasMatch = raw.match(/^@([^\\/]+)(?:[\\/](.*))?$/);
    if (aliasMatch) {
      const aliasKey = aliasMatch[1].toLowerCase();
      const matched = extraRoots.find(r => r.alias === aliasKey);
      if (matched) {
        if (matched.missing) {
          throw codedError('ROOT_UNAVAILABLE', `Mounted root "@${matched.alias}" is unavailable (folder does not exist on disk).`, { alias: matched.alias });
        }
        const sub = aliasMatch[2] || '.';
        if (path.isAbsolute(sub) || (process.platform === 'win32' && /^[a-zA-Z]:/.test(sub))) {
          throw codedError('INVALID_PATH', `Invalid path inside mounted root "@${matched.alias}": ${p}`, { alias: matched.alias });
        }
        if (skipJail) {
          const res = path.resolve(matched.canonicalPath, sub);
          if (opts && opts.write && matched.readOnly) {
            throw codedError('READ_ONLY', `Access denied: mounted root "@${matched.alias}" is read-only.`, { alias: matched.alias });
          }
          if (opts && opts.write) assertWritable(res);
          return res;
        }
        const candidate = path.resolve(matched.canonicalPath, sub);
        assertSafeWin32Path(candidate, sub);
        const canonical = resolveCanonicalPath(candidate);
        if (isOutsideRoot(matched.canonicalPath, canonical)) {
          throw codedError('PATH_ESCAPE', `Path escapes mounted root "@${matched.alias}": ${p}`, { alias: matched.alias });
        }
        if (opts && opts.write && matched.readOnly) {
          throw codedError('READ_ONLY', `Access denied: mounted root "@${matched.alias}" is read-only.`, { alias: matched.alias });
        }
        if (opts && opts.write) assertWritable(canonical);
        return canonical;
      }
    }

    if (skipJail) {
      if (primary.missing && !path.isAbsolute(raw)) {
        throw codedError('ROOT_UNAVAILABLE', 'Workspace primary folder is unavailable (folder does not exist on disk).');
      }
      const res = path.resolve(primary.path, raw);
      if (opts && opts.write) assertWritable(res);
      return res;
    }
    if (primary.missing) {
      if (path.isAbsolute(raw)) {
        const candidate = path.resolve(raw);
        assertSafeWin32Path(candidate, raw);
        const canonical = resolveCanonicalPath(candidate);
        const extraMatch = extraRoots.find(r => !r.missing && !isOutsideRoot(r.canonicalPath, canonical));
        if (extraMatch) {
          if (opts && opts.write) assertWritable(canonical);
          return canonical;
        }
      }
      throw codedError('ROOT_UNAVAILABLE', 'Workspace primary folder is unavailable (folder does not exist on disk).');
    }
    const root = primary.canonicalPath;
    // Resolve relative paths against canonical root (fixes symlinked projectRoot
    // such as /tmp -> /private/tmp on macOS or junctions on Windows).
    const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
    assertSafeWin32Path(candidate, raw);
    const canonical = resolveCanonicalPath(candidate);
    if (isOutsideRoot(root, canonical)) {
      if (path.isAbsolute(raw)) {
        const extraMatch = extraRoots.find(r => !r.missing && !isOutsideRoot(r.canonicalPath, canonical));
        if (extraMatch) {
          if (opts && opts.write) assertWritable(canonical);
          return canonical;
        }
      }
      throw codedError('PATH_ESCAPE', `Path escapes project folder: ${p}`);
    }
    if (opts && opts.write) assertWritable(canonical);
    return canonical;
  }

  function resolveGitPath(p) {
    if (String(p).includes('\0')) throw codedError('INVALID_PATH', 'Invalid path');
    const abs = resolveInProject(p);
    const projectRoot = getProjectRoot();
    if (!projectRoot) throw codedError('NO_ACTIVE_FOLDER', NO_ACTIVE_FOLDER_ERROR);
    const root = realpathOrAncestor(projectRoot);
    const rel = path.relative(root, abs).split(path.sep).join('/');
    if (rel === '' || rel === '.') return '.';
    if (rel === '..' || rel.startsWith('../') || path.isAbsolute(rel) || rel.startsWith(':')) {
      throw codedError('PATH_ESCAPE', `Path escapes project folder: ${p}`);
    }
    return rel;
  }

  function isSensitivePath(abs) {
    const root = owningRootCanonical(abs);
    if (!root) {
      const relFallback = String(abs || '').split(path.sep).join('/');
      return isSensitiveRelPath(relFallback);
    }
    const relInput = path.relative(root, abs).split(path.sep).join('/');
    if (isSensitiveRelPath(relInput)) return true;
    const canonical = resolveCanonicalPath(abs);
    const relCanonical = path.relative(root, canonical).split(path.sep).join('/');
    return isSensitiveRelPath(relCanonical);
  }

  function secretGuardError(relLabel) {
    return codedError('SECRET_GUARD', `Access to sensitive file "${relLabel}" is blocked by Secret Guard. Ask the user to disable "Protect Secrets" in the Easy MCP dashboard if needed.`, { path: relLabel });
  }

  function assertNotSensitive(abs) {
    if (!isProtectSecrets()) return;
    if (isSensitivePath(abs)) {
      throw secretGuardError(relOf(abs));
    }
  }

  /**
   * Recursively checks a directory for sensitive files/subpaths before moving it,
   * preventing directory-rename smuggling (e.g. moving `.aws/` -> `aws_bak/`).
   */
  async function assertDirHasNoSensitiveFiles(dirAbs, { maxDepth = 12, maxEntries = 5000 } = {}) {
    if (!isProtectSecrets()) return;
    assertNotSensitive(dirAbs);
    const root = owningRootCanonical(dirAbs);
    let seen = 0;

    async function walk(cur, depth) {
      if (depth > maxDepth) {
        throw codedError('SECRET_GUARD', `Moving directory "${relOf(dirAbs)}" blocked by Secret Guard: directory exceeds depth limit (${maxDepth}) for secret inspection`);
      }
      let entries;
      try {
        entries = await fs.promises.readdir(cur, { withFileTypes: true });
      } catch (err) {
        if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return;
        throw codedError('SECRET_GUARD', `Moving directory "${relOf(dirAbs)}" blocked by Secret Guard: could not inspect directory (${err?.code || 'error'})`);
      }
      for (const e of entries) {
        if (++seen > maxEntries) {
          throw codedError('SECRET_GUARD', `Moving directory "${relOf(dirAbs)}" blocked by Secret Guard: directory exceeds entry limit (${maxEntries}) for secret inspection`);
        }
        const full = path.join(cur, e.name);
        const relPosix = path.relative(root, full).split(path.sep).join('/');
        if (isSensitiveRelPath(relPosix) || isSensitivePath(full)) {
          throw secretGuardError(relOf(full));
        }
        if (e.isDirectory()) {
          await walk(full, depth + 1);
        }
      }
    }

    await walk(dirAbs, 0);
  }

  function assertNotGitInternal(abs, { forceBlock = false } = {}) {
    if (!isDisableShell() && !forceBlock) return;
    const root = owningRootCanonical(abs);
    const relInput = path.relative(root, abs).split(path.sep).join('/');
    const canonical = resolveCanonicalPath(abs);
    const relCanonical = path.relative(root, canonical).split(path.sep).join('/');
    if (hasGitInternalSegment(relInput) || hasGitInternalSegment(relCanonical)) {
      throw codedError('GIT_INTERNALS', 'Writing git internals is blocked while the shell is disabled or token lacks mcp:shell scope');
    }
  }

  async function assertDirHasNoGitInternal(dirAbs, { forceBlock = false, maxDepth = 12, maxEntries = 5000 } = {}) {
    if (!isDisableShell() && !forceBlock) return;
    assertNotGitInternal(dirAbs, { forceBlock });
    let seen = 0;

    async function walk(cur, depth) {
      if (depth > maxDepth) {
        throw codedError('GIT_INTERNALS', `Moving directory "${relOf(dirAbs)}" blocked: directory exceeds depth limit (${maxDepth}) for .git inspection`);
      }
      let entries;
      try {
        entries = await fs.promises.readdir(cur, { withFileTypes: true });
      } catch (err) {
        if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return;
        throw codedError('GIT_INTERNALS', `Moving directory "${relOf(dirAbs)}" blocked: could not inspect directory for .git internals (${err?.code || 'error'})`);
      }
      for (const e of entries) {
        if (++seen > maxEntries) {
          throw codedError('GIT_INTERNALS', `Moving directory "${relOf(dirAbs)}" blocked: directory exceeds entry limit (${maxEntries}) for .git inspection`);
        }
        const full = path.join(cur, e.name);
        if (hasGitInternalSegment(e.name)) {
          throw codedError('GIT_INTERNALS', 'Moving a directory containing .git internals is blocked while the shell is disabled or token lacks mcp:shell scope');
        }
        assertNotGitInternal(full, { forceBlock });
        if (e.isDirectory()) {
          await walk(full, depth + 1);
        }
      }
    }

    await walk(dirAbs, 0);
  }

  function hasExtraRootAlias(alias) {
    const key = String(alias || '').trim().toLowerCase();
    if (!key) return false;
    return getMountedRoots().slice(1).some(r => r.alias === key);
  }

  return {
    realpathOrAncestor,
    resolveCanonicalPath,
    resolveInProject,
    resolveGitPath,
    relOf,
    rootOf,
    hasExtraRootAlias,
    isWorkspaceRoot,
    assertWritable,
    isSensitivePath,
    assertNotSensitive,
    assertDirHasNoSensitiveFiles,
    assertNotGitInternal,
    assertDirHasNoGitInternal
  };
}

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

function hostAllowed(req, port, publicUrls) {
  if (isLoopbackHost(req?.headers?.host, port)) return true;
  const list = Array.isArray(publicUrls) ? publicUrls : (publicUrls ? [publicUrls] : []);
  const reqHost = String(req?.headers?.host || '').toLowerCase();
  if (!reqHost) return false;
  for (const candidate of list) {
    if (!candidate) continue;
    try {
      if (reqHost === new URL(candidate).host.toLowerCase()) return true;
    } catch {}
  }
  return false;
}

// ---------------------------------------------------------------------------
// Child environment scrubbing & run_preset validation
// ---------------------------------------------------------------------------

const PRESET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const PRESET_SHELL_BINARY_BASENAMES = new Set([
  'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe',
  'bash', 'bash.exe', 'sh', 'sh.exe', 'zsh', 'fish',
  'wsl', 'wsl.exe', 'wscript', 'wscript.exe', 'cscript', 'cscript.exe', 'mshta', 'mshta.exe'
]);

function isShellBinaryCommand(bin) {
  const raw = String(bin || '').trim();
  if (!raw) return false;
  const base = path.basename(raw.replace(/\\/g, '/')).toLowerCase();
  return PRESET_SHELL_BINARY_BASENAMES.has(base);
}

/**
 * Returns a copy of process.env with all EASY_MCP_* internal variables removed
 * so child shells, jobs, git, and presets cannot read EASY_MCP_TOKEN or config.
 */
function buildSafeChildEnv(baseEnv = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (v === undefined) continue;
    if (/^EASY_MCP_/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Tokenizes a human-authored preset command line into an argv array without a shell.
 * Rejects unquoted shell operators and control characters because presets execute with shell: false.
 */
function parsePresetCommand(raw) {
  const src = String(raw ?? '').trim();
  if (!src) throw codedError('INVALID_PRESET', 'Command cannot be empty');
  if (/[\r\n\0]/.test(src)) throw codedError('INVALID_PRESET', 'Preset commands must be a single line');

  const tokens = [];
  let cur = '';
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else cur += ch;
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < src.length && (src[i + 1] === '"' || src[i + 1] === '\\')) {
        cur += src[++i];
      } else if (ch === '"') {
        inDouble = false;
      } else {
        cur += ch;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      hasToken = true;
      if (ch === "'") inSingle = true;
      else inDouble = true;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '>' || ch === '<' || ch === '`') {
      throw codedError('INVALID_PRESET', 'Shell operators (&&, ||, ;, |, >, <, `) are not allowed because presets run without a shell (shell: false).');
    }
    if (ch === '$' && src[i + 1] === '(') {
      throw codedError('INVALID_PRESET', 'Command substitution $() is not allowed because presets run without a shell (shell: false).');
    }
    cur += ch;
    hasToken = true;
  }

  if (inSingle || inDouble) {
    throw codedError('INVALID_PRESET', 'Unclosed quote in preset command');
  }
  if (hasToken) tokens.push(cur);
  if (!tokens.length) throw codedError('INVALID_PRESET', 'Command cannot be empty');
  if (tokens.some(t => !t.length)) {
    throw codedError('INVALID_PRESET', 'Preset arguments cannot be empty strings');
  }
  return tokens;
}

function normalizePresetSpec(rawSpec) {
  if (Array.isArray(rawSpec)) {
    return { argv: rawSpec, description: '', cwd: '', readOnly: false, allowShellBinary: false };
  }
  if (rawSpec && typeof rawSpec === 'object') {
    return {
      argv: Array.isArray(rawSpec.argv) ? rawSpec.argv : [],
      description: typeof rawSpec.description === 'string' ? rawSpec.description.trim() : '',
      cwd: typeof rawSpec.cwd === 'string' ? rawSpec.cwd.trim() : '',
      readOnly: !!rawSpec.readOnly,
      allowShellBinary: !!rawSpec.allowShellBinary
    };
  }
  return { argv: [], description: '', cwd: '', readOnly: false, allowShellBinary: false };
}

function validatePresetEntry(name, rawSpec, { strict = false } = {}) {
  const cleanName = String(name || '').trim();
  if (!PRESET_NAME_RE.test(cleanName)) {
    throw codedError('INVALID_PRESET', 'Preset name must be 1–64 chars (letters, digits, ., _, :, -)');
  }
  const isObj = rawSpec && typeof rawSpec === 'object' && !Array.isArray(rawSpec);
  const argv = isObj ? rawSpec.argv : rawSpec;
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > 64) {
    throw codedError('INVALID_PRESET', 'Preset command must contain 1 to 64 arguments');
  }
  const cleanArgv = argv.map(a => {
    if (typeof a !== 'string' || !a.length || a.length > 1024 || /[\r\n\0]/.test(a)) {
      throw codedError('INVALID_PRESET', 'Each preset argument must be a non-empty single-line string (<= 1024 chars)');
    }
    return a;
  });
  let description = '';
  let cwd = '';
  let readOnly = false;
  let allowShellBinary = false;
  if (isObj) {
    if (rawSpec.description !== undefined && rawSpec.description !== null) {
      if (typeof rawSpec.description !== 'string' || /[\r\n\0]/.test(rawSpec.description) || rawSpec.description.trim().length > 200) {
        throw codedError('INVALID_PRESET', 'Preset description must be a single-line string (<= 200 chars)');
      }
      description = rawSpec.description.trim();
    }
    if (rawSpec.cwd !== undefined && rawSpec.cwd !== null) {
      if (typeof rawSpec.cwd !== 'string' || /[\r\n\0]/.test(rawSpec.cwd) || rawSpec.cwd.trim().length > 300) {
        throw codedError('INVALID_PRESET', 'Preset working directory (cwd) must be a single-line path (<= 300 chars)');
      }
      cwd = rawSpec.cwd.trim();
    }
    readOnly = !!rawSpec.readOnly;
    allowShellBinary = !!rawSpec.allowShellBinary;
  }
  if (strict && isShellBinaryCommand(cleanArgv[0]) && !allowShellBinary) {
    const base = path.basename(cleanArgv[0].replace(/\\/g, '/'));
    throw codedError(
      'SHELL_BINARY_UNCONFIRMED',
      `Preset "${cleanName}" invokes shell interpreter "${base}", which can bypass shell: false restrictions. Confirm allowShellBinary to explicitly allow it.`
    );
  }
  const out = { name: cleanName, argv: cleanArgv };
  if (description) out.description = description;
  if (cwd) out.cwd = cwd;
  if (readOnly) out.readOnly = true;
  if (allowShellBinary) out.allowShellBinary = true;
  return out;
}

module.exports = {
  codedError,
  HttpError,
  ScopeError,
  sha256hex,
  sha256Buf,
  safeEqual,
  SAFE_SECRET_ALLOWLIST,
  SENSITIVE_EXTS,
  SENSITIVE_BASENAMES,
  isSensitiveRelPath,
  hasGitInternalSegment,
  realpathOrAncestor,
  resolveCanonicalPath,
  isOutsideRoot,
  assertSafeWin32Path,
  VALID_ROOT_ALIAS_RE,
  NO_ACTIVE_FOLDER_ERROR,
  validateRootAlias,
  createPathGuard,
  isPrivateIpv4,
  expandIpv6,
  isPrivateIpv6,
  isPrivateHost,
  getClientRateKey,
  createRateLimiter,
  isLoopbackHost,
  hasTunnelHeaders,
  isLocalAdminRequest,
  hostAllowed,
  PRESET_NAME_RE,
  PRESET_SHELL_BINARY_BASENAMES,
  isShellBinaryCommand,
  normalizePresetSpec,
  buildSafeChildEnv,
  parsePresetCommand,
  validatePresetEntry
};
