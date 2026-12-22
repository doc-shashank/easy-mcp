function syncCfProtoFade(isCloudflare){
  if (typeof document === 'undefined') return;
  const isCf = !!isCloudflare;
  const cfProtoRow = document.getElementById('cfProtoRow');
  if (cfProtoRow) {
    cfProtoRow.classList.toggle('is-faded', !isCf);
    cfProtoRow.setAttribute('aria-disabled', isCf ? 'false' : 'true');
  }
  const cfAuto = document.getElementById('cfProtoAuto');
  const cfHttp2 = document.getElementById('cfProtoHttp2');
  if (cfAuto) cfAuto.disabled = !isCf;
  if (cfHttp2) cfHttp2.disabled = !isCf;
}

function sanitizeMountAlias(name){
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-_]+$/g, '')
    .slice(0, 32);
}

function computeDisplayedEndpoint(d){
  const wsTunMode = (d && (d.workspaceTunnelMode || d.tunnelMode)) || 'none';
  if (wsTunMode === 'none') {
    const val = (d && (d.includeTokenInLink ? d.localMcpUrl : d.localMcpBaseUrl)) || '';
    if (val) return { value: val, copyable: true };
    return { value: '(local-only)', copyable: false };
  }
  const url = (d && (d.includeTokenInLink ? d.mcpUrl : d.mcpBaseUrl)) || '';
  if (url) return { value: url, copyable: true };
  if (d && d.noTunnelBoot) {
    return { value: '(tunnel disabled at startup — --no-tunnel)', copyable: false };
  }
  if (d && d.tunnelError && d.tunnelErrorSeverity !== 'warn') {
    return { value: '(tunnel unavailable — see Tunnel & Server)', copyable: false };
  }
  return { value: '(tunnel starting...)', copyable: false };
}

async function setLinkMode(includeToken){
  if (isNewWorkspaceDraft) {
    draftWsIncludeToken = !!includeToken;
    renderMcpDraftState();
    return;
  }
  await saveSetting('includeTokenInLink', !!includeToken);
}

function openTailscaleMissingModal(){
  const ov = document.getElementById('tailscaleMissingOverlay');
  if (ov) ov.style.display = 'flex';
  syncBodyScrollLock();
}

function closeTailscaleMissingModal(){
  const ov = document.getElementById('tailscaleMissingOverlay');
  if (ov) ov.style.display = 'none';
  syncBodyScrollLock();
}

async function setTunnel(mode, opts){
  if (mode === 'funnel' && lastDashboard && lastDashboard.tailscaleInstalled === false) {
    openTailscaleMissingModal();
    return;
  }
  if (isNewWorkspaceDraft) {
    if (['cloudflare', 'funnel', 'none'].includes(mode)) {
      draftWsTunnelMode = mode;
      renderMcpDraftState();
    }
    return;
  }
  const urlEl = document.getElementById('mcpUrl');
  const prevUrlVal = urlEl ? urlEl.value : '';
  if (urlEl) urlEl.value = mode === 'none' ? '(switching to local-only...)' : '(switching tunnel...)';
  const te = document.getElementById('tunError');
  const rb = document.getElementById('tunReconnectBtn');
  if (te) te.textContent = '';
  if (rb) rb.style.display = 'none';
  try {
    const res = await apiFetch('/api/set-tunnel', {
      method: 'POST',
      json: { mode, reconnect: !!(opts && opts.reconnect), workspaceId: selectedWorkspaceId }
    });
    const d = await res.json().catch(() => null);
    if (d && d.code === 'TAILSCALE_NOT_INSTALLED') {
      if (urlEl) urlEl.value = prevUrlVal;
      openTailscaleMissingModal();
      tick();
      return;
    }
  } catch {}
  tick();
}

function restartNote(text){ document.getElementById('restartMsg').textContent = text; }

async function restartServer(mode){
  if (restartPending) return;
  restartPending = true;
  document.getElementById('restartQuickBtn').disabled = true;
  document.getElementById('restartFullBtn').disabled = true;
  restartNote(mode === 'soft' ? 'Restarting (keeping this link)…' : 'Restarting process…');
  try {
    const res = await apiFetch('/api/restart', {
      method: 'POST',
      json: { mode, workspaceId: selectedWorkspaceId }
    });
    const d = await res.json();
    if (!d.success) throw new Error(d.error || 'Restart failed');
    if (mode === 'soft') {
      restartNote('Done — reloading…');
      setTimeout(() => location.reload(), 300);
      return;
    }
    restartNote('Waiting for the new process…');
    await waitForRestart();
  } catch (e) {
    if (mode === 'soft') {
      restartNote('Restart failed: ' + e.message);
      restartPending = false;
      document.getElementById('restartQuickBtn').disabled = false;
      document.getElementById('restartFullBtn').disabled = false;
    } else {
      await waitForRestart();
    }
  }
}

function confirmFullRestart(){
  if (!confirm('Full restart re-reads the server code from disk. The Cloudflare tunnel URL changes, so this dashboard link and your AI connector link may stop working. Continue?')) return;
  restartServer('hard');
}

async function waitForRestart(){
  const note = document.getElementById('restartMsg');
  // Give the old process time to release its port before probing.
  await new Promise(r => setTimeout(r, 2500));
  const started = Date.now();
  while (Date.now() - started < 20000) {
    try {
      // Do NOT use the admin secret here: a full restart rotates it, so the
      // page's cached secret would be rejected by the new process forever.
      const res = await fetch('/', { cache: 'no-store' });
      if (res.ok) {
        note.textContent = 'Back online — reloading…';
        setTimeout(() => location.reload(), 300);
        return;
      }
    } catch (e) {}
    await new Promise(r => setTimeout(r, 700));
  }
  note.textContent = 'Server restarted, but this link may be stale. If the page stops working, open the new dashboard link printed in the launcher/console.';
  restartPending = false;
  document.getElementById('restartQuickBtn').disabled = false;
  document.getElementById('restartFullBtn').disabled = false;
}

async function pickFolder(btn){
  const orig = btn ? btn.innerHTML : '';
  if (btn) { btn.disabled = true; btn.innerHTML = 'Browsing...'; }
  const msgEl = document.getElementById('msg');
  if (msgEl) msgEl.textContent = '';
  const notifyOutsideMcp = (msg, kind) => {
    if (typeof showToast === 'function' && (currentWorkspaceTab !== 'mcp' || kind === 'err' || kind === 'warn')) {
      showToast(msg, kind);
    }
  };
  const hintTimer = setTimeout(() => {
    const hint = 'Dialog open — check your taskbar if you don\'t see it.';
    if (msgEl) msgEl.textContent = hint;
    if (currentWorkspaceTab !== 'mcp' && typeof showToast === 'function') showToast(hint, 'info');
  }, 5000);
  try {
    const res = await apiFetch('/api/pick-folder', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, mode: 'primary' }
    });
    const d = await res.json();
    if (d.success) {
      if (msgEl) msgEl.textContent = '';
      prevFoldersKey = '';
      if (currentWorkspaceTab !== 'mcp' && typeof showToast === 'function') {
        showToast('Workspace folder updated.', 'ok');
      }
    } else if (d.status === 'cancelled') {
      if (msgEl) msgEl.textContent = '';
    } else if (d.status === 'busy') {
      const m = 'Folder picker is already open — check your taskbar.';
      if (msgEl) msgEl.textContent = m;
      notifyOutsideMcp(m, 'warn');
    } else {
      const m = d.error || 'Couldn\'t open folder picker.';
      if (msgEl) msgEl.textContent = m;
      notifyOutsideMcp(m, 'err');
    }
  } catch (e) {
    const m = 'Folder picker failed: ' + (e && e.message ? e.message : 'network error');
    if (msgEl) msgEl.textContent = m;
    notifyOutsideMcp(m, 'err');
  }
  clearTimeout(hintTimer);
  if (btn) { btn.disabled = false; btn.innerHTML = orig; }
  tick();
}

function buildFoldersArray(d){
  if (Array.isArray(d && d.folders)) return d.folders;
  const out = [];
  if (d && d.project) {
    out.push({
      index: 0,
      isPrimary: true,
      name: folderNameOf(d.project),
      path: d.project,
      readOnly: !!d.primaryReadOnly,
      missing: !!d.rootMissing
    });
  }
  const extras = Array.isArray(d && d.extraRoots) ? d.extraRoots : [];
  extras.forEach((r, i) => {
    out.push({
      index: out.length,
      isPrimary: false,
      alias: r.alias || '',
      name: folderNameOf(r.path) || r.alias || ('Folder ' + (i + 1)),
      path: r.path,
      readOnly: !!r.readOnly,
      missing: !!r.missing
    });
  });
  return out;
}

function renderWorkspaceFolders(folders, opts){
  const listEl = document.getElementById('workspaceFoldersList');
  if (!listEl) return;
  const items = Array.isArray(folders) ? folders : [];
  const key = (isNewWorkspaceDraft ? 'draft' : selectedWorkspaceId) + '|' + JSON.stringify(items.map(f => [f.path, f.name, f.alias || '', !!f.isPrimary, !!f.readOnly, !!f.missing]));
  if (!(opts && opts.force) && key === prevFoldersKey) return;
  prevFoldersKey = key;
  if (!items.length) {
    listEl.innerHTML = '<div class="ws-folders-empty muted">No folders added yet. Click <strong>+ Add Folder</strong> below.</div>';
    return;
  }
  const delSvg = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';
  listEl.innerHTML = items.map((f, idx) => {
    const displayName = f.name || folderNameOf(f.path);
    const fullTitle = f.missing ? (f.path + ' (missing on disk)') : f.path;
    const aliasBadge = (!f.isPrimary && f.alias)
      ? '<span class="pill info ws-folder-alias" style="flex-shrink:0;" title="Mounted extra root alias">@' + esc(f.alias) + '</span>'
      : '';
    const roBadge = f.readOnly
      ? '<span class="pill custom ws-folder-ro" style="flex-shrink:0;" title="Read-only folder mount">Read-Only</span>'
      : '';
    return '<div class="ws-folder-item' + (f.missing ? ' is-missing' : '') + '" role="listitem" title="' + esc(fullTitle) + '">' +
      '<span class="ws-folder-name">' + esc(displayName) + '</span>' +
      aliasBadge +
      roBadge +
      (f.missing ? '<span class="pill err" style="flex-shrink:0;">Missing</span>' : '') +
      '<button type="button" class="ws-folder-del" data-folder-idx="' + idx + '" title="Remove ' + esc(displayName) + '" aria-label="Remove ' + esc(displayName) + '">' + delSvg + '</button>' +
      '</div>';
  }).join('');
}

function normalizeFolderKey(p){
  return String(p || '').trim().replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
}

async function addWorkspaceFolder(btn){
  const orig = btn ? btn.innerHTML : '';
  const msgEl = document.getElementById('msg');
  if (btn) { btn.disabled = true; btn.innerHTML = 'Browsing…'; }
  if (msgEl) msgEl.textContent = '';
  const hintTimer = setTimeout(() => {
    if (msgEl) msgEl.textContent = 'Dialog open — check your taskbar if you don\'t see it.';
  }, 5000);
  try {
    const res = await apiFetch('/api/pick-folder', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, mode: 'pick-only' }
    });
    const d = await res.json();
    clearTimeout(hintTimer);
    if (d && d.status === 'cancelled') {
      if (msgEl) msgEl.textContent = '';
      return;
    }
    if (d && d.status === 'busy') {
      if (msgEl) msgEl.textContent = 'Folder picker is already open — check your taskbar.';
      return;
    }
    if (!res.ok || !d.success || !d.path) {
      if (msgEl) msgEl.textContent = (d && d.error) || 'Couldn\'t open folder picker.';
      return;
    }
    const pickedPath = d.path;
    const pickedName = folderNameOf(pickedPath);
    if (isNewWorkspaceDraft) {
      const pickedKey = normalizeFolderKey(pickedPath);
      if (draftWsFolders.some(f => normalizeFolderKey(f.path) === pickedKey)) {
        if (msgEl) msgEl.textContent = 'Folder is already in this workspace.';
        return;
      }
      draftWsFolders.push({ path: pickedPath, name: pickedName, missing: false });
      prevFoldersKey = '';
      renderWorkspaceFolders(draftWsFolders, { force: true });
      return;
    }
    const addRes = await apiFetch('/api/workspaces/folders/add', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, path: pickedPath }
    });
    const addData = await addRes.json();
    if (!addRes.ok || !addData.success) {
      if (msgEl) msgEl.textContent = addData.error || 'Failed to add folder.';
      return;
    }
    if (msgEl) msgEl.textContent = '';
    prevFoldersKey = '';
    prevWorkspacesKey = '';
    if (Array.isArray(addData.folders)) renderWorkspaceFolders(addData.folders, { force: true });
    showToast('Added "' + pickedName + '".', 'ok');
    tick();
  } catch (e) {
    if (msgEl) msgEl.textContent = 'Folder picker failed: ' + e.message;
  } finally {
    clearTimeout(hintTimer);
    if (btn) { btn.disabled = false; btn.innerHTML = orig; }
  }
}

async function removeWorkspaceFolder(idx, btn){
  if (!Number.isInteger(idx) || idx < 0) return;
  if (isNewWorkspaceDraft) {
    if (idx < draftWsFolders.length) {
      draftWsFolders.splice(idx, 1);
      prevFoldersKey = '';
      renderWorkspaceFolders(draftWsFolders, { force: true });
    }
    return;
  }
  const msgEl = document.getElementById('msg');
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/workspaces/folders/remove', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, index: idx }
    });
    const d = await res.json();
    if (!res.ok || !d.success) {
      if (msgEl) msgEl.textContent = d.error || 'Failed to remove folder.';
      showToast('Remove failed: ' + (d.error || 'Unknown error'), 'err');
      return;
    }
    if (msgEl) msgEl.textContent = '';
    prevFoldersKey = '';
    prevWorkspacesKey = '';
    if (Array.isArray(d.folders)) renderWorkspaceFolders(d.folders, { force: true });
    showToast('Removed folder from workspace.', 'ok');
    tick();
  } catch (e) {
    showToast('Remove failed: ' + e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}
