import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { organizationData } from '../organization/resolve.mjs';

test('gateway home enters Orca only for admitted, authenticated, ready GET/HEAD requests', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-entry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const enabled of [true, false]) {
    const org = structuredClone(organizationData({}));
    for (const key of Object.keys(org.features)) org.features[key] = false;
    org.features.orca = { enabled, users: ['member'], port: 6768 };
    org.publicHost = 'workspace.example.test';
    org.model.baseUrl = 'http://models.example.test/v1';
    org.market.sharedDirectory = path.join(dir, 'shared');
    Object.assign(org.runtime, { gatewayPort: 0, uid: process.getuid(), stateDirectory: path.join(dir, 'state'),
      sessionKeyFile: path.join(dir, 'session.key'), usersFile: path.join(dir, 'users.json') });
    org.extensions.gatewayModule = './extension.mjs';
    fs.writeFileSync(org.runtime.sessionKeyFile, 'fixture-session-key');
    fs.writeFileSync(org.runtime.usersFile, JSON.stringify(['member', 'outsider'].map(slug => ({ slug, unionId: slug, backend: 'legacy' }))));
    fs.writeFileSync(path.join(dir, 'organization.json'), JSON.stringify(org));
    fs.writeFileSync(path.join(dir, 'extension.mjs'), `
export function createGatewayExtension() {
  return { handle: async () => false, resolve: async (req, user) => {
    if (req.headers['x-fixture-state'] === 'missing') return { missing: user };
    return { user, cookie: req.headers['x-fixture-state'] === 'starting' ? null : 'ready' };
  } };
}`);
    const script = `
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
let server;
http.Server.prototype.listen = function () { server = this; return this; };
await import(${JSON.stringify(new URL('../gateway.mjs', import.meta.url).href)});
const handle = server.listeners('request')[0];
async function request(slug, url = '/', method = 'GET', state = 'ready') {
  const data = Buffer.from(JSON.stringify({ u: slug, n: 'Fixture', e: Date.now() / 1000 + 600 })).toString('base64url');
  const mac = crypto.createHmac('sha256', 'fixture-session-key').update(data).digest('base64url');
  const result = { headers: {}, proxy: false };
  await handle({ method, url, headers: { host: 'workspace.example.test', accept: 'text/html',
    cookie: slug ? 'wp_sid=' + data + '.' + mac : '', 'x-fixture-state': state },
    on(event) { if (event === 'end') result.proxy = true; } },
    { writeHead(status, headers = {}) { result.status = status; result.headers = headers; }, end() {} });
  return result;
}
for (const method of ['GET', 'HEAD']) {
  const home = await request('member', '/', method);
  if (${enabled}) {
    assert.equal(home.status, 302); assert.equal(home.headers.location, '/_wp/orca/open');
    assert.equal(home.headers['cache-control'], 'no-store'); assert.equal(home.proxy, false);
  } else assert.equal(home.proxy, true);
}
for (const [slug, url, method] of [['member', '/?classic=1', 'GET'], ['member', '/?classic', 'HEAD'],
  ['outsider', '/', 'GET'], ['member', '/', 'POST'], ['member', '/chat', 'GET']]) {
  const result = await request(slug, url, method);
  assert.equal(result.proxy, true); assert.equal(result.headers.location, undefined);
}
for (const state of ['missing', 'starting']) {
  const result = await request('member', '/', 'GET', state);
  assert.equal(result.proxy, false); assert.equal(result.headers.location, undefined);
  assert.equal(result.status, state === 'missing' ? 503 : 200);
}
const anonymous = await request(null);
assert.equal(anonymous.status, 302); assert.ok(anonymous.headers.location.startsWith('/_wp/login'));
`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8', timeout: 10000, env: { PATH: process.env.PATH, WORKPARTNER_ORG_DIR: dir },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr + (result.error?.message || ''));
  }
});
