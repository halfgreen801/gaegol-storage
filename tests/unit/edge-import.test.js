// Edge 의 '즐겨찾기 내보내기' 파일을 한 번 가져오면 폴더 나무와 링크가 그대로 들어오는지 확인한다.
// 파일의 모양은 tests/fixtures/edge-favorites.js 가 Edge(Chromium)의 내보내기 코드와 같게 만든다.

import assert from "node:assert/strict";
import test from "node:test";

import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

import { parseBookmarksHtml } from "../../js/core/bookmarks-html.js";
import { buildFolderTree, flattenTree, liveFolders, planRestore } from "../../js/core/folders.js";
import { planImport } from "../../js/core/importer.js";
import { createItem, LIMITS } from "../../js/core/model.js";
import { openStore } from "../../js/core/store.js";
import { edgeFile, edgeLarge, edgeSample, fakeIcon, folder, link, LONG_NAMES } from "../fixtures/edge-favorites.js";

globalThis.IDBKeyRange = IDBKeyRange;

const NOW = Date.UTC(2026, 11, 28, 9, 0, 0);
const size = (text) => Array.from(text).length;
const LONG = LONG_NAMES.map((_, n) => LONG_NAMES.slice(0, n + 1).join("/"));

test("Edge 가 내보낸 파일 읽기: 폴더 단계, 빈 폴더, 즐겨찾기 모음, 맨 위에 이어 적힌 '기타 즐겨찾기'", () => {
  const text = edgeSample();
  assert.ok(text.includes("\r\n"), "윈도우의 줄 끝");
  const { entries, folders, toolbar } = parseBookmarksHtml(text, NOW);

  assert.deepEqual(toolbar, ["즐겨찾기 모음"]);
  assert.deepEqual(folders, [
    ["즐겨찾기 모음"],
    ["즐겨찾기 모음", "개발"],
    ["즐겨찾기 모음", "개발", "웹"],
    ["즐겨찾기 모음", "개발", "웹", "깊은 곳"],
    ["즐겨찾기 모음", "개발", "웹", "깊은 곳", "더 깊은 곳"],
    ["즐겨찾기 모음", "개발", "빈 폴더"],
    ["즐겨찾기 모음", "읽을거리/나중에"],
    ["즐겨찾기 모음", `Q&A <모음> 'x' "y"`],
    ...LONG_NAMES.map((_, n) => ["즐겨찾기 모음", ...LONG_NAMES.slice(0, n + 1)]),
    ["쇼핑"],
    ["기타의 빈 폴더"],
  ]);

  assert.deepEqual(
    entries.map((e) => [e.title, e.folder.join(" > ")]),
    [
      ["네이버", "즐겨찾기 모음"],
      ["설정", "즐겨찾기 모음"],
      ["번역 단추", "즐겨찾기 모음"],
      ["MDN Web Docs", "즐겨찾기 모음 > 개발"],
      [`React – 'Hooks' & "State" <가이드>`, "즐겨찾기 모음 > 개발"],
      ["CSS 그리드", "즐겨찾기 모음 > 개발 > 웹"],
      ["아주 깊이 든 글", "즐겨찾기 모음 > 개발 > 웹 > 깊은 곳 > 더 깊은 곳"],
      ["네이버 (겹침)", "즐겨찾기 모음 > 읽을거리/나중에"],
      ["개구리 - 위키백과", "즐겨찾기 모음 > 읽을거리/나중에"],
      ["스택 오버플로", `즐겨찾기 모음 > Q&A <모음> 'x' "y"`],
      ["경로가 한도에 드는 글", ["즐겨찾기 모음", ...LONG_NAMES.slice(0, 4)].join(" > ")],
      ["경로가 넘치는 글", ["즐겨찾기 모음", ...LONG_NAMES].join(" > ")],
      // '기타 즐겨찾기' 안의 것은 폴더 이름 없이 맨 위에 적혀 있다
      ["기타에 그냥 둔 글", ""],
      ["내 컴퓨터의 문서", ""],
      ["옛 자료실", ""],
      ["CSS 그리드 (겹침)", "쇼핑"],
      ["장바구니", "쇼핑"],
    ],
  );
  // 주소의 & 는 그대로 적혀 있고, 큰 아이콘(6만 자)이 붙은 줄도 온전히 읽는다
  assert.equal(entries[4].url, "https://react.dev/learn?a=1&b=2");
  assert.deepEqual([entries[3].url, entries[3].createdAt], ["https://developer.mozilla.org/ko/", "2023-03-28T10:40:10.000Z"]);
  assert.ok(!JSON.stringify(entries).includes("base64"), "아이콘은 가져오지 않는다");

  // 줄 끝이 \n 인 파일(맥에서 내보낸 것)도 똑같이 읽는다
  assert.deepEqual(parseBookmarksHtml(edgeSample({ newline: "\n" }), NOW), { entries, folders, toolbar });
});

test("'기타 즐겨찾기'가 제 이름의 폴더로 적힌 파일도, 즐겨찾기 모음의 이름이 다른 파일도 읽는다", () => {
  const text = edgeFile(
    [link("막대의 글", "https://example.com/bar")],
    [folder("기타 즐겨찾기", [link("기타의 글", "https://example.com/other"), folder("기타의 빈 폴더", [])])],
    { barTitle: "Favorites bar" },
  );
  const { entries, folders, toolbar } = parseBookmarksHtml(text, NOW);
  assert.deepEqual(toolbar, ["Favorites bar"]);
  assert.deepEqual(folders, [["Favorites bar"], ["기타 즐겨찾기"], ["기타 즐겨찾기", "기타의 빈 폴더"]]);
  assert.deepEqual(entries.map((e) => [e.title, e.folder]), [
    ["막대의 글", ["Favorites bar"]],
    ["기타의 글", ["기타 즐겨찾기"]],
  ]);

  // 즐겨찾기 모음 표시가 없는 파일 (Safari 등)
  const plain = parseBookmarksHtml(`<DL><p><DT><H3>여행</H3><DL><p><DT><A HREF="https://example.com/">글</A></DL><p></DL><p>`, NOW);
  assert.equal(plain.toolbar, null);
  assert.deepEqual(plain.folders, [["여행"]]);
  // 맨 위가 아닌 곳의 표시는 즐겨찾기 모음으로 보지 않는다
  const inner = parseBookmarksHtml(`<DL><p><DT><H3>가</H3><DL><p><DT><H3 PERSONAL_TOOLBAR_FOLDER="true">나</H3><DL><p></DL><p></DL><p></DL><p>`, NOW);
  assert.equal(inner.toolbar, null);
});

test("가져오기 준비: Edge 의 폴더 나무와 링크가 그대로 들어가고, 뺀 것은 까닭별로 센다", () => {
  const { entries, folders } = parseBookmarksHtml(edgeSample(), NOW);
  const plan = planImport([], entries, { nowMs: NOW, folders });

  assert.equal(plan.items.length, 11);
  assert.equal(plan.duplicates, 0);
  assert.equal(plan.repeated, 2, "두 폴더에 든 같은 주소 (네이버, CSS 그리드)는 먼저 나온 것 하나만 넣는다");
  assert.equal(plan.invalid, 4, "edge://, javascript:, file:///, ftp://");

  const cut = plan.folders.at(-3);
  assert.deepEqual(plan.folders, [
    "즐겨찾기 모음",
    "즐겨찾기 모음/개발",
    "즐겨찾기 모음/개발/웹",
    "즐겨찾기 모음/개발/웹/깊은 곳",
    "즐겨찾기 모음/개발/웹/깊은 곳/더 깊은 곳",
    "즐겨찾기 모음/개발/빈 폴더",
    // 이름 안의 빗금은 '-' 로 바뀐다 (두 단계로 갈라지지 않는다)
    "즐겨찾기 모음/읽을거리-나중에",
    `즐겨찾기 모음/Q&A <모음> 'x' "y"`,
    ...LONG.slice(0, 4).map((path) => "즐겨찾기 모음/" + path),
    cut,
    "쇼핑",
    "기타의 빈 폴더",
  ]);
  // 경로가 200자를 넘는 폴더: 넘치는 단계의 이름이 남은 자리만큼 줄어든다
  assert.equal(size("즐겨찾기 모음/" + LONG[3]), 191);
  assert.equal(size(cut), LIMITS.folder);
  assert.equal(cut, "즐겨찾기 모음/" + LONG[3] + "/5단계 마마마마");
  assert.equal(plan.shortened, 1);

  assert.deepEqual(
    plan.items.map((item) => [item.title, item.folder]),
    [
      ["네이버", "즐겨찾기 모음"],
      ["MDN Web Docs", "즐겨찾기 모음/개발"],
      [`React – 'Hooks' & "State" <가이드>`, "즐겨찾기 모음/개발"],
      ["CSS 그리드", "즐겨찾기 모음/개발/웹"],
      ["아주 깊이 든 글", "즐겨찾기 모음/개발/웹/깊은 곳/더 깊은 곳"],
      ["개구리 - 위키백과", "즐겨찾기 모음/읽을거리-나중에"],
      ["스택 오버플로", `즐겨찾기 모음/Q&A <모음> 'x' "y"`],
      ["경로가 한도에 드는 글", "즐겨찾기 모음/" + LONG[3]],
      ["경로가 넘치는 글", cut],
      ["기타에 그냥 둔 글", ""],
      ["장바구니", "쇼핑"],
    ],
  );
  assert.ok(plan.items.every((item) => item.source === "import" && item.dirty === 1));
  assert.equal(plan.items[0].createdAt, "2023-03-28T10:40:01.000Z", "Edge 에 저장한 날짜가 남는다");
  // 항목이 들어갈 폴더는 모두 폴더 목록에 있다
  for (const item of plan.items) assert.ok(!item.folder || plan.folders.includes(item.folder), item.folder);

  // 보관함에 이미 있는 주소는 따로 센다
  const existing = [createItem({ url: "https://naver.com/" }, NOW).item];
  const again = planImport(existing, entries, { nowMs: NOW, folders });
  assert.deepEqual([again.items.length, again.duplicates, again.repeated, again.invalid], [10, 2, 1, 4]);
  assert.deepEqual(again.folders, plan.folders, "넣을 링크가 없는 폴더도 만든다");
});

test("가져오기 준비: '넣을 폴더' 아래에 넣기와 '즐겨찾기 모음' 폴더 풀기", () => {
  const { entries, folders, toolbar } = parseBookmarksHtml(edgeSample(), NOW);
  const where = (plan) => Object.fromEntries(plan.items.map((item) => [item.title, item.folder]));

  const under = planImport([], entries, { nowMs: NOW, folders, prefix: "Edge" });
  assert.ok(under.folders.every((path) => path.startsWith("Edge/")));
  assert.ok(under.folders.includes("Edge/즐겨찾기 모음/개발/빈 폴더") && under.folders.includes("Edge/기타의 빈 폴더"));
  assert.equal(where(under)["기타에 그냥 둔 글"], "Edge", "폴더 없이 있던 링크는 '넣을 폴더'에 바로 들어간다");
  assert.equal(where(under)["네이버"], "Edge/즐겨찾기 모음");
  assert.ok(under.folders.every((path) => size(path) <= LIMITS.folder));
  assert.equal(under.shortened, 1);

  // 즐겨찾기 모음을 풀면 그 폴더는 만들지 않고, 그 안의 것이 한 단계 위로 온다. '기타 즐겨찾기'의 것은 그대로다.
  const flat = planImport([], entries, { nowMs: NOW, folders, unwrap: toolbar });
  assert.deepEqual(flat.folders.slice(0, 7), ["개발", "개발/웹", "개발/웹/깊은 곳", "개발/웹/깊은 곳/더 깊은 곳", "개발/빈 폴더", "읽을거리-나중에", `Q&A <모음> 'x' "y"`]);
  assert.ok(!flat.folders.some((path) => path.includes("즐겨찾기 모음")));
  assert.deepEqual(flat.folders.slice(-2), ["쇼핑", "기타의 빈 폴더"]);
  assert.equal(where(flat)["네이버"], "", "즐겨찾기 모음에 바로 있던 링크는 폴더 없이 들어간다");
  assert.equal(where(flat)["MDN Web Docs"], "개발");
  assert.equal(where(flat)["장바구니"], "쇼핑");
  assert.equal(flat.items.length, 11);

  // 둘을 함께 쓰면 '넣을 폴더' 바로 아래에 풀린다
  const both = planImport([], entries, { nowMs: NOW, folders, prefix: "Edge", unwrap: toolbar });
  assert.equal(where(both)["네이버"], "Edge");
  assert.equal(where(both)["MDN Web Docs"], "Edge/개발");
  assert.ok(both.folders.includes("Edge/개발/빈 폴더") && both.folders.includes("Edge"));

  // 폴더만 다시 계산할 수 있다 (가져오기 창에서 '넣을 폴더'를 고칠 때마다 쓴다)
  assert.deepEqual(planImport([], [], { folders, prefix: "Edge", unwrap: toolbar }).folders, both.folders);
});

test("가져온 것을 보관소에 적으면 Edge 의 폴더 나무가 빈 폴더까지 그대로 생긴다", async () => {
  const store = await openStore("user-1", { idb: new IDBFactory() });
  const { entries, folders, toolbar } = parseBookmarksHtml(edgeSample(), NOW);
  const plan = planImport([], entries, { nowMs: NOW, folders, unwrap: toolbar });
  const state = { items: await store.all(), folders: await store.folders.all() };
  const restore = planRestore(state, plan.folders.map((path) => ({ path, sortOrder: null }))).folders;
  const written = await store.applyPlan({ newItems: plan.items, folders: restore }, NOW);
  assert.equal(written.items.length, 11);
  assert.equal(written.folders.length, 14, "즐겨찾기 모음을 뺀 폴더 열넷");

  const rows = await store.folders.all();
  assert.deepEqual([...liveFolders(rows).keys()].sort(), [...plan.folders].sort(), "파일의 폴더가 모두 폴더 줄로 생긴다");
  assert.ok(rows.every((row) => row.sortOrder === null), "순서는 정하지 않는다 (가나다순으로 보인다)");

  const tree = flattenTree(buildFolderTree(await store.all(), rows));
  const shown = Object.fromEntries(tree.map((node) => [node.path, node.total]));
  assert.equal(shown["개발"], 4, "아래 단계의 것까지 센다");
  assert.equal(shown["개발/웹"], 2);
  assert.equal(shown["개발/빈 폴더"], 0);
  assert.equal(shown["기타의 빈 폴더"], 0);
  assert.equal(shown["읽을거리-나중에"], 1);
  assert.equal(shown["쇼핑"], 1);
  assert.equal(tree.length, 14);

  // 같은 파일을 다시 가져오면 넣을 것도 만들 폴더도 없다
  const again = planImport(await store.all(), entries, { nowMs: NOW, folders, unwrap: toolbar });
  assert.deepEqual([again.items.length, again.duplicates, again.repeated, again.invalid], [0, 13, 0, 4]);
  const nothing = planRestore({ items: await store.all(), folders: await store.folders.all() }, again.folders.map((path) => ({ path, sortOrder: null })));
  assert.deepEqual(nothing.folders, []);
  store.close();
});

test("링크 5,000개에 아이콘까지 든 파일도 금방 읽고 준비한다", () => {
  const text = edgeLarge({ total: 5000, folders: 50 });
  assert.ok(text.length > 4000000, `파일 크기 ${text.length}`);
  const started = Date.now();
  const { entries, folders, toolbar } = parseBookmarksHtml(text, NOW);
  const plan = planImport([], entries, { nowMs: NOW, folders });
  const ms = Date.now() - started;
  assert.ok(ms < 3000, `읽고 준비하는 데 ${ms}ms`);

  assert.equal(entries.length, 5000);
  assert.deepEqual([plan.items.length, plan.duplicates, plan.repeated, plan.invalid, plan.shortened], [5000, 0, 0, 0, 0]);
  assert.deepEqual(toolbar, ["즐겨찾기 모음"]);
  // 즐겨찾기 모음 + 묶음 50개 + 그 가운데 열 묶음의 '하위'
  assert.equal(plan.folders.length, 61);
  assert.equal(new Set(plan.items.map((item) => item.url)).size, 5000);
  assert.equal(new Set(plan.items.map((item) => item.folder)).size, 50);
  assert.equal(plan.items[0].title, "글 00001 & 제목");
  assert.equal(plan.items[0].folder, "즐겨찾기 모음/묶음 01/하위");
});

test("시험용 파일이 Edge 의 내보내기 모양을 지킨다", () => {
  const text = edgeFile([link(`"따옴표" & <꺾쇠> '작은따옴표'`, 'https://example.com/?q="x"&y=1', { added: 1700000000, icon: fakeIcon(8) })], [folder("빈 폴더", [])]);
  assert.deepEqual(text.split("\r\n"), [
    "<!DOCTYPE NETSCAPE-Bookmark-file-1>",
    "<!-- This is an automatically generated file.",
    "     It will be read and overwritten.",
    "     DO NOT EDIT! -->",
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    "<TITLE>Bookmarks</TITLE>",
    "<H1>Bookmarks</H1>",
    "<DL><p>",
    '    <DT><H3 ADD_DATE="1650000000" LAST_MODIFIED="1700000000" PERSONAL_TOOLBAR_FOLDER="true">즐겨찾기 모음</H3>',
    "    <DL><p>",
    '        <DT><A HREF="https://example.com/?q=&quot;x&quot;&y=1" ADD_DATE="1700000000" ICON="data:image/png;base64,AHOVcjqx">&quot;따옴표&quot; &amp; &lt;꺾쇠&gt; &#39;작은따옴표&#39;</A>',
    "    </DL><p>",
    '    <DT><H3 ADD_DATE="1680000000" LAST_MODIFIED="1700000000">빈 폴더</H3>',
    "    <DL><p>",
    "    </DL><p>",
    "</DL><p>",
    "",
  ]);
  const { entries } = parseBookmarksHtml(text, NOW);
  assert.deepEqual([entries[0].url, entries[0].title], ['https://example.com/?q="x"&y=1', `"따옴표" & <꺾쇠> '작은따옴표'`]);
});
