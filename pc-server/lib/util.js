// 공통 도구: 파일 저장, 한국 시간, 요청 번호 검사, 외부 HTTP 호출
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 데이터 폴더 (서버 폴더 안 data/)
const DATA_DIR = path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

// JSON 파일 읽기 (없거나 깨졌으면 기본값)
function readJson(file, def) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return def; }
}

// JSON 파일 안전하게 쓰기: 임시 파일에 쓴 뒤 바꿔치기 (쓰다가 꺼져도 원래 파일이 깨지지 않음)
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

// 요청 번호·대화 번호가 파일 이름으로 써도 안전한 글자인지 검사 (경로 조작 방지)
function safeId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{4,64}$/.test(id);
}

function newId() { return crypto.randomUUID().replace(/-/g, ''); }

// 한국 시간 구하기: { date: '2026-12-06', time: '19:52', weekday: '일', text: '2026-12-06(일) 19:52' }
const WEEK = ['일', '월', '화', '수', '목', '금', '토'];
function kst(d) {
  const t = new Date((d ? new Date(d) : new Date()).getTime() + 9 * 3600 * 1000);
  const date = t.toISOString().slice(0, 10);
  const time = t.toISOString().slice(11, 16);
  const weekday = WEEK[t.getUTCDay()];
  return { date, time, sec: t.toISOString().slice(11, 19), weekday, text: `${date}(${weekday}) ${time}` };
}

// 외부 API 호출 (JSON). 실패하면 이유를 담은 오류를 던짐.
async function httpJson(url, opts = {}, timeoutMs = 60000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: ctl.signal });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = { raw: text }; }
    if (!res.ok) {
      const msg = (data && (data.error && (data.error.message || data.error) || data.message)) || text.slice(0, 200);
      const err = new Error(`HTTP ${res.status}: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`);
      err.status = res.status;
      throw err;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

// 제미나이에 짧은 판단(JSON)을 물을 때: 생각(thinking)을 적게 해서 빨리 답하게 함.
// 그 모델이 이 설정을 받지 않으면(400 오류) 설정 없이 한 번 더 보냄
async function geminiQuick(cfg, body, timeoutMs = 90000) {
  const url = (cfg.gemini_base || 'https://generativelanguage.googleapis.com') +
    `/v1beta/models/${cfg.gemini_model || 'gemini-3.5-flash'}:generateContent`;
  const call = b => httpJson(url, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.gemini_api_key }, body: JSON.stringify(b) }, timeoutMs);
  const fast = { ...body, generationConfig: { ...(body.generationConfig || {}), thinkingConfig: { thinkingLevel: 'low' } } };
  try {
    return await call(fast);
  } catch (e) {
    if (e.status === 400 && /think/i.test(e.message)) { log('제미나이가 thinkingLevel 설정을 받지 않아 설정 없이 다시 보냄'); return call(body); }
    throw e;
  }
}

// 프로그램 위치 찾기: PATH → 윈도우에서 흔히 설치되는 폴더 (설치 직후 PATH가 아직 안 바뀐 경우 대비)
// 이미 경로가 들어 있으면(C:\...\claude.exe) 그대로 씀. 못 찾으면 이름 그대로 돌려줌
function findExe(name) {
  if (!name) return name;
  if (name.includes('/') || name.includes('\\')) return name;
  const win = process.platform === 'win32';
  const exts = win ? ['.exe', '.cmd', '.bat', ''] : [''];
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const roaming = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const dirs = (process.env.PATH || '').split(win ? ';' : ':').filter(Boolean).concat([
    path.join(home, '.local', 'bin'),                       // claude 공식 설치 위치
    path.join(roaming, 'npm'),                              // npm으로 설치한 명령
    path.join(local, 'agy', 'bin'),                         // agy 공식 설치 위치
    path.join(local, 'Programs', 'Antigravity', 'bin'),     // agy 설치 후보
    path.join(home, '.antigravity', 'bin'),
    path.join(local, 'Programs', 'Python', 'Python313', 'Scripts')
  ]);
  for (const d of dirs) {
    for (const e of exts) {
      const p = path.join(d, name + e);
      try { if (fs.statSync(p).isFile()) return p; } catch (err) { /* 없음 */ }
    }
  }
  return name;
}

// 사용자에게 보여 줄 짧은 오류 문구로 바꾸기
class UserError extends Error {}

function log(...args) {
  console.log(`[${kst().date} ${kst().sec}]`, ...args);
}

module.exports = { DATA_DIR, readJson, writeJson, safeId, newId, kst, httpJson, geminiQuick, findExe, UserError, log };
