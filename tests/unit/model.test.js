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
  isPurged,
  LIMITS,
  newId,
  nextEditedAt,
  PURGED_AT,
  PURGED_URL,
  purgeIfDeleted,
  purgePatch,
  restoreIfDeleted,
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

test("완전히 지우기: 내용을 모두 비우고, 휴지통 기간이 한참 지난 항목으로 만든다", () => {
  const item = createItem(
    { url: "https://example.com/secret", title: "남기고 싶지 않은 글", note: "메모", folder: "개발/웹", tags: ["a", "b"], isReading: true },
    T0,
  ).item;
  const trashed = trashItem(item, T0 + 1000);
  const result = editItem(trashed, purgePatch(), T0 + 2000);
  assert.equal(result.ok, true, "비울 때 적는 주소는 앱이 받아들이는 웹 주소다");
  const purged = result.item;

  assert.equal(purged.url, PURGED_URL);
  assert.equal(purged.title, "");
  assert.equal(purged.note, "");
  assert.equal(purged.folder, "");
  assert.deepEqual(purged.tags, []);
  assert.equal(purged.isReading, false);
  assert.equal(purged.readingAt, null);
  assert.equal(purged.deletedAt, PURGED_AT);
  assert.ok(!JSON.stringify(purged).includes("secret") && !JSON.stringify(purged).includes("남기고"), "앞의 내용은 어디에도 남지 않는다");

  assert.equal(purged.id, item.id, "같은 줄이다 (새 줄을 만들지 않는다)");
  assert.equal(purged.dirty, 1, "서버에 올릴 변경이다");
  assert.ok(purged.editedAt > trashed.editedAt, "지운 것보다 나중에 고친 것으로 적혀 다른 기기에서도 이긴다");

  assert.equal(isPurged(purged), true);
  assert.equal(isInTrash(purged, T0 + 3000), false, "휴지통에 보이지 않는다");
  assert.equal(findProblem(purged), null, "서버 제약에 걸리지 않는다");
});

test("완전히 지운 줄의 표시는 바뀌지 않는다 (다른 기기와 이미 적힌 줄이 이 값으로 알아본다)", () => {
  assert.equal(PURGED_AT, "1970-01-01T00:00:00.000Z");
  assert.equal(PURGED_URL, "https://deleted.invalid/");
  assert.deepEqual(purgePatch(), {
    url: "https://deleted.invalid/",
    title: "",
    note: "",
    folder: "",
    tags: [],
    isReading: false,
    deletedAt: "1970-01-01T00:00:00.000Z",
  });
});

test("완전히 지운 줄 알아보기: 서버를 거쳐 와도 알아보고, 그냥 지운 항목과는 가린다", () => {
  const item = createItem({ url: "https://example.com/a", title: "글" }, T0).item;
  const purged = editItem(trashItem(item, T0 + 1000), purgePatch(), T0 + 2000).item;
  // 서버는 때를 다른 모양의 글자로 돌려준다
  const back = fromRow({ ...toRow(purged), deleted_at: "1970-01-01T00:00:00+00:00", rev: 9, updated_at: iso(T0 + 3000) });
  assert.equal(isPurged(back), true);

  assert.equal(isPurged(item), false);
  assert.equal(isPurged(trashItem(item, T0 + 1000)), false, "휴지통에 있는 항목");
  assert.equal(isPurged(trashItem(item, T0 - 400 * 86400000)), false, "오래전에 지워 휴지통에서 사라진 항목 (내용이 남아 있다)");
  // 옛 판의 앱이 완전히 지운 줄을 되살렸다면 그것은 살아 있는 항목이다
  assert.equal(isPurged(restoreItem(purged, T0 + 4000)), false);
  // 지운 때만 같고 내용이 남아 있는 줄은 완전히 지운 줄이 아니다. 다시 비울 수 있어야 한다.
  const half = { ...trashItem(item, T0 + 1000), deletedAt: PURGED_AT };
  assert.equal(isPurged(half), false);
  assert.deepEqual(purgeIfDeleted(half), purgePatch());
});

test("완전히 지우기는 적는 순간에 지워져 있는 항목만 비운다", () => {
  const item = createItem({ url: "https://example.com/a", title: "글" }, T0).item;
  const trashed = trashItem(item, T0 + 1000);
  assert.equal(purgeIfDeleted(item), null, "살아 있는 항목 (그 사이 되살린 것)");
  assert.deepEqual(purgeIfDeleted(trashed), purgePatch());
  assert.deepEqual(purgeIfDeleted(trashItem(item, T0 - 400 * 86400000)), purgePatch(), "휴지통 기간이 지난 것도 비운다");
  assert.equal(purgeIfDeleted(editItem(trashed, purgePatch(), T0 + 2000).item), null, "이미 비운 것은 다시 적지 않는다");
});

test("되살리기는 지워져 있는 항목만 되살리고, 완전히 지운 줄은 건드리지 않는다", () => {
  const item = createItem({ url: "https://example.com/a", title: "글" }, T0).item;
  const trashed = trashItem(item, T0 + 1000);
  assert.equal(restoreIfDeleted(item), null, "살아 있는 항목");
  assert.deepEqual(restoreIfDeleted(trashed), { deletedAt: null });
  // '실행 취소'를 누르기 전에 다른 기기에서 휴지통을 비웠다. 지운 표시만 걷으면 주소도 제목도 없는 빈 항목이 살아난다.
  assert.equal(restoreIfDeleted(editItem(trashed, purgePatch(), T0 + 2000).item), null);
});
