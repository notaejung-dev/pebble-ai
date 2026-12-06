// AI 호출: 클로드(claude -p), 제미나이 3.5 Flash·4 Hydrogen(둘 다 Gemini API, 같은 키)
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
// 제미나이 3.5 Flash·4 Hydrogen: API로 호출. 대화 내용은 PC에 저장해서 이어서 말하기에 씀
// ---------------------------------------------------------------------
const GEMINI_DIR = path.join(DATA_DIR, 'gemini-sessions');

async function askGemini(cfg, apiModel, prompt, session) {
  if (!cfg.gemini_api_key) throw new UserError('PC에 제미나이 키가 설정되지 않았습니다');
  const sid = session && safeId(session) ? session : newId();
  const file = path.join(GEMINI_DIR, sid + '.json');
  const history = readJson(file, { contents: [] }).contents;
  const contents = history.concat([{ role: 'user', parts: [{ text: prompt }] }]);
  const url = (cfg.gemini_base || 'https://generativelanguage.googleapis.com') +
    `/v1beta/models/${apiModel}:generateContent`;
  const data = await httpJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.gemini_api_key },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents,
      tools: [{ google_search: {} }]          // 구글 검색으로 최신 정보 확인
    })
  }, AI_TIMEOUT_MS).catch(e => { throw new UserError(geminiError(e, apiModel)); });
  const cand = data && data.candidates && data.candidates[0];
  const parts = (cand && cand.content && cand.content.parts) || [];
  const answer = parts.filter(p => p.text && !p.thought).map(p => p.text).join('').trim();
  if (!answer) throw new UserError('제미나이가 답을 주지 않았습니다');
  // 받은 내용을 그대로 저장 (다음 요청에 함께 보내야 맥락이 이어짐). 최근 20번 주고받은 것만 유지
  const saved = contents.concat([cand.content]).slice(-40);
  writeJson(file, { contents: saved });
  return { answer, session: sid };
}

// 제미나이 오류를 시계에 보여 줄 짧은 한국어로
function geminiError(e, apiModel) {
  if (e.name === 'AbortError') return '제미나이 응답이 너무 늦습니다';
  if (e.status === 429) return '제미나이 사용 한도 초과\n(AI Studio에서 결제·한도 확인)';
  if (e.status === 404) return `이 키로는 ${apiModel} 모델을 쓸 수 없습니다`;
  if (e.status === 400 && /API key/i.test(e.message)) return '제미나이 키가 올바르지 않습니다';
  return '제미나이 오류: ' + String(e.message).slice(0, 80);
}

async function ask(cfg, ai, model, prompt, session) {
  log(`AI 호출: ${ai}/${model}${session ? ' (이어서)' : ''}`);
  if (ai === 'claude') return askClaude(cfg, model, prompt, session);
  // 제미나이 두 모델 모두 Memory & Trans와 같은 API 키로 직접 호출 (안티그래비티 안 씀)
  if (ai === 'gemini' && model === 'gemini-4-hydrogen') return askGemini(cfg, cfg.hydrogen_model || 'gemini-4-hydrogen', prompt, session);
  if (ai === 'gemini') return askGemini(cfg, cfg.gemini_model || 'gemini-3.5-flash', prompt, session);
  throw new UserError('지원하지 않는 AI: ' + ai);
}

module.exports = { ask, runProgram, CLAUDE_MODELS };
