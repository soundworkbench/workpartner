import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function listen(server) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return server.address().port; }
async function freePort() { const s = net.createServer(); const p = await listen(s); await new Promise(r => s.close(r)); return p; }
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-desktop-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync('image/bin', path.join(root, 'bin'), { recursive: true });
  fs.cpSync('gateway/organization', path.join(root, 'organization'), { recursive: true });
  const org = path.join(root, 'org'); fs.mkdirSync(org);
  fs.writeFileSync(path.join(org, 'organization.json'), JSON.stringify({ desktop: { enabled: true } }));
  const home = path.join(root, 'home'); fs.mkdirSync(home);
  return { root, home, org, env: { ...process.env, HOME: home, WORKPARTNER_ORG_DIR: org, WP_ORCA: '1', PARTNER_INTERNAL_ORIGIN: 'http://127.0.0.1:1' } };
}
async function startProxy(t, f, port) {
  const child = spawn(process.execPath, [path.join(f.root, 'bin/wp-desktop-mcp-proxy.mjs')], { env: { ...f.env, WP_DESKTOP_MCP_PROXY_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = ''; child.stdout.on('data', b => { logs += b; }); child.stderr.on('data', b => { logs += b; });
  t.after(async () => { if (child.exitCode === null) { child.kill(); await once(child, 'exit'); } });
  for (let i = 0; i < 100; i++) {
    const ready = await new Promise(resolve => { const s = net.connect(port, '127.0.0.1'); s.on('connect', () => { s.destroy(); resolve(true); }); s.on('error', () => resolve(false)); });
    if (ready) return { child, logs: () => logs };
    if (child.exitCode !== null) throw new Error('Proxy exited: ' + logs);
    await delay(20);
  }
  throw new Error('Proxy not ready');
}
function request(port, body = '{}', options = {}) {
  return new Promise((resolve, reject) => {
    const headers = { 'content-type': 'application/json', ...options.headers };
    if (headers['content-type'] === undefined) delete headers['content-type'];
    const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', ...options,
      headers }, res => {
      const chunks = []; res.on('data', b => chunks.push(b)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
      res.on('error', reject);
    });
    req.on('error', reject); req.end(body);
  });
}

test('proxy is loopback only, rotates credentials, bounds requests, streams multimodal responses and cancels upstream', { timeout: 15000 }, async t => {
  const f = fixture(t), calls = [];
  let releaseStream, streamClosed, waitingClosed, waitingStarted;
  const waiting = new Promise(r => { waitingStarted = r; });
  const upstream = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    calls.push({ url: req.url, auth: req.headers.authorization, body, headers: req.headers });
    if (body === 'upstream-fail') {
      res.destroy(new Error('private-upstream-error'));
    } else if (body === 'stream') {
      res.writeHead(207, { 'content-type': 'text/event-stream' });
      res.write('data: first\n\n');
      streamClosed = new Promise(r => res.on('close', r));
      releaseStream = () => res.end('data: last\n\n');
    } else if (body === 'wait') {
      waitingClosed = new Promise(r => res.on('close', r)); waitingStarted();
    } else {
      res.writeHead(201, { 'content-type': 'application/json', 'mcp-session-id': 'fixture-session' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'private-response' }, { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' }] } }));
    }
  });
  const upstreamPort = await listen(upstream);
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  f.env.PARTNER_INTERNAL_ORIGIN = `http://127.0.0.1:${upstreamPort}`;
  f.env.WP_MARKET_TOKEN_FILE = path.join(f.root, 'credential');
  const port = await freePort(), proxy = await startProxy(t, f, port);
  // The kernel listener table proves there is no wildcard/IPv6 listener on this port.
  const hexPort = port.toString(16).toUpperCase().padStart(4, '0');
  const listeners = ['/proc/net/tcp', '/proc/net/tcp6'].flatMap(file => fs.readFileSync(file, 'utf8').split('\n').slice(1)).filter(row => row.trim().split(/\s+/)[1]?.endsWith(':' + hexPort) && row.trim().split(/\s+/)[3] === '0A');
  assert.equal(listeners.length, 1); assert.equal(listeners[0].trim().split(/\s+/)[1], `0100007F:${hexPort}`);
  let result = await request(port); assert.equal(result.status, 503); assert.deepEqual(JSON.parse(result.body), { error: 'desktop_token_unavailable' });
  for (const value of ['', 'bad\nheader', 'token\r', 'token\x00', 'token\n\n', ' ']) {
    fs.writeFileSync(f.env.WP_MARKET_TOKEN_FILE, value); assert.equal((await request(port)).status, 503);
  }
  assert.equal((await request(port, '', { path: '/other' })).status, 404);
  assert.equal((await request(port, '', { path: '/mcp?secret=x' })).status, 404);
  result = await request(port, '', { method: 'GET' }); assert.equal(result.status, 405); assert.equal(result.headers.allow, 'POST');
  assert.equal(result.headers['cache-control'], 'no-store');
  for (const token of ['fixture-token-one', 'fixture-token-two']) {
    fs.writeFileSync(f.env.WP_MARKET_TOKEN_FILE, token + '\n');
    result = await request(port, 'private-input', { headers: { authorization: 'Bearer caller-must-not-win', 'mcp-protocol-version': '2025-03-26' } });
    assert.equal(result.status, 201); assert.equal(calls.at(-1).auth, `Bearer ${token}`); assert.equal(calls.at(-1).url, '/desktop-mcp');
    assert.equal(calls.at(-1).headers['mcp-protocol-version'], '2025-03-26');
    assert.equal(result.headers['mcp-session-id'], 'fixture-session');
    assert.equal(JSON.parse(result.body).result.content[1].type, 'image');
  }
  const large = JSON.stringify({ text: 'x'.repeat(2 * 1024 * 1024) });
  assert.equal((await request(port, large)).status, 201); assert.equal(calls.at(-1).body, large);
  assert.equal((await request(port, 'x'.repeat(3145728))).status, 201);
  const count = calls.length;
  assert.equal((await request(port, 'x'.repeat(3145729), { headers: { 'content-length': 3145729 } })).status, 413);
  assert.equal((await request(port, 'x'.repeat(3145729), { headers: { 'transfer-encoding': 'chunked' } })).status, 413);
  assert.equal(calls.length, count);
  result = await request(port, 'upstream-fail');
  assert.equal(result.status, 502); assert.deepEqual(JSON.parse(result.body), { error: 'desktop_upstream_unavailable' });
  // First bytes must arrive while the upstream response is still open.
  const stream = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { 'content-type': 'application/json' } }); stream.end('stream');
  const [response] = await once(stream, 'response'); const [first] = await once(response, 'data');
  assert.equal(response.statusCode, 207); assert.equal(first.toString(), 'data: first\n\n');
  response.destroy(); await streamClosed; releaseStream();
  // Also cancel while the gateway is awaiting human confirmation (no response headers yet).
  const blocked = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { 'content-type': 'application/json' } }); blocked.on('error', () => {}); blocked.end('wait');
  await waiting; blocked.destroy(); await waitingClosed;
  const source = fs.readFileSync('image/bin/wp-desktop-mcp-proxy.mjs', 'utf8'); assert.match(source, /setTimeout\(420000/); assert.match(source, /server.requestTimeout = 0/);
  for (const secret of ['fixture-token-one', 'fixture-token-two', 'private-input', 'private-response', 'private-upstream-error', 'aW1hZ2U=']) assert.ok(!proxy.logs().includes(secret));
  proxy.child.kill('SIGTERM'); await once(proxy.child, 'exit'); assert.equal(proxy.child.exitCode, 0);
  assert.equal(proxy.logs(), '');
});

test('proxy rejects browser requests, invalid Host and non-JSON POST before credentials or upstream access', { timeout: 10000 }, async t => {
  const f = fixture(t), calls = [];
  const upstream = http.createServer((req, res) => {
    calls.push(req.headers);
    req.resume(); res.end('{}');
  });
  const upstreamPort = await listen(upstream);
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  f.env.PARTNER_INTERNAL_ORIGIN = `http://127.0.0.1:${upstreamPort}`;
  f.env.WP_MARKET_TOKEN_FILE = path.join(f.root, 'credential');
  const port = await freePort();
  await startProxy(t, f, port);
  const forbidden = [
    ...['https://evil.example', 'null', ''].flatMap(origin =>
      ['text/plain', 'application/json'].map(type => ({ headers: { origin, 'content-type': type } }))),
    ...[`evil.example:${port}`, `localhost:${port}`, '127.0.0.1', `127.0.0.1:${port + 1}`, ''].map(host => ({ setHost: false, headers: { host } })),
    { setHost: false },
    ...['cross-site', 'same-site', 'same-origin', ''].map(site => ({ headers: { 'sec-fetch-site': site } })),
  ];
  // Rejections must precede token lookup, even when credentials are unavailable.
  for (const withToken of [false, true]) {
    if (withToken) fs.writeFileSync(f.env.WP_MARKET_TOKEN_FILE, 'fixture-token');
    for (const options of forbidden) {
      const result = await request(port, '{}', options);
      assert.equal(result.status, 403, JSON.stringify(options));
      assert.equal(result.body, '{"error":"forbidden"}');
      assert.equal(result.headers['content-type'], 'application/json');
      assert.equal(calls.length, 0);
    }
    for (const type of [undefined, '', 'text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=fixture', 'application/jsonp']) {
      const result = await request(port, '{}', { headers: { 'content-type': type } });
      assert.equal(result.status, 415, type);
      assert.equal(result.body, '{"error":"unsupported_media_type"}');
      assert.equal(calls.length, 0);
    }
  }
  for (const headers of [
    { 'content-type': 'application/json' },
    { 'content-type': 'Application/JSON; charset=UTF-8', 'sec-fetch-site': 'none' },
  ]) {
    const result = await request(port, '{}', { headers: { host: `127.0.0.1:${port}`, ...headers } });
    assert.equal(result.status, 200);
    assert.equal(calls.at(-1).authorization, 'Bearer fixture-token');
    assert.equal(calls.at(-1)['content-type'], headers['content-type']);
  }
  assert.equal(calls.length, 2);
});

test('SIGINT and SIGTERM cancel in-flight confirmation requests and close the listener', { timeout: 10000 }, async t => {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const f = fixture(t);
    let arrived, closed;
    const started = new Promise(resolve => { arrived = resolve; });
    const ended = new Promise(resolve => { closed = resolve; });
    const upstream = http.createServer((req, res) => { req.resume(); res.on('close', closed); arrived(); });
    const upstreamPort = await listen(upstream);
    t.after(() => { upstream.closeAllConnections(); upstream.close(); });
    f.env.PARTNER_INTERNAL_ORIGIN = `http://127.0.0.1:${upstreamPort}`;
    f.env.WP_MARKET_TOKEN_FILE = path.join(f.root, 'credential');
    fs.writeFileSync(f.env.WP_MARKET_TOKEN_FILE, 'fixture-token');
    const port = await freePort(), proxy = await startProxy(t, f, port);
    const pending = request(port, 'waiting-for-confirmation').catch(() => null);
    await started;
    const exited = once(proxy.child, 'exit'); proxy.child.kill(signal);
    await Promise.all([exited, ended, pending]);
    assert.equal(proxy.child.exitCode, 0); assert.equal(proxy.logs(), '');
    await assert.rejects(request(port));
  }
});

test('disabled/invalid settings exit without listeners and never print supplied secrets', async t => {
  const f = fixture(t);
  for (const patch of [{ WP_ORCA: '0' }, { PARTNER_INTERNAL_ORIGIN: '' }, { PARTNER_INTERNAL_ORIGIN: 'https://user:secret@example.test' }, { PARTNER_INTERNAL_ORIGIN: 'http://example.test/path' }, { PARTNER_INTERNAL_ORIGIN: 'http://example.test?secret=x' }, { WP_DESKTOP_MCP_PROXY_PORT: '0' }, { WP_DESKTOP_MCP_PROXY_PORT: '65536' }]) {
    const r = spawnSync(process.execPath, [path.join(f.root, 'bin/wp-desktop-mcp-proxy.mjs')], { env: { ...f.env, ...patch }, encoding: 'utf8', timeout: 2000 });
    assert.equal(r.error, undefined); assert.ok(!r.stdout.includes('secret')); assert.ok(!r.stderr.includes('secret'));
  }
  fs.writeFileSync(path.join(f.org, 'organization.json'), '{"desktop":{"enabled":false}}');
  const r = spawnSync(process.execPath, [path.join(f.root, 'bin/wp-desktop-mcp-proxy.mjs')], { env: f.env, timeout: 2000 }); assert.equal(r.status, 0);
});

test('WP_DESKTOP_ENABLED enables desktop MCP when organization has no desktop block', t => {
  const f = fixture(t); fs.writeFileSync(path.join(f.org, 'organization.json'), '{}');
  const check = spawnSync(process.execPath, [path.join(f.root, 'bin/wp-desktop-mcp-proxy.mjs'), '--check'], { env: { ...f.env, WP_DESKTOP_ENABLED: '1' }, encoding: 'utf8' });
  assert.equal(check.status, 0); assert.match(check.stdout, /127\.0\.0\.1:18760\/mcp/);
  fs.mkdirSync(path.join(f.home, '.codex')); fs.writeFileSync(path.join(f.home, '.codex/config.toml'), ''); fs.writeFileSync(path.join(f.home, '.claude.json'), '{}');
  const start = spawnSync(process.execPath, [path.join(f.root, 'bin/wp-mcp-start.mjs')], { env: { ...f.env, WP_DESKTOP_ENABLED: '1', WP_ORCA: '0' }, encoding: 'utf8' });
  assert.equal(start.status, 0, start.stderr); assert.match(fs.readFileSync(path.join(f.home, '.claude.json'), 'utf8'), /workpartner-desktop/);
});

test('assembled engine startup migrates both engines idempotently, preserves custom bytes and restores legacy headersHelper', t => {
  const f = fixture(t); fs.mkdirSync(path.join(f.home, '.codex'));
  const personal = '# personal config\r\n[mcp_servers.mine]\r\nurl = "http://example.test/mcp"\r\n';
  fs.writeFileSync(path.join(f.home, '.codex/config.toml'), personal);
  const claude = '{\r\n "mcpServers": {"mine" : {"command": "custom"}}, "other": [ 1, 2 ]\r\n}\r\n'; fs.writeFileSync(path.join(f.home, '.claude.json'), claude);
  const start = patch => { const r = spawnSync(process.execPath, [path.join(f.root, 'bin/wp-mcp-start.mjs')], { env: { ...f.env, ...patch }, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  const readClaude = () => fs.readFileSync(path.join(f.home, '.claude.json'), 'utf8');
  const readCodex = () => fs.readFileSync(path.join(f.home, '.codex/config.toml'), 'utf8');
  start({ WP_ORCA: '0' }); assert.match(JSON.parse(readClaude()).mcpServers['workpartner-desktop'].headersHelper, /wp-desktop-mcp-headers.py$/); assert.equal(readCodex(), personal);
  start({ WP_DESKTOP_MCP_PROXY_PORT: '18761' });
  const before = [readClaude(), readCodex()];
  assert.deepEqual(JSON.parse(before[0]).mcpServers['workpartner-desktop'], { type: 'http', url: 'http://127.0.0.1:18761/mcp', alwaysLoad: true });
  assert.ok(before[0].includes('"mine" : {"command": "custom"}')); assert.ok(before[0].includes('"other": [ 1, 2 ]'));
  assert.ok(before[1].startsWith(personal)); assert.match(before[1], /\[mcp_servers.workpartner-desktop\]\nurl = "http:\/\/127.0.0.1:18761\/mcp"/);
  assert.doesNotMatch(before.join(''), /bearer_token_env_var|headersHelper|Authorization/);
  start({ WP_DESKTOP_MCP_PROXY_PORT: '18761' }); assert.deepEqual([readClaude(), readCodex()], before);
  start({ WP_ORCA: '0' }); assert.match(JSON.parse(readClaude()).mcpServers['workpartner-desktop'].headersHelper, /wp-desktop-mcp-headers.py$/); assert.equal(readCodex(), personal);
  fs.writeFileSync(path.join(f.org, 'organization.json'), '{"desktop":{"enabled":false}}'); start({}); assert.equal(readCodex(), personal); assert.equal(JSON.parse(readClaude()).mcpServers['workpartner-desktop'], undefined);
});
