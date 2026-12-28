// 폴더 잠금을 실제 기기 안 보관소에 적어 보고, 폴더를 옮기거나 지울 때 잠금이 함께 움직이는지,
// 두 기기가 서버를 거쳐 같은 잠금이 되는지 본다.

import assert from "node:assert/strict";
import test from "node:test";

import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

import { adoptFolders, AUTO_EDITED_AT, FOLDER_CODEC, liveFolders, planCreate, planDelete, planMove, planRename, planRestore } from "../../js/core/folders.js";
import { createLock, LOCK_CODEC, lockArea, lockId, lockToRow, makeVerifier, pinOf } from "../../js/core/locks.js";
import { createItem, TRASH_DAYS } from "../../js/core/model.js";
import { openStore } from "../../js/core/store.js";
import { syncOnce } from "../../js/core/sync.js";
import { FakeServer } from "../support/fake-remote.js";

globalThis.IDBKeyRange = IDBKeyRange;

const USER = "3f2b8c1e-5d4a-4f6b-9a7c-0e1d2c3b4a59";
const T0 = Date.UTC(2026, 11, 27, 9, 0, 0);
const iso = (ms) => new Date(ms).toISOString();
const DAY = 86400000;
const QUICK = { iterations: 1000 };
const STRAY = "ffffffff-0000-4000-8000-00000000000";
let serial = 0;

const fresh = () => openStore(USER, { idb: new IDBFactory() });
/** 살아 있는 폴더 잠금의 경로들 */
const lockedPaths = async (store) => lockArea(await store.locks.all()).paths;
const rowOf = async (store, path) => store.locks.get(lockId(USER, "folder", path));
/** 서버가 돌려줄 잠금 줄 */
const serverRow = (row, rev, patch = {}) => ({ ...lockToRow(row), rev, updated_at: iso(T0 + rev), ...patch });
const folderLock = (path, t = T0, extra = {}) => ({ ...createLock({ id: lockId(USER, "folder", path), kind: "folder", path }, t), ...extra });

function newServers() {
  const servers = { items: new FakeServer(), folders: new FakeServer(), locks: new FakeServer() };
  // 시험 속 시각(T0 근처)과 같은 시대의 시계. 시계가 어긋나면 서버가 시각을 바로잡기 때문이다.
  for (const server of Object.values(servers)) server.now = () => T0 + 600000;
  return servers;
}

/** 기기 하나: 자기 보관소를 갖고, 항목·폴더 목록·잠금을 차례로 서버와 맞춘다 (앱과 같은 순서) */
async function device(servers = newServers()) {
  const store = await fresh();
  const remotes = { items: servers.items.remote(), folders: servers.folders.remote(), locks: servers.locks.remote() };
  const dev = {
    store,
    servers,
    state: async () => ({ items: await store.all(), folders: await store.folders.all() }),
    locked: () => lockedPaths(store),
    area: async () => lockArea(await store.locks.all()),
    explicit: async () => [...liveFolders(await store.folders.all()).keys()].sort(),
    async add(folder, t, extra = {}) {
      serial += 1;
      const item = createItem({ url: `https://example.com/${serial}`, title: `글 ${serial}`, folder, ...extra }, t).item;
      await store.applyPlan({ newItems: [item] }, t);
      return item;
    },
    lock: (path, t) => store.applyPlan({ locks: [{ op: "lock", path }] }, t),
    unlock: (path, t) => store.applyPlan({ locks: [{ op: "unlock", path }] }, t),
    /** 항목을 휴지통에 넣는다 (at: 지운 시각. 주지 않으면 t) */
    trash: (item, t, at = t) => store.patchLocal([{ id: item.id, patch: { deletedAt: iso(at) } }], t),
    /** 계획을 세워 바로 적용한다 (화면이 하는 일). 적힌 것을 written 으로 함께 돌려준다. */
    async run(planFn, args, t) {
      const result = planFn(await dev.state(), args, t);
      if (result.ok) result.written = await store.applyPlan(result.plan, t);
      return result;
    },
    async sync(options = {}) {
      await syncOnce({ store, remote: remotes.items, ...options });
      await syncOnce({ store: store.folders, remote: remotes.folders, codec: FOLDER_CODEC, afterPull: () => adoptFolders(store), ...options });
      return syncOnce({ store: store.locks, remote: remotes.locks, codec: LOCK_CODEC, ...options });
    },
    folderOf: async (item) => (await store.get(item.id)).folder,
  };
  return dev;
}

// ------------------------------------------------------------ 지시 하나하나

test("잠그기: 잠금 줄이 하나 생기고, 이미 잠근 폴더는 다시 적지 않는다", async () => {
  const store = await fresh();
  const written = await store.applyPlan({ locks: [{ op: "lock", path: "개인/사진" }] }, T0);
  assert.deepEqual(written.items, []);
  assert.deepEqual(written.folders, [], "잠근다고 폴더 줄이 생기지는 않는다");
  assert.deepEqual(written.locks, [
    {
      id: lockId(USER, "folder", "개인/사진"),
      kind: "folder",
      path: "개인/사진",
      secret: "",
      createdAt: iso(T0),
      editedAt: iso(T0),
      deletedAt: null,
      rev: 0,
      updatedAt: null,
      dirty: 1,
      syncError: null,
    },
  ]);
  assert.deepEqual(await store.locks.all(), written.locks);
  assert.deepEqual(await store.locks.countPending(), { waiting: 1, failed: 0 });
  assert.notEqual(written.locks[0].editedAt, AUTO_EDITED_AT, "사람이 지금 한 일이므로 지금의 시각을 적는다");

  // 이미 잠겨 있으면 아무것도 적지 않는다 (수정 시각도 그대로)
  assert.deepEqual((await store.applyPlan({ locks: [{ op: "lock", path: "개인/사진" }] }, T0 + 5000)).locks, []);
  assert.deepEqual(await store.locks.all(), written.locks);

  // 다른 방법으로 들어온 줄(식별자가 다른 줄)이 그 경로를 이미 잠그고 있어도 새로 적지 않는다
  await store.locks.applyRemote([serverRow({ ...folderLock("일"), id: STRAY + "1" }, 1)]);
  assert.deepEqual((await store.applyPlan({ locks: [{ op: "lock", path: "일" }] }, T0 + 6000)).locks, []);
  assert.equal(await rowOf(store, "일"), undefined);
  assert.deepEqual(await lockedPaths(store), ["개인/사진", "일"]);
  store.close();
});

test("잠그기: 앱의 모양이 아닌 경로에는 줄을 만들지 않는다 (서버가 받지 않아 영영 올리지 못한 변경으로 남는다)", async () => {
  const store = await fresh();
  const odd = ["", "개인//사진", "/개인", "개인/", " 개인", "개인 ", "두  칸", "e\u0301", "가".repeat(201), null, undefined, 7, ["개인"]];
  const written = await store.applyPlan({ locks: odd.map((path) => ({ op: "lock", path })) }, T0);
  assert.deepEqual(written.locks, []);
  assert.deepEqual(await store.locks.all(), []);
  // 모르는 지시와 값이 빠진 지시도 그냥 지나간다
  const more = await store.applyPlan({ locks: [{ op: "explode", path: "개인" }, { op: "lock" }, { op: "unlock" }, { op: "drop" }, { op: "follow", from: "개인" }, { op: "follow", to: "개인" }, { op: "pin" }] }, T0);
  assert.deepEqual(more.locks, []);
  assert.deepEqual(await store.locks.all(), []);
  store.close();
});

test("풀기: 바로 그 경로의 살아 있는 줄을 모두 지운 줄로 바꾼다. 아래 폴더와 이웃 폴더의 잠금은 그대로다", async () => {
  const store = await fresh();
  await store.applyPlan({ locks: ["개인", "개인/사진", "개인사진", "일"].map((path) => ({ op: "lock", path })) }, T0);
  await store.locks.applyRemote([serverRow({ ...folderLock("개인"), id: STRAY + "1" }, 1), serverRow({ ...folderLock("개인"), id: STRAY + "2", deletedAt: iso(T0) }, 2)]);

  const written = await store.applyPlan({ locks: [{ op: "unlock", path: "개인" }] }, T0 + 5000);
  assert.deepEqual(written.locks.map((row) => row.id).sort(), [lockId(USER, "folder", "개인"), STRAY + "1"].sort(), "살아 있던 두 줄만 바뀐다");
  for (const row of written.locks) {
    assert.equal(row.deletedAt, iso(T0 + 5000));
    assert.equal(row.editedAt, iso(T0 + 5000));
    assert.equal(row.dirty, 1);
  }
  assert.deepEqual(await lockedPaths(store), ["개인/사진", "개인사진", "일"]);
  assert.equal((await store.locks.get(STRAY + "2")).editedAt, iso(T0), "이미 지운 줄은 건드리지 않는다");

  // 잠그지 않은 것을 풀면 아무 일도 없다
  for (const path of ["개인", "없는 폴더", "개인/사진/여름", "개"]) {
    assert.deepEqual((await store.applyPlan({ locks: [{ op: "unlock", path }] }, T0 + 6000)).locks, [], path);
  }
  assert.deepEqual(await lockedPaths(store), ["개인/사진", "개인사진", "일"]);
  store.close();
});

test("다시 잠그기: 풀었던 줄을 되살리고, 같은 경로의 어느 줄보다도 나중 시각으로 적는다", async () => {
  const store = await fresh();
  await store.applyPlan({ locks: [{ op: "lock", path: "개인" }] }, T0);
  await store.applyPlan({ locks: [{ op: "unlock", path: "개인" }] }, T0 + 1000);
  assert.deepEqual(await lockedPaths(store), []);

  let written = await store.applyPlan({ locks: [{ op: "lock", path: "개인" }] }, T0 + 2000);
  assert.equal(written.locks.length, 1);
  assert.equal(written.locks[0].id, lockId(USER, "folder", "개인"));
  assert.equal(written.locks[0].deletedAt, null);
  assert.equal(written.locks[0].createdAt, iso(T0), "같은 줄을 되살린 것이다");
  assert.equal(written.locks[0].editedAt, iso(T0 + 2000));
  assert.equal((await store.locks.all()).length, 1);

  // 이 기기의 시계가 뒤로 가 있어도, 풀었다는 줄보다 나중 시각이어야 서버와 다른 기기에서 잠금이 남는다
  await store.applyPlan({ locks: [{ op: "unlock", path: "개인" }] }, T0 + 60000);
  written = await store.applyPlan({ locks: [{ op: "lock", path: "개인" }] }, T0 + 3000);
  assert.equal(written.locks[0].editedAt, iso(T0 + 60001));
  assert.equal(written.locks[0].deletedAt, null);

  // 같은 경로에 다른 방법으로 들어온 '풀었다'는 줄이 더 나중 시각이어도, 그 줄보다 나중으로 적는다
  await store.locks.applyRemote([serverRow({ ...folderLock("일", T0 + 90000), id: STRAY + "1", deletedAt: iso(T0 + 90000) }, 1)]);
  written = await store.applyPlan({ locks: [{ op: "lock", path: "일" }] }, T0 + 4000);
  assert.deepEqual(written.locks.map((row) => [row.id, row.deletedAt, row.editedAt]), [[lockId(USER, "folder", "일"), null, iso(T0 + 90001)]]);
  assert.equal(written.locks[0].createdAt, iso(T0 + 4000));
  assert.deepEqual(await lockedPaths(store), ["개인", "일"]);
  store.close();
});

test("따라가기: 옮겨진 폴더와 그 아래의 잠금만 새 경로로 옮기고, 옛 경로의 줄은 '풀었다'는 줄로 남긴다", async () => {
  const store = await fresh();
  await store.applyPlan({ locks: ["개인", "개인/사진", "개인/사진/여름", "개인사진", "일/개인"].map((path) => ({ op: "lock", path })) }, T0);

  const written = await store.applyPlan({ locks: [{ op: "follow", from: "개인", to: "보관/나만" }] }, T0 + 5000);
  assert.deepEqual(await lockedPaths(store), ["개인사진", "보관/나만", "보관/나만/사진", "보관/나만/사진/여름", "일/개인"]);
  assert.equal(written.locks.length, 6, "옛 줄 셋은 풀고 새 줄 셋을 만든다");
  for (const path of ["개인", "개인/사진", "개인/사진/여름"]) {
    const old = await rowOf(store, path);
    assert.equal(old.deletedAt, iso(T0 + 5000), path);
    assert.equal(old.dirty, 1);
  }
  for (const path of ["보관/나만", "보관/나만/사진", "보관/나만/사진/여름"]) {
    const moved = await rowOf(store, path);
    assert.deepEqual([moved.deletedAt, moved.editedAt, moved.dirty, moved.kind], [null, iso(T0 + 5000), 1, "folder"], path);
  }
  assert.equal((await rowOf(store, "개인사진")).editedAt, iso(T0), "이름이 같은 글자로 시작할 뿐인 폴더는 건드리지 않는다");
  assert.equal((await rowOf(store, "일/개인")).editedAt, iso(T0));

  // 걸린 잠금이 없는 폴더를 옮기면 아무것도 적지 않는다
  assert.deepEqual((await store.applyPlan({ locks: [{ op: "follow", from: "공개", to: "열린 곳" }] }, T0 + 6000)).locks, []);
  assert.deepEqual((await store.applyPlan({ locks: [{ op: "follow", from: "개인", to: "또 다른 곳" }] }, T0 + 6000)).locks, [], "이미 풀린 옛 줄은 따라가지 않는다");
  // 같은 자리로 옮기는 것은 아무 일도 아니다
  assert.deepEqual((await store.applyPlan({ locks: [{ op: "follow", from: "일/개인", to: "일/개인" }] }, T0 + 6000)).locks, []);
  assert.deepEqual(await lockedPaths(store), ["개인사진", "보관/나만", "보관/나만/사진", "보관/나만/사진/여름", "일/개인"]);
  store.close();
});

test("따라가기: 옮겨 갈 경로가 이미 잠겨 있으면 그대로 두고, 풀었던 줄이 있으면 되살린다", async () => {
  const store = await fresh();
  await store.applyPlan({ locks: [{ op: "lock", path: "가" }, { op: "lock", path: "나" }, { op: "lock", path: "다" }, { op: "unlock", path: "다" }] }, T0);
  // 가 → 나 (이미 잠겨 있다): 옛 줄만 풀린다
  let written = await store.applyPlan({ locks: [{ op: "follow", from: "가", to: "나" }] }, T0 + 1000);
  assert.deepEqual(written.locks.map((row) => [row.path, Boolean(row.deletedAt)]), [["가", true]]);
  assert.equal((await rowOf(store, "나")).editedAt, iso(T0));
  // 나 → 다 (풀었던 줄이 있다): 그 줄을 되살린다
  written = await store.applyPlan({ locks: [{ op: "follow", from: "나", to: "다" }] }, T0 + 2000);
  assert.deepEqual(await lockedPaths(store), ["다"]);
  assert.equal((await rowOf(store, "다")).createdAt, iso(T0));
  assert.equal((await store.locks.all()).length, 3, "줄이 따로 늘지 않는다");
  store.close();
});

test("따라가기: 옮겨 간 경로가 옛 경로와 겹쳐도 잠금이 사라지지 않는다", async () => {
  // 실제 계획에서는 폴더를 자기 아래로 옮길 수 없지만, 지시만 놓고 보아도 잠금을 잃는 길이 없어야 한다.
  const store = await fresh();
  await store.applyPlan({ locks: [{ op: "lock", path: "가" }, { op: "lock", path: "가/가" }] }, T0);
  await store.applyPlan({ locks: [{ op: "follow", from: "가", to: "가/가" }] }, T0 + 1000);
  assert.deepEqual(await lockedPaths(store), ["가/가", "가/가/가"]);
  // 되돌려도 그대로 돌아온다
  await store.applyPlan({ locks: [{ op: "follow", from: "가/가", to: "가" }] }, T0 + 2000);
  assert.deepEqual(await lockedPaths(store), ["가", "가/가"]);
  store.close();
});

test("따라가기: 옮겨 간 경로가 앱의 모양이 아니면 옛 잠금만 푼다", async () => {
  const store = await fresh();
  await store.applyPlan({ locks: [{ op: "lock", path: "가" }, { op: "lock", path: "가/나" }] }, T0);
  const written = await store.applyPlan({ locks: [{ op: "follow", from: "가", to: "다//라" }] }, T0 + 1000);
  assert.equal(written.locks.length, 2);
  assert.ok(written.locks.every((row) => row.deletedAt));
  assert.deepEqual(await lockedPaths(store), []);
  assert.equal((await store.locks.all()).length, 2, "서버가 받지 않을 줄은 만들지 않는다");
  store.close();
});

test("버리기: 그 폴더와 아래 폴더에 걸린 잠금을 모두 푼다", async () => {
  const store = await fresh();
  await store.applyPlan({ locks: ["개인", "개인/사진", "개인/사진/여름", "개인사진", "일"].map((path) => ({ op: "lock", path })) }, T0);
  const written = await store.applyPlan({ locks: [{ op: "drop", path: "개인/사진" }] }, T0 + 1000);
  assert.deepEqual(written.locks.map((row) => row.path).sort(), ["개인/사진", "개인/사진/여름"]);
  assert.deepEqual(await lockedPaths(store), ["개인", "개인사진", "일"]);
  await store.applyPlan({ locks: [{ op: "drop", path: "개인" }] }, T0 + 2000);
  assert.deepEqual(await lockedPaths(store), ["개인사진", "일"], "이름이 같은 글자로 시작할 뿐인 폴더는 그대로다");
  assert.deepEqual((await store.applyPlan({ locks: [{ op: "drop", path: "개인" }] }, T0 + 3000)).locks, [], "걸린 잠금이 없으면 아무것도 적지 않는다");
  store.close();
});

test("잠금 번호: 확인값을 정해진 줄 하나에 적고, 바꾸면 어느 잠금 번호 줄보다도 나중 시각으로 적는다", async () => {
  const store = await fresh();
  const first = await makeVerifier("1234", QUICK);
  const second = await makeVerifier("5678", QUICK);
  const third = await makeVerifier("9999", QUICK);

  let written = await store.applyPlan({ locks: [{ op: "pin", secret: first }] }, T0);
  assert.deepEqual(written.locks, [
    {
      id: lockId(USER, "pin"),
      kind: "pin",
      path: "",
      secret: first,
      createdAt: iso(T0),
      editedAt: iso(T0),
      deletedAt: null,
      rev: 0,
      updatedAt: null,
      dirty: 1,
      syncError: null,
    },
  ]);
  assert.equal(pinOf(await store.locks.all()), first);
  assert.equal(LOCK_CODEC.findProblem(written.locks[0]), null, "서버가 받을 모양이다");

  // 읽을 수 없는 확인값은 적지 않는다 (잠금 번호 자체나 빈 값이 잘못 넘어와도 있던 번호가 남는다)
  for (const bad of ["1234", "", null, undefined, first + "A", first.replace(":1000:", ":999:"), { secret: first }]) {
    assert.deepEqual((await store.applyPlan({ locks: [{ op: "pin", secret: bad }] }, T0 + 500)).locks, [], String(bad));
  }
  assert.equal(pinOf(await store.locks.all()), first);

  // 바꾸기: 같은 줄에 적는다
  written = await store.applyPlan({ locks: [{ op: "pin", secret: second }] }, T0 + 1000);
  assert.deepEqual(written.locks.map((row) => [row.id, row.secret, row.editedAt, row.createdAt]), [[lockId(USER, "pin"), second, iso(T0 + 1000), iso(T0)]]);
  assert.equal((await store.locks.all()).length, 1);

  // 다른 방법으로 들어온 잠금 번호 줄이 더 나중 시각이어도, 새로 정한 번호가 이긴다
  const stray = { ...createLock({ id: STRAY + "1", kind: "pin", secret: third }, T0 + 90000) };
  await store.locks.applyRemote([serverRow(stray, 1)]);
  assert.equal(pinOf(await store.locks.all()), third, "지금은 더 나중 줄의 번호가 쓰인다");
  written = await store.applyPlan({ locks: [{ op: "pin", secret: first }] }, T0 + 2000);
  assert.equal(written.locks[0].editedAt, iso(T0 + 90001));
  assert.equal(pinOf(await store.locks.all()), first);

  // 지워진 줄이었어도 되살려 적는다
  await store.locks.applyRemote([serverRow({ ...written.locks[0], deletedAt: iso(T0 + 95000), editedAt: iso(T0 + 95000) }, 2)]);
  assert.equal(pinOf(await store.locks.all()), third);
  written = await store.applyPlan({ locks: [{ op: "pin", secret: second }] }, T0 + 3000);
  assert.deepEqual([written.locks[0].deletedAt, written.locks[0].editedAt], [null, iso(T0 + 95001)]);
  assert.equal(pinOf(await store.locks.all()), second);

  // 잠금 번호 줄은 잠긴 범위에 끼지 않고, 폴더를 풀거나 버려도 남는다
  await store.applyPlan({ locks: [{ op: "lock", path: "개인" }, { op: "drop", path: "개인" }, { op: "unlock", path: "" }, { op: "follow", from: "개인", to: "다른 곳" }] }, T0 + 4000);
  assert.equal(pinOf(await store.locks.all()), second);
  assert.deepEqual(await lockedPaths(store), []);
  store.close();
});

test("잠금 번호, 처음 정하기(first): 적는 순간에 쓰이는 번호가 없을 때만 적는다", async () => {
  const store = await fresh();
  const mine = await makeVerifier("1234", QUICK);
  const theirs = await makeVerifier("5678", QUICK);
  const pinRows = (written) => written.locks.filter((row) => row.kind === "pin");

  // 아무 번호도 없으면 적는다
  let written = await store.applyPlan({ locks: [{ op: "pin", secret: mine, first: true }] }, T0);
  assert.deepEqual(pinRows(written).map((row) => row.secret), [mine]);
  assert.equal(pinOf(await store.locks.all()), mine);

  // 이미 번호가 있으면 적지 않는다 (화면이 "아직 없다"고 본 뒤에 다른 창이나 다른 기기의 번호가 들어온 경우다)
  written = await store.applyPlan({ locks: [{ op: "pin", secret: theirs, first: true }] }, T0 + 1000);
  assert.deepEqual(written.locks, [], "적은 줄이 없다는 것으로 화면이 알게 된다");
  assert.equal(pinOf(await store.locks.all()), mine, "있던 번호가 그대로다");
  store.close();

  // 다른 기기에서 정한 번호를 받아 둔 기기: 이 앱의 줄이 아니어도(식별자가 달라도) 번호가 있는 것이다
  const other = await fresh();
  await other.locks.applyRemote([serverRow({ ...createLock({ id: STRAY + "1", kind: "pin", secret: theirs }, T0) }, 1)]);
  written = await other.applyPlan({ locks: [{ op: "pin", secret: mine, first: true }] }, T0 + 90000);
  assert.deepEqual(written.locks, []);
  assert.equal(pinOf(await other.locks.all()), theirs);

  // 번호 줄이 있어도 쓰이지 않는 것(지운 줄, 읽을 수 없는 확인값)뿐이면 번호가 없는 것이다: 적는다
  await other.locks.applyRemote([
    serverRow({ ...createLock({ id: STRAY + "1", kind: "pin", secret: theirs }, T0), deletedAt: iso(T0 + 100000), editedAt: iso(T0 + 100000) }, 2),
    serverRow({ ...createLock({ id: STRAY + "2", kind: "pin", secret: "pbkdf2-sha256:600000:짧다:짧다" }, T0 + 100000) }, 3),
  ]);
  assert.equal(pinOf(await other.locks.all()), "");
  written = await other.applyPlan({ locks: [{ op: "pin", secret: mine, first: true }] }, T0 + 200000);
  assert.deepEqual(pinRows(written).map((row) => row.secret), [mine]);
  assert.equal(pinOf(await other.locks.all()), mine);
  other.close();

  // 한 묶음 안에서도 앞의 지시가 적은 것을 본다: 두 번째 '처음 정하기'는 적히지 않는다.
  // 번호가 적히지 않아도 같은 묶음의 다른 지시는 그대로 한다 (번호와 잠금을 함께 물러야 하면 화면이 따로 적는다).
  const third = await fresh();
  written = await third.applyPlan(
    { locks: [{ op: "pin", secret: mine, first: true }, { op: "pin", secret: theirs, first: true }, { op: "lock", path: "개인" }] },
    T0,
  );
  assert.deepEqual(written.locks.map((row) => [row.kind, row.path, row.secret]).sort(), [["folder", "개인", ""], ["pin", "", mine]]);
  written = await third.applyPlan({ locks: [{ op: "pin", secret: theirs, first: true }, { op: "lock", path: "일" }] }, T0 + 1000);
  assert.deepEqual(written.locks.map((row) => [row.kind, row.path]), [["folder", "일"]], "번호는 적히지 않고 잠금만 적혔다");
  assert.equal(pinOf(await third.locks.all()), mine);
  third.close();
});

test("잠금 번호, 바꾸기(from): 적는 순간에 쓰이는 번호가 방금 확인한 바로 그 번호일 때만 적는다", async () => {
  const store = await fresh();
  const old = await makeVerifier("1234", QUICK);
  const next = await makeVerifier("5678", QUICK);
  const theirs = await makeVerifier("9999", QUICK);
  await store.applyPlan({ locks: [{ op: "pin", secret: old }] }, T0);

  // 확인한 번호가 그대로 쓰이고 있으면 바꾼다
  let written = await store.applyPlan({ locks: [{ op: "pin", secret: next, from: old }] }, T0 + 1000);
  assert.deepEqual(written.locks.map((row) => row.secret), [next]);
  assert.equal(pinOf(await store.locks.all()), next);

  // 그 사이 번호가 달라졌으면 적지 않는다: 옛 번호만 아는 사람이 새 번호를 덮어쓰지 못한다
  written = await store.applyPlan({ locks: [{ op: "pin", secret: theirs, from: old }] }, T0 + 2000);
  assert.deepEqual(written.locks, []);
  assert.equal(pinOf(await store.locks.all()), next);

  // 다른 기기에서 바꾼 번호가 그 사이 도착한 경우도 같다 (더 나중 시각의 다른 줄이 쓰이게 되었다)
  await store.locks.applyRemote([serverRow({ ...createLock({ id: STRAY + "1", kind: "pin", secret: theirs }, T0 + 90000) }, 1)]);
  assert.equal(pinOf(await store.locks.all()), theirs);
  written = await store.applyPlan({ locks: [{ op: "pin", secret: old, from: next }] }, T0 + 100000);
  assert.deepEqual(written.locks, []);
  assert.equal(pinOf(await store.locks.all()), theirs);
  // 지금 쓰이는 번호를 확인했으면 바꾼다 (새 번호는 어느 번호 줄보다도 나중 시각이 된다)
  written = await store.applyPlan({ locks: [{ op: "pin", secret: old, from: theirs }] }, T0 + 100000);
  assert.deepEqual(written.locks.map((row) => [row.secret, row.editedAt]), [[old, iso(T0 + 100000)]]);
  assert.equal(pinOf(await store.locks.all()), old);

  // 한 묶음 안에서도 앞의 지시가 적은 것을 본다
  written = await store.applyPlan({ locks: [{ op: "pin", secret: next, from: old }, { op: "pin", secret: theirs, from: old }] }, T0 + 200000);
  assert.deepEqual(written.locks.map((row) => row.secret), [next], "두 번째 지시는 이미 달라진 번호를 대고 있다");
  assert.equal(pinOf(await store.locks.all()), next);

  // 확인한 번호라고 넘긴 것이 확인값이 아니면 적지 않는다. 번호가 없는 기기에서 빈 값을 대도 '처음 정하기'가 되지 않는다.
  for (const from of ["", null, undefined, 0, "1234", next + "A", { secret: next }]) {
    assert.deepEqual((await store.applyPlan({ locks: [{ op: "pin", secret: theirs, from }] }, T0 + 300000)).locks, [], String(from));
  }
  const empty = await fresh();
  for (const from of ["", null, old]) {
    assert.deepEqual((await empty.applyPlan({ locks: [{ op: "pin", secret: theirs, from }] }, T0)).locks, [], String(from));
  }
  assert.equal(pinOf(await empty.locks.all()), "");
  // 둘을 함께 주면 둘 다 맞아야 하는데, 함께 맞을 수는 없다: 적지 않는다
  assert.deepEqual((await store.applyPlan({ locks: [{ op: "pin", secret: theirs, from: next, first: true }] }, T0 + 400000)).locks, []);
  assert.deepEqual((await empty.applyPlan({ locks: [{ op: "pin", secret: theirs, from: "", first: true }] }, T0)).locks, []);

  // 조건이 없는 지시는 무엇이 쓰이고 있든 적는다 (로그인 비밀번호로 본인임을 확인한 '잊었을 때'의 길만 쓴다)
  written = await store.applyPlan({ locks: [{ op: "pin", secret: theirs }] }, T0 + 500000);
  assert.deepEqual(written.locks.map((row) => row.secret), [theirs]);
  assert.equal(pinOf(await store.locks.all()), theirs);
  store.close();
  empty.close();
});

test("한 묶음: 지시는 적힌 순서대로 하고, 돌려주는 것은 끝난 뒤의 줄들이다", async () => {
  const store = await fresh();
  const secret = await makeVerifier("1234", QUICK);
  const written = await store.applyPlan(
    {
      locks: [
        { op: "pin", secret },
        { op: "lock", path: "가" },
        { op: "lock", path: "나" },
        { op: "unlock", path: "가" },
        { op: "follow", from: "나", to: "다" },
        { op: "lock", path: "가" },
      ],
    },
    T0,
  );
  assert.deepEqual(await lockedPaths(store), ["가", "다"]);
  assert.equal(pinOf(await store.locks.all()), secret);
  const sort = (rows) => [...rows].sort((a, b) => (a.id < b.id ? -1 : 1));
  assert.deepEqual(sort(written.locks), sort(await store.locks.all()), "같은 줄을 여러 번 고쳐도 한 번만, 마지막 모습으로 돌려준다");
  assert.equal(written.locks.length, 4);
  // 한 묶음 안에서 같은 줄을 거듭 고쳐도 수정 시각은 뒤로만 간다
  assert.equal((await rowOf(store, "가")).editedAt, iso(T0 + 2));
  store.close();
});

test("한 묶음: 도중에 실패하면 항목도 폴더도 잠금도 바뀌지 않는다", async () => {
  const store = await fresh();
  const item = createItem({ url: "https://example.com/x", title: "글", folder: "개인" }, T0).item;
  await store.applyPlan({ newItems: [item], locks: [{ op: "lock", path: "개인" }] }, T0);
  const before = { items: await store.all(), folders: await store.folders.all(), locks: await store.locks.all() };

  // 잠금 지시의 값이 깨져 있어 적는 도중에 오류가 난다
  const broken = { get op() { throw new Error("깨진 지시"); } };
  await assert.rejects(
    store.applyPlan({ items: [{ id: item.id, patch: { folder: "나만" } }], folders: [{ op: "ensure", path: "새 폴더" }], locks: [{ op: "follow", from: "개인", to: "나만" }, broken] }, T0 + 1000),
    /깨진 지시/,
  );
  assert.deepEqual({ items: await store.all(), folders: await store.folders.all(), locks: await store.locks.all() }, before);

  // 항목 쪽에서 실패해도 잠금은 적히지 않는다
  await assert.rejects(
    store.applyPlan({ items: [{ id: item.id, patch: () => { throw new Error("항목에서 실패"); } }], locks: [{ op: "unlock", path: "개인" }] }, T0 + 2000),
    /항목에서 실패/,
  );
  assert.deepEqual(await lockedPaths(store), ["개인"]);
  store.close();
});

// ------------------------------------------------------------ 폴더를 바꾸는 계획과 함께

test("잠근 폴더의 이름을 바꾸면 잠금이 새 이름으로 따라간다 (안에 따로 잠근 폴더도 함께)", async () => {
  const a = await device();
  const inner = await a.add("개인/사진", T0);
  const top = await a.add("개인", T0);
  await a.add("개인사진", T0);
  await a.lock("개인", T0 + 100);
  await a.lock("개인/사진", T0 + 100);
  await a.lock("개인사진", T0 + 100);

  const result = await a.run(planRename, { path: "개인", name: "나만" }, T0 + 1000);
  assert.equal(result.ok, true);
  assert.deepEqual(result.plan.locks, [{ op: "follow", from: "개인", to: "나만" }]);
  assert.deepEqual(await a.locked(), ["개인사진", "나만", "나만/사진"]);
  assert.equal(await a.folderOf(inner), "나만/사진");
  assert.equal(await a.folderOf(top), "나만");
  const area = await a.area();
  for (const item of await a.store.all()) assert.equal(area.covers(item.folder), true, `${item.folder} 의 항목은 여전히 잠긴 범위 안이다`);
  assert.equal(result.written.locks.length, 4, "옛 줄 둘은 풀고 새 줄 둘을 만든다");
  assert.equal((await rowOf(a.store, "개인사진")).editedAt, iso(T0 + 100), "이웃 폴더의 잠금은 그대로다");

  // 같은 이름으로 바꾸면 아무것도 적지 않는다
  const same = await a.run(planRename, { path: "나만", name: "나만" }, T0 + 2000);
  assert.deepEqual([same.unchanged, same.plan.locks, same.written.locks], [true, [], []]);
});

test("잠근 폴더를 품은 윗단계 폴더의 이름을 바꾸거나 옮겨도 잠금이 따라간다", async () => {
  const a = await device();
  const secret = await a.add("일/비밀/계약", T0);
  await a.add("일/공개", T0);
  await a.add("보관", T0);
  await a.lock("일/비밀", T0 + 100);

  await a.run(planRename, { path: "일", name: "업무" }, T0 + 1000);
  assert.deepEqual(await a.locked(), ["업무/비밀"]);
  assert.equal(await a.folderOf(secret), "업무/비밀/계약");

  const moved = await a.run(planMove, { path: "업무", parent: "보관" }, T0 + 2000);
  assert.deepEqual(moved.plan.locks, [{ op: "follow", from: "업무", to: "보관/업무" }]);
  assert.deepEqual(await a.locked(), ["보관/업무/비밀"]);
  assert.equal(await a.folderOf(secret), "보관/업무/비밀/계약");
  assert.equal((await a.area()).covers(await a.folderOf(secret)), true);

  // 맨 위로 꺼내도 따라온다
  await a.run(planMove, { path: "보관/업무/비밀", parent: "" }, T0 + 3000);
  assert.deepEqual(await a.locked(), ["비밀"]);
  assert.equal(await a.folderOf(secret), "비밀/계약");
});

test("잠그지 않은 폴더를 바꾸는 계획은 잠금 줄을 하나도 적지 않는다", async () => {
  const a = await device();
  await a.add("공개/글", T0);
  await a.add("개인", T0);
  await a.lock("개인", T0 + 100);
  const before = await a.store.locks.all();

  const renamed = await a.run(planRename, { path: "공개", name: "열린 곳" }, T0 + 1000);
  assert.deepEqual(renamed.plan.locks, [{ op: "follow", from: "공개", to: "열린 곳" }], "계획은 늘 따라가라고 적는다 (걸린 잠금이 있는지는 적는 순간에 본다)");
  assert.deepEqual(renamed.written.locks, []);
  const created = await a.run(planCreate, { parent: "", name: "새 폴더" }, T0 + 2000);
  assert.deepEqual([created.plan.locks, created.written.locks], [[], []]);
  const deleted = await a.run(planDelete, { path: "열린 곳", mode: "move", target: "" }, T0 + 3000);
  assert.equal(deleted.unlocks, true, "걸린 잠금이 있는지는 계획이 알지 못한다. 풀라는 지시만 넣는다");
  assert.deepEqual(deleted.written.locks, []);
  assert.deepEqual(await a.store.locks.all(), before);
});

test("계획을 세운 뒤에 도착한 잠금도 폴더와 함께 따라간다 (적는 순간의 잠금 줄을 본다)", async () => {
  const a = await device();
  const item = await a.add("개인", T0);
  // 화면이 이름 바꾸기 계획을 세웠다. 이때 이 기기는 그 폴더가 잠긴 줄 모른다.
  const planned = planRename(await a.state(), { path: "개인", name: "나만" }, T0 + 1000);
  // 그 사이 다른 기기에서 잠근 것이 도착했다
  await a.store.locks.applyRemote([serverRow(folderLock("개인", T0 + 500), 1)]);
  assert.deepEqual(await a.locked(), ["개인"]);

  await a.store.applyPlan(planned.plan, T0 + 1000);
  assert.equal(await a.folderOf(item), "나만");
  assert.deepEqual(await a.locked(), ["나만"], "옮겨진 항목이 잠긴 범위 밖으로 나오지 않는다");
});

test("폴더를 지우며 항목을 다른 곳으로 옮기면 그 폴더와 아래 폴더의 잠금을 푼다", async () => {
  const a = await device();
  const inner = await a.add("개인/사진", T0);
  await a.add("개인", T0);
  await a.add("보관", T0);
  await a.add("개인사진", T0);
  for (const path of ["개인", "개인/사진", "개인사진"]) await a.lock(path, T0 + 100);

  const result = await a.run(planDelete, { path: "개인", mode: "move", target: "보관" }, T0 + 1000);
  assert.equal(result.ok, true);
  assert.equal(result.unlocks, true, "잠금이 풀린다고 알려 준다");
  assert.deepEqual(result.plan.locks, [{ op: "drop", path: "개인" }]);
  assert.deepEqual(await a.locked(), ["개인사진"]);
  assert.equal(await a.folderOf(inner), "보관");
  assert.equal(result.written.locks.length, 2);
  assert.ok(result.written.locks.every((row) => row.deletedAt === iso(T0 + 1000)));

  // 폴더 없음으로 꺼내며 지울 때도 같다
  await a.lock("보관", T0 + 2000);
  const out = await a.run(planDelete, { path: "보관" }, T0 + 3000);
  assert.equal(out.unlocks, true);
  assert.deepEqual(out.plan.locks, [{ op: "drop", path: "보관" }]);
  assert.deepEqual(await a.locked(), ["개인사진"]);
  assert.equal(await a.folderOf(inner), "");
});

test("폴더를 지우며 항목을 옮겨도, 그 폴더에 있던 항목이 휴지통에 남아 있으면 잠금을 풀지 않는다", async () => {
  const a = await device();
  const live = await a.add("개인", T0);
  const gone = await a.add("개인", T0);
  await a.add("보관", T0);
  await a.lock("개인", T0 + 100);
  await a.trash(gone, T0 + 200);
  const before = await a.store.locks.all();

  const result = await a.run(planDelete, { path: "개인", mode: "move", target: "보관" }, T0 + 1000);
  assert.equal(result.ok, true);
  assert.equal(result.unlocks, false, "잠금이 남는다고 알려 준다");
  assert.equal(result.items, 1, "옮기는 것은 살아 있는 항목뿐이다");
  assert.deepEqual(result.plan.locks, [], "잠금을 푸는 지시가 없다");
  assert.deepEqual(result.written.locks, []);
  assert.deepEqual(await a.store.locks.all(), before, "잠금 줄이 그대로다");
  assert.equal(await a.folderOf(live), "보관");
  assert.deepEqual(await a.explicit(), ["보관"], "폴더는 지워졌다");

  // 휴지통에 있던 항목은 있던 폴더를 그대로 기억하고, 여전히 잠긴 범위 안이다 (휴지통에서도 가려진다)
  const trashed = await a.store.get(gone.id);
  assert.deepEqual([trashed.folder, trashed.deletedAt], ["개인", iso(T0 + 200)]);
  assert.equal((await a.area()).covers(trashed.folder), true);

  // 되살리면 폴더가 다시 생기고, 잠긴 채로 돌아온다
  await a.store.patchLocal([{ id: gone.id, patch: { deletedAt: null } }], T0 + 2000);
  assert.deepEqual(await a.explicit(), ["개인", "보관"]);
  assert.deepEqual(await a.locked(), ["개인"]);
  assert.equal((await a.area()).doorOf(await a.folderOf(gone)), "개인");

  // 살아 있는 항목이 하나도 없는 폴더도 같다 (화면은 이때 어떻게 할지 묻지 않고 '옮기기'로 지운다)
  const b = await device();
  const only = await b.add("비밀/계약", T0);
  await b.lock("비밀", T0 + 100);
  await b.trash(only, T0 + 200);
  const empty = await b.run(planDelete, { path: "비밀" }, T0 + 1000);
  assert.deepEqual([empty.ok, empty.items, empty.folders, empty.unlocks], [true, 0, 1, false]);
  assert.deepEqual(empty.plan.locks, []);
  assert.deepEqual(await b.explicit(), []);
  assert.deepEqual(await b.locked(), ["비밀"]);
  assert.equal((await b.area()).covers((await b.store.get(only.id)).folder), true);
});

test("폴더를 지우며 항목을 옮길 때, 휴지통에 보이지 않는 지운 항목은 잠금을 붙잡지 않는다 (기간이 지난 것, 다른 폴더의 것)", async () => {
  const now = T0 + 40 * DAY;
  const a = await device();
  await a.add("개인", T0);
  const expired = await a.add("개인/사진", T0);
  const ancient = await a.add("개인", T0);
  const neighbour = await a.add("개인사진", T0);
  const loose = await a.add("", T0);
  for (const path of ["개인", "개인/사진", "개인사진"]) await a.lock(path, T0 + 100);
  // 휴지통에 보이는 기간을 꼭 채운 것, 지운 날이 아주 오래전(1970년)으로 적힌 것.
  // (휴지통을 비운 항목이 그 날짜를 갖는다. 그런 항목은 폴더 칸도 비어 있어 애초에 이 폴더의 것으로 세지 않는다.)
  await a.trash(expired, T0 + 200, now - TRASH_DAYS * DAY);
  await a.trash(ancient, T0 + 200, 0);
  assert.equal((await a.store.get(ancient.id)).deletedAt, "1970-01-01T00:00:00.000Z");
  // 휴지통에 있지만 이 폴더의 것이 아닌 것: 이름이 이 폴더의 이름으로 시작하는 이웃 폴더, 폴더 없음
  await a.trash(neighbour, T0 + 200, now - DAY);
  await a.trash(loose, T0 + 200, now - DAY);

  const result = await a.run(planDelete, { path: "개인", mode: "move", target: "" }, now);
  assert.deepEqual([result.ok, result.items, result.unlocks], [true, 1, true]);
  assert.deepEqual(result.plan.locks, [{ op: "drop", path: "개인" }]);
  assert.deepEqual(await a.locked(), ["개인사진"], "이 폴더와 아래 폴더의 잠금만 풀렸다");
  assert.equal((await a.store.get(expired.id)).folder, "개인/사진", "지운 항목은 옮기지 않는다");

  // 기간이 1밀리초라도 남았으면 아직 휴지통에 보인다. 그러면 잠금이 남는다
  const b = await device();
  const almost = await b.add("개인/사진", T0);
  await b.lock("개인", T0 + 100);
  await b.trash(almost, T0 + 200, now - TRASH_DAYS * DAY + 1);
  const kept = await b.run(planDelete, { path: "개인" }, now);
  assert.deepEqual([kept.ok, kept.unlocks], [true, false]);
  assert.deepEqual(kept.plan.locks, []);
  assert.deepEqual(await b.locked(), ["개인"]);

  // 기준은 계획을 세우는 시각이다. 이 컴퓨터의 시계가 아니다.
  const real = Date.now();
  const c = await device();
  const yesterday = await c.add("개인", real - 2 * DAY);
  await c.lock("개인", real - 2 * DAY);
  await c.trash(yesterday, real - DAY);
  assert.equal(planDelete(await c.state(), { path: "개인" }, real + 100 * DAY).unlocks, true, "100일 뒤에 세운 계획에서는 기간이 지났다");
  assert.equal(planDelete(await c.state(), { path: "개인" }, real).unlocks, false);
  const d = await device();
  const longAgo = await d.add("개인", real - 101 * DAY);
  await d.lock("개인", real - 101 * DAY);
  await d.trash(longAgo, real - 100 * DAY);
  assert.equal(planDelete(await d.state(), { path: "개인" }, real - 99 * DAY).unlocks, false, "지운 이튿날에 세운 계획에서는 아직 휴지통에 있다");
  assert.equal(planDelete(await d.state(), { path: "개인" }, real).unlocks, true);
});

test("폴더를 지우며 항목을 옮길 때, 따로 잠근 아래 폴더에만 휴지통 항목이 있어도 잠금은 모두 남는다", async () => {
  const a = await device();
  const top = await a.add("개인", T0);
  const inner = await a.add("개인/사진", T0);
  await a.add("개인사진", T0);
  await a.add("보관", T0);
  for (const path of ["개인/사진", "개인", "개인사진"]) await a.lock(path, T0 + 100);
  await a.trash(inner, T0 + 200);
  const before = await a.store.locks.all();

  const result = await a.run(planDelete, { path: "개인", mode: "move", target: "보관" }, T0 + 1000);
  assert.deepEqual([result.ok, result.items, result.folders, result.unlocks], [true, 1, 1, false]);
  assert.deepEqual(result.plan.locks, []);
  assert.deepEqual(await a.store.locks.all(), before, "윗단계의 잠금도, 아래 폴더에 따로 건 잠금도 그대로다");
  assert.deepEqual(await a.locked(), ["개인", "개인/사진", "개인사진"]);
  assert.equal(await a.folderOf(top), "보관");
  const trashed = await a.store.get(inner.id);
  assert.equal(trashed.folder, "개인/사진");
  assert.equal((await a.area()).covers(trashed.folder), true);

  // 아래 폴더만 지울 때도 같다: 휴지통 항목이 있는 폴더에 건 잠금은 남는다
  const b = await device();
  await b.add("개인", T0);
  const photo = await b.add("개인/사진", T0);
  const text = await b.add("개인/글", T0);
  for (const path of ["개인", "개인/사진", "개인/글"]) await b.lock(path, T0 + 100);
  await b.trash(photo, T0 + 200);
  const sub = await b.run(planDelete, { path: "개인/사진" }, T0 + 1000);
  assert.deepEqual([sub.ok, sub.unlocks], [true, false]);
  assert.deepEqual(await b.locked(), ["개인", "개인/글", "개인/사진"]);
  // 휴지통 항목이 없는 아래 폴더를 지우면 그 폴더에 건 잠금만 풀린다. 다른 폴더의 휴지통 항목은 상관없다
  const other = await b.run(planDelete, { path: "개인/글", mode: "move", target: "개인" }, T0 + 2000);
  assert.deepEqual([other.ok, other.items, other.unlocks], [true, 1, true]);
  assert.deepEqual(await b.locked(), ["개인", "개인/사진"]);
  assert.equal(await b.folderOf(text), "개인");

  // 지우는 폴더 자신은 잠그지 않았어도, 그 아래 어디든 휴지통 항목이 있으면 아래에 건 잠금을 하나도 풀지 않는다
  const c = await device();
  const secret = await c.add("일/비밀", T0);
  const open = await c.add("일/공개", T0);
  await c.lock("일/비밀", T0 + 100);
  await c.trash(open, T0 + 200);
  const whole = await c.run(planDelete, { path: "일" }, T0 + 1000);
  assert.deepEqual([whole.ok, whole.items, whole.unlocks], [true, 1, false]);
  assert.deepEqual(await c.locked(), ["일/비밀"]);
  assert.equal(await c.folderOf(secret), "", "살아 있는 항목은 사람이 정한 대로 옮겨졌다");
});

test("폴더를 지우며 항목을 휴지통으로 보내면 잠금은 남는다: 휴지통의 항목도, 되살린 폴더도 잠긴 채다", async () => {
  const a = await device();
  const inner = await a.add("개인/사진", T0);
  const top = await a.add("개인", T0);
  await a.lock("개인", T0 + 100);
  await a.lock("개인/사진", T0 + 100);
  const before = await a.store.locks.all();

  const result = await a.run(planDelete, { path: "개인", mode: "trash" }, T0 + 1000);
  assert.equal(result.ok, true);
  assert.equal(result.unlocks, false);
  assert.deepEqual(result.plan.locks, [], "휴지통으로 보낼 때는 잠금을 풀지 않는다");
  assert.deepEqual(result.written.locks, []);
  assert.deepEqual(await a.store.locks.all(), before, "잠금 줄이 그대로다");
  assert.deepEqual(await a.explicit(), [], "폴더는 지워졌다");

  // 휴지통의 항목은 있던 폴더를 기억하고, 그 폴더는 여전히 잠긴 범위다
  const trashed = await a.store.get(inner.id);
  assert.equal(trashed.deletedAt, iso(T0 + 1000));
  assert.equal(trashed.folder, "개인/사진");
  let area = await a.area();
  assert.equal(area.covers(trashed.folder), true);
  assert.equal(area.covers((await a.store.get(top.id)).folder), true);

  // 항목을 되살리면 폴더가 다시 생기고, 잠긴 채로 돌아온다
  await a.store.patchLocal([{ id: inner.id, patch: { deletedAt: null } }], T0 + 2000);
  assert.deepEqual(await a.explicit(), ["개인", "개인/사진"]);
  area = await a.area();
  assert.deepEqual(area.paths, ["개인", "개인/사진"]);
  assert.equal(area.doorOf(await a.folderOf(inner)), "개인");

  // 지운 폴더를 폴더째 되살려도(planRestore) 잠긴 채다
  const b = await device();
  await b.add("일/비밀", T0);
  await b.lock("일/비밀", T0 + 100);
  await b.run(planDelete, { path: "일", mode: "trash" }, T0 + 1000);
  await b.store.applyPlan(planRestore(await b.state(), [{ path: "일/비밀", sortOrder: null }]), T0 + 2000);
  assert.deepEqual(await b.explicit(), ["일", "일/비밀"]);
  assert.deepEqual(await b.locked(), ["일/비밀"]);
});

// ------------------------------------------------------------ 서버와 맞추기

test("받은 잠금 줄 반영: 나중에 고친 쪽이 남는다 (받을 때도, 올린 뒤에도)", async () => {
  const store = await fresh();
  const mine = (await store.applyPlan({ locks: [{ op: "lock", path: "개인" }] }, T0 + 5000)).locks[0];

  // 다른 기기가 더 먼저(T0+2000) 푼 줄이 뒤늦게 도착: 이 기기의 잠금이 남는다
  const olderOff = { ...mine, deletedAt: iso(T0 + 2000), editedAt: iso(T0 + 2000) };
  let changed = await store.locks.applyRemote([serverRow(olderOff, 3)]);
  let stored = await store.locks.get(mine.id);
  assert.deepEqual([stored.deletedAt, stored.dirty, stored.rev], [null, 1, 3], "잠금은 남고 서버 번호만 기억한다");
  assert.equal(changed.length, 1);
  assert.equal(await store.locks.getMeta("cursor"), 3);
  assert.equal(await store.getMeta("cursor"), undefined, "항목의 '받은 번호'와 섞이지 않는다");

  // 올리면 서버가 받아 주고, 올릴 것 표시가 지워진다
  changed = await store.locks.markPushed([stored], [{ id: mine.id, rev: 4, edited_at: stored.editedAt, updated_at: iso(T0 + 6000) }]);
  stored = await store.locks.get(mine.id);
  assert.deepEqual([stored.dirty, stored.rev, stored.updatedAt, stored.deletedAt], [0, 4, iso(T0 + 6000), null]);
  assert.deepEqual(await store.locks.countPending(), { waiting: 0, failed: 0 });

  // 다른 기기가 더 나중에(T0+9000) 푼 줄이 도착: 이 기기에서도 풀린다
  const newerOff = { ...mine, deletedAt: iso(T0 + 9000), editedAt: iso(T0 + 9000) };
  await store.locks.applyRemote([serverRow(newerOff, 5)]);
  stored = await store.locks.get(mine.id);
  assert.deepEqual([stored.deletedAt, stored.dirty, stored.rev], [iso(T0 + 9000), 0, 5]);
  assert.deepEqual(await lockedPaths(store), []);

  // 이 기기에서 그 뒤에 다시 잠갔으면, 그보다 오래된 줄이 와도 잠금이 남는다
  await store.applyPlan({ locks: [{ op: "lock", path: "개인" }] }, T0 + 9500);
  await store.locks.applyRemote([serverRow(newerOff, 6)]);
  assert.deepEqual(await lockedPaths(store), ["개인"]);
  assert.equal((await store.locks.get(mine.id)).dirty, 1);

  // 잠금 번호 줄과 모르는 종류의 줄도 그대로 받아 둔다
  const secret = await makeVerifier("1234", QUICK);
  await store.locks.applyRemote([
    serverRow(createLock({ id: lockId(USER, "pin"), kind: "pin", secret }, T0), 7),
    { ...serverRow(folderLock("나중"), 8), id: STRAY + "9", kind: "later" },
  ]);
  assert.equal(pinOf(await store.locks.all()), secret);
  assert.equal((await store.locks.get(STRAY + "9")).kind, "later");
  assert.deepEqual(await lockedPaths(store), ["개인"], "모르는 종류의 줄은 잠금으로 치지 않는다");
  store.close();
});

test("먼저 받기: 받은 줄 가운데 살아 있는 줄만 반영하고, 어디까지 받았는지는 올리지 않는다. 푼 줄은 제 차례에 반영된다", async () => {
  const store = await fresh();
  // 이 기기가 아는 것: '개인'이 잠겨 있다 (서버 번호 1)
  await store.locks.applyRemote([serverRow(folderLock("개인"), 1)]);
  assert.equal(await store.locks.getMeta("cursor"), 1);

  // 다른 기기가 '개인'을 '나만'으로 바꿨다: 새 이름의 잠금(2), 옛 이름을 푼 줄(3). 잠금 번호도 정했다(4).
  const secret = await makeVerifier("482913", QUICK);
  const rows = [
    serverRow(folderLock("나만", T0 + 1000), 2),
    serverRow(folderLock("개인", T0, { editedAt: iso(T0 + 1000), deletedAt: iso(T0 + 1000) }), 3),
    serverRow(createLock({ id: lockId(USER, "pin"), kind: "pin", secret }, T0 + 1000), 4),
  ];
  const early = await store.locks.applyRemote(rows, { only: LOCK_CODEC.goesFirst });
  assert.deepEqual(early.map((row) => [row.kind, row.path, row.rev, row.dirty]), [["folder", "나만", 2, 0], ["pin", "", 4, 0]]);
  assert.deepEqual(await lockedPaths(store), ["개인", "나만"], "옛 이름은 아직 잠겨 있다 (항목이 옮겨 오기 전이다)");
  assert.equal(pinOf(await store.locks.all()), secret);
  assert.equal(await store.locks.getMeta("cursor"), 1, "어디까지 받았는지는 그대로다");

  // 제 차례의 받기: 같은 줄들이 다시 온다. 푼 줄만 새로 반영되고, 먼저 반영한 줄은 '이미 아는 줄'로 지나간다.
  const regular = await store.locks.applyRemote(rows);
  assert.deepEqual(regular.map((row) => [row.path, Boolean(row.deletedAt)]), [["개인", true]]);
  assert.deepEqual(await lockedPaths(store), ["나만"]);
  assert.equal(await store.locks.getMeta("cursor"), 4);

  // 먼저 받을 때도 '나중에 고친 쪽이 남는다'는 그대로다: 이 기기에서 더 나중에 푼 폴더를 서버의 옛 잠금이 되살리지 않는다
  await store.applyPlan({ locks: [{ op: "unlock", path: "나만" }] }, T0 + 9000);
  const older = serverRow(folderLock("나만", T0 + 1000, { editedAt: iso(T0 + 2000) }), 5);
  const kept = await store.locks.applyRemote([older], { only: LOCK_CODEC.goesFirst });
  assert.deepEqual(kept.map((row) => [row.path, Boolean(row.deletedAt), row.dirty, row.rev]), [["나만", true, 1, 5]]);
  assert.deepEqual(await lockedPaths(store), []);
  // 서버의 잠금이 더 나중이면 그쪽이 남는다 (다른 기기가 그 뒤에 다시 잠갔다)
  const newer = serverRow(folderLock("나만", T0 + 1000, { editedAt: iso(T0 + 20000) }), 6);
  await store.locks.applyRemote([newer], { only: LOCK_CODEC.goesFirst });
  assert.deepEqual(await lockedPaths(store), ["나만"]);
  assert.equal(await store.locks.getMeta("cursor"), 4);
  store.close();
});

test("한 기기에서 잠그고 잠금 번호를 정하면 다른 기기에 나타나고, 푼 것도 전해진다", async () => {
  const a = await device();
  const b = await device(a.servers);
  const secret = await makeVerifier("482913", QUICK);
  await a.add("개인/사진", T0);
  await a.store.applyPlan({ locks: [{ op: "pin", secret }, { op: "lock", path: "개인" }] }, T0 + 100);
  const stats = await a.sync();
  assert.equal(stats.pushed, 2);
  assert.equal(a.servers.locks.rows.size, 2);
  assert.deepEqual([...a.servers.locks.rows.values()].map((row) => Object.keys(row).sort())[0], ["created_at", "deleted_at", "edited_at", "id", "kind", "path", "rev", "secret", "updated_at"]);
  assert.deepEqual(await a.store.locks.countPending(), { waiting: 0, failed: 0 });

  await b.sync();
  assert.deepEqual(await b.locked(), ["개인"]);
  assert.equal(pinOf(await b.store.locks.all()), secret);
  assert.ok((await b.store.locks.all()).every((row) => row.dirty === 0));

  // 다른 기기에서 풀고, 다른 폴더를 잠그고, 잠금 번호를 바꾼다
  const next = await makeVerifier("111111", QUICK);
  await b.store.applyPlan({ locks: [{ op: "unlock", path: "개인" }, { op: "lock", path: "일" }, { op: "pin", secret: next }] }, T0 + 5000);
  await b.sync();
  await a.sync();
  assert.deepEqual(await a.locked(), ["일"]);
  assert.equal(pinOf(await a.store.locks.all()), next);
  assert.equal(a.servers.locks.rows.size, 3, "푼 잠금도 줄로 남는다");
  const sort = (rows) => rows.map(({ syncError, ...rest }) => rest).sort((p, q) => (p.id < q.id ? -1 : 1));
  assert.deepEqual(sort(await a.store.locks.all()), sort(await b.store.locks.all()));
});

test("두 기기가 같은 폴더를 따로 잠그면 같은 줄이 되고, 서로 다르게 고치면 나중 쪽으로 모인다", async () => {
  const a = await device();
  const b = await device(a.servers);
  await a.lock("개인", T0 + 100);
  await b.lock("개인", T0 + 200);
  await a.sync();
  await b.sync();
  await a.sync();
  assert.equal(a.servers.locks.rows.size, 1, "같은 경로는 어느 기기에서나 같은 줄");
  assert.deepEqual(await a.locked(), ["개인"]);
  assert.deepEqual(await b.locked(), ["개인"]);

  // a 가 풀고(T0+1000), b 는 그것을 모르는 채 나중에(T0+2000) 풀었다가 다시 잠갔다: 나중 쪽(잠금)이 남는다
  await a.unlock("개인", T0 + 1000);
  await b.unlock("개인", T0 + 2000);
  await b.lock("개인", T0 + 3000);
  await a.sync();
  await b.sync();
  await a.sync();
  assert.deepEqual(await a.locked(), ["개인"]);
  assert.deepEqual(await b.locked(), ["개인"]);

  // b 가 먼저(T0+4000) 잠근 것을, a 가 나중에(T0+5000) 풀었다. 늦게 맞춘 b 의 옛 수정은 a 의 나중 수정에 진다.
  await b.unlock("개인", T0 + 3500);
  await b.sync();
  await a.sync();
  await b.lock("개인", T0 + 4000);
  await a.lock("개인", T0 + 4500);
  await a.unlock("개인", T0 + 5000);
  await a.sync();
  await b.sync();
  assert.deepEqual(await b.locked(), [], "나중에 고친 쪽(풀기)이 남는다");
  assert.deepEqual(await b.store.locks.countPending(), { waiting: 0, failed: 0 });
  assert.deepEqual(await a.locked(), []);
  assert.equal(a.servers.locks.rows.get(lockId(USER, "folder", "개인")).edited_at, iso(T0 + 5000));
});

test("서버가 '더 오래된 수정'이라며 받지 않은 잠금 줄을 정리한다", async () => {
  const servers = newServers();
  const a = await device(servers);
  const b = await device(servers);
  await a.lock("개인", T0 + 100);
  await a.sync();
  await b.sync();

  // b 가 푼 것(T0+1000)을 올리려는 바로 그 사이에, a 가 더 나중에(T0+2000) 풀었다 다시 잠근 것이 서버에 먼저 들어왔다
  await b.unlock("개인", T0 + 1000);
  await a.unlock("개인", T0 + 1500);
  await a.lock("개인", T0 + 2000);
  const remote = servers.locks.remote();
  let raced = false;
  const stats = await syncOnce({
    store: b.store.locks,
    codec: LOCK_CODEC,
    remote: {
      ...remote,
      async push(rows) {
        if (!raced) {
          raced = true;
          await a.sync();
        }
        return remote.push(rows);
      },
    },
  });
  assert.equal(stats.superseded, 1, "서버가 더 나중 수정을 갖고 있어 받지 않았다");
  assert.deepEqual(await b.locked(), ["개인"], "받지 않은 줄은 서버의 줄(잠금)로 정리된다");
  assert.deepEqual(await b.store.locks.countPending(), { waiting: 0, failed: 0 });

  // 서버에 그 줄이 아예 없는데 받지 않았다면, 올리지 못한 것으로 표시한다
  const mine = (await b.store.applyPlan({ locks: [{ op: "lock", path: "일" }] }, T0 + 3000)).locks[0];
  const changed = await b.store.locks.resolveRejected([mine], []);
  assert.equal(changed[0].syncError, "서버가 이 잠금 설정을 받지 않았습니다");
  assert.deepEqual(await b.store.locks.countPending(), { waiting: 0, failed: 1 });
  assert.deepEqual(await b.locked(), ["개인", "일"], "올리지 못했어도 이 기기에서는 잠겨 있다");
});

test("이름을 바꾼 폴더의 잠금이 다른 기기에서도 새 이름으로 옮겨진다", async () => {
  const a = await device();
  const b = await device(a.servers);
  const item = await a.add("개인/사진", T0);
  await a.lock("개인", T0 + 100);
  await a.sync();
  await b.sync();
  assert.deepEqual(await b.locked(), ["개인"]);

  await a.run(planRename, { path: "개인", name: "나만" }, T0 + 1000);
  await a.sync();
  await b.sync();
  assert.equal(await b.folderOf(item), "나만/사진");
  assert.deepEqual(await b.locked(), ["나만"]);
  assert.equal((await b.area()).covers(await b.folderOf(item)), true);
});

test("서버가 받지 않을 잠금 줄은 올리지 않고 표시해 둔다", async () => {
  const a = await device();
  // 다른 방법으로 기기에 들어온, 서버 제약에 걸릴 줄
  const bad = { ...folderLock("개인//사진"), id: STRAY + "1" };
  await a.store.locks.applyRemote([serverRow(bad, 1)]);
  await a.store.applyPlan({ locks: [{ op: "unlock", path: "개인//사진" }] }, T0 + 1000);
  const stats = await a.sync();
  assert.equal(stats.failed, 1);
  assert.equal(a.servers.locks.calls.push, 0, "서버에 보내지 않는다");
  assert.deepEqual(await a.store.locks.countPending(), { waiting: 0, failed: 1 });
  assert.equal(typeof (await a.store.locks.get(bad.id)).syncError, "string");
});

test("전체 다시 맞추기: 서버에서 사라진 잠금 줄은 풀지 않고 다시 올린다. 서버에 '풀었다'고 남은 줄은 따른다", async () => {
  const a = await device();
  const secret = await makeVerifier("1234", QUICK);
  await a.store.applyPlan({ locks: [{ op: "pin", secret }, { op: "lock", path: "개인" }, { op: "lock", path: "일" }] }, T0 + 100);
  await a.sync();
  assert.equal(a.servers.locks.rows.size, 3);

  // 다른 기기가 '일'을 풀었다 (서버에 줄이 남는다). 그리고 서버가 '개인'과 잠금 번호 줄을 잃었다 (예전 상태로 되돌린 경우).
  const off = a.servers.locks.rows.get(lockId(USER, "folder", "일"));
  await a.servers.locks.remote().push([{ ...off, deleted_at: iso(T0 + 5000), edited_at: iso(T0 + 5000) }]);
  a.servers.locks.rows.delete(lockId(USER, "folder", "개인"));
  a.servers.locks.rows.delete(lockId(USER, "pin"));

  const stats = await a.sync({ full: true, nowMs: T0 + 9000 });
  assert.deepEqual(await a.locked(), ["개인"], "사라진 줄 때문에 잠금이 풀리지 않는다");
  assert.equal(pinOf(await a.store.locks.all()), secret, "잠금 번호도 남는다");
  assert.equal(stats.pushed, 2, "서버가 잃은 줄을 다시 올린다");
  assert.equal(a.servers.locks.rows.size, 3);
  assert.equal(a.servers.locks.rows.get(lockId(USER, "folder", "개인")).deleted_at, null);
  assert.equal(a.servers.locks.rows.get(lockId(USER, "pin")).secret, secret);
  assert.equal((await rowOf(a.store, "개인")).editedAt, iso(T0 + 100), "고친 시각은 그대로다 (새로 고친 것이 아니다)");
  assert.deepEqual(await a.store.locks.countPending(), { waiting: 0, failed: 0 });

  // 폴더 줄은 예전 그대로다: 서버에 없으면 지운 것으로 본다
  await a.add("여행", T0 + 200);
  await a.sync();
  a.servers.folders.rows.clear();
  await a.sync({ full: true, nowMs: T0 + 9500 });
  assert.deepEqual(await a.explicit(), []);
});
