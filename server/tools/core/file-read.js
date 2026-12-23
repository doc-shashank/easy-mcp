'use strict';

const fs = require('fs');
const { codedError } = require('../../security');
const {
  MAX_READ_BYTES,
  MAX_READ_FILES_BATCH,
  MAX_READ_FILES_TOTAL_BYTES,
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
 * Pack 1-based line-numbered content (`N|line`) strictly within a character budget,
 * reserving room for dynamic header/footer builders and shrinking lines cleanly if needed.
 */
function formatBudgetedLineSlice({
  lines,
  start,
  end,
  maxLines = Infinity,
  maxChars,
  buildBlock,
  buildEmptyTruncated
}) {
  const probeOverhead = buildBlock([], end, 0, true).length;
  const lineBudget = Math.max(0, maxChars - probeOverhead);
  const fullHeaderOverhead = buildBlock([], end, 0, false).length;
  const fullBodyBudget = Math.max(0, maxChars - fullHeaderOverhead);

  const outLines = [];
  let charCount = 0;
  let actualEnd = start - 1;
  let capped = false;

  for (let ln = start; ln <= end; ln++) {
    if (outLines.length >= maxLines) {
      capped = true;
      break;
    }
    const formatted = `${ln}|${lines[ln - 1]}`;
    const nextChars = charCount + (outLines.length ? 1 : 0) + formatted.length;
    if (nextChars > fullBodyBudget) {
      capped = true;
      if (outLines.length === 0 && lineBudget > 0) {
        const clipped = lineBudget > 1 ? safePrefix(formatted, lineBudget - 1) + '…' : safePrefix(formatted, lineBudget);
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

  if (!capped) {
    return {
      block: buildBlock(outLines, actualEnd, charCount, false),
      actualEnd: Math.max(start, actualEnd),
      capped: false
    };
  }

  let block = outLines.length > 0
    ? buildBlock(outLines, actualEnd, charCount, true)
    : buildEmptyTruncated();

  while (block.length > maxChars && outLines.length > 1) {
    const popped = outLines.pop();
    charCount -= popped.length + 1;
    actualEnd--;
    block = buildBlock(outLines, actualEnd, charCount, true);
  }
  if (block.length > maxChars && outLines.length === 1) {
    const overhead = buildBlock([''], actualEnd, 0, true).length;
    const room = Math.max(0, maxChars - overhead);
    outLines[0] = room > 1 ? safePrefix(outLines[0], room - 1) + '…' : safePrefix(outLines[0], room);
    charCount = outLines[0].length;
    block = buildBlock(outLines, actualEnd, charCount, true);
  }
  if (block.length > maxChars) {
    block = safePrefix(block, maxChars);
  }
  return {
    block,
    actualEnd: Math.max(start, actualEnd),
    capped: true
  };
}

const tools = [
  {
    name: 'read_files',
    friendlyName: 'Read Files',
    summary: 'Read one or more UTF-8 text files, line ranges, or symbols.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    formatSummary(a, m, { fileNameOf }) {
      const items = Array.isArray(m.files) && m.files.length
        ? m.files
        : (Array.isArray(m.paths) && m.paths.length
          ? m.paths.map(p => ({ path: p }))
          : (Array.isArray(a.ranges)
            ? a.ranges.map(r => ({
                path: r?.path || a.path,
                startLine: r?.start_line,
                endLine: r?.end_line,
                ranged: r?.start_line != null || r?.end_line != null || r?.symbol != null
              })).filter(x => x.path)
            : (Array.isArray(a.paths)
              ? a.paths.map(p => ({ path: p }))
              : (a.path
                ? [{ path: a.path, startLine: m.startLine ?? a.start_line, endLine: m.endLine ?? a.end_line, ranged: !!(m.ranged || a.start_line != null || a.end_line != null || a.symbol != null) }]
                : []))));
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
    async run({ path: topPath, start_line, end_line, symbol, paths, ranges }, _ctx, deps) {
      const hasTopPath = topPath !== undefined;
      const hasPaths = paths !== undefined;
      const hasRanges = ranges !== undefined;
      const hasSingleRange = start_line !== undefined || end_line !== undefined;
      const hasSymbol = symbol !== undefined && String(symbol).trim() !== '';

      if (hasTopPath && (typeof topPath !== 'string' || !topPath.trim())) {
        throw codedError('VALIDATION_ERROR', 'path must be a non-empty string');
      }
      if (hasPaths && (hasTopPath || hasRanges || hasSingleRange || hasSymbol)) {
        throw codedError('VALIDATION_ERROR', 'paths cannot be combined with path, ranges, start_line, end_line, or symbol');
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

      // Single-file mode: top-level `path` without `ranges`
      if (hasTopPath && !hasRanges) {
        const abs = deps.pathGuard.resolveInProject(topPath);
        deps.pathGuard.assertNotSensitive(abs);
        const rel = deps.pathGuard.relOf(abs);
        let rawText;
        try {
          rawText = await readTextFileAsync(abs);
        } catch (err) {
          if (err && err.code === 'ENOENT') {
            throw new Error(`Not found: ${topPath}.${await deps.fs.suggestNearbyFilesAsync(abs)}`);
          }
          throw deps.fs.wrapFsErr(err, rel);
        }
        const lines = rawText.replace(/\r\n/g, '\n').split('\n');
        const total = lines.length;
        let matchedSymbol = '';
        let effStartLine = start_line;
        let effEndLine = end_line;
        if (hasSymbol) {
          const { match, candidates } = findOutlineSymbol(rawText, abs, symbol);
          if (!match) {
            const hint = candidates.length ? ` Available symbols: ${candidates.join(', ')}` : '';
            throw codedError('SYMBOL_NOT_FOUND', `Symbol "${String(symbol).trim()}" not found in ${rel}.${hint}`);
          }
          matchedSymbol = match.name;
          effStartLine = match.startLine;
          effEndLine = match.endLine;
        }
        const ranged = effStartLine !== undefined || effEndLine !== undefined;
        const start = parsePositiveLineNum(effStartLine, 1);
        const rawEnd = parsePositiveLineNum(effEndLine, total);
        if (rawEnd < start) throw codedError('VALIDATION_ERROR', 'end_line must be >= start_line');
        if (start > total) {
          const fileMeta = { path: rel, startLine: start, endLine: start, ranged, ...(matchedSymbol ? { symbol: matchedSymbol } : {}) };
          return {
            text: `File: ${rel} (${total} lines — requested start_line ${start} is past end of file)`,
            meta: { path: rel, paths: [rel], files: [fileMeta], startLine: start, endLine: start, totalLines: total, ranged, ...(matchedSymbol ? { symbol: matchedSymbol } : {}) }
          };
        }
        const maxLines = ranged ? 1000 : 350;
        const maxChars = ranged ? 60000 : 25000;
        const requestedEnd = Math.min(total, rawEnd);
        const symPrefix = matchedSymbol ? `symbol ${matchedSymbol}, ` : '';
        const { block, actualEnd } = formatBudgetedLineSlice({
          lines,
          start,
          end: requestedEnd,
          maxLines,
          maxChars,
          buildBlock: (outLines, endLn, _chars, isCapped) => {
            const header = (ranged || isCapped)
              ? `File: ${rel} (${symPrefix}lines ${start}-${endLn} of ${total})`
              : `File: ${rel} (${total} lines)`;
            const footer = !isCapped
              ? ''
              : (ranged
                ? `\n\n[Showing lines ${start}-${endLn} of ${total} (capped at ${maxLines} lines / ${(maxChars / 1000).toFixed(0)} KB). Pass start_line=${endLn + 1} to continue.]`
                : `\n\n[Showing lines ${start}-${endLn} of ${total}. Pass start_line/end_line to read more, or use file_outline / search_files to jump to a specific symbol.]`);
            return `${header}\n\n${outLines.join('\n')}${footer}`;
          },
          buildEmptyTruncated: () => `File: ${rel} (${symPrefix}lines ${start}-${start} of ${total})\n\n[truncated — pass start_line=${start} to continue]`
        });
        const fileMeta = { path: rel, startLine: start, endLine: actualEnd, ranged, ...(matchedSymbol ? { symbol: matchedSymbol } : {}) };
        return {
          text: block,
          meta: {
            path: rel,
            paths: [rel],
            files: [fileMeta],
            startLine: start,
            endLine: actualEnd,
            totalLines: total,
            ranged,
            ...(matchedSymbol ? { symbol: matchedSymbol } : {})
          }
        };
      }

      // Multi-file / multi-slice mode: `paths` or `ranges`
      const items = [];
      if (hasRanges) {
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
          items.push({ path: p });
        }
      }
      if (items.length > MAX_READ_FILES_BATCH) {
        throw codedError('VALIDATION_ERROR', `Too many files in read_files (limit ${MAX_READ_FILES_BATCH} per call)`);
      }

      const projectRoot = deps.getProjectRoot();
      const canonicalRoot = deps.pathGuard.realpathOrAncestor(projectRoot);
      const CUMULATIVE_CHARS = 60000;
      let totalBytes = 0;
      const readPaths = [];
      const fileMetas = [];
      const fileCache = new Map();
      const entries = [];
      let successCount = 0;
      let failedCount = 0;
      let firstError = '';

      // Pass 1: resolve, validate, and collect all entries in request order
      for (let idx = 0; idx < items.length; idx++) {
        const item = items[idx];
        const p = item.path;
        try {
          const abs = deps.pathGuard.resolveInProject(p);
          deps.pathGuard.assertNotSensitive(abs);
          const cacheKey = process.platform === 'win32' ? abs.toLowerCase() : abs;
          let cached = fileCache.get(cacheKey);
          if (!cached) {
            const rel = deps.pathGuard.relOf(abs);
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
            cached = { rel, abs, rawText: text, lines, total: lines.length };
            fileCache.set(cacheKey, cached);
          }
          const { rel, rawText, lines, total } = cached;
          let effStart = item.start_line;
          let effEnd = item.end_line;
          let matchedSym = '';
          if (item.symbol !== undefined && String(item.symbol).trim() !== '') {
            if (effStart != null || effEnd != null) {
              throw codedError('VALIDATION_ERROR', 'symbol cannot be combined with start_line or end_line');
            }
            const { match, candidates } = findOutlineSymbol(rawText, abs, item.symbol);
            if (!match) {
              const hint = candidates.length ? ` Available symbols: ${candidates.join(', ')}` : '';
              throw codedError('SYMBOL_NOT_FOUND', `Symbol "${String(item.symbol).trim()}" not found in ${rel}.${hint}`);
            }
            matchedSym = match.name;
            effStart = match.startLine;
            effEnd = match.endLine;
          }
          const ranged = effStart != null || effEnd != null;
          const start = parsePositiveLineNum(effStart, 1);
          const rawEnd = effEnd != null ? parsePositiveLineNum(effEnd, total) : total;
          if (effEnd != null && rawEnd < start) throw codedError('VALIDATION_ERROR', 'end_line must be >= start_line');
          if (start > total) {
            successCount++;
            readPaths.push(rel);
            const metaObj = { path: rel, startLine: start, endLine: start, ranged, ...(matchedSym ? { symbol: matchedSym } : {}) };
            fileMetas.push(metaObj);
            const block = `===== ${rel} (${total} lines — requested start_line ${start} is past end of file) =====`;
            entries.push({ kind: 'fixed', block, fullLen: block.length, metaObj });
            continue;
          }
          const end = Math.min(total, rawEnd);
          successCount++;
          readPaths.push(rel);
          const metaObj = { path: rel, startLine: start, endLine: end, ranged, ...(matchedSym ? { symbol: matchedSym } : {}) };
          fileMetas.push(metaObj);
          const symPart = matchedSym ? `, symbol ${matchedSym}` : '';
          const rangeLabel = ranged ? ` (lines ${start}-${end} of ${total}${symPart})` : ` (${total} lines)`;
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
            matchedSym,
            metaObj,
            fullLen: fullHeader.length + 1 + bodyLen,
            block: ''
          });
        } catch (e) {
          failedCount++;
          const cleanErr = sanitizeFsError(e, p, projectRoot, canonicalRoot, deps.fs.getExtraRootsForRedaction());
          if (!firstError) firstError = cleanErr;
          const block = `===== ${p} =====\n[error] ${cleanErr}`;
          entries.push({ kind: 'fixed', block, fullLen: block.length });
        }
      }

      const hadError = failedCount > 0;
      const allFailed = failedCount > 0 && successCount === 0;
      const header = (failedCount > 0 && successCount > 0)
        ? `read_files: ${successCount} succeeded, ${failedCount} failed (see [error] entries below)\n\n`
        : '';

      // Pass 2: shortest-first water-filling across all entries within CUMULATIVE_CHARS
      const totalSepLen = entries.length > 1 ? (entries.length - 1) * 2 : 0;
      const initialBudget = Math.max(0, CUMULATIVE_CHARS - header.length - totalSepLen);
      allocateWaterFillingBudget(entries, initialBudget, (e) => e.fullLen, (entry, share) => {
        if (entry.kind === 'fixed') {
          if (entry.block.length > share) entry.block = safePrefix(entry.block, share);
          return entry.block.length;
        }
        const { rel, lines, total, start, end, ranged, matchedSym, metaObj } = entry;
        const symPart = matchedSym ? `, symbol ${matchedSym}` : '';
        const { block, actualEnd } = formatBudgetedLineSlice({
          lines,
          start,
          end,
          maxChars: share,
          buildBlock: (outLines, endLn, fileChars, isCapped) => {
            const label = (ranged || isCapped)
              ? ` (lines ${start}-${endLn} of ${total}${symPart})`
              : ` (${total} lines)`;
            const note = isCapped
              ? `\n[truncated at ${formatBytesShort(fileChars)} — use read_files with start_line=${endLn + 1}]`
              : '';
            return `===== ${rel}${label} =====\n${outLines.join('\n')}${note}`;
          },
          buildEmptyTruncated: () => `===== ${rel} (lines ${start}-${start} of ${total}${symPart}) =====\n[truncated — use read_files with start_line=${start}]`
        });
        metaObj.endLine = actualEnd;
        entry.block = block;
        return entry.block.length;
      });

      const out = entries.map(e => e.block);
      return {
        text: header + out.join('\n\n'),
        meta: {
          paths: readPaths.length ? readPaths : items.map(x => String(x.path)),
          files: fileMetas.length ? fileMetas : items.map(x => ({ path: String(x.path), startLine: x.start_line, endLine: x.end_line, ranged: x.start_line != null || x.end_line != null })),
          totalBytes,
          hadError,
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
      const list = Array.isArray(m.paths) && m.paths.length
        ? m.paths
        : (Array.isArray(a.paths) && a.paths.length ? a.paths : null);
      if (list) {
        const shown = list.slice(0, 3).map(fileNameOf).join(', ');
        const more = list.length > 3 ? `, +${list.length - 3} more` : '';
        return `Checked outline of ${list.length} file${list.length === 1 ? '' : 's'}: ${shown}${more}`;
      }
      const p = fileNameOf(m.path || a.path || '(unknown)');
      return `Checked outline of ${p}`;
    },
    category: 'File Read',
    description: 'Extract structural symbols (functions, classes, methods, exports, headings, or top-level JSON/YAML keys) with 1-based line numbers without reading the entire body. Pass path for a single file or paths (1–20 files) for a batch outline, plus optional query to filter symbols by case-insensitive substring.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'Relative path to a single source or config file to outline (mutually exclusive with paths).' },
        paths: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: { type: 'string', minLength: 1 },
          description: 'Optional list of 1–20 relative file paths to outline in a single call (mutually exclusive with path).'
        },
        query: { type: 'string', minLength: 1, description: 'Optional case-insensitive substring filter applied to extracted symbols before output budgeting.' }
      }
    },
    async run({ path: p, paths, query }, _ctx, deps) {
      const hasPath = p !== undefined && String(p).trim() !== '';
      const hasPaths = Array.isArray(paths) && paths.length > 0;
      if (hasPath && hasPaths) {
        throw codedError('VALIDATION_ERROR', 'Provide either path or paths, not both');
      }
      if (!hasPath && !hasPaths) {
        throw codedError('VALIDATION_ERROR', 'Provide either path or a non-empty paths array');
      }
      const qNorm = query !== undefined && String(query).trim() !== '' ? String(query).trim().toLowerCase() : '';

      const buildFilteredOutline = (rawText, abs, maxChars) => {
        if (!qNorm) {
          return extractFileOutline(rawText, abs, maxChars);
        }
        const full = extractFileOutline(rawText, abs, Infinity);
        const matched = full.symbols.filter(s => s.toLowerCase().includes(qNorm));
        const kept = [];
        let chars = 0;
        let truncated = false;
        for (const s of matched) {
          const next = chars + (kept.length ? 1 : 0) + s.length;
          if (kept.length >= 200 || next > maxChars) {
            truncated = true;
            break;
          }
          kept.push(s);
          chars = next;
        }
        return { symbols: kept, truncated, totalLines: full.totalLines, matchedTotal: matched.length };
      };

      if (hasPath) {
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
        const qSuffix = qNorm ? `, filter "${String(query).trim()}"` : '';
        const headerEstLen = `Outline: ${rel} (200 symbols, ${totalLinesEst} lines${qSuffix})`.length;
        const bodyBudget = Math.max(0, 15000 - headerEstLen - 2 - noteStr.length);
        const { symbols, truncated, totalLines } = buildFilteredOutline(rawText, abs, bodyBudget);
        const header = `Outline: ${rel} (${symbols.length} symbol${symbols.length === 1 ? '' : 's'}, ${totalLines} lines${qSuffix})`;
        const body = symbols.length ? symbols.join('\n') : (qNorm ? `(no symbols matching "${String(query).trim()}")` : '(no top-level symbols detected)');
        const note = truncated ? noteStr : '';
        return {
          text: `${header}\n\n${body}${note}`,
          meta: { path: rel, symbolCount: symbols.length, totalLines, ...(qNorm ? { query: String(query).trim() } : {}) }
        };
      }

      const BATCH_OUTLINE_MAX_CHARS = 30000;
      const projectRoot = deps.getProjectRoot();
      const canonicalRoot = deps.pathGuard.realpathOrAncestor(projectRoot);
      const entries = [];
      const resolvedPaths = [];
      const fileMetas = [];
      let okCount = 0;
      let failCount = 0;
      let firstError = '';

      for (const rawP of paths) {
        if (typeof rawP !== 'string' || !rawP.trim()) {
          throw codedError('VALIDATION_ERROR', 'Each entry in paths must be a non-empty string');
        }
        try {
          const abs = deps.pathGuard.resolveInProject(rawP);
          deps.pathGuard.assertNotSensitive(abs);
          const rel = deps.pathGuard.relOf(abs);
          const rawText = await readTextFileAsync(abs);
          const { symbols, totalLines } = buildFilteredOutline(rawText, abs, Infinity);
          okCount++;
          resolvedPaths.push(rel);
          fileMetas.push({ path: rel, symbolCount: symbols.length, totalLines });
          const header = `===== ${rel} (${symbols.length} symbol${symbols.length === 1 ? '' : 's'}, ${totalLines} lines) =====`;
          const body = symbols.length ? symbols.join('\n') : (qNorm ? `(no symbols matching "${String(query).trim()}")` : '(no top-level symbols detected)');
          const fullText = `${header}\n${body}`;
          entries.push({ kind: 'outline', header, symbols, body, fullLen: fullText.length, block: '' });
        } catch (e) {
          failCount++;
          const cleanErr = sanitizeFsError(e, rawP, projectRoot, canonicalRoot, deps.fs.getExtraRootsForRedaction());
          if (!firstError) firstError = cleanErr;
          const block = `===== ${rawP} =====\n[error] ${cleanErr}`;
          entries.push({ kind: 'fixed', block, fullLen: block.length });
        }
      }

      const allFailed = failCount > 0 && okCount === 0;
      const prefix = (failCount > 0 && okCount > 0)
        ? `file_outline: ${okCount} succeeded, ${failCount} failed (see [error] entries below)\n\n`
        : '';
      const sepLen = entries.length > 1 ? (entries.length - 1) * 2 : 0;
      const budget = Math.max(0, BATCH_OUTLINE_MAX_CHARS - prefix.length - sepLen);
      allocateWaterFillingBudget(entries, budget, (e) => e.fullLen, (entry, share) => {
        if (entry.kind === 'fixed') {
          if (entry.block.length > share) entry.block = safePrefix(entry.block, share);
          return entry.block.length;
        }
        if (entry.fullLen <= share) {
          entry.block = `${entry.header}\n${entry.body}`;
          return entry.block.length;
        }
        const truncNote = '\n[truncated — pass query or outline this file individually]';
        const lineBudget = Math.max(0, share - entry.header.length - 1 - truncNote.length);
        const kept = [];
        let chars = 0;
        for (const s of entry.symbols) {
          const next = chars + (kept.length ? 1 : 0) + s.length;
          if (next > lineBudget) break;
          kept.push(s);
          chars = next;
        }
        let block = `${entry.header}\n${kept.join('\n')}${truncNote}`;
        if (block.length > share) block = safePrefix(block, share);
        entry.block = block;
        return entry.block.length;
      });

      return {
        text: prefix + entries.map(e => e.block).join('\n\n'),
        meta: {
          paths: resolvedPaths.length ? resolvedPaths : paths.map(String),
          files: fileMetas,
          symbolCount: fileMetas.reduce((s, f) => s + f.symbolCount, 0),
          ...(qNorm ? { query: String(query).trim() } : {}),
          ...(failCount > 0 && okCount > 0 ? { partialErrors: failCount } : {})
        },
        isError: allFailed,
        error: allFailed ? firstError : ''
      };
    }
  }
];

module.exports = { tools };
