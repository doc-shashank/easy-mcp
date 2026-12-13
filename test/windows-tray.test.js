'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { trayWindowTitle } = require('../dashboard/app.js');

test('tray captions use the local panel port, not a port from the label', () => {
  const title = url => trayWindowTitle(new URL(url));
  assert.equal(title('http://127.0.0.1:9494/#easy-mcp-tray=Lab%20One'), 'Easy MCP - Lab One [9494]');
  assert.equal(title('http://127.0.0.1:9495/#easy-mcp-tray=Lab%20One'), 'Easy MCP - Lab One [9495]');
  assert.equal(title('http://127.0.0.1/#easy-mcp-tray=Alpha'), 'Easy MCP - Alpha [80]');
});

test('normal pages, remote pages and ambiguous labels keep the default caption', () => {
  for (const url of [
    'http://127.0.0.1:9494/', 'http://127.0.0.1:9494/?easy-mcp-tray=Alpha',
    'https://127.0.0.1/#easy-mcp-tray=Alpha', 'http://localhost/#easy-mcp-tray=Alpha',
    'http://example.invalid/#easy-mcp-tray=Alpha'
  ]) assert.equal(trayWindowTitle(new URL(url)), '');
  for (const label of [
    '', 'A&easy-mcp-tray=B', 'A%0A', 'A%20', 'A%2FB', '%20A', '<A>', 'A'.repeat(25)
  ]) assert.equal(trayWindowTitle(new URL('http://127.0.0.1/#easy-mcp-tray=' + label)), '');
});

test('only local HEAD /dashboard advertises tray support; the normal page is unchanged', { timeout: 15000 }, async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-tray-'));
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  });
  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  listener.close();
  await once(listener, 'close');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^EASY_MCP_/i.test(key)));
  child = spawn(process.execPath, [path.join(__dirname, '../server/index.js'), '--no-tunnel', '--read-only'], {
    env: { ...env, EASY_MCP_HOME: path.join(temp, 'home'), EASY_MCP_PROJECT: temp,
      EASY_MCP_PORT: String(port), EASY_MCP_TUNNEL: 'none' },
    stdio: 'ignore'
  });

  const url = 'http://127.0.0.1:' + port + '/dashboard';
  let head;
  const end = Date.now() + 8000;
  while (!head && Date.now() < end) {
    if (child.exitCode !== null) assert.fail('Disposable dashboard exited');
    try { head = await fetch(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(1500) }); }
    catch { await delay(50); }
  }
  assert.ok(head, 'Disposable dashboard was not ready');
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('x-easy-mcp-tray'), '1');
  assert.equal(head.headers.get('cache-control'), 'no-store');
  assert.equal(head.headers.get('x-easy-mcp-admin'), null);
  assert.equal(head.headers.get('location'), null);
  assert.equal(await head.text(), '');

  for (const method of ['HEAD', 'GET']) {
    const tunneled = await fetch(url, { method, headers: { 'X-Forwarded-For': '192.0.2.1' } });
    assert.equal(tunneled.status, 404);
    assert.equal(tunneled.headers.get('x-easy-mcp-tray'), null);
  }
  const normal = await fetch(url);
  assert.equal(normal.status, 200);
  assert.equal(normal.headers.get('x-easy-mcp-tray'), null);
  assert.equal((await normal.text()).includes('<title>Easy MCP</title>'), true);
});
