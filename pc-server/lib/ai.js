// AI 호출: 클로드(claude -p), 제미나이 3.5 Flash(API), 제미나이 4 Hydrogen(agy -p)
// 각 함수는 { answer, session } 을 돌려준다. session은 다음 "이어서 말하기" 때 다시 받는 대화 번호.
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { DATA_DIR, readJson, writeJson, safeId, newId, httpJson, findExe, UserError, log } = require('./util');
const { SYSTEM_PROMPT } = require('./context');

const AI_TIMEOUT_MS = 170000;   // 폰은 3분까지 기다리므로 그보다 조금 짧게

// 프로그램 실행 도우미: 표준 입력으로 글을 넣고, 표준 출력 전체를 돌려줌
function runProgram(cmd, args, input, cwd, env) {
  return new Promise((resolve, reject) => {
    cmd = findExe(cmd);   // PATH에 없어도 흔한 설치 폴더에서 찾아봄
    // 윈도우에서 npm으로 설치된 .cmd 파일은 셸을 거쳐야 실행됨
    const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd);
    // 셸을 거칠 때는 질문 글이 명령으로 해석되지 않게 위험한 기호를 빼고 따옴표로 감쌈
    // (셸을 쓸 때는 명령 한 줄로 만들어 넘김: 경로에 빈칸이 있어도 되게 따옴표로 감쌈)
    const child = useShell
      ? spawn(['"' + cmd + '"'].concat(args.map(a => '"' + String(a).replace(/["&|<>^%!\r\n]/g, ' ') + '"')).join(' '),
              { cwd, shell: true, windowsHide: true, env: env ? { ...process.env, ...env } : process.env })
      : spawn(cmd, args, { cwd, windowsHide: true,
                                     env: env ? { ...process.env, ...env } : process.env });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill(); reject(new UserError('AI 응답이 너무 늦습니다')); }, AI_TIMEOUT_MS);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => { clearTimeout(timer); reject(new UserError(`PC에서 ${path.basename(cmd)} 실행 실패: ${e.code || e.message}`)); });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
    if (input != null) child.stdin.end(input, 'utf8'); else child.stdin.end();
  });
}

// ---------------------------------------------------------------------
// 클로드: Pro 구독으로 로그인된 Claude Code를 -p(한 번 묻고 끝) 모드로 실행
// ---------------------------------------------------------------------
const CLAUDE_MODELS = { 'sonnet-5.5': 'sonnet', 'opus-5.5': 'opus' };
const CLAUDE_DIR = path.join(DATA_DIR, 'claude-work');      // 빈 작업 폴더 (다른 설정이 섞이지 않게)
const PROMPT_FILE = path.join(DATA_DIR, 'system-prompt.txt');

async function askClaude(cfg, model, prompt, session) {
  fs.mkdirSync(CLAUDE_DIR, { recursive: true });
  fs.writeFileSync(PROMPT_FILE, SYSTEM_PROMPT, 'utf8');
  const args = ['-p', '--model', CLAUDE_MODELS[model] || 'sonnet', '--output-format', 'json',
    '--append-system-prompt-file', PROMPT_FILE,
    '--allowedTools', 'WebSearch,WebFetch',     // 웹 검색만 허용
    '--permission-mode', 'dontAsk'];            // 그 밖의 도구(파일 수정·명령 실행)는 모두 거절
  if (session && safeId(session.replace(/-/g, ''))) args.push('--resume', session);
  const r = await runProgram(cfg.claude_cmd || 'claude', args, prompt, CLAUDE_DIR);
  let data = null;
  try { data = JSON.parse(r.out.trim().split('\n').pop()); } catch (e) {}
  if (!data || data.is_error || !data.result) {
    const why = (data && data.result) || r.err.trim().split('\n').pop() || `종료 코드 ${r.code}`;
    // 이어갈 대화를 못 찾으면 새 대화로 한 번 더
    if (session && /session|resume|not found/i.test(why)) return askClaude(cfg, model, prompt, null);
    throw new UserError('클로드 오류: ' + why.slice(0, 80));
  }
  return { answer: data.result.trim(), session: data.session_id || null };
}

// ---------------------------------------------------------------------
// 제미나이 3.5 Flash: API로 호출. 대화 내용은 PC에 저장해서 이어서 말하기에 씀
// ---------------------------------------------------------------------
const GEMINI_DIR = path.join(DATA_DIR, 'gemini-sessions');

async function askGeminiFlash(cfg, prompt, session) {
  if (!cfg.gemini_api_key) throw new UserError('PC에 제미나이 키가 설정되지 않았습니다');
  const sid = session && safeId(session) ? session : newId();
  const file = path.join(GEMINI_DIR, sid + '.json');
  const history = readJson(file, { contents: [] }).contents;
  const contents = history.concat([{ role: 'user', parts: [{ text: prompt }] }]);
  const url = (cfg.gemini_base || 'https://generativelanguage.googleapis.com') +
    `/v1beta/models/${cfg.gemini_model || 'gemini-3.5-flash'}:generateContent`;
  const data = await httpJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.gemini_api_key },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents,
      tools: [{ google_search: {} }]          // 구글 검색으로 최신 정보 확인
    })
  }, AI_TIMEOUT_MS).catch(e => { throw new UserError('제미나이 오류: ' + e.message.slice(0, 80)); });
  const cand = data && data.candidates && data.candidates[0];
  const parts = (cand && cand.content && cand.content.parts) || [];
  const answer = parts.filter(p => p.text && !p.thought).map(p => p.text).join('').trim();
  if (!answer) throw new UserError('제미나이가 답을 주지 않았습니다');
  // 받은 내용을 그대로 저장 (다음 요청에 함께 보내야 맥락이 이어짐). 최근 20번 주고받은 것만 유지
  const saved = contents.concat([cand.content]).slice(-40);
  writeJson(file, { contents: saved });
  return { answer, session: sid };
}

// ---------------------------------------------------------------------
// 제미나이 4 Hydrogen: AI Plus 구독으로 로그인된 Antigravity CLI(agy -p)로 호출
// 이어서 말하기는 PC에 저장한 최근 대화를 질문 앞에 붙여서 처리
// ---------------------------------------------------------------------
const HYDRO_DIR = path.join(DATA_DIR, 'hydrogen-sessions');

async function askHydrogen(cfg, prompt, session) {
  const sid = session && safeId(session) ? session : newId();
  const file = path.join(HYDRO_DIR, sid + '.json');
  const turns = readJson(file, { turns: [] }).turns;
  let full = SYSTEM_PROMPT + '\n\n';
  if (turns.length) {
    full += '[이전 대화]\n' + turns.map(t => `사용자: ${t.q.split('[질문]\n').pop()}\n비서: ${t.a.slice(0, 800)}`).join('\n\n') + '\n\n';
  }
  full += prompt;
  const extra = Array.isArray(cfg.agy_extra_args) ? cfg.agy_extra_args : [];   // 모델 지정 인자가 필요하면 설정에서
  const r = await runProgram(cfg.agy_cmd || 'agy', extra.concat(['-p', full]), null, DATA_DIR);
  let answer = r.out.trim();
  // agy는 화면 없이 실행하면 출력이 비는 경우가 있다고 해서, 비면 agy-headless-bridge(가상 터미널)로 한 번 더
  if (!answer && cfg.agy_bridge_python) answer = await agyBridge(cfg, full);
  if (!answer) {
    const why = r.err.trim().split('\n').pop() || `종료 코드 ${r.code}`;
    throw new UserError('Hydrogen 오류: ' + why.slice(0, 80));
  }
  writeJson(file, { turns: turns.concat([{ q: prompt, a: answer }]).slice(-6) });
  return { answer, session: sid };
}

// agy-headless-bridge(파이썬 패키지)로 agy 실행. PC의 Python에 이미 설치돼 있음 (확인 안 된 방법이라 예비용)
const BRIDGE_PY = [
  'import sys',
  'from agy_headless_bridge import run',
  'r = run(sys.stdin.read())',
  'sys.stdout.write(r if isinstance(r, str) else str(r))'
].join('\n');
async function agyBridge(cfg, prompt) {
  try {
    const r = await runProgram(cfg.agy_bridge_python, ['-c', BRIDGE_PY], prompt, DATA_DIR,
                               { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' });
    if (!r.out.trim()) log('agy-headless-bridge도 빈 답:', r.err.trim().split('\n').pop());
    return r.out.trim();
  } catch (e) {
    log('agy-headless-bridge 실행 실패:', e.message);
    return '';
  }
}

// 모델 이름에 따라 알맞은 AI 호출
async function ask(cfg, ai, model, prompt, session) {
  log(`AI 호출: ${ai}/${model}${session ? ' (이어서)' : ''}`);
  if (ai === 'claude') return askClaude(cfg, model, prompt, session);
  if (ai === 'gemini' && model === 'gemini-4-hydrogen') return askHydrogen(cfg, prompt, session);
  if (ai === 'gemini') return askGeminiFlash(cfg, prompt, session);
  throw new UserError('지원하지 않는 AI: ' + ai);
}

module.exports = { ask, runProgram, CLAUDE_MODELS };
