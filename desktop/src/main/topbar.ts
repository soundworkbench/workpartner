import type { IpcMainEvent, WebContents } from 'electron';
import type { SettingsView } from './settings-actions.js';

export type TopbarView = {
  brand: string;
  state: 'signed-out' | 'connected' | 'connecting' | 'offline' | 'paused' | 'revoked' | 'controlling';
  label: string;
  title: string;
  action: 'openSettings' | 'emergencyStop';
};
export type TopbarActions = {
  read(): TopbarView;
  openSettings(): void;
  emergencyStop(): void;
};

// Only display data crosses into the toolbar; directory paths and credentials stay in main.
export function topbarState(view: Pick<SettingsView, 'connection' | 'canRevoke' | 'allowedRoots' |
  'desktopControlEnabled' | 'controlling' | 'commandRunning' | 'platform'>, brand: string): TopbarView {
  const shortcut = view.platform === 'macOS' ? '⌘,' : 'Ctrl+,';
  const base = { brand, title: `点击管理授权文件夹与本机桌面操控（${shortcut}）`, action: 'openSettings' as const };
  if (view.commandRunning) return { ...base, state: 'controlling', label: '正在执行本机命令 · 点击急停',
    title: '立即停止本机命令并关闭命令执行授权', action: 'emergencyStop' };
  if (view.controlling) return { ...base, state: 'controlling', label: '正在操控桌面 · 点击急停',
    title: '立即停止桌面操控并关闭桌面操控授权', action: 'emergencyStop' };
  if (view.connection === 'revoked') return { ...base, state: 'revoked', label: '本机访问 · 需重新登录' };
  if (!view.canRevoke) return { ...base, state: 'signed-out', label: '本机访问设置' };
  const labels = { paused: '已暂停', connecting: '连接中', offline: '离线' };
  if (view.connection !== 'connected') return { ...base, state: view.connection, label: '本机访问 · ' + labels[view.connection] };
  const detail = view.desktopControlEnabled ? '桌面操控已开' :
    view.allowedRoots.length ? `已授权 ${view.allowedRoots.length} 个目录` : '未授权目录';
  return { ...base, state: 'connected', label: '本机访问 · ' + detail };
}

export function topbarHandler(owner: WebContents, url: string, actions: TopbarActions) {
  return (event: Pick<IpcMainEvent, 'sender' | 'senderFrame'>, action: unknown, ...args: unknown[]) => {
    const frame = event.senderFrame;
    if (owner.isDestroyed() || event.sender !== owner || !frame || frame !== owner.mainFrame ||
        frame.url !== url || owner.getURL() !== url || args.length) return;
    switch (action) {
      case 'read': return actions.read();
      case 'openSettings': return actions.openSettings();
      case 'emergencyStop': return actions.emergencyStop();
    }
  };
}
