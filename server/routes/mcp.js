'use strict';

const crypto = require('crypto');
const {
  ScopeError,
  safeEqual,
  getClientRateKey,
  createRateLimiter,
  isLocalAdminRequest
} = require('../security');
const { scopeAllowsRead } = require('../auth/scopes');
const { READ_ONLY_TOOLS } = require('../tools');

const MAX_SSE_SESSIONS = 50;
const MAX_RPC_BATCH = 25;
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const LATEST_PROTOCOL_VERSION = '2025-11-25';
const ISO_DATE_VERSION_RE = /^\d{4}-\d{2}-\d{2}$/;
const RPC_DEDUP_TTL_MS = 60000;
const ALL_MASTER_SCOPES = new Set(['mcp', 'mcp:read', 'mcp:write', 'mcp:shell']);

const WS_TRANSPORT_RE = /^\/w\/(ws_default|ws_[a-f0-9]{6,12})(\/(mcp|sse|messages|call)(?:\/([^/]+))?)$/;
const ROOT_MCP_TOKEN_RE = /^\/mcp\/([^/]+)$/;
const WS_PATH_PREFIX_RE = /^\/w\/([^/]+)(?:\/|$)/;
const WS_OAUTH_ANY_RE = /\/w\/(ws_default|ws_[a-f0-9]{6,12})(?:\/|$)/;

function normalizeRouteWsId(seg) {
  return seg === 'ws_default' ? 'default' : seg;
}

function extractOAuthWorkspaceId(pathname) {
  if (typeof pathname !== 'string') return 'default';
  const m = WS_OAUTH_ANY_RE.exec(pathname);
  return m ? normalizeRouteWsId(m[1]) : 'default';
}

function parseTransportRoute(pathname) {
  if (typeof pathname !== 'string') return null;
  const wsMatch = WS_TRANSPORT_RE.exec(pathname);
  if (wsMatch) {
    const wsId = normalizeRouteWsId(wsMatch[1]);
    const canonicalPath = '/' + wsMatch[3];
    const rawToken = wsMatch[4];
    if (rawToken !== undefined && canonicalPath !== '/mcp') return null;
    return {
      wsId,
      canonicalPath,
      pathToken: rawToken ? decodeURIComponent(rawToken) : '',
      isLegacyRootRoute: false
    };
  }
  const rootTok = ROOT_MCP_TOKEN_RE.exec(pathname);
  if (rootTok) {
    return {
      wsId: 'default',
      canonicalPath: '/mcp',
      pathToken: decodeURIComponent(rootTok[1]),
      isLegacyRootRoute: true
    };
  }
  if (pathname === '/mcp' || pathname === '/sse' || pathname === '/messages' || pathname === '/call') {
    return { wsId: 'default', canonicalPath: pathname, pathToken: '', isLegacyRootRoute: true };
  }
  return null;
}

function bearerOf(req, url) {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7)
    : (req.headers['x-easy-mcp-token'] || url.searchParams.get('token') || req._pathToken || '');
}

function createMcpRouter({
  version,
  getWorkspaceManager,
  getOAuth,
  getTunnel,
  getMasterToken,
  loadPresetsDetailed,
  getPublicUrlForRequest,
  sendJson,
  readBody,
  readJsonBody,
  pushServerLog,
  recordTransportError
}) {
  const bearerFailLimiter = createRateLimiter({ windowMs: 60000, maxPerKey: 20, maxGlobal: 60 });

  function isWorkspaceExposedOnRequest(ws, req, listenPort) {
    if (!ws) return false;
    if (isLocalAdminRequest(req, listenPort)) return true;
    const tunnel = getTunnel();
    const activeProviders = tunnel.getActiveProviders();
    const hasPublicTunnel = activeProviders.length > 0 || !!tunnel.getPublicUrl();
    if (!hasPublicTunnel) return true;
    if (ws.tunnelMode === 'none') return false;
    const reqProvider = tunnel.matchRequestProvider(req);
    if (reqProvider === 'cloudflare' || reqProvider === 'funnel') {
      const st = tunnel.getProviderState(reqProvider);
      return ws.tunnelMode === reqProvider && (st.active || !!tunnel.getPublicUrl(reqProvider));
    }
    return activeProviders.includes(ws.tunnelMode);
  }

  function authorized(req, url, ws) {
    if (!ws) return null;
    const given = bearerOf(req, url);
    if (!given) return null;
    const wsToken = ws.instantToken || '';
    if (wsToken && safeEqual(given, wsToken)) {
      return {
        ok: true,
        kind: 'workspace',
        clientId: null,
        scope: 'mcp',
        scopes: ALL_MASTER_SCOPES,
        workspaceId: ws.id
      };
    }
    // Backwards-compatible Master Token fallback for Default Workspace / legacy /mcp & CLI --token
    if (ws.isDefault) {
      const masterTok = getMasterToken() || '';
      if (masterTok && safeEqual(given, masterTok)) {
        return {
          ok: true,
          kind: 'master',
          clientId: null,
          scope: 'mcp',
          scopes: ALL_MASTER_SCOPES,
          workspaceId: ws.id
        };
      }
    }
    const sid = url.searchParams.get('sessionId');
    const sseAuth = sid ? ws.sessions.getSseToken(sid) : null;
    if (sseAuth && safeEqual(given, sseAuth.token)) {
      return {
        ok: true,
        kind: sseAuth.kind || 'sse',
        clientId: sseAuth.clientId || null,
        scope: sseAuth.scope,
        scopes: sseAuth.scopes,
        workspaceId: ws.id
      };
    }
    return getOAuth().verifyOAuthBearer(given, ws.id);
  }

  function authenticateTransportRequest(req, res, url, transportRoute, activeWs, listenPort) {
    const workspaceManager = getWorkspaceManager();
    const oauth = getOAuth();
    const canonicalPath = transportRoute ? transportRoute.canonicalPath : url.pathname;
    if (transportRoute && !activeWs) {
      sendJson(res, 404, { error: 'Workspace not found' });
      return false;
    }
    if (!transportRoute && WS_PATH_PREFIX_RE.test(url.pathname)) {
      sendJson(res, 404, { error: 'Workspace not found' });
      return false;
    }
    const authTargetWs = activeWs || workspaceManager.getDefaultWorkspace();
    if (!isWorkspaceExposedOnRequest(authTargetWs, req, listenPort)) {
      if (transportRoute) recordTransportError(req, 403, `Workspace "${authTargetWs.name}" is not exposed on the active tunnel`);
      sendJson(res, 403, { error: 'Workspace is not exposed on the active tunnel' });
      return false;
    }
    const rateKey = getClientRateKey(req);
    const isProtectedTransport = !!transportRoute;
    const preCheck = bearerFailLimiter.check(rateKey);
    if (!preCheck.allowed) {
      if (isProtectedTransport) recordTransportError(req, 429, 'Rate limit exceeded (too many authentication failures)');
      res.setHeader('Retry-After', String(preCheck.retryAfterSec));
      sendJson(res, 429, { error: 'rate_limited', error_description: 'Too many authentication failures, try again in a minute' });
      return false;
    }

    const authCtx = authorized(req, url, authTargetWs);
    if (!authCtx) {
      const given = bearerOf(req, url);
      const hasToken = !!given;
      const isQuietUnauthDelete = isProtectedTransport && canonicalPath === '/mcp' && !hasToken && req.method === 'DELETE';
      if (!isQuietUnauthDelete) {
        const failRes = bearerFailLimiter.record(rateKey);
        if (!failRes.allowed) {
          if (isProtectedTransport) recordTransportError(req, 429, 'Rate limit exceeded (too many authentication failures)');
          res.setHeader('Retry-After', String(failRes.retryAfterSec));
          sendJson(res, 429, { error: 'rate_limited', error_description: 'Too many authentication failures, try again in a minute' });
          return false;
        }
      }
      if (isProtectedTransport) {
        const cleanPath = String(url.pathname || '/').replace(/^((?:\/w\/[^/]+)?\/mcp)\/[^/]+$/, '$1/<token>');
        if (canonicalPath === '/mcp' && !hasToken && ['GET', 'HEAD', 'POST'].includes(req.method)) {
          pushServerLog('info', 'http', `${req.method} ${cleanPath} -> HTTP 401 (OAuth discovery / client probe)`, { workspaceId: authTargetWs.id });
          authTargetWs.sessions.logEvent('mcp', 'oauth-probe', rateKey);
        } else if (isQuietUnauthDelete) {
          // Quietly return 401 for unauthenticated MCP client DELETE cleanup retries without flooding Console/transport errors
        } else if (hasToken && oauth.isExpiredOAuthToken(given, authTargetWs.id)) {
          pushServerLog('warn', 'http', `${req.method} ${cleanPath} -> HTTP 401 (Expired OAuth access token — awaiting refresh)`, { workspaceId: authTargetWs.id });
          authTargetWs.sessions.logEvent('oauth', 'token-expired', rateKey);
        } else {
          recordTransportError(req, 401, hasToken ? 'Unauthorized (invalid or expired token)' : 'Unauthorized (missing bearer token)');
        }
      }
      if (canonicalPath === '/mcp') {
        const reqPublicUrl = getPublicUrlForRequest(req, authTargetWs.id);
        const base = reqPublicUrl || `http://${req.headers.host || '127.0.0.1:' + listenPort}`;
        const wsRouteSeg = authTargetWs.isDefault ? 'ws_default' : authTargetWs.id;
        const prSuffix = (transportRoute && transportRoute.isLegacyRootRoute) ? '' : `/w/${wsRouteSeg}/mcp`;
        res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource${prSuffix}"`);
      }
      if (req.method === 'HEAD') {
        res.writeHead(401);
        res.end();
        return false;
      }
      sendJson(res, 401, { error: 'Unauthorized' });
      return false;
    }
    req._auth = authCtx;
    return true;
  }

  async function handleRpc(ws, msg, sessionId, source, userAgent, authCtx, signal = null, rpcOpts = {}) {
    const { id, method, params } = msg || {};
    const reply = (result) => ({ jsonrpc: '2.0', id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    switch (method) {
      case 'initialize': {
        if (!params || typeof params !== 'object' || Array.isArray(params)) {
          return fail(-32602, 'Invalid params: expected object with protocolVersion');
        }
        const pv = params.protocolVersion;
        if (typeof pv !== 'string') {
          return fail(-32602, `Unsupported protocolVersion ${JSON.stringify(pv)}. Supported: ${[...SUPPORTED_PROTOCOL_VERSIONS].join(', ')}`);
        }
        let negotiatedPv = pv;
        if (!SUPPORTED_PROTOCOL_VERSIONS.has(pv)) {
          if (ISO_DATE_VERSION_RE.test(pv) && pv > LATEST_PROTOCOL_VERSION) {
            negotiatedPv = LATEST_PROTOCOL_VERSION;
          } else {
            return fail(-32602, `Unsupported protocolVersion ${JSON.stringify(pv)}. Supported: ${[...SUPPORTED_PROTOCOL_VERSIONS].join(', ')}`);
          }
        }
        const presetNames = Object.keys(loadPresetsDetailed(ws.projectRoot, ws.id).effectivePresets);
        const { profile: activeProfile, effReadOnly, effDisableShell } = ws.toolRegistry.getEffectivePolicy();
        const policyNotes = [`Active profile: ${activeProfile.name}`];
        if (activeProfile.kind === 'csharp') {
          policyNotes.push('Use structured dotnet_build, dotnet_test, dotnet_format, and dotnet_project tools for .NET workflows');
        } else if (activeProfile.kind === 'rust') {
          policyNotes.push('Use structured cargo_check, cargo_build, cargo_test, and cargo_lint tools for Rust / Cargo workflows');
        } else if (activeProfile.kind === 'node') {
          policyNotes.push('Use structured node_script, node_test, and node_typecheck tools for Node.js / TypeScript workflows');
        } else if (activeProfile.kind === 'python') {
          policyNotes.push('Use structured python_test, python_lint, and python_typecheck tools for Python workflows');
        } else if (activeProfile.kind === 'cli_restricted') {
          policyNotes.push('Restricted CLI Sandbox profile is active; call available_paths to inspect configured CLI executables and use execute to run them instead of arbitrary shell');
        }
        if (effReadOnly) {
          policyNotes.push(activeProfile.readOnlyOverride === 'force_read_only' && !ws.readOnly
            ? `Read-Only mode is enforced by profile "${activeProfile.name}" (file writes and command execution are disabled)`
            : 'Read-Only mode is ON (file writes and command execution are disabled)');
        } else if (ws.primaryReadOnly) {
          policyNotes.push('Primary project folder is read-only (writes are only allowed in writable mounted extra folders)');
        }
        if (effDisableShell) {
          if (activeProfile.kind === 'csharp') {
            policyNotes.push('Arbitrary shell is OFF by profile; prefer dotnet_build, dotnet_test, dotnet_format, and dotnet_project');
          } else if (activeProfile.kind === 'rust') {
            policyNotes.push('Arbitrary shell is OFF by profile; prefer cargo_check, cargo_build, cargo_test, and cargo_lint');
          } else if (activeProfile.kind === 'node') {
            policyNotes.push('Arbitrary shell is OFF by profile; prefer node_script, node_test, and node_typecheck');
          } else if (activeProfile.kind === 'python') {
            policyNotes.push('Arbitrary shell is OFF by profile; prefer python_test, python_lint, and python_typecheck');
          } else if (activeProfile.kind === 'cli_restricted') {
            policyNotes.push('Arbitrary shell is OFF by profile; use available_paths and execute for allowlisted CLI executables');
          } else if (presetNames.length) {
            policyNotes.push(`Arbitrary shell is OFF; use run_preset (${presetNames.join(', ')}) for allowlisted commands`);
          } else {
            policyNotes.push('Arbitrary shell is OFF (ask the user to enable Shell in the Easy MCP dashboard if command execution is needed)');
          }
        }
        const exposedTools = ws.toolRegistry.toolList(authCtx);
        const hasBatchRead = exposedTools.some(t => t.name === 'batch_read');
        const hasBatch = exposedTools.some(t => t.name === 'batch');
        const protocolRules = [
          'Always read files (read_files) before editing them; pass path + symbol or ranges to jump directly to known functions or classes',
          'For edit_files, use old_text + new_text with 2–3 lines of surrounding context (optionally scoped with symbol)',
          hasBatchRead
            ? 'Prefer batch_read for parallel read-only exploration (including multiple search_files/find_files or read_files calls); use batch only when combining mutations'
            : (hasBatch ? 'Prefer batch meta tool for read only tasks' : ''),
          (hasBatch && !effReadOnly)
            ? 'Combine edit_files + build/test in a single batch call to save turns'
            : '',
          'Long-running commands automatically detach to background_job (default 20s, max 25s, cannot be disabled); never re-run a detached command — poll background_job(action: "status", id, wait_ms: 25000) until finished, and use background_job(action: "start") directly for dev servers or watchers',
          'On Windows, pass shell: "powershell" to execute_command when using pipes, regexes, or complex quoting'
        ].filter(Boolean);
        const liveExtraRoots = ws.getExtraRootsWithStatus().filter(r => !r.missing);
        const extraRootsNote = liveExtraRoots.length > 0
          ? `Mounted extra folders: ${liveExtraRoots.map(r => `@${r.alias}${r.readOnly ? ' [read-only]' : ''}`).join(', ')} — access via "@alias/path"`
          : null;
        const folderInstruction = ws.projectRoot
          ? `Active project workspace: ${ws.projectRoot}`
          : 'No active folder is currently set for this workspace; if the user asks to work on files or run tools, instruct them to add an active folder in the Easy MCP dashboard first';
        const instructions = [
          ws.isDefault ? null : `Workspace: ${ws.name}`,
          folderInstruction,
          extraRootsNote,
          ...policyNotes,
          ...protocolRules
        ].filter(Boolean).join('. ') + '.';
        const serverInfo = { name: 'Easy MCP', version };
        if (negotiatedPv >= '2025-06-18') {
          serverInfo.title = 'Easy MCP';
        }
        return reply({
          protocolVersion: negotiatedPv,
          capabilities: {
            tools: { listChanged: true },
            prompts: { listChanged: true },
            resources: { subscribe: false, listChanged: true }
          },
          serverInfo,
          instructions
        });
      }
      case 'notifications/initialized':
        return null;
      case 'ping':
        return reply({});
      case 'tools/list': {
        if (params !== undefined && params !== null) {
          if (typeof params !== 'object' || Array.isArray(params)) {
            return fail(-32602, 'Invalid params: expected object');
          }
          for (const k of Object.keys(params)) {
            if (k !== 'cursor') return fail(-32602, `Invalid params: unexpected property "${k}"`);
          }
          if (params.cursor !== undefined && params.cursor !== null) {
            return fail(-32602, 'Invalid cursor');
          }
        }
        return reply({ tools: ws.toolRegistry.toolList(authCtx) });
      }
      case 'tools/call': {
        if (!params || typeof params !== 'object' || Array.isArray(params)) {
          return fail(-32602, 'Invalid params: expected object with name and arguments');
        }
        if (typeof params.name !== 'string' || !params.name.trim()) {
          return fail(-32602, 'Invalid params: name must be a non-empty string');
        }
        if (params.arguments !== undefined && (params.arguments === null || typeof params.arguments !== 'object' || Array.isArray(params.arguments))) {
          return fail(-32602, 'Invalid params: arguments must be an object');
        }
        ws.telemetry.pruneRecentRpcCalls();
        let callSig = '';
        try {
          callSig = crypto.createHash('sha256')
            .update(JSON.stringify({ name: params.name, arguments: params.arguments ?? {} }))
            .digest('hex')
            .slice(0, 16);
        } catch {}
        const authKey = sessionId || (authCtx?.clientId ? `client:${authCtx.clientId}` : 'master');
        const rpcKey = (id !== undefined && id !== null && callSig)
          ? `${authKey}:${typeof id}:${String(id)}:${callSig}`
          : '';
        if (rpcKey) {
          const existing = ws.telemetry.getRpcEntry(rpcKey);
          if (existing) {
            if (existing.inFlight) {
              pushServerLog('warn', 'server', `Coalesced in-flight duplicate JSON-RPC tools/call id=${String(id)} (${params.name})`, { workspaceId: ws.id });
              const coalescedResult = await existing.promise;
              return reply(coalescedResult);
            }
            if (sessionId && (Date.now() - existing.ts <= RPC_DEDUP_TTL_MS)) {
              pushServerLog('warn', 'server', `Coalesced duplicate JSON-RPC tools/call id=${String(id)} (${params.name})`, { workspaceId: ws.id });
              return reply(existing.result);
            }
          }
        }
        const rawProgressToken = params._meta ? params._meta.progressToken : null;
        const progressToken = (typeof rawProgressToken === 'string' || (typeof rawProgressToken === 'number' && Number.isFinite(rawProgressToken)))
          ? rawProgressToken
          : null;
        const stopProgress = (progressToken !== null && typeof rpcOpts.startProgress === 'function')
          ? rpcOpts.startProgress(progressToken, params.name)
          : null;
        const execPromise = (async () => {
          try {
            const res = await ws.toolRegistry.callToolDetailed(params.name, params.arguments, sessionId, source, userAgent, authCtx, { signal });
            return { content: [{ type: 'text', text: res.text }], isError: !!res.isError };
          } catch (err) {
            return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
          } finally {
            if (typeof stopProgress === 'function') {
              try { stopProgress(); } catch {}
            }
          }
        })();
        if (rpcKey) {
          ws.telemetry.setRpcInFlight(rpcKey, execPromise);
        }
        const rpcResult = await execPromise;
        if (rpcKey) {
          ws.telemetry.setRpcResult(rpcKey, rpcResult);
        }
        return reply(rpcResult);
      }
      case 'prompts/list': {
        if (authCtx && authCtx.scopes && !scopeAllowsRead(authCtx.scopes)) {
          return fail(-32003, 'Insufficient OAuth scope for prompts/list (requires "mcp:read")');
        }
        return reply({ prompts: ws.toolRegistry.listPrompts() });
      }
      case 'prompts/get': {
        if (authCtx && authCtx.scopes && !scopeAllowsRead(authCtx.scopes)) {
          return fail(-32003, 'Insufficient OAuth scope for prompts/get (requires "mcp:read")');
        }
        if (!params || typeof params !== 'object' || Array.isArray(params) || typeof params.name !== 'string' || !params.name.trim()) {
          return fail(-32602, 'Invalid params: expected object with non-empty name');
        }
        try {
          const res = await ws.toolRegistry.getPrompt(params.name, params.arguments);
          return reply(res);
        } catch (err) {
          return fail(-32602, err.message);
        }
      }
      case 'resources/list': {
        if (authCtx && authCtx.scopes && !scopeAllowsRead(authCtx.scopes)) {
          return fail(-32003, 'Insufficient OAuth scope for resources/list (requires "mcp:read")');
        }
        return reply({ resources: await ws.toolRegistry.listResources() });
      }
      case 'resources/templates/list': {
        if (authCtx && authCtx.scopes && !scopeAllowsRead(authCtx.scopes)) {
          return fail(-32003, 'Insufficient OAuth scope for resources/templates/list (requires "mcp:read")');
        }
        return reply({ resourceTemplates: ws.toolRegistry.listResourceTemplates() });
      }
      case 'resources/read': {
        if (authCtx && authCtx.scopes && !scopeAllowsRead(authCtx.scopes)) {
          return fail(-32003, 'Insufficient OAuth scope for resources/read (requires "mcp:read")');
        }
        if (!params || typeof params !== 'object' || Array.isArray(params) || typeof params.uri !== 'string' || !params.uri.trim()) {
          return fail(-32602, 'Invalid params: expected object with non-empty uri');
        }
        try {
          const res = await ws.toolRegistry.readResource(params.uri);
          return reply(res);
        } catch (err) {
          return fail(-32002, err.message);
        }
      }
      default:
        return id === undefined ? null : fail(-32601, `Method not found: ${method}`);
    }
  }

  function openSseStream(ws, req, res, { kind, idBytes, padProxy, pingMs, pingEvent, sendEndpoint = true, endpointOf, authCtx, existingSessionId = '' }) {
    if (req.socket) {
      req.socket.setTimeout(0);
      req.socket.setKeepAlive(true, 10000);
      req.socket.setNoDelay(true);
    }
    if (typeof res.setTimeout === 'function') res.setTimeout(0);
    const headers = {
      'Content-Type': 'text/event-stream',
      'Cache-Control': padProxy ? 'no-cache, no-transform' : 'no-cache',
      Connection: 'keep-alive'
    };
    if (padProxy) headers['X-Accel-Buffering'] = 'no';
    if (existingSessionId) headers['Mcp-Session-Id'] = existingSessionId;
    res.writeHead(200, headers);

    const sseId = existingSessionId || crypto.randomBytes(idBytes).toString('hex');
    const sseToken = crypto.randomBytes(16).toString('hex');
    ws.sessions.registerSseSession(
      sseId,
      res,
      {
        token: sseToken,
        kind: authCtx?.kind || (ws.isDefault ? 'master' : 'workspace'),
        clientId: authCtx?.clientId || null,
        scope: authCtx?.scope || 'mcp',
        scopes: authCtx?.scopes || ALL_MASTER_SCOPES
      },
      kind
    );

    let closed = false;
    let ping = null;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (ping) clearInterval(ping);
      ws.sessions.releaseSseSessionIfCurrent(sseId, res, kind);
    };

    try {
      if (padProxy) res.write(`: ${' '.repeat(4096)}\n\n`);
      if (sendEndpoint && typeof endpointOf === 'function') {
        res.write(`event: endpoint\ndata: ${endpointOf(sseId, sseToken)}\n\n`);
      } else {
        res.write(': connected\n\n');
      }
    } catch {
      cleanup();
      return;
    }

    ping = setInterval(() => {
      if (closed || res.writableEnded || res.destroyed) return cleanup();
      try {
        res.write(': ping\n\n');
        if (pingEvent) res.write('event: ping\ndata: {}\n\n');
        ws.sessions.touchMcpSession(sseId);
      } catch {
        cleanup();
      }
    }, pingMs);

    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  async function handleMcpRoute(req, res, url, transportRoute, activeWs, listenPort) {
    if (!transportRoute || !activeWs) return false;
    const canonicalPath = transportRoute.canonicalPath;

    if (req.method === 'POST' && canonicalPath === '/call') {
      const { name, arguments: toolArgs } = await readJsonBody(req);
      const reqAbort = new AbortController();
      const onResClose = () => { if (!res.writableEnded) reqAbort.abort(); };
      res.once('close', onResClose);
      try {
        const resObj = await activeWs.toolRegistry.callToolDetailed(name, toolArgs, undefined, 'Direct', req.headers['user-agent'] || '', req._auth, { signal: reqAbort.signal });
        if (resObj.isError) {
          sendJson(res, 400, { success: false, result: resObj.text, error: resObj.error || resObj.text });
          return true;
        }
        sendJson(res, 200, { success: true, result: resObj.text });
        return true;
      } catch (err) {
        if (err instanceof ScopeError || err?.statusCode === 403) {
          res.setHeader('WWW-Authenticate', `Bearer error="insufficient_scope", scope="${err.requiredScope || 'mcp'}"`);
          sendJson(res, 403, { success: false, error: err.message });
          return true;
        }
        sendJson(res, 400, { success: false, error: err.message });
        return true;
      } finally {
        res.removeListener('close', onResClose);
      }
    }

    if (canonicalPath === '/mcp' && req.method === 'POST') {
      const raw = await readBody(req);
      let parsed;
      try { parsed = JSON.parse(raw || '{}'); } catch {
        recordTransportError(req, 400, 'JSON-RPC Parse error (-32700)', { bytes: Buffer.byteLength(raw || '') });
        sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return true;
      }
      if (!parsed || typeof parsed !== 'object' || (Array.isArray(parsed) && parsed.length === 0)) {
        recordTransportError(req, 400, 'JSON-RPC Invalid Request (-32600)', { bytes: Buffer.byteLength(raw || '') });
        sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
        return true;
      }
      const messages = Array.isArray(parsed) ? parsed : [parsed];
      if (messages.length > MAX_RPC_BATCH) {
        recordTransportError(req, 400, `JSON-RPC batch too large (${messages.length} > ${MAX_RPC_BATCH})`, { bytes: Buffer.byteLength(raw || '') });
        sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: `JSON-RPC batch too large (limit ${MAX_RPC_BATCH})` } });
        return true;
      }
      activeWs.sessions.pruneIdleSessions();
      const isInit = messages.some(m => m && m.method === 'initialize');
      const headerSessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : '';
      let sessionId = '';
      if (!isInit && headerSessionId) {
        if (!activeWs.sessions.hasSession(headerSessionId)) {
          recordTransportError(req, 404, 'Unknown or expired Mcp-Session-Id');
          sendJson(res, 404, {
            jsonrpc: '2.0',
            id: (!Array.isArray(parsed) && parsed && parsed.id !== undefined) ? parsed.id : null,
            error: { code: -32001, message: 'Session not found or expired' }
          });
          return true;
        }
        sessionId = headerSessionId;
        activeWs.sessions.touchSession(sessionId);
      }
      const querySseId = url.searchParams.get('sessionId');
      const sseId = querySseId || sessionId;
      if (sseId) activeWs.sessions.touchSession(sseId);
      const source = querySseId ? 'SSE' : 'MCP';
      const ua = req.headers['user-agent'] || '';

      const acceptHdr = String(req.headers.accept || '');
      const canStreamSse = !isInit && !querySseId && acceptHdr.includes('text/event-stream') && messages.some(m => m && m.id !== undefined);
      let streamedSse = false;
      let sseUpgradeTimer = null;
      let ssePingTimer = null;
      const activeProgressTimers = new Set();
      const cleanupSseTimers = () => {
        if (sseUpgradeTimer) { clearTimeout(sseUpgradeTimer); sseUpgradeTimer = null; }
        if (ssePingTimer) { clearInterval(ssePingTimer); ssePingTimer = null; }
        for (const t of activeProgressTimers) clearInterval(t);
        activeProgressTimers.clear();
      };
      const upgradeToSse = () => {
        if (streamedSse || !canStreamSse || res.headersSent || res.writableEnded || res.destroyed) return streamedSse;
        if (sseUpgradeTimer) { clearTimeout(sseUpgradeTimer); sseUpgradeTimer = null; }
        streamedSse = true;
        req._streamedSse = true;
        const sseHeaders = {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no'
        };
        if (sessionId) sseHeaders['Mcp-Session-Id'] = sessionId;
        try {
          res.writeHead(200, sseHeaders);
          res.write(': ping\n\n');
          ssePingTimer = setInterval(() => {
            if (res.writableEnded || res.destroyed) { cleanupSseTimers(); return; }
            try { res.write(': ping\n\n'); } catch { cleanupSseTimers(); }
          }, 15000);
          if (typeof ssePingTimer.unref === 'function') ssePingTimer.unref();
        } catch {}
        return streamedSse;
      };
      const emitSseNotification = (obj) => {
        const frame = `event: message\ndata: ${JSON.stringify(obj)}\n\n`;
        const legacySseRes = querySseId && activeWs.sessions.getSseStream(querySseId);
        if (legacySseRes) {
          try { legacySseRes.write(frame); } catch {}
        }
        if (streamedSse && !res.writableEnded && !res.destroyed) {
          try { res.write(frame); } catch {}
        }
      };
      const startProgress = (progressToken, toolName) => {
        const hasLegacySse = !!(querySseId && activeWs.sessions.getSseStream(querySseId));
        if (!canStreamSse && !hasLegacySse) return null;
        if (canStreamSse) upgradeToSse();
        let tick = 0;
        emitSseNotification({
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: { progressToken, progress: tick, message: `Received tools/call: ${toolName}` }
        });
        const iv = setInterval(() => {
          const legacySseRes = hasLegacySse ? activeWs.sessions.getSseStream(querySseId) : null;
          const closed = hasLegacySse
            ? (!legacySseRes || legacySseRes.writableEnded || legacySseRes.destroyed)
            : (res.writableEnded || res.destroyed);
          if (closed) {
            clearInterval(iv);
            activeProgressTimers.delete(iv);
            return;
          }
          tick += 1;
          emitSseNotification({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: { progressToken, progress: tick, message: `Running ${toolName}...` }
          });
        }, 10000);
        if (typeof iv.unref === 'function') iv.unref();
        activeProgressTimers.add(iv);
        return () => {
          clearInterval(iv);
          activeProgressTimers.delete(iv);
        };
      };
      if (canStreamSse) {
        res.once('close', cleanupSseTimers);
        sseUpgradeTimer = setTimeout(upgradeToSse, 2000);
        if (typeof sseUpgradeTimer.unref === 'function') sseUpgradeTimer.unref();
      }

      const isReadOnlyRpcMsg = (m) => {
        if (!m || typeof m !== 'object') return false;
        if (['ping', 'tools/list', 'prompts/list', 'prompts/get', 'resources/list', 'resources/templates/list', 'resources/read'].includes(m.method)) return true;
        if (m.method === 'tools/call' && m.params && typeof m.params.name === 'string' && READ_ONLY_TOOLS.has(m.params.name)) return true;
        return false;
      };

      const reqAbort = new AbortController();
      const onResClose = () => { if (!res.writableEnded) reqAbort.abort(); };
      res.once('close', onResClose);

      let outs = [];
      try {
        if (messages.length > 1 && messages.every(isReadOnlyRpcMsg)) {
          const results = await Promise.all(messages.map(m => handleRpc(activeWs, m, sseId, source, ua, req._auth, reqAbort.signal, { startProgress })));
          outs = results.filter(Boolean);
        } else {
          for (const m of messages) {
            const out = await handleRpc(activeWs, m, sseId, source, ua, req._auth, reqAbort.signal, { startProgress });
            if (out) outs.push(out);
          }
        }
      } finally {
        res.removeListener('close', onResClose);
        cleanupSseTimers();
        res.removeListener('close', cleanupSseTimers);
      }

      if (isInit && outs.some(o => o && o.result && !o.error)) {
        const initOut = outs.find(o => o && o.result && !o.error);
        const negotiatedPv = (initOut && initOut.result && typeof initOut.result.protocolVersion === 'string')
          ? initOut.result.protocolVersion
          : '';
        sessionId = crypto.randomBytes(16).toString('hex');
        activeWs.sessions.registerMcpSession(sessionId, {
          authKind: req._auth?.kind || '',
          clientId: req._auth?.clientId || null,
          protocolVersion: negotiatedPv
        });
      }
      if (!outs.length) {
        if (streamedSse) { try { res.end(); } catch {} return true; }
        const acceptHeaders = sessionId ? { 'Mcp-Session-Id': sessionId } : undefined;
        res.writeHead(202, acceptHeaders);
        res.end();
        return true;
      }
      const payload = Array.isArray(parsed) ? outs : outs[0];
      const sseRes = querySseId && activeWs.sessions.getSseStream(querySseId);
      if (sseRes) { try { sseRes.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`); } catch {} }
      const sseOnlyAccept = acceptHdr.includes('text/event-stream')
        && !acceptHdr.includes('application/json')
        && !acceptHdr.includes('*/*');
      if (streamedSse || sseOnlyAccept) {
        try {
          if (!res.headersSent) {
            const sseHeaders = {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache, no-transform',
              Connection: 'keep-alive',
              'X-Accel-Buffering': 'no'
            };
            if (sessionId) sseHeaders['Mcp-Session-Id'] = sessionId;
            res.writeHead(200, sseHeaders);
          }
          if (!res.writableEnded && !res.destroyed) {
            res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
            res.end();
          }
        } catch {}
        return true;
      }
      const body = JSON.stringify(payload);
      const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) };
      if (sessionId) headers['Mcp-Session-Id'] = sessionId;
      res.writeHead(200, headers);
      res.end(body);
      return true;
    }

    if (canonicalPath === '/mcp' && req.method === 'HEAD') {
      res.writeHead(200);
      res.end();
      return true;
    }

    if (canonicalPath === '/mcp' && req.method === 'GET') {
      const accept = req.headers.accept || '';
      if (!accept.includes('text/event-stream')) {
        const exposed = activeWs.toolRegistry.toolList(req._auth);
        sendJson(res, 200, {
          status: 'online',
          service: 'Easy MCP',
          workspaceId: activeWs.id,
          workspaceName: activeWs.name,
          protocolVersion: LATEST_PROTOCOL_VERSION,
          toolsCount: exposed.length,
          tools: exposed.map(t => t.name)
        });
        return true;
      }
      const headerSessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : '';
      if (headerSessionId && !activeWs.sessions.hasSession(headerSessionId)) {
        recordTransportError(req, 404, 'Unknown or expired Mcp-Session-Id on GET /mcp');
        sendJson(res, 404, { error: 'Session not found or expired' });
        return true;
      }
      const reqPublicUrl = getPublicUrlForRequest(req, activeWs.id);
      const base = reqPublicUrl || `http://${req.headers.host || '127.0.0.1:' + listenPort}`;
      const wsPrefix = activeWs.isDefault ? '' : `/w/${activeWs.id}`;
      const reqProtoHdr = typeof req.headers['mcp-protocol-version'] === 'string' ? req.headers['mcp-protocol-version'].trim() : '';
      const sessionMeta = headerSessionId && typeof activeWs.sessions.getMcpSessionMeta === 'function'
        ? activeWs.sessions.getMcpSessionMeta(headerSessionId)
        : null;
      const isStreamableHttpClient = Boolean(
        reqProtoHdr || (sessionMeta && sessionMeta.protocolVersion && sessionMeta.protocolVersion >= '2025-06-18')
      );
      openSseStream(activeWs, req, res, {
        kind: 'streamable-sse',
        idBytes: 16,
        padProxy: true,
        pingMs: 20000,
        pingEvent: false,
        sendEndpoint: !isStreamableHttpClient,
        authCtx: req._auth,
        existingSessionId: headerSessionId,
        endpointOf: (id, tok) => `${base}${wsPrefix}/mcp?sessionId=${id}&token=${tok}`
      });
      return true;
    }

    if (canonicalPath === '/mcp' && req.method === 'DELETE') {
      const sessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : '';
      if (!sessionId || !activeWs.sessions.hasAnySession(sessionId)) {
        sendJson(res, 404, { error: 'Session not found' });
        return true;
      }
      activeWs.sessions.deleteSession(sessionId);
      res.writeHead(200);
      res.end();
      return true;
    }

    if (req.method === 'GET' && canonicalPath === '/sse') {
      const wsPrefix = activeWs.isDefault ? '' : `/w/${activeWs.id}`;
      openSseStream(activeWs, req, res, {
        kind: 'legacy-sse',
        idBytes: 8,
        padProxy: false,
        pingMs: 25000,
        pingEvent: false,
        authCtx: req._auth,
        endpointOf: (id, tok) => `${wsPrefix}/messages?token=${tok}&sessionId=${id}`
      });
      return true;
    }

    if (req.method === 'POST' && canonicalPath === '/messages') {
      const sessionId = url.searchParams.get('sessionId');
      const sse = sessionId ? activeWs.sessions.getSseStream(sessionId) : null;
      if (!sessionId || !sse) {
        sendJson(res, 404, { error: 'Session not found' });
        return true;
      }
      const raw = await readBody(req);
      let msg;
      try { msg = JSON.parse(raw || '{}'); } catch {
        recordTransportError(req, 400, 'JSON-RPC Parse error (-32700)', { bytes: Buffer.byteLength(raw || '') });
        sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return true;
      }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        recordTransportError(req, 400, 'JSON-RPC Invalid Request (-32600)', { bytes: Buffer.byteLength(raw || '') });
        sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
        return true;
      }
      activeWs.sessions.touchSession(sessionId);
      const reqAbort = new AbortController();
      const onResClose = () => { if (!res.writableEnded) reqAbort.abort(); };
      res.once('close', onResClose);
      let out;
      try {
        out = await handleRpc(activeWs, msg, sessionId, 'Legacy SSE', req.headers['user-agent'] || '', req._auth, reqAbort.signal);
      } finally {
        res.removeListener('close', onResClose);
      }
      if (out && !sse.writableEnded && !sse.destroyed) {
        try { sse.write(`event: message\ndata: ${JSON.stringify(out)}\n\n`); } catch {}
      }
      res.writeHead(202);
      res.end();
      return true;
    }

    return false;
  }

  return {
    parseTransportRoute,
    extractOAuthWorkspaceId,
    isWorkspaceExposedOnRequest,
    authenticateTransportRequest,
    handleMcpRoute,
    pruneRateLimiters: () => bearerFailLimiter.prune()
  };
}

module.exports = {
  parseTransportRoute,
  extractOAuthWorkspaceId,
  createMcpRouter
};
