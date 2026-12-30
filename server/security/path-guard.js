'use strict';

const fs = require('fs');
const path = require('path');
const { codedError } = require('./errors');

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
  if (SAFE_SECRET_ALLOWLIST.has(base) || base.endsWith('.pub')) return false;
  if (segs.includes('.ssh')) return true;
  for (let i = 0; i < segs.length - 1; i++) {
    if (segs[i] === '.aws' && segs[i + 1] === 'credentials') return true;
  }
  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (base === '.env' || base.startsWith('.env.')) return true;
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

function realpathCanonical(p) {
  if (process.platform === 'win32' && typeof fs.realpathSync.native === 'function') {
    try { return fs.realpathSync.native(p); } catch {}
  }
  return fs.realpathSync(p);
}

function realpathOrAncestor(abs) {
  let cur = abs;
  for (;;) {
    try { return realpathCanonical(cur); } catch {}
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
  try { return realpathCanonical(absPath); } catch {}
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
          primaryCanonical = realpathCanonical(resolvedPrimary);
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
            canonicalPath = realpathCanonical(resolvedPath);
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
        if (path.isAbsolute(sub) || /^[a-zA-Z]:/.test(sub)) {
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

  function resolveForWrite(rawPath, { allowShellScope = true } = {}) {
    const abs = resolveInProject(rawPath, { write: true });
    const skipJail = isSkipJail();
    const canonical = skipJail ? resolveCanonicalPath(abs) : abs;
    const entry = rootOf(canonical);
    const rootCanon = entry ? entry.canonicalPath : owningRootCanonical(canonical);
    const checkPaths = (p) => {
      if (!rootCanon) return String(p || '').split(path.sep).join('/');
      return path.relative(rootCanon, p).split(path.sep).join('/');
    };
    const relInput = checkPaths(abs);
    const relCanonical = skipJail ? checkPaths(canonical) : relInput;
    if (isProtectSecrets()) {
      if (isSensitiveRelPath(relInput) || (skipJail && isSensitiveRelPath(relCanonical))) {
        throw secretGuardError(relOf(abs));
      }
    }
    if (isDisableShell() || !allowShellScope) {
      if (hasGitInternalSegment(relInput) || (skipJail && hasGitInternalSegment(relCanonical))) {
        throw codedError('GIT_INTERNALS', 'Writing git internals is blocked while the shell is disabled or token lacks mcp:shell scope');
      }
    }
    let rel;
    if (entry && !entry.isPrimary) {
      let r = path.relative(entry.canonicalPath, canonical);
      if (r === '..' || r.startsWith('..' + path.sep) || path.isAbsolute(r)) {
        r = path.relative(entry.path, abs);
      }
      const posix = r.split(path.sep).join('/');
      rel = (posix === '' || posix === '.') ? '@' + entry.alias : '@' + entry.alias + '/' + posix;
    } else {
      const projectRoot = getProjectRoot();
      const r = rootCanon ? path.relative(rootCanon, abs) : '';
      if (!rootCanon || r === '..' || r.startsWith('..' + path.sep) || path.isAbsolute(r)) {
        const r2 = projectRoot ? path.relative(projectRoot, abs) : abs;
        if (r2 === '..' || r2.startsWith('..' + path.sep) || path.isAbsolute(r2)) {
          rel = abs.split(path.sep).join('/');
        } else {
          rel = r2 === '' ? '.' : r2.split(path.sep).join('/');
        }
      } else {
        rel = r === '' ? '.' : r.split(path.sep).join('/');
      }
    }
    return { abs, rel, root: entry ? entry.path : (getProjectRoot() || '') };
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
    resolveForWrite,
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

module.exports = {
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
  createPathGuard
};
