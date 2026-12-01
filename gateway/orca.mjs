import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { upgradeHead } from './aionui.mjs';
import { allowedUpgradeOrigin } from './ws-origin.mjs';

const noStore = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
const json = (res, status, value) => { res.writeHead(status, { ...noStore, 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); return true; };
const validSlug = value => typeof value === 'string' && /^[a-zA-Z0-9_-]+$/.test(value);
const escapeHtml = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function enabledFor(config, user) {
  return !!(user && config?.enabled === true && Array.isArray(config.users)
    && (config.users.includes('*') || config.users.includes(user.slug)));
}

function isImmutableAsset(path) {
  return /^\/assets\/[^/]+-[A-Za-z0-9_-]{6,}\.(?:js|mjs|css|woff2?|ttf|svg|png|jpe?g|webp|ico|wasm)$/.test(path);
}

function safeUpstreamPath(raw, prefix) {
  const pathname = String(raw || '').split('?')[0];
  if (pathname.includes('\0') || pathname.includes('\\') || /(?:^|\/)\.\.(?:\/|$)/.test(pathname)) return null;
  if (!pathname.startsWith(prefix)) return null;
  const suffix = pathname.slice(prefix.length);
  try { let decoded = suffix; for (let i = 0; i < 3; i++) decoded = decodeURIComponent(decoded); if (decoded.split('/').some(part => part === '..')) return null; } catch { return null; }
  return `/${suffix}` || '/';
}

export function createOrcaGateway({ organization, runtime, userFor, sessionOf, uid = organization.runtime?.uid, stateFile, log = () => {} }) {
  const productName = organization.productName?.zh || '工作伙伴';
  const gw = organization.appearance?.gateway || {};
  const mark = gw.mark || '';
  const background = gw.background || '#f7f7f5';
  const foreground = gw.foreground || '#1f2329';
  const accent = gw.accent || '#333';
  const shadow = gw.shadow || 'none';
  const muted = gw.muted || '#646a73';
  const focus = gw.focus || accent;
  const config = organization.features?.orca || {};
  const host = organization.server?.publicHost;
  const origin = organization.server?.publicOrigin || `https://${host}`;
  const port = config.port || 6768;
  const prefix = '/_wp/orca/';
  const desktopPrefix = '/_wp/orca-d/';
  const file = stateFile || `${organization.runtime?.stateDirectory || '/state'}/orca-desktop.json`;
  let state = new Map();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const [slug, value] of Object.entries(parsed)) if (validSlug(slug) && typeof value?.hash === 'string' && /^[a-f0-9]{64}$/.test(value.hash)) state.set(slug, value.hash);
  } catch { /* First use or an unavailable state file. */ }
  const save = () => {
    fs.mkdirSync(file.slice(0, file.lastIndexOf('/')) || '.', { recursive: true, mode: 0o700 });
    const tmp = `${file}.${crypto.randomBytes(8).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries([...state].map(([slug, hash]) => [slug, { hash }]))), { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  const digest = secret => crypto.createHash('sha256').update(secret).digest();
  function secretUser(secret, users) {
    const valid = /^[A-Za-z0-9_-]{43,}$/.test(String(secret ?? ''));
    const got = digest(String(secret ?? ''));
    let matchedSlug;
    for (const [slug, hash] of state) {
      const expected = Buffer.from(hash, 'hex');
      // State entries are validated when loaded. Still walk every entry before
      // deciding, so the number and position of matching hashes are not exposed.
      if (expected.length === got.length && crypto.timingSafeEqual(expected, got)) matchedSlug = slug;
    }
    return valid && matchedSlug !== undefined ? users?.find(user => user.slug === matchedSlug) || null : null;
  }
  async function address(user) {
    const result = await runtime.address(user.slug, port);
    if (!result) throw new Error('Orca 尚未就绪');
    return result;
  }
  function statusOf(result, fallback = 'unknown') {
    const exitCode = result?.exitCode;
    if (Number.isInteger(exitCode) && exitCode !== 0) return `exit:${exitCode}`;
    try {
      const parsed = JSON.parse(result?.stdout || '');
      const code = parsed?.error?.code || parsed?.result?.error?.code;
      if (typeof code === 'string' && /^[A-Za-z0-9_.-]+$/.test(code)) return `code:${code}`;
    } catch { /* The caller gets a stable status without exposing CLI output. */ }
    return fallback;
  }
  function failure(user, action, result, fallback) {
    log(`orca failure user=${user.slug} action=${action} status=${statusOf(result, fallback)}`);
  }
  async function pair(user, addressValue, action = 'pair') {
    let result;
    try {
      result = await runtime.exec(user.slug, ['orca', 'pair', '--address', addressValue, '--rotate', '--json'], {
        ...(uid !== undefined ? { user: String(uid) } : {}), timeout: 30000,
      });
    } catch (error) {
      failure(user, action, error, `error:${/^[A-Za-z0-9_.-]+$/.test(String(error?.code || '')) ? error.code : 'runtime'}`);
      throw new Error('Orca 配对失败');
    }
    if (result?.exitCode !== 0) {
      failure(user, action, result);
      throw new Error('Orca 配对失败');
    }
    let value;
    try {
      const parsed = JSON.parse(result.stdout);
      value = parsed?.result && typeof parsed.result === 'object' ? parsed.result : parsed;
    } catch {
      failure(user, action, result, 'invalid_json');
      throw new Error('Orca 配对返回无效结果');
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)
      || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).length === 0) {
      failure(user, action, result, 'invalid_json');
      throw new Error('Orca 配对返回无效结果');
    }
    const fields = {};
    for (const key of ['pairingUrl', 'endpoint', 'deviceId', 'webClientUrl']) if (typeof value[key] === 'string') fields[key] = value[key];
    if (!fields.webClientUrl && fields.pairingUrl) fields.webClientUrl = `${origin}${prefix}web-index.html#pairing=${fields.pairingUrl}`;
    if (!fields.webClientUrl && !fields.pairingUrl) {
      failure(user, action, result, 'missing_link');
      throw new Error('Orca 配对返回缺少链接');
    }
    return fields;
  }
  async function desktopPair(user) {
    const secret = crypto.randomBytes(32).toString('base64url');
    const result = await pair(user, `wss://${host}${desktopPrefix}${secret}/`, 'desktop-pair');
    const previous = state.get(user.slug);
    state.set(user.slug, crypto.createHash('sha256').update(secret).digest('hex'));
    try { save(); }
    catch (error) {
      if (previous === undefined) state.delete(user.slug); else state.set(user.slug, previous);
      failure(user, 'desktop-pair', error, `error:${/^[A-Za-z0-9_.-]+$/.test(String(error?.code || '')) ? error.code : 'state'}`);
      throw new Error('Orca 配对状态保存失败');
    }
    return result;
  }
  function writePage(res, status, title, body, { showSpinner = false, pageTitle = productName } = {}) {
    res.writeHead(status, { ...noStore, 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(pageTitle)}</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 0;background:${background};color:${foreground};font:16px/1.7 -apple-system,"PingFang SC","Noto Sans CJK SC","Microsoft YaHei",sans-serif}
main{width:min(420px,calc(100vw - 48px));padding:40px 32px 36px;background:#fff;border-radius:20px;box-shadow:0 1px 0 ${shadow};text-align:center;overflow-wrap:anywhere}
.mark{display:flex;justify-content:center}
h1{margin:20px 0 6px;font-size:24px;font-weight:650;color:${accent}}
p{margin:14px 0 0;color:${muted}}
a{color:${accent}}
button{margin-top:24px;padding:12px 28px;border:0;border-radius:12px;background:${accent};color:#fff;font:inherit;font-weight:600;cursor:pointer}
button:focus-visible,a:focus-visible{outline:3px solid ${focus};outline-offset:2px}
.spinner{width:28px;height:28px;margin:24px auto 0;border:3px solid transparent;border-top-color:currentColor;border-right-color:currentColor;border-radius:50%;color:${accent};opacity:.65;animation:spin 1.2s linear infinite}
[hidden]{display:none!important}
@keyframes spin{to{transform:rotate(360deg)}}
@media(prefers-reduced-motion:reduce){.spinner{animation:none}}
</style></head><body><main>${mark ? `<div class="mark">${mark}</div>` : ''}<h1>${escapeHtml(title)}</h1>${showSpinner ? '<div class="spinner" aria-hidden="true"></div>' : ''}${body}</main></body></html>`);
    return true;
  }
  function unavailable(res) { return writePage(res, 403, `尚未开通新版${productName}`, '<p>管理员尚未为你的账号开通此入口。</p>'); }
  function csrf(req) { return req.headers.origin === origin || req.headers.origin === `${origin}/`; }
  function proxy(req, res, user, path) {
    log(`orca http routed user=${user.slug}`);
    const immutableAsset = (req.method === 'GET' || req.method === 'HEAD') && isImmutableAsset(path);
    return address(user).then(up => new Promise(resolve => {
      const headers = { ...req.headers }; delete headers.cookie; delete headers.host;
      if (!immutableAsset) headers['cache-control'] = 'no-store';
      const request = http.request({ ...up, path: `${path}${String(req.url).includes('?') ? `?${String(req.url).split('?')[1]}` : ''}`, method: req.method, headers }, response => {
        const out = { ...response.headers, ...noStore }; delete out['set-cookie'];
        if (immutableAsset && (response.statusCode === 200 || response.statusCode === 304)) {
          out['cache-control'] = 'private, max-age=31536000, immutable';
        }
        res.writeHead(response.statusCode || 502, out); response.pipe(res); response.on('end', () => resolve(true));
      });
      request.on('error', () => { if (!res.headersSent) writePage(res, 503, `正在准备你的${productName}`, '<p>马上就好，请稍后刷新。</p>'); resolve(true); });
      req.pipe(request);
    }));
  }
  async function handle(req, res, url, users = []) {
    const path = url.pathname;
    if (path.startsWith(desktopPrefix)) {
      const match = new RegExp(`^${desktopPrefix}([A-Za-z0-9_-]+)(/.*)?$`).exec(path);
      const user = match && secretUser(match[1], users);
      if (!user || !enabledFor(config, user)) { res.writeHead(404, noStore); res.end(); return true; }
      // The desktop endpoint is a WebSocket-only capability. Never expose
      // arbitrary upstream HTTP responses under the secret URL.
      res.writeHead(404, noStore); res.end(); return true;
    }
    if (!path.startsWith(prefix)) return false;
    if (path === '/_wp/orca') { res.writeHead(302, { ...noStore, location: `${prefix}open` }); res.end(); return true; }
    const { user } = userFor(req);
    const isOpen = path === '/_wp/orca/open';
    if (!user) {
      const login = `/_wp/login?next=${encodeURIComponent(req.url)}`;
      if (req.method === 'GET' || req.method === 'HEAD') { res.writeHead(302, { location: login, ...noStore }); res.end(); }
      else json(res, 401, { error: 'login_required', login });
      return true;
    }
    if (!enabledFor(config, user)) { unavailable(res); return true; }
    if (isOpen) {
      return writePage(res, 200, `正在进入${productName}`, `<p role="status">正在检查登录状态…</p><button type="button" hidden>重试</button><script data-product-name="${escapeHtml(productName)}">
(() => {
  const productName = document.currentScript.dataset.productName;
  const k = 'wp.orca.pairedFor', r = 'orca.web.runtimeEnvironment.v1', user = ${JSON.stringify(user.slug)};
  const message = document.querySelector('p'), retry = document.querySelector('button');
  const spinner = document.querySelector('.spinner');
  let running = false;
  async function open() {
    if (running) return;
    running = true;
    retry.hidden = true;
    spinner.hidden = false;
    message.textContent = '正在准备你的' + productName + '，请稍候…';
    try {
      if (localStorage.getItem(k) === user && localStorage.getItem(r)) {
        location.href = '${prefix}';
        return;
      }
      for (let retries = 0; retries <= 15; retries++) {
        let response;
        try {
          response = await fetch('${prefix}pair', { method: 'POST', credentials: 'same-origin',
            headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch' } });
        } catch { /* A temporary network failure uses the same bounded retry as 503. */ }
        const value = response ? await response.json().catch(() => null) : null;
        if (response?.status === 401 && value?.login) { location.href = value.login; return; }
        if (response?.status === 200 && value?.webClientUrl) {
          localStorage.removeItem(r);
          localStorage.setItem(k, user);
          location.href = value.webClientUrl;
          return;
        }
        if (response && response.status !== 503) throw new Error('pair failed');
        if (retries === 15) throw new Error('retry limit');
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
    } catch {
      message.textContent = '暂时无法进入' + productName + '，请检查网络后点击“重试”；如仍失败，请联系管理员。';
      spinner.hidden = true;
      retry.hidden = false;
    } finally { running = false; }
  }
  retry.addEventListener('click', open);
  void open();
})()</script>`, { showSpinner: true });
    }
    if (path === '/_wp/orca/pair' && req.method === 'POST') {
      if (!csrf(req)) { res.writeHead(403, noStore); res.end(); return true; }
      try { const result = await pair(user, `wss://${host}${prefix}`); return json(res, 200, { webClientUrl: result.webClientUrl, pairingUrl: result.pairingUrl }); }
      catch { return json(res, 503, { error: `${productName}暂未就绪，请稍后重试` }); }
    }
    if (path === '/_wp/orca/desktop' && req.method === 'GET') {
      return writePage(res, 200, 'Orca Mac 接入', `<ol style="text-align:left"><li>从<a href="https://github.com/stablyai/orca/releases" rel="noreferrer">官方发布页</a>下载安装。</li><li>打开 Settings → Remote Orca Servers。</li><li>点击 Add server，粘贴生成的链接。</li></ol><p><button id="orca-generate">生成 Mac 接入链接</button> <button id="orca-revoke">作废并重新生成</button></p><p id="orca-result" aria-live="polite"></p><script>(()=>{const result=document.querySelector('#orca-result');const generate=document.querySelector('#orca-generate');const revoke=document.querySelector('#orca-revoke');const headers={'content-type':'application/json','x-requested-with':'fetch'};const showLink=value=>{const link=document.createElement('a');link.href=value.pairingUrl;link.textContent=value.pairingUrl;link.rel='noreferrer';result.replaceChildren(document.createTextNode('请复制链接：'),link)};const create=async()=>{const response=await fetch('${prefix}desktop/pair',{method:'POST',credentials:'same-origin',headers});const value=await response.json().catch(()=>null);if(!response.ok||!value?.pairingUrl)throw new Error('pair failed');showLink(value)};generate.onclick=async()=>{generate.disabled=true;result.textContent='正在生成…';try{await create()}catch{result.textContent='Orca 暂未就绪，请稍后重试。'}finally{generate.disabled=false}};revoke.onclick=async()=>{revoke.disabled=true;result.textContent='正在作废并重新生成…';try{const revoked=await fetch('${prefix}desktop/revoke',{method:'POST',credentials:'same-origin',headers});if(!revoked.ok){result.textContent='作废失败，请重试';return}try{await create()}catch{result.textContent='已作废，生成新链接失败，请重试'}}catch{result.textContent='作废失败，请重试'}finally{revoke.disabled=false}};})()</script>`, { pageTitle: 'Orca Mac 接入' });
    }
    if (path === '/_wp/orca/desktop/pair' || path === '/_wp/orca/desktop/generate') {
      if (req.method !== 'POST') { res.writeHead(405, { ...noStore, allow: 'POST' }); res.end(); return true; }
      if (!csrf(req)) { res.writeHead(403, noStore); res.end(); return true; }
      try {
        const result = await desktopPair(user);
        return json(res, 200, { pairingUrl: result.pairingUrl, webClientUrl: result.webClientUrl });
      } catch { return json(res, 503, { error: 'Orca 暂未就绪，请稍后重试' }); }
    }
    if (path === '/_wp/orca/desktop/revoke' && req.method !== 'POST') { res.writeHead(404, noStore); res.end(); return true; }
    if (path === '/_wp/orca/desktop/revoke' && req.method === 'POST') {
      if (!csrf(req)) { res.writeHead(403, noStore); res.end(); return true; }
      const previous = state.get(user.slug);
      try { state.delete(user.slug); save(); return json(res, 200, { ok: true }); }
      catch (error) {
        if (previous !== undefined) state.set(user.slug, previous);
        failure(user, 'desktop-revoke', error, `error:${/^[A-Za-z0-9_.-]+$/.test(String(error?.code || '')) ? error.code : 'state'}`);
        return json(res, 503, { error: '作废失败，请稍后重试' });
      }
    }
    const upstreamPath = safeUpstreamPath(req.url, prefix);
    if (!upstreamPath) { res.writeHead(404, noStore); res.end(); return true; }
    await proxy(req, res, user, upstreamPath);
    return true;
  }
  async function upgrade(req, socket, head, users = []) {
    const path = new URL(req.url, 'http://gateway').pathname;
    let user, upstreamPath;
    if (path.startsWith(desktopPrefix)) {
      const match = new RegExp(`^${desktopPrefix}([A-Za-z0-9_-]+)(/.*)?$`).exec(path);
      user = match && secretUser(match[1], users); upstreamPath = match?.[2] || '/';
      try { let decoded = upstreamPath; for (let i = 0; i < 3; i++) decoded = decodeURIComponent(decoded); if (upstreamPath.includes('\\') || decoded.split('/').some(part => part === '..')) return socket.destroy(); } catch { return socket.destroy(); }
    } else if (path.startsWith(prefix)) {
      user = userFor(req).user; upstreamPath = safeUpstreamPath(req.url, prefix);
    } else return false;
    if (!allowedUpgradeOrigin(req.headers?.origin, {
      publicOrigin: origin,
      isPreviewHost: value => value === organization.server?.previewHost,
      desktop: path.startsWith(desktopPrefix),
    })) return socket.destroy();
    if (!user || !enabledFor(config, user) || !upstreamPath) return socket.destroy();
    try {
      log(`orca websocket routed user=${user.slug}`);
      const up = await address(user); const headers = { ...req.headers }; delete headers.cookie; delete headers.host;
      const connection = net.connect(up.port, up.host, () => { connection.write(upgradeHead({ ...req, url: `${upstreamPath}${String(req.url).includes('?') ? `?${String(req.url).split('?')[1]}` : ''}` }, headers)); if (head?.length) connection.write(head); connection.pipe(socket); socket.pipe(connection); });
      connection.on('error', () => socket.destroy()); socket.on('error', () => connection.destroy());
    } catch { socket.destroy(); }
    return true;
  }
  return { enabledFor: user => enabledFor(config, user), handle, upgrade, secretUser: secret => secretUser(secret) };
}

export { enabledFor };
