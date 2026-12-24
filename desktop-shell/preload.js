// Preload bridge for the 咸鱼助手 desktop shell.
// Exposes: remembered-login store (OS encrypted), frameless window controls, notifications,
// desktop settings, backup/restore, diagnostics, updater and notification click routing.
const { contextBridge, ipcRenderer } = require('electron');

let progressListener = null;
let notificationClickListener = null;
ipcRenderer.on('fishagent:updater:progress', (_event, payload) => { try { if (progressListener) progressListener(payload); } catch { /* ignore */ } });
ipcRenderer.on('fishagent:notify-clicked', (_event, payload) => { try { if (notificationClickListener) notificationClickListener(payload || {}); } catch { /* ignore */ } });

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
    conversationId: payload && payload.conversationId ? String(payload.conversationId) : undefined,
    silent: Boolean(payload && payload.silent),
  }),
  subscribeNotificationClick: (callback) => { notificationClickListener = typeof callback === 'function' ? callback : null; },
  checkForUpdates: () => ipcRenderer.invoke('fishagent:updater:check'),
  downloadUpdate: () => ipcRenderer.invoke('fishagent:updater:download'),
  installUpdate: () => ipcRenderer.invoke('fishagent:updater:install'),
  getAppVersion: () => ipcRenderer.invoke('fishagent:updater:version'),
  subscribeUpdateProgress: (callback) => { progressListener = typeof callback === 'function' ? callback : null; },
  getDesktopInfo: () => ipcRenderer.invoke('fishagent:desktop:info'),
  setAutoLaunch: (enabled) => ipcRenderer.invoke('fishagent:desktop:set-auto-launch', Boolean(enabled)),
  backupData: () => ipcRenderer.invoke('fishagent:desktop:backup'),
  restoreData: () => ipcRenderer.invoke('fishagent:desktop:restore'),
  getDiagnostics: () => ipcRenderer.invoke('fishagent:desktop:diagnostics'),
  getLogs: (name) => ipcRenderer.invoke('fishagent:desktop:logs', { name: String(name || 'api') }),
  copyText: (text) => ipcRenderer.invoke('fishagent:desktop:copy-text', String(text ?? '')),
  getUpdateConfig: () => ipcRenderer.invoke('fishagent:desktop:update-config:get'),
  setUpdateConfig: (config) => ipcRenderer.invoke('fishagent:desktop:update-config:set', config || {}),
  setTrayStatus: (payload) => ipcRenderer.send('fishagent:tray:status', payload || {}),
});
