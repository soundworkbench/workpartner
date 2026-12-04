import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createAiScore, workday, scoreLevel } from '../ai-score.mjs';
import { renderAiScorePage } from '../ai-score-page.mjs';
import { aiScoreCard } from '../ai-score-feishu.mjs';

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
test('page escapes values and renders embed privacy view', () => {
  const html = renderAiScorePage({ latestDate: '2026-12-04', latest: { total: 90, level: '<x>', tips: ['<script>alert(1)</script>'], usage: { score: 45, activePrompts: 1 }, smoothness: { score: 27 }, history: { score: 18 } }, trend: [] }, { embed: true });
  assert.match(html, /AI 使用度/); assert.match(html, /svg/); assert.doesNotMatch(html, /容器/); assert.doesNotMatch(html, /<script>alert/); assert.doesNotMatch(html, /打开工作伙伴/);
});
test('Feishu card exposes three scores, integer delta and safe same-origin link', () => {
  const card = aiScoreCard({ latest: { total: 89, levelLabel: '良好', usage: { score: 45 }, smoothness: { score: 27 }, history: { score: 17 } }, prev7Avg: 73.6, deltaFromAvg: 15.4, latestDate: '2026-12-04' }, { publicOrigin: 'https://work.example/' });
  const text = JSON.stringify(card); assert.match(text, /高 15 分/); assert.ok(text.includes('https://work.example/_wp/ai-score')); assert.doesNotMatch(text, /容器/);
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
