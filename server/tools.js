'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const net = require('net');
const dns = require('dns');
const { spawn, execFile } = require('child_process');
const {
  ScopeError,
  sha256Buf,
  isSensitiveRelPath,
  isPrivateHost,
  buildSafeChildEnv
} = require('./security');
const {
  scopeAllowsRead,
  scopeAllowsWrite,
  scopeAllowsShell
} = require('./oauth');

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.next', '.nuxt', 'dist', 'build', 'out',
  '__pycache__', '.venv', 'venv', 'target', 'vendor', 'coverage',
  '.cache', '.turbo', '.svelte-kit', '.parcel-cache'
]);
const MAX_WALK_FILES = 5000;
const MAX_WALK_DEPTH = 12;
const MAX_READ_BYTES = 10 * 1024 * 1024;
const MAX_READ_FILES_BATCH = 20;
const MAX_READ_FILES_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_TREE_ENTRIES = 500;
const MAX_FINISHED_JOBS = 20;
const MAX_RUNNING_JOBS = 10;

const NOISY_SEARCH_BASENAMES = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'cargo.lock',
  'poetry.lock', 'gemfile.lock', 'composer.lock', 'go.sum'
]);

const LOCKFILE_EXCLUDES = [
  ':!package-lock.json', ':!yarn.lock', ':!pnpm-lock.yaml', ':!Cargo.lock',
  ':!poetry.lock', ':!Gemfile.lock', ':!composer.lock', ':!go.sum',
  ':!*.min.js', ':!*.min.css', ':!*.map'
];

const SHELL_EXEC_TOOLS = new Set(['execute_command', 'start_job', 'stop_job', 'run_preset']);
const SHELL_READ_TOOLS = new Set(['job_status', 'list_jobs']);
const READ_ONLY_TOOLS = new Set([
  'read_file', 'read_files', 'file_outline', 'list_directory', 'search_files',
  'get_file_info', 'find_files', 'job_status', 'list_jobs', 'git_status',
  'git_diff', 'git_log', 'git_show', 'git_branches', 'project_summary',
  'fetch_url', 'get_current_project'
]);
const TOOL_CATEGORIES = ['File Read', 'File Write', 'Git', 'Web', 'Shell'];

const FRIENDLY_TOOL_NAMES = {
  read_file: 'Read Single File',
  read_files: 'Read Multiple Files',
  file_outline: 'File Outline',
  write_file: 'Write Single File',
  write_files: 'Write Multiple Files',
  edit_file: 'Edit File',
  list_directory: 'List Directory',
  search_files: 'Search Files',
  get_file_info: 'Get File Info',
  delete_file: 'Delete File',
  move_file: 'Move / Rename File',
  create_directory: 'Create Directory',
  find_files: 'Find Files by Name',
  execute_command: 'Execute Command',
  start_job: 'Start Background Job',
  job_status: 'Check Job Status',
  stop_job: 'Stop Background Job',
  list_jobs: 'List Background Jobs',
  git_status: 'Git Status',
  git_diff: 'Git Diff',
  git_log: 'Git Commit Log',
  git_show: 'Show Git Commit',
  git_branches: 'List Git Branches',
  fetch_url: 'Fetch URL',
  run_preset: 'Run Allowlisted Preset',
  get_current_project: 'Get Current Project',
  set_project: 'Set Project',
  project_summary: 'Project Summary'
};

const TOOL_SUMMARIES = {
  read_file: 'Read a UTF-8 text file or a specific 1-based line slice with line numbers.',
  read_files: 'Batch-read up to 20 files or targeted line ranges in a single call.',
  file_outline: 'Extract functions, classes, exports, or headings with line numbers.',
  write_file: 'Create or overwrite a single text file inside the project folder.',
  write_files: 'Create or overwrite multiple text files atomically in one call.',
  edit_file: 'Apply search/replace or line-range edits (with optional batch edits).',
  list_directory: 'List files and subdirectories in a folder with compact sizes.',
  search_files: 'Search file contents across the project with optional regex and filters.',
  get_file_info: 'Get size, file/directory type, and timestamps for a path.',
  delete_file: 'Delete a single file inside the project folder (reversible via Undo).',
  move_file: 'Move or rename a file or folder inside the project directory.',
  create_directory: 'Create a folder and any missing parent directories.',
  find_files: 'Find files by filename or wildcard path pattern.',
  execute_command: 'Run a shell command inside the project folder (requires Shell ON).',
  start_job: 'Start a long-running background shell command and return a job id.',
  job_status: 'Check a background job status and view its recent output.',
  stop_job: 'Stop a running background job by job id.',
  list_jobs: 'List active and recent background jobs.',
  git_status: 'Show short git working tree status and current branch.',
  git_diff: 'Show git diff for the workspace or a path (supports staged & stat-only).',
  git_log: 'Show recent git commits with branch decorations.',
  git_show: 'Show a git commit message and diffstat (or full patch).',
  git_branches: 'List local and remote git branches.',
  fetch_url: 'Fetch a public HTTPS URL and extract readable text or raw content.',
  run_preset: 'Run a human-allowlisted preset command from ~/.easy-mcp/config.json.',
  get_current_project: 'Return the active project workspace folder path.',
  set_project: 'Switch the active project folder (available only when jail is off).',
  project_summary: 'Get a one-shot overview: file counts, stack manifests, tree, and git status.'
};

function isToolAllowedByScope(tool, scopeSet) {
  if (!scopeSet) return true;
  if (SHELL_EXEC_TOOLS.has(tool.name)) return scopeAllowsShell(scopeSet);
  if (SHELL_READ_TOOLS.has(tool.name)) return scopeAllowsRead(scopeSet) || scopeAllowsShell(scopeSet);
  if (READ_ONLY_TOOLS.has(tool.name)) return scopeAllowsRead(scopeSet);
  return scopeAllowsWrite(scopeSet);
}

function requiredScopeForTool(tool) {
  if (SHELL_EXEC_TOOLS.has(tool.name)) return 'mcp:shell';
  if (READ_ONLY_TOOLS.has(tool.name)) return 'mcp:read';
  return 'mcp:write';
}

function formatBytesShort(n) {
  const b = Number(n) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

function isNoisySearchFile(rel) {
  const low = String(rel || '').toLowerCase();
  const base = path.posix.basename(low.replace(/\\/g, '/'));
  if (NOISY_SEARCH_BASENAMES.has(base)) return true;
  if (base.endsWith('.min.js') || base.endsWith('.min.css') || base.endsWith('.map') || base.endsWith('.bundle.js')) return true;
  return false;
}

/**
 * Parses `git ... --name-status -z` output and returns any unique touched
 * file paths (including rename/copy source and destination) matching Secret Guard.
 */
function findSensitiveGitPaths(nameStatusOutput) {
  const tokens = String(nameStatusOutput || '').split('\0');
  const sensitive = new Set();
  for (let i = 0; i < tokens.length; i++) {
    let tok = tokens[i];
    if (!tok) continue;
    if (tok.includes('\n')) tok = tok.split(/\r?\n/).pop();
    tok = tok.trim();
    if (!tok) continue;
    if (/^[RC]\d*$/.test(tok)) {
      const p1 = tokens[++i] || '';
      const p2 = tokens[++i] || '';
      if (p1 && isSensitiveRelPath(p1)) sensitive.add(p1);
      if (p2 && isSensitiveRelPath(p2)) sensitive.add(p2);
    } else if (/^[MADTUX]\d*$/.test(tok)) {
      const p = tokens[++i] || '';
      if (p && isSensitiveRelPath(p)) sensitive.add(p);
    }
  }
  return [...sensitive];
}

function unquoteGitPath(raw) {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  return raw.slice(1, -1).replace(/\\(.)/g, '$1');
}

function parseDiffGitPaths(headerLine) {
  const rest = headerLine.slice('diff --git '.length);
  const quoted = rest.match(/^"a\/((?:[^"\\]|\\.)+)"\s+"b\/((?:[^"\\]|\\.)+)"$/);
  if (quoted) {
    return [unquoteGitPath('"' + quoted[1] + '"'), unquoteGitPath('"' + quoted[2] + '"')];
  }
  const plain = rest.match(/^a\/(.+?)\s+b\/(.+)$/);
  if (plain) return [plain[1], plain[2]];
  return [];
}

/**
 * Defense-in-depth redactor that removes any `diff --git` patch section touching
 * a Secret-Guard-protected file path.
 */
function redactSensitiveDiffOutput(diffText, extraPaths = []) {
  const extraSet = new Set(extraPaths);
  const lines = String(diffText || '').split('\n');
  const out = [];
  let skipping = false;
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const paths = parseDiffGitPaths(line);
      skipping = paths.some(p => extraSet.has(p) || isSensitiveRelPath(p));
    }
    if (!skipping) out.push(line);
  }
  return out.join('\n').trim();
}

function extractRevPathSpec(rev) {
  const s = String(rev || '');
  const stageMatch = s.match(/^:[0-3]:(.*)$/);
  if (stageMatch) return { hasExplicitPath: true, rawPath: stageMatch[1] };
  // `:/msg` is git commit-message search syntax, not `<rev>:<path>`
  if (s.startsWith(':/')) return { hasExplicitPath: false, rawPath: '' };
  const colonIdx = s.indexOf(':');
  if (colonIdx >= 0) {
    return { hasExplicitPath: true, rawPath: s.slice(colonIdx + 1) };
  }
  return { hasExplicitPath: false, rawPath: '' };
}

function stripAnsi(str) {
  return String(str ?? '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

function sliceHeadTail(str, headChars = 3000, tailChars = 12000) {
  const clean = stripAnsi(str);
  if (clean.length <= headChars + tailChars + 200) return clean;
  const omitted = clean.slice(headChars, clean.length - tailChars);
  const omittedLines = omitted.split('\n').length;
  return `${clean.slice(0, headChars)}\n\n[... omitted ${omitted.length.toLocaleString('en-US')} chars (${omittedLines.toLocaleString('en-US')} lines) ...]\n\n${clean.slice(clean.length - tailChars)}`;
}

function decodeHtmlEntities(str) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', copy: '©' };
  return String(str).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code) => {
    const low = code.toLowerCase();
    if (named[low] !== undefined) return named[low];
    if (low.startsWith('#x')) {
      const n = parseInt(low.slice(2), 16);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    if (low.startsWith('#')) {
      const n = parseInt(low.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return m;
  });
}

function htmlToReadableText(html) {
  let s = String(html ?? '');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<(script|style|svg|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, '\n');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer|nav|main|aside|blockquote|pre|dt|dd|table)>/gi, '\n');
  s = s.replace(/<(li|h[1-6]|p|div|tr)\b[^>]*>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');
  s = decodeHtmlEntities(s);
  const lines = s.split(/\r?\n/).map(l => l.replace(/[ \t]+/g, ' ').trim());
  const out = [];
  let blankRun = 0;
  for (const l of lines) {
    if (!l) {
      blankRun++;
      if (blankRun <= 2) out.push('');
    } else {
      blankRun = 0;
      out.push(l);
    }
  }
  return out.join('\n').trim();
}

function globToRegExp(pattern) {
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp('^' + escaped + '$', 'i');
}

function countLineDiff(oldStr, newStr) {
  const normOld = oldStr == null ? '' : String(oldStr).replace(/\r\n/g, '\n');
  const normNew = newStr == null ? '' : String(newStr).replace(/\r\n/g, '\n');
  const a = normOld === '' ? [] : normOld.split('\n');
  const b = normNew === '' ? [] : normNew.split('\n');
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < (a.length - prefix) && suffix < (b.length - prefix) && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
    suffix++;
  }
  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  if (midA.length === 0) return { addedLines: midB.length, removedLines: 0 };
  if (midB.length === 0) return { addedLines: 0, removedLines: midA.length };
  if (midA.length * midB.length <= 160000) {
    const m = midA.length;
    const n = midB.length;
    let prev = new Int32Array(n + 1);
    let curr = new Int32Array(n + 1);
    for (let i = m - 1; i >= 0; i--) {
      curr.fill(0);
      for (let j = n - 1; j >= 0; j--) {
        curr[j] = midA[i] === midB[j] ? prev[j + 1] + 1 : (prev[j] >= curr[j + 1] ? prev[j] : curr[j + 1]);
      }
      const tmp = prev;
      prev = curr;
      curr = tmp;
    }
    const lcs = prev[0];
    return { addedLines: n - lcs, removedLines: m - lcs };
  }
  return { addedLines: midB.length, removedLines: midA.length };
}

function validateSchemaValue(value, schema, fieldPath = 'arguments') {
  if (!schema || typeof schema !== 'object') return;
  const t = schema.type;
  if (t === 'string') {
    if (typeof value !== 'string') throw new Error(`Invalid ${fieldPath}: expected string`);
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      throw new Error(`Invalid ${fieldPath}: must be at least ${schema.minLength} character(s)`);
    }
    return;
  }
  if (t === 'number' || t === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`Invalid ${fieldPath}: expected ${t}`);
    }
    if (t === 'integer' && !Number.isInteger(value)) {
      throw new Error(`Invalid ${fieldPath}: expected integer`);
    }
    if (schema.minimum !== undefined && value < schema.minimum) {
      throw new Error(`Invalid ${fieldPath}: must be >= ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      throw new Error(`Invalid ${fieldPath}: must be <= ${schema.maximum}`);
    }
    return;
  }
  if (t === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(`Invalid ${fieldPath}: expected boolean`);
    return;
  }
  if (t === 'array') {
    if (!Array.isArray(value)) throw new Error(`Invalid ${fieldPath}: expected array`);
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      throw new Error(`Invalid ${fieldPath}: expected at least ${schema.minItems} item(s)`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      throw new Error(`Invalid ${fieldPath}: expected at most ${schema.maxItems} item(s)`);
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        validateSchemaValue(value[i], schema.items, `${fieldPath}[${i}]`);
      }
    }
    return;
  }
  if (t === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`Invalid ${fieldPath}: expected object`);
    }
    const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : null;
    if (props) {
      for (const k of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(props, k) && value[k] !== undefined) {
          throw new Error(`Unexpected argument "${k}" in ${fieldPath}`);
        }
      }
    }
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (value[reqKey] === undefined || value[reqKey] === null) {
          throw new Error(`Missing required argument: ${reqKey}`);
        }
      }
    }
    if (props) {
      for (const [k, propSchema] of Object.entries(props)) {
        if (value[k] !== undefined) {
          validateSchemaValue(value[k], propSchema, fieldPath === 'arguments' ? k : `${fieldPath}.${k}`);
        }
      }
    }
  }
}

function escapeRegExpStr(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function redactProjectRoot(msg, projectRoot, canonicalRoot) {
  let out = String(msg ?? '');
  const roots = new Set();
  for (const r of [projectRoot, canonicalRoot]) {
    if (!r) continue;
    roots.add(String(r));
    roots.add(String(r).replace(/\\/g, '/'));
    roots.add(String(r).replace(/\//g, '\\'));
  }
  const sorted = [...roots].filter(Boolean).sort((a, b) => b.length - a.length);
  const flags = process.platform === 'win32' ? 'gi' : 'g';
  for (const r of sorted) {
    const withSepRe = new RegExp(escapeRegExpStr(r) + '[\\\\/]+', flags);
    out = out.replace(withSepRe, '');
    const bareRe = new RegExp(escapeRegExpStr(r), flags);
    out = out.replace(bareRe, '.');
  }
  return out;
}

function sanitizeFsError(err, relLabel, projectRoot, canonicalRoot) {
  const code = err && err.code;
  const label = relLabel || '.';
  if (code === 'ENOENT') return `Not found: ${label}`;
  if (code === 'EISDIR') return `Path is a directory, not a file: ${label}`;
  if (code === 'ENOTDIR') return `Not a directory: ${label}`;
  if (code === 'EEXIST') return `Already exists: ${label}`;
  if (code === 'EACCES' || code === 'EPERM') return `Permission denied: ${label}`;
  return redactProjectRoot(err && err.message ? err.message : String(err), projectRoot, canonicalRoot);
}

function bufferToUtf8Text(buf) {
  if (buf.subarray(0, 8192).includes(0)) throw new Error('Binary file, cannot read as text');
  return buf.toString('utf8');
}

async function readTextFileAsync(abs, maxBytes = MAX_READ_BYTES) {
  const st = await fs.promises.stat(abs);
  if (st.isDirectory()) {
    const err = new Error('Path is a directory, not a file');
    err.code = 'EISDIR';
    throw err;
  }
  if (st.size > maxBytes) {
    throw new Error(`File too large to read as text (${(st.size / 1048576).toFixed(1)} MB)`);
  }
  return bufferToUtf8Text(await fs.promises.readFile(abs));
}

async function pathExists(p) {
  try {
    await fs.promises.access(p);
    return true;
  } catch {
    return false;
  }
}

function fetchUrl(url, hops = 0, maxDownloadBytes = 500000) {
  return new Promise((resolve, reject) => {
    if (!/^https:\/\//.test(url)) return reject(new Error('Only https:// URLs are allowed'));
    let parsedUrl;
    try { parsedUrl = new URL(url); } catch { return reject(new Error('Invalid URL')); }
    if (parsedUrl.username || parsedUrl.password) {
      return reject(new Error('Blocked: URLs with embedded credentials (username/password) are not allowed'));
    }
    const cleanUrl = parsedUrl.toString();
    const host = parsedUrl.hostname.replace(/^\[|\]$/g, '');
    if (isPrivateHost(host)) return reject(new Error('Blocked: private/loopback addresses are not allowed'));
    if (hops > 5) return reject(new Error('Too many redirects (limit 5)'));

    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(value);
    };

    const resolveTarget = net.isIP(host)
      ? Promise.resolve([{ address: host, family: net.isIP(host) }])
      : dns.promises.lookup(host, { all: true });

    resolveTarget.then(addrs => {
      if (!addrs || !addrs.length) return finish(new Error('DNS lookup returned no addresses'));
      if (addrs.some(a => isPrivateHost(a.address))) {
        return finish(new Error('Blocked: host resolves to a private/loopback address'));
      }
      const pinned = addrs[0];
      const pinnedLookup = (_hostname, options, cb) => {
        if (typeof options === 'function') return options(null, pinned.address, pinned.family);
        if (options && options.all) return cb(null, [{ address: pinned.address, family: pinned.family }]);
        return cb(null, pinned.address, pinned.family);
      };
      const req = https.get(cleanUrl, { headers: { 'User-Agent': 'easy-mcp' }, timeout: 20000, lookup: pinnedLookup }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          let nextUrlObj;
          try { nextUrlObj = new URL(res.headers.location, cleanUrl); }
          catch { return finish(new Error('Invalid redirect URL')); }
          if (nextUrlObj.username || nextUrlObj.password) {
            return finish(new Error('Blocked: redirect target contains embedded credentials'));
          }
          return fetchUrl(nextUrlObj.toString(), hops + 1, maxDownloadBytes).then(v => finish(null, v), e => finish(e));
        }
        const statusCode = res.statusCode || 0;
        const contentType = String(res.headers['content-type'] || '').split(';')[0].trim();
        let body = '';
        res.setEncoding('utf8');
        res.on('data', d => {
          body += d;
          if (body.length >= maxDownloadBytes) {
            const clipped = body.slice(0, maxDownloadBytes);
            res.destroy();
            finish(null, { statusCode, contentType, finalUrl: cleanUrl, body: clipped });
          }
        });
        res.on('end', () => finish(null, { statusCode, contentType, finalUrl: cleanUrl, body: body.slice(0, maxDownloadBytes) }));
        res.on('error', err => finish(err));
      });
      req.on('timeout', () => { req.destroy(); finish(new Error('Request timed out')); });
      req.on('error', err => finish(err));
    }).catch(err => finish(new Error(`DNS lookup failed: ${err.message}`)));
  });
}

function extractFileOutline(text, absPath) {
  const ext = path.extname(absPath).toLowerCase();
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const symbols = [];
  const MAX_SYMBOLS = 200;
  const MAX_OUTLINE_CHARS = 15000;
  let chars = 0;
  let truncated = false;
  const push = (lineNum, label) => {
    if (symbols.length >= MAX_SYMBOLS || chars >= MAX_OUTLINE_CHARS) {
      truncated = true;
      return false;
    }
    const clean = label.trim().replace(/\s+/g, ' ').slice(0, 140);
    const entry = `${lineNum}: ${clean}`;
    symbols.push(entry);
    chars += entry.length + 1;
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
  } else if (ext === '.py') {
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/^\s*(?:async\s+def|def|class)\s+[A-Za-z_]\w*/.test(l)) {
        if (!push(i + 1, l.replace(/:\s*$/, ''))) break;
      }
    }
  } else if (ext === '.go') {
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/^\s*(?:func\s+|type\s+[A-Za-z_]\w*\s+(?:struct|interface)\b)/.test(l)) {
        if (!push(i + 1, l.replace(/\s*\{\s*$/, ''))) break;
      }
    }
  } else if (ext === '.rs') {
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|impl|mod)\b/.test(l)) {
        if (!push(i + 1, l.replace(/\s*\{\s*$/, ''))) break;
      }
    }
  } else if (['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs'].includes(ext)) {
    const jsSkip = new Set(['if', 'for', 'while', 'switch', 'catch', 'else', 'return', 'new', 'throw', 'await']);
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      const trimmed = l.trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
      let matched = false;
      if (/^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?\s+[A-Za-z_$][\w$]*|class\s+[A-Za-z_$][\w$]*|interface\s+[A-Za-z_$][\w$]*|type\s+[A-Za-z_$][\w$]*\s*=|enum\s+[A-Za-z_$][\w$]*)/.test(trimmed)) {
        matched = true;
      } else if (/^(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.test(l)) {
        matched = true;
      } else if (/^export\s+(?:const|let|var)\s+[A-Za-z_$][\w$]*/.test(trimmed)) {
        matched = true;
      } else if (/^(?:  |\t)(?:public|private|protected|static|readonly|async|get|set|\s)*([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*(?::[^{;]+)?\{/.test(l)) {
        const m = l.match(/([A-Za-z_$][\w$]*)\s*\(/);
        if (m && !jsSkip.has(m[1])) matched = true;
      }
      if (matched) {
        if (!push(i + 1, trimmed.replace(/\s*\{\s*$/, ''))) break;
      }
    }
  } else {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (/^(?:export\s+)?(?:public\s+|private\s+|protected\s+)?(?:static\s+)?(?:async\s+)?(?:class|function|def|func|fn|struct|interface|enum|trait|module)\s+[A-Za-z_$][\w$]*/.test(trimmed)) {
        if (!push(i + 1, trimmed.replace(/\s*\{\s*$/, ''))) break;
      }
    }
  }
  return { symbols, truncated, totalLines: lines.length };
}

function lineSpanAt(text, index, length) {
  const startLine = text.slice(0, index).split('\n').length;
  const spanLines = text.slice(index, index + length).split('\n').length;
  return { startLine, endLine: startLine + spanLines - 1 };
}

function findAllOccurrences(haystack, needle) {
  const positions = [];
  let idx = haystack.indexOf(needle);
  while (idx >= 0) {
    positions.push(idx);
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return positions;
}

function findClosestRegion(normText, normOld) {
  const fileLines = normText.split('\n');
  if (!fileLines.length || (fileLines.length === 1 && fileLines[0] === '')) return null;
  const oldLines = normOld.split('\n');
  const trimmedOldSet = new Set(oldLines.map(l => l.trim()).filter(Boolean));
  const trimmedOldArr = [...trimmedOldSet];
  const tokens = new Set((normOld.match(/[A-Za-z0-9_$-]{3,}/g) || []).map(t => t.toLowerCase()));
  if (!trimmedOldArr.length && !tokens.size) return null;

  const scores = new Float64Array(fileLines.length);
  for (let i = 0; i < fileLines.length; i++) {
    const trimmed = fileLines[i].trim();
    if (!trimmed) continue;
    let s = 0;
    if (trimmedOldSet.has(trimmed)) s += 12;
    else {
      for (const ol of trimmedOldArr) {
        if (ol.length >= 4 && (trimmed.includes(ol) || ol.includes(trimmed))) {
          s += 6;
          break;
        }
      }
    }
    if (tokens.size) {
      const lineToks = trimmed.match(/[A-Za-z0-9_$-]{3,}/g) || [];
      let hits = 0;
      for (const t of lineToks) {
        if (tokens.has(t.toLowerCase())) hits++;
      }
      s += Math.min(hits, 6);
    }
    scores[i] = s;
  }

  const winSize = Math.min(fileLines.length, Math.max(Math.min(oldLines.length + 4, 14), 6));
  let curSum = 0;
  for (let i = 0; i < winSize; i++) curSum += scores[i];
  let bestSum = curSum;
  let bestStart = 0;
  for (let i = winSize; i < fileLines.length; i++) {
    curSum += scores[i] - scores[i - winSize];
    if (curSum > bestSum) {
      bestSum = curSum;
      bestStart = i - winSize + 1;
    }
  }
  if (bestSum <= 0) return null;
  const startLine = bestStart + 1;
  const endLine = Math.min(fileLines.length, bestStart + winSize);
  const snippet = fileLines
    .slice(bestStart, endLine)
    .map((l, idx) => `  ${String(startLine + idx).padStart(4)} | ${l.length > 160 ? l.slice(0, 157) + '...' : l}`)
    .join('\n');
  return { startLine, endLine, snippet };
}

const MAX_EDIT_DIFF_CHARS = 16000;
function buildDiffTextMeta(removedStr, insertedStr, occurrences = 1) {
  const rem = String(removedStr ?? '');
  const ins = String(insertedStr ?? '');
  const diff = countLineDiff(rem, ins);
  const mult = Math.max(1, Number(occurrences) || 1);
  return {
    removedText: rem.slice(0, MAX_EDIT_DIFF_CHARS),
    insertedText: ins.slice(0, MAX_EDIT_DIFF_CHARS),
    removedTruncated: rem.length > MAX_EDIT_DIFF_CHARS,
    insertedTruncated: ins.length > MAX_EDIT_DIFF_CHARS,
    addedLines: diff.addedLines * mult,
    removedLines: diff.removedLines * mult
  };
}

function applySingleEdit(text, o, n, replaceAll, prefix, relPath) {
  const hadCrlf = /\r\n/.test(text);

  // Pass 1: Exact match
  const exactPos = findAllOccurrences(text, o);
  if (exactPos.length > 0) {
    if (!replaceAll && exactPos.length > 1) {
      const lines = exactPos.map(pos => text.slice(0, pos).split('\n').length);
      throw new Error(`${prefix}old_text matched ${lines.length} times in ${relPath} (lines ${lines.join(', ')}). Include 2–3 surrounding lines so the match is unique, or pass replace_all: true.`);
    }
    const { startLine, endLine } = lineSpanAt(text, exactPos[0], o.length);
    const updated = replaceAll ? text.split(o).join(n) : (text.slice(0, exactPos[0]) + n + text.slice(exactPos[0] + o.length));
    return {
      text: updated,
      info: {
        startLine, endLine, oldLines: o.split('\n').length, newLines: n.split('\n').length,
        occurrences: exactPos.length, mode: 'exact',
        ...buildDiffTextMeta(o, n, exactPos.length)
      }
    };
  }

  // Pass 2: Line-ending normalization (\r\n vs \n)
  const normText = text.replace(/\r\n/g, '\n');
  const normOld = o.replace(/\r\n/g, '\n');
  const normNew = n.replace(/\r\n/g, '\n');
  const normPos = findAllOccurrences(normText, normOld);
  if (normPos.length > 0) {
    if (!replaceAll && normPos.length > 1) {
      const lines = normPos.map(pos => normText.slice(0, pos).split('\n').length);
      throw new Error(`${prefix}old_text matched ${lines.length} times in ${relPath} (lines ${lines.join(', ')}). Include 2–3 surrounding lines so the match is unique, or pass replace_all: true.`);
    }
    const { startLine, endLine } = lineSpanAt(normText, normPos[0], normOld.length);
    let updated = replaceAll ? normText.split(normOld).join(normNew) : (normText.slice(0, normPos[0]) + normNew + normText.slice(normPos[0] + normOld.length));
    if (hadCrlf) updated = updated.replace(/\n/g, '\r\n');
    return {
      text: updated,
      info: {
        startLine, endLine, oldLines: normOld.split('\n').length, newLines: normNew.split('\n').length,
        occurrences: normPos.length, mode: 'eol-normalized',
        ...buildDiffTextMeta(normOld, normNew, normPos.length)
      }
    };
  }

  // Pass 3: Trailing-whitespace tolerance (line-by-line trimEnd)
  const fileLines = normText.split('\n');
  const oldLines = normOld.split('\n');
  const trimmedFileLines = fileLines.map(l => l.replace(/[ \t]+$/g, ''));
  const trimmedOldLines = oldLines.map(l => l.replace(/[ \t]+$/g, ''));
  const matchedStarts = [];
  if (trimmedOldLines.length > 0 && trimmedOldLines.length <= trimmedFileLines.length) {
    for (let i = 0; i <= trimmedFileLines.length - trimmedOldLines.length; i++) {
      let ok = true;
      for (let j = 0; j < trimmedOldLines.length; j++) {
        if (trimmedFileLines[i + j] !== trimmedOldLines[j]) { ok = false; break; }
      }
      if (ok) {
        matchedStarts.push(i);
        i += trimmedOldLines.length - 1;
      }
    }
  }
  if (matchedStarts.length > 0) {
    if (!replaceAll && matchedStarts.length > 1) {
      const lines = matchedStarts.map(idx => idx + 1);
      throw new Error(`${prefix}old_text matched ${lines.length} times in ${relPath} (lines ${lines.join(', ')}). Include 2–3 surrounding lines so the match is unique, or pass replace_all: true.`);
    }
    const newLinesArr = normNew.split('\n');
    const outLines = [];
    let cursor = 0;
    for (const st of matchedStarts) {
      outLines.push(...fileLines.slice(cursor, st), ...newLinesArr);
      cursor = st + trimmedOldLines.length;
    }
    outLines.push(...fileLines.slice(cursor));
    let updated = outLines.join('\n');
    if (hadCrlf) updated = updated.replace(/\n/g, '\r\n');
    return {
      text: updated,
      info: {
        startLine: matchedStarts[0] + 1,
        endLine: matchedStarts[0] + trimmedOldLines.length,
        oldLines: trimmedOldLines.length,
        newLines: newLinesArr.length,
        occurrences: matchedStarts.length,
        mode: 'trailing-ws-trimmed',
        ...buildDiffTextMeta(
          fileLines.slice(matchedStarts[0], matchedStarts[0] + trimmedOldLines.length).join('\n'),
          normNew,
          matchedStarts.length
        )
      }
    };
  }

  const closest = findClosestRegion(normText, normOld);
  if (closest) {
    throw new Error(
      `${prefix}old_text not found in ${relPath} (${fileLines.length} lines). Closest region on disk (lines ${closest.startLine}–${closest.endLine}):\n` +
      `${closest.snippet}\n` +
      `Hint: The file may have changed or never been written. Call read_file to inspect the current content, or retry edit_file using the exact lines above.`
    );
  }
  throw new Error(
    `${prefix}old_text not found in ${relPath} (${fileLines.length} lines).\n` +
    `Hint: The file may have changed or never been written. Call read_file to inspect the current content before retrying edit_file.`
  );
}

function formatLineContext(lines, startLine, endLine) {
  const from = Math.max(1, startLine - 2);
  const to = Math.min(lines.length, endLine + 2);
  const out = [];
  for (let ln = from; ln <= to; ln++) {
    out.push(`${ln}|${lines[ln - 1]}`);
  }
  return out.join('\n');
}

function parseLineRangeItem(lines, item, prefix, relPath) {
  const total = lines.length;
  const hasInsertAfter = item.insert_after_line !== undefined && item.insert_after_line !== null;
  const hasStart = item.start_line !== undefined && item.start_line !== null;
  if (!hasInsertAfter && !hasStart) {
    throw new Error(`${prefix}Provide either old_text + new_text (search/replace mode) OR start_line[/end_line] or insert_after_line + new_text (line-range mode).`);
  }
  if (typeof item.new_text !== 'string') {
    throw new Error(`${prefix}new_text must be a string`);
  }
  const expectedStart = item.expected_start !== undefined && item.expected_start !== null ? String(item.expected_start).trim() : '';
  const expectedEnd = item.expected_end !== undefined && item.expected_end !== null ? String(item.expected_end).trim() : '';

  if (hasInsertAfter) {
    const after = Math.floor(Number(item.insert_after_line));
    if (!Number.isFinite(after) || after < 0 || after > total) {
      throw new Error(`${prefix}insert_after_line (${item.insert_after_line}) is out of bounds for ${relPath} (0..${total}).`);
    }
    if (expectedStart) {
      if (after === 0) {
        const firstLine = lines[0] ?? '';
        if (firstLine.trim() !== expectedStart && !firstLine.trim().includes(expectedStart)) {
          throw new Error(`${prefix}expected_start mismatch at top of ${relPath}:\nExpected: ${expectedStart}\nActual:\n${formatLineContext(lines, 1, 2)}`);
        }
      } else {
        const anchor = lines[after - 1] ?? '';
        if (anchor.trim() !== expectedStart && !anchor.trim().includes(expectedStart)) {
          throw new Error(`${prefix}expected_start mismatch at line ${after} of ${relPath}:\nExpected: ${expectedStart}\nActual context:\n${formatLineContext(lines, after, after)}`);
        }
      }
    }
    return {
      mode: 'insert-after',
      afterLine: after,
      spliceIndex: after,
      deleteCount: 0,
      rangeStart: after,
      rangeEnd: after,
      sortKey: after + 0.5,
      newText: item.new_text
    };
  }

  const start = Math.floor(Number(item.start_line));
  const end = (item.end_line !== undefined && item.end_line !== null) ? Math.floor(Number(item.end_line)) : start;
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    throw new Error(`${prefix}start_line and end_line must be integers`);
  }
  if (end === start - 1) {
    if (start < 1 || start > total + 1) {
      throw new Error(`${prefix}start_line (${start}) is out of bounds for ${relPath} (1..${total + 1}).`);
    }
    const after = start - 1;
    if (expectedStart && after > 0) {
      const anchor = lines[after - 1] ?? '';
      if (anchor.trim() !== expectedStart && !anchor.trim().includes(expectedStart)) {
        throw new Error(`${prefix}expected_start mismatch at line ${after} of ${relPath}:\nExpected: ${expectedStart}\nActual context:\n${formatLineContext(lines, after, after)}`);
      }
    }
    return {
      mode: 'insert-after',
      afterLine: after,
      spliceIndex: after,
      deleteCount: 0,
      rangeStart: after,
      rangeEnd: after,
      sortKey: after + 0.5,
      newText: item.new_text
    };
  }
  if (start < 1 || end < start || end > total) {
    throw new Error(`${prefix}Line range ${start}..${end} is out of bounds for ${relPath} (1..${total}).`);
  }
  if (expectedStart) {
    const actualStart = lines[start - 1] ?? '';
    if (actualStart.trim() !== expectedStart && !actualStart.trim().includes(expectedStart)) {
      throw new Error(`${prefix}expected_start mismatch at line ${start} of ${relPath}:\nExpected: ${expectedStart}\nActual context:\n${formatLineContext(lines, start, end)}`);
    }
  }
  if (expectedEnd) {
    const actualEnd = lines[end - 1] ?? '';
    if (actualEnd.trim() !== expectedEnd && !actualEnd.trim().includes(expectedEnd)) {
      throw new Error(`${prefix}expected_end mismatch at line ${end} of ${relPath}:\nExpected: ${expectedEnd}\nActual context:\n${formatLineContext(lines, start, end)}`);
    }
  }
  return {
    mode: 'line-range',
    startLine: start,
    endLine: end,
    spliceIndex: start - 1,
    deleteCount: end - start + 1,
    rangeStart: start,
    rangeEnd: end,
    sortKey: start,
    newText: item.new_text
  };
}

function applyParsedLineEdit(lines, spec) {
  const normNew = spec.newText.replace(/\r\n/g, '\n');
  const removedSlice = lines.slice(spec.spliceIndex, spec.spliceIndex + spec.deleteCount);
  const insertLines = (spec.mode === 'line-range' && normNew === '') ? [] : normNew.split('\n');
  const nextLines = [...lines.slice(0, spec.spliceIndex), ...insertLines, ...lines.slice(spec.spliceIndex + spec.deleteCount)];
  return {
    lines: nextLines,
    info: {
      startLine: spec.mode === 'insert-after' ? spec.afterLine + 1 : spec.startLine,
      endLine: spec.mode === 'insert-after' ? spec.afterLine + insertLines.length : spec.endLine,
      afterLine: spec.mode === 'insert-after' ? spec.afterLine : undefined,
      oldLines: spec.deleteCount,
      newLines: insertLines.length,
      occurrences: 1,
      mode: spec.mode,
      ...buildDiffTextMeta(removedSlice.join('\n'), insertLines.join('\n'))
    }
  };
}

function applyLineRangeEdit(text, item, prefix, relPath) {
  const hadCrlf = /\r\n/.test(text);
  const normText = text.replace(/\r\n/g, '\n');
  const lines = normText.split('\n');
  const spec = parseLineRangeItem(lines, item, prefix, relPath);
  const res = applyParsedLineEdit(lines, spec);
  let updated = res.lines.join('\n');
  if (hadCrlf) updated = updated.replace(/\n/g, '\r\n');
  return { text: updated, info: res.info };
}

function formatCallSummary(tool, toolArgs, meta) {
  const a = (toolArgs && typeof toolArgs === 'object') ? toolArgs : {};
  const m = (meta && typeof meta === 'object') ? meta : {};
  const isDot = (v) => {
    const s = String(v || '').trim();
    return !s || s === '.' || s === './';
  };
  switch (tool) {
    case 'read_file': {
      const p = m.path || a.path || '(unknown)';
      const hasRange = (m.startLine != null && m.endLine != null && (m.ranged || a.start_line != null || a.end_line != null))
        || (a.start_line != null || a.end_line != null);
      if (hasRange) {
        const s = m.startLine ?? a.start_line ?? 1;
        const e = m.endLine ?? a.end_line ?? m.totalLines ?? 'end';
        return `Read ${p} #${s} - #${e}`;
      }
      return `Read ${p}`;
    }
    case 'read_files': {
      const items = Array.isArray(m.files) && m.files.length
        ? m.files
        : (Array.isArray(m.paths) && m.paths.length
          ? m.paths.map(p => ({ path: p }))
          : (Array.isArray(a.ranges)
            ? a.ranges.map(r => ({ path: r?.path, startLine: r?.start_line, endLine: r?.end_line, ranged: r?.start_line != null || r?.end_line != null })).filter(x => x.path)
            : (Array.isArray(a.paths) ? a.paths.map(p => ({ path: p })) : [])));
      const parts = items.slice(0, 3).map(it => {
        const ranged = it.ranged !== false && (it.ranged === true || it.startLine != null || it.endLine != null);
        return it.path + (ranged && it.startLine != null && it.endLine != null ? ` #${it.startLine} - #${it.endLine}` : '');
      });
      const more = items.length > 3 ? `, +${items.length - 3} more` : '';
      return `Read ${items.length} file${items.length === 1 ? '' : 's'}${parts.length ? ' : ' + parts.join(', ') + more : ''}`;
    }
    case 'file_outline': {
      const p = m.path || a.path || '(unknown)';
      return `Checked outline of ${p}`;
    }
    case 'write_file': {
      const p = m.path || a.path || '(unknown)';
      return m.lines > 0 ? `Created ${p} +${m.lines}` : `Created ${p}`;
    }
    case 'write_files': {
      const list = Array.isArray(m.files)
        ? m.files.map(x => x.path)
        : (Array.isArray(a.files) ? a.files.map(x => x?.path).filter(Boolean) : []);
      if (list.length === 1) return `Written to ${list[0]}`;
      const preview = list.slice(0, 3).join(', ') + (list.length > 3 ? ` +${list.length - 3} more` : '');
      return `Written to ${list.length} files${preview ? ': ' + preview : ''}`;
    }
    case 'edit_file': {
      const p = m.path || a.path || '(unknown)';
      const adds = Number(m.addedLines || 0);
      const dels = Number(m.removedLines || 0);
      const stats = [adds > 0 ? `+${adds}` : '', dels > 0 ? `-${dels}` : ''].filter(Boolean).join(' ');
      return `Edited ${p}${stats ? ' ' + stats : ''}`;
    }
    case 'delete_file':
      return `Deleted ${m.path || a.path || '(unknown)'}`;
    case 'move_file': {
      const from = m.from || a.from || '?';
      const to = m.to || a.to || '?';
      const fromPosix = String(from).replace(/\\/g, '/');
      const toPosix = String(to).replace(/\\/g, '/');
      const oldDir = path.posix.dirname(fromPosix);
      const newDir = path.posix.dirname(toPosix);
      const oldBase = path.posix.basename(fromPosix);
      const newBase = path.posix.basename(toPosix);
      if (oldDir === newDir) return `Renamed ${oldBase} to ${newBase}`;
      return `Moved ${oldBase} from ${oldDir} to ${newDir}`;
    }
    case 'create_directory':
      return `Created directory: ${m.path || a.path || '(unknown)'}`;
    case 'list_directory': {
      const p = m.path || a.path || '.';
      return isDot(p) ? 'Listed Folders' : `Listed Folders: ${p}`;
    }
    case 'search_files': {
      const q = String(m.query ?? a.query ?? '').slice(0, 60);
      const p = m.path || a.path || '.';
      const scopePart = isDot(p) ? '' : ` in ${p}`;
      const cnt = m.matchCount != null ? ` (${m.matchCount} match${m.matchCount === 1 ? '' : 'es'})` : '';
      return `Searched "${q}"${scopePart}${cnt}`;
    }
    case 'find_files': {
      const pat = String(m.pattern ?? a.pattern ?? '').slice(0, 60);
      const cnt = m.matchCount != null ? ` (${m.matchCount} match${m.matchCount === 1 ? '' : 'es'})` : '';
      return pat ? `Found Files: ${pat}${cnt}` : `Found Files${cnt}`;
    }
    case 'get_file_info':
      return `Checked file info of ${m.path || a.path || '(unknown)'}`;
    case 'execute_command': {
      const cmd = String(m.command ?? a.command ?? '').slice(0, 80);
      return cmd ? `Ran Command: ${cmd}` : 'Ran Command';
    }
    case 'start_job': {
      const cmd = String(m.command ?? a.command ?? '').slice(0, 80);
      return `Started a job${m.id ? ': ' + m.id : (cmd ? ': ' + cmd : '')}`;
    }
    case 'stop_job':
      return `Stopped ${m.id || a.id || '(unknown)'}`;
    case 'job_status':
      return `Checked job status for ${m.id || a.id || '(unknown)'}`;
    case 'list_jobs': {
      if (m.count === 0) return 'Listed jobs : found none';
      if (m.count != null) return `Listed jobs : found ${m.count} job${m.count === 1 ? '' : 's'}`;
      return 'Listed jobs';
    }
    case 'git_status':
      return 'Checked Git status';
    case 'git_diff': {
      const p = m.path || a.path || '';
      const flags = [((m.staged ?? a.staged) ? 'staged' : ''), ((m.stat_only ?? a.stat_only) ? 'stat' : '')].filter(Boolean);
      return `Checked Git diff${!isDot(p) && p ? ': ' + p : ''}${flags.length ? ` (${flags.join(', ')})` : ''}`;
    }
    case 'git_log': {
      const p = m.path || a.path || '';
      const lim = m.limit ?? a.limit ?? 20;
      return `Checked Git log for last ${lim} entries${!isDot(p) && p ? ' (' + p + ')' : ''}`;
    }
    case 'git_show': {
      const cnt = m.commitCount != null ? Number(m.commitCount) : 1;
      return `Checked recent git commits : ${cnt} ${cnt === 1 ? 'entry' : 'entries'}`;
    }
    case 'git_branches':
      return 'Listed Git branches';
    case 'project_summary':
      return 'Checked project summary';
    case 'fetch_url': {
      const raw = String(m.url || a.url || '');
      let disp = raw;
      try { const u = new URL(raw); disp = u.host + (u.pathname === '/' ? '' : u.pathname); } catch {}
      return `Browsed ${disp.slice(0, 90)}`;
    }
    case 'run_preset': {
      const name = m.name || a.name || '(unknown)';
      const ex = m.exitCode != null ? ` (exit ${m.exitCode})` : '';
      return `Ran preset: ${name}${ex}`;
    }
    case 'get_current_project':
      return 'Checked active workspace';
    case 'set_project':
      return `Switched project: ${m.project || a.path || ''}`;
    default:
      return String(tool || 'tool');
  }
}

function createToolRegistry({
  pathGuard,
  snapshots,
  getProjectRoot,
  setProjectAsync,
  isReadOnly,
  isDisableShell,
  isSkipJail,
  isProtectSecrets,
  getDisabledTools,
  loadPresets,
  redactSecrets = (s) => String(s ?? ''),
  onCallStarted,
  onCallCompleted,
  nextCallId
}) {
  const MAX_SINGLE_SNAPSHOT_BYTES = snapshots.MAX_SINGLE_SNAPSHOT_BYTES;
  const jobs = new Map();
  let jobSeq = 0;

  function pruneFinishedJobs() {
    const finished = [...jobs.values()].filter(j => j.status !== 'running');
    if (finished.length <= MAX_FINISHED_JOBS) return;
    for (const j of finished.slice(0, finished.length - MAX_FINISHED_JOBS)) {
      jobs.delete(j.id);
    }
  }

  function killJob(job) {
    if (!job || !job.pid) return;
    if (process.platform === 'win32') {
      try { execFile('taskkill', ['/PID', String(job.pid), '/T', '/F'], { windowsHide: true }, () => {}); return; } catch {}
    }
    try { process.kill(-job.pid, 'SIGTERM'); } catch {
      try { process.kill(job.pid, 'SIGTERM'); } catch {}
    }
    setTimeout(() => {
      try { process.kill(-job.pid, 'SIGKILL'); } catch {
        try { process.kill(job.pid, 'SIGKILL'); } catch {}
      }
    }, 1500).unref();
  }

  function shellCommand(command) {
    return process.platform === 'win32'
      ? { file: 'cmd.exe', args: ['/d', '/s', '/c', `"${command}"`] }
      : { file: '/bin/sh', args: ['-c', command] };
  }

  async function startJob(command) {
    let running = 0;
    for (const j of jobs.values()) { if (j.status === 'running') running++; }
    if (running >= MAX_RUNNING_JOBS) {
      throw new Error(`Too many concurrent background jobs (limit ${MAX_RUNNING_JOBS}); stop an existing job first`);
    }
    const id = `job#${++jobSeq}`;
    const { file, args: sargs } = shellCommand(command);
    const child = spawn(file, sargs, {
      cwd: getProjectRoot(),
      env: buildSafeChildEnv(),
      windowsHide: true,
      windowsVerbatimArguments: process.platform === 'win32',
      detached: process.platform !== 'win32'
    });
    const job = { id, command, pid: child.pid, startedAt: new Date().toISOString(), status: 'running', exitCode: null, log: '' };
    const push = d => { job.log += d.toString(); if (job.log.length > 200000) job.log = job.log.slice(-200000); };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    jobs.set(id, job);

    return await new Promise((resolve, reject) => {
      let settled = false;
      const settleOk = () => {
        if (settled) return;
        settled = true;
        resolve(job);
      };
      const timer = setTimeout(settleOk, 150);
      if (typeof timer.unref === 'function') timer.unref();

      child.on('close', code => {
        if (job.status === 'running') job.status = 'exited';
        job.exitCode = code;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (code !== 0) {
            jobs.delete(id);
            const detail = redactSecrets(stripAnsi(job.log)).trim();
            return reject(new Error(`Command failed to start (exit ${code ?? -1})${detail ? ': ' + detail : ''}`));
          }
          pruneFinishedJobs();
          return resolve(job);
        }
        pruneFinishedJobs();
      });
      child.on('error', err => {
        if (job.status === 'running') job.status = 'error';
        job.log += `\n${err.message}`;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          jobs.delete(id);
          return reject(new Error(`Failed to start command: ${err.message}`));
        }
        pruneFinishedJobs();
      });
    });
  }

  function stopAllJobs() {
    for (const job of jobs.values()) {
      if (job.status === 'running') {
        job.status = 'stopped';
        killJob(job);
      }
    }
  }

  function resetJobs() {
    for (const job of jobs.values()) {
      if (job.status === 'running') killJob(job);
    }
    jobs.clear();
    jobSeq = 0;
  }

  function runCommand(command, timeoutMs = 120000) {
    return new Promise((resolve) => {
      const { file, args: sargs } = shellCommand(command);
      const child = spawn(file, sargs, {
      cwd: getProjectRoot(),
      env: buildSafeChildEnv(),
      windowsHide: true,
      windowsVerbatimArguments: process.platform === 'win32',
      detached: process.platform !== 'win32'
    });
      let out = '';
      const push = d => { out += d.toString(); if (out.length > 300000) out = out.slice(-300000); };
      child.stdout.on('data', push);
      child.stderr.on('data', push);
      const timer = setTimeout(() => { killJob({ pid: child.pid }); out += '\n[timed out]'; }, timeoutMs);
      child.on('close', code => { clearTimeout(timer); resolve({ exitCode: code, output: out.trim() }); });
      child.on('error', err => { clearTimeout(timer); resolve({ exitCode: -1, output: err.message }); });
    });
  }

  async function isRegularFileAsync(p) {
    try {
      const st = await fs.promises.stat(p);
      return st.isFile();
    } catch {
      return false;
    }
  }

  async function resolveWin32PresetSpawn(file, pargs, projectRoot) {
    if (process.platform !== 'win32') {
      return { file, args: pargs, shell: false, windowsVerbatimArguments: false };
    }
    const normWin = (p) => path.resolve(p).toLowerCase();
    const blockedDirs = [];
    for (const d of [process.cwd(), projectRoot]) {
      if (!d) continue;
      try {
        blockedDirs.push(normWin(await fs.promises.realpath(path.resolve(d))));
      } catch {
        blockedDirs.push(normWin(path.resolve(d)));
      }
    }
    const isBlockedDir = (dir) => {
      const nd = normWin(dir);
      return blockedDirs.some(b => {
        if (nd === b) return true;
        const rootLen = path.parse(b).root.length;
        if (b.length <= rootLen) return false;
        return nd.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
      });
    };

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
      const pathEnv = process.env.PATH || process.env.Path || '';
      const seenDirs = new Set();
      for (const rawEntry of pathEnv.split(path.delimiter)) {
        const entry = rawEntry.trim().replace(/^"|"$/g, '');
        if (!entry || !path.isAbsolute(entry)) continue;
        let dirReal;
        try { dirReal = await fs.promises.realpath(entry); } catch { continue; }
        const key = normWin(dirReal);
        if (seenDirs.has(key) || isBlockedDir(dirReal)) continue;
        seenDirs.add(key);
        for (const e of extsToTry) {
          const candidate = path.join(dirReal, file + e);
          if (!(await isRegularFileAsync(candidate))) continue;
          let binReal = candidate;
          try { binReal = await fs.promises.realpath(candidate); } catch {}
          if (isBlockedDir(path.dirname(binReal))) continue;
          resolvedBin = binReal;
          break;
        }
        if (resolvedBin) break;
      }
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

  async function runPresetArgv(argv, timeoutMs = 120000) {
    if (!Array.isArray(argv) || !argv.length) {
      throw new Error('Preset argv must be a non-empty array');
    }
    const projectRoot = getProjectRoot();
    const [rawFile, ...pargs] = argv;
    const spec = await resolveWin32PresetSpawn(rawFile, pargs, projectRoot);
    return await new Promise((resolve) => {
      const child = spawn(spec.file, spec.args, {
        cwd: projectRoot,
        env: buildSafeChildEnv(),
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: !!spec.windowsVerbatimArguments,
        detached: process.platform !== 'win32'
      });
      let out = '';
      const push = d => { out += d.toString(); if (out.length > 300000) out = out.slice(-300000); };
      child.stdout.on('data', push);
      child.stderr.on('data', push);
      const timer = setTimeout(() => { killJob({ pid: child.pid }); out += '\n[timed out]'; }, timeoutMs);
      child.on('close', code => { clearTimeout(timer); resolve({ exitCode: code, output: out.trim() }); });
      child.on('error', err => { clearTimeout(timer); resolve({ exitCode: -1, output: err.message }); });
    });
  }

  function runPreset(presetName, timeoutMs = 120000) {
    const presets = loadPresets();
    const names = Object.keys(presets);
    if (!names.length) throw new Error('No presets configured in ~/.easy-mcp/config.json');
    const argv = presets[presetName];
    if (!argv) throw new Error(`Unknown preset "${presetName}". Available presets: ${names.join(', ')}`);
    return runPresetArgv(argv, timeoutMs);
  }

  function runGit(gitArgs, timeoutMs = 30000) {
    const safeArgs = ['--no-pager', '-c', 'core.pager=cat', '-c', 'core.fsmonitor=false', '-c', 'diff.external=', ...gitArgs];
    const env = buildSafeChildEnv();
    const projectRoot = getProjectRoot();
    if (!isSkipJail()) env.GIT_CEILING_DIRECTORIES = path.dirname(pathGuard.realpathOrAncestor(projectRoot));
    return new Promise((resolve) => {
      execFile('git', safeArgs, { cwd: projectRoot, shell: false, windowsHide: true, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, env }, (err, stdout, stderr) => {
        if (err && err.code === 'ENOENT') return resolve({ exitCode: -1, output: 'git not found on this machine', stdout: '' });
        resolve({
          exitCode: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
          output: ((stdout || '') + (stderr || '')).trim(),
          stdout: stdout || ''
        });
      });
    });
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
        .replace(/\*\*\//g, '(?:.+/)?')
        .replace(/\*\*/g, '.*')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]');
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

  async function walkFiles(dir, state = null, depth = 0, useGitignore = true) {
    if (!state) {
      const root = pathGuard.realpathOrAncestor(getProjectRoot());
      state = {
        files: [],
        truncated: false,
        root,
        ignore: useGitignore ? await loadGitignoreMatcherAsync(root) : null
      };
    }
    if (depth > MAX_WALK_DEPTH || state.files.length >= MAX_WALK_FILES) {
      state.truncated = true;
      return state;
    }
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return state; }
    for (const e of entries) {
      if (state.files.length >= MAX_WALK_FILES) { state.truncated = true; break; }
      if (e.isDirectory() && SKIP_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      const isDir = e.isDirectory();
      if (state.ignore) {
        const relPosix = path.relative(state.root, full).split(path.sep).join('/');
        if (relPosix && !relPosix.startsWith('..') && state.ignore(relPosix, isDir)) continue;
      }
      if (isDir) await walkFiles(full, state, depth + 1, useGitignore);
      else if (e.isFile()) state.files.push(full);
    }
    return state;
  }

  async function listDirectoryTreeAsync(rootDir, maxDepth, maxEntries = MAX_TREE_ENTRIES) {
    const lines = [];
    let count = 0;
    let truncated = false;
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
        if (count >= maxEntries) { truncated = true; return; }
        count++;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (SKIP_DIRS.has(e.name)) {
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
    if (truncated) lines.push(`\n[note: output capped at ${maxEntries} entries]`);
    return lines;
  }

  async function detectProjectManifestsAsync(rootDir) {
    const notes = [];
    try {
      const pkg = JSON.parse(await fs.promises.readFile(path.join(rootDir, 'package.json'), 'utf8'));
      const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? Object.keys(pkg.scripts) : [];
      notes.push(`Node.js (package.json): ${pkg.name || '(unnamed)'}${pkg.version ? '@' + pkg.version : ''}${scripts.length ? ' · Scripts: ' + scripts.join(', ') : ''}`);
    } catch {}
    try {
      const txt = (await fs.promises.readFile(path.join(rootDir, 'pyproject.toml'), 'utf8')).slice(0, 8192);
      const m = txt.match(/^\s*name\s*=\s*["']([^"']+)["']/m);
      notes.push(`Python (pyproject.toml)${m ? ': ' + m[1] : ''}`);
    } catch {}
    try {
      const txt = (await fs.promises.readFile(path.join(rootDir, 'Cargo.toml'), 'utf8')).slice(0, 8192);
      const m = txt.match(/^\s*name\s*=\s*["']([^"']+)["']/m);
      notes.push(`Rust (Cargo.toml)${m ? ': ' + m[1] : ''}`);
    } catch {}
    try {
      const txt = (await fs.promises.readFile(path.join(rootDir, 'go.mod'), 'utf8')).slice(0, 2048);
      const m = txt.match(/^\s*module\s+(\S+)/m);
      notes.push(`Go (go.mod)${m ? ': ' + m[1] : ''}`);
    } catch {}
    try {
      const txt = (await fs.promises.readFile(path.join(rootDir, 'Makefile'), 'utf8')).slice(0, 16384);
      const targets = [...txt.matchAll(/^([A-Za-z0-9_.-]+)\s*:/gm)].map(m => m[1]).filter(t => !t.startsWith('.')).slice(0, 12);
      notes.push(`Makefile${targets.length ? ' · Targets: ' + targets.join(', ') : ''}`);
    } catch {}
    return notes;
  }

  async function suggestNearbyFilesAsync(absTarget) {
    try {
      const dir = path.dirname(absTarget);
      const base = path.basename(absTarget).toLowerCase();
      const baseStem = path.parse(base).name;
      const baseExt = path.extname(base);
      const entries = await fs.promises.readdir(dir);
      const protectSecrets = isProtectSecrets();
      const root = pathGuard.realpathOrAncestor(getProjectRoot());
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

  function wrapFsErr(err, relLabel) {
    const projectRoot = getProjectRoot();
    const canonicalRoot = pathGuard.realpathOrAncestor(projectRoot);
    return new Error(sanitizeFsError(err, relLabel, projectRoot, canonicalRoot));
  }

  const TOOLS = [
    {
      name: 'read_file',
      category: 'File Read',
      description: 'Read a UTF-8 text file from the project folder. Returns compact line-numbered content (N|line). Full reads soft-cap at 350 lines / 25 KB; pass start_line and end_line (1-based inclusive) to read specific slices (capped at 1,000 lines / 60 KB per call).',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1 },
          start_line: { type: 'number' },
          end_line: { type: 'number' }
        },
        required: ['path']
      },
      run: async ({ path: p, start_line, end_line }) => {
        if (!String(p).trim()) throw new Error('path must be a non-empty string');
        const abs = pathGuard.resolveInProject(p);
        pathGuard.assertNotSensitive(abs);
        const rel = pathGuard.relOf(abs);
        let rawText;
        try {
          rawText = await readTextFileAsync(abs);
        } catch (err) {
          if (err && err.code === 'ENOENT') {
            throw new Error(`Not found: ${p}.${await suggestNearbyFilesAsync(abs)}`);
          }
          throw wrapFsErr(err, rel);
        }
        const lines = rawText.replace(/\r\n/g, '\n').split('\n');
        const total = lines.length;
        const parseLineNum = (v, fallback) => {
          if (v === undefined || v === null) return fallback;
          const n = Math.floor(Number(v));
          if (!Number.isFinite(n) || n < 1) throw new Error('start_line and end_line must be positive integers');
          return n;
        };
        const ranged = start_line !== undefined || end_line !== undefined;
        const start = parseLineNum(start_line, 1);
        const rawEnd = parseLineNum(end_line, total);
        if (rawEnd < start) throw new Error('end_line must be >= start_line');
        if (start > total) {
          return {
            text: `File: ${rel} (${total} lines — requested start_line ${start} is past end of file)`,
            meta: { path: rel, startLine: start, endLine: total, totalLines: total, ranged }
          };
        }
        const maxLines = ranged ? 1000 : 350;
        const maxChars = ranged ? 60000 : 25000;
        const requestedEnd = Math.min(total, rawEnd);
        const outLines = [];
        let charCount = 0;
        let actualEnd = start - 1;
        let capped = false;
        for (let ln = start; ln <= requestedEnd; ln++) {
          if (outLines.length >= maxLines) { capped = true; break; }
          const formatted = `${ln}|${lines[ln - 1]}`;
          if (outLines.length > 0 && charCount + formatted.length + 1 > maxChars) { capped = true; break; }
          outLines.push(formatted);
          charCount += formatted.length + 1;
          actualEnd = ln;
        }
        const header = (ranged || capped)
          ? `File: ${rel} (lines ${start}-${actualEnd} of ${total})`
          : `File: ${rel} (${total} lines)`;
        let footer = '';
        if (capped) {
          footer = ranged
            ? `\n\n[Showing lines ${start}-${actualEnd} of ${total} (capped at ${maxLines} lines / ${(maxChars / 1000).toFixed(0)} KB). Pass start_line=${actualEnd + 1} to continue.]`
            : `\n\n[Showing lines ${start}-${actualEnd} of ${total}. Pass start_line/end_line to read more, or use file_outline / search_files to jump to a specific symbol.]`;
        }
        return {
          text: `${header}\n\n${outLines.join('\n')}${footer}`,
          meta: { path: rel, startLine: start, endLine: actualEnd, totalLines: total, ranged }
        };
      }
    },
    {
      name: 'read_files',
      category: 'File Read',
      description: 'Read several text files at once (up to 20 files). Pass paths: [string] for whole files or ranges: [{ path, start_line?, end_line? }] for targeted slices. Compact N| line numbers; soft-capped at 15 KB/file and 60 KB total.',
      inputSchema: {
        type: 'object',
        properties: {
          paths: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
          ranges: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              properties: {
                path: { type: 'string', minLength: 1 },
                start_line: { type: 'number' },
                end_line: { type: 'number' }
              },
              required: ['path']
            }
          }
        }
      },
      run: async ({ paths, ranges }) => {
        const items = [];
        if (Array.isArray(ranges) && ranges.length) {
          for (const r of ranges) {
            if (!r || typeof r.path !== 'string' || !r.path.trim()) throw new Error('Each entry in ranges must have a non-empty string path');
            items.push({ path: r.path, start_line: r.start_line, end_line: r.end_line });
          }
        } else if (Array.isArray(paths) && paths.length) {
          for (const p of paths) {
            if (typeof p !== 'string' || !p.trim()) throw new Error('Each entry in paths must be a non-empty string');
            items.push({ path: p });
          }
        } else {
          throw new Error('Provide a non-empty paths array or ranges array');
        }
        if (items.length > MAX_READ_FILES_BATCH) {
          throw new Error(`Too many files in read_files (limit ${MAX_READ_FILES_BATCH} per call)`);
        }
        const projectRoot = getProjectRoot();
        const canonicalRoot = pathGuard.realpathOrAncestor(projectRoot);
        const PER_FILE_CHARS = 15000;
        const CUMULATIVE_CHARS = 60000;
        let totalBytes = 0;
        let totalChars = 0;
        const out = [];
        const readPaths = [];
        const fileMetas = [];
        let hadError = false;
        let firstError = '';
        for (const item of items) {
          const p = item.path;
          if (totalChars >= CUMULATIVE_CHARS) {
            out.push(`===== ${p} =====\n[skipped: cumulative 60 KB output limit reached]`);
            continue;
          }
          try {
            const abs = pathGuard.resolveInProject(p);
            pathGuard.assertNotSensitive(abs);
            const rel = pathGuard.relOf(abs);
            const st = await fs.promises.stat(abs);
            if (st.isDirectory()) {
              const err = new Error('Path is a directory, not a file');
              err.code = 'EISDIR';
              throw err;
            }
            if (st.size > MAX_READ_BYTES) {
              throw new Error(`File too large to read as text (${(st.size / 1048576).toFixed(1)} MB, limit 10 MB)`);
            }
            if (totalBytes + st.size > MAX_READ_FILES_TOTAL_BYTES) {
              throw new Error(`Cumulative read_files size limit (${MAX_READ_FILES_TOTAL_BYTES / 1048576} MB) exceeded`);
            }
            totalBytes += st.size;
            const text = bufferToUtf8Text(await fs.promises.readFile(abs));
            const lines = text.replace(/\r\n/g, '\n').split('\n');
            const total = lines.length;
            const start = item.start_line != null ? Math.max(1, Math.floor(Number(item.start_line)) || 1) : 1;
            const rawEnd = item.end_line != null ? Math.floor(Number(item.end_line)) : total;
            if (!Number.isFinite(rawEnd) || rawEnd < start) throw new Error('end_line must be >= start_line');
            const end = Math.min(total, rawEnd);
            readPaths.push(rel);
            const budget = Math.min(PER_FILE_CHARS, CUMULATIVE_CHARS - totalChars);
            const formatted = [];
            let fileChars = 0;
            let actualEnd = start - 1;
            let capped = false;
            for (let ln = start; ln <= end; ln++) {
              const lineStr = `${ln}|${lines[ln - 1]}`;
              if (formatted.length > 0 && fileChars + lineStr.length + 1 > budget) { capped = true; break; }
              formatted.push(lineStr);
              fileChars += lineStr.length + 1;
              actualEnd = ln;
            }
            const ranged = item.start_line != null || item.end_line != null;
            fileMetas.push({ path: rel, startLine: start, endLine: actualEnd, ranged });
            const rangeLabel = (ranged || capped)
              ? ` (lines ${start}-${actualEnd} of ${total})`
              : ` (${total} lines)`;
            const note = capped ? `\n[truncated at ${formatBytesShort(fileChars)} — use read_file with start_line=${actualEnd + 1}]` : '';
            const block = `===== ${rel}${rangeLabel} =====\n${formatted.join('\n')}${note}`;
            out.push(block);
            totalChars += block.length + 2;
          } catch (e) {
            hadError = true;
            const cleanErr = sanitizeFsError(e, p, projectRoot, canonicalRoot);
            if (!firstError) firstError = cleanErr;
            const block = `===== ${p} =====\n[error] ${cleanErr}`;
            out.push(block);
            totalChars += block.length + 2;
          }
        }
        return {
          text: out.join('\n\n'),
          meta: {
            paths: readPaths.length ? readPaths : items.map(x => String(x.path)),
            files: fileMetas.length ? fileMetas : items.map(x => ({ path: String(x.path), startLine: x.start_line, endLine: x.end_line, ranged: x.start_line != null || x.end_line != null })),
            totalBytes,
            hadError
          },
          isError: hadError,
          error: hadError ? firstError : ''
        };
      }
    },
    {
      name: 'file_outline',
      category: 'File Read',
      description: 'Extract structural symbols (functions, classes, methods, exports, headings, or top-level JSON keys) with 1-based line numbers from a file without reading the entire body. Supports JS/TS, Python, Go, Rust, Markdown, JSON, and generic source files.',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', minLength: 1 } },
        required: ['path']
      },
      run: async ({ path: p }) => {
        if (!String(p).trim()) throw new Error('path must be a non-empty string');
        const abs = pathGuard.resolveInProject(p);
        pathGuard.assertNotSensitive(abs);
        const rel = pathGuard.relOf(abs);
        let rawText;
        try {
          rawText = await readTextFileAsync(abs);
        } catch (err) {
          if (err && err.code === 'ENOENT') throw new Error(`Not found: ${p}.${await suggestNearbyFilesAsync(abs)}`);
          throw wrapFsErr(err, rel);
        }
        const { symbols, truncated, totalLines } = extractFileOutline(rawText, abs);
        const header = `Outline: ${rel} (${symbols.length} symbol${symbols.length === 1 ? '' : 's'}, ${totalLines} lines)`;
        const body = symbols.length ? symbols.join('\n') : '(no top-level symbols detected)';
        const note = truncated ? '\n\n[note: outline capped at 200 symbols / 15 KB]' : '';
        return {
          text: `${header}\n\n${body}${note}`,
          meta: { path: rel, symbolCount: symbols.length, totalLines }
        };
      }
    },
    {
      name: 'write_file',
      category: 'File Write',
      description: 'Create or overwrite a text file in the project folder.',
      inputSchema: { type: 'object', properties: { path: { type: 'string', minLength: 1 }, content: { type: 'string' } }, required: ['path', 'content'] },
      write: true,
      run: async ({ path: p, content }, ctx) => {
        if (!String(p).trim()) throw new Error('path must be a non-empty string');
        if (typeof content !== 'string') throw new Error('content must be a string');
        const abs = pathGuard.resolveInProject(p);
        pathGuard.assertNotSensitive(abs);
        pathGuard.assertNotGitInternal(abs, { forceBlock: !ctx.allowShellScope });
        const rel = pathGuard.relOf(abs);
        const existed = await pathExists(abs);
        let prevBuf = null;
        let snapReason = '';
        if (existed) {
          try {
            const st = await fs.promises.stat(abs);
            if (st.isDirectory()) throw wrapFsErr({ code: 'EISDIR' }, rel);
            if (st.size <= MAX_SINGLE_SNAPSHOT_BYTES) prevBuf = await fs.promises.readFile(abs);
            else snapReason = `Previous file exceeded ${formatBytesShort(MAX_SINGLE_SNAPSHOT_BYTES)} snapshot limit`;
          } catch (e) {
            if (e.message && e.message.startsWith('Path is a directory')) throw e;
            snapReason = `Could not snapshot previous file: ${e.message}`;
          }
        }
        try {
          await fs.promises.mkdir(path.dirname(abs), { recursive: true });
          const newBuf = Buffer.from(content, 'utf8');
          await fs.promises.writeFile(abs, newBuf);
          if (ctx?.recordSnapshot) {
            ctx.recordSnapshot(
              snapReason ? [] : [{ kind: 'file', abs, rel, existed, prevBuf, postHash: sha256Buf(newBuf) }],
              snapReason
            );
          }
          const bytes = newBuf.length;
          const lines = content.length === 0 ? 0 : content.split('\n').length;
          return {
            text: `${existed ? 'Wrote' : 'Created'} ${rel} (${lines} lines, ${bytes.toLocaleString('en-US')} bytes)`,
            meta: { path: rel, bytes, lines, created: !existed }
          };
        } catch (err) {
          throw wrapFsErr(err, rel);
        }
      }
    },
    {
      name: 'write_files',
      category: 'File Write',
      description: 'Create or overwrite several text files at once.',
      inputSchema: {
        type: 'object',
        properties: {
          files: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              properties: { path: { type: 'string', minLength: 1 }, content: { type: 'string' } },
              required: ['path', 'content']
            }
          }
        },
        required: ['files']
      },
      write: true,
      run: async ({ files }, ctx) => {
        if (!Array.isArray(files) || files.length === 0) {
          throw new Error('files must be a non-empty array of { path, content } objects');
        }
        // Pre-validate every entry before mutating or snapshotting anything on disk
        const validated = [];
        for (const f of files) {
          if (!f || typeof f.path !== 'string' || !f.path.trim() || typeof f.content !== 'string') {
            throw new Error('Each entry in files must have a non-empty string path and string content');
          }
          const abs = pathGuard.resolveInProject(f.path);
          pathGuard.assertNotSensitive(abs);
          pathGuard.assertNotGitInternal(abs, { forceBlock: !ctx.allowShellScope });
          validated.push({ abs, rel: pathGuard.relOf(abs), content: f.content });
        }

        const metaFiles = [];
        const snapEntries = [];
        let snapReason = '';
        const linesOut = [];
        for (const item of validated) {
          const { abs, rel, content } = item;
          const existed = await pathExists(abs);
          let prevBuf = null;
          if (existed && !snapReason) {
            try {
              const st = await fs.promises.stat(abs);
              if (st.size <= MAX_SINGLE_SNAPSHOT_BYTES) prevBuf = await fs.promises.readFile(abs);
              else snapReason = `Previous file ${rel} exceeded ${formatBytesShort(MAX_SINGLE_SNAPSHOT_BYTES)} snapshot limit`;
            } catch (e) {
              snapReason = `Could not snapshot ${rel}: ${e.message}`;
            }
          }
          try {
            await fs.promises.mkdir(path.dirname(abs), { recursive: true });
            const newBuf = Buffer.from(content, 'utf8');
            await fs.promises.writeFile(abs, newBuf);
            if (!snapReason) {
              snapEntries.push({ kind: 'file', abs, rel, existed, prevBuf, postHash: sha256Buf(newBuf) });
            }
            const bytes = newBuf.length;
            const lines = content.length === 0 ? 0 : content.split('\n').length;
            metaFiles.push({ path: rel, bytes, lines, created: !existed });
            linesOut.push(`${existed ? 'Wrote' : 'Created'} ${rel} (${lines} lines, ${bytes.toLocaleString('en-US')} bytes)`);
          } catch (err) {
            throw wrapFsErr(err, rel);
          }
        }
        if (ctx?.recordSnapshot) {
          ctx.recordSnapshot(snapReason ? [] : snapEntries, snapReason);
        }
        return { text: linesOut.join('\n'), meta: { files: metaFiles } };
      }
    },
    {
      name: 'edit_file',
      category: 'File Write',
      description: 'Edit a file using either search/replace (old_text + new_text with exact/CRLF/trailing-ws matching) OR line-range mode (start_line[/end_line] or insert_after_line + new_text, with optional expected_start/expected_end safety guards). Pass edits: [...] for atomic multi-edits (pure line-range batches apply bottom-up automatically; mixed batches apply sequentially). Passing new_text: "" in line-range mode cleanly deletes those lines.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1 },
          old_text: { type: 'string' },
          new_text: { type: 'string' },
          replace_all: { type: 'boolean' },
          start_line: { type: 'number' },
          end_line: { type: 'number' },
          insert_after_line: { type: 'number' },
          expected_start: { type: 'string' },
          expected_end: { type: 'string' },
          edits: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                old_text: { type: 'string' },
                new_text: { type: 'string' },
                replace_all: { type: 'boolean' },
                start_line: { type: 'number' },
                end_line: { type: 'number' },
                insert_after_line: { type: 'number' },
                expected_start: { type: 'string' },
                expected_end: { type: 'string' }
              },
              required: ['new_text']
            }
          }
        },
        required: ['path']
      },
      write: true,
      run: async ({ path: p, old_text, new_text, replace_all, start_line, end_line, insert_after_line, expected_start, expected_end, edits }, ctx) => {
        if (!String(p).trim()) throw new Error('path must be a non-empty string');
        let list;
        if (edits !== undefined) {
          if (!Array.isArray(edits) || edits.length === 0) throw new Error('edits must be a non-empty array of edit objects');
          if (edits.length > 50) throw new Error('Too many edits in one call (limit 50)');
          list = edits;
        } else {
          list = [{ old_text, new_text, replace_all, start_line, end_line, insert_after_line, expected_start, expected_end }];
        }
        const abs = pathGuard.resolveInProject(p);
        pathGuard.assertNotSensitive(abs);
        pathGuard.assertNotGitInternal(abs, { forceBlock: !ctx.allowShellScope });
        const rel = pathGuard.relOf(abs);
        let origText;
        try {
          origText = await readTextFileAsync(abs);
        } catch (err) {
          if (err && err.code === 'ENOENT') {
            throw new Error(`File "${rel}" does not exist yet. Use write_file to create it.${await suggestNearbyFilesAsync(abs)}`);
          }
          throw wrapFsErr(err, rel);
        }

        const isLineItem = (it) => it && it.old_text === undefined && (it.start_line !== undefined || it.insert_after_line !== undefined);
        const allLineMode = list.length > 0 && list.every(isLineItem);
        let text = origText;
        const applied = [];

        if (allLineMode) {
          const hadCrlf = /\r\n/.test(origText);
          const origLines = origText.replace(/\r\n/g, '\n').split('\n');
          const parsed = list.map((item, idx) => ({
            idx,
            spec: parseLineRangeItem(origLines, item, list.length > 1 ? `Edit #${idx + 1}: ` : '', rel)
          }));
          for (let i = 0; i < parsed.length; i++) {
            for (let j = i + 1; j < parsed.length; j++) {
              const a = parsed[i].spec;
              const b = parsed[j].spec;
              let overlap = false;
              if (a.mode === 'line-range' && b.mode === 'line-range') {
                overlap = a.rangeStart <= b.rangeEnd && b.rangeStart <= a.rangeEnd;
              } else if (a.mode === 'insert-after' && b.mode === 'insert-after') {
                overlap = a.afterLine === b.afterLine;
              } else {
                const ins = a.mode === 'insert-after' ? a : b;
                const rng = a.mode === 'line-range' ? a : b;
                overlap = ins.afterLine >= rng.rangeStart && ins.afterLine < rng.rangeEnd;
              }
              if (overlap) {
                throw new Error(`Overlapping line edits detected between Edit #${parsed[i].idx + 1} and Edit #${parsed[j].idx + 1} in ${rel}. Combine them or use non-overlapping ranges.`);
              }
            }
          }
          const ordered = [...parsed].sort((a, b) => b.spec.sortKey - a.spec.sortKey);
          let curLines = origLines;
          const infoByIdx = new Array(list.length);
          for (const entry of ordered) {
            const res = applyParsedLineEdit(curLines, entry.spec);
            curLines = res.lines;
            infoByIdx[entry.idx] = res.info;
          }
          for (const info of infoByIdx) applied.push(info);
          text = curLines.join('\n');
          if (hadCrlf) text = text.replace(/\n/g, '\r\n');
        } else {
          for (let i = 0; i < list.length; i++) {
            const item = list[i];
            const prefix = list.length > 1 ? `Edit #${i + 1}: ` : '';
            if (item && item.old_text !== undefined) {
              const o = item.old_text;
              const n = item.new_text;
              const repAll = !!(item.replace_all ?? replace_all);
              if (typeof o !== 'string' || o.length === 0) throw new Error(`${prefix}old_text must be a non-empty string`);
              if (typeof n !== 'string') throw new Error(`${prefix}new_text must be a string`);
              const res = applySingleEdit(text, o, n, repAll, prefix, rel);
              text = res.text;
              applied.push(res.info);
            } else {
              const res = applyLineRangeEdit(text, item || {}, prefix, rel);
              text = res.text;
              applied.push(res.info);
            }
          }
        }

        const newBuf = Buffer.from(text, 'utf8');
        await fs.promises.writeFile(abs, newBuf);
        if (ctx?.recordSnapshot) {
          const prevBuf = Buffer.from(origText, 'utf8');
          if (prevBuf.length <= MAX_SINGLE_SNAPSHOT_BYTES) {
            ctx.recordSnapshot([{ kind: 'file', abs, rel, existed: true, prevBuf, postHash: sha256Buf(newBuf) }]);
          } else {
            ctx.recordSnapshot([], `File exceeded ${formatBytesShort(MAX_SINGLE_SNAPSHOT_BYTES)} snapshot limit`);
          }
        }
        const addedLines = applied.reduce((s, e) => s + (e.addedLines || 0), 0);
        const removedLines = applied.reduce((s, e) => s + (e.removedLines || 0), 0);
        let msg;
        if (applied.length > 1) {
          msg = `Edited ${rel} (${applied.length} edits applied)`;
        } else {
          const e = applied[0];
          if (e.mode === 'insert-after') {
            msg = `Edited ${rel} (inserted ${e.newLines} line${e.newLines === 1 ? '' : 's'} after line ${e.afterLine})`;
          } else if (e.occurrences > 1) {
            msg = `Edited ${rel} (${e.occurrences} occurrences replaced)`;
          } else if (e.newLines === 0) {
            msg = `Edited ${rel} (deleted lines ${e.startLine}–${e.endLine})`;
          } else {
            msg = `Edited ${rel} (lines ${e.startLine}–${e.endLine} replaced with ${e.newLines} line${e.newLines === 1 ? '' : 's'})`;
          }
        }
        return { text: msg, meta: { path: rel, edits: applied, addedLines, removedLines } };
      }
    },
    {
      name: 'list_directory',
      category: 'File Read',
      description: 'List files and folders in a project directory in compact format (dirs/, files with short sizes). Optionally pass depth (1-4, default 1) for a recursive tree view (skips node_modules/.git/dist/etc.).',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          depth: { type: 'number' }
        }
      },
      run: async ({ path: p, depth }) => {
        if (depth !== undefined && (!Number.isInteger(depth) || depth < 1 || depth > 4)) {
          throw new Error('depth must be an integer between 1 and 4');
        }
        const abs = pathGuard.resolveInProject(p || '.');
        const d = depth !== undefined ? depth : 1;
        const rel = pathGuard.relOf(abs);
        let st;
        try {
          st = await fs.promises.stat(abs);
        } catch (err) {
          if (err && err.code === 'ENOENT') throw new Error(`Not found: ${p || '.'}.${await suggestNearbyFilesAsync(abs)}`);
          throw wrapFsErr(err, rel);
        }
        if (!st.isDirectory()) throw new Error(`Not a directory: ${rel}`);
        if (d === 1) {
          let entries;
          try {
            entries = (await fs.promises.readdir(abs, { withFileTypes: true })).sort((a, b) => {
              const ad = a.isDirectory() ? 0 : 1;
              const bd = b.isDirectory() ? 0 : 1;
              return ad - bd || a.name.localeCompare(b.name);
            });
          } catch (err) {
            throw wrapFsErr(err, rel);
          }
          const lines = await Promise.all(entries.map(async e => {
            if (e.isDirectory()) return `${e.name}/`;
            let size = 0;
            try { size = (await fs.promises.stat(path.join(abs, e.name))).size; } catch {}
            return `${e.name} (${formatBytesShort(size)})`;
          }));
          return {
            text: `Directory: ${rel}\n\n${lines.join('\n') || '(empty)'}`,
            meta: { path: rel, depth: 1, count: entries.length }
          };
        }
        const lines = await listDirectoryTreeAsync(abs, d);
        return {
          text: `Directory: ${rel} (depth ${d})\n\n${lines.join('\n') || '(empty)'}`,
          meta: { path: rel, depth: d, count: lines.length }
        };
      }
    },
    {
      name: 'search_files',
      category: 'File Read',
      description: 'Search file contents across the project (respects .gitignore, skips build/lock/minified/binary files and protected secrets). Results are grouped by file and capped at 200 matches / 25 KB. Supports literal or regex search, case_insensitive, file_pattern, context_lines (0-5), and files_only.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 1 },
          path: { type: 'string' },
          case_insensitive: { type: 'boolean' },
          regex: { type: 'boolean' },
          file_pattern: { type: 'string' },
          context_lines: { type: 'number' },
          files_only: { type: 'boolean' }
        },
        required: ['query']
      },
      run: async ({ query, path: p, case_insensitive, regex, file_pattern, context_lines, files_only }) => {
        if (typeof query !== 'string' || !query.length) throw new Error('query must be a non-empty string');
        if (context_lines !== undefined && (!Number.isInteger(context_lines) || context_lines < 0 || context_lines > 5)) {
          throw new Error('context_lines must be an integer between 0 and 5');
        }
        let searchRe = null;
        if (regex) {
          if (query.length > 200) throw new Error('Regex query too long (limit 200 chars)');
          try { searchRe = new RegExp(query, case_insensitive ? 'i' : ''); }
          catch (e) { throw new Error(`Invalid regex: ${e.message}`); }
        }
        const needle = case_insensitive ? query.toLowerCase() : query;
        const ctx = context_lines !== undefined ? context_lines : 0;
        let fileRe = null;
        let fileNeedle = '';
        if (file_pattern) {
          const fp = String(file_pattern);
          if (/[*?]/.test(fp)) fileRe = globToRegExp(fp);
          else fileNeedle = fp.toLowerCase();
        }
        const base = pathGuard.resolveInProject(p || '.');
        let baseStat;
        try {
          baseStat = await fs.promises.stat(base);
        } catch (err) {
          throw wrapFsErr(err, p || '.');
        }
        const isDir = baseStat.isDirectory();
        const { files, truncated } = isDir ? await walkFiles(base) : { files: [base], truncated: false };
        const protectSecrets = isProtectSecrets();
        const blocks = [];
        let totalChars = 0;
        let matchCount = 0;
        let skippedSecrets = 0;
        let charCapped = false;
        const MAX_MATCHES = 200;
        const MAX_SEARCH_OUTPUT_CHARS = 25000;
        for (const f of files) {
          if (matchCount >= MAX_MATCHES || charCapped) break;
          const rel = pathGuard.relOf(f);
          if (protectSecrets && (isDir ? isSensitiveRelPath(rel) : pathGuard.isSensitivePath(f))) {
            skippedSecrets++;
            continue;
          }
          if (isDir && isNoisySearchFile(rel)) continue;
          if (fileRe || fileNeedle) {
            const name = path.basename(f);
            const ok = fileRe ? (fileRe.test(rel) || fileRe.test(name)) : rel.toLowerCase().includes(fileNeedle);
            if (!ok) continue;
          }
          let text;
          try { text = await readTextFileAsync(f, 2 * 1024 * 1024); } catch { continue; }
          const quickHit = searchRe
            ? searchRe.test(text)
            : (case_insensitive ? text.toLowerCase().includes(needle) : text.includes(needle));
          if (!quickHit) continue;
          const lines = text.replace(/\r\n/g, '\n').split('\n');
          const matchedIdx = [];
          for (let i = 0; i < lines.length && matchCount < MAX_MATCHES; i++) {
            const lineHit = searchRe
              ? searchRe.test(lines[i])
              : (case_insensitive ? lines[i].toLowerCase().includes(needle) : lines[i].includes(needle));
            if (lineHit) {
              matchedIdx.push(i);
              matchCount++;
            }
          }
          if (!matchedIdx.length) continue;
          if (files_only) {
            const entry = `${rel} (${matchedIdx.length} match${matchedIdx.length === 1 ? '' : 'es'})`;
            if (blocks.length > 0 && totalChars + entry.length + 1 > MAX_SEARCH_OUTPUT_CHARS) { charCapped = true; break; }
            blocks.push(entry);
            totalChars += entry.length + 1;
            continue;
          }
          const fileLinesOut = [`=== ${rel} ===`];
          if (ctx === 0) {
            for (const i of matchedIdx) {
              fileLinesOut.push(`${i + 1}: ${lines[i].trim().slice(0, 200)}`);
            }
          } else {
            const matchSet = new Set(matchedIdx);
            const ranges = [];
            for (const i of matchedIdx) {
              const s = Math.max(0, i - ctx);
              const e = Math.min(lines.length - 1, i + ctx);
              if (ranges.length && s <= ranges[ranges.length - 1][1] + 1) {
                ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], e);
              } else {
                ranges.push([s, e]);
              }
            }
            for (let rIdx = 0; rIdx < ranges.length; rIdx++) {
              const [s, e] = ranges[rIdx];
              if (rIdx > 0) fileLinesOut.push('--');
              for (let i = s; i <= e; i++) {
                const sep = matchSet.has(i) ? ':' : '-';
                fileLinesOut.push(`${i + 1}${sep} ${lines[i].trimEnd().slice(0, 200)}`);
              }
            }
          }
          const block = fileLinesOut.join('\n');
          if (blocks.length > 0 && totalChars + block.length + 2 > MAX_SEARCH_OUTPUT_CHARS) {
            charCapped = true;
            break;
          }
          blocks.push(block);
          totalChars += block.length + 2;
        }
        const notes = [];
        if (matchCount >= MAX_MATCHES) notes.push(`results capped at ${MAX_MATCHES} matches`);
        if (charCapped) notes.push(`output capped at ${MAX_SEARCH_OUTPUT_CHARS.toLocaleString('en-US')} chars — pass path, file_pattern, or files_only:true to narrow`);
        if (skippedSecrets > 0) notes.push(`skipped ${skippedSecrets} protected secret file${skippedSecrets === 1 ? '' : 's'}`);
        if (truncated) notes.push(`scan reached ${MAX_WALK_FILES}-file / depth-${MAX_WALK_DEPTH} limit; results may be incomplete`);
        const note = notes.length ? `\n\n[note: ${notes.join('; ')}]` : '';
        const sep = files_only ? '\n' : '\n\n';
        return {
          text: (blocks.length ? blocks.join(sep) : 'No matches.') + note,
          meta: { query, path: pathGuard.relOf(base), matchCount, filesOnly: !!files_only }
        };
      }
    },
    {
      name: 'get_file_info',
      category: 'File Read',
      description: 'Get size, type and timestamps for a file or folder.',
      inputSchema: { type: 'object', properties: { path: { type: 'string', minLength: 1 } }, required: ['path'] },
      run: async ({ path: p }) => {
        if (!String(p).trim()) throw new Error('path must be a non-empty string');
        const abs = pathGuard.resolveInProject(p);
        const rel = pathGuard.relOf(abs);
        let st;
        try {
          st = await fs.promises.stat(abs);
        } catch (err) {
          if (err && err.code === 'ENOENT') throw new Error(`Not found: ${p}.${await suggestNearbyFilesAsync(abs)}`);
          throw wrapFsErr(err, rel);
        }
        const modified = st.mtime.toISOString();
        const created = st.birthtime.toISOString();
        const infoType = st.isDirectory() ? 'directory' : 'file';
        return {
          text: JSON.stringify({ path: rel, type: infoType, size: st.size, modified, created }, null, 2),
          meta: { path: rel, type: infoType, size: st.size, modified, created }
        };
      }
    },
    {
      name: 'delete_file',
      category: 'File Write',
      description: 'Delete a single file in the project folder. Fails if the path is a folder or does not exist.',
      inputSchema: { type: 'object', properties: { path: { type: 'string', minLength: 1 } }, required: ['path'] },
      write: true,
      run: async ({ path: p }, ctx) => {
        if (!String(p).trim()) throw new Error('path must be a non-empty string');
        const abs = pathGuard.resolveInProject(p);
        pathGuard.assertNotSensitive(abs);
        pathGuard.assertNotGitInternal(abs, { forceBlock: !ctx.allowShellScope });
        const rel = pathGuard.relOf(abs);
        let st;
        try { st = await fs.promises.stat(abs); }
        catch (err) {
          if (err && err.code === 'ENOENT') throw new Error(`Not found: ${p}.${await suggestNearbyFilesAsync(abs)}`);
          throw wrapFsErr(err, rel);
        }
        if (st.isDirectory()) throw new Error('delete_file only deletes files, not folders');
        if (pathGuard.realpathOrAncestor(abs) === pathGuard.realpathOrAncestor(getProjectRoot())) {
          throw new Error('Cannot delete the project folder itself');
        }
        let prevBuf = null;
        let snapReason = '';
        if (st.size <= MAX_SINGLE_SNAPSHOT_BYTES) {
          try { prevBuf = await fs.promises.readFile(abs); }
          catch (e) { snapReason = `Could not snapshot deleted file: ${e.message}`; }
        } else {
          snapReason = `Deleted file exceeded ${formatBytesShort(MAX_SINGLE_SNAPSHOT_BYTES)} snapshot limit`;
        }
        try {
          await fs.promises.unlink(abs);
        } catch (err) {
          throw wrapFsErr(err, rel);
        }
        if (ctx?.recordSnapshot) {
          ctx.recordSnapshot(
            snapReason ? [] : [{ kind: 'file', abs, rel, existed: true, prevBuf, postHash: null }],
            snapReason
          );
        }
        return { text: `Deleted ${rel}`, meta: { path: rel } };
      }
    },
    {
      name: 'move_file',
      category: 'File Write',
      description: 'Move or rename a file in the project folder (from -> to). Missing parent folders of the destination are created.',
      inputSchema: { type: 'object', properties: { from: { type: 'string', minLength: 1 }, to: { type: 'string', minLength: 1 } }, required: ['from', 'to'] },
      write: true,
      run: async ({ from, to }, ctx) => {
        if (!String(from).trim() || !String(to).trim()) throw new Error('Both from and to must be non-empty paths');
        const src = pathGuard.resolveInProject(from);
        const dst = pathGuard.resolveInProject(to);
        pathGuard.assertNotSensitive(src);
        pathGuard.assertNotSensitive(dst);
        pathGuard.assertNotGitInternal(src, { forceBlock: !ctx.allowShellScope });
        pathGuard.assertNotGitInternal(dst, { forceBlock: !ctx.allowShellScope });
        let srcStat;
        try {
          srcStat = await fs.promises.stat(src);
        } catch (err) {
          if (err && err.code === 'ENOENT') throw new Error(`Not found: ${from}.${await suggestNearbyFilesAsync(src)}`);
          throw wrapFsErr(err, pathGuard.relOf(src));
        }
        if (pathGuard.realpathOrAncestor(src) === pathGuard.realpathOrAncestor(getProjectRoot())) {
          throw new Error('Cannot move the project folder itself');
        }
        if (srcStat.isDirectory()) {
          await pathGuard.assertDirHasNoSensitiveFiles(src);
          await pathGuard.assertDirHasNoGitInternal(src, { forceBlock: !ctx.allowShellScope });
        }
        const dstExisted = await pathExists(dst);
        let dstPrevBuf = null;
        let postHash = null;
        let snapReason = '';
        if (dstExisted) {
          try {
            const dstStat = await fs.promises.stat(dst);
            if (dstStat.isFile() && dstStat.size <= MAX_SINGLE_SNAPSHOT_BYTES) dstPrevBuf = await fs.promises.readFile(dst);
            else snapReason = `Overwritten destination exceeded ${formatBytesShort(MAX_SINGLE_SNAPSHOT_BYTES)} or is a directory`;
          } catch (e) {
            snapReason = `Could not snapshot destination: ${e.message}`;
          }
        }
        if (!snapReason && srcStat.isFile() && srcStat.size <= MAX_SINGLE_SNAPSHOT_BYTES) {
          try { postHash = sha256Buf(await fs.promises.readFile(src)); } catch {}
        }
        const srcRel = pathGuard.relOf(src);
        const dstRel = pathGuard.relOf(dst);
        try {
          await fs.promises.mkdir(path.dirname(dst), { recursive: true });
          await fs.promises.rename(src, dst);
        } catch (err) {
          throw wrapFsErr(err, dstRel);
        }
        const renamed = path.posix.dirname(String(srcRel).replace(/\\/g, '/')) === path.posix.dirname(String(dstRel).replace(/\\/g, '/'));
        if (ctx?.recordSnapshot) {
          ctx.recordSnapshot(
            snapReason ? [] : [{ kind: 'move', srcAbs: src, srcRel, dstAbs: dst, dstRel, dstExisted, dstPrevBuf, postHash }],
            snapReason
          );
        }
        return { text: `${renamed ? 'Renamed' : 'Moved'} ${srcRel} -> ${dstRel}`, meta: { from: srcRel, to: dstRel, renamed } };
      }
    },
    {
      name: 'create_directory',
      category: 'File Write',
      description: 'Create a directory (and any missing parents) inside the project folder.',
      inputSchema: { type: 'object', properties: { path: { type: 'string', minLength: 1 } }, required: ['path'] },
      write: true,
      run: async ({ path: p }, ctx) => {
        const trimmed = String(p).trim();
        if (!trimmed || trimmed === '.' || trimmed === './') {
          throw new Error('path must be a non-empty directory path (cannot be ".")');
        }
        const abs = pathGuard.resolveInProject(trimmed);
        pathGuard.assertNotSensitive(abs);
        pathGuard.assertNotGitInternal(abs, { forceBlock: !ctx.allowShellScope });
        const rel = pathGuard.relOf(abs);
        if (rel === '.') throw new Error('path cannot resolve to the project root (".")');
        let existingStat = null;
        try { existingStat = await fs.promises.stat(abs); } catch {}
        if (existingStat) {
          if (!existingStat.isDirectory()) throw new Error(`Already exists as a file: ${rel}`);
          return { text: `Directory already exists: ${rel}`, meta: { path: rel, existed: true } };
        }
        try {
          await fs.promises.mkdir(abs, { recursive: true });
        } catch (err) {
          throw wrapFsErr(err, rel);
        }
        return { text: `Created directory ${rel}`, meta: { path: rel, existed: false } };
      }
    },
    {
      name: 'find_files',
      category: 'File Read',
      description: 'Find files by name or path (unlike search_files, which searches contents). Supports * and ? wildcards, case-insensitive.',
      inputSchema: { type: 'object', properties: { pattern: { type: 'string', minLength: 1 }, path: { type: 'string' }, limit: { type: 'number' } }, required: ['pattern'] },
      run: async ({ pattern, path: p, limit }) => {
        if (!String(pattern).trim()) throw new Error('pattern must be a non-empty string');
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 500)) {
          throw new Error('limit must be an integer between 1 and 500');
        }
        const base = pathGuard.resolveInProject(p || '.');
        let st;
        try {
          st = await fs.promises.stat(base);
        } catch (err) {
          throw wrapFsErr(err, p || '.');
        }
        const isDir = st.isDirectory();
        const { files, truncated } = isDir ? await walkFiles(base) : { files: [base], truncated: false };
        const cap = limit !== undefined ? limit : 200;
        const wildcard = /[*?]/.test(String(pattern));
        const re = wildcard ? globToRegExp(pattern) : null;
        const needle = String(pattern).toLowerCase();
        const hits = [];
        for (const f of files) {
          const rel = pathGuard.relOf(f);
          const name = path.basename(f);
          const matched = re ? re.test(rel) || re.test(name) : rel.toLowerCase().includes(needle);
          if (matched) hits.push(rel);
          if (hits.length >= cap) break;
        }
        const note = truncated ? `\n\n[note: scan reached ${MAX_WALK_FILES}-file / depth-${MAX_WALK_DEPTH} limit; results may be incomplete]` : '';
        return {
          text: (hits.length ? `${hits.length} match(es):\n` + hits.join('\n') : 'No matches.') + note,
          meta: { pattern, path: pathGuard.relOf(base), matchCount: hits.length, matches: hits.slice(0, 200), truncated: !!truncated }
        };
      }
    },
    {
      name: 'execute_command',
      category: 'Shell',
      description: 'Run a shell command inside the project folder (cmd on Windows, sh elsewhere). Returns exit code and ANSI-stripped output (head+tail sliced if very long). Shell is OFF by default — if this errors, ask the user to enable Shell in the Easy MCP dashboard.',
      inputSchema: { type: 'object', properties: { command: { type: 'string', minLength: 1 }, timeout_ms: { type: 'number' } }, required: ['command'] },
      shell: true,
      run: async ({ command, timeout_ms }) => {
        if (!String(command).trim()) throw new Error('command must be a non-empty string');
        if (timeout_ms !== undefined && (!Number.isFinite(timeout_ms) || timeout_ms < 1 || timeout_ms > 600000)) {
          throw new Error('timeout_ms must be a number between 1 and 600000');
        }
        const r = await runCommand(command, timeout_ms !== undefined ? timeout_ms : 120000);
        const clean = redactSecrets(sliceHeadTail(r.output, 3000, 12000));
        const text = `Exit code: ${r.exitCode}\n\n${clean || '(no output)'}`;
        return {
          text,
          meta: { command, exitCode: r.exitCode },
          isError: r.exitCode !== 0,
          error: r.exitCode !== 0 ? text : ''
        };
      }
    },
    {
      name: 'start_job',
      category: 'Shell',
      description: 'Start a long-running background command (dev server, watcher). Returns a job id.',
      inputSchema: { type: 'object', properties: { command: { type: 'string', minLength: 1 } }, required: ['command'] },
      shell: true,
      run: async ({ command }) => {
        if (!String(command).trim()) throw new Error('command must be a non-empty string');
        const job = await startJob(command);
        return { text: redactSecrets(`Started ${job.id} (pid ${job.pid}): ${command}`), meta: { id: job.id, pid: job.pid, command } };
      }
    },
    {
      name: 'job_status',
      category: 'Shell',
      description: 'Check a background job status and recent output (ANSI-stripped).',
      inputSchema: { type: 'object', properties: { id: { type: 'string', minLength: 1 } }, required: ['id'] },
      run: ({ id }) => {
        if (!String(id).trim()) throw new Error('id must be a non-empty string');
        const job = jobs.get(id);
        if (!job) throw new Error(`Unknown job: ${id}`);
        const cleanLog = redactSecrets(stripAnsi(job.log)).slice(-6000);
        return {
          text: redactSecrets(`${job.id}: ${job.status}${job.exitCode !== null ? ` (exit ${job.exitCode})` : ''}\nCommand: ${job.command}\nStarted: ${job.startedAt}\n\n${cleanLog || '(no output yet)'}`),
          meta: { id: job.id, status: job.status, exitCode: job.exitCode }
        };
      }
    },
    {
      name: 'stop_job',
      category: 'Shell',
      description: 'Stop a background job.',
      inputSchema: { type: 'object', properties: { id: { type: 'string', minLength: 1 } }, required: ['id'] },
      run: ({ id }) => {
        if (!String(id).trim()) throw new Error('id must be a non-empty string');
        const job = jobs.get(id);
        if (!job) throw new Error(`Unknown job: ${id}`);
        job.status = 'stopped';
        killJob(job);
        pruneFinishedJobs();
        return { text: `Stopped ${id}`, meta: { id } };
      }
    },
    {
      name: 'list_jobs',
      category: 'Shell',
      description: 'List background jobs.',
      inputSchema: { type: 'object', properties: {} },
      run: () => ({
        text: jobs.size ? [...jobs.values()].map(j => `${j.id}: ${j.status} — ${redactSecrets(j.command)}`).join('\n') : 'No jobs.',
        meta: { count: jobs.size }
      })
    },
    {
      name: 'git_status',
      category: 'Git',
      description: 'Run git status in the project folder.',
      inputSchema: { type: 'object', properties: {} },
      run: async () => {
        const res = await runGit(['status', '--short', '--branch']);
        if (res.exitCode !== 0) throw new Error(res.output || 'git status failed');
        return res.output || '(clean)';
      }
    },
    {
      name: 'git_diff',
      category: 'Git',
      description: 'Run git diff in the project folder (optionally for one path). Automatically excludes lockfiles/minified files unless a specific path is passed, and caps output at 25 KB. Supports staged:true (--cached) and stat_only:true (--stat).',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          staged: { type: 'boolean' },
          stat_only: { type: 'boolean' }
        }
      },
      run: async ({ path: p, staged, stat_only }) => {
        const rel = p ? pathGuard.resolveGitPath(p) : '';
        if (p) {
          const abs = pathGuard.resolveInProject(p);
          pathGuard.assertNotSensitive(abs);
          if (isProtectSecrets() && isSensitiveRelPath(rel)) {
            throw new Error(`Access to sensitive file "${rel}" is blocked by Secret Guard. Ask the user to disable "Protect Secrets" in the Easy MCP dashboard if needed.`);
          }
        }
        const gargs = ['diff', '--no-ext-diff', '--no-textconv'];
        if (staged) gargs.push('--cached');
        if (stat_only) gargs.push('--stat');

        let sensitivePaths = [];
        if (isProtectSecrets()) {
          const scanArgs = ['diff', '--name-status', '-z'];
          if (staged) scanArgs.push('--cached');
          scanArgs.push('--', rel || '.');
          const scanRes = await runGit(scanArgs);
          if (scanRes.exitCode === 0) {
            sensitivePaths = findSensitiveGitPaths(scanRes.stdout);
          }
        }

        const secretExcludes = sensitivePaths.map(sp => `:(literal,exclude)${sp}`);
        if (rel) {
          gargs.push('--', rel, ...secretExcludes);
        } else {
          gargs.push('--', '.', ...LOCKFILE_EXCLUDES, ...secretExcludes);
        }

        const diffRes = await runGit(gargs);
        if (diffRes.exitCode !== 0) throw new Error(diffRes.output || 'git diff failed');
        let out = diffRes.output;
        if (isProtectSecrets()) {
          out = redactSensitiveDiffOutput(out, sensitivePaths);
        }
        if (!out) out = '(no diff)';
        if (sensitivePaths.length > 0) {
          out += `\n\n[note: omitted ${sensitivePaths.length} protected secret file(s)]`;
        }
        if (out.length > 25000) {
          out = out.slice(0, 25000) + '\n\n[output truncated at 25,000 chars — pass path or stat_only:true to narrow down]';
        }
        return {
          text: out,
          meta: { path: rel || '', staged: !!staged, stat_only: !!stat_only }
        };
      }
    },
    {
      name: 'git_log',
      category: 'Git',
      description: 'Show recent git commits (oneline with branch decoration). Optionally limit to one path.',
      inputSchema: { type: 'object', properties: { limit: { type: 'number' }, path: { type: 'string' } } },
      run: async ({ limit, path: p }) => {
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
          throw new Error('limit must be an integer between 1 and 100');
        }
        const n = limit !== undefined ? limit : 20;
        const gargs = ['log', '--oneline', '--decorate', '-n', String(n)];
        const rel = p ? pathGuard.resolveGitPath(p) : '';
        if (rel) gargs.push('--', rel);
        const logRes = await runGit(gargs);
        if (logRes.exitCode !== 0) throw new Error(logRes.output || 'git log failed');
        return {
          text: logRes.output || '(no commits yet)',
          meta: { limit: n, path: rel || '' }
        };
      }
    },
    {
      name: 'git_show',
      category: 'Git',
      description: 'Show a git commit (message and diffstat by default). Pass patch:true for the full patch (capped at 25 KB).',
      inputSchema: { type: 'object', properties: { ref: { type: 'string' }, patch: { type: 'boolean' } } },
      run: async ({ ref, patch }) => {
        const rev = (ref === undefined ? 'HEAD' : String(ref)).trim();
        if (!rev || rev.startsWith('-') || rev.includes('\0') || /[\r\n]/.test(rev)) throw new Error('Invalid git ref');

        let sensitivePaths = [];
        if (isProtectSecrets()) {
          const { hasExplicitPath, rawPath } = extractRevPathSpec(rev);
          if (hasExplicitPath) {
            const normPath = rawPath.replace(/^(\.\/|\/)+/, '');
            if (normPath && isSensitiveRelPath(normPath)) {
              throw new Error(`Access to sensitive file "${normPath}" is blocked by Secret Guard. Ask the user to disable "Protect Secrets" in the Easy MCP dashboard if needed.`);
            }
          }
          const typeRes = await runGit(['cat-file', '-t', rev]);
          const objType = typeRes.exitCode === 0 ? typeRes.stdout.trim() : '';
          if ((objType === 'blob' || objType === 'tree') && !hasExplicitPath) {
            throw new Error(`Viewing raw git ${objType} object "${rev}" without a path is blocked by Secret Guard.`);
          }
          if (objType === 'tree') {
            const treeRes = await runGit(['ls-tree', '-r', '--name-only', '-z', rev]);
            if (treeRes.exitCode === 0) {
              const entries = treeRes.stdout.split('\0').filter(Boolean);
              const basePrefix = hasExplicitPath ? rawPath.replace(/^(\.\/|\/)+/, '').replace(/\/+$/, '') : '';
              for (const entry of entries) {
                const fullRel = basePrefix ? `${basePrefix}/${entry}` : entry;
                if (isSensitiveRelPath(fullRel)) {
                  throw new Error(`Viewing git tree "${rev}" containing protected secret file "${fullRel}" is blocked by Secret Guard.`);
                }
              }
            }
          }
          if (!hasExplicitPath && (!objType || objType === 'commit' || objType === 'tag')) {
            const scanRes = await runGit(['show', '--format=', '--name-status', '-m', '-z', rev]);
            if (scanRes.exitCode === 0) {
              sensitivePaths = findSensitiveGitPaths(scanRes.stdout);
            }
          }
        }

        const gargs = ['show', '--no-ext-diff', '--no-textconv', '--format=fuller', '--stat'];
        if (patch) gargs.push('-p');
        gargs.push(rev);
        if (sensitivePaths.length > 0) {
          gargs.push('--', '.', ...sensitivePaths.map(sp => `:(literal,exclude)${sp}`));
        }
        const showRes = await runGit(gargs);
        if (showRes.exitCode !== 0) {
          throw new Error(showRes.output || `git show failed for ref "${rev}"`);
        }
        const commitMatches = showRes.stdout.match(/^commit [0-9a-f]{40,}/gm);
        const commitCount = (commitMatches && commitMatches.length) || 1;
        let out = showRes.output;
        if (isProtectSecrets() && sensitivePaths.length > 0) {
          out = redactSensitiveDiffOutput(out, sensitivePaths);
        }
        if (!out) out = '(no output)';
        if (sensitivePaths.length > 0) {
          out += `\n\n[note: omitted ${sensitivePaths.length} protected secret file(s)]`;
        }
        if (out.length > 25000) {
          out = out.slice(0, 25000) + '\n\n[output truncated at 25,000 chars — pass patch:false to see diffstat only]';
        }
        return {
          text: out,
          meta: { ref: rev, patch: !!patch, commitCount }
        };
      }
    },
    {
      name: 'git_branches',
      category: 'Git',
      description: 'List local and remote git branches.',
      inputSchema: { type: 'object', properties: {} },
      run: async () => {
        const res = await runGit(['branch', '-a', '--no-color']);
        if (res.exitCode !== 0) throw new Error(res.output || 'git branch failed');
        return res.output || '(no branches)';
      }
    },
    {
      name: 'project_summary',
      category: 'File Read',
      description: 'Get a one-shot overview of the project: file count, detected manifests/scripts, 2-level directory tree, common file types, and git status. Useful for orienting in a new project with a single call.',
      inputSchema: { type: 'object', properties: {} },
      run: async () => {
        const projectRoot = getProjectRoot();
        const { files, truncated } = await walkFiles(projectRoot);
        const extCounts = {};
        for (const f of files) {
          const ext = path.extname(f).toLowerCase() || '(none)';
          extCounts[ext] = (extCounts[ext] || 0) + 1;
        }
        const exts = Object.entries(extCounts).sort((a, b) => b[1] - a[1]).slice(0, 12)
          .map(([e, n]) => `${e}: ${n}`).join(', ') || '(none)';
        const treeLines = await listDirectoryTreeAsync(projectRoot, 2, 80);
        const manifests = await detectProjectManifestsAsync(projectRoot);
        const git = await runGit(['status', '--short', '--branch']);
        const sections = [
          `Project: ${projectRoot}`,
          `Files (recursive; respects .gitignore & skips build/vendor dirs): ${files.length}${truncated ? ' (capped)' : ''}`,
          `Common file types: ${exts}`
        ];
        if (manifests.length) sections.push(`Detected stack / manifests:\n${manifests.map(m => '- ' + m).join('\n')}`);
        sections.push(`Git:\n${git.output.split('\n').slice(0, 20).join('\n') || '(not a git repo / clean)'}`);
        sections.push(`Tree (depth 2, max 80 entries):\n${treeLines.join('\n') || '(empty)'}`);
        return {
          text: sections.join('\n\n'),
          meta: { fileCount: files.length, truncated }
        };
      }
    },
    {
      name: 'fetch_url',
      category: 'Web',
      description: 'Fetch an https URL (documentation, API reference) and return readable text (HTML boilerplate stripped automatically unless raw:true). Default max_chars is 25,000 (up to 100,000).',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', minLength: 1 },
          max_chars: { type: 'number' },
          raw: { type: 'boolean' }
        },
        required: ['url']
      },
      run: async ({ url, max_chars, raw }) => {
        if (!String(url).trim()) throw new Error('url must be a non-empty string');
        if (max_chars !== undefined && (!Number.isInteger(max_chars) || max_chars < 500 || max_chars > 100000)) {
          throw new Error('max_chars must be an integer between 500 and 100000');
        }
        const cap = max_chars !== undefined ? max_chars : 25000;
        const res = await fetchUrl(url, 0, 500000);
        const isHtml = /text\/html|application\/xhtml/i.test(res.contentType || '');
        let text = (!raw && isHtml) ? htmlToReadableText(res.body) : res.body;
        const totalChars = text.length;
        let note = '';
        if (totalChars > cap) {
          text = text.slice(0, cap);
          note = `\n\n[output truncated at ${cap.toLocaleString('en-US')} of ${totalChars.toLocaleString('en-US')} chars — pass max_chars up to 100000${isHtml && !raw ? ' or raw:true' : ''} if needed]`;
        }
        const header = `URL: ${res.finalUrl} (HTTP ${res.statusCode}, ${res.contentType || 'unknown'}${isHtml && !raw ? ', extracted text' : ''})`;
        const isHttpErr = res.statusCode >= 400;
        return {
          text: `${header}\n\n${text}${note}`,
          meta: { url: res.finalUrl, statusCode: res.statusCode, contentType: res.contentType },
          isError: isHttpErr,
          error: isHttpErr ? `HTTP ${res.statusCode}: ${res.finalUrl}` : ''
        };
      }
    },
    {
      name: 'run_preset',
      category: 'Shell',
      description: 'Run a human-allowlisted preset command configured in ~/.easy-mcp/config.json (executed without a shell; ANSI-stripped and head+tail sliced).',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1 },
          timeout_ms: { type: 'number' }
        },
        required: ['name']
      },
      preset: true,
      run: async ({ name, timeout_ms }) => {
        if (!String(name).trim()) throw new Error('name must be a non-empty string');
        if (timeout_ms !== undefined && (!Number.isFinite(timeout_ms) || timeout_ms < 1 || timeout_ms > 600000)) {
          throw new Error('timeout_ms must be a number between 1 and 600000');
        }
        const r = await runPreset(String(name), timeout_ms !== undefined ? timeout_ms : 120000);
        const clean = redactSecrets(sliceHeadTail(r.output, 3000, 12000));
        const text = `Exit code: ${r.exitCode}\n\n${clean || '(no output)'}`;
        return {
          text,
          meta: { name, exitCode: r.exitCode },
          isError: r.exitCode !== 0,
          error: r.exitCode !== 0 ? text : ''
        };
      }
    },
    {
      name: 'get_current_project',
      category: 'File Read',
      description: 'Return the current project folder.',
      inputSchema: { type: 'object', properties: {} },
      run: () => ({ text: getProjectRoot(), meta: { project: getProjectRoot() } })
    },
    {
      name: 'set_project',
      category: 'File Write',
      description: 'Switch the project folder all tools operate on.',
      inputSchema: { type: 'object', properties: { path: { type: 'string', minLength: 1 } }, required: ['path'] },
      run: async ({ path: p }) => {
        if (!String(p).trim()) throw new Error('path must be a non-empty string');
        const nextRoot = await setProjectAsync(p);
        return { text: `Project folder: ${nextRoot}`, meta: { project: nextRoot } };
      }
    }
  ];

  function toolSummaryOf(t) {
    if (TOOL_SUMMARIES[t.name]) return TOOL_SUMMARIES[t.name];
    const first = String(t.description || '').split(/(?<=\.)\s+/)[0] || '';
    return first.length > 110 ? first.slice(0, 107) + '…' : first;
  }

  function toolParamsOf(t) {
    const props = t.inputSchema && t.inputSchema.properties;
    if (!props || typeof props !== 'object') return [];
    const reqSet = new Set(Array.isArray(t.inputSchema.required) ? t.inputSchema.required : []);
    return Object.entries(props).map(([name, spec]) => ({
      name,
      type: (spec && spec.type) ? String(spec.type) : 'any',
      required: reqSet.has(name),
      description: (spec && spec.description) ? String(spec.description) : ''
    }));
  }

  function toolList(authCtx = null) {
    const presetNames = Object.keys(loadPresets());
    const disabledTools = getDisabledTools();
    const skipJail = isSkipJail();
    const scopes = authCtx && authCtx.scopes ? authCtx.scopes : null;
    return TOOLS.filter(t => {
      if (!skipJail && t.name === 'set_project') return false;
      if (t.name === 'run_preset' && presetNames.length === 0) return false;
      if (disabledTools.has(t.name)) return false;
      if (scopes && !isToolAllowedByScope(t, scopes)) return false;
      return true;
    }).map(t => ({
      name: t.name,
      description: t.name === 'run_preset'
        ? `${t.description} Available presets: ${presetNames.join(', ')}.`
        : t.description,
      inputSchema: t.inputSchema,
      annotations: READ_ONLY_TOOLS.has(t.name)
        ? { readOnlyHint: true, destructiveHint: false, openWorldHint: t.name === 'fetch_url' }
        : { readOnlyHint: false, destructiveHint: true, openWorldHint: false }
    }));
  }

  async function callToolDetailed(name, toolArgs, sessionId, source, userAgent, authCtx = null) {
    const t0 = Date.now();
    const id = nextCallId();
    const ts = new Date().toISOString();
    let argsPreview = '';
    try { argsPreview = JSON.stringify(toolArgs ?? {}).slice(0, 400); } catch { argsPreview = String(toolArgs).slice(0, 400); }
    onCallStarted({
      id,
      ts,
      startedAt: t0,
      tool: String(name || '(unknown)'),
      summary: formatCallSummary(name, toolArgs, null),
      args: argsPreview,
      sessionId: sessionId ? String(sessionId).slice(0, 8) : '',
      source: source || 'MCP',
      ua: String(userAgent || '').slice(0, 200)
    });
    const projectRoot = getProjectRoot();
    const canonicalRoot = pathGuard.realpathOrAncestor(projectRoot);
    try {
      const tool = TOOLS.find(t => t.name === name);
      if (!tool) throw new Error(`Unknown tool: ${name}`);
      if (authCtx && authCtx.scopes && !isToolAllowedByScope(tool, authCtx.scopes)) {
        const reqScope = requiredScopeForTool(tool);
        throw new ScopeError(
          reqScope,
          `Insufficient OAuth scope for tool "${name}" (requires "${reqScope}", token has "${authCtx.scope || 'none'}")`
        );
      }
      if (getDisabledTools().has(name)) throw new Error(`Tool "${name}" is currently disabled in the Easy MCP dashboard`);
      if (name === 'set_project' && !isSkipJail()) throw new Error('set_project is disabled while the folder jail is on; switch projects in the Easy MCP dashboard');
      if (isReadOnly() && (tool.write || tool.shell || tool.preset)) throw new Error('Server is read-only (file writes and command execution are blocked)');
      if (isDisableShell() && tool.shell) throw new Error('Shell is off (the default). If you need to run tests or a build, ask the user to turn on Shell in the Easy MCP dashboard.');
      const normalizedArgs = toolArgs === undefined ? {} : toolArgs;
      validateSchemaValue(normalizedArgs, tool.inputSchema, 'arguments');
      const allowShellScope = !authCtx || !authCtx.scopes || scopeAllowsShell(authCtx.scopes);
      const ctx = {
        callId: id,
        allowShellScope,
        recordSnapshot: (entries, unavailableReason) => snapshots.recordCallSnapshot(id, name, entries, unavailableReason)
      };
      const raw = await tool.run(normalizedArgs, ctx);
      const isRich = raw && typeof raw === 'object' && typeof raw.text === 'string';
      const text = isRich ? raw.text : String(raw);
      const meta = isRich ? (raw.meta || null) : null;
      const isError = !!(isRich && raw.isError);
      const error = isError ? redactProjectRoot(raw.error || text, projectRoot, canonicalRoot) : '';
      onCallCompleted(name, !isError, Date.now() - t0, { id, ts, args: normalizedArgs, meta, result: text, error, sessionId, source, userAgent });
      return { text, meta, isError, error };
    } catch (err) {
      const safeMsg = redactProjectRoot(err && err.message ? err.message : String(err), projectRoot, canonicalRoot);
      onCallCompleted(name, false, Date.now() - t0, { id, ts, args: toolArgs, error: safeMsg, sessionId, source, userAgent });
      if (err instanceof ScopeError) throw err;
      throw new Error(safeMsg);
    }
  }

  async function callTool(name, toolArgs, sessionId, source, userAgent, authCtx = null) {
    const res = await callToolDetailed(name, toolArgs, sessionId, source, userAgent, authCtx);
    return res.text;
  }

  return {
    TOOLS,
    jobs,
    pruneFinishedJobs,
    killJob,
    stopAllJobs,
    resetJobs,
    runPresetDirect: runPresetArgv,
    toolSummaryOf,
    toolParamsOf,
    toolList,
    callTool,
    callToolDetailed
  };
}

module.exports = {
  SHELL_EXEC_TOOLS,
  SHELL_READ_TOOLS,
  READ_ONLY_TOOLS,
  TOOL_CATEGORIES,
  FRIENDLY_TOOL_NAMES,
  TOOL_SUMMARIES,
  countLineDiff,
  validateSchemaValue,
  isToolAllowedByScope,
  requiredScopeForTool,
  findSensitiveGitPaths,
  redactSensitiveDiffOutput,
  formatCallSummary,
  createToolRegistry
};
