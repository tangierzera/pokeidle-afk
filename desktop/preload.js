const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  // Telemetry and Screen stream events
  onTelemetryUpdate: (callback) => ipcRenderer.on('telemetry-update', (_, data) => callback(data)),
  onScreenFrame: (callback) => ipcRenderer.on('screen-frame', (_, dataUrl) => callback(dataUrl)),
  onStatusChange: (callback) => ipcRenderer.on('status-change', (_, status) => callback(status)),

  // Bot commands
  startBot: (config) => ipcRenderer.invoke('start-bot', config),
  stopBot: () => ipcRenderer.invoke('stop-bot'),
  takeControl: () => ipcRenderer.invoke('take-control'),
  sendClick: (x, y) => ipcRenderer.invoke('send-click', { x, y }),
  reloadGame: () => ipcRenderer.invoke('reload-game'),

  // Config persistence
  saveConfig: (cfg) => ipcRenderer.invoke('save-config', cfg),
  loadConfig: () => ipcRenderer.invoke('load-config'),

  // Window management
  minimizeWindow: () => ipcRenderer.send('window-minimize'),
  closeWindow: () => ipcRenderer.send('window-close')
});
