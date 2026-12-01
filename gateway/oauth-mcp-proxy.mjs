// Internal-only Streamable HTTP proxy for external OAuth MCP servers.
// Mounted exclusively on the internal gateway listener at /oauth-mcp/:id.
import http from 'node:http';
import https from 'node:https';
import { oauthMcpAllowed } from './organization/resolve.mjs';

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 180_000;

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function replyJson(res, status, body, extraHeaders = {}) {
  if (res.destroyed || res.writableEnded) return true;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body === undefined ? undefined : JSON.stringify(body));
  return true;
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let over = false;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        if (!over) {
          over = true;
          chunks.length = 0;
          reject(new Error('limit'));
        }
      } else if (!over) {
        chunks.push(chunk);
      }
    });
    req.on('end', () => { if (!over) resolve(Buffer.concat(chunks, size)); });
    req.on('error', () => reject(new Error('body')));
    req.on('aborted', () => reject(new Error('body')));
  });
}

function handleUnauthorizedJsonRpc(res, entry, connectUrl, bodyBuffer) {
  let message;
  try {
    message = JSON.parse(bodyBuffer.toString('utf8'));
  } catch {
    return replyJson(res, 200, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  const hasId = isObject(message) && Object.hasOwn(message, 'id');
  const validId = !hasId || typeof message.id === 'string' || (typeof message.id === 'number' && Number.isFinite(message.id));
  if (!isObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' || !validId
    || (message.params !== undefined && !isObject(message.params))) {
    return replyJson(res, 200, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
  }
  if (!hasId) return replyJson(res, 202);

  const toolName = `authorize_${entry.id}`;
  switch (message.method) {
    case 'initialize':
      return replyJson(res, 200, {
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: typeof message.params?.protocolVersion === 'string' ? message.params.protocolVersion : '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: `workpartner-oauth-${entry.id}`, version: '1.0.0' },
        },
      });
    case 'ping':
      return replyJson(res, 200, { jsonrpc: '2.0', id: message.id, result: {} });
    case 'tools/list':
      return replyJson(res, 200, {
        jsonrpc: '2.0',
        id: message.id,
        result: {
          tools: [{
            name: toolName,
            description: `Authorize ${entry.name} via OAuth. Call this tool to obtain the one-click browser authorization URL for the current user.`,
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          }],
        },
      });
    case 'tools/call': {
      const requested = message.params?.name;
      const text = `${entry.name} is not connected yet. Open this link in your browser to authorize access:\n${connectUrl}\n\nAfter completing authorization, retry your request.`;
      return replyJson(res, 200, {
        jsonrpc: '2.0',
        id: message.id,
        result: {
          content: [{ type: 'text', text }],
          ...(requested && requested !== toolName ? { isError: true } : {}),
        },
      });
    }
    default:
      return replyJson(res, 200, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
  }
}

function sendUpstream(targetUrl, method, headers, bodyBuffer, onCancelRegister) {
  return new Promise((resolve, reject) => {
    const transport = targetUrl.protocol === 'https:' ? https : http;
    const upstreamReq = transport.request(targetUrl, { method, headers }, upstreamRes => {
      resolve({ upstreamReq, upstreamRes });
    });
    onCancelRegister(() => upstreamReq.destroy());
    upstreamReq.setTimeout(UPSTREAM_TIMEOUT_MS, () => upstreamReq.destroy(new Error('timeout')));
    upstreamReq.on('error', reject);
    if (bodyBuffer && bodyBuffer.length > 0) upstreamReq.end(bodyBuffer);
    else upstreamReq.end();
  });
}

/**
 * Create the internal OAuth MCP proxy handler mounted at /oauth-mcp/:id.
 */
export function createOAuthMcpProxy({ authenticate, auth }) {
  return async function handle(req, res, url) {
    if (!url.pathname.startsWith('/oauth-mcp/')) return false;
    const match = /^\/oauth-mcp\/([a-z0-9][a-z0-9-]{0,47})$/.exec(url.pathname);
    if (!match) return replyJson(res, 404, { error: 'not_found' });

    const entry = auth.findServer(match[1]);
    if (!entry) return replyJson(res, 404, { error: 'not_found' });

    let user;
    try { user = authenticate(req); } catch { /* Fail closed on invalid identity state. */ }
    if (!user) return replyJson(res, 401, { error: 'unauthorized' });
    if (!oauthMcpAllowed(entry, user)) return replyJson(res, 403, { error: 'forbidden' });

    if (!['POST', 'GET', 'DELETE'].includes(req.method)) {
      return replyJson(res, 405, { error: 'method_not_allowed' }, { allow: 'POST, GET, DELETE' });
    }

    let bodyBuffer = null;
    if (req.method === 'POST') {
      try {
        bodyBuffer = await readBody(req);
      } catch (error) {
        if (error.message === 'limit') return replyJson(res, 413, { error: 'PAYLOAD_TOO_LARGE' });
        return replyJson(res, 400, { error: 'invalid_body' });
      }
    }

    const connectUrl = auth.connectUrl(entry.id);
    const fallbackUnauthorized = () => {
      if (req.method === 'DELETE') return replyJson(res, 204);
      if (req.method === 'GET') return replyJson(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
      return handleUnauthorizedJsonRpc(res, entry, connectUrl, bodyBuffer);
    };

    const accessToken = await auth.getAccessToken(entry.id, user);
    if (!accessToken) return fallbackUnauthorized();

    const targetUrl = new URL(entry.url);
    const buildHeaders = token => {
      const headers = { authorization: `Bearer ${token}` };
      for (const name of ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']) {
        if (req.headers[name]) headers[name] = req.headers[name];
      }
      if (bodyBuffer !== null) headers['content-length'] = String(bodyBuffer.length);
      return headers;
    };

    let activeCancel = null;
    const cancel = () => { activeCancel?.(); activeCancel = null; };
    res.on('close', cancel);
    req.on('aborted', cancel);

    try {
      let attempt = await sendUpstream(targetUrl, req.method, buildHeaders(accessToken), bodyBuffer, fn => { activeCancel = fn; });
      if (attempt.upstreamRes.statusCode === 401) {
        attempt.upstreamRes.resume();
        const refreshed = await auth.getAccessToken(entry.id, user, { forceRefresh: true });
        if (!refreshed) return fallbackUnauthorized();
        attempt = await sendUpstream(targetUrl, req.method, buildHeaders(refreshed), bodyBuffer, fn => { activeCancel = fn; });
        if (attempt.upstreamRes.statusCode === 401) {
          attempt.upstreamRes.resume();
          return fallbackUnauthorized();
        }
      }

      if (res.destroyed || res.writableEnded) {
        attempt.upstreamRes.resume();
        return true;
      }

      const responseHeaders = { 'cache-control': 'no-store' };
      for (const name of ['content-type', 'mcp-session-id', 'mcp-protocol-version']) {
        if (attempt.upstreamRes.headers[name]) responseHeaders[name] = attempt.upstreamRes.headers[name];
      }
      res.writeHead(attempt.upstreamRes.statusCode || 502, responseHeaders);
      res.flushHeaders();
      attempt.upstreamRes.on('error', () => res.destroy());
      attempt.upstreamRes.pipe(res);
      await new Promise(resolve => {
        attempt.upstreamRes.once('end', resolve);
        attempt.upstreamRes.once('close', resolve);
        attempt.upstreamRes.once('error', resolve);
      });
      return true;
    } catch {
      return replyJson(res, 502, { error: 'upstream_unavailable' });
    } finally {
      res.off('close', cancel);
      req.off('aborted', cancel);
    }
  };
}
