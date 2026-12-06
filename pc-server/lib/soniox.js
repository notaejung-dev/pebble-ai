// Soniox 음성 인식: WAV 파일을 올리고 → 글자로 바꾸고 → 결과를 받은 뒤 서버에서 지운다
'use strict';
const { httpJson, UserError, log } = require('./util');

function base(cfg) { return cfg.soniox_base || 'https://api.soniox.com'; }

async function transcribe(cfg, wavBuffer) {
  if (!cfg.soniox_api_key) throw new UserError('PC에 Soniox 키가 설정되지 않았습니다');
  const auth = { Authorization: 'Bearer ' + cfg.soniox_api_key };

  // 1. 파일 올리기
  const form = new FormData();
  form.append('file', new Blob([wavBuffer], { type: 'audio/wav' }), 'watch.wav');
  const file = await httpJson(base(cfg) + '/v1/files', { method: 'POST', headers: auth, body: form });

  let trId = null;
  try {
    // 2. 글자 변환 요청 (한국어·영어, 자주 쓰는 단어장)
    const body = { model: cfg.soniox_model || 'stt-async-v6', file_id: file.id, language_hints: ['ko', 'en'] };
    if (Array.isArray(cfg.soniox_terms) && cfg.soniox_terms.length) body.context = { terms: cfg.soniox_terms };
    const tr = await httpJson(base(cfg) + '/v1/transcriptions', {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    trId = tr.id;

    // 3. 끝날 때까지 기다리기 (0.7초마다 확인, 최대 60초)
    const until = Date.now() + 60000;
    for (;;) {
      const st = await httpJson(base(cfg) + '/v1/transcriptions/' + trId, { headers: auth });
      if (st.status === 'completed') break;
      if (st.status === 'error') throw new UserError('음성 인식 실패: ' + (st.error_message || '알 수 없는 오류'));
      if (Date.now() > until) throw new UserError('음성 인식이 너무 오래 걸립니다');
      await new Promise(r => setTimeout(r, 700));
    }

    // 4. 결과 글자 받기
    const out = await httpJson(base(cfg) + '/v1/transcriptions/' + trId + '/transcript', { headers: auth });
    let text = (out && out.text) || '';
    if (!text && out && Array.isArray(out.tokens)) text = out.tokens.map(t => t.text).join('');
    text = text.trim();
    if (!text) {
      // 원인 확인용: Soniox가 돌려준 내용의 형태만 기록 (글자 내용은 없음)
      log('Soniox 결과가 비어 있음. 받은 항목:', JSON.stringify(Object.keys(out || {})),
          'tokens 수:', Array.isArray(out && out.tokens) ? out.tokens.length : '없음');
      throw new UserError('말을 알아듣지 못했습니다');
    }
    return text;
  } finally {
    // 5. Soniox 서버에 남은 녹음·결과 지우기 (실패해도 무시)
    const del = (url) => fetch(url, { method: 'DELETE', headers: auth }).catch(() => {});
    if (trId) await del(base(cfg) + '/v1/transcriptions/' + trId);
    await del(base(cfg) + '/v1/files/' + file.id);
    log('Soniox 정리 완료');
  }
}

module.exports = { transcribe };
