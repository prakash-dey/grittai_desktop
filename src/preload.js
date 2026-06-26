const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('clinicFinder', {
  pickTextFile: () => ipcRenderer.invoke('clinics:pick-text-file'),
  getPocOptions: () => ipcRenderer.invoke('clinics:get-poc-options'),
  startSearch: (input, selectedPocs) => ipcRenderer.invoke('clinics:start-search', { input, selectedPocs }),
  openOutput: () => ipcRenderer.invoke('clinics:open-output'),
  listDebugHtml: () => ipcRenderer.invoke('debug:list-html'),
  readDebugHtml: (fileName) => ipcRenderer.invoke('debug:read-html', fileName),
  openDebugFolder: () => ipcRenderer.invoke('debug:open-folder'),
  downloadDebugHtml: (fileName) => ipcRenderer.invoke('debug:download-html', fileName),
  deleteDebugHtml: () => ipcRenderer.invoke('debug:delete-html'),
  getLicenseState: () => ipcRenderer.invoke('license:get-state'),
  activateLicense: (key) => ipcRenderer.invoke('license:activate', key),
  deactivateLicense: () => ipcRenderer.invoke('license:deactivate'),
  onProgress: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('clinics:progress', listener);
    return () => ipcRenderer.removeListener('clinics:progress', listener);
  },
});
