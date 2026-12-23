'use strict';

const MAX_SESSION_EVENTS = 60;
const MAX_MCP_SESSIONS = 50;
const MAX_SSE_SESSIONS = 50;
const SESSION_IDLE_MS = 8 * 60 * 60 * 1000;
const SESSION_PROBE_IDLE_MS = 15 * 60 * 1000;

function createSessionStore({ scheduleDashboardPush = () => {}, onPersist = () => {} } = {}) {
  const mcpSessions = new Map();
  const sseSessions = new Map();
  const sseSessionTokens = new Map();
  const sseSessionMeta = new Map();
  const sessionEvents = [];

  function logEvent(kind, action, id) {
    sessionEvents.unshift({
      ts: new Date().toISOString(),
      kind,
      action,
      id: String(id).slice(0, 8)
    });
    if (sessionEvents.length > MAX_SESSION_EVENTS) {
      sessionEvents.length = MAX_SESSION_EVENTS;
    }
    scheduleDashboardPush('sessions');
  }

  function noteSessionActivity(sessionId) {
    if (!sessionId) return;
    const now = Date.now();
    const mcpM = mcpSessions.get(sessionId);
    const sseM = sseSessionMeta.get(sessionId);
    if (mcpM) {
      mcpM.lastActivity = now;
      mcpM.calls = (mcpM.calls || 0) + 1;
      if (sseM) sseM.lastActivity = now;
      onPersist({ immediate: false });
    } else if (sseM) {
      sseM.lastActivity = now;
      sseM.calls = (sseM.calls || 0) + 1;
    }
  }

  function touchSession(sessionId) {
    if (!sessionId) return;
    const now = Date.now();
    const mcpM = mcpSessions.get(sessionId);
    if (mcpM) {
      mcpM.lastActivity = now;
      onPersist({ immediate: false });
    }
    const sseM = sseSessionMeta.get(sessionId);
    if (sseM) sseM.lastActivity = now;
  }

  function touchMcpSession(sessionId) {
    if (!sessionId) return;
    const mcpM = mcpSessions.get(sessionId);
    if (mcpM) {
      mcpM.lastActivity = Date.now();
      onPersist({ immediate: false });
    }
  }

  function hasSession(sessionId) {
    if (!sessionId) return false;
    return mcpSessions.has(sessionId) || sseSessions.has(sessionId);
  }

  function hasAnySession(sessionId) {
    if (!sessionId) return false;
    return mcpSessions.has(sessionId) || sseSessionMeta.has(sessionId) || sseSessions.has(sessionId);
  }

  function getSseToken(sessionId) {
    return sessionId ? (sseSessionTokens.get(sessionId) || null) : null;
  }

  function getSseStream(sessionId) {
    return sessionId ? (sseSessions.get(sessionId) || null) : null;
  }

  function registerMcpSession(sessionId, { authKind = '', clientId = null } = {}) {
    const now = Date.now();
    mcpSessions.set(sessionId, {
      createdAt: now,
      lastActivity: now,
      calls: 0,
      authKind,
      clientId
    });
    onPersist({ immediate: true });
    logEvent('streamable-http', 'opened', sessionId);
  }

  function closeSseSession(sessionId, action = 'closed') {
    const sseRes = sseSessions.get(sessionId);
    const meta = sseSessionMeta.get(sessionId);
    const hadAny =
      sseSessions.delete(sessionId) |
      sseSessionTokens.delete(sessionId) |
      sseSessionMeta.delete(sessionId);
    if (sseRes) {
      try { if (!sseRes.writableEnded && !sseRes.destroyed) sseRes.end(); } catch {}
    }
    if (hadAny) logEvent(meta?.kind || 'sse', action, sessionId);
    return !!hadAny;
  }

  function registerSseSession(sseId, res, tokenRecord, kind) {
    if (sseSessions.has(sseId)) {
      closeSseSession(sseId, 'replaced');
    }
    if (sseSessions.size >= MAX_SSE_SESSIONS) {
      const oldest = [...sseSessionMeta.entries()].sort((a, b) => (a[1].lastActivity || a[1].createdAt) - (b[1].lastActivity || b[1].createdAt));
      for (const [oldId] of oldest.slice(0, sseSessions.size - MAX_SSE_SESSIONS + 1)) {
        const oldRes = sseSessions.get(oldId);
        const oldKind = sseSessionMeta.get(oldId)?.kind || 'sse';
        sseSessions.delete(oldId);
        sseSessionTokens.delete(oldId);
        sseSessionMeta.delete(oldId);
        try { oldRes?.end(); } catch {}
        logEvent(oldKind, 'evicted', oldId);
      }
    }
    const now = Date.now();
    sseSessions.set(sseId, res);
    sseSessionTokens.set(sseId, tokenRecord);
    sseSessionMeta.set(sseId, { kind, createdAt: now, lastActivity: now, calls: 0 });
    const linkedMcp = mcpSessions.get(sseId);
    if (linkedMcp) linkedMcp.lastActivity = now;
    logEvent(kind, 'opened', sseId);
  }

  function releaseSseSessionIfCurrent(sseId, res, kind) {
    if (sseSessions.get(sseId) === res) {
      sseSessions.delete(sseId);
      sseSessionTokens.delete(sseId);
      if (sseSessionMeta.delete(sseId)) logEvent(kind, 'closed', sseId);
    }
  }

  function pruneIdleSessions() {
    const now = Date.now();
    let changed = false;
    for (const [id, m] of mcpSessions) {
      if (sseSessions.has(id)) continue;
      const idleLimit = (m.calls || 0) > 0 ? SESSION_IDLE_MS : SESSION_PROBE_IDLE_MS;
      if (now - (m.lastActivity || m.createdAt) > idleLimit) {
        mcpSessions.delete(id);
        logEvent('streamable-http', 'expired', id);
        changed = true;
      }
    }
    if (mcpSessions.size > MAX_MCP_SESSIONS) {
      const oldest = [...mcpSessions.entries()]
        .filter(([id]) => !sseSessions.has(id))
        .sort((a, b) => (a[1].lastActivity || a[1].createdAt) - (b[1].lastActivity || b[1].createdAt));
      for (const [id] of oldest.slice(0, mcpSessions.size - MAX_MCP_SESSIONS)) {
        mcpSessions.delete(id);
        logEvent('streamable-http', 'evicted', id);
        changed = true;
      }
    }
    if (changed) onPersist({ immediate: false });
  }

  function deleteSession(sessionId) {
    const hadMcp = mcpSessions.delete(sessionId);
    if (hadMcp) onPersist({ immediate: true });
    const hadSse = closeSseSession(sessionId, 'closed');
    if (hadMcp && !hadSse) logEvent('streamable-http', 'closed', sessionId);
    return hadMcp || hadSse;
  }

  function revokeOAuthSessions(clientId = null) {
    let closed = 0;
    let mcpChanged = false;
    for (const [sid, entry] of [...sseSessionTokens.entries()]) {
      if (entry && entry.kind === 'oauth' && (!clientId || entry.clientId === clientId)) {
        if (closeSseSession(sid, 'revoked')) closed++;
      }
    }
    for (const [sid, meta] of [...mcpSessions.entries()]) {
      if (meta && meta.authKind === 'oauth' && (!clientId || meta.clientId === clientId)) {
        mcpSessions.delete(sid);
        mcpChanged = true;
        logEvent('streamable-http', 'revoked', sid);
        if (sseSessions.has(sid) || sseSessionTokens.has(sid) || sseSessionMeta.has(sid)) {
          closeSseSession(sid, 'revoked');
        }
        closed++;
      }
    }
    if (mcpChanged) onPersist({ immediate: true });
    return closed;
  }

  function clear({ keepPersisted = false } = {}) {
    const count = new Set([...mcpSessions.keys(), ...sseSessions.keys()]).size;
    const hadMcp = mcpSessions.size > 0;
    for (const res of sseSessions.values()) {
      try { if (!res.writableEnded && !res.destroyed) res.end(); } catch {}
    }
    sseSessions.clear();
    sseSessionTokens.clear();
    mcpSessions.clear();
    sseSessionMeta.clear();
    sessionEvents.length = 0;
    if (!keepPersisted && hadMcp) onPersist({ immediate: true });
    return count;
  }

  function exportMcpSessions() {
    const entries = {};
    for (const [id, m] of mcpSessions.entries()) {
      entries[id] = {
        createdAt: Number(m.createdAt) || Date.now(),
        lastActivity: Number(m.lastActivity) || Date.now(),
        calls: Math.max(0, Math.floor(Number(m.calls) || 0)),
        authKind: typeof m.authKind === 'string' ? m.authKind : '',
        clientId: typeof m.clientId === 'string' && m.clientId ? m.clientId : null
      };
    }
    return entries;
  }

  function importMcpSessions(entries) {
    if (!entries || typeof entries !== 'object') return 0;
    const now = Date.now();
    let loaded = 0;
    for (const [id, m] of Object.entries(entries)) {
      if (typeof id !== 'string' || !/^[a-f0-9]{16,64}$/i.test(id)) continue;
      if (!m || typeof m !== 'object') continue;
      const createdAt = Number(m.createdAt) || now;
      const lastActivity = Number(m.lastActivity) || createdAt;
      const calls = Math.max(0, Math.floor(Number(m.calls) || 0));
      const idleLimit = calls > 0 ? SESSION_IDLE_MS : SESSION_PROBE_IDLE_MS;
      if (now - lastActivity > idleLimit) continue;
      mcpSessions.set(id, {
        createdAt,
        lastActivity,
        calls,
        authKind: typeof m.authKind === 'string' ? m.authKind : '',
        clientId: typeof m.clientId === 'string' && m.clientId ? m.clientId : null
      });
      loaded++;
    }
    if (mcpSessions.size > MAX_MCP_SESSIONS) {
      const oldest = [...mcpSessions.entries()]
        .sort((a, b) => (a[1].lastActivity || a[1].createdAt) - (b[1].lastActivity || b[1].createdAt));
      for (const [id] of oldest.slice(0, mcpSessions.size - MAX_MCP_SESSIONS)) {
        mcpSessions.delete(id);
        loaded = Math.max(0, loaded - 1);
      }
    }
    return loaded;
  }

  function broadcastToolsListChanged() {
    const payload = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n\n`;
    for (const res of sseSessions.values()) {
      try { res.write(payload); } catch {}
    }
    scheduleDashboardPush('tools');
  }

  function broadcastResourcesListChanged() {
    const payload = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' })}\n\n`;
    for (const res of sseSessions.values()) {
      try { res.write(payload); } catch {}
    }
  }

  function getActiveCount() {
    return new Set([...mcpSessions.keys(), ...sseSessions.keys()]).size;
  }

  function listMergedSessions() {
    const sessionMap = new Map();
    for (const [id, m] of mcpSessions.entries()) {
      const created = m.createdAt || Date.now();
      const last = m.lastActivity || created;
      sessionMap.set(id, {
        kind: 'streamable-http',
        id: id.slice(0, 8),
        createdAt: new Date(created).toISOString(),
        lastActivity: new Date(last).toISOString(),
        calls: m.calls || 0,
        _ts: last,
        _created: created
      });
    }
    for (const [id, m] of sseSessionMeta.entries()) {
      const created = m.createdAt || Date.now();
      const last = m.lastActivity || created;
      const existing = sessionMap.get(id);
      if (existing) {
        const mergedCreated = Math.min(existing._created, created);
        const mergedLast = Math.max(existing._ts, last);
        existing.kind = 'streamable-http+sse';
        existing.createdAt = new Date(mergedCreated).toISOString();
        existing.lastActivity = new Date(mergedLast).toISOString();
        existing.calls = (existing.calls || 0) + (m.calls || 0);
        existing._created = mergedCreated;
        existing._ts = mergedLast;
      } else {
        sessionMap.set(id, {
          kind: m.kind,
          id: id.slice(0, 8),
          createdAt: new Date(created).toISOString(),
          lastActivity: new Date(last).toISOString(),
          calls: m.calls || 0,
          _ts: last,
          _created: created
        });
      }
    }
    return [...sessionMap.values()]
      .sort((a, b) => b._ts - a._ts)
      .map(({ _ts, _created, ...s }) => s);
  }

  return {
    mcpSessions,
    sseSessions,
    sseSessionTokens,
    sseSessionMeta,
    sessionEvents,
    logEvent,
    noteSessionActivity,
    touchSession,
    touchMcpSession,
    hasSession,
    hasAnySession,
    getSseToken,
    getSseStream,
    registerMcpSession,
    registerSseSession,
    releaseSseSessionIfCurrent,
    pruneIdleSessions,
    closeSseSession,
    deleteSession,
    revokeOAuthSessions,
    clear,
    exportMcpSessions,
    importMcpSessions,
    broadcastToolsListChanged,
    broadcastResourcesListChanged,
    getActiveCount,
    listMergedSessions
  };
}

module.exports = {
  MAX_SESSION_EVENTS,
  MAX_MCP_SESSIONS,
  MAX_SSE_SESSIONS,
  SESSION_IDLE_MS,
  SESSION_PROBE_IDLE_MS,
  createSessionStore
};
