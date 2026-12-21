'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const cache = new Map();

function probe(name, fn) {
  if (!cache.has(name)) {
    try {
      cache.set(name, fn());
    } catch (err) {
      cache.set(name, { available: false, reason: err?.message || String(err) });
    }
  }
  return cache.get(name);
}

function hasGit() {
  return probe('git', () => {
    execFileSync('git', ['--version'], { stdio: 'pipe', timeout: 5000 });
    return { available: true, reason: '' };
  });
}

function hasGitSubmodule() {
  return probe('git-submodule', () => {
    const g = hasGit();
    if (!g.available) return g;
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-cap-sub-'));
    try {
      const sub = path.join(base, 'sub');
      const main = path.join(base, 'main');
      fs.mkdirSync(sub, { recursive: true });
      fs.mkdirSync(main, { recursive: true });
      const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(base, 'empty.gitconfig') };
      const run = (cwd, ...args) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'init.defaultBranch=main', ...args], { cwd, env, stdio: 'pipe', timeout: 10000 });
      run(sub, 'init');
      run(sub, 'config', 'user.email', 'cap@test.local');
      run(sub, 'config', 'user.name', 'Cap');
      fs.writeFileSync(path.join(sub, 'a.txt'), 'a\n');
      run(sub, 'add', 'a.txt');
      run(sub, 'commit', '-m', 'sub');

      run(main, 'init');
      run(main, 'config', 'user.email', 'cap@test.local');
      run(main, 'config', 'user.name', 'Cap');
      fs.writeFileSync(path.join(main, 'b.txt'), 'b\n');
      run(main, 'add', 'b.txt');
      run(main, 'commit', '-m', 'main');
      run(main, '-c', 'protocol.file.allow=always', 'submodule', 'add', sub, 'm');
      return { available: true, reason: '' };
    } catch (err) {
      return { available: false, reason: `git submodule add unavailable in this environment (${err.code || err.status || 'exec error'})` };
    } finally {
      try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }); } catch {}
    }
  });
}

function hasFileSymlinkSupport() {
  return probe('symlink-file', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-cap-sym-'));
    try {
      const target = path.join(base, 'target.txt');
      const link = path.join(base, 'link.txt');
      fs.writeFileSync(target, 'ok');
      fs.symlinkSync(target, link, 'file');
      return { available: true, reason: '' };
    } catch (err) {
      return { available: false, reason: `OS does not permit file symlinks (${err.code || err.message})` };
    } finally {
      try { fs.rmSync(base, { recursive: true, force: true }); } catch {}
    }
  });
}

function hasDirSymlinkSupport() {
  return probe('symlink-dir', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-cap-dsym-'));
    try {
      const target = path.join(base, 'target');
      const link = path.join(base, 'link');
      fs.mkdirSync(target);
      fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
      return { available: true, reason: '' };
    } catch (err) {
      return { available: false, reason: `OS does not permit dir symlinks/junctions (${err.code || err.message})` };
    } finally {
      try { fs.rmSync(base, { recursive: true, force: true }); } catch {}
    }
  });
}

function hasNpm() {
  return probe('npm', () => {
    if (process.platform === 'win32') {
      execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm --version'], { stdio: 'pipe', timeout: 5000, windowsHide: true });
    } else {
      execFileSync('npm', ['--version'], { stdio: 'pipe', timeout: 5000 });
    }
    return { available: true, reason: '' };
  });
}

function hasPowerShell() {
  return probe('powershell', () => {
    if (process.platform !== 'win32') return { available: false, reason: 'Windows-only capability' };
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Write-Output OK'], { stdio: 'pipe', timeout: 8000 });
    return { available: true, reason: '' };
  });
}

const PROBES = {
  git: hasGit,
  gitSubmodule: hasGitSubmodule,
  fileSymlink: hasFileSymlinkSupport,
  dirSymlink: hasDirSymlinkSupport,
  npm: hasNpm,
  powershell: hasPowerShell
};

function requireCapability(t, capabilityName) {
  const fn = PROBES[capabilityName];
  if (!fn) throw new Error(`Unknown capability probe: ${capabilityName}`);
  const result = fn();
  if (!result.available) {
    t.skip(result.reason || `Capability "${capabilityName}" unavailable`);
    return false;
  }
  return true;
}

module.exports = {
  hasGit,
  hasGitSubmodule,
  hasFileSymlinkSupport,
  hasDirSymlinkSupport,
  hasNpm,
  hasPowerShell,
  requireCapability
};
