'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { startTestServer } = require('../helpers/server');
const { createTempDir } = require('../helpers/workspace');
const { assertNoSecretLeak } = require('../helpers/assertions');

describe('master keyring API and control-plane lifecycle endpoints (in-process)', () => {
  it('manages master keys via /api/keys/add|select|delete|rotate with auth switching, redaction, and OAuth revocation', async (t) => {
    const dirSecondary = createTempDir(t, 'emcp-keys-ws2-');
    const app = await startTestServer(t, {
      tokenExplicit: false,
      enableShell: true
    });

    const dash0 = (await app.admin('/api/dashboard')).data;
    assert.ok(Array.isArray(dash0.savedKeys) && dash0.savedKeys.length === 1);
    const initialKeyId = dash0.activeKeyId;
    assert.ok(initialKeyId);

    // Validation & delete protection on sole key
    assert.equal((await app.admin('/api/keys/add', { method: 'POST', body: { name: '   ' } })).status, 400);
    assert.equal((await app.admin('/api/keys/add', { method: 'POST', body: { name: 'Short', token: 'short' } })).status, 400);
    assert.equal((await app.admin('/api/keys/add', { method: 'POST', body: { name: 'Dup', token: app.masterToken } })).status, 409);
    assert.equal((await app.admin('/api/keys/delete', { method: 'POST', body: { id: initialKeyId } })).status, 400);
    assert.equal((await app.admin('/api/keys/select', { method: 'POST', body: { id: 'key_missing' } })).status, 404);
    assert.equal((await app.admin('/api/keys/delete', { method: 'POST', body: { id: 'key_missing' } })).status, 404);

    // Add inactive key (activate: false) — original masterToken remains active
    const customTokenB = 'custom_secondary_key_abcdef123456';
    const addB = await app.admin('/api/keys/add', {
      method: 'POST',
      body: { name: 'Secondary Key', token: customTokenB, activate: false }
    });
    assert.equal(addB.status, 200);
    assert.equal(addB.data.active, false);
    const keyBId = addB.data.key.id;
    assert.equal((await app.mcp('ping', {}, { bearer: app.masterToken })).status, 200);
    assert.equal((await app.mcp('ping', {}, { bearer: customTokenB })).status, 401);

    // Add auto-generated active key (activate defaults to true)
    const addC = await app.admin('/api/keys/add', { method: 'POST', body: { name: 'Auto Key' } });
    assert.equal(addC.status, 200);
    assert.equal(addC.data.active, true);
    const keyCId = addC.data.key.id;

    const keysOnDisk = JSON.parse(fs.readFileSync(path.join(app.homeDir, 'keys.json'), 'utf8'));
    assert.equal(keysOnDisk.activeKeyId, keyCId);
    const autoTokenC = keysOnDisk.keys.find(k => k.id === keyCId).token;
    assert.ok(autoTokenC.length >= 24);
    assert.equal((await app.mcp('ping', {}, { bearer: app.masterToken })).status, 401);
    assert.equal((await app.mcp('ping', {}, { bearer: autoTokenC })).status, 200);

    // Select Secondary Key -> switches active auth & redacts it in command output
    const selB = await app.admin('/api/keys/select', { method: 'POST', body: { id: keyBId } });
    assert.equal(selB.status, 200);
    assert.equal(selB.data.activeKeyId, keyBId);
    assert.equal((await app.mcp('ping', {}, { bearer: customTokenB })).status, 200);
    assert.equal((await app.mcp('ping', {}, { bearer: autoTokenC })).status, 401);

    const echoRes = await app.callTool(
      'execute_command',
      { command: `"${process.execPath}" -e "console.log('${customTokenB}')"` },
      { bearer: customTokenB }
    );
    assert.equal(echoRes.status, 200);
    assertNoSecretLeak(echoRes.data.result, [customTokenB]);
    assert.match(echoRes.data.result, /<redacted>/);

    // Cannot delete active key; can delete inactive key
    assert.equal((await app.admin('/api/keys/delete', { method: 'POST', body: { id: keyBId } })).status, 400);
    assert.equal((await app.admin('/api/keys/delete', { method: 'POST', body: { id: keyCId } })).status, 200);

    // Seed an active MCP session, default OAuth client/token, and secondary workspace OAuth client/token
    const initDef = await app.mcp('initialize', { protocolVersion: '2025-03-26' }, { bearer: customTokenB });
    const defSid = initDef.headers.get('mcp-session-id');
    assert.ok(defSid);

    const oauthDef = await app.obtainOAuthToken({ workspaceId: 'default', scope: 'mcp' });
    const ws2 = (await app.admin('/api/workspaces/create', { method: 'POST', body: { name: 'WS2', path: dirSecondary } })).data.workspace;
    const oauthWs2 = await app.obtainOAuthToken({ workspaceId: ws2.id, scope: 'mcp' });

    // Rotate master token -> invalidates old token, closes default sessions, revokes default OAuth only
    const rot = await app.admin('/api/keys/rotate', { method: 'POST', body: { revokeOAuthAndSessions: true, saveToActiveKey: true } });
    assert.equal(rot.status, 200);
    assert.ok(rot.data.closedSessions >= 1);
    assert.equal(rot.data.revokedClients, 1);
    assert.ok(rot.data.revokedTokens >= 1);

    const diskAfterRot = JSON.parse(fs.readFileSync(path.join(app.homeDir, 'keys.json'), 'utf8'));
    const rotatedToken = diskAfterRot.keys.find(k => k.id === keyBId).token;
    assert.notEqual(rotatedToken, customTokenB);
    assert.equal((await app.mcp('ping', {}, { bearer: customTokenB })).status, 401);
    assert.equal((await app.mcp('ping', {}, { bearer: oauthDef.token.access_token })).status, 401);
    assert.equal((await app.mcp('ping', {}, { bearer: rotatedToken })).status, 200);
    assert.equal((await app.mcp('ping', {}, { workspaceId: ws2.id, bearer: oauthWs2.token.access_token })).status, 200);
  });

  it('supports /api/job-logs, /api/stop-job, /api/clear-*, /api/restart (soft), /api/remove-recent-project, and /api/set-tunnel', async (t) => {
    const dirA = createTempDir(t, 'emcp-life-a-');
    const dirB = createTempDir(t, 'emcp-life-b-');
    const app = await startTestServer(t, { projectRoot: dirA, enableShell: true });

    // Start a background job, inspect via /api/job-logs (with master-token redaction), then stop via /api/stop-job
    const started = await app.callTool('background_job', {
      action: 'start',
      command: `"${process.execPath}" -e "console.log('JOB_LOG_MARKER_${app.masterToken}'); setTimeout(()=>{}, 5000)"`
    });
    const jobId = started.data.result.match(/Started (job#\d+)/)?.[1];
    assert.ok(jobId);
    await new Promise(r => setTimeout(r, 250));

    assert.equal((await app.admin('/api/job-logs?id=job%23999')).status, 404);
    const jLog = await app.admin(`/api/job-logs?id=${encodeURIComponent(jobId)}`);
    assert.equal(jLog.status, 200);
    assert.match(jLog.data.log, /JOB_LOG_MARKER_/);
    assertNoSecretLeak(jLog.data.log, [app.masterToken]);

    assert.equal((await app.admin('/api/stop-job', { method: 'POST', body: { id: 'job#999' } })).status, 404);
    assert.equal((await app.admin('/api/stop-job', { method: 'POST', body: { id: jobId } })).status, 200);

    // /api/clear-sessions, /api/clear-transport-errors, /api/clear-console
    const init = await app.mcp('initialize', { protocolVersion: '2025-03-26' });
    assert.ok(init.headers.get('mcp-session-id'));
    await fetch(`${app.baseUrl}/mcp`, { method: 'POST', headers: { Authorization: 'Bearer bad_token_for_err' } });

    const beforeClear = (await app.admin('/api/dashboard')).data;
    assert.ok(beforeClear.sessions.length >= 1);
    assert.ok(beforeClear.transportErrors.length >= 1);

    const clrSess = await app.admin('/api/clear-sessions', { method: 'POST', body: {} });
    assert.equal(clrSess.status, 200);
    assert.ok(clrSess.data.cleared >= 1);

    const clrErr = await app.admin('/api/clear-transport-errors', { method: 'POST', body: {} });
    assert.equal(clrErr.status, 200);
    assert.ok(clrErr.data.cleared >= 1);

    const clrCon = await app.admin('/api/clear-console', { method: 'POST', body: {} });
    assert.equal(clrCon.status, 200);

    const afterClear = (await app.admin('/api/dashboard')).data;
    assert.equal(afterClear.sessions.length, 0);
    assert.equal(afterClear.transportErrors.length, 0);

    // /api/restart validation & soft mode
    assert.equal((await app.admin('/api/restart', { method: 'POST', body: { mode: 'invalid' } })).status, 400);
    await app.mcp('initialize', { protocolVersion: '2025-03-26' });
    await fetch(`${app.baseUrl}/mcp`, { method: 'POST', headers: { Authorization: 'Bearer bad_token_2' } });
    const soft = await app.admin('/api/restart', { method: 'POST', body: { mode: 'soft' } });
    assert.equal(soft.status, 200);
    assert.equal(soft.data.mode, 'soft');
    assert.equal(soft.data.reload, true);
    const afterSoft = (await app.admin('/api/dashboard')).data;
    assert.equal(afterSoft.sessions.length, 0);
    assert.equal(afterSoft.transportErrors.length, 0);

    // /api/remove-recent-project: switch dirA -> dirB, refuse removing active dirB, remove inactive dirA
    assert.equal((await app.admin('/api/set-project', { method: 'POST', body: { path: dirB } })).status, 200);
    assert.equal((await app.admin('/api/remove-recent-project', { method: 'POST', body: { path: '' } })).status, 400);
    assert.equal((await app.admin('/api/remove-recent-project', { method: 'POST', body: { path: dirB } })).status, 400);
    const remA = await app.admin('/api/remove-recent-project', { method: 'POST', body: { path: dirA } });
    assert.equal(remA.status, 200);
    assert.equal(remA.data.removed, true);

    // /api/set-tunnel: rejects unknown mode and switches cleanly to 'none'
    const badTun = await app.admin('/api/set-tunnel', { method: 'POST', body: { mode: 'wireguard' } });
    assert.equal(badTun.status, 200);
    assert.equal(badTun.data.success, false);
    assert.match(badTun.data.error, /Unknown tunnel mode/);

    const noneTun = await app.admin('/api/set-tunnel', { method: 'POST', body: { mode: 'none' } });
    assert.equal(noneTun.status, 200);
    assert.equal(noneTun.data.success, true);
    assert.equal(noneTun.data.workspaceTunnelMode, 'none');
    assert.equal(noneTun.data.publicUrl, null);
  });
});
