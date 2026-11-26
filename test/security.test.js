'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  isSensitiveRelPath,
  createPathGuard,
  createRateLimiter
} = require('../server/security');
const { createSnapshotStore } = require('../server/snapshots');
const { createToolRegistry } = require('../server/tools');

function makeTempProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-sec-'));
}

function makeHarness(rootDir, { protectSecrets = true, disableShell = true, readOnly = false, skipJail = false } = {}) {
  let root = rootDir;
  let seq = 0;
  const state = { protectSecrets, disableShell, readOnly, skipJail };
  const pathGuard = createPathGuard({
    getProjectRoot: () => root,
    isSkipJail: () => state.skipJail,
    isDisableShell: () => state.disableShell,
    isProtectSecrets: () => state.protectSecrets
  });
  const snapshots = createSnapshotStore({
    pathGuard,
    getProjectRoot: () => root,
    pushServerLog: () => {}
  });
  const registry = createToolRegistry({
    pathGuard,
    snapshots,
    getProjectRoot: () => root,
    setProjectAsync: async (p) => { root = path.resolve(p); return root; },
    isReadOnly: () => state.readOnly,
    isDisableShell: () => state.disableShell,
    isSkipJail: () => state.skipJail,
    isProtectSecrets: () => state.protectSecrets,
    getDisabledTools: () => new Set(),
    loadPresets: () => ({}),
    nextCallId: () => ++seq,
    onCallStarted: () => {},
    onCallCompleted: () => {}
  });
  return { state, pathGuard, snapshots, registry };
}

test('isSensitiveRelPath blocks secrets and permits safe templates/public keys', () => {
  const blocked = [
    '.env',
    '.env.local',
    '.env.production',
    'config/.env.staging',
    '.npmrc',
    'id_rsa',
    'keys/id_ed25519',
    'certs/tls.key',
    'certs/cert.pem',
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
    'src/index.js'
  ];
  for (const p of allowed) {
    assert.equal(isSensitiveRelPath(p), false, `Expected safe: ${p}`);
  }
});

test('isSensitivePath detects symlink / junction aliasing to secret directory', (t) => {
  const dir = makeTempProject();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(dir, '.ssh'));
  fs.writeFileSync(path.join(dir, '.ssh', 'id_rsa'), 'PRIVATE');
  const linkPath = path.join(dir, 'public_alias');
  try {
    fs.symlinkSync(path.join(dir, '.ssh'), linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    if (err && err.code === 'EPERM') return;
    throw err;
  }
  const { pathGuard } = makeHarness(dir);
  const aliased = pathGuard.resolveInProject('public_alias/id_rsa');
  assert.equal(pathGuard.isSensitivePath(aliased), true);
  assert.throws(() => pathGuard.assertNotSensitive(aliased), /Secret Guard/);
});

test('file mutation tools enforce Secret Guard and respect PROTECT_SECRETS=false', async (t) => {
  const dir = makeTempProject();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(dir, '.env'), 'SECRET=super_secret\n');
  fs.writeFileSync(path.join(dir, 'safe.txt'), 'hello\n');
  fs.mkdirSync(path.join(dir, '.aws'));
  fs.writeFileSync(path.join(dir, '.aws', 'credentials'), '[default]\naws_secret_access_key=abc\n');

  const { state, registry, snapshots } = makeHarness(dir);

  // move_file bypass attempts
  await assert.rejects(
    registry.callTool('move_file', { from: '.env', to: 'env_tmp.txt' }),
    /Secret Guard/
  );
  assert.equal(fs.existsSync(path.join(dir, '.env')), true);
  assert.equal(fs.existsSync(path.join(dir, 'env_tmp.txt')), false);

  await assert.rejects(
    registry.callTool('move_file', { from: 'safe.txt', to: '.env' }),
    /Secret Guard/
  );
  assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), 'SECRET=super_secret\n');
  assert.equal(fs.readFileSync(path.join(dir, 'safe.txt'), 'utf8'), 'hello\n');

  // Directory-move smuggling (.aws -> aws_bak)
  await assert.rejects(
    registry.callTool('move_file', { from: '.aws', to: 'aws_bak' }),
    /Secret Guard/
  );
  assert.equal(fs.existsSync(path.join(dir, '.aws', 'credentials')), true);
  assert.equal(fs.existsSync(path.join(dir, 'aws_bak')), false);

  // write_file blocked without mutating or snapshotting secret content
  await assert.rejects(
    registry.callTool('write_file', { path: '.env', content: 'OVERWRITTEN=1\n' }),
    /Secret Guard/
  );
  assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), 'SECRET=super_secret\n');
  assert.equal(snapshots.getSnapshotMeta(4).canRevert, false);

  // write_files atomic pre-validation prevents partial creation
  await assert.rejects(
    registry.callTool('write_files', {
      files: [
        { path: 'ok.txt', content: 'should not be written' },
        { path: '.env', content: 'HACKED=1' }
      ]
    }),
    /Secret Guard/
  );
  assert.equal(fs.existsSync(path.join(dir, 'ok.txt')), false);

  // delete_file blocked
  await assert.rejects(
    registry.callTool('delete_file', { path: '.env' }),
    /Secret Guard/
  );
  assert.equal(fs.existsSync(path.join(dir, '.env')), true);

  // create_directory on .ssh blocked
  await assert.rejects(
    registry.callTool('create_directory', { path: '.ssh/keys' }),
    /Secret Guard/
  );
  assert.equal(fs.existsSync(path.join(dir, '.ssh')), false);

  // Disabling Protect Secrets allows the same mutations
  state.protectSecrets = false;
  await registry.callTool('write_file', { path: '.env', content: 'UPDATED=1\n' });
  assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), 'UPDATED=1\n');
  await registry.callTool('move_file', { from: '.env', to: 'env_tmp.txt' });
  assert.equal(fs.existsSync(path.join(dir, 'env_tmp.txt')), true);
  await registry.callTool('delete_file', { path: 'env_tmp.txt' });
  assert.equal(fs.existsSync(path.join(dir, 'env_tmp.txt')), false);
});

test('createRateLimiter enforces per-key, global anti-spoofing, Retry-After, expiry, and maxKeys', async () => {
  const limiter = createRateLimiter({ windowMs: 80, maxPerKey: 2, maxGlobal: 4, maxKeys: 3 });

  assert.equal(limiter.consume('ip1').allowed, true);
  assert.equal(limiter.consume('ip1').allowed, true);
  const blockedKey = limiter.consume('ip1');
  assert.equal(blockedKey.allowed, false);
  assert.ok(blockedKey.retryAfterSec >= 1);

  // Different keys share global cap (prevents X-Forwarded-For spoofing)
  assert.equal(limiter.consume('ip2').allowed, true);
  assert.equal(limiter.consume('ip3').allowed, true);
  const blockedGlobal = limiter.consume('ip4');
  assert.equal(blockedGlobal.allowed, false);
  assert.ok(blockedGlobal.retryAfterSec >= 1);

  // Bounded bucket cardinality
  assert.ok(limiter._size() <= 3);

  // Window expiry restores quota
  await new Promise(r => setTimeout(r, 110));
  limiter.prune();
  assert.equal(limiter.consume('ip1').allowed, true);
  assert.ok(limiter._size() <= 3);
});
