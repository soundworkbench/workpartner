import fs from 'node:fs';

const LEVEL_COLOR = { '极佳': 'green', '良好': 'green', '正常': 'blue', '偏低': 'orange', '很低': 'red', '未使用': 'grey' };
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
const safe = value => String(value ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const numeric = value => Number.isFinite(Number(value)) ? Number(value) : 0;
export function aiScoreCard(data, { publicOrigin = '' } = {}) {
  const latest = data.latest || data, rawDate = data.date || data.latestDate || latest.date;
  const date = new Date(`${rawDate}T00:00:00Z`), titleDate = Number.isNaN(date.valueOf()) ? String(rawDate || '') : `${date.getUTCMonth() + 1}月${date.getUTCDate()}日 周${WEEKDAYS[date.getUTCDay()]}`;
  const level = latest.levelLabel || latest.level || data.levelLabel || data.level || '未使用', score = latest.total ?? data.total ?? 0;
  const delta = Number.isFinite(Number(data.deltaFromAvg)) ? Math.round(Number(data.deltaFromAvg)) : null;
  const comparison = data.prev7Avg == null ? '暂无前 7 个工作日均值' : `比前 7 个工作日平均（${Number(data.prev7Avg).toFixed(1)}）${delta >= 0 ? '高' : '低'} ${Math.abs(delta ?? 0)} 分`;
  const usage = latest.usage || {}, smooth = latest.smoothness || {}, history = latest.history || {};
  const cols = [
    ['AI 使用度', numeric(usage.score ?? latest.usageScore), 50],
    ['使用顺畅度', numeric(smooth.score ?? latest.smoothnessScore ?? latest.flowScore), 30],
    ['历史对比', numeric(history.score ?? latest.historyScore), 20],
  ];
  const tips = Array.isArray(latest.tips) ? latest.tips.slice(0, 3) : [];
  const url = `${String(publicOrigin || '').replace(/\/$/, '')}/_wp/ai-score`;
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: `昨日 AI 得分 · ${titleDate}${latest.backfilled ? '（补算）' : ''}` }, template: Object.hasOwn(LEVEL_COLOR, level) ? LEVEL_COLOR[level] : 'blue' },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: `**${safe(score)} 分**　${safe(level)}\n${safe(comparison)}` } },
      { tag: 'column_set', flex_mode: 'none', columns: cols.map(([name, value, max]) => ({ tag: 'column', width: 'weighted', weight: 1, elements: [{ tag: 'div', text: { tag: 'plain_text', content: `${name}\n${value}/${max}` } }] })) },
      ...(tips.length ? [{ tag: 'div', text: { tag: 'lark_md', content: `**改进提示**\n${tips.map(t => `• ${safe(t)}`).join('\n')}` } }] : []),
      { tag: 'action', actions: [{ tag: 'button', type: 'primary', text: { tag: 'plain_text', content: '查看近 10 日走势与明细' }, url }] },
      { tag: 'note', elements: [{ tag: 'plain_text', content: '只统计时间、次数、成败等元数据，不读取对话内容' }] },
    ],
  };
}
export function createAiScoreFeishu(organization, { fetcher = fetch, log = console.warn, now = () => Date.now() } = {}) {
  let token, tokenExpires = 0;
  async function request(route, body, accessToken) {
    const response = await fetcher(`https://open.feishu.cn/open-apis${route}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000), redirect: 'error' });
    const data = await response.json(); if (!response.ok || data.code) throw new Error('飞书服务暂不可用'); return data;
  }
  async function accessToken() {
    if (token && tokenExpires > now() + 60000) return token;
    const secret = fs.readFileSync(organization.identity.appSecretFile, 'utf8').trim();
    const auth = await request('/auth/v3/tenant_access_token/internal', { app_id: organization.identity.appId, app_secret: secret });
    if (!auth.tenant_access_token) throw new Error('飞书鉴权失败');
    token = auth.tenant_access_token; tokenExpires = now() + Number(auth.expire ?? 7200) * 1000; return token;
  }
  return { card: aiScoreCard, async sendCard(unionId, data) { const access = await accessToken(); const publicOrigin = organization.server.publicOrigin || `https://${organization.server.publicHost}`; return request('/im/v1/messages?receive_id_type=union_id', { receive_id: unionId, msg_type: 'interactive', content: JSON.stringify(aiScoreCard(data, { publicOrigin })) }, access); }, clearToken() { token = undefined; tokenExpires = 0; }, log };
}
export const createFeishuAiScore = createAiScoreFeishu;
