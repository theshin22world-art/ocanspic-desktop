/* ===== 음성 모델 관리 — 최초 1회 내려받아 userData/models 에 둔다 =====
   업스트림(k2-fsa/sherpa-onnx 릴리스)에서 직접 받는다. 나중에 자체 호스팅으로 바꾸려면 PACKS 의 url 만 바꾸면 된다.
   2026-12-03 멈춤 · 반쪽 설치 방지:
   - 연결 · 응답 30초 시간 제한, 받는 중 30초 동안 데이터가 0바이트면 실패로 끝낸다 (예전: 영원히 대기)
   - tar.bz2 는 임시 폴더(.tmp-<id>)에 풀고, 다 풀린 뒤에만 최종 폴더로 옮긴다 → 마지막에 완료 표시 파일(.ok-<id>.json) 기록
   - 다음 실행 때 남은 .part 파일 · .tmp-* 폴더는 지운다. 완료 판정은 «필수 파일이 있고 + 임시 폴더가 없고 + 완료 표시가 있음»
   - 받은 바이트가 서버가 알려 준 길이(content-length)와 다르면 실패 */
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');
const tar = require('tar');
const bz2 = require('unbzip2-stream');

const PACKS = [
  { id: 'vad', name: '말소리 감지 (Silero VAD)', url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx', size: 643854, kind: 'file', out: 'silero_vad.onnx', check: ['silero_vad.onnx'] },
  { id: 'asr', name: '음성 인식 (Whisper base.en)', url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-base.en.tar.bz2', size: 208576005, kind: 'tar.bz2',
    top: 'sherpa-onnx-whisper-base.en',
    check: ['sherpa-onnx-whisper-base.en/base.en-encoder.int8.onnx', 'sherpa-onnx-whisper-base.en/base.en-decoder.int8.onnx', 'sherpa-onnx-whisper-base.en/base.en-tokens.txt'],
    keep: /base\.en-(encoder|decoder)\.int8\.onnx$|base\.en-tokens\.txt$/ },     // fp32 는 안 푼다 (200MB 절약)
  { id: 'tts', name: '영어 음성 (Kokoro)', url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-en-v0_19.tar.bz2', size: 319625534, kind: 'tar.bz2',
    top: 'kokoro-en-v0_19',
    check: ['kokoro-en-v0_19/model.onnx', 'kokoro-en-v0_19/voices.bin', 'kokoro-en-v0_19/tokens.txt', 'kokoro-en-v0_19/espeak-ng-data/phontab'] }
];

const CONNECT_MS = 30000;   // 연결 · 응답 머리까지
const STALL_MS = 30000;     // 받는 중 무응답 허용 시간

function paths(dir) {
  return {
    dir,
    vad: path.join(dir, 'silero_vad.onnx'),
    whisper: path.join(dir, 'sherpa-onnx-whisper-base.en'),
    kokoro: path.join(dir, 'kokoro-en-v0_19')
  };
}

const MIN_BYTES = {
  'silero_vad.onnx': 500000,
  'sherpa-onnx-whisper-base.en/base.en-encoder.int8.onnx': 15000000,
  'sherpa-onnx-whisper-base.en/base.en-decoder.int8.onnx': 80000000,
  'sherpa-onnx-whisper-base.en/base.en-tokens.txt': 100000,
  'kokoro-en-v0_19/model.onnx': 300000000,
  'kokoro-en-v0_19/voices.bin': 4500000,   // 2026-12-15 v1.8.0 실제 업스트림 크기 5,755,904B (예전 10MB 오기입으로 매 부팅 재다운로드)
  'kokoro-en-v0_19/tokens.txt': 500,
  'kokoro-en-v0_19/espeak-ng-data/phontab': 10000
};

const okFile = (dir, pack) => path.join(dir, '.ok-' + pack.id + '.json');
const tmpDir = (dir, pack) => path.join(dir, '.tmp-' + pack.id);
/* Windows 백신 · 인덱서가 방금 닫힌 파일을 잠깐 잡고 있으면 EBUSY/EPERM 이 난다: 짧게 몇 번 다시 시도 */
function renameRetry(a, b) {
  let last = null;
  for (let i = 0; i < 8; i++) {
    try { fs.renameSync(a, b); return; } catch (e) {
      last = e;
      if (!e || !/^(EBUSY|EPERM|EACCES|ENOTEMPTY)$/.test(e.code || '')) throw e;
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150 * (i + 1)); } catch (x) {}
    }
  }
  throw last;
}
function validFile(baseDir, rel) {
  try {
    const fp = path.join(baseDir, rel);
    const min = MIN_BYTES[rel] || 1;
    const st = fs.statSync(fp);
    if (!st.isFile() || st.size < min) return false;
    const fd = fs.openSync(fp, 'r');
    fs.closeSync(fd);
    return true;
  } catch (e) { return false; }
}

/* 완료 판정: 필수 파일이 모두 최소 크기 이상으로 읽히고 + 푸는 중이던 임시 폴더가 없어야 한다 */
function isReady(dir, pack) {
  if (!pack.check.every(f => validFile(dir, f))) return false;
  if (fs.existsSync(tmpDir(dir, pack)) || fs.existsSync(path.join(dir, pack.id + '.part'))) return false;
  if (!fs.existsSync(okFile(dir, pack))) { try { fs.writeFileSync(okFile(dir, pack), JSON.stringify({ id: pack.id, legacy: true, at: Date.now() })); } catch (e) {} }
  return true;
}

/* Windows 한글 사용자 폴더 대응: sherpa-onnx 내장 espeak-ng(C) 는 ANSI fopen 만 써서 비ASCII 경로에서 즉시 종료된다.
   530MB 모델 전체를 다시 받지 않고 약 15MB 인 espeak-ng-data 만 순수 ASCII 공용 경로로 미러링해 넘긴다. */
function isAscii(s) { return /^[\x00-\x7F]+$/.test(String(s || '')); }
function ensureAsciiEspeak(dir) {
  const src = path.join(dir, 'kokoro-en-v0_19', 'espeak-ng-data');
  if (process.platform !== 'win32' || isAscii(src)) return src;   // 모델 폴더가 이미 ASCII 공용 경로(resolveModelsDir)면 미러링 자체가 필요 없다
  const srcPhon = path.join(src, 'phontab');
  let needSize = 10000;
  try { needSize = Math.max(10000, fs.statSync(srcPhon).size); } catch (e) { return src; }
  const cands = [
    path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'OCansPic', 'espeak-ng-data'),
    path.join(process.env.ProgramData || 'C:\\ProgramData', 'OCansPic', 'espeak-ng-data'),
    'C:\\OCansPicData\\espeak-ng-data'
  ].filter(isAscii);
  for (const dst of cands) {
    try {
      if (sameOrInside(dst, src) || sameOrInside(src, dst)) continue;   // 원본 자신을 덮어쓰거나 지우지 않는다
      const dstPhon = path.join(dst, 'phontab');
      let ok = false;
      try { ok = fs.statSync(dstPhon).size === needSize; } catch (e) { ok = false; }
      if (!ok) {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.cpSync(src, dst, { recursive: true, force: true });
      }
      if (fs.statSync(dstPhon).size >= 10000) return dst;
    } catch (e) {}
  }
  return src;
}
function status(dir) {
  const missing = PACKS.filter(p => !isReady(dir, p));
  const miss = (id) => missing.some(p => p.id === id);
  return {
    ready: missing.length === 0,
    asrReady: !miss('vad') && !miss('asr'),   // 오프라인 Whisper 받아쓰기는 말소리 감지 + 음성 인식만 있으면 된다
    ttsReady: !miss('tts'),
    missing: missing.map(p => ({ id: p.id, name: p.name, size: p.size })),
    totalBytes: missing.reduce((a, p) => a + p.size, 0)
  };
}

/* 2026-12-15 v1.8.0 한글 윈도우 계정 경로 대응: userData 에 비ASCII 문자가 있으면 모델 폴더를 ASCII 공용 경로로 옮긴다.
   sherpa-onnx C++ 리더는 CP949 환경에서 비ASCII 경로의 .onnx · voices.bin 을 못 여는 경우가 있다.
   기존 userData/models 에 이미 받은 정상 팩은 다시 받지 않도록 이동(같은 드라이브 rename, 실패 시 복사 후 삭제)한다.
   · 복사 중에는 '.mig-이름.part' 임시 이름만 쓰고 끝난 뒤 한 번에 rename: 중간에 끊겨도 반쪽 파일이 최종 이름으로 남지 않는다 (cleanPartial 이 .part 정리)
   · 목적지에 이미 정상 팩이 있으면 건드리지 않는다 · 원본이 정상일 때만 옮긴다 */
const MIG_ITEMS = [
  { top: 'silero_vad.onnx', id: 'vad' },
  { top: 'sherpa-onnx-whisper-base.en', id: 'asr' },
  { top: 'kokoro-en-v0_19', id: 'tts' }
];
function sameOrInside(a, b) {   // a 가 b 와 같거나 b 안쪽인가
  const ra = path.resolve(a).toLowerCase(), rb = path.resolve(b).toLowerCase();
  return ra === rb || ra.startsWith(rb + path.sep);
}
function moveSafe(srcPath, dstPath, tmpName) {
  const tmpPath = path.join(path.dirname(dstPath), tmpName);
  try { fs.rmSync(tmpPath, { recursive: true, force: true }); } catch (e) {}
  try { fs.rmSync(dstPath, { recursive: true, force: true }); } catch (e) {}
  try { fs.renameSync(srcPath, dstPath); return true; } catch (e) {}
  try {
    fs.cpSync(srcPath, tmpPath, { recursive: true, force: true });
    fs.renameSync(tmpPath, dstPath);
    try { fs.rmSync(srcPath, { recursive: true, force: true }); } catch (e) {}
    return true;
  } catch (e) {
    try { fs.rmSync(tmpPath, { recursive: true, force: true }); } catch (x) {}
    return false;
  }
}
function migrateLegacy(legacyDir, newDir) {
  const moved = [];
  if (sameOrInside(newDir, legacyDir) || sameOrInside(legacyDir, newDir)) return moved;
  let has = false; try { has = fs.statSync(legacyDir).isDirectory(); } catch (e) {}
  if (!has) return moved;
  for (const it of MIG_ITEMS) {
    const pack = PACKS.find(p => p.id === it.id);
    const srcPath = path.join(legacyDir, it.top), dstPath = path.join(newDir, it.top);
    if (!fs.existsSync(srcPath)) continue;
    if (pack.check.every(f => validFile(newDir, f))) continue;          // 목적지가 이미 정상
    if (!pack.check.every(f => validFile(legacyDir, f))) continue;     // 원본이 반쪽이면 옮기지 않는다 (새로 받는다)
    if (moveSafe(srcPath, dstPath, '.mig-' + it.id + '.part')) {
      moved.push(it.id);
      try { fs.writeFileSync(okFile(newDir, pack), JSON.stringify({ id: it.id, migrated: true, at: Date.now() })); } catch (e) {}
      try { fs.rmSync(okFile(legacyDir, pack), { force: true }); } catch (e) {}
    }
  }
  return moved;
}
let _resolved = null;
function resolveModelsDir(userDataDir) {
  const legacy = path.join(userDataDir, 'models');
  if (process.platform !== 'win32' || isAscii(userDataDir)) return legacy;
  if (_resolved && _resolved.key === userDataDir) return _resolved.dir;
  const cands = [
    path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'OCansPic', 'models'),
    path.join(process.env.ProgramData || 'C:\\ProgramData', 'OCansPic', 'models'),
    'C:\\OCansPicData\\models'
  ].filter(isAscii);
  for (const dst of cands) {
    try {
      fs.mkdirSync(dst, { recursive: true });
      const probe = path.join(dst, '.write-probe-' + process.pid);   // 쓰기 권한 확인 (제한된 Public 대비)
      fs.writeFileSync(probe, '1'); fs.rmSync(probe, { force: true });
      try { migrateLegacy(legacy, dst); } catch (e) {}
      _resolved = { key: userDataDir, dir: dst };
      return dst;
    } catch (e) {}
  }
  _resolved = { key: userDataDir, dir: legacy };
  return legacy;
}

/* 지난번에 받다 끊긴 찌꺼기 정리: .part 파일 · .tmp-* 폴더 */
function cleanPartial(dir) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { return; }
  for (const n of names) {
    if (/\.part$/.test(n) || /^\.tmp-/.test(n)) { try { fs.rmSync(path.join(dir, n), { recursive: true, force: true }); } catch (e) {} }
  }
}

/* 리다이렉트 따라가며 스트림으로 받기. 연결 · 응답 머리는 CONNECT_MS 안에 와야 한다 */
function fetchStream(url, onResp, depth, signal) {
  depth = depth || 0;
  return new Promise((resolve, reject) => {
    let settled = false;
    const ok = (v) => { if (!settled) { settled = true; resolve(v); } };
    const ko = (e) => { if (!settled) { settled = true; reject(e); } };
    const req = https.get(url, { headers: { 'User-Agent': 'OCansPic-Desktop' } }, res => {
      clearTimeout(ct);
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && depth < 6) {
        res.resume();
        return fetchStream(new URL(res.headers.location, url).toString(), onResp, depth + 1, signal).then(ok, ko);
      }
      if (res.statusCode !== 200) { res.resume(); return ko(new Error('서버 응답 오류 (HTTP ' + res.statusCode + ')')); }
      onResp(res, ok, ko, req);
    });
    const ct = setTimeout(() => { req.destroy(new Error('서버에 연결하지 못했습니다 (시간 초과). 인터넷 연결을 확인해 주세요.')); }, CONNECT_MS);
    req.on('error', (e) => { clearTimeout(ct); ko(e); });
    if (signal) {
      if (signal.aborted) req.destroy(new Error('aborted'));
      else signal.addEventListener('abort', () => req.destroy(new Error('aborted')), { once: true });
    }
  });
}

/**
 * 빠진 팩을 순서대로 받는다. onProgress({id, name, received, total, phase, overall}) — phase: 'download' | 'extract' | 'done'
 */
async function ensure(dir, onProgress, signal) {
  fs.mkdirSync(dir, { recursive: true });
  cleanPartial(dir);
  const st = status(dir);
  const total = st.totalBytes || 1;
  let doneBytes = 0;
  for (const pack of PACKS) {
    if (isReady(dir, pack)) continue;
    if (signal && signal.aborted) throw new Error('aborted');
    try { fs.rmSync(okFile(dir, pack), { force: true }); } catch (e) {}
    const tmp = path.join(dir, pack.id + '.part');
    const tdir = tmpDir(dir, pack);
    let received = 0, expect = 0;
    const report = (phase) => onProgress && onProgress({ id: pack.id, name: pack.name, received, total: expect || pack.size, phase, overall: Math.min(1, (doneBytes + received) / total) });
    try {
      await fetchStream(pack.url, (res, resolve, reject, req) => {
        expect = +res.headers['content-length'] || 0;
        let stall = null, ended = false, sink = null;
        const fail = (e) => { clearTimeout(stall); try { res.destroy(); } catch (x) {} try { req.destroy(); } catch (x) {} try { if (sink) sink.destroy(); } catch (x) {} reject(e); };
        const kick = () => { clearTimeout(stall); stall = setTimeout(() => fail(new Error('내려받기가 ' + (STALL_MS / 1000) + '초 동안 멈췄습니다. 인터넷 연결을 확인해 주세요.')), STALL_MS); };
        const done = () => { clearTimeout(stall); resolve(); };
        kick();
        res.on('data', c => { received += c.length; kick(); report('download'); });
        res.on('end', () => {
          ended = true; clearTimeout(stall);
          if (expect && received !== expect) fail(new Error('내려받은 파일 크기가 맞지 않습니다 (' + received + ' / ' + expect + '). 다시 시도해 주세요.'));
          else report('extract');
        });
        res.on('aborted', () => fail(new Error('연결이 끊겼습니다. 다시 시도해 주세요.')));
        res.on('close', () => { if (!ended) fail(new Error('연결이 끊겼습니다. 다시 시도해 주세요.')); });
        res.on('error', fail);
        if (signal) signal.addEventListener('abort', () => fail(new Error('aborted')), { once: true });
        if (pack.kind === 'file') {
          sink = fs.createWriteStream(tmp);
          sink.on('finish', () => {
            if (!ended || (expect && received !== expect)) return;   // 위에서 실패 처리
            try { renameRetry(tmp, path.join(dir, pack.out)); done(); } catch (e) { fail(e); }
          });
          sink.on('error', fail);
          res.pipe(sink);
        } else {
          // tar.bz2 → 임시 폴더에 스트리밍 해제 (압축 파일은 디스크에 남기지 않는다). 다 풀리면 최종 폴더로 옮긴다
          try { fs.rmSync(tdir, { recursive: true, force: true }); } catch (e) {}
          fs.mkdirSync(tdir, { recursive: true });
          const extract = tar.x({ cwd: tdir, filter: (p) => !pack.keep || pack.keep.test(p) || /\/$/.test(p) });
          let fin = false;
          const finish = () => {
            if (fin) return; fin = true;
            if (!ended || (expect && received !== expect)) return fail(new Error('압축 풀기가 끝나기 전에 연결이 끊겼습니다. 다시 시도해 주세요.'));
            try {
              const src = path.join(tdir, pack.top), dst = path.join(dir, pack.top);
              if (!pack.check.every(f => validFile(tdir, f))) throw new Error(pack.name + ' 파일이 완전하지 않습니다. 다시 시도해 주세요.');
              fs.rmSync(dst, { recursive: true, force: true });
              renameRetry(src, dst);
              fs.rmSync(tdir, { recursive: true, force: true });
              done();
            } catch (e) { fail(e); }
          };
          extract.on('close', finish); extract.on('error', fail);   /* 2026-12-15 'close' 단일 대기: 파일 핸들이 닫힌 뒤에만 옮긴다 (Windows 잠금 경쟁 제거) */
          const un = bz2(); un.on('error', fail);
          res.pipe(un).pipe(extract);
        }
      }, 0, signal);
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }); } catch (x) {}
      try { fs.rmSync(tdir, { recursive: true, force: true }); } catch (x) {}
      throw e;
    }
    if (!pack.check.every(f => validFile(dir, f))) throw new Error(pack.name + ' 파일이 완전하지 않습니다. 다시 시도해 주세요.');
    fs.writeFileSync(okFile(dir, pack), JSON.stringify({ id: pack.id, bytes: received, at: Date.now() }));   // 완료 표시는 마지막에
    doneBytes += pack.size;
    report('done');
  }
  try { ensureAsciiEspeak(dir); } catch (e) {}
  return status(dir);
}

module.exports = { PACKS, MIN_BYTES, paths, status, ensure, cleanPartial, ensureAsciiEspeak, resolveModelsDir, migrateLegacy, isAscii };
