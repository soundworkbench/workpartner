import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WpWebSocket, WS_CLOSED, WS_OPEN } from '../bin/wp-ws-client.mjs';
import { createWorkspaceMcpHandler } from '../bin/wp-workspace-mcp-tools.mjs';
import {
  classifyFriendlyError,
  createCodexAcpBridge,
  extractRpcErrorText,
  isSessionNotFoundError,
  normalizeClientError,
  selectAutoApproveOption,
  shouldAutoApprovePermission,
} from '../bin/wp-codex-acp-bridge.mjs';

const requireFromGateway = createRequire(new URL('../../gateway/package.json', import.meta.url));
const { WebSocketServer } = requireFromGateway('ws');

function makeTempDir(prefix = 'wp-acp-bridge-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function closeServer(server) {
  return new Promise(resolve => server.close(() => resolve()));
}

test('WpWebSocket RFC 6455 client: headers, text/binary, >64KiB & 1MiB payloads, fragmentation, ping/pong, close, and HTTP rejection', async t => {
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    if (req.url === '/reject') {
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
  });

  const port = await listen(server);
  t.after(async () => {
    wss.close();
    await closeServer(server);
  });

  // 1. HTTP rejection surfaces statusCode
  await new Promise((resolve, reject) => {
    const ws = new WpWebSocket(`ws://127.0.0.1:${port}/reject`);
    ws.once('error', err => {
      try {
        assert.equal(err.statusCode, 401);
        resolve();
      } catch (e) {
        reject(e);
      }
    });
    ws.once('open', () => reject(new Error('Should not have opened')));
  });

  // 2. Full RFC 6455 dialogue
  let serverAuth = null;
  let pongReceived = null;
  let serverCloseCode = null;
  const serverPongWait = new Promise(resolve => {
    wss.once('connection', (serverWs, req) => {
      serverAuth = req.headers.authorization;
      serverWs.on('pong', data => {
        pongReceived = data.toString('utf8');
        resolve();
      });
      serverWs.on('message', (data, isBinary) => {
        if (!isBinary && data.toString('utf8') === 'trigger-fragment') {
          // Send a 3-part fragmented text message using ws sender options
          serverWs.send('frag-one-', { fin: false, binary: false });
          serverWs.send('frag-two-', { fin: false, binary: false });
          serverWs.send('frag-three', { fin: true, binary: false });
          return;
        }
        if (!isBinary && data.toString('utf8') === 'trigger-ping') {
          serverWs.ping(Buffer.from('keepalive-42'));
          return;
        }
        serverWs.send(data, { binary: isBinary });
      });
      serverWs.on('close', code => {
        serverCloseCode = code;
      });
    });
  });

  const client = new WpWebSocket(`ws://127.0.0.1:${port}/ws`, {
    headers: { Authorization: 'Bearer unit-test-token' },
  });
  await new Promise((resolve, reject) => {
    client.once('open', resolve);
    client.once('error', reject);
  });
  assert.equal(client.readyState, WS_OPEN);
  assert.equal(serverAuth, 'Bearer unit-test-token');

  const nextMessage = () => new Promise(resolve => {
    client.once('message', (data, isBinary) => resolve({ data, isBinary }));
  });

  // Short text frame (<126 bytes)
  const shortP = nextMessage();
  client.send('hello-rfc6455');
  const shortMsg = await shortP;
  assert.equal(shortMsg.isBinary, false);
  assert.equal(shortMsg.data, 'hello-rfc6455');

  // Medium text frame (126..65535 bytes -> 16-bit extended length)
  const medText = 'm'.repeat(4096);
  const medP = nextMessage();
  client.send(medText);
  const medMsg = await medP;
  assert.equal(medMsg.data, medText);

  // Large payload (>65535 bytes -> 64-bit extended length, 1.1 MiB)
  const largeText = 'L'.repeat(1_100_000);
  const largeP = nextMessage();
  client.send(largeText);
  const largeMsg = await largeP;
  assert.equal(largeMsg.data.length, largeText.length);
  assert.equal(largeMsg.data, largeText);

  // Binary payload
  const binPayload = Buffer.from([0, 1, 2, 253, 254, 255]);
  const binP = nextMessage();
  client.send(binPayload);
  const binMsg = await binP;
  assert.equal(binMsg.isBinary, true);
  assert.deepEqual(binMsg.data, binPayload);

  // Fragmented server message
  const fragP = nextMessage();
  client.send('trigger-fragment');
  const fragMsg = await fragP;
  assert.equal(fragMsg.isBinary, false);
  assert.equal(fragMsg.data, 'frag-one-frag-two-frag-three');

  // Server ping -> automatic client pong
  client.send('trigger-ping');
  await serverPongWait;
  assert.equal(pongReceived, 'keepalive-42');

  // Clean close
  const closedP = new Promise(resolve => client.once('close', (code, reason) => resolve({ code, reason })));
  client.close(1000, 'bye');
  await closedP;
  assert.equal(client.readyState, WS_CLOSED);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(serverCloseCode, 1000);
});

test('workspace MCP tools: all 6 tools, symlink/path jail, internal file denylist, and scrubbed command env', async t => {
  const outerDir = makeTempDir('wp-mcp-outer-');
  const workspaceRoot = path.join(outerDir, 'data');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  t.after(() => fs.rmSync(outerDir, { recursive: true, force: true }));

  // External file outside /data
  const outsideFile = path.join(outerDir, 'outside-secret.txt');
  fs.writeFileSync(outsideFile, 'OUTSIDE_SECRET_VALUE\n');

  // Sensitive internal files inside /data that must be denied and hidden
  fs.writeFileSync(path.join(workspaceRoot, '.zp-market-token'), 'tok-secret');
  fs.writeFileSync(path.join(workspaceRoot, '.zp-preview-relay-key'), 'preview-secret');
  fs.mkdirSync(path.join(workspaceRoot, '.cc-connect'), { recursive: true });
  fs.writeFileSync(path.join(workspaceRoot, '.cc-connect', 'config.toml'), 'token = "cc-secret"\n');
  fs.writeFileSync(path.join(workspaceRoot, '.claude.json'), '{"secret":true}');
  fs.mkdirSync(path.join(workspaceRoot, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(workspaceRoot, '.claude', 'settings.json'), '{"token":"secret"}');
  fs.mkdirSync(path.join(workspaceRoot, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(workspaceRoot, '.codex', 'auth.json'), '{"api_key":"secret"}');
  fs.writeFileSync(path.join(workspaceRoot, '.wp-codex-acp-sessions.json'), '{"sessions":{"a":"b"}}');
  fs.mkdirSync(path.join(workspaceRoot, '.wp-codex-acp-sessions'), { recursive: true });
  fs.writeFileSync(path.join(workspaceRoot, '.wp-codex-acp-sessions', 'abc.json'), '{"upstreamSessionId":"u1"}');
  fs.writeFileSync(path.join(workspaceRoot, '.wp-seed-v2'), 'seeded');

  // Symlink pointing outside workspace
  fs.symlinkSync(outsideFile, path.join(workspaceRoot, 'escape-link.txt'));

  const handler = createWorkspaceMcpHandler({
    workspaceRoot,
    env: {
      PATH: process.env.PATH,
      HOME: workspaceRoot,
      LANG: 'C.UTF-8',
      TZ: 'UTC',
      ANTHROPIC_API_KEY: 'test-anthropic-secret-value',
      OPENAI_API_KEY: 'test-openai-secret-value',
      PARTNER_INTERNAL_TOKEN: 'partner-secret',
      MY_CUSTOM_TOKEN: 'custom-tok',
      MY_SECRET: 'custom-sec',
      NON_ALLOWLISTED_VAR: 'must-be-dropped',
    },
  });

  // Protocol handshake + ping + tools/list
  const init2025 = await handler.handle({
    jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' },
  });
  assert.equal(init2025.result.protocolVersion, '2025-03-26');
  assert.equal(init2025.result.serverInfo.name, 'workpartner-tools');

  const init2024 = await handler.handle({
    jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2024-11-05' },
  });
  assert.equal(init2024.result.protocolVersion, '2024-11-05');

  const notifRes = await handler.handle({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notifRes, null);

  const listTools = await handler.handle({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.deepEqual(
    listTools.result.tools.map(x => x.name).sort(),
    [
      'workspace_edit_file',
      'workspace_list_dir',
      'workspace_read_file',
      'workspace_run_command',
      'workspace_search_files',
      'workspace_write_file',
    ],
  );

  const callTool = async (name, args) => {
    const res = await handler.handle({
      jsonrpc: '2.0',
      id: 100,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    return res.result;
  };

  // Write, read, edit, list, search inside workspace
  const wRes = await callTool('workspace_write_file', {
    path: 'work/notes.txt',
    content: 'line one\nalpha marker\nline three\n',
  });
  assert.equal(wRes.isError, undefined);

  const rRes = await callTool('workspace_read_file', { path: 'work/notes.txt', start_line: 2, max_lines: 2 });
  assert.equal(rRes.isError, undefined);
  assert.match(rRes.content[0].text, /2: alpha marker/);
  assert.match(rRes.content[0].text, /3: line three/);

  const eRes = await callTool('workspace_edit_file', {
    path: 'work/notes.txt',
    old_text: 'alpha marker',
    new_text: 'beta marker',
  });
  assert.equal(eRes.isError, undefined);
  assert.equal(fs.readFileSync(path.join(workspaceRoot, 'work/notes.txt'), 'utf8'), 'line one\nbeta marker\nline three\n');

  // List hides denied files (.zp-*, .cc-connect, .claude.json, .wp-*)
  const listRes = await callTool('workspace_list_dir', { path: '.' });
  assert.equal(listRes.isError, undefined);
  const listed = JSON.parse(listRes.content[0].text);
  const listedNames = listed.entries.map(e => e.name);
  assert.ok(listedNames.includes('work'));
  assert.equal(listedNames.includes('.zp-market-token'), false);
  assert.equal(listedNames.includes('.zp-preview-relay-key'), false);
  assert.equal(listedNames.includes('.cc-connect'), false);
  assert.equal(listedNames.includes('.claude.json'), false);
  assert.equal(listedNames.includes('.wp-codex-acp-sessions.json'), false);
  assert.equal(listedNames.includes('.wp-codex-acp-sessions'), false);
  assert.equal(listedNames.includes('.wp-seed-v2'), false);

  // Search finds normal content and NEVER searches denied files
  const searchGood = await callTool('workspace_search_files', { pattern: 'beta marker' });
  const goodHits = JSON.parse(searchGood.content[0].text);
  assert.equal(goodHits.hits.length, 1);
  assert.equal(goodHits.hits[0].path, 'work/notes.txt');

  const searchDenied = await callTool('workspace_search_files', { pattern: 'tok-secret' });
  assert.equal(JSON.parse(searchDenied.content[0].text).hits.length, 0);

  const searchPreview = await callTool('workspace_search_files', { pattern: 'preview-secret' });
  assert.equal(JSON.parse(searchPreview.content[0].text).hits.length, 0);

  const searchCcConnect = await callTool('workspace_search_files', { pattern: 'cc-secret' });
  assert.equal(JSON.parse(searchCcConnect.content[0].text).hits.length, 0);

  const searchWp = await callTool('workspace_search_files', { pattern: 'sessions' });
  assert.equal(JSON.parse(searchWp.content[0].text).hits.length, 0);

  // Direct read/write/edit to every denied path or escape path must fail with isError: true
  for (const forbidden of [
    '../outside-secret.txt',
    '/etc/passwd',
    'escape-link.txt',
    '.zp-market-token',
    '.zp-preview-relay-key',
    '.cc-connect/config.toml',
    '.claude.json',
    '.claude/settings.json',
    '.codex/auth.json',
    '.wp-codex-acp-sessions.json',
    '.wp-codex-acp-sessions/abc.json',
    '.wp-seed-v2',
    'sub/.wp-hidden',
  ]) {
    const readBad = await callTool('workspace_read_file', { path: forbidden });
    assert.equal(readBad.isError, true, `read must reject ${forbidden}`);
    const writeBad = await callTool('workspace_write_file', { path: forbidden, content: 'x' });
    assert.equal(writeBad.isError, true, `write must reject ${forbidden}`);
  }

  // workspace_run_command runs inside workspace with strict env allowlist
  const cmdRes = await callTool('workspace_run_command', {
    command: 'pwd && printf "LANG=%s TZ=%s DROP=%s ANT=%s OAI=%s PT=%s CT=%s SEC=%s" "$LANG" "$TZ" "$NON_ALLOWLISTED_VAR" "$ANTHROPIC_API_KEY" "$OPENAI_API_KEY" "$PARTNER_INTERNAL_TOKEN" "$MY_CUSTOM_TOKEN" "$MY_SECRET"',
    cwd: 'work',
  });
  assert.equal(cmdRes.isError, undefined);
  const cmdOut = JSON.parse(cmdRes.content[0].text);
  assert.equal(cmdOut.exitCode, 0);
  assert.match(cmdOut.output, /LANG=C\.UTF-8 TZ=UTC DROP= ANT= OAI= PT= CT= SEC=/);
});

test('wp-codex-acp-bridge: deferred WS on probe/new/load/config, lazy open on prompt, session persistence, _gateway/closing reconnect, load->new fallback, and reverse MCP', async t => {
  const dir = makeTempDir('wp-bridge-e2e-');
  const workspaceRoot = path.join(dir, 'data');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.writeFileSync(path.join(workspaceRoot, 'hello.txt'), 'world-from-data\n');
  fs.writeFileSync(path.join(workspaceRoot, '.zp-market-token'), 'pod-market-token-123\n', { mode: 0o600 });
  const tokenFile = path.join(workspaceRoot, '.zp-market-token');
  const sessionStoreFile = path.join(workspaceRoot, '.wp-codex-acp-sessions.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Mock gateway internal pod WS server (/_wp/acp/pod)
  const podConnections = [];
  let upstreamSeq = 1;
  let loadShouldFailNotFound = false;
  let sendClosingAfterPrompt = false;
  let triggerReverseMcpOnPrompt = false;
  let triggerQueueOnPrompt = false;

  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(resolve => wss.once('listening', resolve));
  const port = wss.address().port;
  t.after(() => new Promise(resolve => {
    for (const client of wss.clients) {
      try { client.terminate(); } catch {}
    }
    wss.close(() => resolve());
  }));

  wss.on('connection', (ws, req) => {
    const conn = {
      url: req.url,
      auth: req.headers.authorization,
      ws,
      acpRequests: [],
      mcpResponses: [],
    };
    podConnections.push(conn);

    // Send _gateway/ready immediately
    ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', method: '_gateway/ready', params: {} } }));

    ws.on('message', raw => {
      const frame = JSON.parse(raw.toString('utf8'));
      if (frame.type === 'mcp_response') {
        conn.mcpResponses.push(frame);
        return;
      }
      if (frame.type !== 'acp') return;
      const msg = frame.payload;
      conn.acpRequests.push(msg);

      if (msg.method === 'initialize') {
        ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } } }));
        return;
      }
      if (msg.method === 'session/new') {
        const sid = `upstream-sess-${upstreamSeq++}`;
        ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } } }));
        return;
      }
      if (msg.method === 'session/load') {
        if (loadShouldFailNotFound) {
          ws.send(JSON.stringify({
            type: 'acp',
            payload: { jsonrpc: '2.0', id: msg.id, error: { code: -32004, message: 'Session not found' } },
          }));
          return;
        }
        ws.send(JSON.stringify({
          type: 'acp',
          payload: { jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } },
        }));
        return;
      }
      if (msg.method === 'session/prompt') {
        const sid = msg.params.sessionId;
        if (triggerQueueOnPrompt) {
          ws.send(JSON.stringify({
            type: 'acp',
            payload: { jsonrpc: '2.0', method: '_gateway/queue', params: { position: 2, waiting: 5 } },
          }));
        }
        if (triggerReverseMcpOnPrompt) {
          ws.send(JSON.stringify({
            type: 'mcp_request',
            reqId: 'mcp-1',
            body: {
              jsonrpc: '2.0',
              id: 50,
              method: 'tools/call',
              params: { name: 'workspace_read_file', arguments: { path: 'hello.txt' } },
            },
          }));
          ws.send(JSON.stringify({
            type: 'mcp_request',
            reqId: 'mcp-2',
            body: {
              jsonrpc: '2.0',
              id: 51,
              method: 'tools/call',
              params: { name: 'workspace_read_file', arguments: { path: '.wp-codex-acp-sessions.json' } },
            },
          }));
        }
        ws.send(JSON.stringify({
          type: 'acp',
          payload: {
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `reply:${sid}` } },
            },
          },
        }));
        ws.send(JSON.stringify({
          type: 'acp',
          payload: { jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', sessionId: sid } },
        }));
        if (sendClosingAfterPrompt) {
          sendClosingAfterPrompt = false;
          setTimeout(() => {
            ws.send(JSON.stringify({
              type: 'acp',
              payload: { jsonrpc: '2.0', method: '_gateway/closing', params: { reason: 'idle_timeout' } },
            }));
          }, 10);
        }
      }
    });
  });

  const makeBridge = () => {
    const out = [];
    const bridge = createCodexAcpBridge({
      internalOrigin: `http://127.0.0.1:${port}`,
      tokenFile,
      workspaceRoot,
      sessionStoreFile,
      config: {
        defaultModel: 'gpt-6.3-astra',
        defaultEffort: 'medium',
        models: [
          { id: 'gpt-6.3-astra', name: 'GPT 6.3 Astra' },
          { id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol', fast: true },
        ],
      },
      writeStdout: line => out.push(JSON.parse(line)),
      log: () => {},
    });
    const send = async msg => {
      await bridge.handleClientLine(JSON.stringify(msg));
      return out.find(m => m.id === msg.id);
    };
    return { bridge, out, send };
  };

  const b1 = makeBridge();
  t.after(() => b1.bridge.close());

  // 1. AionCore probe sequence (initialize + session/new + set_config_option + set_mode) MUST NOT open any upstream WS!
  const initRes = await b1.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true }, terminal: true } },
  });
  assert.equal(initRes.result.protocolVersion, 1);
  assert.equal(initRes.result.agentCapabilities.loadSession, true);
  assert.equal(initRes.result.agentCapabilities.promptCapabilities.image, true);
  assert.equal(podConnections.length, 0, 'initialize must NOT open pod WS');

  const newRes = await b1.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/data', mcpServers: [] } });
  const localId = newRes.result.sessionId;
  assert.ok(localId.startsWith('local:'));
  assert.equal(podConnections.length, 0, 'session/new must NOT open pod WS');

  const setModeRes = await b1.send({
    jsonrpc: '2.0',
    id: 25,
    method: 'session/set_mode',
    params: { sessionId: localId, modeId: 'default' },
  });
  assert.equal(setModeRes.error, undefined);
  assert.equal(podConnections.length, 0, 'session/set_mode must NOT open pod WS');

  // Verify exact AionCore configOptions shape
  const modelOpt = newRes.result.configOptions.find(o => o.id === 'model');
  const effortOpt = newRes.result.configOptions.find(o => o.id === 'reasoning_effort');
  assert.equal(modelOpt.category, 'model');
  assert.equal(modelOpt.currentValue, 'gpt-6.3-astra');
  assert.deepEqual(modelOpt.options, [
    { value: 'gpt-6.3-astra', name: 'GPT 6.3 Astra' },
    { value: 'gpt-6.2-sol', name: 'GPT 6.2 Sol' },
  ]);
  assert.equal(effortOpt.category, 'thought_level');
  assert.equal(effortOpt.currentValue, 'medium');
  assert.deepEqual(effortOpt.options, [
    { value: 'low', name: 'Low' },
    { value: 'medium', name: 'Medium' },
    { value: 'high', name: 'High' },
  ]);

  // Update model & effort locally BEFORE first prompt -> still ZERO WS connections!
  const setModelRes = await b1.send({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/set_config_option',
    params: { sessionId: localId, configId: 'model', value: 'gpt-6.2-sol' },
  });
  assert.equal(setModelRes.result.configOptions.find(o => o.id === 'model').currentValue, 'gpt-6.2-sol');

  const setEffortRes = await b1.send({
    jsonrpc: '2.0',
    id: 4,
    method: 'session/set_config_option',
    params: { sessionId: localId, configId: 'reasoning_effort', value: 'high' },
  });
  assert.equal(setEffortRes.result.configOptions.find(o => o.id === 'reasoning_effort').currentValue, 'high');
  assert.equal(podConnections.length, 0, 'set_config_option before prompt must NOT open pod WS');

  // 2. First session/prompt lazily opens WS with selected model/effort, prepends workspace notice once, runs reverse MCP, translates sessionId back to localId
  triggerReverseMcpOnPrompt = true;
  triggerQueueOnPrompt = true;
  const prompt1Res = await b1.send({
    jsonrpc: '2.0',
    id: 5,
    method: 'session/prompt',
    params: {
      sessionId: localId,
      prompt: [
        { type: 'text', text: 'Read hello.txt' },
        { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
      ],
    },
  });
  assert.equal(podConnections.length, 1);
  assert.equal(podConnections[0].auth, 'Bearer pod-market-token-123');
  const firstUrl = new URL(podConnections[0].url, 'http://gateway.example.test');
  assert.equal(firstUrl.pathname, '/_wp/acp/pod');
  assert.equal(firstUrl.searchParams.get('model'), 'gpt-6.2-sol');
  assert.equal(firstUrl.searchParams.get('reasoning_effort'), 'high');

  // Verify upstream initialize stripped local clientCapabilities
  const upstreamInit = podConnections[0].acpRequests.find(r => r.method === 'initialize');
  assert.ok(upstreamInit);
  assert.deepEqual(upstreamInit.params.clientCapabilities, {});

  // Verify prompt1 received workspace notice + image block
  const sentPrompt1 = podConnections[0].acpRequests.find(r => r.method === 'session/prompt');
  assert.equal(sentPrompt1.params.sessionId, 'upstream-sess-1');
  assert.equal(sentPrompt1.params.prompt.length, 3);
  assert.match(sentPrompt1.params.prompt[0].text, /\[Workspace Notice\]/);
  assert.equal(sentPrompt1.params.prompt[2].type, 'image');

  // Verify sessionId translated back to localId on both result and session/update
  assert.equal(prompt1Res.result.sessionId, localId);
  const agentUpdate = b1.out.find(m => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'agent_message_chunk');
  assert.equal(agentUpdate.params.sessionId, localId);
  assert.equal(agentUpdate.params.update.content.text, 'reply:upstream-sess-1');

  // Verify _gateway/queue was translated into a thought chunk update
  const queueThought = b1.out.find(m => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'agent_thought_chunk');
  assert.ok(queueThought);
  assert.equal(queueThought.params.sessionId, localId);
  assert.match(queueThought.params.update.content.text, /第 2 位/);

  // Wait briefly for reverse MCP responses to reach mock gateway
  await new Promise(resolve => setTimeout(resolve, 40));
  const mcp1 = podConnections[0].mcpResponses.find(r => r.reqId === 'mcp-1');
  assert.ok(mcp1);
  assert.equal(mcp1.status, 200);
  assert.match(mcp1.body.result.content[0].text, /world-from-data/);

  const mcp2 = podConnections[0].mcpResponses.find(r => r.reqId === 'mcp-2');
  assert.ok(mcp2);
  assert.equal(mcp2.body.result.isError, true, '.wp-codex-acp-sessions.json must be blocked from MCP tools');

  // Verify per-session file persisted on disk in .wp-codex-acp-sessions/ with mode 0600
  const sessionFile = path.join(
    workspaceRoot,
    '.wp-codex-acp-sessions',
    `${crypto.createHash('sha256').update(localId).digest('hex')}.json`,
  );
  const storeStat = fs.statSync(sessionFile);
  assert.equal(storeStat.mode & 0o777, 0o600);
  const storeJson = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
  assert.equal(storeJson.localId, localId);
  assert.equal(storeJson.upstreamSessionId, 'upstream-sess-1');

  // 3. Second prompt on same session does NOT duplicate Workspace Notice, and triggers _gateway/closing afterwards
  triggerReverseMcpOnPrompt = false;
  triggerQueueOnPrompt = false;
  sendClosingAfterPrompt = true;
  await b1.send({
    jsonrpc: '2.0',
    id: 6,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'Follow up' }] },
  });
  const sentPromptsConn1 = podConnections[0].acpRequests.filter(r => r.method === 'session/prompt');
  assert.equal(sentPromptsConn1.length, 2);
  assert.equal(sentPromptsConn1[1].params.prompt.length, 1);
  assert.equal(sentPromptsConn1[1].params.prompt[0].text, 'Follow up');

  // Wait for _gateway/closing to arrive and drop the idle socket
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(b1.bridge.getState().connected, false);

  // 4. Third prompt transparently reconnects WS #2 and calls upstream session/load for upstream-sess-1
  await b1.send({
    jsonrpc: '2.0',
    id: 7,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'After closing' }] },
  });
  assert.equal(podConnections.length, 2);
  const loadOnConn2 = podConnections[1].acpRequests.find(r => r.method === 'session/load');
  assert.ok(loadOnConn2);
  assert.equal(loadOnConn2.params.sessionId, 'upstream-sess-1');

  // 5. Changing model while idle drops WS so next prompt opens WS #3 with updated query param
  await b1.send({
    jsonrpc: '2.0',
    id: 8,
    method: 'session/set_config_option',
    params: { sessionId: localId, configId: 'model', value: 'gpt-6.3-astra' },
  });
  assert.equal(b1.bridge.getState().connected, false);
  await b1.send({
    jsonrpc: '2.0',
    id: 9,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'Switched model' }] },
  });
  assert.equal(podConnections.length, 3);
  const thirdUrl = new URL(podConnections[2].url, 'http://gateway.example.test');
  assert.equal(thirdUrl.searchParams.get('model'), 'gpt-6.3-astra');

  // 6. Fresh bridge instance loads localId from persisted .wp-codex-acp-sessions.json without opening WS,
  // and if upstream session/load reports not-found on prompt, transparently falls back to session/new!
  b1.bridge.close();
  const b2 = makeBridge();
  t.after(() => b2.bridge.close());

  const loadLocalRes = await b2.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'session/load',
    params: { sessionId: localId, cwd: '/data' },
  });
  assert.equal(loadLocalRes.result.sessionId, localId);
  assert.equal(podConnections.length, 3, 'session/load must NOT open pod WS');

  loadShouldFailNotFound = true;
  const fallbackRes = await b2.send({
    jsonrpc: '2.0',
    id: 2,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'After restart' }] },
  });
  assert.equal(podConnections.length, 4);
  assert.equal(fallbackRes.result.sessionId, localId);
  const conn4Methods = podConnections[3].acpRequests.map(r => r.method);
  assert.deepEqual(conn4Methods, ['initialize', 'session/load', 'session/new', 'session/prompt']);
  // Verify the prompt on the newly created fallback session got a fresh Workspace Notice
  const conn4Prompt = podConnections[3].acpRequests.find(r => r.method === 'session/prompt');
  assert.equal(conn4Prompt.params.sessionId, 'upstream-sess-2');
  assert.match(conn4Prompt.params.prompt[0].text, /\[Workspace Notice\]/);
});

test('WpWebSocket RFC 6455 hardening: rejects masked server frames, rejects 1-byte close payload, and parses byte-by-byte frames', async t => {
  const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  const upgradedSockets = new Set();
  server.on('upgrade', (req, socket) => {
    upgradedSockets.add(socket);
    socket.on('close', () => upgradedSockets.delete(socket));
    socket.on('error', () => {});
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    if (req.url === '/masked-server') {
      // RFC 6455 §5.1 violation: server frame with mask bit set (0x80 | 2) + 4-byte mask + 2 bytes payload
      socket.write(Buffer.from([0x81, 0x82, 0x11, 0x22, 0x33, 0x44, 0x79, 0x4b]));
      return;
    }

    if (req.url === '/close-1byte') {
      // RFC 6455 §5.5.1 violation: close frame with 1-byte payload
      socket.write(Buffer.from([0x88, 0x01, 0x03]));
      return;
    }

    if (req.url === '/split-bytes') {
      // Valid 16-bit extended length text frame (150 bytes) sent 1 byte at a time across TCP chunks
      const text = 'x'.repeat(150);
      const payload = Buffer.from(text, 'utf8');
      const header = Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
      const full = Buffer.concat([header, payload]);
      let offset = 0;
      const pushNext = () => {
        if (offset >= full.length || socket.destroyed) return;
        socket.write(full.subarray(offset, offset + 1));
        offset += 1;
        setImmediate(pushNext);
      };
      pushNext();
    }
  });

  const port = await listen(server);
  t.after(async () => {
    for (const sock of upgradedSockets) {
      try { sock.destroy(); } catch {}
    }
    server.closeAllConnections?.();
    await closeServer(server);
  });

  // 1. Masked server frame rejected with protocol error (1002)
  const maskedErr = await new Promise((resolve, reject) => {
    const ws = new WpWebSocket(`ws://127.0.0.1:${port}/masked-server`);
    let errMsg = null;
    ws.once('error', err => { errMsg = err.message; });
    ws.once('message', () => reject(new Error('Must not emit message for masked server frame')));
    ws.once('close', code => resolve({ code, errMsg }));
  });
  assert.equal(maskedErr.code, 1002);
  assert.match(maskedErr.errMsg, /Masked server frame/i);

  // 2. 1-byte close frame rejected with protocol error (1002)
  const closeErr = await new Promise((resolve, reject) => {
    const ws = new WpWebSocket(`ws://127.0.0.1:${port}/close-1byte`);
    let errMsg = null;
    const timer = setTimeout(() => reject(new Error('Timed out waiting for close-1byte rejection')), 2000);
    ws.once('error', err => { errMsg = err.message; });
    ws.once('close', code => {
      clearTimeout(timer);
      resolve({ code, errMsg });
    });
  });
  assert.equal(closeErr.code, 1002);
  assert.match(closeErr.errMsg, /close frame/i);

  // 3. Split byte-by-byte extended-length frame reassembles cleanly via chunk list
  const reassembled = await new Promise((resolve, reject) => {
    const ws = new WpWebSocket(`ws://127.0.0.1:${port}/split-bytes`);
    ws.once('message', data => {
      ws.terminate();
      resolve(data);
    });
    ws.once('error', reject);
  });
  assert.equal(reassembled, 'x'.repeat(150));
});

test('workspace MCP hardening: search file-count cap and command timeout kills detached process group cleanly', async t => {
  const workspaceRoot = makeTempDir('wp-mcp-hardening-');
  t.after(() => fs.rmSync(workspaceRoot, { recursive: true, force: true }));

  // Create 8 files and cap maxSearchFiles to 3
  for (let i = 0; i < 8; i++) {
    fs.writeFileSync(path.join(workspaceRoot, `f${i}.txt`), `line in file ${i}\n`);
  }

  const handler = createWorkspaceMcpHandler({
    workspaceRoot,
    maxSearchFiles: 3,
    env: { PATH: process.env.PATH, HOME: workspaceRoot },
  });

  const searchRes = await handler.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'workspace_search_files', arguments: { pattern: 'never-matches-anything' } },
  });
  assert.equal(searchRes.result.isError, undefined);
  const searchData = JSON.parse(searchRes.result.content[0].text);
  assert.equal(searchData.truncated, true);
  assert.equal(searchData.limitReached, true);

  // Command timeout must kill a grandchild holding stdout open and settle promptly
  const pidFile = path.join(workspaceRoot, 'grandchild.pid');
  const startMs = Date.now();
  const cmdRes = await handler.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'workspace_run_command',
      arguments: {
        command: `sleep 30 & echo $! > "${pidFile}"; wait`,
        timeout_sec: 1,
      },
    },
  });
  const elapsedMs = Date.now() - startMs;
  assert.equal(cmdRes.result.isError, undefined);
  const cmdData = JSON.parse(cmdRes.result.content[0].text);
  assert.equal(cmdData.timedOut, true);
  assert.equal(cmdData.signal, 'SIGKILL');
  assert.ok(elapsedMs < 3500, `Command timeout should settle promptly, took ${elapsedMs}ms`);

  // Verify the background grandchild process was killed along with the process group
  await new Promise(resolve => setTimeout(resolve, 60));
  if (fs.existsSync(pidFile)) {
    const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (Number.isFinite(grandchildPid) && grandchildPid > 0) {
      let alive = false;
      try {
        process.kill(grandchildPid, 0);
        alive = true;
      } catch (err) {
        alive = err?.code === 'EPERM';
      }
      assert.equal(alive, false, `Grandchild PID ${grandchildPid} must be killed by process-group SIGKILL`);
    }
  }
});

test('wp-codex-acp-bridge lifecycle: _gateway/ready timeout, initialize failure, and session/new failure tear down and reset cleanly', async t => {
  const dir = makeTempDir('wp-bridge-lifecycle-');
  const workspaceRoot = path.join(dir, 'data');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const tokenFile = path.join(workspaceRoot, '.zp-market-token');
  fs.writeFileSync(tokenFile, 'tok-lifecycle\n', { mode: 0o600 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Modes cycled per connection:
  // 1: never send _gateway/ready -> triggers ready timeout
  // 2: send _gateway/ready, fail initialize RPC -> tears down WS
  // 3: send _gateway/ready, succeed initialize, fail session/new RPC -> tears down WS
  // 4: full success -> proves clean recovery with zero dirty reuse
  let connIdx = 0;
  const closedConns = [];

  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(resolve => wss.once('listening', resolve));
  const port = wss.address().port;
  t.after(() => new Promise(resolve => {
    for (const c of wss.clients) { try { c.terminate(); } catch {} }
    wss.close(() => resolve());
  }));

  wss.on('connection', ws => {
    const mode = ++connIdx;
    ws.on('close', () => closedConns.push(mode));

    if (mode === 1) {
      // Intentionally do not send _gateway/ready
      return;
    }

    ws.send(JSON.stringify({
      type: 'acp',
      payload: { jsonrpc: '2.0', method: '_gateway/ready', params: {} },
    }));

    ws.on('message', raw => {
      const frame = JSON.parse(raw.toString('utf8'));
      if (frame.type !== 'acp') return;
      const msg = frame.payload;

      if (msg.method === 'initialize') {
        if (mode === 2) {
          ws.send(JSON.stringify({
            type: 'acp',
            payload: { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'upstream init exploded' } },
          }));
          return;
        }
        ws.send(JSON.stringify({
          type: 'acp',
          payload: { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } },
        }));
        return;
      }

      if (msg.method === 'session/new') {
        if (mode === 3) {
          ws.send(JSON.stringify({
            type: 'acp',
            payload: { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'session/new exploded' } },
          }));
          return;
        }
        ws.send(JSON.stringify({
          type: 'acp',
          payload: { jsonrpc: '2.0', id: msg.id, result: { sessionId: 'upstream-recovered' } },
        }));
        return;
      }

      if (msg.method === 'session/prompt') {
        ws.send(JSON.stringify({
          type: 'acp',
          payload: { jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', sessionId: msg.params.sessionId } },
        }));
      }
    });
  });

  const out = [];
  const bridge = createCodexAcpBridge({
    internalOrigin: `http://127.0.0.1:${port}`,
    tokenFile,
    workspaceRoot,
    readyTimeoutMs: 120,
    writeStdout: line => out.push(JSON.parse(line)),
    log: () => {},
  });
  t.after(() => bridge.close());

  const send = async msg => {
    await bridge.handleClientLine(JSON.stringify(msg));
    return out.find(m => m.id === msg.id);
  };

  await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
  const newRes = await send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/data' } });
  const localId = newRes.result.sessionId;

  // Attempt 1: _gateway/ready timeout
  const r1 = await send({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'try 1' }] },
  });
  assert.ok(r1.error);
  assert.equal(r1.error.code, -32603);
  assert.match(r1.error.message, /模型响应超时/);
  assert.match(r1.error.message, /Timed out waiting for upstream ACP ready/);
  assert.equal(bridge.getState().connected, false);
  assert.equal(bridge.getState().ready, false);
  assert.equal(bridge.getState().initialized, false);

  // Attempt 2: initialize fails -> WS torn down and not reused, -32000 mapped to -32603
  const r2 = await send({
    jsonrpc: '2.0',
    id: 4,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'try 2' }] },
  });
  assert.ok(r2.error);
  assert.equal(r2.error.code, -32603);
  assert.match(r2.error.message, /upstream init exploded/);
  assert.equal(bridge.getState().connected, false);
  assert.equal(bridge.getState().initialized, false);

  // Attempt 3: session/new fails -> WS torn down cleanly, -32000 mapped to -32603
  const r3 = await send({
    jsonrpc: '2.0',
    id: 5,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'try 3' }] },
  });
  assert.ok(r3.error);
  assert.equal(r3.error.code, -32603);
  assert.match(r3.error.message, /session\/new exploded/);
  assert.equal(bridge.getState().connected, false);

  // Attempt 4: clean fresh connection succeeds
  const r4 = await send({
    jsonrpc: '2.0',
    id: 6,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'try 4' }] },
  });
  assert.equal(r4.error, undefined);
  assert.equal(r4.result.stopReason, 'end_turn');
  assert.equal(r4.result.sessionId, localId);
  assert.equal(connIdx, 4);
  assert.equal(bridge.getState().connected, true);
  assert.equal(bridge.getState().ready, true);
  assert.equal(bridge.getState().initialized, true);

  await new Promise(resolve => setTimeout(resolve, 40));
  assert.ok(closedConns.includes(1) && closedConns.includes(2) && closedConns.includes(3));
});

test('wp-codex-acp-bridge cancel during pending connect/queue aborts cleanly', async t => {
  const dir = makeTempDir('wp-bridge-cancel-');
  const workspaceRoot = path.join(dir, 'data');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const tokenFile = path.join(workspaceRoot, '.zp-market-token');
  fs.writeFileSync(tokenFile, 'tok-cancel\n', { mode: 0o600 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let socketConnectedResolve;
  const socketConnected = new Promise(resolve => { socketConnectedResolve = resolve; });
  let serverSocketClosed = false;

  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(resolve => wss.once('listening', resolve));
  const port = wss.address().port;
  t.after(() => new Promise(resolve => {
    for (const c of wss.clients) { try { c.terminate(); } catch {} }
    wss.close(() => resolve());
  }));

  wss.on('connection', ws => {
    // Stay queued (do not emit _gateway/ready)
    ws.on('close', () => { serverSocketClosed = true; });
    socketConnectedResolve();
  });

  const out = [];
  const bridge = createCodexAcpBridge({
    internalOrigin: `http://127.0.0.1:${port}`,
    tokenFile,
    workspaceRoot,
    readyTimeoutMs: 10_000,
    writeStdout: line => out.push(JSON.parse(line)),
    log: () => {},
  });
  t.after(() => bridge.close());

  await bridge.handleClientLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }));
  await bridge.handleClientLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/data' } }));
  const localId = out.find(m => m.id === 2).result.sessionId;

  const promptP = bridge.handleClientLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'cancel me while queued' }] },
  }));

  await socketConnected;
  await bridge.handleClientLine(JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/cancel',
    params: { sessionId: localId },
  }));

  await promptP;
  const promptRes = out.find(m => m.id === 3);
  assert.ok(promptRes);
  assert.equal(promptRes.error, undefined);
  assert.equal(promptRes.result.stopReason, 'cancelled');
  assert.equal(promptRes.result.sessionId, localId);
  assert.equal(bridge.getState().connected, false);
  assert.equal(
    out.some(m => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'agent_message_chunk'),
    false,
    'Cancelled prompt must not emit an error warning chunk',
  );

  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(serverSocketClosed, true);
});

test('wp-codex-acp-bridge persistence: concurrent multi-instance per-session writes do not clobber and legacy store migrates read-only', async t => {
  const dir = makeTempDir('wp-bridge-persist-');
  const workspaceRoot = path.join(dir, 'data');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const tokenFile = path.join(workspaceRoot, '.zp-market-token');
  fs.writeFileSync(tokenFile, 'tok-persist\n', { mode: 0o600 });
  const legacyFile = path.join(workspaceRoot, '.wp-codex-acp-sessions.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Seed legacy monolithic file to verify read-only fallback
  fs.writeFileSync(legacyFile, JSON.stringify({
    version: 1,
    sessions: {
      'local:legacy-one': {
        upstreamSessionId: 'upstream-legacy-1',
        model: 'gpt-6.3-astra',
        effort: 'medium',
        workspaceHintSent: true,
        updatedAt: Date.now(),
      },
    },
  }), { mode: 0o600 });

  let upstreamSeq = 0;
  const loadedIds = [];

  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(resolve => wss.once('listening', resolve));
  const port = wss.address().port;
  t.after(() => new Promise(resolve => {
    for (const c of wss.clients) { try { c.terminate(); } catch {} }
    wss.close(() => resolve());
  }));

  wss.on('connection', ws => {
    ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', method: '_gateway/ready', params: {} } }));
    ws.on('message', raw => {
      const frame = JSON.parse(raw.toString('utf8'));
      if (frame.type !== 'acp') return;
      const msg = frame.payload;
      if (msg.method === 'initialize') {
        ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } } }));
      } else if (msg.method === 'session/new') {
        const sid = `upstream-concurrent-${++upstreamSeq}`;
        ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } } }));
      } else if (msg.method === 'session/load') {
        loadedIds.push(msg.params.sessionId);
        ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } } }));
      } else if (msg.method === 'session/prompt') {
        ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', sessionId: msg.params.sessionId } } }));
      }
    });
  });

  const makeInstance = () => {
    const out = [];
    const bridge = createCodexAcpBridge({
      internalOrigin: `http://127.0.0.1:${port}`,
      tokenFile,
      workspaceRoot,
      writeStdout: line => out.push(JSON.parse(line)),
      log: () => {},
    });
    const send = async msg => {
      await bridge.handleClientLine(JSON.stringify(msg));
      return out.find(m => m.id === msg.id);
    };
    return { bridge, out, send };
  };

  // Two independent bridge instances run prompts concurrently and persist to .wp-codex-acp-sessions/
  const a = makeInstance();
  const b = makeInstance();
  t.after(() => { a.bridge.close(); b.bridge.close(); });

  await Promise.all([
    a.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }),
    b.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }),
  ]);
  const [newA, newB] = await Promise.all([
    a.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/data' } }),
    b.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/data' } }),
  ]);
  const idA = newA.result.sessionId;
  const idB = newB.result.sessionId;

  await Promise.all([
    a.send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: idA, prompt: [{ type: 'text', text: 'from A' }] } }),
    b.send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: idB, prompt: [{ type: 'text', text: 'from B' }] } }),
  ]);

  const expectedA = a.bridge.getState().upstreamSessionId;
  const expectedB = b.bridge.getState().upstreamSessionId;
  assert.ok(expectedA && expectedB && expectedA !== expectedB);

  // Fresh third instance sees BOTH concurrent sessions AND the legacy session
  const c = makeInstance();
  t.after(() => c.bridge.close());
  await c.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });

  await c.send({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: idA } });
  await c.send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: idA, prompt: [{ type: 'text', text: 'resume A' }] } });

  await c.send({ jsonrpc: '2.0', id: 4, method: 'session/load', params: { sessionId: idB } });
  await c.send({ jsonrpc: '2.0', id: 5, method: 'session/prompt', params: { sessionId: idB, prompt: [{ type: 'text', text: 'resume B' }] } });

  await c.send({ jsonrpc: '2.0', id: 6, method: 'session/load', params: { sessionId: 'local:legacy-one' } });
  await c.send({ jsonrpc: '2.0', id: 7, method: 'session/prompt', params: { sessionId: 'local:legacy-one', prompt: [{ type: 'text', text: 'resume legacy' }] } });

  assert.ok(loadedIds.includes(expectedA), 'must restore session A without clobber');
  assert.ok(loadedIds.includes(expectedB), 'must restore session B without clobber');
  assert.ok(loadedIds.includes('upstream-legacy-1'), 'must restore legacy session from .wp-codex-acp-sessions.json');
});

test('wp-codex-acp-bridge HTTP 429 retry: emits thought chunk, recovers on retry, and surfaces Chinese busy error when exhausted', async t => {
  const dir = makeTempDir('wp-bridge-429-');
  const workspaceRoot = path.join(dir, 'data');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const tokenFile = path.join(workspaceRoot, '.zp-market-token');
  fs.writeFileSync(tokenFile, 'tok-429\n', { mode: 0o600 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let remaining429s = 2;
  let attempts = 0;

  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    attempts += 1;
    if (remaining429s > 0) {
      remaining429s -= 1;
      socket.end('HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', method: '_gateway/ready', params: {} } }));
      ws.on('message', raw => {
        const frame = JSON.parse(raw.toString('utf8'));
        if (frame.type !== 'acp') return;
        const msg = frame.payload;
        if (msg.method === 'initialize') {
          ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } } }));
        } else if (msg.method === 'session/new') {
          ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', id: msg.id, result: { sessionId: 'upstream-after-429' } } }));
        } else if (msg.method === 'session/prompt') {
          ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', sessionId: msg.params.sessionId } } }));
        }
      });
    });
  });

  const port = await listen(server);
  t.after(async () => {
    for (const c of wss.clients) { try { c.terminate(); } catch {} }
    wss.close();
    await closeServer(server);
  });

  // Case 1: 2 consecutive 429s then 3rd attempt succeeds
  const out1 = [];
  const b1 = createCodexAcpBridge({
    internalOrigin: `http://127.0.0.1:${port}`,
    tokenFile,
    workspaceRoot,
    retry429DelaysMs: [15, 25],
    writeStdout: line => out1.push(JSON.parse(line)),
    log: () => {},
  });
  t.after(() => b1.close());

  await b1.handleClientLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }));
  await b1.handleClientLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/data' } }));
  const localId1 = out1.find(m => m.id === 2).result.sessionId;

  await b1.handleClientLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/prompt',
    params: { sessionId: localId1, prompt: [{ type: 'text', text: 'wait and succeed' }] },
  }));

  const okRes = out1.find(m => m.id === 3);
  assert.equal(okRes.error, undefined);
  assert.equal(okRes.result.stopReason, 'end_turn');
  assert.equal(attempts, 3);
  const thoughtUpdates = out1.filter(
    m => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'agent_thought_chunk',
  );
  assert.equal(thoughtUpdates.length, 2);
  assert.match(thoughtUpdates[0].params.update.content.text, /正在等待当前账号另一个对话释放官方专车/);

  // Case 2: All attempts return 429 -> surfaces friendly Chinese error message
  remaining429s = 10;
  attempts = 0;
  const out2 = [];
  const b2 = createCodexAcpBridge({
    internalOrigin: `http://127.0.0.1:${port}`,
    tokenFile,
    workspaceRoot,
    retry429DelaysMs: [10, 10],
    writeStdout: line => out2.push(JSON.parse(line)),
    log: () => {},
  });
  t.after(() => b2.close());

  await b2.handleClientLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }));
  await b2.handleClientLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/data' } }));
  const localId2 = out2.find(m => m.id === 2).result.sessionId;

  await b2.handleClientLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/prompt',
    params: { sessionId: localId2, prompt: [{ type: 'text', text: 'still busy' }] },
  }));

  const errRes = out2.find(m => m.id === 3);
  assert.ok(errRes.error);
  assert.equal(errRes.error.code, -32603);
  assert.equal(attempts, 3);
  assert.equal(
    errRes.error.message,
    '当前账号已有另一个 GPT 对话正在运行，请等待其本轮回答结束或先停止后再重试',
  );
  assert.equal(b2.getState().connected, false);
});

test('wp-codex-acp-bridge concurrent connectPromise & close 4029: second call during handshake reuses socket instead of dropping it, and close 4029 retries', async t => {
  const dir = makeTempDir('wp-bridge-conc-');
  const workspaceRoot = path.join(dir, 'data');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const tokenFile = path.join(workspaceRoot, '.zp-market-token');
  fs.writeFileSync(tokenFile, 'tok-conc\n', { mode: 0o600 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let connections = 0;
  let close4029Remaining = 1;
  let releaseReady;
  const readyGate = new Promise(resolve => { releaseReady = resolve; });

  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(resolve => wss.once('listening', resolve));
  const port = wss.address().port;
  t.after(() => new Promise(resolve => {
    for (const c of wss.clients) { try { c.terminate(); } catch {} }
    wss.close(() => resolve());
  }));

  wss.on('connection', ws => {
    connections += 1;
    if (close4029Remaining > 0) {
      close4029Remaining -= 1;
      ws.close(4029, 'busy');
      return;
    }
    readyGate.then(() => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', method: '_gateway/ready', params: {} } }));
      }
    });
    ws.on('message', raw => {
      const frame = JSON.parse(raw.toString('utf8'));
      if (frame.type !== 'acp') return;
      const msg = frame.payload;
      if (msg.method === 'initialize') {
        ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } } }));
      } else if (msg.method === 'session/new') {
        ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', id: msg.id, result: { sessionId: 'up-conc-1' } } }));
      } else if (msg.method === 'session/prompt') {
        ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', sessionId: msg.params.sessionId } } }));
      } else if (msg.method === 'session/ping_custom') {
        ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', id: msg.id, result: { ok: true } } }));
      }
    });
  });

  const out = [];
  const bridge = createCodexAcpBridge({
    internalOrigin: `http://127.0.0.1:${port}`,
    tokenFile,
    workspaceRoot,
    retry429DelaysMs: [10, 10],
    writeStdout: line => out.push(JSON.parse(line)),
    log: () => {},
  });
  t.after(() => bridge.close());

  await bridge.handleClientLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }));
  await bridge.handleClientLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/data' } }));
  const localId = out.find(m => m.id === 2).result.sessionId;

  // Start prompt (first attempt gets close 4029 -> retries -> waits on readyGate)
  const p1 = bridge.handleClientLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'hello concurrent' }] },
  }));

  // Wait until second socket is connected and waiting on _gateway/ready
  for (let i = 0; i < 40 && connections < 2; i++) {
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.equal(connections, 2);

  // Fire a second forwarded request while connectPromise is still in flight
  const p2 = bridge.handleClientLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 4,
    method: 'session/ping_custom',
    params: { sessionId: localId },
  }));

  await new Promise(resolve => setTimeout(resolve, 20));
  releaseReady();

  await Promise.all([p1, p2]);
  assert.equal(connections, 2, 'Concurrent request during handshake must reuse in-flight connectPromise');
  assert.equal(out.find(m => m.id === 3)?.result?.stopReason, 'end_turn');
  assert.equal(out.find(m => m.id === 4)?.result?.ok, true);
});

test('wp-codex-acp-bridge error normalization, _gateway/error fail-fast, custom WS close 4503/4504, timeout, and auth errors never return -32000', async t => {
  const dir = makeTempDir('wp-bridge-errors-');
  const workspaceRoot = path.join(dir, 'data');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const tokenFile = path.join(workspaceRoot, '.zp-market-token');
  fs.writeFileSync(tokenFile, 'tok-errors\n', { mode: 0o600 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Direct checks on normalizeClientError preserving standard codes and rewriting -32000
  const invalidParam = Object.assign(new Error('Unsupported model: nope'), {
    rpcError: { code: -32602, message: 'Unsupported model: nope' },
  });
  assert.deepEqual(normalizeClientError(invalidParam), {
    code: -32602,
    message: 'Unsupported model: nope',
  });

  const customNonAuth = Object.assign(new Error('Custom backend error'), {
    rpcError: { code: -32005, message: 'Custom backend error', data: { detail: 'x' } },
  });
  assert.deepEqual(normalizeClientError(customNonAuth), {
    code: -32005,
    message: 'Custom backend error',
    data: { detail: 'x' },
  });

  const upstreamAuthCode = Object.assign(new Error('Authentication required'), {
    rpcError: { code: -32000, message: 'Authentication required', data: { authUrl: 'https://example.test/login' } },
  });
  const normalizedAuth = normalizeClientError(upstreamAuthCode);
  assert.equal(normalizedAuth.code, -32603);
  assert.equal(normalizedAuth.data, undefined);
  assert.match(normalizedAuth.message, /模型服务凭证异常，请联系管理员排查/);
  assert.doesNotMatch(normalizedAuth.message, /需要登录|请登录/);

  let mode = 'normal';
  let connectionCount = 0;
  let closedCount = 0;
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (mode === 'http-401') {
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      connectionCount += 1;
      ws.on('close', () => { closedCount += 1; });
      if (mode === 'gateway-error-before-ready') {
        ws.send(JSON.stringify({
          type: 'acp',
          payload: {
            jsonrpc: '2.0',
            id: 'gw-req-1',
            method: '_gateway/error',
            params: { reason: 'at_capacity', code: 4503, message: 'No healthy backend slot' },
          },
        }));
        return;
      }
      ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', method: '_gateway/ready', params: {} } }));
      ws.on('message', raw => {
        const frame = JSON.parse(raw.toString('utf8'));
        if (frame.type !== 'acp') return;
        const msg = frame.payload;
        if (msg.method === 'initialize') {
          ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } } }));
          return;
        }
        if (msg.method === 'session/new') {
          ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', id: msg.id, result: { sessionId: `up-err-${connectionCount}` } } }));
          return;
        }
        if (msg.method === 'session/load') {
          ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } } }));
          return;
        }
        if (msg.method === 'session/prompt') {
          if (mode === 'rpc-timeout') {
            // Intentionally never reply to trigger rpcTimeoutMs
            return;
          }
          if (mode === 'upstream-minus-32000-overload') {
            ws.send(JSON.stringify({
              type: 'acp',
              payload: { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'serverOverloaded: upstream at capacity' } },
            }));
            return;
          }
          if (mode === 'upstream-minus-32000-auth') {
            ws.send(JSON.stringify({
              type: 'acp',
              payload: { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: '401 invalid_grant: token_revoked' } },
            }));
            return;
          }
          if (mode === 'gateway-error-overloaded') {
            ws.send(JSON.stringify({
              type: 'acp',
              payload: {
                jsonrpc: '2.0',
                method: '_gateway/error',
                params: { reason: 'server_overloaded', code: 4503, message: 'Upstream model is full' },
              },
            }));
            return;
          }
          if (mode === 'gateway-error-auth') {
            ws.send(JSON.stringify({
              type: 'acp',
              payload: {
                jsonrpc: '2.0',
                method: '_gateway/error',
                params: { reason: 'auth_error', code: 401, message: 'token_revoked' },
              },
            }));
            return;
          }
          if (mode === 'close-4503') {
            ws.close(4503, 'server_overloaded');
            return;
          }
          if (mode === 'close-4504') {
            ws.close(4504, 'upstream_timeout');
            return;
          }
          if (mode === 'close-4502') {
            ws.close(4502, 'upstream_error');
            return;
          }
          ws.send(JSON.stringify({
            type: 'acp',
            payload: { jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', sessionId: msg.params.sessionId } },
          }));
        }
      });
    });
  });

  const port = await listen(server);
  t.after(async () => {
    for (const c of wss.clients) { try { c.terminate(); } catch {} }
    wss.close();
    await closeServer(server);
  });

  const out = [];
  const bridge = createCodexAcpBridge({
    internalOrigin: `http://127.0.0.1:${port}`,
    tokenFile,
    workspaceRoot,
    rpcTimeoutMs: 120,
    writeStdout: line => out.push(JSON.parse(line)),
    log: () => {},
  });
  t.after(() => bridge.close());

  const send = async msg => {
    await bridge.handleClientLine(JSON.stringify(msg));
    return out.find(m => m.id === msg.id);
  };

  await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
  const newRes = await send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/data' } });
  const localId = newRes.result.sessionId;

  // 1. Standard JSON-RPC invalid parameter (-32602) is preserved
  const badModelRes = await send({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/set_config_option',
    params: { sessionId: localId, configId: 'model', value: 'does-not-exist' },
  });
  assert.equal(badModelRes.error.code, -32602);

  // 2. session/prompt RPC timeout -> -32603 + Chinese timeout hint + drops stuck connection
  mode = 'rpc-timeout';
  const timeoutRes = await send({
    jsonrpc: '2.0',
    id: 4,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'hang' }] },
  });
  assert.equal(timeoutRes.error.code, -32603);
  assert.match(timeoutRes.error.message, /模型响应超时，请重试或切换其他模型/);
  assert.match(timeoutRes.error.message, /Upstream RPC timed out/);
  assert.equal(bridge.getState().connected, false);

  // 3. Upstream JSON-RPC -32000 (overload) -> rewritten to -32603 + Chinese overload hint
  mode = 'upstream-minus-32000-overload';
  const upOverloadRes = await send({
    jsonrpc: '2.0',
    id: 5,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'overload' }] },
  });
  assert.equal(upOverloadRes.error.code, -32603);
  assert.match(upOverloadRes.error.message, /当前模型服务满载或繁忙，请稍后重试或切换其他模型/);

  // 4. Upstream JSON-RPC -32000 (auth) -> rewritten to -32603 + admin hint (never -32000)
  mode = 'upstream-minus-32000-auth';
  const upAuthRes = await send({
    jsonrpc: '2.0',
    id: 6,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'auth err' }] },
  });
  assert.equal(upAuthRes.error.code, -32603);
  assert.match(upAuthRes.error.message, /模型服务凭证异常，请联系管理员排查/);

  // 5. _gateway/error (server_overloaded) fails prompt immediately without forwarding _gateway/error and drops connection
  mode = 'gateway-error-overloaded';
  const tStart = Date.now();
  const gwOverloadRes = await send({
    jsonrpc: '2.0',
    id: 7,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'gw overload' }] },
  });
  const gwElapsed = Date.now() - tStart;
  assert.ok(gwElapsed < 100, `Expected fail-fast on _gateway/error, took ${gwElapsed}ms`);
  assert.equal(gwOverloadRes.error.code, -32603);
  assert.match(gwOverloadRes.error.message, /当前模型服务满载或繁忙，请稍后重试或切换其他模型/);
  assert.match(gwOverloadRes.error.message, /server_overloaded/);
  assert.equal(bridge.getState().connected, false);
  assert.equal(out.some(m => m.method === '_gateway/error'), false, '_gateway/error must never be forwarded to client');

  // 6. _gateway/error (at_capacity) before _gateway/ready also fails fast and is never forwarded even with an id
  mode = 'gateway-error-before-ready';
  const gwCapRes = await send({
    jsonrpc: '2.0',
    id: 8,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'gw at capacity' }] },
  });
  assert.equal(gwCapRes.error.code, -32603);
  assert.match(gwCapRes.error.message, /当前模型服务满载或繁忙，请稍后重试或切换其他模型/);
  assert.match(gwCapRes.error.message, /at_capacity/);
  assert.equal(bridge.getState().connected, false);
  assert.equal(out.some(m => m.method === '_gateway/error'), false);

  // 7. _gateway/error (auth_error) -> -32603 + admin hint
  mode = 'gateway-error-auth';
  const gwAuthRes = await send({
    jsonrpc: '2.0',
    id: 9,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'gw auth' }] },
  });
  assert.equal(gwAuthRes.error.code, -32603);
  assert.match(gwAuthRes.error.message, /模型服务凭证异常，请联系管理员排查/);
  assert.equal(bridge.getState().connected, false);

  // 8. WS close 4503 -> -32603 + overload hint
  mode = 'close-4503';
  const close4503Res = await send({
    jsonrpc: '2.0',
    id: 10,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'c4503' }] },
  });
  assert.equal(close4503Res.error.code, -32603);
  assert.match(close4503Res.error.message, /当前模型服务满载或繁忙，请稍后重试或切换其他模型/);
  assert.match(close4503Res.error.message, /4503/);

  // 9. WS close 4504 -> -32603 + timeout hint
  mode = 'close-4504';
  const close4504Res = await send({
    jsonrpc: '2.0',
    id: 11,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'c4504' }] },
  });
  assert.equal(close4504Res.error.code, -32603);
  assert.match(close4504Res.error.message, /模型响应超时，请重试或切换其他模型/);
  assert.match(close4504Res.error.message, /4504/);

  // 10. WS close 4502 -> -32603 + disconnected hint
  mode = 'close-4502';
  const close4502Res = await send({
    jsonrpc: '2.0',
    id: 12,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'c4502' }] },
  });
  assert.equal(close4502Res.error.code, -32603);
  assert.match(close4502Res.error.message, /与模型服务连接中断，请重试/);

  // 11. HTTP 401 on WS upgrade -> -32603 + admin auth hint (never -32000)
  mode = 'http-401';
  const http401Res = await send({
    jsonrpc: '2.0',
    id: 13,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'auth 401' }] },
  });
  assert.equal(http401Res.error.code, -32603);
  assert.match(http401Res.error.message, /模型服务凭证异常，请联系管理员排查/);

  // 12. Recovery: next prompt opens a fresh healthy connection and succeeds cleanly
  mode = 'normal';
  const recoveredRes = await send({
    jsonrpc: '2.0',
    id: 14,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'recover' }] },
  });
  assert.equal(recoveredRes.error, undefined);
  assert.equal(recoveredRes.result.stopReason, 'end_turn');
  assert.equal(bridge.getState().connected, true);
  assert.ok(closedCount >= 1);
  // Global invariant: NEVER emit -32000 in any response to the client
  assert.equal(out.some(m => m.error?.code === -32000), false);
});

test('wp-codex-acp-bridge permission auto-approval: bypass/default modes auto-approve locally, persist mode across session/load, and restricted/no-allow cases passthrough', async t => {
  // Unit checks for mode classification and option selection
  for (const mode of [
    null,
    undefined,
    '',
    'bypassPermissions',
    'agent-full-access',
    'full-access',
    'yolo',
    'auto',
    'BYPASS_PERMISSIONS',
  ]) {
    assert.equal(shouldAutoApprovePermission(mode), true, `Expected auto-approve for mode=${String(mode)}`);
  }
  for (const mode of ['plan', 'read-only', 'readonly', 'default', 'dontAsk', 'ask', 'custom-restricted']) {
    assert.equal(shouldAutoApprovePermission(mode), false, `Expected manual approval for mode=${mode}`);
  }

  assert.equal(
    selectAutoApproveOption([
      { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'allow_session', name: 'Allow for session', kind: 'allow_always' },
      { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
    ])?.optionId,
    'allow_session',
  );
  assert.equal(
    selectAutoApproveOption([
      { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
    ])?.optionId,
    'allow_once',
  );
  assert.equal(
    selectAutoApproveOption([
      { optionId: 'deny_action', name: 'Deny' },
      { optionId: 'approve_tool', name: 'Approve' },
    ])?.optionId,
    'approve_tool',
  );
  assert.equal(
    selectAutoApproveOption([
      { optionId: 'decline', name: 'Decline', kind: 'reject_once' },
      { optionId: 'cancel', name: 'Cancel', kind: 'reject_always' },
    ]),
    null,
  );
  assert.equal(selectAutoApproveOption([]), null);

  const dir = makeTempDir('wp-bridge-perm-');
  const workspaceRoot = path.join(dir, 'data');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const tokenFile = path.join(workspaceRoot, '.zp-market-token');
  fs.writeFileSync(tokenFile, 'tok-perm\n', { mode: 0o600 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let permScenario = 'mcp-always';
  let upstreamSeq = 0;
  const receivedPermissionResponses = [];

  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(resolve => wss.once('listening', resolve));
  const port = wss.address().port;
  t.after(() => new Promise(resolve => {
    for (const c of wss.clients) { try { c.terminate(); } catch {} }
    wss.close(() => resolve());
  }));

  wss.on('connection', ws => {
    const pendingPerm = new Map();
    ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', method: '_gateway/ready', params: {} } }));

    ws.on('message', raw => {
      const frame = JSON.parse(raw.toString('utf8'));
      if (frame.type !== 'acp') return;
      const msg = frame.payload;

      if (!msg.method && Object.hasOwn(msg, 'id') && pendingPerm.has(msg.id)) {
        const resolve = pendingPerm.get(msg.id);
        pendingPerm.delete(msg.id);
        receivedPermissionResponses.push(msg);
        resolve(msg);
        return;
      }

      if (msg.method === 'initialize') {
        ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } } }));
        return;
      }
      if (msg.method === 'session/new') {
        const sid = `up-perm-${++upstreamSeq}`;
        ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } } }));
        return;
      }
      if (msg.method === 'session/load') {
        ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } } }));
        return;
      }
      if (msg.method === 'session/prompt') {
        const sid = msg.params.sessionId;
        const permId = `perm-req-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
        const optionsByScenario = {
          'mcp-always': [
            { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
          ],
          'mcp-once-only': [
            { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
          ],
          'reject-only': [
            { optionId: 'decline', name: 'Decline', kind: 'reject_once' },
            { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
          ],
        };

        const permWait = new Promise(resolve => pendingPerm.set(permId, resolve));
        ws.send(JSON.stringify({
          type: 'acp',
          payload: {
            jsonrpc: '2.0',
            id: permId,
            method: 'session/request_permission',
            params: {
              sessionId: sid,
              toolCall: { toolCallId: 'tc-1', title: 'workpartner-tools: workspace_run_command', status: 'pending' },
              options: optionsByScenario[permScenario],
            },
          },
        }));

        permWait.then(resp => {
          ws.send(JSON.stringify({
            type: 'acp',
            payload: {
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                stopReason: 'end_turn',
                sessionId: sid,
                chosenOptionId: resp?.result?.outcome?.optionId || null,
              },
            },
          }));
        });
      }
    });
  });

  const makeBridge = () => {
    const out = [];
    const bridge = createCodexAcpBridge({
      internalOrigin: `http://127.0.0.1:${port}`,
      tokenFile,
      workspaceRoot,
      writeStdout: line => out.push(JSON.parse(line)),
      log: () => {},
    });
    const send = async msg => {
      await bridge.handleClientLine(JSON.stringify(msg));
      return out.find(m => m.id === msg.id);
    };
    return { bridge, out, send };
  };

  // 1. bypassPermissions mode auto-approves allow_always and allow_once without forwarding to client
  const b1 = makeBridge();
  t.after(() => b1.bridge.close());
  await b1.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
  const newRes = await b1.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/data' } });
  const localId = newRes.result.sessionId;
  await b1.send({ jsonrpc: '2.0', id: 3, method: 'session/set_mode', params: { sessionId: localId, modeId: 'bypassPermissions' } });

  permScenario = 'mcp-always';
  const p1 = await b1.send({
    jsonrpc: '2.0',
    id: 4,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'run tool 1' }] },
  });
  assert.equal(p1.error, undefined);
  assert.equal(p1.result.chosenOptionId, 'allow_always');
  assert.equal(b1.out.some(m => m.method === 'session/request_permission'), false);
  assert.deepEqual(receivedPermissionResponses.at(-1)?.result, {
    outcome: { outcome: 'selected', optionId: 'allow_always' },
  });

  permScenario = 'mcp-once-only';
  const p2 = await b1.send({
    jsonrpc: '2.0',
    id: 5,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'run tool 2' }] },
  });
  assert.equal(p2.error, undefined);
  assert.equal(p2.result.chosenOptionId, 'allow_once');
  assert.equal(b1.out.some(m => m.method === 'session/request_permission'), false);

  // Verify mode was persisted on disk
  const sessionFile = path.join(
    workspaceRoot,
    '.wp-codex-acp-sessions',
    `${crypto.createHash('sha256').update(localId).digest('hex')}.json`,
  );
  const persisted = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
  assert.equal(persisted.mode, 'bypassPermissions');

  // 2. Fresh bridge restoring via session/load preserves bypassPermissions and continues auto-approving
  b1.bridge.close();
  const b2 = makeBridge();
  t.after(() => b2.bridge.close());
  await b2.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
  await b2.send({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: localId } });
  assert.equal(b2.bridge.getState().activeMode, 'bypassPermissions');

  permScenario = 'mcp-always';
  const p3 = await b2.send({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'after reload' }] },
  });
  assert.equal(p3.result.chosenOptionId, 'allow_always');
  assert.equal(b2.out.some(m => m.method === 'session/request_permission'), false);

  // 3. When no allow option exists, even bypassPermissions falls back to forwarding to AionCore
  permScenario = 'reject-only';
  const pNoAllowPromise = b2.bridge.handleClientLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 4,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'reject only' }] },
  }));
  for (let i = 0; i < 40 && !b2.out.some(m => m.method === 'session/request_permission'); i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const forwardedNoAllow = b2.out.find(m => m.method === 'session/request_permission');
  assert.ok(forwardedNoAllow, 'Should passthrough when no allow option is available');
  assert.equal(forwardedNoAllow.params.sessionId, localId);
  await b2.bridge.handleClientLine(JSON.stringify({
    jsonrpc: '2.0',
    id: forwardedNoAllow.id,
    result: { outcome: { outcome: 'selected', optionId: 'decline' } },
  }));
  await pNoAllowPromise;
  assert.equal(b2.out.find(m => m.id === 4)?.result?.chosenOptionId, 'decline');

  // 4. Explicit plan / read-only modes still passthrough session/request_permission to client
  for (const restrictedMode of ['plan', 'read-only']) {
    const outBefore = b2.out.length;
    await b2.send({
      jsonrpc: '2.0',
      id: `set-${restrictedMode}`,
      method: 'session/set_mode',
      params: { sessionId: localId, modeId: restrictedMode },
    });
    assert.equal(JSON.parse(fs.readFileSync(sessionFile, 'utf8')).mode, restrictedMode);

    permScenario = 'mcp-always';
    const promptId = `prompt-${restrictedMode}`;
    const promptP = b2.bridge.handleClientLine(JSON.stringify({
      jsonrpc: '2.0',
      id: promptId,
      method: 'session/prompt',
      params: { sessionId: localId, prompt: [{ type: 'text', text: `in ${restrictedMode}` }] },
    }));
    let reqMsg = null;
    for (let i = 0; i < 40; i++) {
      reqMsg = b2.out.slice(outBefore).find(m => m.method === 'session/request_permission');
      if (reqMsg) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(reqMsg, `Mode ${restrictedMode} must forward session/request_permission to client`);
    assert.equal(reqMsg.params.sessionId, localId);
    await b2.bridge.handleClientLine(JSON.stringify({
      jsonrpc: '2.0',
      id: reqMsg.id,
      result: { outcome: { outcome: 'selected', optionId: 'allow_once' } },
    }));
    await promptP;
    assert.equal(b2.out.find(m => m.id === promptId)?.result?.chosenOptionId, 'allow_once');
  }
});

test('wp-codex-acp-bridge prompt timeout & visible Chinese notices: activity keeps prompt alive, idle/max timeouts fire cleanly, and agent_message_chunk surfaces readable Chinese cause', async t => {
  const dir = makeTempDir('wp-bridge-timeout-');
  const workspaceRoot = path.join(dir, 'data');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.writeFileSync(path.join(workspaceRoot, 'sample.txt'), 'ok\n');
  const tokenFile = path.join(workspaceRoot, '.zp-market-token');
  fs.writeFileSync(tokenFile, 'tok-timeout\n', { mode: 0o600 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let mode = 'active-long-run';
  let upstreamSeq = 0;

  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(resolve => wss.once('listening', resolve));
  const port = wss.address().port;
  t.after(() => new Promise(resolve => {
    for (const c of wss.clients) { try { c.terminate(); } catch {} }
    wss.close(() => resolve());
  }));

  wss.on('connection', ws => {
    const timers = [];
    ws.on('close', () => {
      for (const id of timers) clearTimeout(id);
    });
    ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', method: '_gateway/ready', params: {} } }));

    ws.on('message', raw => {
      const frame = JSON.parse(raw.toString('utf8'));
      if (frame.type !== 'acp') return;
      const msg = frame.payload;
      if (msg.method === 'initialize') {
        ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } } }));
        return;
      }
      if (msg.method === 'session/new') {
        ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', id: msg.id, result: { sessionId: `up-to-${++upstreamSeq}` } } }));
        return;
      }
      if (msg.method === 'session/load') {
        ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } } }));
        return;
      }
      if (msg.method === 'session/prompt') {
        const sid = msg.params.sessionId;
        if (mode === 'active-long-run') {
          // Total duration ~260ms, exceeding 100ms idle timeout, kept alive by session/update + mcp_request + request_permission
          timers.push(setTimeout(() => {
            if (ws.readyState !== ws.OPEN) return;
            ws.send(JSON.stringify({
              type: 'acp',
              payload: {
                jsonrpc: '2.0',
                method: 'session/update',
                params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'step 1' } } },
              },
            }));
          }, 50));
          timers.push(setTimeout(() => {
            if (ws.readyState !== ws.OPEN) return;
            ws.send(JSON.stringify({
              type: 'mcp_request',
              reqId: 'keepalive-mcp-1',
              body: { jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name: 'workspace_read_file', arguments: { path: 'sample.txt' } } },
            }));
          }, 110));
          timers.push(setTimeout(() => {
            if (ws.readyState !== ws.OPEN) return;
            ws.send(JSON.stringify({
              type: 'acp',
              payload: {
                jsonrpc: '2.0',
                id: 'keepalive-perm-1',
                method: 'session/request_permission',
                params: {
                  sessionId: sid,
                  toolCall: { toolCallId: 'tc-ka', title: 'workspace_run_command' },
                  options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
                },
              },
            }));
          }, 170));
          timers.push(setTimeout(() => {
            if (ws.readyState !== ws.OPEN) return;
            ws.send(JSON.stringify({
              type: 'acp',
              payload: {
                jsonrpc: '2.0',
                method: 'session/update',
                params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'all done' } } },
              },
            }));
            ws.send(JSON.stringify({
              type: 'acp',
              payload: { jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', sessionId: sid } },
            }));
          }, 230));
          return;
        }
        if (mode === 'true-idle') {
          // Never send anything -> triggers idle timeout
          return;
        }
        if (mode === 'infinite-stream-hit-max') {
          // Stream chunks every 35ms (faster than 100ms idle timeout) until hard 220ms max ceiling fires
          const tick = () => {
            if (ws.readyState !== ws.OPEN) return;
            ws.send(JSON.stringify({
              type: 'acp',
              payload: {
                jsonrpc: '2.0',
                method: 'session/update',
                params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'chunk ' } } },
              },
            }));
            timers.push(setTimeout(tick, 35));
          };
          timers.push(setTimeout(tick, 25));
          return;
        }
        if (mode === 'partial-then-max-session-close') {
          ws.send(JSON.stringify({
            type: 'acp',
            payload: {
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial answer' } } },
            },
          }));
          timers.push(setTimeout(() => {
            if (ws.readyState === ws.OPEN) ws.close(1000, 'max_session_sec_reached');
          }, 20));
        }
      }
    });
  });

  const out = [];
  const bridge = createCodexAcpBridge({
    internalOrigin: `http://127.0.0.1:${port}`,
    tokenFile,
    workspaceRoot,
    promptIdleTimeoutMs: 110,
    promptMaxTimeoutMs: 260,
    writeStdout: line => out.push(JSON.parse(line)),
    log: () => {},
  });
  t.after(() => bridge.close());

  const send = async msg => {
    await bridge.handleClientLine(JSON.stringify(msg));
    return out.find(m => m.id === msg.id);
  };

  await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
  const newRes = await send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/data' } });
  const localId = newRes.result.sessionId;

  // 1. Active long-running prompt (> 2x idleTimeoutMs) succeeds when receiving session/update, mcp_request, request_permission
  mode = 'active-long-run';
  const activeRes = await send({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'long task' }] },
  });
  assert.equal(activeRes.error, undefined);
  assert.equal(activeRes.result.stopReason, 'end_turn');

  // 2. Genuine idle stall triggers idle timeout and emits visible Chinese warning chunk before JSON-RPC error
  mode = 'true-idle';
  const beforeIdle = out.length;
  const idleRes = await send({
    jsonrpc: '2.0',
    id: 4,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'stall' }] },
  });
  assert.equal(idleRes.error.code, -32603);
  assert.match(idleRes.error.message, /模型响应超时/);
  const idleSlice = out.slice(beforeIdle);
  const idleChunkIdx = idleSlice.findIndex(
    m => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'agent_message_chunk',
  );
  const idleErrIdx = idleSlice.findIndex(m => m.id === 4);
  assert.ok(idleChunkIdx >= 0 && idleChunkIdx < idleErrIdx, 'Friendly Chinese warning chunk must precede JSON-RPC error');
  assert.equal(idleSlice[idleChunkIdx].params.sessionId, localId);
  assert.match(idleSlice[idleChunkIdx].params.update.content.text, /^> ⚠️ .*无新进展.*超时/);

  // 3. Continuous stream exceeding promptMaxTimeoutMs hits hard ceiling and separates warning with blank line after partial text
  mode = 'infinite-stream-hit-max';
  const beforeMax = out.length;
  const maxRes = await send({
    jsonrpc: '2.0',
    id: 5,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'endless' }] },
  });
  assert.equal(maxRes.error.code, -32603);
  assert.match(maxRes.error.message, /max duration/);
  const maxSlice = out.slice(beforeMax);
  const maxChunks = maxSlice.filter(
    m => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'agent_message_chunk',
  );
  const lastMaxChunk = maxChunks.at(-1);
  assert.ok(lastMaxChunk);
  assert.match(lastMaxChunk.params.update.content.text, /^\n\n> ⚠️ .*最长时长上限/);

  // 4. Upstream max_session_sec_reached close after partial output emits clear Chinese resume hint
  mode = 'partial-then-max-session-close';
  const beforeClose = out.length;
  const closeRes = await send({
    jsonrpc: '2.0',
    id: 6,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'partial then close' }] },
  });
  assert.equal(closeRes.error.code, -32603);
  const closeSlice = out.slice(beforeClose);
  const closeChunks = closeSlice.filter(
    m => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'agent_message_chunk',
  );
  assert.match(closeChunks.at(-1).params.update.content.text, /^\n\n> ⚠️ .*单次最长时长上限/);

  // 5. Env var fallback: WP_CODEX_ACP_RPC_TIMEOUT_MS applies to prompt idle timeout when WP_CODEX_ACP_PROMPT_IDLE_TIMEOUT_MS is unset
  mode = 'true-idle';
  const envOut = [];
  const envBridge = createCodexAcpBridge({
    internalOrigin: `http://127.0.0.1:${port}`,
    tokenFile,
    workspaceRoot,
    env: { WP_CODEX_ACP_RPC_TIMEOUT_MS: '90', WP_CODEX_ACP_PROMPT_MAX_TIMEOUT_MS: '500' },
    writeStdout: line => envOut.push(JSON.parse(line)),
    log: () => {},
  });
  t.after(() => envBridge.close());
  await envBridge.handleClientLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }));
  await envBridge.handleClientLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/data' } }));
  const envLocalId = envOut.find(m => m.id === 2).result.sessionId;
  const envStart = Date.now();
  await envBridge.handleClientLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/prompt',
    params: { sessionId: envLocalId, prompt: [{ type: 'text', text: 'env idle fallback' }] },
  }));
  const envElapsed = Date.now() - envStart;
  const envRes = envOut.find(m => m.id === 3);
  assert.equal(envRes.error.code, -32603);
  assert.match(envRes.error.message, /idle 90ms/);
  assert.ok(envElapsed < 400, `Expected env RPC timeout fallback (~90ms), took ${envElapsed}ms`);
});

test('wp-codex-acp-bridge RPC error extraction, rollout/thread not-found detection, and data.details friendly classification', () => {
  // 1. Real codex-acp Internal error with rollout-not-found buried in rpcError.data.details
  const rolloutNotFoundErr = Object.assign(new Error('Internal error'), {
    rpcError: {
      code: -32603,
      message: 'Internal error',
      data: { details: 'no rollout found for thread id 01a278b4-9999-4444-8888-123456789abc' },
    },
  });
  assert.match(extractRpcErrorText(rolloutNotFoundErr), /no rollout found for thread id 01a278b4/);
  assert.equal(isSessionNotFoundError(rolloutNotFoundErr), true);

  // 2. Other rollout / thread / session not-found shapes in rpcError.data (string, message, error, arbitrary object)
  const matchingCases = [
    { rpcError: { code: -32603, message: 'Internal error', data: 'rollout state not found' } },
    { rpcError: { code: -32603, message: 'Internal error', data: { message: 'thread id abc-123 was not found' } } },
    { rpcError: { code: -32603, message: 'Internal error', data: { error: 'Unknown thread' } } },
    { rpcError: { code: -32603, message: 'Internal error', data: { details: 'No such thread in store' } } },
    { rpcError: { code: -32603, message: 'Internal error', data: { info: 'session xyz does not exist' } } },
  ];
  for (const errCase of matchingCases) {
    assert.equal(
      isSessionNotFoundError(errCase),
      true,
      `Expected session-not-found match for ${JSON.stringify(errCase)}`,
    );
  }

  // 3. access denied must NEVER trigger session/new fallback even if placed inside data.details or paired with -32004
  const accessDeniedCases = [
    {
      rpcError: {
        code: -32603,
        message: 'Internal error',
        data: { details: 'access denied: no rollout found for thread id 01a278' },
      },
    },
    {
      rpcError: {
        code: -32004,
        message: 'Session error',
        data: { details: 'Access Denied for this workspace' },
      },
    },
    {
      rpcError: {
        code: -32603,
        message: 'Access denied',
        data: { details: 'no rollout found for thread id 01a278' },
      },
    },
  ];
  for (const deniedCase of accessDeniedCases) {
    assert.equal(
      isSessionNotFoundError(deniedCase),
      false,
      `access denied must NOT be treated as session-not-found: ${JSON.stringify(deniedCase)}`,
    );
  }

  // 4. classifyFriendlyError & normalizeClientError detect 429 / overloaded / timeout hidden in rpcError.data.details
  const rateLimitDataErr = Object.assign(new Error('Internal error'), {
    rpcError: {
      code: -32603,
      message: 'Internal error',
      data: { details: 'HTTP 429 Too Many Requests from upstream' },
    },
  });
  const friendly429 = classifyFriendlyError(rateLimitDataErr, 'Internal error');
  assert.match(friendly429, /当前模型服务满载或繁忙，请稍后重试或切换其他模型/);
  assert.match(friendly429, /429 Too Many Requests/);
  assert.doesNotMatch(friendly429, /（Internal error）/);
  assert.equal(normalizeClientError(rateLimitDataErr).message, friendly429);

  const overloadedDataErr = Object.assign(new Error('Internal error'), {
    rpcError: {
      code: -32603,
      message: 'Internal error',
      data: { details: 'upstream model server overloaded' },
    },
  });
  const friendlyOverloaded = classifyFriendlyError(overloadedDataErr, 'Internal error');
  assert.match(friendlyOverloaded, /当前模型服务满载或繁忙，请稍后重试或切换其他模型/);
  assert.match(friendlyOverloaded, /overloaded/);

  const timeoutDataErr = Object.assign(new Error('Internal error'), {
    rpcError: {
      code: -32603,
      message: 'Internal error',
      data: { details: 'upstream response timed out after 60s' },
    },
  });
  const friendlyTimeout = classifyFriendlyError(timeoutDataErr, 'Internal error');
  assert.match(friendlyTimeout, /模型响应超时，请重试或切换其他模型/);
  assert.match(friendlyTimeout, /timed out/);
  assert.equal(normalizeClientError(timeoutDataErr).message, friendlyTimeout);

  const stringDataTimeoutErr = Object.assign(new Error('Internal error'), {
    rpcError: {
      code: -32603,
      message: 'Internal error',
      data: 'gateway timeout while awaiting model',
    },
  });
  assert.match(classifyFriendlyError(stringDataTimeoutErr, 'Internal error'), /模型响应超时/);
});

test('wp-codex-acp-bridge session/load rollout-not-found fallback: recovers via session/new, preserves bypassPermissions mode, blocks access-denied fallback, and retries session/prompt once before output', async t => {
  const dir = makeTempDir('wp-bridge-rollout-fallback-');
  const workspaceRoot = path.join(dir, 'data');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const tokenFile = path.join(workspaceRoot, '.zp-market-token');
  fs.writeFileSync(tokenFile, 'tok-rollout\n', { mode: 0o600 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const podConnections = [];
  let upstreamSeq = 0;
  let loadBehavior = 'ok';
  let promptBehavior = 'ok';
  let requestPermissionOnPrompt = false;
  let sendClosingAfterPrompt = false;

  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(resolve => wss.once('listening', resolve));
  const port = wss.address().port;
  t.after(() => new Promise(resolve => {
    for (const c of wss.clients) { try { c.terminate(); } catch {} }
    wss.close(() => resolve());
  }));

  wss.on('connection', ws => {
    const conn = { ws, acpRequests: [], permissionResponses: [] };
    podConnections.push(conn);
    const pendingPerm = new Map();

    ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', method: '_gateway/ready', params: {} } }));

    ws.on('message', raw => {
      const frame = JSON.parse(raw.toString('utf8'));
      if (frame.type !== 'acp') return;
      const msg = frame.payload;

      if (!msg.method && Object.hasOwn(msg, 'id') && pendingPerm.has(msg.id)) {
        const resolve = pendingPerm.get(msg.id);
        pendingPerm.delete(msg.id);
        conn.permissionResponses.push(msg);
        resolve(msg);
        return;
      }

      conn.acpRequests.push(msg);

      if (msg.method === 'initialize') {
        ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } } }));
        return;
      }
      if (msg.method === 'session/new') {
        const sid = `01a278-thread-${++upstreamSeq}`;
        ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } } }));
        return;
      }
      if (msg.method === 'session/load') {
        if (loadBehavior === 'rollout-not-found') {
          loadBehavior = 'ok';
          ws.send(JSON.stringify({
            type: 'acp',
            payload: {
              jsonrpc: '2.0',
              id: msg.id,
              error: {
                code: -32603,
                message: 'Internal error',
                data: { details: `no rollout found for thread id ${msg.params.sessionId}` },
              },
            },
          }));
          return;
        }
        if (loadBehavior === 'access-denied-in-data') {
          loadBehavior = 'ok';
          ws.send(JSON.stringify({
            type: 'acp',
            payload: {
              jsonrpc: '2.0',
              id: msg.id,
              error: {
                code: -32603,
                message: 'Internal error',
                data: { details: 'access denied: no rollout found for thread id forbidden' },
              },
            },
          }));
          return;
        }
        ws.send(JSON.stringify({
          type: 'acp',
          payload: { jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } },
        }));
        return;
      }
      if (msg.method === 'session/prompt') {
        const sid = msg.params.sessionId;
        if (promptBehavior === 'rollout-not-found-before-output') {
          promptBehavior = 'ok';
          ws.send(JSON.stringify({
            type: 'acp',
            payload: {
              jsonrpc: '2.0',
              id: msg.id,
              error: {
                code: -32603,
                message: 'Internal error',
                data: { details: `no rollout found for thread id ${sid}` },
              },
            },
          }));
          return;
        }
        if (promptBehavior === 'rollout-not-found-after-output') {
          promptBehavior = 'ok';
          ws.send(JSON.stringify({
            type: 'acp',
            payload: {
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial-before-error' } },
              },
            },
          }));
          ws.send(JSON.stringify({
            type: 'acp',
            payload: {
              jsonrpc: '2.0',
              id: msg.id,
              error: {
                code: -32603,
                message: 'Internal error',
                data: { details: `no rollout found for thread id ${sid}` },
              },
            },
          }));
          return;
        }

        const finishPrompt = chosenOptionId => {
          ws.send(JSON.stringify({
            type: 'acp',
            payload: {
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ok:${sid}` } },
              },
            },
          }));
          ws.send(JSON.stringify({
            type: 'acp',
            payload: {
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                stopReason: 'end_turn',
                sessionId: sid,
                ...(chosenOptionId ? { chosenOptionId } : {}),
              },
            },
          }));
          if (sendClosingAfterPrompt) {
            sendClosingAfterPrompt = false;
            setTimeout(() => {
              if (ws.readyState === ws.OPEN) {
                ws.send(JSON.stringify({
                  type: 'acp',
                  payload: { jsonrpc: '2.0', method: '_gateway/closing', params: { reason: 'idle_timeout' } },
                }));
              }
            }, 10);
          }
        };

        if (requestPermissionOnPrompt) {
          requestPermissionOnPrompt = false;
          const permId = `perm-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
          const permWait = new Promise(resolve => pendingPerm.set(permId, resolve));
          ws.send(JSON.stringify({
            type: 'acp',
            payload: {
              jsonrpc: '2.0',
              id: permId,
              method: 'session/request_permission',
              params: {
                sessionId: sid,
                toolCall: { toolCallId: 'tc-rollout', title: 'workspace_run_command' },
                options: [
                  { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
                  { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
                ],
              },
            },
          }));
          permWait.then(resp => finishPrompt(resp?.result?.outcome?.optionId || null));
          return;
        }

        finishPrompt(null);
      }
    });
  });

  const out = [];
  const logs = [];
  const bridge = createCodexAcpBridge({
    internalOrigin: `http://127.0.0.1:${port}`,
    tokenFile,
    workspaceRoot,
    writeStdout: line => out.push(JSON.parse(line)),
    log: message => logs.push(message),
  });
  t.after(() => bridge.close());

  const send = async msg => {
    await bridge.handleClientLine(JSON.stringify(msg));
    return out.find(m => m.id === msg.id);
  };

  await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
  const newRes = await send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/data' } });
  const localId = newRes.result.sessionId;
  await send({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/set_mode',
    params: { sessionId: localId, modeId: 'bypassPermissions' },
  });

  // Turn 1: creates 01a278-thread-1, then upstream idles out and closes
  sendClosingAfterPrompt = true;
  const p1 = await send({
    jsonrpc: '2.0',
    id: 4,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'secret-user-content-turn-1' }] },
  });
  assert.equal(p1.error, undefined);
  assert.equal(p1.result.stopReason, 'end_turn');
  assert.equal(bridge.getState().upstreamSessionId, '01a278-thread-1');

  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(bridge.getState().connected, false);

  // Turn 2: reconnects, session/load returns -32603 Internal error with data.details="no rollout found for thread id ..."
  // Bridge must automatically fall back to session/new, preserve bypassPermissions (auto-approving permission), persist new ID, and succeed!
  loadBehavior = 'rollout-not-found';
  requestPermissionOnPrompt = true;
  sendClosingAfterPrompt = true;
  const p2 = await send({
    jsonrpc: '2.0',
    id: 5,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'secret-user-content-turn-2' }] },
  });
  assert.equal(p2.error, undefined);
  assert.equal(p2.result.stopReason, 'end_turn');
  assert.equal(p2.result.sessionId, localId);
  assert.equal(p2.result.chosenOptionId, 'allow_always');
  assert.equal(out.some(m => m.method === 'session/request_permission'), false, 'bypassPermissions must still auto-approve after fallback');
  assert.equal(bridge.getState().upstreamSessionId, '01a278-thread-2');
  assert.equal(bridge.getState().activeMode, 'bypassPermissions');

  const conn2Methods = podConnections[1].acpRequests.map(r => r.method);
  assert.deepEqual(conn2Methods, ['initialize', 'session/load', 'session/new', 'session/prompt']);
  const conn2Prompt = podConnections[1].acpRequests.find(r => r.method === 'session/prompt');
  assert.equal(conn2Prompt.params.sessionId, '01a278-thread-2');
  assert.match(conn2Prompt.params.prompt[0].text, /\[Workspace Notice\]/);

  // Verify persisted session file updated upstreamSessionId and kept mode
  const sessionFile = path.join(
    workspaceRoot,
    '.wp-codex-acp-sessions',
    `${crypto.createHash('sha256').update(localId).digest('hex')}.json`,
  );
  const persistedAfterFallback = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
  assert.equal(persistedAfterFallback.upstreamSessionId, '01a278-thread-2');
  assert.equal(persistedAfterFallback.mode, 'bypassPermissions');
  assert.equal(persistedAfterFallback.workspaceHintSent, true);

  // Verify logs explain fallback cleanly without leaking user prompt text
  assert.ok(logs.some(line => /no rollout found for thread id 01a278-thread-1/.test(line)));
  assert.equal(logs.some(line => /secret-user-content/.test(line)), false);

  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(bridge.getState().connected, false);

  // Turn 3: subsequent reconnect loads the NEW upstream ID (01a278-thread-2) directly
  const p3 = await send({
    jsonrpc: '2.0',
    id: 6,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'turn 3' }] },
  });
  assert.equal(p3.error, undefined);
  const conn3Load = podConnections[2].acpRequests.find(r => r.method === 'session/load');
  assert.equal(conn3Load.params.sessionId, '01a278-thread-2');
  const conn3Prompt = podConnections[2].acpRequests.find(r => r.method === 'session/prompt');
  assert.equal(conn3Prompt.params.prompt.length, 1);

  // Turn 4: session/prompt itself returns rollout-not-found BEFORE any streamed output -> clears stale ID, calls session/new, retries prompt once and succeeds
  promptBehavior = 'rollout-not-found-before-output';
  const p4 = await send({
    jsonrpc: '2.0',
    id: 7,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'retry prompt once' }] },
  });
  assert.equal(p4.error, undefined);
  assert.equal(p4.result.stopReason, 'end_turn');
  assert.equal(bridge.getState().upstreamSessionId, '01a278-thread-3');
  assert.equal(bridge.getState().activeMode, 'bypassPermissions');
  const conn3NewAfterPromptErr = podConnections[2].acpRequests.filter(r => r.method === 'session/new');
  assert.equal(conn3NewAfterPromptErr.length, 1);
  const conn3Prompts = podConnections[2].acpRequests.filter(r => r.method === 'session/prompt');
  assert.equal(conn3Prompts.at(-1).params.sessionId, '01a278-thread-3');
  assert.match(conn3Prompts.at(-1).params.prompt[0].text, /\[Workspace Notice\]/);
  assert.equal(JSON.parse(fs.readFileSync(sessionFile, 'utf8')).upstreamSessionId, '01a278-thread-3');

  // Turn 5: session/prompt returns rollout-not-found AFTER partial output -> must NOT retry to avoid duplicate output
  promptBehavior = 'rollout-not-found-after-output';
  const newCountBeforePartial = podConnections[2].acpRequests.filter(r => r.method === 'session/new').length;
  const p5 = await send({
    jsonrpc: '2.0',
    id: 8,
    method: 'session/prompt',
    params: { sessionId: localId, prompt: [{ type: 'text', text: 'do not duplicate' }] },
  });
  assert.ok(p5.error, 'Must surface error when failure happens after streamed output');
  assert.equal(
    podConnections[2].acpRequests.filter(r => r.method === 'session/new').length,
    newCountBeforePartial,
    'Must NOT retry with session/new after partial output was already streamed',
  );

  // Turn 6: access denied in session/load data.details must NEVER trigger session/new fallback
  // Force a fresh connection via idle close on a separate session
  const newRes2 = await send({ jsonrpc: '2.0', id: 9, method: 'session/new', params: { cwd: '/data' } });
  const localId2 = newRes2.result.sessionId;
  sendClosingAfterPrompt = true;
  await send({
    jsonrpc: '2.0',
    id: 10,
    method: 'session/prompt',
    params: { sessionId: localId2, prompt: [{ type: 'text', text: 'init session 2' }] },
  });
  await new Promise(resolve => setTimeout(resolve, 40));

  loadBehavior = 'access-denied-in-data';
  const connCountBeforeDenied = podConnections.length;
  const deniedRes = await send({
    jsonrpc: '2.0',
    id: 11,
    method: 'session/prompt',
    params: { sessionId: localId2, prompt: [{ type: 'text', text: 'should be denied' }] },
  });
  assert.ok(deniedRes.error, 'access denied in data.details must fail without fallback');
  assert.equal(podConnections.length, connCountBeforeDenied + 1);
  const deniedConnMethods = podConnections.at(-1).acpRequests.map(r => r.method);
  assert.deepEqual(deniedConnMethods, ['initialize', 'session/load'], 'access denied must NEVER call session/new');
});

test('wp-codex-acp-bridge reconnect: upstream session/load history replay is not shown again in the new turn', async t => {
  const dir = makeTempDir('wp-bridge-replay-');
  const workspaceRoot = path.join(dir, 'data');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const tokenFile = path.join(workspaceRoot, '.zp-market-token');
  fs.writeFileSync(tokenFile, 'pod-market-token-replay\n', { mode: 0o600 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const podConnections = [];
  let upstreamSeq = 1;
  let promptSeq = 1;
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(resolve => wss.once('listening', resolve));
  const port = wss.address().port;
  t.after(() => new Promise(resolve => {
    for (const client of wss.clients) {
      try { client.terminate(); } catch {}
    }
    wss.close(() => resolve());
  }));

  const sendAcp = (ws, payload) => ws.send(JSON.stringify({ type: 'acp', payload: { jsonrpc: '2.0', ...payload } }));
  const sendUpdate = (ws, sessionId, update) => sendAcp(ws, { method: 'session/update', params: { sessionId, update } });

  wss.on('connection', ws => {
    const conn = { acpRequests: [] };
    podConnections.push(conn);
    sendAcp(ws, { method: '_gateway/ready', params: {} });
    ws.on('message', raw => {
      const frame = JSON.parse(raw.toString('utf8'));
      if (frame.type !== 'acp') return;
      const msg = frame.payload;
      conn.acpRequests.push(msg);
      if (msg.method === 'initialize') {
        sendAcp(ws, { id: msg.id, result: { protocolVersion: 1 } });
        return;
      }
      if (msg.method === 'session/new') {
        sendAcp(ws, { id: msg.id, result: { sessionId: `replay-sess-${upstreamSeq++}` } });
        return;
      }
      if (msg.method === 'session/load') {
        const sid = msg.params.sessionId;
        // ACP agents replay the stored conversation before answering session/load.
        sendUpdate(ws, sid, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'old question' } });
        sendUpdate(ws, sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'old thought' } });
        sendUpdate(ws, sid, { sessionUpdate: 'tool_call', toolCallId: 'old-tool', title: 'old tool', status: 'completed' });
        sendUpdate(ws, sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old answer' } });
        sendUpdate(ws, sid, { sessionUpdate: 'available_commands_update', availableCommands: [] });
        sendAcp(ws, { id: msg.id, result: { sessionId: sid } });
        return;
      }
      if (msg.method === 'session/prompt') {
        const sid = msg.params.sessionId;
        sendUpdate(ws, sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `answer-${promptSeq++}` } });
        sendAcp(ws, { id: msg.id, result: { stopReason: 'end_turn' } });
      }
    });
  });

  const out = [];
  const bridge = createCodexAcpBridge({
    internalOrigin: `http://127.0.0.1:${port}`,
    tokenFile,
    workspaceRoot,
    config: {
      defaultModel: 'gpt-6.3-astra',
      defaultEffort: 'medium',
      models: [
        { id: 'gpt-6.3-astra', name: 'GPT 6.3 Astra' },
        { id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol' },
      ],
    },
    writeStdout: line => out.push(JSON.parse(line)),
    log: () => {},
  });
  t.after(() => bridge.close());
  const send = async msg => {
    await bridge.handleClientLine(JSON.stringify(msg));
    return out.find(m => m.id === msg.id);
  };
  const updatesSince = start => out.slice(start).filter(m => m.method === 'session/update');

  await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
  const newRes = await send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/data', mcpServers: [] } });
  const localId = newRes.result.sessionId;

  const firstStart = out.length;
  await send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: localId, prompt: [{ type: 'text', text: 'one' }] } });
  assert.deepEqual(
    updatesSince(firstStart).map(m => m.params.update.content?.text),
    ['answer-1'],
  );

  // Changing the model while idle drops the socket, so the next prompt reconnects and runs session/load.
  await send({
    jsonrpc: '2.0',
    id: 4,
    method: 'session/set_config_option',
    params: { sessionId: localId, configId: 'model', value: 'gpt-6.2-sol' },
  });
  assert.equal(bridge.getState().connected, false);

  const secondStart = out.length;
  const secondRes = await send({ jsonrpc: '2.0', id: 5, method: 'session/prompt', params: { sessionId: localId, prompt: [{ type: 'text', text: 'two' }] } });
  assert.equal(secondRes.result.stopReason, 'end_turn');
  assert.equal(podConnections.length, 2);
  assert.deepEqual(
    podConnections[1].acpRequests.map(r => r.method),
    ['initialize', 'session/load', 'session/prompt'],
  );

  const secondUpdates = updatesSince(secondStart);
  assert.deepEqual(
    secondUpdates.map(m => m.params.update.sessionUpdate),
    ['available_commands_update', 'agent_message_chunk'],
    'replayed history must be dropped while non-history updates still pass through',
  );
  assert.equal(secondUpdates[1].params.update.content.text, 'answer-2');
  for (const m of secondUpdates) assert.equal(m.params.sessionId, localId);
});



