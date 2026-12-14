import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { compressor } from '../compress.mjs';
import { proxyPipeline } from '../proxy-pipeline.mjs';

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
    const up = http.request({ host: '127.0.0.1', port: upstreamServer.address().port, path: req.url, method: req.method }, ur => {
      const headers = { ...ur.headers };
      if (compress) {
        delete headers['content-length'];
        headers['content-encoding'] = 'br';
      }
      res.writeHead(ur.statusCode, headers);
      proxyPipeline(ur, res, { transform: compress ? compressor('br') : null, lost: () => { lost++; } });
    });
    up.on('error', () => {});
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
