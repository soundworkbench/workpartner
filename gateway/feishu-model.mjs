/** Model sidebar for the messaging-app bridge: the organization's list, narrowed to what this person and their key may use. */
import { feishuCatalog } from './organization/resolve.mjs';
import { upstream, PROFILE } from './my-key.mjs';

const PAGE = '/_wp/model', API = '/_wp/api/model';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = status => Object.assign(new Error('Model request failed'), { status });

// Names a listed model id answers to: as listed, without an `mp-…` instance prefix, bare, and as `claude/…` or `codex/…`.
export function modelNames(id) {
  const parts = id.split('/');
  if (parts.length > 1 && parts[0].startsWith('mp-')) parts.shift();
  const base = parts.at(-1);
  return [id, parts.join('/'), base, ...(base.startsWith('claude-') ? ['claude/' + base] : base.startsWith('gpt-') ? ['codex/' + base] : [])];
}

/** A key lists the models it may call; an id ending in `*` opens every model with that prefix. */
export function keyAllows(ids, model) {
  return ids.some(id => (id.endsWith('*') && model.startsWith(id.slice(0, -1))) || modelNames(id).includes(model));
}

function readModel(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0, oversized = false;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > 1024) { oversized = true; chunks.length = 0; reject(fail(400)); }
      else if (!oversized) chunks.push(chunk);
    });
    req.on('error', () => reject(fail(400)));
    req.on('end', () => {
      if (oversized) return;
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!object(body) || (typeof body.model !== 'string' && typeof body.effort !== 'string') || (body.model !== undefined && body.effort !== undefined)) throw fail(400);
        if (body.effort !== undefined && !['low', 'medium', 'high'].includes(body.effort)) throw fail(400);
        resolve(body);
      } catch { reject(fail(400)); }
    });
  });
}

function page(accent, models = []) {
  const escapeHtml = value => String(value).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
  const initialModels = JSON.stringify(models).replace(/[<\u2028\u2029]/g, character => ({ '<': '\\u003c', '\u2028': '\\u2028', '\u2029': '\\u2029' }[character]));
  const initialList = models.map(model => `<li><button type="button">${escapeHtml(model.name)}${model.fast === true ? '  快' : ''}</button></li>`).join('');
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>模型</title>
<style>
body{margin:0;background:#fff;color:#1f2329;font:15px/1.5 -apple-system,"PingFang SC","Noto Sans CJK SC","Microsoft YaHei",sans-serif}
main{max-width:520px;margin:0 auto;padding:20px 16px}
h1{margin:0 0 12px;font-size:18px;font-weight:600}
ul{margin:0;padding:0;list-style:none}
button{all:unset;box-sizing:border-box;display:flex;align-items:center;justify-content:space-between;width:100%;min-height:48px;padding:12px;border-radius:10px;cursor:pointer}
button:hover,button:focus-visible{background:#f2f3f5}
button[aria-checked=true]{font-weight:600}
button[aria-checked=true]::after{content:"✓";color:${accent};font-size:17px}
button:disabled{opacity:.5;cursor:default}
p{margin:12px;color:#646a73;font-size:14px}
</style>
<main><h1>模型</h1><ul id="list">${initialList}</ul><h1 id="effort-title" hidden>思考强度</h1><div id="effort" role="radiogroup" aria-label="思考强度" hidden></div><p id="effort-note" hidden>切换思考强度将在下一条消息起生效（会新开会话）。</p><p id="note" role="status"></p></main>
<script>
const list = document.getElementById('list'), effort = document.getElementById('effort'), effortTitle = document.getElementById('effort-title'), effortNote = document.getElementById('effort-note'), note = document.getElementById('note');
let state = { models: ${initialModels}, current: null, effort: null }, busy = false;
function render() {
  list.replaceChildren(...state.models.map(model => {
    const item = document.createElement('li'), button = document.createElement('button');
    button.type = 'button'; button.setAttribute('role', 'menuitemradio'); button.textContent = model.name + (model.fast === true ? '  快' : ''); button.disabled = busy;
    button.setAttribute('aria-checked', String(model.key === state.current));
    button.onclick = () => choose(model.key);
    item.append(button); return item;
  }));
  const available = ['low','medium','high'].includes(state.effort);
  effort.hidden = effortTitle.hidden = effortNote.hidden = !available;
  effort.replaceChildren(...(available ? ['low','medium','high'].map(value => { const button = document.createElement('button'); button.type='button'; button.setAttribute('role','radio'); button.textContent={low:'快速',medium:'标准',high:'深度'}[value]; button.setAttribute('aria-checked', String(value === state.effort)); button.disabled=busy; button.onclick=()=>chooseEffort(value); return button; }) : []));
}
async function load() {
  try {
    const response = await fetch('${API}', { credentials: 'same-origin', cache: 'no-store' });
    if (!response.ok) throw new Error();
    state = { ...state, ...(await response.json()) };
    note.textContent = state.models.length ? '' : '暂时没有可用的模型，请联系管理员。';
  } catch { note.textContent = '暂时读不到模型列表，请稍后刷新。'; }
  render();
}
async function chooseEffort(value) {
  if (busy || value === state.effort) return; busy = true; render();
  try { const response = await fetch('${API}', { method:'POST', credentials:'same-origin', headers:{'content-type':'application/json'}, body:JSON.stringify({effort:value}) }); if (!response.ok) throw new Error(); state.effort=(await response.json()).effort || value; note.textContent='已切换，下一条消息起生效（会新开会话）。'; }
  catch { note.textContent='切换失败，请稍后再试。'; } finally { busy=false; render(); }
}
async function choose(key) {
  if (busy || key === state.current) return;
  busy = true; note.textContent = ''; render();
  try {
    const response = await fetch('${API}', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: key }) });
    if (!response.ok) throw new Error();
    state.current = (await response.json()).current;
    note.textContent = '已切换，下一条消息起生效。';
  } catch { note.textContent = '切换失败，请稍后再试。'; }
  busy = false; render();
}
load();
</script></html>`;
}

export function createFeishuModel({ organization, organizationData, authenticate, keyFor, runtime, timeoutMs = 5000 }) {
  const origin = organization.server.publicOrigin || `https://${organization.server.publicHost}`;
  const base = String(organization.model?.baseUrl || '').replace(/\/+$/, '');
  const reply = (res, status, data) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(data === undefined ? '' : JSON.stringify(data));
  };
  // Read on every request so that editing the organization file takes effect without a new image.
  function catalog(user) {
    try { return feishuCatalog(organizationData()?.model?.catalog?.feishu, user.slug) || []; }
    catch { return []; }
  }
  async function visible(user, entries) {
    let key;
    try { key = (await keyFor(user))?.trim(); } catch { key = null; }
    if (!key) return [];
    const profile = await upstream(base + PROFILE, key, timeoutMs);
    if (!object(profile) || !Array.isArray(profile.models)) throw fail(503);
    const ids = profile.models.filter(m => object(m) && typeof m.id === 'string').map(m => m.id);
    return entries.filter(entry => keyAllows(ids, entry.key));
  }
  async function bridge(user, ...args) {
    const result = await runtime.exec(user.slug, ['python3', '/opt/workpartner/bin/wp-bridge-model.py', ...args],
      { user: String(organization.runtime.uid), timeout: 10000, maxOutputBytes: 64 * 1024 });
    let data;
    try { data = JSON.parse(result.stdout); } catch { throw fail(503); }
    if (result.exitCode !== 0 || !object(data) || data.ok !== true) throw fail(503);
    return data;
  }
  const admitted = user => Boolean(typeof user?.slug === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(user.slug) && user.unionId);

  return async function handle(req, res, url) {
    if (![PAGE, API].includes(url.pathname)) return false;
    try {
      const user = authenticate(req);
      if (url.pathname === PAGE) {
        if (req.method !== 'GET') throw fail(405);
        if (!user) {
          res.writeHead(302, { location: `/_wp/login?next=${encodeURIComponent(PAGE)}`, 'cache-control': 'no-store' });
          res.end(); return true;
        }
        if (!admitted(user) || !catalog(user).length) throw fail(404);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'" });
        let initialModels = [];
        try { initialModels = await visible(user, catalog(user)); } catch { /* The page can load and report the API failure itself. */ }
        res.end(page(organization.appearance?.gateway?.accent || '#3370ff', initialModels));
        return true;
      }
      if (!user) throw fail(401);
      const entries = catalog(user);
      if (!admitted(user) || !entries.length) throw fail(404);
      if (req.method === 'GET') {
        const [models, current] = await Promise.all([visible(user, entries), bridge(user, 'get')]);
        reply(res, 200, { models, ...(typeof current.model === 'string' ? { current: current.model } : {}), ...(['low', 'medium', 'high'].includes(current.effort) ? { effort: current.effort } : {}) });
      } else if (req.method === 'POST') {
        if (req.headers.origin !== origin || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw fail(403);
        const body = await readModel(req);
        if (body.effort !== undefined) {
          await bridge(user, 'effort-set', body.effort);
          reply(res, 200, { effort: body.effort });
        } else {
          if (!(await visible(user, entries)).some(entry => entry.key === body.model)) throw fail(400);
          await bridge(user, 'set', body.model);
          reply(res, 200, { current: body.model });
        }
      } else throw fail(405);
    } catch (error) {
      if (!error.status) console.error('[model] UNAVAILABLE');
      reply(res, error.status || 503, { error: 'Model request failed' });
    }
    return true;
  };
}
