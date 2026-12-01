import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { HelperSettings } from '../dist/main/helper-settings.js';
import { createMainToolRunner } from '../dist/main/helper-main-runner.js';
import { createConfirmationQueue } from '../dist/main/helper-confirm.js';
import { errorCode, ToolError } from '../dist/main/helper-errors.js';

const code = expected => error => errorCode(error) === expected;
function fixture(t, confirm = async () => true) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(process.platform === 'darwin' ? '/tmp' : os.tmpdir(), 'wp-write-')));
  const root = path.join(base, 'shared'), store = path.join(base, 'store'), outside = path.join(base, 'outside');
  for (const dir of [root, store, outside]) fs.mkdirSync(dir);
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const settings = new HelperSettings(store, async () => root, () => {});
  settings.bindAccount('writer');
  const prompts = [], trashed = [];
  const runner = createMainToolRunner(settings, { confirm: async (request, signal) => { prompts.push(request); return confirm(request, signal); },
    trash: async target => { trashed.push(target); fs.renameSync(target, path.join(outside, path.basename(target))); } });
  const run = (name, args, signal = new AbortController().signal) => runner({ name: 'desktop_' + name, args, roots: settings.grants(), userData: store, timeout: 1000 }, signal);
  return { base, root, store, outside, settings, prompts, trashed, run };
}

test('legacy account grants default to read, desktop control defaults off, writable access persists per account', async t => {
  const f = fixture(t);
  await f.settings.addDirectory();
  const file = path.join(f.store, 'helper-config.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const profile of Object.values(saved.accounts)) {
    delete profile.desktopControlEnabled;
    for (const grant of profile.grants) delete grant.access;
  }
  fs.writeFileSync(file, JSON.stringify(saved));
  const migrated = new HelperSettings(f.store, async () => f.root, () => {});
  migrated.bindAccount('writer');
  assert.equal(migrated.grants()[0].access, 'read');
  assert.equal(migrated.snapshot().desktopControlEnabled, false);
  assert.deepEqual(migrated.writableRoots(), []);
  migrated.setDirectoryAccess(f.root, 'readwrite');
  migrated.setDesktopControlEnabled(true);
  migrated.bindAccount('other');
  assert.deepEqual(migrated.grants(), []);
  assert.equal(migrated.snapshot().desktopControlEnabled, false);
  await migrated.addDirectory();
  assert.equal(migrated.grants()[0].access, 'read');
  migrated.bindAccount('writer');
  assert.deepEqual(migrated.writableRoots(), [f.root]);
  assert.equal(migrated.snapshot().desktopControlEnabled, false);
  const restored = new HelperSettings(f.store, async () => f.root, () => {});
  restored.bindAccount('writer');
  assert.deepEqual(restored.writableRoots(), [f.root]);
  assert.equal(restored.snapshot().desktopControlEnabled, false);
  assert.ok(!fs.readFileSync(file, 'utf8').includes('writer'));
});

test('read-only directories reject every mutation before displaying a confirmation', async t => {
  const f = fixture(t);
  await f.settings.addDirectory();
  const file = path.join(f.root, 'notes');
  fs.writeFileSync(file, 'before');
  for (const [name, args] of [['write_file', { path: file, content: 'after' }],
    ['move_file', { source_path: file, destination_path: file + '-moved' }], ['trash_file', { path: file }]]) {
    await assert.rejects(f.run(name, args), code('WRITE_ACCESS_DISABLED'));
  }
  assert.equal(f.prompts.length, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), 'before');
});

test('approved create/overwrite/append are durable and moves and trash use the authorized paths', async t => {
  const f = fixture(t);
  await f.settings.addDirectory();
  f.settings.setDirectoryAccess(f.root, 'readwrite');
  const file = path.join(f.root, 'new', 'nested', 'notes');
  const created = await f.run('write_file', { path: file, content: '你好\n', create_parents: true, mode: 'create_only', reason: '保存笔记' });
  assert.deepEqual(created, { path: file, bytes_written: 7, existed: false, mode: 'create_only' });
  const before = fs.statSync(file).ino;
  await f.run('write_file', { path: file, content: 'replaced' });
  assert.notEqual(fs.statSync(file).ino, before);
  await f.run('write_file', { path: file, content: ' added', mode: 'append' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'replaced added');
  const dest = path.join(f.root, 'moved');
  assert.deepEqual(await f.run('move_file', { source_path: file, destination_path: dest }), { source_path: file, destination_path: dest, overwritten: false });
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(await f.run('trash_file', { path: dest }), { path: dest, trashed: true });
  assert.deepEqual(f.trashed, [dest]);
  assert.equal(fs.readFileSync(path.join(f.outside, 'moved'), 'utf8'), 'replaced added');
  assert.match(f.prompts[0].summary, /7 字节/);
  assert.equal(f.prompts[0].reason, '保存笔记');
  assert.match(f.prompts.at(-1).summary, /还原/);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
});

test('create-only and no-overwrite move conflicts, missing targets and malformed parameters never prompt', async t => {
  const f = fixture(t);
  await f.settings.addDirectory(); f.settings.setDirectoryAccess(f.root, 'readwrite');
  const file = path.join(f.root, 'exists'); fs.writeFileSync(file, 'original');
  await assert.rejects(f.run('write_file', { path: file, content: '', mode: 'create_only' }), code('FILE_EXISTS'));
  await assert.rejects(f.run('move_file', { source_path: file, destination_path: path.join(f.root, 'other') + '/x' }), code('PATH_NOT_FOUND'));
  fs.writeFileSync(file + '2', 'destination');
  await assert.rejects(f.run('move_file', { source_path: file, destination_path: file + '2' }), code('FILE_EXISTS'));
  await assert.rejects(f.run('trash_file', { path: file + '3' }), code('PATH_NOT_FOUND'));
  for (const args of [{ content: '\0' }, { content: '\ud800' }, { content: 'a'.repeat(2097153) }, { mode: 'wrong' },
    { create_parents: 1 }, { reason: 4 }, { content: Buffer.from('x') }, { overwrite: true }]) {
    await assert.rejects(f.run('write_file', { path: file, content: 'ok', ...args }), code('INVALID_PARAMS'));
  }
  assert.equal(f.prompts.length, 0);
  const result = await f.run('move_file', { source_path: file, destination_path: file + '2', overwrite: true });
  assert.equal(result.overwritten, true);
  assert.equal(fs.readFileSync(file + '2', 'utf8'), 'original');
});

test('sensitive targets, userData, roots, hardlinks and symlink escapes are blocked', async t => {
  const f = fixture(t);
  await f.settings.addDirectory(); f.settings.setDirectoryAccess(f.root, 'readwrite');
  for (const part of ['.env', '.ENV.backup', '.ssh/id', 'private.key', 'private.pem']) {
    await assert.rejects(f.run('write_file', { path: path.join(f.root, part), content: 'x', create_parents: true }), code('SENSITIVE_PATH_BLOCKED'));
  }
  await assert.rejects(f.run('write_file', { path: path.join(f.store, 'x'), content: 'x' }), code('SENSITIVE_PATH_BLOCKED'));
  await assert.rejects(f.run('trash_file', { path: f.root }), code('PATH_NOT_ALLOWED'));
  await assert.rejects(f.run('move_file', { source_path: f.root, destination_path: path.join(f.root, 'moved') }), code('PATH_NOT_ALLOWED'));
  const link = path.join(f.root, 'escape');
  fs.symlinkSync(f.outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(f.run('write_file', { path: path.join(link, 'new'), content: 'x' }), code('PATH_NOT_ALLOWED'));
  const file = path.join(f.root, 'hard'); fs.writeFileSync(file, 'before'); fs.linkSync(file, path.join(f.outside, 'alias'));
  await assert.rejects(f.run('write_file', { path: file, content: 'x', mode: 'append' }), code('PATH_NOT_ALLOWED'));
  assert.deepEqual(fs.readdirSync(f.outside), ['alias']);
  assert.equal(f.prompts.length, 0);
});

test('rejection leaves existing files, moves, trash and requested parent directories untouched', async t => {
  const f = fixture(t, async () => false);
  await f.settings.addDirectory(); f.settings.setDirectoryAccess(f.root, 'readwrite');
  const file = path.join(f.root, 'notes'); fs.writeFileSync(file, 'before');
  for (const [name, args] of [['write_file', { path: file, content: 'after' }],
    ['write_file', { path: path.join(f.root, 'missing', 'new'), content: 'new', create_parents: true }],
    ['move_file', { source_path: file, destination_path: file + '-moved' }], ['trash_file', { path: file }]]) {
    await assert.rejects(f.run(name, args), code('USER_REJECTED'));
  }
  assert.deepEqual(fs.readdirSync(f.root), ['notes']);
  assert.equal(fs.readFileSync(file, 'utf8'), 'before');
  assert.deepEqual(f.trashed, []);
});

test('waiting confirmation cannot execute after timeout, pause, account switch or permission revocation', async t => {
  for (const change of ['abort', 'pause', 'account', 'access', 'root', 'replacement']) await t.test(change, async t => {
    let answer, prompted;
    const entered = new Promise(resolve => { prompted = resolve; });
    const f = fixture(t, () => { prompted(); return new Promise(resolve => { answer = resolve; }); });
    await f.settings.addDirectory(); f.settings.setDirectoryAccess(f.root, 'readwrite');
    const file = path.join(f.root, 'notes'); fs.writeFileSync(file, 'before');
    const controller = new AbortController();
    const work = f.run('write_file', { path: file, content: 'after' }, controller.signal);
    const rejected = assert.rejects(work, code(change === 'abort' ? 'TOOL_TIMEOUT' : ['pause', 'account'].includes(change) ? 'USER_STOPPED' : change === 'access' ? 'WRITE_ACCESS_DISABLED' : 'PATH_NOT_ALLOWED'));
    await entered;
    if (change === 'abort') controller.abort();
    if (change === 'pause') f.settings.setPaused(true);
    if (change === 'account') f.settings.bindAccount('other');
    if (change === 'access') f.settings.setDirectoryAccess(f.root, 'read');
    if (change === 'root') { fs.renameSync(f.root, f.root + '-old'); fs.mkdirSync(f.root); fs.writeFileSync(file, 'before'); }
    if (change === 'replacement') { fs.renameSync(file, file + '-old'); fs.writeFileSync(file, 'before'); }
    answer(true); await rejected;
    assert.equal(fs.readFileSync(file, 'utf8'), 'before');
  });
});

test('confirmation queue serializes dialogs and invalidates active and queued cancelled requests', async () => {
  const answers = [], entered = [];
  const queue = createConfirmationQueue((request, signal) => { entered.push(request.operation); return new Promise(resolve => answers.push(resolve)); });
  const first = new AbortController(), second = new AbortController();
  const a = queue({ operation: 'a', paths: [], summary: '' }, first.signal);
  const b = queue({ operation: 'b', paths: [], summary: '' }, second.signal);
  const rejectA = assert.rejects(a, code('USER_STOPPED')), rejectB = assert.rejects(b, code('TOOL_TIMEOUT'));
  await delay(0);
  assert.deepEqual(entered, ['a']);
  first.abort(new ToolError('USER_STOPPED')); second.abort();
  await Promise.all([rejectA, rejectB]);
  const c = queue({ operation: 'c', paths: [], summary: '' }, new AbortController().signal);
  await delay(0); assert.deepEqual(entered, ['a']);
  answers[0](true);
  await delay(0); assert.deepEqual(entered, ['a', 'c']);
  answers[1](true); await c;
});

test('both move paths require write access; directory moves preserve contents and nested read-only grants win', async t => {
  const f = fixture(t);
  await f.settings.addDirectory(); f.settings.setDirectoryAccess(f.root, 'readwrite');
  const dir = path.join(f.root, 'folder'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'notes'), 'data');
  const destination = path.join(f.root, 'renamed');
  await f.run('move_file', { source_path: dir, destination_path: destination });
  assert.equal(fs.readFileSync(path.join(destination, 'notes'), 'utf8'), 'data');
  const other = new HelperSettings(f.store, async () => f.outside, () => {});
  other.bindAccount('writer'); await other.addDirectory();
  const runner = createMainToolRunner(other, { confirm: async () => { assert.fail('must not prompt'); } });
  await assert.rejects(runner({ name: 'desktop_move_file', args: { source_path: path.join(destination, 'notes'), destination_path: path.join(f.outside, 'notes') } }, new AbortController().signal), code('WRITE_ACCESS_DISABLED'));
  const nested = new HelperSettings(f.store, async () => destination, () => {});
  nested.bindAccount('writer'); await nested.addDirectory();
  const nestedRunner = createMainToolRunner(nested, { confirm: async () => { assert.fail('must not prompt'); } });
  await assert.rejects(nestedRunner({ name: 'desktop_write_file', args: { path: path.join(destination, 'notes'), content: 'after' } }, new AbortController().signal), code('WRITE_ACCESS_DISABLED'));
});

test('a parent replaced by an escaping link while confirmation is open cannot receive writes', async t => {
  let answer, ready;
  const entered = new Promise(resolve => { ready = resolve; });
  const f = fixture(t, () => { ready(); return new Promise(resolve => { answer = resolve; }); });
  await f.settings.addDirectory(); f.settings.setDirectoryAccess(f.root, 'readwrite');
  const parent = path.join(f.root, 'folder'), file = path.join(parent, 'notes');
  fs.mkdirSync(parent); fs.writeFileSync(file, 'inside'); fs.writeFileSync(path.join(f.outside, 'notes'), 'outside');
  const rejected = assert.rejects(f.run('write_file', { path: file, content: 'changed' }), code('PATH_NOT_ALLOWED'));
  await entered; fs.renameSync(parent, parent + '-old');
  fs.symlinkSync(f.outside, parent, process.platform === 'win32' ? 'junction' : 'dir');
  answer(true); await rejected;
  assert.equal(fs.readFileSync(path.join(f.outside, 'notes'), 'utf8'), 'outside');
});

test('moving or trashing an ancestor of client userData is blocked even within a broad grant', async t => {
  const f = fixture(t);
  const parent = path.join(f.root, 'application'), store = path.join(parent, 'private');
  fs.mkdirSync(store, { recursive: true });
  const settings = new HelperSettings(store, async () => f.root, () => {});
  settings.bindAccount('owner'); await settings.addDirectory(); settings.setDirectoryAccess(f.root, 'readwrite');
  const run = createMainToolRunner(settings, { confirm: async () => assert.fail('must not prompt') });
  for (const [name, args] of [['desktop_trash_file', { path: parent }], ['desktop_move_file', { source_path: parent, destination_path: path.join(f.root, 'moved') }]]) {
    await assert.rejects(run({ name, args }, new AbortController().signal), code('SENSITIVE_PATH_BLOCKED'));
  }
  assert.ok(fs.existsSync(path.join(store, 'helper-config.json')));
});

test('directory move and trash scan every descendant before confirmation', async t => {
  for (const operation of ['move_file', 'trash_file']) {
    for (const kind of ['.env', '.env.local', '.ssh', 'private.pem', 'private.key', 'escape', 'internal-link', 'hardlink']) {
      await t.test(`${operation}: ${kind}`, async t => {
        const f = fixture(t);
        await f.settings.addDirectory(); f.settings.setDirectoryAccess(f.root, 'readwrite');
        const project = path.join(f.root, 'project'), nested = path.join(project, 'nested');
        fs.mkdirSync(nested, { recursive: true });
        const target = path.join(nested, kind), destination = path.join(f.root, 'moved');
        if (kind === '.ssh') fs.mkdirSync(target);
        else if (kind === 'escape' || kind === 'internal-link') {
          fs.symlinkSync(kind === 'escape' ? f.outside : f.root, target, process.platform === 'win32' ? 'junction' : 'dir');
        } else if (kind === 'hardlink') {
          const original = path.join(f.outside, 'original'); fs.writeFileSync(original, 'private'); fs.linkSync(original, target);
        } else fs.writeFileSync(target, 'private');
        await assert.rejects(f.run(operation, operation === 'move_file' ? { source_path: project, destination_path: destination } : { path: project }),
          code(['escape', 'internal-link', 'hardlink'].includes(kind) ? 'PATH_NOT_ALLOWED' : 'SENSITIVE_PATH_BLOCKED'));
        assert.equal(f.prompts.length, 0);
        assert.deepEqual(f.trashed, []);
        assert.ok(fs.existsSync(project));
        assert.equal(fs.existsSync(destination), false);
      });
    }
  }
});

test('clean directory trees can be moved and trashed', async t => {
  const f = fixture(t);
  await f.settings.addDirectory(); f.settings.setDirectoryAccess(f.root, 'readwrite');
  const source = path.join(f.root, 'project'), destination = path.join(f.root, 'moved');
  fs.mkdirSync(path.join(source, 'nested', 'empty'), { recursive: true });
  fs.writeFileSync(path.join(source, 'nested', 'notes'), 'data');
  await f.run('move_file', { source_path: source, destination_path: destination });
  assert.equal(fs.readFileSync(path.join(destination, 'nested', 'notes'), 'utf8'), 'data');
  await f.run('trash_file', { path: destination });
  assert.deepEqual(f.trashed, [destination]);
  assert.equal(fs.readFileSync(path.join(f.outside, 'moved', 'nested', 'notes'), 'utf8'), 'data');
  assert.equal(f.prompts.length, 2);
});

test('directory trees are revalidated after confirmation, including descendant identities', async t => {
  for (const operation of ['move_file', 'trash_file']) for (const change of ['sensitive', 'symlink', 'file', 'directory', 'hardlink']) {
    await t.test(`${operation}: ${change}`, async t => {
      let answer, ready;
      const opened = new Promise(resolve => { ready = resolve; });
      const f = fixture(t, () => { ready(); return new Promise(resolve => { answer = resolve; }); });
      await f.settings.addDirectory(); f.settings.setDirectoryAccess(f.root, 'readwrite');
      const project = path.join(f.root, 'project'), nested = path.join(project, 'nested');
      fs.mkdirSync(path.join(nested, 'empty'), { recursive: true });
      const file = path.join(nested, 'notes'); fs.writeFileSync(file, 'data');
      const destination = path.join(f.root, 'moved');
      const rejected = assert.rejects(f.run(operation, operation === 'move_file' ? { source_path: project, destination_path: destination } : { path: project }),
        code(change === 'sensitive' ? 'SENSITIVE_PATH_BLOCKED' : 'PATH_NOT_ALLOWED'));
      await opened;
      if (change === 'sensitive') fs.writeFileSync(path.join(nested, '.env'), 'secret');
      if (change === 'symlink') fs.symlinkSync(f.outside, path.join(nested, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
      if (change === 'file') fs.writeFileSync(file, 'changed while confirming');
      if (change === 'directory') { fs.renameSync(path.join(nested, 'empty'), path.join(f.outside, 'old-directory')); fs.mkdirSync(path.join(nested, 'empty')); }
      if (change === 'hardlink') fs.linkSync(file, path.join(f.outside, 'alias'));
      answer(true); await rejected;
      assert.deepEqual(f.trashed, []);
      assert.ok(fs.existsSync(project));
      assert.equal(fs.existsSync(destination), false);
    });
  }
});

test('directory traversal fails closed at depth and entry limits before prompting', async t => {
  for (const kind of ['depth', 'entries']) await t.test(kind, async t => {
    const f = fixture(t);
    await f.settings.addDirectory(); f.settings.setDirectoryAccess(f.root, 'readwrite');
    const project = path.join(f.root, 'project'); fs.mkdirSync(project);
    if (kind === 'depth') fs.mkdirSync(path.join(project, ...Array(65).fill('d')), { recursive: true });
    else for (let i = 0; i < 10000; i++) fs.writeFileSync(path.join(project, `file-${i}`), '');
    for (const operation of ['move_file', 'trash_file']) {
      await assert.rejects(f.run(operation, operation === 'move_file' ? { source_path: project, destination_path: path.join(f.root, 'moved') } : { path: project }), code('PATH_NOT_ALLOWED'));
    }
    assert.equal(f.prompts.length, 0);
    assert.deepEqual(f.trashed, []);
  });
});

test('reason matches the gateway 1..200 boundary for every mutation', async t => {
  const f = fixture(t);
  await f.settings.addDirectory(); f.settings.setDirectoryAccess(f.root, 'readwrite');
  const file = path.join(f.root, 'notes'); fs.writeFileSync(file, 'data');
  for (const [operation, args] of [['write_file', { path: file, content: 'new' }],
    ['move_file', { source_path: file, destination_path: file + '-moved' }], ['trash_file', { path: file }]]) {
    for (const reason of ['', 'x'.repeat(201)]) {
      await assert.rejects(f.run(operation, { ...args, reason }), code('INVALID_PARAMS'));
    }
  }
  assert.equal(f.prompts.length, 0);
  assert.deepEqual(f.trashed, []);
  for (const reason of ['x', '中'.repeat(200)]) await f.run('write_file', { path: file, content: 'ok', reason });
  assert.equal(f.prompts.length, 2);
});

test('special files within a directory are blocked without opening or confirming them', { skip: process.platform === 'win32' }, async t => {
  const f = fixture(t);
  await f.settings.addDirectory(); f.settings.setDirectoryAccess(f.root, 'readwrite');
  const project = path.join(f.root, 'project'); fs.mkdirSync(project);
  execFileSync('mkfifo', [path.join(project, 'pipe')]);
  await assert.rejects(f.run('trash_file', { path: project }), code('PATH_NOT_ALLOWED'));
  await assert.rejects(f.run('move_file', { source_path: project, destination_path: path.join(f.root, 'moved') }), code('PATH_NOT_ALLOWED'));
  assert.equal(f.prompts.length, 0);
  assert.deepEqual(f.trashed, []);
});

test('directory moves validate overwritten and relocated descendant paths', async t => {
  const f = fixture(t);
  await f.settings.addDirectory(); f.settings.setDirectoryAccess(f.root, 'readwrite');
  const source = path.join(f.root, 'project'), destination = path.join(f.root, 'target');
  fs.mkdirSync(source); fs.mkdirSync(destination);
  fs.writeFileSync(path.join(destination, '.env'), 'secret');
  await assert.rejects(f.run('move_file', { source_path: source, destination_path: destination, overwrite: true }), code('SENSITIVE_PATH_BLOCKED'));
  fs.writeFileSync(path.join(source, 'config.json'), 'credentials');
  await assert.rejects(f.run('move_file', { source_path: source, destination_path: path.join(f.root, '.docker') }), code('SENSITIVE_PATH_BLOCKED'));
  assert.equal(f.prompts.length, 0);
  assert.ok(fs.existsSync(source));
  assert.equal(fs.readFileSync(path.join(destination, '.env'), 'utf8'), 'secret');
});
