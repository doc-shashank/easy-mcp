const ADMIN = (typeof document !== 'undefined' && document.querySelector('meta[name="easy-mcp-admin"]')?.content) || '';

const VALID_WORKSPACE_TABS = new Set(['mcp', 'tool-calls', 'security', 'profiles']);

// Navigation & workspace draft state
let selectedWorkspaceId = 'default';
let currentView = 'landing'; // 'landing' | 'workspace'
let currentWorkspaceTab = 'mcp'; // 'mcp' | 'tool-calls' | 'security' | 'profiles'
let isNewWorkspaceDraft = false;
let draftWsName = '';
let draftWsFolders = [];
let draftWsTunnelMode = 'cloudflare';
let draftWsIncludeToken = false;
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
let callsFilterMode = 'all';
let callsSearchQuery = '';
let jobsTableHydrated = false;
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
let rotateModalForceMaster = false;
let restartPending = false;
let isRenamingWorkspace = false;
let wsRenameInFlight = false;
let pendingWorkspaceDangerAction = null; // { workspaceId, mode: 'delete', name }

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
  if (typeof syncMasterTokenInputDisplay === 'function') syncMasterTokenInputDisplay();
  const msgEl = document.getElementById('msg');
  if (msgEl) msgEl.textContent = '';
  if (typeof closeCallDetail === 'function') {
    const cd = document.getElementById('callDrawer');
    if (cd && cd.classList.contains('open')) closeCallDetail();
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
  emcp.resetTransientWorkspaceState = resetTransientWorkspaceState;
  window.EMCP = emcp;
}
