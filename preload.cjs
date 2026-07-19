const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  onYouTubeEvent: (callback) => {
    ipcRenderer.removeAllListeners('youtube-event');
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('youtube-event', listener);
    return listener;
  },
  removeYouTubeEvent: (listener) => {
    ipcRenderer.removeListener('youtube-event', listener);
  },
  onYouTubeStatus: (callback) => {
    ipcRenderer.removeAllListeners('youtube-status');
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('youtube-status', listener);
    return listener;
  },
  removeYouTubeStatus: (listener) => {
    ipcRenderer.removeListener('youtube-status', listener);
  },
  speak: (text) => ipcRenderer.send('speak-text', text),
  setVoice: (voice) => ipcRenderer.send('set-voice', voice),
  setMute: (value) => ipcRenderer.send('set-mute', value),
  connectYouTube: (options) => ipcRenderer.send('connect-youtube', options),
  disconnectYouTube: () => ipcRenderer.send('disconnect-youtube'),
  readSound: (filePath) => ipcRenderer.invoke('read-sound', filePath),
  listSounds: () => ipcRenderer.invoke('list-sounds'),
  chooseSoundFile: () => ipcRenderer.invoke('dialog:openFile'),
});
