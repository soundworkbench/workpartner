import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { mockGateway } from './mock-gateway.mjs';
import { DesktopRelay } from '../dist/main/relay.js';
import { DesktopControl } from '../dist/main/helper-cua.js';
import { createMacBackend } from '../dist/main/helper-cua-mac.js';
import { HelperSettings } from '../dist/main/helper-settings.js';
import { createMainToolRunner } from '../dist/main/helper-main-runner.js';
async function until(check) {
  const deadline = Date.now() + 3000;
  while (!check()) { assert.ok(Date.now() < deadline, 'condition timed out'); await delay(5); }
}
async function fixture(t, options = {}) {
  const gw = await mockGateway(t);
  const base = fs.realpathSync(fs.mkdtempSync(path.join(process.platform === 'darwin' ? '/tmp' : os.tmpdir(), 'wp-integration-')));
  const store = path.join(base, 'store'), root = path.join(base, 'shared');
  fs.mkdirSync(store); fs.mkdirSync(root);
  let relay, control;
  const settings = new HelperSettings(store, async () => root, () => { control?.sync(); relay?.settingsChanged(); });
  settings.bindAccount('integration');
  control = new DesktopControl({ settings, platform: 'darwin', permissions: () => ({ supported: true, accessibility: true, screen: true }),
    shortcut: () => true, active: () => {}, backend: async () => options.backend ?? { execute: async () => ({ windows: [] }) } });
  const run = createMainToolRunner(settings, { control, confirm: options.confirm ?? (async () => true), trash: async file => fs.renameSync(file, file + '.trashed') });
  relay = new DesktopRelay({ settings, origin: gw.origin, appVersion: '0.3.0', platform: 'darwin', loopbackTest: true,
    auth: { token: () => gw.token, refresh: async () => false, markRevoked() {} }, status() {}, run });
  t.after(async () => { control.dispose(); await relay.stop('app_quit'); fs.rmSync(base, { recursive: true, force: true }); });
  relay.connect(); await until(() => relay.connection === 'connected');
  const peer = gw.devices.get(settings.deviceId);
  return { gw, base, root, store, settings, relay, control, peer };
}
test('hello/state_update advertise writableRoots and capabilities dynamically over one connection', async t => {
  const f = await fixture(t), { settings, gw, peer, control } = f;
  assert.deepEqual(peer.capabilities, ['fs.read', 'fs.write']);
  assert.deepEqual(peer.writableRoots, []);
  await settings.addDirectory();
  await until(() => peer.allowedRoots.length === 1);
  assert.deepEqual(peer.writableRoots, []);
  const file = path.join(f.root, 'notes');
  assert.equal((await gw.call('desktop_write_file', { path: file, content: 'data' })).error.code, 'WRITE_ACCESS_DISABLED');
  settings.setDirectoryAccess(f.root, 'readwrite');
  await until(() => peer.writableRoots.length === 1);
  assert.deepEqual(peer.writableRoots, peer.allowedRoots);
  assert.equal((await gw.call('desktop_write_file', { path: file, content: 'data' })).ok, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'data');
  control.setEnabled(true);
  await until(() => peer.capabilities.includes('desktop.control'));
  assert.deepEqual((await gw.call('desktop_list_windows')).data, { windows: [] });
  control.setEnabled(false);
  await until(() => !peer.capabilities.includes('desktop.control'));
  settings.setDirectoryAccess(f.root, 'read');
  await until(() => !peer.writableRoots.length);
  assert.equal(gw.attempts.length, 1);
});
test('desktop RPCs honor window, drag and optional scroll coordinate parameters', async t => {
  const posted = [], windowFlags = [];
  const backend = createMacBackend({ platform: 'darwin',
    host: async () => ({ screen: { getAllDisplays: () => [{ bounds: { x: 0, y: 0, width: 1000, height: 800 } }] } }),
    getNative: () => ({
      windows: flags => { windowFlags.push(flags); return []; }, count: list => list.length, release() {},
      mouse: (_source, type, at) => ({ type, at }), integer() {},
      scroll: (...args) => ({ scroll: args }), post: (_tap, event) => posted.push(event)
    })
  });
  const f = await fixture(t, { backend });
  f.control.setEnabled(true);
  await until(() => f.peer.capabilities.includes('desktop.control'));
  for (const args of [{}, { include_minimized: false }, { include_minimized: true }]) {
    const response = await f.gw.call('desktop_list_windows', args);
    assert.equal(response.ok, true);
    assert.deepEqual(response.data, { windows: [] });
  }
  assert.deepEqual(windowFlags, [17, 17, 16]);
  assert.equal((await f.gw.call('desktop_list_windows', { include_minimized: 'true' })).error.code, 'INVALID_PARAMS');
  assert.equal((await f.gw.call('desktop_mouse_action', { action: 'drag', x: 1, y: 2, to_x: 30, to_y: 40 })).ok, true);
  assert.deepEqual(posted.at(-1), { type: 2, at: { x: 30, y: 40 } });
  posted.length = 0;
  assert.equal((await f.gw.call('desktop_mouse_action', { action: 'scroll', delta_y: -5000 })).ok, true);
  assert.deepEqual(posted, [{ scroll: [null, 0, 2, 'int32_t', -5000, 'int32_t', 0] }]);
  for (const args of [
    { action: 'drag', x: 1, y: 2, end_x: 30, end_y: 40 },
    { action: 'scroll', x: 1, delta_y: 1 }, { action: 'scroll', y: 2, delta_x: 1 },
    { action: 'scroll' }, { action: 'scroll', delta_y: 5001 },
    { action: 'scroll', x: 1000, y: 0, delta_y: 1 }
  ]) {
    assert.equal((await f.gw.call('desktop_mouse_action', args)).error.code, 'INVALID_PARAMS');
  }
  assert.equal(posted.length, 1);
});
test('emergency stop sends USER_STOPPED for in-flight and queued RPCs and removes desktop.control', async t => {
  let started = 0, steps = 0;
  const f = await fixture(t, { backend: { execute: async (_name, _args, check) => {
    started++; for (let i = 0; i < 100; i++) { check(); steps++; await delay(5); } return { ok: true };
  } } });
  f.control.setEnabled(true);
  await until(() => f.peer.capabilities.includes('desktop.control'));
  const calls = [f.gw.request(f.peer, 'desktop_mouse_action'), f.gw.request(f.peer, 'desktop_keyboard_action')];
  await until(() => started === 1 && f.control.jobs.size === 2);
  f.control.emergencyStop();
  const responses = await Promise.all(calls.map(call => call.result));
  assert.deepEqual(responses.map(r => r.error.code), ['USER_STOPPED', 'USER_STOPPED']);
  await until(() => !f.peer.capabilities.includes('desktop.control'));
  assert.equal(f.settings.snapshot().desktopControlEnabled, false);
  assert.equal(f.control.controlling, false);
  const count = steps; await delay(15); assert.equal(steps, count); assert.equal(started, 1);
  assert.equal((await f.gw.call('desktop_list_windows')).error.code, 'DESKTOP_CONTROL_DISABLED');
  const logs = fs.readdirSync(path.join(f.store, 'logs')).flatMap(name => fs.readFileSync(path.join(f.store, 'logs', name), 'utf8').trim().split('\n').map(JSON.parse));
  assert.ok(logs.some(row => row.decision === 'stopped' && row.errorCode === 'USER_STOPPED'));
});
test('4 MiB framing carries a large capture while still honoring a smaller hello_ack limit', async t => {
  const image = Buffer.alloc(1800000).toString('base64');
  const f = await fixture(t, { backend: { execute: async () => ({ mime_type: 'image/jpeg', image_base64: image }) } });
  f.control.setEnabled(true);
  const response = await f.gw.call('desktop_capture_screen');
  assert.equal(response.ok, true); assert.equal(response.data.image_base64.length, image.length);
  const logs = fs.readdirSync(path.join(f.store, 'logs')).map(name => fs.readFileSync(path.join(f.store, 'logs', name), 'utf8')).join('');
  assert.ok(!logs.includes(image.slice(0, 200)));
  f.gw.ack.maxFrameBytes = 65536;
  f.relay.wake(); await until(() => f.gw.attempts.length === 2 && f.relay.connection === 'connected');
  assert.equal((await f.gw.call('desktop_capture_screen')).error.code, 'PAYLOAD_TOO_LARGE');
});
test('timeout, gateway cancel, disconnect and pause invalidate pending native confirmations', async t => {
  for (const action of ['timeout', 'cancel', 'disconnect', 'pause']) await t.test(action, async t => {
    let answer, promptSignal;
    const f = await fixture(t, { confirm: (_request, signal) => { promptSignal = signal; return new Promise(resolve => { answer = resolve; }); } });
    await f.settings.addDirectory(); f.settings.setDirectoryAccess(f.root, 'readwrite');
    const file = path.join(f.root, 'notes'); fs.writeFileSync(file, 'before');
    const call = f.gw.request(f.peer, 'desktop_write_file', { path: file, content: 'after' }, action === 'timeout' ? 80 : 3000, 400);
    await until(() => !!answer);
    if (action === 'cancel') f.peer.ws.send(JSON.stringify({ type: 'rpc_cancel', reqId: call.reqId }));
    if (action === 'disconnect') f.peer.ws.terminate();
    if (action === 'pause') f.settings.setPaused(true);
    await until(() => promptSignal.aborted);
    answer(true);
    const result = await call.result;
    assert.equal(result.ok, false);
    assert.equal(result.error.code, action === 'pause' || action === 'disconnect' ? 'DEVICE_DISCONNECTED' : 'TOOL_TIMEOUT');
    await delay(10); assert.equal(fs.readFileSync(file, 'utf8'), 'before');
  });
});
