// AI에게 함께 알려 줄 상황 정보: 시계용 답변 규칙, 현재 한국 시간, 위치(좌표 + 대략 주소)
'use strict';
const { kst, httpJson, log } = require('./util');

// 모든 AI에 공통으로 주는 답변 규칙
const SYSTEM_PROMPT = [
  '너는 손목시계(Pebble Time 2) 화면으로 답을 보여 주는 음성 비서다. 사용자는 태정님이다.',
  '한국어로 답한다. 화면이 작으므로 표, 목록 기호, 마크다운(#, *, |, ```)을 쓰지 말고 일반 문장으로 쓴다.',
  '핵심을 첫 문장에 말하고, 필요한 만큼만 덧붙인다. 길이 제한은 없다.',
  '질문은 음성 인식 결과라서 잘못 알아들은 단어가 있을 수 있으니 뜻을 헤아려 답한다.',
  '"여기", "근처", "지금" 같은 말은 함께 주는 위치와 시각을 기준으로 한다. 위치가 대략적이라고 하면 그 점을 감안한다.',
  '날씨, 영업시간, 뉴스, 가격처럼 바뀌는 정보는 웹 검색으로 확인하고, 확인하지 못했으면 그렇다고 말한다.',
  '한국 안의 장소를 안내할 때는 네이버 지도 기준 이름을 쓰고, 걸어서 몇 분인지 같은 거리 감각을 함께 알려 준다.',
  '모르는 것은 모른다고 하고, 추측은 추측이라고 밝힌다.'
].join('\n');

// 좌표 → 대략 주소 (OpenStreetMap 무료 서비스, 같은 곳은 기억해서 다시 묻지 않음)
const geoCache = new Map();
async function reverseGeocode(cfg, lat, lon) {
  if (cfg.reverse_geocode === false) return null;
  const key = lat.toFixed(3) + ',' + lon.toFixed(3);
  if (geoCache.has(key)) return geoCache.get(key);
  try {
    const url = (cfg.geocode_base || 'https://nominatim.openstreetmap.org') +
      `/reverse?format=jsonv2&lat=${lat}&lon=${lon}&zoom=18&accept-language=ko`;
    const data = await httpJson(url, { headers: { 'User-Agent': 'pebble-ai-pc-server/1.0 (personal use)' } }, 5000);
    const addr = (data && data.display_name) ? data.display_name.split(',').slice(0, 5).reverse().join(' ').trim() : null;
    geoCache.set(key, addr);
    return addr;
  } catch (e) {
    log('주소 찾기 실패(무시):', e.message);
    return null;
  }
}

// 질문 앞에 붙일 상황 설명 글
async function contextText(cfg, location, askedAt) {
  const now = kst(askedAt || undefined);
  const lines = [`[현재 시각] ${now.text} (한국 시간)`];
  if (location && typeof location.lat === 'number' && typeof location.lon === 'number') {
    const addr = await reverseGeocode(cfg, location.lat, location.lon);
    const how = location.approx ? '와이파이·기지국으로 잡은 대략적인 위치' : 'GPS 위치';
    lines.push(`[현재 위치] 위도 ${location.lat.toFixed(5)}, 경도 ${location.lon.toFixed(5)} (${how}, 오차 약 ${location.acc || '?'}m)` +
               (addr ? ` · 주소 추정: ${addr}` : ''));
  } else {
    lines.push('[현재 위치] 알 수 없음 (위치를 묻는 질문이면 어디인지 되물어 본다)');
  }
  return lines.join('\n');
}

module.exports = { SYSTEM_PROMPT, contextText, reverseGeocode };
