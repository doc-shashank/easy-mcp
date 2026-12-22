'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  safeEqual,
  isSensitiveRelPath,
  hasGitInternalSegment,
  isPrivateHost,
  getClientRateKey,
  isLoopbackHost,
  hasTunnelHeaders,
  isLocalAdminRequest,
  hostAllowed,
  buildSafeChildEnv
} = require('../../server/security');
const { parsePresetCommand, validatePresetEntry } = require('../../server/presets');
const { assertThrowsCode } = require('../helpers/assertions');

describe('security primitives', () => {
  it('safeEqual compares non-empty secrets in constant time and rejects empty/mismatched values', () => {
    assert.equal(safeEqual('secret-token-123', 'secret-token-123'), true);
    assert.equal(safeEqual('secret-token-123', 'secret-token-124'), false);
    assert.equal(safeEqual('short', 'longer-string'), false);
    assert.equal(safeEqual('', ''), false);
    assert.equal(safeEqual(null, null), false);
  });

  it('isSensitiveRelPath blocks secret files and allows safe templates and public keys', () => {
    const blocked = [
      '.env',
      '.env.local',
      '.env.production',
      'config/.env.staging',
      '.npmrc',
      '.pypirc',
      '.netrc',
      'id_rsa',
      'keys/id_ed25519',
      'certs/tls.key',
      'certs/cert.pem',
      'certs/store.p12',
      '.ssh/config',
      '.ssh/authorized_keys',
      '.aws/credentials',
      'sub/.env.:secretStream',
      'sub/.env.  ',
      '.ENV.'
    ];
    for (const p of blocked) {
      assert.equal(isSensitiveRelPath(p), true, `Expected sensitive: ${p}`);
    }

    const allowed = [
      '.env.example',
      '.env.sample',
      '.env.template',
      '.env.dist',
      '.env.defaults',
      '.env.schema',
      'keys/id_rsa.pub',
      'deploy.pub',
      'src/index.js',
      ''
    ];
    for (const p of allowed) {
      assert.equal(isSensitiveRelPath(p), false, `Expected safe: ${p}`);
    }
  });

  it('hasGitInternalSegment detects .git, .gitmodules, .gitattributes and trailing-dot variants', () => {
    assert.equal(hasGitInternalSegment('.git/config'), true);
    assert.equal(hasGitInternalSegment('nested/.GIT./hooks/pre-commit'), true);
    assert.equal(hasGitInternalSegment('.gitmodules'), true);
    assert.equal(hasGitInternalSegment('.gitattributes'), true);
    assert.equal(hasGitInternalSegment('.gitignore'), false);
    assert.equal(hasGitInternalSegment('src/git.js'), false);
  });

  it('isPrivateHost blocks loopback, RFC1918, CGNAT, link-local, ULA, IPv4-mapped IPv6, NAT64, and internal hostnames', () => {
    const blocked = [
      '',
      'localhost',
      'api.localhost',
      'printer.local',
      'metadata.internal',
      '0.0.0.0',
      '127.0.0.1',
      '127.255.255.254',
      '10.0.0.1',
      '100.64.0.1',
      '100.127.255.254',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '198.18.0.1',
      '224.0.0.1',
      '240.0.0.1',
      '::',
      '::1',
      '[::1]',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.5',
      '64:ff9b::10.0.0.1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1%eth0',
      'ff02::1',
      '2001:db8::1'
    ];
    for (const h of blocked) {
      assert.equal(isPrivateHost(h), true, `Expected private host blocked: ${h}`);
    }

    const allowed = [
      '1.1.1.1',
      '8.8.8.8',
      '93.184.216.34',
      '172.32.0.1',
      '100.63.255.255',
      '2606:2800:220:1:248:1893:25c8:1946',
      '::ffff:93.184.216.34',
      'example.com',
      'docs.nodejs.org'
    ];
    for (const h of allowed) {
      assert.equal(isPrivateHost(h), false, `Expected public host allowed: ${h}`);
    }
  });

  it('hostAllowed and isLocalAdminRequest validate loopback, dual tunnel hosts, and proxy headers', () => {
    assert.equal(isLoopbackHost('127.0.0.1:9494', 9494), true);
    assert.equal(isLoopbackHost('localhost:9494', 9494), true);
    assert.equal(isLoopbackHost('[::1]:9494', 9494), true);
    assert.equal(isLoopbackHost('127.0.0.1:8080', 9494), false);

    assert.equal(hasTunnelHeaders({ headers: { 'cf-connecting-ip': '203.0.113.5' } }), true);
    assert.equal(hasTunnelHeaders({ headers: { 'tailscale-user-login': 'alice@example.com' } }), true);
    assert.equal(hasTunnelHeaders({ headers: { 'x-forwarded-for': '198.51.100.1' } }), true);
    assert.equal(hasTunnelHeaders({ headers: {} }), false);

    assert.equal(isLocalAdminRequest({ headers: { host: '127.0.0.1:9494' } }, 9494), true);
    assert.equal(isLocalAdminRequest({ headers: { host: '127.0.0.1:9494', 'cf-connecting-ip': '1.2.3.4' } }, 9494), false);

    const dual = ['https://cf-demo.trycloudflare.com', 'https://box.tailnet.ts.net'];
    assert.equal(hostAllowed({ headers: { host: '127.0.0.1:9494' } }, 9494, dual), true);
    assert.equal(hostAllowed({ headers: { host: 'cf-demo.trycloudflare.com' } }, 9494, dual), true);
    assert.equal(hostAllowed({ headers: { host: 'box.tailnet.ts.net' } }, 9494, dual), true);
    assert.equal(hostAllowed({ headers: { host: 'evil.example.com' } }, 9494, dual), false);
    assert.equal(hostAllowed({ headers: {} }, 9494, dual), false);
  });

  it('getClientRateKey prioritizes tunnel identity headers before socket IP', () => {
    assert.equal(getClientRateKey({ headers: { 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '1.1.1.1' } }), 'cf:203.0.113.9');
    assert.equal(getClientRateKey({ headers: { 'tailscale-user-login': 'dev@tailnet' } }), 'ts:dev@tailnet');
    assert.equal(getClientRateKey({ headers: { 'x-forwarded-for': '198.51.100.1, 10.0.0.1' } }), 'xff:198.51.100.1');
    assert.equal(getClientRateKey({ headers: {}, socket: { remoteAddress: '127.0.0.1' } }), 'ip:127.0.0.1');
  });

  it('buildSafeChildEnv strips all EASY_MCP_* variables case-insensitively', () => {
    const scrubbed = buildSafeChildEnv({
      PATH: '/usr/bin',
      LOCALAPPDATA: 'C:\\Users\\Test\\AppData\\Local',
      EASY_MCP_TOKEN: 'secret_token',
      easy_mcp_home: '/tmp/home',
      EASY_MCP_PORT: '9494',
      CUSTOM_VAR: 'keep',
      UNDEF_VAR: undefined
    });
    assert.equal(scrubbed.PATH, '/usr/bin');
    assert.equal(scrubbed.LOCALAPPDATA, 'C:\\Users\\Test\\AppData\\Local');
    assert.equal(scrubbed.CUSTOM_VAR, 'keep');
    assert.equal('EASY_MCP_TOKEN' in scrubbed, false);
    assert.equal('easy_mcp_home' in scrubbed, false);
    assert.equal('EASY_MCP_PORT' in scrubbed, false);
    assert.equal('UNDEF_VAR' in scrubbed, false);
  });

  it('parsePresetCommand tokenizes shell:false commands and rejects shell metacharacters with INVALID_PRESET', () => {
    assert.deepEqual(parsePresetCommand('npm test'), ['npm', 'test']);
    assert.deepEqual(parsePresetCommand('node -e "console.log(\\"hi\\")"'), ['node', '-e', 'console.log("hi")']);
    assert.deepEqual(parsePresetCommand("pytest -k 'unit test'"), ['pytest', '-k', 'unit test']);
    assert.deepEqual(parsePresetCommand('node C:\\proj\\run.js'), ['node', 'C:\\proj\\run.js']);

    const badCases = [
      '',
      '   ',
      'npm test && whoami',
      'a; b',
      'a | b',
      'a > out.txt',
      'a < in.txt',
      'echo `id`',
      'echo $(id)',
      '"unclosed',
      "'unclosed",
      'line1\nline2'
    ];
    for (const bad of badCases) {
      assertThrowsCode(() => parsePresetCommand(bad), 'INVALID_PRESET');
    }
  });

  it('validatePresetEntry validates preset names, metadata, shell-binary confirmation, and argv bounds', () => {
    assert.deepEqual(validatePresetEntry('test:unit', ['node', '--test']), { name: 'test:unit', argv: ['node', '--test'] });
    assert.deepEqual(
      validatePresetEntry('lint', { argv: ['npm', 'run', 'lint'], description: 'Run ESLint', cwd: '@web/app', readOnly: true }, { strict: true }),
      { name: 'lint', argv: ['npm', 'run', 'lint'], description: 'Run ESLint', cwd: '@web/app', readOnly: true }
    );
    assertThrowsCode(() => validatePresetEntry('bad name!', ['node']), 'INVALID_PRESET');
    assertThrowsCode(() => validatePresetEntry('ok', []), 'INVALID_PRESET');
    assertThrowsCode(() => validatePresetEntry('ok', ['line1\nline2']), 'INVALID_PRESET');
    assertThrowsCode(() => validatePresetEntry('bad-desc', { argv: ['node', '-v'], description: 'a\nb' }), 'INVALID_PRESET');
    assertThrowsCode(() => validatePresetEntry('bad-cwd', { argv: ['node', '-v'], cwd: 'a\nb' }), 'INVALID_PRESET');
    assertThrowsCode(() => validatePresetEntry('sh-unconfirmed', { argv: ['bash', '-c', 'echo hi'] }, { strict: true }), 'SHELL_BINARY_UNCONFIRMED');
    assertThrowsCode(() => validatePresetEntry('ps-unconfirmed', { argv: ['powershell.exe', '-Command', 'Get-Date'] }, { strict: true }), 'SHELL_BINARY_UNCONFIRMED');
    assert.deepEqual(
      validatePresetEntry('sh-confirmed', { argv: ['bash', '-c', 'echo hi'], allowShellBinary: true }, { strict: true }),
      { name: 'sh-confirmed', argv: ['bash', '-c', 'echo hi'], allowShellBinary: true }
    );
  });
});
