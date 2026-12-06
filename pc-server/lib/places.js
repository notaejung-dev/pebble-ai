// 장소 검색: 질문이 "근처 맛집·카페·약국" 같은 주변 장소 찾기이면
//   한국 안 = 네이버 지역 검색, 외국 = 구글 Places 로 실제 가게 목록을 찾아 AI에게 함께 넘긴다.
// (다른 세션의 Python 중계 서버에 있던 기능을 옮겨 옴)
'use strict';
const { httpJson, log } = require('./util');

// 좌표가 한국 안인지 (대략적인 네모 범위)
function inKorea(lat, lon) {
  return lat >= 33.0 && lat <= 38.9 && lon >= 124.5 && lon <= 131.0;
}

// 두 좌표 사이 거리(미터), 지구를 공으로 보고 계산
function distanceM(lat1, lon1, lat2, lon2) {
  const r = 6371000, rad = Math.PI / 180;
  const p1 = lat1 * rad, p2 = lat2 * rad;
  const a = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin((lon2 - lon1) * rad / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(a));
}

// 좌표 → "구미시 송정동" 같은 동네 이름 (OpenStreetMap 무료 서비스, 키 필요 없음)
async function areaName(cfg, lat, lon) {
  try {
    const url = (cfg.geocode_base || 'https://nominatim.openstreetmap.org') +
      `/reverse?format=jsonv2&lat=${lat}&lon=${lon}&zoom=16&addressdetails=1&accept-language=ko`;
    const d = await httpJson(url, { headers: { 'User-Agent': 'pebble-ai-pc-server/1.0 (personal use)' } }, 5000);
    const a = (d && d.address) || {};
    const city = a.city || a.county || a.town || a.municipality || '';
    const dong = a.quarter || a.suburb || a.neighbourhood || a.village || a.borough || '';
    return [city, dong].filter(Boolean).join(' ');
  } catch (e) {
    log('동네 이름 찾기 실패(무시):', e.message);
    return '';
  }
}

// 네이버 지역 검색 (한 번에 최대 5개). "동네 + 검색어", "시 + 검색어" 두 번 찾아 가까운 순으로
async function naverSearch(cfg, query, lat, lon) {
  const area = await areaName(cfg, lat, lon);
  const queries = area ? [area + ' ' + query] : [query];
  if (area.includes(' ')) queries.push(area.split(' ')[0] + ' ' + query);
  const found = new Map();
  for (const q of queries) {
    try {
      const url = (cfg.naver_base || 'https://openapi.naver.com') +
        '/v1/search/local.json?' + new URLSearchParams({ query: q, display: 5, sort: 'random' });
      const d = await httpJson(url, { headers: {
        'X-Naver-Client-Id': cfg.naver_client_id, 'X-Naver-Client-Secret': cfg.naver_client_secret } }, 8000);
      for (const it of (d && d.items) || []) {
        const name = String(it.title || '').replace(/<[^>]+>/g, '');
        // mapx·mapy는 경도·위도에 10,000,000을 곱한 정수
        const plon = Number(it.mapx) / 1e7, plat = Number(it.mapy) / 1e7;
        const dist = Number.isFinite(plat) && plat ? distanceM(lat, lon, plat, plon) : null;
        found.set(name, { name, category: it.category || '', address: it.roadAddress || it.address || '',
                          phone: it.telephone || '', distance: dist });
      }
    } catch (e) {
      log('네이버 검색 오류(무시):', e.message);
    }
  }
  return [...found.values()].sort((a, b) => (a.distance ?? 1e9) - (b.distance ?? 1e9)).slice(0, 6);
}

// 구글 Places(신규) 글자 검색, 내 위치 반경 3km 우선
async function googlePlaces(cfg, query, lat, lon) {
  try {
    const d = await httpJson((cfg.places_base || 'https://places.googleapis.com') + '/v1/places:searchText', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': cfg.google_maps_api_key,
        'X-Goog-FieldMask': 'places.displayName,places.formattedAddress,places.location,places.rating,places.primaryTypeDisplayName' },
      body: JSON.stringify({ textQuery: query, languageCode: 'ko', pageSize: 6,
        locationBias: { circle: { center: { latitude: lat, longitude: lon }, radius: 3000 } } })
    }, 10000);
    return ((d && d.places) || []).map(p => ({
      name: (p.displayName && p.displayName.text) || '',
      category: (p.primaryTypeDisplayName && p.primaryTypeDisplayName.text) || '',
      address: p.formattedAddress || '', rating: p.rating || null, phone: '',
      distance: p.location ? distanceM(lat, lon, p.location.latitude, p.location.longitude) : null
    })).sort((a, b) => (a.distance ?? 1e9) - (b.distance ?? 1e9));
  } catch (e) {
    log('구글 Places 오류(무시):', e.message);
    return [];
  }
}

// 제미나이에게 "주변 장소를 찾아야 하는 질문인지, 검색어는 뭔지" 물어봄
async function judge(cfg, question) {
  const url = (cfg.gemini_base || 'https://generativelanguage.googleapis.com') +
    `/v1beta/models/${cfg.gemini_model || 'gemini-3.5-flash'}:generateContent`;
  const d = await httpJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.gemini_api_key },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text:
        '다음 질문이 사용자 주변의 가게·식당·카페·시설 같은 장소를 찾아야 답할 수 있는지 판단해. ' +
        '그렇다면 지도 검색어(예: 맛집, 카페, 약국, 주유소)를 짧게 뽑아.\n장소판단질문: ' + question }] }],
      generationConfig: { responseMimeType: 'application/json', responseSchema: {
        type: 'OBJECT', properties: { search: { type: 'BOOLEAN' }, query: { type: 'STRING' } }, required: ['search', 'query'] } }
    })
  }, 20000);
  const text = ((((d || {}).candidates || [])[0] || {}).content || {}).parts?.map(p => p.text || '').join('') || '{}';
  return JSON.parse(text);
}

// 거리 글자: 950 → "약 950m", 1530 → "약 1.5km"
function distText(m) {
  if (m == null) return '';
  return m < 1000 ? ` 약 ${Math.round(m / 10) * 10}m` : ` 약 ${(m / 1000).toFixed(1)}km`;
}

// 질문이 장소 찾기이면 AI에게 붙여 줄 장소 목록 글을, 아니면 빈 글자를 돌려줌
async function placeContext(cfg, question, loc) {
  if (!loc || typeof loc.lat !== 'number' || typeof loc.lon !== 'number' || !question) return '';
  const korea = inKorea(loc.lat, loc.lon);
  if (korea && !(cfg.naver_client_id && cfg.naver_client_secret)) return '';
  if (!korea && !cfg.google_maps_api_key) return '';
  if (!cfg.gemini_api_key) return '';
  let want;
  try { want = await judge(cfg, question); } catch (e) { log('장소 판단 실패(무시):', e.message); return ''; }
  if (!want || !want.search || !want.query) return '';
  const places = korea ? await naverSearch(cfg, want.query, loc.lat, loc.lon)
                       : await googlePlaces(cfg, want.query, loc.lat, loc.lon);
  log(`장소 검색: "${want.query}" → ${places.length}곳 (${korea ? '네이버' : '구글'})`);
  if (!places.length) return '';
  const lines = places.map(p => `- ${p.name} (${p.category})${distText(p.distance)}` +
    (p.rating ? ` 평점 ${p.rating}` : '') + `, ${p.address}${p.phone ? ' ' + p.phone : ''}`);
  return `[${korea ? '네이버 지역 검색' : '구글 지도'} 결과: '${want.query}' 주변, 직선거리]\n${lines.join('\n')}`;
}

module.exports = { inKorea, distanceM, placeContext };
