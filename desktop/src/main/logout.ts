import type { DesktopAuth } from './auth.js';

export async function logoutDesktop(all: boolean, relogin: boolean, auth: Pick<DesktopAuth, 'clear' | 'revokeAll'>,
    closePreviews: () => void, clearCookies: (url: string) => Promise<void>, origin: string, previewHost: string,
    navigate: (url: string) => void, clearLocalStorage: (url: string) => Promise<void>) {
  let revokeFailed = false;
  if (all) {
    try { await auth.revokeAll(); } catch { revokeFailed = true; }
  }
  let cleaned = true;
  try { cleaned = auth.clear({ sessionEnded: false }) !== false; } catch { cleaned = false; }
  let previewsClosed = true;
  try { closePreviews(); } catch { previewsClosed = false; }
  const cleanup = await Promise.allSettled([
    ...[origin, 'https://' + previewHost].map(async url => clearCookies(url)),
    Promise.resolve().then(() => clearLocalStorage(origin)),
  ]);
  const cookiesCleaned = cleanup.slice(0, 2).every(result => result.status === 'fulfilled');
  const storageCleaned = cleanup[2].status === 'fulfilled';
  const login = relogin && cleaned && previewsClosed && cookiesCleaned && storageCleaned;
  navigate(origin + (login ? '/_wp/login' : '/_wp/logout'));
  return [revokeFailed && '本机已退出，其他桌面设备的退出未确认',
    !cleaned && '本机凭据清理未完成', !previewsClosed && '预览窗口关闭失败',
    !cookiesCleaned && '登录 Cookie 清理未完成', !storageCleaned && '本地配对记录清理未完成，请重试退出登录'].filter(Boolean).join('；');
}
