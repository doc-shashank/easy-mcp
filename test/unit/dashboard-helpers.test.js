'use strict';

const fs = require('fs');
const path = require('path');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const ui = require('../../dashboard/app.js');
const { parseDashboardHtml } = require('../helpers/dom-stub');

describe('dashboard pure UI helper functions', () => {
  it('formats per-tool call table summaries with basenames and diff counts', () => {
    const sRead = ui.formatCallTableSummaryHtml({ tool: 'read_files', ok: true, meta: { path: 'src/nested/a.js', files: [{ path: 'src/nested/a.js', startLine: 1, endLine: 4, ranged: true }], startLine: 1, endLine: 4, ranged: true } });
    assert.match(sRead, />Read<\/span>.*a\.js.*#1 - #4/);
    assert.equal(sRead.includes('src/nested'), false);

    const sReadFiles = ui.formatCallTableSummaryHtml({
      tool: 'read_files',
      ok: true,
      meta: { files: [{ path: 'dir/a.js', startLine: 1, endLine: 4, ranged: true }, { path: 'dir/b.js', startLine: 1, endLine: 10, ranged: false }] }
    });
    assert.match(sReadFiles, /Read 2 files/);
    assert.match(sReadFiles, /a\.js.*#1 - #4/);
    assert.equal(sReadFiles.includes('#1 - #10'), false);

    const sEdit = ui.formatCallTableSummaryHtml({ tool: 'edit_files', ok: true, meta: { files: [{ path: 'server/tools.js' }], addedLines: 5, removedLines: 0 } });
    assert.match(sEdit, />Edited<\/span>.*tools\.js.*\+5/);
    assert.equal(sEdit.includes('server/'), false);

    const sBatch = ui.formatCallTableSummaryHtml({
      tool: 'batch',
      ok: true,
      meta: { totalCount: 3, tools: ['read_files', 'edit_files', 'write_files'], addedLines: 5, removedLines: 2, hasWrites: true }
    });
    assert.match(sBatch, />Batch<\/span>.*3 calls.*\+5.*-2/);

    const sBatchRead = ui.formatCallTableSummaryHtml({
      tool: 'batch_read',
      ok: true,
      meta: { totalCount: 2, tools: ['read_files', 'search_files'] }
    });
    assert.match(sBatchRead, />Batch Read<\/span>.*2 calls/);

    const sBatchSearch = ui.formatCallTableSummaryHtml({
      tool: 'batch_search',
      ok: true,
      meta: { totalCount: 2, tools: ['search_files', 'find_files'] }
    });
    assert.match(sBatchSearch, />Batch Search<\/span>.*2 calls/);

    const sDetached = ui.formatCallTableSummaryHtml({
      tool: 'execute_command',
      ok: true,
      meta: { command: 'npm test', detached: true, jobId: 'job#4' }
    });
    assert.match(sDetached, /Ran Command.*npm test.*Dispatched to Job#4/);
    assert.equal(ui.formatDetachedJobLabel('job#7'), 'Job#7');
    assert.equal(ui.formatDetachedJobLabel('12'), 'Job#12');

    assert.match(ui.formatCallTableSummaryHtml({ tool: 'dotnet_build', ok: true, meta: { target: 'src/App.csproj', configuration: 'Release' } }), /dotnet build.*App\.csproj · Release/);
    assert.match(ui.formatCallTableSummaryHtml({ tool: 'cargo_check', ok: true, meta: { package: 'core', release: true } }), /cargo check.*core · release/);
    assert.match(ui.formatCallTableSummaryHtml({ tool: 'node_script', ok: true, meta: { packageManager: 'pnpm', script: 'build' } }), /pnpm run.*build/);
    assert.match(ui.formatCallTableSummaryHtml({ tool: 'python_test', ok: true, meta: { kExpr: 'test_api' } }), /pytest.*-k test_api/);
    assert.match(ui.formatCallTableSummaryHtml({ tool: 'available_paths', ok: true, meta: { count: 2 } }), /Listed CLI paths.*\(2\)/);
    assert.match(ui.formatCallTableSummaryHtml({ tool: 'execute', ok: true, args: JSON.stringify({ identifier: 'myrepl', command: 'get x' }), meta: { identifier: 'myrepl', mode: 'repl' } }), /CLI myrepl.*\[REPL\]: get x/);
    assert.match(ui.formatCallTableSummaryHtml({ tool: 'background_job', ok: false, error: 'Unknown job: job#9' }), /Unknown job: job#9/);
  });

  it('renders structured args, diffs, batch step accordions, and tool results safely', () => {
    const batchDetail = ui.renderStructuredArgs('batch', { mode: 'parallel_reads', calls: [] }, {
      mode: 'parallel_reads',
      stopOnError: true,
      totalCount: 2,
      okCount: 2,
      failedCount: 0,
      skippedCount: 0,
      steps: [
        {
          index: 1, id: 'e1', tool: 'edit_files', ok: true, skipped: false, ms: 4,
          summary: 'Edited a.js +1 -1',
          args: { path: 'src/a.js' },
          meta: { files: [{ path: 'src/a.js', edits: [{ startLine: 1, endLine: 1, removedText: 'old', insertedText: 'new' }] }] }
        },
        {
          index: 2, id: 'w1', tool: 'write_files', ok: true, skipped: false, ms: 3,
          summary: 'Created b.js +2',
          args: { files: [{ path: 'src/b.js', content: 'line1\nline2' }] },
          meta: { files: [{ path: 'src/b.js', lines: 2, created: true }] }
        }
      ]
    });
    assert.match(batchDetail, /batch-step-card/);
    assert.match(batchDetail, /data-step-index="1"/);
    assert.match(batchDetail, /src\/a\.js/);
    assert.match(batchDetail, /diff-block/);

    const liveBatchCell = ui.renderBatchCallCellHtml({
      id: 77,
      tool: 'batch',
      elapsedMs: 420,
      totalSteps: 3,
      liveSteps: [
        { index: 1, tool: 'read_files', status: 'ok', running: false, ok: true, meta: { path: 'src/a.js', files: [{ path: 'src/a.js' }] } },
        { index: 2, tool: 'execute_command', status: 'running', running: true, ok: true, argsObj: { command: 'npm test' } }
      ]
    }, true);
    assert.equal(/\btitle="/.test(liveBatchCell), false, 'Batch cells must not emit native title tooltips');
    assert.match(liveBatchCell, /is-live-shimmer/);
    assert.match(liveBatchCell, /1\/3 done/);
    assert.match(liveBatchCell, /data-step-index="2"/);
    assert.match(liveBatchCell, /data-live-elapsed="77"/);

    const bigOld = Array.from({ length: 500 }, (_, i) => `old line ${i}`).join('\n');
    const bigNew = Array.from({ length: 500 }, (_, i) => `new line ${i}`).join('\n');
    const bigDiff = ui.renderDiffBlock('Big Edit', bigOld, bigNew, { removedTruncated: true, insertedTruncated: true });
    assert.match(bigDiff, /diff-lines-rest/);
    assert.match(bigDiff, /Show all \d+ lines/);
    assert.match(bigDiff, /Preview truncated at 16,000 chars/);

    assert.equal(ui.computeLineDiff('', 'line 1\nline 2').adds, 2);
    assert.equal(ui.computeLineDiff('line 1\nline 2', '').dels, 2);

    assert.equal(ui.renderToolResult({ ok: false, tool: 'execute_command', result: 'hidden' }), '');
    const listRes = ui.renderToolResult({
      ok: true,
      tool: 'list_directory',
      result: 'File: a.js\nType: file\nSize: 2.0 KB (2048 bytes)'
    });
    assert.match(listRes, /2\.0 KB \(2048 bytes\)/);
  });

  it('hides raw JSON for trivial default args and keeps it for meaningful parameters', () => {
    assert.equal(ui.shouldShowRawJsonArgs('git', { action: 'status' }, '{"action":"status"}'), false);
    assert.equal(ui.shouldShowRawJsonArgs('project_summary', {}, '{}'), false);
    assert.equal(ui.shouldShowRawJsonArgs('list_directory', { path: '.' }, '{"path":"."}'), false);
    assert.equal(ui.shouldShowRawJsonArgs('list_directory', { path: 'src', depth: 2 }, '{"path":"src","depth":2}'), true);
    assert.equal(ui.shouldShowRawJsonArgs('git', { action: 'diff', path: '.', staged: true }, '{"action":"diff","path":".","staged":true}'), true);
    assert.equal(ui.shouldShowRawJsonArgs('read_file', { path: 'app.js' }, '{"path":"app.js"}'), true);
  });

  it('computes command shimmer, shell lock state, tool/call filters, duration, title, mount alias, preset parsing, and escaped release notes', () => {
    // Shimmer helper
    assert.equal(ui.getCommandFinishShimmer({ tool: 'execute_command', ok: true, meta: { exitCode: 0 } }), 'row-finish-ok');
    assert.equal(ui.getCommandFinishShimmer({ tool: 'python_test', ok: false, meta: { exitCode: 2 } }), 'row-finish-err');
    assert.equal(ui.getCommandFinishShimmer({ tool: 'execute', ok: true, meta: { action: 'session_status' } }), '');
    assert.equal(ui.getCommandFinishShimmer({ tool: 'execute_command', ok: true, meta: { detached: true, jobId: 'job#1' } }), 'row-finish-detach');
    assert.equal(ui.getCommandFinishShimmer({ tool: 'background_job', ok: true, meta: { action: 'status', id: 'job#1', status: 'exited', exitCode: 0 } }), '');
    assert.equal(ui.getCommandFinishShimmer({ tool: 'background_job', ok: true, meta: { action: 'list', count: 2 } }), '');
    assert.equal(ui.getCommandFinishShimmer({ tool: 'background_job', ok: true, meta: { action: 'stop', id: 'job#1' } }), 'row-finish-stop');
    assert.equal(ui.getCommandFinishShimmer({ tool: 'background_job', ok: true, meta: { action: 'start', id: 'job#2' } }), 'row-finish-ok');
    assert.equal(ui.getCommandFinishShimmer({ tool: 'background_job', ok: false, meta: { action: 'stop', id: 'job#9' } }), 'row-finish-err');
    assert.equal(ui.getCommandFinishShimmer({ tool: 'execute_command', ok: true, meta: { stopped: true } }), 'row-finish-stop');
    assert.equal(ui.getCommandFinishShimmer({ tool: 'read_file', ok: true, meta: { path: 'a.js' } }), '');
    assert.equal(ui.getJobFinishShimmer({ id: 'job#1', status: 'running' }), '');
    assert.equal(ui.getJobFinishShimmer({ id: 'job#1', status: 'exited', exitCode: 0 }), 'row-finish-ok');
    assert.equal(ui.getJobFinishShimmer({ id: 'job#1', status: 'stopped' }), 'row-finish-stop');
    assert.equal(ui.getJobFinishShimmer({ id: 'job#1', status: 'exited', exitCode: 1 }), 'row-finish-err');
    assert.equal(ui.getJobFinishShimmer({ id: 'job#1', status: 'timed_out' }), 'row-finish-err');

    // Disable shell lock state under profile
    const locked = ui.getDisableShellControlState({
      disableShell: false,
      profilesSummary: { activeProfileName: 'C# / .NET', activeProfileShellDisabled: true }
    });
    assert.deepEqual(
      { forcedOff: locked.forcedOff, checked: locked.checked, disabled: locked.disabled, badgeText: locked.badgeText },
      { forcedOff: true, checked: true, disabled: true, badgeText: 'FORCE OFF' }
    );
    assert.match(locked.tip, /C# \/ \.NET/);

    const normal = ui.getDisableShellControlState({
      disableShell: false,
      profilesSummary: { activeProfileName: 'Default', activeProfileShellDisabled: false }
    });
    assert.equal(normal.forcedOff, false);
    assert.equal(normal.disabled, false);

    // Locked-off & tool filtering
    assert.equal(ui.isToolLockedOff({ name: 'dotnet_build', profileBlocked: true, policyHidden: false, hidden: true, disabled: false }), true);
    assert.equal(ui.isToolLockedOff({ name: 'set_project', profileBlocked: false, policyHidden: true, hidden: true, disabled: false }), true);
    assert.equal(ui.isToolLockedOff({ name: 'read_file', profileBlocked: false, policyHidden: false, hidden: true, disabled: true }), false);

    const sampleTools = [
      { name: 'read_file', category: 'File Read', summary: 'Read a text file', profileBlocked: false, policyHidden: false, hidden: false, disabled: false },
      { name: 'dotnet_build', category: 'C# / .NET', summary: 'Build .NET project', profileBlocked: true, policyHidden: false, hidden: true, disabled: false },
      { name: 'edit_files', category: 'File Write', summary: 'Edit file contents', profileBlocked: false, policyHidden: false, hidden: true, disabled: true }
    ];
    const labels = { read_file: 'Read Single File', dotnet_build: '.NET Build', edit_files: 'Edit Files' };
    assert.deepEqual(ui.filterToolsList(sampleTools, labels, '', true).map(t => t.name), ['read_file', 'edit_files']);
    assert.deepEqual(ui.filterToolsList(sampleTools, labels, 'build', false).map(t => t.name), ['dotnet_build']);
    assert.deepEqual(ui.filterToolsList(sampleTools, labels, 'build', true).map(t => t.name), []);

    // Call filter
    const sampleCalls = [
      { id: 1, tool: 'read_file', ok: true, summary: 'Read app.js' },
      { id: 2, tool: 'edit_files', ok: true, summary: 'Edited tools.js +3' },
      { id: 3, tool: 'execute_command', ok: false, error: 'Exit code: 1' },
      { id: 4, tool: 'batch', ok: true, summary: 'Batch', meta: { hasWrites: true } }
    ];
    assert.equal(ui.filterRecentCalls(sampleCalls, 'all', '').length, 4);
    assert.equal(ui.filterRecentCalls(sampleCalls, 'writes', '').length, 2);
    assert.equal(ui.filterRecentCalls(sampleCalls, 'errors', '').length, 1);
    assert.equal(ui.filterRecentCalls(sampleCalls, 'all', 'tools.js').length, 1);
    assert.equal(ui.filterRecentCalls(sampleCalls, 'all', 'read file').length, 1, 'Lenient search matches "read file" against read_file');
    assert.equal(ui.filterRecentCalls(sampleCalls, 'all', 'execute command').length, 1, 'Lenient search matches "execute command" against execute_command');
    assert.deepEqual(ui.filterToolsList(sampleTools, labels, 'read file', false).map(t => t.name), ['read_file']);
    assert.equal(ui.matchesSearchQuery(['read_file', 'Read Single File'], 'read file'), true);
    assert.equal(ui.matchesToolSearch({ name: 'read_files', friendlyName: 'Read Multiple Files', category: 'File Read' }, 'Read Multiple Files', 'read files'), true);
    assert.equal(ui.matchesToolSearch({ name: 'list_directory', friendlyName: 'List Directory', category: 'File Read', summary: 'List files and folders' }, 'List Directory', 'read files'), false);
    assert.equal(ui.matchesToolSearch({ name: 'search_files', friendlyName: 'Search Files', category: 'File Read' }, 'Search Files', 'read files'), false);
    assert.equal(ui.matchesToolSearch({ name: 'list_directory', friendlyName: 'List Directory', category: 'File Read' }, 'List Directory', 'read file'), false);
    assert.equal(ui.matchesToolSearch({ name: 'list_directory', friendlyName: 'List Directory', category: 'File Read' }, 'List Directory', 'file read'), true);

    // Duration & relative time (deterministic relative timestamp)
    assert.equal(ui.formatDurationShort(142), '142 ms');
    assert.equal(ui.formatDurationShort(2340), '2.3s');
    assert.equal(ui.formatDurationShort(65000), '1m 5s');
    const twoMinsAgo = new Date(Date.now() - 125_000).toISOString();
    assert.match(ui.formatCallTime(twoMinsAgo), /\(2m ago\)$/);

    // Dashboard title formatting
    assert.equal(ui.computeDashboardTitle({ isDefaultWorkspace: true, workspaceName: 'Default', project: '/home/dev/repo', localPort: 3456 }, {}), 'Easy MCP · Default [3456]');
    assert.equal(ui.computeDashboardTitle({ isDefaultWorkspace: true, project: 'C:\\Work\\alpha-app\\', localPort: 8080 }, {}), 'Easy MCP · alpha-app [8080]');
    assert.equal(ui.computeDashboardTitle({ isDefaultWorkspace: false, workspaceName: 'Docs' }, { port: '5123' }), 'Easy MCP · Docs [5123]');
    assert.equal(ui.computeDashboardTitle({}, {}), 'Easy MCP');

    // Mount alias sanitizer obeys server 32-char & leading-alnum rules
    const alias = ui.sanitizeMountAlias('---My Very Long Folder Name That Exceeds Thirty Two Characters---');
    assert.ok(alias.length <= 32);
    assert.match(alias, /^[a-z0-9][a-z0-9_-]{0,31}$/);

    // Preset command parser & shell binary detection
    assert.deepEqual(ui.parsePresetCommand('npm run "build:all"'), ['npm', 'run', 'build:all']);
    assert.throws(() => ui.parsePresetCommand('npm test && rm -rf /'));
    assert.throws(() => ui.parsePresetCommand('echo $(whoami)'));
    assert.equal(ui.isPresetShellBinary('bash'), true);
    assert.equal(ui.isPresetShellBinary('C:\\Windows\\System32\\cmd.exe'), true);
    assert.equal(ui.isPresetShellBinary('npm'), false);

    // Endpoint display helper handles fatal tunnel errors & globally disabled providers cleanly
    assert.deepEqual(ui.computeDisplayedEndpoint({ workspaceTunnelMode: 'funnel', mcpBaseUrl: null, tunnelError: 'Tailscale not installed', tunnelErrorSeverity: 'error' }), {
      value: '(tunnel unavailable — see MCP Link Management)',
      copyable: false
    });
    assert.deepEqual(ui.computeDisplayedEndpoint({ workspaceTunnelMode: 'funnel', mcpBaseUrl: null, tunnelErrorCode: 'TAILSCALE_NOT_INSTALLED' }), {
      value: '(Tailscale not installed — see MCP Link Management)',
      copyable: false
    });
    assert.deepEqual(ui.computeDisplayedEndpoint({ workspaceTunnelMode: 'cloudflare', mcpBaseUrl: null, tunnelErrorCode: 'PROVIDER_DISABLED' }), {
      value: '(Cloudflare tunnel is off — enable in MCP Link Management)',
      copyable: false
    });
    assert.deepEqual(ui.computeDisplayedEndpoint({ workspaceTunnelMode: 'cloudflare', mcpBaseUrl: null, tunnelError: null }), {
      value: '(tunnel starting...)',
      copyable: false
    });
    assert.deepEqual(ui.computeDisplayedEndpoint({ workspaceTunnelMode: 'cloudflare', mcpBaseUrl: 'https://demo.trycloudflare.com/w/ws_default/mcp' }), {
      value: 'https://demo.trycloudflare.com/w/ws_default/mcp',
      copyable: true
    });
    assert.deepEqual(ui.computeDisplayedEndpoint({ workspaceTunnelMode: 'none', localMcpBaseUrl: 'http://127.0.0.1:9494/w/ws_default/mcp' }), {
      value: 'http://127.0.0.1:9494/w/ws_default/mcp',
      copyable: true
    });

    // Global tunnel row helper formats bare base URLs and Tailscale missing state
    const tsMissingRow = ui.computeGlobalTunnelRowState('funnel', { tailscaleInstalled: false, tunnels: { funnel: { active: false, enabled: false, installed: false } } });
    assert.equal(tsMissingRow.value, 'Tailscale not installed.');
    assert.equal(tsMissingRow.showDownload, true);
    assert.equal(tsMissingRow.copyable, false);
    const cfActiveRow = ui.computeGlobalTunnelRowState('cloudflare', { tunnels: { cloudflare: { active: true, enabled: true, url: 'https://abc.trycloudflare.com/' } } });
    assert.equal(cfActiveRow.value, 'https://abc.trycloudflare.com');
    assert.equal(cfActiveRow.copyable, true);
    const cfErrRow = ui.computeGlobalTunnelRowState('cloudflare', {
      tunnels: { cloudflare: { active: false, enabled: true, error: 'Cloudflare rate-limited — wait a minute or switch to Tailscale.', severity: 'error' } }
    });
    assert.equal(cfErrRow.value, 'Cloudflare rate-limited — wait a minute or switch to Tailscale.');
    assert.equal(cfErrRow.error, '');
    assert.equal(cfErrRow.statusKind, 'err');
    assert.equal(cfErrRow.copyable, false);

    // Release notes markdown escapes raw HTML
    const rnHtml = ui.renderReleaseNotesMarkdown('# Release\n\n## New\n- Added **Dual Tunnels** with `cloudflared` and <script>alert(1)</script>');
    assert.match(rnHtml, /<h1>Release<\/h1>/);
    assert.match(rnHtml, /<h2>New<\/h2>/);
    assert.match(rnHtml, /<strong>Dual Tunnels<\/strong>/);
    assert.match(rnHtml, /<code>cloudflared<\/code>/);
    assert.equal(rnHtml.includes('<script>'), false);

    // Deterministic stableStringify (fixes Rust key-order false-positive dirty check) & timestamp custom IDs
    assert.equal(
      ui.stableStringify({ rustConfig: { cargoPath: 'cargo', defaultRelease: false, defaultManifestPath: '', allTargets: false } }),
      ui.stableStringify({ rustConfig: { cargoPath: 'cargo', defaultManifestPath: '', defaultRelease: false, allTargets: false } })
    );
    const fixedDt = new Date(2026, 5, 10, 9, 5, 3, 478);
    assert.equal(ui.generateCustomProfileId({}, fixedDt), 'ctm09050347');
    assert.equal(ui.generateCustomProfileId({ ctm09050347: {} }, fixedDt), 'ctm09050348');
    assert.equal(ui.maskTokenDisplay('secret-token-123456'), '•••••••••••••••••••');
  });

  it('dashboard/index.html has unique element IDs and required multi-view landmarks', () => {
    const dom = parseDashboardHtml();
    assert.deepEqual(dom.duplicateIds, [], `Duplicate IDs in dashboard/index.html: ${dom.duplicateIds.join(', ')}`);

    // Required top-level views, Landing global control plane, nav tabs, and drawers/modals
    const requiredIds = [
      'landingView', 'landingWorkspaceList', 'landingNewWsBtn', 'landingVersionText', 'landingWhatsNewBtn',
      'landingWorkspacesPanel', 'landingStandbyPanel', 'standbyStartServerBtn', 'standbyStatusMsg',
      'landingGlobalArea', 'landingRailLinks', 'landingRailSecurity', 'landingRailServer', 'landingRailConsole', 'consoleErrDot',
      'landingPanelLinks', 'landingPanelSecurity', 'landingPanelServer',
      'globalCfUrl', 'globalCfRetryBtn', 'globalCfCopyBtn', 'globalCfSettingsBtn', 'globalCfSettingsMenu', 'globalCfEnableTog', 'cfProtoAuto', 'cfProtoHttp2',
      'globalTsUrl', 'globalTsRetryBtn', 'globalTsCopyBtn', 'globalTsDownloadBtn', 'globalTsSettingsBtn', 'globalTsSettingsMenu', 'globalTsEnableTog', 'globalTsSettingsStatus',
      'globalMasterToken', 'globalMasterTokenToggleBtn', 'globalRotateMasterBtn', 'globalCopyMasterBtn', 'globalOAuthSummary', 'globalSeeAllOAuthBtn', 'globalRevokeAllOAuthBtn',
      'globalServerAddr', 'globalServerMode', 'restartQuickBtn', 'restartFullBtn', 'shutdownServerBtn',
      'workspaceView', 'wsTopbar', 'topbarLogoBtn',
      'topbarWsSwitcher', 'topbarWsBadge', 'statusLine', 'wsSwitcherChevron', 'wsInlineRenameBtn', 'wsNameInput', 'wsStatusFlags', 'wsSwitcherMenu',
      'navMcp', 'navMcpWarnIcon', 'navToolCalls', 'navSecurity', 'navProfiles',
      'pageMcp', 'pageToolCalls', 'pageSecurity', 'pageProfiles',
      'errorsCell', 'profileCell', 'stActiveProfile',
      'mcpUrl', 'workspaceFoldersList', 'addFolderBtn', 'tunErrorRow', 'wsManageTunnelsBtn',
      'secMasterToken', 'secMasterTokenToggleBtn', 'secRotateTokenBtn', 'secCopyTokenBtn', 'wsSeeAllOAuthBtn', 'revokeOAuthBtn',
      'sessionsCard', 'sessionEventsCard', 'jobsCard', 'replCard',
      'shellWarnCollapse', 'shellWarn',
      'callDrawer', 'callDrawerTitle', 'callDrawerHeadActions', 'callDrawerWideBtn', 'callDrawerHeaderMeta', 'callDrawerBody',
      'toolDrawer', 'toolDrawerBody', 'toolSearchInput', 'toolSearchClearBtn', 'toolHideLockedCb', 'callsSearchClearBtn',
      'cliToolDrawer', 'cliToolDrawerOverlay', 'cliToolDrawerTitle', 'cliToolDrawerBody',
      'profilesScopeSwitch', 'profTabBuiltIn', 'profTabCustom', 'profilesAvailableCard', 'profilesListWrap', 'profilesSelectorFoot', 'newProfileBtn',
      'profileDetailPane', 'profileDetailScrollWrap', 'profileDetailContent', 'profActivateBtn', 'profModifyBtn', 'profCancelForkBtn', 'profSaveGroup', 'profDiscardBtn', 'profSaveBtn', 'profDuplicateBtn', 'profDeleteBtn',
      'presetScopeWorkspace', 'presetDescInput', 'presetCwdInput', 'presetReadOnlyCb', 'presetShellWarnBox',
      'revertModalOverlay', 'releaseNotesOverlay', 'tailscaleMissingOverlay', 'deleteWorkspaceOverlay', 'confirmModalOverlay', 'toastStack'
    ];
    for (const id of requiredIds) {
      assert.ok(dom.getElementById(id), `Missing required element #${id} in dashboard/index.html`);
    }

    // Moved / removed elements must not linger inside workspace chrome
    assert.equal(dom.getElementById('consoleFab'), null);
    assert.equal(dom.getElementById('cfProtoRow'), null);
    assert.equal(dom.getElementById('mcpServerControlsRow'), null);
    assert.equal(dom.getElementById('wsResetBtn'), null);

    // Security page, OAuth modal, and Release Notes wording & ordering checks
    const html = fs.readFileSync(path.join(__dirname, '..', '..', 'dashboard', 'index.html'), 'utf8');
    assert.match(html, /Disable Workspace Jail/);
    assert.doesNotMatch(html, /Disable Folder Jail/);
    assert.doesNotMatch(html, /Persists across runs until rotated\./);
    assert.match(html, /Persists until rotated/);
    assert.match(html, /Persists until revoked/);
    assert.match(html, /Revoke Workspace Access/);
    assert.doesNotMatch(html, /Revoke Workspace OAuth/);
    assert.doesNotMatch(html, /OAuth Access &amp; Consent/);
    assert.equal(dom.getElementById('oauthClientsList'), null, 'Workspace Security OAuth Access card should not show inline client list');
    assert.ok(
      html.indexOf('id="secActiveTokenHeading"') < html.indexOf('id="wsSeeAllOAuthBtn"'),
      'Active Workspace Token card must appear above OAuth Access card in the right column'
    );
    assert.ok(
      html.indexOf('id="profSaveBtn"') < html.indexOf('id="profDiscardBtn"'),
      'Profile Discard cross-icon button must appear on the right side of Save button'
    );
    assert.ok(dom.getElementById('profDiscardBtn').querySelector('svg'), 'Discard button should render a cross SVG icon');
    assert.equal(dom.getElementById('profDiscardBtn').textContent.trim(), '', 'Discard button should be icon-only');
    assert.ok(dom.getElementById('profDeleteBtn').querySelector('svg'), 'Delete button should render a trash SVG icon');
    assert.equal(dom.getElementById('profDeleteBtn').textContent.trim(), '', 'Delete button should be trash icon-only');
    assert.ok(dom.getElementById('secCopyTokenBtn').querySelector('svg'), 'Security token copy button should render an icon');
    assert.equal(dom.getElementById('secCopyTokenBtn').textContent.trim(), '', 'Security token copy button should be icon-only');
    assert.equal(dom.getElementById('navMcpWarnDot'), null, 'MCP tab should use animated warning icon instead of dot');
    assert.ok(dom.getElementById('navMcpWarnIcon').querySelector('svg'), 'MCP tab warning icon should render warning SVG');
    assert.equal(dom.getElementById('newWsDraftFoot'), null, 'Draft Cancel/Create buttons should live in top New Workspace card');
    assert.equal(dom.getElementById('newWsDraftBanner').contains(dom.getElementById('createWsSubmitBtn')), true, 'Create button must sit inside #newWsDraftBanner');
    assert.equal(dom.getElementById('consoleBadge'), null, 'Landing console rail button should only show Console label + red dot without error count text');
    assert.equal(dom.getElementById('oauthSummary').textContent.trim(), '0 Approved Clients');
    assert.match(html, /An AI client is requesting access to Easy MCP server\. Please confirm the details and that the verification code matches the one on your browser tab\./);
    assert.equal(dom.getElementById('releaseNotesSubtitle').textContent.trim(), 'Release Notes');
    assert.ok(
      html.indexOf('Disable Workspace Jail') < html.indexOf('Allowlisted Presets'),
      'Disable Workspace Jail must appear above Allowlisted Presets'
    );

    // Master token must NEVER use type="password" (prevents browser Save Password prompts)
    assert.equal(dom.getElementById('secMasterToken').getAttribute('type'), 'text');
    assert.equal(dom.querySelectorAll('input[type="password"]').length, 0);

    // Release notes modal keeps only Close button (no duplicate Got it button)
    const rnButtons = dom.getElementById('releaseNotesOverlay').querySelectorAll('button');
    assert.equal(rnButtons.length, 1);
    assert.equal(rnButtons[0].textContent.trim(), 'Close');

    // Tool drawer search controls sit outside #toolDrawerBody so ticks never wipe input focus
    const toolBody = dom.getElementById('toolDrawerBody');
    assert.equal(toolBody.contains(dom.getElementById('toolSearchInput')), false);
    assert.equal(toolBody.contains(dom.getElementById('toolHideLockedCb')), false);

    // Removed legacy views/modals/chrome must not exist
    assert.equal(dom.getElementById('setupView'), null);
    assert.equal(dom.getElementById('mountRootOverlay'), null);
    assert.equal(dom.getElementById('profilesDrawer'), null);
    assert.equal(dom.getElementById('securityDrawer'), null);
    assert.equal(dom.getElementById('topbarVersionBtn'), null);
    assert.equal(dom.getElementById('wsEndpointBadge'), null);
    assert.equal(dom.getElementById('tunnelUnconfiguredWarn'), null);
    assert.equal(dom.getElementById('wsRenameBtn'), null);
    assert.equal(dom.getElementById('wsDeleteBtn'), null);
    assert.equal(dom.getElementById('profilesBadge'), null);
    assert.equal(dom.getElementById('profResetBtn'), null);
    assert.equal(dom.getElementById('profileEditorMsg'), null);
    assert.equal(dom.getElementById('newProfileMsg'), null);
    assert.equal(dom.getElementById('workspaceModalOverlay'), null);
    assert.equal(dom.getElementById('savedKeysSection'), null);
    assert.equal(dom.getElementById('copyTokenBtn'), null);
    assert.equal(dom.getElementById('cfRotateTokenRow'), null);
    assert.equal(dom.getElementById('togSecCfRotate'), null);
    assert.equal(dom.getElementById('oauthApprovalWorkspaceBadge'), null);
    assert.equal(dom.getElementById('profilesScrollPrev'), null);
    assert.equal(dom.getElementById('profilesScrollNext'), null);
    assert.equal(dom.getElementById('navCallsLiveDot'), null);
    assert.equal(dom.getElementById('navSecurityWarnDot'), null);
    assert.ok(dom.getElementById('navSecurityShellWarn'), 'Security tab should have animated shell warning icon');
    assert.equal(dom.getElementById('landingWhatsNewBtn').textContent.trim(), "What's New");
    assert.match(dom.getElementById('releaseNotesTitle').textContent.trim(), /^What's New · v/);
    assert.equal(dom.querySelectorAll('.scroll-edge-blur').length, 0, 'Profiles page should use fade masks instead of blur overlays');

    // CSS polish checks: landing hover glow without shift, back icon hidden until hover, no glow on security warn icon, smooth shimmers & focus rings
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'dashboard', 'style.css'), 'utf8');
    assert.match(css, /\.topbar-back-icon\s*\{[^}]*opacity:\s*0;/);
    assert.match(css, /\.topbar-logo-btn:hover \.topbar-back-icon[^{]*\{[^}]*opacity:\s*1;/);
    assert.doesNotMatch(css, /\.landing-ws-btn:hover\s*\{[^}]*translateX/);
    assert.doesNotMatch(css, /\.landing-ws-btn:hover \.landing-ws-arrow\s*\{[^}]*translateX/);
    assert.match(css, /\.ws-nav-warn-icon\s*\{[^}]*color:\s*#facc15;/);
    assert.doesNotMatch(css, /\.ws-nav-warn-icon\s*\{[^}]*(?:box-shadow|drop-shadow)/);
    assert.match(css, /\.profile-selector-list\.fade-both,\s*\.profile-detail-content\.fade-both\s*\{[^}]*mask-image:/);
    assert.match(css, /@keyframes finishSweepStop\b/);
    assert.match(css, /tr\.row-finish-stop\s*\{/);
    assert.match(css, /@keyframes modalCardIn\b/);
    assert.match(css, /\.btn:focus-visible/);
    assert.match(css, /\.btn\.landing-new-head-btn\s*\{/);
    assert.match(css, /\.card\.landing-global-content\s*\{/);
    assert.match(css, /\.card\.profiles-pane-editor\s*\{[^}]*padding:\s*0;/);
    assert.match(css, /\.security-page-grid\s*\{/);
    assert.match(css, /\.ws-folder-primary\s*\{[^}]*opacity:\s*0;/);
    assert.match(css, /\.ws-folder-item:hover \.ws-folder-primary[^{]*\{[^}]*opacity:\s*1;/);
    assert.match(css, /\.profile-tool-grid\s*\{[^}]*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
    assert.match(css, /\.prof-discard-btn\.is-slot-hidden\s*\{[^}]*width:\s*0;/);
    assert.match(css, /\.landing-ws-list\.fade-both\s*\{[^}]*mask-image:/);
    assert.match(css, /\.landing-ws-row\.is-deleting\s*\{[^}]*translateX\(/);
    assert.match(css, /\.landing-disconnect-banner\s*\{[^}]*position:\s*fixed;/);

    // No native browser confirm() calls remain in dashboard scripts
    const jsDir = path.join(__dirname, '..', '..', 'dashboard', 'js');
    for (const sub of ['core', 'views']) {
      for (const fname of fs.readdirSync(path.join(jsDir, sub))) {
        if (!fname.endsWith('.js')) continue;
        const src = fs.readFileSync(path.join(jsDir, sub, fname), 'utf8');
        assert.doesNotMatch(src, /\bconfirm\s*\(/, `dashboard/js/${sub}/${fname} must use openConfirmModal() instead of native confirm()`);
      }
    }
  });

  it('exports audit log Markdown in descending call-id order with detached job labels', () => {
    const md = ui.formatAuditLogMarkdown([
      { id: 119, ts: '2026-12-22T09:53:00.000Z', source: 'MCP', ms: 10050, ok: true, tool: 'execute_command', summary: 'Ran Command: npm test', meta: { detached: true, jobId: 'job#1' } },
      { id: 123, ts: '2026-12-22T09:53:20.000Z', source: 'MCP', ms: 12, ok: true, tool: 'read_file', summary: 'Read app.js' },
      { id: 121, ts: '2026-12-22T09:53:10.000Z', source: 'MCP', ms: 8, ok: true, tool: 'background_job', summary: 'Checked job status for job#1' }
    ], { project: 'C:\\repo', filterMode: 'all', exportedAt: '2026-12-22T09:54:00.000Z' });
    const idx123 = md.indexOf('| #123 |');
    const idx121 = md.indexOf('| #121 |');
    const idx119 = md.indexOf('| #119 |');
    assert.ok(idx123 > 0 && idx121 > idx123 && idx119 > idx121, 'Audit rows must be ordered by id descending');
    assert.match(md, /\| #119 \|[^\n]*Ran Command: npm test · Dispatched to Job#1 \|/);
  });

  it('covers v3.0.0-alpha.4 pure UI fixes (write_file overwrite verb, timeAgo guard, aligned split diff, valid batch markup, CSS, Read-Only lock, CLI regex)', () => {
    // Bug #22: write_files distinguishes overwrite (Wrote) from create (Created) for single file
    const sCreate = ui.formatCallTableSummaryHtml({ tool: 'write_files', ok: true, meta: { files: [{ path: 'src/new.js', lines: 10, created: true }] } });
    const sOverwrite = ui.formatCallTableSummaryHtml({ tool: 'write_files', ok: true, meta: { files: [{ path: 'src/existing.js', lines: 10, created: false }] } });
    assert.match(sCreate, />Created<\/span>.*new\.js.*\+10/);
    assert.match(sOverwrite, />Wrote<\/span>.*existing\.js.*\+10/);

    // Bug #30: timeAgo never returns NaNd ago on invalid/missing dates
    assert.equal(ui.timeAgo('not-a-date'), '—');
    assert.equal(ui.timeAgo(''), '—');
    assert.equal(ui.timeAgo(null), '—');

    // Bug #27: Split diff aligns del+add hunk crossing the 250-line preview cap
    const linesBefore = Array.from({ length: 245 }, (_, i) => `same ${i}`)
      .concat(Array.from({ length: 10 }, (_, i) => `old hunk ${i}`));
    const linesAfter = Array.from({ length: 245 }, (_, i) => `same ${i}`)
      .concat(Array.from({ length: 10 }, (_, i) => `new hunk ${i}`));
    const splitHtml = ui.renderDiffBlock('Boundary Hunk', linesBefore.join('\n'), linesAfter.join('\n'));
    const cols = splitHtml.split('<div class="diff-split-col">');
    assert.equal(cols.length, 3);
    assert.match(cols[1], /class="diff-sign">-<\/span>[\s\S]*?<mark class="diff-word-del">old<\/mark> hunk 0/);
    assert.match(cols[2], /class="diff-sign">\+<\/span>[\s\S]*?<mark class="diff-word-add">new<\/mark> hunk 0/);
    assert.equal(cols[2].includes('diff-empty-slot'), false);

    // Bug #28: Failed edit_files renders attempted diff without misleading "(no changes)"
    const failedRangeHtml = ui.renderStructuredArgs('edit_files', { path: 'a.js', edits: [{ old_text: 'const x = 0;', new_text: 'const x = 1;' }] }, null, { ok: false });
    assert.match(failedRangeHtml, /Attempted Diff/);
    assert.match(failedRangeHtml, /Attempted · Not applied/);
    assert.equal(failedRangeHtml.includes('(no changes)'), false);

    // Bug #31: Batch call cell must not nest block <div> inside <button>
    const batchCell = ui.renderBatchCallCellHtml({
      id: 99,
      tool: 'batch',
      ok: false,
      meta: { totalCount: 2, okCount: 1, stepSummaries: [{ index: 1, tool: 'read_file', ok: true, meta: { path: 'a.js' } }, { index: 2, tool: 'edit_files', ok: false, error: 'boom' }] }
    }, false);
    assert.equal(/<div\b/i.test(batchCell), false, 'Batch call <button> must contain phrasing <span> elements only');
    assert.match(batchCell, /class="sum-verb ico-err"/);

    // Bug #21 & Light-Mode CSS: verify .sum-verb.ico-err and #introOverlay z-index >= 2500
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'dashboard', 'style.css'), 'utf8');
    assert.match(css, /\.sum-verb\.ico-err\s*\{[^}]*color:\s*var\(--err-text\)/);
    assert.match(css, /#introOverlay\s*\{[^}]*z-index:\s*2600/);

    // Bug #39: getReadOnlyControlState locks Read-Only ON when enforced by profile
    const roLocked = ui.getReadOnlyControlState({
      readOnly: false,
      profilesSummary: { activeProfileName: 'Review Only', activeProfileReadOnly: true }
    });
    assert.equal(roLocked.forcedOn, true);
    assert.equal(roLocked.checked, true);
    assert.equal(roLocked.disabled, true);
    assert.match(roLocked.badgeText, /Review Only/);

    // Bug #37: CLI promptPattern validation rejects invalid and ReDoS regexes
    assert.equal(ui.validateCliPromptPatternClient('^>>>\\s*$'), '^>>>\\s*$');
    assert.throws(() => ui.validateCliPromptPatternClient('[unclosed'), /Invalid prompt regex/);
    assert.throws(() => ui.validateCliPromptPatternClient('(a+)+$'), /Unsafe prompt regex/);

    // Bug #41: Expired OAuth countdown shows refreshing notice
    const pastIso = new Date(Date.now() - 5000).toISOString();
    assert.equal(ui.formatOAuthCountdown(pastIso, 0), 'Expired — refreshing…');
  });

  it('covers Diff Viewer Overhaul helpers (line gutters, intraline highlights, expandable separators, per-mode preview cap, git diff, write/delete/failed/reverted states)', () => {
    // Intraline token diff highlights changed token while escaping HTML
    const inline = ui.computeInlineDiffHtml('const val = foo(1);', 'const val = bar(1);');
    assert.equal(inline.changed, true);
    assert.match(inline.oldHtml, /<mark class="diff-word-del">foo<\/mark>/);
    assert.match(inline.newHtml, /<mark class="diff-word-add">bar<\/mark>/);
    const xssInline = ui.computeInlineDiffHtml('const s = "<a>";', 'const s = "<b>";');
    assert.equal(xssInline.oldHtml.includes('<a>'), false);
    assert.match(xssInline.newHtml, /&lt;<mark class="diff-word-add">b<\/mark>&gt;/);

    // computeLineDiff tracks old/new line numbers and emits expandable sep ops for long unchanged runs
    const oldLines = ['a0', 'x1', ...Array.from({ length: 10 }, (_, i) => `same ${i}`), 'x2', 'z0'];
    const newLines = ['a0', 'y1', ...Array.from({ length: 10 }, (_, i) => `same ${i}`), 'y2', 'z0'];
    const diff = ui.computeLineDiff(oldLines.join('\n'), newLines.join('\n'), { oldStartLine: 10, newStartLine: 20 });
    assert.equal(diff.hasLineNums, true);
    const sepOp = diff.ops.find(op => op.type === 'sep');
    assert.ok(sepOp, 'Expected expandable sep op for 10 unchanged interior lines');
    assert.equal(sepOp.hiddenCount, 4);
    assert.equal(sepOp.hiddenOps.length, 4);
    assert.equal(diff.ops[0].oldLine, 10);
    assert.equal(diff.ops[0].newLine, 20);

    const renderedSep = ui.renderDiffBlock('src/sample.js', oldLines.join('\n'), newLines.join('\n'), {
      oldStartLine: 10,
      newStartLine: 20,
      occurrences: 3,
      badges: [{ text: 'Reverted', variant: 'info' }]
    });
    assert.match(renderedSep, /diff-ln-old">10</);
    assert.match(renderedSep, /diff-ln-new">20</);
    assert.match(renderedSep, /data-diff-sep="1"/);
    assert.match(renderedSep, /×3 occurrences/);
    assert.match(renderedSep, /diff-badge-info">Reverted</);
    assert.match(renderedSep, /data-diff-wrap="1"/);
    assert.match(renderedSep, /data-copy-text=/);

    // Per-mode PREVIEW_CAP: 200-line replacement has 400 unified ops (>250) but 200 split rows (<=250)
    const old200 = Array.from({ length: 200 }, (_, i) => `before ${i}`).join('\n');
    const new200 = Array.from({ length: 200 }, (_, i) => `after ${i}`).join('\n');
    const capHtml = ui.renderDiffBlock('200-line replace', old200, new200);
    assert.match(capHtml, /data-uni-total="400"/);
    assert.match(capHtml, /data-uni-rest="150"/);
    assert.match(capHtml, /data-split-total="200"/);
    assert.match(capHtml, /data-split-rest="0"/);

    // Failed edit_files renders unapplied collapsed diff with Attempted badge and 4,000-char cap when from batch fallback
    const failedHtml = ui.renderStructuredArgs(
      'edit_files',
      { path: 'src/app.js', edits: [{ old_text: 'oldFn()', new_text: 'newFn()', oldTextTruncated: true }] },
      null,
      { ok: false }
    );
    assert.match(failedHtml, /Attempted Diff/);
    assert.match(failedHtml, /diff-block is-unapplied is-collapsed/);
    assert.match(failedHtml, /Attempted · Not applied/);
    assert.match(failedHtml, /Preview truncated at 4,000 chars per side/);

    // Reverted path badge propagates on edit_files & write_files & delete_file
    const writeOverwrite = ui.renderStructuredArgs(
      'write_files',
      { files: [{ path: 'src/cfg.json', content: '{"a":2}\n' }] },
      { files: [{ path: 'src/cfg.json', lines: 2, created: false, removedText: '{"a":1}\n', insertedText: '{"a":2}\n' }] },
      { ok: true, reverted: false, entries: [{ rel: 'src/cfg.json', reverted: true }] }
    );
    assert.match(writeOverwrite, /diff-badge-info">Overwritten</);
    assert.match(writeOverwrite, /diff-badge-info">Reverted</);
    assert.match(writeOverwrite, /<mark class="diff-word-del">1<\/mark>/);
    assert.match(writeOverwrite, /<mark class="diff-word-add">2<\/mark>/);

    const delHtml = ui.renderStructuredArgs(
      'delete_file',
      { path: 'src/old.js' },
      { path: 'src/old.js', removedText: 'console.log(1);\nconsole.log(2);', removedLines: 2 },
      { ok: true }
    );
    assert.match(delHtml, /diff-badge-err">Deleted</);
    assert.match(delHtml, /diff-ln-old">1</);
    assert.match(delHtml, /console\.log\(1\);/);

    // Git diff & git show parser turns unified patches into per-file diff blocks
    const rawGitDiff = [
      'commit abc1234',
      'Author: Dev <dev@example.com>',
      '',
      'diff --git a/src/a.js b/src/a.js',
      'index 111..222 100644',
      '--- a/src/a.js',
      '+++ b/src/a.js',
      '@@ -4,3 +4,3 @@ function greet()',
      ' const x = 1;',
      '-const msg = "hi";',
      '+const msg = "hello";',
      ' return msg;',
      'diff --git a/assets/logo.png b/assets/logo.png',
      'new file mode 100644',
      'Binary files /dev/null and b/assets/logo.png differ',
      '',
      '[note: omitted 1 protected secret file(s)]'
    ].join('\n');
    const parsedGit = ui.parseUnifiedGitDiff(rawGitDiff);
    assert.equal(parsedGit.files.length, 2);
    assert.equal(parsedGit.files[0].adds, 1);
    assert.equal(parsedGit.files[0].dels, 1);
    assert.equal(parsedGit.files[1].binary, true);
    assert.equal(parsedGit.files[1].status, 'created');
    assert.equal(parsedGit.notes.length, 1);

    const gitResultHtml = ui.renderToolResult({
      ok: true,
      tool: 'git',
      meta: { action: 'show', patch: true },
      result: rawGitDiff
    });
    assert.match(gitResultHtml, /Commit/);
    assert.match(gitResultHtml, /Diff \(2 files\)/);
    assert.match(gitResultHtml, /@@ -4 \+4 @@ function greet\(\)/);
    assert.match(gitResultHtml, /<mark class="diff-word-add">hello<\/mark>/);
    assert.match(gitResultHtml, /Binary files \/dev\/null and b\/assets\/logo\.png differ/);
    assert.match(gitResultHtml, /omitted 1 protected secret file/);
  });

  it('covers Call Detail Drawer de-bloating helpers (compact scalar grid, auto-sized textareas, result suppression, Technical details footer)', () => {
    // Static TOOL CALL DETAIL eyebrow removed from #callDrawer HTML
    const html = fs.readFileSync(path.join(__dirname, '..', '..', 'dashboard', 'index.html'), 'utf8');
    assert.doesNotMatch(html, /TOOL CALL DETAIL/);

    // textareaRowMarkup auto-sizes rows clamped to [2, 14] unless explicit rows passed
    assert.match(ui.textareaRowMarkup('one line'), /rows="2"/);
    assert.match(ui.textareaRowMarkup('a\nb\nc\nd\ne'), /rows="5"/);
    assert.match(ui.textareaRowMarkup(Array.from({ length: 30 }, (_, i) => `l${i}`).join('\n')), /rows="14"/);
    assert.match(ui.textareaRowMarkup('one line', { rows: 6 }), /rows="6"/);

    // detailMetaGrid compacts scalar params and skips empty items
    const searchArgs = ui.renderStructuredArgs('search_files', { query: 'foo', path: 'src', file_pattern: '*.js' }, { matchCount: 7 });
    assert.match(searchArgs, /class="detail-meta-grid"/);
    assert.equal(searchArgs.includes('class="detail-row"'), false);
    assert.match(searchArgs, /Query[\s\S]*foo/);
    assert.match(searchArgs, /Scope[\s\S]*src/);
    assert.match(searchArgs, /File Pattern[\s\S]*\*\.js/);
    assert.match(searchArgs, /Matches[\s\S]*7/);

    // Redundant Output suppressed for diff-backed write/edit/delete tools and step-backed batches
    assert.equal(ui.isToolResultSuppressed({ ok: true, tool: 'edit_files', result: 'Edited a.js' }), true);
    assert.equal(ui.renderToolResult({ ok: true, tool: 'edit_files', result: 'Edited a.js' }), '');
    assert.equal(ui.renderToolResult({ ok: true, tool: 'write_files', result: 'Wrote a.js (10 lines)' }), '');
    assert.equal(ui.renderToolResult({ ok: true, tool: 'delete_file', result: 'Deleted a.js' }), '');
    assert.equal(ui.renderToolResult({ ok: true, tool: 'batch', meta: { steps: [{ index: 1, tool: 'read_file' }] }, result: '=== [1/1] ===' }), '');
    // Batch without steps still falls back to Output
    assert.match(ui.renderToolResult({ ok: true, tool: 'batch', meta: {}, result: 'raw fallback' }), /raw fallback/);
    // Regular read/command tools still render Output
    assert.match(ui.renderToolResult({ ok: true, tool: 'read_file', result: '1|hello' }), /rows="2"[\s\S]*1\|hello/);

    // Technical details footer consolidates metadata, UA, raw JSON, and suppressed raw response
    const footer = ui.renderTechnicalDetailsFooter({
      source: 'MCP',
      sessionId: 'sess-abc',
      ts: '2026-12-22T12:00:00.000Z',
      ms: 14,
      ua: 'undici/6.0',
      args: '{"path":"a.js"}'
    }, { showRawJson: true, rawResponse: 'Wrote a.js (1 line)', open: false });
    assert.match(footer, /<details class="raw-json tech-details">/);
    assert.match(footer, /<summary>Technical details<\/summary>/);
    assert.match(footer, /sess-abc/);
    assert.match(footer, /undici\/6\.0/);
    assert.match(footer, /Raw JSON arguments/);
    assert.match(footer, /Raw response/);
    assert.match(footer, /Wrote a\.js \(1 line\)/);
  });

  it('covers Batch Tool Call Details Upgrade helpers (per-step outputs, fallback parsing, live merge, smart auto-open, chevrons, tokenized headers, waterfall, per-step revert)', () => {
    // parseBatchStepOutputs extracts per-step text from deterministic batch delimiters
    const rawBatchOut = [
      'batch_read: 2/2 succeeded (0 failed, 0 skipped) in 25ms',
      '',
      '=== [1/2] read_file (r1) · ok (10ms) ===',
      'File: src/a.js (2 lines)',
      '1|const a = 1;',
      '',
      '=== [2/2] search_files (s1) · ok (12ms) ===',
      'src/a.js:1: const a = 1;'
    ].join('\n');
    const parsedOut = ui.parseBatchStepOutputs(rawBatchOut);
    assert.match(parsedOut[1], /1\|const a = 1;/);
    assert.equal(parsedOut[2], 'src/a.js:1: const a = 1;');

    // mergeLiveBatchSteps combines planned calls with live progress (ok, running, pending)
    const merged = ui.mergeLiveBatchSteps(
      {
        calls: [
          { id: 'r1', tool: 'read_files', arguments: { path: 'src/a.js' } },
          { id: 's1', tool: 'search_files', arguments: { query: 'hello' } },
          { id: 'e1', tool: 'edit_files', arguments: { path: 'src/b.js', edits: [{ old_text: 'x', new_text: 'y' }] } }
        ]
      },
      [
        { index: 1, id: 'r1', tool: 'read_files', status: 'ok', running: false, ok: true, ms: 8, offsetMs: 0, meta: { path: 'src/a.js', files: [{ path: 'src/a.js' }] } },
        { index: 2, id: 's1', tool: 'search_files', status: 'running', running: true, ok: true, ms: null, offsetMs: 2 }
      ],
      3
    );
    assert.equal(merged.length, 3);
    assert.equal(merged[0].status, 'ok');
    assert.equal(merged[0].ms, 8);
    assert.equal(merged[1].status, 'running');
    assert.equal(merged[1].offsetMs, 2);
    assert.equal(merged[2].status, 'pending');
    assert.equal(merged[2].args.path, 'src/b.js');

    // getBatchStepRevertState distinguishes all, partial, and none
    const entries = [
      { rel: 'src/a.js', reverted: true },
      { rel: 'src/b.js', reverted: false }
    ];
    assert.equal(ui.getBatchStepRevertState({ tool: 'edit_files', ok: true, meta: { files: [{ path: 'src/a.js' }] } }, entries, false), 'all');
    assert.equal(ui.getBatchStepRevertState({ tool: 'edit_files', ok: true, meta: { files: [{ path: 'src/b.js' }] } }, entries, false), '');
    assert.equal(ui.getBatchStepRevertState({ tool: 'edit_files', ok: true, meta: { files: [{ path: 'src/a.js' }, { path: 'src/b.js' }] } }, entries, false), 'partial');
    assert.equal(ui.getBatchStepRevertState({ tool: 'read_files', ok: true, meta: { path: 'src/a.js', files: [{ path: 'src/a.js' }] } }, entries, true), '');

    // Smart auto-open: 3+ write steps stay collapsed while errors stay open; per-step outputs, git diffs, chevrons, tokenized summaries, waterfall, and revert badges render
    const richBatchHtml = ui.renderStructuredArgs('batch', { mode: 'parallel_reads' }, {
      mode: 'parallel_reads',
      totalCount: 5,
      okCount: 4,
      failedCount: 1,
      skippedCount: 0,
      steps: [
        {
          index: 1, id: 'r1', tool: 'read_files', ok: true, skipped: false, ms: 15, offsetMs: 0,
          args: { path: 'src/a.js' }, meta: { path: 'src/a.js', files: [{ path: 'src/a.js' }] },
          output: 'File: src/a.js (1 lines)\n1|export const ok = true;'
        },
        {
          index: 2, id: 'w1', tool: 'edit_files', ok: true, skipped: false, ms: 20, offsetMs: 15,
          args: { path: 'src/a.js' },
          meta: { files: [{ path: 'src/a.js', addedLines: 1, removedLines: 1, edits: [{ startLine: 1, endLine: 1, removedText: 'a', insertedText: 'b' }] }], addedLines: 1, removedLines: 1 },
          output: 'Edited src/a.js (1 edit applied)'
        },
        {
          index: 3, id: 'w2', tool: 'write_files', ok: true, skipped: false, ms: 10, offsetMs: 35,
          args: { files: [{ path: 'src/b.js', content: 'hi' }] },
          meta: { files: [{ path: 'src/b.js', lines: 1, created: true, removedText: '', insertedText: 'hi' }] }
        },
        {
          index: 4, id: 'w3', tool: 'delete_file', ok: true, skipped: false, ms: 5, offsetMs: 45,
          args: { path: 'src/c.js' },
          meta: { path: 'src/c.js', removedText: 'bye', removedLines: 1 }
        },
        {
          index: 5, id: 'err1', tool: 'search_files', ok: false, skipped: false, ms: 10, offsetMs: 50,
          args: { query: 'bad[' }, error: 'Invalid regex'
        }
      ]
    }, {
      ok: false,
      totalMs: 60,
      entries: [{ rel: 'src/a.js', reverted: true }]
    });

    assert.match(richBatchHtml, /batch-summary-bar/);
    assert.match(richBatchHtml, /data-batch-toggle-all="expand"/);
    assert.match(richBatchHtml, /data-batch-toggle-all="collapse"/);
    assert.match(richBatchHtml, /data-batch-filter="writes"/);
    assert.match(richBatchHtml, /data-batch-filter="errors"/);
    assert.match(richBatchHtml, /batch-step-chevron/);
    assert.match(richBatchHtml, /class="sum-verb ico-read">Read</);
    assert.match(richBatchHtml, /class="sum-add">\+1</);
    assert.match(richBatchHtml, /batch-step-rev[^>]*>reverted</);
    assert.match(richBatchHtml, /batch-step-wf-bar/);
    assert.match(richBatchHtml, /export const ok = true;/);
    // Diff-backed edit_file step must not duplicate its confirmation text as Output
    assert.equal(richBatchHtml.includes('Edited src/a.js (1 edit applied)'), false);
    // 3 write steps -> writes are NOT auto-opened, while error step #5 IS auto-opened
    assert.doesNotMatch(richBatchHtml, /data-step-index="2"[^>]*\bopen>/);
    assert.doesNotMatch(richBatchHtml, /data-step-index="3"[^>]*\bopen>/);
    assert.doesNotMatch(richBatchHtml, /data-step-index="4"[^>]*\bopen>/);
    assert.match(richBatchHtml, /data-step-index="5"[^>]*\bopen>/);
  });
});
