import assert from "node:assert/strict";
import test from "node:test";

import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

import { createFolder, folderId } from "../../js/core/folders.js";
import { lockId } from "../../js/core/locks.js";
import { createItem, editItem, toRow } from "../../js/core/model.js";
import { dbNameFor, isHeldElsewhere, openStore } from "../../js/core/store.js";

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

test("고치기: 화면의 옛 사본이 아니라 지금 들어 있는 항목에 고칠 칸만 덧입힌다", async () => {
  const store = await fresh();
  const a = make("https://a.example/");
  await store.applyRemote([serverRow(a, 1)]);
  // 화면이 옛 내용을 보여 주는 사이, 다른 기기(시계가 90초 앞섬)가 제목을 바꾼 줄이 들어온다
  const renamed = editItem(a, { title: "폰에서 바꾼 제목", folder: "폰/폴더" }, T0 + 90000).item;
  await store.applyRemote([serverRow(renamed, 2)]);

  // 이 기기의 시계로는 아직 T0+5초. 읽을거리 표시만 켠다.
  const [saved] = await store.patchLocal([{ id: a.id, patch: { isReading: true } }], T0 + 5000);
  assert.equal(saved.title, "폰에서 바꾼 제목", "다른 기기의 변경을 옛 내용으로 덮지 않는다");
  assert.equal(saved.folder, "폰/폴더");
  assert.equal(saved.isReading, true);
  assert.equal(saved.dirty, 1);
  assert.equal(saved.rev, 2);
  assert.ok(Date.parse(saved.editedAt) > Date.parse(renamed.editedAt), "고친 시각은 항상 들어 있던 것보다 뒤다 (서버가 받아 준다)");
  assert.deepEqual(await store.get(a.id), saved);
});

test("고치기: 지운 항목은 건드리지 않고, 고칠 것이 없으면 그대로 둔다", async () => {
  const store = await fresh();
  const live = make("https://a.example/");
  const gone = make("https://b.example/");
  await store.applyRemote([serverRow(live, 1), serverRow({ ...gone, deletedAt: iso(T0 + 10) }, 2)]);

  const changed = await store.patchLocal(
    [
      { id: live.id, patch: (now) => (now.folder === "새 폴더" ? null : { folder: "새 폴더" }) },
      { id: gone.id, patch: { folder: "새 폴더" } },
      { id: "없는-식별자", patch: { folder: "새 폴더" } },
      { id: live.id, patch: () => null },
    ],
    T0 + 1000,
  );
  assert.deepEqual(changed.map((i) => i.id), [live.id]);
  assert.equal((await store.get(gone.id)).folder, "", "다른 기기에서 지운 항목은 되살아나지 않는다");
  assert.equal((await store.get(gone.id)).dirty, 0);

  // 이미 같은 값이면 다시 적지 않는다 (불필요하게 올리지 않는다)
  const again = await store.patchLocal([{ id: live.id, patch: (now) => (now.folder === "새 폴더" ? null : { folder: "새 폴더" }) }], T0 + 2000);
  assert.deepEqual(again, []);

  // 되살리기는 deletedAt 을 직접 넣어서 한다
  const [back] = await store.patchLocal([{ id: gone.id, patch: { deletedAt: null } }], T0 + 3000);
  assert.equal(back.deletedAt, null);
  assert.equal(back.dirty, 1);

  // 주소가 잘못된 고치기는 적지 않는다
  assert.deepEqual(await store.patchLocal([{ id: live.id, patch: { url: "javascript:alert(1)" } }], T0 + 4000), []);
  assert.equal((await store.get(live.id)).url, "https://a.example/");
});

test("새 항목 적기: 같은 식별자가 이미 있으면 고친 시각이 뒤로 가지 않는다", async () => {
  const store = await fresh();
  const a = make("https://a.example/", T0 + 60000);
  await store.applyRemote([serverRow(a, 5)]);
  const stale = { ...make("https://a.example/", T0), id: a.id, title: "옛 사본" };
  const [written] = await store.putLocal([stale]);
  assert.ok(Date.parse(written.editedAt) > Date.parse(a.editedAt));
  assert.equal(written.rev, 5);
  assert.equal(written.dirty, 1);
});

test("받은 줄 반영: 늦게 도착한 옛 답은 더 새로 알고 있는 줄을 덮지 않는다", async () => {
  const store = await fresh();
  const a = make("https://a.example/");
  const v2 = editItem(a, { title: "둘째 판" }, T0 + 1000).item;
  const v3 = editItem(v2, { title: "셋째 판" }, T0 + 2000).item;
  await store.applyRemote([serverRow(v3, 12)]);

  // 같은 기기의 다른 창이 먼저 보냈던 요청의 답(번호 10)이 뒤늦게 도착
  assert.deepEqual(await store.applyRemote([serverRow(v2, 10)]), []);
  assert.equal((await store.get(a.id)).title, "셋째 판");
  assert.equal(await store.getMeta("cursor"), 12);

  // '전체 다시 맞추기'에서는 서버의 줄을 번호와 상관없이 믿는다 (서버를 예전 상태로 되돌린 경우)
  const changed = await store.applyRemote([serverRow(v2, 10)], { full: true });
  assert.equal(changed.length, 1);
  assert.equal((await store.get(a.id)).title, "둘째 판");
});

test("받은 줄 반영: 번호가 같아도 저장된 때가 다르면 다른 줄로 본다", async () => {
  const store = await fresh();
  const a = make("https://a.example/");
  await store.applyRemote([serverRow(a, 4)]);
  const other = editItem(a, { title: "되돌린 서버에서 새로 쓴 줄" }, T0 + 500).item;
  const changed = await store.applyRemote([serverRow(other, 4, { updated_at: iso(T0 + 777) })]);
  assert.equal(changed.length, 1);
  assert.equal((await store.get(a.id)).title, "되돌린 서버에서 새로 쓴 줄");
});

test("서버가 받지 않은 항목 정리: 서버가 더 나중이면 서버 것, 아니면 올릴 것으로 남긴다", async () => {
  const store = await fresh();
  const [a, b, c, d] = ["a", "b", "c", "d"].map((n) => make(`https://${n}.example/`));
  await store.applyRemote([serverRow(a, 1), serverRow(b, 2), serverRow(c, 3), serverRow(d, 4)]);
  const mine = await store.patchLocal([a, b, c, d].map((item) => ({ id: item.id, patch: { title: "내가 고침" } })), T0 + 1000);
  assert.deepEqual((await store.stillWaiting(mine)).map((i) => i.id), [a.id, b.id, c.id, d.id]);

  // d 는 올린 뒤에 이 기기에서 또 고쳤다
  await store.patchLocal([{ id: d.id, patch: { title: "또 고침" } }], T0 + 2000);
  assert.deepEqual((await store.stillWaiting(mine)).map((i) => i.id), [a.id, b.id, c.id]);

  const rows = [
    // a: 서버에 더 나중 수정이 있다 → 서버 것으로
    serverRow(editItem(a, { title: "서버가 더 나중" }, T0 + 5000).item, 9),
    // b: 서버 것이 더 오래됐는데도 거절됐다 (이 기기 시계가 많이 앞선 경우) → 올릴 것으로 남긴다
    serverRow(b, 8),
    // c: 서버에 줄이 없다 (그래서 여기에 넣지 않는다) → 올리지 못한 항목으로 표시한다
    // d: 서버에 더 나중 수정이 있지만, 이 기기에서 그 뒤에 또 고쳤다 → 건드리지 않는다
    serverRow(editItem(d, { title: "서버의 d" }, T0 + 9000).item, 7),
  ];
  const changed = await store.resolveRejected(mine, rows);
  const [sa, sb, sc, sd] = await Promise.all([a, b, c, d].map((item) => store.get(item.id)));
  assert.deepEqual([sa.title, sa.dirty, sa.rev], ["서버가 더 나중", 0, 9]);
  assert.deepEqual([sb.title, sb.dirty, sb.rev], ["내가 고침", 1, 8]);
  assert.deepEqual([sc.title, sc.dirty, Boolean(sc.syncError)], ["내가 고침", 1, true]);
  assert.deepEqual([sd.title, sd.dirty], ["또 고침", 1], "그 뒤에 또 고친 항목은 건드리지 않는다");
  assert.deepEqual(changed.map((i) => i.id).sort(), [a.id, b.id, c.id].sort());
  assert.deepEqual(await store.countPending(), { waiting: 2, failed: 1 });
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

test("옛 판(0.1)이 만든 보관소를 열면 내용이 그대로 남고, 폴더 목록을 바로 쓸 수 있다", async () => {
  const idb = new IDBFactory();
  // 0.1 판이 만들던 모양: 항목 저장소(올릴 것 찾아보기 포함)와 기록 저장소뿐이고, 폴더 저장소는 없다
  const old = await new Promise((resolve, reject) => {
    const open = idb.open(dbNameFor("user-1"), 1);
    open.onupgradeneeded = () => {
      open.result.createObjectStore("items", { keyPath: "id" }).createIndex("dirty", "dirty");
      open.result.createObjectStore("meta");
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const waiting = createItem({ url: "https://example.com/a", title: "아직 올리지 못한 글", folder: "개발/웹" }, T0).item;
  const synced = { ...createItem({ url: "https://example.com/b", title: "이미 올린 글", folder: "자연" }, T0).item, dirty: 0, rev: 7, updatedAt: iso(T0) };
  await new Promise((resolve, reject) => {
    const tx = old.transaction(["items", "meta"], "readwrite");
    tx.objectStore("items").put(waiting);
    tx.objectStore("items").put(synced);
    tx.objectStore("meta").put(7, "cursor");
    tx.objectStore("meta").put(iso(T0), "lastSyncAt");
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  old.close();

  const store = await openStore("user-1", { idb });
  const byTitle = (a, b) => (a.title < b.title ? -1 : 1);
  assert.deepEqual((await store.all()).sort(byTitle), [waiting, synced].sort(byTitle), "항목이 하나도 빠지거나 바뀌지 않는다");
  assert.deepEqual((await store.getDirty()).map((item) => item.id), [waiting.id], "아직 올리지 못한 변경이 남아 있다");
  assert.equal(await store.getMeta("cursor"), 7, "어디까지 받았는지도 남아 있다");
  assert.equal(await store.getMeta("lastSyncAt"), iso(T0));

  assert.deepEqual(await store.folders.all(), []);
  assert.equal(await store.folders.getMeta("cursor"), undefined, "폴더 목록은 처음부터 받는다");
  const written = await store.applyPlan({ folders: [{ op: "ensure", path: "여행" }] }, T0 + 1000);
  assert.deepEqual(written.folders.map((row) => row.path), ["여행"]);
  assert.deepEqual((await store.folders.getDirty()).map((row) => row.path), ["여행"]);
  store.close();

  // 다시 열어도 그대로다
  const again = await openStore("user-1", { idb });
  assert.equal((await again.all()).length, 2);
  assert.deepEqual((await again.folders.all()).map((row) => row.path), ["여행"]);
  again.close();
});

/** 기기 안 보관소를 직접 열어 판 번호와 저장소 이름들을 본다 */
function shapeOf(idb, name) {
  return new Promise((resolve, reject) => {
    const open = idb.open(name);
    open.onsuccess = () => {
      const db = open.result;
      const shape = { version: db.version, stores: [...db.objectStoreNames].sort() };
      db.close();
      resolve(shape);
    };
    open.onerror = () => reject(open.error);
  });
}

test("폴더 잠금이 생기기 전 판이 만든 보관소를 열면 내용이 그대로 남고, 잠금을 바로 쓸 수 있다", async () => {
  const idb = new IDBFactory();
  // 바로 앞 판(2)이 만들던 모양: 항목·폴더 저장소(올릴 것 찾아보기 포함)와 기록 저장소. 잠금 저장소는 없다.
  const old = await new Promise((resolve, reject) => {
    const open = idb.open(dbNameFor("user-1"), 2);
    open.onupgradeneeded = () => {
      for (const name of ["items", "folders"]) open.result.createObjectStore(name, { keyPath: "id" }).createIndex("dirty", "dirty");
      open.result.createObjectStore("meta");
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const waiting = createItem({ url: "https://example.com/a", title: "아직 올리지 못한 글", folder: "개발/웹" }, T0).item;
  const synced = { ...createItem({ url: "https://example.com/b", title: "이미 올린 글", folder: "자연" }, T0).item, dirty: 0, rev: 7, updatedAt: iso(T0) };
  const folderWaiting = createFolder({ id: folderId("user-1", "개발/웹"), path: "개발/웹", sortOrder: 3 }, T0);
  const folderSynced = { ...createFolder({ id: folderId("user-1", "자연"), path: "자연" }, T0), dirty: 0, rev: 9, updatedAt: iso(T0) };
  await new Promise((resolve, reject) => {
    const tx = old.transaction(["items", "folders", "meta"], "readwrite");
    tx.objectStore("items").put(waiting);
    tx.objectStore("items").put(synced);
    tx.objectStore("folders").put(folderWaiting);
    tx.objectStore("folders").put(folderSynced);
    tx.objectStore("meta").put(7, "cursor");
    tx.objectStore("meta").put(iso(T0), "lastSyncAt");
    tx.objectStore("meta").put(9, "folders:cursor");
    tx.objectStore("meta").put(true, "folders:ready");
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  old.close();
  assert.deepEqual(await shapeOf(idb, dbNameFor("user-1")), { version: 2, stores: ["folders", "items", "meta"] });

  const store = await openStore("user-1", { idb });
  const byId = (a, b) => (a.id < b.id ? -1 : 1);
  assert.deepEqual((await store.all()).sort(byId), [waiting, synced].sort(byId), "항목이 하나도 빠지거나 바뀌지 않는다");
  assert.deepEqual((await store.folders.all()).sort(byId), [folderWaiting, folderSynced].sort(byId), "폴더 줄도 그대로다");
  assert.deepEqual((await store.getDirty()).map((item) => item.id), [waiting.id], "아직 올리지 못한 변경이 남아 있다");
  assert.deepEqual((await store.folders.getDirty()).map((row) => row.path), ["개발/웹"]);
  assert.equal(await store.getMeta("cursor"), 7, "어디까지 받았는지도 남아 있다");
  assert.equal(await store.getMeta("lastSyncAt"), iso(T0));
  assert.equal(await store.folders.getMeta("cursor"), 9);
  assert.equal(await store.folders.getMeta("ready"), true);

  // 잠금은 비어 있고, 처음부터 받는다. 바로 적고 찾을 수 있다 (올릴 것 찾아보기 포함).
  assert.deepEqual(await store.locks.all(), []);
  assert.deepEqual(await store.locks.getDirty(), []);
  assert.deepEqual(await store.locks.countPending(), { waiting: 0, failed: 0 });
  assert.equal(await store.locks.getMeta("cursor"), undefined, "잠금은 처음부터 받는다");
  assert.equal(await store.locks.getMeta("ready"), undefined);
  const written = await store.applyPlan({ locks: [{ op: "lock", path: "자연" }] }, T0 + 1000);
  assert.deepEqual(written.locks.map((row) => [row.id, row.kind, row.path]), [[lockId("user-1", "folder", "자연"), "folder", "자연"]]);
  assert.deepEqual((await store.locks.getDirty()).map((row) => row.path), ["자연"]);
  await store.locks.setMeta("cursor", 4);
  assert.equal(await store.getMeta("cursor"), 7, "잠금의 기록은 항목·폴더의 기록과 섞이지 않는다");
  assert.equal(await store.folders.getMeta("cursor"), 9);
  store.close();
  assert.deepEqual(await shapeOf(idb, dbNameFor("user-1")), { version: 3, stores: ["folders", "items", "locks", "meta"] });

  // 다시 열어도 그대로다
  const again = await openStore("user-1", { idb });
  assert.equal((await again.all()).length, 2);
  assert.equal((await again.folders.all()).length, 2);
  assert.deepEqual((await again.locks.all()).map((row) => row.path), ["자연"]);
  assert.equal(await again.locks.getMeta("cursor"), 4);
  again.close();
});

test("처음 만드는 보관소에도, 맨 처음 판(0.1)에서 바로 올라온 보관소에도 잠금 저장소가 생긴다", async () => {
  const idb = new IDBFactory();
  const made = await openStore("user-1", { idb });
  assert.deepEqual(await made.locks.all(), []);
  made.close();
  assert.deepEqual(await shapeOf(idb, dbNameFor("user-1")), { version: 3, stores: ["folders", "items", "locks", "meta"] });

  // 0.1 판(1)의 보관소: 폴더 저장소도 잠금 저장소도 없다
  const first = await new Promise((resolve, reject) => {
    const open = idb.open(dbNameFor("user-2"), 1);
    open.onupgradeneeded = () => {
      open.result.createObjectStore("items", { keyPath: "id" }).createIndex("dirty", "dirty");
      open.result.createObjectStore("meta");
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  first.close();
  const store = await openStore("user-2", { idb });
  const written = await store.applyPlan({ folders: [{ op: "ensure", path: "여행" }], locks: [{ op: "lock", path: "여행" }] }, T0);
  assert.deepEqual([written.folders.length, written.locks.length], [1, 1]);
  store.close();
  assert.deepEqual(await shapeOf(idb, dbNameFor("user-2")), { version: 3, stores: ["folders", "items", "locks", "meta"] });
});

/** 앱의 코드가 아닌 것이 보관소를 직접 연다 (다른 탭에 떠 있는 다른 판의 앱을 흉내 낸다) */
const rawOpen = (idb, name, version, { onversionchange = null } = {}) =>
  new Promise((resolve, reject) => {
    const open = idb.open(name, version);
    open.onupgradeneeded = () => {
      for (const store of ["items", "folders", "locks"]) {
        if (!open.result.objectStoreNames.contains(store)) open.result.createObjectStore(store, { keyPath: "id" }).createIndex("dirty", "dirty");
      }
      if (!open.result.objectStoreNames.contains("meta")) open.result.createObjectStore("meta");
    };
    open.onsuccess = () => {
      if (onversionchange) open.result.onversionchange = onversionchange;
      resolve(open.result);
    };
    open.onerror = () => reject(open.error);
  });

test("보관소를 열지 못한 까닭: 다른 탭의 다른 판 때문인지 가려낸다", async () => {
  // (1) 이 창의 코드가 보관소보다 옛 판이다: 다른 탭의 새 판이 보관소를 이미 올렸다
  const idb = new IDBFactory();
  (await rawOpen(idb, dbNameFor("user-1"), 4)).close();
  const older = await openStore("user-1", { idb }).then(
    () => null,
    (error) => error,
  );
  assert.ok(older, "더 새 판의 보관소는 열지 못한다");
  assert.equal(older.name, "VersionError");
  assert.equal(isHeldElsewhere(older), true);

  // (2) 다른 탭이 옛 판의 보관소를 연 채 비켜 주지 않는다 (앱은 어느 판이든 스스로 비켜 주므로, 멈춰 있는 탭일 때의 일이다)
  const held = await rawOpen(idb, dbNameFor("user-2"), 2, { onversionchange: () => {} });
  const blocked = await openStore("user-2", { idb }).then(
    () => null,
    (error) => error,
  );
  assert.ok(blocked, "다른 탭이 옛 판의 보관소를 놓아 주지 않는 동안에는 열지 못한다");
  assert.equal(isHeldElsewhere(blocked), true);
  held.close();

  // (3) 그 밖의 까닭은 아니다 (보관소를 쓸 수 없는 브라우저, 사생활 보호 창 등)
  const none = await openStore("user-3", { idb: null }).catch((error) => error);
  assert.equal(isHeldElsewhere(none), false);
  for (const other of [new Error("저장 공간이 없습니다"), Object.assign(new Error("x"), { name: "InvalidStateError" }), null, undefined, "글자"]) {
    assert.equal(isHeldElsewhere(other), false);
  }
});

test("다른 탭이 보관소의 판을 올리면 이 창의 보관소는 닫히고, 그 사실을 알려 준다", async () => {
  const idb = new IDBFactory();
  const told = [];
  const store = await openStore("user-1", { idb, onClosed: (why) => told.push(why) });
  await store.putLocal([make("https://a.example/")]);
  assert.equal(store.isClosed, false);

  // 다른 탭의 새 판이 보관소를 올린다. 이 창이 비켜 주므로 막히지 않고 열린다.
  const newer = await rawOpen(idb, dbNameFor("user-1"), 4);
  assert.deepEqual(told, [{ upgraded: true }]);
  assert.equal(store.isClosed, true);
  await assert.rejects(store.putLocal([make("https://b.example/")]), "닫힌 보관소에는 적지 못한다");
  newer.close();

  // 다른 탭이 로그아웃하며 보관소를 지울 때도 닫히지만, 새 판으로 바뀐 것은 아니다
  const again = [];
  const second = await openStore("user-2", { idb, onClosed: (why) => again.push(why) });
  await new Promise((resolve, reject) => {
    const req = idb.deleteDatabase(dbNameFor("user-2"));
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
  assert.deepEqual(again, [{ upgraded: false }]);
  assert.equal(second.isClosed, true);

  // 이 창이 스스로 닫거나 지울 때는 알리지 않는다. 알림을 받는 쪽이 없어도 된다.
  const own = [];
  const third = await openStore("user-3", { idb, onClosed: (why) => own.push(why) });
  third.close();
  const fourth = await openStore("user-4", { idb, onClosed: (why) => own.push(why) });
  await fourth.destroy();
  assert.deepEqual(own, []);
  const quiet = await openStore("user-5", { idb });
  (await rawOpen(idb, dbNameFor("user-5"), 4)).close();
  assert.equal(quiet.isClosed, true);
});

test("잠금 지시가 없는 계획은 예전과 똑같이 적히고, 잠금은 건드리지 않는다", async () => {
  const store = await fresh();
  await store.applyPlan({ locks: [{ op: "lock", path: "개인" }] }, T0);
  const before = await store.locks.all();

  const a = make("https://a.example/");
  const first = await store.applyPlan({ newItems: [{ ...a, folder: "개발" }], folders: [{ op: "ensure", path: "여행" }] }, T0 + 1000);
  assert.deepEqual(Object.keys(first).sort(), ["folders", "items", "locks"]);
  assert.deepEqual(first.locks, [], "잠금 지시가 없으면 빈 목록");
  assert.deepEqual(first.items.map((item) => item.id), [a.id]);
  assert.deepEqual(first.folders.map((row) => row.path).sort(), ["개발", "여행"]);

  const second = await store.applyPlan({ items: [{ id: a.id, patch: { title: "고침" } }] }, T0 + 2000);
  assert.deepEqual([second.items.length, second.folders, second.locks], [1, [], []]);
  assert.deepEqual(await store.applyPlan({}, T0 + 3000), { items: [], folders: [], locks: [] });
  assert.deepEqual(await store.applyPlan({ items: [], newItems: [], folders: [], locks: [] }, T0 + 3000), { items: [], folders: [], locks: [] });
  assert.deepEqual((await store.putLocal([make("https://b.example/")])).length, 1, "putLocal 은 여전히 바뀐 항목들을 돌려준다");
  assert.deepEqual((await store.patchLocal([{ id: a.id, patch: { note: "메모" } }])).length, 1);

  assert.deepEqual(await store.locks.all(), before, "잠금 줄은 그대로다");
  store.close();
});
