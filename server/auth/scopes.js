'use strict';

const SUPPORTED_SCOPES = ['mcp', 'mcp:read', 'mcp:write', 'mcp:shell'];
const SUPPORTED_SCOPE_SET = new Set(SUPPORTED_SCOPES);

/**
 * Parse and validate an OAuth `scope` string against `SUPPORTED_SCOPES`.
 * Omitted or whitespace-only scope defaults to `'mcp'`.
 */
function parseScopes(rawScope) {
  const trimmed = rawScope === undefined || rawScope === null ? '' : String(rawScope).trim();
  if (!trimmed) {
    return { ok: true, scope: 'mcp', scopes: new Set(['mcp']), invalid: [] };
  }
  const parts = trimmed.split(/\s+/).filter(Boolean);
  const invalid = [];
  const valid = new Set();
  for (const p of parts) {
    if (SUPPORTED_SCOPE_SET.has(p)) valid.add(p);
    else invalid.push(p);
  }
  if (invalid.length) {
    return { ok: false, scope: '', scopes: new Set(), invalid };
  }
  const ordered = SUPPORTED_SCOPES.filter(s => valid.has(s));
  return {
    ok: true,
    scope: ordered.join(' '),
    scopes: new Set(ordered),
    invalid: []
  };
}

/**
 * Expand a set of OAuth scope strings into capability flags:
 * - `mcp`: read + write + shell
 * - `mcp:read`: read only
 * - `mcp:write`: read + write (no shell)
 * - `mcp:shell`: shell only
 */
function expandCapabilities(scopeSet) {
  const caps = new Set();
  if (!scopeSet) return caps;
  if (scopeSet.has('mcp')) {
    caps.add('read');
    caps.add('write');
    caps.add('shell');
  }
  if (scopeSet.has('mcp:read')) {
    caps.add('read');
  }
  if (scopeSet.has('mcp:write')) {
    caps.add('read');
    caps.add('write');
  }
  if (scopeSet.has('mcp:shell')) {
    caps.add('shell');
  }
  return caps;
}

function scopeAllowsRead(scopeSet) {
  return expandCapabilities(scopeSet).has('read');
}

function scopeAllowsWrite(scopeSet) {
  return expandCapabilities(scopeSet).has('write');
}

function scopeAllowsShell(scopeSet) {
  return expandCapabilities(scopeSet).has('shell');
}

function isScopeSubset(requestedSet, grantedSet) {
  const reqCaps = expandCapabilities(requestedSet);
  const grantedCaps = expandCapabilities(grantedSet);
  for (const c of reqCaps) {
    if (!grantedCaps.has(c)) return false;
  }
  return true;
}

module.exports = {
  SUPPORTED_SCOPES,
  SUPPORTED_SCOPE_SET,
  parseScopes,
  expandCapabilities,
  scopeAllowsRead,
  scopeAllowsWrite,
  scopeAllowsShell,
  isScopeSubset
};
