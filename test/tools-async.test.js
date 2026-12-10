'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { createPathGuard } = require('../server/security');
const { createSnapshotStore } = require('../server/snapshots');
const { DEFAULT_DETACH_AFTER_MS, createToolRegistry, sliceCommandOutput, findClosestRegion } = require('../server/tools');

function setupWorkspace(t, { disableShell = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-async-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let seq = 0;
  const pathGuard = createPathGuard({
    getProjectRoot: () => dir,
    isSkipJail: () => false,
    isDisableShell: () => disableShell,
    isProtectSecrets: () => true
  });
  const snapshots = createSnapshotStore({
    pathGuard,
    getProjectRoot: () => dir,
    pushServerLog: () => {}
  });
  const registry = createToolRegistry({
    pathGuard,
    snapshots,
    getProjectRoot: () => dir,
    setProjectAsync: async () => dir,
    isReadOnly: () => false,
    isDisableShell: () => disableShell,
    isSkipJail: () => false,
    isProtectSecrets: () => true,
    getDisabledTools: () => new Set(),
    loadPresets: () => ({}),
    nextCallId: () => ++seq,
    onCallStarted: () => {},
    onCallCompleted: () => {}
  });

  return { dir, snapshots, registry };
}

test('async file tools, directory traversal, search secret skipping, and snapshot revert', async (t) => {
  const { dir, snapshots, registry } = setupWorkspace(t);

  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { test: 'node --test' } }));
  fs.writeFileSync(path.join(dir, '.env'), 'FIND_ME_SECRET=12345\n');

  // write_file
  const w1 = await registry.callTool('write_file', { path: 'src/a.js', content: 'const x = 1;\n// FIND_ME_SECRET\n' });
  assert.match(w1, /Created src\/a\.js/);

  // write_files
  const w2 = await registry.callTool('write_files', {
    files: [
      { path: 'src/b.js', content: 'export const b = 2;\n' },
      { path: 'src/nested/c.js', content: 'export const c = 3;\n' }
    ]
  });
  assert.match(w2, /Created src\/b\.js/);
  assert.match(w2, /Created src\/nested\/c\.js/);

  // edit_file + snapshot revert + conflict handling + surrounding context snippet
  const e1 = await registry.callTool('edit_file', { path: 'src/a.js', old_text: 'const x = 1;', new_text: 'const x = 99;' });
  assert.match(e1, /Edited src\/a\.js/);
  assert.match(e1, /1\|const x = 99;/);
  assert.match(e1, /2\|\/\/ FIND_ME_SECRET/);
  assert.match(fs.readFileSync(path.join(dir, 'src/a.js'), 'utf8'), /const x = 99;/);

  // Normal revert works for call #3 (edit_file)
  const rev1 = await snapshots.revertCallSnapshotAsync(3, false);
  assert.equal(rev1.callId, 3);
  assert.match(fs.readFileSync(path.join(dir, 'src/a.js'), 'utf8'), /const x = 1;/);

  // Conflict detection on call #1 revert
  await registry.callTool('write_file', { path: 'conflict.txt', content: 'v1\n' });
  const c4 = await registry.callTool('edit_file', { path: 'conflict.txt', old_text: 'v1', new_text: 'v2' });
  assert.match(c4, /Edited/);
  fs.writeFileSync(path.join(dir, 'conflict.txt'), 'external_change\n');
  await assert.rejects(snapshots.revertCallSnapshotAsync(5, false), /modified after call/);
  const forced = await snapshots.revertCallSnapshotAsync(5, true);
  assert.equal(forced.callId, 5);
  assert.equal(fs.readFileSync(path.join(dir, 'conflict.txt'), 'utf8'), 'v1\n');

  // move_file + delete_file
  await registry.callTool('move_file', { from: 'conflict.txt', to: 'moved.txt' });
  assert.equal(fs.existsSync(path.join(dir, 'moved.txt')), true);
  await registry.callTool('delete_file', { path: 'moved.txt' });
  assert.equal(fs.existsSync(path.join(dir, 'moved.txt')), false);

  // list_directory depth 1 and depth 3
  const list1 = await registry.callTool('list_directory', { path: '.', depth: 1 });
  assert.match(list1, /src\//);
  const list3 = await registry.callTool('list_directory', { path: '.', depth: 3 });
  assert.match(list3, /nested\//);
  assert.match(list3, /c\.js/);

  // project_summary
  const summary = await registry.callTool('project_summary', {});
  assert.match(summary, /Node\.js \(package\.json\): demo@1\.0\.0/);

  // search_files skips .env and reports note
  const search = await registry.callTool('search_files', { query: 'FIND_ME_SECRET' });
  assert.match(search, /src\/a\.js/);
  assert.doesNotMatch(search, /=12345/);
  assert.match(search, /skipped 1 protected secret file/);

  // Regression (Bug 2): recursive .git guard blocks moving a parent folder containing a nested .git dir
  fs.mkdirSync(path.join(dir, 'vendor_repo', 'sub', '.git'), { recursive: true });
  await assert.rejects(
    registry.callTool('move_file', { from: 'vendor_repo', to: 'vendor_renamed' }),
    /\.git internals/
  );

  // Regression (Bug 6): .gitignore ** glob matches across nested directories
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored_tree/**\n');
  fs.mkdirSync(path.join(dir, 'ignored_tree', 'deep', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'ignored_tree', 'deep', 'nested', 'skip.js'), 'const NEEDLE_GITIGNORE = 1;\n');
  const giSearch = await registry.callTool('search_files', { query: 'NEEDLE_GITIGNORE' });
  assert.doesNotMatch(giSearch, /skip\.js/);

  // Regression (Bug 7): edit_file Pass 1 preserves CRLF when single-line old_text is replaced with multiline new_text
  fs.writeFileSync(path.join(dir, 'crlf.txt'), 'line1\r\nline2\r\nline3\r\n');
  await registry.callTool('edit_file', { path: 'crlf.txt', old_text: 'line2', new_text: 'line2a\nline2b' });
  assert.equal(fs.readFileSync(path.join(dir, 'crlf.txt'), 'utf8'), 'line1\r\nline2a\r\nline2b\r\nline3\r\n');

  // Regression (Bug 8): read_files handles start_line > total cleanly without inverted range or spurious error
  const rfPastEnd = await registry.callTool('read_files', {
    ranges: [
      { path: 'crlf.txt', start_line: 100 },
      { path: 'crlf.txt', start_line: 100, end_line: 120 }
    ]
  });
  assert.match(rfPastEnd, /requested start_line 100 is past end of file/);
  assert.doesNotMatch(rfPastEnd, /100-99/);

  // Regression (Bug 9): write_files rejects directory target up front without mutating earlier files
  fs.mkdirSync(path.join(dir, 'a_dir'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'atomic_check.txt'), 'original\n');
  await assert.rejects(
    registry.callTool('write_files', {
      files: [
        { path: 'atomic_check.txt', content: 'mutated\n' },
        { path: 'a_dir', content: 'cannot overwrite dir\n' }
      ]
    }),
    /directory/i
  );
  assert.equal(fs.readFileSync(path.join(dir, 'atomic_check.txt'), 'utf8'), 'original\n');

  // Regression (Bug 14): search_files rejects catastrophic-backtracking regex
  await assert.rejects(
    registry.callTool('search_files', { query: '(a+)+$', regex: true }),
    /Unsafe regex/
  );

  // Regression (Bug 18c): edit_file rejects mutually exclusive mode params
  await assert.rejects(
    registry.callTool('edit_file', { path: 'crlf.txt', old_text: 'line1', start_line: 1, new_text: 'x' }),
    /Cannot combine old_text/
  );
  await assert.rejects(
    registry.callTool('edit_file', { path: 'crlf.txt', insert_after_line: 1, start_line: 1, new_text: 'x' }),
    /Cannot combine insert_after_line/
  );

  // Tool schema quality: every tool has a title in toolList() and every parameter has a description
  for (const t of registry.TOOLS) {
    const props = t.inputSchema && t.inputSchema.properties;
    if (props && typeof props === 'object') {
      for (const [k, spec] of Object.entries(props)) {
        assert.ok(spec && typeof spec.description === 'string' && spec.description.trim().length > 0, `Missing description for ${t.name}.${k}`);
      }
    }
  }
  for (const entry of registry.toolList()) {
    assert.ok(typeof entry.title === 'string' && entry.title.trim().length > 0, `Missing title in toolList() for ${entry.name}`);
  }

  // Auto-detach default is 10s (10000ms) across constant and tool schemas
  assert.equal(DEFAULT_DETACH_AFTER_MS, 10000);
  for (const toolName of ['execute_command', 'run_preset']) {
    const tool = registry.TOOLS.find(t => t.name === toolName);
    assert.ok(tool, `Missing tool ${toolName}`);
    assert.match(tool.description, /default 10s/);
    assert.match(tool.inputSchema.properties.detach_after_ms.description, /default 10000/);
  }
});

test('search_files uses fast backend (rg or git-grep) inside a git repo while enforcing Secret Guard', async (t) => {
  const { dir, registry } = setupWorkspace(t);
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');

  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'hello.js'), 'const alpha = 1;\nconst FIND_FAST_TOKEN = 42;\nconst omega = 2;\n');
  fs.writeFileSync(path.join(dir, '.env'), 'FIND_FAST_TOKEN=super_secret_value\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored_out/**\n');
  fs.mkdirSync(path.join(dir, 'ignored_out', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'ignored_out', 'sub', 'skip.js'), 'const FIND_FAST_TOKEN = 0;\n');
  git('add', 'src/hello.js', '.gitignore');
  git('commit', '-m', 'init');

  const res = await registry.callToolDetailed('search_files', { query: 'FIND_FAST_TOKEN', context_lines: 1 });
  assert.ok(res.meta && (res.meta.backend === 'rg' || res.meta.backend === 'git-grep'), `Expected fast backend, got ${res.meta?.backend}`);
  assert.match(res.text, /=== src\/hello\.js ===/);
  assert.match(res.text, /1- const alpha = 1;/);
  assert.match(res.text, /2: const FIND_FAST_TOKEN = 42;/);
  assert.match(res.text, /3- const omega = 2;/);
  assert.doesNotMatch(res.text, /super_secret_value/);
  assert.doesNotMatch(res.text, /skip\.js/);
  assert.match(res.text, /skipped 1 protected secret file/);
});

test('search_files and git support submodules while enforcing Secret Guard, per-file caps, and offset pagination', async (t) => {
  const { dir, registry } = setupWorkspace(t);
  const subSrc = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-subsrc-'));
  t.after(() => fs.rmSync(subSrc, { recursive: true, force: true }));

  const runGitIn = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  runGitIn(subSrc, 'init');
  runGitIn(subSrc, 'config', 'user.email', 'test@example.com');
  runGitIn(subSrc, 'config', 'user.name', 'Test User');
  fs.writeFileSync(path.join(subSrc, 'subfile.js'), 'const SUB_NEEDLE = 101;\n');
  runGitIn(subSrc, 'add', 'subfile.js');
  runGitIn(subSrc, 'commit', '-m', 'sub init');

  runGitIn(dir, 'init');
  runGitIn(dir, 'config', 'user.email', 'test@example.com');
  runGitIn(dir, 'config', 'user.name', 'Test User');
  fs.writeFileSync(path.join(dir, 'root.js'), 'const SUB_NEEDLE = 1;\n');
  runGitIn(dir, 'add', 'root.js');
  runGitIn(dir, 'commit', '-m', 'root init');
  runGitIn(dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', subSrc, 'modules/sub');
  runGitIn(dir, 'commit', '-m', 'add submodule');

  // Put a secret file inside the submodule
  fs.writeFileSync(path.join(dir, 'modules', 'sub', '.env'), 'SUB_NEEDLE=secret_in_sub\n');

  // Root-level search finds both root.js and submodule file, skipping submodule .env
  const rootSearch = await registry.callToolDetailed('search_files', { query: 'SUB_NEEDLE' });
  assert.match(rootSearch.text, /root\.js/);
  assert.match(rootSearch.text, /modules\/sub\/subfile\.js/);
  assert.doesNotMatch(rootSearch.text, /secret_in_sub/);

  // Scoped search inside submodule works
  const subSearch = await registry.callToolDetailed('search_files', { query: 'SUB_NEEDLE', path: 'modules/sub' });
  assert.match(subSearch.text, /modules\/sub\/subfile\.js/);
  assert.doesNotMatch(subSearch.text, /secret_in_sub/);

  // git with repo_path operates on the submodule and still enforces Secret Guard + Jail
  fs.writeFileSync(path.join(dir, 'modules', 'sub', 'subfile.js'), 'const SUB_NEEDLE = 202;\n');
  const subStatus = await registry.callTool('git', { action: 'status', repo_path: 'modules/sub' });
  assert.match(subStatus, /subfile\.js/);
  const subDiff = await registry.callTool('git', { action: 'diff', repo_path: 'modules/sub' });
  assert.match(subDiff, /202/);
  const subLog = await registry.callTool('git', { action: 'log', repo_path: 'modules/sub', limit: 5 });
  assert.match(subLog, /sub init/);
  await assert.rejects(
    registry.callTool('git', { action: 'diff', repo_path: 'modules/sub', path: '.env' }),
    /Secret Guard/
  );
  await assert.rejects(
    registry.callTool('git', { action: 'diff', repo_path: 'modules/sub', path: '../root.js' }),
    /escapes repository/
  );

  // Per-file cap + offset pagination prevent starvation across files
  const manyLines = Array.from({ length: 30 }, (_, i) => `const PAGINATE_HIT_${i} = ${i};`).join('\n') + '\n';
  fs.writeFileSync(path.join(dir, 'z_file1.js'), manyLines);
  fs.writeFileSync(path.join(dir, 'z_file2.js'), manyLines);
  const page1 = await registry.callToolDetailed('search_files', {
    query: 'PAGINATE_HIT_',
    max_matches_per_file: 2,
    offset: 0
  });
  assert.match(page1.text, /z_file1\.js/);
  assert.match(page1.text, /z_file2\.js/);
  assert.match(page1.text, /\+28 more matches/);
  const page2 = await registry.callToolDetailed('search_files', {
    query: 'PAGINATE_HIT_',
    max_matches_per_file: 2,
    offset: 1
  });
  assert.match(page2.text, /skipped first 1 matching file\(s\) via offset/);
});

test('CRLF preservation, edit_files atomicity/rollback/revert, read_files partial errors, IDF closest region, and diagnostic slicing', async (t) => {
  const { dir, snapshots, registry } = setupWorkspace(t);

  // write_file & write_files preserve CRLF when overwriting existing CRLF files
  fs.writeFileSync(path.join(dir, 'win.txt'), 'a\r\nb\r\n');
  fs.writeFileSync(path.join(dir, 'win2.txt'), 'c\r\nd\r\n');
  await registry.callTool('write_file', { path: 'win.txt', content: 'x\ny\n' });
  assert.equal(fs.readFileSync(path.join(dir, 'win.txt'), 'utf8'), 'x\r\ny\r\n');
  await registry.callTool('write_files', {
    files: [
      { path: 'win.txt', content: 'p\nq\n' },
      { path: 'win2.txt', content: 'r\ns\n' }
    ]
  });
  assert.equal(fs.readFileSync(path.join(dir, 'win.txt'), 'utf8'), 'p\r\nq\r\n');
  assert.equal(fs.readFileSync(path.join(dir, 'win2.txt'), 'utf8'), 'r\r\ns\r\n');

  // edit_files atomically updates multiple files (preserving EOL) and reverts via snapshots
  fs.writeFileSync(path.join(dir, 'lf.txt'), 'one\ntwo\n');
  const efRes = await registry.callToolDetailed('edit_files', {
    edits: [
      { path: 'win.txt', old_text: 'p', new_text: 'p1\np2' },
      { path: 'lf.txt', old_text: 'two', new_text: 'two_updated' }
    ]
  });
  assert.equal(fs.readFileSync(path.join(dir, 'win.txt'), 'utf8'), 'p1\r\np2\r\nq\r\n');
  assert.equal(fs.readFileSync(path.join(dir, 'lf.txt'), 'utf8'), 'one\ntwo_updated\n');
  assert.equal(efRes.meta.files.length, 2);

  // edit_files rolls back / does not write any file if a later edit fails
  await assert.rejects(
    registry.callTool('edit_files', {
      edits: [
        { path: 'win.txt', old_text: 'p1', new_text: 'SHOULD_NOT_LAND' },
        { path: 'lf.txt', old_text: 'DOES_NOT_EXIST', new_text: 'x' }
      ]
    }),
    /old_text not found/
  );
  assert.equal(fs.readFileSync(path.join(dir, 'win.txt'), 'utf8'), 'p1\r\np2\r\nq\r\n');

  // Snapshot revert restores both files from edit_files (call #3)
  await snapshots.revertCallSnapshotAsync(3, false);
  assert.equal(fs.readFileSync(path.join(dir, 'win.txt'), 'utf8'), 'p\r\nq\r\n');
  assert.equal(fs.readFileSync(path.join(dir, 'lf.txt'), 'utf8'), 'one\ntwo\n');

  // read_files partial failure returns isError: false, total failure returns isError: true
  const rfPartial = await registry.callToolDetailed('read_files', { paths: ['lf.txt', 'nope1.txt', 'nope2.txt'] });
  assert.equal(rfPartial.isError, false);
  assert.match(rfPartial.text, /read_files: 1 succeeded, 2 failed/);
  assert.match(rfPartial.text, /1\|one/);
  assert.match(rfPartial.text, /\[error\]/);
  const rfAllFail = await registry.callToolDetailed('read_files', { paths: ['nope1.txt', 'nope2.txt'] });
  assert.equal(rfAllFail.isError, true);

  // findClosestRegion prefers rare identifier lines over boilerplate & returns null on zero meaningful match
  const bigLines = [];
  for (let i = 0; i < 40; i++) {
    bigLines.push('const value = true;');
    bigLines.push('{');
    bigLines.push('  return;');
    bigLines.push('}');
  }
  bigLines.push('function computeUniqueSpectrogramDelta(bins) {', '  return bins.length;', '}');
  const bigText = bigLines.join('\n');
  const hitRegion = findClosestRegion(bigText, 'function computeUniqueSpectrogramDelta(bins) {\n  return 0;\n}');
  assert.ok(hitRegion);
  assert.match(hitRegion.snippet, /computeUniqueSpectrogramDelta/);
  const noRegion = findClosestRegion(bigText, '{\n  totallyMissingIdentifierXYZ();\n}');
  assert.equal(noRegion, null);

  // sliceCommandOutput preserves middle compiler/test error lines
  const headPad = Array.from({ length: 120 }, (_, i) => `Build step ${i}: compiling normal file_${i}.cs...`).join('\n');
  const midErr = '\nsrc/Parser.cs(42,10): error CS1002: ; expected\nsrc/App.ts(10,5): error TS2322: Type string is not assignable.\n';
  const tailPad = Array.from({ length: 300 }, (_, i) => `Tail summary line ${i}: copying output artifact_${i}.dll...`).join('\n');
  const sliced = sliceCommandOutput(headPad + midErr + tailPad, 16000);
  assert.match(sliced, /extracted 2 error\/failure diagnostic line\(s\) from middle/);
  assert.match(sliced, /error CS1002/);
  assert.match(sliced, /error TS2322/);
});

test('shell rate limiting, background_job list metadata/active_only, and PowerShell quoting', async (t) => {
  const { registry } = setupWorkspace(t, { disableShell: false });

  // Launch a slow background job and verify 500ms / 2000ms running-command guards
  const cmdSlow = `"${process.execPath}" -e "setTimeout(()=>{}, 3000)"`;
  const j1 = await registry.callToolDetailed('background_job', { action: 'start', command: cmdSlow });
  const jobId = j1.meta.id;
  t.after(async () => {
    try { await registry.callTool('background_job', { action: 'stop', id: jobId }); } catch {}
  });

  // Same command within 2000ms is rejected
  await assert.rejects(
    registry.callTool('execute_command', { command: cmdSlow }),
    /Rate limited: the exact same command is already running/
  );
  // Different command within 500ms is rejected
  await assert.rejects(
    registry.callTool('execute_command', { command: `"${process.execPath}" -e "console.log(1)"` }),
    /Rate limited: another command/
  );

  // background_job(list) reports status, pid, startedAt, elapsed/duration, and supports active_only
  const listAll = await registry.callTool('background_job', { action: 'list' });
  assert.match(listAll, /\[running, pid \d+, started .*?, elapsed /);

  await registry.callTool('background_job', { action: 'stop', id: jobId });
  const listAfterStop = await registry.callTool('background_job', { action: 'list' });
  assert.match(listAfterStop, /\[stopped, started .*?, duration /);
  const listActiveOnly = await registry.callTool('background_job', { action: 'list', active_only: true });
  assert.equal(listActiveOnly, 'No jobs.');

  // Sequential commands run immediately once previous command exits
  const seq1 = await registry.callTool('execute_command', { command: `"${process.execPath}" -e "console.log('SEQ1')"` });
  const seq2 = await registry.callTool('execute_command', { command: `"${process.execPath}" -e "console.log('SEQ2')"` });
  assert.match(seq1, /SEQ1/);
  assert.match(seq2, /SEQ2/);

  if (process.platform === 'win32') {
    const ps = await registry.callTool('execute_command', {
      shell: 'powershell',
      command: `if ('alpha' -match '^(alpha|beta)$') { Write-Output 'PS_PIPE_OK' }`
    });
    assert.match(ps, /PS_PIPE_OK/);
  }
});

test('all JS files pass syntax check and tools/snapshots avoid fs.*Sync', () => {
  const root = path.resolve(__dirname, '..');
  const jsFiles = [
    'easy-mcp.js',
    'server.js',
    path.join('dashboard', 'app.js'),
    ...fs.readdirSync(path.join(root, 'server'))
      .filter(f => f.endsWith('.js'))
      .map(f => path.join('server', f))
  ];
  for (const rel of jsFiles) {
    execFileSync(process.execPath, ['--check', path.join(root, rel)], { stdio: 'pipe' });
  }

  const syncRe = /\bfs\.\w*Sync\b|\.(?:exists|stat|lstat|readFile|writeFile|readdir|mkdir|unlink|rename|rm|chmod|realpath|readlink)Sync\b/;
  for (const rel of [path.join('server', 'tools.js'), path.join('server', 'snapshots.js')]) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.equal(syncRe.test(content), false, `${rel} must not contain synchronous fs.*Sync calls`);
  }
});
