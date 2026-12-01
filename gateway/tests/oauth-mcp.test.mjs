import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createOAuthMcpAuth } from '../oauth-mcp-auth.mjs';
import { createOAuthMcpProxy } from '../oauth-mcp-proxy.mjs';
import { issueToken, tokenUser } from '../market-auth.mjs';
import { oauthMcpAllowed, oauthMcpConfig, oauthMcpEnvValue } from '../organization/resolve.mjs';

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function close(server) {
  return new Promise(resolve => server.close(() => resolve()));
}

function createMockOAuthAndMcp() {
  const state = {
    dcrCount: 0,
    refreshCount: 0,
    registeredClients: new Map(),
    authCodes: new Map(),
    activeTokens: new Map(), // accessToken -> { user, refreshToken, valid }
    rejectInvalidGrant: false,
    upstreamCalls: [],
  };

  const server = http.createServer((req, res) => {
    const base = `http://127.0.0.1:${server.address().port}`;
    const url = new URL(req.url, base);
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');

      // RFC 9728 protected-resource metadata
      if (req.method === 'GET' && url.pathname === '/.well-known/oauth-protected-resource/app') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          resource: `${base}/app`,
          authorization_servers: [base],
          scopes_supported: ['mcp:read', 'mcp:write'],
        }));
        return;
      }

      // RFC 8414 authorization-server metadata
      if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          issuer: base,
          authorization_endpoint: `${base}/oauth/authorize`,
          token_endpoint: `${base}/oauth/token`,
          registration_endpoint: `${base}/oauth/register`,
          code_challenge_methods_supported: ['S256'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          token_endpoint_auth_methods_supported: ['none'],
          scopes_supported: ['mcp:read', 'mcp:write'],
        }));
        return;
      }

      // RFC 7591 Dynamic Client Registration
      if (req.method === 'POST' && url.pathname === '/oauth/register') {
        state.dcrCount += 1;
        const body = JSON.parse(rawBody);
        const clientId = `dcr-client-${state.dcrCount}`;
        state.registeredClients.set(clientId, { redirectUris: body.redirect_uris });
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          client_id: clientId,
          redirect_uris: body.redirect_uris,
          token_endpoint_auth_method: 'none',
        }));
        return;
      }

      // OAuth 2.0 Token Endpoint (authorization_code & refresh_token)
      if (req.method === 'POST' && url.pathname === '/oauth/token') {
        const form = new URLSearchParams(rawBody);
        const grantType = form.get('grant_type');
        const clientId = form.get('client_id');
        if (!state.registeredClients.has(clientId) && clientId !== 'static-client-1') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_client' }));
          return;
        }
        if (grantType === 'authorization_code') {
          const code = form.get('code');
          const verifier = form.get('code_verifier') || '';
          const record = state.authCodes.get(code);
          state.authCodes.delete(code);
          const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
          if (!record || record.clientId !== clientId || record.redirectUri !== form.get('redirect_uri') || record.codeChallenge !== challenge) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_grant' }));
            return;
          }
          const accessToken = `tok-access-${crypto.randomBytes(8).toString('hex')}`;
          const refreshToken = `tok-refresh-${crypto.randomBytes(8).toString('hex')}`;
          state.activeTokens.set(accessToken, { refreshToken, valid: true });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            access_token: accessToken,
            refresh_token: refreshToken,
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'mcp:read mcp:write',
          }));
          return;
        }
        if (grantType === 'refresh_token') {
          state.refreshCount += 1;
          if (state.rejectInvalidGrant) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_grant' }));
            return;
          }
          const refreshToken = form.get('refresh_token');
          const found = [...state.activeTokens.values()].find(v => v.refreshToken === refreshToken);
          if (!found) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_grant' }));
            return;
          }
          const accessToken = `tok-refreshed-${state.refreshCount}-${crypto.randomBytes(4).toString('hex')}`;
          const nextRefresh = `tok-refresh-${state.refreshCount}-${crypto.randomBytes(4).toString('hex')}`;
          state.activeTokens.set(accessToken, { refreshToken: nextRefresh, valid: true });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            access_token: accessToken,
            refresh_token: nextRefresh,
            token_type: 'Bearer',
            expires_in: 3600,
          }));
          return;
        }
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unsupported_grant_type' }));
        return;
      }

      // Mock Streamable HTTP MCP endpoint
      if (url.pathname === '/app') {
        const authHeader = String(req.headers.authorization || '');
        const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
        const tokenInfo = state.activeTokens.get(token);
        state.upstreamCalls.push({
          method: req.method,
          token,
          sessionId: req.headers['mcp-session-id'],
          protocolVersion: req.headers['mcp-protocol-version'],
          accept: req.headers.accept,
        });
        if (!token || !tokenInfo?.valid) {
          res.writeHead(401, {
            'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/app"`,
            'content-type': 'application/json',
          });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        if (req.method === 'DELETE') {
          res.writeHead(204, { 'mcp-session-id': req.headers['mcp-session-id'] || 'sess-1' });
          res.end();
          return;
        }
        if (req.method === 'GET') {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'mcp-session-id': req.headers['mcp-session-id'] || 'sess-1',
          });
          res.write('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/ping"}\n\n');
          res.end();
          return;
        }
        const rpc = JSON.parse(rawBody);
        if (rpc.method === 'tools/list') {
          res.writeHead(200, {
            'content-type': 'application/json',
            'mcp-session-id': 'sess-upstream-1',
            'mcp-protocol-version': '2025-03-26',
          });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { tools: [{ name: 'list_contacts', description: 'List CRM contacts' }] },
          }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { echoed: rpc.method } }));
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  return { server, state };
}

test('organization schema validates oauthMcp entries, allowlists and env serialization', () => {
  const valid = oauthMcpConfig([
    { id: 'example-crm', name: 'Example CRM', url: 'https://mcp.example.com/app' },
    { id: 'local-app', name: 'Local App', url: 'http://127.0.0.1:9000/mcp', autoRegister: false, users: ['alice'], clientId: 'cid-1', scope: 'read' },
  ]);
  assert.equal(valid.length, 2);
  assert.equal(valid[0].autoRegister, true);
  assert.equal(valid[1].autoRegister, false);

  assert.equal(oauthMcpAllowed(valid[0], { slug: 'bob', unionId: 'u-bob' }), true);
  assert.equal(oauthMcpAllowed(valid[1], { slug: 'alice', unionId: 'u-alice' }), true);
  assert.equal(oauthMcpAllowed(valid[1], { slug: 'bob', unionId: 'u-bob' }), false);

  const envAlice = JSON.parse(oauthMcpEnvValue(valid, { slug: 'alice' }));
  assert.deepEqual(envAlice, [
    { id: 'example-crm', name: 'Example CRM', autoRegister: true },
    { id: 'local-app', name: 'Local App', autoRegister: false },
  ]);
  const envBob = JSON.parse(oauthMcpEnvValue(valid, { slug: 'bob' }));
  assert.deepEqual(envBob, [{ id: 'example-crm', name: 'Example CRM', autoRegister: true }]);

  assert.throws(() => oauthMcpConfig([{ id: 'BAD_ID', name: 'X', url: 'https://mcp.example.com' }]), /oauthMcp\.id/);
  assert.throws(() => oauthMcpConfig([
    { id: 'dup', name: 'A', url: 'https://mcp.example.com/a' },
    { id: 'dup', name: 'B', url: 'https://mcp.example.com/b' },
  ]), /Duplicate/);
  assert.throws(() => oauthMcpConfig([{ id: 'insecure', name: 'X', url: 'http://mcp.example.com/app' }]), /oauthMcp\.url/);
  assert.throws(() => oauthMcpConfig([{ id: 'creds', name: 'X', url: 'https://user:pass@mcp.example.com/app' }]), /oauthMcp\.url/);
});

test('full OAuth MCP lifecycle: discovery, DCR persistence, unauthorized fallback, PKCE flow, passthrough, 401 refresh, maintain, disconnect', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-oauth-mcp-'));
  const mock = createMockOAuthAndMcp();
  const mockPort = await listen(mock.server);
  const upstreamUrl = `http://127.0.0.1:${mockPort}/app`;

  const sessionKey = 'test-session-key-0123456789abcdef';
  const alice = { slug: 'alice', unionId: 'u-alice', name: 'Alice' };
  const bob = { slug: 'bob', unionId: 'u-bob', name: 'Bob' };
  const users = [alice, bob];
  const aliceBearer = issueToken(sessionKey, alice);
  const bobBearer = issueToken(sessionKey, bob);

  const servers = oauthMcpConfig([
    { id: 'example-crm', name: 'Example CRM', url: upstreamUrl, users: ['alice'] },
  ]);

  let currentTime = 1_700_000_000_000;
  const now = () => currentTime;
  const publicOrigin = 'https://work.example.test';
  let activeSessionUser = alice;

  const auth = createOAuthMcpAuth({
    stateDir,
    servers,
    publicOrigin,
    sessionUser: () => activeSessionUser,
    productName: { zh: '工作伙伴', en: 'WorkPartner' },
    now,
  });
  const proxy = createOAuthMcpProxy({
    authenticate: req => tokenUser(req, sessionKey, users),
    auth,
  });

  const publicServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, publicOrigin);
    if (url.pathname === '/oauth-mcp' || url.pathname.startsWith('/oauth-mcp/')) {
      res.writeHead(404);
      res.end();
      return;
    }
    if (await auth.handle(req, res, url)) return;
    res.writeHead(404);
    res.end();
  });
  const internalServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://gateway.internal');
    if (await proxy(req, res, url)) return;
    res.writeHead(404);
    res.end();
  });

  const publicPort = await listen(publicServer);
  const internalPort = await listen(internalServer);
  const pub = `http://127.0.0.1:${publicPort}`;
  const intl = `http://127.0.0.1:${internalPort}`;

  try {
    // 1. Internal route is 404 on public port; auth & allowlist enforced on internal port.
    assert.equal((await fetch(`${pub}/oauth-mcp/example-crm`, { method: 'POST' })).status, 404);
    assert.equal((await fetch(`${intl}/oauth-mcp/example-crm`, { method: 'POST', body: '{}' })).status, 401);
    assert.equal((await fetch(`${intl}/oauth-mcp/example-crm`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bobBearer}`, 'content-type': 'application/json' },
      body: '{}',
    })).status, 403);
    assert.equal((await fetch(`${intl}/oauth-mcp/unknown-app`, {
      method: 'POST',
      headers: { authorization: `Bearer ${aliceBearer}`, 'content-type': 'application/json' },
      body: '{}',
    })).status, 404);

    // 2. Unauthorized fallback exposes initialize, notifications/initialized, tools/list, tools/call.
    const rpcCall = (payload, extraHeaders = {}) => fetch(`${intl}/oauth-mcp/example-crm`, {
      method: 'POST',
      headers: { authorization: `Bearer ${aliceBearer}`, 'content-type': 'application/json', ...extraHeaders },
      body: JSON.stringify(payload),
    });

    const initRes = await (await rpcCall({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })).json();
    assert.equal(initRes.result.serverInfo.name, 'workpartner-oauth-example-crm');

    const notifRes = await rpcCall({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(notifRes.status, 202);

    const listRes = await (await rpcCall({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
    assert.deepEqual(listRes.result.tools.map(t => t.name), ['authorize_example-crm']);

    const callRes = await (await rpcCall({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'authorize_example-crm', arguments: {} } })).json();
    assert.match(callRes.result.content[0].text, /https:\/\/work\.example\.test\/_wp\/mcp-oauth\/example-crm\/connect/);

    // 3. Status page & JSON status before connect.
    const pageRes = await fetch(`${pub}/_wp/mcp-oauth/`);
    assert.equal(pageRes.status, 200);
    assert.match(await pageRes.text(), /Example CRM/);

    const statusBefore = await (await fetch(`${pub}/_wp/mcp-oauth/status`)).json();
    assert.equal(statusBefore.servers.length, 1);
    assert.equal(statusBefore.servers[0].connected, false);

    // 4. Connect triggers discovery + RFC 7591 DCR + PKCE S256 redirect.
    const connectRes = await fetch(`${pub}/_wp/mcp-oauth/example-crm/connect`, { redirect: 'manual' });
    assert.equal(connectRes.status, 302);
    assert.equal(mock.state.dcrCount, 1);
    const clientFile = path.join(stateDir, 'clients', 'example-crm.json');
    assert.equal(fs.statSync(clientFile).mode & 0o777, 0o600);

    // Verify a fresh auth instance reuses the persisted DCR client without re-registering.
    const authReloaded = createOAuthMcpAuth({ stateDir, servers, publicOrigin, sessionUser: () => alice, now });
    const metaReloaded = await authReloaded.discover(servers[0]);
    const clientReloaded = await authReloaded.resolveClient(servers[0], metaReloaded);
    assert.equal(clientReloaded.clientId, 'dcr-client-1');
    assert.equal(mock.state.dcrCount, 1);

    const authRedirect = new URL(connectRes.headers.get('location'));
    assert.equal(authRedirect.pathname, '/oauth/authorize');
    assert.equal(authRedirect.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(authRedirect.searchParams.get('client_id'), 'dcr-client-1');
    assert.equal(authRedirect.searchParams.get('redirect_uri'), `${publicOrigin}/_wp/mcp-oauth/callback`);
    const oauthState = authRedirect.searchParams.get('state');
    const setCookie = connectRes.headers.get('set-cookie') || '';
    assert.match(setCookie, new RegExp(`wp_mcp_oauth=${oauthState}`));
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /Secure/i);
    assert.match(setCookie, /SameSite=Lax/i);

    // Issue mock authorization code tied to PKCE challenge.
    const code = 'auth-code-123';
    mock.state.authCodes.set(code, {
      clientId: authRedirect.searchParams.get('client_id'),
      redirectUri: authRedirect.searchParams.get('redirect_uri'),
      codeChallenge: authRedirect.searchParams.get('code_challenge'),
    });

    // Callback with wrong cookie fails cleanly.
    const badCb = await fetch(`${pub}/_wp/mcp-oauth/callback?state=wrong&code=${code}`, {
      headers: { cookie: 'wp_mcp_oauth=wrong' },
    });
    assert.equal(badCb.status, 400);

    // Valid callback exchanges code + code_verifier and stores token atomically.
    const okCb = await fetch(`${pub}/_wp/mcp-oauth/callback?state=${oauthState}&code=${code}`, {
      headers: { cookie: `wp_mcp_oauth=${oauthState}` },
    });
    assert.equal(okCb.status, 200);
    assert.match(await okCb.text(), /授权成功/);
    const tokenHash = crypto.createHash('sha256').update(alice.unionId).digest('hex');
    const tokenFile = path.join(stateDir, 'tokens', 'example-crm', `${tokenHash}.json`);
    assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);

    const statusAfter = await (await fetch(`${pub}/_wp/mcp-oauth/status`)).json();
    assert.equal(statusAfter.servers[0].connected, true);

    // 5. Authorized passthrough: POST JSON, GET SSE, DELETE.
    const toolsRes = await rpcCall(
      { jsonrpc: '2.0', id: 10, method: 'tools/list' },
      { 'mcp-session-id': 'client-sess-1', 'mcp-protocol-version': '2025-03-26' },
    );
    assert.equal(toolsRes.status, 200);
    assert.equal(toolsRes.headers.get('mcp-session-id'), 'sess-upstream-1');
    const toolsJson = await toolsRes.json();
    assert.deepEqual(toolsJson.result.tools.map(t => t.name), ['list_contacts']);
    const lastCall = mock.state.upstreamCalls.at(-1);
    assert.equal(lastCall.sessionId, 'client-sess-1');
    assert.equal(lastCall.protocolVersion, '2025-03-26');

    const sseRes = await fetch(`${intl}/oauth-mcp/example-crm`, {
      method: 'GET',
      headers: { authorization: `Bearer ${aliceBearer}`, accept: 'text/event-stream', 'mcp-session-id': 'sess-upstream-1' },
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);
    assert.match(await sseRes.text(), /notifications\/ping/);

    const delRes = await fetch(`${intl}/oauth-mcp/example-crm`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${aliceBearer}`, 'mcp-session-id': 'sess-upstream-1' },
    });
    assert.equal(delRes.status, 204);

    // 6. Upstream 401 triggers one serialized refresh and retries cleanly.
    for (const record of mock.state.activeTokens.values()) record.valid = false;
    const retryRes = await rpcCall({ jsonrpc: '2.0', id: 11, method: 'tools/list' });
    assert.equal(retryRes.status, 200);
    assert.equal(mock.state.refreshCount, 1);
    assert.deepEqual((await retryRes.json()).result.tools.map(t => t.name), ['list_contacts']);

    // 7. Proactive maintain() refreshes tokens expiring within 5 minutes.
    currentTime += 3400 * 1000; // 200 seconds before 3600s expiry (< 5 min)
    await auth.maintain();
    assert.equal(mock.state.refreshCount, 2);

    // 8. Upstream 401 + invalid_grant removes token and falls back gracefully to re-auth tool.
    for (const record of mock.state.activeTokens.values()) record.valid = false;
    mock.state.rejectInvalidGrant = true;
    const expiredRes = await (await rpcCall({ jsonrpc: '2.0', id: 12, method: 'tools/list' })).json();
    assert.deepEqual(expiredRes.result.tools.map(t => t.name), ['authorize_example-crm']);
    assert.equal(fs.existsSync(tokenFile), false);

    // 9. Re-seed token and test disconnect CSRF check & cleanup.
    mock.state.rejectInvalidGrant = false;
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tokenFile, JSON.stringify({
      version: 1, serverId: 'example-crm', userId: alice.unionId,
      accessToken: 'temp-token', refreshToken: null, expiresAt: currentTime + 3600_000, authorizedAt: currentTime,
    }), { mode: 0o600 });

    const badOriginDisconnect = await fetch(`${pub}/_wp/mcp-oauth/example-crm/disconnect`, {
      method: 'POST',
      headers: { origin: 'https://evil.example.test' },
    });
    assert.equal(badOriginDisconnect.status, 403);

    const okDisconnect = await fetch(`${pub}/_wp/mcp-oauth/example-crm/disconnect`, {
      method: 'POST',
      headers: { origin: publicOrigin },
    });
    assert.equal(okDisconnect.status, 200);
    assert.deepEqual(await okDisconnect.json(), { id: 'example-crm', connected: false });
    assert.equal(fs.existsSync(tokenFile), false);
  } finally {
    await Promise.all([close(publicServer), close(internalServer), close(mock.server)]);
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
