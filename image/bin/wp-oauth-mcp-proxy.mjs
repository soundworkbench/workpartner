#!/usr/bin/env node
import http from 'node:http';
import https from 'node:https';
import { readFile } from 'node:fs/promises';
import { oauthProxySettings } from './wp-oauth-mcp-settings.mjs';

const LIMIT = 10 * 1024 * 1024;
const active = new Set();

function fail(res, status, error) {
  if (res.destroyed) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ error }));
}

function start(settings) {
  const byId = new Map(settings.servers.map(entry => [entry.id, entry]));
  // Handle missing Host here too, so every forbidden request gets the same JSON response.
  const server = http.createServer({ requireHostHeader: false }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.headers.host?.toLowerCase() !== `127.0.0.1:${settings.port}`
      || req.headers.origin !== undefined
      || (req.headers['sec-fetch-site'] !== undefined && req.headers['sec-fetch-site'] !== 'none')) {
      fail(res, 403, 'forbidden');
      return;
    }
    const match = /^\/mcp\/([a-z0-9][a-z0-9-]{0,47})$/.exec(req.url || '');
    const target = match && byId.get(match[1]);
    if (!target) {
      fail(res, 404, 'not_found');
      req.resume();
      return;
    }
    if (!['POST', 'GET', 'DELETE'].includes(req.method)) {
      res.setHeader('Allow', 'POST, GET, DELETE');
      fail(res, 405, 'method_not_allowed');
      req.resume();
      return;
    }
    if (req.method === 'POST'
      && req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
      fail(res, 415, 'unsupported_media_type');
      req.resume();
      return;
    }

    let upstream;
    const cancel = () => upstream?.destroy();
    res.on('close', cancel);
    req.on('aborted', cancel);

    try {
      // Read for every request. Credentials exist only in this request's memory.
      let token;
      try {
        token = await readFile(process.env.WP_MARKET_TOKEN_FILE || '/data/.zp-market-token', 'utf8');
        token = token.replace(/\r?\n$/, '');
        if (!/^[A-Za-z0-9._~+\/-]+=*$/.test(token) || /[\x00-\x20\x7f]/.test(token)
          || token.length > 8192) throw new Error();
      } catch {
        fail(res, 503, 'oauth_mcp_token_unavailable');
        req.resume();
        return;
      }

      let body = null;
      if (req.method === 'POST') {
        if (Number(req.headers['content-length']) > LIMIT) {
          fail(res, 413, 'request_too_large');
          req.resume();
          return;
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > LIMIT) {
            fail(res, 413, 'request_too_large');
            req.resume();
            return;
          }
          chunks.push(chunk);
        }
        if (res.destroyed) return;
        body = Buffer.concat(chunks, size);
      } else {
        req.resume();
      }

      const headers = { authorization: `Bearer ${token}` };
      if (body !== null) headers['content-length'] = body.length;
      for (const name of ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']) {
        if (req.headers[name]) headers[name] = req.headers[name];
      }

      upstream = (target.upstream.protocol === 'https:' ? https : http).request(
        target.upstream,
        { method: req.method, headers },
        response => {
          const responseHeaders = { 'Cache-Control': 'no-store' };
          for (const name of ['content-type', 'mcp-session-id', 'mcp-protocol-version']) {
            if (response.headers[name]) responseHeaders[name] = response.headers[name];
          }
          res.writeHead(response.statusCode || 502, responseHeaders);
          res.flushHeaders();
          response.on('error', () => res.destroy());
          response.pipe(res);
        },
      );
      active.add(upstream);
      upstream.on('close', () => active.delete(upstream));
      upstream.on('error', () => fail(res, 502, 'oauth_mcp_upstream_unavailable'));
      upstream.setTimeout(180000, () => upstream.destroy());
      if (body !== null) upstream.end(body);
      else upstream.end();
    } catch {
      cancel();
      fail(res, 502, 'oauth_mcp_upstream_unavailable');
    }
  });

  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.timeout = 0;
  server.on('clientError', (_error, socket) => socket.destroy());
  server.on('error', () => { console.error('OAuth MCP proxy listener unavailable.'); process.exitCode = 1; });
  server.listen(settings.port, '127.0.0.1');

  const stop = () => {
    for (const request of active) request.destroy();
    server.close();
    server.closeAllConnections();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

try {
  const settings = oauthProxySettings();
  if (process.argv.includes('--check')) {
    if (settings) {
      console.log(JSON.stringify(settings.servers.map(({ id, name, autoRegister, url }) => ({
        id, name, autoRegister, url,
      }))));
    } else {
      process.exitCode = 1;
    }
  } else if (settings) {
    start(settings);
  }
} catch {
  console.error('OAuth MCP proxy configuration unavailable.');
  process.exitCode = 1;
}
