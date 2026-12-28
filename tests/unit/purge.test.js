// 완전히 지우기(휴지통 비우기)가 기기 안 보관소에 어떻게 적히는지 확인한다.
// 규칙은 js/core/model.js 의 PURGED_AT 에 있다.

import assert from "node:assert/strict";
import test from "node:test";

import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

import { buildFolderTree, flattenTree } from "../../js/core/folders.js";
import { planImport } from "../../js/core/importer.js";
import { createItem, isPurged, PURGED_AT, PURGED_URL, purgeIfDeleted, restoreIfDeleted, toRow } from "../../js/core/model.js";
import { openStore } from "../../js/core/store.js";

globalThis.IDBKeyRange = IDBKeyRange;

const T0 = Date.UTC(2026, 11, 27, 9, 0, 0);
const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString();
const fresh = () => openStore("user-1", { idb: new IDBFactory() });
const make = (url, extra = {}, t = T0) => createItem({ url, title: url, ...extra }, t).item;
const purge = (store, ids, nowMs) => store.patchLocal(ids.map((id) => ({ id, patch: purgeIfDeleted })), nowMs);

test("휴지통 비우기: 지운 항목은 비우고, 살아 있는 항목과 그 사이 되살린 항목은 그대로 둔다", async () => {
  const store = await fresh();
  const live = make("https://live.example/", { folder: "개발" });
  const gone = make("https://gone.example/", { folder: "개발/웹", note: "메모", tags: ["a"], isReading: true });
  const back = make("https://back.example/", { note: "되살린 글" });
  const old = make("https://old.example/", { note: "오래전에 지운 글" });
  await store.putLocal([live, gone, back, old]);
  await store.patchLocal([{ id: gone.id, patch: { deletedAt: iso(T0 + 1000) } }, { id: back.id, patch: { deletedAt: iso(T0 + 1000) } }], T0 + 1000);
  // 휴지통 기간(30일)이 지나 화면에는 보이지 않는 것
  await store.patchLocal([{ id: old.id, patch: { deletedAt: iso(T0 - 40 * DAY) } }], T0 - 40 * DAY);

  // 화면은 '휴지통에 둘이 있다'고 알고 있다. 확인 창이 떠 있는 사이 하나를 되살렸다 (다른 창이나 다른 기기에서).
  await store.patchLocal([{ id: back.id, patch: { deletedAt: null } }], T0 + 2000);

  const changed = await purge(store, [live.id, gone.id, back.id, old.id], T0 + 3000);
  assert.deepEqual(changed.map((item) => item.id).sort(), [gone.id, old.id].sort(), "지워져 있던 둘만 비운다");

  const stored = await store.get(gone.id);
  assert.equal(isPurged(stored), true);
  assert.deepEqual(
    { url: stored.url, title: stored.title, note: stored.note, folder: stored.folder, tags: stored.tags, isReading: stored.isReading, readingAt: stored.readingAt },
    { url: PURGED_URL, title: "", note: "", folder: "", tags: [], isReading: false, readingAt: null },
  );
  assert.equal(stored.deletedAt, PURGED_AT);
  assert.equal(stored.dirty, 1, "서버에 올릴 변경이다");
  assert.equal(isPurged(await store.get(old.id)), true, "휴지통 기간이 지난 것도 함께 비운다");

  const kept = await store.get(back.id);
  assert.equal(kept.deletedAt, null);
  assert.equal(kept.note, "되살린 글", "되살린 항목의 내용은 그대로다");
  assert.equal(kept.url, "https://back.example/");
  assert.equal((await store.get(live.id)).url, "https://live.example/");

  // 한 번 더 비워도 이미 비운 줄은 다시 적지 않는다 (서버에 올릴 것이 늘지 않는다)
  assert.deepEqual(await purge(store, [gone.id, old.id], T0 + 4000), []);

  // 비운 줄은 되살리기('실행 취소', 휴지통의 '되살리기')로 살아나지 않는다
  assert.deepEqual(await store.patchLocal([{ id: gone.id, patch: restoreIfDeleted }], T0 + 5000), []);
  assert.equal(isPurged(await store.get(gone.id)), true);
  store.close();
});

test("완전히 지운 줄은 서버에 올릴 수 있는 모양이고, 폴더와 가져오기에서 없는 것으로 다룬다", async () => {
  const store = await fresh();
  const gone = make("https://gone.example/", { folder: "개발/웹", tags: ["a"] });
  await store.putLocal([gone]);
  await store.patchLocal([{ id: gone.id, patch: { deletedAt: iso(T0 + 1000) } }], T0 + 1000);
  const [purged] = await purge(store, [gone.id], T0 + 2000);

  const row = toRow(purged);
  assert.match(row.url, /^https?:\/\//, "서버는 http(s) 주소만 받는다");
  assert.deepEqual([row.title, row.note, row.folder, row.tags, row.is_reading, row.reading_at], ["", "", "", [], false, null]);
  assert.equal(row.deleted_at, PURGED_AT);

  // 폴더 나무에서 세지 않는다 (들어 있던 폴더 자체는 남는다: 폴더는 직접 지우기 전까지 남는다)
  const tree = flattenTree(buildFolderTree(await store.all(), await store.folders.all()));
  assert.deepEqual(tree.map((node) => [node.path, node.total]), [["개발", 0], ["개발/웹", 0]]);

  // 같은 주소를 다시 가져올 수 있다 (비운 줄이 '이미 있는 주소'로 막지 않는다)
  const plan = planImport(await store.all(), [{ url: "https://gone.example/", title: "다시" }], { nowMs: T0 + 3000 });
  assert.equal(plan.items.length, 1);
  assert.equal(plan.duplicates, 0);
  store.close();
});

test("받은 줄 반영: 다른 기기에서 완전히 지운 것을 받으면 이 기기의 내용도 비워진다", async () => {
  const store = await fresh();
  const item = make("https://gone.example/", { note: "메모" });
  await store.applyRemote([{ ...toRow(item), rev: 1, updated_at: iso(T0 + 1) }]);
  // 다른 기기가 지운 뒤 휴지통을 비웠다
  const other = await fresh();
  await other.applyRemote([{ ...toRow(item), rev: 1, updated_at: iso(T0 + 1) }]);
  await other.patchLocal([{ id: item.id, patch: { deletedAt: iso(T0 + 1000) } }], T0 + 1000);
  const [purged] = await purge(other, [item.id], T0 + 2000);

  await store.applyRemote([{ ...toRow(purged), deleted_at: "1970-01-01T00:00:00+00:00", rev: 2, updated_at: iso(T0 + 2) }]);
  const stored = await store.get(item.id);
  assert.equal(isPurged(stored), true);
  assert.equal(stored.note, "");
  assert.equal(stored.dirty, 0);
  store.close();
  other.close();
});
