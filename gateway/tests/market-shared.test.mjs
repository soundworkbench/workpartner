import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Readable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { buildDauLeaderboardCard, marketNotifications } from '../market-notifications.mjs';
import { createSharedSkillStore, createSharedSkillsHandler, inspectSkill } from '../market-shared.mjs';
const alice = { slug: 'alice', unionId: 'author-a', name: '作者甲', backend: 'aionui' };
const bob = { slug: 'bob', unionId: 'reader-b', name: '读者乙', backend: 'aionui' };
const it = { slug: 'it', unionId: 'reviewer-c', name: 'IT', backend: 'aionui' };
const tang = { slug: 'tang', unionId: 'u-tang', name: '唐志雄', backend: 'aionui' };
const meta = { displayName: '会议整理', description: '整理会议里的行动项', example: '请整理这次会议的行动项' };
async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail('condition was not reached');
}
function fixture(t, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-market-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'builtin')); fs.mkdirSync(path.join(root, 'uploads'));
  fs.writeFileSync(path.join(root, 'translations.json'), '{}');
  const options = { stateDir: path.join(root, 'state'), sharedDir: path.join(root, 'shared'), approvers: [it.unionId], protectedNames: ['share-skill'],
    autoPublish: true, modelReview: async () => ({ verdict: 'pass', reasons: [] }), ...extra };
  const store = createSharedSkillStore(options);
  const execute = async (user, action, data = {}) => {
    const result = spawnSync('python3', [new URL('./market-worker.py', import.meta.url).pathname, root, user.slug, action, JSON.stringify(data)], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout);
  };
  async function local(user = alice, description = '整理会议方法', attachment) {
    const source = path.join(root, 'uploads', 'SKILL.md');
    fs.writeFileSync(source, `---\nname: meeting-notes\ndescription: ${description}\n---\n\n${description}\n`);
    const installed = await execute(user, 'install', { source, overwrite: true }); assert.ok(!installed.error, JSON.stringify(installed));
    if (attachment) { fs.mkdirSync(path.join(root, user.slug, '.claude/skills/meeting-notes/scripts')); fs.writeFileSync(path.join(root, user.slug, '.claude/skills/meeting-notes/scripts/check.py'), attachment); }
    return execute(user, 'export', { name: 'meeting-notes' });
  }
  return { root, store, execute, local, options };
}

test('real worker lifecycle: private draft, review, both engine paths, approved update, withdrawal and idempotent installs', async t => {
  const f = fixture(t);
  const first = await f.store.submit(alice, await f.local(), meta);
  assert.equal(first.status, 'pending'); assert.equal(f.store.list(bob).company.length, 0);
  assert.equal(fs.existsSync(path.join(f.root, 'shared/live/meeting-notes')), false);
  await assert.rejects(f.store.review(bob, first.name, first.version, 'approve'), /审批人/);
  const duplicate = await f.store.submit(alice, await f.execute(alice, 'export', { name: first.name }), meta);
  assert.equal(duplicate.version, first.version);
  await f.store.review(it, first.name, first.version, 'approve');
  const installs = await Promise.all([f.store.install(bob, first.name, f.execute), f.store.install(bob, first.name, f.execute)]);
  assert.deepEqual(installs.map(result => ({ installed: result.installed, changed: result.changed })), [{ installed: true, changed: true }, { installed: true, changed: false }]);
  assert.equal(f.store.list(bob).company[0].installs, 1);
  const files = ['.claude/skills', '.codex/skills'].map(directory => path.join(f.root, 'bob', directory, first.name, 'SKILL.md'));
  for (const file of files) assert.match(fs.readFileSync(file, 'utf8'), /整理会议方法/);
  assert.equal((await f.execute(bob, 'list')).skills[0].shared, true);
  const next = await f.store.submit(alice, await f.local(alice, '新版方法'), { ...meta, description: '新版' });
  for (const file of files) assert.match(fs.readFileSync(file, 'utf8'), /整理会议方法/);
  await f.store.review(it, next.name, next.version, 'approve');
  for (const file of files) assert.match(fs.readFileSync(file, 'utf8'), /新版方法/);
  await assert.rejects(f.store.withdraw(bob, first.name), /作者或审批人/);
  assert.equal((await f.store.uninstall(bob, first.name, f.execute)).installed, false);
  assert.equal(f.store.list(bob).company[0].installs, 0);
  await f.store.install(bob, first.name, f.execute);
  assert.equal(f.store.list(bob).company[0].installs, 1);
  await f.store.withdraw(alice, first.name);
  for (const file of files) assert.equal(fs.existsSync(file), false);
  const withdrawn = (await f.execute(bob, 'list')).skills[0];
  assert.equal(withdrawn.name, first.name);
  assert.equal(withdrawn.shared, true);
  assert.equal(withdrawn.withdrawn, true);
  await assert.rejects(f.store.review(it, first.name, first.version, 'approve'), error => error.status === 409 && /已下架/.test(error.message));
  await f.store.uninstall(bob, first.name, f.execute);
  assert.equal((await f.execute(bob, 'list')).skills.length, 0);
  await f.local(bob);
  assert.equal((await f.execute(bob, 'list')).skills[0].shared, false);
  assert.equal(fs.lstatSync(path.join(f.root, 'bob/.claude/skills')).isDirectory(), true);
  assert.equal(f.store.list(bob).company.length, 0);
});

test('slow container work and notifications do not hold the catalog queue', async t => {
  const carol = { slug: 'carol', name: '读者丙', backend: 'aionui' };
  const f = fixture(t);
  const first = await f.store.submit(alice, await f.local(), meta);
  await f.store.review(it, first.name, first.version, 'approve');
  const slow = async () => { await new Promise(resolve => setTimeout(resolve, 2000)); return { changed: true }; };
  const waiting = f.store.install(bob, first.name, slow);
  await new Promise(resolve => setImmediate(resolve));
  const started = Date.now();
  const listed = f.store.list(carol);
  const submitted = await f.store.submit(carol, { ...await f.local(alice), name: 'queue-check' }, { ...meta, displayName: '队列检查' });
  assert.ok(listed && submitted.status === 'pending');
  assert.ok(Date.now() - started < 500, `catalog operation waited ${Date.now() - started}ms`);
  await waiting;

  let notifyStarted;
  const notified = fixture(t, { notifyAuthor: async () => {
    notifyStarted = Date.now(); await new Promise(resolve => setTimeout(resolve, 2000));
  } });
  const notifyBundle = await notified.local();
  const draft = await notified.store.submit(alice, notifyBundle, meta);
  const review = notified.store.review(it, draft.name, draft.version, 'approve');
  await new Promise(resolve => setImmediate(resolve));
  const duringNotify = Date.now(); notified.store.list(bob);
  await notified.store.submit(bob, { ...notifyBundle, name: 'notify-queue-check' }, { ...meta, displayName: '通知队列检查' });
  assert.ok(Date.now() - duringNotify < 500);
  await review;
  assert.ok(notifyStarted);
});

test('an install that races withdrawal returns 404 and other users are not blocked by slow execution', async t => {
  const carol = { slug: 'carol', unionId: 'reader-d', name: '读者丙', backend: 'aionui' };
  const f = fixture(t);
  const first = await f.store.submit(alice, await f.local(), meta);
  await f.store.review(it, first.name, first.version, 'approve');
  let begin, finish;
  const started = new Promise(resolve => { begin = resolve; });
  const waiting = new Promise(resolve => { finish = resolve; });
  const raced = f.store.install(bob, first.name, async () => {
    begin(); await waiting; return { error: 'not_found', message: '这个技能已经下架，请刷新市场。' };
  });
  await started;
  await f.store.withdraw(alice, first.name);
  finish();
  await assert.rejects(raced, error => error.status === 404 && error.message === '这个技能已经下架。');

  const second = await f.store.submit(alice, { ...await f.local(), name: 'slow-install' }, { ...meta, displayName: '慢安装' });
  await f.store.review(it, second.name, second.version, 'approve');
  let slowBegin, slowFinish;
  const slowStarted = new Promise(resolve => { slowBegin = resolve; });
  const slowWaiting = new Promise(resolve => { slowFinish = resolve; });
  const slow = f.store.install(bob, second.name, async () => { slowBegin(); await slowWaiting; return { changed: true }; });
  await slowStarted;
  const startedAt = Date.now();
  await f.store.install(carol, second.name, async () => ({ changed: true }));
  assert.ok(Date.now() - startedAt < 500, 'another user install waited for slow execution');
  slowFinish(); await slow;
});

test('an execute failure clears the user queue and uninstall keeps installed counts accurate', async t => {
  const f = fixture(t);
  const first = await f.store.submit(alice, await f.local(), meta);
  await f.store.review(it, first.name, first.version, 'approve');
  await assert.rejects(f.store.install(bob, first.name, async () => { throw new Error('worker failed'); }), /worker failed/);
  const installed = await f.store.install(bob, first.name, async () => ({ changed: true }));
  assert.equal(installed.installed, true); assert.equal(f.store.list(bob).company[0].installs, 1);
  const noOp = await f.store.uninstall(bob, first.name, async () => ({ shared: false }));
  assert.equal(noOp.installed, false); assert.equal(f.store.list(bob).company[0].installs, 1);
  const removed = await f.store.uninstall(bob, first.name, async () => ({ shared: true }));
  assert.equal(removed.installed, false); assert.equal(f.store.list(bob).company[0].installs, 0);
});

test('old review and author notification results cannot overwrite a newer notification batch', async t => {
  const reviewGates = [];
  const f = fixture(t, { notify: async payload => {
    let resolve, reject; const done = new Promise((r, j) => { resolve = r; reject = j; }); reviewGates.push({ payload, resolve, reject }); await done;
  } });
  const submitting = f.store.submit(alice, await f.local(), meta);
  await waitFor(() => reviewGates.length === 1);
  const state = () => JSON.parse(fs.readFileSync(path.join(f.root, 'state/catalog.json')));
  const version = Object.keys(state().skills['meeting-notes'].versions)[0];
  const writeFile = fs.writeFileSync;
  let failSave = true;
  t.mock.method(fs, 'writeFileSync', (...args) => {
    if (failSave) { failSave = false; throw new Error('simulated save failure'); }
    return writeFile(...args);
  });
  await assert.rejects(f.store.withdraw(alice, 'meeting-notes'), /simulated save failure/);
  const resending = f.store.review(it, 'meeting-notes', version, 'resend');
  await waitFor(() => reviewGates.length === 2);
  reviewGates[1].resolve();
  const second = await resending;
  assert.equal(second.reviewNotice, 'sent'); assert.equal('reviewNoticeId' in second, false);
  reviewGates[0].reject(new Error('old notification failed'));
  const first = await submitting;
  assert.equal(first.reviewNotice, 'sent'); assert.equal('reviewNoticeId' in first, false);
  assert.equal(state().skills['meeting-notes'].versions[version].reviewNotice, 'sent');

  const authorGates = [];
  const authored = fixture(t, { notifyAuthor: async payload => {
    let resolve, reject; const done = new Promise((r, j) => { resolve = r; reject = j; }); authorGates.push({ payload, resolve, reject }); await done;
  } });
  const draft = await authored.store.submit(alice, await authored.local(), meta);
  const approving = authored.store.review(it, draft.name, draft.version, 'approve');
  await waitFor(() => authorGates.length === 1);
  const notifyingAgain = authored.store.review(it, draft.name, draft.version, 'notify-author');
  await waitFor(() => authorGates.length === 2);
  authorGates[1].resolve();
  const authorResult = await notifyingAgain;
  assert.equal(authorResult.authorNotice, 'sent'); assert.equal('authorNoticeId' in authorResult, false);
  authorGates[0].reject(new Error('old author notification failed'));
  const approvalResult = await approving;
  assert.equal(approvalResult.authorNotice, 'sent'); assert.equal('authorNoticeId' in approvalResult, false);
  assert.equal(authored.store.list(alice).mine.find(row => row.version === draft.version).authorNotice, 'sent');
});

test('a personal same-name conflict returns 409 and logs only the user slug', async t => {
  const f = fixture(t);
  const first = await f.store.submit(alice, await f.local(), meta);
  await f.store.review(it, first.name, first.version, 'approve');
  await f.local(bob);
  const handler = createSharedSkillsHandler({ store: f.store, execute: f.execute, origin: 'https://partner.example',
    authenticate: () => bob, tokenAuthenticate: () => null });
  const logs = []; t.mock.method(console, 'warn', line => logs.push(line));
  const req = Readable.from([Buffer.from(JSON.stringify({ action: 'install', name: first.name }))]);
  req.method = 'POST'; req.headers = { origin: 'https://partner.example', 'content-type': 'application/json' };
  const response = { status: 0, body: null, writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
  await handler(req, response, new URL('https://partner.example/_wp/market/shared'));
  assert.equal(response.status, 409); assert.match(response.body.message, /同名/);
  assert.equal(logs.length, 1); const entry = JSON.parse(logs[0]);
  assert.equal(entry.event, 'market_shared_error'); assert.equal(entry.action, 'install'); assert.equal(entry.user, 'bob');
  assert.equal(entry.status, 409); assert.doesNotMatch(logs[0], /reader-b|author-a|unionId/);
});

test('each version is approved separately; rejection reasons, ownership and notification failures survive restart', async t => {
  let f, notices = 0;
  f = fixture(t, { notifyAuthor: async row => {
    notices++;
    const saved = JSON.parse(fs.readFileSync(path.join(f.root, 'state/catalog.json')));
    assert.equal(saved.skills[row.name].versions[row.version].status, row.status);
    throw new Error('Notification transport failed');
  } });
  const bundle = await f.local();
  const first = await f.store.submit(alice, bundle, meta);
  await assert.rejects(f.store.submit(bob, bundle, meta), /其他作者/);
  await assert.rejects(f.store.review(it, first.name, first.version, 'reject'), /原因/);
  const rejected = await f.store.review(it, first.name, first.version, 'reject', '请补充适用范围');
  assert.equal(rejected.authorNotice, 'failed'); assert.equal(notices, 1);
  const restarted = createSharedSkillStore(f.options);
  assert.equal(restarted.list(alice).mine[0].reason, '请补充适用范围');
  assert.equal(restarted.list(it).reviewed[0].authorNotice, 'failed');
  await assert.rejects(restarted.review(it, first.name, first.version, 'approve'), error => error.status === 409 && /未通过/.test(error.message));
  assert.equal(restarted.list(bob).company.length, 0);
});

test('failed cards can be resent; scripts and private-path warnings reach reviewers and all files can be inspected', async t => {
  let send = 0;
  const f = fixture(t, { notify: async row => { send++; assert.equal(row.scripts, 1); if (send === 1) throw new Error('offline'); } });
  const first = await f.store.submit(alice, await f.local(alice, '在 /home/example 中处理', 'print("local")'), meta);
  assert.equal(first.reviewNotice, 'failed'); assert.equal(first.warnings.length, 1);
  assert.match(f.store.source(it, first.name, first.version), /scripts\/check.py/);
  assert.throws(() => f.store.source(bob, first.name, first.version), /审批人/);
  const resent = await f.store.review(it, first.name, first.version, 'resend');
  assert.equal(resent.reviewNotice, 'sent'); assert.equal(send, 2);
});

test('closed submissions, protected names, secrets, personal details and unsafe exports are blocked before publication', async t => {
  const f = fixture(t), bundle = await f.local();
  await assert.rejects(f.store.submit(alice, bundle, { ...meta, description: 'sk-' + 'x'.repeat(25) }), /疑似/);
  const closed = createSharedSkillStore({ ...f.options, approvers: [] });
  await assert.rejects(closed.submit(alice, bundle, meta), /尚未开放/);
  for (const bad of ['sk-' + 'x'.repeat(25), 'ghp_' + 'a'.repeat(36), 'Bearer ' + 'a'.repeat(24), 'password: secret-value', '138' + '12345678', '123456' + '200001011234']) {
    assert.throws(() => inspectSkill({ ...bundle, files: [{ path: 'SKILL.md', content: Buffer.from(bad).toString('base64') }] }), /疑似/);
  }
  for (const invalid of ['../bad', '/absolute', 'a\\b', 'a//b', 'a/./b', 'a:b']) {
    assert.throws(() => inspectSkill({ ...bundle, files: [{ path: invalid, content: '' }] }), /文件路径/);
  }
  assert.throws(() => inspectSkill(bundle, [bundle.name]), /预装/);
  assert.throws(() => inspectSkill(bundle, [], ['Official'], 'Official example'), /官方/);
  assert.equal(fs.existsSync(path.join(f.root, 'state/catalog.json')), false);
});

test('hexadecimal digests do not trigger embedded phone or ID digit sequences', () => {
  const bundle = content => ({ name: 'market-scan', description: '扫描测试', files: [{ path: 'SKILL.md', content: Buffer.from(content).toString('base64') }] });
  const phoneDigest = 'a13812345678b' + 'c'.repeat(51);
  const idDigest = 'd123456789012345678e' + 'f'.repeat(44);
  assert.match(phoneDigest, /^[0-9a-f]{64}$/);
  assert.match(idDigest, /^[0-9a-f]{64}$/);
  assert.doesNotThrow(() => inspectSkill(bundle(phoneDigest)));
  assert.doesNotThrow(() => inspectSkill(bundle(idDigest)));

  for (const phone of [' 13812345678 ', '中文13812345678中文', '"13812345678"', ':13812345678:']) {
    assert.throws(() => inspectSkill(bundle(phone)), /疑似/);
  }
  assert.throws(() => inspectSkill(bundle('身份证：11010519491231002X。')), /疑似/);
});

test('large base64 files are validated without regex backtracking and malformed base64 is still rejected', () => {
  const bundle = files => ({ name: 'market-large', description: '大文件测试', files: [{ path: 'SKILL.md', content: Buffer.from('# ok').toString('base64') }, ...files] });
  const large = Buffer.alloc(6 * 1024 * 1024, 0xa7).toString('base64');
  assert.doesNotThrow(() => inspectSkill(bundle([{ path: 'assets/big.bin', content: large }])));
  for (const content of ['', 'QQ==', 'QUI=', 'QUJD']) assert.doesNotThrow(() => inspectSkill(bundle([{ path: 'a.bin', content }])));
  for (const content of ['Q===', 'QQ=', 'QQ==QQ==', 'Q@==', 'QUJD\n', 'QUJ']) {
    assert.throws(() => inspectSkill(bundle([{ path: 'a.bin', content }])), /无法读取/);
  }
});

test('HTTP: cookie CSRF and signed container identity use one submission and approval service', async t => {
  const f = fixture(t); await f.local();
  const handler = createSharedSkillsHandler({ store: f.store, execute: f.execute, origin: 'https://partner.example',
    authenticate: req => req.headers.cookie === 'alice' ? alice : req.headers.cookie === 'it' ? it : null,
    tokenAuthenticate: req => req.headers.authorization === 'Bearer test-identity' ? alice : null });
  const server = http.createServer(async (req, res) => { if (!await handler(req, res, new URL(req.url, 'http://local'))) { res.writeHead(404); res.end(); } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  async function request(headers, body) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/_wp/market/shared`, { method: body ? 'POST' : 'GET', headers, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  }
  const submit = { ...meta, action: 'submit', name: 'meeting-notes' };
  assert.equal((await request({}, submit)).status, 401);
  assert.equal((await request({ cookie: 'alice', 'content-type': 'application/json', origin: 'https://foreign.example' }, submit)).status, 403);
  const added = await request({ authorization: 'Bearer test-identity', 'content-type': 'application/json' }, submit);
  assert.equal(added.status, 200); assert.equal(added.body.status, 'pending');
  assert.equal((await request({ cookie: 'alice', origin: 'https://partner.example', 'content-type': 'application/json' }, { action: 'approve', name: 'meeting-notes', version: added.body.version })).status, 403);
  const reviewed = await request({ cookie: 'it', origin: 'https://partner.example', 'content-type': 'application/json' }, { action: 'approve', name: 'meeting-notes', version: added.body.version });
  assert.equal(reviewed.status, 200); assert.equal(reviewed.body.status, 'approved');
  assert.equal((await request({ cookie: 'alice' })).body.company.length, 1);
  const reviewHeaders = { cookie: 'it', origin: 'https://partner.example', 'content-type': 'application/json' };
  const approval = { action: 'approve', name: 'meeting-notes', version: added.body.version };
  const repeated = await request(reviewHeaders, approval);
  assert.equal(repeated.status, 409); assert.match(repeated.body.message, /已通过/);
  await f.store.withdraw(alice, 'meeting-notes');
  const stale = await request(reviewHeaders, approval);
  assert.equal(stale.status, 409); assert.match(stale.body.message, /已下架/);
  assert.equal(f.store.list(bob).company.length, 0);
});


test('bot cards address configured reviewers and result notices address only the author', async t => {
  const f = fixture(t), sent = [];
  const secret = path.join(f.root, 'app-secret'); fs.writeFileSync(secret, 'fixture-only');
  const notifier = marketNotifications({ identity: { appId: 'fixture-app', appSecretFile: secret }, server: { publicOrigin: 'https://partner.example' } }, async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.includes('/auth/')) return { ok: true, json: async () => ({ code: 0, tenant_access_token: 'fixture-token' }) };
    sent.push(body); return { ok: true, json: async () => ({ code: 0 }) };
  });
  const notice = { name: 'meeting-notes', version: 'version-1', displayName: meta.displayName, description: meta.description, example: meta.example, author: '作者甲', scripts: 2, warnings: ['请检查内部地址'] };
  await notifier.notify({ ...notice, approvers: [it.unionId] });
  const card = JSON.parse(sent[0].content);
  assert.equal(sent[0].receive_id, it.unionId);
  assert.deepEqual(card.elements.at(-1).actions.map(action => action.text.content), ['查看并批准', '拒绝']);
  assert.ok(card.elements.at(-1).actions.every(action => action.url.startsWith('https://partner.example/')));
  await notifier.notifyAuthor({ ...notice, unionId: alice.unionId, status: 'rejected', reason: '需要更清楚的说明' });
  assert.equal(sent[1].receive_id, alice.unionId); assert.match(JSON.parse(sent[1].content).text, /需要更清楚的说明/);
});

test('automatic publication cards notify reviewers with a bounded file list and withdrawal link', async t => {
  const f = fixture(t), sent = [];
  const secret = path.join(f.root, 'auto-app-secret'); fs.writeFileSync(secret, 'fixture-only');
  const notifier = marketNotifications({ identity: { appId: 'fixture-app', appSecretFile: secret }, server: { publicOrigin: 'https://partner.example' } }, async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.includes('/auth/')) return { ok: true, json: async () => ({ code: 0, tenant_access_token: 'fixture-token' }) };
    sent.push(body); return { ok: true, json: async () => ({ code: 0 }) };
  });
  const changedFiles = Array.from({ length: 22 }, (_, index) => `file-${index}.md`);
  await notifier.notifyAuto({ name: 'meeting-notes', version: 'version-1', displayName: '会议整理', semver: '1.0.1', author: '作者甲', approvers: [it.unionId], changedFiles });
  const card = JSON.parse(sent[0].content);
  assert.equal(card.header.title.content, '技能已自动发布');
  assert.match(card.elements[0].text.content, /meeting-notes/);
  assert.match(card.elements[0].text.content, /file-19\.md/);
  assert.match(card.elements[0].text.content, /等 2 个/);
  assert.equal(card.elements.at(-1).actions[0].text.content, '查看 / 下架');
  assert.match(card.elements.at(-1).actions[0].url, /version=version-1/);
});


test('approved releases are readable by workspace users even under a restrictive gateway umask', async t => {
  const previous = process.umask(0o077);
  try {
    const f = fixture(t);
    const version = await f.store.submit(alice, await f.local(), meta);
    await f.store.review(it, version.name, version.version, 'approve');
    const release = path.join(f.root, 'shared/releases', version.name, version.version);
    for (const directory of [path.join(f.root, 'shared'), path.join(f.root, 'shared/live'), path.dirname(release), release]) assert.equal(fs.statSync(directory).mode & 0o777, 0o755);
    assert.equal(fs.statSync(path.join(release, 'SKILL.md')).mode & 0o777, 0o644);
    assert.equal(fs.statSync(path.join(f.root, 'state')).mode & 0o777, 0o700);
  } finally { process.umask(previous); }
});


test('startup restores missing approved releases from submissions and remains repeatable', async t => {
  const f = fixture(t);
  const bundle = await f.local(alice, '恢复技能', '#!/usr/bin/python3\nprint(1)');
  bundle.files.find(file => file.path === 'scripts/check.py').executable = true;
  const version = await f.store.submit(alice, bundle, meta);
  await f.store.review(it, version.name, version.version, 'approve');
  await f.store.install(bob, version.name, f.execute);
  fs.rmSync(path.join(f.root, 'shared/releases'), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    const restarted = createSharedSkillStore(f.options);
    assert.equal(restarted.list(bob).company[0].version, version.version);
    for (const engine of ['.claude', '.codex']) {
      const file = path.join(f.root, 'bob', engine, 'skills', version.name, 'SKILL.md');
      assert.match(fs.readFileSync(file, 'utf8'), /恢复技能/);
    }
    const release = path.join(f.root, 'shared/releases', version.name, version.version);
    assert.equal(fs.statSync(release).mode & 0o777, 0o755);
    assert.equal(fs.statSync(path.join(release, 'SKILL.md')).mode & 0o777, 0o644);
    assert.equal(fs.statSync(path.join(release, 'scripts/check.py')).mode & 0o777, 0o755);
  }
});

test('startup logs and skips an unrecoverable skill while keeping other releases available', async t => {
  const f = fixture(t);
  const bundle = await f.local();
  const missing = await f.store.submit(alice, bundle, meta);
  await f.store.review(it, missing.name, missing.version, 'approve');
  const healthy = await f.store.submit(alice, { ...bundle, name: 'healthy-skill' }, meta);
  await f.store.review(it, healthy.name, healthy.version, 'approve');
  fs.rmSync(path.join(f.root, 'shared/releases', missing.name), { recursive: true });
  fs.rmSync(path.join(f.root, 'state/submissions', missing.name), { recursive: true });
  const logs = []; t.mock.method(console, 'warn', line => logs.push(line));
  const restarted = createSharedSkillStore(f.options);
  assert.deepEqual(restarted.list(bob).company.map(row => row.name), [healthy.name]);
  assert.equal(restarted.list(alice).mine.find(row => row.name === missing.name).status, 'approved');
  assert.equal(logs.length, 1); assert.match(logs[0], /meeting-notes/); assert.match(logs[0], /ENOENT/);
  await restarted.install(bob, healthy.name, f.execute);
  assert.ok(fs.existsSync(path.join(f.root, 'bob/.codex/skills/healthy-skill/SKILL.md')));
});

function dauSnapshot() {
  const item = { name: 'meeting-notes', displayName: '会议整理', authorName: '作者甲', authorSlug: 'alice', installs: 50,
    preinstalled: false, prizePersonDays: 12, prizeUniqueUsers: 5, totalPersonDays: 15, authorPersonDays: 2, cronOnlyPersonDays: 1,
    dailyPrize: { '2026-12-07': 3 }, dailyAudit: { '2026-12-07': [{ slug: 'bob', name: '读者乙', channels: ['web'] }] } };
  const period = { start: '2026-12-01', end: '2026-12-07', eligible: [item],
    preinstalled: [{ ...item, name: 'image', displayName: '生图和改图', preinstalled: true, prizePersonDays: 100 }] };
  return { version: 1, generatedAt: '2026-12-07T18:26:53+08:00', timezone: 'Asia/Shanghai', totalPvcsScanned: 266,
    windows: { today: structuredClone(period), last7d: structuredClone(period), last30d: structuredClone(period) } };
}

test('DAU visibility is closed by default and opens by union ID, slug or wildcard', async t => {
  const snapshot = dauSnapshot();
  const closed = await dauHttp(t);
  await closed.store.saveDau(it, snapshot);
  assert.equal(Object.hasOwn(closed.store.list(bob), 'dau'), false);
  assert.equal((await closed.request('/dau', { cookie: 'bob' })).status, 403);
  assert.equal((await closed.request('/dau?audit=1', { cookie: 'it' })).status, 200);
  assert.equal((await closed.request('/dau?audit=1', { cookie: 'bob' })).status, 403);

  const union = await dauHttp(t, { dauUsers: ['u-tang'] });
  await union.store.saveDau(it, snapshot);
  assert.ok(union.store.list(tang).dau);
  assert.equal(Object.hasOwn(union.store.list(bob), 'dau'), false);
  assert.equal((await union.request('/dau', { cookie: 'tang' })).status, 200);
  assert.equal((await union.request('/dau', { cookie: 'bob' })).status, 403);

  const slug = await dauHttp(t, { dauUsers: ['tang'] });
  await slug.store.saveDau(it, snapshot);
  assert.ok(slug.store.list(tang).dau);
  assert.equal((await slug.request('/dau', { cookie: 'tang' })).status, 200);

  const wildcard = await dauHttp(t, { dauUsers: ['*'] });
  await wildcard.store.saveDau(it, snapshot);
  for (const user of [alice, bob, tang, it]) {
    assert.ok(wildcard.store.list(user).dau);
    assert.equal((await wildcard.request('/dau', { cookie: user.slug })).status, 200);
  }
});

async function dauHttp(t, extra = {}) {
  const f = fixture(t, extra);
  const handler = createSharedSkillsHandler({ store: f.store, execute: f.execute, origin: 'https://partner.example',
    authenticate: req => ({ alice, bob, it, tang })[req.headers.cookie] || null,
    tokenAuthenticate: req => req.headers.authorization === 'Bearer approver' ? it : null });
  const server = http.createServer(async (req, res) => {
    if (!await handler(req, res, new URL(req.url, 'http://local'))) { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { ...f, request: async (route = '/dau', { method = 'GET', cookie = 'alice', headers = {}, body } = {}) => {
    const pathname = route.startsWith('/_wp/') ? route : `/_wp/market/shared${route}`;
    const response = await fetch(`http://127.0.0.1:${server.address().port}${pathname}`, {
      method, headers: { cookie, origin: 'https://partner.example', 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  } };
}

test('DAU HTTP: absent snapshots preserve list shape, authentication and approver boundaries', async t => {
  const f = await dauHttp(t, { dauUsers: ['*'] });
  assert.deepEqual(await f.request(), { status: 200, body: { version: 1, generatedAt: null, windows: {} } });
  assert.equal(Object.hasOwn((await f.request('')).body, 'dau'), false);
  assert.equal((await f.request('/dau', { cookie: '' })).status, 401);
  assert.equal((await f.request('/dau', { method: 'POST', body: dauSnapshot() })).status, 403);
  assert.equal((await f.request('/dau?audit=1')).status, 403);
  assert.equal((await f.request('/dau', { method: 'DELETE' })).status, 405);
  assert.equal((await f.request('/dau', { method: 'POST', cookie: 'it', body: dauSnapshot(), headers: { origin: 'https://foreign.example' } })).status, 403);
  assert.equal((await f.request('/dau', { method: 'POST', cookie: 'it', body: dauSnapshot(), headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await f.request('/dau', { method: 'POST', cookie: 'it', body: 'x'.repeat(2 * 1024 * 1024) })).status, 413);
});

test('DAU HTTP: validates snapshots, writes privately and exposes audit only on explicit approver requests', async t => {
  const f = await dauHttp(t, { dauUsers: ['*'] });
  const invalid = [null, [], {}, { ...dauSnapshot(), version: 2 }, { ...dauSnapshot(), generatedAt: ' ' },
    { ...dauSnapshot(), windows: {} }, { ...dauSnapshot(), windows: { today: [] } }];
  for (const [field, value] of [['start', '12-07'], ['end', null], ['eligible', {}], ['preinstalled', null]]) {
    const payload = dauSnapshot(); payload.windows.today[field] = value; invalid.push(payload);
  }
  for (const [field, value] of [['name', ''], ['name', {}], ['prizePersonDays', -1], ['prizeUniqueUsers', 1.5], ['prizeUniqueUsers', '2']]) {
    const payload = dauSnapshot(); payload.windows.today.eligible[0][field] = value; invalid.push(payload);
  }
  for (const body of invalid) {
    const result = await f.request('/dau', { method: 'POST', cookie: 'it', body });
    assert.equal(result.status, 400); assert.equal(result.body.message, '日活统计数据格式无效。');
  }
  const snapshot = dauSnapshot();
  // A legitimate audit can exceed the ordinary market route's 16 KB limit.
  snapshot.windows.today.eligible[0].dailyAudit['2026-12-07'] = Array.from({ length: 400 }, () => ({ slug: 'bob', name: '读者乙', channels: ['web'] }));
  const result = await f.request('/dau', { method: 'POST', cookie: 'it', body: snapshot });
  assert.deepEqual(result, { status: 200, body: { saved: true, generatedAt: snapshot.generatedAt } });
  const file = path.join(f.options.stateDir, 'dau.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), snapshot);
  assert.deepEqual(fs.readdirSync(f.options.stateDir), ['dau.json']);
  for (const cookie of ['alice', 'it']) {
    const publicDau = (await f.request('/dau', { cookie })).body;
    assert.deepEqual((await f.request('', { cookie })).body.dau, publicDau);
    assert.deepEqual(Object.keys(publicDau).sort(), ['generatedAt', 'timezone', 'version', 'windows']);
    for (const period of Object.values(publicDau.windows)) {
      assert.deepEqual(Object.keys(period).sort(), ['eligible', 'end', 'preinstalled', 'start']);
      for (const item of [...period.eligible, ...period.preinstalled]) {
        assert.deepEqual(Object.keys(item).sort(), ['authorName', 'dailyPrize', 'displayName', 'installs', 'name', 'preinstalled', 'prizePersonDays', 'prizeUniqueUsers']);
      }
    }
    assert.doesNotMatch(JSON.stringify(publicDau), /dailyAudit|authorSlug|authorPersonDays|cronOnlyPersonDays|totalPersonDays|totalPvcsScanned|读者乙/);
  }
  assert.deepEqual((await f.request('/dau?audit=1', { cookie: 'it' })).body, snapshot);
  assert.equal((await f.request('/dau', { method: 'POST', cookie: '', headers: { authorization: 'Bearer approver', origin: '' }, body: snapshot })).status, 200);
});

test('DAU store: caches unchanged files, detects host updates and sanitizes nested public fields', async t => {
  const f = fixture(t, { dauUsers: ['*'] }), snapshot = dauSnapshot(), file = path.join(f.options.stateDir, 'dau.json');
  await assert.rejects(f.store.saveDau(bob, snapshot), error => error.status === 403);
  assert.throws(() => f.store.dau(bob, { audit: true }), error => error.status === 403);
  fs.writeFileSync(file, JSON.stringify(snapshot));
  const read = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = function (target, ...args) { if (target === file) reads++; return read.call(this, target, ...args); };
  try {
    assert.deepEqual(f.store.dau(it, { audit: true }), snapshot);
    f.store.list(bob); f.store.list(it); f.store.dau(bob);
    assert.equal(reads, 1);
    const publicDau = f.store.dau(bob);
    publicDau.windows.today.eligible[0].dailyPrize['2026-12-07'] = 999;
    assert.equal(f.store.dau(bob).windows.today.eligible[0].dailyPrize['2026-12-07'], 3);
    const stamp = fs.statSync(file).mtime;
    snapshot.windows.today.eligible[0].prizePersonDays = 21;
    fs.writeFileSync(file, JSON.stringify(snapshot));
    fs.utimesSync(file, stamp, new Date(stamp.getTime() + 2000));
    assert.equal(f.store.dau(bob).windows.today.eligible[0].prizePersonDays, 21);
    const updatedStamp = fs.statSync(file).mtime;
    snapshot.windows.today.eligible[0].prizePersonDays = 210;
    fs.writeFileSync(file, JSON.stringify(snapshot)); fs.utimesSync(file, updatedStamp, updatedStamp);
    assert.equal(f.store.dau(bob).windows.today.eligible[0].prizePersonDays, 210);
    assert.equal(reads, 3);
    fs.writeFileSync(file, '{invalid');
    assert.equal(f.store.dau(bob), null); assert.equal(f.store.dau(it, { audit: true }), null);
    assert.equal(reads, 4);
    fs.writeFileSync(file, JSON.stringify({ version: 1 }));
    assert.equal(Object.hasOwn(f.store.list(bob), 'dau'), false);
    snapshot.windows.today.eligible[0].displayName = { dailyAudit: 'private' };
    snapshot.windows.today.eligible[0].dailyPrize = { alice: 'private', '2026-12-07': { slug: 'private' } };
    snapshot.windows.today.extraAudit = 'private'; snapshot.extraAudit = 'private';
    fs.writeFileSync(file, JSON.stringify(snapshot));
    assert.doesNotMatch(JSON.stringify(f.store.dau(bob)), /private|extraAudit|dailyAudit|alice/);
    fs.unlinkSync(file); assert.equal(f.store.dau(bob), null);
  } finally { fs.readFileSync = read; }
});

test('DAU broadcast card ranks top ten, separates preinstalled skills and uses valid elements', () => {
  const snapshot = dauSnapshot(), item = snapshot.windows.last7d.eligible[0];
  snapshot.windows.last7d.eligible = Array.from({ length: 12 }, (_, i) => ({ ...item, name: `skill-${i}`, displayName: `技能${i}`, prizePersonDays: i }));
  const original = structuredClone(snapshot);
  const card = buildDauLeaderboardCard(snapshot, { origin: 'https://partner.example/' });
  assert.deepEqual(snapshot, original);
  assert.equal(card.header.title.content, '工作伙伴技能日活周榜（12-01 ~ 12-07）');
  assert.ok(card.elements.every(element => ['div', 'markdown', 'action', 'hr', 'note'].includes(element.tag)));
  assert.match(card.elements[0].text.content, /^🥇 技能11（作者甲）— 11 人次 \/ 5 人$/);
  assert.match(card.elements[1].text.content, /^🥈/); assert.match(card.elements[2].text.content, /^🥉/);
  assert.match(card.elements[9].text.content, /^#10 技能2/);
  assert.equal(card.elements[10].tag, 'hr');
  assert.match(card.elements[11].text.content, /预装技能单列（不占发奖名额）：生图和改图 100 人次 \/ 5 人/);
  assert.match(card.elements.find(element => element.tag === 'note').elements[0].content, /按北京时间自然日去重，已剔除作者本人与定时任务自动触发/);
  assert.equal(card.elements.find(element => element.tag === 'action').actions[0].url, 'https://partner.example/#/market');
  assert.doesNotMatch(JSON.stringify(card), /读者乙|dailyAudit|authorSlug|totalPvcsScanned/);
  assert.equal(buildDauLeaderboardCard(snapshot, { window: 'today', title: '今日榜' }).header.title.content, '今日榜');
  assert.equal(buildDauLeaderboardCard(null).elements.some(element => element.tag === 'action'), false);
  assert.match(buildDauLeaderboardCard(null).elements[0].text.content, /暂无/);
});

test('DAU writes replace snapshots atomically and keep the previous snapshot on rename failure', async t => {
  const f = fixture(t, { dauUsers: [bob.unionId] }), snapshot = dauSnapshot(), file = path.join(f.options.stateDir, 'dau.json');
  await f.store.saveDau(it, snapshot);
  const replacement = { ...snapshot, generatedAt: '2026-12-08T00:00:00+08:00' };
  const rename = fs.renameSync;
  let attempted = false;
  fs.renameSync = function (source, target) {
    if (target !== file) return rename.call(this, source, target);
    attempted = true;
    assert.match(path.basename(source), /^dau\.json\.\d+\.[\w-]+\.tmp$/);
    assert.equal(fs.statSync(source).mode & 0o777, 0o600);
    assert.equal(JSON.parse(fs.readFileSync(source, 'utf8')).generatedAt, replacement.generatedAt);
    assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).generatedAt, snapshot.generatedAt);
    throw Object.assign(new Error('Simulated rename failure'), { code: 'EIO' });
  };
  try { await assert.rejects(f.store.saveDau(it, replacement), /Simulated rename failure/); }
  finally { fs.renameSync = rename; }
  assert.equal(attempted, true);
  assert.deepEqual(fs.readdirSync(f.options.stateDir), ['dau.json']);
  assert.deepEqual(f.store.dau(it, { audit: true }), snapshot);
  await f.store.saveDau(it, replacement);
  assert.equal(f.store.dau(bob).generatedAt, replacement.generatedAt);
});

function awardsSnapshot() {
  const base = dauSnapshot();
  const taggedItem = {
    ...base.windows.last7d.eligible[0],
    name: 'skill-dept',
    displayName: '效率助手',
    awardTag: 'excluded',
    awardReason: 'department',
    awardReasonLabel: '指定部门不参奖',
  };
  const thisWeek = {
    start: '2026-12-14',
    end: '2026-12-14',
    eligible: [base.windows.last7d.eligible[0], taggedItem],
    preinstalled: structuredClone(base.windows.last7d.preinstalled),
  };
  const lastWeek = {
    start: '2026-12-07',
    end: '2026-12-13',
    eligible: [base.windows.last7d.eligible[0], taggedItem],
    preinstalled: structuredClone(base.windows.last7d.preinstalled),
  };
  return {
    ...base,
    windows: { ...base.windows, thisWeek, lastWeek },
    awards: {
      period: { start: '2026-12-07', end: '2026-12-13', label: '2026-12-07 ~ 2026-12-13' },
      status: 'preview',
      minUniqueUsers: 3,
      rules: ['1) 按有效日活人次排序，同人次比使用人数', '2) 需满 3 位同事使用方可获奖'],
      winners: [
        { rank: 1, name: 'meeting-notes', displayName: '会议整理', authorName: '作者甲', prizePersonDays: 25, prizeUniqueUsers: 19, installs: 50 },
      ],
      runnerUps: [
        { rank: 4, name: 'skill-runner', displayName: '候补技能', authorName: '作者乙', prizePersonDays: 9, prizeUniqueUsers: 4, installs: 12 },
      ],
      excluded: [
        { overallRank: 2, name: 'skill-dept', displayName: '效率助手', authorName: '作者甲', prizePersonDays: 18, prizeUniqueUsers: 9, reason: 'department', reasonLabel: '指定部门不参奖' },
        { overallRank: null, name: 'image', displayName: '生图和改图', authorName: '', prizePersonDays: 100, prizeUniqueUsers: 20, reason: 'preinstalled', reasonLabel: '系统预装' },
      ],
      history: [
        {
          start: '2026-11-30',
          end: '2026-12-06',
          label: '2026-11-30 ~ 2026-12-06',
          confirmedAt: '2026-12-07T10:00:00+08:00',
          winners: [
            { rank: 1, name: 'past-winner', displayName: '往期冠军', authorName: '作者甲', prizePersonDays: 20, prizeUniqueUsers: 10 },
          ],
        },
      ],
    },
  };
}

async function rawRequest(t, extra = {}) {
  const f = fixture(t, extra);
  const handler = createSharedSkillsHandler({
    store: f.store, execute: f.execute, origin: 'https://partner.example',
    authenticate: req => ({ alice, bob, it })[req.headers.cookie] || null,
    tokenAuthenticate: req => req.headers.authorization === 'Bearer approver' ? it : null,
  });
  const server = http.createServer(async (req, res) => {
    if (!await handler(req, res, new URL(req.url, 'http://local'))) { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return {
    ...f,
    raw: async (route, { method = 'GET', cookie = '', headers = {} } = {}) => {
      const pathname = route.startsWith('/_wp/') ? route : `/_wp/market/shared${route}`;
      const response = await fetch(`http://127.0.0.1:${server.address().port}${pathname}`, {
        method, redirect: 'manual', headers: { ...(cookie ? { cookie } : {}), ...headers },
      });
      return { status: response.status, headers: response.headers, text: await response.text() };
    },
  };
}

test('awardsUsers allowlist gates awards payload, extended windows and /awards page by unionId, slug or wildcard', async t => {
  const snapshot = awardsSnapshot();
  // 1) Closed awardsUsers, open dauUsers: ordinary DAU users keep legacy shape without awards/thisWeek/lastWeek.
  const dauOnly = await rawRequest(t, { dauUsers: ['*'], awardsUsers: [] });
  await dauOnly.store.saveDau(it, snapshot);
  const bobList = dauOnly.store.list(bob);
  assert.ok(bobList.dau);
  assert.equal(Object.hasOwn(bobList.dau, 'awards'), false);
  assert.deepEqual(Object.keys(bobList.dau.windows).sort(), ['last30d', 'last7d', 'today']);
  assert.equal((await dauOnly.raw('/awards', { cookie: 'bob' })).status, 403);
  const bobDauRes = await dauOnly.raw('/dau', { cookie: 'bob' });
  assert.equal(bobDauRes.status, 200);
  const bobDau = JSON.parse(bobDauRes.text);
  assert.equal(Object.hasOwn(bobDau, 'awards'), false);
  assert.deepEqual(Object.keys(bobDau.windows).sort(), ['last30d', 'last7d', 'today']);

  // 2) Unauthenticated /awards redirects 302 to login; non-GET returns 405 for authorized users.
  const anon = await dauOnly.raw('/awards');
  assert.equal(anon.status, 302);
  assert.equal(anon.headers.get('location'), '/_wp/login?next=%2F_wp%2Fmarket%2Fshared%2Fawards');
  assert.equal(anon.headers.get('cache-control'), 'no-store');
  assert.equal((await dauOnly.raw('/awards', { method: 'POST', cookie: '' })).status, 401);
  // Approver not in awardsUsers is also rejected with 403 on GET /awards (consistent with store.dau/list); POST returns 405.
  assert.equal((await dauOnly.raw('/awards', { cookie: 'it' })).status, 403);
  assert.equal((await dauOnly.raw('/awards', { method: 'POST', cookie: 'it' })).status, 405);

  // 3) awardsUsers by unionId (even when dauUsers is empty): grants /dau, list().dau with awards, and /awards page.
  const byUnion = await rawRequest(t, { dauUsers: [], awardsUsers: [alice.unionId] });
  await byUnion.store.saveDau(it, snapshot);
  assert.equal(Object.hasOwn(byUnion.store.list(bob), 'dau'), false);
  assert.equal((await byUnion.raw('/dau', { cookie: 'bob' })).status, 403);
  assert.equal((await byUnion.raw('/awards', { cookie: 'bob' })).status, 403);
  assert.equal((await byUnion.raw('/dau', { cookie: 'it' })).status, 403);
  assert.equal((await byUnion.raw('/dau?audit=1', { cookie: 'it' })).status, 200);
  const aliceList = byUnion.store.list(alice);
  assert.ok(aliceList.dau?.awards);
  assert.ok(aliceList.dau.windows.thisWeek);
  assert.ok(aliceList.dau.windows.lastWeek);
  assert.equal(aliceList.dau.windows.thisWeek.eligible[1].awardReasonLabel, '指定部门不参奖');
  const aliceDau = JSON.parse((await byUnion.raw('/dau', { cookie: 'alice' })).text);
  assert.deepEqual(aliceDau, aliceList.dau);

  // 4) awardsUsers by slug and wildcard.
  const bySlug = await rawRequest(t, { dauUsers: [], awardsUsers: ['bob'] });
  await bySlug.store.saveDau(it, snapshot);
  assert.ok(bySlug.store.list(bob).dau?.awards);
  assert.equal((await bySlug.raw('/awards', { cookie: 'bob' })).status, 200);
  assert.equal((await bySlug.raw('/awards', { cookie: 'alice' })).status, 403);

  const wildcard = await rawRequest(t, { dauUsers: [], awardsUsers: ['*'] });
  await wildcard.store.saveDau(it, snapshot);
  for (const user of [alice, bob, it]) {
    assert.ok(wildcard.store.list(user).dau?.awards);
    assert.equal((await wildcard.raw('/awards', { cookie: user.slug })).status, 200);
    assert.equal((await wildcard.raw('/dau', { cookie: user.slug })).status, 200);
  }
});

test('GET /_wp/market/shared/awards returns strict CSP HTML with client fetch and zero audit leakage', async t => {
  const f = await rawRequest(t, { dauUsers: [], awardsUsers: ['alice'] });
  await f.store.saveDau(it, awardsSnapshot());
  const page = await f.raw('/awards', { cookie: 'alice' });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(page.headers.get('content-security-policy'), [
    "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
    "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'",
  ].join('; '));
  assert.match(page.text, /测试预览页 · 仅授权成员可见/);
  assert.match(page.text, /\/_wp\/market\/shared\/dau/);
  assert.match(page.text, /\/#\/market/);
  assert.match(page.text, /上周奖金榜/);
  assert.match(page.text, /热门日活榜/);
  assert.doesNotMatch(page.text, /人已安装/);
  assert.doesNotMatch(page.text, /dailyAudit|authorSlug|totalPvcsScanned|cronOnlyPersonDays|authorPersonDays|读者乙|innerHTML/);

  // Execute the page's inline script against the real /dau response to verify runtime DOM rendering.
  const scriptMatch = /<script>([\s\S]*)<\/script>/.exec(page.text);
  assert.ok(scriptMatch);
  const dauPayload = JSON.parse((await f.raw('/dau', { cookie: 'alice' })).text);
  class El {
    constructor(tag) { this.tagName = tag; this.className = ''; this.textContent = ''; this.children = []; this.dataset = {}; this.listeners = {}; }
    appendChild(child) { this.children.push(child); return child; }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute(name, value) { this[name] = value; }
    addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
    click() { for (const fn of this.listeners.click || []) fn({}); }
  }
  const allText = node => [node.textContent, ...node.children.map(allText)].filter(Boolean).join('\n');
  const findAll = (node, pred) => [...(pred(node) ? [node] : []), ...node.children.flatMap(child => findAll(child, pred))];
  const mainEl = new El('main'); mainEl.dataset.endpoint = '/_wp/market/shared/dau';
  const updatedEl = new El('span'); const statusEl = new El('p'); const contentEl = new El('div'); const refreshBtn = new El('button');
  const segAwards = new El('button'); segAwards.dataset.view = 'awards';
  const segDau = new El('button'); segDau.dataset.view = 'dau';
  let fetches = 0;
  runInNewContext(scriptMatch[1], {
    document: {
      createElement: tag => new El(tag),
      querySelector: sel => sel === 'main' ? mainEl : null,
      querySelectorAll: sel => sel === '.seg-btn' ? [segAwards, segDau] : [],
      getElementById: id => ({ 'updated-at': updatedEl, status: statusEl, 'board-content': contentEl, 'refresh-btn': refreshBtn })[id] || null,
    },
    fetch: async url => {
      assert.equal(url, '/_wp/market/shared/dau');
      fetches++;
      return { ok: true, status: 200, json: async () => structuredClone(dauPayload) };
    },
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(fetches, 1);
  assert.match(updatedEl.textContent, /2026-12-07T18:26:53\+08:00/);
  const awardsText = allText(contentEl);
  assert.match(awardsText, /技能上架限时有奖 · 上周奖金榜/);
  assert.match(awardsText, /会议整理/);
  assert.match(awardsText, /19 位同事使用 · 不含作者/);
  assert.doesNotMatch(awardsText, /人已安装/);
  const podiumUsers = findAll(contentEl, n => n.className === 'users').map(n => n.textContent);
  assert.deepEqual(podiumUsers, ['19 位同事使用 · 不含作者']);
  assert.match(awardsText, /第 2 名空缺/);
  assert.match(awardsText, /指定部门不参奖/);
  assert.match(awardsText, /往期冠军/);
  // Rules card is directly visible right below the podium (not inside a collapsed <details>).
  const podiumIndex = contentEl.children.findIndex(n => n.className === 'podium');
  const rulesCardIndex = contentEl.children.findIndex(n => n.className === 'rules-card');
  assert.ok(podiumIndex >= 0);
  assert.equal(rulesCardIndex, podiumIndex + 1);
  const rulesCard = contentEl.children[rulesCardIndex];
  assert.equal(rulesCard.tagName, 'section');
  assert.equal(findAll(rulesCard, n => n.className === 'rules-title')[0].textContent, '评奖规则');
  assert.equal(findAll(rulesCard, n => n.tagName === 'li').length, 2);
  // With <= 5 excluded items, no overflow <details> is added; only history uses <details>.
  const awardsDetails = findAll(contentEl, n => n.tagName === 'details');
  assert.equal(awardsDetails.length, 1);
  assert.match(allText(awardsDetails[0]), /往期获奖记录/);

  segDau.click();
  const dauText = allText(contentEl);
  assert.match(dauText, /热门技能日活榜/);
  assert.match(dauText, /本周（周一至今）/);
  assert.match(dauText, /上周（周一~周日）/);
  assert.match(dauText, /指定部门不参奖/);
  assert.equal(findAll(contentEl, n => n.className.includes('tab-btn')).length, 4);
  const dauDetails = findAll(contentEl, n => n.tagName === 'details');
  assert.equal(dauDetails.length, 1);
  assert.equal(findAll(dauDetails[0], n => n.tagName === 'summary')[0].textContent, '查看评奖规则');
  assert.equal(findAll(dauDetails[0], n => n.tagName === 'li').length, 2);
  refreshBtn.click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(fetches, 2);

  // When excluded exceeds 5 items, the first 5 render directly and the rest fold into <details>.
  const manyExcluded = awardsSnapshot();
  manyExcluded.awards.excluded = Array.from({ length: 7 }, (_, i) => ({
    overallRank: i === 0 ? null : i + 2,
    name: `excluded-${i + 1}`,
    displayName: `不参奖技能 ${i + 1}`,
    authorName: `作者 ${i + 1}`,
    prizePersonDays: 20 - i,
    prizeUniqueUsers: i < 5 ? 5 : 2,
    reason: i === 0 ? 'preinstalled' : i < 5 ? 'department' : 'below_min_users',
    reasonLabel: i === 0 ? '系统预装' : i < 5 ? '指定部门不参奖' : '未满3人',
  }));
  await f.store.saveDau(it, manyExcluded);
  const manyPayload = JSON.parse((await f.raw('/dau', { cookie: 'alice' })).text);
  const content2 = new El('div');
  const segAwards2 = new El('button'); segAwards2.dataset.view = 'awards';
  const segDau2 = new El('button'); segDau2.dataset.view = 'dau';
  runInNewContext(scriptMatch[1], {
    document: {
      createElement: tag => new El(tag),
      querySelector: sel => sel === 'main' ? mainEl : null,
      querySelectorAll: sel => sel === '.seg-btn' ? [segAwards2, segDau2] : [],
      getElementById: id => ({ 'updated-at': updatedEl, status: statusEl, 'board-content': content2, 'refresh-btn': refreshBtn })[id] || null,
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => structuredClone(manyPayload) }),
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  const exclSec = findAll(content2, n => n.tagName === 'section' && allText(n).includes('本期照常计入排名但不参与发奖'))[0];
  assert.ok(exclSec);
  const visibleExclRows = exclSec.children.find(n => n.className === 'rows').children;
  assert.equal(visibleExclRows.length, 5);
  const moreFold = exclSec.children.find(n => n.tagName === 'details');
  assert.ok(moreFold);
  assert.equal(findAll(moreFold, n => n.tagName === 'summary')[0].textContent, '展开其余 2 项不参奖记录');
  assert.equal(findAll(moreFold, n => n.className.includes('row-excluded')).length, 2);
});

test('DAU validation enforces awards and extended window schemas and rejects invalid payloads', async t => {
  const f = await dauHttp(t, { dauUsers: ['*'], awardsUsers: ['*'] });
  assert.equal((await f.request('/dau', { method: 'POST', cookie: 'it', body: awardsSnapshot() })).status, 200);

  const invalid = [];
  const push = mutate => { const copy = awardsSnapshot(); mutate(copy); invalid.push(copy); };
  push(p => { p.awards = null; });
  push(p => { p.awards = []; });
  push(p => { p.awards.status = 'draft'; });
  push(p => { p.awards.period.start = '2026-02-30'; });
  push(p => { p.awards.period.end = '12-13'; });
  push(p => { p.awards.minUniqueUsers = -1; });
  push(p => { p.awards.minUniqueUsers = 2.5; });
  push(p => { p.awards.rules = ['']; });
  push(p => { p.awards.rules = ['x'.repeat(301)]; });
  push(p => { p.awards.winners = 'none'; });
  push(p => { p.awards.winners[0].rank = 0; });
  push(p => { p.awards.winners[0].name = '../bad'; });
  push(p => { p.awards.winners[0].prizePersonDays = -2; });
  push(p => { p.awards.winners[0].prizeUniqueUsers = '5'; });
  push(p => { p.awards.winners[0].installs = -1; });
  push(p => { p.awards.runnerUps[0].rank = -1; });
  push(p => { p.awards.excluded[0].reason = 'invalid_reason'; });
  push(p => { p.awards.excluded[0].overallRank = -1; });
  push(p => { p.awards.excluded[0].overallRank = 1.5; });
  push(p => { p.awards.excluded[0].overallRank = '2'; });
  push(p => { p.awards.excluded[0].reasonLabel = 'x'.repeat(81); });
  push(p => { p.awards.history[0].start = '2026-13-01'; });
  push(p => { p.awards.history[0].winners[0].name = 'Bad_Name'; });
  push(p => { p.windows.thisWeek.start = 'invalid'; });
  push(p => { p.windows.lastWeek.eligible[0].awardReason = 'unknown'; });
  push(p => { p.windows.lastWeek.eligible[0].awardReasonLabel = 'x'.repeat(81); });
  push(p => { p.windows.lastWeek.eligible[0].awardTag = 'x'.repeat(65); });

  for (const body of invalid) {
    const res = await f.request('/dau', { method: 'POST', cookie: 'it', body });
    assert.equal(res.status, 400);
    assert.equal(res.body.message, '日活统计数据格式无效。');
  }

  // overallRank: 0 is accepted by validation (e.g. preinstalled skills) and normalized to null on sanitization.
  const zeroRank = awardsSnapshot();
  zeroRank.awards.excluded[1].overallRank = 0;
  assert.equal((await f.request('/dau', { method: 'POST', cookie: 'it', body: zeroRank })).status, 200);
  const loaded = (await f.request('/dau', { cookie: 'alice' })).body;
  assert.equal(loaded.awards.excluded[1].overallRank, null);
});

test('DAU sanitization deeply strips private and audit fields from awards and extended windows', async t => {
  const f = fixture(t, { dauUsers: ['bob'], awardsUsers: ['alice'] });
  const snapshot = awardsSnapshot();
  snapshot.awards.secretTop = 'leak-top';
  snapshot.awards.period.dailyAudit = 'leak-period';
  snapshot.awards.winners[0].authorSlug = 'leak-winner-slug';
  snapshot.awards.winners[0].dailyAudit = { '2026-12-07': [{ slug: 'secret' }] };
  snapshot.awards.runnerUps[0].totalPersonDays = 999;
  snapshot.awards.excluded[0].authorSlug = 'leak-excluded-slug';
  snapshot.awards.history[0].secretWeek = 'leak-week';
  snapshot.awards.history[0].winners[0].authorSlug = 'leak-history-slug';
  snapshot.windows.thisWeek.extraAudit = 'leak-window';
  snapshot.windows.thisWeek.eligible[0].authorSlug = 'leak-thisweek-slug';
  await f.store.saveDau(it, snapshot);

  const aliceDau = f.store.dau(alice);
  assert.ok(aliceDau.awards);
  assert.ok(aliceDau.windows.thisWeek);
  assert.ok(aliceDau.windows.lastWeek);
  assert.doesNotMatch(JSON.stringify(aliceDau), /leak-|secret|dailyAudit|authorSlug|totalPersonDays|authorPersonDays|cronOnlyPersonDays|totalPvcsScanned|读者乙/);
  assert.deepEqual(Object.keys(aliceDau.awards).sort(), ['excluded', 'history', 'minUniqueUsers', 'period', 'rules', 'runnerUps', 'status', 'winners']);
  assert.deepEqual(Object.keys(aliceDau.awards.winners[0]).sort(), ['authorName', 'displayName', 'installs', 'name', 'prizePersonDays', 'prizeUniqueUsers', 'rank']);
  assert.deepEqual(Object.keys(aliceDau.awards.excluded[0]).sort(), ['authorName', 'displayName', 'name', 'overallRank', 'prizePersonDays', 'prizeUniqueUsers', 'reason', 'reasonLabel']);

  // Bob is only in dauUsers (not awardsUsers): receives legacy DAU without awards/thisWeek/lastWeek or award tags.
  const bobDau = f.store.dau(bob);
  assert.equal(Object.hasOwn(bobDau, 'awards'), false);
  assert.deepEqual(Object.keys(bobDau.windows).sort(), ['last30d', 'last7d', 'today']);
  assert.doesNotMatch(JSON.stringify(bobDau), /awardReason|awardTag|leak-|dailyAudit|authorSlug/);
});

test('installedCounts calibrates list counts for all users, preserves live deltas, clamps at 0 and never leaks in DAU', async t => {
  // Non-allowlisted users (empty dauUsers & awardsUsers) still receive calibrated install counts.
  const f = await dauHttp(t, { dauUsers: [], awardsUsers: [] });
  const first = await f.store.submit(alice, await f.local(alice, '会议记录技能'), meta);
  await f.store.review(it, first.name, first.version, 'approve');
  const pendingUpdate = await f.store.submit(alice, await f.local(alice, '会议记录技能更新版'), { ...meta, description: '更新版' });
  assert.equal(pendingUpdate.status, 'pending');

  const secondBundle = { ...await f.local(alice, '第二技能'), name: 'second-skill' };
  const second = await f.store.submit(alice, secondBundle, { ...meta, displayName: '第二技能' });
  await f.store.review(it, second.name, second.version, 'approve');

  // Market install only for second-skill so raw catalog has second-skill=1, meeting-notes=0.
  await f.store.install(bob, second.name, async () => ({ changed: true }));
  assert.deepEqual(f.store.list(bob).company.map(item => [item.name, item.installs]), [
    ['second-skill', 1],
    ['meeting-notes', 0],
  ]);

  // Legacy dau.json without installedCounts keeps catalog counts intact.
  const legacy = awardsSnapshot();
  delete legacy.awards.winners[0].installs;
  await f.store.saveDau(it, legacy);
  assert.deepEqual(f.store.list(bob).company.map(item => [item.name, item.installs]), [
    ['second-skill', 1],
    ['meeting-notes', 0],
  ]);

  // Push dau.json with calibrated installedCounts (including an unexpected extra property that must be stripped).
  const calibrated = awardsSnapshot();
  calibrated.installedCounts = {
    'meeting-notes': { workspaceUsers: 18, marketBaseline: 0, extraSecret: 'must-strip' },
    'second-skill': { workspaceUsers: 2, marketBaseline: 1 },
  };
  assert.equal((await f.request('/dau', { method: 'POST', cookie: 'it', body: calibrated })).status, 200);

  // Saved dau.json preserves cleaned installedCounts without extra fields.
  const onDiskDau = JSON.parse(fs.readFileSync(path.join(f.options.stateDir, 'dau.json'), 'utf8'));
  assert.deepEqual(onDiskDau.installedCounts, {
    'meeting-notes': { workspaceUsers: 18, marketBaseline: 0 },
    'second-skill': { workspaceUsers: 2, marketBaseline: 1 },
  });

  // Non-allowlisted user sees calibrated counts and reordered company list, with no dau payload attached.
  const bobList = f.store.list(bob);
  assert.equal(Object.hasOwn(bobList, 'dau'), false);
  assert.deepEqual(bobList.company.map(item => [item.name, item.installs]), [
    ['meeting-notes', 18],
    ['second-skill', 2],
  ]);

  // Author's mine list and approver's pending/reviewed lists all reflect calibrated counts.
  const aliceMine = f.store.list(alice).mine;
  assert.ok(aliceMine.filter(row => row.name === 'meeting-notes').every(row => row.installs === 18));
  assert.equal(aliceMine.find(row => row.name === 'second-skill').installs, 2);
  const itList = f.store.list(it);
  assert.equal(itList.pending.find(row => row.name === 'meeting-notes').installs, 18);
  assert.equal(itList.reviewed.find(row => row.name === 'meeting-notes').installs, 18);

  // catalog.json on disk is never mutated by calibration reads.
  const readCatalog = () => JSON.parse(fs.readFileSync(path.join(f.options.stateDir, 'catalog.json'), 'utf8'));
  assert.equal(readCatalog().skills['meeting-notes'].installs, 0);
  assert.equal(readCatalog().skills['second-skill'].installs, 1);

  // Live install (+1) and uninstall (-1) apply deltas on top of calibrated counts.
  await f.store.install(bob, 'meeting-notes', async () => ({ changed: true }));
  assert.equal(readCatalog().skills['meeting-notes'].installs, 1);
  assert.equal(f.store.list(bob).company.find(item => item.name === 'meeting-notes').installs, 19);

  await f.store.uninstall(bob, 'meeting-notes', async () => ({ shared: true }));
  assert.equal(readCatalog().skills['meeting-notes'].installs, 0);
  assert.equal(f.store.list(bob).company.find(item => item.name === 'meeting-notes').installs, 18);

  // Clamps at 0 when uninstalls drop effective installs below zero (e.g. direct host dau.json update).
  const dauFile = path.join(f.options.stateDir, 'dau.json');
  const clamped = awardsSnapshot();
  clamped.installedCounts = { 'second-skill': { workspaceUsers: 1, marketBaseline: 3 } };
  fs.writeFileSync(dauFile, JSON.stringify(clamped));
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(dauFile, future, future);
  await f.store.uninstall(bob, 'second-skill', async () => ({ shared: true }));
  assert.equal(readCatalog().skills['second-skill'].installs, 0);
  assert.equal(f.store.list(bob).company.find(item => item.name === 'second-skill').installs, 0);
  // Unlisted skill falls back to raw catalog installs.
  assert.equal(f.store.list(bob).company.find(item => item.name === 'meeting-notes').installs, 0);

  // Privacy: installedCounts is never exposed in public, awards, or audit DAU endpoints.
  const open = await dauHttp(t, { dauUsers: ['*'], awardsUsers: ['*'] });
  await open.store.saveDau(it, calibrated);
  for (const response of [
    open.store.list(bob).dau,
    open.store.dau(bob),
    open.store.dau(it, { audit: true }),
    (await open.request('/dau', { cookie: 'bob' })).body,
    (await open.request('/dau?audit=1', { cookie: 'it' })).body,
  ]) {
    assert.equal(Object.hasOwn(response, 'installedCounts'), false);
    assert.doesNotMatch(JSON.stringify(response), /installedCounts|workspaceUsers|marketBaseline|must-strip/);
  }
});

test('DAU validation enforces installedCounts schema and entry limits', async t => {
  const f = await dauHttp(t, { dauUsers: ['*'], awardsUsers: ['*'] });
  const invalid = [];
  const push = value => {
    const copy = dauSnapshot();
    copy.installedCounts = value;
    invalid.push(copy);
  };
  push(null);
  push([]);
  push('invalid');
  push(42);
  push({ Bad_Key: { workspaceUsers: 1, marketBaseline: 0 } });
  push({ '../escape': { workspaceUsers: 1, marketBaseline: 0 } });
  push({ '': { workspaceUsers: 1, marketBaseline: 0 } });
  push({ 'meeting-notes': null });
  push({ 'meeting-notes': [] });
  push({ 'meeting-notes': { workspaceUsers: -1, marketBaseline: 0 } });
  push({ 'meeting-notes': { workspaceUsers: 1.5, marketBaseline: 0 } });
  push({ 'meeting-notes': { workspaceUsers: '1', marketBaseline: 0 } });
  push({ 'meeting-notes': { workspaceUsers: 1, marketBaseline: -1 } });
  push({ 'meeting-notes': { workspaceUsers: 1 } });
  push({ 'meeting-notes': { marketBaseline: 0 } });
  const tooMany = {};
  for (let i = 0; i < 501; i++) tooMany[`skill-${i}`] = { workspaceUsers: 1, marketBaseline: 0 };
  push(tooMany);

  for (const body of invalid) {
    const res = await f.request('/dau', { method: 'POST', cookie: 'it', body });
    assert.equal(res.status, 400);
    assert.equal(res.body.message, '日活统计数据格式无效。');
  }

  // Empty object and exactly 500 entries are accepted.
  const emptyCounts = dauSnapshot();
  emptyCounts.installedCounts = {};
  assert.equal((await f.request('/dau', { method: 'POST', cookie: 'it', body: emptyCounts })).status, 200);

  const atLimit = dauSnapshot();
  atLimit.installedCounts = {};
  for (let i = 0; i < 500; i++) atLimit.installedCounts[`skill-${i}`] = { workspaceUsers: i, marketBaseline: 0 };
  assert.equal((await f.request('/dau', { method: 'POST', cookie: 'it', body: atLimit })).status, 200);
});
