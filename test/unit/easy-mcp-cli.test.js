'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  isNewerSemver,
  parseCliArgs,
  buildRestartArgs,
  loadToken
} = require('../../easy-mcp');
const { createTempDir } = require('../helpers/workspace');
const { assertThrowsCode } = require('../helpers/assertions');

describe('easy-mcp launcher CLI parsing and helpers', () => {
  it('isNewerSemver compares major, minor, patch, v-prefix, and prerelease suffixes accurately', () => {
    assert.equal(isNewerSemver('2.8.0', '2.7.1'), true);
    assert.equal(isNewerSemver('v3.0.0', '2.7.1'), true);
    assert.equal(isNewerSemver('2.7.2', '2.7.1'), true);
    assert.equal(isNewerSemver('2.7.1', '2.7.1'), false);
    assert.equal(isNewerSemver('2.7.0', '2.7.1'), false);
    assert.equal(isNewerSemver('1.9.9', '2.0.0'), false);
    assert.equal(isNewerSemver('2.8.0-beta.1', '2.7.1'), true);
  });

  it('parseCliArgs parses positional folder, value flags, tunnel modes, and security flags', () => {
    const cwd = path.resolve('C:/work/base');
    const parsed = parseCliArgs([
      '--port', '8123',
      '--token', 'custom_token_12345',
      '--funnel',
      '--no-open',
      '--read-only',
      '--enable-shell',
      '--allow-secrets',
      './my-app'
    ], cwd);

    assert.equal(parsed.port, 8123);
    assert.equal(parsed.token, 'custom_token_12345');
    assert.equal(parsed.tunnelMode, 'funnel');
    assert.equal(parsed.noOpen, true);
    assert.equal(parsed.readOnly, true);
    assert.equal(parsed.enableShell, true);
    assert.equal(parsed.allowSecrets, true);
    assert.equal(parsed.projectDir, path.resolve(cwd, './my-app'));
  });

  it('parseCliArgs prioritizes --no-tunnel over --funnel/--cloudflare and rejects invalid ports', () => {
    const res = parseCliArgs(['--funnel', '--no-tunnel'], process.cwd());
    assert.equal(res.noTunnel, true);
    assert.equal(res.tunnelMode, 'none');

    assertThrowsCode(() => parseCliArgs(['--port', '0']), 'INVALID_PORT');
    assertThrowsCode(() => parseCliArgs(['--port', '70000']), 'INVALID_PORT');
    assertThrowsCode(() => parseCliArgs(['--port', 'abc']), 'INVALID_PORT');
  });

  it('parseCliArgs parses status/stop subcommands and headless flags', () => {
    const st = parseCliArgs(['status'], process.cwd());
    assert.equal(st.command, 'status');
    assert.equal(st.projectArg, '');

    const stop = parseCliArgs(['stop'], process.cwd());
    assert.equal(stop.command, 'stop');
    assert.equal(stop.projectArg, '');

    const hl = parseCliArgs(['--headless', '--port', '9500', '--no-tunnel'], process.cwd());
    assert.equal(hl.command, '');
    assert.equal(hl.headless, true);
    assert.equal(hl.headlessChild, false);
    assert.equal(hl.port, 9500);
    assert.equal(hl.noTunnel, true);

    const bg = parseCliArgs(['--background', '--headless-child'], process.cwd());
    assert.equal(bg.headless, true);
    assert.equal(bg.headlessChild, true);
  });

  it('buildRestartArgs strips --rotate-token and replaces --port with the resolved port', () => {
    assert.deepEqual(
      buildRestartArgs(['./proj', '--port', '9494', '--rotate-token', '--no-open'], 9501),
      ['./proj', '--no-open', '--port', '9501']
    );
  });

  it('loadToken resolves CLI/env overrides, keys.json precedence, legacy token fallback, fresh generation, and --rotate-token', (t) => {
    const homeDir = createTempDir(t, 'emcp-cli-tok-');

    // 1. CLI --token & EASY_MCP_TOKEN env overrides return explicit: true
    assert.deepEqual(loadToken({ argv: ['--token', 'cli_token_123456'], env: {}, homeDir }), { token: 'cli_token_123456', explicit: true });
    assert.deepEqual(loadToken({ argv: [], env: { EASY_MCP_TOKEN: 'env_token_123456' }, homeDir }), { token: 'env_token_123456', explicit: true });

    // 2. Missing files generate a fresh 48-char hex token and persist to token file
    const fresh = loadToken({ argv: [], env: {}, homeDir });
    assert.equal(fresh.explicit, false);
    assert.match(fresh.token, /^[a-f0-9]{48}$/);
    assert.equal(fs.readFileSync(path.join(homeDir, 'token'), 'utf8').trim(), fresh.token);

    // 3. Subsequent load reads persisted legacy token file
    assert.deepEqual(loadToken({ argv: [], env: {}, homeDir }), { token: fresh.token, explicit: false });

    // 4. keys.json activeKeyId takes precedence over legacy token file
    const keyStore = {
      activeKeyId: 'key_primary',
      keys: [
        { id: 'key_other', name: 'Other', token: 'other_saved_token_123456', createdAt: '2026-01-01T00:00:00.000Z' },
        { id: 'key_primary', name: 'Primary', token: 'primary_saved_token_123456', createdAt: '2026-01-01T00:00:00.000Z' }
      ]
    };
    fs.writeFileSync(path.join(homeDir, 'keys.json'), JSON.stringify(keyStore, null, 2), 'utf8');
    assert.deepEqual(loadToken({ argv: [], env: {}, homeDir }), { token: 'primary_saved_token_123456', explicit: false });

    // 5. --rotate-token removes OAuth files, rotates token file, and updates active entry in keys.json
    fs.writeFileSync(path.join(homeDir, 'oauth-tokens.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(homeDir, 'oauth-clients.json'), '{}', 'utf8');
    const rotated = loadToken({ argv: ['--rotate-token'], env: {}, homeDir });
    assert.equal(rotated.explicit, false);
    assert.notEqual(rotated.token, 'primary_saved_token_123456');
    assert.equal(fs.existsSync(path.join(homeDir, 'oauth-tokens.json')), false);
    assert.equal(fs.existsSync(path.join(homeDir, 'oauth-clients.json')), false);
    assert.equal(fs.readFileSync(path.join(homeDir, 'token'), 'utf8').trim(), rotated.token);
    const updatedKeys = JSON.parse(fs.readFileSync(path.join(homeDir, 'keys.json'), 'utf8'));
    assert.equal(updatedKeys.keys.find(k => k.id === 'key_primary').token, rotated.token);
  });
});
