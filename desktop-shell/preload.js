// Preload bridge for the 咸鱼助手 desktop shell.
// Exposes: remembered-login store (OS encrypted), frameless window controls, notifications.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('fishagentDesktop', {
  loadRememberedLogin: () => ipcRenderer.invoke('fishagent:remembered-login:load'),
  saveRememberedLogin: (input) => ipcRenderer.invoke('fishagent:remembered-login:save', {
    email: String(input && input.email ? input.email : ''),
    password: String(input && input.password ? input.password : ''),
  }),
  clearRememberedLogin: () => ipcRenderer.invoke('fishagent:remembered-login:clear'),
  minimizeWindow: () => ipcRenderer.send('fishagent:window:minimize'),
  toggleMaximizeWindow: () => ipcRenderer.send('fishagent:window:toggle-maximize'),
  closeWindow: () => ipcRenderer.send('fishagent:window:close'),
  focusWindow: () => ipcRenderer.send('fishagent:window:focus'),
  showNotification: (payload) => ipcRenderer.invoke('fishagent:notify', {
    title: String(payload && payload.title ? payload.title : '咸鱼助手'),
    body: String(payload && payload.body ? payload.body : ''),
  }),
  checkForUpdates: () => ipcRenderer.invoke('fishagent:updater:check'),
  downloadUpdate: () => ipcRenderer.invoke('fishagent:updater:download'),
  installUpdate: () => ipcRenderer.invoke('fishagent:updater:install'),
  getAppVersion: () => ipcRenderer.invoke('fishagent:updater:version'),
  subscribeUpdateProgress: (callback) => { progressListener = typeof callback === 'function' ? callback : null; },
});

let progressListener = null;
ipcRenderer.on('fishagent:updater:progress', (_event, payload) => { try { if (progressListener) progressListener(payload); } catch { /* ignore */ } });
