import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { topbarHandler, topbarState } from '../dist/main/topbar.js';

const base = { connection: 'connected', canRevoke: true, allowedRoots: [],
  desktopControlEnabled: false, controlling: false, platform: 'macOS' };
const state = patch => topbarState({ ...base, ...patch }, 'WorkPartner');

test('all access states map to their label, style and action without exposing directory paths', () => {
  const cases = [
    [{ canRevoke: false }, 'signed-out', '本机访问设置'],
    [{}, 'connected', '本机访问 · 未授权目录'],
    [{ allowedRoots: ['/private/one'] }, 'connected', '本机访问 · 已授权 1 个目录'],
    [{ allowedRoots: ['/private/one', '/private/two'] }, 'connected', '本机访问 · 已授权 2 个目录'],
    [{ desktopControlEnabled: true }, 'connected', '本机访问 · 桌面操控已开'],
    [{ desktopControlEnabled: true, allowedRoots: ['/private/one'] }, 'connected', '本机访问 · 桌面操控已开'],
    [{ connection: 'paused' }, 'paused', '本机访问 · 已暂停'],
    [{ connection: 'offline' }, 'offline', '本机访问 · 离线'],
    [{ connection: 'connecting' }, 'connecting', '本机访问 · 连接中'],
    [{ connection: 'revoked', canRevoke: false }, 'revoked', '本机访问 · 需重新登录']
  ];
  for (const [patch, style, label] of cases) {
    const view = state(patch);
    assert.equal(view.label, label);
    assert.equal(view.state, style);
    assert.equal(view.action, 'openSettings');
    assert.equal(view.brand, 'WorkPartner');
    assert.match(view.title, /⌘,/);
    assert.ok(!JSON.stringify(view).includes('/private'));
  }
  for (const connection of ['connected', 'connecting', 'offline', 'revoked', 'paused']) {
    const view = state({ connection, controlling: true, canRevoke: false });
    assert.equal(view.state, 'controlling');
    assert.equal(view.label, '正在操控桌面 · 点击急停');
    assert.equal(view.action, 'emergencyStop');
    assert.match(view.title, /立即停止/);
  }
  const command = state({ commandRunning: true, controlling: false });
  assert.equal(command.state, 'controlling');
  assert.equal(command.label, '正在执行本机命令 · 点击急停');
  assert.equal(command.action, 'emergencyStop');
  for (const platform of ['Windows', 'Linux']) assert.match(state({ platform }).title, /Ctrl\+,/);
});

test('toolbar IPC accepts only its live local main frame, known actions and zero arguments', () => {
  const url = 'file:///app/topbar/index.html';
  const owner = { mainFrame: { url }, getURL: () => url, isDestroyed: () => false };
  const page = { mainFrame: { url: 'https://desk.example.org/' } };
  const calls = [];
  const current = state({});
  const handle = topbarHandler(owner, url, { read: () => { calls.push('read'); return current; },
    openSettings: () => calls.push('settings'), emergencyStop: () => calls.push('stop') });
  const event = { sender: owner, senderFrame: owner.mainFrame };
  const invalid = [{ sender: page, senderFrame: page.mainFrame }, { ...event, sender: page },
    { ...event, senderFrame: { url } }, { ...event, senderFrame: null }];
  for (const action of ['read', 'openSettings', 'emergencyStop']) {
    for (const bad of invalid) assert.equal(handle(bad, action), undefined);
    assert.equal(handle(event, action, true), undefined);
    owner.mainFrame.url = url + '#fake';
    assert.equal(handle(event, action), undefined);
    owner.mainFrame.url = url;
    owner.getURL = () => 'about:blank';
    assert.equal(handle(event, action), undefined);
    owner.getURL = () => url;
    owner.isDestroyed = () => true;
    assert.equal(handle(event, action), undefined);
    owner.isDestroyed = () => false;
  }
  for (const action of ['unknown', '__proto__', 'constructor', null, {}]) assert.equal(handle(event, action), undefined);
  assert.deepEqual(calls, []);
  assert.equal(handle(event, 'read'), current);
  handle(event, 'openSettings');
  handle(event, 'emergencyStop');
  assert.deepEqual(calls, ['read', 'settings', 'stop']);
});

test('sandbox preload exposes only named topbar actions to main frames and strips IPC event objects', async () => {
  const source = readFileSync(new URL('../dist/preload/topbar-preload.cjs', import.meta.url), 'utf8');
  let api, subscription;
  const messages = [];
  const electron = {
    contextBridge: { exposeInMainWorld: (name, value) => { assert.equal(name, 'wpTopbar'); api = value; } },
    ipcRenderer: { invoke: (...args) => { messages.push(args); return Promise.resolve(state({})); },
      send: (...args) => messages.push(args), on: (name, fn) => { assert.equal(name, 'wp-topbar-state'); subscription = fn; } }
  };
  const run = isMainFrame => runInNewContext(source, { exports: {}, process: { isMainFrame },
    require: name => { assert.equal(name, 'electron'); return electron; } });
  run(false);
  assert.equal(api, undefined);
  run(true);
  assert.deepEqual(Object.keys(api).sort(), ['emergencyStop', 'onState', 'openSettings', 'read']);
  await api.read('ignored');
  api.openSettings('ignored');
  api.emergencyStop('ignored');
  assert.deepEqual(messages, [['wp-topbar-read'], ['wp-topbar-open-settings'], ['wp-topbar-emergency-stop']]);
  let received;
  api.onState((...args) => { received = args; });
  const view = state({ controlling: true });
  subscription({ sender: 'privileged' }, view);
  assert.deepEqual(received, [view]);
});

test('renderer pulls initial state, renders literal text, switches click action and ignores stale read replies', async () => {
  const source = readFileSync(new URL('../dist/topbar/topbar.js', import.meta.url), 'utf8');
  const elements = Object.fromEntries(['brand', 'label', 'gear', 'access'].map(id => [id,
    { dataset: {}, toggleAttribute(name, value) { this[name] = value; }, addEventListener(name, fn) { this[name] = fn; } }]));
  let push, resolve;
  const calls = [];
  runInNewContext(source, {
    document: { getElementById: id => elements[id] },
    window: { wpTopbar: { onState: fn => { push = fn; }, read: () => new Promise(done => { resolve = done; }),
      openSettings: () => calls.push('settings'), emergencyStop: () => calls.push('stop') } }
  });
  elements.access.click();
  push({ ...state({ controlling: true }), brand: '<img src=x>' });
  elements.access.click();
  resolve(state({}));
  await Promise.resolve();
  assert.equal(elements.access.dataset.state, 'controlling');
  assert.equal(elements.label.textContent, '正在操控桌面 · 点击急停');
  assert.equal(elements.brand.textContent, '<img src=x>');
  assert.equal(elements.gear.hidden, true);
  push(state({ allowedRoots: ['one', 'two'] }));
  assert.equal(elements.label.textContent, '本机访问 · 已授权 2 个目录');
  assert.equal(elements.gear.hidden, false);
  assert.match(elements.access.title, /⌘,/);
  elements.access.click();
  assert.deepEqual(calls, ['settings', 'stop', 'settings']);
});

test('built topbar ships a strict local-only CSP and accessible light/dark emergency styling', () => {
  const html = readFileSync(new URL('../dist/topbar/index.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../dist/topbar/topbar.css', import.meta.url), 'utf8');
  for (const rule of ["default-src 'none'", "script-src 'self'", "style-src 'self'", "base-uri 'none'",
    "form-action 'none'", "frame-src 'none'", "object-src 'none'", "connect-src 'none'"]) assert.ok(html.includes(rule));
  assert.doesNotMatch(html, /unsafe-inline|https?:|\sonclick=/);
  for (const style of ['prefers-color-scheme: dark', 'prefers-reduced-motion: reduce', 'focus-visible', 'height: 36px',
    '[data-state=controlling]', '[data-state=connected]', '[data-state=revoked]', '[data-state=offline]', '[data-state=connecting]'])
    assert.ok(css.includes(style));
});
