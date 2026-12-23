'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { startTestServer } = require('../helpers/server');
const { createTempDir, writeFiles } = require('../helpers/workspace');
const { writeCliFixtures } = require('../helpers/fixtures');
const { assertNoSecretLeak } = require('../helpers/assertions');
const { hasNpm } = require('../helpers/capabilities');

describe('dashboard control-plane API, SSE push, granular revert, REPL logs, and presets (in-process)', () => {
  it('omits result bloat in /api/dashboard, stores full results & large-diff truncation in /api/call-details, and enforces locked tool toggles', async (t) => {
    const bigInitial = Array.from({ length: 450 }, (_, i) => `const line_${i} = "padding_value_${i}_abcdef";`).join('\n');
    const bigUpdated = Array.from({ length: 450 }, (_, i) => `const updated_${i} = "new_padding_value_${i}_ghijkl";`).join('\n');

    const app = await startTestServer(t, {
      enableShell: true,
      files: { 'big.js': bigInitial + '\n', 'sample.txt': 'hello ui\n' }
    });

    await app.callTool('execute_command', { command: 'echo cmd_output_marker' });
    await app.callTool('project_summary', {});
    await app.callTool('list_directory', { path: '.' });
    await app.callTool('find_files', { pattern: '*.txt' });
    await app.callTool('get_file_info', { path: 'sample.txt' });
    await app.callTool('background_job', { action: 'stop', id: 'missing-job' });
    await app.callTool('edit_files', { path: 'big.js', edits: [{ old_text: bigInitial, new_text: bigUpdated }] });
    await app.callTool('batch', {
      calls: [
        { id: 'r1', tool: 'read_file', arguments: { path: 'sample.txt' } },
        { id: 'e1', tool: 'edit_files', arguments: { path: 'sample.txt', edits: [{ old_text: 'hello ui', new_text: 'hello batch ui' }] } }
      ]
    });
    await app.callTool('background_job', { action: 'start', command: `"${process.execPath}" -e "setTimeout(()=>{}, 1500)"` });
    await app.callTool('background_job', { action: 'stop', id: 'job#1' });

    const dash = (await app.admin('/api/dashboard')).data;
    for (const rc of dash.recentCalls) assert.equal(rc.resultFull, undefined);
    assert.equal(dash.jobs.length, 1);
    assert.equal(dash.jobs[0].id, 'job#1');
    assert.ok('pid' in dash.jobs[0] && 'exitCode' in dash.jobs[0] && 'finishedAt' in dash.jobs[0]);

    const byTool = new Map(dash.recentCalls.map(c => [`${c.tool}:${c.ok}`, c]));
    for (const toolName of ['execute_command', 'project_summary', 'list_directory', 'find_files', 'get_file_info', 'batch']) {
      const rec = byTool.get(`${toolName}:true`);
      assert.ok(rec, `Missing recentCall for ${toolName}`);
      if (toolName === 'batch') {
        assert.equal(rec.meta.steps, undefined);
        assert.equal(rec.meta.stepSummaries.length, 2);
        assert.equal(rec.canRevert, true);
      }
      const det = (await app.admin(`/api/call-details?id=${rec.id}`)).data;
      assert.ok(det.result && det.result.length > 0);
      if (toolName === 'batch') assert.equal(det.meta.steps.length, 2);
    }

    const bigEditDet = (await app.admin(`/api/call-details?id=${byTool.get('edit_files:true').id}`)).data;
    assert.equal(bigEditDet.meta.files[0].edits[0].removedTruncated, true);
    assert.equal(bigEditDet.meta.files[0].edits[0].insertedTruncated, true);

    // Policy-hidden & profile-blocked tools reject manual toggle (400) and unlock automatically on profile activation
    const setProj = dash.allTools.find(x => x.name === 'set_project');
    const dotnetBuild = dash.allTools.find(x => x.name === 'dotnet_build');
    assert.equal(setProj.policyHidden, true);
    assert.equal(dotnetBuild.profileBlocked, true);
    assert.equal((await app.admin('/api/tools', { method: 'POST', body: { name: 'set_project', enabled: true } })).status, 400);
    assert.equal((await app.admin('/api/tools', { method: 'POST', body: { name: 'dotnet_build', enabled: true } })).status, 400);

    await app.admin('/api/profiles/activate', { method: 'POST', body: { id: 'csharp' } });
    const dashCs = (await app.admin('/api/dashboard')).data;
    const dotnetAfter = dashCs.allTools.find(x => x.name === 'dotnet_build');
    assert.equal(dotnetAfter.profileBlocked, false);
    assert.equal(dotnetAfter.hidden, false);
  });

  it('pushes authenticated /api/events SSE ready & dirty frames, serves /api/release-notes, and supports granular batch revert & REPL log redaction', async (t) => {
    const fixDir = createTempDir(t, 'emcp-dash-fix-');
    const { replScript } = writeCliFixtures(fixDir);
    const app = await startTestServer(t, {
      enableShell: true,
      files: { 'g1.txt': 'orig-1\n', 'g2.txt': 'orig-2\n', 'move-src.txt': 'move-orig\n' }
    });

    // Unauthenticated requests rejected
    assert.equal((await fetch(`${app.baseUrl}/api/events`)).status, 401);
    assert.equal((await fetch(`${app.baseUrl}/api/release-notes`)).status, 401);

    const notes = await app.admin('/api/release-notes');
    assert.equal(notes.status, 200);
    assert.match(notes.data.version, /^\d+\.\d+\.\d+/);
    assert.match(notes.data.markdown, /Easy MCP Release Notes/);

    // SSE ready + coalesced dirty push
    const sse = await app.openSse('/api/events', { adminAuth: true });
    const ready = await sse.nextEvent('ready');
    assert.equal(typeof ready.json.seq, 'number');

    await app.callTool('read_file', { path: 'g1.txt' });
    const dirty = await sse.nextEvent('dirty');
    assert.ok(Array.isArray(dirty.json.reasons));
    sse.close();

    // Granular partial batch revert (1-of-2, then 2-of-2) + atomic move guard
    await app.callTool('batch', {
      mode: 'sequential',
      calls: [
        { tool: 'write_files', arguments: { files: [{ path: 'g1.txt', content: 'changed-1\n' }] } },
        { tool: 'write_files', arguments: { files: [{ path: 'g2.txt', content: 'changed-2\n' }] } }
      ]
    });
    const batchCall = (await app.admin('/api/dashboard')).data.recentCalls.find(c => c.tool === 'batch' && c.canRevert);
    assert.ok(batchCall);

    const detBefore = (await app.admin(`/api/call-details?id=${batchCall.id}`)).data;
    assert.equal(detBefore.canPartialRevert, true);
    assert.equal(detBefore.entries.length, 2);

    const part1 = (await app.admin('/api/revert-call', { method: 'POST', body: { id: batchCall.id, entryIndices: [0] } })).data;
    assert.equal(part1.partial, true);
    assert.equal(fs.readFileSync(path.join(app.workDir, 'g1.txt'), 'utf8'), 'orig-1\n');
    assert.equal(fs.readFileSync(path.join(app.workDir, 'g2.txt'), 'utf8'), 'changed-2\n');

    const part2 = (await app.admin('/api/revert-call', { method: 'POST', body: { id: batchCall.id, entryIndices: [1] } })).data;
    assert.equal(part2.partial, false);
    assert.equal(fs.readFileSync(path.join(app.workDir, 'g2.txt'), 'utf8'), 'orig-2\n');

    // Move + write batch forbids partial revert
    await app.callTool('batch', {
      mode: 'sequential',
      calls: [
        { tool: 'move_file', arguments: { from: 'move-src.txt', to: 'move-dst.txt' } },
        { tool: 'write_files', arguments: { files: [{ path: 'g1.txt', content: 'after-move\n' }] } }
      ]
    });
    const moveBatch = (await app.admin('/api/dashboard')).data.recentCalls[0];
    assert.equal((await app.admin(`/api/call-details?id=${moveBatch.id}`)).data.canPartialRevert, false);
    assert.equal((await app.admin('/api/revert-call', { method: 'POST', body: { id: moveBatch.id, entryIndices: [1] } })).status, 400);

    // Active REPL live transcript via /api/cli/repl-logs with master-token redaction
    await app.admin('/api/profiles/save', {
      method: 'POST',
      body: {
        profile: {
          id: 'repl-test', name: 'REPL Test', kind: 'cli_restricted', shellPolicy: 'disabled',
          readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] },
          cliTools: [{ identifier: 'minirepl', executablePath: process.execPath, mode: 'repl', defaultArgs: [replScript], promptPattern: '^mock>\\s*$', idleTimeoutMs: 250, noOutputSettleMs: 500, exitCommand: 'exit', enabled: true }]
        }
      }
    });
    await app.admin('/api/profiles/activate', { method: 'POST', body: { id: 'repl-test' } });
    await app.callTool('execute', { identifier: 'minirepl', command: 'hello-world' });
    await app.callTool('execute', { identifier: 'minirepl', command: `secret ${app.masterToken}` });

    const replKey = 'repl-test::minirepl';
    const logs = (await app.admin(`/api/cli/repl-logs?key=${encodeURIComponent(replKey)}`)).data;
    assert.equal(logs.success, true);
    assert.match(logs.log, /ECHO:hello-world/);
    assertNoSecretLeak(logs.log, [app.masterToken]);

    await app.admin('/api/cli/repl-stop', { method: 'POST', body: { key: replKey } });
    assert.equal((await app.admin(`/api/cli/repl-logs?key=${encodeURIComponent(replKey)}`)).status, 404);
  });

  it('enforces presets API, scrubs EASY_MCP_* env vars, and redacts master tokens across presets, shell, and jobs', async (t) => {
    const workA = createTempDir(t, 'emcp-pres-a-');
    const workB = createTempDir(t, 'emcp-pres-b-');
    writeFiles(workA, { 'package.json': JSON.stringify({ name: 'proj-a', scripts: { test: 'node --version' } }) });
    writeFiles(workB, { 'Cargo.toml': '[package]\nname = "proj_b"\n' });

    const app = await startTestServer(t, { projectRoot: workA, enableShell: false });

    // Auth & tunnel header gating
    assert.equal((await fetch(`${app.baseUrl}/api/presets/save`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'workspace', name: 'x', command: 'node --version' })
    })).status, 401);
    assert.equal((await app.admin('/api/presets/suggestions', { headers: { 'cf-connecting-ip': '203.0.113.9' } })).status, 404);

    // Legacy "project" preset scope is no longer accepted for writes
    assert.equal((await app.admin('/api/presets/save', {
      method: 'POST',
      body: { scope: 'project', name: 'x', command: 'node --version' }
    })).status, 400);

    const sugg = (await app.admin('/api/presets/suggestions')).data;
    assert.ok(sugg.suggestions.some(s => s.name === 'test' && s.argv[0] === 'npm'));

    // Save global & workspace presets while shell is OFF
    await app.admin('/api/presets/save', {
      method: 'POST',
      body: { scope: 'global', name: 'envcheck', argv: [process.execPath, '-e', "console.log('GLOBAL:' + Object.keys(process.env).filter(k=>/^EASY_MCP_/i.test(k)).join(','))"] }
    });
    await app.admin('/api/presets/save', {
      method: 'POST',
      body: { scope: 'workspace', name: 'envcheck', argv: [process.execPath, '-e', "console.log('WORKSPACE:' + Object.keys(process.env).filter(k=>/^EASY_MCP_/i.test(k)).join(','))"] }
    });
    await app.admin('/api/presets/save', {
      method: 'POST',
      body: { scope: 'global', name: 'echo_secret', argv: [process.execPath, '-e', `console.log(${JSON.stringify(app.masterToken)})`] }
    });

    // Workspace overrides global & scrubs EASY_MCP_*
    const pRun = await app.callTool('run_preset', { name: 'envcheck' });
    assert.match(pRun.data.result, /WORKSPACE:$/m);

    // Master token redacted in preset output
    const pRed = await app.callTool('run_preset', { name: 'echo_secret' });
    assertNoSecretLeak(pRed.data.result, [app.masterToken]);
    assert.match(pRed.data.result, /<redacted>/);

    const pTest = (await app.admin('/api/presets/test', { method: 'POST', body: { scope: 'workspace', name: 'envcheck' } })).data;
    assert.equal(pTest.exitCode, 0);
    assert.match(pTest.output, /^WORKSPACE:$/);

    if (process.platform === 'win32' && hasNpm().available) {
      await app.admin('/api/presets/save', { method: 'POST', body: { scope: 'workspace', name: 'npmver', command: 'npm --version' } });
      assert.match((await app.callTool('run_preset', { name: 'npmver' })).data.result, /Exit code: 0/);
    }

    // Separate workspace without its own override falls back to global preset
    const ws2Res = await app.admin('/api/workspaces/create', { method: 'POST', body: { name: 'Secondary', path: workB } });
    assert.equal(ws2Res.status, 200);
    const ws2 = ws2Res.data.workspace;
    assert.match((await app.callTool('run_preset', { name: 'envcheck' }, { workspaceId: ws2.id, bearer: ws2.workspaceToken })).data.result, /GLOBAL:$/m);

    // Enable shell -> execute_command & background_job also scrub EASY_MCP_* and redact master token
    await app.admin('/api/settings', { method: 'POST', body: { disableShell: false } });
    const cmdOut = (await app.callTool('execute_command', {
      command: `"${process.execPath}" -e "console.log('KEYS=' + Object.keys(process.env).filter(k=>/^EASY_MCP_/i.test(k)).join(',')); console.log('${app.masterToken}')"`
    })).data.result;
    assert.match(cmdOut, /KEYS=$/m);
    assertNoSecretLeak(cmdOut, [app.masterToken]);
    assert.match(cmdOut, /<redacted>/);

    const jobStart = await app.callTool('background_job', {
      action: 'start',
      command: `"${process.execPath}" -e "console.log('JOB_KEYS=' + Object.keys(process.env).filter(k=>/^EASY_MCP_/i.test(k)).join(',')); console.log('${app.masterToken}'); setTimeout(()=>{}, 5000)"`
    });
    const jobId = jobStart.data.result.match(/Started (job#\d+)/)?.[1];
    assert.ok(jobId);
    let jStat = '';
    const jobDeadline = Date.now() + 5000;
    while (Date.now() < jobDeadline) {
      jStat = (await app.callTool('background_job', { action: 'status', id: jobId, wait_ms: 0 })).data.result;
      if (/^JOB_KEYS=/m.test(jStat)) break;
      await new Promise(r => setTimeout(r, 80));
    }
    assert.match(jStat, /JOB_KEYS=$/m);
    assertNoSecretLeak(jStat, [app.masterToken]);
    await app.callTool('background_job', { action: 'stop', id: jobId });

    assert.equal((await app.admin('/api/presets/delete', { method: 'POST', body: { scope: 'global', name: 'echo_secret' } })).status, 200);
  });

  it('supports Option A workspace presets (cwd/@alias, description, readOnly under Read-Only Mode, shell-binary confirmation, silent migration, test without detach), Tailscale unavailable guard, and Default Workspace rename-lock + reset', async (t) => {
    const homeDir = createTempDir(t, 'emcp-optA-home-');
    const primaryDir = createTempDir(t, 'emcp-optA-prim-');
    const subDir = path.join(primaryDir, 'subpkg');
    const extraDir = createTempDir(t, 'emcp-optA-extra-');
    fs.mkdirSync(subDir, { recursive: true });
    writeFiles(primaryDir, { 'package.json': JSON.stringify({ name: 'root-pkg', scripts: { lint: 'echo lint' } }) });
    writeFiles(subDir, { 'marker.txt': 'IN_SUBPKG\n' });
    writeFiles(extraDir, {
      'marker.txt': 'IN_EXTRA_ROOT\n',
      'package.json': JSON.stringify({ name: 'extra-pkg', scripts: { typecheck: 'echo tc' } })
    });

    // Seed legacy projectPresets in config.json BEFORE boot to test silent auto-migration
    const legacyKey = process.platform === 'win32' ? fs.realpathSync(primaryDir).toLowerCase() : fs.realpathSync(primaryDir);
    fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({
      projectPresets: {
        [legacyKey]: {
          legacy_migrated: [process.execPath, '-e', "console.log('MIGRATED_OK')"]
        }
      }
    }, null, 2));

    const app = await startTestServer(t, {
      easyMcpHome: homeDir,
      projectRoot: primaryDir,
      enableShell: false,
      tailscaleBinFn: () => '' // simulate Tailscale not installed
    });

    // 1. Default Workspace name is locked and cannot be renamed
    const dash0 = (await app.admin('/api/dashboard')).data;
    assert.equal(dash0.workspaceName, 'Default Workspace');
    assert.equal(dash0.tailscaleInstalled, false);
    const renameDef = await app.admin('/api/workspaces/rename', { method: 'POST', body: { workspaceId: 'default', name: 'Hacked Name' } });
    assert.equal(renameDef.status, 400);

    // 2. Global tunnel enablement guards Tailscale when CLI is unavailable; workspace /api/set-tunnel is decoupled
    const tsGlobalAttempt = await app.admin('/api/tunnels/set', { method: 'POST', body: { provider: 'funnel', enabled: true } });
    assert.equal(tsGlobalAttempt.status, 200);
    assert.equal(tsGlobalAttempt.data.success, false);
    assert.equal(tsGlobalAttempt.data.code, 'TAILSCALE_NOT_INSTALLED');
    assert.equal(tsGlobalAttempt.data.tailscaleInstalled, false);

    // Silent Tailscale refresh probe when not installed returns TAILSCALE_NOT_INSTALLED without crashing
    const tsProbe = await app.admin('/api/tunnels/refresh', { method: 'POST', body: { provider: 'funnel', probeOnly: true } });
    assert.equal(tsProbe.status, 200);
    assert.equal(tsProbe.data.success, false);
    assert.equal(tsProbe.data.code, 'TAILSCALE_NOT_INSTALLED');
    assert.equal(tsProbe.data.probed, true);

    // Workspace exposure selection does not start global tunnels
    const wsSet = await app.admin('/api/set-tunnel', { method: 'POST', body: { mode: 'funnel', workspaceId: 'default' } });
    assert.equal(wsSet.status, 200);
    assert.equal(wsSet.data.success, true);
    assert.equal(wsSet.data.workspaceTunnelMode, 'funnel');
    assert.equal(wsSet.data.providerEnabled, false);
    await app.admin('/api/set-tunnel', { method: 'POST', body: { mode: 'none', workspaceId: 'default' } });

    // 3. Legacy projectPresets were silently auto-migrated into Default Workspace
    assert.ok(dash0.workspacePresets.legacy_migrated);
    const migRun = await app.callTool('run_preset', { name: 'legacy_migrated' });
    assert.match(migRun.data.result, /MIGRATED_OK/);

    // 4. Mount extra root @web and confirm preset suggestions scan extra roots & mark readOnly lint/typecheck
    await app.admin('/api/workspaces/roots/add', { method: 'POST', body: { workspaceId: 'default', alias: 'web', path: extraDir } });
    const sugg = (await app.admin('/api/presets/suggestions')).data.suggestions;
    assert.ok(sugg.some(s => s.name === 'lint' && s.readOnly === true));
    assert.ok(sugg.some(s => s.name === 'web:typecheck' && s.cwd === '@web' && s.readOnly === true));

    // 5. Shell-binary guardrail rejects unconfirmed bash/cmd and accepts allowShellBinary: true
    const shRej = await app.admin('/api/presets/save', {
      method: 'POST',
      body: { scope: 'workspace', name: 'bad_sh', argv: ['bash', '-c', 'echo hi'] }
    });
    assert.equal(shRej.status, 400);
    assert.equal(shRej.data.code, 'SHELL_BINARY_UNCONFIRMED');

    const shOk = await app.admin('/api/presets/save', {
      method: 'POST',
      body: { scope: 'workspace', name: 'ok_sh', argv: ['bash', '-c', 'echo hi'], allowShellBinary: true }
    });
    assert.equal(shOk.status, 200);
    await app.admin('/api/presets/delete', { method: 'POST', body: { scope: 'workspace', name: 'ok_sh' } });

    // 6. Save workspace presets with cwd (subdir & @alias), description, and readOnly flag
    await app.admin('/api/presets/save', {
      method: 'POST',
      body: {
        scope: 'workspace',
        name: 'check_web',
        argv: [process.execPath, '-e', "console.log(require('fs').readFileSync('marker.txt','utf8').trim())"],
        description: 'Inspect extra root marker',
        cwd: '@web',
        readOnly: true
      }
    });
    await app.admin('/api/presets/save', {
      method: 'POST',
      body: {
        scope: 'workspace',
        name: 'write_sub',
        argv: [process.execPath, '-e', "console.log(require('fs').readFileSync('marker.txt','utf8').trim())"],
        description: 'Runs in subpkg',
        cwd: 'subpkg',
        readOnly: false
      }
    });

    // Execute both with correct cwd resolution
    assert.match((await app.callTool('run_preset', { name: 'check_web' })).data.result, /IN_EXTRA_ROOT/);
    assert.match((await app.callTool('run_preset', { name: 'write_sub' })).data.result, /IN_SUBPKG/);

    // /api/presets/test respects cwd and completes cleanly with exitCode 0
    const tWeb = (await app.admin('/api/presets/test', { method: 'POST', body: { scope: 'workspace', name: 'check_web' } })).data;
    assert.equal(tWeb.exitCode, 0);
    assert.equal(tWeb.timedOut, false);
    assert.match(tWeb.output, /IN_EXTRA_ROOT/);

    // 7. Read-Only Mode allows readOnly:true preset, blocks readOnly:false preset, and exposes only readOnly presets in tools/list
    await app.admin('/api/settings', { method: 'POST', body: { readOnly: true } });
    const listRo = await app.mcp('tools/list');
    const presetToolRo = listRo.data.result.tools.find(x => x.name === 'run_preset');
    assert.ok(presetToolRo, 'run_preset should stay visible when at least one readOnly preset exists');
    assert.match(presetToolRo.description, /check_web/);
    assert.match(presetToolRo.description, /Inspect extra root marker/);
    assert.equal(presetToolRo.description.includes('write_sub'), false);

    assert.match((await app.callTool('run_preset', { name: 'check_web', force: true })).data.result, /IN_EXTRA_ROOT/);
    const blockedMut = await app.callTool('run_preset', { name: 'write_sub', force: true });
    assert.equal(blockedMut.status, 400);
    assert.match(blockedMut.data.error, /read-only/i);

    // OAuth mcp:read token STILL cannot run readOnly presets (requires mcp:shell)
    const { token: roOAuth } = await app.obtainOAuthToken({ scope: 'mcp:read' });
    const oauthCall = await app.callTool('run_preset', { name: 'check_web', force: true }, { bearer: roOAuth.access_token });
    assert.equal(oauthCall.status, 403);

    // 8. /api/workspaces/reset endpoint is removed (returns 404)
    const rst = await app.admin('/api/workspaces/reset', { method: 'POST', body: { workspaceId: 'default' } });
    assert.equal(rst.status, 404);
  });

  it('exposes friendlyName on allTools, serverStartedAt, deduplicates linked streamable-http+sse sessions, preserves failed batch edit args, and guards funnel on workspace creation', async (t) => {
    const http = require('node:http');
    const app = await startTestServer(t, {
      files: { 'edit-me.txt': 'alpha\nbeta\n' },
      tailscaleBinFn: () => ''
    });

    // Bug #32 & #44: allTools includes friendlyName, and dashboard exposes serverStartedAt
    const dash0 = (await app.admin('/api/dashboard')).data;
    assert.ok(typeof dash0.serverStartedAt === 'string' && dash0.serverStartedAt.length > 0);
    const readFileTool = dash0.allTools.find(x => x.name === 'read_file');
    assert.ok(readFileTool && readFileTool.friendlyName === dash0.toolLabels.read_file);

    // Decoupled workspace creation allows setting tunnelMode without mutating global tunnels; global /api/tunnels/set enforces Tailscale availability
    const createdFunnelWs = await app.admin('/api/workspaces/create', {
      method: 'POST',
      body: { name: 'Funnel Exposure WS', path: '', tunnelMode: 'funnel' }
    });
    assert.equal(createdFunnelWs.status, 200);
    assert.equal(createdFunnelWs.data.workspace.tunnelMode, 'funnel');
    const dashFunnelWs = (await app.admin(`/api/dashboard?ws=${createdFunnelWs.data.workspace.id}`)).data;
    assert.equal(dashFunnelWs.tunnelExposed, false);
    assert.equal(dashFunnelWs.tunnelErrorCode, 'TAILSCALE_NOT_INSTALLED');

    // Bug #28: failed edit_files step inside batch retains old_text / new_text in /api/call-details
    await app.callTool('batch', {
      calls: [
        { id: 'fail_edit', tool: 'edit_files', arguments: { path: 'edit-me.txt', edits: [{ old_text: 'MISSING_SENTINEL', new_text: 'REPLACEMENT' }] } }
      ]
    });
    const dashAfterBatch = (await app.admin('/api/dashboard')).data;
    const batchCall = dashAfterBatch.recentCalls.find(c => c.tool === 'batch');
    assert.ok(batchCall);
    const batchDetails = (await app.admin(`/api/call-details?id=${batchCall.id}`)).data;
    const failStep = batchDetails.meta?.steps?.[0];
    assert.ok(failStep && failStep.ok === false);
    assert.equal(failStep.args?.edits?.[0]?.old_text, 'MISSING_SENTINEL');
    assert.equal(failStep.args?.edits?.[0]?.new_text, 'REPLACEMENT');

    // Bug #18: same Mcp-Session-Id on POST /mcp + GET /mcp deduplicates to 1 streamable-http+sse session
    const initRes = await app.mcp('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'dedup-test', version: '1.0' } });
    const sessionId = initRes.headers.get('mcp-session-id');
    assert.ok(sessionId);
    await app.mcp('tools/call', { name: 'read_file', arguments: { path: 'edit-me.txt' } }, { sessionId });

    const sseOpened = new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: app.port,
        path: '/mcp',
        method: 'GET',
        headers: {
          Authorization: `Bearer ${app.masterToken}`,
          Accept: 'text/event-stream',
          'Mcp-Session-Id': sessionId
        }
      }, (res) => resolve({ req, res }));
      req.on('error', reject);
      req.end();
    });
    const { req: sseReq, res: sseRes } = await sseOpened;
    t.after(() => { try { sseReq.destroy(); sseRes.destroy(); } catch {} });

    const dashSess = (await app.admin('/api/dashboard')).data;
    assert.equal(dashSess.activeSessions, 1);
    assert.equal(dashSess.sessions.length, 1);
    assert.equal(dashSess.sessions[0].kind, 'streamable-http+sse');
    assert.ok(dashSess.sessions[0].calls >= 1);
    const defSummary = dashSess.workspaces.find(w => w.id === 'default');
    assert.equal(defSummary.activeSessions, 1);

    sseReq.destroy();
    sseRes.destroy();
  });

  it('enforces global preset cwd boundaries, /api/presets/test missing-root 400, run_preset validation precedence, finished /api/stop-job guard, and rotateMasterToken SSE push', async (t) => {
    const dirDef = createTempDir(t, 'emcp-api-hard-def-');
    const dirMissing = createTempDir(t, 'emcp-api-hard-miss-');
    writeFiles(dirDef, { 'sub/a.txt': 'ok\n' });
    const app = await startTestServer(t, {
      projectRoot: dirDef,
      enableShell: true
    });

    // 1. Global preset rejects @alias, absolute, and .. traversal cwds
    for (const badCwd of ['@extra', '../escape', path.resolve(dirDef)]) {
      const r = await app.admin('/api/presets/save', {
        method: 'POST',
        body: { scope: 'global', name: 'bad_global', argv: [process.execPath, '-v'], cwd: badCwd }
      });
      assert.equal(r.status, 400, `Expected 400 for global cwd=${badCwd}`);
      assert.equal(r.data.code, 'INVALID_PRESET');
    }
    const okGlobal = await app.admin('/api/presets/save', {
      method: 'POST',
      body: { scope: 'global', name: 'ok_global', argv: [process.execPath, '-v'], cwd: 'sub' }
    });
    assert.equal(okGlobal.status, 200);

    // 2. /api/presets/test returns 400 ROOT_UNAVAILABLE when workspace primary folder is missing
    const missWs = (await app.admin('/api/workspaces/create', {
      method: 'POST',
      body: { name: 'Missing Preset Root', path: dirMissing, tunnelMode: 'none' }
    })).data.workspace;
    assert.equal((await app.admin('/api/presets/save', {
      method: 'POST',
      body: { workspaceId: missWs.id, scope: 'workspace', name: 'miss_p', argv: [process.execPath, '-v'] }
    })).status, 200);
    fs.rmSync(dirMissing, { recursive: true, force: true });
    const testMiss = await app.admin('/api/presets/test', {
      method: 'POST',
      body: { workspaceId: missWs.id, scope: 'workspace', name: 'miss_p' }
    });
    assert.equal(testMiss.status, 400);
    assert.equal(testMiss.data.code, 'ROOT_UNAVAILABLE');

    // 3. run_preset({}) throws VALIDATION_ERROR even when readOnly is ON
    await app.admin('/api/settings', { method: 'POST', body: { readOnly: true } });
    const defWs = app.srv.workspaceManager.getDefaultWorkspace();
    await assert.rejects(
      () => defWs.toolRegistry.callTool('run_preset', {}),
      (err) => err && err.code === 'VALIDATION_ERROR'
    );
    await app.admin('/api/settings', { method: 'POST', body: { readOnly: false } });

    // 4. POST /api/stop-job on already-finished job returns alreadyFinished: true without mutating status
    const startJobRes = await defWs.toolRegistry.callToolDetailed('background_job', {
      action: 'start',
      command: `"${process.execPath}" -e "console.log('DONE')"`
    });
    const job = defWs.toolRegistry.jobs.get(startJobRes.meta.id);
    const deadline = Date.now() + 4000;
    while (job.status === 'running' && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 30));
    }
    assert.equal(job.status, 'exited');
    const stopRes = await app.admin('/api/stop-job', { method: 'POST', body: { id: job.id } });
    assert.equal(stopRes.status, 200);
    assert.equal(stopRes.data.alreadyFinished, true);
    assert.equal(stopRes.data.status, 'exited');
    assert.equal(job.status, 'exited');

    // 5. rotateMasterToken({ revokeOAuthAndSessions: false }) emits /api/events dirty push with 'security'
    const sse = await app.openSse('/api/events', { headers: { 'X-Easy-Mcp-Admin': app.adminSecret } });
    await sse.nextEvent('ready');
    const rotRes = await app.admin('/api/keys/rotate', {
      method: 'POST',
      body: { revokeOAuthAndSessions: false }
    });
    assert.equal(rotRes.status, 200);
    const dirty = await sse.nextEvent('dirty', 3000);
    assert.ok(dirty.json?.reasons?.includes('security'));
  });
});
