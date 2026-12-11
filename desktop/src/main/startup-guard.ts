import { appendFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

type AppLike = {
  getPath?: (name: any) => string;
  getVersion?: () => string;
  exit?: (code?: number) => void;
};
type DialogLike = { showErrorBox?: (title: string, content: string) => void };

export type StartupGuardOptions = {
  app?: AppLike;
  dialog?: DialogLike;
  productName?: string;
  version?: string;
  testMode?: boolean;
  platform?: string;
  arch?: string;
  electronVersion?: string;
  nodeVersion?: string;
  userDataPath?: string;
  fallbackDir?: string;
  now?: () => Date;
};

function clean(value: unknown): string {
  let text = value instanceof Error ? (value.stack || value.message) : String(value ?? '未知错误');
  // Keep diagnostics useful while ensuring common credential formats never
  // reach the user data directory or a native error dialog.
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/gi, '[凭据已隐藏]');
  text = text.replace(/Cookie:\s*[^\r\n]*/gi, 'Cookie: [凭据已隐藏]');
  text = text.replace(/(["']?(?:authorization|cookie|token|secret|password)["']?\s*[:=]\s*)"((?:\\.|[^"\\])*)"/gi, '[凭据已隐藏]');
  text = text.replace(/(["']?(?:authorization|cookie|token|secret|password)["']?\s*[:=]\s*)'((?:\\.|[^'\\])*)'/gi, '[凭据已隐藏]');
  text = text.replace(/(["']?(?:authorization|cookie|token|secret|password)["']?\s*[:=]\s*)(["']?)([^\s,;}\r\n"']+)\2/gi, '[凭据已隐藏]');
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ');
}

function errorText(error: unknown): string {
  if (error instanceof Error) return clean(error);
  try { return clean(JSON.stringify(error)); } catch { return clean(error); }
}

/**
 * Startup failures are handled before the first window is shown.  The guard
 * deliberately accepts small structural app/dialog objects so it can be
 * tested without loading Electron.
 */
export function createStartupGuard(options: StartupGuardOptions = {}) {
  const app = options.app;
  let product = options.productName || '工作伙伴';
  const version = options.version || (() => { try { return app?.getVersion?.() || '未知'; } catch { return '未知'; } })();
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const electron = options.electronVersion || process.versions.electron || '未知';
  const node = options.nodeVersion || process.versions.node || '未知';
  const now = options.now || (() => new Date());
  let handled = false;
  let armed = true;
  let installed = false;
  const handlers = {
    uncaught: (error: unknown) => { if (armed) report(error); },
    rejected: (reason: unknown) => { if (armed) report(reason); },
  };

  function logCandidates() {
    const candidates: string[] = [];
    if (options.userDataPath) candidates.push(options.userDataPath);
    try { const path = app?.getPath?.('userData'); if (path) candidates.push(path); } catch { /* fall back below */ }
    candidates.push(options.fallbackDir || tmpdir());
    return [...new Set(candidates)].map(directory => join(directory, 'startup-error.log'));
  }
  function pathForLog() {
    for (const file of logCandidates()) {
      try { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); return file; }
      catch { /* Try the next location. */ }
    }
    return join(options.fallbackDir || tmpdir(), 'startup-error.log');
  }

  function write(error: unknown) {
    const stamp = now().toISOString();
    const detail = [
      `[${stamp}] ${product} 启动失败`,
      `version=${clean(version)} platform=${clean(platform)} arch=${clean(arch)} electron=${clean(electron)} node=${clean(node)}`,
      errorText(error),
      '',
    ].join('\n');
    for (const file of logCandidates()) {
      try {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        appendFileSync(file, detail, { encoding: 'utf8', mode: 0o600 });
        return file;
      } catch { /* Try the system temporary directory before giving up. */ }
    }
    return join(options.fallbackDir || tmpdir(), 'startup-error.log');
  }

  function report(error: unknown) {
    if (handled) return pathForLog();
    handled = true;
    const file = write(error);
    if (!options.testMode) {
      try { options.dialog?.showErrorBox?.(`${product} 启动失败`, `程序未能正常启动。\n\n原因：${errorText(error).split('\n')[0]}\n诊断日志：${file}`); } catch { /* Dialog is best effort. */ }
      try { app?.exit?.(1); } catch { /* Exit is best effort. */ }
    }
    return file;
  }

  function install() {
    if (installed) return;
    installed = true;
    process.on('uncaughtException', handlers.uncaught);
    process.on('unhandledRejection', handlers.rejected);
  }
  function disarm() {
    armed = false;
    if (!installed) return;
    installed = false;
    process.off('uncaughtException', handlers.uncaught);
    process.off('unhandledRejection', handlers.rejected);
  }
  const setProductName = (name: unknown) => { if (typeof name === 'string' && name.trim()) product = name.trim(); };
  return { report, handle: report, install, disarm, markReady: disarm, setProductName, get handled() { return handled; }, pathForLog };
}

export const startupFailure = (error: unknown, guard: ReturnType<typeof createStartupGuard>) => guard.report(error);
export { clean as sanitizeStartupError };
export default createStartupGuard;
