const WORKSPACE_NAME_MAX_LEN = 40;

function computeDashboardTitle(d, loc){
  let label = '';
  if (d && d.workspaceName) label = String(d.workspaceName);
  else if (d && d.project) label = folderNameOf(d.project);
  const port = (d && d.localPort) ? String(d.localPort) : (loc && loc.port ? String(loc.port) : '');
  if (label) return 'Easy MCP · ' + label + (port ? ' [' + port + ']' : '');
  return 'Easy MCP' + (port ? ' [' + port + ']' : '');
}

function computeViewDocumentTitle(d, loc){
  const port = (d && d.localPort) ? String(d.localPort) : (loc && loc.port ? String(loc.port) : '');
  const portSuffix = port ? ' [' + port + ']' : '';
  if (currentView === 'landing') return 'Easy MCP' + portSuffix;
  if (isNewWorkspaceDraft) {
    const name = String(draftWsName || '').trim();
    return 'Easy MCP · ' + (name ? ('New: ' + name) : 'New Workspace') + portSuffix;
  }
  return computeDashboardTitle(d, loc);
}

function syncUrlParams(wsId, tab, opts){
  if (typeof window === 'undefined' || !window.history || typeof window.history.replaceState !== 'function') return;
  try {
    const u = new URL(window.location.href);
    if (isNewWorkspaceDraft) {
      u.searchParams.delete('ws');
      u.searchParams.delete('tab');
      u.searchParams.set('draft', 'new');
    } else if (wsId) {
      u.searchParams.delete('draft');
      u.searchParams.set('ws', wsId);
      if (tab && VALID_WORKSPACE_TABS.has(tab)) u.searchParams.set('tab', tab);
      else u.searchParams.delete('tab');
    } else {
      u.searchParams.delete('draft');
      u.searchParams.delete('ws');
      u.searchParams.delete('tab');
    }
    const nextUrl = u.pathname + u.search + u.hash;
    const curUrl = window.location.pathname + window.location.search + window.location.hash;
    const stateObj = { view: isNewWorkspaceDraft ? 'draft' : currentView, wsId: wsId || '', tab: tab || '' };
    if (opts && opts.push && typeof window.history.pushState === 'function' && nextUrl !== curUrl) {
      window.history.pushState(stateObj, '', nextUrl);
    } else {
      window.history.replaceState(stateObj, '', nextUrl);
    }
  } catch (e) {}
}

function persistSelectedWorkspace(wsId, opts){
  selectedWorkspaceId = wsId || 'default';
  if (typeof window === 'undefined') return;
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.setItem('easyMcpWorkspaceId', selectedWorkspaceId);
  } catch (e) {}
  if (currentView === 'workspace' && !isNewWorkspaceDraft && !(opts && opts.skipUrl)) {
    syncUrlParams(selectedWorkspaceId, currentWorkspaceTab);
  }
}

function applyViewStateToDom(){
  if (typeof document === 'undefined' || !document.body) return;
  document.body.dataset.view = currentView;
  document.body.classList.toggle('tab-profiles', currentView === 'workspace' && currentWorkspaceTab === 'profiles');
  const landingEl = document.getElementById('landingView');
  const wsEl = document.getElementById('workspaceView');
  if (landingEl) landingEl.setAttribute('aria-hidden', currentView === 'landing' ? 'false' : 'true');
  if (wsEl) wsEl.setAttribute('aria-hidden', currentView === 'workspace' ? 'false' : 'true');

  const tabMap = [
    ['mcp', 'navMcp', 'pageMcp'],
    ['tool-calls', 'navToolCalls', 'pageToolCalls'],
    ['security', 'navSecurity', 'pageSecurity'],
    ['profiles', 'navProfiles', 'pageProfiles']
  ];
  for (const [key, navId, pageId] of tabMap) {
    const active = currentWorkspaceTab === key;
    const locked = isNewWorkspaceDraft && key !== 'mcp';
    const navBtn = document.getElementById(navId);
    if (navBtn) {
      navBtn.classList.toggle('active', active);
      navBtn.setAttribute('aria-selected', active ? 'true' : 'false');
      navBtn.disabled = locked;
      navBtn.title = locked ? 'Create this workspace first to access this section' : '';
    }
    const pageEl = document.getElementById(pageId);
    if (pageEl) {
      pageEl.classList.toggle('is-active', active);
      pageEl.hidden = !active;
    }
  }
  if (currentView === 'workspace' && currentWorkspaceTab === 'tool-calls' && typeof jobsPendingScrollToBottom !== 'undefined' && jobsPendingScrollToBottom) {
    jobsPendingScrollToBottom = false;
    if (typeof scrollJobsCardToBottom === 'function') {
      scrollJobsCardToBottom();
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => scrollJobsCardToBottom());
      }
    }
  }
  renderMcpDraftState();
  if (!isOverlayVisible('oauthApprovalOverlay')) {
    const nextTitle = computeViewDocumentTitle(lastDashboard, typeof window !== 'undefined' ? window.location : null);
    if (document.title !== nextTitle) document.title = nextTitle;
  }
}

function renderMcpDraftState(){
  if (typeof document === 'undefined') return;
  const draftBanner = document.getElementById('newWsDraftBanner');
  const epCard = document.getElementById('mcpEndpointCard');
  const cfProtoRow = document.getElementById('cfProtoRow');
  const serverDiv = document.getElementById('mcpServerDivider');
  const serverRow = document.getElementById('mcpServerControlsRow');
  const draftFoot = document.getElementById('newWsDraftFoot');

  if (draftBanner) draftBanner.style.display = isNewWorkspaceDraft ? 'flex' : 'none';
  if (epCard) epCard.style.display = isNewWorkspaceDraft ? 'none' : '';
  if (cfProtoRow) cfProtoRow.style.display = isNewWorkspaceDraft ? 'none' : '';
  if (serverDiv) serverDiv.style.display = isNewWorkspaceDraft ? 'none' : '';
  if (serverRow) serverRow.style.display = isNewWorkspaceDraft ? 'none' : 'flex';
  if (draftFoot) draftFoot.style.display = isNewWorkspaceDraft ? 'flex' : 'none';

  if (isNewWorkspaceDraft) {
    if (typeof cancelInlineWorkspaceRename === 'function') cancelInlineWorkspaceRename();
    const warnIds = ['missingRootWarn', 'jailWarn', 'secretsWarn', 'navMcpWarnDot'];
    for (const wid of warnIds) {
      const el = document.getElementById(wid);
      if (el) el.style.display = 'none';
    }
    setShellWarnVisible(false);
    const pill = document.getElementById('topbarWsBadge');
    if (pill) {
      pill.classList.remove('is-editable', 'is-editing');
      pill.title = '';
    }
    const statusLine = document.getElementById('statusLine');
    if (statusLine && !serverDisconnected) {
      statusLine.textContent = draftWsName.trim() ? ('NEW · ' + draftWsName.trim()) : 'NEW WORKSPACE';
      statusLine.title = '';
    }
    const flagsEl = document.getElementById('wsStatusFlags');
    if (flagsEl) {
      flagsEl.innerHTML = '';
      flagsEl.style.display = 'none';
    }
    const nameInp = document.getElementById('newWsName');
    if (nameInp && document.activeElement !== nameInp) nameInp.value = draftWsName;
    const lmUrl = document.getElementById('linkModeUrlOnly');
    const lmTok = document.getElementById('linkModeWithToken');
    if (lmUrl && lmTok) {
      lmUrl.classList.toggle('active', !draftWsIncludeToken);
      lmTok.classList.toggle('active', !!draftWsIncludeToken);
    }
    const tc = document.getElementById('tunCloudflare');
    const tf = document.getElementById('tunFunnel');
    const tn = document.getElementById('tunNone');
    if (tc) tc.classList.toggle('active', draftWsTunnelMode === 'cloudflare');
    if (tf) tf.classList.toggle('active', draftWsTunnelMode === 'funnel');
    if (tn) tn.classList.toggle('active', draftWsTunnelMode === 'none');
    const te = document.getElementById('tunError');
    if (te) te.textContent = '';
    const rb = document.getElementById('tunReconnectBtn');
    if (rb) rb.style.display = 'none';
    if (typeof renderWorkspaceFolders === 'function') {
      renderWorkspaceFolders(draftWsFolders, { force: true });
    }
  }
}

function syncDraftWsName(val){
  if (!isNewWorkspaceDraft) return;
  draftWsName = String(val || '');
  const statusLine = document.getElementById('statusLine');
  if (statusLine && !serverDisconnected) statusLine.textContent = draftWsName.trim() ? ('NEW · ' + draftWsName.trim()) : 'NEW WORKSPACE';
  if (!isOverlayVisible('oauthApprovalOverlay')) {
    const nextTitle = computeViewDocumentTitle(lastDashboard, typeof window !== 'undefined' ? window.location : null);
    if (document.title !== nextTitle) document.title = nextTitle;
  }
}

function showLandingView(opts){
  if (!(opts && opts.force) && typeof confirmDiscardUnsavedProfile === 'function' && !confirmDiscardUnsavedProfile()) {
    return;
  }
  if (opts && opts.force && typeof discardUnsavedProfileChanges === 'function' && typeof isProfileEditorDirty === 'function' && isProfileEditorDirty()) {
    discardUnsavedProfileChanges({ skipRender: true });
  }
  if (typeof cancelInlineWorkspaceRename === 'function') cancelInlineWorkspaceRename();
  if (typeof closeAllWorkspaceOverlays === 'function') closeAllWorkspaceOverlays();
  isNewWorkspaceDraft = false;
  currentView = 'landing';
  if (!(opts && opts.skipHistory)) {
    syncUrlParams('', '', { push: true });
  }
  applyViewStateToDom();
  if (typeof prevWorkspacesKey !== 'undefined') prevWorkspacesKey = '';
  if (typeof lastDashboard !== 'undefined' && lastDashboard) {
    renderLandingWorkspaces(lastDashboard);
  }
}

function openNewWorkspaceDashboard(opts){
  if (typeof closeAllWorkspaceOverlays === 'function') closeAllWorkspaceOverlays();
  isNewWorkspaceDraft = true;
  draftWsName = '';
  draftWsFolders = [];
  const activeTuns = (typeof lastDashboard !== 'undefined' && lastDashboard && Array.isArray(lastDashboard.activeTunnels)) ? lastDashboard.activeTunnels : [];
  const serverTunMode = (typeof lastDashboard !== 'undefined' && lastDashboard && lastDashboard.tunnelMode) ? lastDashboard.tunnelMode : '';
  if (activeTuns.length === 0 && serverTunMode === 'none') {
    draftWsTunnelMode = 'none';
  } else if (activeTuns.includes('funnel') && !activeTuns.includes('cloudflare')) {
    draftWsTunnelMode = 'funnel';
  } else {
    draftWsTunnelMode = 'cloudflare';
  }
  draftWsIncludeToken = false;
  currentView = 'workspace';
  currentWorkspaceTab = 'mcp';
  const msgEl = document.getElementById('newWsFormMsg');
  if (msgEl) msgEl.textContent = '';
  const folderMsg = document.getElementById('msg');
  if (folderMsg) folderMsg.textContent = '';
  if (!(opts && opts.skipHistory)) {
    syncUrlParams('', '', { push: true });
  }
  applyViewStateToDom();
  if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }
  const nameInp = document.getElementById('newWsName');
  if (nameInp) setTimeout(() => nameInp.focus(), 140);
}

function cancelNewWorkspaceDraft(){
  isNewWorkspaceDraft = false;
  draftWsName = '';
  draftWsFolders = [];
  showLandingView({ force: true });
}

function deriveClientUniqueAlias(folderName, usedAliases){
  const reserved = new Set(['default', 'primary']);
  let base = sanitizeMountAlias(folderName);
  if (!base || reserved.has(base)) base = 'folder';
  if (!usedAliases.has(base) && !reserved.has(base)) {
    usedAliases.add(base);
    return base;
  }
  for (let n = 2; n < 1000; n++) {
    const suffix = '-' + n;
    const cand = base.slice(0, Math.max(1, 32 - suffix.length)).replace(/[-_]+$/, '') + suffix;
    if (!usedAliases.has(cand) && !reserved.has(cand)) {
      usedAliases.add(cand);
      return cand;
    }
  }
  const fallback = 'folder-' + Math.random().toString(36).slice(2, 7);
  usedAliases.add(fallback);
  return fallback;
}

async function submitNewWorkspaceDraft(btn){
  const submitBtn = btn || document.getElementById('createWsSubmitBtn');
  if (draftSubmitInFlight || (submitBtn && submitBtn.disabled)) return;
  const nameInp = document.getElementById('newWsName');
  const msgEl = document.getElementById('newWsFormMsg');
  const name = (nameInp ? nameInp.value : draftWsName).trim();
  if (!name) {
    if (msgEl) msgEl.textContent = 'Workspace name is required.';
    if (nameInp) nameInp.focus();
    return;
  }
  const primaryPath = draftWsFolders.length > 0 ? draftWsFolders[0].path : '';
  const usedAliases = new Set();
  const extraRoots = draftWsFolders.slice(1).map(f => ({
    alias: deriveClientUniqueAlias(f.name || folderNameOf(f.path), usedAliases),
    path: f.path,
    readOnly: false
  }));
  draftSubmitInFlight = true;
  const orig = submitBtn ? submitBtn.innerHTML : '';
  if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Creating…'; }
  if (msgEl) msgEl.textContent = '';
  try {
    const res = await apiFetch('/api/workspaces/create', {
      method: 'POST',
      json: {
        name,
        path: primaryPath,
        extraRoots,
        tunnelMode: draftWsTunnelMode,
        includeTokenInLink: !!draftWsIncludeToken
      }
    });
    const d = await res.json();
    if (!res.ok || !d.success) {
      if (msgEl) msgEl.textContent = d.error || 'Failed to create workspace.';
      return;
    }
    if (d.tunnelWarning && typeof showToast === 'function') {
      showToast('Workspace created, tunnel notice: ' + d.tunnelWarning, 'warn');
    } else if (typeof showToast === 'function') {
      showToast('Workspace "' + name + '" ready.', 'ok');
    }
    const newId = (d.workspace && d.workspace.id) || 'default';
    isNewWorkspaceDraft = false;
    draftWsName = '';
    draftWsFolders = [];
    if (typeof prevWorkspacesKey !== 'undefined') prevWorkspacesKey = '';
    if (typeof prevFoldersKey !== 'undefined') prevFoldersKey = '';
    enterWorkspaceView(newId, 'mcp', { force: true });
  } catch (e) {
    if (msgEl) msgEl.textContent = 'Error: ' + e.message;
  } finally {
    draftSubmitInFlight = false;
    if (submitBtn) { submitBtn.disabled = false; submitBtn.innerHTML = orig; }
  }
}

function enterWorkspaceView(wsId, tab, opts){
  if (!(opts && opts.force) && typeof confirmDiscardUnsavedProfile === 'function' && !confirmDiscardUnsavedProfile()) {
    return;
  }
  if (opts && opts.force && typeof discardUnsavedProfileChanges === 'function' && typeof isProfileEditorDirty === 'function' && isProfileEditorDirty()) {
    discardUnsavedProfileChanges({ skipRender: true });
  }
  if (typeof closeAllWorkspaceOverlays === 'function') closeAllWorkspaceOverlays();
  isNewWorkspaceDraft = false;
  const nextId = String(wsId || 'default').trim() || 'default';
  const nextTab = VALID_WORKSPACE_TABS.has(tab) ? tab : 'mcp';
  const wsChanged = nextId !== selectedWorkspaceId;
  selectedWorkspaceId = nextId;
  currentView = 'workspace';
  currentWorkspaceTab = nextTab;
  persistSelectedWorkspace(nextId, { skipUrl: true });
  if (!(opts && opts.skipHistory)) {
    syncUrlParams(nextId, nextTab, { push: true });
  }
  if (wsChanged && typeof resetTransientWorkspaceState === 'function') {
    resetTransientWorkspaceState();
  }
  applyViewStateToDom();
  if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }
  if (typeof tick === 'function') tick();
  if (nextTab === 'profiles') {
    if (typeof prevProfilesDrawerKey !== 'undefined') prevProfilesDrawerKey = '';
    if (!wsChanged && typeof lastDashboard !== 'undefined' && lastDashboard) {
      if (typeof renderProfilesDrawer === 'function') renderProfilesDrawer(lastDashboard, { force: true });
      if (typeof ensureActiveProfileLoadedInEditor === 'function') ensureActiveProfileLoadedInEditor(lastDashboard);
    }
    if (typeof refreshProfilesMetaFromApi === 'function') refreshProfilesMetaFromApi();
  }
}

function setWorkspaceTab(tab, opts){
  if (!VALID_WORKSPACE_TABS.has(tab)) return;
  if (isNewWorkspaceDraft && tab !== 'mcp') return;
  if (tab !== currentWorkspaceTab && !(opts && opts.force) && typeof confirmDiscardUnsavedProfile === 'function' && !confirmDiscardUnsavedProfile()) {
    return;
  }
  currentWorkspaceTab = tab;
  if (currentView === 'workspace' && !isNewWorkspaceDraft && !(opts && opts.skipHistory)) {
    syncUrlParams(selectedWorkspaceId, tab, { push: true });
  }
  applyViewStateToDom();
  if (tab === 'profiles') {
    if (typeof prevProfilesDrawerKey !== 'undefined') prevProfilesDrawerKey = '';
    if (typeof lastDashboard !== 'undefined' && lastDashboard) {
      if (typeof renderProfilesDrawer === 'function') renderProfilesDrawer(lastDashboard, { force: true });
      if (typeof ensureActiveProfileLoadedInEditor === 'function') ensureActiveProfileLoadedInEditor(lastDashboard);
    }
    if (typeof syncProfileSelectorMarquees === 'function') syncProfileSelectorMarquees();
    if (typeof refreshProfilesMetaFromApi === 'function') refreshProfilesMetaFromApi();
  }
  if (typeof syncScrollFades === 'function') {
    setTimeout(() => {
      syncScrollFades();
      if (typeof syncProfileScrollBlurs === 'function') syncProfileScrollBlurs();
      if (tab === 'profiles' && typeof syncProfileSelectorMarquees === 'function') syncProfileSelectorMarquees();
    }, 40);
  }
}

function formatReleaseNotesInline(raw){
  let s = esc(raw);
  s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/\[([^\]]+)\]\((https:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  return s;
}

function renderReleaseNotesMarkdown(md){
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let inList = false;
  const closeList = () => { if (inList) { out.push('</ul>'); inList = false; } };
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      closeList();
      continue;
    }
    const h3 = line.match(/^###\s+(.+)$/);
    if (h3) { closeList(); out.push('<h3>' + formatReleaseNotesInline(h3[1]) + '</h3>'); continue; }
    const h2 = line.match(/^##\s+(.+)$/);
    if (h2) { closeList(); out.push('<h2>' + formatReleaseNotesInline(h2[1]) + '</h2>'); continue; }
    const h1 = line.match(/^#\s+(.+)$/);
    if (h1) { closeList(); out.push('<h1>' + formatReleaseNotesInline(h1[1]) + '</h1>'); continue; }
    const li = line.match(/^[-*]\s+(.+)$/);
    if (li) {
      if (!inList) { out.push('<ul>'); inList = true; }
      out.push('<li>' + formatReleaseNotesInline(li[1]) + '</li>');
      continue;
    }
    closeList();
    out.push('<p>' + formatReleaseNotesInline(line) + '</p>');
  }
  closeList();
  return out.join('');
}

async function openReleaseNotesModal(){
  const ov = document.getElementById('releaseNotesOverlay');
  const titleEl = document.getElementById('releaseNotesTitle');
  const bodyEl = document.getElementById('releaseNotesBody');
  const ghLink = document.getElementById('releaseNotesGithubLink');
  if (!ov) return;
  ov.style.display = 'flex';
  syncBodyScrollLock();
  if (releaseNotesCache) {
    if (titleEl && releaseNotesCache.version) titleEl.textContent = 'New in v' + releaseNotesCache.version;
    if (ghLink && releaseNotesCache.releaseUrl) ghLink.href = releaseNotesCache.releaseUrl;
    if (bodyEl) bodyEl.innerHTML = renderReleaseNotesMarkdown(releaseNotesCache.markdown);
    return;
  }
  if (bodyEl) bodyEl.innerHTML = '<div class="muted" style="font-size:12.5px;">Loading release notes…</div>';
  try {
    const res = await apiFetch('/api/release-notes');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const d = await res.json();
    releaseNotesCache = d;
    if (titleEl && d.version) titleEl.textContent = 'New in v' + d.version;
    if (ghLink && d.releaseUrl) ghLink.href = d.releaseUrl;
    if (bodyEl) bodyEl.innerHTML = renderReleaseNotesMarkdown(d.markdown || '');
  } catch (e) {
    if (bodyEl) bodyEl.innerHTML = '<div class="muted" style="font-size:12.5px;">Could not load release notes (' + esc(e.message) + ').</div>';
  }
}

function closeReleaseNotesModal(){
  const ov = document.getElementById('releaseNotesOverlay');
  if (ov) ov.style.display = 'none';
  syncBodyScrollLock();
}

function renderLandingWorkspaces(d){
  const listEl = document.getElementById('landingWorkspaceList');
  if (!listEl) return;
  const list = Array.isArray(d && d.workspaces) && d.workspaces.length ? d.workspaces : [{
    id: (d && d.workspaceId) || 'default',
    name: (d && d.workspaceName) || 'Default',
    isDefault: !d || d.isDefaultWorkspace !== false,
    primaryRoot: (d && d.project) || '',
    rootMissing: !!(d && d.rootMissing),
    extraRootsCount: Array.isArray(d && d.extraRoots) ? d.extraRoots.length : 0,
    foldersCount: ((d && d.project) ? 1 : 0) + (Array.isArray(d && d.extraRoots) ? d.extraRoots.length : 0),
    tunnelMode: (d && (d.workspaceTunnelMode || d.tunnelMode)) || 'none',
    tunnelExposed: !!(d && d.tunnelExposed),
    inFlightCalls: Array.isArray(d && d.inFlightCalls) ? d.inFlightCalls.length : 0,
    pendingOAuthCount: Array.isArray(d && d.pendingOAuthRequests) ? d.pendingOAuthRequests.length : 0
  }];
  const cntEl = document.getElementById('landingWsCount');
  if (cntEl) cntEl.textContent = list.length + (list.length === 1 ? ' workspace' : ' workspaces');

  const key = JSON.stringify(list.map(w => [
    w.id, w.name, !!w.rootMissing,
    Number.isFinite(w.foldersCount) ? w.foldersCount : ((w.primaryRoot ? 1 : 0) + (Number(w.extraRootsCount) || 0)),
    w.tunnelMode || 'none', !!w.tunnelExposed, w.inFlightCalls || 0, w.pendingOAuthCount || 0
  ]));
  if (key !== prevWorkspacesKey) {
    prevWorkspacesKey = key;
    const delSvg = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';
    listEl.innerHTML = list.map(ws => {
      const displayName = ws.name || ws.id;
      const fCount = Number.isFinite(ws.foldersCount)
        ? ws.foldersCount
        : ((ws.primaryRoot ? 1 : 0) + (Number(ws.extraRootsCount) || 0));
      const oauthCnt = Number(ws.pendingOAuthCount) || 0;
      const liveCnt = Number(ws.inFlightCalls) || 0;
      const subText = fCount === 0
        ? 'No folders'
        : (fCount === 1 ? '1 folder' : (fCount + ' folders'));

      const tunMode = ws.tunnelMode || 'none';
      let tunTag = '<span class="landing-ws-tag">Local</span>';
      if (tunMode === 'cloudflare' || tunMode === 'funnel') {
        const lbl = tunMode === 'funnel' ? 'Tailscale' : 'Cloudflare';
        const cls = ws.tunnelExposed ? 'landing-ws-tag is-exposed' : 'landing-ws-tag is-paused';
        tunTag = '<span class="' + cls + '">' + lbl + '</span>';
      }

      const mainBtn = '<button type="button" class="landing-ws-btn" data-ws-id="' + esc(ws.id) + '" title="' + esc(displayName + ' · ' + subText) + '">' +
        '<div class="landing-ws-main">' +
          '<div class="landing-ws-name-row">' +
            (liveCnt > 0 ? '<span class="ws-tab-live-dot" title="' + liveCnt + ' call(s) running"></span>' : '') +
            (ws.rootMissing ? '<span class="ws-tab-missing" title="Folder missing">⚠</span>' : '') +
            '<span class="landing-ws-name">' + esc(displayName) + '</span>' +
          '</div>' +
          '<div class="landing-ws-sub">' + esc(subText) + '</div>' +
        '</div>' +
        '<div class="landing-ws-meta">' +
          (oauthCnt > 0 ? '<span class="ws-tab-oauth-badge" title="' + oauthCnt + ' pending OAuth approval(s)">' + oauthCnt + '</span>' : '') +
          tunTag +
          '<svg class="landing-ws-arrow" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>' +
        '</div>' +
      '</button>';
      const delBtnHtml = ws.isDefault
        ? ''
        : '<button type="button" class="landing-ws-del" data-ws-delete="' + esc(ws.id) + '" title="Delete ' + esc(displayName) + '" aria-label="Delete ' + esc(displayName) + '">' + delSvg + '</button>';
      return '<div class="landing-ws-row" role="listitem">' + mainBtn + delBtnHtml + '</div>';
    }).join('');
  }
}

function startInlineWorkspaceRename(){
  if (serverDisconnected || isNewWorkspaceDraft || !lastDashboard || lastDashboard.isDefaultWorkspace) return;
  if (isRenamingWorkspace || wsRenameInFlight) return;
  const pill = document.getElementById('topbarWsBadge');
  const labelEl = document.getElementById('statusLine');
  const inp = document.getElementById('wsNameInput');
  if (!labelEl || !inp) return;
  isRenamingWorkspace = true;
  if (pill) pill.classList.add('is-editing');
  labelEl.style.display = 'none';
  inp.value = String(lastDashboard.workspaceName || '').slice(0, WORKSPACE_NAME_MAX_LEN);
  inp.style.display = 'inline-block';
  if (typeof inp.focus === 'function') inp.focus();
  if (typeof inp.select === 'function') inp.select();
}

function cancelInlineWorkspaceRename(){
  isRenamingWorkspace = false;
  const pill = document.getElementById('topbarWsBadge');
  const labelEl = document.getElementById('statusLine');
  const inp = document.getElementById('wsNameInput');
  if (pill) pill.classList.remove('is-editing');
  if (inp) inp.style.display = 'none';
  if (labelEl) labelEl.style.display = '';
}

function handleInlineWorkspaceRenameKey(e){
  if (!e) return;
  if (e.key === 'Escape') {
    if (typeof e.preventDefault === 'function') e.preventDefault();
    if (typeof e.stopPropagation === 'function') e.stopPropagation();
    cancelInlineWorkspaceRename();
  } else if (e.key === 'Enter') {
    if (typeof e.preventDefault === 'function') e.preventDefault();
    commitInlineWorkspaceRename();
  }
}

async function commitInlineWorkspaceRename(){
  if (!isRenamingWorkspace || wsRenameInFlight) return;
  const inp = document.getElementById('wsNameInput');
  const rawName = (inp ? inp.value : '').trim();
  const currentName = (lastDashboard && lastDashboard.workspaceName) ? String(lastDashboard.workspaceName).trim() : '';
  if (!rawName || rawName === currentName) {
    cancelInlineWorkspaceRename();
    return;
  }
  if (rawName.length > WORKSPACE_NAME_MAX_LEN) {
    if (typeof showToast === 'function') showToast('Workspace name must be at most ' + WORKSPACE_NAME_MAX_LEN + ' characters.', 'err');
    if (inp && typeof inp.focus === 'function') inp.focus();
    return;
  }
  wsRenameInFlight = true;
  if (inp) inp.disabled = true;
  try {
    const res = await apiFetch('/api/workspaces/rename', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, name: rawName }
    });
    const d = await res.json();
    if (!res.ok || !d.success) {
      if (typeof showToast === 'function') showToast(d.error || 'Failed to rename workspace.', 'err');
      cancelInlineWorkspaceRename();
      return;
    }
    if (lastDashboard) lastDashboard.workspaceName = rawName;
    const labelEl = document.getElementById('statusLine');
    if (labelEl) labelEl.textContent = rawName;
    cancelInlineWorkspaceRename();
    prevWorkspacesKey = '';
    if (typeof showToast === 'function') showToast('Renamed workspace to "' + rawName + '".', 'ok');
    tick();
  } catch (e) {
    if (typeof showToast === 'function') showToast('Error: ' + e.message, 'err');
    cancelInlineWorkspaceRename();
  } finally {
    wsRenameInFlight = false;
    if (inp) inp.disabled = false;
  }
}

function openDeleteOrResetWorkspaceModal(wsId){
  const targetId = String(wsId || '').trim();
  if (!targetId || targetId === 'default') return;
  const wsList = (lastDashboard && Array.isArray(lastDashboard.workspaces)) ? lastDashboard.workspaces : [];
  const match = wsList.find(w => w.id === targetId);
  if (match && match.isDefault) return;
  if (currentView !== 'landing') {
    if (typeof showToast === 'function') showToast('Workspaces can only be deleted from the landing page.', 'warn');
    return;
  }
  const wsName = (match && match.name)
    || ((lastDashboard && lastDashboard.workspaceId === targetId && lastDashboard.workspaceName) ? lastDashboard.workspaceName : targetId);

  pendingWorkspaceDangerAction = { workspaceId: targetId, mode: 'delete', name: wsName };
  const titleEl = document.getElementById('deleteWsModalTitle');
  const metaEl = document.getElementById('deleteWsTargetMeta');
  const warnEl = document.getElementById('deleteWsModalWarn');
  const msgEl = document.getElementById('deleteWsModalMsg');
  const confirmBtn = document.getElementById('deleteWsConfirmBtn');
  if (titleEl) titleEl.textContent = 'Delete Workspace?';
  if (metaEl) {
    metaEl.innerHTML = 'You are about to permanently delete <strong>' + esc(wsName) + '</strong> (<code>' + esc(targetId) + '</code>).';
  }
  if (warnEl) {
    warnEl.innerHTML = '<strong>Warning:</strong> This workspace\'s MCP endpoint token, approved OAuth clients, active sessions, running jobs/REPLs, and workspace presets will be permanently removed. <strong>Your project files on disk will NOT be deleted.</strong>';
  }
  if (msgEl) msgEl.textContent = '';
  if (confirmBtn) {
    confirmBtn.disabled = false;
    confirmBtn.textContent = 'Delete Workspace';
  }
  const ov = document.getElementById('deleteWorkspaceOverlay');
  if (ov) ov.style.display = 'flex';
  syncBodyScrollLock();
}

function closeDeleteWorkspaceModal(){
  pendingWorkspaceDangerAction = null;
  const ov = document.getElementById('deleteWorkspaceOverlay');
  if (ov) ov.style.display = 'none';
  syncBodyScrollLock();
}

async function confirmDeleteOrResetWorkspace(btn){
  if (!pendingWorkspaceDangerAction) return;
  const { workspaceId, name } = pendingWorkspaceDangerAction;
  const msgEl = document.getElementById('deleteWsModalMsg');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Deleting…';
  }
  if (msgEl) msgEl.textContent = '';
  try {
    const res = await apiFetch('/api/workspaces/delete', {
      method: 'POST',
      json: { workspaceId }
    });
    const d = await res.json();
    if (!res.ok || !d.success) {
      if (msgEl) msgEl.textContent = d.error || 'Failed to delete workspace.';
      return;
    }
    closeDeleteWorkspaceModal();
    prevWorkspacesKey = '';
    prevFoldersKey = '';
    prevPresetsKey = '';
    showToast('Deleted workspace "' + name + '".', 'ok');
    if (selectedWorkspaceId === workspaceId) {
      selectedWorkspaceId = 'default';
      resetTransientWorkspaceState();
      showLandingView({ force: true });
    }
    tick();
  } catch (e) {
    if (msgEl) msgEl.textContent = 'Error: ' + e.message;
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Delete Workspace';
    }
  }
}
