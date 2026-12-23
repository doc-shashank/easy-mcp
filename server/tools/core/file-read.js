'use strict';

const fs = require('fs');
const path = require('path');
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
  if (!Number.isFinite(n) || n < 1) throw new Error('start_line and end_line must be positive integers');
  return n;
}

const tools = [
    {
      name: 'read_file',

      friendlyName: "Read Single File",

      summary: "Read a UTF-8 text file or a specific 1-based line slice with line numbers.",

      annotations: {"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const p = fileNameOf(m.path || a.path || '(unknown)');
      const sliceCount = m.sliceCount != null
        ? Number(m.sliceCount)
        : (Array.isArray(a.ranges) ? a.ranges.length : (Array.isArray(a.symbols) ? a.symbols.length : 0));
      if (sliceCount > 0) {
        return `Read ${p} (${sliceCount} slice${sliceCount === 1 ? '' : 's'})`;
      }
      const hasRange = (m.startLine != null && m.endLine != null && (m.ranged || a.start_line != null || a.end_line != null))
        || (a.start_line != null || a.end_line != null);
      if (hasRange) {
        const s = m.startLine ?? a.start_line ?? 1;
        const e = m.endLine ?? a.end_line ?? m.totalLines ?? 'end';
        return `Read ${p} #${s} - #${e}`;
      }
      return `Read ${p}`;

      },
      category: 'File Read',
      description: 'Read a UTF-8 text file from the project folder. Returns compact line-numbered content (N|line). Full reads soft-cap at 350 lines / 25 KB; pass start_line/end_line (1-based inclusive), symbol (resolved via file_outline), ranges: [{ start_line?, end_line?, symbol? }] (up to 10 slices), or symbols: [string] (up to 10 symbols) to read targeted slices in one call (capped at 1,000 lines / 60 KB per call).',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, description: 'Relative path to the file inside the project folder.' },
          start_line: { type: 'number', description: 'Optional 1-based starting line number (inclusive).' },
          end_line: { type: 'number', description: 'Optional 1-based ending line number (inclusive; must be >= start_line).' },
          symbol: { type: 'string', minLength: 1, description: 'Optional symbol name (function, class, method, heading) resolved via file_outline to read that symbol\'s line span directly. Cannot be combined with start_line/end_line/ranges/symbols.' },
          ranges: {
            type: 'array',
            minItems: 1,
            maxItems: 10,
            description: 'Optional list of up to 10 line/symbol slices to read from this file in a single call. Cannot be combined with start_line, end_line, symbol, or symbols.',
            items: {
              type: 'object',
              properties: {
                start_line: { type: 'number', description: 'Optional 1-based starting line number (inclusive).' },
                end_line: { type: 'number', description: 'Optional 1-based ending line number (inclusive; must be >= start_line).' },
                symbol: { type: 'string', minLength: 1, description: 'Optional symbol name resolved via file_outline (cannot be combined with start_line/end_line).' }
              }
            }
          },
          symbols: {
            type: 'array',
            minItems: 1,
            maxItems: 10,
            items: { type: 'string', minLength: 1 },
            description: 'Optional list of up to 10 symbol names resolved via file_outline to read from this file in a single call. Cannot be combined with start_line, end_line, symbol, or ranges.'
          }
        },
        required: ['path']
      },
      async run({ path: p, start_line, end_line, symbol, ranges, symbols }, _ctx, deps) {
        if (!String(p).trim()) throw new Error('path must be a non-empty string');
        const hasSymbol = symbol !== undefined && String(symbol).trim() !== '';
        const hasSingleRange = start_line !== undefined || end_line !== undefined;
        const hasRanges = ranges !== undefined;
        const hasSymbols = symbols !== undefined;
        if (hasSymbol && hasSingleRange) {
          throw codedError('VALIDATION_ERROR', 'symbol cannot be combined with start_line or end_line');
        }
        if ((hasRanges || hasSymbols) && (hasSingleRange || hasSymbol)) {
          throw codedError('VALIDATION_ERROR', 'ranges and symbols cannot be combined with start_line, end_line, or symbol');
        }
        if (hasRanges && hasSymbols) {
          throw codedError('VALIDATION_ERROR', 'Provide either ranges or symbols, not both');
        }
        const abs = deps.pathGuard.resolveInProject(p);
        deps.pathGuard.assertNotSensitive(abs);
        const rel = deps.pathGuard.relOf(abs);
        let rawText;
        try {
          rawText = await readTextFileAsync(abs);
        } catch (err) {
          if (err && err.code === 'ENOENT') {
            throw new Error(`Not found: ${p}.${await deps.fs.suggestNearbyFilesAsync(abs)}`);
          }
          throw deps.fs.wrapFsErr(err, rel);
        }
        const lines = rawText.replace(/\r\n/g, '\n').split('\n');
        const total = lines.length;

        if (hasRanges || hasSymbols) {
          const sliceRequests = hasSymbols
            ? symbols.map(s => ({ symbol: s }))
            : ranges;
          if (!Array.isArray(sliceRequests) || sliceRequests.length === 0 || sliceRequests.length > 10) {
            throw codedError('VALIDATION_ERROR', 'ranges/symbols must contain 1 to 10 items');
          }
          const MULTI_MAX_CHARS = 60000;
          const fileHeader = `File: ${rel} (${total} lines, ${sliceRequests.length} slice${sliceRequests.length === 1 ? '' : 's'})`;
          const sliceEntries = [];
          const sliceMetas = [];
          let okSlices = 0;
          let failSlices = 0;
          let firstErr = '';

          for (let idx = 0; idx < sliceRequests.length; idx++) {
            const req = sliceRequests[idx] || {};
            const reqSym = req.symbol !== undefined && String(req.symbol).trim() !== '' ? String(req.symbol).trim() : '';
            const reqHasLines = req.start_line !== undefined || req.end_line !== undefined;
            if (reqSym && reqHasLines) {
              throw codedError('VALIDATION_ERROR', `Slice #${idx + 1}: symbol cannot be combined with start_line or end_line`);
            }
            if (!reqSym && !reqHasLines) {
              throw codedError('VALIDATION_ERROR', `Slice #${idx + 1}: provide start_line/end_line or symbol`);
            }
            let effStart = req.start_line;
            let effEnd = req.end_line;
            let matchedSym = '';
            if (reqSym) {
              const { match, candidates } = findOutlineSymbol(rawText, abs, reqSym);
              if (!match) {
                failSlices++;
                const hint = candidates.length ? ` Available symbols: ${candidates.join(', ')}` : '';
                const msg = `Symbol "${reqSym}" not found in ${rel}.${hint}`;
                if (!firstErr) firstErr = msg;
                const block = `--- symbol ${reqSym} ---\n[error] ${msg}`;
                sliceEntries.push({ kind: 'fixed', block, fullLen: block.length });
                sliceMetas.push({ symbol: reqSym, error: msg });
                continue;
              }
              matchedSym = match.name;
              effStart = match.startLine;
              effEnd = match.endLine;
            }
            const start = parsePositiveLineNum(effStart, 1);
            const rawEnd = parsePositiveLineNum(effEnd, total);
            if (rawEnd < start) throw codedError('VALIDATION_ERROR', `Slice #${idx + 1}: end_line must be >= start_line`);
            if (start > total) {
              okSlices++;
              const symPart = matchedSym ? ` (symbol ${matchedSym})` : '';
              const block = `--- lines ${start}-${start}${symPart} ---\n[requested start_line ${start} is past end of file (${total} lines)]`;
              sliceEntries.push({ kind: 'fixed', block, fullLen: block.length });
              sliceMetas.push({ startLine: start, endLine: start, ...(matchedSym ? { symbol: matchedSym } : {}) });
              continue;
            }
            const end = Math.min(total, rawEnd);
            okSlices++;
            const symPart = matchedSym ? ` (symbol ${matchedSym})` : '';
            const sliceHeader = `--- lines ${start}-${end}${symPart} ---`;
            let bodyLen = 0;
            for (let ln = start; ln <= end; ln++) {
              bodyLen += (ln > start ? 1 : 0) + String(ln).length + 1 + lines[ln - 1].length;
            }
            const metaObj = { startLine: start, endLine: end, ...(matchedSym ? { symbol: matchedSym } : {}) };
            sliceMetas.push(metaObj);
            sliceEntries.push({
              kind: 'slice',
              start,
              end,
              matchedSym,
              sliceHeader,
              metaObj,
              fullLen: sliceHeader.length + 1 + bodyLen,
              block: ''
            });
          }

          if (okSlices === 0 && failSlices > 0) {
            throw codedError('SYMBOL_NOT_FOUND', firstErr);
          }

          const sepLen = sliceEntries.length > 1 ? (sliceEntries.length - 1) * 2 : 0;
          const budget = Math.max(0, MULTI_MAX_CHARS - fileHeader.length - 2 - sepLen);
          allocateWaterFillingBudget(sliceEntries, budget, (e) => e.fullLen, (entry, share) => {
            if (entry.kind === 'fixed') {
              if (entry.block.length > share) entry.block = safePrefix(entry.block, share);
              return entry.block.length;
            }
            const { start, end, matchedSym, sliceHeader, metaObj } = entry;
            if (entry.fullLen <= share) {
              const out = [];
              for (let ln = start; ln <= end; ln++) out.push(`${ln}|${lines[ln - 1]}`);
              entry.block = `${sliceHeader}\n${out.join('\n')}`;
              return entry.block.length;
            }
            const symPart = matchedSym ? ` (symbol ${matchedSym})` : '';
            const buildSlice = (outLines, actualEnd) => {
              const h = `--- lines ${start}-${actualEnd}${symPart} ---`;
              const note = `\n[truncated — pass start_line=${actualEnd + 1} to continue]`;
              return `${h}\n${outLines.join('\n')}${note}`;
            };
            const probeOverhead = buildSlice([], end).length;
            const lineBudget = Math.max(0, share - probeOverhead);
            const outLines = [];
            let chars = 0;
            let actualEnd = start - 1;
            for (let ln = start; ln <= end; ln++) {
              const s = `${ln}|${lines[ln - 1]}`;
              const next = chars + (outLines.length ? 1 : 0) + s.length;
              if (next > lineBudget) {
                if (outLines.length === 0 && lineBudget > 0) {
                  const clipped = lineBudget > 1 ? safePrefix(s, lineBudget - 1) + '…' : safePrefix(s, lineBudget);
                  outLines.push(clipped);
                  chars = clipped.length;
                  actualEnd = ln;
                }
                break;
              }
              outLines.push(s);
              chars = next;
              actualEnd = ln;
            }
            let block = outLines.length > 0
              ? buildSlice(outLines, actualEnd)
              : `--- lines ${start}-${start}${symPart} ---\n[truncated — pass start_line=${start}]`;
            while (block.length > share && outLines.length > 1) {
              const popped = outLines.pop();
              chars -= popped.length + 1;
              actualEnd--;
              block = buildSlice(outLines, actualEnd);
            }
            if (block.length > share) block = safePrefix(block, share);
            metaObj.endLine = Math.max(start, actualEnd);
            entry.block = block;
            return entry.block.length;
          });

          const text = `${fileHeader}\n\n${sliceEntries.map(e => e.block).join('\n\n')}`;
          return {
            text,
            meta: {
              path: rel,
              totalLines: total,
              ranged: true,
              sliceCount: sliceRequests.length,
              slices: sliceMetas,
              ...(failSlices > 0 ? { partialErrors: failSlices } : {})
            }
          };
        }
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
        if (rawEnd < start) throw new Error('end_line must be >= start_line');
        if (start > total) {
          return {
            text: `File: ${rel} (${total} lines — requested start_line ${start} is past end of file)`,
            meta: { path: rel, startLine: start, endLine: start, totalLines: total, ranged, ...(matchedSymbol ? { symbol: matchedSymbol } : {}) }
          };
        }
        const maxLines = ranged ? 1000 : 350;
        const maxChars = ranged ? 60000 : 25000;
        const requestedEnd = Math.min(total, rawEnd);
        const symPrefix = matchedSymbol ? `symbol ${matchedSymbol}, ` : '';
        const buildHeader = (endLn, isCapped) => (ranged || isCapped)
          ? `File: ${rel} (${symPrefix}lines ${start}-${endLn} of ${total})`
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
          meta: { path: rel, startLine: start, endLine: actualEnd, totalLines: total, ranged, ...(matchedSymbol ? { symbol: matchedSymbol } : {}) }
        };
      }
    },
    {
      name: 'read_files',

      friendlyName: "Read Multiple Files",

      summary: "Batch-read up to 20 files or targeted line ranges in a single call.",

      annotations: {"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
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

      },
      category: 'File Read',
      description: 'Read several text files at once (up to 20 files). Pass paths: [string] for whole files or ranges: [{ path, start_line?, end_line?, symbol? }] for targeted slices or symbols. Compact N| line numbers; fairly budgeted up to 60 KB total.',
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
                end_line: { type: 'number', description: 'Optional 1-based end line (inclusive).' },
                symbol: { type: 'string', minLength: 1, description: 'Optional symbol name resolved via file_outline (cannot be combined with start_line/end_line).' }
              },
              required: ['path']
            }
          }
        }
      },
      async run({ paths, ranges }, _ctx, deps) {
        const hasPaths = Array.isArray(paths) && paths.length > 0;
        const hasRanges = Array.isArray(ranges) && ranges.length > 0;
        if (hasPaths && hasRanges) {
          throw new Error('Provide either paths or ranges, not both.');
        }
        const items = [];
        if (hasRanges) {
          for (const r of ranges) {
            if (!r || typeof r.path !== 'string' || !r.path.trim()) throw new Error('Each entry in ranges must have a non-empty string path');
            items.push({ path: r.path, start_line: r.start_line, end_line: r.end_line, symbol: r.symbol });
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
        const skippedCount = 0;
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
            if (item.symbol !== undefined && String(item.symbol).trim() !== '') {
              if (effStart != null || effEnd != null) {
                throw codedError('VALIDATION_ERROR', 'symbol cannot be combined with start_line or end_line');
              }
              const { match, candidates } = findOutlineSymbol(rawText, abs, item.symbol);
              if (!match) {
                const hint = candidates.length ? ` Available symbols: ${candidates.join(', ')}` : '';
                throw codedError('SYMBOL_NOT_FOUND', `Symbol "${String(item.symbol).trim()}" not found in ${rel}.${hint}`);
              }
              effStart = match.startLine;
              effEnd = match.endLine;
            }
            const ranged = effStart != null || effEnd != null;
            const start = parsePositiveLineNum(effStart, 1);
            const rawEnd = effEnd != null ? parsePositiveLineNum(effEnd, total) : total;
            if (effEnd != null && rawEnd < start) throw new Error('end_line must be >= start_line');
            if (start > total) {
              successCount++;
              readPaths.push(rel);
              const metaObj = { path: rel, startLine: start, endLine: start, ranged };
              fileMetas.push(metaObj);
              const block = `===== ${rel} (${total} lines — requested start_line ${start} is past end of file) =====`;
              entries.push({ kind: 'fixed', block, fullLen: block.length, metaObj });
              continue;
            }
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
            const cleanErr = sanitizeFsError(e, p, projectRoot, canonicalRoot, deps.fs.getExtraRootsForRedaction());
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
        const initialBudget = Math.max(0, CUMULATIVE_CHARS - header.length - totalSepLen);
        allocateWaterFillingBudget(entries, initialBudget, (e) => e.fullLen, (entry, share) => {
          if (entry.kind === 'fixed') {
            if (entry.block.length > share) {
              entry.block = safePrefix(entry.block, share);
            }
            return entry.block.length;
          }
          const { rel, lines, total, start, end, ranged, metaObj } = entry;
          if (entry.fullLen <= share) {
            const formatted = [];
            for (let ln = start; ln <= end; ln++) formatted.push(`${ln}|${lines[ln - 1]}`);
            const rangeLabel = ranged ? ` (lines ${start}-${end} of ${total})` : ` (${total} lines)`;
            entry.block = `===== ${rel}${rangeLabel} =====\n${formatted.join('\n')}`;
            metaObj.endLine = end;
            return entry.block.length;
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
            skippedCount
          },
          isError: allFailed,
          error: allFailed ? firstError : ''
        };
      }
    },
    {
      name: 'file_outline',

      friendlyName: "File Outline",

      summary: "Extract functions, classes, exports, or headings with line numbers.",

      annotations: {"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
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
            const metaObj = { path: rel, symbolCount: symbols.length, totalLines };
            fileMetas.push(metaObj);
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
    },
    {
      name: 'get_file_info',

      friendlyName: "Get File Info",

      summary: "Get size, file/directory type, and timestamps for a path.",

      annotations: {"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      return `Checked file info of ${fileNameOf(m.path || a.path || '(unknown)')}`;

      },
      category: 'File Read',
      description: 'Get size, type and timestamps for a file or folder.',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', minLength: 1, description: 'Relative path to the file or directory.' } },
        required: ['path']
      },
      async run({ path: p }, _ctx, deps) {
        if (!String(p).trim()) throw new Error('path must be a non-empty string');
        const abs = deps.pathGuard.resolveInProject(p);
        deps.pathGuard.assertNotSensitive(abs);
        const rel = deps.pathGuard.relOf(abs);
        let st;
        try {
          st = await fs.promises.stat(abs);
        } catch (err) {
          if (err && err.code === 'ENOENT') throw new Error(`Not found: ${p}.${await deps.fs.suggestNearbyFilesAsync(abs)}`);
          throw deps.fs.wrapFsErr(err, rel);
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
];

module.exports = { tools };
