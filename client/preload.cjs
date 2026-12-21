const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('nex', {
  onAppearance(handle) {
    const listener = (_, value, error) => handle(value, error)
    ipcRenderer.on('appearance:changed', listener)
    ipcRenderer.send('appearance:ready')
    return () => ipcRenderer.removeListener('appearance:changed', listener)
  },
  setAppearance: (value) => ipcRenderer.invoke('appearance:set', value),
  subscribe(handle) {
    const listener = (_, packet) => handle(packet)
    ipcRenderer.on('snapshot', listener)
    ipcRenderer.send('ready')
    return () => ipcRenderer.removeListener('snapshot', listener)
  },
  command: (message) => ipcRenderer.send('command', message),
  choose: (kind) => ipcRenderer.invoke('choose', kind)
})
