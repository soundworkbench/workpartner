const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const n = value => Number.isFinite(Number(value)) ? Number(value) : 0;
const pct = value => Math.max(0, n(value));
const ratioPct = value => Math.max(0, n(value) * 100);
const LEVEL_COLORS = { '极佳': '#16a34a', '良好': '#16a34a', '正常': '#2563eb', '偏低': '#f97316', '很低': '#dc2626', '未使用': '#94a3b8', '计算中': '#64748b' };

function usageReason(u = {}) {
  return `主动提问 ${n(u.activePrompts)} 次 · AI 资产调用 ${n(u.assetCalls)} 次（智能体/子代理 ${n(u.subagentCalls)}、定时任务 ${n(u.cronSuccesses)}、技能 ${n(u.skillCalls)}）`;
}
function smoothReason(s = {}) {
  const rate = ratioPct(s.toolSuccessRate ?? (n(s.toolTotal) ? n(s.toolSuccess) / n(s.toolTotal) : 0));
  const cronRate = ratioPct(s.cron7dRate ?? (n(s.cron7dTotal) ? n(s.cron7dSuccess) / n(s.cron7dTotal) : 0));
  const longRate = ratioPct(s.longContextRate ?? (n(s.totalTurns) ? n(s.longContextTurns) / n(s.totalTurns) : 0));
  const env = Math.max(0, Math.min(8, n(s.envScore)));
  return `工具运行成功率 ${rate.toFixed(0)}% · 定时任务近 7 天 ${n(s.cron7dSuccess)}/${n(s.cron7dTotal)} 成功（${cronRate.toFixed(0)}%） · 过长对话占比 ${longRate.toFixed(0)}% · 助手状态 ${env}/8`;
}
function historyReason(h = {}) {
  return `使用度是自己近 10 个工作日中位数的 ${ratioPct(h.usageRatio).toFixed(0)}% · 近 10 个工作日有 ${n(h.activeDays10d)} 天有效使用`;
}
export function renderAiScorePage(data = {}, { embed = false } = {}) {
  const latest = data.latest || {}, pending = data.pending === true || latest.pending === true, total = n(latest.total), level = pending ? '计算中' : (latest.levelLabel || latest.level || '未使用'), levelColor = pending ? '#64748b' : (Object.hasOwn(LEVEL_COLORS, level) ? LEVEL_COLORS[level] : '#2563eb');
  const usage = latest.usage || {}, smooth = latest.smoothness || {}, history = latest.history || {};
  const items = [
    { key: 'usage', name: 'AI 使用度', value: n(usage.score ?? latest.usageScore), color: '#2563eb', reason: pending ? '昨日数据统计中，出分后展示明细' : usageReason(usage), cap: 50 },
    { key: 'smooth', name: '使用顺畅度', value: n(smooth.score ?? latest.smoothnessScore ?? latest.flowScore), color: '#16a34a', reason: pending ? '昨日数据统计中，出分后展示明细' : smoothReason(smooth), cap: 30 },
    { key: 'history', name: '历史对比', value: n(history.score ?? latest.historyScore), color: '#ec4899', reason: pending ? '昨日数据统计中，出分后展示明细' : historyReason(history), cap: 20 },
  ];
  if (pending) items.forEach(item => { item.value = null; });
  const circumference = 2 * Math.PI * 82;
  let offset = 0;
  const arcs = pending ? '' : items.map(item => {
    const length = circumference * (Math.max(0, Math.min(item.cap, item.value)) / 100), dash = `${length} ${circumference - length}`;
    const arc = `<circle cx="100" cy="100" r="82" fill="none" stroke="${item.color}" stroke-width="15" stroke-linecap="butt" pathLength="${circumference}" stroke-dasharray="${dash}" stroke-dashoffset="${-offset}" transform="rotate(-90 100 100)"/>`;
    offset += length; return arc;
  }).join('');
  const cards = items.map(item => `<section class="metric-card"><div class="metric-title"><i style="background:${item.color}"></i><strong>${esc(item.name)}</strong><b>${pending ? `--/${item.cap}` : `${esc(item.value)}/${item.cap}`}</b></div><div class="progress"><i style="width:${pending ? 0 : pct(item.value / item.cap * 100)}%;background:${item.color}"></i></div><p>${esc(item.reason)}</p></section>`).join('');
  const trend = Array.isArray(data.trend) ? data.trend : [], max = Math.max(100, ...trend.map(row => n(row.total))), avg = data.prev7Avg == null ? null : n(data.prev7Avg);
  const bars = trend.map(row => { const rowPending = row.pending === true || (pending && row.date === data.latestDate); return `<div class="bar-wrap"><div class="bar-area"><div class="bar ${row.date === data.latestDate ? 'latest' : ''}${rowPending ? ' pending' : ''}" style="height:${rowPending ? 28 : Math.max(3, n(row.total) / max * 100)}%"><b>${rowPending ? '待出' : esc(n(row.total))}</b></div></div><small>${esc(row.date?.slice(5) || '')}</small></div>`; }).join('');
  const tips = (Array.isArray(latest.tips) ? latest.tips : []).slice(0, 5).map(tip => `<li>${esc(tip)}</li>`).join('');
  const comparison = pending ? '昨日评分统计中，通常会在 09:00 前出分，可稍后点击右上角「刷新」' : (avg == null ? '暂无前 7 个工作日均值' : `比前 7 个工作日平均（${avg.toFixed(1)}）${n(data.deltaFromAvg) >= 0 ? '高' : '低'} ${Math.abs(n(data.deltaFromAvg))} 分`);
  const comparisonHtml = pending ? esc(comparison) : (avg == null ? esc(comparison) : `比前 7 个工作日平均（${avg.toFixed(1)}）<strong>${n(data.deltaFromAvg) >= 0 ? '高' : '低'} ${Math.abs(n(data.deltaFromAvg))} 分</strong>`);
  const refreshLink = `<a class="refresh" href="/_wp/ai-score${embed ? '?_wp_embed=1' : ''}">刷新</a>`;
  const backLink = embed ? '' : '<a class="back" href="/">打开工作伙伴</a>';
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>我的 AI 评分</title><style>
*{box-sizing:border-box}html,body{margin:0;max-width:100%;overflow-x:hidden}body{background:#f5f7fb;color:#172033;font:15px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC","Noto Sans CJK SC",sans-serif}main{width:min(620px,100%);margin:auto;padding:${embed ? '8px' : '18px 14px 28px'}}.card{background:#fff;border-radius:24px;padding:clamp(16px,5vw,28px);box-shadow:0 8px 30px #25385812}.head{display:flex;justify-content:space-between;align-items:center;color:#64748b;font-size:13px}.head-actions{display:flex;align-items:center;gap:8px}.badge{border-radius:99px;padding:3px 10px;background:#eef2ff;color:${levelColor}}.refresh{text-decoration:none;font-size:12px;color:#2563eb;background:#eff6ff;padding:3px 10px;border-radius:999px;font-weight:600}.hero{text-align:center;padding:8px 0 4px;position:relative}.hero svg{display:block;width:min(260px,72vw);height:auto;margin:auto}.hero .score{position:absolute;inset:0;display:grid;place-content:center;pointer-events:none}.score b{font-size:48px;line-height:1}.score span{display:block;margin-top:8px;color:#475569}.comparison{text-align:center;color:#94a3b8;font-size:13px;font-weight:400;margin:0 0 12px}.comparison strong{color:#475569;font-weight:700}.level-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:${levelColor};margin-right:4px}.metric-card{padding:14px 0;border-top:1px solid #eef1f6}.metric-title{display:flex;align-items:center;gap:8px}.metric-title i{width:10px;height:10px;border-radius:3px}.metric-title b{margin-left:auto}.progress{height:8px;background:#edf1f6;border-radius:5px;overflow:hidden;margin:8px 0}.progress i{display:block;height:100%;border-radius:inherit}.metric-card p{margin:0;color:#64748b;font-size:13px;overflow-wrap:anywhere}.section-title{display:flex;justify-content:space-between;align-items:baseline;margin:20px 0 8px;font-size:13px}.section-title strong{font-weight:700}.section-title span{color:#94a3b8;font-size:12px;font-weight:400}.trend{height:180px;display:flex;align-items:stretch;gap:6px;border-bottom:1px solid #e2e8f0;padding:12px 0 0;position:relative}.trend:after{content:"";position:absolute;left:0;right:0;bottom:${avg == null ? '-1px' : Math.max(0, Math.min(100, avg / max * 100)) + '%'};border-top:1px dashed #94a3b8}.bar-wrap{height:100%;flex:1;display:flex;flex-direction:column;align-items:center;min-width:0}.bar-area{height:calc(100% - 22px);width:100%;display:flex;align-items:end;justify-content:center;padding-top:20px}.bar{width:100%;max-width:30px;background:#cbd5e1;border-radius:5px 5px 0 0;min-height:3px;position:relative}.bar.latest{background:#2563eb}.bar.pending{background:#e2e8f0;border:1px dashed #94a3b8}.bar b{position:absolute;top:-18px;left:50%;transform:translateX(-50%);font-size:10px;color:#475569}.bar-wrap small{height:22px;padding-top:4px;font-size:10px;color:#64748b}.tips{background:#f8fafc;border-radius:14px;padding:12px 16px;margin-top:18px}.tips h3{margin:0 0 4px;font-size:14px}.tips ul{margin:0;padding-left:18px;color:#475569;font-size:13px}.privacy{color:#94a3b8;font-size:12px;text-align:center;margin:18px 0 2px}.back{display:${embed ? 'none' : 'block'};text-align:center;color:#2563eb;text-decoration:none;font-size:13px;padding:8px}@media(max-width:390px){main{padding-left:8px;padding-right:8px}.card{padding:14px;border-radius:18px}.metric-card p{font-size:12px}}
</style><main><article class="card"><div class="head"><span>${esc(data.latestDate || latest.date || '')}</span><span class="head-actions"><span class="badge"><i class="level-dot"></i>${esc(level)}${latest.backfilled === true && !pending ? ' · 补算' : ''}</span>${refreshLink}</span></div><div class="hero"><svg viewBox="0 0 200 200" role="img" aria-label="总分 ${pending ? '--' : esc(total)}"><circle cx="100" cy="100" r="82" fill="none" stroke="#e8edf5" stroke-width="15"/>${arcs}</svg><div class="score"><b>${pending ? '--' : esc(total)}</b><span><i class="level-dot"></i>${esc(level)}</span></div></div><div class="comparison">${comparisonHtml}</div>${cards}<div class="section-title"><strong>近 10 个工作日</strong>${avg == null ? '' : `<span>虚线为前 7 日平均（${avg.toFixed(1)}）</span>`}</div><div class="trend">${bars || '<span style="color:#94a3b8">暂无记录</span>'}</div>${tips ? `<div class="tips"><h3>改进提示</h3><ul>${tips}</ul></div>` : ''}<p class="privacy">只统计时间、次数、成败等元数据，不读取对话内容</p></article>${backLink}</main></html>`;
}
export const aiScorePage = renderAiScorePage;
