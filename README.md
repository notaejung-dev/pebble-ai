# AI — Pebble Time 2 워치앱

Pebble Time 2(emery)에서 클로드·제미나이에게 음성으로 묻고 답을 시계 화면에서 스크롤해 읽는 앱.

## 구조
시계 마이크 → 폰(Pebble 앱 안 PebbleKit JS) → Tailscale → 집 PC 중계 서버 → Soniox(음성 인식) → 클로드(`claude -p`, Sonnet 5.5) / 제미나이(gemini-3.5-flash API)

## 폴더
- `src/c/main.c` — 시계 앱: AI 목록, 듣는 중, 생각 중, 답변(스크롤), 안내·오류 화면
- `src/pkjs/index.js` — 폰 쪽: 마이크 소리 모으기·말 끝 감지, 위치 첨부, PC로 전송, 끊겼을 때 저장·재전송, "받은 답" 보관함
- `src/pkjs/config.example.js` — PC 주소·비밀번호 양식. `config.js`로 복사해서 채운다(저장소에는 올리지 않음)
- `resources/images/menu_icon.png` — 25x25 "AI" 아이콘

## 빌드
```
cp src/pkjs/config.example.js src/pkjs/config.js   # 값 채우기
pebble build
pebble install --emulator emery
```
`package.json`의 Internet 권한 도메인도 PC 주소와 같게 맞춘다.

## 버튼
- 왼쪽: 뒤로·취소 / 오른쪽 위·아래: 이동·스크롤 / 오른쪽 가운데: 선택·말하기 끝·이어서 말하기
