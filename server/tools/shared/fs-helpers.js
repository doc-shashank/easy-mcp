'use strict';

const fs = require('fs');
const path = require('path');
const { isSensitiveRelPath, sha256Buf, codedError } = require('../../security');
const { formatBytesShort, sanitizeFsError } = require('./output');
const { detectMajorityCrlf } = require('./edit-engine');

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.next', '.nuxt', 'dist', 'build', 'out',
  '__pycache__', '.venv', 'venv', 'target', 'vendor', 'coverage',
  '.cache', '.turbo', '.svelte-kit', '.parcel-cache',
  'obj', '.vs', 'TestResults', '.gradle', '.idea',
  '.pytest_cache', '.mypy_cache'
]);
const MAX_WALK_FILES = 5000;
const MAX_WALK_DEPTH = 12;
const MAX_READ_BYTES = 10 * 1024 * 1024;
const MAX_READ_FILES_BATCH = 20;
const MAX_READ_FILES_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_TREE_ENTRIES = 500;

const NOISY_SEARCH_BASENAMES = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'cargo.lock',
  'poetry.lock', 'gemfile.lock', 'composer.lock', 'go.sum'
]);

const LOCKFILE_EXCLUDES = [
  ':!package-lock.json', ':!yarn.lock', ':!pnpm-lock.yaml', ':!Cargo.lock',
  ':!poetry.lock', ':!Gemfile.lock', ':!composer.lock', ':!go.sum',
  ':!*.min.js', ':!*.min.css', ':!*.map'
];

function isNoisySearchFile(rel) {
  const low = String(rel || '').toLowerCase();
  const base = path.posix.basename(low.replace(/\\/g, '/'));
  if (NOISY_SEARCH_BASENAMES.has(base)) return true;
  if (base.endsWith('.min.js') || base.endsWith('.min.css') || base.endsWith('.map') || base.endsWith('.bundle.js')) return true;
  return false;
}

function globToRegExp(pattern) {
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp('^' + escaped + '$', 'i');
}

function canonPathKey(p) {
  return process.platform === 'win32' ? String(p).toLowerCase() : String(p);
}

function isBinaryBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  return buf.subarray(0, Math.min(buf.length, 8192)).includes(0);
}

function bufferToUtf8Text(buf) {
  if (isBinaryBuffer(buf)) throw codedError('BINARY_FILE', 'Binary file, cannot read as text. Use list_directory on this path to inspect its size and timestamps.');
  const text = buf.toString('utf8');
  return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
}

async function readTextFileWithMetaAsync(abs, maxBytes = MAX_READ_BYTES) {
  const st = await fs.promises.stat(abs);
  if (st.isDirectory()) {
    const err = new Error('Path is a directory, not a file');
    err.code = 'EISDIR';
    throw err;
  }
  if (st.size > maxBytes) {
    throw codedError('FILE_TOO_LARGE', `File too large to read as text (${(st.size / 1048576).toFixed(1)} MB, limit ${(maxBytes / 1048576).toFixed(0)} MB). Use search_files to locate specific lines.`);
  }
  const rawBuf = await fs.promises.readFile(abs);
  if (isBinaryBuffer(rawBuf)) throw codedError('BINARY_FILE', 'Binary file, cannot read as text. Use list_directory on this path to inspect its size and timestamps.');
  const hasBom = rawBuf.length >= 3 && rawBuf[0] === 0xEF && rawBuf[1] === 0xBB && rawBuf[2] === 0xBF;
  const rawText = rawBuf.toString('utf8');
  const text = rawText.charCodeAt(0) === 0xFEFF ? rawText.slice(1) : rawText;
  return { text, rawBuf, hasBom };
}

async function readTextFileAsync(abs, maxBytes = MAX_READ_BYTES) {
  const { text } = await readTextFileWithMetaAsync(abs, maxBytes);
  return text;
}

async function pathExists(p) {
  try {
    await fs.promises.access(p);
    return true;
  } catch {
    return false;
  }
}

async function movePathCrossDevice(src, dst) {
  try {
    await fs.promises.rename(src, dst);
  } catch (err) {
    if (!err || err.code !== 'EXDEV') throw err;
    const st = await fs.promises.lstat(src);
    if (st.isDirectory()) {
      await fs.promises.cp(src, dst, { recursive: true, force: true });
      await fs.promises.rm(src, { recursive: true, force: true });
    } else {
      await fs.promises.copyFile(src, dst);
      await fs.promises.unlink(src);
    }
  }
}

function extractSymbolName(label, ext) {
  const s = String(label || '').trim();
  if (ext === '.md' || ext === '.mdx') {
    return s.replace(/^#{1,6}\s+/, '').trim();
  }
  if (ext === '.json') {
    const jm = s.match(/^"([^"]+)"/);
    return jm ? jm[1] : s;
  }
  if (ext === '.yml' || ext === '.yaml') {
    const ym = s.match(/^([A-Za-z0-9_.-]+)\s*:/);
    return ym ? ym[1] : s;
  }
  const kwMatch = s.match(/\b(?:function\*?|class|interface|type|enum|def|struct|trait|mod|namespace|record(?:\s+(?:class|struct))?|union)\s+([A-Za-z_$~][\w$.~]*)/);
  if (kwMatch) return kwMatch[1];
  const fnMatch = s.match(/\bfn\s+([A-Za-z_]\w*)/);
  if (fnMatch) return fnMatch[1];
  const goFunc = s.match(/\bfunc\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/);
  if (goFunc) return goFunc[1];
  const varMatch = s.match(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)/);
  if (varMatch) return varMatch[1];
  const callMatch = s.match(/([A-Za-z_$~][\w$~]*)\s*(?:<[^>]+>)?\s*\(/);
  if (callMatch) return callMatch[1];
  return s.slice(0, 80);
}

const CS_SKIP = new Set(['if', 'for', 'foreach', 'while', 'switch', 'catch', 'using', 'lock', 'fixed', 'return', 'new', 'throw', 'await']);
const C_SKIP = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'sizeof']);
const JS_SKIP = new Set(['if', 'for', 'while', 'switch', 'catch', 'else', 'return', 'new', 'throw', 'await']);

const OUTLINE_LANG_SPECS = [
  {
    exts: ['.py'],
    rules: [{ re: /^\s*(?:async\s+def|def|class)\s+[A-Za-z_]\w*/, raw: true, clean: (s) => s.replace(/:\s*$/, '') }]
  },
  {
    exts: ['.go'],
    rules: [{ re: /^\s*(?:func\s+|type\s+[A-Za-z_]\w*\s+(?:struct|interface)\b)/, raw: true, stripBrace: true }]
  },
  {
    exts: ['.rs'],
    rules: [{ re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|impl|mod)\b/, raw: true, stripBrace: true }]
  },
  {
    exts: ['.cs'],
    skipComments: true,
    rules: [
      { re: /^namespace\s+[A-Za-z_][\w.]*\s*[;{]?/, stripBrace: true },
      { re: /^(?:(?:public|internal|private|protected|file|static|abstract|sealed|partial|readonly|ref|unsafe|new)\s+)*(?:record\s+(?:class|struct)|class|struct|interface|enum|delegate)\s+[A-Za-z_][\w<>,\s]*/, stripBrace: true },
      { re: /^\[(?:Http(?:Get|Post|Put|Delete|Patch)|Route|Fact|Theory|Test|TestMethod)\b/ },
      { re: /^(?:(?:public|internal|private|protected|static|virtual|override|abstract|sealed|async|extern|unsafe|new|partial)\s+)+(?:[\w<>?[\],.]+\s+)+([A-Za-z_]\w*)\s*(?:<[^>]+>)?\s*\([^;]*\)\s*(?:where\b[^{;]*)?(?:\{|=>|$)/, stripBrace: true, skipSet: CS_SKIP, skipRe: /([A-Za-z_]\w*)\s*(?:<[^>]+>)?\s*\(/ },
      { re: /^(?:(?:public|internal|private|protected|static|virtual|override|abstract|required|new)\s+)+[\w<>?[\],.]+\s+[A-Za-z_]\w*\s*\{\s*(?:get|set|init)\b/ }
    ]
  },
  {
    exts: ['.csproj', '.fsproj', '.vbproj'],
    rules: [{ re: /^<(?:TargetFrameworks?|PackageReference|ProjectReference)\b/ }]
  },
  {
    exts: ['.sln'],
    rules: [{ re: /^Project\s*\(/ }]
  },
  {
    exts: ['.java'],
    skipComments: true,
    rules: [{ re: /^(?:package\s+[A-Za-z_][\w.]*;|(?:(?:public|private|protected|abstract|final|sealed|non-sealed|static)\s+)*(?:class|interface|enum|record)\s+[A-Za-z_]\w*|(?:(?:public|private|protected|static|final|synchronized|abstract|default|native)\s+)+(?:<[^>]+>\s+)?[\w<>?[\],.]+\s+[A-Za-z_]\w*\s*\([^;]*\)\s*(?:throws\s+[\w.,\s]+)?\{?)/, stripBrace: true }]
  },
  {
    exts: ['.c', '.h', '.cpp', '.hpp', '.cc', '.cxx', '.hh'],
    skipComments: true,
    rules: [
      { re: /^#define\s+[A-Za-z_]\w*/ },
      { re: /^(?:namespace\s+[A-Za-z_]\w*|(?:template\s*<[^>]+>\s*)?(?:class|struct|enum(?:\s+class)?|union)\s+[A-Za-z_]\w*)/, stripBrace: true },
      { re: /^(?:(?:static|inline|virtual|extern|constexpr|const|unsigned|signed|struct)\s+)*[\w:*&<>]+\s+[A-Za-z_~][\w:~]*\s*\([^;]*\)\s*(?:const\s*)?(?:noexcept\s*)?(?:override\s*)?\{/, stripBrace: true, skipSet: C_SKIP, skipRe: /([A-Za-z_~]\w*)\s*\(/ }
    ]
  },
  {
    exts: ['.sql'],
    rules: [{ re: /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(?:TABLE|VIEW|INDEX|UNIQUE\s+INDEX|FUNCTION|PROCEDURE|TRIGGER|SCHEMA|TYPE)\b/i }]
  },
  {
    exts: ['.yml', '.yaml'],
    rules: [{ re: /^[A-Za-z0-9_.-]+\s*:/, raw: true }]
  },
  {
    exts: ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs'],
    skipComments: true,
    rules: [
      { re: /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?\s+[A-Za-z_$][\w$]*|class\s+[A-Za-z_$][\w$]*|interface\s+[A-Za-z_$][\w$]*|type\s+[A-Za-z_$][\w$]*\s*=|enum\s+[A-Za-z_$][\w$]*)/, stripBrace: true },
      { re: /^(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/, raw: true, stripBrace: true },
      { re: /^export\s+(?:const|let|var)\s+[A-Za-z_$][\w$]*/, stripBrace: true },
      { re: /^(?:  |\t)(?:public|private|protected|static|readonly|async|get|set|\s)*([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*(?::[^{;]+)?\{/, raw: true, stripBrace: true, skipSet: JS_SKIP, skipRe: /([A-Za-z_$][\w$]*)\s*\(/ }
    ]
  }
];

const OUTLINE_FALLBACK_SPEC = {
  rules: [{ re: /^(?:export\s+)?(?:public\s+|private\s+|protected\s+)?(?:static\s+)?(?:async\s+)?(?:class|function|def|func|fn|struct|interface|enum|trait|module)\s+[A-Za-z_$][\w$]*/, stripBrace: true }]
};

const OUTLINE_SPEC_BY_EXT = new Map();
for (const spec of OUTLINE_LANG_SPECS) {
  for (const ext of spec.exts) OUTLINE_SPEC_BY_EXT.set(ext, spec);
}

function extractFileOutline(text, absPath, maxChars = 15000) {
  const ext = path.extname(absPath).toLowerCase();
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const symbols = [];
  const entries = [];
  const MAX_SYMBOLS = maxChars === Infinity ? 10000 : 200;
  const MAX_OUTLINE_CHARS = maxChars === Infinity
    ? Infinity
    : ((maxChars !== undefined && maxChars !== null && maxChars !== '' && Number.isFinite(Number(maxChars)))
      ? Math.max(0, Math.floor(Number(maxChars)))
      : 15000);
  let chars = 0;
  let truncated = false;
  const push = (lineNum, label) => {
    const clean = label.trim().replace(/\s+/g, ' ').slice(0, 140);
    const entry = `${lineNum}: ${clean}`;
    const nextChars = chars + (symbols.length ? 1 : 0) + entry.length;
    if (symbols.length >= MAX_SYMBOLS || nextChars > MAX_OUTLINE_CHARS) {
      truncated = true;
      return false;
    }
    symbols.push(entry);
    entries.push({ startLine: lineNum, label: clean, name: extractSymbolName(clean, ext) });
    chars = nextChars;
    return true;
  };

  if (ext === '.json') {
    let depth = 0;
    let inStr = false;
    let escNext = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (depth === 1) {
        const m = line.match(/^\s*"([^"]+)"\s*:/);
        if (m && !push(i + 1, `"${m[1]}"`)) break;
      }
      for (let j = 0; j < line.length; j++) {
        const ch = line[j];
        if (escNext) { escNext = false; continue; }
        if (ch === '\\' && inStr) { escNext = true; continue; }
        if (ch === '"') { inStr = !inStr; continue; }
        if (!inStr) {
          if (ch === '{') depth++;
          else if (ch === '}') depth = Math.max(0, depth - 1);
        }
      }
    }
  } else if (ext === '.md' || ext === '.mdx') {
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/^\s*```/.test(l)) { inFence = !inFence; continue; }
      if (!inFence && /^#{1,4}\s+\S/.test(l)) {
        if (!push(i + 1, l)) break;
      }
    }
  } else {
    const spec = OUTLINE_SPEC_BY_EXT.get(ext) || OUTLINE_FALLBACK_SPEC;
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (spec.skipComments && (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*'))) continue;
      for (const rule of spec.rules) {
        const target = rule.raw ? raw : trimmed;
        if (!rule.re.test(target)) continue;
        if (rule.skipSet && rule.skipRe) {
          const m = target.match(rule.skipRe);
          if (!m || rule.skipSet.has(m[1])) continue;
        }
        let label = trimmed;
        if (rule.clean) label = rule.clean(label);
        if (rule.stripBrace) label = label.replace(/\s*\{\s*$/, '');
        if (!push(i + 1, label)) return { symbols, entries, truncated, totalLines: lines.length };
        break;
      }
    }
  }
  return { symbols, entries, truncated, totalLines: lines.length };
}

const MAX_SYMBOL_READ_LINES = 150;

function findOutlineSymbol(text, absPath, symbolQuery) {
  const q = String(symbolQuery || '').trim();
  if (!q) return { match: null, candidates: [] };
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const { entries } = extractFileOutline(text, absPath, Infinity);
  const qLow = q.toLowerCase();
  const idx = (() => {
    for (const pred of [
      e => e.name === q,
      e => e.name.toLowerCase() === qLow,
      e => e.label.includes(q),
      e => e.label.toLowerCase().includes(qLow)
    ]) {
      const found = entries.findIndex(pred);
      if (found >= 0) return found;
    }
    return -1;
  })();
  const candidates = entries.slice(0, 12).map(e => e.name);
  if (idx < 0) return { match: null, candidates };

  const entry = entries[idx];
  const next = entries[idx + 1];
  let endLine = next
    ? Math.max(entry.startLine, next.startLine - 1)
    : Math.min(lines.length, entry.startLine + MAX_SYMBOL_READ_LINES - 1);
  while (endLine > entry.startLine && !lines[endLine - 1].trim()) endLine--;
  return { match: { ...entry, endLine }, candidates };
}

function createFsHelpers({ pathGuard, getProjectRoot, getExtraRoots = () => [], isProtectSecrets, snapshots }) {
  const MAX_SINGLE_SNAPSHOT_BYTES = snapshots.MAX_SINGLE_SNAPSHOT_BYTES;
  // Per-file async mutex to serialize concurrent mutations to the same file
  const fileLockChains = new Map();
  async function withFileLock(absPaths, fn) {
    const list = Array.isArray(absPaths) ? absPaths : [absPaths];
    const keys = [...new Set(list.filter(Boolean).map(canonPathKey))].sort();
    if (!keys.length) return await fn();
    const prevPromises = keys.map(k => fileLockChains.get(k) || Promise.resolve());
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const waitAll = Promise.all(prevPromises).catch(() => {});
    const chainTail = waitAll.then(() => gate);
    for (const k of keys) fileLockChains.set(k, chainTail);
    await waitAll;
    try {
      return await fn();
    } finally {
      release();
      for (const k of keys) {
        if (fileLockChains.get(k) === chainTail) fileLockChains.delete(k);
      }
    }
  }

  function detectPreferredEol(prevBuf) {
    if (!Buffer.isBuffer(prevBuf) || prevBuf.length === 0) return null;
    const s = prevBuf.toString('utf8');
    if (!s.includes('\n')) return null;
    return detectMajorityCrlf(s) ? '\r\n' : '\n';
  }

  function normalizeEol(content, targetEol) {
    if (!targetEol) return content;
    if (targetEol === '\r\n') return content.replace(/\r?\n/g, '\r\n');
    if (targetEol === '\n') return content.replace(/\r\n/g, '\n');
    return content;
  }

  async function readPrevForSnapshot(abs, rel, { label = 'File' } = {}) {
    const st = await fs.promises.stat(abs);
    if (st.isDirectory()) return { st, prevBuf: null, snapReason: '' };
    if (st.size <= MAX_SINGLE_SNAPSHOT_BYTES) {
      return { st, prevBuf: await fs.promises.readFile(abs), snapReason: '' };
    }
    return {
      st,
      prevBuf: null,
      snapReason: `${label} ${rel} exceeded ${formatBytesShort(MAX_SINGLE_SNAPSHOT_BYTES)} snapshot limit`
    };
  }

  async function loadGitignoreMatcherAsync(root) {
    let raw = '';
    try { raw = await fs.promises.readFile(path.join(root, '.gitignore'), 'utf8'); } catch { return null; }
    const rules = [];
    for (const rawLine of raw.split(/\r?\n/)) {
      let line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('!')) continue;
      const dirOnly = line.endsWith('/');
      if (dirOnly) line = line.slice(0, -1);
      const anchored = line.startsWith('/');
      if (anchored) line = line.slice(1);
      if (!line) continue;
      const hasSlash = line.includes('/');
      const reSrc = line
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*\//g, '\x00')
        .replace(/\*\*/g, '\x01')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]')
        .replace(/\x00/g, '(?:.+/)?')
        .replace(/\x01/g, '.*');
      const re = (anchored || hasSlash)
        ? new RegExp('^' + reSrc + '(?:/.*)?$')
        : new RegExp('(?:^|/)' + reSrc + '(?:/.*)?$');
      rules.push({ dirOnly, re });
    }
    if (!rules.length) return null;
    return (relPosix, isDir) => {
      const clean = relPosix.replace(/^\/+/, '');
      for (const r of rules) {
        if (r.dirOnly && !isDir) continue;
        if (r.re.test(clean)) return true;
      }
      return false;
    };
  }

  async function walkFiles(dir, state = null, depth = 0, useGitignore = true, signal = null, opts = {}) {
    if (!state) {
      const owning = (typeof pathGuard.rootOf === 'function' ? pathGuard.rootOf(dir) : null);
      const root = owning ? owning.canonicalPath : pathGuard.realpathOrAncestor(getProjectRoot());
      const deadline = opts && Number.isFinite(opts.deadline) ? opts.deadline : Infinity;
      const excludeDir = opts && typeof opts.excludeDir === 'function' ? opts.excludeDir : null;
      state = {
        files: [],
        truncated: false,
        aborted: false,
        timedOut: false,
        deadline,
        excludeDir,
        root,
        ignore: useGitignore ? await loadGitignoreMatcherAsync(root) : null
      };
    }
    if (signal?.aborted) {
      state.aborted = true;
      return state;
    }
    if (state.deadline !== Infinity && Date.now() > state.deadline) {
      state.timedOut = true;
      return state;
    }
    if (depth > MAX_WALK_DEPTH || state.files.length >= MAX_WALK_FILES) {
      state.truncated = true;
      return state;
    }
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return state; }
    for (const e of entries) {
      if (signal?.aborted) { state.aborted = true; break; }
      if (state.deadline !== Infinity && Date.now() > state.deadline) { state.timedOut = true; break; }
      if (state.files.length >= MAX_WALK_FILES) { state.truncated = true; break; }
      const isDir = e.isDirectory();
      if (isDir && SKIP_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      let relPosix = null;
      if (state.ignore || (isDir && state.excludeDir)) {
        relPosix = path.relative(state.root, full).split(path.sep).join('/');
      }
      if (state.ignore && relPosix && !relPosix.startsWith('..') && state.ignore(relPosix, isDir)) continue;
      if (isDir && state.excludeDir && state.excludeDir(full, relPosix || e.name, e.name)) continue;
      if (isDir) await walkFiles(full, state, depth + 1, useGitignore, signal);
      else if (e.isFile()) state.files.push(full);
    }
    return state;
  }

  async function listDirectoryTreeAsync(rootDir, maxDepth, maxEntries = MAX_TREE_ENTRIES, opts = {}) {
    const lines = [];
    let count = 0;
    let truncated = false;
    let skippedSecrets = 0;
    const isSensitive = opts && typeof opts.isSensitive === 'function' ? opts.isSensitive : null;
    const skipIgnored = opts?.skipIgnored !== false;
    const walk = async (dir, depth) => {
      let entries;
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
      entries.sort((a, b) => {
        const ad = a.isDirectory() ? 0 : 1;
        const bd = b.isDirectory() ? 0 : 1;
        return ad - bd || a.name.localeCompare(b.name);
      });
      const indent = '  '.repeat(depth);
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (isSensitive && isSensitive(full, e.name)) {
          skippedSecrets++;
          continue;
        }
        if (count >= maxEntries) { truncated = true; return; }
        count++;
        if (e.isDirectory()) {
          if (skipIgnored && SKIP_DIRS.has(e.name)) {
            lines.push(`${indent}${e.name}/ (skipped)`);
            continue;
          }
          lines.push(`${indent}${e.name}/`);
          if (depth + 1 < maxDepth) await walk(full, depth + 1);
        } else {
          let size = 0;
          try { size = (await fs.promises.stat(full)).size; } catch {}
          lines.push(`${indent}${e.name} (${formatBytesShort(size)})`);
        }
      }
    };
    await walk(rootDir, 0);
    if (skippedSecrets > 0) lines.push(`\n[note: skipped ${skippedSecrets} protected secret ${skippedSecrets === 1 ? 'entry' : 'entries'}]`);
    if (truncated) lines.push(`\n[note: output capped at ${maxEntries} entries]`);
    return lines;
  }

  async function detectProjectManifestsAsync(rootDir) {
    const notes = [];
    let pkgScripts = null;
    try {
      const pkg = JSON.parse(await fs.promises.readFile(path.join(rootDir, 'package.json'), 'utf8'));
      const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? Object.keys(pkg.scripts) : [];
      if (scripts.length) pkgScripts = pkg.scripts;
      notes.push(`Node.js (package.json): ${pkg.name || '(unnamed)'}${pkg.version ? '@' + pkg.version : ''}${scripts.length ? ' · Scripts: ' + scripts.join(', ') : ''}`);
    } catch {}
    try {
      const entries = await fs.promises.readdir(rootDir, { withFileTypes: true });
      const names = new Set(entries.filter(e => e.isFile()).map(e => e.name));
      const known = [
        ['pyproject.toml', 'Python (pyproject.toml)'],
        ['Cargo.toml', 'Rust (Cargo.toml)'],
        ['go.mod', 'Go (go.mod)'],
        ['Makefile', 'Makefile'],
        ['pom.xml', 'Java / Maven (pom.xml)'],
        ['build.gradle.kts', 'Gradle (build.gradle.kts)'],
        ['build.gradle', 'Gradle (build.gradle)'],
        ['CMakeLists.txt', 'C/C++ (CMakeLists.txt)']
      ];
      for (const [file, label] of known) {
        if (names.has(file)) notes.push(label);
      }
      const dotnetFiles = [...names].filter(n => /\.(sln|csproj|fsproj)$/i.test(n));
      if (dotnetFiles.length) notes.push(`.NET (${dotnetFiles.slice(0, 4).join(', ')})`);
    } catch {}
    return { notes, pkgScripts };
  }

  async function suggestNearbyFilesAsync(absTarget) {
    try {
      const dir = path.dirname(absTarget);
      const base = path.basename(absTarget).toLowerCase();
      const baseStem = path.parse(base).name;
      const baseExt = path.extname(base);
      const entries = await fs.promises.readdir(dir);
      const protectSecrets = isProtectSecrets();
      const owning = (typeof pathGuard.rootOf === 'function' ? pathGuard.rootOf(absTarget) : null);
      const root = owning ? owning.canonicalPath : pathGuard.realpathOrAncestor(getProjectRoot());
      const safeEntries = entries.filter(name => {
        if (name.toLowerCase() === '.git') return false;
        if (!protectSecrets) return true;
        const full = path.join(dir, name);
        const relPosix = path.relative(root, full).split(path.sep).join('/');
        if (isSensitiveRelPath(relPosix) || pathGuard.isSensitivePath(full)) return false;
        return true;
      });
      if (!safeEntries.length) return '';
      const scored = safeEntries.map(name => {
        const low = name.toLowerCase();
        const stem = path.parse(low).name;
        let score = 0;
        if (low === base) score += 100;
        if (base.length >= 3 && (low.startsWith(base.slice(0, 3)) || base.startsWith(low.slice(0, 3)))) score += 30;
        if (baseStem && stem && (low.includes(baseStem) || baseStem.includes(stem))) score += 25;
        if (baseExt && path.extname(low) === baseExt) score += 10;
        return { name, score };
      }).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
      const top = scored.slice(0, 5).map(x => x.name);
      const relDir = pathGuard.relOf(dir);
      return ` Nearby files in ${relDir === '.' ? '.' : relDir + '/'}: ${top.join(', ')}`;
    } catch {
      return '';
    }
  }

  function getExtraRootsForRedaction() {
    const raw = (typeof getExtraRoots === 'function' ? getExtraRoots() : []) || [];
    return raw.map(r => {
      if (!r || !r.alias || !r.path) return null;
      let canonicalPath = r.path;
      try { canonicalPath = pathGuard.realpathOrAncestor(r.path); } catch {}
      return { alias: r.alias, path: r.path, canonicalPath };
    }).filter(Boolean);
  }

  function resolveWritePath(rawPath, allowShellScope, label = 'path') {
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
      throw codedError('VALIDATION_ERROR', `${label} must be a non-empty string`);
    }
    return pathGuard.resolveForWrite(rawPath, { allowShellScope });
  }

  async function writeFilesAtomically(items, ctx, { mkdir = false, snapReason = '' } = {}) {
    const written = [];
    const snapEntries = [];
    let reason = snapReason || '';
    try {
      for (const item of items) {
        if (mkdir) {
          await fs.promises.mkdir(path.dirname(item.abs), { recursive: true });
        }
        await fs.promises.writeFile(item.abs, item.newBuf);
        written.push(item);
        if (!reason) {
          if (!item.existed || (Buffer.isBuffer(item.prevBuf) && item.prevBuf.length <= MAX_SINGLE_SNAPSHOT_BYTES)) {
            snapEntries.push({
              kind: 'file',
              abs: item.abs,
              rel: item.rel,
              existed: !!item.existed,
              prevBuf: item.prevBuf ?? null,
              postHash: item.postHash || sha256Buf(item.newBuf)
            });
          } else {
            reason = `File ${item.rel} exceeded ${formatBytesShort(MAX_SINGLE_SNAPSHOT_BYTES)} snapshot limit`;
          }
        }
      }
    } catch (err) {
      for (let i = written.length - 1; i >= 0; i--) {
        const w = written[i];
        try {
          if (w.existed && Buffer.isBuffer(w.prevBuf)) {
            await fs.promises.writeFile(w.abs, w.prevBuf);
          } else if (!w.existed) {
            await fs.promises.unlink(w.abs);
          }
        } catch {}
      }
      const failedItem = items[written.length];
      throw wrapFsErr(err, failedItem ? failedItem.rel : '');
    }
    if (ctx?.recordSnapshot) {
      ctx.recordSnapshot(reason ? [] : snapEntries, reason);
    }
  }

  function wrapFsErr(err, relLabel) {
    const projectRoot = getProjectRoot();
    const canonicalRoot = pathGuard.realpathOrAncestor(projectRoot);
    const wrapped = new Error(sanitizeFsError(err, relLabel, projectRoot, canonicalRoot, getExtraRootsForRedaction()));
    if (err && err.code) wrapped.code = err.code;
    return wrapped;
  }

  return {
    MAX_SINGLE_SNAPSHOT_BYTES,
    withFileLock,
    resolveWritePath,
    readPrevForSnapshot,
    writeFilesAtomically,
    detectPreferredEol,
    normalizeEol,
    loadGitignoreMatcherAsync,
    walkFiles,
    listDirectoryTreeAsync,
    detectProjectManifestsAsync,
    suggestNearbyFilesAsync,
    getExtraRootsForRedaction,
    wrapFsErr
  };
}

function resolveSafeRelPathArg(pathGuard, rawPath, fieldName, { forMutation = false } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || /[\r\n\0]/.test(rawPath)) {
    throw new Error(`Invalid ${fieldName}: must be a single-line non-empty relative path`);
  }
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('-')) {
    throw new Error(`Invalid ${fieldName} "${trimmed}": paths must not start with "-"`);
  }
  const abs = pathGuard.resolveInProject(trimmed);
  if (forMutation && typeof pathGuard.assertWritable === 'function') pathGuard.assertWritable(abs);
  pathGuard.assertNotSensitive(abs);
  if (forMutation) pathGuard.assertNotGitInternal(abs);
  const rel = pathGuard.relOf(abs);
  if (rel === '.' || !rel) return '.';
  return rel.startsWith('-') ? `./${rel}` : rel;
}

function resolveToolPathArg(pathGuard, rawPath, fieldName, { baseDir = null, cwd = null, forMutation = false } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || /[\r\n\0]/.test(rawPath)) {
    throw new Error(`Invalid ${fieldName}: must be a single-line non-empty relative path`);
  }
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('-')) {
    throw new Error(`Invalid ${fieldName} "${trimmed}": paths must not start with "-"`);
  }
  let inputForResolve = trimmed;
  let isMountedAlias = false;
  if (trimmed.startsWith('@')) {
    const aliasMatch = trimmed.match(/^@([^\\/]+)(?:[\\/]|$)/);
    const alias = aliasMatch ? aliasMatch[1] : '';
    if (alias) {
      if (typeof pathGuard.hasExtraRootAlias === 'function') {
        isMountedAlias = !!pathGuard.hasExtraRootAlias(alias);
      } else {
        try {
          const probeAbs = pathGuard.resolveInProject('@' + alias);
          const owning = typeof pathGuard.rootOf === 'function' ? pathGuard.rootOf(probeAbs) : null;
          isMountedAlias = !!(owning && !owning.isPrimary);
        } catch (err) {
          if (err && err.code === 'ROOT_UNAVAILABLE') isMountedAlias = true;
        }
      }
    }
  }
  if (baseDir && !isMountedAlias && !path.isAbsolute(trimmed)) {
    inputForResolve = path.resolve(baseDir, trimmed);
  }
  const abs = pathGuard.resolveInProject(inputForResolve, { write: !!forMutation });
  if (forMutation && typeof pathGuard.assertWritable === 'function') pathGuard.assertWritable(abs);
  pathGuard.assertNotSensitive(abs);
  if (forMutation) pathGuard.assertNotGitInternal(abs);
  const displayRel = pathGuard.relOf(abs) || '.';
  let effCwd = cwd || baseDir || '';
  if (!effCwd) {
    try { effCwd = pathGuard.resolveInProject('.'); } catch { effCwd = ''; }
  }
  let cliArg;
  if (effCwd) {
    const effCwdCanon = typeof pathGuard.realpathOrAncestor === 'function' ? pathGuard.realpathOrAncestor(effCwd) : path.resolve(effCwd);
    const relFromCwd = path.relative(effCwdCanon, abs);
    const escapesCwd = relFromCwd === '..' || relFromCwd.startsWith('..' + path.sep) || path.isAbsolute(relFromCwd);
    if (!escapesCwd) {
      if (relFromCwd === '' || relFromCwd === '.') {
        cliArg = '.';
      } else {
        const norm = relFromCwd.split(path.sep).join('/');
        cliArg = norm.startsWith('-') ? `./${norm}` : norm;
      }
    } else {
      cliArg = abs;
    }
  } else {
    cliArg = displayRel.startsWith('@') ? abs : (displayRel.startsWith('-') ? `./${displayRel}` : displayRel);
  }
  return { abs, displayRel, cliArg };
}

module.exports = {
  SKIP_DIRS,
  MAX_WALK_FILES,
  MAX_WALK_DEPTH,
  MAX_READ_BYTES,
  MAX_READ_FILES_BATCH,
  MAX_READ_FILES_TOTAL_BYTES,
  MAX_TREE_ENTRIES,
  NOISY_SEARCH_BASENAMES,
  LOCKFILE_EXCLUDES,
  isNoisySearchFile,
  globToRegExp,
  canonPathKey,
  isBinaryBuffer,
  bufferToUtf8Text,
  readTextFileWithMetaAsync,
  readTextFileAsync,
  pathExists,
  movePathCrossDevice,
  extractFileOutline,
  findOutlineSymbol,
  resolveSafeRelPathArg,
  resolveToolPathArg,
  createFsHelpers
};
