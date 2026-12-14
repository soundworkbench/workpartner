import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { rejectUpgrade } from './desktop-relay.mjs';
import { codexAcpAdmitted, codexAcpPolicy } from './organization/resolve.mjs';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SLUG_RE = /^[a-z][a-z0-9-]{0,31}$/;
const ALLOWED_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);
const ALLOWED_ACP_METHODS = new Set([
  'initialize',
  'authenticate',
  'session/new',
  'session/load',
  'session/prompt',
  'session/cancel',
  'session/set_config_option',
  'session/set_model',
  'session/set_mode',
]);
const MAX_WS_PAYLOAD = 32 * 1024 * 1024;
const MAX_MCP_BODY = 2 * 1024 * 1024;
const MAX_SESSION_OWNERS = 4096;
const INTERNAL_ERROR_CODE = -32603;
export const MCP_PATH_PREFIX = '/_wp/mcp/acp/';
export const POD_ACP_PATH = '/_wp/acp/pod';
const POD_WS_PATH = POD_ACP_PATH;

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function isValidCloseCode(code) {
  return Number.isInteger(code) && (
    (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006)
    || (code >= 3000 && code <= 4999)
  );
}

function truncateCloseReason(reason, maxBytes = 120) {
  const str = String(reason ?? '');
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  let out = '';
  for (const ch of str) {
    if (Buffer.byteLength(out + ch, 'utf8') > maxBytes) break;
    out += ch;
  }
  return out;
}

function parseBoundedInt(raw, min, max) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (!/^\d+$/.test(String(raw))) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
}

function readUpstreamToken(tokensDirectory, slug) {
  if (!SLUG_RE.test(slug) || typeof tokensDirectory !== 'string' || !tokensDirectory.startsWith('/')) return null;
  const base = path.resolve(tokensDirectory);
  const file = path.resolve(base, `${slug}.key`);
  if (!file.startsWith(base + path.sep)) return null;
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw || /[\r\n]/.test(raw)) return null;
    return raw;
  } catch {
    return null;
  }
}

// Optional gateway-only Cloudflare Access service-token headers for upstream entry.
// Included only when BOTH values are non-empty; omitted cleanly for direct internal cluster tunnels.
// Never read from organization.json or exposed to user containers.
function resolveCfAccessHeaders(cfAccessHeaders, env) {
  const rawId = cfAccessHeaders !== undefined
    ? (cfAccessHeaders?.clientId ?? cfAccessHeaders?.['CF-Access-Client-Id'])
    : env?.WP_CODEX_ACP_CF_ACCESS_CLIENT_ID;
  const rawSecret = cfAccessHeaders !== undefined
    ? (cfAccessHeaders?.clientSecret ?? cfAccessHeaders?.['CF-Access-Client-Secret'])
    : env?.WP_CODEX_ACP_CF_ACCESS_CLIENT_SECRET;
  const clientId = typeof rawId === 'string' ? rawId.trim() : '';
  const clientSecret = typeof rawSecret === 'string' ? rawSecret.trim() : '';
  if (!clientId || !clientSecret || /[\r\n]/.test(clientId) || /[\r\n]/.test(clientSecret)) {
    return {};
  }
  return {
    'CF-Access-Client-Id': clientId,
    'CF-Access-Client-Secret': clientSecret,
  };
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.destroyed || res.writableEnded) return;
  const headers = { 'cache-control': 'no-store', ...extraHeaders };
  if (payload === null || payload === undefined) {
    res.writeHead(status, { ...headers, 'content-length': '0' });
    res.end();
    return;
  }
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    ...headers,
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
  });
  res.end(body);
}

function readBodyLimited(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const declared = req.headers['content-length'];
    if (declared !== undefined) {
      const length = Number(declared);
      if (Number.isFinite(length) && length > maxBytes) {
        req.resume();
        const err = new Error('Payload too large');
        err.code = 'TOO_LARGE';
        return reject(err);
      }
    }
    const chunks = [];
    let total = 0;
    let settled = false;
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      if (err) reject(err); else resolve(value);
    };
    const onData = chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error('Payload too large');
        err.code = 'TOO_LARGE';
        req.pause();
        return done(err);
      }
      chunks.push(chunk);
    };
    const onEnd = () => done(null, Buffer.concat(chunks, total));
    const onError = err => done(err);
    const onAborted = () => {
      const err = new Error('Client aborted');
      err.code = 'ABORTED';
      done(err);
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

export function createCodexAcpRelay({
  organizationData,
  SESSION_KEY,
  sessionKey,
  authenticate,
  publicOrigin,
  now = Date.now,
  audit = record => console.log(JSON.stringify(record)),
  timing = {},
  env = process.env,
  cfAccessHeaders,
  createUpstreamWs,
}) {
  const hmacKey = sessionKey ?? SESSION_KEY;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD, perMessageDeflate: false });
  const activeBySlug = new Map();
  const bridgesById = new Map();
  const sessionOwners = new Map();
  const cleanOrigin = String(publicOrigin || '').replace(/\/+$/, '');
  const mcpTokenTtlSec = Number.isFinite(timing.mcpTokenTtlSec) ? timing.mcpTokenTtlSec : 1200;
  const mcpTimeoutMs = Number.isFinite(timing.mcpTimeoutMs) ? timing.mcpTimeoutMs : 55000;
  const connectTimeoutMs = Number.isFinite(timing.connectTimeoutMs) ? timing.connectTimeoutMs : 15000;

  function log(event, extra = {}) {
    try { audit({ at: new Date(now()).toISOString(), subsystem: 'codex-acp-relay', event, ...extra }); } catch {}
  }

  function recordSessionOwner(sessionId, slug) {
    if (typeof sessionId !== 'string' || !sessionId) return;
    if (sessionOwners.has(sessionId)) sessionOwners.delete(sessionId);
    while (sessionOwners.size >= MAX_SESSION_OWNERS) {
      const oldest = sessionOwners.keys().next().value;
      if (oldest === undefined) break;
      sessionOwners.delete(oldest);
    }
    sessionOwners.set(sessionId, { slug, updatedAt: now() });
  }

  function signMcpToken(slug, bridgeId, exp) {
    return crypto.createHmac('sha256', String(hmacKey))
      .update(`codex-acp-mcp:${slug}:${bridgeId}:${exp}`)
      .digest('base64url');
  }

  function issueMcpToken(slug, bridgeId) {
    const exp = Math.floor(now() / 1000) + mcpTokenTtlSec;
    return `${exp}.${signMcpToken(slug, bridgeId, exp)}`;
  }

  function parseBearerToken(authHeader) {
    if (typeof authHeader !== 'string') return null;
    const match = /^Bearer\s+(\d+)\.([A-Za-z0-9_-]+)$/i.exec(authHeader.trim());
    if (!match) return null;
    const exp = Number(match[1]);
    if (!Number.isSafeInteger(exp)) return null;
    return { exp, sig: match[2] };
  }

  function verifyMcpToken(parsed, slug, bridgeId) {
    if (!parsed) return false;
    if (parsed.exp <= Math.floor(now() / 1000)) return false;
    const expected = signMcpToken(slug, bridgeId, parsed.exp);
    const left = Buffer.from(parsed.sig, 'utf8');
    const right = Buffer.from(expected, 'utf8');
    return left.length === right.length && crypto.timingSafeEqual(left, right);
  }

  function buildMcpServers(slug, bridgeId) {
    return [{
      type: 'http',
      name: 'workpartner-tools',
      url: `${cleanOrigin}${MCP_PATH_PREFIX}${bridgeId}`,
      headers: [{ name: 'Authorization', value: `Bearer ${issueMcpToken(slug, bridgeId)}` }],
    }];
  }

  function sendToPod(bridge, message) {
    if (bridge.closed || !bridge.podWs || bridge.podWs.readyState !== WebSocket.OPEN) return false;
    const text = JSON.stringify(message);
    if (Buffer.byteLength(text) > MAX_WS_PAYLOAD) return false;
    bridge.podWs.send(text, err => {
      if (err) bridge.teardown(1011, 'pod_send_error');
    });
    return true;
  }

  function sendToUpstream(bridge, payload) {
    if (bridge.closed) return false;
    const text = JSON.stringify(payload);
    if (Buffer.byteLength(text) > MAX_WS_PAYLOAD) return false;
    if (!bridge.upstreamWs || bridge.upstreamWs.readyState === WebSocket.CONNECTING) {
      if (bridge.outboundQueue.length >= 256) return false;
      bridge.outboundQueue.push(text);
      return true;
    }
    if (bridge.upstreamWs.readyState !== WebSocket.OPEN) return false;
    bridge.upstreamWs.send(text, err => {
      if (err) bridge.teardown(1011, 'upstream_send_error');
    });
    return true;
  }

  function handlePodMessage(bridge, rawData, isBinary) {
    if (bridge.closed) return;
    if (isBinary) return bridge.teardown(1003, 'binary_unsupported');
    let envelope;
    try { envelope = JSON.parse(rawData.toString('utf8')); }
    catch { return bridge.teardown(1003, 'invalid_json'); }
    if (!isPlainObject(envelope) || typeof envelope.type !== 'string') {
      return bridge.teardown(1003, 'invalid_envelope');
    }

    if (envelope.type === 'mcp_response') {
      const reqId = typeof envelope.reqId === 'string' ? envelope.reqId : null;
      if (!reqId) return;
      const pending = bridge.pendingMcp.get(reqId);
      if (!pending) return;
      bridge.pendingMcp.delete(reqId);
      const status = Number.isInteger(envelope.status) && envelope.status >= 200 && envelope.status < 600
        ? envelope.status
        : 200;
      pending.resolve({ status, body: envelope.body ?? null });
      return;
    }

    if (envelope.type !== 'acp' || !isPlainObject(envelope.payload)) return;
    let payload = envelope.payload;

    // Enforce strict ACP method allowlist for requests/notifications; permit responses to upstream requests.
    if (Object.hasOwn(payload, 'method')) {
      if (typeof payload.method !== 'string' || !ALLOWED_ACP_METHODS.has(payload.method)) {
        log('method_not_allowed', { slug: bridge.slug, bridgeId: bridge.bridgeId, method: String(payload.method).slice(0, 64) });
        if (Object.hasOwn(payload, 'id') && payload.id !== undefined) {
          sendToPod(bridge, {
            type: 'acp',
            payload: {
              jsonrpc: '2.0',
              id: payload.id,
              error: { code: -32601, message: 'Method not allowed' },
            },
          });
        }
        return;
      }
    } else {
      const isResponse = Object.hasOwn(payload, 'id') && payload.id !== undefined
        && (Object.hasOwn(payload, 'result') || Object.hasOwn(payload, 'error'));
      if (!isResponse) return;
      sendToUpstream(bridge, payload);
      return;
    }

    if (payload.method === 'session/new') {
      const params = isPlainObject(payload.params) ? { ...payload.params } : {};
      params.mcpServers = buildMcpServers(bridge.slug, bridge.bridgeId);
      payload = { ...payload, params };
      if (payload.id !== undefined && payload.id !== null) {
        bridge.pendingNewIds.add(payload.id);
      }
      sendToUpstream(bridge, payload);
      return;
    }

    if (payload.method === 'session/load') {
      const params = isPlainObject(payload.params) ? { ...payload.params } : {};
      const sessionId = params.sessionId;
      if (typeof sessionId !== 'string' || !sessionId.trim()) {
        sendToPod(bridge, {
          type: 'acp',
          payload: {
            jsonrpc: '2.0',
            id: payload.id ?? null,
            error: { code: -32602, message: 'Invalid sessionId' },
          },
        });
        return;
      }
      const owner = sessionOwners.get(sessionId);
      if (owner && owner.slug !== bridge.slug) {
        log('session_load_denied', { slug: bridge.slug, bridgeId: bridge.bridgeId });
        sendToPod(bridge, {
          type: 'acp',
          payload: {
            jsonrpc: '2.0',
            id: payload.id ?? null,
            error: { code: -32602, message: 'Session access denied' },
          },
        });
        return;
      }
      params.mcpServers = buildMcpServers(bridge.slug, bridge.bridgeId);
      payload = { ...payload, params };
      if (payload.id !== undefined && payload.id !== null) {
        bridge.pendingLoadIds.set(payload.id, sessionId);
      }
      sendToUpstream(bridge, payload);
      return;
    }

    sendToUpstream(bridge, payload);
  }

  function handleUpstreamMessage(bridge, rawData, isBinary) {
    if (bridge.closed || isBinary) return;
    let msg;
    try { msg = JSON.parse(rawData.toString('utf8')); } catch { return; }
    if (!isPlainObject(msg)) return;
    if (msg.id !== undefined && msg.id !== null) {
      if (bridge.pendingNewIds.delete(msg.id)) {
        if (!msg.error && typeof msg.result?.sessionId === 'string') {
          recordSessionOwner(msg.result.sessionId, bridge.slug);
        }
      } else if (bridge.pendingLoadIds.has(msg.id)) {
        const sid = bridge.pendingLoadIds.get(msg.id);
        bridge.pendingLoadIds.delete(msg.id);
        if (!msg.error) recordSessionOwner(sid, bridge.slug);
      }
    }
    sendToPod(bridge, { type: 'acp', payload: msg });
  }

  function upgrade(req, socket, head) {
    let url;
    try { url = new URL(req.url, 'http://gateway.internal'); }
    catch { return rejectUpgrade(socket, 400); }
    if (url.pathname !== POD_WS_PATH) return rejectUpgrade(socket, 404);

    const user = authenticate(req);
    if (!user || !user.slug) return rejectUpgrade(socket, 401);
    if (!SLUG_RE.test(user.slug)) return rejectUpgrade(socket, 403);
    if (!codexAcpAdmitted(organizationData, user)) return rejectUpgrade(socket, 403);

    const policy = codexAcpPolicy(organizationData);
    if (!policy.enabled || !policy.upstreamUrl || !policy.tokensDirectory) {
      return rejectUpgrade(socket, 403);
    }

    const upstreamToken = readUpstreamToken(policy.tokensDirectory, user.slug);
    if (!upstreamToken) {
      log('missing_upstream_token', { slug: user.slug });
      return rejectUpgrade(socket, 503);
    }

    const isBridgeStale = existing => {
      const podDead = !existing.podWs || existing.podWs.readyState >= WebSocket.CLOSING;
      const upstreamDead = existing.upstreamWs && existing.upstreamWs.readyState >= WebSocket.CLOSING;
      return existing.closed || podDead || upstreamDead;
    };

    const existing = activeBySlug.get(user.slug);
    if (existing) {
      if (isBridgeStale(existing)) {
        existing.teardown(1001, 'stale_replaced');
      } else {
        log('reject_concurrent', { slug: user.slug });
        return rejectUpgrade(socket, 429, { 'Retry-After': '2' });
      }
    }

    const rawModel = url.searchParams.get('model');
    const model = policy.models.some(m => m.id === rawModel) ? rawModel : policy.defaultModel;
    const rawEffort = url.searchParams.get('reasoning_effort');
    const reasoningEffort = ALLOWED_EFFORTS.has(rawEffort) ? rawEffort : policy.defaultEffort;
    const idleTimeout = parseBoundedInt(url.searchParams.get('idle_timeout'), 30, 300);
    const maxSessionSec = parseBoundedInt(url.searchParams.get('max_session_sec'), 60, 900);

    let upstreamUrl;
    try {
      const parsed = new URL(policy.upstreamUrl);
      parsed.searchParams.set('model', model);
      parsed.searchParams.set('reasoning_effort', reasoningEffort);
      if (idleTimeout !== null) parsed.searchParams.set('idle_timeout', String(idleTimeout));
      if (maxSessionSec !== null) parsed.searchParams.set('max_session_sec', String(maxSessionSec));
      upstreamUrl = parsed.href;
    } catch {
      return rejectUpgrade(socket, 503);
    }

    let preUpgradeAborted = false;
    const onPreUpgradeAbort = () => { preUpgradeAborted = true; };
    socket.once('error', onPreUpgradeAbort);
    socket.once('close', onPreUpgradeAbort);

    // Register activeBySlug / bridgesById ONLY after handleUpgrade succeeds so failed handshakes never leak a 429 slot.
    wss.handleUpgrade(req, socket, head, podWs => {
      socket.off('error', onPreUpgradeAbort);
      socket.off('close', onPreUpgradeAbort);

      if (preUpgradeAborted || socket.destroyed) {
        try { podWs.terminate(); } catch {}
        return;
      }

      const winner = activeBySlug.get(user.slug);
      if (winner) {
        if (isBridgeStale(winner)) {
          winner.teardown(1001, 'stale_replaced');
        } else {
          log('reject_concurrent', { slug: user.slug });
          try { podWs.close(4029, 'concurrent_connection'); } catch {
            try { podWs.terminate(); } catch {}
          }
          return;
        }
      }

      const bridgeId = crypto.randomUUID();
      const bridge = {
        bridgeId,
        slug: user.slug,
        podWs,
        upstreamWs: null,
        closed: false,
        outboundQueue: [],
        pendingNewIds: new Set(),
        pendingLoadIds: new Map(),
        pendingMcp: new Map(),
        connectTimer: null,
        teardown(code = 1000, reason = 'closed') {
          if (bridge.closed) return;
          bridge.closed = true;
          clearTimeout(bridge.connectTimer);
          bridgesById.delete(bridgeId);
          if (activeBySlug.get(user.slug) === bridge) activeBySlug.delete(user.slug);
          for (const [reqId, pending] of bridge.pendingMcp.entries()) {
            bridge.pendingMcp.delete(reqId);
            pending.fail(503, 'Bridge disconnected');
          }
          for (const ws of [bridge.podWs, bridge.upstreamWs]) {
            if (!ws) continue;
            try {
              if (ws.readyState === WebSocket.OPEN) {
                const safeCode = isValidCloseCode(code) ? code : 1000;
                ws.close(safeCode, truncateCloseReason(reason, 120));
                const killTimer = setTimeout(() => { try { ws.terminate(); } catch {} }, 1000);
                killTimer.unref();
                ws.once('close', () => clearTimeout(killTimer));
              } else if (ws.readyState === WebSocket.CONNECTING) {
                ws.terminate();
              }
            } catch {
              try { ws.terminate(); } catch {}
            }
          }
          log('disconnect', { slug: user.slug, bridgeId, code, reason });
        },
      };

      activeBySlug.set(user.slug, bridge);
      bridgesById.set(bridgeId, bridge);
      log('connect', { slug: user.slug, bridgeId, model, reasoningEffort });

      socket.once('error', () => bridge.teardown(1011, 'pod_socket_error'));
      socket.once('close', () => bridge.teardown(1006, 'pod_socket_closed'));
      podWs.on('message', (data, isBinary) => handlePodMessage(bridge, data, isBinary));
      podWs.on('close', (code, reason) => bridge.teardown(code || 1000, reason?.toString() || 'pod_closed'));
      podWs.on('error', () => bridge.teardown(1011, 'pod_error'));

      const wsOptions = {
        headers: {
          Authorization: `Bearer ${upstreamToken}`,
          'User-Agent': 'workpartner-acp-gateway/1.0',
          ...resolveCfAccessHeaders(cfAccessHeaders, env),
        },
        perMessageDeflate: false,
        maxPayload: MAX_WS_PAYLOAD,
      };

      let upstreamWs;
      try {
        upstreamWs = createUpstreamWs
          ? createUpstreamWs(upstreamUrl, wsOptions)
          : new WebSocket(upstreamUrl, wsOptions);
      } catch {
        return bridge.teardown(4502, 'upstream_connect_failed');
      }
      bridge.upstreamWs = upstreamWs;

      bridge.connectTimer = setTimeout(() => {
        if (!bridge.closed && upstreamWs.readyState === WebSocket.CONNECTING) {
          bridge.teardown(4504, 'upstream_timeout');
        }
      }, connectTimeoutMs);
      bridge.connectTimer.unref();

      upstreamWs.on('open', () => {
        clearTimeout(bridge.connectTimer);
        if (bridge.closed) {
          try { upstreamWs.close(1000, 'closed'); } catch {}
          return;
        }
        while (bridge.outboundQueue.length > 0 && upstreamWs.readyState === WebSocket.OPEN) {
          const text = bridge.outboundQueue.shift();
          upstreamWs.send(text, err => {
            if (err) bridge.teardown(1011, 'upstream_send_error');
          });
        }
      });
      upstreamWs.on('message', (data, isBinary) => handleUpstreamMessage(bridge, data, isBinary));
      upstreamWs.on('close', (code, reason) => bridge.teardown(code || 1000, reason?.toString('utf8') || 'upstream_closed'));
      upstreamWs.on('error', err => {
        const match = /Unexpected server response:\s*(\d{3})/.exec(String(err?.message || ''));
        const status = match ? Number(match[1]) : 0;
        if (status === 401) return bridge.teardown(4401, 'upstream_auth_error');
        if (status === 403) return bridge.teardown(4403, 'upstream_auth_error');
        if (status === 429 || status === 503) return bridge.teardown(4503, 'upstream_overloaded');
        if (status === 504) return bridge.teardown(4504, 'upstream_timeout');
        bridge.teardown(4502, 'upstream_error');
      });
    });
  }

  function isMcpRoute(url) {
    return url.pathname.startsWith(MCP_PATH_PREFIX);
  }

  async function handleMcpHttp(req, res, url) {
    if (!isMcpRoute(url)) return false;
    const bridgeId = url.pathname.slice(MCP_PATH_PREFIX.length);
    if (!UUID_V4.test(bridgeId)) {
      sendJson(res, 404, { error: 'Not found' });
      return true;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' }, { allow: 'POST' });
      return true;
    }
    const parsedToken = parseBearerToken(req.headers.authorization);
    if (!parsedToken) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return true;
    }
    const bridge = bridgesById.get(bridgeId);
    if (!bridge || bridge.closed) {
      sendJson(res, 404, { error: 'Bridge not active' });
      return true;
    }
    if (!verifyMcpToken(parsedToken, bridge.slug, bridgeId)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return true;
    }

    let rawBody;
    try {
      rawBody = await readBodyLimited(req, MAX_MCP_BODY);
    } catch (err) {
      if (err?.code === 'TOO_LARGE') {
        sendJson(res, 413, { error: 'Payload too large' });
      } else {
        sendJson(res, 400, { error: 'Invalid request body' });
      }
      return true;
    }

    let body;
    try { body = JSON.parse(rawBody.toString('utf8')); }
    catch {
      sendJson(res, 400, { error: 'Invalid JSON' });
      return true;
    }
    if (!isPlainObject(body)) {
      sendJson(res, 400, { error: 'Invalid JSON-RPC payload' });
      return true;
    }
    if (!bridge.podWs || bridge.podWs.readyState !== WebSocket.OPEN) {
      sendJson(res, 503, { error: 'Pod bridge unavailable' });
      return true;
    }

    const reqId = crypto.randomUUID();
    const isNotification = !Object.hasOwn(body, 'id') || body.id === undefined;
    if (isNotification) {
      if (!sendToPod(bridge, { type: 'mcp_request', reqId, body })) {
        sendJson(res, 503, { error: 'Pod bridge unavailable' });
        return true;
      }
      sendJson(res, 202, null);
      return true;
    }

    const result = await new Promise(resolve => {
      let settled = false;
      const finish = outcome => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        req.off('close', onClientClose);
        bridge.pendingMcp.delete(reqId);
        resolve(outcome);
      };
      const onClientClose = () => {
        if (!res.writableEnded) finish({ status: 499, body: null });
      };
      const timer = setTimeout(() => finish({
        status: 504,
        body: { jsonrpc: '2.0', id: body.id, error: { code: INTERNAL_ERROR_CODE, message: 'MCP request timed out' } },
      }), mcpTimeoutMs);
      timer.unref();
      req.on('close', onClientClose);
      bridge.pendingMcp.set(reqId, {
        resolve: outcome => finish(outcome),
        fail: (status, message) => finish({
          status,
          body: { jsonrpc: '2.0', id: body.id, error: { code: INTERNAL_ERROR_CODE, message } },
        }),
      });
      if (!sendToPod(bridge, { type: 'mcp_request', reqId, body })) {
        finish({
          status: 503,
          body: { jsonrpc: '2.0', id: body.id, error: { code: INTERNAL_ERROR_CODE, message: 'Pod bridge unavailable' } },
        });
      }
    });

    if (!res.destroyed && !res.writableEnded && result.status !== 499) {
      sendJson(res, result.status, result.body);
    }
    return true;
  }

  function close() {
    for (const bridge of [...bridgesById.values()]) {
      bridge.teardown(1001, 'gateway_shutdown');
    }
    wss.close();
  }

  return {
    upgrade,
    handleMcp: handleMcpHttp,
    handleMcpHttp,
    isMcpRoute,
    issueMcpToken,
    close,
    get activeCount() { return bridgesById.size; },
    sessionOwners,
  };
}
