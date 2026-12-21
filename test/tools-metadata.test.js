'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const toolsMod = require('../server/tools');
const { execSearchProcess } = require('../server/tools/core/search');
const { createPathGuard } = require('../server/security');
const { createSnapshotStore } = require('../server/snapshots');

test('server/tools exports exact expected public API surface', () => {
  const expectedKeys = [
    'DEFAULT_DETACH_AFTER_MS',
    'FRIENDLY_TOOL_NAMES',
    'MAX_DETACH_AFTER_MS',
    'MIN_DETACH_AFTER_MS',
    'PROFILE_EXEC_TOOLS',
    'READ_ONLY_TOOLS',
    'SHELL_EXEC_TOOLS',
    'SHELL_READ_TOOLS',
    'TOOL_CATEGORIES',
    'TOOL_SUMMARIES',
    'clampDetachAfterMs',
    'countLineDiff',
    'createToolRegistry',
    'findClosestRegion',
    'findSensitiveGitPaths',
    'formatCallSummary',
    'isToolAllowedByScope',
    'redactSensitiveDiffOutput',
    'requiredScopeForTool',
    'sliceCommandOutput',
    'stripAnsi',
    'validateSchemaValue'
  ];
  assert.deepEqual(Object.keys(toolsMod).sort(), expectedKeys);
});

test('all registered tools have complete self-describing metadata and derived sets match', () => {
  const root = os.tmpdir();
  const pathGuard = createPathGuard(() => root, () => true);
  const snapshots = createSnapshotStore({ getProjectRoot: () => root, pathGuard, maxEntries: 10 });
  const registry = toolsMod.createToolRegistry({
    pathGuard,
    snapshots,
    getProjectRoot: () => root,
    setProjectAsync: async () => {},
    isReadOnly: () => false,
    isDisableShell: () => false,
    isSkipJail: () => false,
    isProtectSecrets: () => true,
    getDisabledTools: () => new Set(),
    loadPresets: () => ({}),
    onCallStarted: () => {},
    onCallCompleted: () => {},
    onJobsChanged: () => {},
    nextCallId: () => 'call-1'
  });

  assert.equal(registry.TOOLS.length, 39);

  const seen = new Set();
  for (const t of registry.TOOLS) {
    assert.ok(t.name && typeof t.name === 'string', 'tool must have name');
    assert.equal(seen.has(t.name), false, `duplicate tool name: ${t.name}`);
    seen.add(t.name);

    assert.ok(t.friendlyName && typeof t.friendlyName === 'string', `${t.name} missing friendlyName`);
    assert.ok(t.summary && typeof t.summary === 'string', `${t.name} missing summary`);
    assert.ok(toolsMod.TOOL_CATEGORIES.includes(t.category), `${t.name} has invalid category: ${t.category}`);
    assert.ok(t.inputSchema && typeof t.inputSchema === 'object', `${t.name} missing inputSchema`);
    assert.ok(t.annotations && typeof t.annotations === 'object', `${t.name} missing annotations`);
    assert.equal(typeof t.formatSummary, 'function', `${t.name} missing formatSummary`);
    assert.equal(typeof t.run, 'function', `${t.name} missing run`);

    assert.equal(toolsMod.FRIENDLY_TOOL_NAMES[t.name], t.friendlyName);
    assert.equal(toolsMod.TOOL_SUMMARIES[t.name], t.summary);

    const summaryStr = toolsMod.formatCallSummary(t.name, {}, {});
    assert.ok(typeof summaryStr === 'string' && summaryStr.length > 0, `${t.name} formatCallSummary returned empty`);
  }

  assert.equal(toolsMod.READ_ONLY_TOOLS.has('read_file'), true);
  assert.equal(toolsMod.READ_ONLY_TOOLS.has('read_batch'), true);
  assert.equal(toolsMod.READ_ONLY_TOOLS.has('write_file'), false);
  assert.equal(toolsMod.SHELL_EXEC_TOOLS.has('execute_command'), true);
  assert.equal(toolsMod.SHELL_EXEC_TOOLS.has('run_preset'), true);
  assert.equal(toolsMod.SHELL_READ_TOOLS.has('background_job'), true);
  assert.equal(toolsMod.PROFILE_EXEC_TOOLS.has('dotnet_build'), true);
  assert.equal(toolsMod.PROFILE_EXEC_TOOLS.has('execute'), true);
});

test('tool descriptions and schemas do not contain leaked deps.* references', () => {
  const root = os.tmpdir();
  const pathGuard = createPathGuard(() => root, () => true);
  const snapshots = createSnapshotStore({ getProjectRoot: () => root, pathGuard, maxEntries: 10 });
  const registry = toolsMod.createToolRegistry({
    pathGuard,
    snapshots,
    getProjectRoot: () => root,
    setProjectAsync: async () => {},
    isReadOnly: () => false,
    isDisableShell: () => false,
    isSkipJail: () => false,
    isProtectSecrets: () => true,
    getDisabledTools: () => new Set(),
    loadPresets: () => ({}),
    onCallStarted: () => {},
    onCallCompleted: () => {},
    onJobsChanged: () => {},
    nextCallId: () => 'call-1'
  });

  for (const t of registry.TOOLS) {
    assert.equal(/\bdeps\./.test(t.description || ''), false, `${t.name} description leaked deps.*`);
    assert.equal(/\bdeps\./.test(JSON.stringify(t.inputSchema || {})), false, `${t.name} inputSchema leaked deps.*`);
  }
});

test('readResource("easymcp://workspace/summary") works without ReferenceError', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-res-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'hello.txt'), 'hello\n', 'utf8');
    const pathGuard = createPathGuard({
      getProjectRoot: () => tmpDir,
      isSkipJail: () => false,
      isDisableShell: () => true,
      isProtectSecrets: () => true
    });
    const snapshots = createSnapshotStore({ getProjectRoot: () => tmpDir, pathGuard, maxEntries: 10 });
    const registry = toolsMod.createToolRegistry({
      pathGuard,
      snapshots,
      getProjectRoot: () => tmpDir,
      setProjectAsync: async () => {},
      isReadOnly: () => false,
      isDisableShell: () => false,
      isSkipJail: () => false,
      isProtectSecrets: () => true,
      getDisabledTools: () => new Set(),
      loadPresets: () => ({}),
      onCallStarted: () => {},
      onCallCompleted: () => {},
      onJobsChanged: () => {},
      nextCallId: () => 'call-1'
    });

    const res = await registry.readResource('easymcp://workspace/summary');
    assert.ok(Array.isArray(res.contents) && res.contents.length === 1);
    assert.ok(typeof res.contents[0].text === 'string' && res.contents[0].text.length > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('execSearchProcess handles timeout cleanly without ReferenceError on killJob', async () => {
  const res = await execSearchProcess(
    process.execPath,
    ['-e', 'setTimeout(() => {}, 5000)'],
    os.tmpdir(),
    process.env,
    100
  );
  assert.equal(res.timedOut, true);
});

test('write_file and edit_file handle files exceeding MAX_SINGLE_SNAPSHOT_BYTES without ReferenceError', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-snap-'));
  try {
    const filePath = path.join(tmpDir, 'big.txt');
    fs.writeFileSync(filePath, 'line one\nline two\nline three\nline four\n', 'utf8');
    const pathGuard = createPathGuard({
      getProjectRoot: () => tmpDir,
      isSkipJail: () => false,
      isDisableShell: () => false,
      isProtectSecrets: () => true
    });
    const tinySnaps = {
      MAX_SINGLE_SNAPSHOT_BYTES: 16,
      recordCallSnapshot: () => {}
    };
    let seq = 0;
    const registry = toolsMod.createToolRegistry({
      pathGuard,
      snapshots: tinySnaps,
      getProjectRoot: () => tmpDir,
      setProjectAsync: async () => {},
      isReadOnly: () => false,
      isDisableShell: () => false,
      isSkipJail: () => false,
      isProtectSecrets: () => true,
      getDisabledTools: () => new Set(),
      loadPresets: () => ({}),
      onCallStarted: () => {},
      onCallCompleted: () => {},
      onJobsChanged: () => {},
      nextCallId: () => `call-${++seq}`
    });

    const editRes = await registry.callToolDetailed('edit_file', {
      path: 'big.txt',
      old_text: 'line two',
      new_text: 'line TWO'
    });
    assert.equal(editRes.isError, false);

    const writeRes = await registry.callToolDetailed('write_file', {
      path: 'big.txt',
      content: 'overwritten content that is also over 16 bytes\n'
    });
    assert.equal(writeRes.isError, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
