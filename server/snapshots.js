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

async function renameCrossDevice(src, dst) {
  try {
    await fs.promises.rename(src, dst);
  } catch (err) {
    if (!err || err.code !== 'EXDEV') throw err;
    const st = await fs.promises.lstat(src);
    if (st.isDirectory()) {
      await fs.promises.cp(src, dst, { recursive: true, force: true });
      await fs.promises.rm(src, { recursive: true, force: true });
    } else {
      await fs.promises.copyFile(src, dst);
      await fs.promises.unlink(src);
    }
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
    const rawList = Array.isArray(entries) ? entries : [];
    const list = rawList.map(e => (e && typeof e === 'object' ? { ...e, reverted: false, revertedAt: null } : e));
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

  function canPartialRevertSnapshot(s) {
    return !!s && !s.unavailableReason && Array.isArray(s.entries) && s.entries.length > 1 && s.entries.every(e => e && e.kind === 'file');
  }

  function describeSnapshotEntry(e, idx) {
    if (!e || typeof e !== 'object') {
      return { index: idx, kind: 'unknown', rel: '', srcRel: '', dstRel: '', existed: false, actionLabel: 'Restore', reverted: false, revertedAt: null };
    }
    if (e.kind === 'move') {
      return {
        index: idx,
        kind: 'move',
        rel: e.dstRel || e.srcRel || '',
        srcRel: e.srcRel || '',
        dstRel: e.dstRel || '',
        existed: true,
        actionLabel: `Move back ${e.dstRel || '?'} → ${e.srcRel || '?'}`,
        reverted: !!e.reverted,
        revertedAt: e.revertedAt || null
      };
    }
    return {
      index: idx,
      kind: 'file',
      rel: e.rel || '',
      srcRel: '',
      dstRel: '',
      existed: !!e.existed,
      actionLabel: e.existed ? 'Restore previous content' : 'Remove created file',
      reverted: !!e.reverted,
      revertedAt: e.revertedAt || null
    };
  }

  function getSnapshotMeta(callId) {
    const s = callSnapshots.get(callId);
    if (!s) {
      return {
        canRevert: false,
        reverted: false,
        revertedAt: null,
        partialReverted: false,
        revertedCount: 0,
        totalEntryCount: 0,
        canPartialRevert: false,
        revertNote: '',
        entries: []
      };
    }
    const entries = (!s.unavailableReason && Array.isArray(s.entries)) ? s.entries : [];
    const totalEntryCount = entries.length;
    const revertedCount = entries.filter(e => e && e.reverted).length;
    const remainingCount = totalEntryCount - revertedCount;
    return {
      canRevert: !s.reverted && remainingCount > 0 && !s.unavailableReason,
      reverted: !!s.reverted,
      revertedAt: s.revertedAt || null,
      partialReverted: !s.reverted && revertedCount > 0,
      revertedCount,
      totalEntryCount,
      canPartialRevert: canPartialRevertSnapshot(s) && remainingCount > 0,
      revertNote: s.unavailableReason || '',
      entries: entries.map(describeSnapshotEntry)
    };
  }

  async function revertCallSnapshotAsync(callId, force = false, opts = {}) {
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

    const unrevIndices = [];
    for (let i = 0; i < snap.entries.length; i++) {
      if (!snap.entries[i].reverted) unrevIndices.push(i);
    }
    if (!unrevIndices.length) {
      throw new HttpError(400, `Call #${callId} has no remaining entries to revert`);
    }

    let selectedIndices = unrevIndices;
    if (opts && Array.isArray(opts.entryIndices)) {
      const seen = new Set();
      const cleaned = [];
      for (const rawIdx of opts.entryIndices) {
        const idx = Number(rawIdx);
        if (!Number.isInteger(idx) || idx < 0 || idx >= snap.entries.length) {
          throw new HttpError(400, `Invalid snapshot entry index: ${rawIdx}`);
        }
        if (seen.has(idx)) continue;
        seen.add(idx);
        if (snap.entries[idx].reverted) {
          throw new HttpError(400, `Snapshot entry #${idx} (${snap.entries[idx].rel || snap.entries[idx].dstRel || 'file'}) was already reverted`);
        }
        cleaned.push(idx);
      }
      if (!cleaned.length) {
        throw new HttpError(400, 'Select at least one file to revert');
      }
      cleaned.sort((a, b) => a - b);
      const isPartialSelection = cleaned.length < snap.entries.length;
      if (isPartialSelection && !canPartialRevertSnapshot(snap)) {
        throw new HttpError(400, 'Snapshots containing file moves must be reverted atomically');
      }
      selectedIndices = cleaned;
    }

    const selectedEntries = selectedIndices.map(i => snap.entries[i]);

    // Re-validate every target path against jail, Secret Guard & git-internal guards
    for (const e of selectedEntries) {
      if (e.kind === 'file') {
        pathGuard.resolveInProject(e.abs);
        if (typeof pathGuard.assertWritable === 'function') pathGuard.assertWritable(e.abs);
        pathGuard.assertNotSensitive(e.abs);
        pathGuard.assertNotGitInternal(e.abs);
      } else if (e.kind === 'move') {
        pathGuard.resolveInProject(e.srcAbs);
        pathGuard.resolveInProject(e.dstAbs);
        if (typeof pathGuard.assertWritable === 'function') {
          pathGuard.assertWritable(e.srcAbs);
          pathGuard.assertWritable(e.dstAbs);
        }
        pathGuard.assertNotSensitive(e.srcAbs);
        pathGuard.assertNotSensitive(e.dstAbs);
        pathGuard.assertNotGitInternal(e.srcAbs);
        pathGuard.assertNotGitInternal(e.dstAbs);
      }
    }

    // Conflict detection: verify file(s) on disk match post-call state unless force === true
    if (!force) {
      const conflicts = [];
      for (const e of selectedEntries) {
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
        const err = new HttpError(409, `File(s) modified after call #${callId}: ${conflicts.join(', ')}. Force revert?`, 'SNAPSHOT_CONFLICT');
        err.conflict = true;
        err.conflicts = conflicts;
        throw err;
      }
    }

    // Apply revert in reverse order
    const nowIso = new Date().toISOString();
    const revertedPaths = [];
    for (let i = selectedIndices.length - 1; i >= 0; i--) {
      const e = snap.entries[selectedIndices[i]];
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
          await renameCrossDevice(e.dstAbs, e.srcAbs);
        }
        if (e.dstExisted && Buffer.isBuffer(e.dstPrevBuf)) {
          await fs.promises.mkdir(path.dirname(e.dstAbs), { recursive: true });
          await fs.promises.writeFile(e.dstAbs, e.dstPrevBuf);
        }
        revertedPaths.push(`moved back ${e.dstRel} → ${e.srcRel}`);
      }
      e.reverted = true;
      e.revertedAt = nowIso;
    }

    const totalCount = snap.entries.length;
    const revertedCount = snap.entries.filter(e => e.reverted).length;
    const allReverted = revertedCount >= totalCount;
    if (allReverted) {
      snap.reverted = true;
      snap.revertedAt = nowIso;
    }
    if (pushServerLog) {
      const partialNote = !allReverted ? `, partial ${revertedCount}/${totalCount}` : '';
      pushServerLog('warn', 'server', `Reverted call #${callId} (${snap.tool}${force ? ', forced' : ''}${partialNote}): ${revertedPaths.join(', ')}`, { callId });
    }
    return {
      callId,
      revertedAt: nowIso,
      partial: !allReverted,
      revertedCount,
      totalCount,
      details: revertedPaths
    };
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
