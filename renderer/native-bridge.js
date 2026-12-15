/* ===== 오캔스픽 데스크톱 브리지: 브라우저 음성 API 를 내장 엔진(Kokoro · Whisper) 및 온라인 폴백으로 연결 =====
   앱 스크립트보다 먼저 로드된다. */
(function () {
  'use strict';
  /* 2026-12-15 v1.8.0 16kHz 리샘플러: 마이크 컨텍스트가 OS 기본 48000Hz · 44100Hz 로 열려도 Whisper 에는 정확히 16000Hz 로 넘긴다.
     낱말 단위 평균(다운샘플 시 앨리어싱 억제) + 조각 경계 보존용 꼬리 이월. 데스크톱이 아니어도 정의만 해 둔다 (단위 시험용) */
  function makeResampler(inRate) {
    var r = (inRate || 16000) / 16000, tail = new Float32Array(0);
    return function (x) {
      if (!x || !x.length) return new Float32Array(0);
      if (Math.abs(r - 1) < 1e-9) return x;
      var buf = x;
      if (tail.length) { buf = new Float32Array(tail.length + x.length); buf.set(tail); buf.set(x, tail.length); }
      var n, out, i;
      if (r < 1) {   /* 16kHz 보다 낮은 입력: 선형 보간 */
        n = Math.max(0, Math.floor((buf.length - 1) / r)); out = new Float32Array(n);
        for (i = 0; i < n; i++) { var p = i * r, k = Math.floor(p), f = p - k; out[i] = buf[k] * (1 - f) + (buf[k + 1] !== undefined ? buf[k + 1] : buf[k]) * f; }
        tail = buf.slice(Math.min(buf.length, Math.floor(n * r)));
        return out;
      }
      n = Math.floor(buf.length / r); out = new Float32Array(n);
      for (i = 0; i < n; i++) {
        var a = Math.floor(i * r), b = Math.min(buf.length, Math.ceil((i + 1) * r)), sum = 0;
        if (b <= a) b = a + 1;
        for (var j = a; j < b; j++) sum += buf[j];
        out[i] = sum / (b - a);
      }
      tail = buf.slice(Math.min(buf.length, Math.floor(n * r)));
      return out;
    };
  }
  function resampleTo16k(f32, inRate) { return makeResampler(inRate)(f32); }
  try { window.__ocanResampleTo16k = resampleTo16k; window.__ocanMakeResampler = makeResampler; } catch (e0) {}
  if (!window.ocan || !window.ocan.desktop) return;
  var O = window.ocan;
  /* 2026-12-10 v1.5.8: 영구 온라인 모드 판정은 메인 프로세스의 online-voice-v2.flag 하나로 단일화한다.
     기존 6초 타이머가 localStorage 에 남긴 ocan_desktop_online_voice 흔적은 혼합 상태 방지를 위해 부팅 시 청소한다. */
  try { localStorage.removeItem('ocan_desktop_online_voice'); } catch (e) {}
  window.IS_DESKTOP = true;
  window.DESKTOP_ONLINE_VOICE = false;
  window.DESKTOP_OFFLINE_TTS = true;   /* 2026-12-15 false 면 오프라인 음성 합성(Kokoro)이 없다: 받아쓰기(Whisper)만 오프라인이고 문제 읽기는 온라인 음성팩 · 기기 음성 */

  /* ---------- 엔진 준비 상태 ---------- */
  var engineReady = false, ttsReady = true, readyWaiters = [], engineErr = null, packWarmed = false, onlineNotified = false;
  function canUseOnline() { return !engineReady || !ttsReady; }   /* 문제 읽기(TTS) 기준: 엔진이 없거나 Kokoro 가 없으면 온라인 음성 */
  function whenEngine() {
    if (engineReady || engineErr || window.DESKTOP_ONLINE_VOICE) return Promise.resolve();
    return new Promise(function (r) {
      var settled = false;
      var done = function () { if (settled) return; settled = true; r(); };
      readyWaiters.push(done);
      /* 엔진이 아직 워밍업 중(최대 30초)일 때 사용자가 바로 말하기를 누르면 2.5초만 기다린 뒤 이번 호출만 온라인 폴백으로 막힘없이 처리 */
      setTimeout(done, 2500);
    });
  }
  function flushWaiters() { readyWaiters.splice(0).forEach(function (f) { f(); }); }

  function warmOnlineVoicePacks() {
    if (packWarmed) return;
    var T = window.ttsPack;
    if (!T) { setTimeout(warmOnlineVoicePacks, 600); return; }
    packWarmed = true;
    var wait = function (n) { return (T.ready && T.ready() || n <= 0) ? Promise.resolve() : new Promise(function (r) { setTimeout(r, 250); }).then(function () { return wait(n - 1); }); };
    wait(20).then(function () {
      try { T.ensure(['sound'], { toast: false }).catch(function () {}); } catch (e) {}
      if (!T.has('core') && T.installCore) { T.installCore(function () {}).catch(function () {}); }
    });
  }

  function enterOnlineMode(silent) {
    var wasOnline = !!window.DESKTOP_ONLINE_VOICE;
    window.DESKTOP_ONLINE_VOICE = true;
    flushWaiters();
    if (setupEl) { setupEl.remove(); setupEl = null; }
    warmOnlineVoicePacks();
    try { document.dispatchEvent(new CustomEvent('ocan:onlinevoice')); } catch (e) {}
    try { syncVoiceRow(); } catch (e2) {}
    if (!silent && !wasOnline && !onlineNotified) {
      onlineNotified = true;
      var showNotice = function () { if (window.toast) window.toast('이 PC 환경에 맞춰 클라우드 온라인 음성 모드로 자동 연결되었습니다.'); };
      if (window.toast) showNotice(); else setTimeout(showNotice, 1200);
    }
  }

  O.engine.onReady(function (m) {
    engineReady = true; engineErr = null;
    ttsReady = !(m && m.ttsReady === false);
    window.DESKTOP_ONLINE_VOICE = false;
    window.DESKTOP_OFFLINE_TTS = ttsReady;
    if (!ttsReady) warmOnlineVoicePacks();
    flushWaiters(); paintSetup();
    try { syncVoiceRow(); } catch (e) {}
    setTimeout(function () { try { if (!window.DESKTOP_ONLINE_VOICE && ttsReady) { var v = chosen(); O.tts.speak('Hi, welcome back.', v.sid, 1).catch(function () {}); } } catch (e) {} }, 400);
  });
  O.engine.onExit(function (m) {
    engineReady = false;
    if ((m && (m.initError || m.onlineFallback)) || window.DESKTOP_ONLINE_VOICE) {
      engineErr = (m && m.initError) || engineErr || 'offline-unavailable';
      /* 오류 화면으로 학습자를 가로막지 않고 온라인 음성 모드로 전환 + 토스트 1회 안내 */
      enterOnlineMode(false);
      return;
    }
    setTimeout(function () { if (!window.DESKTOP_ONLINE_VOICE) O.engine.start(); }, 1500);
  });
  O.engine.status().then(function (s) {
    if (s.onlineFallback) { enterOnlineMode(true); return; }
    if (s.ready) { engineReady = true; ttsReady = s.ttsReady !== false; window.DESKTOP_OFFLINE_TTS = ttsReady; window.DESKTOP_ONLINE_VOICE = false; flushWaiters(); }
    else if (s.error) { engineErr = s.error; enterOnlineMode(false); }
  });

  /* ---------- 음성 인식: 내장 Whisper + 온라인 클라우드 Whisper 자동 폴백 ---------- */
  var micStream = null, micCtx = null, seq = 0, live = {}, idleMicT = null;
  function getMic() {
    if (idleMicT) { clearTimeout(idleMicT); idleMicT = null; }
    var tr = micStream && micStream.getAudioTracks ? micStream.getAudioTracks()[0] : null;
    if (micStream && micStream.active && tr && tr.readyState === 'live') return Promise.resolve(micStream);
    var c = { audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } };
    return (window.gumTimeout ? window.gumTimeout(c, 8000) : navigator.mediaDevices.getUserMedia(c))
      .then(function (s) { micStream = s; return s; });
  }
  O.stt.on(function (m) {
    var r = live[m.sid]; if (!r) return;
    if (m.type === 'stt-started') { r._started = true; r.onstart && r.onstart({}); }
    else if (m.type === 'stt-result') {
      if (!m.text) return;
      var alt = { transcript: m.text, confidence: 0.92 };
      var res = [alt]; res.isFinal = true; res.length = 1;
      var list = [res]; list.length = 1;
      r.onresult && r.onresult({ resultIndex: 0, results: list });
    }
    else if (m.type === 'stt-speech') { r.onspeechstart && m.speaking && r.onspeechstart({}); }
    else if (m.type === 'stt-ended') { r._teardown(); delete live[m.sid]; r.onend && r.onend({}); }
    else if (m.type === 'stt-error') {
      if (!engineReady) { window.DESKTOP_ONLINE_VOICE = true; r._teardown(); delete live[m.sid]; r.onend && r.onend({}); return; }
      r.onerror && r.onerror({ error: 'audio-capture', message: m.error }); r._teardown(); delete live[m.sid]; r.onend && r.onend({});
    }
  });

  function startOnlineStt(self, stream) {
    var sid = self._sid;
    if (!live[sid]) return;
    var chunks = [], mime = '';
    try {
      if (window.MediaRecorder && MediaRecorder.isTypeSupported) {
        mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'].find(function (t) { return MediaRecorder.isTypeSupported(t); }) || '';
      }
      self._mrec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    } catch (e) {
      self.onerror && self.onerror({ error: 'audio-capture', message: String(e && e.message || e) });
      self._teardown(); delete live[sid]; self.onend && self.onend({});
      return;
    }
    self._started = true;
    self._aborted = false;
    self.onstart && self.onstart({});

    /* 짧은 퀴즈(continuous === false)는 말 끝 침묵 감지로 자동 마감 */
    micCtx = micCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (micCtx.state === 'suspended') micCtx.resume();
    var src = micCtx.createMediaStreamSource(stream);
    var an = micCtx.createAnalyser(); an.fftSize = 1024;
    src.connect(an);
    self._onlSrc = src; self._onlAn = an;
    var buf = new Float32Array(an.fftSize), vad = window.MicVad ? new window.MicVad(1450) : null, spokeOnce = false, lastT = Date.now();
    self._onlIv = setInterval(function () {
      if (!live[sid] || self._stopping) return;
      an.getFloatTimeDomainData(buf);
      var sum = 0; for (var i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      var rms = Math.sqrt(sum / buf.length), now = Date.now(), dt = Math.max(10, now - lastT); lastT = now;
      window.__nativeMicLvl = { v: rms, t: now };
      if (rms > 0.02 && !spokeOnce) { spokeOnce = true; self.onspeechstart && self.onspeechstart({}); }
      if (vad) {
        if (!self.continuous && vad.feed(rms, now, dt) === 'end') self.stop();   /* 2026-12-15 연속 발화(시험)는 1.45초 숨고르기에서 끊지 않는다 */
      }
    }, 40);

    self._mrec.ondataavailable = function (ev) { if (ev.data && ev.data.size > 0) chunks.push(ev.data); };
    self._mrec.onstop = function () {
      var wasAborted = self._aborted;
      self._teardown();
      if (wasAborted || !live[sid]) { delete live[sid]; self.onend && self.onend({}); return; }
      var blob = new Blob(chunks, { type: mime || 'audio/webm' });
      if (!spokeOnce || blob.size < 1200 || !window.whisperTranscribe) {
        delete live[sid]; self.onend && self.onend({}); return;
      }
      if (window.whisperReady && !window.whisperReady()) {
        if (window.toast) window.toast('온라인 음성 인식을 사용하려면 설정 : 사용자 설정에서 고정밀 AI 음성인식 · 채점 동의를 켜 주세요.');
        delete live[sid]; self.onend && self.onend({}); return;
      }
      window.whisperTranscribe(blob, { mode: self.continuous ? 'exam' : 'quiz' }).then(function (w) {
        if (w && w.text && live[sid]) {
          var alt = { transcript: w.text, confidence: w.confidence || 0.9 };
          var res = [alt]; res.isFinal = true; res.length = 1;
          var list = [res]; list.length = 1;
          self.onresult && self.onresult({ resultIndex: 0, results: list });
        }
      }).catch(function () {}).then(function () {
        delete live[sid];
        self.onend && self.onend({});
      });
    };
    try { self._mrec.start(200); } catch (e) {
      self._teardown(); delete live[sid]; self.onend && self.onend({});
    }
  }

  function NativeSR() {
    this.lang = 'en-US'; this.continuous = true; this.interimResults = true; this.maxAlternatives = 1;
    this._sid = 0; this._node = null; this._src = null; this._mrec = null; this._onlIv = null; this._onlSrc = null; this._onlAn = null;
    this._started = false; this._stopping = false; this._aborted = false; this._rs = null; this._engineSent = false;
  }
  NativeSR.prototype.start = function () {
    var self = this;
    if (self._sid) throw new DOMException('already started', 'InvalidStateError');
    self._sid = ++seq; var sid0 = self._sid; live[sid0] = self; self._stopping = false; self._aborted = false; self._engineSent = false;
    whenEngine().then(getMic).then(function (stream) {
      if (!live[sid0] || self._sid !== sid0) { self._teardown(); return; }
      if (!engineReady) { startOnlineStt(self, stream); return; }
      micCtx = micCtx || new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
      if (micCtx.state === 'suspended') micCtx.resume();
      self._src = micCtx.createMediaStreamSource(stream);
      self._node = micCtx.createScriptProcessor(4096, 1, 1);
      var sid = self._sid;
      self._node.onaudioprocess = function (e) {
        if (!live[sid] || self._stopping) return;
        var ch = e.inputBuffer.getChannelData(0);
        var s2 = 0; for (var k = 0; k < ch.length; k += 4) s2 += ch[k] * ch[k];
        window.__nativeMicLvl = { v: Math.sqrt(s2 / Math.max(1, Math.ceil(ch.length / 4))), t: Date.now() };
        var pcm16 = self._rs ? self._rs(ch) : new Float32Array(ch);
        if (pcm16.length) O.stt.push(sid, pcm16.buffer === ch.buffer ? new Float32Array(pcm16) : pcm16);
      };
      self._rs = makeResampler(micCtx.sampleRate);   /* 컨텍스트가 48000Hz · 44100Hz 로 열려 있어도 엔진에는 16000Hz 만 */
      self._src.connect(self._node); self._node.connect(micCtx.destination);
      self._engineSent = true;
      O.stt.start(sid);
    }).catch(function (e) {
      var err = (e && e.name === 'NotAllowedError') ? 'not-allowed' : 'audio-capture';
      self.onerror && self.onerror({ error: err, message: String(e && e.message || e) });
      delete live[self._sid]; self._sid = 0;
      self.onend && self.onend({});
    });
  };
  NativeSR.prototype._teardown = function () {
    if (this._onlIv) { clearInterval(this._onlIv); this._onlIv = null; }
    try { if (this._onlSrc) this._onlSrc.disconnect(); if (this._onlAn) this._onlAn.disconnect(); } catch (e) {}
    this._onlSrc = null; this._onlAn = null; this._mrec = null;
    try { if (this._node) { this._node.disconnect(); this._node.onaudioprocess = null; } if (this._src) this._src.disconnect(); } catch (e) {}
    this._node = null; this._src = null; this._sid = 0; this._started = false; this._rs = null; this._engineSent = false;
    window.__nativeMicLvl = null;
    var s0 = micStream;
    if (idleMicT) clearTimeout(idleMicT);
    idleMicT = setTimeout(function () {
      idleMicT = null;
      if (Object.keys(live).length || micStream !== s0) return;
      try { if (s0) s0.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
      if (micStream === s0) micStream = null;
    }, 900);
  };
  NativeSR.prototype.stop = function () {
    if (!this._sid) return;
    var sid = this._sid, self = this;
    this._stopping = true;
    if (this._mrec) {
      if (this._mrec.state !== 'inactive') {
        try { this._mrec.stop(); return; } catch (e) {}
      }
      this._teardown(); delete live[sid]; if (this.onend) this.onend({});
      return;
    }
    if (!this._engineSent) {
      this._teardown(); delete live[sid]; if (this.onend) this.onend({});
      return;
    }
    O.stt.stop(sid);
    /* 엔진 응답(stt-ended)이 끝내 오지 않아도 onend 는 반드시 한 번 불리게 한다 (앱이 마무리 대기에서 멈추지 않게) */
    setTimeout(function () { if (live[sid] === self) { self._teardown(); delete live[sid]; self.onend && self.onend({}); } }, 5000);
  };
  NativeSR.prototype.abort = function () {
    if (!this._sid) return;
    var sid = this._sid, self = this;
    this._stopping = true; this._aborted = true;
    if (this._mrec) {
      if (this._mrec.state !== 'inactive') {
        try { this._mrec.stop(); return; } catch (e) {}
      }
      this._teardown(); delete live[sid]; if (this.onend) this.onend({});
      return;
    }
    if (!this._engineSent) {
      this._teardown(); delete live[sid]; if (this.onend) this.onend({});
      return;
    }
    O.stt.abort(sid);
    setTimeout(function () { if (live[sid] === self) { self._teardown(); delete live[sid]; self.onend && self.onend({}); } }, 2000);
  };
  window.SpeechRecognition = NativeSR;
  window.webkitSpeechRecognition = NativeSR;

  /* ---------- TTS: 내장 Kokoro + 온라인 음성팩/OS 영어 음성 자동 폴백 ---------- */
  var VOICES = [
    { sid: 3, name: 'Kokoro · Sarah', lang: 'en-US', d: '미국 여성 · 차분' },
    { sid: 1, name: 'Kokoro · Bella', lang: 'en-US', d: '미국 여성 · 밝음' },
    { sid: 2, name: 'Kokoro · Nicole', lang: 'en-US', d: '미국 여성 · 부드러움' },
    { sid: 4, name: 'Kokoro · Sky', lang: 'en-US', d: '미국 여성' },
    { sid: 0, name: 'Kokoro · Default', lang: 'en-US', d: '미국 여성 · 기본 혼합' },
    { sid: 5, name: 'Kokoro · Adam', lang: 'en-US', d: '미국 남성' },
    { sid: 6, name: 'Kokoro · Michael', lang: 'en-US', d: '미국 남성 · 낮음' },
    { sid: 7, name: 'Kokoro · Emma', lang: 'en-GB', d: '영국 여성' },
    { sid: 8, name: 'Kokoro · Isabella', lang: 'en-GB', d: '영국 여성' },
    { sid: 9, name: 'Kokoro · George', lang: 'en-GB', d: '영국 남성' },
    { sid: 10, name: 'Kokoro · Lewis', lang: 'en-GB', d: '영국 남성' }
  ].map(function (v) { v.voiceURI = 'kokoro:' + v.sid; v.localService = true; v.default = v.sid === 3; return v; });
  var outCtx = null, curSrc = null, curToken = 0, webTts = null;
  function ctx() { outCtx = outCtx || new (window.AudioContext || window.webkitAudioContext)(); if (outCtx.state === 'suspended') outCtx.resume(); return outCtx; }
  function chosen() {
    var want = window.store ? (window.store.s().voiceURI || '') : '';
    return VOICES.find(function (v) { return v.voiceURI === want; }) || VOICES[0];
  }
  function splitSentences(t) {
    var parts = String(t).replace(/\s+/g, ' ').trim().match(/[^.!?]+[.!?]+["')\]]*|[^.!?]+$/g) || [t];
    var out = []; parts.forEach(function (p) { p = p.trim(); if (!p) return; if (out.length && p.split(' ').length < 3) out[out.length - 1] += ' ' + p; else out.push(p); });
    return out;
  }
  function decodePcm16(b64) {
    var bin = atob(b64), n = bin.length >> 1, out = new Float32Array(n);
    for (var i = 0; i < n; i++) { var v = bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8); if (v & 0x8000) v -= 0x10000; out[i] = v / 32768; }
    return out;
  }
  function playBuf(samples, sr, token) {
    return new Promise(function (res) {
      if (token !== curToken) return res(false);
      var c = ctx(), b = c.createBuffer(1, samples.length, sr);
      b.getChannelData(0).set(samples);
      var s = c.createBufferSource(); s.buffer = b; s.connect(c.destination);
      var done = false, fin = function () { if (done) return; done = true; clearTimeout(g); if (curSrc === s) curSrc = null; res(true); };
      var g = setTimeout(fin, Math.ceil(samples.length / sr * 1000) + 2000);
      curSrc = s; s.onended = fin; s.start();
    });
  }
  function getWebTts() { return window.__ocanWebTts || webTts; }
  function installTts() {
    if (window.__ocanWebTts) {
      webTts = window.__ocanWebTts;
    } else if (!webTts && window.ttsSpeak && !window.ttsSpeak.__nativeKokoro) {
      webTts = {
        voices: window.ttsVoices && !window.ttsVoices.__nativeKokoro ? window.ttsVoices : null,
        voice: window.ttsVoice && !window.ttsVoice.__nativeKokoro ? window.ttsVoice : null,
        rank: window.ttsRank && !window.ttsRank.__nativeKokoro ? window.ttsRank : null,
        label: window.ttsLabel && !window.ttsLabel.__nativeKokoro ? window.ttsLabel : null,
        status: window.ttsStatus && !window.ttsStatus.__nativeKokoro ? window.ttsStatus : null,
        advice: window.ttsAdvice && !window.ttsAdvice.__nativeKokoro ? window.ttsAdvice : null,
        cancel: window.ttsCancel && !window.ttsCancel.__nativeKokoro ? window.ttsCancel : null,
        release: window.ttsRelease && !window.ttsRelease.__nativeKokoro ? window.ttsRelease : null,
        prefetch: null,
        speak: window.ttsSpeak
      };
    }
    var fnVoices = function () { var w = getWebTts(); return canUseOnline() && w && w.voices ? w.voices() : VOICES.slice(); };
    var fnVoice = function () { var w = getWebTts(); return canUseOnline() && w && w.voice ? w.voice() : chosen(); };
    var fnRank = function (v) { var w = getWebTts(); return canUseOnline() && w && w.rank ? w.rank(v) : 100; };
    var fnLabel = function (v) { var w = getWebTts(); return canUseOnline() && w && w.label ? w.label(v) : { name: v.name + ' (' + (v.d || v.lang) + ')', tag: '신경망 · 오프라인', q: 100 }; };
    var fnStatus = function () {
      var w = getWebTts();
      if (canUseOnline() && w && w.status) { var st = w.status(); st.usable = true; return st; }
      return { supported: true, ready: engineReady, count: VOICES.length, voice: chosen(), usable: true };
    };
    var fnAdvice = function () {
      if (canUseOnline()) return ['<b>현재 온라인 음성 모드로 동작 중입니다.</b> 오캔스픽 클라우드 신경망 음성팩과 시스템 영어 음성을 함께 사용합니다.'];
      return ['<b>오캔스픽 데스크톱은 내장 신경망 음성(Kokoro)을 씁니다.</b> 인터넷이 없어도 재생되고, 위 목록에서 목소리를 고를 수 있습니다.'];
    };
    var fnCancel = function () {
      curToken++; try { if (curSrc) curSrc.stop(); } catch (e) {} curSrc = null; window.__ttsBusy = false;
      var w = getWebTts(); if (w && w.cancel && !w.cancel.__nativeKokoro) { try { w.cancel(); } catch (e) {} }
    };
    var fnRelease = function () { window.__ttsBusy = false; var w = getWebTts(); if (w && w.release && !w.release.__nativeKokoro) { try { w.release(); } catch (e) {} } };
    var fnPrefetch = function (text) {
      if (!text || canUseOnline()) return;
      var v = chosen(), rate = window.store ? (window.store.s().rate || 0.95) : 0.95;
      whenEngine().then(function () { if (!engineReady || !ttsReady) return; splitSentences(text).forEach(function (s) { O.tts.speak(s, v.sid, rate).catch(function () {}); }); });
    };
    var speakFn = function (text, opts) {
      opts = opts || {};
      var w = getWebTts();
      if (canUseOnline() && w && w.speak && !w.speak.__nativeKokoro) return w.speak(text, opts);
      var v = chosen(), rate = opts.rate || (window.store ? (window.store.s().rate || 0.95) : 0.95);
      window.ttsCancel();
      var token = ++curToken;
      window.__ttsBusy = true;
      var sents = splitSentences(text);
      var reqs = sents.map(function () { return null; });
      function req(i) { if (i < sents.length && !reqs[i]) reqs[i] = O.tts.speak(sents[i], v.sid, rate); return reqs[i]; }
      return whenEngine().then(function () {
        var w2 = getWebTts();
        if (!engineReady || !ttsReady) {
          window.__ttsBusy = false;
          return (w2 && w2.speak && !w2.speak.__nativeKokoro) ? w2.speak(text, opts) : false;
        }
        req(0);
        var chain = Promise.resolve(true);
        sents.forEach(function (s, i) {
          chain = chain.then(function (ok) {
            if (!ok || token !== curToken) return false;
            req(i + 1);
            return req(i).then(function (r) {
              if (!r || r.error || token !== curToken) return false;
              return playBuf(decodePcm16(r.pcm16), r.sampleRate, token);
            });
          });
        });
        return chain;
      }).then(function (ok) { if (token === curToken) window.__ttsBusy = false; return !!ok; })
        .catch(function () { window.__ttsBusy = false; var w3 = getWebTts(); return (w3 && w3.speak && !w3.speak.__nativeKokoro) ? w3.speak(text, opts) : false; });
    };
    [fnVoices, fnVoice, fnRank, fnLabel, fnStatus, fnAdvice, fnCancel, fnRelease, fnPrefetch, speakFn].forEach(function (fn) { fn.__nativeKokoro = true; });
    window.ttsVoices = fnVoices;
    window.ttsVoice = fnVoice;
    window.ttsRank = fnRank;
    window.ttsLabel = fnLabel;
    window.ttsStatus = fnStatus;
    window.ttsAdvice = fnAdvice;
    window.ttsCancel = fnCancel;
    window.ttsRelease = fnRelease;
    window.ttsPrefetch = fnPrefetch;
    window.ttsSpeak = speakFn;
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', installTts); else installTts();
  setTimeout(installTts, 0);

  /* ---------- 음성 엔진 준비 화면 (멈춤 원천 차단: 언제든 온라인 음성 모드로 즉시 진입 가능) ---------- */
  var setupEl = null, lastP = null, setupErr = null, setupDone = false;
  function fmtMB(b) { return (b / 1048576).toFixed(b > 100e6 ? 0 : 1) + 'MB'; }
  function supportLineHTML() {
    return '<div class="ocs-help">도움이 필요하신가요? <button type="button" class="ocs-link" id="ocsCopyHelp">고객지원 이메일 복사 (wichonl@vibivi.co.kr)</button></div>';
  }
  function paintSetup() {
    if (!setupEl) return;
    if ((setupDone && engineReady) || window.DESKTOP_ONLINE_VOICE) { setupEl.remove(); setupEl = null; return; }
    var h = '<div class="ocs-box"><div class="ocs-mk">OCansPic<i></i></div>';
    if (!setupDone) {
      h += '<h2>처음 한 번, 음성 엔진을 내려받습니다</h2>'
        + '<p>영어 음성(Kokoro)과 음성 인식(Whisper)을 이 PC에 설치합니다. 약 530MB이며 한 번만 받으면 이후에는 오프라인에서도 동작합니다.</p>';
      if (setupErr) {
        h += '<p class="ocs-err">내려받기에 실패했습니다: ' + esc(setupErr) + '</p>'
          + '<div class="ocs-acts"><button type="button" class="ocs-btn" id="ocsOnline">온라인 음성으로 바로 학습 시작</button>'
          + '<button type="button" class="ocs-btn ghost" id="ocsRetry">다시 시도</button></div>'
          + supportLineHTML();
      } else if (lastP) {
        var pct = Math.round(lastP.overall * 100);
        h += '<div class="ocs-bar"><i style="width:' + pct + '%"></i></div>'
          + '<div class="ocs-row"><span>' + esc(lastP.name) + (lastP.phase === 'done' ? ' 완료' : '') + '</span><span>' + fmtMB(lastP.received) + ' / ' + fmtMB(lastP.total) + ' · 전체 ' + pct + '%</span></div>'
          + '<p class="ocs-dim">받으면서 바로 압축을 풀기 때문에 마지막에 잠시 멈춘 것처럼 보일 수 있습니다.</p>'
          + '<div class="ocs-acts"><button type="button" class="ocs-btn ghost" id="ocsOnline">내려받는 동안 온라인 음성으로 먼저 시작</button></div>';
      } else {
        h += '<div class="ocs-bar"><i style="width:0"></i></div><div class="ocs-row"><span>연결 중...</span><span></span></div>'
          + '<div class="ocs-acts"><button type="button" class="ocs-btn ghost" id="ocsOnline">온라인 음성으로 먼저 시작</button></div>';
      }
    } else if (engineErr) {
      h += '<h2>오프라인 음성 엔진을 시작하지 못했습니다</h2>'
        + '<p>온라인 음성 모드로 전환하면 기다리지 않고 지금 바로 모든 문제 듣기와 말하기 학습을 시작할 수 있습니다.</p>'
        + '<p class="ocs-err">' + esc(engineErr) + '</p>'
        + '<div class="ocs-acts"><button type="button" class="ocs-btn" id="ocsOnline">온라인 음성으로 바로 학습 시작</button>'
        + '<button type="button" class="ocs-btn ghost" id="ocsReinstall">음성 엔진 다시 받기</button></div>'
        + supportLineHTML();
    } else {
      h += '<h2>음성 엔진을 준비하고 있습니다</h2><p>처음 켤 때 몇 초 걸립니다. 길어지면 아래 버튼으로 바로 입장할 수 있습니다.</p><div class="ocs-bar ind"><i></i></div>'
        + '<div class="ocs-acts"><button type="button" class="ocs-btn ghost" id="ocsOnline">온라인 음성으로 바로 시작</button></div>';
    }
    h += '</div>';
    setupEl.innerHTML = h;
    var onl = document.getElementById('ocsOnline'); if (onl) onl.onclick = function () {
      /* 내려받는 중에 "먼저 시작"은 받기를 계속하고(끝나면 오프라인 엔진으로 자동 전환), 오류 화면에서 누른 경우에만 온라인 음성을 영구 기록한다 */
      var persist = !!setupErr || !dlActive;
      enterOnlineMode(false, true);
      if (persist && O.engine.setOnline) { try { O.engine.setOnline(true, true).catch(function () {}); } catch (e) {} }
    };
    var rb = document.getElementById('ocsRetry'); if (rb) rb.onclick = function () { setupErr = null; lastP = null; autoTries = 0; paintSetup(); runSetup(); };
    var ri = document.getElementById('ocsReinstall'); if (ri) ri.onclick = function () {
      ri.disabled = true;
      window.DESKTOP_ONLINE_VOICE = false;   /* (v1.8.0) 정의된 적 없는 ONL_KEY · savedOnline 참조가 예외를 내던 자리 정리 */
      O.models.reset().catch(function () {}).then(function () { engineErr = null; setupDone = false; setupErr = null; lastP = null; autoTries = 0; paintSetup(); runSetup(); });
    };
    var ch = document.getElementById('ocsCopyHelp'); if (ch) ch.onclick = function () {
      var info = 'wichonl@vibivi.co.kr';
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(info).then(function () { ch.textContent = '복사 완료: wichonl@vibivi.co.kr'; });
      }
    };
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '"': '&quot;', '>': '&gt;' }[c]; }); }
  var autoTries = 0, AUTO_WAIT = [5000], dlActive = false;
  /* 받아쓰기(Whisper)만 이미 있으면 화면을 막지 않고 엔진을 켠다. 음성 합성(Kokoro)은 조용히 뒤에서 받고, 실패하면 24시간은 다시 받지 않는다 (무한 재다운로드 방지) */
  var TTS_BG_KEY = 'ocan_tts_bg_fail_at';
  function startAsrOnly() {
    setupDone = true; window.DESKTOP_OFFLINE_TTS = false; ttsReady = false;
    if (setupEl) { setupEl.remove(); setupEl = null; }
    warmOnlineVoicePacks();
    O.engine.start();
  }
  function bgTtsDownload() {
    var last = 0; try { last = +localStorage.getItem(TTS_BG_KEY) || 0; } catch (e) {}
    if (last && Date.now() - last < 24 * 3600 * 1000) return;
    dlActive = true;
    O.models.ensure().then(function () { dlActive = false; try { localStorage.removeItem(TTS_BG_KEY); } catch (e) {} }).catch(function () {
      dlActive = false;
      try { localStorage.setItem(TTS_BG_KEY, String(Date.now())); } catch (e) {}
    });
  }
  function runSetup() {
    dlActive = true;
    O.models.ensure().then(function () { dlActive = false; setupDone = true; paintSetup(); O.engine.start(); }).catch(function (e) {
      var msg = (e && e.message) || String(e);
      msg = msg.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
      if (autoTries < AUTO_WAIT.length) {
        var w = AUTO_WAIT[autoTries++];
        lastP = { name: '연결이 불안정해 ' + Math.round(w / 1000) + '초 뒤 다시 시도합니다', received: (lastP && lastP.received) || 0, total: (lastP && lastP.total) || 0, overall: (lastP && lastP.overall) || 0, phase: 'retry' };
        paintSetup();
        setTimeout(runSetup, w);
        return;
      }
      dlActive = false;
      /* 모델 다운로드 실패 시에도 오류 화면에 가두지 않는다: 받아쓰기 팩이 이미 있으면 그걸로 오프라인 받아쓰기를 켜고, 없으면 온라인 음성을 영구 기록해 다음 실행에 다시 받지 않는다 */
      setupErr = msg;
      O.models.status().then(function (st) {
        if (st && st.asrReady) { try { localStorage.setItem(TTS_BG_KEY, String(Date.now())); } catch (x) {} startAsrOnly(); return; }
        enterOnlineMode(false, true);
        if (O.engine.setOnline) { try { O.engine.setOnline(true, true).catch(function () {}); } catch (x) {} }
      }, function () { enterOnlineMode(false, true); });
    });
  }
  var cssDone = false;
  function addCss() {
    if (cssDone) return; cssDone = true;
    var css = document.createElement('style');
    css.textContent = '.ocs{position:fixed;inset:0;z-index:9000;background:#FFFFFF;color:#20213B;display:flex;align-items:center;justify-content:center;padding:24px;font-family:inherit;word-break:keep-all;letter-spacing:-.02em}'
      + '.ocs-box{max-width:460px;width:100%}'
      + '.ocs-mk{display:inline-flex;align-items:flex-end;gap:3px;margin-bottom:22px;font-size:15px;font-weight:800;color:#6E62B4;letter-spacing:-.04em}'
      + '.ocs-mk i{width:6px;height:6px;border-radius:50%;background:#D9EDB6;margin-bottom:4px}'
      + '.ocs h2{margin:0 0 8px;font-size:21px;font-weight:800;line-height:1.35;letter-spacing:-.04em;color:#20213B}'
      + '.ocs p{margin:0 0 20px;color:#5E6075;font-size:14px;line-height:1.65}'
      + '.ocs-bar{height:4px;background:#EEEFF3;border-radius:0;overflow:hidden}.ocs-bar i{display:block;height:100%;background:#6E62B4;border-radius:0;transition:width .3s}'
      + '.ocs-bar.ind i{width:28%;animation:ocsind 1.2s ease-in-out infinite}@keyframes ocsind{0%{transform:translateX(-100%)}100%{transform:translateX(360%)}}'
      + '.ocs-row{display:flex;justify-content:space-between;gap:12px;font-size:12.5px;color:#8B8FA3;margin-top:10px;font-variant-numeric:tabular-nums}'
      + '.ocs-dim{color:#8B8FA3!important;font-size:12px!important;margin:14px 0 0!important}'
      + '.ocs-err{color:#E5484D!important;font-size:13px!important;margin:0 0 14px!important}'
      + '.ocs-acts{display:flex;flex-wrap:wrap;gap:8px;margin-top:18px}'
      + '.ocs-btn{height:42px;padding:0 20px;background:#20213B;color:#fff;border:0;border-radius:999px;font:inherit;font-size:14px;font-weight:700;letter-spacing:-.02em;cursor:pointer}'
      + '.ocs-btn.ghost{background:#F3F4F6;color:#20213B}'
      + '.ocs-btn.ghost:hover{background:#E8EAEF}'
      + '.ocs-help{margin-top:18px;padding-top:14px;border-top:1px solid #ECEEF3;font-size:12.5px;color:#6F717B}'
      + '.ocs-link{border:0;background:none;padding:0;margin-left:4px;color:#20213B;font:inherit;font-weight:700;text-decoration:underline;text-underline-offset:3px;cursor:pointer}'
      + '@media (prefers-reduced-motion:reduce){.ocs-bar.ind i{animation:none;width:100%}}'
      + '.ocsc{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:8000;width:min(480px,calc(100vw - 32px));box-sizing:border-box;display:flex;align-items:center;gap:14px;padding:14px 12px 14px 18px;background:#FFFFFF;border:1px solid #E6E7EE;border-radius:14px;box-shadow:0 10px 30px rgba(32,33,59,.14);font-family:inherit;color:#20213B;word-break:keep-all;letter-spacing:-.02em}'
      + '.ocsc .t{flex:1;min-width:0;font-size:13px;line-height:1.5;color:#5E6075}.ocsc .t b{display:block;font-size:14.5px;font-weight:800;color:#20213B;letter-spacing:-.03em}'
      + '.ocsc .go{flex:none;height:38px;padding:0 16px;border:0;border-radius:999px;background:#20213B;color:#fff;font:inherit;font-size:13.5px;font-weight:700;cursor:pointer}'
      + '.ocsc .x{flex:none;width:30px;height:30px;border:0;background:none;color:#8B8FA3;display:grid;place-items:center;cursor:pointer;padding:0}.ocsc .x svg{width:16px;height:16px}';
    document.head.appendChild(css);
  }
  function mountSetup() {
    addCss();
    setupEl = document.createElement('div'); setupEl.className = 'ocs'; document.body.appendChild(setupEl);
    paintSetup();
  }
  O.models.onProgress(function (p) { lastP = p; paintSetup(); });
  O.engine.status().then(function (s) { if (s.ready) paintSetup(); });
  function boot() {
    if (window.DESKTOP_ONLINE_VOICE) {
      warmOnlineVoicePacks();
      shortcutBoot();
      syncVoiceRow();
      return;
    }
    O.models.status().then(function (st) {
      if (window.DESKTOP_ONLINE_VOICE) { shortcutBoot(); syncVoiceRow(); return; }
      if (st.ready) {
        setupDone = true;
        /* 모델이 이미 받아진 PC는 메인 INIT_MS(30초) 동안 백그라운드에서 엔진을 깨운다 (6초 조기 영구 포기 타이머 제거) */
        O.engine.start();
      } else if (st.asrReady) {
        /* 2026-12-15 말소리 감지 + Whisper 는 있고 음성 합성만 없다: 화면을 막지 않고 받아쓰기는 바로 오프라인으로, 문제 읽기는 온라인 음성으로, 합성 팩은 뒤에서 조용히 */
        startAsrOnly(); bgTtsDownload();
      } else {
        mountSetup(); runSetup();
      }
      shortcutBoot();
      syncVoiceRow();
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();

  /* ---------- 바탕화면 바로가기 (Windows) · 오프라인 엔진 재시도 ---------- */
  function sayToast(m) { if (window.toast) window.toast(m); }
  function syncVoiceRow() {
    var pane = document.querySelector('.setpane[data-pane="conv"]'); if (!pane) return;
    var list = pane.querySelector('.st-flatlist'); if (!list) return;
    var ex = document.getElementById('setRetryOfflineEngine');
    if (!window.DESKTOP_ONLINE_VOICE) { if (ex) ex.remove(); return; }
    if (ex) return;
    var btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'st-flat st-flat-btn'; btn.id = 'setRetryOfflineEngine';
    btn.innerHTML = '<span class="st-main"><span class="st-lb">오프라인 음성 엔진 다시 시도</span><span class="st-sb">현재 클라우드 온라인 음성 모드로 정상 동작 중입니다</span></span><span class="st-ch"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg></span>';
    var bug = document.getElementById('setBug');
    if (bug && bug.parentNode === list) list.insertBefore(btn, bug); else list.appendChild(btn);
    btn.onclick = function () {
      var m = document.getElementById('mask'); if (m) m.classList.remove('on');
      window.DESKTOP_ONLINE_VOICE = false; onlineNotified = false;
      syncVoiceRow();
      var retryP = (O.engine && O.engine.retryOffline) ? O.engine.retryOffline() : Promise.resolve({ needDownload: true });
      retryP.then(function (r) {
        if (r && !r.needDownload) {
          sayToast('오프라인 음성 엔진을 다시 시작하고 있습니다.');
          if (r.ttsMissing) { try { localStorage.removeItem(TTS_BG_KEY); } catch (e) {} window.DESKTOP_OFFLINE_TTS = false; ttsReady = false; bgTtsDownload(); }
          return;
        }
        O.models.reset().catch(function () {}).then(function () { engineErr = null; setupDone = false; setupErr = null; lastP = null; autoTries = 0; mountSetup(); runSetup(); });
      }).catch(function () {
        O.models.reset().catch(function () {}).then(function () { engineErr = null; setupDone = false; setupErr = null; lastP = null; autoTries = 0; mountSetup(); runSetup(); });
      });
    };
  }
  function makeShortcut() {
    return O.shortcut.create().then(function (r) {
      if (r && r.ok) { sayToast('바탕화면에 오캔스픽 아이콘을 만들었어요!'); return true; }
      sayToast('바로가기를 만들지 못했어요. 잠시 뒤 다시 시도해 주세요.'); return false;
    }, function () { sayToast('바로가기를 만들지 못했어요. 잠시 뒤 다시 시도해 주세요.'); return false; });
  }
  function addSettingsRow() {
    if (document.getElementById('setShortcut')) return;
    var pane = document.querySelector('.setpane[data-pane="conv"]'); if (!pane) return;
    var list = pane.querySelector('.st-flatlist');
    if (list) {
      var btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'st-flat st-flat-btn'; btn.id = 'setShortcut';
      btn.innerHTML = '<span class="st-main"><span class="st-lb">바탕화면에 바로가기 만들기</span></span><span class="st-ch"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg></span>';
      var bug = document.getElementById('setBug');
      if (bug && bug.parentNode === list) list.insertBefore(btn, bug); else list.appendChild(btn);
      btn.onclick = function () { makeShortcut(); };
      return;
    }
  }
  var TIP = 'ocan_shortcut_tip_v1';
  function showTip() {
    var home = document.querySelector('section.screen.on');
    var obOn = window.quest && window.quest.obDone && !window.quest.obDone();
    if (setupEl || obOn || document.querySelector('#cgGate.on, .mask.on') || !home || home.id !== 'sc-title') { setTimeout(showTip, 3000); return; }
    try { if (localStorage.getItem(TIP)) return; localStorage.setItem(TIP, '1'); } catch (e) { return; }
    addCss();
    var b = document.createElement('div'); b.className = 'ocsc'; b.setAttribute('role', 'region'); b.setAttribute('aria-label', '바탕화면 바로가기 안내');
    b.innerHTML = '<div class="t"><b>바탕화면에 오캔스픽 아이콘을 만들어 둘까요?</b>다음부터 바탕화면에서 바로 실행할 수 있어요.</div>'
      + '<button type="button" class="go">만들기</button>'
      + '<button type="button" class="x" aria-label="닫기"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="m3.5 3.5 9 9M12.5 3.5l-9 9"/></svg></button>';
    document.body.appendChild(b);
    b.querySelector('.x').onclick = function () { b.remove(); };
    b.querySelector('.go').onclick = function () { b.remove(); makeShortcut(); };
  }
  function shortcutBoot() {
    if (!O.shortcut) return;
    O.shortcut.status().then(function (st) {
      if (!st || !st.supported) return;
      addSettingsRow();
      if (!st.exists) setTimeout(showTip, 4000);
    }).catch(function () {});
  }

  /* ---------- 2026-12-15 로컬 Whisper 2차 구제: 방금 녹음한 Blob 을 16kHz PCM 으로 풀어 내장 엔진에 통째로 맡긴다 ----------
     클라우드 받아쓰기가 막혔을 때(429 · 끊김 · 서버 오류)만 쓴다. 엔진이 25초 단위로 나눠 처리하므로 2분 답변도 끝까지 받아 적힌다 */
  window.ocanLocalAsr = {
    ready: function () { return !!engineReady && !window.DESKTOP_ONLINE_VOICE && !!(O.stt && O.stt.transcribePcm); },
    transcribeBlob: function (blob) {
      if (!window.ocanLocalAsr.ready() || !blob || !blob.size) return Promise.resolve(null);
      var AC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      if (!AC) return Promise.resolve(null);
      return blob.arrayBuffer().then(function (ab) {
        var c = new AC(1, 16000, 16000);
        return new Promise(function (res, rej) { var p = c.decodeAudioData(ab, res, rej); if (p && p.then) p.then(res, rej); });
      }).then(function (buf) {
        var n = buf.length, ch = buf.numberOfChannels, mono = new Float32Array(n), k, i;
        for (k = 0; k < ch; k++) { var d = buf.getChannelData(k); for (i = 0; i < n; i++) mono[i] += d[i] / ch; }
        if (buf.sampleRate !== 16000) mono = resampleTo16k(mono, buf.sampleRate);
        return O.stt.transcribePcm(mono);
      }).then(function (r) {
        if (!r || r.error) return null;
        var t = String(r.text || '').replace(/\s+/g, ' ').trim();
        return t ? { text: t, confidence: 0.85, provider: 'local-whisper' } : null;
      }).catch(function () { return null; });
    }
  };

  /* ---------- 업데이트 ---------- */
  O.update.onReady(function (info) {
    if (window.toast) window.toast('새 버전 ' + info.version + ' 업데이트가 준비되었습니다. 앱을 다시 시작하면 자동 반영됩니다.');
  });
})();
