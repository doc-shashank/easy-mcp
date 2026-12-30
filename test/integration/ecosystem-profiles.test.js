'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { ScopeError } = require('../../server/security');
const { createTestRegistry, createTempDir } = require('../helpers/workspace');
const { writeMockToolBinary } = require('../helpers/fixtures');
const { assertRejectsCode } = require('../helpers/assertions');

describe('structured ecosystem profiles (C#, Rust, Node.js, Python)', () => {
  it('enforces profile gating, Read-Only precedence, OAuth scopes, and profile-aware run-and-fix prompts', async (t) => {
    const { state, registry, profileManager } = createTestRegistry(t, {
      withProfiles: true,
      disableShell: false,
      files: {
        'src/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>\n',
        'src/Program.cs': 'Console.WriteLine("hi");\n'
      }
    });

    // Default profile exposes execute_command and blocks dotnet_build
    const defNames = new Set(registry.toolList().map(x => x.name));
    assert.equal(defNames.has('execute_command'), true);
    assert.equal(defNames.has('dotnet_build'), false);
    await assertRejectsCode(() => registry.callToolDetailed('dotnet_build', {}), 'PROFILE_BLOCKED');

    // C# profile forces execute_command OFF even when global shell is ON
    profileManager.activateProfile('csharp');
    const csNames = new Set(registry.toolList().map(x => x.name));
    assert.equal(csNames.has('dotnet_build'), true);
    assert.equal(csNames.has('execute_command'), false);
    await assertRejectsCode(() => registry.callToolDetailed('execute_command', { command: 'echo no' }), 'PROFILE_BLOCKED');
    await assertRejectsCode(() => registry.callToolDetailed('batch', { calls: [{ tool: 'execute_command', arguments: { command: 'echo no' } }] }), 'PROFILE_BLOCKED');

    // OAuth scope check on profile exec tools (requires mcp:shell)
    const readAuth = { scope: 'mcp:read', scopes: new Set(['mcp:read']) };
    await assertRejectsCode(
      () => registry.callToolDetailed('dotnet_build', {}, '', 'MCP', '', readAuth),
      'INSUFFICIENT_SCOPE',
      (err) => { assert.ok(err instanceof ScopeError); assert.equal(err.requiredScope, 'mcp:shell'); }
    );
    assert.equal(registry.toolList(readAuth).some(x => x.name === 'dotnet_build'), false);

    // Global Read-Only blocks profile exec tools
    state.readOnly = true;
    assert.equal(registry.toolList().some(x => x.name === 'dotnet_build'), false);
    await assertRejectsCode(() => registry.callToolDetailed('dotnet_build', {}), 'READ_ONLY');
    state.readOnly = false;

    // Profile force_read_only blocks writes even when global readOnly is false
    profileManager.saveProfile({
      id: 'strict-ro',
      name: 'Strict RO',
      kind: 'custom',
      shellPolicy: 'inherit',
      readOnlyOverride: 'force_read_only',
      toolPolicy: { mode: 'allowlist', tools: ['read_files', 'write_files'] }
    });
    profileManager.activateProfile('strict-ro');
    await assertRejectsCode(() => registry.callToolDetailed('write_files', { files: [{ path: 'x.txt', content: 'no' }] }), 'READ_ONLY');
    await assertRejectsCode(() => registry.callToolDetailed('search_files', { query: 'hi' }), 'PROFILE_BLOCKED');

    // Profile-aware run-and-fix prompts (custom CLI Sandbox fork since stock built-in cli-sandbox is unactivatable)
    const cliFork = profileManager.saveProfile({
      ...profileManager.getProfile('cli-sandbox'),
      id: 'ctm21111111',
      builtIn: false,
      name: 'CLI Sandbox - Fork',
      description: 'Modified from CLI Sandbox profile',
      cliTools: []
    }).profile;
    for (const [profId, expectedTool] of [['csharp', 'dotnet_test'], ['rust', 'cargo_test'], ['node', 'node_test'], ['python', 'python_test'], [cliFork.id, 'available_paths'], ['default', 'execute_command']]) {
      profileManager.activateProfile(profId);
      const prompt = await registry.getPrompt('run-and-fix');
      assert.match(prompt.messages[0].content.text, new RegExp(expectedTool));
    }
  });

  it('executes dotnet_* via mock binary and rejects path traversal, flag injection, and missing executables', async (t) => {
    const binDir = createTempDir(t, 'emcp-mock-dotnet-');
    const mockDotnet = writeMockToolBinary(binDir, 'mock-dotnet', 'MOCK_DOTNET');

    const { registry, profileManager } = createTestRegistry(t, {
      withProfiles: true,
      disableShell: false,
      files: {
        'src/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>\n',
        'src/Program.cs': 'Console.WriteLine("hi");\n'
      }
    });

    const csharpForkId = 'ctm21111112';
    profileManager.saveProfile({
      ...profileManager.getProfile('csharp'),
      id: csharpForkId,
      builtIn: false,
      name: 'C# / .NET - Fork',
      description: 'Modified from C# / .NET profile',
      csharpConfig: { dotnetPath: mockDotnet, defaultConfiguration: 'Release', defaultTarget: 'src/App.csproj' }
    });
    profileManager.activateProfile(csharpForkId);

    const buildRes = await registry.callToolDetailed('dotnet_build', { no_restore: true });
    assert.equal(buildRes.isError, false);
    assert.match(buildRes.text, /MOCK_DOTNET:\["build","src\/App\.csproj","--nologo","-c","Release","-v","minimal","--no-restore"\]/);

    const testRes = await registry.callToolDetailed('dotnet_test', { filter: 'Category=Fast', blame_hang_timeout: '15s', no_build: true });
    assert.equal(testRes.isError, false);
    assert.match(testRes.text, /"--filter","Category=Fast","--blame-hang-timeout","15s"/);

    const fmtRes = await registry.callToolDetailed('dotnet_format', { verify_no_changes: true, severity: 'error', include: ['src/Program.cs'] });
    assert.equal(fmtRes.isError, false);
    assert.match(fmtRes.text, /"--verify-no-changes","--severity","error","--include","src\/Program\.cs"/);

    const infoRes = await registry.callToolDetailed('dotnet_project', { action: 'info' });
    assert.equal(infoRes.isError, false);
    assert.match(infoRes.text, /MOCK_DOTNET:\["--info"\]/);

    // Security & validation guards
    await assert.rejects(() => registry.callToolDetailed('dotnet_build', { target: '../outside.csproj' }), /outside|escapes/i);
    await assert.rejects(() => registry.callToolDetailed('dotnet_build', { target: '-p:PreBuildEvent=evil' }), /must not start with "-"/i);
    await assert.rejects(() => registry.callToolDetailed('dotnet_project', { action: 'clean', outdated: true }), /outdated is only supported/i);

    profileManager.saveProfile({
      ...profileManager.getProfile(csharpForkId),
      csharpConfig: { dotnetPath: path.join(binDir, 'missing-dotnet.exe'), defaultConfiguration: 'Debug', defaultTarget: '' }
    });
    await assert.rejects(() => registry.callToolDetailed('dotnet_build', {}), /dotnet executable not found/i);
  });

  it('executes cargo_*, node_*, and python_* via mock binaries and enforces input/allowlist guards', async (t) => {
    const binDir = createTempDir(t, 'emcp-mock-eco-');
    const mockCargo = writeMockToolBinary(binDir, 'mock-cargo', 'MOCK_CARGO');
    const mockPm = writeMockToolBinary(binDir, 'mock-pm', 'MOCK_PM');
    const mockNode = writeMockToolBinary(binDir, 'mock-node', 'MOCK_NODE');
    const mockPython = writeMockToolBinary(binDir, 'mock-python', 'MOCK_PY');

    const { dir, registry, profileManager } = createTestRegistry(t, {
      withProfiles: true,
      disableShell: false,
      files: {
        'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\n',
        'package.json': JSON.stringify({ name: 'eco-demo', scripts: { hello: 'node -e "console.log(123)"', test: 'node --test' } }),
        'sub/package.json': JSON.stringify({ name: 'sub-demo', scripts: { build: 'tsc' } }),
        'tsconfig.json': '{}\n',
        'tests/unit.test.js': '// mock test\n',
        'tests/test_app.py': 'def test_ok(): assert True\n',
        'src/app.py': 'x = 1\n'
      }
    });

    // Rust / Cargo execution (check, build, test, lint) & input/path-escape guards
    profileManager.saveProfile({
      ...profileManager.getProfile('rust'),
      id: 'ctm21111113',
      builtIn: false,
      name: 'Rust / Cargo - Fork',
      description: 'Modified from Rust / Cargo profile',
      rustConfig: { cargoPath: mockCargo, defaultManifestPath: 'Cargo.toml' }
    });
    profileManager.activateProfile('ctm21111113');

    const cargoCheck = await registry.callToolDetailed('cargo_check', { package: 'demo', release: true });
    assert.equal(cargoCheck.isError, false);
    assert.match(cargoCheck.text, /MOCK_CARGO:\["check","--manifest-path","Cargo\.toml","-p","demo","--release"\]/);

    const cargoBuild = await registry.callToolDetailed('cargo_build', {
      package: 'demo',
      bin: 'cli',
      release: true,
      features: ['serde', 'tokio/full'],
      no_default_features: true
    });
    assert.equal(cargoBuild.isError, false);
    assert.match(cargoBuild.text, /MOCK_CARGO:\["build","--manifest-path","Cargo\.toml","-p","demo","--bin","cli","--release","--no-default-features","--features","serde,tokio\/full"\]/);

    const cargoTest = await registry.callToolDetailed('cargo_test', {
      package: 'demo',
      filter: 'auth_tests',
      lib_only: true,
      nocapture: true
    });
    assert.equal(cargoTest.isError, false);
    assert.match(cargoTest.text, /MOCK_CARGO:\["test","--manifest-path","Cargo\.toml","-p","demo","--lib","auth_tests","--","--nocapture"\]/);

    const cargoLint = await registry.callToolDetailed('cargo_lint', { action: 'clippy', deny_warnings: true });
    assert.equal(cargoLint.isError, false);
    assert.match(cargoLint.text, /"clippy".*"-D","warnings"/);

    await assert.rejects(() => registry.callToolDetailed('cargo_check', { manifest_path: '../outside/Cargo.toml' }), /outside|escapes/i);
    await assert.rejects(() => registry.callToolDetailed('cargo_check', { package: '--evil-flag' }), /invalid|package/i);
    await assert.rejects(() => registry.callToolDetailed('cargo_build', { features: ['--bad'] }), /Invalid Cargo feature/i);
    await assert.rejects(() => registry.callToolDetailed('cargo_test', { filter: '--nocapture' }), /not starting with "-"/i);

    // Node.js / TS execution (node_script, node_test, node_typecheck) & allowlist/path guards
    profileManager.saveProfile({
      ...profileManager.getProfile('node'),
      id: 'ctm21111114',
      builtIn: false,
      name: 'Node.js / TS - Fork',
      description: 'Modified from Node.js / TS profile',
      nodeConfig: { packageManager: 'npm', pmPath: mockPm, nodePath: mockNode }
    });
    profileManager.activateProfile('ctm21111114');

    const listScripts = await registry.callToolDetailed('node_script', { list_only: true });
    assert.equal(listScripts.isError, false);
    assert.match(listScripts.text, /hello:/);

    const runScript = await registry.callToolDetailed('node_script', { script: 'hello', args: ['--verbose'] });
    assert.equal(runScript.isError, false);
    assert.match(runScript.text, /MOCK_PM:\["run","hello","--","--verbose"\]/);

    const subScript = await registry.callToolDetailed('node_script', { script: 'build', dir: 'sub' });
    assert.equal(subScript.isError, false);
    assert.match(subScript.text, /MOCK_PM:\["run","build"\]/);

    await assert.rejects(
      () => registry.callToolDetailed('node_script', { script: 'rm_rf_unlisted' }),
      /not defined in package\.json/i
    );
    await assert.rejects(
      () => registry.callToolDetailed('node_script', { script: 'hello', args: ['line1\nline2'] }),
      /Invalid args item/i
    );

    const nodeTestBuiltIn = await registry.callToolDetailed('node_test', {
      runner: 'node',
      paths: ['tests/unit.test.js'],
      test_name_pattern: 'smoke'
    });
    assert.equal(nodeTestBuiltIn.isError, false);
    assert.match(nodeTestBuiltIn.text, /MOCK_NODE:\["--test","--test-name-pattern","smoke","tests\/unit\.test\.js"\]/);

    const nodeTestPm = await registry.callToolDetailed('node_test', { runner: 'pm' });
    assert.equal(nodeTestPm.isError, false);
    assert.match(nodeTestPm.text, /MOCK_PM:\["test"\]/);

    await assert.rejects(() => registry.callToolDetailed('node_test', { paths: ['../escape.test.js'] }), /outside|escapes/i);

    // node_typecheck via package-manager fallback
    const tcFallback = await registry.callToolDetailed('node_typecheck', { project: 'tsconfig.json' });
    assert.equal(tcFallback.isError, false);
    assert.match(tcFallback.text, /MOCK_PM:\["exec","--","tsc","--noEmit","-p","tsconfig\.json"\]/);

    // node_typecheck via local node_modules/.bin/tsc
    const localBinDir = path.join(dir, 'node_modules', '.bin');
    require('node:fs').mkdirSync(localBinDir, { recursive: true });
    writeMockToolBinary(localBinDir, 'tsc', 'MOCK_LOCAL_TSC', { noPosixExt: true });
    const tcLocal = await registry.callToolDetailed('node_typecheck', { project: 'tsconfig.json', force: true });
    assert.equal(tcLocal.isError, false);
    assert.match(tcLocal.text, /MOCK_LOCAL_TSC:\["--noEmit","-p","tsconfig\.json"\]/);

    // Python execution & path-escape / flag-injection guards
    profileManager.saveProfile({
      ...profileManager.getProfile('python'),
      id: 'ctm21111115',
      builtIn: false,
      name: 'Python - Fork',
      description: 'Modified from Python profile',
      pythonConfig: { pythonPath: mockPython, defaultTestPath: 'tests', typechecker: 'mypy' }
    });
    profileManager.activateProfile('ctm21111115');

    const pyTest = await registry.callToolDetailed('python_test', { k_expr: 'auth', verbose: true, maxfail: 2 });
    assert.equal(pyTest.isError, false);
    assert.match(pyTest.text, /MOCK_PY:\["-m","pytest","-v","-k","auth","--maxfail=2","tests"\]/);

    const pyLint = await registry.callToolDetailed('python_lint', { action: 'format_check', paths: ['src'] });
    assert.equal(pyLint.isError, false);
    assert.match(pyLint.text, /MOCK_PY:\["-m","ruff","format","--check","src"\]/);

    const pyType = await registry.callToolDetailed('python_typecheck', { tool: 'mypy', paths: ['src'] });
    assert.equal(pyType.isError, false);
    assert.match(pyType.text, /MOCK_PY:\["-m","mypy","src"\]/);

    await assert.rejects(() => registry.callToolDetailed('python_test', { paths: ['../outside'] }), /outside|escapes/i);
  });

  it('resolves @alias extra roots to real OS paths, resolves node_test/node_typecheck relative to dir, and preserves explicit timeout_ms after auto-detach', async (t) => {
    const fs = require('node:fs');
    const binDir = createTempDir(t, 'emcp-mock-eco2-');
    const extDir = createTempDir(t, 'emcp-eco-ext-');
    fs.writeFileSync(path.join(extDir, 'App.csproj'), '<Project Sdk="Microsoft.NET.Sdk"></Project>\n', 'utf8');
    fs.writeFileSync(path.join(extDir, 'Cargo.toml'), '[package]\nname = "ext"\n', 'utf8');
    fs.mkdirSync(path.join(extDir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(extDir, 'tests', 'test_ext.py'), 'def test_x(): assert True\n', 'utf8');

    const recordFile = path.join(binDir, 'last-invocation.json');
    const inspectScript = path.join(binDir, 'inspect-tool.js');
    fs.writeFileSync(inspectScript, [
      "'use strict';",
      "const fs = require('fs');",
      `fs.writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2) }));`,
      "console.log('INSPECT_OK');"
    ].join('\n'), 'utf8');
    const makeShim = (name, jsFile) => {
      const p = path.join(binDir, process.platform === 'win32' ? `${name}.cmd` : `${name}.sh`);
      if (process.platform === 'win32') {
        fs.writeFileSync(p, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`, 'utf8');
      } else {
        fs.writeFileSync(p, `#!/bin/sh\nexec "${process.execPath}" "${jsFile}" "$@"\n`, 'utf8');
        fs.chmodSync(p, 0o755);
      }
      return p;
    };
    const inspectBin = makeShim('inspect-bin', inspectScript);

    const slowScript = path.join(binDir, 'slow-tool.js');
    fs.writeFileSync(slowScript, "'use strict';\nconsole.log('SLOW_STARTED');\nsetTimeout(() => process.exit(0), 10000);\n", 'utf8');
    const slowBin = makeShim('slow-bin', slowScript);

    const { dir, registry, profileManager } = createTestRegistry(t, {
      withProfiles: true,
      disableShell: false,
      extraRoots: [{ alias: 'ext', path: extDir, readOnly: true }],
      files: {
        'sub/package.json': JSON.stringify({ name: 'sub-pkg', scripts: { test: 'node --test' } }),
        'sub/tsconfig.json': '{}\n',
        'sub/unit.test.js': '// test\n'
      }
    });

    // 1. dotnet_build receives real OS path for @ext/App.csproj while meta keeps @ext/App.csproj; mutating dotnet_format blocked on read-only @ext
    profileManager.saveProfile({
      ...profileManager.getProfile('csharp'),
      id: 'ctm21111201',
      builtIn: false,
      name: 'C# Ext',
      csharpConfig: { dotnetPath: inspectBin, defaultConfiguration: 'Debug', defaultTarget: '' }
    });
    profileManager.activateProfile('ctm21111201');
    const dnRes = await registry.callToolDetailed('dotnet_build', { target: '@ext/App.csproj' });
    assert.equal(dnRes.isError, false);
    assert.equal(dnRes.meta.target, '@ext/App.csproj');
    let rec = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    assert.equal(fs.realpathSync(rec.argv[1]).toLowerCase(), fs.realpathSync(path.join(extDir, 'App.csproj')).toLowerCase());
    await assertRejectsCode(() => registry.callToolDetailed('dotnet_format', { target: '@ext/App.csproj' }), 'READ_ONLY');

    // 2. cargo_check receives real OS path for @ext/Cargo.toml while meta keeps @ext/Cargo.toml
    profileManager.saveProfile({
      ...profileManager.getProfile('rust'),
      id: 'ctm21111202',
      builtIn: false,
      name: 'Rust Ext',
      rustConfig: { cargoPath: inspectBin, defaultManifestPath: '' }
    });
    profileManager.activateProfile('ctm21111202');
    const cgRes = await registry.callToolDetailed('cargo_check', { manifest_path: '@ext/Cargo.toml' });
    assert.equal(cgRes.isError, false);
    assert.equal(cgRes.meta.manifestPath, '@ext/Cargo.toml');
    rec = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    assert.equal(rec.argv[1], '--manifest-path');
    assert.equal(fs.realpathSync(rec.argv[2]).toLowerCase(), fs.realpathSync(path.join(extDir, 'Cargo.toml')).toLowerCase());

    // 3. python_test receives real OS path for @ext/tests while meta keeps @ext/tests; python_lint format blocked on read-only @ext
    profileManager.saveProfile({
      ...profileManager.getProfile('python'),
      id: 'ctm21111203',
      builtIn: false,
      name: 'Py Ext',
      pythonConfig: { pythonPath: inspectBin, defaultTestPath: '', typechecker: 'mypy' }
    });
    profileManager.activateProfile('ctm21111203');
    const pyRes = await registry.callToolDetailed('python_test', { paths: ['@ext/tests'] });
    assert.equal(pyRes.isError, false);
    assert.deepEqual(pyRes.meta.paths, ['@ext/tests']);
    rec = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    assert.equal(fs.realpathSync(rec.argv[2]).toLowerCase(), fs.realpathSync(path.join(extDir, 'tests')).toLowerCase());
    await assertRejectsCode(() => registry.callToolDetailed('python_lint', { action: 'format', paths: ['@ext/tests'] }), 'READ_ONLY');

    // 4. node_test and node_typecheck resolve paths/project relative to dir (cwdAbs), without double-prefixing
    profileManager.saveProfile({
      ...profileManager.getProfile('node'),
      id: 'ctm21111204',
      builtIn: false,
      name: 'Node Sub',
      nodeConfig: { packageManager: 'npm', pmPath: inspectBin, nodePath: inspectBin }
    });
    profileManager.activateProfile('ctm21111204');
    const ntRes = await registry.callToolDetailed('node_test', { dir: 'sub', paths: ['unit.test.js'] });
    assert.equal(ntRes.isError, false);
    rec = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    assert.equal(fs.realpathSync(rec.cwd).toLowerCase(), fs.realpathSync(path.join(dir, 'sub')).toLowerCase());
    assert.deepEqual(rec.argv, ['--test', 'unit.test.js']);

    const ntcRes = await registry.callToolDetailed('node_typecheck', { dir: 'sub', project: 'tsconfig.json' });
    assert.equal(ntcRes.isError, false);
    assert.equal(ntcRes.meta.project, 'sub/tsconfig.json');
    rec = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    assert.equal(fs.realpathSync(rec.cwd).toLowerCase(), fs.realpathSync(path.join(dir, 'sub')).toLowerCase());
    assert.deepEqual(rec.argv, ['exec', '--', 'tsc', '--noEmit', '-p', 'tsconfig.json']);

    // 5. Explicit timeout_ms is preserved after auto-detach in runStructuredCommand
    profileManager.saveProfile({
      ...profileManager.getProfile('csharp'),
      id: 'ctm21111205',
      builtIn: false,
      name: 'C# Slow',
      csharpConfig: { dotnetPath: slowBin, defaultConfiguration: 'Debug', defaultTarget: '' }
    });
    profileManager.activateProfile('ctm21111205');
    const detached = await registry.callToolDetailed('dotnet_build', { detach_after_ms: 100, timeout_ms: 1000 });
    assert.equal(detached.meta.detached, true);
    assert.ok(detached.meta.jobId);
    const deadline = Date.now() + 5000;
    let jobStatus = null;
    while (Date.now() < deadline) {
      const log = registry.getJobLog(detached.meta.jobId);
      jobStatus = log?.status || null;
      if (jobStatus && jobStatus !== 'running') break;
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(jobStatus, 'timed_out');
  });
});
