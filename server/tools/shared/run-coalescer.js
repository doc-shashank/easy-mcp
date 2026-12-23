'use strict';

const SHELL_DEDUP_COOLDOWN_MS = 8000;
const SHELL_DEDUP_MAX = 100;
const OVERLAP_RATE_LIMIT_MS = 500;

function normalizeShellCmd(cmd) {
  return String(cmd || '').trim().replace(/\s+/g, ' ');
}

function canonKeyPath(p) {
  return process.platform === 'win32' ? String(p || '').toLowerCase() : String(p || '');
}

/**
 * Pure decision & bookkeeping tracker for active and recently completed command runs.
 * Evaluates duplicate coalescing, stale pre-edit detection, completed-run caching, and
 * cross-command overlap/rate-limiting without mutating external process state.
 */
function createRunCoalescer({ now = Date.now, onClearCache = null } = {}) {
  const nowFn = typeof now === 'function' ? now : Date.now;
  const activeRuns = new Map();
  const recentCompletedRuns = new Map();
  let runSeq = 0;
  let lastWorkspaceMutationAt = 0;
  let workspaceMutationEpoch = 0;

  function pruneCompletedRuns() {
    const ts = nowFn();
    for (const [k, v] of recentCompletedRuns.entries()) {
      if (ts - v.ts > SHELL_DEDUP_COOLDOWN_MS) recentCompletedRuns.delete(k);
    }
    while (recentCompletedRuns.size > SHELL_DEDUP_MAX) {
      const oldest = recentCompletedRuns.keys().next().value;
      if (oldest === undefined) break;
      recentCompletedRuns.delete(oldest);
    }
  }

  function recordCompleted(cmdNorm, exitCode, output, errorCode = '', runMutationEpoch = workspaceMutationEpoch) {
    if (!cmdNorm || runMutationEpoch !== workspaceMutationEpoch) return;
    recentCompletedRuns.set(cmdNorm, { ts: nowFn(), exitCode, output, errorCode });
    pruneCompletedRuns();
  }

  function releaseRun(runId) {
    if (runId != null) activeRuns.delete(runId);
  }

  function releaseByJobId(jobId) {
    if (!jobId) return;
    for (const [k, entry] of activeRuns.entries()) {
      if (entry.jobId === jobId) activeRuns.delete(k);
    }
  }

  function clearCompletedCache() {
    workspaceMutationEpoch++;
    lastWorkspaceMutationAt = nowFn();
    recentCompletedRuns.clear();
    try { if (typeof onClearCache === 'function') onClearCache(); } catch {}
  }

  function clearActiveRuns() {
    activeRuns.clear();
  }

  function evaluate(cmdNorm, { force = false, allowCompletedCache = true } = {}) {
    const ts = nowFn();
    pruneCompletedRuns();
    let latestAny = null;
    let latestSame = null;
    for (const entry of activeRuns.values()) {
      if (!latestAny || entry.startedAt > latestAny.startedAt) latestAny = entry;
      if (entry.cmdNorm === cmdNorm && (!latestSame || entry.startedAt > latestSame.startedAt)) latestSame = entry;
    }

    if (!force && latestSame) {
      const elapsedMs = ts - latestSame.startedAt;
      const isStalePreEdit = latestSame.mutationEpoch < workspaceMutationEpoch || latestSame.startedAt < lastWorkspaceMutationAt;
      if (isStalePreEdit) {
        return { action: 'stale_running', entry: latestSame, elapsedMs };
      }
      return { action: 'coalesce_running', entry: latestSame, elapsedMs };
    }

    if (!force && allowCompletedCache) {
      const cached = recentCompletedRuns.get(cmdNorm);
      if (cached && (ts - cached.ts) <= SHELL_DEDUP_COOLDOWN_MS) {
        return {
          action: 'coalesce_cached',
          ageMs: ts - cached.ts,
          exitCode: cached.exitCode,
          output: cached.output,
          errorCode: cached.errorCode || ''
        };
      }
    }

    if (latestAny && latestAny.cmdNorm !== cmdNorm) {
      const elapsedMs = ts - latestAny.startedAt;
      if (elapsedMs < OVERLAP_RATE_LIMIT_MS) {
        return {
          action: 'rate_limited',
          entry: latestAny,
          elapsedMs,
          waitMs: OVERLAP_RATE_LIMIT_MS - elapsedMs
        };
      }
      if (!latestAny.jobId) {
        return { action: 'proceed', overlapEntry: latestAny, overlapElapsedMs: elapsedMs, nowMs: ts };
      }
    }

    return { action: 'proceed', overlapEntry: null, overlapElapsedMs: 0, nowMs: ts };
  }

  function registerRun(cmdNorm, rawCmd, startedAt = nowFn()) {
    const runId = ++runSeq;
    const entry = {
      runId,
      cmdNorm,
      rawCmd: String(rawCmd || ''),
      startedAt,
      mutationEpoch: workspaceMutationEpoch,
      pid: null,
      jobId: null,
      promoteNow: null,
      getPartialOutput: null
    };
    activeRuns.set(runId, entry);
    return { runId, entry };
  }

  return {
    evaluate,
    registerRun,
    releaseRun,
    releaseByJobId,
    recordCompleted,
    clearCompletedCache,
    clearActiveRuns,
    getMutationEpoch: () => workspaceMutationEpoch
  };
}

module.exports = {
  SHELL_DEDUP_COOLDOWN_MS,
  SHELL_DEDUP_MAX,
  OVERLAP_RATE_LIMIT_MS,
  normalizeShellCmd,
  canonKeyPath,
  createRunCoalescer
};
