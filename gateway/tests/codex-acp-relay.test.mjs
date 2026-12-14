import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { createCodexAcpRelay, MCP_PATH_PREFIX, POD_ACP_PATH } from '../codex-acp-relay.mjs';
import { materializeNext } from '../organization/materialize-next.mjs';
import {
  codexAcpAdmitted,
  codexAcpConfig,
  codexAcpEnvValue,
  codexAcpPolicy,
  nextEnvironment,
  organizationData,
} from '../organization/resolve.mjs';
import { issueToken, tokenUser } from '../market-auth.mjs';

const TEST_SESSION_KEY = 'test-session-key-codex-acp-relay-0123456789';

function makeTempDir(prefix = 'wp-codex-acp-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function closeServer(server) {
  return new Promise(resolve => server.close(() => resolve()));
}

function httpRequest(port, method, reqPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers,
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch {}
        resolve({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function connectWs(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers, perMessageDeflate: false });
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      const err = new Error(`HTTP ${res.statusCode}`);
      err.statusCode = res.statusCode;
      err.headers = res.headers;
      reject(err);
    });
    ws.once('error', err => reject(err));
  });
}

function nextWsJson(ws, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for WS message')), timeoutMs);
    ws.once('message', raw => {
      clearTimeout(timer);
      resolve(JSON.parse(raw.toString('utf8')));
    });
  });
}

test('codexAcpConfig validation, admission control, and zero secret leakage in nextEnvironment', () => {
  const def = codexAcpConfig(undefined);
  assert.equal(def.enabled, false);
  assert.deepEqual(def.allow, []);
  assert.equal(def.defaultModel, 'gpt-6.3-astra');
  assert.equal(def.defaultEffort, 'medium');

  const valid = codexAcpConfig({
    enabled: true,
    allow: ['alice', 'u_bob'],
    upstreamUrl: 'wss://acp.example.test/acp/v1/ws',
    tokensDirectory: '/var/run/workpartner/acp-tokens',
    defaultModel: 'gpt-6.3-astra',
    defaultEffort: 'medium',
    models: [
      { id: 'gpt-6.3-astra', name: 'GPT 6.3 Astra' },
      { id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol', fast: true },
    ],
  });
  assert.equal(valid.enabled, true);
  assert.equal(valid.upstreamUrl, 'wss://acp.example.test/acp/v1/ws');

  // Invalid configurations must throw
  assert.throws(() => codexAcpConfig({ ...valid, upstreamUrl: 'https://acp.example.test/acp/v1/ws' }), /upstreamUrl/);
  assert.throws(() => codexAcpConfig({ ...valid, upstreamUrl: 'wss://user:pass@acp.example.test/ws' }), /upstreamUrl/);
  assert.throws(() => codexAcpConfig({ ...valid, tokensDirectory: 'relative/tokens' }), /tokensDirectory/);
  assert.throws(() => codexAcpConfig({ ...valid, tokensDirectory: '/var/run/../etc' }), /tokensDirectory/);
  assert.throws(() => codexAcpConfig({ ...valid, defaultEffort: 'ultra' }), /defaultEffort/);
  assert.throws(() => codexAcpConfig({ ...valid, defaultModel: 'unknown-model' }), /defaultModel/);
  assert.throws(() => codexAcpConfig({
    ...valid,
    models: [{ id: 'dup', name: 'A' }, { id: 'dup', name: 'B' }],
    defaultModel: 'dup',
  }), /Duplicate/);

  // Admission checks
  const org = { codexAcp: valid };
  assert.equal(codexAcpAdmitted(org, 'alice'), true);
  assert.equal(codexAcpAdmitted(org, { slug: 'bob', unionId: 'u_bob' }), true);
  assert.equal(codexAcpAdmitted(org, 'charlie'), false);
  assert.equal(codexAcpAdmitted({ codexAcp: { ...valid, allow: ['*'] } }, 'anyone'), true);
  assert.equal(codexAcpAdmitted({ codexAcp: { ...valid, enabled: false } }, 'alice'), false);
  assert.equal(codexAcpPolicy(() => { throw new Error('boom'); }).enabled, false);

  // Non-secret env injection only
  const serialized = codexAcpEnvValue(org, 'alice');
  assert.ok(serialized);
  const parsed = JSON.parse(serialized);
  assert.deepEqual(Object.keys(parsed).sort(), ['defaultEffort', 'defaultModel', 'models']);
  assert.equal(serialized.includes('tokensDirectory'), false);
  assert.equal(serialized.includes('upstreamUrl'), false);
  assert.equal(serialized.includes('acp.example.test'), false);
  assert.equal(serialized.includes('/var/run/workpartner'), false);
  assert.equal(codexAcpEnvValue(org, 'charlie'), null);

  // Verify nextEnvironment injects only non-secret vars for admitted users
  const baseOrg = organizationData({});
  const orgWithCodex = { ...baseOrg, codexAcp: valid };
  const baseEnv = { MODEL_BASE_URL: 'https://models.example.test/v1' };
  const envAlice = nextEnvironment(orgWithCodex, baseEnv, 'alice');
  assert.equal(envAlice.WP_CODEX_ACP_ENABLED, '1');
  assert.ok(envAlice.WP_CODEX_ACP_CONFIG);
  assert.equal(JSON.stringify(envAlice).includes('acp-tokens'), false);
  assert.equal(JSON.stringify(envAlice).includes('acp.example.test'), false);

  const envCharlie = nextEnvironment(orgWithCodex, baseEnv, 'charlie');
  assert.equal(envCharlie.WP_CODEX_ACP_ENABLED, undefined);
  assert.equal(envCharlie.WP_CODEX_ACP_CONFIG, undefined);
});

test('gateway relay: auth, admission, missing token 503, single active WS 429, query allowlist, cross-user session/load denial, and full reverse MCP roundtrip', async t => {
  const tokenDir = makeTempDir();
  t.after(() => fs.rmSync(tokenDir, { recursive: true, force: true }));

  const aliceUpstreamToken = 'upstream-secret-token-alice-xyz';
  const bobUpstreamToken = 'upstream-secret-token-bob-uvw';
  fs.writeFileSync(path.join(tokenDir, 'alice.key'), `${aliceUpstreamToken}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(tokenDir, 'bob.key'), `${bobUpstreamToken}\n`, { mode: 0o600 });
  // 'notoken' user intentionally has no .key file

  const users = [
    { slug: 'alice', unionId: 'u_alice', name: 'Alice', backend: 'aionui' },
    { slug: 'bob', unionId: 'u_bob', name: 'Bob', backend: 'aionui' },
    { slug: 'denied', unionId: 'u_denied', name: 'Denied', backend: 'aionui' },
    { slug: 'notoken', unionId: 'u_notoken', name: 'NoToken', backend: 'aionui' },
  ];

  // Mock upstream remote codex-acp WebSocket server
  const upstreamConnections = [];
  const upstreamWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(resolve => upstreamWss.once('listening', resolve));
  const upstreamPort = upstreamWss.address().port;
  t.after(() => new Promise(resolve => upstreamWss.close(() => resolve())));

  let nextUpstreamSessionSeq = 1;
  const upstreamReceivedLoads = [];
  let capturedMcpServer = null;

  upstreamWss.on('connection', (ws, req) => {
    const info = {
      url: req.url,
      auth: req.headers.authorization,
      ua: req.headers['user-agent'],
      ws,
      messages: [],
    };
    upstreamConnections.push(info);
    // Notify gateway/pod that the car is ready
    ws.send(JSON.stringify({ jsonrpc: '2.0', method: '_gateway/ready', params: {} }));

    ws.on('message', async raw => {
      const msg = JSON.parse(raw.toString('utf8'));
      info.messages.push(msg);
      if (msg.method === 'initialize') {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }));
        return;
      }
      if (msg.method === 'session/new') {
        capturedMcpServer = msg.params?.mcpServers?.[0] || null;
        const sid = `up-session-${nextUpstreamSessionSeq++}`;
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } }));
        return;
      }
      if (msg.method === 'session/load') {
        upstreamReceivedLoads.push({ auth: info.auth, params: msg.params });
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } }));
        return;
      }
      if (msg.method === 'session/prompt') {
        // Call back into the gateway's public reverse MCP HTTP endpoint using the injected URL & Bearer token!
        assert.ok(capturedMcpServer && capturedMcpServer.url, 'workpartner-tools MCP server must be injected');
        const mcpUrl = new URL(capturedMcpServer.url);
        const authHeader = capturedMcpServer.headers.find(h => h.name === 'Authorization')?.value;
        const mcpRes = await httpRequest(Number(mcpUrl.port), 'POST', mcpUrl.pathname, {
          headers: {
            'content-type': 'application/json',
            authorization: authHeader,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 77,
            method: 'tools/call',
            params: { name: 'workspace_read_file', arguments: { path: 'hello.txt' } },
          }),
        });
        ws.send(JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: msg.params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `mcp:${mcpRes.status}:${mcpRes.json?.result?.content?.[0]?.text}` },
            },
          },
        }));
        ws.send(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason: 'end_turn' },
        }));
      }
    });
  });

  // Public HTTP server for /_wp/mcp/acp/:bridgeId + internal HTTP server for /_wp/acp/pod
  let currentNow = Date.now();
  const auditLogs = [];
  let relay;

  const publicServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://gateway.example.test');
    if (await relay.handleMcp(req, res, url)) return;
    res.writeHead(404);
    res.end();
  });
  const publicPort = await listen(publicServer);
  t.after(() => closeServer(publicServer));

  const internalServer = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  internalServer.on('upgrade', (req, socket, head) => {
    relay.upgrade(req, socket, head);
  });
  const internalPort = await listen(internalServer);
  t.after(() => closeServer(internalServer));

  const orgConfig = {
    codexAcp: {
      enabled: true,
      allow: ['alice', 'bob', 'notoken'],
      upstreamUrl: `ws://127.0.0.1:${upstreamPort}/acp/v1/ws`,
      tokensDirectory: tokenDir,
      defaultModel: 'gpt-6.3-astra',
      defaultEffort: 'medium',
      models: [
        { id: 'gpt-6.3-astra', name: 'GPT 6.3 Astra' },
        { id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol' },
      ],
    },
  };

  relay = createCodexAcpRelay({
    organizationData: () => orgConfig,
    sessionKey: TEST_SESSION_KEY,
    authenticate: req => tokenUser(req, TEST_SESSION_KEY, users),
    publicOrigin: `http://127.0.0.1:${publicPort}`,
    now: () => currentNow,
    audit: rec => auditLogs.push(rec),
    timing: { mcpTokenTtlSec: 1200, mcpTimeoutMs: 5000, connectTimeoutMs: 5000 },
  });
  t.after(() => relay.close());

  const aliceTok = issueToken(TEST_SESSION_KEY, users[0]);
  const bobTok = issueToken(TEST_SESSION_KEY, users[1]);
  const deniedTok = issueToken(TEST_SESSION_KEY, users[2]);
  const noTokenUserTok = issueToken(TEST_SESSION_KEY, users[3]);

  // 1. Unauthorized -> 401
  await assert.rejects(
    connectWs(`ws://127.0.0.1:${internalPort}${POD_ACP_PATH}`),
    err => err.statusCode === 401,
  );

  // 2. Non-admitted user -> 403
  await assert.rejects(
    connectWs(`ws://127.0.0.1:${internalPort}${POD_ACP_PATH}`, { Authorization: `Bearer ${deniedTok}` }),
    err => err.statusCode === 403,
  );

  // 3. Missing per-user upstream token -> fail-closed 503
  await assert.rejects(
    connectWs(`ws://127.0.0.1:${internalPort}${POD_ACP_PATH}`, { Authorization: `Bearer ${noTokenUserTok}` }),
    err => err.statusCode === 503,
  );

  // 4. Alice connects with disallowed model + out-of-range idle_timeout -> sanitized before upstream
  const aliceWs = await connectWs(
    `ws://127.0.0.1:${internalPort}${POD_ACP_PATH}?model=evil-model&reasoning_effort=bad&idle_timeout=9999&max_session_sec=300`,
    { Authorization: `Bearer ${aliceTok}` },
  );
  const readyMsg = await nextWsJson(aliceWs);
  assert.equal(readyMsg.type, 'acp');
  assert.equal(readyMsg.payload.method, '_gateway/ready');

  const aliceUp = upstreamConnections[0];
  assert.equal(aliceUp.auth, `Bearer ${aliceUpstreamToken}`);
  assert.equal(aliceUp.ua, 'workpartner-acp-gateway/1.0');
  const upUrl = new URL(aliceUp.url, 'http://upstream.example.test');
  assert.equal(upUrl.searchParams.get('model'), 'gpt-6.3-astra');
  assert.equal(upUrl.searchParams.get('reasoning_effort'), 'medium');
  assert.equal(upUrl.searchParams.get('idle_timeout'), null);
  assert.equal(upUrl.searchParams.get('max_session_sec'), '300');

  // 5. Concurrent second connection for Alice -> rejected with 429 + Retry-After
  await assert.rejects(
    connectWs(`ws://127.0.0.1:${internalPort}${POD_ACP_PATH}`, { Authorization: `Bearer ${aliceTok}` }),
    err => err.statusCode === 429 && err.headers['retry-after'] === '2',
  );

  // 6. Alice sends session/new -> gateway injects workpartner-tools MCP server and records ownership
  aliceWs.send(JSON.stringify({
    type: 'acp',
    payload: { jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/data', mcpServers: [] } },
  }));
  const newRes = await nextWsJson(aliceWs);
  assert.equal(newRes.payload.id, 1);
  const aliceSessionId = newRes.payload.result.sessionId;
  assert.ok(aliceSessionId);
  assert.ok(capturedMcpServer);
  assert.equal(capturedMcpServer.name, 'workpartner-tools');
  assert.equal(capturedMcpServer.type, 'http');
  assert.ok(capturedMcpServer.url.startsWith(`http://127.0.0.1:${publicPort}${MCP_PATH_PREFIX}`));
  const aliceBridgeId = capturedMcpServer.url.slice(`http://127.0.0.1:${publicPort}${MCP_PATH_PREFIX}`.length);
  const aliceMcpAuth = capturedMcpServer.headers[0].value;

  // 7. Reverse MCP HTTP endpoint security checks
  // Non-UUID -> 404
  const badPathRes = await httpRequest(publicPort, 'POST', `${MCP_PATH_PREFIX}not-a-uuid`, {
    headers: { 'content-type': 'application/json', authorization: aliceMcpAuth },
    body: '{}',
  });
  assert.equal(badPathRes.status, 404);

  // Non-POST -> 405
  const getRes = await httpRequest(publicPort, 'GET', `${MCP_PATH_PREFIX}${aliceBridgeId}`, {
    headers: { authorization: aliceMcpAuth },
  });
  assert.equal(getRes.status, 405);
  assert.equal(getRes.headers.allow, 'POST');

  // Missing/tampered/wrong-bridgeId token -> 401
  const noAuthRes = await httpRequest(publicPort, 'POST', `${MCP_PATH_PREFIX}${aliceBridgeId}`, {
    headers: { 'content-type': 'application/json' },
    body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
  });
  assert.equal(noAuthRes.status, 401);

  const tamperedAuth = aliceMcpAuth.slice(0, -1) + (aliceMcpAuth.endsWith('A') ? 'B' : 'A');
  const tamperedRes = await httpRequest(publicPort, 'POST', `${MCP_PATH_PREFIX}${aliceBridgeId}`, {
    headers: { 'content-type': 'application/json', authorization: tamperedAuth },
    body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
  });
  assert.equal(tamperedRes.status, 401);

  const wrongSlugTok = `Bearer ${relay.issueMcpToken('bob', aliceBridgeId)}`;
  const wrongSlugRes = await httpRequest(publicPort, 'POST', `${MCP_PATH_PREFIX}${aliceBridgeId}`, {
    headers: { 'content-type': 'application/json', authorization: wrongSlugTok },
    body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
  });
  assert.equal(wrongSlugRes.status, 401);

  const unknownBridgeId = crypto.randomUUID();
  const inactiveRes = await httpRequest(publicPort, 'POST', `${MCP_PATH_PREFIX}${unknownBridgeId}`, {
    headers: { 'content-type': 'application/json', authorization: aliceMcpAuth },
    body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
  });
  assert.equal(inactiveRes.status, 404);

  // Oversized body (> 2 MiB) -> 413
  const bigBody = Buffer.alloc(2 * 1024 * 1024 + 128, 'a');
  const tooLargeRes = await httpRequest(publicPort, 'POST', `${MCP_PATH_PREFIX}${aliceBridgeId}`, {
    headers: { 'content-type': 'application/json', authorization: aliceMcpAuth },
    body: bigBody,
  });
  assert.equal(tooLargeRes.status, 413);

  // Invalid JSON -> 400
  const badJsonRes = await httpRequest(publicPort, 'POST', `${MCP_PATH_PREFIX}${aliceBridgeId}`, {
    headers: { 'content-type': 'application/json', authorization: aliceMcpAuth },
    body: '{bad-json',
  });
  assert.equal(badJsonRes.status, 400);

  // Expired token -> 401
  const savedNow = currentNow;
  currentNow = savedNow + 1300 * 1000;
  const expiredRes = await httpRequest(publicPort, 'POST', `${MCP_PATH_PREFIX}${aliceBridgeId}`, {
    headers: { 'content-type': 'application/json', authorization: aliceMcpAuth },
    body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
  });
  assert.equal(expiredRes.status, 401);
  currentNow = savedNow;

  // Notification (no id) -> 202 empty body + Cache-Control: no-store
  const podNotifPromise = nextWsJson(aliceWs);
  const notifRes = await httpRequest(publicPort, 'POST', `${MCP_PATH_PREFIX}${aliceBridgeId}`, {
    headers: { 'content-type': 'application/json', authorization: aliceMcpAuth },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  assert.equal(notifRes.status, 202);
  assert.equal(notifRes.headers['cache-control'], 'no-store');
  const podNotif = await podNotifPromise;
  assert.equal(podNotif.type, 'mcp_request');
  assert.equal(podNotif.body.method, 'notifications/initialized');

  // 8. End-to-end prompt -> upstream calls reverse MCP -> pod executes tool -> upstream streams update + result!
  const podEvents = [];
  const promptDone = new Promise(resolve => {
    const onMsg = raw => {
      const frame = JSON.parse(raw.toString('utf8'));
      if (frame.type === 'mcp_request') {
        aliceWs.send(JSON.stringify({
          type: 'mcp_response',
          reqId: frame.reqId,
          status: 200,
          body: {
            jsonrpc: '2.0',
            id: frame.body.id,
            result: { content: [{ type: 'text', text: 'hello-from-container-data' }] },
          },
        }));
        return;
      }
      podEvents.push(frame);
      if (frame.type === 'acp' && frame.payload?.id === 2) {
        aliceWs.off('message', onMsg);
        resolve(frame);
      }
    };
    aliceWs.on('message', onMsg);
  });

  aliceWs.send(JSON.stringify({
    type: 'acp',
    payload: { jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: aliceSessionId, prompt: 'Read hello.txt' } },
  }));
  const promptResult = await promptDone;
  assert.equal(promptResult.payload.result.stopReason, 'end_turn');
  const updateEv = podEvents.find(e => e.payload?.method === 'session/update');
  assert.equal(updateEv.payload.params.update.content.text, 'mcp:200:hello-from-container-data');

  // 9. Bob connects concurrently and attempts cross-user session/load of Alice's sessionId -> DENIED locally (-32602)
  const bobWs = await connectWs(`ws://127.0.0.1:${internalPort}${POD_ACP_PATH}`, {
    Authorization: `Bearer ${bobTok}`,
  });
  await nextWsJson(bobWs); // _gateway/ready
  bobWs.send(JSON.stringify({
    type: 'acp',
    payload: { jsonrpc: '2.0', id: 10, method: 'session/load', params: { sessionId: aliceSessionId, cwd: '/data' } },
  }));
  const bobLoadRes = await nextWsJson(bobWs);
  assert.equal(bobLoadRes.type, 'acp');
  assert.equal(bobLoadRes.payload.id, 10);
  assert.equal(bobLoadRes.payload.error.code, -32602);
  assert.match(bobLoadRes.payload.error.message, /Session access denied/);
  assert.equal(upstreamReceivedLoads.length, 0, 'Cross-user session/load must never reach upstream');

  // 10. Alice disconnects cleanly -> pending slot freed -> Alice reconnects and loads own sessionId with fresh MCP URL
  const aliceClosed = new Promise(resolve => aliceWs.once('close', resolve));
  aliceWs.close(1000, 'done');
  await aliceClosed;
  // Wait briefly for relay teardown
  await new Promise(resolve => setTimeout(resolve, 40));

  const aliceWs2 = await connectWs(`ws://127.0.0.1:${internalPort}${POD_ACP_PATH}?model=gpt-6.2-sol&reasoning_effort=high`, {
    Authorization: `Bearer ${aliceTok}`,
  });
  await nextWsJson(aliceWs2); // _gateway/ready
  aliceWs2.send(JSON.stringify({
    type: 'acp',
    payload: { jsonrpc: '2.0', id: 20, method: 'session/load', params: { sessionId: aliceSessionId, cwd: '/data' } },
  }));
  const aliceReloadRes = await nextWsJson(aliceWs2);
  assert.equal(aliceReloadRes.payload.id, 20);
  assert.equal(aliceReloadRes.payload.result.sessionId, aliceSessionId);
  assert.equal(upstreamReceivedLoads.length, 1);
  const reloadedMcpUrl = upstreamReceivedLoads[0].params.mcpServers[0].url;
  assert.notEqual(reloadedMcpUrl, capturedMcpServer.url, 'Resumed session must inject fresh bridgeId URL');

  // 11. Zero secret leakage in audit logs
  const serializedLogs = JSON.stringify(auditLogs);
  assert.equal(serializedLogs.includes(aliceUpstreamToken), false);
  assert.equal(serializedLogs.includes(bobUpstreamToken), false);
  assert.equal(serializedLogs.includes(TEST_SESSION_KEY), false);

  bobWs.close();
  aliceWs2.close();
});

test('gateway relay: failed WS handshake does NOT leak 429, optional CF-Access headers, and ACP method allowlist', async t => {
  const tokenDir = makeTempDir();
  t.after(() => fs.rmSync(tokenDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(tokenDir, 'alice.key'), 'alice-upstream-secret-token\n', { mode: 0o600 });

  const users = [{ slug: 'alice', unionId: 'u_alice', name: 'Alice', backend: 'aionui' }];
  const aliceTok = issueToken(TEST_SESSION_KEY, users[0]);

  const upstreamHeaders = [];
  const upstreamMethods = [];
  const upstreamResponses = [];
  const upstreamWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(resolve => upstreamWss.once('listening', resolve));
  const upstreamPort = upstreamWss.address().port;
  t.after(() => new Promise(resolve => upstreamWss.close(() => resolve())));

  upstreamWss.on('connection', (ws, req) => {
    upstreamHeaders.push({ ...req.headers });
    ws.send(JSON.stringify({ jsonrpc: '2.0', method: '_gateway/ready', params: {} }));
    ws.on('message', raw => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.method) {
        upstreamMethods.push(msg.method);
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }));
      } else {
        upstreamResponses.push(msg);
      }
    });
  });

  const orgConfig = {
    codexAcp: {
      enabled: true,
      allow: ['alice'],
      upstreamUrl: `ws://127.0.0.1:${upstreamPort}/acp/v1/ws`,
      tokensDirectory: tokenDir,
      defaultModel: 'gpt-6.3-astra',
      defaultEffort: 'medium',
      models: [{ id: 'gpt-6.3-astra', name: 'GPT 6.3 Astra' }],
    },
  };

  // Helper to spin up an internal server with custom env/cfAccessHeaders
  const startRelay = async (extra = {}) => {
    const logs = [];
    const relay = createCodexAcpRelay({
      organizationData: () => orgConfig,
      sessionKey: TEST_SESSION_KEY,
      authenticate: req => tokenUser(req, TEST_SESSION_KEY, users),
      publicOrigin: 'http://127.0.0.1:1',
      audit: rec => logs.push(rec),
      timing: { connectTimeoutMs: 5000 },
      ...extra,
    });
    const server = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
    server.on('upgrade', (req, socket, head) => relay.upgrade(req, socket, head));
    const port = await listen(server);
    t.after(async () => {
      relay.close();
      await closeServer(server);
    });
    return { relay, port, logs };
  };

  // 1. Relay WITHOUT CF-Access env vars: failed WS handshake MUST NOT leak 429 slot; CF headers MUST be omitted; disallowed methods rejected -32601
  const r1 = await startRelay({ env: {} });

  // Send malformed WS upgrade (missing Sec-WebSocket-Key) so wss.handleUpgrade aborts without invoking callback
  const rawResponse = await new Promise((resolve, reject) => {
    const sock = net.connect(r1.port, '127.0.0.1', () => {
      sock.write(
        `GET ${POD_ACP_PATH} HTTP/1.1\r\n`
        + `Host: 127.0.0.1:${r1.port}\r\n`
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + 'Sec-WebSocket-Version: 13\r\n'
        + `Authorization: Bearer ${aliceTok}\r\n\r\n`,
      );
    });
    const chunks = [];
    sock.on('data', chunk => chunks.push(chunk));
    sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    sock.on('error', reject);
  });
  assert.match(rawResponse, /^HTTP\/1\.1 400 /);
  assert.equal(r1.relay.activeCount, 0, 'Failed WS upgrade must leave zero active bridges');

  // Subsequent valid connection for Alice MUST succeed (not permanent 429!)
  const aliceWs = await connectWs(`ws://127.0.0.1:${r1.port}${POD_ACP_PATH}`, {
    Authorization: `Bearer ${aliceTok}`,
  });
  const ready = await nextWsJson(aliceWs);
  assert.equal(ready.payload.method, '_gateway/ready');
  assert.equal(r1.relay.activeCount, 1);

  // Verify CF-Access headers are omitted when env vars are unset
  assert.equal(upstreamHeaders[0]['cf-access-client-id'], undefined);
  assert.equal(upstreamHeaders[0]['cf-access-client-secret'], undefined);

  // Disallowed ACP methods must be rejected with -32601 and never forwarded upstream
  aliceWs.send(JSON.stringify({
    type: 'acp',
    payload: { jsonrpc: '2.0', id: 101, method: 'session/list', params: {} },
  }));
  const listErr = await nextWsJson(aliceWs);
  assert.equal(listErr.payload.id, 101);
  assert.equal(listErr.payload.error.code, -32601);
  assert.equal(listErr.payload.error.message, 'Method not allowed');

  aliceWs.send(JSON.stringify({
    type: 'acp',
    payload: { jsonrpc: '2.0', id: 102, method: 'session/fork', params: {} },
  }));
  const forkErr = await nextWsJson(aliceWs);
  assert.equal(forkErr.payload.id, 102);
  assert.equal(forkErr.payload.error.code, -32601);

  // Allowed method (initialize) and client response to upstream request ARE forwarded
  aliceWs.send(JSON.stringify({
    type: 'acp',
    payload: { jsonrpc: '2.0', id: 103, method: 'initialize', params: { protocolVersion: 1 } },
  }));
  const initOk = await nextWsJson(aliceWs);
  assert.equal(initOk.payload.id, 103);
  assert.equal(initOk.payload.result.ok, true);

  aliceWs.send(JSON.stringify({
    type: 'acp',
    payload: { jsonrpc: '2.0', id: 'perm-1', result: { outcome: 'approved' } },
  }));
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.deepEqual(upstreamMethods, ['initialize']);
  assert.equal(upstreamResponses.length, 1);
  assert.equal(upstreamResponses[0].id, 'perm-1');

  const closed1 = new Promise(resolve => aliceWs.once('close', resolve));
  aliceWs.close(1000, 'done');
  await closed1;
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(r1.relay.activeCount, 0);

  // 2. Relay WITH only ONE CF-Access env var set -> omitted cleanly
  const rPartial = await startRelay({ env: { WP_CODEX_ACP_CF_ACCESS_CLIENT_ID: 'only-id-no-secret' } });
  const wsPartial = await connectWs(`ws://127.0.0.1:${rPartial.port}${POD_ACP_PATH}`, {
    Authorization: `Bearer ${aliceTok}`,
  });
  await nextWsJson(wsPartial);
  assert.equal(upstreamHeaders[1]['cf-access-client-id'], undefined);
  assert.equal(upstreamHeaders[1]['cf-access-client-secret'], undefined);
  wsPartial.close();

  // 3. Relay WITH BOTH CF-Access env vars set -> injected on upstream handshake and never leaked to audit logs
  const cfId = 'cf-access-test-client-id-123';
  const cfSecret = 'cf-access-test-client-secret-456';
  const rCf = await startRelay({
    env: {
      WP_CODEX_ACP_CF_ACCESS_CLIENT_ID: cfId,
      WP_CODEX_ACP_CF_ACCESS_CLIENT_SECRET: cfSecret,
    },
  });
  const wsCf = await connectWs(`ws://127.0.0.1:${rCf.port}${POD_ACP_PATH}`, {
    Authorization: `Bearer ${aliceTok}`,
  });
  await nextWsJson(wsCf);
  assert.equal(upstreamHeaders[2]['cf-access-client-id'], cfId);
  assert.equal(upstreamHeaders[2]['cf-access-client-secret'], cfSecret);
  const serializedLogs = JSON.stringify(rCf.logs);
  assert.equal(serializedLogs.includes(cfId), false);
  assert.equal(serializedLogs.includes(cfSecret), false);
  wsCf.close();
});

test('materialize-next strips gateway-only codexAcp fields (upstreamUrl, tokensDirectory, allow) and remains parseable by organizationData', t => {
  const dir = makeTempDir('wp-materialize-codex-acp-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const orgDir = path.join(dir, 'org');
  fs.cpSync(new URL('../../org/default', import.meta.url), orgDir, { recursive: true, dereference: true });
  const baseOrg = JSON.parse(fs.readFileSync(path.join(orgDir, 'organization.json'), 'utf8'));
  fs.writeFileSync(path.join(orgDir, 'organization.json'), JSON.stringify({
    ...baseOrg,
    organizationId: 'test-org',
    publicHost: 'wp.example.test',
    model: { ...baseOrg.model, baseUrl: 'https://model.example.test/v1' },
    codexAcp: {
      enabled: true,
      allow: ['alice', 'u_bob'],
      upstreamUrl: 'wss://acp-upstream.example.test/acp/v1/ws',
      tokensDirectory: '/var/run/workpartner/acp-tokens',
      defaultModel: 'gpt-6.3-astra',
      defaultEffort: 'medium',
      models: [
        { id: 'gpt-6.3-astra', name: 'GPT 6.3 Astra' },
        { id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol', fast: true },
      ],
    },
  }, null, 2));

  const ctx = path.join(dir, 'context');
  fs.mkdirSync(path.join(ctx, 'image/home'), { recursive: true });
  fs.mkdirSync(path.join(ctx, 'image/bin'), { recursive: true });
  fs.copyFileSync(
    new URL('../../image/home/CLAUDE.md', import.meta.url),
    path.join(ctx, 'image/home/CLAUDE.md'),
  );

  materializeNext(ctx, { WORKPARTNER_ORG_DIR: orgDir });

  const outFile = path.join(ctx, 'organization/selected/organization.json');
  const raw = fs.readFileSync(outFile, 'utf8');
  assert.equal(raw.includes('upstreamUrl'), false, 'materialized organization.json must not contain upstreamUrl');
  assert.equal(raw.includes('tokensDirectory'), false, 'materialized organization.json must not contain tokensDirectory');
  assert.equal(raw.includes('acp-upstream.example.test'), false);
  assert.equal(raw.includes('/var/run/workpartner/acp-tokens'), false);

  const parsed = JSON.parse(raw);
  assert.deepEqual(Object.keys(parsed.codexAcp).sort(), ['defaultEffort', 'defaultModel', 'enabled', 'models']);
  assert.equal(parsed.codexAcp.enabled, true);
  assert.equal(parsed.codexAcp.defaultModel, 'gpt-6.3-astra');
  assert.equal(parsed.codexAcp.defaultEffort, 'medium');
  assert.equal(parsed.codexAcp.models.length, 2);

  // Verify container runtime organizationData() can still load the stripped organization.json cleanly
  const loadedInContainer = organizationData({ WORKPARTNER_ORG_DIR: path.join(ctx, 'organization/selected') });
  assert.equal(loadedInContainer.codexAcp.enabled, true);
  assert.equal(loadedInContainer.codexAcp.upstreamUrl, '');
  assert.equal(loadedInContainer.codexAcp.tokensDirectory, '');
  assert.deepEqual(loadedInContainer.codexAcp.allow, []);
});

test('gateway relay: reverse MCP error codes use -32603, _gateway/error frames and custom WS close codes 4503/4504 pass through intact', async t => {
  const tokenDir = makeTempDir('wp-codex-acp-err-');
  t.after(() => fs.rmSync(tokenDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(tokenDir, 'alice.key'), 'alice-err-token\n', { mode: 0o600 });

  const users = [{ slug: 'alice', unionId: 'u_alice', name: 'Alice', backend: 'aionui' }];
  const aliceTok = issueToken(TEST_SESSION_KEY, users[0]);

  let upstreamMode = 'normal';
  let capturedMcpServer = null;

  const upstreamServer = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  const upstreamWss = new WebSocketServer({ noServer: true });
  upstreamServer.on('upgrade', (req, socket, head) => {
    if (upstreamMode === 'http-503') {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    upstreamWss.handleUpgrade(req, socket, head, ws => {
      if (upstreamMode === 'close-4503') {
        ws.close(4503, 'server_overloaded');
        return;
      }
      if (upstreamMode === 'close-4504') {
        ws.close(4504, 'upstream_timeout');
        return;
      }
      ws.send(JSON.stringify({ jsonrpc: '2.0', method: '_gateway/ready', params: {} }));
      ws.on('message', raw => {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.method === 'session/new') {
          capturedMcpServer = msg.params?.mcpServers?.[0] || null;
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'up-err-1' } }));
          return;
        }
        if (msg.method === 'session/prompt' && upstreamMode === 'gateway-error') {
          ws.send(JSON.stringify({
            jsonrpc: '2.0',
            method: '_gateway/error',
            params: { reason: 'server_overloaded', code: 4503, message: 'Upstream pool full' },
          }));
        }
      });
    });
  });
  const upstreamPort = await listen(upstreamServer);
  t.after(async () => {
    for (const c of upstreamWss.clients) { try { c.terminate(); } catch {} }
    upstreamWss.close();
    await closeServer(upstreamServer);
  });

  let relay;
  const publicServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://gateway.example.test');
    if (await relay.handleMcp(req, res, url)) return;
    res.writeHead(404);
    res.end();
  });
  const publicPort = await listen(publicServer);
  t.after(() => closeServer(publicServer));

  const internalServer = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  internalServer.on('upgrade', (req, socket, head) => relay.upgrade(req, socket, head));
  const internalPort = await listen(internalServer);
  t.after(() => closeServer(internalServer));

  const orgConfig = {
    codexAcp: {
      enabled: true,
      allow: ['alice'],
      upstreamUrl: `ws://127.0.0.1:${upstreamPort}/acp/v1/ws`,
      tokensDirectory: tokenDir,
      defaultModel: 'gpt-6.3-astra',
      defaultEffort: 'medium',
      models: [{ id: 'gpt-6.3-astra', name: 'GPT 6.3 Astra' }],
    },
  };

  relay = createCodexAcpRelay({
    organizationData: () => orgConfig,
    sessionKey: TEST_SESSION_KEY,
    authenticate: req => tokenUser(req, TEST_SESSION_KEY, users),
    publicOrigin: `http://127.0.0.1:${publicPort}`,
    audit: () => {},
    timing: { mcpTokenTtlSec: 1200, mcpTimeoutMs: 80, connectTimeoutMs: 5000 },
  });
  t.after(() => relay.close());

  // 1. Reverse MCP timeout (504) and disconnect (503) return JSON-RPC -32603 (never -32000), and _gateway/error passes through
  upstreamMode = 'gateway-error';
  const podWs = await connectWs(`ws://127.0.0.1:${internalPort}${POD_ACP_PATH}`, {
    Authorization: `Bearer ${aliceTok}`,
  });
  const ready = await nextWsJson(podWs);
  assert.equal(ready.payload.method, '_gateway/ready');

  podWs.send(JSON.stringify({
    type: 'acp',
    payload: { jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/data', mcpServers: [] } },
  }));
  await nextWsJson(podWs);
  assert.ok(capturedMcpServer);

  const mcpUrl = new URL(capturedMcpServer.url);
  const mcpAuth = capturedMcpServer.headers[0].value;

  // Trigger reverse MCP timeout (pod intentionally does not answer mcp_request)
  const timeoutRes = await httpRequest(Number(mcpUrl.port), 'POST', mcpUrl.pathname, {
    headers: { 'content-type': 'application/json', authorization: mcpAuth },
    body: JSON.stringify({ jsonrpc: '2.0', id: 91, method: 'tools/call', params: { name: 'workspace_list_dir', arguments: {} } }),
  });
  assert.equal(timeoutRes.status, 504);
  assert.equal(timeoutRes.json.error.code, -32603);
  assert.match(timeoutRes.json.error.message, /timed out/i);

  // Trigger _gateway/error forwarding from upstream to pod
  const gwErrPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for _gateway/error')), 2000);
    const onMsg = raw => {
      const frame = JSON.parse(raw.toString('utf8'));
      if (frame.type === 'acp' && frame.payload?.method === '_gateway/error') {
        clearTimeout(timer);
        podWs.off('message', onMsg);
        resolve(frame);
      }
    };
    podWs.on('message', onMsg);
  });
  podWs.send(JSON.stringify({
    type: 'acp',
    payload: { jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'up-err-1', prompt: 'hi' } },
  }));
  const gwErrFrame = await gwErrPromise;
  assert.equal(gwErrFrame.payload.params.reason, 'server_overloaded');
  assert.equal(gwErrFrame.payload.params.code, 4503);

  // Trigger reverse MCP disconnect (503) while a request is pending
  const disconnectReqPromise = httpRequest(Number(mcpUrl.port), 'POST', mcpUrl.pathname, {
    headers: { 'content-type': 'application/json', authorization: mcpAuth },
    body: JSON.stringify({ jsonrpc: '2.0', id: 92, method: 'tools/call', params: { name: 'workspace_list_dir', arguments: {} } }),
  });
  await new Promise(resolve => setTimeout(resolve, 15));
  podWs.close(1000, 'closing');
  const disconnectRes = await disconnectReqPromise;
  assert.equal(disconnectRes.status, 503);
  assert.equal(disconnectRes.json.error.code, -32603);
  await new Promise(resolve => setTimeout(resolve, 40));

  // 2. Upstream custom WS close 4503 passes through to pod intact
  upstreamMode = 'close-4503';
  const podWs4503 = await connectWs(`ws://127.0.0.1:${internalPort}${POD_ACP_PATH}`, {
    Authorization: `Bearer ${aliceTok}`,
  });
  const closed4503 = await new Promise(resolve => {
    podWs4503.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
  });
  assert.equal(closed4503.code, 4503);
  assert.equal(closed4503.reason, 'server_overloaded');
  await new Promise(resolve => setTimeout(resolve, 40));

  // 3. Upstream custom WS close 4504 passes through to pod intact
  upstreamMode = 'close-4504';
  const podWs4504 = await connectWs(`ws://127.0.0.1:${internalPort}${POD_ACP_PATH}`, {
    Authorization: `Bearer ${aliceTok}`,
  });
  const closed4504 = await new Promise(resolve => {
    podWs4504.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
  });
  assert.equal(closed4504.code, 4504);
  assert.equal(closed4504.reason, 'upstream_timeout');
  await new Promise(resolve => setTimeout(resolve, 40));

  // 4. Upstream HTTP 503 during upgrade tears down pod WS with close code 4503
  upstreamMode = 'http-503';
  const podWs503 = await connectWs(`ws://127.0.0.1:${internalPort}${POD_ACP_PATH}`, {
    Authorization: `Bearer ${aliceTok}`,
  });
  const closed503 = await new Promise(resolve => {
    podWs503.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
  });
  assert.equal(closed503.code, 4503);
  assert.equal(closed503.reason, 'upstream_overloaded');
});
