'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { loadDashboardApp } = require('../helpers/dom-stub');

function sampleDashboardPayload(overrides = {}) {
  return {
    version: '2.7.1',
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
          return { status: 200, json: { version: '2.7.1', githubUrl: 'https://github.com/doc-shashank/easy-mcp', markdown: '# Notes\n- **Fast** <script>evil()</script>' } };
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

  it('executes master keyring add, select, delete, and rotate actions via /api/keys/*', async (t) => {
    const keyCalls = [];
    const app = loadDashboardApp({
      fetchHandler: (url, opts) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: sampleDashboardPayload() };
        if (url.startsWith('/api/keys/')) {
          keyCalls.push({ url, body: JSON.parse(opts.body) });
          if (url === '/api/keys/add') return { status: 200, json: { success: true, active: true, key: { id: 'key_new', name: 'CI Key' } } };
          if (url === '/api/keys/select') return { status: 200, json: { success: true, activeKeyId: 'key_new', activeKeyName: 'CI Key' } };
          if (url === '/api/keys/delete') return { status: 200, json: { success: true } };
          if (url === '/api/keys/rotate') return { status: 200, json: { success: true, closedSessions: 0, revokedClients: 0, revokedTokens: 0 } };
        }
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    app.document.getElementById('newKeyName').value = 'CI Key';
    app.document.getElementById('newKeyValue').value = 'ci_custom_token_123456';
    await app.eval('addSavedKey(null)');
    await app.eval("selectSavedKey('key_new', null)");
    await app.eval("deleteSavedKey('key_old', null)");
    app.eval('openRotateModal(true)');
    await app.eval('confirmRotateToken(null)');
    await app.flush();

    assert.deepEqual(
      keyCalls.map(c => c.url),
      ['/api/keys/add', '/api/keys/select', '/api/keys/delete', '/api/keys/rotate']
    );
    assert.equal(keyCalls[0].body.name, 'CI Key');
    assert.equal(keyCalls[1].body.id, 'key_new');
    assert.equal(keyCalls[2].body.id, 'key_old');
    assert.equal(keyCalls[3].body.saveToActiveKey, true);
  });

  it('guards Tailscale selection with warning modal when unavailable, hides CF Proto unless Cloudflare, disables Copy Link on tunnel error, and drives Workspace Delete/Reset modals', async (t) => {
    const apiPosts = [];
    let currentDash = sampleDashboardPayload({
      workspaceTunnelMode: 'cloudflare',
      tunnelMode: 'cloudflare',
      tailscaleInstalled: false,
      mcpBaseUrl: null,
      tunnelError: 'Cloudflare tunnel error',
      tunnelErrorSeverity: 'error'
    });

    const app = loadDashboardApp({
      fetchHandler: (url, opts) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: currentDash };
        if (opts && opts.method === 'POST') {
          apiPosts.push({ url, body: JSON.parse(opts.body || '{}') });
          return { status: 200, json: { success: true } };
        }
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    // Fatal tunnel error shows "(tunnel unavailable...)" and disables Copy Link; CF Proto visible on Cloudflare
    assert.equal(app.document.getElementById('mcpUrl').value, '(tunnel unavailable — see Tunnel & Server)');
    assert.equal(app.document.getElementById('copyLinkBtn').disabled, true);
    assert.equal(app.document.getElementById('cfProtoRow').style.display, '');

    // Default Workspace hides Rename & Delete and shows Reset
    assert.equal(app.document.getElementById('wsRenameBtn').style.display, 'none');
    assert.equal(app.document.getElementById('wsDeleteBtn').style.display, 'none');
    assert.equal(app.document.getElementById('wsResetBtn').style.display, 'inline-flex');

    // Clicking Tailscale when tailscaleInstalled=false opens warning modal and does NOT call /api/set-tunnel
    await app.eval("setTunnel('funnel')");
    assert.equal(app.document.getElementById('tailscaleMissingOverlay').style.display, 'flex');
    assert.equal(apiPosts.some(p => p.url === '/api/set-tunnel'), false);
    app.eval('closeTailscaleMissingModal()');
    assert.equal(app.document.getElementById('tailscaleMissingOverlay').style.display, 'none');

    // Switching to Local Only hides CF Proto row
    currentDash = sampleDashboardPayload({ workspaceTunnelMode: 'none', tunnelMode: 'none', tailscaleInstalled: false });
    await app.eval('tick()');
    await app.flush();
    assert.equal(app.document.getElementById('cfProtoRow').style.display, 'none');
    assert.equal(app.document.getElementById('copyLinkBtn').disabled, false);

    // Landing page renders delete button only for non-default workspace; opening modal + confirming calls /api/workspaces/delete
    const landingHtml = app.document.getElementById('landingWorkspaceList').innerHTML;
    assert.match(landingHtml, /data-ws-delete="ws_112233"/);
    assert.equal(landingHtml.includes('data-ws-delete="default"'), false);

    app.eval("openDeleteOrResetWorkspaceModal('ws_112233', 'delete')");
    assert.equal(app.document.getElementById('deleteWorkspaceOverlay').style.display, 'flex');
    await app.eval('confirmDeleteOrResetWorkspace(null)');
    await app.flush();
    assert.ok(apiPosts.some(p => p.url === '/api/workspaces/delete' && p.body.workspaceId === 'ws_112233'));

    // Default workspace reset modal calls /api/workspaces/reset
    app.eval("openDeleteOrResetWorkspaceModal('default', 'reset')");
    assert.equal(app.document.getElementById('deleteWorkspaceOverlay').style.display, 'flex');
    await app.eval('confirmDeleteOrResetWorkspace(null)');
    await app.flush();
    assert.ok(apiPosts.some(p => p.url === '/api/workspaces/reset' && p.body.workspaceId === 'default'));
  });
});
