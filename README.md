# AI — Pebble Time 2 워치앱

Pebble Time 2(emery)에서 클로드·제미나이에게 음성으로 묻고 답을 시계 화면에서 스크롤해 읽는 앱.

## 구조
시계 마이크 → 폰(Pebble 앱 안 PebbleKit JS) → Tailscale → 집 PC 중계 서버 → Soniox(음성 인식) → AI

| 시계 메뉴 | 모델 | PC에서 부르는 방법 |
|---|---|---|
| 클로드 → Sonnet 5.5 (기본) | sonnet-5.5 | `claude -p` |
| 클로드 → Opus 5.5 | opus-5.5 | `claude -p` |
| 제미나이 → 3.5 Flash (기본) | gemini-3.5-flash | 제미나이 API |
| 제미나이 → 4 Hydrogen | gemini-4-hydrogen | Gemini API (3.5 Flash와 같은 키) |

## 폴더
- `src/c/main.c` — 시계 앱: AI 목록, 모델 선택, 듣는 중, 생각 중, 답변(스크롤), 안내·오류 화면
- `src/pkjs/index.js` — 폰 쪽: 마이크 소리 모으기·말 끝 감지, 위치 첨부, PC로 전송, 끊겼을 때 저장·재전송, "받은 답" 보관함
- `src/pkjs/config.example.js` — PC 주소·비밀번호 양식. `config.js`로 복사해서 채운다(저장소에는 올리지 않음)
- `resources/images/menu_icon.png` — 25x25 "AI" 아이콘
- `pc-server/` — 집 PC 서버 (Node.js, 추가 패키지 없음). "AI" 앱과 [할 일 앱](https://github.com/notaejung-dev/pebble-todo)이 함께 씀. 윈도우 설치는 `pc-server/설치.bat`, 자세한 내용은 [`pc-server/설치안내.md`](pc-server/설치안내.md)

## 빌드
```
cp src/pkjs/config.example.js src/pkjs/config.js   # 값 채우기
pebble build
pebble install --emulator emery
```
`package.json`의 Internet 권한 도메인도 PC 주소와 같게 맞춘다.
직접 빌드하지 않아도 된다: GitHub Actions가 만든 공용 `.pbw`(ci-shots 브랜치)에 PC의 `앱만들기.bat`이 내 PC 주소·비밀번호를 넣어 준다.

## 버튼
- 왼쪽: 뒤로·취소 / 오른쪽 위·아래: 이동·스크롤 / 오른쪽 가운데: 선택·말하기 끝·이어서 말하기
