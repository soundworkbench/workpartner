import { fail, ToolError } from './helper-errors.js';

export type Confirmation = { operation: string; paths: string[]; summary: string; reason?: string };
export type ConfirmHook = (request: Confirmation, signal: AbortSignal) => Promise<boolean>;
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
  hold?: () => { ready: Promise<unknown>; release(): void }) {
  let tail: Promise<unknown> = Promise.resolve();
  return (request: Confirmation, signal: AbortSignal) => {
    checkSignal(signal);
    // Lock synchronously, before even scheduling dialog preparation. The lock
    // belongs to the actual dialog lifetime, not the abortable caller promise.
    const guard = hold?.();
    const work = tail.then(async () => {
      try {
        await guard?.ready;
        checkSignal(signal);
        const allowed = await hook(request, signal);
        checkSignal(signal);
        if (!allowed) fail('USER_REJECTED');
      } finally { guard?.release(); }
    });
    tail = work.catch(() => {});
    return abortable(work, signal);
  };
}
export async function nativeConfirm(request: Confirmation, signal: AbortSignal) {
  const { dialog, BrowserWindow } = await import('electron');
  checkSignal(signal);
  // macOS unparented message boxes block the main loop and ignore AbortSignal.
  // A dedicated parent makes this an asynchronous, cancellable native sheet.
  const owner = new BrowserWindow({ title: '工作伙伴 · 文件操作确认', width: 500, height: 180,
    show: false, resizable: false, minimizable: false, maximizable: false, autoHideMenuBar: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  const closed = new AbortController();
  owner.once('closed', () => closed.abort());
  owner.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  owner.webContents.on('will-navigate', event => event.preventDefault());
  try {
    owner.show();
    const result = await dialog.showMessageBox(owner, { type: 'warning', title: '工作伙伴 · 本机文件操作确认',
      message: request.operation, detail: [...request.paths, request.summary, ...(request.reason ? ['原因：' + request.reason] : [])].join('\n\n'),
      buttons: ['拒绝', '仅允许本次操作'], defaultId: 0, cancelId: 0, noLink: true,
      signal: AbortSignal.any([signal, closed.signal]) });
    return !closed.signal.aborted && result.response === 1;
  } finally { if (!owner.isDestroyed()) owner.destroy(); }
}
