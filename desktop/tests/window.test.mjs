import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const fixture = new URL('./fixtures/window-electron.mjs', import.meta.url).href;
register('data:text/javascript,' + encodeURIComponent(`
  export async function resolve(specifier, context, next) {
    if (specifier === 'electron') return { url: ${JSON.stringify(fixture)}, shortCircuit: true };
    if (specifier === './build-mode.js') return { url: 'data:text/javascript,export const testMode = true', shortCircuit: true };
    return next(specifier, context);
  }
`), import.meta.url);
const { app, net, session } = await import('./fixtures/window-electron.mjs');
const { createWindow, TOPBAR_HEIGHT } = await import('../dist/main/window.js');
const { permissions } = await import('../dist/main/session.js');
const brand = { defaultGatewayUrl: 'https://desk.example.org', previewHost: 'preview.example.org',
  loginOrigins: [], displayName: 'WorkPartner' };
const barURL = new URL('../dist/topbar/index.html', import.meta.url).href;
const offlineURL = new URL('../dist/main/offline.html', import.meta.url).href;
function setup(t, bounds) {
  app.userData = mkdtempSync(join(tmpdir(), 'wp-window-unit-'));
  const dir = app.userData;
  if (bounds) writeFileSync(join(dir, 'window.json'), JSON.stringify(bounds));
  let view = { state: 'signed-out', label: '本机访问设置' }, gateway = 0;
  const calls = [];
  const result = createWindow(brand, () => gateway++, { read: () => view,
    openSettings: () => calls.push('settings'), emergencyStop: () => calls.push('stop') });
  t.after(() => { if (!result.win.isDestroyed()) result.win.destroy(); rmSync(dir, { recursive: true, force: true }); net.online = true; });
  return { ...result, dir, calls, gateway: () => gateway, setState: next => { view = next; result.updateTopbar(next); } };
}

test('main window separates toolbar preferences, session, resources, IPC and page layout', t => {
  const { win, page, calls } = setup(t);
  const bar = win.webContents;
  assert.notEqual(page, bar);
  assert.equal(TOPBAR_HEIGHT, 36);
  assert.equal(win.options.show, false);
  for (const wc of [bar, page]) {
    assert.equal(wc.prefs.sandbox, true);
    assert.equal(wc.prefs.contextIsolation, true);
    assert.equal(wc.prefs.nodeIntegration, false);
    assert.equal(wc.prefs.nodeIntegrationInSubFrames, false);
    assert.equal(wc.prefs.offscreen, true);
    assert.equal(wc.prefs.disableDialogs, true);
    assert.deepEqual(wc.popup(), { action: 'deny' });
  }
  assert.match(bar.prefs.preload, /topbar-preload.cjs$/);
  assert.match(page.prefs.preload, /shell-preload.cjs$/);
  assert.deepEqual(page.prefs.additionalArguments, ['--wp-version=0.3.0']);
  assert.notEqual(bar.session, page.session);
  assert.equal(page.session, session.defaultSession);
  assert.equal(bar.getURL(), barURL);
  assert.equal(bar.session.check(), false);
  for (const [url, cancel] of [[barURL, false], [new URL('topbar.js', barURL).href, false],
    [brand.defaultGatewayUrl, true], [offlineURL, true]])
    bar.session.webRequest.filter({ url }, result => assert.equal(result.cancel, cancel));
  const view = win.contentView.children[0];
  assert.deepEqual(view.bounds, { x: 0, y: 36, width: 1160, height: 764 });
  win.size = [800, 500]; win.emit('resize');
  assert.deepEqual(view.bounds, { x: 0, y: 36, width: 800, height: 464 });
  win.size = [600, 20]; win.emit('resize');
  assert.equal(view.bounds.height, 0);
  assert.equal(page.ipc.handlers.has('wp-topbar-read'), false);
  bar.ipc.emit('wp-topbar-open-settings', { sender: page, senderFrame: page.mainFrame });
  bar.ipc.emit('wp-topbar-emergency-stop', { sender: bar, senderFrame: { url: barURL } });
  assert.deepEqual(calls, []);
  bar.ipc.emit('wp-topbar-open-settings', { sender: bar, senderFrame: bar.mainFrame });
  bar.ipc.emit('wp-topbar-emergency-stop', { sender: bar, senderFrame: bar.mainFrame });
  assert.deepEqual(calls, ['settings', 'stop']);
  for (const name of ['will-navigate', 'will-frame-navigate', 'will-redirect']) {
    let denied = false;
    bar.emit(name, { url: brand.defaultGatewayUrl, isMainFrame: true, preventDefault: () => { denied = true; } });
    assert.ok(denied);
  }
});

test('topbar first load catches pending changes; pushes require a loaded live local document', t => {
  const { win, setState } = setup(t);
  const bar = win.webContents;
  const next = { state: 'controlling', label: '正在操控桌面 · 点击急停' };
  setState(next);
  assert.deepEqual(bar.sent, []);
  assert.equal(bar.ipc.handlers.get('wp-topbar-read')({ sender: bar, senderFrame: bar.mainFrame }), next);
  bar.emit('did-finish-load');
  assert.deepEqual(bar.sent, [['wp-topbar-state', next]]);
  setState(next);
  assert.equal(bar.sent.length, 2);
  bar.emit('did-start-loading'); setState(next);
  assert.equal(bar.sent.length, 2);
  bar.mainFrame.url = 'about:blank'; bar.emit('did-finish-load'); setState(next);
  assert.equal(bar.sent.length, 2);
  win.destroy(); setState(next);
  assert.equal(bar.sent.length, 2);
});

test('page owns navigation, gateway callbacks, offline IPC and recovery while the toolbar stays loaded', async t => {
  const { win, page, navigate, probe, gateway } = setup(t);
  const bar = win.webContents;
  navigate(brand.defaultGatewayUrl + '/chat');
  page.emit('did-finish-load');
  assert.equal(gateway(), 1);
  page.ipc.emit('wp-offline', { sender: bar, senderFrame: page.mainFrame });
  assert.equal(page.getURL(), brand.defaultGatewayUrl + '/chat');
  page.emit('did-fail-load', {}, -3, '', '', true);
  assert.equal(page.getURL(), brand.defaultGatewayUrl + '/chat');
  page.emit('did-fail-load', {}, -105, '', '', false);
  assert.equal(page.getURL(), brand.defaultGatewayUrl + '/chat');
  page.ipc.emit('wp-offline', { sender: page, senderFrame: page.mainFrame });
  assert.equal(page.getURL(), offlineURL);
  assert.equal(bar.getURL(), barURL);
  await probe();
  assert.equal(page.getURL(), brand.defaultGatewayUrl + '/');
  net.online = false;
  await probe();
  assert.equal(page.getURL(), offlineURL);
  let prevented = false;
  page.emit('will-frame-navigate', { url: 'about:blank#retry', isMainFrame: true,
    preventDefault: () => { prevented = true; } });
  assert.ok(prevented);
  assert.equal(page.getURL(), brand.defaultGatewayUrl + '/');
  assert.equal(bar.getURL(), barURL);
  win.destroy();
  assert.ok(page.isDestroyed());
  assert.deepEqual(page.closeOptions, { waitForBeforeUnload: false });
  navigate(brand.defaultGatewayUrl + '/after-close');
  await probe();
  assert.equal(page.getURL(), brand.defaultGatewayUrl + '/');
});

test('window bounds still persist and restore with toolbar height contained inside content bounds', async t => {
  const bounds = { x: 40, y: 50, width: 900, height: 700 };
  const { win, dir } = setup(t, bounds);
  assert.equal(win.options.width, 900);
  assert.equal(win.options.x, 40);
  win.size = [1000, 750]; win.emit('resize');
  await delay(350);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'window.json'), 'utf8')), { x: 40, y: 50, width: 1000, height: 750 });
});

test('clipboard and microphone permissions trust only the gateway page, never the toolbar or previews', t => {
  const { win, page, navigate } = setup(t);
  navigate(brand.defaultGatewayUrl + '/');
  permissions(session.defaultSession, brand.defaultGatewayUrl, page);
  for (const permission of ['clipboard-sanitized-write', 'notifications', 'media']) {
    const details = { isMainFrame: true, mediaType: 'audio' };
    assert.equal(session.defaultSession.check(page, permission, brand.defaultGatewayUrl, details), true);
    assert.equal(session.defaultSession.check(win.webContents, permission, brand.defaultGatewayUrl, details), false);
    assert.equal(session.defaultSession.check(page, permission, 'https://preview.example.org', details), false);
    assert.equal(session.defaultSession.check(page, permission, brand.defaultGatewayUrl, { ...details, isMainFrame: false }), false);
  }
  assert.equal(session.defaultSession.check(page, 'media', brand.defaultGatewayUrl, { isMainFrame: true, mediaType: 'video' }), false);
});
