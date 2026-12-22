'use strict';

const fs = require('fs');
const path = require('path');
const {
  HttpError,
  codedError,
  realpathOrAncestor,
  isShellBinaryCommand
} = require('./security');
const { canonicalProjectKey } = require('./storage/atomic-file');
const { createConfigStore } = require('./storage/config-store');

const MAX_GLOBAL_PRESETS = 100;
const MAX_PROJECT_PRESETS = 100;
const MAX_WORKSPACE_PRESETS = 100;
const PRESET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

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

function serializePresetForDisk(clean) {
  const hasMeta = !!(clean.description || clean.cwd || clean.readOnly || clean.allowShellBinary);
  if (!hasMeta) return clean.argv;
  const out = { argv: clean.argv };
  if (clean.description) out.description = clean.description;
  if (clean.cwd) out.cwd = clean.cwd;
  if (clean.readOnly) out.readOnly = true;
  if (clean.allowShellBinary) out.allowShellBinary = true;
  return out;
}

function normalizePresetMap(raw, limit = 100) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (count >= limit) break;
    try {
      const clean = validatePresetEntry(k, v);
      out[clean.name] = normalizePresetSpec(clean);
      count++;
    } catch {}
  }
  return out;
}

function serializePresetMapForDisk(normMap) {
  const out = {};
  for (const [name, spec] of Object.entries(normMap || {})) {
    out[name] = serializePresetForDisk(spec);
  }
  return out;
}

function isLikelyReadOnlyScriptName(name) {
  return /^(?:lint|typecheck|check|verify|validate|fmt:check|format:check|audit)$/i.test(String(name || '').trim());
}

async function detectPresetSuggestionsForSingleDirAsync(rootDir, { cwd = '', prefix = '' } = {}) {
  if (!rootDir || typeof rootDir !== 'string' || !rootDir.trim()) return [];
  const suggestions = [];
  const seenNames = new Set();
  const addSuggestion = (name, argv, source, { readOnly = false } = {}) => {
    const baseName = String(name || '').trim().replace(/[^A-Za-z0-9._:-]+/g, '-').replace(/^-+|-+$/g, '');
    const cleanName = prefix ? `${prefix}:${baseName}` : baseName;
    if (!baseName || seenNames.has(cleanName)) return;
    try {
      const valid = validatePresetEntry(cleanName, { argv, cwd, readOnly });
      seenNames.add(valid.name);
      suggestions.push({
        name: valid.name,
        argv: valid.argv,
        source: prefix ? `${prefix}/${source}` : source,
        ...(valid.cwd ? { cwd: valid.cwd } : {}),
        ...(valid.readOnly ? { readOnly: true } : {})
      });
    } catch {}
  };

  try {
    const pkgRaw = await fs.promises.readFile(path.join(rootDir, 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgRaw);
    const scripts = pkg && pkg.scripts && typeof pkg.scripts === 'object' ? Object.keys(pkg.scripts) : [];
    let pm = 'npm';
    try { await fs.promises.access(path.join(rootDir, 'pnpm-lock.yaml')); pm = 'pnpm'; } catch {
      try { await fs.promises.access(path.join(rootDir, 'yarn.lock')); pm = 'yarn'; } catch {}
    }
    for (const s of scripts.slice(0, 12)) {
      const argv = (pm === 'npm' && (s === 'test' || s === 'start')) ? ['npm', s] : [pm, 'run', s];
      addSuggestion(s, argv, `package.json (${pm})`, { readOnly: isLikelyReadOnlyScriptName(s) });
    }
  } catch {}

  try {
    await fs.promises.access(path.join(rootDir, 'pyproject.toml'));
    addSuggestion('pytest', ['pytest'], 'pyproject.toml');
  } catch {
    try {
      await fs.promises.access(path.join(rootDir, 'pytest.ini'));
      addSuggestion('pytest', ['pytest'], 'pytest.ini');
    } catch {}
  }

  try {
    await fs.promises.access(path.join(rootDir, 'Cargo.toml'));
    addSuggestion('cargo-check', ['cargo', 'check'], 'Cargo.toml', { readOnly: true });
    addSuggestion('cargo-test', ['cargo', 'test'], 'Cargo.toml');
    addSuggestion('cargo-build', ['cargo', 'build'], 'Cargo.toml');
  } catch {}

  try {
    await fs.promises.access(path.join(rootDir, 'go.mod'));
    addSuggestion('go-test', ['go', 'test', './...'], 'go.mod');
  } catch {}

  try {
    const mk = (await fs.promises.readFile(path.join(rootDir, 'Makefile'), 'utf8')).slice(0, 16384);
    const targets = [...mk.matchAll(/^([A-Za-z0-9_.-]+)\s*:/gm)].map(m => m[1]).filter(t => !t.startsWith('.')).slice(0, 8);
    for (const t of targets) {
      addSuggestion(t, ['make', t], 'Makefile', { readOnly: isLikelyReadOnlyScriptName(t) });
    }
  } catch {}

  try {
    const entries = await fs.promises.readdir(rootDir, { withFileTypes: true });
    const names = entries.filter(e => e.isFile()).map(e => e.name);
    const dotnetFile = names.find(n => /\.(sln|csproj|fsproj)$/i.test(n));
    if (dotnetFile) {
      addSuggestion('dotnet-build', ['dotnet', 'build', '--nologo', '-v', 'minimal'], dotnetFile);
      addSuggestion('dotnet-test', ['dotnet', 'test', '--nologo'], dotnetFile);
      addSuggestion('dotnet-format', ['dotnet', 'format', '--verify-no-changes'], dotnetFile, { readOnly: true });
    }
    if (names.includes('pom.xml')) {
      addSuggestion('mvn-test', ['mvn', 'test'], 'pom.xml');
      addSuggestion('mvn-build', ['mvn', 'package', '-DskipTests'], 'pom.xml');
    }
    if (names.includes('build.gradle') || names.includes('build.gradle.kts')) {
      const src = names.includes('build.gradle.kts') ? 'build.gradle.kts' : 'build.gradle';
      addSuggestion('gradle-test', ['gradle', 'test'], src);
      addSuggestion('gradle-build', ['gradle', 'build'], src);
    }
    if (names.includes('CMakeLists.txt')) {
      addSuggestion('cmake-build', ['cmake', '--build', 'build'], 'CMakeLists.txt');
      addSuggestion('ctest', ['ctest', '--test-dir', 'build', '--output-on-failure'], 'CMakeLists.txt');
    }
  } catch {}

  return suggestions;
}

function createPresetStore({
  easyMcpHome,
  configStore = null,
  getDefaultProjectRoot,
  getWorkspaceManager,
  pushServerLog = () => {},
  scheduleDashboardPush = () => {}
}) {
  const store = configStore || createConfigStore({ easyMcpHome });
  const { loadConfig, saveConfig } = store;

  function projectKeyForDir(dir) {
    const root = dir || getDefaultProjectRoot();
    return canonicalProjectKey(root, realpathOrAncestor);
  }

  function loadPresetsDetailed(dir, wsId = '') {
    const targetDir = (dir === undefined) ? getDefaultProjectRoot() : dir;
    const cfg = loadConfig();
    const globalPresets = normalizePresetMap(cfg.presets, MAX_GLOBAL_PRESETS);
    const rawAllWs = (cfg.workspacePresets && typeof cfg.workspacePresets === 'object' && !Array.isArray(cfg.workspacePresets))
      ? cfg.workspacePresets
      : {};
    const resolvedWsId = typeof wsId === 'string' && wsId.trim() ? wsId.trim() : '';
    const workspacePresets = resolvedWsId ? normalizePresetMap(rawAllWs[resolvedWsId], MAX_WORKSPACE_PRESETS) : {};
    const projectKey = (targetDir && typeof targetDir === 'string' && targetDir.trim()) ? projectKeyForDir(targetDir) : '';
    const effectivePresets = { ...globalPresets, ...workspacePresets };
    return { globalPresets, workspacePresets, effectivePresets, projectKey, workspaceId: resolvedWsId };
  }

  function loadPresets(dir, wsId = '') {
    return loadPresetsDetailed(dir, wsId).effectivePresets;
  }

  function broadcastPresetsChanged(scope, targetWs) {
    const workspaceManager = getWorkspaceManager();
    if (scope === 'global') {
      for (const w of workspaceManager.listWorkspaces()) w.broadcastToolsListChanged();
      return;
    }
    if (targetWs) targetWs.broadcastToolsListChanged();
  }

  function saveScopedPreset({ scope, name, originalName, argv, description, cwd, readOnly, allowShellBinary, ws }) {
    if (scope !== 'global' && scope !== 'workspace') {
      throw new HttpError(400, 'scope must be "workspace" or "global"');
    }
    const workspaceManager = getWorkspaceManager();
    const targetWs = ws || workspaceManager.getDefaultWorkspace();
    let clean;
    try {
      clean = validatePresetEntry(name, {
        argv,
        description,
        cwd,
        readOnly: !!readOnly,
        allowShellBinary: !!allowShellBinary
      }, { strict: true });
    } catch (err) {
      throw new HttpError(400, err.message, err.code || '');
    }
    if (clean.cwd) {
      if (scope === 'global') {
        const normPosix = path.posix.normalize(clean.cwd.replace(/\\/g, '/'));
        if (
          /^@/i.test(clean.cwd) ||
          path.isAbsolute(clean.cwd) ||
          /^[A-Za-z]:/.test(clean.cwd) ||
          /^[\\/]/.test(clean.cwd) ||
          normPosix === '..' ||
          normPosix.startsWith('../')
        ) {
          throw new HttpError(
            400,
            `Invalid global preset cwd "${clean.cwd}": global presets must use a relative path inside the project folder`,
            'INVALID_PRESET'
          );
        }
      } else {
        if (targetWs.skipJail && !/^@/i.test(clean.cwd)) {
          const normPosix = path.posix.normalize(clean.cwd.replace(/\\/g, '/'));
          if (
            path.isAbsolute(clean.cwd) ||
            /^[A-Za-z]:/.test(clean.cwd) ||
            /^[\\/]/.test(clean.cwd) ||
            normPosix === '..' ||
            normPosix.startsWith('../')
          ) {
            throw new HttpError(
              400,
              `Invalid preset cwd "${clean.cwd}": workspace presets must stay within the workspace folder or a mounted @alias`,
              'INVALID_PRESET'
            );
          }
        }
        try {
          targetWs.pathGuard.resolveInProject(clean.cwd);
        } catch (err) {
          throw new HttpError(400, `Invalid preset cwd "${clean.cwd}": ${err.message}`, err.code || 'INVALID_PRESET');
        }
      }
    }
    const cfg = loadConfig();
    const orig = typeof originalName === 'string' ? originalName.trim() : '';

    if (scope === 'global') {
      const next = normalizePresetMap(cfg.presets, MAX_GLOBAL_PRESETS);
      if (orig && orig !== clean.name) delete next[orig];
      if (!Object.prototype.hasOwnProperty.call(next, clean.name) && Object.keys(next).length >= MAX_GLOBAL_PRESETS) {
        throw new HttpError(400, `Maximum of ${MAX_GLOBAL_PRESETS} global presets reached`);
      }
      next[clean.name] = normalizePresetSpec(clean);
      saveConfig({ presets: serializePresetMapForDisk(next) });
    } else {
      const rawAllWs = (cfg.workspacePresets && typeof cfg.workspacePresets === 'object' && !Array.isArray(cfg.workspacePresets))
        ? { ...cfg.workspacePresets }
        : {};
      const cur = normalizePresetMap(rawAllWs[targetWs.id], MAX_WORKSPACE_PRESETS);
      if (orig && orig !== clean.name) delete cur[orig];
      if (!Object.prototype.hasOwnProperty.call(cur, clean.name) && Object.keys(cur).length >= MAX_WORKSPACE_PRESETS) {
        throw new HttpError(400, `Maximum of ${MAX_WORKSPACE_PRESETS} presets per workspace reached`);
      }
      cur[clean.name] = normalizePresetSpec(clean);
      rawAllWs[targetWs.id] = serializePresetMapForDisk(cur);
      saveConfig({ workspacePresets: rawAllWs });
    }
    broadcastPresetsChanged(scope, targetWs);
    scheduleDashboardPush('presets');
    pushServerLog('info', 'server', `Preset saved (${scope}): ${clean.name} -> ${clean.argv.join(' ')}`, { workspaceId: targetWs.id });
    return { ...loadPresetsDetailed(targetWs.projectRoot, targetWs.id), saved: normalizePresetSpec(clean) };
  }

  function deleteScopedPreset({ scope, name, ws }) {
    if (scope !== 'global' && scope !== 'workspace') {
      throw new HttpError(400, 'scope must be "workspace" or "global"');
    }
    const workspaceManager = getWorkspaceManager();
    const targetWs = ws || workspaceManager.getDefaultWorkspace();
    const targetName = String(name || '').trim();
    if (!targetName) throw new HttpError(400, 'Preset name is required');
    const cfg = loadConfig();
    let removed = false;

    if (scope === 'global') {
      const next = normalizePresetMap(cfg.presets, MAX_GLOBAL_PRESETS);
      if (Object.prototype.hasOwnProperty.call(next, targetName)) {
        delete next[targetName];
        removed = true;
        saveConfig({ presets: serializePresetMapForDisk(next) });
      }
    } else {
      const rawAllWs = (cfg.workspacePresets && typeof cfg.workspacePresets === 'object' && !Array.isArray(cfg.workspacePresets))
        ? { ...cfg.workspacePresets }
        : {};
      const cur = normalizePresetMap(rawAllWs[targetWs.id], MAX_WORKSPACE_PRESETS);
      if (Object.prototype.hasOwnProperty.call(cur, targetName)) {
        delete cur[targetName];
        removed = true;
        if (Object.keys(cur).length === 0) delete rawAllWs[targetWs.id];
        else rawAllWs[targetWs.id] = serializePresetMapForDisk(cur);
        saveConfig({ workspacePresets: rawAllWs });
      }
    }
    if (!removed) throw new HttpError(404, `Preset "${targetName}" not found in ${scope} scope`);
    broadcastPresetsChanged(scope, targetWs);
    scheduleDashboardPush('presets');
    pushServerLog('info', 'server', `Preset deleted (${scope}): ${targetName}`, { workspaceId: targetWs.id });
    return loadPresetsDetailed(targetWs.projectRoot, targetWs.id);
  }

  function deleteAllWorkspacePresets(wsId) {
    if (!wsId) return;
    const cfg = loadConfig();
    const rawAllWs = (cfg.workspacePresets && typeof cfg.workspacePresets === 'object' && !Array.isArray(cfg.workspacePresets))
      ? { ...cfg.workspacePresets }
      : {};
    if (!Object.prototype.hasOwnProperty.call(rawAllWs, wsId)) return;
    delete rawAllWs[wsId];
    saveConfig({ workspacePresets: rawAllWs });
  }

  function migrateLegacyProjectPresetsOnce() {
    const cfg = loadConfig();
    if (cfg.presetsMigratedToWorkspaces) return;
    const rawAllProj = (cfg.projectPresets && typeof cfg.projectPresets === 'object' && !Array.isArray(cfg.projectPresets))
      ? cfg.projectPresets
      : null;
    if (!rawAllProj || Object.keys(rawAllProj).length === 0) return;

    const rawAllWs = (cfg.workspacePresets && typeof cfg.workspacePresets === 'object' && !Array.isArray(cfg.workspacePresets))
      ? { ...cfg.workspacePresets }
      : {};
    const workspaceManager = getWorkspaceManager();
    const wsByRootKey = new Map();
    for (const w of workspaceManager.listWorkspaces()) {
      if (w.projectRoot) {
        const k = projectKeyForDir(w.projectRoot);
        if (!wsByRootKey.has(k)) wsByRootKey.set(k, w.id);
      }
    }

    let migratedCount = 0;
    for (const [projKey, bucket] of Object.entries(rawAllProj)) {
      const normKey = process.platform === 'win32' ? projKey.toLowerCase() : projKey;
      const targetWsId = wsByRootKey.get(normKey) || 'default';
      const existing = normalizePresetMap(rawAllWs[targetWsId], MAX_WORKSPACE_PRESETS);
      const incoming = normalizePresetMap(bucket, MAX_PROJECT_PRESETS);
      for (const [pName, pSpec] of Object.entries(incoming)) {
        if (!Object.prototype.hasOwnProperty.call(existing, pName) && Object.keys(existing).length < MAX_WORKSPACE_PRESETS) {
          existing[pName] = pSpec;
          migratedCount++;
        }
      }
      if (Object.keys(existing).length > 0) {
        rawAllWs[targetWsId] = serializePresetMapForDisk(existing);
      }
    }
    try {
      saveConfig({ workspacePresets: rawAllWs, projectPresets: {}, presetsMigratedToWorkspaces: true });
      if (migratedCount > 0) {
        pushServerLog('info', 'server', `Migrated ${migratedCount} legacy folder preset(s) into workspace presets`);
      }
    } catch {}
  }

  async function detectPresetSuggestionsAsync(rootDir = getDefaultProjectRoot(), extraRoots = []) {
    const out = await detectPresetSuggestionsForSingleDirAsync(rootDir);
    const seen = new Set(out.map(s => s.name));
    if (Array.isArray(extraRoots)) {
      for (const r of extraRoots) {
        if (!r || !r.alias || !r.path || r.missing) continue;
        const sub = await detectPresetSuggestionsForSingleDirAsync(r.path, { cwd: '@' + r.alias, prefix: r.alias });
        for (const item of sub) {
          if (seen.has(item.name)) continue;
          seen.add(item.name);
          out.push(item);
        }
      }
    }
    return out;
  }

  return {
    loadPresetsDetailed,
    loadPresets,
    saveScopedPreset,
    deleteScopedPreset,
    deleteAllWorkspacePresets,
    migrateLegacyProjectPresetsOnce,
    detectPresetSuggestionsAsync
  };
}

module.exports = {
  PRESET_NAME_RE,
  parsePresetCommand,
  normalizePresetSpec,
  validatePresetEntry,
  createPresetStore
};
