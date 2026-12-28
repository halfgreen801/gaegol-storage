// 폴더 잠금에서 화면이 쓰는 규칙: 무엇을 보여도 되는가(shownState), 번호 누르기, 틀린 뒤의 기다림, 폴더를 옮길 때의 알림.

import assert from "node:assert/strict";
import test from "node:test";

import { buildBackup } from "../../js/core/backup.js";
import { countTags, countViews, filterItems } from "../../js/core/filter.js";
import { buildFolderTree, createFolder, flattenTree, folderId } from "../../js/core/folders.js";
import {
  afterWrongPin,
  coverChange,
  createLock,
  lockArea,
  lockId,
  PIN_FREE_TRIES,
  PIN_MAX,
  PIN_WAIT_MS,
  shownState,
  typePin,
} from "../../js/core/locks.js";
import { createItem, trashItem } from "../../js/core/model.js";

const T0 = Date.UTC(2026, 11, 28, 9, 0, 0);
const USER = "3f2b8c1e-5d4a-4f6b-9a7c-0e1d2c3b4a59";
const iso = (ms) => new Date(ms).toISOString();
let clock = T0;
const item = (folder, extra = {}) =>
  createItem({ url: `https://example.com/${(clock += 1)}`, title: `${folder || "없음"} 의 글 ${clock}`, folder, ...extra }, clock).item;
const row = (path, extra = {}) => ({ ...createFolder({ id: folderId(USER, path), path }, T0), dirty: 0, rev: 1, ...extra });
const folderLock = (path, extra = {}) => ({ ...createLock({ id: lockId(USER, "folder", path), kind: "folder", path }, T0), dirty: 0, rev: 1, ...extra });
const titles = (items) => items.map((it) => it.title);
const paths = (rows) => rows.map((r) => r.path);
/** 화면이 하는 그대로: 보여도 되는 것으로 폴더 나무를 만든다 */
const treeOf = (shown) => flattenTree(buildFolderTree(shown.items, shown.folders, shown.doors));

// ------------------------------------------------------------ 보여도 되는 것

test("보여도 되는 것: 잠금이 하나도 없으면 전부 그대로다", () => {
  const items = [item("개인"), item(""), trashItem(item("개인/사진"), clock + 1)];
  const folders = [row("개인"), row("개인/사진"), row("옛것", { deletedAt: iso(T0) })];
  for (const hiding of [true, false]) {
    const shown = shownState({ items, folders, area: lockArea([]), hiding });
    assert.deepEqual(shown.items, items);
    assert.deepEqual(shown.folders, folders);
    assert.deepEqual(shown.doors, []);
    assert.equal(shown.marks.size, 0);
    assert.deepEqual(shown.leftovers, []);
  }
  // 한 번만 돌 수 있는 것(Map 의 values)을 넘겨도 된다
  const map = new Map(items.map((it) => [it.id, it]));
  assert.deepEqual(shownState({ items: map.values(), folders: new Set(folders).values(), area: lockArea([]), hiding: false }).items, items);
});

test("보여도 되는 것: 가리는 중에는 잠긴 범위 안의 항목이 휴지통의 것까지 빠지고, 이웃 폴더는 그대로다", () => {
  const inside = [
    item("개인", { title: "일기", tags: ["속마음"], isReading: true }),
    item("개인/사진", { title: "여름 사진", tags: ["가족"] }),
    item("개인/사진/여름휴가", { title: "가을 사진" }),
    trashItem(item("개인", { title: "지운 일기" }), clock + 1),
    trashItem(item("개인/사진", { title: "지운 사진" }), clock + 2),
    item("일/비밀", { title: "계약서" }),
  ];
  const outside = [
    item("개인사진", { title: "이름만 비슷한 폴더의 글", tags: ["공개"] }),
    item("일", { title: "회의록", isReading: true }),
    item("일/공개", { title: "공지" }),
    item("", { title: "폴더 없는 글" }),
    trashItem(item("일", { title: "지운 회의록" }), clock + 3),
  ];
  const items = [...inside, ...outside];
  const folders = [row("개인"), row("개인/사진"), row("개인/사진/여름휴가"), row("개인사진"), row("일"), row("일/비밀"), row("일/공개"), row("일/비밀/계약")];
  const area = lockArea([folderLock("개인"), folderLock("일/비밀")]);

  const shown = shownState({ items, folders, area, hiding: true });
  assert.deepEqual(titles(shown.items), titles(outside));
  assert.deepEqual(paths(shown.folders), ["개인", "개인사진", "일", "일/비밀", "일/공개"], "문의 줄은 남고, 그 안쪽의 줄은 빠진다");
  assert.deepEqual(shown.doors, ["개인", "일/비밀"]);
  assert.deepEqual([...shown.marks], [["개인", "closed"], ["일/비밀", "closed"]]);
  assert.deepEqual(shown.leftovers, []);
  assert.ok(shown.items.every((it) => items.includes(it)) && shown.folders.every((r) => folders.includes(r)), "받은 줄 그대로다 (만들어 낸 줄이 없다)");

  // 화면이 이 결과로 만드는 것들 어디에도 안쪽의 것이 없다
  const tree = treeOf(shown);
  assert.deepEqual(
    tree.map((n) => [n.path, n.count, n.total, n.children]),
    [
      ["개인", 0, 0, 0],
      ["개인사진", 1, 1, 0],
      ["일", 1, 2, 2],
      ["일/공개", 1, 1, 0],
      ["일/비밀", 0, 0, 0],
    ],
    "문은 아래 폴더도 숫자도 없이 이름만 남고, 윗단계 폴더는 가린 항목을 세지 않는다",
  );
  assert.deepEqual(countViews(shown.items, clock), { all: 4, reading: 1, unfiled: 1, trash: 1 });
  assert.deepEqual(countTags(shown.items).map((t) => t.tag), ["공개"]);
  for (const view of ["all", "reading", "unfiled", "trash"]) {
    for (const hit of filterItems(shown.items, { view, query: "", sort: "newest", now: clock })) assert.ok(outside.includes(hit), `${view}: ${hit.title}`);
  }
  assert.deepEqual(titles(filterItems(shown.items, { view: "all", query: "사진", sort: "newest", now: clock })), ["이름만 비슷한 폴더의 글"]);
  assert.deepEqual(filterItems(shown.items, { view: "folder", folder: "개인", query: "", sort: "newest", now: clock }), []);
  assert.deepEqual(titles(filterItems(shown.items, { view: "trash", query: "", sort: "deleted", now: clock })), ["지운 회의록"]);
  const drawn = JSON.stringify([shown.items, shown.folders, tree, [...shown.marks]]);
  for (const secret of ["일기", "여름 사진", "가을 사진", "지운 사진", "계약서", "속마음", "가족", "개인/사진", "여름휴가", "일/비밀/계약"]) {
    assert.ok(!drawn.includes(secret), `가린 것이 남아 있다: ${secret}`);
  }
  // 백업에 넣어도 문의 이름까지만 들어간다
  const backup = JSON.stringify(buildBackup(shown.items, clock, shown.folders));
  assert.ok(!/일기|사진\/|계약|속마음|가족/.test(backup));
  assert.deepEqual(JSON.parse(backup).folders.map((f) => f.path), ["개인", "개인사진", "일", "일/공개", "일/비밀"]);

  // 잠금을 열면 전부 보이고, 잠근 폴더에는 열린 자물쇠 표시가 붙는다
  const open = shownState({ items, folders, area, hiding: false });
  assert.deepEqual(open.items, items);
  assert.deepEqual(open.folders, folders);
  assert.deepEqual(open.doors, ["개인", "일/비밀"]);
  assert.deepEqual([...open.marks], [["개인", "open"], ["일/비밀", "open"]]);
  assert.deepEqual(open.leftovers, []);
  assert.equal(treeOf(open).find((n) => n.path === "개인").total, 3);
});

test("보여도 되는 것: 잠근 폴더 안에 또 잠근 폴더가 있으면 문은 가장 위의 것 하나다", () => {
  const items = [item("가/나/다"), item("가")];
  const folders = [row("가"), row("가/나"), row("가/나/다")];
  const area = lockArea([folderLock("가/나"), folderLock("가")]);
  const shown = shownState({ items, folders, area, hiding: true });
  assert.deepEqual(shown.doors, ["가"]);
  assert.deepEqual([...shown.marks], [["가", "closed"]]);
  assert.deepEqual(paths(shown.folders), ["가"]);
  assert.deepEqual(shown.items, []);
  assert.deepEqual(treeOf(shown).map((n) => n.path), ["가"]);

  const open = shownState({ items, folders, area, hiding: false });
  assert.deepEqual(open.doors, ["가"]);
  assert.deepEqual([...open.marks], [["가", "open"], ["가/나", "open"]], "열려 있을 때는 안쪽에 따로 잠근 폴더에도 표시한다");
});

test("보여도 되는 것: 폴더 줄이 없는 문도 그 안에 지우지 않은 항목이 있으면 이름이 나온다", () => {
  // 폴더 줄이 아직 없거나(옛 자료), 문의 줄은 지워졌는데 아래 폴더의 항목이 남은 경우
  const items = [item("개인/사진", { title: "여름" }), item("밖")];
  const area = lockArea([folderLock("개인"), folderLock("일기장")]);
  for (const folders of [[], [row("개인", { deletedAt: iso(T0 + 5) })], [row("개인", { deletedAt: iso(T0 + 5) }), row("개인/사진")]]) {
    const shown = shownState({ items, folders, area, hiding: true });
    assert.deepEqual(shown.doors, ["개인"]);
    assert.deepEqual(shown.items, [items[1]]);
    assert.ok(shown.folders.every((r) => folders.includes(r)), "문을 그리려고 줄을 지어내지 않는다");
    assert.deepEqual(
      treeOf(shown).map((n) => [n.path, n.total, n.children]),
      [["개인", 0, 0], ["밖", 1, 0]],
    );
  }
});

test("보여도 되는 것: 폴더가 없어진 잠금은 문으로 나오지 않고, 잠금이 열려 있을 때만 '폴더가 없는 잠금'으로 알린다", () => {
  // '개인'은 휴지통으로 보내며 지웠다 (잠금은 남는다). '옛것'은 줄도 항목도 없다. '일/비밀'은 살아 있다.
  const gone = trashItem(item("개인", { title: "휴지통의 일기" }), clock + 1);
  const items = [gone, item("일/비밀"), item("일")];
  const folders = [row("개인", { deletedAt: iso(T0 + 5) }), row("일"), row("일/비밀")];
  const area = lockArea([folderLock("개인"), folderLock("옛것"), folderLock("일/비밀"), folderLock("일/비밀/지운 곳")]);

  const shown = shownState({ items, folders, area, hiding: true });
  assert.deepEqual(shown.doors, ["일/비밀"]);
  assert.deepEqual(shown.leftovers, [], "가리는 중에는 이름도 개수도 알리지 않는다");
  assert.ok(!shown.items.includes(gone), "휴지통에 있는 것도 가린다");
  assert.deepEqual(treeOf(shown).map((n) => n.path), ["일", "일/비밀"]);
  assert.ok(!JSON.stringify([shown.items, shown.folders.filter((r) => !r.deletedAt), treeOf(shown), shown.doors, [...shown.marks]]).includes("개인"));

  const open = shownState({ items, folders, area, hiding: false });
  assert.deepEqual(open.doors, ["일/비밀"]);
  assert.deepEqual(open.leftovers, ["개인", "옛것", "일/비밀/지운 곳"]);
  assert.deepEqual([...open.marks], [["일/비밀", "open"]]);
  assert.ok(open.items.includes(gone));
});

test("보여도 되는 것: 모양이 조금 다른 폴더 경로의 항목도 잠긴 범위 안이면 가린다", () => {
  // 다른 방법으로 들어온 항목 (앱은 이런 경로를 만들지 않는다)
  const odd = [item("x", { title: "끝에 빗금" }), item("x", { title: "빗금 둘" })];
  odd[0].folder = "개인/";
  odd[1].folder = "개인//사진";
  const plain = item("개인 ", { title: "이름 끝에 빈칸" });
  plain.folder = "개인 ";
  const shown = shownState({ items: [...odd, plain, { ...item(""), folder: null }], folders: [row("개인")], area: lockArea([folderLock("개인")]), hiding: true });
  assert.deepEqual(titles(shown.items).slice(0, 1), ["이름 끝에 빈칸"], "이름이 다른 폴더는 다른 폴더다");
  assert.equal(shown.items.length, 2, "폴더 칸이 비었거나 값이 없는 항목은 가리지 않는다");
});

// ------------------------------------------------------------ 번호 누르기

test("번호 누르기: 숫자는 12자리까지 붙고, 지우기는 한 자리를 지운다. 다른 글쇠는 아무 일도 하지 않는다", () => {
  let digits = "";
  for (const key of ["1", "2", "3", "4"]) digits = typePin(digits, key);
  assert.equal(digits, "1234");
  assert.equal(typePin(digits, "Backspace"), "123");
  assert.equal(typePin("", "Backspace"), "");
  assert.equal(typePin("7", "Backspace"), "");
  for (const key of ["a", "Enter", "Escape", " ", "Tab", "-", ".", "１", "٣", "12", "", "Delete", "ArrowLeft", null, undefined, 5]) {
    assert.equal(typePin(digits, key), digits, `${JSON.stringify(key)} 는 숫자 글쇠가 아니다`);
  }
  assert.equal(typePin("0", "0"), "00", "0 으로 시작해도 된다");
  const full = "9".repeat(PIN_MAX);
  assert.equal(typePin("9".repeat(PIN_MAX - 1), "9"), full);
  assert.equal(typePin(full, "1"), full, "12자리를 넘는 숫자는 받지 않는다");
  assert.equal(typePin(full, "Backspace"), "9".repeat(PIN_MAX - 1));
});

test("틀린 번호: 다섯 번까지는 바로 다시 넣을 수 있고, 그 뒤로는 틀릴 때마다 30초를 기다린다", () => {
  assert.equal(PIN_FREE_TRIES, 5);
  assert.equal(PIN_WAIT_MS, 30000);
  let state = { fails: 0, waitUntil: 0 };
  for (let n = 1; n <= 4; n += 1) {
    state = afterWrongPin(state.fails, T0 + n);
    assert.deepEqual(state, { fails: n, waitUntil: 0 }, `${n}번째`);
  }
  state = afterWrongPin(state.fails, T0 + 100);
  assert.deepEqual(state, { fails: 5, waitUntil: T0 + 100 + 30000 }, "다섯 번째로 틀리면 기다림이 시작된다");
  state = afterWrongPin(state.fails, T0 + 50000);
  assert.deepEqual(state, { fails: 6, waitUntil: T0 + 50000 + 30000 }, "그 뒤로는 틀릴 때마다 다시 기다린다");
  assert.deepEqual(afterWrongPin(undefined, T0), { fails: 1, waitUntil: 0 });
});

// ------------------------------------------------------------ 폴더를 옮길 때 잠긴 범위를 넘나드는가

test("폴더 옮기기: 잠긴 범위 밖으로 나오는지, 안으로 들어가는지, 전에 잠근 이름의 자리에 들어가는지 알려 준다", () => {
  const area = lockArea([folderLock("개인"), folderLock("개인/사진"), folderLock("일/비밀"), folderLock("옛 잠금")]);
  const change = (from, to) => coverChange(area, { from, to });

  // 밖으로: 윗단계의 잠금에만 덮여 있던 폴더
  assert.equal(change("개인/메모", "메모"), "out");
  assert.equal(change("개인/메모", "일/메모"), "out");
  assert.equal(change("일/비밀/계약", "계약"), "out");
  // 스스로 잠근 폴더는 잠금이 따라가므로 어디로 가도 잠긴 채다
  assert.equal(change("개인", "새 이름"), "");
  assert.equal(change("개인/사진", "사진"), "", "안쪽에 따로 잠근 폴더는 꺼내도 잠겨 있다");
  assert.equal(change("일/비밀", "일/숨김"), "");
  // 잠긴 범위 안에서 안으로, 밖에서 밖으로
  assert.equal(change("개인/메모", "개인/사진/메모"), "");
  assert.equal(change("개인/메모", "일/비밀/메모"), "");
  assert.equal(change("공개", "일/공개"), "");
  assert.equal(change("일", "업무"), "", "잠근 폴더를 품은 폴더");
  // 안으로
  assert.equal(change("공개", "개인/공개"), "in");
  assert.equal(change("일/공개", "일/비밀/공개"), "in");
  assert.equal(change("일", "개인/일"), "in");
  // 폴더가 없어진 잠금의 자리에 들어간다 (이름을 그렇게 바꾸거나, 그 이름인 채로 그 자리로 옮기거나)
  assert.equal(change("공개", "옛 잠금"), "same-name");
  assert.equal(change("개인/메모", "옛 잠금"), "", "잠긴 범위에서 잠긴 범위로");
  assert.equal(change("공개", "옛 잠금/공개"), "in");
  // 새로 만들기 (from 이 없다)
  assert.equal(coverChange(area, { to: "옛 잠금" }), "same-name");
  assert.equal(coverChange(area, { to: "새 폴더" }), "");
  assert.equal(coverChange(area, { to: "개인/새 폴더" }), "in");
  assert.equal(coverChange(area, { from: "", to: "옛 잠금" }), "same-name");
  // 잠금이 없으면 늘 그대로
  assert.equal(coverChange(lockArea([]), { from: "개인/메모", to: "메모" }), "");
});
