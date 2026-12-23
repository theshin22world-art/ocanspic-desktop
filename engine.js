/* ===== 음성 엔진 (별도 유틸리티 프로세스) — Kokoro TTS · Whisper ASR · Silero VAD =====
   UI 프로세스를 막지 않도록 여기서만 모델을 돌린다. 메시지로 요청/응답. */
'use strict';
const fs = require('fs');
const path = require('path');
let sherpa = null;

const port = process.parentPort || null;                       // Electron utilityProcess
const send = (m) => { if (port) port.postMessage(m); else if (process.send) process.send(m); else if (module.exports.onMessage) module.exports.onMessage(m); };

let tts = null, rec = null, vadModel = null, P = null;
const THREADS = Math.max(1, Math.min(4, (require('os').cpus().length || 2) - 1));

function loadSherpa() {
  if (!sherpa) sherpa = require('sherpa-onnx-node');
  return sherpa;
}

function checkReadable(fp, minBytes) {
  const fd = fs.openSync(fp, 'r');
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size < (minBytes || 1)) throw new Error('파일 크기 미달: ' + path.basename(fp) + ' (' + st.size + 'B)');
  } finally {
    fs.closeSync(fd);
  }
}

/* 2026-12-15 v1.8.0 ASR 와 TTS 를 분리해서 올린다:
   · 말소리 감지(vad) + Whisper(asr)만 정상이면 받아쓰기는 바로 켠다 (TTS 팩이 없거나 깨져도 막지 않음)
   · TTS(Kokoro)는 따로 시도해서 되면 ttsReady, 안 되면 ttsReady:false 로 알려 앱이 온라인 음성(음성팩 · 기기 음성)으로 읽게 한다 */
function init(dir, espeakDir) {
  let sh;
  try {
    sh = loadSherpa();
  } catch (e) {
    return send({ type: 'init-error', code: 'dll', error: String(e && e.message || e) });
  }
  P = {
    vad: path.join(dir, 'silero_vad.onnx'),
    whisper: path.join(dir, 'sherpa-onnx-whisper-base.en'),
    kokoro: path.join(dir, 'kokoro-en-v0_19')
  };
  try {
    checkReadable(P.vad, 500000);
    checkReadable(path.join(P.whisper, 'base.en-encoder.int8.onnx'), 15000000);
    checkReadable(path.join(P.whisper, 'base.en-decoder.int8.onnx'), 80000000);
    checkReadable(path.join(P.whisper, 'base.en-tokens.txt'), 100000);
  } catch (e) {
    return send({ type: 'init-error', code: 'corrupt-model', error: String(e && e.message || e) });
  }
  const t0 = Date.now();
  rec = new sh.OfflineRecognizer({ modelConfig: { whisper: { encoder: path.join(P.whisper, 'base.en-encoder.int8.onnx'), decoder: path.join(P.whisper, 'base.en-decoder.int8.onnx'), language: 'en', task: 'transcribe', tailPaddings: 1500 }, tokens: path.join(P.whisper, 'base.en-tokens.txt'), numThreads: THREADS, debug: 0 } });
  vadModel = P.vad;
  tts = null;
  let ttsError = null;
  const dataDir = espeakDir || path.join(P.kokoro, 'espeak-ng-data');
  try {
    if (process.platform === 'win32' && /[^\x00-\x7F]/.test(dataDir)) throw new Error('espeak-ng-data 경로에 비영문 문자가 포함되어 있습니다: ' + dataDir);
    checkReadable(path.join(P.kokoro, 'model.onnx'), 300000000);
    checkReadable(path.join(P.kokoro, 'voices.bin'), 4500000);
    checkReadable(path.join(P.kokoro, 'tokens.txt'), 500);
    checkReadable(path.join(dataDir, 'phontab'), 10000);
    tts = new sh.OfflineTts({ model: { kokoro: { model: path.join(P.kokoro, 'model.onnx'), voices: path.join(P.kokoro, 'voices.bin'), tokens: path.join(P.kokoro, 'tokens.txt'), dataDir: dataDir }, numThreads: THREADS, debug: 0 }, maxNumSentences: 1 });
  } catch (e) { tts = null; ttsError = String(e && e.message || e); }
  send({ type: 'ready', ms: Date.now() - t0, asrReady: true, ttsReady: !!tts, ttsError, speakers: tts ? tts.numSpeakers : 0, sampleRate: tts ? tts.sampleRate : 0 });
}

/* ---------- TTS ---------- */
const ttsCache = new Map();   // text|sid|speed → {samples, sampleRate}
function doTts(m) {
  try {
    if (!tts) return send({ type: 'tts', id: m.id, error: 'tts-not-ready' });
    const key = m.text + '|' + (m.sid | 0) + '|' + (m.speed || 1);
    let a = ttsCache.get(key);
    if (!a) {
      const g = tts.generate({ text: m.text, sid: m.sid | 0, speed: m.speed || 1.0, enableExternalBuffer: false });   // Electron 은 external buffer 금지
      // Electron utilityProcess 는 ArrayBuffer 전송을 막는다 → 16bit PCM 을 base64 문자열로 보낸다
      const n = g.samples.length, i16 = Buffer.alloc(n * 2);
      for (let i = 0; i < n; i++) { let v = g.samples[i]; v = v > 1 ? 1 : (v < -1 ? -1 : v); i16.writeInt16LE((v * 32767) | 0, i * 2); }
      a = { pcm16: i16.toString('base64'), sampleRate: g.sampleRate, n };
      if (ttsCache.size > 200) ttsCache.delete(ttsCache.keys().next().value);
      ttsCache.set(key, a);
    }
    send({ type: 'tts', id: m.id, sampleRate: a.sampleRate, pcm16: a.pcm16, n: a.n });
  } catch (e) { send({ type: 'tts', id: m.id, error: String(e && e.message || e) }); }
}

/* ---------- ASR 세션 (VAD 로 자르고 조각마다 디코드) ---------- */
/* Whisper 는 한 번에 30초까지만 본다(그 이상은 잘림). 긴 녹음은 25초 이하 조각으로 나눠 디코드한다.
   자르는 자리는 조각 끝 3초 안에서 가장 조용한 100ms 로 잡아 낱말 중간이 잘리지 않게 하고, 샘플은 한 개도 버리지 않는다 */
const WHISPER_MAX_SEC = 25, RAW_KEEP_SEC = 150, SR16 = 16000;
function splitForWhisper(samples, sr, maxSec) {
  sr = sr || SR16; maxSec = maxSec || WHISPER_MAX_SEC;
  const maxLen = Math.floor(sr * maxSec), win = Math.floor(sr * 0.1), look = Math.floor(sr * 3);
  const out = []; let pos = 0;
  while (samples.length - pos > maxLen) {
    const lo = Math.max(pos + win, pos + maxLen - look), hi = pos + maxLen;
    let best = hi, bestE = Infinity;
    for (let a = lo; a + win <= hi; a += win) {
      let e = 0; for (let k = a; k < a + win; k++) e += samples[k] * samples[k];
      if (e < bestE) { bestE = e; best = a + (win >> 1); }
    }
    if (best <= pos) best = hi;
    out.push(samples.subarray(pos, best)); pos = best;
  }
  if (samples.length - pos > 0) out.push(samples.subarray(pos));
  return out;
}
function cleanText(text) {
  text = (text || '').trim();
  // Whisper 가 무음 · 배경 소음에서 내는 환청 제거
  if (/^[\s.,!?\-\u2013\u2014\u2026]*$/.test(text) || /^\(?\s*(music|silence|blank[_ ]audio|inaudible|applause|laughter)\s*\)?\.?$/i.test(text)) return '';
  if (/^(thank you( very much)?|thanks( for watching)?|thank you for watching|you|bye( bye)?)[.!?\s]*$/i.test(text)) return '';
  return text;
}
function decodeText(samples) {
  const st = rec.createStream();
  st.acceptWaveform({ samples, sampleRate: SR16 });
  rec.decode(st);
  return cleanText(rec.getResult(st).text);
}
const sessions = new Map();
function sttStart(m) {
  if (!rec || !vadModel) return send({ type: 'stt-error', sid: m.sid, error: 'engine-not-ready' });
  const sh = loadSherpa();
  /* threshold 0.5 에서 0.38 로: 노트북 내장 마이크처럼 작은 소리도 말로 잡는다 */
  const vad = new sh.Vad({ sileroVad: { model: vadModel, threshold: 0.38, minSilenceDuration: 0.55, minSpeechDuration: 0.25, maxSpeechDuration: 25, windowSize: 512 }, sampleRate: SR16, numThreads: 1, debug: 0 }, 90);
  sessions.set(m.sid, { vad, speaking: false, carry: new Float32Array(0), raw: [], rawLen: 0, nSeg: 0, nText: 0 });
  send({ type: 'stt-started', sid: m.sid });
}
function emitText(sid, samples, s) {
  let text = '';
  try { text = decodeText(samples); } catch (e) { send({ type: 'error', error: String(e && e.message || e), at: 'decode' }); }
  if (s) { s.nSeg++; if (text) s.nText++; }
  send({ type: 'stt-result', sid, text, final: true, dur: samples.length / SR16 });
}
function drain(s, sid) {
  while (!s.vad.isEmpty()) { const seg = s.vad.front(false); const sm = seg.samples; s.vad.pop(); splitForWhisper(sm, SR16, WHISPER_MAX_SEC).forEach((c) => emitText(sid, c, s)); }
}
function keepRaw(s, pcm) {
  s.raw.push(pcm); s.rawLen += pcm.length;
  const cap = RAW_KEEP_SEC * SR16;
  while (s.rawLen > cap && s.raw.length > 1) { s.rawLen -= s.raw.shift().length; }
}
function sttPush(m) {
  const s = sessions.get(m.sid); if (!s) return;
  const pcm = m.pcm instanceof Float32Array ? m.pcm : new Float32Array(m.pcm.buffer, m.pcm.byteOffset, m.pcm.byteLength / 4);
  keepRaw(s, pcm);
  // 512 샘플 단위로 VAD 에 공급
  let buf = s.carry.length ? concat(s.carry, pcm) : pcm;
  let i = 0;
  for (; i + 512 <= buf.length; i += 512) s.vad.acceptWaveform(buf.subarray(i, i + 512));
  s.carry = buf.subarray(i).slice();
  const sp = s.vad.isDetected();
  if (sp !== s.speaking) { s.speaking = sp; send({ type: 'stt-speech', sid: m.sid, speaking: sp }); }
  drain(s, m.sid);
}
/* 끝낼 때 VAD 조각에서 글자가 한 줄도 나오지 않았는데(nText === 0) 녹음에 소리가 분명히 있으면 통째로 조각 내어 한 번 받아 적는다 */
function rawHasVoice(raw) {
  let peak = 0, e = 0, n = 0;
  for (const c of raw) for (let k = 0; k < c.length; k += 4) { const v = c[k] < 0 ? -c[k] : c[k]; if (v > peak) peak = v; e += c[k] * c[k]; n++; }
  return peak >= 0.035 && n > 0 && Math.sqrt(e / n) >= 0.005;
}
function sttStop(m) {
  const s = sessions.get(m.sid);
  if (!s) return send({ type: 'stt-ended', sid: m.sid });   // 이미 끝난 세션이어도 앱이 끝 신호를 기다리다 멈추지 않게 항상 알린다
  try { if (s.carry.length) { const pad = new Float32Array(512); pad.set(s.carry.subarray(0, 512)); s.vad.acceptWaveform(pad); } s.vad.flush(); drain(s, m.sid); } catch (e) {}
  try {
    if (!s.nText && s.rawLen >= SR16 * 0.4 && rawHasVoice(s.raw)) {
      const all = new Float32Array(s.rawLen); let o = 0; s.raw.forEach((c) => { all.set(c, o); o += c.length; });
      const capped = all.length > SR16 * 120 ? all.subarray(0, SR16 * 120) : all;
      splitForWhisper(capped, SR16, WHISPER_MAX_SEC).forEach((c) => emitText(m.sid, c, s));
    }
  } catch (e) {}
  sessions.delete(m.sid);
  send({ type: 'stt-ended', sid: m.sid });
}
function concat(a, b) { const o = new Float32Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; }

/* 녹음 전체를 한 번에 받아 적는다 (클라우드 Whisper 가 막혔을 때 2차 구제). pcm 은 16kHz mono Float32 */
function sttBatch(m) {
  try {
    if (!rec) return send({ type: 'batch-result', id: m.id, error: 'engine-not-ready' });
    const pcm = m.pcm instanceof Float32Array ? m.pcm : new Float32Array(m.pcm.buffer, m.pcm.byteOffset, m.pcm.byteLength / 4);
    const chunks = splitForWhisper(pcm, SR16, WHISPER_MAX_SEC), parts = [];
    chunks.forEach((c) => { if (c.length >= SR16 * 0.2) { const t = decodeText(c); if (t) parts.push(t); } });
    send({ type: 'batch-result', id: m.id, text: parts.join(' ').replace(/\s+/g, ' ').trim(), chunks: chunks.length, dur: pcm.length / SR16 });
  } catch (e) { send({ type: 'batch-result', id: m.id, error: String(e && e.message || e) }); }
}

function onMessage(m) {
  try {
    switch (m.type) {
      case 'init':
        try { return init(m.dir, m.espeakDir); } catch (e) { tts = null; rec = null; return send({ type: 'init-error', error: String(e && e.message || e) }); }
      case 'tts': return doTts(m);
      case 'stt-start': return sttStart(m);
      case 'stt-push': return sttPush(m);
      case 'stt-stop': return sttStop(m);
      case 'stt-batch': return sttBatch(m);
      case 'stt-abort': sessions.delete(m.sid); return send({ type: 'stt-ended', sid: m.sid });
    }
  } catch (e) { send({ type: 'error', error: String(e && e.stack || e), at: m && m.type }); }
}
if (port) port.on('message', (e) => onMessage(e.data));
else if (process.send) process.on('message', onMessage);
module.exports = { onMessage: null, handle: onMessage, splitForWhisper, cleanText, WHISPER_MAX_SEC };
