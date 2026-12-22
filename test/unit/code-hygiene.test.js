'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');

function collectJsRel(relDir) {
  const out = [];
  for (const entry of fs.readdirSync(path.join(ROOT, relDir), { withFileTypes: true })) {
    const rel = path.join(relDir, entry.name);
    if (entry.isDirectory()) out.push(...collectJsRel(rel));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(rel);
  }
  return out;
}

describe('code hygiene invariants', () => {
  it('all runtime JS files pass node --check syntax verification', () => {
    const jsFiles = [
      'easy-mcp.js',
      'server.js',
      ...collectJsRel('shared'),
      ...collectJsRel('dashboard'),
      ...collectJsRel('server')
    ];
    for (const rel of jsFiles) {
      execFileSync(process.execPath, ['--check', path.join(ROOT, rel)], { stdio: 'pipe' });
    }
  });

  it('async tool, snapshot, and CLI runner modules contain zero synchronous fs.*Sync calls', () => {
    const syncRe = /\bfs\.\w*Sync\b|\.(?:exists|stat|lstat|readFile|writeFile|readdir|mkdir|unlink|rename|rm|chmod|realpath|readlink)Sync\b/;
    const asyncOnlyFiles = [
      ...collectJsRel(path.join('server', 'tools')),
      path.join('server', 'snapshots.js')
    ];
    for (const rel of asyncOnlyFiles) {
      const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.equal(syncRe.test(content), false, `${rel} must not contain synchronous fs.*Sync calls`);
    }
  });

  it('package.json maintains strict zero-dependency policy', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(Object.keys(pkg.dependencies || {}).length, 0, 'dependencies must remain empty');
    assert.equal(Object.keys(pkg.devDependencies || {}).length, 0, 'devDependencies must remain empty');
  });

  it('dashboard/js/manifest.js matches all dashboard/js/**/*.js and shared/**/*.js modules with no orphans or duplicates', () => {
    const { DASHBOARD_SCRIPTS, SHARED_SCRIPTS } = require('../../dashboard/js/manifest');
    assert.ok(Array.isArray(DASHBOARD_SCRIPTS) && DASHBOARD_SCRIPTS.length > 0);
    assert.equal(new Set(DASHBOARD_SCRIPTS).size, DASHBOARD_SCRIPTS.length, 'DASHBOARD_SCRIPTS must not contain duplicates');
    assert.ok(Array.isArray(SHARED_SCRIPTS) && SHARED_SCRIPTS.length > 0);
    assert.equal(new Set(SHARED_SCRIPTS).size, SHARED_SCRIPTS.length, 'SHARED_SCRIPTS must not contain duplicates');

    const diskModules = collectJsRel(path.join('dashboard', 'js'))
      .map(rel => rel.slice(path.join('dashboard', 'js').length + 1).replace(/\\/g, '/'))
      .filter(rel => rel !== 'manifest.js')
      .sort();
    assert.deepEqual([...DASHBOARD_SCRIPTS].sort(), diskModules, 'DASHBOARD_SCRIPTS must match all dashboard/js/**/*.js modules');

    const sharedModules = collectJsRel('shared')
      .map(rel => rel.slice('shared'.length + 1).replace(/\\/g, '/'))
      .sort();
    assert.deepEqual([...SHARED_SCRIPTS].sort(), sharedModules, 'SHARED_SCRIPTS must match all shared/**/*.js modules');
  });
});
