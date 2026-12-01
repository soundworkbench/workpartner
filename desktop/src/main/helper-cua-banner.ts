import { BrowserWindow, screen, session } from 'electron';
import { fileURLToPath } from 'node:url';
import { testMode } from './test-mode.js';

export function createControlBanner(stop: () => void, testing = testMode) {
  let win: BrowserWindow | undefined, visible = false;
  const page = new URL('../cua-banner/index.html', import.meta.url);
  const resources = new Set([page.href, ...['banner.js', 'banner.css'].map(file => new URL(file, page).href)]);
  function show(active: boolean) {
    visible = active;
    if (testing) return;
    if (!active) { win?.hide(); return; }
    const { x, y, width } = screen.getPrimaryDisplay().workArea;
    if (win) { win.setPosition(Math.round(x + (width - 460) / 2), y + 8); win.showInactive(); return; }
    const local = session.fromPartition('local-control-banner');
    local.webRequest.onBeforeRequest((request, done) => done({ cancel: !resources.has(request.url) }));
    local.setPermissionRequestHandler((_wc, _permission, done) => done(false));
    local.setPermissionCheckHandler(() => false);
    win = new BrowserWindow({ title: '工作伙伴桌面操控急停', width: 460, height: 52, x: Math.round(x + (width - 460) / 2), y: y + 8,
      show: false, focusable: false, alwaysOnTop: true, frame: false, skipTaskbar: true, resizable: false, minimizable: false,
      maximizable: false, fullscreenable: false, webPreferences: { session: local, sandbox: true, contextIsolation: true,
        nodeIntegration: false, webviewTag: false, disableDialogs: true,
        preload: fileURLToPath(new URL('../preload/cua-banner-preload.cjs', import.meta.url)) } });
    const current = win, wc = current.webContents;
    current.setAlwaysOnTop(true, 'screen-saver');
    current.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-frame-navigate', event => event.preventDefault());
    wc.on('will-redirect', event => event.preventDefault());
    wc.ipc.on('desktop-emergency-stop', (event, ...args) => {
      if (!args.length && !wc.isDestroyed() && event.sender === wc && event.senderFrame === wc.mainFrame &&
          event.senderFrame?.url === page.href && wc.getURL() === page.href) stop();
    });
    current.once('ready-to-show', () => { if (visible && !current.isDestroyed()) current.showInactive(); });
    current.once('closed', () => { win = undefined; if (visible) stop(); });
    void current.loadFile(fileURLToPath(page)).catch(() => { if (visible) stop(); });
  }
  return { show, destroy() { visible = false; win?.destroy(); win = undefined; } };
}
