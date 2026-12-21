'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { validateRootAlias, createPathGuard } = require('../../server/security');
const { createTempDir, writeFiles } = require('../helpers/workspace');
const { assertThrowsCode } = require('../helpers/assertions');
const { requireCapability } = require('../helpers/capabilities');

describe('validateRootAlias', () => {
  it('accepts valid aliases and normalizes casing/whitespace', () => {
    assert.equal(validateRootAlias('specs'), 'specs');
    assert.equal(validateRootAlias('docs_2'), 'docs_2');
    assert.equal(validateRootAlias('shared-lib'), 'shared-lib');
    assert.equal(validateRootAlias('  Shared_Lib-1  '), 'shared_lib-1');
    assert.equal(validateRootAlias('A'.repeat(32)), 'a'.repeat(32));
  });

  it('rejects empty, malformed, oversized, and reserved aliases with INVALID_ALIAS', () => {
    const invalid = [
      '', '   ', null, undefined, '-leading', '_leading', '@specs',
      'bad/alias', 'bad\\alias', 'has space', 'a.b', 'a'.repeat(33),
      'default', 'DEFAULT', 'primary', 'Primary'
    ];
    for (const raw of invalid) {
      assertThrowsCode(() => validateRootAlias(raw), 'INVALID_ALIAS');
    }
  });
});

describe('createPathGuard', () => {
  it('resolves @alias and canonical extra-root paths, preserves @scope folders, and blocks escapes/missing roots', (t) => {
    const base = createTempDir(t, 'emcp-pg-');
    const primary = path.join(base, 'primary');
    const specs = path.join(base, 'specs');
    const outside = path.join(base, 'outside');
    const missing = path.join(base, 'does-not-exist');

    writeFiles(primary, {
      '@babel/index.js': 'export const babel = true;\n',
      'a/b.js': 'export const b = 1;\n'
    });
    writeFiles(specs, {
      'file.txt': 'spec\n',
      'sub/file.txt': 'nested\n'
    });
    writeFiles(outside, { 'outside.txt': 'secret\n' });

    const primaryCanon = fs.realpathSync(primary);
    const specsCanon = fs.realpathSync(specs);

    const guard = createPathGuard({
      getProjectRoot: () => primary,
      getExtraRoots: () => [
        { alias: 'specs', path: specs, readOnly: true },
        { alias: 'missing', path: missing, readOnly: false }
      ],
      isSkipJail: () => false,
      isDisableShell: () => true,
      isProtectSecrets: () => true
    });

    assert.equal(guard.resolveInProject('@specs'), specsCanon);
    assert.equal(guard.resolveInProject('@specs/sub/file.txt'), path.join(specsCanon, 'sub', 'file.txt'));
    assert.equal(guard.resolveInProject('@specs\\sub\\file.txt'), path.join(specsCanon, 'sub', 'file.txt'));
    assert.equal(guard.resolveInProject('@SPECS/file.txt'), path.join(specsCanon, 'file.txt'));
    assert.equal(guard.resolveInProject(path.join(specsCanon, 'sub', 'file.txt')), path.join(specsCanon, 'sub', 'file.txt'));

    // Escapes and malformed sub-paths
    assertThrowsCode(() => guard.resolveInProject(path.join(outside, 'outside.txt')), 'PATH_ESCAPE');
    assertThrowsCode(() => guard.resolveInProject('@specs/../outside/outside.txt'), 'PATH_ESCAPE');
    assertThrowsCode(() => guard.resolveInProject('@specs/C:/Windows'), 'INVALID_PATH');
    assertThrowsCode(() => guard.resolveInProject('@specs//etc/passwd'), 'INVALID_PATH');
    assertThrowsCode(() => guard.resolveInProject('foo\0bar'), 'INVALID_PATH');

    // Missing extra root fails closed
    assertThrowsCode(() => guard.resolveInProject('@missing'), 'ROOT_UNAVAILABLE');
    assertThrowsCode(() => guard.resolveInProject('@missing/sub/file.txt'), 'ROOT_UNAVAILABLE');

    // Read-only enforcement on write
    assertThrowsCode(() => guard.resolveInProject('@specs/file.txt', { write: true }), 'READ_ONLY');

    // Non-matching @scope folder resolves inside primaryRoot
    assert.equal(guard.resolveInProject('@babel/index.js'), path.join(primaryCanon, '@babel', 'index.js'));
    assert.equal(guard.relOf(path.join(primaryCanon, '@babel', 'index.js')), '@babel/index.js');

    // relOf & isWorkspaceRoot
    assert.equal(guard.relOf(path.join(primaryCanon, 'a', 'b.js')), 'a/b.js');
    assert.equal(guard.relOf(specsCanon), '@specs');
    assert.equal(guard.relOf(path.join(specsCanon, 'a', 'b.js')), '@specs/a/b.js');

    assert.equal(guard.isWorkspaceRoot(primaryCanon), true);
    assert.equal(guard.isWorkspaceRoot(specsCanon), true);
    assert.equal(guard.isWorkspaceRoot(path.join(specsCanon, 'sub')), false);
    assert.equal(guard.isWorkspaceRoot(outside), false);
  });

  it('fails closed when primaryRoot is unset or missing on disk', (t) => {
    const base = createTempDir(t, 'emcp-pg-missing-');
    const missingPrimary = path.join(base, 'deleted');
    const liveExtra = path.join(base, 'live');
    writeFiles(base, { 'parent-secret.txt': 'TOP_SECRET\n' });
    writeFiles(liveExtra, { 'ok.txt': 'ok\n' });

    const unsetGuard = createPathGuard({
      getProjectRoot: () => '',
      isSkipJail: () => false,
      isDisableShell: () => true,
      isProtectSecrets: () => true
    });
    assertThrowsCode(() => unsetGuard.resolveInProject('.'), 'NO_ACTIVE_FOLDER');

    const missingGuard = createPathGuard({
      getProjectRoot: () => missingPrimary,
      getExtraRoots: () => [{ alias: 'live', path: liveExtra, readOnly: true }],
      isSkipJail: () => false,
      isDisableShell: () => true,
      isProtectSecrets: () => true
    });
    assertThrowsCode(() => missingGuard.resolveInProject('.'), 'ROOT_UNAVAILABLE');
    assertThrowsCode(() => missingGuard.resolveInProject('parent-secret.txt'), 'ROOT_UNAVAILABLE');
    assert.equal(missingGuard.resolveInProject('@live/ok.txt'), path.join(fs.realpathSync(liveExtra), 'ok.txt'));
    assertThrowsCode(() => missingGuard.resolveInProject('@live/x.txt', { write: true }), 'READ_ONLY');
  });

  it('rejects file symlink escapes inside a mounted extra root', (t) => {
    if (!requireCapability(t, 'fileSymlink')) return;
    const base = createTempDir(t, 'emcp-pg-sym-');
    const primary = path.join(base, 'primary');
    const specs = path.join(base, 'specs');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(primary, { recursive: true });
    fs.mkdirSync(specs, { recursive: true });
    writeFiles(outside, { 'secret.txt': 'TOP_SECRET\n' });
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(specs, 'escape-link.txt'), 'file');

    const guard = createPathGuard({
      getProjectRoot: () => primary,
      getExtraRoots: () => [{ alias: 'specs', path: specs, readOnly: true }],
      isSkipJail: () => false,
      isDisableShell: () => true,
      isProtectSecrets: () => true
    });

    assertThrowsCode(() => guard.resolveInProject('@specs/escape-link.txt'), 'PATH_ESCAPE');
  });

  it('detects directory symlink/junction aliasing to a secret directory', (t) => {
    if (!requireCapability(t, 'dirSymlink')) return;
    const dir = createTempDir(t, 'emcp-pg-junc-');
    writeFiles(dir, { '.ssh/id_rsa': 'PRIVATE\n' });
    fs.symlinkSync(path.join(dir, '.ssh'), path.join(dir, 'public_alias'), process.platform === 'win32' ? 'junction' : 'dir');

    const guard = createPathGuard({
      getProjectRoot: () => dir,
      isSkipJail: () => false,
      isDisableShell: () => true,
      isProtectSecrets: () => true
    });

    const aliased = guard.resolveInProject('public_alias/id_rsa');
    assert.equal(guard.isSensitivePath(aliased), true);
    assertThrowsCode(() => guard.assertNotSensitive(aliased), 'SECRET_GUARD');
  });

  it('rejects Windows NTFS alternate data streams and trailing dots or spaces', (t) => {
    if (process.platform !== 'win32') {
      t.skip('Windows NTFS path guard is win32-only');
      return;
    }
    const dir = createTempDir(t, 'emcp-pg-win32-');
    writeFiles(dir, { 'ok.txt': 'ok\n' });
    const guard = createPathGuard({
      getProjectRoot: () => dir,
      isSkipJail: () => false,
      isDisableShell: () => true,
      isProtectSecrets: () => true
    });

    assertThrowsCode(() => guard.resolveInProject('ok.txt:hidden'), 'INVALID_PATH');
    assertThrowsCode(() => guard.resolveInProject('sub/file.txt:$DATA'), 'INVALID_PATH');
    assertThrowsCode(() => guard.resolveInProject('ok.txt.'), 'INVALID_PATH');
    assertThrowsCode(() => guard.resolveInProject('ok.txt '), 'INVALID_PATH');
    assertThrowsCode(() => guard.resolveInProject('sub /file.txt'), 'INVALID_PATH');
  });

  it('blocks writes through dangling symlinks pointing outside the workspace root', (t) => {
    if (!requireCapability(t, 'fileSymlink')) return;
    const base = createTempDir(t, 'emcp-pg-dangle-');
    const primary = path.join(base, 'primary');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(primary, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    // Target does NOT exist yet on disk -> exercises resolveCanonicalPath dangling-symlink hop
    fs.symlinkSync(path.join(outside, 'future-secret.txt'), path.join(primary, 'dangling-link.txt'), 'file');

    const guard = createPathGuard({
      getProjectRoot: () => primary,
      isSkipJail: () => false,
      isDisableShell: () => true,
      isProtectSecrets: () => true
    });

    assertThrowsCode(() => guard.resolveInProject('dangling-link.txt', { write: true }), 'PATH_ESCAPE');
  });
});
