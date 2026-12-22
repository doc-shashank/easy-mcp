const ADMIN = (typeof document !== 'undefined' && document.querySelector('meta[name="easy-mcp-admin"]')?.content) || '';

const VALID_WORKSPACE_TABS = new Set(['mcp', 'tool-calls', 'security', 'profiles']);

// Navigation & workspace draft state
let selectedWorkspaceId = 'default';
let currentView = 'landing'; // 'landing' | 'workspace'
let currentLandingTab = 'links'; // 'links' | 'security' | 'server'
let openTunnelDropdown = ''; // '' | 'cloudflare' | 'funnel'
let currentWorkspaceTab = 'mcp'; // 'mcp' | 'tool-calls' | 'security' | 'profiles'
let isNewWorkspaceDraft = false;
let draftWsName = '';
let draftWsFolders = [];
let draftWsTunnelMode = 'cloudflare';
let draftWsIncludeToken = false;
let draftSubmitInFlight = false;
let releaseNotesCache = null;

// Latest dashboard snapshot & render-key caches
let lastDashboard = null;
let prevWorkspacesKey = '';
let prevFoldersKey = '';
let prevCallsKey = '';
let prevEventsKey = '';
let prevJobsKey = '';
let prevReplKey = '';
let prevOAuthKey = '';
let prevGlobalOAuthKey = '';
let prevTransportKey = '';
let prevSessionsKey = '';
let prevToolListKey = '';
let prevPresetsKey = '';
let prevProfilesDrawerKey = '';
let prevPendingOAuthKey = '';
let prevConsoleKey = '';

// Call detail, revert modal, live polling, and shimmer tracking
let currentCallDetailData = null;
let activeRevertModalCall = null;
let activeDrawerPoll = null;
let callDrawerOpenSeq = 0;
let callDrawerWideManual = false;
let callDrawerWideAuto = false;
try {
  if (typeof localStorage !== 'undefined') {
    callDrawerWideManual = localStorage.getItem('emcp-call-drawer-wide') === '1';
  }
} catch {}
let callsFilterMode = 'all';
let callsSearchQuery = '';
let jobsTableHydrated = false;
let jobsPendingScrollToBottom = false;
const prevJobStatuses = new Map();
let prevCallsFilterState = '';
let callsTableHydrated = false;
let maxSeenDoneCallId = 0;
const seenDoneCallIds = new Set();
let serverStartedAt = null;
const liveCallStartMs = new Map();

// Tool drawer & hover card state
let toolDrawerSearch = '';
let toolDrawerHideLocked = false;
let toolHoverTimer = null;
let toolHideTimer = null;
let hoveredToolName = '';
let shownToolName = '';

// Console drawer state
let consoleFilter = 'all';
let consoleSeenMaxErrId = 0;
let consoleSeenAnonErrCount = 0;
let consoleLastStartedAt = '';

// Presets drawer state
let presetFormScope = 'workspace';
let presetEditingOrig = null;
let lastPresetsProject = '';
let lastPresetSuggestions = [];

// Profiles editor & CLI drawer state
let selectedProfileEditId = '';
let profileDetailMode = '';
let profilesSelectorScope = 'builtin';
let profileSelectionClearedByUser = false;
let forkSourceProfileId = '';
let profileToolSearch = '';
let profileEditorDraft = null;
let profileEditorCleanSnapshot = '';
let cliPathStatusesCache = {};
let cliToolFormOpen = false;
let cliToolEditIndex = -1;
let cliToolDraft = null;

// Security, tunnel & workspace modal state
let isMasterTokenRevealed = false;
let currentDisplayedMasterToken = '';
let isGlobalMasterTokenRevealed = false;
let currentGlobalMasterToken = '';
let oauthDrawerScope = 'workspace'; // 'workspace' | 'global'
let rotateModalForceMaster = false;
let restartPending = false;
let isRenamingWorkspace = false;
let wsRenameInFlight = false;
let pendingWorkspaceDangerAction = null; // { workspaceId, mode: 'delete', name }
const deletingWorkspaceIds = new Set();
let activeOAuthFocusClientId = '';
let expiredOAuthTickReqId = '';
let serverDisconnected = false;
let confirmModalResolver = null;
let wsSwitcherOpen = false;
let editingFolderAlias = '';

// Poll & SSE loop state
let tickInFlight = false;
let tickQueued = false;
let dashboardSseAbort = null;
let dashboardSseRetryTimer = null;
let dashboardSseBackoffMs = 500;
let dashboardSseActive = false;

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

async function apiFetch(url, opts){
  const options = opts ? { ...opts } : {};
  const headers = { 'X-Easy-Mcp-Admin': ADMIN, ...(options.headers || {}) };
  if (options.json !== undefined) {
    if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(options.json);
    delete options.json;
  }
  options.headers = headers;
  return fetch(url, options);
}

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

function closeAllWorkspaceOverlays(){
  if (typeof document === 'undefined') return;
  if (typeof closeCallDetail === 'function') {
    const cd = document.getElementById('callDrawer');
    if (cd && cd.classList.contains('open')) closeCallDetail();
  }
  if (typeof closeToolList === 'function') {
    const td = document.getElementById('toolDrawer');
    if (td && td.classList.contains('open')) closeToolList();
  }
  if (typeof closeConsoleDrawer === 'function') {
    const cnd = document.getElementById('consoleDrawer');
    if (cnd && cnd.classList.contains('open')) closeConsoleDrawer();
  }
  if (typeof closeOAuthDrawer === 'function') {
    const od = document.getElementById('oauthDrawer');
    if (od && od.classList.contains('open')) closeOAuthDrawer();
  }
  if (typeof closePresetsDrawer === 'function') {
    const pd = document.getElementById('presetsDrawer');
    if (pd && pd.classList.contains('open')) closePresetsDrawer();
  }
  if (typeof closeCliToolDrawer === 'function') {
    const cld = document.getElementById('cliToolDrawer');
    if (cld && cld.classList.contains('open')) closeCliToolDrawer();
  }
  if (typeof closeRevertModal === 'function' && isOverlayVisible('revertModalOverlay')) closeRevertModal();
  if (typeof closeRotateModal === 'function' && isOverlayVisible('rotateTokenOverlay')) closeRotateModal();
  if (typeof closeTailscaleMissingModal === 'function' && isOverlayVisible('tailscaleMissingOverlay')) closeTailscaleMissingModal();
  if (typeof closeDeleteWorkspaceModal === 'function' && isOverlayVisible('deleteWorkspaceOverlay')) closeDeleteWorkspaceModal();
  if (typeof resolveConfirmModal === 'function' && (isOverlayVisible('confirmModalOverlay') || confirmModalResolver)) resolveConfirmModal(false);
  if (typeof closeWorkspaceSwitcher === 'function') closeWorkspaceSwitcher();
}

function resetTransientWorkspaceState(){
  if (typeof cancelInlineWorkspaceRename === 'function') cancelInlineWorkspaceRename();
  closeAllWorkspaceOverlays();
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
  prevProfilesDrawerKey = '';
  prevCallsFilterState = '';
  prevPendingOAuthKey = '';
  callsTableHydrated = false;
  maxSeenDoneCallId = 0;
  seenDoneCallIds.clear();
  jobsTableHydrated = false;
  jobsPendingScrollToBottom = false;
  prevJobStatuses.clear();
  liveCallStartMs.clear();
  isRenamingWorkspace = false;
  wsRenameInFlight = false;
  editingFolderAlias = '';
  isMasterTokenRevealed = false;
  currentDisplayedMasterToken = '';
  selectedProfileEditId = '';
  profileDetailMode = '';
  profileSelectionClearedByUser = false;
  forkSourceProfileId = '';
  profileEditorDraft = null;
  profileEditorCleanSnapshot = '';
  profileToolSearch = '';
  cliPathStatusesCache = {};
  presetEditingOrig = null;
  lastPresetsProject = '';
  if (typeof syncMasterTokenInputDisplay === 'function') syncMasterTokenInputDisplay();
  if (typeof document !== 'undefined') {
    const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    const setHtml = (id, v) => { const el = document.getElementById(id); if (el) el.innerHTML = v; };
    const hideEl = (id) => { const el = document.getElementById(id); if (el) el.style.display = 'none'; };
    setTxt('msg', '');
    setTxt('tunError', '');
    hideEl('tunReconnectBtn');
    const urlEl = document.getElementById('mcpUrl');
    if (urlEl) urlEl.value = '(loading...)';
    const copyBtn = document.getElementById('copyLinkBtn');
    if (copyBtn) copyBtn.disabled = true;
    setHtml('workspaceFoldersList', '');
    setHtml('callsBody', '');
    setHtml('sessionsBody', '');
    setHtml('jobsBody', '');
    setHtml('replBody', '');
    setHtml('transportBody', '');
    setHtml('sessionEvents', '');
    setHtml('wsStatusFlags', '');
    hideEl('wsStatusFlags');
    setTxt('stCalls', '0');
    setTxt('stErrors', '0');
    const errCell = document.getElementById('errorsCell');
    if (errCell) errCell.classList.remove('has-errors');
    setTxt('stSessions', '0');
    setTxt('stActiveProfile', '—');
    const profVal = document.getElementById('stActiveProfile');
    if (profVal) profVal.classList.remove('is-restricted', 'is-custom');
    setTxt('callsCount', '(0)');
    setTxt('sessionsCount', '(0)');
    setTxt('sessionEventsCount', '(0)');
    setTxt('jobsCount', '(0)');
    setTxt('replCount', '(0)');
    setTxt('transportCount', '(0)');
    hideEl('jobsCard');
    hideEl('replCard');
    hideEl('transportCard');
    hideEl('missingRootWarn');
    hideEl('jailWarn');
    hideEl('secretsWarn');
    if (typeof setShellWarnVisible === 'function') setShellWarnVisible(false);
    hideEl('navMcpWarnDot');
    const statusLine = document.getElementById('statusLine');
    if (statusLine && !isNewWorkspaceDraft && !serverDisconnected) statusLine.textContent = 'Loading…';
  }
}

if (typeof window !== 'undefined') {
  const emcp = window.EMCP || {};
  emcp.state = {
    get selectedWorkspaceId() { return selectedWorkspaceId; },
    set selectedWorkspaceId(v) { selectedWorkspaceId = v; },
    get currentView() { return currentView; },
    set currentView(v) { currentView = v; },
    get currentWorkspaceTab() { return currentWorkspaceTab; },
    set currentWorkspaceTab(v) { currentWorkspaceTab = v; },
    get lastDashboard() { return lastDashboard; },
    set lastDashboard(v) { lastDashboard = v; },
    get isNewWorkspaceDraft() { return isNewWorkspaceDraft; },
    set isNewWorkspaceDraft(v) { isNewWorkspaceDraft = v; },
    get activeDrawerPoll() { return activeDrawerPoll; },
    set activeDrawerPoll(v) { activeDrawerPoll = v; },
    seenDoneCallIds,
    prevJobStatuses,
    liveCallStartMs
  };
  emcp.withWsQuery = withWsQuery;
  emcp.apiFetch = apiFetch;
  emcp.handleAuthSecretRotated = handleAuthSecretRotated;
  emcp.closeAllWorkspaceOverlays = closeAllWorkspaceOverlays;
  emcp.resetTransientWorkspaceState = resetTransientWorkspaceState;
  window.EMCP = emcp;
}
