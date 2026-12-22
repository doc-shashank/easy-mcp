const CATEGORY_ICON_CLASS = {
  'File Read': 'read',
  'File Write': 'write',
  'Git': 'git',
  'Web': 'web',
  'Shell': 'shell',
  'C# / .NET': 'csharp',
  'Rust / Cargo': 'rust',
  'Node.js / TS': 'node',
  'Python': 'python',
  'CLI': 'cli',
  'Workflow': 'workflow'
};

function refreshOpenToolHoverCardIfNeeded(){
  if (!shownToolName || typeof document === 'undefined') return;
  const rows = document.querySelectorAll('#toolDrawerBody [data-tool-hover]');
  const anchor = [...rows].find(el => el.dataset && el.dataset.toolHover === shownToolName);
  if (anchor) {
    showToolHoverCard(shownToolName, anchor);
  }
}

async function toggleSingleTool(name, enabled){
  try {
    const res = await apiFetch('/api/tools', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, name, enabled }
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(out.error || ('Failed to update tool "' + name + '" (HTTP ' + res.status + ')'), 'err');
    }
    await tick();
    renderToolList(lastDashboard);
    refreshOpenToolHoverCardIfNeeded();
  } catch (e) {
    console.error('Tool toggle failed', e);
    showToast('Tool toggle failed: ' + (e && e.message ? e.message : 'network error'), 'err');
    if (lastDashboard) renderToolList(lastDashboard);
  }
}

async function toggleToolCategory(category, enabled){
  try {
    const res = await apiFetch('/api/tools', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, category, enabled }
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(out.error || ('Failed to update category "' + category + '" (HTTP ' + res.status + ')'), 'err');
    }
    await tick();
    renderToolList(lastDashboard);
    refreshOpenToolHoverCardIfNeeded();
  } catch (e) {
    console.error('Category toggle failed', e);
    showToast('Category toggle failed: ' + (e && e.message ? e.message : 'network error'), 'err');
    if (lastDashboard) renderToolList(lastDashboard);
  }
}

function isToolLockedOff(t){
  if (!t) return false;
  if (t.profileBlocked) return true;
  if (typeof t.policyHidden === 'boolean') return t.policyHidden;
  return !!t.hidden && !t.disabled;
}

function filterToolsList(tools, labels, query, hideLocked){
  const list = Array.isArray(tools) ? tools : [];
  const q = String(query || '').trim().toLowerCase();
  const lbls = (labels && typeof labels === 'object') ? labels : {};
  return list.filter(t => {
    if (hideLocked && isToolLockedOff(t)) return false;
    if (!q) return true;
    const hay = [t.name, lbls[t.name], t.category, t.summary, t.description].filter(Boolean).join(' ').toLowerCase();
    return hay.includes(q);
  });
}

function setToolDrawerSearch(val){
  toolDrawerSearch = String(val || '');
  hideToolHoverCard();
  if (lastDashboard) renderToolList(lastDashboard);
}

function setToolDrawerHideLocked(checked){
  toolDrawerHideLocked = !!checked;
  hideToolHoverCard();
  if (lastDashboard) renderToolList(lastDashboard);
}

function renderToolList(d){
  if (!d) return;
  const labels = d.toolLabels || {};
  const body = document.getElementById('toolDrawerBody');
  const list = d.allTools || [];
  const filtered = filterToolsList(list, labels, toolDrawerSearch, toolDrawerHideLocked);
  const cats = d.toolCategories || ['File Read', 'File Write', 'Git', 'Web', 'Shell', 'C# / .NET', 'Rust / Cargo', 'Node.js / TS', 'Python', 'CLI', 'Workflow'];
  const activeProfName = d.profilesSummary?.activeProfileName || 'Default';
  prevToolListKey = JSON.stringify([activeProfName, d.toolsCount, toolDrawerSearch, toolDrawerHideLocked, list.map(t => [t.name, !!t.disabled, !!t.profileBlocked, !!t.policyHidden, !!t.hidden])]);
  const chipsHtml = '<div class="cat-chips">' + cats.map(cat => {
    const inCat = list.filter(t => t.category === cat);
    if (!inCat.length) return '';
    const onCount = inCat.filter(t => !t.disabled && !isToolLockedOff(t)).length;
    const unlocked = inCat.filter(t => !isToolLockedOff(t));
    const allUnlockedOn = unlocked.length > 0 && unlocked.every(t => !t.disabled);
    const allOn = onCount === inCat.length;
    const cls = allOn ? 'on' : (onCount > 0 ? 'partial' : 'off');
    const catCls = CATEGORY_ICON_CLASS[cat] ? ' cat-' + CATEGORY_ICON_CLASS[cat] : '';
    const chipDisabled = unlocked.length === 0 ? ' disabled' : '';
    const chipTitle = unlocked.length === 0
      ? ('All ' + cat + ' tools are currently Hidden or Profile Blocked')
      : ('Toggle all ' + cat + ' tools');
    return '<button type="button" class="cat-chip' + catCls + ' ' + cls + '" data-tool-cat="' + esc(cat) + '" data-cat-next="' + (allUnlockedOn ? '0' : '1') + '"' + chipDisabled + ' title="' + esc(chipTitle) + '">' +
      esc(cat) + ' (' + onCount + '/' + inCat.length + ')</button>';
  }).join('') + '</div>';

  const renderToolRow = (t) => {
    const lockedOff = isToolLockedOff(t);
    const isOn = !t.disabled && !lockedOff;
    const statusPill = t.profileBlocked
      ? ' <span class="pill err" title="Excluded by active profile: ' + esc(activeProfName) + '">Profile Blocked</span>'
      : (lockedOff
        ? ' <span class="pill err">Hidden</span>'
        : (t.disabled ? ' <span class="pill err">Disabled</span>' : ''));
    const switchTitle = t.profileBlocked
      ? ('Profile Blocked by ' + activeProfName + ' (turns on automatically when unblocked)')
      : (lockedOff
        ? ('Hidden by current dashboard settings (turns on automatically when unhidden)')
        : ('Enable or disable ' + t.name));
    return '<div class="detail-row" data-tool-hover="' + esc(t.name) + '"><div class="tool-row-head">' +
      '<div class="tool-info-area" tabindex="0" role="button" aria-label="Inspect ' + esc(labels[t.name] || t.name) + '">' +
      '<div class="v" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
      toolIconSvg(t.name) +
      '<strong>' + esc(labels[t.name] || t.name) + '</strong>' +
      (t.name === 'run_preset' ? ' <button type="button" class="btn" style="padding:2px 8px;font-size:10.5px;" data-open-presets="1">Manage</button>' : '') +
      statusPill +
      '</div><div class="tool-desc">' + esc(t.summary || t.description || '') + '</div></div>' +
      '<label class="switch' + (lockedOff ? ' is-locked' : '') + '" style="transform:scale(0.84);transform-origin:right center;" title="' + esc(switchTitle) + '">' +
      '<input type="checkbox"' + (isOn ? ' checked' : '') + (lockedOff ? ' disabled' : '') + ' data-toggle-tool="' + esc(t.name) + '">' +
      '<span class="slider"></span></label></div></div>';
  };

  const usedCats = [];
  for (const cat of cats) {
    if (filtered.some(t => t.category === cat)) usedCats.push(cat);
  }
  for (const t of filtered) {
    const c = t.category || 'Other';
    if (!usedCats.includes(c)) usedCats.push(c);
  }

  const groupsHtml = usedCats.map(cat => {
    const inCat = filtered.filter(t => (t.category || 'Other') === cat);
    if (!inCat.length) return '';
    const onCount = inCat.filter(t => !t.disabled && !isToolLockedOff(t)).length;
    const catCls = CATEGORY_ICON_CLASS[cat] ? ' cat-' + CATEGORY_ICON_CLASS[cat] : '';
    return '<div class="tool-group">' +
      '<div class="tool-group-hdr' + catCls + '"><span>' + esc(cat) + '</span><span class="tool-group-cnt">' + onCount + '/' + inCat.length + '</span></div>' +
      inCat.map(renderToolRow).join('') +
      '</div>';
  }).join('');

  const isFiltered = !!(toolDrawerSearch.trim() || toolDrawerHideLocked);
  const metaLine = list.length + ' registered · ' + d.toolsCount + ' exposed to AI' + (isFiltered ? (' · ' + filtered.length + ' shown') : '');
  const emptyMsg = list.length ? 'No tools match the current filter.' : 'No tools registered.';
  body.innerHTML = '<div class="muted mono" style="margin-bottom:10px">' + esc(metaLine) + '</div>' +
    chipsHtml +
    (filtered.length ? groupsHtml : '<div class="muted" style="padding:12px 0;">' + esc(emptyMsg) + '</div>');
}

function showToolHoverCard(name, anchorEl){
  const list = (lastDashboard && lastDashboard.allTools) || [];
  const t = list.find(x => x.name === name);
  const card = document.getElementById('toolHoverCard');
  if (!t || !card || !anchorEl) return;
  const wasOpen = !!shownToolName && card.style.display === 'block';
  const labels = (lastDashboard && lastDashboard.toolLabels) || {};
  const params = Array.isArray(t.params) ? t.params : [];
  const lockedOff = isToolLockedOff(t);
  const pills = '<span class="pill info">' + esc(t.name) + '</span>' +
    (t.profileBlocked ? '<span class="pill err">Profile Blocked</span>' : (lockedOff ? '<span class="pill err">Hidden</span>' : (t.disabled ? '<span class="pill err">Disabled</span>' : ''))) +
    '<button type="button" class="thc-close-btn" aria-label="Close tool details" title="Close" onclick="hideToolHoverCard()">&times;</button>';
  const paramsHtml = params.length
    ? '<div class="thc-sec">Parameters</div><div class="thc-params">' + params.map(p =>
        '<div class="thc-param"><div class="thc-param-top">' +
        '<strong>' + esc(p.name) + '</strong>' +
        '<span class="muted">' + esc(p.type || 'any') + '</span>' +
        (p.required ? '<span class="pill info">required</span>' : '<span class="muted">optional</span>') +
        '</div>' + (p.description ? '<div class="thc-param-desc">' + esc(p.description) + '</div>' : '') + '</div>'
      ).join('') + '</div>'
    : '<div class="thc-sec">Parameters</div><div class="muted" style="font-size:11px;">No parameters required.</div>';
  card.innerHTML =
    '<div class="thc-head"><span class="thc-title">' + esc(labels[t.name] || t.name) + '</span><div class="thc-pills">' + pills + '</div></div>' +
    '<div class="thc-desc">' + esc(t.description || '') + '</div>' +
    paramsHtml;
  card.scrollTop = 0;
  const rect = anchorEl.getBoundingClientRect();
  if (!wasOpen) {
    card.style.transition = 'none';
    card.style.visibility = 'hidden';
    card.style.display = 'block';
    const h = card.offsetHeight || 240;
    const top = Math.max(16, Math.min(rect.top, window.innerHeight - h - 16));
    card.style.top = top + 'px';
    void card.offsetHeight;
    card.style.transition = '';
    card.style.visibility = 'visible';
    card.classList.add('visible');
  } else {
    card.style.display = 'block';
    card.style.visibility = 'visible';
    card.classList.add('visible');
    const h = card.offsetHeight || 240;
    const top = Math.max(16, Math.min(rect.top, window.innerHeight - h - 16));
    card.style.top = top + 'px';
  }
  card.setAttribute('aria-hidden', 'false');
  shownToolName = name;
}

function hideToolHoverCard(){
  if (toolHoverTimer) { clearTimeout(toolHoverTimer); toolHoverTimer = null; }
  if (toolHideTimer) { clearTimeout(toolHideTimer); toolHideTimer = null; }
  hoveredToolName = '';
  shownToolName = '';
  const card = document.getElementById('toolHoverCard');
  if (card) {
    card.classList.remove('visible');
    card.style.display = 'none';
    card.setAttribute('aria-hidden', 'true');
  }
}

function openToolList(){
  renderToolList(lastDashboard);
  const drawer = document.getElementById('toolDrawer');
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  document.getElementById('toolDrawerOverlay').style.display = 'block';
  syncBodyScrollLock();
}

function closeToolList(){
  hideToolHoverCard();
  const drawer = document.getElementById('toolDrawer');
  drawer.classList.remove('open');
  drawer.setAttribute('aria-hidden', 'true');
  document.getElementById('toolDrawerOverlay').style.display = 'none';
  syncBodyScrollLock();
}

function markConsoleErrorsSeen(d){
  const logs = (d && Array.isArray(d.serverLogs)) ? d.serverLogs : [];
  let maxId = consoleSeenMaxErrId;
  let anonCount = 0;
  for (const l of logs) {
    if (!l || l.level !== 'error') continue;
    if (l.id != null && Number.isFinite(Number(l.id))) {
      const n = Number(l.id);
      if (n > maxId) maxId = n;
    } else {
      anonCount++;
    }
  }
  consoleSeenMaxErrId = maxId;
  consoleSeenAnonErrCount = anonCount;
}

function openConsoleDrawer(){
  const drawer = document.getElementById('consoleDrawer');
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  document.getElementById('consoleDrawerOverlay').style.display = 'block';
  markConsoleErrorsSeen(lastDashboard);
  prevConsoleKey = '';
  renderConsole(lastDashboard);
  syncBodyScrollLock();
}

function closeConsoleDrawer(){
  const drawer = document.getElementById('consoleDrawer');
  drawer.classList.remove('open');
  drawer.setAttribute('aria-hidden', 'true');
  document.getElementById('consoleDrawerOverlay').style.display = 'none';
  syncBodyScrollLock();
}

function setConsoleFilter(mode){
  consoleFilter = mode || 'all';
  document.querySelectorAll('#consoleFilters .term-filter').forEach(b => {
    b.classList.toggle('active', b.dataset.cfilter === consoleFilter);
  });
  prevConsoleKey = '';
  renderConsole(lastDashboard);
}

function filterConsoleEntries(logs){
  if (consoleFilter === 'tool') return logs.filter(l => l.source === 'tool');
  if (consoleFilter === 'server') return logs.filter(l => l.source !== 'tool');
  if (consoleFilter === 'error') return logs.filter(l => l.level === 'error' || l.level === 'warn');
  return logs;
}

function renderConsole(d){
  if (!d) return;
  const serverEpoch = d.serverStartedAt || d.startedAt || '';
  const logs = d.serverLogs || [];
  let maxLogId = 0;
  for (const l of logs) {
    if (l && l.id != null && Number.isFinite(Number(l.id))) {
      const n = Number(l.id);
      if (n > maxLogId) maxLogId = n;
    }
  }
  if ((serverEpoch && consoleLastStartedAt && serverEpoch !== consoleLastStartedAt) || (maxLogId > 0 && maxLogId < consoleSeenMaxErrId)) {
    consoleSeenMaxErrId = 0;
    consoleSeenAnonErrCount = 0;
  }
  if (serverEpoch) consoleLastStartedAt = serverEpoch;
  const inFlight = d.inFlightCalls || [];
  const drawer = document.getElementById('consoleDrawer');
  const isOpen = !!(drawer && drawer.classList.contains('open'));
  if (isOpen) markConsoleErrorsSeen(d);
  let errCount = 0;
  let unseenIdErrs = 0;
  let anonErrs = 0;
  for (const l of logs) {
    if (!l || l.level !== 'error') continue;
    errCount++;
    if (l.id != null && Number.isFinite(Number(l.id))) {
      if (Number(l.id) > consoleSeenMaxErrId) unseenIdErrs++;
    } else {
      anonErrs++;
    }
  }
  const unseenErrCount = isOpen ? 0 : (unseenIdErrs + Math.max(0, anonErrs - consoleSeenAnonErrCount));
  const badge = document.getElementById('consoleBadge');
  if (badge) {
    if (unseenErrCount > 0) {
      badge.textContent = unseenErrCount + ' err';
      badge.classList.add('has-err');
      badge.style.display = '';
    } else {
      badge.textContent = '';
      badge.classList.remove('has-err');
      badge.style.display = 'none';
    }
  }
  const fab = document.getElementById('landingRailConsole') || document.getElementById('consoleFab');
  if (fab) {
    fab.classList.toggle('has-err', unseenErrCount > 0);
    fab.title = unseenErrCount > 0
      ? ('Console (' + unseenErrCount + ' unread error' + (unseenErrCount === 1 ? '' : 's') + ')')
      : 'Console';
  }
  if (!isOpen) return;
  const filtered = filterConsoleEntries(logs);
  const showRunning = consoleFilter === 'all' || consoleFilter === 'tool';
  const liveEntries = showRunning ? [...inFlight].reverse() : [];
  const firstId = filtered.length ? (filtered[0].id ?? 0) : 0;
  const lastId = filtered.length ? (filtered[filtered.length - 1].id ?? 0) : 0;
  const histKey = consoleFilter + '|' + filtered.length + '|' + firstId + '|' + lastId;

  const liveSlot = document.getElementById('consoleLiveSlot');
  if (liveSlot) {
    if (liveEntries.length) {
      liveSlot.innerHTML = liveEntries.map(c =>
        '<div class="term-line lvl-run">' +
        '<span class="term-ts">' + esc(clock(c.ts)) + '</span>' +
        '<span class="term-src tool">tool</span>' +
        '<span class="term-msg">$ ' + esc(c.tool) + ' — ' + esc(c.summary || c.tool) + ' [running ' + esc(formatDurationShort(c.elapsedMs || 0)) + ']</span></div>'
      ).join('');
      liveSlot.style.display = 'block';
    } else {
      liveSlot.innerHTML = '';
      liveSlot.style.display = 'none';
    }
  }

  const metaEl = document.getElementById('consoleMeta');
  if (metaEl) metaEl.textContent = filtered.length + ' line' + (filtered.length === 1 ? '' : 's') + (errCount ? ' · ' + errCount + ' error' + (errCount === 1 ? '' : 's') : '');

  if (histKey === prevConsoleKey) return;
  prevConsoleKey = histKey;

  const vp = document.getElementById('consoleViewport');
  const rows = filtered.map(l => {
    const src = ['tool', 'tunnel', 'http', 'server'].includes(l.source) ? l.source : 'server';
    const lvl = ['ok', 'warn', 'error', 'info'].includes(l.level) ? l.level : 'info';
    const clickAttr = l.callId ? ' class="term-line lvl-' + lvl + ' clickable" data-console-call="' + l.callId + '" title="Open call #' + l.callId + ' details"' : ' class="term-line lvl-' + lvl + '"';
    return '<div' + clickAttr + '>' +
      '<span class="term-ts">' + esc(clock(l.ts)) + '</span>' +
      '<span class="term-src ' + src + '">' + esc(src) + '</span>' +
      '<span class="term-msg">' + esc(l.text) + '</span></div>';
  });
  if (!liveSlot) {
    for (const c of liveEntries) {
      rows.push(
        '<div class="term-line lvl-run">' +
        '<span class="term-ts">' + esc(clock(c.ts)) + '</span>' +
        '<span class="term-src tool">tool</span>' +
        '<span class="term-msg">$ ' + esc(c.tool) + ' — ' + esc(c.summary || c.tool) + ' [running ' + esc(formatDurationShort(c.elapsedMs || 0)) + ']</span></div>'
      );
    }
  }
  vp.innerHTML = rows.length ? rows.join('') : '<div class="muted">No console entries match this filter.</div>';
  const auto = document.getElementById('consoleAutoScroll');
  if (auto && auto.checked) vp.scrollTop = vp.scrollHeight;
}

async function copyConsoleLog(btn){
  const logs = filterConsoleEntries((lastDashboard && lastDashboard.serverLogs) || []);
  const text = logs.map(l => '[' + l.ts + '] [' + l.source + '/' + l.level + '] ' + l.text).join('\n');
  if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
    showToast('Copy failed — clipboard API unavailable.', 'err');
    return;
  }
  try {
    await navigator.clipboard.writeText(text || '(empty)');
    flashButtonLabel(btn, 'Copied!', 1200, false);
  } catch (e) {
    showToast('Copy failed — clipboard permission denied.', 'err');
  }
}

async function clearConsoleLog(btn){
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/clear-console', {
      method: 'POST',
      json: {}
    });
    if (!res.ok) {
      showToast('Failed to clear console (HTTP ' + res.status + ')', 'err');
      return;
    }
    consoleSeenAnonErrCount = 0;
    prevConsoleKey = '';
    tick();
  } catch (e) {
    showToast('Failed to clear console: ' + (e && e.message ? e.message : 'network error'), 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}
