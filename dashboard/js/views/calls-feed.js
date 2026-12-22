function updateRevertModalSelectionState(opts){
  const listEl = document.getElementById('revertModalList');
  const selCountEl = document.getElementById('revertModalSelCount');
  const confirmBtn = document.getElementById('revertModalConfirmBtn');
  const forceBtn = document.getElementById('revertModalForceBtn');
  const conflictEl = document.getElementById('revertModalConflict');
  if (!listEl) return;
  const cbs = [...listEl.querySelectorAll('input[data-revert-idx]')];
  if (!cbs.length) return;
  const checked = cbs.filter(cb => cb.checked).length;
  if (selCountEl) selCountEl.textContent = checked + ' of ' + cbs.length + ' file' + (cbs.length === 1 ? '' : 's') + ' selected';
  if (!(opts && opts.preserveConflict)) {
    if (conflictEl && conflictEl.style.display !== 'none') {
      conflictEl.style.display = 'none';
      conflictEl.textContent = '';
    }
    if (confirmBtn) confirmBtn.style.display = '';
    if (forceBtn) forceBtn.style.display = 'none';
  }
  if (confirmBtn) {
    confirmBtn.disabled = checked === 0;
    confirmBtn.textContent = checked === cbs.length ? ('Revert All (' + checked + ')') : ('Revert Selected (' + checked + ')');
  }
  if (forceBtn) {
    forceBtn.disabled = checked === 0;
  }
}

function setAllRevertCheckboxes(checked){
  const listEl = document.getElementById('revertModalList');
  if (!listEl) return;
  listEl.querySelectorAll('input[data-revert-idx]').forEach(cb => { cb.checked = !!checked; });
  updateRevertModalSelectionState();
}

function openRevertModal(id){
  const d = (currentCallDetailData && Number(currentCallDetailData.id) === Number(id)) ? currentCallDetailData : null;
  if (!d || !d.canRevert) {
    showToast('No revertible snapshot available for call #' + id, 'warn');
    return;
  }
  activeRevertModalCall = d;
  const overlay = document.getElementById('revertModalOverlay');
  const titleEl = document.getElementById('revertModalTitle');
  const descEl = document.getElementById('revertModalDesc');
  const atomicNoteEl = document.getElementById('revertModalAtomicNote');
  const selectRowEl = document.getElementById('revertModalSelectRow');
  const listEl = document.getElementById('revertModalList');
  const conflictEl = document.getElementById('revertModalConflict');
  const errEl = document.getElementById('revertModalError');
  const confirmBtn = document.getElementById('revertModalConfirmBtn');
  const forceBtn = document.getElementById('revertModalForceBtn');

  const entries = Array.isArray(d.entries) ? d.entries : [];
  const remaining = entries.filter(e => !e.reverted);
  const canPartial = !!d.canPartialRevert && remaining.length > 1;
  const hasMove = entries.some(e => e.kind === 'move');

  if (titleEl) titleEl.textContent = 'Revert Call #' + d.id + ' (' + (d.tool || 'call') + ')';
  if (descEl) {
    descEl.textContent = canPartial
      ? 'Choose which file changes from this call to roll back. Unchecked files will stay untouched and remain revertible.'
      : 'Confirm rolling back the file change' + (remaining.length === 1 ? '' : 's') + ' recorded by this tool call.';
  }
  if (atomicNoteEl) {
    if (hasMove && entries.length > 1) {
      atomicNoteEl.textContent = 'This call includes file move/rename operations, so all entries must be reverted together atomically.';
      atomicNoteEl.style.display = 'block';
    } else {
      atomicNoteEl.style.display = 'none';
    }
  }
  if (selectRowEl) selectRowEl.style.display = canPartial ? 'flex' : 'none';
  if (conflictEl) { conflictEl.style.display = 'none'; conflictEl.textContent = ''; }
  if (errEl) errEl.textContent = '';
  if (forceBtn) { forceBtn.style.display = 'none'; forceBtn.disabled = false; }
  if (confirmBtn) {
    confirmBtn.style.display = '';
    confirmBtn.disabled = false;
    confirmBtn.textContent = canPartial ? ('Revert All (' + remaining.length + ')') : 'Revert Changes';
  }

  if (listEl) {
    if (!entries.length) {
      listEl.innerHTML = '<div class="muted mono" style="font-size:11px;">1 change recorded for call #' + esc(d.id) + '.</div>';
    } else {
      listEl.innerHTML = entries.map(e => {
        const displayPath = e.kind === 'move' ? ((e.dstRel || '?') + ' → ' + (e.srcRel || '?')) : (e.rel || '(file)');
        const badgeText = e.reverted
          ? '<span class="pill info">Reverted</span>'
          : '<span class="revert-entry-action">' + esc(e.actionLabel || 'Restore') + '</span>';
        if (canPartial && !e.reverted) {
          return '<label class="revert-entry-item">' +
            '<span class="revert-entry-left">' +
            '<input type="checkbox" data-revert-idx="' + esc(e.index) + '" checked onchange="updateRevertModalSelectionState()">' +
            '<span class="revert-entry-path" title="' + esc(displayPath) + '">' + esc(displayPath) + '</span>' +
            '</span>' + badgeText + '</label>';
        }
        return '<div class="revert-entry-item' + (e.reverted ? ' is-disabled' : '') + '">' +
          '<span class="revert-entry-left">' +
          '<span class="revert-entry-path" title="' + esc(displayPath) + '">' + esc(displayPath) + '</span>' +
          '</span>' + badgeText + '</div>';
      }).join('');
    }
  }
  if (canPartial) updateRevertModalSelectionState();

  if (overlay) overlay.style.display = 'flex';
  syncBodyScrollLock();
}

function closeRevertModal(){
  activeRevertModalCall = null;
  const overlay = document.getElementById('revertModalOverlay');
  if (overlay) overlay.style.display = 'none';
  syncBodyScrollLock();
}

async function submitRevertModal(force, btn){
  const d = activeRevertModalCall;
  if (!d) return;
  const listEl = document.getElementById('revertModalList');
  const conflictEl = document.getElementById('revertModalConflict');
  const errEl = document.getElementById('revertModalError');
  const confirmBtn = document.getElementById('revertModalConfirmBtn');
  const forceBtn = document.getElementById('revertModalForceBtn');

  let entryIndices = undefined;
  const cbs = listEl ? [...listEl.querySelectorAll('input[data-revert-idx]')] : [];
  if (cbs.length) {
    entryIndices = cbs.filter(cb => cb.checked).map(cb => Number(cb.dataset.revertIdx));
    if (!entryIndices.length) {
      if (errEl) errEl.textContent = 'Select at least one file to revert.';
      return;
    }
  }

  if (errEl) errEl.textContent = '';
  if (btn) btn.disabled = true;
  const origLabel = btn ? btn.textContent : '';
  if (btn) btn.textContent = force ? 'Force Reverting…' : 'Reverting…';
  try {
    const targetWsId = d.workspaceId || selectedWorkspaceId;
    const payload = { id: d.id, force: !!force, workspaceId: targetWsId };
    if (entryIndices) payload.entryIndices = entryIndices;
    const res = await apiFetch('/api/revert-call', {
      method: 'POST',
      json: payload
    });
    const out = await res.json();
    if (res.status === 409 && out.conflict && !force) {
      if (conflictEl) {
        conflictEl.textContent = (out.error || ('One or more files changed after call #' + d.id + '.')) + ' Click "Force Revert" to overwrite current disk contents anyway.';
        conflictEl.style.display = 'block';
      }
      if (confirmBtn) confirmBtn.style.display = 'none';
      if (forceBtn) { forceBtn.style.display = ''; forceBtn.disabled = cbs.length ? (cbs.filter(cb => cb.checked).length === 0) : false; }
      return;
    }
    if (!res.ok || !out.success) {
      const msg = out.error || 'Unknown error';
      if (errEl) errEl.textContent = 'Revert failed: ' + msg;
      showToast('Revert failed: ' + msg, 'err');
      return;
    }
    const callId = d.id;
    closeRevertModal();
    const summaryNote = out.partial
      ? ('Reverted ' + out.revertedCount + '/' + out.totalCount + ' files from call #' + callId)
      : ('Reverted call #' + callId + (Array.isArray(out.details) && out.details.length ? (' (' + out.details.length + ' file' + (out.details.length === 1 ? '' : 's') + ')') : ''));
    showToast(summaryNote, 'ok');
    await tick();
    await openCallDetail(callId, { workspaceId: targetWsId });
  } catch (e) {
    if (errEl) errEl.textContent = 'Revert failed: ' + e.message;
    showToast('Revert failed: ' + e.message, 'err');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = origLabel; }
  }
}

async function revertCall(id){
  openRevertModal(id);
}

function stopDrawerPoll(){
  if (activeDrawerPoll) {
    clearInterval(activeDrawerPoll.timer);
    activeDrawerPoll = null;
  }
}

function withCallWsQuery(url, wsId){
  const target = wsId || selectedWorkspaceId || 'default';
  const sep = String(url).includes('?') ? '&' : '?';
  return url + sep + 'ws=' + encodeURIComponent(target);
}

function syncCallDrawerWidth(){
  if (typeof document === 'undefined') return;
  const drawer = document.getElementById('callDrawer');
  const btn = document.getElementById('callDrawerWideBtn');
  const isWide = !!(callDrawerWideManual || callDrawerWideAuto);
  if (drawer) drawer.classList.toggle('is-wide', isWide);
  if (btn) {
    btn.classList.toggle('is-active', isWide);
    btn.setAttribute('aria-pressed', isWide ? 'true' : 'false');
    btn.title = isWide
      ? (callDrawerWideManual ? 'Switch to standard drawer width' : 'Wide view (auto-expanded for Split diff) — click to collapse')
      : 'Expand drawer for side-by-side diffs';
  }
}

function syncCallDrawerAutoWideFromDom(){
  if (typeof document === 'undefined') return;
  const body = document.getElementById('callDrawerBody');
  const hasOpenSplit = !!(body && [...body.querySelectorAll('.diff-block')].some(
    b => (b.dataset?.diffModeCur || b.getAttribute('data-diff-mode-cur')) === 'split' && !b.classList.contains('is-collapsed')
  ));
  callDrawerWideAuto = hasOpenSplit;
  syncCallDrawerWidth();
}

function syncSplitDiffRowHeights(block){
  if (typeof document === 'undefined' || !block) return;
  const spl = block.querySelector('.diff-split');
  if (!spl) return;
  const cols = spl.querySelectorAll('.diff-split-col');
  if (cols.length !== 2) return;
  const leftRows = cols[0].querySelectorAll('.diff-split-row[data-split-row]');
  const rightRows = cols[1].querySelectorAll('.diff-split-row[data-split-row]');
  const n = Math.min(leftRows.length, rightRows.length);
  const isSplitMode = (block.dataset?.diffModeCur || block.getAttribute('data-diff-mode-cur')) === 'split';
  const isWrappedSplit = block.classList.contains('is-wrapped') && isSplitMode && !block.classList.contains('is-collapsed');
  for (let i = 0; i < n; i++) {
    leftRows[i].style.minHeight = '';
    rightRows[i].style.minHeight = '';
  }
  if (!isWrappedSplit) return;
  for (let i = 0; i < n; i++) {
    const lh = leftRows[i].offsetHeight || 0;
    const rh = rightRows[i].offsetHeight || 0;
    const maxH = Math.max(lh, rh);
    if (maxH > 0) {
      leftRows[i].style.minHeight = maxH + 'px';
      rightRows[i].style.minHeight = maxH + 'px';
    }
  }
}

function syncAllSplitDiffHeights(){
  if (typeof document === 'undefined') return;
  const body = document.getElementById('callDrawerBody');
  if (!body) return;
  body.querySelectorAll('.diff-block').forEach(b => syncSplitDiffRowHeights(b));
}

function toggleCallDrawerWide(){
  if (!callDrawerWideManual && callDrawerWideAuto) {
    callDrawerWideAuto = false;
  } else {
    callDrawerWideManual = !callDrawerWideManual;
    if (!callDrawerWideManual) callDrawerWideAuto = false;
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('emcp-call-drawer-wide', callDrawerWideManual ? '1' : '0');
      }
    } catch {}
  }
  syncCallDrawerWidth();
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => syncAllSplitDiffHeights());
  } else {
    syncAllSplitDiffHeights();
  }
}

async function openLiveCall(id, opts){
  stopDrawerPoll();
  callDrawerWideAuto = false;
  syncCallDrawerWidth();
  const seq = ++callDrawerOpenSeq;
  const reqWsId = (opts && opts.workspaceId) || '';
  const drawer = document.getElementById('callDrawer');
  const overlay = document.getElementById('callDrawerOverlay');
  const headMeta = document.getElementById('callDrawerHeaderMeta');
  const body = document.getElementById('callDrawerBody');
  if (headMeta) headMeta.innerHTML = '<div class="muted mono" style="font-size:11px;">Loading live output…</div>';
  body.innerHTML = '';
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  overlay.style.display = 'block';
  syncBodyScrollLock();
  try {
    const r = await apiFetch(withCallWsQuery('/api/call-details?id=' + encodeURIComponent(id), reqWsId));
    if (seq !== callDrawerOpenSeq) return;
    const d = await r.json();
    if (seq !== callDrawerOpenSeq) return;
    if (!r.ok) throw new Error(d.error || 'Not found');
    const resolvedWsId = d.workspaceId || reqWsId || selectedWorkspaceId;
    if (d.detachedJobId) return openJobLogs(d.detachedJobId, resolvedWsId);
    if (!d.running) return openCallDetail(id, { workspaceId: resolvedWsId });

    const labels = (lastDashboard && lastDashboard.toolLabels) || {};
    const canonicalName = labels[d.tool] || d.tool;
    if (headMeta) {
      const sessMeta = d.sessionId ? '<span>·</span><span>Session ' + esc(d.sessionId) + '</span>' : '';
      headMeta.innerHTML =
        '<div class="call-head-title">' +
        '<div class="call-head-title-row">' +
        toolIconSvg(d.tool) +
        '<strong>' + esc(canonicalName) + '</strong>' +
        '</div>' +
        '<div class="call-head-pills"><span class="pill info">' + esc(d.tool) + '</span></div>' +
        '</div>' +
        '<div class="call-head-meta">' +
        '<span>#' + d.id + '</span><span>·</span>' +
        '<span class="pill run" id="liveDrawerStatus">' + spinnerIconSvg() + '<span>running</span></span><span>·</span>' +
        '<span id="liveDrawerElapsed">' + (d.elapsedMs ?? 0) + ' ms</span><span>·</span>' +
        '<span>' + esc(d.source || 'MCP') + '</span>' +
        sessMeta +
        '</div>';
    }

    let parsedArgs = null;
    try { parsedArgs = JSON.parse(d.args || '{}'); } catch (e) {}
    const structured = renderStructuredArgs(d.tool, parsedArgs, null);
    let lastOutput = d.output || '';
    body.innerHTML =
      (d.summary ? detailRow('Summary', d.summary) : '') +
      detailHtmlRow('Time', '<span class="mono" title="' + esc(d.ts || '') + '">' + formatCallTimeHtml(d.ts) + '</span>') +
      structured +
      '<div class="detail-row">' +
      '<div class="detail-head-row"><div class="k">Live Output</div><button type="button" class="copy-mini" data-copy-textarea="1">Copy</button></div>' +
      '<div class="v"><textarea id="liveLogOutput" class="detail-textarea mono wrap" readonly rows="14" spellcheck="false">' +
      esc(lastOutput || '(waiting for output…)') + '</textarea></div></div>';

    const initTa = document.getElementById('liveLogOutput');
    if (initTa) initTa.scrollTop = initTa.scrollHeight;

    let inFlight = false;
    const poll = async () => {
      if (seq !== callDrawerOpenSeq || document.hidden || inFlight || !activeDrawerPoll || activeDrawerPoll.kind !== 'live-call' || activeDrawerPoll.targetId !== id) return;
      inFlight = true;
      try {
        const pr = await apiFetch(withCallWsQuery('/api/call-details?id=' + encodeURIComponent(id), resolvedWsId));
        if (seq !== callDrawerOpenSeq || !activeDrawerPoll || activeDrawerPoll.kind !== 'live-call' || activeDrawerPoll.targetId !== id) return;
        const pd = await pr.json();
        if (seq !== callDrawerOpenSeq || !activeDrawerPoll || activeDrawerPoll.kind !== 'live-call' || activeDrawerPoll.targetId !== id) return;
        if (!pr.ok) { stopDrawerPoll(); return; }
        const nextWsId = pd.workspaceId || resolvedWsId;
        if (pd.detachedJobId) { stopDrawerPoll(); return openJobLogs(pd.detachedJobId, nextWsId); }
        if (!pd.running) { stopDrawerPoll(); return openCallDetail(id, { workspaceId: nextWsId }); }
        const elEl = document.getElementById('liveDrawerElapsed');
        if (elEl) elEl.textContent = (pd.elapsedMs ?? 0) + ' ms';
        const nextOut = pd.output || '';
        if (nextOut !== lastOutput) {
          lastOutput = nextOut;
          const ta = document.getElementById('liveLogOutput');
          if (ta) {
            const nearBottom = (ta.scrollHeight - ta.scrollTop - ta.clientHeight) < 24;
            ta.value = nextOut || '(waiting for output…)';
            if (nearBottom) ta.scrollTop = ta.scrollHeight;
          }
        }
      } catch {} finally {
        inFlight = false;
      }
    };
    activeDrawerPoll = {
      kind: 'live-call',
      targetId: id,
      poll,
      timer: setInterval(poll, 600)
    };
  } catch (e) {
    if (seq !== callDrawerOpenSeq) return;
    if (headMeta) headMeta.innerHTML = '<div class="call-head-title"><span class="pill err">Error</span></div>';
    body.innerHTML = detailTextareaRow('Details', e.message, { variant: 'err', wrap: true });
  }
}

async function openCallDetail(id, opts){
  stopDrawerPoll();
  callDrawerWideAuto = false;
  syncCallDrawerWidth();
  const seq = ++callDrawerOpenSeq;
  const reqWsId = (opts && opts.workspaceId) || '';
  currentCallDetailData = null;
  const drawer = document.getElementById('callDrawer');
  const overlay = document.getElementById('callDrawerOverlay');
  const headMeta = document.getElementById('callDrawerHeaderMeta');
  const body = document.getElementById('callDrawerBody');
  if (headMeta) headMeta.innerHTML = '<div class="muted mono" style="font-size:11px;">Loading…</div>';
  body.innerHTML = '';
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  overlay.style.display = 'block';
  syncBodyScrollLock();
  try {
    const r = await apiFetch(withCallWsQuery('/api/call-details?id=' + encodeURIComponent(id), reqWsId));
    if (seq !== callDrawerOpenSeq) return;
    const d = await r.json();
    if (seq !== callDrawerOpenSeq) return;
    if (!r.ok) throw new Error(d.error || 'Not found');
    const resolvedWsId = d.workspaceId || reqWsId || selectedWorkspaceId;
    if (d.running) return openLiveCall(id, { workspaceId: resolvedWsId });
    currentCallDetailData = { ...d, workspaceId: resolvedWsId };

    const labels = (lastDashboard && lastDashboard.toolLabels) || {};
    const canonicalName = labels[d.tool] || d.tool;
    if (headMeta) {
      const statusPill = '<span class="pill ' + (d.ok ? 'ok' : 'err') + '">' + (d.ok ? 'OK' : 'ERROR') + '</span>';
      const revPill = d.reverted
        ? '<span>·</span><span class="pill info">reverted</span>'
        : (d.partialReverted ? '<span>·</span><span class="pill info">reverted ' + esc(d.revertedCount) + '/' + esc(d.totalEntryCount) + '</span>' : '');
      const sessMeta = d.sessionId ? '<span>·</span><span>Session ' + esc(d.sessionId) + '</span>' : '';
      headMeta.innerHTML =
        '<div class="call-head-title">' +
        '<div class="call-head-title-row">' +
        toolIconSvg(d.tool, d.ok ? '' : 'ico-err') +
        '<strong>' + esc(canonicalName) + '</strong>' +
        '</div>' +
        '<div class="call-head-pills"><span class="pill info">' + esc(d.tool) + '</span></div>' +
        '</div>' +
        '<div class="call-head-meta">' +
        '<span>#' + d.id + '</span><span>·</span>' +
        statusPill + '<span>·</span>' +
        '<span>' + d.ms + ' ms</span><span>·</span>' +
        '<span>' + esc(d.source || 'MCP') + '</span>' +
        sessMeta + revPill +
        '</div>';
    }

    let parsedArgs = null;
    try { parsedArgs = JSON.parse(d.args || '{}'); } catch (e) {}
    const structured = renderStructuredArgs(d.tool, parsedArgs, d.meta, {
      ok: d.ok,
      reverted: !!d.reverted,
      entries: d.entries
    });
    const resultHtml = renderToolResult(d);
    const showRawJson = shouldShowRawJsonArgs(d.tool, parsedArgs, d.args);

    let undoHtml = '';
    if (d.reverted) {
      undoHtml = detailHtmlRow('Undo / Snapshot', '<span class="pill info">Reverted</span> <span class="mono muted">' + (d.revertedAt ? formatCallTimeHtml(d.revertedAt) : '') + '</span>');
    } else if (d.canRevert) {
      const remainingCnt = Math.max(0, (d.totalEntryCount || 0) - (d.revertedCount || 0));
      const partialTag = d.partialReverted
        ? '<span class="pill info" style="margin-right:8px;">Partially reverted (' + esc(d.revertedCount) + '/' + esc(d.totalEntryCount) + ')</span>'
        : '';
      const btnLabel = d.partialReverted
        ? ('Revert remaining (' + remainingCnt + ')…')
        : (d.canPartialRevert ? ('Revert files (' + d.totalEntryCount + ')…') : 'Revert this change');
      undoHtml = detailHtmlRow('Undo / Snapshot', partialTag + '<button type="button" class="btn btn-danger-ghost" style="padding:6px 12px;font-size:11.5px;" onclick="revertCall(' + d.id + ', this)">' + esc(btnLabel) + '</button>');
    } else if (d.revertNote) {
      undoHtml = detailRow('Undo / Snapshot', d.revertNote);
    }

    const rawJsonHtml = showRawJson
      ? '<details class="raw-json"' + ((structured || resultHtml) ? '' : ' open') + '>' +
        '<summary>Raw JSON arguments</summary>' +
        '<div style="margin-top:6px;">' + textareaRowMarkup(prettyJson(d.args || ''), { wrap: false }) + '</div></details>'
      : '';

    const errorHtml = d.ok ? '' : detailTextareaRow('Error', d.error || '(no error message)', { variant: 'err', wrap: true, copyable: true });
    body.innerHTML =
      undoHtml +
      (d.summary ? detailRow('Summary', d.summary) : '') +
      detailHtmlRow('Time', '<span class="mono" title="' + esc(d.ts || '') + '">' + formatCallTimeHtml(d.ts) + '</span>') +
      (d.ua ? detailRow('Client (User-Agent)', d.ua, false) : '') +
      errorHtml +
      structured +
      resultHtml +
      rawJsonHtml;
    syncCallDrawerAutoWideFromDom();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => syncAllSplitDiffHeights());
    } else {
      syncAllSplitDiffHeights();
    }

    if (opts && opts.focusStepIndex != null) {
      const targetStep = body.querySelector('.batch-step-card[data-step-index="' + String(opts.focusStepIndex) + '"]');
      if (targetStep) {
        targetStep.open = true;
        targetStep.classList.add('is-focused');
        requestAnimationFrame(() => {
          try { targetStep.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch {}
        });
        setTimeout(() => targetStep.classList.remove('is-focused'), 1800);
      }
    }
  } catch (e) {
    if (seq !== callDrawerOpenSeq) return;
    if (headMeta) headMeta.innerHTML = '<div class="call-head-title"><span class="pill err">Error</span></div>';
    body.innerHTML = detailTextareaRow('Details', e.message, { variant: 'err', wrap: true });
  }
}

function closeCallDetail(){
  callDrawerOpenSeq++;
  stopDrawerPoll();
  callDrawerWideAuto = false;
  syncCallDrawerWidth();
  const drawer = document.getElementById('callDrawer');
  drawer.classList.remove('open');
  drawer.setAttribute('aria-hidden', 'true');
  document.getElementById('callDrawerOverlay').style.display = 'none';
  syncBodyScrollLock();
}

async function stopJob(id){
  await apiFetch('/api/stop-job', {
    method: 'POST',
    json: { id, workspaceId: selectedWorkspaceId }
  });
  tick();
}

async function clearSessions(btn){
  btn.disabled = true;
  try {
    await apiFetch('/api/clear-sessions', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId }
    });
    tick();
  } finally {
    btn.disabled = false;
  }
}

async function clearTransportErrors(btn){
  if (btn) btn.disabled = true;
  try {
    await apiFetch('/api/clear-transport-errors', {
      method: 'POST',
      json: {}
    });
    tick();
  } finally {
    if (btn) btn.disabled = false;
  }
}

function renderSessions(d){
  if (!d) return;
  const hideZero = !!document.getElementById('hideZeroCall')?.checked;
  const all = d.sessions || [];
  const visible = hideZero ? all.filter(s => (s.calls || 0) > 0) : all;
  const hiddenCount = all.length - visible.length;
  document.getElementById('sessionsCount').textContent = '(' + visible.length + (hiddenCount ? ' · ' + hiddenCount + ' hidden' : '') + ')';
  const sessionsKey = (hideZero ? '1' : '0') + '|' + hiddenCount + '|' + JSON.stringify(visible);
  if (sessionsKey === prevSessionsKey) return;
  prevSessionsKey = sessionsKey;
  const sb = document.getElementById('sessionsBody');
  const tbl = sb.closest('table');
  if (tbl) tbl.classList.toggle('is-empty', visible.length === 0);
  sb.innerHTML = visible.length ? visible.map(s =>
    '<tr><td class="mono"><span class="pill info">' + esc(s.kind) + '</span></td>' +
    '<td class="mono" title="' + esc(s.id) + '">' + esc(s.id) + '</td>' +
    '<td class="mono muted" data-time-ago="' + esc(s.createdAt) + '" title="' + esc(s.createdAt) + '">' + esc(timeAgo(s.createdAt)) + '</td>' +
    '<td class="mono muted" data-time-ago="' + esc(s.lastActivity) + '" title="' + esc(s.lastActivity) + '">' + esc(timeAgo(s.lastActivity)) + '</td>' +
    '<td class="mono">' + s.calls + '</td></tr>'
  ).join('') : '<tr><td colspan="5" class="empty">' + (hiddenCount ? 'No sessions with tool calls (' + hiddenCount + ' 0-call probe' + (hiddenCount === 1 ? '' : 's') + ' hidden).' : 'No active sessions.') + '</td></tr>';
  if (typeof syncScrollFades === 'function') syncScrollFades();
}

function setCallsFilter(mode){
  callsFilterMode = mode || 'all';
  if (typeof document !== 'undefined') {
    document.querySelectorAll('#callsFilters .term-filter').forEach(b => {
      b.classList.toggle('active', b.dataset.callFilter === callsFilterMode);
    });
  }
  prevCallsKey = '';
  if (lastDashboard) renderCallsTable(lastDashboard);
  if (typeof syncScrollFades === 'function') syncScrollFades();
}

function jumpToErrorCalls(){
  setCallsFilter('errors');
  scrollToCard('callsCard');
}

function setCallsSearch(val){
  callsSearchQuery = String(val || '');
  prevCallsKey = '';
  if (lastDashboard) renderCallsTable(lastDashboard);
  if (typeof syncScrollFades === 'function') syncScrollFades();
}

function formatAuditLogMarkdown(calls, { project = '', filterMode = 'all', exportedAt = new Date().toISOString() } = {}) {
  const ordered = (Array.isArray(calls) ? calls.slice() : []).sort((a, b) => Number(b?.id || 0) - Number(a?.id || 0));
  const lines = [
    '# Easy MCP Tool Call Audit Log',
    '',
    '- **Project:** `' + project + '`',
    '- **Exported:** ' + exportedAt,
    '- **Entries:** ' + ordered.length + (filterMode !== 'all' ? ' (filter: ' + filterMode + ')' : ''),
    '',
    '| # | Time | Source | Duration | Status | Summary |',
    '|---|---|---|---|---|---|',
    ...ordered.map(c => {
      let rawSum = String(c.ok ? (c.summary || c.tool) : (c.error || c.summary || 'Error'));
      if (c.ok && c.meta && c.meta.detached && c.meta.jobId && !rawSum.includes('Dispatched to ')) {
        rawSum += ' · Dispatched to ' + formatDetachedJobLabel(c.meta.jobId);
      }
      const sum = rawSum.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
      return '| #' + c.id + ' | ' + (c.ts || '') + ' | ' + (c.source || 'MCP') + ' | ' + (c.ms ?? 0) + ' ms | ' + (c.ok ? 'OK' : 'ERROR') + ' | ' + sum + ' |';
    })
  ];
  return lines.join('\n') + '\n';
}

function exportCallHistory(btn){
  const calls = filterRecentCalls((lastDashboard && lastDashboard.recentCalls) || [], callsFilterMode, callsSearchQuery);
  const project = (lastDashboard && lastDashboard.project) || '';
  const md = formatAuditLogMarkdown(calls, { project, filterMode: callsFilterMode });
  const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'easy-mcp-audit-' + new Date().toISOString().replace(/[:.]/g, '-') + '.md';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  if (btn) {
    flashButtonLabel(btn, 'Exported!', 1200, false);
  }
}

async function openJobLogs(jobId, wsId){
  stopDrawerPoll();
  callDrawerWideAuto = false;
  syncCallDrawerWidth();
  const seq = ++callDrawerOpenSeq;
  const targetWsId = wsId || selectedWorkspaceId;
  const drawer = document.getElementById('callDrawer');
  const overlay = document.getElementById('callDrawerOverlay');
  const headMeta = document.getElementById('callDrawerHeaderMeta');
  const body = document.getElementById('callDrawerBody');
  if (headMeta) headMeta.innerHTML = '<div class="muted mono" style="font-size:11px;">Loading job logs…</div>';
  body.innerHTML = '';
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  overlay.style.display = 'block';
  syncBodyScrollLock();
  const jobPillClass = (d) => d.status === 'running'
    ? 'run'
    : ((d.status === 'exited' && (d.exitCode === 0 || d.exitCode == null)) ? 'ok' : (d.status === 'stopped' ? 'info' : 'err'));
  const jobTimingMarkup = (d) =>
    (d.pid ? '<span>·</span><span>PID ' + esc(d.pid) + '</span>' : '') +
    (d.startedAt ? '<span>·</span><span>Started <span data-time-ago="' + esc(d.startedAt) + '">' + esc(timeAgo(d.startedAt)) + '</span></span>' : '') +
    (d.finishedAt ? '<span>·</span><span>Finished <span data-time-ago="' + esc(d.finishedAt) + '">' + esc(timeAgo(d.finishedAt)) + '</span></span>' : '');
  const jobStatusLabel = (d) =>
    (d.status === 'running' ? spinnerIconSvg() : '') +
    '<span>' + esc(d.status) + (d.exitCode != null ? ' (exit ' + d.exitCode + ')' : '') + '</span>';
  try {
    const r = await apiFetch(withCallWsQuery('/api/job-logs?id=' + encodeURIComponent(jobId), targetWsId));
    if (seq !== callDrawerOpenSeq) return;
    const d = await r.json();
    if (seq !== callDrawerOpenSeq) return;
    if (!r.ok || !d.success) throw new Error(d.error || 'Job not found');
    const pillCls = jobPillClass(d);
    if (headMeta) {
      headMeta.innerHTML =
        '<div class="call-head-title">' +
        '<div class="call-head-title-row">' +
        toolIconSvg('background_job') +
        '<strong>Background Job</strong>' +
        '</div>' +
        '<div class="call-head-pills"><span class="pill info">' + esc(d.id) + '</span></div>' +
        '</div>' +
        '<div class="call-head-meta">' +
        '<span class="pill ' + pillCls + '" id="jobDrawerStatus">' + jobStatusLabel(d) + '</span>' +
        '<span id="jobDrawerTiming" style="display:inline-flex;align-items:center;gap:6px;">' + jobTimingMarkup(d) + '</span>' +
        '</div>';
    }
    let lastLog = d.log || '';
    body.innerHTML =
      detailTextareaRow('Command', d.command || '', { rows: 2, wrap: true, copyable: true }) +
      '<div class="detail-row">' +
      '<div class="detail-head-row"><div class="k">Output Log</div><button type="button" class="copy-mini" data-copy-textarea="1">Copy</button></div>' +
      '<div class="v"><textarea id="liveLogOutput" class="detail-textarea mono wrap" readonly rows="14" spellcheck="false">' +
      esc(lastLog || '(no output yet)') + '</textarea></div></div>';

    const initTa = document.getElementById('liveLogOutput');
    if (initTa) initTa.scrollTop = initTa.scrollHeight;

    if (d.status === 'running') {
      let inFlight = false;
      const poll = async () => {
        if (seq !== callDrawerOpenSeq || document.hidden || inFlight || !activeDrawerPoll || activeDrawerPoll.kind !== 'job' || activeDrawerPoll.targetId !== jobId) return;
        inFlight = true;
        try {
          const pr = await apiFetch(withCallWsQuery('/api/job-logs?id=' + encodeURIComponent(jobId), targetWsId));
          if (seq !== callDrawerOpenSeq || !activeDrawerPoll || activeDrawerPoll.kind !== 'job' || activeDrawerPoll.targetId !== jobId) return;
          const pd = await pr.json();
          if (seq !== callDrawerOpenSeq || !activeDrawerPoll || activeDrawerPoll.kind !== 'job' || activeDrawerPoll.targetId !== jobId) return;
          if (!pr.ok || !pd.success) { stopDrawerPoll(); return; }
          const stEl = document.getElementById('jobDrawerStatus');
          if (stEl) {
            stEl.className = 'pill ' + jobPillClass(pd);
            stEl.innerHTML = jobStatusLabel(pd);
          }
          const tmEl = document.getElementById('jobDrawerTiming');
          if (tmEl) tmEl.innerHTML = jobTimingMarkup(pd);
          const nextLog = pd.log || '';
          if (nextLog !== lastLog) {
            lastLog = nextLog;
            const ta = document.getElementById('liveLogOutput');
            if (ta) {
              const nearBottom = (ta.scrollHeight - ta.scrollTop - ta.clientHeight) < 24;
              ta.value = nextLog || '(no output yet)';
              if (nearBottom) ta.scrollTop = ta.scrollHeight;
            }
          }
          if (pd.status !== 'running') stopDrawerPoll();
        } catch {} finally {
          inFlight = false;
        }
      };
      activeDrawerPoll = {
        kind: 'job',
        targetId: jobId,
        poll,
        timer: setInterval(poll, 600)
      };
    }
  } catch (e) {
    if (seq !== callDrawerOpenSeq) return;
    if (headMeta) headMeta.innerHTML = '<div class="call-head-title"><span class="pill err">Error</span></div>';
    body.innerHTML = detailTextareaRow('Details', e.message, { variant: 'err', wrap: true });
  }
}

async function openReplLogs(key, wsId){
  stopDrawerPoll();
  callDrawerWideAuto = false;
  syncCallDrawerWidth();
  const seq = ++callDrawerOpenSeq;
  const targetWsId = wsId || selectedWorkspaceId;
  const drawer = document.getElementById('callDrawer');
  const overlay = document.getElementById('callDrawerOverlay');
  const headMeta = document.getElementById('callDrawerHeaderMeta');
  const body = document.getElementById('callDrawerBody');
  if (headMeta) headMeta.innerHTML = '<div class="muted mono" style="font-size:11px;">Loading REPL transcript…</div>';
  body.innerHTML = '';
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  overlay.style.display = 'block';
  syncBodyScrollLock();
  const replStateBadge = (d) => {
    if (d.exited) return { cls: 'info', html: '<span>exited' + (d.exitCode != null ? ' (' + esc(d.exitCode) + ')' : '') + '</span>' };
    if (d.unresponsive) return { cls: 'err', html: '<span>unresponsive</span>' };
    if (d.inTurn) return { cls: 'run', html: spinnerIconSvg() + '<span>in turn</span>' };
    return { cls: 'ok', html: '<span>idle · live</span>' };
  };
  const replTimingMarkup = (d) =>
    (d.pid ? '<span>·</span><span>PID ' + esc(d.pid) + '</span>' : '') +
    (d.startedAt ? '<span>·</span><span>Started <span data-time-ago="' + esc(d.startedAt) + '">' + esc(timeAgo(d.startedAt)) + '</span></span>' : '') +
    (d.lastActivityAt ? '<span>·</span><span>Active <span data-time-ago="' + esc(d.lastActivityAt) + '">' + esc(timeAgo(d.lastActivityAt)) + '</span></span>' : '');
  try {
    const r = await apiFetch(withCallWsQuery('/api/cli/repl-logs?key=' + encodeURIComponent(key), targetWsId));
    if (seq !== callDrawerOpenSeq) return;
    const d = await r.json();
    if (seq !== callDrawerOpenSeq) return;
    if (!r.ok || !d.success) throw new Error(d.error || 'REPL session not found');
    const st = replStateBadge(d);
    if (headMeta) {
      headMeta.innerHTML =
        '<div class="call-head-title">' +
        '<div class="call-head-title-row">' +
        toolIconSvg('execute') +
        '<strong>CLI REPL Console</strong>' +
        (!d.exited ? '<button type="button" class="btn btn-danger-ghost" id="replDrawerStopBtn" style="padding:3px 9px;font-size:10.5px;margin-left:auto;">Stop REPL</button>' : '') +
        '</div>' +
        '<div class="call-head-pills"><span class="pill info">' + esc(d.identifier) + '</span></div>' +
        '</div>' +
        '<div class="call-head-meta">' +
        '<span class="pill ' + st.cls + '" id="replDrawerStatus">' + st.html + '</span>' +
        '<span id="replDrawerTiming" style="display:inline-flex;align-items:center;gap:6px;">' + replTimingMarkup(d) + '</span>' +
        '</div>';
    }
    const stopBtn = document.getElementById('replDrawerStopBtn');
    if (stopBtn) {
      stopBtn.addEventListener('click', async () => {
        await stopCliReplSession(d.key, stopBtn);
        stopDrawerPoll();
        const stEl = document.getElementById('replDrawerStatus');
        if (stEl) { stEl.className = 'pill info'; stEl.innerHTML = '<span>stopped</span>'; }
        stopBtn.remove();
      });
    }
    let lastLog = d.log || '';
    body.innerHTML =
      detailRow('Profile / Mode', (d.profileId || 'default') + ' · ' + (d.mode || 'repl')) +
      (d.cwd ? detailRow('Working Directory', d.cwd, false, d.cwd, d.cwd) : '') +
      '<div class="detail-row">' +
      '<div class="detail-head-row"><div class="k">Live Transcript (read-only)</div><button type="button" class="copy-mini" data-copy-textarea="1">Copy</button></div>' +
      '<div class="v"><textarea id="liveLogOutput" class="detail-textarea mono wrap" readonly rows="16" spellcheck="false">' +
      esc(lastLog || '(no output yet)') + '</textarea></div></div>';

    const initTa = document.getElementById('liveLogOutput');
    if (initTa) initTa.scrollTop = initTa.scrollHeight;

    if (!d.exited) {
      let inFlight = false;
      const poll = async () => {
        if (seq !== callDrawerOpenSeq || document.hidden || inFlight || !activeDrawerPoll || activeDrawerPoll.kind !== 'repl' || activeDrawerPoll.targetId !== key) return;
        inFlight = true;
        try {
          const pr = await apiFetch(withCallWsQuery('/api/cli/repl-logs?key=' + encodeURIComponent(key), targetWsId));
          if (seq !== callDrawerOpenSeq || !activeDrawerPoll || activeDrawerPoll.kind !== 'repl' || activeDrawerPoll.targetId !== key) return;
          if (pr.status === 404) {
            const stEl = document.getElementById('replDrawerStatus');
            if (stEl) { stEl.className = 'pill info'; stEl.innerHTML = '<span>closed</span>'; }
            const sb = document.getElementById('replDrawerStopBtn');
            if (sb) sb.remove();
            stopDrawerPoll();
            return;
          }
          const pd = await pr.json();
          if (seq !== callDrawerOpenSeq || !activeDrawerPoll || activeDrawerPoll.kind !== 'repl' || activeDrawerPoll.targetId !== key) return;
          if (!pr.ok || !pd.success) { stopDrawerPoll(); return; }
          const nextSt = replStateBadge(pd);
          const stEl = document.getElementById('replDrawerStatus');
          if (stEl) { stEl.className = 'pill ' + nextSt.cls; stEl.innerHTML = nextSt.html; }
          const tmEl = document.getElementById('replDrawerTiming');
          if (tmEl) tmEl.innerHTML = replTimingMarkup(pd);
          const nextLog = pd.log || '';
          if (nextLog !== lastLog) {
            lastLog = nextLog;
            const ta = document.getElementById('liveLogOutput');
            if (ta) {
              const nearBottom = (ta.scrollHeight - ta.scrollTop - ta.clientHeight) < 24;
              ta.value = nextLog || '(no output yet)';
              if (nearBottom) ta.scrollTop = ta.scrollHeight;
            }
          }
          if (pd.exited) {
            const sb = document.getElementById('replDrawerStopBtn');
            if (sb) sb.remove();
            stopDrawerPoll();
          }
        } catch {} finally {
          inFlight = false;
        }
      };
      activeDrawerPoll = {
        kind: 'repl',
        targetId: key,
        poll,
        timer: setInterval(poll, 600)
      };
    }
  } catch (e) {
    if (seq !== callDrawerOpenSeq) return;
    if (headMeta) headMeta.innerHTML = '<div class="call-head-title"><span class="pill err">Error</span></div>';
    body.innerHTML = detailTextareaRow('Details', e.message, { variant: 'err', wrap: true });
  }
}

function triggerCallFinishShimmer(tr, shimmerCls){
  if (!tr || !shimmerCls) return;
  tr.classList.remove('call-row-enter', 'row-finish-ok', 'row-finish-err', 'row-finish-detach', 'row-finish-stop');
  if (tr._enterTimer) {
    clearTimeout(tr._enterTimer);
    tr._enterTimer = null;
  }
  if (tr._finishShimmerTimer) {
    clearTimeout(tr._finishShimmerTimer);
    tr._finishShimmerTimer = null;
  }
  void tr.offsetWidth;
  tr.classList.add(shimmerCls);
  const cleanup = () => {
    tr.classList.remove('row-finish-ok', 'row-finish-err', 'row-finish-detach', 'row-finish-stop');
    if (tr._finishShimmerTimer) {
      clearTimeout(tr._finishShimmerTimer);
      tr._finishShimmerTimer = null;
    }
  };
  tr.addEventListener('animationend', cleanup, { once: true });
  tr._finishShimmerTimer = setTimeout(cleanup, 1600);
}

function renderCallsTable(d){
  if (!d) return;
  const activeCalls = d.inFlightCalls || [];
  const activeIdSet = new Set(activeCalls.map(c => c.id));
  for (const existingId of [...liveCallStartMs.keys()]) {
    if (!activeIdSet.has(existingId)) liveCallStartMs.delete(existingId);
  }
  for (const c of activeCalls) {
    if (!liveCallStartMs.has(c.id)) {
      liveCallStartMs.set(c.id, Date.now() - Math.max(0, Number(c.elapsedMs) || 0));
    }
  }
  const allRecent = d.recentCalls || [];
  const filteredActive = filterRecentCalls(activeCalls.map(c => ({ ...c, ok: true })), callsFilterMode, callsSearchQuery);
  const filteredCalls = filterRecentCalls(allRecent, callsFilterMode, callsSearchQuery);
  const totalCount = allRecent.length;
  const countLabel = (callsFilterMode !== 'all' || callsSearchQuery.trim())
    ? '(' + filteredCalls.length + '/' + totalCount + (activeCalls.length ? ' · ' + activeCalls.length + ' running' : '') + ')'
    : '(' + totalCount + (activeCalls.length ? ' · ' + activeCalls.length + ' running' : '') + ')';
  document.getElementById('callsCount').textContent = countLabel;
  const liveIdsKey = filteredActive.map(c => c.id + ':' + (Array.isArray(c.liveSteps) ? c.liveSteps.map(s => (s.index ?? '') + batchStepStateCode(s)).join('.') : '0') + ':' + (c.totalSteps ?? '')).join(',');
  const doneKey = filteredCalls.length ? filteredCalls.map(c => c.id + (c.ok ? '' : '!')).join(',') : '0';
  const revIds = filteredCalls.filter(c => c.reverted || c.partialReverted).map(c => c.id + ':' + (c.reverted ? 'all' : String(c.revertedCount || 0))).join(',');
  const filterState = callsFilterMode + '|' + callsSearchQuery;
  const callsKey = filterState + '|live:' + liveIdsKey + '|done:' + doneKey + '|rev:' + revIds;
  if (callsKey === prevCallsKey) return;
  const filterChanged = prevCallsFilterState !== '' && prevCallsFilterState !== filterState;
  prevCallsFilterState = filterState;
  prevCallsKey = callsKey;

  const newlyFinishedShimmers = [];
  let curMaxDoneId = 0;
  for (const c of allRecent) {
    if (c && Number(c.id) > curMaxDoneId) curMaxDoneId = Number(c.id);
  }
  if (!callsTableHydrated) {
    callsTableHydrated = true;
    maxSeenDoneCallId = curMaxDoneId;
    for (const c of allRecent) {
      if (c && c.id != null) seenDoneCallIds.add(c.id);
    }
  } else {
    if (allRecent.length === 0 || (curMaxDoneId > 0 && curMaxDoneId < maxSeenDoneCallId)) {
      seenDoneCallIds.clear();
      maxSeenDoneCallId = 0;
    }
    for (const c of allRecent) {
      if (!c || c.id == null) continue;
      if (!seenDoneCallIds.has(c.id)) {
        seenDoneCallIds.add(c.id);
        if (!filterChanged) {
          const cls = getCommandFinishShimmer(c);
          if (cls) newlyFinishedShimmers.push({ id: String(c.id), cls });
        }
      }
    }
    if (curMaxDoneId > maxSeenDoneCallId) maxSeenDoneCallId = curMaxDoneId;
    if (seenDoneCallIds.size > 300) {
      const keep = new Set(allRecent.map(c => c.id));
      for (const oldId of [...seenDoneCallIds]) {
        if (!keep.has(oldId)) seenDoneCallIds.delete(oldId);
      }
    }
  }
  const cb = document.getElementById('callsBody');
  const liveItems = filteredActive.map(c => {
    const isBatch = isBatchToolName(c.tool);
    const liveSteps = Array.isArray(c.liveSteps) ? c.liveSteps : [];
    if (isBatch) {
      const batchHeadHtml = formatBatchRowHeadHtml(c, true);
      return {
        key: 'call:' + c.id,
        liveBatch: true,
        batchHeadHtml,
        liveSteps,
        stateKey: 'live-batch|' + String(c.totalSteps ?? '') + '|' + liveSteps.map(s => (s.index ?? '') + ':' + batchStepStateCode(s)).join(','),
        html: '<tr class="call-row call-live call-batch-row call-batch-live" data-live-call-id="' + c.id + '">' +
          '<td class="mono muted">#' + c.id + '</td>' +
          '<td>' + renderBatchCallCellHtml(c, true) + '</td></tr>'
      };
    }
    return {
      key: 'call:' + c.id,
      stateKey: 'live|' + String(c.summary || c.tool),
      html: '<tr class="call-row call-live row-live" data-live-call-id="' + c.id + '">' +
        '<td class="mono muted">#' + c.id + '</td>' +
        '<td><button type="button" class="call-detail-trigger">' +
        spinnerIconSvg() +
        '<span class="call-detail-text mono">' + formatCallTableSummaryHtml({ ...c, ok: true }) + '</span>' +
        formatCallMetaChipHtml(c, true) +
        '</button></td></tr>'
    };
  });
  const doneItems = filteredCalls.map(c => {
    if (isBatchToolName(c.tool)) {
      const stepCnt = Array.isArray(c.meta?.stepSummaries) ? c.meta.stepSummaries.length : 0;
      const revState = c.reverted ? 'all' : (c.partialReverted ? ('p' + (c.revertedCount || 0)) : '0');
      return {
        key: 'call:' + c.id,
        stateKey: 'done-batch|' + revState + '|' + (c.ok ? '1' : '0') + '|' + stepCnt,
        html: '<tr class="call-row call-batch-row" data-call-id="' + c.id + '">' +
          '<td class="mono muted">#' + c.id + '</td>' +
          '<td>' + renderBatchCallCellHtml(c, false) + '</td></tr>'
      };
    }
    const textCls = 'call-detail-text mono' + (c.ok ? '' : ' call-detail-err');
    const revPill = c.reverted
      ? '<span class="pill info" style="flex-shrink:0;">reverted</span>'
      : (c.partialReverted ? '<span class="pill info" style="flex-shrink:0;">reverted ' + esc(c.revertedCount) + '/' + esc(c.totalEntryCount) + '</span>' : '');
    const revState = c.reverted ? 'all' : (c.partialReverted ? ('p' + (c.revertedCount || 0)) : '0');
    return {
      key: 'call:' + c.id,
      stateKey: 'done|' + revState + '|' + (c.ok ? '1' : '0'),
      html: '<tr class="call-row" data-call-id="' + c.id + '">' +
        '<td class="mono muted">#' + c.id + '</td>' +
        '<td><button type="button" class="call-detail-trigger">' +
        toolIconSvg(c.tool, c.ok ? '' : 'ico-err') +
        '<span class="' + textCls + '">' + formatCallTableSummaryHtml(c) + '</span>' +
        revPill +
        formatCallMetaChipHtml(c, false) +
        '</button></td></tr>'
    };
  });
  const allItems = [...liveItems, ...doneItems];
  const callsTbl = cb.closest('table');
  if (callsTbl) callsTbl.classList.toggle('is-empty', allItems.length === 0);
  reconcileTableRows(
    cb,
    allItems,
    tr => tr.dataset.liveCallId ? 'call:' + tr.dataset.liveCallId : (tr.dataset.callId ? 'call:' + tr.dataset.callId : ''),
    '<tr><td colspan="2" class="empty">' + (totalCount ? 'No tool calls match the current filter.' : 'No tool calls yet.') + '</td></tr>',
    { animateShift: !filterChanged }
  );
  const reducedMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!reducedMotion && newlyFinishedShimmers.length) {
    for (const item of newlyFinishedShimmers) {
      const tr = cb.querySelector('tr[data-call-id="' + item.id + '"]');
      if (tr) triggerCallFinishShimmer(tr, item.cls);
    }
  }
}
