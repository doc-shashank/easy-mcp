'use strict';

const path = require('path');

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

module.exports = {
  PRESET_SHELL_BINARY_BASENAMES,
  isShellBinaryCommand,
  buildSafeChildEnv
};
