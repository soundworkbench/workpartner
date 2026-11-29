import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

test('open page redirects to login when its pairing request gets 401', async () => {
  const f = fixture(); const out = f.response();
  await f.gateway.handle(f.request('/_wp/orca/open'), out, new URL('https://workspace.test/_wp/orca/open'), f.users);
  assert.match(out.body, /x\.status===401/); assert.match(out.body, /value\?\.login/);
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
