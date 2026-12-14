import { executeFeishuBot } from './feishu-bot.mjs';
import { jsonResponse } from './compress.mjs';

// Feishu creation runs as the owner inside their container. No host paths or credentials cross this API.
const PREFIX = '/_wp/aionui/feishu';
const SCRIPT = '/opt/workpartner/bin/feishu-onboard.py';
const STATES = new Set(['unconnected', 'preparing', 'starting', 'waiting', 'connected', 'needs_restart', 'restarting', 'restart_failed', 'needs_identity', 'expired', 'failed']);

/** Execute the fixed worker as the personal container owner. */
export function feishuExecutor(runtime, uid) {
  return async (user, action, detached = false) => {
    const args = action === 'start' ? [action, `partner-${user.slug}`] : [action];
    const result = await runtime.exec(user.slug, ['python3', SCRIPT, ...args], { user: String(uid), detached, timeout: 10000 });
    if (detached) return;
    if (result.exitCode !== 0) throw new Error('worker failed');
    if (action === 'status') return JSON.parse(result.logs);
  };
}

/** Authenticated, same-origin setup API. execute is injectable for keyless behavior tests.
 * @param options Dependencies: authenticate, runtime, uid, origin, execute, log, restarted
 * @returns HTTP handler returning false for unrelated routes.
 */
export function createFeishuOnboarding({ authenticate, runtime, uid = 1001, origin, execute = feishuExecutor(runtime, uid), log = console.log, restarted = () => {}, now = Date.now }) {
  const restarting = new Map(), starting = new Map(), reported = new Set(), restartFailures = new Set(), cache = new Map(), versions = new Map();
  const stable = new Set(['none', 'unconnected', 'connected', 'restart_failed', 'needs_identity', 'expired', 'failed']);
  const forget = slug => { cache.delete(slug); versions.set(slug, (versions.get(slug) || 0) + 1); };
  const remember = (slug, value, version = versions.get(slug) || 0) => {
    if (stable.has(value.status) && (versions.get(slug) || 0) === version) {
      cache.set(slug, { at: now(), value });
      while (cache.size > 500) cache.delete(cache.keys().next().value);
    } else if (!stable.has(value.status) && (versions.get(slug) || 0) === version) cache.delete(slug);
    return value;
  };
  async function status(user, retry = false, refresh = false) {
    const hit = cache.get(user.slug);
    if (!retry && !refresh && hit && now() - hit.at <= 60000) return hit.value;
    const version = versions.get(user.slug) || 0;
    let value = await execute(user, 'status');
    if (!STATES.has(value.status)) throw new Error('invalid worker state');
    if (retry) restartFailures.delete(user.slug);
    if (restartFailures.has(user.slug) || value.status === 'restart_failed' && !retry) return remember(user.slug, { status: 'restart_failed' }, version);
    if (['needs_restart', 'restarting', 'restart_failed'].includes(value.status)) {
      if (!restarting.has(user.slug)) {
        const task = (async () => {
          try {
            forget(user.slug); await execute(user, 'restarting');
            try { await executeFeishuBot(runtime, uid, user.slug, 'restart'); }
            catch { await runtime.restart(user.slug); }
            await execute(user, 'connected'); forget(user.slug);
            restarted(user.slug);
            return { status: 'connected' };
          } catch (error) {
            restartFailures.add(user.slug);
            try { await execute(user, 'restart_failed'); } catch (writeError) { /* The container may still be stopped; memory prevents repeated restarts. */ }
            log(`飞书开通 ${user.slug}：容器重启未确认，需要管理员核对`);
            return remember(user.slug, { status: 'restart_failed' });
          }
        })();
        restarting.set(user.slug, task);
        task.finally(() => restarting.delete(user.slug));
      }
      value = await restarting.get(user.slug);
    }
    if (value.status === 'needs_identity' && !reported.has(user.slug)) {
      reported.add(user.slug);
      log(`飞书开通 ${user.slug}：返回机器人自身 ID 或未确认本人 ID；请管理员核对 pending-feishu.toml，补本人 allow_from 后启用`);
    }
    // Explicit allowlist prevents future worker fields from accidentally exposing config or paths.
    return remember(user.slug, { status: value.status, ...(value.expiresAt ? { expiresAt: value.expiresAt } : {}),
      ...(value.status === 'waiting' && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(value.qr) ? { qr: value.qr } : {}) }, version);
  }
  const json = (req, res, code, body) => jsonResponse(req, res, code, body, { 'content-type': 'application/json' });
  const handle = async (req, res, url) => {
    if (url.pathname !== PREFIX && !url.pathname.startsWith(`${PREFIX}/`)) return false;
    const user = authenticate(req);
    if (!user) { json(req, res, 401, { error: 'login_required' }); return true; }
    if (user.backend !== 'aionui' || !/^[a-zA-Z0-9_-]+$/.test(user.slug)) {
      json(req, res, 404, { error: 'unavailable' }); return true;
    }
    const start = url.pathname === `${PREFIX}/start` && req.method === 'POST';
    if (!start && !(url.pathname === `${PREFIX}/status` && req.method === 'GET')) {
      json(req, res, 404, { error: 'not_found' }); return true;
    }
    if (start && (req.headers.origin !== origin || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || ''))) {
      json(req, res, 403, { error: 'same_origin_required' }); return true;
    }
    if (start) forget(user.slug);
    try {
      let value = await status(user, start, url.searchParams.get('refresh') === '1');
      if (start && ['unconnected', 'expired', 'failed'].includes(value.status)) {
        forget(user.slug);
        if (!starting.has(user.slug)) {
          const task = execute(user, 'start', true);
          starting.set(user.slug, task);
          task.finally(() => starting.delete(user.slug)).catch(() => {}); // The handler below reports launch failure.
        }
        await starting.get(user.slug); forget(user.slug);
        value = { status: 'preparing' };
      }
      json(req, res, 200, value);
    } catch (error) {
      log(`飞书开通 ${user.slug}：容器命令未完成，请管理员核对`);
      json(req, res, 503, { error: 'temporarily_unavailable' });
    } finally {
      if (start) forget(user.slug);
    }
    return true;
  };
  handle.invalidate = forget;
  return handle;
}
