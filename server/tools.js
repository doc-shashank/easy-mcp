'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const net = require('net');
const dns = require('dns');
const { spawn, execFile } = require('child_process');
const {
  ScopeError,
  sha256hex,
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
const { createCliRunner } = require('./cli-runner');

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
const MAX_FINISHED_JOBS = 20;
const MAX_RUNNING_JOBS = 10;
const MIN_DETACH_AFTER_MS = 100;
const MAX_DETACH_AFTER_MS = 25000;
const DEFAULT_DETACH_AFTER_MS = 10000;

function clampDetachAfterMs(val) {
  if (val === undefined || val === null) return DEFAULT_DETACH_AFTER_MS;
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_DETACH_AFTER_MS;
  return Math.min(Math.max(MIN_DETACH_AFTER_MS, Math.floor(n)), MAX_DETACH_AFTER_MS);
}
const BATCH_SUBCALL_MIN_INTERVAL_MS = 100;

function sleepAbortable(ms, signal) {
  const delay = Math.max(0, Number(ms) || 0);
  if (signal && signal.aborted) return Promise.resolve(false);
  if (delay <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(false);
    };
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (signal) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
      resolve(true);
    }, delay);
    if (typeof timer.unref === 'function') timer.unref();
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

const NOISY_SEARCH_BASENAMES = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'cargo.lock',
  'poetry.lock', 'gemfile.lock', 'composer.lock', 'go.sum'
]);

const LOCKFILE_EXCLUDES = [
  ':!package-lock.json', ':!yarn.lock', ':!pnpm-lock.yaml', ':!Cargo.lock',
  ':!poetry.lock', ':!Gemfile.lock', ':!composer.lock', ':!go.sum',
  ':!*.min.js', ':!*.min.css', ':!*.map'
];

const SHELL_EXEC_TOOLS = new Set(['execute_command', 'run_preset']);
const PROFILE_EXEC_TOOLS = new Set([
  'dotnet_build', 'dotnet_test', 'dotnet_format', 'dotnet_project',
  'cargo_check', 'cargo_build', 'cargo_test', 'cargo_lint',
  'node_script', 'node_test', 'node_typecheck',
  'python_test', 'python_lint', 'python_typecheck',
  'execute'
]);
const SHELL_READ_TOOLS = new Set(['background_job']);
const BATCH_TOOLS = new Set(['batch']);
const READ_ONLY_TOOLS = new Set([
  'read_file', 'read_files', 'file_outline', 'list_directory', 'search_files',
  'get_file_info', 'find_files', 'git', 'project_summary', 'fetch_url', 'available_paths',
  'read_batch'
]);
const DESTRUCTIVE_TOOLS = new Set([
  'delete_file', 'move_file', 'execute_command', 'run_preset', 'execute', 'batch'
]);
const IDEMPOTENT_TOOLS = new Set([
  'create_directory', 'set_project', ...READ_ONLY_TOOLS
]);
const TOOL_CATEGORIES = [
  'File Read', 'File Write', 'Git', 'Web', 'Shell',
  'C# / .NET', 'Rust / Cargo', 'Node.js / TS', 'Python',
  'CLI', 'Workflow'
];

const FRIENDLY_TOOL_NAMES = {
  read_file: 'Read Single File',
  read_files: 'Read Multiple Files',
  file_outline: 'File Outline',
  write_file: 'Write Single File',
  write_files: 'Write Multiple Files',
  edit_file: 'Edit File',
  edit_files: 'Edit Multiple Files',
  list_directory: 'List Directory',
  search_files: 'Search Files',
  get_file_info: 'Get File Info',
  delete_file: 'Delete File',
  move_file: 'Move / Rename File',
  create_directory: 'Create Directory',
  find_files: 'Find Files by Name',
  execute_command: 'Execute Command',
  background_job: 'Background Job',
  git: 'Git',
  fetch_url: 'Fetch URL',
  run_preset: 'Run Allowlisted Preset',
  set_project: 'Set Project',
  project_summary: 'Project Summary',
  dotnet_build: '.NET Build',
  dotnet_test: '.NET Test',
  dotnet_format: '.NET Format',
  dotnet_project: '.NET Project',
  cargo_check: 'Cargo Check',
  cargo_build: 'Cargo Build',
  cargo_test: 'Cargo Test',
  cargo_lint: 'Cargo Clippy / Fmt',
  node_script: 'Node Package Script',
  node_test: 'Node Test',
  node_typecheck: 'TypeScript Typecheck',
  python_test: 'Python Pytest',
  python_lint: 'Python Ruff Lint / Fmt',
  python_typecheck: 'Python Typecheck',
  available_paths: 'Available CLI Paths',
  execute: 'Execute Allowlisted CLI',
  batch: 'Batch Tool Calls',
  read_batch: 'Batch Read-Only Calls'
};

const TOOL_SUMMARIES = {
  read_file: 'Read a UTF-8 text file or a specific 1-based line slice with line numbers.',
  read_files: 'Batch-read up to 20 files or targeted line ranges in a single call.',
  file_outline: 'Extract functions, classes, exports, or headings with line numbers.',
  write_file: 'Create or overwrite a single text file inside the project folder.',
  write_files: 'Create or overwrite multiple text files atomically in one call.',
  edit_file: 'Apply search/replace or line-range edits (with optional batch edits).',
  edit_files: 'Apply search/replace or line-range edits atomically across multiple files.',
  list_directory: 'List files and subdirectories in a folder with compact sizes.',
  search_files: 'Search file contents across the project with optional regex and filters.',
  get_file_info: 'Get size, file/directory type, and timestamps for a path.',
  delete_file: 'Delete a single file inside the project folder (reversible via Undo).',
  move_file: 'Move or rename a file or folder inside the project directory.',
  create_directory: 'Create a folder and any missing parent directories.',
  find_files: 'Find files by filename or wildcard path pattern.',
  execute_command: 'Run a shell command inside the project folder (requires Shell ON).',
  background_job: 'Start, inspect, list, or stop long-running background shell jobs.',
  git: 'Run read-only git operations (status, diff, log, show, branches).',
  fetch_url: 'Fetch a public HTTPS URL and extract readable text or raw content.',
  run_preset: 'Run a human-allowlisted preset command from ~/.easy-mcp/config.json.',
  set_project: 'Switch the active project folder (available only when jail is off).',
  project_summary: 'Get a one-shot overview: project path, file counts, manifests, tree, and git status.',
  dotnet_build: 'Build a .NET solution or project with structured flags (C# / .NET profile).',
  dotnet_test: 'Run .NET unit tests with optional filter and hang detection (C# / .NET profile).',
  dotnet_format: 'Format or verify C# code style via dotnet format (C# / .NET profile).',
  dotnet_project: 'Run dotnet restore, clean, package/reference inspection, sln list, or SDK info.',
  cargo_check: 'Type-check a Rust crate or workspace via cargo check (Rust / Cargo profile).',
  cargo_build: 'Compile a Rust crate or binary target via cargo build (Rust / Cargo profile).',
  cargo_test: 'Run Rust unit and integration tests via cargo test (Rust / Cargo profile).',
  cargo_lint: 'Run cargo clippy lints or cargo fmt check/format (Rust / Cargo profile).',
  node_script: 'Run an allowlisted script defined in package.json via the configured package manager.',
  node_test: 'Run Node.js built-in tests (node --test) or the package manager test script.',
  node_typecheck: 'Run TypeScript type-checking via tsc --noEmit (Node.js / TS profile).',
  python_test: 'Run Python tests via python -m pytest with optional path, -k, or -m filters.',
  python_lint: 'Run ruff check or ruff format check/apply via python -m ruff (Python profile).',
  python_typecheck: 'Run static type-checking via pyright or mypy (Python profile).',
  available_paths: 'List configured local CLI executables, modes, paths, and live REPL session status.',
  execute: 'Run an allowlisted local CLI tool in one-shot, persistent REPL, or auto mode.',
  batch: 'Execute up to 15 tool calls in a single turn with parallel read waves and unified Undo.',
  read_batch: 'Execute up to 15 read-only tool calls in parallel in a single turn (readOnlyHint: true).'
};

function isToolAllowedByScope(tool, scopeSet) {
  if (!scopeSet) return true;
  if (SHELL_EXEC_TOOLS.has(tool.name) || PROFILE_EXEC_TOOLS.has(tool.name)) return scopeAllowsShell(scopeSet);
  if (SHELL_READ_TOOLS.has(tool.name) || BATCH_TOOLS.has(tool.name)) return scopeAllowsRead(scopeSet) || scopeAllowsShell(scopeSet);
  if (READ_ONLY_TOOLS.has(tool.name)) return scopeAllowsRead(scopeSet);
  return scopeAllowsWrite(scopeSet);
}

function requiredScopeForTool(tool) {
  if (SHELL_EXEC_TOOLS.has(tool.name) || PROFILE_EXEC_TOOLS.has(tool.name)) return 'mcp:shell';
  if (SHELL_READ_TOOLS.has(tool.name) || BATCH_TOOLS.has(tool.name)) return 'mcp:read';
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

function safePrefix(text, limit) {
  const s = String(text ?? '');
  const n = Math.max(0, Math.floor(Number(limit) || 0));
  if (n === 0) return '';
  if (s.length <= n) return s;
  return s.slice(0, n).replace(/[\uD800-\uDBFF]$/, '');
}

function safeSuffix(text, limit) {
  const s = String(text ?? '');
  const n = Math.max(0, Math.floor(Number(limit) || 0));
  if (n === 0) return '';
  if (s.length <= n) return s;
  return s.slice(s.length - n).replace(/^[\uDC00-\uDFFF]/, '');
}

function formatWrappedCommandOutput(prefix, rawOutput, maxOut, emptyFallback, redactFn) {
  const pfx = String(prefix ?? '');
  const cap = Math.max(0, Math.floor(Number(maxOut) || 0));
  const avail = cap - pfx.length;
  if (avail <= 0) return safePrefix(pfx, cap);
  const cleanRaw = redactFn ? redactFn(stripAnsi(rawOutput || '')) : stripAnsi(rawOutput || '');
  if (!cleanRaw) return pfx + safePrefix(emptyFallback, avail);
  return pfx + sliceCommandOutput(cleanRaw, avail);
}

function sliceHeadTail(str, headChars = 3000, tailChars = 12000) {
  const clean = stripAnsi(str);
  if (clean.length <= headChars + tailChars + 200) return clean;
  const omitted = clean.slice(headChars, clean.length - tailChars);
  const omittedLines = omitted.split('\n').length;
  return `${clean.slice(0, headChars)}\n\n[... omitted ${omitted.length.toLocaleString('en-US')} chars (${omittedLines.toLocaleString('en-US')} lines) ...]\n\n${clean.slice(clean.length - tailChars)}`;
}

const DIAGNOSTIC_LINE_PATTERNS = [
  /:\s*(?:fatal\s+)?error(?:\s+[A-Z0-9]+)?:/i,
  /\berror\s+TS\d+:/i,
  /^error(?:\[E\d+\])?:/,
  /^\s*(?:FAIL|FAILED|AssertionError|Unhandled exception|Traceback)\b/i
];

function isDiagnosticLine(line) {
  const s = String(line || '');
  if (!s.trim()) return false;
  for (const re of DIAGNOSTIC_LINE_PATTERNS) {
    if (re.test(s)) return true;
  }
  return false;
}

function sliceCommandOutput(str, maxChars = 20000) {
  const clean = stripAnsi(str);
  const cap = Math.max(1, Math.min(60000, Math.floor(Number(maxChars) || 20000)));
  if (clean.length <= cap) return clean;

  const minMarkerEstimate = 80;
  if (cap <= minMarkerEstimate + 20) {
    return safePrefix(clean, cap);
  }

  let headChars = Math.min(3000, Math.floor(cap * 0.15));
  let tailChars = Math.min(11000, Math.floor(cap * 0.55));
  if (headChars + tailChars + minMarkerEstimate > cap) {
    const avail = Math.max(0, cap - minMarkerEstimate);
    headChars = Math.floor(avail * 0.25);
    tailChars = avail - headChars;
  }

  let head = safePrefix(clean, headChars);
  let tail = safeSuffix(clean, tailChars);
  const omittedStart = head.length;
  const omittedEnd = Math.max(omittedStart, clean.length - tail.length);
  const omitted = clean.slice(omittedStart, omittedEnd);
  const omittedLinesArr = omitted.split('\n');
  const omittedLinesCount = omittedLinesArr.length;
  const headLineOffset = head.split('\n').length;

  const buildPlain = (h, t) => {
    const om = clean.slice(h.length, Math.max(h.length, clean.length - t.length));
    const omLines = om.split('\n').length;
    return `${h}\n\n[... omitted ${om.length.toLocaleString('en-US')} chars (${omLines.toLocaleString('en-US')} lines) ...]\n\n${t}`;
  };

  const buildWithDiag = (h, t, dLines, totalMatches) => {
    const extraNote = totalMatches > dLines.length ? ` (showing ${dLines.length} unique of ${totalMatches} total)` : '';
    return `${h}\n\n[... omitted ${omitted.length.toLocaleString('en-US')} chars (${omittedLinesCount.toLocaleString('en-US')} lines); extracted ${dLines.length} error/failure diagnostic line(s) from middle${extraNote} ...]\n${dLines.join('\n')}\n[... end extracted diagnostics ...]\n\n${t}`;
  };

  // Reserve space for diagnostic header/footer before collecting diagnostic lines
  const diagLines = [];
  const seenDiag = new Set();
  let totalDiagMatches = 0;
  const diagOverheadProbe = buildWithDiag(head, tail, [''], 9999).length;
  if (diagOverheadProbe < cap) {
    for (let i = 0; i < omittedLinesArr.length; i++) {
      const rawLine = omittedLinesArr[i];
      if (!isDiagnosticLine(rawLine)) continue;
      totalDiagMatches++;
      const key = rawLine.trim();
      if (seenDiag.has(key)) continue;
      seenDiag.add(key);
      const lineNum = headLineOffset + i;
      const formatted = `L${lineNum}: ${rawLine.trimEnd().slice(0, 400)}`;
      diagLines.push(formatted);
      if (buildWithDiag(head, tail, diagLines, Math.max(totalDiagMatches, diagLines.length)).length > cap) {
        diagLines.pop();
        if (diagLines.length === 0) {
          const room = cap - buildWithDiag(head, tail, [''], Math.max(totalDiagMatches, 1)).length;
          if (room > 10) {
            diagLines.push(safePrefix(formatted, room - 3) + '...');
          }
        }
        break;
      }
    }
    // Count remaining diagnostic matches for accurate totalMatches note
    if (diagLines.length > 0) {
      let allMatches = 0;
      for (let i = 0; i < omittedLinesArr.length; i++) {
        if (isDiagnosticLine(omittedLinesArr[i])) allMatches++;
      }
      totalDiagMatches = allMatches;
      while (diagLines.length > 0 && buildWithDiag(head, tail, diagLines, totalDiagMatches).length > cap) {
        diagLines.pop();
      }
      if (diagLines.length > 0) {
        return buildWithDiag(head, tail, diagLines, totalDiagMatches);
      }
    }
  }

  let plain = buildPlain(head, tail);
  if (plain.length > cap) {
    const excess = plain.length - cap;
    if (tail.length > excess) {
      tail = safeSuffix(clean, tail.length - excess);
    } else {
      const remExcess = excess - tail.length;
      tail = '';
      head = safePrefix(clean, Math.max(0, head.length - remExcess));
    }
    plain = buildPlain(head, tail);
    if (plain.length > cap) {
      return safePrefix(clean, cap);
    }
  }
  return plain;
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
  } else if (t === 'number' || t === 'integer') {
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
  } else if (t === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(`Invalid ${fieldPath}: expected boolean`);
  } else if (t === 'array') {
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
  } else if (t === 'object') {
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
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    throw new Error(`Invalid ${fieldPath}: expected one of ${schema.enum.join(', ')}`);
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

function fetchUrl(url, hops = 0, maxDownloadBytes = 500000, totalTimeoutMs = 30000, deadlineMs = 0) {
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

    const effectiveDeadline = deadlineMs || (Date.now() + totalTimeoutMs);
    const remainingMs = effectiveDeadline - Date.now();
    if (remainingMs <= 0) return reject(new Error('Request exceeded total timeout'));

    let settled = false;
    let activeReq = null;
    const totalTimer = setTimeout(() => {
      try { activeReq?.destroy(); } catch {}
      finish(new Error('Request exceeded total timeout'));
    }, remainingMs);
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(totalTimer);
      if (err) reject(err);
      else resolve(value);
    };

    const resolveTarget = net.isIP(host)
      ? Promise.resolve([{ address: host, family: net.isIP(host) }])
      : dns.promises.lookup(host, { all: true });

    resolveTarget.then(addrs => {
      if (settled) return;
      if (!addrs || !addrs.length) return finish(new Error('DNS lookup returned no addresses'));
      if (addrs.some(a => isPrivateHost(a.address))) {
        return finish(new Error('Blocked: host resolves to a private/loopback address'));
      }
      const validatedAddrs = addrs.map(a => ({ address: a.address, family: a.family }));
      const pinnedLookup = (_hostname, options, cb) => {
        if (typeof options === 'function') return options(null, validatedAddrs[0].address, validatedAddrs[0].family);
        if (options && options.all) return cb(null, validatedAddrs);
        return cb(null, validatedAddrs[0].address, validatedAddrs[0].family);
      };
      const req = https.get(cleanUrl, {
        headers: { 'User-Agent': 'easy-mcp' },
        timeout: Math.min(20000, Math.max(1, effectiveDeadline - Date.now())),
        lookup: pinnedLookup,
        autoSelectFamily: true
      }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          let nextUrlObj;
          try { nextUrlObj = new URL(res.headers.location, cleanUrl); }
          catch { return finish(new Error('Invalid redirect URL')); }
          if (nextUrlObj.username || nextUrlObj.password) {
            return finish(new Error('Blocked: redirect target contains embedded credentials'));
          }
          clearTimeout(totalTimer);
          return fetchUrl(nextUrlObj.toString(), hops + 1, maxDownloadBytes, totalTimeoutMs, effectiveDeadline).then(v => finish(null, v), e => finish(e));
        }
        const statusCode = res.statusCode || 0;
        const contentType = String(res.headers['content-type'] || '').split(';')[0].trim();
        const chunks = [];
        let totalBytes = 0;
        res.on('data', d => {
          const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
          const remaining = maxDownloadBytes - totalBytes;
          if (remaining <= 0) return;
          if (buf.length >= remaining) {
            chunks.push(buf.subarray(0, remaining));
            totalBytes += remaining;
            res.destroy();
            finish(null, { statusCode, contentType, finalUrl: cleanUrl, body: Buffer.concat(chunks, totalBytes).toString('utf8') });
            return;
          }
          chunks.push(buf);
          totalBytes += buf.length;
        });
        res.on('end', () => finish(null, { statusCode, contentType, finalUrl: cleanUrl, body: Buffer.concat(chunks, totalBytes).toString('utf8') }));
        res.on('error', err => finish(err));
      });
      activeReq = req;
      req.on('timeout', () => { req.destroy(); finish(new Error('Request timed out')); });
      req.on('error', err => finish(err));
    }).catch(err => finish(new Error(`DNS lookup failed: ${err.message}`)));
  });
}

function extractFileOutline(text, absPath, maxChars = 15000) {
  const ext = path.extname(absPath).toLowerCase();
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const symbols = [];
  const MAX_SYMBOLS = 200;
  const MAX_OUTLINE_CHARS = Math.max(0, Math.floor(Number(maxChars) || 15000));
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
  } else if (ext === '.cs') {
    const csSkip = new Set(['if', 'for', 'foreach', 'while', 'switch', 'catch', 'using', 'lock', 'fixed', 'return', 'new', 'throw', 'await']);
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
      if (/^namespace\s+[A-Za-z_][\w.]*\s*[;{]?/.test(trimmed)) {
        if (!push(i + 1, trimmed.replace(/\s*\{\s*$/, ''))) break;
      } else if (/^(?:(?:public|internal|private|protected|file|static|abstract|sealed|partial|readonly|ref|unsafe|new)\s+)*(?:record\s+(?:class|struct)|class|struct|interface|enum|delegate)\s+[A-Za-z_][\w<>,\s]*/.test(trimmed)) {
        if (!push(i + 1, trimmed.replace(/\s*\{\s*$/, ''))) break;
      } else if (/^\[(?:Http(?:Get|Post|Put|Delete|Patch)|Route|Fact|Theory|Test|TestMethod)\b/.test(trimmed)) {
        if (!push(i + 1, trimmed)) break;
      } else if (/^(?:(?:public|internal|private|protected|static|virtual|override|abstract|sealed|async|extern|unsafe|new|partial)\s+)+(?:[\w<>?[\],.]+\s+)+([A-Za-z_]\w*)\s*(?:<[^>]+>)?\s*\([^;]*\)\s*(?:where\b[^{;]*)?(?:\{|=>|$)/.test(trimmed)) {
        const m = trimmed.match(/([A-Za-z_]\w*)\s*(?:<[^>]+>)?\s*\(/);
        if (m && !csSkip.has(m[1]) && !push(i + 1, trimmed.replace(/\s*\{\s*$/, ''))) break;
      } else if (/^(?:(?:public|internal|private|protected|static|virtual|override|abstract|required|new)\s+)+[\w<>?[\],.]+\s+[A-Za-z_]\w*\s*\{\s*(?:get|set|init)\b/.test(trimmed)) {
        if (!push(i + 1, trimmed)) break;
      }
    }
  } else if (ext === '.csproj' || ext === '.fsproj' || ext === '.vbproj') {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (/^<(?:TargetFrameworks?|PackageReference|ProjectReference)\b/.test(trimmed)) {
        if (!push(i + 1, trimmed)) break;
      }
    }
  } else if (ext === '.sln') {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (/^Project\s*\(/.test(trimmed)) {
        if (!push(i + 1, trimmed)) break;
      }
    }
  } else if (ext === '.java') {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
      if (/^(?:package\s+[A-Za-z_][\w.]*;|(?:(?:public|private|protected|abstract|final|sealed|non-sealed|static)\s+)*(?:class|interface|enum|record)\s+[A-Za-z_]\w*|(?:(?:public|private|protected|static|final|synchronized|abstract|default|native)\s+)+(?:<[^>]+>\s+)?[\w<>?[\],.]+\s+[A-Za-z_]\w*\s*\([^;]*\)\s*(?:throws\s+[\w.,\s]+)?\{?)/.test(trimmed)) {
        if (!push(i + 1, trimmed.replace(/\s*\{\s*$/, ''))) break;
      }
    }
  } else if (['.c', '.h', '.cpp', '.hpp', '.cc', '.cxx', '.hh'].includes(ext)) {
    const cSkip = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'sizeof']);
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
      if (/^(?:namespace\s+[A-Za-z_]\w*|(?:template\s*<[^>]+>\s*)?(?:class|struct|enum(?:\s+class)?|union)\s+[A-Za-z_]\w*|#define\s+[A-Za-z_]\w*)/.test(trimmed)) {
        if (!push(i + 1, trimmed.replace(/\s*\{\s*$/, ''))) break;
      } else if (/^(?:(?:static|inline|virtual|extern|constexpr|const|unsigned|signed|struct)\s+)*[\w:*&<>]+\s+[A-Za-z_~][\w:~]*\s*\([^;]*\)\s*(?:const\s*)?(?:noexcept\s*)?(?:override\s*)?\{/.test(trimmed)) {
        const m = trimmed.match(/([A-Za-z_~]\w*)\s*\(/);
        if (m && !cSkip.has(m[1]) && !push(i + 1, trimmed.replace(/\s*\{\s*$/, ''))) break;
      }
    }
  } else if (ext === '.sql') {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (/^CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(?:TABLE|VIEW|INDEX|UNIQUE\s+INDEX|FUNCTION|PROCEDURE|TRIGGER|SCHEMA|TYPE)\b/i.test(trimmed)) {
        if (!push(i + 1, trimmed)) break;
      }
    }
  } else if (ext === '.yml' || ext === '.yaml') {
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/^[A-Za-z0-9_.-]+\s*:/.test(l)) {
        if (!push(i + 1, l.trim())) break;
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
  const totalLines = fileLines.length;
  if (!totalLines || (totalLines === 1 && fileLines[0] === '')) return null;
  const oldLines = normOld.split('\n');
  const isBoilerplateLine = (s) => !s || s.length < 4 || /^[{}\[\]();,]+$/.test(s);
  const trimmedOldSet = new Set(oldLines.map(l => l.trim()).filter(l => !isBoilerplateLine(l)));
  const trimmedOldArr = [...trimmedOldSet];
  const oldToks = new Set((normOld.match(/[A-Za-z0-9_$-]{3,}/g) || []).map(t => t.toLowerCase()));
  if (!trimmedOldArr.length && !oldToks.size) return null;

  // Document frequency across lines in the file for IDF weighting
  const df = new Map();
  const lineTokenSets = new Array(totalLines);
  for (let i = 0; i < totalLines; i++) {
    const raw = fileLines[i];
    const toks = raw.match(/[A-Za-z0-9_$-]{3,}/g);
    if (!toks) { lineTokenSets[i] = null; continue; }
    const set = new Set();
    for (const t of toks) {
      const low = t.toLowerCase();
      if (!set.has(low)) {
        set.add(low);
        df.set(low, (df.get(low) || 0) + 1);
      }
    }
    lineTokenSets[i] = set;
  }
  const idfOf = (tok) => Math.log2((totalLines + 1) / ((df.get(tok) || 0) + 1));

  // Compute max plausible token score from old_text to calibrate confidence threshold
  const oldIdfs = [...oldToks]
    .filter(t => df.has(t))
    .map(t => idfOf(t))
    .sort((a, b) => b - a);
  const maxTokenSignal = oldIdfs.slice(0, 8).reduce((s, v) => s + v, 0);

  const scores = new Float64Array(totalLines);
  const hasExactNonBoilerplate = new Uint8Array(totalLines);
  for (let i = 0; i < totalLines; i++) {
    const trimmed = fileLines[i].trim();
    if (!trimmed) continue;
    let s = 0;
    if (!isBoilerplateLine(trimmed)) {
      if (trimmedOldSet.has(trimmed)) {
        s += 12;
        hasExactNonBoilerplate[i] = 1;
      } else {
        for (const ol of trimmedOldArr) {
          if (ol.length >= 6 && (trimmed.includes(ol) || ol.includes(trimmed))) {
            s += 6;
            break;
          }
        }
      }
    }
    const lineSet = lineTokenSets[i];
    if (lineSet && oldToks.size) {
      let tokScore = 0;
      for (const tok of oldToks) {
        if (lineSet.has(tok)) {
          const w = idfOf(tok);
          // Discount ultra-common tokens appearing in >30% of lines
          if ((df.get(tok) || 0) / totalLines <= 0.3 || totalLines <= 12) {
            tokScore += w;
          }
        }
      }
      s += Math.min(tokScore, 12);
    }
    scores[i] = s;
  }

  const winSize = Math.min(totalLines, Math.max(Math.min(oldLines.length + 4, 14), 6));
  let curSum = 0;
  let curExact = 0;
  for (let i = 0; i < winSize; i++) {
    curSum += scores[i];
    curExact += hasExactNonBoilerplate[i];
  }
  let bestSum = curSum;
  let bestExact = curExact;
  let bestStart = 0;
  for (let i = winSize; i < totalLines; i++) {
    curSum += scores[i] - scores[i - winSize];
    curExact += hasExactNonBoilerplate[i] - hasExactNonBoilerplate[i - winSize];
    if (curSum > bestSum) {
      bestSum = curSum;
      bestExact = curExact;
      bestStart = i - winSize + 1;
    }
  }
  const minThreshold = bestExact > 0 ? 6 : Math.max(2.5, Math.min(8, maxTokenSignal * 0.35));
  if (bestSum < minThreshold) return null;
  const startLine = bestStart + 1;
  const endLine = Math.min(totalLines, bestStart + winSize);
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

function computeMatchHunkSpan(srcText, pos, normOld, normNew, rawLen = normOld.length) {
  const raw = lineSpanAt(srcText, pos, rawLen);
  const oldLines = normOld.split('\n').length;
  const newLines = normNew.split('\n').length;
  const delta = newLines - oldLines;

  let startLine = raw.startLine;
  let endLine = raw.endLine;
  let isInsertOnly = false;

  const atLineStart = pos === 0 || srcText[pos - 1] === '\n';
  if (normOld.endsWith('\n') && (normNew.endsWith('\n') || (normNew === '' && atLineStart))) {
    endLine -= 1;
  }
  if (normOld.startsWith('\n') && normNew.startsWith('\n')) {
    startLine += 1;
  }
  if (endLine < startLine) {
    isInsertOnly = true;
    startLine = endLine;
  }

  return {
    startLine,
    endLine,
    rawStartLine: raw.startLine,
    rawEndLine: raw.endLine,
    oldLines,
    newLines,
    delta,
    isInsertOnly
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
    const normOld1 = o.replace(/\r\n/g, '\n');
    const normNew1 = n.replace(/\r\n/g, '\n');
    const spans = exactPos.map(pos => computeMatchHunkSpan(text, pos, normOld1, normNew1, o.length));
    const { startLine, endLine } = lineSpanAt(text, exactPos[0], o.length);
    const effNew = hadCrlf ? n.replace(/\r?\n/g, '\r\n') : n;
    const updated = replaceAll ? text.split(o).join(effNew) : (text.slice(0, exactPos[0]) + effNew + text.slice(exactPos[0] + o.length));
    return {
      text: updated,
      spans,
      info: {
        startLine, endLine, oldLines: normOld1.split('\n').length, newLines: normNew1.split('\n').length,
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
    const spans = normPos.map(pos => computeMatchHunkSpan(normText, pos, normOld, normNew, normOld.length));
    const { startLine, endLine } = lineSpanAt(normText, normPos[0], normOld.length);
    let updated = replaceAll ? normText.split(normOld).join(normNew) : (normText.slice(0, normPos[0]) + normNew + normText.slice(normPos[0] + normOld.length));
    if (hadCrlf) updated = updated.replace(/\n/g, '\r\n');
    return {
      text: updated,
      spans,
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
    const spans = matchedStarts.map(st => ({
      startLine: st + 1,
      endLine: st + trimmedOldLines.length,
      rawStartLine: st + 1,
      rawEndLine: st + trimmedOldLines.length,
      oldLines: trimmedOldLines.length,
      newLines: newLinesArr.length,
      delta: newLinesArr.length - trimmedOldLines.length,
      isInsertOnly: false
    }));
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
      spans,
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

  // Pass 4: Uniform leading-indentation delta match (preserves file indentation)
  const strippedFileLines = fileLines.map(l => l.trim());
  const strippedOldLines = oldLines.map(l => l.trim());
  const hasNonEmptyOldLine = strippedOldLines.some(l => l.length > 0);
  if (hasNonEmptyOldLine && strippedOldLines.length <= strippedFileLines.length) {
    const indentMatches = [];
    for (let i = 0; i <= strippedFileLines.length - strippedOldLines.length; i++) {
      let ok = true;
      let deltaMode = null;
      let deltaPrefix = '';
      for (let j = 0; j < strippedOldLines.length; j++) {
        if (strippedFileLines[i + j] !== strippedOldLines[j]) { ok = false; break; }
        if (strippedOldLines[j].length === 0) continue;
        const fIndent = (fileLines[i + j].match(/^[ \t]*/) || [''])[0];
        const oIndent = (oldLines[j].match(/^[ \t]*/) || [''])[0];
        let curMode = 'none';
        let curPrefix = '';
        if (fIndent === oIndent) {
          curMode = 'none';
        } else if (fIndent.endsWith(oIndent)) {
          curMode = 'add';
          curPrefix = fIndent.slice(0, fIndent.length - oIndent.length);
        } else if (oIndent.endsWith(fIndent)) {
          curMode = 'remove';
          curPrefix = oIndent.slice(0, oIndent.length - fIndent.length);
        } else {
          ok = false;
          break;
        }
        if (deltaMode === null) {
          deltaMode = curMode;
          deltaPrefix = curPrefix;
        } else if (deltaMode !== curMode || deltaPrefix !== curPrefix) {
          ok = false;
          break;
        }
      }
      if (ok && deltaMode !== null) {
        indentMatches.push({ start: i, deltaMode, deltaPrefix });
        i += strippedOldLines.length - 1;
      }
    }
    if (indentMatches.length > 0) {
      if (!replaceAll && indentMatches.length > 1) {
        const lines = indentMatches.map(m => m.start + 1);
        throw new Error(`${prefix}old_text matched ${lines.length} times in ${relPath} (lines ${lines.join(', ')}). Include 2–3 surrounding lines so the match is unique, or pass replace_all: true.`);
      }
      const rawNewLines = normNew.split('\n');
      const adjustNewLines = (deltaMode, deltaPrefix) => rawNewLines.map(line => {
        if (!line.trim()) return '';
        if (deltaMode === 'add') return deltaPrefix + line;
        if (deltaMode === 'remove' && line.startsWith(deltaPrefix)) return line.slice(deltaPrefix.length);
        return line;
      });
      const spans = indentMatches.map(m => ({
        startLine: m.start + 1,
        endLine: m.start + strippedOldLines.length,
        rawStartLine: m.start + 1,
        rawEndLine: m.start + strippedOldLines.length,
        oldLines: strippedOldLines.length,
        newLines: rawNewLines.length,
        delta: rawNewLines.length - strippedOldLines.length,
        isInsertOnly: false
      }));
      const outLines = [];
      let cursor = 0;
      for (const m of indentMatches) {
        outLines.push(...fileLines.slice(cursor, m.start), ...adjustNewLines(m.deltaMode, m.deltaPrefix));
        cursor = m.start + strippedOldLines.length;
      }
      outLines.push(...fileLines.slice(cursor));
      let updated = outLines.join('\n');
      if (hadCrlf) updated = updated.replace(/\n/g, '\r\n');
      const firstAdj = adjustNewLines(indentMatches[0].deltaMode, indentMatches[0].deltaPrefix).join('\n');
      return {
        text: updated,
        spans,
        info: {
          startLine: indentMatches[0].start + 1,
          endLine: indentMatches[0].start + strippedOldLines.length,
          oldLines: strippedOldLines.length,
          newLines: rawNewLines.length,
          occurrences: indentMatches.length,
          mode: 'indent-adjusted',
          ...buildDiffTextMeta(
            fileLines.slice(indentMatches[0].start, indentMatches[0].start + strippedOldLines.length).join('\n'),
            firstAdj,
            indentMatches.length
          )
        }
      };
    }
  }

  const newAlreadyNote = (() => {
    const trimmedNew = normNew.trim();
    if (!trimmedNew || (trimmedNew.length < 8 && !trimmedNew.includes('\n'))) return '';
    const newPos = findAllOccurrences(normText, normNew);
    if (!newPos.length) return '';
    const spans = newPos.slice(0, 3).map(pos => {
      const sp = lineSpanAt(normText, pos, normNew.length);
      return sp.startLine === sp.endLine ? `line ${sp.startLine}` : `lines ${sp.startLine}–${sp.endLine}`;
    });
    return `\nNote: new_text already appears on disk at ${spans.join(', ')} — this edit may already be applied.`;
  })();

  const closest = findClosestRegion(normText, normOld);
  if (closest) {
    throw new Error(
      `${prefix}old_text not found in ${relPath} (${fileLines.length} lines). Closest region on disk (lines ${closest.startLine}–${closest.endLine}):\n` +
      `${closest.snippet}${newAlreadyNote}\n` +
      `Hint: The file may have changed or never been written. Call read_file to inspect the current content, or retry edit_file using the exact lines above.`
    );
  }
  throw new Error(
    `${prefix}old_text not found in ${relPath} (${fileLines.length} lines).${newAlreadyNote}\n` +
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
  const hasEnd = item.end_line !== undefined && item.end_line !== null;
  if (hasInsertAfter && (hasStart || hasEnd)) {
    throw new Error(`${prefix}Cannot combine insert_after_line with start_line or end_line.`);
  }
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

function sortAppliedHunks(hunks) {
  hunks.sort((a, b) => {
    const ka = a.isInsertOnly ? a.origStart + 0.5 : a.origStart;
    const kb = b.isInsertOnly ? b.origStart + 0.5 : b.origStart;
    return ka - kb;
  });
}

function formatHunkOrigSpan(h) {
  if (h.isInsertOnly) return `insert after line ${h.origStart}`;
  return h.origStart === h.origEnd ? `line ${h.origStart}` : `lines ${h.origStart}–${h.origEnd}`;
}

function recordCurrentBufferHunk(appliedHunks, span, editLabel) {
  let runningDelta = 0;
  const mapped = appliedHunks.map((h) => {
    let curStart, curEnd, curLen;
    if (h.isInsertOnly) {
      curLen = h.delta;
      curStart = h.origStart + runningDelta + 1;
      curEnd = h.origStart + runningDelta + curLen;
    } else {
      const origLen = h.origEnd - h.origStart + 1;
      curLen = origLen + h.delta;
      curStart = h.origStart + runningDelta;
      curEnd = curStart + curLen - 1;
    }
    const entry = { h, curStart, curEnd, curLen, deltaBefore: runningDelta, deltaAfter: runningDelta + h.delta };
    runningDelta += h.delta;
    return entry;
  });

  const mStart = span.startLine;
  const mEnd = span.endLine;
  const mDelta = span.delta;

  if (span.isInsertOnly) {
    const above = [];
    const overlapped = [];
    for (const e of mapped) {
      if (e.curLen > 0) {
        if (e.curEnd <= mStart) above.push(e);
        else if (e.curStart <= mStart && mStart < e.curEnd) overlapped.push(e);
      } else if (e.curStart <= mStart) {
        above.push(e);
      }
    }
    if (overlapped.length > 0) {
      const target = overlapped[0].h;
      target.delta += mDelta;
      return { origStart: target.origStart, origEnd: target.origEnd, isInsertOnly: target.isInsertOnly };
    }
    const deltaBefore = above.length ? above[above.length - 1].deltaAfter : 0;
    const origAfter = mStart - deltaBefore;
    const existingInsert = appliedHunks.find(h => h.isInsertOnly && h.origStart === origAfter);
    if (existingInsert) {
      existingInsert.delta += mDelta;
    } else {
      appliedHunks.push({ origStart: origAfter, origEnd: origAfter, delta: mDelta, editLabel, isInsertOnly: true });
      sortAppliedHunks(appliedHunks);
    }
    return { origStart: origAfter, origEnd: origAfter, isInsertOnly: true };
  }

  const above = [];
  const overlapped = [];
  for (const e of mapped) {
    if (e.curLen > 0 ? e.curEnd < mStart : e.curStart <= mStart) {
      above.push(e);
    } else if (e.curStart <= mEnd) {
      overlapped.push(e);
    }
  }

  const deltaBefore = above.length ? above[above.length - 1].deltaAfter : 0;
  if (overlapped.length === 0) {
    const origStart = mStart - deltaBefore;
    const origEnd = mEnd - deltaBefore;
    appliedHunks.push({ origStart, origEnd, delta: mDelta, editLabel, isInsertOnly: false });
    sortAppliedHunks(appliedHunks);
    return { origStart, origEnd, isInsertOnly: false };
  }

  if (overlapped.length === 1 && overlapped[0].h.isInsertOnly && mStart >= overlapped[0].curStart && mEnd <= overlapped[0].curEnd) {
    const target = overlapped[0].h;
    target.delta += mDelta;
    return { origStart: target.origStart, origEnd: target.origEnd, isInsertOnly: true };
  }

  const first = overlapped[0];
  const last = overlapped[overlapped.length - 1];
  const origStart = (first.curLen === 0 || mStart < first.curStart)
    ? (mStart - deltaBefore)
    : (first.h.isInsertOnly ? first.h.origStart + 1 : first.h.origStart);
  const origEnd = (last.curLen === 0 || mEnd > last.curEnd)
    ? (mEnd - last.deltaAfter)
    : last.h.origEnd;
  const combinedDelta = mDelta + overlapped.reduce((s, e) => s + e.h.delta, 0);

  const toRemove = new Set(overlapped.map(e => e.h));
  for (let i = appliedHunks.length - 1; i >= 0; i--) {
    if (toRemove.has(appliedHunks[i])) appliedHunks.splice(i, 1);
  }
  appliedHunks.push({ origStart, origEnd, delta: combinedDelta, editLabel, isInsertOnly: false });
  sortAppliedHunks(appliedHunks);
  return { origStart, origEnd, isInsertOnly: false };
}

function applyFileEditBatch(origText, items, relPath, {
  defaultReplaceAll = false,
  prefixOf = (idx) => (items.length > 1 ? `Edit #${idx + 1}: ` : ''),
  labelOf = (idx) => `Edit #${idx + 1}`,
  lineCoordsMode = 'original'
} = {}) {
  const isLineItem = (it) => it && it.old_text === undefined && (it.start_line !== undefined || it.insert_after_line !== undefined);
  const allLineMode = items.length > 0 && items.every(isLineItem);

  // Case 3: Explicit sequential coordinate mode (no bottom-up sort, no auto-shifting)
  if (lineCoordsMode === 'sequential') {
    let text = origText;
    const applied = [];
    let netDelta = 0;
    for (let i = 0; i < items.length; i++) {
      const item = items[i] || {};
      const prefix = prefixOf(i);
      if (item.old_text !== undefined) {
        const o = item.old_text;
        const n = item.new_text;
        const repAll = !!(item.replace_all ?? defaultReplaceAll);
        if (typeof o !== 'string' || o.length === 0) throw new Error(`${prefix}old_text must be a non-empty string`);
        if (typeof n !== 'string') throw new Error(`${prefix}new_text must be a string`);
        const res = applySingleEdit(text, o, n, repAll, prefix, relPath);
        text = res.text;
        const delta = res.spans.reduce((s, sp) => s + sp.delta, 0);
        netDelta += delta;
        res.info.origStartLine = res.info.startLine;
        res.info.origEndLine = res.info.endLine;
        res.info.finalStartLine = res.info.startLine;
        res.info.finalEndLine = res.info.startLine + Math.max(0, res.info.newLines - 1);
        res.info.lineShift = 0;
        res.info.delta = delta;
        applied.push(res.info);
      } else {
        const res = applyLineRangeEdit(text, item, prefix, relPath);
        text = res.text;
        const delta = res.info.newLines - res.info.oldLines;
        netDelta += delta;
        res.info.origStartLine = res.info.startLine;
        res.info.origEndLine = res.info.mode === 'insert-after' ? res.info.afterLine : res.info.endLine;
        if (res.info.mode === 'insert-after') res.info.origAfterLine = res.info.afterLine;
        res.info.finalStartLine = res.info.startLine;
        res.info.finalEndLine = (res.info.mode === 'line-range' && res.info.newLines === 0)
          ? res.info.startLine - 1
          : (res.info.startLine + Math.max(0, res.info.newLines - 1));
        res.info.lineShift = 0;
        res.info.delta = delta;
        applied.push(res.info);
      }
    }
    return { text, applied, netDelta };
  }

  // Case 1: Pure line-range / insert-after batch in original coordinates (bottom-up splicing)
  if (allLineMode) {
    const hadCrlf = /\r\n/.test(origText);
    const origLines = origText.replace(/\r\n/g, '\n').split('\n');
    const parsed = items.map((item, idx) => ({
      idx,
      label: labelOf(idx),
      spec: parseLineRangeItem(origLines, item, prefixOf(idx), relPath)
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
          throw new Error(`Overlapping line edits detected between ${parsed[i].label} and ${parsed[j].label} in ${relPath}. Combine them or use non-overlapping ranges.`);
        }
      }
    }

    const asc = [...parsed].sort((a, b) => a.spec.sortKey - b.spec.sortKey);
    const coordByIdx = new Array(items.length);
    let runningDelta = 0;
    for (const entry of asc) {
      const spec = entry.spec;
      const normNew = spec.newText.replace(/\r\n/g, '\n');
      const newLinesCount = (spec.mode === 'line-range' && normNew === '') ? 0 : normNew.split('\n').length;
      const oldLinesCount = spec.deleteCount;
      const delta = newLinesCount - oldLinesCount;
      const lineShift = runningDelta;
      let origStartLine, origEndLine, finalStartLine, finalEndLine;
      if (spec.mode === 'insert-after') {
        origStartLine = spec.afterLine + 1;
        origEndLine = spec.afterLine;
        finalStartLine = spec.afterLine + runningDelta + 1;
        finalEndLine = spec.afterLine + runningDelta + newLinesCount;
      } else if (newLinesCount === 0) {
        origStartLine = spec.startLine;
        origEndLine = spec.endLine;
        finalStartLine = spec.startLine + runningDelta;
        finalEndLine = finalStartLine - 1;
      } else {
        origStartLine = spec.startLine;
        origEndLine = spec.endLine;
        finalStartLine = spec.startLine + runningDelta;
        finalEndLine = finalStartLine + newLinesCount - 1;
      }
      coordByIdx[entry.idx] = {
        origStartLine,
        origEndLine,
        origAfterLine: spec.mode === 'insert-after' ? spec.afterLine : undefined,
        finalStartLine,
        finalEndLine,
        lineShift,
        delta
      };
      runningDelta += delta;
    }

    const ordered = [...parsed].sort((a, b) => b.spec.sortKey - a.spec.sortKey);
    let curLines = origLines;
    const infoByIdx = new Array(items.length);
    for (const entry of ordered) {
      const res = applyParsedLineEdit(curLines, entry.spec);
      curLines = res.lines;
      Object.assign(res.info, coordByIdx[entry.idx]);
      infoByIdx[entry.idx] = res.info;
    }
    let text = curLines.join('\n');
    if (hadCrlf) text = text.replace(/\n/g, '\r\n');
    return { text, applied: infoByIdx, netDelta: runningDelta };
  }

  // Case 2: Mixed (old_text + line-range/insert-after) or pure old_text batch in original coordinates
  const origTotal = origText.replace(/\r\n/g, '\n').split('\n').length;
  let text = origText;
  const appliedHunks = [];
  const applied = [];
  const editRecords = [];

  const origToCurrentShift = (origAnchor, isInsertAfter) => {
    let shift = 0;
    for (const h of appliedHunks) {
      if (isInsertAfter) {
        if (h.origEnd < origAnchor || (!h.isInsertOnly && h.origEnd === origAnchor)) {
          shift += h.delta;
        }
      } else if (h.origEnd < origAnchor) {
        shift += h.delta;
      }
    }
    return shift;
  };

  for (let i = 0; i < items.length; i++) {
    const item = items[i] || {};
    const prefix = prefixOf(i);
    const editLabel = labelOf(i);

    if (item.old_text !== undefined) {
      const o = item.old_text;
      const n = item.new_text;
      const repAll = !!(item.replace_all ?? defaultReplaceAll);
      if (typeof o !== 'string' || o.length === 0) throw new Error(`${prefix}old_text must be a non-empty string`);
      if (typeof n !== 'string') throw new Error(`${prefix}new_text must be a string`);
      const res = applySingleEdit(text, o, n, repAll, prefix, relPath);
      text = res.text;

      // Map matched spans descending so lower spans do not disturb current-buffer indices of upper spans
      const mappedSpans = new Array(res.spans.length);
      for (let s = res.spans.length - 1; s >= 0; s--) {
        mappedSpans[s] = recordCurrentBufferHunk(appliedHunks, res.spans[s], editLabel);
      }
      const firstMapped = mappedSpans[0];
      const totalDelta = res.spans.reduce((acc, sp) => acc + sp.delta, 0);
      res.info.origStartLine = firstMapped.isInsertOnly ? firstMapped.origStart + 1 : firstMapped.origStart;
      res.info.origEndLine = firstMapped.origEnd;
      res.info.lineShift = 0;
      res.info.delta = totalDelta;
      applied.push(res.info);
      editRecords.push({
        info: res.info,
        isInsertAfter: firstMapped.isInsertOnly,
        origAfter: firstMapped.isInsertOnly ? firstMapped.origStart : undefined,
        origStart: firstMapped.origStart,
        origEnd: firstMapped.origEnd,
        firstSpanDelta: res.spans[0].delta
      });
    } else {
      const hasInsertAfter = item.insert_after_line !== undefined && item.insert_after_line !== null;
      const hasStart = item.start_line !== undefined && item.start_line !== null;
      const hasEnd = item.end_line !== undefined && item.end_line !== null;
      if (hasInsertAfter && (hasStart || hasEnd)) {
        throw new Error(`${prefix}Cannot combine insert_after_line with start_line or end_line.`);
      }
      if (!hasInsertAfter && !hasStart) {
        throw new Error(`${prefix}Provide either old_text + new_text (search/replace mode) OR start_line[/end_line] or insert_after_line + new_text (line-range mode).`);
      }
      if (typeof item.new_text !== 'string') {
        throw new Error(`${prefix}new_text must be a string`);
      }

      let isInsertAfter = false;
      let isShorthandInsert = false;
      let origAfter = 0;
      let origStart = 0;
      let origEnd = 0;

      if (hasInsertAfter) {
        origAfter = Math.floor(Number(item.insert_after_line));
        if (!Number.isFinite(origAfter) || origAfter < 0 || origAfter > origTotal) {
          throw new Error(`${prefix}insert_after_line (${item.insert_after_line}) is out of bounds for ${relPath} (0..${origTotal}).`);
        }
        isInsertAfter = true;
      } else {
        origStart = Math.floor(Number(item.start_line));
        origEnd = hasEnd ? Math.floor(Number(item.end_line)) : origStart;
        if (!Number.isFinite(origStart) || !Number.isFinite(origEnd)) {
          throw new Error(`${prefix}start_line and end_line must be integers`);
        }
        if (origEnd === origStart - 1) {
          if (origStart < 1 || origStart > origTotal + 1) {
            throw new Error(`${prefix}start_line (${origStart}) is out of bounds for ${relPath} (1..${origTotal + 1}).`);
          }
          isInsertAfter = true;
          isShorthandInsert = true;
          origAfter = origStart - 1;
        } else if (origStart < 1 || origEnd < origStart || origEnd > origTotal) {
          throw new Error(`${prefix}Line range ${origStart}..${origEnd} is out of bounds for ${relPath} (1..${origTotal}).`);
        }
      }

      // Overlap detection against prior hunks in original coordinates
      for (const h of appliedHunks) {
        let overlap = false;
        if (isInsertAfter) {
          overlap = h.isInsertOnly
            ? (h.origStart === origAfter)
            : (origAfter >= h.origStart && origAfter < h.origEnd);
        } else {
          overlap = h.isInsertOnly
            ? (h.origStart >= origStart && h.origStart < origEnd)
            : (h.origStart <= origEnd && origStart <= h.origEnd);
        }
        if (overlap) {
          const curDesc = isInsertAfter
            ? `insert after line ${origAfter}`
            : (origStart === origEnd ? `line ${origStart}` : `lines ${origStart}–${origEnd}`);
          throw new Error(`Overlapping edits detected between ${h.editLabel} (original ${formatHunkOrigSpan(h)}) and ${editLabel} (original ${curDesc}) in ${relPath}. Combine them or use non-overlapping ranges.`);
        }
      }

      const shift = origToCurrentShift(isInsertAfter ? origAfter : origStart, isInsertAfter);
      if (isInsertAfter ? (origAfter + shift < 0) : (origStart + shift < 1)) {
        throw new Error(`${prefix}Auto-shifted target line became out of bounds in ${relPath}.`);
      }

      const adjItem = { ...item };
      if (hasInsertAfter) {
        adjItem.insert_after_line = origAfter + shift;
      } else if (isShorthandInsert) {
        adjItem.start_line = origStart + shift;
        adjItem.end_line = origEnd + shift;
      } else {
        adjItem.start_line = origStart + shift;
        adjItem.end_line = origEnd + shift;
      }

      let res;
      try {
        res = applyLineRangeEdit(text, adjItem, prefix, relPath);
      } catch (err) {
        const emsg = String(err?.message || '');
        if (shift !== 0 && (emsg.includes('expected_start mismatch') || emsg.includes('expected_end mismatch'))) {
          const signedShift = shift > 0 ? `+${shift}` : String(shift);
          const isEndErr = emsg.includes('expected_end mismatch');
          const origTarget = isEndErr ? origEnd : (isInsertAfter ? origAfter : origStart);
          const shiftedTarget = origTarget + shift;
          throw new Error(`${emsg}\n(Note: original target line ${origTarget} auto-shifted by ${signedShift} to line ${shiftedTarget})`);
        }
        throw err;
      }

      text = res.text;
      const delta = res.info.newLines - res.info.oldLines;
      if (isInsertAfter) {
        appliedHunks.push({ origStart: origAfter, origEnd: origAfter, delta, editLabel, isInsertOnly: true });
      } else {
        appliedHunks.push({ origStart, origEnd, delta, editLabel, isInsertOnly: false });
      }
      sortAppliedHunks(appliedHunks);

      res.info.origStartLine = isInsertAfter ? origAfter + 1 : origStart;
      res.info.origEndLine = isInsertAfter ? origAfter : origEnd;
      if (isInsertAfter) res.info.origAfterLine = origAfter;
      res.info.lineShift = shift;
      res.info.delta = delta;
      applied.push(res.info);
      editRecords.push({
        info: res.info,
        isInsertAfter,
        origAfter: isInsertAfter ? origAfter : undefined,
        origStart: isInsertAfter ? origAfter : origStart,
        origEnd: isInsertAfter ? origAfter : origEnd,
        firstSpanDelta: delta
      });
    }
  }

  // Post-pass final coordinate calculation so out-of-order edits reflect shifts from later edits above them
  for (const rec of editRecords) {
    if (rec.isInsertAfter) {
      const fShift = origToCurrentShift(rec.origAfter, true);
      rec.info.finalStartLine = rec.origAfter + fShift + 1;
      rec.info.finalEndLine = rec.origAfter + fShift + rec.info.newLines;
    } else {
      const fShift = origToCurrentShift(rec.origStart, false);
      const effNewLines = (rec.origEnd - rec.origStart + 1) + rec.firstSpanDelta;
      rec.info.finalStartLine = rec.origStart + fShift;
      rec.info.finalEndLine = effNewLines <= 0
        ? rec.info.finalStartLine - 1
        : (rec.info.finalStartLine + effNewLines - 1);
    }
  }

  const netDelta = appliedHunks.reduce((s, h) => s + h.delta, 0);
  return { text, applied, netDelta };
}

function formatEditShiftBullets(applied, indent = '') {
  const MAX_LINES = 20;
  const shown = applied.slice(0, MAX_LINES);
  const out = [];
  for (let i = 0; i < shown.length; i++) {
    const e = shown[i];
    const label = `Edit #${i + 1}`;
    const signed = (n) => (n > 0 ? `+${n}` : String(n));
    const deltaStr = e.delta ? ` (${signed(e.delta)} line${Math.abs(e.delta) === 1 ? '' : 's'})` : '';
    if (e.occurrences > 1) {
      out.push(`${indent}- ${label}: ${e.occurrences} occurrences replaced${deltaStr}`);
      continue;
    }
    const origSpan = e.mode === 'insert-after'
      ? `after line ${e.origAfterLine ?? e.afterLine}`
      : (e.origStartLine === e.origEndLine ? `line ${e.origStartLine}` : `lines ${e.origStartLine}–${e.origEndLine}`);
    const isDeleted = e.finalEndLine < e.finalStartLine;
    const finalSpan = isDeleted
      ? 'deleted'
      : (e.finalStartLine === e.finalEndLine ? `line ${e.finalStartLine}` : `lines ${e.finalStartLine}–${e.finalEndLine}`);
    const effShift = e.lineShift || (e.mode === 'insert-after'
      ? (e.finalStartLine - ((e.origAfterLine ?? e.afterLine) + 1))
      : (e.finalStartLine - e.origStartLine));
    const shiftNote = effShift ? ` [shifted ${signed(effShift)}]` : '';
    out.push(`${indent}- ${label}: orig ${origSpan} -> ${isDeleted ? 'deleted' : `final ${finalSpan}`}${shiftNote}${deltaStr}`);
  }
  if (applied.length > MAX_LINES) {
    out.push(`${indent}... (+${applied.length - MAX_LINES} more)`);
  }
  return out;
}

function formatCallSummary(tool, toolArgs, meta) {
  const a = (toolArgs && typeof toolArgs === 'object') ? toolArgs : {};
  const m = (meta && typeof meta === 'object') ? meta : {};
  const isDot = (v) => {
    const s = String(v || '').trim();
    return !s || s === '.' || s === './';
  };
  const fileNameOf = (p) => {
    const s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (!s) return '(unknown)';
    const parts = s.split('/');
    return parts[parts.length - 1] || s;
  };
  switch (tool) {
    case 'read_file': {
      const p = fileNameOf(m.path || a.path || '(unknown)');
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
        return fileNameOf(it.path) + (ranged && it.startLine != null && it.endLine != null ? ` #${it.startLine} - #${it.endLine}` : '');
      });
      const more = items.length > 3 ? `, +${items.length - 3} more` : '';
      return `Read ${items.length} file${items.length === 1 ? '' : 's'}${parts.length ? ' : ' + parts.join(', ') + more : ''}`;
    }
    case 'file_outline': {
      const p = fileNameOf(m.path || a.path || '(unknown)');
      return `Checked outline of ${p}`;
    }
    case 'write_file': {
      const p = fileNameOf(m.path || a.path || '(unknown)');
      return m.lines > 0 ? `Created ${p} +${m.lines}` : `Created ${p}`;
    }
    case 'write_files': {
      const list = (Array.isArray(m.files)
        ? m.files.map(x => x.path)
        : (Array.isArray(a.files) ? a.files.map(x => x?.path).filter(Boolean) : [])).map(fileNameOf);
      if (list.length === 1) return `Written to ${list[0]}`;
      const preview = list.slice(0, 3).join(', ') + (list.length > 3 ? ` +${list.length - 3} more` : '');
      return `Written to ${list.length} files${preview ? ': ' + preview : ''}`;
    }
    case 'edit_file': {
      const p = fileNameOf(m.path || a.path || '(unknown)');
      const adds = Number(m.addedLines || 0);
      const dels = Number(m.removedLines || 0);
      const stats = [adds > 0 ? `+${adds}` : '', dels > 0 ? `-${dels}` : ''].filter(Boolean).join(' ');
      return `Edited ${p}${stats ? ' ' + stats : ''}`;
    }
    case 'edit_files': {
      const list = (Array.isArray(m.files)
        ? m.files.map(x => x.path)
        : (Array.isArray(a.edits) ? [...new Set(a.edits.map(x => x?.path).filter(Boolean))] : [])).map(fileNameOf);
      const adds = Number(m.addedLines || 0);
      const dels = Number(m.removedLines || 0);
      const stats = [adds > 0 ? `+${adds}` : '', dels > 0 ? `-${dels}` : ''].filter(Boolean).join(' ');
      if (list.length === 1) return `Edited ${list[0]}${stats ? ' ' + stats : ''}`;
      const preview = list.slice(0, 3).join(', ') + (list.length > 3 ? ` +${list.length - 3} more` : '');
      return `Edited ${list.length} files${preview ? ': ' + preview : ''}${stats ? ' (' + stats + ')' : ''}`;
    }
    case 'delete_file':
      return `Deleted ${fileNameOf(m.path || a.path || '(unknown)')}`;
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
      return `Checked file info of ${fileNameOf(m.path || a.path || '(unknown)')}`;
    case 'execute_command': {
      const cmd = String(m.command ?? a.command ?? '').slice(0, 80);
      return cmd ? `Ran Command: ${cmd}` : 'Ran Command';
    }
    case 'background_job': {
      const act = m.action || a.action || '';
      if (act === 'start') {
        const cmd = String(m.command ?? a.command ?? '').slice(0, 80);
        return `Started a job${m.id ? ': ' + m.id : (cmd ? ': ' + cmd : '')}`;
      }
      if (act === 'stop') return `Stopped ${m.id || a.id || '(unknown)'}`;
      if (act === 'status') return `Checked job status for ${m.id || a.id || '(unknown)'}`;
      if (act === 'list') {
        if (m.count === 0) return 'Listed jobs : found none';
        if (m.count != null) return `Listed jobs : found ${m.count} job${m.count === 1 ? '' : 's'}`;
        return 'Listed jobs';
      }
      return `Background job${act ? ': ' + act : ''}`;
    }
    case 'git': {
      const act = m.action || a.action || '';
      if (act === 'status') return 'Checked Git status';
      if (act === 'branches') return 'Listed Git branches';
      if (act === 'diff') {
        const p = m.path || a.path || '';
        const flags = [((m.staged ?? a.staged) ? 'staged' : ''), ((m.stat_only ?? a.stat_only) ? 'stat' : '')].filter(Boolean);
        return `Checked Git diff${!isDot(p) && p ? ': ' + fileNameOf(p) : ''}${flags.length ? ` (${flags.join(', ')})` : ''}`;
      }
      if (act === 'log') {
        const p = m.path || a.path || '';
        const lim = m.limit ?? a.limit ?? 20;
        return `Checked Git log for last ${lim} entries${!isDot(p) && p ? ' (' + fileNameOf(p) + ')' : ''}`;
      }
      if (act === 'show') {
        const cnt = m.commitCount != null ? Number(m.commitCount) : 1;
        return `Checked recent git commits : ${cnt} ${cnt === 1 ? 'entry' : 'entries'}`;
      }
      return `Git${act ? ': ' + act : ''}`;
    }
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
    case 'set_project':
      return `Switched project: ${m.project || a.path || ''}`;
    case 'dotnet_build': {
      const target = m.target || a.target || '';
      const cfg = m.configuration || a.configuration || '';
      const bits = [target ? fileNameOf(target) : '', cfg].filter(Boolean).join(' · ');
      return `dotnet build${bits ? ` (${bits})` : ''}`;
    }
    case 'dotnet_test': {
      const target = m.target || a.target || '';
      const filt = m.filter || a.filter || '';
      const bits = [target ? fileNameOf(target) : '', filt ? `filter: ${String(filt).slice(0, 40)}` : ''].filter(Boolean).join(' · ');
      return `dotnet test${bits ? ` (${bits})` : ''}`;
    }
    case 'dotnet_format': {
      const target = m.target || a.target || '';
      const verify = (m.verifyNoChanges ?? a.verify_no_changes) ? 'verify' : '';
      const bits = [target ? fileNameOf(target) : '', verify].filter(Boolean).join(' · ');
      return `dotnet format${bits ? ` (${bits})` : ''}`;
    }
    case 'dotnet_project': {
      const act = m.action || a.action || '';
      const target = m.target || a.target || '';
      return `dotnet ${act || 'project'}${target ? ` (${fileNameOf(target)})` : ''}`;
    }
    case 'cargo_check': {
      const pkg = m.package || a.package || '';
      const rel = (m.release ?? a.release) ? 'release' : '';
      const bits = [pkg, rel].filter(Boolean).join(' · ');
      return `cargo check${bits ? ` (${bits})` : ''}`;
    }
    case 'cargo_build': {
      const pkg = m.package || a.package || m.bin || a.bin || '';
      const rel = (m.release ?? a.release) ? 'release' : '';
      const bits = [pkg, rel].filter(Boolean).join(' · ');
      return `cargo build${bits ? ` (${bits})` : ''}`;
    }
    case 'cargo_test': {
      const pkg = m.package || a.package || '';
      const filt = m.filter || a.filter || '';
      const bits = [pkg, filt ? `filter: ${String(filt).slice(0, 40)}` : ''].filter(Boolean).join(' · ');
      return `cargo test${bits ? ` (${bits})` : ''}`;
    }
    case 'cargo_lint': {
      const act = m.action || a.action || 'clippy';
      const pkg = m.package || a.package || '';
      return `cargo ${act}${pkg ? ` (${pkg})` : ''}`;
    }
    case 'node_script': {
      const script = m.script || a.script || '';
      const pm = m.packageManager || 'npm';
      if (m.listOnly || a.list_only) return 'Listed package.json scripts';
      return `${pm} run ${script || '(script)'}`;
    }
    case 'node_test': {
      const runner = m.runner || a.runner || 'node';
      const pat = m.testNamePattern || a.test_name_pattern || '';
      const bits = [runner === 'pm' ? `${m.packageManager || 'npm'} test` : 'node --test', pat ? `filter: ${String(pat).slice(0, 35)}` : ''].filter(Boolean).join(' · ');
      return bits;
    }
    case 'node_typecheck': {
      const proj = m.project || a.project || '';
      return `tsc --noEmit${proj ? ` (${fileNameOf(proj)})` : ''}`;
    }
    case 'python_test': {
      const k = m.kExpr || a.k_expr || '';
      const paths = Array.isArray(m.paths) && m.paths.length ? m.paths.map(fileNameOf).slice(0, 2).join(', ') : '';
      const bits = [paths, k ? `-k ${String(k).slice(0, 35)}` : ''].filter(Boolean).join(' · ');
      return `pytest${bits ? ` (${bits})` : ''}`;
    }
    case 'python_lint': {
      const act = m.action || a.action || 'check';
      const fix = (m.fix ?? a.fix) ? ' --fix' : '';
      return `ruff ${act}${fix}`;
    }
    case 'python_typecheck': {
      const tc = m.tool || a.tool || 'pyright';
      return `python ${tc}`;
    }
    case 'available_paths': {
      const cnt = m.count != null ? Number(m.count) : null;
      return cnt != null ? `Listed CLI paths (${cnt} tool${cnt === 1 ? '' : 's'})` : 'Listed available CLI paths';
    }
    case 'execute': {
      const id = m.identifier || a.identifier || '(unknown)';
      const act = m.action || a.action || 'run';
      if (act === 'session_status') return `CLI status: ${id}`;
      if (act === 'reset_session') return `Reset CLI REPL: ${id}`;
      if (act === 'close_session') return `Closed CLI REPL: ${id}`;
      const cmdPreview = a.command
        ? String(a.command).split(/\r?\n/)[0].slice(0, 60)
        : (Array.isArray(a.args) && a.args.length ? a.args.join(' ').slice(0, 60) : '');
      return `CLI ${id}${cmdPreview ? ': ' + cmdPreview : ''}`;
    }
    case 'read_batch':
    case 'batch': {
      const toolsList = Array.isArray(m.tools)
        ? m.tools
        : (Array.isArray(a.calls) ? a.calls.map(x => x?.tool).filter(Boolean) : []);
      const n = m.totalCount != null ? m.totalCount : toolsList.length;
      const preview = toolsList.slice(0, 4).join(', ') + (toolsList.length > 4 ? `, +${toolsList.length - 4} more` : '');
      const adds = Number(m.addedLines || 0);
      const dels = Number(m.removedLines || 0);
      const stats = [adds > 0 ? `+${adds}` : '', dels > 0 ? `-${dels}` : ''].filter(Boolean).join(' ');
      return `Batch (${n} call${n === 1 ? '' : 's'}${preview ? ': ' + preview : ''})${stats ? ' ' + stats : ''}`;
    }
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
  getActiveProfile = () => null,
  loadPresets,
  redactSecrets = (s) => String(s ?? ''),
  onLog = () => {},
  onCallStarted,
  onBatchProgress: onBatchProgressHook = null,
  onCallCompleted,
  onJobsChanged,
  onJobActivity = null,
  onReplStateChanged = () => {},
  cliRunner: externalCliRunner = null,
  nextCallId
}) {
  const DEFAULT_FALLBACK_PROFILE = {
    id: 'default',
    name: 'Default',
    kind: 'standard',
    builtIn: true,
    shellPolicy: 'inherit',
    readOnlyOverride: 'inherit',
    toolPolicy: { mode: 'all_except_disabled', tools: [] }
  };

  function resolveActiveProfile() {
    try {
      const p = typeof getActiveProfile === 'function' ? getActiveProfile() : null;
      if (p && typeof p === 'object') return p;
    } catch {}
    return DEFAULT_FALLBACK_PROFILE;
  }

  function getEffectivePolicy(profile = resolveActiveProfile()) {
    const effReadOnly = isReadOnly() || profile.readOnlyOverride === 'force_read_only';
    const effDisableShell = isDisableShell() || profile.shellPolicy === 'disabled';
    return { profile, effReadOnly, effDisableShell };
  }

  function isToolBlockedByProfile(tool, profile = resolveActiveProfile()) {
    if (Array.isArray(tool.profileKinds) && !tool.profileKinds.includes(profile.kind)) {
      return 'kind_mismatch';
    }
    if (profile.toolPolicy && profile.toolPolicy.mode === 'allowlist') {
      const allowed = Array.isArray(profile.toolPolicy.tools) ? profile.toolPolicy.tools : [];
      if (!allowed.includes(tool.name)) return 'not_in_allowlist';
    }
    return null;
  }

  function permittedProfileExecTools(profile = resolveActiveProfile()) {
    const disabledTools = getDisabledTools();
    return TOOLS
      .filter(t => t.profileExec && !isToolBlockedByProfile(t, profile) && !disabledTools.has(t.name))
      .map(t => t.name);
  }
  const MAX_SINGLE_SNAPSHOT_BYTES = snapshots.MAX_SINGLE_SNAPSHOT_BYTES;
  const jobs = new Map();
  let jobSeq = 0;

  // Per-file async mutex to serialize concurrent mutations to the same file
  const fileLockChains = new Map();
  async function withFileLock(absPaths, fn) {
    const list = Array.isArray(absPaths) ? absPaths : [absPaths];
    const keys = [...new Set(list.filter(Boolean).map(p => (process.platform === 'win32' ? p.toLowerCase() : p)))].sort();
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

  // Idempotent retry cache for edit_file / edit_files (handles retries with new JSON-RPC IDs)
  const EDIT_IDEMPOTENT_TTL_MS = 30000;
  const EDIT_IDEMPOTENT_MAX = 100;
  const recentEditOutcomes = new Map();

  function pruneEditOutcomes() {
    const now = Date.now();
    for (const [k, v] of recentEditOutcomes.entries()) {
      if (now - v.ts > EDIT_IDEMPOTENT_TTL_MS) recentEditOutcomes.delete(k);
    }
    while (recentEditOutcomes.size > EDIT_IDEMPOTENT_MAX) {
      const oldest = recentEditOutcomes.keys().next().value;
      if (oldest === undefined) break;
      recentEditOutcomes.delete(oldest);
    }
  }

  function makeEditCacheKey(sessionId, toolName, argsObj) {
    try {
      return sha256hex(JSON.stringify([sessionId || '', toolName, argsObj || {}]));
    } catch {
      return '';
    }
  }

  function recordIdempotentEditResult(cacheKey, result, postHashes) {
    if (!cacheKey || !postHashes || postHashes.size === 0) return;
    recentEditOutcomes.set(cacheKey, { ts: Date.now(), result, postHashes });
    pruneEditOutcomes();
  }

  async function tryGetIdempotentEditResult(cacheKey) {
    if (!cacheKey) return null;
    pruneEditOutcomes();
    const cached = recentEditOutcomes.get(cacheKey);
    if (!cached) return null;
    const ageMs = Date.now() - cached.ts;
    if (ageMs > EDIT_IDEMPOTENT_TTL_MS) {
      recentEditOutcomes.delete(cacheKey);
      return null;
    }
    for (const [absPath, expectedHash] of cached.postHashes.entries()) {
      try {
        const curBuf = await fs.promises.readFile(absPath);
        if (sha256Buf(curBuf) !== expectedHash) return null;
      } catch {
        return null;
      }
    }
    return {
      ...cached.result,
      text: `${cached.result.text}\n\n[note: idempotent retry — this exact edit was already applied ${ageMs}ms ago and the file on disk still matches]`
    };
  }

  // Async .gitattributes EOL cache (per projectRoot, 10s TTL)
  let gitAttrEolCache = { root: '', ts: 0, eol: null };
  async function getRepoGitattributesEolAsync(projectRoot) {
    const now = Date.now();
    if (gitAttrEolCache.root === projectRoot && now - gitAttrEolCache.ts < 10000) {
      return gitAttrEolCache.eol;
    }
    let eol = null;
    try {
      const raw = await fs.promises.readFile(path.join(projectRoot, '.gitattributes'), 'utf8');
      if (/(?:^|\s)eol=crlf\b/im.test(raw)) eol = '\r\n';
      else if (/(?:^|\s)eol=lf\b/im.test(raw)) eol = '\n';
    } catch {}
    gitAttrEolCache = { root: projectRoot, ts: now, eol };
    return eol;
  }

  async function detectPreferredEolAsync(prevBuf, projectRoot) {
    if (Buffer.isBuffer(prevBuf) && prevBuf.length > 0) {
      const s = prevBuf.toString('utf8');
      const totalLf = (s.match(/\n/g) || []).length;
      if (totalLf > 0) {
        const crlfCount = (s.match(/\r\n/g) || []).length;
        const lfOnlyCount = totalLf - crlfCount;
        if (crlfCount > 0 && crlfCount >= lfOnlyCount) return '\r\n';
        if (lfOnlyCount > 0) return '\n';
      }
    }
    return await getRepoGitattributesEolAsync(projectRoot);
  }

  function normalizeEol(content, targetEol) {
    if (!targetEol) return content;
    if (targetEol === '\r\n') return content.replace(/\r?\n/g, '\r\n');
    if (targetEol === '\n') return content.replace(/\r\n/g, '\n');
    return content;
  }

  const SHELL_DEDUP_COOLDOWN_MS = 8000;
  const SHELL_DEDUP_MAX = 100;
  const activeShellRuns = new Map();
  const recentCompletedShellRuns = new Map();
  let shellRunSeq = 0;

  function pruneCompletedShellRuns() {
    const now = Date.now();
    for (const [k, v] of recentCompletedShellRuns.entries()) {
      if (now - v.ts > SHELL_DEDUP_COOLDOWN_MS) recentCompletedShellRuns.delete(k);
    }
    while (recentCompletedShellRuns.size > SHELL_DEDUP_MAX) {
      const oldest = recentCompletedShellRuns.keys().next().value;
      if (oldest === undefined) break;
      recentCompletedShellRuns.delete(oldest);
    }
  }

  function recordCompletedShellRun(cmdNorm, exitCode, output, errorCode = '') {
    if (!cmdNorm) return;
    recentCompletedShellRuns.set(cmdNorm, { ts: Date.now(), exitCode, output, errorCode });
    pruneCompletedShellRuns();
  }

  function normalizeShellCmd(cmd) {
    return String(cmd || '').trim().replace(/\s+/g, ' ');
  }

  function formatDurationMs(ms) {
    const n = Math.max(0, Number(ms) || 0);
    return n < 1000 ? `${Math.round(n)}ms` : `${(n / 1000).toFixed(1)}s`;
  }

  function releaseShellRun(runId) {
    if (runId != null) activeShellRuns.delete(runId);
  }

  function releaseShellRunByJobId(jobId) {
    if (!jobId) return;
    for (const [k, entry] of activeShellRuns.entries()) {
      if (entry.jobId === jobId) activeShellRuns.delete(k);
    }
  }

  function canonKeyPath(p) {
    return process.platform === 'win32' ? String(p || '').toLowerCase() : String(p || '');
  }

  function clearCommandDedupCache() {
    recentCompletedShellRuns.clear();
    if (cliRunner && typeof cliRunner.clearCompletedCache === 'function') {
      cliRunner.clearCompletedCache();
    }
  }

  function checkAndRegisterShellRun(cmdNorm, rawCmd, { force = false, allowCompletedCache = true } = {}) {
    const now = Date.now();
    pruneCompletedShellRuns();
    let latestAny = null;
    let latestSame = null;
    for (const entry of activeShellRuns.values()) {
      if (!latestAny || entry.startedAt > latestAny.startedAt) latestAny = entry;
      if (entry.cmdNorm === cmdNorm && (!latestSame || entry.startedAt > latestSame.startedAt)) latestSame = entry;
    }
    if (!force && latestSame) {
      if (!latestSame.jobId && typeof latestSame.promoteNow === 'function') {
        try { latestSame.promoteNow(); } catch {}
      }
      const elapsedMs = now - latestSame.startedAt;
      const partial = typeof latestSame.getPartialOutput === 'function' ? latestSame.getPartialOutput() : '';
      return {
        coalesced: true,
        running: true,
        jobId: latestSame.jobId,
        pid: latestSame.pid,
        elapsedMs,
        output: partial,
        overlapWarning: ''
      };
    }
    if (!force && allowCompletedCache) {
      const cached = recentCompletedShellRuns.get(cmdNorm);
      if (cached && (now - cached.ts) <= SHELL_DEDUP_COOLDOWN_MS) {
        return {
          coalesced: true,
          cached: true,
          ageMs: now - cached.ts,
          exitCode: cached.exitCode,
          output: cached.output,
          errorCode: cached.errorCode || '',
          overlapWarning: ''
        };
      }
    }
    if (latestAny && latestAny.cmdNorm !== cmdNorm) {
      const elapsed = now - latestAny.startedAt;
      if (elapsed < 500) {
        throw new Error(`Rate limited: another command ("${String(latestAny.rawCmd || '').slice(0, 60)}") started ${elapsed}ms ago and is still running. Wait ${500 - elapsed}ms before starting a new command.`);
      }
    }
    const runId = ++shellRunSeq;
    const entry = {
      runId,
      cmdNorm,
      rawCmd: String(rawCmd || ''),
      startedAt: now,
      pid: null,
      jobId: null,
      promoteNow: null,
      getPartialOutput: null
    };
    activeShellRuns.set(runId, entry);
    return { coalesced: false, runId, entry, overlapWarning: '' };
  }

  function notifyJobsChanged() {
    try { if (typeof onJobsChanged === 'function') onJobsChanged(); } catch {}
  }

  function notifyJobActivity() {
    try { if (typeof onJobActivity === 'function') onJobActivity(); } catch {}
  }

  function pruneFinishedJobs() {
    const prevSize = jobs.size;
    const finished = [...jobs.values()].filter(j => j.status !== 'running');
    if (finished.length <= MAX_FINISHED_JOBS) {
      notifyJobActivity();
      return;
    }
    for (const j of finished.slice(0, finished.length - MAX_FINISHED_JOBS)) {
      jobs.delete(j.id);
    }
    if (prevSize > 0 && jobs.size === 0) notifyJobsChanged();
    notifyJobActivity();
  }

  function killJob(job) {
    if (job && job.id) releaseShellRunByJobId(job.id);
    if (!job || !job.pid) return;
    if (process.platform === 'win32') {
      try {
        const tk = execFile('taskkill', ['/PID', String(job.pid), '/T', '/F'], { windowsHide: true, timeout: 4000 }, (err) => {
          if (err) {
            try { process.kill(job.pid); } catch {}
          }
        });
        if (tk && typeof tk.unref === 'function') tk.unref();
        return;
      } catch {}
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

  async function resolveShellCommandAsync(command, shellOpt = 'auto') {
    const mode = shellOpt || 'auto';
    const projectRoot = getProjectRoot();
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

  async function startJob(command, shellOpt = 'auto', { force = false } = {}) {
    let running = 0;
    for (const j of jobs.values()) { if (j.status === 'running') running++; }
    if (running >= MAX_RUNNING_JOBS) {
      throw new Error(`Too many concurrent background jobs (limit ${MAX_RUNNING_JOBS}); stop an existing job first`);
    }
    const normCmd = `${canonKeyPath(getProjectRoot())}::shell:${shellOpt || 'auto'}::${normalizeShellCmd(command)}`;
    const reg = checkAndRegisterShellRun(normCmd, command, { force, allowCompletedCache: false });
    if (reg.coalesced && reg.running) {
      return {
        id: reg.jobId,
        pid: reg.pid,
        command,
        coalesced: true,
        elapsedMs: reg.elapsedMs,
        overlapWarning: ''
      };
    }
    const { runId, entry: runEntry, overlapWarning } = reg;
    let spec;
    try {
      spec = await resolveShellCommandAsync(command, shellOpt);
    } catch (err) {
      releaseShellRun(runId);
      throw err;
    }
    const id = `job#${++jobSeq}`;
    const child = spawn(spec.file, spec.args, {
      cwd: getProjectRoot(),
      env: buildSafeChildEnv(),
      windowsHide: true,
      windowsVerbatimArguments: !!spec.windowsVerbatimArguments,
      detached: process.platform !== 'win32'
    });
    runEntry.pid = child.pid;
    runEntry.jobId = id;
    const job = {
      id,
      command,
      pid: child.pid,
      startedAt: new Date(runEntry.startedAt).toISOString(),
      finishedAt: null,
      status: 'running',
      exitCode: null,
      log: '',
      overlapWarning
    };
    runEntry.getPartialOutput = () => job.log.trim();
    const push = d => { job.log += d.toString(); if (job.log.length > 200000) job.log = job.log.slice(-200000); };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    const hadJobs = jobs.size > 0;
    jobs.set(id, job);
    if (!hadJobs) notifyJobsChanged();
    notifyJobActivity();

    return await new Promise((resolve, reject) => {
      let settled = false;
      const settleOk = () => {
        if (settled) return;
        settled = true;
        resolve(job);
      };
      const timer = setTimeout(settleOk, 250);
      if (typeof timer.unref === 'function') timer.unref();

      child.on('close', code => {
        releaseShellRun(runId);
        if (job.status === 'running') job.status = 'exited';
        if (!job.finishedAt) job.finishedAt = new Date().toISOString();
        job.exitCode = code;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (code !== 0) {
            jobs.delete(id);
            if (jobs.size === 0) notifyJobsChanged();
            const detail = redactSecrets(stripAnsi(job.log)).trim();
            return reject(new Error(`Command failed to start (exit ${code ?? -1})${detail ? ': ' + detail : ''}`));
          }
          pruneFinishedJobs();
          return resolve(job);
        }
        pruneFinishedJobs();
      });
      child.on('error', err => {
        releaseShellRun(runId);
        if (job.status === 'running') job.status = 'error';
        if (!job.finishedAt) job.finishedAt = new Date().toISOString();
        job.log += `\n${err.message}`;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          jobs.delete(id);
          if (jobs.size === 0) notifyJobsChanged();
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
        if (!job.finishedAt) job.finishedAt = new Date().toISOString();
        killJob(job);
      }
    }
  }

  function resetJobs() {
    const hadJobs = jobs.size > 0;
    for (const job of jobs.values()) {
      if (job.status === 'running') killJob(job);
    }
    jobs.clear();
    activeShellRuns.clear();
    jobSeq = 0;
    if (hadJobs) notifyJobsChanged();
  }

  function promoteChildToJob(child, label, initialOut, startedAtMs = Date.now()) {
    let running = 0;
    for (const j of jobs.values()) { if (j.status === 'running') running++; }
    if (running >= MAX_RUNNING_JOBS) return null;
    const hadJobs = jobs.size > 0;
    const id = `job#${++jobSeq}`;
    const job = {
      id,
      command: label,
      pid: child.pid,
      startedAt: new Date(startedAtMs).toISOString(),
      finishedAt: null,
      status: 'running',
      exitCode: null,
      log: initialOut.length > 200000 ? initialOut.slice(-200000) : initialOut
    };
    jobs.set(id, job);
    if (!hadJobs) notifyJobsChanged();
    notifyJobActivity();
    return job;
  }

  async function runCommand(command, timeoutMs = 120000, detachAfterMs = DEFAULT_DETACH_AFTER_MS, keepTimeoutAfterDetach = false, { signal = null, shell = 'auto', appendLiveOutput = null, onDetachedJob = null, force = false } = {}) {
    if (signal && signal.aborted) {
      throw new Error('Request aborted before command started');
    }
    const normCmd = `${canonKeyPath(getProjectRoot())}::shell:${shell || 'auto'}::${normalizeShellCmd(command)}`;
    const reg = checkAndRegisterShellRun(normCmd, command, { force });
    if (reg.coalesced) {
      return {
        coalesced: true,
        running: !!reg.running,
        cached: !!reg.cached,
        detached: !!reg.running,
        jobId: reg.jobId || null,
        pid: reg.pid || null,
        elapsedMs: reg.elapsedMs || 0,
        ageMs: reg.ageMs || 0,
        exitCode: reg.running ? null : reg.exitCode,
        output: reg.output || '',
        overlapWarning: ''
      };
    }
    const { runId, entry: runEntry, overlapWarning } = reg;
    let spec;
    try {
      spec = await resolveShellCommandAsync(command, shell);
    } catch (err) {
      releaseShellRun(runId);
      throw err;
    }
    return await new Promise((resolve) => {
      const child = spawn(spec.file, spec.args, {
        cwd: getProjectRoot(),
        env: buildSafeChildEnv(),
        windowsHide: true,
        windowsVerbatimArguments: !!spec.windowsVerbatimArguments,
        detached: process.platform !== 'win32'
      });
      runEntry.pid = child.pid;
      let out = '';
      let settled = false;
      let detachedJob = null;
      let forceTimer = null;
      let detachTimer = null;
      let onAbort = null;
      runEntry.getPartialOutput = () => (detachedJob ? detachedJob.log : out).trim();
      runEntry.promoteNow = () => {
        if (detachedJob) return detachedJob;
        if (settled) return null;
        const job = promoteChildToJob(child, command, out, runEntry.startedAt);
        if (!job) return null;
        detachedJob = job;
        runEntry.jobId = job.id;
        if (typeof onDetachedJob === 'function') {
          try { onDetachedJob(job.id); } catch {}
        }
        if (typeof timer !== 'undefined' && timer && typeof timer.unref === 'function') timer.unref();
        return job;
      };
      const cleanupSignal = () => {
        if (signal && onAbort) {
          try { signal.removeEventListener('abort', onAbort); } catch {}
          onAbort = null;
        }
      };
      const done = (res, { keepTimer = false } = {}) => {
        if (settled) return;
        settled = true;
        cleanupSignal();
        if (!keepTimer) clearTimeout(timer);
        if (detachTimer) clearTimeout(detachTimer);
        if (forceTimer) clearTimeout(forceTimer);
        resolve({ ...res, overlapWarning });
      };
      const push = d => {
        const s = d.toString();
        if (typeof appendLiveOutput === 'function') {
          try { appendLiveOutput(s); } catch {}
        }
        if (detachedJob) {
          detachedJob.log += s;
          if (detachedJob.log.length > 200000) detachedJob.log = detachedJob.log.slice(-200000);
          return;
        }
        out += s;
        if (out.length > 300000) out = out.slice(-300000);
      };
      child.stdout.on('data', push);
      child.stderr.on('data', push);
      const timer = setTimeout(() => {
        releaseShellRun(runId);
        if (detachedJob) {
          if (detachedJob.status === 'running') {
            detachedJob.status = 'timed_out';
            if (!detachedJob.finishedAt) detachedJob.finishedAt = new Date().toISOString();
            detachedJob.log += '\n[timed out]';
            killJob(detachedJob);
            pruneFinishedJobs();
          }
          if (!settled) {
            done({ exitCode: -1, output: detachedJob.log.trim() });
          }
          return;
        }
        killJob({ pid: child.pid });
        out += '\n[timed out]';
        forceTimer = setTimeout(() => {
          try { child.stdout?.destroy(); } catch {}
          try { child.stderr?.destroy(); } catch {}
          done({ exitCode: -1, output: out.trim() });
        }, 2500);
        forceTimer.unref();
      }, timeoutMs);
      const effDetachMs = clampDetachAfterMs(detachAfterMs);
      if (effDetachMs > 0 && effDetachMs < timeoutMs) {
        detachTimer = setTimeout(() => {
          if (settled) return;
          const job = detachedJob || promoteChildToJob(child, command, out, runEntry.startedAt);
          if (!job) return;
          if (!detachedJob) {
            detachedJob = job;
            runEntry.jobId = job.id;
            if (typeof onDetachedJob === 'function') {
              try { onDetachedJob(job.id); } catch {}
            }
          }
          if (keepTimeoutAfterDetach && typeof timer.unref === 'function') timer.unref();
          const partial = (detachedJob ? detachedJob.log : out).trim();
          done({ exitCode: null, detached: true, jobId: job.id, pid: job.pid, output: partial }, { keepTimer: keepTimeoutAfterDetach });
        }, effDetachMs);
        if (typeof detachTimer.unref === 'function') detachTimer.unref();
      }
      if (signal) {
        onAbort = () => {
          if (settled) return;
          const job = detachedJob || promoteChildToJob(child, command, out, runEntry.startedAt);
          if (job) {
            if (!detachedJob) {
              detachedJob = job;
              runEntry.jobId = job.id;
              if (typeof onDetachedJob === 'function') {
                try { onDetachedJob(job.id); } catch {}
              }
            }
            if (typeof timer.unref === 'function') timer.unref();
            onLog('warn', `Client disconnected mid-command — promoted PID ${child.pid} to ${job.id}`);
            const partial = (detachedJob ? detachedJob.log : out).trim();
            done({ exitCode: null, detached: true, aborted: true, jobId: job.id, pid: job.pid, output: partial }, { keepTimer: true });
          } else {
            releaseShellRun(runId);
            killJob({ pid: child.pid });
            onLog('warn', `Client disconnected mid-command and max background jobs reached — terminated PID ${child.pid}`);
            done({ exitCode: -1, aborted: true, output: (out + '\n[aborted: client disconnected]').trim() });
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      child.on('close', code => {
        releaseShellRun(runId);
        clearTimeout(timer);
        if (detachedJob) {
          if (detachedJob.status === 'running') detachedJob.status = 'exited';
          if (!detachedJob.finishedAt) detachedJob.finishedAt = new Date().toISOString();
          detachedJob.exitCode = code;
          pruneFinishedJobs();
          if (settled) return;
          const finalOut = detachedJob.log.trim();
          recordCompletedShellRun(normCmd, code, finalOut);
          done({ exitCode: code, output: finalOut });
          return;
        }
        recordCompletedShellRun(normCmd, code, out.trim());
        done({ exitCode: code, output: out.trim() });
      });
      child.on('error', err => {
        releaseShellRun(runId);
        clearTimeout(timer);
        if (detachedJob) {
          if (detachedJob.status === 'running') detachedJob.status = 'error';
          if (!detachedJob.finishedAt) detachedJob.finishedAt = new Date().toISOString();
          detachedJob.log += `\n${err.message}`;
          pruneFinishedJobs();
          if (settled) return;
          done({ exitCode: -1, output: err.message, errorCode: err.code || '' });
          return;
        }
        done({ exitCode: -1, output: err.message, errorCode: err.code || '' });
      });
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

  async function runPresetArgv(argv, timeoutMs = 120000, detachAfterMs = DEFAULT_DETACH_AFTER_MS, jobLabel = '', keepTimeoutAfterDetach = false, { signal = null, presetName = '', appendLiveOutput = null, onDetachedJob = null, cwd = null, force = false } = {}) {
    if (!Array.isArray(argv) || !argv.length) {
      throw new Error('Preset argv must be a non-empty array');
    }
    if (signal && signal.aborted) {
      throw new Error('Request aborted before preset started');
    }
    const projectRoot = getProjectRoot();
    const effCwd = cwd || projectRoot;
    const [rawFile, ...pargs] = argv;
    const rawCmd = jobLabel || argv.join(' ');
    const cmdNorm = `${canonKeyPath(projectRoot)}::cwd:${canonKeyPath(effCwd)}::${normalizeShellCmd(rawCmd)}`;
    const reg = checkAndRegisterShellRun(cmdNorm, rawCmd, { force });
    if (reg.coalesced) {
      return {
        coalesced: true,
        running: !!reg.running,
        cached: !!reg.cached,
        detached: !!reg.running,
        jobId: reg.jobId || null,
        pid: reg.pid || null,
        elapsedMs: reg.elapsedMs || 0,
        ageMs: reg.ageMs || 0,
        exitCode: reg.running ? null : reg.exitCode,
        output: reg.output || '',
        errorCode: reg.errorCode || '',
        overlapWarning: ''
      };
    }
    const { runId, entry: runEntry, overlapWarning } = reg;
    let spec;
    try {
      spec = await resolveWin32PresetSpawn(rawFile, pargs, effCwd);
    } catch (err) {
      releaseShellRun(runId);
      throw err;
    }
    return await new Promise((resolve) => {
      const child = spawn(spec.file, spec.args, {
        cwd: effCwd,
        env: buildSafeChildEnv(),
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: !!spec.windowsVerbatimArguments,
        detached: process.platform !== 'win32'
      });
      runEntry.pid = child.pid;
      let out = '';
      let settled = false;
      let detachedJob = null;
      let forceTimer = null;
      let detachTimer = null;
      let onAbort = null;
      runEntry.getPartialOutput = () => (detachedJob ? detachedJob.log : out).trim();
      runEntry.promoteNow = () => {
        if (detachedJob) return detachedJob;
        if (settled) return null;
        const job = promoteChildToJob(child, rawCmd, out, runEntry.startedAt);
        if (!job) return null;
        detachedJob = job;
        runEntry.jobId = job.id;
        if (typeof onDetachedJob === 'function') {
          try { onDetachedJob(job.id); } catch {}
        }
        if (typeof timer !== 'undefined' && timer && typeof timer.unref === 'function') timer.unref();
        return job;
      };
      const cleanupSignal = () => {
        if (signal && onAbort) {
          try { signal.removeEventListener('abort', onAbort); } catch {}
          onAbort = null;
        }
      };
      const done = (res, { keepTimer = false } = {}) => {
        if (settled) return;
        settled = true;
        cleanupSignal();
        if (!keepTimer) clearTimeout(timer);
        if (detachTimer) clearTimeout(detachTimer);
        if (forceTimer) clearTimeout(forceTimer);
        resolve({ ...res, overlapWarning });
      };
      const push = d => {
        const s = d.toString();
        if (typeof appendLiveOutput === 'function') {
          try { appendLiveOutput(s); } catch {}
        }
        if (detachedJob) {
          detachedJob.log += s;
          if (detachedJob.log.length > 200000) detachedJob.log = detachedJob.log.slice(-200000);
          return;
        }
        out += s;
        if (out.length > 300000) out = out.slice(-300000);
      };
      child.stdout.on('data', push);
      child.stderr.on('data', push);
      const timer = setTimeout(() => {
        releaseShellRun(runId);
        if (detachedJob) {
          if (detachedJob.status === 'running') {
            detachedJob.status = 'timed_out';
            if (!detachedJob.finishedAt) detachedJob.finishedAt = new Date().toISOString();
            detachedJob.log += '\n[timed out]';
            killJob(detachedJob);
            pruneFinishedJobs();
          }
          if (!settled) {
            done({ exitCode: -1, output: detachedJob.log.trim() });
          }
          return;
        }
        killJob({ pid: child.pid });
        out += '\n[timed out]';
        forceTimer = setTimeout(() => {
          try { child.stdout?.destroy(); } catch {}
          try { child.stderr?.destroy(); } catch {}
          done({ exitCode: -1, output: out.trim() });
        }, 2500);
        forceTimer.unref();
      }, timeoutMs);
      const effDetachMs = clampDetachAfterMs(detachAfterMs);
      if (effDetachMs > 0 && effDetachMs < timeoutMs) {
        detachTimer = setTimeout(() => {
          if (settled) return;
          const job = detachedJob || promoteChildToJob(child, rawCmd, out, runEntry.startedAt);
          if (!job) return;
          if (!detachedJob) {
            detachedJob = job;
            runEntry.jobId = job.id;
            if (typeof onDetachedJob === 'function') {
              try { onDetachedJob(job.id); } catch {}
            }
          }
          if (keepTimeoutAfterDetach && typeof timer.unref === 'function') timer.unref();
          const partial = (detachedJob ? detachedJob.log : out).trim();
          done({ exitCode: null, detached: true, jobId: job.id, pid: job.pid, output: partial }, { keepTimer: keepTimeoutAfterDetach });
        }, effDetachMs);
        if (typeof detachTimer.unref === 'function') detachTimer.unref();
      }
      if (signal) {
        onAbort = () => {
          if (settled) return;
          const job = detachedJob || promoteChildToJob(child, rawCmd, out, runEntry.startedAt);
          if (job) {
            if (!detachedJob) {
              detachedJob = job;
              runEntry.jobId = job.id;
              if (typeof onDetachedJob === 'function') {
                try { onDetachedJob(job.id); } catch {}
              }
            }
            if (typeof timer.unref === 'function') timer.unref();
            onLog('warn', `Client disconnected mid-preset — promoted PID ${child.pid} to ${job.id}`);
            const partial = (detachedJob ? detachedJob.log : out).trim();
            done({ exitCode: null, detached: true, aborted: true, jobId: job.id, pid: job.pid, output: partial }, { keepTimer: true });
          } else {
            releaseShellRun(runId);
            killJob({ pid: child.pid });
            onLog('warn', `Client disconnected mid-preset and max background jobs reached — terminated PID ${child.pid}`);
            done({ exitCode: -1, aborted: true, output: (out + '\n[aborted: client disconnected]').trim() });
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      child.on('close', code => {
        releaseShellRun(runId);
        clearTimeout(timer);
        if (detachedJob) {
          if (detachedJob.status === 'running') detachedJob.status = 'exited';
          if (!detachedJob.finishedAt) detachedJob.finishedAt = new Date().toISOString();
          detachedJob.exitCode = code;
          pruneFinishedJobs();
          if (settled) return;
          const finalOut = detachedJob.log.trim();
          recordCompletedShellRun(cmdNorm, code, finalOut);
          done({ exitCode: code, output: finalOut });
          return;
        }
        recordCompletedShellRun(cmdNorm, code, out.trim());
        done({ exitCode: code, output: out.trim() });
      });
      child.on('error', err => {
        releaseShellRun(runId);
        clearTimeout(timer);
        if (detachedJob) {
          if (detachedJob.status === 'running') detachedJob.status = 'error';
          if (!detachedJob.finishedAt) detachedJob.finishedAt = new Date().toISOString();
          detachedJob.log += `\n${err.message}`;
          pruneFinishedJobs();
          if (settled) return;
          done({ exitCode: -1, output: err.message, errorCode: err.code || '' });
          return;
        }
        done({ exitCode: -1, output: err.message, errorCode: err.code || '' });
      });
    });
  }

  function runPreset(presetName, timeoutMs = 120000, detachAfterMs = DEFAULT_DETACH_AFTER_MS, keepTimeoutAfterDetach = false, { signal = null, appendLiveOutput = null, onDetachedJob = null, force = false } = {}) {
    const presets = loadPresets();
    const names = Object.keys(presets);
    if (!names.length) throw new Error('No presets configured in ~/.easy-mcp/config.json');
    const argv = presets[presetName];
    if (!argv) throw new Error(`Unknown preset "${presetName}". Available presets: ${names.join(', ')}`);
    return runPresetArgv(argv, timeoutMs, detachAfterMs, `preset:${presetName} (${argv.join(' ')})`, keepTimeoutAfterDetach, { signal, presetName, appendLiveOutput, onDetachedJob, force });
  }

  function runGit(gitArgs, timeoutMs = 30000, cwd = getProjectRoot()) {
    const safeArgs = ['--no-pager', '-c', 'core.pager=cat', '-c', 'core.fsmonitor=false', '-c', 'diff.external=', ...gitArgs];
    const env = buildSafeChildEnv();
    const projectRoot = getProjectRoot();
    if (!isSkipJail()) env.GIT_CEILING_DIRECTORIES = path.dirname(pathGuard.realpathOrAncestor(projectRoot));
    return new Promise((resolve) => {
      execFile('git', safeArgs, { cwd, shell: false, windowsHide: true, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, env }, (err, stdout, stderr) => {
        if (err && err.code === 'ENOENT') return resolve({ exitCode: -1, output: 'git not found on this machine', stdout: '' });
        resolve({
          exitCode: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
          output: ((stdout || '') + (stderr || '')).trim(),
          stdout: stdout || ''
        });
      });
    });
  }

  /**
   * Resolve a trusted system executable from PATH while explicitly excluding
   * CWD and projectRoot so a cloned repo cannot hijack `rg` or `git`.
   */
  async function findSystemBinaryAsync(binName, projectRoot) {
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
    const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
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

  function execSearchProcess(bin, args, cwd, env, timeoutMs = 10000) {
    return new Promise((resolve) => {
      const child = spawn(bin, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32'
      });
      const chunks = [];
      let totalBytes = 0;
      const MAX_BUF = 4 * 1024 * 1024;
      let cappedBuf = false;
      let didTimeout = false;
      let settled = false;
      let forceTimer = null;
      const done = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (forceTimer) clearTimeout(forceTimer);
        resolve(res);
      };
      child.stdout.on('data', (d) => {
        if (cappedBuf) return;
        const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
        if (totalBytes + buf.length > MAX_BUF) {
          chunks.push(buf.subarray(0, Math.max(0, MAX_BUF - totalBytes)));
          totalBytes = MAX_BUF;
          cappedBuf = true;
          killJob({ pid: child.pid });
          return;
        }
        chunks.push(buf);
        totalBytes += buf.length;
      });
      child.stderr.resume();
      const timer = setTimeout(() => {
        didTimeout = true;
        killJob({ pid: child.pid });
        forceTimer = setTimeout(() => {
          try { child.stdout?.destroy(); } catch {}
          done({ exitCode: -1, stdout: Buffer.concat(chunks, totalBytes).toString('utf8'), timedOut: true, cappedBuf });
        }, 1500);
        forceTimer.unref();
      }, timeoutMs);
      child.on('close', (code) => done({ exitCode: code, stdout: Buffer.concat(chunks, totalBytes).toString('utf8'), timedOut: didTimeout, cappedBuf }));
      child.on('error', () => done({ exitCode: -1, stdout: '', timedOut: false, cappedBuf: false, spawnErr: true }));
    });
  }

  async function findGitRepoRootAsync(startAbs, projectRoot) {
    const rootCanon = pathGuard.realpathOrAncestor(projectRoot);
    let cur = pathGuard.realpathOrAncestor(startAbs);
    for (;;) {
      if (await pathExists(path.join(cur, '.git'))) return cur;
      const isRoot = process.platform === 'win32'
        ? cur.toLowerCase() === rootCanon.toLowerCase()
        : cur === rootCanon;
      if (isRoot) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return '';
  }

  async function discoverSubmoduleRootsAsync(projectRoot, targetAbs, gitBin, env) {
    const subs = [];
    if (!(await pathExists(path.join(projectRoot, '.gitmodules')))) return subs;
    const res = await execSearchProcess(
      gitBin,
      ['--no-pager', '-c', 'core.pager=cat', '-c', 'core.fsmonitor=false', 'submodule', 'status', '--recursive'],
      projectRoot,
      env,
      5000
    );
    if (res.spawnErr || res.exitCode !== 0 || !res.stdout) return subs;
    const targetNorm = process.platform === 'win32' ? path.resolve(targetAbs).toLowerCase() : path.resolve(targetAbs);
    const seen = new Set();
    for (const rawLine of res.stdout.split(/\r?\n/)) {
      const m = rawLine.match(/^\s*[-+U ]?[0-9a-f]{40,}\s+(.+?)(?:\s+\([^)]*\))?$/i);
      if (!m) continue;
      const subRel = m[1].trim();
      if (!subRel) continue;
      let subAbs;
      try {
        subAbs = pathGuard.resolveInProject(subRel);
      } catch {
        continue;
      }
      if (!(await pathExists(path.join(subAbs, '.git')))) continue;
      const subNorm = process.platform === 'win32' ? subAbs.toLowerCase() : subAbs;
      const prefix = targetNorm.endsWith(path.sep) ? targetNorm : targetNorm + path.sep;
      if (subNorm === targetNorm || subNorm.startsWith(prefix)) {
        if (!seen.has(subNorm)) {
          seen.add(subNorm);
          subs.push(subAbs);
        }
      }
    }
    return subs;
  }

  async function tryFastSearchAsync({ projectRoot, targetAbs, targetRel, query, case_insensitive, regex, ctx, files_only, filePattern, fileRe, fileNeedle, searchRe, needle, protectSecrets, maxMatches, maxMatchesPerFile, offset, maxOutputChars }) {
    const env = buildSafeChildEnv();
    if (!isSkipJail()) env.GIT_CEILING_DIRECTORIES = path.dirname(pathGuard.realpathOrAncestor(projectRoot));

    const formatFileGroups = (fileMap, skippedSecretCount, timedOut, cappedBuf, backendName) => {
      const blocks = [];
      let totalChars = 0;
      let matchCount = 0;
      let charCapped = false;
      const entriesWithMatches = [...fileMap.entries()].filter(([, e]) => e && e.matchCount > 0);
      const totalMatchingFiles = entriesWithMatches.length;
      let displayedFiles = 0;
      const sep = files_only ? '\n' : '\n\n';
      const buildNote = (isCharCapped, dispFiles) => {
        const starved = Math.max(0, totalMatchingFiles - offset - dispFiles);
        const notes = [];
        if (offset > 0) notes.push(`skipped first ${offset} matching file(s) via offset`);
        if (matchCount >= maxMatches) notes.push(`results capped at ${maxMatches} matches`);
        if (isCharCapped) notes.push(`output capped at ${maxOutputChars.toLocaleString('en-US')} chars — pass path, file_pattern, or files_only:true to narrow`);
        if (starved > 0) notes.push(`${starved} more matching file${starved === 1 ? '' : 's'} omitted — pass offset=${offset + dispFiles} to continue`);
        if (skippedSecretCount > 0) notes.push(`skipped ${skippedSecretCount} protected secret file${skippedSecretCount === 1 ? '' : 's'}`);
        if (cappedBuf) notes.push('search output buffer capped — pass path or file_pattern to narrow');
        if (timedOut) notes.push('search timed out; results may be incomplete');
        return notes.length ? `\n\n[note: ${notes.join('; ')}]` : '';
      };
      const reservedNoteLen = buildNote(true, 0).length;
      const bodyBudget = Math.max(0, maxOutputChars - reservedNoteLen);
      for (let idx = offset; idx < entriesWithMatches.length; idx++) {
        const [rel, entry] = entriesWithMatches[idx];
        if (matchCount >= maxMatches || charCapped) break;
        const remainingMatches = maxMatches - matchCount;
        const fileCap = Math.min(maxMatchesPerFile, remainingMatches);
        const takeMatches = Math.min(entry.matchCount, fileCap);
        const perFileTruncated = entry.matchCount > takeMatches && takeMatches === maxMatchesPerFile && maxMatchesPerFile < remainingMatches;
        if (files_only) {
          const shownCnt = perFileTruncated ? entry.matchCount : takeMatches;
          const line = `${rel} (${shownCnt} match${shownCnt === 1 ? '' : 'es'})`;
          const addLen = (blocks.length ? 1 : 0) + line.length;
          if (totalChars + addLen > bodyBudget) {
            if (blocks.length === 0 && bodyBudget > 0) {
              blocks.push(safePrefix(line, bodyBudget));
              totalChars = blocks[0].length;
              matchCount += takeMatches;
              displayedFiles++;
            }
            charCapped = true;
            break;
          }
          matchCount += takeMatches;
          blocks.push(line);
          totalChars += addLen;
          displayedFiles++;
          continue;
        }
        const outLines = [`=== ${rel} ===`];
        let usedMatches = 0;
        let prevLineNum = -1;
        for (const row of entry.rows) {
          if (row.isMatch) {
            if (usedMatches >= takeMatches) break;
            usedMatches++;
          }
          if (ctx > 0 && prevLineNum >= 0 && row.lineNum > prevLineNum + 1) {
            outLines.push('--');
          }
          const sepChar = ctx > 0 ? (row.isMatch ? ':' : '-') : ':';
          const text = ctx > 0 ? row.text.trimEnd().slice(0, 200) : row.text.trim().slice(0, 200);
          outLines.push(`${row.lineNum}${sepChar} ${text}`);
          prevLineNum = row.lineNum;
        }
        if (perFileTruncated) {
          const extra = entry.matchCount - takeMatches;
          outLines.push(`  ... (+${extra} more match${extra === 1 ? '' : 'es'} in ${rel}; narrow path or increase max_matches_per_file)`);
        }
        const block = outLines.join('\n');
        const addLen = (blocks.length ? 2 : 0) + block.length;
        if (totalChars + addLen > bodyBudget) {
          if (blocks.length === 0 && bodyBudget > 0) {
            const fitted = [];
            let fitLen = 0;
            for (const l of outLines) {
              const lAdd = (fitted.length ? 1 : 0) + l.length;
              if (fitLen + lAdd > bodyBudget) {
                if (fitted.length === 0) fitted.push(safePrefix(l, bodyBudget));
                break;
              }
              fitted.push(l);
              fitLen += lAdd;
            }
            const trimmedBlock = fitted.join('\n');
            if (trimmedBlock) {
              blocks.push(trimmedBlock);
              totalChars = trimmedBlock.length;
              matchCount += takeMatches;
              displayedFiles++;
            }
          }
          charCapped = true;
          break;
        }
        matchCount += takeMatches;
        blocks.push(block);
        totalChars += addLen;
        displayedFiles++;
      }
      const note = buildNote(charCapped, displayedFiles);
      const emptyMsg = offset > 0 && totalMatchingFiles > 0
        ? `No matches at offset ${offset} (${totalMatchingFiles} matching file${totalMatchingFiles === 1 ? '' : 's'} total).`
        : 'No matches.';
      const bodyText = blocks.length ? blocks.join(sep) : emptyMsg;
      const finalText = (bodyText.length + note.length > maxOutputChars)
        ? safePrefix(bodyText, Math.max(0, maxOutputChars - note.length)) + note
        : bodyText + note;
      return {
        text: finalText,
        meta: { query, path: targetRel, matchCount, totalMatchingFiles, offset, backend: backendName, filesOnly: !!files_only }
      };
    };

    const matchesFileFilter = (rel) => {
      if (!fileRe && !fileNeedle) return true;
      const name = path.posix.basename(rel);
      return fileRe ? (fileRe.test(rel) || fileRe.test(name)) : rel.toLowerCase().includes(fileNeedle);
    };

    const cleanTarget = String(targetRel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const targetSegments = new Set(cleanTarget && cleanTarget !== '.' ? cleanTarget.split('/').filter(Boolean) : []);

    const hasSkippedDirSegment = (rel) => {
      const fullNorm = String(rel || '').replace(/\\/g, '/');
      const fullParts = fullNorm.split('/');
      for (let i = 0; i < fullParts.length - 1; i++) {
        if (fullParts[i] === '.git') return true;
      }
      let checkRel = fullNorm;
      if (cleanTarget && cleanTarget !== '.' && checkRel.startsWith(cleanTarget + '/')) {
        checkRel = checkRel.slice(cleanTarget.length + 1);
      }
      const parts = checkRel.split('/');
      for (let i = 0; i < parts.length - 1; i++) {
        if (SKIP_DIRS.has(parts[i])) return true;
      }
      return false;
    };

    // Tier 1: ripgrep (`rg`) on system PATH
    const rgBin = await findSystemBinaryAsync('rg', projectRoot);
    if (rgBin) {
      const rgArgs = [
        '--json', '--hidden', '--no-messages',
        '--max-filesize', '2M',
        '--max-depth', String(MAX_WALK_DEPTH),
        '--glob', '!**/.git/**'
      ];
      for (const d of SKIP_DIRS) {
        if (d !== '.git' && !targetSegments.has(d)) rgArgs.push('--glob', `!**/${d}/**`);
      }
      for (const noisy of NOISY_SEARCH_BASENAMES) rgArgs.push('--glob', `!${noisy}`);
      rgArgs.push('--glob', '!*.min.js', '--glob', '!*.min.css', '--glob', '!*.map', '--glob', '!*.bundle.js');
      if (filePattern) {
        if (/[*?]/.test(filePattern)) {
          rgArgs.push('--iglob', filePattern);
        } else if (!/[[\]{}!]/.test(filePattern)) {
          rgArgs.push('--iglob', filePattern.includes('/') ? `**/*${filePattern}*` : `*${filePattern}*`);
        }
      }
      if (case_insensitive) rgArgs.push('-i');
      if (!regex) rgArgs.push('-F');
      if (ctx > 0 && !files_only) rgArgs.push('-C', String(ctx));
      rgArgs.push('--', query, targetRel || '.');

      const res = await execSearchProcess(rgBin, rgArgs, projectRoot, env, 10000);
      if (!res.spawnErr && (res.exitCode === 0 || res.exitCode === 1 || res.cappedBuf || res.timedOut)) {
        const fileMap = new Map();
        const skippedSecretFiles = new Set();
        for (const rawLine of res.stdout.split('\n')) {
          if (!rawLine || rawLine[0] !== '{') continue;
          let ev;
          try { ev = JSON.parse(rawLine); } catch { continue; }
          if (ev.type !== 'match' && ev.type !== 'context') continue;
          const rawPath = ev.data?.path?.text;
          const lineNum = ev.data?.line_number;
          const lineText = String(ev.data?.lines?.text ?? '').replace(/\r?\n$/, '');
          if (!rawPath || !Number.isInteger(lineNum)) continue;
          const rel = pathGuard.relOf(path.resolve(projectRoot, rawPath));
          if (hasSkippedDirSegment(rel)) continue;
          if (protectSecrets && isSensitiveRelPath(rel)) {
            skippedSecretFiles.add(rel);
            continue;
          }
          if (isNoisySearchFile(rel) || !matchesFileFilter(rel)) continue;
          let entry = fileMap.get(rel);
          if (!entry) {
            entry = { matchCount: 0, rows: [] };
            fileMap.set(rel, entry);
          }
          const isMatch = ev.type === 'match';
          if (isMatch) entry.matchCount++;
          entry.rows.push({ lineNum, text: lineText, isMatch });
        }
        if (!(res.cappedBuf && fileMap.size === 0)) {
          return formatFileGroups(fileMap, skippedSecretFiles.size, res.timedOut, res.cappedBuf, 'rg');
        }
      }
    }

    // Tier 2: `git grep --untracked` across nearest git repo and any submodules inside targetAbs
    const hasNonPosixRegex = regex && /\\(?:[dDwWsSbBxu0-9])|\(\?[=:!<]|[*+?}]\?/.test(query);
    const nearestGitRoot = !hasNonPosixRegex ? await findGitRepoRootAsync(targetAbs || projectRoot, projectRoot) : '';
    if (!hasNonPosixRegex && nearestGitRoot) {
      const gitBin = await findSystemBinaryAsync('git', projectRoot);
      if (gitBin) {
        const repoRoots = [nearestGitRoot];
        const rootCanon = pathGuard.realpathOrAncestor(projectRoot);
        const isSuperRoot = (process.platform === 'win32' ? nearestGitRoot.toLowerCase() === rootCanon.toLowerCase() : nearestGitRoot === rootCanon);
        if (isSuperRoot) {
          const subs = await discoverSubmoduleRootsAsync(projectRoot, targetAbs || projectRoot, gitBin, env);
          for (const s of subs) {
            const sNorm = process.platform === 'win32' ? s.toLowerCase() : s;
            const nNorm = process.platform === 'win32' ? nearestGitRoot.toLowerCase() : nearestGitRoot;
            if (sNorm !== nNorm) repoRoots.push(s);
          }
        }

        const fileMap = new Map();
        const skippedSecretFiles = new Set();
        let anyTimedOut = false;
        let anyCappedBuf = false;
        let anySucceeded = false;

        for (const repoRoot of repoRoots) {
          const relFromRepo = path.relative(repoRoot, targetAbs || projectRoot).split(path.sep).join('/');
          const subTarget = (!relFromRepo || relFromRepo === '.' || relFromRepo.startsWith('..')) ? '.' : relFromRepo;
          const gArgs = [
            '--no-pager', '-c', 'core.pager=cat', '-c', 'core.fsmonitor=false',
            'grep', '-n', '-z', '-I', '--no-color', '--untracked'
          ];
          if (case_insensitive) gArgs.push('-i');
          gArgs.push(regex ? '-E' : '-F');
          if (ctx > 0 && !files_only) gArgs.push('-C', String(ctx));
          gArgs.push('-e', query, '--', subTarget);
          for (const d of SKIP_DIRS) {
            if (d !== '.git' && !targetSegments.has(d)) gArgs.push(`:(glob,exclude)**/${d}/**`);
          }
          gArgs.push(...LOCKFILE_EXCLUDES);

          const res = await execSearchProcess(gitBin, gArgs, repoRoot, env, 10000);
          if (res.spawnErr || !(res.exitCode === 0 || res.exitCode === 1 || res.cappedBuf || res.timedOut)) {
            continue;
          }
          anySucceeded = true;
          if (res.timedOut) anyTimedOut = true;
          if (res.cappedBuf) anyCappedBuf = true;
          for (const rawLine of res.stdout.split('\n')) {
            if (!rawLine || rawLine === '--') continue;
            const z1 = rawLine.indexOf('\0');
            if (z1 < 0) continue;
            const z2 = rawLine.indexOf('\0', z1 + 1);
            if (z2 < 0) continue;
            const rawPath = rawLine.slice(0, z1);
            const lineNum = Number(rawLine.slice(z1 + 1, z2));
            const lineText = rawLine.slice(z2 + 1).replace(/\r$/, '');
            if (!rawPath || !Number.isInteger(lineNum)) continue;
            const absHit = path.resolve(repoRoot, rawPath);
            const rel = pathGuard.relOf(absHit);
            if (hasSkippedDirSegment(rel)) continue;
            if (protectSecrets && (isSensitiveRelPath(rel) || isSensitiveRelPath(rawPath) || pathGuard.isSensitivePath(absHit))) {
              skippedSecretFiles.add(rel);
              continue;
            }
            if (isNoisySearchFile(rel) || !matchesFileFilter(rel)) continue;
            const isMatch = ctx === 0
              ? true
              : (searchRe
                ? searchRe.test(lineText)
                : (case_insensitive ? lineText.toLowerCase().includes(needle) : lineText.includes(needle)));
            let entry = fileMap.get(rel);
            if (!entry) {
              entry = { matchCount: 0, rows: [] };
              fileMap.set(rel, entry);
            }
            if (isMatch) entry.matchCount++;
            entry.rows.push({ lineNum, text: lineText, isMatch });
          }
        }
        if (anySucceeded && !(anyCappedBuf && fileMap.size === 0)) {
          return formatFileGroups(fileMap, skippedSecretFiles.size, anyTimedOut, anyCappedBuf, 'git-grep');
        }
      }
    }

    return null;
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
    try {
      const entries = await fs.promises.readdir(rootDir, { withFileTypes: true });
      const names = entries.filter(e => e.isFile()).map(e => e.name);
      const slns = names.filter(n => n.toLowerCase().endsWith('.sln'));
      const csprojs = names.filter(n => /\.(csproj|fsproj)$/i.test(n));
      if (slns.length || csprojs.length) {
        notes.push(`.NET (${[...slns, ...csprojs].slice(0, 4).join(', ')})`);
      }
      if (names.includes('pom.xml')) notes.push('Java / Maven (pom.xml)');
      if (names.includes('build.gradle') || names.includes('build.gradle.kts')) {
        notes.push(`Gradle (${names.includes('build.gradle.kts') ? 'build.gradle.kts' : 'build.gradle'})`);
      }
      if (names.includes('CMakeLists.txt')) notes.push('C/C++ (CMakeLists.txt)');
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
          path: { type: 'string', minLength: 1, description: 'Relative path to the file inside the project folder.' },
          start_line: { type: 'number', description: 'Optional 1-based starting line number (inclusive).' },
          end_line: { type: 'number', description: 'Optional 1-based ending line number (inclusive; must be >= start_line).' }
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
        const buildHeader = (endLn, isCapped) => (ranged || isCapped)
          ? `File: ${rel} (lines ${start}-${endLn} of ${total})`
          : `File: ${rel} (${total} lines)`;
        const buildFooter = (endLn) => ranged
          ? `\n\n[Showing lines ${start}-${endLn} of ${total} (capped at ${maxLines} lines / ${(maxChars / 1000).toFixed(0)} KB). Pass start_line=${endLn + 1} to continue.]`
          : `\n\n[Showing lines ${start}-${endLn} of ${total}. Pass start_line/end_line to read more, or use file_outline / search_files to jump to a specific symbol.]`;
        const maxHeaderLen = Math.max(buildHeader(requestedEnd, false).length, buildHeader(requestedEnd, true).length);
        const maxFooterLen = buildFooter(requestedEnd).length;
        const fullBodyBudget = Math.max(0, maxChars - buildHeader(requestedEnd, false).length - 2);
        const cappedBodyBudget = Math.max(0, maxChars - maxHeaderLen - 2 - maxFooterLen);
        const outLines = [];
        let charCount = 0;
        let actualEnd = start - 1;
        let capped = false;
        for (let ln = start; ln <= requestedEnd; ln++) {
          if (outLines.length >= maxLines) { capped = true; break; }
          const formatted = `${ln}|${lines[ln - 1]}`;
          const nextChars = charCount + (outLines.length ? 1 : 0) + formatted.length;
          if (nextChars > fullBodyBudget) {
            capped = true;
            if (outLines.length === 0 && cappedBodyBudget > 0) {
              const clipped = cappedBodyBudget > 1 ? safePrefix(formatted, cappedBodyBudget - 1) + '…' : safePrefix(formatted, cappedBodyBudget);
              outLines.push(clipped);
              charCount = clipped.length;
              actualEnd = ln;
            }
            break;
          }
          outLines.push(formatted);
          charCount = nextChars;
          actualEnd = ln;
        }
        if (capped) {
          while (outLines.length > 0) {
            const h = buildHeader(actualEnd, true);
            const f = buildFooter(actualEnd);
            if (h.length + 2 + charCount + f.length <= maxChars) break;
            if (outLines.length === 1) {
              const room = Math.max(0, maxChars - h.length - 2 - f.length);
              outLines[0] = room > 1 ? safePrefix(outLines[0], room - 1) + '…' : safePrefix(outLines[0], room);
              charCount = outLines[0].length;
              break;
            }
            const popped = outLines.pop();
            charCount -= popped.length + 1;
            actualEnd--;
          }
        }
        const header = buildHeader(actualEnd, capped);
        const footer = capped ? buildFooter(actualEnd) : '';
        return {
          text: `${header}\n\n${outLines.join('\n')}${footer}`,
          meta: { path: rel, startLine: start, endLine: actualEnd, totalLines: total, ranged }
        };
      }
    },
    {
      name: 'read_files',
      category: 'File Read',
      description: 'Read several text files at once (up to 20 files). Pass paths: [string] for whole files or ranges: [{ path, start_line?, end_line? }] for targeted slices. Compact N| line numbers; fairly budgeted up to 60 KB total.',
      inputSchema: {
        type: 'object',
        properties: {
          paths: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 }, description: 'List of relative file paths to read in full (up to 20).' },
          ranges: {
            type: 'array',
            minItems: 1,
            description: 'List of targeted file slices to read (up to 20); mutually exclusive with paths.',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string', minLength: 1, description: 'Relative file path inside the project.' },
                start_line: { type: 'number', description: 'Optional 1-based start line (inclusive).' },
                end_line: { type: 'number', description: 'Optional 1-based end line (inclusive).' }
              },
              required: ['path']
            }
          }
        }
      },
      run: async ({ paths, ranges }) => {
        const hasPaths = Array.isArray(paths) && paths.length > 0;
        const hasRanges = Array.isArray(ranges) && ranges.length > 0;
        if (hasPaths && hasRanges) {
          throw new Error('Provide either paths or ranges, not both.');
        }
        const items = [];
        if (hasRanges) {
          for (const r of ranges) {
            if (!r || typeof r.path !== 'string' || !r.path.trim()) throw new Error('Each entry in ranges must have a non-empty string path');
            items.push({ path: r.path, start_line: r.start_line, end_line: r.end_line });
          }
        } else if (hasPaths) {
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
        const CUMULATIVE_CHARS = 60000;
        let totalBytes = 0;
        const readPaths = [];
        const fileMetas = [];
        const fileCache = new Map();
        const entries = [];
        let successCount = 0;
        let failedCount = 0;
        const skippedCount = 0;
        let firstError = '';

        // Pass 1: resolve, validate, and collect all entries in request order
        for (let idx = 0; idx < items.length; idx++) {
          const item = items[idx];
          const p = item.path;
          try {
            const abs = pathGuard.resolveInProject(p);
            pathGuard.assertNotSensitive(abs);
            const cacheKey = process.platform === 'win32' ? abs.toLowerCase() : abs;
            let cached = fileCache.get(cacheKey);
            if (!cached) {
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
              const text = bufferToUtf8Text(await fs.promises.readFile(abs));
              totalBytes += st.size;
              const lines = text.replace(/\r\n/g, '\n').split('\n');
              cached = { rel, lines, total: lines.length };
              fileCache.set(cacheKey, cached);
            }
            const { rel, lines, total } = cached;
            const start = item.start_line != null ? Math.max(1, Math.floor(Number(item.start_line)) || 1) : 1;
            const ranged = item.start_line != null || item.end_line != null;
            if (item.end_line != null) {
              const rawEndCheck = Math.floor(Number(item.end_line));
              if (!Number.isFinite(rawEndCheck) || rawEndCheck < start) throw new Error('end_line must be >= start_line');
            }
            if (start > total) {
              successCount++;
              readPaths.push(rel);
              const metaObj = { path: rel, startLine: start, endLine: total, ranged };
              fileMetas.push(metaObj);
              const block = `===== ${rel} (${total} lines — requested start_line ${start} is past end of file) =====`;
              entries.push({ kind: 'fixed', block, fullLen: block.length, metaObj });
              continue;
            }
            const rawEnd = item.end_line != null ? Math.floor(Number(item.end_line)) : total;
            const end = Math.min(total, rawEnd);
            successCount++;
            readPaths.push(rel);
            const metaObj = { path: rel, startLine: start, endLine: end, ranged };
            fileMetas.push(metaObj);
            const rangeLabel = ranged ? ` (lines ${start}-${end} of ${total})` : ` (${total} lines)`;
            const fullHeader = `===== ${rel}${rangeLabel} =====`;
            let bodyLen = 0;
            for (let ln = start; ln <= end; ln++) {
              bodyLen += (ln > start ? 1 : 0) + String(ln).length + 1 + lines[ln - 1].length;
            }
            entries.push({
              kind: 'file',
              rel,
              lines,
              total,
              start,
              end,
              ranged,
              metaObj,
              fullLen: fullHeader.length + 1 + bodyLen,
              block: ''
            });
          } catch (e) {
            failedCount++;
            const cleanErr = sanitizeFsError(e, p, projectRoot, canonicalRoot);
            if (!firstError) firstError = cleanErr;
            const block = `===== ${p} =====\n[error] ${cleanErr}`;
            entries.push({ kind: 'fixed', block, fullLen: block.length });
          }
        }

        const hadError = failedCount > 0;
        const allFailed = failedCount > 0 && successCount === 0;
        let header = '';
        if (failedCount > 0 && successCount > 0) {
          header = `read_files: ${successCount} succeeded, ${failedCount} failed (see [error] entries below)\n\n`;
        }

        // Pass 2: shortest-first water-filling across all entries within CUMULATIVE_CHARS
        const totalSepLen = entries.length > 1 ? (entries.length - 1) * 2 : 0;
        let remBudget = Math.max(0, CUMULATIVE_CHARS - header.length - totalSepLen);
        const byLength = entries.slice().sort((a, b) => a.fullLen - b.fullLen);

        for (let i = 0; i < byLength.length; i++) {
          const entry = byLength[i];
          const share = Math.floor(remBudget / (byLength.length - i));
          if (entry.kind === 'fixed') {
            if (entry.block.length > share) {
              entry.block = safePrefix(entry.block, share);
            }
            remBudget -= entry.block.length;
            continue;
          }
          const { rel, lines, total, start, end, ranged, metaObj } = entry;
          if (entry.fullLen <= share) {
            const formatted = [];
            for (let ln = start; ln <= end; ln++) formatted.push(`${ln}|${lines[ln - 1]}`);
            const rangeLabel = ranged ? ` (lines ${start}-${end} of ${total})` : ` (${total} lines)`;
            entry.block = `===== ${rel}${rangeLabel} =====\n${formatted.join('\n')}`;
            metaObj.endLine = end;
            remBudget -= entry.block.length;
            continue;
          }
          // Truncate to fit strictly within share
          const buildFileBlock = (outLines, actualEnd, fileChars) => {
            const rangeLabel = ` (lines ${start}-${actualEnd} of ${total})`;
            const note = `\n[truncated at ${formatBytesShort(fileChars)} — use read_file with start_line=${actualEnd + 1}]`;
            return `===== ${rel}${rangeLabel} =====\n${outLines.join('\n')}${note}`;
          };
          const probeHeaderLen = `===== ${rel} (lines ${start}-${end} of ${total}) =====\n`.length;
          const probeNoteLen = `\n[truncated at 999.9 KB — use read_file with start_line=${end + 1}]`.length;
          const lineBudget = Math.max(0, share - probeHeaderLen - probeNoteLen);
          const formatted = [];
          let fileChars = 0;
          let actualEnd = start - 1;
          for (let ln = start; ln <= end; ln++) {
            const lineStr = `${ln}|${lines[ln - 1]}`;
            const nextChars = fileChars + (formatted.length ? 1 : 0) + lineStr.length;
            if (nextChars > lineBudget) {
              if (formatted.length === 0 && lineBudget > 0) {
                const clipped = lineBudget > 1 ? safePrefix(lineStr, lineBudget - 1) + '…' : safePrefix(lineStr, lineBudget);
                formatted.push(clipped);
                fileChars = clipped.length;
                actualEnd = ln;
              }
              break;
            }
            formatted.push(lineStr);
            fileChars = nextChars;
            actualEnd = ln;
          }
          let block = formatted.length > 0
            ? buildFileBlock(formatted, actualEnd, fileChars)
            : `===== ${rel} (lines ${start}-${start} of ${total}) =====\n[truncated — use read_file with start_line=${start}]`;
          while (block.length > share && formatted.length > 1) {
            const popped = formatted.pop();
            fileChars -= popped.length + 1;
            actualEnd--;
            block = buildFileBlock(formatted, actualEnd, fileChars);
          }
          if (block.length > share) {
            if (formatted.length === 1) {
              const overhead = buildFileBlock([''], actualEnd, fileChars).length;
              const room = Math.max(0, share - overhead);
              formatted[0] = room > 1 ? safePrefix(formatted[0], room - 1) + '…' : safePrefix(formatted[0], room);
              fileChars = formatted[0].length;
              block = buildFileBlock(formatted, actualEnd, fileChars);
            }
            if (block.length > share) {
              block = safePrefix(block, share);
            }
          }
          metaObj.endLine = Math.max(start, actualEnd);
          entry.block = block;
          remBudget -= entry.block.length;
        }

        const out = entries.map(e => e.block);
        return {
          text: header + out.join('\n\n'),
          meta: {
            paths: readPaths.length ? readPaths : items.map(x => String(x.path)),
            files: fileMetas.length ? fileMetas : items.map(x => ({ path: String(x.path), startLine: x.start_line, endLine: x.end_line, ranged: x.start_line != null || x.end_line != null })),
            totalBytes,
            hadError,
            partialErrors: (failedCount > 0 && successCount > 0) ? failedCount : 0,
            skippedCount
          },
          isError: allFailed,
          error: allFailed ? firstError : ''
        };
      }
    },
    {
      name: 'file_outline',
      category: 'File Read',
      description: 'Extract structural symbols (functions, classes, methods, exports, headings, or top-level JSON/YAML keys) with 1-based line numbers without reading the entire body. Supports JS/TS, C#/.csproj/.sln, Python, Go, Rust, Java, C/C++, SQL, Markdown, JSON, YAML, and generic source files.',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', minLength: 1, description: 'Relative path to the source or config file to outline.' } },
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
        const noteStr = '\n\n[note: outline capped at 200 symbols / 15 KB]';
        const totalLinesEst = rawText.replace(/\r\n/g, '\n').split('\n').length;
        const headerEstLen = `Outline: ${rel} (200 symbols, ${totalLinesEst} lines)`.length;
        const bodyBudget = Math.max(0, 15000 - headerEstLen - 2 - noteStr.length);
        const { symbols, truncated, totalLines } = extractFileOutline(rawText, abs, bodyBudget);
        const header = `Outline: ${rel} (${symbols.length} symbol${symbols.length === 1 ? '' : 's'}, ${totalLines} lines)`;
        const body = symbols.length ? symbols.join('\n') : '(no top-level symbols detected)';
        const note = truncated ? noteStr : '';
        return {
          text: `${header}\n\n${body}${note}`,
          meta: { path: rel, symbolCount: symbols.length, totalLines }
        };
      }
    },
    {
      name: 'write_file',
      category: 'File Write',
      description: 'Create or overwrite a text file in the project folder. Automatically creates missing parent directories and records an Undo snapshot.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, description: 'Relative destination file path inside the project.' },
          content: { type: 'string', description: 'Full UTF-8 text content to write.' }
        },
        required: ['path', 'content']
      },
      write: true,
      run: async ({ path: p, content }, ctx) => {
        if (!String(p).trim()) throw new Error('path must be a non-empty string');
        if (typeof content !== 'string') throw new Error('content must be a string');
        const abs = pathGuard.resolveInProject(p);
        pathGuard.assertNotSensitive(abs);
        pathGuard.assertNotGitInternal(abs, { forceBlock: !ctx.allowShellScope });
        const rel = pathGuard.relOf(abs);
        const projectRoot = getProjectRoot();
        return await withFileLock(abs, async () => {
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
            const targetEol = await detectPreferredEolAsync(prevBuf, projectRoot);
            const finalContent = normalizeEol(content, targetEol);
            await fs.promises.mkdir(path.dirname(abs), { recursive: true });
            const newBuf = Buffer.from(finalContent, 'utf8');
            await fs.promises.writeFile(abs, newBuf);
            if (ctx?.recordSnapshot) {
              ctx.recordSnapshot(
                snapReason ? [] : [{ kind: 'file', abs, rel, existed, prevBuf, postHash: sha256Buf(newBuf) }],
                snapReason
              );
            }
            const bytes = newBuf.length;
            const lines = finalContent.length === 0 ? 0 : finalContent.split('\n').length;
            return {
              text: `${existed ? 'Wrote' : 'Created'} ${rel} (${lines} lines, ${bytes.toLocaleString('en-US')} bytes)`,
              meta: { path: rel, bytes, lines, created: !existed }
            };
          } catch (err) {
            throw wrapFsErr(err, rel);
          }
        });
      }
    },
    {
      name: 'write_files',
      category: 'File Write',
      description: 'Create or overwrite several text files atomically in one call (rolls back earlier writes if a later write fails).',
      inputSchema: {
        type: 'object',
        properties: {
          files: {
            type: 'array',
            minItems: 1,
            description: 'Non-empty list of { path, content } files to write.',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string', minLength: 1, description: 'Relative destination file path.' },
                content: { type: 'string', description: 'Full UTF-8 text content to write.' }
              },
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
        const preChecked = [];
        const seenAbs = new Set();
        for (const f of files) {
          if (!f || typeof f.path !== 'string' || !f.path.trim() || typeof f.content !== 'string') {
            throw new Error('Each entry in files must have a non-empty string path and string content');
          }
          const abs = pathGuard.resolveInProject(f.path);
          pathGuard.assertNotSensitive(abs);
          pathGuard.assertNotGitInternal(abs, { forceBlock: !ctx.allowShellScope });
          const rel = pathGuard.relOf(abs);
          const normKey = process.platform === 'win32' ? abs.toLowerCase() : abs;
          if (seenAbs.has(normKey)) {
            throw new Error(`Duplicate path in write_files: "${rel}"`);
          }
          seenAbs.add(normKey);
          preChecked.push({ abs, rel, content: f.content });
        }
        const projectRoot = getProjectRoot();
        return await withFileLock(preChecked.map(x => x.abs), async () => {
          const validated = [];
          let snapReason = '';
          for (const item of preChecked) {
            const { abs, rel, content } = item;
            let existed = false;
            let prevBuf = null;
            let rollbackBuf = null;
            try {
              const st = await fs.promises.stat(abs);
              if (st.isDirectory()) {
                const e = new Error('Path is a directory, not a file');
                e.code = 'EISDIR';
                throw wrapFsErr(e, rel);
              }
              existed = true;
              if (st.size <= MAX_SINGLE_SNAPSHOT_BYTES) {
                prevBuf = await fs.promises.readFile(abs);
                rollbackBuf = prevBuf;
              } else {
                if (!snapReason) snapReason = `Previous file ${rel} exceeded ${formatBytesShort(MAX_SINGLE_SNAPSHOT_BYTES)} snapshot limit`;
              }
            } catch (err) {
              if (err && err.code !== 'ENOENT') throw wrapFsErr(err, rel);
            }
            const targetEol = await detectPreferredEolAsync(prevBuf, projectRoot);
            const finalContent = normalizeEol(content, targetEol);
            validated.push({ abs, rel, content: finalContent, existed, prevBuf, rollbackBuf });
          }

          const metaFiles = [];
          const snapEntries = [];
          const linesOut = [];
          const written = [];
          try {
            for (const item of validated) {
              const { abs, rel, content, existed, prevBuf } = item;
              await fs.promises.mkdir(path.dirname(abs), { recursive: true });
              const newBuf = Buffer.from(content, 'utf8');
              await fs.promises.writeFile(abs, newBuf);
              written.push(item);
              if (!snapReason) {
                snapEntries.push({ kind: 'file', abs, rel, existed, prevBuf, postHash: sha256Buf(newBuf) });
              }
              const bytes = newBuf.length;
              const lines = content.length === 0 ? 0 : content.split('\n').length;
              metaFiles.push({ path: rel, bytes, lines, created: !existed });
              linesOut.push(`${existed ? 'Wrote' : 'Created'} ${rel} (${lines} lines, ${bytes.toLocaleString('en-US')} bytes)`);
            }
          } catch (err) {
            // Roll back already-written files in reverse order so partial writes don't linger
            for (let i = written.length - 1; i >= 0; i--) {
              const w = written[i];
              try {
                if (w.existed && w.rollbackBuf !== null) {
                  await fs.promises.writeFile(w.abs, w.rollbackBuf);
                } else if (!w.existed) {
                  await fs.promises.unlink(w.abs);
                }
              } catch {}
            }
            const failedItem = validated[written.length];
            throw wrapFsErr(err, failedItem ? failedItem.rel : '');
          }
          if (ctx?.recordSnapshot) {
            ctx.recordSnapshot(snapReason ? [] : snapEntries, snapReason);
          }
          return { text: linesOut.join('\n'), meta: { files: metaFiles } };
        });
      }
    },
    {
      name: 'edit_file',
      category: 'File Write',
      description: 'Edit an existing file. Prefer search/replace mode (old_text + new_text with 2–3 lines of surrounding context). Use line-range mode (start_line[/end_line] or insert_after_line + expected_start/expected_end) only for large contiguous blocks, and NEVER combine old_text with line numbers or mix top-level edit params with edits: [...]. If old_text fails, call read_file to inspect the current lines before retrying.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, description: 'Relative path to the existing file to edit.' },
          old_text: { type: 'string', description: 'Search/replace mode: exact text to find (cannot combine with line-range params).' },
          new_text: { type: 'string', description: 'Replacement or inserted text (pass "" in line-range mode to delete lines).' },
          replace_all: { type: 'boolean', description: 'Search/replace mode: replace every occurrence of old_text instead of requiring a unique match.' },
          start_line: { type: 'number', description: 'Line-range mode: 1-based first line to replace/delete (cannot combine with old_text or insert_after_line).' },
          end_line: { type: 'number', description: 'Line-range mode: 1-based last line to replace/delete (inclusive; defaults to start_line).' },
          insert_after_line: { type: 'number', description: 'Insert mode: 0-based line number after which to insert new_text (0 inserts at top of file).' },
          expected_start: { type: 'string', description: 'Optional anchor text expected on start_line (or insert_after_line) to prevent stale-line edits.' },
          expected_end: { type: 'string', description: 'Optional anchor text expected on end_line to prevent stale-line edits.' },
          line_coords: {
            type: 'string',
            enum: ['original', 'sequential'],
            description: 'Coordinate basis for line-range / insert_after_line edits in a batch: "original" (default) evaluates all line numbers against the pre-call file and auto-shifts when earlier edits insert or delete lines; "sequential" applies edits in array order against the live mutated buffer without auto-shifting.'
          },
          edits: {
            type: 'array',
            description: 'Atomic batch of up to 50 edit objects applied to the same file.',
            items: {
              type: 'object',
              properties: {
                old_text: { type: 'string', description: 'Exact text to find in search/replace mode.' },
                new_text: { type: 'string', description: 'Replacement or inserted text.' },
                replace_all: { type: 'boolean', description: 'Replace all occurrences of old_text.' },
                start_line: { type: 'number', description: '1-based start line for line-range replacement/deletion.' },
                end_line: { type: 'number', description: '1-based end line (inclusive) for line-range replacement/deletion.' },
                insert_after_line: { type: 'number', description: '0-based line after which to insert new_text.' },
                expected_start: { type: 'string', description: 'Optional anchor text expected on start_line.' },
                expected_end: { type: 'string', description: 'Optional anchor text expected on end_line.' }
              },
              required: ['new_text']
            }
          }
        },
        required: ['path']
      },
      write: true,
      run: async ({ path: p, old_text, new_text, replace_all, start_line, end_line, insert_after_line, expected_start, expected_end, line_coords, edits }, ctx) => {
        if (!String(p).trim()) throw new Error('path must be a non-empty string');
        const lineCoordsMode = line_coords === 'sequential' ? 'sequential' : 'original';
        let list;
        if (edits !== undefined) {
          const hasTopLevelEdit = old_text !== undefined || new_text !== undefined ||
            start_line !== undefined || end_line !== undefined ||
            insert_after_line !== undefined || expected_start !== undefined || expected_end !== undefined;
          if (hasTopLevelEdit) {
            throw new Error('Cannot combine edits: [...] with top-level edit parameters (old_text, new_text, start_line, end_line, insert_after_line).');
          }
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
        const projectRoot = getProjectRoot();

        for (let i = 0; i < list.length; i++) {
          const it = list[i] || {};
          const prefix = list.length > 1 ? `Edit #${i + 1}: ` : '';
          const hasOld = it.old_text !== undefined;
          const hasLineRange = it.start_line !== undefined || it.end_line !== undefined;
          const hasInsert = it.insert_after_line !== undefined;
          if (hasOld && (hasLineRange || hasInsert)) {
            throw new Error(`${prefix}Cannot combine old_text with start_line, end_line, or insert_after_line.`);
          }
          if (hasInsert && hasLineRange) {
            throw new Error(`${prefix}Cannot combine insert_after_line with start_line or end_line.`);
          }
        }

        const cacheKey = makeEditCacheKey(ctx?.sessionId, 'edit_file', { path: rel, list, replace_all: !!replace_all, line_coords: lineCoordsMode });

        return await withFileLock(abs, async () => {
          let origText;
          try {
            origText = await readTextFileAsync(abs);
          } catch (err) {
            if (err && err.code === 'ENOENT') {
              throw new Error(`File "${rel}" does not exist yet. Use write_file to create it.${await suggestNearbyFilesAsync(abs)}`);
            }
            throw wrapFsErr(err, rel);
          }

          let text = origText;
          let applied = [];
          let netDelta = 0;

          try {
            const batchRes = applyFileEditBatch(origText, list, rel, {
              defaultReplaceAll: !!replace_all,
              prefixOf: (idx) => (list.length > 1 ? `Edit #${idx + 1}: ` : ''),
              labelOf: (idx) => `Edit #${idx + 1}`,
              lineCoordsMode
            });
            text = batchRes.text;
            applied = batchRes.applied;
            netDelta = batchRes.netDelta;
          } catch (editErr) {
            const msg = String(editErr?.message || '');
            if (msg.includes('old_text not found') || msg.includes('expected_start mismatch') || msg.includes('expected_end mismatch')) {
              const idemp = await tryGetIdempotentEditResult(cacheKey);
              if (idemp) return idemp;
            }
            throw editErr;
          }

          if (!/\n/.test(origText) && /\n/.test(text)) {
            const attrEol = await getRepoGitattributesEolAsync(projectRoot);
            if (attrEol) text = normalizeEol(text, attrEol);
          }

          const newBuf = Buffer.from(text, 'utf8');
          const postHash = sha256Buf(newBuf);
          await fs.promises.writeFile(abs, newBuf);
          if (ctx?.recordSnapshot) {
            const prevBuf = Buffer.from(origText, 'utf8');
            if (prevBuf.length <= MAX_SINGLE_SNAPSHOT_BYTES) {
              ctx.recordSnapshot([{ kind: 'file', abs, rel, existed: true, prevBuf, postHash }]);
            } else {
              ctx.recordSnapshot([], `File exceeded ${formatBytesShort(MAX_SINGLE_SNAPSHOT_BYTES)} snapshot limit`);
            }
          }
          const addedLines = applied.reduce((s, e) => s + (e.addedLines || 0), 0);
          const removedLines = applied.reduce((s, e) => s + (e.removedLines || 0), 0);
          let msg;
          if (applied.length > 1) {
            const netNote = netDelta !== 0 ? `, net ${netDelta > 0 ? `+${netDelta}` : netDelta} line${Math.abs(netDelta) === 1 ? '' : 's'}` : '';
            const bullets = formatEditShiftBullets(applied);
            msg = `Edited ${rel} (${applied.length} edits applied${netNote})\n${bullets.join('\n')}`;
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
            if (e.occurrences <= 1) {
              const updatedLines = text.replace(/\r\n/g, '\n').split('\n');
              if (updatedLines.length > 0) {
                const ctxStart = e.mode === 'insert-after'
                  ? Math.max(1, e.afterLine + 1)
                  : Math.max(1, e.startLine || 1);
                const spanCount = Math.max(1, Math.min(e.newLines || 1, 10));
                const ctxEnd = Math.min(updatedLines.length, ctxStart + spanCount - 1);
                const snippet = formatLineContext(updatedLines, Math.min(ctxStart, updatedLines.length), ctxEnd);
                if (snippet) {
                  const clipped = snippet.length > 1500 ? snippet.slice(0, 1500) + '\n[...]' : snippet;
                  msg += `\n\n${clipped}`;
                }
              }
            }
          }
          const resObj = { text: msg, meta: { path: rel, edits: applied, addedLines, removedLines } };
          recordIdempotentEditResult(cacheKey, resObj, new Map([[abs, postHash]]));
          return resObj;
        });
      }
    },
    {
      name: 'edit_files',
      category: 'File Write',
      description: 'Apply edits atomically across multiple files (up to 25 files, 100 edits) with one combined Undo snapshot. Prefer old_text + new_text with 2–3 lines of surrounding context and NEVER combine old_text with line numbers. Keep batches focused (3–8 edits) since any single mismatch aborts the whole call; on failure, call read_file on the failing path before retrying.',
      inputSchema: {
        type: 'object',
        properties: {
          line_coords: {
            type: 'string',
            enum: ['original', 'sequential'],
            description: 'Coordinate basis for line-range / insert_after_line edits per file: "original" (default) evaluates all line numbers against each pre-call file and auto-shifts when earlier edits insert or delete lines; "sequential" applies edits in array order against the live mutated buffer without auto-shifting.'
          },
          edits: {
            type: 'array',
            minItems: 1,
            maxItems: 100,
            description: 'Atomic batch of edits across one or more files (up to 25 unique files, 100 total edits).',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string', minLength: 1, description: 'Relative file path inside the project.' },
                old_text: { type: 'string', description: 'Search/replace mode: exact text to find (cannot combine with line-range params).' },
                new_text: { type: 'string', description: 'Replacement or inserted text (pass "" in line-range mode to delete lines).' },
                replace_all: { type: 'boolean', description: 'Replace all occurrences of old_text instead of requiring a unique match.' },
                start_line: { type: 'number', description: '1-based start line for line-range replacement/deletion.' },
                end_line: { type: 'number', description: '1-based end line (inclusive) for line-range replacement/deletion.' },
                insert_after_line: { type: 'number', description: '0-based line after which to insert new_text (0 inserts at top of file).' },
                expected_start: { type: 'string', description: 'Optional anchor text expected on start_line (or insert_after_line).' },
                expected_end: { type: 'string', description: 'Optional anchor text expected on end_line.' }
              },
              required: ['path', 'new_text']
            }
          }
        },
        required: ['edits']
      },
      write: true,
      run: async ({ edits, line_coords }, ctx) => {
        if (!Array.isArray(edits) || edits.length === 0) {
          throw new Error('edits must be a non-empty array of edit objects');
        }
        if (edits.length > 100) {
          throw new Error('Too many edits in edit_files (limit 100)');
        }
        const lineCoordsMode = line_coords === 'sequential' ? 'sequential' : 'original';
        const projectRoot = getProjectRoot();
        const fileGroups = new Map();
        const normalizedForCache = [];
        for (let i = 0; i < edits.length; i++) {
          const it = edits[i] || {};
          const prefix = `Edit #${i + 1}: `;
          if (typeof it.path !== 'string' || !it.path.trim()) {
            throw new Error(`${prefix}path must be a non-empty string`);
          }
          const hasOld = it.old_text !== undefined;
          const hasLineRange = it.start_line !== undefined || it.end_line !== undefined;
          const hasInsert = it.insert_after_line !== undefined;
          if (hasOld && (hasLineRange || hasInsert)) {
            throw new Error(`${prefix}Cannot combine old_text with start_line, end_line, or insert_after_line.`);
          }
          if (hasInsert && hasLineRange) {
            throw new Error(`${prefix}Cannot combine insert_after_line with start_line or end_line.`);
          }
          const abs = pathGuard.resolveInProject(it.path);
          pathGuard.assertNotSensitive(abs);
          pathGuard.assertNotGitInternal(abs, { forceBlock: !ctx.allowShellScope });
          const rel = pathGuard.relOf(abs);
          const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
          let grp = fileGroups.get(key);
          if (!grp) {
            if (fileGroups.size >= 25) {
              throw new Error('Too many unique files in edit_files (limit 25)');
            }
            grp = { abs, rel, items: [] };
            fileGroups.set(key, grp);
          }
          grp.items.push({ globalIdx: i, item: it });
          normalizedForCache.push({ ...it, path: rel });
        }

        const cacheKey = makeEditCacheKey(ctx?.sessionId, 'edit_files', { edits: normalizedForCache, line_coords: lineCoordsMode });
        const lockPaths = [...fileGroups.values()].map(g => g.abs);

        return await withFileLock(lockPaths, async () => {
          const prepared = [];
          try {
            for (const grp of fileGroups.values()) {
              const { abs, rel, items } = grp;
              let origText;
              try {
                origText = await readTextFileAsync(abs);
              } catch (err) {
                if (err && err.code === 'ENOENT') {
                  throw new Error(`File "${rel}" does not exist yet. Use write_file to create it.${await suggestNearbyFilesAsync(abs)}`);
                }
                throw wrapFsErr(err, rel);
              }

              const batchRes = applyFileEditBatch(origText, items.map(e => e.item), rel, {
                defaultReplaceAll: false,
                prefixOf: (idx) => `Edit #${items[idx].globalIdx + 1} (${rel}): `,
                labelOf: (idx) => `Edit #${items[idx].globalIdx + 1}`,
                lineCoordsMode
              });
              let text = batchRes.text;
              const applied = batchRes.applied;

              if (!/\n/.test(origText) && /\n/.test(text)) {
                const attrEol = await getRepoGitattributesEolAsync(projectRoot);
                if (attrEol) text = normalizeEol(text, attrEol);
              }
              const prevBuf = Buffer.from(origText, 'utf8');
              const newBuf = Buffer.from(text, 'utf8');
              prepared.push({
                abs,
                rel,
                prevBuf,
                newBuf,
                postHash: sha256Buf(newBuf),
                edits: applied,
                addedLines: applied.reduce((s, e) => s + (e.addedLines || 0), 0),
                removedLines: applied.reduce((s, e) => s + (e.removedLines || 0), 0)
              });
            }
          } catch (editErr) {
            const msg = String(editErr?.message || '');
            if (msg.includes('old_text not found') || msg.includes('expected_start mismatch') || msg.includes('expected_end mismatch')) {
              const idemp = await tryGetIdempotentEditResult(cacheKey);
              if (idemp) return idemp;
            }
            throw editErr;
          }

          const written = [];
          const snapEntries = [];
          let snapReason = '';
          const postHashes = new Map();
          try {
            for (const f of prepared) {
              await fs.promises.writeFile(f.abs, f.newBuf);
              written.push(f);
              postHashes.set(f.abs, f.postHash);
              if (!snapReason) {
                if (f.prevBuf.length <= MAX_SINGLE_SNAPSHOT_BYTES) {
                  snapEntries.push({ kind: 'file', abs: f.abs, rel: f.rel, existed: true, prevBuf: f.prevBuf, postHash: f.postHash });
                } else {
                  snapReason = `File ${f.rel} exceeded ${formatBytesShort(MAX_SINGLE_SNAPSHOT_BYTES)} snapshot limit`;
                }
              }
            }
          } catch (err) {
            for (let i = written.length - 1; i >= 0; i--) {
              const w = written[i];
              try { await fs.promises.writeFile(w.abs, w.prevBuf); } catch {}
            }
            const failedItem = prepared[written.length];
            throw wrapFsErr(err, failedItem ? failedItem.rel : '');
          }

          if (ctx?.recordSnapshot) {
            ctx.recordSnapshot(snapReason ? [] : snapEntries, snapReason);
          }

          const addedLines = prepared.reduce((s, f) => s + f.addedLines, 0);
          const removedLines = prepared.reduce((s, f) => s + f.removedLines, 0);
          const linesOut = prepared.map(f => {
            const delta = [f.addedLines ? `+${f.addedLines}` : '', f.removedLines ? `-${f.removedLines}` : ''].filter(Boolean).join(' ');
            const headerLine = `Edited ${f.rel} (${f.edits.length} edit${f.edits.length === 1 ? '' : 's'}${delta ? ', ' + delta : ''})`;
            const hasShift = f.edits.length > 1 && f.edits.some(e =>
              e.lineShift !== 0 ||
              (e.mode === 'insert-after'
                ? e.finalStartLine !== ((e.origAfterLine ?? e.afterLine) + 1)
                : e.finalStartLine !== e.origStartLine)
            );
            if (!hasShift) return headerLine;
            return `${headerLine}\n${formatEditShiftBullets(f.edits, '  ').join('\n')}`;
          });
          const resObj = {
            text: linesOut.join('\n'),
            meta: {
              files: prepared.map(f => ({
                path: f.rel,
                edits: f.edits,
                addedLines: f.addedLines,
                removedLines: f.removedLines
              })),
              addedLines,
              removedLines
            }
          };
          recordIdempotentEditResult(cacheKey, resObj, postHashes);
          return resObj;
        });
      }
    },
    {
      name: 'list_directory',
      category: 'File Read',
      description: 'List files and folders in a project directory in compact format (dirs/, files with short sizes). Optionally pass depth (1-4, default 1) for a recursive tree view (skips node_modules/.git/dist/etc.).',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Optional relative folder path (defaults to project root ".").' },
          depth: { type: 'number', description: 'Optional recursion depth from 1 to 4 (default 1).' }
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
      description: 'Search file contents across the project (uses ripgrep or git grep when available, including git submodules, with JS fallback; respects .gitignore and skips build/lock/minified/binary files and protected secrets). Results are grouped by file with per-file caps and pagination (offset).',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 1, description: 'Text or regex pattern to search for.' },
          path: { type: 'string', description: 'Optional relative subdirectory or single file path to scope the search.' },
          case_insensitive: { type: 'boolean', description: 'Match without regard to letter case.' },
          regex: { type: 'boolean', description: 'Treat query as a regular expression (max 200 chars; unsafe backtracking patterns rejected).' },
          file_pattern: { type: 'string', description: 'Optional filename glob (e.g. "*.cs") or path substring filter.' },
          context_lines: { type: 'number', description: 'Optional surrounding context lines (integer 0–5, default 0).' },
          files_only: { type: 'boolean', description: 'Return only matching file paths and match counts.' },
          max_matches_per_file: { type: 'number', description: 'Optional max matches shown per file (integer 1–200; defaults to 20 when searching a directory).' },
          offset: { type: 'number', description: 'Optional number of matching files to skip for pagination (integer >= 0, default 0).' }
        },
        required: ['query']
      },
      run: async ({ query, path: p, case_insensitive, regex, file_pattern, context_lines, files_only, max_matches_per_file, offset }) => {
        if (typeof query !== 'string' || !query.length) throw new Error('query must be a non-empty string');
        if (context_lines !== undefined && (!Number.isInteger(context_lines) || context_lines < 0 || context_lines > 5)) {
          throw new Error('context_lines must be an integer between 0 and 5');
        }
        if (max_matches_per_file !== undefined && (!Number.isInteger(max_matches_per_file) || max_matches_per_file < 1 || max_matches_per_file > 200)) {
          throw new Error('max_matches_per_file must be an integer between 1 and 200');
        }
        if (offset !== undefined && (!Number.isInteger(offset) || offset < 0)) {
          throw new Error('offset must be a non-negative integer');
        }
        let searchRe = null;
        if (regex) {
          if (query.length > 200) throw new Error('Regex query too long (limit 200 chars)');
          // Guard against catastrophic backtracking (nested quantifiers / overlapping alternations under quantifiers)
          if (/\((?:[^()\\]|\\.)*[*+?]\s*\)[*+{]|\((?:[^()\\]|\\.)*\|(?:[^()\\]|\\.)*\)[*+{]/.test(query)) {
            throw new Error('Unsafe regex pattern rejected (nested quantifiers can cause catastrophic backtracking)');
          }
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
        const protectSecrets = isProtectSecrets();
        const MAX_MATCHES = 200;
        const MAX_SEARCH_OUTPUT_CHARS = 25000;
        const effPerFileCap = max_matches_per_file !== undefined ? max_matches_per_file : (isDir ? 20 : MAX_MATCHES);
        const effOffset = offset !== undefined ? offset : 0;
        if (isDir) {
          const fastResult = await tryFastSearchAsync({
            projectRoot: getProjectRoot(),
            targetAbs: base,
            targetRel: pathGuard.relOf(base),
            query,
            case_insensitive: !!case_insensitive,
            regex: !!regex,
            ctx,
            files_only: !!files_only,
            filePattern: file_pattern ? String(file_pattern) : '',
            fileRe,
            fileNeedle,
            searchRe,
            needle,
            protectSecrets,
            maxMatches: MAX_MATCHES,
            maxMatchesPerFile: effPerFileCap,
            offset: effOffset,
            maxOutputChars: MAX_SEARCH_OUTPUT_CHARS
          });
          if (fastResult) return fastResult;
        }
        const { files, truncated } = isDir ? await walkFiles(base) : { files: [base], truncated: false };
        const matchedEntries = [];
        let skippedSecrets = 0;
        const SEARCH_DEADLINE_MS = Date.now() + 10000;
        let timedOut = false;
        for (const f of files) {
          if (Date.now() > SEARCH_DEADLINE_MS) { timedOut = true; break; }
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
          for (let i = 0; i < lines.length; i++) {
            if (searchRe && lines[i].length > 10000) continue;
            const lineHit = searchRe
              ? searchRe.test(lines[i])
              : (case_insensitive ? lines[i].toLowerCase().includes(needle) : lines[i].includes(needle));
            if (lineHit) matchedIdx.push(i);
          }
          if (!matchedIdx.length) continue;
          matchedEntries.push({ rel, lines, matchedIdx });
        }

        const totalMatchingFiles = matchedEntries.length;
        const blocks = [];
        let totalChars = 0;
        let matchCount = 0;
        let charCapped = false;
        let displayedFiles = 0;
        const sep = files_only ? '\n' : '\n\n';
        const buildNote = (isCharCapped, dispFiles) => {
          const starved = Math.max(0, totalMatchingFiles - effOffset - dispFiles);
          const notes = [];
          if (effOffset > 0) notes.push(`skipped first ${effOffset} matching file(s) via offset`);
          if (matchCount >= MAX_MATCHES) notes.push(`results capped at ${MAX_MATCHES} matches`);
          if (isCharCapped) notes.push(`output capped at ${MAX_SEARCH_OUTPUT_CHARS.toLocaleString('en-US')} chars — pass path, file_pattern, or files_only:true to narrow`);
          if (starved > 0) notes.push(`${starved} more matching file${starved === 1 ? '' : 's'} omitted — pass offset=${effOffset + dispFiles} to continue`);
          if (skippedSecrets > 0) notes.push(`skipped ${skippedSecrets} protected secret file${skippedSecrets === 1 ? '' : 's'}`);
          if (truncated) notes.push(`scan reached ${MAX_WALK_FILES}-file / depth-${MAX_WALK_DEPTH} limit; results may be incomplete`);
          if (timedOut) notes.push('search timed out; results may be incomplete');
          return notes.length ? `\n\n[note: ${notes.join('; ')}]` : '';
        };
        const reservedNoteLen = buildNote(true, 0).length;
        const bodyBudget = Math.max(0, MAX_SEARCH_OUTPUT_CHARS - reservedNoteLen);
        for (let idx = effOffset; idx < matchedEntries.length; idx++) {
          if (matchCount >= MAX_MATCHES || charCapped) break;
          const { rel, lines, matchedIdx } = matchedEntries[idx];
          const remainingMatches = MAX_MATCHES - matchCount;
          const fileCap = Math.min(effPerFileCap, remainingMatches);
          const takeMatches = Math.min(matchedIdx.length, fileCap);
          const perFileTruncated = matchedIdx.length > takeMatches && takeMatches === effPerFileCap && effPerFileCap < remainingMatches;
          const shownIdx = matchedIdx.slice(0, takeMatches);
          if (files_only) {
            const shownCnt = perFileTruncated ? matchedIdx.length : takeMatches;
            const entry = `${rel} (${shownCnt} match${shownCnt === 1 ? '' : 'es'})`;
            const addLen = (blocks.length ? 1 : 0) + entry.length;
            if (totalChars + addLen > bodyBudget) {
              if (blocks.length === 0 && bodyBudget > 0) {
                blocks.push(safePrefix(entry, bodyBudget));
                totalChars = blocks[0].length;
                matchCount += takeMatches;
                displayedFiles++;
              }
              charCapped = true;
              break;
            }
            matchCount += takeMatches;
            blocks.push(entry);
            totalChars += addLen;
            displayedFiles++;
            continue;
          }
          const fileLinesOut = [`=== ${rel} ===`];
          if (ctx === 0) {
            for (const i of shownIdx) {
              fileLinesOut.push(`${i + 1}: ${lines[i].trim().slice(0, 200)}`);
            }
          } else {
            const matchSet = new Set(shownIdx);
            const ranges = [];
            for (const i of shownIdx) {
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
                const sepChar = matchSet.has(i) ? ':' : '-';
                fileLinesOut.push(`${i + 1}${sepChar} ${lines[i].trimEnd().slice(0, 200)}`);
              }
            }
          }
          if (perFileTruncated) {
            const extra = matchedIdx.length - takeMatches;
            fileLinesOut.push(`  ... (+${extra} more match${extra === 1 ? '' : 'es'} in ${rel}; narrow path or increase max_matches_per_file)`);
          }
          const block = fileLinesOut.join('\n');
          const addLen = (blocks.length ? 2 : 0) + block.length;
          if (totalChars + addLen > bodyBudget) {
            if (blocks.length === 0 && bodyBudget > 0) {
              const fitted = [];
              let fitLen = 0;
              for (const l of fileLinesOut) {
                const lAdd = (fitted.length ? 1 : 0) + l.length;
                if (fitLen + lAdd > bodyBudget) {
                  if (fitted.length === 0) fitted.push(safePrefix(l, bodyBudget));
                  break;
                }
                fitted.push(l);
                fitLen += lAdd;
              }
              const trimmedBlock = fitted.join('\n');
              if (trimmedBlock) {
                blocks.push(trimmedBlock);
                totalChars = trimmedBlock.length;
                matchCount += takeMatches;
                displayedFiles++;
              }
            }
            charCapped = true;
            break;
          }
          matchCount += takeMatches;
          blocks.push(block);
          totalChars += addLen;
          displayedFiles++;
        }
        const note = buildNote(charCapped, displayedFiles);
        const emptyMsg = effOffset > 0 && totalMatchingFiles > 0
          ? `No matches at offset ${effOffset} (${totalMatchingFiles} matching file${totalMatchingFiles === 1 ? '' : 's'} total).`
          : 'No matches.';
        const bodyText = blocks.length ? blocks.join(sep) : emptyMsg;
        const finalText = (bodyText.length + note.length > MAX_SEARCH_OUTPUT_CHARS)
          ? safePrefix(bodyText, Math.max(0, MAX_SEARCH_OUTPUT_CHARS - note.length)) + note
          : bodyText + note;
        return {
          text: finalText,
          meta: { query, path: pathGuard.relOf(base), matchCount, totalMatchingFiles, offset: effOffset, filesOnly: !!files_only, backend: 'js' }
        };
      }
    },
    {
      name: 'get_file_info',
      category: 'File Read',
      description: 'Get size, type and timestamps for a file or folder.',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', minLength: 1, description: 'Relative path to the file or directory.' } },
        required: ['path']
      },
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
      description: 'Delete a single file in the project folder (reversible via Undo). Fails if the path is a folder or does not exist.',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', minLength: 1, description: 'Relative path to the file to delete.' } },
        required: ['path']
      },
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
      description: 'Move or rename a file or folder in the project folder (from -> to). Missing parent folders of the destination are created.',
      inputSchema: {
        type: 'object',
        properties: {
          from: { type: 'string', minLength: 1, description: 'Relative source path of the file or directory to move.' },
          to: { type: 'string', minLength: 1, description: 'Relative destination path (missing parent folders are created).' }
        },
        required: ['from', 'to']
      },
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
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', minLength: 1, description: 'Relative directory path to create (cannot be ".").' } },
        required: ['path']
      },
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
      inputSchema: {
        type: 'object',
        properties: {
          pattern: { type: 'string', minLength: 1, description: 'Filename glob (e.g. "*.test.js") or case-insensitive path substring.' },
          path: { type: 'string', description: 'Optional relative subdirectory to search within (defaults to ".").' },
          limit: { type: 'number', description: 'Optional max results to return (integer 1–500, default 200).' }
        },
        required: ['pattern']
      },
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
      description: 'Run a shell command in the project folder (pass shell: "powershell" on Windows for pipes/regexes/quoting). Mandatory auto-detach: commands running past detach_after_ms (default 10s, max 25s, cannot be disabled) detach to background_job — poll background_job(action: "status", id) instead of re-running. For dev servers/watchers, call background_job(action: "start") directly. Identical duplicate calls coalesce automatically (pass force: true to bypass).',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', minLength: 1, description: 'Shell command string to execute in the project root.' },
          timeout_ms: { type: 'number', description: 'Optional hard timeout in milliseconds (1–600000, default 120000).' },
          detach_after_ms: { type: 'number', minimum: 100, maximum: 25000, description: 'Milliseconds before auto-detaching a slow command to background_job (100–25000, default 10000; cannot be disabled).' },
          shell: { type: 'string', enum: ['auto', 'powershell', 'cmd', 'sh', 'bash'], description: 'Optional shell override ("auto", "powershell", "cmd", "sh", "bash"). Use "powershell" on Windows for quoted regexes/pipes.' },
          max_output_chars: { type: 'number', description: 'Optional max output chars before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        },
        required: ['command']
      },
      shell: true,
      run: async ({ command, timeout_ms, detach_after_ms, shell, max_output_chars, force }, ctx) => {
        if (!String(command).trim()) throw new Error('command must be a non-empty string');
        if (timeout_ms !== undefined && (!Number.isFinite(timeout_ms) || timeout_ms < 1 || timeout_ms > 600000)) {
          throw new Error('timeout_ms must be a number between 1 and 600000');
        }
        if (detach_after_ms !== undefined && (!Number.isFinite(detach_after_ms) || detach_after_ms < MIN_DETACH_AFTER_MS || detach_after_ms > MAX_DETACH_AFTER_MS)) {
          throw new Error(`detach_after_ms must be a number between ${MIN_DETACH_AFTER_MS} and ${MAX_DETACH_AFTER_MS} (cannot be disabled)`);
        }
        if (max_output_chars !== undefined && (!Number.isInteger(max_output_chars) || max_output_chars < 2000 || max_output_chars > 60000)) {
          throw new Error('max_output_chars must be an integer between 2000 and 60000');
        }
        const effTimeout = timeout_ms !== undefined ? timeout_ms : 120000;
        const effDetach = clampDetachAfterMs(detach_after_ms);
        const effMaxOut = max_output_chars !== undefined ? max_output_chars : 20000;
        const r = await runCommand(command, effTimeout, effDetach, timeout_ms !== undefined, {
          signal: ctx?.signal || null,
          shell: shell || 'auto',
          appendLiveOutput: ctx?.appendLiveOutput || null,
          onDetachedJob: ctx?.onDetachedJob || null,
          force: !!force
        });
        const warnPrefix = r.overlapWarning ? `${r.overlapWarning}\n\n` : '';
        if (r.coalesced && r.running) {
          const prefix = r.jobId
            ? `[Coalesced: exact same command is already running as ${r.jobId} (pid ${r.pid}, started ${formatDurationMs(r.elapsedMs)} ago). Poll background_job(action: "status", id: "${r.jobId}") instead of re-running, or pass force: true.]\n\nPartial output so far:\n`
            : `[Coalesced: exact same command is already running (pid ${r.pid ?? 'unknown'}, started ${formatDurationMs(r.elapsedMs)} ago). Wait for it to finish or inspect background_job(action: "list"), or pass force: true.]\n\nPartial output so far:\n`;
          const text = formatWrappedCommandOutput(prefix, r.output, effMaxOut, '(no output yet)', redactSecrets);
          return { text, meta: { command, coalesced: true, detached: true, jobId: r.jobId, pid: r.pid, shell: shell || 'auto' } };
        }
        if (r.coalesced && r.cached) {
          const prefix = `[Deduplicated: exact same command finished ${r.ageMs}ms ago; pass force: true to re-run.]\nExit code: ${r.exitCode}\n\n`;
          const text = formatWrappedCommandOutput(prefix, r.output, effMaxOut, '(no output)', redactSecrets);
          return {
            text,
            meta: { command, coalesced: true, cached: true, exitCode: r.exitCode, shell: shell || 'auto' },
            isError: r.exitCode !== 0,
            error: r.exitCode !== 0 ? text : ''
          };
        }
        if (r.detached) {
          const prefix = `${warnPrefix}Command is still running after ${effDetach} ms — detached to background job ${r.jobId} (pid ${r.pid}).\nUse background_job(action: "status", id: "${r.jobId}") to check progress or action: "stop" to terminate it.\n\nPartial output so far:\n`;
          const text = formatWrappedCommandOutput(prefix, r.output, effMaxOut, '(no output yet)', redactSecrets);
          return {
            text,
            meta: { command, detached: true, jobId: r.jobId, pid: r.pid, shell: shell || 'auto' }
          };
        }
        const text = formatWrappedCommandOutput(`${warnPrefix}Exit code: ${r.exitCode}\n\n`, r.output, effMaxOut, '(no output)', redactSecrets);
        return {
          text,
          meta: { command, exitCode: r.exitCode, shell: shell || 'auto' },
          isError: r.exitCode !== 0,
          error: r.exitCode !== 0 ? text : ''
        };
      }
    },
    {
      name: 'background_job',
      category: 'Shell',
      description: 'Manage long-running or auto-detached background jobs. Use action: "start" directly for dev servers/watchers; use action: "status" (with id) to poll detached commands instead of re-running them; use action: "stop" (with id) to terminate; use action: "list" to inspect active/recent jobs.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'status', 'stop', 'list'], description: 'Operation to perform: start, status, stop, or list.' },
          command: { type: 'string', minLength: 1, description: 'Shell command to launch (required when action="start").' },
          id: { type: 'string', minLength: 1, description: 'Job identifier such as "job#1" (required when action="status" or "stop").' },
          shell: { type: 'string', enum: ['auto', 'powershell', 'cmd', 'sh', 'bash'], description: 'Optional shell override when action="start".' },
          active_only: { type: 'boolean', description: 'When action="list", return only currently running jobs.' },
          force: { type: 'boolean', description: 'When action="start", bypass duplicate-command coalescing and force a fresh run.' }
        },
        required: ['action']
      },
      run: async ({ action, command, id, shell, active_only, force }) => {
        if (action === 'start') {
          if (typeof command !== 'string' || !command.trim()) throw new Error('command must be a non-empty string for action="start"');
          const job = await startJob(command, shell || 'auto', { force: !!force });
          if (job.coalesced) {
            const msg = job.id
              ? `[Coalesced: exact same command is already running as ${job.id} (pid ${job.pid}, started ${formatDurationMs(job.elapsedMs)} ago). Use background_job(action: "status", id: "${job.id}") to inspect it, or pass force: true.]`
              : `[Coalesced: exact same command is already running (pid ${job.pid ?? 'unknown'}, started ${formatDurationMs(job.elapsedMs)} ago). Wait for it to finish or inspect background_job(action: "list"), or pass force: true.]`;
            return {
              text: redactSecrets(msg),
              meta: { action: 'start', coalesced: true, id: job.id, pid: job.pid, command, shell: shell || 'auto' }
            };
          }
          const warnPrefix = job.overlapWarning ? `${job.overlapWarning}\n\n` : '';
          return { text: redactSecrets(`${warnPrefix}Started ${job.id} (pid ${job.pid}): ${command}`), meta: { action: 'start', id: job.id, pid: job.pid, command, shell: shell || 'auto' } };
        }
        if (action === 'status') {
          if (typeof id !== 'string' || !id.trim()) throw new Error('id must be a non-empty string for action="status"');
          const job = jobs.get(id);
          if (!job) throw new Error(`Unknown job: ${id}`);
          const cleanLog = redactSecrets(stripAnsi(job.log)).slice(-6000);
          const finLine = job.finishedAt ? `\nFinished: ${job.finishedAt}` : '';
          return {
            text: redactSecrets(`${job.id}: ${job.status}${job.exitCode !== null ? ` (exit ${job.exitCode})` : ''}\nCommand: ${job.command}\nStarted: ${job.startedAt}${finLine}\n\n${cleanLog || '(no output yet)'}`),
            meta: { action: 'status', id: job.id, status: job.status, exitCode: job.exitCode, startedAt: job.startedAt, finishedAt: job.finishedAt ?? null }
          };
        }
        if (action === 'stop') {
          if (typeof id !== 'string' || !id.trim()) throw new Error('id must be a non-empty string for action="stop"');
          const job = jobs.get(id);
          if (!job) throw new Error(`Unknown job: ${id}`);
          job.status = 'stopped';
          if (!job.finishedAt) job.finishedAt = new Date().toISOString();
          killJob(job);
          pruneFinishedJobs();
          return { text: `Stopped ${id}`, meta: { action: 'stop', id } };
        }
        if (action === 'list') {
          const allJobs = [...jobs.values()];
          const filtered = active_only ? allJobs.filter(j => j.status === 'running') : allJobs;
          const nowMs = Date.now();
          const lines = filtered.map(j => {
            const startMs = Date.parse(j.startedAt) || nowMs;
            const endMs = j.finishedAt ? (Date.parse(j.finishedAt) || nowMs) : nowMs;
            const dur = formatDurationMs(endMs - startMs);
            const parts = [j.status];
            if (j.exitCode !== null && j.exitCode !== undefined) parts.push(`exit ${j.exitCode}`);
            if (j.status === 'running' && j.pid) parts.push(`pid ${j.pid}`);
            if (j.startedAt) parts.push(`started ${j.startedAt}`);
            parts.push(j.status === 'running' ? `elapsed ${dur}` : `duration ${dur}`);
            return `${j.id} [${parts.join(', ')}] — ${redactSecrets(j.command)}`;
          });
          return {
            text: lines.length ? lines.join('\n') : 'No jobs.',
            meta: { action: 'list', count: filtered.length, totalCount: allJobs.length, activeOnly: !!active_only }
          };
        }
        throw new Error(`Invalid action: ${action}`);
      }
    },
    {
      name: 'git',
      category: 'Git',
      description: 'Run read-only git inspection in the project folder or a nested submodule (via repo_path). action: "status", "diff" (optional path, staged, stat_only; capped at 25 KB), "log" (optional limit 1-100, path), "show" (optional ref, patch; capped at 25 KB), or "branches".',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'diff', 'log', 'show', 'branches'], description: 'Git subcommand: status, diff, log, show, or branches.' },
          repo_path: { type: 'string', description: 'Optional relative path to a git submodule or nested repository inside the project folder (defaults to project root).' },
          path: { type: 'string', description: 'Optional relative file or folder path filter (for diff and log; relative to repo_path when repo_path is set).' },
          staged: { type: 'boolean', description: 'Show staged (--cached) changes (for action="diff").' },
          stat_only: { type: 'boolean', description: 'Show compact --stat summary instead of full patch (for action="diff").' },
          limit: { type: 'number', description: 'Number of commits to return, 1–100, default 20 (for action="log").' },
          ref: { type: 'string', description: 'Commit hash, branch, tag, or rev spec; defaults to HEAD (for action="show").' },
          patch: { type: 'boolean', description: 'Include full commit patch in addition to diffstat (for action="show").' }
        },
        required: ['action']
      },
      run: async ({ action, repo_path, path: p, staged, stat_only, limit, ref, patch }) => {
        let repoAbs = getProjectRoot();
        let repoRel = '.';
        if (repo_path !== undefined && String(repo_path).trim()) {
          repoAbs = pathGuard.resolveInProject(repo_path);
          let st;
          try {
            st = await fs.promises.stat(repoAbs);
          } catch (err) {
            throw wrapFsErr(err, repo_path);
          }
          if (!st.isDirectory()) throw new Error(`repo_path is not a directory: ${repo_path}`);
          repoRel = pathGuard.relOf(repoAbs);
        }
        const repoCanon = pathGuard.realpathOrAncestor(repoAbs);
        const resolveRepoFilterPath = (rawP) => {
          if (String(rawP).includes('\0')) throw new Error('Invalid path');
          const cand = path.isAbsolute(String(rawP))
            ? pathGuard.resolveInProject(rawP)
            : pathGuard.resolveInProject(path.join(repoAbs, String(rawP)));
          const relRepo = path.relative(repoCanon, cand).split(path.sep).join('/');
          if (relRepo === '..' || relRepo.startsWith('../') || path.isAbsolute(relRepo) || relRepo.startsWith(':')) {
            throw new Error(`Path escapes repository "${repoRel}": ${rawP}`);
          }
          return { abs: cand, relRepo: (relRepo === '' || relRepo === '.') ? '.' : relRepo, relProj: pathGuard.relOf(cand) };
        };

        if (action === 'status') {
          const res = await runGit(['status', '--short', '--branch'], 30000, repoAbs);
          if (res.exitCode !== 0) throw new Error(res.output || 'git status failed');
          return { text: res.output || '(clean)', meta: { action: 'status', repoPath: repoRel } };
        }
        if (action === 'branches') {
          const res = await runGit(['branch', '-a', '--no-color'], 30000, repoAbs);
          if (res.exitCode !== 0) throw new Error(res.output || 'git branch failed');
          return { text: res.output || '(no branches)', meta: { action: 'branches', repoPath: repoRel } };
        }
        if (action === 'diff') {
          const resolvedP = p ? resolveRepoFilterPath(p) : null;
          const rel = resolvedP ? resolvedP.relRepo : '';
          if (resolvedP) {
            pathGuard.assertNotSensitive(resolvedP.abs);
            if (isProtectSecrets() && (isSensitiveRelPath(resolvedP.relRepo) || isSensitiveRelPath(resolvedP.relProj))) {
              throw new Error(`Access to sensitive file "${resolvedP.relProj}" is blocked by Secret Guard. Ask the user to disable "Protect Secrets" in the Easy MCP dashboard if needed.`);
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
            const scanRes = await runGit(scanArgs, 30000, repoAbs);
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

          const diffRes = await runGit(gargs, 30000, repoAbs);
          if (diffRes.exitCode !== 0) throw new Error(diffRes.output || 'git diff failed');
          let out = diffRes.output;
          if (isProtectSecrets()) {
            out = redactSensitiveDiffOutput(out, sensitivePaths);
          }
          if (!out) out = '(no diff)';
          const secretNote = sensitivePaths.length > 0
            ? `\n\n[note: omitted ${sensitivePaths.length} protected secret file(s)]`
            : '';
          const truncNote = '\n\n[output truncated at 25,000 chars — pass path or stat_only:true to narrow down]';
          if (out.length + secretNote.length > 25000) {
            out = safePrefix(out, Math.max(0, 25000 - secretNote.length - truncNote.length)) + secretNote + truncNote;
          } else {
            out = out + secretNote;
          }
          return {
            text: out,
            meta: { action: 'diff', repoPath: repoRel, path: rel || '', staged: !!staged, stat_only: !!stat_only }
          };
        }
        if (action === 'log') {
          if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
            throw new Error('limit must be an integer between 1 and 100');
          }
          const n = limit !== undefined ? limit : 20;
          const gargs = ['log', '--oneline', '--decorate', '-n', String(n)];
          const resolvedP = p ? resolveRepoFilterPath(p) : null;
          const rel = resolvedP ? resolvedP.relRepo : '';
          if (rel) gargs.push('--', rel);
          const logRes = await runGit(gargs, 30000, repoAbs);
          if (logRes.exitCode !== 0) throw new Error(logRes.output || 'git log failed');
          return {
            text: logRes.output || '(no commits yet)',
            meta: { action: 'log', repoPath: repoRel, limit: n, path: rel || '' }
          };
        }
        if (action === 'show') {
          const rev = (ref === undefined ? 'HEAD' : String(ref)).trim();
          if (!rev || rev.startsWith('-') || rev.includes('\0') || /[\r\n]/.test(rev)) throw new Error('Invalid git ref');

          let sensitivePaths = [];
          if (isProtectSecrets()) {
            const { hasExplicitPath, rawPath } = extractRevPathSpec(rev);
            const typeRes = await runGit(['cat-file', '-t', rev], 30000, repoAbs);
            const objType = typeRes.exitCode === 0 ? typeRes.stdout.trim() : '';
            if (hasExplicitPath && objType !== 'commit' && objType !== 'tag') {
              const normPath = rawPath.replace(/^(\.\/|\/)+/, '');
              const projNorm = normPath ? pathGuard.relOf(path.resolve(repoAbs, normPath)) : '';
              if (normPath && (isSensitiveRelPath(normPath) || (projNorm && isSensitiveRelPath(projNorm)))) {
                throw new Error(`Access to sensitive file "${normPath}" is blocked by Secret Guard. Ask the user to disable "Protect Secrets" in the Easy MCP dashboard if needed.`);
              }
            }
            if ((objType === 'blob' || objType === 'tree') && !hasExplicitPath) {
              throw new Error(`Viewing raw git ${objType} object "${rev}" without a path is blocked by Secret Guard.`);
            }
            if (objType === 'tree') {
              const treeRes = await runGit(['ls-tree', '-r', '--name-only', '-z', rev], 30000, repoAbs);
              if (treeRes.exitCode === 0) {
                const entries = treeRes.stdout.split('\0').filter(Boolean);
                const basePrefix = hasExplicitPath ? rawPath.replace(/^(\.\/|\/)+/, '').replace(/\/+$/, '') : '';
                for (const entry of entries) {
                  const fullRel = basePrefix ? `${basePrefix}/${entry}` : entry;
                  const projRel = pathGuard.relOf(path.resolve(repoAbs, fullRel));
                  if (isSensitiveRelPath(fullRel) || isSensitiveRelPath(projRel)) {
                    throw new Error(`Viewing git tree "${rev}" containing protected secret file "${fullRel}" is blocked by Secret Guard.`);
                  }
                }
              }
            }
            // Always scan commits/tags regardless of hasExplicitPath (e.g. HEAD@{2026-01-01 00:00:00} or HEAD^{/fix:})
            if (!objType || objType === 'commit' || objType === 'tag') {
              const scanRes = await runGit(['show', '--format=', '--name-status', '-m', '-z', rev], 30000, repoAbs);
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
          const showRes = await runGit(gargs, 30000, repoAbs);
          if (showRes.exitCode !== 0) {
            throw new Error(showRes.output || `git show failed for ref "${rev}"`);
          }
          const commitMatches = showRes.stdout.match(/^commit [0-9a-f]{40,}/gm);
          const commitCount = (commitMatches && commitMatches.length) || 1;
          let out = showRes.output;
          if (isProtectSecrets()) {
            out = redactSensitiveDiffOutput(out, sensitivePaths);
          }
          if (!out) out = '(no output)';
          const secretNote = sensitivePaths.length > 0
            ? `\n\n[note: omitted ${sensitivePaths.length} protected secret file(s)]`
            : '';
          const truncNote = '\n\n[output truncated at 25,000 chars — pass patch:false to see diffstat only]';
          if (out.length + secretNote.length > 25000) {
            out = safePrefix(out, Math.max(0, 25000 - secretNote.length - truncNote.length)) + secretNote + truncNote;
          } else {
            out = out + secretNote;
          }
          return {
            text: out,
            meta: { action: 'show', repoPath: repoRel, ref: rev, patch: !!patch, commitCount }
          };
        }
        throw new Error(`Invalid action: ${action}`);
      }
    },
    {
      name: 'project_summary',
      category: 'File Read',
      description: 'Get a one-shot overview of the project: workspace path, file count, detected manifests/scripts, 2-level directory tree, common file types, and git status. Useful for orienting in a new project with a single call.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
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
          url: { type: 'string', minLength: 1, description: 'Public https:// URL to fetch (private/loopback hosts blocked).' },
          max_chars: { type: 'number', description: 'Optional max characters to return (integer 500–100000, default 25000).' },
          raw: { type: 'boolean', description: 'Return raw response body instead of stripping HTML boilerplate.' }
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
        const header = `URL: ${res.finalUrl} (HTTP ${res.statusCode}, ${res.contentType || 'unknown'}${isHtml && !raw ? ', extracted text' : ''})`;
        const totalChars = text.length;
        const bodyBudget = Math.max(0, cap - header.length - 2);
        let note = '';
        if (totalChars > bodyBudget) {
          note = `\n\n[output truncated at ${cap.toLocaleString('en-US')} of ${totalChars.toLocaleString('en-US')} chars — pass max_chars up to 100000${isHtml && !raw ? ' or raw:true' : ''} if needed]`;
          const avail = Math.max(0, bodyBudget - note.length);
          text = safePrefix(text, avail);
          if (header.length + 2 + text.length + note.length > cap) {
            note = safePrefix(note, Math.max(0, cap - header.length - 2 - text.length));
          }
        }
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
      description: 'Run a human-allowlisted preset command from ~/.easy-mcp/config.json (shell: false). Mandatory auto-detach: presets running past detach_after_ms (default 10s, max 25s) detach to background_job — poll background_job(action: "status", id) instead of re-running. Identical duplicate calls coalesce automatically (pass force: true to bypass).',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1, description: 'Name of the allowlisted preset to run.' },
          timeout_ms: { type: 'number', description: 'Optional hard timeout in milliseconds (1–600000, default 120000).' },
          detach_after_ms: { type: 'number', minimum: 100, maximum: 25000, description: 'Milliseconds before auto-detaching a slow preset to background_job (100–25000, default 10000; cannot be disabled).' },
          max_output_chars: { type: 'number', description: 'Optional max output chars before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        },
        required: ['name']
      },
      preset: true,
      run: async ({ name, timeout_ms, detach_after_ms, max_output_chars, force }, ctx) => {
        if (!String(name).trim()) throw new Error('name must be a non-empty string');
        if (timeout_ms !== undefined && (!Number.isFinite(timeout_ms) || timeout_ms < 1 || timeout_ms > 600000)) {
          throw new Error('timeout_ms must be a number between 1 and 600000');
        }
        if (detach_after_ms !== undefined && (!Number.isFinite(detach_after_ms) || detach_after_ms < MIN_DETACH_AFTER_MS || detach_after_ms > MAX_DETACH_AFTER_MS)) {
          throw new Error(`detach_after_ms must be a number between ${MIN_DETACH_AFTER_MS} and ${MAX_DETACH_AFTER_MS} (cannot be disabled)`);
        }
        if (max_output_chars !== undefined && (!Number.isInteger(max_output_chars) || max_output_chars < 2000 || max_output_chars > 60000)) {
          throw new Error('max_output_chars must be an integer between 2000 and 60000');
        }
        const effTimeout = timeout_ms !== undefined ? timeout_ms : 120000;
        const effDetach = clampDetachAfterMs(detach_after_ms);
        const effMaxOut = max_output_chars !== undefined ? max_output_chars : 20000;
        const r = await runPreset(String(name), effTimeout, effDetach, timeout_ms !== undefined, {
          signal: ctx?.signal || null,
          appendLiveOutput: ctx?.appendLiveOutput || null,
          onDetachedJob: ctx?.onDetachedJob || null,
          force: !!force
        });
        const warnPrefix = r.overlapWarning ? `${r.overlapWarning}\n\n` : '';
        if (r.coalesced && r.running) {
          const prefix = r.jobId
            ? `[Coalesced: preset "${name}" is already running as ${r.jobId} (pid ${r.pid}, started ${formatDurationMs(r.elapsedMs)} ago). Poll background_job(action: "status", id: "${r.jobId}") instead of re-running, or pass force: true.]\n\nPartial output so far:\n`
            : `[Coalesced: preset "${name}" is already running (pid ${r.pid ?? 'unknown'}, started ${formatDurationMs(r.elapsedMs)} ago). Wait for it to finish or inspect background_job(action: "list"), or pass force: true.]\n\nPartial output so far:\n`;
          const text = formatWrappedCommandOutput(prefix, r.output, effMaxOut, '(no output yet)', redactSecrets);
          return { text, meta: { name, coalesced: true, detached: true, jobId: r.jobId, pid: r.pid } };
        }
        if (r.coalesced && r.cached) {
          const prefix = `[Deduplicated: preset "${name}" finished ${r.ageMs}ms ago; pass force: true to re-run.]\nExit code: ${r.exitCode}\n\n`;
          const text = formatWrappedCommandOutput(prefix, r.output, effMaxOut, '(no output)', redactSecrets);
          return {
            text,
            meta: { name, coalesced: true, cached: true, exitCode: r.exitCode },
            isError: r.exitCode !== 0,
            error: r.exitCode !== 0 ? text : ''
          };
        }
        if (r.detached) {
          const prefix = `${warnPrefix}Preset "${name}" is still running after ${effDetach} ms — detached to background job ${r.jobId} (pid ${r.pid}).\nUse background_job(action: "status", id: "${r.jobId}") to check progress or action: "stop" to terminate it.\n\nPartial output so far:\n`;
          const text = formatWrappedCommandOutput(prefix, r.output, effMaxOut, '(no output yet)', redactSecrets);
          return {
            text,
            meta: { name, detached: true, jobId: r.jobId, pid: r.pid }
          };
        }
        const text = formatWrappedCommandOutput(`${warnPrefix}Exit code: ${r.exitCode}\n\n`, r.output, effMaxOut, '(no output)', redactSecrets);
        return {
          text,
          meta: { name, exitCode: r.exitCode },
          isError: r.exitCode !== 0,
          error: r.exitCode !== 0 ? text : ''
        };
      }
    },
    {
      name: 'set_project',
      category: 'File Write',
      description: 'Switch the project folder all tools operate on.',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', minLength: 1, description: 'Absolute or relative path to the new project folder.' } },
        required: ['path']
      },
      run: async ({ path: p }) => {
        if (!String(p).trim()) throw new Error('path must be a non-empty string');
        const nextRoot = await setProjectAsync(p);
        return { text: `Project folder: ${nextRoot}`, meta: { project: nextRoot } };
      }
    },
    {
      name: 'dotnet_build',
      category: 'C# / .NET',
      profileKinds: ['csharp'],
      profileExec: true,
      description: 'Build a .NET solution or C# project using dotnet build (shell: false, structured flags). Auto-detaches to background_job if the build exceeds detach_after_ms.',
      inputSchema: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Optional relative path to a .sln, .slnx, or .csproj inside the project folder (defaults to profile defaultTarget or project root).' },
          configuration: { type: 'string', enum: ['Debug', 'Release'], description: 'Build configuration: "Debug" or "Release" (defaults to profile defaultConfiguration).' },
          no_restore: { type: 'boolean', description: 'Skip implicit NuGet restore (--no-restore).' },
          verbosity: { type: 'string', enum: ['quiet', 'minimal', 'normal', 'detailed'], description: 'MSBuild verbosity level (default "minimal").' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          detach_after_ms: { type: 'number', minimum: 100, maximum: 25000, description: 'Milliseconds before auto-detaching a slow command to background_job (100–25000, default 10000; cannot be disabled).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      run: async ({ target, configuration, no_restore, verbosity, timeout_ms, detach_after_ms, max_output_chars, force }, ctx) => {
        const profile = resolveActiveProfile();
        const dotnetBin = await resolveDotnetBinary(profile);
        const relTarget = resolveDotnetTarget(target, profile);
        const cfg = configuration || profile?.csharpConfig?.defaultConfiguration || 'Debug';
        const verb = verbosity || 'minimal';
        const argv = buildDotnetArgv('build', { dotnetBin, relTarget, configuration: cfg, noRestore: !!no_restore, verbosity: verb });
        return runDotnetCommand(argv, {
          toolLabel: 'dotnet_build',
          dotnetBin,
          timeoutMs: timeout_ms,
          detachAfterMs: detach_after_ms,
          maxOutputChars: max_output_chars,
          force: !!force,
          metaExtra: { target: relTarget || '', configuration: cfg, noRestore: !!no_restore, verbosity: verb },
          ctx
        });
      }
    },
    {
      name: 'dotnet_test',
      category: 'C# / .NET',
      profileKinds: ['csharp'],
      profileExec: true,
      description: 'Run .NET unit tests using dotnet test with optional test filter and hang timeout (shell: false). Auto-detaches to background_job if execution exceeds detach_after_ms.',
      inputSchema: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Optional relative path to a .sln, .slnx, or .csproj inside the project folder (defaults to profile defaultTarget or project root).' },
          filter: { type: 'string', description: 'Optional dotnet test --filter expression (single-line, no NUL bytes).' },
          configuration: { type: 'string', enum: ['Debug', 'Release'], description: 'Build/test configuration: "Debug" or "Release" (defaults to profile defaultConfiguration).' },
          no_build: { type: 'boolean', description: 'Skip building before running tests (--no-build).' },
          verbosity: { type: 'string', enum: ['quiet', 'minimal', 'normal', 'detailed'], description: 'Test runner verbosity level (default "minimal").' },
          blame_hang_timeout: { type: 'string', description: 'Optional per-test hang timeout such as "30s", "5000ms", or "2m" (--blame-hang-timeout).' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          detach_after_ms: { type: 'number', minimum: 100, maximum: 25000, description: 'Milliseconds before auto-detaching a slow command to background_job (100–25000, default 10000; cannot be disabled).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      run: async ({ target, filter, configuration, no_build, verbosity, blame_hang_timeout, timeout_ms, detach_after_ms, max_output_chars, force }, ctx) => {
        const profile = resolveActiveProfile();
        const dotnetBin = await resolveDotnetBinary(profile);
        const relTarget = resolveDotnetTarget(target, profile);
        const cfg = configuration || profile?.csharpConfig?.defaultConfiguration || 'Debug';
        const verb = verbosity || 'minimal';
        if (filter !== undefined) {
          if (typeof filter !== 'string' || !filter.trim() || /[\r\n\0]/.test(filter)) {
            throw new Error('filter must be a single-line non-empty string without NUL bytes');
          }
        }
        if (blame_hang_timeout !== undefined) {
          if (typeof blame_hang_timeout !== 'string' || !/^\d+(ms|s|m)$/.test(blame_hang_timeout.trim())) {
            throw new Error('blame_hang_timeout must match /^\\d+(ms|s|m)$/ (e.g. "30s", "5000ms", "2m")');
          }
        }
        const argv = buildDotnetArgv('test', {
          dotnetBin,
          relTarget,
          configuration: cfg,
          verbosity: verb,
          noBuild: !!no_build,
          filter: filter ? filter.trim() : '',
          blameHangTimeout: blame_hang_timeout ? blame_hang_timeout.trim() : ''
        });
        return runDotnetCommand(argv, {
          toolLabel: 'dotnet_test',
          dotnetBin,
          timeoutMs: timeout_ms,
          detachAfterMs: detach_after_ms,
          maxOutputChars: max_output_chars,
          force: !!force,
          metaExtra: { target: relTarget || '', configuration: cfg, filter: filter ? filter.trim() : '', noBuild: !!no_build },
          ctx
        });
      }
    },
    {
      name: 'dotnet_format',
      category: 'C# / .NET',
      profileKinds: ['csharp'],
      profileExec: true,
      description: 'Format C# code or verify formatting compliance with dotnet format (shell: false).',
      inputSchema: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Optional relative path to a .sln, .slnx, or .csproj inside the project folder (defaults to profile defaultTarget or project root).' },
          verify_no_changes: { type: 'boolean', description: 'Check formatting without modifying files (--verify-no-changes).' },
          severity: { type: 'string', enum: ['info', 'warn', 'error'], description: 'Minimum diagnostic severity to fix or report ("info", "warn", or "error").' },
          include: {
            type: 'array',
            maxItems: 25,
            items: { type: 'string', minLength: 1 },
            description: 'Optional list of up to 25 relative file or directory paths to include (--include).'
          },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      run: async ({ target, verify_no_changes, severity, include, timeout_ms, max_output_chars, force }, ctx) => {
        const profile = resolveActiveProfile();
        const dotnetBin = await resolveDotnetBinary(profile);
        const forMutation = !verify_no_changes;
        const relTarget = resolveDotnetTarget(target, profile, { forMutation });
        const validatedIncludes = [];
        if (Array.isArray(include) && include.length) {
          for (const rawInc of include) {
            validatedIncludes.push(resolveDotnetPathArg(rawInc, 'include', { forMutation }));
          }
        }
        const argv = buildDotnetArgv('format', {
          dotnetBin,
          relTarget,
          verifyNoChanges: !!verify_no_changes,
          severity: severity || '',
          include: validatedIncludes
        });
        return runDotnetCommand(argv, {
          toolLabel: 'dotnet_format',
          dotnetBin,
          timeoutMs: timeout_ms,
          detachAfterMs: DEFAULT_DETACH_AFTER_MS,
          maxOutputChars: max_output_chars,
          force: !!force,
          metaExtra: { target: relTarget || '', verifyNoChanges: !!verify_no_changes, severity: severity || '', includeCount: validatedIncludes.length },
          ctx
        });
      }
    },
    {
      name: 'dotnet_project',
      category: 'C# / .NET',
      profileKinds: ['csharp'],
      profileExec: true,
      description: 'Inspect or maintain .NET projects: restore, clean, list_packages (with optional outdated), list_references, sln_list, or info.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['restore', 'clean', 'list_packages', 'list_references', 'sln_list', 'info'], description: 'Project action to run: restore, clean, list_packages, list_references, sln_list, or info.' },
          target: { type: 'string', description: 'Optional relative path to a .sln, .slnx, or .csproj inside the project folder (ignored for action="info").' },
          outdated: { type: 'boolean', description: 'Show outdated NuGet packages (valid only for action="list_packages").' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        },
        required: ['action']
      },
      run: async ({ action, target, outdated, timeout_ms, max_output_chars, force }, ctx) => {
        if (outdated && action !== 'list_packages') {
          throw new Error('outdated is only supported when action="list_packages"');
        }
        const profile = resolveActiveProfile();
        const dotnetBin = await resolveDotnetBinary(profile);
        const relTarget = action === 'info' ? null : resolveDotnetTarget(target, profile);
        const argv = buildDotnetArgv('project', {
          dotnetBin,
          action,
          relTarget,
          outdated: !!outdated
        });
        return runDotnetCommand(argv, {
          toolLabel: `dotnet_project:${action}`,
          dotnetBin,
          timeoutMs: timeout_ms,
          detachAfterMs: DEFAULT_DETACH_AFTER_MS,
          maxOutputChars: max_output_chars,
          force: !!force,
          metaExtra: { action, target: relTarget || '', outdated: !!outdated },
          ctx
        });
      }
    },
    {
      name: 'cargo_check',
      category: 'Rust / Cargo',
      profileKinds: ['rust'],
      profileExec: true,
      description: 'Type-check a Rust crate or workspace using cargo check (shell: false, structured flags). Auto-detaches to background_job if it exceeds detach_after_ms.',
      inputSchema: {
        type: 'object',
        properties: {
          manifest_path: { type: 'string', description: 'Optional relative path to Cargo.toml inside the project folder (defaults to profile defaultManifestPath or workspace root).' },
          package: { type: 'string', description: 'Optional workspace package name (-p <package>).' },
          release: { type: 'boolean', description: 'Check in release profile (--release; defaults to profile defaultRelease).' },
          all_targets: { type: 'boolean', description: 'Check all targets including tests, benches, and examples (--all-targets; defaults to profile allTargets).' },
          features: { type: 'array', maxItems: 25, items: { type: 'string', minLength: 1 }, description: 'Optional list of Cargo features to activate (--features).' },
          no_default_features: { type: 'boolean', description: 'Disable default Cargo features (--no-default-features).' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          detach_after_ms: { type: 'number', minimum: 100, maximum: 25000, description: 'Milliseconds before auto-detaching a slow command to background_job (100–25000, default 10000; cannot be disabled).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      run: async ({ manifest_path, package: pkg, release, all_targets, features, no_default_features, timeout_ms, detach_after_ms, max_output_chars, force }, ctx) => {
        const profile = resolveActiveProfile();
        const cargoBin = await resolveProfileBinary(profile?.rustConfig?.cargoPath, 'cargo', 'Rust / Cargo');
        const relManifest = resolveCargoManifest(manifest_path, profile);
        const effRelease = release !== undefined ? !!release : !!profile?.rustConfig?.defaultRelease;
        const effAllTargets = all_targets !== undefined ? !!all_targets : !!profile?.rustConfig?.allTargets;
        const cleanPkg = validateCargoIdent(pkg, 'package');
        const cleanFeats = validateCargoFeatures(features);
        const argv = buildCargoArgv('check', {
          cargoBin, relManifest, package: cleanPkg, release: effRelease, allTargets: effAllTargets, features: cleanFeats, noDefaultFeatures: !!no_default_features
        });
        return runStructuredCommand(argv, {
          toolLabel: 'cargo_check', binName: cargoBin, profileLabel: 'Rust / Cargo', settingKey: 'cargoPath',
          timeoutMs: timeout_ms, detachAfterMs: detach_after_ms, maxOutputChars: max_output_chars, force: !!force,
          metaExtra: { manifestPath: relManifest || '', package: cleanPkg, release: effRelease, allTargets: effAllTargets },
          ctx
        });
      }
    },
    {
      name: 'cargo_build',
      category: 'Rust / Cargo',
      profileKinds: ['rust'],
      profileExec: true,
      description: 'Compile a Rust crate, workspace package, or binary target using cargo build (shell: false, structured flags). Auto-detaches to background_job if it exceeds detach_after_ms.',
      inputSchema: {
        type: 'object',
        properties: {
          manifest_path: { type: 'string', description: 'Optional relative path to Cargo.toml inside the project folder.' },
          package: { type: 'string', description: 'Optional workspace package name (-p <package>).' },
          bin: { type: 'string', description: 'Optional binary target name (--bin <name>).' },
          release: { type: 'boolean', description: 'Build optimized release artifacts (--release; defaults to profile defaultRelease).' },
          features: { type: 'array', maxItems: 25, items: { type: 'string', minLength: 1 }, description: 'Optional list of Cargo features to activate (--features).' },
          no_default_features: { type: 'boolean', description: 'Disable default Cargo features (--no-default-features).' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          detach_after_ms: { type: 'number', minimum: 100, maximum: 25000, description: 'Milliseconds before auto-detaching a slow command to background_job (100–25000, default 10000; cannot be disabled).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      run: async ({ manifest_path, package: pkg, bin, release, features, no_default_features, timeout_ms, detach_after_ms, max_output_chars, force }, ctx) => {
        const profile = resolveActiveProfile();
        const cargoBin = await resolveProfileBinary(profile?.rustConfig?.cargoPath, 'cargo', 'Rust / Cargo');
        const relManifest = resolveCargoManifest(manifest_path, profile);
        const effRelease = release !== undefined ? !!release : !!profile?.rustConfig?.defaultRelease;
        const cleanPkg = validateCargoIdent(pkg, 'package');
        const cleanBin = validateCargoIdent(bin, 'bin');
        const cleanFeats = validateCargoFeatures(features);
        const argv = buildCargoArgv('build', {
          cargoBin, relManifest, package: cleanPkg, bin: cleanBin, release: effRelease, features: cleanFeats, noDefaultFeatures: !!no_default_features
        });
        return runStructuredCommand(argv, {
          toolLabel: 'cargo_build', binName: cargoBin, profileLabel: 'Rust / Cargo', settingKey: 'cargoPath',
          timeoutMs: timeout_ms, detachAfterMs: detach_after_ms, maxOutputChars: max_output_chars, force: !!force,
          metaExtra: { manifestPath: relManifest || '', package: cleanPkg, bin: cleanBin, release: effRelease },
          ctx
        });
      }
    },
    {
      name: 'cargo_test',
      category: 'Rust / Cargo',
      profileKinds: ['rust'],
      profileExec: true,
      description: 'Run Rust unit and integration tests using cargo test (shell: false). Auto-detaches to background_job if it exceeds detach_after_ms.',
      inputSchema: {
        type: 'object',
        properties: {
          manifest_path: { type: 'string', description: 'Optional relative path to Cargo.toml inside the project folder.' },
          package: { type: 'string', description: 'Optional workspace package name (-p <package>).' },
          filter: { type: 'string', description: 'Optional test name filter passed to cargo test (single-line, must not start with "-").' },
          release: { type: 'boolean', description: 'Run tests in release mode (--release; defaults to profile defaultRelease).' },
          nocapture: { type: 'boolean', description: 'Show test stdout/stderr directly (-- --nocapture).' },
          lib_only: { type: 'boolean', description: 'Run only library unit tests (--lib).' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          detach_after_ms: { type: 'number', minimum: 100, maximum: 25000, description: 'Milliseconds before auto-detaching a slow command to background_job (100–25000, default 10000; cannot be disabled).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      run: async ({ manifest_path, package: pkg, filter, release, nocapture, lib_only, timeout_ms, detach_after_ms, max_output_chars, force }, ctx) => {
        const profile = resolveActiveProfile();
        const cargoBin = await resolveProfileBinary(profile?.rustConfig?.cargoPath, 'cargo', 'Rust / Cargo');
        const relManifest = resolveCargoManifest(manifest_path, profile);
        const effRelease = release !== undefined ? !!release : !!profile?.rustConfig?.defaultRelease;
        const cleanPkg = validateCargoIdent(pkg, 'package');
        let cleanFilter = '';
        if (filter !== undefined) {
          if (typeof filter !== 'string' || !filter.trim() || /[\r\n\0]/.test(filter) || filter.trim().startsWith('-')) {
            throw new Error('filter must be a single-line non-empty string not starting with "-"');
          }
          cleanFilter = filter.trim();
        }
        const argv = buildCargoArgv('test', {
          cargoBin, relManifest, package: cleanPkg, filter: cleanFilter, release: effRelease, nocapture: !!nocapture, libOnly: !!lib_only
        });
        return runStructuredCommand(argv, {
          toolLabel: 'cargo_test', binName: cargoBin, profileLabel: 'Rust / Cargo', settingKey: 'cargoPath',
          timeoutMs: timeout_ms, detachAfterMs: detach_after_ms, maxOutputChars: max_output_chars, force: !!force,
          metaExtra: { manifestPath: relManifest || '', package: cleanPkg, filter: cleanFilter, release: effRelease, nocapture: !!nocapture },
          ctx
        });
      }
    },
    {
      name: 'cargo_lint',
      category: 'Rust / Cargo',
      profileKinds: ['rust'],
      profileExec: true,
      description: 'Run Rust linting or formatting via cargo clippy, cargo fmt --check, or cargo fmt (shell: false).',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['clippy', 'fmt_check', 'fmt'], description: 'Lint/format action: "clippy" (default), "fmt_check", or "fmt".' },
          manifest_path: { type: 'string', description: 'Optional relative path to Cargo.toml inside the project folder.' },
          package: { type: 'string', description: 'Optional workspace package name (-p <package>).' },
          all_targets: { type: 'boolean', description: 'For clippy: lint all targets (--all-targets; defaults to profile allTargets).' },
          deny_warnings: { type: 'boolean', description: 'For clippy: treat warnings as errors (-- -D warnings).' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      run: async ({ action = 'clippy', manifest_path, package: pkg, all_targets, deny_warnings, timeout_ms, max_output_chars, force }, ctx) => {
        const profile = resolveActiveProfile();
        const cargoBin = await resolveProfileBinary(profile?.rustConfig?.cargoPath, 'cargo', 'Rust / Cargo');
        const forMutation = action === 'fmt';
        const relManifest = resolveCargoManifest(manifest_path, profile, { forMutation });
        const cleanPkg = validateCargoIdent(pkg, 'package');
        const effAllTargets = all_targets !== undefined ? !!all_targets : !!profile?.rustConfig?.allTargets;
        const argv = buildCargoArgv('lint', {
          cargoBin, action, relManifest, package: cleanPkg, allTargets: effAllTargets, denyWarnings: !!deny_warnings
        });
        return runStructuredCommand(argv, {
          toolLabel: `cargo_lint:${action}`, binName: cargoBin, profileLabel: 'Rust / Cargo', settingKey: 'cargoPath',
          timeoutMs: timeout_ms, detachAfterMs: DEFAULT_DETACH_AFTER_MS, maxOutputChars: max_output_chars, force: !!force,
          metaExtra: { action, manifestPath: relManifest || '', package: cleanPkg, denyWarnings: !!deny_warnings },
          ctx
        });
      }
    },
    {
      name: 'node_script',
      category: 'Node.js / TS',
      profileKinds: ['node'],
      profileExec: true,
      description: 'Run an allowlisted script strictly defined in package.json (or list available scripts with list_only: true) using the configured package manager (npm/pnpm/yarn/bun, shell: false).',
      inputSchema: {
        type: 'object',
        properties: {
          script: { type: 'string', description: 'Exact script key from package.json "scripts" to run (required unless list_only is true).' },
          list_only: { type: 'boolean', description: 'Return the list of available package.json scripts without running anything.' },
          dir: { type: 'string', description: 'Optional relative workspace subdirectory containing package.json (defaults to profile defaultWorkspaceDir or project root).' },
          args: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1 }, description: 'Optional extra CLI arguments passed to the script (up to 20 single-line strings).' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          detach_after_ms: { type: 'number', minimum: 100, maximum: 25000, description: 'Milliseconds before auto-detaching a slow command to background_job (100–25000, default 10000; cannot be disabled).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      run: async ({ script, list_only, dir, args, timeout_ms, detach_after_ms, max_output_chars, force }, ctx) => {
        const profile = resolveActiveProfile();
        const { cwdAbs, relDir } = resolveNodeWorkspaceDir(dir, profile);
        const pkgPath = path.join(cwdAbs, 'package.json');
        let pkg;
        try {
          pkg = JSON.parse(await fs.promises.readFile(pkgPath, 'utf8'));
        } catch (err) {
          throw new Error(`Could not read package.json in "${relDir || '.'}": ${err.message}`);
        }
        const scriptsObj = (pkg && pkg.scripts && typeof pkg.scripts === 'object' && !Array.isArray(pkg.scripts)) ? pkg.scripts : {};
        const scriptNames = Object.keys(scriptsObj);
        const pm = profile?.nodeConfig?.packageManager || 'npm';
        if (list_only) {
          const lines = scriptNames.length
            ? scriptNames.map(k => `- ${k}: ${String(scriptsObj[k])}`).join('\n')
            : '(no scripts defined in package.json)';
          return {
            text: `package.json scripts (${relDir || '.'}, packageManager: ${pm}):\n${lines}`,
            meta: { listOnly: true, packageManager: pm, dir: relDir, count: scriptNames.length }
          };
        }
        const cleanScript = typeof script === 'string' ? script.trim() : '';
        if (!cleanScript || /[\r\n\0]/.test(cleanScript)) {
          throw new Error(`script is required (available: ${scriptNames.join(', ') || 'none'})`);
        }
        if (!Object.prototype.hasOwnProperty.call(scriptsObj, cleanScript)) {
          throw new Error(`Script "${cleanScript}" is not defined in package.json (available: ${scriptNames.join(', ') || 'none'})`);
        }
        const extraArgs = validateExtraCliArgs(args, 'args');
        const pmBin = await resolveProfileBinary(profile?.nodeConfig?.pmPath || pm, pm, 'Node.js / TS');
        const argv = buildNodeArgv('script', { pm, pmBin, script: cleanScript, extraArgs });
        return runStructuredCommand(argv, {
          toolLabel: `node_script:${cleanScript}`, binName: pmBin, profileLabel: 'Node.js / TS', settingKey: 'pmPath',
          cwd: cwdAbs, timeoutMs: timeout_ms, detachAfterMs: detach_after_ms, maxOutputChars: max_output_chars, force: !!force,
          metaExtra: { script: cleanScript, packageManager: pm, dir: relDir },
          ctx
        });
      }
    },
    {
      name: 'node_test',
      category: 'Node.js / TS',
      profileKinds: ['node'],
      profileExec: true,
      description: 'Run tests using Node\'s built-in test runner (node --test) or the configured package manager\'s test script (shell: false). Auto-detaches to background_job if it exceeds detach_after_ms.',
      inputSchema: {
        type: 'object',
        properties: {
          runner: { type: 'string', enum: ['node', 'pm'], description: 'Test runner: "node" for `node --test` (default) or "pm" for `<packageManager> test`.' },
          paths: { type: 'array', maxItems: 25, items: { type: 'string', minLength: 1 }, description: 'Optional relative test file or directory paths inside the workspace (for runner="node").' },
          test_name_pattern: { type: 'string', description: 'Optional regex passed to `--test-name-pattern` (for runner="node").' },
          dir: { type: 'string', description: 'Optional relative workspace subdirectory (defaults to profile defaultWorkspaceDir or project root).' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          detach_after_ms: { type: 'number', minimum: 100, maximum: 25000, description: 'Milliseconds before auto-detaching a slow command to background_job (100–25000, default 10000; cannot be disabled).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      run: async ({ runner = 'node', paths, test_name_pattern, dir, timeout_ms, detach_after_ms, max_output_chars, force }, ctx) => {
        const profile = resolveActiveProfile();
        const { cwdAbs, relDir } = resolveNodeWorkspaceDir(dir, profile);
        const pm = profile?.nodeConfig?.packageManager || 'npm';
        const validatedPaths = [];
        if (Array.isArray(paths) && paths.length) {
          for (const p of paths) validatedPaths.push(resolveDotnetPathArg(p, 'paths'));
        }
        let cleanPat = '';
        if (test_name_pattern !== undefined) {
          if (typeof test_name_pattern !== 'string' || !test_name_pattern.trim() || /[\r\n\0]/.test(test_name_pattern)) {
            throw new Error('test_name_pattern must be a single-line non-empty string');
          }
          cleanPat = test_name_pattern.trim();
        }
        const bin = runner === 'pm'
          ? await resolveProfileBinary(profile?.nodeConfig?.pmPath || pm, pm, 'Node.js / TS')
          : await resolveProfileBinary(profile?.nodeConfig?.nodePath, 'node', 'Node.js / TS');
        const argv = buildNodeArgv('test', {
          runner, nodeBin: bin, pmBin: bin, pm, paths: validatedPaths, testNamePattern: cleanPat
        });
        return runStructuredCommand(argv, {
          toolLabel: 'node_test', binName: bin, profileLabel: 'Node.js / TS', settingKey: runner === 'pm' ? 'pmPath' : 'nodePath',
          cwd: cwdAbs, timeoutMs: timeout_ms, detachAfterMs: detach_after_ms, maxOutputChars: max_output_chars, force: !!force,
          metaExtra: { runner, packageManager: pm, dir: relDir, testNamePattern: cleanPat, pathCount: validatedPaths.length },
          ctx
        });
      }
    },
    {
      name: 'node_typecheck',
      category: 'Node.js / TS',
      profileKinds: ['node'],
      profileExec: true,
      description: 'Run TypeScript type-checking via `tsc --noEmit` using the workspace local TypeScript binary or configured package manager (shell: false).',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Optional relative path to tsconfig.json inside the project folder (-p <tsconfig>).' },
          dir: { type: 'string', description: 'Optional relative workspace subdirectory (defaults to profile defaultWorkspaceDir or project root).' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      run: async ({ project, dir, timeout_ms, max_output_chars, force }, ctx) => {
        const profile = resolveActiveProfile();
        const { cwdAbs, relDir } = resolveNodeWorkspaceDir(dir, profile);
        const relProject = project ? resolveDotnetPathArg(project, 'project') : '';
        const pm = profile?.nodeConfig?.packageManager || 'npm';
        const localTsc = await resolveLocalNodeBin(cwdAbs, 'tsc');
        const pmBin = localTsc ? '' : await resolveProfileBinary(profile?.nodeConfig?.pmPath || pm, pm, 'Node.js / TS');
        const argv = buildNodeArgv('typecheck', { localTsc, pm, pmBin, relProject });
        return runStructuredCommand(argv, {
          toolLabel: 'node_typecheck', binName: localTsc || pmBin, profileLabel: 'Node.js / TS', settingKey: 'pmPath',
          cwd: cwdAbs, timeoutMs: timeout_ms, detachAfterMs: DEFAULT_DETACH_AFTER_MS, maxOutputChars: max_output_chars, force: !!force,
          metaExtra: { project: relProject, dir: relDir, packageManager: pm },
          ctx
        });
      }
    },
    {
      name: 'python_test',
      category: 'Python',
      profileKinds: ['python'],
      profileExec: true,
      description: 'Run Python tests via `<python> -m pytest` with optional paths, -k expression, marker, and maxfail (shell: false). Auto-detaches to background_job if it exceeds detach_after_ms.',
      inputSchema: {
        type: 'object',
        properties: {
          paths: { type: 'array', maxItems: 25, items: { type: 'string', minLength: 1 }, description: 'Optional relative test files or directories (defaults to profile defaultTestPath if set).' },
          k_expr: { type: 'string', description: 'Optional pytest -k substring/expression filter (single-line).' },
          marker: { type: 'string', description: 'Optional pytest -m marker expression (single-line).' },
          maxfail: { type: 'integer', minimum: 1, maximum: 1000, description: 'Stop after N failures (--maxfail=N).' },
          verbose: { type: 'boolean', description: 'Enable verbose pytest output (-v).' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          detach_after_ms: { type: 'number', minimum: 100, maximum: 25000, description: 'Milliseconds before auto-detaching a slow command to background_job (100–25000, default 10000; cannot be disabled).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      run: async ({ paths, k_expr, marker, maxfail, verbose, timeout_ms, detach_after_ms, max_output_chars, force }, ctx) => {
        const profile = resolveActiveProfile();
        const pythonBin = await resolveProfileBinary(profile?.pythonConfig?.pythonPath, 'python', 'Python');
        const validatedPaths = [];
        if (Array.isArray(paths) && paths.length) {
          for (const p of paths) validatedPaths.push(resolveDotnetPathArg(p, 'paths'));
        } else if (profile?.pythonConfig?.defaultTestPath) {
          validatedPaths.push(resolveDotnetPathArg(profile.pythonConfig.defaultTestPath, 'defaultTestPath'));
        }
        const cleanK = validateSingleLineOpt(k_expr, 'k_expr');
        const cleanM = validateSingleLineOpt(marker, 'marker');
        const argv = buildPythonArgv('test', {
          pythonBin, paths: validatedPaths, kExpr: cleanK, marker: cleanM, maxfail, verbose: !!verbose
        });
        return runStructuredCommand(argv, {
          toolLabel: 'python_test', binName: pythonBin, profileLabel: 'Python', settingKey: 'pythonPath',
          timeoutMs: timeout_ms, detachAfterMs: detach_after_ms, maxOutputChars: max_output_chars, force: !!force,
          metaExtra: { paths: validatedPaths, kExpr: cleanK, marker: cleanM, verbose: !!verbose },
          ctx
        });
      }
    },
    {
      name: 'python_lint',
      category: 'Python',
      profileKinds: ['python'],
      profileExec: true,
      description: 'Run Ruff linter or formatter via `<python> -m ruff` (check, format_check, or format; shell: false).',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['check', 'format_check', 'format'], description: 'Ruff action: "check" (default), "format_check", or "format".' },
          paths: { type: 'array', maxItems: 25, items: { type: 'string', minLength: 1 }, description: 'Optional relative files or directories inside the project folder.' },
          fix: { type: 'boolean', description: 'For action="check": auto-fix safe lint violations (--fix).' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      run: async ({ action = 'check', paths, fix, timeout_ms, max_output_chars, force }, ctx) => {
        if (fix && action !== 'check') {
          throw new Error('fix is only supported when action="check"');
        }
        const profile = resolveActiveProfile();
        const pythonBin = await resolveProfileBinary(profile?.pythonConfig?.pythonPath, 'python', 'Python');
        const forMutation = action === 'format' || !!fix;
        const validatedPaths = [];
        if (Array.isArray(paths) && paths.length) {
          for (const p of paths) validatedPaths.push(resolveDotnetPathArg(p, 'paths', { forMutation }));
        }
        const argv = buildPythonArgv('lint', {
          pythonBin, action, paths: validatedPaths, fix: !!fix
        });
        return runStructuredCommand(argv, {
          toolLabel: `python_lint:${action}`, binName: pythonBin, profileLabel: 'Python', settingKey: 'pythonPath',
          timeoutMs: timeout_ms, detachAfterMs: DEFAULT_DETACH_AFTER_MS, maxOutputChars: max_output_chars, force: !!force,
          metaExtra: { action, paths: validatedPaths, fix: !!fix },
          ctx
        });
      }
    },
    {
      name: 'python_typecheck',
      category: 'Python',
      profileKinds: ['python'],
      profileExec: true,
      description: 'Run Python static type-checking via `<python> -m pyright` or `<python> -m mypy` (shell: false).',
      inputSchema: {
        type: 'object',
        properties: {
          tool: { type: 'string', enum: ['pyright', 'mypy'], description: 'Typechecker module to invoke (defaults to profile pythonConfig.typechecker).' },
          paths: { type: 'array', maxItems: 25, items: { type: 'string', minLength: 1 }, description: 'Optional relative files or directories inside the project folder.' },
          timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: 'Hard timeout in milliseconds (1000–600000, default 120000).' },
          max_output_chars: { type: 'integer', minimum: 2000, maximum: 60000, description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).' },
          force: { type: 'boolean', description: 'Bypass duplicate-command coalescing and force a fresh run.' }
        }
      },
      run: async ({ tool, paths, timeout_ms, max_output_chars, force }, ctx) => {
        const profile = resolveActiveProfile();
        const pythonBin = await resolveProfileBinary(profile?.pythonConfig?.pythonPath, 'python', 'Python');
        const tc = tool || profile?.pythonConfig?.typechecker || 'pyright';
        const validatedPaths = [];
        if (Array.isArray(paths) && paths.length) {
          for (const p of paths) validatedPaths.push(resolveDotnetPathArg(p, 'paths'));
        }
        const argv = buildPythonArgv('typecheck', { pythonBin, tool: tc, paths: validatedPaths });
        return runStructuredCommand(argv, {
          toolLabel: `python_typecheck:${tc}`, binName: pythonBin, profileLabel: 'Python', settingKey: 'pythonPath',
          timeoutMs: timeout_ms, detachAfterMs: DEFAULT_DETACH_AFTER_MS, maxOutputChars: max_output_chars, force: !!force,
          metaExtra: { tool: tc, paths: validatedPaths },
          ctx
        });
      }
    },
    {
      name: 'batch',
      category: 'Workflow',
      description: 'Execute 1 to 15 mixed or mutating Easy MCP tool calls in a single turn with parallel read waves, sequential write barriers, and unified 1-click Undo. For purely read-only exploration, prefer read_batch instead (readOnlyHint: true). Do not put long-running commands that need intermediate inspection inside batch.',
      inputSchema: {
        type: 'object',
        properties: {
          calls: {
            type: 'array',
            minItems: 1,
            maxItems: 15,
            description: 'Ordered list of 1 to 15 sub-tool calls to execute.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Optional caller-assigned label for this step.' },
                tool: { type: 'string', minLength: 1, description: 'Name of the tool to invoke (cannot be "batch" or "read_batch").' },
                arguments: { type: 'object', description: 'Arguments object passed to the sub-tool.' }
              },
              required: ['tool']
            }
          },
          mode: {
            type: 'string',
            enum: ['parallel_reads', 'sequential'],
            description: 'Execution mode: "parallel_reads" (default; runs consecutive read-only steps concurrently up to 5 workers) or "sequential" (runs every step strictly in order).'
          },
          stop_on_error: {
            type: 'boolean',
            description: 'Stop executing remaining steps after the first error (defaults to false if every sub-call is read-only, true if any sub-call can mutate state or run commands).'
          },
          max_output_chars: {
            type: 'integer',
            minimum: 8000,
            maximum: 100000,
            description: 'Total character budget distributed fairly across step outputs (8000–100000, default 60000).'
          }
        },
        required: ['calls']
      },
      run: async ({ calls, mode, stop_on_error, max_output_chars }, ctx) => {
        const BATCH_MAX_PARALLEL_READS = 5;
        const BATCH_STEP_CONTENT_CAP = 16000;
        const effMode = mode || 'parallel_reads';
        const effMaxOut = max_output_chars !== undefined ? max_output_chars : 60000;
        const projectRoot = getProjectRoot();
        const canonicalRoot = pathGuard.realpathOrAncestor(projectRoot);
        const batchT0 = Date.now();

        // Pass 1: Fail-fast check on unknown/nested tools & OAuth scopes before schema validation
        for (let i = 0; i < calls.length; i++) {
          const rawStep = calls[i] || {};
          const stepToolName = String(rawStep.tool || '').trim();
          if (!stepToolName) throw new Error(`Invalid calls[${i}].tool: must be a non-empty string`);
          if (stepToolName === 'batch' || stepToolName === 'read_batch') throw new Error(`Nested batch calls are not allowed (calls[${i}])`);
          const target = TOOLS.find(t => t.name === stepToolName);
          if (!target) throw new Error(`Unknown tool in calls[${i}]: ${stepToolName}`);
          if (ctx?.authCtx && ctx.authCtx.scopes && !isToolAllowedByScope(target, ctx.authCtx.scopes)) {
            const reqScope = requiredScopeForTool(target);
            throw new ScopeError(
              reqScope,
              `Insufficient OAuth scope for tool "${stepToolName}" in batch calls[${i}] (requires "${reqScope}", token has "${ctx.authCtx.scope || 'none'}")`
            );
          }
        }

        // Pass 2: Full pre-validation (policies, disabledTools, schema, background_job actions)
        const validatedSteps = [];
        for (let i = 0; i < calls.length; i++) {
          const rawStep = calls[i];
          const stepToolName = String(rawStep.tool).trim();
          const stepId = rawStep.id != null ? safePrefix(String(rawStep.id), 80) : '';
          const { tool: targetTool, normalizedArgs } = validateToolInvocation(
            stepToolName,
            rawStep.arguments,
            ctx?.authCtx || null,
            { argFieldPrefix: `calls[${i}].arguments`, disallowBatch: true }
          );
          validatedSteps.push({
            index: i,
            id: stepId,
            toolName: stepToolName,
            toolObj: targetTool,
            args: normalizedArgs,
            readOnly: isStepReadOnly(stepToolName, normalizedArgs)
          });
        }

        const totalCount = validatedSteps.length;
        const allReadOnly = validatedSteps.every(s => s.readOnly);
        const stopOnError = stop_on_error !== undefined ? !!stop_on_error : !allReadOnly;

        // Partition into waves
        const waves = [];
        if (effMode === 'sequential') {
          for (const st of validatedSteps) waves.push({ parallel: false, steps: [st] });
        } else {
          let curReadWave = null;
          for (const st of validatedSteps) {
            if (st.readOnly) {
              if (!curReadWave) {
                curReadWave = { parallel: true, steps: [] };
                waves.push(curReadWave);
              }
              curReadWave.steps.push(st);
            } else {
              curReadWave = null;
              waves.push({ parallel: false, steps: [st] });
            }
          }
        }

        const snapCollector = createBatchSnapshotCollector();
        const stepResults = new Array(totalCount);
        const liveStepsMap = new Map();
        let stoppedByError = false;
        let hasWrites = false;
        let totalAddedLines = 0;
        let totalRemovedLines = 0;
        let pacerChain = Promise.resolve();
        let lastSubcallMarkAt = 0;

        const extractLightBatchArgs = (a) => {
          if (!a || typeof a !== 'object') return null;
          const lightArgs = {};
          for (const k of ['path', 'start_line', 'end_line', 'query', 'pattern', 'action', 'staged', 'stat_only', 'limit', 'id', 'command', 'url', 'from', 'to', 'name', 'target', 'configuration', 'filter', 'verify_no_changes', 'identifier']) {
            if (a[k] !== undefined) lightArgs[k] = typeof a[k] === 'string' ? a[k].slice(0, 120) : a[k];
          }
          if (Array.isArray(a.paths)) lightArgs.paths = a.paths.slice(0, 6);
          if (Array.isArray(a.ranges)) lightArgs.ranges = a.ranges.slice(0, 6).map(x => ({ path: x?.path, start_line: x?.start_line, end_line: x?.end_line }));
          if (Array.isArray(a.files)) lightArgs.files = a.files.slice(0, 6).map(x => ({ path: x?.path }));
          if (Array.isArray(a.args)) lightArgs.args = a.args.slice(0, 6);
          return lightArgs;
        };

        const buildCompactBatchStepPreview = (r) => {
          if (!r) return null;
          const m = r.stepMeta && typeof r.stepMeta === 'object' ? r.stepMeta : null;
          const a = r.compactArgs && typeof r.compactArgs === 'object' ? r.compactArgs : null;
          let lightMeta = null;
          if (m) {
            lightMeta = {};
            for (const k of ['path', 'startLine', 'endLine', 'totalLines', 'ranged', 'query', 'pattern', 'matchCount', 'action', 'staged', 'stat_only', 'limit', 'commitCount', 'id', 'command', 'count', 'url', 'lines', 'addedLines', 'removedLines', 'from', 'to', 'renamed', 'name', 'project', 'target', 'configuration', 'filter', 'verifyNoChanges', 'identifier', 'mode']) {
              if (m[k] !== undefined) lightMeta[k] = m[k];
            }
            if (Array.isArray(m.files)) {
              lightMeta.files = m.files.slice(0, 6).map(f => ({ path: f?.path, startLine: f?.startLine, endLine: f?.endLine, ranged: f?.ranged, lines: f?.lines }));
            }
            if (Array.isArray(m.paths)) lightMeta.paths = m.paths.slice(0, 6);
          }
          return {
            index: r.index,
            id: r.id || '',
            tool: r.tool,
            status: r.skipped ? 'skipped' : (r.ok ? 'ok' : 'error'),
            running: false,
            ok: !!r.ok,
            skipped: !!r.skipped,
            ms: r.ms ?? null,
            summary: r.summary || '',
            error: r.error ? String(r.error).split(/\r?\n/)[0].slice(0, 160) : '',
            argsObj: extractLightBatchArgs(a),
            meta: lightMeta
          };
        };

        const emitLiveBatchProgress = () => {
          if (!ctx?.onBatchProgress) return;
          const ordered = [...liveStepsMap.values()].sort((a, b) => a.index - b.index);
          ctx.onBatchProgress({ totalSteps: totalCount, liveSteps: ordered });
        };

        const recordRunningBatchStep = (st) => {
          if (!st) return;
          const stepNum = st.index + 1;
          liveStepsMap.set(stepNum, {
            index: stepNum,
            id: st.id || '',
            tool: st.toolName,
            status: 'running',
            running: true,
            ok: true,
            skipped: false,
            ms: null,
            summary: '',
            error: '',
            argsObj: extractLightBatchArgs(compactStepArgs(st.toolName, st.args)),
            meta: null
          });
          emitLiveBatchProgress();
        };

        const recordLiveBatchStep = (stepResult) => {
          if (!stepResult) return;
          liveStepsMap.set(stepResult.index, buildCompactBatchStepPreview(stepResult));
          emitLiveBatchProgress();
        };

        if (ctx?.onBatchProgress) {
          ctx.onBatchProgress({ totalSteps: totalCount, liveSteps: [] });
        }

        async function waitForBatchSubcallSlot() {
          const slotPromise = pacerChain.then(async () => {
            if (ctx?.signal?.aborted) return false;
            if (lastSubcallMarkAt > 0) {
              while (true) {
                const rem = (lastSubcallMarkAt + BATCH_SUBCALL_MIN_INTERVAL_MS) - Date.now();
                if (rem <= 0) break;
                const ok = await sleepAbortable(rem, ctx?.signal || null);
                if (!ok || ctx?.signal?.aborted) return false;
              }
            }
            lastSubcallMarkAt = Date.now();
            return true;
          });
          pacerChain = slotPromise.then(() => {}, () => {});
          return slotPromise;
        }

        const compactStepArgs = (toolName, argsObj) => {
          const src = (argsObj && typeof argsObj === 'object') ? argsObj : {};
          if (toolName === 'write_file') {
            const c = typeof src.content === 'string' ? src.content : '';
            const trunc = c.length > BATCH_STEP_CONTENT_CAP;
            return {
              path: src.path,
              content: trunc ? c.slice(0, BATCH_STEP_CONTENT_CAP) : c,
              ...(trunc ? { contentTruncated: true } : {})
            };
          }
          if (toolName === 'write_files' && Array.isArray(src.files)) {
            return {
              files: src.files.slice(0, 20).map(f => {
                const c = typeof f?.content === 'string' ? f.content : '';
                const trunc = c.length > BATCH_STEP_CONTENT_CAP;
                return {
                  path: f?.path,
                  content: trunc ? c.slice(0, BATCH_STEP_CONTENT_CAP) : c,
                  ...(trunc ? { contentTruncated: true } : {})
                };
              })
            };
          }
          if (toolName === 'edit_file') return { path: src.path };
          if (toolName === 'edit_files') return {};
          const out = {};
          for (const [k, v] of Object.entries(src)) {
            if (typeof v === 'string' && v.length > 4000) out[k] = v.slice(0, 4000) + '…';
            else out[k] = v;
          }
          return out;
        };

        const markSkipped = (st, reason) => {
          stepResults[st.index] = {
            index: st.index + 1,
            id: st.id,
            tool: st.toolName,
            ok: false,
            skipped: true,
            skipReason: reason,
            ms: 0,
            offsetMs: null,
            text: `Skipped (${reason})`,
            error: '',
            summary: `Skipped (${reason})`,
            compactArgs: compactStepArgs(st.toolName, st.args),
            stepMeta: null
          };
          recordLiveBatchStep(stepResults[st.index]);
        };

        const runStep = async (st) => {
          const stepNum = st.index + 1;
          const label = st.id ? `${st.toolName} (${st.id})` : st.toolName;
          recordRunningBatchStep(st);
          if (ctx?.appendLiveOutput) {
            ctx.appendLiveOutput(`[${stepNum}/${totalCount}] Starting ${label}...\n`);
          }
          const stT0 = Date.now();
          const offsetMs = stT0 - batchT0;
          lastSubcallMarkAt = Math.max(lastSubcallMarkAt, stT0);
          let detachedJobId = null;
          const subCtx = {
            callId: ctx?.callId || 0,
            sessionId: ctx?.sessionId || '',
            authCtx: ctx?.authCtx || null,
            signal: ctx?.signal || null,
            allowShellScope: !!(ctx?.allowShellScope),
            appendLiveOutput: (chunk) => {
              if (!chunk || !ctx?.appendLiveOutput) return;
              // Keep batch live stream compact; individual sub-tool lines remain visible while running
              ctx.appendLiveOutput(chunk);
            },
            onDetachedJob: (jobId) => {
              if (jobId) {
                detachedJobId = jobId;
                if (ctx?.appendLiveOutput) {
                  ctx.appendLiveOutput(`[${stepNum}/${totalCount}] ${label} detached to ${jobId}\n`);
                }
              }
            },
            recordSnapshot: (entries, reason) => snapCollector.record(entries, reason)
          };
          try {
            const curRoot = getProjectRoot();
            const curCanonRoot = pathGuard.realpathOrAncestor(curRoot);
            const res = await runSingleToolCore(st.toolObj, st.args, subCtx, curRoot, curCanonRoot);
            const ms = Date.now() - stT0;
            const ok = !res.isError;
            const stepMeta = res.meta || null;
            if (st.toolObj.write || snapCollector.hasData()) hasWrites = true;
            if (ok && stepMeta) {
              if (st.toolName === 'edit_file' || st.toolName === 'edit_files') {
                totalAddedLines += Number(stepMeta.addedLines || 0);
                totalRemovedLines += Number(stepMeta.removedLines || 0);
              } else if (st.toolName === 'write_file') {
                totalAddedLines += Number(stepMeta.lines || 0);
              } else if (st.toolName === 'write_files' && Array.isArray(stepMeta.files)) {
                for (const f of stepMeta.files) totalAddedLines += Number(f?.lines || 0);
              }
            }
            const summary = formatCallSummary(st.toolName, st.args, stepMeta);
            stepResults[st.index] = {
              index: stepNum,
              id: st.id,
              tool: st.toolName,
              ok,
              skipped: false,
              ms,
              offsetMs,
              text: res.text,
              error: ok ? '' : (res.error || res.text),
              summary: detachedJobId ? `${summary} (detached: ${detachedJobId})` : summary,
              compactArgs: compactStepArgs(st.toolName, st.args),
              stepMeta
            };
            if (ctx?.appendLiveOutput) {
              ctx.appendLiveOutput(`[${stepNum}/${totalCount}] ${label} ${ok ? 'done' : 'ERROR'} (${ms}ms)\n`);
            }
            recordLiveBatchStep(stepResults[st.index]);
            if (!ok && stopOnError) stoppedByError = true;
          } catch (err) {
            if (err instanceof ScopeError) throw err;
            const ms = Date.now() - stT0;
            const curRoot = getProjectRoot();
            const curCanonRoot = pathGuard.realpathOrAncestor(curRoot);
            const safeMsg = redactSecrets(redactProjectRoot(err && err.message ? err.message : String(err), curRoot, curCanonRoot));
            stepResults[st.index] = {
              index: stepNum,
              id: st.id,
              tool: st.toolName,
              ok: false,
              skipped: false,
              ms,
              offsetMs,
              text: `Error: ${safeMsg}`,
              error: safeMsg,
              summary: `Error: ${safeMsg.slice(0, 120)}`,
              compactArgs: compactStepArgs(st.toolName, st.args),
              stepMeta: null
            };
            if (ctx?.appendLiveOutput) {
              ctx.appendLiveOutput(`[${stepNum}/${totalCount}] ${label} ERROR (${ms}ms): ${safeMsg.split(/\r?\n/)[0].slice(0, 160)}\n`);
            }
            recordLiveBatchStep(stepResults[st.index]);
            if (stopOnError) stoppedByError = true;
          }
        };

        try {
          for (const wave of waves) {
            if (ctx?.signal?.aborted) {
              for (const st of wave.steps) markSkipped(st, 'aborted');
              continue;
            }
            if (stoppedByError) {
              for (const st of wave.steps) markSkipped(st, 'stopped on prior error');
              continue;
            }
            if (!wave.parallel || wave.steps.length <= 1) {
              for (const st of wave.steps) {
                if (ctx?.signal?.aborted) {
                  markSkipped(st, 'aborted');
                  continue;
                }
                if (stoppedByError) {
                  markSkipped(st, 'stopped on prior error');
                  continue;
                }
                const proceed = await waitForBatchSubcallSlot();
                if (!proceed || ctx?.signal?.aborted) {
                  markSkipped(st, 'aborted');
                  continue;
                }
                if (stoppedByError) {
                  markSkipped(st, 'stopped on prior error');
                  continue;
                }
                await runStep(st);
                lastSubcallMarkAt = Math.max(lastSubcallMarkAt, Date.now());
              }
            } else {
              let cursor = 0;
              const workerCount = Math.min(BATCH_MAX_PARALLEL_READS, wave.steps.length);
              const workers = Array.from({ length: workerCount }, async () => {
                while (true) {
                  const pos = cursor++;
                  if (pos >= wave.steps.length) break;
                  const st = wave.steps[pos];
                  if (ctx?.signal?.aborted) {
                    markSkipped(st, 'aborted');
                    continue;
                  }
                  if (stoppedByError) {
                    markSkipped(st, 'stopped on prior error');
                    continue;
                  }
                  const proceed = await waitForBatchSubcallSlot();
                  if (!proceed || ctx?.signal?.aborted) {
                    markSkipped(st, 'aborted');
                    continue;
                  }
                  if (stoppedByError) {
                    markSkipped(st, 'stopped on prior error');
                    continue;
                  }
                  await runStep(st);
                }
              });
              await Promise.all(workers);
            }
          }
        } finally {
          // Always persist unified Undo snapshot for any completed writes, even if a later step failed/aborted
          if (snapCollector.hasData() && ctx?.recordSnapshot) {
            ctx.recordSnapshot(snapCollector.getEntries(), snapCollector.getUnavailableReason());
          }
        }

        let okCount = 0;
        let failedCount = 0;
        let skippedCount = 0;
        for (const r of stepResults) {
          if (!r) continue;
          if (r.skipped) skippedCount++;
          else if (r.ok) okCount++;
          else failedCount++;
        }

        const totalMs = Date.now() - batchT0;
        const batchLabel = (ctx && ctx._batchLabel) ? ctx._batchLabel : 'batch';
        const headerLine = `${batchLabel}: ${okCount}/${totalCount} succeeded (${failedCount} failed, ${skippedCount} skipped) in ${totalMs}ms`;

        // Budget the exact headers and separators; measure bodies only after redaction.
        let remBudget = effMaxOut - headerLine.length;
        const sections = [];
        let firstErrorMsg = '';

        const BATCH_KEEP_PROJECT_ROOT_TOOLS = new Set(['available_paths', 'project_summary']);

        for (let i = 0; i < totalCount; i++) {
          const r = stepResults[i];
          const statusTag = r.skipped ? ' · SKIPPED' : (r.ok ? ' · ok' : ' · ERROR');
          const idTag = r.id ? ` (${r.id})` : '';
          const stepHeader = `\n\n=== [${i + 1}/${totalCount}] ${r.tool}${idTag}${statusTag} (${r.ms}ms) ===\n`;
          const body = r.skipped
            ? `Skipped (${r.skipReason || 'stopped on prior error'})`
            : (r.ok && BATCH_KEEP_PROJECT_ROOT_TOOLS.has(r.tool)
              ? redactSecrets(r.text || '')
              : redactSecrets(redactProjectRoot(r.text || '', projectRoot, canonicalRoot)));
          remBudget -= stepHeader.length;
          if (!r.ok && !r.skipped && !firstErrorMsg) {
            firstErrorMsg = `[${i + 1}/${totalCount}] ${r.tool}: ${String(r.error || body).split(/\r?\n/)[0].slice(0, 300)}`;
          }
          sections.push({ stepHeader, body });
        }

        // Allocate shortest first so spare space reaches long results in either order.
        // Sort a copy: the reply and error reporting stay in request order.
        const marker = '\n[... truncated for batch budget]';
        const byLength = sections.slice().sort((a, b) => a.body.length - b.body.length);
        for (const [i, section] of byLength.entries()) {
          const share = Math.max(0, Math.floor(remBudget / (totalCount - i)));
          if (section.body.length > share) {
            section.body = share < marker.length
              ? safePrefix(marker, share)
              : safePrefix(section.body, share - marker.length) + marker;
          }
          remBudget -= section.body.length;
        }
        const outText = headerLine + sections.map(s => s.stepHeader + s.body).join('');
        const batchIsError = okCount === 0 || (stopOnError && failedCount > 0);
        const meta = {
          mode: effMode,
          stopOnError,
          subcallMinIntervalMs: BATCH_SUBCALL_MIN_INTERVAL_MS,
          totalCount,
          okCount,
          failedCount,
          skippedCount,
          tools: validatedSteps.map(s => s.toolName),
          hasWrites,
          addedLines: totalAddedLines,
          removedLines: totalRemovedLines,
          stepSummaries: stepResults.filter(Boolean).map(buildCompactBatchStepPreview),
          steps: stepResults.map(r => ({
            index: r.index,
            id: r.id,
            tool: r.tool,
            ok: r.ok,
            skipped: r.skipped,
            ms: r.ms,
            offsetMs: r.offsetMs ?? null,
            summary: r.summary,
            error: r.error ? String(r.error).slice(0, 600) : '',
            args: r.compactArgs,
            meta: r.stepMeta
          }))
        };
        return {
          text: outText,
          meta,
          isError: batchIsError,
          error: batchIsError ? (firstErrorMsg || headerLine) : ''
        };
      }
    },
    {
      name: 'read_batch',
      category: 'Workflow',
      description: 'Execute 1 to 15 read-only Easy MCP tool calls in parallel (up to 5 concurrent workers) in a single turn. Prefer read_batch over batch for parallel read-only exploration (reading files, searching, git status/diff, outlines, background_job status/list). Rejects any mutating or command-executing sub-call before execution.',
      inputSchema: {
        type: 'object',
        properties: {
          calls: {
            type: 'array',
            minItems: 1,
            maxItems: 15,
            description: 'Ordered list of 1 to 15 read-only sub-tool calls to execute in parallel.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Optional caller-assigned label for this step.' },
                tool: { type: 'string', minLength: 1, description: 'Name of a read-only tool to invoke (cannot be "batch" or "read_batch").' },
                arguments: { type: 'object', description: 'Arguments object passed to the sub-tool.' }
              },
              required: ['tool']
            }
          },
          stop_on_error: {
            type: 'boolean',
            description: 'Stop executing remaining steps after the first error (defaults to false).'
          },
          max_output_chars: {
            type: 'integer',
            minimum: 8000,
            maximum: 100000,
            description: 'Total character budget distributed fairly across step outputs (8000–100000, default 60000).'
          }
        },
        required: ['calls']
      },
      run: async ({ calls, stop_on_error, max_output_chars }, ctx) => {
        for (let i = 0; i < calls.length; i++) {
          const rawStep = calls[i] || {};
          const stepToolName = String(rawStep.tool || '').trim();
          if (!stepToolName) throw new Error(`Invalid calls[${i}].tool: must be a non-empty string`);
          if (stepToolName === 'batch' || stepToolName === 'read_batch') {
            throw new Error(`Nested batch calls are not allowed (calls[${i}])`);
          }
          const { normalizedArgs } = validateToolInvocation(
            stepToolName,
            rawStep.arguments,
            ctx?.authCtx || null,
            { argFieldPrefix: `calls[${i}].arguments`, disallowBatch: true }
          );
          if (!isStepReadOnly(stepToolName, normalizedArgs)) {
            throw new Error(`Tool "${stepToolName}" is not read-only and cannot be used inside read_batch (calls[${i}]); use batch instead.`);
          }
        }
        const batchTool = TOOLS.find(t => t.name === 'batch');
        return await batchTool.run({
          calls,
          mode: 'parallel_reads',
          stop_on_error: stop_on_error ?? false,
          max_output_chars
        }, { ...ctx, _batchLabel: 'read_batch' });
      }
    },
    {
      name: 'available_paths',
      category: 'CLI',
      profileKinds: ['cli_restricted'],
      description: 'List all allowlisted local CLI executables configured in the active CLI Sandbox profile, including each identifier, executable path, parent directory, execution mode (oneshot/repl/auto), default args, disk availability, and live REPL session status.',
      inputSchema: {
        type: 'object',
        properties: {
          include_status: {
            type: 'boolean',
            description: 'Check binary availability on disk and include live REPL session status (default true).'
          }
        }
      },
      async run({ include_status } = {}) {
        const profile = resolveActiveProfile();
        const projectRoot = getProjectRoot();
        const checkStatus = include_status !== false;
        const allEntries = Array.isArray(profile.cliTools) ? profile.cliTools : [];
        const enabledEntries = allEntries.filter(e => e && e.enabled !== false);
        const header = [
          `Active folder: ${projectRoot}`,
          `Active profile: ${profile.name} (${enabledEntries.length} CLI tool${enabledEntries.length === 1 ? '' : 's'} configured)`
        ];
        if (!enabledEntries.length) {
          const text = [
            ...header,
            '',
            'No enabled CLI tools are configured in this profile yet. Open the left-side Profiles panel in the Easy MCP dashboard to add allowlisted CLI executable paths.'
          ].join('\n');
          return {
            text: redactSecrets(text),
            meta: { profileId: profile.id, count: 0, tools: [] }
          };
        }
        const rows = [];
        const metaTools = [];
        for (const entry of enabledEntries) {
          const diskStatus = checkStatus ? await cliRunner.checkEntryStatus(entry) : 'unchecked';
          const session = checkStatus ? cliRunner.getSessionFor(profile.id, entry.identifier) : null;
          let replStatus = 'none';
          if (session) {
            const idleSec = Math.max(0, Math.floor((Date.now() - session.lastActivityAt) / 1000));
            replStatus = `running (pid ${session.pid}, idle ${idleSec}s${session.unresponsive ? ', unresponsive' : ''})`;
          }
          const dir = path.dirname(entry.executablePath);
          const parts = [
            `- identifier: ${entry.identifier}`,
            `  executable_path: ${entry.executablePath}`,
            `  directory: ${dir}`,
            `  mode: ${entry.mode || 'oneshot'}`
          ];
          if (Array.isArray(entry.defaultArgs) && entry.defaultArgs.length) {
            parts.push(`  default_args: ${JSON.stringify(entry.defaultArgs)}`);
          }
          if (checkStatus) {
            parts.push(`  status: ${diskStatus}`);
            parts.push(`  repl_session: ${replStatus}`);
          }
          if (entry.description) {
            parts.push(`  description: ${entry.description}`);
          }
          rows.push(parts.join('\n'));
          metaTools.push({
            identifier: entry.identifier,
            executablePath: entry.executablePath,
            directory: dir,
            mode: entry.mode || 'oneshot',
            status: diskStatus,
            replRunning: !!session,
            pid: session ? session.pid : null
          });
        }
        const text = redactSecrets(`${header.join('\n')}\n\n${rows.join('\n\n')}`);
        return {
          text,
          meta: { profileId: profile.id, count: enabledEntries.length, tools: metaTools }
        };
      }
    },
    {
      name: 'execute',
      category: 'CLI',
      profileKinds: ['cli_restricted'],
      profileExec: true,
      description: 'Execute an allowlisted local CLI tool in the active CLI Sandbox profile (oneshot, persistent REPL, or auto mode). Call available_paths first to see configured identifiers. Slow oneshot runs automatically detach to background_job (default 10s, max 25s) — poll background_job(action: "status", id) instead of re-running.',
      inputSchema: {
        type: 'object',
        properties: {
          identifier: {
            type: 'string',
            minLength: 1,
            description: 'Identifier of an enabled CLI tool configured in the active CLI Sandbox profile (see available_paths).'
          },
          action: {
            type: 'string',
            enum: ['run', 'session_status', 'reset_session', 'close_session'],
            description: 'Execution action: "run" (default), "session_status", "reset_session", or "close_session".'
          },
          args: {
            type: 'array',
            maxItems: 64,
            items: {
              type: 'string',
              description: 'Single-line argument string without NUL bytes.'
            },
            description: 'Preferred argv array for oneshot calls or initial REPL spawn arguments.'
          },
          command: {
            type: 'string',
            description: 'In repl mode (or active auto REPL session), text sent to stdin. In oneshot mode (when args is omitted), tokenized safely without a shell.'
          },
          input: {
            type: 'string',
            description: 'Optional stdin payload for oneshot execution (written once and closed).'
          },
          timeout_ms: {
            type: 'number',
            minimum: 1000,
            maximum: 300000,
            description: 'Hard per-call timeout in milliseconds (1000–300000).'
          },
          detach_after_ms: {
            type: 'number',
            minimum: 100,
            maximum: 25000,
            description: 'Milliseconds before auto-detaching a slow oneshot run to background_job (1000–25000, default 10000; cannot be disabled; ignored in repl mode).'
          },
          max_output_chars: {
            type: 'integer',
            minimum: 2000,
            maximum: 60000,
            description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).'
          },
          force: {
            type: 'boolean',
            description: 'Bypass duplicate-command coalescing and force a fresh oneshot run.'
          }
        },
        required: ['identifier']
      },
      async run({ identifier, action = 'run', args, command, input, timeout_ms, detach_after_ms, max_output_chars, force } = {}, ctx = {}) {
        const profile = resolveActiveProfile();
        const reqId = String(identifier || '').trim();
        const cliTools = Array.isArray(profile.cliTools) ? profile.cliTools : [];
        const entry = cliTools.find(e => e && e.enabled !== false && String(e.identifier || '').toLowerCase() === reqId.toLowerCase());
        if (!entry) {
          const disabledMatch = cliTools.find(e => e && e.enabled === false && String(e.identifier || '').toLowerCase() === reqId.toLowerCase());
          if (disabledMatch) {
            throw new Error(`CLI tool "${disabledMatch.identifier}" is currently disabled in profile "${profile.name}".`);
          }
          const avail = cliTools.filter(e => e && e.enabled !== false).map(e => e.identifier);
          throw new Error(
            avail.length
              ? `Unknown CLI identifier "${reqId}". Available identifiers: ${avail.join(', ')}.`
              : `Unknown CLI identifier "${reqId}". No CLI tools are enabled in profile "${profile.name}" — call available_paths or configure tools in the Profiles panel.`
          );
        }
        if (Array.isArray(args)) {
          for (let i = 0; i < args.length; i++) {
            const a = args[i];
            if (typeof a !== 'string' || /[\r\n\0]/.test(a)) {
              throw new Error(`Invalid args[${i}]: arguments must be single-line strings without NUL bytes`);
            }
          }
        }
        return await cliRunner.executeCli(profile, entry, {
          action,
          args,
          command,
          input,
          timeoutMs: timeout_ms,
          detachAfterMs: detach_after_ms,
          maxOutputChars: max_output_chars,
          force: !!force,
          ctx
        });
      }
    }
  ];

  function isStepReadOnly(toolName, stepArgs) {
    if (READ_ONLY_TOOLS.has(toolName)) return true;
    if (toolName === 'background_job') {
      const act = stepArgs && stepArgs.action;
      return act === 'list' || act === 'status';
    }
    return false;
  }

  function createBatchSnapshotCollector() {
    const mergedEntries = [];
    const activeFileEntryByCanon = new Map(); // canonAbs -> entry in mergedEntries
    let unavailableReason = '';
    let hadMutation = false;

    const canonOf = (p) => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));

    function markPriorEntriesTouched(targetCanon, { touchMoveSrc = false, touchMoveDst = false, touchFile = false, includeSubtree = false }) {
      const prefix = targetCanon.endsWith(path.sep) ? targetCanon : (targetCanon + path.sep);
      for (const prev of mergedEntries) {
        if (prev.kind === 'file' && touchFile) {
          const prevCanon = canonOf(prev.abs);
          if (prevCanon === targetCanon || (includeSubtree && prevCanon.startsWith(prefix))) {
            prev.supersededInBatch = true;
            if (activeFileEntryByCanon.get(prevCanon) === prev) {
              activeFileEntryByCanon.delete(prevCanon);
            }
          }
        } else if (prev.kind === 'move') {
          const srcCanon = canonOf(prev.srcAbs);
          const dstCanon = canonOf(prev.dstAbs);
          if (touchMoveSrc && (srcCanon === targetCanon || (includeSubtree && srcCanon.startsWith(prefix)))) {
            prev.supersededSrcInBatch = true;
          }
          if (touchMoveDst && (dstCanon === targetCanon || (includeSubtree && dstCanon.startsWith(prefix)))) {
            prev.supersededDstInBatch = true;
          }
        }
      }
    }

    function record(entries, reason = '') {
      hadMutation = true;
      if (reason && !unavailableReason) {
        unavailableReason = String(reason);
      }
      if (unavailableReason || !Array.isArray(entries) || !entries.length) return;
      for (const rawEntry of entries) {
        if (!rawEntry || typeof rawEntry !== 'object') continue;
        const e = { ...rawEntry };
        if (e.kind === 'file') {
          const key = canonOf(e.abs);
          markPriorEntriesTouched(key, { touchMoveSrc: true, touchMoveDst: true, touchFile: false });
          const existing = activeFileEntryByCanon.get(key);
          if (existing && !existing.supersededInBatch) {
            existing.postHash = e.postHash;
            existing.rel = e.rel || existing.rel;
          } else {
            mergedEntries.push(e);
            activeFileEntryByCanon.set(key, e);
          }
        } else if (e.kind === 'move') {
          const srcKey = canonOf(e.srcAbs);
          const dstKey = canonOf(e.dstAbs);
          markPriorEntriesTouched(srcKey, { touchMoveSrc: false, touchMoveDst: true, touchFile: true, includeSubtree: true });
          markPriorEntriesTouched(dstKey, { touchMoveSrc: true, touchMoveDst: true, touchFile: true, includeSubtree: true });
          activeFileEntryByCanon.delete(srcKey);
          activeFileEntryByCanon.delete(dstKey);
          mergedEntries.push(e);
        } else {
          mergedEntries.push(e);
        }
      }
    }

    return {
      record,
      hasData: () => hadMutation && (mergedEntries.length > 0 || !!unavailableReason),
      getEntries: () => (unavailableReason ? [] : mergedEntries),
      getUnavailableReason: () => unavailableReason
    };
  }

  async function resolveDotnetBinary(profile) {
    const raw = (profile && profile.csharpConfig && typeof profile.csharpConfig.dotnetPath === 'string')
      ? profile.csharpConfig.dotnetPath.trim()
      : 'dotnet';
    const bin = raw || 'dotnet';
    if (/[\r\n\0]/.test(bin)) {
      throw new Error('Invalid dotnetPath configured in C# / .NET profile');
    }
    if (path.isAbsolute(bin)) {
      let st;
      try {
        st = await fs.promises.stat(bin);
      } catch {
        throw new Error(`dotnet executable not found at "${bin}" — verify dotnetPath in the C# / .NET profile settings.`);
      }
      if (!st.isFile()) {
        throw new Error(`Configured dotnetPath "${bin}" is not a file — verify dotnetPath in the C# / .NET profile settings.`);
      }
    }
    return bin;
  }

  function resolveDotnetPathArg(rawPath, fieldName, { forMutation = false } = {}) {
    if (typeof rawPath !== 'string' || !rawPath.trim() || /[\r\n\0]/.test(rawPath)) {
      throw new Error(`Invalid ${fieldName}: must be a single-line non-empty relative path`);
    }
    const trimmed = rawPath.trim();
    if (trimmed.startsWith('-')) {
      throw new Error(`Invalid ${fieldName} "${trimmed}": paths must not start with "-"`);
    }
    const abs = pathGuard.resolveInProject(trimmed);
    pathGuard.assertNotSensitive(abs);
    if (forMutation) pathGuard.assertNotGitInternal(abs);
    const rel = pathGuard.relOf(abs);
    if (rel === '.' || !rel) return '.';
    return rel.startsWith('-') ? `./${rel}` : rel;
  }

  function resolveDotnetTarget(rawTarget, profile, { forMutation = false } = {}) {
    const picked = (rawTarget !== undefined && rawTarget !== null && String(rawTarget).trim())
      ? String(rawTarget).trim()
      : String(profile?.csharpConfig?.defaultTarget || '').trim();
    if (!picked) return null;
    const rel = resolveDotnetPathArg(picked, 'target', { forMutation });
    return rel === '.' ? null : rel;
  }

  function buildDotnetArgv(kind, opts = {}) {
    const bin = opts.dotnetBin || 'dotnet';
    const targetArgs = opts.relTarget ? [opts.relTarget] : [];
    if (kind === 'build') {
      const cfg = opts.configuration || 'Debug';
      const verb = opts.verbosity || 'minimal';
      return [
        bin, 'build', ...targetArgs, '--nologo', '-c', cfg, '-v', verb,
        ...(opts.noRestore ? ['--no-restore'] : [])
      ];
    }
    if (kind === 'test') {
      const cfg = opts.configuration || 'Debug';
      const verb = opts.verbosity || 'minimal';
      return [
        bin, 'test', ...targetArgs, '--nologo', '-c', cfg, '-v', verb,
        ...(opts.noBuild ? ['--no-build'] : []),
        ...(opts.filter ? ['--filter', opts.filter] : []),
        ...(opts.blameHangTimeout ? ['--blame-hang-timeout', opts.blameHangTimeout] : [])
      ];
    }
    if (kind === 'format') {
      const inc = Array.isArray(opts.include) && opts.include.length ? ['--include', ...opts.include] : [];
      return [
        bin, 'format', ...targetArgs,
        ...(opts.verifyNoChanges ? ['--verify-no-changes'] : []),
        ...(opts.severity ? ['--severity', opts.severity] : []),
        ...inc
      ];
    }
    if (kind === 'project') {
      const act = opts.action;
      if (act === 'restore') return [bin, 'restore', ...targetArgs];
      if (act === 'clean') return [bin, 'clean', ...targetArgs, '--nologo'];
      if (act === 'list_packages') return [bin, 'list', ...targetArgs, 'package', ...(opts.outdated ? ['--outdated'] : [])];
      if (act === 'list_references') return [bin, 'list', ...targetArgs, 'reference'];
      if (act === 'sln_list') return [bin, 'sln', ...targetArgs, 'list'];
      if (act === 'info') return [bin, '--info'];
      throw new Error(`Invalid dotnet_project action: ${act}`);
    }
    throw new Error(`Unknown dotnet argv kind: ${kind}`);
  }

  async function runDotnetCommand(argv, { toolLabel, dotnetBin, timeoutMs, detachAfterMs, maxOutputChars, force = false, metaExtra = {}, ctx } = {}) {
    return runStructuredCommand(argv, {
      toolLabel,
      binName: dotnetBin,
      profileLabel: 'C# / .NET',
      settingKey: 'dotnetPath',
      timeoutMs,
      detachAfterMs,
      maxOutputChars,
      force,
      metaExtra,
      ctx
    });
  }

  async function resolveProfileBinary(rawPath, fallbackBin, profileLabel) {
    const raw = typeof rawPath === 'string' ? rawPath.trim() : '';
    const bin = raw || fallbackBin;
    if (/[\r\n\0]/.test(bin)) {
      throw new Error(`Invalid executable path configured in ${profileLabel} profile`);
    }
    if (path.isAbsolute(bin)) {
      let st;
      try {
        st = await fs.promises.stat(bin);
      } catch {
        throw new Error(`Executable not found at "${bin}" — verify the executable path in ${profileLabel} profile settings.`);
      }
      if (!st.isFile()) {
        throw new Error(`Configured path "${bin}" is not a file — verify the executable path in ${profileLabel} profile settings.`);
      }
    }
    return bin;
  }

  function validateCargoIdent(raw, fieldName) {
    if (raw === undefined || raw === null || raw === '') return '';
    if (typeof raw !== 'string') throw new Error(`${fieldName} must be a string`);
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(trimmed)) {
      throw new Error(`Invalid ${fieldName} "${trimmed}": must start with a letter/digit and contain only letters, digits, ".", "_", or "-"`);
    }
    return trimmed;
  }

  function validateCargoFeatures(features) {
    if (!Array.isArray(features) || !features.length) return [];
    const out = [];
    for (const f of features.slice(0, 25)) {
      if (typeof f !== 'string' || !f.trim() || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(f.trim())) {
        throw new Error(`Invalid Cargo feature name: ${JSON.stringify(f)}`);
      }
      out.push(f.trim());
    }
    return out;
  }

  function resolveCargoManifest(rawManifest, profile, { forMutation = false } = {}) {
    const picked = (rawManifest !== undefined && rawManifest !== null && String(rawManifest).trim())
      ? String(rawManifest).trim()
      : String(profile?.rustConfig?.defaultManifestPath || '').trim();
    if (!picked) return null;
    const rel = resolveDotnetPathArg(picked, 'manifest_path', { forMutation });
    return rel === '.' ? null : rel;
  }

  function buildCargoArgv(kind, opts = {}) {
    const bin = opts.cargoBin || 'cargo';
    const manifestArgs = opts.relManifest ? ['--manifest-path', opts.relManifest] : [];
    const pkgArgs = opts.package ? ['-p', opts.package] : [];
    const featArgs = [
      ...(opts.noDefaultFeatures ? ['--no-default-features'] : []),
      ...(Array.isArray(opts.features) && opts.features.length ? ['--features', opts.features.join(',')] : [])
    ];
    if (kind === 'check') {
      return [
        bin, 'check', ...manifestArgs, ...pkgArgs,
        ...(opts.release ? ['--release'] : []),
        ...(opts.allTargets ? ['--all-targets'] : []),
        ...featArgs
      ];
    }
    if (kind === 'build') {
      return [
        bin, 'build', ...manifestArgs, ...pkgArgs,
        ...(opts.bin ? ['--bin', opts.bin] : []),
        ...(opts.release ? ['--release'] : []),
        ...featArgs
      ];
    }
    if (kind === 'test') {
      return [
        bin, 'test', ...manifestArgs, ...pkgArgs,
        ...(opts.release ? ['--release'] : []),
        ...(opts.libOnly ? ['--lib'] : []),
        ...(opts.filter ? [opts.filter] : []),
        ...(opts.nocapture ? ['--', '--nocapture'] : [])
      ];
    }
    if (kind === 'lint') {
      const act = opts.action || 'clippy';
      if (act === 'fmt_check') return [bin, 'fmt', ...manifestArgs, ...pkgArgs, '--check'];
      if (act === 'fmt') return [bin, 'fmt', ...manifestArgs, ...pkgArgs];
      if (act === 'clippy') {
        return [
          bin, 'clippy', ...manifestArgs, ...pkgArgs,
          ...(opts.allTargets ? ['--all-targets'] : []),
          ...(opts.denyWarnings ? ['--', '-D', 'warnings'] : [])
        ];
      }
      throw new Error(`Invalid cargo_lint action: ${act}`);
    }
    throw new Error(`Unknown cargo argv kind: ${kind}`);
  }

  function resolveNodeWorkspaceDir(rawDir, profile) {
    const picked = (rawDir !== undefined && rawDir !== null && String(rawDir).trim())
      ? String(rawDir).trim()
      : String(profile?.nodeConfig?.defaultWorkspaceDir || '').trim();
    if (!picked || picked === '.' || picked === './') {
      return { cwdAbs: getProjectRoot(), relDir: '' };
    }
    const rel = resolveDotnetPathArg(picked, 'dir');
    if (rel === '.') return { cwdAbs: getProjectRoot(), relDir: '' };
    const abs = pathGuard.resolveInProject(rel);
    return { cwdAbs: abs, relDir: rel };
  }

  async function resolveLocalNodeBin(cwdAbs, binName) {
    const candidates = process.platform === 'win32'
      ? [path.join(cwdAbs, 'node_modules', '.bin', `${binName}.cmd`), path.join(getProjectRoot(), 'node_modules', '.bin', `${binName}.cmd`)]
      : [path.join(cwdAbs, 'node_modules', '.bin', binName), path.join(getProjectRoot(), 'node_modules', '.bin', binName)];
    for (const c of candidates) {
      try {
        const st = await fs.promises.stat(c);
        if (st.isFile()) return c;
      } catch {}
    }
    return '';
  }

  function validateExtraCliArgs(rawArgs, fieldName) {
    if (!Array.isArray(rawArgs) || !rawArgs.length) return [];
    const out = [];
    for (const a of rawArgs.slice(0, 20)) {
      if (typeof a !== 'string' || !a.length || /[\r\n\0]/.test(a) || a.length > 512) {
        throw new Error(`Invalid ${fieldName} item: must be a single-line non-empty string <= 512 chars`);
      }
      out.push(a);
    }
    return out;
  }

  function buildNodeArgv(kind, opts = {}) {
    const pm = opts.pm || 'npm';
    const pmBin = opts.pmBin || pm;
    if (kind === 'script') {
      const extra = Array.isArray(opts.extraArgs) && opts.extraArgs.length ? opts.extraArgs : [];
      if (pm === 'yarn') return [pmBin, 'run', opts.script, ...extra];
      return [pmBin, 'run', opts.script, ...(extra.length ? ['--', ...extra] : [])];
    }
    if (kind === 'test') {
      if (opts.runner === 'pm') return [pmBin, 'test'];
      const nodeBin = opts.nodeBin || 'node';
      return [
        nodeBin, '--test',
        ...(opts.testNamePattern ? ['--test-name-pattern', opts.testNamePattern] : []),
        ...(Array.isArray(opts.paths) ? opts.paths : [])
      ];
    }
    if (kind === 'typecheck') {
      const tscFlags = ['--noEmit', ...(opts.relProject ? ['-p', opts.relProject] : [])];
      if (opts.localTsc) return [opts.localTsc, ...tscFlags];
      if (pm === 'pnpm' || pm === 'yarn') return [pmBin, 'exec', 'tsc', ...tscFlags];
      if (pm === 'bun') return [pmBin, 'x', 'tsc', ...tscFlags];
      return [pmBin, 'exec', '--', 'tsc', ...tscFlags];
    }
    throw new Error(`Unknown node argv kind: ${kind}`);
  }

  function validateSingleLineOpt(val, fieldName) {
    if (val === undefined || val === null || val === '') return '';
    if (typeof val !== 'string' || !val.trim() || /[\r\n\0]/.test(val) || val.length > 200) {
      throw new Error(`${fieldName} must be a single-line non-empty string <= 200 chars`);
    }
    return val.trim();
  }

  function buildPythonArgv(kind, opts = {}) {
    const py = opts.pythonBin || 'python';
    const paths = Array.isArray(opts.paths) ? opts.paths : [];
    if (kind === 'test') {
      return [
        py, '-m', 'pytest',
        ...(opts.verbose ? ['-v'] : []),
        ...(opts.kExpr ? ['-k', opts.kExpr] : []),
        ...(opts.marker ? ['-m', opts.marker] : []),
        ...(opts.maxfail ? [`--maxfail=${Math.max(1, Math.round(Number(opts.maxfail)))}`] : []),
        ...paths
      ];
    }
    if (kind === 'lint') {
      const act = opts.action || 'check';
      if (act === 'format_check') return [py, '-m', 'ruff', 'format', '--check', ...paths];
      if (act === 'format') return [py, '-m', 'ruff', 'format', ...paths];
      if (act === 'check') return [py, '-m', 'ruff', 'check', ...(opts.fix ? ['--fix'] : []), ...paths];
      throw new Error(`Invalid python_lint action: ${act}`);
    }
    if (kind === 'typecheck') {
      const tc = opts.tool === 'mypy' ? 'mypy' : 'pyright';
      return [py, '-m', tc, ...paths];
    }
    throw new Error(`Unknown python argv kind: ${kind}`);
  }

  async function runStructuredCommand(argv, { toolLabel, binName, profileLabel, settingKey, cwd = null, timeoutMs, detachAfterMs, maxOutputChars, force = false, metaExtra = {}, ctx } = {}) {
    const effTimeout = timeoutMs !== undefined ? Math.min(Math.max(1000, Number(timeoutMs) || 120000), 600000) : 120000;
    const effDetach = clampDetachAfterMs(detachAfterMs);
    const maxOut = maxOutputChars !== undefined ? Math.min(Math.max(2000, Number(maxOutputChars) || 20000), 60000) : 20000;
    const label = `${toolLabel} (${argv.join(' ')})`;
    const r = await runPresetArgv(argv, effTimeout, effDetach, label, false, {
      signal: ctx?.signal || null,
      appendLiveOutput: ctx?.appendLiveOutput || null,
      onDetachedJob: ctx?.onDetachedJob || null,
      cwd,
      force: !!force
    });
    if (r.exitCode === -1 && (r.errorCode === 'ENOENT' || /\bENOENT\b/i.test(String(r.output || '')))) {
      throw new Error(`Executable not found ("${binName}") — verify ${settingKey} in the ${profileLabel} profile settings.`);
    }
    const warnPrefix = r.overlapWarning ? `${r.overlapWarning}\n\n` : '';
    if (r.coalesced && r.running) {
      const prefix = r.jobId
        ? `[Coalesced: ${toolLabel} is already running as ${r.jobId} (pid ${r.pid}, started ${formatDurationMs(r.elapsedMs)} ago). Poll background_job(action: "status", id: "${r.jobId}") instead of re-running, or pass force: true.]\n\nPartial output so far:\n`
        : `[Coalesced: ${toolLabel} is already running (pid ${r.pid ?? 'unknown'}, started ${formatDurationMs(r.elapsedMs)} ago). Wait for it to finish or inspect background_job(action: "list"), or pass force: true.]\n\nPartial output so far:\n`;
      const text = formatWrappedCommandOutput(prefix, r.output, maxOut, '(no output yet)', redactSecrets);
      return { text, meta: { ...metaExtra, coalesced: true, detached: true, jobId: r.jobId, pid: r.pid } };
    }
    if (r.coalesced && r.cached) {
      const prefix = `[Deduplicated: ${toolLabel} finished ${r.ageMs}ms ago; pass force: true to re-run.]\nExit code: ${r.exitCode}\n\n`;
      const text = formatWrappedCommandOutput(prefix, r.output, maxOut, '(no output)', redactSecrets);
      return {
        text,
        meta: { ...metaExtra, coalesced: true, cached: true, exitCode: r.exitCode },
        isError: r.exitCode !== 0,
        error: r.exitCode !== 0 ? text : ''
      };
    }
    if (r.detached) {
      const prefix = `${warnPrefix}${toolLabel} is still running after ${effDetach} ms — detached to background job ${r.jobId} (pid ${r.pid}).\nUse background_job(action: "status", id: "${r.jobId}") to check progress or action: "stop" to terminate it.\n\nPartial output so far:\n`;
      const text = formatWrappedCommandOutput(prefix, r.output, maxOut, '(no output yet)', redactSecrets);
      return {
        text,
        meta: { ...metaExtra, detached: true, jobId: r.jobId, pid: r.pid }
      };
    }
    const text = formatWrappedCommandOutput(`${warnPrefix}Exit code: ${r.exitCode}\n\n`, r.output, maxOut, '(no output)', redactSecrets);
    return {
      text,
      meta: { ...metaExtra, exitCode: r.exitCode },
      isError: r.exitCode !== 0,
      error: r.exitCode !== 0 ? text : ''
    };
  }

  function validateToolInvocation(name, toolArgs, authCtx = null, opts = {}) {
    const argFieldPrefix = opts.argFieldPrefix || 'arguments';
    if (opts.disallowBatch && (name === 'batch' || name === 'read_batch')) {
      throw new Error('Nested batch calls are not allowed');
    }
    const tool = TOOLS.find(t => t.name === name);
    if (!tool) throw new Error(`Unknown tool: ${name}`);
    if (authCtx && authCtx.scopes && !isToolAllowedByScope(tool, authCtx.scopes)) {
      const reqScope = requiredScopeForTool(tool);
      throw new ScopeError(
        reqScope,
        `Insufficient OAuth scope for tool "${name}" (requires "${reqScope}", token has "${authCtx.scope || 'none'}")`
      );
    }
    const { profile, effReadOnly, effDisableShell } = getEffectivePolicy();
    const profileBlockReason = isToolBlockedByProfile(tool, profile);
    if (profileBlockReason) {
      const execAlt = name === 'execute_command' ? permittedProfileExecTools(profile) : [];
      const hint = execAlt.length ? ` Use ${execAlt.join(', ')} instead.` : '';
      throw new Error(`Tool "${name}" is not enabled in the active profile "${profile.name}".${hint}`);
    }
    if (getDisabledTools().has(name)) throw new Error(`Tool "${name}" is currently disabled in the Easy MCP dashboard`);
    if (name === 'set_project' && !isSkipJail()) throw new Error('set_project is disabled while the folder jail is on; switch projects in the Easy MCP dashboard');
    if (effReadOnly && (tool.write || tool.shell || tool.preset || tool.profileExec)) {
      if (profile.readOnlyOverride === 'force_read_only' && !isReadOnly()) {
        throw new Error(`Active profile "${profile.name}" enforces Read-Only mode (file writes and command execution are blocked)`);
      }
      throw new Error('Server is read-only (file writes and command execution are blocked)');
    }
    if (effDisableShell && tool.shell) {
      if (profile.shellPolicy === 'disabled') {
        const execAlt = permittedProfileExecTools(profile);
        const hint = execAlt.length ? ` Use ${execAlt.join(', ')} instead.` : '';
        throw new Error(`Tool "${name}" is disabled by the active profile "${profile.name}".${hint}`);
      }
      throw new Error('Shell is off (the default). If you need to run tests or a build, ask the user to turn on Shell in the Easy MCP dashboard.');
    }
    const normalizedArgs = toolArgs === undefined ? {} : toolArgs;
    validateSchemaValue(normalizedArgs, tool.inputSchema, argFieldPrefix);
    if (name === 'background_job') {
      const act = normalizedArgs.action;
      if ((act === 'start' || act === 'stop') && authCtx && authCtx.scopes && !scopeAllowsShell(authCtx.scopes)) {
        throw new ScopeError(
          'mcp:shell',
          `Insufficient OAuth scope for tool "background_job" action "${act}" (requires "mcp:shell", token has "${authCtx.scope || 'none'}")`
        );
      }
      if ((act === 'start' || act === 'stop') && effReadOnly) {
        if (profile.readOnlyOverride === 'force_read_only' && !isReadOnly()) {
          throw new Error(`Active profile "${profile.name}" enforces Read-Only mode (file writes and command execution are blocked)`);
        }
        throw new Error('Server is read-only (file writes and command execution are blocked)');
      }
      if (act === 'start' && effDisableShell) {
        if (profile.shellPolicy === 'disabled') {
          const execAlt = permittedProfileExecTools(profile);
          const hint = execAlt.length ? ` Use ${execAlt.join(', ')} instead.` : '';
          throw new Error(`Tool "background_job" action "start" is disabled by the active profile "${profile.name}".${hint}`);
        }
        throw new Error('Shell is off (the default). If you need to run tests or a build, ask the user to turn on Shell in the Easy MCP dashboard.');
      }
    }
    return { tool, normalizedArgs };
  }

  async function runSingleToolCore(tool, normalizedArgs, subCtx, projectRoot, canonicalRoot) {
    const raw = await tool.run(normalizedArgs, subCtx);
    if (tool.write || tool.name === 'set_project') {
      clearCommandDedupCache();
    }
    const isRich = raw && typeof raw === 'object' && typeof raw.text === 'string';
    const text = isRich ? raw.text : String(raw);
    const meta = isRich ? (raw.meta || null) : null;
    const isError = !!(isRich && raw.isError);
    const error = isError ? redactProjectRoot(raw.error || text, projectRoot, canonicalRoot) : '';
    return { text, meta, isError, error };
  }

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

  function hasDetachableToolsActive(profile, presetNames, disabledTools) {
    if (presetNames.length > 0) {
      const presetTool = TOOLS.find(x => x.name === 'run_preset');
      if (presetTool && !isToolBlockedByProfile(presetTool, profile) && !disabledTools.has('run_preset')) {
        return true;
      }
    }
    return TOOLS.some(x => x.profileExec && !isToolBlockedByProfile(x, profile) && !disabledTools.has(x.name));
  }

  function isToolVisibleInProfile(t, { profile, effReadOnly, effDisableShell, disabledTools, skipJail, presetNames, scopes }) {
    if (isToolBlockedByProfile(t, profile)) return false;
    if (!skipJail && t.name === 'set_project') return false;
    if (effReadOnly && (t.write || t.shell || t.preset || t.profileExec)) return false;
    if (effDisableShell && t.shell) return false;
    const hasDetachable = hasDetachableToolsActive(profile, presetNames, disabledTools);
    if (t.name === 'background_job' && (effReadOnly ? jobs.size === 0 : (effDisableShell && jobs.size === 0 && !hasDetachable))) return false;
    if (t.name === 'run_preset' && presetNames.length === 0) return false;
    if (disabledTools.has(t.name)) return false;
    if (scopes && !isToolAllowedByScope(t, scopes)) return false;
    return true;
  }

  function getToolVisibility(t) {
    const { profile, effReadOnly, effDisableShell } = getEffectivePolicy();
    const profileReason = isToolBlockedByProfile(t, profile);
    const profileShellBlocked = !profileReason && profile.shellPolicy === 'disabled' && !!t.shell;
    const profileReadOnlyBlocked = !profileReason && profile.readOnlyOverride === 'force_read_only' && !!(t.write || t.shell || t.preset || t.profileExec);
    const profileBlocked = !!(profileReason || profileShellBlocked || profileReadOnlyBlocked);
    const skipJail = isSkipJail();
    const presetNames = Object.keys(loadPresets());
    const disabledTools = getDisabledTools();
    const hasDetachable = hasDetachableToolsActive(profile, presetNames, disabledTools);
    const policyHidden = !profileBlocked && (
      (!skipJail && t.name === 'set_project') ||
      (effReadOnly && !!(t.write || t.shell || t.preset || t.profileExec)) ||
      (effDisableShell && !!t.shell) ||
      (t.name === 'background_job' && (effReadOnly ? jobs.size === 0 : (effDisableShell && jobs.size === 0 && !hasDetachable))) ||
      (t.name === 'run_preset' && presetNames.length === 0)
    );
    return {
      profileBlocked,
      profileBlockReason: profileReason || (profileShellBlocked ? 'profile_shell_disabled' : (profileReadOnlyBlocked ? 'profile_read_only' : null)),
      policyHidden,
      effReadOnly,
      effDisableShell
    };
  }

  function toolList(authCtx = null) {
    const presetNames = Object.keys(loadPresets());
    const disabledTools = getDisabledTools();
    const skipJail = isSkipJail();
    const { profile, effReadOnly, effDisableShell } = getEffectivePolicy();
    const scopes = authCtx && authCtx.scopes ? authCtx.scopes : null;
    return TOOLS.filter(t => isToolVisibleInProfile(t, {
      profile,
      effReadOnly,
      effDisableShell,
      disabledTools,
      skipJail,
      presetNames,
      scopes
    })).map(t => ({
      name: t.name,
      title: FRIENDLY_TOOL_NAMES[t.name] || t.name,
      description: t.name === 'run_preset'
        ? `${t.description} Available presets: ${presetNames.join(', ')}.`
        : t.description,
      inputSchema: t.inputSchema,
      annotations: READ_ONLY_TOOLS.has(t.name)
        ? { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: t.name === 'fetch_url' }
        : {
            readOnlyHint: false,
            destructiveHint: DESTRUCTIVE_TOOLS.has(t.name),
            idempotentHint: IDEMPOTENT_TOOLS.has(t.name),
            openWorldHint: false
          }
    }));
  }

  async function callToolDetailed(name, toolArgs, sessionId, source, userAgent, authCtx = null, opts = {}) {
    const t0 = Date.now();
    const id = nextCallId();
    const ts = new Date().toISOString();
    let argsFull = '';
    try { argsFull = JSON.stringify(toolArgs ?? {}).slice(0, 20000); } catch { argsFull = String(toolArgs).slice(0, 20000); }
    const argsPreview = argsFull.slice(0, 400);
    const liveEntry = {
      id,
      ts,
      startedAt: t0,
      tool: String(name || '(unknown)'),
      summary: formatCallSummary(name, toolArgs, null),
      args: argsPreview,
      argsFull,
      liveLog: '',
      detachedJobId: null,
      totalSteps: null,
      liveSteps: null,
      sessionId: sessionId ? String(sessionId).slice(0, 8) : '',
      source: source || 'MCP',
      ua: String(userAgent || '').slice(0, 200)
    };
    onCallStarted(liveEntry);
    const projectRoot = getProjectRoot();
    const canonicalRoot = pathGuard.realpathOrAncestor(projectRoot);
    try {
      const { tool, normalizedArgs } = validateToolInvocation(name, toolArgs, authCtx, { argFieldPrefix: 'arguments' });
      const allowShellScope = !authCtx || !authCtx.scopes || scopeAllowsShell(authCtx.scopes);
      const MAX_LIVE_LOG_CHARS = 100000;
      const appendLiveOutput = (chunk) => {
        if (!chunk) return;
        const s = String(chunk);
        if (!s) return;
        liveEntry.liveLog += s;
        if (liveEntry.liveLog.length > MAX_LIVE_LOG_CHARS) {
          liveEntry.liveLog = liveEntry.liveLog.slice(-MAX_LIVE_LOG_CHARS);
        }
      };
      const onDetachedJob = (jobId) => {
        if (jobId) liveEntry.detachedJobId = jobId;
      };
      const onBatchProgress = (info) => {
        if (!info || typeof info !== 'object') return;
        if (info.totalSteps != null) liveEntry.totalSteps = info.totalSteps;
        if (Array.isArray(info.liveSteps)) liveEntry.liveSteps = info.liveSteps;
        if (typeof onBatchProgressHook === 'function') {
          try { onBatchProgressHook(liveEntry); } catch {}
        }
      };
      const ctx = {
        callId: id,
        sessionId: sessionId || '',
        authCtx,
        signal: opts?.signal || null,
        allowShellScope,
        appendLiveOutput,
        onDetachedJob,
        onBatchProgress,
        recordSnapshot: (entries, unavailableReason) => snapshots.recordCallSnapshot(id, name, entries, unavailableReason)
      };
      const { text, meta, isError, error } = await runSingleToolCore(tool, normalizedArgs, ctx, projectRoot, canonicalRoot);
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

  // -------------------------------------------------------------------------
  // MCP Prompts & Resources (read-only workspace orientation & shortcuts)
  // -------------------------------------------------------------------------
  const PROMPTS = [
    {
      name: 'review-diff',
      title: 'Review Uncommitted Diff',
      description: 'Inspect current git changes for bugs, regressions, security issues, and missing tests.',
      arguments: [
        { name: 'focus', description: 'Optional focus area (e.g. security, performance, error-handling).', required: false }
      ]
    },
    {
      name: 'project-tour',
      title: 'Explain Architecture',
      description: 'Orient in the active workspace and summarize its structure, entry points, and conventions.',
      arguments: []
    },
    {
      name: 'run-and-fix',
      title: 'Run Tests & Fix Failures',
      description: 'Run the project test suite using the active profile\'s test runner (dotnet_test, cargo_test, node_test, python_test, allowlisted CLI execute, run_preset, or execute_command) and fix any failures.',
      arguments: [
        { name: 'preset', description: 'Optional preset name to run (defaults to the first test preset if configured).', required: false }
      ]
    },
    {
      name: 'find-bugs',
      title: 'Audit File or Folder for Bugs',
      description: 'Perform a targeted code review of a specific file or subdirectory.',
      arguments: [
        { name: 'path', description: 'Relative path to the file or directory to audit.', required: true }
      ]
    }
  ];

  function listPrompts() {
    return PROMPTS.map(p => ({ ...p }));
  }

  async function getPrompt(name, promptArgs = {}) {
    const a = (promptArgs && typeof promptArgs === 'object') ? promptArgs : {};
    const projectRoot = getProjectRoot();
    const presets = Object.keys(loadPresets());
    if (name === 'review-diff') {
      const focus = typeof a.focus === 'string' && a.focus.trim() ? ` Pay special attention to: ${a.focus.trim()}.` : '';
      return {
        description: 'Review uncommitted git changes in the active workspace.',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `Review the current uncommitted changes in "${projectRoot}". Start by calling git(action: "status") and git(action: "diff") (and git(action: "diff", staged: true) if staged changes exist). Read surrounding context with read_file where needed, then list concrete bugs, security issues, edge cases, and missing tests.${focus}`
            }
          }
        ]
      };
    }
    if (name === 'project-tour') {
      return {
        description: 'Summarize workspace architecture, stack, and key entry points.',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `Give a concise technical tour of "${projectRoot}". Call project_summary first, then use file_outline and targeted read_file slices on the main entry points and manifests to explain the architecture, data flow, and how to build/test the project.`
            }
          }
        ]
      };
    }
    if (name === 'run-and-fix') {
      const activeProfile = resolveActiveProfile();
      const chosen = (typeof a.preset === 'string' && a.preset.trim())
        ? a.preset.trim()
        : (presets.find(p => /test/i.test(p)) || '');
      let runnerHint;
      if (activeProfile.kind === 'csharp') {
        runnerHint = 'Run the test suite with dotnet_test (and run dotnet_build if compilation fails).';
      } else if (activeProfile.kind === 'rust') {
        runnerHint = 'Run the test suite with cargo_test (and run cargo_check or cargo_lint if compilation or lints fail).';
      } else if (activeProfile.kind === 'node') {
        runnerHint = 'Run the test suite with node_test (or node_script for package.json test scripts, and node_typecheck for TypeScript checks).';
      } else if (activeProfile.kind === 'python') {
        runnerHint = 'Run the test suite with python_test (and run python_lint or python_typecheck as needed).';
      } else if (activeProfile.kind === 'cli_restricted') {
        runnerHint = chosen
          ? `Call available_paths to inspect the allowlisted CLI tools and run tests via execute (or run the "${chosen}" preset via run_preset(name: "${chosen}")).`
          : 'Call available_paths to inspect the allowlisted CLI tools and run the project test suite via execute (or run_preset if a test preset is configured).';
      } else {
        runnerHint = chosen
          ? `Run the "${chosen}" preset via run_preset(name: "${chosen}").`
          : (presets.length
            ? `Available presets: ${presets.join(', ')}. Use run_preset if one runs tests, otherwise use execute_command if Shell is enabled.`
            : 'Use execute_command to run the test suite (or ask the user to enable Shell / add a test preset if Shell is off).');
      }
      return {
        description: 'Run tests and iteratively fix failures.',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `${runnerHint} Inspect any failing tests, read the relevant source files with read_file, apply minimal fixes with edit_file, and re-run until the test suite passes.`
            }
          }
        ]
      };
    }
    if (name === 'find-bugs') {
      const target = typeof a.path === 'string' ? a.path.trim() : '';
      if (!target) throw new Error('Missing required prompt argument: path');
      return {
        description: `Audit ${target} for bugs and edge cases.`,
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `Audit "${target}" in the active workspace for correctness bugs, security issues, race conditions, and unhandled edge cases. Start with file_outline or list_directory on "${target}", read the implementation in slices, and report concrete findings with exact line numbers and proposed fixes.`
            }
          }
        ]
      };
    }
    throw new Error(`Unknown prompt: ${name}`);
  }

  const RESOURCE_DOC_CANDIDATES = [
    'README.md', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod',
    'Makefile', 'CMakeLists.txt', 'pom.xml', 'build.gradle', 'build.gradle.kts',
    'tsconfig.json', 'CHANGELOG.md'
  ];

  function mimeTypeForPath(rel) {
    const ext = path.extname(String(rel || '')).toLowerCase();
    if (ext === '.md' || ext === '.mdx') return 'text/markdown';
    if (ext === '.json') return 'application/json';
    if (ext === '.html' || ext === '.htm') return 'text/html';
    if (ext === '.css') return 'text/css';
    if (ext === '.xml' || ext === '.csproj' || ext === '.fsproj') return 'application/xml';
    if (ext === '.yml' || ext === '.yaml') return 'application/yaml';
    return 'text/plain';
  }

  async function listResources() {
    const projectRoot = getProjectRoot();
    const protectSecrets = isProtectSecrets();
    const items = [
      {
        uri: 'easymcp://workspace/summary',
        name: 'Workspace Summary',
        description: 'Live overview of the active project: path, file counts, manifests, 2-level tree, and git status.',
        mimeType: 'text/plain'
      }
    ];
    for (const rel of RESOURCE_DOC_CANDIDATES) {
      const abs = path.join(projectRoot, rel);
      if (protectSecrets && (isSensitiveRelPath(rel) || pathGuard.isSensitivePath(abs))) continue;
      if (await isRegularFileAsync(abs)) {
        items.push({
          uri: `easymcp://workspace/file/${encodeURIComponent(rel).replace(/%2F/g, '/')}`,
          name: rel,
          description: `Project file ${rel}`,
          mimeType: mimeTypeForPath(rel)
        });
      }
    }
    try {
      const entries = await fs.promises.readdir(projectRoot, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isFile()) continue;
        if (!/\.(sln|csproj|fsproj)$/i.test(e.name)) continue;
        const abs = path.join(projectRoot, e.name);
        if (protectSecrets && (isSensitiveRelPath(e.name) || pathGuard.isSensitivePath(abs))) continue;
        items.push({
          uri: `easymcp://workspace/file/${encodeURIComponent(e.name)}`,
          name: e.name,
          description: `.NET project/solution file ${e.name}`,
          mimeType: mimeTypeForPath(e.name)
        });
      }
    } catch {}
    return items;
  }

  function listResourceTemplates() {
    return [
      {
        uriTemplate: 'easymcp://workspace/file/{path}',
        name: 'Workspace File',
        description: 'Read any non-sensitive UTF-8 text file inside the active project folder (capped at 60 KB).',
        mimeType: 'text/plain'
      }
    ];
  }

  async function readResource(uri) {
    const rawUri = String(uri || '').trim();
    if (rawUri === 'easymcp://workspace/summary') {
      const summaryTool = TOOLS.find(t => t.name === 'project_summary');
      const res = await summaryTool.run({}, {});
      return {
        contents: [
          { uri: rawUri, mimeType: 'text/plain', text: res.text }
        ]
      };
    }
    const prefix = 'easymcp://workspace/file/';
    if (rawUri.startsWith(prefix)) {
      let relReq;
      try { relReq = decodeURIComponent(rawUri.slice(prefix.length)); }
      catch { throw new Error('Invalid resource URI encoding'); }
      if (!relReq.trim()) throw new Error('Resource file path is empty');
      const abs = pathGuard.resolveInProject(relReq);
      pathGuard.assertNotSensitive(abs);
      const rel = pathGuard.relOf(abs);
      let text;
      try {
        text = await readTextFileAsync(abs, 512 * 1024);
      } catch (err) {
        throw wrapFsErr(err, rel);
      }
      if (text.length > 60000) {
        const resMarker = '\n\n[truncated at 60,000 chars — use read_file with start_line/end_line for full access]';
        text = safePrefix(text, 60000 - resMarker.length) + resMarker;
      }
      return {
        contents: [
          { uri: rawUri, mimeType: mimeTypeForPath(rel), text }
        ]
      };
    }
    throw new Error(`Resource not found: ${rawUri}`);
  }

  function getJobLog(id) {
    const job = jobs.get(String(id || ''));
    if (!job) return null;
    return {
      id: job.id,
      command: job.command,
      pid: job.pid ?? null,
      status: job.status,
      exitCode: job.exitCode ?? null,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt ?? null,
      log: redactSecrets(stripAnsi(job.log)).slice(-30000)
    };
  }

  const cliRunner = externalCliRunner || createCliRunner({
    getProjectRoot,
    resolveWin32PresetSpawn,
    promoteChildToJob,
    killJob,
    pruneFinishedJobs,
    redactSecrets,
    stripAnsi,
    sliceCommandOutput,
    onLog,
    onReplStateChanged
  });

  return {
    TOOLS,
    jobs,
    cliRunner,
    getJobLog,
    pruneFinishedJobs,
    killJob,
    stopAllJobs,
    resetJobs,
    clearCommandDedupCache,
    runPresetDirect: runPresetArgv,
    buildDotnetArgv,
    resolveDotnetTarget,
    buildCargoArgv,
    buildNodeArgv,
    buildPythonArgv,
    getToolVisibility,
    getEffectivePolicy,
    toolSummaryOf,
    toolParamsOf,
    toolList,
    listPrompts,
    getPrompt,
    listResources,
    listResourceTemplates,
    readResource,
    callTool,
    callToolDetailed
  };
}

module.exports = {
  MIN_DETACH_AFTER_MS,
  MAX_DETACH_AFTER_MS,
  DEFAULT_DETACH_AFTER_MS,
  clampDetachAfterMs,
  SHELL_EXEC_TOOLS,
  PROFILE_EXEC_TOOLS,
  SHELL_READ_TOOLS,
  READ_ONLY_TOOLS,
  TOOL_CATEGORIES,
  FRIENDLY_TOOL_NAMES,
  TOOL_SUMMARIES,
  countLineDiff,
  stripAnsi,
  sliceCommandOutput,
  findClosestRegion,
  validateSchemaValue,
  isToolAllowedByScope,
  requiredScopeForTool,
  findSensitiveGitPaths,
  redactSensitiveDiffOutput,
  formatCallSummary,
  createToolRegistry
};
