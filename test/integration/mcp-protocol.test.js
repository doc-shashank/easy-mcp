'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { startTestServer } = require('../helpers/server');
const { createGitRepo } = require('../helpers/workspace');
const { assertMcpToolOk, assertMcpToolError, assertNoHostPathLeak, assertNoSecretLeak } = require('../helpers/assertions');
const { requireCapability } = require('../helpers/capabilities');

describe('MCP protocol validation, sessions, prompts/resources, idempotency, and streaming (in-process)', () => {
  it('validates initialize protocolVersion and enforces Mcp-Session-Id lifecycle', async (t) => {
    const app = await startTestServer(t);

    const badVer = await app.mcp('initialize', { protocolVersion: '1999-01-01' });
    assert.equal(badVer.status, 200);
    assert.equal(badVer.data.error.code, -32602);
    assert.equal(badVer.headers.get('mcp-session-id'), null);

    const missingParams = await app.mcp('initialize', undefined, { rawBody: { jsonrpc: '2.0', id: 2, method: 'initialize' } });
    assert.equal(missingParams.data.error.code, -32602);

    const goodInit = await app.mcp('initialize', { protocolVersion: '2025-03-26' });
    assert.equal(goodInit.data.result.protocolVersion, '2025-03-26');
    const sid = goodInit.headers.get('mcp-session-id');
    assert.ok(sid && sid.length >= 16);

    assert.equal((await app.mcp('tools/list', {}, { sessionId: sid })).status, 200);

    const bogus = await app.mcp('tools/list', {}, { sessionId: 'bogus_sid_xyz' });
    assert.equal(bogus.status, 404);
    assert.equal(bogus.data.error.code, -32001);

    assert.equal((await fetch(`${app.baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${app.masterToken}`, 'Mcp-Session-Id': 'bogus_sid_xyz' }
    })).status, 404);

    assert.equal((await fetch(`${app.baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${app.masterToken}`, 'Mcp-Session-Id': sid }
    })).status, 200);

    assert.equal((await app.mcp('ping', {}, { sessionId: sid })).status, 404);
  });

  it('hardens schema validation, isError semantics, secret-free move hints, embedded credential redaction, and invalid /messages sessionId', async (t) => {
    const app = await startTestServer(t, {
      enableShell: true,
      files: {
        'package.json': JSON.stringify({ name: 'proto-test', version: '1.0.0' }),
        'safe_sibling.txt': 'safe content\n',
        '.env': 'SECRET_KEY=top_secret\n',
        'private.key': 'KEYDATA\n'
      }
    });

    assert.equal((await app.mcp('tools/list', { unknown: true })).data.error.code, -32602);

    // Type coercion & unexpected args
    assertMcpToolError(await app.mcp('tools/call', { name: 'read_files', arguments: { path: ['package.json'] } }), /expected string/);
    assertMcpToolError(await app.mcp('tools/call', { name: 'git', arguments: { action: 'status', foo: 'bar' } }), /Unexpected argument/);

    // Partial vs total read_files failure
    const rfPartial = assertMcpToolOk(await app.mcp('tools/call', { name: 'read_files', arguments: { paths: ['package.json', 'missing.txt'] } }));
    assertNoHostPathLeak(rfPartial, [app.workDir]);
    assertMcpToolError(await app.mcp('tools/call', { name: 'read_files', arguments: { paths: ['m1.txt', 'm2.txt'] } }));

    // Non-zero command exit code -> isError: true
    assertMcpToolError(await app.mcp('tools/call', { name: 'execute_command', arguments: { command: `"${process.execPath}" -e "process.exit(7)"` } }), /Exit code: 7/);

    // Invalid numeric/empty bounds
    assertMcpToolError(await app.mcp('tools/call', { name: 'execute_command', arguments: { command: '   ' } }));
    assertMcpToolError(await app.mcp('tools/call', { name: 'execute_command', arguments: { command: 'echo hi', timeout_ms: -10 } }));
    assertMcpToolError(await app.mcp('tools/call', { name: 'find_files', arguments: { pattern: '*.txt', limit: 0 } }));
    assertMcpToolError(await app.mcp('tools/call', { name: 'list_directory', arguments: { depth: -1 } }));
    assertMcpToolError(await app.mcp('tools/call', { name: 'list_directory', arguments: { depth: 99 } }));
    assertMcpToolError(await app.mcp('tools/call', { name: 'write_files', arguments: { files: [] } }));
    assertMcpToolError(await app.mcp('tools/call', { name: 'edit_files', arguments: { edits: [] } }));

    // fetch_url never echoes embedded credentials
    const credErr = assertMcpToolError(await app.mcp('tools/call', { name: 'fetch_url', arguments: { url: 'https://alice:secretpass@example.com/' } }), /embedded credentials/i);
    assertNoSecretLeak(credErr, ['secretpass']);

    // move_file missing source reports safe hints without secrets or host path
    const moveErr = assertMcpToolError(await app.mcp('tools/call', { name: 'move_file', arguments: { from: 'safe_missing.txt', to: 'dest.txt' } }), /Not found/);
    assert.match(moveErr, /safe_sibling\.txt/);
    assertNoSecretLeak(moveErr, ['.env', 'private.key']);
    assertNoHostPathLeak(moveErr, [app.workDir]);

    // POST /messages with invalid sessionId returns 404 without executing tool
    const badMsg = await fetch(`${app.baseUrl}/messages?sessionId=nonexistent_sse_id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${app.masterToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'write_files', arguments: { files: [{ path: 'should_not_exist.txt', content: 'no' }] } } })
    });
    assert.equal(badMsg.status, 404);
    assert.equal(fs.existsSync(path.join(app.workDir, 'should_not_exist.txt')), false);
  });

  it('exposes prompts and resources with Secret Guard and enforces git error reporting', async (t) => {
    if (!requireCapability(t, 'git')) return;
    const { dir } = createGitRepo(t, {
      'package.json': JSON.stringify({ name: 'proto-git', version: '1.0.0' }),
      'safe_sibling.txt': 'safe content\n'
    });
    fs.writeFileSync(path.join(dir, '.env'), 'SECRET=top_secret\n');

    const app = await startTestServer(t, { projectRoot: dir });
    const init = await app.mcp('initialize', { protocolVersion: '2025-03-26' });
    const sid = init.headers.get('mcp-session-id');
    assert.ok(init.data.result.capabilities.prompts);
    assert.ok(init.data.result.capabilities.resources);

    assertMcpToolError(await app.mcp('tools/call', { name: 'git', arguments: { action: 'show', ref: 'no_such_ref_999' } }, { sessionId: sid }));

    const pList = await app.mcp('prompts/list', {}, { sessionId: sid });
    assert.ok(pList.data.result.prompts.some(p => p.name === 'review-diff'));
    const pGet = await app.mcp('prompts/get', { name: 'find-bugs', arguments: { path: 'safe_sibling.txt' } }, { sessionId: sid });
    assert.match(pGet.data.result.messages[0].content.text, /safe_sibling\.txt/);

    const rList = await app.mcp('resources/list', {}, { sessionId: sid });
    assert.ok(rList.data.result.resources.some(r => r.uri === 'easymcp://workspace/summary'));
    assert.ok(rList.data.result.resources.some(r => r.name === 'package.json'));

    const rTpl = await app.mcp('resources/templates/list', {}, { sessionId: sid });
    assert.equal(rTpl.data.result.resourceTemplates[0].uriTemplate, 'easymcp://workspace/file/{path}');

    const rReadOk = await app.mcp('resources/read', { uri: 'easymcp://workspace/file/safe_sibling.txt' }, { sessionId: sid });
    assert.match(rReadOk.data.result.contents[0].text, /safe content/);

    const rReadSecret = await app.mcp('resources/read', { uri: 'easymcp://workspace/file/.env' }, { sessionId: sid });
    assert.ok(rReadSecret.data.error);
    assert.match(rReadSecret.data.error.message, /Secret Guard/);
  });

  it('supports JSON-RPC batching, idempotent edit_file retries, soft-detach, client disconnect promotion, and SSE progress notifications', async (t) => {
    const app = await startTestServer(t, {
      enableShell: true,
      files: { 'dedup.txt': 'alpha\nbeta\ngamma\n', 'safe.txt': 'safe\n' }
    });
    const init = await app.mcp('initialize', { protocolVersion: '2025-03-26' });
    const sid = init.headers.get('mcp-session-id');

    // JSON-RPC array batch
    const batchRes = await app.mcp(null, null, {
      sessionId: sid,
      rawBody: [
        { jsonrpc: '2.0', id: 210, method: 'ping' },
        { jsonrpc: '2.0', id: 211, method: 'tools/call', params: { name: 'read_files', arguments: { path: 'safe.txt' } } }
      ]
    });
    assert.equal(batchRes.status, 200);
    assert.equal(Array.isArray(batchRes.data), true);
    assert.equal(batchRes.data.length, 2);

    // Duplicate JSON-RPC id replay returns cached result; new-id repeat reports already-applied hint
    const e1 = await app.mcp('tools/call', { name: 'edit_files', arguments: { path: 'dedup.txt', edits: [{ old_text: 'beta', new_text: 'BETA_1' }] } }, { sessionId: sid, id: 301 });
    assertMcpToolOk(e1);
    const e1Replay = await app.mcp('tools/call', { name: 'edit_files', arguments: { path: 'dedup.txt', edits: [{ old_text: 'beta', new_text: 'BETA_1' }] } }, { sessionId: sid, id: 301 });
    assert.match(assertMcpToolOk(e1Replay), /Edited dedup\.txt/);
    const e1NewId = await app.mcp('tools/call', { name: 'edit_files', arguments: { path: 'dedup.txt', edits: [{ old_text: 'beta', new_text: 'BETA_1' }] } }, { sessionId: sid, id: 302 });
    assert.match(assertMcpToolOk(e1NewId), /Idempotent retry/);
    const e1Bad = await app.mcp('tools/call', { name: 'edit_files', arguments: { path: 'dedup.txt', edits: [{ old_text: 'nonexistent_token_xyz', new_text: 'Z' }] } }, { sessionId: sid, id: 3020 });
    assertMcpToolError(e1Bad, /old_text not found/);

    // Soft-detach slow execute_command to background_job
    const slowOut = assertMcpToolOk(await app.mcp('tools/call', {
      name: 'execute_command',
      arguments: {
        command: `"${process.execPath}" -e "console.log('DETACH_BEGIN'); setTimeout(()=>{}, 1500)"`,
        detach_after_ms: 200,
        timeout_ms: 10000
      }
    }, { sessionId: sid, id: 303 }));
    const detachedId = slowOut.match(/job#\d+/)?.[0];
    assert.ok(detachedId);
    await app.mcp('tools/call', { name: 'background_job', arguments: { action: 'stop', id: detachedId } }, { sessionId: sid, id: 304 });

    // Client disconnect promotes in-flight command to background_job
    const abortCtrl = new AbortController();
    setTimeout(() => abortCtrl.abort(), 200);
    await assert.rejects(fetch(`${app.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${app.masterToken}`, 'Mcp-Session-Id': sid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 305,
        method: 'tools/call',
        params: {
          name: 'execute_command',
          arguments: { command: `"${process.execPath}" -e "setTimeout(()=>{}, 8000)"`, detach_after_ms: 15000, timeout_ms: 15000 }
        }
      }),
      signal: abortCtrl.signal
    }));
    await new Promise(r => setTimeout(r, 150));
    const activeJobs = assertMcpToolOk(await app.mcp('tools/call', { name: 'background_job', arguments: { action: 'list', active_only: true } }, { sessionId: sid, id: 306 }));
    const orphanId = activeJobs.match(/job#\d+/)?.[0];
    assert.ok(orphanId);
    await app.mcp('tools/call', { name: 'background_job', arguments: { action: 'stop', id: orphanId } }, { sessionId: sid, id: 307 });

    // notifications/progress SSE receipt for valid progressToken, ignored for invalid object progressToken
    const progRes = await fetch(`${app.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${app.masterToken}`, 'Mcp-Session-Id': sid },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 308, method: 'tools/call',
        params: { name: 'read_files', arguments: { path: 'dedup.txt' }, _meta: { progressToken: 'tok-ack-1' } }
      })
    });
    assert.equal(progRes.status, 200);
    assert.match(progRes.headers.get('content-type') || '', /text\/event-stream/i);
    const progBody = await progRes.text();
    assert.match(progBody, /"method":"notifications\/progress"/);
    assert.match(progBody, /"progressToken":"tok-ack-1"/);

    const badProgRes = await fetch(`${app.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${app.masterToken}`, 'Mcp-Session-Id': sid },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 309, method: 'tools/call',
        params: { name: 'read_files', arguments: { path: 'dedup.txt' }, _meta: { progressToken: { invalid: true } } }
      })
    });
    const badProgBody = await badProgRes.text();
    assert.equal(badProgBody.includes('"method":"notifications/progress"'), false);
    assert.match(badProgBody, /"id":309/);
  });

  it('rejects empty batch arrays and JSON primitives on POST /mcp and POST /messages and refreshes SSE lastActivity on ping', async (t) => {
    const app = await startTestServer(t);

    // POST /mcp rejects [] and non-object JSON primitives with HTTP 400 and JSON-RPC -32600
    for (const rawBody of ['[]', '"hello"', '42', 'null']) {
      const r = await fetch(`${app.baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${app.masterToken}` },
        body: rawBody
      });
      assert.equal(r.status, 400, `Expected 400 for POST /mcp body=${rawBody}`);
      const j = await r.json();
      assert.equal(j.error?.code, -32600);
    }

    // Open legacy /sse stream to test POST /messages validation and lastActivity refresh
    const sse = await app.openSse('/sse', { headers: { Authorization: `Bearer ${app.masterToken}` } });
    const ep = await sse.nextEvent('endpoint', 3000);
    const epUrl = new URL(ep.data, app.baseUrl);
    const sessionId = epUrl.searchParams.get('sessionId');
    assert.ok(sessionId);

    // POST /messages rejects batch arrays and primitives with -32600
    for (const rawBody of ['[{"jsonrpc":"2.0","id":1,"method":"ping"}]', '[]', '"str"', '123']) {
      const r = await fetch(`${app.baseUrl}${ep.data}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: rawBody
      });
      assert.equal(r.status, 400, `Expected 400 for POST /messages body=${rawBody}`);
      const j = await r.json();
      assert.equal(j.error?.code, -32600);
    }

    // POST /messages ping refreshes sseSessionMeta.lastActivity
    const defWs = app.srv.workspaceManager.getDefaultWorkspace();
    const meta = defWs.sseSessionMeta.get(sessionId);
    assert.ok(meta);
    meta.lastActivity = Date.now() - 60_000;
    const beforeTs = meta.lastActivity;

    const pingRes = await fetch(`${app.baseUrl}${ep.data}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'ping' })
    });
    assert.equal(pingRes.status, 202);
    const msgEv = await sse.nextEvent('message', 3000);
    assert.equal(msgEv.json?.id, 77);
    assert.ok(meta.lastActivity > beforeTs, 'Expected sseSessionMeta.lastActivity to update on ping');
  });
});
