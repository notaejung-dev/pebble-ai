// 대화 기록 파일: 날짜·AI별 마크다운 파일에 질문·답·시각·모델·위치를 쌓는다 (구글 드라이브 폴더)
'use strict';
const fs = require('fs');
const path = require('path');
const { kst, log } = require('./util');

const AI_NAMES = { claude: '클로드', gemini: '제미나이' };
const MODEL_NAMES = {
  'sonnet-5.5': 'Sonnet 5.5', 'opus-5.5': 'Opus 5.5',
  'gemini-3.5-flash': '3.5 Flash', 'gemini-4-hydrogen': '4 Hydrogen'
};

function writeEntry(cfg, e) {
  const dir = cfg.log_dir || path.join(__dirname, '..', 'data', 'logs');
  try {
    fs.mkdirSync(dir, { recursive: true });
    const t = kst(e.askedAt || undefined);
    const file = path.join(dir, `${t.date} ${AI_NAMES[e.ai] || e.ai}.md`);
    let text = '';
    if (!fs.existsSync(file)) text += `# ${t.date}(${t.weekday}) ${AI_NAMES[e.ai] || e.ai} 시계 대화\n\n`;
    text += `## ${t.sec} · ${MODEL_NAMES[e.model] || e.model}${e.continued ? ' · 이어서' : ''}\n\n`;
    if (e.location && typeof e.location.lat === 'number') {
      const how = e.location.approx ? '대략 위치' : 'GPS';
      text += `- 위치: ${e.location.lat.toFixed(6)}, ${e.location.lon.toFixed(6)} (${how}, 오차 약 ${e.location.acc || '?'}m)` +
              (e.address ? ` · ${e.address}` : '') + '\n';
    } else {
      text += '- 위치: 없음\n';
    }
    text += `- 질문 방식: ${e.voice ? '음성(Soniox)' : '받아쓰기 글자'}\n\n`;
    text += `**Q.** ${e.question}\n\n**A.** ${e.answer}\n\n---\n\n`;
    fs.appendFileSync(file, text, 'utf8');
  } catch (err) {
    log('대화 기록 저장 실패(무시):', err.message);
  }
}

module.exports = { writeEntry };
