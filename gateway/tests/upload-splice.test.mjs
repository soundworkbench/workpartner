import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { organizationData } from '../organization/resolve.mjs';

// The workspace side copies AionUi 2.1.47's aionui-web pre-router: it stops reading the browser socket after the
// first chunk and dials its internal HTTP server before piping, so bytes arriving in between are dropped.
// The dial is delayed so that window is wide enough to lose bytes on every unprotected upload.
// Its internal server, like AionUi 2.1.47's Bun 1.3.14 one, never reads a body sent on a connection it already served,
// and in 'stall-once' mode stops reading the first attempt of an upload after 1 MB and never answers, as Bun 1.3.14
// occasionally does on a fresh connection too.
async function workspace() {
  const received = new Map();
  const served = new WeakSet();
  const stalls = new Map();
  const inner = http.createServer((req, res) => {
    if (req.headers['x-mode'] === 'hang' || served.has(req.socket)) return;
    const id = req.headers['x-id'];
    if (req.headers['x-mode'] === 'stall-once' && !stalls.has(id)) {
      const stall = { read: 0 };
      stalls.set(id, stall);
      req.on('data', chunk => { stall.read += chunk.length; if (stall.read >= 1_000_000) req.pause(); });
      return;
    }
    const hash = crypto.createHash('sha256'); let size = 0;
    req.on('data', chunk => { hash.update(chunk); size += chunk.length; });
    req.on('end', () => {
      served.add(req.socket);
      received.set(req.headers['x-id'], { size, sha: hash.digest('hex') });
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ success: true }));
    });
  });
  await new Promise(ok => inner.listen(0, '127.0.0.1', ok));
  const front = net.createServer(client => {
    let peeked = Buffer.alloc(0);
    const onData = chunk => {
      peeked = Buffer.concat([peeked, chunk]);
      if (peeked.indexOf(10) < 0 && peeked.length < 4096) return;
      client.removeListener('data', onData);
      setTimeout(() => {
        const upstream = net.connect({ host: '127.0.0.1', port: inner.address().port }, () => {
          upstream.write(peeked); upstream.pipe(client); client.pipe(upstream);
        });
        const down = () => { client.destroy(); upstream.destroy(); };
        upstream.on('error', down); client.on('error', down); upstream.on('close', down); client.on('close', down);
      }, 50);
    };
    client.on('data', onData);
  });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  return { received, stalls, port: front.address().port, close: () => { front.close(); inner.close(); } };
}

async function gateway(t, upstreamPort, idleMs, retryIdleMs = 300) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-splice-'));
  const org = structuredClone(organizationData({}));
  for (const key of Object.keys(org.features)) org.features[key] = false;
  org.publicHost = 'workspace.example.test';
  org.model.baseUrl = 'http://127.0.0.1:9/v1';
  org.market.sharedDirectory = path.join(dir, 'shared');
  Object.assign(org.runtime, { gatewayPort: 0, uid: process.getuid(), stateDirectory: path.join(dir, 'state'),
    sessionKeyFile: path.join(dir, 'session.key'), usersFile: path.join(dir, 'users.json') });
  org.extensions.gatewayModule = './extension.mjs';
  fs.writeFileSync(org.runtime.sessionKeyFile, 'fixture-session-key');
  fs.writeFileSync(org.runtime.usersFile, JSON.stringify(['ann', 'bob'].map(slug => ({ slug, unionId: slug, backend: 'legacy' }))));
  fs.writeFileSync(path.join(dir, 'organization.json'), JSON.stringify(org));
  fs.writeFileSync(path.join(dir, 'extension.mjs'), `
export function createGatewayExtension() {
  return { handle: async () => false, resolve: async (req, user) => ({ user, backend: 'aionui', cookie: 'c', port: ${upstreamPort},
    up: { address: { host: '127.0.0.1', port: ${upstreamPort} } },
    headers: req => ({ ...req.headers }), responseHeaders: h => h, relogin: async () => 'c', lost: () => {} }) };
}`);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
import http from 'node:http';
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function (port, host, cb) {
  if (port === 0) this.once('listening', () => console.log('PORT', this.address().port));
  return listen.call(this, 0, '127.0.0.1', typeof host === 'function' ? host : cb);
};
await import(${JSON.stringify(new URL('../gateway.mjs', import.meta.url).href)});
`], { env: { PATH: process.env.PATH, WORKPARTNER_ORG_DIR: dir, WP_UPLOAD_IDLE_MS: String(idleMs), WP_UPLOAD_RETRY_IDLE_MS: String(retryIdleMs) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stderr.on('data', d => { log += d; });
  t.after(() => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  const port = await new Promise((ok, no) => {
    let out = '';
    child.stdout.on('data', d => { out += d; const m = /PORT (\d+)/.exec(out); if (m) ok(+m[1]); });
    child.on('exit', code => no(new Error(`gateway exited ${code}: ${log}`)));
  });
  return { port, log: () => log };
}

function session(slug) {
  const data = Buffer.from(JSON.stringify({ u: slug, n: slug, e: Date.now() / 1000 + 600 })).toString('base64url');
  return 'wp_sid=' + data + '.' + crypto.createHmac('sha256', 'fixture-session-key').update(data).digest('base64url');
}

// Sends a multipart upload the way a browser streams it: keep-alive, headers first, then the body in 16 KB writes.
function upload(port, slug, id, file, { mode = '', abortAfter } = {}) {
  const boundary = '----wp' + crypto.randomBytes(8).toString('hex');
  const body = Buffer.concat([Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="${id}.bin"\r\n\r\n`),
    file, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  return new Promise(resolve => {
    const started = Date.now();
    const q = http.request({ host: '127.0.0.1', port, path: '/api/fs/upload', method: 'POST', agent: false,
      headers: { host: 'workspace.example.test', connection: 'keep-alive', cookie: session(slug), 'x-id': id, 'x-mode': mode,
        'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': body.length } }, r => {
      let text = ''; r.on('data', c => { text += c; });
      r.on('end', () => resolve({ status: r.statusCode, text, ms: Date.now() - started, sha: crypto.createHash('sha256').update(body).digest('hex'), size: body.length }));
    });
    q.on('error', e => resolve({ status: 'error ' + e.code, ms: Date.now() - started }));
    q.setTimeout(20000, () => { q.destroy(); resolve({ status: 'timeout', ms: Date.now() - started }); });
    if (abortAfter) setTimeout(() => q.destroy(), abortAfter);
    let i = 0;
    const step = () => { while (i < body.length) if (!q.write(body.subarray(i, i += 16384))) return q.once('drain', step); q.end(); };
    step();
  });
}

test('concurrent uploads arrive whole through a pre-router that drops early body bytes', async t => {
  const ws = await workspace(); t.after(ws.close);
  const gw = await gateway(t, ws.port, 5000);
  const results = await Promise.all(['ann', 'bob'].flatMap(slug => [0, 1, 2].map(k =>
    upload(gw.port, slug, `${slug}-${k}`, crypto.randomBytes(1_500_000 + k * 300_000)))));
  for (const [n, result] of results.entries()) {
    const id = `${n < 3 ? 'ann' : 'bob'}-${n % 3}`;
    assert.equal(result.status, 200, `${id}: ${result.text}`);
    assert.deepEqual(ws.received.get(id), { size: result.size, sha: result.sha }, id);
  }
});

test('a stuck workspace fails the upload with 504 and frees the queue', async t => {
  const ws = await workspace(); t.after(ws.close);
  const gw = await gateway(t, ws.port, 1000);
  const [stuck, next] = await Promise.all([
    upload(gw.port, 'ann', 'stuck', crypto.randomBytes(2_000_000), { mode: 'hang' }),
    new Promise(ok => setTimeout(ok, 100)).then(() => upload(gw.port, 'ann', 'next', crypto.randomBytes(500_000))),
  ]);
  assert.equal(stuck.status, 504);
  assert.equal(JSON.parse(stuck.text).code, 'UPLOAD_TIMEOUT');
  assert.ok(stuck.ms < 5000, `stuck upload took ${stuck.ms}ms`);
  assert.equal(next.status, 200);
  assert.deepEqual(ws.received.get('next'), { size: next.size, sha: next.sha });
  assert.match(gw.log(), /\[upload\] ann: POST \/api\/fs\/upload \d+ bytes: no progress for 1s; failed/);
});

test('one person stuck upload does not hold back another person', async t => {
  const ws = await workspace(); t.after(ws.close);
  const gw = await gateway(t, ws.port, 8000);
  const stuck = upload(gw.port, 'ann', 'stuck', crypto.randomBytes(2_000_000), { mode: 'hang' });
  await new Promise(ok => setTimeout(ok, 200));
  const other = await upload(gw.port, 'bob', 'other', crypto.randomBytes(1_000_000));
  assert.equal(other.status, 200);
  assert.ok(other.ms < 3000, `other person waited ${other.ms}ms`);
  assert.deepEqual(ws.received.get('other'), { size: other.size, sha: other.sha });
  assert.equal((await stuck).status, 504);
});

test('a browser that gives up releases its turn at once', async t => {
  const ws = await workspace(); t.after(ws.close);
  const gw = await gateway(t, ws.port, 8000);
  const left = upload(gw.port, 'ann', 'left', crypto.randomBytes(2_000_000), { mode: 'hang', abortAfter: 400 });
  await new Promise(ok => setTimeout(ok, 100));
  const next = await upload(gw.port, 'ann', 'after', crypto.randomBytes(500_000));
  assert.match(String((await left).status), /^error/);
  assert.equal(next.status, 200);
  assert.ok(next.ms < 3000, `next upload waited ${next.ms}ms`);
});

test('back-to-back uploads each get their own workspace connection', async t => {
  const ws = await workspace(); t.after(ws.close);
  const gw = await gateway(t, ws.port, 2000);
  for (let k = 0; k < 4; k++) {
    const result = await upload(gw.port, 'ann', `seq-${k}`, crypto.randomBytes(1_000_000 + k * 400_000));
    assert.equal(result.status, 200, `seq-${k}: ${result.status} after ${result.ms}ms ${result.text || ''}`);
    assert.deepEqual(ws.received.get(`seq-${k}`), { size: result.size, sha: result.sha }, `seq-${k}`);
  }
  assert.doesNotMatch(gw.log(), /\[upload\]/);
});

test('an upload the workspace stops reading goes again on a new connection and lands once', async t => {
  const ws = await workspace(); t.after(ws.close);
  const gw = await gateway(t, ws.port, 5000);
  const result = await upload(gw.port, 'ann', 'stalled', crypto.randomBytes(2_000_000), { mode: 'stall-once' });
  assert.equal(result.status, 200, `${result.status} after ${result.ms}ms ${result.text || ''}`);
  assert.ok(result.ms < 3000, `retry took ${result.ms}ms`);
  assert.deepEqual(ws.received.get('stalled'), { size: result.size, sha: result.sha });
  const stall = ws.stalls.get('stalled');
  assert.ok(stall.read < result.size, `the stalled attempt saw ${stall.read} of ${result.size} bytes`);
  assert.match(gw.log(), /\[upload\] ann: POST \/api\/fs\/upload \d+ bytes: no progress for 0.3s; retrying on a new connection/);
  assert.doesNotMatch(gw.log(), /failed/);
});
