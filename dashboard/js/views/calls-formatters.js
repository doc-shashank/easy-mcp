function renderSummaryTokensHtml(tokens, cat){
  if (!Array.isArray(tokens) || !tokens.length) return '';
  return tokens.map(tok => {
    if (!tok || tok.s == null) return '';
    const s = String(tok.s);
    switch (tok.t) {
      case 'v': return '<span class="sum-verb' + (cat ? ' ico-' + cat : '') + '">' + esc(s) + '</span>';
      case 'r': return '<span class="sum-rest">' + esc(s) + '</span>';
      case 'sp': return ' ';
      case 'range': return '<span class="sum-range">' + esc(s) + '</span>';
      case 'add': return '<span class="sum-add">' + esc(s) + '</span>';
      case 'del': return '<span class="sum-del">' + esc(s) + '</span>';
      case 'detach': return '<span class="sum-detach">' + esc(s) + '</span>';
      default: return esc(s);
    }
  }).join('');
}

function formatCallTableSummaryHtml(c){
  if (!c) return '';
  if (c.ok === false) {
    return '<span class="sum-del">' + esc(c.error || c.summary || 'Error') + '</span>';
  }
  const tool = c.tool || '';
  const cat = TOOL_ICON_CAT[tool] || '';
  if (Array.isArray(c.summaryTokens) && c.summaryTokens.length) {
    return renderSummaryTokensHtml(c.summaryTokens, cat);
  }
  let a = {};
  if (c.argsObj && typeof c.argsObj === 'object') a = c.argsObj;
  else if (typeof c.args === 'string' && c.args.trim()) {
    try { const parsed = JSON.parse(c.args); if (parsed && typeof parsed === 'object') a = parsed; } catch {}
  }
  const m = (c.meta && typeof c.meta === 'object') ? c.meta : {};
  const tokens = buildCallSummaryTokens(tool, a, m, c.summary);
  return renderSummaryTokensHtml(tokens, cat);
}

function formatCallTime(iso){
  if (!iso) return '—';
  const d = new Date(iso);
  if (!isFinite(d.getTime())) return String(iso);
  const datePart = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  const timePart = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  return datePart + ' · ' + timePart + ' (' + timeAgo(iso) + ')';
}

function formatCallTimeHtml(iso){
  if (!iso) return '—';
  const d = new Date(iso);
  if (!isFinite(d.getTime())) return esc(String(iso));
  const datePart = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  const timePart = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  return esc(datePart + ' · ' + timePart) + ' (<span data-time-ago="' + esc(iso) + '">' + esc(timeAgo(iso)) + '</span>)';
}

function shouldShowRawJsonArgs(tool, parsedArgs, rawArgsStr){
  if (parsedArgs === null) {
    const trimmed = String(rawArgsStr || '').trim();
    return !!trimmed && trimmed !== '{}';
  }
  if (typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) return true;
  const entries = Object.entries(parsedArgs).filter(([, v]) => v !== undefined && v !== null);
  if (entries.length === 0) return false;
  const isDotPath = (v) => {
    const s = String(v).trim();
    return s === '' || s === '.' || s === './';
  };
  const keys = entries.map(([k]) => k);
  if (tool === 'list_directory') {
    const hasMeaningful = entries.some(([k, v]) => {
      if (k === 'path') return !isDotPath(v);
      if (k === 'depth') return Number(v) !== 1;
      return true;
    });
    return hasMeaningful;
  }
  if (tool === 'git') {
    const act = parsedArgs.action;
    if (act === 'status' || act === 'branches') {
      return entries.some(([k]) => k !== 'action');
    }
    if (act === 'diff') {
      return entries.some(([k, v]) => {
        if (k === 'action') return false;
        if (k === 'path') return !isDotPath(v);
        if (k === 'staged' || k === 'stat_only') return !!v;
        return true;
      });
    }
    if (act === 'log') {
      return entries.some(([k, v]) => {
        if (k === 'action') return false;
        return k === 'path' ? !isDotPath(v) : true;
      });
    }
    if (act === 'show') {
      return entries.some(([k, v]) => {
        if (k === 'action') return false;
        if (k === 'patch') return !!v;
        if (k === 'ref') return String(v).trim() !== '';
        return true;
      });
    }
  }
  if (tool === 'background_job' && parsedArgs.action === 'list') {
    return entries.some(([k]) => k !== 'action');
  }
  if (keys.length === 1 && keys[0] === 'path' && isDotPath(parsedArgs.path)) {
    return false;
  }
  return true;
}

function getPreferredDiffMode(){
  try {
    if (typeof localStorage !== 'undefined') {
      return localStorage.getItem('emcp-diff-mode') === 'split' ? 'split' : 'unified';
    }
  } catch {}
  return 'unified';
}

function setPreferredDiffMode(mode){
  const norm = mode === 'split' ? 'split' : 'unified';
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('emcp-diff-mode', norm);
    }
  } catch {}
  return norm;
}

function isPathRevertedInEntries(pathStr, entries, callReverted){
  if (callReverted) return true;
  if (!pathStr || !Array.isArray(entries) || !entries.length) return false;
  const norm = (s) => String(s || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  const target = norm(pathStr);
  if (!target) return false;
  return entries.some(e => e && e.reverted && (norm(e.rel) === target || norm(e.dstRel) === target || norm(e.srcRel) === target));
}

function computeInlineDiffHtml(oldLine, newLine){
  const aStr = oldLine == null ? '' : String(oldLine);
  const bStr = newLine == null ? '' : String(newLine);
  if (aStr === bStr) return { oldHtml: esc(aStr), newHtml: esc(bStr), changed: false };
  if (!aStr || !bStr || aStr.length > 400 || bStr.length > 400) {
    return { oldHtml: esc(aStr), newHtml: esc(bStr), changed: false };
  }
  const tokA = aStr.match(/\w+|\s+|[^\w\s]+/g) || [];
  const tokB = bStr.match(/\w+|\s+|[^\w\s]+/g) || [];
  let pre = 0;
  while (pre < tokA.length && pre < tokB.length && tokA[pre] === tokB[pre]) pre++;
  let suf = 0;
  while (suf < (tokA.length - pre) && suf < (tokB.length - pre) && tokA[tokA.length - 1 - suf] === tokB[tokB.length - 1 - suf]) {
    suf++;
  }
  const midA = tokA.slice(pre, tokA.length - suf);
  const midB = tokB.slice(pre, tokB.length - suf);
  const m = midA.length;
  const n = midB.length;
  if (m * n > 16000) {
    return { oldHtml: esc(aStr), newHtml: esc(bStr), changed: false };
  }

  const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : (dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1]);
    }
  }
  const oldSegs = [];
  const newSegs = [];
  const pushSeg = (arr, same, text) => {
    if (!text) return;
    if (arr.length && arr[arr.length - 1].same === same) arr[arr.length - 1].text += text;
    else arr.push({ same, text });
  };

  let sharedChars = 0;
  for (let k = 0; k < pre; k++) {
    sharedChars += tokA[k].length;
    pushSeg(oldSegs, true, tokA[k]);
    pushSeg(newSegs, true, tokB[k]);
  }
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (midA[i] === midB[j]) {
      sharedChars += midA[i].length;
      pushSeg(oldSegs, true, midA[i]);
      pushSeg(newSegs, true, midB[j]);
      i++; j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      pushSeg(oldSegs, false, midA[i++]);
    } else {
      pushSeg(newSegs, false, midB[j++]);
    }
  }
  while (i < m) pushSeg(oldSegs, false, midA[i++]);
  while (j < n) pushSeg(newSegs, false, midB[j++]);
  for (let k = 0; k < suf; k++) {
    const t = tokA[tokA.length - suf + k];
    sharedChars += t.length;
    pushSeg(oldSegs, true, t);
    pushSeg(newSegs, true, t);
  }

  const maxLen = Math.max(aStr.length, bStr.length);
  if (maxLen > 0 && (sharedChars / maxLen) < 0.25) {
    return { oldHtml: esc(aStr), newHtml: esc(bStr), changed: false };
  }
  const renderSegs = (segs, cls) => segs.map(s => s.same ? esc(s.text) : '<mark class="' + cls + '">' + esc(s.text) + '</mark>').join('');
  return {
    oldHtml: renderSegs(oldSegs, 'diff-word-del'),
    newHtml: renderSegs(newSegs, 'diff-word-add'),
    changed: true
  };
}

function computeLineDiff(oldText, newText, opts){
  const oldStr = oldText == null ? '' : String(oldText).replace(/\r\n/g, '\n');
  const newStr = newText == null ? '' : String(newText).replace(/\r\n/g, '\n');
  const a = oldStr === '' ? [] : oldStr.split('\n');
  const b = newStr === '' ? [] : newStr.split('\n');
  const hasOldNums = !!(opts && Number.isInteger(opts.oldStartLine) && opts.oldStartLine > 0);
  const hasNewNums = !!(opts && Number.isInteger(opts.newStartLine) && opts.newStartLine > 0);
  const hasLineNums = hasOldNums || hasNewNums;
  const oldBase = hasOldNums ? opts.oldStartLine : 1;
  const newBase = hasNewNums ? opts.newStartLine : 1;

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < (a.length - prefix) && suffix < (b.length - prefix) && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
    suffix++;
  }
  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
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
  } else if (midA.length * midB.length <= 160000) {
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

function annotateInlineDiffOps(ops){
  const out = ops.map(op => ({ ...op }));
  for (let i = 0; i < out.length; i++) {
    if (out[i].type !== 'del') continue;
    const delStart = i;
    while (i < out.length && out[i].type === 'del') i++;
    const addStart = i;
    while (i < out.length && out[i].type === 'add') i++;
    const delLen = addStart - delStart;
    const addLen = i - addStart;
    const pairCount = Math.min(delLen, addLen);
    for (let k = 0; k < pairCount; k++) {
      const res = computeInlineDiffHtml(out[delStart + k].line, out[addStart + k].line);
      if (res.changed) {
        out[delStart + k]._html = res.oldHtml;
        out[addStart + k]._html = res.newHtml;
      }
    }
    i--;
  }
  return out;
}

function renderDiffChevronSvg(){
  return '<svg class="diff-chevron" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>';
}

function renderOpsDiffBlock(label, rawOps, statsObj, opts){
  const o = (opts && typeof opts === 'object') ? opts : {};
  const ops = annotateInlineDiffOps(Array.isArray(rawOps) ? rawOps : []);
  const adds = Number(statsObj?.adds || 0);
  const dels = Number(statsObj?.dels || 0);
  const hasLineNums = !!statsObj?.hasLineNums;
  const PREVIEW_CAP = 250;

  const renderUnifiedLine = (op, sepCounter) => {
    if (op.type === 'sep') {
      if (Array.isArray(op.hiddenOps) && op.hiddenOps.length) {
        const sid = 'u-' + (sepCounter.n++);
        const hiddenHtml = op.hiddenOps.map(h => renderUnifiedLine(h, sepCounter)).join('');
        return '<div class="diff-sep-wrap" data-sep-id="' + sid + '">' +
          '<button type="button" class="diff-sep-row is-expandable" data-diff-sep="1" data-sep-id="' + sid + '">⋯ ' + esc(op.line) + ' — click to expand</button>' +
          '<div class="diff-sep-hidden" style="display:none">' + hiddenHtml + '</div>' +
          '</div>';
      }
      return '<div class="diff-sep-row diff-hunk-hdr">' + esc(op.line) + '</div>';
    }
    if (op.type === 'meta') {
      return '<div class="diff-line diff-meta"><span class="diff-code">' + esc(op.line) + '</span></div>';
    }
    const cls = op.type === 'del' ? 'diff-del' : (op.type === 'add' ? 'diff-add' : 'diff-ctx');
    const sign = op.type === 'del' ? '-' : (op.type === 'add' ? '+' : ' ');
    const gutter = hasLineNums
      ? '<span class="diff-gutter" aria-hidden="true">' +
          '<span class="diff-ln diff-ln-old">' + (op.oldLine != null ? esc(op.oldLine) : '') + '</span>' +
          '<span class="diff-ln diff-ln-new">' + (op.newLine != null ? esc(op.newLine) : '') + '</span>' +
          '<span class="diff-sign">' + sign + '</span>' +
        '</span>'
      : '<span class="diff-gutter diff-gutter-compact" aria-hidden="true"><span class="diff-sign">' + sign + '</span></span>';
    const codeHtml = op._html !== undefined ? op._html : esc(op.line);
    return '<div class="diff-line ' + cls + '">' + gutter + '<span class="diff-code">' + codeHtml + '</span></div>';
  };

  const renderSplitCell = (side, op, rowIdx) => {
    const rowAttr = ' data-split-row="' + rowIdx + '"';
    if (!op) {
      const emptyGutter = hasLineNums
        ? '<span class="diff-gutter diff-gutter-split" aria-hidden="true"><span class="diff-ln"></span><span class="diff-sign"> </span></span>'
        : '<span class="diff-gutter diff-gutter-compact" aria-hidden="true"><span class="diff-sign"> </span></span>';
      return '<div class="diff-line diff-split-row diff-empty-slot"' + rowAttr + '>' + emptyGutter + '<span class="diff-code">&nbsp;</span></div>';
    }
    if (op.type === 'meta') {
      return '<div class="diff-line diff-split-row diff-meta"' + rowAttr + '><span class="diff-code">' + esc(op.line) + '</span></div>';
    }
    const cls = op.type === 'del' ? 'diff-del' : (op.type === 'add' ? 'diff-add' : 'diff-ctx');
    const sign = op.type === 'del' ? '-' : (op.type === 'add' ? '+' : ' ');
    const ln = side === 'left' ? op.oldLine : op.newLine;
    const gutter = hasLineNums
      ? '<span class="diff-gutter diff-gutter-split" aria-hidden="true">' +
          '<span class="diff-ln">' + (ln != null ? esc(ln) : '') + '</span>' +
          '<span class="diff-sign">' + sign + '</span>' +
        '</span>'
      : '<span class="diff-gutter diff-gutter-compact" aria-hidden="true"><span class="diff-sign">' + sign + '</span></span>';
    const codeHtml = op._html !== undefined ? op._html : esc(op.line);
    return '<div class="diff-line diff-split-row ' + cls + '"' + rowAttr + '>' + gutter + '<span class="diff-code">' + codeHtml + '</span></div>';
  };

  const uSep = { n: 0 };
  const headOps = ops.slice(0, PREVIEW_CAP);
  const restOps = ops.slice(PREVIEW_CAP);
  const headHtml = headOps.map(op => renderUnifiedLine(op, uSep)).join('');
  const restHtml = restOps.length
    ? '<div class="diff-lines-rest" style="display:none">' + restOps.map(op => renderUnifiedLine(op, uSep)).join('') + '</div>'
    : '';

  // Build side-by-side split view across full ops first so del+add hunks crossing PREVIEW_CAP stay aligned
  const splitLeft = [];
  const splitRight = [];
  let splitRowIdx = 0;
  let splitSepIdx = 0;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op.type === 'sep') {
      if (Array.isArray(op.hiddenOps) && op.hiddenOps.length) {
        const sid = 's-' + (splitSepIdx++);
        const lHidden = [];
        const rHidden = [];
        for (const h of op.hiddenOps) {
          const rIdx = 'h' + sid + '-' + (splitRowIdx++);
          lHidden.push(renderSplitCell('left', h, rIdx));
          rHidden.push(renderSplitCell('right', h, rIdx));
        }
        const sepBtn = '<button type="button" class="diff-sep-row is-expandable" data-diff-sep="1" data-sep-id="' + sid + '">⋯ ' + esc(op.line) + ' — expand</button>';
        splitLeft.push('<div class="diff-sep-wrap" data-sep-id="' + sid + '">' + sepBtn + '<div class="diff-sep-hidden" style="display:none">' + lHidden.join('') + '</div></div>');
        splitRight.push('<div class="diff-sep-wrap" data-sep-id="' + sid + '">' + sepBtn + '<div class="diff-sep-hidden" style="display:none">' + rHidden.join('') + '</div></div>');
      } else {
        const hunkDiv = '<div class="diff-sep-row diff-hunk-hdr">' + esc(op.line) + '</div>';
        splitLeft.push(hunkDiv);
        splitRight.push(hunkDiv);
      }
    } else if (op.type === 'ctx' || op.type === 'meta') {
      const rIdx = splitRowIdx++;
      splitLeft.push(renderSplitCell('left', op, rIdx));
      splitRight.push(renderSplitCell('right', op, rIdx));
    } else if (op.type === 'del') {
      const delRun = [];
      while (i < ops.length && ops[i].type === 'del') delRun.push(ops[i++]);
      const addRun = [];
      while (i < ops.length && ops[i].type === 'add') addRun.push(ops[i++]);
      i--;
      const rows = Math.max(delRun.length, addRun.length);
      for (let r = 0; r < rows; r++) {
        const rIdx = splitRowIdx++;
        splitLeft.push(renderSplitCell('left', r < delRun.length ? delRun[r] : null, rIdx));
        splitRight.push(renderSplitCell('right', r < addRun.length ? addRun[r] : null, rIdx));
      }
    } else if (op.type === 'add') {
      const rIdx = splitRowIdx++;
      splitLeft.push(renderSplitCell('left', null, rIdx));
      splitRight.push(renderSplitCell('right', op, rIdx));
    }
  }

  const splitTotal = splitLeft.length;
  const splitLeftHead = splitLeft.slice(0, PREVIEW_CAP).join('');
  const splitRightHead = splitRight.slice(0, PREVIEW_CAP).join('');
  const splitLeftRestRows = splitLeft.slice(PREVIEW_CAP);
  const splitRightRestRows = splitRight.slice(PREVIEW_CAP);
  const splitRestCount = splitLeftRestRows.length;
  const uniRestCount = restOps.length;
  const splitLeftRest = splitRestCount ? '<div class="diff-lines-rest" style="display:none">' + splitLeftRestRows.join('') + '</div>' : '';
  const splitRightRest = splitRightRestRows.length ? '<div class="diff-lines-rest" style="display:none">' + splitRightRestRows.join('') + '</div>' : '';

  const startSplit = (o.defaultMode || getPreferredDiffMode()) === 'split';
  const splitHtml = '<div class="diff-body diff-split" style="display:' + (startSplit ? 'grid' : 'none') + '">' +
    '<div class="diff-split-col">' + (splitLeftHead || '<div class="diff-line diff-ctx"><span class="diff-code">(none)</span></div>') + splitLeftRest + '</div>' +
    '<div class="diff-split-col">' + (splitRightHead || '<div class="diff-line diff-ctx"><span class="diff-code">(none)</span></div>') + splitRightRest + '</div>' +
    '</div>';

  let expandBtn = '';
  if (uniRestCount > 0 || splitRestCount > 0) {
    const activeTotal = startSplit ? splitTotal : ops.length;
    const activeRest = startSplit ? splitRestCount : uniRestCount;
    expandBtn = '<button type="button" class="diff-expand-btn" data-diff-expand="1"' +
      ' data-uni-total="' + ops.length + '" data-uni-rest="' + uniRestCount + '"' +
      ' data-split-total="' + splitTotal + '" data-split-rest="' + splitRestCount + '"' +
      (activeRest === 0 ? ' style="display:none"' : '') + '>' +
      'Show all ' + activeTotal + ' lines (+' + activeRest + ' more)</button>';
  }

  const notes = [];
  if (o.note) notes.push(String(o.note));
  if (o.removedTruncated || o.insertedTruncated) {
    const capNum = Number(o.truncationCap) || 16000;
    notes.push('Preview truncated at ' + capNum.toLocaleString('en-US') + ' chars per side for large edit.');
  }
  const notesHtml = notes.map(n => '<div class="diff-note">' + esc(n) + '</div>').join('');

  const badges = [];
  if (Array.isArray(o.badges)) {
    for (const b of o.badges) {
      if (!b || !b.text) continue;
      const v = (b.variant === 'ok' || b.variant === 'err' || b.variant === 'warn' || b.variant === 'info') ? b.variant : 'info';
      badges.push('<span class="diff-badge diff-badge-' + v + '">' + esc(b.text) + '</span>');
    }
  }
  if (o.occurrences != null && Number(o.occurrences) > 1) {
    badges.push('<span class="diff-badge diff-badge-info">×' + esc(o.occurrences) + ' occurrences</span>');
  }

  const collapsible = !!o.collapsible || !!o.collapsed;
  const collapsed = !!o.collapsed;
  const collapseBtn = collapsible
    ? '<button type="button" class="diff-collapse-btn" data-diff-collapse="1" aria-expanded="' + (collapsed ? 'false' : 'true') + '" title="' + (collapsed ? 'Expand diff' : 'Collapse diff') + '">' + renderDiffChevronSvg() + '</button>'
    : '';
  const copyBtn = (typeof o.copyText === 'string' && o.copyText.length > 0)
    ? '<button type="button" class="diff-tool-btn" data-copy-text="' + esc(o.copyText) + '" title="' + esc(o.copyTitle || 'Copy updated content') + '">Copy</button>'
    : '';
  const controlsHtml = '<span class="diff-hdr-right">' +
    copyBtn +
    '<button type="button" class="diff-tool-btn" data-diff-wrap="1" aria-pressed="false" title="Toggle line wrapping">Wrap</button>' +
    '<button type="button" class="diff-mode-btn" data-diff-mode="1" title="Toggle Unified / Split diff view">' + (startSplit ? 'Unified' : 'Split') + '</button>' +
    '<span class="diff-stats"><span class="diff-stat-add">+' + adds + '</span><span class="diff-stat-del">-' + dels + '</span></span>' +
    '</span>';

  const blockCls = 'diff-block' +
    (o.unapplied ? ' is-unapplied' : '') +
    (collapsed ? ' is-collapsed' : '');
  const emptyText = o.emptyText || '(no changes)';

  return '<div class="' + blockCls + '" data-diff-mode-cur="' + (startSplit ? 'split' : 'unified') + '">' +
    '<div class="diff-hdr">' +
      '<span class="diff-hdr-left">' + collapseBtn + '<span class="diff-title" title="' + esc(label) + '">' + esc(label) + '</span>' + badges.join('') + '</span>' +
      controlsHtml +
    '</div>' +
    '<div class="diff-content">' +
      '<div class="diff-body diff-unified" style="display:' + (startSplit ? 'none' : 'block') + '">' + (headHtml || '<div class="diff-line diff-ctx"><span class="diff-code">' + esc(emptyText) + '</span></div>') + restHtml + '</div>' +
      splitHtml +
      notesHtml +
      expandBtn +
    '</div>' +
    '</div>';
}

function renderDiffBlock(label, oldText, newText, opts){
  const o = (opts && typeof opts === 'object') ? opts : {};
  const diff = computeLineDiff(oldText, newText, {
    oldStartLine: o.oldStartLine,
    newStartLine: o.newStartLine
  });
  const copyText = o.copyText !== undefined
    ? o.copyText
    : (o.copyOld ? (oldText == null ? '' : String(oldText)) : (newText == null ? '' : String(newText)));
  return renderOpsDiffBlock(label, diff.ops, diff, {
    ...o,
    copyText,
    copyTitle: o.copyTitle || (o.copyOld ? 'Copy removed content' : 'Copy updated content')
  });
}

function parseUnifiedGitDiff(rawText){
  const text = String(rawText || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const trailingNotes = [];
  while (lines.length > 0) {
    const tail = lines[lines.length - 1];
    if (tail === '') { lines.pop(); continue; }
    if (/^\[(?:note:|output truncated\b)/i.test(tail)) {
      trailingNotes.unshift(lines.pop());
      continue;
    }
    break;
  }

  const preambleLines = [];
  const files = [];
  let cur = null;
  let oldLn = 0;
  let newLn = 0;
  let inHunk = false;

  const parseGitHeaderPath = (hdr) => {
    const rest = hdr.slice('diff --git '.length);
    const quoted = rest.match(/^"a\/((?:[^"\\]|\\.)+)"\s+"b\/((?:[^"\\]|\\.)+)"$/);
    if (quoted) return { oldPath: quoted[1].replace(/\\(.)/g, '$1'), newPath: quoted[2].replace(/\\(.)/g, '$1') };
    const plain = rest.match(/^a\/(.+?)\s+b\/(.+)$/);
    if (plain) return { oldPath: plain[1], newPath: plain[2] };
    return { oldPath: rest, newPath: rest };
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('diff --git ')) {
      const { oldPath, newPath } = parseGitHeaderPath(line);
      cur = {
        oldPath,
        newPath,
        status: 'modified',
        binary: false,
        binaryNote: '',
        ops: [],
        adds: 0,
        dels: 0,
        hunkCount: 0
      };
      files.push(cur);
      inHunk = false;
      continue;
    }
    if (!cur) {
      preambleLines.push(line);
      continue;
    }
    if (!inHunk) {
      if (line.startsWith('new file mode ')) { cur.status = 'created'; continue; }
      if (line.startsWith('deleted file mode ')) { cur.status = 'deleted'; continue; }
      if (line.startsWith('rename from ')) { cur.status = 'renamed'; cur.oldPath = line.slice('rename from '.length); continue; }
      if (line.startsWith('rename to ')) { cur.status = 'renamed'; cur.newPath = line.slice('rename to '.length); continue; }
      if (/^Binary files .* differ$/.test(line) || line === 'GIT binary patch') {
        cur.binary = true;
        cur.binaryNote = line;
        continue;
      }
      if (line.startsWith('@@ ')) {
        // fall through to hunk header parser below
      } else {
        continue;
      }
    }
    if (line.startsWith('@@ ')) {
      const hm = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/);
      if (hm) {
        oldLn = Number(hm[1]);
        newLn = Number(hm[2]);
        inHunk = true;
        cur.hunkCount++;
        const fnCtx = (hm[3] || '').trim();
        cur.ops.push({
          type: 'sep',
          hunkHeader: true,
          line: fnCtx ? ('@@ -' + hm[1] + ' +' + hm[2] + ' @@ ' + fnCtx) : ('@@ -' + hm[1] + ' +' + hm[2] + ' @@')
        });
        continue;
      }
    }
    if (inHunk) {
      if (line.startsWith('+')) {
        cur.ops.push({ type: 'add', line: line.slice(1), oldLine: null, newLine: newLn++ });
        cur.adds++;
      } else if (line.startsWith('-')) {
        cur.ops.push({ type: 'del', line: line.slice(1), oldLine: oldLn++, newLine: null });
        cur.dels++;
      } else if (line.startsWith(' ')) {
        cur.ops.push({ type: 'ctx', line: line.slice(1), oldLine: oldLn++, newLine: newLn++ });
      } else if (line.startsWith('\\ ')) {
        cur.ops.push({ type: 'meta', line: line.slice(2), oldLine: null, newLine: null });
      } else if (line === '') {
        cur.ops.push({ type: 'ctx', line: '', oldLine: oldLn++, newLine: newLn++ });
      }
    }
  }

  return {
    preamble: preambleLines.join('\n').trim(),
    files,
    notes: trailingNotes
  };
}

function renderGitDiffResult(resultStr, meta){
  const parsed = parseUnifiedGitDiff(resultStr);
  if (!parsed.files.length) return '';
  let out = '';
  if (parsed.preamble) {
    const preRows = Math.min(10, Math.max(2, parsed.preamble.split('\n').length));
    out += detailTextareaRow(meta && meta.action === 'show' ? 'Commit' : 'Summary', parsed.preamble, { wrap: false, rows: preRows, copyable: true });
  }
  const multi = parsed.files.length > 1;
  const blocks = parsed.files.map((f, idx) => {
    const label = f.status === 'renamed' && f.oldPath !== f.newPath
      ? (f.oldPath + ' → ' + f.newPath)
      : (f.newPath || f.oldPath || '(file)');
    const badges = [];
    if (f.status === 'created') badges.push({ text: 'Created', variant: 'ok' });
    else if (f.status === 'deleted') badges.push({ text: 'Deleted', variant: 'err' });
    else if (f.status === 'renamed') badges.push({ text: 'Renamed', variant: 'info' });
    if (f.binary) badges.push({ text: 'Binary', variant: 'info' });
    if (f.binary) {
      return '<div class="diff-block"><div class="diff-hdr">' +
        '<span class="diff-hdr-left"><span class="diff-title" title="' + esc(label) + '">' + esc(label) + '</span>' +
        badges.map(b => '<span class="diff-badge diff-badge-' + b.variant + '">' + esc(b.text) + '</span>').join('') +
        '</span></div><div class="diff-note">' + esc(f.binaryNote || 'Binary file changed.') + '</div></div>';
    }
    const copyLines = f.ops.filter(op => op.type === 'add' || op.type === 'ctx').map(op => op.line);
    return renderOpsDiffBlock(label, f.ops, { adds: f.adds, dels: f.dels, hasLineNums: true }, {
      badges,
      collapsible: multi,
      collapsed: parsed.files.length > 5 && idx >= 3,
      copyText: copyLines.length ? copyLines.join('\n') : '',
      copyTitle: 'Copy visible new lines'
    });
  });
  const notesHtml = parsed.notes.map(n => '<div class="diff-note" style="margin-top:6px;border:1px solid var(--border);border-radius:6px;">' + esc(n) + '</div>').join('');
  out += detailHtmlRow('Diff (' + parsed.files.length + ' file' + (parsed.files.length === 1 ? '' : 's') + ')', blocks.join('') + notesHtml);
  return out;
}

const BATCH_AUTO_OPEN_WRITE_TOOLS = new Set(['edit_file', 'edit_files', 'replace_in_files', 'write_file', 'write_files', 'delete_file']);

function parseBatchStepOutputs(resultStr){
  const out = {};
  if (typeof resultStr !== 'string' || !resultStr) return out;
  const headerRe = /(?:^|\r?\n)=== \[(\d+)\/\d+\][^\r\n]* ===\r?\n/g;
  const matches = [];
  let m;
  while ((m = headerRe.exec(resultStr)) !== null) {
    matches.push({
      stepNum: Number(m[1]),
      headerStart: m.index,
      bodyStart: m.index + m[0].length
    });
  }
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    const nextStart = i + 1 < matches.length ? matches[i + 1].headerStart : resultStr.length;
    let body = resultStr.slice(cur.bodyStart, nextStart);
    if (i + 1 < matches.length) {
      body = body.replace(/\r?\n$/, '');
    }
    if (Number.isInteger(cur.stepNum) && cur.stepNum > 0) {
      out[cur.stepNum] = body;
    }
  }
  return out;
}

function mergeLiveBatchSteps(parsedArgs, liveSteps, totalSteps){
  const calls = (parsedArgs && Array.isArray(parsedArgs.calls)) ? parsedArgs.calls : [];
  const liveList = Array.isArray(liveSteps) ? liveSteps : [];
  const liveByIdx = new Map();
  let maxLiveIdx = 0;
  for (const ls of liveList) {
    if (!ls) continue;
    const idx = Number(ls.index);
    if (Number.isInteger(idx) && idx > 0) {
      liveByIdx.set(idx, ls);
      if (idx > maxLiveIdx) maxLiveIdx = idx;
    }
  }
  const count = Math.max(calls.length, Number(totalSteps) || 0, maxLiveIdx);
  const out = [];
  for (let i = 1; i <= count; i++) {
    const planned = calls[i - 1] || null;
    const live = liveByIdx.get(i) || null;
    const plannedArgs = (planned && planned.arguments && typeof planned.arguments === 'object') ? planned.arguments : {};
    const liveArgs = (live && live.argsObj && typeof live.argsObj === 'object') ? live.argsObj : {};
    const mergedArgs = Object.keys(plannedArgs).length ? { ...liveArgs, ...plannedArgs } : liveArgs;
    if (live) {
      const running = !!(live.running || live.status === 'running');
      const skipped = !running && !!(live.skipped || live.status === 'skipped');
      const ok = running ? null : (skipped ? false : (live.ok !== false));
      out.push({
        index: i,
        id: live.id || planned?.id || '',
        tool: live.tool || planned?.tool || '(unknown)',
        status: running ? 'running' : (skipped ? 'skipped' : (ok ? 'ok' : 'error')),
        running,
        ok,
        skipped,
        ms: live.ms != null ? live.ms : null,
        offsetMs: live.offsetMs != null ? live.offsetMs : null,
        summary: live.summary || '',
        error: live.error || '',
        args: mergedArgs,
        meta: (live.meta && typeof live.meta === 'object') ? live.meta : null
      });
    } else {
      out.push({
        index: i,
        id: planned?.id || '',
        tool: planned?.tool || '(unknown)',
        status: 'pending',
        running: false,
        ok: null,
        skipped: false,
        ms: null,
        offsetMs: null,
        summary: '',
        error: '',
        args: mergedArgs,
        meta: null
      });
    }
  }
  return out;
}

function getBatchStepRevertState(step, entries, callReverted){
  if (!step || !WRITE_TOOL_NAMES.has(step.tool) || step.ok === false || step.skipped) return '';
  if (callReverted) return 'all';
  if (!Array.isArray(entries) || !entries.length) return '';
  const m = (step.meta && typeof step.meta === 'object') ? step.meta : {};
  const a = (step.args && typeof step.args === 'object') ? step.args : {};
  const rawPaths = [];
  if (m.path) rawPaths.push(m.path);
  else if (a.path) rawPaths.push(a.path);
  if (Array.isArray(m.files)) {
    for (const f of m.files) if (f && f.path) rawPaths.push(f.path);
  }
  if (Array.isArray(a.files)) {
    for (const f of a.files) if (f && f.path) rawPaths.push(f.path);
  }
  if (Array.isArray(a.edits)) {
    for (const e of a.edits) if (e && e.path) rawPaths.push(e.path);
  }
  if (step.tool === 'move_file') {
    if (m.from || a.from) rawPaths.push(m.from || a.from);
    if (m.to || a.to) rawPaths.push(m.to || a.to);
  }
  const seen = new Set();
  const uniquePaths = [];
  for (const p of rawPaths) {
    const s = String(p || '').trim();
    if (!s) continue;
    const key = s.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      uniquePaths.push(s);
    }
  }
  if (!uniquePaths.length) return '';
  let revCnt = 0;
  for (const p of uniquePaths) {
    if (isPathRevertedInEntries(p, entries, false)) revCnt++;
  }
  if (revCnt === uniquePaths.length) return 'all';
  if (revCnt > 0) return 'partial';
  return '';
}

function renderBatchStepsSection(tool, parsedArgs, meta, ctx){
  const a = (parsedArgs && typeof parsedArgs === 'object') ? parsedArgs : {};
  const m = (meta && typeof meta === 'object') ? meta : {};
  const c = (ctx && typeof ctx === 'object') ? ctx : {};
  const isLive = !!c.isLive;
  const stepsForView = isLive
    ? mergeLiveBatchSteps(a, c.liveSteps || m.steps || [], c.totalSteps ?? m.totalCount)
    : (Array.isArray(m.steps) && m.steps.length
      ? m.steps
      : (Array.isArray(a.calls)
        ? a.calls.map((call, idx) => ({
            index: idx + 1,
            id: call?.id || '',
            tool: call?.tool || '(unknown)',
            ok: null,
            skipped: false,
            ms: null,
            offsetMs: null,
            summary: '',
            args: call?.arguments || {},
            meta: null
          }))
        : []));

  const modeLabel = m.mode || a.mode || 'parallel_reads';
  if (!stepsForView.length) {
    return detailMetaGrid([
      { k: 'Mode', v: modeLabel + (m.stopOnError != null ? ' · stop_on_error: ' + m.stopOnError : '') }
    ]);
  }

  const needsFallbackParse = !isLive && typeof c.result === 'string' && c.result.length > 0 &&
    stepsForView.some(st => st && st.ok === true && !st.skipped && typeof st.output !== 'string');
  const parsedFallbackOutputs = needsFallbackParse ? parseBatchStepOutputs(c.result) : {};

  let okCount = 0;
  let errCount = 0;
  let skipCount = 0;
  let runCount = 0;
  let writeCount = 0;
  let autoOpenWriteCount = 0;
  let hasOffsetData = false;
  let maxStepEndMs = 0;

  for (const st of stepsForView) {
    if (!st) continue;
    const stTool = st.tool || '';
    const isRunning = !!(st.running || st.status === 'running');
    if (isRunning) runCount++;
    else if (st.skipped) skipCount++;
    else if (st.ok === true) okCount++;
    else if (st.ok === false) errCount++;
    if (WRITE_TOOL_NAMES.has(stTool)) writeCount++;
    if (BATCH_AUTO_OPEN_WRITE_TOOLS.has(stTool)) autoOpenWriteCount++;
    if (st.offsetMs != null && Number.isFinite(Number(st.offsetMs))) {
      hasOffsetData = true;
      const endMs = Math.max(0, Number(st.offsetMs)) + Math.max(0, Number(st.ms || 0));
      if (endMs > maxStepEndMs) maxStepEndMs = endMs;
    }
  }

  const totalCount = stepsForView.length;
  const doneCount = okCount + errCount + skipCount;
  const timelineTotalMs = Math.max(
    Number(c.totalMs || m.totalMs || c.elapsedMs || 0),
    maxStepEndMs
  );
  const showWaterfall = hasOffsetData && timelineTotalMs > 0 && totalCount > 1;
  const autoOpenWrites = !isLive && autoOpenWriteCount > 0 && autoOpenWriteCount <= 2;
  const activeFilter = (c.activeFilter === 'writes' && writeCount > 0)
    ? 'writes'
    : ((c.activeFilter === 'errors' && errCount > 0) ? 'errors' : 'all');
  const preservedOpen = c.preservedOpenIndices instanceof Set ? c.preservedOpenIndices : null;

  const statParts = ['<span class="batch-bar-mode mono">' + esc(modeLabel) + '</span>'];
  if (isLive) {
    statParts.push('<span>' + doneCount + '/' + totalCount + ' done</span>');
    if (runCount > 0) statParts.push('<span class="batch-bar-run">' + runCount + ' running</span>');
  } else if (m.totalCount != null || doneCount > 0) {
    const okNum = m.okCount != null ? m.okCount : okCount;
    const totNum = m.totalCount != null ? m.totalCount : totalCount;
    statParts.push('<span class="' + (errCount > 0 ? '' : 'batch-bar-ok') + '">' + esc(okNum) + '/' + esc(totNum) + ' succeeded</span>');
  } else {
    statParts.push('<span>' + totalCount + ' step' + (totalCount === 1 ? '' : 's') + '</span>');
  }
  if (errCount > 0) statParts.push('<span class="batch-bar-err">' + errCount + ' failed</span>');
  if (skipCount > 0) statParts.push('<span class="muted">' + skipCount + ' skipped</span>');

  const showFilters = (writeCount > 0 && writeCount < totalCount) || (errCount > 0 && errCount < totalCount);
  const filterBtnsHtml = showFilters
    ? '<span class="batch-filter-group" role="group" aria-label="Filter batch steps">' +
      '<button type="button" class="diff-tool-btn' + (activeFilter === 'all' ? ' is-active' : '') + '" data-batch-filter="all" aria-pressed="' + (activeFilter === 'all' ? 'true' : 'false') + '">All (' + totalCount + ')</button>' +
      (writeCount > 0 ? '<button type="button" class="diff-tool-btn' + (activeFilter === 'writes' ? ' is-active' : '') + '" data-batch-filter="writes" aria-pressed="' + (activeFilter === 'writes' ? 'true' : 'false') + '">Writes (' + writeCount + ')</button>' : '') +
      (errCount > 0 ? '<button type="button" class="diff-tool-btn' + (activeFilter === 'errors' ? ' is-active' : '') + '" data-batch-filter="errors" aria-pressed="' + (activeFilter === 'errors' ? 'true' : 'false') + '">Errors (' + errCount + ')</button>' : '') +
      '</span>'
    : '';

  const controlsHtml =
    '<div class="batch-summary-controls">' +
    filterBtnsHtml +
    '<button type="button" class="diff-tool-btn" data-batch-toggle-all="expand">Expand all</button>' +
    '<button type="button" class="diff-tool-btn" data-batch-toggle-all="collapse">Collapse all</button>' +
    '</div>';

  const summaryBarHtml =
    '<div class="batch-summary-bar">' +
    '<div class="batch-summary-stats">' + statParts.join('<span class="batch-bar-sep">·</span>') + '</div>' +
    controlsHtml +
    '</div>';

  const cardsHtml = stepsForView.map((st, idx) => {
    const stTool = st.tool || '(unknown)';
    const stepNum = st.index || (idx + 1);
    const isRunning = !!(st.running || st.status === 'running');
    const isSkipped = !isRunning && !!st.skipped;
    const isErr = !isRunning && !isSkipped && st.ok === false;
    const isOk = !isRunning && !isSkipped && st.ok === true;
    const isPending = !isRunning && !isSkipped && st.ok !== true && st.ok !== false;
    const isWrite = WRITE_TOOL_NAMES.has(stTool);

    const pillHtml = isRunning
      ? '<span class="pill run">' + spinnerIconSvg() + '<span>RUNNING</span></span>'
      : (isSkipped
        ? '<span class="pill info">SKIPPED</span>'
        : (isOk
          ? '<span class="pill ok">OK</span>'
          : (isErr
            ? '<span class="pill err">ERROR</span>'
            : '<span class="pill info batch-step-pending">PENDING</span>')));

    const revState = getBatchStepRevertState(st, c.entries, !!c.reverted);
    const revPillHtml = revState === 'all'
      ? '<span class="pill info batch-step-rev">reverted</span>'
      : (revState === 'partial' ? '<span class="pill info batch-step-rev">partial revert</span>' : '');

    const idTag = st.id ? '<span class="batch-step-id mono" title="Step ID: ' + esc(st.id) + '">' + esc(st.id) + '</span>' : '';
    const msTag = st.ms != null ? '<span class="batch-step-ms">' + esc(formatDurationShort(st.ms)) + '</span>' : '';

    const stArgs = (st.args && typeof st.args === 'object') ? st.args : {};
    const stMeta = (st.meta && typeof st.meta === 'object') ? st.meta : {};

    let summaryHtml;
    if (isSkipped) {
      summaryHtml = '<span class="muted">Skipped ' + esc(stTool) + '</span>';
    } else if (isErr) {
      summaryHtml = formatCallTableSummaryHtml({
        tool: stTool,
        ok: false,
        error: st.error || st.summary || 'Error',
        argsObj: stArgs,
        meta: stMeta
      });
    } else {
      summaryHtml = formatCallTableSummaryHtml({
        tool: stTool,
        ok: true,
        summary: st.summary || '',
        argsObj: stArgs,
        meta: stMeta
      });
    }
    const plainSumTitle = st.summary || (isErr ? (st.error || stTool) : stTool);

    let wfHtml = '';
    if (showWaterfall && st.offsetMs != null && Number.isFinite(Number(st.offsetMs))) {
      const off = Math.max(0, Number(st.offsetMs));
      const dur = isRunning
        ? Math.max(0, timelineTotalMs - off)
        : Math.max(0, Number(st.ms || 0));
      const leftPct = Math.min(96, (off / timelineTotalMs) * 100);
      const widthPct = Math.max(4, Math.min(100 - leftPct, (dur / timelineTotalMs) * 100));
      const wfCls = isErr ? 'is-err' : (isRunning ? 'is-run' : (isWrite ? 'is-write' : 'is-ok'));
      const wfTip = 'Started +' + Math.round(off) + ' ms · Duration ' + Math.round(dur) + ' ms';
      wfHtml = '<span class="batch-step-wf" title="' + esc(wfTip) + '">' +
        '<span class="batch-step-wf-bar ' + wfCls + '" style="left:' + leftPct.toFixed(1) + '%;width:' + widthPct.toFixed(1) + '%;"></span>' +
        '</span>';
    }

    let bodyHtml = '';
    if (st.error) {
      bodyHtml += detailTextareaRow('Error', st.error, { variant: 'err', wrap: true, copyable: true });
    }
    if (!isBatchToolName(stTool)) {
      bodyHtml += renderStructuredArgs(stTool, stArgs, stMeta, {
        ok: st.ok,
        reverted: !!c.reverted,
        entries: c.entries
      });
      if (isOk) {
        const stepOut = (typeof st.output === 'string' && st.output)
          ? st.output
          : (parsedFallbackOutputs[stepNum] || '');
        if (stepOut) {
          bodyHtml += renderToolResult({
            ok: true,
            tool: stTool,
            meta: stMeta,
            result: stepOut
          });
        }
      }
    }
    if (!bodyHtml) {
      const emptyNote = isRunning
        ? 'Running…'
        : (isPending ? 'Waiting to run…' : (isSkipped ? 'Skipped.' : 'No additional step details.'));
      bodyHtml = '<div class="muted mono" style="font-size:11px;padding:4px 0;">' + emptyNote + '</div>';
    }

    const shouldOpen = preservedOpen
      ? (preservedOpen.has(stepNum) || isErr)
      : (isErr ||
        (c.focusStepIndex != null && Number(c.focusStepIndex) === Number(stepNum)) ||
        (autoOpenWrites && BATCH_AUTO_OPEN_WRITE_TOOLS.has(stTool)));
    const hiddenByFilter = (activeFilter === 'writes' && !isWrite) || (activeFilter === 'errors' && !isErr);
    const cardCls = 'batch-step-card' +
      (isRunning ? ' is-running' : '') +
      (isErr ? ' is-error' : '') +
      (isSkipped ? ' is-skipped' : '');

    return '<details class="' + cardCls + '" data-step-index="' + esc(stepNum) + '" data-step-tool="' + esc(stTool) + '"' +
      (isWrite ? ' data-step-write="1"' : '') +
      (isErr ? ' data-step-error="1"' : '') +
      (hiddenByFilter ? ' style="display:none"' : '') +
      (shouldOpen ? ' open' : '') + '>' +
      '<summary class="batch-step-head">' +
      '<span class="batch-step-chevron" aria-hidden="true">' + renderDiffChevronSvg() + '</span>' +
      '<span class="batch-step-idx">#' + esc(stepNum) + '</span>' +
      (isRunning ? spinnerIconSvg() : toolIconSvg(stTool, isErr ? 'ico-err' : '')) +
      '<span class="batch-step-summary mono" title="' + esc(plainSumTitle) + '">' + summaryHtml + '</span>' +
      idTag +
      '<span class="batch-step-right">' +
      revPillHtml +
      pillHtml +
      wfHtml +
      msTag +
      '</span>' +
      '</summary>' +
      '<div class="batch-step-body">' + bodyHtml + '</div>' +
      '</details>';
  }).join('');

  return '<div class="batch-steps-wrap">' +
    summaryBarHtml +
    '<div class="batch-steps-list">' + cardsHtml + '</div>' +
    '</div>';
}

function renderStructuredArgs(tool, parsedArgs, meta, ctx){
  const a = (parsedArgs && typeof parsedArgs === 'object') ? parsedArgs : {};
  const m = (meta && typeof meta === 'object') ? meta : {};
  const c = (ctx && typeof ctx === 'object') ? ctx : {};
  const isFailed = c.ok === false;
  let html = '';
  if (tool === 'edit_file') {
    const p = m.path || a.path || '';
    if (p) html += detailMetaGrid([{ k: 'Target File', v: p, title: p, copyValue: p, wide: true }]);
    const parsedItems = Array.isArray(a.edits) && a.edits.length
      ? a.edits
      : ((a.old_text !== undefined || a.new_text !== undefined || a.start_line !== undefined || a.insert_after_line !== undefined)
        ? [{ old_text: a.old_text, new_text: a.new_text, start_line: a.start_line, end_line: a.end_line, insert_after_line: a.insert_after_line, oldTextTruncated: a.oldTextTruncated, newTextTruncated: a.newTextTruncated }]
        : []);
    const metaEdits = Array.isArray(m.edits) ? m.edits : [];
    const editCount = Math.max(parsedItems.length, metaEdits.length);
    const revertedPath = !isFailed && isPathRevertedInEntries(p, c.entries, c.reverted);
    const blocks = [];
    for (let idx = 0; idx < editCount; idx++) {
      const it = parsedItems[idx] || {};
      const mInfo = metaEdits[idx] || null;
      let lineTag = '';
      if (mInfo && mInfo.mode === 'insert-after') lineTag = ' (inserted after line ' + mInfo.afterLine + ')';
      else if (mInfo && mInfo.startLine) lineTag = ' (lines ' + mInfo.startLine + '–' + mInfo.endLine + ')';
      else if (it.insert_after_line != null) lineTag = ' (insert after line ' + it.insert_after_line + ')';
      else if (it.start_line != null) lineTag = ' (lines ' + it.start_line + '–' + (it.end_line ?? it.start_line) + ')';
      const title = (editCount > 1 ? 'Edit #' + (idx + 1) : 'Changes') + lineTag;
      if (!mInfo && it.old_text === undefined && (it.start_line != null || it.insert_after_line != null)) {
        const actionKind = it.insert_after_line != null
          ? ('Insert after line ' + it.insert_after_line)
          : ((it.new_text === '' || it.new_text == null)
            ? ('Delete lines ' + it.start_line + '–' + (it.end_line ?? it.start_line))
            : ('Replace lines ' + it.start_line + '–' + (it.end_line ?? it.start_line)));
        const preview = (it.new_text != null && it.new_text !== '')
          ? textareaRowMarkup(it.new_text, { rows: Math.min(10, Math.max(2, String(it.new_text).split('\n').length)), wrap: false })
          : '<div class="muted mono" style="font-size:11px;padding:6px 8px;">(empty replacement — deletes target line range)</div>';
        const badgeHtml = isFailed
          ? '<span class="diff-badge diff-badge-warn">Attempted · Not applied</span>'
          : '';
        const collapseBtn = isFailed
          ? '<button type="button" class="diff-collapse-btn" data-diff-collapse="1" aria-expanded="false" title="Expand diff">' + renderDiffChevronSvg() + '</button>'
          : '';
        blocks.push('<div class="diff-block' + (isFailed ? ' is-unapplied is-collapsed' : '') + '"><div class="diff-hdr"><span class="diff-hdr-left">' + collapseBtn + '<span class="diff-title">' + esc(title) + '</span>' + badgeHtml + '</span><span class="diff-hdr-right"><span class="pill info">' + esc(actionKind) + '</span></span></div><div class="diff-content" style="padding:6px;">' + preview + '</div></div>');
        continue;
      }
      const beforeText = (mInfo && mInfo.removedText !== undefined) ? mInfo.removedText : (it.old_text ?? '');
      const afterText = (mInfo && mInfo.insertedText !== undefined) ? mInfo.insertedText : (it.new_text ?? '');
      const multiOcc = mInfo && Number(mInfo.occurrences) > 1;
      const oldStartLine = multiOcc ? null : (mInfo ? (mInfo.mode === 'insert-after' ? null : (mInfo.origStartLine ?? mInfo.startLine ?? null)) : (Number.isInteger(it.start_line) ? it.start_line : null));
      const newStartLine = multiOcc ? null : (mInfo ? (mInfo.finalStartLine ?? (mInfo.mode === 'insert-after' ? ((mInfo.origAfterLine ?? mInfo.afterLine ?? 0) + 1) : (mInfo.startLine ?? null))) : (Number.isInteger(it.insert_after_line) ? (it.insert_after_line + 1) : (Number.isInteger(it.start_line) ? it.start_line : null)));
      const badges = [];
      if (isFailed) badges.push({ text: 'Attempted · Not applied', variant: 'warn' });
      else if (revertedPath) badges.push({ text: 'Reverted', variant: 'info' });
      const fromCompactFallback = !mInfo && (it.oldTextTruncated || it.newTextTruncated);
      blocks.push(renderDiffBlock(title, beforeText, afterText, {
        oldStartLine,
        newStartLine,
        occurrences: mInfo ? mInfo.occurrences : undefined,
        badges,
        unapplied: isFailed,
        collapsible: editCount > 1 || isFailed,
        collapsed: isFailed,
        removedTruncated: !!(mInfo ? mInfo.removedTruncated : it.oldTextTruncated),
        insertedTruncated: !!(mInfo ? mInfo.insertedTruncated : it.newTextTruncated),
        truncationCap: fromCompactFallback ? 4000 : 16000
      }));
    }
    if (blocks.length) html += detailHtmlRow(isFailed ? 'Attempted Diff' : 'Diff', blocks.join(''));
  } else if (tool === 'edit_files') {
    const metaFiles = Array.isArray(m.files) ? m.files : [];
    const argEdits = Array.isArray(a.edits) ? a.edits : [];
    const filesForView = metaFiles.length
      ? metaFiles
      : (() => {
          const byPath = new Map();
          for (const it of argEdits) {
            const fp = it?.path || '(unknown)';
            if (!byPath.has(fp)) byPath.set(fp, { path: fp, edits: [] });
            byPath.get(fp).edits.push({
              _fromArgs: true,
              old_text: it?.old_text,
              new_text: it?.new_text,
              start_line: it?.start_line,
              end_line: it?.end_line,
              insert_after_line: it?.insert_after_line,
              oldTextTruncated: it?.oldTextTruncated,
              newTextTruncated: it?.newTextTruncated,
              removedText: it?.old_text ?? '',
              insertedText: it?.new_text ?? ''
            });
          }
          return [...byPath.values()];
        })();
    if (filesForView.length) {
      html += detailMetaGrid([{ k: 'Target Files', v: filesForView.map(f => f.path).join(', '), wide: true }]);
      const totalBlocks = filesForView.reduce((sum, f) => sum + (Array.isArray(f.edits) ? f.edits.length : 0), 0);
      const allBlocks = [];
      for (const f of filesForView) {
        const editsArr = Array.isArray(f.edits) ? f.edits : [];
        const revertedPath = !isFailed && isPathRevertedInEntries(f.path, c.entries, c.reverted);
        editsArr.forEach((mInfo, idx) => {
          let lineTag = '';
          if (mInfo && mInfo.mode === 'insert-after') lineTag = ' (inserted after line ' + mInfo.afterLine + ')';
          else if (mInfo && mInfo.startLine) lineTag = ' (lines ' + mInfo.startLine + '–' + mInfo.endLine + ')';
          else if (mInfo && mInfo.insert_after_line != null) lineTag = ' (insert after line ' + mInfo.insert_after_line + ')';
          else if (mInfo && mInfo.start_line != null) lineTag = ' (lines ' + mInfo.start_line + '–' + (mInfo.end_line ?? mInfo.start_line) + ')';
          const title = (f.path || '(file)') + (editsArr.length > 1 ? ' #' + (idx + 1) : '') + lineTag;
          if (mInfo && mInfo._fromArgs && mInfo.old_text === undefined && (mInfo.start_line != null || mInfo.insert_after_line != null)) {
            const actionKind = mInfo.insert_after_line != null
              ? ('Insert after line ' + mInfo.insert_after_line)
              : ((mInfo.new_text === '' || mInfo.new_text == null)
                ? ('Delete lines ' + mInfo.start_line + '–' + (mInfo.end_line ?? mInfo.start_line))
                : ('Replace lines ' + mInfo.start_line + '–' + (mInfo.end_line ?? mInfo.start_line)));
            const preview = (mInfo.new_text != null && mInfo.new_text !== '')
              ? textareaRowMarkup(mInfo.new_text, { rows: Math.min(10, Math.max(2, String(mInfo.new_text).split('\n').length)), wrap: false })
              : '<div class="muted mono" style="font-size:11px;padding:6px 8px;">(empty replacement — deletes target line range)</div>';
            const badgeHtml = isFailed ? '<span class="diff-badge diff-badge-warn">Attempted · Not applied</span>' : '';
            const collapseBtn = isFailed
              ? '<button type="button" class="diff-collapse-btn" data-diff-collapse="1" aria-expanded="false" title="Expand diff">' + renderDiffChevronSvg() + '</button>'
              : '';
            allBlocks.push('<div class="diff-block' + (isFailed ? ' is-unapplied is-collapsed' : '') + '"><div class="diff-hdr"><span class="diff-hdr-left">' + collapseBtn + '<span class="diff-title">' + esc(title) + '</span>' + badgeHtml + '</span><span class="diff-hdr-right"><span class="pill info">' + esc(actionKind) + '</span></span></div><div class="diff-content" style="padding:6px;">' + preview + '</div></div>');
            return;
          }
          const multiOcc = mInfo && Number(mInfo.occurrences) > 1;
          const fromArgs = !!(mInfo && mInfo._fromArgs);
          const oldStartLine = multiOcc ? null : (fromArgs ? (Number.isInteger(mInfo.start_line) ? mInfo.start_line : null) : (mInfo && mInfo.mode === 'insert-after' ? null : (mInfo?.origStartLine ?? mInfo?.startLine ?? null)));
          const newStartLine = multiOcc ? null : (fromArgs ? (Number.isInteger(mInfo.insert_after_line) ? (mInfo.insert_after_line + 1) : (Number.isInteger(mInfo.start_line) ? mInfo.start_line : null)) : (mInfo?.finalStartLine ?? (mInfo?.mode === 'insert-after' ? ((mInfo.origAfterLine ?? mInfo.afterLine ?? 0) + 1) : (mInfo?.startLine ?? null))));
          const badges = [];
          if (isFailed) badges.push({ text: 'Attempted · Not applied', variant: 'warn' });
          else if (revertedPath) badges.push({ text: 'Reverted', variant: 'info' });
          const fromCompactFallback = fromArgs && (mInfo.oldTextTruncated || mInfo.newTextTruncated);
          allBlocks.push(renderDiffBlock(title, mInfo?.removedText ?? '', mInfo?.insertedText ?? '', {
            oldStartLine,
            newStartLine,
            occurrences: mInfo ? mInfo.occurrences : undefined,
            badges,
            unapplied: isFailed,
            collapsible: totalBlocks > 1 || isFailed,
            collapsed: isFailed,
            removedTruncated: !!(fromArgs ? mInfo.oldTextTruncated : (mInfo && mInfo.removedTruncated)),
            insertedTruncated: !!(fromArgs ? mInfo.newTextTruncated : (mInfo && mInfo.insertedTruncated)),
            truncationCap: fromCompactFallback ? 4000 : 16000
          }));
        });
      }
      if (allBlocks.length) html += detailHtmlRow(isFailed ? 'Attempted Diff' : 'Diff', allBlocks.join(''));
    }
  } else if (tool === 'write_file') {
    const p = m.path || a.path || '';
    html += detailMetaGrid([
      p ? { k: 'Target File', v: p, title: p, copyValue: p, wide: m.lines == null } : null,
      m.lines != null ? { k: 'Lines', v: String(m.lines) } : null
    ]);
    const revertedPath = !isFailed && isPathRevertedInEntries(p, c.entries, c.reverted);
    const badges = [];
    if (isFailed) badges.push({ text: 'Attempted · Not applied', variant: 'warn' });
    else if (m.created === false) badges.push({ text: 'Overwritten', variant: 'info' });
    else if (m.created === true) badges.push({ text: 'Created', variant: 'ok' });
    if (revertedPath) badges.push({ text: 'Reverted', variant: 'info' });
    const hasMetaDiff = m.removedText !== undefined || m.insertedText !== undefined;
    if (m.binaryPrev || m.prevUnavailable) {
      const nextContent = m.insertedText !== undefined ? m.insertedText : (typeof a.content === 'string' ? a.content : '');
      const note = m.binaryPrev
        ? 'Previous file was binary — showing new text content.'
        : 'Previous file exceeded snapshot limit — showing new content only.';
      html += detailHtmlRow(isFailed ? 'Attempted Diff' : 'Diff', renderDiffBlock(p || 'File Content', '', nextContent, {
        newStartLine: 1,
        badges,
        note,
        unapplied: isFailed,
        collapsible: isFailed,
        collapsed: isFailed,
        insertedTruncated: !!(m.insertedTruncated || a.contentTruncated)
      }));
    } else if (hasMetaDiff) {
      const beforeText = m.removedText ?? '';
      const afterText = m.insertedText !== undefined ? m.insertedText : (typeof a.content === 'string' ? a.content : '');
      html += detailHtmlRow(isFailed ? 'Attempted Diff' : 'Diff', renderDiffBlock(p || 'File Content', beforeText, afterText, {
        oldStartLine: m.created === true ? null : 1,
        newStartLine: 1,
        badges,
        unapplied: isFailed,
        collapsible: isFailed,
        collapsed: isFailed,
        removedTruncated: !!m.removedTruncated,
        insertedTruncated: !!m.insertedTruncated
      }));
    } else if (typeof a.content === 'string') {
      html += detailHtmlRow(isFailed ? 'Attempted Diff' : 'Diff', renderDiffBlock(p || 'File Content', '', a.content, {
        newStartLine: 1,
        badges,
        unapplied: isFailed,
        collapsible: isFailed,
        collapsed: isFailed,
        insertedTruncated: !!a.contentTruncated
      }));
    }
  } else if (tool === 'write_files' && (Array.isArray(m.files) || Array.isArray(a.files))) {
    const metaFiles = Array.isArray(m.files) ? m.files : [];
    const argFiles = Array.isArray(a.files) ? a.files : [];
    const count = Math.max(metaFiles.length, argFiles.length);
    const blocks = [];
    for (let idx = 0; idx < count; idx++) {
      const mf = metaFiles[idx] || {};
      const af = argFiles[idx] || {};
      const fp = mf.path || af.path || ('File #' + (idx + 1));
      const revertedPath = !isFailed && isPathRevertedInEntries(fp, c.entries, c.reverted);
      const badges = [];
      if (isFailed) badges.push({ text: 'Attempted · Not applied', variant: 'warn' });
      else if (mf.created === false) badges.push({ text: 'Overwritten', variant: 'info' });
      else if (mf.created === true) badges.push({ text: 'Created', variant: 'ok' });
      if (revertedPath) badges.push({ text: 'Reverted', variant: 'info' });
      if (mf.binaryPrev || mf.prevUnavailable) {
        const nextContent = mf.insertedText !== undefined ? mf.insertedText : String(af.content ?? '');
        const note = mf.binaryPrev
          ? 'Previous file was binary — showing new text content.'
          : 'Previous file exceeded snapshot limit — showing new content only.';
        blocks.push(renderDiffBlock(fp, '', nextContent, {
          newStartLine: 1,
          badges,
          note,
          unapplied: isFailed,
          collapsible: count > 1 || isFailed,
          collapsed: isFailed,
          insertedTruncated: !!(mf.insertedTruncated || af.contentTruncated)
        }));
      } else {
        const beforeText = mf.removedText !== undefined ? mf.removedText : '';
        const afterText = mf.insertedText !== undefined ? mf.insertedText : String(af.content ?? '');
        blocks.push(renderDiffBlock(fp, beforeText, afterText, {
          oldStartLine: (mf.created === false && mf.removedText !== undefined) ? 1 : null,
          newStartLine: 1,
          badges,
          unapplied: isFailed,
          collapsible: count > 1 || isFailed,
          collapsed: isFailed,
          removedTruncated: !!mf.removedTruncated,
          insertedTruncated: !!(mf.insertedTruncated || af.contentTruncated)
        }));
      }
    }
    if (blocks.length) html += detailHtmlRow(isFailed ? 'Attempted Diff' : 'Diff', blocks.join(''));
  } else if (tool === 'delete_file') {
    const p = m.path || a.path || '';
    if (p) html += detailMetaGrid([{ k: 'Target File', v: p, title: p, copyValue: p, wide: true }]);
    const revertedPath = !isFailed && isPathRevertedInEntries(p, c.entries, c.reverted);
    const badges = [];
    if (isFailed) badges.push({ text: 'Attempted · Not applied', variant: 'warn' });
    else badges.push({ text: 'Deleted', variant: 'err' });
    if (revertedPath) badges.push({ text: 'Reverted', variant: 'info' });
    if (m.binary) {
      badges.push({ text: 'Binary', variant: 'info' });
      const sizeStr = m.bytes != null ? (' (' + fmtBytesShort(m.bytes) + ')') : '';
      html += detailHtmlRow('Diff', '<div class="diff-block"><div class="diff-hdr"><span class="diff-hdr-left"><span class="diff-title">' + esc(p || '(file)') + '</span>' +
        badges.map(b => '<span class="diff-badge diff-badge-' + b.variant + '">' + esc(b.text) + '</span>').join('') +
        '</span></div><div class="diff-note">Binary file deleted' + esc(sizeStr) + '.</div></div>');
    } else if (m.prevUnavailable) {
      html += detailHtmlRow('Diff', '<div class="diff-block"><div class="diff-hdr"><span class="diff-hdr-left"><span class="diff-title">' + esc(p || '(file)') + '</span>' +
        badges.map(b => '<span class="diff-badge diff-badge-' + b.variant + '">' + esc(b.text) + '</span>').join('') +
        '</span></div><div class="diff-note">Deleted file exceeded snapshot limit — content preview unavailable.</div></div>');
    } else if (typeof m.removedText === 'string') {
      html += detailHtmlRow('Diff', renderDiffBlock(p || '(file)', m.removedText, '', {
        oldStartLine: 1,
        badges,
        copyOld: true,
        removedTruncated: !!m.removedTruncated,
        emptyText: '(empty file deleted)'
      }));
    }
  } else if (tool === 'execute_command' || (tool === 'background_job' && a.action === 'start')) {
    if (a.command) html += detailTextareaRow('Shell Command', '$ ' + a.command, { wrap: true, copyable: true });
    html += detailMetaGrid([
      (a.shell && a.shell !== 'auto') ? { k: 'Shell', v: a.shell } : null,
      a.timeout_ms ? { k: 'Timeout', v: a.timeout_ms + ' ms' } : null
    ]);
  } else if (tool === 'background_job') {
    html += detailMetaGrid([
      a.action ? { k: 'Action', v: a.action } : null,
      a.id ? { k: 'Job ID', v: a.id } : null,
      a.active_only ? { k: 'Filter', v: 'active_only' } : null
    ]);
  } else if (tool === 'git') {
    html += detailMetaGrid([
      a.action ? { k: 'Action', v: a.action } : null,
      (a.repo_path && a.repo_path !== '.' && a.repo_path !== './') ? { k: 'Repo Path', v: a.repo_path } : null,
      (a.path && a.path !== '.' && a.path !== './') ? { k: 'Path', v: a.path } : null,
      a.ref ? { k: 'Ref', v: a.ref } : null,
      a.limit != null ? { k: 'Limit', v: String(a.limit) } : null,
      a.staged ? { k: 'Staged', v: 'yes' } : null,
      a.stat_only ? { k: 'Stat Only', v: 'yes' } : null,
      a.patch ? { k: 'Patch', v: 'yes' } : null
    ]);
  } else if (tool === 'fetch_url' && a.url) {
    const safeUrl = /^https:\/\//i.test(String(a.url)) ? String(a.url) : '';
    html += detailMetaGrid([
      safeUrl
        ? { k: 'URL', html: '<a class="tool-link mono" href="' + esc(safeUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(safeUrl) + '</a>', copyValue: safeUrl, wide: true }
        : { k: 'URL', v: String(a.url), wide: true }
    ]);
  } else if (tool === 'read_file') {
    html += detailMetaGrid([
      a.path ? { k: 'File', v: a.path, title: a.path, copyValue: a.path } : null,
      (a.start_line != null || a.end_line != null)
        ? { k: 'Line Range', v: (a.start_line ?? 1) + ' – ' + (a.end_line ?? 'end') }
        : null
    ]);
  } else if (tool === 'read_files' && (Array.isArray(a.paths) || Array.isArray(a.ranges))) {
    const list = Array.isArray(a.ranges)
      ? a.ranges.map(r => (r?.path || '?') + (r?.symbol ? ' (symbol ' + r.symbol + ')' : (r?.start_line != null || r?.end_line != null ? ' (lines ' + (r?.start_line ?? 1) + '–' + (r?.end_line ?? 'end') + ')' : '')))
      : a.paths;
    html += detailTextareaRow('Files (' + list.length + ')', list.join('\n'), { wrap: false });
  } else if (tool === 'file_outline') {
    const outlinePaths = Array.isArray(m.paths) && m.paths.length ? m.paths : (Array.isArray(a.paths) && a.paths.length ? a.paths : null);
    html += detailMetaGrid([
      a.path ? { k: 'File', v: a.path, title: a.path, copyValue: a.path } : null,
      a.query ? { k: 'Query', v: a.query } : null,
      m.symbolCount != null ? { k: 'Symbols', v: String(m.symbolCount) + (m.totalLines != null ? ' (' + m.totalLines + ' lines)' : '') } : null
    ]);
    if (outlinePaths) {
      html += detailTextareaRow('Files (' + outlinePaths.length + ')', outlinePaths.join('\n'), { wrap: false });
    }
  } else if (tool === 'replace_in_files') {
    html += detailMetaGrid([
      a.query != null ? { k: 'Query', v: String(a.query) } : null,
      a.replacement != null ? { k: 'Replacement', v: String(a.replacement) } : null,
      (a.path && a.path !== '.' && a.path !== './') ? { k: 'Scope', v: a.path } : null,
      a.file_pattern ? { k: 'File Pattern', v: a.file_pattern } : null,
      a.regex ? { k: 'Mode', v: 'regex' + (a.case_insensitive ? ' (case-insensitive)' : '') } : (a.case_insensitive ? { k: 'Mode', v: 'case-insensitive' } : null),
      (m.dryRun ?? a.dry_run) ? { k: 'Dry Run', v: 'preview only' } : null,
      m.fileCount != null ? { k: 'Files', v: String(m.fileCount) + (m.replacements != null ? ' (' + m.replacements + ' replacements)' : '') } : null
    ]);
  } else if (tool === 'search_files') {
    html += detailMetaGrid([
      a.query ? { k: 'Query', v: a.query } : null,
      a.path ? { k: 'Scope', v: a.path } : null,
      a.file_pattern ? { k: 'File Pattern', v: a.file_pattern } : null,
      m.matchCount != null ? { k: 'Matches', v: String(m.matchCount) } : null
    ]);
  } else if (tool === 'find_files') {
    html += detailMetaGrid([
      a.pattern ? { k: 'Pattern', v: a.pattern } : null,
      (a.path && a.path !== '.' && a.path !== './') ? { k: 'Scope', v: a.path } : null,
      m.matchCount != null ? { k: 'Matches', v: String(m.matchCount) } : null
    ]);
  } else if (isBatchToolName(tool)) {
    html += renderBatchStepsSection(tool, a, m, c);
  } else if (tool === 'dotnet_build' || tool === 'dotnet_test' || tool === 'dotnet_format' || tool === 'dotnet_project') {
    const targetVal = m.target || a.target;
    html += detailMetaGrid([
      a.action ? { k: 'Action', v: a.action } : null,
      targetVal ? { k: 'Target', v: targetVal, title: targetVal, copyValue: targetVal } : null,
      (m.configuration || a.configuration) ? { k: 'Configuration', v: m.configuration || a.configuration } : null,
      a.filter ? { k: 'Filter', v: a.filter } : null,
      a.severity ? { k: 'Severity', v: a.severity } : null,
      a.verify_no_changes ? { k: 'Mode', v: 'verify_no_changes' } : null,
      a.no_restore ? { k: 'Restore', v: 'skipped (--no-restore)' } : null,
      a.no_build ? { k: 'Build', v: 'skipped (--no-build)' } : null,
      a.outdated ? { k: 'Packages', v: 'outdated only' } : null,
      (Array.isArray(a.include) && a.include.length) ? { k: 'Include', v: a.include.join(', ') } : null,
      a.blame_hang_timeout ? { k: 'Hang Timeout', v: a.blame_hang_timeout } : null
    ]);
  } else if (tool === 'cargo_check' || tool === 'cargo_build' || tool === 'cargo_test' || tool === 'cargo_lint') {
    html += detailMetaGrid([
      a.action ? { k: 'Action', v: a.action } : null,
      (m.manifestPath || a.manifest_path) ? { k: 'Manifest', v: m.manifestPath || a.manifest_path } : null,
      (m.package || a.package) ? { k: 'Package', v: m.package || a.package } : null,
      (m.bin || a.bin) ? { k: 'Binary', v: m.bin || a.bin } : null,
      (m.release ?? a.release) ? { k: 'Profile', v: 'release (--release)' } : null,
      (m.allTargets ?? a.all_targets) ? { k: 'Targets', v: 'all (--all-targets)' } : null,
      a.filter ? { k: 'Filter', v: a.filter } : null,
      a.nocapture ? { k: 'Output', v: '--nocapture' } : null,
      a.deny_warnings ? { k: 'Warnings', v: 'denied (-D warnings)' } : null,
      (Array.isArray(a.features) && a.features.length) ? { k: 'Features', v: a.features.join(', ') } : null
    ]);
  } else if (tool === 'node_script' || tool === 'node_test' || tool === 'node_typecheck') {
    html += detailMetaGrid([
      m.packageManager ? { k: 'Package Manager', v: m.packageManager } : null,
      (m.script || a.script) ? { k: 'Script', v: m.script || a.script } : null,
      a.runner ? { k: 'Runner', v: a.runner } : null,
      (m.project || a.project) ? { k: 'Project', v: m.project || a.project } : null,
      (m.dir || a.dir) ? { k: 'Directory', v: m.dir || a.dir } : null,
      a.test_name_pattern ? { k: 'Test Pattern', v: a.test_name_pattern } : null,
      (Array.isArray(a.paths) && a.paths.length) ? { k: 'Paths', v: a.paths.join(', ') } : null,
      (Array.isArray(a.args) && a.args.length) ? { k: 'Args', v: a.args.join(' ') } : null
    ]);
  } else if (tool === 'python_test' || tool === 'python_lint' || tool === 'python_typecheck') {
    const pyPaths = (Array.isArray(m.paths) && m.paths.length) ? m.paths : (Array.isArray(a.paths) && a.paths.length ? a.paths : null);
    html += detailMetaGrid([
      a.action ? { k: 'Action', v: a.action } : null,
      (m.tool || a.tool) ? { k: 'Typechecker', v: m.tool || a.tool } : null,
      a.k_expr ? { k: 'Filter (-k)', v: a.k_expr } : null,
      a.marker ? { k: 'Marker (-m)', v: a.marker } : null,
      a.fix ? { k: 'Auto-fix', v: 'enabled (--fix)' } : null,
      pyPaths ? { k: 'Paths', v: pyPaths.join(', ') } : null
    ]);
  } else if (tool === 'available_paths') {
    html += detailMetaGrid([
      m.count != null ? { k: 'Configured CLIs', v: String(m.count) } : null,
      a.include_status === false ? { k: 'Status Check', v: 'skipped' } : null
    ]);
  } else if (tool === 'execute') {
    const argsJoined = (Array.isArray(a.args) && a.args.length) ? a.args.join(' ') : '';
    html += detailMetaGrid([
      (m.identifier || a.identifier) ? { k: 'CLI Identifier', v: m.identifier || a.identifier } : null,
      (a.action && a.action !== 'run') ? { k: 'Action', v: a.action } : null,
      m.mode ? { k: 'Execution Mode', v: m.mode + (m.promoted ? ' (auto-promoted)' : '') } : null,
      m.pid != null ? { k: 'PID', v: String(m.pid) } : null,
      a.timeout_ms ? { k: 'Timeout', v: a.timeout_ms + ' ms' } : null,
      argsJoined ? { k: 'Arguments', v: argsJoined, title: argsJoined, copyValue: argsJoined, wide: true } : null
    ]);
    if (a.command) html += detailTextareaRow('Command', a.command, { wrap: true, copyable: true });
    if (a.input) html += detailTextareaRow('Stdin Input', a.input, { wrap: true, copyable: true });
  } else if (tool === 'move_file') {
    if (a.from || a.to) html += detailMetaGrid([{ k: 'Move', v: (a.from || '?') + ' → ' + (a.to || '?'), wide: true }]);
  } else if (a.path && a.path !== '.' && a.path !== './') {
    html += detailMetaGrid([{ k: 'Path', v: a.path, title: a.path, copyValue: a.path, wide: true }]);
  }
  return html;
}

const DIFF_STRUCTURED_TOOLS = new Set(['edit_file', 'edit_files', 'write_file', 'write_files', 'delete_file']);

function isToolResultSuppressed(d){
  if (!d || !d.ok) return false;
  if (DIFF_STRUCTURED_TOOLS.has(d.tool)) return true;
  if (isBatchToolName(d.tool)) {
    const m = (d.meta && typeof d.meta === 'object') ? d.meta : {};
    if (Array.isArray(m.steps) && m.steps.length > 0) return true;
  }
  return false;
}

function renderTechnicalDetailsFooter(d, opts){
  if (!d || typeof d !== 'object') return '';
  const o = (opts && typeof opts === 'object') ? opts : {};
  const metaItems = [];
  if (d.source) metaItems.push({ k: 'Source', v: d.source });
  if (d.sessionId) metaItems.push({ k: 'Session ID', v: d.sessionId, title: d.sessionId, copyValue: d.sessionId });
  if (d.ts) metaItems.push({ k: 'Timestamp', html: formatCallTimeHtml(d.ts), title: d.ts });
  if (d.ms != null) metaItems.push({ k: 'Duration', v: String(d.ms) + ' ms' });
  if (d.revertedAt) metaItems.push({ k: 'Reverted At', html: formatCallTimeHtml(d.revertedAt), title: d.revertedAt });
  if (d.revertNote && !d.canRevert && !d.reverted) metaItems.push({ k: 'Undo / Snapshot', v: d.revertNote, wide: true });
  if (d.ua) metaItems.push({ k: 'Client (User-Agent)', v: d.ua, title: d.ua, wide: true });

  let inner = '';
  if (metaItems.length) inner += detailMetaGrid(metaItems);
  if (o.showRawJson) {
    inner += '<div class="tech-detail-block">' +
      '<div class="detail-head-row"><div class="k">Raw JSON arguments</div>' +
      '<button type="button" class="copy-mini" data-copy-textarea="1">Copy</button></div>' +
      '<div class="v">' + textareaRowMarkup(prettyJson(d.args || ''), { wrap: false }) + '</div>' +
      '</div>';
  }
  if (o.rawResponse) {
    inner += '<div class="tech-detail-block">' +
      '<div class="detail-head-row"><div class="k">Raw response</div>' +
      '<button type="button" class="copy-mini" data-copy-textarea="1">Copy</button></div>' +
      '<div class="v">' + textareaRowMarkup(o.rawResponse, { wrap: true }) + '</div>' +
      '</div>';
  }
  if (!inner) return '';
  return '<details class="raw-json tech-details"' + (o.open ? ' open' : '') + '>' +
    '<summary>Technical details</summary>' +
    '<div class="tech-details-body">' + inner + '</div>' +
    '</details>';
}

function renderToolResult(d){
  if (!d || !d.ok) return '';
  if (isToolResultSuppressed(d)) return '';
  const m = (d.meta && typeof d.meta === 'object') ? d.meta : {};
  const resultStr = String(d.result ?? '');
  const STRUCTURED_EXEC_TOOLS = new Set([
    'execute_command', 'run_preset', 'execute',
    'dotnet_build', 'dotnet_test', 'dotnet_format', 'dotnet_project',
    'cargo_check', 'cargo_build', 'cargo_test', 'cargo_lint',
    'node_script', 'node_test', 'node_typecheck',
    'python_test', 'python_lint', 'python_typecheck'
  ]);
  if (STRUCTURED_EXEC_TOOLS.has(d.tool) && !(d.tool === 'node_script' && m.listOnly)) {
    const match = resultStr.match(/^Exit code:\s*(-?\d+)\r?\n\r?\n([\s\S]*)$/);
    const exitCode = m.exitCode != null ? m.exitCode : (match ? Number(match[1]) : null);
    const outBody = match ? match[2] : resultStr;
    let out = '';
    if (exitCode !== null) {
      out += detailMetaGrid([{ k: 'Exit Code', html: '<span class="pill ' + (exitCode === 0 ? 'ok' : 'err') + '">Exit ' + esc(exitCode) + '</span>' }]);
    } else if (d.tool === 'execute' && m.mode === 'repl') {
      out += detailMetaGrid([{ k: 'REPL Session', html: '<span class="pill ok">Live · PID ' + esc(m.pid ?? '—') + '</span>' }]);
    }
    if (outBody || resultStr) {
      out += detailTextareaRow('Output', outBody || '(no output)', { wrap: true, copyable: true });
    }
    return out;
  }
  if (d.tool === 'git' && resultStr && (m.action === 'diff' || m.action === 'show' || resultStr.includes('diff --git '))) {
    const gitDiffHtml = renderGitDiffResult(resultStr, m);
    if (gitDiffHtml) return gitDiffHtml;
  }
  if (d.tool === 'available_paths') {
    return resultStr ? detailTextareaRow('Available CLI Paths', resultStr, { wrap: false, copyable: true }) : '';
  }
  if (d.tool === 'project_summary') {
    return resultStr ? detailTextareaRow('Project Summary', resultStr, { wrap: false, copyable: true }) : '';
  }
  if (d.tool === 'list_directory') {
    return resultStr ? detailTextareaRow('Directory Contents', resultStr, { wrap: false, copyable: true }) : '';
  }
  if (d.tool === 'find_files') {
    let matches = Array.isArray(m.matches) ? m.matches : null;
    if (!matches && resultStr) {
      const lines = resultStr.split(/\r?\n/);
      if (/^\d+\s+match\(es\):$/.test(lines[0])) lines.shift();
      matches = lines.filter(l => l && !/^\[note:/.test(l));
    }
    if (!matches) return '';
    const countLabel = matches.length + (m.truncated ? ' (capped)' : '');
    const body = matches.length ? matches.join('\n') : '(no matches)';
    return detailTextareaRow('Matched Files (' + countLabel + ')', body, { wrap: false, copyable: matches.length > 0 });
  }
  if (d.tool === 'get_file_info') {
    let info = null;
    try { info = resultStr ? JSON.parse(resultStr) : null; } catch {}
    if (!info && m.path) info = m;
    if (!info) return resultStr ? detailTextareaRow('File Info', resultStr, { wrap: false, copyable: true }) : '';
    const sizeLabel = info.size != null
      ? fmtBytesShort(info.size) + ' (' + Number(info.size).toLocaleString('en-US') + ' bytes)'
      : '—';
    return detailMetaGrid([
      { k: 'Type', v: info.type || '—' },
      { k: 'Size', v: sizeLabel },
      info.modified ? { k: 'Modified', html: formatCallTimeHtml(info.modified), title: info.modified } : null,
      info.created ? { k: 'Created', html: formatCallTimeHtml(info.created), title: info.created } : null
    ]);
  }
  if (resultStr) {
    return detailTextareaRow('Output', resultStr, { wrap: true, copyable: true });
  }
  return '';
}

const WRITE_TOOL_NAMES = new Set(['write_file', 'write_files', 'edit_file', 'edit_files', 'replace_in_files', 'delete_file', 'move_file', 'create_directory', 'set_project']);

function filterRecentCalls(calls, mode, query){
  const list = Array.isArray(calls) ? calls : [];
  const q = String(query || '').trim();
  const labels = (typeof lastDashboard !== 'undefined' && lastDashboard && lastDashboard.toolLabels) || {};
  return list.filter(c => {
    if (mode === 'errors' && c.ok !== false) return false;
    if (mode === 'writes' && !WRITE_TOOL_NAMES.has(c.tool) && !(c.tool === 'batch' && c.meta && c.meta.hasWrites)) return false;
    if (!q) return true;
    const subSteps = Array.isArray(c.meta?.stepSummaries) ? c.meta.stepSummaries : (Array.isArray(c.liveSteps) ? c.liveSteps : []);
    const subText = subSteps.map(s => [s.tool, labels[s.tool], s.summary, s.error, s.meta?.path].filter(Boolean).join(' ')).join(' ');
    const metaFiles = Array.isArray(c.meta?.files) ? c.meta.files.map(f => f && f.path).filter(Boolean).join(' ') : '';
    return matchesSearchQuery([c.tool, labels[c.tool], c.summary, c.error, c.args, c.source, c.meta?.path, metaFiles, subText], q);
  });
}

function formatCallMetaChipHtml(c, isLive){
  if (!c) return '';
  if (isLive) {
    const elapsed = formatDurationShort(c.elapsedMs || 0);
    return '<span class="call-meta-chip mono" data-live-elapsed="' + esc(c.id ?? '') + '">' + esc(elapsed) + '</span>';
  }
  const parts = [];
  if (c.ms != null && isFinite(Number(c.ms))) parts.push(esc(formatDurationShort(c.ms)));
  if (c.ts) parts.push('<span data-time-ago="' + esc(c.ts) + '">' + esc(timeAgo(c.ts)) + '</span>');
  if (!parts.length) return '';
  return '<span class="call-meta-chip mono">' + parts.join(' · ') + '</span>';
}

function batchStepStateCode(step){
  if (!step) return '0';
  if (step.running || step.status === 'running') return 'r';
  if (step.skipped || step.status === 'skipped') return 's';
  return step.ok !== false ? '1' : '0';
}

function formatBatchStepSublineHtml(step, animate){
  const isRunning = !!(step && (step.running || step.status === 'running'));
  const isSkipped = !isRunning && !!(step && (step.skipped || step.status === 'skipped'));
  const isOk = !isRunning && !isSkipped && step.ok !== false;
  const ico = isRunning
    ? spinnerIconSvg()
    : toolIconSvg(step.tool, isOk ? '' : (isSkipped ? '' : 'ico-err'));
  const textCls = 'call-detail-text mono' + (!isOk && !isSkipped && !isRunning ? ' call-detail-err' : '');
  const summaryHtml = isSkipped
    ? '<span class="muted">Skipped ' + esc(step.tool || 'tool') + '</span>'
    : formatCallTableSummaryHtml(isRunning ? { ...step, ok: true } : step);
  const stepIdx = step.index != null ? String(step.index) : '';
  const stepKey = (stepIdx || String(step.tool ?? '')) + ':' + batchStepStateCode(step);
  const extraCls = (isRunning ? ' is-running' : '') + (isSkipped ? ' is-skipped' : '') + (animate ? ' call-batch-subline-enter' : '');
  return '<span class="call-batch-subline' + extraCls + '" data-step-index="' + esc(stepIdx) + '" data-step-key="' + esc(stepKey) + '">' +
    ico +
    '<span class="' + textCls + '">' + summaryHtml + '</span>' +
    '</span>';
}

function formatBatchRowHeadHtml(c, isLive){
  const m = (c && c.meta && typeof c.meta === 'object') ? c.meta : {};
  const label = c && c.tool === 'batch_search' ? 'Batch Search' : (c && c.tool === 'batch_read' ? 'Batch Read' : 'Batch');
  const steps = isLive
    ? (Array.isArray(c.liveSteps) ? c.liveSteps : [])
    : (Array.isArray(m.stepSummaries) ? m.stepSummaries : []);
  if (isLive) {
    const total = c.totalSteps != null ? Number(c.totalSteps) : (m.totalCount != null ? Number(m.totalCount) : null);
    if (total != null && total > 0) {
      const done = steps.filter(s => s && !s.running && s.status !== 'running').length;
      const suffix = done > 0
        ? (' (' + done + '/' + total + ' done)')
        : (' (' + total + ' call' + (total === 1 ? '' : 's') + ')');
      return '<span class="sum-verb ico-workflow">' + label + '</span><span class="sum-rest">' + esc(suffix) + '</span>';
    }
    return formatCallTableSummaryHtml({ ...c, ok: true });
  }
  if (!steps.length) {
    return formatCallTableSummaryHtml(c);
  }
  const n = m.totalCount != null ? Number(m.totalCount) : steps.length;
  const adds = Number(m.addedLines || 0);
  const dels = Number(m.removedLines || 0);
  const statsHtml = (adds > 0 ? ' <span class="sum-add">+' + adds + '</span>' : '') +
    (dels > 0 ? ' <span class="sum-del">-' + dels + '</span>' : '');
  if (c.ok === false) {
    const okCnt = m.okCount != null ? Number(m.okCount) : steps.filter(s => s && s.ok && !s.skipped).length;
    return '<span class="sum-verb ico-err">' + label + '</span><span class="sum-rest"> (' + okCnt + '/' + n + ' succeeded)</span>' + statsHtml;
  }
  return '<span class="sum-verb ico-workflow">' + label + '</span><span class="sum-rest"> (' + n + ' call' + (n === 1 ? '' : 's') + ')</span>' + statsHtml;
}

function renderBatchCallCellHtml(c, isLive){
  const m = (c && c.meta && typeof c.meta === 'object') ? c.meta : {};
  const steps = isLive
    ? (Array.isArray(c.liveSteps) ? c.liveSteps : [])
    : (Array.isArray(m.stepSummaries) ? m.stepSummaries : []);
  const headIcon = isLive ? spinnerIconSvg() : toolIconSvg(c.tool || 'batch', c.ok === false ? 'ico-err' : '');
  const headTextCls = 'call-detail-text mono call-batch-head-text' + (!isLive && c.ok === false && !steps.length ? ' call-detail-err' : '');
  const revPill = !isLive && c.reverted
    ? '<span class="pill info" style="flex-shrink:0;">reverted</span>'
    : (!isLive && c.partialReverted ? '<span class="pill info" style="flex-shrink:0;">reverted ' + esc(c.revertedCount) + '/' + esc(c.totalEntryCount) + '</span>' : '');
  const metaChip = formatCallMetaChipHtml(c, isLive);
  const sublinesHtml = steps.length
    ? '<span class="call-batch-sublines">' + steps.map(st => formatBatchStepSublineHtml(st, false)).join('') + '</span>'
    : (isLive ? '<span class="call-batch-sublines" style="display:none;"></span>' : '');
  return '<button type="button" class="call-detail-trigger call-batch-trigger">' +
    '<span class="call-batch-lines">' +
    '<span class="call-batch-head' + (isLive ? ' is-live-shimmer' : '') + '">' +
    headIcon +
    '<span class="' + headTextCls + '">' + formatBatchRowHeadHtml(c, isLive) + '</span>' +
    revPill +
    metaChip +
    '</span>' +
    sublinesHtml +
    '</span>' +
    '</button>';
}

const COMMAND_EXEC_TOOLS = new Set([
  'execute_command', 'run_preset', 'execute',
  'dotnet_build', 'dotnet_test', 'dotnet_format', 'dotnet_project',
  'cargo_check', 'cargo_build', 'cargo_test', 'cargo_lint',
  'node_script', 'node_test', 'node_typecheck',
  'python_test', 'python_lint', 'python_typecheck'
]);

function getCommandFinishShimmer(c){
  if (!c || typeof c !== 'object') return '';
  const m = (c.meta && typeof c.meta === 'object') ? c.meta : null;
  if (c.tool === 'execute' && m && (m.action === 'session_status' || m.action === 'close_session')) return '';
  if (c.tool === 'background_job') {
    let act = m && m.action ? m.action : '';
    if (!act && c.argsObj && c.argsObj.action) act = c.argsObj.action;
    else if (!act && typeof c.args === 'string' && c.args.trim()) {
      try { const parsed = JSON.parse(c.args); if (parsed && parsed.action) act = parsed.action; } catch {}
    }
    if (act === 'status' || act === 'list') return '';
    if (act === 'stop') return c.ok === false ? 'row-finish-err' : 'row-finish-stop';
    if (act === 'start') return c.ok === false ? 'row-finish-err' : 'row-finish-ok';
    return '';
  }
  const isCmd = COMMAND_EXEC_TOOLS.has(c.tool)
    || (m && typeof m.exitCode === 'number');
  if (!isCmd) return '';
  if (m && m.detached) return 'row-finish-detach';
  if (m && (m.stopped || m.status === 'stopped')) return 'row-finish-stop';
  if (m && m.exitCode !== undefined && m.exitCode !== null) {
    return Number(m.exitCode) === 0 ? 'row-finish-ok' : 'row-finish-err';
  }
  return c.ok === false ? 'row-finish-err' : 'row-finish-ok';
}

function getJobFinishShimmer(j){
  if (!j || typeof j !== 'object' || j.status === 'running') return '';
  if (j.status === 'stopped') return 'row-finish-stop';
  if (j.status === 'exited') {
    return (j.exitCode === 0 || j.exitCode == null) ? 'row-finish-ok' : 'row-finish-err';
  }
  return 'row-finish-err';
}
