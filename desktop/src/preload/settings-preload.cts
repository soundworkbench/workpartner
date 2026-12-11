import { contextBridge, ipcRenderer } from 'electron';

if (process.isMainFrame) {
  const api = {
    read: () => ipcRenderer.invoke('local-access', 'read'),
    addDirectory: () => ipcRenderer.invoke('local-access', 'addDirectory'),
    removeDirectory: (root: string) => ipcRenderer.invoke('local-access', 'removeDirectory', root),
    setDirectoryAccess: (root: string, access: 'read' | 'readwrite') => ipcRenderer.invoke('local-access', 'setDirectoryAccess', root, access),
    setDesktopControlEnabled: (enabled: boolean) => ipcRenderer.invoke('local-access', 'setDesktopControlEnabled', enabled),
    setCommandExecEnabled: (enabled: boolean) => ipcRenderer.invoke('local-access', 'setCommandExecEnabled', enabled),
    openPermission: (kind: 'accessibility' | 'screen') => ipcRenderer.invoke('local-access', 'openPermission', kind),
    emergencyStop: () => ipcRenderer.invoke('local-access', 'emergencyStop'),
    setDeviceName: (name: string) => ipcRenderer.invoke('local-access', 'setDeviceName', name),
    setPreferred: (value: boolean) => ipcRenderer.invoke('local-access', 'setPreferred', value),
    setPaused: (value: boolean) => ipcRenderer.invoke('local-access', 'setPaused', value),
    logout: () => ipcRenderer.invoke('local-access', 'logout'),
    logoutAll: () => ipcRenderer.invoke('local-access', 'logoutAll'),
    onChanged: (update: () => void) => { ipcRenderer.on('local-access-changed', () => update()); }
  };
  contextBridge.exposeInMainWorld('localAccess', api);
}
