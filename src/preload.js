'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mueen', {
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (payload) => ipcRenderer.invoke('settings:save', payload),
  clearKey: () => ipcRenderer.invoke('settings:clear-key'),
  pickWorkspace: () => ipcRenderer.invoke('workspace:pick'),
  openWorkspace: () => ipcRenderer.invoke('workspace:open'),
  send: (text, readOnly) => ipcRenderer.invoke('chat:send', { text: text, read_only: !!readOnly }),
  abort: () => ipcRenderer.invoke('chat:abort'),
  reset: () => ipcRenderer.invoke('chat:reset'),
  undo: () => ipcRenderer.invoke('undo:last'),
  sessionInfo: () => ipcRenderer.invoke('session:info'),
  openSessionFolder: () => ipcRenderer.invoke('session:open-folder'),
  respondApproval: (id, approved) => ipcRenderer.invoke('approval:respond', { id: id, approved: !!approved }),
  onEvent: (cb) => {
    const handler = (_e, ev) => cb(ev);
    ipcRenderer.on('agent:event', handler);
    return () => ipcRenderer.removeListener('agent:event', handler);
  },
  onApproval: (cb) => {
    const handler = (_e, req) => cb(req);
    ipcRenderer.on('approval:request', handler);
    return () => ipcRenderer.removeListener('approval:request', handler);
  }
});
