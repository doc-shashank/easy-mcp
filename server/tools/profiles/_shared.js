'use strict';

const { resolveToolPathArg } = require('../shared/fs-helpers');
const { buildExecSchemaProps } = require('../shared/runner');

const EXEC_NO_DETACH_PROPS = buildExecSchemaProps({ minTimeoutMs: 1000, includeDetach: false });
const EXEC_TIMEOUT_PROPS = buildExecSchemaProps({ minTimeoutMs: 1000, includeDetach: true });

function resolveOptionalProfilePath(pathGuard, rawPath, defaultPath, fieldName, { forMutation = false, cwd = null } = {}) {
  const picked = (rawPath !== undefined && rawPath !== null && String(rawPath).trim())
    ? String(rawPath).trim()
    : String(defaultPath || '').trim();
  if (!picked) return null;
  const resolved = resolveToolPathArg(pathGuard, picked, fieldName, { forMutation, cwd });
  return resolved.displayRel === '.' ? null : resolved;
}

function resolveToolPathList(pathGuard, paths, fieldName, { forMutation = false, baseDir = null, cwd = null } = {}) {
  const cliPaths = [];
  const displayPaths = [];
  if (Array.isArray(paths) && paths.length) {
    for (const p of paths) {
      const r = resolveToolPathArg(pathGuard, p, fieldName, { forMutation, baseDir, cwd });
      cliPaths.push(r.cliArg);
      displayPaths.push(r.displayRel);
    }
  }
  return { cliPaths, displayPaths };
}

function validateSingleLineString(val, fieldName, {
  allowEmpty = false,
  maxLen = 0,
  disallowLeadingDash = false,
  errorMessage = null
} = {}) {
  if (val === undefined) return '';
  if (allowEmpty && (val === null || val === '')) return '';
  const invalid = typeof val !== 'string'
    || !val.trim()
    || /[\r\n\0]/.test(val)
    || (maxLen > 0 && val.length > maxLen)
    || (disallowLeadingDash && val.trim().startsWith('-'));
  if (invalid) {
    if (errorMessage) throw new Error(errorMessage);
    const parts = [`${fieldName} must be a single-line non-empty string`];
    if (disallowLeadingDash) parts.push('not starting with "-"');
    if (maxLen > 0) parts.push(`<= ${maxLen} chars`);
    throw new Error(parts.join(' '));
  }
  return val.trim();
}

module.exports = {
  EXEC_TIMEOUT_PROPS,
  EXEC_NO_DETACH_PROPS,
  resolveOptionalProfilePath,
  resolveToolPathList,
  validateSingleLineString
};
