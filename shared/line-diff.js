'use strict';

// Single source of truth for line-level LCS diffing shared by both the server
// (edit-engine line counts) and the browser dashboard (Call Detail Drawer diffs).

const MAX_LCS_CELLS = 160000;

function _splitAndTrimLines(oldStr, newStr) {
  const normOld = oldStr == null ? '' : String(oldStr).replace(/\r\n/g, '\n');
  const normNew = newStr == null ? '' : String(newStr).replace(/\r\n/g, '\n');
  const a = normOld === '' ? [] : normOld.split('\n');
  const b = normNew === '' ? [] : normNew.split('\n');
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < (a.length - prefix) &&
    suffix < (b.length - prefix) &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }
  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  return { a, b, prefix, suffix, midA, midB };
}

function countLineDiff(oldStr, newStr) {
  const { midA, midB } = _splitAndTrimLines(oldStr, newStr);
  if (midA.length === 0) return { addedLines: midB.length, removedLines: 0 };
  if (midB.length === 0) return { addedLines: 0, removedLines: midA.length };
  if (midA.length * midB.length <= MAX_LCS_CELLS) {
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

function computeLineDiff(oldText, newText, opts) {
  const { a, b, prefix, suffix, midA, midB } = _splitAndTrimLines(oldText, newText);
  const hasOldNums = !!(opts && Number.isInteger(opts.oldStartLine) && opts.oldStartLine > 0);
  const hasNewNums = !!(opts && Number.isInteger(opts.newStartLine) && opts.newStartLine > 0);
  const hasLineNums = hasOldNums || hasNewNums;
  const oldBase = hasOldNums ? opts.oldStartLine : 1;
  const newBase = hasNewNums ? opts.newStartLine : 1;

  const ops = [];
  const ctxStart = Math.max(0, prefix - 3);
  for (let i = ctxStart; i < prefix; i++) {
    ops.push({ type: 'ctx', line: a[i], oldLine: hasOldNums ? (oldBase + i) : null, newLine: hasNewNums ? (newBase + i) : null });
  }

  let curOld = oldBase + prefix;
  let curNew = newBase + prefix;
  if (midA.length === 0) {
    for (const line of midB) {
      ops.push({ type: 'add', line, oldLine: null, newLine: hasNewNums ? curNew : null });
      curNew++;
    }
  } else if (midB.length === 0) {
    for (const line of midA) {
      ops.push({ type: 'del', line, oldLine: hasOldNums ? curOld : null, newLine: null });
      curOld++;
    }
  } else if (midA.length * midB.length <= MAX_LCS_CELLS) {
    const m = midA.length;
    const n = midB.length;
    const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const rawMid = [];
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        rawMid.push({ type: 'ctx', line: midA[i], oldLine: hasOldNums ? curOld : null, newLine: hasNewNums ? curNew : null });
        curOld++; curNew++; i++; j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        rawMid.push({ type: 'del', line: midA[i], oldLine: hasOldNums ? curOld : null, newLine: null });
        curOld++; i++;
      } else {
        rawMid.push({ type: 'add', line: midB[j], oldLine: null, newLine: hasNewNums ? curNew : null });
        curNew++; j++;
      }
    }
    while (i < m) {
      rawMid.push({ type: 'del', line: midA[i++], oldLine: hasOldNums ? curOld : null, newLine: null });
      curOld++;
    }
    while (j < n) {
      rawMid.push({ type: 'add', line: midB[j++], oldLine: null, newLine: hasNewNums ? curNew : null });
      curNew++;
    }

    // Collapse long unchanged interior runs into dedicated expandable separator ops
    let runStart = 0;
    while (runStart < rawMid.length) {
      if (rawMid[runStart].type !== 'ctx') {
        ops.push(rawMid[runStart++]);
        continue;
      }
      let runEnd = runStart;
      while (runEnd < rawMid.length && rawMid[runEnd].type === 'ctx') runEnd++;
      if (runEnd - runStart > 6) {
        for (let k = runStart; k < runStart + 3; k++) ops.push(rawMid[k]);
        const hiddenOps = rawMid.slice(runStart + 3, runEnd - 3);
        ops.push({
          type: 'sep',
          hiddenCount: hiddenOps.length,
          hiddenOps,
          line: hiddenOps.length + ' unchanged line' + (hiddenOps.length === 1 ? '' : 's')
        });
        for (let k = runEnd - 3; k < runEnd; k++) ops.push(rawMid[k]);
      } else {
        for (let k = runStart; k < runEnd; k++) ops.push(rawMid[k]);
      }
      runStart = runEnd;
    }
  } else {
    for (const line of midA) {
      ops.push({ type: 'del', line, oldLine: hasOldNums ? curOld : null, newLine: null });
      curOld++;
    }
    for (const line of midB) {
      ops.push({ type: 'add', line, oldLine: null, newLine: hasNewNums ? curNew : null });
      curNew++;
    }
  }

  const sufStartA = a.length - suffix;
  const sufStartB = b.length - suffix;
  const sufCount = Math.min(3, suffix);
  for (let k = 0; k < sufCount; k++) {
    ops.push({
      type: 'ctx',
      line: a[sufStartA + k],
      oldLine: hasOldNums ? (oldBase + sufStartA + k) : null,
      newLine: hasNewNums ? (newBase + sufStartB + k) : null
    });
  }

  let adds = 0;
  let dels = 0;
  for (const op of ops) {
    if (op.type === 'add') adds++;
    else if (op.type === 'del') dels++;
  }
  return { ops, adds, dels, hasLineNums };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    countLineDiff,
    computeLineDiff
  };
}
