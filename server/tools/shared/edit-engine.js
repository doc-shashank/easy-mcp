'use strict';

const { codedError } = require('../../security');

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
  const anchor = oldLines.map(l => l.trim()).find(l => !isBoilerplate(l));
  if (!anchor) return null;

  let matchIdx = fileLines.findIndex(l => l.trim() === anchor);
  if (matchIdx < 0 && anchor.length >= 6) {
    matchIdx = fileLines.findIndex(l => {
      const t = l.trim();
      return t.length >= 6 && (t.includes(anchor) || anchor.includes(t));
    });
  }
  if (matchIdx < 0) return null;

  const winSize = Math.min(totalLines, Math.max(Math.min(oldLines.length + 4, 14), 6));
  const bestStart = Math.max(0, Math.min(totalLines - winSize, matchIdx - 2));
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
    return {
      text: updated,
      info: {
        startLine: startLine + lineOffset,
        endLine: endLine + lineOffset,
        oldLines: normOld1.split('\n').length,
        newLines: normNew1.split('\n').length,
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

function applyFileEditBatch(origText, items, relPath, {
  defaultReplaceAll = false,
  prefixOf = (idx) => (items.length > 1 ? `Edit #${idx + 1}: ` : '')
} = {}) {
  let text = origText;
  const applied = [];
  let netDelta = 0;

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
    const res = applySingleEdit(text, o, n, repAll, prefix, relPath, 0);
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
  applyFileEditBatch,
  detectMajorityCrlf
};
