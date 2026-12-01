import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createMainToolRunner } from '../dist/main/helper-main-runner.js';
import { DesktopControl } from '../dist/main/helper-cua.js';
import { createMacBackend, macBackend } from '../dist/main/helper-cua-mac.js';
import { HelperSettings } from '../dist/main/helper-settings.js';
import { errorCode, ToolError } from '../dist/main/helper-errors.js';
const code = expected => e => errorCode(e) === expected;
function fixture(t, options = {}) {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-control-'));
  t.after(() => fs.rmSync(store, { recursive: true, force: true }));
  let control;
  const settings = new HelperSettings(store, async () => undefined, () => control?.sync());
  settings.bindAccount('operator');
  const permissions = { supported: true, accessibility: true, screen: true }, activity = [], shortcuts = [];
  control = new DesktopControl({ settings, platform: 'darwin', permissions: () => permissions,
    backend: async () => ({ execute: async () => ({ ok: true }) }), active: value => activity.push(value),
    shortcut: enabled => { shortcuts.push(enabled); return true; }, ...options });
  t.after(() => control.dispose());
  const run = (name = 'desktop_list_windows', args = {}, signal = new AbortController().signal) => control.execute(name, args, signal);
  return { settings, control, run, permissions, activity, shortcuts };
}
test('control defaults off, requires both permissions and a registered emergency shortcut', async t => {
  const f = fixture(t);
  await assert.rejects(f.run(), code('DESKTOP_CONTROL_DISABLED'));
  for (const kind of ['accessibility', 'screen']) {
    f.permissions[kind] = false;
    assert.throws(() => f.control.setEnabled(true), code('PERMISSION_REQUIRED'));
    assert.equal(f.settings.snapshot().desktopControlEnabled, false);
    f.permissions[kind] = true;
  }
  f.control.setEnabled(true);
  assert.deepEqual(await f.run(), { ok: true });
  f.permissions.screen = false;
  await assert.rejects(f.run(), code('PERMISSION_REQUIRED'));
  f.control.setEnabled(false);
  assert.deepEqual(f.activity, [true, false]);
  assert.deepEqual(f.shortcuts, [true, false]);
  const blocked = fixture(t, { shortcut: () => false });
  assert.throws(() => blocked.control.setEnabled(true), code('INTERNAL_ERROR'));
  assert.equal(blocked.settings.snapshot().desktopControlEnabled, false);
});
test('all four tools and enabling are unsupported on Windows/Linux without loading a backend', async t => {
  for (const platform of ['win32', 'linux']) {
    let loads = 0;
    const f = fixture(t, { platform, backend: async () => { loads++; throw Error('must not load'); } });
    for (const name of ['desktop_list_windows', 'desktop_capture_screen', 'desktop_mouse_action', 'desktop_keyboard_action']) {
      await assert.rejects(f.run(name), code('UNSUPPORTED_PLATFORM'));
      await assert.rejects(createMacBackend({ platform }).execute(name, {}, () => {}), code('UNSUPPORTED_PLATFORM'));
    }
    assert.throws(() => f.control.setEnabled(true), code('UNSUPPORTED_PLATFORM'));
    assert.equal(loads, 0);
  }
  if (process.platform !== 'darwin') await assert.rejects(macBackend.execute('desktop_list_windows', {}, () => {}), code('UNSUPPORTED_PLATFORM'));
});
test('emergency stop rejects in-flight and queued input and immediately disarms and clears activity', async t => {
  let steps = 0, started;
  const entered = new Promise(resolve => { started = resolve; });
  const f = fixture(t, { backend: async () => ({ execute: async (_name, _args, check) => {
    started(); for (let i = 0; i < 100; i++) { check(); steps++; await delay(2); } return { ok: true };
  } }) });
  f.control.setEnabled(true);
  const a = f.run('desktop_mouse_action'), b = f.run('desktop_keyboard_action');
  const rejected = [assert.rejects(a, code('USER_STOPPED')), assert.rejects(b, code('USER_STOPPED'))];
  await entered; f.control.emergencyStop(); const stoppedAt = steps;
  assert.equal(f.settings.snapshot().desktopControlEnabled, false);
  assert.equal(f.control.controlling, false);
  await Promise.all(rejected); await delay(10);
  assert.equal(steps, stoppedAt);
  assert.deepEqual(f.activity, [true, false]);
  assert.deepEqual(f.shortcuts, [true, false]);
  await assert.rejects(f.run(), code('DESKTOP_CONTROL_DISABLED'));
});
test('pause and account switch invalidate running control', async t => {
  for (const change of ['pause', 'account']) await t.test(change, async t => {
    let started;
    const entered = new Promise(resolve => { started = resolve; });
    const f = fixture(t, { backend: async () => ({ execute: async (_name, _args, check) => {
      started(); await delay(5); check(); return { ok: true };
    } }) });
    f.control.setEnabled(true);
    const rejected = assert.rejects(f.run(), code('USER_STOPPED'));
    await entered;
    if (change === 'pause') f.settings.setPaused(true); else f.settings.bindAccount('next-account');
    await rejected;
  });
});
function nativeFixture(onPost = () => {}) {
  const posted = [], released = [], unicode = [], flags = [];
  const native = {
    mouse: (_source, type, at, button) => ({ type, at, button }), keyboard: (_source, key, down) => ({ key, down }),
    scroll: (...args) => ({ scroll: args }), integer: (e, field, value) => { e[field] = value; },
    post: (_tap, e) => { posted.push(e); onPost(e); }, release: e => released.push(e),
    unicode: (e, count, bytes) => { unicode.push(bytes.toString('utf16le')); assert.equal(count * 2, bytes.length); },
    flags: (e, value) => flags.push(value)
  };
  const display = { id: 1, bounds: { x: 0, y: 0, width: 1000, height: 800 }, scaleFactor: 2 };
  const sources = [], requests = [];
  const host = async () => ({ screen: { getAllDisplays: () => [display], getPrimaryDisplay: () => display },
    desktopCapturer: { getSources: async args => { requests.push(args); return sources; } } });
  const backend = createMacBackend({ platform: 'darwin', host, getNative: () => native });
  return { backend, posted, released, unicode, flags, requests, sources };
}
test('mouse rejects off-screen points, posts click counts and releases a drag on stop', async () => {
  const f = nativeFixture(), run = (args, check = () => {}) => f.backend.execute('desktop_mouse_action', args, check);
  for (const args of [{ action: 'move', x: 1000, y: 0 }, { action: 'click', x: -1, y: 2 },
    { action: 'drag', x: 1, y: 1, to_x: 2000, to_y: 1 },
    { action: 'drag', x: 1, y: 1, end_x: 10, end_y: 10 },
    { action: 'drag', x: 1, y: 1, to_x: 10 },
    { action: 'drag', x: 1, y: 1, to_x: 10, to_y: 10, duration_ms: 100 },
    { action: 'scroll', x: 1, y: 1, delta_y: Infinity }]) {
    await assert.rejects(run(args), code('INVALID_PARAMS'));
  }
  assert.equal(f.posted.length, 0);
  await run({ action: 'double_click', x: 10, y: 20 });
  assert.deepEqual(f.posted.map(e => [e.type, e[1]]), [[1,1],[2,1],[1,2],[2,2]]);
  await run({ action: 'right_click', x: 10, y: 20 });
  assert.deepEqual(f.posted.slice(-2).map(e => [e.type, e.button]), [[3,1],[4,1]]);
  await run({ action: 'scroll', x: 10, y: 20, delta_y: -80, delta_x: 10 });
  assert.deepEqual([f.posted.at(-2).type, f.posted.at(-2).at], [5, { x: 10, y: 20 }]);
  assert.deepEqual(f.posted.at(-1).scroll, [null, 0, 2, 'int32_t', -80, 'int32_t', 10]);
  await run({ action: 'drag', x: 0, y: 0, to_x: 100, to_y: 100 });
  assert.deepEqual([f.posted.at(-1).type, f.posted.at(-1).at], [2, { x: 100, y: 100 }]);
  let stopped = false;
  const rejected = assert.rejects(run({ action: 'drag', x: 0, y: 0, to_x: 100, to_y: 100 }, () => {
    if (stopped) throw new ToolError('USER_STOPPED');
  }), code('USER_STOPPED'));
  await delay(5); stopped = true; await rejected;
  assert.equal(f.posted.at(-1).type, 2);
  assert.equal(f.posted.at(-2).type, 1);
  assert.equal(f.released.length, f.posted.length);
});
test('scroll accepts omitted coordinates and bounded nonzero integer deltas', async () => {
  const f = nativeFixture(), run = args => f.backend.execute('desktop_mouse_action', { action: 'scroll', ...args }, () => {});
  for (const args of [{}, { delta_x: 0, delta_y: 0 }, { x: 1, delta_y: 1 }, { y: 1, delta_y: 1 },
    { x: 1000, y: 0, delta_y: 1 }, { x: null, y: null, delta_y: 1 }]) {
    await assert.rejects(run(args), code('INVALID_PARAMS'));
  }
  for (const field of ['delta_x', 'delta_y']) {
    for (const value of [-5001, 5001, 0.5, '1', null, NaN, Infinity]) {
      await assert.rejects(run({ [field]: value }), code('INVALID_PARAMS'));
    }
  }
  assert.equal(f.posted.length, 0);
  for (const args of [{ delta_x: -5000 }, { delta_y: 5000 }]) {
    const count = f.posted.length;
    await run(args);
    assert.equal(f.posted.length, count + 1);
    assert.deepEqual(f.posted.at(-1).scroll, [null, 0, 2, 'int32_t', args.delta_y ?? 0, 'int32_t', args.delta_x ?? 0]);
  }
  assert.equal(f.released.length, f.posted.length);
});
test('window listing validates include_minimized, selects native flags and reports visibility', async () => {
  const calls = [], released = [];
  const windows = [true, false].map((visible, i) => ({
    kCGWindowNumber: i + 1, kCGWindowName: `Window ${i}`, kCGWindowOwnerName: 'App',
    kCGWindowBounds: { X: 10, Y: 20, Width: 300, Height: 200 }, kCGWindowIsOnscreen: { boolean: visible }
  }));
  const native = {
    windows: (flags, relativeTo) => { calls.push([flags, relativeTo]); return flags === 16 ? windows : windows.slice(0, 1); },
    count: list => list.length, item: (list, i) => list[i], value: (dict, key) => dict[key],
    string: (_allocator, key) => key, length: value => value.length,
    utf8: (value, out) => { out.write(value); return true; },
    type: value => typeof value === 'object' && 'boolean' in value ? 'boolean' : typeof value,
    numberType: () => 'number', stringType: () => 'string', dictionaryType: () => 'object', booleanType: () => 'boolean',
    numeric: (value, _type, out) => { out.writeDoubleLE(value); return true; },
    booleanValue: value => value.boolean, release: value => released.push(value)
  };
  const backend = createMacBackend({ platform: 'darwin', getNative: () => native,
    host: async () => { throw Error('listing must not load Electron'); } });
  const run = args => backend.execute('desktop_list_windows', args, () => {});
  for (const include_minimized of [null, 0, 1, 'true', [], {}]) {
    await assert.rejects(run({ include_minimized }), code('INVALID_PARAMS'));
  }
  assert.equal(calls.length, 0);
  for (const args of [{}, { include_minimized: false }]) {
    assert.deepEqual((await run(args)).windows.map(w => w.on_screen), [true]);
  }
  const result = await run({ include_minimized: true });
  assert.deepEqual(result.windows.map(w => [w.id, w.on_screen]), [[1, true], [2, false]]);
  assert.deepEqual(calls, [[17, 0], [17, 0], [16, 0]]);
  assert.ok(released.includes(windows));
});
test('Unicode input, key names and modifiers work and text stops between characters', async () => {
  const f = nativeFixture(), run = (args, check = () => {}) => f.backend.execute('desktop_keyboard_action', args, check);
  await run({ action: 'type_text', text: '中A🙂' });
  assert.deepEqual(f.unicode, ['中', '中', 'A', 'A', '🙂', '🙂']);
  await run({ action: 'key_press', key: 'space', modifiers: ['command'] });
  assert.equal(f.posted.at(-1).key, 49);
  assert.equal(f.flags.at(-1), 1 << 20);
  for (const [key, code] of [['return', 36], ['enter', 36], ['esc', 53], ['arrowup', 126], ['f5', 96], ['.', 47], [' ', 49]]) {
    await run({ action: 'key_press', key });
    assert.equal(f.posted.at(-1).key, code);
  }
  await run({ action: 'key_press', key: 'return', modifiers: ['COMMAND', 'SHIFT'] });
  assert.equal(f.flags.at(-1), (1 << 20) | (1 << 17));
  await run({ action: 'key_press', key: 'Enter', modifiers: ['command', 'shift'] });
  assert.equal(f.posted.at(-1).key, 36);
  assert.equal(f.flags.at(-1), (1 << 20) | (1 << 17));
  for (const key of ['F12', 'Up', 'Home', 'a', 'A', '0', 'Escape', 'Delete']) await run({ action: 'key_press', key });
  for (const args of [{ action: 'key_press', key: 'invalid_key' }, { action: 'key_press', key: '' },
    { action: 'key_press', key: 'unknown' }, { action: 'key_press', key: '__proto__' },
    { action: 'key_press', key: 'a', modifiers: ['__proto__'] }, { action: 'type_text', text: '' },
    { action: 'type_text', text: '\ud800' }, { action: 'type_text', text: '\0' }]) {
    await assert.rejects(run(args), code('INVALID_PARAMS'));
  }
  let stopped = false;
  const rejected = assert.rejects(run({ action: 'type_text', text: 'x'.repeat(100) }, () => {
    if (stopped) throw new ToolError('USER_STOPPED');
  }), code('USER_STOPPED'));
  await delay(2); stopped = true; const count = f.posted.length;
  await rejected; assert.equal(f.posted.length, count);
  assert.equal(f.posted.at(-1).down, false);
  assert.equal(f.posted.length, f.released.length);
});
test('capture retains logical dimensions, bounds image dimensions and retries oversized JPEGs', async () => {
  const f = nativeFixture();
  let size = { width: 2000, height: 1600 }; const qualities = [];
  const image = { isEmpty: () => false, resize: value => { size = { width: value.width, height: value.height ?? Math.round(value.width * .8) }; return image; },
    getSize: () => size, toJPEG: quality => { qualities.push(quality); return Buffer.alloc(quality > 35 ? 3 * 1024 * 1024 : 100); } };
  f.sources.push({ display_id: '1', thumbnail: image });
  const result = await f.backend.execute('desktop_capture_screen', {}, () => {});
  assert.deepEqual(f.requests, [{ types: ['screen'], thumbnailSize: { width: 1440, height: 1152 } }]);
  assert.deepEqual([result.width, result.height, result.image_width, result.image_height, result.scale_factor], [1000,800,1440,1152,2]);
  assert.equal(result.mime_type, 'image/jpeg');
  assert.deepEqual(qualities, [75,60,45,30]);
  assert.ok(result.image_base64.length < 2.8 * 1024 * 1024);
  for (const quality of [30, 95]) {
    qualities.length = 0;
    await f.backend.execute('desktop_capture_screen', { quality }, () => {});
    assert.equal(qualities[0], quality);
  }
  for (const args of [{ max_dimension: 319 }, { max_dimension: 1921 }, { display_id: '999' },
    ...[29, 96, 30.5, '75'].map(quality => ({ quality })), { display_id: {} }]) {
    await assert.rejects(f.backend.execute('desktop_capture_screen', args, () => {}), code('INVALID_PARAMS'));
  }
});

test('pausing disarms the switch and resuming requires explicit re-enable and shortcut registration', t => {
  const f = fixture(t);
  f.control.setEnabled(true); f.settings.setPaused(true);
  assert.equal(f.settings.snapshot().desktopControlEnabled, false);
  f.settings.setPaused(false);
  assert.equal(f.settings.snapshot().desktopControlEnabled, false);
  f.control.setEnabled(true);
  assert.deepEqual(f.shortcuts, [true, false, true]);
});

test('a failed activity banner prevents input and does not leave a stale controlling flag', async t => {
  let entered = 0;
  const f = fixture(t, { active: value => { if (value) throw Error('banner unavailable'); },
    backend: async () => { entered++; return { execute: async () => ({ ok: true }) }; } });
  f.control.setEnabled(true);
  await assert.rejects(f.run(), /banner unavailable/);
  await assert.rejects(f.run(), /banner unavailable/);
  assert.equal(entered, 0);
  assert.equal(f.control.controlling, false);
});

test('stop, abort and quit cleanup synchronously release held mouse buttons exactly once', async t => {
  for (const action of ['drag', 'click', 'right_click']) for (const stop of ['emergency', 'signal', 'dispose']) {
    await t.test(`${action}: ${stop}`, async t => {
      let down, backendWork;
      const pressed = new Promise(resolve => { down = resolve; });
      const n = nativeFixture(e => { if (e.type === 1 || e.type === 3) down(); });
      const f = fixture(t, { backend: async () => ({ execute: (...args) => (backendWork = n.backend.execute(...args)) }) });
      f.control.setEnabled(true);
      const controller = new AbortController();
      const rejected = assert.rejects(f.run('desktop_mouse_action', {
        action, x: 10, y: 20, ...(action === 'drag' ? { to_x: 100, to_y: 200 } : {})
      }, controller.signal), code('USER_STOPPED'));
      await pressed;
      const backendRejected = assert.rejects(backendWork, code('USER_STOPPED'));
      const save = f.settings.setDesktopControlEnabled.bind(f.settings);
      f.settings.setDesktopControlEnabled = enabled => {
        assert.equal(n.posted.at(-1).type, action === 'right_click' ? 4 : 2);
        save(enabled);
      };
      if (stop === 'emergency') f.control.emergencyStop();
      if (stop === 'signal') controller.abort(new ToolError('USER_STOPPED'));
      if (stop === 'dispose') f.control.dispose();
      // No await or timer between stop and this assertion.
      assert.deepEqual(n.posted.map(e => e.type), action === 'right_click' ? [3, 4] : [1, 2]);
      assert.deepEqual(n.posted.at(-1).at, { x: 10, y: 20 });
      await Promise.all([rejected, backendRejected]);
      assert.equal(n.posted.length, 2);
      assert.equal(n.released.length, 2);
    });
  }
});

test('a key held during synchronous stop is released exactly once', async t => {
  let f;
  const n = nativeFixture(e => { if (e.down === true) f.control.emergencyStop(); });
  f = fixture(t, { backend: async () => n.backend });
  f.control.setEnabled(true);
  await assert.rejects(f.run('desktop_keyboard_action', { action: 'key_press', key: 'a' }), code('USER_STOPPED'));
  assert.deepEqual(n.posted.map(e => e.down), [true, false]);
});

test('file confirmation synchronously stops input and blocks all desktop tools until the dialog closes', async t => {
  let down, answer, prompted;
  const pressed = new Promise(resolve => { down = resolve; });
  const opened = new Promise(resolve => { prompted = resolve; });
  const n = nativeFixture(e => { if (e.type === 1) down(); });
  const f = fixture(t, { backend: async () => n.backend });
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wp-confirm-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'store'));
  const writable = new HelperSettings(path.join(root, 'store'), async () => root, () => {});
  writable.bindAccount('writer'); await writable.addDirectory(); writable.setDirectoryAccess(root, 'readwrite');
  const runner = createMainToolRunner(writable, { control: f.control, confirm: () => {
    assert.deepEqual(n.posted.map(e => e.type), [1, 2]);
    prompted(); return new Promise(resolve => { answer = resolve; });
  } });
  f.control.setEnabled(true);
  const stopped = assert.rejects(f.run('desktop_mouse_action', { action: 'drag', x: 0, y: 0, to_x: 100, to_y: 100 }), code('USER_STOPPED'));
  await pressed;
  const queued = assert.rejects(f.run('desktop_keyboard_action', { action: 'type_text', text: 'x' }), code('USER_STOPPED'));
  const controller = new AbortController();
  const mutation = runner({ name: 'desktop_write_file', args: { path: path.join(root, 'notes'), content: 'data' } }, controller.signal);
  const cancelled = assert.rejects(mutation, code('USER_STOPPED'));
  assert.deepEqual(n.posted.map(e => e.type), [1, 2]);
  const blocked = async () => {
    for (const name of ['desktop_list_windows', 'desktop_capture_screen', 'desktop_mouse_action', 'desktop_keyboard_action']) {
      await assert.rejects(runner({ name, args: {} }, new AbortController().signal), code('CONCURRENCY_LIMIT_EXCEEDED'));
    }
    assert.equal(n.posted.length, 2);
    assert.equal(n.requests.length, 0);
  };
  await blocked(); // Also blocked while preparing the dialog / draining old work.
  await opened; await Promise.all([stopped, queued]);
  await blocked();
  controller.abort(new ToolError('USER_STOPPED'));
  await cancelled;
  await blocked(); // An aborted caller must not unlock a still-open native dialog.
  answer(true);
  await delay(0);
  assert.equal(fs.existsSync(path.join(root, 'notes')), false);
  await f.run('desktop_mouse_action', { action: 'move', x: 5, y: 5 });
  assert.equal(n.posted.at(-1).type, 5);
});

test('type_text enforces the gateway 1..2000 character boundary before posting input', async () => {
  const n = nativeFixture();
  for (const text of ['', 'x'.repeat(2001), '中'.repeat(2001)]) {
    await assert.rejects(n.backend.execute('desktop_keyboard_action', { action: 'type_text', text }, () => {}), code('INVALID_PARAMS'));
  }
  assert.equal(n.posted.length, 0);
  for (const text of ['x', '中'.repeat(2000)]) {
    await n.backend.execute('desktop_keyboard_action', { action: 'type_text', text }, () => {});
  }
  assert.equal(n.posted.length, 4002);
});

test('confirmation waits for an already started capture to finish before showing the dialog', async t => {
  let captured, finish;
  const started = new Promise(resolve => { captured = resolve; });
  const f = fixture(t, { backend: async () => ({ execute: async (_name, _args, check) => {
    captured(); await new Promise(resolve => { finish = resolve; }); check(); return {};
  } }) });
  f.control.setEnabled(true);
  const rejected = assert.rejects(f.run('desktop_capture_screen'), code('USER_STOPPED'));
  await started;
  const { createConfirmationQueue } = await import('../dist/main/helper-confirm.js');
  let dialogs = 0;
  const queue = createConfirmationQueue(async () => { dialogs++; return true; }, () => f.control.holdForConfirmation());
  const confirmation = queue({ operation: 'write', paths: [], summary: '' }, new AbortController().signal);
  await rejected;
  assert.equal(dialogs, 0);
  await assert.rejects(f.run('desktop_capture_screen'), code('CONCURRENCY_LIMIT_EXCEEDED'));
  finish(); await confirmation;
  assert.equal(dialogs, 1);
});
