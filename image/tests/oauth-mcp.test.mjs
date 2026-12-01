import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawn, spawnSync } from 'node:child_process';

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
    server.on('error', reject);
  });
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-oauth-mcp-img-'));
  const home = path.join(root, 'home');
  const org = path.join(root, 'org');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(org, { recursive: true });
  fs.cpSync('image/bin', path.join(root, 'bin'), { recursive: true });
  fs.cpSync('gateway/organization', path.join(root, 'organization'), { recursive: true });
  fs.writeFileSync(path.join(org, 'organization.json'), JSON.stringify({ desktop: { enabled: false, allow: [] } }));
  const tokenFile = path.join(home, '.zp-market-token');
  fs.writeFileSync(tokenFile, 'zpd.test-token-v1\n', { mode: 0o600 });
  return {
    root,
    home,
    org,
    tokenFile,
    env: {
      ...process.env,
      HOME: home,
      WORKPARTNER_ORG_DIR: org,
      WP_MARKET_TOKEN_FILE: tokenFile,
      PARTNER_INTERNAL_ORIGIN: 'http://127.0.0.1:1',
    },
  };
}

async function waitPort(port, child) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`proxy exited early with ${child.exitCode}`);
    const ok = await new Promise(resolve => {
      const s = net.createConnection({ host: '127.0.0.1', port }, () => { s.destroy(); resolve(true); });
      s.on('error', () => resolve(false));
    });
    if (ok) return;
    await new Promise(r => setTimeout(r, 30));
  }
  throw new Error('timeout waiting for oauth proxy port');
}

function sendRaw(port, { method = 'POST', url = '/mcp/example-crm', headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, method, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.end(body);
    else req.end();
  });
}

test('oauth loopback proxy forwards POST/GET/DELETE with rotated token and enforces Host/Origin/Sec-Fetch-Site hardening', async () => {
  const f = fixture();
  const upstreamCalls = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      upstreamCalls.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        sessionId: req.headers['mcp-session-id'],
        body: Buffer.concat(chunks).toString('utf8'),
      });
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sse-1' });
        res.write('data: hello\n\n');
        res.end();
        return;
      }
      if (req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  const upstreamPort = await new Promise(r => upstream.listen(0, '127.0.0.1', () => r(upstream.address().port)));
  const proxyPort = await freePort();
  const serversEnv = JSON.stringify([
    { id: 'example-crm', name: 'Example CRM', autoRegister: true },
    { id: 'manual-app', name: 'Manual App', autoRegister: false },
  ]);
  const env = {
    ...f.env,
    PARTNER_INTERNAL_ORIGIN: `http://127.0.0.1:${upstreamPort}`,
    WP_OAUTH_MCP_PORT: String(proxyPort),
    WP_OAUTH_MCP_SERVERS: serversEnv,
  };

  // --check prints configured server list
  const check = spawnSync(process.execPath, [path.join(f.root, 'bin/wp-oauth-mcp-proxy.mjs'), '--check'], { env, encoding: 'utf8' });
  assert.equal(check.status, 0);
  const parsed = JSON.parse(check.stdout);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].url, `http://127.0.0.1:${proxyPort}/mcp/example-crm`);

  const child = spawn(process.execPath, [path.join(f.root, 'bin/wp-oauth-mcp-proxy.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await waitPort(proxyPort, child);

    // Hardening checks
    const badHost = await sendRaw(proxyPort, { headers: { host: 'evil.example.test', 'content-type': 'application/json' }, body: '{}' });
    assert.equal(badHost.status, 403);
    const badOrigin = await sendRaw(proxyPort, { headers: { host: `127.0.0.1:${proxyPort}`, origin: 'https://evil.example.test', 'content-type': 'application/json' }, body: '{}' });
    assert.equal(badOrigin.status, 403);
    const badFetch = await sendRaw(proxyPort, { headers: { host: `127.0.0.1:${proxyPort}`, 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' }, body: '{}' });
    assert.equal(badFetch.status, 403);
    const unknownId = await sendRaw(proxyPort, { url: '/mcp/nonexistent', headers: { host: `127.0.0.1:${proxyPort}`, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(unknownId.status, 404);
    const badMethod = await sendRaw(proxyPort, { method: 'PUT', headers: { host: `127.0.0.1:${proxyPort}` } });
    assert.equal(badMethod.status, 405);
    const badCt = await sendRaw(proxyPort, { headers: { host: `127.0.0.1:${proxyPort}`, 'content-type': 'text/plain' }, body: 'hi' });
    assert.equal(badCt.status, 415);
    assert.equal(upstreamCalls.length, 0);

    // Valid POST
    const postRes = await sendRaw(proxyPort, {
      method: 'POST',
      url: '/mcp/example-crm',
      headers: { host: `127.0.0.1:${proxyPort}`, 'content-type': 'application/json', 'mcp-session-id': 'c1' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(postRes.status, 200);
    assert.equal(postRes.headers['mcp-session-id'], 'sess-1');
    assert.equal(upstreamCalls.at(-1).url, '/oauth-mcp/example-crm');
    assert.equal(upstreamCalls.at(-1).auth, 'Bearer zpd.test-token-v1');

    // Rotate token and verify GET SSE + DELETE pick up new token
    fs.writeFileSync(f.tokenFile, 'zpd.test-token-v2\n', { mode: 0o600 });
    const getRes = await sendRaw(proxyPort, {
      method: 'GET',
      url: '/mcp/example-crm',
      headers: { host: `127.0.0.1:${proxyPort}`, accept: 'text/event-stream' },
    });
    assert.equal(getRes.status, 200);
    assert.match(getRes.body, /data: hello/);
    assert.equal(upstreamCalls.at(-1).auth, 'Bearer zpd.test-token-v2');

    const delRes = await sendRaw(proxyPort, {
      method: 'DELETE',
      url: '/mcp/manual-app',
      headers: { host: `127.0.0.1:${proxyPort}` },
    });
    assert.equal(delRes.status, 204);
    assert.equal(upstreamCalls.at(-1).url, '/oauth-mcp/manual-app');
  } finally {
    child.kill('SIGTERM');
    await new Promise(r => child.once('exit', r));
    await new Promise(r => upstream.close(r));
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('wp-mcp-start registers autoRegister oauthMcp entries in Claude Code and Codex idempotently', () => {
  const f = fixture();
  try {
    const start = extraEnv => {
      const r = spawnSync(process.execPath, [path.join(f.root, 'bin/wp-mcp-start.mjs')], {
        env: { ...f.env, ...extraEnv },
        encoding: 'utf8',
      });
      assert.equal(r.status, 0, r.stderr);
    };

    const servers = JSON.stringify([
      { id: 'example-crm', name: 'Example CRM', autoRegister: true },
      { id: 'manual-only', name: 'Manual Only', autoRegister: false },
    ]);
    start({ WP_OAUTH_MCP_SERVERS: servers, WP_OAUTH_MCP_PORT: '18761' });

    const claude1 = fs.readFileSync(path.join(f.home, '.claude.json'), 'utf8');
    const codex1 = fs.readFileSync(path.join(f.home, '.codex/config.toml'), 'utf8');
    const claudeJson = JSON.parse(claude1);
    assert.equal(claudeJson.mcpServers['example-crm'].url, 'http://127.0.0.1:18761/mcp/example-crm');
    assert.equal(claudeJson.mcpServers['manual-only'], undefined);
    assert.match(codex1, /\[mcp_servers\.example-crm\]/);
    assert.match(codex1, /url = "http:\/\/127\.0\.0\.1:18761\/mcp\/example-crm"/);
    assert.doesNotMatch(codex1, /manual-only/);

    // Idempotent second run
    start({ WP_OAUTH_MCP_SERVERS: servers, WP_OAUTH_MCP_PORT: '18761' });
    assert.equal(fs.readFileSync(path.join(f.home, '.claude.json'), 'utf8'), claude1);
    assert.equal(fs.readFileSync(path.join(f.home, '.codex/config.toml'), 'utf8'), codex1);

    // Clearing WP_OAUTH_MCP_SERVERS removes managed entries cleanly
    start({ WP_OAUTH_MCP_SERVERS: '' });
    const claudeCleared = JSON.parse(fs.readFileSync(path.join(f.home, '.claude.json'), 'utf8'));
    assert.equal(claudeCleared.mcpServers['example-crm'], undefined);
    assert.doesNotMatch(fs.readFileSync(path.join(f.home, '.codex/config.toml'), 'utf8'), /example-crm/);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('wp-orca-provision registers autoRegister oauthMcp entries idempotently and skips manual entries', async () => {
  const f = fixture();
  const proxyPort = await freePort();
  const listener = net.createServer();
  await new Promise(r => listener.listen(proxyPort, '127.0.0.1', r));
  const logFile = path.join(f.root, 'orca-calls.json');
  const fakeOrca = path.join(f.root, 'fake-orca');
  fs.writeFileSync(fakeOrca, `#!/usr/bin/env python3
import json, pathlib, sys
log = pathlib.Path(${JSON.stringify(logFile)})
calls = json.loads(log.read_text()) if log.exists() else []
args = sys.argv[1:]
calls.append(args)
log.write_text(json.dumps(calls))
if args[:3] == ['bot', 'tools', '--bot']:
    existing = [{'name': 'already-set'}]
    if any(c[:3] == ['bot', 'tools', 'add'] and 'example-crm' in c for c in calls):
        existing.append({'name': 'example-crm'})
    print(json.dumps({'ok': True, 'result': {'own': existing}}))
else:
    print(json.dumps({'ok': True, 'result': {}}))
`, { mode: 0o755 });

  try {
    const servers = JSON.stringify([
      { id: 'example-crm', name: 'Example CRM', autoRegister: true },
      { id: 'already-set', name: 'Already Set', autoRegister: true },
      { id: 'manual-only', name: 'Manual Only', autoRegister: false },
    ]);
    const pyScript = `
import importlib.machinery, importlib.util
loader = importlib.machinery.SourceFileLoader('prov', ${JSON.stringify(path.join(f.root, 'bin/wp-orca-provision'))})
spec = importlib.util.spec_from_loader(loader.name, loader)
mod = importlib.util.module_from_spec(spec)
loader.exec_module(mod)
mod.ORCA = ${JSON.stringify(fakeOrca)}
mod.provision_oauth_mcp({'id': 'bot-1', 'name': 'assistant'})
mod.provision_oauth_mcp({'id': 'bot-1', 'name': 'assistant'})
`;
    const r = spawnSync('python3', ['-c', pyScript], {
      env: { ...f.env, ORCA_LOG_DIR: path.join(f.root, 'logs'), WP_OAUTH_MCP_SERVERS: servers, WP_OAUTH_MCP_PORT: String(proxyPort) },
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    const calls = JSON.parse(fs.readFileSync(logFile, 'utf8'));
    const addCalls = calls.filter(c => c.slice(0, 3).join(' ') === 'bot tools add');
    assert.equal(addCalls.length, 1);
    assert.equal(addCalls[0][3], `http://127.0.0.1:${proxyPort}/mcp/example-crm`);
    assert.equal(addCalls[0][5], 'example-crm');
  } finally {
    await new Promise(r => listener.close(r));
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});
