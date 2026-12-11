import { fail, ToolError } from './helper-errors.js';

export type Confirmation = { operation: string; paths: string[]; summary: string; reason?: string; title?: string; kind?: string };
export type ConfirmHook = (request: Confirmation, signal: AbortSignal) => Promise<boolean>;
export type NativeConfirmOptions = {
  // Tests can supply a cancellable message-box implementation without
  // loading Electron's native dialog module.
  showMessageBox?: (owner: unknown, options: Record<string, unknown>) => Promise<{ response: number }>;
};
type NativeConfirmInjection = NativeConfirmOptions | NativeConfirmOptions['showMessageBox'];
export function checkSignal(signal: AbortSignal) {
  if (signal.aborted) throw signal.reason instanceof ToolError ? signal.reason : new ToolError('TOOL_TIMEOUT');
}
export function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason instanceof ToolError ? signal.reason : new ToolError('TOOL_TIMEOUT'));
    if (signal.aborted) { abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

// Keep the queue locked until the native dialog actually closes, even when a
// cancelled caller has already returned. A late affirmative answer is inert.
export function createConfirmationQueue(hook: ConfirmHook = nativeConfirm,
  hold?: () => { ready: Promise<unknown>; release(): void }, timeoutMs = 90000) {
  let tail: Promise<unknown> = Promise.resolve();
  return (request: Confirmation, signal: AbortSignal) => {
    checkSignal(signal);
    // Lock synchronously, before even scheduling dialog preparation. The lock
    // belongs to the actual dialog lifetime, not the abortable caller promise.
    const guard = hold?.();
    const work = tail.then(async () => {
      const confirmation = new AbortController();
      const propagate = () => confirmation.abort(signal.reason);
      let timer: NodeJS.Timeout | undefined;
      try {
        await guard?.ready;
        checkSignal(signal);
        signal.addEventListener('abort', propagate, { once: true });
        const operation = hook(request, confirmation.signal);
        operation.catch(() => {});
        const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => {
          const error = new Error('confirmation timeout') as Error & { code?: string };
          error.code = 'CONFIRM_TIMEOUT'; confirmation.abort(); reject(error);
        }, Math.max(0, timeoutMs)); });
        const allowed = await Promise.race([operation, timeout]);
        checkSignal(signal);
        if (!allowed) fail('USER_REJECTED');
      } catch (error) {
        if ((error as { code?: string })?.code === 'CONFIRM_TIMEOUT') fail('CONFIRM_TIMEOUT');
        throw error;
      } finally {
        clearTimeout(timer); signal.removeEventListener('abort', propagate); confirmation.abort(); guard?.release();
      }
    });
    tail = work.catch(() => {});
    return abortable(work, signal);
  };
}
export async function nativeConfirm(request: Confirmation, signal: AbortSignal, injected: NativeConfirmInjection = {}) {
  const showInjected = typeof injected === 'function' ? injected : injected.showMessageBox;
  const electron = showInjected ? undefined : await import('electron');
  const dialog = electron?.dialog;
  const BrowserWindow = electron?.BrowserWindow;
  checkSignal(signal);
  // macOS unparented message boxes block the main loop and ignore AbortSignal.
  // A dedicated parent makes this an asynchronous, cancellable native sheet.
  const title = request.title || (request.kind === 'command' ? '工作伙伴 · 本机命令执行确认' : '工作伙伴 · 文件操作确认');
  const owner = BrowserWindow ? new BrowserWindow({ title, width: 500, height: 180,
    show: false, resizable: false, minimizable: false, maximizable: false, autoHideMenuBar: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } }) : undefined;
  const closed = new AbortController();
  owner?.once('closed', () => closed.abort());
  owner?.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  owner?.webContents.on('will-navigate', event => event.preventDefault());
  try {
    owner?.show();
    const showMessageBox = showInjected || ((parent: unknown, options: Record<string, unknown>) =>
      dialog!.showMessageBox(parent as Electron.BrowserWindow, options as unknown as Electron.MessageBoxOptions));
    const result = await showMessageBox(owner, { type: 'warning', title,
      message: request.operation, detail: [...request.paths, request.summary, ...(request.reason ? ['原因：' + request.reason] : [])].join('\n\n'),
      buttons: ['拒绝', '仅允许本次操作'], defaultId: 0, cancelId: 0, noLink: true,
      signal: AbortSignal.any([signal, closed.signal]) });
    return !closed.signal.aborted && result.response === 1;
  } finally { if (owner && !owner.isDestroyed()) owner.destroy(); }
}
