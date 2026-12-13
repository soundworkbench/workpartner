import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { HelperSettings } from '../dist/main/helper-settings.js';
import { DesktopRelay, retryDelay } from '../dist/main/relay.js';
import { DesktopAuth } from '../dist/main/auth.js';
import { mockGateway } from './mock-gateway.mjs';

async function until(f, ms = 3500) {
  const end = performance.now() + ms;
  while (!f()) {
    if (performance.now() >= end) assert.fail('condition timed out');
    await delay(10);
  }
}
function device(t, gateway, options = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(process.platform === 'darwin' ? '/tmp' : os.tmpdir(), 'desktop-ws-')));
  const store = path.join(base, 'store'), root = path.join(base, 'shared');
  fs.mkdirSync(store);
  fs.mkdirSync(root);
  let relay, token = gateway.token;
  const state = { revoked: 0, refreshes: 0, status: '' };
  const auth = {
    token: () => token,
    refresh: async () => {
      state.refreshes++;
      return options.renew?.() ?? false;
    },
    markRevoked: () => {
      state.revoked++;
      token = undefined;
    }
  };
  const settings = new HelperSettings(store, async () => root, () => relay.settingsChanged());
  if (!options.auth) settings.bindAccount('account-a');
  relay = new DesktopRelay({
    origin: gateway.origin, appVersion: '0.3.0', loopbackTest: true, settings,
    auth: options.auth || auth, run: options.run, commandRunning: options.commandRunning,
    status: s => { state.status = s; }
  });
  t.after(async () => {
    await relay.stop('app_quit');
    fs.rmSync(base, { recursive: true, force: true });
  });
  return { relay, settings, state, store, root, online: () => until(() => relay.state === '本机助手已连接') };
}

test('handshake, heartbeat, activity, state and routing of all four tools', async t => {
  const gw = await mockGateway(t), a = device(t, gw), b = device(t, gw);
  assert.deepEqual(gw.call('desktop_list_devices').data, { count: 0, devices: [] });
  a.settings.setDeviceName('工作台');
  await a.online();
  b.relay.connect();
  await b.online();
  const entry = gw.devices.get(a.settings.deviceId), req = gw.attempts[0];
  assert.equal(req.url, '/_wp/desktop/ws');
  assert.equal(req.version, '1');
  assert.equal(req.id, entry.deviceId);
  assert.equal(req.platform, process.platform);
  assert.equal(req.app, '0.3.0');
  assert.ok(req.headers.includes('authorization'));
  assert.equal(entry.deviceName, '工作台');
  assert.deepEqual(entry.capabilities, ['fs.read', 'fs.write']);
  assert.deepEqual(entry.allowedRoots, []);
  const pong = once(entry.ws, 'pong');
  entry.ws.ping();
  await pong;
  a.relay.active();
  a.relay.active();
  await until(() => entry.activeUpdates === 1);
  assert.equal((await gw.call('desktop_list_dir', { path: a.root, device_id: entry.deviceId })).error.code, 'NO_ALLOWED_ROOTS');
  a.settings.setPreferred(true);
  await a.settings.addDirectory();
  await until(() => entry.preferred && entry.allowedRoots.length === 1);
  assert.equal(gw.call('desktop_list_devices').data.count, 2);
  const content = 'content-' + randomUUID();
  fs.writeFileSync(path.join(a.root, 'notes'), content);
  assert.equal((await gw.call('desktop_list_dir', { path: a.root })).data.entries[0].name, 'notes');
  assert.equal((await gw.call('desktop_read_file', { path: path.join(a.root, 'notes') })).data.content, content);
  assert.equal((await gw.call('desktop_search_files', { query: content, mode: 'content' })).data.matches[0].snippet, content);
  assert.equal((await gw.call('desktop_search_files', { query: 'notes', device_id: b.settings.deviceId })).error.code, 'NO_ALLOWED_ROOTS');
  assert.equal((await gw.call('desktop_unknown', {})).error.code, 'TOOL_NOT_SUPPORTED');
  const audit = fs.readFileSync(path.join(a.store, 'logs', fs.readdirSync(path.join(a.store, 'logs'))[0]), 'utf8');
  assert.ok(!audit.includes(content) && !audit.includes(gw.token));
  assert.ok(audit.trim().split('\n').some(line => JSON.parse(line).decision === 'rejected'));
  a.settings.removeDirectory(a.root);
  await until(() => entry.allowedRoots.length === 0);
  const closed = once(entry.ws, 'close');
  a.settings.setPaused(true);
  const [code, reason] = await closed;
  assert.equal(code, 1000);
  assert.equal(reason.toString(), 'helper_paused');
  assert.equal(gw.call('desktop_list_devices').data.count, 1);
  a.settings.setPaused(false);
  await a.online();
});

test('actual local deadline, frame overflow, four in-flight calls, cancellation and disconnect', async t => {
  const gw = await mockGateway(t), real = device(t, gw);
  gw.ack.maxFrameBytes = 1048576; // A smaller negotiated limit must still be honored.
  await real.settings.addDirectory();
  await real.online();
  const d = gw.devices.get(real.settings.deviceId);
  const slow = await gw.request(d, 'desktop_search_files', { query: 'x' }, 1, 1000).result;
  assert.equal(slow.error.code, 'TOOL_TIMEOUT');
  assert.equal(slow.error.retryable, true);
  fs.writeFileSync(path.join(real.root, 'escaped'), '\u0001'.repeat(262144));
  const large = await gw.call('desktop_read_file', { path: path.join(real.root, 'escaped'), max_bytes: 262144, device_id: d.deviceId });
  assert.equal(large.error.code, 'PAYLOAD_TOO_LARGE');
  assert.equal(large.error.retryable, false);
  const active = new Set();
  const other = device(t, gw, {
    run: (job, signal) => new Promise((resolve, reject) => {
      active.add(signal);
      signal.addEventListener('abort', () => {
        active.delete(signal);
        reject(signal.reason);
      }, { once: true });
    })
  });
  other.relay.connect();
  await other.online();
  const peer = gw.devices.get(other.settings.deviceId);
  const jobs = Array.from({ length: 4 }, () => gw.request(peer, 'desktop_search_files', { query: 'x' }, 15000, 300));
  await until(() => active.size === 4);
  const denied = await Promise.all(Array.from({ length: 12 }, () => gw.request(peer, 'desktop_list_dir', {}).result));
  assert.ok(denied.every(response => response.error.code === 'CONCURRENCY_LIMIT_EXCEEDED'));
  const logs = path.join(other.store, 'logs');
  const audit = fs.readFileSync(path.join(logs, fs.readdirSync(logs)[0]), 'utf8').trim().split('\n');
  assert.equal(audit.filter(line => JSON.parse(line).errorCode === 'CONCURRENCY_LIMIT_EXCEEDED').length, 1);
  await Promise.all(jobs.map(async j => assert.equal((await j.result).error.code, 'TOOL_TIMEOUT')));
  await until(() => active.size === 0);
  assert.ok(jobs.every(j => !gw.replies.includes(j.reqId)));
  const last = gw.request(peer, 'desktop_search_files', { query: 'x' });
  await until(() => active.size === 1);
  peer.ws.terminate();
  assert.equal((await last.result).error.code, 'DEVICE_DISCONNECTED');
  await until(() => active.size === 0);
});

test('network loss backs off, system wake retries promptly and binary frames are rejected', async t => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map(n => retryDelay(n, () => 0.5)), [1000, 2000, 4000, 8000, 15000, 30000, 30000]);
  assert.equal(retryDelay(0, () => 0), 800);
  assert.equal(retryDelay(0, () => 1), 1200);
  const gw = await mockGateway(t), a = device(t, gw);
  a.relay.connect();
  await a.online();
  let d = gw.devices.get(a.settings.deviceId);
  const start = Date.now();
  d.ws.terminate();
  await until(() => gw.attempts.length === 2);
  assert.ok(Date.now() - start >= 780);
  await a.online();
  d = gw.devices.get(a.settings.deviceId);
  const closed = once(d.ws, 'close');
  d.ws.send(Buffer.from('x'));
  assert.equal((await closed)[0], 4004);
  await until(() => a.relay.state.includes('等待重连'));
  a.relay.wake();
  await a.online();
  d = gw.devices.get(a.settings.deviceId);
  const over = once(d.ws, 'close');
  d.ws.send('x'.repeat(4194305));
  assert.equal((await over)[0], 1009);
});

test('revocation, replacement, admission and incompatible protocol stop reconnecting', async t => {
  const gw = await mockGateway(t);
  for (const [code, reason, status] of [[4001, 'token_revoked', '失效'], [4002, 'replaced_by_new_connection', '接替'],
  [4003, 'not_admitted', '未开通'], [4004, 'unsupported_protocol', '升级']]) {
    const a = device(t, gw);
    a.relay.connect();
    await a.online();
    const count = gw.attempts.length;
    gw.devices.get(a.settings.deviceId).ws.close(code, reason);
    await until(() => a.relay.state.includes(status));
    a.relay.wake();
    a.relay.connect();
    await delay(25);
    assert.equal(gw.attempts.length, count);
    assert.equal(a.state.revoked, Number(code === 4001));
  }
});
test('upgrade failures, expired token refresh budget and legacy gateway probing', async t => {
  const gw = await mockGateway(t);
  for (const [status, text] of [[403, '未开通'], [426, '升级'], [429, '上限'], [404, '暂不支持'], [405, '暂不支持'], [501, '暂不支持']]) {
    gw.reject = status;
    const a = device(t, gw);
    a.relay.connect();
    await until(() => a.relay.state.includes(text));
    const count = gw.attempts.length;
    a.relay.connect();
    await delay(20);
    assert.equal(gw.attempts.length, count);
    gw.reject = 0;
    a.relay.wake();
    if (status === 403 || status === 429) {
      await delay(20);
      assert.equal(gw.attempts.length, count);
    } else await a.online();
    await a.relay.stop('app_quit');
  }
  const a = device(t, gw, {
    renew: () => {
      gw.reject = 0;
      return true;
    }
  });
  gw.reject = 401;
  a.relay.connect();
  await a.online();
  gw.devices.get(a.settings.deviceId).ws.close(4001, 'token_expired');
  await until(() => a.relay.canRetry);
  assert.equal(a.relay.connection, 'offline');
  assert.equal(a.state.revoked, 0);
  assert.equal(a.state.refreshes, 1);
  await a.relay.stop('app_quit');
  const b = device(t, gw, { renew: () => { throw new Error('network unavailable'); } });
  b.relay.connect();
  await b.online();
  gw.devices.get(b.settings.deviceId).ws.close(4001, 'token_expired');
  await until(() => b.relay.canRetry);
  assert.equal(b.relay.connection, 'offline');
  assert.equal(b.state.revoked, 0);
  assert.equal(b.state.refreshes, 1);
  await b.online();
  assert.equal(b.state.revoked, 0);
});
test('real auth isolates account grants across logout, login and subsequent revocation', async t => {
  const gw = await mockGateway(t);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-revoked-')), file = path.join(base, 'desktop-token.enc');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const encrypted = new Map();
  let sid = randomUUID();
  const first = sid;
  let minted = 0, all = 0;
  const vault = {
    isEncryptionAvailable: () => true,
    encryptString: s => {
      const handle = randomUUID();
      encrypted.set(handle, s);
      return Buffer.from(handle);
    },
    decryptString: b => encrypted.get(b.toString())
  };
  const io = {
    cookie: async () => sid, authorize: async url => {
      const q = new URL(url).searchParams, cb = new URL(q.get('redirect_uri'));
      cb.searchParams.set('state', q.get('state'));
      cb.searchParams.set('code', randomUUID());
      return { status: 302, location: cb.href };
    }, fetch: async (url, opts) => {
      if (url.endsWith('/me')) return Response.json({ union_id: sid });
      if (url.endsWith('/revoke-all')) {
        assert.ok(opts.headers.Authorization === 'Bearer ' + gw.token);
        all++;
        for (const d of gw.devices.values()) d.ws.close(4001, 'token_revoked');
        return Response.json({});
      }
      minted++;
      return Response.json({ access_token: gw.token, user: { union_id: sid }, expires_at: new Date(Date.now() + 86400000).toISOString() });
    }
  };
  const auth = new DesktopAuth('https://example.com', file, vault, io, () => {}, undefined,
    (state, unionId) => a.relay.credentialsChanged(state, unionId));
  const a = device(t, gw, { auth });
  await auth.sync();
  await a.online();
  await a.settings.addDirectory();
  a.settings.setPreferred(true);
  await until(() => gw.devices.get(a.settings.deviceId).preferred);
  assert.deepEqual(gw.devices.get(a.settings.deviceId).allowedRoots, [a.root]);
  assert.equal(fs.readFileSync(path.join(a.store, 'helper-config.json'), 'utf8').includes(first), false);
  const closed = once(gw.devices.get(a.settings.deviceId).ws, 'close');
  auth.clear();
  assert.deepEqual(a.settings.grants(), []);
  const [code, why] = await closed;
  assert.equal(code, 1000);
  assert.equal(why.toString(), 'user_logout');
  assert.equal(all, 0);
  sid = randomUUID();
  let hello;
  gw.beforeAck = d => { hello = { roots: d.allowedRoots, preferred: d.preferred }; };
  await auth.sync();
  await a.online();
  assert.deepEqual(hello, { roots: [], preferred: false });
  assert.deepEqual(gw.devices.get(a.settings.deviceId).allowedRoots, []);
  assert.equal((await gw.call('desktop_read_file', { path: path.join(a.root, 'notes') })).error.code, 'NO_ALLOWED_ROOTS');
  await auth.revokeAll();
  await until(() => fs.existsSync(file + '.revoked'));
  assert.equal(all, 1);
  assert.equal(fs.existsSync(file), false);
  assert.equal(auth.token(), undefined);
  await new DesktopAuth('https://example.com', file, vault, io, () => { }).sync();
  assert.equal(minted, 2);
  sid = first;
  await auth.sync();
  await a.online();
  assert.deepEqual(hello, { roots: [a.root], preferred: true });
});


test('removing a grant aborts in-flight reads and reports the denial', async t => {
  const gw = await mockGateway(t);
  let started = false;
  const d = device(t, gw, {
    run: (_job, signal) => new Promise((resolve, reject) => {
      started = true;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    })
  });
  await d.settings.addDirectory();
  await d.online();
  const req = gw.request(gw.devices.get(d.settings.deviceId), 'desktop_read_file', { path: path.join(d.root, 'notes') });
  await until(() => started);
  d.settings.removeDirectory(d.root);
  assert.equal((await req.result).error.code, 'PATH_NOT_ALLOWED');
});

test('heartbeat control frames reset the 65 second client watchdog', async t => {
  const gw = await mockGateway(t), d = device(t, gw);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const firstHello = new Promise(resolve => { gw.beforeAck = resolve; });
  d.relay.connect();
  const { ws } = await firstHello;
  async function ping() {
    const pong = once(ws, 'pong');
    ws.ping();
    await pong;
  }
  await ping();
  t.mock.timers.tick(64000);
  await ping();
  t.mock.timers.tick(64999);
  assert.equal(ws.readyState, ws.OPEN);
  const closed = once(ws, 'close');
  t.mock.timers.tick(1);
  await closed;
  d.relay.stop('app_quit');
  t.mock.timers.reset();
});

test('a new connection with the same saved identity replaces the old one', async t => {
  const gw = await mockGateway(t), first = device(t, gw);
  first.relay.connect();
  await first.online();
  const second = new DesktopRelay({
    origin: gw.origin, loopbackTest: true, appVersion: '0.3.0', settings: first.settings,
    status: () => {}, auth: { token: () => gw.token, refresh: async () => false, markRevoked: () => {} }
  });
  t.after(() => second.stop('app_quit'));
  second.connect();
  await until(() => second.state.includes('已连接') && first.relay.state.includes('接替'));
  first.relay.wake();
  first.relay.connect();
  assert.equal(gw.attempts.length, 2);
  assert.equal(gw.call('desktop_list_devices').data.count, 1);
});

test('handshake resets back off normally both before and after negotiation', async t => {
  const gw = await mockGateway(t), d = device(t, gw);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  gw.resetHandshake = true;
  d.relay.connect();
  async function normalRetry(recover) {
    await until(() => d.relay.state.includes('等待重连'));
    const count = gw.attempts.length;
    t.mock.timers.tick(799);
    assert.equal(gw.attempts.length, count);
    recover();
    t.mock.timers.tick(30000);
    await d.online();
    assert.equal(gw.attempts.length, count + 1);
  }
  await normalRetry(() => { gw.resetHandshake = false; });
  for (const rejection of ['reset', 404, 426]) {
    gw.resetHandshake = rejection === 'reset';
    gw.reject = gw.resetHandshake ? 0 : rejection;
    d.relay.wake();
    await normalRetry(() => { gw.resetHandshake = false; gw.reject = 0; });
  }
});

test('confirmed unsupported handshakes and device limits retry after ten minutes', async t => {
  const gw = await mockGateway(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  for (const [status, text] of [[404, '暂不支持'], [426, '升级'], [429, '上限']]) {
    const d = device(t, gw);
    gw.reject = status;
    d.relay.connect();
    await until(() => d.relay.state.includes(text));
    assert.equal(d.relay.connection, 'offline');
    assert.equal(d.relay.canRetry, false);
    assert.match(d.relay.state, /600 秒/);
    const count = gw.attempts.length;
    gw.reject = 0;
    t.mock.timers.tick(300000);
    if (status === 429) {
      d.relay.wake();
      d.settings.setPaused(true);
      d.settings.setPaused(false);
      d.relay.wake();
    }
    t.mock.timers.tick(299999);
    if (status === 429) d.relay.wake();
    await delay(15);
    assert.equal(gw.attempts.length, count);
    t.mock.timers.tick(1);
    await d.online();
    await d.relay.stop('app_quit');
  }
});

test('a backlogged connection drops its next frame and reconnects on normal backoff', async t => {
  const gw = await mockGateway(t), d = device(t, gw, { run: async () => ({ content: 'x'.repeat(2048) }) });
  d.relay.connect();
  await d.online();
  const peer = gw.devices.get(d.settings.deviceId);
  // Model the transport's queued bytes deterministically, independent of OS socket buffers.
  Object.defineProperty(d.relay.ws, 'bufferedAmount', { value: 4 * 1048576 - 1024 });
  const req = gw.request(peer, 'desktop_read_file', {});
  assert.equal((await req.result).error.code, 'DEVICE_DISCONNECTED');
  assert.ok(!gw.replies.includes(req.reqId));
  await until(() => d.relay.state.includes('等待重连'));
  await d.online();
  assert.equal(gw.attempts.length, 2);
});

test('a revocation persistence exception leaves the relay stopped and updates status', async t => {
  const gw = await mockGateway(t);
  const d = device(t, gw, { auth: {
    token: () => gw.token, refresh: async () => false, markRevoked: () => { throw new Error(); }
  } });
  d.relay.connect();
  await d.online();
  gw.devices.get(d.settings.deviceId).ws.close(4001, 'token_revoked');
  await until(() => d.state.status.includes('保存失败'));
  assert.equal(d.relay.connection, 'revoked');
  d.relay.wake();
  d.relay.connect();
  await delay(20);
  assert.equal(gw.attempts.length, 1);
});

test('a paused device keeps its grants across restart and never retries until resumed', async t => {
  const gw = await mockGateway(t), d = device(t, gw);
  await d.settings.addDirectory();
  await d.online();
  gw.devices.get(d.settings.deviceId).ws.terminate();
  await until(() => d.relay.canRetry);
  d.settings.setPaused(true);
  const saved = new HelperSettings(d.store, async () => undefined, () => restarted.settingsChanged());
  saved.bindAccount('account-a');
  const restarted = new DesktopRelay({ origin: gw.origin, loopbackTest: true, appVersion: '0.3.0', settings: saved,
    auth: { token: () => gw.token, refresh: async () => false, markRevoked() {} }, status() {} });
  t.after(() => restarted.stop('app_quit'));
  assert.equal(saved.snapshot().paused, true);
  assert.deepEqual(saved.snapshot().allowedRoots, [d.root]);
  for (const relay of [d.relay, restarted]) {
    relay.wake();
    relay.connect();
    relay.settingsChanged();
    assert.equal(relay.connection, 'paused');
  }
  await delay(1300);
  assert.equal(gw.attempts.length, 1);
  saved.setPaused(false);
  await until(() => restarted.connection === 'connected');
  assert.equal(gw.attempts.length, 2);
  assert.deepEqual(gw.devices.get(saved.deviceId).allowedRoots, [d.root]);
});

test('resuming a signed-out helper shows the signed-out state', async t => {
  const gw = await mockGateway(t);
  const d = device(t, gw, { auth: { token: () => undefined } });
  d.settings.setPaused(true);
  assert.equal(d.relay.connection, 'paused');
  d.settings.setPaused(false);
  assert.equal(d.relay.connection, 'offline');
  assert.equal(d.relay.state, '尚未登录');
  assert.equal(gw.attempts.length, 0);
});

test('each preferred toggle sends a state_update over the existing connection', async t => {
  const gw = await mockGateway(t), d = device(t, gw);
  d.relay.connect();
  await d.online();
  const peer = gw.devices.get(d.settings.deviceId);
  for (const preferred of [true, false]) {
    d.settings.setPreferred(preferred);
    await until(() => peer.preferred === preferred);
    assert.equal(gw.attempts.length, 1);
  }
});

test('desktop commands are single-flight and switch-off cancellation is race-free', async t => {
  const gw = await mockGateway(t), states = [], releases = [], d = device(t, gw, {
    commandRunning: running => states.push(running),
    run: (_job, signal) => new Promise((resolve, reject) => {
      releases.push(() => resolve({ exit_code: 0, command: '/bin/true', cwd: d.root }));
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    })
  });
  await d.settings.addDirectory(); d.settings.setDirectoryAccess(d.root, 'readwrite'); d.settings.setCommandExecEnabled(true);
  await d.online();
  const peer = gw.devices.get(d.settings.deviceId);
  const complete = gw.request(peer, 'desktop_run_command', { cwd: d.root, command: '/bin/true', args: [] });
  await until(() => states.length === 1);
  assert.deepEqual(states, [true]);
  assert.equal((await gw.request(peer, 'desktop_run_command', { cwd: d.root, command: '/bin/true', args: [] }).result).error.code, 'CONCURRENCY_LIMIT_EXCEEDED');
  releases.shift()();
  assert.equal((await complete.result).ok, true);
  await until(() => states.length === 2);
  assert.deepEqual(states, [true, false]);

  states.length = 0;
  const cancelled = gw.request(peer, 'desktop_run_command', { cwd: d.root, command: '/bin/true', args: [] });
  await until(() => states[0] === true);
  d.relay.emergencyStop();
  assert.equal((await cancelled.result).error.code, 'CANCELLED');
  await until(() => states.length === 2);
  assert.deepEqual(states, [true, false]);
  assert.equal(d.settings.snapshot().commandExecEnabled, false);

  d.settings.setCommandExecEnabled(true); states.length = 0;
  const disabled = gw.request(peer, 'desktop_run_command', { cwd: d.root, command: '/bin/true', args: [] });
  await until(() => states[0] === true);
  d.settings.setCommandExecEnabled(false);
  assert.equal((await disabled.result).error.code, 'CANCELLED');
  await until(() => states.length === 2);
  assert.deepEqual(states, [true, false]);
});
