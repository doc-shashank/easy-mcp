'use strict';

const {
  scopeAllowsRead,
  scopeAllowsWrite,
  scopeAllowsShell
} = require('../../auth/scopes');
const {
  buildCallSummaryTokens,
  summaryTokensToText
} = require('../../../shared/summary-tokens');

const TOOL_CATEGORIES = [
  'File Read', 'File Write', 'Git', 'Web', 'Shell',
  'C# / .NET', 'Rust / Cargo', 'Node.js / TS', 'Python',
  'CLI', 'Workflow'
];

function isDot(v) {
  const s = String(v || '').trim();
  return !s || s === '.' || s === './';
}

function fileNameOf(p) {
  const s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!s) return '(unknown)';
  const parts = s.split('/');
  return parts[parts.length - 1] || s;
}

const SUMMARY_HELPERS = Object.freeze({ isDot, fileNameOf });

function deriveToolMetadata(toolSpecs) {
  const SHELL_EXEC_TOOLS = new Set();
  const PROFILE_EXEC_TOOLS = new Set();
  const SHELL_READ_TOOLS = new Set();
  const BATCH_TOOLS = new Set();
  const READ_ONLY_TOOLS = new Set();
  const DESTRUCTIVE_TOOLS = new Set();
  const IDEMPOTENT_TOOLS = new Set();
  const FRIENDLY_TOOL_NAMES = {};
  const TOOL_SUMMARIES = {};
  const specByName = new Map();

  for (const spec of toolSpecs) {
    specByName.set(spec.name, spec);
    if (spec.friendlyName) FRIENDLY_TOOL_NAMES[spec.name] = spec.friendlyName;
    if (spec.summary) TOOL_SUMMARIES[spec.name] = spec.summary;

    if (spec.shellExec || spec.shell || spec.preset) SHELL_EXEC_TOOLS.add(spec.name);
    if (spec.profileExec || spec.cliExec) PROFILE_EXEC_TOOLS.add(spec.name);
    if (spec.shellRead) SHELL_READ_TOOLS.add(spec.name);
    if (spec.batchTool) BATCH_TOOLS.add(spec.name);

    const ann = spec.annotations || {};
    if (ann.readOnlyHint) READ_ONLY_TOOLS.add(spec.name);
    if (ann.destructiveHint) DESTRUCTIVE_TOOLS.add(spec.name);
    if (ann.idempotentHint || ann.readOnlyHint) IDEMPOTENT_TOOLS.add(spec.name);
  }

  function isToolAllowedByScope(tool, scopeSet) {
    if (!scopeSet) return true;
    const name = typeof tool === 'string' ? tool : tool.name;
    if (SHELL_EXEC_TOOLS.has(name) || PROFILE_EXEC_TOOLS.has(name)) return scopeAllowsShell(scopeSet);
    if (SHELL_READ_TOOLS.has(name) || BATCH_TOOLS.has(name)) return scopeAllowsRead(scopeSet) || scopeAllowsShell(scopeSet);
    if (READ_ONLY_TOOLS.has(name)) return scopeAllowsRead(scopeSet);
    return scopeAllowsWrite(scopeSet);
  }

  function requiredScopeForTool(tool) {
    const name = typeof tool === 'string' ? tool : tool.name;
    if (SHELL_EXEC_TOOLS.has(name) || PROFILE_EXEC_TOOLS.has(name)) return 'mcp:shell';
    if (SHELL_READ_TOOLS.has(name) || BATCH_TOOLS.has(name)) return 'mcp:read';
    if (READ_ONLY_TOOLS.has(name)) return 'mcp:read';
    return 'mcp:write';
  }

  function formatCallSummaryTokens(tool, toolArgs, meta) {
    const a = (toolArgs && typeof toolArgs === 'object') ? toolArgs : {};
    const m = (meta && typeof meta === 'object') ? meta : {};
    const spec = specByName.get(tool);
    const fallback = (spec && typeof spec.formatSummary === 'function')
      ? spec.formatSummary(a, m, SUMMARY_HELPERS)
      : String(tool || 'tool');
    return buildCallSummaryTokens(tool, a, m, fallback);
  }

  function formatCallSummary(tool, toolArgs, meta) {
    const tokens = formatCallSummaryTokens(tool, toolArgs, meta);
    const text = summaryTokensToText(tokens);
    return text || String(tool || 'tool');
  }

  function compactToolMeta(tool, meta) {
    if (!meta || typeof meta !== 'object') return meta;
    const spec = specByName.get(tool);
    if (spec && typeof spec.compactMeta === 'function') {
      return spec.compactMeta(meta);
    }
    return meta;
  }

  return {
    TOOL_CATEGORIES,
    SHELL_EXEC_TOOLS,
    PROFILE_EXEC_TOOLS,
    SHELL_READ_TOOLS,
    BATCH_TOOLS,
    READ_ONLY_TOOLS,
    DESTRUCTIVE_TOOLS,
    IDEMPOTENT_TOOLS,
    FRIENDLY_TOOL_NAMES,
    TOOL_SUMMARIES,
    isToolAllowedByScope,
    requiredScopeForTool,
    formatCallSummary,
    formatCallSummaryTokens,
    compactToolMeta
  };
}

module.exports = {
  TOOL_CATEGORIES,
  isDot,
  fileNameOf,
  deriveToolMetadata
};
