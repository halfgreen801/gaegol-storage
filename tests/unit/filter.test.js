import assert from "node:assert/strict";
import test from "node:test";

import { countTags, countViews, filterItems, isInFolder } from "../../js/core/filter.js";
import { createItem, editItem, purgePatch, trashItem } from "../../js/core/model.js";

const T0 = Date.UTC(2026, 11, 27, 9, 0, 0);
let clock = T0;
const make = (input) => createItem(input, (clock += 1000)).item;

const frog = make({ url: "https://example.com/frog", title: "개구리 관찰 일지", folder: "자연/양서류", tags: ["관찰", "봄"] });
const react = make({ url: "https://react.dev/learn", title: "React 배우기", folder: "개발/웹", tags: ["React"], isReading: true });
const css = make({ url: "https://web.dev/css", title: "", folder: "개발/웹/CSS", note: "그리드 정리", tags: ["react"] });
const loose = make({ url: "https://ko.wikipedia.org/wiki/%EA%B0%9C%EA%B5%AC%EB%A6%AC", title: "위키" });
const gone = trashItem(make({ url: "https://old.example.com", title: "지운 글", folder: "개발" }), clock + 1000);
const items = [frog, react, css, loose, gone];
const now = clock + 5000;
const titles = (list) => list.map((i) => i.title || i.url);

test("보기 종류별 거르기", () => {
  assert.deepEqual(titles(filterItems(items, { now })), ["위키", "https://web.dev/css", "React 배우기", "개구리 관찰 일지"]);
  assert.deepEqual(titles(filterItems(items, { view: "reading", now })), ["React 배우기"]);
  assert.deepEqual(titles(filterItems(items, { view: "unfiled", now })), ["위키"]);
  assert.deepEqual(titles(filterItems(items, { view: "trash", now })), ["지운 글"]);
  assert.deepEqual(filterItems(items, { view: "trash", now: now + 31 * 86400000 }), []);
});

test("폴더는 아래 단계까지 포함한다", () => {
  assert.deepEqual(titles(filterItems(items, { folder: "개발", now })), ["https://web.dev/css", "React 배우기"]);
  assert.deepEqual(titles(filterItems(items, { folder: "개발/웹/CSS", now })), ["https://web.dev/css"]);
  assert.equal(isInFolder("개발자", "개발"), false);
  assert.equal(isInFolder("개발/웹", "개발"), true);
});

test("태그는 대소문자를 가리지 않는다", () => {
  assert.equal(filterItems(items, { tag: "REACT", now }).length, 2);
  assert.equal(filterItems(items, { tag: "봄", now }).length, 1);
});

test("찾기: 제목, 주소, 메모, 태그, 폴더를 모두 보고 낱말은 모두 맞아야 한다", () => {
  assert.deepEqual(titles(filterItems(items, { query: "개구리", now })), ["위키", "개구리 관찰 일지"]);
  assert.deepEqual(titles(filterItems(items, { query: "REACT 배우기", now })), ["React 배우기"]);
  // 낱말이 서로 다른 칸(태그와 주소)에 있어도 한 항목 안에 모두 있으면 맞는다
  assert.deepEqual(titles(filterItems(items, { query: "REACT web.dev", now })), ["https://web.dev/css"]);
  assert.deepEqual(titles(filterItems(items, { query: "그리드", now })), ["https://web.dev/css"]);
  assert.deepEqual(titles(filterItems(items, { query: "양서류", now })), ["개구리 관찰 일지"]);
  assert.deepEqual(filterItems(items, { query: "없는낱말", now }), []);
  // 풀어쓴 한글로 찾아도 맞는다
  assert.equal(filterItems(items, { query: "\u1100\u1162\u1100\u116E\u1105\u1175", now }).length, 2);
  assert.equal(filterItems(items, { query: "지운", now }).length, 0, "지운 글은 일반 목록에서 찾지 않는다");
  assert.equal(filterItems(items, { view: "trash", query: "지운", now }).length, 1);
});

test("줄 세우기", () => {
  assert.deepEqual(titles(filterItems(items, { sort: "oldest", now })), ["개구리 관찰 일지", "React 배우기", "https://web.dev/css", "위키"]);
  assert.deepEqual(titles(filterItems(items, { sort: "title", now })), ["개구리 관찰 일지", "위키", "React 배우기", "https://web.dev/css"].sort((a, b) => {
    const name = (t) => (t === "https://web.dev/css" ? "web.dev/css" : t);
    return name(a).localeCompare(name(b), "ko");
  }));
  const touched = editItem(frog, { note: "다시 봄" }, now).item;
  assert.equal(filterItems([touched, react, css], { sort: "edited", now })[0].id, frog.id);
});

test("숫자 세기", () => {
  assert.deepEqual(countViews(items, now), { all: 4, reading: 1, unfiled: 1, trash: 1 });
  assert.deepEqual(countViews(items, now + 40 * 86400000), { all: 4, reading: 1, unfiled: 1, trash: 0 });
});

test("태그 세기", () => {
  assert.deepEqual(countTags(items), [
    { tag: "React", count: 2 },
    { tag: "관찰", count: 1 },
    { tag: "봄", count: 1 },
  ]);
});

test("완전히 지운 줄은 어디에도 나오지 않고 세지도 않는다", () => {
  const purged = editItem(
    trashItem(make({ url: "https://purged.example.com", title: "완전히 지운 글", folder: "개발", tags: ["React"], isReading: true }), now - 2000),
    purgePatch(),
    now - 1000,
  ).item;
  const all = [...items, purged];
  for (const view of ["all", "reading", "unfiled", "trash"]) {
    assert.deepEqual(titles(filterItems(all, { view, now })), titles(filterItems(items, { view, now })), view);
  }
  assert.deepEqual(filterItems(all, { view: "trash", query: "deleted.invalid", now }), [], "비운 주소로 찾아도 나오지 않는다");
  assert.deepEqual(countViews(all, now), countViews(items, now));
  assert.deepEqual(countTags(all), countTags(items));
});
