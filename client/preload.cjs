const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('nex', {
  subscribe(handle) {
    const listener = (_, packet) => handle(packet)
    ipcRenderer.on('snapshot', listener)
    ipcRenderer.send('ready')
    return () => ipcRenderer.removeListener('snapshot', listener)
  },
  command: (message) => ipcRenderer.send('command', message),
  choose: (kind) => ipcRenderer.invoke('choose', kind)
})
