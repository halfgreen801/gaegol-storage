import assert from "node:assert/strict";
import test from "node:test";

import {
  cleanFolder,
  cleanNote,
  cleanTags,
  cleanTitle,
  createItem,
  cut,
  editItem,
  findProblem,
  fromRow,
  isInTrash,
  LIMITS,
  newId,
  nextEditedAt,
  restoreItem,
  toRow,
  trashItem,
} from "../../js/core/model.js";

const T0 = Date.UTC(2026, 11, 27, 9, 0, 0);
const iso = (ms) => new Date(ms).toISOString();

test("글자 다듬기", () => {
  assert.equal(cleanTitle("  여러   칸\n 제목\t "), "여러 칸 제목");
  assert.equal(cleanTitle(null), "");
  assert.equal(Array.from(cleanTitle("가".repeat(400))).length, LIMITS.title);
  assert.equal(cleanNote("첫 줄\r\n둘째 줄\u0000 "), "첫 줄\n둘째 줄");
  // 이모지(2칸짜리 글자)가 반으로 잘리지 않는다
  assert.equal(cut("😀😀😀", 2), "😀😀");
  // 풀어쓴 한글(자모 조합)을 한 글자로 합친다
  assert.equal(cleanTitle("\u1100\u1161"), "가");
});

test("폴더 다듬기", () => {
  assert.equal(cleanFolder(" 개발 / 웹 //  "), "개발/웹");
  assert.equal(cleanFolder("/"), "");
  assert.equal(cleanFolder(undefined), "");
  const long = cleanFolder("가".repeat(150) + "/" + "나".repeat(150));
  assert.ok(Array.from(long).length <= LIMITS.folder);
  assert.ok(!long.endsWith("/"));
});

test("태그 다듬기", () => {
  assert.deepEqual(cleanTags("독서, #개발,독서 ,  , React,react"), ["독서", "개발", "React"]);
  assert.deepEqual(cleanTags(["  읽을 것 ", "#메모"]), ["읽을 것", "메모"]);
  assert.equal(cleanTags(Array.from({ length: 40 }, (_, i) => `t${i}`)).length, LIMITS.tags);
  assert.equal(Array.from(cleanTags(["가".repeat(80)])[0]).length, LIMITS.tag);
});

test("새 항목 만들기", () => {
  const made = createItem({ url: "example.com/a?utm_source=x", title: " 제목 ", tags: "a, b", isReading: true }, T0);
  assert.equal(made.ok, true);
  const item = made.item;
  assert.equal(item.url, "https://example.com/a");
  assert.equal(item.title, "제목");
  assert.deepEqual(item.tags, ["a", "b"]);
  assert.equal(item.isReading, true);
  assert.equal(item.readingAt, iso(T0));
  assert.equal(item.createdAt, iso(T0));
  assert.equal(item.editedAt, iso(T0));
  assert.equal(item.deletedAt, null);
  assert.equal(item.dirty, 1);
  assert.equal(item.rev, 0);
  assert.match(item.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(findProblem(item), null);

  assert.deepEqual(createItem({ url: "javascript:alert(1)" }, T0), { ok: false, reason: "scheme" });
  assert.equal(createItem({ url: "example.com", createdAt: "2020-01-02T03:04:05Z" }, T0).item.createdAt, "2020-01-02T03:04:05.000Z");
});

test("식별자는 crypto.randomUUID 가 없어도 만들어진다", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis.crypto, "randomUUID");
  Object.defineProperty(globalThis.crypto, "randomUUID", { value: undefined, configurable: true });
  try {
    const id = newId();
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.notEqual(id, newId());
  } finally {
    if (original) Object.defineProperty(globalThis.crypto, "randomUUID", original);
    else delete globalThis.crypto.randomUUID;
  }
});

test("고치기: 넘긴 칸만 바뀌고 고친 시각이 뒤로 가지 않는다", () => {
  const item = createItem({ url: "example.com", title: "처음", folder: "a" }, T0).item;
  const synced = { ...item, dirty: 0, rev: 7, syncError: "예전 오류" };

  const edited = editItem(synced, { title: "바뀜" }, T0 + 5000).item;
  assert.equal(edited.title, "바뀜");
  assert.equal(edited.folder, "a");
  assert.equal(edited.editedAt, iso(T0 + 5000));
  assert.equal(edited.dirty, 1);
  assert.equal(edited.syncError, null);
  assert.equal(edited.rev, 7);
  assert.equal(synced.title, "처음", "원래 항목은 그대로");

  // 기기 시계가 뒤처져 있어도 직전 수정보다 나중으로 기록된다
  const behind = editItem(edited, { title: "또 바뀜" }, T0 - 60000).item;
  assert.equal(behind.editedAt, iso(T0 + 5001));
  assert.equal(nextEditedAt(null, T0), iso(T0));

  assert.deepEqual(editItem(item, { url: "data:x" }, T0), { ok: false, reason: "scheme" });
});

test("읽을거리 표시를 켜고 끌 때의 시각", () => {
  const item = createItem({ url: "example.com" }, T0).item;
  const on = editItem(item, { isReading: true }, T0 + 1000).item;
  assert.equal(on.readingAt, iso(T0 + 1000));
  // 이미 켜진 것을 다시 켜도 시각은 그대로
  assert.equal(editItem(on, { isReading: true, title: "x" }, T0 + 2000).item.readingAt, iso(T0 + 1000));
  const off = editItem(on, { isReading: false }, T0 + 3000).item;
  assert.equal(off.isReading, false);
  assert.equal(off.readingAt, null);
});

test("지우기와 되살리기, 휴지통 기간", () => {
  const item = createItem({ url: "example.com" }, T0).item;
  const gone = trashItem(item, T0 + 1000);
  assert.equal(gone.deletedAt, iso(T0 + 1000));
  assert.equal(gone.dirty, 1);
  assert.equal(isInTrash(gone, T0 + 29 * 86400000), true);
  assert.equal(isInTrash(gone, T0 + 31 * 86400000), false);
  assert.equal(isInTrash(item, T0), false);
  const back = restoreItem(gone, T0 + 2000);
  assert.equal(back.deletedAt, null);
  assert.equal(back.editedAt, iso(T0 + 2000));
});

test("서버 모양으로 바꾸기와 되돌리기", () => {
  const item = createItem({ url: "example.com/a", title: "t", note: "n", folder: "f/g", tags: ["x"], isReading: true }, T0).item;
  const row = toRow(item);
  assert.deepEqual(Object.keys(row).sort(), [
    "created_at", "deleted_at", "edited_at", "folder", "id", "is_reading",
    "note", "reading_at", "source", "tags", "title", "url",
  ]);
  const back = fromRow({ ...row, rev: 12, updated_at: "2026-12-27T09:00:01.123456+00:00", edited_at: "2026-12-27T09:00:00+00:00" });
  assert.equal(back.rev, 12);
  assert.equal(back.dirty, 0);
  assert.equal(back.updatedAt, "2026-12-27T09:00:01.123Z");
  assert.equal(back.editedAt, iso(T0));
  assert.deepEqual({ ...back, rev: 0, updatedAt: null, dirty: 1 }, item);
});

test("서버가 거절할 내용을 미리 찾는다", () => {
  const item = createItem({ url: "example.com" }, T0).item;
  assert.equal(findProblem(item), null);
  assert.match(findProblem({ ...item, title: "가".repeat(301) }), /제목/);
  assert.match(findProblem({ ...item, url: "" }), /주소/);
  assert.match(findProblem({ ...item, tags: Array(21).fill("t") }), /태그/);
  assert.match(findProblem({ ...item, editedAt: "엉터리" }), /날짜/);
});
