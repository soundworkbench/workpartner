import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, opendirSync, openSync, renameSync, statSync, unlinkSync, writeSync, type BigIntStats } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, join, relative } from 'node:path';
import { createRequire } from 'node:module';
import { PathPolicy, contains, type CheckedPath } from './helper-paths.js';
import type { HelperSettings } from './helper-settings.js';
import { checkSignal, type Confirmation } from './helper-confirm.js';
import { fail } from './helper-errors.js';

import { mutationTools } from './helper-tools.js';
const fields = [ ['path', 'content', 'mode', 'create_parents', 'reason'],
  ['source_path', 'destination_path', 'overwrite', 'reason'], ['path', 'reason'] ];
type Args = Record<string, unknown>;
type Confirm = (request: Confirmation, signal: AbortSignal) => Promise<void>;
function stat(name: string) {
  try { return lstatSync(name, { bigint: true }); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
}
function identity(st?: BigIntStats) { return st ? [st.dev, st.ino, st.mode, st.nlink, st.size, st.mtimeNs, st.ctimeNs].join(':') : ''; }

// Atomic no-replace rename, including directories. Loaded only for an actual
// move; no native library is loaded when importing this module on another OS.
let exclusiveMove: ((source: string, destination: string) => void) | undefined;
function move(source: string, destination: string, overwrite: boolean) {
  if (overwrite) { renameSync(source, destination); return; }
  if (!exclusiveMove) {
    const koffi = createRequire(import.meta.url)('koffi');
    const platform = process.platform;
    const lib = koffi.load(platform === 'win32' ? 'kernel32.dll' : platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6');
    const call = platform === 'win32' ? lib.func('int __stdcall MoveFileExW(str16 source, str16 destination, uint32_t flags)') :
      platform === 'darwin' ? lib.func('int renamex_np(str source, str destination, uint32_t flags)') :
      lib.func('int renameat2(int sourceDir, str source, int destinationDir, str destination, uint32_t flags)');
    exclusiveMove = (src, dst) => {
      const result = platform === 'win32' ? call(src, dst, 0) : platform === 'darwin' ? call(src, dst, 4) : call(-100, src, -100, dst, 1);
      if (platform === 'win32' ? !result : result !== 0) {
        if (stat(dst)) fail('FILE_EXISTS');
        fail('PATH_NOT_ALLOWED');
      }
    };
  }
  exclusiveMove(source, destination);
}

export async function executeMutation(name: string, args: Args, settings: HelperSettings, signal: AbortSignal,
  confirm: Confirm, trash: (path: string) => Promise<void>) {
  const index = mutationTools.indexOf(name);
  if (index < 0) fail('TOOL_NOT_SUPPORTED');
  if (!args || Object.keys(args).some(k => k !== 'device_id' && !fields[index].includes(k)) ||
      (args.device_id !== undefined && (typeof args.device_id !== 'string' || !args.device_id || args.device_id.length > 64)) ||
      (args.reason !== undefined && (typeof args.reason !== 'string' || !args.reason.length || args.reason.length > 200 || /[\u0000-\u001f]/.test(args.reason)))) fail('INVALID_PARAMS');
  for (const field of ['overwrite', 'create_parents']) if (args[field] !== undefined && typeof args[field] !== 'boolean') fail('INVALID_PARAMS');
  const mode = args.mode ?? 'overwrite';
  if (index === 0 && (typeof args.content !== 'string' || args.content.includes('\0') || Buffer.from(args.content).toString('utf8') !== args.content ||
      Buffer.byteLength(args.content) > 2 * 1024 * 1024 || !['overwrite', 'create_only', 'append'].includes(mode as string))) fail('INVALID_PARAMS');
  const epoch = settings.epoch;
  const check = () => {
    checkSignal(signal);
    if (settings.epoch !== epoch) fail('USER_STOPPED');
    if (settings.snapshot().paused) fail('USER_STOPPED');
  };
  const policy = () => { check(); return new PathPolicy(settings.grants(), settings.userData); };
  function path(input: unknown) {
    const p = policy();
    const target = p.validateMutation(input as string);
    const grant = p.grants.find(g => contains(g.path, target));
    if (!grant) fail(p.grants.some(g => g.access === 'readwrite') ? 'PATH_NOT_ALLOWED' : 'WRITE_ACCESS_DISABLED');
    if (grant.access !== 'readwrite') fail('WRITE_ACCESS_DISABLED');
    if (p.grants.some(g => contains(target, g.path))) fail('PATH_NOT_ALLOWED');
    return target;
  }
  function inspect(target: string, parents: boolean): BigIntStats | undefined {
    path(target);
    const p = policy();
    const st = stat(target);
    if (st) return p.withResolved(target, false, resolved => {
      if (!resolved.stat.isFile() && !resolved.stat.isDirectory()) fail('PATH_NOT_ALLOWED');
      if (resolved.stat.isFile() && resolved.stat.nlink !== 1n) fail('PATH_NOT_ALLOWED');
      return resolved.stat;
    });
    // Validate the complete target lexically above, and every existing ancestor
    // before creating anything. Broken links are never treated as missing.
    let ancestor = dirname(target);
    while (!stat(ancestor)) { if (!parents) fail('PATH_NOT_FOUND'); ancestor = dirname(ancestor); }
    p.withResolved(ancestor, false, dir => { if (!dir.stat.isDirectory()) fail('NOT_A_DIRECTORY'); });
    return undefined;
  }
  function subtree(target: string, relocated?: string): string {
    const p = policy(), records: string[] = [];
    const deadline = performance.now() + 2000;
    let count = 0;
    function budget(depth: number) {
      check();
      if (depth > 64 || count >= 10000 || performance.now() > deadline) fail('PATH_NOT_ALLOWED');
    }
    function visit(current: string, depth: number, parent?: CheckedPath) {
      budget(depth); count++;
      path(current);
      // Moving a safe basename into a protected context (e.g. .docker/config.json)
      // must also satisfy the policy at its future location.
      if (relocated) path(join(relocated, relative(target, current)));
      p.withResolved(current, false, held => {
        const st = held.stat;
        if ((!st.isFile() && !st.isDirectory()) || (st.isFile() && st.nlink !== 1n)) fail('PATH_NOT_ALLOWED');
        records.push(JSON.stringify([relative(target, current), identity(st)]));
        if (st.isDirectory()) {
          // Stream entries so an oversized directory cannot allocate an
          // unbounded readdir array before the traversal limit is checked.
          const dir = opendirSync(held.name);
          try {
            let entry;
            while ((entry = dir.readSync()) !== null) {
              budget(depth + 1);
              visit(join(current, entry.name), depth + 1, held);
            }
          } finally { dir.closeSync(); }
        }
        held.verify();
        if (identity(statSync(held.name, { bigint: true })) !== identity(st)) fail('PATH_NOT_ALLOWED');
      }, parent);
    }
    visit(target, 0);
    return createHash('sha256').update(records.sort().join('\n')).digest('hex');
  }
  function parent<T>(target: string, create: boolean, visit: (name: string, dir: CheckedPath) => T): T {
    path(target);
    const dir = dirname(target);
    if (!stat(dir)) {
      if (!create) fail('PATH_NOT_FOUND');
      parent(dir, true, (name, held) => { check(); held.verify(); mkdirSync(name, { mode: 0o700 }); });
    }
    return policy().withResolved(dir, false, held => { check(); held.verify(); return visit(join(held.name, basename(target)), held); });
  }
  const source = path(index === 1 ? args.source_path : args.path);
  const destination = index === 1 ? path(args.destination_path) : source;
  if (index === 1 && (contains(source, destination) || contains(destination, source))) fail('PATH_NOT_ALLOWED');
  const before = inspect(source, index === 0 && args.create_parents === true);
  if (index !== 0 && !before) fail('PATH_NOT_FOUND');
  if (index === 0 && before && !before.isFile()) fail('NOT_A_REGULAR_FILE');
  const destBefore = index === 1 ? inspect(destination, false) : before;
  if ((index === 0 && mode === 'create_only' && before) || (index === 1 && !args.overwrite && destBefore)) fail('FILE_EXISTS');
  const sourceTree = index !== 0 && before?.isDirectory() ? subtree(source, index === 1 ? destination : undefined) : undefined;
  const destinationTree = index === 1 && destBefore?.isDirectory() ? subtree(destination) : undefined;
  const content = index === 0 ? Buffer.from(args.content as string, 'utf8') : Buffer.alloc(0);
  await confirm({ operation: index === 0 ? (mode === 'append' ? '追加文件' : before ? '覆盖写入文件' : '创建文件') : index === 1 ? '移动 / 重命名' : '移入回收站',
    paths: index === 1 ? ['源路径：' + source, '目标路径：' + destination] : [source], reason: args.reason as string | undefined,
    summary: index === 0 ? `${content.length} 字节 / ${(args.content as string).split('\n').length} 行；${before ? '已有文件' : '新文件'}；模式：${mode}` :
      index === 1 ? (destBefore ? '将覆盖已有目标' : '不会覆盖已有目标') : '可在系统废纸篓/回收站还原。绝不永久删除。' }, signal);
  check();
  if ((sourceTree !== undefined && subtree(source, index === 1 ? destination : undefined) !== sourceTree) ||
      (destinationTree !== undefined && subtree(destination) !== destinationTree)) fail('PATH_NOT_ALLOWED');
  if (identity(inspect(source, index === 0 && args.create_parents === true)) !== identity(before) ||
      (index === 1 && identity(inspect(destination, false)) !== identity(destBefore))) fail('PATH_NOT_ALLOWED');
  if (index === 2) {
    // Electron requires the real OS path. Final validation and invocation occur
    // in the same JS turn; shell.trashItem is the only deletion primitive here.
    check();
    await trash(source);
    return { path: source, trashed: true };
  }
  if (index === 1) {
    parent(source, false, (src, sourceParent) => parent(destination, false, (dst, destinationParent) => {
      check(); sourceParent.verify(); destinationParent.verify();
      if (identity(stat(src)) !== identity(before) || identity(stat(dst)) !== identity(destBefore)) fail('PATH_NOT_ALLOWED');
      move(src, dst, args.overwrite === true);
    }));
    return { source_path: source, destination_path: destination, overwritten: !!destBefore };
  }
  parent(source, args.create_parents === true, (target, held) => {
    check(); held.verify();
    if (identity(stat(target)) !== identity(before)) fail('PATH_NOT_ALLOWED');
    if (mode === 'append') {
      const fd = openSync(target, constants.O_WRONLY | constants.O_APPEND | (before ? 0 : constants.O_CREAT | constants.O_EXCL) | (constants.O_NOFOLLOW || 0), 0o600);
      try {
        const opened = fstatSync(fd, { bigint: true });
        if (!opened.isFile() || opened.nlink !== 1n || (before && identity(opened) !== identity(before))) fail('PATH_NOT_ALLOWED');
        held.verify(); check(); writeAll(fd, content); fsyncSync(fd);
      } finally { closeSync(fd); }
    } else {
      const temp = join(held.name, '.wp-write-' + randomUUID());
      const fd = openSync(temp, 'wx', before ? Number(before.mode & 0o777n) : 0o600);
      try {
        try { writeAll(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
        check(); held.verify();
        if (identity(stat(target)) !== identity(before)) fail('PATH_NOT_ALLOWED');
        if (mode === 'create_only') linkSync(temp, target); else renameSync(temp, target);
      } finally {
        // Only our private staging file is removed; user deletions use trashItem.
        if (stat(temp)) unlinkSync(temp);
      }
    }
  });
  return { path: source, bytes_written: content.length, mode, existed: !!before };
}
function writeAll(fd: number, content: Buffer) {
  let at = 0;
  while (at < content.length) at += writeSync(fd, content, at, content.length - at);
}
