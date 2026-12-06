// Pebble "AI"·"할 일" 앱이 함께 쓰는 PC 중계 서버
// 실행: node server.js            (서버 시작)
//       node server.js google-login (처음 한 번: 구글 캘린더 연결)
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DATA_DIR, readJson, writeJson, safeId, UserError, log } = require('./lib/util');
const soniox = require('./lib/soniox');
const ai = require('./lib/ai');
const { contextText, reverseGeocode } = require('./lib/context');
const history = require('./lib/history');
const todo = require('./lib/todo');
const calendar = require('./lib/calendar');
const { placeContext } = require('./lib/places');
const tools = require('./lib/tools');

// ---- 설정 읽기 ----
const CONFIG_FILE = process.env.PEBBLE_SERVER_CONFIG || path.join(__dirname, 'config.json');

// ---- 설치 도우미 명령 (설치.bat·앱만들기.bat이 부름) ----
const command = process.argv[2];
if (command === 'setup') {
  const r = tools.setup(CONFIG_FILE, process.argv[3]);
  r.report.forEach(line => console.log('  ' + line));
  return;
}
if (command === 'set-url') {
  try { console.log('  폰 접속 주소 저장: ' + tools.setUrl(CONFIG_FILE, process.argv[3])); }
  catch (e) { console.log('  ' + e.message); process.exitCode = 1; }
  return;
}
if (command === 'make-pbw') {
  tools.makePbw(readJson(CONFIG_FILE, {}))
    .then(r => { console.log('  만든 파일:\n    ' + r.made.join('\n    ')); if (r.driveOut) console.log('  구글 드라이브에도 복사: ' + r.driveOut); })
    .catch(e => { console.log('  실패: ' + e.message); process.exitCode = 1; });
  return;
}

const cfg = readJson(CONFIG_FILE, null);
if (!cfg) {
  console.log('config.json이 없습니다. config.example.json을 config.json으로 복사해서 채워 주세요.');
  process.exit(1);
}
if (process.argv[2] === 'google-login') { calendar.login(cfg); return; }
if (!cfg.token || cfg.token.length < 12 || /폰 config/.test(cfg.token)) {
  console.log('config.json의 token을 12자 이상 비밀번호로 바꿔 주세요.');
  process.exit(1);
}

const MAX_BODY = 15 * 1024 * 1024;   // 녹음 60초 ≈ 2.6MB(base64)라 넉넉하게 15MB
const REQ_DIR = path.join(DATA_DIR, 'requests');
const inflight = new Map();          // 처리 중인 요청 번호 → 진행 중인 작업 (같은 번호가 또 오면 같이 기다림)

// 비밀번호 비교 (글자 수가 같을 때 시간 차이로 알아내지 못하게)
function tokenOk(req) {
  const a = Buffer.from(String(req.headers['x-token'] || ''));
  const b = Buffer.from(cfg.token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

// 요청 본문(JSON) 읽기
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new UserError('요청이 너무 큽니다')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(new UserError('요청 형식이 잘못됐습니다')); }
    });
    req.on('error', reject);
  });
}

// 같은 요청 번호는 한 번만 처리: 이미 끝났으면 저장된 결과, 처리 중이면 그 결과를 같이 기다림
async function once(kind, id, work) {
  const key = kind + ':' + id;
  const file = path.join(REQ_DIR, kind + '-' + id + '.json');
  const done = readJson(file, null);
  if (done) { log(`저장된 결과 돌려줌: ${key}`); return done; }
  if (inflight.has(key)) { log(`처리 중인 요청에 합류: ${key}`); return inflight.get(key); }
  const p = (async () => {
    const result = await work();
    writeJson(file, result);
    return result;
  })();
  inflight.set(key, p);
  try { return await p; } finally { inflight.delete(key); }
}

// 음성이면 Soniox로 글자로, 글자면 그대로
async function questionText(body) {
  if (body.audio_wav_b64) {
    const wav = Buffer.from(String(body.audio_wav_b64), 'base64');
    // 마지막으로 받은 녹음을 PC에 남겨 둠 (인식이 안 될 때 원인 확인용, 매번 덮어씀)
    try { fs.writeFileSync(path.join(DATA_DIR, 'last-audio.wav'), wav); } catch (e) { /* 무시 */ }
    if (wav.length < 1000) throw new UserError('녹음이 너무 짧습니다');
    return { text: await soniox.transcribe(cfg, wav), voice: true };
  }
  const text = String(body.text || '').trim();
  if (!text) throw new UserError('질문이 비어 있습니다');
  return { text, voice: false };
}

// ---- POST /ask : AI에게 묻기 ----
async function handleAsk(body) {
  if (!safeId(body.id)) throw new UserError('요청 번호가 없습니다');
  return once('ask', body.id, async () => {
    const q = await questionText(body);
    const ctx = await contextText(cfg, body.location, body.asked_at);
    // 주변 장소를 묻는 질문이면 네이버(한국)·구글(외국) 검색 결과를 함께 넘김
    const places = await placeContext(cfg, q.text, body.location);
    const prompt = `${ctx}${places ? '\n\n' + places : ''}\n\n[질문]\n${q.text}`;
    const model = body.model || (body.ai === 'gemini' ? 'gemini-3.5-flash' : 'sonnet-5.5');
    const r = await ai.ask(cfg, body.ai, model, prompt, body.session || null);
    const address = body.location ? await reverseGeocode(cfg, body.location.lat, body.location.lon) : null;
    history.writeEntry(cfg, { ai: body.ai, model, askedAt: body.asked_at, location: body.location, address,
                              voice: q.voice, continued: !!body.session, question: q.text, answer: r.answer });
    return { transcript: q.text, answer: r.answer, session: r.session };
  });
}

// ---- 할 일 ----
async function handleTodoAdd(body) {
  if (!safeId(body.id)) throw new UserError('항목 번호가 없습니다');
  return once('todo', body.id, async () => {
    const q = await questionText(body);
    return { item: await todo.add(cfg, body.id, q.text, body.said_at) };
  });
}

// ---- 요청 나누기 ----
const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  try {
    if (req.method === 'GET' && url === '/health') return send(res, 200, { ok: true, calendar: calendar.isReady() });
    // 가상 시계 시험 화면 (화면 자체에는 비밀값이 없고, 화면이 부르는 기능은 비밀번호가 있어야 동작)
    if (req.method === 'GET' && url === '/watch') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(path.join(__dirname, 'lib', 'watch.html')));
    }
    if (!tokenOk(req)) return send(res, 401, { error: 'PC 비밀번호가 맞지 않습니다' });

    if (req.method === 'POST' && url === '/ask') return send(res, 200, await handleAsk(await readBody(req)));
    if (req.method === 'POST' && url === '/todo/add') return send(res, 200, await handleTodoAdd(await readBody(req)));
    if (req.method === 'POST' && url === '/todo/done') {
      const b = await readBody(req);
      return send(res, 200, { item: await todo.setDone(cfg, b.id, !!b.done) });
    }
    if (req.method === 'POST' && url === '/todo/delete') {
      const b = await readBody(req);
      await todo.remove(cfg, b.id);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url === '/todo/list') return send(res, 200, { items: todo.list() });
    return send(res, 404, { error: '없는 주소입니다' });
  } catch (e) {
    // 사용자에게 보여 줄 오류는 그대로, 그 밖의 오류는 짧게
    const msg = e instanceof UserError ? e.message : ('PC 서버 오류: ' + String(e.message || e).slice(0, 80));
    log('오류', url, e.stack || e);
    return send(res, e instanceof UserError ? 422 : 500, { error: msg });
  }
});

// 응답이 오래 걸릴 수 있어 기본 시간 제한을 늘림 (클로드가 웹 검색하면 1~2분)
server.requestTimeout = 200000;
server.headersTimeout = 210000;

// Tailscale serve가 이 PC 안에서 넘겨주므로 바깥에는 열지 않음(127.0.0.1)
server.listen(cfg.port || 8787, cfg.host || '127.0.0.1', () => {
  log(`PC 중계 서버 시작: http://${cfg.host || '127.0.0.1'}:${cfg.port || 8787}  (구글 캘린더 연결: ${calendar.isReady() ? '됨' : '안 됨'})`);
});
