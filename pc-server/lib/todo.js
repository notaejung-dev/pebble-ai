// "할 일" 앱 기능: 말한 내용을 일정으로 나누고(제미나이) → 구글 캘린더 등록 → PC에 목록 저장
'use strict';
const path = require('path');
const { DATA_DIR, readJson, writeJson, safeId, kst, httpJson, UserError, log } = require('./util');
const calendar = require('./calendar');

const FILE = path.join(DATA_DIR, 'todos.json');
const DONE_MARK = '✅ ';

function load() { return readJson(FILE, { items: [] }); }
function save(db) { writeJson(FILE, db); }

// 폰에 보낼 모양 (캘린더 일정 번호 같은 내부 정보는 빼고)
function pub(it) {
  return { id: it.id, title: it.title, date: it.date, time: it.time, location: it.location,
           done: !!it.done, in_calendar: !!it.event_id, created_at: it.created_at };
}

// 말한 문장 → { title, date, time, location, duration_minutes } (제미나이 3.5 Flash, JSON으로 받기)
async function parse(cfg, text, saidAt) {
  if (!cfg.gemini_api_key) throw new UserError('PC에 제미나이 키가 설정되지 않았습니다');
  const now = kst(saidAt || undefined);
  const prompt = [
    `지금은 ${now.text} (한국 시간)이다. 아래는 사용자가 할 일을 음성으로 말한 것이다.`,
    '제목(title), 날짜(date, YYYY-MM-DD), 시각(time, 24시간 HH:MM), 장소(location), 걸리는 시간(duration_minutes)을 뽑아라.',
    '"내일", "다음 주 화요일", "모레 오후 3시" 같은 말은 지금 시각을 기준으로 실제 날짜로 바꾼다.',
    '시각만 말하고 날짜가 없으면 그 시각이 아직 안 지났으면 오늘, 지났으면 내일로 한다.',
    '날짜·시각·장소·걸리는 시간이 말에 없으면 null로 둔다. 지어내지 않는다.',
    '제목은 날짜·시각 표현을 빼고 짧게 쓴다. 장소가 할 일의 핵심이면 제목에 남겨도 된다.',
    '',
    '말한 내용: ' + text
  ].join('\n');
  const url = (cfg.gemini_base || 'https://generativelanguage.googleapis.com') +
    `/v1beta/models/${cfg.gemini_model || 'gemini-3.5-flash'}:generateContent`;
  const schema = {
    type: 'OBJECT',
    properties: {
      title: { type: 'STRING' },
      date: { type: 'STRING', nullable: true },
      time: { type: 'STRING', nullable: true },
      location: { type: 'STRING', nullable: true },
      duration_minutes: { type: 'INTEGER', nullable: true }
    },
    required: ['title']
  };
  const data = await httpJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.gemini_api_key },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', responseSchema: schema }
    })
  }, 30000).catch(e => { throw new UserError('일정 분석 실패: ' + e.message.slice(0, 60)); });
  const parts = (data && data.candidates && data.candidates[0] && data.candidates[0].content.parts) || [];
  let out = null;
  try { out = JSON.parse(parts.filter(p => p.text && !p.thought).map(p => p.text).join('')); } catch (e) {}
  if (!out || !out.title) throw new UserError('일정 분석 결과를 읽지 못했습니다');
  // 형식 검사: 이상한 값은 버림
  const ok = (v, re) => (typeof v === 'string' && re.test(v)) ? v : null;
  return {
    title: String(out.title).trim().slice(0, 120),
    date: ok(out.date, /^\d{4}-\d{2}-\d{2}$/),
    time: out.date ? ok(out.time, /^([01]\d|2[0-3]):[0-5]\d$/) : null,
    location: out.location ? String(out.location).trim().slice(0, 120) : null,
    duration_minutes: Number.isInteger(out.duration_minutes) && out.duration_minutes > 0 ? out.duration_minutes : null
  };
}

// 항목 추가 (같은 번호가 다시 오면 다시 등록하지 않고 저장된 것을 돌려줌)
async function add(cfg, id, text, saidAt) {
  let db = load();
  const old = db.items.find(x => x.id === id);
  if (old) return pub(old);
  const p = await parse(cfg, text, saidAt);
  const item = { id, title: p.title, date: p.date, time: p.time, location: p.location,
                 duration_minutes: p.duration_minutes, done: false, event_id: null,
                 said_text: text, created_at: new Date().toISOString() };
  if (item.date) item.event_id = await calendar.insertEvent(cfg, item);   // 날짜가 있을 때만 캘린더에 등록
  db = load();                                                              // 그사이 바뀌었을 수 있으니 다시 읽음
  if (!db.items.find(x => x.id === id)) db.items.push(item);
  save(db);
  log(`할 일 추가: ${item.title} ${item.date || ''} ${item.time || ''} 캘린더=${!!item.event_id}`);
  return pub(item);
}

// 완료/완료 취소 (캘린더 제목 앞 ✅ 붙이기/떼기)
async function setDone(cfg, id, done) {
  const db = load();
  const it = db.items.find(x => x.id === id);
  if (!it) throw new UserError('없는 항목입니다');
  if (it.event_id) {
    const title = done ? DONE_MARK + it.title : it.title;
    await calendar.setTitle(cfg, it.event_id, title);
  }
  it.done = !!done;
  save(db);
  return pub(it);
}

// 삭제 (캘린더 일정도 삭제). 없는 번호여도 성공으로 처리
async function remove(cfg, id) {
  const db = load();
  const it = db.items.find(x => x.id === id);
  if (!it) return;
  if (it.event_id) await calendar.deleteEvent(cfg, it.event_id);
  const db2 = load();
  db2.items = db2.items.filter(x => x.id !== id);
  save(db2);
  log('할 일 삭제:', it.title);
}

function list() { return load().items.map(pub); }

module.exports = { add, setDone, remove, list, parse, safeId };
