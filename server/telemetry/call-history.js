'use strict';

const { formatCallSummary, formatCallSummaryTokens } = require('../tools');
const { buildErrorSummaryTokens, summaryTokensToText } = require('../../shared/summary-tokens');

const MAX_RECENT_CALLS = 120;
const RPC_DEDUP_TTL_MS = 60000;
const RPC_DEDUP_MAX = 200;

const RESULT_PREVIEW_TOOLS = new Set([
  'execute_command', 'run_preset', 'background_job',
  'project_summary', 'list_directory', 'find_files', 'git',
  'dotnet_build', 'dotnet_test', 'dotnet_format', 'dotnet_project',
  'cargo_check', 'cargo_build', 'cargo_test', 'cargo_lint',
  'node_script', 'node_test', 'node_typecheck',
  'python_test', 'python_lint', 'python_typecheck',
  'available_paths', 'execute',
  'batch', 'batch_read'
]);

function createCallHistory({
  workspaceId,
  allocateCallId,
  redactLogSecrets = (s) => String(s ?? ''),
  pushServerLog = () => {},
  noteSessionActivity = () => {},
  scheduleDashboardPush = () => {}
}) {
  let startedAt = Date.now();
  let totalCalls = 0;
  let totalErrors = 0;
  const recentCalls = [];
  const inFlightCalls = new Map();
  const recentRpcCalls = new Map();

  function pruneRecentRpcCalls() {
    const now = Date.now();
    for (const [k, entry] of recentRpcCalls.entries()) {
      if (!entry.inFlight && now - entry.ts > RPC_DEDUP_TTL_MS) {
        recentRpcCalls.delete(k);
      }
    }
    while (recentRpcCalls.size > RPC_DEDUP_MAX) {
      const oldestKey = recentRpcCalls.keys().next().value;
      if (oldestKey === undefined) break;
      recentRpcCalls.delete(oldestKey);
    }
  }

  function getRpcEntry(rpcKey) {
    return rpcKey ? (recentRpcCalls.get(rpcKey) || null) : null;
  }

  function setRpcInFlight(rpcKey, promise) {
    if (!rpcKey) return;
    recentRpcCalls.set(rpcKey, { inFlight: true, promise, ts: Date.now() });
    pruneRecentRpcCalls();
  }

  function setRpcResult(rpcKey, result) {
    if (!rpcKey) return;
    recentRpcCalls.set(rpcKey, { inFlight: false, result, ts: Date.now() });
    pruneRecentRpcCalls();
  }

  function getInFlight(id) {
    return inFlightCalls.get(id) || null;
  }

  function listInFlight() {
    return [...inFlightCalls.values()].sort((a, b) => b.id - a.id);
  }

  function findRecentCall(id) {
    return recentCalls.find(x => x.id === id) || null;
  }

  function getStats() {
    return {
      totalCalls,
      totalErrors,
      inFlightCount: inFlightCalls.size
    };
  }

  function recordCallStarted(entry) {
    inFlightCalls.set(entry.id, entry);
    scheduleDashboardPush('calls');
  }

  function recordCall(tool, ok, ms, extra = {}) {
    totalCalls++;
    if (!ok) totalErrors++;
    let argsStr = '';
    try { argsStr = JSON.stringify(extra.args ?? {}); } catch { argsStr = String(extra.args); }
    const fullArgs = argsStr.slice(0, 20000);
    const fullError = extra.error ? String(extra.error).slice(0, 20000) : '';
    const fullResult = (ok && RESULT_PREVIEW_TOOLS.has(tool) && extra.result != null)
      ? redactLogSecrets(String(extra.result)).slice(0, 20000)
      : '';
    const summaryTokens = ok
      ? formatCallSummaryTokens(tool, extra.args, extra.meta)
      : buildErrorSummaryTokens(tool, extra.args, extra.meta, fullError, extra.summary);
    const summary = extra.summary || (ok ? formatCallSummary(tool, extra.args, extra.meta) : summaryTokensToText(summaryTokens));
    const callId = extra.id || allocateCallId();
    const tsVal = extra.ts || new Date().toISOString();
    const startedAtVal = typeof extra.startedAt === 'number' && Number.isFinite(extra.startedAt)
      ? extra.startedAt
      : (Date.parse(tsVal) || Date.now());
    const entry = {
      id: callId,
      ts: tsVal,
      startedAt: startedAtVal,
      tool,
      ok,
      ms,
      summary: String(summary || '').slice(0, 300),
      summaryTokens,
      meta: extra.meta || null,
      args: fullArgs.slice(0, 400),
      error: fullError.slice(0, 600),
      argsFull: fullArgs,
      errorFull: fullError,
      resultFull: fullResult,
      sessionId: extra.sessionId ? String(extra.sessionId).slice(0, 8) : '',
      source: extra.source || 'MCP',
      ua: String(extra.userAgent || '').slice(0, 200),
      workspaceId
    };
    // Maintain strict descending call-id (start-time) order even when long calls finish after later ones
    let insertIdx = 0;
    const numericCallId = Number(callId);
    while (insertIdx < recentCalls.length && Number(recentCalls[insertIdx].id) > numericCallId) {
      insertIdx++;
    }
    recentCalls.splice(insertIdx, 0, entry);
    if (recentCalls.length > MAX_RECENT_CALLS) {
      recentCalls.length = MAX_RECENT_CALLS;
    }
    const logText = ok
      ? `$ ${tool} — ${String(summary || tool).slice(0, 220)} (${ms} ms)`
      : `$ ${tool} — FAILED (${ms} ms): ${fullError.split(/\r?\n/)[0].slice(0, 240)}`;
    pushServerLog(ok ? 'ok' : 'error', 'tool', logText, { callId, workspaceId });
    noteSessionActivity(extra.sessionId);
  }

  function recordCallCompleted(tool, ok, ms, extra = {}) {
    inFlightCalls.delete(extra.id);
    recordCall(tool, ok, ms, extra);
    scheduleDashboardPush('calls');
  }

  function clearInFlight() {
    inFlightCalls.clear();
    recentRpcCalls.clear();
  }

  function reset() {
    recentCalls.length = 0;
    inFlightCalls.clear();
    recentRpcCalls.clear();
    totalCalls = 0;
    totalErrors = 0;
    startedAt = Date.now();
  }

  return {
    get startedAt() { return startedAt; },
    set startedAt(v) { startedAt = v; },
    get totalCalls() { return totalCalls; },
    set totalCalls(v) { totalCalls = v; },
    get totalErrors() { return totalErrors; },
    set totalErrors(v) { totalErrors = v; },
    recentCalls,
    inFlightCalls,
    recentRpcCalls,
    pruneRecentRpcCalls,
    getRpcEntry,
    setRpcInFlight,
    setRpcResult,
    getInFlight,
    listInFlight,
    findRecentCall,
    getStats,
    recordCallStarted,
    recordCall,
    recordCallCompleted,
    clearInFlight,
    reset
  };
}

module.exports = {
  MAX_RECENT_CALLS,
  RPC_DEDUP_TTL_MS,
  RPC_DEDUP_MAX,
  RESULT_PREVIEW_TOOLS,
  createCallHistory
};
