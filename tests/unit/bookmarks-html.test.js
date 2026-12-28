import assert from "node:assert/strict";
import test from "node:test";

import { buildBookmarksHtml, decodeEntities, looksLikeBookmarksHtml, parseBookmarksHtml } from "../../js/core/bookmarks-html.js";
import { planImport } from "../../js/core/importer.js";
import { createItem, trashItem } from "../../js/core/model.js";

const NOW = Date.UTC(2026, 11, 27, 9, 0, 0);

const EDGE = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<!-- This is an automatically generated file.
     It will be read and overwritten.
     DO NOT EDIT! -->
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
    <DT><H3 ADD_DATE="1700000000" LAST_MODIFIED="1700000500" PERSONAL_TOOLBAR_FOLDER="true">즐겨찾기 모음</H3>
    <DL><p>
        <DT><A HREF="https://example.com/a?x=1&amp;y=2" ADD_DATE="1700000100" ICON="data:image/png;base64,iVBOR>w0KGgo=">첫 글 &lt;안내&gt; &amp; &quot;참고&quot;</A>
        <DT><H3 ADD_DATE="1700000200" LAST_MODIFIED="0">개발</H3>
        <DL><p>
            <DT><A HREF="https://react.dev/" ADD_DATE="1700000300">React</A>
            <DT><A HREF="javascript:void(0)" ADD_DATE="1700000301">북마클릿</A>
            <DT><A HREF="edge://settings/" ADD_DATE="1700000302">설정</A>
        </DL><p>
        <DT><A HREF="https://example.com/a?y=2&amp;x=1" ADD_DATE="1700000400">같은 글 다른 순서</A>
    </DL><p>
    <DT><H3>기타 즐겨찾기</H3>
    <DL><p>
        <DT><A HREF="https://news.example.org/1">날짜 없는 글</A>
        <DD>적어 둔 설명 &amp; 메모
        <DT><A HREF="https://news.example.org/2">날짜 없는 글 2</A>
    </DL><p>
</DL><p>
`;

const SAFARI = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
	<HTML>
	<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
	<Title>책갈피</Title>
	<H1>책갈피</H1>
	<DT><H3 FOLDED>즐겨찾기</H3>
	<DL><p>
		<DT><A HREF="https://www.apple.com/kr/">Apple</A>
		<DT><H3 FOLDED>여행</H3>
		<DL><p>
			<DT><A HREF="https://example.com/jeju">제주 3박 4일</A>
		</DL><p>
	</DL><p>
	<DT><H3 FOLDED>책갈피 메뉴</H3>
	<DL><p>
	</DL><p>
	<DT><H3 FOLDED id="com.apple.ReadingList">읽기 목록</H3>
	<DL><p>
		<DT><A HREF="https://example.com/long-read">긴 글</A>
	</DL><p>
	</HTML>
`;

test("문자 표기 풀기", () => {
  assert.equal(decodeEntities("a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#39; &#x1F438; &nbsp;|&unknown;"), "a & b <c> \"d\" 'e' 🐸  |&unknown;");
  assert.equal(decodeEntities("&#0; &#xD800; &#99999999;"), "&#0; &#xD800; &#99999999;");
});

test("Chrome·Edge 형식 읽기: 폴더 단계, 날짜, 설명", () => {
  const { entries } = parseBookmarksHtml(EDGE, NOW);
  assert.equal(entries.length, 7);
  assert.deepEqual(entries[0], {
    url: "https://example.com/a?x=1&y=2",
    title: '첫 글 <안내> & "참고"',
    folder: ["즐겨찾기 모음"],
    createdAt: "2023-11-14T22:15:00.000Z",
    note: "",
    tags: [],
  });
  assert.deepEqual(entries[1].folder, ["즐겨찾기 모음", "개발"]);
  assert.deepEqual(entries[4].folder, ["즐겨찾기 모음"], "안쪽 폴더가 닫힌 뒤에는 바깥 폴더로 돌아온다");
  assert.deepEqual(entries[5].folder, ["기타 즐겨찾기"]);
  assert.equal(entries[5].createdAt, null);
  assert.equal(entries[5].note, "적어 둔 설명 & 메모");
  assert.equal(entries[6].note, "");
});

test("Safari 형식 읽기", () => {
  const { entries } = parseBookmarksHtml(SAFARI, NOW);
  assert.deepEqual(entries.map((e) => [e.title, e.folder.join("/")]), [
    ["Apple", "즐겨찾기"],
    ["제주 3박 4일", "즐겨찾기/여행"],
    ["긴 글", "읽기 목록"],
  ]);
});

test("날짜 단위가 달라도 읽는다", () => {
  const html = `<DL><p>
    <DT><A HREF="https://a.example/" ADD_DATE="1700000000000">밀리초</A>
    <DT><A HREF="https://b.example/" ADD_DATE="1700000000000000">마이크로초</A>
    <DT><A HREF="https://c.example/" ADD_DATE="0">영</A>
    <DT><A HREF="https://d.example/" ADD_DATE="99999999999">미래</A>
  </DL>`;
  const { entries } = parseBookmarksHtml(html, NOW);
  assert.deepEqual(entries.map((e) => e.createdAt), ["2023-11-14T22:13:20.000Z", "2023-11-14T22:13:20.000Z", null, null]);
});

test("망가진 줄이 있어도 뒤의 즐겨찾기를 잃지 않는다", () => {
  const html = `<DL><p><DT><A HREF="https://a.example/" TITLE='it's'>하나</A>
  <DT><A HREF="https://b.example/">둘</A></DL>`;
  const { entries } = parseBookmarksHtml(html, NOW);
  assert.deepEqual(entries.map((e) => e.url), ["https://a.example/", "https://b.example/"]);
  assert.deepEqual(parseBookmarksHtml("", NOW).entries, []);
  assert.deepEqual(parseBookmarksHtml("그냥 글자 < 그리고 끝", NOW).entries, []);
});

test("따옴표가 어긋난 줄이 여러 번 나와도 그 사이의 즐겨찾기를 잃지 않는다", () => {
  const lines = ["<DL><p>"];
  const expected = [];
  for (let n = 0; n < 40; n += 1) {
    if (n % 10 === 3) {
      // 따옴표 짝이 어긋난 줄 (작은따옴표, 큰따옴표 번갈아)
      const broken = n % 20 === 3 ? `TITLE='it's'` : `TITLE="5" 모니터"`;
      lines.push(`    <DT><A HREF="https://broken.example/${n}" ${broken}>깨진 줄 ${n}</A>`);
      expected.push(`https://broken.example/${n}`);
    } else {
      lines.push(`    <DT><A HREF="https://good.example/${n}" ADD_DATE="1700000000" ICON="data:image/png;base64,AA>BB">글 > ${n}</A>`);
      expected.push(`https://good.example/${n}`);
    }
  }
  lines.push("</DL><p>");
  const { entries } = parseBookmarksHtml(lines.join("\n"), NOW);
  assert.deepEqual(entries.map((e) => e.url), expected);
  assert.equal(entries[4].title, "글 > 4");

  // 줄바꿈이 CRLF 인 파일(Windows)도 같다
  const crlf = parseBookmarksHtml(lines.join("\r\n"), NOW);
  assert.deepEqual(crlf.entries.map((e) => e.url), expected);

  // 따옴표 안에 줄바꿈이 있어도, 다음 줄이 꼬리표로 시작하지 않으면 그대로 한 값으로 읽는다
  const multiline = parseBookmarksHtml(`<DL><DT><A TITLE="두 줄\n  짜리 > 값" HREF="https://multi.example/">글</A></DL>`, NOW);
  assert.deepEqual(multiline.entries.map((e) => e.url), ["https://multi.example/"]);
});

test("제목 안의 꾸밈 표시는 걷어 내고, 값 없는 속성이 섞여 있어도 읽는다", () => {
  const html = `<DL><p>
  <DT><A PRIVATE HREF="https://a.example/" FEED><b>굵은</b> 글 <i class="x">기울인</i> 글</A>
  <DT><A HREF='https://b.example/' ADD_DATE=1700000000>작다 < 크다</A>
  <DT><A HREF = "https://c.example/"   TAGS = "하나, 둘" >빈칸 섞인 속성</A>
  <DT><A HREF=>값이 빠진 주소</A>
  </DL>`;
  const { entries } = parseBookmarksHtml(html, NOW);
  assert.deepEqual(
    entries.map((e) => [e.url, e.title, e.tags, e.createdAt]),
    [
      ["https://a.example/", "굵은 글 기울인 글", [], null],
      ["https://b.example/", "작다 < 크다", [], "2023-11-14T22:13:20.000Z"],
      ["https://c.example/", "빈칸 섞인 속성", ["하나", "둘"], null],
      ["", "값이 빠진 주소", [], null],
    ],
  );
});

test("깨졌거나 꼬아 만든 큰 파일을 읽어도 멈추지 않는다", () => {
  const timed = (text) => {
    const started = Date.now();
    const result = parseBookmarksHtml(text, NOW);
    return { ms: Date.now() - started, entries: result.entries };
  };
  const LIMIT = 3000; // 고치기 전에는 아래 입력 하나에 수십 초에서 몇 분이 걸렸다

  // `=` 없이 길게 이어진 글자가 든 꼬리표
  const noEquals = timed(`<DL><DT><A ${"x".repeat(400000)}>하나</A><DT><A HREF="https://ok.example/">둘</A></DL>`);
  assert.ok(noEquals.ms < LIMIT, `값 없는 긴 속성: ${noEquals.ms}ms`);
  assert.deepEqual(noEquals.entries.map((e) => e.url), ["", "https://ok.example/"]);

  // 닫히지 않는 꺾쇠가 줄줄이 든 제목
  const openBrackets = timed(`<DL><DT><A HREF="https://ok.example/">${"<".repeat(400000)}</A></DL>`);
  assert.ok(openBrackets.ms < LIMIT, `닫히지 않는 꺾쇠: ${openBrackets.ms}ms`);
  assert.equal(openBrackets.entries.length, 1);
  assert.equal(openBrackets.entries[0].title.length, 400000);

  // 따옴표 짝이 어긋난 꼬리표가 줄줄이 이어지는 파일
  const badQuotes = timed(`${"<'>'".repeat(150000)}<DT><A HREF="https://ok.example/">끝</A>`);
  assert.ok(badQuotes.ms < LIMIT, `어긋난 따옴표: ${badQuotes.ms}ms`);

  // 닫는 표시가 하나도 없는 파일
  const neverClosed = timed(`<DL><DT><A HREF="https://ok.example/">${"<a ".repeat(200000)}`);
  assert.ok(neverClosed.ms < LIMIT, `닫는 표시 없음: ${neverClosed.ms}ms`);

  // 풀리지 않는 문자 표기가 줄줄이 든 제목
  const entities = timed(`<DL><DT><A HREF="https://ok.example/">${"&amp".repeat(200000)}</A></DL>`);
  assert.ok(entities.ms < LIMIT, `문자 표기: ${entities.ms}ms`);
  assert.equal(entities.entries.length, 1);
});

test("폴더가 수만 겹으로 든 파일을 읽어도 멈추거나 기억 공간이 바닥나지 않는다", () => {
  const nested = (depth, links) =>
    "<DL><p>" + "<DT><H3>a</H3><DL><p>".repeat(depth) + '<DT><A HREF="https://ok.example/">x</A>'.repeat(links) + "</DL><p>".repeat(depth + 1);

  // 폴더 경로는 200자까지라 100단계 남짓보다 깊은 폴더는 어차피 담지 못한다. 그보다 깊은 단계는 따라가지 않는다.
  const some = parseBookmarksHtml(nested(300, 2), NOW);
  assert.equal(some.entries.length, 2);
  assert.ok(some.entries[0].folder.length >= 100 && some.entries[0].folder.length < 200, `따라간 단계: ${some.entries[0].folder.length}`);
  assert.equal(some.folders.length, some.entries[0].folder.length, "따라간 단계까지만 폴더로 센다");
  assert.equal(some.entries[1].folder, some.entries[0].folder, "같은 폴더의 항목은 같은 배열을 함께 쓴다");

  // 고치기 전에는 단계 수 × 링크 수만큼 이름을 베껴, 1MB 남짓한 파일에도 기억 공간이 바닥났다.
  const started = Date.now();
  const deep = parseBookmarksHtml(nested(50000, 50000), NOW);
  const ms = Date.now() - started;
  assert.equal(deep.entries.length, 50000);
  assert.ok(ms < 3000, `깊이 든 폴더: ${ms}ms`);

  // 닫는 표시가 남아돌아도 맨 위로 돌아올 뿐이다
  const extra = parseBookmarksHtml(`<DL><p><DT><H3>가</H3><DL><p></DL><p></DL><p></DL><p></DL><p><DT><A HREF="https://ok.example/">끝</A>`, NOW);
  assert.deepEqual(extra.entries.map((e) => e.folder), [[]]);
  assert.deepEqual(extra.folders, [["가"]]);
});

test("깊은 곳에 폴더를 수십만 개 넣은 파일도 금방 읽고, 폴더 경로로 바꾸는 일도 금방 끝난다", () => {
  // 120단계 아래에 폴더 30만 개, 그 뒤에 링크 하나. 폴더마다 바깥부터의 이름 121개를 들고 있어야 한다면 3천6백만 칸이다.
  const depth = 120;
  const text =
    "<DL><p>" +
    "<DT><H3>a</H3><DL><p>".repeat(depth) +
    "<DT><H3>b</H3><DL><p></DL><p>".repeat(300000) +
    '<DT><H3>c</H3><DL><p><DT><A HREF="https://ok.example/in">안</A></DL><p><DT><A HREF="https://ok.example/out">밖</A>' +
    "</DL><p>".repeat(depth + 1);
  const started = Date.now();
  const { entries, folders } = parseBookmarksHtml(text, NOW);
  const plan = planImport([], entries, { nowMs: NOW, folders });
  const ms = Date.now() - started;
  // 한도를 두기 전에는 이 파일에 17초쯤 걸렸다
  assert.ok(ms < 3000, `읽고 폴더 경로로 바꾸기: ${ms}ms`);

  // 한도까지만 폴더로 세고, 그 뒤의 폴더에 든 것은 바깥 폴더에 든 것으로 본다. 링크는 잃지 않는다.
  const slots = folders.reduce((sum, names) => sum + names.length, 0);
  assert.ok(slots <= 200000, `폴더 이름 칸: ${slots}`);
  assert.ok(folders.length > 1000 && folders.length < 5000, `폴더로 센 수: ${folders.length}`);
  assert.deepEqual(entries.map((e) => [e.title, e.folder.length]), [["안", depth], ["밖", depth]]);
  assert.equal(plan.items.length, 2);
});

test("내보내는 파일에는 웹 주소만 넣는다 (앱을 거치지 않고 들어온 줄 대비)", () => {
  const good = createItem({ url: "https://ok.example/", title: "멀쩡한 글" }, NOW).item;
  const items = [
    good,
    { ...good, id: "x1", url: "javascript:alert(1)", title: "누르면 실행되는 것" },
    { ...good, id: "x2", url: "data:text/html,<script>alert(1)</script>", title: "글자로 된 쪽" },
    { ...good, id: "x3", url: " https://space.example/", title: "앞에 빈칸" },
    { ...good, id: "x4", url: "HTTP://UPPER.example/", title: "대문자 주소" },
    { ...good, id: "x5", url: undefined, title: "주소 없음" },
  ];
  const html = buildBookmarksHtml(items);
  assert.ok(!/javascript:|data:text/i.test(html));
  const hrefs = [...html.matchAll(/HREF="([^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(hrefs, ["https://ok.example/", "HTTP://UPPER.example/"]);
});

test("가져오기 준비: 겹치는 주소와 웹 주소가 아닌 것을 뺀다", () => {
  const { entries } = parseBookmarksHtml(EDGE, NOW);
  const existing = [
    createItem({ url: "https://react.dev" }, NOW).item,
    trashItem(createItem({ url: "https://news.example.org/2" }, NOW).item, NOW),
  ];
  const plan = planImport(existing, entries, { prefix: "Edge", nowMs: NOW });
  assert.equal(plan.invalid, 2, "javascript: 와 edge: 주소");
  assert.equal(plan.duplicates, 1, "보관함에 이미 있는 React");
  assert.equal(plan.repeated, 1, "파일 안에서 겹치는 글 (먼저 나온 것 하나만 넣는다)");
  assert.deepEqual(plan.items.map((i) => [i.title, i.folder]), [
    ['첫 글 <안내> & "참고"', "Edge/즐겨찾기 모음"],
    ["날짜 없는 글", "Edge/기타 즐겨찾기"],
    ["날짜 없는 글 2", "Edge/기타 즐겨찾기"],
  ]);
  assert.ok(plan.items.every((i) => i.source === "import" && i.dirty === 1));
  // 날짜 없는 글은 파일 순서대로(먼저 나온 것이 더 최근으로) 놓인다
  assert.ok(plan.items[1].createdAt > plan.items[2].createdAt);
  assert.equal(plan.items[0].createdAt, "2023-11-14T22:15:00.000Z");
  assert.equal(new Set(plan.items.map((i) => i.id)).size, 3);
});

test("내보낼 때 폴더 순서를 주면 그 순서대로 적고, 빈 폴더도 적는다", () => {
  const items = [
    createItem({ url: "https://example.com/a", title: "가", folder: "개발/웹" }, NOW).item,
    createItem({ url: "https://example.com/b", title: "나", folder: "여행" }, NOW).item,
    createItem({ url: "https://example.com/c", title: "다", folder: "목록에 없는 폴더" }, NOW).item,
    createItem({ url: "https://example.com/d", title: "라" }, NOW).item,
  ];
  const folderNames = (html) => [...html.matchAll(/<H3>([^<]*)<\/H3>/g)].map((m) => m[1]);

  // 화면에 보이는 순서 (직접 정한 순서): 여행, 개발 (아래에 웹, 빈 폴더), 가계(빈 폴더)
  const ordered = buildBookmarksHtml(items, ["여행", "개발", "개발/웹", "개발/빈 폴더", "가계"]);
  assert.deepEqual(folderNames(ordered), ["여행", "개발", "웹", "빈 폴더", "가계", "목록에 없는 폴더"]);
  // 빈 폴더는 빈 목록으로 적힌다
  assert.match(ordered, /<DT><H3>가계<\/H3>\n\s*<DL><p>\n\s*<\/DL><p>/);
  // 폴더 안의 폴더는 그 폴더 안에 적힌다
  assert.match(ordered, /<DT><H3>개발<\/H3>\n\s*<DL><p>\n\s*<DT><H3>웹<\/H3>/);
  const { entries } = parseBookmarksHtml(ordered, NOW);
  assert.deepEqual(
    entries.map((e) => [e.title, e.folder.join("/")]),
    [
      ["나", "여행"],
      ["가", "개발/웹"],
      ["다", "목록에 없는 폴더"],
      ["라", ""],
    ],
  );

  // 순서를 주지 않으면 항목이 든 폴더만 가나다순으로
  assert.deepEqual(folderNames(buildBookmarksHtml(items)), ["개발", "웹", "목록에 없는 폴더", "여행"]);
  // 폴더 이름의 꺾쇠와 따옴표는 글자로 바꿔 적는다
  assert.match(buildBookmarksHtml([], ['<b>"굵게"']), /<H3>&lt;b&gt;&quot;굵게&quot;<\/H3>/);
});

test("내보낸 파일을 다시 읽으면 같은 내용이 나온다", () => {
  const items = [
    createItem({ url: "https://example.com/a?x=1&y=2", title: '따옴표 "와" <꺾쇠> & 기호', folder: "개발/웹", tags: ["a", "b"], note: "메모\n둘째 줄", createdAt: "2024-05-06T07:08:09Z" }, NOW).item,
    createItem({ url: "https://example.com/b", title: "", folder: "", createdAt: "2024-05-06T07:08:10Z" }, NOW).item,
    createItem({ url: "https://example.com/c", title: "같은 폴더", folder: "개발", createdAt: "2024-05-06T07:08:11Z" }, NOW).item,
  ];
  const html = buildBookmarksHtml(items);
  assert.equal(looksLikeBookmarksHtml(html), true);
  assert.equal(looksLikeBookmarksHtml('{"app":"x"}'), false);
  const { entries } = parseBookmarksHtml(html, NOW);
  assert.deepEqual(
    entries.map((e) => [e.url, e.title, e.folder.join("/"), e.tags, e.note, e.createdAt]).sort(),
    [
      ["https://example.com/a?x=1&y=2", '따옴표 "와" <꺾쇠> & 기호', "개발/웹", ["a", "b"], "메모 둘째 줄", "2024-05-06T07:08:09.000Z"],
      ["https://example.com/b", "https://example.com/b", "", [], "", "2024-05-06T07:08:10.000Z"],
      ["https://example.com/c", "같은 폴더", "개발", [], "", "2024-05-06T07:08:11.000Z"],
    ].sort(),
  );
});
