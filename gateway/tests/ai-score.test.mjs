import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createAiScore, workday, scoreLevel } from '../ai-score.mjs';
import { renderAiScorePage } from '../ai-score-page.mjs';
import { aiScoreCard, createAiScoreFeishu } from '../ai-score-feishu.mjs';
import { organizationData, aiScoreEnabledFor } from '../organization/resolve.mjs';

const user = { slug: 'alice', unionId: 'ou_alice' };
function setup(extra = {}) {
  const stateDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-score-'));
  const organization = { runtime: { stateDirectory }, server: { publicOrigin: 'https://work.example' }, features: { aiScore: { enabled: true, users: ['alice'], exclude: [], timezone: 'UTC', expectedScriptVersion: '1.0.0', reviewThresholdPct: 20, pushEnabled: false, pushTime: '09:00', ...extra } } };
  return { organization, stateDirectory };
}
function request(body, method = 'POST', headers = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]); req.method = method; req.headers = headers; return req;
}
function response() { return { status: 0, body: '', writeHead(status) { this.status = status; }, end(body) { this.body = body || ''; } }; }
const report = date => ({ date, total: 80, usage: { score: 40, activePrompts: 2, assetCalls: 1, skillCalls: 0, subagentCalls: 0, cronSuccesses: 0 }, smoothness: { score: 24 }, history: { score: 16 }, tips: ['清晰提问'] });

test('organization AI score config validates and admission is strictly boolean', () => {
  const writeOrg = aiScore => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'org-')); fs.writeFileSync(path.join(dir, 'organization.json'), JSON.stringify({ features: { aiScore } })); return dir; };
  const valid = organizationData({ WORKPARTNER_ORG_DIR: writeOrg({ enabled: true, users: ['alice'], exclude: [], timezone: 'UTC', pushEnabled: true, autoPopupDaily: true, pushTime: '09:00', holidays: ['2026-12-25'], workdays: [], expectedScriptVersion: '1.0.0', reviewThresholdPct: 20 }) }); assert.equal(valid.features.aiScore.enabled, true);
  for (const change of [{ pushTime: '25:00' }, { holidays: ['2026-02-30'] }, { reviewThresholdPct: 101 }]) assert.throws(() => organizationData({ WORKPARTNER_ORG_DIR: writeOrg({ ...valid.features.aiScore, ...change }) }));
  assert.equal(organizationData({ WORKPARTNER_ORG_DIR: writeOrg(false) }).features.aiScore.enabled, false);
  assert.strictEqual(aiScoreEnabledFor({ enabled: true, users: [] }, { slug: 'alice' }), false); assert.strictEqual(aiScoreEnabledFor({ enabled: true, users: ['alice'] }, { slug: 'alice' }), true);
});

test('score levels, workdays and feature admission', () => {
  assert.equal(scoreLevel(96), '极佳'); assert.equal(scoreLevel(81), '良好'); assert.equal(scoreLevel(61), '正常'); assert.equal(scoreLevel(41), '偏低'); assert.equal(scoreLevel(1), '很低'); assert.equal(scoreLevel(0), '未使用');
  assert.equal(workday('2026-12-12', { workdays: ['2026-12-12'], holidays: ['2026-12-12'] }), true);
  assert.equal(workday('2026-12-12', { holidays: ['2026-12-12'] }), false);
  assert.equal(workday('2026-12-11', {}), true);
});
test('batch report, version mismatch, gateway review and public audit stripping', async () => {
  const { organization } = setup(); const api = createAiScore({ organization, tokenAuthenticate: () => user, sessionAuthenticate: () => user, fetchGatewayUsage: async () => ({ calls: 0 }), now: () => Date.parse('2026-12-05T12:00:00Z') });
  const res = response(); await api(request({ scriptVersion: 'old', reports: [report('2026-12-04')] }), res, new URL('https://work.example/_wp/api/ai-score/report'));
  assert.equal(res.status, 200); assert.deepEqual(JSON.parse(res.body), { ok: true, saved: 1, dates: ['2026-12-04'] });
  const view = api.view(user); const row = view.trend.find(x => x.date === '2026-12-04'); assert.equal(row.audit, undefined); assert.equal(row.total, 80);
  const stored = JSON.parse(fs.readFileSync(path.join(organization.runtime.stateDirectory, 'ai-score/users/alice.json'), 'utf8')); assert.equal(stored.records[0].audit.versionMismatch, true); assert.equal(stored.records[0].audit.reason, 'gateway_zero_calls');
});
test('single report format remains compatible', async () => {
  const { organization } = setup(); const api = createAiScore({ organization, tokenAuthenticate: () => user });
  const res = response(); await api(request({ scriptVersion: '1.0.0', ...report('2026-12-04') }), res, new URL('https://x/_wp/api/ai-score/report'));
  assert.equal(res.status, 200); assert.deepEqual(JSON.parse(res.body).dates, ['2026-12-04']);
});
test('unknown nested fields and overlong batches are rejected', async () => {
  const { organization } = setup(); const api = createAiScore({ organization, tokenAuthenticate: () => user });
  const bad = response(); await api(request({ scriptVersion: '1.0.0', reports: [{ ...report('2026-12-04'), usage: { activePrompts: 1, freeText: 'x' } }] }), bad, new URL('https://x/_wp/api/ai-score/report')); assert.equal(bad.status, 400);
  const tooMany = response(); await api(request({ scriptVersion: '1.0.0', reports: Array.from({ length: 32 }, (_, i) => report('2026-01-' + String(i + 1).padStart(2, '0'))) }), tooMany, new URL('https://x/_wp/api/ai-score/report')); assert.equal(tooMany.status, 400);
});
test('missing day is synthesized and delta is rounded', () => {
  const { organization } = setup(); const api = createAiScore({ organization, sessionAuthenticate: () => user, now: () => Date.parse('2026-12-07T12:00:00Z') });
  const view = api.view(user); assert.equal(view.latest.total, 0); assert.equal(view.latest.synthesized, true); assert.equal(view.latest.backfilled, false); assert.equal(view.prev7Avg, 0); assert.equal(view.deltaFromAvg, 0);
});
test('missing latest workday is pending before push time and normal after it', () => {
  const { organization } = setup({ timezone: 'Asia/Shanghai' });
  const before = createAiScore({ organization, sessionAuthenticate: () => user, now: () => Date.parse('2026-12-09T00:43:00Z') }).view(user);
  assert.equal(before.pending, true); assert.equal(before.deltaFromAvg, null); assert.equal(before.latest.total, null); assert.equal(before.latest.levelLabel, '计算中'); assert.equal(before.trend.at(-1).pending, true);
  const after = createAiScore({ organization, sessionAuthenticate: () => user, now: () => Date.parse('2026-12-09T01:00:00Z') }).view(user);
  assert.equal(after.pending, false); assert.equal(after.latest.total, 0); assert.equal(after.latest.levelLabel, '未使用');
  const weekend = createAiScore({ organization, sessionAuthenticate: () => user, now: () => Date.parse('2026-12-12T00:43:00Z') }).view(user);
  assert.equal(weekend.pending, false); assert.equal(weekend.latest.total, 0);
});
test('page escapes values and renders embed privacy view', () => {
  const html = renderAiScorePage({ latestDate: '2026-12-04', latest: { total: 90, level: '<x>', tips: ['<script>alert(1)</script>'], usage: { score: 45, activePrompts: 1 }, smoothness: { score: 27 }, history: { score: 18 } }, trend: [] }, { embed: true });
  assert.match(html, /AI 使用度/); assert.match(html, /svg/); assert.doesNotMatch(html, /容器/); assert.doesNotMatch(html, /<script>alert/); assert.doesNotMatch(html, /打开工作伙伴/);
});
test('page puts comparison below the ring and keeps refresh styling safe for prototype levels', () => {
  const html = renderAiScorePage({ latestDate: '2026-12-04', latest: { total: 90, level: 'toString', usage: { score: 45 }, smoothness: { score: 27 }, history: { score: 18 } }, trend: [], prev7Avg: 82.5, deltaFromAvg: 8 });
  assert.match(html, /\.refresh\{text-decoration:none;font-size:12px;color:#2563eb;background:#eff6ff;padding:3px 10px;border-radius:999px;font-weight:600\}/);
  assert.match(html, /<a class="refresh" href="\/_wp\/ai-score">刷新<\/a>/);
  assert.match(html, /class="comparison">比前 7 个工作日平均（82\.5）<strong>高 8 分<\/strong>/);
  assert.ok(html.indexOf('</svg>') < html.indexOf('class="comparison"'));
  assert.match(html, /\.badge\{[^}]*color:#2563eb\}/);
  assert.match(html, /class="section-title"><strong>近 10 个工作日<\/strong><span>虚线为前 7 日平均（82\.5）<\/span>/);
});
test('pending page uses neutral computing state and pending trend placeholder', () => {
  const html = renderAiScorePage({ pending: true, latestDate: '2026-12-08', latest: { pending: true, total: null, levelLabel: '计算中', tips: [] }, trend: [{ date: '2026-12-08', pending: true, total: null }] });
  assert.match(html, /计算中/); assert.match(html, /总分 --/); assert.match(html, /--\/50/); assert.match(html, /--\/30/); assert.match(html, /--\/20/); assert.match(html, /昨日评分统计中，通常会在 09:00 前出分/); assert.match(html, /待出/); assert.match(html, /bar latest pending/); assert.match(html, /昨日数据统计中，出分后展示明细/); assert.doesNotMatch(html, /<b>0<\/b>/);
});
test('Feishu card exposes three scores, integer delta and safe same-origin link', () => {
  const card = aiScoreCard({ latest: { total: 89, levelLabel: '良好', usage: { score: 45 }, smoothness: { score: 27 }, history: { score: 17 } }, prev7Avg: 73.6, deltaFromAvg: 15.4, latestDate: '2026-12-04' }, { publicOrigin: 'https://work.example/' });
  const text = JSON.stringify(card); assert.match(text, /高 15 分/); assert.ok(text.includes('https://work.example/_wp/ai-score')); assert.doesNotMatch(text, /容器/);
});
test('Feishu card uses real newlines, weighted columns and safe prototype lookup', async () => {
  const card = aiScoreCard({ latest: { total: 1, level: '__proto__', usage: { score: 1 }, smoothness: { score: 1 }, history: { score: 1 }, tips: ['提示'] }, prev7Avg: 2, deltaFromAvg: -1, latestDate: '2026-12-04' }, { publicOrigin: 'https://work.example' });
  assert.equal(card.header.template, 'blue'); assert.equal(card.elements[1].columns.every(column => column.weight === 1), true);
  assert.ok(card.elements[0].text.content.includes('\n')); assert.doesNotMatch(card.elements[0].text.content, /\\n/);
  const secret = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-')), 'secret'); fs.writeFileSync(secret, 'secret'); let calls = 0;
  const sender = createAiScoreFeishu({ identity: { appId: 'app', appSecretFile: secret }, server: { publicHost: 'work.example' } }, { now: () => 100000, fetcher: async (url) => { calls++; return { ok: true, async json() { return url.includes('tenant_access') ? { tenant_access_token: 'tok', expire: 7200 } : {}; } }; } });
  await sender.sendCard('ou_alice', { latest: { total: 1, level: '正常' }, latestDate: '2026-12-04' }); await sender.sendCard('ou_alice', { latest: { total: 1, level: '正常' }, latestDate: '2026-12-04' }); assert.equal(calls, 3);
});
test('09:00 push is deduplicated and weekends are skipped', async () => {
  const { organization } = setup({ pushEnabled: true, pushTime: '09:00' }); let sent = 0; let now = Date.parse('2026-12-07T09:01:00Z');
  const api = createAiScore({ organization, users: () => [user], sendCard: async () => { sent++; }, now: () => now });
  await api.tick(); await api.tick(); assert.equal(sent, 1);
  now = Date.parse('2026-12-06T10:00:00Z'); await api.tick(); assert.equal(sent, 1);
});
test('push-test requires same origin', async () => {
  const { organization } = setup(); let sent = 0; const api = createAiScore({ organization, sessionAuthenticate: () => user, sendCard: async () => { sent++; } });
  const bad = response(); await api(request({}, 'POST', { origin: 'https://evil.example' }), bad, new URL('https://work.example/_wp/api/ai-score/push-test')); assert.equal(bad.status, 403);
  const good = response(); await api(request({}, 'POST', { origin: 'https://work.example' }), good, new URL('https://work.example/_wp/api/ai-score/push-test')); assert.equal(good.status, 200); assert.equal(sent, 1);
});

test('page and me use provisioned authentication and strict real payload fields', async () => {
  const { organization } = setup({ autoPopupDaily: true });
  const real = { scriptVersion: '1.0.0', scriptSha256: 'a'.repeat(64), date: '2026-12-04', total: 91, backfilled: true,
    usage: { score: 45, activePrompts: 2, assetCalls: 3, skillCalls: 1, subagentCalls: 1, cronSuccesses: 1 },
    smoothness: { score: 28, toolTotal: 100, toolSuccess: 98, toolSuccessRate: .98, cron7dTotal: 100, cron7dSuccess: 13, cron7dRate: .13, longContextTurns: 14, totalTurns: 100, longContextRate: .14, envScore: 8, memoryBelow70: true, noOom: true, feishuCliOk: true, envSnapshotDate: '2026-12-04' },
    history: { score: 18, usageMedian10d: null, usageRatio: 1.4, activeDays10d: 3, workdaysCounted: 7, prev7Avg: null } };
  const api = createAiScore({ organization, tokenAuthenticate: () => user, authenticate: () => user, sessionAuthenticate: () => ({ unionId: user.unionId }), now: () => Date.parse('2026-12-05T12:00:00Z') });
  const saved = response(); await api(request(real), saved, new URL('https://work.example/_wp/api/ai-score/report')); assert.equal(saved.status, 200);
  const page = response(); await api(request({}, 'GET'), page, new URL('https://work.example/_wp/ai-score')); assert.equal(page.status, 200); assert.match(page.body, /98%/); assert.match(page.body, /13%/); assert.match(page.body, /140%/); assert.match(page.body, /补算/); assert.match(page.body, /比前 7 个工作日平均/); assert.ok(page.body.indexOf('stroke="#e8edf5"') < page.body.indexOf('stroke="#2563eb"'));
  const me = response(); await api(request({}, 'GET'), me, new URL('https://work.example/_wp/api/ai-score/me')); const body = JSON.parse(me.body); assert.equal(body.enabled, true); assert.deepEqual(body.user, { name: '', slug: 'alice' }); assert.equal(body.autoPopupDaily, true);
});

test('unauthenticated and unprovisioned page/API responses are safe', async () => {
  const { organization } = setup();
  const api = createAiScore({ organization, authenticate: () => null, sessionAuthenticate: () => null });
  const redirect = response(); await api(request({}, 'GET'), redirect, new URL('https://work.example/_wp/ai-score')); assert.equal(redirect.status, 302);
  const loggedOutOfOrg = createAiScore({ organization, authenticate: () => null, sessionAuthenticate: () => ({ unionId: 'unknown' }) });
  const page = response(); await loggedOutOfOrg(request({}, 'GET'), page, new URL('https://work.example/_wp/ai-score')); assert.equal(page.status, 200); assert.match(page.body, /尚未开通/);
  const me = response(); await loggedOutOfOrg(request({}, 'GET'), me, new URL('https://work.example/_wp/api/ai-score/me')); assert.equal(me.status, 403);
});

test('failed pushes stop after three attempts and stale log entries are removed', async () => {
  const { organization } = setup({ pushEnabled: true, pushTime: '09:00' }); let attempts = 0; const now = Date.parse('2026-12-07T09:01:00Z');
  const api = createAiScore({ organization, users: () => [user], sendCard: async () => { attempts++; throw new Error('offline'); }, now: () => now });
  await api.tick(); await api.tick(); await api.tick(); await api.tick(); assert.equal(attempts, 3);
  const logFile = path.join(organization.runtime.stateDirectory, 'ai-score/push-log.json'); const log = JSON.parse(fs.readFileSync(logFile, 'utf8')); assert.equal(log['alice:2026-12-04'].failures, 3);
  log['alice:2026-10-01'] = { sent: true }; fs.writeFileSync(logFile, JSON.stringify(log)); await api.tick(); assert.equal(JSON.parse(fs.readFileSync(logFile, 'utf8'))['alice:2026-10-01'], undefined);
});
