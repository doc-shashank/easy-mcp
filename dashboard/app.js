const ADMIN = (typeof document !== 'undefined' && document.querySelector('meta[name="easy-mcp-admin"]')?.content) || '';

function esc(s){ return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

const TOOL_ICON_CAT = {
  read_file: 'read', read_files: 'read', file_outline: 'read', list_directory: 'read',
  search_files: 'read', find_files: 'read', get_file_info: 'read',
  project_summary: 'read',
  write_file: 'write', write_files: 'write', edit_file: 'write', edit_files: 'write', delete_file: 'write',
  move_file: 'write', create_directory: 'write', set_project: 'write',
  execute_command: 'shell', background_job: 'shell', run_preset: 'shell',
  dotnet_build: 'csharp', dotnet_test: 'csharp', dotnet_format: 'csharp', dotnet_project: 'csharp',
  cargo_check: 'rust', cargo_build: 'rust', cargo_test: 'rust', cargo_lint: 'rust',
  node_script: 'node', node_test: 'node', node_typecheck: 'node',
  python_test: 'python', python_lint: 'python', python_typecheck: 'python',
  available_paths: 'cli', execute: 'cli',
  git: 'git',
  fetch_url: 'web',
  batch: 'workflow',
  batch_read: 'workflow',
  batch_search: 'workflow'
};

const TOOL_ICONS = {
  read_file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>',
  read_files: '<path d="M15 2H9a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V6z"/><path d="M5 8H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-1"/><line x1="11" y1="10" x2="15" y2="10"/>',
  file_outline: '<path d="M21 12h-8"/><path d="M21 6H8"/><path d="M21 18h-8"/><path d="M3 6v4c0 1.1.9 2 2 2h3"/><path d="M3 10v6c0 1.1.9 2 2 2h3"/>',
  list_directory: '<path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/>',
  search_files: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><circle cx="11.5" cy="14.5" r="2.5"/><path d="M13.3 16.3 15 18"/>',
  find_files: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/><circle cx="12" cy="13" r="2.5"/><path d="m13.8 14.8 1.7 1.7"/>',
  get_file_info: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>',
  project_summary: '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/>',
  write_file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="18" x2="12" y2="12"/><line x1="9" y1="15" x2="15" y2="15"/>',
  write_files: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
  edit_file: '<path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/>',
  edit_files: '<path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z"/><path d="M15 5l3 3"/>',
  delete_file: '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/>',
  move_file: '<polyline points="17 2 21 6 17 10"/><path d="M3 6h18"/><polyline points="7 22 3 18 7 14"/><path d="M21 18H3"/>',
  create_directory: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><line x1="12" y1="11" x2="12" y2="17"/><line x1="9" y1="14" x2="15" y2="14"/>',
  set_project: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><polyline points="9 14 12 11 15 14"/><line x1="12" y1="11" x2="12" y2="17"/>',
  execute_command: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>',
  background_job: '<polygon points="6 3 20 12 6 21 6 3"/>',
  run_preset: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
  git: '<line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
  fetch_url: '<circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>',
  dotnet_build: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  dotnet_test: '<path d="M9 3h6"/><path d="M10 3v5.4a2 2 0 0 1-.4 1.2L5 16a3 3 0 0 0 2.4 4.8h9.2A3 3 0 0 0 19 16l-4.6-6.4a2 2 0 0 1-.4-1.2V3"/><path d="M8.5 14h7"/>',
  dotnet_format: '<line x1="4" y1="6" x2="20" y2="6"/><line x1="8" y1="12" x2="20" y2="12"/><line x1="6" y1="18" x2="20" y2="18"/>',
  dotnet_project: '<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/>',
  cargo_check: '<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',
  cargo_build: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  cargo_test: '<path d="M9 3h6"/><path d="M10 3v5.4a2 2 0 0 1-.4 1.2L5 16a3 3 0 0 0 2.4 4.8h9.2A3 3 0 0 0 19 16l-4.6-6.4a2 2 0 0 1-.4-1.2V3"/><path d="M8.5 14h7"/>',
  cargo_lint: '<path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  node_script: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
  node_test: '<path d="M9 3h6"/><path d="M10 3v5.4a2 2 0 0 1-.4 1.2L5 16a3 3 0 0 0 2.4 4.8h9.2A3 3 0 0 0 19 16l-4.6-6.4a2 2 0 0 1-.4-1.2V3"/><path d="M8.5 14h7"/>',
  node_typecheck: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>',
  python_test: '<path d="M9 3h6"/><path d="M10 3v5.4a2 2 0 0 1-.4 1.2L5 16a3 3 0 0 0 2.4 4.8h9.2A3 3 0 0 0 19 16l-4.6-6.4a2 2 0 0 1-.4-1.2V3"/><path d="M8.5 14h7"/>',
  python_lint: '<line x1="4" y1="6" x2="20" y2="6"/><line x1="8" y1="12" x2="20" y2="12"/><line x1="6" y1="18" x2="20" y2="18"/>',
  python_typecheck: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/>',
  available_paths: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><polyline points="8 13 10.5 15.5 8 18"/><line x1="13" y1="18" x2="16.5" y2="18"/>',
  execute: '<rect x="2" y="4" width="20" height="16" rx="2"/><polyline points="7 9 10 12 7 15"/><line x1="12" y1="15" x2="17" y2="15"/>',
  batch: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><path d="M10 6.5h4"/><path d="M17.5 10v4"/><path d="M6.5 10v7.5H14"/>',
  batch_read: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><path d="M10 6.5h4"/><path d="M17.5 10v4"/><path d="M6.5 10v7.5H14"/>',
  batch_search: '<rect x="3" y="3" width="6.5" height="6.5" rx="1"/><rect x="3" y="13.5" width="6.5" height="6.5" rx="1"/><circle cx="16.5" cy="11.5" r="4"/><path d="m19.5 14.5 2.5 2.5"/>'
};
const FALLBACK_TOOL_ICON = '<circle cx="12" cy="12" r="4"/>';

function isBatchToolName(tool){
  return tool === 'batch' || tool === 'batch_read' || tool === 'batch_search';
}

function toolIconSvg(name, extraClass){
  const cat = TOOL_ICON_CAT[name] || '';
  const cls = 'tool-ico' + (cat ? ' ico-' + cat : '') + (extraClass ? ' ' + extraClass : '');
  const inner = TOOL_ICONS[name] || FALLBACK_TOOL_ICON;
  return '<span class="' + cls + '" aria-hidden="true">' +
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    inner + '</svg></span>';
}

function spinnerIconSvg(){
  return '<span class="call-spinner" aria-hidden="true">' +
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round">' +
    '<path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg></span>';
}

function folderNameOf(p){
  const parts = String(p || '').split(/[\\/]/).filter(Boolean);
  return parts.pop() || String(p || '');
}

function computeDashboardTitle(d, loc){
  let label = '';
  if (d && d.workspaceName) label = String(d.workspaceName);
  else if (d && d.project) label = folderNameOf(d.project);
  const port = (d && d.localPort) ? String(d.localPort) : (loc && loc.port ? String(loc.port) : '');
  if (label) return 'Easy MCP · ' + label + (port ? ' [' + port + ']' : '');
  return 'Easy MCP' + (port ? ' [' + port + ']' : '');
}

const VALID_WORKSPACE_TABS = new Set(['mcp', 'tool-calls', 'security', 'profiles']);
let selectedWorkspaceId = 'default';
let currentView = 'landing'; // 'landing' | 'workspace'
let currentWorkspaceTab = 'mcp'; // 'mcp' | 'tool-calls' | 'security' | 'profiles'
let isNewWorkspaceDraft = false;
let draftWsName = '';
let draftWsFolders = [];
let draftWsTunnelMode = 'cloudflare';
let draftWsIncludeToken = false;
let releaseNotesCache = null;

if (typeof window !== 'undefined') {
  try {
    const params = new URLSearchParams(window.location.search || '');
    const fromUrl = (params.get('ws') || '').trim();
    const rawTab = (params.get('tab') || '').trim();
    if (fromUrl) {
      selectedWorkspaceId = fromUrl;
      currentView = 'workspace';
      if (VALID_WORKSPACE_TABS.has(rawTab)) currentWorkspaceTab = rawTab;
    } else {
      selectedWorkspaceId = 'default';
      currentView = 'landing';
    }
  } catch (e) {
    selectedWorkspaceId = 'default';
    currentView = 'landing';
  }
}

function withWsQuery(url){
  const sep = String(url).includes('?') ? '&' : '?';
  return url + sep + 'ws=' + encodeURIComponent(selectedWorkspaceId || 'default');
}

function syncUrlParams(wsId, tab, opts){
  if (typeof window === 'undefined' || !window.history || typeof window.history.replaceState !== 'function') return;
  try {
    const u = new URL(window.location.href);
    if (wsId && !isNewWorkspaceDraft) {
      u.searchParams.set('ws', wsId);
      if (tab && VALID_WORKSPACE_TABS.has(tab)) u.searchParams.set('tab', tab);
      else u.searchParams.delete('tab');
    } else {
      u.searchParams.delete('ws');
      u.searchParams.delete('tab');
    }
    const nextUrl = u.pathname + u.search + u.hash;
    const curUrl = window.location.pathname + window.location.search + window.location.hash;
    const stateObj = { view: currentView, wsId: wsId || '', tab: tab || '' };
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
  renderMcpDraftState();
}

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

function setShellWarnVisible(visible){
  if (typeof document === 'undefined') return;
  const show = !!visible;
  const wrap = document.getElementById('shellWarnCollapse');
  const el = document.getElementById('shellWarn');
  if (wrap) {
    wrap.classList.toggle('is-open', show);
    wrap.setAttribute('aria-hidden', show ? 'false' : 'true');
  } else if (el) {
    el.style.display = show ? 'flex' : 'none';
  }
}

function renderMcpDraftState(){
  if (typeof document === 'undefined') return;
  const draftBanner = document.getElementById('newWsDraftBanner');
  const epCard = document.getElementById('mcpEndpointCard');
  const serverDiv = document.getElementById('mcpServerDivider');
  const serverRow = document.getElementById('mcpServerControlsRow');
  const draftFoot = document.getElementById('newWsDraftFoot');

  if (draftBanner) draftBanner.style.display = isNewWorkspaceDraft ? 'flex' : 'none';
  if (epCard) epCard.style.display = isNewWorkspaceDraft ? 'none' : '';
  if (serverDiv) serverDiv.style.display = isNewWorkspaceDraft ? 'none' : '';
  if (serverRow) serverRow.style.display = isNewWorkspaceDraft ? 'none' : 'flex';
  if (draftFoot) draftFoot.style.display = isNewWorkspaceDraft ? 'flex' : 'none';

  if (isNewWorkspaceDraft) {
    if (typeof cancelInlineWorkspaceRename === 'function') cancelInlineWorkspaceRename();
    const warnIds = ['missingRootWarn', 'jailWarn', 'secretsWarn'];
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
    if (statusLine) {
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
    syncCfProtoFade(draftWsTunnelMode === 'cloudflare');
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
  if (statusLine) statusLine.textContent = draftWsName.trim() ? ('NEW · ' + draftWsName.trim()) : 'NEW WORKSPACE';
}

function showLandingView(opts){
  if (!(opts && opts.force) && typeof confirmDiscardUnsavedProfile === 'function' && !confirmDiscardUnsavedProfile()) {
    return;
  }
  if (opts && opts.force && typeof discardUnsavedProfileChanges === 'function' && typeof isProfileEditorDirty === 'function' && isProfileEditorDirty()) {
    discardUnsavedProfileChanges({ skipRender: true });
  }
  if (typeof cancelInlineWorkspaceRename === 'function') cancelInlineWorkspaceRename();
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

function openNewWorkspaceDashboard(){
  isNewWorkspaceDraft = true;
  draftWsName = '';
  draftWsFolders = [];
  const activeTuns = (typeof lastDashboard !== 'undefined' && lastDashboard && Array.isArray(lastDashboard.activeTunnels)) ? lastDashboard.activeTunnels : [];
  draftWsTunnelMode = activeTuns.includes('funnel') && !activeTuns.includes('cloudflare') ? 'funnel' : 'cloudflare';
  draftWsIncludeToken = false;
  currentView = 'workspace';
  currentWorkspaceTab = 'mcp';
  const msgEl = document.getElementById('newWsFormMsg');
  if (msgEl) msgEl.textContent = '';
  const folderMsg = document.getElementById('msg');
  if (folderMsg) folderMsg.textContent = '';
  syncUrlParams('', '');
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
  const orig = btn ? btn.innerHTML : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Creating…'; }
  if (msgEl) msgEl.textContent = '';
  try {
    const res = await fetch('/api/workspaces/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({
        name,
        path: primaryPath,
        extraRoots,
        tunnelMode: draftWsTunnelMode,
        includeTokenInLink: !!draftWsIncludeToken
      })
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
    if (btn) { btn.disabled = false; btn.innerHTML = orig; }
  }
}

function enterWorkspaceView(wsId, tab, opts){
  if (!(opts && opts.force) && typeof confirmDiscardUnsavedProfile === 'function' && !confirmDiscardUnsavedProfile()) {
    return;
  }
  if (opts && opts.force && typeof discardUnsavedProfileChanges === 'function' && typeof isProfileEditorDirty === 'function' && isProfileEditorDirty()) {
    discardUnsavedProfileChanges({ skipRender: true });
  }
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
    if (typeof lastDashboard !== 'undefined' && lastDashboard) {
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
    if (typeof refreshProfilesMetaFromApi === 'function') refreshProfilesMetaFromApi();
  }
  if (typeof syncScrollFades === 'function') {
    setTimeout(() => {
      syncScrollFades();
      if (typeof syncProfileScrollBlurs === 'function') syncProfileScrollBlurs();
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
    const res = await fetch('/api/release-notes', { headers: { 'X-Easy-Mcp-Admin': ADMIN } });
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

function sanitizeMountAlias(name){
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-_]+$/g, '')
    .slice(0, 32);
}

function prettyJson(s){
  try { return JSON.stringify(JSON.parse(s), null, 2); } catch (e) { return String(s || ''); }
}
function detailRow(k, v, pre, titleAttr, copyValue){
  if (copyValue) {
    return '<div class="detail-row"><div class="detail-head-row"><div class="k">' + esc(k) + '</div>' +
      '<button type="button" class="copy-mini" data-copy-text="' + esc(copyValue) + '">Copy</button></div>' +
      '<div class="v' + (pre ? ' detail-pre mono' : ' mono') + '"' +
      (titleAttr ? ' title="' + esc(titleAttr) + '"' : '') + '>' + esc(v) + '</div></div>';
  }
  return '<div class="detail-row"><div class="k">' + esc(k) + '</div>' +
    '<div class="v' + (pre ? ' detail-pre mono' : ' mono') + '"' +
    (titleAttr ? ' title="' + esc(titleAttr) + '"' : '') + '>' + esc(v) + '</div></div>';
}
function detailHtmlRow(k, html){
  return '<div class="detail-row"><div class="k">' + esc(k) + '</div><div class="v">' + html + '</div></div>';
}
function textareaRowMarkup(value, opts){
  const str = String(value ?? '');
  const rows = (opts && Number.isInteger(opts.rows) && opts.rows > 0) ? opts.rows : 7;
  const cls = 'detail-textarea mono' +
    (opts && opts.wrap ? ' wrap' : '') +
    (opts && opts.variant === 'err' ? ' err' : '');
  return '<textarea class="' + cls + '" readonly rows="' + rows + '" spellcheck="false">' + esc(str) + '</textarea>';
}
function detailTextareaRow(k, v, opts){
  const copyBtn = (opts && opts.copyable)
    ? '<button type="button" class="copy-mini" data-copy-textarea="1">Copy</button>'
    : '';
  return '<div class="detail-row">' +
    '<div class="detail-head-row"><div class="k">' + esc(k) + '</div>' + copyBtn + '</div>' +
    '<div class="v">' + textareaRowMarkup(v, opts) + '</div></div>';
}

function formatDetachedJobLabel(jobId){
  const raw = String(jobId ?? '').trim();
  if (!raw) return 'Job';
  if (/^job#/i.test(raw)) return 'Job#' + raw.slice(4);
  if (/^\d+$/.test(raw)) return 'Job#' + raw;
  return raw;
}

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
function showToast(message, type, opts){
  if (typeof document === 'undefined') return;
  const stack = document.getElementById('toastStack');
  if (!stack) return;
  const kind = (type === 'ok' || type === 'err' || type === 'warn' || type === 'info') ? type : 'info';
  const durationMs = Math.max(1500, Number(opts && opts.durationMs) || (kind === 'err' ? 5200 : 3400));
  while (stack.children.length >= 4) {
    stack.firstElementChild.remove();
  }
  const el = document.createElement('div');
  el.className = 'toast-item toast-' + kind;
  el.setAttribute('role', kind === 'err' ? 'alert' : 'status');
  el.innerHTML = '<span class="toast-dot" aria-hidden="true"></span><span class="toast-msg">' + esc(message || '') + '</span>';
  const dismiss = () => {
    if (el._dismissed) return;
    el._dismissed = true;
    if (el._timer) { clearTimeout(el._timer); el._timer = null; }
    el.classList.remove('visible');
    setTimeout(() => { try { el.remove(); } catch {} }, 200);
  };
  el.addEventListener('click', dismiss);
  stack.appendChild(el);
  void el.offsetHeight;
  el.classList.add('visible');
  el._timer = setTimeout(dismiss, durationMs);
}

let currentCallDetailData = null;
let activeRevertModalCall = null;

function updateRevertModalSelectionState(){
  const listEl = document.getElementById('revertModalList');
  const selCountEl = document.getElementById('revertModalSelCount');
  const confirmBtn = document.getElementById('revertModalConfirmBtn');
  if (!listEl) return;
  const cbs = [...listEl.querySelectorAll('input[data-revert-idx]')];
  if (!cbs.length) return;
  const checked = cbs.filter(cb => cb.checked).length;
  if (selCountEl) selCountEl.textContent = checked + ' of ' + cbs.length + ' file' + (cbs.length === 1 ? '' : 's') + ' selected';
  if (confirmBtn) {
    confirmBtn.disabled = checked === 0;
    confirmBtn.textContent = checked === cbs.length ? ('Revert All (' + checked + ')') : ('Revert Selected (' + checked + ')');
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
    const payload = { id: d.id, force: !!force, workspaceId: selectedWorkspaceId };
    if (entryIndices) payload.entryIndices = entryIndices;
    const res = await fetch('/api/revert-call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify(payload)
    });
    const out = await res.json();
    if (res.status === 409 && out.conflict && !force) {
      if (conflictEl) {
        conflictEl.textContent = (out.error || ('One or more files changed after call #' + d.id + '.')) + ' Click "Force Revert" to overwrite current disk contents anyway.';
        conflictEl.style.display = 'block';
      }
      if (confirmBtn) confirmBtn.style.display = 'none';
      if (forceBtn) { forceBtn.style.display = ''; forceBtn.disabled = false; }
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
    await openCallDetail(callId);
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
function syncBodyScrollLock(){
  const anyDrawer = !!document.querySelector('#callDrawer.open, #toolDrawer.open, #consoleDrawer.open, #oauthDrawer.open, #presetsDrawer.open, #cliToolDrawer.open');
  const anyModal = ['oauthApprovalOverlay', 'rotateTokenOverlay', 'revertModalOverlay', 'introOverlay', 'releaseNotesOverlay', 'tailscaleMissingOverlay', 'deleteWorkspaceOverlay'].some(id => {
    const el = document.getElementById(id);
    return el && el.style.display && el.style.display !== 'none';
  });
  document.body.classList.toggle('scroll-locked', anyDrawer || anyModal);
}
let activeDrawerPoll = null;
function stopDrawerPoll(){
  if (activeDrawerPoll) {
    clearInterval(activeDrawerPoll.timer);
    activeDrawerPoll = null;
  }
}
async function openLiveCall(id){
  stopDrawerPoll();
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
    const r = await fetch(withWsQuery('/api/call-details?id=' + encodeURIComponent(id)), { headers: { 'X-Easy-Mcp-Admin': ADMIN } });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || 'Not found');
    if (d.detachedJobId) return openJobLogs(d.detachedJobId);
    if (!d.running) return openCallDetail(id);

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
      if (document.hidden || inFlight || !activeDrawerPoll || activeDrawerPoll.kind !== 'live-call' || activeDrawerPoll.targetId !== id) return;
      inFlight = true;
      try {
        const pr = await fetch(withWsQuery('/api/call-details?id=' + encodeURIComponent(id)), { headers: { 'X-Easy-Mcp-Admin': ADMIN } });
        if (!activeDrawerPoll || activeDrawerPoll.kind !== 'live-call' || activeDrawerPoll.targetId !== id) return;
        const pd = await pr.json();
        if (!pr.ok) { stopDrawerPoll(); return; }
        if (pd.detachedJobId) { stopDrawerPoll(); return openJobLogs(pd.detachedJobId); }
        if (!pd.running) { stopDrawerPoll(); return openCallDetail(id); }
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
    if (headMeta) headMeta.innerHTML = '<div class="call-head-title"><span class="pill err">Error</span></div>';
    body.innerHTML = detailTextareaRow('Details', e.message, { variant: 'err', wrap: true });
  }
}
async function openCallDetail(id, opts){
  stopDrawerPoll();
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
    const r = await fetch(withWsQuery('/api/call-details?id=' + encodeURIComponent(id)), { headers: { 'X-Easy-Mcp-Admin': ADMIN } });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || 'Not found');
    if (d.running) return openLiveCall(id);
    currentCallDetailData = d;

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
    const structured = renderStructuredArgs(d.tool, parsedArgs, d.meta);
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

    body.innerHTML =
      undoHtml +
      (d.summary ? detailRow('Summary', d.summary) : '') +
      detailHtmlRow('Time', '<span class="mono" title="' + esc(d.ts || '') + '">' + formatCallTimeHtml(d.ts) + '</span>') +
      (d.ua ? detailRow('Client (User-Agent)', d.ua, false) : '') +
      structured +
      resultHtml +
      (d.ok ? '' : detailTextareaRow('Error', d.error || '(no error message)', { variant: 'err', wrap: true, copyable: true })) +
      rawJsonHtml;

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
    if (headMeta) headMeta.innerHTML = '<div class="call-head-title"><span class="pill err">Error</span></div>';
    body.innerHTML = detailTextareaRow('Details', e.message, { variant: 'err', wrap: true });
  }
}
function closeCallDetail(){
  stopDrawerPoll();
  const drawer = document.getElementById('callDrawer');
  drawer.classList.remove('open');
  drawer.setAttribute('aria-hidden', 'true');
  document.getElementById('callDrawerOverlay').style.display = 'none';
  syncBodyScrollLock();
}
let lastDashboard = null;
async function toggleSingleTool(name, enabled){
  try {
    await fetch('/api/tools', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ workspaceId: selectedWorkspaceId, name, enabled })
    });
    await tick();
    renderToolList(lastDashboard);
  } catch (e) {
    console.error('Tool toggle failed', e);
  }
}
async function toggleToolCategory(category, enabled){
  try {
    await fetch('/api/tools', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ workspaceId: selectedWorkspaceId, category, enabled })
    });
    await tick();
    renderToolList(lastDashboard);
  } catch (e) {
    console.error('Category toggle failed', e);
  }
}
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

let prevToolListKey = '';
let toolDrawerSearch = '';
let toolDrawerHideLocked = false;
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
let toolHoverTimer = null;
let toolHideTimer = null;
let hoveredToolName = '';
let shownToolName = '';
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
    (t.profileBlocked ? '<span class="pill err">Profile Blocked</span>' : (lockedOff ? '<span class="pill err">Hidden</span>' : (t.disabled ? '<span class="pill err">Disabled</span>' : '')));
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
let consoleFilter = 'all';
let prevConsoleKey = '';
let consoleSeenMaxErrId = 0;
let consoleSeenAnonErrCount = 0;
let consoleLastStartedAt = '';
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
  if (d.startedAt && consoleLastStartedAt && d.startedAt !== consoleLastStartedAt) {
    consoleSeenMaxErrId = 0;
    consoleSeenAnonErrCount = 0;
  }
  if (d.startedAt) consoleLastStartedAt = d.startedAt;
  const logs = d.serverLogs || [];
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
  const fab = document.getElementById('consoleFab');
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
  const lastId = filtered.length ? filtered[filtered.length - 1].id : 0;
  const key = consoleFilter + '|' + filtered.length + '|' + lastId + '|' + liveEntries.map(c => c.id + ':' + c.elapsedMs).join(',');
  if (key === prevConsoleKey) return;
  prevConsoleKey = key;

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
  for (const c of liveEntries) {
    rows.push(
      '<div class="term-line lvl-run">' +
      '<span class="term-ts">' + esc(clock(c.ts)) + '</span>' +
      '<span class="term-src tool">tool</span>' +
      '<span class="term-msg">$ ' + esc(c.tool) + ' — ' + esc(c.summary || c.tool) + ' [running ' + c.elapsedMs + ' ms…]</span></div>'
    );
  }
  vp.innerHTML = rows.length ? rows.join('') : '<div class="muted">No console entries match this filter.</div>';
  const metaEl = document.getElementById('consoleMeta');
  if (metaEl) metaEl.textContent = filtered.length + ' line' + (filtered.length === 1 ? '' : 's') + (errCount ? ' · ' + errCount + ' error' + (errCount === 1 ? '' : 's') : '');
  const auto = document.getElementById('consoleAutoScroll');
  if (auto && auto.checked) vp.scrollTop = vp.scrollHeight;
}
async function copyConsoleLog(btn){
  const logs = filterConsoleEntries((lastDashboard && lastDashboard.serverLogs) || []);
  const text = logs.map(l => '[' + l.ts + '] [' + l.source + '/' + l.level + '] ' + l.text).join('\n');
  try {
    await navigator.clipboard.writeText(text || '(empty)');
    const orig = btn.textContent;
    btn.textContent = 'Copied!';
    setTimeout(() => { btn.textContent = orig; }, 1200);
  } catch (e) {}
}
async function clearConsoleLog(btn){
  if (btn) btn.disabled = true;
  try {
    await fetch('/api/clear-console', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: '{}'
    });
    consoleSeenAnonErrCount = 0;
    prevConsoleKey = '';
    tick();
  } finally {
    if (btn) btn.disabled = false;
  }
}
function scrollToCard(cardId){
  const el = typeof document !== 'undefined' && document.getElementById(cardId);
  if (!el) return;
  if (el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  el.classList.remove('card-flash');
  void el.offsetWidth;
  el.classList.add('card-flash');
  setTimeout(() => { el.classList.remove('card-flash'); }, 1100);
}
function syncScrollFades(targetEl){
  if (typeof document === 'undefined') return;
  const list = targetEl ? [targetEl] : [...document.querySelectorAll('.scroll-box')];
  for (const el of list) {
    const thead = el.querySelector('thead');
    const isHiddenHead = !thead || (el.querySelector('table')?.classList.contains('is-empty'));
    const thH = (!isHiddenHead && thead.offsetHeight) ? thead.offsetHeight : 0;
    el.style.setProperty('--thead-h', thH + 'px');
    const canScroll = el.scrollHeight > el.clientHeight + 2;
    const top = canScroll && el.scrollTop > 2;
    const bottom = canScroll && (el.scrollTop + el.clientHeight < el.scrollHeight - 2);
    el.classList.toggle('fade-top', top && !bottom);
    el.classList.toggle('fade-bottom', bottom && !top);
    el.classList.toggle('fade-both', top && bottom);
  }
}

function syncScrollBlurEl(scrollEl){
  const wrap = scrollEl && (scrollEl.parentElement || scrollEl.parentNode);
  if (!wrap) return;
  if (!wrap.classList || !wrap.classList.contains('scroll-blur-wrap')) return;
  const canScroll = scrollEl.scrollHeight > scrollEl.clientHeight + 2;
  const top = canScroll && scrollEl.scrollTop > 2;
  const bottom = canScroll && (scrollEl.scrollTop + scrollEl.clientHeight < scrollEl.scrollHeight - 2);
  wrap.classList.toggle('has-blur-top', top);
  wrap.classList.toggle('has-blur-bottom', bottom);
}

function syncProfileScrollBlurs(targetEl){
  if (typeof document === 'undefined') return;
  if (targetEl) {
    syncScrollBlurEl(targetEl);
    return;
  }
  const listEl = document.getElementById('profilesList');
  const detailEl = document.getElementById('profileDetailContent');
  if (listEl) syncScrollBlurEl(listEl);
  if (detailEl) syncScrollBlurEl(detailEl);
}

function isOverlayVisible(id){
  const el = document.getElementById(id);
  return !!(el && el.style.display && el.style.display !== 'none');
}
function isDrawerOpen(id){
  const el = document.getElementById(id);
  return !!(el && el.classList.contains('open'));
}

if (typeof document !== 'undefined') {
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (isOverlayVisible('oauthApprovalOverlay')) return;
    if (isOverlayVisible('revertModalOverlay')) { closeRevertModal(); return; }
    if (isOverlayVisible('rotateTokenOverlay')) { closeRotateModal(); return; }
    if (isOverlayVisible('tailscaleMissingOverlay')) { closeTailscaleMissingModal(); return; }
    if (isOverlayVisible('deleteWorkspaceOverlay')) { closeDeleteWorkspaceModal(); return; }
    if (isOverlayVisible('releaseNotesOverlay')) { closeReleaseNotesModal(); return; }
    if (isOverlayVisible('introOverlay')) { closeIntro(); return; }
    if (shownToolName) { hideToolHoverCard(); return; }
    if (isDrawerOpen('cliToolDrawer')) { closeCliToolDrawer(); return; }
    if (isDrawerOpen('callDrawer')) { closeCallDetail(); return; }
    if (isDrawerOpen('toolDrawer')) { closeToolList(); return; }
    if (isDrawerOpen('consoleDrawer')) { closeConsoleDrawer(); return; }
    if (isDrawerOpen('oauthDrawer')) { closeOAuthDrawer(); return; }
    if (isDrawerOpen('presetsDrawer')) { closePresetsDrawer(); return; }
  });
  document.addEventListener('mouseover', (e) => {
    const card = e.target.closest('#toolHoverCard');
    if (card) {
      if (toolHideTimer) { clearTimeout(toolHideTimer); toolHideTimer = null; }
      return;
    }
    const area = e.target.closest('#toolDrawerBody [data-tool-hover]');
    if (!area) return;
    if (toolHideTimer) { clearTimeout(toolHideTimer); toolHideTimer = null; }
    const name = area.dataset.toolHover;
    if (!name) return;
    if (shownToolName === name) {
      hoveredToolName = name;
      return;
    }
    if (shownToolName) {
      if (toolHoverTimer) { clearTimeout(toolHoverTimer); toolHoverTimer = null; }
      hoveredToolName = name;
      showToolHoverCard(name, area);
      return;
    }
    if (hoveredToolName === name && toolHoverTimer) return;
    if (toolHoverTimer) { clearTimeout(toolHoverTimer); toolHoverTimer = null; }
    hoveredToolName = name;
    toolHoverTimer = setTimeout(() => {
      toolHoverTimer = null;
      if (hoveredToolName === name) showToolHoverCard(name, area);
    }, 250);
  });
  document.addEventListener('focusin', (e) => {
    const info = e.target.closest && e.target.closest('#toolDrawerBody .tool-info-area');
    if (!info) return;
    const row = info.closest('[data-tool-hover]');
    if (!row || !row.dataset.toolHover) return;
    if (toolHideTimer) { clearTimeout(toolHideTimer); toolHideTimer = null; }
    showToolHoverCard(row.dataset.toolHover, row);
  });
  document.addEventListener('focusout', (e) => {
    const info = e.target.closest && e.target.closest('#toolDrawerBody .tool-info-area');
    if (!info) return;
    const next = e.relatedTarget;
    if (next && (next.closest('#toolHoverCard') || next.closest('#toolDrawerBody .tool-info-area'))) return;
    if (toolHideTimer) clearTimeout(toolHideTimer);
    toolHideTimer = setTimeout(() => {
      toolHideTimer = null;
      if (!hoveredToolName) hideToolHoverCard();
    }, 180);
  });
  document.addEventListener('mouseout', (e) => {
    const area = e.target.closest('#toolDrawerBody [data-tool-hover]');
    if (area && (!e.relatedTarget || !area.contains(e.relatedTarget))) {
      if (toolHoverTimer) { clearTimeout(toolHoverTimer); toolHoverTimer = null; }
      hoveredToolName = '';
      if (shownToolName) {
        if (toolHideTimer) clearTimeout(toolHideTimer);
        toolHideTimer = setTimeout(() => {
          toolHideTimer = null;
          hideToolHoverCard();
        }, 260);
      }
      return;
    }
    const card = e.target.closest('#toolHoverCard');
    if (card && (!e.relatedTarget || !card.contains(e.relatedTarget))) {
      if (toolHideTimer) clearTimeout(toolHideTimer);
      toolHideTimer = setTimeout(() => {
        toolHideTimer = null;
        hideToolHoverCard();
      }, 180);
    }
  });
  document.addEventListener('scroll', (e) => {
    if (e.target && e.target.id === 'toolDrawer') hideToolHoverCard();
    if (e.target && e.target.classList && e.target.classList.contains('scroll-box')) syncScrollFades(e.target);
    if (e.target && (e.target.id === 'profilesList' || e.target.id === 'profileDetailContent')) syncProfileScrollBlurs(e.target);
  }, true);
  window.addEventListener('resize', () => {
    syncScrollFades();
    syncProfileScrollBlurs();
  });
  window.addEventListener('popstate', () => {
    try {
      const params = new URLSearchParams(window.location.search || '');
      const fromUrl = (params.get('ws') || '').trim();
      const rawTab = (params.get('tab') || '').trim();
      if (fromUrl) {
        enterWorkspaceView(fromUrl, VALID_WORKSPACE_TABS.has(rawTab) ? rawTab : 'mcp', { skipHistory: true, force: true });
      } else {
        showLandingView({ skipHistory: true, force: true });
      }
    } catch (e) {}
  });
}

function clock(iso){
  try {
    return new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  } catch (e) { return String(iso); }
}
function timeAgo(iso){
  const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return s + 's ago';
  if (s < 3600) return Math.floor(s / 60) + 'm ago';
  if (s < 86400) return Math.floor(s / 3600) + 'h ago';
  return Math.floor(s / 86400) + 'd ago';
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
  if (d && d.tunnelError && d.tunnelErrorSeverity !== 'warn') {
    return { value: '(tunnel unavailable — see Tunnel & Server)', copyable: false };
  }
  return { value: '(tunnel starting...)', copyable: false };
}

function copyEl(id, btn){
  const el = document.getElementById(id);
  if (!el) return;
  const val = String(el.value || '').trim();
  if (!val || (id === 'mcpUrl' && !/^https?:\/\//i.test(val))) {
    showToast('No endpoint URL is ready to copy yet.', 'err');
    return;
  }
  el.select();
  navigator.clipboard.writeText(val).then(() => {
    const orig = btn.innerHTML;
    btn.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="20 6 9 17 4 12"/></svg> Copied!';
    setTimeout(() => { btn.innerHTML = orig; }, 1400);
  });
}

async function setLinkMode(includeToken){
  if (isNewWorkspaceDraft) {
    draftWsIncludeToken = !!includeToken;
    renderMcpDraftState();
    return;
  }
  await saveSetting('includeTokenInLink', !!includeToken);
}

function renderOAuthDrawer(d, focusClientId){
  const body = document.getElementById('oauthDrawerBody');
  if (!body) return;
  const list = (d && d.oauthClients) || [];
  const oc = (d && d.oauthApprovedClients) || list.length;
  const at = (d && d.oauthActiveAccessTokens) ?? 0;
  const rt = (d && d.oauthActiveRefreshTokens) ?? 0;
  const summaryHtml = '<div class="muted mono" style="margin-bottom:12px;">' +
    oc + ' approved client' + (oc === 1 ? '' : 's') + ' · ' + at + ' access · ' + rt + ' refresh</div>';
  if (!list.length) {
    body.innerHTML = summaryHtml + '<div class="muted" style="font-size:12px;">No approved OAuth clients.</div>';
    return;
  }
  const itemsHtml = list.map(c => {
    const hosts = Array.isArray(c.redirectHosts) ? c.redirectHosts.filter(Boolean) : [];
    const hostsHtml = hosts.length
      ? '<div class="oauth-client-hosts">' + hosts.map(h => '<span class="oauth-host-chip">' + esc(h) + '</span>').join('') + '</div>'
      : '';
    const statsHtml = [
      '<span>Approved <span data-time-ago="' + esc(c.authorizedAt) + '">' + esc(timeAgo(c.authorizedAt)) + '</span></span>'
    ];
    if (c.lastUsedAt) {
      statsHtml.push('<span>Used <span data-time-ago="' + esc(c.lastUsedAt) + '">' + esc(timeAgo(c.lastUsedAt)) + '</span></span>');
    }
    if (c.accessTokenExpiresAt) {
      const remMs = new Date(c.accessTokenExpiresAt).getTime() - Date.now();
      if (remMs > 0) statsHtml.push('<span>' + esc('Access expires in ' + Math.max(1, Math.round(remMs / 3600000)) + 'h') + '</span>');
    } else if (c.hasRefreshToken) {
      statsHtml.push('<span>Refresh active</span>');
    }
    const isFocused = focusClientId && c.id === focusClientId;
    return '<div class="oauth-client-item' + (isFocused ? ' focused' : '') + '" data-oauth-drawer-id="' + esc(c.id) + '">' +
      '<div class="oauth-client-head">' +
      '<div class="oauth-client-title"><span class="oauth-client-name" title="' + esc(c.name) + '">' + esc(c.name) + '</span>' +
      '<span class="oauth-client-id" title="' + esc(c.id) + '">' + esc(c.id.slice(0, 12) + '…') + '</span></div>' +
      '<button type="button" class="btn btn-danger-ghost" style="padding:4px 9px;font-size:10.5px;flex-shrink:0;" data-revoke-client="' + esc(c.id) + '">Revoke</button>' +
      '</div>' +
      hostsHtml +
      '<div class="oauth-client-stats">' + statsHtml.join('<span>·</span>') + '</div>' +
      '</div>';
  }).join('');
  body.innerHTML = summaryHtml + '<div class="oauth-drawer-list">' + itemsHtml + '</div>';
  if (focusClientId) {
    const focusedEl = [...body.querySelectorAll('[data-oauth-drawer-id]')].find(el => el.dataset.oauthDrawerId === focusClientId);
    if (focusedEl && focusedEl.scrollIntoView) focusedEl.scrollIntoView({ block: 'nearest' });
  }
}
function openOAuthDrawer(focusClientId){
  renderOAuthDrawer(lastDashboard, focusClientId);
  const drawer = document.getElementById('oauthDrawer');
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  document.getElementById('oauthDrawerOverlay').style.display = 'block';
  syncBodyScrollLock();
}
function closeOAuthDrawer(){
  const drawer = document.getElementById('oauthDrawer');
  if (!drawer) return;
  drawer.classList.remove('open');
  drawer.setAttribute('aria-hidden', 'true');
  const ov = document.getElementById('oauthDrawerOverlay');
  if (ov) ov.style.display = 'none';
  syncBodyScrollLock();
}

function parsePresetCommand(raw){
  const src = String(raw ?? '').trim();
  if (!src) throw new Error('Command cannot be empty');
  if (/[\r\n\0]/.test(src)) throw new Error('Preset commands must be a single line');
  const tokens = [];
  let cur = '';
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else cur += ch;
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < src.length && (src[i + 1] === '"' || src[i + 1] === '\\')) {
        cur += src[++i];
      } else if (ch === '"') {
        inDouble = false;
      } else {
        cur += ch;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      hasToken = true;
      if (ch === "'") inSingle = true;
      else inDouble = true;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '>' || ch === '<' || ch === '`') {
      throw new Error('Shell operators (&&, ||, ;, |, >, <, `) are not allowed because presets run without a shell (shell: false).');
    }
    if (ch === '$' && src[i + 1] === '(') {
      throw new Error('Command substitution $() is not allowed because presets run without a shell (shell: false).');
    }
    cur += ch;
    hasToken = true;
  }
  if (inSingle || inDouble) throw new Error('Unclosed quote in preset command');
  if (hasToken) tokens.push(cur);
  if (!tokens.length) throw new Error('Command cannot be empty');
  if (tokens.some(t => !t.length)) throw new Error('Preset arguments cannot be empty strings');
  return tokens;
}

function quotePresetArg(a){
  const s = String(a ?? '');
  if (!s || /[\s"']/.test(s)) return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  return s;
}

const PRESET_SHELL_BINS = new Set([
  'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe',
  'bash', 'bash.exe', 'sh', 'sh.exe', 'zsh', 'fish',
  'wsl', 'wsl.exe', 'wscript', 'wscript.exe', 'cscript', 'cscript.exe', 'mshta', 'mshta.exe'
]);

function isPresetShellBinary(bin){
  const raw = String(bin || '').trim();
  if (!raw) return false;
  const parts = raw.replace(/\\/g, '/').split('/');
  const base = (parts[parts.length - 1] || '').toLowerCase();
  return PRESET_SHELL_BINS.has(base);
}

function normalizePresetItem(raw){
  if (Array.isArray(raw)) {
    return { argv: raw, description: '', cwd: '', readOnly: false, allowShellBinary: false };
  }
  if (raw && typeof raw === 'object') {
    return {
      argv: Array.isArray(raw.argv) ? raw.argv : [],
      description: typeof raw.description === 'string' ? raw.description : '',
      cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
      readOnly: !!raw.readOnly,
      allowShellBinary: !!raw.allowShellBinary
    };
  }
  return { argv: [], description: '', cwd: '', readOnly: false, allowShellBinary: false };
}

let presetFormScope = 'workspace';
let presetEditingOrig = null;
let prevPresetsKey = '';
let lastPresetsProject = '';
let lastPresetSuggestions = [];

function setPresetFormScope(scope){
  presetFormScope = scope === 'global' ? 'global' : (scope === 'project' ? 'project' : 'workspace');
  const bw = document.getElementById('presetScopeWorkspace');
  const bg = document.getElementById('presetScopeGlobal');
  if (bw) bw.classList.toggle('active', presetFormScope !== 'global');
  if (bg) bg.classList.toggle('active', presetFormScope === 'global');
}

function setPresetFormMsg(text, isOk){
  const el = document.getElementById('presetFormMsg');
  if (!el) return;
  el.textContent = text || '';
  el.style.color = isOk ? 'var(--ok)' : 'var(--err)';
}

function updatePresetPreview(){
  const inp = document.getElementById('presetCmdInput');
  const prev = document.getElementById('presetPreview');
  const warnBox = document.getElementById('presetShellWarnBox');
  const warnBin = document.getElementById('presetShellBinName');
  const allowCb = document.getElementById('presetAllowShellCb');
  if (!inp || !prev) return;
  const raw = inp.value.trim();
  if (!raw) {
    prev.innerHTML = '';
    if (warnBox) warnBox.style.display = 'none';
    if (allowCb) allowCb.checked = false;
    return;
  }
  try {
    const argv = parsePresetCommand(raw);
    prev.innerHTML = '<div class="preset-argv-chips">' +
      argv.map((tok, i) => '<span class="preset-chip' + (i === 0 ? ' bin' : '') + '">' + esc(tok) + '</span>').join('') +
      '</div>';
    const isShell = isPresetShellBinary(argv[0]);
    if (warnBox) warnBox.style.display = isShell ? 'block' : 'none';
    if (warnBin && isShell) warnBin.textContent = argv[0];
    if (!isShell && allowCb) allowCb.checked = false;
  } catch (e) {
    prev.innerHTML = '<div class="preset-preview-err">' + esc(e.message) + '</div>';
    if (warnBox) warnBox.style.display = 'none';
  }
}

function resetPresetForm(){
  presetEditingOrig = null;
  const title = document.getElementById('presetFormTitle');
  const cancelBtn = document.getElementById('presetCancelEditBtn');
  const saveBtn = document.getElementById('presetSaveBtn');
  const nameEl = document.getElementById('presetNameInput');
  const cmdEl = document.getElementById('presetCmdInput');
  const descEl = document.getElementById('presetDescInput');
  const cwdEl = document.getElementById('presetCwdInput');
  const roCb = document.getElementById('presetReadOnlyCb');
  const allowCb = document.getElementById('presetAllowShellCb');
  const warnBox = document.getElementById('presetShellWarnBox');
  if (title) title.textContent = 'Add Preset';
  if (cancelBtn) cancelBtn.style.display = 'none';
  if (saveBtn) saveBtn.textContent = 'Save Preset';
  if (nameEl) nameEl.value = '';
  if (cmdEl) cmdEl.value = '';
  if (descEl) descEl.value = '';
  if (cwdEl) cwdEl.value = '';
  if (roCb) roCb.checked = false;
  if (allowCb) allowCb.checked = false;
  if (warnBox) warnBox.style.display = 'none';
  setPresetFormScope('workspace');
  setPresetFormMsg('');
  updatePresetPreview();
}

function renderPresetsDrawer(d){
  if (!d) return;
  const wsMap = d.workspacePresets || {};
  const proj = d.projectPresets || {};
  const glob = d.globalPresets || {};
  const effCount = Object.keys(d.effectivePresets || {}).length;
  const curWsKey = String(d.workspaceId || 'default') + '|' + String(d.project || '');
  if (lastPresetsProject && curWsKey !== lastPresetsProject) {
    lastPresetsProject = curWsKey;
    resetPresetForm();
    loadPresetSuggestions();
  } else {
    lastPresetsProject = curWsKey;
  }

  const cwdListEl = document.getElementById('presetCwdRootsList');
  if (cwdListEl) {
    const extras = Array.isArray(d.extraRoots) ? d.extraRoots.filter(r => r && r.alias && !r.missing) : [];
    cwdListEl.innerHTML = '<option value="."></option>' + extras.map(r => '<option value="@' + esc(r.alias) + '"></option>').join('');
  }

  const key = JSON.stringify([curWsKey, wsMap, proj, glob]);
  if (key === prevPresetsKey) return;
  prevPresetsKey = key;

  const wsCount = Object.keys(wsMap).length + Object.keys(proj).length;
  const metaEl = document.getElementById('presetsDrawerMeta');
  if (metaEl) metaEl.textContent = effCount + ' active (' + wsCount + ' workspace · ' + Object.keys(glob).length + ' global)';

  const listEl = document.getElementById('presetsList');
  if (!listEl) return;
  const rows = [];
  for (const name of Object.keys(wsMap).sort()) {
    rows.push({ scope: 'workspace', name, spec: normalizePresetItem(wsMap[name]), shadowed: false });
  }
  for (const name of Object.keys(proj).sort()) {
    rows.push({ scope: 'project', name, spec: normalizePresetItem(proj[name]), shadowed: Object.prototype.hasOwnProperty.call(wsMap, name) });
  }
  for (const name of Object.keys(glob).sort()) {
    const shadowed = Object.prototype.hasOwnProperty.call(wsMap, name) || Object.prototype.hasOwnProperty.call(proj, name);
    rows.push({ scope: 'global', name, spec: normalizePresetItem(glob[name]), shadowed });
  }
  if (!rows.length) {
    listEl.innerHTML = '<div class="muted" style="font-size:12px;">No presets configured yet. Add one below or pick a suggestion from your project manifests.</div>';
    return;
  }
  listEl.innerHTML = rows.map(r => {
    const scopePill = r.scope === 'global'
      ? '<span class="pill info">Global</span>'
      : '<span class="pill ok">This Workspace</span>';
    const roPill = r.spec.readOnly ? '<span class="pill custom" title="Allowed when Read-Only Mode is ON">Read-Only</span>' : '';
    const shadowPill = r.shadowed ? '<span class="pill err" title="Overridden by a higher-precedence workspace preset">shadowed</span>' : '';
    const cwdHtml = r.spec.cwd ? '<div class="preset-meta-row"><span>Folder:</span><span class="preset-cwd-chip">' + esc(r.spec.cwd) + '</span></div>' : '';
    const descHtml = r.spec.description ? '<div class="preset-card-desc">' + esc(r.spec.description) + '</div>' : '';
    const chips = (r.spec.argv || []).map((a, idx) => '<span class="preset-chip' + (idx === 0 ? ' bin' : '') + '">' + esc(a) + '</span>').join('');
    return '<div class="preset-card' + (r.shadowed ? ' shadowed' : '') + '">' +
      '<div class="preset-card-head">' +
      '<div class="preset-card-title"><span>' + esc(r.name) + '</span>' + scopePill + roPill + shadowPill + '</div>' +
      '<div class="preset-card-actions">' +
      '<button type="button" class="btn" style="padding:3px 9px;font-size:11px;" data-preset-test="' + esc(r.scope) + ':' + esc(r.name) + '">Test</button>' +
      '<button type="button" class="btn" style="padding:3px 9px;font-size:11px;" data-preset-edit="' + esc(r.scope) + ':' + esc(r.name) + '">Edit</button>' +
      '<button type="button" class="btn btn-danger-ghost" style="padding:3px 9px;font-size:11px;" data-preset-delete="' + esc(r.scope) + ':' + esc(r.name) + '">Delete</button>' +
      '</div></div>' +
      descHtml +
      cwdHtml +
      '<div class="preset-argv-chips">' + chips + '</div>' +
      '</div>';
  }).join('');
}

async function loadPresetSuggestions(){
  const box = document.getElementById('presetSuggestions');
  if (!box) return;
  box.innerHTML = '<div class="muted" style="font-size:11.5px;">Scanning project manifests…</div>';
  try {
    const res = await fetch(withWsQuery('/api/presets/suggestions'), { headers: { 'X-Easy-Mcp-Admin': ADMIN } });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Failed to scan');
    lastPresetSuggestions = Array.isArray(d.suggestions) ? d.suggestions : [];
    if (!lastPresetSuggestions.length) {
      box.innerHTML = '<div class="muted" style="font-size:11.5px;">No scripts or test targets detected in this workspace.</div>';
      return;
    }
    const eff = (lastDashboard && lastDashboard.effectivePresets) || {};
    box.innerHTML = lastPresetSuggestions.map((s, idx) => {
      const cmdStr = (s.argv || []).map(quotePresetArg).join(' ');
      const exists = Object.prototype.hasOwnProperty.call(eff, s.name);
      const cwdTag = s.cwd ? '<span class="preset-cwd-chip">' + esc(s.cwd) + '</span>' : '';
      const roTag = s.readOnly ? '<span class="pill custom">Read-Only</span>' : '';
      return '<div class="preset-sugg-row">' +
        '<div class="preset-sugg-meta">' +
        '<div class="preset-sugg-name"><span>' + esc(s.name) + '</span><span class="pill info">' + esc(s.source) + '</span>' + cwdTag + roTag + (exists ? '<span class="pill ok">added</span>' : '') + '</div>' +
        '<div class="preset-sugg-cmd" title="' + esc(cmdStr) + '">' + esc(cmdStr) + '</div>' +
        '</div>' +
        '<button type="button" class="btn" style="padding:4px 10px;font-size:11px;flex-shrink:0;" data-preset-suggest="' + idx + '">' + (exists ? 'Update' : '+ Add') + '</button>' +
        '</div>';
    }).join('');
  } catch (e) {
    box.innerHTML = '<div class="preset-preview-err">' + esc(e.message) + '</div>';
  }
}

function openPresetsDrawer(){
  prevPresetsKey = '';
  renderPresetsDrawer(lastDashboard);
  const testBox = document.getElementById('presetTestResult');
  if (testBox) testBox.style.display = 'none';
  const drawer = document.getElementById('presetsDrawer');
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  document.getElementById('presetsDrawerOverlay').style.display = 'block';
  syncBodyScrollLock();
  loadPresetSuggestions();
}

function closePresetsDrawer(){
  const drawer = document.getElementById('presetsDrawer');
  if (!drawer) return;
  drawer.classList.remove('open');
  drawer.setAttribute('aria-hidden', 'true');
  const ov = document.getElementById('presetsDrawerOverlay');
  if (ov) ov.style.display = 'none';
  syncBodyScrollLock();
}

// ---------------------------------------------------------------------------
// Tool Call Profiles Left-Side Drawer
// ---------------------------------------------------------------------------
const PROFILE_NAME_MAX_LEN = 30;
const PROFILE_DESC_MAX_LEN = 150;
let selectedProfileEditId = '';
let profileDetailMode = '';
let profilesSelectorScope = 'builtin';
let forkSourceProfileId = '';
let profileToolSearch = '';
let prevProfilesDrawerKey = '';
let profileEditorDraft = null;
let profileEditorCleanSnapshot = '';
let cliPathStatusesCache = {};
let cliToolFormOpen = false;
let cliToolEditIndex = -1;
let cliToolDraft = null;

function stableStringify(val){
  if (val === null || val === undefined) return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map(stableStringify).join(',') + ']';
  if (typeof val === 'object') {
    const keys = Object.keys(val).sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(val[k])).join(',') + '}';
  }
  return JSON.stringify(val);
}

function formatCustomProfileIdClient(date){
  const d = date instanceof Date ? date : new Date(date);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms2 = String(d.getMilliseconds()).padStart(3, '0').slice(0, 2);
  return 'ctm' + hh + mm + ss + ms2;
}

function generateCustomProfileId(existingObj, nowDate){
  const existing = existingObj && typeof existingObj === 'object' ? existingObj : {};
  const baseMs = (nowDate instanceof Date ? nowDate : new Date(nowDate || Date.now())).getTime();
  for (let step = 0; step < 10000; step++) {
    const candidate = formatCustomProfileIdClient(new Date(baseMs + step * 10));
    if (!Object.prototype.hasOwnProperty.call(existing, candidate)) return candidate;
  }
  return formatCustomProfileIdClient(new Date(baseMs)) + String(Math.floor(Math.random() * 90 + 10));
}

function isProfileActivatableClient(p){
  if (!p || typeof p !== 'object') return false;
  if (p.builtIn && (p.activatable === false || p.id === 'cli-sandbox')) return false;
  return true;
}

function getProfileEditorSnapshot(){
  if (!profileEditorDraft) return '';
  const copy = JSON.parse(JSON.stringify(profileEditorDraft));
  delete copy.modified;
  delete copy.activatable;
  if (copy.toolPolicy && typeof copy.toolPolicy === 'object') {
    const mode = copy.toolPolicy.mode || 'all_except_disabled';
    copy.toolPolicy = {
      mode,
      tools: mode === 'allowlist' && Array.isArray(copy.toolPolicy.tools)
        ? [...new Set(copy.toolPolicy.tools)].sort()
        : []
    };
  }
  return stableStringify(copy);
}

function isProfileEditorDirty(){
  if (!profileEditorDraft) return false;
  if (profileDetailMode === 'fork') return true;
  if (profileDetailMode !== 'edit' || !profileEditorCleanSnapshot) return false;
  if (profileEditorDraft.builtIn) return false;
  if (typeof syncDraftFromEditorInputs === 'function') syncDraftFromEditorInputs();
  if (cliToolFormOpen) return true;
  return getProfileEditorSnapshot() !== profileEditorCleanSnapshot;
}

function discardUnsavedProfileChanges(opts){
  if (typeof closeCliToolDrawer === 'function') {
    closeCliToolDrawer({ skipRender: true });
  } else {
    cliToolFormOpen = false;
    cliToolEditIndex = -1;
    cliToolDraft = null;
  }
  if (profileDetailMode === 'fork') {
    const srcId = forkSourceProfileId;
    forkSourceProfileId = '';
    if (srcId && lastDashboard) {
      const st = getProfilesState(lastDashboard);
      const srcProf = st.profiles && st.profiles[srcId];
      if (srcProf) {
        profilesSelectorScope = srcProf.builtIn ? 'builtin' : 'custom';
        syncProfilesScopeSwitchUi();
        loadProfileIntoEditor(srcProf);
        if (!(opts && opts.skipRender)) {
          prevProfilesDrawerKey = '';
          renderProfilesDrawer(lastDashboard, { force: true });
        }
        return;
      }
    }
    closeProfileDetailDrawer({ skipRender: !!(opts && opts.skipRender) });
    return;
  }
  if (profileDetailMode === 'edit' && selectedProfileEditId) {
    const st = getProfilesState(lastDashboard);
    const liveMatch = st.profiles && st.profiles[selectedProfileEditId];
    if (liveMatch) {
      loadProfileIntoEditor(liveMatch);
      if (!(opts && opts.skipRender) && lastDashboard) {
        prevProfilesDrawerKey = '';
        renderProfilesDrawer(lastDashboard, { force: true });
      }
      return;
    }
    closeProfileDetailDrawer({ skipRender: !!(opts && opts.skipRender) });
  }
}

function confirmDiscardUnsavedProfile(){
  if (!isProfileEditorDirty()) return true;
  const ok = typeof confirm !== 'function'
    ? true
    : confirm('You have unsaved changes to this profile. Discard changes and continue?');
  if (ok) discardUnsavedProfileChanges();
  return ok;
}

function syncProfilesScopeSwitchUi(){
  const biBtn = document.getElementById('profTabBuiltIn');
  const cuBtn = document.getElementById('profTabCustom');
  const titleEl = document.getElementById('profilesSelectorTitle');
  const footEl = document.getElementById('profilesSelectorFoot');
  const isCustom = profilesSelectorScope === 'custom';
  if (biBtn) {
    biBtn.classList.toggle('active', !isCustom);
    biBtn.setAttribute('aria-selected', !isCustom ? 'true' : 'false');
  }
  if (cuBtn) {
    cuBtn.classList.toggle('active', isCustom);
    cuBtn.setAttribute('aria-selected', isCustom ? 'true' : 'false');
  }
  if (titleEl) titleEl.textContent = isCustom ? 'Custom' : 'Built In';
  if (footEl) footEl.style.display = isCustom ? 'block' : 'none';
}

function setProfilesSelectorScope(scope){
  const next = scope === 'custom' ? 'custom' : 'builtin';
  profilesSelectorScope = next;
  syncProfilesScopeSwitchUi();
  if (lastDashboard) {
    prevProfilesDrawerKey = '';
    renderProfilesDrawer(lastDashboard, { force: true });
  }
}

function syncProfileSelectorMarquees(){
  const listEl = document.getElementById('profilesList');
  if (!listEl || typeof listEl.querySelectorAll !== 'function') return;
  const run = () => {
    const items = listEl.querySelectorAll('.profile-selector-item');
    items.forEach((item) => {
      const box = item.querySelector('.profile-selector-name');
      const txt = item.querySelector('.profile-selector-name-text');
      if (!box || !txt) return;
      const overflow = Math.ceil((txt.scrollWidth || 0) - (box.clientWidth || 0));
      if (overflow > 1) {
        item.classList.add('is-overflowing');
        item.style.setProperty('--marquee-dist', '-' + (overflow + 8) + 'px');
        const dur = Math.max(4.2, Math.min(12, 2.6 + overflow / 24)).toFixed(2) + 's';
        item.style.setProperty('--marquee-dur', dur);
      } else {
        item.classList.remove('is-overflowing');
        item.style.removeProperty('--marquee-dist');
        item.style.removeProperty('--marquee-dur');
      }
    });
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
  else run();
}

function ensureActiveProfileLoadedInEditor(d){
  if (!d) return;
  if (selectedProfileEditId || profileDetailMode) return;
  const st = getProfilesState(d);
  const activeId = st.activeProfileId || d.profilesSummary?.activeProfileId || 'default';
  const activeProf = (st.profiles && st.profiles[activeId])
    || (Array.isArray(st.profilesList) ? st.profilesList.find(p => p.id === activeId) : null)
    || (Array.isArray(st.profilesList) ? st.profilesList[0] : null);
  if (activeProf && typeof loadProfileIntoEditor === 'function') {
    profilesSelectorScope = activeProf.builtIn ? 'builtin' : 'custom';
    syncProfilesScopeSwitchUi();
    loadProfileIntoEditor(activeProf);
    prevProfilesDrawerKey = '';
    renderProfilesDrawer(d, { force: true });
  }
}

const CLI_SHELL_INTERPRETER_BASENAMES = new Set([
  'cmd.exe', 'powershell.exe', 'pwsh.exe', 'pwsh',
  'bash', 'bash.exe', 'sh', 'sh.exe', 'zsh', 'fish',
  'wsl.exe', 'wscript.exe', 'cscript.exe', 'mshta.exe'
]);

function isShellBinaryClientPath(execPath){
  const raw = String(execPath || '').trim();
  if (!raw) return false;
  const parts = raw.replace(/\\/g, '/').split('/');
  const base = (parts[parts.length - 1] || '').toLowerCase();
  return CLI_SHELL_INTERPRETER_BASENAMES.has(base);
}

function cliModeLabel(mode){
  if (mode === 'repl') return 'REPL';
  if (mode === 'auto') return 'Auto';
  return 'One-Shot';
}

function cliModeHelpText(mode){
  if (mode === 'repl') {
    return 'Keeps a persistent interactive process open across execute() calls. Commands are sent verbatim to stdin. Tip: if a CLI buffers stdout on pipes, add unbuffered/interactive flags in Default Arguments (e.g. -u, -i, --unbuffered).';
  }
  if (mode === 'auto') {
    return 'Hybrid mode: fast commands finish immediately as One-Shot; interactive CLIs that stay open with a prompt or quiet startup auto-promote to a live REPL session. Tip: pass -u / -i in Default Arguments if the CLI buffers stdout when piped.';
  }
  return 'Runs each execute() call as a fresh non-interactive process with shell: false, returning exit code and output (auto-detaching to background_job if it runs long).';
}

function formatArgsArrayToInput(arr){
  if (!Array.isArray(arr) || !arr.length) return '';
  return arr.map(tok => {
    const s = String(tok);
    if (/[\s"']/.test(s)) return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
    return s;
  }).join(' ');
}

function defaultCliToolDraft(){
  return {
    identifier: '',
    executablePath: '',
    mode: 'oneshot',
    defaultArgsText: '',
    description: '',
    promptPattern: '',
    idleTimeoutMs: 500,
    noOutputSettleMs: 1200,
    probeMs: 1500,
    exitCommand: 'exit',
    timeoutMs: 60000,
    maxSessionIdleMin: 10,
    enabled: true,
    allowShellBinary: false
  };
}

async function refreshProfilesMetaFromApi(){
  try {
    const res = await fetch(withWsQuery('/api/profiles'), { headers: { 'X-Easy-Mcp-Admin': ADMIN } });
    if (!res.ok) return;
    const d = await res.json();
    if (d && d.cliPathStatuses && typeof d.cliPathStatuses === 'object') {
      cliPathStatusesCache = d.cliPathStatuses;
    }
    if (lastDashboard && Array.isArray(d.replSessions)) {
      lastDashboard.replSessions = d.replSessions;
    }
    if (profileEditorDraft && profileEditorDraft.kind === 'cli_restricted') {
      const sub = document.getElementById('profCliSubpanel');
      const isRo = !!profileEditorDraft.builtIn && profileDetailMode !== 'fork';
      if (sub && !cliToolFormOpen) sub.innerHTML = renderCliToolsSubpanelInnerHtml(profileEditorDraft, lastDashboard, isRo);
    }
  } catch {}
}

function slugifyProfileId(name){
  const base = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  if (base && /^[a-z0-9]/.test(base)) return base;
  return 'profile-' + Math.random().toString(36).slice(2, 8);
}

function getProfilesState(d){
  if (d && d.profilesState && typeof d.profilesState === 'object') return d.profilesState;
  return { activeProfileId: 'default', autoSwitchByProject: false, projectDefaults: {}, profiles: {}, profilesList: [] };
}

const DEFAULT_DISABLE_SHELL_TIP = 'Shell is off by default. The model reasons and searches on its own cloud VM; Easy MCP only syncs files. Turn shell on only for local test runs or builds — the model will ask when it needs it.';

function getDisableShellControlState(d){
  const sum = (d && d.profilesSummary) || {};
  const activeName = sum.activeProfileName || 'Default';
  const forcedOff = !!sum.activeProfileShellDisabled;
  if (forcedOff) {
    return {
      forcedOff: true,
      checked: true,
      disabled: true,
      badgeText: 'FORCE OFF',
      tip: 'Force General Shell OFF is enforced by active profile "' + activeName + '". Disable Shell Execution is locked ON and cannot be turned off while this profile enforces it.'
    };
  }
  return {
    forcedOff: false,
    checked: !!(d && d.disableShell),
    disabled: false,
    badgeText: '',
    tip: DEFAULT_DISABLE_SHELL_TIP
  };
}

function renderProfilesBadge(d){
  if (!d) return;
  const sum = d.profilesSummary || {};
  const activeName = sum.activeProfileName || 'Default';

  const shellState = getDisableShellControlState(d);
  const shellBadge = document.getElementById('shellProfileOverrideBadge');
  if (shellBadge) {
    if (shellState.forcedOff) {
      shellBadge.textContent = shellState.badgeText;
      shellBadge.style.display = 'inline-block';
    } else {
      shellBadge.textContent = '';
      shellBadge.style.display = 'none';
    }
  }
  const togShell = document.getElementById('togDisableShell');
  if (togShell) {
    togShell.checked = shellState.checked;
    togShell.disabled = shellState.disabled;
    const sw = document.getElementById('disableShellSwitch') || togShell.closest('.switch');
    if (sw) sw.classList.toggle('is-locked', shellState.disabled);
    const row = document.getElementById('disableShellRow') || togShell.closest('.toggle-item');
    if (row) row.setAttribute('data-tip', shellState.tip);
  }
  const roBadge = document.getElementById('readOnlyProfileOverrideBadge');
  if (roBadge) {
    if (sum.activeProfileReadOnly) {
      roBadge.textContent = 'Forced ON by profile: ' + activeName;
      roBadge.style.display = 'inline-block';
    } else {
      roBadge.style.display = 'none';
    }
  }
}

function syncProfileHeaderButtons(d){
  const src = d || (typeof lastDashboard !== 'undefined' ? lastDashboard : null);
  const st = getProfilesState(src);
  const activeId = st.activeProfileId || src?.profilesSummary?.activeProfileId || 'default';
  const isEdit = profileDetailMode === 'edit' && !!profileEditorDraft;
  const isFork = profileDetailMode === 'fork' && !!profileEditorDraft;
  const actBtn = document.getElementById('profActivateBtn');
  const modBtn = document.getElementById('profModifyBtn');
  const cancelForkBtn = document.getElementById('profCancelForkBtn');
  const saveBtn = document.getElementById('profSaveBtn');
  const delBtn = document.getElementById('profDeleteBtn');
  const badgesEl = document.getElementById('profileEditorBadges');

  if (!isEdit && !isFork) {
    if (actBtn) { actBtn.style.display = 'none'; actBtn.disabled = false; }
    if (modBtn) modBtn.style.display = 'none';
    if (cancelForkBtn) cancelForkBtn.style.display = 'none';
    if (saveBtn) saveBtn.style.display = 'none';
    if (delBtn) { delBtn.style.display = 'none'; delBtn.disabled = false; }
    if (badgesEl) badgesEl.innerHTML = '';
    return;
  }

  const p = profileEditorDraft;
  if (isFork) {
    if (actBtn) {
      actBtn.style.display = 'inline-flex';
      actBtn.disabled = false;
      actBtn.textContent = 'Activate';
      actBtn.title = 'Save and activate this custom profile for this workspace';
    }
    if (modBtn) modBtn.style.display = 'none';
    if (cancelForkBtn) cancelForkBtn.style.display = 'inline-flex';
    if (saveBtn) { saveBtn.style.display = 'inline-flex'; saveBtn.textContent = 'Save'; }
    if (delBtn) delBtn.style.display = 'none';
    if (badgesEl) {
      badgesEl.innerHTML = '<span class="pill custom">Custom</span><span class="pill info">New Fork</span>';
    }
    return;
  }

  const isBuiltIn = !!p.builtIn;
  const isActive = p.id === activeId;
  const activatable = isProfileActivatableClient(p);

  if (actBtn) {
    if (!activatable) {
      actBtn.style.display = 'none';
      actBtn.disabled = true;
    } else {
      actBtn.style.display = 'inline-flex';
      actBtn.disabled = isActive;
      actBtn.textContent = isActive ? 'Active' : 'Activate';
      actBtn.title = isActive ? 'This profile is active for this workspace' : 'Activate this profile for this workspace';
    }
  }
  if (modBtn) {
    modBtn.style.display = isBuiltIn ? 'inline-flex' : 'none';
    modBtn.title = 'Create an editable custom fork from this built-in profile';
  }
  if (cancelForkBtn) cancelForkBtn.style.display = 'none';
  if (saveBtn) {
    saveBtn.style.display = isBuiltIn ? 'none' : 'inline-flex';
    saveBtn.textContent = 'Save';
  }
  if (delBtn) {
    delBtn.style.display = isBuiltIn ? 'none' : 'inline-flex';
    delBtn.disabled = false;
  }
  if (badgesEl) {
    badgesEl.innerHTML =
      (isBuiltIn
        ? '<span class="pill" style="background:rgba(255,255,255,.06);color:var(--muted);">Built-in</span>'
        : '<span class="pill custom">Custom</span>') +
      (isActive ? '<span class="pill ok">Active</span>' : '');
  }
}

function openProfileDetailDrawer(mode){
  profileDetailMode = mode || '';
  const empty = document.getElementById('profileDetailEmpty');
  if (empty) empty.style.display = 'none';
  syncProfileHeaderButtons();
}

function closeProfileDetailDrawer(opts){
  if (typeof closeCliToolDrawer === 'function') closeCliToolDrawer({ skipRender: true });
  profileDetailMode = '';
  selectedProfileEditId = '';
  forkSourceProfileId = '';
  profileToolSearch = '';
  profileEditorDraft = null;
  profileEditorCleanSnapshot = '';
  cliToolFormOpen = false;
  cliToolEditIndex = -1;
  cliToolDraft = null;
  syncProfileHeaderButtons();
  const heading = document.getElementById('profileDetailHeading');
  if (heading) heading.textContent = 'Select a Profile';
  const idTag = document.getElementById('profileEditorIdTag');
  if (idTag) idTag.textContent = '';
  const creator = document.getElementById('newProfileCreator');
  if (creator) creator.style.display = 'none';
  const sec = document.getElementById('profileEditorSection');
  if (sec) sec.style.display = 'none';
  const body = document.getElementById('profileEditorBody');
  if (body) body.innerHTML = '';
  const empty = document.getElementById('profileDetailEmpty');
  if (empty) empty.style.display = 'block';
  if (!(opts && opts.skipRender) && lastDashboard) {
    prevProfilesDrawerKey = '';
    renderProfilesDrawer(lastDashboard, { force: true });
  }
}

function openNewProfilePanel(){
  if (!confirmDiscardUnsavedProfile()) return;
  if (typeof closeCliToolDrawer === 'function') closeCliToolDrawer({ skipRender: true });
  profilesSelectorScope = 'custom';
  syncProfilesScopeSwitchUi();
  selectedProfileEditId = '';
  forkSourceProfileId = '';
  profileToolSearch = '';
  profileEditorDraft = null;
  profileEditorCleanSnapshot = '';
  cliToolFormOpen = false;
  cliToolEditIndex = -1;
  cliToolDraft = null;
  const sec = document.getElementById('profileEditorSection');
  if (sec) sec.style.display = 'none';
  const body = document.getElementById('profileEditorBody');
  if (body) body.innerHTML = '';
  const heading = document.getElementById('profileDetailHeading');
  if (heading) heading.textContent = 'New Profile';
  const idTag = document.getElementById('profileEditorIdTag');
  if (idTag) idTag.textContent = '';
  const el = document.getElementById('newProfileCreator');
  if (el) el.style.display = 'flex';
  const inp = document.getElementById('newProfileNameInput');
  if (inp) inp.value = '';
  const cnt = document.getElementById('newProfileNameCount');
  if (cnt) cnt.textContent = '0/' + PROFILE_NAME_MAX_LEN;
  const descInp = document.getElementById('newProfileDescInput');
  if (descInp) descInp.value = '';
  const descCnt = document.getElementById('newProfileDescCount');
  if (descCnt) descCnt.textContent = '0/' + PROFILE_DESC_MAX_LEN;
  openProfileDetailDrawer('create');
  if (lastDashboard) {
    prevProfilesDrawerKey = '';
    renderProfilesDrawer(lastDashboard, { force: true });
  }
  if (inp) inp.focus();
}

function startForkBuiltInProfile(){
  if (!profileEditorDraft || !profileEditorDraft.builtIn) return;
  if (typeof closeCliToolDrawer === 'function') closeCliToolDrawer({ skipRender: true });
  const source = JSON.parse(JSON.stringify(profileEditorDraft));
  const st = getProfilesState(lastDashboard);
  const existing = st.profiles || {};
  const newId = generateCustomProfileId(existing);
  const forkName = (String(source.name || source.id) + ' - Fork').slice(0, PROFILE_NAME_MAX_LEN);
  const forkDesc = ('Modified from ' + String(source.name || source.id) + ' profile').slice(0, PROFILE_DESC_MAX_LEN);

  forkSourceProfileId = source.id;
  selectedProfileEditId = '';
  profileToolSearch = '';
  cliToolFormOpen = false;
  cliToolEditIndex = -1;
  cliToolDraft = null;

  profileEditorDraft = {
    ...source,
    id: newId,
    name: forkName,
    description: forkDesc,
    builtIn: false,
    modified: false,
    activatable: true
  };
  profileEditorCleanSnapshot = '';
  profilesSelectorScope = 'custom';
  syncProfilesScopeSwitchUi();
  profileDetailMode = 'fork';
  renderProfileEditor();
  if (lastDashboard) {
    prevProfilesDrawerKey = '';
    renderProfilesDrawer(lastDashboard, { force: true });
  }
  const nameInp = document.getElementById('profEditName');
  if (nameInp && typeof nameInp.focus === 'function') nameInp.focus();
}

function cancelForkBuiltInProfile(){
  if (typeof closeCliToolDrawer === 'function') closeCliToolDrawer({ skipRender: true });
  const srcId = forkSourceProfileId;
  forkSourceProfileId = '';
  if (srcId && lastDashboard) {
    const st = getProfilesState(lastDashboard);
    const srcProf = st.profiles && st.profiles[srcId];
    if (srcProf) {
      profilesSelectorScope = srcProf.builtIn ? 'builtin' : 'custom';
      syncProfilesScopeSwitchUi();
      loadProfileIntoEditor(srcProf);
      prevProfilesDrawerKey = '';
      renderProfilesDrawer(lastDashboard, { force: true });
      return;
    }
  }
  closeProfileDetailDrawer();
}

function setProfileEditorMsg(text, isOk){
  if (!text) return;
  const kind = isOk === 'warn' ? 'warn' : (isOk === 'info' ? 'info' : (isOk ? 'ok' : 'err'));
  if (typeof showToast === 'function') showToast(String(text), kind);
}

function setNewProfileMsg(text, isOk){
  if (!text) return;
  const kind = isOk === 'warn' ? 'warn' : (isOk === 'info' ? 'info' : (isOk ? 'ok' : 'err'));
  if (typeof showToast === 'function') showToast(String(text), kind);
}

function renderProfilesDrawer(d, opts){
  if (!d) return;
  const st = getProfilesState(d);
  const sum = d.profilesSummary || {};
  const allList = Array.isArray(st.profilesList) && st.profilesList.length
    ? st.profilesList
    : Object.values(st.profiles || {});
  const isCustomTab = profilesSelectorScope === 'custom';
  const filteredList = allList.filter(p => (isCustomTab ? !p.builtIn : !!p.builtIn));
  const activeId = st.activeProfileId || sum.activeProfileId || 'default';

  syncProfilesScopeSwitchUi();

  const replList = Array.isArray(d.replSessions) ? d.replSessions : [];
  const key = JSON.stringify([profilesSelectorScope, activeId, d.toolsCount, d.disableShell, d.readOnly, filteredList, selectedProfileEditId, profileDetailMode, replList]);
  if (!(opts && opts.force) && key === prevProfilesDrawerKey) return;
  prevProfilesDrawerKey = key;

  const cntEl = document.getElementById('profilesMetaCount');
  if (cntEl) cntEl.textContent = String(filteredList.length);

  const checkSvg = '<span class="profile-active-check" aria-label="Active"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg></span>';

  const listEl = document.getElementById('profilesList');
  if (listEl) {
    if (!filteredList.length) {
      listEl.innerHTML = '<div class="profile-selector-empty">' +
        (isCustomTab
          ? 'No custom profiles yet. Click <strong>+ New Profile</strong> below or <strong>Modify</strong> a built-in profile.'
          : 'No built-in profiles found.') +
        '</div>';
    } else {
      listEl.innerHTML = filteredList.map(p => {
        const isActive = p.id === activeId;
        const isSelected = profileDetailMode === 'edit' && p.id === selectedProfileEditId;
        return '<button type="button" role="option" aria-selected="' + (isSelected ? 'true' : 'false') + '" class="profile-selector-item' + (isActive ? ' is-active' : '') + (isSelected ? ' is-selected' : '') + '" data-profile-select="' + esc(p.id) + '" title="' + esc(p.name) + '">' +
          '<span class="profile-selector-name"><span class="profile-selector-name-text">' + esc(p.name) + '</span></span>' +
          (isActive ? checkSvg : '') +
          '</button>';
      }).join('');
      syncProfileSelectorMarquees();
    }
    syncProfileScrollBlurs(listEl);
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => syncProfileScrollBlurs(listEl));
  }

  if (profileDetailMode === 'fork') {
    syncProfileHeaderButtons(d);
    return;
  }

  if (selectedProfileEditId) {
    const liveMatch = (st.profiles && st.profiles[selectedProfileEditId]) || null;
    if (!liveMatch) {
      closeProfileDetailDrawer({ skipRender: true });
    } else if (!profileEditorDraft || profileEditorDraft.id !== selectedProfileEditId) {
      loadProfileIntoEditor(liveMatch);
    } else {
      profileEditorDraft.modified = false;
      profileEditorDraft.activatable = liveMatch.activatable;
      syncProfileHeaderButtons(d);
      if (profileEditorDraft.kind === 'cli_restricted') {
        const sub = document.getElementById('profCliSubpanel');
        if (sub && !cliToolFormOpen) {
          sub.innerHTML = renderCliToolsSubpanelInnerHtml(profileEditorDraft, d, !!profileEditorDraft.builtIn);
        }
      }
    }
  } else {
    syncProfileHeaderButtons(d);
  }
}

function loadProfileIntoEditor(profile){
  if (!profile) return;
  if (typeof closeCliToolDrawer === 'function') closeCliToolDrawer({ skipRender: true });
  selectedProfileEditId = profile.id;
  forkSourceProfileId = '';
  profileToolSearch = '';
  profileEditorDraft = JSON.parse(JSON.stringify(profile));
  cliToolFormOpen = false;
  cliToolEditIndex = -1;
  cliToolDraft = null;
  if (!profileEditorDraft.toolPolicy) profileEditorDraft.toolPolicy = { mode: 'all_except_disabled', tools: [] };
  if (profileEditorDraft.kind === 'csharp' && !profileEditorDraft.csharpConfig) {
    profileEditorDraft.csharpConfig = { dotnetPath: 'dotnet', defaultConfiguration: 'Debug', defaultTarget: '' };
  }
  if (profileEditorDraft.kind === 'rust' && !profileEditorDraft.rustConfig) {
    profileEditorDraft.rustConfig = { cargoPath: 'cargo', defaultRelease: false, defaultManifestPath: '', allTargets: false };
  }
  if (profileEditorDraft.kind === 'node' && !profileEditorDraft.nodeConfig) {
    profileEditorDraft.nodeConfig = { packageManager: 'npm', pmPath: '', nodePath: 'node', defaultWorkspaceDir: '' };
  }
  if (profileEditorDraft.kind === 'python' && !profileEditorDraft.pythonConfig) {
    profileEditorDraft.pythonConfig = { pythonPath: 'python', defaultTestPath: '', typechecker: 'pyright' };
  }
  if (profileEditorDraft.kind === 'cli_restricted' && !Array.isArray(profileEditorDraft.cliTools)) {
    profileEditorDraft.cliTools = [];
  }
  profileDetailMode = 'edit';
  profileEditorCleanSnapshot = getProfileEditorSnapshot();
  renderProfileEditor();
  if (profileEditorDraft.kind === 'cli_restricted') {
    refreshProfilesMetaFromApi();
  }
}

function renderCliArgsPreviewHtml(rawText){
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return '<span class="muted" style="font-size:10.5px;">No default arguments (AI passes args/command per call)</span>';
  try {
    const tokens = parsePresetCommand(trimmed);
    return tokens.map(tok => '<span class="preset-chip">' + esc(tok) + '</span>').join('');
  } catch (e) {
    return '<span style="color:var(--err-text);font-size:10.5px;">' + esc(e.message) + '</span>';
  }
}

function renderCliToolDrawerBodyHtml(){
  const c = cliToolDraft || defaultCliToolDraft();
  const isShell = isShellBinaryClientPath(c.executablePath);
  const baseName = c.executablePath ? c.executablePath.replace(/\\/g, '/').split('/').pop() : '';
  const shellWarnHtml = isShell
    ? '<div class="cli-shell-warn">' +
        '<div><strong>Warning:</strong> <code>' + esc(baseName) + '</code> is a general shell interpreter. Allowlisting it bypasses CLI Sandbox restrictions and grants arbitrary command execution.</div>' +
        '<label class="check-pill" style="color:var(--err-text);font-size:11px;">' +
          '<input type="checkbox" id="cliFormAllowShell"' + (c.allowShellBinary ? ' checked' : '') + '>' +
          '<span>I understand the risk and explicitly allow this shell interpreter</span>' +
        '</label>' +
      '</div>'
    : '';

  return '<div id="cliToolFormMsg" class="profile-form-msg"></div>' +
    '<div>' +
      '<label class="profile-field-label" for="cliFormId">Identifier</label>' +
      '<input type="text" class="input-text mono" id="cliFormId" maxlength="64" value="' + esc(c.identifier) + '" placeholder="e.g. mby, melomg">' +
    '</div>' +
    '<div>' +
      '<label class="profile-field-label" for="cliFormPath">Executable Path</label>' +
      '<div class="input-row">' +
        '<input type="text" class="input-text mono" id="cliFormPath" maxlength="1024" value="' + esc(c.executablePath) + '" placeholder="Full path to .exe or CLI binary">' +
        '<button type="button" class="btn" style="padding:0 12px;font-size:11.5px;" data-cli-browse="1">Browse</button>' +
      '</div>' +
    '</div>' +
    '<div id="cliShellWarnSlot">' + shellWarnHtml + '</div>' +
    '<div>' +
      '<label class="profile-field-label">Execution Mode</label>' +
      '<div class="tun-group" style="margin-bottom:6px;">' +
        '<button type="button" class="tun-btn' + (c.mode === 'oneshot' ? ' active' : '') + '" data-cli-mode="oneshot">One-Shot</button>' +
        '<button type="button" class="tun-btn' + (c.mode === 'repl' ? ' active' : '') + '" data-cli-mode="repl">REPL</button>' +
        '<button type="button" class="tun-btn' + (c.mode === 'auto' ? ' active' : '') + '" data-cli-mode="auto">Auto</button>' +
      '</div>' +
      '<div class="cli-mode-hint" id="cliModeHint">' + esc(cliModeHelpText(c.mode)) + '</div>' +
    '</div>' +
    '<div>' +
      '<label class="profile-field-label" for="cliFormDefaultArgs">Default Arguments (optional, prepended on every launch)</label>' +
      '<input type="text" class="input-text mono" id="cliFormDefaultArgs" maxlength="1000" value="' + esc(c.defaultArgsText || '') + '" placeholder="e.g. -u -i or --no-ansi">' +
      '<div class="preset-argv-chips" id="cliFormArgsPreview" style="margin-top:6px;">' + renderCliArgsPreviewHtml(c.defaultArgsText) + '</div>' +
    '</div>' +
    '<div>' +
      '<label class="profile-field-label" for="cliFormDesc">Description (shown to AI in available_paths)</label>' +
      '<input type="text" class="input-text" id="cliFormDesc" maxlength="200" value="' + esc(c.description || '') + '" placeholder="What this CLI tool does">' +
    '</div>' +
    '<div class="cli-drawer-divider"></div>' +
    '<div class="cli-drawer-adv-title">Advanced REPL / Timeout Options</div>' +
    '<div class="cli-adv-grid">' +
      '<div>' +
        '<label class="profile-field-label" for="cliFormPrompt">Prompt Regex (optional)</label>' +
        '<input type="text" class="input-text mono" id="cliFormPrompt" maxlength="200" value="' + esc(c.promptPattern || '') + '" placeholder="e.g. ^>>>\\s*$">' +
      '</div>' +
      '<div>' +
        '<label class="profile-field-label" for="cliFormExitCmd">Exit Command</label>' +
        '<input type="text" class="input-text mono" id="cliFormExitCmd" maxlength="64" value="' + esc(c.exitCommand ?? 'exit') + '" placeholder="exit">' +
      '</div>' +
      '<div>' +
        '<label class="profile-field-label" for="cliFormIdleMs">Idle Settle (ms)</label>' +
        '<input type="number" class="input-text mono" id="cliFormIdleMs" min="100" max="10000" value="' + esc(c.idleTimeoutMs ?? 500) + '">' +
      '</div>' +
      '<div>' +
        '<label class="profile-field-label" for="cliFormNoOutMs">No-Output Settle (ms)</label>' +
        '<input type="number" class="input-text mono" id="cliFormNoOutMs" min="300" max="15000" value="' + esc(c.noOutputSettleMs ?? 1200) + '">' +
      '</div>' +
      '<div>' +
        '<label class="profile-field-label" for="cliFormProbeMs">Auto Probe Window (ms)</label>' +
        '<input type="number" class="input-text mono" id="cliFormProbeMs" min="300" max="10000" value="' + esc(c.probeMs ?? 1500) + '">' +
      '</div>' +
      '<div>' +
        '<label class="profile-field-label" for="cliFormTimeoutMs">Hard Timeout (ms)</label>' +
        '<input type="number" class="input-text mono" id="cliFormTimeoutMs" min="1000" max="300000" value="' + esc(c.timeoutMs ?? 60000) + '">' +
      '</div>' +
      '<div>' +
        '<label class="profile-field-label" for="cliFormMaxIdleMin">Max Idle Session (min)</label>' +
        '<input type="number" class="input-text mono" id="cliFormMaxIdleMin" min="1" max="60" value="' + esc(c.maxSessionIdleMin ?? 10) + '">' +
      '</div>' +
    '</div>';
}

function openCliToolDrawer(editIndex){
  if (!profileEditorDraft || (profileEditorDraft.builtIn && profileDetailMode !== 'fork')) return;
  const idx = Number.isInteger(editIndex) ? editIndex : -1;
  if (idx >= 0) {
    const entry = (profileEditorDraft.cliTools || [])[idx];
    if (!entry) return;
    cliToolEditIndex = idx;
    cliToolDraft = {
      identifier: entry.identifier || '',
      executablePath: entry.executablePath || '',
      mode: entry.mode || 'oneshot',
      defaultArgsText: formatArgsArrayToInput(entry.defaultArgs),
      description: entry.description || '',
      promptPattern: entry.promptPattern || '',
      idleTimeoutMs: entry.idleTimeoutMs ?? 500,
      noOutputSettleMs: entry.noOutputSettleMs ?? 1200,
      probeMs: entry.probeMs ?? 1500,
      exitCommand: entry.exitCommand ?? 'exit',
      timeoutMs: entry.timeoutMs ?? 60000,
      maxSessionIdleMin: Math.max(1, Math.round((Number(entry.maxSessionIdleMs) || 600000) / 60000)),
      enabled: entry.enabled !== false,
      allowShellBinary: !!entry.allowShellBinary
    };
  } else {
    cliToolEditIndex = -1;
    cliToolDraft = defaultCliToolDraft();
  }
  cliToolFormOpen = true;
  const titleEl = document.getElementById('cliToolDrawerTitle');
  if (titleEl) titleEl.textContent = cliToolEditIndex >= 0 ? 'Edit CLI Tool' : 'Add CLI Tool';
  const bodyEl = document.getElementById('cliToolDrawerBody');
  if (bodyEl) {
    bodyEl.innerHTML = renderCliToolDrawerBodyHtml();
    bodyEl.scrollTop = 0;
  }
  const drawer = document.getElementById('cliToolDrawer');
  const ov = document.getElementById('cliToolDrawerOverlay');
  if (drawer) {
    drawer.classList.add('open');
    drawer.setAttribute('aria-hidden', 'false');
  }
  if (ov) ov.style.display = 'block';
  syncBodyScrollLock();
  const idInp = document.getElementById('cliFormId');
  if (idInp && typeof idInp.focus === 'function') idInp.focus();
}

function closeCliToolDrawer(){
  cliToolFormOpen = false;
  cliToolEditIndex = -1;
  cliToolDraft = null;
  const drawer = document.getElementById('cliToolDrawer');
  if (drawer) {
    drawer.classList.remove('open');
    drawer.setAttribute('aria-hidden', 'true');
  }
  const ov = document.getElementById('cliToolDrawerOverlay');
  if (ov) ov.style.display = 'none';
  const bodyEl = document.getElementById('cliToolDrawerBody');
  if (bodyEl) bodyEl.innerHTML = '';
  syncBodyScrollLock();
}

function renderCliToolsSubpanelInnerHtml(p, d, isReadOnly){
  const list = Array.isArray(p.cliTools) ? p.cliTools : [];
  const repls = Array.isArray(d && d.replSessions) ? d.replSessions : [];
  const replByKey = new Map(repls.map(r => [String(r.key || '').toLowerCase(), r]));
  const readOnly = !!isReadOnly;

  const cardsHtml = list.length
    ? '<div class="cli-tool-list">' + list.map((entry, idx) => {
        const key = (p.id + '::' + String(entry.identifier || '').toLowerCase()).toLowerCase();
        const repl = replByKey.get(key) || null;
        const diskStatus = cliPathStatusesCache[key];
        const statusPill = diskStatus === 'ready'
          ? '<span class="pill ok">Ready</span>'
          : (diskStatus === 'missing on disk'
            ? '<span class="pill err">File Not Found</span>'
            : '');
        const replPill = repl
          ? '<span class="cli-repl-pill">REPL Running · PID ' + esc(repl.pid) +
              '<button type="button" class="btn" style="padding:1px 6px;font-size:9.5px;margin-left:3px;" data-cli-repl-logs="' + esc(repl.key) + '">Logs</button>' +
              '<button type="button" class="btn btn-danger-ghost" style="padding:1px 6px;font-size:9.5px;margin-left:2px;" data-cli-repl-stop="' + esc(repl.key) + '">Stop</button>' +
            '</span>'
          : '';
        const enabled = entry.enabled !== false;
        const argsChip = (Array.isArray(entry.defaultArgs) && entry.defaultArgs.length)
          ? '<span class="mono muted" style="font-size:10px;">args: ' + esc(entry.defaultArgs.join(' ')) + '</span>'
          : '';
        return '<div class="cli-tool-card' + (enabled ? '' : ' is-muted') + (readOnly ? ' is-readonly' : '') + '">' +
          '<div class="cli-tool-head">' +
            '<div class="cli-tool-title">' +
              '<span class="mono">' + esc(entry.identifier) + '</span>' +
              '<span class="pill info">' + esc(cliModeLabel(entry.mode)) + '</span>' +
              statusPill +
              (!enabled ? '<span class="pill err">Disabled</span>' : '') +
              replPill +
            '</div>' +
            (!readOnly
              ? '<div class="cli-tool-actions">' +
                  '<button type="button" class="btn" style="padding:2px 8px;font-size:10.5px;" data-cli-edit="' + idx + '">Edit</button>' +
                  '<button type="button" class="btn" style="padding:2px 8px;font-size:10.5px;" data-cli-toggle="' + idx + '">' + (enabled ? 'Disable' : 'Enable') + '</button>' +
                  '<button type="button" class="btn btn-danger-ghost" style="padding:2px 8px;font-size:10.5px;" data-cli-delete="' + idx + '">Delete</button>' +
                '</div>'
              : '') +
          '</div>' +
          '<div class="cli-tool-path" title="' + esc(entry.executablePath) + '">' + esc(entry.executablePath) + '</div>' +
          (entry.description || argsChip
            ? '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;font-size:11px;color:var(--muted);">' +
                (entry.description ? '<span>' + esc(entry.description) + '</span>' : '') +
                argsChip +
              '</div>'
            : '') +
        '</div>';
      }).join('') + '</div>'
    : (readOnly
        ? '<input type="text" class="input-text" value="No CLI executables configured" disabled aria-label="Allowed CLI Tools">'
        : '<div class="muted" style="font-size:11.5px;line-height:1.45;">No CLI executables configured yet. Click <strong>+ Add CLI</strong> to allowlist a local executable for <code>available_paths</code> and <code>execute</code>.</div>');

  return '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">' +
      '<div class="profile-subpanel-title">Allowed CLI Tools (' + list.length + ')</div>' +
      (!readOnly
        ? '<button type="button" class="btn btn-primary" style="padding:3px 9px;font-size:11px;" data-cli-add="1">+ Add CLI</button>'
        : '') +
    '</div>' +
    cardsHtml;
}

function syncCliToolDraftFromInputs(){
  if (!cliToolDraft) return;
  const g = (id) => document.getElementById(id);
  if (g('cliFormId')) cliToolDraft.identifier = g('cliFormId').value.trim();
  if (g('cliFormPath')) cliToolDraft.executablePath = g('cliFormPath').value.trim();
  if (g('cliFormDefaultArgs')) cliToolDraft.defaultArgsText = g('cliFormDefaultArgs').value;
  if (g('cliFormDesc')) cliToolDraft.description = g('cliFormDesc').value.trim();
  if (g('cliFormPrompt')) cliToolDraft.promptPattern = g('cliFormPrompt').value.trim();
  if (g('cliFormExitCmd')) cliToolDraft.exitCommand = g('cliFormExitCmd').value.trim();
  if (g('cliFormIdleMs')) cliToolDraft.idleTimeoutMs = Number(g('cliFormIdleMs').value) || 500;
  if (g('cliFormNoOutMs')) cliToolDraft.noOutputSettleMs = Number(g('cliFormNoOutMs').value) || 1200;
  if (g('cliFormProbeMs')) cliToolDraft.probeMs = Number(g('cliFormProbeMs').value) || 1500;
  if (g('cliFormTimeoutMs')) cliToolDraft.timeoutMs = Number(g('cliFormTimeoutMs').value) || 60000;
  if (g('cliFormMaxIdleMin')) cliToolDraft.maxSessionIdleMin = Number(g('cliFormMaxIdleMin').value) || 10;
  if (g('cliFormAllowShell')) cliToolDraft.allowShellBinary = !!g('cliFormAllowShell').checked;
}

function applyCliToolFormToDraft(){
  if (!profileEditorDraft || !cliToolDraft || (profileEditorDraft.builtIn && profileDetailMode !== 'fork')) return;
  syncCliToolDraftFromInputs();
  const msgEl = document.getElementById('cliToolFormMsg');
  const setErr = (m) => { if (msgEl) { msgEl.textContent = m; msgEl.style.color = 'var(--err)'; } };

  const id = cliToolDraft.identifier;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(id)) {
    return setErr('Identifier must start with a letter/digit and use only letters, digits, ., _, :, - (max 64 chars).');
  }
  const execPath = cliToolDraft.executablePath;
  if (!execPath || !(/^([A-Za-z]:[\\/]|\\\\|\/)/.test(execPath))) {
    return setErr('Executable path must be an absolute path (use Browse or paste a full path).');
  }
  if (isShellBinaryClientPath(execPath) && !cliToolDraft.allowShellBinary) {
    return setErr('Check the warning confirmation box to explicitly allow a shell interpreter binary.');
  }
  let defaultArgs = [];
  if (cliToolDraft.defaultArgsText && cliToolDraft.defaultArgsText.trim()) {
    try {
      defaultArgs = parsePresetCommand(cliToolDraft.defaultArgsText);
    } catch (e) {
      return setErr('Default arguments error: ' + e.message);
    }
  }
  const list = Array.isArray(profileEditorDraft.cliTools) ? profileEditorDraft.cliTools : [];
  const dupIdx = list.findIndex((it, idx) => idx !== cliToolEditIndex && String(it.identifier || '').toLowerCase() === id.toLowerCase());
  if (dupIdx >= 0) {
    return setErr('Identifier "' + id + '" is already used in this profile.');
  }

  const maxIdleMin = Math.min(60, Math.max(1, Math.round(Number(cliToolDraft.maxSessionIdleMin) || 10)));
  const entry = {
    identifier: id,
    executablePath: execPath,
    mode: cliToolDraft.mode || 'oneshot',
    defaultArgs,
    promptPattern: cliToolDraft.promptPattern || '',
    idleTimeoutMs: Math.min(10000, Math.max(100, Math.round(Number(cliToolDraft.idleTimeoutMs) || 500))),
    noOutputSettleMs: Math.min(15000, Math.max(300, Math.round(Number(cliToolDraft.noOutputSettleMs) || 1200))),
    probeMs: Math.min(10000, Math.max(300, Math.round(Number(cliToolDraft.probeMs) || 1500))),
    exitCommand: cliToolDraft.exitCommand ?? 'exit',
    timeoutMs: Math.min(300000, Math.max(1000, Math.round(Number(cliToolDraft.timeoutMs) || 60000))),
    maxSessionIdleMs: maxIdleMin * 60000,
    description: cliToolDraft.description || '',
    enabled: cliToolDraft.enabled !== false,
    ...(cliToolDraft.allowShellBinary ? { allowShellBinary: true } : {})
  };

  if (cliToolEditIndex >= 0 && cliToolEditIndex < list.length) {
    list[cliToolEditIndex] = entry;
  } else {
    list.push(entry);
  }
  profileEditorDraft.cliTools = list;
  closeCliToolDrawer();
  const sub = document.getElementById('profCliSubpanel');
  if (sub) sub.innerHTML = renderCliToolsSubpanelInnerHtml(profileEditorDraft, lastDashboard);
  setProfileEditorMsg('CLI list updated in draft — click "Save" to persist.', true);
}

async function browseCliExecutablePath(btn){
  if (btn) btn.disabled = true;
  try {
    const curPath = (document.getElementById('cliFormPath')?.value || '').trim();
    const res = await fetch('/api/pick-file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify(curPath ? { workspaceId: selectedWorkspaceId, initialDir: curPath } : { workspaceId: selectedWorkspaceId })
    });
    const d = await res.json();
    if (d && d.status === 'ok' && d.path) {
      const inp = document.getElementById('cliFormPath');
      if (inp) inp.value = d.path;
      const idInp = document.getElementById('cliFormId');
      if (idInp && !idInp.value.trim()) {
        const base = d.path.replace(/\\/g, '/').split('/').pop() || '';
        const stem = base.replace(/\.(exe|cmd|bat|com|sh|ps1)$/i, '').replace(/[^A-Za-z0-9._:-]+/g, '-').slice(0, 40);
        if (stem && /^[A-Za-z0-9]/.test(stem)) idInp.value = stem.toLowerCase();
      }
      syncCliToolDraftFromInputs();
      const warnSlot = document.getElementById('cliShellWarnSlot');
      if (warnSlot && cliToolDraft) {
        const isShell = isShellBinaryClientPath(cliToolDraft.executablePath);
        const bn = cliToolDraft.executablePath.replace(/\\/g, '/').split('/').pop() || '';
        warnSlot.innerHTML = isShell
          ? '<div class="cli-shell-warn">' +
              '<div><strong>Warning:</strong> <code>' + esc(bn) + '</code> is a general shell interpreter. Allowlisting it bypasses CLI Sandbox restrictions and grants arbitrary command execution.</div>' +
              '<label class="check-pill" style="color:var(--err-text);font-size:11px;">' +
                '<input type="checkbox" id="cliFormAllowShell"' + (cliToolDraft.allowShellBinary ? ' checked' : '') + '>' +
                '<span>I understand the risk and explicitly allow this shell interpreter</span>' +
              '</label>' +
            '</div>'
          : '';
      }
    }
  } catch (e) {
    const msgEl = document.getElementById('cliToolFormMsg');
    if (msgEl) { msgEl.textContent = 'File picker failed: ' + e.message; msgEl.style.color = 'var(--err)'; }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function stopCliReplSession(key, btn){
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/cli/repl-stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ workspaceId: selectedWorkspaceId, key })
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Failed to stop REPL');
    showToast('Stopped REPL session.', 'ok');
    prevProfilesDrawerKey = '';
    await tick();
    renderProfilesDrawer(lastDashboard, { force: true });
    if (profileEditorDraft && profileEditorDraft.kind === 'cli_restricted') {
      const sub = document.getElementById('profCliSubpanel');
      const isRo = !!profileEditorDraft.builtIn && profileDetailMode !== 'fork';
      if (sub && !cliToolFormOpen) sub.innerHTML = renderCliToolsSubpanelInnerHtml(profileEditorDraft, lastDashboard, isRo);
    }
  } catch (e) {
    showToast('Failed to stop REPL session: ' + e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function getEligibleToolsForDraft(draft, d){
  const allTools = (d && Array.isArray(d.allTools)) ? d.allTools : [];
  return allTools.filter(t => !Array.isArray(t.profileKinds) || t.profileKinds.includes(draft.kind));
}

function getEffectiveAllowSet(draft, eligible){
  const mode = draft.toolPolicy?.mode || 'all_except_disabled';
  if (mode !== 'allowlist') {
    return new Set(eligible.map(t => t.name));
  }
  return new Set(Array.isArray(draft.toolPolicy?.tools) ? draft.toolPolicy.tools : []);
}

function getToolPolicySummaryLabel(draft, d){
  const eligible = getEligibleToolsForDraft(draft, d);
  const mode = draft.toolPolicy?.mode || 'all_except_disabled';
  if (mode === 'allowlist') {
    const allowSet = new Set(Array.isArray(draft.toolPolicy?.tools) ? draft.toolPolicy.tools : []);
    const cnt = eligible.length ? eligible.filter(t => allowSet.has(t.name)).length : allowSet.size;
    return 'Allowlist (' + cnt + (eligible.length ? '/' + eligible.length : '') + ' tools)';
  }
  return 'All Eligible (' + eligible.length + ' tools)';
}

function getSortedEligibleTools(draft, d){
  const eligible = getEligibleToolsForDraft(draft, d);
  const cats = (d && Array.isArray(d.toolCategories))
    ? d.toolCategories
    : ['File Read', 'File Write', 'Git', 'Web', 'Shell', 'C# / .NET', 'Rust / Cargo', 'Node.js / TS', 'Python', 'CLI', 'Workflow'];
  const catRank = new Map();
  cats.forEach((c, idx) => catRank.set(c, idx));
  return eligible
    .map((t, idx) => ({ t, idx, rank: catRank.has(t.category) ? catRank.get(t.category) : cats.length }))
    .sort((a, b) => (a.rank - b.rank) || (a.idx - b.idx))
    .map(x => x.t);
}

function renderProfileToolMatrixGridHtml(draft, d, isReadOnly){
  const eligible = getSortedEligibleTools(draft, d);
  const cats = (d && Array.isArray(d.toolCategories)) ? d.toolCategories : ['File Read', 'File Write', 'Git', 'Web', 'Shell', 'C# / .NET', 'Rust / Cargo', 'Node.js / TS', 'Python', 'CLI', 'Workflow'];
  const allowSet = getEffectiveAllowSet(draft, eligible);
  const readOnly = !!isReadOnly;
  const disAttr = readOnly ? ' disabled' : '';

  const usedCats = [];
  for (const c of cats) if (eligible.some(t => t.category === c)) usedCats.push(c);
  for (const t of eligible) if (!usedCats.includes(t.category || 'Other')) usedCats.push(t.category || 'Other');

  const chipsHtml = '<div class="cat-chips" style="margin-bottom:6px;">' + usedCats.map(cat => {
    const inCat = eligible.filter(t => (t.category || 'Other') === cat);
    const checkedCnt = inCat.filter(t => allowSet.has(t.name)).length;
    const allOn = inCat.length > 0 && checkedCnt === inCat.length;
    const cls = allOn ? 'on' : (checkedCnt > 0 ? 'partial' : 'off');
    const catCls = CATEGORY_ICON_CLASS[cat] ? ' cat-' + CATEGORY_ICON_CLASS[cat] : '';
    return '<button type="button" class="cat-chip' + catCls + ' ' + cls + '" data-prof-matrix-cat="' + esc(cat) + '" data-prof-matrix-next="' + (allOn ? '0' : '1') + '"' + disAttr + '>' +
      esc(cat) + ' (' + checkedCnt + '/' + inCat.length + ')</button>';
  }).join('') + '</div>';

  const q = String(profileToolSearch || '').trim().toLowerCase();
  const isMatch = (t) => !q ||
    String(t.name || '').toLowerCase().includes(q) ||
    String(t.friendlyName || '').toLowerCase().includes(q) ||
    String(t.category || '').toLowerCase().includes(q);
  const ordered = q
    ? [...eligible.filter(isMatch), ...eligible.filter(t => !isMatch(t))]
    : eligible;

  const gridHtml = '<div class="profile-tool-grid">' + ordered.map(t => {
    const isChecked = allowSet.has(t.name);
    const matched = isMatch(t);
    const shellBlocked = draft.shellPolicy === 'disabled' && (t.name === 'execute_command' || t.name === 'background_job');
    const statusBadge = t.disabled
      ? ' <span class="pill err" title="Currently disabled globally in Registered Tools">global off</span>'
      : (shellBlocked ? ' <span class="pill" style="background:rgba(255,255,255,.06);color:var(--muted);" title="Blocked by Force General Shell OFF">shell off</span>' : '');
    const itemCls = 'profile-tool-item' +
      (isChecked ? ' is-checked' : '') +
      (t.disabled ? ' is-disabled' : '') +
      (readOnly ? ' is-readonly' : '') +
      (!matched ? ' is-filter-muted' : '');
    const tip = t.friendlyName ? (t.friendlyName + (t.summary ? ' — ' + t.summary : '')) : t.name;
    return '<label class="' + itemCls + '" title="' + esc(tip) + '">' +
      '<span class="profile-tool-item-left">' +
        '<input type="checkbox" data-prof-matrix-tool="' + esc(t.name) + '"' + (isChecked ? ' checked' : '') + disAttr + '>' +
        toolIconSvg(t.name) +
        '<span class="profile-tool-item-name">' + esc(t.name) + '</span>' +
      '</span>' +
      statusBadge +
      '</label>';
  }).join('') + '</div>';

  return chipsHtml + gridHtml;
}

function renderProfileToolMatrixHtml(draft, d, isReadOnly){
  const mode = draft.toolPolicy?.mode || 'all_except_disabled';
  const readOnly = !!isReadOnly;
  const disAttr = readOnly ? ' disabled' : '';
  const allEligibleChecked = mode !== 'allowlist';

  return '<div class="tool-access-toolbar">' +
      '<div class="tool-access-toolbar-left">' +
        '<label class="check-pill prof-all-eligible-check">' +
          '<input type="checkbox" id="profToolAllEligibleCb"' + (allEligibleChecked ? ' checked' : '') + disAttr + '>' +
          '<span>All Eligible</span>' +
        '</label>' +
        (!readOnly
          ? '<button type="button" class="btn" style="padding:4px 9px;font-size:11px;" data-prof-matrix-clear="1">Clear</button>'
          : '') +
      '</div>' +
      '<div class="tool-access-toolbar-right">' +
        '<input type="search" id="profToolSearchInput" class="input-text tool-access-search" placeholder="Filter tools…" value="' + esc(profileToolSearch) + '">' +
      '</div>' +
    '</div>' +
    '<div id="profToolMatrixInner">' + renderProfileToolMatrixGridHtml(draft, d, readOnly) + '</div>';
}

function refreshProfileToolMatrixOnly(){
  if (!profileEditorDraft) return;
  const isReadOnly = !!profileEditorDraft.builtIn && profileDetailMode !== 'fork';
  const mode = profileEditorDraft.toolPolicy?.mode || 'all_except_disabled';
  const allCb = document.getElementById('profToolAllEligibleCb');
  if (allCb) allCb.checked = mode !== 'allowlist';
  const inner = document.getElementById('profToolMatrixInner');
  if (inner) {
    inner.innerHTML = renderProfileToolMatrixGridHtml(profileEditorDraft, lastDashboard, isReadOnly);
  }
  syncProfileScrollBlurs();
}

function renderProfileEditor(){
  const sec = document.getElementById('profileEditorSection');
  const body = document.getElementById('profileEditorBody');
  const heading = document.getElementById('profileDetailHeading');
  const idTag = document.getElementById('profileEditorIdTag');
  const creator = document.getElementById('newProfileCreator');
  if (!sec || !body) return;
  if (!profileEditorDraft) {
    sec.style.display = 'none';
    body.innerHTML = '';
    syncProfileHeaderButtons();
    return;
  }
  const p = profileEditorDraft;
  const isFork = profileDetailMode === 'fork';
  const isReadOnly = !!p.builtIn && !isFork;
  const disAttr = isReadOnly ? ' disabled' : '';

  if (creator) creator.style.display = 'none';
  sec.style.display = 'block';
  sec.classList.toggle('profile-editor-readonly', isReadOnly);
  if (heading) heading.textContent = p.name || 'Untitled Profile';
  if (idTag) idTag.textContent = p.id;
  openProfileDetailDrawer(isFork ? 'fork' : 'edit');

  let kindSettingsHtml = '';
  if (p.kind === 'csharp') {
    kindSettingsHtml =
      '<div class="sec-section">' +
        '<div class="sec-title"><span style="color:var(--gold);">C# / .NET Settings</span></div>' +
        '<div class="profile-editor-fields">' +
          '<div>' +
            '<label class="profile-field-label" for="profEditDotnetPath">dotnet Executable Path</label>' +
            '<div class="input-row">' +
              '<input type="text" class="input-text mono" id="profEditDotnetPath" maxlength="500" value="' + esc(p.csharpConfig?.dotnetPath || 'dotnet') + '" placeholder="dotnet or full path to dotnet.exe"' + disAttr + '>' +
              (!isReadOnly ? '<button type="button" class="btn" style="padding:0 12px;font-size:11.5px;" onclick="browseProfileDotnetPath(this)">Browse</button>' : '') +
            '</div>' +
          '</div>' +
          '<div class="preset-form-row">' +
            '<div style="flex:0 0 150px;">' +
              '<label class="profile-field-label" for="profEditDotnetCfg">Default Configuration</label>' +
              '<select class="input-text profile-select" id="profEditDotnetCfg"' + disAttr + '>' +
                '<option value="Debug"' + ((p.csharpConfig?.defaultConfiguration || 'Debug') === 'Debug' ? ' selected' : '') + '>Debug</option>' +
                '<option value="Release"' + (p.csharpConfig?.defaultConfiguration === 'Release' ? ' selected' : '') + '>Release</option>' +
              '</select>' +
            '</div>' +
            '<div style="flex:1;min-width:170px;">' +
              '<label class="profile-field-label" for="profEditDotnetTarget">Default .sln / .csproj (optional)</label>' +
              '<input type="text" class="input-text mono" id="profEditDotnetTarget" maxlength="300" value="' + esc(p.csharpConfig?.defaultTarget || '') + '" placeholder="e.g. App.sln or src/App.csproj"' + disAttr + '>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>';
  } else if (p.kind === 'rust') {
    kindSettingsHtml =
      '<div class="sec-section">' +
        '<div class="sec-title"><span style="color:var(--ico-rust);">Rust / Cargo Settings</span></div>' +
        '<div class="profile-editor-fields">' +
          '<div>' +
            '<label class="profile-field-label" for="profEditCargoPath">cargo Executable Path</label>' +
            '<div class="input-row">' +
              '<input type="text" class="input-text mono" id="profEditCargoPath" maxlength="500" value="' + esc(p.rustConfig?.cargoPath || 'cargo') + '" placeholder="cargo or full path to cargo.exe"' + disAttr + '>' +
              (!isReadOnly ? '<button type="button" class="btn" style="padding:0 12px;font-size:11.5px;" onclick="browseProfilePathInput(\'profEditCargoPath\', this, \'cargo\')">Browse</button>' : '') +
            '</div>' +
          '</div>' +
          '<div>' +
            '<label class="profile-field-label" for="profEditRustManifest">Default Cargo.toml (optional)</label>' +
            '<input type="text" class="input-text mono" id="profEditRustManifest" maxlength="300" value="' + esc(p.rustConfig?.defaultManifestPath || '') + '" placeholder="e.g. Cargo.toml or crates/app/Cargo.toml"' + disAttr + '>' +
          '</div>' +
          '<div class="toggle-group">' +
            '<div class="toggle-item" style="padding:6px 0;">' +
              '<div class="toggle-meta">' +
                '<div class="t-title">Default to --release</div>' +
                '<div class="t-desc">Run cargo check, build, and test in release mode unless overridden per call</div>' +
              '</div>' +
              '<label class="switch"><input type="checkbox" id="profEditRustRelease"' + (p.rustConfig?.defaultRelease ? ' checked' : '') + disAttr + '><span class="slider"></span></label>' +
            '</div>' +
            '<div class="toggle-item" style="padding:6px 0;">' +
              '<div class="toggle-meta">' +
                '<div class="t-title">Default to --all-targets</div>' +
                '<div class="t-desc">Include tests, benches, and examples in cargo check and cargo clippy</div>' +
              '</div>' +
              '<label class="switch"><input type="checkbox" id="profEditRustAllTargets"' + (p.rustConfig?.allTargets ? ' checked' : '') + disAttr + '><span class="slider"></span></label>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>';
  } else if (p.kind === 'node') {
    const pm = p.nodeConfig?.packageManager || 'npm';
    kindSettingsHtml =
      '<div class="sec-section">' +
        '<div class="sec-title"><span style="color:var(--ico-node);">Node.js / TS Settings</span></div>' +
        '<div class="profile-editor-fields">' +
          '<div class="preset-form-row">' +
            '<div style="flex:0 0 150px;">' +
              '<label class="profile-field-label" for="profEditNodePm">Package Manager</label>' +
              '<select class="input-text profile-select" id="profEditNodePm"' + disAttr + '>' +
                '<option value="npm"' + (pm === 'npm' ? ' selected' : '') + '>npm</option>' +
                '<option value="pnpm"' + (pm === 'pnpm' ? ' selected' : '') + '>pnpm</option>' +
                '<option value="yarn"' + (pm === 'yarn' ? ' selected' : '') + '>yarn</option>' +
                '<option value="bun"' + (pm === 'bun' ? ' selected' : '') + '>bun</option>' +
              '</select>' +
            '</div>' +
            '<div style="flex:1;min-width:170px;">' +
              '<label class="profile-field-label" for="profEditNodeDir">Default Workspace Subdir (optional)</label>' +
              '<input type="text" class="input-text mono" id="profEditNodeDir" maxlength="300" value="' + esc(p.nodeConfig?.defaultWorkspaceDir || '') + '" placeholder="e.g. packages/web"' + disAttr + '>' +
            '</div>' +
          '</div>' +
          '<div>' +
            '<label class="profile-field-label" for="profEditNodePath">Node Executable Path</label>' +
            '<div class="input-row">' +
              '<input type="text" class="input-text mono" id="profEditNodePath" maxlength="500" value="' + esc(p.nodeConfig?.nodePath || 'node') + '" placeholder="node or full path to node.exe"' + disAttr + '>' +
              (!isReadOnly ? '<button type="button" class="btn" style="padding:0 12px;font-size:11.5px;" onclick="browseProfilePathInput(\'profEditNodePath\', this, \'node\')">Browse</button>' : '') +
            '</div>' +
          '</div>' +
          '<div>' +
            '<label class="profile-field-label" for="profEditNodePmPath">Package Manager Path Override (optional)</label>' +
            '<div class="input-row">' +
              '<input type="text" class="input-text mono" id="profEditNodePmPath" maxlength="500" value="' + esc(p.nodeConfig?.pmPath || '') + '" placeholder="Leave blank to resolve from PATH"' + disAttr + '>' +
              (!isReadOnly ? '<button type="button" class="btn" style="padding:0 12px;font-size:11.5px;" onclick="browseProfilePathInput(\'profEditNodePmPath\', this, \'package manager\')">Browse</button>' : '') +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>';
  } else if (p.kind === 'python') {
    const tc = p.pythonConfig?.typechecker || 'pyright';
    kindSettingsHtml =
      '<div class="sec-section">' +
        '<div class="sec-title"><span style="color:var(--ico-python);">Python Settings</span></div>' +
        '<div class="profile-editor-fields">' +
          '<div>' +
            '<label class="profile-field-label" for="profEditPythonPath">Python Executable Path (system or .venv)</label>' +
            '<div class="input-row">' +
              '<input type="text" class="input-text mono" id="profEditPythonPath" maxlength="500" value="' + esc(p.pythonConfig?.pythonPath || 'python') + '" placeholder="python or full path to .venv python"' + disAttr + '>' +
              (!isReadOnly ? '<button type="button" class="btn" style="padding:0 12px;font-size:11.5px;" onclick="browseProfilePathInput(\'profEditPythonPath\', this, \'python\')">Browse</button>' : '') +
            '</div>' +
          '</div>' +
          '<div class="preset-form-row">' +
            '<div style="flex:0 0 150px;">' +
              '<label class="profile-field-label" for="profEditPythonTc">Default Typechecker</label>' +
              '<select class="input-text profile-select" id="profEditPythonTc"' + disAttr + '>' +
                '<option value="pyright"' + (tc === 'pyright' ? ' selected' : '') + '>pyright</option>' +
                '<option value="mypy"' + (tc === 'mypy' ? ' selected' : '') + '>mypy</option>' +
              '</select>' +
            '</div>' +
            '<div style="flex:1;min-width:170px;">' +
              '<label class="profile-field-label" for="profEditPythonTestPath">Default Test Path (optional)</label>' +
              '<input type="text" class="input-text mono" id="profEditPythonTestPath" maxlength="300" value="' + esc(p.pythonConfig?.defaultTestPath || '') + '" placeholder="e.g. tests"' + disAttr + '>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>';
  } else if (p.kind === 'cli_restricted') {
    kindSettingsHtml =
      '<div class="sec-section">' +
        '<div class="sec-title"><span style="color:var(--ico-cli);">CLI Sandbox Settings</span></div>' +
        '<div class="profile-editor-fields' + (isReadOnly ? ' is-readonly' : '') + '" id="profCliSubpanel">' + renderCliToolsSubpanelInnerHtml(p, lastDashboard, isReadOnly) + '</div>' +
      '</div>';
  }

  const topBannerHtml = (isReadOnly && (p.id === 'cli-sandbox' || p.kind === 'cli_restricted'))
    ? '<div class="profile-readonly-note profile-top-banner">Built-in <strong>CLI Sandbox</strong> is a read-only template with no executables and cannot be activated directly. Click <strong>Modify</strong> above to fork it into a custom profile and add local CLI tools.</div>'
    : '';

  body.innerHTML =
    topBannerHtml +
    '<div class="sec-section">' +
      '<div class="sec-title"><span>Profile Details</span></div>' +
      '<div class="profile-editor-fields">' +
        '<div>' +
          '<div class="profile-field-head">' +
            '<label class="profile-field-label" for="profEditName" style="margin-bottom:0;">Name</label>' +
            '<span class="mono muted" id="profEditNameCount" style="font-size:10.5px;">' + String(p.name || '').length + '/' + PROFILE_NAME_MAX_LEN + '</span>' +
          '</div>' +
          '<input type="text" class="input-text" id="profEditName" maxlength="' + PROFILE_NAME_MAX_LEN + '" value="' + esc(p.name) + '"' + disAttr + '>' +
        '</div>' +
        '<div>' +
          '<div class="profile-field-head">' +
            '<label class="profile-field-label" for="profEditDesc" style="margin-bottom:0;">Description</label>' +
            '<span class="mono muted" id="profEditDescCount" style="font-size:10.5px;">' + String(p.description || '').length + '/' + PROFILE_DESC_MAX_LEN + '</span>' +
          '</div>' +
          '<textarea class="input-text profile-desc-textarea" id="profEditDesc" maxlength="' + PROFILE_DESC_MAX_LEN + '" rows="3" placeholder="Describe when to use this profile"' + disAttr + '>' + esc(p.description || '') + '</textarea>' +
        '</div>' +
      '</div>' +
    '</div>' +
    '<div class="sec-section">' +
      '<div class="sec-title"><span>General Settings</span></div>' +
      '<div class="toggle-group">' +
        '<div class="toggle-item" style="padding:6px 0;">' +
          '<div class="toggle-meta">' +
            '<div class="t-title">Force General Shell OFF</div>' +
            '<div class="t-desc">Blocks execute_command &amp; background_job(start) even when Dashboard Shell is ON</div>' +
          '</div>' +
          '<label class="switch"><input type="checkbox" id="profEditShellDisabled"' + (p.shellPolicy === 'disabled' ? ' checked' : '') + disAttr + '><span class="slider"></span></label>' +
        '</div>' +
        '<div class="toggle-item" style="padding:6px 0;">' +
          '<div class="toggle-meta">' +
            '<div class="t-title">Force Read-Only Mode</div>' +
            '<div class="t-desc">Blocks all file writes and command execution while this profile is active</div>' +
          '</div>' +
          '<label class="switch"><input type="checkbox" id="profEditReadOnly"' + (p.readOnlyOverride === 'force_read_only' ? ' checked' : '') + disAttr + '><span class="slider"></span></label>' +
        '</div>' +
      '</div>' +
    '</div>' +
    kindSettingsHtml +
    '<div class="sec-section">' +
      '<div class="sec-title"><span>Tool Access</span></div>' +
      '<div class="profile-editor-fields" id="profToolMatrixBody">' + renderProfileToolMatrixHtml(p, lastDashboard, isReadOnly) + '</div>' +
    '</div>';
  syncProfileScrollBlurs();
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => syncProfileScrollBlurs());
}

function closeProfileEditor(){
  closeProfileDetailDrawer();
}

function syncDraftFromEditorInputs(){
  if (!profileEditorDraft) return;
  if (profileEditorDraft.builtIn && profileDetailMode !== 'fork') return;
  const nameEl = document.getElementById('profEditName');
  const descEl = document.getElementById('profEditDesc');
  const shellEl = document.getElementById('profEditShellDisabled');
  const roEl = document.getElementById('profEditReadOnly');
  if (nameEl) profileEditorDraft.name = nameEl.value.trim();
  if (descEl) profileEditorDraft.description = descEl.value.trim();
  if (shellEl) profileEditorDraft.shellPolicy = shellEl.checked ? 'disabled' : 'inherit';
  if (roEl) profileEditorDraft.readOnlyOverride = roEl.checked ? 'force_read_only' : 'inherit';
  if (profileEditorDraft.kind === 'csharp') {
    const dp = document.getElementById('profEditDotnetPath');
    const dc = document.getElementById('profEditDotnetCfg');
    const dt = document.getElementById('profEditDotnetTarget');
    profileEditorDraft.csharpConfig = {
      dotnetPath: dp ? dp.value.trim() : 'dotnet',
      defaultConfiguration: dc ? dc.value : 'Debug',
      defaultTarget: dt ? dt.value.trim() : ''
    };
  } else if (profileEditorDraft.kind === 'rust') {
    const cp = document.getElementById('profEditCargoPath');
    const rm = document.getElementById('profEditRustManifest');
    const rr = document.getElementById('profEditRustRelease');
    const ra = document.getElementById('profEditRustAllTargets');
    profileEditorDraft.rustConfig = {
      cargoPath: cp ? cp.value.trim() : 'cargo',
      defaultRelease: !!(rr && rr.checked),
      defaultManifestPath: rm ? rm.value.trim() : '',
      allTargets: !!(ra && ra.checked)
    };
  } else if (profileEditorDraft.kind === 'node') {
    const pm = document.getElementById('profEditNodePm');
    const pmp = document.getElementById('profEditNodePmPath');
    const np = document.getElementById('profEditNodePath');
    const nd = document.getElementById('profEditNodeDir');
    profileEditorDraft.nodeConfig = {
      packageManager: pm ? pm.value : 'npm',
      pmPath: pmp ? pmp.value.trim() : '',
      nodePath: np ? np.value.trim() : 'node',
      defaultWorkspaceDir: nd ? nd.value.trim() : ''
    };
  } else if (profileEditorDraft.kind === 'python') {
    const pp = document.getElementById('profEditPythonPath');
    const pt = document.getElementById('profEditPythonTestPath');
    const tc = document.getElementById('profEditPythonTc');
    profileEditorDraft.pythonConfig = {
      pythonPath: pp ? pp.value.trim() : 'python',
      defaultTestPath: pt ? pt.value.trim() : '',
      typechecker: tc ? tc.value : 'pyright'
    };
  }
  if (cliToolFormOpen) syncCliToolDraftFromInputs();
}

async function browseProfileDotnetPath(btn){
  return browseProfilePathInput('profEditDotnetPath', btn, 'dotnet');
}

async function browseProfilePathInput(inputId, btn, label){
  if (btn) btn.disabled = true;
  setProfileEditorMsg('');
  try {
    const curPath = (document.getElementById(inputId)?.value || '').trim();
    const res = await fetch('/api/pick-file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify(curPath && /[\\/]/.test(curPath) ? { workspaceId: selectedWorkspaceId, initialDir: curPath } : { workspaceId: selectedWorkspaceId })
    });
    const d = await res.json();
    if (res.ok && d && d.status === 'cancelled') return;
    if (res.ok && d && d.status === 'busy') {
      setProfileEditorMsg('A file picker dialog is already open.');
      return;
    }
    if (res.ok && d && d.status === 'timeout') {
      setProfileEditorMsg('File picker timed out.');
      return;
    }
    if (!res.ok || !d.success) {
      setProfileEditorMsg(d.error || 'Native file picker is not available yet — enter the ' + (label || 'executable') + ' path manually.');
      return;
    }
    if (d.status === 'ok' && d.path) {
      const inp = document.getElementById(inputId);
      if (inp) inp.value = d.path;
      syncDraftFromEditorInputs();
    }
  } catch (e) {
    setProfileEditorMsg('Enter the ' + (label || 'executable') + ' path manually (picker unavailable: ' + e.message + ').');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function activateProfileById(id, btn, opts){
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/profiles/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ workspaceId: selectedWorkspaceId, id })
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Failed to activate profile');
    const msgPrefix = (opts && opts.savedFirst) ? 'Saved and activated' : 'Activated';
    showToast(msgPrefix + ' profile "' + (d.profile?.name || id) + '".', 'ok');
    prevProfilesDrawerKey = '';
    await tick();
    renderProfilesDrawer(lastDashboard, { force: true });
    syncProfileHeaderButtons(lastDashboard);
    const toolDrawer = document.getElementById('toolDrawer');
    if (toolDrawer && toolDrawer.classList.contains('open')) renderToolList(lastDashboard);
  } catch (e) {
    showToast('Profile activation failed: ' + e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
    syncProfileHeaderButtons(lastDashboard);
  }
}

async function activateSelectedProfile(btn){
  if (!profileEditorDraft) return;
  const st = getProfilesState(lastDashboard);
  const activeId = st.activeProfileId || lastDashboard?.profilesSummary?.activeProfileId || 'default';
  const isFork = profileDetailMode === 'fork';
  const isUnsavedInactive = isFork || (!profileEditorDraft.builtIn && selectedProfileEditId && selectedProfileEditId !== activeId && isProfileEditorDirty());
  if (isUnsavedInactive) {
    const saved = await saveProfileEditor(btn, { silent: true });
    if (!saved || !saved.ok || !saved.profile) return;
    return activateProfileById(saved.profile.id, btn, { savedFirst: true });
  }
  if (!selectedProfileEditId) return;
  return activateProfileById(selectedProfileEditId, btn);
}

async function saveProfileEditor(btn, opts){
  if (!profileEditorDraft) return { ok: false };
  if (profileEditorDraft.builtIn && profileDetailMode !== 'fork') {
    showToast('Built-in profiles are read-only. Click Modify to create a custom fork.', 'warn');
    return { ok: false };
  }
  syncDraftFromEditorInputs();
  if (!profileEditorDraft.name) { showToast('Profile name is required.', 'err'); return { ok: false }; }
  if (profileEditorDraft.name.length > PROFILE_NAME_MAX_LEN) { showToast('Profile name must be ' + PROFILE_NAME_MAX_LEN + ' characters or fewer.', 'err'); return { ok: false }; }
  if ((profileEditorDraft.description || '').length > PROFILE_DESC_MAX_LEN) { showToast('Description must be ' + PROFILE_DESC_MAX_LEN + ' characters or fewer.', 'err'); return { ok: false }; }
  const wasFork = profileDetailMode === 'fork';
  if (wasFork) {
    const st = getProfilesState(lastDashboard);
    const existing = st.profiles || {};
    if (!profileEditorDraft.id || Object.prototype.hasOwnProperty.call(existing, profileEditorDraft.id)) {
      profileEditorDraft.id = generateCustomProfileId(existing);
    }
    profileEditorDraft.builtIn = false;
  }
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/profiles/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ profile: profileEditorDraft })
    });
    const d = await res.json();
    if (!res.ok || !d.success) {
      showToast(d.error || 'Failed to save profile', 'err');
      return { ok: false };
    }
    if (d.cliPathStatuses && typeof d.cliPathStatuses === 'object') {
      Object.assign(cliPathStatusesCache, d.cliPathStatuses);
    }
    forkSourceProfileId = '';
    selectedProfileEditId = d.profile.id;
    profileDetailMode = 'edit';
    profilesSelectorScope = d.profile.builtIn ? 'builtin' : 'custom';
    syncProfilesScopeSwitchUi();
    profileEditorDraft = JSON.parse(JSON.stringify(d.profile));
    profileEditorCleanSnapshot = getProfileEditorSnapshot();
    prevProfilesDrawerKey = '';
    await tick();
    renderProfilesDrawer(lastDashboard, { force: true });
    renderProfileEditor();
    if (!(opts && opts.silent)) {
      const warnNote = Array.isArray(d.warnings) && d.warnings.length ? (' Warning: ' + d.warnings[0]) : '';
      const verb = wasFork ? 'Created' : 'Saved';
      showToast(verb + ' "' + d.profile.name + '".' + warnNote, warnNote ? 'warn' : 'ok');
    } else if (Array.isArray(d.warnings) && d.warnings.length) {
      showToast('Warning: ' + d.warnings[0], 'warn');
    }
    const toolDrawer = document.getElementById('toolDrawer');
    if (toolDrawer && toolDrawer.classList.contains('open')) renderToolList(lastDashboard);
    return { ok: true, profile: d.profile };
  } catch (e) {
    showToast('Error: ' + e.message, 'err');
    return { ok: false };
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function createNewProfileFromTemplate(btn){
  const nameEl = document.getElementById('newProfileNameInput');
  const descEl = document.getElementById('newProfileDescInput');
  const kindEl = document.getElementById('newProfileKindSelect');
  const name = (nameEl?.value || '').trim();
  const description = (descEl?.value || '').trim();
  const kind = kindEl ? kindEl.value : 'standard';
  if (!name) return showToast('Enter a profile name first.', 'err');
  if (name.length > PROFILE_NAME_MAX_LEN) return showToast('Profile name must be ' + PROFILE_NAME_MAX_LEN + ' characters or fewer.', 'err');
  if (description.length > PROFILE_DESC_MAX_LEN) return showToast('Description must be ' + PROFILE_DESC_MAX_LEN + ' characters or fewer.', 'err');

  const st = getProfilesState(lastDashboard);
  const existing = st.profiles || {};
  const id = generateCustomProfileId(existing);

  const shellOffKinds = new Set(['csharp', 'rust', 'node', 'python', 'cli_restricted']);
  const profile = {
    id,
    name,
    description,
    kind,
    shellPolicy: shellOffKinds.has(kind) ? 'disabled' : 'inherit',
    readOnlyOverride: 'inherit',
    toolPolicy: kind === 'custom'
      ? { mode: 'allowlist', tools: [] }
      : { mode: 'all_except_disabled', tools: [] },
    ...(kind === 'csharp' ? { csharpConfig: { dotnetPath: 'dotnet', defaultConfiguration: 'Debug', defaultTarget: '' } } : {}),
    ...(kind === 'rust' ? { rustConfig: { cargoPath: 'cargo', defaultRelease: false, defaultManifestPath: '', allTargets: false } } : {}),
    ...(kind === 'node' ? { nodeConfig: { packageManager: 'npm', pmPath: '', nodePath: 'node', defaultWorkspaceDir: '' } } : {}),
    ...(kind === 'python' ? { pythonConfig: { pythonPath: 'python', defaultTestPath: '', typechecker: 'pyright' } } : {}),
    ...(kind === 'cli_restricted' ? { cliTools: [] } : {})
  };

  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/profiles/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ profile })
    });
    const d = await res.json();
    if (!res.ok || !d.success) return showToast(d.error || 'Failed to create profile', 'err');
    profilesSelectorScope = 'custom';
    syncProfilesScopeSwitchUi();
    loadProfileIntoEditor(d.profile);
    showToast('Created "' + d.profile.name + '".', 'ok');
    prevProfilesDrawerKey = '';
    await tick();
    renderProfilesDrawer(lastDashboard, { force: true });
  } catch (e) {
    showToast('Error: ' + e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function deleteProfileById(id, btn){
  const st = getProfilesState(lastDashboard);
  const targetName = (st.profiles && st.profiles[id] && st.profiles[id].name) || id;
  if (!confirm('Delete profile "' + targetName + '"?')) return;
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/profiles/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ id })
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Delete failed');
    showToast('Deleted profile "' + targetName + '".', 'ok');
    if (selectedProfileEditId === id) {
      closeProfileDetailDrawer({ skipRender: true });
    }
    prevProfilesDrawerKey = '';
    await tick();
    if (lastDashboard) {
      ensureActiveProfileLoadedInEditor(lastDashboard);
      renderProfilesDrawer(lastDashboard, { force: true });
    }
  } catch (e) {
    showToast('Delete failed: ' + e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
    syncProfileHeaderButtons(lastDashboard);
  }
}

async function deleteSelectedProfile(btn){
  if (!selectedProfileEditId) return;
  return deleteProfileById(selectedProfileEditId, btn);
}

async function resetProfileById(id, btn){
  if (!id) return;
  if (!confirm('Reset built-in profile "' + id + '" to factory defaults?')) return;
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/profiles/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ id })
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Reset failed');
    showToast('Reset "' + (d.profile?.name || id) + '" to factory defaults.', 'ok');
    if (selectedProfileEditId === id) {
      profileEditorDraft = JSON.parse(JSON.stringify(d.profile));
      profileEditorCleanSnapshot = getProfileEditorSnapshot();
    }
    prevProfilesDrawerKey = '';
    await tick();
    renderProfilesDrawer(lastDashboard, { force: true });
    if (selectedProfileEditId === id) {
      renderProfileEditor();
      setProfileEditorMsg('Restored factory defaults.', true);
    }
  } catch (e) {
    showToast('Reset failed: ' + e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
    syncProfileHeaderButtons(lastDashboard);
  }
}

async function resetSelectedProfile(btn){
  if (!selectedProfileEditId) return;
  return resetProfileById(selectedProfileEditId, btn);
}

async function savePresetForm(btn){
  const nameEl = document.getElementById('presetNameInput');
  const cmdEl = document.getElementById('presetCmdInput');
  const descEl = document.getElementById('presetDescInput');
  const cwdEl = document.getElementById('presetCwdInput');
  const roCb = document.getElementById('presetReadOnlyCb');
  const allowCb = document.getElementById('presetAllowShellCb');
  const name = (nameEl?.value || '').trim();
  const command = (cmdEl?.value || '').trim();
  const description = (descEl?.value || '').trim();
  const cwd = (cwdEl?.value || '').trim();
  const readOnly = !!(roCb && roCb.checked);
  const allowShellBinary = !!(allowCb && allowCb.checked);
  if (!name) return setPresetFormMsg('Enter a preset name first.');
  let argv;
  try {
    argv = parsePresetCommand(command);
  } catch (e) {
    return setPresetFormMsg(e.message);
  }
  if (isPresetShellBinary(argv[0]) && !allowShellBinary) {
    const warnBox = document.getElementById('presetShellWarnBox');
    const warnBin = document.getElementById('presetShellBinName');
    if (warnBox) warnBox.style.display = 'block';
    if (warnBin) warnBin.textContent = argv[0];
    return setPresetFormMsg('Confirm the shell interpreter warning checkbox before saving this preset.');
  }
  if (btn) btn.disabled = true;
  setPresetFormMsg('');
  try {
    const scope = presetFormScope === 'global' ? 'global' : (presetFormScope === 'project' ? 'project' : 'workspace');
    const payload = {
      workspaceId: selectedWorkspaceId,
      scope,
      name,
      argv,
      ...(description ? { description } : {}),
      ...(cwd ? { cwd } : {}),
      ...(readOnly ? { readOnly: true } : {}),
      ...(allowShellBinary ? { allowShellBinary: true } : {}),
      ...(presetEditingOrig && presetEditingOrig.scope === scope ? { originalName: presetEditingOrig.name } : {})
    };
    const res = await fetch('/api/presets/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify(payload)
    });
    const d = await res.json();
    if (!res.ok || !d.success) {
      if (d && d.code === 'SHELL_BINARY_UNCONFIRMED') {
        const warnBox = document.getElementById('presetShellWarnBox');
        if (warnBox) warnBox.style.display = 'block';
      }
      return setPresetFormMsg(d.error || 'Failed to save preset');
    }
    const savedName = (d.saved && d.saved.name) || name;
    resetPresetForm();
    setPresetFormMsg('Saved "' + savedName + '" (' + (scope === 'global' ? 'Global' : 'This Workspace') + ').', true);
    prevPresetsKey = '';
    await tick();
    loadPresetSuggestions();
  } catch (e) {
    setPresetFormMsg('Error: ' + e.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function editPreset(scope, name){
  if (!lastDashboard) return;
  const map = scope === 'global'
    ? (lastDashboard.globalPresets || {})
    : (scope === 'workspace' ? (lastDashboard.workspacePresets || {}) : (lastDashboard.projectPresets || {}));
  const raw = map[name];
  if (!raw) return;
  const spec = normalizePresetItem(raw);
  presetEditingOrig = { scope, name };
  setPresetFormScope(scope);
  const nameEl = document.getElementById('presetNameInput');
  const cmdEl = document.getElementById('presetCmdInput');
  const descEl = document.getElementById('presetDescInput');
  const cwdEl = document.getElementById('presetCwdInput');
  const roCb = document.getElementById('presetReadOnlyCb');
  const allowCb = document.getElementById('presetAllowShellCb');
  const title = document.getElementById('presetFormTitle');
  const cancelBtn = document.getElementById('presetCancelEditBtn');
  const saveBtn = document.getElementById('presetSaveBtn');
  if (nameEl) nameEl.value = name;
  if (cmdEl) cmdEl.value = spec.argv.map(quotePresetArg).join(' ');
  if (descEl) descEl.value = spec.description || '';
  if (cwdEl) cwdEl.value = spec.cwd || '';
  if (roCb) roCb.checked = !!spec.readOnly;
  if (allowCb) allowCb.checked = !!spec.allowShellBinary;
  if (title) title.textContent = 'Edit Preset';
  if (cancelBtn) cancelBtn.style.display = 'inline-flex';
  if (saveBtn) saveBtn.textContent = 'Update Preset';
  setPresetFormMsg('');
  updatePresetPreview();
  if (allowCb && spec.allowShellBinary) allowCb.checked = true;
}

async function deletePreset(scope, name, btn){
  if (!confirm('Delete ' + scope + ' preset "' + name + '"?')) return;
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/presets/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ workspaceId: selectedWorkspaceId, scope, name })
    });
    const d = await res.json();
    if (!res.ok || !d.success) return setPresetFormMsg(d.error || 'Failed to delete preset');
    if (presetEditingOrig && presetEditingOrig.scope === scope && presetEditingOrig.name === name) {
      resetPresetForm();
    }
    prevPresetsKey = '';
    await tick();
    loadPresetSuggestions();
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function testPreset(scope, name, btn){
  const box = document.getElementById('presetTestResult');
  if (btn) { btn.disabled = true; btn.textContent = 'Running…'; }
  if (box) {
    box.style.display = 'block';
    box.innerHTML = '<div class="preset-test-out"><div class="preset-test-head"><span>Running ' + esc(name) + '…</span></div></div>';
  }
  try {
    const res = await fetch('/api/presets/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ workspaceId: selectedWorkspaceId, scope, name })
    });
    const d = await res.json();
    if (!res.ok || !d.success) {
      if (box) box.innerHTML = '<div class="preset-test-out"><div class="preset-test-head"><span class="pill err">Failed</span></div><pre class="preset-test-pre">' + esc(d.error || 'Test failed') + '</pre></div>';
      return;
    }
    const ok = !d.timedOut && d.exitCode === 0;
    const statusLabel = d.timedOut ? 'Timed Out' : ('Exit ' + (d.exitCode != null ? d.exitCode : '?'));
    if (box) {
      box.innerHTML = '<div class="preset-test-out">' +
        '<div class="preset-test-head"><span><strong>' + esc(d.name) + '</strong> · ' + d.ms + ' ms</span>' +
        '<span class="pill ' + (ok ? 'ok' : 'err') + '">' + esc(statusLabel) + '</span></div>' +
        '<pre class="preset-test-pre">' + esc(d.output || '(no output)') + '</pre></div>';
    }
  } catch (e) {
    if (box) box.innerHTML = '<div class="preset-test-out"><pre class="preset-test-pre">' + esc(e.message) + '</pre></div>';
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Test'; }
  }
}

async function addSuggestedPreset(idx, btn){
  const s = lastPresetSuggestions[idx];
  if (!s) return;
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/presets/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({
        workspaceId: selectedWorkspaceId,
        scope: 'workspace',
        name: s.name,
        argv: s.argv,
        ...(s.cwd ? { cwd: s.cwd } : {}),
        ...(s.readOnly ? { readOnly: true } : {})
      })
    });
    const d = await res.json();
    if (!res.ok || !d.success) return setPresetFormMsg(d.error || 'Failed to add suggestion');
    setPresetFormMsg('Added "' + s.name + '" to This Workspace.', true);
    prevPresetsKey = '';
    await tick();
    loadPresetSuggestions();
  } finally {
    if (btn) btn.disabled = false;
  }
}
let isMasterTokenRevealed = false;
let currentDisplayedMasterToken = '';

function maskTokenDisplay(tok){
  const len = Math.min(36, Math.max(16, String(tok || '').length));
  return '•'.repeat(len);
}

const TOKEN_EYE_OPEN_SVG = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
const TOKEN_EYE_OFF_SVG = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';

function syncMasterTokenInputDisplay(btn){
  const inp = document.getElementById('secMasterToken');
  const toggleBtn = btn || document.getElementById('secMasterTokenToggleBtn');
  if (inp) {
    if (!currentDisplayedMasterToken) {
      inp.value = '';
    } else {
      inp.value = isMasterTokenRevealed ? currentDisplayedMasterToken : maskTokenDisplay(currentDisplayedMasterToken);
    }
    inp.classList.toggle('is-masked', !isMasterTokenRevealed);
  }
  if (toggleBtn) {
    toggleBtn.innerHTML = isMasterTokenRevealed ? TOKEN_EYE_OPEN_SVG : TOKEN_EYE_OFF_SVG;
    const lbl = isMasterTokenRevealed ? 'Hide token' : 'Show token';
    toggleBtn.setAttribute('aria-label', lbl);
    toggleBtn.setAttribute('aria-pressed', isMasterTokenRevealed ? 'true' : 'false');
    toggleBtn.dataset.revealed = isMasterTokenRevealed ? 'true' : 'false';
    toggleBtn.title = lbl;
  }
}

function toggleMaskMasterToken(btn){
  isMasterTokenRevealed = !isMasterTokenRevealed;
  syncMasterTokenInputDisplay(btn);
}

let rotateModalForceMaster = false;
function openRotateModal(forceMaster = false){
  rotateModalForceMaster = !!forceMaster;
  const isNonDefault = !rotateModalForceMaster && !!(lastDashboard && !lastDashboard.isDefaultWorkspace);
  const titleEl = document.getElementById('rotateModalTitle');
  const warnEl = document.getElementById('rotateModalWarn');
  const severRow = document.getElementById('rotSeverRow');
  const confirmBtn = document.getElementById('rotateModalConfirmBtn');
  if (isNonDefault) {
    const wsName = lastDashboard.workspaceName || selectedWorkspaceId;
    if (titleEl) titleEl.textContent = 'Rotate Workspace Token?';
    if (warnEl) warnEl.innerHTML = '<strong>Warning:</strong> Rotating immediately replaces the instant token for workspace <strong>' + esc(wsName) + '</strong>. Direct links for this workspace (<code>/w/' + esc(selectedWorkspaceId) + '/mcp/&lt;token&gt;</code>) will stop working. Other workspaces are unaffected.';
    if (severRow) severRow.style.display = 'none';
    if (confirmBtn) confirmBtn.textContent = 'Rotate Workspace Token Now';
  } else {
    if (titleEl) titleEl.textContent = 'Rotate Master Token?';
    if (warnEl) warnEl.innerHTML = '<strong>Warning:</strong> Rotating immediately replaces your active Master Token. All existing <strong>Tailscale Funnel</strong> and <strong>Cloudflare</strong> direct token links (<code>/mcp/&lt;token&gt;</code>) will stop working and require updating.';
    if (severRow) severRow.style.display = 'inline-flex';
    if (confirmBtn) confirmBtn.textContent = 'Rotate Master Token Now';
  }
  const cb = document.getElementById('rotSeverAll');
  if (cb) cb.checked = true;
  const msg = document.getElementById('rotateModalMsg');
  if (msg) msg.textContent = '';
  document.getElementById('rotateTokenOverlay').style.display = 'flex';
  syncBodyScrollLock();
}
function closeRotateModal(){
  const ov = document.getElementById('rotateTokenOverlay');
  if (ov) ov.style.display = 'none';
  syncBodyScrollLock();
}
async function confirmRotateToken(btn){
  const isNonDefault = !rotateModalForceMaster && !!(lastDashboard && !lastDashboard.isDefaultWorkspace);
  const sever = !!document.getElementById('rotSeverAll')?.checked;
  if (btn) { btn.disabled = true; btn.textContent = 'Rotating…'; }
  try {
    const url = isNonDefault ? '/api/workspaces/rotate-token' : '/api/keys/rotate';
    const body = isNonDefault
      ? { workspaceId: selectedWorkspaceId }
      : { revokeOAuthAndSessions: sever, saveToActiveKey: true };
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify(body)
    });
    const d = await res.json();
    if (!res.ok || !d.success) {
      const msg = document.getElementById('rotateModalMsg');
      if (msg) msg.textContent = d.error || 'Rotation failed';
      return;
    }
    closeRotateModal();
    if (isNonDefault) {
      showToast('Rotated workspace token.', 'ok');
    } else {
      showToast(sever ? 'Master token rotated; active sessions & OAuth clients severed.' : 'Master token rotated.', 'ok');
    }
    tick();
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = isNonDefault ? 'Rotate Workspace Token Now' : 'Rotate Master Token Now';
    }
  }
}

function renderSecurity(d){
  if (!d) return;
  const isNonDefault = d.isDefaultWorkspace === false;
  const isDefaultTok = d.activeKeyId === 'key_default'
    || String(d.activeKeyName || '').toLowerCase() === 'default key'
    || (!d.activeKeyId && !d.activeKeyName);
  const activeDispName = isDefaultTok ? 'Default Token' : (d.activeKeyName || 'Token');

  const headEl = document.getElementById('secActiveTokenHeading');
  if (headEl) headEl.textContent = isNonDefault ? 'Active Workspace Token' : 'Active Master Token';

  const srcEl = document.getElementById('secTokenSource');
  if (srcEl) {
    if (isNonDefault) {
      srcEl.innerHTML = '<span class="pill ok">Workspace Token</span>';
      srcEl.style.display = '';
    } else if (d.tokenSource === 'cli') {
      srcEl.innerHTML = '<span class="pill info">CLI --token override</span>';
      srcEl.style.display = '';
    } else if (isDefaultTok) {
      srcEl.innerHTML = '';
      srcEl.style.display = 'none';
    } else {
      srcEl.innerHTML = '<span class="pill ok">Saved Token: ' + esc(activeDispName) + '</span>';
      srcEl.style.display = '';
    }
  }
  const activeTokenVal = isNonDefault ? (d.workspaceToken || '') : (d.masterToken || '');
  currentDisplayedMasterToken = activeTokenVal || '';
  syncMasterTokenInputDisplay();

  const cfAuto = document.getElementById('cfProtoAuto');
  const cfHttp2 = document.getElementById('cfProtoHttp2');
  if (cfAuto && cfHttp2) {
    const proto = d.cloudflareProtocol === 'http2' ? 'http2' : 'auto';
    cfAuto.classList.toggle('active', proto === 'auto');
    cfHttp2.classList.toggle('active', proto === 'http2');
  }
}

function formatOAuthCountdown(expiresAtIso, extraQueued){
  const expMs = new Date(expiresAtIso).getTime();
  if (!isFinite(expMs)) return '';
  const remSec = Math.max(0, Math.floor((expMs - Date.now()) / 1000));
  const extra = Number(extraQueued) || 0;
  return 'Expires in ' + Math.floor(remSec / 60) + 'm ' + (remSec % 60) + 's' + (extra > 0 ? ' · +' + extra + ' more queued' : '');
}

let prevPendingOAuthKey = '';
function renderPendingOAuth(d){
  const list = (Array.isArray(d && d.allPendingOAuthRequests) && d.allPendingOAuthRequests.length)
    ? d.allPendingOAuthRequests
    : ((d && d.pendingOAuthRequests) || []);
  const ov = document.getElementById('oauthApprovalOverlay');
  if (!ov) return;
  const baseTitle = computeDashboardTitle(d, typeof window !== 'undefined' ? window.location : null);
  const timerEl = document.getElementById('oauthPopTimer');
  if (!list.length) {
    if (ov.style.display !== 'none') ov.style.display = 'none';
    if (timerEl) {
      timerEl.removeAttribute('data-expires-at');
      timerEl.removeAttribute('data-extra-queued');
      timerEl.textContent = '';
    }
    prevPendingOAuthKey = '';
    if (document.title !== baseTitle) document.title = baseTitle;
    syncBodyScrollLock();
    return;
  }
  const req = list[0];
  document.title = 'Approval Needed (' + req.verifyCode + ') — ' + baseTitle;
  const extraQueued = Math.max(0, list.length - 1);
  if (timerEl) {
    timerEl.dataset.expiresAt = req.expiresAt || '';
    timerEl.dataset.extraQueued = String(extraQueued);
    timerEl.textContent = formatOAuthCountdown(req.expiresAt, extraQueued);
  }
  const reqWsId = req.workspaceId || '';
  const key = req.reqId + '|' + req.verifyCode + '|' + list.length + '|' + reqWsId;
  if (key !== prevPendingOAuthKey) {
    prevPendingOAuthKey = key;
    document.getElementById('oauthPopCode').textContent = req.verifyCode || '------';
    document.getElementById('oauthPopClient').textContent = req.clientName || req.redirectHost || 'Unnamed MCP Client';
    const scopeEl = document.getElementById('oauthPopScope');
    if (scopeEl) scopeEl.textContent = req.scope || 'mcp';
    document.getElementById('oauthPopHost').textContent = req.redirectHost || '';
    document.getElementById('oauthPopUri').textContent = req.redirectUri || '';
    const warnEl = document.getElementById('oauthPopLoopback');
    if (warnEl) warnEl.style.display = req.isLoopback ? 'block' : 'none';
    const yesBtn = document.getElementById('oauthPopYes');
    const noBtn = document.getElementById('oauthPopNo');
    if (yesBtn) { yesBtn.dataset.reqId = req.reqId; yesBtn.dataset.wsId = reqWsId; yesBtn.disabled = false; yesBtn.textContent = 'Yes — Approve Access'; }
    if (noBtn) { noBtn.dataset.reqId = req.reqId; noBtn.dataset.wsId = reqWsId; noBtn.disabled = false; noBtn.textContent = 'No — Deny'; }
  }
  ov.style.display = 'flex';
  syncBodyScrollLock();
}
async function decideOAuth(decision, btn){
  const reqId = btn && btn.dataset ? btn.dataset.reqId : '';
  const workspaceId = (btn && btn.dataset && btn.dataset.wsId) ? btn.dataset.wsId : selectedWorkspaceId;
  if (!reqId) return;
  const yesBtn = document.getElementById('oauthPopYes');
  const noBtn = document.getElementById('oauthPopNo');
  if (yesBtn) yesBtn.disabled = true;
  if (noBtn) noBtn.disabled = true;
  try {
    await fetch('/api/oauth/decide', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ reqId, decision, workspaceId })
    });
    prevPendingOAuthKey = '';
    await tick();
  } catch (e) {
    if (yesBtn) yesBtn.disabled = false;
    if (noBtn) noBtn.disabled = false;
  }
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
    const res = await fetch('/api/set-tunnel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ mode, reconnect: !!(opts && opts.reconnect), workspaceId: selectedWorkspaceId })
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

let restartPending = false;
function restartNote(text){ document.getElementById('restartMsg').textContent = text; }
async function restartServer(mode){
  if (restartPending) return;
  restartPending = true;
  document.getElementById('restartQuickBtn').disabled = true;
  document.getElementById('restartFullBtn').disabled = true;
  restartNote(mode === 'soft' ? 'Restarting (keeping this link)…' : 'Restarting process…');
  try {
    const res = await fetch('/api/restart', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ mode, workspaceId: selectedWorkspaceId })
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
  const hintTimer = setTimeout(() => {
    if (msgEl) msgEl.textContent = 'Dialog open — check your taskbar if you don\'t see it.';
  }, 5000);
  try {
    const res = await fetch('/api/pick-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ workspaceId: selectedWorkspaceId, mode: 'primary' })
    });
    const d = await res.json();
    if (d.success) {
      if (msgEl) msgEl.textContent = '';
      prevFoldersKey = '';
    } else if (d.status === 'cancelled') {
      if (msgEl) msgEl.textContent = '';
    } else if (d.status === 'busy') {
      if (msgEl) msgEl.textContent = 'Folder picker is already open — check your taskbar.';
    } else {
      if (msgEl) msgEl.textContent = d.error || 'Couldn\'t open folder picker.';
    }
  } catch (e) {
    if (msgEl) msgEl.textContent = 'Folder picker failed';
  }
  clearTimeout(hintTimer);
  if (btn) { btn.disabled = false; btn.innerHTML = orig; }
  tick();
}

async function saveSetting(key, value){
  try {
    const body = { workspaceId: selectedWorkspaceId };
    body[key] = value;
    await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify(body)
    });
    if (key === 'cloudflareProtocol') {
      const label = value === 'http2' ? 'HTTP/2 (TCP)' : 'Auto (QUIC)';
      const wsMode = lastDashboard && (lastDashboard.workspaceTunnelMode || lastDashboard.tunnelMode);
      showToast('Cloudflare transport set to ' + label + (wsMode === 'cloudflare' ? ' — reconnecting tunnel…' : '.'), 'ok');
    }
    tick();
  } catch (e) {
    console.error('Settings update failed', e);
  }
}

async function toggleDisableShell(checked){
  if (lastDashboard && lastDashboard.profilesSummary && lastDashboard.profilesSummary.activeProfileShellDisabled) {
    const el = document.getElementById('togDisableShell');
    if (el) { el.checked = true; el.disabled = true; }
    return;
  }
  if (!checked) {
    const yes = confirm(
      '⚠ WARNING: Enabling Shell Execution allows connected AI clients to run arbitrary OS commands on this machine.\n\n' +
      'Shell commands bypass Folder Jail, Secret Guard, and Undo Snapshots. Only turn Shell on temporarily for local tests or builds.\n\n' +
      'Enable Shell Execution?'
    );
    if (!yes) {
      document.getElementById('togDisableShell').checked = true;
      return;
    }
  }
  await saveSetting('disableShell', checked);
}

async function toggleProtectSecrets(checked){
  if (!checked) {
    const yes = confirm(
      '⚠ WARNING: Disabling Secret Guard allows connected AI clients to read, search, and modify sensitive files (.env, private keys, certificates, credentials).\n\n' +
      'Are you sure you want to disable Secret Guard?'
    );
    if (!yes) {
      document.getElementById('togProtectSecrets').checked = true;
      return;
    }
  }
  await saveSetting('protectSecrets', checked);
}

async function toggleJail(checked){
  if (checked) {
    const yes = confirm(
      '⚠ DANGEROUS: This will disable the folder jail.\n\n' +
      'Connected AI clients will be able to read, write, and execute commands ANYWHERE on this machine — not just inside the project folder.\n\n' +
      'Are you absolutely sure?'
    );
    if (!yes) {
      document.getElementById('togSkipJail').checked = false;
      return;
    }
  }
  await saveSetting('skipJail', checked);
}

async function stopJob(id){
  await fetch('/api/stop-job', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
    body: JSON.stringify({ id, workspaceId: selectedWorkspaceId })
  });
  tick();
}

async function clearSessions(btn){
  btn.disabled = true;
  try {
    await fetch('/api/clear-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ workspaceId: selectedWorkspaceId })
    });
    tick();
  } finally {
    btn.disabled = false;
  }
}

async function copyMasterToken(btn, forceMaster = false){
  const tok = (!forceMaster && lastDashboard && !lastDashboard.isDefaultWorkspace && lastDashboard.workspaceToken)
    ? lastDashboard.workspaceToken
    : (lastDashboard && lastDashboard.masterToken);
  if (!tok) return;
  try {
    await navigator.clipboard.writeText(tok);
    const orig = btn.textContent;
    btn.textContent = 'Copied!';
    setTimeout(() => { btn.textContent = orig; }, 1400);
  } catch (e) {}
}

async function revokeOAuth(btn){
  const isDefault = !lastDashboard || !!lastDashboard.isDefaultWorkspace;
  const wsName = (lastDashboard && lastDashboard.workspaceName) || selectedWorkspaceId;
  const msg = isDefault
    ? 'Revoke all OAuth clients and access/refresh tokens for this workspace only (Default)? Connected OAuth clients will need to re-authorize.'
    : 'Revoke all OAuth clients and access/refresh tokens for workspace "' + wsName + '" only? Connected OAuth clients will need to re-authorize.';
  if (!confirm(msg)) return;
  btn.disabled = true;
  try {
    await fetch('/api/revoke-oauth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ workspaceId: selectedWorkspaceId })
    });
    tick();
  } finally {
    btn.disabled = false;
  }
}

async function revokeOAuthClient(clientId, btn){
  if (!confirm('Revoke this OAuth client and its tokens for this workspace?')) return;
  if (btn) btn.disabled = true;
  try {
    await fetch('/api/revoke-oauth-client', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ clientId, workspaceId: selectedWorkspaceId })
    });
    tick();
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Workspaces & Unified Workspace Folders
// ---------------------------------------------------------------------------
let prevWorkspacesKey = '';
let prevFoldersKey = '';

function resetTransientWorkspaceState(){
  if (typeof cancelInlineWorkspaceRename === 'function') cancelInlineWorkspaceRename();
  prevCallsKey = '';
  prevEventsKey = '';
  prevJobsKey = '';
  prevReplKey = '';
  prevOAuthKey = '';
  prevTransportKey = '';
  prevSessionsKey = '';
  prevPresetsKey = '';
  prevToolListKey = '';
  prevFoldersKey = '';
  prevCallsFilterState = '';
  prevPendingOAuthKey = '';
  callsTableHydrated = false;
  maxSeenDoneCallId = 0;
  seenDoneCallIds.clear();
  jobsTableHydrated = false;
  prevJobStatuses.clear();
  liveCallStartMs.clear();
  isMasterTokenRevealed = false;
  syncMasterTokenInputDisplay();
  const msgEl = document.getElementById('msg');
  if (msgEl) msgEl.textContent = '';
  if (typeof closeCallDetail === 'function') {
    const cd = document.getElementById('callDrawer');
    if (cd && cd.classList.contains('open')) closeCallDetail();
  }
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

const WORKSPACE_NAME_MAX_LEN = 40;
let isRenamingWorkspace = false;
let wsRenameInFlight = false;

function startInlineWorkspaceRename(){
  if (isNewWorkspaceDraft || !lastDashboard || lastDashboard.isDefaultWorkspace) return;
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
    const res = await fetch('/api/workspaces/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ workspaceId: selectedWorkspaceId, name: rawName })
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

let pendingWorkspaceDangerAction = null; // { workspaceId, mode: 'delete', name }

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
    const res = await fetch('/api/workspaces/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ workspaceId })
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

function deleteActiveWorkspace(){
  if (!lastDashboard || lastDashboard.isDefaultWorkspace) return;
  openDeleteOrResetWorkspaceModal(selectedWorkspaceId, 'delete');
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
      missing: !!r.missing
    });
  });
  return out;
}

function renderWorkspaceFolders(folders, opts){
  const listEl = document.getElementById('workspaceFoldersList');
  if (!listEl) return;
  const items = Array.isArray(folders) ? folders : [];
  const key = (isNewWorkspaceDraft ? 'draft' : selectedWorkspaceId) + '|' + JSON.stringify(items.map(f => [f.path, f.name, !!f.missing]));
  if (!(opts && opts.force) && key === prevFoldersKey) return;
  prevFoldersKey = key;
  if (!items.length) {
    listEl.innerHTML = '';
    return;
  }
  const delSvg = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';
  listEl.innerHTML = items.map((f, idx) => {
    const displayName = f.name || folderNameOf(f.path);
    const fullTitle = f.missing ? (f.path + ' (missing on disk)') : f.path;
    return '<div class="ws-folder-item' + (f.missing ? ' is-missing' : '') + '" role="listitem" title="' + esc(fullTitle) + '">' +
      '<span class="ws-folder-name">' + esc(displayName) + '</span>' +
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
    const res = await fetch('/api/pick-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ workspaceId: selectedWorkspaceId, mode: 'pick-only' })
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
    const addRes = await fetch('/api/workspaces/folders/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ workspaceId: selectedWorkspaceId, path: pickedPath })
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
    const res = await fetch('/api/workspaces/folders/remove', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify({ workspaceId: selectedWorkspaceId, index: idx })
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

async function clearTransportErrors(btn){
  if (btn) btn.disabled = true;
  try {
    await fetch('/api/clear-transport-errors', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: '{}'
    });
    tick();
  } finally {
    if (btn) btn.disabled = false;
  }
}

if (typeof document !== 'undefined') {
  const landingWsEl = document.getElementById('landingWorkspaceList');
  if (landingWsEl) {
    landingWsEl.addEventListener('click', (e) => {
      const delBtn = e.target.closest('button[data-ws-delete]');
      if (delBtn) {
        e.stopPropagation();
        openDeleteOrResetWorkspaceModal(delBtn.dataset.wsDelete, 'delete');
        return;
      }
      const btn = e.target.closest('button[data-ws-id]');
      if (btn) enterWorkspaceView(btn.dataset.wsId, 'mcp');
    });
  }
  const wsFoldersEl = document.getElementById('workspaceFoldersList');
  if (wsFoldersEl) {
    wsFoldersEl.addEventListener('click', (e) => {
      const rem = e.target.closest('button[data-folder-idx]');
      if (rem) return removeWorkspaceFolder(Number(rem.dataset.folderIdx), rem);
    });
  }
  document.getElementById('jobsBody').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-job-id]');
    if (btn) return stopJob(btn.dataset.jobId);
    const logBtn = e.target.closest('button[data-job-logs]');
    if (logBtn) return openJobLogs(logBtn.dataset.jobLogs);
    const row = e.target.closest('tr.job-row[data-job-row-id]');
    if (row) return openJobLogs(row.dataset.jobRowId);
  });
  const replBodyEl = document.getElementById('replBody');
  if (replBodyEl) {
    replBodyEl.addEventListener('click', (e) => {
      const logBtn = e.target.closest('button[data-cli-repl-logs]');
      if (logBtn) return openReplLogs(logBtn.dataset.cliReplLogs);
      const stopBtn = e.target.closest('button[data-cli-repl-stop]');
      if (stopBtn) return stopCliReplSession(stopBtn.dataset.cliReplStop, stopBtn);
    });
  }
  document.getElementById('callsBody').addEventListener('click', (e) => {
    const liveRow = e.target.closest('tr.call-row[data-live-call-id]');
    if (liveRow) return openLiveCall(Number(liveRow.dataset.liveCallId));
    const row = e.target.closest('tr.call-row[data-call-id]');
    if (row) {
      const subStep = e.target.closest('.call-batch-subline[data-step-index]');
      const focusIdx = subStep && subStep.dataset.stepIndex ? Number(subStep.dataset.stepIndex) : null;
      openCallDetail(Number(row.dataset.callId), Number.isInteger(focusIdx) && focusIdx > 0 ? { focusStepIndex: focusIdx } : undefined);
    }
  });
  document.addEventListener('click', (e) => {
    const openClientBtn = e.target.closest('#oauthClientsList [data-open-oauth-client]');
    if (openClientBtn) return openOAuthDrawer(openClientBtn.dataset.openOauthClient);
    const moreClientsBtn = e.target.closest('#oauthClientsList [data-open-oauth-drawer]');
    if (moreClientsBtn) return openOAuthDrawer();
    const revokeDrawerBtn = e.target.closest('#oauthDrawerBody button[data-revoke-client]');
    if (revokeDrawerBtn) return revokeOAuthClient(revokeDrawerBtn.dataset.revokeClient, revokeDrawerBtn);
    const chip = e.target.closest('#toolDrawerBody button[data-tool-cat]');
    if (chip) return toggleToolCategory(chip.dataset.toolCat, chip.dataset.catNext === '1');
    const openPresetsBtn = e.target.closest('[data-open-presets]');
    if (openPresetsBtn) { closeToolList(); return openPresetsDrawer(); }
    const toolInfoArea = e.target.closest('#toolDrawerBody .tool-info-area');
    if (toolInfoArea && !e.target.closest('button')) {
      const row = toolInfoArea.closest('[data-tool-hover]');
      if (row && row.dataset.toolHover) {
        if (shownToolName === row.dataset.toolHover) hideToolHoverCard();
        else showToolHoverCard(row.dataset.toolHover, row);
      }
      return;
    }
    const pTestBtn = e.target.closest('#presetsList button[data-preset-test]');
    if (pTestBtn) {
      const idx = pTestBtn.dataset.presetTest.indexOf(':');
      return testPreset(pTestBtn.dataset.presetTest.slice(0, idx), pTestBtn.dataset.presetTest.slice(idx + 1), pTestBtn);
    }
    const pEditBtn = e.target.closest('#presetsList button[data-preset-edit]');
    if (pEditBtn) {
      const idx = pEditBtn.dataset.presetEdit.indexOf(':');
      return editPreset(pEditBtn.dataset.presetEdit.slice(0, idx), pEditBtn.dataset.presetEdit.slice(idx + 1));
    }
    const pDelBtn = e.target.closest('#presetsList button[data-preset-delete]');
    if (pDelBtn) {
      const idx = pDelBtn.dataset.presetDelete.indexOf(':');
      return deletePreset(pDelBtn.dataset.presetDelete.slice(0, idx), pDelBtn.dataset.presetDelete.slice(idx + 1), pDelBtn);
    }
    const pSuggBtn = e.target.closest('#presetSuggestions button[data-preset-suggest]');
    if (pSuggBtn) return addSuggestedPreset(Number(pSuggBtn.dataset.presetSuggest), pSuggBtn);
    const profSelBtn = e.target.closest('#profilesList button[data-profile-select]');
    if (profSelBtn) {
      const targetId = profSelBtn.dataset.profileSelect;
      if (targetId !== selectedProfileEditId && !confirmDiscardUnsavedProfile()) return;
      const st = getProfilesState(lastDashboard);
      const prof = st.profiles && st.profiles[targetId];
      if (prof) {
        loadProfileIntoEditor(prof);
        prevProfilesDrawerKey = '';
        renderProfilesDrawer(lastDashboard, { force: true });
      }
      return;
    }
    const profMatClear = e.target.closest('#profileEditorBody button[data-prof-matrix-clear]');
    if (profMatClear && profileEditorDraft && !(profileEditorDraft.builtIn && profileDetailMode !== 'fork')) {
      syncDraftFromEditorInputs();
      profileEditorDraft.toolPolicy = { mode: 'allowlist', tools: [] };
      refreshProfileToolMatrixOnly();
      return;
    }
    const profMatCat = e.target.closest('#profileEditorBody button[data-prof-matrix-cat]');
    if (profMatCat && profileEditorDraft && !(profileEditorDraft.builtIn && profileDetailMode !== 'fork')) {
      syncDraftFromEditorInputs();
      const cat = profMatCat.dataset.profMatrixCat;
      const enable = profMatCat.dataset.profMatrixNext === '1';
      const eligible = getEligibleToolsForDraft(profileEditorDraft, lastDashboard);
      const inCat = eligible.filter(t => (t.category || 'Other') === cat);
      const set = getEffectiveAllowSet(profileEditorDraft, eligible);
      for (const t of inCat) {
        if (enable) set.add(t.name);
        else set.delete(t.name);
      }
      if (eligible.length > 0 && set.size === eligible.length && eligible.every(t => set.has(t.name))) {
        profileEditorDraft.toolPolicy = { mode: 'all_except_disabled', tools: [] };
      } else {
        profileEditorDraft.toolPolicy = { mode: 'allowlist', tools: [...set] };
      }
      refreshProfileToolMatrixOnly();
      return;
    }
    const cliReplLogsBtn = e.target.closest('#profileEditorBody button[data-cli-repl-logs]');
    if (cliReplLogsBtn) return openReplLogs(cliReplLogsBtn.dataset.cliReplLogs);
    const cliReplStopBtn = e.target.closest('#profileEditorBody button[data-cli-repl-stop]');
    if (cliReplStopBtn) return stopCliReplSession(cliReplStopBtn.dataset.cliReplStop, cliReplStopBtn);
    const cliAddBtn = e.target.closest('#profileEditorBody button[data-cli-add]');
    if (cliAddBtn && profileEditorDraft && !(profileEditorDraft.builtIn && profileDetailMode !== 'fork')) {
      syncDraftFromEditorInputs();
      openCliToolDrawer(-1);
      return;
    }
    const cliEditBtn = e.target.closest('#profileEditorBody button[data-cli-edit]');
    if (cliEditBtn && profileEditorDraft && !(profileEditorDraft.builtIn && profileDetailMode !== 'fork')) {
      syncDraftFromEditorInputs();
      const idx = Number(cliEditBtn.dataset.cliEdit);
      openCliToolDrawer(idx);
      return;
    }
    const cliToggleBtn = e.target.closest('#profileEditorBody button[data-cli-toggle]');
    if (cliToggleBtn && profileEditorDraft && !(profileEditorDraft.builtIn && profileDetailMode !== 'fork')) {
      syncDraftFromEditorInputs();
      if (cliToolFormOpen) syncCliToolDraftFromInputs();
      const idx = Number(cliToggleBtn.dataset.cliToggle);
      const entry = (profileEditorDraft.cliTools || [])[idx];
      if (entry) {
        entry.enabled = entry.enabled === false ? true : false;
        const sub = document.getElementById('profCliSubpanel');
        if (sub) sub.innerHTML = renderCliToolsSubpanelInnerHtml(profileEditorDraft, lastDashboard);
        setProfileEditorMsg('Toggled "' + entry.identifier + '" — click "Save" to persist.', true);
      }
      return;
    }
    const cliDelBtn = e.target.closest('#profileEditorBody button[data-cli-delete]');
    if (cliDelBtn && profileEditorDraft && !(profileEditorDraft.builtIn && profileDetailMode !== 'fork')) {
      syncDraftFromEditorInputs();
      if (cliToolFormOpen) syncCliToolDraftFromInputs();
      const idx = Number(cliDelBtn.dataset.cliDelete);
      const list = profileEditorDraft.cliTools || [];
      if (idx >= 0 && idx < list.length) {
        const removed = list.splice(idx, 1)[0];
        if (cliToolEditIndex === idx) {
          closeCliToolDrawer();
        } else if (cliToolEditIndex > idx) {
          cliToolEditIndex--;
        }
        const sub = document.getElementById('profCliSubpanel');
        if (sub) sub.innerHTML = renderCliToolsSubpanelInnerHtml(profileEditorDraft, lastDashboard);
        setProfileEditorMsg('Removed "' + (removed?.identifier || 'CLI') + '" — click "Save" to persist.', true);
      }
      return;
    }
    const cliBrowseBtn = e.target.closest('#cliToolDrawerBody button[data-cli-browse]');
    if (cliBrowseBtn) return browseCliExecutablePath(cliBrowseBtn);
    const cliModeBtn = e.target.closest('#cliToolDrawerBody button[data-cli-mode]');
    if (cliModeBtn && cliToolDraft) {
      syncCliToolDraftFromInputs();
      cliToolDraft.mode = cliModeBtn.dataset.cliMode || 'oneshot';
      const drawerBody = document.getElementById('cliToolDrawerBody');
      if (drawerBody) {
        drawerBody.querySelectorAll('button[data-cli-mode]').forEach(b => b.classList.toggle('active', b.dataset.cliMode === cliToolDraft.mode));
        const hintEl = document.getElementById('cliModeHint');
        if (hintEl) hintEl.textContent = cliModeHelpText(cliToolDraft.mode);
      }
      return;
    }
    const row = e.target.closest('#consoleViewport [data-console-call]');
    if (row) return openCallDetail(Number(row.dataset.consoleCall));
    const expandBtn = e.target.closest('#callDrawerBody button[data-diff-expand]');
    if (expandBtn) {
      const block = expandBtn.closest('.diff-block');
      if (block) block.querySelectorAll('.diff-lines-rest').forEach(el => { el.style.display = 'block'; });
      expandBtn.remove();
      return;
    }
    const modeBtn = e.target.closest('#callDrawerBody button[data-diff-mode]');
    if (modeBtn) {
      const block = modeBtn.closest('.diff-block');
      const uni = block && block.querySelector('.diff-unified');
      const spl = block && block.querySelector('.diff-split');
      if (uni && spl) {
        const showSplit = spl.style.display === 'none';
        uni.style.display = showSplit ? 'none' : 'block';
        spl.style.display = showSplit ? 'grid' : 'none';
        modeBtn.textContent = showSplit ? 'Unified' : 'Split';
      }
      return;
    }
    const copyTextBtn = e.target.closest('#callDrawerBody button[data-copy-text]');
    if (copyTextBtn && navigator.clipboard) {
      navigator.clipboard.writeText(copyTextBtn.dataset.copyText || '').then(() => {
        const orig = copyTextBtn.textContent;
        copyTextBtn.textContent = 'Copied!';
        setTimeout(() => { copyTextBtn.textContent = orig; }, 1200);
      }).catch(() => {});
      return;
    }
    const copyTaBtn = e.target.closest('#callDrawerBody button[data-copy-textarea]');
    if (copyTaBtn) {
      const detail = copyTaBtn.closest('.detail-row');
      const ta = detail && detail.querySelector('textarea');
      if (ta && navigator.clipboard) {
        navigator.clipboard.writeText(ta.value).then(() => {
          const orig = copyTaBtn.textContent;
          copyTaBtn.textContent = 'Copied!';
          setTimeout(() => { copyTaBtn.textContent = orig; }, 1200);
        }).catch(() => {});
      }
      return;
    }
  });
  document.addEventListener('change', (e) => {
    const cb = e.target.closest('#toolDrawerBody input[data-toggle-tool]');
    if (cb && !cb.disabled) toggleSingleTool(cb.dataset.toggleTool, cb.checked);
    if (e.target && e.target.id === 'profToolAllEligibleCb' && profileEditorDraft && !(profileEditorDraft.builtIn && profileDetailMode !== 'fork')) {
      syncDraftFromEditorInputs();
      const eligible = getEligibleToolsForDraft(profileEditorDraft, lastDashboard);
      if (e.target.checked) {
        profileEditorDraft.toolPolicy = { mode: 'all_except_disabled', tools: [] };
      } else {
        const curSet = getEffectiveAllowSet(profileEditorDraft, eligible);
        profileEditorDraft.toolPolicy = { mode: 'allowlist', tools: [...curSet] };
      }
      refreshProfileToolMatrixOnly();
    }
    const pmCb = e.target.closest('#profileEditorBody input[data-prof-matrix-tool]');
    if (pmCb && profileEditorDraft && !(profileEditorDraft.builtIn && profileDetailMode !== 'fork')) {
      syncDraftFromEditorInputs();
      const eligible = getEligibleToolsForDraft(profileEditorDraft, lastDashboard);
      const set = getEffectiveAllowSet(profileEditorDraft, eligible);
      if (pmCb.checked) set.add(pmCb.dataset.profMatrixTool);
      else set.delete(pmCb.dataset.profMatrixTool);
      if (eligible.length > 0 && set.size === eligible.length && eligible.every(t => set.has(t.name))) {
        profileEditorDraft.toolPolicy = { mode: 'all_except_disabled', tools: [] };
      } else {
        profileEditorDraft.toolPolicy = { mode: 'allowlist', tools: [...set] };
      }
      refreshProfileToolMatrixOnly();
    }
    if (e.target && e.target.id === 'profEditShellDisabled' && profileEditorDraft && !(profileEditorDraft.builtIn && profileDetailMode !== 'fork')) {
      syncDraftFromEditorInputs();
      refreshProfileToolMatrixOnly();
    }
  });
  document.addEventListener('input', (e) => {
    if (e.target && e.target.id === 'newProfileNameInput') {
      const cnt = document.getElementById('newProfileNameCount');
      if (cnt) cnt.textContent = e.target.value.length + '/' + PROFILE_NAME_MAX_LEN;
    }
    if (e.target && e.target.id === 'newProfileDescInput') {
      const cnt = document.getElementById('newProfileDescCount');
      if (cnt) cnt.textContent = e.target.value.length + '/' + PROFILE_DESC_MAX_LEN;
    }
    if (e.target && e.target.id === 'profEditName') {
      const cnt = document.getElementById('profEditNameCount');
      if (cnt) cnt.textContent = e.target.value.length + '/' + PROFILE_NAME_MAX_LEN;
      const heading = document.getElementById('profileDetailHeading');
      if (heading) heading.textContent = e.target.value.trim() || 'Untitled Profile';
    }
    if (e.target && e.target.id === 'profEditDesc') {
      const cnt = document.getElementById('profEditDescCount');
      if (cnt) cnt.textContent = e.target.value.length + '/' + PROFILE_DESC_MAX_LEN;
    }
    if (e.target && e.target.id === 'profToolSearchInput') {
      profileToolSearch = e.target.value || '';
      refreshProfileToolMatrixOnly();
    }
    if (e.target && e.target.id === 'cliFormDefaultArgs') {
      const prev = document.getElementById('cliFormArgsPreview');
      if (prev) prev.innerHTML = renderCliArgsPreviewHtml(e.target.value);
    }
    if (e.target && e.target.id === 'cliFormPath' && cliToolDraft) {
      cliToolDraft.executablePath = e.target.value.trim();
      const warnSlot = document.getElementById('cliShellWarnSlot');
      if (warnSlot) {
        const isShell = isShellBinaryClientPath(cliToolDraft.executablePath);
        const bn = cliToolDraft.executablePath.replace(/\\/g, '/').split('/').pop() || '';
        warnSlot.innerHTML = isShell
          ? '<div class="cli-shell-warn">' +
              '<div><strong>Warning:</strong> <code>' + esc(bn) + '</code> is a general shell interpreter. Allowlisting it bypasses CLI Sandbox restrictions and grants arbitrary command execution.</div>' +
              '<label class="check-pill" style="color:var(--err-text);font-size:11px;">' +
                '<input type="checkbox" id="cliFormAllowShell"' + (cliToolDraft.allowShellBinary ? ' checked' : '') + '>' +
                '<span>I understand the risk and explicitly allow this shell interpreter</span>' +
              '</label>' +
            '</div>'
          : '';
      }
    }
  });
}

let prevSessionsKey = '';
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
}

let serverStartedAt = null;
const liveCallStartMs = new Map();
function fmtUptime(s){
  if (s < 60) return s + 's';
  if (s < 3600) return Math.floor(s/60) + 'm ' + (s%60) + 's';
  return Math.floor(s/3600) + 'h ' + Math.floor((s%3600)/60) + 'm';
}
function formatLiveElapsed(ms){
  const clamped = Math.max(0, Math.round(Number(ms) || 0));
  if (clamped < 1000) return clamped + ' ms…';
  return fmtUptime(Math.floor(clamped / 1000)) + '…';
}
function tickUptime(){
  if (!serverStartedAt) return;
  const started = new Date(serverStartedAt).getTime();
  if (!isFinite(started)) return;
  const el = document.getElementById('stUptime');
  if (el) el.textContent = '⏱ Uptime: ' + fmtUptime(Math.floor((Date.now() - started) / 1000));
}
function tickLiveTimes(){
  if (typeof document === 'undefined') return;
  document.querySelectorAll('[data-time-ago]').forEach(el => {
    const iso = el.getAttribute('data-time-ago');
    if (!iso) return;
    const next = timeAgo(iso);
    if (el.textContent !== next) el.textContent = next;
  });
  document.querySelectorAll('[data-live-elapsed]').forEach(el => {
    const id = Number(el.getAttribute('data-live-elapsed'));
    let startMs = liveCallStartMs.get(id);
    if (startMs == null) {
      const attr = Number(el.getAttribute('data-live-start-ms'));
      if (isFinite(attr) && attr > 0) startMs = attr;
    }
    if (startMs != null && isFinite(startMs)) {
      const next = formatLiveElapsed(Date.now() - startMs);
      if (el.textContent !== next) el.textContent = next;
    }
  });
  const timerEl = document.getElementById('oauthPopTimer');
  if (timerEl && timerEl.dataset && timerEl.dataset.expiresAt) {
    const next = formatOAuthCountdown(timerEl.dataset.expiresAt, timerEl.dataset.extraQueued);
    if (next && timerEl.textContent !== next) timerEl.textContent = next;
  }
}
function tickClock(){
  if (typeof document !== 'undefined' && document.hidden) return;
  tickUptime();
  tickLiveTimes();
}

let prevCallsKey = '';
let prevEventsKey = '';
let prevJobsKey = '';
let prevReplKey = '';
let prevOAuthKey = '';
let prevTransportKey = '';

let callsFilterMode = 'all';
let callsSearchQuery = '';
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

function setCallsFilter(mode){
  callsFilterMode = mode || 'all';
  if (typeof document !== 'undefined') {
    document.querySelectorAll('#callsFilters .term-filter').forEach(b => {
      b.classList.toggle('active', b.dataset.callFilter === callsFilterMode);
    });
  }
  prevCallsKey = '';
  if (lastDashboard) renderCallsTable(lastDashboard);
}

function setCallsSearch(val){
  callsSearchQuery = String(val || '');
  prevCallsKey = '';
  if (lastDashboard) renderCallsTable(lastDashboard);
}

function exportCallHistory(btn){
  const calls = filterRecentCalls((lastDashboard && lastDashboard.recentCalls) || [], callsFilterMode, callsSearchQuery);
  const project = (lastDashboard && lastDashboard.project) || '';
  const lines = [
    '# Easy MCP Tool Call Audit Log',
    '',
    '- **Project:** `' + project + '`',
    '- **Exported:** ' + new Date().toISOString(),
    '- **Entries:** ' + calls.length + (callsFilterMode !== 'all' ? ' (filter: ' + callsFilterMode + ')' : ''),
    '',
    '| # | Time | Source | Duration | Status | Summary |',
    '|---|---|---|---|---|---|',
    ...calls.map(c => {
      const sum = String(c.ok ? (c.summary || c.tool) : (c.error || c.summary || 'Error')).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
      return '| #' + c.id + ' | ' + (c.ts || '') + ' | ' + (c.source || 'MCP') + ' | ' + (c.ms ?? 0) + ' ms | ' + (c.ok ? 'OK' : 'ERROR') + ' | ' + sum + ' |';
    })
  ];
  const blob = new Blob([lines.join('\n') + '\n'], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'easy-mcp-audit-' + new Date().toISOString().replace(/[:.]/g, '-') + '.md';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  if (btn) {
    const orig = btn.textContent;
    btn.textContent = 'Exported!';
    setTimeout(() => { btn.textContent = orig; }, 1200);
  }
}

async function openJobLogs(jobId){
  stopDrawerPoll();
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
    const r = await fetch(withWsQuery('/api/job-logs?id=' + encodeURIComponent(jobId)), { headers: { 'X-Easy-Mcp-Admin': ADMIN } });
    const d = await r.json();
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
        if (document.hidden || inFlight || !activeDrawerPoll || activeDrawerPoll.kind !== 'job' || activeDrawerPoll.targetId !== jobId) return;
        inFlight = true;
        try {
          const pr = await fetch(withWsQuery('/api/job-logs?id=' + encodeURIComponent(jobId)), { headers: { 'X-Easy-Mcp-Admin': ADMIN } });
          if (!activeDrawerPoll || activeDrawerPoll.kind !== 'job' || activeDrawerPoll.targetId !== jobId) return;
          const pd = await pr.json();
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
    if (headMeta) headMeta.innerHTML = '<div class="call-head-title"><span class="pill err">Error</span></div>';
    body.innerHTML = detailTextareaRow('Details', e.message, { variant: 'err', wrap: true });
  }
}

async function openReplLogs(key){
  stopDrawerPoll();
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
    const r = await fetch(withWsQuery('/api/cli/repl-logs?key=' + encodeURIComponent(key)), { headers: { 'X-Easy-Mcp-Admin': ADMIN } });
    const d = await r.json();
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
        if (document.hidden || inFlight || !activeDrawerPoll || activeDrawerPoll.kind !== 'repl' || activeDrawerPoll.targetId !== key) return;
        inFlight = true;
        try {
          const pr = await fetch(withWsQuery('/api/cli/repl-logs?key=' + encodeURIComponent(key)), { headers: { 'X-Easy-Mcp-Admin': ADMIN } });
          if (!activeDrawerPoll || activeDrawerPoll.kind !== 'repl' || activeDrawerPoll.targetId !== key) return;
          if (pr.status === 404) {
            const stEl = document.getElementById('replDrawerStatus');
            if (stEl) { stEl.className = 'pill info'; stEl.innerHTML = '<span>closed</span>'; }
            const sb = document.getElementById('replDrawerStopBtn');
            if (sb) sb.remove();
            stopDrawerPoll();
            return;
          }
          const pd = await pr.json();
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
    if (headMeta) headMeta.innerHTML = '<div class="call-head-title"><span class="pill err">Error</span></div>';
    body.innerHTML = detailTextareaRow('Details', e.message, { variant: 'err', wrap: true });
  }
}

function formatDurationShort(ms){
  const n = Math.max(0, Number(ms) || 0);
  if (n < 1000) return Math.round(n) + ' ms';
  if (n < 60000) return (n / 1000).toFixed(1) + 's';
  const m = Math.floor(n / 60000);
  const s = Math.floor((n % 60000) / 1000);
  return m + 'm ' + s + 's';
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

function reconcileTableRows(tbody, items, getKey, emptyRowHtml, opts){
  if (!tbody) return;
  if (!items.length) {
    tbody.innerHTML = emptyRowHtml || '';
    return;
  }
  const animateShift = !!(opts && opts.animateShift);
  const reducedMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const doAnim = animateShift && !reducedMotion;

  const prevTops = new Map();
  let hadDataRows = false;
  if (doAnim) {
    for (const child of [...tbody.children]) {
      const k = getKey(child);
      if (k) {
        hadDataRows = true;
        prevTops.set(k, child.getBoundingClientRect().top);
      }
    }
  }

  const desiredKeys = new Set(items.map(it => it.key));
  const existing = new Map();
  for (const child of [...tbody.children]) {
    const k = getKey(child);
    if (!k || !desiredKeys.has(k)) {
      child.remove();
    } else {
      existing.set(k, child);
    }
  }

  let tmp = null;
  const insertedRows = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    let tr = existing.get(it.key);
    if (tr) {
      if (tr.dataset.rowState !== it.stateKey) {
        // Patch live batch rows in place so the shimmer on the "Batch" line never resets and sublines update smoothly
        if (it.liveBatch && tr.classList.contains('call-batch-live')) {
          const headTextEl = tr.querySelector('.call-batch-head-text');
          if (headTextEl) headTextEl.innerHTML = it.batchHeadHtml || '';
          const subBox = tr.querySelector('.call-batch-sublines');
          if (subBox && Array.isArray(it.liveSteps)) {
            const existingByIdx = new Map();
            for (const el of [...subBox.children]) {
              const idxKey = el.dataset.stepIndex || el.dataset.stepKey || '';
              if (idxKey) existingByIdx.set(idxKey, el);
            }
            for (let pos = 0; pos < it.liveSteps.length; pos++) {
              const st = it.liveSteps[pos];
              const idxKey = st.index != null ? String(st.index) : String(st.tool ?? pos);
              const sk = idxKey + ':' + batchStepStateCode(st);
              let node = existingByIdx.get(idxKey);
              if (node) {
                if (node.dataset.stepKey !== sk) {
                  const holder = document.createElement('div');
                  holder.innerHTML = formatBatchStepSublineHtml(st, false);
                  const nextNode = holder.firstElementChild;
                  if (nextNode) {
                    node.className = nextNode.className;
                    node.dataset.stepKey = sk;
                    node.innerHTML = nextNode.innerHTML;
                  }
                }
              } else {
                const holder = document.createElement('div');
                holder.innerHTML = formatBatchStepSublineHtml(st, doAnim);
                node = holder.firstElementChild;
                if (node) existingByIdx.set(idxKey, node);
              }
              if (node && subBox.children[pos] !== node) {
                subBox.insertBefore(node, subBox.children[pos] || null);
              }
            }
            subBox.style.display = subBox.children.length ? '' : 'none';
          }
          tr.dataset.rowState = it.stateKey;
        } else {
          if (!tmp) tmp = document.createElement('tbody');
          tmp.innerHTML = it.html;
          const parsed = tmp.firstElementChild;
          if (parsed) {
            tr.className = parsed.className;
            if (parsed.dataset.liveCallId) tr.dataset.liveCallId = parsed.dataset.liveCallId;
            else delete tr.dataset.liveCallId;
            if (parsed.dataset.callId) tr.dataset.callId = parsed.dataset.callId;
            else delete tr.dataset.callId;
            if (parsed.dataset.jobRowId) tr.dataset.jobRowId = parsed.dataset.jobRowId;
            else delete tr.dataset.jobRowId;
            tr.innerHTML = parsed.innerHTML;
            tr.dataset.rowState = it.stateKey;
          }
        }
      }
    } else {
      if (!tmp) tmp = document.createElement('tbody');
      tmp.innerHTML = it.html;
      tr = tmp.firstElementChild;
      if (tr) {
        tr.dataset.rowState = it.stateKey;
        insertedRows.push(tr);
      }
    }
    if (tr && tbody.children[i] !== tr) {
      tbody.insertBefore(tr, tbody.children[i] || null);
    }
  }

  if (doAnim && hadDataRows) {
    for (const tr of insertedRows) {
      tr.classList.add('call-row-enter');
      if (tr._enterTimer) clearTimeout(tr._enterTimer);
      tr._enterTimer = setTimeout(() => {
        tr.classList.remove('call-row-enter');
        tr._enterTimer = null;
      }, 300);
    }
    const shifted = [];
    for (const child of [...tbody.children]) {
      const k = getKey(child);
      if (!k || !prevTops.has(k)) continue;
      const oldTop = prevTops.get(k);
      const newTop = child.getBoundingClientRect().top;
      const deltaY = oldTop - newTop;
      if (Math.abs(deltaY) >= 1) {
        shifted.push({ el: child, deltaY });
      }
    }
    if (shifted.length) {
      for (const s of shifted) {
        if (s.el._shiftTimer) { clearTimeout(s.el._shiftTimer); s.el._shiftTimer = null; }
        s.el.style.transition = 'none';
        s.el.style.transform = 'translateY(' + s.deltaY + 'px)';
      }
      void tbody.offsetHeight;
      for (const s of shifted) {
        s.el.style.transition = 'transform 260ms cubic-bezier(0.22, 1, 0.36, 1)';
        s.el.style.transform = '';
        s.el._shiftTimer = setTimeout(() => {
          s.el.style.transition = '';
          s.el.style.transform = '';
          s.el._shiftTimer = null;
        }, 290);
      }
    }
  }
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

function triggerCallFinishShimmer(tr, shimmerCls){
  if (!tr || !shimmerCls) return;
  tr.classList.remove('call-row-enter', 'row-finish-ok', 'row-finish-err', 'row-finish-detach');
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
    tr.classList.remove('row-finish-ok', 'row-finish-err', 'row-finish-detach');
    if (tr._finishShimmerTimer) {
      clearTimeout(tr._finishShimmerTimer);
      tr._finishShimmerTimer = null;
    }
  };
  tr.addEventListener('animationend', cleanup, { once: true });
  tr._finishShimmerTimer = setTimeout(cleanup, 1200);
}

let jobsTableHydrated = false;
const prevJobStatuses = new Map();

let prevCallsFilterState = '';
let callsTableHydrated = false;
let maxSeenDoneCallId = 0;
const seenDoneCallIds = new Set();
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
  const doneKey = filteredCalls.length ? (filteredCalls[0].id + ':' + filteredCalls.length) : '0';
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

function fmtBytesShort(n){
  const b = Number(n) || 0;
  if (!b) return '—';
  if (b < 1024) return b + ' B';
  if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
  return (b / 1048576).toFixed(1) + ' MB';
}

let tickInFlight = false;
let tickQueued = false;

async function handleAuthSecretRotated(){
  try {
    const lastReload = Number(sessionStorage.getItem('emcp-auth-reload-ts') || '0');
    if (Date.now() - lastReload < 8000) return false;
    const probe = await fetch('/', { cache: 'no-store' });
    if (probe.ok) {
      sessionStorage.setItem('emcp-auth-reload-ts', String(Date.now()));
      location.reload();
      return true;
    }
  } catch {}
  return false;
}

async function tick(){
  if (document.hidden) return;
  if (tickInFlight) { tickQueued = true; return; }
  tickInFlight = true;
  try {
    const res = await fetch(withWsQuery('/api/dashboard'), { headers: { 'X-Easy-Mcp-Admin': ADMIN } });
    if (res.status === 401) {
      if (await handleAuthSecretRotated()) return;
      throw new Error('Unauthorized');
    }
    if (res.status === 404 && selectedWorkspaceId !== 'default') {
      persistSelectedWorkspace('default');
      resetTransientWorkspaceState();
      prevWorkspacesKey = '';
      tickQueued = true;
      return;
    }
    if (!res.ok) {
      throw new Error('HTTP ' + res.status);
    }
    const d = await res.json();

    // If selected workspace was deleted (e.g. from another browser tab), fall back gracefully
    if (Array.isArray(d.workspaces) && d.workspaces.length && selectedWorkspaceId !== 'default') {
      const stillExists = d.workspaces.some(w => w.id === selectedWorkspaceId);
      if (!stillExists) {
        persistSelectedWorkspace('default');
        resetTransientWorkspaceState();
        prevWorkspacesKey = '';
        tickQueued = true;
        return;
      }
    }

    lastDashboard = d;

    // Sync version labels across landing meta bar
    if (d.version) {
      const verLabel = 'v' + d.version;
      const lv = document.getElementById('landingVersionText');
      if (lv) lv.textContent = verLabel;
      const lw = document.getElementById('landingWhatsNewVersion');
      if (lw) lw.textContent = verLabel;
    }

    // Landing workspace list
    renderLandingWorkspaces(d);

    // If user is currently in New Workspace Draft Mode, preserve draft form inputs & hide live banners
    if (isNewWorkspaceDraft) {
      renderMcpDraftState();
      return;
    }

    const missingWarnEl = document.getElementById('missingRootWarn');
    if (missingWarnEl) missingWarnEl.style.display = d.rootMissing ? 'flex' : 'none';

    const wsTunMode = d.workspaceTunnelMode || 'none';

    // Topbar workspace label (inline rename for custom workspaces) + separate status flags & nav dots
    const effReadOnly = !!d.readOnly || !!d.profilesSummary?.activeProfileReadOnly;
    const effDisableShell = !!d.disableShell || !!d.profilesSummary?.activeProfileShellDisabled;
    const wsTitleLabel = d.workspaceName || 'Default';
    const isEditableWs = d.isDefaultWorkspace === false;
    const pill = document.getElementById('topbarWsBadge');
    if (pill) {
      pill.classList.toggle('is-editable', isEditableWs);
      pill.title = isEditableWs ? 'Click workspace name to rename' : wsTitleLabel;
    }
    const statusLine = document.getElementById('statusLine');
    if (statusLine && !isRenamingWorkspace) {
      statusLine.textContent = wsTitleLabel;
      statusLine.title = isEditableWs ? 'Click to rename workspace' : wsTitleLabel;
    }
    const flagsEl = document.getElementById('wsStatusFlags');
    if (flagsEl) {
      const flagPills = [];
      if (effReadOnly) flagPills.push('<span class="ws-flag-pill">READ-ONLY</span>');
      if (d.protectSecrets === false) flagPills.push('<span class="ws-flag-pill">SECRETS OFF</span>');
      if (d.skipJail) flagPills.push('<span class="ws-flag-pill is-danger">NO JAIL</span>');
      flagsEl.innerHTML = flagPills.join('');
      flagsEl.style.display = flagPills.length ? 'inline-flex' : 'none';
    }
    const mcpDot = document.getElementById('navMcpWarnDot');
    if (mcpDot) mcpDot.style.display = (d.rootMissing || !!(wsTunMode !== 'none' && d.tunnelError)) ? 'inline-block' : 'none';
    const callsDot = document.getElementById('navCallsLiveDot');
    if (callsDot) callsDot.style.display = (Array.isArray(d.inFlightCalls) && d.inFlightCalls.length > 0) ? 'inline-block' : 'none';
    const secDot = document.getElementById('navSecurityWarnDot');
    if (secDot) secDot.style.display = (d.skipJail || !effDisableShell || d.protectSecrets === false) ? 'inline-block' : 'none';

    document.getElementById('jailWarn').style.display = d.skipJail ? 'flex' : 'none';
    setShellWarnVisible(!effDisableShell);
    const secretsWarnEl = document.getElementById('secretsWarn');
    if (secretsWarnEl) secretsWarnEl.style.display = d.protectSecrets === false ? 'flex' : 'none';
    document.getElementById('togReadOnly').checked = d.readOnly;
    document.getElementById('togDisableShell').checked = effDisableShell;
    const tps = document.getElementById('togProtectSecrets');
    if (tps) tps.checked = d.protectSecrets !== false;
    document.getElementById('togSkipJail').checked = d.skipJail;
    renderWorkspaceFolders(buildFoldersArray(d));
    const psEl = document.getElementById('presetsSummary');
    if (psEl) {
      const gCnt = Object.keys(d.globalPresets || {}).length;
      const wCnt = Object.keys(d.workspacePresets || {}).length + Object.keys(d.projectPresets || {}).length;
      const effCnt = d.presetsCount ?? Object.keys(d.effectivePresets || {}).length;
      psEl.textContent = effCnt
        ? effCnt + ' active (' + wCnt + ' workspace · ' + gCnt + ' global) · runs with shell: false'
        : '0 configured · runs allowlisted commands without a shell';
    }
    const pDrawer = document.getElementById('presetsDrawer');
    if (pDrawer && pDrawer.classList.contains('open')) renderPresetsDrawer(d);
    renderProfilesBadge(d);
    if (currentView === 'workspace' && currentWorkspaceTab === 'profiles') {
      renderProfilesDrawer(d);
      ensureActiveProfileLoadedInEditor(d);
    }
    const toolDrawer = document.getElementById('toolDrawer');
    if (toolDrawer && toolDrawer.classList.contains('open')) {
      const nextToolKey = JSON.stringify([d.profilesSummary?.activeProfileName || 'Default', d.toolsCount, toolDrawerSearch, toolDrawerHideLocked, (d.allTools || []).map(t => [t.name, !!t.disabled, !!t.profileBlocked, !!t.policyHidden, !!t.hidden])]);
      if (nextToolKey !== prevToolListKey) renderToolList(d);
    }
    const osEl = document.getElementById('oauthSummary');
    if (osEl) {
      const oc = Number(d.oauthApprovedClients) || 0;
      const at = Number(d.oauthActiveAccessTokens) || 0;
      const rt = Number(d.oauthActiveRefreshTokens) || 0;
      osEl.innerHTML = '<div>' + oc + ' approved client' + (oc === 1 ? '' : 's') + '</div><div>' + at + ' access · ' + rt + ' refresh</div>';
    }
    const clientsList = d.oauthClients || [];
    const oauthKey = JSON.stringify([d.oauthApprovedClients || 0, d.oauthActiveAccessTokens ?? 0, d.oauthActiveRefreshTokens ?? 0, clientsList]);
    if (oauthKey !== prevOAuthKey) {
      prevOAuthKey = oauthKey;
      const ocl = document.getElementById('oauthClientsList');
      if (ocl) {
        if (!clientsList.length) {
          ocl.innerHTML = '<div class="oauth-clients-empty">No approved OAuth clients</div>';
        } else {
          const visibleClients = clientsList.slice(0, 3);
          const overflowCount = Math.max(0, clientsList.length - 3);
          ocl.innerHTML = visibleClients.map(c =>
            '<button type="button" class="oauth-client-compact" data-open-oauth-client="' + esc(c.id) + '" title="View details for ' + esc(c.name) + '">' +
            '<span class="oauth-client-name">' + esc(c.name) + '</span></button>'
          ).join('') + (overflowCount > 0
            ? '<button type="button" class="oauth-client-more" data-open-oauth-drawer="1" title="View all ' + clientsList.length + ' approved clients">...more</button>'
            : '');
        }
      }
      const oauthDrawerEl = document.getElementById('oauthDrawer');
      if (oauthDrawerEl && oauthDrawerEl.classList.contains('open')) renderOAuthDrawer(d);
    }

    const ep = computeDisplayedEndpoint(d);
    document.getElementById('mcpUrl').value = ep.value;
    const copyBtn = document.getElementById('copyLinkBtn');
    if (copyBtn) copyBtn.disabled = !ep.copyable;
    const lmUrl = document.getElementById('linkModeUrlOnly'), lmTok = document.getElementById('linkModeWithToken');
    if (lmUrl && lmTok) {
      lmUrl.classList.toggle('active', !d.includeTokenInLink);
      lmTok.classList.toggle('active', !!d.includeTokenInLink);
    }
    const tc = document.getElementById('tunCloudflare'), tf = document.getElementById('tunFunnel'), tn = document.getElementById('tunNone');
    if (tc && tf) {
      tc.classList.toggle('active', wsTunMode === 'cloudflare');
      tf.classList.toggle('active', wsTunMode === 'funnel');
      if (tn) tn.classList.toggle('active', wsTunMode === 'none');
    }
    syncCfProtoFade(wsTunMode === 'cloudflare');
    const te = document.getElementById('tunError');
    if (te) {
      te.textContent = (wsTunMode !== 'none' && d.tunnelError) ? d.tunnelError : '';
      te.style.color = d.tunnelErrorSeverity === 'warn' ? 'var(--gold)' : '#e5484d';
    }
    const rb = document.getElementById('tunReconnectBtn');
    if (rb) rb.style.display = (wsTunMode === 'cloudflare' && d.tunnelError && (d.tunnelErrorSeverity === 'error' || d.tunnelErrorSeverity === 'warn')) ? 'inline-flex' : 'none';

    // Telemetry
    serverStartedAt = d.startedAt || serverStartedAt;
    tickClock();
    const elCalls = document.getElementById('stCalls'); if (elCalls) elCalls.textContent = d.totalCalls;
    document.getElementById('stErrors').textContent = d.totalErrors;
    document.getElementById('stSessions').textContent = d.activeSessions;
    const toolsCell = document.getElementById('toolsCell');
    if (toolsCell) toolsCell.title = 'View registered tools (' + (d.toolsCount ?? 0) + ' exposed)';

    // Recent tool calls (live in-flight rows + filterable icon-prefixed clickable rows)
    renderCallsTable(d);

    // Transport & HTTP errors
    const tErrors = d.transportErrors || [];
    const tCard = document.getElementById('transportCard');
    if (tCard) {
      tCard.style.display = tErrors.length ? 'block' : 'none';
      const tcEl = document.getElementById('transportCount');
      if (tcEl) tcEl.textContent = '(' + tErrors.length + ')';
      const tKey = JSON.stringify(tErrors);
      if (tKey !== prevTransportKey) {
        prevTransportKey = tKey;
        const tb = document.getElementById('transportBody');
        const tTbl = tb.closest('table');
        if (tTbl) tTbl.classList.toggle('is-empty', tErrors.length === 0);
        tb.innerHTML = tErrors.map(e =>
          '<tr><td class="mono" title="' + esc(e.ts) + '">' + clock(e.ts) + '</td>' +
          '<td><span class="pill err">HTTP ' + esc(e.status) + '</span></td>' +
          '<td class="mono">' + esc(e.method + ' ' + e.path) + '</td>' +
          '<td class="mono muted">' + fmtBytesShort(e.bytes) + '</td>' +
          '<td class="detail mono" title="' + esc(e.message + (e.ua ? ' · UA: ' + e.ua : '')) + '">' + esc(e.message) + '</td></tr>'
        ).join('');
      }
    }

    // Active sessions + session events
    renderSessions(d);
    const evList = d.sessionEvents || [];
    const evCntEl = document.getElementById('sessionEventsCount');
    if (evCntEl) evCntEl.textContent = '(' + evList.length + ')';
    const eventsKey = JSON.stringify(evList);
    if (eventsKey !== prevEventsKey) {
      prevEventsKey = eventsKey;
      document.getElementById('sessionEvents').innerHTML = evList.map(e =>
        '<div>' + clock(e.ts) + ' · ' + esc(e.kind) + ' <span class="pill info">' + esc(e.action) + '</span> <span class="muted">' + esc(e.id) + '</span></div>'
      ).join('') || '<div class="muted">No session events yet.</div>';
    }

    // Live shell console drawer & badge
    renderConsole(d);
    renderSecurity(d);
    renderPendingOAuth(d);

    // Background jobs
    const jobsCard = document.getElementById('jobsCard');
    const jobsList = d.jobs || [];
    jobsCard.style.display = jobsList.length ? 'block' : 'none';
    const jcEl = document.getElementById('jobsCount');
    if (jcEl) {
      const runningCount = jobsList.filter(j => j.status === 'running').length;
      jcEl.textContent = '(' + jobsList.length + (runningCount ? ' · ' + runningCount + ' running' : '') + ')';
    }
    const jobsKey = JSON.stringify(jobsList);
    if (jobsKey !== prevJobsKey) {
      prevJobsKey = jobsKey;
      const newlyFinishedJobShimmers = [];
      if (!jobsTableHydrated) {
        jobsTableHydrated = true;
        prevJobStatuses.clear();
        for (const j of jobsList) {
          if (j && j.id != null) prevJobStatuses.set(String(j.id), j.status);
        }
      } else {
        const currentIds = new Set();
        for (const j of jobsList) {
          if (!j || j.id == null) continue;
          const jid = String(j.id);
          currentIds.add(jid);
          const prevStatus = prevJobStatuses.get(jid);
          if (j.status !== 'running' && (!prevStatus || prevStatus === 'running')) {
            const cls = getJobFinishShimmer(j);
            if (cls) newlyFinishedJobShimmers.push({ id: jid, cls });
          }
          prevJobStatuses.set(jid, j.status);
        }
        for (const oldId of [...prevJobStatuses.keys()]) {
          if (!currentIds.has(oldId)) prevJobStatuses.delete(oldId);
        }
      }
      const jb = document.getElementById('jobsBody');
      const jTbl = jb.closest('table');
      if (jTbl) jTbl.classList.toggle('is-empty', jobsList.length === 0);
      const jobItems = jobsList.map(j => {
        const isRun = j.status === 'running';
        const isOkExit = j.status === 'exited' && (j.exitCode === 0 || j.exitCode == null);
        const pillCls = isRun ? 'run' : (isOkExit ? 'ok' : (j.status === 'stopped' ? 'info' : 'err'));
        const statusText = isRun
          ? spinnerIconSvg() + '<span>running</span>'
          : (j.status === 'exited' && j.exitCode != null ? 'exit ' + j.exitCode : esc(j.status));
        const actionHtml = '<div style="display:flex;gap:5px;justify-content:flex-end;">' +
          '<button type="button" class="btn" style="padding:4px 8px;font-size:11px;" data-job-logs="' + esc(j.id) + '">Logs</button>' +
          (isRun ? '<button type="button" class="btn btn-danger-ghost" style="padding:4px 9px;font-size:11px;" data-job-id="' + esc(j.id) + '">Stop</button>' : '') +
          '</div>';
        const rowCls = isRun ? 'job-row job-live row-live' : 'job-row';
        return {
          key: 'job:' + j.id,
          stateKey: [j.status, j.exitCode ?? '', j.pid ?? '', j.command || '', j.startedAt || ''].join('|'),
          html: '<tr class="' + rowCls + '" data-job-row-id="' + esc(j.id) + '">' +
            '<td class="mono muted">' + esc(j.id) + '</td>' +
            '<td><span class="job-cmd-text mono">' + esc(j.command) + '</span></td>' +
            '<td><span class="pill ' + pillCls + '">' + statusText + '</span></td>' +
            '<td class="mono muted"' + (j.startedAt ? ' data-time-ago="' + esc(j.startedAt) + '">' + esc(timeAgo(j.startedAt)) : '>—') + '</td>' +
            '<td>' + actionHtml + '</td></tr>'
        };
      });
      reconcileTableRows(
        jb,
        jobItems,
        tr => tr.dataset.jobRowId ? 'job:' + tr.dataset.jobRowId : '',
        ''
      );
      const reducedMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (!reducedMotion && newlyFinishedJobShimmers.length) {
        const rowsByJobId = new Map();
        for (const child of [...jb.children]) {
          if (child && child.dataset && child.dataset.jobRowId) {
            rowsByJobId.set(child.dataset.jobRowId, child);
          }
        }
        for (const item of newlyFinishedJobShimmers) {
          const tr = rowsByJobId.get(item.id);
          if (tr) triggerCallFinishShimmer(tr, item.cls);
        }
      }
    }

    // Active CLI REPL Sessions card
    const replCard = document.getElementById('replCard');
    const replList = Array.isArray(d.replSessions) ? d.replSessions : [];
    if (replCard) {
      replCard.style.display = replList.length ? 'block' : 'none';
      const rcEl = document.getElementById('replCount');
      if (rcEl) rcEl.textContent = '(' + replList.length + ')';
      const replKey = JSON.stringify(replList.map(r => [r.key, r.pid, r.inTurn, r.unresponsive, r.lastActivityAt]));
      if (replKey !== prevReplKey) {
        prevReplKey = replKey;
        const rb = document.getElementById('replBody');
        if (rb) {
          const rTbl = rb.closest('table');
          if (rTbl) rTbl.classList.toggle('is-empty', replList.length === 0);
          rb.innerHTML = replList.map(r => {
            const stCls = r.unresponsive ? 'err' : (r.inTurn ? 'run' : 'ok');
            const stHtml = r.unresponsive
              ? '<span>unresponsive</span>'
              : (r.inTurn ? (spinnerIconSvg() + '<span>in turn</span>') : '<span>idle · live</span>');
            return '<tr class="job-row' + (r.inTurn ? ' job-live row-live' : '') + '">' +
              '<td class="mono"><strong>' + esc(r.identifier) + '</strong></td>' +
              '<td class="mono muted">' + esc(r.pid ?? '—') + '</td>' +
              '<td><span class="pill ' + stCls + '">' + stHtml + '</span></td>' +
              '<td class="mono muted" title="' + esc(r.lastActivityAt || '') + '"' + (r.lastActivityAt ? ' data-time-ago="' + esc(r.lastActivityAt) + '">' + esc(timeAgo(r.lastActivityAt)) : '>—') + '</td>' +
              '<td><div style="display:flex;gap:5px;justify-content:flex-end;">' +
                '<button type="button" class="btn" style="padding:4px 8px;font-size:11px;" data-cli-repl-logs="' + esc(r.key) + '">Logs</button>' +
                '<button type="button" class="btn btn-danger-ghost" style="padding:4px 9px;font-size:11px;" data-cli-repl-stop="' + esc(r.key) + '">Stop</button>' +
              '</div></td></tr>';
          }).join('');
        }
      }
    }
    syncScrollFades();
    syncProfileScrollBlurs();

  } catch (e) {
    document.getElementById('statusLine').textContent = 'SERVER DISCONNECTED';
  } finally {
    tickInFlight = false;
    if (tickQueued) {
      tickQueued = false;
      tick();
    }
  }
}

let dashboardSseAbort = null;
let dashboardSseRetryTimer = null;
let dashboardSseBackoffMs = 500;
let dashboardSseActive = false;

function stopDashboardEvents(){
  dashboardSseActive = false;
  if (dashboardSseRetryTimer) {
    clearTimeout(dashboardSseRetryTimer);
    dashboardSseRetryTimer = null;
  }
  if (dashboardSseAbort) {
    try { dashboardSseAbort.abort(); } catch {}
    dashboardSseAbort = null;
  }
}

function scheduleDashboardEventsReconnect(){
  if (!dashboardSseActive || (typeof document !== 'undefined' && document.hidden)) return;
  if (dashboardSseRetryTimer) return;
  const wait = dashboardSseBackoffMs;
  dashboardSseBackoffMs = Math.min(5000, Math.round(dashboardSseBackoffMs * 1.8));
  dashboardSseRetryTimer = setTimeout(() => {
    dashboardSseRetryTimer = null;
    if (dashboardSseActive && !document.hidden) connectDashboardEvents();
  }, wait);
}

async function connectDashboardEvents(){
  if (!dashboardSseActive || (typeof document !== 'undefined' && document.hidden)) return;
  if (typeof fetch !== 'function' || typeof ReadableStream === 'undefined') return;
  if (dashboardSseAbort) {
    try { dashboardSseAbort.abort(); } catch {}
  }
  const ac = new AbortController();
  dashboardSseAbort = ac;
  try {
    const res = await fetch('/api/events', {
      method: 'GET',
      headers: { 'X-Easy-Mcp-Admin': ADMIN, 'Accept': 'text/event-stream' },
      cache: 'no-store',
      signal: ac.signal
    });
    if (res.status === 401) {
      if (await handleAuthSecretRotated()) return;
      throw new Error('Unauthorized');
    }
    if (!res.ok || !res.body) throw new Error('HTTP ' + res.status);
    dashboardSseBackoffMs = 500;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (dashboardSseActive && !ac.signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let sep;
      while ((sep = buf.indexOf('\n\n')) !== -1) {
        const rawBlock = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        if (!rawBlock.trim()) continue;
        let evName = 'message';
        for (const line of rawBlock.split('\n')) {
          if (line.startsWith('event:')) evName = line.slice(6).trim();
        }
        if (evName === 'dirty') {
          tick();
          if (activeDrawerPoll && typeof activeDrawerPoll.poll === 'function') activeDrawerPoll.poll();
        } else if (evName === 'ready') {
          tick();
        }
      }
    }
  } catch (e) {
    if (ac.signal.aborted || !dashboardSseActive) return;
    const statusEl = document.getElementById('statusLine');
    if (statusEl) statusEl.textContent = 'SERVER DISCONNECTED';
  } finally {
    if (dashboardSseAbort === ac) dashboardSseAbort = null;
    if (dashboardSseActive && !document.hidden) scheduleDashboardEventsReconnect();
  }
}

function startDashboardEvents(){
  if (dashboardSseActive) return;
  dashboardSseActive = true;
  dashboardSseBackoffMs = 500;
  connectDashboardEvents();
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopDashboardEvents();
    } else {
      tickClock();
      tick();
      startDashboardEvents();
      if (activeDrawerPoll && typeof activeDrawerPoll.poll === 'function') activeDrawerPoll.poll();
    }
  });
  window.addEventListener('pagehide', () => stopDashboardEvents());
  window.addEventListener('beforeunload', () => stopDashboardEvents());
}

function closeIntro(){
  try { localStorage.setItem('emcp-intro-seen', '1'); } catch (e) {}
  document.getElementById('introOverlay').style.display = 'none';
  syncBodyScrollLock();
}

if (typeof document !== 'undefined') {
  applyViewStateToDom();
  try {
    if (!localStorage.getItem('emcp-intro-seen')) {
      document.getElementById('introOverlay').style.display = 'flex';
      syncBodyScrollLock();
    }
  } catch (e) {}

  tick();
  tickClock();
  startDashboardEvents();
  // Low-frequency safety poll (25s) catches passive time-based transitions (e.g. idle session expiry)
  setInterval(tick, 25000);
  setInterval(tickClock, 1000);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    TOOL_ICON_CAT,
    TOOL_ICONS,
    toolIconSvg,
    spinnerIconSvg,
    formatCallTime,
    formatCallTimeHtml,
    formatDurationShort,
    formatCallMetaChipHtml,
    formatCallTableSummaryHtml,
    formatDetachedJobLabel,
    formatBatchRowHeadHtml,
    formatBatchStepSublineHtml,
    renderBatchCallCellHtml,
    getCommandFinishShimmer,
    getJobFinishShimmer,
    getDisableShellControlState,
    filterToolsList,
    isToolLockedOff,
    renderToolList,
    showToolHoverCard,
    shouldShowRawJsonArgs,
    computeLineDiff,
    renderDiffBlock,
    renderStructuredArgs,
    renderToolResult,
    filterRecentCalls,
    parsePresetCommand,
    isPresetShellBinary,
    computeDisplayedEndpoint,
    computeDashboardTitle,
    sanitizeMountAlias,
    renderReleaseNotesMarkdown,
    stableStringify,
    generateCustomProfileId,
    maskTokenDisplay
  };
}
