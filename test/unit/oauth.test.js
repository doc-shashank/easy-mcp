'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');

const {
  SUPPORTED_SCOPES,
  parseScopes,
  expandCapabilities,
  scopeAllowsRead,
  scopeAllowsWrite,
  scopeAllowsShell,
  isScopeSubset,
  isOAuthPublicPath,
  createOAuthManager
} = require('../../server/auth/oauth');
const { createTempDir } = require('../helpers/workspace');
const { pkcePair } = require('../helpers/server');

function mockReqRes({ method = 'GET', url = '/', headers = {}, body = '' } = {}) {
  const req = Readable.from(body ? [Buffer.from(body)] : []);
  req.method = method;
  req.url = url;
  req.headers = { host: '127.0.0.1:9494', ...headers };
  req.socket = { remoteAddress: '127.0.0.1' };

  const resHeaders = {};
  let bodyChunks = '';
  let status = 200;
  const res = {
    statusCode: 200,
    writableEnded: false,
    setHeader(k, v) { resHeaders[k.toLowerCase()] = v; },
    getHeader(k) { return resHeaders[k.toLowerCase()]; },
    writeHead(code, hdrs = {}) {
      status = code;
      this.statusCode = code;
      for (const [k, v] of Object.entries(hdrs)) resHeaders[k.toLowerCase()] = v;
    },
    end(chunk = '') {
      if (chunk) bodyChunks += String(chunk);
      this.writableEnded = true;
    }
  };
  return {
    req,
    res,
    result: () => {
      let json = null;
      try { json = JSON.parse(bodyChunks); } catch {}
      return { status, headers: resHeaders, text: bodyChunks, json };
    }
  };
}

function makeOAuthHarness(t, opts = {}) {
  const homeDir = opts.homeDir || createTempDir(t, 'emcp-oauth-unit-');
  const token = opts.masterToken || 'unit_master_token_1234567890';
  const workspaces = new Map([
    ['default', { id: 'default', name: 'Default', isDefault: true, projectRoot: homeDir, instantToken: token }],
    ['ws_112233', { id: 'ws_112233', name: 'Beta', isDefault: false, projectRoot: homeDir, instantToken: 'ws_beta_token_1234567890' }]
  ]);

  const sendJson = (res, status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  const readTextBody = async (req) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return Buffer.concat(chunks).toString('utf8');
  };
  const readJsonBody = async (req) => JSON.parse((await readTextBody(req)) || '{}');

  const stateChanges = [];
  const mgr = createOAuthManager({
    easyMcpHome: homeDir,
    version: '3.0.0-alpha.3',
    port: 9494,
    getPort: () => 9494,
    getPublicUrl: () => '',
    getMasterToken: (id) => workspaces.get(id || 'default')?.instantToken || token,
    getProjectRoot: () => homeDir,
    getWorkspace: (id) => workspaces.get(id) || null,
    hasWorkspace: (id) => workspaces.has(id),
    getWorkspaceInfo: (id) => workspaces.get(id) || null,
    getWorkspacePublicUrl: () => '',
    getWorkspaceToken: (id) => workspaces.get(id)?.instantToken || '',
    pushServerLog: () => {},
    onStateChanged: (reason) => stateChanges.push(reason),
    sendJson,
    readBody: readTextBody,
    readTextBody,
    readJsonBody
  });

  async function invoke(method, rawUrl, { body = '', headers = {} } = {}) {
    const parsed = new URL(rawUrl, 'http://127.0.0.1:9494');
    const { req, res, result } = mockReqRes({ method, url: rawUrl, headers, body });
    const handled = await mgr.handleOAuthRoute(req, res, parsed);
    return { handled, ...result() };
  }

  return { homeDir, mgr, invoke, token, stateChanges };
}

describe('OAuth scope helpers and path classification', () => {
  it('parseScopes defaults omitted scope to mcp, orders valid scopes, and rejects unknown scopes', () => {
    assert.deepEqual(SUPPORTED_SCOPES, ['mcp', 'mcp:read', 'mcp:write', 'mcp:shell']);

    const def = parseScopes(undefined);
    assert.equal(def.ok, true);
    assert.equal(def.scope, 'mcp');

    const combo = parseScopes('mcp:shell mcp:read');
    assert.equal(combo.ok, true);
    assert.equal(combo.scope, 'mcp:read mcp:shell');

    const bad = parseScopes('mcp:read mcp:admin');
    assert.equal(bad.ok, false);
    assert.deepEqual(bad.invalid, ['mcp:admin']);
  });

  it('expandCapabilities and isScopeSubset enforce the 4-tier scope lattice', () => {
    const readSet = parseScopes('mcp:read').scopes;
    const writeSet = parseScopes('mcp:write').scopes;
    const shellSet = parseScopes('mcp:shell').scopes;
    const fullSet = parseScopes('mcp').scopes;

    assert.equal(scopeAllowsRead(readSet), true);
    assert.equal(scopeAllowsWrite(readSet), false);
    assert.equal(scopeAllowsShell(readSet), false);

    assert.equal(scopeAllowsRead(writeSet), true);
    assert.equal(scopeAllowsWrite(writeSet), true);
    assert.equal(scopeAllowsShell(writeSet), false);

    assert.equal(scopeAllowsRead(shellSet), false);
    assert.equal(scopeAllowsWrite(shellSet), false);
    assert.equal(scopeAllowsShell(shellSet), true);

    assert.deepEqual([...expandCapabilities(fullSet)].sort(), ['read', 'shell', 'write']);

    // Subset checks
    assert.equal(isScopeSubset(readSet, writeSet), true);
    assert.equal(isScopeSubset(writeSet, readSet), false);
    assert.equal(isScopeSubset(shellSet, writeSet), false);
    assert.equal(isScopeSubset(writeSet, fullSet), true);
    assert.equal(isScopeSubset(fullSet, writeSet), false);
  });

  it('isOAuthPublicPath recognizes root and workspace-scoped discovery/OAuth routes only', () => {
    assert.equal(isOAuthPublicPath('/.well-known/oauth-authorization-server'), true);
    assert.equal(isOAuthPublicPath('/.well-known/oauth-protected-resource/w/ws_abcdef/mcp'), true);
    assert.equal(isOAuthPublicPath('/w/ws_abcdef/oauth/token'), true);
    assert.equal(isOAuthPublicPath('/.well-known/oauth-authorization-server/w/ws_abcdef'), true);
    assert.equal(isOAuthPublicPath('/api/dashboard'), false);
    assert.equal(isOAuthPublicPath('/mcp'), false);
  });
});

describe('createOAuthManager direct unit flows', () => {
  it('rejects invalid redirect URIs during dynamic client registration', async (t) => {
    const { invoke } = makeOAuthHarness(t);

    const badScheme = await invoke('POST', '/oauth/register', {
      body: JSON.stringify({ client_name: 'Bad', redirect_uris: ['javascript:alert(1)'] })
    });
    assert.equal(badScheme.status, 400);

    const badHttpNonLoopback = await invoke('POST', '/oauth/register', {
      body: JSON.stringify({ client_name: 'Insecure', redirect_uris: ['http://evil.example.com/cb'] })
    });
    assert.equal(badHttpNonLoopback.status, 400);

    const okLoopback = await invoke('POST', '/oauth/register', {
      body: JSON.stringify({ client_name: 'Local CLI', redirect_uris: ['http://127.0.0.1:4321/cb'] })
    });
    assert.equal(okLoopback.status, 201);
  });

  it('rejects PKCE verifier mismatch, unknown client_id, and supports direct master-token POST approval', async (t) => {
    const { invoke, mgr, token } = makeOAuthHarness(t);

    // Missing client_id returns 400 invalid_client
    const missingClient = await invoke('GET', '/oauth/authorize?response_type=code');
    assert.equal(missingClient.status, 400);
    assert.equal(missingClient.json.error, 'invalid_client');

    const reg = await invoke('POST', '/oauth/register', {
      body: JSON.stringify({
        client_name: 'PKCE Test',
        redirect_uris: ['https://app.example.com/cb'],
        token_endpoint_auth_method: 'none'
      })
    });
    assert.equal(reg.status, 201);
    const clientId = reg.json.client_id;

    const startAuth = async (scope, state) => {
      const q = new URLSearchParams({
        client_id: clientId,
        redirect_uri: 'https://app.example.com/cb',
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
        scope
      });
      const getRes = await invoke('GET', `/oauth/authorize?${q.toString()}`);
      assert.equal(getRes.status, 200);
      const reqId = getRes.text.match(/name="req_id" value="([^"]+)"/)?.[1];
      assert.ok(reqId);
      return reqId;
    };

    // Approve via POST /oauth/authorize with master token (after wrong token returns 403)
    const { verifier, challenge } = pkcePair();
    const reqId1 = await startAuth('mcp:write', 's1');
    const badTokAuth = await invoke('POST', '/oauth/authorize', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ req_id: reqId1, decision: 'approve', token: 'wrong_token' }).toString()
    });
    assert.equal(badTokAuth.status, 403);

    const postAuth = await invoke('POST', '/oauth/authorize', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ req_id: reqId1, decision: 'approve', token }).toString()
    });
    assert.equal(postAuth.status, 302);
    const code = new URL(postAuth.headers.location).searchParams.get('code');
    assert.ok(code);

    // Wrong PKCE verifier fails and consumes the one-time code
    const badPkce = await invoke('POST', '/oauth/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        redirect_uri: 'https://app.example.com/cb',
        code,
        code_verifier: 'wrong_verifier_value'
      }).toString()
    });
    assert.equal(badPkce.status, 401);
    assert.equal(badPkce.json.error, 'invalid_client');

    // Reusing the consumed code fails even with the correct verifier
    const replayCode = await invoke('POST', '/oauth/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        redirect_uri: 'https://app.example.com/cb',
        code,
        code_verifier: verifier
      }).toString()
    });
    assert.equal(replayCode.status, 401);
    assert.equal(replayCode.json.error, 'invalid_grant');

    // Approve a fresh code and exchange cleanly, then test expiry + workspace isolation
    const reqId2 = await startAuth('mcp:read', 's2');
    const postAuth2 = await invoke('POST', '/oauth/authorize', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ req_id: reqId2, decision: 'approve', token }).toString()
    });
    const code2 = new URL(postAuth2.headers.location).searchParams.get('code');
    const goodTok = await invoke('POST', '/oauth/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        redirect_uri: 'https://app.example.com/cb',
        code: code2,
        code_verifier: verifier
      }).toString()
    });
    assert.equal(goodTok.status, 200);
    const verified = mgr.verifyOAuthBearer(goodTok.json.access_token, 'default');
    assert.ok(verified);
    assert.equal(verified.scope, 'mcp:read');
    assert.equal(mgr.verifyOAuthBearer(goodTok.json.access_token, 'ws_112233'), null);

    // Expire the access token and confirm verifyOAuthBearer rejects it
    const hash = crypto.createHash('sha256').update(goodTok.json.access_token).digest('hex');
    mgr.oauthTokens.get(hash).exp = Date.now() - 1000;
    assert.equal(mgr.verifyOAuthBearer(goodTok.json.access_token, 'default'), null);
  });

  it('persists clients and tokens across reload and recovers cleanly from corrupted OAuth files', async (t) => {
    const homeDir = createTempDir(t, 'emcp-oauth-persist-');
    const h1 = makeOAuthHarness(t, { homeDir });

    const reg = await h1.invoke('POST', '/oauth/register', {
      body: JSON.stringify({
        client_name: 'Persist Client',
        redirect_uris: ['https://persist.example.com/cb'],
        token_endpoint_auth_method: 'none'
      })
    });
    assert.equal(reg.status, 201);
    const clientId = reg.json.client_id;

    const { verifier, challenge } = pkcePair();
    const q = new URLSearchParams({
      client_id: clientId,
      redirect_uri: 'https://persist.example.com/cb',
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'persist-st',
      scope: 'mcp:write'
    });
    const authPage = await h1.invoke('GET', `/oauth/authorize?${q.toString()}`);
    const reqId = authPage.text.match(/name="req_id" value="([^"]+)"/)?.[1];
    assert.ok(reqId);
    const approved = h1.mgr.decidePendingRequest(reqId, 'approve');
    assert.equal(approved.ok, true);

    const tokRes = await h1.invoke('POST', '/oauth/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        redirect_uri: 'https://persist.example.com/cb',
        code: approved.pending.code,
        code_verifier: verifier
      }).toString()
    });
    assert.equal(tokRes.status, 200);
    h1.mgr.saveOAuthSync();

    // Reload a fresh OAuth manager from the same homeDir
    const h2 = makeOAuthHarness(t, { homeDir });
    assert.equal(h2.mgr.oauthClients.has(clientId), true);
    const verified = h2.mgr.verifyOAuthBearer(tokRes.json.access_token, 'default');
    assert.ok(verified);
    assert.equal(verified.scope, 'mcp:write');

    // Corrupted JSON files recover cleanly without crashing
    const corruptDir = createTempDir(t, 'emcp-oauth-corrupt-');
    fs.writeFileSync(path.join(corruptDir, 'oauth-clients.json'), '{broken json', 'utf8');
    fs.writeFileSync(path.join(corruptDir, 'oauth-tokens.json'), '{broken json', 'utf8');
    const hCorrupt = makeOAuthHarness(t, { homeDir: corruptDir });
    assert.equal(hCorrupt.mgr.oauthClients.size, 0);
    assert.equal(hCorrupt.mgr.oauthTokens.size, 0);
  });

  it('supports OAuth denial flow, single-client revocation, and global revocation', async (t) => {
    const { invoke, mgr } = makeOAuthHarness(t);

    const registerAndIssue = async (name, wsPrefix = '') => {
      const reg = await invoke('POST', `${wsPrefix}/oauth/register`, {
        body: JSON.stringify({
          client_name: name,
          redirect_uris: ['https://app.example.com/cb'],
          token_endpoint_auth_method: 'none'
        })
      });
      assert.equal(reg.status, 201);
      const clientId = reg.json.client_id;
      const { verifier, challenge } = pkcePair();
      const q = new URLSearchParams({
        client_id: clientId,
        redirect_uri: 'https://app.example.com/cb',
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: `st-${name}`,
        scope: 'mcp:read'
      });
      const authPage = await invoke('GET', `${wsPrefix}/oauth/authorize?${q.toString()}`);
      const reqId = authPage.text.match(/name="req_id" value="([^"]+)"/)?.[1];
      assert.ok(reqId);
      return { clientId, reqId, verifier };
    };

    // Denial flow via decidePendingRequest('deny') -> complete redirects with error=access_denied
    const deniedFlow = await registerAndIssue('DeniedClient');
    const denyRes = mgr.decidePendingRequest(deniedFlow.reqId, 'deny');
    assert.equal(denyRes.ok, true);
    assert.equal(denyRes.status, 'denied');
    // Re-deciding an already-handled request fails with 404
    const reDecide = mgr.decidePendingRequest(deniedFlow.reqId, 'approve');
    assert.equal(reDecide.ok, false);
    assert.equal(reDecide.status, 404);

    const compDeny = await invoke('GET', `/oauth/authorize/complete?req_id=${encodeURIComponent(deniedFlow.reqId)}`);
    assert.equal(compDeny.status, 302);
    const denyLoc = new URL(compDeny.headers.location);
    assert.equal(denyLoc.searchParams.get('error'), 'access_denied');
    assert.equal(denyLoc.searchParams.get('state'), 'st-DeniedClient');

    // Issue tokens for two default-workspace clients and one beta-workspace client
    const issueToken = async (name, wsPrefix = '') => {
      const flow = await registerAndIssue(name, wsPrefix);
      const appRes = mgr.decidePendingRequest(flow.reqId, 'approve');
      assert.equal(appRes.ok, true);
      const tokRes = await invoke('POST', `${wsPrefix}/oauth/token`, {
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: flow.clientId,
          redirect_uri: 'https://app.example.com/cb',
          code: appRes.pending.code,
          code_verifier: flow.verifier
        }).toString()
      });
      assert.equal(tokRes.status, 200);
      return { clientId: flow.clientId, accessToken: tokRes.json.access_token };
    };

    const cA = await issueToken('ClientA');
    const cB = await issueToken('ClientB');
    const cBeta = await issueToken('ClientBeta', '/w/ws_112233');

    // Cross-workspace single-client revocation refused (returns null)
    assert.equal(mgr.revokeOAuthClient(cA.clientId, 'ws_112233'), null);
    assert.ok(mgr.verifyOAuthBearer(cA.accessToken, 'default'));

    // Matching-workspace single-client revocation removes ClientA only
    const revA = mgr.revokeOAuthClient(cA.clientId, 'default');
    assert.ok(revA);
    assert.ok(revA.revokedTokens >= 1);
    assert.equal(mgr.verifyOAuthBearer(cA.accessToken, 'default'), null);
    assert.ok(mgr.verifyOAuthBearer(cB.accessToken, 'default'));
    assert.ok(mgr.verifyOAuthBearer(cBeta.accessToken, 'ws_112233'));

    // Global revocation clears all remaining clients and tokens across all workspaces
    const revAll = mgr.revokeAllOAuthState();
    assert.ok(revAll.revokedClients >= 2);
    assert.ok(revAll.revokedTokens >= 2);
    assert.equal(mgr.verifyOAuthBearer(cB.accessToken, 'default'), null);
    assert.equal(mgr.verifyOAuthBearer(cBeta.accessToken, 'ws_112233'), null);
  });

  it('emits onStateChanged("oauth") on decidePendingRequest, POST /oauth/authorize approve/deny, and revokeAllOAuthState', async (t) => {
    const { invoke, mgr, token, stateChanges } = makeOAuthHarness(t);
    const reg = await invoke('POST', '/oauth/register', {
      body: JSON.stringify({
        client_name: 'SSE Sync Client',
        redirect_uris: ['https://app.example.com/cb'],
        token_endpoint_auth_method: 'none'
      })
    });
    const clientId = reg.json.client_id;
    const startAuth = async () => {
      const { challenge } = pkcePair();
      const q = new URLSearchParams({
        client_id: clientId,
        redirect_uri: 'https://app.example.com/cb',
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        scope: 'mcp:read'
      });
      const res = await invoke('GET', `/oauth/authorize?${q.toString()}`);
      return res.text.match(/name="req_id" value="([^"]+)"/)?.[1];
    };

    // 1. decidePendingRequest deny & approve
    const r1 = await startAuth();
    stateChanges.length = 0;
    assert.equal(mgr.decidePendingRequest(r1, 'deny').ok, true);
    assert.deepEqual(stateChanges, ['oauth']);

    const r2 = await startAuth();
    stateChanges.length = 0;
    assert.equal(mgr.decidePendingRequest(r2, 'approve').ok, true);
    assert.deepEqual(stateChanges, ['oauth']);

    // 2. POST /oauth/authorize deny & approve
    const r3 = await startAuth();
    stateChanges.length = 0;
    const postDeny = await invoke('POST', '/oauth/authorize', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ req_id: r3, decision: 'deny' }).toString()
    });
    assert.equal(postDeny.status, 302);
    assert.deepEqual(stateChanges, ['oauth']);

    const r4 = await startAuth();
    stateChanges.length = 0;
    const postApprove = await invoke('POST', '/oauth/authorize', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ req_id: r4, decision: 'approve', token }).toString()
    });
    assert.equal(postApprove.status, 302);
    assert.deepEqual(stateChanges, ['oauth']);

    // 3. revokeAllOAuthState
    stateChanges.length = 0;
    mgr.revokeAllOAuthState();
    assert.deepEqual(stateChanges, ['oauth']);
  });
});
