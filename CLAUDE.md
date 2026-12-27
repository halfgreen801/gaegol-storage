# 개골저장소 작업 안내

개인용 즐겨찾기 보관함. 사용자는 한 명이고 개발자가 아니다. 맥(Safari), 아이패드(Safari), 갤럭시(삼성 인터넷), 윈도우(Edge)에서 쓴다.

## 사용자에게 말할 때

- 한국어 합니다체. 결론 먼저, 쉬운 말로. 코드 용어는 풀어 쓴다.
- 사용자가 직접 해야 하는 일은 번호 붙인 순서로, 누를 곳의 이름까지 적는다.
- 여기서 확인하지 못한 것은 "확인하지 못했다"고 적는다.

## 구조

- 빌드 없음. `main` 에 올리면 GitHub Pages(`/gaegol-storage/`)가 저장소 뿌리를 그대로 내보낸다. **`main` 에 올리는 것이 곧 배포다.**
- 서버는 Supabase. 개골튜브(`halfgreen801/youtube`)와 **같은 프로젝트, 같은 계정**을 쓴다.
- 같은 주소(origin) 아래 `/youtube/` 에 개골튜브가 있다. 브라우저 저장소를 나눠 쓰므로 이름이 겹치면 안 된다.
  - localStorage / sessionStorage 열쇠, IndexedDB 이름, 보관 파일(cache) 이름은 모두 `gaegol-storage` 로 시작한다.
  - 즐겨찾기 자료와 로그인 정보는 IndexedDB 에만 둔다 (localStorage 금지: 약 5MB 를 개골튜브와 나눠 쓰며, 개골튜브가 다 채우면 로그인 정보를 적지 못해 로그인이 안 된다). localStorage 에는 밝기 설정만 둔다.
  - 로그인 정보는 IndexedDB `gaegol-storage:device` 의 `gaegol-storage-auth` 에 둔다 (`js/core/device-kv.js` 를 Supabase 라이브러리의 보관함으로 넘긴다).
  - **로그아웃은 라이브러리의 `signOut()` 에 맡기지 않는다.** 서버에 닿지 못하면 로그인 정보를 남겨 두기 때문이다. `main.js` 의 `dropLocalSession()` 이 직접 지우고, 서버에는 `scope=local` 로 알리기만 한다 (다른 기기와 개골튜브의 로그인은 그대로 둔다).

```
js/core/device-kv.js       기기 안 작은 보관함 (로그인 정보, 마지막 로그인 계정)
js/core/urls.js            주소 다듬기, 같은 주소 판정(urlKey)
js/core/model.js           항목 만들기·고치기, 길이 제한(LIMITS), 서버 줄과 바꾸기
js/core/filter.js          찾기, 정렬, 폴더 나무, 태그 세기
js/core/bookmarks-html.js  브라우저 즐겨찾기 파일 읽기·만들기
js/core/backup.js          백업 파일(JSON)
js/core/importer.js        가져오기 계획 (겹치는 주소 빼기)
js/core/store.js           기기 안 보관소 (IndexedDB)
js/core/sync.js            한 번 맞추는 절차
js/core/remote-supabase.js 서버와 주고받는 유일한 곳
js/sync-controller.js      언제 맞출지, 상태 알리기
js/main.js                 화면
supabase/schema.sql        서버의 표, 규칙, 권한
```

## 지켜야 하는 규칙

### 동기화

- 서버가 줄마다 번호(`rev`)를 붙인다. 기기는 "받은 마지막 번호"만 기억하고 그 뒤만 받는다. 번호는 `supabase/schema.sql` 의 방아쇠가 사용자별 잠금 안에서 붙인다. 이 잠금을 빼면 번호 순서와 저장 순서가 어긋나 기기가 줄을 놓친다.
- 같은 항목은 나중에 고친 쪽(`edited_at`)이 남는다. **기기(`store.applyRemote`)와 서버(방아쇠) 양쪽에 같은 규칙이 있다. 한쪽만 고치지 않는다.**
- 지운 항목은 `deleted_at` 이 붙은 줄로 서버에 영원히 남는다. 서버에서 줄을 실제로 지우면 오래 꺼 두었던 기기가 그 항목을 되살린다.
- 새 항목은 `createItem` 으로 만들어 `store.putLocal` (화면에서는 `commit`) 로 넣는다. **이미 있는 항목을 고칠 때는 반드시 `store.patchLocal` (화면에서는 `commitPatches`) 을 쓴다.** 화면이 들고 있는 사본을 고쳐서 통째로 넣으면, 그 사이 다른 기기에서 받은 변경을 덮어쓰고 지운 항목을 되살린다. 바꿀 칸만 넘기고, 창(확인 창, 고치는 창)을 띄운 뒤에는 식별자만 들고 있다가 저장 직전의 보관소 내용을 기준으로 고친다.
- 맞추는 도중 보관소에 무언가 적힐 때마다 `syncOnce` 의 `onChanged` 로 화면에 알린다. 맞추기가 중간에 실패해도 그때까지 받은 것은 보여야 한다 (다음 맞추기는 그 줄을 다시 알려 주지 않는다).
- 서버가 "더 오래된 수정"이라며 받지 않은 줄은 그냥 두지 않는다. 다시 받아 봐도 그대로면 식별자로 서버의 줄을 가져와 `store.resolveRejected` 로 정리한다 (안 그러면 그 줄을 영원히 다시 올린다).
- `remote-supabase.js` 의 모든 요청에는 시간 제한이 있고(기본 30초), 라이브러리의 자동 재시도는 끈다. 제한 없는 요청 하나가 그 기기의 맞추기 전체를 멈춘다. 새 요청을 더하면 `send()` 를 거치게 한다.
- 서버 통로는 보관소 주인의 계정에 묶는다 (`createRemote(client, { userId })`: 받을 때 `user_id` 로 거르고, 올릴 때 `user_id` 를 적는다). 같은 브라우저에서 계정이 바뀌어도 한 계정의 목록이 다른 계정으로 올라가지 않게 하기 위해서다.
- 판정은 기기 시계에 기댄다. 5분 넘게 앞선 시각만 서버가 바로잡는다 (방아쇠에서 바로잡기가 "더 오래된 수정" 판정보다 먼저다. 시험용 가짜 서버 `tests/support/fake-remote.js` 도 같은 순서다). 시계 차이를 어림해 보정하는 기능은 일부러 넣지 않았다 (잠들었던 창이 틀린 보정값을 만들 위험이 더 크다).
- 길이 제한은 `model.js` 의 `LIMITS` 와 `schema.sql` 의 제약이 같아야 한다. 다르면 서버가 거절해 그 항목이 올라가지 않는다.
- 가져오기에서는 파일의 식별자(id)를 쓰지 않는다 (다른 계정의 줄과 겹치면 서버가 거절한다).

### 안전

- 화면에 글자를 넣을 때는 `js/ui/dom.js` 의 `h()` 나 `textContent` 만 쓴다. `innerHTML` 금지. 제목·메모·태그·가져온 파일은 모두 믿을 수 없는 글자다.
- `http`, `https` 주소만 저장하고, 링크로 만들 때와 파일로 내보낼 때 한 번 더 확인한다 (서버의 표에도 같은 제약이 있다).
- 가져온 파일을 읽는 코드(`bookmarks-html.js`)는 글자를 한 번씩만 훑게 짠다. "끝까지 찾아보고 없으면 한 글자 옮겨 다시 찾는" 정규식이나 반복문은 꼬아 만든 파일에서 화면을 멈춘다. 시험에 시간 제한이 걸려 있다.
- `index.html` 의 보안 설정(CSP) 때문에 HTML 안에 스크립트나 style 을 직접 쓸 수 없다. 바깥 주소에서 무엇을 불러오는 것도 안 된다 (글꼴, 아이콘 서비스 포함).
- `config.js` 에는 공개용(anon) 열쇠만 둔다. 다른 열쇠나 비밀번호는 저장소에 넣지 않는다.

### 서버 SQL

- `supabase/schema.sql` 은 사용자가 Supabase 화면에 붙여 넣어 직접 실행한다. 여러 번 실행해도 안전해야 하고(`if not exists`, `create or replace`), 개골튜브의 표를 건드리면 안 된다.
- 바꿀 때는 덧붙이는 방식으로만 한다. `drop`, `truncate`, `delete from` 을 넣지 않는다 (Supabase 화면이 경고를 띄우고, 자료를 잃을 수 있다).
- 마지막 `select` 가 '준비 완료'를 내도록 유지한다. 사용자는 그 글자로 성공을 확인한다.
- Supabase 는 `public` 에 새로 만든 표·번호표·함수의 **모든 권한을 `anon` 과 `authenticated` 에 미리 준다** (표 비우기 `TRUNCATE`, 번호 되돌리기 포함. 이 둘은 줄 단위 보호 설정으로 막히지 않는다). 그래서 새로 만드는 것마다 두 역할에서 전부 거둔 뒤 필요한 것만 다시 준다. `tests/support/supabase-emulation.sql` 이 같은 함정을 흉내 내고, `tests/db/` 가 남은 권한을 확인한다.
- 칸을 더하면 `remote-supabase.js` 의 `COLUMNS`, `model.js` 의 `toRow / fromRow`, `tests/support/mini-postgrest.js` 의 칸 목록도 함께 고친다. 새 칸은 기본값이 있어야 한다 (옛 판의 앱이 그 칸 없이 올려도 되도록).

### 오프라인 파일

- 새 파일을 만들면 `sw.js` 의 `SHELL_FILES` 에 넣는다. 빠지면 오프라인에서 그 파일을 못 불러 앱이 열리지 않는다 (`tests/unit/shell-files.test.js` 가 빠진 파일을 잡는다).
- 일꾼(`sw.js`)은 "연결되면 새 파일, 안 되면 보관본"이다. 판 올림을 위해 이름을 바꿀 필요는 없다.

## 시험

```
npm install
npm test            # 규칙 시험. 고칠 때마다 돌린다
npm run test:db     # schema.sql 을 실제 PostgreSQL 16 에서 확인
npm run test:e2e    # 실제 브라우저(Chromium)로 앱 전체 확인. 화면은 tests/e2e/output/ 에 찍힌다
```

- DB 가 필요한 시험은 `TEST_DATABASE_URL` (기본 `postgres://gs_test:gs_test@127.0.0.1:5432/postgres`, 데이터베이스를 만들 수 있는 계정)을 쓴다.
  클라우드 작업 환경에서는 `pg_ctlcluster 16 main start` 로 켜고, 처음이면 `gs_test` 계정(superuser)을 만든다.
- 브라우저 시험은 Playwright 가 필요하다. `package.json` 에는 넣지 않았다 (작업 환경에 미리 설치된 것을 쓴다. 자동 점검에서는 따로 설치한다).
- **실제 Supabase 로는 시험하지 못한다** (작업 환경에서 닿지 않는다). 대신 `tests/support/mini-postgrest.js` 가 앱이 보내는 요청(받기, 올리기, 식별자로 받기, 연결 점검)을 PostgREST 와 같은 SQL 로 실제 PostgreSQL 에서 실행한다. 앱의 요청 모양을 바꾸면 이 파일이 거절하므로, 그때는 진짜 PostgREST 가 그 요청을 어떻게 다루는지 확인한 뒤 함께 고친다. `tests/unit/remote.test.js` 는 실제 라이브러리가 만들어 보내는 주소와 내용을 확인한다.
- 문제를 고치고 시험을 더했으면, 고치기 전 코드에서 그 시험이 실제로 실패하는지 한 번 확인한다 (복사본에서 고친 줄을 되돌려 돌려 본다). 통과만 하는 시험은 아무것도 지켜 주지 않는다.
- 화면을 고쳤으면 `tests/e2e/output/` 의 그림을 직접 열어 휴대폰·태블릿·어두운 화면을 확인한다.

## 아직 하지 않은 것 (순서대로)

1. 저장 단추: Edge 확장, 아이패드·맥 단축어 또는 북마클릿, 갤럭시 공유 대상 실기기 확인
2. 지식창고 연결: 읽을거리의 본문 받아 두기, 매일 오전 7시(한국 시간)에 `halfgreen801/gaegol-wiki` 의 `수신함/` 으로 보내기
3. 완전 삭제, 폴더 끌어 옮기기 같은 다듬기
