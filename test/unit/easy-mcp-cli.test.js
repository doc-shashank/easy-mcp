'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  isNewerSemver,
  parseCliArgs,
  buildRestartArgs
} = require('../../easy-mcp');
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

  it('buildRestartArgs strips --rotate-token and replaces --port with the resolved port', () => {
    assert.deepEqual(
      buildRestartArgs(['./proj', '--port', '9494', '--rotate-token', '--no-open'], 9501),
      ['./proj', '--no-open', '--port', '9501']
    );
  });
});
