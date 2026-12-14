import fs from 'node:fs';
import path from 'node:path';
import { aiScoreEnabledFor } from './organization/resolve.mjs';
import { renderAiScorePage } from './ai-score-page.mjs';
import { aiScoreClient } from './ai-score-client.mjs';
import { jsonResponse } from './compress.mjs';

const PAGE = '/_wp/ai-score', API = '/_wp/api/ai-score';
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/, DATE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = value => typeof value === 'string' && DATE.test(value) && (() => { const d = new Date(`${value}T00:00:00Z`); return d.toISOString().slice(0, 10) === value; })();
const fail = (status, message) => Object.assign(new Error(message), { status });
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const json = (req, res, status, body) => { jsonResponse(req, res, status, body, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); return true; };
async function readJson(req, limit = 262144) {
  const chunks = []; let size = 0;
  for await (const chunk of req) { const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)); size += part.length; if (size > limit) throw fail(413, '请求过大'); chunks.push(part); }
  try { const body = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (!object(body)) throw 0; return body; } catch { throw fail(400, '请求格式无效'); }
}
function atomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}`;
  try { fs.writeFileSync(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600 }); fs.renameSync(tmp, file); } finally { fs.rmSync(tmp, { force: true }); }
}
function dateAt(now, timezone = 'UTC') { try { return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now)); } catch { return new Date(now).toISOString().slice(0, 10); } }
function clockAt(now, timezone = 'UTC') { try { const p = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date(now)); return Number(p.find(x => x.type === 'hour')?.value || 0) * 60 + Number(p.find(x => x.type === 'minute')?.value || 0); } catch { const d = new Date(now); return d.getUTCHours() * 60 + d.getUTCMinutes(); } }
export function workday(date, config = {}) {
  if (Array.isArray(config.workdays) && config.workdays.includes(date)) return true;
  if (Array.isArray(config.holidays) && config.holidays.includes(date)) return false;
  const d = new Date(`${date}T12:00:00Z`); return d.getUTCDay() > 0 && d.getUTCDay() < 6;
}
export function previousWorkdays(end, count, config = {}) {
  const out = [], d = new Date(`${end}T12:00:00Z`);
  for (let i = 0; out.length < count && i < 120; i++) { d.setUTCDate(d.getUTCDate() - 1); const s = d.toISOString().slice(0, 10); if (workday(s, config)) out.push(s); }
  return out;
}
export function scoreLevel(total) {
  const n = Number(total) || 0;
  return n >= 96 ? '极佳' : n >= 81 ? '良好' : n >= 61 ? '正常' : n >= 41 ? '偏低' : n > 0 ? '很低' : '未使用';
}
export const level = scoreLevel;
const usageFields = ['score', 'activePrompts', 'assetCalls', 'skillCalls', 'subagentCalls', 'cronSuccesses'];
const smoothFields = ['score', 'toolTotal', 'toolSuccess', 'toolSuccessRate', 'cron7dTotal', 'cron7dSuccess', 'cron7dRate', 'longContextTurns', 'totalTurns', 'longContextRate', 'envScore', 'memoryBelow70', 'noOom', 'feishuCliOk', 'envSnapshotDate'];
const historyFields = ['score', 'usageMedian10d', 'usageRatio', 'activeDays10d', 'workdaysCounted', 'prev7Avg'];
const reportFields = ['date', 'timezone', 'backfilled', 'total', 'level', 'levelLabel', 'usage', 'smoothness', 'history', 'tips', 'computedAt'];
const topSingle = new Set(['scriptVersion', 'scriptSha256', ...reportFields]);
const exactObject = (value, fields, name) => {
  if (!object(value) || Object.keys(value).some(k => !fields.includes(k))) throw fail(400, `${name}字段无效`);
  return value;
};
function validateNested(value, fields, name) {
  exactObject(value, fields, name);
  for (const [key, v] of Object.entries(value)) {
    if (key === 'envSnapshotDate') { if (v !== null && !validDate(v)) throw fail(400, `${name}字段无效`); continue; }
    if (['usageMedian10d', 'prev7Avg'].includes(key) && v !== null && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)) throw fail(400, `${name}字段无效`);
    if (['usageMedian10d', 'prev7Avg'].includes(key) && v === null) continue;
    if (['memoryBelow70', 'noOom', 'feishuCliOk'].includes(key) && typeof v !== 'boolean') throw fail(400, `${name}字段无效`);
    if (key !== 'envSnapshotDate' && !['memoryBelow70', 'noOom', 'feishuCliOk'].includes(key) && typeof v !== 'number') throw fail(400, `${name}字段无效`);
    if (typeof v !== 'number' && typeof v !== 'boolean' && v !== null) throw fail(400, `${name}字段无效`);
    if (typeof v === 'number' && (!Number.isFinite(v) || v < 0)) throw fail(400, `${name}字段无效`);
    const max = key === 'score' ? (name === 'usage' ? 50 : name === 'smoothness' ? 30 : 20)
      : key === 'envScore' ? 8 : undefined;
    if (max !== undefined && v > max) throw fail(400, `${name}字段无效`);
  }
}
function validateReport(value, scriptVersion) {
  if (!object(value) || Object.keys(value).some(k => !reportFields.includes(k))) throw fail(400, '载荷字段无效');
  if (!validDate(value.date)) throw fail(400, '日期无效');
  if (value.timezone !== undefined && (typeof value.timezone !== 'string' || value.timezone.length > 80)) throw fail(400, '时区无效');
  if (value.backfilled !== undefined && typeof value.backfilled !== 'boolean') throw fail(400, '补算标记无效');
  if (value.total !== undefined && (!Number.isFinite(value.total) || value.total < 0 || value.total > 100)) throw fail(400, '分数无效');
  for (const field of ['level', 'levelLabel', 'computedAt']) if (value[field] !== undefined && (typeof value[field] !== 'string' || value[field].length > 200)) throw fail(400, '文本字段无效');
  if (value.usage !== undefined) validateNested(value.usage, usageFields, 'usage');
  if (value.smoothness !== undefined) validateNested(value.smoothness, smoothFields, 'smoothness');
  if (value.history !== undefined) validateNested(value.history, historyFields, 'history');
  if (value.tips !== undefined && (!Array.isArray(value.tips) || value.tips.length > 5 || value.tips.some(v => typeof v !== 'string' || v.length > 200))) throw fail(400, '提示无效');
  return { ...value, scriptVersion };
}
export function empty(date) {
  return { date, backfilled: false, synthesized: true, total: 0, level: '未使用', levelLabel: '未使用', usage: { score: 0, activePrompts: 0, assetCalls: 0, skillCalls: 0, subagentCalls: 0, cronSuccesses: 0 }, smoothness: { score: 0, toolTotal: 0, toolSuccess: 0, toolSuccessRate: 0, cron7dTotal: 0, cron7dSuccess: 0, cron7dRate: 0, longContextTurns: 0, totalTurns: 0, longContextRate: 0, envScore: 0, memoryBelow70: false, noOom: true, feishuCliOk: false, envSnapshotDate: null }, history: { score: 0, usageMedian10d: 0, usageRatio: 0, activeDays10d: 0, workdaysCounted: 0, prev7Avg: 0 }, tips: ['尝试在工作中提出一个明确问题，开始积累使用记录。'] };
}
function publicRow(row) { if (!row) return row; const out = structuredClone(row); delete out.audit; delete out.review; return out; }

export function createAiScore({ organization, organizationData = () => organization, authenticate, sessionAuthenticate = authenticate || (() => null), tokenAuthenticate = () => null, users = () => [], sendCard, fetchGatewayUsage, now = Date.now, timers = globalThis } = {}) {
  const stateDir = organization.runtime.stateDirectory, root = path.join(stateDir, 'ai-score'), userDir = path.join(root, 'users'), pushFile = path.join(root, 'push-log.json');
  fs.mkdirSync(userDir, { recursive: true, mode: 0o700 });
  const config = () => organizationData()?.features?.aiScore || organization.features?.aiScore || {};
  const userFile = user => { if (!user?.slug || !SLUG.test(user.slug)) throw fail(400, '用户代号无效'); return path.join(userDir, `${user.slug}.json`); };
  const load = user => { try { const v = JSON.parse(fs.readFileSync(userFile(user), 'utf8')); return object(v) && Array.isArray(v.records) ? v : { records: [] }; } catch (e) { if (e.code === 'ENOENT') return { records: [] }; throw fail(503, '评分数据暂时不可用'); } };
  const save = (user, state) => atomic(userFile(user), { version: 1, records: state.records.filter(r => DATE.test(r.date)).sort((a, b) => a.date.localeCompare(b.date)).slice(-120) });
  const pushLog = () => { try { const x = JSON.parse(fs.readFileSync(pushFile, 'utf8')); return object(x) ? x : {}; } catch { return {}; } };
  const enabled = user => aiScoreEnabledFor(config(), user);
  const locks = new Map();
  function withUserLock(user, task) {
    const previous = locks.get(user.slug) || Promise.resolve();
    const current = previous.catch(() => {}).then(task);
    const tracked = current.finally(() => { if (locks.get(user.slug) === tracked) locks.delete(user.slug); }).catch(() => {});
    locks.set(user.slug, tracked);
    return current;
  }
  async function mapLimit(items, limit, task) {
    const out = Array(items.length); let next = 0;
    async function worker() { while (true) { const index = next++; if (index >= items.length) return; out[index] = await task(items[index], index); } }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker)); return out;
  }
  function view(user, { nullWhenEmpty = false } = {}) {
    const records = load(user).records.filter(r => validDate(r.date)).sort((a, b) => a.date.localeCompare(b.date));
    const c = config(), current = now(), today = dateAt(current, c.timezone), dates = previousWorkdays(today, 10, c).reverse(), by = new Map(records.map(r => [r.date, r]));
    const latestDate = dates.at(-1), latestReported = Boolean(latestDate && by.has(latestDate));
    const pushTime = String(c.pushTime || '09:00'), pushParts = /^(\d{1,2}):(\d{2})$/.exec(pushTime);
    const pushHour = pushParts ? Number(pushParts[1]) : NaN, pushMinutePart = pushParts ? Number(pushParts[2]) : NaN;
    const pushMinute = Number.isInteger(pushHour) && Number.isInteger(pushMinutePart) && pushHour >= 0 && pushHour < 24 && pushMinutePart >= 0 && pushMinutePart < 60
      ? pushHour * 60 + pushMinutePart : 540;
    const latestPending = Boolean(latestDate && !latestReported && workday(today, c) && clockAt(current, c.timezone) < pushMinute);
    const pendingLatest = latestPending ? { ...empty(latestDate), pending: true, total: null, level: 'pending', levelLabel: '计算中', tips: ['昨日评分正在统计中，通常会在 09:00 前出分，请稍后点击刷新查看。'] } : null;
    const trend = dates.map(date => publicRow(by.get(date) || empty(date)));
    if (pendingLatest && trend.length) trend[trend.length - 1] = pendingLatest;
    const latest = pendingLatest || trend.at(-1) || empty(latestDate);
    const prev = trend.slice(0, -1).slice(-7), prev7Avg = records.length && prev.length ? Number((prev.reduce((sum, row) => sum + Number(row.total || 0), 0) / prev.length).toFixed(1)) : (nullWhenEmpty ? null : 0);
    return { latestDate, latest, trend, prev7Avg, pending: latestPending, deltaFromAvg: latestPending ? null : (prev7Avg == null ? null : Math.round(Number(latest.total || 0) - prev7Avg)) };
  }
  async function report(req, res) {
    const user = tokenAuthenticate(req); if (!user) throw fail(401, '身份无效'); if (!enabled(user)) throw fail(403, '评分功能未启用');
    return withUserLock(user, async () => {
      const body = await readJson(req), isBatch = Array.isArray(body.reports);
      const allowed = isBatch ? Object.keys(body).every(k => ['scriptVersion', 'scriptSha256', 'reports'].includes(k)) : Object.keys(body).every(k => topSingle.has(k));
      if (!allowed) throw fail(400, '载荷字段无效');
      const batch = isBatch ? body.reports : [Object.fromEntries(Object.entries(body).filter(([key]) => key !== 'scriptVersion' && key !== 'scriptSha256'))];
      if (isBatch && (batch.length < 1 || batch.length > 31)) throw fail(400, '上报条数无效');
      if (typeof body.scriptVersion !== 'string' || body.scriptVersion.length === 0 || body.scriptVersion.length > 64) throw fail(400, '版本号无效');
      if (body.scriptSha256 !== undefined && (typeof body.scriptSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(body.scriptSha256))) throw fail(400, '脚本摘要无效');
      const version = body.scriptVersion, expected = config().expectedScriptVersion, versionMismatch = version !== expected;
      const rows = await mapLimit(batch, 4, async item => {
        const rowInput = validateReport(item, version), total = Number(rowInput.total ?? 0), activePrompts = Number(rowInput.usage?.activePrompts ?? 0);
        const audit = { versionMismatch, ...(body.scriptSha256 ? { scriptSha256: body.scriptSha256 } : {}) };
        let gateway = null;
        if (fetchGatewayUsage) { try { gateway = await fetchGatewayUsage(user, rowInput.date); } catch { gateway = null; } }
        if (gateway && Number.isFinite(Number(gateway.calls))) {
          const calls = Number(gateway.calls); audit.status = 'available'; audit.gatewayCalls = calls;
          if (activePrompts > 0 && calls === 0) { audit.reviewFlag = true; audit.reason = 'gateway_zero_calls'; }
          else if (calls > 0) { const deviationPct = Math.abs(calls - activePrompts) / Math.max(activePrompts, 1) * 100; audit.deviationPct = Number(deviationPct.toFixed(1)); if (deviationPct > Number(config().reviewThresholdPct ?? 20)) { audit.reviewFlag = true; audit.reason = 'gateway_deviation'; } }
        } else audit.status = 'unavailable';
        return { ...rowInput, total, level: rowInput.level || scoreLevel(total), levelLabel: rowInput.levelLabel || rowInput.level || scoreLevel(total), receivedAt: new Date(now()).toISOString(), audit };
      });
      const state = load(user); for (const row of rows) state.records = state.records.filter(r => r.date !== row.date).concat(row);
      save(user, state); return json(req, res, 200, { ok: true, saved: rows.length, dates: rows.map(row => row.date) });
    });
  }
  async function handle(req, res, url) {
    if (url.pathname !== PAGE && !url.pathname.startsWith(API)) return false;
    try {
      if (url.pathname === API + '/report') { if (req.method !== 'POST') throw fail(405, '方法不支持'); await report(req, res); return true; }
      const user = (authenticate || sessionAuthenticate)(req), session = sessionAuthenticate(req);
      if (url.pathname === PAGE) { if (req.method !== 'GET') throw fail(405, '方法不支持'); if (!user && !session) { res.writeHead(302, { location: '/_wp/login?next=%2F_wp%2Fai-score', 'cache-control': 'no-store' }); res.end(); return true; } if (!user || !enabled(user)) { const csp = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'self'"; res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': csp, 'x-content-type-options': 'nosniff' }); res.end('<!doctype html><meta charset="utf-8"><title>我的 AI 评分</title><main style="font:16px system-ui;text-align:center;margin:20vh auto">当前账号尚未开通 AI 评分。<br><a class="refresh" href="/_wp/ai-score">刷新</a></main>'); return true; } const embed = url.searchParams.get('embed') === '1' || url.searchParams.get('_wp_embed') === '1'; const csp = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'self'"; res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': csp, 'x-content-type-options': 'nosniff' }); res.end(renderAiScorePage(view(user), { embed })); return true; }
      if (!user) throw fail(session ? 403 : 401, session ? '评分功能未启用' : '请先登录'); if (!enabled(user)) throw fail(403, '评分功能未启用');
      if (url.pathname === API + '/me' && req.method === 'GET') return json(req, res, 200, { ...view(user, { nullWhenEmpty: true }), enabled: true, user: { name: user.name ?? '', slug: user.slug }, autoPopupDaily: config().autoPopupDaily === true });
      if (url.pathname === API + '/push-test' && req.method === 'POST') { const origin = organization.server.publicOrigin || `https://${organization.server.publicHost}`; if (req.headers.origin !== origin) throw fail(403, '请求来源无效'); if (!sendCard) throw fail(503, '推送不可用'); const body = await readJson(req); const date = body.date; if (date !== undefined && !validDate(date)) throw fail(400, '日期无效'); await sendCard(user.unionId, { ...view(user), ...(date ? { date } : {}) }); return json(req, res, 200, { ok: true }); }
      throw fail(404, '没有找到');
    } catch (e) { json(req, res, e.status || 503, { error: e.status ? e.message : '评分服务暂时不可用' }); return true; }
  }
  let timer, running = false;
  async function schedulerTick() {
    if (running) return; running = true; try {
      const c = config(), today = dateAt(now(), c.timezone), log = pushLog();
      const cutoff = Date.parse(`${today}T00:00:00Z`) - 30 * 86400000;
      let changed = false;
      for (const key of Object.keys(log)) { const date = key.slice(key.lastIndexOf(':') + 1); if (DATE.test(date) && Date.parse(`${date}T00:00:00Z`) < cutoff) { delete log[key]; changed = true; } }
      if (c.pushEnabled && c.enabled && workday(today, c)) {
        const [hh, mm] = String(c.pushTime || '09:00').split(':').map(Number);
        if (clockAt(now(), c.timezone) >= hh * 60 + mm) {
          const target = previousWorkdays(today, 1, c)[0];
          for (const user of users()) {
            if (!enabled(user)) continue; const key = `${user.slug}:${target}`, entry = object(log[key]) ? log[key] : (log[key] ? { sent: true, failures: 0 } : { sent: false, failures: 0 });
            if (entry.sent || entry.failures >= 3) { log[key] = entry; continue; }
            try { if (!sendCard) throw Error('no sender'); const v = view(user); await sendCard(user.unionId, { ...v, ...v.latest, date: target, latest: v.trend.find(x => x.date === target) || empty(target) }); entry.sent = true; log[key] = entry; changed = true; }
            catch { entry.failures = Number(entry.failures || 0) + 1; log[key] = entry; changed = true; if (entry.failures >= 3) console.warn(`[ai-score] ${user.slug} push failed 3 times for ${target}`); }
          }
        }
      }
      if (changed) atomic(pushFile, log);
    } finally { running = false; }
  }
  function startScheduler(intervalMs = 60000) { if (!timer) { timer = timers.setInterval(() => { void schedulerTick().catch(err => console.warn('[ai-score] tick failed', err?.message || err)); }, intervalMs); timer.unref?.(); } return timer; }
  function close() { if (timer) { timers.clearInterval(timer); timer = undefined; } }
  const api = handle; api.startScheduler = startScheduler; api.close = close; api.tick = schedulerTick; api.clientFor = user => enabled(user) ? aiScoreClient({ autoPopupDaily: config().autoPopupDaily === true }) : ''; api.report = report; api.view = view;
  return api;
}
