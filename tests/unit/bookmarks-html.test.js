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

test("가져오기 준비: 겹치는 주소와 웹 주소가 아닌 것을 뺀다", () => {
  const { entries } = parseBookmarksHtml(EDGE, NOW);
  const existing = [
    createItem({ url: "https://react.dev" }, NOW).item,
    trashItem(createItem({ url: "https://news.example.org/2" }, NOW).item, NOW),
  ];
  const plan = planImport(existing, entries, { prefix: "Edge", nowMs: NOW });
  assert.equal(plan.invalid, 2, "javascript: 와 edge: 주소");
  assert.equal(plan.duplicates, 2, "이미 있는 React, 파일 안에서 겹치는 글");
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
