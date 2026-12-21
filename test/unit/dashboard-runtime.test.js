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
});
