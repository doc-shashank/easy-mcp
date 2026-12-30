'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTestRegistry, createTempDir, writeFiles } = require('../helpers/workspace');
const { startTestServer } = require('../helpers/server');
const { assertRejectsCode } = require('../helpers/assertions');
const { createPathGuard } = require('../../server/security/path-guard');
const { createFsHelpers } = require('../../server/tools/shared/fs-helpers');
const jobStoreMod = require('../../server/tools/shared/job-store');
const resolverMod = require('../../server/tools/shared/process-resolver');
const { createProcessRunner } = require('../../server/tools/shared/runner');

describe('Phase 0 [Group C] — Tools, Process Runner, Job Store & Search Performance (#15–#26)', () => {
  it('[#15] finalizes exited child processes within ~1s even when a grandchild keeps stdio open', async (t) => {
    const { registry, dir } = createTestRegistry(t, { disableShell: false });

    const scriptPath = path.join(dir, 'spawn-grandchild.js');
    fs.writeFileSync(
      scriptPath,
      [
        'const { spawn } = require("node:child_process");',
        'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 4000)"], { detached: true, stdio: ["ignore", 1, 2] });',
        'child.unref();',
        'console.log("parent-done");',
        'process.exit(0);'
      ].join('\n'),
      'utf8'
    );

    const t0 = Date.now();
    const res = await registry.callToolDetailed('execute_command', {
      command: `"${process.execPath}" "${scriptPath}"`,
      timeout_ms: 2500,
      force: true
    });
    const elapsed = Date.now() - t0;

    assert.equal(res.isError, false, `Expected exit 0 via post-exit stdio fallback, got error: ${res.text}`);
    assert.match(res.text, /parent-done/);
    assert.ok(elapsed < 2300, `Expected command to finish via ~1s exit grace timer, took ${elapsed}ms`);
  });

  it('[#16] coalesces identical concurrent commands across shell: "auto" and explicit platform shell ("cmd"/"sh")', async (t) => {
    const { registry, dir } = createTestRegistry(t, { disableShell: false });

    const counterFile = path.join(dir, 'run-count.log');
    const workerScript = path.join(dir, 'slow-counter.js');
    fs.writeFileSync(
      workerScript,
      [
        'const fs = require("node:fs");',
        `fs.appendFileSync(${JSON.stringify(counterFile)}, "1\\n");`,
        'setTimeout(() => { console.log("counted"); }, 450);'
      ].join('\n'),
      'utf8'
    );

    const cmd = `"${process.execPath}" "${workerScript}"`;
    const platformShell = process.platform === 'win32' ? 'cmd' : 'sh';

    const p1 = registry.callToolDetailed('execute_command', { command: cmd, shell: 'auto' });
    const p2 = registry.callToolDetailed('execute_command', { command: cmd, shell: platformShell });
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.equal(r1.isError, false);
    assert.equal(r2.isError, false);
    assert.equal(r2.meta?.coalesced, true, `Expected shell:"${platformShell}" to coalesce onto running shell:"auto"`);
    const lines = fs.readFileSync(counterFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    assert.equal(
      lines.length,
      1,
      `Expected shell:"auto" and shell:"${platformShell}" to coalesce into 1 execution, ran ${lines.length} times`
    );
  });

  it('[#17] makes background_job(status) non-blocking by default (wait_ms=0), uses codedError, and clamps coalesced waiters', async (t) => {
    const { registry, dir } = createTestRegistry(t, { disableShell: false });

    const started = await registry.callToolDetailed('background_job', {
      action: 'start',
      command: `"${process.execPath}" -e "console.log('alive'); setTimeout(() => {}, 3500)"`
    });
    assert.equal(started.isError, false);
    const jobId = started.meta?.id;
    assert.ok(jobId);

    const t0 = Date.now();
    const st = await registry.callToolDetailed('background_job', { action: 'status', id: jobId });
    const elapsed = Date.now() - t0;

    assert.equal(st.isError, false);
    assert.equal(st.meta?.status, 'running');
    assert.ok(
      elapsed < 1500,
      `background_job(status) without wait_ms should return immediately (default wait_ms=0), blocked for ${elapsed}ms`
    );

    // Unknown job must throw codedError('UNKNOWN_JOB')
    await assertRejectsCode(
      () => registry.callToolDetailed('background_job', { action: 'status', id: 'job#99999' }),
      'UNKNOWN_JOB'
    );

    // Process runner must expose waitForJobCoalesced and honor a shorter second caller's wait_ms
    const runner = createProcessRunner({
      getProjectRoot: () => dir,
      isProtectSecrets: () => true,
      redactSecrets: (s) => String(s ?? '')
    });
    t.after(() => runner.stopAllJobs());
    assert.equal(
      typeof runner.waitForJobCoalesced,
      'function',
      'createProcessRunner must expose waitForJobCoalesced()'
    );

    const j = await runner.startJob(`"${process.execPath}" -e "setTimeout(() => {}, 3500)"`);
    const longWait = runner.waitForJobCoalesced(j.id, 2000, `${j.id}:test`);
    const tShort = Date.now();
    const shortWait = await runner.waitForJobCoalesced(j.id, 0, `${j.id}:test`);
    const shortElapsed = Date.now() - tShort;
    assert.ok(shortWait && shortWait.job, 'Coalesced zero-wait call must return job snapshot');
    assert.ok(shortElapsed < 500, `Second waiter with wait_ms=0 must not block on first waiter (took ${shortElapsed}ms)`);
    runner.stopJob(j.id);
    await longWait;
  });

  it('[#18] accepts numeric and shorthand job IDs (1, "1", "#1", "JOB#1") in background_job, job-store, and /api/stop-job', async (t) => {
    assert.equal(typeof jobStoreMod.normalizeJobId, 'function', 'job-store must export normalizeJobId()');
    assert.equal(jobStoreMod.normalizeJobId(1), 'job#1');
    assert.equal(jobStoreMod.normalizeJobId('1'), 'job#1');
    assert.equal(jobStoreMod.normalizeJobId('#2'), 'job#2');
    assert.equal(jobStoreMod.normalizeJobId('JOB#3'), 'job#3');

    const app = await startTestServer(t, { enableShell: true });
    const startRpc = await app.mcp('tools/call', {
      name: 'background_job',
      arguments: {
        action: 'start',
        command: `"${process.execPath}" -e "setTimeout(() => {}, 10000)"`
      }
    });
    assert.equal(startRpc.data.result?.isError, false);

    for (const idVariant of [1, '1', '#1', 'JOB#1']) {
      const stRpc = await app.mcp('tools/call', {
        name: 'background_job',
        arguments: { action: 'status', id: idVariant, wait_ms: 0 }
      });
      assert.equal(
        stRpc.data.result?.isError,
        false,
        `background_job(status) should accept id=${JSON.stringify(idVariant)}, got: ${stRpc.data.result?.content?.[0]?.text}`
      );
    }

    const stopRes = await app.admin('/api/stop-job', { method: 'POST', body: { id: '1' } });
    assert.equal(stopRes.status, 200, `POST /api/stop-job should accept shorthand id "1", got ${stopRes.status}`);
    assert.equal(stopRes.data?.success, true);
  });

  it('[#19] requires explicit overwrite: true on write_files before replacing existing files', async (t) => {
    const { registry, dir } = createTestRegistry(t, {
      files: { 'existing.txt': 'original-content\n' }
    });

    await assertRejectsCode(
      () => registry.callToolDetailed('write_files', {
        files: [{ path: 'existing.txt', content: 'clobbered\n' }]
      }),
      'FILE_EXISTS',
      /already exists|overwrite/i
    );
    assert.equal(fs.readFileSync(path.join(dir, 'existing.txt'), 'utf8'), 'original-content\n');

    const perFileOk = await registry.callToolDetailed('write_files', {
      files: [{ path: 'existing.txt', content: 'updated-per-file\n', overwrite: true }]
    });
    assert.equal(perFileOk.isError, false, `Per-file overwrite:true should succeed, got: ${perFileOk.text}`);
    assert.equal(fs.readFileSync(path.join(dir, 'existing.txt'), 'utf8'), 'updated-per-file\n');

    const topOk = await registry.callToolDetailed('write_files', {
      overwrite: true,
      files: [{ path: 'existing.txt', content: 'updated-top-level\n' }]
    });
    assert.equal(topOk.isError, false, `Top-level overwrite:true should succeed, got: ${topOk.text}`);
    assert.equal(fs.readFileSync(path.join(dir, 'existing.txt'), 'utf8'), 'updated-top-level\n');
  });

  it('[#20] handles duplicate transport retries of edit_files idempotently via SHA-256 hash-verified ledger', async (t) => {
    const { registry, dir } = createTestRegistry(t, {
      files: { 'retry.js': 'const mode = "old";\n' }
    });

    const args = {
      edits: [{ path: 'retry.js', old_text: 'const mode = "old";', new_text: 'const mode = "new";' }]
    };

    const first = await registry.callToolDetailed('edit_files', args);
    assert.equal(first.isError, false);
    assert.equal(fs.readFileSync(path.join(dir, 'retry.js'), 'utf8'), 'const mode = "new";\n');

    const retry = await registry.callToolDetailed('edit_files', args);
    assert.equal(retry.isError, false, `Duplicate edit_files retry should succeed idempotently, got: ${retry.text}`);
    assert.equal(retry.meta?.idempotent, true);
    assert.match(retry.text, /Idempotent retry/i);
  });

  it('[#21] allows combining paths: [...] with start_line/end_line or symbol in read_files', async (t) => {
    const { registry } = createTestRegistry(t, {
      files: {
        'a.js': 'line1\nfunction alpha() {\n  return 1;\n}\nline5\n',
        'b.js': 'line1\nfunction beta() {\n  return 2;\n}\nline5\n'
      }
    });

    const res = await registry.callToolDetailed('read_files', {
      paths: ['a.js', 'b.js'],
      start_line: 2,
      end_line: 3
    });
    assert.equal(res.isError, false, `read_files should accept paths + start_line/end_line, got: ${res.text}`);
    assert.match(res.text, /2\|function alpha\(\)/);
    assert.match(res.text, /2\|function beta\(\)/);
    assert.equal(res.text.includes('5|line5'), false);
  });

  it('[#22] enforces the 350-line / 25 KB cap on open-ended read_files({ path, start_line }) without end_line', async (t) => {
    const lines = Array.from({ length: 600 }, (_, i) => `row_${i + 1} = "${'x'.repeat(12)}";`).join('\n') + '\n';
    const { registry } = createTestRegistry(t, {
      files: { 'big.txt': lines }
    });

    const res = await registry.callToolDetailed('read_files', {
      path: 'big.txt',
      start_line: 1
    });
    assert.equal(res.isError, false);
    assert.ok(
      res.meta?.endLine <= 350,
      `Open-ended start_line without end_line must stay capped at <=350 lines, got endLine=${res.meta?.endLine}`
    );
  });

  it('[#23] raises search_files regex query limit from 200 to 250 characters', async (t) => {
    const { registry } = createTestRegistry(t, {
      files: { 'sample.txt': 'target_token_match\n' }
    });

    const parts = Array.from({ length: 16 }, (_, i) => `nonmatch_${String(i).padStart(2, '0')}`);
    parts.push('target_token_match');
    const query220 = parts.join('|');
    assert.ok(query220.length > 200 && query220.length <= 250, `Expected 201..250 char regex, got ${query220.length}`);

    const okRes = await registry.callToolDetailed('search_files', {
      query: query220,
      regex: true
    });
    assert.equal(okRes.isError, false, `220-char regex should be accepted, got: ${okRes.text}`);
    assert.match(okRes.text, /target_token_match/);

    const tooLong = 'a'.repeat(251);
    await assertRejectsCode(
      () => registry.callToolDetailed('search_files', { query: tooLong, regex: true }),
      'VALIDATION_ERROR',
      /250/
    );
  });

  it('[#24] pre-filters find_files paths lexically before invoking pathGuard.relOf / sync realpathSync', async (t) => {
    const files = { 'src/unique_needle_file.txt': 'hit\n' };
    for (let i = 0; i < 40; i++) {
      files[`src/decoy_${String(i).padStart(2, '0')}.txt`] = 'decoy\n';
    }
    const { registry, dir } = createTestRegistry(t, { files });

    const rgBin = await resolverMod.findSystemBinaryAsync('rg', dir);
    if (rgBin) {
      let realpathCalls = 0;
      const origRealpath = fs.realpathSync;
      const origNative = fs.realpathSync.native;
      fs.realpathSync = function spyRealpath(...args) {
        realpathCalls++;
        return origRealpath.apply(fs, args);
      };
      if (typeof origNative === 'function') {
        fs.realpathSync.native = function spyNative(...args) {
          realpathCalls++;
          return origNative.apply(fs, args);
        };
      }
      try {
        const res = await registry.callToolDetailed('find_files', { pattern: 'unique_needle_file.txt' });
        assert.equal(res.isError, false);
        assert.match(res.text, /unique_needle_file\.txt/);
        assert.ok(
          realpathCalls < 15,
          `Expected lexical pre-filtering before pathGuard.relOf (<< 40 realpathSync calls), saw ${realpathCalls}`
        );
      } finally {
        fs.realpathSync = origRealpath;
        if (typeof origNative === 'function') fs.realpathSync.native = origNative;
      }
    } else {
      const searchSrc = fs.readFileSync(path.resolve(__dirname, '../../server/tools/core/search.js'), 'utf8');
      assert.match(searchSrc, /function\s+toFastLexicalRel\s*\(/, 'search.js must define lexical pre-filtering helper toFastLexicalRel()');
    }
  });

  it('[#25] caches findSystemBinaryAsync lookups with TTL + clearBinaryLookupCache() and prewarmSystemBinariesAsync()', async (t) => {
    assert.equal(typeof resolverMod.clearBinaryLookupCache, 'function', 'process-resolver must export clearBinaryLookupCache()');
    assert.equal(typeof resolverMod.prewarmSystemBinariesAsync, 'function', 'process-resolver must export prewarmSystemBinariesAsync()');
    assert.ok(Number(resolverMod.BINARY_LOOKUP_CACHE_TTL_MS) >= 60_000, 'BINARY_LOOKUP_CACHE_TTL_MS must be >= 60s');

    const binDir = createTempDir(t, 'emcp-bin-cache-');
    const projDir = createTempDir(t, 'emcp-bin-proj-');
    const binName = `emcp_cache_probe_${Date.now()}`;
    const binFile = path.join(binDir, process.platform === 'win32' ? `${binName}.cmd` : binName);
    fs.writeFileSync(binFile, process.platform === 'win32' ? '@echo ok\r\n' : '#!/bin/sh\necho ok\n', { mode: 0o755 });

    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${prevPath || ''}`;
    resolverMod.clearBinaryLookupCache();
    try {
      const first = await resolverMod.findSystemBinaryAsync(binName, projDir);
      assert.ok(first, 'Expected binary to be resolved on first lookup');

      fs.unlinkSync(binFile);
      const cached = await resolverMod.findSystemBinaryAsync(binName, projDir);
      assert.equal(cached, first, 'Second lookup within TTL should return cached binary path');

      resolverMod.clearBinaryLookupCache();
      const afterClear = await resolverMod.findSystemBinaryAsync(binName, projDir);
      assert.equal(afterClear, '', 'After clearBinaryLookupCache(), deleted binary must return empty string');
    } finally {
      process.env.PATH = prevPath;
      resolverMod.clearBinaryLookupCache();
    }
  });

  it('[#26] enforces traversal deadline and directory-level excludeDir pruning in walkFiles()', async (t) => {
    const dir = createTempDir(t, 'emcp-walk-');
    writeFiles(dir, {
      'keep/good.txt': 'ok\n',
      'skip_me/nested/secret.txt': 'skip\n'
    });

    const pathGuard = createPathGuard({ getProjectRoot: () => dir });
    const fsHelpers = createFsHelpers({
      pathGuard,
      getProjectRoot: () => dir,
      isProtectSecrets: () => true,
      snapshots: { MAX_SINGLE_SNAPSHOT_BYTES: 1024 * 1024 }
    });

    const deadState = {
      root: dir,
      files: [],
      truncated: false,
      aborted: false,
      timedOut: false,
      ignore: null,
      deadline: Date.now() - 10
    };
    await fsHelpers.walkFiles(dir, deadState, 0, false, null);
    assert.equal(deadState.timedOut, true, 'walkFiles must set state.timedOut=true when deadline is exceeded');
    assert.equal(deadState.files.length, 0, 'walkFiles must abort traversal immediately when past deadline');

    let visitedExcluded = false;
    const origReaddir = fs.promises.readdir;
    fs.promises.readdir = async function spyReaddir(p, opts) {
      if (String(p).includes('skip_me')) visitedExcluded = true;
      return origReaddir.call(fs.promises, p, opts);
    };
    try {
      const pruneState = {
        root: dir,
        files: [],
        truncated: false,
        aborted: false,
        timedOut: false,
        ignore: null,
        deadline: Infinity,
        excludeDir: (_full, relPosix, name) => name === 'skip_me' || relPosix === 'skip_me'
      };
      await fsHelpers.walkFiles(dir, pruneState, 0, false, null);
      assert.equal(visitedExcluded, false, 'walkFiles must prune excluded directories before calling readdir on them');
      assert.ok(pruneState.files.some((f) => f.endsWith('good.txt')));
      assert.equal(pruneState.files.some((f) => f.includes('skip_me')), false);
    } finally {
      fs.promises.readdir = origReaddir;
    }
  });
});
