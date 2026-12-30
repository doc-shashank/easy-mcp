'use strict';

const fs = require('fs');
const { codedError } = require('../../security');
const {
  MAX_READ_BYTES,
  MAX_READ_FILES_BATCH,
  MAX_READ_FILES_TOTAL_BYTES,
  canonPathKey,
  bufferToUtf8Text,
  readTextFileAsync,
  extractFileOutline,
  findOutlineSymbol
} = require('../shared/fs-helpers');
const { formatBytesShort, safePrefix, sanitizeFsError, allocateWaterFillingBudget } = require('../shared/output');

function parsePositiveLineNum(v, fallback) {
  if (v === undefined || v === null) return fallback;
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n < 1) {
    throw codedError('VALIDATION_ERROR', 'start_line and end_line must be positive integers');
  }
  return n;
}

/**
 * Pack 1-based line-numbered content (`N|line`) strictly within a character budget.
 */
function formatBudgetedLineSlice({ lines, start, end, maxLines = Infinity, maxChars, buildBlock, buildEmptyTruncated }) {
  const fullBudget = Math.max(0, maxChars - buildBlock([], end, 0, false).length);
  const truncOverhead = buildBlock([], end, 0, true).length;
  const outLines = [];
  let charCount = 0;
  let actualEnd = start - 1;
  let capped = false;

  for (let ln = start; ln <= end; ln++) {
    if (outLines.length >= maxLines) { capped = true; break; }
    const formatted = `${ln}|${lines[ln - 1]}`;
    const nextChars = charCount + (outLines.length ? 1 : 0) + formatted.length;
    if (nextChars > fullBudget) {
      capped = true;
      if (outLines.length === 0) {
        const room = Math.max(0, maxChars - truncOverhead);
        if (room > 0) {
          outLines.push(room > 1 ? safePrefix(formatted, room - 1) + '…' : safePrefix(formatted, room));
          charCount = outLines[0].length;
          actualEnd = ln;
        }
      }
      break;
    }
    outLines.push(formatted);
    charCount = nextChars;
    actualEnd = ln;
  }

  if (!capped) {
    return { block: buildBlock(outLines, actualEnd, charCount, false), actualEnd: Math.max(start, actualEnd), capped: false };
  }

  let block = outLines.length ? buildBlock(outLines, actualEnd, charCount, true) : buildEmptyTruncated();
  while (block.length > maxChars && outLines.length > 1) {
    charCount -= outLines.pop().length + 1;
    actualEnd--;
    block = buildBlock(outLines, actualEnd, charCount, true);
  }
  if (block.length > maxChars && outLines.length === 1) {
    const room = Math.max(0, maxChars - buildBlock([''], actualEnd, 0, true).length);
    outLines[0] = room > 1 ? safePrefix(outLines[0], room - 1) + '…' : safePrefix(outLines[0], room);
    block = buildBlock(outLines, actualEnd, outLines[0].length, true);
  }
  if (block.length > maxChars) block = safePrefix(block, maxChars);
  return { block, actualEnd: Math.max(start, actualEnd), capped: true };
}

async function loadCachedTextFile(abs, rel, fileCache, state, { checkCumulative = false, rawPath = rel } = {}, deps) {
  const key = canonPathKey(abs);
  const existing = fileCache.get(key);
  if (existing) return existing;

  let text;
  let size = 0;
  try {
    const st = await fs.promises.stat(abs);
    if (st.isDirectory()) {
      const err = new Error('Path is a directory, not a file');
      err.code = 'EISDIR';
      throw err;
    }
    if (st.size > MAX_READ_BYTES) {
      throw codedError('FILE_TOO_LARGE', `File too large to read as text (${(st.size / 1048576).toFixed(1)} MB, limit 10 MB). Use search_files to locate specific lines.`);
    }
    if (checkCumulative && state.totalBytes + st.size > MAX_READ_FILES_TOTAL_BYTES) {
      throw new Error(`Cumulative read_files size limit (${MAX_READ_FILES_TOTAL_BYTES / 1048576} MB) exceeded`);
    }
    text = bufferToUtf8Text(await fs.promises.readFile(abs));
    size = st.size;
  } catch (err) {
    if (!checkCumulative) {
      if (err && err.code === 'ENOENT') {
        throw new Error(`Not found: ${rawPath}.${await deps.fs.suggestNearbyFilesAsync(abs)}`);
      }
      throw deps.fs.wrapFsErr(err, rel);
    }
    throw err;
  }

  state.totalBytes += size;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const cached = { rel, abs, rawText: text, lines, total: lines.length };
  fileCache.set(key, cached);
  return cached;
}

function resolveSliceBounds(cached, item) {
  let effStart = item.start_line;
  let effEnd = item.end_line;
  let matchedSymbol = '';

  if (item.symbol !== undefined && String(item.symbol).trim() !== '') {
    if (effStart != null || effEnd != null) {
      throw codedError('VALIDATION_ERROR', 'symbol cannot be combined with start_line or end_line');
    }
    const { match, candidates } = findOutlineSymbol(cached.rawText, cached.abs, item.symbol);
    if (!match) {
      const hint = candidates.length ? ` Available symbols: ${candidates.join(', ')}` : '';
      throw codedError('SYMBOL_NOT_FOUND', `Symbol "${String(item.symbol).trim()}" not found in ${cached.rel}.${hint}`);
    }
    matchedSymbol = match.name;
    effStart = match.startLine;
    effEnd = match.endLine;
  }

  const ranged = effStart != null || effEnd != null;
  const hasExplicitEnd = effEnd != null;
  const start = parsePositiveLineNum(effStart, 1);
  const rawEnd = effEnd != null ? parsePositiveLineNum(effEnd, cached.total) : cached.total;
  if (effEnd != null && rawEnd < start) {
    throw codedError('VALIDATION_ERROR', 'end_line must be >= start_line');
  }
  const pastEof = start > cached.total;
  const end = pastEof ? start : Math.min(cached.total, rawEnd);
  return { start, end, ranged, hasExplicitEnd, pastEof, matchedSymbol };
}

function normalizeReadItems({ path: topPath, start_line, end_line, symbol, paths, ranges }) {
  const hasTopPath = topPath !== undefined;
  const hasPaths = paths !== undefined;
  const hasRanges = ranges !== undefined;
  const hasSingleRange = start_line !== undefined || end_line !== undefined;
  const hasSymbol = symbol !== undefined && String(symbol).trim() !== '';

  if (hasTopPath && (typeof topPath !== 'string' || !topPath.trim())) {
    throw codedError('VALIDATION_ERROR', 'path must be a non-empty string');
  }
  if (hasPaths && (hasTopPath || hasRanges)) {
    throw codedError('VALIDATION_ERROR', 'paths cannot be combined with path or ranges');
  }
  if (hasRanges && (hasSingleRange || hasSymbol)) {
    throw codedError('VALIDATION_ERROR', 'ranges cannot be combined with start_line, end_line, or symbol');
  }
  if (hasSymbol && hasSingleRange) {
    throw codedError('VALIDATION_ERROR', 'symbol cannot be combined with start_line or end_line');
  }
  if (!hasTopPath && !hasPaths && !hasRanges) {
    throw codedError('VALIDATION_ERROR', 'Provide path, paths, or ranges');
  }

  const isSingle = hasTopPath && !hasRanges;
  const items = [];
  if (isSingle) {
    items.push({ path: topPath, start_line, end_line, symbol });
  } else if (hasRanges) {
    if (!Array.isArray(ranges) || ranges.length === 0) {
      throw codedError('VALIDATION_ERROR', 'ranges must be a non-empty array');
    }
    for (const r of ranges) {
      const itemPath = r && r.path !== undefined ? r.path : topPath;
      if (!r || typeof itemPath !== 'string' || !itemPath.trim()) {
        throw codedError('VALIDATION_ERROR', 'Each entry in ranges must have a non-empty string path (or set top-level path)');
      }
      items.push({ path: itemPath, start_line: r.start_line, end_line: r.end_line, symbol: r.symbol });
    }
  } else {
    if (!Array.isArray(paths) || paths.length === 0) {
      throw codedError('VALIDATION_ERROR', 'paths must be a non-empty array');
    }
    for (const p of paths) {
      if (typeof p !== 'string' || !p.trim()) {
        throw codedError('VALIDATION_ERROR', 'Each entry in paths must be a non-empty string');
      }
      items.push({ path: p, start_line, end_line, symbol });
    }
  }
  if (items.length > MAX_READ_FILES_BATCH) {
    throw codedError('VALIDATION_ERROR', `Too many files in read_files (limit ${MAX_READ_FILES_BATCH} per call)`);
  }
  return { items, isSingle };
}

function extractReadSummaryItems(a, m) {
  if (Array.isArray(m.files) && m.files.length) return m.files;
  if (Array.isArray(m.paths) && m.paths.length) return m.paths.map(p => ({ path: p }));
  if (Array.isArray(a.ranges)) {
    return a.ranges
      .map(r => ({
        path: r?.path || a.path,
        startLine: r?.start_line,
        endLine: r?.end_line,
        ranged: r?.start_line != null || r?.end_line != null || r?.symbol != null
      }))
      .filter(x => x.path);
  }
  if (Array.isArray(a.paths)) return a.paths.map(p => ({ path: p }));
  if (a.path) {
    return [{
      path: a.path,
      startLine: m.startLine ?? a.start_line,
      endLine: m.endLine ?? a.end_line,
      ranged: !!(m.ranged || a.start_line != null || a.end_line != null || a.symbol != null)
    }];
  }
  return [];
}

const tools = [
  {
    name: 'read_files',
    friendlyName: 'Read Files',
    summary: 'Read one or more UTF-8 text files, line ranges, or symbols.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    formatSummary(a, m, { fileNameOf }) {
      const items = extractReadSummaryItems(a, m);
      if (items.length === 1) {
        const it = items[0];
        const p = fileNameOf(it.path || '(unknown)');
        const ranged = it.ranged !== false && (it.ranged === true || it.startLine != null || it.endLine != null);
        if (ranged && (it.startLine != null || it.endLine != null)) {
          const s = it.startLine ?? 1;
          const e = it.endLine ?? m.totalLines ?? 'end';
          return `Read ${p} #${s} - #${e}`;
        }
        return `Read ${p}`;
      }
      const parts = items.slice(0, 3).map(it => {
        const ranged = it.ranged !== false && (it.ranged === true || it.startLine != null || it.endLine != null);
        return fileNameOf(it.path) + (ranged && it.startLine != null && it.endLine != null ? ` #${it.startLine} - #${it.endLine}` : '');
      });
      const more = items.length > 3 ? `, +${items.length - 3} more` : '';
      return `Read ${items.length} file${items.length === 1 ? '' : 's'}${parts.length ? ' : ' + parts.join(', ') + more : ''}`;
    },
    category: 'File Read',
    description: 'Read one or more UTF-8 text files from the project folder in compact N|line format. Pass path (with optional start_line/end_line or symbol) for a single file (soft-capped at 350 lines / 25 KB full, 1,000 lines / 60 KB ranged), paths: [string] (up to 20 whole files), or ranges: [{ path?, start_line?, end_line?, symbol? }] (up to 20 targeted slices; top-level path acts as default for slices that omit path; fairly budgeted up to 60 KB total).',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          minLength: 1,
          description: 'Relative path to a single file to read, or default file path for ranges entries that omit path.'
        },
        start_line: {
          type: 'number',
          description: 'Optional 1-based starting line number (inclusive) when reading a single file via path.'
        },
        end_line: {
          type: 'number',
          description: 'Optional 1-based ending line number (inclusive; must be >= start_line) when reading a single file via path.'
        },
        symbol: {
          type: 'string',
          minLength: 1,
          description: 'Optional symbol name (function, class, method, heading) resolved via file_outline when reading a single file via path. Cannot be combined with start_line/end_line/paths/ranges.'
        },
        paths: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_READ_FILES_BATCH,
          items: { type: 'string', minLength: 1 },
          description: 'List of relative file paths to read in full (up to 20; mutually exclusive with path and ranges).'
        },
        ranges: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_READ_FILES_BATCH,
          description: 'List of targeted file slices to read (up to 20; mutually exclusive with paths, start_line, end_line, symbol).',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', minLength: 1, description: 'Relative file path inside the project (optional when top-level path is set).' },
              start_line: { type: 'number', description: 'Optional 1-based start line (inclusive).' },
              end_line: { type: 'number', description: 'Optional 1-based end line (inclusive).' },
              symbol: { type: 'string', minLength: 1, description: 'Optional symbol name resolved via file_outline (cannot be combined with start_line/end_line).' }
            }
          }
        }
      }
    },
    async run(args, _ctx, deps) {
      const { items, isSingle } = normalizeReadItems(args);
      const fileCache = new Map();
      const state = { totalBytes: 0 };
      const projectRoot = deps.getProjectRoot();
      const canonicalRoot = deps.pathGuard.realpathOrAncestor(projectRoot);
      const readPaths = [];
      const fileMetas = [];
      const entries = [];
      let successCount = 0;
      let failedCount = 0;
      let firstError = '';

      for (const item of items) {
        try {
          const abs = deps.pathGuard.resolveInProject(item.path);
          deps.pathGuard.assertNotSensitive(abs);
          const rel = deps.pathGuard.relOf(abs);
          const cached = await loadCachedTextFile(abs, rel, fileCache, state, { checkCumulative: !isSingle, rawPath: item.path }, deps);
          const { start, end, ranged, hasExplicitEnd, pastEof, matchedSymbol } = resolveSliceBounds(cached, item);

          successCount++;
          readPaths.push(rel);
          const metaObj = { path: rel, startLine: start, endLine: end, ranged, ...(matchedSymbol ? { symbol: matchedSymbol } : {}) };
          fileMetas.push(metaObj);

          if (pastEof) {
            const block = isSingle
              ? `File: ${rel} (${cached.total} lines — requested start_line ${start} is past end of file)`
              : `===== ${rel} (${cached.total} lines — requested start_line ${start} is past end of file) =====`;
            entries.push({ kind: 'fixed', block, fullLen: block.length, total: cached.total, ranged, hasExplicitEnd, matchedSym: matchedSymbol, metaObj });
            continue;
          }

          let bodyLen = 0;
          for (let ln = start; ln <= end; ln++) {
            bodyLen += (ln > start ? 1 : 0) + String(ln).length + 1 + cached.lines[ln - 1].length;
          }
          entries.push({
            kind: 'file',
            rel,
            lines: cached.lines,
            total: cached.total,
            start,
            end,
            ranged,
            hasExplicitEnd,
            matchedSym: matchedSymbol,
            metaObj,
            fullLen: 64 + rel.length + bodyLen,
            block: ''
          });
        } catch (e) {
          if (isSingle) throw e;
          failedCount++;
          const cleanErr = sanitizeFsError(e, item.path, projectRoot, canonicalRoot, deps.fs.getExtraRootsForRedaction());
          if (!firstError) firstError = cleanErr;
          const block = `===== ${item.path} =====\n[error] ${cleanErr}`;
          entries.push({ kind: 'fixed', block, fullLen: block.length });
        }
      }

      const singleEntry = isSingle ? entries[0] : null;
      const useExpandedRangeCap = !!(singleEntry && singleEntry.hasExplicitEnd);
      const totalChars = isSingle ? (useExpandedRangeCap ? 60000 : 25000) : 60000;
      const maxLines = isSingle ? (useExpandedRangeCap ? 1000 : 350) : Infinity;
      const header = (!isSingle && failedCount > 0 && successCount > 0)
        ? `read_files: ${successCount} succeeded, ${failedCount} failed (see [error] entries below)\n\n`
        : '';
      const totalSepLen = entries.length > 1 ? (entries.length - 1) * 2 : 0;
      const initialBudget = Math.max(0, totalChars - header.length - totalSepLen);

      allocateWaterFillingBudget(entries, initialBudget, (e) => e.fullLen, (entry, share) => {
        if (entry.kind === 'fixed') {
          if (entry.block.length > share) entry.block = safePrefix(entry.block, share);
          return entry.block.length;
        }
        const { rel, lines, total, start, end, ranged, matchedSym, metaObj } = entry;
        const symPrefix = matchedSym ? `symbol ${matchedSym}, ` : '';
        const symPart = matchedSym ? `, symbol ${matchedSym}` : '';
        const { block, actualEnd } = formatBudgetedLineSlice({
          lines,
          start,
          end,
          maxLines,
          maxChars: share,
          buildBlock: (outLines, endLn, fileChars, isCapped) => {
            if (isSingle) {
              const hdr = (ranged || isCapped)
                ? `File: ${rel} (${symPrefix}lines ${start}-${endLn} of ${total})`
                : `File: ${rel} (${total} lines)`;
              const ftr = !isCapped
                ? ''
                : (ranged
                  ? `\n\n[Showing lines ${start}-${endLn} of ${total} (capped at ${maxLines} lines / ${(totalChars / 1000).toFixed(0)} KB). Pass start_line=${endLn + 1} to continue.]`
                  : `\n\n[Showing lines ${start}-${endLn} of ${total}. Pass start_line/end_line to read more, or use file_outline / search_files to jump to a specific symbol.]`);
              return `${hdr}\n\n${outLines.join('\n')}${ftr}`;
            }
            const label = (ranged || isCapped) ? ` (lines ${start}-${endLn} of ${total}${symPart})` : ` (${total} lines)`;
            const note = isCapped ? `\n[truncated at ${formatBytesShort(fileChars)} — use read_files with start_line=${endLn + 1}]` : '';
            return `===== ${rel}${label} =====\n${outLines.join('\n')}${note}`;
          },
          buildEmptyTruncated: () => isSingle
            ? `File: ${rel} (${symPrefix}lines ${start}-${start} of ${total})\n\n[truncated — pass start_line=${start} to continue]`
            : `===== ${rel} (lines ${start}-${start} of ${total}${symPart}) =====\n[truncated — use read_files with start_line=${start}]`
        });
        metaObj.endLine = actualEnd;
        entry.block = block;
        return entry.block.length;
      });

      const text = header + entries.map(e => e.block).join('\n\n');
      if (isSingle) {
        const fm = fileMetas[0];
        return {
          text,
          meta: {
            path: fm.path,
            paths: [fm.path],
            files: [fm],
            startLine: fm.startLine,
            endLine: fm.endLine,
            totalLines: singleEntry.total,
            ranged: fm.ranged,
            ...(fm.symbol ? { symbol: fm.symbol } : {})
          }
        };
      }

      const allFailed = failedCount > 0 && successCount === 0;
      return {
        text,
        meta: {
          paths: readPaths.length ? readPaths : items.map(x => String(x.path)),
          files: fileMetas.length ? fileMetas : items.map(x => ({ path: String(x.path), startLine: x.start_line, endLine: x.end_line, ranged: x.start_line != null || x.end_line != null })),
          totalBytes: state.totalBytes,
          hadError: failedCount > 0,
          partialErrors: (failedCount > 0 && successCount > 0) ? failedCount : 0,
          skippedCount: 0
        },
        isError: allFailed,
        error: allFailed ? firstError : ''
      };
    }
  },
  {
    name: 'file_outline',
    friendlyName: 'File Outline',
    summary: 'Extract functions, classes, exports, or headings with line numbers.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    formatSummary(a, m, { fileNameOf }) {
      const p = fileNameOf(m.path || a.path || '(unknown)');
      return `Checked outline of ${p}`;
    },
    category: 'File Read',
    description: 'Extract structural symbols (functions, classes, methods, exports, headings, or top-level JSON/YAML keys) with 1-based line numbers without reading the entire body. Pass optional query to filter symbols by case-insensitive substring. Use batch_read to outline multiple files in parallel.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'Relative path to a source or config file to outline.' },
        query: { type: 'string', minLength: 1, description: 'Optional case-insensitive substring filter applied to extracted symbols before output budgeting.' }
      },
      required: ['path']
    },
    async run({ path: p, query }, _ctx, deps) {
      if (typeof p !== 'string' || !p.trim()) {
        throw codedError('VALIDATION_ERROR', 'path must be a non-empty string');
      }
      const qTrim = query !== undefined ? String(query).trim() : '';
      const qNorm = qTrim.toLowerCase();

      const abs = deps.pathGuard.resolveInProject(p);
      deps.pathGuard.assertNotSensitive(abs);
      const rel = deps.pathGuard.relOf(abs);
      let rawText;
      try {
        rawText = await readTextFileAsync(abs);
      } catch (err) {
        if (err && err.code === 'ENOENT') throw new Error(`Not found: ${p}.${await deps.fs.suggestNearbyFilesAsync(abs)}`);
        throw deps.fs.wrapFsErr(err, rel);
      }

      const noteStr = '\n\n[note: outline capped at 200 symbols / 15 KB]';
      const totalLinesEst = rawText.replace(/\r\n/g, '\n').split('\n').length;
      const qSuffix = qNorm ? `, filter "${qTrim}"` : '';
      const headerEstLen = `Outline: ${rel} (200 symbols, ${totalLinesEst} lines${qSuffix})`.length;
      const bodyBudget = Math.max(0, 15000 - headerEstLen - 2 - noteStr.length);

      let result;
      if (!qNorm) {
        result = extractFileOutline(rawText, abs, bodyBudget);
      } else {
        const full = extractFileOutline(rawText, abs, Infinity);
        const kept = [];
        let chars = 0;
        let truncated = false;
        for (const s of full.symbols) {
          if (!s.toLowerCase().includes(qNorm)) continue;
          const next = chars + (kept.length ? 1 : 0) + s.length;
          if (kept.length >= 200 || next > bodyBudget) { truncated = true; break; }
          kept.push(s);
          chars = next;
        }
        result = { symbols: kept, truncated, totalLines: full.totalLines };
      }

      const { symbols, truncated, totalLines } = result;
      const emptyBody = qNorm ? `(no symbols matching "${qTrim}")` : '(no top-level symbols detected)';
      const header = `Outline: ${rel} (${symbols.length} symbol${symbols.length === 1 ? '' : 's'}, ${totalLines} lines${qSuffix})`;
      return {
        text: `${header}\n\n${symbols.length ? symbols.join('\n') : emptyBody}${truncated ? noteStr : ''}`,
        meta: { path: rel, symbolCount: symbols.length, totalLines, ...(qNorm ? { query: qTrim } : {}) }
      };
    }
  }
];

module.exports = { tools };
