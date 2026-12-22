'use strict';

function formatBytesShort(n) {
  const b = Number(n) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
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
      const formatted = `L${lineNum}: ${safePrefix(rawLine.trimEnd(), 400)}`;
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

function escapeRegExpStr(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function redactProjectRoot(msg, projectRoot, canonicalRoot, extraRoots = []) {
  let out = String(msg ?? '');
  const replacements = [];
  const seen = new Set();
  const addEntry = (rawRoot, bareRepl, sepRepl) => {
    if (!rawRoot) return;
    const base = String(rawRoot);
    const variants = [base, base.replace(/\\/g, '/'), base.replace(/\//g, '\\')];
    for (const v of variants) {
      if (!v) continue;
      const key = process.platform === 'win32' ? v.toLowerCase() : v;
      if (seen.has(key)) continue;
      seen.add(key);
      replacements.push({ root: v, bareRepl, sepRepl });
    }
  };
  if (Array.isArray(extraRoots)) {
    for (const er of extraRoots) {
      if (!er || typeof er !== 'object') continue;
      const alias = String(er.alias || '').trim();
      if (!alias) continue;
      const bare = '@' + alias;
      const sep = '@' + alias + '/';
      if (er.canonicalPath) addEntry(er.canonicalPath, bare, sep);
      if (er.path) addEntry(er.path, bare, sep);
    }
  }
  addEntry(canonicalRoot, '.', '');
  addEntry(projectRoot, '.', '');
  replacements.sort((a, b) => b.root.length - a.root.length);
  const flags = process.platform === 'win32' ? 'gi' : 'g';
  for (const { root: r, bareRepl, sepRepl } of replacements) {
    const withSepRe = new RegExp(escapeRegExpStr(r) + '[\\\\/]+', flags);
    out = out.replace(withSepRe, sepRepl);
    const bareRe = new RegExp(escapeRegExpStr(r), flags);
    out = out.replace(bareRe, bareRepl);
  }
  return out;
}

function sanitizeFsError(err, relLabel, projectRoot, canonicalRoot, extraRoots = []) {
  const code = err && err.code;
  const label = relLabel || '.';
  if (code === 'ENOENT') return `Not found: ${label}`;
  if (code === 'EISDIR') return `Path is a directory, not a file: ${label}`;
  if (code === 'ENOTDIR') return `Not a directory: ${label}`;
  if (code === 'EEXIST') return `Already exists: ${label}`;
  if (code === 'EACCES' || code === 'EPERM') return `Permission denied: ${label}`;
  return redactProjectRoot(err && err.message ? err.message : String(err), projectRoot, canonicalRoot, extraRoots);
}

function allocateWaterFillingBudget(items, totalBudget, getDesiredLength, applyWithShare = null) {
  const n = Array.isArray(items) ? items.length : 0;
  const usedByIndex = new Array(n).fill(0);
  if (n === 0) return usedByIndex;
  let remBudget = Math.max(0, Math.floor(Number(totalBudget) || 0));
  const order = items.map((item, idx) => ({
    item,
    idx,
    desired: Math.max(0, Math.floor(Number(getDesiredLength(item, idx)) || 0))
  }));
  order.sort((a, b) => a.desired - b.desired);
  for (let i = 0; i < n; i++) {
    const share = Math.max(0, Math.floor(remBudget / (n - i)));
    const used = typeof applyWithShare === 'function'
      ? Math.max(0, Math.floor(Number(applyWithShare(order[i].item, share, order[i].idx)) || 0))
      : Math.min(order[i].desired, share);
    usedByIndex[order[i].idx] = used;
    remBudget = Math.max(0, remBudget - used);
  }
  return usedByIndex;
}

module.exports = {
  formatBytesShort,
  stripAnsi,
  safePrefix,
  safeSuffix,
  formatWrappedCommandOutput,
  DIAGNOSTIC_LINE_PATTERNS,
  isDiagnosticLine,
  sliceCommandOutput,
  escapeRegExpStr,
  redactProjectRoot,
  sanitizeFsError,
  allocateWaterFillingBudget
};
