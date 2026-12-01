import { contextBridge, ipcRenderer } from 'electron';
import type { TopbarView } from '../main/topbar.js';

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('wpTopbar', {
    read: (): Promise<TopbarView> => ipcRenderer.invoke('wp-topbar-read'),
    openSettings: () => ipcRenderer.send('wp-topbar-open-settings'),
    emergencyStop: () => ipcRenderer.send('wp-topbar-emergency-stop'),
    onState: (update: (view: TopbarView) => void) => {
      ipcRenderer.on('wp-topbar-state', (_event, view: TopbarView) => update(view));
    }
  });
}
