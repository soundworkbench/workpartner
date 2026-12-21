import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { registerHooks } from 'node:module';
import { Readable } from 'node:stream';
import test from 'node:test';
import { canonicalRequest, createCrmPluginBridge, crmCardCommit } from '../crm-plugin-bridge.mjs';

const prefix = '/api/plugin/work-partner/v1/';
const origin = 'https://crm.internal.test';
const env = { WORK_PARTNER_CRM_BASE_URL: origin, WORK_PARTNER_CRM_HMAC_SECRET: 'offline-fixture' };
const nonce = '0123456789abcdef'.repeat(2);
const now = () => 1700000000999;
const alice = { unionId: 'u_alice' };

function fixture(options = {}, result = { ok: true }) {
  const calls = [];
  const bridge = createCrmPluginBridge({
    env, now, nonce: () => nonce, authenticate: () => alice,
    async fetchImpl(url, init) {
      calls.push({ url, ...init });
      return Response.json(result);
    },
    ...options,
  });
  async function request(route, body, headers = {}, method = body === undefined ? 'GET' : 'POST') {
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    const req = Readable.from(raw === undefined ? [] : [Buffer.from(raw)]);
    Object.assign(req, { method, headers });
    const response = {};
    response.handled = await bridge.handle(req, {
      writeHead(status, fields) { response.status = status; response.headers = fields; },
      end(data) { response.data = data && JSON.parse(data); },
    }, new URL(prefix + route, 'http://gateway.internal'));
    return response;
  }
  return { request, calls, enabled: bridge.enabled };
}

test('gateway services initialize when the renewal timer has no unref method', async t => {
  // The relay modules import ws, but this offline test never opens a socket.
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'ws') {
        return { shortCircuit: true, url: 'data:text/javascript,export class WebSocket {} export class WebSocketServer {}' };
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { createGatewayServices } = await import('../services.mjs');
  const interval = t.mock.method(globalThis, 'setInterval', () => ({}));
  const services = await createGatewayServices({
    organization: { features: {}, runtime: {}, server: {} },
    users: () => [],
    migration: {},
    codexAcpRelay: { close() {} },
  });
  t.after(() => services.close());
  assert.equal(interval.mock.callCount(), 1);
  assert.equal(typeof services.listen, 'function');
});

test('nine LF-separated fields, empty GET digest, fixed HMAC and filtered discovery', async () => {
  const tool = { name: 'crm_undo_followup', description: '撤销' };
  const { request, calls } = fixture({}, { tools: [tool, { name: 'private' }, 'CRM_COMMIT_FOLLOWUP'] });
  const response = await request('tools');
  assert.equal(response.status, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(response.data, { tools: [tool] });
  const lines = canonicalRequest({ method: 'get', path: prefix + 'tools', query: '', clientId: 'work_partner_v2',
    timestamp: '1700000000', nonce, unionId: 'u_alice', body: Buffer.alloc(0) });
  assert.deepEqual(lines.split('\n'), ['v1', 'GET', prefix + 'tools', '', 'work_partner_v2', '1700000000',
    nonce, 'u_alice', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855']);
  assert.equal(calls[0].url, origin + prefix + 'tools');
  assert.equal(calls[0].body, undefined);
  assert.equal(calls[0].redirect, 'error');
  assert.deepEqual(calls[0].headers, {
    'X-Partner-Client-Id': 'work_partner_v2', 'X-Partner-Timestamp': '1700000000',
    'X-Partner-Nonce': nonce, 'X-User-Union-Id': 'u_alice',
    'X-Partner-Signature': 'v1=3f851d88d2ffdcfcf6448f538ec5a7b9cca8499f7bc668097f8fdef7f78fe2ae',
  });
});

test('fixed UTF-8 POST vector, RFC3986 query ordered by key then value, including repeated keys', async () => {
  const { request, calls } = fixture();
  const body = '{"text":"客户回访"}';
  const result = await request("resolve-and-draft?z=&b=%2B&a=中+文&a=!'()*", body, { 'x-request-id': 'req-42' });
  assert.equal(result.status, 200);
  assert.equal(calls[0].url, origin + prefix + 'resolve-and-draft?a=%21%27%28%29%2A&a=%E4%B8%AD%20%E6%96%87&b=%2B&z=');
  assert.deepEqual(calls[0].body, Buffer.from(body));
  assert.equal(calls[0].headers['X-Request-Id'], 'req-42');
  assert.equal(calls[0].headers['X-Partner-Signature'], 'v1=074994db7f9d1847b9e2224152559f5588ea66dd32fa0d3379a8f652b3f0224b');
});

test('preserves original JSON bytes when unmodified, uses fresh nonces and configured client', async () => {
  const { request, calls } = fixture({ nonce: undefined, env: { ...env, WORK_PARTNER_CRM_CLIENT_ID: 'pilot' } });
  const raw = ' { "draft_id": "d1" }\n';
  await request('commit', raw);
  await request('undo', raw);
  for (const call of calls) {
    assert.deepEqual(call.body, Buffer.from(raw));
    assert.equal(call.headers['X-Partner-Client-Id'], 'pilot');
    assert.match(call.headers['X-Partner-Nonce'], /^[0-9a-f]{32}$/);
  }
  assert.notEqual(calls[0].headers['X-Partner-Nonce'], calls[1].headers['X-Partner-Nonce']);
});

test('unconfigured, malformed and reserved modes stay closed without affecting other routes', async () => {
  for (const override of [{ WORK_PARTNER_CRM_BASE_URL: '' }, { WORK_PARTNER_CRM_HMAC_SECRET: '  ' },
    { WORK_PARTNER_CRM_AUTH_MODE: 'hybrid' }, { WORK_PARTNER_CRM_AUTH_MODE: 'oauth21' },
    { WORK_PARTNER_CRM_BASE_URL: origin + '/extra' }, { WORK_PARTNER_CRM_CLIENT_ID: 'bad\nline' }]) {
    const { request, calls, enabled } = fixture({ env: { ...env, ...override } });
    assert.equal(enabled, false);
    assert.equal((await request('commit', {})).status, 503);
    assert.equal((await request('/../../../../oauth-mcp/test')).handled, false);
    assert.equal(calls.length, 0);
  }
});

test('missing, invalid or failed session cannot be replaced with client identity', async () => {
  for (const authenticate of [() => null, () => ({}), () => ({ unionId: ' ' }), () => { throw new Error(); }]) {
    const { request, calls } = fixture({ authenticate });
    assert.equal((await request('undo?union_id=u_fake', { union_id: 'u_fake' }, { 'x-user-union-id': 'u_fake' })).status, 401);
    assert.equal(calls.length, 0);
  }
});

test('session isolation, nested identity stripping and signature over actual sanitized bytes', async () => {
  const { request, calls } = fixture({ authenticate: req => req.headers.authorization === 'session-b' ? { unionId: 'u_bob' } : alice });
  await Promise.all(['session-a', 'session-b'].map(authorization => request('commit?union_id=bad&k=2',
    { union_id: 'bad', overrides: { unionId: 'bad', rows: [{ UNION_ID: 'bad', text: '跟进' }] } },
    { authorization, 'x-user-union-id': 'bad', 'x-partner-signature': 'bad' })));
  assert.deepEqual(calls.map(c => c.headers['X-User-Union-Id']).sort(), ['u_alice', 'u_bob']);
  for (const { url, headers, body } of calls) {
    assert.equal(url, origin + prefix + 'commit?k=2');
    assert.equal(headers.authorization, undefined);
    assert.deepEqual(JSON.parse(body), { overrides: { rows: [{ text: '跟进' }] } });
    const data = canonicalRequest({ method: 'POST', path: prefix + 'commit', query: 'k=2', clientId: 'work_partner_v2',
      timestamp: '1700000000', nonce, unionId: headers['X-User-Union-Id'], body });
    assert.equal(headers['X-Partner-Signature'], 'v1=' + createHmac('sha256', 'offline-fixture').update(data).digest('hex'));
  }
});

test('only three exact tool names and five method/path pairs are callable', async () => {
  const { request, calls } = fixture();
  for (const [route, body] of [['admin', {}], ['tools', {}], ['commit'], ['tools/call', { name: 'crm_delete' }],
    ['tools/call', { name: 'constructor' }], ['tools/call', { name: 'crm_undo_followup', tool: 'crm_delete' }],
    ['tools/call?name=crm_delete', { name: 'crm_commit_followup' }],
    ['tools/call', { tool: 'crm_delete', arguments: {} }], ['tools/call', { tool: 'constructor', arguments: {} }],
    ['tools/call', { name: 'crm_commit_followup', arguments: {} }],
    ['tools/call', { tool: 'crm_commit_followup', name: 'crm_undo_followup', arguments: {} }],
    ['tools/call?tool=crm_delete', { tool: 'crm_commit_followup', arguments: {} }]]) {
    assert.equal((await request(route, body)).status, 403);
  }
  for (const args of [undefined, null, [], 'text', 1]) {
    assert.equal((await request('tools/call', { tool: 'crm_commit_followup', arguments: args })).status, 400);
  }
  assert.equal((await request('commit', '[]')).status, 400);
  assert.equal((await request('commit', '{')).status, 400);
  assert.equal((await request('undo', 'x'.repeat(1024 * 1024 + 1))).status, 413);
  assert.equal(calls.length, 0);
  for (const tool of ['crm_resolve_and_draft_followup', 'crm_commit_followup', 'crm_undo_followup']) {
    assert.equal((await request('tools/call', { arguments: { union_id: 'bad' }, tool })).status, 200);
    const call = calls.at(-1);
    assert.equal(call.url, origin + prefix + 'tools/call');
    assert.deepEqual(call.body, Buffer.from(JSON.stringify({ tool, arguments: {} })));
    const data = canonicalRequest({ method: 'POST', path: prefix + 'tools/call', query: '', clientId: 'work_partner_v2',
      timestamp: '1700000000', nonce, unionId: alice.unionId, body: call.body });
    assert.equal(call.headers['X-Partner-Signature'], 'v1=' + createHmac('sha256', 'offline-fixture').update(data).digest('hex'));
  }
});

test('verified card value and select_static form field continue through the normal commit tool', async () => {
  const value = { draft_id: 'draft-1', union_id: 'bad', overrides: { note: '保留', selected_entity_key: 'old' } };
  const call = crmCardCommit({ value, form_value: { selected_entity_key: 'customer-2' } });
  assert.deepEqual(call, { tool: 'crm_commit_followup',
    arguments: { draft_id: 'draft-1', overrides: { note: '保留', selected_entity_key: 'customer-2' } } });
  assert.equal(value.overrides.selected_entity_key, 'old');
  assert.deepEqual(crmCardCommit({ value, tag: 'select_static', name: 'selected_entity_key', option: 'customer-2' }), call);
  assert.throws(() => crmCardCommit({ value, form_value: { selected_entity_key: '' } }), /invalid_selection/);
  const { request, calls } = fixture();
  assert.equal((await request('tools/call', call)).status, 200);
  assert.deepEqual(JSON.parse(calls[0].body), call);
  assert.equal(calls[0].headers['X-User-Union-Id'], 'u_alice');
});

test('attachment issuer is user scoped, ignores supplied URLs and enforces Hangzhou endpoints and expiry', async () => {
  const base = 'https://pilot.oss-cn-hangzhou-internal.aliyuncs.com/report.pdf';
  const valid = base + '?Expires=1700000300&Signature=fixture&OSSAccessKeyId=test';
  const v4 = base + '?x-oss-date=20231114T221320Z&x-oss-expires=300&x-oss-signature=fixture&x-oss-credential=test';
  const args = { attachments: [{ file_id: 'f1', url: 'https://ignored.test' }] };
  const body = { tool: 'crm_resolve_and_draft_followup', arguments: args };
  assert.equal((await fixture().request('resolve-and-draft', args)).status, 503);
  for (const url of [valid, v4, valid.replace('-internal', ''), valid.replace('.com/', '.com:443/'),
    valid.replace('https:', 'http:'), v4.replace('https:', 'http:').replace('.com/', '.com:80/')]) {
    let issued;
    const { request, calls } = fixture({ presignAttachment: async input => { issued = input; return url; } });
    assert.equal((await request('tools/call', body)).status, 200);
    assert.deepEqual(issued, { user: alice, fileId: 'f1', expiresIn: 300 });
    assert.deepEqual(JSON.parse(calls[0].body).arguments.attachments, [{ file_id: 'f1', url }]);
    assert.equal(calls[0].redirect, 'error');
  }
  const invalidOrigins = ['http://pilot.oss-cn-hangzhou.aliyuncs.com', 'https://a.pilot.oss-cn-hangzhou.aliyuncs.com',
    'http://a.pilot.oss-cn-hangzhou-internal.aliyuncs.com', 'https://127.0.0.1', 'https://[::1]', 'https://localhost',
    'http://169.254.169.254', 'http://100.100.100.200', 'https://pilot.oss-cn-hangzhou.aliyuncs.com:80',
    'http://pilot.oss-cn-hangzhou-internal.aliyuncs.com:443', 'https://pilot.oss-cn-hangzhou-internal.aliyuncs.com:8443',
    'ftp://pilot.oss-cn-hangzhou-internal.aliyuncs.com', 'https://user@pilot.oss-cn-hangzhou.aliyuncs.com'];
  for (const url of [base, ...invalidOrigins.map(host => valid.replace(new URL(base).origin, host)),
    valid.replace('hangzhou', 'other'), valid.replace('.com/', '.com.invalid/'),
    valid.replace('pdf', 'exe'), valid.replace('0300', '0301'), valid.replace('0300', '0000'), valid + '&Expires=1',
    v4.replace('=300', '=301')]) {
    const { request, calls } = fixture({ presignAttachment: async () => url });
    assert.equal((await request('resolve-and-draft', args)).status, 400);
    assert.equal(calls.length, 0);
  }
});

test('only contract image, document and audio extensions reach CRM', async () => {
  const allowed = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
    'txt', 'md', 'csv', 'mp3', 'wav', 'm4a', 'amr', 'ogg', 'JPG'];
  const blocked = ['html', 'htm', 'svg', 'js', 'sh', 'exe', 'pdf.exe', 'zip', ''];
  for (const ext of [...allowed, ...blocked]) {
    const url = `https://pilot.oss-cn-hangzhou.aliyuncs.com/file.${ext}?Expires=1700000300&Signature=fixture&OSSAccessKeyId=test`;
    const { request, calls } = fixture({ presignAttachment: async () => url });
    const result = await request('resolve-and-draft', { attachments: [{ file_id: 'f1' }] });
    assert.equal(result.status, allowed.includes(ext) ? 200 : 400, ext);
    assert.equal(calls.length, allowed.includes(ext) ? 1 : 0, ext);
  }
});

test('issuer and CRM errors are opaque and never retried', async () => {
  let count = 0;
  const fail = () => { count++; throw new Error('private details'); };
  const { request } = fixture({ fetchImpl: fail, presignAttachment: fail });
  for (const args of [{}, { attachments: [{ file_id: 'f1' }] }]) {
    const result = await request('resolve-and-draft', args);
    assert.equal(result.status, 502);
    assert.deepEqual(result.data, { error: 'crm_unavailable' });
  }
  assert.equal(count, 2);
});
