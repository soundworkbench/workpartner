import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createOrcaGateway } from '../orca.mjs';
import { allowedUpgradeOrigin } from '../ws-origin.mjs';

function fixture({ user = { slug: 'alice' }, enabled = true } = {}) {
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'orca-gateway-')), 'desktop.json');
  const calls = [];
  const logs = [];
  const organization = { features: { orca: { enabled, users: ['alice'], port: 6768 } }, server: { publicHost: 'workspace.test', publicOrigin: 'https://workspace.test' }, runtime: { uid: 1001, stateDirectory: os.tmpdir() } };
  const runtime = { address: async () => ({ host: '127.0.0.1', port: 6768 }), exec: async (_slug, cmd) => { calls.push(cmd); return { exitCode: 0, stdout: JSON.stringify({ webClientUrl: 'https://workspace.test/_wp/orca/web-index.html#pairing=opaque', pairingUrl: 'wss://workspace.test/opaque' }) }; } };
  const gateway = createOrcaGateway({ organization, runtime, userFor: () => ({ user }), stateFile, log: message => logs.push(message) });
  const request = (url, options = {}) => ({ method: options.method || 'GET', url, headers: options.headers || {} });
  const response = () => ({ status: 0, headers: {}, body: '', writeHead(status, headers) { this.status = status; this.headers = headers; }, end(body = '') { this.body = String(body); } });
  return { gateway, calls, logs, request, response, stateFile, users: [user], organization, runtime };
}

async function proxyFixture(t, options) {
  const f = fixture(options);
  t.after(() => fs.rmSync(path.dirname(f.stateFile), { recursive: true, force: true }));
  const requests = [];
  let status = 200;
  const listen = server => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address()));
    t.after(() => new Promise(done => server.close(done)));
  });
  const upstream = await listen(http.createServer((req, res) => {
    requests.push({ url: req.url, method: req.method, headers: req.headers });
    res.writeHead(status, { 'cache-control': 'public, max-age=60', 'set-cookie': 'upstream=test', 'x-content-type-options': 'invalid' });
    req.resume();
    res.end('upstream response');
  }));
  f.runtime.address = async () => ({ host: upstream.address, port: upstream.port });
  const gateway = await listen(http.createServer((req, res) => {
    f.gateway.handle(req, res, new URL(req.url, 'https://workspace.test'), f.users).catch(error => res.destroy(error));
  }));
  const request = (url, { method = 'GET', headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: gateway.address, port: gateway.port, path: url, method,
      headers: { host: 'workspace.test', cookie: 'wp_sid=test', origin: 'https://workspace.test', ...headers } }, res => {
      res.resume();
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
  return { request, requests, setStatus(value) { status = value; } };
}

test('hashed assets allow private immutable caching only for GET/HEAD successes and revalidation', async t => {
  const f = await proxyFixture(t);
  for (const method of ['GET', 'HEAD']) {
    for (const status of [200, 304]) {
      f.setStatus(status);
      const out = await f.request('/_wp/orca/assets/app-AbCd1234.js', { method });
      assert.equal(out.status, status);
      assert.equal(out.headers['cache-control'], 'private, max-age=31536000, immutable');
      assert.equal(out.headers['x-content-type-options'], 'nosniff');
      assert.equal(out.headers['set-cookie'], undefined);
      const upstream = f.requests.at(-1);
      assert.equal(upstream.url, '/assets/app-AbCd1234.js');
      assert.equal(upstream.method, method);
      assert.equal(upstream.headers['cache-control'], undefined);
      assert.equal(upstream.headers.cookie, undefined);
      assert.notEqual(upstream.headers.host, 'workspace.test');
    }
  }
  f.setStatus(200);
  const out = await f.request('/_wp/orca/assets/app-AbCd1234.css?v=1', { headers: { 'cache-control': 'max-age=0' } });
  assert.equal(out.headers['cache-control'], 'private, max-age=31536000, immutable');
  assert.equal(f.requests.at(-1).headers['cache-control'], 'max-age=0');
  assert.equal(f.requests.at(-1).url, '/assets/app-AbCd1234.css?v=1');
});

test('hashed asset errors and other non-200/304 responses remain no-store', async t => {
  const f = await proxyFixture(t);
  for (const method of ['GET', 'HEAD']) {
    for (const status of [206, 302, 404, 500]) {
      f.setStatus(status);
      const out = await f.request('/_wp/orca/assets/app-AbCd1234.js', { method });
      assert.equal(out.status, status);
      assert.equal(out.headers['cache-control'], 'no-store');
      assert.equal(out.headers['x-content-type-options'], 'nosniff');
      assert.equal(out.headers['set-cookie'], undefined);
    }
  }
});

test('HTML, unhashed files, nested paths and non-read methods force no-store upstream and downstream', async t => {
  const f = await proxyFixture(t);
  for (const [method, url] of [
    ['GET', '/_wp/orca/'], ['GET', '/_wp/orca/web-index.html'],
    ['GET', '/_wp/orca/assets/nohash.js'], ['GET', '/_wp/orca/assets/app-Ab123.js'],
    ['GET', '/_wp/orca/assets/app-AbCd1234.html'], ['GET', '/_wp/orca/assets/app-AbCd1234.js.map'],
    ['GET', '/_wp/orca/assets/nested/app-AbCd1234.js'], ['GET', '/_wp/orca/other/app-AbCd1234.js'],
    ['POST', '/_wp/orca/assets/app-AbCd1234.js'], ['PUT', '/_wp/orca/assets/app-AbCd1234.js'],
  ]) {
    for (const status of [200, 304]) {
      f.setStatus(status);
      const out = await f.request(url, { method, headers: { 'cache-control': 'public, max-age=60' } });
      assert.equal(out.status, status);
      assert.equal(out.headers['cache-control'], 'no-store', `${method} ${url}`);
      assert.equal(out.headers['x-content-type-options'], 'nosniff');
      assert.equal(out.headers['set-cookie'], undefined);
      assert.equal(f.requests.at(-1).headers['cache-control'], 'no-store');
      assert.equal(f.requests.at(-1).headers.cookie, undefined);
      assert.notEqual(f.requests.at(-1).headers.host, 'workspace.test');
    }
  }
});

test('pairing, desktop endpoints and traversal attempts remain no-store without HTTP proxying', async t => {
  const f = await proxyFixture(t);
  for (const [method, url, status] of [
    ['GET', '/_wp/orca/open', 200], ['POST', '/_wp/orca/pair', 200],
    ['GET', '/_wp/orca/desktop', 200], ['POST', '/_wp/orca/desktop/pair', 200],
    ['POST', '/_wp/orca/desktop/generate', 200], ['POST', '/_wp/orca/desktop/revoke', 200],
    ['GET', '/_wp/orca-d/invalid/assets/app-AbCd1234.js', 404],
    ['GET', '/_wp/orca/assets/../app-AbCd1234.js', 404],
    ['GET', '/_wp/orca/assets/%252e%252e/app-AbCd1234.js', 404],
  ]) {
    const out = await f.request(url, { method });
    assert.equal(out.status, status, url);
    assert.equal(out.headers['cache-control'], 'no-store', url);
    assert.equal(out.headers['x-content-type-options'], 'nosniff');
  }
  assert.equal(f.requests.length, 0);
});

test('hashed assets still require an admitted session and never cache access failures', async t => {
  for (const [options, status] of [[{ user: null }, 302], [{ enabled: false }, 403]]) {
    const f = await proxyFixture(t, options);
    const out = await f.request('/_wp/orca/assets/app-AbCd1234.js');
    assert.equal(out.status, status);
    assert.equal(out.headers['cache-control'], 'no-store');
    assert.equal(out.headers['x-content-type-options'], 'nosniff');
    assert.equal(f.requests.length, 0);
  }
});

test('Orca requires a session and gives disabled users a clear page', async () => {
  const f = fixture();
  const noSession = createOrcaGateway({ organization: f.organization, runtime: f.runtime, userFor: () => ({ user: null }), stateFile: f.stateFile });
  const login = f.response(); await noSession.handle(f.request('/_wp/orca/open'), login, new URL('https://workspace.test/_wp/orca/open'), f.users);
  assert.equal(login.status, 302);
  const off = fixture({ enabled: false }); const denied = off.response();
  await off.gateway.handle(off.request('/_wp/orca/open'), denied, new URL('https://workspace.test/_wp/orca/open'), off.users);
  assert.equal(denied.status, 403); assert.match(denied.body, /尚未开通/);
});

test('anonymous page requests redirect and API requests return login JSON', async () => {
  const f = fixture();
  const noSession = createOrcaGateway({ organization: f.organization, runtime: f.runtime, userFor: () => ({ user: null }), stateFile: f.stateFile });
  const head = f.response();
  await noSession.handle(f.request('/_wp/orca/web-index.html', { method: 'HEAD' }), head, new URL('https://workspace.test/_wp/orca/web-index.html'), f.users);
  assert.equal(head.status, 302); assert.equal(head.headers.location, '/_wp/login?next=%2F_wp%2Forca%2Fweb-index.html');
  const post = f.response();
  await noSession.handle(f.request('/_wp/orca/pair', { method: 'POST' }), post, new URL('https://workspace.test/_wp/orca/pair'), f.users);
  assert.equal(post.status, 401); assert.equal(post.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(post.body), { error: 'login_required', login: '/_wp/login?next=%2F_wp%2Forca%2Fpair' });
});

async function openPage({ replies = [], stored = {} } = {}) {
  const f = fixture(), out = f.response();
  await f.gateway.handle(f.request('/_wp/orca/open'), out, new URL('https://workspace.test/_wp/orca/open'), f.users);
  assert.equal(out.headers['cache-control'], 'no-store');
  assert.equal(out.headers['x-content-type-options'], 'nosniff');
  assert.match(out.body, /<button[^>]*hidden>重试<\/button>/);
  const values = new Map(Object.entries(stored)), requests = [], timers = [];
  const message = {}, button = { hidden: true, addEventListener(_event, handler) { this.click = handler; } };
  const location = {};
  vm.runInNewContext(out.body.match(/<script>([\s\S]*?)<\/script>/)[1], {
    document: { querySelector: selector => selector === 'p' ? message : button }, location,
    localStorage: { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) },
    fetch: async (url, options) => {
      requests.push({ url, options });
      const reply = replies.shift() ?? { status: 503 };
      if (reply instanceof Error) throw reply;
      return { status: reply.status, json: async () => reply.value };
    },
    setTimeout: (callback, delay) => timers.push({ callback, delay }),
  });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  return { location, values, requests, timers, message, button, settle };
}

test('open page retries 503 and network failures every two seconds, then pairs', async () => {
  const page = await openPage({ replies: [{ status: 503 }, new TypeError('offline'),
    { status: 200, value: { webClientUrl: '/_wp/orca/web-index.html#pairing=test' } }],
    stored: { 'wp.orca.pairedFor': 'other', 'orca.web.runtimeEnvironment.v1': 'old' } });
  for (let i = 0; i < 2; i++) {
    assert.match(page.message.textContent, /正在准备/);
    assert.equal(page.button.hidden, true);
    const timer = page.timers.shift(); assert.equal(timer.delay, 2000);
    timer.callback(); await page.settle();
  }
  assert.equal(page.requests.length, 3);
  assert.equal(page.requests[0].url, '/_wp/orca/pair');
  assert.equal(page.requests[0].options.method, 'POST');
  assert.equal(page.requests[0].options.credentials, 'same-origin');
  assert.equal(page.requests[0].options.headers['x-requested-with'], 'fetch');
  assert.equal(page.location.href, '/_wp/orca/web-index.html#pairing=test');
  assert.equal(page.values.get('wp.orca.pairedFor'), 'alice');
  assert.equal(page.values.has('orca.web.runtimeEnvironment.v1'), false);
});

test('open page stops after fifteen retries and its button starts a fresh attempt', async () => {
  const page = await openPage();
  // Clicking while an automatic retry is pending must not create another loop.
  await page.button.click();
  assert.equal(page.requests.length, 1);
  for (let i = 0; i < 15; i++) {
    assert.equal(page.timers.length, 1);
    page.timers.shift().callback(); await page.settle();
  }
  assert.equal(page.requests.length, 16);
  assert.equal(page.timers.length, 0);
  assert.equal(page.button.hidden, false);
  assert.match(page.message.textContent, /点击“重试”/);
  void page.button.click(); await page.settle();
  assert.equal(page.requests.length, 17);
  assert.equal(page.button.hidden, true);
  assert.equal(page.timers.length, 1);
});

test('open page reuses only this user pairing and redirects an expired session to login', async () => {
  const paired = await openPage({ stored: { 'wp.orca.pairedFor': 'alice', 'orca.web.runtimeEnvironment.v1': 'saved' } });
  assert.equal(paired.location.href, '/_wp/orca/'); assert.equal(paired.requests.length, 0);
  const login = await openPage({ replies: [{ status: 401, value: { login: '/_wp/login?next=orca' } }] });
  assert.equal(login.location.href, '/_wp/login?next=orca'); assert.equal(login.timers.length, 0);
  const missingRuntime = await openPage({ stored: { 'wp.orca.pairedFor': 'alice' } });
  assert.equal(missingRuntime.requests.length, 1);
});

test('open page offers manual retry immediately on non-503 or malformed success', async () => {
  for (const status of [401, 403, 500, 200]) {
    const page = await openPage({ replies: [{ status }] });
    assert.equal(page.button.hidden, false);
    assert.equal(page.timers.length, 0);
    assert.equal(page.location.href, undefined);
  }
});

test('WebSocket Origin policy accepts the gateway and desktop app origins only', () => {
  const options = { publicOrigin: 'https://workspace.test', isPreviewHost: host => host === 'preview.example.test' };
  assert.equal(allowedUpgradeOrigin(undefined, options), true);
  assert.equal(allowedUpgradeOrigin('https://workspace.test', options), true);
  assert.equal(allowedUpgradeOrigin('https://preview.example.test', options), false);
  assert.equal(allowedUpgradeOrigin('https://other.example.test', options), false);
  assert.equal(allowedUpgradeOrigin('https://workspace.test', { ...options, desktop: true }), true);
  assert.equal(allowedUpgradeOrigin('file://orca/index.html', { ...options, desktop: true }), true);
  assert.equal(allowedUpgradeOrigin('null', { ...options, desktop: true }), true);
  assert.equal(allowedUpgradeOrigin('https://preview.example.test', { ...options, desktop: true }), false);
  assert.equal(allowedUpgradeOrigin('https://other.example.test', { ...options, desktop: true }), false);
});

test('wildcard organization admission enables any valid user slug', () => {
  const f = fixture(); f.organization.features.orca.users = ['*'];
  assert.equal(f.gateway.enabledFor({ slug: 'bob' }), true);
});

test('pair uses the container user and returns only pair fields', async () => {
  const f = fixture(); const out = f.response();
  assert.equal(await f.gateway.handle(f.request('/_wp/orca/pair', { method: 'POST', headers: { origin: 'https://workspace.test' } }), out, new URL('https://workspace.test/_wp/orca/pair'), f.users), true);
  assert.equal(out.status, 200); assert.deepEqual(JSON.parse(out.body), { webClientUrl: 'https://workspace.test/_wp/orca/web-index.html#pairing=opaque', pairingUrl: 'wss://workspace.test/opaque' });
  assert.deepEqual(f.calls[0].slice(0, 2), ['orca', 'pair']); assert.equal(f.calls[0].at(-1), '--json');
});

test('pair failure logs only the user, action, and CLI status', async () => {
  const f = fixture();
  const secret = 'wss://workspace.test/_wp/orca/#pairing=do-not-log';
  f.runtime.exec = async () => ({ exitCode: 7, stdout: JSON.stringify({ error: { code: 'runtime_unavailable', message: secret } }) });
  const out = f.response();
  await f.gateway.handle(f.request('/_wp/orca/pair', { method: 'POST', headers: { origin: 'https://workspace.test' } }), out, new URL('https://workspace.test/_wp/orca/pair'), f.users);
  assert.equal(out.status, 503);
  assert.equal(f.logs.length, 1);
  assert.match(f.logs[0], /user=alice action=pair status=exit:7/);
  assert.doesNotMatch(f.logs[0], /do-not-log|runtime_unavailable/);
});

test('pair rejects a JSON null result and logs a safe invalid-json status', async () => {
  const f = fixture();
  f.runtime.exec = async () => ({ exitCode: 0, stdout: 'null' });
  const out = f.response();
  await f.gateway.handle(f.request('/_wp/orca/pair', { method: 'POST', headers: { origin: 'https://workspace.test' } }), out, new URL('https://workspace.test/_wp/orca/pair'), f.users);
  assert.equal(out.status, 503);
  assert.equal(f.logs.length, 1);
  assert.match(f.logs[0], /user=alice action=pair status=invalid_json/);
  assert.doesNotMatch(f.logs[0], /null/);
});

test('completed pages are terminal and revoke is POST-only with CSRF', async () => {
  const f = fixture();
  const page = f.response();
  assert.equal(await f.gateway.handle(f.request('/_wp/orca/open'), page, new URL('https://workspace.test/_wp/orca/open'), f.users), true);
  const get = f.response();
  assert.equal(await f.gateway.handle(f.request('/_wp/orca/desktop/revoke'), get, new URL('https://workspace.test/_wp/orca/desktop/revoke'), f.users), true);
  assert.equal(get.status, 404);
  const badPost = f.response();
  assert.equal(await f.gateway.handle(f.request('/_wp/orca/desktop/revoke', { method: 'POST' }), badPost, new URL('https://workspace.test/_wp/orca/desktop/revoke'), f.users), true);
  assert.equal(badPost.status, 403);
});

test('desktop pair and generate are POST-only, CSRF-protected, and the page uses same-origin credentials', async () => {
  const f = fixture();
  const get = f.response();
  await f.gateway.handle(f.request('/_wp/orca/desktop/pair'), get, new URL('https://workspace.test/_wp/orca/desktop/pair'), f.users);
  assert.equal(get.status, 405); assert.equal(f.calls.length, 0);
  const bad = f.response();
  await f.gateway.handle(f.request('/_wp/orca/desktop/generate', { method: 'POST', headers: { origin: 'https://evil.example' } }), bad, new URL('https://workspace.test/_wp/orca/desktop/generate'), f.users);
  assert.equal(bad.status, 403); assert.equal(f.calls.length, 0);
  const page = f.response();
  await f.gateway.handle(f.request('/_wp/orca/desktop'), page, new URL('https://workspace.test/_wp/orca/desktop'), f.users);
  assert.match(page.body, /credentials:'same-origin'/); assert.match(page.body, /desktop\/pair/); assert.doesNotMatch(page.body, /orca:\/\/pair|opaque/);
  assert.match(page.body, /作废并重新生成/);
  assert.match(page.body, /已作废，生成新链接失败，请重试/);
  assert.match(page.body, /const revoked=await fetch\('\/\_wp\/orca\/desktop\/revoke'/);
  assert.match(page.body, /if\(!revoked\.ok\).*await create\(\)/s);
});

test('desktop secret state contains only a hash, valid secret HTTP is always 404, and pair failure keeps old state', async () => {
  const f = fixture(); const page = f.response();
  await f.gateway.handle(f.request('/_wp/orca/desktop/pair', { method: 'POST', headers: { origin: 'https://workspace.test' } }), page, new URL('https://workspace.test/_wp/orca/desktop/pair'), f.users);
  const endpoint = f.calls[0][3];
  const secret = endpoint.match(/_wp\/orca-d\/([A-Za-z0-9_-]+)\//)[1];
  const saved = fs.readFileSync(f.stateFile, 'utf8'); assert.doesNotMatch(saved, /opaque|wss:|pairing/); assert.match(saved, /"hash":"[a-f0-9]{64}"/);
  const secretPage = f.response(); await f.gateway.handle(f.request(`/_wp/orca-d/${secret}/web-index.html`), secretPage, new URL(`https://workspace.test/_wp/orca-d/${secret}/web-index.html`), f.users);
  assert.equal(secretPage.status, 404); assert.equal(secretPage.body, '');
  const before = fs.readFileSync(f.stateFile, 'utf8');
  f.runtime.exec = async () => ({ exitCode: 1, stdout: '' });
  const failed = f.response(); await f.gateway.handle(f.request('/_wp/orca/desktop/pair', { method: 'POST', headers: { origin: 'https://workspace.test' } }), failed, new URL('https://workspace.test/_wp/orca/desktop/pair'), f.users);
  assert.equal(failed.status, 503); assert.equal(fs.readFileSync(f.stateFile, 'utf8'), before);
  for (const url of ['/_wp/orca-d/wrong/', '/_wp/orca/%252e%252e/me']) { const out = f.response(); await f.gateway.handle(f.request(url), out, new URL(`https://workspace.test${url}`), f.users); assert.equal(out.status, 404); }
});

test('websocket upgrade without a session is closed before reaching a container', async () => {
  const f = fixture(); const noSession = createOrcaGateway({ organization: f.organization, runtime: f.runtime, userFor: () => ({ user: null }), stateFile: f.stateFile }); let closed = false;
  await noSession.upgrade(f.request('/_wp/orca/websocket'), { destroy() { closed = true; }, on() {} }, Buffer.alloc(0), f.users);
  assert.equal(closed, true);
});
