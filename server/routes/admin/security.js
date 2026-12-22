'use strict';

async function handleSecurityAdminRoute(req, res, url, ctx) {
  if (req.method !== 'POST') return false;
  const {
    getOAuth,
    resolveAdminWorkspace,
    rotateMasterToken,
    sendJson,
    readJsonBody
  } = ctx;

  const oauth = getOAuth();

  if (url.pathname === '/api/revoke-oauth') {
    const body = await readJsonBody(req);
    if (body && body.allWorkspaces === true) {
      const { revokedClients, revokedTokens } = oauth.revokeAllOAuthState();
      console.log(`Dashboard: revoked OAuth state across all workspaces (${revokedClients} clients, ${revokedTokens} tokens)`);
      sendJson(res, 200, { success: true, allWorkspaces: true, revokedClients, revokedTokens });
      return true;
    }
    const ws = resolveAdminWorkspace(url, body);
    const { revokedClients, revokedTokens } = oauth.revokeWorkspaceOAuthState(ws.id);
    console.log(`Dashboard: revoked OAuth state for workspace "${ws.name}" (${revokedClients} clients, ${revokedTokens} tokens)`);
    sendJson(res, 200, { success: true, workspaceId: ws.id, revokedClients, revokedTokens });
    return true;
  }

  if (url.pathname === '/api/oauth/decide') {
    const { reqId, decision } = await readJsonBody(req);
    if (!reqId || typeof reqId !== 'string' || (decision !== 'approve' && decision !== 'deny')) {
      sendJson(res, 400, { success: false, error: 'reqId and decision (approve|deny) are required' });
      return true;
    }
    const outcome = oauth.decidePendingRequest(reqId, decision);
    if (!outcome.ok) {
      sendJson(res, outcome.status, { success: false, error: outcome.error });
      return true;
    }
    if (outcome.status === 'denied') {
      console.log(`Dashboard: denied OAuth request from ${outcome.pending.clientName || outcome.pending.redirectHost}`);
      sendJson(res, 200, { success: true, status: 'denied' });
      return true;
    }
    console.log(`Dashboard: approved OAuth client ${outcome.client.name || outcome.pending.clientId} (${outcome.pending.redirectHost}, scope: ${outcome.pending.scope || 'mcp'})`);
    sendJson(res, 200, { success: true, status: 'approved' });
    return true;
  }

  if (url.pathname === '/api/keys/rotate') {
    const body = await readJsonBody(req);
    const stats = rotateMasterToken({
      revokeOAuthAndSessions: body.revokeOAuthAndSessions !== false
    });
    sendJson(res, 200, { success: true, ...stats });
    return true;
  }

  if (url.pathname === '/api/revoke-oauth-client') {
    const body = await readJsonBody(req);
    const { clientId } = body;
    if (!clientId || typeof clientId !== 'string') {
      sendJson(res, 400, { success: false, error: 'clientId is required' });
      return true;
    }
    const expectedWs = (typeof body.workspaceId === 'string' && body.workspaceId.trim())
      ? body.workspaceId.trim()
      : (url.searchParams.get('ws') || null);
    const revoked = oauth.revokeOAuthClient(clientId, expectedWs);
    if (!revoked) { sendJson(res, 404, { success: false, error: 'OAuth client not found' }); return true; }
    console.log(`Dashboard: revoked OAuth client ${clientId} (${revoked.client.name || 'Unnamed'}, ${revoked.revokedTokens} tokens)`);
    sendJson(res, 200, { success: true, clientId, revokedTokens: revoked.revokedTokens });
    return true;
  }

  return false;
}

module.exports = {
  handleSecurityAdminRoute
};
