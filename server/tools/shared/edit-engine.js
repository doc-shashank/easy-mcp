'use strict';

const { codedError } = require('../../security');
const { findOutlineSymbol } = require('./fs-helpers');
const { safePrefix } = require('./output');

const MAX_EDIT_DIFF_CHARS = 16000;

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

function findClosestRegion(normText, normOld, lineOffset = 0) {
  const fileLines = normText.split('\n');
  const totalLines = fileLines.length;
  if (!totalLines || (totalLines === 1 && fileLines[0] === '')) return null;
  const oldLines = normOld.split('\n');
  const isBoilerplate = (s) => !s || s.length < 4 || /^[{}\[\]();,]+$/.test(s);
  const trimmedOldSet = new Set(oldLines.map(l => l.trim()).filter(l => !isBoilerplate(l)));
  const trimmedOldArr = [...trimmedOldSet];
  const oldToks = new Set((normOld.match(/[A-Za-z0-9_$-]{3,}/g) || []).map(t => t.toLowerCase()));
  if (!trimmedOldArr.length && !oldToks.size) return null;

  const scores = new Float64Array(totalLines);
  const hasExact = new Uint8Array(totalLines);
  for (let i = 0; i < totalLines; i++) {
    const trimmed = fileLines[i].trim();
    if (!trimmed) continue;
    let s = 0;
    if (!isBoilerplate(trimmed)) {
      if (trimmedOldSet.has(trimmed)) {
        s += 12;
        hasExact[i] = 1;
      } else {
        for (const ol of trimmedOldArr) {
          if (ol.length >= 6 && (trimmed.includes(ol) || ol.includes(trimmed))) {
            s += 6;
            break;
          }
        }
      }
    }
    if (oldToks.size) {
      const toks = fileLines[i].match(/[A-Za-z0-9_$-]{3,}/g);
      if (toks) {
        const seen = new Set();
        let tokHits = 0;
        for (const t of toks) {
          const low = t.toLowerCase();
          if (!seen.has(low) && oldToks.has(low)) {
            seen.add(low);
            tokHits++;
          }
        }
        s += Math.min(tokHits * 1.5, 9);
      }
    }
    scores[i] = s;
  }

  const winSize = Math.min(totalLines, Math.max(Math.min(oldLines.length + 4, 14), 6));
  let curSum = 0;
  let curExact = 0;
  for (let i = 0; i < winSize; i++) {
    curSum += scores[i];
    curExact += hasExact[i];
  }
  let bestSum = curSum;
  let bestExact = curExact;
  let bestStart = 0;
  for (let i = winSize; i < totalLines; i++) {
    curSum += scores[i] - scores[i - winSize];
    curExact += hasExact[i] - hasExact[i - winSize];
    if (curSum > bestSum) {
      bestSum = curSum;
      bestExact = curExact;
      bestStart = i - winSize + 1;
    }
  }
  const minThreshold = bestExact > 0 ? 6 : 3;
  if (bestSum < minThreshold) return null;
  const startLine = bestStart + 1 + lineOffset;
  const endLine = Math.min(totalLines, bestStart + winSize) + lineOffset;
  const snippet = fileLines
    .slice(bestStart, Math.min(totalLines, bestStart + winSize))
    .map((l, idx) => `  ${String(startLine + idx).padStart(4)} | ${l.length > 160 ? l.slice(0, 157) + '...' : l}`)
    .join('\n');
  return { startLine, endLine, snippet };
}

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

function detectMajorityCrlf(text) {
  const crlfCount = (text.match(/\r\n/g) || []).length;
  if (crlfCount === 0) return false;
  const totalLf = (text.match(/\n/g) || []).length;
  return crlfCount >= (totalLf - crlfCount);
}

function formatMultiMatchError(prefix, relPath, fileLines, matchStartLines, lineOffset = 0) {
  const shiftedLines = matchStartLines.map(ln => ln + lineOffset);
  const maxSnippets = Math.min(matchStartLines.length, 5);
  const blocks = [];
  for (let i = 0; i < maxSnippets; i++) {
    const ln = matchStartLines[i];
    const from = Math.max(1, ln - 1);
    const to = Math.min(fileLines.length, ln + 1);
    const ctxLines = [];
    for (let cur = from; cur <= to; cur++) {
      const raw = fileLines[cur - 1] ?? '';
      const clipped = raw.length > 140 ? raw.slice(0, 137) + '...' : raw;
      const marker = cur === ln ? '>' : ' ';
      ctxLines.push(`  ${marker} ${String(cur + lineOffset).padStart(4)}|${clipped}`);
    }
    blocks.push(`Match ${i + 1} (line ${ln + lineOffset}):\n${ctxLines.join('\n')}`);
  }
  const moreNote = matchStartLines.length > maxSnippets
    ? `\n... (+${matchStartLines.length - maxSnippets} more matches)`
    : '';
  return `${prefix}old_text matched ${matchStartLines.length} times in ${relPath} (lines ${shiftedLines.join(', ')}). Include 2–3 surrounding lines so the match is unique, or pass replace_all: true.\n\n${blocks.join('\n\n')}${moreNote}`;
}

function applySingleEdit(text, o, n, replaceAll, prefix, relPath, lineOffset = 0) {
  const hadCrlf = detectMajorityCrlf(text);

  // Pass 1: Exact match
  const exactPos = findAllOccurrences(text, o);
  if (exactPos.length > 0) {
    if (!replaceAll && exactPos.length > 1) {
      const lines = exactPos.map(pos => text.slice(0, pos).split('\n').length);
      const rawLines = text.replace(/\r\n/g, '\n').split('\n');
      throw codedError('EDIT_AMBIGUOUS', formatMultiMatchError(prefix, relPath, rawLines, lines, lineOffset));
    }
    const normOld1 = o.replace(/\r\n/g, '\n');
    const normNew1 = n.replace(/\r\n/g, '\n');
    const { startLine, endLine } = lineSpanAt(text, exactPos[0], o.length);
    const effNew = hadCrlf ? n.replace(/\r?\n/g, '\r\n') : n.replace(/\r\n/g, '\n');
    const updated = replaceAll
      ? text.split(o).join(effNew)
      : (text.slice(0, exactPos[0]) + effNew + text.slice(exactPos[0] + o.length));
    const oldLines = normOld1.split('\n').length;
    const newLines = normNew1.split('\n').length;
    return {
      text: updated,
      info: {
        startLine: startLine + lineOffset,
        endLine: endLine + lineOffset,
        oldLines,
        newLines,
        occurrences: exactPos.length,
        mode: 'exact',
        ...buildDiffTextMeta(o, n, exactPos.length)
      }
    };
  }

  // Pass 2: Line-ending normalization (\r\n vs \n)
  const normText = text.replace(/\r\n/g, '\n');
  const normOld = o.replace(/\r\n/g, '\n');
  const normNew = n.replace(/\r\n/g, '\n');
  const fileLines = normText.split('\n');
  const normPos = findAllOccurrences(normText, normOld);
  if (normPos.length > 0) {
    if (!replaceAll && normPos.length > 1) {
      const lines = normPos.map(pos => normText.slice(0, pos).split('\n').length);
      throw codedError('EDIT_AMBIGUOUS', formatMultiMatchError(prefix, relPath, fileLines, lines, lineOffset));
    }
    const { startLine, endLine } = lineSpanAt(normText, normPos[0], normOld.length);
    let updated = replaceAll
      ? normText.split(normOld).join(normNew)
      : (normText.slice(0, normPos[0]) + normNew + normText.slice(normPos[0] + normOld.length));
    if (hadCrlf) updated = updated.replace(/\n/g, '\r\n');
    return {
      text: updated,
      info: {
        startLine: startLine + lineOffset,
        endLine: endLine + lineOffset,
        oldLines: normOld.split('\n').length,
        newLines: normNew.split('\n').length,
        occurrences: normPos.length,
        mode: 'eol-normalized',
        ...buildDiffTextMeta(normOld, normNew, normPos.length)
      }
    };
  }

  // Pass 3: Trailing-whitespace tolerance (line-by-line trimEnd)
  const hasTrailingNewline = normOld.endsWith('\n') && normOld !== '\n';
  const oldLinesArr = hasTrailingNewline ? normOld.slice(0, -1).split('\n') : normOld.split('\n');
  const maxMatchStart = hasTrailingNewline
    ? fileLines.length - oldLinesArr.length - 1
    : fileLines.length - oldLinesArr.length;
  const removesTrailingNewline = hasTrailingNewline && normNew !== '' && !normNew.endsWith('\n');
  const newLinesArr = hasTrailingNewline
    ? (normNew === '' ? [] : (normNew.endsWith('\n') ? normNew.slice(0, -1).split('\n') : normNew.split('\n')))
    : normNew.split('\n');

  const trimmedFileLines = fileLines.map(l => l.replace(/[ \t]+$/g, ''));
  const trimmedOldLines = oldLinesArr.map(l => l.replace(/[ \t]+$/g, ''));
  const matchedStarts = [];
  if (trimmedOldLines.length > 0 && maxMatchStart >= 0) {
    for (let i = 0; i <= maxMatchStart; i++) {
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
      throw codedError('EDIT_AMBIGUOUS', formatMultiMatchError(prefix, relPath, fileLines, lines, lineOffset));
    }
    const outLines = [];
    let cursor = 0;
    let carryPrefix = '';
    for (const st of matchedStarts) {
      if (cursor < st) {
        if (carryPrefix) {
          outLines.push(carryPrefix + fileLines[cursor]);
          carryPrefix = '';
          cursor++;
        }
        if (cursor < st) outLines.push(...fileLines.slice(cursor, st));
      }
      const repl = newLinesArr.slice();
      if (carryPrefix && repl.length > 0) {
        repl[0] = carryPrefix + repl[0];
        carryPrefix = '';
      }
      if (removesTrailingNewline) {
        if (repl.length > 1) outLines.push(...repl.slice(0, -1));
        if (repl.length > 0) carryPrefix = repl[repl.length - 1];
      } else {
        outLines.push(...repl);
      }
      cursor = st + oldLinesArr.length;
    }
    if (carryPrefix) {
      if (cursor < fileLines.length) {
        outLines.push(carryPrefix + fileLines[cursor]);
        cursor++;
      } else {
        outLines.push(carryPrefix);
      }
    }
    outLines.push(...fileLines.slice(cursor));
    let updated = outLines.join('\n');
    if (hadCrlf) updated = updated.replace(/\n/g, '\r\n');
    return {
      text: updated,
      info: {
        startLine: matchedStarts[0] + 1 + lineOffset,
        endLine: matchedStarts[0] + trimmedOldLines.length + lineOffset,
        oldLines: trimmedOldLines.length,
        newLines: newLinesArr.length,
        occurrences: matchedStarts.length,
        mode: 'trailing-ws-trimmed',
        ...buildDiffTextMeta(
          fileLines.slice(matchedStarts[0], matchedStarts[0] + trimmedOldLines.length).join('\n') + (hasTrailingNewline ? '\n' : ''),
          normNew,
          matchedStarts.length
        )
      }
    };
  }

  // Mismatch diagnostics
  const newAlreadyNote = (() => {
    const trimmedNew = normNew.trim();
    if (!trimmedNew || (trimmedNew.length < 8 && !trimmedNew.includes('\n'))) return '';
    const newPos = findAllOccurrences(normText, normNew);
    if (!newPos.length) return '';
    const spans = newPos.slice(0, 3).map(pos => {
      const sp = lineSpanAt(normText, pos, normNew.length);
      const s = sp.startLine + lineOffset;
      const e = sp.endLine + lineOffset;
      return s === e ? `line ${s}` : `lines ${s}–${e}`;
    });
    return `\nNote: new_text already appears on disk at ${spans.join(', ')} — this edit may already be applied.`;
  })();

  const closest = findClosestRegion(normText, normOld, lineOffset);
  if (closest) {
    throw codedError(
      'EDIT_NOT_FOUND',
      `${prefix}old_text not found in ${relPath} (${fileLines.length} lines). Closest region on disk (lines ${closest.startLine}–${closest.endLine}):\n` +
      `${closest.snippet}${newAlreadyNote}\n` +
      `Hint: The file may have changed or never been written. Call read_file to inspect the current content, or retry edit_files using the exact lines above.`
    );
  }
  throw codedError(
    'EDIT_NOT_FOUND',
    `${prefix}old_text not found in ${relPath} (${fileLines.length} lines).${newAlreadyNote}\n` +
    `Hint: The file may have changed or never been written. Call read_file to inspect the current content before retrying edit_files.`
  );
}

function applySymbolScopedEdit(text, item, repAll, prefix, relPath, filePath) {
  const symQuery = String(item.symbol || '').trim();
  const { match, candidates } = findOutlineSymbol(text, filePath || relPath, symQuery);
  if (!match) {
    const hint = candidates.length ? ` Available symbols: ${candidates.join(', ')}` : '';
    throw codedError('SYMBOL_NOT_FOUND', `${prefix}Symbol "${symQuery}" not found in ${relPath}.${hint}`);
  }
  const hadCrlf = detectMajorityCrlf(text);
  const normText = text.replace(/\r\n/g, '\n');
  const normLines = normText.split('\n');
  const startIdx = Math.max(0, match.startLine - 1);
  const endIdx = Math.min(normLines.length - 1, Math.max(startIdx, match.endLine - 1));
  const beforeLines = normLines.slice(0, startIdx);
  const sliceLines = normLines.slice(startIdx, endIdx + 1);
  const afterLines = normLines.slice(endIdx + 1);
  const sliceText = sliceLines.join('\n');

  const res = applySingleEdit(sliceText, item.old_text, item.new_text, repAll, `${prefix}[symbol ${match.name}] `, relPath, startIdx);

  const parts = [];
  if (beforeLines.length) parts.push(beforeLines.join('\n'));
  parts.push(res.text.replace(/\r\n/g, '\n'));
  if (afterLines.length) parts.push(afterLines.join('\n'));
  let updated = parts.join('\n');
  if (hadCrlf) updated = updated.replace(/\n/g, '\r\n');

  return {
    text: updated,
    info: { ...res.info, symbol: match.name }
  };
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

function formatUnifiedDiffPreview(relPath, origText, newText, maxChars = 6000) {
  const a = String(origText ?? '').replace(/\r\n/g, '\n').split('\n');
  const b = String(newText ?? '').replace(/\r\n/g, '\n').split('\n');
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < (a.length - prefix) && suffix < (b.length - prefix) && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
    suffix++;
  }
  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  if (midA.length === 0 && midB.length === 0) {
    return `--- a/${relPath}\n+++ b/${relPath}\n(no changes)`;
  }

  const CTX = 2;
  const out = [`--- a/${relPath}`, `+++ b/${relPath}`];

  // Build line-level edit ops (LCS when within DP budget, else single-hunk fallback)
  let ops;
  if (midA.length * midB.length <= 250000) {
    const m = midA.length;
    const n = midB.length;
    const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    ops = [];
    let i = 0, j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        ops.push({ t: ' ', text: midA[i], aIdx: prefix + i, bIdx: prefix + j });
        i++; j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ t: '-', text: midA[i], aIdx: prefix + i, bIdx: prefix + j });
        i++;
      } else {
        ops.push({ t: '+', text: midB[j], aIdx: prefix + i, bIdx: prefix + j });
        j++;
      }
    }
    while (i < m) { ops.push({ t: '-', text: midA[i], aIdx: prefix + i, bIdx: prefix + j }); i++; }
    while (j < n) { ops.push({ t: '+', text: midB[j], aIdx: prefix + i, bIdx: prefix + j }); j++; }
  } else {
    ops = [
      ...midA.map((text, i) => ({ t: '-', text, aIdx: prefix + i, bIdx: prefix })),
      ...midB.map((text, j) => ({ t: '+', text, aIdx: prefix + midA.length, bIdx: prefix + j }))
    ];
  }

  // Wrap with prefix/suffix context and group into multi-hunk ranges
  const fullOps = [];
  const ctxPreStart = Math.max(0, prefix - CTX);
  for (let k = ctxPreStart; k < prefix; k++) fullOps.push({ t: ' ', text: a[k], aIdx: k, bIdx: k });
  for (const op of ops) fullOps.push(op);
  const sufStartA = a.length - suffix;
  const sufStartB = b.length - suffix;
  const ctxSufLen = Math.min(suffix, CTX);
  for (let k = 0; k < ctxSufLen; k++) fullOps.push({ t: ' ', text: a[sufStartA + k], aIdx: sufStartA + k, bIdx: sufStartB + k });

  const changeIndices = [];
  for (let k = 0; k < fullOps.length; k++) {
    if (fullOps[k].t !== ' ') changeIndices.push(k);
  }
  const hunks = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - CTX);
    const end = Math.min(fullOps.length - 1, idx + CTX);
    if (hunks.length && start <= hunks[hunks.length - 1].end + 1) {
      hunks[hunks.length - 1].end = end;
    } else {
      hunks.push({ start, end });
    }
  }

  for (const h of hunks) {
    const slice = fullOps.slice(h.start, h.end + 1);
    const oldStart = slice[0].aIdx + 1;
    const newStart = slice[0].bIdx + 1;
    let oldCount = 0;
    let newCount = 0;
    for (const op of slice) {
      if (op.t === ' ' || op.t === '-') oldCount++;
      if (op.t === ' ' || op.t === '+') newCount++;
    }
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) out.push(`${op.t}${op.text}`);
  }

  const joined = out.join('\n');
  if (joined.length <= maxChars) return joined;
  const marker = '\n[... diff preview truncated]';
  return safePrefix(joined, Math.max(0, maxChars - marker.length)) + marker;
}

function applyFileEditBatch(origText, items, relPath, {
  defaultReplaceAll = false,
  prefixOf = (idx) => (items.length > 1 ? `Edit #${idx + 1}: ` : ''),
  filePath = ''
} = {}) {
  let text = origText;
  const applied = [];
  let netDelta = 0;
  const collectedErrors = [];
  let totalNotFound = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i] || {};
    const prefix = prefixOf(i);
    const o = item.old_text;
    const n = item.new_text;
    const repAll = !!(item.replace_all ?? defaultReplaceAll);
    if (typeof o !== 'string' || o.length === 0) {
      throw codedError('VALIDATION_ERROR', `${prefix}old_text must be a non-empty string`);
    }
    if (typeof n !== 'string') {
      throw codedError('VALIDATION_ERROR', `${prefix}new_text must be a string`);
    }
    let res;
    try {
      res = (item.symbol !== undefined && String(item.symbol).trim() !== '')
        ? applySymbolScopedEdit(text, item, repAll, prefix, relPath, filePath)
        : applySingleEdit(text, o, n, repAll, prefix, relPath, 0);
    } catch (err) {
      if (items.length > 1 && err && err.code === 'EDIT_NOT_FOUND') {
        totalNotFound++;
        if (collectedErrors.length < 5) collectedErrors.push(err);
        continue;
      }
      throw err;
    }
    text = res.text;
    const delta = (res.info.newLines - res.info.oldLines) * res.info.occurrences;
    netDelta += delta;
    res.info.origStartLine = res.info.startLine;
    res.info.origEndLine = res.info.endLine;
    res.info.finalStartLine = res.info.startLine;
    res.info.finalEndLine = res.info.startLine + Math.max(0, res.info.newLines - 1);
    res.info.delta = delta;
    applied.push(res.info);
  }

  if (collectedErrors.length === 1) throw collectedErrors[0];
  if (collectedErrors.length > 1) {
    const more = totalNotFound > collectedErrors.length ? `\n\n... (+${totalNotFound - collectedErrors.length} more failed edits)` : '';
    throw codedError(
      'EDIT_NOT_FOUND',
      `Multiple edits failed in ${relPath} (${totalNotFound} failed, showing ${collectedErrors.length}):\n\n${collectedErrors.map(e => e.message).join('\n\n---\n\n')}${more}`
    );
  }

  return { text, applied, netDelta };
}

module.exports = {
  MAX_EDIT_DIFF_CHARS,
  countLineDiff,
  lineSpanAt,
  findAllOccurrences,
  findClosestRegion,
  buildDiffTextMeta,
  applySingleEdit,
  formatLineContext,
  applyFileEditBatch,
  formatUnifiedDiffPreview,
  detectMajorityCrlf
};
