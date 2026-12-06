// 폰(Pebble 앱 안)에서 돌아가는 부분
// - 시계 마이크 소리를 받아 모으고, 말이 끝나면(1.5초 조용) 시계에 마이크를 끄라고 알린다
// - 녹음을 WAV로 묶고 위치를 붙여 PC 중계 서버로 보낸다 (PC가 Soniox로 글자로 바꾸고 AI에게 묻는다)
// - 시계가 Pebble 기본 받아쓰기로 보낸 글자 질문도 같은 길로 보낸다
// - PC에 못 보낸 질문은 폰에 저장했다가 다시 보낸다 (이 코드는 시계에서 "AI" 앱이 열려 있을 때만 실행됨)
var config = require('./config');

// ---- 시계와 약속한 값 (main.c와 같아야 함) ----
var CMD_ASK = 1;          // 시계 → 폰: 글자 질문 (받아쓰기로 만든 것)
var CMD_FETCH = 2;        // 시계 → 폰: 받은 답 하나 보여 달라
var CMD_CANCEL = 3;       // 시계 → 폰: 취소 (듣기 취소 또는 기다리기 취소)
var CMD_LISTEN_END = 4;   // 시계 → 폰: 녹음 끝. 이 녹음으로 질문해 달라
var STATUS_CHUNK = 0;     // 폰 → 시계: 답변 조각
var STATUS_NO_PC = 1;     // 폰 → 시계: PC 연결 안 됨 (질문은 저장해 두고 나중에 보냄)
var STATUS_ERROR = 2;     // 폰 → 시계: 그 밖의 오류
var STATUS_COUNT = 3;     // 폰 → 시계: 받은 답 개수
var STATUS_STOP_MIC = 4;  // 폰 → 시계: 말이 끝났으니 마이크를 꺼라 (ERRMSG가 있으면 말소리 없음)
var AI_KEYS = ['claude', 'gemini'];
// AI별 모델 이름 (시계의 MODEL_NAMES 순서와 같아야 함). PC 중계 서버는 이 이름으로 모델을 고른다.
var MODEL_KEYS = [
  ['sonnet-5.5', 'opus-5.5'],                 // 클로드
  ['gemini-3.5-flash', 'gemini-4-hydrogen']   // 제미나이
];
function modelKey(ai, model) { return (MODEL_KEYS[ai] || [])[model] || (MODEL_KEYS[ai] || [])[0]; }
// 대화 번호는 AI·모델 조합마다 따로 기억 (모델이 다르면 다른 대화)
function sessionKey(ai, model) { return AI_KEYS[ai] + '/' + modelKey(ai, model); }

// ---- 크기 제한 ----
var MAX_CHARS = 4000;            // 이보다 긴 답은 잘라 내고 "(이하 생략)"
var CHUNK_CHARS = 500;           // 시계로 한 번에 보내는 글자 수
var MAX_AUDIO_SEC = 60;          // 녹음 최대 길이(초). 넘으면 잘라 냄
var AUDIO_STORE_LIMIT = 2500000; // 끊겼을 때 폰에 저장해 둘 녹음의 총량(문자 수, 약 1분 30초 분량)

// ---- 말 끝 감지 (소리 크기 기준, 실기에서 조정 필요) ----
var CHUNK_MS = 100;              // 시계가 보내는 소리 한 조각 ≈ 100ms
var END_SILENCE_CHUNKS = 15;     // 말한 뒤 1.5초 조용하면 끝
var NO_SPEECH_CHUNKS = 80;       // 8초 동안 말소리가 없으면 취소
var SPEECH_MIN = 900;            // 이보다 크면 말소리로 봄 (16비트 소리 세기 평균)
var SILENCE_MAX = 500;           // 이보다 작으면 조용한 것으로 봄

// ---- 다시 보내기 간격: 20초에서 시작해 두 배씩, 최대 2분 ----
var RETRY_FIRST_MS = 20000;
var RETRY_MAX_MS = 120000;

// =====================================================================
// 저장소 (Pebble 앱을 껐다 켜도 남음)
// =====================================================================
function load(key, def) {
  try { var v = localStorage.getItem(key); return v ? JSON.parse(v) : def; } catch (e) { return def; }
}
function save(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); return true; } catch (e) { return false; }
}
// sessions: AI별 대화 번호 / pending: 아직 답을 못 받은 질문 / inbox: 늦게 도착해 아직 안 본 답
function getSessions() { return load('sessions', {}); }
function getPending() { return load('pending', []); }
function getInbox() { return load('inbox', []); }

// 요청 번호 만들기 (PC가 같은 질문을 두 번 처리하지 않게 하는 번호)
function newId() {
  return Date.now().toString(36) + Math.random().toString(36).substring(2, 8);
}

// =====================================================================
// 시계로 보내기
// =====================================================================
function sendStatus(reqId, status, errMsg) {
  var msg = { REQID: reqId, STATUS: status };
  if (errMsg) msg.ERRMSG = errMsg.substring(0, 120);
  Pebble.sendAppMessage(msg, function () {}, function () {});
}

// 받은 답 개수 알리기 (isNew=1이면 시계가 짧게 진동)
function sendCount(isNew) {
  Pebble.sendAppMessage({ REQID: 0, STATUS: STATUS_COUNT, COUNT: getInbox().length, ISNEW: isNew ? 1 : 0 },
                        function () {}, function () {});
}

// 긴 답을 글자 단위로 안전하게 자르기 (이모지 등 2칸짜리 글자를 반으로 쪼개지 않음)
function splitChunks(text) {
  var chunks = [];
  var i = 0;
  while (i < text.length) {
    var end = Math.min(i + CHUNK_CHARS, text.length);
    var code = text.charCodeAt(end - 1);
    if (end < text.length && code >= 0xD800 && code <= 0xDBFF) end -= 1;
    chunks.push(text.substring(i, end));
    i = end;
  }
  if (chunks.length === 0) chunks.push(' ');
  return chunks;
}

// 답을 조각내어 차례로 시계에 보내기. 첫 조각에는 AI 번호와 질문(인식된 글자)도 함께 보낸다.
function sendAnswer(reqId, aiIdx, modelIdx, question, answer, onDone) {
  if (answer.length > MAX_CHARS) answer = answer.substring(0, MAX_CHARS) + '\n\n(이하 생략)';
  var chunks = splitChunks(answer);
  var total = chunks.length;

  function sendOne(idx, retried) {
    var msg = { REQID: reqId, STATUS: STATUS_CHUNK, IDX: idx, TOTAL: total, CHUNK: chunks[idx] };
    if (idx === 0) { msg.AI = aiIdx; msg.MODEL = modelIdx || 0; msg.TEXT = (question || '').substring(0, 400); }
    Pebble.sendAppMessage(msg,
      function () { if (idx + 1 < total) sendOne(idx + 1, false); else if (onDone) onDone(true); },
      function () {
        if (!retried) setTimeout(function () { sendOne(idx, true); }, 300);   // 한 번만 다시 시도
        else if (onDone) onDone(false);
      });
  }
  sendOne(0, false);
}

// =====================================================================
// 위치 잡기
// 1차: GPS 정밀 위치 (2분 안의 위치 재사용, 10초 제한)
// 2차: 와이파이·기지국 대략 위치 (10분 안의 위치 재사용, 5초 제한)
// =====================================================================
function getLocation(done) {
  if (typeof navigator === 'undefined' || !navigator.geolocation) { done(null); return; }
  function pack(pos, approx) {
    return { lat: pos.coords.latitude, lon: pos.coords.longitude,
             acc: Math.round(pos.coords.accuracy || 0), approx: approx };
  }
  navigator.geolocation.getCurrentPosition(
    function (pos) { done(pack(pos, false)); },
    function () {
      navigator.geolocation.getCurrentPosition(
        function (pos) { done(pack(pos, true)); },
        function () { done(null); },
        { enableHighAccuracy: false, maximumAge: 600000, timeout: 5000 }
      );
    },
    { enableHighAccuracy: true, maximumAge: 120000, timeout: 10000 }
  );
}

// =====================================================================
// 녹음 → WAV(base64) 만들기
// =====================================================================
var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function toBase64(bytes) {
  var out = '';
  var i;
  for (i = 0; i + 2 < bytes.length; i += 3) {
    var n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
  }
  var rest = bytes.length - i;
  if (rest === 1) {
    var a = bytes[i] << 16;
    out += B64[(a >> 18) & 63] + B64[(a >> 12) & 63] + '==';
  } else if (rest === 2) {
    var b = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += B64[(b >> 18) & 63] + B64[(b >> 12) & 63] + B64[(b >> 6) & 63] + '=';
  }
  return out;
}

// 16비트 모노 PCM 조각들을 WAV 파일 하나로 묶는다
function makeWavBase64(chunks, sampleRate) {
  var total = 0;
  chunks.forEach(function (c) { total += c.length; });
  var dataBytes = total * 2;
  var buf = new Uint8Array(44 + dataBytes);
  var dv = new DataView(buf.buffer);
  function str(off, s) { for (var k = 0; k < s.length; k++) buf[off + k] = s.charCodeAt(k); }
  str(0, 'RIFF'); dv.setUint32(4, 36 + dataBytes, true); str(8, 'WAVE');
  str(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, sampleRate, true); dv.setUint32(28, sampleRate * 2, true);
  dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  str(36, 'data'); dv.setUint32(40, dataBytes, true);
  var off = 44;
  chunks.forEach(function (c) {
    for (var k = 0; k < c.length; k++) { dv.setInt16(off, c[k], true); off += 2; }
  });
  return toBase64(buf);
}

// 소리 한 조각의 세기(제곱평균제곱근)
function loudness(samples) {
  if (!samples.length) return 0;
  var sum = 0;
  for (var k = 0; k < samples.length; k++) sum += samples[k] * samples[k];
  return Math.sqrt(sum / samples.length);
}

// =====================================================================
// 저장해 둔 질문 관리
// =====================================================================
function audioSize(list) {
  var n = 0;
  list.forEach(function (p) { if (p.audio) n += p.audio.length; });
  return n;
}

// 같은 번호가 있으면 바꾸고 없으면 추가. 녹음 저장량이 넘치면 오래된 녹음부터 버리고 받은 답에 알림.
function updatePending(item) {
  var list = getPending();
  var found = false;
  for (var i = 0; i < list.length; i++) {
    if (list[i].id === item.id) { list[i] = item; found = true; }
  }
  if (!found) list.push(item);
  while (audioSize(list) > AUDIO_STORE_LIMIT) {
    var idx = -1;
    for (var j = 0; j < list.length; j++) { if (list[j].audio && list[j].id !== item.id) { idx = j; break; } }
    if (idx < 0) break;
    var dropped = list.splice(idx, 1)[0];
    addToInbox(dropped, '(저장 공간이 부족해 이 녹음 질문은 버렸습니다)');
  }
  save('pending', list);
}
function removePending(id) {
  save('pending', getPending().filter(function (p) { return p.id !== id; }));
}
function findPending(id) {
  return getPending().filter(function (p) { return p.id === id; })[0];
}
// 시계가 더 이상 이 질문의 답을 기다리지 않는다고 표시 → 답이 오면 "받은 답"으로 감
function markLate(id) {
  var list = getPending();
  for (var i = 0; i < list.length; i++) {
    if (list[i].id === id) list[i].late = true;
  }
  save('pending', list);
}

// =====================================================================
// PC 중계 서버에 보내기 (질문 1개)
// 결과: 'ok' 답 받음 / 'offline' PC에 닿지 못함 / 'timeout' 너무 늦음 / 'error' PC가 오류를 돌려줌
// =====================================================================
function postToPc(item, done) {
  var xhr = new XMLHttpRequest();
  xhr.open('POST', config.SERVER_URL + '/ask', true);
  xhr.setRequestHeader('Content-Type', 'application/json');
  xhr.setRequestHeader('X-Token', config.TOKEN);
  xhr.timeout = config.TIMEOUT_MS;
  var finished = false;
  function finish(kind, data) { if (!finished) { finished = true; done(kind, data); } }

  xhr.onload = function () {
    var data = null;
    try { data = JSON.parse(xhr.responseText); } catch (e) {}
    if (xhr.status === 200 && data && data.answer) finish('ok', data);
    else if (xhr.status === 0) finish('offline');
    else finish('error', (data && data.error) || ('PC 서버 오류 ' + xhr.status));
  };
  xhr.onerror = function () { finish('offline'); };
  xhr.ontimeout = function () { finish('timeout'); };
  var body = {
    id: item.id, ai: AI_KEYS[item.ai], model: modelKey(item.ai, item.model), session: item.session,
    location: item.location, asked_at: item.askedAt
  };
  if (item.audio) body.audio_wav_b64 = item.audio; else body.text = item.text;
  xhr.send(JSON.stringify(body));
}

// 답을 받았을 때: 대화 번호 저장 → 시계가 기다리는 중이면 바로 보여 주고, 아니면 "받은 답"에 넣음
function handleAnswer(item, data) {
  var sessions = getSessions();
  sessions[sessionKey(item.ai, item.model)] = data.session || null;
  save('sessions', sessions);
  removePending(item.id);
  item.text = data.transcript || item.text || '(음성 질문)';

  if (!item.late) {
    sendAnswer(item.watchReq, item.ai, item.model, item.text, data.answer, function (ok) {
      if (!ok) addToInbox(item, data.answer);     // 시계로 못 보냈으면 보관
    });
  } else {
    addToInbox(item, data.answer);
  }
}

function addToInbox(item, answer) {
  var inbox = getInbox();
  inbox.push({ ai: item.ai, model: item.model || 0, question: item.text || '(음성 질문)', answer: answer, askedAt: item.askedAt });
  save('inbox', inbox);
  sendCount(true);
}

// 새 질문을 처음 보내기 (글자 질문, 녹음 질문 공통)
function sendNew(item) {
  if (cancelledReqs[item.watchReq]) item.late = true;   // 이미 취소된 요청이면 답은 받은 답으로
  updatePending(item);                    // 보내기 전에 먼저 저장(도중에 끊겨도 남도록)
  postToPc(item, function (kind, data) {
    var cur = findPending(item.id) || item;
    if (kind === 'ok') {
      handleAnswer(cur, data);
    } else if (kind === 'error') {
      removePending(item.id);
      sendStatus(item.watchReq, STATUS_ERROR, data);
    } else {
      markLate(item.id);                  // 답은 나중에 "받은 답"으로
      sendStatus(item.watchReq, kind === 'timeout' ? STATUS_ERROR : STATUS_NO_PC,
                 kind === 'timeout' ? '답이 늦어집니다. 도착하면 받은 답에 넣습니다' : null);
      scheduleRetry();
    }
  });
}

// =====================================================================
// 저장해 둔 질문 다시 보내기 (앱이 열려 있는 동안만)
// =====================================================================
var retryTimer = null;
var retryDelay = RETRY_FIRST_MS;
var flushing = false;

function scheduleRetry() {
  if (retryTimer || getPending().length === 0) return;
  retryTimer = setTimeout(function () { retryTimer = null; flushPending(); }, retryDelay);
  retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
}

// 저장된 질문을 오래된 것부터 하나씩 보냄. PC에 닿지 못하면 멈추고 나중에 다시.
function flushPending() {
  if (flushing) return;
  var list = getPending().filter(function (p) { return p.late; });
  if (list.length === 0) return;
  flushing = true;
  var item = list[0];
  postToPc(item, function (kind, data) {
    flushing = false;
    if (kind === 'ok') {
      retryDelay = RETRY_FIRST_MS;
      handleAnswer(item, data);
      flushPending();                       // 다음 것도 바로 보냄
    } else if (kind === 'error') {
      removePending(item.id);               // PC가 거절한 질문은 버리고 오류를 받은 답에 남김
      addToInbox(item, '(오류) ' + data);
      flushPending();
    } else {
      scheduleRetry();
    }
  });
}

// =====================================================================
// 시계 마이크 소리 받기
// =====================================================================
var rec = null;   // 지금 받고 있는 녹음
var cancelledReqs = {};   // 시계에서 기다리기를 취소한 요청 번호들

function newRecording(sampleRate) {
  var r = { rate: sampleRate || 16000, chunks: [], count: 0, speech: false, silent: 0,
            stopSent: false, streamDone: false, endReq: null, cancelled: false, done: false,
            location: undefined, startedAt: new Date().toISOString() };
  // 말하는 동안 위치를 미리 잡아 둔다 (기다리는 시간 줄이기)
  getLocation(function (loc) { r.location = loc; if (r.endReq && r.streamDone) finishRecording(r); });
  return r;
}

// 시계에 "마이크 꺼라" 알리기 (한 번만)
function askWatchToStop(r, errMsg) {
  if (r.stopSent) return;
  r.stopSent = true;
  sendStatus(0, STATUS_STOP_MIC, errMsg);
}

Pebble.addEventListener('audiostreamstart', function (e) {
  rec = newRecording(e.sampleRate);
});

Pebble.addEventListener('audiostream', function (e) {
  if (!rec || rec.cancelled) return;
  var samples = new Int16Array(e.data);
  if (rec.count * CHUNK_MS < MAX_AUDIO_SEC * 1000) rec.chunks.push(samples);
  rec.count++;

  // 말 끝 감지: 말소리가 나온 뒤 1.5초 조용하면 끝
  var level = loudness(samples);
  if (level > SPEECH_MIN) { rec.speech = true; rec.silent = 0; }
  else if (level < SILENCE_MAX) { rec.silent++; }
  if (rec.speech && rec.silent >= END_SILENCE_CHUNKS) askWatchToStop(rec);
  if (!rec.speech && rec.count >= NO_SPEECH_CHUNKS) {
    rec.cancelled = true;
    askWatchToStop(rec, '말소리가 들리지 않았습니다');
  }
  if (rec.count * CHUNK_MS >= MAX_AUDIO_SEC * 1000) askWatchToStop(rec);   // 최대 길이
});

Pebble.addEventListener('audiostreamstop', function () {
  if (!rec) return;
  rec.streamDone = true;
  if (rec.endReq) finishRecording(rec);
});

// 녹음이 끝나고(소리 다 받음) 시계가 "이걸로 질문해" 하면 → PC로 보냄
function finishRecording(r) {
  if (r.done || r.cancelled || !r.endReq) return;
  if (r.location === undefined) return;          // 위치를 아직 잡는 중이면 잡힌 뒤에 이어서
  r.done = true;
  if (rec === r) rec = null;
  var p = r.endReq;
  if (!AI_KEYS[p.AI]) { sendStatus(p.REQID, STATUS_ERROR, '지원하지 않는 AI'); return; }
  if (r.chunks.length === 0) { sendStatus(p.REQID, STATUS_ERROR, '녹음된 소리가 없습니다'); return; }
  var sessions = getSessions();
  var model = p.MODEL || 0;
  sendNew({
    id: newId(), watchReq: p.REQID, ai: p.AI, model: model, text: null,
    audio: makeWavBase64(r.chunks, r.rate),
    session: p.NEWCONV ? null : (sessions[sessionKey(p.AI, model)] || null),
    askedAt: r.startedAt, location: r.location, late: false
  });
}

// =====================================================================
// 시계에서 온 요청 처리
// =====================================================================

// 글자 질문 (마이크를 쓸 수 없어 Pebble 받아쓰기로 만든 질문)
function ask(p) {
  if (!AI_KEYS[p.AI]) { sendStatus(p.REQID, STATUS_ERROR, '지원하지 않는 AI'); return; }
  var sessions = getSessions();
  var model = p.MODEL || 0;
  var item = {
    id: newId(), watchReq: p.REQID, ai: p.AI, model: model, text: p.TEXT, audio: null,
    session: p.NEWCONV ? null : (sessions[sessionKey(p.AI, model)] || null),
    askedAt: new Date().toISOString(), location: null, late: false
  };
  getLocation(function (loc) { item.location = loc; sendNew(item); });
}

// 녹음 끝 (가운데 버튼 또는 폰의 "마이크 꺼라"에 따라 시계가 보냄)
function listenEnd(p) {
  var r = rec;
  if (!r || r.cancelled) {
    sendStatus(p.REQID, STATUS_ERROR, '녹음된 소리가 없습니다');
    return;
  }
  r.endReq = p;
  if (r.streamDone) finishRecording(r);
  // 소리 끝 신호가 오지 않을 때를 대비해 2초 뒤에는 받은 데까지로 진행
  setTimeout(function () { r.streamDone = true; finishRecording(r); }, 2000);
}

// "받은 답" 하나 보여 주기 (가장 오래된 것부터). 시계에 다 보낸 뒤에 보관함에서 지움.
function fetchInbox(p) {
  var inbox = getInbox();
  if (inbox.length === 0) { sendStatus(p.REQID, STATUS_ERROR, '받은 답이 없습니다'); sendCount(false); return; }
  var first = inbox[0];
  sendAnswer(p.REQID, first.ai, first.model || 0, first.question, first.answer, function (ok) {
    if (ok) {
      save('inbox', getInbox().slice(1));
      sendCount(false);
    }
  });
}

Pebble.addEventListener('appmessage', function (e) {
  var p = e.payload;
  if (p.CMD === CMD_ASK) ask(p);
  else if (p.CMD === CMD_LISTEN_END) listenEnd(p);
  else if (p.CMD === CMD_FETCH) fetchInbox(p);
  else if (p.CMD === CMD_CANCEL) {
    // 듣는 중 취소 → 녹음 버림
    if (rec && !rec.endReq) { rec.cancelled = true; rec = null; }
    // 기다리는 중 취소 → 답이 오면 받은 답으로
    cancelledReqs[p.REQID] = true;
    getPending().forEach(function (x) { if (x.watchReq === p.REQID && !x.late) markLate(x.id); });
  }
});

// 앱이 열릴 때: 지난번에 못 보낸 질문은 모두 "나중 답"으로 돌리고 다시 보내기 시작, 받은 답 개수 알림
Pebble.addEventListener('ready', function () {
  var list = getPending();
  list.forEach(function (x) { x.late = true; });
  save('pending', list);
  sendCount(false);
  flushPending();
});
