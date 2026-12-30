'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadDashboardApp } = require('../helpers/dom-stub');
const summaryTokens = require('../../shared/summary-tokens');
const { createCallHistory } = require('../../server/telemetry/call-history');

const ROOT_DIR = path.resolve(__dirname, '..', '..');

function makePayload(overrides = {}) {
  return {
    version: '3.0.1',
    workspaceId: 'default',
    workspaceName: 'Default',
    isDefaultWorkspace: true,
    project: 'C:\\Work\\demo-app',
    folders: [{ path: 'C:\\Work\\demo-app', alias: '', isPrimary: true, readOnly: false, missing: false }],
    extraRoots: [],
    workspaces: [
      { id: 'default', name: 'Default', isDefault: true, projectRoot: 'C:\\Work\\demo-app', foldersCount: 1, tunnelMode: 'cloudflare', tunnelExposed: true, activeSessions: 0, pendingOAuthCount: 0, rootMissing: false },
      { id: 'ws_223344', name: 'Funnel App', isDefault: false, projectRoot: 'C:\\Work\\funnel', foldersCount: 1, tunnelMode: 'funnel', tunnelExposed: false, activeSessions: 0, pendingOAuthCount: 0, rootMissing: true },
      { id: 'ws_334455', name: 'Local App', isDefault: false, projectRoot: 'C:\\Work\\local', foldersCount: 1, tunnelMode: 'none', tunnelExposed: false, activeSessions: 0, pendingOAuthCount: 0, rootMissing: false }
    ],
    localPort: 9494,
    tunnelMode: 'cloudflare',
    workspaceTunnelMode: 'cloudflare',
    activeTunnels: ['cloudflare'],
    tunnelExposed: true,
    includeTokenInLink: false,
    localMcpBaseUrl: 'http://127.0.0.1:9494/mcp',
    localMcpUrl: 'http://127.0.0.1:9494/mcp/tok123',
    mcpBaseUrl: 'https://demo.trycloudflare.com/mcp',
    mcpUrl: 'https://demo.trycloudflare.com/mcp/tok123',
    startedAt: new Date(Date.now() - 10_000).toISOString(),
    serverStartedAt: '2026-12-22T10:00:00.000Z',
    totalCalls: 0,
    totalErrors: 0,
    activeSessions: 0,
    toolsCount: 10,
    readOnly: false,
    disableShell: true,
    skipJail: false,
    protectSecrets: true,
    recentCalls: [],
    inFlightCalls: [],
    transportErrors: [],
    sessions: [],
    sessionEvents: [],
    jobs: [],
    replSessions: [],
    pendingOAuthRequests: [],
    allPendingOAuthRequests: [],
    oauthClients: [],
    oauthApprovedClients: 0,
    allTools: [
      { name: 'read_files', friendlyName: 'Read Files', category: 'File Read', summary: 'Read files', profileBlocked: false, policyHidden: false, hidden: false, disabled: false },
      { name: 'edit_files', friendlyName: 'Edit Files', category: 'File Write', summary: 'Edit files', write: true, profileBlocked: false, policyHidden: false, hidden: false, disabled: false },
      { name: 'execute_command', friendlyName: 'Run Command', category: 'Shell', summary: 'Run shell', shell: true, profileBlocked: false, policyHidden: false, hidden: false, disabled: false }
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

describe('Phase 0 [Group D] — Dashboard GUI, Layout, Summaries & Icon Polish (#27–#33)', () => {
  it('[#27] anchors split-diff horizontal scrollbars inside the visible viewport in dashboard/style.css', () => {
    const css = fs.readFileSync(path.join(ROOT_DIR, 'dashboard', 'style.css'), 'utf8');
    const splitMatch = css.match(/\.diff-split\s*\{([^}]*)\}/);
    const colMatch = css.match(/\.diff-split-col\s*\{([^}]*)\}/);
    assert.ok(splitMatch, 'Expected .diff-split rule in dashboard/style.css');
    assert.ok(colMatch, 'Expected .diff-split-col rule in dashboard/style.css');

    assert.match(splitMatch[1], /overflow\s*:\s*hidden/i, '.diff-split must set overflow: hidden');
    assert.match(colMatch[1], /min-height\s*:\s*0/i, '.diff-split-col must set min-height: 0');
    assert.match(colMatch[1], /max-height\s*:\s*inherit/i, '.diff-split-col must set max-height: inherit');
    assert.match(colMatch[1], /overflow\s*:\s*auto/i, '.diff-split-col must set overflow: auto');
  });

  it('[#28] clears stuck inline row transforms and preserves scrollTop when scrolled down in reconcileTableRows()', async (t) => {
    const app = loadDashboardApp({
      fetchHandler: () => ({ status: 200, json: makePayload() })
    });
    t.after(() => app.destroy());
    await app.flush();

    const doc = app.document;
    const scrollBox = doc.createElement('div');
    scrollBox.className = 'scroll-box';
    scrollBox.scrollTop = 120;
    scrollBox.scrollHeight = 500;

    const tbody = doc.createElement('tbody');
    scrollBox.appendChild(tbody);

    // Seed an existing row with stale inline transform/transition left from an interrupted burst
    const existingRow = doc.createElement('tr');
    existingRow.setAttribute('data-call-key', 'k1');
    existingRow.style.transform = 'translateY(18px)';
    existingRow.style.transition = 'transform 260ms ease';
    existingRow.getBoundingClientRect = () => ({ top: 100 });
    tbody.appendChild(existingRow);

    // Simulate scrollHeight growing by 60px when a new row is inserted
    const origInsertBefore = tbody.insertBefore.bind(tbody);
    tbody.insertBefore = (node, ref) => {
      const out = origInsertBefore(node, ref);
      scrollBox.scrollHeight += 60;
      return out;
    };

    app.window.reconcileTableRows(
      tbody,
      [
        { key: 'k2', html: '<tr data-call-key="k2"><td>New</td></tr>' },
        { key: 'k1', html: '<tr data-call-key="k1"><td>Old</td></tr>' }
      ],
      (el) => el.getAttribute('data-call-key') || '',
      '',
      { animateShift: true }
    );

    assert.equal(existingRow.style.transform, '', 'Stale inline transform must be cleared during reconciliation');
    assert.equal(existingRow.style.transition, '', 'Stale inline transition must be cleared during reconciliation');
    assert.equal(
      scrollBox.scrollTop,
      180,
      `scrollTop should be preserved (+heightDelta=60 -> 180) when scrolled down, got ${scrollBox.scrollTop}`
    );
  });

  it('[#29] formats failed tool calls with "Tried <Verb>..." phrasing in summary-tokens and call-history', () => {
    assert.equal(
      typeof summaryTokens.buildErrorSummaryTokens,
      'function',
      'shared/summary-tokens.js must export buildErrorSummaryTokens()'
    );

    const delToks = summaryTokens.buildErrorSummaryTokens('delete_file', { path: 'src/app.js' }, {}, 'Read-only mode');
    const delText = summaryTokens.summaryTokensToText(delToks);
    assert.match(delText, /^Tried Deleting\b/, `Expected "Tried Deleting ...", got: ${delText}`);
    assert.match(delText, /Read-only mode/);

    const editToks = summaryTokens.buildErrorSummaryTokens('edit_files', { edits: [{ path: 'a.js' }] }, {}, 'old_text not found');
    assert.match(summaryTokens.summaryTokensToText(editToks), /^Tried Editing\b/);

    let nextId = 1;
    const hist = createCallHistory({
      workspaceId: 'default',
      allocateCallId: () => nextId++
    });
    hist.recordCall('delete_file', false, 4, {
      args: { path: 'src/app.js' },
      error: 'Read-only mode enabled'
    });
    const recorded = hist.findRecentCall(1);
    assert.ok(recorded);
    assert.match(
      recorded.summary,
      /^Tried Deleting\b/,
      `Failed call-history summary must start with "Tried Deleting", got: ${recorded.summary}`
    );
  });

  it('[#30] replaces native <select> popups with themed .app-dropdown menus in Profiles UI', async (t) => {
    const html = fs.readFileSync(path.join(ROOT_DIR, 'dashboard', 'index.html'), 'utf8');
    assert.equal(
      /<select\b[^>]*id="newProfileKindSelect"/i.test(html),
      false,
      'dashboard/index.html must replace native <select id="newProfileKindSelect"> with a themed .app-dropdown'
    );

    const app = loadDashboardApp({
      fetchHandler: () => ({ status: 200, json: makePayload() })
    });
    t.after(() => app.destroy());
    await app.flush();

    assert.equal(
      typeof app.window.renderAppDropdownHtml,
      'function',
      'Dashboard must expose renderAppDropdownHtml() for themed dropdowns'
    );
    assert.equal(
      typeof app.window.syncAppDropdownUi,
      'function',
      'Dashboard must expose syncAppDropdownUi()'
    );

    // Inspect profiles-editor rendered markup for Node/C#/Python selects
    const profEditorSrc = fs.readFileSync(path.join(ROOT_DIR, 'dashboard', 'js', 'views', 'profiles-editor.js'), 'utf8');
    assert.equal(
      /<select\b[^>]*id="profEdit(DotnetCfg|NodePm|PythonTc)"/i.test(profEditorSrc),
      false,
      'profiles-editor.js must use themed renderAppDropdownHtml instead of native <select> for language dropdowns'
    );
  });

  it('[#31] hides "Revoke All" when 0 OAuth clients exist and renders provider icon rows in OAuth drawer', async (t) => {
    const app = loadDashboardApp({
      fetchHandler: () => ({ status: 200, json: makePayload({ oauthClients: [], oauthApprovedClients: 0 }) })
    });
    t.after(() => app.destroy());
    await app.flush();

    app.window.renderOAuthDrawer(makePayload({ oauthClients: [], oauthApprovedClients: 0 }));
    const revokeBtn = app.document.getElementById('oauthDrawerRevokeBtn');
    assert.ok(revokeBtn, 'Expected #oauthDrawerRevokeBtn in DOM');
    assert.equal(
      revokeBtn.style.display,
      'none',
      'Revoke All button must be hidden when there are 0 approved OAuth clients'
    );

    const withClient = makePayload({
      oauthApprovedClients: 1,
      oauthClients: [
        {
          id: 'cli_abc123456789',
          name: 'Claude Desktop',
          redirectHosts: ['claude.ai'],
          authorizedAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString()
        }
      ]
    });
    app.window.renderOAuthDrawer(withClient);
    assert.notEqual(revokeBtn.style.display, 'none', 'Revoke All button should appear when clients exist');
    const bodyHtml = app.document.getElementById('oauthDrawerBody').innerHTML;
    assert.match(bodyHtml, /oauth-client-ico[\s\S]*<svg\b/i, 'Approved OAuth client row should include a provider SVG icon');
  });

  it('[#32] groups Profile Tool Access into per-category .profile-tool-group sections with counters and toggles', async (t) => {
    const app = loadDashboardApp({
      fetchHandler: () => ({ status: 200, json: makePayload() })
    });
    t.after(() => app.destroy());
    await app.flush();

    const draft = {
      id: 'custom_1',
      name: 'My Profile',
      kind: 'custom',
      readOnlyOverride: 'inherit',
      shellPolicy: 'inherit',
      allowTools: ['read_files', 'edit_files']
    };
    const html = app.window.renderProfileToolMatrixGridHtml(draft, makePayload(), false);
    assert.match(html, /class="profile-tool-groups"/, 'Tool access matrix must wrap sections in .profile-tool-groups');
    assert.match(html, /class="profile-tool-group"/, 'Tool access matrix must render per-category .profile-tool-group sections');
    assert.match(html, /class="profile-tool-group-cnt"/, 'Each category group must show checked/total count');
    assert.match(html, /class="profile-tool-group-toggle/, 'Editable category groups must include Enable all / Clear toggle');
    assert.equal(html.includes('profile-tool-chips'), false, 'Legacy flat .profile-tool-chips bar should be replaced by grouped sections');
  });

  it('[#33] replaces verbose tunnel text labels and raw warning emoji with crisp SVG icons on Landing and Workspace Switcher', async (t) => {
    const payload = makePayload();
    const app = loadDashboardApp({
      fetchHandler: () => ({ status: 200, json: payload })
    });
    t.after(() => app.destroy());
    await app.flush();

    app.window.renderLandingWorkspaces(payload);
    const landingList = app.document.getElementById('landingWorkspaceList');
    assert.ok(landingList, 'Expected #landingWorkspaceList');
    const landingHtml = landingList.innerHTML;
    assert.match(
      landingHtml,
      /landing-ws-tag\s+is-icon-only[\s\S]*<svg\b/i,
      'Landing workspace rows must use icon-only SVG tunnel provider badges instead of plain text labels'
    );
    assert.equal(
      landingHtml.includes('<span class="landing-ws-tag">Local</span>'),
      false,
      'Landing workspace rows must not render plain text "Local" tag'
    );

    app.window.renderWorkspaceSwitcherMenu(payload);
    const menu = app.document.getElementById('wsSwitcherMenu');
    assert.ok(menu, 'Expected #wsSwitcherMenu');
    const menuHtml = menu.innerHTML;
    assert.match(
      menuHtml,
      /ws-switcher-tag[\s\S]*<svg\b/i,
      'Workspace switcher menu tags must include SVG tunnel provider icons'
    );
    assert.equal(
      menuHtml.includes('\u26a0'),
      false,
      'Workspace switcher must replace raw Unicode warning emoji (⚠) with an inline SVG icon'
    );
    assert.match(
      menuHtml,
      /ws-switcher-missing-ico[\s\S]*<svg\b/i,
      'Missing folder indicator in workspace switcher must render an inline SVG warning icon'
    );
  });
});
