// PC 중계 서버 접속 정보 (4단계에서 실제 값으로 채운다)
module.exports = {
  // 집 PC 중계 서버 주소 (Tailscale 주소). 끝에 / 없이.
  SERVER_URL: 'https://YOUR-PC.YOUR-TAILNET.ts.net',
  // PC 중계 서버와 같게 맞추는 비밀번호. 다른 사람이 주소를 알아도 못 쓰게 막는다.
  TOKEN: 'CHANGE-ME',
  // 답을 기다리는 최대 시간(밀리초). 클로드가 길게 생각할 때를 대비해 3분.
  TIMEOUT_MS: 180000
};
