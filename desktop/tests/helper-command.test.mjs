import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HelperSettings } from '../dist/main/helper-settings.js';
import { createMainToolRunner } from '../dist/main/helper-main-runner.js';
import { executable } from '../dist/main/helper-command.js';
import { nativeConfirm, createConfirmationQueue } from '../dist/main/helper-confirm.js';
import { createAudit } from '../dist/main/helper-audit.js';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-command-'));
  const userData = path.join(dir, 'user-data'), root = path.join(dir, 'project');
  fs.mkdirSync(userData); fs.mkdirSync(root);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settings = new HelperSettings(userData, async () => root, () => {});
  settings.bindAccount('command-test-user');
  return { dir, root, settings, async authorize(access = 'readwrite') {
    await settings.addDirectory(); settings.setDirectoryAccess(root, access);
  } };
}
function job(f, args) { return { name: 'desktop_run_command', args, roots: f.settings.grants(), userData: f.settings.userData, timeout: 310000 }; }
async function untilFile(file, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(file)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${file}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
const cat = process.platform === 'win32' ? 'C:\\Windows\\System32\\more.com' : '/bin/cat';
const sleep = process.platform === 'win32' ? 'C:\\Windows\\System32\\timeout.exe' : '/bin/sleep';

test('command execution requires the switch and a writable authorized cwd', async t => {
  const f = fixture(t); await f.authorize('read');
  const run = createMainToolRunner(f.settings, { confirm: async () => true });
  await assert.rejects(run(job(f, { cwd: f.root, command: cat, args: [f.root] }), new AbortController().signal), { code: 'COMMAND_EXEC_DISABLED' });
  f.settings.setCommandExecEnabled(true);
  await assert.rejects(run(job(f, { cwd: f.root, command: cat, args: [f.root] }), new AbortController().signal), { code: 'WRITE_ACCESS_DISABLED' });
});

test('shell and script hosts are rejected and PATH skips the writable cwd', async t => {
  const f = fixture(t); await f.authorize(); f.settings.setCommandExecEnabled(true);
  const run = createMainToolRunner(f.settings, { confirm: async () => true });
  for (const command of (process.platform === 'win32' ? ['cmd.exe', 'powershell.exe'] : ['/bin/sh', '/bin/bash']))
    await assert.rejects(run(job(f, { cwd: f.root, command, args: [] }), new AbortController().signal), { code: 'INVALID_PARAMS' });
  if (process.platform !== 'win32') {
    fs.writeFileSync(path.join(f.root, 'printf'), '#!/bin/sh\nexit 42\n', { mode: 0o755 });
    const previous = process.env.PATH; process.env.PATH = f.root + path.delimiter + '/usr/bin';
    try {
      const prompts = [];
      const safe = createMainToolRunner(f.settings, { confirm: async request => { prompts.push(request); return true; } });
      const result = await safe(job(f, { cwd: f.root, command: 'printf', args: ['a b', 'a'] }), new AbortController().signal);
      assert.equal(result.exit_code, 0); assert.match(prompts[0].paths.join('\n'), /程序：\/usr\/bin\/printf/); assert.match(prompts[0].paths.join('\n'), /1\. "a b"/);
    } finally { process.env.PATH = previous; }
  }
});

test('Windows PATHEXT lookup keeps an existing suffix and matches case-insensitively', async t => {
  const f = fixture(t), bin = path.join(f.dir, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'cmake.EXE'), 'binary', { mode: 0o755 });
  const env = { PATH: bin, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  assert.equal(path.basename(executable('cmake.exe', f.root, [f.root], { platform: 'win32', env })).toLowerCase(), 'cmake.exe');
  assert.equal(path.basename(executable('CMAKE.EXE', f.root, [f.root], { platform: 'win32', env })).toLowerCase(), 'cmake.exe');
  assert.equal(path.basename(executable('cmake', f.root, [f.root], { platform: 'win32', env })).toLowerCase(), 'cmake.exe');
  for (const command of ['cmd.exe.bat', 'PowerShell.CMD', 'python3.exe.exe'])
    assert.throws(() => executable(command, f.root, [f.root], { platform: 'win32', env }), { code: 'INVALID_PARAMS' });
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
});

test('confirmation timeout aborts the hook and releases the command queue', async t => {
  const f = fixture(t); await f.authorize(); f.settings.setCommandExecEnabled(true);
  const input = path.join(f.root, 'empty.txt'); fs.writeFileSync(input, '');
  let aborted = false;
  const run = createMainToolRunner(f.settings, {
    confirmTimeoutMs: 15,
    confirm: async (_request, signal) => await new Promise(resolve => {
      signal.addEventListener('abort', () => { aborted = signal.aborted; resolve(false); }, { once: true });
    }),
  });
  await assert.rejects(run(job(f, { cwd: f.root, command: cat, args: [input] }), new AbortController().signal), { code: 'CONFIRM_TIMEOUT' });
  assert.equal(aborted, true);
  const followup = createMainToolRunner(f.settings, { confirm: async () => true });
  const result = await followup(job(f, { cwd: f.root, command: cat, args: [input] }), new AbortController().signal);
  assert.equal(result.exit_code, 0);
});

test('Windows PATH skips dot, cwd and writable roots before resolving every suffix form', async t => {
  const f = fixture(t), bin = path.join(f.dir, 'safe-bin'), other = path.join(f.dir, 'other-root'); fs.mkdirSync(bin); fs.mkdirSync(other);
  for (const bait of [path.join(f.root, 'cmake.exe'), path.join(other, 'cmake.exe')]) fs.writeFileSync(bait, 'bait', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'cmake.EXE'), 'binary', { mode: 0o755 });
  const env = { PATH: [other, '.', f.root, bin].join(';'), PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  for (const command of ['cmake', 'cmake.exe', 'CMAKE.EXE']) {
    const resolved = executable(command, f.root, [f.root, other], { platform: 'win32', env });
    assert.equal(path.resolve(resolved), path.resolve(bin, 'cmake.EXE'));
  }
  assert.throws(() => executable('cmake', f.root, [f.root, other], { platform: 'win32', env: { ...env, PATH: [other, '.', f.root].join(';') } }), { code: 'PATH_NOT_FOUND' });
});

test('native confirmation timeout aborts the injected message box and releases its queue', async t => {
  const f = fixture(t); await f.authorize(); f.settings.setCommandExecEnabled(true);
  let capturedSignal, calls = 0;
  const showMessageBox = async (_owner, options) => {
    capturedSignal = options.signal; calls++;
    if (calls === 2) return { response: 1 };
    return await new Promise(resolve => options.signal.addEventListener('abort', () => resolve({ response: 0 }), { once: true }));
  };
  const queue = createConfirmationQueue((request, signal) => nativeConfirm(request, signal, { showMessageBox }), undefined, 15);
  const request = { operation: '执行本机命令', paths: [], summary: '测试', kind: 'command' };
  const controller = new AbortController();
  await assert.rejects(queue(request, controller.signal), { code: 'CONFIRM_TIMEOUT' });
  assert.equal(capturedSignal?.aborted, true);
  assert.equal(await queue(request, new AbortController().signal), undefined);
});

test('command cwd replacement and symlink escape are rejected after confirmation', async t => {
  const f = fixture(t); await f.authorize(); f.settings.setCommandExecEnabled(true);
  let approve;
  const run = createMainToolRunner(f.settings, { confirm: async () => new Promise(resolve => { approve = resolve; }) });
  const pending = run(job(f, { cwd: f.root, command: cat, args: [] }), new AbortController().signal);
  await new Promise(resolve => setImmediate(resolve));
  const old = f.root + '-old'; fs.renameSync(f.root, old); fs.mkdirSync(f.root);
  approve(true);
  await assert.rejects(pending, { code: 'PATH_NOT_ALLOWED' });
  fs.rmSync(f.root, { recursive: true, force: true }); fs.renameSync(old, f.root);

  const outside = fs.mkdtempSync(path.join(f.dir, 'outside-')), link = path.join(f.root, 'link');
  fs.symlinkSync(outside, link, 'dir');
  await assert.rejects(createMainToolRunner(f.settings, { confirm: async () => { throw new Error('must not prompt'); } })
    (job(f, { cwd: link, command: cat, args: [] }), new AbortController().signal), { code: 'PATH_NOT_ALLOWED' });
});

test('process-group cancellation kills recorded grandchild before PIPE_GRACE', async t => {
  if (process.platform === 'win32') return;
  const f = fixture(t); await f.authorize(); f.settings.setCommandExecEnabled(true);
  const script = path.join(f.dir, 'grandchild-runner'), pidFile = path.join(f.dir, 'grandchild.pid');
  fs.writeFileSync(script, `#!/bin/sh\nsleep 30 &\necho $! > ${JSON.stringify(pidFile)}\nwait\n`, { mode: 0o755 });
  const run = createMainToolRunner(f.settings, { confirm: async () => true });
  const controller = new AbortController();
  let grandchildPid;
  try {
    const pending = run(job(f, { cwd: f.root, command: script, args: [], timeout_seconds: 1 }), controller.signal);
    await untilFile(pidFile);
    grandchildPid = Number(fs.readFileSync(pidFile, 'utf8'));
    const started = Date.now(); controller.abort();
    const result = await pending;
    assert.equal(result.cancelled, true); assert.ok(result.duration_ms < 1500); assert.ok(Date.now() - started < 1500);
    const deadline = Date.now() + 500;
    while (true) {
      let gone = false;
      try {
        process.kill(grandchildPid, 0);
        if (process.platform === 'linux') {
          try {
            const stat = fs.readFileSync(`/proc/${grandchildPid}/stat`, 'utf8');
            gone = /\)\sZ\s/.test(stat);
          } catch (error) {
            gone = error?.code === 'ENOENT';
          }
        }
      } catch (error) {
        if (error?.code !== 'ESRCH') throw error;
        gone = true;
      }
      if (gone) break;
      if (Date.now() >= deadline) throw new Error(`grandchild ${grandchildPid} was not reaped`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  } finally {
    if (grandchildPid) {
      try { process.kill(grandchildPid, 'SIGKILL'); } catch {}
    }
  }
});

test('detached grandchild keeps pipes through the bounded PIPE_GRACE window', async t => {
  if (process.platform === 'win32') return;
  const f = fixture(t); await f.authorize(); f.settings.setCommandExecEnabled(true);
  const script = path.join(f.dir, 'detached-grandchild-runner'), pidFile = path.join(f.dir, 'detached.pid');
  const childCode = `const fs=require('fs');fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setTimeout(()=>{},30000);`;
  const launcherCode = `const cp=require('child_process');const c=cp.spawn(process.execPath,['-e',${JSON.stringify(childCode)}],{detached:true,stdio:['ignore',1,2]});c.unref();`;
  fs.writeFileSync(script, `#!/bin/sh\nnode -e ${JSON.stringify(launcherCode)}\n`, { mode: 0o755 });
  const run = createMainToolRunner(f.settings, { confirm: async () => true });
  const controller = new AbortController();
  try {
    const pending = run(job(f, { cwd: f.root, command: script, args: [], timeout_seconds: 1 }), controller.signal);
    await untilFile(pidFile); controller.abort();
    const result = await pending;
    assert.equal(result.cancelled, true); assert.ok(result.duration_ms >= 1500); assert.ok(result.duration_ms < 4000);
  } finally {
    try { const pid = Number(fs.readFileSync(pidFile, 'utf8')); if (pid) process.kill(pid, 'SIGKILL'); } catch {}
  }
});

test('command audit stores exact bounded fields and excludes secrets and output', t => {
  const f = fixture(t), audit = createAudit(f.settings.userData), secret = 'TOP_SECRET_VALUE';
  audit({ reqId: 'req_' + 'a'.repeat(8), tool: 'desktop_run_command', args: { cwd: f.root, command: '/bin/echo', args: [secret], timeout_seconds: 7, reason: secret },
    code: undefined, durationMs: 4, returnedBytes: 3, truncated: false,
    command: { cwd: f.root, basename: 'echo', timeout_seconds: 7, exit_code: 0, timed_out: false, cancelled: false } });
  const file = path.join(f.settings.userData, 'logs', fs.readdirSync(path.join(f.settings.userData, 'logs'))[0]);
  const line = fs.readFileSync(file, 'utf8').trim(); const row = JSON.parse(line);
  assert.deepEqual(Object.keys(row.command).sort(), ['basename', 'cancelled', 'cwd', 'exit_code', 'timed_out', 'timeout_seconds']);
  assert.equal(row.command.basename, 'echo'); assert.match(row.command.cwd, /^sha256:[0-9a-f]{16}$/);
  assert.doesNotMatch(line, /TOP_SECRET_VALUE|stdout|stderr/);
});

test('command uses shell false, confirms, captures output and truncates each stream', async t => {
  const f = fixture(t); await f.authorize(); f.settings.setCommandExecEnabled(true);
  fs.writeFileSync(path.join(f.root, 'large.txt'), 'x'.repeat(70000));
  const prompts = []; const run = createMainToolRunner(f.settings, { confirm: async request => { prompts.push(request); return true; } });
  const result = await run(job(f, { cwd: f.root, command: cat, args: [path.join(f.root, 'large.txt')], reason: 'build' }), new AbortController().signal);
  assert.equal(result.exit_code, 0); assert.equal(result.stdout.length, 65536); assert.equal(result.stderr.length, 0); assert.equal(result.truncated, true);
  assert.match(prompts[0].paths.join('\n'), /工作目录|程序|参数|超时/);
  assert.equal(prompts[0].title, '工作伙伴 · 本机命令执行确认');
  assert.equal(prompts[0].paths[0], `工作目录：${f.root}`);
  assert.equal(prompts[0].paths[1], `程序：${fs.realpathSync(cat)}`);
  assert.equal(prompts[0].paths[2], `参数：`);
  assert.equal(prompts[0].paths[3], `1. ${JSON.stringify(path.join(f.root, 'large.txt'))}`);
  const rejected = createMainToolRunner(f.settings, { confirm: async () => false });
  await assert.rejects(rejected(job(f, { cwd: f.root, command: cat, args: [f.root] }), new AbortController().signal), { code: 'USER_REJECTED' });
});

test('command timeout and AbortSignal terminate the child process tree', async t => {
  const f = fixture(t); await f.authorize(); f.settings.setCommandExecEnabled(true);
  const run = createMainToolRunner(f.settings, { confirm: async () => true });
  const timed = await run(job(f, { cwd: f.root, command: sleep, args: process.platform === 'win32' ? ['/T', '10'] : ['10'], timeout_seconds: 1 }), new AbortController().signal);
  assert.equal(timed.timed_out, true); assert.equal(timed.cancelled, false);
  const controller = new AbortController(); const pending = run(job(f, { cwd: f.root, command: sleep, args: process.platform === 'win32' ? ['/T', '10'] : ['10'] }), controller.signal);
  setTimeout(() => controller.abort(), 30); const cancelled = await pending;
  assert.equal(cancelled.cancelled, true); assert.equal(cancelled.timed_out, false);
});
