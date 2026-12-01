// Universal external OAuth MCP auth engine: RFC 9728 + RFC 8414 discovery,
// RFC 7591 dynamic client registration, OAuth 2.0 + PKCE S256, per-user token store,
// proactive refresh, and web connect/disconnect UI.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { oauthMcpAllowed } from './organization/resolve.mjs';

const COOKIE_NAME = 'wp_mcp_oauth';
const EXPIRED_COOKIE = `${COOKIE_NAME}=; Path=/_wp/mcp-oauth; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
const STATE_TTL_MS = 10 * 60_000;
const REFRESH_WINDOW_MS = 5 * 60_000;
const HTTP_TIMEOUT_MS = 15_000;

const failure = (status, message) => Object.assign(new Error(message), { status });

const escapeHtml = value => String(value ?? '')
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&#39;');

const json = (res, status, value) => {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(value));
};

const html = (res, status, body, extraHeaders = {}) => {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    ...extraHeaders,
  });
  res.end(body);
};

const redirect = (res, location, cookieHeader) => {
  res.writeHead(302, {
    location,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    ...(cookieHeader ? { 'set-cookie': cookieHeader } : {}),
  });
  res.end();
};

const readCookie = (req, name) => String(req.headers.cookie || '')
  .split(/;\s*/)
  .find(part => part.startsWith(`${name}=`))
  ?.slice(name.length + 1);

function validateEndpointUrl(raw, base) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let parsed;
  try { parsed = new URL(raw, base); } catch { return null; }
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  if ((parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback))
    || parsed.username || parsed.password) {
    return null;
  }
  return parsed.href;
}

function parseResourceMetadataHeader(header) {
  if (typeof header !== 'string' || !header) return null;
  const match = /\bresource_metadata\s*=\s*(?:"([^"]+)"|([^\s,]+))/i.exec(header);
  return match?.[1] || match?.[2] || null;
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const temp = `${filePath}.${crypto.randomBytes(12).toString('hex')}`;
  try {
    fs.writeFileSync(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, filePath);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function renderStatusPage({ servers, appearance, productName }) {
  const accent = appearance?.accent || '#333';
  const bg = appearance?.background || '#f5f5f5';
  const fg = appearance?.foreground || '#222';
  const divider = appearance?.divider || '#eee';
  const muted = appearance?.muted || '#666';
  const title = `${productName?.zh || 'WorkPartner'} - OAuth MCP`;
  const rows = servers.length ? servers.map(server => `
    <li class="item" data-id="${escapeHtml(server.id)}">
      <div class="meta">
        <div class="name">${escapeHtml(server.name)}</div>
        <div class="sub">
          <span class="badge ${server.connected ? 'on' : 'off'}">${server.connected ? '已连接' : '未连接'}</span>
          <span class="slug">${escapeHtml(server.id)}</span>
        </div>
      </div>
      <div class="actions">
        <a class="btn primary" href="${escapeHtml(server.connectUrl)}">${server.connected ? '重新授权' : '连接授权'}</a>
        ${server.connected ? `<button class="btn secondary" type="button" data-disconnect="${escapeHtml(server.id)}">断开</button>` : ''}
      </div>
    </li>`).join('') : '<li class="empty">当前没有已配置的外部 OAuth MCP 服务。</li>';

  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:${escapeHtml(bg)};color:${escapeHtml(fg)};font:15px/1.6 -apple-system,"PingFang SC","Noto Sans CJK SC","Microsoft YaHei",sans-serif}
main{width:min(560px,calc(100vw - 32px));padding:32px;background:#fff;border-radius:18px;box-shadow:0 8px 32px -16px rgba(0,0,0,.18)}
h1{margin:0 0 6px;font-size:22px;font-weight:650;color:${escapeHtml(accent)}}
p.desc{margin:0 0 20px;color:${escapeHtml(muted)};font-size:14px}
ul{margin:0;padding:0;list-style:none}
li.item{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:14px 0;border-top:1px solid ${escapeHtml(divider)}}
li.item:first-child{border-top:0}
li.empty{padding:16px 0;color:${escapeHtml(muted)};text-align:center}
.name{font-weight:600;font-size:15px}
.sub{display:flex;align-items:center;gap:8px;margin-top:4px;font-size:12px;color:${escapeHtml(muted)}}
.badge{display:inline-block;padding:2px 8px;border-radius:999px;font-weight:600}
.badge.on{background:#e7f6ec;color:#146c2e}
.badge.off{background:#f1f3f4;color:#5f6368}
.actions{display:flex;gap:8px;flex-shrink:0}
.btn{display:inline-block;padding:8px 14px;border-radius:10px;font-size:13px;font-weight:600;text-decoration:none;border:1px solid transparent;cursor:pointer}
.btn.primary{background:${escapeHtml(accent)};color:#fff}
.btn.secondary{background:#fff;color:${escapeHtml(fg)};border-color:${escapeHtml(divider)}}
#notice{margin-top:14px;font-size:13px;color:${escapeHtml(muted)};min-height:20px}
</style>
<main>
  <h1>外部 MCP 服务授权</h1>
  <p class="desc">授权后，你的工作伙伴可以代表你安全访问对应的外部 MCP 工具；凭证仅保存在网关，不会下发到工作空间容器。</p>
  <ul>${rows}</ul>
  <div id="notice"></div>
</main>
<script>
document.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-disconnect]');
  if (!button) return;
  const id = button.getAttribute('data-disconnect');
  button.disabled = true;
  const notice = document.getElementById('notice');
  try {
    const res = await fetch('/_wp/mcp-oauth/' + encodeURIComponent(id) + '/disconnect', { method: 'POST' });
    if (!res.ok) throw new Error('disconnect_failed');
    location.reload();
  } catch {
    button.disabled = false;
    notice.textContent = '断开授权失败，请稍后重试。';
  }
});
</script></html>`;
}

function renderResultPage({ title, message, appearance, productName, ok = true }) {
  const accent = appearance?.accent || '#333';
  const bg = appearance?.background || '#f5f5f5';
  const fg = appearance?.foreground || '#222';
  const muted = appearance?.muted || '#666';
  const pageTitle = `${productName?.zh || 'WorkPartner'} - ${title}`;
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(pageTitle)}</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:${escapeHtml(bg)};color:${escapeHtml(fg)};font:15px/1.6 -apple-system,"PingFang SC","Noto Sans CJK SC","Microsoft YaHei",sans-serif}
main{width:min(440px,calc(100vw - 32px));padding:32px;background:#fff;border-radius:18px;box-shadow:0 8px 32px -16px rgba(0,0,0,.18);text-align:center}
h1{margin:0 0 10px;font-size:21px;font-weight:650;color:${ok ? escapeHtml(accent) : '#b3261e'}}
p{margin:0 0 22px;color:${escapeHtml(muted)}}
a.go{display:inline-block;padding:10px 20px;border-radius:10px;background:${escapeHtml(accent)};color:#fff;text-decoration:none;font-weight:600;font-size:14px}
</style>
<main>
  <h1>${escapeHtml(title)}</h1>
  <p>${escapeHtml(message)}</p>
  <a class="go" href="/_wp/mcp-oauth/">返回授权状态页</a>
</main></html>`;
}

/**
 * Create the gateway OAuth MCP authentication engine.
 * Handles RFC 9728/8414 discovery, RFC 7591 DCR, OAuth 2.0 + PKCE S256,
 * per-user token storage, proactive refresh, and web management routes.
 */
export function createOAuthMcpAuth({
  stateDir,
  servers,
  publicOrigin,
  sessionUser,
  appearance,
  productName,
  fetcher = fetch,
  now = Date.now,
  owns = () => true,
  assertOwned,
  discoveryTtlMs = 600_000,
}) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(stateDir, 0o700);
  const clientsDir = path.join(stateDir, 'clients');
  const tokensDir = path.join(stateDir, 'tokens');
  fs.mkdirSync(clientsDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tokensDir, { recursive: true, mode: 0o700 });

  const readServers = typeof servers === 'function' ? servers : () => servers || [];
  const callbackUrl = `${publicOrigin}/_wp/mcp-oauth/callback`;
  const discoveryCache = new Map();
  const pending = new Map();
  const queues = new Map();

  const userKey = user => (typeof user === 'string' ? user : (user?.unionId || user?.slug || ''));
  const tokenHash = id => crypto.createHash('sha256').update(id).digest('hex');
  const clientFile = serverId => path.join(clientsDir, `${serverId}.json`);
  const tokenFile = (serverId, userId) => path.join(tokensDir, serverId, `${tokenHash(userId)}.json`);

  const serial = (key, work) => {
    const result = (queues.get(key) || Promise.resolve()).then(work);
    const settled = result.catch(() => {});
    queues.set(key, settled);
    void settled.then(() => { if (queues.get(key) === settled) queues.delete(key); });
    return result;
  };

  const ensureOwned = user => {
    if (assertOwned) return assertOwned(user);
    if (!owns(user)) throw failure(403, '工作区迁移中，请稍后重试');
  };

  const findServer = id => readServers().find(entry => entry.id === id) || null;

  function loadToken(serverId, userId) {
    let raw;
    try { raw = fs.readFileSync(tokenFile(serverId, userId), 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    let value;
    try { value = JSON.parse(raw); } catch { return null; }
    if (!value || value.version !== 1 || typeof value.accessToken !== 'string' || !value.accessToken) return null;
    return value;
  }

  function saveToken(serverId, userId, value) {
    writeJsonAtomic(tokenFile(serverId, userId), { ...value, version: 1, serverId, userId });
  }

  function deleteToken(serverId, userId) {
    fs.rmSync(tokenFile(serverId, userId), { force: true });
  }

  async function fetchJson(url, init = {}) {
    let response;
    try {
      response = await fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
    } catch {
      return { ok: false, status: 0, data: null };
    }
    let data = null;
    try { data = await response.json(); } catch { data = null; }
    return { ok: response.ok, status: response.status, data, headers: response.headers };
  }

  async function discover(entry, { bypassCache = false } = {}) {
    const cached = discoveryCache.get(entry.id);
    if (!bypassCache && cached && cached.url === entry.url && cached.until > now()) {
      return cached.metadata;
    }
    const endpoint = new URL(entry.url);
    const prmCandidates = [];
    // Probe upstream MCP endpoint for RFC 9728 WWW-Authenticate resource_metadata hint.
    try {
      const probe = await fetcher(entry.url, {
        method: 'GET',
        headers: { accept: 'application/json, text/event-stream' },
        redirect: 'error',
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      const hint = parseResourceMetadataHeader(probe.headers?.get?.('www-authenticate'));
      await probe.body?.cancel?.().catch?.(() => {});
      const validated = validateEndpointUrl(hint, endpoint.origin);
      if (validated) prmCandidates.push(validated);
    } catch { /* Fall through to standard well-known paths. */ }

    const cleanPath = endpoint.pathname === '/' ? '' : endpoint.pathname.replace(/\/$/, '');
    if (cleanPath) prmCandidates.push(`${endpoint.origin}/.well-known/oauth-protected-resource${cleanPath}`);
    prmCandidates.push(`${endpoint.origin}/.well-known/oauth-protected-resource`);

    let prm = null;
    for (const candidate of [...new Set(prmCandidates)]) {
      const res = await fetchJson(candidate, { method: 'GET', headers: { accept: 'application/json' } });
      if (res.ok && res.data && typeof res.data === 'object') { prm = res.data; break; }
    }

    const issuerRaw = (Array.isArray(prm?.authorization_servers) && typeof prm.authorization_servers[0] === 'string')
      ? prm.authorization_servers[0]
      : endpoint.origin;
    const issuerHref = validateEndpointUrl(issuerRaw, endpoint.origin);
    if (!issuerHref) throw failure(502, '无法识别 OAuth 授权服务器地址');
    const issuerUrl = new URL(issuerHref);
    const issuerPath = issuerUrl.pathname === '/' ? '' : issuerUrl.pathname.replace(/\/$/, '');

    const asCandidates = [];
    if (issuerPath) asCandidates.push(`${issuerUrl.origin}/.well-known/oauth-authorization-server${issuerPath}`);
    asCandidates.push(`${issuerUrl.origin}/.well-known/oauth-authorization-server`);
    if (issuerPath) asCandidates.push(`${issuerUrl.origin}${issuerPath}/.well-known/oauth-authorization-server`);
    asCandidates.push(`${issuerUrl.origin}/.well-known/openid-configuration`);

    let asMeta = null;
    for (const candidate of [...new Set(asCandidates)]) {
      const res = await fetchJson(candidate, { method: 'GET', headers: { accept: 'application/json' } });
      if (res.ok && res.data && typeof res.data === 'object' && res.data.authorization_endpoint && res.data.token_endpoint) {
        asMeta = res.data;
        break;
      }
    }
    if (!asMeta) throw failure(502, '无法获取 OAuth 授权服务器元数据');

    const authorizationEndpoint = validateEndpointUrl(asMeta.authorization_endpoint, issuerUrl.href);
    const tokenEndpoint = validateEndpointUrl(asMeta.token_endpoint, issuerUrl.href);
    const registrationEndpoint = asMeta.registration_endpoint
      ? validateEndpointUrl(asMeta.registration_endpoint, issuerUrl.href)
      : null;
    if (!authorizationEndpoint || !tokenEndpoint) throw failure(502, 'OAuth 授权端点配置无效');

    const metadata = {
      resource: typeof prm?.resource === 'string' ? prm.resource : undefined,
      issuer: typeof asMeta.issuer === 'string' ? asMeta.issuer : issuerUrl.href,
      authorizationEndpoint,
      tokenEndpoint,
      registrationEndpoint,
      scopesSupported: Array.isArray(prm?.scopes_supported) ? prm.scopes_supported
        : Array.isArray(asMeta.scopes_supported) ? asMeta.scopes_supported : [],
      metadataClientId: typeof prm?.client_id === 'string' && prm.client_id ? prm.client_id : undefined,
    };
    discoveryCache.set(entry.id, { url: entry.url, metadata, until: now() + discoveryTtlMs });
    return metadata;
  }

  function loadClient(serverId) {
    try {
      const parsed = JSON.parse(fs.readFileSync(clientFile(serverId), 'utf8'));
      return parsed && parsed.version === 1 ? parsed : null;
    } catch { return null; }
  }

  async function resolveClient(entry, meta) {
    if (entry.clientId) return { clientId: entry.clientId };
    if (meta.registrationEndpoint) {
      return serial(`dcr:${entry.id}`, async () => {
        const saved = loadClient(entry.id);
        if (saved && saved.id === entry.id
          && saved.callbackUrl === callbackUrl
          && saved.registrationEndpoint === meta.registrationEndpoint
          && typeof saved.clientId === 'string' && saved.clientId) {
          return { clientId: saved.clientId, clientSecret: saved.clientSecret };
        }
        const res = await fetchJson(meta.registrationEndpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            client_name: productName?.en || 'WorkPartner',
            redirect_uris: [callbackUrl],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
          }),
        });
        if (!res.ok || typeof res.data?.client_id !== 'string' || !res.data.client_id) {
          throw failure(502, '动态客户端注册失败，请稍后重试');
        }
        const record = {
          version: 1,
          id: entry.id,
          callbackUrl,
          registrationEndpoint: meta.registrationEndpoint,
          clientId: res.data.client_id,
          ...(typeof res.data.client_secret === 'string' && res.data.client_secret ? { clientSecret: res.data.client_secret } : {}),
          registeredAt: now(),
        };
        writeJsonAtomic(clientFile(entry.id), record);
        return { clientId: record.clientId, clientSecret: record.clientSecret };
      });
    }
    if (meta.metadataClientId) return { clientId: meta.metadataClientId };
    throw failure(502, '缺少可用的 OAuth client_id');
  }

  async function exchangeToken(meta, client, params) {
    const form = new URLSearchParams({ ...params, client_id: client.clientId });
    if (client.clientSecret) form.set('client_secret', client.clientSecret);
    const res = await fetchJson(meta.tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form.toString(),
    });
    if (!res.ok || !res.data || res.data.error || typeof res.data.access_token !== 'string' || !res.data.access_token) {
      const err = failure(502, '令牌交换失败，请重新授权');
      if (res.data?.error === 'invalid_grant' || res.status === 400 || res.status === 401) {
        err.invalidGrant = res.data?.error === 'invalid_grant' || res.status === 401;
      }
      throw err;
    }
    return res.data;
  }

  function buildTokenRecord(data, previous) {
    const expiresIn = Number(data.expires_in);
    const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0 ? now() + expiresIn * 1000 : null;
    const timestamp = now();
    return {
      version: 1,
      accessToken: data.access_token,
      refreshToken: typeof data.refresh_token === 'string' && data.refresh_token
        ? data.refresh_token
        : previous?.refreshToken || null,
      tokenType: typeof data.token_type === 'string' && data.token_type ? data.token_type : 'Bearer',
      scope: typeof data.scope === 'string' ? data.scope : previous?.scope || '',
      expiresAt,
      authorizedAt: previous?.authorizedAt || timestamp,
      updatedAt: timestamp,
    };
  }

  async function refreshStoredToken(entry, userId, current) {
    if (!current.refreshToken) return null;
    const meta = await discover(entry);
    const client = await resolveClient(entry, meta);
    try {
      const data = await exchangeToken(meta, client, {
        grant_type: 'refresh_token',
        refresh_token: current.refreshToken,
      });
      const next = buildTokenRecord(data, current);
      saveToken(entry.id, userId, next);
      return next;
    } catch (error) {
      if (error.invalidGrant) {
        deleteToken(entry.id, userId);
        return null;
      }
      throw error;
    }
  }

  /**
   * Return a valid access token for (serverId, user), refreshing transparently
   * if within the expiry buffer or when forceRefresh is requested (e.g. after upstream 401).
   * Returns null if the user has no valid token and must authorize.
   */
  async function getAccessToken(serverId, user, { forceRefresh = false } = {}) {
    const entry = findServer(serverId);
    if (!entry || !oauthMcpAllowed(entry, user)) return null;
    const userId = userKey(user);
    if (!userId) return null;
    return serial(`tok:${serverId}:${userId}`, async () => {
      const current = loadToken(serverId, userId);
      if (!current) return null;
      const expired = current.expiresAt !== null && current.expiresAt <= now();
      const expiringSoon = current.expiresAt !== null && current.expiresAt <= now() + REFRESH_WINDOW_MS;
      if (!forceRefresh && !expiringSoon) return current.accessToken;
      if (!current.refreshToken) {
        if (forceRefresh || expired) {
          deleteToken(serverId, userId);
          return null;
        }
        return current.accessToken;
      }
      try {
        const refreshed = await refreshStoredToken(entry, userId, current);
        return refreshed ? refreshed.accessToken : null;
      } catch {
        // If not yet expired and not forced, keep using the existing token until next pass.
        if (!forceRefresh && !expired) return current.accessToken;
        return null;
      }
    });
  }

  function statusForUser(user) {
    const userId = userKey(user);
    return readServers()
      .filter(entry => oauthMcpAllowed(entry, user))
      .map(entry => {
        const token = userId ? loadToken(entry.id, userId) : null;
        const connected = Boolean(token && (token.refreshToken || token.expiresAt === null || token.expiresAt > now()));
        return {
          id: entry.id,
          name: entry.name,
          connected,
          expiresAt: token?.expiresAt ?? null,
          authorizedAt: token?.authorizedAt ?? null,
          connectUrl: `${publicOrigin}/_wp/mcp-oauth/${entry.id}/connect`,
        };
      });
  }

  async function disconnect(serverId, user) {
    const entry = findServer(serverId);
    if (!entry || !oauthMcpAllowed(entry, user)) throw failure(404, '未找到对应的 MCP 服务');
    const userId = userKey(user);
    return serial(`tok:${serverId}:${userId}`, async () => {
      for (const [state, record] of pending) {
        if (record.userId === userId && record.serverId === serverId) pending.delete(state);
      }
      deleteToken(serverId, userId);
      return { id: serverId, connected: false };
    });
  }

  async function maintain() {
    for (const entry of readServers()) {
      const dir = path.join(tokensDir, entry.id);
      let files;
      try { files = fs.readdirSync(dir).filter(name => /^[a-f0-9]{64}\.json$/.test(name)); }
      catch (error) { if (error.code === 'ENOENT') continue; continue; }
      for (const name of files) {
        let record;
        try { record = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); }
        catch { continue; }
        if (typeof record?.userId !== 'string' || `${tokenHash(record.userId)}.json` !== name) continue;
        const userId = record.userId;
        await serial(`tok:${entry.id}:${userId}`, async () => {
          const current = loadToken(entry.id, userId);
          if (!current || !current.refreshToken) return;
          if (current.expiresAt !== null && current.expiresAt <= now() + REFRESH_WINDOW_MS) {
            await refreshStoredToken(entry, userId, current);
          }
        }).catch(() => { /* Retry on next maintenance tick; never log tokens. */ });
      }
    }
  }

  async function handle(req, res, url) {
    if (url.pathname === '/_wp/mcp-oauth') {
      redirect(res, '/_wp/mcp-oauth/');
      return true;
    }
    if (!url.pathname.startsWith('/_wp/mcp-oauth/')) return false;
    const suffix = url.pathname.slice('/_wp/mcp-oauth/'.length);

    if (suffix === 'status') {
      if (req.method !== 'GET') { json(res, 405, { error: 'method_not_allowed' }); return true; }
      const user = sessionUser(req);
      if (!user) { json(res, 401, { error: 'unauthorized' }); return true; }
      try {
        ensureOwned(user);
        json(res, 200, { servers: statusForUser(user) });
      } catch (error) {
        json(res, error.status || 503, { error: 'unavailable', message: error.status ? error.message : '无法获取授权状态' });
      }
      return true;
    }

    if (suffix === '') {
      if (req.method !== 'GET') { json(res, 405, { error: 'method_not_allowed' }); return true; }
      const user = sessionUser(req);
      if (!user) { redirect(res, `/_wp/login?next=${encodeURIComponent('/_wp/mcp-oauth/')}`); return true; }
      try {
        ensureOwned(user);
        html(res, 200, renderStatusPage({ servers: statusForUser(user), appearance, productName }));
      } catch (error) {
        html(res, error.status || 503, renderResultPage({
          title: '无法加载授权页面',
          message: error.status ? error.message : '请稍后重试。',
          appearance,
          productName,
          ok: false,
        }));
      }
      return true;
    }

    if (suffix === 'callback') {
      if (req.method !== 'GET') { json(res, 405, { error: 'method_not_allowed' }); return true; }
      const user = sessionUser(req);
      if (!user) { redirect(res, `/_wp/login?next=${encodeURIComponent('/_wp/mcp-oauth/')}`); return true; }
      const state = url.searchParams.get('state') || '';
      const code = url.searchParams.get('code') || '';
      const oauthError = url.searchParams.get('error') || '';
      const pendingEntry = pending.get(state);
      pending.delete(state);
      const cookieState = readCookie(req, COOKIE_NAME);
      const userId = userKey(user);

      try {
        ensureOwned(user);
        if (oauthError) throw failure(400, '授权已被取消或拒绝，请重新连接。');
        if (!pendingEntry || pendingEntry.until <= now() || pendingEntry.userId !== userId || cookieState !== state || !code) {
          throw failure(400, '授权会话已过期或无效，请重新发起连接。');
        }
        const entry = findServer(pendingEntry.serverId);
        if (!entry || !oauthMcpAllowed(entry, user)) throw failure(404, '未找到对应的 MCP 服务。');

        await serial(`tok:${entry.id}:${userId}`, async () => {
          ensureOwned(user);
          const meta = await discover(entry);
          const client = await resolveClient(entry, meta);
          const data = await exchangeToken(meta, client, {
            grant_type: 'authorization_code',
            code,
            redirect_uri: pendingEntry.redirectUri,
            code_verifier: pendingEntry.codeVerifier,
          });
          const previous = loadToken(entry.id, userId);
          saveToken(entry.id, userId, buildTokenRecord(data, previous));
        });

        html(res, 200, renderResultPage({
          title: `${entry.name} 授权成功`,
          message: '现在可以关闭此页面，回到对话中继续使用该工具。',
          appearance,
          productName,
          ok: true,
        }), { 'set-cookie': EXPIRED_COOKIE });
      } catch (error) {
        html(res, error.status || 502, renderResultPage({
          title: '授权未完成',
          message: error.status ? error.message : '授权处理失败，请稍后重试。',
          appearance,
          productName,
          ok: false,
        }), { 'set-cookie': EXPIRED_COOKIE });
      }
      return true;
    }

    const connectMatch = /^([a-z0-9][a-z0-9-]{0,47})\/connect$/.exec(suffix);
    if (connectMatch) {
      if (req.method !== 'GET') { json(res, 405, { error: 'method_not_allowed' }); return true; }
      const user = sessionUser(req);
      if (!user) { redirect(res, `/_wp/login?next=${encodeURIComponent(url.pathname)}`); return true; }
      const serverId = connectMatch[1];
      try {
        ensureOwned(user);
        const entry = findServer(serverId);
        if (!entry || !oauthMcpAllowed(entry, user)) throw failure(404, '未找到对应的 MCP 服务。');
        const meta = await discover(entry);
        const client = await resolveClient(entry, meta);

        const userId = userKey(user);
        for (const [key, item] of pending) {
          if (item.until <= now() || (item.userId === userId && item.serverId === serverId)) pending.delete(key);
        }
        const state = crypto.randomBytes(24).toString('hex');
        const codeVerifier = crypto.randomBytes(32).toString('base64url');
        const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
        pending.set(state, {
          userId,
          serverId,
          codeVerifier,
          redirectUri: callbackUrl,
          until: now() + STATE_TTL_MS,
        });

        const scope = entry.scope !== undefined
          ? entry.scope
          : (meta.scopesSupported?.length ? meta.scopesSupported.join(' ') : '');
        const authUrl = new URL(meta.authorizationEndpoint);
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('client_id', client.clientId);
        authUrl.searchParams.set('redirect_uri', callbackUrl);
        authUrl.searchParams.set('state', state);
        authUrl.searchParams.set('code_challenge', codeChallenge);
        authUrl.searchParams.set('code_challenge_method', 'S256');
        if (scope) authUrl.searchParams.set('scope', scope);
        if (meta.resource) authUrl.searchParams.set('resource', meta.resource);

        redirect(res, authUrl.href, `${COOKIE_NAME}=${state}; Path=/_wp/mcp-oauth; HttpOnly; Secure; SameSite=Lax; Max-Age=600`);
      } catch (error) {
        html(res, error.status || 502, renderResultPage({
          title: '无法发起授权',
          message: error.status ? error.message : '连接外部授权服务失败，请稍后重试。',
          appearance,
          productName,
          ok: false,
        }));
      }
      return true;
    }

    const disconnectMatch = /^([a-z0-9][a-z0-9-]{0,47})\/disconnect$/.exec(suffix);
    if (disconnectMatch) {
      if (req.method !== 'POST') { json(res, 405, { error: 'method_not_allowed' }); return true; }
      const user = sessionUser(req);
      if (!user) { json(res, 401, { error: 'unauthorized' }); return true; }
      if (req.headers.origin !== publicOrigin) { json(res, 403, { error: 'invalid_origin' }); return true; }
      try {
        ensureOwned(user);
        const result = await disconnect(disconnectMatch[1], user);
        json(res, 200, result);
      } catch (error) {
        json(res, error.status || 503, { error: 'disconnect_failed', message: error.status ? error.message : '断开授权失败' });
      }
      return true;
    }

    return false;
  }

  return {
    handle,
    getAccessToken,
    statusForUser,
    disconnect,
    maintain,
    discover,
    resolveClient,
    findServer,
    connectUrl: id => `${publicOrigin}/_wp/mcp-oauth/${id}/connect`,
  };
}
