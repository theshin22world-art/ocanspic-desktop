/* ===== 오캔스픽 데스크톱 — Electron 메인 ===== */
'use strict';
const { app, BrowserWindow, ipcMain, session, utilityProcess, shell, dialog, Menu, systemPreferences } = require('electron');
const path = require('path');
const fs = require('fs');
const models = require('./models');

let win = null, engine = null, engineReady = false, engineTtsReady = false;
const sttActive = new Set();     // 열려 있는 받아쓰기 세션 (TTS 팩이 늦게 받아져 엔진을 다시 켤 때 말하는 중에는 건드리지 않는다)
const batchPending = new Map();  // 통째 받아쓰기(stt:transcribePcm) id 별 resolve
let batchSeq = 0;
const pending = new Map();      // tts id 별 resolve
/* 2026-12-15 v1.8.0 한글 윈도우 계정(C:\Users\박희원\...)이면 ASCII 공용 경로로 옮겨 쓴다 (기존에 받은 정상 팩은 자동 이관) */
const legacyModelsDir = () => path.join(app.getPath('userData'), 'models');
const modelsDir = () => { try { return models.resolveModelsDir(app.getPath('userData')); } catch (e) { return legacyModelsDir(); } };
const onlineFlagPath = () => path.join(app.getPath('userData'), 'online-voice-v2.flag');
const legacyFlagPath = () => path.join(app.getPath('userData'), 'online-voice.flag');
const hasOnlineFlag = () => { try { return fs.existsSync(onlineFlagPath()); } catch (e) { return false; } };
const setOnlineFlag = (on) => { try { if (on) fs.writeFileSync(onlineFlagPath(), String(app.getVersion() || '1.8.5')); else if (fs.existsSync(onlineFlagPath())) fs.unlinkSync(onlineFlagPath()); } catch (e) {} };
const clearLegacyFlag = () => {
  try { if (fs.existsSync(legacyFlagPath())) fs.unlinkSync(legacyFlagPath()); } catch (e) {}
  try {
    if (fs.existsSync(onlineFlagPath())) {
      const v = String(fs.readFileSync(onlineFlagPath(), 'utf8') || '').trim();
      if (!v || v === '1' || /^(1\.[0-7]\.|1\.8\.[0-4]($|\.))/.test(v)) fs.unlinkSync(onlineFlagPath());
    }
  } catch (e) {}
};

/* 단일 인스턴스 + 딥링크 (ocanspic://auth?...) */
const PROTO = 'ocanspic';
if (process.defaultApp) { if (process.argv.length >= 2) app.setAsDefaultProtocolClient(PROTO, process.execPath, [path.resolve(process.argv[1])]); }
else app.setAsDefaultProtocolClient(PROTO);
let pendingUrl = null;
function handleDeepLink(url) {
  if (!url || url.indexOf(PROTO + '://') !== 0) return;
  if (win && !win.isDestroyed()) { win.webContents.send('auth:callback', url); if (win.isMinimized()) win.restore(); win.focus(); }
  else pendingUrl = url;
}
if (!app.requestSingleInstanceLock()) { app.quit(); }
app.on('second-instance', (e, argv) => {
  const u = argv.find(a => a.indexOf(PROTO + '://') === 0); if (u) handleDeepLink(u);
  if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
});
app.on('open-url', (e, url) => { e.preventDefault(); handleDeepLink(url); });   // macOS

function createWindow() {
  win = new BrowserWindow({
    width: 1240, height: 860, minWidth: 900, minHeight: 640,
    backgroundColor: '#FFFFFF',
    title: '오캔스픽',
    icon: path.join(__dirname, 'build', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false, spellcheck: false }
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^(https?:|mailto:)/i.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => {
    if (/^mailto:/i.test(url)) { e.preventDefault(); shell.openExternal(url); }
  });
  /* 2026-11-27 창 제목은 항상 「오캔스픽」 (페이지 <title> 이 바뀌어도 타이틀 바는 그대로) */
  win.on('page-title-updated', (e) => { e.preventDefault(); win.setTitle('오캔스픽'); });
  win.on('closed', () => { win = null; });
  win.webContents.on('did-finish-load', () => {
    if (process.platform === 'win32') {
      try { win.webContents.setVisualZoomLevelLimits(1, 4); } catch (e) {}
    }
    if (pendingUrl) { win.webContents.send('auth:callback', pendingUrl); pendingUrl = null; }
    const u = process.argv.find(a => a.indexOf(PROTO + '://') === 0);
    if (u) { win.webContents.send('auth:callback', u); }
  });
}
ipcMain.handle('app:openExternal', (e, url) => { if (/^(https?:|mailto:)/i.test(url)) shell.openExternal(url); return true; });
ipcMain.handle('app:setContentProtection', (e, on) => {
  if (win && !win.isDestroyed()) {
    try { win.setContentProtection(!!on); } catch (err) {}
  }
  return true;
});

/* 마이크 권한: 한 번 허용하면 끝 (OS 권한은 별도) */
function setupPermissions() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((wc, permission, cb, details) => {
    const ok = ['media', 'audioCapture', 'clipboard-read', 'clipboard-sanitized-write', 'notifications'].includes(permission);
    /* 2026-11-27 macOS: 앱의 마이크 관문(79k_consent)이 처음 마이크를 열 때 macOS 마이크 허용 창을 한 번만 띄우고 그 결과를 그대로 쓴다 (이중 창 없음) */
    const wantsMic = permission === 'media' && (!details || !details.mediaTypes || details.mediaTypes.indexOf('audio') >= 0);
    if (ok && wantsMic && process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('microphone') !== 'granted') {
      systemPreferences.askForMediaAccess('microphone').then((g) => cb(!!g)).catch(() => cb(false));
      return;
    }
    cb(ok);
  });
  ses.setPermissionCheckHandler((wc, permission) => ['media', 'audioCapture', 'clipboard-read', 'clipboard-sanitized-write'].includes(permission));
}

/* ---------- 엔진 프로세스 ---------- */
/* 2026-12-03 엔진 실패를 화면까지 전달: 초기화 오류 · 90초 안에 준비 안 됨 · 짧은 시간에 3번 연속 비정상 종료 → engineInitErr 를 채우고
   'engine:exit' 로 { initError } 를 보낸다 (preload 가 이미 넘기는 통로). 화면은 «음성 엔진 다시 받기»(resetModels → ensure)를 띄운다.
   engineInitErr 가 있는 동안은 자동 재시작하지 않는다 (무한 재시작 방지) */
let engineInitErr = null, initTimer = null, crashTimes = [], lastStderr = '';
const INIT_MS = 30000;
function engineFail(msg) {
  engineInitErr = msg || '음성 엔진을 시작하지 못했습니다.';
  setOnlineFlag(true);
  clearTimeout(initTimer); initTimer = null;
  const e = engine; engine = null; engineReady = false;
  if (e) { try { e.removeAllListeners('exit'); e.kill(); } catch (x) {} }
  pending.forEach((r) => r({ error: 'engine-failed' })); pending.clear();
  batchPending.forEach((r) => r({ error: 'engine-failed' })); batchPending.clear(); sttActive.clear(); engineTtsReady = false;
  sendR('engine:exit', { code: -1, initError: engineInitErr, stderr: lastStderr.slice(-500), onlineFallback: true });
}
function startEngine() {
  if (engine || engineInitErr || hasOnlineFlag()) return;
  let espeakDir = null;
  try { espeakDir = models.ensureAsciiEspeak(modelsDir()); } catch (e) {}
  lastStderr = '';
  const me = engine = utilityProcess.fork(path.join(__dirname, 'engine.js'), [], { serviceName: 'ocanspic-speech', stdio: 'pipe' });
  if (me.stderr) {
    me.stderr.on('data', (chunk) => {
      lastStderr = (lastStderr + String(chunk || '')).slice(-800);
    });
  }
  me.on('message', (m) => {
    if (engine !== me) return;
    if (m.type === 'ready') { clearTimeout(initTimer); initTimer = null; engineReady = true; engineTtsReady = m.ttsReady !== false; sendR('engine:ready', { speakers: m.speakers, sampleRate: m.sampleRate, ms: m.ms, asrReady: m.asrReady !== false, ttsReady: engineTtsReady, ttsError: m.ttsError || null }); return; }
    if (m.type === 'batch-result') { const r = batchPending.get(m.id); if (r) { batchPending.delete(m.id); r(m); } return; }
    if (m.type === 'tts') { const r = pending.get(m.id); if (r) { pending.delete(m.id); r(m); } return; }
    if (m.type && m.type.indexOf('stt-') === 0) { if (m.type === 'stt-ended' || m.type === 'stt-error') sttActive.delete(m.sid); sendR('engine:stt', m); return; }
    if (m.type === 'init-error' || (m.type === 'error' && m.at === 'init')) {
      console.error('[engine] init', m.code || '', m.error, lastStderr);
      const msg = m.code === 'dll'
        ? '이 PC 환경에서 오프라인 음성 모듈을 불러오지 못했습니다. 온라인 음성 모드로 바로 학습할 수 있습니다.'
        : '음성 엔진 초기화 실패 (' + (m.code || 'init') + '): ' + String(m.error || '').slice(0, 160);
      engineFail(msg);
      return;
    }
    if (m.type === 'error') { console.error('[engine]', m.at, m.error); sendR('engine:error', m); }
  });
  me.on('exit', (code) => {
    if (engine !== me) return;
    engine = null; clearTimeout(initTimer); initTimer = null;
    const wasReady = engineReady; engineReady = false; engineTtsReady = false;
    pending.forEach((r) => r({ error: 'engine-exit' })); pending.clear();
    batchPending.forEach((r) => r({ error: 'engine-exit' })); batchPending.clear(); sttActive.clear();
    if (lastStderr) console.error('[engine] exit', code, lastStderr);
    const now = Date.now(); crashTimes = crashTimes.filter((t) => now - t < 120000); crashTimes.push(now);
    if (crashTimes.length >= 3) { engineFail(wasReady ? '음성 엔진이 사용 중 반복 종료되어 온라인 음성 모드로 전환했습니다.' : '음성 엔진이 시작 직후 반복 종료되어 온라인 음성 모드로 전환했습니다.'); return; }
    sendR('engine:exit', { code, stderr: lastStderr.slice(-300) });
  });
  initTimer = setTimeout(() => { if (engine === me && !engineReady) engineFail('음성 엔진 준비 시간이 초과되어 온라인 음성 모드로 전환했습니다.'); }, INIT_MS);
  me.postMessage({ type: 'init', dir: modelsDir(), espeakDir });
}
function sendR(ch, data) { if (win && !win.isDestroyed()) win.webContents.send(ch, data); }

/* ---------- IPC ---------- */
let downloading = null, downloadCtl = null;
/* 받아온 뒤 엔진 상태 맞추기: 엔진이 없으면 켜고, 받아쓰기만 켜 둔 상태(ttsReady false)였으면 음성팩이 생겼으니 말하는 중이 아닐 때 다시 켠다 */
function restartEngineWhenIdle(tries) {
  tries = tries || 0;
  if (hasOnlineFlag()) return;
  if (!engine) { startEngine(); return; }
  if (engineReady && engineTtsReady) return;
  if (!engineReady) return;   // 아직 켜지는 중이면 그대로 둔다
  if (sttActive.size && tries < 60) { setTimeout(() => restartEngineWhenIdle(tries + 1), 2000); return; }
  clearTimeout(initTimer); initTimer = null;
  const e = engine; engine = null; engineReady = false; engineTtsReady = false;
  try { e.removeAllListeners('exit'); e.kill(); } catch (x) {}
  startEngine();
}
ipcMain.handle('models:status', () => models.status(modelsDir()));
ipcMain.handle('models:ensure', async () => {
  if (downloading) return downloading;
  /* 실패하면(시간 초과 · 끊김 · 크기 불일치) downloading 을 비우고 오류를 화면으로 → «다시 시도» 버튼. 다시 부르면 새로 시작한다 */
  downloadCtl = new AbortController();
  const ctl = downloadCtl;
  downloading = models.ensure(modelsDir(), (p) => sendR('models:progress', p), ctl.signal)
    .then((st) => { downloading = null; downloadCtl = null; if (st.asrReady) { engineInitErr = null; crashTimes = []; restartEngineWhenIdle(); } return st; })
    .catch((e) => { downloading = null; downloadCtl = null; throw e; });
  return downloading;
});
/* 2026-12-15 v1.8.0 온라인 음성 영구 전환: 진행 중인 내려받기를 깨끗이 끊고 online-voice-v2.flag 를 남겨 다음 실행부터 다시 받지 않는다
   (설정 화면 "오프라인 음성 엔진 다시 시도" 가 on:false 로 풀어 준다) */
ipcMain.handle('engine:setOnline', (e, arg) => {
  const on = !!(arg && arg.on), abort = !!(arg && arg.abortDownload);
  if (on && abort && downloadCtl) { try { downloadCtl.abort(); } catch (x) {} }
  if (on) {
    setOnlineFlag(true);
    clearTimeout(initTimer); initTimer = null;
    if (engine) { const en = engine; engine = null; engineReady = false; engineTtsReady = false; try { en.removeAllListeners('exit'); en.kill(); } catch (x) {} }
  } else { setOnlineFlag(false); }
  return { onlineFallback: hasOnlineFlag() };
});
ipcMain.handle('engine:status', () => ({ ready: engineReady, ttsReady: engineTtsReady, running: !!engine, error: engineInitErr, onlineFallback: hasOnlineFlag() }));
ipcMain.handle('engine:start', () => { if (!hasOnlineFlag() && models.status(modelsDir()).asrReady) { if (engine) restartEngineWhenIdle(); else startEngine(); } return { running: !!engine, error: engineInitErr, onlineFallback: hasOnlineFlag() }; });
ipcMain.handle('engine:retryOffline', () => {
  clearTimeout(initTimer); initTimer = null;
  if (engine) { const e = engine; engine = null; engineReady = false; engineTtsReady = false; try { e.removeAllListeners('exit'); e.kill(); } catch (x) {} }
  engineInitErr = null; crashTimes = [];
  setOnlineFlag(false);
  const st = models.status(modelsDir());
  if (st.asrReady) { startEngine(); return { ok: true, needDownload: false, ttsMissing: !st.ttsReady }; }
  return { ok: true, needDownload: true };
});
let ttsSeq = 0;
ipcMain.handle('tts:speak', (e, { text, sid, speed }) => new Promise((resolve) => {
  if (!engine || !engineReady || !engineTtsReady) return resolve({ error: 'engine-not-ready' });   // 받아쓰기만 켜진 상태면 음성 합성은 앱이 온라인 음성으로 돌린다
  const id = ++ttsSeq;
  pending.set(id, resolve);
  engine.postMessage({ type: 'tts', id, text, sid: sid | 0, speed: speed || 1 });
  setTimeout(() => { if (pending.has(id)) { pending.delete(id); resolve({ error: 'timeout' }); } }, 60000);
}));
ipcMain.on('stt:start', (e, sid) => { if (engine && engineReady) { sttActive.add(sid); engine.postMessage({ type: 'stt-start', sid }); } else sendR('engine:stt', { type: 'stt-error', sid, error: 'engine-not-ready' }); });
ipcMain.on('stt:push', (e, sid, pcm) => { if (engine) engine.postMessage({ type: 'stt-push', sid, pcm }); });
ipcMain.on('stt:stop', (e, sid) => { if (engine) engine.postMessage({ type: 'stt-stop', sid }); else sendR('engine:stt', { type: 'stt-ended', sid }); });   /* 엔진이 이미 없어도 앱이 끝 신호를 기다리다 멈추지 않게 */
ipcMain.on('stt:abort', (e, sid) => { sttActive.delete(sid); if (engine) engine.postMessage({ type: 'stt-abort', sid }); else sendR('engine:stt', { type: 'stt-ended', sid }); });
/* 2026-12-15 v1.8.0 녹음 전체(16kHz mono Float32)를 로컬 Whisper 로 한 번에 받아 적는다: 클라우드가 막혔을 때 2차 구제. 긴 녹음은 엔진이 25초 이하로 나눠 처리 */
ipcMain.handle('stt:transcribePcm', (e, pcm) => new Promise((resolve) => {
  if (!engine || !engineReady) return resolve({ error: 'engine-not-ready' });
  let f32 = null;
  try { f32 = pcm instanceof Float32Array ? pcm : (ArrayBuffer.isView(pcm) ? new Float32Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength)) : new Float32Array(pcm)); } catch (x) { return resolve({ error: 'bad-pcm' }); }
  if (!f32 || f32.length < 3200) return resolve({ text: '', chunks: 0, dur: 0 });
  const id = ++batchSeq;
  batchPending.set(id, resolve);
  engine.postMessage({ type: 'stt-batch', id, pcm: f32 });
  setTimeout(() => { if (batchPending.has(id)) { batchPending.delete(id); resolve({ error: 'timeout' }); } }, 240000);
}));
ipcMain.handle('app:info', () => ({ version: app.getVersion(), platform: process.platform, modelsDir: modelsDir(), userData: app.getPath('userData') }));
ipcMain.handle('app:openModels', () => shell.openPath(modelsDir()));
ipcMain.handle('app:resetModels', () => {
  /* 엔진을 먼저 끄고(파일 잠금 해제) 모델 폴더를 지운다. 이후 화면이 models.ensure 로 다시 받는다 */
  clearTimeout(initTimer); initTimer = null;
  if (engine) { const e = engine; engine = null; engineReady = false; engineTtsReady = false; try { e.removeAllListeners('exit'); e.kill(); } catch (x) {} }
  engineInitErr = null; crashTimes = [];
  setOnlineFlag(false);
  try { fs.rmSync(modelsDir(), { recursive: true, force: true }); } catch (e) {}
  try { fs.rmSync(legacyModelsDir(), { recursive: true, force: true }); } catch (e) {}   /* 옛 경로에 남은 팩이 다시 이관되지 않게 */
  return true;
});

/* ---------- 바탕화면 바로가기 (Windows) 2026-11-27 ----------
   Microsoft Store(MSIX/AppX) 설치본은 설치 때 바탕화면 아이콘이 생기지 않는다 → 앱에서 만들어 준다.
   · 스토어 설치본: explorer.exe shell:AppsFolder\<패키지 패밀리 이름>!<앱 ID> 로 연다 (설치 폴더가 업데이트마다 바뀌어도 동작)
   · 일반 설치본(NSIS 등): 실행 파일을 직접 가리킨다 */
const lnkPath = () => path.join(app.getPath('desktop'), '오캔스픽.lnk');
function storeAumid() {
  const m = process.execPath.match(/^(.*\\WindowsApps\\([^\\]+))\\/i);
  if (!m) return null;
  const parts = m[2].split('_');   /* 이름_버전_아키텍처_리소스ID_게시자ID */
  if (parts.length < 5) return null;
  let appId = 'OCansPic';   /* package.json build.appx.applicationId */
  try { const x = fs.readFileSync(path.join(m[1], 'AppxManifest.xml'), 'utf8').match(/<Application\b[^>]*\bId="([^"]+)"/); if (x) appId = x[1]; } catch (e) {}
  return parts[0] + '_' + parts[parts.length - 1] + '!' + appId;
}
function writeShortcut(op) {
  if (process.platform !== 'win32') return { ok: false, reason: 'platform' };
  let opts;
  if (process.windowsStore) {
    const id = storeAumid(); if (!id) return { ok: false, reason: 'store-id' };
    opts = { target: path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe'), args: 'shell:AppsFolder\\' + id, icon: process.execPath, iconIndex: 0, description: '오캔스픽' };
  } else {
    opts = { target: process.execPath, cwd: path.dirname(process.execPath), icon: process.execPath, iconIndex: 0, description: '오캔스픽' };
  }
  return { ok: shell.writeShortcutLink(lnkPath(), op, opts), store: !!process.windowsStore };
}
ipcMain.handle('shortcut:status', () => ({ supported: process.platform === 'win32', exists: process.platform === 'win32' && fs.existsSync(lnkPath()), store: !!process.windowsStore }));
ipcMain.handle('shortcut:create', () => { try { return writeShortcut(fs.existsSync(lnkPath()) ? 'replace' : 'create'); } catch (e) { return { ok: false, reason: String((e && e.message) || e) }; } });
/* 스토어 업데이트로 설치 폴더가 바뀌면 바로가기 아이콘 경로도 새로 맞춘다 (이미 만든 바로가기가 있을 때만) */
function refreshShortcut() { try { if (process.platform === 'win32' && process.windowsStore && fs.existsSync(lnkPath())) writeShortcut('replace'); } catch (e) {} }

/* ---------- 자동 업데이트 (GitHub Releases) ---------- */
function setupUpdater() {
  try {
    const { autoUpdater } = require('electron-updater');
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on('update-downloaded', (info) => {
      sendR('app:update-ready', { version: info.version });
    });
    ipcMain.handle('app:installUpdate', () => autoUpdater.quitAndInstall());
    /* Microsoft Store(appx) 설치본은 스토어가 업데이트를 맡는다: GitHub 릴리스 확인 안 함 */
    if (app.isPackaged && !process.windowsStore) {
      const CHECK_GAP = 10 * 60 * 1000;
      let lastCheck = 0;
      const checkUpdates = () => {
        const now = Date.now();
        if (now - lastCheck < CHECK_GAP) return;
        lastCheck = now;
        autoUpdater.checkForUpdatesAndNotify().catch(() => {});
      };
      checkUpdates();
      const t = setInterval(checkUpdates, CHECK_GAP);
      if (t && t.unref) t.unref();
      app.on('browser-window-focus', checkUpdates);
    }
  } catch (e) {}
}

app.whenReady().then(() => {
  /* 2026-11-27 macOS 는 메뉴가 있어야 Cmd+C · V · X · A · Z(편집), Cmd+Q(종료), Cmd+W(창 닫기)가 동작한다. Windows 는 메뉴 없음 그대로 */
  if (process.platform === 'darwin') Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]));
  else Menu.setApplicationMenu(null);
  setupPermissions();
  clearLegacyFlag();
  createWindow();
  if (!hasOnlineFlag() && models.status(modelsDir()).asrReady) startEngine();
  setupUpdater();
  refreshShortcut();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', () => { if (engine) { try { engine.kill(); } catch (e) {} } });
