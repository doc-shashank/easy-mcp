'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { realpathOrAncestor } = require('../security');

function makeTempPath(filePath) {
  return `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
}

function writePrivateFileAtomic(filePath, content, { dirMode = 0o700, fileMode = 0o600 } = {}) {
  const dir = path.dirname(filePath);
  const tmp = makeTempPath(filePath);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: dirMode });
    fs.writeFileSync(tmp, content, { mode: fileMode });
    fs.renameSync(tmp, filePath);
    if (process.platform !== 'win32') {
      try { fs.chmodSync(filePath, fileMode); } catch {}
    }
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

async function writePrivateFileAtomicAsync(filePath, content, { dirMode = 0o700, fileMode = 0o600 } = {}) {
  const dir = path.dirname(filePath);
  const tmp = makeTempPath(filePath);
  try {
    await fs.promises.mkdir(dir, { recursive: true, mode: dirMode });
    await fs.promises.writeFile(tmp, content, { mode: fileMode });
    await fs.promises.rename(tmp, filePath);
    if (process.platform !== 'win32') {
      try { await fs.promises.chmod(filePath, fileMode); } catch {}
    }
  } catch (err) {
    try { await fs.promises.unlink(tmp); } catch {}
    throw err;
  }
}

function writePrivateJsonAtomic(filePath, data, opts = {}) {
  writePrivateFileAtomic(filePath, JSON.stringify(data, null, 2) + '\n', opts);
}

function readJsonFileSafe(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function canonicalProjectKey(dir, realpathFn = realpathOrAncestor) {
  const raw = (typeof dir === 'string' && dir.trim()) ? dir.trim() : '.';
  const resolved = path.resolve(raw);
  const canon = typeof realpathFn === 'function' ? realpathFn(resolved) : realpathOrAncestor(resolved);
  return process.platform === 'win32' ? canon.toLowerCase() : canon;
}

module.exports = {
  writePrivateFileAtomic,
  writePrivateFileAtomicAsync,
  writePrivateJsonAtomic,
  readJsonFileSafe,
  canonicalProjectKey
};
