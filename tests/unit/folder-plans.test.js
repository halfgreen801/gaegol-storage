// 폴더 관리의 규칙을 실제 기기 안 보관소에 적용해 보고, 두 기기가 서버를 거쳐 같은 모습이 되는지 본다.

import assert from "node:assert/strict";
import test from "node:test";

import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

import {
  adoptFolders,
  AUTO_EDITED_AT,
  buildFolderTree,
  flattenTree,
  FOLDER_CODEC,
  folderId,
  liveFolders,
  planCreate,
  planDelete,
  planMove,
  planRename,
  planReorder,
  planResetOrder,
} from "../../js/core/folders.js";
import { createItem, TRASH_DAYS } from "../../js/core/model.js";
import { openStore } from "../../js/core/store.js";
import { syncOnce } from "../../js/core/sync.js";
import { FakeServer } from "../support/fake-remote.js";

globalThis.IDBKeyRange = IDBKeyRange;

const USER = "3f2b8c1e-5d4a-4f6b-9a7c-0e1d2c3b4a59";
const T0 = Date.UTC(2026, 11, 27, 9, 0, 0);
const iso = (ms) => new Date(ms).toISOString();
let serial = 0;

function newServers() {
  const servers = { items: new FakeServer(), folders: new FakeServer() };
  // 시험 속 시각(T0 근처)과 같은 시대의 시계. 시계가 어긋나면 서버가 시각을 바로잡기 때문이다.
  servers.items.now = () => T0 + 60000;
  servers.folders.now = () => T0 + 60000;
  return servers;
}

/** 기기 하나: 자기 보관소를 갖고, 항목과 폴더 목록을 차례로 서버와 맞춘다 (앱과 같은 순서) */
async function device(servers = newServers()) {
  const store = await openStore(USER, { idb: new IDBFactory() });
  const remotes = { items: servers.items.remote(), folders: servers.folders.remote() };
  const dev = {
    store,
    servers,
    state: async () => ({ items: await store.all(), folders: await store.folders.all() }),
    async tree() {
      const state = await dev.state();
      return buildFolderTree(state.items, state.folders);
    },
    /** 화면에 보이는 순서의 [경로, 그 아래 항목 수] */
    async shown() {
      return flattenTree(await dev.tree()).map((node) => [node.path, node.total]);
    },
    /** 살아 있는 폴더 줄의 경로들 (직접 만든 폴더) */
    async explicit() {
      return [...liveFolders(await store.folders.all()).keys()].sort();
    },
    async add(folder, t, extra = {}) {
      serial += 1;
      const item = createItem({ url: `https://example.com/${serial}`, title: `글 ${serial}`, folder, ...extra }, t).item;
      await store.applyPlan({ newItems: [item] }, t);
      return item;
    },
    /** 계획을 세워 바로 적용한다 (화면이 하는 일) */
    async run(planFn, args, t) {
      const result = planFn(await dev.state(), args, t);
      if (result.ok) await store.applyPlan(result.plan, t);
      return result;
    },
    /** adoptAt: 줄이 없던 예전 폴더를 저절로 올리는 일이 벌어지는 시각 (주지 않으면 지금) */
    async sync({ adoptAt, ...options } = {}) {
      await syncOnce({ store, remote: remotes.items, ...options });
      await syncOnce({
        store: store.folders,
        remote: remotes.folders,
        codec: FOLDER_CODEC,
        afterPull: () => adoptFolders(store, null, adoptAt),
        ...options,
      });
    },
    /** 항목만 맞춘다 (서버에 폴더 표가 아직 없을 때, 또는 폴더 쪽만 아직 올라가지 못했을 때) */
    async syncItems() {
      await syncOnce({ store, remote: remotes.items });
    },
    folderOf: async (item) => (await store.get(item.id)).folder,
  };
  return dev;
}

/** 두 기기의 항목, 폴더 줄, 보이는 폴더가 같고 올릴 것이 남아 있지 않은지 */
async function assertSame(a, b) {
  const pick = (row) => {
    const { syncError, ...rest } = row;
    return rest;
  };
  const sort = (rows) => rows.map(pick).sort((p, q) => (p.id < q.id ? -1 : 1));
  const [x, y] = await Promise.all([a.state(), b.state()]);
  assert.deepEqual(sort(x.items), sort(y.items));
  assert.deepEqual(sort(x.folders), sort(y.folders));
  assert.deepEqual(await a.shown(), await b.shown());
  for (const row of [...x.items, ...x.folders, ...y.items, ...y.folders]) assert.equal(row.dirty, 0, "올릴 것이 남아 있지 않아야 한다");
}

// ------------------------------------------------------------ 한 기기 안에서

test("새 폴더: 빈 폴더가 생기고, 같은 이름은 다시 만들 수 없다", async () => {
  const a = await device();
  const made = await a.run(planCreate, { name: " 읽을  거리 " }, T0);
  assert.deepEqual([made.ok, made.path], [true, "읽을 거리"]);
  assert.deepEqual(await a.shown(), [["읽을 거리", 0]]);
  const [row] = await a.store.folders.all();
  assert.deepEqual([row.id, row.path, row.sortOrder, row.deletedAt, row.dirty], [folderId(USER, "읽을 거리"), "읽을 거리", null, null, 1]);

  assert.deepEqual(await a.run(planCreate, { name: "읽을 거리" }, T0 + 1), { ok: false, reason: "exists" });
  assert.deepEqual(await a.run(planCreate, { parent: "없는 폴더", name: "아래" }, T0 + 1), { ok: false, reason: "no-parent" });
  assert.deepEqual(await a.run(planCreate, { name: "가/나" }, T0 + 1), { ok: false, reason: "slash" });
  assert.equal((await a.run(planCreate, { parent: "읽을 거리", name: "나중에" }, T0 + 2)).path, "읽을 거리/나중에");
  assert.deepEqual(await a.shown(), [["읽을 거리", 0], ["읽을 거리/나중에", 0]]);

  // 항목만 들어 있는(폴더 줄이 없는) 경로의 이름도 이미 있는 것으로 본다
  await a.store.applyRemote([{ id: "11111111-1111-4111-8111-111111111111", url: "https://old.example/", folder: "옛것", edited_at: iso(T0), rev: 1 }]);
  assert.deepEqual(await a.run(planCreate, { name: "옛것" }, T0 + 3), { ok: false, reason: "exists" });
  // 경로 전체가 한도(200자)를 넘으면 만들지 않는다
  const long = "가".repeat(60);
  await a.run(planCreate, { name: long }, T0 + 4);
  await a.run(planCreate, { parent: long, name: long }, T0 + 5);
  await a.run(planCreate, { parent: `${long}/${long}`, name: long }, T0 + 6);
  assert.deepEqual(await a.run(planCreate, { parent: `${long}/${long}/${long}`, name: "나".repeat(18) }, T0 + 7), { ok: false, reason: "too-long" });
  assert.equal((await a.run(planCreate, { parent: `${long}/${long}/${long}`, name: "나".repeat(17) }, T0 + 7)).ok, true);
});

test("항목을 폴더에 넣으면 그 폴더와 윗단계가 폴더 목록에 생기고, 비워도 남는다", async () => {
  const a = await device();
  const item = await a.add("개발/웹/CSS", T0);
  assert.deepEqual(await a.explicit(), ["개발", "개발/웹", "개발/웹/CSS"]);
  // 다른 폴더로 옮기면 새 폴더가 생기고 옛 폴더는 빈 채로 남는다
  await a.store.patchLocal([{ id: item.id, patch: { folder: "자연" } }], T0 + 1000);
  assert.deepEqual(await a.shown(), [["개발", 0], ["개발/웹", 0], ["개발/웹/CSS", 0], ["자연", 1]]);
  // 휴지통으로 보내도 폴더는 남는다
  await a.store.patchLocal([{ id: item.id, patch: { deletedAt: iso(T0 + 2000) } }], T0 + 2000);
  assert.deepEqual(await a.shown(), [["개발", 0], ["개발/웹", 0], ["개발/웹/CSS", 0], ["자연", 0]]);
});

test("이름 바꾸기: 안의 항목(휴지통 포함)과 아래 폴더가 함께 옮겨지고 순서는 그대로다", async () => {
  const a = await device();
  const top = await a.add("개발", T0);
  const deep = await a.add("개발/웹/CSS", T0);
  const trashed = await a.add("개발/웹", T0);
  const longGone = await a.add("개발/웹", T0 - (TRASH_DAYS + 5) * 86400000);
  const other = await a.add("개발자", T0);
  await a.store.patchLocal([{ id: trashed.id, patch: { deletedAt: iso(T0 + 1) } }], T0 + 1);
  await a.store.patchLocal([{ id: longGone.id, patch: { deletedAt: iso(T0 - TRASH_DAYS * 86400000 - 1000) } }], T0 - TRASH_DAYS * 86400000 - 1000);
  await a.run(planCreate, { parent: "개발", name: "빈 폴더" }, T0 + 2);
  await a.run(planReorder, { path: "개발자", direction: -1 }, T0 + 3);
  assert.deepEqual((await a.shown()).map(([path]) => path), ["개발자", "개발", "개발/빈 폴더", "개발/웹", "개발/웹/CSS"]);
  const before = await a.store.get(deep.id);

  const result = await a.run(planRename, { path: "개발", name: "만들기" }, T0 + 5000);
  assert.deepEqual([result.ok, result.path, result.unchanged, result.moved], [true, "만들기", false, 2]);
  assert.deepEqual(await a.shown(), [["개발자", 1], ["만들기", 2], ["만들기/빈 폴더", 0], ["만들기/웹", 1], ["만들기/웹/CSS", 1]]);
  assert.equal(await a.folderOf(top), "만들기");
  assert.equal(await a.folderOf(deep), "만들기/웹/CSS");
  assert.equal(await a.folderOf(trashed), "만들기/웹", "휴지통의 항목도 옮긴다 (되살리면 새 이름의 폴더로 돌아온다)");
  assert.equal(await a.folderOf(longGone), "개발/웹", "휴지통에서도 사라진 오래된 항목은 건드리지 않는다");
  assert.equal(await a.folderOf(other), "개발자", "이름이 비슷한 다른 폴더는 건드리지 않는다");
  assert.ok((await a.store.get(trashed.id)).deletedAt, "휴지통의 항목은 여전히 휴지통에 있다");

  const after = await a.store.get(deep.id);
  assert.equal(after.dirty, 1);
  assert.ok(after.editedAt > before.editedAt, "옮겨진 항목은 서버에 올릴 새 수정이 된다");
  assert.deepEqual(await a.explicit(), ["개발자", "만들기", "만들기/빈 폴더", "만들기/웹", "만들기/웹/CSS"]);
  // 옛 경로들에는 '지웠다'는 줄이 남는다
  const gone = (await a.store.folders.all()).filter((row) => row.deletedAt).map((row) => row.path).sort();
  assert.deepEqual(gone, ["개발", "개발/빈 폴더", "개발/웹", "개발/웹/CSS"]);
});

test("이름 바꾸기: 이미 있는 이름이면 하지 않고, 같은 이름이면 아무것도 적지 않는다", async () => {
  const a = await device();
  await a.add("개발", T0);
  await a.add("자연", T0);
  const before = await a.state();
  assert.deepEqual(await a.run(planRename, { path: "개발", name: "자연" }, T0 + 1000), { ok: false, reason: "exists" });
  assert.deepEqual(await a.run(planRename, { path: "개발", name: "" }, T0 + 1000), { ok: false, reason: "empty" });
  assert.deepEqual(await a.run(planRename, { path: "없는 폴더", name: "새 이름" }, T0 + 1000), { ok: false, reason: "missing" });
  const same = await a.run(planRename, { path: "개발", name: " 개발 " }, T0 + 1000);
  assert.deepEqual([same.ok, same.unchanged], [true, true]);
  assert.deepEqual(await a.state(), before);

  // 옮긴 뒤의 경로가 한도를 넘으면 하지 않는다
  const item = await a.add("개발/" + "가".repeat(190), T0 + 2000);
  assert.deepEqual(await a.run(planRename, { path: "개발", name: "아주 긴 이름의 폴더" }, T0 + 3000), { ok: false, reason: "too-long" });
  assert.equal(await a.folderOf(item), "개발/" + "가".repeat(190));
});

test("다른 폴더 아래로 옮기기와 맨 위로 꺼내기", async () => {
  const a = await device();
  const css = await a.add("웹/CSS", T0);
  await a.add("개발", T0);
  await a.add("자연", T0);
  await a.run(planReorder, { path: "웹", direction: -1 }, T0 + 1);
  assert.deepEqual((await a.shown()).map(([path]) => path), ["웹", "웹/CSS", "개발", "자연"]);

  assert.deepEqual(await a.run(planMove, { path: "웹", parent: "웹/CSS" }, T0 + 2), { ok: false, reason: "into-itself" });
  assert.deepEqual(await a.run(planMove, { path: "웹", parent: "웹" }, T0 + 2), { ok: false, reason: "into-itself" });
  assert.deepEqual(await a.run(planMove, { path: "웹", parent: "없는 폴더" }, T0 + 2), { ok: false, reason: "no-parent" });
  assert.equal((await a.run(planMove, { path: "웹", parent: "" }, T0 + 2)).unchanged, true, "이미 맨 위에 있다");

  const moved = await a.run(planMove, { path: "웹", parent: "개발" }, T0 + 1000);
  assert.deepEqual([moved.ok, moved.path, moved.moved], [true, "개발/웹", 1]);
  assert.deepEqual(await a.shown(), [["개발", 2], ["개발/웹", 1], ["개발/웹/CSS", 1], ["자연", 1]]);
  assert.equal(await a.folderOf(css), "개발/웹/CSS");
  const row = (await a.store.folders.all()).find((r) => r.path === "개발/웹");
  assert.equal(row.sortOrder, null, "새 자리에서는 직접 정한 순서를 지니지 않는다");

  // 같은 이름의 폴더가 있는 곳으로는 옮기지 않는다
  await a.run(planCreate, { name: "웹" }, T0 + 2000);
  assert.deepEqual(await a.run(planMove, { path: "개발/웹", parent: "" }, T0 + 3000), { ok: false, reason: "exists" });
  await a.run(planDelete, { path: "웹" }, T0 + 4000);
  assert.equal((await a.run(planMove, { path: "개발/웹", parent: "" }, T0 + 5000)).path, "웹");
  // 순서를 정해 둔 폴더들(개발, 자연) 뒤에 온다
  assert.deepEqual(await a.shown(), [["개발", 1], ["자연", 1], ["웹", 1], ["웹/CSS", 1]]);
  assert.equal(await a.folderOf(css), "웹/CSS");
});

test("삭제: 안의 항목을 다른 폴더로 옮긴다 (아래 폴더의 항목도 한곳에 모인다)", async () => {
  const a = await device();
  const top = await a.add("개발", T0);
  const deep = await a.add("개발/웹/CSS", T0);
  const elsewhere = await a.add("자연", T0);
  await a.run(planCreate, { name: "보관" }, T0 + 1);

  assert.deepEqual(await a.run(planDelete, { path: "개발", target: "개발/웹" }, T0 + 2), { ok: false, reason: "into-itself" });
  assert.deepEqual(await a.run(planDelete, { path: "개발", target: "없는 폴더" }, T0 + 2), { ok: false, reason: "no-target" });
  assert.deepEqual(await a.run(planDelete, { path: "없는 폴더" }, T0 + 2), { ok: false, reason: "missing" });

  const result = await a.run(planDelete, { path: "개발", mode: "move", target: "보관" }, T0 + 1000);
  assert.deepEqual([result.ok, result.items, result.folders], [true, 2, 2]);
  assert.deepEqual(await a.shown(), [["보관", 2], ["자연", 1]]);
  assert.equal(await a.folderOf(top), "보관");
  assert.equal(await a.folderOf(deep), "보관");
  assert.equal(await a.folderOf(elsewhere), "자연");

  // 폴더 없음으로 옮기기
  const loose = await a.run(planDelete, { path: "보관", mode: "move", target: "" }, T0 + 2000);
  assert.deepEqual([loose.items, loose.folders], [2, 0]);
  assert.equal(await a.folderOf(top), "");
  assert.equal((await a.store.get(top.id)).deletedAt, null);
  assert.deepEqual(await a.shown(), [["자연", 1]]);
});

test("삭제: 안의 항목을 휴지통으로 보낸다. 되살리면 폴더도 다시 생긴다", async () => {
  const a = await device();
  const deep = await a.add("개발/웹", T0);
  const top = await a.add("개발", T0);
  const result = await a.run(planDelete, { path: "개발", mode: "trash" }, T0 + 1000);
  assert.deepEqual([result.ok, result.items, result.folders], [true, 2, 1]);
  assert.deepEqual(await a.shown(), []);
  assert.equal((await a.store.get(deep.id)).deletedAt, iso(T0 + 1000));
  assert.equal(await a.folderOf(deep), "개발/웹", "휴지통의 항목은 있던 폴더를 기억한다");
  assert.deepEqual(await a.explicit(), []);

  await a.store.patchLocal([{ id: deep.id, patch: { deletedAt: null } }], T0 + 2000);
  assert.deepEqual(await a.shown(), [["개발", 1], ["개발/웹", 1]]);
  assert.deepEqual(await a.explicit(), ["개발", "개발/웹"]);
  assert.ok((await a.store.get(top.id)).deletedAt, "되살리지 않은 항목은 그대로 휴지통에 있다");
});

test("순서: 위·아래로 옮기고, 가나다순으로 되돌린다", async () => {
  const a = await device();
  for (const name of ["가", "나", "다"]) await a.run(planCreate, { name }, T0);
  const order = async () => (await a.shown()).map(([path]) => path);
  assert.deepEqual(await order(), ["가", "나", "다"]);

  assert.equal((await a.run(planReorder, { path: "가", direction: -1 }, T0 + 1)).unchanged, true, "맨 위에서는 더 올라가지 않는다");
  assert.equal((await a.run(planReorder, { path: "다", direction: 1 }, T0 + 1)).unchanged, true, "맨 아래에서는 더 내려가지 않는다");
  assert.deepEqual(await a.run(planReorder, { path: "없는 폴더", direction: 1 }, T0 + 1), { ok: false, reason: "missing" });

  await a.run(planReorder, { path: "다", direction: -1 }, T0 + 1000);
  assert.deepEqual(await order(), ["가", "다", "나"]);
  await a.run(planReorder, { path: "가", direction: 1 }, T0 + 2000);
  assert.deepEqual(await order(), ["다", "가", "나"]);

  // 새 폴더는 순서를 정한 폴더들 뒤에 온다
  await a.run(planCreate, { name: "ㄱ 처음" }, T0 + 3000);
  assert.deepEqual(await order(), ["다", "가", "나", "ㄱ 처음"]);
  await a.run(planReorder, { path: "ㄱ 처음", direction: -1 }, T0 + 4000);
  assert.deepEqual(await order(), ["다", "가", "ㄱ 처음", "나"]);

  // 아래 단계는 그 단계끼리만 움직인다
  await a.run(planCreate, { parent: "가", name: "b" }, T0 + 5000);
  await a.run(planCreate, { parent: "가", name: "a" }, T0 + 5000);
  await a.run(planReorder, { path: "가/b", direction: -1 }, T0 + 6000);
  assert.deepEqual(await order(), ["다", "가", "가/b", "가/a", "ㄱ 처음", "나"]);

  const reset = planResetOrder(await a.state());
  await a.store.applyPlan(reset, T0 + 7000);
  assert.deepEqual(await order(), ["ㄱ 처음", "가", "가/a", "가/b", "나", "다"]);
  assert.deepEqual(planResetOrder(await a.state()).folders, [], "되돌릴 것이 없으면 아무것도 적지 않는다");
});

test("순서를 바꿔도 달라진 폴더만 새로 적는다", async () => {
  const a = await device();
  for (const name of ["가", "나", "다", "라"]) await a.run(planCreate, { name }, T0);
  const first = planReorder(await a.state(), { path: "라", direction: -1 });
  const wrote = await a.store.applyPlan(first.plan, T0 + 1000);
  assert.deepEqual(wrote.folders.map((row) => [row.path, row.sortOrder]), [["가", 0], ["나", 1], ["라", 2], ["다", 3]]);
  const second = planReorder(await a.state(), { path: "라", direction: -1 });
  const again = await a.store.applyPlan(second.plan, T0 + 2000);
  assert.deepEqual(again.folders.map((row) => [row.path, row.sortOrder]), [["라", 1], ["나", 2]]);
});

test("한 묶음으로 적는다: 도중에 실패하면 항목도 폴더도 바뀌지 않는다", async () => {
  const a = await device();
  const one = await a.add("개발", T0);
  const two = await a.add("개발", T0);
  const before = await a.state();
  const result = planRename(before, { path: "개발", name: "만들기" }, T0 + 1000);
  result.plan.items[1].patch = () => {
    throw new Error("도중에 실패");
  };
  await assert.rejects(a.store.applyPlan(result.plan, T0 + 1000), /도중에 실패/);
  assert.deepEqual(await a.state(), before);
  assert.equal(await a.folderOf(one), "개발");
  assert.equal(await a.folderOf(two), "개발");
});

test("계획을 세운 뒤 다른 폴더로 옮겨진 항목은 건드리지 않는다", async () => {
  const a = await device();
  const stays = await a.add("개발", T0);
  const leaves = await a.add("개발", T0);
  const rename = planRename(await a.state(), { path: "개발", name: "만들기" }, T0 + 1000);
  const remove = planDelete(await a.state(), { path: "개발", mode: "trash" }, T0 + 1000);
  await a.store.patchLocal([{ id: leaves.id, patch: { folder: "자연" } }], T0 + 500);

  await a.store.applyPlan(rename.plan, T0 + 1000);
  assert.equal(await a.folderOf(stays), "만들기");
  assert.equal(await a.folderOf(leaves), "자연");

  await a.store.applyPlan(remove.plan, T0 + 2000);
  assert.equal((await a.store.get(leaves.id)).deletedAt, null, "이미 다른 폴더에 있는 항목은 휴지통으로 가지 않는다");
});

test("지운 폴더에 남은 항목: 제목만 고치면 폴더가 되살아나지 않고, 항목을 넣으면 되살아난다", async () => {
  const a = await device();
  const inside = await a.add("옛것", T0);
  const outside = await a.add("", T0);
  // 다른 기기가 이 폴더를 지웠다는 줄이 도착한 상황
  const tombstone = { ...FOLDER_CODEC.toRow((await a.store.folders.all())[0]), edited_at: iso(T0 + 1000), deleted_at: iso(T0 + 1000), rev: 5, updated_at: iso(T0 + 1000) };
  await a.store.folders.applyRemote([tombstone]);
  assert.deepEqual(await a.explicit(), []);
  assert.deepEqual(await a.shown(), [["옛것", 1]], "항목이 남아 있는 동안은 보인다");

  await a.store.patchLocal([{ id: inside.id, patch: { title: "새 제목" } }], T0 + 2000);
  assert.deepEqual(await a.explicit(), []);
  assert.deepEqual(planCreate(await a.state(), { name: "옛것" }), { ok: false, reason: "exists" });

  await a.store.patchLocal([{ id: outside.id, patch: { folder: "옛것" } }], T0 + 3000);
  assert.deepEqual(await a.explicit(), ["옛것"]);
  const row = (await a.store.folders.all())[0];
  assert.equal(row.dirty, 1);
  assert.ok(row.editedAt > iso(T0 + 1000), "지운 줄보다 나중 수정이어야 서버가 받아 준다");
});

test("같은 경로의 줄이 따로 있어도(다른 방법으로 들어온 줄) 가장 나중 줄을 이기도록 적는다", async () => {
  const a = await device();
  await a.run(planCreate, { name: "개발" }, T0);
  const stray = { id: "99999999-9999-4999-8999-999999999999", path: "개발", sort_order: null, created_at: iso(T0), edited_at: iso(T0 + 5000), deleted_at: iso(T0 + 5000), rev: 3, updated_at: iso(T0 + 5000) };
  await a.store.folders.applyRemote([stray]);
  assert.deepEqual(await a.explicit(), [], "더 나중의 지운 줄이 그 경로를 대표한다");

  await a.run(planCreate, { name: "개발" }, T0 + 1000);
  assert.deepEqual(await a.explicit(), ["개발"]);
  const own = await a.store.folders.get(folderId(USER, "개발"));
  assert.ok(own.editedAt > iso(T0 + 5000));
  assert.equal(own.deletedAt, null);

  // 이 앱의 줄은 없고 따로 들어온 '지웠다'는 줄만 있는 경로에 항목을 넣어도 폴더가 되살아난다
  const strayOnly = { ...stray, id: "88888888-8888-4888-8888-888888888888", path: "자연" };
  await a.store.folders.applyRemote([strayOnly]);
  await a.add("자연", T0 + 2000);
  assert.deepEqual(await a.explicit(), ["개발", "자연"]);
  assert.ok((await a.store.folders.get(folderId(USER, "자연"))).editedAt > iso(T0 + 5000));
});

test("저절로 생기는 폴더 줄은 가장 오래된 시각으로, 사람이 정한 줄은 그때의 시각으로 적는다", async () => {
  const a = await device();
  const rowOf = (path) => a.store.folders.get(folderId(USER, path));

  // 항목을 넣어서 딸려 생긴 폴더
  await a.add("개발/웹", T0);
  assert.deepEqual([(await rowOf("개발")).editedAt, (await rowOf("개발/웹")).editedAt], [AUTO_EDITED_AT, AUTO_EDITED_AT]);
  assert.deepEqual([(await rowOf("개발")).dirty, (await rowOf("개발")).deletedAt], [1, null]);
  // 직접 만든 폴더
  await a.run(planCreate, { name: "여행" }, T0 + 1000);
  assert.ok((await rowOf("여행")).editedAt >= iso(T0 + 1000));
  // 줄이 없던 예전 폴더를 목록에 올릴 때
  await a.store.applyRemote([{ id: "11111111-1111-4111-8111-111111111111", url: "https://old.example/", folder: "옛것", edited_at: iso(T0), rev: 1 }]);
  await adoptFolders(a.store, null, T0 + 2000);
  assert.deepEqual([(await rowOf("옛것")).editedAt, (await rowOf("옛것")).createdAt, (await rowOf("옛것")).dirty], [AUTO_EDITED_AT, iso(T0 + 2000), 1]);
  // 폴더를 지우면서 항목을 옮겨 받는 폴더 (보이기는 하지만 줄은 없던 폴더)
  await a.store.applyRemote([{ id: "22222222-2222-4222-8222-222222222222", url: "https://old.example/2", folder: "받는 곳", edited_at: iso(T0), rev: 2 }]);
  assert.equal(await rowOf("받는 곳"), undefined);
  assert.equal((await a.run(planDelete, { path: "여행", mode: "move", target: "받는 곳" }, T0 + 3000)).ok, true);
  assert.equal((await rowOf("받는 곳")).editedAt, AUTO_EDITED_AT);
  assert.ok((await rowOf("여행")).editedAt >= iso(T0 + 3000), "지운 것은 사람이 한 결정이다");

  // 저절로 생긴 줄도 사람이 순서를 정하면 그때의 시각이 된다
  await a.run(planReorder, { path: "옛것", direction: -1 }, T0 + 4000);
  assert.equal((await rowOf("옛것")).editedAt, iso(T0 + 4000));

  // 지운 줄이 있는 경로는 저절로 올리지 않는다 (지운 결정을 되돌리지 않는다)
  await a.run(planDelete, { path: "개발/웹", mode: "move", target: "" }, T0 + 5000);
  const gone = await rowOf("개발/웹");
  assert.equal(gone.deletedAt, iso(T0 + 5000));
  assert.deepEqual((await a.store.applyPlan({ folders: [{ op: "adopt", path: "개발/웹" }] }, T0 + 6000)).folders, []);
  assert.deepEqual(await rowOf("개발/웹"), gone);
});

test("앱의 모양이 아닌 폴더 글자(다른 방법으로 들어온 항목)에는 폴더 줄을 만들지 않는다", async () => {
  const a = await device();
  // 서버 표를 직접 고쳐 넣은 항목: 빈 단계가 있거나 앞에 빈칸이 있는 폴더 글자
  await a.store.applyRemote([
    { id: "11111111-1111-4111-8111-111111111111", url: "https://odd.example/1", folder: "모음//웹", edited_at: iso(T0), rev: 1 },
    { id: "22222222-2222-4222-8222-222222222222", url: "https://odd.example/2", folder: " 자료", edited_at: iso(T0), rev: 2 },
  ]);
  const shown = (await a.shown()).map(([path]) => path);
  assert.ok(shown.includes("모음//웹") && shown.includes(" 자료"), "받은 그대로 보이기는 한다");
  await adoptFolders(a.store, null, T0 + 500);
  assert.deepEqual(await a.explicit(), ["모음"], "서버가 받는 모양의 경로만 폴더 줄이 된다");

  // 관리 창에서 지워도 서버가 받지 않을 줄은 만들지 않는다 (만들면 '올리지 못한 것'으로 영영 남는다)
  for (const path of ["모음", " 자료"]) {
    assert.equal((await a.run(planDelete, { path, mode: "move", target: "" }, T0 + 1000)).ok, true);
  }
  assert.deepEqual(await a.shown(), []);
  const rows = await a.store.folders.all();
  assert.deepEqual(rows.map((row) => row.path), ["모음"]);
  assert.deepEqual(rows.map((row) => FOLDER_CODEC.findProblem(row)), [null]);
  await a.sync();
  assert.deepEqual(await a.store.folders.getDirty({ includeFailed: true }), []);
  assert.deepEqual(await a.store.getDirty({ includeFailed: true }), []);
});

// ------------------------------------------------------------ 두 기기 사이

test("한 기기에서 만든 빈 폴더와 정한 순서가 다른 기기에 나타난다", async () => {
  const servers = newServers();
  const a = await device(servers);
  const b = await device(servers);
  await a.run(planCreate, { name: "읽을거리" }, T0);
  await a.run(planCreate, { name: "개발" }, T0);
  await a.run(planReorder, { path: "읽을거리", direction: -1 }, T0 + 1000);
  await a.sync();
  await b.sync();
  assert.deepEqual(await b.shown(), [["읽을거리", 0], ["개발", 0]]);
  await assertSame(a, b);

  await b.run(planCreate, { parent: "개발", name: "웹" }, T0 + 2000);
  await b.run(planDelete, { path: "읽을거리" }, T0 + 2000);
  await b.sync();
  await a.sync();
  assert.deepEqual(await a.shown(), [["개발", 0], ["개발/웹", 0]]);
  await assertSame(a, b);
});

test("한 기기에서 폴더 이름을 바꾸면 다른 기기의 항목과 폴더도 따라온다", async () => {
  const servers = newServers();
  const a = await device(servers);
  const b = await device(servers);
  const item = await a.add("개발/웹", T0);
  await a.sync();
  await b.sync();
  await a.run(planRename, { path: "개발", name: "만들기" }, T0 + 1000);
  await a.sync();
  await b.sync();
  assert.equal(await b.folderOf(item), "만들기/웹");
  assert.deepEqual(await b.shown(), [["만들기", 1], ["만들기/웹", 1]]);
  await assertSame(a, b);
});

test("폴더 줄이 없던 예전 자료: 맞출 때 폴더로 올리고, 두 기기가 따로 올려도 겹치지 않는다", async () => {
  const servers = newServers();
  // 옛 판의 앱이 올려 둔 항목 (폴더 줄은 없다)
  const old = await openStore(USER, { idb: new IDBFactory() });
  const item = createItem({ url: "https://old.example/", title: "옛 글", folder: "개발/웹" }, T0).item;
  await old.putLocal([item]);
  await syncOnce({ store: old, remote: servers.items.remote() });
  assert.equal(servers.folders.rows.size, 0);

  const a = await device(servers);
  const b = await device(servers);
  await a.sync();
  assert.deepEqual(await a.explicit(), ["개발", "개발/웹"]);
  assert.deepEqual([...servers.folders.rows.values()].map((row) => row.path).sort(), ["개발", "개발/웹"]);

  // b 는 a 가 올린 줄을 받으므로 새로 만들지 않는다
  const pushes = servers.folders.calls.push;
  await b.sync();
  assert.equal(servers.folders.calls.push, pushes);
  await a.sync();
  await assertSame(a, b);

  // 두 기기가 서로 모르는 채로 같은 폴더를 올려도 서버에는 경로마다 한 줄뿐이다
  const servers2 = newServers();
  const old2 = await openStore(USER, { idb: new IDBFactory() });
  await old2.putLocal([createItem({ url: "https://old.example/2", title: "옛 글 2", folder: "개발/웹" }, T0).item]);
  await syncOnce({ store: old2, remote: servers2.items.remote() });
  old2.close();
  assert.equal(servers2.items.rows.size, 1);
  const c = await device(servers2);
  const d = await device(servers2);
  await syncOnce({ store: c.store, remote: servers2.items.remote() });
  await syncOnce({ store: d.store, remote: servers2.items.remote() });
  await adoptFolders(c.store);
  await adoptFolders(d.store);
  await c.sync();
  await d.sync();
  await c.sync();
  assert.equal(servers2.folders.rows.size, 2);
  await assertSame(c, d);
  old.close();
});

test("자동 등록은 지운 폴더를 되살리지 않는다 (다른 기기에 항목이 남아 있어도)", async () => {
  const servers = newServers();
  const a = await device(servers);
  const b = await device(servers);
  const item = await a.add("옛것", T0);
  await a.sync();
  await b.sync();

  // a 는 폴더를 지우며 항목을 폴더 없음으로 옮기고, 그동안 연결이 끊겨 있던 b 는 그 항목의 제목을 더 나중에 고쳤다
  await a.run(planDelete, { path: "옛것", mode: "move", target: "" }, T0 + 1000);
  await b.store.patchLocal([{ id: item.id, patch: { title: "b 가 고친 제목" } }], T0 + 2000);
  await a.sync();
  await b.sync();
  await a.sync();
  await b.sync();
  // 항목은 나중에 고친 b 의 것이 남아 여전히 그 폴더에 있다. 폴더는 보이지만 '직접 만든 폴더'는 아니다.
  assert.equal(await a.folderOf(item), "옛것");
  assert.deepEqual(await a.shown(), [["옛것", 1]]);
  assert.deepEqual(await a.explicit(), []);
  assert.deepEqual(await b.explicit(), []);
  await assertSame(a, b);

  // 한 번 더 지우면 정리된다
  await b.run(planDelete, { path: "옛것", mode: "move", target: "" }, T0 + 3000);
  await b.sync();
  await a.sync();
  assert.deepEqual(await a.shown(), []);
  await assertSame(a, b);
});

test("두 기기가 같은 폴더를 서로 다르게 고쳐도 같은 모습으로 모인다", async () => {
  const servers = newServers();
  const a = await device(servers);
  const b = await device(servers);
  const item = await a.add("개발", T0);
  await a.run(planCreate, { name: "자연" }, T0);
  await a.sync();
  await b.sync();

  // a: 이름 바꾸기, b: (연결 없이, 더 나중에) 그 폴더 아래에 새 폴더를 만들고 순서를 바꿈
  await a.run(planRename, { path: "개발", name: "만들기" }, T0 + 1000);
  await b.run(planCreate, { parent: "개발", name: "웹" }, T0 + 2000);
  await b.run(planReorder, { path: "자연", direction: -1 }, T0 + 3000);
  await a.sync();
  await b.sync();
  await a.sync();
  await b.sync();
  await assertSame(a, b);
  assert.equal(await a.folderOf(item), "만들기", "항목은 이름을 바꾼 폴더로 옮겨졌다");
  const shown = (await a.shown()).map(([path]) => path);
  assert.ok(shown.includes("만들기"));
  assert.ok(shown.includes("개발/웹"), "나중에 만든 아래 폴더는 남는다");
});

test("전체 다시 맞추기: 서버에 없는 폴더 줄은 이 기기에서도 지운 것으로 본다", async () => {
  const servers = newServers();
  const a = await device(servers);
  const item = await a.add("개발", T0);
  await a.run(planCreate, { name: "빈 폴더" }, T0);
  await a.sync();
  assert.deepEqual(await a.explicit(), ["개발", "빈 폴더"]);

  servers.folders.rows.clear();
  await a.sync({ full: true });
  // 항목이 있는 폴더는 계속 보이고, 빈 폴더는 사라진다
  assert.equal(await a.folderOf(item), "개발");
  assert.deepEqual(await a.shown(), [["개발", 1]]);
  assert.deepEqual(await a.explicit(), []);
});

// ------------------------------------------------------------ 사람이 한 결정과 앱이 저절로 만든 줄
//
// 아래 시험들에서 "저절로 올린다"는 것은 폴더 줄이 없던 예전 폴더를 맞출 때 폴더 목록에 올리는 일이다.
// 그 일이 사람의 결정보다 나중에 벌어져도 (adoptAt 이 더 나중이어도) 사람의 결정이 남아야 한다.

/** 옛 판의 앱이 올려 둔 항목들: 서버에 항목만 있고 폴더 줄은 없다 */
async function oldItems(servers, folders) {
  const old = await openStore(USER, { idb: new IDBFactory() });
  await old.putLocal(folders.map((folder, i) => createItem({ url: `https://old.example/${i}`, title: `옛 글 ${folder}`, folder }, T0 + i).item));
  await syncOnce({ store: old, remote: servers.items.remote() });
  old.close();
  assert.equal(servers.folders.rows.size, 0);
}

const pathsOf = async (dev) => (await dev.shown()).map(([path]) => path);

test("폴더 표가 생기기 전에 한 기기에서 정해 둔 순서는, 다른 기기가 먼저 맞춰도 남는다", async () => {
  const servers = newServers();
  await oldItems(servers, ["가", "나", "다"]);
  const pad = await device(servers);
  const mac = await device(servers);
  // 서버에 폴더 표가 아직 없어 항목만 맞춰지는 동안, 한 기기에서 순서를 다·가·나로 정했다
  await pad.syncItems();
  await mac.syncItems();
  await pad.run(planReorder, { path: "다", direction: -1 }, T0 + 1000);
  await pad.run(planReorder, { path: "다", direction: -1 }, T0 + 2000);
  assert.deepEqual(await pathsOf(pad), ["다", "가", "나"]);

  // 두 시간 뒤 폴더 표가 생기고, 아무것도 정하지 않은 기기가 먼저 맞춘다 (예전 폴더를 저절로 올린다)
  const later = T0 + 2 * 3600000;
  servers.items.now = () => later + 1000;
  servers.folders.now = () => later + 1000;
  await mac.sync({ adoptAt: later });
  assert.deepEqual([...servers.folders.rows.values()].map((row) => row.path).sort(), ["가", "나", "다"]);

  await pad.sync({ adoptAt: later + 100 });
  await mac.sync({ adoptAt: later + 200 });
  assert.deepEqual(await pathsOf(pad), ["다", "가", "나"], "정해 둔 순서가 남는다");
  assert.deepEqual(await pathsOf(mac), ["다", "가", "나"]);
  await assertSame(pad, mac);
});

test("이름을 바꾼 폴더의 순서는, 그 틈에 다른 기기가 새 이름을 저절로 올려도 남는다", async () => {
  const servers = newServers();
  const a = await device(servers);
  const b = await device(servers);
  for (const name of ["하늘", "개발", "나무"]) await a.add(name, T0);
  await a.run(planReorder, { path: "하늘", direction: -1 }, T0 + 1000);
  await a.run(planReorder, { path: "하늘", direction: -1 }, T0 + 2000);
  await a.sync();
  await b.sync();
  assert.deepEqual(await pathsOf(b), ["하늘", "개발", "나무"]);

  // a 가 '개발'을 '만들기'로 바꿨는데, 항목만 올라가고 폴더 쪽은 아직 올라가지 못했다
  await a.run(planRename, { path: "개발", name: "만들기" }, T0 + 5000);
  await a.syncItems();
  // 그 틈에 b 가 맞춘다. 항목은 '만들기'에 있는데 그 폴더 줄은 아직 없으므로 저절로 올린다
  await b.sync({ adoptAt: T0 + 6000 });
  assert.ok((await pathsOf(b)).includes("만들기"));
  // 뒤이어 a 의 폴더 쪽이 올라간다
  await a.sync({ adoptAt: T0 + 7000 });
  await b.sync({ adoptAt: T0 + 8000 });
  assert.deepEqual(await pathsOf(a), ["하늘", "만들기", "나무"], "이름을 바꾼 폴더가 제자리에 있다");
  assert.deepEqual(await pathsOf(b), ["하늘", "만들기", "나무"]);
  await assertSame(a, b);
});

test("줄이 없던 폴더를 지우면 '지웠다'는 줄이 남고, 그것을 모르는 기기가 저절로 올려도 되살아나지 않는다", async () => {
  const servers = newServers();
  await oldItems(servers, ["옛것"]);
  const a = await device(servers);
  const b = await device(servers);
  await a.syncItems();
  await b.syncItems();

  // a 는 (폴더 쪽이 아직 맞춰지지 않은 채로) 그 폴더를 지우고 항목을 폴더 없음으로 옮겼다
  assert.equal((await a.run(planDelete, { path: "옛것", mode: "move", target: "" }, T0 + 1000)).ok, true);
  const [mark] = await a.store.folders.all();
  assert.deepEqual([mark.path, mark.deletedAt, mark.dirty], ["옛것", iso(T0 + 1000), 1], "줄이 없던 폴더에도 '지웠다'는 줄을 남긴다");

  // b 가 먼저 맞춘다. b 에게는 항목이 아직 그 폴더에 있으므로 저절로 올린다
  await b.sync({ adoptAt: T0 + 5000 });
  assert.deepEqual(await b.explicit(), ["옛것"]);
  await a.sync({ adoptAt: T0 + 6000 });
  await b.sync({ adoptAt: T0 + 7000 });
  assert.deepEqual(await a.shown(), [], "지운 폴더가 빈 폴더로 되살아나지 않는다");
  assert.deepEqual(await b.shown(), []);
  assert.deepEqual(await b.explicit(), []);
  await assertSame(a, b);
});

test("줄이 없던 폴더의 이름을 바꾸면, 옛 이름은 다른 기기가 저절로 올려도 남지 않는다", async () => {
  const servers = newServers();
  await oldItems(servers, ["옛것"]);
  const a = await device(servers);
  const b = await device(servers);
  await a.syncItems();
  await b.syncItems();

  assert.equal((await a.run(planRename, { path: "옛것", name: "새것" }, T0 + 1000)).ok, true);
  await b.sync({ adoptAt: T0 + 5000 });
  assert.deepEqual(await b.explicit(), ["옛것"]);
  await a.sync({ adoptAt: T0 + 6000 });
  await b.sync({ adoptAt: T0 + 7000 });
  assert.deepEqual(await a.shown(), [["새것", 1]]);
  assert.deepEqual(await b.shown(), [["새것", 1]]);
  assert.deepEqual(await b.explicit(), ["새것"]);
  await assertSame(a, b);
});
