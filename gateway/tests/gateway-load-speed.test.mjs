import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable, Writable } from 'node:stream';
import { brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { createFeishuBot } from '../feishu-bot.mjs';
import { createFeishuOnboarding } from '../feishu-onboarding.mjs';
import { createMarketTools } from '../market-tools.mjs';
import { clientResponse } from '../client-response.mjs';
import { compressible, encodingFor, jsonResponse, mergeVary } from '../compress.mjs';
import { aionuiEtag, aionuiResponseHeaders, immutableAsset } from '../aionui.mjs';
import { gatewayFixture } from '../../tools/perf/gateway-fixture.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const user = { slug: 'one', unionId: 'one', backend: 'aionui' };
const post = { origin: 'https://test', 'content-type': 'application/json' };
async function call(handler, route, headers = {}, method = 'GET', body = {}) {
  const req = Readable.from(method === 'POST' ? [Buffer.from(JSON.stringify(body))] : []);
  Object.assign(req, { method, url: route, headers: { cookie: 'one', ...headers } });
  let status, responseHeaders, raw;
  await handler(req, { writeHead: (s, h) => { status = s; responseHeaders = h; }, end: b => { raw = b; } }, new URL(route, 'https://test'));
  const encoding = responseHeaders?.['content-encoding'];
  const decoded = raw === undefined ? undefined : encoding === 'br' ? brotliDecompressSync(raw).toString('utf8')
    : encoding === 'gzip' ? gunzipSync(raw).toString('utf8') : (Buffer.isBuffer(raw) ? raw.toString('utf8') : raw);
  return { status, headers: responseHeaders, raw, body: decoded, data: decoded ? JSON.parse(decoded) : undefined };
}
const agent = { id: 's12345678', kind: 'sub', name: '助手', setup: 'connected' };

test('static ETags change with image ID and exclude dynamic routes', () => {
  const req = { method: 'GET', url: '/index.html', headers: {} };
  assert.notEqual(aionuiEtag('sha256:v1', req), aionuiEtag('sha256:v2', req));
  assert.equal(aionuiEtag('sha256:v1', { ...req, url: '/api/data' }), null);
  assert.equal(aionuiEtag('sha256:v1', { ...req, method: 'POST' }), null);
});

function botsFixture() {
  let now = 0, revision = 1, gate, failure, subAllowed = true, setup = 'unconnected';
  const calls = [];
  const handler = createFeishuBot({ organization: { server: { publicOrigin: 'https://test' }, runtime: { uid: 1 } },
    organizationData: () => ({ features: { feishuBot: true }, feishuBot: { allow: ['*'], subAgents: { allow: subAllowed ? ['*'] : [] } } }),
    authenticate: req => ({ ...user, slug: req.headers.cookie }), now: () => now, cacheEnabled: true,
    runtime: { exec: async (slug, args) => {
      calls.push({ slug, args });
      if (args.includes('info')) {
        const value = { ok: true, bots: [{ appId: 'cli_main', name: `v${revision}` }], agents: [agent] };
        if (gate) await gate.promise;
        if (failure === 'exec') throw new Error('exec failed');
        return { exitCode: 0, stdout: failure === 'invalid' ? '{"ok":true}' : JSON.stringify(value) };
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, agent, status: setup }) };
    } } });
  return { handler, calls, get: (route = '/_wp/feishu-bot/bots', headers) => call(handler, route, headers),
    set time(v) { now = v; }, set revision(v) { revision = v; }, set gate(v) { gate = v; }, set failure(v) { failure = v; },
    set setup(v) { setup = v; }, denySub() { subAllowed = false; } };
}

for (const initial of [undefined, 'waiting', 'connected']) test(`setup connected invalidates bots immediately after ${initial}`, async () => {
  const f = botsFixture(), route = '/_wp/feishu-bot/agents/s12345678/setup';
  if (initial) { f.setup = initial; await f.get(route); }
  await f.get(); await f.get(undefined, { cookie: 'two' });
  f.revision = 2; f.setup = 'connected';
  assert.equal((await f.get()).data.bots[0].name, 'v1');
  assert.equal((await f.get(route)).data.status, 'connected');
  assert.equal((await f.get()).data.bots[0].name, 'v2');
  assert.equal((await f.get(undefined, { cookie: 'two' })).data.bots[0].name, 'v1');
});

test('setup state changes invalidate only their user; unchanged polling retains bots cache', async () => {
  const f = botsFixture(), route = '/_wp/feishu-bot/agents/s12345678/setup';
  f.setup = 'waiting'; await f.get(route); await f.get();
  await f.get(undefined, { cookie: 'two' });
  // Another agent's observation must not overwrite this agent's last status.
  f.setup = 'expired'; await f.get('/_wp/feishu-bot/agents/s87654321/setup'); await f.get();
  f.revision = 2; f.setup = 'waiting'; await f.get(route);
  assert.equal((await f.get()).data.bots[0].name, 'v1');
  f.setup = 'expired'; assert.equal((await f.get(route)).data.status, 'expired');
  assert.equal((await f.get()).data.bots[0].name, 'v2');
  assert.equal((await f.get(undefined, { cookie: 'two' })).data.bots[0].name, 'v1');
});

test('setup connected discards an in-flight stale bots result', async () => {
  const f = botsFixture(); await f.get(); f.time = 60001;
  const gate = deferred(); f.gate = gate; await f.get();
  f.setup = 'connected'; await f.get('/_wp/feishu-bot/agents/s12345678/setup');
  f.gate = null; f.revision = 2;
  assert.equal((await f.get()).data.bots[0].name, 'v2');
  gate.resolve(); await tick();
  assert.equal((await f.get()).data.bots[0].name, 'v2');
});

test('bots cache isolates users, preserves bodies and rechecks current policy', async () => {
  const f = botsFixture(), first = await f.get();
  assert.equal(first.status, 200); assert.equal(first.data.bots[0].name, 'v1');
  assert.equal((await f.get()).body, first.body); assert.equal(f.calls.length, 1);
  f.revision = 2;
  assert.equal((await f.get(undefined, { cookie: 'two' })).data.bots[0].name, 'v2');
  assert.equal((await f.get()).data.bots[0].name, 'v1'); assert.equal(f.calls.length, 2);
  f.denySub(); assert.deepEqual((await f.get()).data.agents, []); assert.equal(f.calls.length, 2);
});

test('bots stale cache responds first, coalesces background refresh without --refresh, and waits after five minutes', async () => {
  const f = botsFixture(); await f.get(); f.time = 60001; f.revision = 2;
  const gate = deferred(); f.gate = gate;
  assert.equal((await f.get()).data.bots[0].name, 'v1');
  assert.equal((await f.get()).data.bots[0].name, 'v1'); assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].args.includes('--refresh'), false, 'background SWR must not pass --refresh');
  gate.resolve(); await tick(); f.gate = null;
  assert.equal((await f.get()).data.bots[0].name, 'v2');
  f.time = 360002; f.revision = 3; const next = deferred(); f.gate = next;
  let returned = false; const response = f.get().then(r => { returned = true; return r; });
  await tick(); assert.equal(returned, false); assert.equal(f.calls.length, 3);
  assert.equal(f.calls[2].args.includes('--refresh'), false, 'expired cache fetch must not pass --refresh');
  next.resolve(); assert.equal((await response).data.bots[0].name, 'v3');
});

test('explicit refresh=1 passes --refresh and bypasses in-flight background SWR', async () => {
  let now = 0, swrGate = deferred(), refreshGate = deferred();
  const calls = [];
  const handler = createFeishuBot({
    organization: { server: { publicOrigin: 'https://test' }, runtime: { uid: 1 } },
    organizationData: () => ({ features: { feishuBot: true }, feishuBot: { allow: ['*'], subAgents: { allow: ['*'] } } }),
    authenticate: req => ({ ...user, slug: req.headers.cookie }), now: () => now, cacheEnabled: true,
    runtime: { exec: async (slug, args) => {
      calls.push({ slug, args });
      if (calls.length === 1) return { exitCode: 0, stdout: JSON.stringify({ ok: true, bots: [{ appId: 'cli_main', name: 'v1' }], agents: [agent] }) };
      if (!args.includes('--refresh')) {
        await swrGate.promise;
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, bots: [{ appId: 'cli_main', name: 'v2-swr' }], agents: [agent] }) };
      }
      await refreshGate.promise;
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, bots: [{ appId: 'cli_main', name: 'v3-refresh' }], agents: [agent] }) };
    } },
  });
  assert.equal((await call(handler, '/_wp/feishu-bot/bots')).data.bots[0].name, 'v1');
  assert.equal(calls[0].args.includes('--refresh'), false);

  // 60-300s triggers background SWR without --refresh.
  now = 60001;
  assert.equal((await call(handler, '/_wp/feishu-bot/bots')).data.bots[0].name, 'v1');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].args.includes('--refresh'), false);

  // Explicit refresh=1 during in-flight SWR must launch a --refresh exec instead of coalescing.
  const explicit = call(handler, '/_wp/feishu-bot/bots?refresh=1');
  await tick();
  assert.equal(calls.length, 3);
  assert.equal(calls[2].args.includes('--refresh'), true);

  // An ordinary expired request can still reuse the in-flight --refresh task.
  now = 400000;
  const reused = call(handler, '/_wp/feishu-bot/bots');
  await tick();
  assert.equal(calls.length, 3);

  refreshGate.resolve();
  assert.equal((await explicit).data.bots[0].name, 'v3-refresh');
  assert.equal((await reused).data.bots[0].name, 'v3-refresh');

  // Late SWR resolution must not overwrite fresher explicit refresh result.
  swrGate.resolve(); await tick();
  assert.equal((await call(handler, '/_wp/feishu-bot/bots')).data.bots[0].name, 'v3-refresh');
});

test('feishu-bot invalidation clears cached feishu-onboarding state via bidirectional callback', async () => {
  let onboardingStatus = 'unconnected', onboardingCalls = 0, setup = 'waiting';
  const onboarding = createFeishuOnboarding({
    authenticate: req => ({ ...user, slug: req.headers.cookie }), origin: 'https://test',
    execute: async () => { onboardingCalls++; return { status: onboardingStatus }; },
  });
  const bot = createFeishuBot({
    organization: { server: { publicOrigin: 'https://test' }, runtime: { uid: 1 } },
    organizationData: () => ({ features: { feishuBot: true }, feishuBot: { allow: ['*'], subAgents: { allow: ['*'] } } }),
    authenticate: req => ({ ...user, slug: req.headers.cookie }), cacheEnabled: true,
    invalidated: slug => onboarding.invalidate(slug),
    runtime: { exec: async (_slug, args) => ({
      exitCode: 0, stdout: JSON.stringify(args.includes('info') ? { ok: true, bots: [{ appId: 'cli_main', name: 'v1' }], agents: [agent] } : { ok: true, agent, status: setup }),
    }) },
  });

  // Prime unconnected cache for user one and user two.
  assert.equal((await call(onboarding, '/_wp/aionui/feishu/status')).data.status, 'unconnected');
  assert.equal((await call(onboarding, '/_wp/aionui/feishu/status', { cookie: 'two' })).data.status, 'unconnected');
  assert.equal(onboardingCalls, 2);

  // Write operation on feishu-bot invalidates onboarding cache for user one only.
  onboardingStatus = 'connected';
  assert.equal((await call(bot, '/_wp/feishu-bot/reconnect', post, 'POST')).status, 200);
  assert.equal((await call(onboarding, '/_wp/aionui/feishu/status')).data.status, 'connected');
  assert.equal((await call(onboarding, '/_wp/aionui/feishu/status', { cookie: 'two' })).data.status, 'unconnected');
  assert.equal(onboardingCalls, 3);

  // Setup state change on feishu-bot also invalidates onboarding cache.
  onboardingStatus = 'unconnected';
  assert.equal((await call(bot, '/_wp/feishu-bot/agents/s12345678/setup')).data.status, 'waiting');
  assert.equal((await call(onboarding, '/_wp/aionui/feishu/status')).data.status, 'unconnected');
  assert.equal(onboardingCalls, 4);
});

for (const failure of ['exec', 'invalid']) test(`bots ${failure} failure never replaces good data or populates empty cache`, async () => {
  const f = botsFixture(); await f.get(); f.time = 60001; f.failure = failure;
  assert.equal((await f.get()).data.bots[0].name, 'v1'); await tick();
  assert.equal((await f.get('/_wp/feishu-bot/bots?refresh=1')).status, 503);
  assert.equal((await f.get()).data.bots[0].name, 'v1'); await tick();
  assert.equal((await f.get(undefined, { cookie: 'two' })).status, 503);
  f.failure = null; f.revision = 2;
  assert.equal((await f.get(undefined, { cookie: 'two' })).data.bots[0].name, 'v2');
  assert.equal((await f.get('/_wp/feishu-bot/bots?refresh=1')).data.bots[0].name, 'v2');
  const count = f.calls.length; assert.equal((await f.get()).data.bots[0].name, 'v2'); assert.equal(f.calls.length, count);
});

for (const route of ['/agents', '/agents/s12345678/rename', '/agents/s12345678/delete', '/agents/s12345678/setup', '/agents/s12345678/restart', '/reconnect']) {
  test(`bots write ${route} invalidates only its user`, async () => {
    const f = botsFixture(); await f.get(); await f.get(undefined, { cookie: 'two' }); f.revision = 2;
    const write = await call(f.handler, '/_wp/feishu-bot' + route, post, 'POST', { name: '新助手' });
    assert.equal(write.status, route === '/agents' ? 201 : 200);
    assert.equal((await f.get()).data.bots[0].name, 'v2');
    assert.equal((await f.get(undefined, { cookie: 'two' })).data.bots[0].name, 'v1');
    assert.equal(f.calls.filter(c => c.args.includes('info')).length, 3);
  });
}

test('bots write discards an in-flight stale cache result', async () => {
  const f = botsFixture(); await f.get(); f.time = 60001; const gate = deferred(); f.gate = gate;
  await f.get(); await call(f.handler, '/_wp/feishu-bot/reconnect', post, 'POST');
  f.revision = 2; f.gate = null; assert.equal((await f.get()).data.bots[0].name, 'v2');
  gate.resolve(); await tick(); assert.equal((await f.get()).data.bots[0].name, 'v2');
});

test('bots cache evicts oldest user at 500 entries', async () => {
  const f = botsFixture(); for (let i = 0; i <= 500; i++) await f.get(undefined, { cookie: `u${i}` });
  f.revision = 2;
  assert.equal((await f.get(undefined, { cookie: 'u1' })).data.bots[0].name, 'v1');
  assert.equal((await f.get(undefined, { cookie: 'u0' })).data.bots[0].name, 'v2');
  assert.equal(f.calls.length, 502);
});

function statusFixture(initial = 'connected') {
  let now = 0, state = initial, gate, fail = false;
  const calls = [];
  const handler = createFeishuOnboarding({ authenticate: req => ({ ...user, slug: req.headers.cookie }), origin: 'https://test',
    now: () => now, log: () => {}, execute: async (_u, action) => {
      calls.push(action); const value = { status: state };
      if (gate && action === 'status') await gate.promise;
      if (fail) throw new Error('failed'); return value;
    }, runtime: { exec: async () => ({ exitCode: 0, stdout: '{"ok":true}' }) } });
  return { handler, calls, get: (query = '', headers) => call(handler, '/_wp/aionui/feishu/status' + query, headers),
    start: () => call(handler, '/_wp/aionui/feishu/start', post, 'POST'),
    set time(v) { now = v; }, set state(v) { state = v; }, set gate(v) { gate = v; }, set fail(v) { fail = v; } };
}
for (const state of ['connected', 'unconnected', 'needs_identity', 'restart_failed', 'expired', 'failed']) test(`status caches ${state} for 60s per user and refresh bypasses it`, async () => {
  const f = statusFixture(state), first = await f.get(); assert.equal(first.status, 200);
  f.time = 60000; assert.equal((await f.get()).body, first.body); assert.equal(f.calls.length, 1);
  await f.get('', { cookie: 'two' }); assert.equal(f.calls.length, 2);
  f.state = 'connected'; await f.get('?refresh=1'); assert.equal(f.calls.filter(c => c === 'status').length, 3);
  f.time = 120001; await f.get(); assert.equal(f.calls.filter(c => c === 'status').length, 4);
});
for (const state of ['waiting', 'preparing', 'starting', 'needs_restart', 'restarting']) test(`status does not cache transitional ${state}`, async () => {
  const f = statusFixture(state); await f.get(); await f.get();
  assert.equal(f.calls.filter(c => c === 'status').length, 2);
});
for (const state of ['connected', 'waiting', 'unconnected']) test(`POST start invalidates status even when initial state is ${state}`, async () => {
  const f = statusFixture(state); await f.get(); assert.equal((await f.start()).status, 200);
  f.state = 'needs_identity'; assert.equal((await f.get()).data.status, 'needs_identity');
  assert.equal(f.calls.filter(c => c === 'status').length, 3);
});

test('status failed explicit refresh retains the old cached value', async () => {
  const f = statusFixture(); await f.get(); f.fail = true;
  assert.equal((await f.get('?refresh=1')).status, 503);
  assert.equal((await f.get()).data.status, 'connected'); assert.equal(f.calls.length, 2);
});

test('POST start failure still invalidates, and late status reads cannot repopulate it', async () => {
  const f = statusFixture(); await f.get(); f.fail = true;
  assert.equal((await f.start()).status, 503); f.fail = false; f.state = 'unconnected';
  assert.equal((await f.get()).data.status, 'unconnected');
  f.time = 60001; const gate = deferred(); f.gate = gate; const old = f.get(); await tick(); f.gate = null;
  f.state = 'connected'; await f.start(); gate.resolve(); await old;
  f.state = 'needs_identity'; assert.equal((await f.get()).data.status, 'needs_identity');
});

for (const [policy, expected] of [
  [undefined, 'private, max-age=31536000, immutable'],
  ['public, max-age=60', 'private, max-age=31536000, immutable'],
  ['immutable', 'private, max-age=31536000, immutable'],
  ['private', 'private'],
  ['public, no-store', 'public, no-store'],
  ['no-cache', 'no-cache'],
  ['public, no-transform', 'public, no-transform'],
]) {
  test(`immutable respects upstream policy ${policy}`, () => {
    const headers = { 'content-type': 'application/javascript', ...(policy ? { 'cache-control': policy } : {}) };
    assert.equal(aionuiResponseHeaders(headers, '"x"', 200, '/assets/app-AbCd1234%2Eimm.js?q=1')['cache-control'], expected);
    assert.equal(aionuiResponseHeaders(headers, '"x"', 200, '/assets/app-AbCd1234.js?wp=0123456789abcdef')['cache-control'], expected);
  });
}

test('immutableAsset matches .imm. assets and ?wp=<16hex> /assets/*.js only', () => {
  assert.equal(immutableAsset('/assets/app-AbCd1234.imm.js'), true);
  assert.equal(immutableAsset('/assets/app-AbCd1234.imm.css'), true);
  assert.equal(immutableAsset('/assets/index-AbCd1234.js?wp=0123456789abcdef'), true);
  assert.equal(immutableAsset('/assets/vendor.js?wp=abcdef0123456789'), true);
  for (const excluded of [
    '/assets/index-AbCd1234.js',
    '/assets/index-AbCd1234.js?wp=0123456789abcde',
    '/assets/index-AbCd1234.js?wp=0123456789abcdef0',
    '/assets/index-AbCd1234.js?wp=0123456789ABCDEF',
    '/assets/index-AbCd1234.js?wp=0123456789abcdeg',
    '/assets/index-AbCd1234.js?wp=0123456789abcdef&extra=1',
    '/assets/index-AbCd1234.css?wp=0123456789abcdef',
    '/assets/index.html?wp=0123456789abcdef',
    '/sw.js?wp=0123456789abcdef',
    '/index.html?wp=0123456789abcdef',
    '/assets/..%2Fsw.js?wp=0123456789abcdef',
    '/assets/sub/chunk.js?wp=0123456789abcdef',
    '/assets/%ZZ.imm.js',
  ]) {
    assert.equal(immutableAsset(excluded), false, excluded);
  }
});

for (const [method, status, requestUrl] of [
  ['POST', 200, '/assets/app-AbCd1234.imm.js'],
  ['POST', 200, '/assets/app-AbCd1234.js?wp=0123456789abcdef'],
  ['GET', 206, '/assets/app-AbCd1234.imm.js'],
  ['GET', 404, '/assets/app-AbCd1234.js?wp=0123456789abcdef'],
  ['GET', 200, '/assets/index-AbCd1234.js'],
  ['GET', 200, '/assets/index-AbCd1234.css?wp=0123456789abcdef'],
  ['GET', 200, '/assets/favicon.svg'],
  ['GET', 200, '/sw.js'],
  ['GET', 200, '/index.html'],
  ['GET', 200, '/assets/%ZZ.imm.js'],
]) {
  test(`immutable is excluded for ${method} ${status} ${requestUrl}`, () => {
    assert.equal(aionuiResponseHeaders({ 'content-type': 'application/javascript' }, '"x"', status, requestUrl, method)['cache-control'], 'private, no-cache');
  });
}

test('immutable is never granted for 304 responses or 200 responses missing Content-Type', () => {
  for (const route of ['/assets/index.js?wp=0123456789abcdef', '/assets/app-AbCd1234.imm.js']) {
    assert.equal(aionuiResponseHeaders({}, undefined, 304, route, 'GET')['cache-control'], 'private, no-cache', `304 empty ${route}`);
    assert.equal(aionuiResponseHeaders({ 'content-type': 'application/javascript' }, undefined, 304, route, 'GET')['cache-control'], 'private, no-cache', `304 js ${route}`);
    assert.equal(aionuiResponseHeaders({}, '"x"', 200, route, 'GET')['cache-control'], 'private, no-cache', `200 missing ct ${route}`);
    assert.equal(aionuiResponseHeaders({ 'content-type': '   ' }, '"x"', 200, route, 'GET')['cache-control'], 'private, no-cache', `200 blank ct ${route}`);
  }
});

test('immutable validates Content-Type to prevent caching SPA fallback HTML', () => {
  // SPA fallback returning 200 text/html for missing ?wp= JS must stay private, no-cache.
  assert.equal(
    aionuiResponseHeaders({ 'content-type': 'text/html; charset=utf-8' }, '"x"', 200, '/assets/missing.js?wp=0123456789abcdef')['cache-control'],
    'private, no-cache',
  );
  assert.equal(
    aionuiResponseHeaders({ 'content-type': 'application/xhtml+xml' }, '"x"', 200, '/assets/missing.js?wp=0123456789abcdef')['cache-control'],
    'private, no-cache',
  );
  assert.equal(
    aionuiResponseHeaders({ 'content-type': 'text/css' }, '"x"', 200, '/assets/missing.js?wp=0123456789abcdef')['cache-control'],
    'private, no-cache',
  );
  // Real JS MIME receives immutable strong cache.
  for (const mime of ['application/javascript', 'application/javascript; charset=utf-8', 'text/javascript', 'application/x-javascript']) {
    assert.equal(
      aionuiResponseHeaders({ 'content-type': mime }, '"x"', 200, '/assets/missing.js?wp=0123456789abcdef')['cache-control'],
      'private, max-age=31536000, immutable',
      mime,
    );
  }
  // .imm.<ext> validates matching MIME and rejects text/html.
  assert.equal(immutableAsset('/assets/app-AbCd1234.imm.js', 'application/javascript'), true);
  assert.equal(immutableAsset('/assets/app-AbCd1234.imm.js', 'text/html; charset=utf-8'), false);
  assert.equal(immutableAsset('/assets/app-AbCd1234.imm.css', 'text/css; charset=utf-8'), true);
  assert.equal(immutableAsset('/assets/app-AbCd1234.imm.css', 'text/html'), false);
  assert.equal(immutableAsset('/assets/app-AbCd1234.imm.svg', 'image/svg+xml'), true);
  assert.equal(immutableAsset('/assets/app-AbCd1234.imm.wasm', 'application/wasm'), true);
  assert.equal(immutableAsset('/assets/app-AbCd1234.imm.woff2', 'font/woff2'), true);
  assert.equal(immutableAsset('/assets/app-AbCd1234.imm.png', 'image/png'), true);
  assert.equal(immutableAsset('/assets/app-AbCd1234.imm.png', 'text/html'), false);
});

test('aionuiResponseHeaders preserves explicit upstream ETag when present', () => {
  assert.equal(aionuiResponseHeaders({ etag: '"upstream-custom"' }, '"gateway-image"', 200, '/assets/app.js').etag, '"upstream-custom"');
  assert.equal(aionuiResponseHeaders({}, '"gateway-image"', 200, '/assets/app.js').etag, '"gateway-image"');
});

test('encodingFor negotiates by q-weight with br tie-break', () => {
  assert.equal(encodingFor({ headers: { 'accept-encoding': 'gzip;q=1, br;q=0.1' } }), 'gzip');
  assert.equal(encodingFor({ headers: { 'accept-encoding': 'gzip;q=0.8, br;q=0.8' } }), 'br');
  assert.equal(encodingFor({ headers: { 'accept-encoding': 'br;q=0.9, gzip;q=0.5' } }), 'br');
  assert.equal(encodingFor({ headers: { 'accept-encoding': '*;q=0.5, br;q=0' } }), 'gzip');
});

test('mergeVary preserves wildcard * and compressible rejects obfuscated /api paths', () => {
  assert.equal(mergeVary('*', 'accept-encoding'), '*');
  assert.equal(mergeVary('cookie, *', 'accept-encoding'), '*');
  assert.equal(mergeVary('cookie', 'accept-encoding'), 'cookie, accept-encoding');
  const headers = { 'content-type': 'application/json', 'content-length': '2048' };
  for (const url of ['//api/x', '/\\api/x', '/%5capi/x', '/%5Capi/x', '/api%5cx', '/%2fapi/x', '/%61pi/x', '/%2F%41PI/x', '/api/x']) {
    assert.equal(compressible(headers, 200, { method: 'GET', url, headers: {} }, 'br'), false, url);
  }
  assert.equal(compressible(headers, 200, { method: 'GET', url: '/assets/data.json', headers: {} }, 'br'), true);
});

test('client responses isolate final bodies, cache pre-compressed buffers, and skip anonymous compression', () => {
  const request = (body, headers = {}, options) => {
    let result;
    clientResponse({ method: 'GET', url: '/_wp/preview/client.js', headers }, { writeHead: (status, headers) => { result = { status, headers }; }, end: body => { result.body = body; } }, body, { 'content-type': 'application/javascript' }, options);
    return result;
  };
  const body = 'x'.repeat(5000), first = request(body, { 'accept-encoding': 'br' });
  assert.equal(first.headers['cache-control'], 'private, no-cache');
  assert.equal(first.headers.vary, 'cookie, accept-encoding');
  assert.deepEqual(brotliDecompressSync(first.body), Buffer.from(body));
  // Repeat cold request with the same body hits the bounded pre-compressed Buffer cache.
  const cachedCold = request(body, { 'accept-encoding': 'br' });
  assert.equal(cachedCold.status, 200);
  assert.equal(cachedCold.body, first.body, 'same pre-compressed Buffer reused from cache');
  const headers = { 'accept-encoding': 'br', 'if-none-match': first.headers.etag };
  const second = request(body, headers); assert.equal(second.status, 304); assert.equal(second.body, undefined);
  assert.equal(second.headers.vary, 'cookie, accept-encoding');
  assert.equal(request('y'.repeat(5000), headers).status, 200);
  const anonymous = request(body, headers, { compress: false, cache: false });
  assert.equal(anonymous.status, 200);
  assert.equal(anonymous.headers['cache-control'], 'no-store');
  assert.equal(anonymous.headers.etag, undefined);
  assert.equal(anonymous.headers['content-encoding'], undefined);
  // Bounded cache eviction at 64 entries does not break correctness.
  for (let i = 0; i < 70; i++) {
    const unique = `// script-${i}-` + 'z'.repeat(1500);
    const reply = request(unique, { 'accept-encoding': 'gzip' });
    assert.equal(reply.headers['content-encoding'], 'gzip');
    assert.deepEqual(gunzipSync(reply.body), Buffer.from(unique));
  }
});

test('jsonResponse negotiates br/gzip for payloads >= 1024B and preserves headers and exemptions', () => {
  const send = (data, reqHeaders = {}, resHeaders = {}, method = 'GET', status = 200) => {
    let result;
    jsonResponse({ method, headers: reqHeaders }, { writeHead: (s, h) => { result = { status: s, headers: h }; }, end: b => { result.body = b; } }, status, data, resHeaders);
    return result;
  };
  const large = { items: Array.from({ length: 80 }, (_, i) => ({ id: i, label: `entry-${i}` })) };
  const br = send(large, { 'accept-encoding': 'br, gzip' }, { 'cache-control': 'no-store' });
  assert.equal(br.status, 200);
  assert.equal(br.headers['content-encoding'], 'br');
  assert.equal(br.headers['cache-control'], 'no-store');
  assert.equal(br.headers.vary, 'accept-encoding');
  assert.equal(Number(br.headers['content-length']), br.body.length);
  assert.deepEqual(JSON.parse(brotliDecompressSync(br.body).toString('utf8')), large);

  const gz = send(large, { 'accept-encoding': 'gzip' }, {}, 'GET', 201);
  assert.equal(gz.status, 201);
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.equal(Number(gz.headers['content-length']), gz.body.length);
  assert.deepEqual(JSON.parse(gunzipSync(gz.body).toString('utf8')), large);

  // Small payload (< 1024B) stays uncompressed.
  const small = send({ ok: true }, { 'accept-encoding': 'br, gzip' });
  assert.equal(small.headers['content-encoding'], undefined);
  assert.equal(small.body, '{"ok":true}');

  // no-transform skips compression.
  const noTransform = send(large, { 'accept-encoding': 'br' }, { 'cache-control': 'no-store, no-transform' });
  assert.equal(noTransform.headers['content-encoding'], undefined);
  assert.equal(JSON.parse(noTransform.body).items.length, 80);

  // WP_GATEWAY_COMPRESS=0 disables compression.
  const old = process.env.WP_GATEWAY_COMPRESS;
  process.env.WP_GATEWAY_COMPRESS = '0';
  try {
    const disabled = send(large, { 'accept-encoding': 'br, gzip' });
    assert.equal(disabled.headers['content-encoding'], undefined);
  } finally {
    if (old === undefined) delete process.env.WP_GATEWAY_COMPRESS; else process.env.WP_GATEWAY_COMPRESS = old;
  }
});

test('non-secret gateway JSON handlers compress large responses via br/gzip', async () => {
  const largeTools = Array.from({ length: 30 }, (_, i) => ({
    name: `tool_${i}`, title: `Tool ${i}`, description: `Description for synthetic tool number ${i}`.repeat(2),
  }));
  const market = createMarketTools({
    organization: { directory: process.cwd(), mcpHub: { url: 'http://hub.invalid/mcp', keyEnvironment: 'SYNTHETIC_HUB_KEY' }, dataTools: null },
    authenticate: () => user,
    keyFor: async () => 'synthetic-key',
    discover: async () => largeTools,
  });
  const reply = await call(market, '/_wp/market/tools', { 'accept-encoding': 'br, gzip' });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers['content-encoding'], 'br');
  assert.equal(reply.headers.vary, 'accept-encoding');
  assert.equal(reply.headers['Cache-Control'] ?? reply.headers['cache-control'], 'no-store');
  assert.equal(reply.data.tools.length, 30);
});

// Invoke the real server's request handler and stream transport without binding a port.
function memoryRequest(server, route, headers = {}, method = 'GET', body) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const res = new Writable({ write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
    const result = {};
    res.writeHead = (status, headers) => { result.status = status; result.headers = headers; res.headersSent = true; return res; };
    res.setHeader = () => {};
    res.on('error', error => { result.error = error.message; });
    res.on('close', () => resolve({ ...result, body: Buffer.concat(chunks), destroyed: res.destroyed }));
    const req = Readable.from(body ? [Buffer.from(body)] : []);
    Object.assign(req, { url: route, method, headers: { host: 'perf.test', ...headers }, socket: { remoteAddress: '127.0.0.1' } });
    Promise.resolve(server.listeners('request')[0](req, res)).catch(reject);
  });
}

test('real gateway response chain handles compression, caching, voice client.js, ?wp= immutable JS and broken upstream streams', async t => {
  const original = http.request;
  const raw = Buffer.alloc(500 * 1024, ' ');
  Buffer.from('export const data = ' + JSON.stringify(Array.from({ length: 18000 }, (_, i) => `asset-item-${i}`)) + ';\n').copy(raw);
  let spec = {}, hits = 0, forwardedHeaders;
  http.request = (options, callback) => {
    forwardedHeaders = options.headers;
    const request = new Writable({ write(_chunk, _enc, done) { done(); }, final(done) {
      queueMicrotask(() => {
        const login = options.path === '/login'; if (!login) hits++;
        const payload = login ? Buffer.from('{}') : (spec.body || raw);
        const response = spec.error && !login ? new Readable({ read() { this.push(payload.subarray(0, 100)); this.destroy(new Error('upstream interrupted')); } }) : Readable.from([payload]);
        response.statusCode = login ? 200 : (spec.status || 200);
        response.headers = login ? { 'set-cookie': ['session=synthetic'] } : { 'content-type': 'application/javascript', 'content-length': String(payload.length), ...spec.headers };
        if (!login && spec.noContentType) delete response.headers['content-type'];
        callback(response);
      }); done();
    } });
    return request;
  };
  t.after(() => { http.request = original; });
  const savedFetch = globalThis.fetch;
  let titleFetch = async () => { throw new Error('Unexpected outbound request'); };
  globalThis.fetch = (...args) => titleFetch(...args);
  t.after(() => { globalThis.fetch = savedFetch; });
  const f = await gatewayFixture({ address: { host: 'fixture', port: 80 }, autoTitle: true, orca: true, voice: ['perf-user'], aiScore: ['perf-user'] });
  t.after(() => f.close());
  const request = (route = '/assets/app-AbCd1234.imm.js', headers = {}, method = 'GET') => memoryRequest(f.server, route, { cookie: f.cookie, ...headers }, method);

  await t.test('onboarding restarted invalidates bots immediately through the real gateway callback', async () => {
    const originalExec = f.runtime.exec;
    let connected = false;
    let onboardingState = 'needs_restart';
    f.runtime.exec = async (_slug, argv) => {
      if (argv[2] === 'connected') connected = true;
      const data = argv[2] === 'info' ? { ok: true, bots: connected ? [{ appId: 'cli_NewMain', name: '新主机器人' }] : [] }
        : argv[2] === 'status' ? { status: onboardingState } : { ok: true };
      return { exitCode: 0, stdout: JSON.stringify(data), logs: JSON.stringify(data) };
    };
    try {
      const bots = async (headers = {}) => JSON.parse((await request('/_wp/feishu-bot/bots', headers)).body);
      assert.deepEqual((await bots()).bots, []);
      assert.deepEqual((await bots({ cookie: f.otherCookie })).bots, []);
      const status = await request('/_wp/aionui/feishu/status');
      assert.equal(status.status, 200); assert.deepEqual(JSON.parse(status.body), { status: 'connected' });
      assert.equal((await bots()).bots[0]?.appId, 'cli_NewMain');
      assert.deepEqual((await bots({ cookie: f.otherCookie })).bots, []);

      // Reverse direction: feishu-bot write invalidates feishu-onboarding cached status through real gateway wiring.
      onboardingState = 'unconnected';
      assert.deepEqual(JSON.parse((await request('/_wp/aionui/feishu/status?refresh=1')).body), { status: 'unconnected' });
      onboardingState = 'connected';
      assert.deepEqual(JSON.parse((await request('/_wp/aionui/feishu/status')).body), { status: 'unconnected' });
      const reconnect = await memoryRequest(f.server, '/_wp/feishu-bot/reconnect',
        { cookie: f.cookie, origin: 'https://perf.test', 'content-type': 'application/json' }, 'POST', '{}');
      assert.equal(reconnect.status, 200);
      assert.deepEqual(JSON.parse((await request('/_wp/aionui/feishu/status')).body), { status: 'connected' });
    } finally { f.runtime.exec = originalExec; }
  });

  await t.test('Orca hashed assets stay private alongside private marked assets and gateway 304s', async () => {
    spec = {};
    const marked = await request(undefined, { 'accept-encoding': 'br' });
    assert.equal(marked.headers['cache-control'], 'private, max-age=31536000, immutable');
    assert.equal(marked.headers['content-encoding'], 'br');
    const before = hits;
    const cached = await request(undefined, { 'if-none-match': marked.headers.etag });
    assert.equal(cached.status, 304); assert.equal(hits, before);
    assert.equal(cached.headers['cache-control'], 'private, no-cache');
    assert.equal(cached.headers.etag, marked.headers.etag);
    for (const status of [200, 304]) {
      spec = { status, headers: { etag: '"orca-asset"' } };
      const forwarded = hits;
      const asset = await request('/_wp/orca/assets/index-AbCd1234.js', {
        'accept-encoding': 'br, gzip', 'if-none-match': marked.headers.etag,
      });
      assert.equal(asset.status, status); assert.equal(hits, forwarded + 1);
      assert.equal(asset.headers['cache-control'], 'private, max-age=31536000, immutable');
      assert.equal(asset.headers.etag, '"orca-asset"');
      assert.equal(asset.headers['content-encoding'], undefined);
    }
  });

  await t.test('rebrand ?wp=<16hex> JS receives immutable strong cache while CSS/HTML/sw.js stay private, no-cache', async () => {
    spec = {};
    const versioned = '/assets/index-AbCd1234.js?wp=0123456789abcdef';
    const first = await request(versioned, { 'accept-encoding': 'br' });
    assert.equal(first.status, 200);
    assert.equal(first.headers['cache-control'], 'private, max-age=31536000, immutable');
    assert.equal(first.headers['content-encoding'], 'br');
    assert.deepEqual(brotliDecompressSync(first.body), raw);
    const forwarded = hits;
    const second = await request(versioned, { 'accept-encoding': 'br', 'if-none-match': first.headers.etag });
    assert.equal(second.status, 304);
    assert.equal(hits, forwarded);
    assert.equal(second.headers['cache-control'], 'private, no-cache');
    assert.equal(second.headers.etag, first.headers.etag);

    // SPA fallback HTML and missing Content-Type on versioned routes never get upgraded to immutable on 200 or 304.
    spec = { headers: { 'content-type': 'text/html; charset=utf-8' } };
    const fallbackRoute = '/assets/missing.js?wp=0123456789abcdef';
    const fallback200 = await request(fallbackRoute, { 'accept-encoding': 'br' });
    assert.equal(fallback200.status, 200);
    assert.equal(fallback200.headers['cache-control'], 'private, no-cache');
    const fallback304 = await request(fallbackRoute, { 'accept-encoding': 'br', 'if-none-match': fallback200.headers.etag });
    assert.equal(fallback304.status, 304);
    assert.equal(fallback304.headers['cache-control'], 'private, no-cache');

    spec = { noContentType: true };
    for (const route of ['/assets/no-ct.js?wp=0123456789abcdef', '/assets/no-ct-AbCd1234.imm.js']) {
      const noCt = await request(route, { 'accept-encoding': 'identity' });
      assert.equal(noCt.status, 200, route);
      assert.equal(noCt.headers['cache-control'], 'private, no-cache', route);
    }

    for (const route of ['/assets/index-AbCd1234.css', '/assets/index-AbCd1234.css?wp=0123456789abcdef', '/sw.js', '/index.html', '/?classic']) {
      spec = { headers: { 'content-type': route.endsWith('.css') ? 'text/css' : route.endsWith('.js') ? 'application/javascript' : 'text/html' } };
      const r1 = await request(route, { 'accept-encoding': 'br' });
      assert.equal(r1.headers['cache-control'], 'private, no-cache', route);
      assert.equal(r1.headers['content-encoding'], 'br', route);
      const before304 = hits;
      const r2 = await request(route, { 'accept-encoding': 'br', 'if-none-match': r1.headers.etag });
      assert.equal(r2.status, 304, route);
      assert.equal(hits, before304, route);
      assert.equal(r2.headers['cache-control'], 'private, no-cache', route);
    }
  });

  await t.test('Orca pairing pages, HTML and streams stay no-store and bypass gateway compression', async () => {
    spec = { headers: { 'content-type': 'text/html', 'cache-control': 'public, max-age=60' } };
    for (const [route, method = 'GET'] of [
      ['/_wp/orca/open'], ['/_wp/orca/desktop'], ['/_wp/orca/'], ['/_wp/orca/web-index.html'],
      ['/_wp/orca/pair', 'POST'], ['/_wp/orca/desktop/pair', 'POST'],
    ]) {
      const response = await request(route, { 'accept-encoding': 'br, gzip', origin: 'https://perf.test' }, method);
      assert.equal(response.status, 200, route);
      assert.equal(response.headers['cache-control'], 'no-store', route);
      assert.equal(response.headers['content-encoding'], undefined, route);
      assert.equal(response.headers.etag, undefined, route);
    }
    for (const headers of [{ 'content-type': 'text/event-stream' }, { 'x-accel-buffering': 'no' }]) {
      spec = { headers };
      const response = await request('/_wp/orca/events', { 'accept-encoding': 'br, gzip' });
      assert.equal(response.status, 200);
      assert.equal(response.headers['cache-control'], 'no-store');
      assert.equal(response.headers['content-encoding'], undefined);
      assert.deepEqual(response.body, raw);
    }
  });

  for (const [encoding, decode] of [['br', brotliDecompressSync], ['gzip', gunzipSync]]) await t.test(`${encoding} round trip and 304 Vary`, async () => {
    spec = {};
    const first = await request(undefined, { 'accept-encoding': encoding });
    assert.equal(first.status, 200); assert.equal(first.headers['content-encoding'], encoding);
    assert.deepEqual(decode(first.body), raw); assert.equal(first.headers['content-length'], undefined);
    assert.equal(first.headers['cache-control'], 'private, max-age=31536000, immutable');
    const forwarded = hits;
    const second = await request(undefined, { 'accept-encoding': encoding, 'if-none-match': first.headers.etag });
    assert.equal(second.status, 304); assert.equal(second.body.length, 0); assert.match(second.headers.vary, /accept-encoding/);
    assert.equal(second.headers['cache-control'], 'private, no-cache');
    assert.equal(second.headers.etag, first.headers.etag);
    assert.equal(hits, forwarded, 'a cached conditional request must not reach the upstream');
    assert.equal(second.headers['content-encoding'], undefined);
    assert.equal(second.headers['content-length'], undefined);
  });

  await t.test('API upstream ETags never trigger gateway 304', async () => {
    spec = { headers: { 'content-type': 'application/json', etag: '"upstream-api"' } };
    const before = hits;
    const response = await request('/api/data', { 'if-none-match': '"upstream-api"' });
    assert.equal(response.status, 200); assert.equal(hits, before + 1);
  });

  await t.test('upstream 503 with x-wp-waking renders waking page on navigation', async () => {
    spec = { status: 503, body: Buffer.from('waking'), headers: { 'x-wp-waking': '1', 'content-type': 'text/plain' } };
    const nav = await request('/?classic', { accept: 'text/html', 'sec-fetch-mode': 'navigate' });
    assert.equal(nav.status, 200);
    assert.match(nav.body.toString('utf8'), /正在唤醒你的工作伙伴/);
  });

  const exclusions = [
    ['Range', {}, { range: 'bytes=0-100' }], ['206', { status: 206 }],
    ['already encoded', { body: gzipSync(raw), headers: { 'content-encoding': 'gzip' } }],
    ['no-transform', { headers: { 'cache-control': 'public, No-Transform' } }],
    ['SSE', { headers: { 'content-type': 'text/event-stream' } }],
    ['buffering off', { headers: { 'x-accel-buffering': 'no' } }],
    ['small', { body: Buffer.from('small') }], ['binary', { headers: { 'content-type': 'image/png' } }],
    ['set-cookie', { headers: { 'set-cookie': ['secret=value'] } }],
    ['API JSON', { headers: { 'content-type': 'application/json' } }, {}, '/api/data'],
    ['HEAD', {}, {}, undefined, 'HEAD'], ['POST', {}, {}, undefined, 'POST'], ['204', { status: 204 }], ['304', { status: 304 }],
  ];
  for (const [name, value, headers, route, method] of exclusions) await t.test(`does not compress ${name}`, async () => {
    spec = value;
    const response = await request(route, { 'accept-encoding': 'br, gzip', ...headers }, method);
    assert.equal(response.status, spec.status || 200);
    assert.equal(response.headers['content-encoding'], spec.headers?.['content-encoding']);
    assert.equal(response.headers['set-cookie'], undefined);
    if (response.headers.etag) assert.doesNotMatch(response.headers.etag, /-(br|gzip)"$/);
  });

  for (const [header, expected] of [['br;q=0, gzip', 'gzip'], ['br;q=0,gzip;q=0', undefined], ['*;q=1,br;q=0', 'gzip'], ['*;q=0.5, br;q=0', 'gzip'], ['gzip;q=1, br;q=0.1', 'gzip'], ['gzip;q=0.8, br;q=0.8', 'br'], ['br;q=0.9, gzip;q=0.5', 'br'], ['br;q=0,*;q=0', undefined], ['gzip;q=0,br', 'br'], ['', undefined]]) await t.test(`encoding negotiation ${header}`, async () => {
    spec = {}; const response = await request(undefined, { 'accept-encoding': header }); assert.equal(response.headers['content-encoding'], expected);
  });

  await t.test('compression can be disabled, and its original ETag matches 304', async () => {
    const old = process.env.WP_GATEWAY_COMPRESS; process.env.WP_GATEWAY_COMPRESS = '0';
    try {
      spec = {}; const first = await request(undefined, { 'accept-encoding': 'br' }); assert.deepEqual(first.body, raw); assert.equal(first.headers['content-encoding'], undefined);
      const forwarded = hits;
      const second = await request(undefined, { 'accept-encoding': 'br', 'if-none-match': first.headers.etag });
      assert.equal(second.status, 304); assert.equal(hits, forwarded); assert.equal(second.headers['content-encoding'], undefined);
    } finally { if (old === undefined) delete process.env.WP_GATEWAY_COMPRESS; else process.env.WP_GATEWAY_COMPRESS = old; }
  });

  for (const headers of [{ 'content-type': 'image/png' }, { 'content-length': '10' }, { 'cache-control': 'no-transform' }]) await t.test(`incompressible resource 304 ${JSON.stringify(headers)}`, async () => {
    spec = { headers }; const first = await request(undefined, { 'accept-encoding': 'br' });
    const second = await request(undefined, { 'accept-encoding': 'br', 'if-none-match': first.headers.etag });
    assert.equal(second.status, 304); assert.equal(second.body.length, 0); assert.equal(second.headers.etag, first.headers.etag);
  });

  for (const route of ['/assets/index-AbCd1234.js', '/assets/favicon.svg', '/?classic', '/index.html']) await t.test(`unmarked path remains private, no-cache: ${route}`, async () => {
    spec = {}; const first = await request(route, { 'accept-encoding': 'br' }); assert.equal(first.headers['cache-control'], 'private, no-cache');
    assert.equal(first.headers['content-encoding'], 'br');
    const forwarded = hits;
    const second = await request(route, { 'accept-encoding': 'br', 'if-none-match': first.headers.etag });
    assert.equal(second.status, 304); assert.equal(hits, forwarded);
    assert.equal(second.headers['content-encoding'], undefined); assert.equal(second.headers['content-length'], undefined);
  });

  await t.test('marked asset 304 does not upgrade cache policy to immutable', async () => {
    spec = { headers: { 'cache-control': 'private, no-store' } }; const first = await request();
    assert.equal(first.headers['cache-control'], 'private, no-store');
    const second = await request(undefined, { 'if-none-match': first.headers.etag });
    assert.equal(second.status, 304);
    assert.equal(second.headers['cache-control'], 'private, no-cache');
  });

  await t.test('client.js supports voice + aiScore with br/gzip, 304, allowlist change invalidation and outsider/anonymous isolation', async () => {
    const route = '/_wp/preview/client.js';
    const memberBr = await request(route, { 'accept-encoding': 'br' });
    assert.equal(memberBr.status, 200);
    assert.equal(memberBr.headers['cache-control'], 'private, no-cache');
    assert.equal(memberBr.headers.vary, 'cookie, accept-encoding');
    assert.equal(memberBr.headers['content-encoding'], 'br');
    assert.match(memberBr.headers.etag, /^W\/"[a-f0-9]{20}-br"$/);
    const memberText = brotliDecompressSync(memberBr.body).toString('utf8');
    assert.match(memberText, /__wpVoice/);
    assert.match(memberText, /ai-score/);

    // Conditional 304 for same user & encoding.
    const revalidated = await request(route, { 'accept-encoding': 'br', 'if-none-match': memberBr.headers.etag });
    assert.equal(revalidated.status, 304);
    assert.equal(revalidated.body.length, 0);

    // Gzip gets a distinct encoding-aware ETag and also 304s.
    const memberGz = await request(route, { 'accept-encoding': 'gzip' });
    assert.equal(memberGz.headers['content-encoding'], 'gzip');
    assert.match(memberGz.headers.etag, /^W\/"[a-f0-9]{20}-gzip"$/);
    assert.notEqual(memberGz.headers.etag, memberBr.headers.etag);
    assert.equal((await request(route, { 'accept-encoding': 'gzip', 'if-none-match': memberGz.headers.etag })).status, 304);

    // Anonymous with member ETag never gets 304 and stays no-store/uncompressed.
    const anonymous = await memoryRequest(f.server, route, { 'accept-encoding': 'br', 'if-none-match': memberBr.headers.etag });
    assert.equal(anonymous.status, 200);
    assert.equal(anonymous.headers['cache-control'], 'no-store');
    assert.equal(anonymous.headers['content-encoding'], undefined);
    assert.equal(anonymous.headers.etag, undefined);
    assert.doesNotMatch(anonymous.body.toString('utf8'), /__wpVoice/);

    // Logged-in outsider carrying member's ETag never gets 304 and never gets voice script.
    const outsider = await request(route, { cookie: f.otherCookie, 'accept-encoding': 'br', 'if-none-match': memberBr.headers.etag });
    assert.equal(outsider.status, 200);
    assert.equal(outsider.headers['cache-control'], 'private, no-cache');
    assert.equal(outsider.headers['content-encoding'], 'br');
    assert.notEqual(outsider.headers.etag, memberBr.headers.etag);
    assert.doesNotMatch(brotliDecompressSync(outsider.body).toString('utf8'), /__wpVoice/);

    // Allowlist change alters body -> alters ETag -> returns 200 with new body.
    const updatedOrg = structuredClone(f.org);
    updatedOrg.voice.allow = [];
    f.writeOrg(updatedOrg);
    try {
      const revoked = await request(route, { 'accept-encoding': 'br', 'if-none-match': memberBr.headers.etag });
      assert.equal(revoked.status, 200);
      assert.notEqual(revoked.headers.etag, memberBr.headers.etag);
      assert.doesNotMatch(brotliDecompressSync(revoked.body).toString('utf8'), /__wpVoice/);
    } finally {
      f.writeOrg(f.org);
    }
  });

  for (const type of ['application/json', 'text/html']) await t.test(`static ${type} compresses and decodes`, async () => {
    spec = { headers: { 'content-type': type } };
    const response = await request('/page', { 'accept-encoding': 'br' });
    assert.equal(response.headers['content-encoding'], 'br'); assert.deepEqual(brotliDecompressSync(response.body), raw);
  });

  await t.test('titleCreate observes the original JSON and can generate a title', async () => {
    let conversation = { id: 'chat', name: 'Initial', extra: { backend: 'codex' } };
    const fetchOriginal = titleFetch;
    titleFetch = async (url, options = {}) => {
      let value;
      if (String(url).includes('/api/conversations/')) {
        if (options.method === 'PATCH') conversation = { ...conversation, ...JSON.parse(options.body) };
        value = { data: conversation };
      } else if (String(url).endsWith('/models')) value = { data: [{ id: 'gpt-6-luna' }] };
      else if (String(url).endsWith('/chat/completions')) value = { choices: [{ message: { content: '自动标题' } }] };
      else throw new Error('Unexpected outbound request');
      return { ok: true, json: async () => value };
    };
    try {
      spec = { body: Buffer.from(JSON.stringify({ data: conversation, padding: 'x'.repeat(2000) })), headers: { 'content-type': 'application/json' } };
      const created = await request('/api/conversations', { 'accept-encoding': 'br' }, 'POST');
      assert.deepEqual(created.body, spec.body); assert.equal(created.headers['content-encoding'], undefined);
      assert.equal(forwardedHeaders['accept-encoding'], 'identity');
      await memoryRequest(f.server, '/api/conversations/chat/messages', { cookie: f.cookie }, 'POST', '{"content":"整理会议"}');
      const generated = await request('/_wp/next-title/chat', { origin: 'https://perf.test' }, 'POST');
      assert.deepEqual(JSON.parse(generated.body), { changed: true });
      assert.equal(conversation.name, '自动标题'); assert.equal(conversation.name_source, 'auto');
    } finally { titleFetch = fetchOriginal; }
  });

  await t.test('upstream error destroys compressed response instead of hanging', async () => {
    spec = {}; const first = await request(undefined, { 'accept-encoding': 'br' });
    const forwarded = hits;
    spec = { error: true };
    const cached = await request(undefined, { 'accept-encoding': 'br', 'if-none-match': first.headers.etag });
    assert.equal(cached.status, 304); assert.equal(hits, forwarded);
    const response = await request(undefined, { 'accept-encoding': 'br' });
    assert.equal(response.destroyed, true); assert.equal(response.error, 'upstream interrupted');
  });
  assert.ok(hits > 0);
});
