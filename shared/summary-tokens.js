'use strict';

// Single source of truth for structured tool-call summary tokens shared by both
// the server (plain text + dashboard payload) and the browser dashboard (HTML spans).
// Token shapes: { t: 'v'|'r'|'sp'|'range'|'add'|'del'|'detach', s: string }.

function _sumIsDot(v) {
  const s = String(v || '').trim();
  return !s || s === '.' || s === './';
}

function _sumClip(str, max) {
  const s = String(str ?? '').replace(/\s+/g, ' ').trim();
  if (!max || s.length <= max) return s;
  return s.slice(0, Math.max(1, max - 1)).trimEnd() + '…';
}

function _sumBaseOf(p) {
  const s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!s) return '(unknown)';
  const parts = s.split('/');
  return parts[parts.length - 1] || s;
}

function _sumDirOf(p) {
  const parts = String(p || '').replace(/\\/g, '/').split('/');
  parts.pop();
  return parts.length ? parts.join('/') : '.';
}

function _sumDetachedLabel(jobId) {
  const s = String(jobId || '').trim();
  if (!s) return 'Job';
  const m = /^job#(\d+)$/i.exec(s);
  if (m) return 'Job#' + m[1];
  return /^\d+$/.test(s) ? ('Job#' + s) : s;
}

function _sumIsBatchTool(tool) {
  return tool === 'batch' || tool === 'batch_read';
}

function buildCallSummaryTokens(tool, argsObj, metaObj, fallbackSummary) {
  const name = String(tool || '');
  const a = (argsObj && typeof argsObj === 'object') ? argsObj : {};
  const m = (metaObj && typeof metaObj === 'object') ? metaObj : {};
  const tokens = [];
  const push = (t, s) => {
    if (s !== undefined && s !== null && s !== '') tokens.push({ t, s: String(s) });
  };
  const v = (s) => push('v', s);
  const r = (s) => push('r', s);
  const sp = () => tokens.push({ t: 'sp', s: ' ' });
  const range = (s) => push('range', s);
  const add = (s) => push('add', s);
  const del = (s) => push('del', s);

  switch (name) {
    case 'project_summary': {
      const p = m.path || a.path || '.';
      v('Checked project summary');
      if (!_sumIsDot(p)) r(': ' + p);
      break;
    }
    case 'list_directory': {
      const p = m.path || a.path || '.';
      v('Listed Folders');
      if (!_sumIsDot(p)) r(': ' + p);
      break;
    }
    case 'find_files': {
      const pat = m.pattern ?? a.pattern ?? '';
      const cnt = m.matchCount != null ? ' (' + m.matchCount + ' match' + (m.matchCount === 1 ? '' : 'es') + ')' : '';
      v('Found Files');
      r((pat ? ': ' + pat : '') + cnt);
      break;
    }
    case 'git': {
      const act = m.action || a.action || '';
      if (act === 'status') { v('Checked Git status'); break; }
      if (act === 'branches') { v('Listed Git branches'); break; }
      if (act === 'diff') {
        const p = m.path || a.path || '';
        const flags = [((m.staged ?? a.staged) ? 'staged' : ''), ((m.stat_only ?? a.stat_only) ? 'stat' : '')].filter(Boolean);
        const suffix = (!_sumIsDot(p) && p ? ': ' + _sumBaseOf(p) : '') + (flags.length ? ' (' + flags.join(', ') + ')' : '');
        v('Checked Git diff');
        if (suffix) r(suffix);
        break;
      }
      if (act === 'log') {
        const p = m.path || a.path || '';
        const lim = m.limit ?? a.limit ?? 20;
        v('Checked Git log');
        r(' for last ' + lim + ' entries' + (!_sumIsDot(p) && p ? ' (' + _sumBaseOf(p) + ')' : ''));
        break;
      }
      if (act === 'show') {
        const cnt = m.commitCount != null ? Number(m.commitCount) : 1;
        v('Checked recent git commits');
        r(' : ' + cnt + ' ' + (cnt === 1 ? 'entry' : 'entries'));
        break;
      }
      v('Git');
      if (act) r(': ' + act);
      break;
    }
    case 'background_job': {
      const act = m.action || a.action || '';
      if (act === 'start') {
        const id = m.id || '';
        const cmd = String(m.command ?? a.command ?? '').slice(0, 80);
        v('Started a job');
        if (id) r(': ' + id);
        else if (cmd) r(': ' + cmd);
        break;
      }
      if (act === 'status') { v('Checked job status'); r(' for ' + (m.id || a.id || '(unknown)')); break; }
      if (act === 'stop') { v('Stopped'); r(' ' + (m.id || a.id || '(unknown)')); break; }
      if (act === 'list') {
        v('Listed jobs');
        if (m.count === 0) r(' : found none');
        else if (m.count != null) r(' : found ' + m.count + ' job' + (m.count === 1 ? '' : 's'));
        break;
      }
      v('Background job');
      if (act) r(': ' + act);
      break;
    }
    case 'read_files': {
      const items = Array.isArray(m.files) && m.files.length
        ? m.files
        : (Array.isArray(m.paths) && m.paths.length
          ? m.paths.map(p => ({ path: p }))
          : (Array.isArray(a.ranges)
            ? a.ranges.map(x => ({
                path: x?.path || a.path,
                startLine: x?.start_line,
                endLine: x?.end_line,
                ranged: x?.start_line != null || x?.end_line != null || x?.symbol != null
              })).filter(x => x.path)
            : (Array.isArray(a.paths)
              ? a.paths.map(p => ({ path: p }))
              : (a.path
                ? [{ path: a.path, startLine: m.startLine ?? a.start_line, endLine: m.endLine ?? a.end_line, ranged: !!(m.ranged || a.start_line != null || a.end_line != null || a.symbol != null) }]
                : []))));
      if (items.length === 1) {
        const it = items[0];
        v('Read');
        sp();
        r(_sumBaseOf(it.path || '?'));
        const ranged = it.ranged !== false && (it.ranged === true || it.startLine != null || it.endLine != null);
        if (ranged && (it.startLine != null || it.endLine != null)) {
          sp();
          range('#' + (it.startLine ?? 1) + ' - #' + (it.endLine ?? m.totalLines ?? 'end'));
        }
        break;
      }
      v('Read ' + items.length + ' file' + (items.length === 1 ? '' : 's'));
      if (items.length) {
        r(' : ');
        const shown = items.slice(0, 3);
        for (let i = 0; i < shown.length; i++) {
          if (i > 0) r(', ');
          const it = shown[i];
          r(_sumBaseOf(it.path || '?'));
          const ranged = it.ranged !== false && (it.ranged === true || it.startLine != null || it.endLine != null);
          if (ranged && it.startLine != null && it.endLine != null) {
            sp();
            range('#' + it.startLine + ' - #' + it.endLine);
          }
        }
        if (items.length > 3) r(', +' + (items.length - 3) + ' more');
      }
      break;
    }
    case 'file_outline': {
      const list = Array.isArray(m.paths) && m.paths.length
        ? m.paths
        : (Array.isArray(a.paths) && a.paths.length ? a.paths : null);
      v('Checked outline');
      if (list) {
        const shown = list.slice(0, 3).map(_sumBaseOf).join(', ');
        const more = list.length > 3 ? ', +' + (list.length - 3) + ' more' : '';
        r(' of ' + list.length + ' file' + (list.length === 1 ? '' : 's') + ': ' + shown + more);
      } else {
        r(' of ' + _sumBaseOf(m.path || a.path || '(unknown)'));
      }
      break;
    }
    case 'search_files': {
      const q = String(m.query ?? a.query ?? '').slice(0, 60);
      const p = m.path || a.path || '.';
      const scopePart = _sumIsDot(p) ? '' : ' in ' + p;
      const cnt = m.matchCount != null ? ' (' + m.matchCount + ' match' + (m.matchCount === 1 ? '' : 'es') + ')' : '';
      v('Searched');
      r(' "' + q + '"' + scopePart + cnt);
      break;
    }
    case 'fetch_url': {
      const raw = String(m.url || a.url || '');
      let disp = raw;
      try { const u = new URL(raw); disp = u.host + (u.pathname === '/' ? '' : u.pathname); } catch {}
      v('Browsed');
      r(' ' + disp.slice(0, 90));
      break;
    }
    case 'write_files': {
      const metaFiles = Array.isArray(m.files) ? m.files : [];
      if (metaFiles.length === 1) {
        const f0 = metaFiles[0] || {};
        v(f0.created === false ? 'Wrote' : 'Created');
        r(' ' + _sumBaseOf(f0.path || '(unknown)'));
        if (f0.lines != null && Number(f0.lines) > 0) {
          sp();
          add('+' + f0.lines);
        }
        break;
      }
      const list = (metaFiles.length
        ? metaFiles.map(x => x.path)
        : (Array.isArray(a.files) ? a.files.map(x => x?.path).filter(Boolean) : [])).map(_sumBaseOf);
      v('Written');
      if (list.length === 1) {
        r(' to ' + list[0]);
      } else {
        const preview = list.slice(0, 3).join(', ') + (list.length > 3 ? ' +' + (list.length - 3) + ' more' : '');
        r(' to ' + list.length + ' files' + (preview ? ': ' + preview : ''));
      }
      break;
    }
    case 'edit_files': {
      const list = (Array.isArray(m.files)
        ? m.files.map(x => x.path)
        : (Array.isArray(a.edits) ? [...new Set(a.edits.map(x => x?.path || a.path).filter(Boolean))] : (a.path ? [a.path] : []))).map(_sumBaseOf);
      const adds = Number(m.addedLines || 0);
      const dels = Number(m.removedLines || 0);
      const label = list.length === 1
        ? list[0]
        : (list.length + ' files' + (list.length ? ': ' + list.slice(0, 3).join(', ') + (list.length > 3 ? ' +' + (list.length - 3) + ' more' : '') : ''));
      v('Edited');
      r(' ' + label);
      if (adds > 0) { sp(); add('+' + adds); }
      if (dels > 0) { sp(); del('-' + dels); }
      break;
    }
    case 'move_file': {
      const from = m.from || a.from || '?';
      const to = m.to || a.to || '?';
      const oldDir = _sumDirOf(from);
      const newDir = _sumDirOf(to);
      const oldBase = _sumBaseOf(from);
      const newBase = _sumBaseOf(to);
      if (m.renamed || oldDir === newDir) {
        v('Renamed');
        r(' ' + oldBase + ' to ' + newBase);
      } else {
        v('Moved');
        r(' ' + oldBase + ' from ' + oldDir + ' to ' + newDir);
      }
      break;
    }
    case 'execute_command': {
      const cmd = String(m.command ?? a.command ?? '').slice(0, 80);
      v('Ran Command');
      if (cmd) r(': ' + cmd);
      break;
    }
    case 'delete_file':
      v('Deleted');
      r(' ' + _sumBaseOf(m.path || a.path || '(unknown)'));
      break;
    case 'run_preset': {
      const presetName = m.name || a.name || '(unknown)';
      v('Ran preset');
      r(': ' + presetName);
      break;
    }
    case 'set_project':
      v('Switched project');
      r(': ' + (m.project || a.path || ''));
      break;
    case 'dotnet_build': {
      const target = m.target || a.target || '';
      const cfg = m.configuration || a.configuration || '';
      const bits = [target ? _sumBaseOf(target) : '', cfg].filter(Boolean).join(' · ');
      v('dotnet build');
      if (bits) r(' (' + bits + ')');
      break;
    }
    case 'dotnet_test': {
      const target = m.target || a.target || '';
      const filt = m.filter || a.filter || '';
      const bits = [target ? _sumBaseOf(target) : '', filt ? 'filter: ' + String(filt).slice(0, 40) : ''].filter(Boolean).join(' · ');
      v('dotnet test');
      if (bits) r(' (' + bits + ')');
      break;
    }
    case 'dotnet_format': {
      const target = m.target || a.target || '';
      const ver = (m.verifyNoChanges ?? a.verify_no_changes) ? 'verify' : '';
      const bits = [target ? _sumBaseOf(target) : '', ver].filter(Boolean).join(' · ');
      v('dotnet format');
      if (bits) r(' (' + bits + ')');
      break;
    }
    case 'dotnet_project': {
      const act = m.action || a.action || 'project';
      const target = m.target || a.target || '';
      v('dotnet ' + act);
      if (target) r(' (' + _sumBaseOf(target) + ')');
      break;
    }
    case 'cargo_check': {
      const pkg = m.package || a.package || '';
      const rel = (m.release ?? a.release) ? 'release' : '';
      const bits = [pkg, rel].filter(Boolean).join(' · ');
      v('cargo check');
      if (bits) r(' (' + bits + ')');
      break;
    }
    case 'cargo_build': {
      const pkg = m.package || a.package || m.bin || a.bin || '';
      const rel = (m.release ?? a.release) ? 'release' : '';
      const bits = [pkg, rel].filter(Boolean).join(' · ');
      v('cargo build');
      if (bits) r(' (' + bits + ')');
      break;
    }
    case 'cargo_test': {
      const pkg = m.package || a.package || '';
      const filt = m.filter || a.filter || '';
      const bits = [pkg, filt ? 'filter: ' + String(filt).slice(0, 40) : ''].filter(Boolean).join(' · ');
      v('cargo test');
      if (bits) r(' (' + bits + ')');
      break;
    }
    case 'cargo_lint': {
      const act = m.action || a.action || 'clippy';
      const pkg = m.package || a.package || '';
      v('cargo ' + act);
      if (pkg) r(' (' + pkg + ')');
      break;
    }
    case 'node_script': {
      if (m.listOnly || a.list_only) {
        v('Listed scripts');
        if (m.count != null) r(' (' + m.count + ')');
        break;
      }
      const pm = m.packageManager || 'npm';
      const script = m.script || a.script || '(script)';
      v(pm + ' run');
      r(' ' + script);
      break;
    }
    case 'node_test': {
      const runner = m.runner || a.runner || 'node';
      const pat = m.testNamePattern || a.test_name_pattern || '';
      const label = runner === 'pm' ? ((m.packageManager || 'npm') + ' test') : 'node --test';
      v(label);
      if (pat) r(' (' + String(pat).slice(0, 35) + ')');
      break;
    }
    case 'node_typecheck': {
      const proj = m.project || a.project || '';
      v('tsc --noEmit');
      if (proj) r(' (' + _sumBaseOf(proj) + ')');
      break;
    }
    case 'python_test': {
      const k = m.kExpr || a.k_expr || '';
      const ps = Array.isArray(m.paths) && m.paths.length ? m.paths.map(_sumBaseOf).slice(0, 2).join(', ') : '';
      const bits = [ps, k ? '-k ' + String(k).slice(0, 35) : ''].filter(Boolean).join(' · ');
      v('pytest');
      if (bits) r(' (' + bits + ')');
      break;
    }
    case 'python_lint': {
      const act = m.action || a.action || 'check';
      const fix = (m.fix ?? a.fix) ? ' --fix' : '';
      v('ruff ' + act);
      if (fix) r(fix);
      break;
    }
    case 'python_typecheck': {
      const tc = m.tool || a.tool || 'pyright';
      v(tc);
      break;
    }
    case 'available_paths': {
      const cnt = m.count != null ? Number(m.count) : null;
      v('Listed CLI paths');
      if (cnt != null) r(' (' + cnt + ')');
      break;
    }
    case 'execute': {
      const id = m.identifier || a.identifier || '(unknown)';
      const act = m.action || a.action || 'run';
      if (act && act !== 'run') {
        v('CLI ' + id);
        r(' · ' + act);
        break;
      }
      const preview = a.command
        ? String(a.command).split(/\r?\n/)[0].slice(0, 60)
        : (Array.isArray(a.args) && a.args.length ? a.args.join(' ').slice(0, 60) : '');
      const modeTag = m.mode === 'repl' ? ' [REPL]' : '';
      v('CLI ' + id);
      r(modeTag + (preview ? ': ' + preview : ''));
      break;
    }
    case 'batch_read':
    case 'batch': {
      const toolsList = Array.isArray(m.tools)
        ? m.tools
        : (Array.isArray(a.calls) ? a.calls.map(x => x?.tool).filter(Boolean) : []);
      const n = m.totalCount != null ? m.totalCount : toolsList.length;
      const preview = toolsList.slice(0, 4).join(', ') + (toolsList.length > 4 ? ', +' + (toolsList.length - 4) + ' more' : '');
      const adds = Number(m.addedLines || 0);
      const dels = Number(m.removedLines || 0);
      const label = name === 'batch_read' ? 'Batch Read' : 'Batch';
      v(label);
      r(' (' + n + ' call' + (n === 1 ? '' : 's') + (preview ? ': ' + preview : '') + ')');
      if (adds > 0) { sp(); add('+' + adds); }
      if (dels > 0) { sp(); del('-' + dels); }
      break;
    }
    default:
      push('plain', fallbackSummary || name || 'tool');
      break;
  }

  if (m.detached && !_sumIsBatchTool(name)) {
    const dest = m.jobId ? _sumDetachedLabel(m.jobId) : 'background job';
    r(' · ');
    push('detach', 'Dispatched to ' + dest);
  }
  return tokens;
}

function extractConciseErrorReason(errorStr) {
  const raw = String(errorStr || '').trim();
  if (!raw) return 'Error';
  const cleaned = raw.replace(/^Error:\s*/i, '').trim();
  const firstLine = cleaned.split(/\r?\n/).map(s => s.trim()).find(Boolean) || cleaned;
  if (/\bFILE_EXISTS\b|already exists\. Use edit_files/i.test(cleaned)) {
    return 'file already exists';
  }
  const multiMatch = /matched (\d+) times/i.exec(firstLine);
  if (multiMatch) {
    return 'old_text matched ' + multiMatch[1] + ' times';
  }
  if (/old_text not found/i.test(firstLine)) {
    return 'old_text not found';
  }
  if (/^Rate limited:/i.test(firstLine)) {
    return 'rate limited';
  }
  if (/^Stale pre-edit command/i.test(firstLine)) {
    return 'stale pre-edit command running';
  }
  if (/Secret Guard/i.test(firstLine)) {
    return 'blocked by Secret Guard';
  }
  if (/Read-only mode/i.test(firstLine)) {
    return 'Read-only mode';
  }
  if (/Shell is off/i.test(firstLine)) {
    return 'shell disabled';
  }
  if (/timed out/i.test(firstLine)) {
    return 'timed out';
  }
  const exitMatch = /\bexit(?:ed with)?\s*(?:code\s*)?(-?\d+)\b|\(exit\s+(-?\d+)\)/i.exec(firstLine);
  if (exitMatch) {
    const code = exitMatch[1] ?? exitMatch[2];
    return 'exit ' + code;
  }
  const stripped = firstLine.replace(/\s*Closest region on disk[\s\S]*$/i, '').trim();
  return _sumClip(stripped || firstLine, 80);
}

const _ERROR_VERB_REWRITES = [
  [/^Read\b/, 'Tried Reading'],
  [/^Edited\b/, 'Tried Editing'],
  [/^Created\b/, 'Tried Creating'],
  [/^Overwrote\b/, 'Tried Overwriting'],
  [/^Wrote\b/, 'Tried Writing'],
  [/^Deleted\b/, 'Tried Deleting'],
  [/^Moved\b/, 'Tried Moving'],
  [/^Renamed\b/, 'Tried Renaming'],
  [/^Searched\b/, 'Tried Searching'],
  [/^Browsed\b/, 'Tried Browsing'],
  [/^Listed\b/, 'Tried Listing'],
  [/^Found\b/, 'Tried Finding'],
  [/^Checked\b/, 'Tried Checking'],
  [/^Started\b/, 'Tried Starting'],
  [/^Stopped\b/, 'Tried Stopping'],
  [/^Ran\b/, 'Tried Running'],
  [/^Switched\b/, 'Tried Switching'],
  [/^Batch Read\b/, 'Tried Batch Reading'],
  [/^Batch\b/, 'Tried Running Batch'],
  [/^Background job\b/, 'Tried Running background job']
];

function _toAttemptedVerb(label) {
  const s = String(label || '').trim();
  if (!s) return 'Tried Running';
  if (/^Tried\b/i.test(s)) return s;
  for (const [re, rep] of _ERROR_VERB_REWRITES) {
    if (re.test(s)) return s.replace(re, rep);
  }
  return 'Tried Running ' + s;
}

function buildErrorSummaryTokens(tool, argsObj, metaObj, errorStr, fallbackSummary) {
  const reason = extractConciseErrorReason(errorStr);
  const name = String(tool || '').trim();
  if (!name) {
    return [{ t: 'err', s: reason }];
  }
  const m = (metaObj && typeof metaObj === 'object') ? metaObj : {};
  const base = buildCallSummaryTokens(name, argsObj, m, fallbackSummary);
  if (!base.length) {
    return [{ t: 'v', s: _toAttemptedVerb(name) }, { t: 'r', s: ' — ' }, { t: 'err', s: reason }];
  }
  const attempted = base.map((tok, idx) => {
    if (idx === 0 && tok && (tok.t === 'v' || tok.t === 'plain')) {
      return { t: 'v', s: _toAttemptedVerb(tok.s) };
    }
    return tok;
  });
  return [...attempted, { t: 'r', s: ' — ' }, { t: 'err', s: reason }];
}

function summaryTokensToText(tokens) {
  if (!Array.isArray(tokens)) return '';
  return tokens.map(tok => (tok && tok.s != null) ? String(tok.s) : '').join('');
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    buildCallSummaryTokens,
    buildErrorSummaryTokens,
    extractConciseErrorReason,
    summaryTokensToText
  };
}
