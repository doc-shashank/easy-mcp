'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const ui = require('../dashboard/app.js');
const { createPathGuard } = require('../server/security');
const { createSnapshotStore } = require('../server/snapshots');
const { createToolRegistry } = require('../server/tools');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForServer(baseUrl) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/`);
      if (r.ok) return r.text();
    } catch {}
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error('Timed out waiting for Easy MCP server');
}

test('dashboard UI helpers cover all 28 tools, hide empty/dot args, show filenames in call list, and handle large diffs cleanly', () => {
  const dummyGuard = createPathGuard({
    getProjectRoot: () => process.cwd(),
    isSkipJail: () => false,
    isDisableShell: () => true,
    isProtectSecrets: () => true
  });
  const dummySnaps = createSnapshotStore({ pathGuard: dummyGuard, getProjectRoot: () => process.cwd() });
  const registry = createToolRegistry({
    pathGuard: dummyGuard,
    snapshots: dummySnaps,
    getProjectRoot: () => process.cwd(),
    setProjectAsync: async () => process.cwd(),
    isReadOnly: () => false,
    isDisableShell: () => true,
    isSkipJail: () => false,
    isProtectSecrets: () => true,
    getDisabledTools: () => new Set(),
    loadPresets: () => ({}),
    nextCallId: () => 1,
    onCallStarted: () => {},
    onCallCompleted: () => {}
  });

  // All 28 consolidated tools (including batch + 4 dotnet_* tools + 2 CLI sandbox tools) must have an explicit icon + category mapping
  assert.equal(registry.TOOLS.length, 28);
  for (const t of registry.TOOLS) {
    assert.ok(ui.TOOL_ICONS[t.name], `Missing TOOL_ICONS entry for ${t.name}`);
    assert.ok(ui.TOOL_ICON_CAT[t.name], `Missing TOOL_ICON_CAT entry for ${t.name}`);
    assert.match(ui.toolIconSvg(t.name), /<svg /);
  }

  // CLI Sandbox UI summaries, structured args, and result rendering
  const sAvailPaths = ui.formatCallTableSummaryHtml({
    tool: 'available_paths',
    ok: true,
    meta: { count: 2 }
  });
  assert.match(sAvailPaths, /sum-verb ico-cli">Listed CLI paths<\/span>.*\(2\)/);
  const sExecRepl = ui.formatCallTableSummaryHtml({
    tool: 'execute',
    ok: true,
    args: JSON.stringify({ identifier: 'myrepl', command: 'get x' }),
    meta: { identifier: 'myrepl', mode: 'repl' }
  });
  assert.match(sExecRepl, /sum-verb ico-cli">CLI myrepl<\/span>.*\[REPL\]: get x/);
  const execArgsHtml = ui.renderStructuredArgs('execute', { identifier: 'myrepl', command: 'get x' }, { identifier: 'myrepl', mode: 'repl', pid: 4321, promoted: true });
  assert.match(execArgsHtml, /myrepl/);
  assert.match(execArgsHtml, /repl \(auto-promoted\)/);
  assert.match(execArgsHtml, /4321/);
  const execResultHtml = ui.renderToolResult({ tool: 'execute', ok: true, meta: { mode: 'oneshot', exitCode: 0 }, result: 'Exit code: 0\n\nhello cli' });
  assert.match(execResultHtml, /Exit 0/);
  assert.match(execResultHtml, /hello cli/);
  const availResultHtml = ui.renderToolResult({ tool: 'available_paths', ok: true, meta: { count: 1 }, result: 'Active profile: CLI Sandbox' });
  assert.match(availResultHtml, /Available CLI Paths/);

  // C# / .NET UI summaries, structured args, and result rendering
  const sDotnetBuild = ui.formatCallTableSummaryHtml({
    tool: 'dotnet_build',
    ok: true,
    meta: { target: 'src/App.csproj', configuration: 'Release' }
  });
  assert.match(sDotnetBuild, /sum-verb ico-csharp">dotnet build<\/span>.*App\.csproj · Release/);
  const dotnetBuildArgs = ui.renderStructuredArgs('dotnet_build', { target: 'src/App.csproj', configuration: 'Release', no_restore: true }, { target: 'src/App.csproj', configuration: 'Release' });
  assert.match(dotnetBuildArgs, /src\/App\.csproj/);
  assert.match(dotnetBuildArgs, /Release/);
  const dotnetResultHtml = ui.renderToolResult({ tool: 'dotnet_test', ok: true, meta: { exitCode: 0 }, result: 'Exit code: 0\n\nPassed! - Failed: 0, Passed: 4' });
  assert.match(dotnetResultHtml, /Exit 0/);
  assert.match(dotnetResultHtml, /Passed: 4/);

  // Dashboard HTML housekeeping & Profiles left-drawer smoke check
  const html = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'index.html'), 'utf8');
  assert.equal((html.match(/id="cfProtoAuto"/g) || []).length, 1, 'cfProtoAuto ID must be unique in dashboard/index.html');
  assert.equal((html.match(/id="cfProtoHttp2"/g) || []).length, 1, 'cfProtoHttp2 ID must be unique in dashboard/index.html');
  assert.match(html, /class="fab-stack-left"/);
  assert.match(html, /id="profilesFab"/);
  assert.match(html, /id="profilesBadge"/);
  assert.match(html, /id="profilesDrawerOverlay"/);
  assert.match(html, /id="profilesDrawer"/);
  assert.match(html, /id="profileDetailDrawer"/);
  assert.match(html, /onclick="openNewProfilePanel\(\)"/);
  assert.match(html, /id="newProfileNameInput"[^>]*maxlength="30"/);
  assert.doesNotMatch(html, /id="stTools">20</, '#stTools must not hardcode stale 20');
  assert.match(html, /id="stTools">—</, '#stTools should use dynamic placeholder before first tick');

  // v2.6.0-beta.2 UI regression guards: profile pills, right-side detail panel, tool drawer/hover card pills & locked switches
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'app.js'), 'utf8');
  assert.doesNotMatch(appJs, /Hidden from AI/i, 'Hidden from AI label must be replaced with Hidden');
  assert.doesNotMatch(appJs, /Blocked by Profile/i, 'Blocked by Profile label must be replaced with Profile Blocked');
  assert.match(appJs, />Profile Blocked<\/span>/);
  assert.match(appJs, />Hidden<\/span>/);
  const renderToolListSrc = appJs.slice(appJs.indexOf('function renderToolList('), appJs.indexOf('function showToolHoverCard('));
  assert.doesNotMatch(renderToolListSrc, /<span class="pill info">' \+ esc\(t\.name\)/, 'Tool panel rows must not display canonical tool name pills');
  const hoverCardSrc = appJs.slice(appJs.indexOf('function showToolHoverCard('), appJs.indexOf('function hideToolHoverCard('));
  assert.match(hoverCardSrc, /<span class="pill info">' \+ esc\(t\.name\)/, 'Hover description card must retain canonical tool name pill');
  assert.doesNotMatch(hoverCardSrc, />Write<\/span>/, 'Hover description card must not display redundant Write pill');
  assert.doesNotMatch(hoverCardSrc, />Shell<\/span>/, 'Hover description card must not display redundant Shell pill');
  assert.doesNotMatch(hoverCardSrc, /esc\(t\.category/, 'Hover description card must not display redundant category pill');
  assert.equal(ui.isToolLockedOff({ name: 'dotnet_build', profileBlocked: true, policyHidden: false, hidden: true, disabled: false }), true);
  assert.equal(ui.isToolLockedOff({ name: 'set_project', profileBlocked: false, policyHidden: true, hidden: true, disabled: false }), true);
  assert.equal(ui.isToolLockedOff({ name: 'read_file', profileBlocked: false, policyHidden: false, hidden: true, disabled: true }), false);
  assert.equal(ui.isToolLockedOff({ name: 'read_file', profileBlocked: false, policyHidden: false, hidden: false, disabled: false }), false);
  const renderProfilesSrc = appJs.slice(appJs.indexOf('function renderProfilesDrawer('), appJs.indexOf('function loadProfileIntoEditor('));
  assert.doesNotMatch(renderProfilesSrc, /profileKindLabel\(/, 'Profile cards and active banner must not render kind pills');
  assert.doesNotMatch(renderProfilesSrc, /Inherits Dashboard|Writes Allowed|Shell OFF/, 'Profile cards and active banner must not render policy pills');
  assert.ok(renderProfilesSrc.indexOf('>Built-in<') < renderProfilesSrc.indexOf('>Active<'), 'BUILT-IN pill must appear before ACTIVE pill');

  // Batch multi-line cell rendering: each sub-tool on its own line, shimmer restricted strictly to the "Batch" header line
  const liveBatchCell = ui.renderBatchCallCellHtml({
    tool: 'batch',
    totalSteps: 3,
    liveSteps: [
      { index: 1, tool: 'read_file', ok: true, meta: { path: 'src/a.js', startLine: 1, endLine: 10, ranged: true } }
    ]
  }, true, 'batch tip');
  assert.match(liveBatchCell, /class="call-batch-head is-live-shimmer"/);
  assert.match(liveBatchCell, /1\/3 done/);
  assert.match(liveBatchCell, /class="call-batch-subline"/);
  assert.match(liveBatchCell, /sum-verb ico-read">Read<\/span>.*a\.js/);
  assert.doesNotMatch(liveBatchCell, /call-batch-subline[^"]*is-live-shimmer/);
  const doneBatchCell = ui.renderBatchCallCellHtml({
    tool: 'batch',
    ok: true,
    meta: {
      totalCount: 2,
      addedLines: 4,
      removedLines: 1,
      stepSummaries: [
        { index: 1, tool: 'read_file', ok: true, meta: { path: 'src/a.js' } },
        { index: 2, tool: 'edit_file', ok: true, meta: { path: 'src/b.js', addedLines: 4, removedLines: 1 } }
      ]
    }
  }, false, 'batch done');
  assert.doesNotMatch(doneBatchCell, /is-live-shimmer/);
  assert.equal((doneBatchCell.match(/class="call-batch-subline"/g) || []).length, 2);
  assert.match(doneBatchCell, /sum-verb ico-workflow">Batch<\/span>.*2 calls/);
  assert.match(doneBatchCell, /sum-verb ico-write">Edited<\/span>.*b\.js/);

  // Phase B frontend regression guards in dashboard/app.js
  const refreshFn = appJs.slice(appJs.indexOf('async function refreshProfilesMetaFromApi'), appJs.indexOf('function profileKindLabel'));
  assert.match(refreshFn, /if \(sub && !cliToolFormOpen\)/, 'refreshProfilesMetaFromApi must not wipe open CLI form');
  const syncFn = appJs.slice(appJs.indexOf('function syncDraftFromEditorInputs'), appJs.indexOf('async function browseProfileDotnetPath'));
  assert.match(syncFn, /if \(cliToolFormOpen\) syncCliToolDraftFromInputs\(\)/, 'syncDraftFromEditorInputs must preserve open CLI form inputs');
  const browseDotnetFn = appJs.slice(appJs.indexOf('async function browseProfileDotnetPath'), appJs.indexOf('async function activateProfileById'));
  assert.match(browseDotnetFn, /d\.status === 'cancelled'/, 'browseProfileDotnetPath must ignore cancelled picker silently');
  assert.match(browseDotnetFn, /d\.status === 'busy'/, 'browseProfileDotnetPath must handle busy picker status');
  assert.match(browseDotnetFn, /d\.status === 'timeout'/, 'browseProfileDotnetPath must handle timeout picker status');
  const delBlock = appJs.slice(appJs.indexOf('const cliDelBtn ='), appJs.indexOf('const cliCancelBtn ='));
  assert.match(delBlock, /cliToolEditIndex--/, 'cliDelBtn must decrement cliToolEditIndex when deleting earlier entry');
  assert.match(delBlock, /syncCliToolDraftFromInputs\(\)/, 'cliDelBtn must sync open CLI form before re-rendering');

  // batch summary, structured step accordion with inline diffs, and writes filter
  const sBatch = ui.formatCallTableSummaryHtml({
    tool: 'batch',
    ok: true,
    meta: { totalCount: 3, tools: ['read_file', 'edit_file', 'write_file'], addedLines: 5, removedLines: 2, hasWrites: true }
  });
  assert.match(sBatch, /sum-verb ico-workflow">Batch<\/span>.*3 calls: read_file, edit_file, write_file.*sum-add">\+5<\/span>.*sum-del">-2<\/span>/);
  const batchDetail = ui.renderStructuredArgs('batch', { mode: 'parallel_reads', calls: [] }, {
    mode: 'parallel_reads',
    stopOnError: true,
    totalCount: 2,
    okCount: 2,
    failedCount: 0,
    skippedCount: 0,
    steps: [
      {
        index: 1, id: 'e1', tool: 'edit_file', ok: true, skipped: false, ms: 4,
        summary: 'Edited a.js +1 -1',
        args: { path: 'src/a.js' },
        meta: { path: 'src/a.js', edits: [{ startLine: 1, endLine: 1, removedText: 'old', insertedText: 'new' }] }
      },
      {
        index: 2, id: 'w1', tool: 'write_file', ok: true, skipped: false, ms: 3,
        summary: 'Created b.js +2',
        args: { path: 'src/b.js', content: 'line1\nline2' },
        meta: { path: 'src/b.js', lines: 2 }
      }
    ]
  });
  assert.match(batchDetail, /batch-step-card/);
  assert.match(batchDetail, /src\/a\.js/);
  assert.match(batchDetail, /src\/b\.js/);
  assert.match(batchDetail, /diff-block/);

  // edit_files summary & diff rendering
  const sEditFiles = ui.formatCallTableSummaryHtml({
    tool: 'edit_files',
    ok: true,
    meta: { files: [{ path: 'src/a.js' }, { path: 'src/b.js' }], addedLines: 4, removedLines: 2 }
  });
  assert.match(sEditFiles, /sum-verb ico-write">Edited<\/span>.*2 files: a\.js, b\.js.*sum-add">\+4<\/span>.*sum-del">-2<\/span>/);
  const editFilesDetail = ui.renderStructuredArgs('edit_files', { edits: [] }, {
    files: [
      { path: 'src/a.js', edits: [{ startLine: 1, endLine: 2, removedText: 'oldA', insertedText: 'newA' }] },
      { path: 'src/b.js', edits: [{ startLine: 3, endLine: 4, removedText: 'oldB', insertedText: 'newB' }] }
    ]
  });
  assert.match(editFilesDetail, /src\/a\.js/);
  assert.match(editFilesDetail, /src\/b\.js/);
  assert.match(editFilesDetail, /diff-block/);

  // Empty & trivial "." argument variations hide Raw JSON arguments
  assert.equal(ui.shouldShowRawJsonArgs('git', { action: 'status' }, '{"action":"status"}'), false);
  assert.equal(ui.shouldShowRawJsonArgs('project_summary', {}, '{}'), false);
  assert.equal(ui.shouldShowRawJsonArgs('background_job', { action: 'list' }, '{"action":"list"}'), false);
  assert.equal(ui.shouldShowRawJsonArgs('git', { action: 'branches' }, '{"action":"branches"}'), false);
  assert.equal(ui.shouldShowRawJsonArgs('list_directory', { path: '.' }, '{"path":"."}'), false);
  assert.equal(ui.shouldShowRawJsonArgs('list_directory', { path: './', depth: 1 }, '{"path":"./","depth":1}'), false);
  assert.equal(ui.shouldShowRawJsonArgs('get_file_info', { path: '.' }, '{"path":"."}'), false);
  assert.equal(ui.shouldShowRawJsonArgs('git', { action: 'diff', path: '.' }, '{"action":"diff","path":"."}'), false);
  assert.equal(ui.shouldShowRawJsonArgs('git', { action: 'log', path: '.' }, '{"action":"log","path":"."}'), false);
  assert.equal(ui.shouldShowRawJsonArgs('git', { action: 'show' }, '{"action":"show"}'), false);

  // Meaningful parameters retain Raw JSON arguments
  assert.equal(ui.shouldShowRawJsonArgs('list_directory', { path: 'src', depth: 2 }, '{"path":"src","depth":2}'), true);
  assert.equal(ui.shouldShowRawJsonArgs('git', { action: 'diff', path: '.', staged: true }, '{"action":"diff","path":".","staged":true}'), true);
  assert.equal(ui.shouldShowRawJsonArgs('git', { action: 'log', limit: 10 }, '{"action":"log","limit":10}'), true);
  assert.equal(ui.shouldShowRawJsonArgs('git', { action: 'show', ref: 'HEAD', patch: true }, '{"action":"show","ref":"HEAD","patch":true}'), true);
  assert.equal(ui.shouldShowRawJsonArgs('read_file', { path: 'app.js' }, '{"path":"app.js"}'), true);

  // Pure insert / pure delete diff has no phantom blank lines
  const insDiff = ui.computeLineDiff('', 'line 1\nline 2');
  assert.equal(insDiff.adds, 2);
  assert.equal(insDiff.dels, 0);

  const delDiff = ui.computeLineDiff('line 1\nline 2', '');
  assert.equal(delDiff.adds, 0);
  assert.equal(delDiff.dels, 2);

  // Large 500-line diff renders expand button + truncation notice safely
  const bigOld = Array.from({ length: 500 }, (_, i) => `old line ${i}`).join('\n');
  const bigNew = Array.from({ length: 500 }, (_, i) => `new line ${i}`).join('\n');
  const bigHtml = ui.renderDiffBlock('Big Edit', bigOld, bigNew, { removedTruncated: true, insertedTruncated: true });
  assert.match(bigHtml, /diff-lines-rest/);
  assert.match(bigHtml, /diff-split/);
  assert.match(bigHtml, /data-diff-mode="1"/);
  assert.match(bigHtml, /Show all \d+ lines/);
  assert.match(bigHtml, /Preview truncated at 16,000 chars/);

  // Tool call list filter helper
  const sampleCalls = [
    { id: 1, tool: 'read_file', ok: true, summary: 'Read app.js' },
    { id: 2, tool: 'edit_file', ok: true, summary: 'Edited tools.js +3' },
    { id: 3, tool: 'execute_command', ok: false, error: 'Exit code: 1' },
    { id: 4, tool: 'batch', ok: true, summary: 'Batch (2 calls: read_file, edit_file)', meta: { hasWrites: true } },
    { id: 5, tool: 'batch', ok: true, summary: 'Batch (2 calls: read_file, list_directory)', meta: { hasWrites: false } }
  ];
  assert.equal(ui.filterRecentCalls(sampleCalls, 'all', '').length, 5);
  assert.equal(ui.filterRecentCalls(sampleCalls, 'writes', '').length, 2);
  assert.equal(ui.filterRecentCalls(sampleCalls, 'errors', '').length, 1);
  assert.equal(ui.filterRecentCalls(sampleCalls, 'all', 'tools.js').length, 1);

  // Sidepanel time formatting
  assert.match(ui.formatCallTime('2026-11-26T20:56:50.796Z'), /ago\)$/);

  // Tool result renderers
  assert.equal(ui.renderToolResult({ ok: false, tool: 'execute_command', result: 'should hide' }), '');
  const cmdRes = ui.renderToolResult({
    ok: true,
    tool: 'execute_command',
    meta: { exitCode: 0 },
    result: 'Exit code: 0\n\nhello output'
  });
  assert.match(cmdRes, /Exit 0/);
  assert.match(cmdRes, /<textarea[^>]*>hello output<\/textarea>/);

  const findRes = ui.renderToolResult({
    ok: true,
    tool: 'find_files',
    meta: { matches: ['a.js', 'src/b.js'], truncated: false },
    result: '2 match(es):\na.js\nsrc/b.js'
  });
  assert.match(findRes, /Matched Files \(2\)/);
  assert.match(findRes, /<textarea[^>]*>a\.js\nsrc\/b\.js<\/textarea>/);

  const infoRes = ui.renderToolResult({
    ok: true,
    tool: 'get_file_info',
    result: JSON.stringify({ path: 'a.js', type: 'file', size: 2048, modified: '2026-11-26T20:00:00.000Z', created: '2026-11-26T19:00:00.000Z' })
  });
  assert.match(infoRes, /2\.0 KB \(2,048 bytes\)/);

  // Per-tool colored summary strings across tools (showing filename only, not full path)
  const sRead = ui.formatCallTableSummaryHtml({ tool: 'read_file', ok: true, meta: { path: 'src/nested/a.js', startLine: 1, endLine: 4, ranged: true } });
  assert.match(sRead, /sum-verb ico-read">Read<\/span>.*<span class="sum-rest">a\.js<\/span> <span class="sum-range">#1 - #4<\/span>/);
  assert.doesNotMatch(sRead, /src\/nested/);
  const sReadFiles = ui.formatCallTableSummaryHtml({
    tool: 'read_files', ok: true,
    meta: { files: [{ path: 'dir/a.js', startLine: 1, endLine: 4, ranged: true }, { path: 'dir/b.js', startLine: 1, endLine: 10, ranged: false }] }
  });
  assert.match(sReadFiles, /sum-verb ico-read">Read 2 files<\/span>/);
  assert.match(sReadFiles, /a\.js.*sum-range">#1 - #4<\/span>/);
  assert.doesNotMatch(sReadFiles, /#1 - #10/);
  assert.doesNotMatch(sReadFiles, /dir\//);

  const sEdit = ui.formatCallTableSummaryHtml({ tool: 'edit_file', ok: true, meta: { path: 'server/tools.js', addedLines: 5, removedLines: 0 } });
  assert.match(sEdit, /sum-verb ico-write">Edited<\/span>.*tools\.js.*<span class="sum-add">\+5<\/span>/);
  assert.doesNotMatch(sEdit, /server\//);
  assert.doesNotMatch(sEdit, /sum-del/);
  const sEditBoth = ui.formatCallTableSummaryHtml({ tool: 'edit_file', ok: true, meta: { path: 'a.js', addedLines: 2, removedLines: 3 } });
  assert.match(sEditBoth, /<span class="sum-add">\+2<\/span><span class="sum-del">-3<\/span>|<span class="sum-add">\+2<\/span> <span class="sum-del">-3<\/span>/);

  // Tool detail still retains full relative path
  const editDetail = ui.renderStructuredArgs('edit_file', { path: 'server/tools.js', old_text: 'a', new_text: 'b' }, { path: 'server/tools.js' });
  assert.match(editDetail, /server\/tools\.js/);

  // textareaRowMarkup respects custom rows option
  const cmdDetail = ui.renderStructuredArgs('execute_command', { command: 'echo hi' }, {});
  assert.match(cmdDetail, /rows="2"/);

  assert.match(ui.formatCallTableSummaryHtml({ tool: 'write_file', ok: true, meta: { path: 'deep/path/n.js', lines: 12 } }), /sum-verb ico-write">Created<\/span>.*> n\.js<.*sum-add">\+12<\/span>/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'write_files', ok: true, meta: { files: [{ path: 'dir/one.js' }] } }), /Written<\/span>.*to one\.js/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'write_files', ok: true, meta: { files: [{ path: 'x/a.js' }, { path: 'y/b.js' }] } }), /Written<\/span>.*to 2 files: a\.js, b\.js/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'move_file', ok: true, meta: { from: 'a/x.js', to: 'a/y.js', renamed: true } }), /Renamed<\/span>.*x\.js to y\.js/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'move_file', ok: true, meta: { from: 'a/x.js', to: 'b/x.js', renamed: false } }), /Moved<\/span>.*x\.js from a to b/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'git', ok: true, meta: { action: 'log' } }), /Checked Git log<\/span>.*for last 20 entries/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'git', ok: true, meta: { action: 'show', commitCount: 3 } }), /Checked recent git commits<\/span>.* : 3 entries/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'background_job', ok: true, meta: { action: 'list', count: 0 } }), /Listed jobs<\/span>.* : found none/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'background_job', ok: true, meta: { action: 'list', count: 2 } }), /Listed jobs<\/span>.* : found 2 jobs/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'search_files', ok: true, meta: { query: 'foo', path: '.', matchCount: 4 } }), /Searched<\/span>.*&quot;foo&quot; \(4 matches\)/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'fetch_url', ok: true, meta: { url: 'https://example.com/docs' } }), /Browsed<\/span>.*example\.com\/docs/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'background_job', ok: true, meta: { action: 'status', id: 'job#1' } }), /Checked job status<\/span>.*for job#1/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'background_job', ok: false, error: 'Unknown job: job#9' }), /sum-del">Unknown job: job#9<\/span>/);

  // Client-side preset parser matches server tokenization & rejects shell metacharacters
  assert.deepEqual(ui.parsePresetCommand('npm run "build:all"'), ['npm', 'run', 'build:all']);
  assert.deepEqual(ui.parsePresetCommand('node C:\\proj\\app.js'), ['node', 'C:\\proj\\app.js']);
  assert.throws(() => ui.parsePresetCommand('npm test && rm -rf /'), /Shell operators/);
  assert.throws(() => ui.parsePresetCommand('echo $(whoami)'), /Command substitution/);
});

test('live server records tool results in /api/call-details, omits bloat in /api/dashboard, and enriches jobs', async (t) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-ui-home-'));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-ui-work-'));

  const bigInitial = Array.from({ length: 450 }, (_, i) => `const line_${i} = "padding_value_${i}_abcdef";`).join('\n');
  const bigUpdated = Array.from({ length: 450 }, (_, i) => `const updated_${i} = "new_padding_value_${i}_ghijkl";`).join('\n');
  fs.writeFileSync(path.join(workDir, 'big.js'), bigInitial + '\n');
  fs.writeFileSync(path.join(workDir, 'sample.txt'), 'hello ui\n');

  const port = await getFreePort();
  const masterToken = 'test_ui_master_token_123456';
  const serverEntry = path.resolve(__dirname, '..', 'server', 'index.js');
  const child = spawn(process.execPath, [serverEntry, workDir, '--port', String(port), '--no-tunnel', '--enable-shell'], {
    env: {
      ...process.env,
      EASY_MCP_HOME: homeDir,
      EASY_MCP_PORT: String(port),
      EASY_MCP_TOKEN: masterToken,
      EASY_MCP_TOKEN_EXPLICIT: '1',
      EASY_MCP_TUNNEL: 'none'
    },
    stdio: 'ignore'
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1500);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
        try { child.kill(); } catch { clearTimeout(timer); resolve(); }
      });
    }
    try { fs.rmSync(homeDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const html = await waitForServer(baseUrl);
  const adminSecret = html.match(/<meta name="easy-mcp-admin" content="([^"]+)">/)?.[1];
  assert.ok(adminSecret);

  // Confirm new HTML table headers, card order (jobs below sessions), warning banners, presets drawer, & sidepanel header markup
  assert.match(html, /TOOL CALL DETAIL/);
  assert.match(html, /id="callDrawerHeaderMeta"/);
  assert.match(html, /id="shellWarn"/);
  assert.match(html, /id="secretsWarn"/);
  assert.match(html, /id="presetsSummary"/);
  assert.match(html, /id="presetsDrawer"/);
  assert.match(html, /class="telemetry-col telemetry-clickable"[^>]*id="callsCell"/);
  assert.match(html, /class="telemetry-col telemetry-clickable"[^>]*id="sessionsCell"/);
  assert.ok(html.indexOf('id="sessionsCard"') < html.indexOf('id="jobsCard"'), 'jobsCard must be below sessionsCard');
  assert.match(html, /<thead><tr><th>#<\/th><th>Tools Called<\/th><\/tr><\/thead>/);
  assert.doesNotMatch(html, /<thead><tr><th>#<\/th><th>Time<\/th><th>Source<\/th><th>Duration<\/th><th>Details<\/th><\/tr><\/thead>/);
  assert.match(html, /<thead><tr><th>Job<\/th><th>Command<\/th><th>Status<\/th><th>Started<\/th><th>Action<\/th><\/tr><\/thead>/);

  const cssRes = await fetch(`${baseUrl}/dashboard/style.css`);
  assert.equal(cssRes.status, 200);
  const css = await cssRes.text();
  assert.match(css, /resize:\s*none/);
  assert.match(css, /table\.is-empty\s+thead\s*\{\s*display:\s*none;/);
  assert.match(css, /--ico-read:\s*#7dd3fc/);
  assert.match(css, /--ico-git:\s*#c4b5fd/);
  assert.match(css, /--ico-web:\s*#f5f0eb/);
  assert.match(css, /tr\.row-live\s*\{[\s\S]*?animation:\s*liveSweep/);
  assert.match(css, /\.call-batch-head\.is-live-shimmer\s*\{[\s\S]*?animation:\s*liveSweep/);
  assert.match(css, /@keyframes callRowFadeIn/);
  assert.match(css, /tr\.call-row-enter\s*\{[\s\S]*?animation:\s*callRowFadeIn/);
  assert.match(css, /@keyframes liveSweep\s*\{\s*0%\s*\{\s*background-position:\s*-100% 0;?\s*\}\s*100%\s*\{\s*background-position:\s*200% 0;?\s*\}/);
  assert.doesNotMatch(css, /tr\.call-live::after/);
  assert.doesNotMatch(css, /clip-path:\s*inset\(0\)/);
  assert.doesNotMatch(css, /tr\.call-live td\s*\{/);

  const appJsRes = await fetch(`${baseUrl}/dashboard/app.js`);
  assert.equal(appJsRes.status, 200);
  const appJs = await appJsRes.text();
  assert.match(appJs, /data-live-call-id/);
  assert.match(appJs, /data-live-elapsed/);
  assert.match(appJs, /data-live-start-ms/);
  assert.match(appJs, /data-job-row-id/);
  assert.match(appJs, /row-live/);
  assert.match(appJs, /function tickLiveTimes\(/);
  assert.match(appJs, /data-time-ago/);
  assert.match(appJs, /oauthPopTimer/);
  assert.match(appJs, /function openLiveCall\(/);
  assert.match(appJs, /let activeDrawerPoll = null/);
  assert.doesNotMatch(appJs, /live:' \+ activeCalls\.map\(c => c\.id \+ ':' \+ c\.elapsedMs\)/);

  const callToolHttp = async (name, args = {}) => {
    const r = await fetch(`${baseUrl}/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${masterToken}` },
      body: JSON.stringify({ name, arguments: args })
    });
    return r.json();
  };

  await callToolHttp('execute_command', { command: 'echo cmd_output_marker' });
  await callToolHttp('project_summary', {});
  await callToolHttp('list_directory', { path: '.' });
  await callToolHttp('find_files', { pattern: '*.txt' });
  await callToolHttp('get_file_info', { path: 'sample.txt' });
  await callToolHttp('background_job', { action: 'stop', id: 'missing-job' });
  await callToolHttp('edit_file', { path: 'big.js', old_text: bigInitial, new_text: bigUpdated });
  await callToolHttp('batch', {
    calls: [
      { id: 'read1', tool: 'read_file', arguments: { path: 'sample.txt' } },
      { id: 'edit1', tool: 'edit_file', arguments: { path: 'sample.txt', old_text: 'hello ui', new_text: 'hello batch ui' } }
    ]
  });
  await callToolHttp('background_job', { action: 'start', command: `"${process.execPath}" -e "setTimeout(()=>{}, 1500)"` });
  await callToolHttp('background_job', { action: 'stop', id: 'job#1' });

  const dashRes = await fetch(`${baseUrl}/api/dashboard`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret }
  });
  assert.equal(dashRes.status, 200);
  const dash = await dashRes.json();

  // Dashboard poll must NOT include full result strings, and jobs must include pid/exitCode with job#N ids
  for (const rc of dash.recentCalls) {
    assert.equal(rc.resultFull, undefined);
  }
  assert.equal(dash.jobs.length, 1);
  assert.equal(dash.jobs[0].id, 'job#1');
  assert.ok('pid' in dash.jobs[0]);
  assert.ok('exitCode' in dash.jobs[0]);
  assert.ok('finishedAt' in dash.jobs[0]);

  const byTool = new Map(dash.recentCalls.map(c => [`${c.tool}:${c.ok}`, c]));
  for (const toolName of ['execute_command', 'project_summary', 'list_directory', 'find_files', 'get_file_info', 'batch']) {
    const rec = byTool.get(`${toolName}:true`);
    assert.ok(rec, `Missing recentCall for ${toolName}`);
    if (toolName === 'batch') {
      assert.equal(rec.meta.steps, undefined, '/api/dashboard must omit heavy batch meta.steps');
      assert.equal(Array.isArray(rec.meta.stepSummaries), true, '/api/dashboard must expose lightweight batch stepSummaries');
      assert.equal(rec.meta.stepSummaries.length, 2);
      assert.equal(rec.meta.stepSummaries[0].tool, 'read_file');
      assert.equal(rec.meta.stepSummaries[1].tool, 'edit_file');
      assert.equal(rec.canRevert, true, 'batch with write sub-call must expose canRevert');
    }
    const detRes = await fetch(`${baseUrl}/api/call-details?id=${rec.id}`, {
      headers: { 'X-Easy-Mcp-Admin': adminSecret }
    });
    assert.equal(detRes.status, 200);
    const det = await detRes.json();
    assert.ok(det.result && det.result.length > 0, `Expected result stored for ${toolName}`);
    if (toolName === 'batch') {
      assert.equal(Array.isArray(det.meta.steps), true, '/api/call-details must include batch meta.steps');
      assert.equal(det.meta.steps.length, 2);
      assert.equal(det.canRevert, true);
    }
  }

  const errRec = byTool.get('background_job:false');
  assert.ok(errRec);
  const errDet = await (await fetch(`${baseUrl}/api/call-details?id=${errRec.id}`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret }
  })).json();
  assert.equal(errDet.ok, false);
  assert.match(errDet.error, /Unknown job: missing-job/);

  const bigEditRec = byTool.get('edit_file:true');
  assert.ok(bigEditRec);
  const bigEditDet = await (await fetch(`${baseUrl}/api/call-details?id=${bigEditRec.id}`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret }
  })).json();
  assert.equal(bigEditDet.running, false);
  assert.equal(bigEditDet.meta.edits[0].removedTruncated, true);
  assert.equal(bigEditDet.meta.edits[0].insertedTruncated, true);

  // Live streaming output in /api/call-details while execute_command is running
  const slowCmdPromise = callToolHttp('execute_command', {
    command: `"${process.execPath}" -e "console.log('LIVE_CHUNK_1'); setTimeout(() => { console.log('LIVE_CHUNK_2'); }, 450);"`
  });
  let liveCallId = null;
  let seenChunk1 = false;
  const liveDeadline = Date.now() + 5000;
  while (Date.now() < liveDeadline) {
    const dLive = await (await fetch(`${baseUrl}/api/dashboard`, {
      headers: { 'X-Easy-Mcp-Admin': adminSecret }
    })).json();
    const match = (dLive.inFlightCalls || []).find(c => c.tool === 'execute_command');
    if (match) {
      liveCallId = match.id;
      const liveDetRes = await fetch(`${baseUrl}/api/call-details?id=${liveCallId}`, {
        headers: { 'X-Easy-Mcp-Admin': adminSecret }
      });
      if (liveDetRes.status === 200) {
        const liveDet = await liveDetRes.json();
        if (liveDet.running === true && String(liveDet.output || '').includes('LIVE_CHUNK_1')) {
          seenChunk1 = true;
          assert.equal(typeof liveDet.elapsedMs, 'number');
          break;
        }
      }
    }
    await new Promise(r => setTimeout(r, 60));
  }
  const slowCmdRes = await slowCmdPromise;
  assert.equal(slowCmdRes.success, true);
  assert.ok(liveCallId !== null, 'Expected live in-flight execute_command call in /api/dashboard');
  assert.equal(seenChunk1, true, 'Expected /api/call-details to stream LIVE_CHUNK_1 while running');

  const doneDet = await (await fetch(`${baseUrl}/api/call-details?id=${liveCallId}`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret }
  })).json();
  assert.equal(doneDet.running, false);
  assert.equal(doneDet.ok, true);
  assert.match(doneDet.result, /LIVE_CHUNK_2/);

  // Live in-flight batch reports completed sub-steps incrementally in /api/dashboard
  const slowBatchPromise = callToolHttp('batch', {
    mode: 'sequential',
    calls: [
      { id: 'r1', tool: 'read_file', arguments: { path: 'sample.txt' } },
      { id: 's1', tool: 'execute_command', arguments: { command: `"${process.execPath}" -e "setTimeout(() => console.log('BATCH_STEP_2'), 450)"` } }
    ]
  });
  let seenPartialLiveSteps = false;
  const batchLiveDeadline = Date.now() + 5000;
  while (Date.now() < batchLiveDeadline) {
    const dBatchLive = await (await fetch(`${baseUrl}/api/dashboard`, {
      headers: { 'X-Easy-Mcp-Admin': adminSecret }
    })).json();
    const bLive = (dBatchLive.inFlightCalls || []).find(c => c.tool === 'batch');
    if (bLive && bLive.totalSteps === 2 && Array.isArray(bLive.liveSteps) && bLive.liveSteps.length >= 1) {
      assert.equal(bLive.liveSteps[0].tool, 'read_file');
      seenPartialLiveSteps = true;
      break;
    }
    await new Promise(r => setTimeout(r, 50));
  }
  const slowBatchRes = await slowBatchPromise;
  assert.equal(slowBatchRes.success, true);
  assert.equal(seenPartialLiveSteps, true, 'Expected live batch call to report incremental liveSteps while running');

  // Hidden / profile-blocked tools report policyHidden/profileBlocked, reject manual toggling, and auto-enable when lifted
  const dashTools1 = await (await fetch(`${baseUrl}/api/dashboard`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret }
  })).json();
  const setProj1 = dashTools1.allTools.find(t => t.name === 'set_project');
  const dotnetBuild1 = dashTools1.allTools.find(t => t.name === 'dotnet_build');
  assert.equal(setProj1.policyHidden, true);
  assert.equal(setProj1.disabled, false);
  assert.equal(dotnetBuild1.profileBlocked, true);
  assert.equal(dotnetBuild1.disabled, false);

  const rejHiddenToggle = await fetch(`${baseUrl}/api/tools`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': adminSecret },
    body: JSON.stringify({ name: 'set_project', enabled: true })
  });
  assert.equal(rejHiddenToggle.status, 400);

  const rejBlockedToggle = await fetch(`${baseUrl}/api/tools`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': adminSecret },
    body: JSON.stringify({ name: 'dotnet_build', enabled: true })
  });
  assert.equal(rejBlockedToggle.status, 400);

  // Lifting profile block automatically exposes dotnet_build as ON (not disabled)
  const actCs = await fetch(`${baseUrl}/api/profiles/activate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': adminSecret },
    body: JSON.stringify({ id: 'csharp' })
  });
  assert.equal(actCs.status, 200);
  const dashTools2 = await (await fetch(`${baseUrl}/api/dashboard`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret }
  })).json();
  const dotnetBuild2 = dashTools2.allTools.find(t => t.name === 'dotnet_build');
  assert.equal(dotnetBuild2.profileBlocked, false);
  assert.equal(dotnetBuild2.policyHidden, false);
  assert.equal(dotnetBuild2.disabled, false);
  assert.equal(dotnetBuild2.hidden, false);
});
