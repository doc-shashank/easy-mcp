'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createPathGuard, realpathOrAncestor } = require('../../server/security/path-guard');
const { createFolderPicker } = require('../../server/folder-picker');
const cli = require('../../easy-mcp');
const { writeMockToolBinary } = require('../helpers/fixtures');
const { createTempDir } = require('../helpers/workspace');
const { assertThrowsCode } = require('../helpers/assertions');

const ROOT_DIR = path.resolve(__dirname, '..', '..');

describe('Phase 0 [Group B] — Security, Path Guard, Folder Picker, CLI & Cross-Platform (#10–#14)', () => {
  it('[#10] uses fs.realpathSync.native consistently on win32 to normalize 8.3 short paths in path-guard', (t) => {
    const dir = createTempDir(t, 'emcp-pg-native-');
    const file = path.join(dir, 'hello.txt');
    fs.writeFileSync(file, 'ok\n');

    if (process.platform === 'win32' && typeof fs.realpathSync.native === 'function') {
      const origNative = fs.realpathSync.native;
      let nativeCalls = 0;
      fs.realpathSync.native = function patchedNative(p, opts) {
        nativeCalls++;
        return origNative.call(fs, p, opts);
      };
      try {
        realpathOrAncestor(file);
        assert.ok(
          nativeCalls >= 1,
          'realpathOrAncestor must call fs.realpathSync.native on win32 to expand 8.3 short paths'
        );

        nativeCalls = 0;
        const guard = createPathGuard({ getProjectRoot: () => dir, isSkipJail: () => false, isDisableShell: () => true, isProtectSecrets: () => true });
        const resolved = guard.resolveInProject('hello.txt');
        assert.ok(resolved);
        assert.ok(
          nativeCalls >= 2,
          `createPathGuard primary root and target resolution must use fs.realpathSync.native on win32 (saw ${nativeCalls} calls)`
        );
      } finally {
        fs.realpathSync.native = origNative;
      }
    } else {
      // On non-win32 CI, ensure path-guard routes canonicalization through a win32 native helper
      const src = fs.readFileSync(path.join(ROOT_DIR, 'server', 'security', 'path-guard.js'), 'utf8');
      assert.match(
        src,
        /function\s+realpathCanonical\s*\(/,
        'path-guard.js must define realpathCanonical() preferring fs.realpathSync.native on win32'
      );
    }
  });

  it('[#11] rejects Windows drive-letter subpaths inside mounted @alias roots unconditionally across all platforms', (t) => {
    const primary = createTempDir(t, 'emcp-pg-prim-');
    const extra = createTempDir(t, 'emcp-pg-extra-');
    const guard = createPathGuard({
      getProjectRoot: () => primary,
      getExtraRoots: () => [{ alias: 'shared', path: extra, readOnly: false }],
      isSkipJail: () => false,
      isDisableShell: () => true,
      isProtectSecrets: () => true
    });

    assertThrowsCode(() => guard.resolveInProject('@shared/C:/Windows/win.ini'), 'INVALID_PATH');

    // Verify the drive-letter rejection is not gated on process.platform === 'win32'
    const src = fs.readFileSync(path.join(ROOT_DIR, 'server', 'security', 'path-guard.js'), 'utf8');
    assert.equal(
      /process\.platform\s*===\s*['"]win32['"]\s*&&\s*\/\^\[a-zA-Z\]:\/\.test\(sub\)/.test(src),
      false,
      'Drive-letter check inside @alias must apply on POSIX as well as win32'
    );
  });

  it('[#12] keeps folder-picker timeout timer referenced (does not call timer.unref())', async () => {
    let unrefCalled = false;
    const origSetTimeout = global.setTimeout;
    global.setTimeout = function patchedSetTimeout(fn, delay, ...args) {
      const handle = origSetTimeout.call(global, fn, delay, ...args);
      const origUnref = handle.unref;
      if (typeof origUnref === 'function') {
        handle.unref = function spyUnref() {
          unrefCalled = true;
          return origUnref.call(this);
        };
      }
      return handle;
    };

    try {
      const picker = createFolderPicker({
        platform: 'win32',
        spawnFn: () => {
          const ch = new EventEmitter();
          ch.stdout = new EventEmitter();
          ch.stderr = new EventEmitter();
          ch.killed = false;
          ch.kill = () => { ch.killed = true; };
          return ch;
        }
      });

      const res = await picker.pickFolderNative(os.tmpdir(), { timeoutMs: 40 });
      assert.equal(res.status, 'timeout');
      assert.equal(
        unrefCalled,
        false,
        'folder-picker timeout timer must NOT call timer.unref() or the event loop may exit prematurely'
      );
    } finally {
      global.setTimeout = origSetTimeout;
    }
  });

  it('[#13] ignores single-dash flags in findPositionalArg and supports --help/-h/help and --version/-v in parseCliArgs', () => {
    assert.equal(cli.findPositionalArg(['-h']), '', 'Single-dash -h must not be treated as a positional folder');
    assert.equal(cli.findPositionalArg(['-v']), '', 'Single-dash -v must not be treated as a positional folder');
    assert.equal(cli.findPositionalArg(['-x', './my-repo']), './my-repo', 'Positional folder after single-dash flag should still be found');

    assert.equal(typeof cli.formatHelpText, 'function', 'easy-mcp.js should export formatHelpText()');
    assert.match(cli.formatHelpText('3.0.1'), /Easy MCP v3\.0\.1/);
    assert.match(cli.formatHelpText('3.0.1'), /--version/);
    assert.match(cli.formatHelpText('3.0.1'), /--help/);

    assert.equal(cli.parseCliArgs(['--help']).command, 'help');
    assert.equal(cli.parseCliArgs(['-h']).command, 'help');
    assert.equal(cli.parseCliArgs(['help']).command, 'help');
    assert.equal(cli.parseCliArgs(['--version']).command, 'version');
    assert.equal(cli.parseCliArgs(['-v']).command, 'version');

    // --help / --version should not fail even when an invalid --port precedes them
    assert.equal(cli.parseCliArgs(['--port', 'invalid', '--help']).command, 'help');
    assert.equal(cli.parseCliArgs(['--port', 'invalid', '--version']).command, 'version');
  });

  it('[#14] fixes cross-platform test fixtures (noPosixExt for local tsc binary & stable auto-fast CLI probe timing)', (t) => {
    const dir = createTempDir(t, 'emcp-fix-posix-');
    const created = writeMockToolBinary(dir, 'tsc', 'MOCK_TSC', { noPosixExt: true });
    assert.ok(fs.existsSync(created));
    if (process.platform !== 'win32') {
      assert.equal(path.basename(created), 'tsc', 'noPosixExt: true must omit .sh suffix on POSIX');
    }

    const fixturesSrc = fs.readFileSync(path.join(ROOT_DIR, 'test', 'helpers', 'fixtures.js'), 'utf8');
    assert.match(
      fixturesSrc,
      /noPosixExt\s*=\s*false/,
      'writeMockToolBinary in test/helpers/fixtures.js must support { noPosixExt = false }'
    );

    const ecoSrc = fs.readFileSync(path.join(ROOT_DIR, 'test', 'integration', 'ecosystem-profiles.test.js'), 'utf8');
    assert.match(
      ecoSrc,
      /writeMockToolBinary\(\s*localBinDir\s*,\s*['"]tsc['"][\s\S]*?noPosixExt\s*:\s*true/,
      'ecosystem-profiles.test.js must pass { noPosixExt: true } when mocking node_modules/.bin/tsc'
    );

    const cliRunnerSrc = fs.readFileSync(path.join(ROOT_DIR, 'test', 'integration', 'cli-runner.test.js'), 'utf8');
    const probeMatches = [...cliRunnerSrc.matchAll(/identifier:\s*['"]auto-fast['"][^}]*probeMs:\s*(\d+)/g)];
    assert.ok(probeMatches.length >= 2, 'Expected auto-fast fixtures in cli-runner.test.js');
    for (const m of probeMatches) {
      assert.ok(
        Number(m[1]) >= 2000,
        `auto-fast probeMs should be >= 2000ms for CI stability, got ${m[1]}`
      );
    }
  });
});
