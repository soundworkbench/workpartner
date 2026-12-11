import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, lstatSync, realpathSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { kill } from 'node:process';
import { PathPolicy, contains } from './helper-paths.js';
import type { HelperSettings } from './helper-settings.js';
import { checkSignal, type Confirmation } from './helper-confirm.js';
import { fail } from './helper-errors.js';
import type { ToolData } from './helper-tools.js';

const MAX_OUTPUT = 65536;
export const DEFAULT_CONFIRM_TIMEOUT_MS = 90000;
const PIPE_GRACE = 2000;
const safeEnvironment = ['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'HOME', 'USERPROFILE', 'TMP', 'TEMP', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM', 'CI', 'NUMBER_OF_PROCESSORS',
  'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432', 'ProgramData', 'APPDATA', 'LOCALAPPDATA', 'SystemDrive', 'ComSpec', 'PROCESSOR_ARCHITECTURE', 'OS', 'USERNAME', 'HOMEDRIVE', 'HOMEPATH', 'CARGO_HOME', 'RUSTUP_HOME', 'DOTNET_ROOT', 'JAVA_HOME', 'VSLANG'];
const blockedPrograms = new Set(['cmd','powershell','pwsh','bash','sh','zsh','fish','dash','ksh','csh','tcsh','wscript','cscript','mshta','osascript','env','rundll32','regsvr32','node','python','python3','py','perl','ruby','php','lua']);
type Args = Record<string, unknown>;
type Confirm = (request: Confirmation, signal: AbortSignal) => Promise<void>;

const executableSuffixes = ['.exe', '.com', '.bat', '.cmd', '.ps1', '.psm1', '.sh', '.py', '.pl', '.rb', '.php', '.lua'];
function programName(value: string) {
  let name = path.basename(value.replaceAll('\\', '/')).toLowerCase();
  // Shell/script wrappers can be nested (for example cmd.exe.bat). Strip the
  // complete chain before comparing with the interpreter deny-list.
  let previous;
  do {
    previous = name;
    for (const suffix of executableSuffixes) if (name.endsWith(suffix)) { name = name.slice(0, -suffix.length); break; }
  } while (name !== previous);
  return name;
}
function controls(value: string) { return /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value); }
function terminate(child: ChildProcess) {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    const taskkill = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' }); taskkill.unref();
  } else { try { kill(-pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already exited */ } } }
}
function collect(stream: NodeJS.ReadableStream | null, state: { chunks: Buffer[]; size: number; truncated: boolean }) {
  stream?.on('data', (chunk: Buffer | string) => {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (state.size >= MAX_OUTPUT) { state.truncated = true; return; }
    const remaining = MAX_OUTPUT - state.size;
    state.chunks.push(value.subarray(0, remaining)); state.size += Math.min(remaining, value.length);
    if (value.length > remaining) state.truncated = true;
  });
}
function utf8Safe(value: Buffer) {
  const end = value.length;
  let continuation = 0;
  while (continuation < end && (value[end - continuation - 1] & 0xc0) === 0x80) continuation++;
  const leadIndex = end - continuation - 1;
  if (leadIndex >= 0) {
    const lead = value[leadIndex];
    const need = lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
    if (need > end - leadIndex) return value.subarray(0, leadIndex).toString('utf8');
  }
  return value.subarray(0, end).toString('utf8');
}
export function executable(command: string, cwd: string, writable: string[], options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {}) {
  const platform = options.platform ?? process.platform;
  const environment = options.env ?? process.env;
  // Keep platform parsing injectable in Linux unit tests while retaining
  // Windows path semantics for real drive/UNC paths.
  const windowsNames = platform === 'win32' && (/^[a-z]:[\\/]/i.test(cwd) || /^[a-z]:[\\/]/i.test(command));
  const pathApi = windowsNames ? path.win32 : path;
  const pathSeparator = platform === 'win32' ? ';' : path.delimiter;
  const inside = (root: string, target: string) => {
    const relative = pathApi.relative(root, target);
    return relative === '' || (relative !== '..' && !relative.startsWith('..' + pathApi.sep) && !pathApi.isAbsolute(relative));
  };
  const name = programName(command);
  if (blockedPrograms.has(name) || /^python(?:3)?(?:\.\d+)*$/.test(name)) fail('INVALID_PARAMS');
  const hasPath = pathApi.isAbsolute(command) || command.includes('/') || command.includes('\\');
  const roots = writable.map(root => { try { return realpathSync(root); } catch { return pathApi.resolve(root); } });
  if (hasPath) {
    if (!pathApi.isAbsolute(command)) fail('INVALID_PARAMS');
    const candidate = pathApi.resolve(command);
    if (roots.some(root => inside(root, candidate))) fail('PATH_NOT_ALLOWED');
    try { if (!lstatSync(candidate).isFile()) fail('PATH_NOT_ALLOWED'); accessSync(candidate, constants.X_OK); } catch { fail('PATH_NOT_FOUND'); }
    const resolved = realpathSync(candidate);
    if (roots.some(root => inside(root, resolved))) fail('PATH_NOT_ALLOWED');
    return resolved;
  }
  const ext = platform === 'win32' ? (environment.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(value => /^\.[^\\/;]+$/i.test(value)) : [''];
  // PATHEXT is case-insensitive on Windows. A command that already has one
  // of the configured suffixes must be looked up verbatim.
  const candidates = platform === 'win32' && ext.some(suffix => command.toLowerCase().endsWith(suffix.toLowerCase()))
    ? [''] : ext;
  for (const dir of (environment.PATH || '').split(pathSeparator)) {
    // Relative PATH entries, including '.', resolve against the command's
    // working directory.  They are never trusted for helper execution: a
    // writable cwd or grant root must not become an executable search path.
    if (!dir || dir === '.') continue;
    const absoluteDir = pathApi.isAbsolute(dir) ? pathApi.resolve(dir) : pathApi.resolve(cwd, dir);
    if (inside(absoluteDir, cwd) || inside(cwd, absoluteDir) || roots.some(root => inside(root, absoluteDir) || inside(absoluteDir, root))) continue;
    for (const suffix of candidates) {
      let candidate = pathApi.resolve(absoluteDir, command + suffix);
      if (roots.some(root => inside(root, candidate)) || inside(cwd, candidate)) continue;
      try {
        let stat;
        try { stat = lstatSync(candidate); }
        catch (error) {
          if (platform !== 'win32') throw error;
          const wanted = pathApi.basename(candidate).toLowerCase();
          const actual = readdirSync(absoluteDir).find(entry => entry.toLowerCase() === wanted);
          if (!actual) throw error;
          candidate = pathApi.join(absoluteDir, actual); stat = lstatSync(candidate);
        }
        if (!stat.isFile()) continue;
        accessSync(candidate, constants.X_OK);
        const resolved = realpathSync(candidate);
        if (roots.some(root => inside(root, resolved)) || inside(cwd, resolved)) continue;
        return resolved;
      } catch { /* keep searching */ }
    }
  }
  fail('PATH_NOT_FOUND');
}
function sanitizedPath(value: string | undefined, cwd: string, writable: string[]) {
  const roots = writable.map(root => { try { return realpathSync(root); } catch { return path.resolve(root); } });
  return (value || '').split(path.delimiter).filter(dir => {
    if (!dir) return false;
    const candidate = path.resolve(dir);
    return !contains(candidate, cwd) && !contains(cwd, candidate) && !roots.some(root => contains(root, candidate) || contains(candidate, root));
  }).join(path.delimiter);
}
export async function confirmWithDeadline(confirm: Confirm, request: Confirmation, signal: AbortSignal,
  confirmTimeoutMs = DEFAULT_CONFIRM_TIMEOUT_MS) {
  let timer: NodeJS.Timeout | undefined;
  const confirmation = new AbortController();
  const propagate = () => confirmation.abort(signal.reason);
  if (signal.aborted) propagate();
  else signal.addEventListener('abort', propagate, { once: true });
  let timedOut = false;
  try {
    const work = confirm(request, confirmation.signal);
    // Observe late hook failures after a timeout so they cannot become
    // unhandled rejections when a custom confirmation UI closes asynchronously.
    work.catch(() => {});
    await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => {
      timedOut = true;
      const error = new Error('confirmation timeout') as Error & { code?: string }; error.code = 'CONFIRM_TIMEOUT'; reject(error);
      // Reject the deadline first so an abort-aware hook that rejects in its
      // abort listener cannot replace CONFIRM_TIMEOUT with its own error.
      confirmation.abort();
    }, Math.max(0, confirmTimeoutMs)); })]);
  } catch (error) { if ((error as { code?: string })?.code === 'CONFIRM_TIMEOUT') fail('CONFIRM_TIMEOUT'); throw error; }
  finally { clearTimeout(timer); signal.removeEventListener('abort', propagate); if (timedOut) confirmation.abort(); }
}

export async function executeCommand(args: Args, settings: HelperSettings, signal: AbortSignal, confirm: Confirm,
  options: { confirmTimeoutMs?: number } | number = {}): Promise<ToolData> {
  if (settings.snapshot().commandExecEnabled !== true) fail('COMMAND_EXEC_DISABLED');
  if (typeof args.cwd !== 'string' || typeof args.command !== 'string' || !Array.isArray(args.args ?? [])) fail('INVALID_PARAMS');
  const command = args.command, argv = (args.args ?? []) as unknown[];
  if (!command || command.length > 256 || controls(command) || argv.length > 64 || argv.some(value => typeof value !== 'string' || value.length > 2048 || controls(value))) fail('INVALID_PARAMS');
  const timeoutSeconds = args.timeout_seconds === undefined ? 60 : Number(args.timeout_seconds);
  if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 300) fail('INVALID_PARAMS');
  if (args.reason !== undefined && (typeof args.reason !== 'string' || !args.reason.length || args.reason.length > 200 || controls(args.reason))) fail('INVALID_PARAMS');
  const epoch = settings.epoch, policy = new PathPolicy(settings.grants(), settings.userData), cwd = policy.validateMutation(args.cwd);
  const grant = policy.grants.filter(item => contains(item.path, cwd)).sort((a, b) => b.path.length - a.path.length)[0];
  if (!grant || grant.access !== 'readwrite') fail('WRITE_ACCESS_DISABLED');
  const first = policy.withResolved(cwd, false, held => ({ path: realpathSync(cwd), dev: String(held.stat.dev), ino: String(held.stat.ino) }));
  const resolvedCwd = first.path, resolvedCommand = executable(command, resolvedCwd, settings.writableRoots());
  const commandIdentity = lstatSync(resolvedCommand, { bigint: true });
  const check = () => { checkSignal(signal); if (settings.epoch !== epoch || settings.snapshot().commandExecEnabled !== true) fail('CANCELLED'); };
  check();
  const displayArgs = (argv as string[]).map((arg, index) => `${index + 1}. ${JSON.stringify(arg)}`);
  await confirmWithDeadline(confirm, { operation: '执行本机命令', title: '工作伙伴 · 本机命令执行确认', kind: 'command',
    paths: [`工作目录：${resolvedCwd}`, `程序：${resolvedCommand}`, ...(displayArgs.length ? ['参数：', ...displayArgs] : ['参数：（无）']), `超时：${timeoutSeconds} 秒`], summary: '命令不会经过 Shell。', reason: args.reason as string | undefined }, signal,
    (typeof options === 'number' ? options : options.confirmTimeoutMs) ?? DEFAULT_CONFIRM_TIMEOUT_MS);
  check();
  const policyAfter = new PathPolicy(settings.grants(), settings.userData), cwdAfter = policyAfter.validateMutation(args.cwd);
  const grantAfter = policyAfter.grants.filter(item => contains(item.path, cwdAfter)).sort((a, b) => b.path.length - a.path.length)[0];
  if (!grantAfter || grantAfter.access !== 'readwrite') fail('WRITE_ACCESS_DISABLED');
  const second = policyAfter.withResolved(cwdAfter, false, held => ({ path: realpathSync(cwdAfter), dev: String(held.stat.dev), ino: String(held.stat.ino) }));
  if (second.dev !== first.dev || second.ino !== first.ino || second.path !== resolvedCwd) fail('PATH_NOT_ALLOWED');
  let commandAfter;
  try { commandAfter = lstatSync(resolvedCommand, { bigint: true }); } catch { fail('PATH_NOT_FOUND'); }
  if (commandAfter.dev !== commandIdentity.dev || commandAfter.ino !== commandIdentity.ino || !commandAfter.isFile()) fail('PATH_NOT_ALLOWED');
  const stdout = { chunks: [], size: 0, truncated: false } as { chunks: Buffer[]; size: number; truncated: boolean }, stderr = { chunks: [], size: 0, truncated: false } as { chunks: Buffer[]; size: number; truncated: boolean };
  const started = Date.now(), env = Object.fromEntries(safeEnvironment.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]!])) as NodeJS.ProcessEnv;
  env.PATH = sanitizedPath(env.PATH, resolvedCwd, settings.writableRoots());
  if (process.platform === 'win32') env.MSBUILDDISABLENODEREUSE = '1';
  const child = spawn(resolvedCommand, argv as string[], { cwd: resolvedCwd, shell: false, windowsHide: true, detached: process.platform !== 'win32', env });
  collect(child.stdout, stdout); collect(child.stderr, stderr);
  let timedOut = false, cancelled = false, settled = false;
  let timer: NodeJS.Timeout | undefined, grace: NodeJS.Timeout | undefined;
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    const settle = (value: { code: number | null; signal: NodeJS.Signals | null }) => { if (settled) return; settled = true; clearTimeout(grace); resolve(value); };
    child.once('error', reject);
    child.once('close', (code, sig) => settle({ code, signal: sig }));
    child.once('exit', (code, sig) => { grace = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); settle({ code, signal: sig }); }, PIPE_GRACE); });
    const stop = (timeout: boolean) => { if (settled) return; timedOut ||= timeout; cancelled ||= !timeout; terminate(child); grace = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); settle({ code: null, signal: null }); }, PIPE_GRACE); };
    const onAbort = () => stop(false); signal.addEventListener('abort', onAbort, { once: true }); timer = setTimeout(() => stop(true), timeoutSeconds * 1000);
    child.once('close', () => { clearTimeout(timer); clearTimeout(grace); signal.removeEventListener('abort', onAbort); });
  });
  return { cwd: resolvedCwd, command: resolvedCommand, args: argv, exit_code: result.code, signal: result.signal, timed_out: timedOut, cancelled,
    duration_ms: Date.now() - started, stdout: utf8Safe(Buffer.concat(stdout.chunks)), stderr: utf8Safe(Buffer.concat(stderr.chunks)), truncated: stdout.truncated || stderr.truncated };
}
