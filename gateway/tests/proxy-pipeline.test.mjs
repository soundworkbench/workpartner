import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { brotliDecompressSync } from 'node:zlib';
import { compressor } from '../compress.mjs';
import { proxyPipeline } from '../proxy-pipeline.mjs';
import { gatewayFixture } from '../../tools/perf/gateway-fixture.mjs';

const waitForClose = stream => new Promise(resolve => stream.once('close', resolve));

test('client interruption does not invalidate the route', async () => {
  const upstream = new PassThrough();
  const response = new PassThrough();
  let lost = 0;
  proxyPipeline(upstream, response, { lost: () => { lost++; } });
  const closed = waitForClose(response);
  response.destroy();
  await closed;
  upstream.end('discarded');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lost, 0);
});

test('upstream stream errors invalidate the route', async () => {
  const upstream = new PassThrough();
  const response = new PassThrough();
  let lost = 0;
  proxyPipeline(upstream, response, { lost: () => { lost++; } });
  const closed = waitForClose(response);
  upstream.destroy(Object.assign(new Error('upstream failed'), { code: 'ECONNRESET' }));
  await closed;
  assert.equal(lost, 1);
});

test('already-closed or destroyed response destroys upstream and transform without calling lost or throwing', () => {
  for (const mode of ['destroyed', 'ended']) {
    const upstream = new PassThrough();
    const transform = compressor('br');
    const response = new PassThrough();
    let lost = 0;
    if (mode === 'destroyed') response.destroy();
    else response.end();
    assert.doesNotThrow(() => {
      proxyPipeline(upstream, response, { transform, lost: () => { lost++; } });
    });
    assert.equal(upstream.destroyed, true, mode);
    assert.equal(transform.destroyed, true, mode);
    assert.equal(lost, 0, mode);
  }
});

async function runHttpScenario(t, { compress, abortSide }) {
  let lost = 0;
  let upstreamRes;
  let resolveUpstreamClosed, resolveProxyClosed;
  const upstreamClosed = new Promise(resolve => { resolveUpstreamClosed = resolve; });
  const proxyClosed = new Promise(resolve => { resolveProxyClosed = resolve; });
  const chunk = crypto.randomBytes(64 * 1024);

  const upstreamServer = http.createServer((_req, res) => {
    upstreamRes = res;
    let stopped = false;
    res.once('close', () => { stopped = true; resolveUpstreamClosed(); });
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    const pump = () => {
      while (!stopped && !res.destroyed) {
        if (!res.write(chunk)) {
          res.once('drain', pump);
          return;
        }
        // Yield between chunks so abort events can interleave cleanly.
        setImmediate(pump);
        return;
      }
    };
    pump();
  });

  const proxyServer = http.createServer((req, res) => {
    res.once('close', resolveProxyClosed);
    let clientAborted = false;
    let upstreamResponse = false;
    let routeLost = false;
    const markLost = () => { if (!routeLost) { routeLost = true; lost += 1; } };
    let onClientClose;
    const up = http.request({ host: '127.0.0.1', port: upstreamServer.address().port, path: req.url, method: req.method }, ur => {
      upstreamResponse = true;
      res.off('close', onClientClose);
      if (clientAborted || res.destroyed || res.closed || res.writableEnded) {
        ur.destroy();
        return;
      }
      const headers = { ...ur.headers };
      if (compress) {
        delete headers['content-length'];
        headers['content-encoding'] = 'br';
      }
      res.writeHead(ur.statusCode, headers);
      proxyPipeline(ur, res, { transform: compress ? compressor('br') : null, lost: markLost });
    });
    onClientClose = () => {
      if (res.writableFinished) return;
      clientAborted = true;
      if (!upstreamResponse) up.destroy();
    };
    res.once('close', onClientClose);
    up.on('error', () => {
      res.off('close', onClientClose);
      if (clientAborted || res.destroyed || res.closed || res.writableEnded) return;
      markLost();
      if (!res.headersSent) res.destroy();
    });
    up.end();
  });

  upstreamServer.listen(0, '127.0.0.1');
  proxyServer.listen(0, '127.0.0.1');
  await Promise.all([once(upstreamServer, 'listening'), once(proxyServer, 'listening')]);
  t.after(async () => {
    proxyServer.closeAllConnections?.();
    upstreamServer.closeAllConnections?.();
    await Promise.all([
      new Promise(resolve => proxyServer.close(resolve)),
      new Promise(resolve => upstreamServer.close(resolve)),
    ]);
  });

  const clientDone = new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port: proxyServer.address().port, path: '/stream', method: 'GET' }, res => {
      let triggered = false;
      res.on('data', () => {
        if (triggered) return;
        triggered = true;
        if (abortSide === 'client') {
          req.destroy();
          resolve();
        } else {
          upstreamRes.socket.destroy();
        }
      });
      res.on('error', () => resolve());
      res.on('close', () => resolve());
    });
    req.on('error', () => resolve());
    req.end();
  });

  await Promise.all([clientDone, proxyClosed, upstreamClosed]);
  await new Promise(resolve => setTimeout(resolve, 30));
  return { lost };
}

test('real HTTP uncompressed stream: client disconnect mid-stream does not call lost', async t => {
  const { lost } = await runHttpScenario(t, { compress: false, abortSide: 'client' });
  assert.equal(lost, 0);
});

test('real HTTP br-compressed stream: client disconnect mid-stream does not call lost', async t => {
  const { lost } = await runHttpScenario(t, { compress: true, abortSide: 'client' });
  assert.equal(lost, 0);
});

test('real HTTP uncompressed stream: upstream reset mid-stream calls lost once', async t => {
  const { lost } = await runHttpScenario(t, { compress: false, abortSide: 'upstream' });
  assert.equal(lost, 1);
});

test('real HTTP br-compressed stream: upstream reset mid-stream calls lost once', async t => {
  const { lost } = await runHttpScenario(t, { compress: true, abortSide: 'upstream' });
  assert.equal(lost, 1);
});

for (const directPipeline of [false, true]) {
  test(`real HTTP: client disconnect before upstream response headers does not crash or call lost (${directPipeline ? 'direct proxyPipeline' : 'gateway proxy wiring'})`, async t => {
    let lost = 0;
    const uncaught = [];
    const onUncaught = err => { uncaught.push(err); };
    process.on('uncaughtException', onUncaught);
    t.after(() => process.off('uncaughtException', onUncaught));

    const timers = new Set();
    const upstreamServer = http.createServer((req, res) => {
      if (req.url === '/ok') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        return res.end('ok');
      }
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (res.destroyed || res.closed) return;
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('delayed-body');
      }, 300);
      timers.add(timer);
      res.once('close', () => { clearTimeout(timer); timers.delete(timer); });
    });

    const proxyServer = http.createServer((req, res) => {
      let clientAborted = false;
      let upstreamResponse = false;
      let routeLost = false;
      const markLost = () => { if (!routeLost) { routeLost = true; lost += 1; } };
      let onClientClose;
      const up = http.request({ host: '127.0.0.1', port: upstreamServer.address().port, path: req.url, method: req.method }, ur => {
        upstreamResponse = true;
        if (onClientClose) res.off('close', onClientClose);
        if (!directPipeline && (clientAborted || res.destroyed || res.closed || res.writableEnded)) {
          ur.destroy();
          return;
        }
        if (!res.destroyed && !res.closed && !res.writableEnded) {
          res.writeHead(ur.statusCode, ur.headers);
        }
        proxyPipeline(ur, res, { transform: req.url === '/slow' ? compressor('br') : null, lost: markLost });
      });
      if (!directPipeline) {
        onClientClose = () => {
          if (res.writableFinished) return;
          clientAborted = true;
          if (!upstreamResponse) up.destroy();
        };
        res.once('close', onClientClose);
      }
      up.on('error', () => {
        if (onClientClose) res.off('close', onClientClose);
        if (clientAborted || res.destroyed || res.closed || res.writableEnded) return;
        markLost();
      });
      up.end();
    });

    upstreamServer.listen(0, '127.0.0.1');
    proxyServer.listen(0, '127.0.0.1');
    await Promise.all([once(upstreamServer, 'listening'), once(proxyServer, 'listening')]);
    t.after(async () => {
      for (const timer of timers) clearTimeout(timer);
      proxyServer.closeAllConnections?.();
      upstreamServer.closeAllConnections?.();
      await Promise.all([
        new Promise(resolve => proxyServer.close(resolve)),
        new Promise(resolve => upstreamServer.close(resolve)),
      ]);
    });

    await new Promise(resolve => {
      const req = http.request({ host: '127.0.0.1', port: proxyServer.address().port, path: '/slow', method: 'GET' });
      req.on('error', () => resolve());
      req.on('close', () => resolve());
      req.end();
      setTimeout(() => req.destroy(), 80);
    });

    await new Promise(resolve => setTimeout(resolve, 350));

    const next = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: proxyServer.address().port, path: '/ok', method: 'GET' }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      req.end();
    });

    assert.deepEqual(uncaught, []);
    assert.equal(lost, 0);
    assert.equal(next.status, 200);
    assert.equal(next.body, 'ok');
  });
}

test('real gateway over HTTP survives client disconnect before upstream response headers without losing route', async t => {
  const uncaught = [];
  const onUncaught = err => { uncaught.push(err); };
  process.on('uncaughtException', onUncaught);
  t.after(() => process.off('uncaughtException', onUncaught));

  let loginHits = 0;
  const timers = new Set();
  const upstream = http.createServer((req, res) => {
    if (req.url === '/login') {
      loginHits += 1;
      res.writeHead(200, { 'set-cookie': ['session=synthetic'] });
      return res.end('{}');
    }
    if (req.url === '/slow') {
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (res.destroyed || res.closed) return;
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end('console.log("slow");');
      }, 300);
      timers.add(timer);
      res.once('close', () => { clearTimeout(timer); timers.delete(timer); });
      return;
    }
    res.writeHead(200, { 'content-type': 'application/javascript' });
    res.end('console.log("ok");');
  });

  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(async () => {
    for (const timer of timers) clearTimeout(timer);
    upstream.closeAllConnections?.();
    await new Promise(resolve => upstream.close(resolve));
  });
  const fixture = await gatewayFixture({ address: { host: '127.0.0.1', port: upstream.address().port } });
  t.after(() => fixture.close());
  fixture.server.listen(0, '127.0.0.1');
  await once(fixture.server, 'listening');

  const httpGet = route => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: fixture.server.address().port,
      path: route,
      method: 'GET',
      headers: { host: 'perf.test', cookie: fixture.cookie, 'accept-encoding': 'br' },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        const body = res.headers['content-encoding'] === 'br' ? brotliDecompressSync(raw).toString('utf8') : raw.toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, body });
      });
    });
    req.on('error', reject);
    req.end();
  });

  const warmup = await httpGet('/assets/ok.js');
  assert.equal(warmup.status, 200);
  assert.equal(warmup.body, 'console.log("ok");');
  assert.equal(loginHits, 1);

  await new Promise(resolve => {
    const req = http.request({
      host: '127.0.0.1',
      port: fixture.server.address().port,
      path: '/slow',
      method: 'GET',
      headers: { host: 'perf.test', cookie: fixture.cookie, 'accept-encoding': 'br' },
    });
    req.on('error', () => resolve());
    req.on('close', () => resolve());
    req.end();
    setTimeout(() => req.destroy(), 80);
  });

  await new Promise(resolve => setTimeout(resolve, 350));

  const afterAbort = await httpGet('/assets/ok.js');
  assert.deepEqual(uncaught, []);
  assert.equal(afterAbort.status, 200);
  assert.equal(afterAbort.body, 'console.log("ok");');
  assert.equal(loginHits, 1, 'client disconnect before upstream headers must not invalidate aionui route/session');
});
