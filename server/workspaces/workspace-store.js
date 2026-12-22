'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const security = require('../security');
const { HttpError, realpathOrAncestor } = security;
const { writePrivateJsonAtomic } = require('../storage/atomic-file');

const WORKSPACES_SCHEMA_VERSION = 1;
const DEFAULT_WORKSPACE_ID = 'default';
const DEFAULT_WORKSPACE_ROUTE_ID = 'ws_default';
const DEFAULT_WORKSPACE_NAME = 'Default Workspace';
const VALID_WORKSPACE_ID_RE = /^(?:default|ws_default|ws_[a-f0-9]{6,12})$/;
const MAX_WORKSPACES = 20;
const MAX_EXTRA_ROOTS = 12;

const VALID_TOKEN_RE = /^[A-Za-z0-9._~-]{12,256}$/;
const VALID_TUNNEL_MODES = new Set(['cloudflare', 'funnel', 'none']);
const FALLBACK_ROOT_ALIAS_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const RESERVED_ROOT_ALIASES = new Set(['primary', 'default']);

function normalizeTunnelMode(raw, fallback = 'none') {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return VALID_TUNNEL_MODES.has(s) ? s : fallback;
}

function sanitizePersistedName(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const s = raw.replace(/[\r\n\0]+/g, ' ').trim().slice(0, 40);
  return s || fallback;
}

function folderBaseName(dir, fallback = 'Default') {
  const clean = String(dir || '').replace(/[\\/]+$/, '');
  const base = path.basename(clean);
  return sanitizePersistedName(base, fallback);
}

function rawFolderDisplayName(dir, fallback = '') {
  const clean = String(dir || '').replace(/[\\/]+$/, '');
  const base = path.basename(clean);
  return base || clean || fallback;
}

function dirExistsSync(p) {
  try {
    if (!p || typeof p !== 'string') return false;
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function canonicalDirKey(dir) {
  const abs = path.resolve(String(dir || ''));
  const canon = dirExistsSync(abs) ? realpathOrAncestor(abs) : abs;
  return process.platform === 'win32' ? canon.toLowerCase() : canon;
}

function validateWorkspaceName(raw) {
  const s = String(raw ?? '').trim();
  if (!s) throw new HttpError(400, 'Workspace name is required');
  if (/[\r\n\0]/.test(s)) throw new HttpError(400, 'Workspace name must be a single line');
  if (s.length > 40) throw new HttpError(400, 'Workspace name must be at most 40 characters');
  return s;
}

function normalizeAndValidateAlias(rawAlias) {
  let clean;
  if (typeof security.validateRootAlias === 'function') {
    try {
      clean = String(security.validateRootAlias(rawAlias)).trim();
    } catch (err) {
      throw new HttpError(400, err?.message || 'Invalid root alias');
    }
  } else {
    clean = String(rawAlias ?? '').trim();
    if (!FALLBACK_ROOT_ALIAS_RE.test(clean)) {
      throw new HttpError(400, 'Root alias must match /^[a-z0-9][a-z0-9_-]{0,31}$/i');
    }
  }
  if (RESERVED_ROOT_ALIASES.has(clean.toLowerCase())) {
    throw new HttpError(400, `Root alias "${clean}" is reserved`);
  }
  return clean;
}

function generateInstantToken() {
  return crypto.randomBytes(24).toString('hex');
}

function generateWorkspaceId(existing) {
  for (let i = 0; i < 64; i++) {
    const id = 'ws_' + crypto.randomBytes(3).toString('hex');
    if (!existing.has(id)) return id;
  }
  return 'ws_' + crypto.randomBytes(6).toString('hex');
}

function sanitizeDisabledTools(raw) {
  const out = new Set();
  if (!raw) return out;
  const iter = raw instanceof Set ? raw : (Array.isArray(raw) ? raw : []);
  for (const item of iter) {
    if (typeof item === 'string' && item.trim().length > 0) {
      out.add(item.trim());
    }
  }
  return out;
}

function sanitizePersistedExtraRoots(rawRoots, primaryRoot) {
  const out = [];
  if (!Array.isArray(rawRoots)) return out;
  const seenAliases = new Set();
  const seenPaths = new Set();
  if (primaryRoot) {
    seenPaths.add(canonicalDirKey(primaryRoot));
  }
  for (const item of rawRoots) {
    if (out.length >= MAX_EXTRA_ROOTS) break;
    if (!item || typeof item !== 'object') continue;
    let alias;
    try {
      alias = normalizeAndValidateAlias(item.alias);
    } catch {
      continue;
    }
    const aliasKey = alias.toLowerCase();
    if (seenAliases.has(aliasKey)) continue;
    const rawPath = typeof item.path === 'string' ? item.path.trim() : '';
    if (!rawPath || /[\r\n\0]/.test(rawPath)) continue;
    const absPath = path.resolve(rawPath);
    const pathKey = canonicalDirKey(absPath);
    if (seenPaths.has(pathKey)) continue;
    seenAliases.add(aliasKey);
    seenPaths.add(pathKey);
    out.push({
      alias,
      path: absPath,
      readOnly: !!item.readOnly,
      missing: !dirExistsSync(absPath)
    });
  }
  return out;
}

function validateExtraRootInput(ws, rawRoots) {
  if (!Array.isArray(rawRoots)) {
    throw new HttpError(400, 'extraRoots must be an array');
  }
  if (rawRoots.length > MAX_EXTRA_ROOTS) {
    throw new HttpError(400, `Maximum of ${MAX_EXTRA_ROOTS} extra roots per workspace reached`);
  }
  const out = [];
  const seenAliases = new Set();
  const seenPaths = new Set(ws.projectRoot ? [canonicalDirKey(ws.projectRoot)] : []);
  for (const item of rawRoots) {
    if (!item || typeof item !== 'object') {
      throw new HttpError(400, 'Each extra root must be an object with alias and path');
    }
    const alias = normalizeAndValidateAlias(item.alias);
    const aliasKey = alias.toLowerCase();
    if (seenAliases.has(aliasKey)) {
      throw new HttpError(400, `Duplicate root alias "${alias}"`);
    }
    const rawPath = typeof item.path === 'string' ? item.path.trim() : '';
    if (!rawPath || /[\r\n\0]/.test(rawPath)) {
      throw new HttpError(400, `Extra root "${alias}": valid directory path is required`);
    }
    const absPath = path.resolve(rawPath);
    if (!dirExistsSync(absPath)) {
      throw new HttpError(400, `Extra root "${alias}": not a folder: ${rawPath}`);
    }
    const pathKey = canonicalDirKey(absPath);
    if (seenPaths.has(pathKey)) {
      throw new HttpError(400, `Extra root "${alias}" duplicates an existing root path`);
    }
    seenAliases.add(aliasKey);
    seenPaths.add(pathKey);
    out.push({
      alias,
      path: absPath,
      readOnly: !!item.readOnly,
      missing: false
    });
  }
  return out;
}

function serializeWorkspaceForDisk(ws) {
  return {
    id: ws.id,
    name: ws.name,
    primaryRoot: ws.projectRoot,
    ...(ws.primaryReadOnly ? { primaryReadOnly: true } : {}),
    extraRoots: ws.extraRoots.map(r => ({
      alias: r.alias,
      path: r.path,
      readOnly: !!r.readOnly
    })),
    profileId: ws.profileId || 'default',
    readOnly: !!ws.readOnly,
    protectSecrets: !!ws.protectSecrets,
    disabledTools: [...ws.disabledTools].sort(),
    tunnelMode: normalizeTunnelMode(ws.tunnelMode, ws.isDefault ? 'cloudflare' : 'none'),
    includeTokenInLink: !!ws.includeTokenInLink,
    instantToken: ws.instantToken || null,
    createdAt: ws.createdAt
  };
}

function deriveUniqueAlias(ws, folderPath) {
  const baseRaw = rawFolderDisplayName(folderPath, 'folder');
  let base = String(baseRaw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-_]+$/g, '')
    .slice(0, 32);
  if (!base || RESERVED_ROOT_ALIASES.has(base)) {
    base = 'folder';
  }
  const used = new Set((ws && Array.isArray(ws.extraRoots) ? ws.extraRoots : []).map(r => String(r.alias || '').toLowerCase()));
  if (!used.has(base) && !RESERVED_ROOT_ALIASES.has(base)) {
    return base;
  }
  for (let n = 2; n < 1000; n++) {
    const suffix = '-' + n;
    const candidate = base.slice(0, Math.max(1, 32 - suffix.length)).replace(/[-_]+$/, '') + suffix;
    if (!used.has(candidate) && !RESERVED_ROOT_ALIASES.has(candidate)) {
      return candidate;
    }
  }
  return 'folder-' + crypto.randomBytes(3).toString('hex');
}

function persistWorkspacesFile(workspacesFile, workspacesMap) {
  const payload = {
    version: WORKSPACES_SCHEMA_VERSION,
    workspaces: [...workspacesMap.values()].map(serializeWorkspaceForDisk)
  };
  try {
    writePrivateJsonAtomic(workspacesFile, payload);
  } catch (err) {
    throw new HttpError(500, `Failed to save workspaces: ${err?.message || 'write error'}`);
  }
}

module.exports = {
  WORKSPACES_SCHEMA_VERSION,
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_ROUTE_ID,
  DEFAULT_WORKSPACE_NAME,
  VALID_WORKSPACE_ID_RE,
  MAX_WORKSPACES,
  MAX_EXTRA_ROOTS,
  VALID_TOKEN_RE,
  normalizeTunnelMode,
  sanitizePersistedName,
  folderBaseName,
  rawFolderDisplayName,
  dirExistsSync,
  canonicalDirKey,
  validateWorkspaceName,
  normalizeAndValidateAlias,
  generateInstantToken,
  generateWorkspaceId,
  sanitizeDisabledTools,
  sanitizePersistedExtraRoots,
  validateExtraRootInput,
  serializeWorkspaceForDisk,
  deriveUniqueAlias,
  persistWorkspacesFile
};
