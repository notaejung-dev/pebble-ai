// 설치 도우미 명령 (설치.bat·앱만들기.bat이 부름)
//   node server.js setup [기존 Python 서버 폴더]  → config.json 만들기/채우기 (키는 화면에 보여 주지 않음)
//   node server.js set-url https://내PC.xxx.ts.net → 폰이 접속할 주소 저장
//   node server.js make-pbw                        → 내 PC 주소·비밀번호가 들어간 시계 앱 파일(.pbw) 만들기
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { DATA_DIR, readJson, writeJson, log } = require('./util');

const ROOT = path.join(__dirname, '..');
const PLACEHOLDER_HOST = 'YOUR-PC.YOUR-TAILNET.ts.net';
const PLACEHOLDER_TOKEN = 'CHANGE-ME';

// 값이 비었거나 예시 문구 그대로인지
function blank(v) {
  if (v == null) return true;
  if (Array.isArray(v)) return v.length === 0;
  const s = String(v).trim();
  return !s || /사용자이름|폰 config|CHANGE-ME/.test(s);
}

// 파일 읽기 (윈도우 메모장이 붙이는 BOM 글자 제거)
function readJsonBom(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch (e) { return null; }
}

function home() { return process.env.USERPROFILE || process.env.HOME || ''; }

// 구글 드라이브(PC용) 폴더 찾기: 내 폴더 안 "내 드라이브" 또는 G: 드라이브
function findDrive() {
  const cands = [path.join(home(), '내 드라이브'), path.join(home(), 'My Drive')];
  if (process.platform === 'win32') {
    for (const d of 'GHIJKLMNOPQRSTUVWXYZDEF') cands.push(`${d}:\\내 드라이브`, `${d}:\\My Drive`);
  }
  return cands.find(p => { try { return fs.statSync(p).isDirectory(); } catch (e) { return false; } }) || null;
}

// agy-headless-bridge가 설치된 Python 찾기 (다른 세션 설치 때 Python 3.13에 깔림)
function findBridgePython() {
  const base = path.join(process.env.LOCALAPPDATA || path.join(home(), 'AppData', 'Local'), 'Programs', 'Python');
  let dirs = [];
  try { dirs = fs.readdirSync(base).filter(n => /^Python3\d+$/.test(n)).sort().reverse(); } catch (e) { return ''; }
  for (const d of dirs) {
    const py = path.join(base, d, 'python.exe');
    if (fs.existsSync(py) && fs.existsSync(path.join(base, d, 'Lib', 'site-packages', 'agy_headless_bridge'))) return py;
  }
  return '';
}

// 다른 세션 Python 서버 설정(대문자 이름) → 이 서버 설정(소문자 이름)
const KEY_MAP = {
  TOKEN: 'token', SONIOX_API_KEY: 'soniox_api_key', SONIOX_TERMS: 'soniox_terms', GEMINI_API_KEY: 'gemini_api_key',
  NAVER_CLIENT_ID: 'naver_client_id', NAVER_CLIENT_SECRET: 'naver_client_secret',
  GOOGLE_MAPS_API_KEY: 'google_maps_api_key', AGY_EXTRA_ARGS: 'agy_extra_args', CALENDAR_ID: 'calendar_id',
  EVENT_MINUTES: 'event_minutes', LOG_DIR: 'log_dir'
};

// config.json 만들기·채우기. 이미 있는 값은 건드리지 않고, 빈 칸만 채움
function setup(configFile, relayDir) {
  const report = [];
  const example = readJsonBom(path.join(ROOT, 'config.example.json')) || {};
  delete example._설명;
  const cfg = Object.assign({}, example, readJsonBom(configFile) || {});
  delete cfg._설명;

  // 1) 다른 세션 Python 서버의 설정 가져오기
  relayDir = relayDir || path.join(ROOT, '..', 'pebble-relay');
  const old = readJsonBom(path.join(relayDir, 'config.json'));
  if (old) {
    const got = [];
    for (const [from, to] of Object.entries(KEY_MAP)) {
      let v = old[from];
      if (blank(v) || !blank(cfg[to]) && to !== 'soniox_terms') continue;
      if (to === 'log_dir') v = String(v).replace(/^~(?=[\\/])/, home()).replace(/\//g, path.sep);
      if (to === 'soniox_terms') v = [...new Set([...(cfg.soniox_terms || []), ...v])];   // 둘 다 합침
      cfg[to] = v;
      got.push(to);
    }
    report.push(`기존 Python 서버 설정에서 가져옴: ${got.length ? got.join(', ') : '(가져올 값 없음)'}`);
    // 구글 앱 파일과 로그인 정보도 가져오기
    const gc = path.join(relayDir, 'google_client.json');
    if (fs.existsSync(gc) && !fs.existsSync(path.join(ROOT, 'google_client.json'))) {
      fs.copyFileSync(gc, path.join(ROOT, 'google_client.json'));
      report.push('google_client.json 복사함');
    }
    const oldTok = readJsonBom(path.join(relayDir, 'data', 'google_token.json'));
    const newTokFile = path.join(DATA_DIR, 'google-token.json');
    if (oldTok && oldTok.refresh_token && !fs.existsSync(newTokFile)) {
      writeJson(newTokFile, { refresh_token: oldTok.refresh_token });
      report.push('구글 캘린더 로그인 정보 가져옴');
    }
  } else {
    report.push('기존 Python 서버 설정 없음 (건너뜀)');
  }

  // 2) 비밀번호가 없으면 새로 만듦 (폰 앱 파일에 같이 들어감)
  if (blank(cfg.token) || String(cfg.token).length < 12) {
    cfg.token = crypto.randomBytes(24).toString('base64url');
    report.push('PC 비밀번호(token) 새로 만듦');
  }

  // 3) 대화 기록 폴더: 구글 드라이브 안 "Pebble AI 기록"
  if (blank(cfg.log_dir)) {
    const drive = findDrive();
    cfg.log_dir = drive ? path.join(drive, 'Pebble AI 기록') : path.join(DATA_DIR, 'logs');
    report.push(drive ? `대화 기록 폴더: ${cfg.log_dir}` : `구글 드라이브 폴더를 못 찾아 기록은 ${cfg.log_dir}에 저장`);
  }

  // 4) agy 예비 실행용 Python
  if (!cfg.agy_bridge_python) {
    const py = findBridgePython();
    if (py) { cfg.agy_bridge_python = py; report.push('agy 예비 실행(agy-headless-bridge) Python 찾음'); }
  }

  writeJson(configFile, cfg);

  // 5) 무엇이 채워졌는지 (값은 보여 주지 않음)
  const has = k => (blank(cfg[k]) ? '없음' : '있음');
  const gcl = readJsonBom(path.join(ROOT, 'google_client.json'));
  report.push(`키 상태 → Soniox(음성인식): ${has('soniox_api_key')}, 제미나이: ${has('gemini_api_key')}, ` +
    `네이버 검색: ${blank(cfg.naver_client_id) || blank(cfg.naver_client_secret) ? '없음' : '있음'}, ` +
    `구글 지도(외국): ${has('google_maps_api_key')}, 구글 캘린더 앱 정보: ${(gcl || !blank(cfg.google_client_id)) ? '있음' : '없음'}, ` +
    `폰 접속 주소: ${blank(cfg.public_url) ? '없음' : cfg.public_url}`);
  return { cfg, report };
}

function setUrl(configFile, url) {
  const cfg = readJsonBom(configFile) || {};
  url = String(url || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[A-Za-z0-9.-]+$/.test(url)) throw new Error('주소 형식이 이상합니다: ' + url);
  cfg.public_url = url;
  writeJson(configFile, cfg);
  return url;
}

// ---------------------------------------------------------------------
// .pbw(zip 파일) 고치기: 외부 프로그램 없이 직접 읽고 씀
// ---------------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// zip 안의 파일 목록과 내용 꺼내기
function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('zip 파일이 아닙니다');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('zip 목록이 깨졌습니다');
    const method = buf.readUInt16LE(p + 10);
    const time = buf.readUInt16LE(p + 12), date = buf.readUInt16LE(p + 14);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    const lnlen = buf.readUInt16LE(local + 26), lxlen = buf.readUInt16LE(local + 28);
    const raw = buf.subarray(local + 30 + lnlen + lxlen, local + 30 + lnlen + lxlen + csize);
    const data = method === 0 ? Buffer.from(raw) : method === 8 ? zlib.inflateRawSync(raw) : null;
    if (!data) throw new Error('지원하지 않는 압축 방식: ' + name);
    entries.push({ name, time, date, data });
    p += 46 + nlen + xlen + clen;
  }
  return entries;
}

// 파일 목록으로 zip 만들기
function writeZip(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const comp = zlib.deflateRawSync(e.data, { level: 9 });
    const crc = crc32(e.data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(e.time, 10); lh.writeUInt16LE(e.date, 12); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(e.data.length, 22); lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(8, 10); ch.writeUInt16LE(e.time, 12); ch.writeUInt16LE(e.date, 14); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(e.data.length, 24); ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    locals.push(lh, name, comp);
    centrals.push(ch, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

// 공용 .pbw 안의 자리 표시(YOUR-PC..., CHANGE-ME)를 내 PC 주소·비밀번호로 바꿈
function personalize(pbw, publicUrl, token) {
  const host = new URL(publicUrl).host;
  const entries = readZip(pbw);
  let replaced = 0;
  for (const e of entries) {
    if (!/\.(js|json|map)$/.test(e.name) || e.name.endsWith('manifest.json')) continue;
    const before = e.data.toString('utf8');
    let after = before.split('https://' + PLACEHOLDER_HOST).join(publicUrl).split(PLACEHOLDER_HOST).join(host);
    after = after.replace(new RegExp(`TOKEN(\\\\?["']?)\\s*:\\s*(\\\\?)'${PLACEHOLDER_TOKEN}(\\\\?)'`, 'g'),
      (m, q, b1, b2) => `TOKEN${q}: ${b1}'${token}${b2}'`);
    if (after !== before) { e.data = Buffer.from(after, 'utf8'); replaced++; }
  }
  const js = entries.find(e => e.name === 'pebble-js-app.js');
  const app = entries.find(e => e.name === 'appinfo.json');
  if (!js || !app) throw new Error('시계 앱 파일 구성이 예상과 다릅니다');
  const jsText = js.data.toString('utf8'), appText = app.data.toString('utf8');
  if (jsText.includes(PLACEHOLDER_HOST) || !jsText.includes(token) || !appText.includes(host)) {
    throw new Error('주소·비밀번호를 앱 파일에 넣지 못했습니다 (앱 파일 형식이 바뀐 듯)');
  }
  return writeZip(entries);
}

const APPS = [
  { name: 'pebble-ai', url: 'https://raw.githubusercontent.com/notaejung-dev/pebble-ai/ci-shots/pebble-ai.pbw' },
  { name: 'pebble-todo', url: 'https://raw.githubusercontent.com/notaejung-dev/pebble-todo/ci-shots/pebble-todo.pbw' }
];

// 두 시계 앱을 내 PC용으로 만들어 "앱파일" 폴더(와 구글 드라이브)에 저장
async function makePbw(cfg) {
  if (!cfg.public_url) throw new Error('폰 접속 주소(public_url)가 없습니다. Tailscale 연결 뒤 설치.bat을 다시 실행해 주세요.');
  if (blank(cfg.token)) throw new Error('config.json에 token이 없습니다');
  const outDir = cfg.pbw_out || path.join(ROOT, '앱파일');   // pbw_out은 점검(테스트)용
  fs.mkdirSync(outDir, { recursive: true });
  const drive = cfg.log_dir ? path.dirname(cfg.log_dir) : null;
  const driveOut = drive && /내 드라이브|My Drive/.test(path.basename(drive)) ? path.join(drive, 'Pebble 앱 설치파일') : null;
  const made = [];
  for (const a of APPS) {
    const url = cfg.pbw_base ? `${cfg.pbw_base}/${a.name}.pbw` : a.url;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${a.name}.pbw 받기 실패: HTTP ${res.status}`);
    const out = personalize(Buffer.from(await res.arrayBuffer()), cfg.public_url, cfg.token);
    const file = path.join(outDir, a.name + '.pbw');
    fs.writeFileSync(file, out);
    made.push(file);
    if (driveOut) {
      fs.mkdirSync(driveOut, { recursive: true });
      fs.writeFileSync(path.join(driveOut, a.name + '.pbw'), out);
    }
  }
  log(`시계 앱 파일 만듦: ${made.join(', ')}${driveOut ? ' (구글 드라이브에도 복사: ' + driveOut + ')' : ''}`);
  return { made, driveOut };
}

module.exports = { setup, setUrl, makePbw, personalize, readZip, writeZip, crc32 };
