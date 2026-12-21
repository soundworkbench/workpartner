// Internal listener only. The gateway authenticates the caller before signing any CRM request.
import { createHash, createHmac, randomBytes } from 'node:crypto';

const prefix = '/api/plugin/work-partner/v1/';
const tools = new Map([
  ['crm_resolve_and_draft_followup', 'resolve-and-draft'],
  ['crm_commit_followup', 'commit'],
  ['crm_undo_followup', 'undo'],
]);
const posts = new Set([...tools.values(), 'tools/call']);
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const identifier = v => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(v);
const identityField = key => /^(?:x[-_])?(?:user[-_])?union[-_]?id$/i.test(key);
const stripIdentity = (key, value) => identityField(key) ? undefined : value;
const encode = value => encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

export function canonicalQuery(params) {
  return [...params].filter(([key]) => !identityField(key))
    .sort(([k, v], [other, value]) => compare(k, other) || compare(v, value))
    .map(([key, value]) => encode(key) + '=' + encode(value)).join('&');
}

export function canonicalRequest({ method, path, query, clientId, timestamp, nonce, unionId, body }) {
  const digest = createHash('sha256').update(body).digest('hex');
  return ['v1', method.toUpperCase(), path, query, clientId, timestamp, nonce, unionId, digest].join('\n');
}

function config(env) {
  const secret = env.WORK_PARTNER_CRM_HMAC_SECRET;
  const clientId = env.WORK_PARTNER_CRM_CLIENT_ID || 'work_partner_v2';
  if (!secret?.trim() || !identifier(clientId) || (env.WORK_PARTNER_CRM_AUTH_MODE || 'hmac_bridge') !== 'hmac_bridge') return;
  try {
    const url = new URL(env.WORK_PARTNER_CRM_BASE_URL);
    if (!['https:', 'http:'].includes(url.protocol) || url.href !== url.origin + '/') return;
    return { origin: url.origin, clientId, secret };
  } catch { return; }
}

function reply(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(body));
  return true;
}

class InputError extends Error {
  constructor(status, code) { super(code); this.status = status; }
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 1024 * 1024) {
      req.resume();
      throw new InputError(413, 'payload_too_large');
    }
    chunks.push(chunk);
  }
  try {
    const raw = Buffer.concat(chunks);
    let changed = false;
    const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw), (key, value) => {
      if (identityField(key)) { changed = true; return undefined; }
      return value;
    });
    if (object(input)) return { raw, input, changed };
  } catch { /* Do not echo parse errors or request data. */ }
  throw new InputError(400, 'invalid_body');
}

// Only accept URLs returned by the trusted, user-scoped issuer. OSS V1 uses an
// absolute expiry, V4 signs a UTC start time and a duration in seconds.
function validAttachment(url, now) {
  if (typeof url !== 'string' || !URL.canParse(url)) return false;
  const u = new URL(url);
  // URL normalizes explicit default ports to the empty string.
  const host = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\.(oss-cn-hangzhou(?:-[a-z0-9]+)*)\.aliyuncs\.com$/.exec(u.hostname);
  if (!host || u.port || u.username || u.password || u.hash
    || !(u.protocol === 'https:' || (u.protocol === 'http:' && host[1] === 'oss-cn-hangzhou-internal'))
    || !/\.(?:png|jpe?g|webp|gif|pdf|docx?|xlsx?|pptx?|txt|md|csv|mp3|wav|m4a|amr|ogg)$/i.test(u.pathname)) return false;
  const q = u.searchParams;
  if (new Set(q.keys()).size !== q.size) return false;
  if (q.has('Expires')) {
    const end = Number(q.get('Expires'));
    return Boolean(q.get('Signature') && q.get('OSSAccessKeyId')) && !q.has('x-oss-expires')
      && Number.isSafeInteger(end) && now < end && end <= now + 300;
  }
  const date = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(q.get('x-oss-date'));
  if (!date || !q.get('x-oss-signature') || !q.get('x-oss-credential')) return false;
  const [, y, m, d, h, min, s] = date;
  const start = Date.parse(`${y}-${m}-${d}T${h}:${min}:${s}Z`) / 1000;
  const ttl = Number(q.get('x-oss-expires'));
  return Number.isInteger(ttl) && ttl > 0 && ttl <= 300 && start <= now && now < start + ttl;
}

async function postBody(req, route, user, presignAttachment, seconds) {
  const { raw, input, changed } = await readBody(req);
  let args = input;
  if (route === 'tools/call') {
    if (!tools.has(input.tool) || Object.keys(input).some(key => !['tool', 'arguments'].includes(key))) {
      throw new InputError(403, 'forbidden');
    }
    args = input.arguments;
    if (!object(args)) throw new InputError(400, 'invalid_arguments');
  }
  if (args.attachments !== undefined) {
    if (!Array.isArray(args.attachments)) throw new InputError(400, 'invalid_attachments');
    const attachments = [];
    for (const ref of args.attachments) {
      if (!presignAttachment) throw new InputError(503, 'attachments_unavailable');
      if (!object(ref) || !identifier(ref.file_id)) throw new InputError(400, 'invalid_attachment');
      const url = await presignAttachment({ user, fileId: ref.file_id, expiresIn: 300 });
      if (!validAttachment(url, seconds())) throw new InputError(400, 'invalid_attachment');
      attachments.push({ file_id: ref.file_id, url });
    }
    args.attachments = attachments;
  } else if (!changed && route !== 'tools/call') {
    return raw;
  }
  const body = route === 'tools/call' ? { tool: input.tool, arguments: args } : input;
  return Buffer.from(JSON.stringify(body));
}

// For a verified card.action.trigger event from the Feishu bridge. No webhook
// or alternate identity channel is exposed by the gateway.
export function crmCardCommit(action) {
  if (!object(action?.value)) throw new InputError(400, 'invalid_card');
  const args = JSON.parse(JSON.stringify(action.value, stripIdentity));
  const selected = action.form_value?.selected_entity_key ?? action.selected_entity_key
    ?? (action.tag === 'select_static' && action.name === 'selected_entity_key' ? action.option : undefined)
    ?? args.selected_entity_key;
  delete args.selected_entity_key;
  if (selected !== undefined) {
    if (typeof selected !== 'string' || !selected.trim()) throw new InputError(400, 'invalid_selection');
    args.overrides = { ...args.overrides, selected_entity_key: selected };
  }
  return { tool: 'crm_commit_followup', arguments: args };
}

function listedTools(result) {
  const filter = list => list.filter(item => tools.has(typeof item === 'string' ? item : item?.name));
  if (Array.isArray(result)) return filter(result);
  if (Array.isArray(result?.tools)) return { tools: filter(result.tools) };
  if (Array.isArray(result?.data?.tools)) return { data: { tools: filter(result.data.tools) } };
  throw new Error('invalid_tool_list');
}

export function createCrmPluginBridge({ authenticate, env = process.env, fetchImpl = fetch,
  presignAttachment, now = Date.now, nonce = () => randomBytes(16).toString('hex') }) {
  const settings = config(env);
  const seconds = () => Math.floor(now() / 1000);
  async function handle(req, res, url) {
    if (!url.pathname.startsWith(prefix)) return false;
    if (!settings) return reply(res, 503, { error: 'crm_disabled' });
    const route = url.pathname.slice(prefix.length);
    const method = req.method;
    if (!(method === 'GET' && route === 'tools') && !(method === 'POST' && posts.has(route))) {
      return reply(res, 403, { error: 'forbidden' });
    }
    let user;
    try { user = authenticate(req); } catch { /* Invalid gateway identity. */ }
    const unionId = user?.unionId;
    if (!identifier(unionId)) return reply(res, 401, { error: 'unauthorized' });

    try {
      const { clientId, secret, origin } = settings;
      const path = prefix + route;
      const query = canonicalQuery(url.searchParams);
      if (route === 'tools/call' && query) return reply(res, 403, { error: 'forbidden' });
      const body = method === 'POST' ? await postBody(req, route, user, presignAttachment, seconds) : Buffer.alloc(0);
      const timestamp = String(seconds()), requestNonce = nonce();
      const canonical = canonicalRequest({ method, path, query, clientId, timestamp, nonce: requestNonce, unionId, body });
      const headers = {
        'X-Partner-Client-Id': clientId, 'X-Partner-Timestamp': timestamp,
        'X-Partner-Nonce': requestNonce, 'X-User-Union-Id': unionId,
        'X-Partner-Signature': 'v1=' + createHmac('sha256', secret).update(canonical).digest('hex'),
      };
      const requestId = req.headers['x-request-id'];
      if (identifier(requestId)) headers['X-Request-Id'] = requestId;
      if (method === 'POST') headers['Content-Type'] = 'application/json';
      const response = await fetchImpl(origin + path + (query ? '?' + query : ''), {
        method, headers, body: method === 'POST' ? body : undefined, redirect: 'error', signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return reply(res, response.status, { error: 'crm_request_failed' });
      }
      if (response.status === 204) return reply(res, 204);
      const result = await response.json();
      return reply(res, response.status, route === 'tools' ? listedTools(result) : result);
    } catch (error) {
      if (error instanceof InputError) return reply(res, error.status, { error: error.message });
      return reply(res, 502, { error: 'crm_unavailable' });
    }
  }
  return { enabled: Boolean(settings), handle };
}
