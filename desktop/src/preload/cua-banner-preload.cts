import { contextBridge, ipcRenderer } from 'electron';
if (process.isMainFrame) contextBridge.exposeInMainWorld('desktopStop', { stop: () => ipcRenderer.send('desktop-emergency-stop') });
