import assert from "node:assert/strict";
import test from "node:test";

import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

import { createItem, editItem, toRow } from "../../js/core/model.js";
import { dbNameFor, openStore } from "../../js/core/store.js";

globalThis.IDBKeyRange = IDBKeyRange;

const T0 = Date.UTC(2026, 11, 27, 9, 0, 0);
const iso = (ms) => new Date(ms).toISOString();
const fresh = () => openStore("user-1", { idb: new IDBFactory() });
const make = (url, t = T0) => createItem({ url, title: url }, t).item;
/** 서버가 돌려줄 줄을 만든다 */
const serverRow = (item, rev, patch = {}) => ({ ...toRow(item), rev, updated_at: iso(T0 + rev), ...patch });

test("넣고 꺼내기, 올릴 것 세기", async () => {
  const store = await fresh();
  const a = make("https://a.example/");
  const b = { ...make("https://b.example/"), dirty: 0 };
  await store.putLocal([a, b]);
  assert.equal((await store.all()).length, 2);
  assert.deepEqual(await store.get(a.id), a);
  assert.deepEqual((await store.getDirty()).map((i) => i.id), [a.id]);
  assert.deepEqual(await store.countPending(), { waiting: 1, failed: 0 });
  assert.equal(await store.getMeta("cursor"), undefined);
  await store.setMeta("cursor", 5);
  assert.equal(await store.getMeta("cursor"), 5);
  store.close();
});

test("받은 줄 반영: 새 항목은 넣고, 받은 번호를 기억한다", async () => {
  const store = await fresh();
  const a = make("https://a.example/");
  const changed = await store.applyRemote([serverRow(a, 3), serverRow(make("https://b.example/"), 4)]);
  assert.equal(changed.length, 2);
  const stored = await store.get(a.id);
  assert.equal(stored.rev, 3);
  assert.equal(stored.dirty, 0);
  assert.equal(await store.getMeta("cursor"), 4);
  // 같은 줄을 다시 받으면 아무것도 바뀌지 않는다
  assert.deepEqual(await store.applyRemote([serverRow(a, 3)]), []);
  assert.equal(await store.getMeta("cursor"), 4, "받은 번호는 뒤로 가지 않는다");
});

test("받은 줄 반영: 이 기기에서 더 나중에 고친 항목은 덮어쓰지 않는다", async () => {
  const store = await fresh();
  const a = make("https://a.example/");
  await store.applyRemote([serverRow(a, 1)]);
  const mine = editItem(await store.get(a.id), { title: "내가 고침" }, T0 + 5000).item;
  await store.putLocal([mine]);

  // 다른 기기가 더 먼저(T0+2000) 고친 내용이 뒤늦게 도착
  const older = editItem(a, { title: "남이 먼저 고침" }, T0 + 2000).item;
  const kept = await store.applyRemote([serverRow(older, 2)]);
  let stored = await store.get(a.id);
  assert.equal(stored.title, "내가 고침");
  assert.equal(stored.dirty, 1);
  assert.equal(stored.rev, 2, "서버 번호는 기억해 둔다");
  assert.equal(kept.length, 1);

  // 다른 기기가 더 나중에(T0+9000) 고친 내용이 도착
  const newer = editItem(a, { title: "남이 나중에 고침" }, T0 + 9000).item;
  await store.applyRemote([serverRow(newer, 3)]);
  stored = await store.get(a.id);
  assert.equal(stored.title, "남이 나중에 고침");
  assert.equal(stored.dirty, 0);
  assert.equal(await store.getMeta("cursor"), 3);
});

test("받은 줄 반영: 고친 시각이 같으면 서버 것을 받아들인다 (올린 답을 못 받았던 경우)", async () => {
  const store = await fresh();
  const a = make("https://a.example/");
  await store.putLocal([a]);
  await store.applyRemote([serverRow(a, 1)]);
  const stored = await store.get(a.id);
  assert.equal(stored.dirty, 0);
  assert.equal(stored.rev, 1);
});

test("올린 뒤 정리: 올리는 사이에 또 고친 항목은 '올릴 것'으로 남는다", async () => {
  const store = await fresh();
  const a = make("https://a.example/");
  const b = make("https://b.example/");
  const c = make("https://c.example/");
  await store.putLocal([a, b, c]);
  const sent = await store.getDirty();
  const again = editItem(b, { title: "올리는 사이에 고침" }, T0 + 3000).item;
  await store.putLocal([again]);

  const accepted = [
    { id: a.id, rev: 10, edited_at: a.editedAt, updated_at: iso(T0 + 100) },
    { id: b.id, rev: 11, edited_at: b.editedAt, updated_at: iso(T0 + 100) },
    // c 는 서버가 받아들이지 않음 (더 나중 수정을 이미 갖고 있음)
  ];
  await store.markPushed(sent, accepted);
  const [sa, sb, sc] = await Promise.all([store.get(a.id), store.get(b.id), store.get(c.id)]);
  assert.deepEqual([sa.dirty, sa.rev, sa.updatedAt], [0, 10, iso(T0 + 100)]);
  assert.deepEqual([sb.dirty, sb.rev, sb.title], [1, 11, "올리는 사이에 고침"]);
  assert.deepEqual([sc.dirty, sc.rev], [1, 0]);
});

test("올린 뒤 정리: 서버가 시각을 바로잡았으면 그 값을 따른다", async () => {
  const store = await fresh();
  const a = make("https://a.example/", T0 + 3600000);
  await store.putLocal([a]);
  await store.markPushed([a], [{ id: a.id, rev: 1, edited_at: iso(T0 + 50), updated_at: iso(T0 + 50) }]);
  assert.equal((await store.get(a.id)).editedAt, iso(T0 + 50));
});

test("거절된 항목 표시", async () => {
  const store = await fresh();
  const a = make("https://a.example/");
  await store.putLocal([a]);
  await store.markFailed(a, "제목이 너무 깁니다");
  assert.equal((await store.get(a.id)).syncError, "제목이 너무 깁니다");
  assert.deepEqual(await store.getDirty(), []);
  assert.equal((await store.getDirty({ includeFailed: true })).length, 1);
  assert.deepEqual(await store.countPending(), { waiting: 0, failed: 1 });
  // 그 사이 고친 항목에는 옛 오류를 붙이지 않는다
  const edited = editItem(await store.get(a.id), { title: "고침" }, T0 + 1000).item;
  await store.putLocal([edited]);
  assert.deepEqual(await store.markFailed(a, "옛 오류"), []);
  assert.equal((await store.get(a.id)).syncError, null);
});

test("서버에 없는 항목은 휴지통으로 옮긴다 (올릴 것과 이미 지운 것은 그대로)", async () => {
  const store = await fresh();
  const onServer = { ...make("https://a.example/"), dirty: 0, rev: 1 };
  const missing = { ...make("https://b.example/"), dirty: 0, rev: 2 };
  const unsent = make("https://c.example/");
  const alreadyGone = { ...make("https://d.example/"), dirty: 0, rev: 3, deletedAt: iso(T0) };
  await store.putLocal([onServer, missing, unsent, alreadyGone]);
  const moved = await store.trashMissing(new Set([onServer.id]), iso(T0 + 9000));
  assert.deepEqual(moved.map((i) => i.id), [missing.id]);
  const stored = await store.get(missing.id);
  assert.equal(stored.deletedAt, iso(T0 + 9000));
  assert.equal(stored.dirty, 0, "휴지통으로 옮긴 사실은 서버에 올리지 않는다");
  assert.equal((await store.get(unsent.id)).deletedAt, null);
  assert.equal((await store.get(alreadyGone.id)).deletedAt, iso(T0));
});

test("묶음 중간에 실패하면 전부 되돌린다", async () => {
  const store = await fresh();
  const a = make("https://a.example/");
  await store.applyRemote([serverRow(a, 1)]);
  await assert.rejects(store.applyRemote([serverRow(make("https://b.example/"), 2), { id: undefined, rev: 3 }]));
  assert.equal((await store.all()).length, 1);
  assert.equal(await store.getMeta("cursor"), 1);
});

test("사용자마다 보관소가 따로 있고, 지우면 비워진다", async () => {
  const idb = new IDBFactory();
  const one = await openStore("user-1", { idb });
  const two = await openStore("user-2", { idb });
  await one.putLocal([make("https://a.example/")]);
  assert.equal((await two.all()).length, 0);
  assert.notEqual(dbNameFor("user-1"), dbNameFor("user-2"));
  await one.destroy();
  assert.equal(one.isClosed, true);
  const again = await openStore("user-1", { idb });
  assert.equal((await again.all()).length, 0);
  await assert.rejects(openStore("user-1", { idb: null }), /IndexedDB/);
});
