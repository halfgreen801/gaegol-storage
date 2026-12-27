import assert from "node:assert/strict";
import test from "node:test";

import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

import { createItem, editItem, restoreItem, toRow, trashItem } from "../../js/core/model.js";
import { openStore } from "../../js/core/store.js";
import { PULL_PAGE, PUSH_BATCH, RemoteError, syncOnce } from "../../js/core/sync.js";
import { FakeServer } from "../support/fake-remote.js";

globalThis.IDBKeyRange = IDBKeyRange;

const T0 = Date.UTC(2026, 11, 27, 9, 0, 0);

/** 시험 속 시각(T0 근처)과 같은 시대의 시계를 가진 서버. 시계가 어긋나면 서버가 시각을 바로잡기 때문이다. */
function newServer() {
  const server = new FakeServer();
  server.now = () => T0 + 60000;
  return server;
}

/** 기기 하나: 자기 보관소를 갖고 같은 서버와 맞춘다 */
async function device(server, name = "기기") {
  const store = await openStore("user-1", { idb: new IDBFactory() });
  const remote = server.remote();
  return {
    name,
    store,
    remote,
    sync: (options = {}) => syncOnce({ store, remote, ...options }),
    async add(url, t, extra = {}) {
      const item = createItem({ url, title: url, ...extra }, t).item;
      await store.putLocal([item]);
      return item;
    },
    async edit(id, patch, t) {
      const item = editItem(await store.get(id), patch, t).item;
      await store.putLocal([item]);
      return item;
    },
    async trash(id, t) {
      await store.putLocal([trashItem(await store.get(id), t)]);
    },
    async restore(id, t) {
      await store.putLocal([restoreItem(await store.get(id), t)]);
    },
    async live() {
      return (await store.all()).filter((i) => !i.deletedAt).map((i) => i.title).sort();
    },
  };
}

/** 두 기기의 내용이 같은지 (올릴 것이 남아 있지 않은지도) 확인 */
async function assertSame(a, b) {
  const pick = (i) => ({ id: i.id, url: i.url, title: i.title, note: i.note, folder: i.folder, tags: i.tags, isReading: i.isReading, readingAt: i.readingAt, createdAt: i.createdAt, editedAt: i.editedAt, deletedAt: i.deletedAt, rev: i.rev, dirty: i.dirty });
  const [x, y] = await Promise.all([a.store.all(), b.store.all()]);
  const sort = (list) => list.map(pick).sort((p, q) => (p.id < q.id ? -1 : 1));
  assert.deepEqual(sort(x), sort(y));
  assert.ok(x.every((i) => i.dirty === 0), "올릴 것이 남아 있지 않아야 한다");
}

test("한 기기에서 저장한 것이 다른 기기에 나타난다", async () => {
  const server = newServer();
  const [mac, phone] = await Promise.all([device(server, "맥"), device(server, "폰")]);
  const item = await mac.add("https://a.example/", T0, { folder: "개발", tags: ["x"], isReading: true });
  const stats = await mac.sync();
  assert.equal(stats.pushed, 1);
  assert.equal((await mac.store.get(item.id)).dirty, 0);

  const got = await phone.sync();
  assert.equal(got.pulled, 1);
  assert.equal(got.changed.length, 1);
  await assertSame(mac, phone);
  assert.ok(await phone.store.getMeta("lastSyncAt"));

  // 바뀐 것이 없으면 올리지도, 바꾸지도 않는다
  server.calls.push = 0;
  const idle = await phone.sync();
  assert.deepEqual([idle.pulled, idle.pushed, idle.changed.length, server.calls.push], [0, 0, 0, 0]);
});

test("고치기, 지우기, 되살리기가 양쪽에 전해진다", async () => {
  const server = newServer();
  const [mac, phone] = await Promise.all([device(server), device(server)]);
  const item = await mac.add("https://a.example/", T0);
  await mac.sync();
  await phone.sync();

  await phone.edit(item.id, { title: "폰에서 고침", folder: "읽기" }, T0 + 1000);
  await phone.sync();
  await mac.sync();
  assert.deepEqual(await mac.live(), ["폰에서 고침"]);

  await mac.trash(item.id, T0 + 2000);
  await mac.sync();
  await phone.sync();
  assert.deepEqual(await phone.live(), []);
  assert.ok((await phone.store.get(item.id)).deletedAt, "지운 표시가 붙은 채로 남아 있다");

  await phone.restore(item.id, T0 + 3000);
  await phone.sync();
  await mac.sync();
  assert.deepEqual(await mac.live(), ["폰에서 고침"]);
  await assertSame(mac, phone);
});

test("같은 항목을 두 기기에서 고치면 나중에 고친 쪽이 남는다 (맞추는 순서와 무관)", async () => {
  for (const order of ["먼저 고친 쪽이 먼저 맞춤", "나중에 고친 쪽이 먼저 맞춤"]) {
    const server = newServer();
    const [mac, phone] = await Promise.all([device(server), device(server)]);
    const item = await mac.add("https://a.example/", T0);
    await mac.sync();
    await phone.sync();

    await mac.edit(item.id, { title: "맥에서 먼저" }, T0 + 1000);
    await phone.edit(item.id, { title: "폰에서 나중" }, T0 + 2000);
    if (order.startsWith("먼저")) {
      await mac.sync();
      await phone.sync();
    } else {
      await phone.sync();
      await mac.sync();
    }
    await mac.sync();
    await phone.sync();
    assert.deepEqual(await mac.live(), ["폰에서 나중"], order);
    await assertSame(mac, phone);
  }
});

test("지운 뒤에 다른 기기가 고쳤으면 살아나고, 고친 뒤에 지웠으면 지워진다", async () => {
  for (const laterAction of ["edit", "trash"]) {
    const server = newServer();
    const [mac, phone] = await Promise.all([device(server), device(server)]);
    const item = await mac.add("https://a.example/", T0);
    await mac.sync();
    await phone.sync();
    if (laterAction === "edit") {
      await mac.trash(item.id, T0 + 1000);
      await phone.edit(item.id, { title: "나중에 고침" }, T0 + 2000);
    } else {
      await phone.edit(item.id, { title: "먼저 고침" }, T0 + 1000);
      await mac.trash(item.id, T0 + 2000);
    }
    await mac.sync();
    await phone.sync();
    await mac.sync();
    assert.deepEqual(await mac.live(), laterAction === "edit" ? ["나중에 고침"] : []);
    await assertSame(mac, phone);
  }
});

test("받기와 올리기 사이에 다른 기기가 더 나중 수정을 올렸으면 그쪽을 따른다", async () => {
  const server = newServer();
  const [mac, phone] = await Promise.all([device(server), device(server)]);
  const item = await mac.add("https://a.example/", T0);
  await mac.sync();
  await phone.sync();

  await mac.edit(item.id, { title: "맥에서 먼저" }, T0 + 1000);
  await phone.edit(item.id, { title: "폰에서 나중" }, T0 + 2000);
  // 맥이 받기를 끝낸 직후, 올리기 직전에 폰의 수정이 서버에 도착한다
  const realPush = mac.remote.push;
  let interleaved = false;
  mac.remote.push = async (rows) => {
    if (!interleaved) {
      interleaved = true;
      await phone.sync();
    }
    return realPush(rows);
  };
  const stats = await mac.sync();
  assert.equal(stats.superseded, 1);
  assert.equal(stats.pushed, 0);
  assert.deepEqual(await mac.live(), ["폰에서 나중"]);
  await assertSame(mac, phone);
});

test("올리는 중에 연결이 끊겨 답을 못 받아도 겹쳐 저장되지 않는다", async () => {
  const server = newServer();
  const [mac, phone] = await Promise.all([device(server), device(server)]);
  await mac.add("https://a.example/", T0);
  const realPush = mac.remote.push;
  mac.remote.push = async (rows) => {
    await realPush(rows);
    throw new RemoteError("network", "서버에 연결하지 못했습니다");
  };
  await assert.rejects(mac.sync(), (e) => e instanceof RemoteError && e.kind === "network");
  assert.equal((await mac.store.getDirty()).length, 1, "답을 못 받았으니 아직 올릴 것으로 남는다");

  mac.remote.push = realPush;
  const stats = await mac.sync();
  assert.equal(stats.pushed, 0, "받기에서 이미 올라간 것을 확인했으므로 다시 올리지 않는다");
  assert.equal(server.rows.size, 1);
  await phone.sync();
  await assertSame(mac, phone);
});

test("올리는 사이에 또 고친 내용은 다음에 올라간다", async () => {
  const server = newServer();
  const [mac, phone] = await Promise.all([device(server), device(server)]);
  const item = await mac.add("https://a.example/", T0);
  const realPush = mac.remote.push;
  let once = false;
  mac.remote.push = async (rows) => {
    const accepted = await realPush(rows);
    if (!once) {
      once = true;
      await mac.edit(item.id, { title: "올리는 사이에 고침" }, T0 + 500);
    }
    return accepted;
  };
  await mac.sync();
  const mid = await mac.store.get(item.id);
  assert.deepEqual([mid.dirty, mid.title], [1, "올리는 사이에 고침"]);
  await mac.sync();
  await phone.sync();
  assert.deepEqual(await phone.live(), ["올리는 사이에 고침"]);
  await assertSame(mac, phone);
});

test("서버가 거절하는 항목 하나가 나머지를 막지 않는다", async () => {
  const server = newServer();
  const mac = await device(server);
  const good1 = await mac.add("https://a.example/", T0);
  const bad = await mac.add("https://bad.example/", T0 + 1);
  const good2 = await mac.add("https://c.example/", T0 + 2);
  server.rejectRow = (row) => row.id === bad.id;

  const stats = await mac.sync();
  assert.deepEqual([stats.pushed, stats.failed], [2, 1]);
  assert.equal((await mac.store.get(good1.id)).dirty, 0);
  assert.equal((await mac.store.get(good2.id)).dirty, 0);
  assert.equal((await mac.store.get(bad.id)).syncError, "제약 조건 위반");
  assert.deepEqual(await mac.store.countPending(), { waiting: 0, failed: 1 });

  // 거절된 항목은 평소에는 다시 보내지 않는다
  server.calls.push = 0;
  await mac.sync();
  assert.equal(server.calls.push, 0);

  // 문제가 풀린 뒤 '다시 시도'하면 올라간다
  server.rejectRow = null;
  const retry = await mac.sync({ includeFailed: true });
  assert.equal(retry.pushed, 1);
  assert.deepEqual(await mac.store.countPending(), { waiting: 0, failed: 0 });
});

test("한도를 넘는 내용은 서버에 보내기 전에 걸러진다", async () => {
  const server = newServer();
  const mac = await device(server);
  const item = await mac.add("https://a.example/", T0);
  await mac.store.putLocal([{ ...item, title: "가".repeat(400) }]);
  await mac.add("https://b.example/", T0 + 1);
  const stats = await mac.sync();
  assert.deepEqual([stats.pushed, stats.failed], [1, 1]);
  assert.match((await mac.store.get(item.id)).syncError, /제목/);
  assert.equal(server.rows.size, 1);
});

test("많은 항목도 나누어 올리고 나누어 받는다", async () => {
  const server = newServer();
  const [mac, phone] = await Promise.all([device(server), device(server)]);
  const total = PULL_PAGE * 2 + 34;
  const items = Array.from({ length: total }, (_, n) => createItem({ url: `https://example.com/${n}`, title: `글 ${n}` }, T0 + n).item);
  await mac.store.putLocal(items);

  const up = await mac.sync();
  assert.equal(up.pushed, total);
  assert.equal(server.calls.push, Math.ceil(total / PUSH_BATCH));

  server.calls.pull = 0;
  const down = await phone.sync();
  assert.equal(down.pulled, total);
  assert.equal(server.calls.pull, 4, "500개씩 세 번 + 끝 확인 한 번");
  assert.equal(await phone.store.getMeta("cursor"), total);
  await assertSame(mac, phone);
});

test("받는 도중 끊기면 받은 데까지 기억하고 이어서 받는다", async () => {
  const server = newServer();
  const [mac, phone] = await Promise.all([device(server), device(server)]);
  const total = PULL_PAGE + 10;
  await mac.store.putLocal(Array.from({ length: total }, (_, n) => createItem({ url: `https://example.com/${n}` }, T0 + n).item));
  await mac.sync();

  const realPull = phone.remote.pull;
  let calls = 0;
  phone.remote.pull = async (after, limit) => {
    calls += 1;
    if (calls === 2) throw new RemoteError("network", "서버에 연결하지 못했습니다");
    return realPull(after, limit);
  };
  await assert.rejects(phone.sync(), /연결/);
  assert.equal((await phone.store.all()).length, PULL_PAGE);
  assert.equal(await phone.store.getMeta("cursor"), PULL_PAGE);
  assert.equal(await phone.store.getMeta("lastSyncAt"), undefined, "끝까지 못 했으면 '맞춤' 시각을 적지 않는다");

  const rest = await phone.sync();
  assert.equal(rest.pulled, 10);
  await assertSame(mac, phone);
});

test("기기 시계가 앞서 있어도, 그 수정을 본 뒤에 고친 쪽이 이긴다", async () => {
  const server = newServer();
  server.now = () => T0 + 10000;
  const [fast, phone] = await Promise.all([device(server), device(server)]);
  // 시계가 3시간 앞선 기기에서 저장
  const item = await fast.add("https://a.example/", T0 + 3 * 3600000);
  await fast.sync();
  const stored = await fast.store.get(item.id);
  assert.equal(stored.editedAt, new Date(T0 + 10000).toISOString(), "서버가 시각을 바로잡는다");

  // 시계가 맞는 기기가 그 뒤에 고침
  await phone.sync();
  await phone.edit(item.id, { title: "정상 시계에서 나중에 고침" }, T0 + 20000);
  await phone.sync();
  await fast.sync();
  assert.deepEqual(await fast.live(), ["정상 시계에서 나중에 고침"]);
  await assertSame(fast, phone);
});

test("전체 다시 맞추기: 서버에 없는 항목은 휴지통으로, 못 올린 항목은 올린다", async () => {
  const server = newServer();
  const [mac, phone] = await Promise.all([device(server), device(server)]);
  const kept = await mac.add("https://kept.example/", T0);
  const vanished = await mac.add("https://vanished.example/", T0 + 1);
  await mac.sync();
  await phone.sync();
  // 서버에서 한 줄이 사라진 상황을 만든다 (기기는 그 사실을 통보받지 못함)
  server.rows.delete(vanished.id);
  const unsent = await phone.add("https://unsent.example/", T0 + 2);

  const normal = await phone.sync();
  assert.equal(normal.trashed, 0);
  assert.equal((await phone.store.get(vanished.id)).deletedAt, null, "평소 맞추기는 눈치채지 못한다");

  const full = await phone.sync({ full: true, nowMs: T0 + 9000 });
  assert.equal(full.trashed, 1);
  const moved = await phone.store.get(vanished.id);
  assert.equal(moved.deletedAt, new Date(T0 + 9000).toISOString());
  assert.equal(moved.dirty, 0);
  assert.equal((await phone.store.get(kept.id)).deletedAt, null);
  assert.equal((await phone.store.get(unsent.id)).dirty, 0);
  assert.ok(server.rows.has(unsent.id));

  // 휴지통에서 되살리면 서버에 다시 올라간다
  await phone.restore(vanished.id, T0 + 10000);
  await phone.sync();
  assert.ok(server.rows.has(vanished.id));
  await mac.sync();
  await assertSame(mac, phone);
});

test("서버 문제는 종류와 함께 그대로 전해진다", async () => {
  const server = newServer();
  const mac = await device(server);
  await mac.add("https://a.example/", T0);
  for (const kind of ["network", "auth", "setup", "permission", "server"]) {
    server.fail(new RemoteError(kind, kind));
    await assert.rejects(mac.sync(), (e) => e instanceof RemoteError && e.kind === kind);
  }
  assert.equal((await mac.store.getDirty()).length, 1);
  assert.equal((await mac.sync()).pushed, 1);
});

test("올리는 줄은 모두 같은 칸을 갖는다 (서버가 묶음을 받아 주는 조건)", async () => {
  const a = toRow(createItem({ url: "https://a.example/" }, T0).item);
  const b = toRow(trashItem(createItem({ url: "https://b.example/", isReading: true, tags: ["x"] }, T0).item, T0 + 1));
  assert.deepEqual(Object.keys(a), Object.keys(b));
});
