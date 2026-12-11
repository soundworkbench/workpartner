import test from 'node:test';
import assert from 'node:assert/strict';
import { desktopTools, validArguments, success, failure, errors, precheck } from '../desktop-tools.mjs';

const valid = (name, args) => validArguments(desktopTools.find(tool => tool.name === `desktop_${name}`).inputSchema, args);

test('desktop tools have closed schemas and stage 3 defaults', () => {
  assert.equal(desktopTools.length, 12);
  assert.equal(new Set(desktopTools.map(tool => tool.name)).size, 12);
  for (const tool of desktopTools) {
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(validArguments(tool.inputSchema, { unknown: true }), false);
  }
  const properties = name => desktopTools.find(tool => tool.name === `desktop_${name}`).inputSchema.properties;
  assert.equal(properties('write_file').mode.default, 'overwrite');
  assert.equal(properties('write_file').create_parents.default, false);
  assert.equal(properties('move_file').overwrite.default, false);
  assert.equal(properties('list_windows').include_minimized.default, false);
  assert.equal(properties('capture_screen').max_dimension.default, 1440);
  assert.equal(properties('capture_screen').quality.default, 75);
  assert.equal(properties('run_command').timeout_seconds.default, 60);
  assert.equal(properties('run_command').args.maxItems, 64);
});

test('command arguments reject shell control characters and invalid bounds', () => {
  assert.ok(valid('run_command', { cwd: '/documents', command: 'cmake', args: ['--build', '.'], timeout_seconds: 60, reason: 'build' }));
  for (const args of [{ cwd: '/documents', command: 'cmake\n' }, { cwd: '/documents', command: 'cmake', args: ['x\0'] },
    { cwd: '/documents', command: 'cmake', timeout_seconds: 301 }, { cwd: '/documents', command: 'cmake', args: Array(65).fill('x') }]) assert.equal(valid('run_command', args), false);
  for (const command of ['cmd.exe', 'cmd.exe.bat', 'C:\\Windows\\System32\\powershell.COM', 'powershell.EXE.CMD', 'bash', 'python3.exe.exe'])
    assert.equal(valid('run_command', { cwd: '/documents', command }), false);
});

test('write arguments enforce required fields, modes, booleans and UTF-8 byte limit', () => {
  const base = { path: '/documents/a', content: '' };
  for (const mode of ['overwrite', 'create_only', 'append']) assert.ok(valid('write_file', { ...base, mode, create_parents: true, reason: '更新文档' }));
  assert.ok(valid('write_file', { ...base, content: 'x'.repeat(2097152) }));
  assert.ok(valid('write_file', { ...base, content: '文'.repeat(699050) + 'ab' }));
  for (const patch of [{ path: '' }, { path: 'x'.repeat(1025) }, { content: null }, { content: 'x'.repeat(2097153) },
    { content: '文'.repeat(699051) }, { mode: 'delete' }, { create_parents: 1 }, { reason: '' }, { reason: 'x'.repeat(201) }, { device_id: 'x'.repeat(65) }]) {
    assert.equal(valid('write_file', { ...base, ...patch }), false);
  }
  assert.equal(valid('write_file', { path: base.path }), false);
  assert.ok(valid('move_file', { source_path: '/a', destination_path: '/b', overwrite: false }));
  assert.equal(valid('move_file', { source_path: '/a' }), false);
  assert.equal(valid('move_file', { source_path: '/a', destination_path: '/b', overwrite: 'false' }), false);
  assert.ok(valid('trash_file', { path: '/a', reason: '清理' }));
  assert.equal(valid('trash_file', { path: '/a', permanent: true }), false);
});

test('mouse coordinates are finite bounded numbers, with action-specific requirements', () => {
  for (const action of ['move', 'click', 'double_click', 'right_click', 'drag']) {
    const base = { action, x: 0, y: 32768, ...(action === 'drag' ? { to_x: 12.5, to_y: 0 } : {}) };
    assert.ok(valid('mouse_action', base));
    for (const key of ['x', 'y', ...(action === 'drag' ? ['to_x', 'to_y'] : [])]) {
      const missing = { ...base }; delete missing[key];
      assert.equal(valid('mouse_action', missing), false);
      for (const value of [-1, 32769, NaN, Infinity, -Infinity, '1', null]) assert.equal(valid('mouse_action', { ...base, [key]: value }), false);
    }
  }
  assert.equal(valid('mouse_action', { action: 'unknown' }), false);
  assert.equal(valid('mouse_action', {}), false);
});

test('scroll needs a nonzero integer delta and paired optional coordinates', () => {
  for (const args of [{ delta_x: -5000 }, { delta_y: 5000 }, { delta_x: 0, delta_y: 1 }, { delta_x: 1, delta_y: -1, x: 1.5, y: 0 }]) {
    assert.ok(valid('mouse_action', { action: 'scroll', ...args }));
  }
  for (const args of [{}, { delta_x: 0 }, { delta_x: 0, delta_y: 0 }, { delta_y: 5001 }, { delta_x: -5001 },
    { delta_y: 0.5 }, { delta_y: NaN }, { delta_y: Infinity }, { delta_y: 1, x: 0 }, { delta_y: 1, y: 0 }]) {
    assert.equal(valid('mouse_action', { action: 'scroll', ...args }), false);
  }
});

test('keyboard validates action payloads and modifier arrays', () => {
  assert.ok(valid('keyboard_action', { action: 'type_text', text: '文'.repeat(2000) }));
  assert.ok(valid('keyboard_action', { action: 'key_press', key: 'Return', modifiers: ['command', 'control', 'alt', 'shift'] }));
  assert.ok(valid('keyboard_action', { action: 'key_press', key: 'c', modifiers: [] }));
  for (const args of [{ action: 'type_text' }, { action: 'type_text', text: '' }, { action: 'type_text', text: 'x'.repeat(2001) },
    { action: 'key_press' }, { action: 'key_press', key: '' }, { action: 'key_press', key: 'x'.repeat(65) }, { action: 'paste', text: 'x' }]) {
    assert.equal(valid('keyboard_action', args), false);
  }
  for (const modifiers of ['command', null, {}, [1], ['meta'], ['control', 'control', 'alt', 'shift', 'command']]) {
    assert.equal(valid('keyboard_action', { action: 'key_press', key: 'c', modifiers }), false);
  }
});

test('window and screen arguments enforce integer bounds and reject extra fields', () => {
  assert.ok(valid('list_windows', {}));
  assert.ok(valid('list_windows', { include_minimized: true }));
  assert.equal(valid('list_windows', { include_minimized: 1 }), false);
  for (const args of [{}, { max_dimension: 320, quality: 30 }, { max_dimension: 1920, quality: 95, display_id: 'primary' }]) assert.ok(valid('capture_screen', args));
  for (const args of [{ max_dimension: 319 }, { max_dimension: 1921 }, { max_dimension: 400.5 }, { quality: 29 }, { quality: 96 },
    { quality: NaN }, { quality: Infinity }, { display_id: '' }, { display_id: 'x'.repeat(65) }, { path: '/documents' }]) assert.equal(valid('capture_screen', args), false);
});

test('screenshot responses extract supported images without mutating data; other tools stay text', () => {
  for (const mime_type of ['image/jpeg', 'image/png', 'image/webp']) {
    const data = { image_base64: 'c2NyZWVu', mime_type, width: 1512, height: 982 };
    const response = success(data, 'desktop_capture_screen');
    assert.equal(response.isError, false);
    assert.deepEqual(response.content, [{ type: 'image', data: data.image_base64, mimeType: mime_type },
      { type: 'text', text: JSON.stringify({ mime_type, width: 1512, height: 982 }) }]);
    assert.equal(data.image_base64, 'c2NyZWVu');
    assert.equal(success(data, 'desktop_read_file').content[0].type, 'text');
  }
  for (const data of [{ image_base64: '', mime_type: 'image/jpeg' }, { image_base64: 42, mime_type: 'image/png' },
    { image_base64: 'c2NyZWVu', mime_type: 'image/gif' }, { width: 1 }]) {
    assert.deepEqual(success(data, 'desktop_capture_screen'), { isError: false, content: [{ type: 'text', text: JSON.stringify(data) }] });
  }
});

test('new error codes expose only fixed user guidance', () => {
  for (const code of ['WRITE_ACCESS_DISABLED', 'DESKTOP_CONTROL_DISABLED', 'PERMISSION_REQUIRED', 'USER_REJECTED', 'USER_STOPPED', 'FILE_EXISTS', 'UNSUPPORTED_PLATFORM']) {
    assert.ok(errors[code]);
    assert.deepEqual(failure(code), { isError: true, content: [{ type: 'text', text: `[${code}] ${errors[code]}` }] });
  }
});

test('lexical path checks preserve sensitive and boundary protections on POSIX and Windows', () => {
  for (const [platform, roots, target, expected] of [
    ['linux', ['/documents'], '/documents/a', null],
    ['linux', ['/documents'], '/documents-other/a', 'PATH_NOT_ALLOWED'],
    ['linux', ['/documents'], '/documents/../outside', 'PATH_NOT_ALLOWED'],
    ['linux', ['/documents'], '/documents/.ssh/../a', 'SENSITIVE_PATH_BLOCKED'],
    ['win32', ['C:\\Docs'], 'c:\\docs\\a', null],
    ['win32', ['C:\\Docs'], 'C:\\DocsOther\\a', 'PATH_NOT_ALLOWED'],
    ['win32', ['C:\\Docs'], 'C:\\Docs\\.env', 'SENSITIVE_PATH_BLOCKED'],
  ]) assert.equal(precheck(target, roots, platform), expected);
});

test('Windows sensitive path checks strip trailing dots, spaces and NTFS streams from every segment', () => {
  const aliases = ['.npmrc.', '.npmrc ', 'secret.key.', 'secret.key ', 'secret.pem ', '.ssh.', '.ssh./id_rsa',
    '.npmrc:stream', '.npmrc::$DATA', '.npmrc. :stream', '.ssh. :stream/id_rsa', '.ssh./../visible',
    '.docker. /config.json. :stream', '.config. /google-chrome. /Default/Cookies',
    '.mozilla. /firefox. /profile', 'AppData. /Local. /Google. /Chrome. /User Data. /Default/Cookies',
    'AppData. /Roaming. /Mozilla. /Firefox. /profile'];
  for (const alias of aliases) {
    for (const target of [`C:\\Users\\demo\\${alias.replaceAll('/', '\\')}`, `c:/USERS/DEMO/${alias.toUpperCase()}`]) {
      assert.equal(precheck(target, ['C:\\Users\\demo'], 'win32'), 'SENSITIVE_PATH_BLOCKED', target);
    }
  }
  for (const target of ['C:/Windows. /System32', 'C:/Program Files./app', 'C:/Program Files (x86) :stream/app', 'C:/ProgramData::$DATA/app']) {
    assert.equal(precheck(target, ['C:/'], 'win32'), 'SENSITIVE_PATH_BLOCKED', target);
  }
  for (const target of ['C:/Users/demo/notes.txt', 'c:/USERS/DEMO/notes.txt:stream', 'C:/Users/demo/.npmrc.backup']) {
    assert.equal(precheck(target, ['C:\\Users\\demo'], 'win32'), null, target);
  }
  for (const alias of ['.npmrc.', '.npmrc ', 'secret.key.', 'secret.pem ', '.ssh.', '.npmrc:stream']) {
    assert.equal(precheck(`/documents/${alias}`, ['/documents'], 'linux'), null, alias);
  }
});
