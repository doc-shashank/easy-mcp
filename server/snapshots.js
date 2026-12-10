'use strict';

const fs = require('fs');
const path = require('path');
const { HttpError, sha256Buf } = require('./security');

const MAX_SNAPSHOTS = 30;
const MAX_SNAPSHOT_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_SINGLE_SNAPSHOT_BYTES = 5 * 1024 * 1024;

function formatBytesShort(n) {
  const b = Number(n) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

async function pathExists(p) {
  try {
    await fs.promises.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * In-memory snapshot ring buffer for 1-click Undo / Revert in the Call Detail Drawer.
 * All restore / conflict-check I/O runs asynchronously via fs.promises.
 */
function createSnapshotStore({ pathGuard, getProjectRoot, pushServerLog }) {
  const callSnapshots = new Map(); // callId -> { callId, ts, tool, projectRoot, totalBytes, reverted, revertedAt, unavailableReason, entries }

  function snapshotTotalBytes() {
    let sum = 0;
    for (const s of callSnapshots.values()) sum += s.totalBytes || 0;
    return sum;
  }

  function pruneCallSnapshots() {
    while (callSnapshots.size > MAX_SNAPSHOTS || snapshotTotalBytes() > MAX_SNAPSHOT_TOTAL_BYTES) {
      const oldestKey = callSnapshots.keys().next().value;
      if (oldestKey === undefined) break;
      callSnapshots.delete(oldestKey);
    }
  }

  function recordCallSnapshot(callId, tool, entries, unavailableReason = '') {
    if (!callId) return;
    const list = Array.isArray(entries) ? entries : [];
    let bytes = 0;
    for (const e of list) {
      if (e && Buffer.isBuffer(e.prevBuf)) bytes += e.prevBuf.length;
      if (e && Buffer.isBuffer(e.dstPrevBuf)) bytes += e.dstPrevBuf.length;
    }
    if (!unavailableReason && bytes > MAX_SNAPSHOT_TOTAL_BYTES) {
      unavailableReason = `Snapshot skipped (${formatBytesShort(bytes)} exceeds ${formatBytesShort(MAX_SNAPSHOT_TOTAL_BYTES)} ring buffer limit)`;
    }
    callSnapshots.set(callId, {
      callId,
      ts: new Date().toISOString(),
      tool,
      projectRoot: getProjectRoot(),
      totalBytes: unavailableReason ? 0 : bytes,
      reverted: false,
      revertedAt: null,
      unavailableReason: unavailableReason || '',
      entries: unavailableReason ? [] : list
    });
    pruneCallSnapshots();
  }

  function getSnapshotMeta(callId) {
    const s = callSnapshots.get(callId);
    if (!s) return { canRevert: false, reverted: false, revertedAt: null, revertNote: '' };
    return {
      canRevert: !s.reverted && Array.isArray(s.entries) && s.entries.length > 0 && !s.unavailableReason,
      reverted: !!s.reverted,
      revertedAt: s.revertedAt || null,
      revertNote: s.unavailableReason || ''
    };
  }

  async function revertCallSnapshotAsync(callId, force = false) {
    const snap = callSnapshots.get(callId);
    if (!snap) throw new HttpError(404, 'No snapshot available for this call (it may have been evicted or is read-only)');
    if (snap.reverted) throw new HttpError(400, `Call #${callId} was already reverted at ${snap.revertedAt}`);
    if (snap.unavailableReason || !snap.entries || !snap.entries.length) {
      throw new HttpError(400, snap.unavailableReason || 'Snapshot is not revertible');
    }
    const projectRoot = getProjectRoot();
    if (snap.projectRoot !== projectRoot) {
      throw new HttpError(400, `Cannot revert call #${callId}: active project folder changed (was "${snap.projectRoot}")`);
    }

    // Re-validate every target path against jail, Secret Guard & git-internal guards
    for (const e of snap.entries) {
      if (e.kind === 'file') {
        pathGuard.resolveInProject(e.abs);
        pathGuard.assertNotSensitive(e.abs);
        pathGuard.assertNotGitInternal(e.abs);
      } else if (e.kind === 'move') {
        pathGuard.resolveInProject(e.srcAbs);
        pathGuard.resolveInProject(e.dstAbs);
        pathGuard.assertNotSensitive(e.srcAbs);
        pathGuard.assertNotSensitive(e.dstAbs);
        pathGuard.assertNotGitInternal(e.srcAbs);
        pathGuard.assertNotGitInternal(e.dstAbs);
      }
    }

    // Conflict detection: verify file(s) on disk match post-call state unless force === true
    if (!force) {
      const conflicts = [];
      for (const e of snap.entries) {
        if (e.supersededInBatch) continue;
        if (e.kind === 'file') {
          const existsNow = await pathExists(e.abs);
          if (e.postHash === null) {
            if (existsNow) conflicts.push(e.rel);
          } else {
            if (!existsNow) {
              conflicts.push(e.rel);
            } else {
              try {
                const curHash = sha256Buf(await fs.promises.readFile(e.abs));
                if (curHash !== e.postHash) conflicts.push(e.rel);
              } catch {
                conflicts.push(e.rel);
              }
            }
          }
        } else if (e.kind === 'move') {
          const checkSrc = !e.supersededSrcInBatch;
          const checkDst = !e.supersededDstInBatch;
          if (!checkSrc && !checkDst) continue;
          const dstExists = checkDst ? await pathExists(e.dstAbs) : true;
          const srcExists = checkSrc ? await pathExists(e.srcAbs) : false;
          if ((checkDst && !dstExists) || (checkSrc && srcExists)) {
            conflicts.push(`${e.srcRel} → ${e.dstRel}`);
          } else if (checkDst && e.postHash) {
            try {
              const curHash = sha256Buf(await fs.promises.readFile(e.dstAbs));
              if (curHash !== e.postHash) conflicts.push(e.dstRel);
            } catch {
              conflicts.push(e.dstRel);
            }
          }
        }
      }
      if (conflicts.length) {
        const err = new HttpError(409, `File(s) modified after call #${callId}: ${conflicts.join(', ')}. Force revert?`);
        err.conflict = true;
        throw err;
      }
    }

    // Apply revert in reverse order
    const revertedPaths = [];
    for (let i = snap.entries.length - 1; i >= 0; i--) {
      const e = snap.entries[i];
      if (e.kind === 'file') {
        if (e.existed) {
          await fs.promises.mkdir(path.dirname(e.abs), { recursive: true });
          await fs.promises.writeFile(e.abs, e.prevBuf);
          revertedPaths.push(`restored ${e.rel}`);
        } else {
          if (await pathExists(e.abs)) {
            await fs.promises.unlink(e.abs);
            revertedPaths.push(`removed ${e.rel}`);
          } else {
            revertedPaths.push(`${e.rel} (already absent)`);
          }
        }
      } else if (e.kind === 'move') {
        if (await pathExists(e.dstAbs)) {
          await fs.promises.mkdir(path.dirname(e.srcAbs), { recursive: true });
          await fs.promises.rename(e.dstAbs, e.srcAbs);
        }
        if (e.dstExisted && Buffer.isBuffer(e.dstPrevBuf)) {
          await fs.promises.mkdir(path.dirname(e.dstAbs), { recursive: true });
          await fs.promises.writeFile(e.dstAbs, e.dstPrevBuf);
        }
        revertedPaths.push(`moved back ${e.dstRel} → ${e.srcRel}`);
      }
    }

    snap.reverted = true;
    snap.revertedAt = new Date().toISOString();
    if (pushServerLog) {
      pushServerLog('warn', 'server', `Reverted call #${callId} (${snap.tool}${force ? ', forced' : ''}): ${revertedPaths.join(', ')}`, { callId });
    }
    return { callId, revertedAt: snap.revertedAt, details: revertedPaths };
  }

  function clearSnapshots() {
    callSnapshots.clear();
  }

  return {
    MAX_SINGLE_SNAPSHOT_BYTES,
    formatBytesShort,
    recordCallSnapshot,
    getSnapshotMeta,
    revertCallSnapshotAsync,
    clearSnapshots
  };
}

module.exports = {
  MAX_SNAPSHOTS,
  MAX_SNAPSHOT_TOTAL_BYTES,
  MAX_SINGLE_SNAPSHOT_BYTES,
  formatBytesShort,
  createSnapshotStore
};
