'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const listeners = { stt: new Set(), progress: new Set(), ready: new Set(), update: new Set(), exit: new Set(), auth: new Set() };
ipcRenderer.on('auth:callback', (e, url) => listeners.auth.forEach(f => f(url)));
ipcRenderer.on('engine:stt', (e, m) => listeners.stt.forEach(f => f(m)));
ipcRenderer.on('models:progress', (e, p) => listeners.progress.forEach(f => f(p)));
ipcRenderer.on('engine:ready', (e, m) => listeners.ready.forEach(f => f(m)));
ipcRenderer.on('engine:exit', (e, m) => listeners.exit.forEach(f => f(m)));
ipcRenderer.on('app:update-ready', (e, m) => listeners.update.forEach(f => f(m)));

contextBridge.exposeInMainWorld('ocan', {
  desktop: true,
  info: () => ipcRenderer.invoke('app:info'),
  openExternal: (url) => ipcRenderer.invoke('app:openExternal', url),
  setContentProtection: (on) => ipcRenderer.invoke('app:setContentProtection', !!on),
  onAuthCallback: (f) => { listeners.auth.add(f); return () => listeners.auth.delete(f); },
  models: {
    status: () => ipcRenderer.invoke('models:status'),
    ensure: () => ipcRenderer.invoke('models:ensure'),
    onProgress: (f) => { listeners.progress.add(f); return () => listeners.progress.delete(f); },
    open: () => ipcRenderer.invoke('app:openModels'),
    reset: () => ipcRenderer.invoke('app:resetModels')
  },
  engine: {
    status: () => ipcRenderer.invoke('engine:status'),
    start: () => ipcRenderer.invoke('engine:start'),
    retryOffline: () => ipcRenderer.invoke('engine:retryOffline'),
    setOnline: (on, abortDownload) => ipcRenderer.invoke('engine:setOnline', { on: !!on, abortDownload: !!abortDownload }),
    onReady: (f) => { listeners.ready.add(f); return () => listeners.ready.delete(f); },
    onExit: (f) => { listeners.exit.add(f); return () => listeners.exit.delete(f); }
  },
  tts: { speak: (text, sid, speed) => ipcRenderer.invoke('tts:speak', { text, sid, speed }) },
  /* 2026-11-27 바탕화면 바로가기 (Windows) */
  shortcut: { status: () => ipcRenderer.invoke('shortcut:status'), create: () => ipcRenderer.invoke('shortcut:create') },
  stt: {
    start: (sid) => ipcRenderer.send('stt:start', sid),
    push: (sid, pcm) => ipcRenderer.send('stt:push', sid, pcm),
    stop: (sid) => ipcRenderer.send('stt:stop', sid),
    abort: (sid) => ipcRenderer.send('stt:abort', sid),
    transcribePcm: (pcm) => ipcRenderer.invoke('stt:transcribePcm', pcm),
    on: (f) => { listeners.stt.add(f); return () => listeners.stt.delete(f); }
  },
  update: { onReady: (f) => { listeners.update.add(f); return () => listeners.update.delete(f); }, install: () => ipcRenderer.invoke('app:installUpdate') }
});
