'use strict';

const { codedError } = require('../../security');
const { findOutlineSymbol } = require('./fs-helpers');
const { safePrefix } = require('./output');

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

function detectMajorityCrlf(text) {
  const crlfCount = (text.match(/\r\n/g) || []).length;
  if (crlfCount === 0) return false;
  const totalLf = (text.match(/\n/g) || []).length;
  const lfOnlyCount = totalLf - crlfCount;
  return crlfCount >= lfOnlyCount;
}

function formatMultiMatchError(prefix, relPath, fileLines, matchStartLines) {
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
      ctxLines.push(`  ${marker} ${String(cur).padStart(4)}|${clipped}`);
    }
    blocks.push(`Match ${i + 1} (line ${ln}):\n${ctxLines.join('\n')}`);
  }
  const moreNote = matchStartLines.length > maxSnippets
    ? `\n... (+${matchStartLines.length - maxSnippets} more matches)`
    : '';
  return `${prefix}old_text matched ${matchStartLines.length} times in ${relPath} (lines ${matchStartLines.join(', ')}). Include 2–3 surrounding lines so the match is unique, or pass replace_all: true.\n\n${blocks.join('\n\n')}${moreNote}`;
}

function expandLeadingTabs(indent, tabWidth) {
  let out = '';
  for (let i = 0; i < indent.length; i++) {
    out += indent[i] === '\t' ? ' '.repeat(tabWidth) : indent[i];
  }
  return out;
}

function applySingleEdit(text, o, n, replaceAll, prefix, relPath) {
  const hadCrlf = detectMajorityCrlf(text);

  // Pass 1: Exact match
  const exactPos = findAllOccurrences(text, o);
  if (exactPos.length > 0) {
    if (!replaceAll && exactPos.length > 1) {
      const lines = exactPos.map(pos => text.slice(0, pos).split('\n').length);
      const rawLines = text.replace(/\r\n/g, '\n').split('\n');
      throw new Error(formatMultiMatchError(prefix, relPath, rawLines, lines));
    }
    const normOld1 = o.replace(/\r\n/g, '\n');
    const normNew1 = n.replace(/\r\n/g, '\n');
    const spans = exactPos.map(pos => computeMatchHunkSpan(text, pos, normOld1, normNew1, o.length));
    const { startLine, endLine } = lineSpanAt(text, exactPos[0], o.length);
    const effNew = hadCrlf ? n.replace(/\r?\n/g, '\r\n') : n.replace(/\r\n/g, '\n');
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
  const fileLines = normText.split('\n');
  const normPos = findAllOccurrences(normText, normOld);
  if (normPos.length > 0) {
    if (!replaceAll && normPos.length > 1) {
      const lines = normPos.map(pos => normText.slice(0, pos).split('\n').length);
      throw new Error(formatMultiMatchError(prefix, relPath, fileLines, lines));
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
  const hasTrailingNewline = normOld.endsWith('\n') && normOld !== '\n';
  const oldLines = hasTrailingNewline ? normOld.slice(0, -1).split('\n') : normOld.split('\n');
  const maxMatchStart = hasTrailingNewline
    ? fileLines.length - oldLines.length - 1
    : fileLines.length - oldLines.length;
  const removesTrailingNewline = hasTrailingNewline && normNew !== '' && !normNew.endsWith('\n');
  const splitReplacementLines = () => {
    if (hasTrailingNewline) {
      if (normNew === '') return [];
      if (normNew.endsWith('\n')) return normNew.slice(0, -1).split('\n');
      return normNew.split('\n');
    }
    return normNew.split('\n');
  };
  const applyLineMatches = (matches, getReplLines) => {
    const outLines = [];
    let cursor = 0;
    let carryPrefix = '';
    for (const m of matches) {
      const st = typeof m === 'number' ? m : m.start;
      if (cursor < st) {
        if (carryPrefix) {
          outLines.push(carryPrefix + fileLines[cursor]);
          carryPrefix = '';
          cursor++;
        }
        if (cursor < st) outLines.push(...fileLines.slice(cursor, st));
      }
      const repl = getReplLines(m).slice();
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
      cursor = st + oldLines.length;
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
    return outLines;
  };

  const trimmedFileLines = fileLines.map(l => l.replace(/[ \t]+$/g, ''));
  const trimmedOldLines = oldLines.map(l => l.replace(/[ \t]+$/g, ''));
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
      throw new Error(formatMultiMatchError(prefix, relPath, fileLines, lines));
    }
    const newLinesArr = splitReplacementLines();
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
    const outLines = applyLineMatches(matchedStarts, () => newLinesArr);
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
          fileLines.slice(matchedStarts[0], matchedStarts[0] + trimmedOldLines.length).join('\n') + (hasTrailingNewline ? '\n' : ''),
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
  if (hasNonEmptyOldLine && maxMatchStart >= 0) {
    const indentMatches = [];
    for (let i = 0; i <= maxMatchStart; i++) {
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
        throw new Error(formatMultiMatchError(prefix, relPath, fileLines, lines));
      }
      const rawNewLines = splitReplacementLines();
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
      const outLines = applyLineMatches(indentMatches, (m) => adjustNewLines(m.deltaMode, m.deltaPrefix));
      let updated = outLines.join('\n');
      if (hadCrlf) updated = updated.replace(/\n/g, '\r\n');
      const firstAdj = adjustNewLines(indentMatches[0].deltaMode, indentMatches[0].deltaPrefix).join('\n')
        + (hasTrailingNewline && normNew.endsWith('\n') ? '\n' : '');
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
            fileLines.slice(indentMatches[0].start, indentMatches[0].start + strippedOldLines.length).join('\n') + (hasTrailingNewline ? '\n' : ''),
            firstAdj,
            indentMatches.length
          )
        }
      };
    }
  }

  // Pass 5: Tab-vs-Space indentation equivalence (2-space and 4-space tab widths)
  if (hasNonEmptyOldLine && maxMatchStart >= 0) {
    for (const tabWidth of [2, 4]) {
      const tabMatches = [];
      for (let i = 0; i <= maxMatchStart; i++) {
        let ok = true;
        let sawIndentDiff = false;
        let fileTabLines = 0;
        let fileSpaceLines = 0;
        for (let j = 0; j < strippedOldLines.length; j++) {
          if (strippedFileLines[i + j] !== strippedOldLines[j]) { ok = false; break; }
          if (strippedOldLines[j].length === 0) continue;
          const fIndent = (fileLines[i + j].match(/^[ \t]*/) || [''])[0];
          const oIndent = (oldLines[j].match(/^[ \t]*/) || [''])[0];
          if (fIndent !== oIndent) sawIndentDiff = true;
          if (expandLeadingTabs(fIndent, tabWidth) !== expandLeadingTabs(oIndent, tabWidth)) {
            ok = false;
            break;
          }
          if (fIndent.includes('\t')) fileTabLines++;
          else if (fIndent.length > 0) fileSpaceLines++;
        }
        if (ok && sawIndentDiff) {
          tabMatches.push({ start: i, fileUsesTabs: fileTabLines > fileSpaceLines });
          i += strippedOldLines.length - 1;
        }
      }
      if (tabMatches.length > 0) {
        if (!replaceAll && tabMatches.length > 1) {
          const lines = tabMatches.map(m => m.start + 1);
          throw new Error(formatMultiMatchError(prefix, relPath, fileLines, lines));
        }
        const rawNewLines = splitReplacementLines();
        const normalizeIndentForFile = (fileUsesTabs) => rawNewLines.map(line => {
          if (!line.trim()) return '';
          const lead = (line.match(/^[ \t]*/) || [''])[0];
          const rest = line.slice(lead.length);
          const expandedWidth = expandLeadingTabs(lead, tabWidth).length;
          if (fileUsesTabs) {
            return '\t'.repeat(Math.floor(expandedWidth / tabWidth)) + ' '.repeat(expandedWidth % tabWidth) + rest;
          }
          return ' '.repeat(expandedWidth) + rest;
        });
        const spans = tabMatches.map(m => ({
          startLine: m.start + 1,
          endLine: m.start + strippedOldLines.length,
          rawStartLine: m.start + 1,
          rawEndLine: m.start + strippedOldLines.length,
          oldLines: strippedOldLines.length,
          newLines: rawNewLines.length,
          delta: rawNewLines.length - strippedOldLines.length,
          isInsertOnly: false
        }));
        const outLines = applyLineMatches(tabMatches, (m) => normalizeIndentForFile(m.fileUsesTabs));
        let updated = outLines.join('\n');
        if (hadCrlf) updated = updated.replace(/\n/g, '\r\n');
        const firstAdj = normalizeIndentForFile(tabMatches[0].fileUsesTabs).join('\n')
          + (hasTrailingNewline && normNew.endsWith('\n') ? '\n' : '');
        return {
          text: updated,
          spans,
          info: {
            startLine: tabMatches[0].start + 1,
            endLine: tabMatches[0].start + strippedOldLines.length,
            oldLines: strippedOldLines.length,
            newLines: rawNewLines.length,
            occurrences: tabMatches.length,
            mode: 'tab-space-normalized',
            ...buildDiffTextMeta(
              fileLines.slice(tabMatches[0].start, tabMatches[0].start + strippedOldLines.length).join('\n') + (hasTrailingNewline ? '\n' : ''),
              firstAdj,
              tabMatches.length
            )
          }
        };
      }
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
    throw codedError(
      'EDIT_NOT_FOUND',
      `${prefix}old_text not found in ${relPath} (${fileLines.length} lines). Closest region on disk (lines ${closest.startLine}–${closest.endLine}):\n` +
      `${closest.snippet}${newAlreadyNote}\n` +
      `Hint: The file may have changed or never been written. Call read_file to inspect the current content, or retry edit_file using the exact lines above.`
    );
  }
  throw codedError(
    'EDIT_NOT_FOUND',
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
    throw codedError('VALIDATION_ERROR', `${prefix}Cannot combine insert_after_line with start_line or end_line.`);
  }
  if (!hasInsertAfter && !hasStart) {
    throw codedError('VALIDATION_ERROR', `${prefix}Provide either old_text + new_text (search/replace mode) OR start_line[/end_line] or insert_after_line + new_text (line-range mode).`);
  }
  if (typeof item.new_text !== 'string') {
    throw codedError('VALIDATION_ERROR', `${prefix}new_text must be a string`);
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
          throw codedError('EDIT_ANCHOR_MISMATCH', `${prefix}expected_start mismatch at top of ${relPath}:\nExpected: ${expectedStart}\nActual:\n${formatLineContext(lines, 1, 2)}`);
        }
      } else {
        const anchor = lines[after - 1] ?? '';
        if (anchor.trim() !== expectedStart && !anchor.trim().includes(expectedStart)) {
          throw codedError('EDIT_ANCHOR_MISMATCH', `${prefix}expected_start mismatch at line ${after} of ${relPath}:\nExpected: ${expectedStart}\nActual context:\n${formatLineContext(lines, after, after)}`);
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
          throw codedError('EDIT_ANCHOR_MISMATCH', `${prefix}expected_start mismatch at top of ${relPath}:\nExpected: ${expectedStart}\nActual:\n${formatLineContext(lines, 1, 2)}`);
        }
      } else {
        const anchor = lines[after - 1] ?? '';
        if (anchor.trim() !== expectedStart && !anchor.trim().includes(expectedStart)) {
          throw codedError('EDIT_ANCHOR_MISMATCH', `${prefix}expected_start mismatch at line ${after} of ${relPath}:\nExpected: ${expectedStart}\nActual context:\n${formatLineContext(lines, after, after)}`);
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
      throw codedError('EDIT_ANCHOR_MISMATCH', `${prefix}expected_start mismatch at line ${start} of ${relPath}:\nExpected: ${expectedStart}\nActual context:\n${formatLineContext(lines, start, end)}`);
    }
  }
  if (expectedEnd) {
    const actualEnd = lines[end - 1] ?? '';
    if (actualEnd.trim() !== expectedEnd && !actualEnd.trim().includes(expectedEnd)) {
      throw codedError('EDIT_ANCHOR_MISMATCH', `${prefix}expected_end mismatch at line ${end} of ${relPath}:\nExpected: ${expectedEnd}\nActual context:\n${formatLineContext(lines, start, end)}`);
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
  const hadCrlf = detectMajorityCrlf(text);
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

function shiftErrorLineNumbers(msg, offset) {
  if (!offset) return msg;
  return String(msg)
    .replace(/(\b(?:lines?|Match \d+ \(line)\s+)(\d+)(?:–(\d+))?/g, (_m, pfx, n1, n2) => {
      const a = Number(n1) + offset;
      return n2 !== undefined ? `${pfx}${a}–${Number(n2) + offset}` : `${pfx}${a}`;
    })
    .replace(/(\(lines )([\d, ]+)(\))/g, (_m, pfx, list, sfx) => {
      const shifted = list.split(',').map(s => {
        const n = Number(s.trim());
        return Number.isFinite(n) ? String(n + offset) : s.trim();
      }).join(', ');
      return `${pfx}${shifted}${sfx}`;
    })
    .replace(/^(\s{2}(?:[> ] )?)(\s*\d+)(\s*[|])/gm, (_m, pfx, numStr, bar) => {
      const n = Number(numStr.trim());
      if (!Number.isFinite(n)) return _m;
      return `${pfx}${String(n + offset).padStart(numStr.length)}${bar}`;
    });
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
  const spanOffset = startIdx;

  let res;
  try {
    res = applySingleEdit(sliceText, item.old_text, item.new_text, repAll, `${prefix}[symbol ${match.name}] `, relPath);
  } catch (err) {
    const shiftedMsg = shiftErrorLineNumbers(err && err.message ? err.message : String(err), spanOffset);
    if (err && err.code) throw codedError(err.code, shiftedMsg);
    throw new Error(shiftedMsg);
  }

  const parts = [];
  if (beforeLines.length) parts.push(beforeLines.join('\n'));
  parts.push(res.text.replace(/\r\n/g, '\n'));
  if (afterLines.length) parts.push(afterLines.join('\n'));
  let updated = parts.join('\n');
  if (hadCrlf) updated = updated.replace(/\n/g, '\r\n');

  const shiftedSpans = res.spans.map(sp => ({
    ...sp,
    startLine: sp.startLine + spanOffset,
    endLine: sp.endLine + spanOffset,
    rawStartLine: sp.rawStartLine + spanOffset,
    rawEndLine: sp.rawEndLine + spanOffset
  }));
  const shiftedInfo = {
    ...res.info,
    startLine: res.info.startLine + spanOffset,
    endLine: res.info.endLine + spanOffset,
    symbol: match.name
  };
  return { text: updated, spans: shiftedSpans, info: shiftedInfo };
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
  const ctxBeforeStart = Math.max(0, prefix - 2);
  const ctxAfterEndA = Math.min(a.length, a.length - suffix + 2);
  const oldStart = ctxBeforeStart + 1;
  const oldCount = ctxAfterEndA - ctxBeforeStart;
  const newStart = ctxBeforeStart + 1;
  const newCount = (prefix - ctxBeforeStart) + midB.length + (ctxAfterEndA - (a.length - suffix));
  const out = [
    `--- a/${relPath}`,
    `+++ b/${relPath}`,
    `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`
  ];
  for (let i = ctxBeforeStart; i < prefix; i++) out.push(` ${a[i]}`);
  for (const l of midA) out.push(`-${l}`);
  for (const l of midB) out.push(`+${l}`);
  for (let i = a.length - suffix; i < ctxAfterEndA; i++) out.push(` ${a[i]}`);
  const joined = out.join('\n');
  if (joined.length <= maxChars) return joined;
  const marker = '\n[... diff preview truncated]';
  return safePrefix(joined, Math.max(0, maxChars - marker.length)) + marker;
}

function applyFileEditBatch(origText, items, relPath, {
  defaultReplaceAll = false,
  prefixOf = (idx) => (items.length > 1 ? `Edit #${idx + 1}: ` : ''),
  labelOf = (idx) => `Edit #${idx + 1}`,
  lineCoordsMode = 'original',
  filePath = ''
} = {}) {
  for (let i = 0; i < items.length; i++) {
    const it = items[i] || {};
    const prefix = prefixOf(i);
    const hasSym = it.symbol !== undefined && String(it.symbol).trim() !== '';
    if (hasSym) {
      if (it.old_text === undefined) {
        throw codedError('VALIDATION_ERROR', `${prefix}symbol requires old_text + new_text`);
      }
      if (it.start_line !== undefined || it.end_line !== undefined || it.insert_after_line !== undefined) {
        throw codedError('VALIDATION_ERROR', `${prefix}symbol cannot be combined with start_line, end_line, or insert_after_line`);
      }
    }
  }
  const isLineItem = (it) => it && it.old_text === undefined && (it.start_line !== undefined || it.insert_after_line !== undefined);
  const allLineMode = items.length > 0 && items.every(isLineItem);

  // Case 3: Explicit sequential coordinate mode (no bottom-up sort, no auto-shifting)
  if (lineCoordsMode === 'sequential') {
    let text = origText;
    const applied = [];
    let netDelta = 0;
    const collectedErrors = [];
    let totalNotFound = 0;
    for (let i = 0; i < items.length; i++) {
      const item = items[i] || {};
      const prefix = prefixOf(i);
      if (item.old_text !== undefined) {
        const o = item.old_text;
        const n = item.new_text;
        const repAll = !!(item.replace_all ?? defaultReplaceAll);
        if (typeof o !== 'string' || o.length === 0) throw new Error(`${prefix}old_text must be a non-empty string`);
        if (typeof n !== 'string') throw new Error(`${prefix}new_text must be a string`);
        let res;
        try {
          res = (item.symbol !== undefined && String(item.symbol).trim() !== '')
            ? applySymbolScopedEdit(text, item, repAll, prefix, relPath, filePath)
            : applySingleEdit(text, o, n, repAll, prefix, relPath);
        } catch (err) {
          if (items.length > 1 && err && err.code === 'EDIT_NOT_FOUND') {
            totalNotFound++;
            if (collectedErrors.length < 5) collectedErrors.push(err);
            continue;
          }
          throw err;
        }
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
        if (collectedErrors.length > 0) continue;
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
    if (collectedErrors.length === 1) throw collectedErrors[0];
    if (collectedErrors.length > 1) {
      const more = totalNotFound > collectedErrors.length ? `\n\n... (+${totalNotFound - collectedErrors.length} more failed edits)` : '';
      throw codedError('EDIT_NOT_FOUND', `Multiple edits failed in ${relPath} (${totalNotFound} failed, showing ${collectedErrors.length}):\n\n${collectedErrors.map(e => e.message).join('\n\n---\n\n')}${more}`);
    }
    return { text, applied, netDelta };
  }

  // Case 1: Pure line-range / insert-after batch in original coordinates (bottom-up splicing)
  if (allLineMode) {
    const hadCrlf = detectMajorityCrlf(origText);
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
          throw codedError('EDIT_OVERLAP', `Overlapping line edits detected between ${parsed[i].label} and ${parsed[j].label} in ${relPath}. Combine them or use non-overlapping ranges.`);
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
  const collectedErrors = [];
  let totalNotFound = 0;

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
      let res;
      try {
        res = (item.symbol !== undefined && String(item.symbol).trim() !== '')
          ? applySymbolScopedEdit(text, item, repAll, prefix, relPath, filePath)
          : applySingleEdit(text, o, n, repAll, prefix, relPath);
      } catch (err) {
        if (items.length > 1 && err && err.code === 'EDIT_NOT_FOUND') {
          totalNotFound++;
          if (collectedErrors.length < 5) collectedErrors.push(err);
          continue;
        }
        throw err;
      }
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
      if (collectedErrors.length > 0) continue;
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
          throw codedError('EDIT_OVERLAP', `Overlapping edits detected between ${h.editLabel} (original ${formatHunkOrigSpan(h)}) and ${editLabel} (original ${curDesc}) in ${relPath}. Combine them or use non-overlapping ranges.`);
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
          throw codedError(err?.code || 'EDIT_ANCHOR_MISMATCH', `${emsg}\n(Note: original target line ${origTarget} auto-shifted by ${signedShift} to line ${shiftedTarget})`);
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

  if (collectedErrors.length === 1) throw collectedErrors[0];
  if (collectedErrors.length > 1) {
    const more = totalNotFound > collectedErrors.length ? `\n\n... (+${totalNotFound - collectedErrors.length} more failed edits)` : '';
    throw codedError('EDIT_NOT_FOUND', `Multiple edits failed in ${relPath} (${totalNotFound} failed, showing ${collectedErrors.length}):\n\n${collectedErrors.map(e => e.message).join('\n\n---\n\n')}${more}`);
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

module.exports = {
  MAX_EDIT_DIFF_CHARS,
  countLineDiff,
  lineSpanAt,
  findAllOccurrences,
  findClosestRegion,
  buildDiffTextMeta,
  computeMatchHunkSpan,
  applySingleEdit,
  formatLineContext,
  parseLineRangeItem,
  applyParsedLineEdit,
  applyLineRangeEdit,
  sortAppliedHunks,
  formatHunkOrigSpan,
  recordCurrentBufferHunk,
  applyFileEditBatch,
  formatEditShiftBullets,
  formatUnifiedDiffPreview,
  detectMajorityCrlf
};
