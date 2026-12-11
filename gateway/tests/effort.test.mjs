import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createEffort } from '../effort.mjs';

const ORIGIN = 'https://workspace.example.test', API = '/_wp/api/effort';

function fixture() {
  const calls = [];
  const people = { tang: { slug: 'tang', unionId: 'union-tang' } };
  const handler = createEffort({
    organization: { server: { publicOrigin: ORIGIN, publicHost: 'workspace.example.test' }, runtime: { uid: 1001 } },
    authenticate: req => people[req.headers.cookie] || null,
    runtime: { exec: async (slug, command, options) => {
      calls.push({ slug, command, options });
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, effort: command[2] === 'set' ? command[3] : 'medium' }) };
    } },
  });
  async function request({ method = 'GET', who = 'tang', headers = {}, body } = {}) {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(body)]);
    req.method = method; req.headers = { cookie: who, ...headers };
    let status, responseHeaders, raw;
    assert.equal(await handler(req, { writeHead: (code, values) => { status = code; responseHeaders = values; }, end: value => { raw = value || ''; } }, new URL(API, ORIGIN)), true);
    return { status, headers: responseHeaders, data: raw ? JSON.parse(raw) : null };
  }
  return { calls, request };
}

const json = effort => ({ origin: ORIGIN, 'content-type': 'application/json' });

test('effort endpoint authenticates, validates requests and supports GET/POST', async () => {
  const f = fixture();
  assert.equal((await f.request({ who: 'nobody' })).status, 401);
  assert.equal((await f.request({ method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"effort":"low"}' })).status, 403);
  assert.equal((await f.request({ method: 'POST', headers: { origin: ORIGIN, 'content-type': 'text/plain' }, body: '{"effort":"low"}' })).status, 403);
  for (const body of ['{}', '{"effort":"xhigh"}', '{"effort":"low","extra":1}', 'not-json']) {
    assert.equal((await f.request({ method: 'POST', headers: json('low'), body })).status, 400, body);
  }
  assert.equal((await f.request({ method: 'POST', headers: json('low'), body: JSON.stringify({ effort: 'low' }) })).status, 200);
  assert.deepEqual((await f.request()).data, { effort: 'medium' });
  assert.equal((await f.request({ method: 'PUT' })).status, 405);
  assert.equal(f.calls.length, 2);
});

test('effort endpoint rejects oversized request bodies before execution', async () => {
  const f = fixture();
  const result = await f.request({ method: 'POST', headers: json('low'), body: JSON.stringify({ effort: 'low', padding: 'x'.repeat(2048) }) });
  assert.equal(result.status, 400);
  assert.equal(f.calls.length, 0);
});
