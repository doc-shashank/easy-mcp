function formatCallTableSummaryHtml(c){
  if (!c) return '';
  if (c.ok === false) {
    return '<span class="sum-del">' + esc(c.error || c.summary || 'Error') + '</span>';
  }
  const tool = c.tool || '';
  const cat = TOOL_ICON_CAT[tool] || '';
  const verb = (text) => '<span class="sum-verb' + (cat ? ' ico-' + cat : '') + '">' + esc(text) + '</span>';
  const rest = (text) => '<span class="sum-rest">' + esc(text) + '</span>';
  const rangeSpan = (text) => '<span class="sum-range">' + esc(text) + '</span>';
  const addSpan = (text) => '<span class="sum-add">' + esc(text) + '</span>';
  const delSpan = (text) => '<span class="sum-del">' + esc(text) + '</span>';

  let a = {};
  if (c.argsObj && typeof c.argsObj === 'object') a = c.argsObj;
  else if (typeof c.args === 'string' && c.args.trim()) {
    try { const parsed = JSON.parse(c.args); if (parsed && typeof parsed === 'object') a = parsed; } catch {}
  }
  const m = (c.meta && typeof c.meta === 'object') ? c.meta : {};
  const isDot = (v) => {
    const s = String(v || '').trim();
    return !s || s === '.' || s === './';
  };
  const baseOf = (p) => String(p || '').replace(/\\/g, '/').split('/').pop() || String(p || '');
  const dirOf = (p) => {
    const parts = String(p || '').replace(/\\/g, '/').split('/');
    parts.pop();
    return parts.length ? parts.join('/') : '.';
  };

  const bodyHtml = (() => {
  switch (tool) {
    case 'project_summary':
      return verb('Checked project summary');
    case 'list_directory': {
      const p = m.path || a.path || '.';
      return verb('Listed Folders') + (isDot(p) ? '' : rest(': ' + p));
    }
    case 'find_files': {
      const pat = m.pattern ?? a.pattern ?? '';
      const cnt = m.matchCount != null ? ' (' + m.matchCount + ' match' + (m.matchCount === 1 ? '' : 'es') + ')' : '';
      return verb('Found Files') + rest((pat ? ': ' + pat : '') + cnt);
    }
    case 'git': {
      const act = m.action || a.action || '';
      if (act === 'status') return verb('Checked Git status');
      if (act === 'branches') return verb('Listed Git branches');
      if (act === 'diff') {
        const p = m.path || a.path || '';
        const flags = [((m.staged ?? a.staged) ? 'staged' : ''), ((m.stat_only ?? a.stat_only) ? 'stat' : '')].filter(Boolean);
        const suffix = (!isDot(p) && p ? ': ' + baseOf(p) : '') + (flags.length ? ' (' + flags.join(', ') + ')' : '');
        return verb('Checked Git diff') + (suffix ? rest(suffix) : '');
      }
      if (act === 'log') {
        const p = m.path || a.path || '';
        const lim = m.limit ?? a.limit ?? 20;
        return verb('Checked Git log') + rest(' for last ' + lim + ' entries' + (!isDot(p) && p ? ' (' + baseOf(p) + ')' : ''));
      }
      if (act === 'show') {
        const cnt = m.commitCount != null ? Number(m.commitCount) : 1;
        return verb('Checked recent git commits') + rest(' : ' + cnt + ' ' + (cnt === 1 ? 'entry' : 'entries'));
      }
      return verb('Git') + (act ? rest(': ' + act) : '');
    }
    case 'background_job': {
      const act = m.action || a.action || '';
      if (act === 'start') {
        const id = m.id || '';
        const cmd = String(m.command ?? a.command ?? '').slice(0, 80);
        return verb('Started a job') + (id ? rest(': ' + id) : (cmd ? rest(': ' + cmd) : ''));
      }
      if (act === 'status') return verb('Checked job status') + rest(' for ' + (m.id || a.id || '(unknown)'));
      if (act === 'stop') return verb('Stopped') + rest(' ' + (m.id || a.id || '(unknown)'));
      if (act === 'list') {
        if (m.count === 0) return verb('Listed jobs') + rest(' : found none');
        if (m.count != null) return verb('Listed jobs') + rest(' : found ' + m.count + ' job' + (m.count === 1 ? '' : 's'));
        return verb('Listed jobs');
      }
      return verb('Background job') + (act ? rest(': ' + act) : '');
    }
    case 'read_file': {
      const p = baseOf(m.path || a.path || '(unknown)');
      const hasRange = (m.startLine != null && m.endLine != null && (m.ranged || a.start_line != null || a.end_line != null))
        || (a.start_line != null || a.end_line != null);
      let rHtml = '';
      if (hasRange) {
        const s = m.startLine ?? a.start_line ?? 1;
        const e = m.endLine ?? a.end_line ?? m.totalLines ?? 'end';
        rHtml = ' ' + rangeSpan('#' + s + ' - #' + e);
      }
      return verb('Read') + ' ' + rest(p) + rHtml;
    }
    case 'read_files': {
      const items = Array.isArray(m.files) && m.files.length
        ? m.files
        : (Array.isArray(m.paths) && m.paths.length
          ? m.paths.map(p => ({ path: p }))
          : (Array.isArray(a.ranges)
            ? a.ranges.map(r => ({ path: r?.path, startLine: r?.start_line, endLine: r?.end_line, ranged: r?.start_line != null || r?.end_line != null })).filter(x => x.path)
            : (Array.isArray(a.paths) ? a.paths.map(p => ({ path: p })) : [])));
      const head = verb('Read ' + items.length + ' file' + (items.length === 1 ? '' : 's'));
      if (!items.length) return head;
      const itemHtml = items.slice(0, 3).map(it => {
        const ranged = it.ranged !== false && (it.ranged === true || it.startLine != null || it.endLine != null);
        const r = (ranged && it.startLine != null && it.endLine != null) ? ' ' + rangeSpan('#' + it.startLine + ' - #' + it.endLine) : '';
        return rest(baseOf(it.path || '?')) + r;
      }).join(rest(', ')) + (items.length > 3 ? rest(', +' + (items.length - 3) + ' more') : '');
      return head + rest(' : ') + itemHtml;
    }
    case 'file_outline':
      return verb('Checked outline') + rest(' of ' + baseOf(m.path || a.path || '(unknown)'));
    case 'get_file_info':
      return verb('Checked file info') + rest(' of ' + baseOf(m.path || a.path || '(unknown)'));
    case 'search_files': {
      const q = String(m.query ?? a.query ?? '').slice(0, 60);
      const p = m.path || a.path || '.';
      const scopePart = isDot(p) ? '' : ' in ' + p;
      const cnt = m.matchCount != null ? ' (' + m.matchCount + ' match' + (m.matchCount === 1 ? '' : 'es') + ')' : '';
      return verb('Searched') + rest(' "' + q + '"' + scopePart + cnt);
    }
    case 'fetch_url': {
      const raw = String(m.url || a.url || '');
      let disp = raw;
      try { const u = new URL(raw); disp = u.host + (u.pathname === '/' ? '' : u.pathname); } catch {}
      return verb('Browsed') + rest(' ' + disp.slice(0, 90));
    }
    case 'create_directory':
      return verb('Created directory') + rest(': ' + (m.path || a.path || '(unknown)'));
    case 'write_file': {
      const p = baseOf(m.path || a.path || '(unknown)');
      const linesHtml = (m.lines != null && Number(m.lines) > 0) ? ' ' + addSpan('+' + m.lines) : '';
      return verb('Created') + rest(' ' + p) + linesHtml;
    }
    case 'write_files': {
      const list = (Array.isArray(m.files)
        ? m.files.map(x => x.path)
        : (Array.isArray(a.files) ? a.files.map(x => x?.path).filter(Boolean) : [])).map(baseOf);
      if (list.length === 1) return verb('Written') + rest(' to ' + list[0]);
      const preview = list.slice(0, 3).join(', ') + (list.length > 3 ? ' +' + (list.length - 3) + ' more' : '');
      return verb('Written') + rest(' to ' + list.length + ' files' + (preview ? ': ' + preview : ''));
    }
    case 'edit_file': {
      const p = baseOf(m.path || a.path || '(unknown)');
      const adds = Number(m.addedLines || 0);
      const dels = Number(m.removedLines || 0);
      const parts = [
        verb('Edited'),
        rest(' ' + p),
        adds > 0 ? ' ' + addSpan('+' + adds) : '',
        dels > 0 ? ' ' + delSpan('-' + dels) : ''
      ];
      return parts.join('');
    }
    case 'edit_files': {
      const list = (Array.isArray(m.files)
        ? m.files.map(x => x.path)
        : (Array.isArray(a.edits) ? [...new Set(a.edits.map(x => x?.path).filter(Boolean))] : [])).map(baseOf);
      const adds = Number(m.addedLines || 0);
      const dels = Number(m.removedLines || 0);
      const label = list.length === 1
        ? list[0]
        : (list.length + ' files' + (list.length ? ': ' + list.slice(0, 3).join(', ') + (list.length > 3 ? ' +' + (list.length - 3) + ' more' : '') : ''));
      const parts = [
        verb('Edited'),
        rest(' ' + label),
        adds > 0 ? ' ' + addSpan('+' + adds) : '',
        dels > 0 ? ' ' + delSpan('-' + dels) : ''
      ];
      return parts.join('');
    }
    case 'move_file': {
      const from = m.from || a.from || '?';
      const to = m.to || a.to || '?';
      const oldDir = dirOf(from);
      const newDir = dirOf(to);
      const oldBase = baseOf(from);
      const newBase = baseOf(to);
      if (m.renamed || oldDir === newDir) {
        return verb('Renamed') + rest(' ' + oldBase + ' to ' + newBase);
      }
      return verb('Moved') + rest(' ' + oldBase + ' from ' + oldDir + ' to ' + newDir);
    }
    case 'execute_command': {
      const cmd = String(m.command ?? a.command ?? '').slice(0, 80);
      return verb('Ran Command') + (cmd ? rest(': ' + cmd) : '');
    }
    case 'delete_file':
      return verb('Deleted') + rest(' ' + baseOf(m.path || a.path || '(unknown)'));
    case 'run_preset': {
      const name = m.name || a.name || '(unknown)';
      return verb('Ran preset') + rest(': ' + name);
    }
    case 'set_project':
      return verb('Switched project') + rest(': ' + (m.project || a.path || ''));
    case 'dotnet_build': {
      const target = m.target || a.target || '';
      const cfg = m.configuration || a.configuration || '';
      const bits = [target ? baseOf(target) : '', cfg].filter(Boolean).join(' · ');
      return verb('dotnet build') + (bits ? rest(' (' + bits + ')') : '');
    }
    case 'dotnet_test': {
      const target = m.target || a.target || '';
      const filt = m.filter || a.filter || '';
      const bits = [target ? baseOf(target) : '', filt ? 'filter: ' + String(filt).slice(0, 40) : ''].filter(Boolean).join(' · ');
      return verb('dotnet test') + (bits ? rest(' (' + bits + ')') : '');
    }
    case 'dotnet_format': {
      const target = m.target || a.target || '';
      const ver = (m.verifyNoChanges ?? a.verify_no_changes) ? 'verify' : '';
      const bits = [target ? baseOf(target) : '', ver].filter(Boolean).join(' · ');
      return verb('dotnet format') + (bits ? rest(' (' + bits + ')') : '');
    }
    case 'dotnet_project': {
      const act = m.action || a.action || 'project';
      const target = m.target || a.target || '';
      return verb('dotnet ' + act) + (target ? rest(' (' + baseOf(target) + ')') : '');
    }
    case 'cargo_check': {
      const pkg = m.package || a.package || '';
      const rel = (m.release ?? a.release) ? 'release' : '';
      const bits = [pkg, rel].filter(Boolean).join(' · ');
      return verb('cargo check') + (bits ? rest(' (' + bits + ')') : '');
    }
    case 'cargo_build': {
      const pkg = m.package || a.package || m.bin || a.bin || '';
      const rel = (m.release ?? a.release) ? 'release' : '';
      const bits = [pkg, rel].filter(Boolean).join(' · ');
      return verb('cargo build') + (bits ? rest(' (' + bits + ')') : '');
    }
    case 'cargo_test': {
      const pkg = m.package || a.package || '';
      const filt = m.filter || a.filter || '';
      const bits = [pkg, filt ? 'filter: ' + String(filt).slice(0, 40) : ''].filter(Boolean).join(' · ');
      return verb('cargo test') + (bits ? rest(' (' + bits + ')') : '');
    }
    case 'cargo_lint': {
      const act = m.action || a.action || 'clippy';
      const pkg = m.package || a.package || '';
      return verb('cargo ' + act) + (pkg ? rest(' (' + pkg + ')') : '');
    }
    case 'node_script': {
      if (m.listOnly || a.list_only) return verb('Listed scripts') + rest(m.count != null ? ' (' + m.count + ')' : '');
      const pm = m.packageManager || 'npm';
      const script = m.script || a.script || '(script)';
      return verb(pm + ' run') + rest(' ' + script);
    }
    case 'node_test': {
      const runner = m.runner || a.runner || 'node';
      const pat = m.testNamePattern || a.test_name_pattern || '';
      const label = runner === 'pm' ? ((m.packageManager || 'npm') + ' test') : 'node --test';
      return verb(label) + (pat ? rest(' (' + String(pat).slice(0, 35) + ')') : '');
    }
    case 'node_typecheck': {
      const proj = m.project || a.project || '';
      return verb('tsc --noEmit') + (proj ? rest(' (' + baseOf(proj) + ')') : '');
    }
    case 'python_test': {
      const k = m.kExpr || a.k_expr || '';
      const ps = Array.isArray(m.paths) && m.paths.length ? m.paths.map(baseOf).slice(0, 2).join(', ') : '';
      const bits = [ps, k ? '-k ' + String(k).slice(0, 35) : ''].filter(Boolean).join(' · ');
      return verb('pytest') + (bits ? rest(' (' + bits + ')') : '');
    }
    case 'python_lint': {
      const act = m.action || a.action || 'check';
      const fix = (m.fix ?? a.fix) ? ' --fix' : '';
      return verb('ruff ' + act) + (fix ? rest(fix) : '');
    }
    case 'python_typecheck': {
      const tc = m.tool || a.tool || 'pyright';
      return verb(tc);
    }
    case 'available_paths': {
      const cnt = m.count != null ? Number(m.count) : null;
      return cnt != null ? verb('Listed CLI paths') + rest(' (' + cnt + ')') : verb('Listed CLI paths');
    }
    case 'execute': {
      const id = m.identifier || a.identifier || '(unknown)';
      const act = m.action || a.action || 'run';
      if (act && act !== 'run') return verb('CLI ' + id) + rest(' · ' + act);
      const preview = a.command
        ? String(a.command).split(/\r?\n/)[0].slice(0, 60)
        : (Array.isArray(a.args) && a.args.length ? a.args.join(' ').slice(0, 60) : '');
      const modeTag = m.mode === 'repl' ? ' [REPL]' : '';
      return verb('CLI ' + id) + rest(modeTag + (preview ? ': ' + preview : ''));
    }
    case 'batch_search':
    case 'batch_read':
    case 'batch': {
      const toolsList = Array.isArray(m.tools)
        ? m.tools
        : (Array.isArray(a.calls) ? a.calls.map(x => x?.tool).filter(Boolean) : []);
      const n = m.totalCount != null ? m.totalCount : toolsList.length;
      const preview = toolsList.slice(0, 4).join(', ') + (toolsList.length > 4 ? ', +' + (toolsList.length - 4) + ' more' : '');
      const adds = Number(m.addedLines || 0);
      const dels = Number(m.removedLines || 0);
      const statsHtml = (adds > 0 ? ' ' + addSpan('+' + adds) : '') + (dels > 0 ? ' ' + delSpan('-' + dels) : '');
      const label = tool === 'batch_search' ? 'Batch Search' : (tool === 'batch_read' ? 'Batch Read' : 'Batch');
      return verb(label) + rest(' (' + n + ' call' + (n === 1 ? '' : 's') + (preview ? ': ' + preview : '') + ')') + statsHtml;
    }
    default:
      return esc(c.summary || tool || 'tool');
  }
  })();

  if (m.detached && !isBatchToolName(tool)) {
    const dest = m.jobId ? formatDetachedJobLabel(m.jobId) : 'background job';
    return bodyHtml + rest(' · ') + '<span class="sum-detach">Dispatched to ' + esc(dest) + '</span>';
  }
  return bodyHtml;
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

function computeLineDiff(oldText, newText){
  const oldStr = oldText == null ? '' : String(oldText).replace(/\r\n/g, '\n');
  const newStr = newText == null ? '' : String(newText).replace(/\r\n/g, '\n');
  const a = oldStr === '' ? [] : oldStr.split('\n');
  const b = newStr === '' ? [] : newStr.split('\n');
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
  for (let i = ctxStart; i < prefix; i++) ops.push({ type: 'ctx', line: a[i] });

  if (midA.length === 0) {
    for (const line of midB) ops.push({ type: 'add', line });
  } else if (midB.length === 0) {
    for (const line of midA) ops.push({ type: 'del', line });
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
        rawMid.push({ type: 'ctx', line: midA[i] });
        i++; j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        rawMid.push({ type: 'del', line: midA[i] });
        i++;
      } else {
        rawMid.push({ type: 'add', line: midB[j] });
        j++;
      }
    }
    while (i < m) rawMid.push({ type: 'del', line: midA[i++] });
    while (j < n) rawMid.push({ type: 'add', line: midB[j++] });

    // Collapse long unchanged interior runs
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
        ops.push({ type: 'ctx', line: '… (' + (runEnd - runStart - 6) + ' unchanged lines) …' });
        for (let k = runEnd - 3; k < runEnd; k++) ops.push(rawMid[k]);
      } else {
        for (let k = runStart; k < runEnd; k++) ops.push(rawMid[k]);
      }
      runStart = runEnd;
    }
  } else {
    for (const line of midA) ops.push({ type: 'del', line });
    for (const line of midB) ops.push({ type: 'add', line });
  }

  const sufStart = a.length - suffix;
  const sufEnd = Math.min(a.length, sufStart + 3);
  for (let i = sufStart; i < sufEnd; i++) ops.push({ type: 'ctx', line: a[i] });

  let adds = 0;
  let dels = 0;
  for (const op of ops) {
    if (op.type === 'add') adds++;
    else if (op.type === 'del') dels++;
  }
  return { ops, adds, dels };
}

function renderDiffBlock(label, oldText, newText, opts){
  const { ops, adds, dels } = computeLineDiff(oldText, newText);
  const renderOp = (op) => {
    if (op.type === 'del') return '<div class="diff-line diff-del">- ' + esc(op.line) + '</div>';
    if (op.type === 'add') return '<div class="diff-line diff-add">+ ' + esc(op.line) + '</div>';
    return '<div class="diff-line diff-ctx">  ' + esc(op.line) + '</div>';
  };
  const PREVIEW_CAP = 250;
  const headOps = ops.slice(0, PREVIEW_CAP);
  const headHtml = headOps.map(renderOp).join('');
  const restOps = ops.slice(PREVIEW_CAP);
  const restHtml = restOps.length
    ? '<div class="diff-lines-rest" style="display:none">' + restOps.map(renderOp).join('') + '</div>'
    : '';
  const expandBtn = restOps.length
    ? '<button type="button" class="diff-expand-btn" data-diff-expand="1">Show all ' + ops.length + ' lines (+' + restOps.length + ' more)</button>'
    : '';
  // Build side-by-side split view (with expandable remainder matching Unified view)
  const buildSplitCols = (opsSlice) => {
    const left = [];
    const right = [];
    for (let i = 0; i < opsSlice.length; i++) {
      const op = opsSlice[i];
      if (op.type === 'ctx') {
        left.push('<div class="diff-line diff-split-row diff-ctx">  ' + esc(op.line) + '</div>');
        right.push('<div class="diff-line diff-split-row diff-ctx">  ' + esc(op.line) + '</div>');
      } else if (op.type === 'del') {
        const delRun = [];
        while (i < opsSlice.length && opsSlice[i].type === 'del') delRun.push(opsSlice[i++].line);
        const addRun = [];
        while (i < opsSlice.length && opsSlice[i].type === 'add') addRun.push(opsSlice[i++].line);
        i--;
        const rows = Math.max(delRun.length, addRun.length);
        for (let r = 0; r < rows; r++) {
          left.push(r < delRun.length
            ? '<div class="diff-line diff-split-row diff-del">- ' + esc(delRun[r]) + '</div>'
            : '<div class="diff-line diff-split-row diff-empty-slot">&nbsp;</div>');
          right.push(r < addRun.length
            ? '<div class="diff-line diff-split-row diff-add">+ ' + esc(addRun[r]) + '</div>'
            : '<div class="diff-line diff-split-row diff-empty-slot">&nbsp;</div>');
        }
      } else if (op.type === 'add') {
        left.push('<div class="diff-line diff-split-row diff-empty-slot">&nbsp;</div>');
        right.push('<div class="diff-line diff-split-row diff-add">+ ' + esc(op.line) + '</div>');
      }
    }
    return { leftHtml: left.join(''), rightHtml: right.join('') };
  };
  const headSplit = buildSplitCols(headOps);
  const restSplit = restOps.length ? buildSplitCols(restOps) : null;
  const splitLeftRest = restSplit ? '<div class="diff-lines-rest" style="display:none">' + restSplit.leftHtml + '</div>' : '';
  const splitRightRest = restSplit ? '<div class="diff-lines-rest" style="display:none">' + restSplit.rightHtml + '</div>' : '';
  const splitHtml = '<div class="diff-body diff-split" style="display:none">' +
    '<div class="diff-split-col">' + (headSplit.leftHtml || '<div class="diff-line diff-ctx">(none)</div>') + splitLeftRest + '</div>' +
    '<div class="diff-split-col">' + (headSplit.rightHtml || '<div class="diff-line diff-ctx">(none)</div>') + splitRightRest + '</div>' +
    '</div>';
  const truncNote = (opts && (opts.removedTruncated || opts.insertedTruncated))
    ? '<div class="diff-note">Preview truncated at 16,000 chars per side for large edit.</div>'
    : '';
  const stats = '<span class="diff-hdr-right">' +
    '<button type="button" class="diff-mode-btn" data-diff-mode="1" title="Toggle Unified / Split diff view">Split</button>' +
    '<span class="diff-stats"><span class="diff-stat-add">+' + adds + '</span><span class="diff-stat-del">-' + dels + '</span></span>' +
    '</span>';
  return '<div class="diff-block">' +
    '<div class="diff-hdr"><span>' + esc(label) + '</span>' + stats + '</div>' +
    '<div class="diff-body diff-unified">' + (headHtml || '<div class="diff-line diff-ctx">(no changes)</div>') + restHtml + '</div>' +
    splitHtml +
    truncNote + expandBtn +
    '</div>';
}

function renderStructuredArgs(tool, parsedArgs, meta){
  const a = (parsedArgs && typeof parsedArgs === 'object') ? parsedArgs : {};
  const m = (meta && typeof meta === 'object') ? meta : {};
  let html = '';
  if (tool === 'edit_file') {
    const p = m.path || a.path || '';
    if (p) html += detailRow('Target File', p, false, p, p);
    const parsedItems = Array.isArray(a.edits) && a.edits.length
      ? a.edits
      : ((a.old_text !== undefined || a.new_text !== undefined || a.start_line !== undefined || a.insert_after_line !== undefined)
        ? [{ old_text: a.old_text, new_text: a.new_text, start_line: a.start_line, end_line: a.end_line, insert_after_line: a.insert_after_line }]
        : []);
    const metaEdits = Array.isArray(m.edits) ? m.edits : [];
    const editCount = Math.max(parsedItems.length, metaEdits.length);
    const blocks = [];
    for (let idx = 0; idx < editCount; idx++) {
      const it = parsedItems[idx] || {};
      const mInfo = metaEdits[idx] || null;
      let lineTag = '';
      if (mInfo && mInfo.mode === 'insert-after') lineTag = ' (inserted after line ' + mInfo.afterLine + ')';
      else if (mInfo && mInfo.startLine) lineTag = ' (lines ' + mInfo.startLine + '–' + mInfo.endLine + ')';
      const title = (editCount > 1 ? 'Edit #' + (idx + 1) : 'Changes') + lineTag;
      const beforeText = (mInfo && mInfo.removedText !== undefined) ? mInfo.removedText : (it.old_text ?? '');
      const afterText = (mInfo && mInfo.insertedText !== undefined) ? mInfo.insertedText : (it.new_text ?? '');
      blocks.push(renderDiffBlock(title, beforeText, afterText, {
        removedTruncated: !!(mInfo && mInfo.removedTruncated),
        insertedTruncated: !!(mInfo && mInfo.insertedTruncated)
      }));
    }
    if (blocks.length) html += detailHtmlRow('Diff', blocks.join(''));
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
            byPath.get(fp).edits.push({ removedText: it?.old_text ?? '', insertedText: it?.new_text ?? '' });
          }
          return [...byPath.values()];
        })();
    if (filesForView.length) {
      html += detailRow('Target Files', filesForView.map(f => f.path).join(', '));
      const allBlocks = [];
      for (const f of filesForView) {
        const editsArr = Array.isArray(f.edits) ? f.edits : [];
        editsArr.forEach((mInfo, idx) => {
          let lineTag = '';
          if (mInfo && mInfo.mode === 'insert-after') lineTag = ' (inserted after line ' + mInfo.afterLine + ')';
          else if (mInfo && mInfo.startLine) lineTag = ' (lines ' + mInfo.startLine + '–' + mInfo.endLine + ')';
          const title = (f.path || '(file)') + (editsArr.length > 1 ? ' #' + (idx + 1) : '') + lineTag;
          allBlocks.push(renderDiffBlock(title, mInfo?.removedText ?? '', mInfo?.insertedText ?? '', {
            removedTruncated: !!(mInfo && mInfo.removedTruncated),
            insertedTruncated: !!(mInfo && mInfo.insertedTruncated)
          }));
        });
      }
      if (allBlocks.length) html += detailHtmlRow('Diff', allBlocks.join(''));
    }
  } else if (tool === 'write_file') {
    const p = m.path || a.path || '';
    if (p) html += detailRow('Target File', p + (m.lines != null ? ' (' + m.lines + ' lines)' : ''), false, p, p);
    if (typeof a.content === 'string') html += detailTextareaRow('File Content', a.content, { copyable: true });
  } else if (tool === 'write_files' && Array.isArray(a.files)) {
    html += a.files.map((f, idx) =>
      detailTextareaRow('File #' + (idx + 1) + ': ' + (f?.path || ''), String(f?.content ?? ''), { copyable: true })
    ).join('');
  } else if (tool === 'execute_command' || (tool === 'background_job' && a.action === 'start')) {
    if (a.command) html += detailTextareaRow('Shell Command', '$ ' + a.command, { wrap: true, rows: 2, copyable: true });
    if (a.shell && a.shell !== 'auto') html += detailRow('Shell', a.shell);
    if (a.timeout_ms) html += detailRow('Timeout', a.timeout_ms + ' ms');
  } else if (tool === 'background_job') {
    if (a.action) html += detailRow('Action', a.action);
    if (a.id) html += detailRow('Job ID', a.id);
    if (a.active_only) html += detailRow('Filter', 'active_only');
  } else if (tool === 'git') {
    if (a.action) html += detailRow('Action', a.action);
    if (a.repo_path && a.repo_path !== '.' && a.repo_path !== './') html += detailRow('Repo Path', a.repo_path);
    if (a.path && a.path !== '.' && a.path !== './') html += detailRow('Path', a.path);
    if (a.ref) html += detailRow('Ref', a.ref);
    if (a.limit != null) html += detailRow('Limit', String(a.limit));
  } else if (tool === 'fetch_url' && a.url) {
    const safeUrl = /^https:\/\//i.test(String(a.url)) ? String(a.url) : '';
    if (safeUrl) {
      html += detailHtmlRow('URL', '<a class="tool-link mono" href="' + esc(safeUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(safeUrl) + '</a>');
    } else {
      html += detailRow('URL', String(a.url));
    }
  } else if (tool === 'read_file') {
    if (a.path) html += detailRow('File', a.path, false, a.path, a.path);
    if (a.start_line != null || a.end_line != null) {
      html += detailRow('Line Range', (a.start_line ?? 1) + ' – ' + (a.end_line ?? 'end'));
    }
  } else if (tool === 'read_files' && (Array.isArray(a.paths) || Array.isArray(a.ranges))) {
    const list = Array.isArray(a.ranges)
      ? a.ranges.map(r => (r?.path || '?') + (r?.start_line != null || r?.end_line != null ? ' (lines ' + (r?.start_line ?? 1) + '–' + (r?.end_line ?? 'end') + ')' : ''))
      : a.paths;
    html += detailTextareaRow('Files (' + list.length + ')', list.join('\n'), { wrap: false });
  } else if (tool === 'file_outline') {
    if (a.path) html += detailRow('File', a.path, false, a.path, a.path);
    if (m.symbolCount != null) html += detailRow('Symbols', String(m.symbolCount) + (m.totalLines != null ? ' (' + m.totalLines + ' lines)' : ''));
  } else if (tool === 'search_files') {
    if (a.query) html += detailRow('Query', a.query);
    if (a.path) html += detailRow('Scope', a.path);
    if (a.file_pattern) html += detailRow('File Pattern', a.file_pattern);
    if (m.matchCount != null) html += detailRow('Matches', String(m.matchCount));
  } else if (tool === 'find_files') {
    if (a.pattern) html += detailRow('Pattern', a.pattern);
    if (a.path && a.path !== '.' && a.path !== './') html += detailRow('Scope', a.path);
    if (m.matchCount != null) html += detailRow('Matches', String(m.matchCount));
  } else if (isBatchToolName(tool)) {
    const modeLabel = m.mode || a.mode || 'parallel_reads';
    html += detailRow('Mode', modeLabel + (m.stopOnError != null ? ' · stop_on_error: ' + m.stopOnError : ''));
    if (m.totalCount != null) {
      const parts = [m.okCount + '/' + m.totalCount + ' succeeded'];
      if (m.failedCount) parts.push(m.failedCount + ' failed');
      if (m.skippedCount) parts.push(m.skippedCount + ' skipped');
      html += detailRow('Outcome', parts.join(', '));
    }
    const stepsForView = Array.isArray(m.steps) && m.steps.length
      ? m.steps
      : (Array.isArray(a.calls)
        ? a.calls.map((c, idx) => ({
            index: idx + 1,
            id: c?.id || '',
            tool: c?.tool || '(unknown)',
            ok: null,
            skipped: false,
            ms: null,
            summary: '',
            args: c?.arguments || {},
            meta: null
          }))
        : []);
    if (stepsForView.length) {
      const cardsHtml = stepsForView.map((st, idx) => {
        const stTool = st.tool || '(unknown)';
        const stepNum = st.index || (idx + 1);
        const pillHtml = st.skipped
          ? '<span class="pill info">SKIPPED</span>'
          : (st.ok === true
            ? '<span class="pill ok">OK</span>'
            : (st.ok === false
              ? '<span class="pill err">ERROR</span>'
              : '<span class="pill run">PENDING</span>'));
        const idTag = st.id ? ' <span class="muted mono">(' + esc(st.id) + ')</span>' : '';
        const msTag = st.ms != null ? '<span class="batch-step-ms">' + esc(st.ms) + ' ms</span>' : '';
        const sumText = st.summary || '';
        const stArgs = (st.args && typeof st.args === 'object') ? st.args : {};
        const stMeta = (st.meta && typeof st.meta === 'object') ? st.meta : {};
        let bodyHtml = '';
        if (st.error) {
          bodyHtml += detailTextareaRow('Error', st.error, { variant: 'err', wrap: true, rows: 3 });
        }
        if (stTool === 'write_file') {
          const p = stMeta.path || stArgs.path || '(file)';
          bodyHtml += detailRow('Target File', p + (stMeta.lines != null ? ' (' + stMeta.lines + ' lines)' : ''), false, p, p);
          if (typeof stArgs.content === 'string') {
            bodyHtml += detailHtmlRow('Diff', renderDiffBlock(p, '', stArgs.content, { insertedTruncated: !!stArgs.contentTruncated }));
          }
        } else if (stTool === 'write_files' && Array.isArray(stArgs.files)) {
          const wBlocks = stArgs.files.map(f => renderDiffBlock(f?.path || '(file)', '', String(f?.content ?? ''), { insertedTruncated: !!f?.contentTruncated }));
          if (wBlocks.length) bodyHtml += detailHtmlRow('Diff', wBlocks.join(''));
        } else if (!isBatchToolName(stTool)) {
          bodyHtml += renderStructuredArgs(stTool, stArgs, stMeta);
        }
        if (!bodyHtml) {
          bodyHtml = '<div class="muted mono" style="font-size:11px;">No additional step details.</div>';
        }
        const openAttr = (st.ok === false || stTool === 'edit_file' || stTool === 'edit_files' || stTool === 'write_file') ? ' open' : '';
        return '<details class="batch-step-card" data-step-index="' + esc(stepNum) + '"' + openAttr + '>' +
          '<summary class="batch-step-head">' +
          '<span class="batch-step-idx">#' + esc(stepNum) + '</span>' +
          toolIconSvg(stTool, st.ok === false ? 'ico-err' : '') +
          '<strong>' + esc(stTool) + '</strong>' + idTag +
          pillHtml +
          '<span class="batch-step-summary" title="' + esc(sumText) + '">' + esc(sumText) + '</span>' +
          msTag +
          '</summary>' +
          '<div class="batch-step-body">' + bodyHtml + '</div>' +
          '</details>';
      }).join('');
      html += detailHtmlRow('Steps (' + stepsForView.length + ')', '<div class="batch-steps-list">' + cardsHtml + '</div>');
    }
  } else if (tool === 'dotnet_build' || tool === 'dotnet_test' || tool === 'dotnet_format' || tool === 'dotnet_project') {
    if (a.action) html += detailRow('Action', a.action);
    if (m.target || a.target) html += detailRow('Target', m.target || a.target, false, m.target || a.target, m.target || a.target);
    if (m.configuration || a.configuration) html += detailRow('Configuration', m.configuration || a.configuration);
    if (a.filter) html += detailRow('Filter', a.filter);
    if (a.severity) html += detailRow('Severity', a.severity);
    if (a.verify_no_changes) html += detailRow('Mode', 'verify_no_changes');
    if (a.no_restore) html += detailRow('Restore', 'skipped (--no-restore)');
    if (a.no_build) html += detailRow('Build', 'skipped (--no-build)');
    if (a.outdated) html += detailRow('Packages', 'outdated only');
    if (Array.isArray(a.include) && a.include.length) html += detailRow('Include', a.include.join(', '));
    if (a.blame_hang_timeout) html += detailRow('Hang Timeout', a.blame_hang_timeout);
  } else if (tool === 'cargo_check' || tool === 'cargo_build' || tool === 'cargo_test' || tool === 'cargo_lint') {
    if (a.action) html += detailRow('Action', a.action);
    if (m.manifestPath || a.manifest_path) html += detailRow('Manifest', m.manifestPath || a.manifest_path);
    if (m.package || a.package) html += detailRow('Package', m.package || a.package);
    if (m.bin || a.bin) html += detailRow('Binary', m.bin || a.bin);
    if (m.release ?? a.release) html += detailRow('Profile', 'release (--release)');
    if (m.allTargets ?? a.all_targets) html += detailRow('Targets', 'all (--all-targets)');
    if (a.filter) html += detailRow('Filter', a.filter);
    if (a.nocapture) html += detailRow('Output', '--nocapture');
    if (a.deny_warnings) html += detailRow('Warnings', 'denied (-D warnings)');
    if (Array.isArray(a.features) && a.features.length) html += detailRow('Features', a.features.join(', '));
  } else if (tool === 'node_script' || tool === 'node_test' || tool === 'node_typecheck') {
    if (m.packageManager) html += detailRow('Package Manager', m.packageManager);
    if (m.script || a.script) html += detailRow('Script', m.script || a.script);
    if (a.runner) html += detailRow('Runner', a.runner);
    if (m.project || a.project) html += detailRow('Project', m.project || a.project);
    if (m.dir || a.dir) html += detailRow('Directory', m.dir || a.dir);
    if (a.test_name_pattern) html += detailRow('Test Pattern', a.test_name_pattern);
    if (Array.isArray(a.paths) && a.paths.length) html += detailRow('Paths', a.paths.join(', '));
    if (Array.isArray(a.args) && a.args.length) html += detailRow('Args', a.args.join(' '));
  } else if (tool === 'python_test' || tool === 'python_lint' || tool === 'python_typecheck') {
    if (a.action) html += detailRow('Action', a.action);
    if (m.tool || a.tool) html += detailRow('Typechecker', m.tool || a.tool);
    if (a.k_expr) html += detailRow('Filter (-k)', a.k_expr);
    if (a.marker) html += detailRow('Marker (-m)', a.marker);
    if (a.fix) html += detailRow('Auto-fix', 'enabled (--fix)');
    if (Array.isArray(m.paths) && m.paths.length) html += detailRow('Paths', m.paths.join(', '));
    else if (Array.isArray(a.paths) && a.paths.length) html += detailRow('Paths', a.paths.join(', '));
  } else if (tool === 'available_paths') {
    if (m.count != null) html += detailRow('Configured CLIs', String(m.count));
    if (a.include_status === false) html += detailRow('Status Check', 'skipped');
  } else if (tool === 'execute') {
    if (m.identifier || a.identifier) html += detailRow('CLI Identifier', m.identifier || a.identifier);
    if (a.action && a.action !== 'run') html += detailRow('Action', a.action);
    if (m.mode) html += detailRow('Execution Mode', m.mode + (m.promoted ? ' (auto-promoted)' : ''));
    if (m.pid != null) html += detailRow('PID', String(m.pid));
    if (Array.isArray(a.args) && a.args.length) html += detailRow('Arguments', a.args.join(' '), false, a.args.join(' '), a.args.join(' '));
    if (a.command) html += detailTextareaRow('Command', a.command, { wrap: true, rows: 2, copyable: true });
    if (a.input) html += detailTextareaRow('Stdin Input', a.input, { wrap: true, rows: 2, copyable: true });
    if (a.timeout_ms) html += detailRow('Timeout', a.timeout_ms + ' ms');
  } else if (tool === 'move_file') {
    if (a.from || a.to) html += detailRow('Move', (a.from || '?') + ' → ' + (a.to || '?'));
  } else if (a.path && a.path !== '.' && a.path !== './') {
    html += detailRow('Path', a.path, false, a.path, a.path);
  }
  return html;
}

function renderToolResult(d){
  if (!d || !d.ok) return '';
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
      out += detailHtmlRow('Exit Code', '<span class="pill ' + (exitCode === 0 ? 'ok' : 'err') + '">Exit ' + esc(exitCode) + '</span>');
    } else if (d.tool === 'execute' && m.mode === 'repl') {
      out += detailHtmlRow('REPL Session', '<span class="pill ok">Live · PID ' + esc(m.pid ?? '—') + '</span>');
    }
    if (outBody || resultStr) {
      out += detailTextareaRow('Output', outBody || '(no output)', { wrap: true, copyable: true });
    }
    return out;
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
    let out = detailRow('Type', info.type || '—');
    out += detailRow('Size', sizeLabel);
    if (info.modified) out += detailHtmlRow('Modified', '<span class="mono" title="' + esc(info.modified) + '">' + formatCallTimeHtml(info.modified) + '</span>');
    if (info.created) out += detailHtmlRow('Created', '<span class="mono" title="' + esc(info.created) + '">' + formatCallTimeHtml(info.created) + '</span>');
    return out;
  }
  if (resultStr) {
    return detailTextareaRow('Output', resultStr, { wrap: true, copyable: true });
  }
  return '';
}

const WRITE_TOOL_NAMES = new Set(['write_file', 'write_files', 'edit_file', 'edit_files', 'delete_file', 'move_file', 'create_directory', 'set_project']);

function filterRecentCalls(calls, mode, query){
  const list = Array.isArray(calls) ? calls : [];
  const q = String(query || '').trim().toLowerCase();
  return list.filter(c => {
    if (mode === 'errors' && c.ok !== false) return false;
    if (mode === 'writes' && !WRITE_TOOL_NAMES.has(c.tool) && !(c.tool === 'batch' && c.meta && c.meta.hasWrites)) return false;
    if (!q) return true;
    const subSteps = Array.isArray(c.meta?.stepSummaries) ? c.meta.stepSummaries : (Array.isArray(c.liveSteps) ? c.liveSteps : []);
    const subText = subSteps.map(s => [s.tool, s.summary, s.error].filter(Boolean).join(' ')).join(' ');
    const hay = [c.tool, c.summary, c.error, c.args, c.source, subText].filter(Boolean).join(' ').toLowerCase();
    return hay.includes(q);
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
  return '<div class="call-batch-subline' + extraCls + '" data-step-index="' + esc(stepIdx) + '" data-step-key="' + esc(stepKey) + '">' +
    ico +
    '<span class="' + textCls + '">' + summaryHtml + '</span>' +
    '</div>';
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
    ? '<div class="call-batch-sublines">' + steps.map(st => formatBatchStepSublineHtml(st, false)).join('') + '</div>'
    : (isLive ? '<div class="call-batch-sublines" style="display:none;"></div>' : '');
  return '<button type="button" class="call-detail-trigger call-batch-trigger">' +
    '<div class="call-batch-lines">' +
    '<div class="call-batch-head' + (isLive ? ' is-live-shimmer' : '') + '">' +
    headIcon +
    '<span class="' + headTextCls + '">' + formatBatchRowHeadHtml(c, isLive) + '</span>' +
    revPill +
    metaChip +
    '</div>' +
    sublinesHtml +
    '</div>' +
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
    if (act === 'stop' || act === 'start') return c.ok === false ? 'row-finish-err' : 'row-finish-ok';
    return '';
  }
  const isCmd = COMMAND_EXEC_TOOLS.has(c.tool)
    || (m && typeof m.exitCode === 'number');
  if (!isCmd) return '';
  if (m && m.detached) return 'row-finish-detach';
  if (m && m.exitCode !== undefined && m.exitCode !== null) {
    return Number(m.exitCode) === 0 ? 'row-finish-ok' : 'row-finish-err';
  }
  return c.ok === false ? 'row-finish-err' : 'row-finish-ok';
}

function getJobFinishShimmer(j){
  if (!j || typeof j !== 'object' || j.status === 'running') return '';
  if (j.status === 'stopped') return 'row-finish-ok';
  if (j.status === 'exited') {
    return (j.exitCode === 0 || j.exitCode == null) ? 'row-finish-ok' : 'row-finish-err';
  }
  return 'row-finish-err';
}
