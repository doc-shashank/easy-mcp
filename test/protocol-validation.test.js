'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const { countLineDiff, validateSchemaValue } = require('../server/tools');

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

test('countLineDiff computes net additions and removals accurately', () => {
  const same = countLineDiff('a\nb\nc', 'a\nb\nc');
  assert.deepEqual(same, { addedLines: 0, removedLines: 0 });

  const mixed = countLineDiff('line1\nline2\nline3', 'line1\nchanged\nline3\nadded');
  assert.deepEqual(mixed, { addedLines: 2, removedLines: 1 });

  const pureAdd = countLineDiff('', 'one\ntwo');
  assert.deepEqual(pureAdd, { addedLines: 2, removedLines: 0 });

  const pureDel = countLineDiff('one\ntwo', '');
  assert.deepEqual(pureDel, { addedLines: 0, removedLines: 2 });
});

test('validateSchemaValue rejects type coercion, missing required args, unknown keys, and invalid enum values', () => {
  const schema = {
    type: 'object',
    properties: {
      path: { type: 'string', minLength: 1 },
      count: { type: 'number' },
      mode: { type: 'string', enum: ['original', 'sequential'] }
    },
    required: ['path']
  };
  assert.doesNotThrow(() => validateSchemaValue({ path: 'ok.txt', count: 2, mode: 'original' }, schema, 'arguments'));
  assert.throws(() => validateSchemaValue({ path: ['package.json'] }, schema, 'arguments'), /expected string/);
  assert.throws(() => validateSchemaValue({}, schema, 'arguments'), /Missing required argument: path/);
  assert.throws(() => validateSchemaValue({ path: 'ok.txt', extra: 1 }, schema, 'arguments'), /Unexpected argument "extra"/);
  assert.throws(() => validateSchemaValue({ path: 'ok.txt', mode: 'bogus' }, schema, 'arguments'), /Invalid mode: expected one of original, sequential/);
  assert.throws(() => validateSchemaValue({ path: 'ok.txt', mode: 123 }, schema, 'arguments'), /Invalid mode: expected string/);
});

test('MCP protocol validation, Mcp-Session-Id enforcement, and tool validation hardening', async (t) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-proto-home-'));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-proto-work-'));

  fs.writeFileSync(path.join(workDir, 'package.json'), JSON.stringify({ name: 'proto-test', version: '1.0.0' }));
  fs.writeFileSync(path.join(workDir, 'safe_sibling.txt'), 'safe content\n');
  fs.writeFileSync(path.join(workDir, '.env'), 'SECRET_KEY=top_secret\n');
  fs.writeFileSync(path.join(workDir, 'private.key'), 'KEYDATA\n');
  fs.mkdirSync(path.join(workDir, 'subdir'), { recursive: true });
  fs.writeFileSync(path.join(workDir, 'subdir', 'nested.txt'), 'nested\n');

  execFileSync('git', ['init'], { cwd: workDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workDir, stdio: 'pipe' });
  execFileSync('git', ['add', 'package.json', 'safe_sibling.txt'], { cwd: workDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: workDir, stdio: 'pipe' });

  const port = await getFreePort();
  const masterToken = 'test_proto_master_token_123456';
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
  await waitForServer(baseUrl);

  const postMcp = async (body, sessionId = null) => {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${masterToken}` };
    if (sessionId !== null) headers['Mcp-Session-Id'] = sessionId;
    const res = await fetch(`${baseUrl}/mcp`, { method: 'POST', headers, body: JSON.stringify(body) });
    return { status: res.status, headers: res.headers, json: await res.json() };
  };

  // 1. protocolVersion validation (unsupported & missing rejected, valid mints session)
  const badVer = await postMcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.equal(badVer.status, 200);
  assert.equal(badVer.json.error.code, -32602);
  assert.equal(badVer.headers.get('mcp-session-id'), null);

  const missingParams = await postMcp({ jsonrpc: '2.0', id: 2, method: 'initialize' });
  assert.equal(missingParams.json.error.code, -32602);
  assert.equal(missingParams.headers.get('mcp-session-id'), null);

  const goodInit = await postMcp({ jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.equal(goodInit.status, 200);
  assert.equal(goodInit.json.result.protocolVersion, '2025-03-26');
  const validSid = goodInit.headers.get('mcp-session-id');
  assert.ok(validSid && validSid.length >= 16);

  // 2. Mcp-Session-Id enforcement
  const withValidSid = await postMcp({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, validSid);
  assert.equal(withValidSid.status, 200);
  assert.ok(Array.isArray(withValidSid.json.result.tools));

  const withBogusSid = await postMcp({ jsonrpc: '2.0', id: 5, method: 'tools/list' }, 'bogus_session_id_xyz');
  assert.equal(withBogusSid.status, 404);
  assert.equal(withBogusSid.json.error.code, -32001);

  const delBogus = await fetch(`${baseUrl}/mcp`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${masterToken}`, 'Mcp-Session-Id': 'bogus_session_id_xyz' }
  });
  assert.equal(delBogus.status, 404);

  const delValid = await fetch(`${baseUrl}/mcp`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${masterToken}`, 'Mcp-Session-Id': validSid }
  });
  assert.equal(delValid.status, 200);

  const afterDel = await postMcp({ jsonrpc: '2.0', id: 6, method: 'ping' }, validSid);
  assert.equal(afterDel.status, 404);

  // 3. tools/list param validation & tools/call schema validation
  const badList = await postMcp({ jsonrpc: '2.0', id: 7, method: 'tools/list', params: { unknown: true } });
  assert.equal(badList.json.error.code, -32602);

  const callToolRpc = async (name, args) => {
    const r = await postMcp({ jsonrpc: '2.0', id: 100, method: 'tools/call', params: { name, arguments: args } });
    assert.equal(r.status, 200);
    return r.json.result;
  };

  // Array coercion blocked on read_file
  const coercedPath = await callToolRpc('read_file', { path: ['package.json'] });
  assert.equal(coercedPath.isError, true);
  assert.match(coercedPath.content[0].text, /expected string/);

  // Unexpected args blocked on consolidated git tool
  const extraGitArg = await callToolRpc('git', { action: 'status', foo: 'bar' });
  assert.equal(extraGitArg.isError, true);
  assert.match(extraGitArg.content[0].text, /Unexpected argument/);

  // 4. isError consistency
  // Partial read_files failure returns valid content with isError: false
  const rfPartial = await callToolRpc('read_files', { paths: ['package.json', 'missing_xyz.txt'] });
  assert.equal(rfPartial.isError, false);
  assert.match(rfPartial.content[0].text, /read_files: 1 succeeded, 1 failed/);
  assert.match(rfPartial.content[0].text, /Not found: missing_xyz\.txt/);
  assert.equal(rfPartial.content[0].text.includes(workDir), false);

  // Total read_files failure returns isError: true
  const rfAllMissing = await callToolRpc('read_files', { paths: ['missing_abc.txt', 'missing_xyz.txt'] });
  assert.equal(rfAllMissing.isError, true);

  const cmdFail = await callToolRpc('execute_command', { command: 'node -e "process.exit(7)"' });
  assert.equal(cmdFail.isError, true);
  assert.match(cmdFail.content[0].text, /Exit code: 7/);

  const badRef = await callToolRpc('git', { action: 'show', ref: 'no_such_ref_999' });
  assert.equal(badRef.isError, true);

  // 5. Input validation & path-leak / secret-hint hardening
  const emptyCmd = await callToolRpc('execute_command', { command: '   ' });
  assert.equal(emptyCmd.isError, true);
  const nonStrCmd = await callToolRpc('execute_command', { command: 123 });
  assert.equal(nonStrCmd.isError, true);
  const negTimeout = await callToolRpc('execute_command', { command: 'echo hi', timeout_ms: -10 });
  assert.equal(negTimeout.isError, true);

  const emptyJob = await callToolRpc('background_job', { action: 'start', command: '' });
  assert.equal(emptyJob.isError, true);
  const badJob = await callToolRpc('background_job', { action: 'start', command: 'no_such_command_xyz_9999' });
  assert.equal(badJob.isError, true);
  const jobListAfterBad = await callToolRpc('background_job', { action: 'list' });
  assert.equal(jobListAfterBad.content[0].text, 'No jobs.');

  const zeroLimit = await callToolRpc('find_files', { pattern: '*.txt', limit: 0 });
  assert.equal(zeroLimit.isError, true);
  const negDepth = await callToolRpc('list_directory', { depth: -1 });
  assert.equal(negDepth.isError, true);
  const hugeDepth = await callToolRpc('list_directory', { depth: 99 });
  assert.equal(hugeDepth.isError, true);

  const emptyWriteFiles = await callToolRpc('write_files', { files: [] });
  assert.equal(emptyWriteFiles.isError, true);

  const dotMkdir = await callToolRpc('create_directory', { path: '.' });
  assert.equal(dotMkdir.isError, true);
  const mk1 = await callToolRpc('create_directory', { path: 'fresh_dir' });
  assert.equal(mk1.isError, false);
  assert.match(mk1.content[0].text, /Created directory fresh_dir/);
  const mk2 = await callToolRpc('create_directory', { path: 'fresh_dir' });
  assert.equal(mk2.isError, false);
  assert.match(mk2.content[0].text, /Directory already exists: fresh_dir/);

  // fetch_url rejects embedded credentials and never echoes them
  const credFetch = await callToolRpc('fetch_url', { url: 'https://alice:secretpass@example.com/' });
  assert.equal(credFetch.isError, true);
  assert.match(credFetch.content[0].text, /embedded credentials/);
  assert.equal(credFetch.content[0].text.includes('secretpass'), false);

  // move_file nonexistent source reports Not found (not root self-move), redacts workDir, excludes secrets from nearby hints
  const moveMissing = await callToolRpc('move_file', { from: 'safe_missing.txt', to: 'dest.txt' });
  assert.equal(moveMissing.isError, true);
  assert.doesNotMatch(moveMissing.content[0].text, /Cannot move the project folder itself/);
  assert.match(moveMissing.content[0].text, /Not found: safe_missing\.txt/);
  assert.match(moveMissing.content[0].text, /safe_sibling\.txt/);
  assert.equal(moveMissing.content[0].text.includes('.env'), false);
  assert.equal(moveMissing.content[0].text.includes('private.key'), false);
  assert.equal(moveMissing.content[0].text.includes('.git'), false);
  assert.equal(moveMissing.content[0].text.includes(workDir), false);

  // Regression (Bug 10): POST /messages with invalid/missing sessionId must return 404 without executing tools
  const badMsgRes = await fetch(`${baseUrl}/messages?sessionId=nonexistent_sse_id`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${masterToken}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'create_directory', arguments: { path: 'should_not_exist' } } })
  });
  assert.equal(badMsgRes.status, 404);
  assert.equal(fs.existsSync(path.join(workDir, 'should_not_exist')), false);

  // 6. MCP Prompts & Resources + Secret Guard on resources/read
  const init2 = await postMcp({ jsonrpc: '2.0', id: 200, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.ok(init2.json.result.capabilities.prompts);
  assert.ok(init2.json.result.capabilities.resources);
  const sid2 = init2.headers.get('mcp-session-id');

  const pList = await postMcp({ jsonrpc: '2.0', id: 201, method: 'prompts/list' }, sid2);
  assert.ok(pList.json.result.prompts.some(p => p.name === 'review-diff'));
  const pGet = await postMcp({ jsonrpc: '2.0', id: 202, method: 'prompts/get', params: { name: 'find-bugs', arguments: { path: 'safe_sibling.txt' } } }, sid2);
  assert.match(pGet.json.result.messages[0].content.text, /safe_sibling\.txt/);

  const rList = await postMcp({ jsonrpc: '2.0', id: 203, method: 'resources/list' }, sid2);
  assert.ok(rList.json.result.resources.some(r => r.uri === 'easymcp://workspace/summary'));
  assert.ok(rList.json.result.resources.some(r => r.name === 'package.json'));
  const rTpl = await postMcp({ jsonrpc: '2.0', id: 204, method: 'resources/templates/list' }, sid2);
  assert.equal(rTpl.json.result.resourceTemplates[0].uriTemplate, 'easymcp://workspace/file/{path}');
  const rReadOk = await postMcp({ jsonrpc: '2.0', id: 205, method: 'resources/read', params: { uri: 'easymcp://workspace/file/safe_sibling.txt' } }, sid2);
  assert.match(rReadOk.json.result.contents[0].text, /safe content/);
  const rReadSecret = await postMcp({ jsonrpc: '2.0', id: 206, method: 'resources/read', params: { uri: 'easymcp://workspace/file/.env' } }, sid2);
  assert.ok(rReadSecret.json.error);
  assert.match(rReadSecret.json.error.message, /Secret Guard/);

  // 7. Read-only batch concurrency + soft-detach slow execute_command to background_job
  const batchRes = await postMcp([
    { jsonrpc: '2.0', id: 210, method: 'ping' },
    { jsonrpc: '2.0', id: 211, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'safe_sibling.txt' } } }
  ], sid2);
  assert.equal(batchRes.status, 200);
  assert.equal(Array.isArray(batchRes.json), true);
  assert.equal(batchRes.json.length, 2);

  const slowCmd = await callToolRpc('execute_command', {
    command: `"${process.execPath}" -e "console.log('DETACH_BEGIN'); setTimeout(()=>{ console.log('DETACH_END'); }, 1500)"`,
    detach_after_ms: 250,
    timeout_ms: 10000
  });
  assert.equal(slowCmd.isError, false);
  assert.match(slowCmd.content[0].text, /detached to background job job#\d+/);
  const detachedId = slowCmd.content[0].text.match(/job#\d+/)?.[0];
  assert.ok(detachedId);
  await callToolRpc('background_job', { action: 'stop', id: detachedId });

  // 8. Duplicate JSON-RPC id coalescing + new-id idempotent edit_file retry
  await callToolRpc('write_file', { path: 'dedup.txt', content: 'alpha\nbeta\ngamma\n' });
  const r1 = await postMcp({
    jsonrpc: '2.0',
    id: 301,
    method: 'tools/call',
    params: { name: 'edit_file', arguments: { path: 'dedup.txt', old_text: 'beta', new_text: 'BETA_1' } }
  }, sid2);
  assert.equal(r1.json.result.isError, false);
  // Same session + same JSON-RPC id replays cached result without failing
  const r1Replay = await postMcp({
    jsonrpc: '2.0',
    id: 301,
    method: 'tools/call',
    params: { name: 'edit_file', arguments: { path: 'dedup.txt', old_text: 'beta', new_text: 'BETA_1' } }
  }, sid2);
  assert.equal(r1Replay.json.result.isError, false);
  assert.match(r1Replay.json.result.content[0].text, /BETA_1/);

  // Brand-new JSON-RPC id with identical edit_file args also returns idempotent success
  const r1NewIdRetry = await postMcp({
    jsonrpc: '2.0',
    id: 302,
    method: 'tools/call',
    params: { name: 'edit_file', arguments: { path: 'dedup.txt', old_text: 'beta', new_text: 'BETA_1' } }
  }, sid2);
  assert.equal(r1NewIdRetry.json.result.isError, false);
  assert.match(r1NewIdRetry.json.result.content[0].text, /idempotent retry/);

  // 9. Client disconnect mid-command promotes process to background_job instead of orphaning it
  const abortCtrl = new AbortController();
  setTimeout(() => abortCtrl.abort(), 250);
  await assert.rejects(
    fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${masterToken}`,
        'Mcp-Session-Id': sid2
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 303,
        method: 'tools/call',
        params: {
          name: 'execute_command',
          arguments: {
            command: `"${process.execPath}" -e "setTimeout(()=>{}, 8000)"`,
            detach_after_ms: 15000,
            timeout_ms: 15000
          }
        }
      }),
      signal: abortCtrl.signal
    })
  );
  await new Promise(r => setTimeout(r, 150));
  const jobsAfterAbort = await callToolRpc('background_job', { action: 'list', active_only: true });
  assert.match(jobsAfterAbort.content[0].text, /job#\d+ \[running/);
  const orphanId = jobsAfterAbort.content[0].text.match(/job#\d+/)?.[0];
  assert.ok(orphanId);
  await callToolRpc('background_job', { action: 'stop', id: orphanId });

  // 10. MCP notifications/progress immediate receipt acknowledgment over SSE
  const progressRes = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${masterToken}`,
      'Mcp-Session-Id': sid2
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 304,
      method: 'tools/call',
      params: {
        name: 'read_file',
        arguments: { path: 'dedup.txt' },
        _meta: { progressToken: 'tok-ack-1' }
      }
    })
  });
  assert.equal(progressRes.status, 200);
  assert.match(String(progressRes.headers.get('content-type') || ''), /text\/event-stream/i);
  const progressBody = await progressRes.text();
  assert.match(progressBody, /"method":"notifications\/progress"/);
  assert.match(progressBody, /"progressToken":"tok-ack-1"/);
  assert.match(progressBody, /"id":304/);

  // 11. Invalid _meta.progressToken types (object/boolean) are ignored cleanly
  const badProgressRes = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${masterToken}`,
      'Mcp-Session-Id': sid2
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 305,
      method: 'tools/call',
      params: {
        name: 'read_file',
        arguments: { path: 'dedup.txt' },
        _meta: { progressToken: { invalid: true } }
      }
    })
  });
  assert.equal(badProgressRes.status, 200);
  const badProgressBody = await badProgressRes.text();
  assert.doesNotMatch(badProgressBody, /"method":"notifications\/progress"/);
  assert.match(badProgressBody, /"id":305/);
});
