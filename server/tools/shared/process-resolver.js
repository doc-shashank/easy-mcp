'use strict';

const fs = require('fs');
const path = require('path');

const BINARY_LOOKUP_CACHE_TTL_MS = 10 * 60_000;
const BINARY_LOOKUP_CACHE_MAX = 256;
const binaryLookupCache = new Map();
const binaryLookupInFlight = new Map();
let binaryLookupCacheGen = 0;

function clearBinaryLookupCache() {
  binaryLookupCacheGen++;
  binaryLookupCache.clear();
  binaryLookupInFlight.clear();
}

async function isRegularFileAsync(p) {
  try {
    const st = await fs.promises.stat(p);
    return st.isFile();
  } catch {
    return false;
  }
}

async function searchSystemPathForBinary(binName, projectRoot, exts) {
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const blockedDirs = [];
  for (const d of [process.cwd(), projectRoot]) {
    if (!d) continue;
    try { blockedDirs.push(norm(await fs.promises.realpath(path.resolve(d)))); }
    catch { blockedDirs.push(norm(path.resolve(d))); }
  }
  const isBlocked = (dir) => {
    const nd = norm(dir);
    return blockedDirs.some(b => {
      if (nd === b) return true;
      const rootLen = path.parse(b).root.length;
      if (b.length <= rootLen) return false;
      return nd.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
    });
  };
  const pathEnv = process.env.PATH || process.env.Path || '';
  const seen = new Set();
  for (const rawEntry of pathEnv.split(path.delimiter)) {
    const entry = rawEntry.trim().replace(/^"|"$/g, '');
    if (!entry || !path.isAbsolute(entry)) continue;
    let dirReal;
    try { dirReal = await fs.promises.realpath(entry); } catch { continue; }
    const key = norm(dirReal);
    if (seen.has(key) || isBlocked(dirReal)) continue;
    seen.add(key);
    for (const ext of exts) {
      const cand = path.join(dirReal, binName + ext);
      if (!(await isRegularFileAsync(cand))) continue;
      let binReal = cand;
      try { binReal = await fs.promises.realpath(cand); } catch {}
      if (isBlocked(path.dirname(binReal))) continue;
      return binReal;
    }
  }
  return '';
}

/**
 * Resolve a trusted system executable from PATH while explicitly excluding
 * CWD and projectRoot so a cloned repo cannot hijack `rg` or `git`.
 */
async function findSystemBinaryAsync(binName, projectRoot) {
  const normKey = (p) => {
    if (!p) return '';
    const r = path.resolve(p);
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  const pathEnv = process.env.PATH || process.env.Path || '';
  const cacheKey = `${String(binName || '')}\0${normKey(projectRoot)}\0${normKey(process.cwd())}\0${pathEnv}`;
  const now = Date.now();
  const cached = binaryLookupCache.get(cacheKey);
  if (cached && (now - cached.ts) < BINARY_LOOKUP_CACHE_TTL_MS) {
    return cached.value;
  }
  const pending = binaryLookupInFlight.get(cacheKey);
  if (pending) {
    return pending;
  }
  const gen = binaryLookupCacheGen;
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  const lookupPromise = searchSystemPathForBinary(binName, projectRoot, exts).then((value) => {
    if (gen === binaryLookupCacheGen) {
      if (binaryLookupCache.size >= BINARY_LOOKUP_CACHE_MAX) {
        const oldestKey = binaryLookupCache.keys().next().value;
        if (oldestKey !== undefined) binaryLookupCache.delete(oldestKey);
      }
      binaryLookupCache.set(cacheKey, { value, ts: Date.now() });
    }
    return value;
  }).finally(() => {
    if (binaryLookupInFlight.get(cacheKey) === lookupPromise) {
      binaryLookupInFlight.delete(cacheKey);
    }
  });
  binaryLookupInFlight.set(cacheKey, lookupPromise);
  return lookupPromise;
}

function prewarmSystemBinariesAsync(binNames = ['rg', 'fd', 'fdfind', 'git'], projectRoot = '') {
  const list = Array.isArray(binNames) ? binNames : [];
  return Promise.allSettled(list.map((b) => findSystemBinaryAsync(b, projectRoot)));
}

async function resolveShellCommandAsync(command, shellOpt = 'auto', projectRoot = '') {
  const mode = shellOpt || 'auto';
  if (mode === 'powershell') {
    const pwshBin = await findSystemBinaryAsync('pwsh', projectRoot);
    const file = pwshBin || (process.platform === 'win32' ? 'powershell.exe' : 'pwsh');
    const script = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8;\n${command}`;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    return {
      file,
      args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      windowsVerbatimArguments: false
    };
  }
  if (mode === 'cmd') {
    if (process.platform !== 'win32') throw new Error('shell="cmd" is only available on Windows');
    return { file: 'cmd.exe', args: ['/d', '/s', '/c', `"${command}"`], windowsVerbatimArguments: true };
  }
  if (mode === 'bash') {
    const bashBin = await findSystemBinaryAsync('bash', projectRoot);
    return { file: bashBin || 'bash', args: ['-c', command], windowsVerbatimArguments: false };
  }
  if (mode === 'sh') {
    if (process.platform === 'win32') {
      const shBin = await findSystemBinaryAsync('sh', projectRoot);
      if (!shBin) throw new Error('sh executable not found on PATH');
      return { file: shBin, args: ['-c', command], windowsVerbatimArguments: false };
    }
    return { file: '/bin/sh', args: ['-c', command], windowsVerbatimArguments: false };
  }
  // auto
  return process.platform === 'win32'
    ? { file: 'cmd.exe', args: ['/d', '/s', '/c', `"${command}"`], windowsVerbatimArguments: true }
    : { file: '/bin/sh', args: ['-c', command], windowsVerbatimArguments: false };
}

async function resolveWin32PresetSpawn(file, pargs, projectRoot) {
  if (process.platform !== 'win32') {
    return { file, args: pargs, shell: false, windowsVerbatimArguments: false };
  }
  const hasPathSep = /[\\/]/.test(file) || /^[A-Za-z]:/.test(file);
  const ext = path.extname(file).toLowerCase();
  const extsToTry = ext ? [''] : ['.exe', '.com', '.cmd', '.bat'];
  let resolvedBin = '';

  if (hasPathSep) {
    const baseAbs = path.isAbsolute(file) ? file : path.resolve(projectRoot, file);
    for (const e of extsToTry) {
      const candidate = baseAbs + e;
      if (await isRegularFileAsync(candidate)) {
        resolvedBin = candidate;
        break;
      }
    }
  } else {
    resolvedBin = await searchSystemPathForBinary(file, projectRoot, extsToTry);
  }

  if (!resolvedBin) {
    return { file, args: pargs, shell: false, windowsVerbatimArguments: false };
  }

  const binExt = path.extname(resolvedBin).toLowerCase();
  if (binExt !== '.cmd' && binExt !== '.bat') {
    return { file: resolvedBin, args: pargs, shell: false, windowsVerbatimArguments: false };
  }

  const binBase = path.basename(resolvedBin).toLowerCase();
  if (binBase === 'npm.cmd' || binBase === 'npx.cmd') {
    const cliName = binBase === 'npx.cmd' ? 'npx-cli.js' : 'npm-cli.js';
    const cliJs = path.join(path.dirname(resolvedBin), 'node_modules', 'npm', 'bin', cliName);
    if (await isRegularFileAsync(cliJs)) {
      return { file: process.execPath, args: [cliJs, ...pargs], shell: false, windowsVerbatimArguments: false };
    }
  }

  if (/[\r\n\0&|<>^%!"]/.test(resolvedBin)) {
    throw new Error('Executable path contains characters not allowed for Windows .cmd shims');
  }
  for (const a of pargs) {
    if (/[\r\n\0&|<>^%!"]/.test(String(a))) {
      throw new Error('Preset argument contains characters not allowed for Windows .cmd shims');
    }
  }
  const quoteCmdArg = (s) => {
    const str = String(s);
    if (!str.length) return '""';
    return /\s/.test(str) ? `"${str}"` : str;
  };
  const cmdLine = [quoteCmdArg(resolvedBin), ...pargs.map(quoteCmdArg)].join(' ');
  return {
    file: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${cmdLine}"`],
    shell: false,
    windowsVerbatimArguments: true
  };
}

async function resolveProfileBinary(rawPath, fallbackBin, profileLabel, { settingKey = null } = {}) {
  const raw = typeof rawPath === 'string' ? rawPath.trim() : '';
  const bin = raw || fallbackBin;
  if (/[\r\n\0]/.test(bin)) {
    throw new Error(`Invalid ${settingKey || 'executable path'} configured in ${profileLabel} profile`);
  }
  if (path.isAbsolute(bin)) {
    let st;
    try {
      st = await fs.promises.stat(bin);
    } catch {
      throw new Error(
        settingKey
          ? `${fallbackBin} executable not found at "${bin}" — verify ${settingKey} in the ${profileLabel} profile settings.`
          : `Executable not found at "${bin}" — verify the executable path in ${profileLabel} profile settings.`
      );
    }
    if (!st.isFile()) {
      throw new Error(
        settingKey
          ? `Configured ${settingKey} "${bin}" is not a file — verify ${settingKey} in the ${profileLabel} profile settings.`
          : `Configured path "${bin}" is not a file — verify the executable path in ${profileLabel} profile settings.`
      );
    }
  }
  return bin;
}

module.exports = {
  BINARY_LOOKUP_CACHE_TTL_MS,
  clearBinaryLookupCache,
  isRegularFileAsync,
  searchSystemPathForBinary,
  findSystemBinaryAsync,
  prewarmSystemBinariesAsync,
  resolveShellCommandAsync,
  resolveWin32PresetSpawn,
  resolveProfileBinary
};
