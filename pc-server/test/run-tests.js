// 서버 점검: 가짜 Soniox·제미나이·구글 캘린더·주소 서비스와 가짜 claude 프로그램을 띄워 놓고
// 실제 서버를 실행해 시계 앱이 보내는 요청을 그대로 보내 본다. (실행: node test/run-tests.js)
'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-srv-'));
const calls = [];            // 가짜 서비스가 받은 요청 기록
const events = {};           // 가짜 캘린더의 일정

// ---- 가짜 외부 서비스 (한 서버가 경로로 구분) ----
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', d => { body += d; });
  req.on('end', () => {
    const u = req.url;
    calls.push({ m: req.method, u, h: req.headers, body: body.slice(0, 20000) });
    const json = (o, s = 200) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    // Soniox
    if (u === '/v1/files' && req.method === 'POST') return json({ id: 'file1' }, 201);
    if (u === '/v1/transcriptions' && req.method === 'POST') return json({ id: 'tr1', status: 'queued' }, 201);
    if (u === '/v1/transcriptions/tr1' && req.method === 'GET') return json({ id: 'tr1', status: 'completed' });
    if (u === '/v1/transcriptions/tr1/transcript') return json({ id: 'tr1', text: '내일 오후 2시에 금오공대 산학관 503호 방문' });
    if (req.method === 'DELETE' && u.startsWith('/v1/')) return json({}, 204);
    // 제미나이
    if (u.includes(':generateContent')) {
      const b = JSON.parse(body);
      const first = b.contents[0].parts[0].text;
      if (first.includes('장소판단질문: ')) {          // 장소 검색이 필요한 질문인지 판단
        const q = first.split('장소판단질문: ')[1];
        const out = /맛집/.test(q) ? { search: true, query: '맛집' } : { search: false, query: '' };
        return json({ candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(out) }] } }] });
      }
      // 생각 줄이기 설정을 거부하는 모델 흉내 → 서버가 설정 없이 다시 보내야 함
      if (b.generationConfig && b.generationConfig.thinkingConfig && first.includes('생각거부'))
        return json({ error: { message: 'Invalid JSON payload received. Unknown name "thinkingLevel"' } }, 400);
      if (b.generationConfig && b.generationConfig.responseMimeType === 'application/json') {
        const said = b.contents[0].parts[0].text.split('말한 내용: ')[1] || '';
        const out = /우유/.test(said) ? { title: '우유 사기', date: null, time: null, location: null, duration_minutes: null }
          : /모레/.test(said) ? { title: '부모님 댁 방문', date: '2026-12-08', time: null, location: null, duration_minutes: null }
          : { title: '금오공대 산학관 503호 방문', date: '2026-12-07', time: '14:00', location: '금오공대 산학관 503호', duration_minutes: null };
        return json({ candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(out) }] } }] });
      }
      if (first.includes('한도초과')) return json({ error: { message: 'You exceeded your current quota, please check your plan and billing details.' } }, 429);
      const turns = b.contents.length;
      return json({ candidates: [{ content: { role: 'model', parts: [{ text: `제미나이 답 (대화 ${turns}번째 메시지)` }] } }] });
    }
    // 구글 OAuth·캘린더
    if (u === '/oauth/token') return json({ access_token: 'acc1', expires_in: 3600 });
    if (u.startsWith('/cal/calendars/primary/events')) {
      const id = decodeURIComponent(u.split('/events/')[1] || '');
      if (req.method === 'POST') { const e = JSON.parse(body); e.id = 'ev' + (Object.keys(events).length + 1); events[e.id] = e; return json(e); }
      if (req.method === 'PATCH') { if (!events[id]) return json({ error: { message: 'Not Found' } }, 404); Object.assign(events[id], JSON.parse(body)); return json(events[id]); }
      if (req.method === 'DELETE') { if (!events[id]) return json({ error: { message: 'Gone' } }, 410); delete events[id]; res.writeHead(204); return res.end(); }
    }
    // 주소 찾기
    if (u.startsWith('/reverse')) return json({ display_name: '송정동, 구미시, 경상북도, 39153, 대한민국',
                                                 address: { city: '구미시', quarter: '송정동' } });
    // 네이버 지역 검색 (가까운 곳이 뒤에 오게 줌 → 서버가 거리순으로 정렬해야 함)
    if (u.startsWith('/v1/search/local.json')) return json({ items: [
      { title: '<b>먼</b>국밥', category: '한식', roadAddress: '구미시 먼길 1', telephone: '054-000-0001', mapx: '1283546000', mapy: '361295000' },
      { title: '<b>가까운</b>식당', category: '한식', roadAddress: '구미시 송정대로 2', telephone: '', mapx: '1283450000', mapy: '361198000' }] });
    // 구글 Places (외국)
    if (u === '/v1/places:searchText') return json({ places: [
      { displayName: { text: 'Joe Pizza' }, primaryTypeDisplayName: { text: '피자' }, formattedAddress: 'New York', rating: 4.5,
        location: { latitude: 40.7306, longitude: -73.9896 } }] });
    // 공용 시계 앱 파일
    if (u.startsWith('/pbw/')) { res.writeHead(200); return res.end(PBW); }
    json({ error: 'unknown ' + u }, 404);
  });
});

// ---- 가짜 claude 프로그램 ----
const fakeClaude = path.join(TMP, 'fake-claude.js');
fs.writeFileSync(fakeClaude, `
let input=''; process.stdin.on('data',d=>input+=d); process.stdin.on('end',()=>{
  const a=process.argv.slice(2); const model=a[a.indexOf('--model')+1]; const r=a.indexOf('--resume');
  require('fs').appendFileSync(${JSON.stringify(path.join(TMP, 'claude-args.log'))}, JSON.stringify({a, input})+'\\n');
  const sid = r>=0 ? a[r+1] : 'sess-'+model+'-1';
  console.log(JSON.stringify({type:'result', is_error:false, result:'클로드('+model+') 답: '+input.split('[질문]\\n')[1], session_id:sid}));
});`);
// 운영체제에 맞는 실행 파일 만들기
function wrapper(name, js) {
  if (process.platform === 'win32') { const f = path.join(TMP, name + '.cmd'); fs.writeFileSync(f, `@node "${js}" %*`); return f; }
  const f = path.join(TMP, name); fs.writeFileSync(f, `#!/bin/sh\nexec node "${js}" "$@"\n`); fs.chmodSync(f, 0o755); return f;
}

const PORT = 18787, FAKE = 18788;
const LOGDIR = path.join(TMP, 'logs');
const cfg = {
  port: PORT, token: 'test-token-123456', soniox_api_key: 'k', soniox_base: `http://127.0.0.1:${FAKE}`,
  gemini_api_key: 'g', gemini_base: `http://127.0.0.1:${FAKE}`, claude_cmd: wrapper('claude', fakeClaude),
  log_dir: LOGDIR, geocode_base: `http://127.0.0.1:${FAKE}`, google_client_id: 'c', google_client_secret: 's',
  google_oauth_base: `http://127.0.0.1:${FAKE}/oauth`, calendar_base: `http://127.0.0.1:${FAKE}/cal`, calendar_id: 'primary'
};
cfg.naver_client_id = 'nid'; cfg.naver_client_secret = 'nsec'; cfg.naver_base = `http://127.0.0.1:${FAKE}`;
cfg.google_maps_api_key = 'gmk'; cfg.places_base = `http://127.0.0.1:${FAKE}`;
fs.writeFileSync(path.join(TMP, 'config.json'), JSON.stringify(cfg));

// 공용 시계 앱 파일 흉내 (실제 .pbw와 같은 자리 표시 글자)
const tools = require('../lib/tools');
const BIN = require('crypto').randomBytes(5000);
const PBW = tools.writeZip([
  { name: 'appinfo.json', time: 0, date: 0x5986, data: Buffer.from('{"capabilities":["location"],"usesPermissions":[{"name":"Internet","parameters":{"domains":["YOUR-PC.YOUR-TAILNET.ts.net"]}}]}') },
  { name: 'pebble-js-app.js', time: 0, date: 0x5986, data: Buffer.from("var C = {\n  SERVER_URL: 'https://YOUR-PC.YOUR-TAILNET.ts.net',\n  TOKEN: 'CHANGE-ME',\n};") },
  { name: 'emery/pebble-app.bin', time: 0, date: 0x5986, data: BIN }
]);

// 서버의 data 폴더를 임시로 비워 두고 시작 (원래 것은 옆으로 치움)
const DATA = path.join(ROOT, 'data');
const BACKUP = DATA + '.backup-test';
if (fs.existsSync(DATA)) fs.renameSync(DATA, BACKUP);
fs.mkdirSync(DATA, { recursive: true });
fs.writeFileSync(path.join(DATA, 'google-token.json'), JSON.stringify({ refresh_token: 'r1' }));

async function api(method, url, body, token = cfg.token) {
  const res = await fetch(`http://127.0.0.1:${PORT}${url}`, {
    method, headers: { 'Content-Type': 'application/json', 'X-Token': token }, body: body ? JSON.stringify(body) : undefined
  });
  return { status: res.status, data: await res.json() };
}

// 서버 명령 실행해서 화면 출력 받기 (setup, make-pbw 등)
function runNode(args, env) {
  return new Promise(resolve => {
    const p = spawn(process.execPath, [path.join(ROOT, 'server.js'), ...args], { env: { ...process.env, ...env } });
    let out = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { out += d; });
    p.on('close', () => resolve(out));
  });
}

function wav(seconds) {   // 가짜 녹음 (16kHz 16비트 무음 + 머리말)
  const n = 16000 * 2 * seconds;
  const b = Buffer.alloc(44 + n);
  b.write('RIFF', 0); b.write('WAVE', 8);
  return b.toString('base64');
}

let srv;
async function main() {
  await new Promise(r => fake.listen(FAKE, '127.0.0.1', r));
  srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env: { ...process.env, PEBBLE_SERVER_CONFIG: path.join(TMP, 'config.json') } });
  srv.stdout.on('data', d => process.env.VERBOSE && process.stdout.write('  [서버] ' + d));
  srv.stderr.on('data', d => process.stdout.write('  [서버 오류] ' + d));
  for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${PORT}/health`); break; } catch (e) { await new Promise(r => setTimeout(r, 100)); } }

  const results = [];
  async function t(name, fn) {
    try { await fn(); results.push(['통과', name]); } catch (e) { results.push(['실패', name + ' → ' + e.message]); }
  }
  const loc = { lat: 36.1195, lon: 128.3446, acc: 8, approx: false };

  await t('비밀번호가 틀리면 거절', async () => {
    const r = await api('POST', '/ask', { id: 'aaaa1111' }, 'wrong-token-00000');
    assert.strictEqual(r.status, 401);
  });
  await t('클로드 Sonnet 음성 질문 → Soniox 인식 → 답·대화번호', async () => {
    const r = await api('POST', '/ask', { id: 'ask00001', ai: 'claude', model: 'sonnet-5.5', audio_wav_b64: wav(3), session: null, location: loc, asked_at: '2026-12-06T10:52:00Z' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    assert.strictEqual(r.data.transcript, '내일 오후 2시에 금오공대 산학관 503호 방문');
    assert.ok(r.data.answer.startsWith('클로드(sonnet) 답'));
    assert.strictEqual(r.data.session, 'sess-sonnet-1');
    const up = calls.find(c => c.u === '/v1/transcriptions' && c.m === 'POST');
    assert.ok(/"language_hints":\["ko","en"\]/.test(up.body), 'Soniox 언어 설정');
    assert.ok(calls.some(c => c.m === 'DELETE' && c.u === '/v1/files/file1'), 'Soniox 녹음 삭제');
  });
  await t('클로드에 넘긴 내용: 시각·위치·주소·웹검색만 허용', async () => {
    const line = fs.readFileSync(path.join(TMP, 'claude-args.log'), 'utf8').trim().split('\n')[0];
    const { a, input } = JSON.parse(line);
    assert.ok(input.includes('2026-12-06(일) 19:52'), '한국 시간');
    assert.ok(input.includes('위도 36.11950') && input.includes('구미시'), '위치·주소');
    assert.ok(a.includes('--allowedTools') && a[a.indexOf('--allowedTools') + 1] === 'WebSearch,WebFetch');
    assert.ok(a.includes('dontAsk'));
  });
  await t('같은 요청 번호로 다시 오면 AI를 다시 부르지 않음', async () => {
    const before = fs.readFileSync(path.join(TMP, 'claude-args.log'), 'utf8').trim().split('\n').length;
    const r = await api('POST', '/ask', { id: 'ask00001', ai: 'claude', model: 'sonnet-5.5', audio_wav_b64: wav(3) });
    const after = fs.readFileSync(path.join(TMP, 'claude-args.log'), 'utf8').trim().split('\n').length;
    assert.strictEqual(r.data.session, 'sess-sonnet-1');
    assert.strictEqual(before, after);
  });
  await t('동시에 같은 번호 2번 → 한 번만 처리', async () => {
    const before = fs.readFileSync(path.join(TMP, 'claude-args.log'), 'utf8').trim().split('\n').length;
    const body = { id: 'ask00002', ai: 'claude', model: 'opus-5.5', text: '동시 질문' };
    const [a, b] = await Promise.all([api('POST', '/ask', body), api('POST', '/ask', body)]);
    const after = fs.readFileSync(path.join(TMP, 'claude-args.log'), 'utf8').trim().split('\n').length;
    assert.strictEqual(a.data.answer, b.data.answer);
    assert.strictEqual(after - before, 1);
    assert.ok(a.data.answer.startsWith('클로드(opus)'));
  });
  await t('클로드 이어서 말하기 → --resume 대화번호', async () => {
    await api('POST', '/ask', { id: 'ask00003', ai: 'claude', model: 'sonnet-5.5', text: '이어서', session: 'sess-sonnet-1' });
    const last = JSON.parse(fs.readFileSync(path.join(TMP, 'claude-args.log'), 'utf8').trim().split('\n').pop());
    assert.strictEqual(last.a[last.a.indexOf('--resume') + 1], 'sess-sonnet-1');
  });
  await t('제미나이 3.5 Flash: 구글 검색 켬, 이어서 말하면 이전 대화 포함', async () => {
    const r1 = await api('POST', '/ask', { id: 'ask00004', ai: 'gemini', model: 'gemini-3.5-flash', text: '첫 질문', location: null });
    const r2 = await api('POST', '/ask', { id: 'ask00005', ai: 'gemini', model: 'gemini-3.5-flash', text: '두 번째', session: r1.data.session });
    assert.ok(r1.data.answer.includes('1번째'), r1.data.answer);
    assert.ok(r2.data.answer.includes('3번째'), r2.data.answer);
    const req = calls.filter(c => c.u.includes('gemini-3.5-flash:generateContent')).pop();
    assert.ok(req.body.includes('google_search'));
  });
  await t('제미나이 4 Hydrogen: 같은 키로 Gemini API(gemini-4-hydrogen) 호출, 이어서 말하기', async () => {
    const r1 = await api('POST', '/ask', { id: 'ask00006', ai: 'gemini', model: 'gemini-4-hydrogen', text: '하이드로젠 질문' });
    const r2 = await api('POST', '/ask', { id: 'ask00007', ai: 'gemini', model: 'gemini-4-hydrogen', text: '이어서', session: r1.data.session });
    assert.ok(r1.data.answer.includes('1번째') && r2.data.answer.includes('3번째'), r2.data.answer);
    const req = calls.filter(c => c.u.includes(':generateContent') && c.body.includes('하이드로젠 질문')).pop();
    assert.ok(req.u.includes('/models/gemini-4-hydrogen:generateContent'), req.u);
    assert.ok(req.h['x-goog-api-key'] === 'g');
  });
  await t('제미나이 한도 초과(429) → 알아보기 쉬운 문구', async () => {
    const r = await api('POST', '/ask', { id: 'ask00011', ai: 'gemini', model: 'gemini-3.5-flash', text: '한도초과 시험' });
    assert.strictEqual(r.status, 422);
    assert.ok(r.data.error.startsWith('제미나이 사용 한도 초과'), r.data.error);
  });
  await t('대화 기록 파일: 날짜·AI별, 모델·좌표 포함', async () => {
    const files = fs.readdirSync(LOGDIR).sort();
    // 날짜를 정해 보낸 질문은 그 날짜 파일, 날짜 없이 보낸 질문은 오늘(KST) 파일에 들어감
    assert.ok(files.includes('2026-12-06 클로드.md') && files.some(f => /^\d{4}-\d{2}-\d{2} 제미나이\.md$/.test(f)), files.join(','));
    const txt = fs.readFileSync(path.join(LOGDIR, '2026-12-06 클로드.md'), 'utf8');
    assert.ok(txt.includes('Sonnet 5.5') && txt.includes('36.119500, 128.344600') && txt.includes('음성(Soniox)'));
  });
  await t('할 일 음성 추가 → 일정 분석 → 캘린더(시간 일정)', async () => {
    const r = await api('POST', '/todo/add', { id: 'todo0001', said_at: '2026-12-06T10:52:00Z', audio_wav_b64: wav(2) });
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    assert.strictEqual(r.data.item.date, '2026-12-07');
    assert.strictEqual(r.data.item.time, '14:00');
    assert.strictEqual(r.data.item.in_calendar, true);
    const ev = events.ev1;
    assert.strictEqual(ev.start.dateTime, '2026-12-07T14:00:00');
    assert.strictEqual(ev.end.dateTime, '2026-12-07T15:00:00');
    assert.strictEqual(ev.location, '금오공대 산학관 503호');
  });
  await t('같은 할 일 번호 다시 → 캘린더에 두 번 안 올림', async () => {
    await api('POST', '/todo/add', { id: 'todo0001', said_at: '2026-12-06T10:52:00Z', audio_wav_b64: wav(2) });
    assert.strictEqual(Object.keys(events).length, 1);
  });
  await t('날짜만 있는 할 일 → 종일 일정', async () => {
    const r = await api('POST', '/todo/add', { id: 'todo0002', said_at: '2026-12-06T10:52:00Z', text: '모레 부모님 댁 방문' });
    assert.strictEqual(r.data.item.time, null);
    const ev = events.ev2;
    assert.deepStrictEqual([ev.start.date, ev.end.date], ['2026-12-08', '2026-12-09']);
  });
  await t('날짜 없는 할 일 → 캘린더에 안 올림', async () => {
    const r = await api('POST', '/todo/add', { id: 'todo0003', said_at: '2026-12-06T10:52:00Z', text: '우유 사기' });
    assert.strictEqual(r.data.item.in_calendar, false);
    assert.strictEqual(Object.keys(events).length, 2);
  });
  await t('제미나이 짧은 판단: 생각 줄이기 설정을 보내고, 거부되면 설정 없이 다시', async () => {
    const quick = calls.filter(c => c.u.includes(':generateContent') && c.body.includes('responseMimeType'));
    assert.ok(quick.every(c => JSON.parse(c.body).generationConfig.thinkingConfig.thinkingLevel === 'low'), '첫 요청에 thinkingLevel low');
    const r = await api('POST', '/todo/add', { id: 'todo0009', said_at: '2026-12-06T10:52:00Z', text: '생각거부 우유 사기' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    assert.strictEqual(r.data.item.title, '우유 사기');
    await api('POST', '/todo/delete', { id: 'todo0009' });
  });
  await t('완료 → 캘린더 제목에 ✅, 완료 취소 → 뗌', async () => {
    let r = await api('POST', '/todo/done', { id: 'todo0001', done: true });
    assert.strictEqual(r.data.item.done, true);
    assert.strictEqual(events.ev1.summary, '✅ 금오공대 산학관 503호 방문');
    r = await api('POST', '/todo/done', { id: 'todo0001', done: false });
    assert.strictEqual(events.ev1.summary, '금오공대 산학관 503호 방문');
  });
  await t('목록', async () => {
    const r = await api('GET', '/todo/list');
    assert.strictEqual(r.data.items.length, 3);
    assert.ok(!('event_id' in r.data.items[0]), '내부 정보는 빼고 보냄');
  });
  await t('삭제 → 캘린더 일정도 삭제, 없는 번호도 성공', async () => {
    let r = await api('POST', '/todo/delete', { id: 'todo0001' });
    assert.strictEqual(r.data.ok, true);
    assert.ok(!events.ev1);
    r = await api('POST', '/todo/delete', { id: 'nothere1' });
    assert.strictEqual(r.data.ok, true);
    assert.strictEqual((await api('GET', '/todo/list')).data.items.length, 2);
  });
  await t('캘린더에서 이미 지운 일정 삭제해도 성공', async () => {
    delete events.ev2;
    const r = await api('POST', '/todo/delete', { id: 'todo0002' });
    assert.strictEqual(r.data.ok, true);
  });
  await t('한국에서 "근처 맛집" → 네이버 검색 결과(가까운 순, 거리)를 AI에 넘김', async () => {
    const r = await api('POST', '/ask', { id: 'ask00008', ai: 'claude', model: 'sonnet-5.5', text: '여기 근처 맛집 추천해줘', location: loc });
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    const last = JSON.parse(fs.readFileSync(path.join(TMP, 'claude-args.log'), 'utf8').trim().split('\n').pop());
    const block = last.input.split('[네이버 지역 검색 결과')[1] || '';
    assert.ok(block, '네이버 결과 없음: ' + last.input);
    assert.ok(block.indexOf('가까운식당') < block.indexOf('먼국밥'), '거리순 정렬');
    assert.ok(/가까운식당 \(한식\) 약 \d+m/.test(block), '거리 표시');
    const nq = calls.filter(c => c.u.startsWith('/v1/search/local.json')).map(c => decodeURIComponent(c.u.split('query=')[1].split('&')[0].replace(/\+/g, ' ')));
    assert.deepStrictEqual(nq, ['구미시 송정동 맛집', '구미시 맛집']);
  });
  await t('장소 질문이 아니면 지도 검색 안 함', async () => {
    const before = calls.filter(c => c.u.startsWith('/v1/search/local.json')).length;
    await api('POST', '/ask', { id: 'ask00009', ai: 'claude', model: 'sonnet-5.5', text: '오늘 날씨 어때', location: loc });
    const last = JSON.parse(fs.readFileSync(path.join(TMP, 'claude-args.log'), 'utf8').trim().split('\n').pop());
    assert.ok(!last.input.includes('검색 결과'));
    assert.strictEqual(calls.filter(c => c.u.startsWith('/v1/search/local.json')).length, before);
  });
  await t('외국에서 "근처 맛집" → 구글 지도 결과', async () => {
    await api('POST', '/ask', { id: 'ask00010', ai: 'claude', model: 'sonnet-5.5', text: '근처 맛집', location: { lat: 40.7308, lon: -73.9973, acc: 10 } });
    const last = JSON.parse(fs.readFileSync(path.join(TMP, 'claude-args.log'), 'utf8').trim().split('\n').pop());
    assert.ok(last.input.includes('[구글 지도 결과') && last.input.includes('Joe Pizza (피자)') && last.input.includes('평점 4.5'), last.input);
  });
  await t('설치: 기존 Python 서버 설정 가져오기 (키는 화면에 안 보임)', async () => {
    const relay = path.join(TMP, 'pebble-relay');
    fs.mkdirSync(relay);
    fs.writeFileSync(path.join(relay, 'config.json'), '\uFEFF' + JSON.stringify({ TOKEN: 'old-token-abcdefghijk', SONIOX_API_KEY: 'sx-secret-1',
      GEMINI_API_KEY: '', NAVER_CLIENT_ID: 'nv-id-1', NAVER_CLIENT_SECRET: 'nv-sec-1', SONIOX_TERMS: ['인동'], LOG_DIR: '~/내 드라이브/Pebble AI 기록' }));
    const conf = path.join(TMP, 'setup-config.json');
    const out = await runNode(['setup', relay], { PEBBLE_SERVER_CONFIG: conf });
    const c = JSON.parse(fs.readFileSync(conf, 'utf8'));
    assert.strictEqual(c.token, 'old-token-abcdefghijk');
    assert.strictEqual(c.soniox_api_key, 'sx-secret-1');
    assert.strictEqual(c.naver_client_secret, 'nv-sec-1');
    assert.strictEqual(c.gemini_api_key, '');
    assert.ok(c.soniox_terms.includes('인동') && c.soniox_terms.includes('경북사무기'));
    const home = process.env.USERPROFILE || process.env.HOME;
    assert.strictEqual(c.log_dir, path.join(home, '내 드라이브', 'Pebble AI 기록'));
    assert.ok(!/sx-secret|nv-sec|old-token/.test(out), '키가 화면에 나옴: ' + out);
    assert.ok(out.includes('Soniox(음성인식): 있음') && out.includes('제미나이: 없음'), out);
    // 다시 실행해도 이미 있는 값은 그대로
    fs.writeFileSync(conf, JSON.stringify({ ...c, token: 'mine-token-1234567' }));
    await runNode(['setup', relay], { PEBBLE_SERVER_CONFIG: conf });
    assert.strictEqual(JSON.parse(fs.readFileSync(conf, 'utf8')).token, 'mine-token-1234567');
  });
  await t('설치: 기존 설정이 없으면 비밀번호 새로 만듦', async () => {
    const conf = path.join(TMP, 'setup2.json');
    await runNode(['setup', path.join(TMP, 'none')], { PEBBLE_SERVER_CONFIG: conf });
    assert.ok(JSON.parse(fs.readFileSync(conf, 'utf8')).token.length >= 24);
  });
  await t('앱 파일 만들기: 주소·비밀번호 채움, 시계 프로그램은 그대로', async () => {
    const conf = path.join(TMP, 'pbw-config.json');
    const outDir = path.join(TMP, 'apps');
    fs.writeFileSync(conf, JSON.stringify({ token: 'tok-ABC_123-xyz', public_url: 'https://kboa-br.tail1234.ts.net',
      pbw_base: `http://127.0.0.1:${FAKE}/pbw`, pbw_out: outDir, log_dir: path.join(TMP, 'logs') }));
    let out = await runNode(['set-url', 'https://kboa-br.tail1234.ts.net/'], { PEBBLE_SERVER_CONFIG: conf });
    assert.ok(out.includes('https://kboa-br.tail1234.ts.net'), out);
    out = await runNode(['make-pbw'], { PEBBLE_SERVER_CONFIG: conf });
    for (const name of ['pebble-ai.pbw', 'pebble-todo.pbw']) {
      const entries = tools.readZip(fs.readFileSync(path.join(outDir, name)));
      const get = n => entries.find(e => e.name === n).data;
      assert.ok(get('pebble-js-app.js').toString().includes("SERVER_URL: 'https://kboa-br.tail1234.ts.net'"));
      assert.ok(get('pebble-js-app.js').toString().includes("TOKEN: 'tok-ABC_123-xyz'"));
      assert.ok(get('appinfo.json').toString().includes('"kboa-br.tail1234.ts.net"'));
      assert.ok(get('emery/pebble-app.bin').equals(BIN), '시계 프로그램이 바뀜');
    }
  });
  await t('앱 파일 만들기: 주소가 없으면 안내', async () => {
    const conf = path.join(TMP, 'pbw2.json');
    fs.writeFileSync(conf, JSON.stringify({ token: 'tok-ABC_123-xyz' }));
    const out = await runNode(['make-pbw'], { PEBBLE_SERVER_CONFIG: conf });
    assert.ok(out.includes('폰 접속 주소'), out);
  });
  await t('가상 시계 화면(/watch)은 비밀번호 없이 열리고, 기능은 비밀번호가 있어야 함', async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/watch`);
    const html = await res.text();
    assert.strictEqual(res.status, 200);
    assert.ok(html.includes('가상 시계') && !html.includes(cfg.token));
    assert.strictEqual((await api('GET', '/todo/list', null, 'wrong-token-00000')).status, 401);
  });
  await t('잘못된 요청 번호(경로 조작 시도) 거절', async () => {
    const r = await api('POST', '/ask', { id: '../../etc', ai: 'claude', text: 'x' });
    assert.strictEqual(r.status, 422);
  });

  results.forEach(([s, n]) => console.log(`${s === '통과' ? 'O' : 'X'} ${s}: ${n}`));
  const fail = results.filter(r => r[0] !== '통과').length;
  console.log(`\n${results.length}개 중 ${results.length - fail}개 통과`);
  return fail;
}

main().then(fail => cleanup(fail ? 1 : 0)).catch(e => { console.error(e); cleanup(1); });

function cleanup(code) {
  if (srv) srv.kill();
  fake.close();
  fs.rmSync(DATA, { recursive: true, force: true });
  if (fs.existsSync(BACKUP)) fs.renameSync(BACKUP, DATA);
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(code);
}
