'use strict';

const MAX_SERVER_LOGS = 300;
const MAX_TRANSPORT_ERRORS = 60;

function formatConsoleArgs(parts) {
  return parts.map(p => (typeof p === 'string' ? p : (() => { try { return JSON.stringify(p); } catch { return String(p); } })())).join(' ');
}

function createServerLogger({ interceptConsole = false, scheduleDashboardPush = () => {} } = {}) {
  let logSeq = 0;
  const serverLogs = [];
  const transportErrors = [];
  const redactSecrets = [];

  function registerRedactSecret(secret) {
    if (typeof secret === 'string' && secret.length >= 8 && !redactSecrets.includes(secret)) {
      redactSecrets.push(secret);
    }
  }

  function redactLogSecrets(text) {
    let out = String(text ?? '');
    for (const secret of redactSecrets) {
      if (secret && out.includes(secret)) out = out.split(secret).join('<redacted>');
    }
    return out;
  }

  function pushServerLog(level, source, text, extra = {}) {
    const clean = redactLogSecrets(text).replace(/\r\n/g, '\n').trimEnd();
    if (!clean) return;
    serverLogs.push({
      id: ++logSeq,
      ts: new Date().toISOString(),
      level: level || 'info',
      source: source || 'server',
      text: clean.slice(0, 2000),
      ...(extra.callId ? { callId: extra.callId } : {}),
      ...(extra.workspaceId ? { workspaceId: extra.workspaceId } : {})
    });
    if (serverLogs.length > MAX_SERVER_LOGS) serverLogs.splice(0, serverLogs.length - MAX_SERVER_LOGS);
    scheduleDashboardPush('logs');
  }

  function recordTransportError(req, status, message, extra = {}) {
    let cleanPath = '';
    try {
      const rawUrl = String(req?.url || '');
      cleanPath = rawUrl.split('?')[0].replace(/^((?:\/w\/[^/]+)?\/mcp)\/[^/]+$/, '$1/<token>');
    } catch {}
    transportErrors.unshift({
      ts: new Date().toISOString(),
      method: String(req?.method || ''),
      path: cleanPath || '/',
      status: Number(status) || 0,
      message: String(message || 'Transport error').slice(0, 400),
      bytes: Number(extra.bytes ?? req?.headers?.['content-length'] ?? 0) || 0,
      host: String(req?.headers?.host || '').slice(0, 120),
      ua: String(req?.headers?.['user-agent'] || '').slice(0, 120)
    });
    if (transportErrors.length > MAX_TRANSPORT_ERRORS) transportErrors.length = MAX_TRANSPORT_ERRORS;
    pushServerLog('error', 'http', `${String(req?.method || 'REQ')} ${cleanPath || '/'} -> HTTP ${Number(status) || 0}: ${String(message || 'Transport error').slice(0, 240)}`);
  }

  function resetAll() {
    transportErrors.length = 0;
    serverLogs.length = 0;
    logSeq = 0;
  }

  const origConsoleLog = console.log.bind(console);
  const origConsoleWarn = console.warn.bind(console);
  const origConsoleError = console.error.bind(console);

  if (interceptConsole) {
    console.log = (...parts) => { origConsoleLog(...parts); pushServerLog('info', 'server', formatConsoleArgs(parts)); };
    console.warn = (...parts) => { origConsoleWarn(...parts); pushServerLog('warn', 'server', formatConsoleArgs(parts)); };
    console.error = (...parts) => { origConsoleError(...parts); pushServerLog('error', 'server', formatConsoleArgs(parts)); };
  }

  function restoreConsole() {
    if (interceptConsole) {
      console.log = origConsoleLog;
      console.warn = origConsoleWarn;
      console.error = origConsoleError;
    }
  }

  return {
    serverLogs,
    transportErrors,
    origConsoleLog,
    origConsoleWarn,
    origConsoleError,
    registerRedactSecret,
    redactLogSecrets,
    pushServerLog,
    recordTransportError,
    resetAll,
    restoreConsole
  };
}

module.exports = {
  MAX_SERVER_LOGS,
  MAX_TRANSPORT_ERRORS,
  createServerLogger
};
