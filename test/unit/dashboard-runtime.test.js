'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { loadDashboardApp } = require('../helpers/dom-stub');

function sampleDashboardPayload(overrides = {}) {
  return {
    version: '3.0.0-alpha.4',
    workspaceId: 'default',
    workspaceName: 'Default',
    isDefaultWorkspace: true,
    project: 'C:\\Work\\demo-app',
    folders: [{ path: 'C:\\Work\\demo-app', alias: '', isPrimary: true, readOnly: false, missing: false }],
    extraRoots: [],
    workspaces: [
      { id: 'default', name: 'Default', isDefault: true, projectRoot: 'C:\\Work\\demo-app', foldersCount: 1, tunnelMode: 'none', activeSessions: 0, pendingOAuthCount: 0 },
      { id: 'ws_112233', name: 'Beta App', isDefault: false, projectRoot: 'C:\\Work\\beta', foldersCount: 1, tunnelMode: 'none', activeSessions: 0, pendingOAuthCount: 0 }
    ],
    localPort: 9494,
    tunnelMode: 'none',
    workspaceTunnelMode: 'none',
    activeTunnels: [],
    tunnelExposed: false,
    includeTokenInLink: false,
    localMcpBaseUrl: 'http://127.0.0.1:9494/mcp',
    localMcpUrl: 'http://127.0.0.1:9494/mcp/tok123',
    mcpBaseUrl: null,
    mcpUrl: null,
    startedAt: new Date(Date.now() - 10_000).toISOString(),
    serverStartedAt: '2026-12-22T10:00:00.000Z',
    totalCalls: 2,
    totalErrors: 0,
    activeSessions: 1,
    toolsCount: 30,
    readOnly: false,
    disableShell: true,
    skipJail: false,
    protectSecrets: true,
    recentCalls: [
      { id: 1, tool: 'read_file', ok: true, ms: 4, ts: new Date().toISOString(), summary: 'Read app.js', meta: { path: 'app.js' } }
    ],
    inFlightCalls: [],
    transportErrors: [],
    sessions: [],
    sessionEvents: [],
    jobs: [],
    replSessions: [],
    pendingOAuthRequests: [],
    allPendingOAuthRequests: [],
    oauthClients: [],
    allTools: [
      { name: 'read_file', friendlyName: 'Read Single File', category: 'File Read', summary: 'Read a file', profileBlocked: false, policyHidden: false, hidden: false, disabled: false },
      { name: 'dotnet_build', friendlyName: '.NET Build', category: 'C# / .NET', summary: 'Build project', profileBlocked: true, policyHidden: false, hidden: true, disabled: false }
    ],
    profilesSummary: {
      activeProfileId: 'default',
      activeProfileName: 'Default',
      activeProfileShellDisabled: false,
      activeProfileReadOnly: false
    },
    presetsSummary: { totalCount: 0, globalCount: 0, projectCount: 0 },
    ...overrides
  };
}

describe('dashboard/app.js runtime flows (node:vm fake DOM)', () => {
  it('boots cleanly, fetches /api/dashboard, connects /api/events with admin header, and refreshes on SSE dirty push', async (t) => {
    let dashboardCalls = 0;
    let totalCalls = 2;

    const app = loadDashboardApp({
      adminSecret: 'vm-secret-999',
      fetchHandler: (url) => {
        if (url.startsWith('/api/dashboard')) {
          dashboardCalls++;
          return { status: 200, json: sampleDashboardPayload({ totalCalls }) };
        }
        return { status: 200, json: {} };
      }
    });
    t.after(() => app.destroy());

    await app.flush();

    assert.ok(dashboardCalls >= 1, 'Expected initial /api/dashboard fetch');
    assert.equal(app.document.getElementById('stCalls').textContent, '2');

    // Verify /api/events used header authentication (never EventSource query token)
    const evReq = app.fetchCalls.find(c => c.url.startsWith('/api/events'));
    assert.ok(evReq, 'Expected fetch(/api/events) SSE connection');
    assert.equal(evReq.headers['X-Easy-Mcp-Admin'], 'vm-secret-999');

    // Push an SSE dirty event and verify dashboard refreshes DOM state
    const sse = app.getSseController();
    assert.ok(sse, 'Expected active mock SSE stream');
    totalCalls = 9;
    sse.push('ready', { seq: 1 });
    sse.push('dirty', { seq: 2, reasons: ['calls'] });
    await app.flush(10);

    assert.equal(app.document.getElementById('stCalls').textContent, '9');
  });

  it('navigates between landing view, workspace view, and workspace tabs updating DOM visibility', async (t) => {
    const app = loadDashboardApp({
      fetchHandler: (url) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: sampleDashboardPayload() };
        if (url.startsWith('/api/profiles')) {
          return {
            status: 200,
            json: {
              activeProfileId: 'default',
              profilesList: [{ id: 'default', name: 'Default', kind: 'standard', builtIn: true, modified: false, description: 'Standard' }],
              profiles: {
                default: { id: 'default', name: 'Default', kind: 'standard', builtIn: true, modified: false, description: 'Standard', shellPolicy: 'inherit', readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] } }
              },
              replSessions: []
            }
          };
        }
        return { status: 200, json: {} };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    // Enter workspace view -> switches from landing to workspace
    app.eval("enterWorkspaceView('default', 'mcp')");
    await app.flush();
    assert.equal(app.document.body.getAttribute('data-view'), 'workspace');
    assert.equal(app.document.getElementById('pageMcp').classList.contains('is-active'), true);
    assert.equal(app.document.getElementById('pageMcp').hidden, false);
    assert.equal(app.document.getElementById('pageToolCalls').hidden, true);

    // Switch to Tool Calls tab
    app.eval("setWorkspaceTab('tool-calls')");
    await app.flush();
    assert.equal(app.document.getElementById('pageToolCalls').classList.contains('is-active'), true);
    assert.equal(app.document.getElementById('pageToolCalls').hidden, false);
    assert.equal(app.document.getElementById('pageMcp').hidden, true);

    // Switch to Security tab
    app.eval("setWorkspaceTab('security')");
    await app.flush();
    assert.equal(app.document.getElementById('pageSecurity').classList.contains('is-active'), true);
    assert.equal(app.document.getElementById('pageSecurity').hidden, false);

    // Return to Landing view
    app.eval('showLandingView()');
    await app.flush();
    assert.equal(app.document.body.getAttribute('data-view'), 'landing');
  });

  it('showToast renders non-blocking toast notifications into #toastStack', async (t) => {
    const app = loadDashboardApp({
      fetchHandler: (url) => (url.startsWith('/api/dashboard') ? { status: 200, json: sampleDashboardPayload() } : { status: 200, json: {} })
    });
    t.after(() => app.destroy());
    await app.flush();

    app.eval("showToast('Workspace saved', 'ok')");
    const stack = app.document.getElementById('toastStack');
    assert.ok(stack.children.length >= 1, 'Expected toast node appended to #toastStack');
    assert.match(stack.textContent, /Workspace saved/);
  });

  it('executes OAuth approval flow via /api/oauth/decide and updates pending requests', async (t) => {
    const decided = [];
    let pending = [{ reqId: 'req-42', clientName: 'Claude Web', scope: 'mcp:read', workspaceId: 'default', workspaceName: 'Default' }];

    const app = loadDashboardApp({
      fetchHandler: (url, opts) => {
        if (url.startsWith('/api/dashboard')) {
          return { status: 200, json: sampleDashboardPayload({ pendingOAuthRequests: pending, allPendingOAuthRequests: pending }) };
        }
        if (url === '/api/oauth/decide') {
          const parsed = JSON.parse(opts.body);
          decided.push(parsed);
          pending = [];
          return { status: 200, json: { status: 'approved' } };
        }
        return { status: 200, json: {} };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    await app.eval("decideOAuth('approve', { dataset: { reqId: 'req-42', wsId: 'default' } })");
    await app.flush();

    assert.equal(decided.length, 1);
    assert.deepEqual(decided[0], { reqId: 'req-42', decision: 'approve', workspaceId: 'default' });
  });

  it('opens release notes modal and renders fetched markdown safely without raw HTML injection', async (t) => {
    const app = loadDashboardApp({
      fetchHandler: (url) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: sampleDashboardPayload() };
        if (url === '/api/release-notes') {
          return { status: 200, json: { version: '3.0.0-alpha.4', githubUrl: 'https://github.com/doc-shashank/easy-mcp', markdown: '# Notes\n- **Fast** <script>evil()</script>' } };
        }
        return { status: 200, json: {} };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    await app.eval('openReleaseNotesModal()');
    await app.flush();

    const overlay = app.document.getElementById('releaseNotesOverlay');
    assert.equal(overlay.style.display, 'flex');
    const body = app.document.getElementById('releaseNotesBody');
    assert.match(body.innerHTML, /<h1>Notes<\/h1>/);
    assert.equal(body.innerHTML.includes('<script>'), false);
  });

  it('creates a new workspace from draft, adds/removes folders, and switches into the created workspace', async (t) => {
    const apiPosts = [];
    const createdWs = { id: 'ws_998877', name: 'Gamma App', isDefault: false, projectRoot: 'C:\\Work\\gamma', foldersCount: 1, tunnelMode: 'none' };
    const app = loadDashboardApp({
      fetchHandler: (url, opts) => {
        if (url.startsWith('/api/dashboard')) {
          return {
            status: 200,
            json: sampleDashboardPayload({
              workspaces: [
                { id: 'default', name: 'Default', isDefault: true, projectRoot: 'C:\\Work\\demo-app', foldersCount: 1, tunnelMode: 'none', activeSessions: 0, pendingOAuthCount: 0 },
                createdWs
              ]
            })
          };
        }
        if (url === '/api/workspaces/create') {
          apiPosts.push({ url, body: JSON.parse(opts.body) });
          return { status: 200, json: { success: true, workspace: createdWs } };
        }
        if (url === '/api/pick-folder') {
          return { status: 200, json: { success: true, status: 'ok', path: 'C:\\Work\\extra-docs' } };
        }
        if (url === '/api/workspaces/folders/add') {
          apiPosts.push({ url, body: JSON.parse(opts.body) });
          return {
            status: 200,
            json: {
              success: true,
              folders: [
                { path: 'C:\\Work\\demo-app', alias: '', isPrimary: true, readOnly: false, missing: false },
                { path: 'C:\\Work\\extra-docs', alias: 'extra-docs', isPrimary: false, readOnly: false, missing: false }
              ]
            }
          };
        }
        if (url === '/api/workspaces/folders/remove') {
          apiPosts.push({ url, body: JSON.parse(opts.body) });
          return {
            status: 200,
            json: {
              success: true,
              folders: [{ path: 'C:\\Work\\demo-app', alias: '', isPrimary: true, readOnly: false, missing: false }]
            }
          };
        }
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    // Submit a new workspace draft
    app.eval('isNewWorkspaceDraft = true; draftWsFolders = [{ path: "C:\\\\Work\\\\gamma", name: "gamma" }];');
    app.document.getElementById('newWsName').value = 'Gamma App';
    await app.eval('submitNewWorkspaceDraft(null)');
    await app.flush();

    const createCall = apiPosts.find(p => p.url === '/api/workspaces/create');
    assert.ok(createCall);
    assert.equal(createCall.body.name, 'Gamma App');
    assert.equal(createCall.body.path, 'C:\\Work\\gamma');
    assert.equal(app.document.body.getAttribute('data-view'), 'workspace');

    // Add and remove workspace folders on the active workspace
    await app.eval('addWorkspaceFolder(null)');
    await app.flush();
    assert.ok(apiPosts.some(p => p.url === '/api/workspaces/folders/add' && p.body.path === 'C:\\Work\\extra-docs'));

    await app.eval('removeWorkspaceFolder(1, null)');
    await app.flush();
    assert.ok(apiPosts.some(p => p.url === '/api/workspaces/folders/remove' && p.body.index === 1));
  });

  it('opens Call Detail Drawer, handles 409 revert conflict -> force revert, and filters Tool Drawer without replacing inputs', async (t) => {
    const revertPayloads = [];
    const callDetail = {
      id: 42,
      tool: 'batch',
      ok: true,
      ms: 12,
      ts: new Date().toISOString(),
      summary: 'Batch · 2 calls',
      args: '{"calls":[]}',
      result: 'ok',
      canRevert: true,
      canPartialRevert: true,
      reverted: false,
      entries: [
        { index: 0, kind: 'file', rel: 'a.js', existed: true, actionLabel: 'Restore previous content', reverted: false },
        { index: 1, kind: 'file', rel: 'b.js', existed: false, actionLabel: 'Remove created file', reverted: false }
      ]
    };

    const app = loadDashboardApp({
      fetchHandler: (url, opts) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: sampleDashboardPayload() };
        if (url.startsWith('/api/call-details')) return { status: 200, json: callDetail };
        if (url === '/api/revert-call') {
          const body = JSON.parse(opts.body);
          revertPayloads.push(body);
          if (!body.force) {
            return { status: 409, json: { success: false, conflict: true, error: 'a.js changed externally' } };
          }
          callDetail.canRevert = false;
          callDetail.reverted = true;
          return { status: 200, json: { success: true, partial: false, revertedCount: 2, totalCount: 2, details: ['restored a.js', 'removed b.js'] } };
        }
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    // Open call detail & revert modal -> 409 conflict surfaces Force Revert button -> force revert succeeds
    await app.eval('openCallDetail(42)');
    await app.flush();
    app.eval('openRevertModal(42)');
    assert.equal(app.document.getElementById('revertModalOverlay').style.display, 'flex');

    await app.eval('submitRevertModal(false, null)');
    await app.flush();
    assert.equal(revertPayloads.length, 1);
    assert.equal(revertPayloads[0].force, false);
    assert.equal(app.document.getElementById('revertModalConflict').style.display, 'block');

    await app.eval('submitRevertModal(true, null)');
    await app.flush();
    assert.equal(revertPayloads.length, 2);
    assert.equal(revertPayloads[1].force, true);
    assert.equal(app.document.getElementById('revertModalOverlay').style.display, 'none');

    // Tool drawer filtering keeps #toolSearchInput intact outside #toolDrawerBody
    const searchInput = app.document.getElementById('toolSearchInput');
    const hideLockedCb = app.document.getElementById('toolHideLockedCb');
    searchInput.value = 'read';
    hideLockedCb.checked = true;
    app.eval('toolDrawerSearch = "read"; toolDrawerHideLocked = true; renderToolList(lastDashboard);');
    assert.equal(app.document.getElementById('toolSearchInput'), searchInput);
    const drawerBody = app.document.getElementById('toolDrawerBody').innerHTML;
    assert.match(drawerBody, /<strong>read_file<\/strong>/);
    assert.equal(drawerBody.includes('<strong>dotnet_build</strong>'), false);
  });

  it('rotates master token via /api/keys/rotate without custom stored-keys UI', async (t) => {
    const keyCalls = [];
    const app = loadDashboardApp({
      fetchHandler: (url, opts) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: sampleDashboardPayload() };
        if (url === '/api/keys/rotate') {
          keyCalls.push({ url, body: JSON.parse(opts.body) });
          return { status: 200, json: { success: true, closedSessions: 0, revokedClients: 0, revokedTokens: 0 } };
        }
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    assert.equal(app.document.getElementById('savedKeysSection'), null);
    app.eval('openRotateModal(true)');
    await app.eval('confirmRotateToken(null)');
    await app.flush();

    assert.equal(keyCalls.length, 1);
    assert.equal(keyCalls[0].url, '/api/keys/rotate');
    assert.equal(keyCalls[0].body.saveToActiveKey, true);
    assert.match(app.document.getElementById('toastStack').textContent, /Master token rotated/);
  });

  it('guards Tailscale selection, fades CF Transport instead of hiding, supports inline workspace rename, and drives Profiles master-detail + Workspace Delete/Reset modals', async (t) => {
    const apiPosts = [];
    const profilesState = {
      activeProfileId: 'default',
      profilesList: [
        { id: 'default', name: 'Default', kind: 'standard', builtIn: true, modified: false, activatable: true, description: 'Standard workspace tools', shellPolicy: 'inherit', readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] } },
        { id: 'rust', name: 'Rust / Cargo', kind: 'rust', builtIn: true, modified: false, activatable: true, description: 'Rust tools', shellPolicy: 'disabled', readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] }, rustConfig: { cargoPath: 'cargo', defaultRelease: false, defaultManifestPath: '', allTargets: false } },
        { id: 'cli-sandbox', name: 'CLI Sandbox', kind: 'cli_restricted', builtIn: true, modified: false, activatable: false, description: 'CLI Sandbox template', shellPolicy: 'disabled', readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] }, cliTools: [] },
        { id: 'ctm21300012', name: 'My Review', kind: 'custom', builtIn: false, modified: false, activatable: true, description: 'Read-only code review setup', shellPolicy: 'disabled', readOnlyOverride: 'force_read_only', toolPolicy: { mode: 'allowlist', tools: ['read_file'] } }
      ],
      profiles: {
        default: { id: 'default', name: 'Default', kind: 'standard', builtIn: true, modified: false, activatable: true, description: 'Standard workspace tools', shellPolicy: 'inherit', readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] } },
        rust: { id: 'rust', name: 'Rust / Cargo', kind: 'rust', builtIn: true, modified: false, activatable: true, description: 'Rust tools', shellPolicy: 'disabled', readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] }, rustConfig: { cargoPath: 'cargo', defaultRelease: false, defaultManifestPath: '', allTargets: false } },
        'cli-sandbox': { id: 'cli-sandbox', name: 'CLI Sandbox', kind: 'cli_restricted', builtIn: true, modified: false, activatable: false, description: 'CLI Sandbox template', shellPolicy: 'disabled', readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] }, cliTools: [] },
        ctm21300012: { id: 'ctm21300012', name: 'My Review', kind: 'custom', builtIn: false, modified: false, activatable: true, description: 'Read-only code review setup', shellPolicy: 'disabled', readOnlyOverride: 'force_read_only', toolPolicy: { mode: 'allowlist', tools: ['read_file'] } }
      }
    };
    let currentDash = sampleDashboardPayload({
      masterToken: 'super-secret-master-token-xyz',
      workspaceToken: 'ws-default-secret-token-999',
      workspaceTunnelMode: 'cloudflare',
      tunnelMode: 'cloudflare',
      tailscaleInstalled: false,
      enabledTunnels: { cloudflare: true, funnel: false },
      tunnels: {
        cloudflare: { active: false, enabled: true, url: null, error: 'Cloudflare tunnel error', severity: 'error' },
        funnel: { active: false, enabled: false, installed: false, url: null, error: null, severity: null }
      },
      mcpBaseUrl: null,
      tunnelError: 'Cloudflare tunnel error',
      tunnelErrorSeverity: 'error',
      profilesState
    });

    const app = loadDashboardApp({
      fetchHandler: (url, opts) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: currentDash };
        if (opts && opts.method === 'POST') {
          const parsedBody = JSON.parse(opts.body || '{}');
          apiPosts.push({ url, body: parsedBody });
          if (url === '/api/profiles/save' && parsedBody.profile) {
            return { status: 200, json: { success: true, profile: parsedBody.profile } };
          }
          return { status: 200, json: { success: true, profile: profilesState.profiles.ctm21300012 } };
        }
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    // Workspace token (including Default Workspace) displays masked bullets in #secMasterToken; Global Master Token displays in #globalMasterToken
    const tokInp = app.document.getElementById('secMasterToken');
    const tokToggle = app.document.getElementById('secMasterTokenToggleBtn');
    const tokSource = app.document.getElementById('secTokenSource');
    assert.equal(tokInp.getAttribute('type'), 'text');
    assert.equal(tokInp.value.includes('ws-default-secret'), false);
    assert.match(tokInp.value, /^•+$/);
    assert.match(tokSource.innerHTML, /Workspace Token/);
    assert.equal(tokToggle.getAttribute('aria-label'), 'Show token');
    assert.equal(tokToggle.dataset.revealed, 'false');
    assert.match(tokToggle.innerHTML, /<line x1="1" y1="1" x2="23" y2="23"/, 'Masked state shows slashed eye icon');
    app.eval('toggleMaskMasterToken(document.getElementById("secMasterTokenToggleBtn"))');
    assert.equal(tokInp.value, 'ws-default-secret-token-999');
    assert.equal(tokToggle.getAttribute('aria-label'), 'Hide token');
    assert.equal(tokToggle.dataset.revealed, 'true');
    assert.equal(tokToggle.innerHTML.includes('x1="1" y1="1"'), false, 'Revealed state shows unslashed eye icon');

    // Global Master Token lives in Landing Page -> Security panel
    const gTokInp = app.document.getElementById('globalMasterToken');
    assert.match(gTokInp.value, /^•+$/);
    app.eval('toggleMaskGlobalMasterToken(document.getElementById("globalMasterTokenToggleBtn"))');
    assert.equal(gTokInp.value, 'super-secret-master-token-xyz');

    // Landing Page MCP Link Management: Tailscale missing shows "Tailscale not installed." + Download button instead of Copy, and Retry probes silently without modal
    assert.equal(app.document.getElementById('globalTsUrl').value, 'Tailscale not installed.');
    assert.equal(app.document.getElementById('globalTsCopyBtn').style.display, 'none');
    assert.equal(app.document.getElementById('globalTsDownloadBtn').style.display, 'inline-flex');
    await app.eval("retryGlobalTunnel('funnel', document.getElementById('globalTsRetryBtn'))");
    assert.notEqual(app.document.getElementById('confirmModalOverlay').style.display, 'flex', 'Silent Tailscale probe must not open warning modal');
    assert.ok(apiPosts.some(p => p.url === '/api/tunnels/refresh' && p.body.provider === 'funnel' && p.body.probeOnly === true));

    // Landing Page Cloudflare Retry opens warning modal before refreshing
    const cfRetryPromise = app.eval("retryGlobalTunnel('cloudflare', document.getElementById('globalCfRetryBtn'))");
    assert.equal(app.document.getElementById('confirmModalOverlay').style.display, 'flex');
    app.eval('resolveConfirmModal(false)');
    await cfRetryPromise;

    // Landing Page right-side settings dropdown toggles open and closes cleanly
    app.eval("toggleTunnelSettingsDropdown('cloudflare')");
    assert.equal(app.document.getElementById('globalCfSettingsMenu').style.display, 'flex');
    app.eval('closeTunnelSettingsDropdown()');
    assert.equal(app.document.getElementById('globalCfSettingsMenu').style.display, 'none');

    // Landing Page rail switches between MCP Link Management, Security, and Server panels
    app.eval("setLandingGlobalTab('security')");
    assert.equal(app.document.getElementById('landingPanelSecurity').hidden, false);
    assert.equal(app.document.getElementById('landingPanelLinks').hidden, true);
    app.eval("setLandingGlobalTab('server')");
    assert.equal(app.document.getElementById('landingPanelServer').hidden, false);
    app.eval("setLandingGlobalTab('links')");
    assert.equal(app.document.getElementById('landingPanelLinks').hidden, false);

    // Fatal tunnel error shows "(tunnel unavailable — see MCP Link Management)" and disables Copy Link
    assert.equal(app.document.getElementById('mcpUrl').value, '(tunnel unavailable — see MCP Link Management)');
    assert.equal(app.document.getElementById('copyLinkBtn').disabled, true);
    assert.equal(app.document.getElementById('wsManageTunnelsBtn').style.display, 'inline-flex');

    // Default Workspace has no Delete or Reset button and locks inline rename
    assert.equal(app.document.getElementById('wsDeleteBtn'), null);
    assert.equal(app.document.getElementById('wsResetBtn'), null);
    app.eval('startInlineWorkspaceRename()');
    assert.equal(app.eval('isRenamingWorkspace'), false);
    assert.notEqual(app.document.getElementById('wsNameInput').style.display, 'inline-block');

    // Decoupled workspace exposure: clicking Tailscale calls /api/set-tunnel without opening Tailscale missing modal
    await app.eval("setTunnel('funnel')");
    assert.ok(apiPosts.some(p => p.url === '/api/set-tunnel' && p.body.mode === 'funnel'));

    // Switching to Local Only hides tunnel error row and keeps Copy Link enabled
    currentDash = sampleDashboardPayload({
      workspaceId: 'ws_112233',
      workspaceName: 'Beta App',
      isDefaultWorkspace: false,
      workspaceToken: 'ws-beta-secret-token-123',
      workspaceTunnelMode: 'none',
      tunnelMode: 'none',
      tailscaleInstalled: false,
      readOnly: true,
      profilesState
    });
    app.eval("selectedWorkspaceId = 'ws_112233'");
    await app.eval('tick()');
    await app.flush();
    assert.equal(app.document.getElementById('tunErrorRow').style.display, 'none');
    assert.equal(app.document.getElementById('navMcpWarnIcon').classList.contains('is-visible'), false);
    assert.equal(app.document.getElementById('navMcpWarnIcon').getAttribute('aria-hidden'), 'true');
    assert.equal(app.document.getElementById('copyLinkBtn').disabled, false);
    assert.equal(app.document.getElementById('secTokenSource').style.display, '');
    assert.match(app.document.getElementById('secTokenSource').innerHTML, /Workspace Token/);

    // Custom workspace renders separate status flags and supports inline rename via /api/workspaces/rename
    assert.equal(app.document.getElementById('statusLine').textContent, 'Beta App');
    assert.match(app.document.getElementById('wsStatusFlags').innerHTML, /READ-ONLY/);
    app.eval('startInlineWorkspaceRename()');
    const wsInp = app.document.getElementById('wsNameInput');
    assert.equal(wsInp.style.display, 'inline-block');
    wsInp.value = 'Beta Renamed';
    await app.eval('commitInlineWorkspaceRename()');
    await app.flush();
    assert.ok(apiPosts.some(p => p.url === '/api/workspaces/rename' && p.body.workspaceId === 'ws_112233' && p.body.name === 'Beta Renamed'));
    assert.equal(wsInp.style.display, 'none');

    // Profiles page: Built In / Custom switch, right checkmark active indicator, read-only built-ins with Modify
    app.eval("enterWorkspaceView('ws_112233', 'profiles', { force: true })");
    await app.flush();
    const listHtml = app.document.getElementById('profilesList').innerHTML;
    assert.match(listHtml, /data-profile-select="default"/);
    assert.match(listHtml, /profile-active-check/);
    assert.equal(listHtml.includes('profile-active-dot'), false);
    assert.equal(listHtml.includes('ctm21300012'), false, 'Custom profiles should not appear under Built In tab');
    assert.equal(app.document.getElementById('profilesSelectorFoot').style.display, 'none', '+ New Profile hidden under Built In tab');

    // Built-in default profile: title is just profile name, Activate disabled ("Active"), Modify shown, Save/Delete hidden, Tool Access clean
    assert.equal(app.document.getElementById('profileDetailHeading').textContent, 'Default');
    assert.equal(app.document.getElementById('profActivateBtn').disabled, true);
    assert.equal(app.document.getElementById('profModifyBtn').style.display, 'inline-flex');
    assert.equal(app.document.getElementById('profSaveBtn').style.display, 'none');
    assert.equal(app.document.getElementById('profDeleteBtn').style.display, 'none');
    const defaultEditorHtml = app.document.getElementById('profileEditorBody').innerHTML;
    assert.match(defaultEditorHtml, /<textarea[^>]+id="profEditDesc"[^>]+maxlength="150"/);
    assert.match(defaultEditorHtml, /data-prof-matrix-tool="read_file"/, 'All Eligible mode should keep tool grid expanded');
    assert.match(defaultEditorHtml, /id="profToolAllEligibleCb"/, 'Tool Access uses All Eligible checkbox');
    assert.equal(defaultEditorHtml.includes('profToolPolicyLabel'), false, 'All Eligible (N tools) label removed');
    assert.equal(defaultEditorHtml.includes('Allowlist mode:'), false, 'Verbose allowlist note removed');
    assert.equal(defaultEditorHtml.includes('>Profile Name<'), false, 'Label renamed from Profile Name to Name');
    assert.match(defaultEditorHtml, />Name<\/label>/);

    // Tools are sorted by type (File Read before File Write) and filtering fades non-matches without shrinking grid
    app.eval(`
      lastDashboard.allTools = [
        { name: 'write_file', friendlyName: 'Write File', category: 'File Write' },
        { name: 'read_file', friendlyName: 'Read File', category: 'File Read' },
        { name: 'git', friendlyName: 'Git', category: 'Git' }
      ];
      lastDashboard.toolCategories = ['File Read', 'File Write', 'Git'];
      profileToolSearch = '';
      refreshProfileToolMatrixOnly();
    `);
    const sortedHtml = app.document.getElementById('profToolMatrixInner').innerHTML;
    assert.ok(sortedHtml.indexOf('data-prof-matrix-tool="read_file"') < sortedHtml.indexOf('data-prof-matrix-tool="write_file"'), 'File Read should precede File Write');
    assert.ok(sortedHtml.indexOf('data-prof-matrix-tool="write_file"') < sortedHtml.indexOf('data-prof-matrix-tool="git"'), 'File Write should precede Git');
    app.eval("profileToolSearch = 'git'; refreshProfileToolMatrixOnly();");
    const filteredHtml = app.document.getElementById('profToolMatrixInner').innerHTML;
    assert.ok(filteredHtml.indexOf('data-prof-matrix-tool="git"') < filteredHtml.indexOf('data-prof-matrix-tool="read_file"'), 'Matching tools move to the front');
    assert.match(filteredHtml, /is-filter-muted/, 'Non-matching tools fade out instead of disappearing');
    assert.equal((filteredHtml.match(/data-prof-matrix-tool=/g) || []).length, 3, 'All grid items remain rendered so card size stays constant');
    app.eval("profileToolSearch = ''; refreshProfileToolMatrixOnly();");

    // Rust built-in profile must NOT trigger dirty state on untouched switch
    app.eval("loadProfileIntoEditor(lastDashboard.profilesState.profiles.rust)");
    assert.equal(app.eval('isProfileEditorDirty()'), false);

    // Stock CLI Sandbox built-in hides Activate button completely, shows only Modify,
    // places the read-only banner above Profile Details, and keeps CLI Sandbox Settings non-editable
    app.eval("loadProfileIntoEditor(lastDashboard.profilesState.profiles['cli-sandbox'])");
    assert.equal(app.document.getElementById('profActivateBtn').style.display, 'none');
    assert.equal(app.document.getElementById('profModifyBtn').style.display, 'inline-flex');
    const cliSandboxHtml = app.document.getElementById('profileEditorBody').innerHTML;
    assert.ok(
      cliSandboxHtml.indexOf('profile-readonly-note') >= 0 &&
      cliSandboxHtml.indexOf('profile-readonly-note') < cliSandboxHtml.indexOf('Profile Details'),
      'Stock CLI Sandbox read-only banner must appear above Profile Details'
    );
    assert.match(cliSandboxHtml, /No CLI executables configured" disabled/);
    app.eval('openCliToolDrawer(-1)');
    assert.equal(app.document.getElementById('cliToolDrawer').classList.contains('open'), false, 'Stock CLI Sandbox must block CLI drawer edits');

    // Console indicator keeps only "Console" text + red dot until opened, then clears red dot until a newer error arrives
    app.eval(`
      lastDashboard.serverLogs = [
        { id: 1, ts: new Date().toISOString(), level: 'info', source: 'server', text: 'Started' }
      ];
      renderConsole(lastDashboard);
    `);
    assert.equal(app.document.getElementById('landingRailConsole').classList.contains('has-err'), false);
    assert.equal(app.document.getElementById('landingRailConsole').title, 'Console');
    app.eval(`
      lastDashboard.serverLogs.push({ id: 2, ts: new Date().toISOString(), level: 'error', source: 'tunnel', text: 'boom' });
      renderConsole(lastDashboard);
    `);
    assert.equal(app.document.getElementById('landingRailConsole').classList.contains('has-err'), true);
    assert.equal(app.document.getElementById('landingRailConsole').title, 'Console');
    app.eval('openConsoleDrawer()');
    assert.equal(app.document.getElementById('landingRailConsole').classList.contains('has-err'), false);
    assert.equal(app.document.getElementById('landingRailConsole').title, 'Console');
    app.eval('closeConsoleDrawer(); renderConsole(lastDashboard);');
    assert.equal(app.document.getElementById('landingRailConsole').classList.contains('has-err'), false);
    app.eval(`
      lastDashboard.serverLogs.push({ id: 3, ts: new Date().toISOString(), level: 'error', source: 'tunnel', text: 'boom 2' });
      renderConsole(lastDashboard);
    `);
    assert.equal(app.document.getElementById('landingRailConsole').classList.contains('has-err'), true);
    assert.equal(app.document.getElementById('landingRailConsole').title, 'Console');

    // Scroll-edge fade-out classes toggle dynamically on Profile Selector and Configuration scrollpanes
    app.eval(`(() => {
      const detail = document.getElementById('profileDetailContent');
      detail.scrollHeight = 900;
      detail.clientHeight = 400;
      detail.scrollTop = 100;
      syncProfileScrollBlurs(detail);
    })()`);
    assert.equal(app.document.getElementById('profileDetailContent').classList.contains('fade-both'), true);
    assert.equal(app.document.getElementById('profileDetailContent').classList.contains('fade-top'), false);
    assert.equal(app.document.getElementById('profileDetailContent').classList.contains('fade-bottom'), false);
    app.eval(`(() => {
      const detail = document.getElementById('profileDetailContent');
      detail.scrollTop = 0;
      syncProfileScrollBlurs(detail);
    })()`);
    assert.equal(app.document.getElementById('profileDetailContent').classList.contains('fade-top'), false);
    assert.equal(app.document.getElementById('profileDetailContent').classList.contains('fade-bottom'), true);
    assert.equal(app.document.getElementById('profileDetailContent').classList.contains('fade-both'), false);

    // Clicking Modify opens Fork mode pre-filled with "<Name> - Fork", "Modified from <Name> profile", ctm... ID, and shows Activate
    app.eval('startForkBuiltInProfile()');
    assert.equal(app.eval('profileDetailMode'), 'fork');
    assert.equal(app.eval('profilesSelectorScope'), 'custom');
    assert.equal(app.document.getElementById('profilesSelectorFoot').style.display, 'block');
    assert.equal(app.document.getElementById('profileDetailHeading').textContent, 'CLI Sandbox - Fork');
    assert.match(app.document.getElementById('profileEditorIdTag').textContent, /^ctm\d{8}$/);
    assert.equal(app.document.getElementById('profActivateBtn').style.display, 'inline-flex');
    assert.equal(app.document.getElementById('profActivateBtn').disabled, false);
    assert.equal(app.document.getElementById('profSaveBtn').style.display, 'inline-flex');
    assert.equal(app.document.getElementById('profCancelForkBtn').style.display, 'inline-flex');
    assert.equal(app.document.getElementById('profModifyBtn').style.display, 'none');

    // Right-hand CLI Tool drawer opens, accepts entry, updates draft, and closes cleanly
    app.eval('openCliToolDrawer(-1)');
    assert.equal(app.document.getElementById('cliToolDrawer').classList.contains('open'), true);
    assert.equal(app.document.getElementById('cliToolDrawerTitle').textContent, 'Add CLI Tool');
    app.document.getElementById('cliFormId').value = 'mycli';
    app.document.getElementById('cliFormPath').value = 'C:\\tools\\mycli.exe';
    app.eval('applyCliToolFormToDraft()');
    assert.equal(app.document.getElementById('cliToolDrawer').classList.contains('open'), false);
    assert.equal(app.eval('profileEditorDraft.cliTools.length'), 1);
    assert.equal(app.eval('profileEditorDraft.cliTools[0].identifier'), 'mycli');

    // Switching tabs with unsaved fork opens themed confirm modal; confirming discard actually discards the fork
    app.eval("setWorkspaceTab('mcp')");
    assert.equal(app.document.getElementById('confirmModalOverlay').style.display, 'flex');
    app.eval('resolveConfirmModal(true)');
    await app.flush();
    assert.equal(app.eval('profileDetailMode'), 'edit');
    assert.equal(app.eval('selectedProfileEditId'), 'cli-sandbox');
    assert.equal(app.eval('isProfileEditorDirty()'), false);
    app.eval("setWorkspaceTab('profiles')");

    // Switching to Custom tab shows custom profile & + New Profile button; Save starts disabled until dirty
    app.eval("setProfilesSelectorScope('custom')");
    assert.equal(app.document.getElementById('profilesSelectorFoot').style.display, 'block');
    assert.match(app.document.getElementById('profilesList').innerHTML, /data-profile-select="ctm21300012"/);
    app.eval("loadProfileIntoEditor(lastDashboard.profilesState.profiles.ctm21300012)");
    assert.equal(app.document.getElementById('profileDetailHeading').textContent, 'My Review');
    assert.equal(app.document.getElementById('profActivateBtn').disabled, false);
    assert.equal(app.document.getElementById('profActivateBtn').textContent, 'Activate');
    assert.equal(app.document.getElementById('profSaveBtn').style.display, 'inline-flex');
    assert.equal(app.document.getElementById('profSaveBtn').disabled, true, 'Clean custom profile Save button should be disabled');
    assert.equal(app.document.getElementById('profDiscardBtn').style.display, 'inline-flex', 'Clean custom profile Discard button should keep reserved slot to prevent layout shift');
    assert.equal(app.document.getElementById('profDiscardBtn').classList.contains('is-slot-hidden'), true, 'Clean custom profile Discard button should be visually hidden');
    assert.equal(app.document.getElementById('profDiscardBtn').disabled, true);
    assert.equal(app.document.getElementById('profDuplicateBtn').style.display, 'inline-flex', 'Custom profile Duplicate icon button should be visible');
    assert.equal(app.document.getElementById('profDeleteBtn').style.display, 'inline-flex');
    assert.equal(app.document.getElementById('profModifyBtn').style.display, 'none');

    // Editing a custom profile enables Save, shows Unsaved badge + Discard cross-icon button without layout shift; clicking Discard resets draft cleanly
    app.document.getElementById('profEditName').value = 'Unsaved Edit';
    app.eval('syncProfileDirtyUi()');
    assert.equal(app.eval('isProfileEditorDirty()'), true);
    assert.equal(app.document.getElementById('profSaveBtn').disabled, false, 'Dirty custom profile Save button should enable');
    assert.equal(app.document.getElementById('profDiscardBtn').style.display, 'inline-flex', 'Dirty custom profile Discard button should stay in reserved slot');
    assert.equal(app.document.getElementById('profDiscardBtn').classList.contains('is-slot-hidden'), false, 'Dirty custom profile Discard button should become visible');
    assert.equal(app.document.getElementById('profDiscardBtn').disabled, false);
    assert.ok(app.document.getElementById('profUnsavedBadge'), 'Dirty custom profile should show Unsaved pill');
    app.eval('discardCurrentProfileDraft()');
    assert.equal(app.eval('isProfileEditorDirty()'), false);
    assert.equal(app.eval('profileEditorDraft.name'), 'My Review');
    assert.equal(app.document.getElementById('profSaveBtn').disabled, true);
    assert.equal(app.document.getElementById('profDiscardBtn').style.display, 'inline-flex');
    assert.equal(app.document.getElementById('profDiscardBtn').classList.contains('is-slot-hidden'), true);
    assert.equal(app.document.getElementById('profDiscardBtn').disabled, true);

    // Duplicate custom profile opens a pre-filled "<Name> - Copy" fork with New Copy badge
    app.eval('duplicateSelectedCustomProfile()');
    assert.equal(app.eval('profileDetailMode'), 'fork');
    assert.equal(app.document.getElementById('profileDetailHeading').textContent, 'My Review - Copy');
    assert.match(app.document.getElementById('profileEditorBadges').innerHTML, /New Copy/);
    app.eval('cancelForkBuiltInProfile()');
    assert.equal(app.eval('profileDetailMode'), 'edit');
    assert.equal(app.eval('selectedProfileEditId'), 'ctm21300012');

    // Dirty custom edit discarded on tab switch via themed confirm modal truly resets draft back to saved name
    app.document.getElementById('profEditName').value = 'Unsaved Edit';
    assert.equal(app.eval('isProfileEditorDirty()'), true);
    app.eval("setWorkspaceTab('security')");
    assert.equal(app.document.getElementById('confirmModalOverlay').style.display, 'flex');
    app.eval('resolveConfirmModal(true)');
    await app.flush();
    assert.equal(app.eval('isProfileEditorDirty()'), false);
    assert.equal(app.eval('profileEditorDraft.name'), 'My Review');
    app.eval("setWorkspaceTab('profiles')");

    // Auto-save on Activate: modifying an inactive custom profile and clicking Activate saves then activates
    apiPosts.length = 0;
    app.document.getElementById('profEditName').value = 'My Review Updated';
    assert.equal(app.eval('isProfileEditorDirty()'), true);
    await app.eval('activateSelectedProfile(null)');
    await app.flush();
    const saveIdx = apiPosts.findIndex(p => p.url === '/api/profiles/save' && p.body.profile.name === 'My Review Updated');
    const actIdx = apiPosts.findIndex(p => p.url === '/api/profiles/activate' && p.body.id === 'ctm21300012');
    assert.ok(saveIdx >= 0, 'Activate should auto-save unsaved profile edits');
    assert.ok(actIdx > saveIdx, 'Activate should run after auto-save succeeds');
    assert.match(app.document.getElementById('toastStack').textContent, /Saved and activated/);

    // Deleting a workspace while inside workspace view is blocked; works from landing page only
    app.eval("openDeleteOrResetWorkspaceModal('ws_112233')");
    assert.notEqual(app.document.getElementById('deleteWorkspaceOverlay').style.display, 'flex');

    app.eval('showLandingView({ force: true })');
    await app.flush();
    const landingHtml = app.document.getElementById('landingWorkspaceList').innerHTML;
    assert.match(landingHtml, /data-ws-delete="ws_112233"/);
    assert.equal(landingHtml.includes('data-ws-delete="default"'), false);

    // Workspace deletion slides the row out quickly to the right while fading
    app.eval("openDeleteOrResetWorkspaceModal('ws_112233')");
    assert.equal(app.document.getElementById('deleteWorkspaceOverlay').style.display, 'flex');
    await app.eval('confirmDeleteOrResetWorkspace(null)');
    await app.flush();
    assert.ok(apiPosts.some(p => p.url === '/api/workspaces/delete' && p.body.workspaceId === 'ws_112233'));
    const deletedRow = [...app.document.getElementById('landingWorkspaceList').children].find(el => el.dataset && el.dataset.wsRow === 'ws_112233');
    assert.ok(deletedRow && deletedRow.classList.contains('is-deleting'), 'Deleted workspace row should animate sliding out with .is-deleting');

    // Default workspace cannot be reset or deleted
    app.eval("openDeleteOrResetWorkspaceModal('default')");
    assert.notEqual(app.document.getElementById('deleteWorkspaceOverlay').style.display, 'flex');

    // Shell ON: no "SHELL ON" pill in workspace badge, and #shellWarnCollapse smoothly toggles is-open
    currentDash = sampleDashboardPayload({
      workspaceId: 'default',
      workspaceName: 'Default Workspace',
      isDefaultWorkspace: true,
      disableShell: false,
      readOnly: false,
      jobs: [{ id: 'job#1', command: 'npm test', status: 'running', startedAt: new Date().toISOString() }],
      profilesState
    });
    app.eval("enterWorkspaceView('default', 'security', { force: true })");
    await app.eval('tick()');
    await app.flush();
    assert.equal(app.document.getElementById('wsStatusFlags').innerHTML.includes('SHELL ON'), false, 'SHELL ON pill must be removed from workspace badge');
    assert.equal(app.document.getElementById('shellWarnCollapse').classList.contains('is-open'), true, 'Shell warning banner should open when shell is enabled');
    assert.equal(app.document.getElementById('shellWarnCollapse').getAttribute('aria-hidden'), 'false');
    assert.equal(app.document.getElementById('navSecurityShellWarn').classList.contains('is-visible'), true, 'Security tab warning icon should slide in when shell is enabled');
    assert.equal(app.document.getElementById('navSecurityShellWarn').getAttribute('aria-hidden'), 'false');

    // Jobs table shimmer + auto-scroll: adding job#2 while off-tab queues scroll-to-bottom for Tool Calls view without scrolling page
    app.eval(`(() => {
      const sb = document.getElementById('jobsCard').querySelector('.scroll-box');
      sb.clientHeight = 200;
      sb.scrollHeight = 640;
      sb.scrollTop = 0;
    })()`);
    currentDash = sampleDashboardPayload({
      workspaceId: 'default',
      workspaceName: 'Default Workspace',
      isDefaultWorkspace: true,
      disableShell: true,
      jobs: [
        { id: 'job#1', command: 'npm test', status: 'exited', exitCode: 0, startedAt: new Date().toISOString() },
        { id: 'job#2', command: 'npm run fail', status: 'running', startedAt: new Date().toISOString() }
      ],
      profilesState
    });
    await app.eval('tick()');
    await app.flush();
    assert.equal(app.document.getElementById('shellWarnCollapse').classList.contains('is-open'), false, 'Shell warning banner should collapse when shell is disabled');
    assert.equal(app.document.getElementById('navSecurityShellWarn').classList.contains('is-visible'), false, 'Security tab warning icon should slide out when shell is disabled');
    assert.equal(app.document.getElementById('navSecurityShellWarn').getAttribute('aria-hidden'), 'true');
    assert.equal(app.document.getElementById('jobsCard').querySelector('.scroll-box').scrollTop, 640, 'Jobs card scroll-box should auto-scroll to latest job when a new job is added');
    assert.equal(app.eval('jobsPendingScrollToBottom'), true, 'Off-tab new job should queue scroll-to-bottom on Tool Calls tab activation');
    app.eval(`(() => {
      const sb = document.getElementById('jobsCard').querySelector('.scroll-box');
      sb.scrollTop = 0;
      sb.scrollHeight = 720;
      setWorkspaceTab('tool-calls');
    })()`);
    assert.equal(app.document.getElementById('jobsCard').querySelector('.scroll-box').scrollTop, 720, 'Switching to Tool Calls tab should apply queued jobs scroll-to-bottom');
    assert.equal(app.eval('jobsPendingScrollToBottom'), false);
    const job1Row = [...app.document.getElementById('jobsBody').children].find(el => el.dataset.jobRowId === 'job#1');
    assert.ok(job1Row && job1Row.classList.contains('row-finish-ok'), 'Finished exit-0 job row should trigger green shimmer');

    currentDash = sampleDashboardPayload({
      workspaceId: 'default',
      workspaceName: 'Default Workspace',
      isDefaultWorkspace: true,
      disableShell: true,
      jobs: [
        { id: 'job#1', command: 'npm test', status: 'exited', exitCode: 0, startedAt: new Date().toISOString() },
        { id: 'job#2', command: 'npm run fail', status: 'exited', exitCode: 1, startedAt: new Date().toISOString() }
      ],
      profilesState
    });
    await app.eval('tick()');
    await app.flush();
    const job2Row = [...app.document.getElementById('jobsBody').children].find(el => el.dataset.jobRowId === 'job#2');
    assert.ok(job2Row && job2Row.classList.contains('row-finish-err'), 'Finished non-zero exit job row should trigger red shimmer');

    // Stopped job triggers light yellow shimmer (row-finish-stop)
    currentDash = sampleDashboardPayload({
      workspaceId: 'default',
      workspaceName: 'Default Workspace',
      isDefaultWorkspace: true,
      disableShell: true,
      jobs: [
        { id: 'job#1', command: 'npm test', status: 'exited', exitCode: 0, startedAt: new Date().toISOString() },
        { id: 'job#2', command: 'npm run fail', status: 'exited', exitCode: 1, startedAt: new Date().toISOString() },
        { id: 'job#3', command: 'npm run dev', status: 'running', startedAt: new Date().toISOString() }
      ],
      profilesState
    });
    await app.eval('tick()');
    await app.flush();
    currentDash = sampleDashboardPayload({
      workspaceId: 'default',
      workspaceName: 'Default Workspace',
      isDefaultWorkspace: true,
      disableShell: true,
      jobs: [
        { id: 'job#1', command: 'npm test', status: 'exited', exitCode: 0, startedAt: new Date().toISOString() },
        { id: 'job#2', command: 'npm run fail', status: 'exited', exitCode: 1, startedAt: new Date().toISOString() },
        { id: 'job#3', command: 'npm run dev', status: 'stopped', startedAt: new Date().toISOString() }
      ],
      profilesState
    });
    await app.eval('tick()');
    await app.flush();
    const job3Row = [...app.document.getElementById('jobsBody').children].find(el => el.dataset.jobRowId === 'job#3');
    assert.ok(job3Row && job3Row.classList.contains('row-finish-stop'), 'Stopped job row should trigger light yellow shimmer');
  });

  it('covers v3.0.0-alpha.4 GUI regression flows (workspace reset/overlays, draft mode, Read-Only lock, console persistence, 409 recovery, async drawer seq, profiles Custom tab, CLI regex, presets scope move, flashButtonLabel)', async (t) => {
    const apiPosts = [];
    let releaseLiveCallFetch = null;
    let currentDash = sampleDashboardPayload({
      workspaceId: 'default',
      workspaceName: 'Default Workspace',
      isDefaultWorkspace: true,
      tunnelMode: 'none',
      workspaceTunnelMode: 'none',
      activeTunnels: [],
      startedAt: '2026-12-22T10:00:00.000Z',
      serverStartedAt: '2026-12-22T10:00:00.000Z',
      readOnly: false,
      profilesSummary: { activeProfileId: 'ctm1', activeProfileName: 'Review RO', activeProfileReadOnly: true, activeProfileShellDisabled: false },
      profilesState: {
        activeProfileId: 'ctm1',
        profilesList: [
          { id: 'default', name: 'Default', kind: 'standard', builtIn: true, activatable: true, description: '', shellPolicy: 'inherit', readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] } },
          { id: 'ctm1', name: 'Review RO', kind: 'custom', builtIn: false, activatable: true, description: '', shellPolicy: 'inherit', readOnlyOverride: 'force_read_only', toolPolicy: { mode: 'allowlist', tools: ['read_file'] } }
        ],
        profiles: {
          default: { id: 'default', name: 'Default', kind: 'standard', builtIn: true, activatable: true, description: '', shellPolicy: 'inherit', readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] } },
          ctm1: { id: 'ctm1', name: 'Review RO', kind: 'custom', builtIn: false, activatable: true, description: '', shellPolicy: 'inherit', readOnlyOverride: 'force_read_only', toolPolicy: { mode: 'allowlist', tools: ['read_file'] } }
        }
      },
      serverLogs: [
        { id: 10, ts: new Date().toISOString(), source: 'server', level: 'error', text: 'Initial error' }
      ],
      workspacePresets: {
        lint: { argv: ['npm', 'run', 'lint'], description: 'Custom lint description', cwd: '', readOnly: true }
      },
      globalPresets: {},
      effectivePresets: {
        lint: { argv: ['npm', 'run', 'lint'], description: 'Custom lint description', cwd: '', readOnly: true }
      },
      folders: [
        { path: 'C:\\Work\\demo-app', alias: '', isPrimary: true, readOnly: false, missing: false },
        { path: 'C:\\Work\\docs', alias: 'docs', isPrimary: false, readOnly: true, missing: false }
      ]
    });

    const app = loadDashboardApp({
      fetchHandler: (url, opts) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: currentDash };
        if (url.startsWith('/api/call-details?id=777')) {
          return new Promise((resolve) => {
            releaseLiveCallFetch = () => resolve({
              status: 200,
              json: { id: 777, tool: 'execute_command', running: true, elapsedMs: 500, ts: new Date().toISOString(), args: '{"command":"sleep 5"}', output: 'hi' }
            });
          });
        }
        if (url.startsWith('/api/presets/suggestions')) {
          return { status: 200, json: { success: true, suggestions: [{ name: 'lint', source: 'package.json', argv: ['npm', 'run', 'lint'], readOnly: true }] } };
        }
        if (opts && opts.method === 'POST') {
          const body = JSON.parse(opts.body || '{}');
          apiPosts.push({ url, body });
          if (url === '/api/workspaces/create') {
            return { status: 200, json: { success: true, workspace: { id: 'ws_new1' } } };
          }
          if (url === '/api/presets/save') {
            return { status: 200, json: { success: true, saved: { name: body.name } } };
          }
          if (url === '/api/profiles/delete') {
            currentDash.profilesState.profilesList = currentDash.profilesState.profilesList.filter(p => p.id !== body.id);
            delete currentDash.profilesState.profiles[body.id];
            return { status: 200, json: { success: true } };
          }
          return { status: 200, json: { success: true } };
        }
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    // Bug #8: Landing page title omits workspace name
    assert.equal(app.document.title, 'Easy MCP [9494]');

    // Enter workspace, check Read-Only profile lock (#39), folder @alias & Read-Only pills (#14)
    app.eval("enterWorkspaceView('default', 'mcp')");
    await app.flush();
    assert.equal(app.document.getElementById('togReadOnly').checked, true);
    assert.equal(app.document.getElementById('togReadOnly').disabled, true);
    assert.equal(app.document.getElementById('readOnlySwitch').classList.contains('is-locked'), true);
    const foldersHtml = app.document.getElementById('workspaceFoldersList').innerHTML;
    assert.match(foldersHtml, /@docs/);
    assert.match(foldersHtml, /Read-Only/);

    // Bug #44: Mark console errors seen, then switch to another workspace with different startedAt but SAME serverStartedAt
    app.eval('openConsoleDrawer(); closeConsoleDrawer();');
    assert.equal(app.document.getElementById('landingRailConsole').classList.contains('has-err'), false);

    // Open tool drawer, then switch workspace -> overlays must close (#2) & stale DOM clears (#1)
    app.eval('openToolList()');
    assert.equal(app.document.getElementById('toolDrawer').classList.contains('open'), true);
    currentDash = { ...currentDash, workspaceId: 'ws_112233', workspaceName: 'Beta App', isDefaultWorkspace: false, startedAt: '2026-12-22T10:05:00.000Z', serverStartedAt: '2026-12-22T10:00:00.000Z' };
    app.eval("enterWorkspaceView('ws_112233', 'mcp')");
    assert.equal(app.document.getElementById('toolDrawer').classList.contains('open'), false);
    assert.equal(app.document.getElementById('mcpUrl').value, '(loading...)');
    await app.flush();
    assert.equal(app.document.getElementById('landingRailConsole').classList.contains('has-err'), false);

    // Bug #44 (viewport stability): live running call renders into #consoleLiveSlot without mutating #consoleViewport
    app.eval('openConsoleDrawer()');
    const vpBefore = app.document.getElementById('consoleViewport').innerHTML;
    currentDash = { ...currentDash, inFlightCalls: [{ id: 55, ts: new Date().toISOString(), tool: 'execute_command', summary: 'npm test', elapsedMs: 1200 }] };
    await app.eval('tick()');
    assert.equal(app.document.getElementById('consoleViewport').innerHTML, vpBefore);
    assert.equal(app.document.getElementById('consoleLiveSlot').style.display, 'block');
    assert.match(app.document.getElementById('consoleLiveSlot').innerHTML, /npm test/);
    app.eval('closeConsoleDrawer()');

    // Bugs #3-#9: New Workspace Draft mode
    app.eval('openNewWorkspaceDashboard()');
    assert.equal(app.eval('draftWsTunnelMode'), 'none', 'Draft mode must default to none on --no-tunnel server');
    assert.equal(app.document.getElementById('tunErrorRow').style.display, 'none', 'Tunnel error row hidden in Draft mode');
    assert.equal(app.document.getElementById('navMcpWarnIcon').classList.contains('is-visible'), false);
    assert.match(app.location.search, /draft=new/);
    assert.equal(app.document.title, 'Easy MCP · New Workspace [9494]');
    // Incoming OAuth popup still renders while in Draft mode
    currentDash = {
      ...currentDash,
      allPendingOAuthRequests: [{ reqId: 'req_draft', verifyCode: '123456', clientName: 'Claude', scope: 'mcp', redirectHost: 'claude.ai', redirectUri: 'https://claude.ai/cb', expiresAt: new Date(Date.now() + 60_000).toISOString() }]
    };
    await app.eval('tick()');
    assert.equal(app.document.getElementById('oauthApprovalOverlay').style.display, 'flex');
    currentDash = { ...currentDash, allPendingOAuthRequests: [] };
    await app.eval('tick()');
    assert.equal(app.document.getElementById('oauthApprovalOverlay').style.display, 'none');

    // Duplicate Enter submit guard (#6)
    app.document.getElementById('newWsName').value = 'NoDup WS';
    const p1 = app.eval('submitNewWorkspaceDraft(document.getElementById("createWsSubmitBtn"))');
    const p2 = app.eval('submitNewWorkspaceDraft(document.getElementById("createWsSubmitBtn"))');
    await Promise.all([p1, p2]);
    await app.flush();
    assert.equal(apiPosts.filter(p => p.url === '/api/workspaces/create').length, 1);

    // Bug #24: Revert modal 409 checkbox recovery restores Confirm button and hides Force button
    app.eval(`
      currentCallDetailData = {
        id: 88, tool: 'edit_files', workspaceId: 'ws_112233', canRevert: true, canPartialRevert: true,
        entries: [
          { index: 0, kind: 'file', rel: 'x.js', reverted: false },
          { index: 1, kind: 'file', rel: 'y.js', reverted: false }
        ]
      };
      openRevertModal(88);
      document.getElementById('revertModalConflict').textContent = 'Conflict on x.js';
      document.getElementById('revertModalConflict').style.display = 'block';
      document.getElementById('revertModalConfirmBtn').style.display = 'none';
      document.getElementById('revertModalForceBtn').style.display = '';
    `);
    const firstCb = app.document.getElementById('revertModalList').querySelector('input[data-revert-idx]');
    firstCb.checked = false;
    app.eval('updateRevertModalSelectionState()');
    assert.equal(app.document.getElementById('revertModalConflict').style.display, 'none');
    assert.equal(app.document.getElementById('revertModalConfirmBtn').style.display, '');
    assert.equal(app.document.getElementById('revertModalForceBtn').style.display, 'none');
    app.eval('closeRevertModal()');

    // Bug #25: Closing #callDrawer while openLiveCall fetch is in flight leaks 0 intervals
    const baseIntervals = app.getIntervalCount();
    const openPromise = app.eval('openLiveCall(777)');
    app.eval('closeCallDetail()');
    releaseLiveCallFetch();
    await openPromise;
    await app.flush();
    assert.equal(app.getIntervalCount(), baseIntervals, 'Cancelled openLiveCall must not start a polling interval');

    // Bug #34 & #35: Profiles Custom tab stays on Custom after cancelling + New Profile or deleting custom profile, and sends workspaceId
    app.eval("setWorkspaceTab('profiles'); openNewProfilePanel(); closeProfileDetailDrawer();");
    await app.eval('tick()');
    assert.equal(app.eval('profilesSelectorScope'), 'custom', 'Cancelling + New Profile must not yank back to Built In');
    const delProfPromise = app.eval("deleteProfileById('ctm1', null)");
    assert.equal(app.document.getElementById('confirmModalOverlay').style.display, 'flex');
    app.eval('resolveConfirmModal(true)');
    await delProfPromise;
    await app.flush();
    assert.equal(app.eval('profilesSelectorScope'), 'custom', 'Deleting custom profile must remain on Custom tab');
    const delProfPost = apiPosts.find(p => p.url === '/api/profiles/delete');
    assert.ok(delProfPost && delProfPost.body.workspaceId, 'Profile delete must include workspaceId');

    // Bug #43: Presets scope switch during Edit deletes old scope entry, and suggested update preserves description
    app.eval("openPresetsDrawer(); editPreset('workspace', 'lint'); setPresetFormScope('global');");
    await app.eval('savePresetForm(document.getElementById("presetSaveBtn"))');
    await app.flush();
    assert.ok(apiPosts.some(p => p.url === '/api/presets/save' && p.body.scope === 'global' && p.body.name === 'lint'));
    assert.ok(apiPosts.some(p => p.url === '/api/presets/delete' && p.body.scope === 'workspace' && p.body.name === 'lint'));

    await app.eval('addSuggestedPreset(0, null)');
    await app.flush();
    const suggSave = apiPosts.filter(p => p.url === '/api/presets/save' && p.body.scope === 'workspace' && p.body.name === 'lint').pop();
    assert.equal(suggSave.body.description, 'Custom lint description');
    app.eval('closePresetsDrawer()');

    // Bug #17: Rapid double-click via flashButtonLabel preserves original label
    const fakeBtn = app.document.createElement('button');
    fakeBtn.textContent = 'Copy';
    app.window._testBtn = fakeBtn;
    app.eval('flashButtonLabel(window._testBtn, "Copied!", 10, false); flashButtonLabel(window._testBtn, "Copied!", 10, false);');
    assert.equal(fakeBtn.textContent, 'Copied!');
    await new Promise(r => setTimeout(r, 30));
    assert.equal(fakeBtn.textContent, 'Copy');
  });

  it('covers Quick Workspace Switcher, per-folder hover actions, clickable Errors telemetry + Active Profile cell, and themed confirm modal cancellation', async (t) => {
    const apiPosts = [];
    let currentDash = sampleDashboardPayload({
      workspaceId: 'default',
      workspaceName: 'Default',
      isDefaultWorkspace: true,
      totalErrors: 3,
      folders: [
        { path: 'C:\\Work\\demo-app', alias: '', isPrimary: true, readOnly: false, missing: false },
        { path: 'C:\\Work\\shared-lib', alias: 'shared', isPrimary: false, readOnly: false, missing: false }
      ],
      profilesSummary: {
        activeProfileId: 'csharp',
        activeProfileName: 'C# / .NET',
        activeProfileShellDisabled: true,
        activeProfileReadOnly: false
      }
    });

    const app = loadDashboardApp({
      fetchHandler: (url, opts) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: currentDash };
        if (url === '/api/workspaces/roots/update') {
          const body = JSON.parse(opts.body);
          apiPosts.push({ url, body });
          return { status: 200, json: { success: true } };
        }
        if (url === '/api/settings') {
          const body = JSON.parse(opts.body);
          apiPosts.push({ url, body });
          return { status: 200, json: { success: true } };
        }
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    app.eval("enterWorkspaceView('default', 'tool-calls')");
    await app.flush();

    // Active Profile cell and clickable Errors cell
    assert.equal(app.document.getElementById('stActiveProfile').textContent, 'C# / .NET');
    assert.equal(app.document.getElementById('stActiveProfile').classList.contains('is-restricted'), true);
    assert.equal(app.document.getElementById('errorsCell').classList.contains('has-errors'), true);
    app.eval('jumpToErrorCalls()');
    assert.equal(app.eval('callsFilterMode'), 'errors');

    // Quick Workspace Switcher opens when multiple workspaces exist and renders both workspaces
    assert.equal(app.document.getElementById('topbarWsBadge').classList.contains('has-switcher'), true);
    app.eval('openWorkspaceSwitcher()');
    assert.equal(app.eval('wsSwitcherOpen'), true);
    const swMenuHtml = app.document.getElementById('wsSwitcherMenu').innerHTML;
    assert.match(swMenuHtml, /data-ws-switch="default"/);
    assert.match(swMenuHtml, /data-ws-switch="ws_112233"/);
    app.eval('closeWorkspaceSwitcher()');
    assert.equal(app.eval('wsSwitcherOpen'), false);

    // Per-folder hover quick actions: Primary pill, Copy path, Read-Only toggle, and inline @alias rename
    app.eval("setWorkspaceTab('mcp')");
    const foldersHtml = app.document.getElementById('workspaceFoldersList').innerHTML;
    assert.match(foldersHtml, /ws-folder-primary[^>]*>Primary</);
    assert.match(foldersHtml, /data-folder-copy-path=/);
    assert.match(foldersHtml, /data-folder-toggle-ro="shared"/);
    assert.match(foldersHtml, /data-folder-rename-alias="shared"/);

    await app.eval("toggleWorkspaceFolderReadOnly('shared', true, null)");
    await app.flush();
    assert.ok(apiPosts.some(p => p.url === '/api/workspaces/roots/update' && p.body.alias === 'shared' && p.body.readOnly === true));

    app.eval("startWorkspaceFolderAliasEdit('shared')");
    assert.equal(app.eval('editingFolderAlias'), 'shared');
    await app.eval("commitWorkspaceFolderAliasEdit('shared', 'common-lib')");
    await app.flush();
    assert.ok(apiPosts.some(p => p.url === '/api/workspaces/roots/update' && p.body.alias === 'shared' && p.body.newAlias === 'common-lib'));

    // Themed confirm modal cancellation rolls back Security toggle without posting /api/settings
    const secPromise = app.eval('toggleProtectSecrets(false)');
    assert.equal(app.document.getElementById('confirmModalOverlay').style.display, 'flex');
    app.eval('resolveConfirmModal(false)');
    await secPromise;
    assert.equal(app.document.getElementById('togProtectSecrets').checked, true);
    assert.equal(apiPosts.some(p => p.url === '/api/settings'), false);
  });

  it('drives Diff Viewer Overhaul interactions (Wide toggle, Split auto-expand + persistence, Wrap, Collapse, Sep expand, per-mode preview cap, Failed error order)', async (t) => {
    const old200 = Array.from({ length: 200 }, (_, i) => `old line ${i}`).join('\n');
    const new200 = Array.from({ length: 200 }, (_, i) => `new line ${i}`).join('\n');
    const sepOld = ['h0', 'a1', ...Array.from({ length: 10 }, (_, i) => `mid ${i}`), 'a2', 't0'].join('\n');
    const sepNew = ['h0', 'b1', ...Array.from({ length: 10 }, (_, i) => `mid ${i}`), 'b2', 't0'].join('\n');

    const callDetailsById = {
      501: {
        running: false, workspaceId: 'default', id: 501, tool: 'edit_files', ok: true, ms: 9,
        ts: new Date().toISOString(), summary: 'Edited app.js +200 -200', source: 'MCP',
        args: JSON.stringify({ path: 'src/app.js', edits: [{ old_text: old200, new_text: new200 }] }),
        meta: {
          files: [{
            path: 'src/app.js',
            edits: [
              { startLine: 1, endLine: 200, origStartLine: 1, finalStartLine: 1, removedText: old200, insertedText: new200 },
              { startLine: 300, endLine: 313, origStartLine: 300, finalStartLine: 300, removedText: sepOld, insertedText: sepNew }
            ]
          }]
        },
        entries: [{ index: 0, kind: 'file', rel: 'src/app.js', reverted: false }]
      },
      502: {
        running: false, workspaceId: 'default', id: 502, tool: 'edit_files', ok: false, ms: 4,
        ts: new Date().toISOString(), summary: 'Edited app.js', source: 'MCP',
        args: JSON.stringify({ path: 'src/app.js', edits: [{ old_text: 'missing()', new_text: 'fixed()' }] }),
        error: 'old_text not found in src/app.js',
        meta: null
      }
    };

    const app = loadDashboardApp({
      fetchHandler: (url) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: sampleDashboardPayload() };
        if (url.startsWith('/api/call-details')) {
          const m = url.match(/id=(\d+)/);
          const rec = m && callDetailsById[Number(m[1])];
          return rec ? { status: 200, json: rec } : { status: 404, json: { error: 'Not found' } };
        }
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    // Open call #501 in default Unified mode -> drawer is standard width, expand btn visible for 400-op block
    await app.eval('openCallDetail(501)');
    await app.flush();
    const drawer = app.document.getElementById('callDrawer');
    const body = app.document.getElementById('callDrawerBody');
    assert.equal(drawer.classList.contains('is-wide'), false);
    const blocks = body.querySelectorAll('.diff-block');
    assert.equal(blocks.length, 2);
    const firstExpBtn = blocks[0].querySelector('button[data-diff-expand]');
    assert.ok(firstExpBtn);
    assert.notEqual(firstExpBtn.style.display, 'none');

    // Click Split mode on first block -> hides expand btn (split has 200 <= 250 rows), auto-widens drawer, persists preference
    const clickDoc = (target) => app.document.dispatchEvent({ type: 'click', target });
    const modeBtn = blocks[0].querySelector('button[data-diff-mode]');
    clickDoc(modeBtn);
    assert.equal(modeBtn.textContent, 'Unified');
    assert.equal(firstExpBtn.style.display, 'none');
    assert.equal(drawer.classList.contains('is-wide'), true);
    assert.equal(app.eval('getPreferredDiffMode()'), 'split');

    // Toggle Wrap and Collapse on second block
    const wrapBtn = blocks[1].querySelector('button[data-diff-wrap]');
    clickDoc(wrapBtn);
    assert.equal(blocks[1].classList.contains('is-wrapped'), true);
    assert.equal(wrapBtn.getAttribute('aria-pressed'), 'true');

    const sepBtn = blocks[1].querySelector('button[data-diff-sep]');
    assert.ok(sepBtn, 'Expected expandable unchanged context separator button');
    clickDoc(sepBtn);
    assert.equal(blocks[1].querySelector('.diff-sep-hidden').style.display, 'block');

    const colBtn = blocks[1].querySelector('button[data-diff-collapse]');
    clickDoc(colBtn);
    assert.equal(blocks[1].classList.contains('is-collapsed'), true);
    assert.equal(colBtn.getAttribute('aria-expanded'), 'false');

    // Switch back to Unified -> auto-wide collapses; manual Wide toggle persists
    clickDoc(modeBtn);
    assert.equal(drawer.classList.contains('is-wide'), false);
    assert.notEqual(firstExpBtn.style.display, 'none');
    app.eval('toggleCallDrawerWide()');
    assert.equal(drawer.classList.contains('is-wide'), true);
    assert.equal(app.document.getElementById('callDrawerWideBtn').getAttribute('aria-pressed'), 'true');
    app.eval('toggleCallDrawerWide()');
    assert.equal(drawer.classList.contains('is-wide'), false);

    // Failed edit #502 places Error block ABOVE collapsed Attempted Diff
    await app.eval('openCallDetail(502)');
    await app.flush();
    const errHtml = body.innerHTML;
    assert.ok(errHtml.indexOf('old_text not found') < errHtml.indexOf('Attempted Diff'), 'Error must render above collapsed Attempted Diff');
    assert.match(errHtml, /diff-block is-unapplied is-collapsed/);
    assert.equal(drawer.classList.contains('is-wide'), false);
  });

  it('de-bloats Call Detail Drawer header, sticky Revert, relative time, fallback Summary, and collapsed Technical details', async (t) => {
    const nowIso = new Date(Date.now() - 120_000).toISOString();
    const callDetailsById = {
      601: {
        running: false, workspaceId: 'default', id: 601, tool: 'edit_files', ok: true, ms: 18,
        ts: nowIso, summary: 'Edited app.js +1 -1', source: 'MCP', sessionId: 'sess-601', ua: 'undici/6.19.0',
        args: JSON.stringify({ path: 'src/app.js', edits: [{ old_text: 'old()', new_text: 'new()' }] }),
        result: 'Edited src/app.js (1 edit applied)',
        canRevert: true, canPartialRevert: false, reverted: false, totalEntryCount: 1, revertedCount: 0,
        meta: { files: [{ path: 'src/app.js', edits: [{ startLine: 5, endLine: 5, origStartLine: 5, finalStartLine: 5, removedText: 'old()', insertedText: 'new()' }] }] },
        entries: [{ index: 0, kind: 'file', rel: 'src/app.js', reverted: false }]
      },
      602: {
        running: false, workspaceId: 'default', id: 602, tool: 'project_summary', ok: true, ms: 6,
        ts: nowIso, summary: 'Summarized workspace', source: 'MCP', ua: 'node-fetch',
        args: '{}', result: 'Project: demo\nFiles: 12', meta: {}
      },
      603: {
        running: false, workspaceId: 'default', id: 603, tool: 'edit_files', ok: true, ms: 7,
        ts: nowIso, summary: 'Edited b.js', source: 'MCP',
        args: JSON.stringify({ path: 'src/b.js', edits: [{ old_text: 'a', new_text: 'b' }] }),
        canRevert: false, reverted: true, revertedAt: nowIso,
        meta: { files: [{ path: 'src/b.js', edits: [{ startLine: 1, endLine: 1, removedText: 'a', insertedText: 'b' }] }] },
        entries: [{ index: 0, kind: 'file', rel: 'src/b.js', reverted: true }]
      }
    };

    const app = loadDashboardApp({
      fetchHandler: (url) => {
        if (url.startsWith('/api/dashboard')) {
          return {
            status: 200,
            json: sampleDashboardPayload({ toolLabels: { edit_files: 'Edit Files', project_summary: 'Project Summary' } })
          };
        }
        if (url.startsWith('/api/call-details')) {
          const m = url.match(/id=(\d+)/);
          const rec = m && callDetailsById[Number(m[1])];
          return rec ? { status: 200, json: rec } : { status: 404, json: { error: 'Not found' } };
        }
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    const titleEl = app.document.getElementById('callDrawerTitle');
    const headActions = app.document.getElementById('callDrawerHeadActions');
    const headMeta = app.document.getElementById('callDrawerHeaderMeta');
    const body = app.document.getElementById('callDrawerBody');

    // Call #601: inline Friendly · raw title, Revert in sticky header, relative time in meta, no top-level Summary/Time/UA/Output
    await app.eval('openCallDetail(601)');
    await app.flush();
    assert.match(titleEl.innerHTML, /Edit Files/);
    assert.match(titleEl.innerHTML, /call-head-raw[^>]*>· edit_files</);
    assert.match(headActions.innerHTML, /call-head-revert-btn[^>]*>Revert</);
    assert.match(headMeta.innerHTML, /data-time-ago=/);
    assert.equal(headMeta.innerHTML.includes('call-head-pills'), false);

    const bodyHtml601 = body.innerHTML;
    const techIdx = bodyHtml601.indexOf('<details class="raw-json tech-details"');
    assert.ok(techIdx > 0, 'Expected collapsed Technical details footer');
    const mainBody = bodyHtml601.slice(0, techIdx);
    const techBody = bodyHtml601.slice(techIdx);
    assert.equal(mainBody.includes('Undo / Snapshot'), false);
    assert.equal(mainBody.includes('>Summary<'), false);
    assert.equal(mainBody.includes('>Time<'), false);
    assert.equal(mainBody.includes('Client (User-Agent)'), false);
    assert.equal(mainBody.includes('>Output<'), false);
    assert.match(mainBody, /detail-meta-grid/);
    assert.match(mainBody, /diff-block/);
    assert.match(techBody, /undici\/6\.19\.0/);
    assert.match(techBody, /sess-601/);
    assert.match(techBody, /Raw JSON arguments/);
    assert.match(techBody, /Raw response/);
    assert.match(techBody, /Edited src\/app\.js \(1 edit applied\)/);

    // Call #602: tool without structured args keeps Summary as fallback and auto-sizes 2-line textarea
    await app.eval('openCallDetail(602)');
    await app.flush();
    assert.equal(headActions.innerHTML, '');
    assert.match(body.innerHTML, />Summary<[\s\S]*Summarized workspace/);
    assert.match(body.innerHTML, /rows="2"[\s\S]*Project: demo/);

    // Call #603: reverted call shows Reverted pill in sticky header actions
    await app.eval('openCallDetail(603)');
    await app.flush();
    assert.match(headActions.innerHTML, /call-head-rev-badge[^>]*>Reverted</);
    assert.equal(body.innerHTML.slice(0, body.innerHTML.indexOf('tech-details')).includes('Undo / Snapshot'), false);
  });

  it('drives Batch Details Upgrade interactions (per-step outputs, filters, Expand/Collapse all, and live batch step polling)', async (t) => {
    const nowIso = new Date().toISOString();
    let livePollCount = 0;
    const completedBatch701 = {
      running: false, workspaceId: 'default', id: 701, tool: 'batch', ok: false, ms: 80,
      ts: nowIso, summary: 'Batch (3 calls)', source: 'MCP',
      args: JSON.stringify({
        mode: 'parallel_reads',
        calls: [
          { id: 'r1', tool: 'read_file', arguments: { path: 'src/a.js' } },
          { id: 'e1', tool: 'edit_files', arguments: { path: 'src/b.js', edits: [{ old_text: 'old', new_text: 'new' }] } },
          { id: 's1', tool: 'search_files', arguments: { query: 'boom' } }
        ]
      }),
      result: 'batch: 2/3 succeeded (1 failed, 0 skipped) in 80ms\n\n=== [1/3] read_file (r1) · ok (20ms) ===\nFile: src/a.js (1 lines)\n1|const alpha = 42;\n\n=== [2/3] edit_files (e1) · ok (30ms) ===\nEdited src/b.js\n\n=== [3/3] search_files (s1) · ERROR (10ms) ===\nError: Regex error',
      meta: {
        mode: 'parallel_reads', totalCount: 3, okCount: 2, failedCount: 1, skippedCount: 0,
        steps: [
          { index: 1, id: 'r1', tool: 'read_file', ok: true, skipped: false, ms: 20, offsetMs: 0, args: { path: 'src/a.js' }, meta: { path: 'src/a.js' }, output: 'File: src/a.js (1 lines)\n1|const alpha = 42;' },
          { index: 2, id: 'e1', tool: 'edit_files', ok: true, skipped: false, ms: 30, offsetMs: 20, args: { path: 'src/b.js' }, meta: { files: [{ path: 'src/b.js', edits: [{ startLine: 1, endLine: 1, removedText: 'old', insertedText: 'new' }] }], addedLines: 1, removedLines: 1 } },
          { index: 3, id: 's1', tool: 'search_files', ok: false, skipped: false, ms: 10, offsetMs: 50, args: { query: 'boom' }, error: 'Regex error' }
        ]
      },
      entries: [{ index: 0, kind: 'file', rel: 'src/b.js', reverted: true }]
    };

    const liveBatchArgs = JSON.stringify({
      mode: 'parallel_reads',
      calls: [
        { id: 'r1', tool: 'read_file', arguments: { path: 'src/one.js' } },
        { id: 'r2', tool: 'read_file', arguments: { path: 'src/two.js' } }
      ]
    });

    const app = loadDashboardApp({
      fetchHandler: (url) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: sampleDashboardPayload() };
        if (url.startsWith('/api/call-details?id=701')) return { status: 200, json: completedBatch701 };
        if (url.startsWith('/api/call-details?id=702')) {
          livePollCount++;
          if (livePollCount === 1) {
            return {
              status: 200,
              json: {
                running: true, workspaceId: 'default', id: 702, tool: 'batch_read', ts: nowIso,
                elapsedMs: 120, source: 'MCP', args: liveBatchArgs, output: '[1/2] Starting read_file...\n',
                totalSteps: 2,
                liveSteps: [
                  { index: 1, id: 'r1', tool: 'read_file', status: 'running', running: true, ok: true, offsetMs: 0 }
                ]
              }
            };
          }
          if (livePollCount === 2) {
            return {
              status: 200,
              json: {
                running: true, workspaceId: 'default', id: 702, tool: 'batch_read', ts: nowIso,
                elapsedMs: 260, source: 'MCP', args: liveBatchArgs, output: '[1/2] read_file done\n[2/2] Starting read_file...\n',
                totalSteps: 2,
                liveSteps: [
                  { index: 1, id: 'r1', tool: 'read_file', status: 'ok', running: false, ok: true, ms: 40, offsetMs: 0, meta: { path: 'src/one.js' } },
                  { index: 2, id: 'r2', tool: 'read_file', status: 'running', running: true, ok: true, offsetMs: 42 }
                ]
              }
            };
          }
          return {
            status: 200,
            json: {
              running: false, workspaceId: 'default', id: 702, tool: 'batch_read', ok: true, ms: 310,
              ts: nowIso, summary: 'Batch Read (2 calls)', source: 'MCP', args: liveBatchArgs,
              meta: {
                mode: 'parallel_reads', totalCount: 2, okCount: 2, failedCount: 0, skippedCount: 0,
                steps: [
                  { index: 1, id: 'r1', tool: 'read_file', ok: true, skipped: false, ms: 40, offsetMs: 0, args: { path: 'src/one.js' }, meta: { path: 'src/one.js' }, output: '1|one' },
                  { index: 2, id: 'r2', tool: 'read_file', ok: true, skipped: false, ms: 55, offsetMs: 42, args: { path: 'src/two.js' }, meta: { path: 'src/two.js' }, output: '1|two' }
                ]
              }
            }
          };
        }
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    const body = app.document.getElementById('callDrawerBody');
    const clickDoc = (target) => app.document.dispatchEvent({ type: 'click', target });

    // Completed batch #701: step outputs inside step cards, reverted badge, smart auto-open, filters, Expand/Collapse all
    await app.eval('openCallDetail(701)');
    await app.flush();
    const cards701 = body.querySelectorAll('.batch-step-card');
    assert.equal(cards701.length, 3);
    assert.equal(cards701[0].open, false, 'read_file step starts collapsed');
    assert.equal(cards701[1].open, true, 'single write step auto-opens');
    assert.equal(cards701[2].open, true, 'error step auto-opens');
    assert.match(cards701[0].textContent, /const alpha = 42;/);
    const revBadge = cards701[1].querySelector('.batch-step-rev');
    assert.ok(revBadge && revBadge.textContent.includes('reverted'));

    // Filter to Writes -> only step 2 visible
    const writesBtn = body.querySelector('button[data-batch-filter="writes"]');
    clickDoc(writesBtn);
    assert.equal(cards701[0].style.display, 'none');
    assert.equal(cards701[1].style.display, '');
    assert.equal(cards701[2].style.display, 'none');

    // Reset filter to All -> Expand all -> Collapse all
    clickDoc(body.querySelector('button[data-batch-filter="all"]'));
    assert.equal(cards701[0].style.display, '');
    clickDoc(body.querySelector('button[data-batch-toggle-all="expand"]'));
    assert.equal(cards701.every(c => c.open), true);
    clickDoc(body.querySelector('button[data-batch-toggle-all="collapse"]'));
    assert.equal(cards701.every(c => !c.open), true);

    // Live batch #702: initial running state -> poll updates step statuses in place while preserving open card -> completes to final detail
    await app.eval('openLiveCall(702)');
    await app.flush();
    const liveContainer = app.document.getElementById('liveBatchStepsContainer');
    assert.ok(liveContainer, 'Expected live batch step container');
    let liveCards = liveContainer.querySelectorAll('.batch-step-card');
    assert.equal(liveCards.length, 2);
    assert.match(liveCards[0].textContent, /RUNNING/);
    assert.match(liveCards[1].textContent, /PENDING/);

    // User opens step #1 manually, then poll runs
    liveCards[0].open = true;
    await app.eval('activeDrawerPoll && activeDrawerPoll.poll()');
    await app.flush();
    liveCards = liveContainer.querySelectorAll('.batch-step-card');
    assert.equal(liveCards[0].open, true, 'Live batch re-render must preserve user-opened step card');
    assert.match(liveCards[0].textContent, /OK/);
    assert.match(liveCards[0].textContent, /40 ms/);
    assert.match(liveCards[1].textContent, /RUNNING/);

    // Final poll transitions to completed detail view with per-step outputs
    await app.eval('activeDrawerPoll && activeDrawerPoll.poll()');
    await app.flush();
    assert.match(body.innerHTML, /1\|one/);
    assert.match(body.innerHTML, /1\|two/);
    app.eval('closeCallDetail()');
  });
});
