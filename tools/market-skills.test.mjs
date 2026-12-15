import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Minimal DOM surface: execute the actual skills renderer and read the official cards.
class Element {
  constructor(tag) { this.tagName = tag; this.children = []; this.dataset = {}; this.listeners = {}; this.parentNode = null; this.hidden = false; this.classList = { toggle() {} }; }
  append(...nodes) { nodes.forEach(node => { node.parentNode = this; this.children.push(node); }); }
  appendChild(node) { node.parentNode = this; this.children.push(node); return node; }
  prepend(node) { this.children.unshift(node); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(name, value) { this[name] = value; }
  addEventListener(name, callback) { (this.listeners[name] ||= []).push(callback); }
  click() { for (const callback of this.listeners.click || []) callback({}); }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this); }
  querySelectorAll(selector) {
    const all = node => [node, ...node.children.flatMap(child => all(child))];
    const nodes = all(this);
    return selector === 'button' ? nodes.filter(node => node.tagName === 'button') : selector.startsWith('.') ? nodes.filter(node => node.className === selector.slice(1)) : [];
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0]; }
  showModal() {}
  close() { for (const callback of this.listeners.close || []) callback({}); }
}
const find = (node, className) => node.className === className ? [node] : node.children.flatMap(child => find(child, className));
const findTag = (node, tagName) => node.tagName === tagName ? [node] : node.children.flatMap(child => findTag(child, tagName));

async function officialCards(locale) {
  let render;
  const skills = [{ id: 'data-tools', name: 'data-tools', description: 'Use external data.', preinstalled: true, shared: false,
    displayName: '外部数据', displayDescription: '查询外部数据。', source: { name: 'Example Data', url: 'https://data.example.com/about' } }];
  const context = {
    window: { wpMarket: { register(name, callback) { assert.equal(name, 'skills'); render = callback; } } },
    AbortController, document: { createElement: tag => new Element(tag) },
    fetch: async url => {
      if (url === '/_wp/market/skills') return Response.json({ skills });
      if (url === '/_wp/market/shared') return Response.json({ submissionsEnabled: false, company: [], mine: [], isApprover: false });
      assert.fail(`Unexpected request: ${url}`);
    },
  };
  runInNewContext(readFileSync(new URL('../image/rebrand/overlay/wp-skills.js', import.meta.url), 'utf8'), context);
  const host = new Element('main'), dispose = render(host, { locale });
  try {
    await new Promise(resolve => setTimeout(resolve, 0));
    const official = find(host, 'wp-skills-section')[0];
    return find(official, 'wp-skill-card').map(card => ({
      name: find(card, 'wp-skill-name')[0].textContent, description: find(card, 'wp-skill-description')[0].textContent,
      source: find(card, 'wp-skill-source').map(node => ({ label: node.textContent, text: node.children[0].textContent,
        href: node.children[0].href, target: node.children[0].target, rel: node.children[0].rel }))[0],
    }));
  } finally { dispose(); }
}

test('official skills use translated names in Chinese and their own names in English', async () => {
  const link = { href: 'https://data.example.com/about', target: '_blank', rel: 'noopener noreferrer' };
  assert.deepEqual(await officialCards('zh-CN'), [{ name: '外部数据', description: '查询外部数据。',
    source: { label: '数据来源：', text: 'Example Data（data.example.com）', ...link } }]);
  assert.deepEqual(await officialCards('en-US'), [{ name: 'data-tools', description: 'Use external data.',
    source: { label: 'Source: ', text: 'Example Data (data.example.com)', ...link } }]);
});

async function companyView(locale, personal, company, postResult) {
  let render;
  let currentPersonal = personal.slice(), refreshes = 0, posts = 0;
  const context = {
    window: { wpMarket: { register(name, callback) { assert.equal(name, 'skills'); render = callback; }, tryExample() {} }, confirm: () => true },
    AbortController, document: { createElement: tag => new Element(tag) },
    fetch: async (url, options) => {
      if (url === '/_wp/market/skills' && !options?.method) { refreshes++; return Response.json({ skills: currentPersonal }); }
      if (url === '/_wp/market/shared' && !options?.method) { refreshes++; return Response.json({ submissionsEnabled: false, company, mine: [], isApprover: false }); }
      if (options?.method === 'POST') {
        posts++;
        if (typeof postResult === 'function') return postResult(posts, currentPersonal, value => { currentPersonal = value; });
        currentPersonal = [{ name: company[0].name, id: company[0].name, shared: true, preinstalled: false, description: company[0].description }];
        return Response.json(postResult || { name: company[0].name, installed: true, changed: true });
      }
      if (options?.method === 'DELETE') { currentPersonal = []; return Response.json({ shared: true, installed: false }); }
      assert.fail(`Unexpected request: ${url}`);
    },
  };
  runInNewContext(readFileSync(new URL('../image/rebrand/overlay/wp-skills.js', import.meta.url), 'utf8'), context);
  const host = new Element('main'), dispose = render(host, { locale });
  await new Promise(resolve => setTimeout(resolve, 0));
  return { host, dispose, card: find(host, 'wp-skills-section')[1] && find(find(host, 'wp-skills-section')[1], 'wp-skill-card')[0], refreshes: () => refreshes };
}

async function concurrentCompanyView() {
  let render;
  const company = [{ name: 'meeting-notes', displayName: '会议整理', description: '整理会议', author: '作者', installs: 0 }];
  const installed = [{ name: 'meeting-notes', id: 'meeting-notes', shared: true, preinstalled: false, description: 'Mine' }];
  const batches = { old: [], latest: [] };
  let reads = 0;
  const response = (url, personal) => url === '/_wp/market/skills'
    ? Response.json({ skills: personal })
    : Response.json({ submissionsEnabled: false, company, mine: [], isApprover: false });
  const context = {
    window: { wpMarket: { register(name, callback) { assert.equal(name, 'skills'); render = callback; }, tryExample() {} }, confirm: () => true },
    AbortController, document: { createElement: tag => new Element(tag) },
    fetch: async (url, options) => {
      if (!options?.method) {
        reads++;
        if (reads <= 2) return response(url, []);
        const batch = reads <= 4 ? batches.old : batches.latest;
        return new Promise((resolve, reject) => batch.push({ url, resolve, reject }));
      }
      if (options.method === 'POST') return Response.json({ name: company[0].name, installed: true, changed: true });
      assert.fail(`Unexpected request: ${url}`);
    },
  };
  runInNewContext(readFileSync(new URL('../image/rebrand/overlay/wp-skills.js', import.meta.url), 'utf8'), context);
  const host = new Element('main'), dispose = render(host, { locale: 'zh-CN' });
  await new Promise(resolve => setTimeout(resolve, 0));
  const card = find(host, 'wp-skills-section')[1] && find(find(host, 'wp-skills-section')[1], 'wp-skill-card')[0];
  return { host, dispose, card, batches, installed, response };
}

async function waitForBatch(batch) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (batch.length === 2) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail('load batch was not started');
}

function settleBatch(batch, view, personal, error) {
  batch.forEach(request => error ? request.reject(new Error('旧请求失败')) : request.resolve(view.response(request.url, personal)));
}

test('company install changes the card immediately and same-name personal skills suppress install', async () => {
  const company = [{ name: 'meeting-notes', displayName: '会议整理', description: '整理会议', author: '作者', installs: 0 }];
  const view = await companyView('zh-CN', [], company);
  try {
    const install = find(view.card, 'wp-skill-action')[0];
    install.click();
    assert.equal(install.textContent, '正在处理…');
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(find(view.card, 'wp-skill-action').length, 0);
    assert.equal(find(view.card, 'wp-skill-badge')[0].textContent, '已安装');
  } finally { view.dispose(); }

  const conflict = await companyView('en-US', [{ name: 'meeting-notes', shared: false, preinstalled: false, description: 'Mine' }], company);
  try {
    assert.equal(find(conflict.card, 'wp-skill-action').length, 0);
    assert.match(find(conflict.card, 'wp-skills-error')[0].textContent, /personal skill/);
  } finally { conflict.dispose(); }
});

test('successful card actions refresh the whole market and uninstall removes the company badge', async () => {
  const company = [{ name: 'meeting-notes', displayName: '会议整理', description: '整理会议', author: '作者', installs: 0 }];
  const installed = await companyView('zh-CN', [{ name: 'meeting-notes', id: 'meeting-notes', shared: true, preinstalled: false, description: 'Mine' }], company);
  try {
    const mine = find(installed.host, 'wp-skills-section')[2];
    const remove = find(mine, 'wp-skill-delete')[0];
    remove.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(find(installed.host, 'wp-skills-section')[1] && find(find(installed.host, 'wp-skills-section')[1], 'wp-skill-badge')[0].textContent, '公司技能');
    assert.ok(installed.refreshes() >= 4, `expected initial and post-action table loads, got ${installed.refreshes()}`);
  } finally { installed.dispose(); }
});

test('a late older load cannot replace the newer market result', async () => {
  const view = await concurrentCompanyView();
  try {
    find(view.card, 'wp-skill-action')[0].click();
    await waitForBatch(view.batches.old);
    find(view.host, 'wp-skills-retry')[0].click();
    await waitForBatch(view.batches.latest);
    settleBatch(view.batches.latest, view, view.installed);
    await new Promise(resolve => setImmediate(resolve));
    const current = () => find(find(view.host, 'wp-skills-section')[1], 'wp-skill-card')[0];
    assert.equal(find(current(), 'wp-skill-badge')[0].textContent, '已安装');
    settleBatch(view.batches.old, view, []);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(find(current(), 'wp-skill-badge')[0].textContent, '已安装');
    assert.equal(find(current(), 'wp-skill-action').length, 0);
  } finally { view.dispose(); }
});

test('a late older load failure does not show an error or replace the newer result', async () => {
  const view = await concurrentCompanyView();
  try {
    find(view.card, 'wp-skill-action')[0].click();
    await waitForBatch(view.batches.old);
    find(view.host, 'wp-skills-retry')[0].click();
    await waitForBatch(view.batches.latest);
    settleBatch(view.batches.latest, view, view.installed);
    await new Promise(resolve => setImmediate(resolve));
    settleBatch(view.batches.old, view, [], true);
    await new Promise(resolve => setImmediate(resolve));
    const current = () => find(find(view.host, 'wp-skills-section')[1], 'wp-skill-card')[0];
    assert.equal(find(current(), 'wp-skill-badge')[0].textContent, '已安装');
    assert.equal(find(view.host, 'wp-skills-status')[0].textContent, '');
  } finally { view.dispose(); }
});

test('deleting a same-name personal skill removes the company conflict after refresh', async () => {
  const company = [{ name: 'meeting-notes', displayName: '会议整理', description: '整理会议', author: '作者', installs: 0 }];
  const conflict = await companyView('zh-CN', [{ name: 'meeting-notes', id: 'meeting-notes', shared: false, preinstalled: false, description: 'Mine' }], company);
  try {
    const mine = find(conflict.host, 'wp-skills-section')[2];
    find(mine, 'wp-skill-delete')[0].click();
    await new Promise(resolve => setTimeout(resolve, 0));
    const companyCard = find(conflict.host, 'wp-skills-section')[1];
    assert.equal(find(companyCard, 'wp-skills-error').length, 0);
    assert.equal(find(companyCard, 'wp-skill-action').length, 1);
  } finally { conflict.dispose(); }
});

test('a failed card action shows its error and the next attempt clears it', async () => {
  const company = [{ name: 'meeting-notes', displayName: '会议整理', description: '整理会议', author: '作者', installs: 0 }];
  const view = await companyView('zh-CN', [], company, (attempt, current, setPersonal) => {
    if (attempt === 1) return Response.json({ message: '安装失败', error: 'exists' }, { status: 409 });
    setPersonal([{ name: 'meeting-notes', id: 'meeting-notes', shared: true, preinstalled: false, description: 'Mine' }]);
    return Response.json({ name: 'meeting-notes', installed: true, changed: true });
  });
  try {
    let card = view.card, install = find(card, 'wp-skill-action')[0];
    install.click(); await new Promise(resolve => setTimeout(resolve, 0));
    assert.match(find(card, 'wp-skills-error')[0].textContent, /安装失败/);
    install = find(card, 'wp-skill-action')[0]; install.click();
    assert.equal(find(card, 'wp-skills-error').length, 0);
  } finally { view.dispose(); }
});

class FormDataMock {
  constructor(form) {
    this.values = {};
    for (const field of findTag(form, 'input')) if (field.name) this.values[field.name] = field.value;
  }
  get(name) { return this.values[name]; }
}

async function submissionView({ locale = 'zh-CN', mine = [], postResult, postStatus = 200, company = [], pending = [], reviewed = [], dau }) {
  let render, requestBody;
  const requests = [];
  const personal = [{ name: 'meeting-notes', id: 'meeting-notes', shared: false, preinstalled: false, description: '整理会议' }];
  const market = { submissionsEnabled: true, company, mine, pending, reviewed, dau, isApprover: !!(pending.length || reviewed.length) };
  const context = {
    window: { wpMarket: { register(name, callback) { assert.equal(name, 'skills'); render = callback; }, tryExample() {} }, confirm: () => true },
    AbortController, FormData: FormDataMock, document: { createElement: tag => new Element(tag) },
    fetch: async (url, options) => {
      requests.push(url);
      if (url === '/_wp/market/skills' && !options?.method) return Response.json({ skills: personal });
      if (url === '/_wp/market/shared' && !options?.method) return Response.json(market);
      if (options?.method === 'POST') {
        requestBody = JSON.parse(options.body);
        return Response.json(postResult || { status: 'pending' }, { status: postStatus });
      }
      assert.fail(`Unexpected request: ${url}`);
    },
  };
  runInNewContext(readFileSync(new URL('../image/rebrand/overlay/wp-skills.js', import.meta.url), 'utf8'), context);
  const host = new Element('main'), dispose = render(host, { locale });
  await new Promise(resolve => setTimeout(resolve, 0));
  return { host, dispose, requests, body: () => requestBody };
}

test('share dialog defaults semver and sends the entered value', async () => {
  const first = await submissionView({ mine: [] });
  try {
    find(first.host, 'wp-skill-action').find(button => button.textContent === '分享给公司').click();
    let dialog = find(first.host, 'wp-skill-dialog')[0], fields = findTag(dialog, 'input'), semver = fields.find(field => field.name === 'semver');
    assert.equal(semver.value, '1.0.0'); assert.equal(semver.required, true); assert.equal(semver.pattern, '\\d+\\.\\d+\\.\\d+');
    semver.value = '1.2.4'; findTag(dialog, 'form')[0].listeners.submit[0]({ preventDefault() {} });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(first.body().semver, '1.2.4');
  } finally { first.dispose(); }

  const update = await submissionView({ mine: [{ name: 'meeting-notes', status: 'approved', semver: '1.2.3', createdAt: '2026-01-01' }] });
  try {
    find(update.host, 'wp-skill-action').find(button => button.textContent === '分享给公司').click();
    const semver = findTag(find(update.host, 'wp-skill-dialog')[0], 'input').find(field => field.name === 'semver');
    assert.equal(semver.value, '1.2.4');
  } finally { update.dispose(); }
});

test('share result explains auto publish, manual review reasons and findings', async () => {
  const approved = await submissionView({ postResult: { status: 'approved', autoPublished: true, semver: '1.2.4' } });
  try {
    find(approved.host, 'wp-skill-action').find(button => button.textContent === '分享给公司').click();
    const dialog = find(approved.host, 'wp-skill-dialog')[0]; findTag(dialog, 'form')[0].listeners.submit[0]({ preventDefault() {} });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.match(find(approved.host, 'wp-skills-status')[0].textContent, /已自动审核通过并发布 v1\.2\.4/);
  } finally { approved.dispose(); }

  for (const [locale, label] of [['zh-CN', '已自动审核通过并发布 未标注'], ['en-US', 'Auto-reviewed and published Unversioned']]) {
    const unversioned = await submissionView({ locale, postResult: { status: 'approved', autoPublished: true } });
    try {
      find(unversioned.host, 'wp-skill-action').find(button => button.textContent === (locale === 'en-US' ? 'Share with company' : '分享给公司')).click();
      const dialog = find(unversioned.host, 'wp-skill-dialog')[0]; findTag(dialog, 'form')[0].listeners.submit[0]({ preventDefault() {} });
      await new Promise(resolve => setTimeout(resolve, 0));
      assert.equal(find(unversioned.host, 'wp-skills-status')[0].textContent, label);
    } finally { unversioned.dispose(); }
  }

  const pending = await submissionView({ postResult: { status: 'pending', manualReasons: [{ file: 'SKILL.md', line: 3, label: '外部链接 example.com' }] } });
  try {
    find(pending.host, 'wp-skill-action').find(button => button.textContent === '分享给公司').click();
    const dialog = find(pending.host, 'wp-skill-dialog')[0]; findTag(dialog, 'form')[0].listeners.submit[0]({ preventDefault() {} });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.match(find(pending.host, 'wp-skills-status')[0].textContent, /SKILL\.md 第 3 行/);
  } finally { pending.dispose(); }

  const blocked = await submissionView({ postStatus: 400, postResult: { message: '检测未通过', findings: [{ file: 'SKILL.md', line: 4, rule: 'external-link', label: '外部链接' }] } });
  try {
    find(blocked.host, 'wp-skill-action').find(button => button.textContent === '分享给公司').click();
    const dialog = find(blocked.host, 'wp-skill-dialog')[0]; findTag(dialog, 'form')[0].listeners.submit[0]({ preventDefault() {} });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.match(find(blocked.host, 'wp-skills-status')[0].textContent, /SKILL\.md 第 4 行：外部链接/);
  } finally { blocked.dispose(); }
});

test('cards show versions, unversioned and superseded labels, including approver data', async () => {
  const view = await companyView('zh-CN', [], [{ name: 'meeting-notes', displayName: '会议整理', description: '整理会议', author: '作者', installs: 0, semver: '1.0.1', status: 'superseded' }]);
  try { assert.match(find(view.card, 'wp-skill-meta')[0].textContent, /v1\.0\.1/); assert.equal(find(view.card, 'wp-skill-badge')[0].textContent, '已被新版替代'); } finally { view.dispose(); }
  const old = await companyView('zh-CN', [], [{ name: 'meeting-notes', displayName: '会议整理', description: '整理会议', author: '作者', installs: 0, semver: '' }]);
  try { assert.match(find(old.card, 'wp-skill-meta')[0].textContent, /未标注/); } finally { old.dispose(); }

  const approver = await submissionView({ pending: [{ name: 'pending', displayName: '待审', description: 'd', semver: '2.0.0', version: '2.0.0', manualReasons: [{ file: 'SKILL.md', line: 8, label: '脚本变更' }] }], reviewed: [{ name: 'reviewed', displayName: '已审', description: 'd', semver: '1.0.0', status: 'approved', autoPublished: true }] });
  try {
    const sections = find(approver.host, 'wp-skills-section');
    assert.match(find(sections[3], 'wp-skill-meta')[0].textContent, /v2\.0\.0/); assert.match(find(sections[3], 'wp-skill-reason')[0].textContent, /SKILL\.md 第 8 行/);
    assert.match(find(sections[4], 'wp-skill-reason')[0].textContent, /自动发布/);
  } finally { approver.dispose(); }
});

function leaderboardSnapshot() {
  const skill = (name, n) => ({ name, displayName: name === 'meeting-notes' ? '会议整理' : name, authorName: '作者甲', prizePersonDays: n, prizeUniqueUsers: 3 });
  const week = { start: '2026-12-01', end: '2026-12-07', eligible: [skill('zero', 0), skill('fourth', 4), skill('meeting-notes', 12), skill('second', 10), skill('third', 8)],
    preinstalled: [skill('生图和改图', 100)] };
  return { version: 1, windows: { last7d: week,
    today: { start: '2026-12-07', end: '2026-12-07', eligible: [skill('today-skill', 2)], preinstalled: [] },
    last30d: { start: '2026-11-08', end: '2026-12-07', eligible: [skill('monthly-skill', 30)], preinstalled: [] } } };
}

const findClass = (node, className) => (node.className || '').split(' ').includes(className) ? [node] : node.children.flatMap(child => findClass(child, className));

test('DAU leaderboard shows podium, remaining ranks, preinstalled note and company counts without new requests or section changes', async () => {
  const view = await submissionView({ dau: leaderboardSnapshot(),
    company: [{ name: 'meeting-notes', displayName: '会议整理', author: '作者甲', installs: 50 }],
    pending: [{ name: 'pending', displayName: '待审', version: '1.0.0' }], reviewed: [{ name: 'reviewed', displayName: '已审' }] });
  try {
    assert.deepEqual(view.requests, ['/_wp/market/skills', '/_wp/market/shared']);
    const sections = find(view.host, 'wp-skills-section');
    assert.equal(sections.length, 5);
    assert.deepEqual(sections.map(section => find(section, 'wp-skills-heading')[0].textContent), ['官方', '公司技能', '我的', '待我审批', '审批记录']);
    const board = find(view.host, 'wp-skills-leaderboard')[0];
    assert.ok(board); assert.equal(find(view.host, 'wp-skills-sections')[0].children[0], board);
    const podium = findClass(board, 'wp-dau-podium-card');
    assert.equal(podium.length, 3);
    assert.deepEqual(podium.map(card => find(card, 'wp-dau-rank')[0].textContent), ['#1', '#2', '#3']);
    assert.deepEqual(podium.map(card => find(card, 'wp-dau-name')[0].textContent), ['会议整理', 'second', 'third']);
    assert.equal(find(podium[0], 'wp-dau-count')[0].textContent, '12 人次');
    assert.equal(find(podium[0], 'wp-dau-users')[0].textContent, '3 位同事');
    const rows = find(board, 'wp-dau-row');
    assert.equal(rows.length, 1); assert.equal(find(rows[0], 'wp-dau-rank')[0].textContent, '#4');
    assert.match(find(board, 'wp-dau-preinstalled')[0].textContent, /预装技能单列（不占发奖名额）：生图和改图 100 人次 \/ 3 人/);
    assert.match(find(sections[1], 'wp-skill-meta')[0].textContent, /近7天 12 人次/);
    assert.doesNotMatch(find(sections[2], 'wp-skill-meta')[0].textContent, /近7天/);
  } finally { view.dispose(); }
});

test('DAU period tabs replace content cleanly, maintain pressed states and never fetch', async () => {
  const view = await submissionView({ dau: leaderboardSnapshot() });
  try {
    const board = find(view.host, 'wp-skills-leaderboard')[0];
    const tabs = findClass(board, 'wp-dau-tab');
    for (const [period, name, count] of [['today', 'today-skill', 2], ['last30d', 'monthly-skill', 30], ['last7d', '会议整理', 12]]) {
      tabs.find(tab => tab.dataset.period === period).click();
      assert.equal(find(board, 'wp-dau-name')[0].textContent, name);
      assert.equal(find(board, 'wp-dau-count')[0].textContent, count + ' 人次');
      assert.equal(find(board, 'wp-dau-podium').length, 1);
      assert.equal(findClass(board, 'wp-dau-podium-card').length, period === 'last7d' ? 3 : 1);
      assert.equal(find(board, 'wp-dau-row').length, period === 'last7d' ? 1 : 0);
      assert.equal(find(board, 'wp-dau-preinstalled').length, period === 'last7d' ? 1 : 0);
      assert.equal(findClass(board, 'wp-dau-tab-active').length, 1);
      tabs.forEach(tab => assert.equal(tab['aria-pressed'], String(tab.dataset.period === period)));
    }
    assert.deepEqual(view.requests, ['/_wp/market/skills', '/_wp/market/shared']);
  } finally { view.dispose(); }
});

test('DAU absent or entirely inactive renders no extra DOM; empty windows keep their fallback', async () => {
  const inactive = leaderboardSnapshot();
  for (const period of Object.values(inactive.windows)) for (const skill of [...period.eligible, ...period.preinstalled]) skill.prizePersonDays = 0;
  const shape = node => ({ tag: node.tagName, className: node.className, text: node.textContent, children: node.children.map(shape) });
  let baseline;
  for (const dau of [undefined, inactive]) {
    const view = await submissionView({ dau });
    try {
      assert.equal(find(view.host, 'wp-skills-leaderboard').length, 0);
      if (!baseline) baseline = shape(view.host); else assert.deepEqual(shape(view.host), baseline);
      assert.equal(view.requests.length, 2);
    } finally { view.dispose(); }
  }
  const dau = leaderboardSnapshot(); dau.windows.today.eligible = [];
  const view = await submissionView({ dau });
  try {
    findClass(view.host, 'wp-dau-tab').find(tab => tab.dataset.period === 'today').click();
    assert.equal(find(view.host, 'wp-dau-empty')[0].textContent, '该时段暂无同事共创技能调用记录');
    assert.equal(find(view.host, 'wp-dau-podium').length, 0);
  } finally { view.dispose(); }
});

test('DAU English copy, preinstalled-only activity, missing windows and top-ten limit', async () => {
  const dau = leaderboardSnapshot();
  dau.windows.last7d.eligible = Array.from({ length: 12 }, (_, i) => ({ name: i === 11 ? 'meeting-notes' : `skill-${i}`, authorName: 'Author', prizePersonDays: i + 1, prizeUniqueUsers: 1 }));
  const view = await submissionView({ locale: 'en-US', dau, company: [{ name: 'meeting-notes', author: 'Author', installs: 0 }] });
  try {
    assert.equal(find(view.host, 'wp-dau-title')[0].textContent, 'Top Active Skills');
    assert.equal(find(view.host, 'wp-dau-row').length, 7);
    assert.match(find(find(view.host, 'wp-skills-section')[1], 'wp-skill-meta')[0].textContent, /12 active\/7d/);
  } finally { view.dispose(); }
  const preinstalled = await submissionView({ dau: { windows: { today: { eligible: [], preinstalled: dau.windows.last7d.preinstalled } } } });
  try {
    assert.equal(find(preinstalled.host, 'wp-skills-leaderboard').length, 1);
    assert.equal(find(preinstalled.host, 'wp-dau-empty').length, 1);
    findClass(preinstalled.host, 'wp-dau-tab').find(tab => tab.dataset.period === 'today').click();
    assert.equal(find(preinstalled.host, 'wp-dau-preinstalled').length, 1);
    assert.equal(findClass(preinstalled.host, 'wp-dau-podium-card').length, 0);
  } finally { preinstalled.dispose(); }
});

test('DAU ranking breaks ties by prizeUniqueUsers descending before name ascending', async () => {
  const dau = {
    version: 1,
    windows: {
      last7d: {
        start: '2026-12-01',
        end: '2026-12-07',
        eligible: [
          { name: 'alpha', displayName: 'Alpha', authorName: 'A', prizePersonDays: 10, prizeUniqueUsers: 2 },
          { name: 'zeta', displayName: 'Zeta', authorName: 'Z', prizePersonDays: 10, prizeUniqueUsers: 6 },
          { name: 'beta', displayName: 'Beta', authorName: 'B', prizePersonDays: 10, prizeUniqueUsers: 6 },
        ],
        preinstalled: [],
      },
    },
  };
  const view = await submissionView({ dau });
  try {
    const names = findClass(find(view.host, 'wp-skills-leaderboard')[0], 'wp-dau-podium-card')
      .map(card => find(card, 'wp-dau-name')[0].textContent);
    assert.deepEqual(names, ['Beta', 'Zeta', 'Alpha']);
  } finally { view.dispose(); }
});

function awardsLeaderboardSnapshot() {
  const base = leaderboardSnapshot();
  return {
    version: 1,
    generatedAt: '2026-12-14T10:00:00+08:00',
    windows: {
      ...base.windows,
      thisWeek: {
        start: '2026-12-14',
        end: '2026-12-14',
        eligible: [
          { name: 'meeting-notes', displayName: '会议整理', authorName: '作者甲', prizePersonDays: 15, prizeUniqueUsers: 8 },
          { name: 'dept-skill', displayName: '部门工具', authorName: '作者乙', prizePersonDays: 12, prizeUniqueUsers: 6, awardReason: 'department', awardReasonLabel: '指定部门不参奖' },
        ],
        preinstalled: base.windows.last7d.preinstalled,
      },
      lastWeek: {
        start: '2026-12-07',
        end: '2026-12-13',
        eligible: [
          { name: 'meeting-notes', displayName: '会议整理', authorName: '作者甲', prizePersonDays: 25, prizeUniqueUsers: 19 },
        ],
        preinstalled: [],
      },
    },
    awards: {
      period: { start: '2026-12-07', end: '2026-12-13', label: '2026-12-07 ~ 2026-12-13' },
      status: 'preview',
      minUniqueUsers: 3,
      rules: ['1) 按有效日活人次排序', '2) 需满 3 位同事使用'],
      winners: [
        { rank: 1, name: 'meeting-notes', displayName: '会议整理', authorName: '作者甲', prizePersonDays: 25, prizeUniqueUsers: 19, installs: 50 },
        { rank: 2, name: 'second', displayName: '技能二', authorName: '作者乙', prizePersonDays: 14, prizeUniqueUsers: 6, installs: 18 },
      ],
      runnerUps: [
        { rank: 4, name: 'runner', displayName: '候补技能', authorName: '作者丙', prizePersonDays: 8, prizeUniqueUsers: 4 },
      ],
      excluded: [
        { overallRank: 2, name: 'dept-skill', displayName: '部门工具', authorName: '作者乙', prizePersonDays: 18, prizeUniqueUsers: 9, reason: 'department', reasonLabel: '指定部门不参奖' },
        { overallRank: null, name: 'image', displayName: '生图和改图', authorName: '', prizePersonDays: 100, prizeUniqueUsers: 20, reason: 'preinstalled', reasonLabel: '' },
      ],
      history: [],
    },
  };
}

test('DAU leaderboard upgrades seamlessly to dual view when dau.awards is present and supports switching', async () => {
  const view = await submissionView({ dau: awardsLeaderboardSnapshot(), company: [{ name: 'meeting-notes', displayName: '会议整理', author: '作者甲', installs: 50 }] });
  try {
    const board = find(view.host, 'wp-skills-leaderboard')[0];
    assert.ok(board);
    // Default view is Last Week Awards.
    assert.equal(find(board, 'wp-dau-title')[0].textContent, '技能上架限时有奖 · 上周奖金榜');
    assert.equal(findClass(board, 'wp-awards-status')[0].textContent, '待确认公示');
    const podium = findClass(board, 'wp-dau-podium-card');
    assert.equal(podium.length, 3);
    assert.equal(find(podium[0], 'wp-dau-name')[0].textContent, '会议整理');
    assert.equal(find(podium[0], 'wp-dau-users')[0].textContent, '19 位同事使用 · 不含作者');
    assert.equal(find(podium[1], 'wp-dau-users')[0].textContent, '6 位同事使用 · 不含作者');
    assert.doesNotMatch(find(podium[0], 'wp-dau-users')[0].textContent, /人已安装/);
    assert.doesNotMatch(find(podium[1], 'wp-dau-users')[0].textContent, /人已安装/);
    assert.equal(find(podium[2], 'wp-dau-name')[0].textContent, '第 3 名空缺');
    // Rules card renders directly below podium, not hidden inside <details>.
    const body = find(board, 'wp-dau-body')[0];
    assert.equal(body.children[0].className, 'wp-dau-podium');
    assert.equal(body.children[1].className, 'wp-awards-rules-card');
    assert.equal(find(body.children[1], 'wp-awards-rules-title')[0].textContent, '评奖规则');
    assert.equal(findTag(body.children[1], 'li').length, 2);
    assert.equal(findClass(board, 'wp-awards-runners').length, 1);
    assert.equal(findClass(board, 'wp-awards-excluded').length, 1);
    const badges = find(board, 'wp-awards-badge').map(node => node.textContent);
    assert.deepEqual(badges, ['指定部门不参奖', '系统预装']);
    const details = findTag(board, 'details');
    assert.equal(details.length, 1);
    assert.match(find(details[0], 'wp-dau-sub')[0].textContent, /首期核算/);
    assert.equal(find(board, 'wp-dau-tabs')[0].hidden, true);

    // Switch to Top Active Skills view: defaults to thisWeek, shows reason tags and collapsed rules entry.
    const viewTabs = findClass(board, 'wp-dau-view-tab');
    viewTabs.find(tab => tab.dataset.view === 'dau').click();
    assert.equal(find(board, 'wp-dau-title')[0].textContent, '热门技能日活榜');
    assert.equal(find(board, 'wp-dau-tabs')[0].hidden, false);
    const periodTabs = findClass(board, 'wp-dau-tab');
    assert.deepEqual(periodTabs.map(tab => tab.dataset.period), ['thisWeek', 'lastWeek', 'today', 'last30d']);
    assert.equal(periodTabs[0]['aria-pressed'], 'true');
    assert.deepEqual(find(board, 'wp-dau-reason-tag').map(node => node.textContent), ['指定部门不参奖']);
    const dauDetails = findTag(board, 'details');
    assert.equal(dauDetails.length, 1);
    assert.equal(findTag(dauDetails[0], 'summary')[0].textContent, '查看评奖规则');
    assert.equal(findTag(dauDetails[0], 'li').length, 2);

    // Switch to lastWeek tab without extra network requests.
    periodTabs.find(tab => tab.dataset.period === 'lastWeek').click();
    assert.equal(find(board, 'wp-dau-count')[0].textContent, '25 人次');
    assert.deepEqual(view.requests, ['/_wp/market/skills', '/_wp/market/shared']);
  } finally { view.dispose(); }
});

test('DAU dual view folds excluded skills beyond five and supports English copy', async () => {
  const dau = awardsLeaderboardSnapshot();
  dau.awards.status = 'confirmed';
  dau.awards.history = [{ start: '2026-11-30', end: '2026-12-06', label: '2026-11-30 ~ 2026-12-06', winners: [{ rank: 1, name: 'prev', displayName: 'Prev', authorName: 'A', prizePersonDays: 10, prizeUniqueUsers: 4 }] }];
  dau.awards.excluded = Array.from({ length: 8 }, (_, i) => ({
    overallRank: i === 0 ? null : i + 2,
    name: `excl-${i + 1}`,
    displayName: `Excluded ${i + 1}`,
    authorName: `Author ${i + 1}`,
    prizePersonDays: 20 - i,
    prizeUniqueUsers: i < 5 ? 5 : 2,
    reason: i === 0 ? 'preinstalled' : i < 5 ? 'department' : 'below_min_users',
    reasonLabel: '',
  }));
  delete dau.windows.last7d;

  const zh = await submissionView({ locale: 'zh-CN', dau, company: [{ name: 'meeting-notes', displayName: '会议整理', author: 'A', installs: 10 }] });
  try {
    const exclSec = findClass(zh.host, 'wp-awards-excluded')[0];
    const primaryList = exclSec.children.find(n => n.className === 'wp-dau-list');
    assert.equal(primaryList.children.length, 5);
    const more = findClass(exclSec, 'wp-awards-excluded-more')[0];
    assert.ok(more);
    assert.equal(findTag(more, 'summary')[0].textContent, '展开其余 3 项不参奖记录');
    assert.equal(findClass(more, 'wp-awards-excluded-row').length, 3);
  } finally { zh.dispose(); }

  const view = await submissionView({ locale: 'en-US', dau, company: [{ name: 'meeting-notes', displayName: 'Meeting Notes', author: 'A', installs: 10 }] });
  try {
    const board = find(view.host, 'wp-skills-leaderboard')[0];
    assert.equal(find(board, 'wp-dau-title')[0].textContent, 'Skill Launch Awards · Last Week');
    assert.equal(findClass(board, 'wp-awards-status')[0].textContent, 'Confirmed');
    const enPodium = findClass(board, 'wp-dau-podium-card');
    assert.equal(find(enPodium[0], 'wp-dau-users')[0].textContent, '19 colleagues used · excl. author');
    assert.equal(find(enPodium[1], 'wp-dau-users')[0].textContent, '6 colleagues used · excl. author');
    assert.doesNotMatch(find(enPodium[0], 'wp-dau-users')[0].textContent, /installs/i);
    assert.doesNotMatch(find(enPodium[1], 'wp-dau-users')[0].textContent, /installs/i);
    assert.equal(find(board, 'wp-awards-rules-title')[0].textContent, 'Award rules');
    const more = findClass(board, 'wp-awards-excluded-more')[0];
    assert.equal(findTag(more, 'summary')[0].textContent, 'Show 3 more excluded skills');
    findClass(board, 'wp-dau-view-tab').find(tab => tab.dataset.view === 'dau').click();
    assert.equal(findTag(board, 'summary')[0].textContent, 'View award rules');
    assert.match(find(find(view.host, 'wp-skills-section')[1], 'wp-skill-meta')[0].textContent, /15 active\/wk/);
  } finally { view.dispose(); }
});
