// 구글 캘린더: 처음 한 번 로그인(google-login)한 뒤, 일정 추가·제목 바꾸기·삭제
'use strict';
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { DATA_DIR, readJson, writeJson, httpJson, UserError, log } = require('./util');

const TOKEN_FILE = path.join(DATA_DIR, 'google-token.json');
const SCOPE = 'https://www.googleapis.com/auth/calendar.events';
const LOGIN_PORT = 53682;

function oauthBase(cfg) { return cfg.google_oauth_base || 'https://oauth2.googleapis.com'; }
function apiBase(cfg) { return cfg.calendar_base || 'https://www.googleapis.com/calendar/v3'; }

// 구글 앱 정보(클라이언트 ID·비밀값): config.json에 있으면 그것, 없으면 서버 폴더의 google_client.json
// (구글 클라우드 콘솔에서 "데스크톱 앱" OAuth 클라이언트를 만들고 받은 JSON 파일을 그대로 두면 됨)
const CLIENT_FILE = path.join(__dirname, '..', 'google_client.json');
function client(cfg) {
  if (cfg.google_client_id && cfg.google_client_secret) return { id: cfg.google_client_id, secret: cfg.google_client_secret };
  const f = readJson(CLIENT_FILE, {});
  const c = f.installed || f.web || {};
  return { id: c.client_id || '', secret: c.client_secret || '' };
}

function isReady() { return !!readJson(TOKEN_FILE, {}).refresh_token; }

// 처음 한 번: 브라우저로 구글 로그인 → 받은 코드로 토큰 저장 (명령: node server.js google-login)
function login(cfg) {
  const c = client(cfg);
  if (!c.id || !c.secret) {
    console.log('구글 앱 정보가 없습니다. 구글 클라우드에서 받은 OAuth 파일을 이 폴더에 google_client.json 이름으로 넣어 주세요.');
    process.exit(1);
  }
  const redirect = `http://127.0.0.1:${LOGIN_PORT}`;
  const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: c.id, redirect_uri: redirect, response_type: 'code',
    scope: SCOPE, access_type: 'offline', prompt: 'consent'
  });
  const srv = http.createServer(async (req, res) => {
    const code = new URL(req.url, redirect).searchParams.get('code');
    if (!code) { res.end('코드가 없습니다.'); return; }
    try {
      const tok = await httpJson(oauthBase(cfg) + '/token', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ code, client_id: c.id, client_secret: c.secret,
          redirect_uri: redirect, grant_type: 'authorization_code' })
      });
      writeJson(TOKEN_FILE, { refresh_token: tok.refresh_token, access_token: tok.access_token,
        expires_at: Date.now() + (tok.expires_in - 60) * 1000 });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<h2>구글 캘린더 연결 완료. 이 창을 닫아도 됩니다.</h2>');
      console.log('구글 캘린더 연결 완료');
    } catch (e) {
      res.end('실패: ' + e.message);
      console.log('실패:', e.message);
    }
    setTimeout(() => process.exit(0), 500);
  });
  srv.listen(LOGIN_PORT, '127.0.0.1', () => {
    console.log('브라우저에서 구글 로그인을 진행해 주세요:\n' + url);
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url.replace(/&/g, '^&')], { windowsHide: true });
  });
}

// 접근 토큰 받기 (만료됐으면 저장된 갱신 토큰으로 새로 받음)
async function accessToken(cfg) {
  const t = readJson(TOKEN_FILE, {});
  if (!t.refresh_token) throw new UserError('PC에서 구글 캘린더 로그인이 필요합니다');
  if (t.access_token && t.expires_at > Date.now()) return t.access_token;
  const c = client(cfg);
  const tok = await httpJson(oauthBase(cfg) + '/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: c.id, client_secret: c.secret,
      refresh_token: t.refresh_token, grant_type: 'refresh_token' })
  }).catch(e => { throw new UserError('구글 로그인 갱신 실패: ' + e.message.slice(0, 60)); });
  t.access_token = tok.access_token;
  t.expires_at = Date.now() + (tok.expires_in - 60) * 1000;
  writeJson(TOKEN_FILE, t);
  return t.access_token;
}

async function call(cfg, method, url, body) {
  const token = await accessToken(cfg);
  return httpJson(apiBase(cfg) + url, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
}

function calId(cfg) { return encodeURIComponent(cfg.calendar_id || 'primary'); }

// 날짜 하루 더하기 (종일 일정의 끝 날짜는 다음 날)
function nextDay(date) {
  const d = new Date(date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// 시작 시각 + 분 → 끝 시각 (한국 시간 기준 문자열)
function addMinutes(date, time, minutes) {
  const d = new Date(`${date}T${time}:00+09:00`);
  const e = new Date(d.getTime() + minutes * 60000 + 9 * 3600000);
  return e.toISOString().slice(0, 19);
}

// 일정 만들기 → 일정 번호 돌려줌
async function insertEvent(cfg, item) {
  const ev = { summary: item.title, description: '시계 "할 일" 앱에서 등록' };
  if (item.location) ev.location = item.location;
  if (item.time) {
    const mins = item.duration_minutes || cfg.event_minutes || 60;
    ev.start = { dateTime: `${item.date}T${item.time}:00`, timeZone: 'Asia/Seoul' };
    ev.end = { dateTime: addMinutes(item.date, item.time, mins), timeZone: 'Asia/Seoul' };
  } else {
    ev.start = { date: item.date };
    ev.end = { date: nextDay(item.date) };
  }
  const r = await call(cfg, 'POST', `/calendars/${calId(cfg)}/events`, ev);
  return r.id;
}

// 일정 제목 바꾸기 (완료 표시 ✅)
async function setTitle(cfg, eventId, title) {
  await call(cfg, 'PATCH', `/calendars/${calId(cfg)}/events/${encodeURIComponent(eventId)}`, { summary: title });
}

// 일정 지우기 (이미 지워졌으면 그냥 넘어감)
async function deleteEvent(cfg, eventId) {
  try {
    await call(cfg, 'DELETE', `/calendars/${calId(cfg)}/events/${encodeURIComponent(eventId)}`);
  } catch (e) {
    if (e.status === 404 || e.status === 410) { log('캘린더에 이미 없는 일정:', eventId); return; }
    throw e;
  }
}

module.exports = { login, isReady, insertEvent, setTitle, deleteEvent, addMinutes, nextDay };
