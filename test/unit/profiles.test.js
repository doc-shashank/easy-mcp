'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  createProfileManager,
  BUILT_IN_PROFILES,
  isShellBinaryPath,
  validatePromptPattern
} = require('../../server/profiles');
const { createTempDir, createTestRegistry } = require('../helpers/workspace');
const { assertThrowsCode } = require('../helpers/assertions');

describe('profile manager unit behavior', () => {
  it('initializes built-in profiles, enforces name/description limits, and truncates legacy oversized descriptions', (t) => {
    const tmpHome = createTempDir(t, 'emcp-prof-');
    const mgr = createProfileManager({ easyMcpHome: tmpHome });

    assert.equal(mgr.getActiveProfile().id, 'default');
    for (const bid of ['default', 'csharp', 'rust', 'node', 'python', 'cli-sandbox']) {
      const bp = mgr.getProfile(bid);
      assert.ok(bp, `Missing built-in profile: ${bid}`);
      assert.equal(bp.builtIn, true);
      assert.ok(bp.description.length <= 150, `Built-in "${bid}" description exceeds 150 chars`);
      if (bid !== 'default') assert.equal(bp.shellPolicy, 'disabled');
    }

    assert.throws(() => mgr.saveProfile({ id: 'too-long-name', name: 'x'.repeat(31), kind: 'custom' }));
    assert.throws(() => mgr.saveProfile({ id: 'too-long-desc', name: 'Long Desc', description: 'x'.repeat(151), kind: 'custom' }));

    const saved = mgr.saveProfile({ id: 'max-len', name: 'a'.repeat(30), description: 'd'.repeat(150), kind: 'custom' });
    assert.equal(saved.profile.name.length, 30);
    assert.equal(saved.profile.description.length, 150);

    // Legacy on-disk description > 150 chars truncates cleanly without crashing
    const profFile = path.join(tmpHome, 'profiles.json');
    const disk = JSON.parse(fs.readFileSync(profFile, 'utf8'));
    disk.profiles['legacy-long'] = {
      id: 'legacy-long',
      name: 'Legacy Long',
      description: 'L'.repeat(220),
      kind: 'custom',
      builtIn: false,
      shellPolicy: 'inherit',
      readOnlyOverride: 'inherit',
      toolPolicy: { mode: 'allowlist', tools: ['read_file'] }
    };
    fs.writeFileSync(profFile, JSON.stringify(disk, null, 2), 'utf8');
    const reloaded = createProfileManager({ easyMcpHome: tmpHome });
    assert.equal(reloaded.getProfile('legacy-long').description.length, 150);
  });

  it('persists custom profiles, handles project pinning/auto-switch, protects built-ins, and recovers from corrupted JSON', (t) => {
    const tmpHome = createTempDir(t, 'emcp-prof-persist-');
    const projA = createTempDir(t, 'emcp-prof-a-');
    const projB = createTempDir(t, 'emcp-prof-b-');

    const mgr1 = createProfileManager({ easyMcpHome: tmpHome });
    const created = mgr1.saveProfile({
      id: 'review-only',
      name: 'Code Review',
      description: 'Read-only inspection profile',
      kind: 'custom',
      shellPolicy: 'disabled',
      readOnlyOverride: 'force_read_only',
      toolPolicy: { mode: 'allowlist', tools: ['read_file', 'search_files', 'git'] }
    });
    assert.equal(created.created, true);

    const act = mgr1.activateProfile('review-only', { pinToProject: true, projectRoot: projA });
    assert.equal(act.changed, true);
    assert.equal(mgr1.getPinnedProfileIdForProject(projA), 'review-only');

    // Reload from disk verifies persistence
    const mgr2 = createProfileManager({ easyMcpHome: tmpHome });
    assert.equal(mgr2.getActiveProfile().id, 'review-only');
    assert.deepEqual(mgr2.getProfile('review-only').toolPolicy.tools, ['read_file', 'search_files', 'git']);

    // Project auto-switch
    mgr2.setProjectBinding({ autoSwitchByProject: true, pinCurrentProject: true, projectRoot: projB, profileId: 'csharp' });
    assert.equal(mgr2.handleProjectChanged(projB).profile.id, 'csharp');
    assert.equal(mgr2.handleProjectChanged(projA).profile.id, 'review-only');

    // Built-in protection, modification tracking, and reset
    assertThrowsCode(() => mgr2.deleteProfile('csharp'), 'BUILTIN_PROFILE_PROTECTED');
    assert.equal(mgr2.getState().profiles.csharp.modified, false);
    const modSave = mgr2.saveProfile({
      ...mgr2.getProfile('csharp'),
      name: 'My C# Setup',
      csharpConfig: { dotnetPath: 'dotnet', defaultConfiguration: 'Release', defaultTarget: 'App.sln' }
    });
    assert.equal(modSave.profile.modified, true);
    assert.equal('allowRun' in mgr2.getProfile('csharp').csharpConfig, false);
    const resetRes = mgr2.resetBuiltInProfile('csharp');
    assert.equal(resetRes.profile.name, BUILT_IN_PROFILES.csharp.name);
    assert.equal(resetRes.profile.modified, false);

    // Deleting active custom profile falls back to default
    mgr2.activateProfile('review-only');
    const del = mgr2.deleteProfile('review-only');
    assert.equal(del.fellBackToDefault, true);
    assert.equal(mgr2.getActiveProfile().id, 'default');

    // Corrupted JSON falls back cleanly
    const warnings = [];
    fs.writeFileSync(path.join(tmpHome, 'profiles.json'), '{not-valid-json', 'utf8');
    const mgr3 = createProfileManager({
      easyMcpHome: tmpHome,
      onLog: (lvl, msg) => warnings.push(`${lvl}:${msg}`)
    });
    assert.equal(mgr3.getActiveProfile().id, 'default');
    assert.ok(mgr3.getProfile('csharp'));
    assert.ok(warnings.some(w => /Corrupted profiles\.json/i.test(w)));
  });

  it('validates shell interpreter paths and rejects catastrophic-backtracking prompt regexes', (t) => {
    assert.equal(isShellBinaryPath('C:\\Windows\\System32\\cmd.exe'), true);
    assert.equal(isShellBinaryPath('/bin/bash'), true);
    assert.equal(isShellBinaryPath('/bin/sh'), true);
    assert.equal(isShellBinaryPath(process.execPath), false);
    assert.throws(() => validatePromptPattern('(a+)+$'), /catastrophic backtracking/i);

    const tmpHome = createTempDir(t, 'emcp-prof-shellbin-');
    const mgr = createProfileManager({ easyMcpHome: tmpHome });
    const shellBin = process.platform === 'win32'
      ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')
      : '/bin/sh';

    assertThrowsCode(() => mgr.saveProfile({
      ...mgr.getProfile('cli-sandbox'),
      cliTools: [{ identifier: 'bad-shell', executablePath: shellBin, mode: 'oneshot' }]
    }), 'SHELL_BINARY_UNCONFIRMED');
  });

  it('constructs exact argv arrays for dotnet, cargo, node, and python profile tools', (t) => {
    const { registry } = createTestRegistry(t);

    assert.deepEqual(
      registry.buildDotnetArgv('build', { dotnetBin: 'dotnet', relTarget: 'src/App.csproj', configuration: 'Release', noRestore: true, verbosity: 'detailed' }),
      ['dotnet', 'build', 'src/App.csproj', '--nologo', '-c', 'Release', '-v', 'detailed', '--no-restore']
    );
    assert.deepEqual(
      registry.buildDotnetArgv('test', { dotnetBin: 'dotnet', relTarget: 'src/App.csproj', configuration: 'Debug', verbosity: 'minimal', noBuild: true, filter: 'FullyQualifiedName~Unit', blameHangTimeout: '30s' }),
      ['dotnet', 'test', 'src/App.csproj', '--nologo', '-c', 'Debug', '-v', 'minimal', '--no-build', '--filter', 'FullyQualifiedName~Unit', '--blame-hang-timeout', '30s']
    );
    assert.deepEqual(
      registry.buildDotnetArgv('format', { dotnetBin: 'dotnet', relTarget: 'src/App.csproj', verifyNoChanges: true, severity: 'warn', include: ['src/Program.cs'] }),
      ['dotnet', 'format', 'src/App.csproj', '--verify-no-changes', '--severity', 'warn', '--include', 'src/Program.cs']
    );
    assert.deepEqual(
      registry.buildDotnetArgv('project', { dotnetBin: 'dotnet', action: 'list_packages', relTarget: 'src/App.csproj', outdated: true }),
      ['dotnet', 'list', 'src/App.csproj', 'package', '--outdated']
    );
    assert.deepEqual(
      registry.buildDotnetArgv('project', { dotnetBin: 'dotnet', action: 'info' }),
      ['dotnet', '--info']
    );

    assert.deepEqual(
      registry.buildCargoArgv('check', { cargoBin: 'cargo', relManifest: 'Cargo.toml', package: 'app', release: true, allTargets: true, features: ['serde'] }),
      ['cargo', 'check', '--manifest-path', 'Cargo.toml', '-p', 'app', '--release', '--all-targets', '--features', 'serde']
    );
    assert.deepEqual(
      registry.buildCargoArgv('lint', { cargoBin: 'cargo', action: 'clippy', denyWarnings: true }),
      ['cargo', 'clippy', '--', '-D', 'warnings']
    );

    assert.deepEqual(
      registry.buildNodeArgv('script', { pm: 'pnpm', pmBin: 'pnpm', script: 'build', extraArgs: ['--watch'] }),
      ['pnpm', 'run', 'build', '--', '--watch']
    );
    assert.deepEqual(
      registry.buildNodeArgv('typecheck', { pm: 'npm', pmBin: 'npm', relProject: 'tsconfig.json' }),
      ['npm', 'exec', '--', 'tsc', '--noEmit', '-p', 'tsconfig.json']
    );

    assert.deepEqual(
      registry.buildPythonArgv('test', { pythonBin: 'python', paths: ['tests'], kExpr: 'auth', verbose: true, maxfail: 2 }),
      ['python', '-m', 'pytest', '-v', '-k', 'auth', '--maxfail=2', 'tests']
    );
    assert.deepEqual(
      registry.buildPythonArgv('lint', { pythonBin: 'python', action: 'format_check', paths: ['src'] }),
      ['python', '-m', 'ruff', 'format', '--check', 'src']
    );
    assert.deepEqual(
      registry.buildPythonArgv('typecheck', { pythonBin: 'python', tool: 'mypy', paths: ['src'] }),
      ['python', '-m', 'mypy', 'src']
    );
  });
});
