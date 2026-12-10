'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('listDesktop', {
  isElectron: true,
  getAutosaveDir: () => ipcRenderer.invoke('list:get-autosave-dir'),
  openAutosaveDir: () => ipcRenderer.invoke('list:open-autosave-dir'),
  openFolder: (dirPath) => ipcRenderer.invoke('list:open-folder', dirPath),
  selectProjectFolder: (defaultPath) =>
    ipcRenderer.invoke('list:select-project-folder', defaultPath),
  writeAutosave: (payload) => ipcRenderer.invoke('list:write-autosave', payload),
  writeProjectToFolder: (payload) =>
    ipcRenderer.invoke('list:write-project-to-folder', payload),
  signInWithGoogle: (payload) => ipcRenderer.invoke('list:google-sign-in', payload),
  cancelGoogleSignIn: () => ipcRenderer.invoke('list:google-sign-in-cancel'),
  loadGoogleSession: () => ipcRenderer.invoke('list:google-session-load'),
  saveGoogleSession: (payload) => ipcRenderer.invoke('list:google-session-save', payload),
  clearGoogleSession: () => ipcRenderer.invoke('list:google-session-clear'),
  getAppVersion: () => ipcRenderer.invoke('list:get-app-version'),
  readClipboard: () => ipcRenderer.invoke('list:read-clipboard'),
  getUpdateState: () => ipcRenderer.invoke('list:updater-get-state'),
  checkForUpdates: () => ipcRenderer.invoke('list:updater-check'),
  installUpdate: () => ipcRenderer.invoke('list:updater-install'),
  onUpdateStatus: (callback) => {
    if (typeof callback !== 'function') {
      return () => {};
    }
    const listener = (_event, state) => {
      callback(state);
    };
    ipcRenderer.on('list:updater-status', listener);
    return () => {
      ipcRenderer.removeListener('list:updater-status', listener);
    };
  },
});
