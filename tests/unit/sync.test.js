import assert from "node:assert/strict";
import test from "node:test";

import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

import { createItem, findProblem, toRow, trashItem } from "../../js/core/model.js";
import { openStore } from "../../js/core/store.js";
import { PULL_PAGE, PUSH_BATCH, receiveFirst, RemoteError, sendFirst, syncOnce } from "../../js/core/sync.js";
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
      return (await store.patchLocal([{ id, patch }], t))[0];
    },
    async trash(id, t) {
      await store.patchLocal([{ id, patch: { deletedAt: new Date(t).toISOString() } }], t);
    },
    async restore(id, t) {
      await store.patchLocal([{ id, patch: { deletedAt: null } }], t);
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

test("전체 다시 맞추기는 '어디까지 받았는지'를 서버에 맞춰 다시 정한다 (서버를 예전 상태로 되돌린 뒤)", async () => {
  const server = newServer();
  const [mac, phone] = await Promise.all([device(server), device(server)]);
  const a = await mac.add("https://a.example/", T0);
  await mac.sync();
  const snapshot = structuredClone([...server.rows.entries()]);
  await mac.add("https://b.example/", T0 + 1000);
  await mac.edit(a.id, { title: "되돌리기 전의 수정" }, T0 + 2000);
  await mac.sync();
  await phone.sync();
  assert.equal(await phone.store.getMeta("cursor"), 3);

  // 서버를 예전 상태로 되돌린다: 줄도 번호도 뒤로 간다
  server.rows = new Map(snapshot);
  server.rev = 1;

  const full = await phone.sync({ full: true, nowMs: T0 + 9000 });
  assert.equal(full.trashed, 1, "서버에 없는 항목은 휴지통으로");
  assert.equal(await phone.store.getMeta("cursor"), 1);
  assert.equal((await phone.store.get(a.id)).title, "https://a.example/", "서버의 내용으로 돌아간다");

  // 그 뒤 서버에 새로 쓰인 줄(번호 2)을 평소 맞추기로 받는다
  const other = await device(server);
  await other.sync();
  await other.add("https://c.example/", T0 + 20000);
  await other.sync();
  const next = await phone.sync();
  assert.equal(next.pulled, 1);
  assert.deepEqual(await phone.live(), ["https://a.example/", "https://c.example/"]);
});

test("맞추기가 도중에 실패해도, 그때까지 받은 것은 바로 알린다", async () => {
  const server = newServer();
  const [mac, phone] = await Promise.all([device(server), device(server)]);
  const kept = await phone.add("https://keep.example/", T0);
  const gone = await phone.add("https://gone.example/", T0 + 1);
  await phone.sync();
  await mac.sync();

  // 폰: 하나 추가, 하나 이름 바꿈, 하나 지움
  await phone.add("https://new.example/", T0 + 1000);
  await phone.edit(kept.id, { title: "폰에서 바꾼 이름" }, T0 + 1000);
  await phone.trash(gone.id, T0 + 1000);
  await phone.sync();

  // 맥: 올릴 것이 하나 있다. 받기는 되지만 올리기에서 연결이 끊긴다.
  const mine = await mac.add("https://mac.example/", T0 + 2000);
  const realPush = mac.remote.push;
  mac.remote.push = async () => {
    throw new RemoteError("network", "서버에 연결하지 못했습니다");
  };
  const seen = new Map();
  const onChanged = (items) => {
    for (const item of items) seen.set(item.id, item);
  };
  await assert.rejects(mac.sync({ onChanged }), /연결/);
  assert.equal(seen.size, 3, "받은 세 줄은 실패하기 전에 이미 알렸다");
  assert.equal(seen.get(kept.id).title, "폰에서 바꾼 이름");
  assert.ok(seen.get(gone.id).deletedAt);

  // 다음 맞추기는 그 줄들을 다시 알려 주지 않는다. 그래서 받은 즉시 알려야 한다.
  mac.remote.push = realPush;
  seen.clear();
  const next = await mac.sync({ onChanged });
  assert.equal(next.pushed, 1);
  assert.deepEqual([...seen.keys()], [mine.id]);
});

test("다른 기기의 변경을 받은 뒤에 고치면, 그 변경을 옛 내용으로 덮지 않는다 (기기 시계가 달라도)", async () => {
  for (const ahead of [0, 90000]) {
    const server = newServer();
    const [mac, phone] = await Promise.all([device(server), device(server)]);
    const item = await mac.add("https://a.example/", T0);
    await mac.sync();
    await phone.sync();
    // 폰(시계가 ahead 만큼 앞섬)이 이름을 바꾼다
    await phone.edit(item.id, { title: "폰에서 바꾼 이름" }, T0 + 10000 + ahead);
    await phone.sync();
    // 맥이 그 줄을 받은 뒤, 읽을거리 표시만 켠다 (맥의 시계로는 폰의 수정보다 이른 시각일 수 있다)
    await mac.sync();
    await mac.edit(item.id, { isReading: true }, T0 + 11000);
    const stats = await mac.sync();
    assert.deepEqual([stats.pushed, stats.superseded], [1, 0], `시계 차이 ${ahead}ms`);
    await phone.sync();
    const final = await phone.store.get(item.id);
    assert.deepEqual([final.title, final.isReading], ["폰에서 바꾼 이름", true]);
    await assertSame(mac, phone);
  }
});

test("서버가 받지 않았는데 받기로도 정리되지 않는 항목은, 서버의 줄을 따로 받아 맞춘다", async () => {
  const server = newServer();
  const [mac, phone] = await Promise.all([device(server), device(server)]);
  const item = await mac.add("https://a.example/", T0);
  await mac.sync();
  // 서버의 줄이 번호는 그대로인 채 더 나중 수정으로 바뀌어 있는 비정상 상황.
  // 맥은 이 번호의 줄을 이미 받았다고 알고 있어, 평소의 받기로는 다시 오지 않는다.
  const row = server.rows.get(item.id);
  row.title = "서버에만 있는 더 나중 수정";
  row.edited_at = new Date(T0 + 50000).toISOString();

  await mac.edit(item.id, { title: "맥에서 고침" }, T0 + 5000);
  const stats = await mac.sync();
  assert.equal(stats.superseded, 1);
  assert.equal(server.calls.fetch, 1);
  const stored = await mac.store.get(item.id);
  assert.deepEqual([stored.title, stored.dirty], ["서버에만 있는 더 나중 수정", 0]);

  // 올리고 거절당하기를 끝없이 되풀이하지 않는다
  server.calls.push = 0;
  await mac.sync();
  assert.equal(server.calls.push, 0);
  await phone.sync();
  await assertSame(mac, phone);
});

test("평소의 '나중에 고친 쪽 우선'은 서버의 줄을 따로 받지 않고 정리된다", async () => {
  const server = newServer();
  const [mac, phone] = await Promise.all([device(server), device(server)]);
  const item = await mac.add("https://a.example/", T0);
  await mac.sync();
  await phone.sync();
  await mac.edit(item.id, { title: "맥에서 먼저" }, T0 + 1000);
  await phone.edit(item.id, { title: "폰에서 나중" }, T0 + 2000);
  await phone.sync();
  // 맥은 폰의 수정을 받기에서 먼저 보게 되므로 올리지도 않는다
  const stats = await mac.sync();
  assert.deepEqual([stats.pushed, stats.superseded, server.calls.fetch], [0, 0, 0]);
  await assertSame(mac, phone);
});

test("시계가 많이 앞선 기기의 수정은 거절돼도 잃지 않고, 서버가 받아 줄 때 올라간다", async () => {
  const server = newServer();
  let now = T0 + 60000;
  server.now = () => now;
  const [phone, fast] = await Promise.all([device(server), device(server)]);
  // 폰의 시계는 4분 앞서 있다 (5분 이내라 서버가 바로잡지 않는다)
  const item = await phone.add("https://a.example/", now + 4 * 60000);
  await phone.sync();
  await fast.sync();
  // 다른 기기의 시계는 3시간 앞서 있다. 그 기기에서 고친다.
  await fast.edit(item.id, { title: "3시간 앞선 기기에서 고침" }, now + 3 * 3600000);
  const first = await fast.sync();
  assert.equal(first.superseded, 1, "서버는 바로잡은 시각이 폰의 시각보다 이르다고 보고 받지 않는다");
  const stored = await fast.store.get(item.id);
  assert.deepEqual([stored.title, stored.dirty, stored.syncError], ["3시간 앞선 기기에서 고침", 1, null], "고친 내용은 남아 다음에 다시 올린다");

  // 5분이 지나면 서버가 받아 준다
  now += 5 * 60000;
  const second = await fast.sync();
  assert.equal(second.pushed, 1);
  await phone.sync();
  assert.deepEqual(await phone.live(), ["3시간 앞선 기기에서 고침"]);
  await assertSame(phone, fast);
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

// ------------------------------------------------------------ 이 줄들보다 먼저 오가야 하는 것 (폴더 잠금이 쓴다)

/** 서버를 부른 순서를 적어 두는 창구 */
function recording(remote, events) {
  return {
    ...remote,
    pull: async (...args) => {
      events.push("pull");
      return remote.pull(...args);
    },
    push: async (rows) => {
      events.push(`push ${rows.length}`);
      return remote.push(rows);
    },
  };
}

test("올리기 직전에 부르는 일(beforePush): 올릴 것이 있을 때만, 받은 뒤 올리기 전에 한 번 부른다", async () => {
  const server = newServer();
  const mac = await device(server);
  const events = [];
  const remote = recording(mac.remote, events);
  const beforePush = () => events.push("before");

  // 올릴 것이 없으면 부르지 않는다
  await syncOnce({ store: mac.store, remote, beforePush });
  assert.deepEqual(events, ["pull"]);

  // 올릴 것이 여러 묶음이어도 한 번만, 첫 묶음보다 먼저 부른다
  events.length = 0;
  for (let i = 0; i <= PUSH_BATCH; i += 1) await mac.add(`https://example.com/${i}`, T0 + i);
  const stats = await syncOnce({ store: mac.store, remote, beforePush });
  assert.equal(stats.pushed, PUSH_BATCH + 1);
  assert.deepEqual(events.slice(0, 4), ["pull", "before", `push ${PUSH_BATCH}`, "push 1"]);
  assert.equal(events.filter((event) => event === "before").length, 1);

  // 한도를 넘어 서버에 보내지 않을 줄뿐이어도 (올릴 것으로 읽혔으므로) 부른다
  events.length = 0;
  const long = await mac.add("https://example.com/long", T0);
  await mac.store.putLocal([{ ...long, title: "가".repeat(400) }]);
  await syncOnce({ store: mac.store, remote, beforePush });
  assert.deepEqual(events, ["pull", "before"]);
  // 거절된 줄만 남아 있으면 올릴 것이 없다. 받기만 하는 맞추기에서는 부르지 않는다.
  events.length = 0;
  await syncOnce({ store: mac.store, remote, beforePush });
  assert.deepEqual(events, ["pull"]);
});

test("올리기 직전에 부르는 일은 올릴 것을 읽은 다음에 불린다: 그 사이에 생긴 변경은 이번에 올라가지 않는다", async () => {
  // 항목과 잠금은 기기에 한 묶음으로 적힌다. 올릴 항목을 먼저 읽고 잠금을 나중에 읽어야, 읽은 항목에 딸린
  // 잠금이 빠지지 않는다. 순서가 뒤집히면 그 사이에 적힌 항목이 자기 잠금보다 먼저 올라갈 수 있다.
  const server = newServer();
  const mac = await device(server);
  await mac.add("https://example.com/first", T0);
  await syncOnce({
    store: mac.store,
    remote: mac.remote,
    beforePush: () => mac.add("https://example.com/late", T0 + 1000),
  });
  assert.deepEqual([...server.rows.values()].map((row) => row.url), ["https://example.com/first"]);
  assert.deepEqual((await mac.store.getDirty()).map((item) => item.url), ["https://example.com/late"]);
  await mac.sync();
  assert.equal(server.rows.size, 2, "다음 맞추기에 올라간다");
});

test("올리기 직전에 부르는 일이 실패하면 아무것도 올리지 않고 그 오류로 끝난다", async () => {
  const server = newServer();
  const mac = await device(server);
  await mac.add("https://a.example/", T0);
  const boom = new RemoteError("server", "서버에 문제가 생겼습니다", { status: 500 });
  await assert.rejects(
    syncOnce({
      store: mac.store,
      remote: mac.remote,
      beforePush: async () => {
        throw boom;
      },
    }),
    (error) => error === boom,
  );
  assert.equal(server.calls.push, 0);
  assert.equal(server.rows.size, 0);
  assert.equal((await mac.store.getDirty()).length, 1, "올릴 것은 그대로 남아 다음에 올라간다");
  assert.equal((await mac.sync()).pushed, 1);
});

test("먼저 올리기(sendFirst): 올릴 것 가운데 조건에 맞는 줄만 올리고, 받지는 않는다", async () => {
  const server = newServer();
  const mac = await device(server);
  const codec = { toRow, findProblem, goesFirst: (item) => item.isReading };
  const first = await mac.add("https://example.com/first", T0, { isReading: true });
  const rest = await mac.add("https://example.com/rest", T0);
  const seen = [];

  const stats = await sendFirst({ store: mac.store, remote: mac.remote, codec, onChanged: (rows) => seen.push(...rows) });
  assert.deepEqual(stats, { pushed: 1, superseded: 0, failed: 0 });
  assert.deepEqual([...server.rows.keys()], [first.id]);
  assert.deepEqual(server.calls, { pull: 0, push: 1, fetch: 0 }, "올리기만 한다");
  assert.deepEqual(seen.map((item) => [item.id, item.dirty, item.rev]), [[first.id, 0, 1]], "기기에 적힌 것을 알린다");
  assert.deepEqual((await mac.store.getDirty()).map((item) => item.id), [rest.id]);
  assert.equal(await mac.store.getMeta("cursor"), undefined, "어디까지 받았는지는 건드리지 않는다");
  assert.equal(await mac.store.getMeta("lastSyncAt"), undefined, "맞춘 것으로 치지 않는다");

  // 조건에 맞는 것이 없으면 서버를 부르지 않는다. 조건이 없는 규칙(항목, 폴더 줄)으로는 아무것도 하지 않는다.
  assert.deepEqual(await sendFirst({ store: mac.store, remote: mac.remote, codec }), { pushed: 0, superseded: 0, failed: 0 });
  assert.deepEqual(await sendFirst({ store: mac.store, remote: mac.remote, codec: { toRow, findProblem } }), { pushed: 0, superseded: 0, failed: 0 });
  assert.equal(server.calls.push, 1);

  // 이어지는 맞추기가 나머지를 올린다. 먼저 올린 줄은 다시 올리지 않는다.
  server.calls.push = 0;
  const after = await mac.sync();
  assert.equal(after.pushed, 1);
  assert.equal(server.calls.push, 1);
  assert.equal(server.rows.size, 2);
  const phone = await device(server);
  await phone.sync();
  await assertSame(mac, phone);

  // 많으면 나누어 올린다
  for (let i = 0; i <= PUSH_BATCH; i += 1) await mac.add(`https://example.com/many/${i}`, T0 + i, { isReading: true });
  server.calls.push = 0;
  assert.equal((await sendFirst({ store: mac.store, remote: mac.remote, codec })).pushed, PUSH_BATCH + 1);
  assert.equal(server.calls.push, 2);
});

test("먼저 올리기: 서버가 더 나중 수정을 갖고 있어 받지 않은 줄은 그대로 두고, 이어지는 맞추기가 정리한다", async () => {
  const server = newServer();
  const [mac, phone] = await Promise.all([device(server), device(server)]);
  const codec = { toRow, findProblem, goesFirst: () => true };
  const item = await mac.add("https://a.example/", T0);
  await mac.sync();
  await phone.sync();
  await phone.edit(item.id, { title: "폰에서 나중에 고침" }, T0 + 9000);
  await phone.sync();
  await mac.edit(item.id, { title: "맥에서 먼저 고침" }, T0 + 5000);

  const stats = await sendFirst({ store: mac.store, remote: mac.remote, codec });
  assert.deepEqual(stats, { pushed: 0, superseded: 1, failed: 0 });
  assert.equal(server.rows.get(item.id).title, "폰에서 나중에 고침");
  const waiting = await mac.store.get(item.id);
  assert.deepEqual([waiting.title, waiting.dirty, waiting.syncError], ["맥에서 먼저 고침", 1, null], "아직 정리하지 않는다");

  await mac.sync();
  assert.deepEqual(await mac.live(), ["폰에서 나중에 고침"]);
  await assertSame(mac, phone);
});

test("먼저 올리기: 서버가 받지 않을 줄은 표시해 두고 나머지를 올린다. 서버 문제는 그대로 전한다", async () => {
  const server = newServer();
  const mac = await device(server);
  const codec = { toRow, findProblem, goesFirst: () => true };
  const good = await mac.add("https://example.com/good", T0);
  const long = await mac.add("https://example.com/long", T0);
  await mac.store.putLocal([{ ...long, title: "가".repeat(400) }]);
  const refused = await mac.add("https://example.com/refused", T0);
  server.rejectRow = (row) => row.id === refused.id;

  const stats = await sendFirst({ store: mac.store, remote: mac.remote, codec });
  assert.deepEqual(stats, { pushed: 1, superseded: 0, failed: 2 });
  assert.deepEqual([...server.rows.keys()], [good.id]);
  assert.ok((await mac.store.get(long.id)).syncError, "한도를 넘는 줄은 보내기 전에 걸러진다");
  assert.ok((await mac.store.get(refused.id)).syncError, "서버가 거절한 줄 하나가 나머지를 막지 않는다");

  // 거절된 줄은 다시 보내지 않는다. 다시 해 보라고 했을 때만 보낸다.
  server.calls.push = 0;
  await sendFirst({ store: mac.store, remote: mac.remote, codec });
  assert.equal(server.calls.push, 0);
  server.rejectRow = null;
  assert.deepEqual(await sendFirst({ store: mac.store, remote: mac.remote, codec, includeFailed: true }), { pushed: 1, superseded: 0, failed: 1 });
  assert.equal(server.rows.size, 2);

  // 표가 없다는 것을 포함해, 서버 문제는 종류와 함께 그대로 전한다 (어떻게 다룰지는 부른 쪽이 정한다)
  await mac.add("https://example.com/next", T0);
  for (const kind of ["network", "auth", "setup", "permission", "server"]) {
    server.fail(new RemoteError(kind, kind));
    await assert.rejects(sendFirst({ store: mac.store, remote: mac.remote, codec }), (error) => error instanceof RemoteError && error.kind === kind);
  }
  assert.equal(server.rows.size, 2);
  assert.equal((await sendFirst({ store: mac.store, remote: mac.remote, codec })).pushed, 1);
});

test("먼저 받기(receiveFirst): 받을 것 가운데 조건에 맞는 줄만 받아 적는다. 올리지 않고, 어디까지 받았는지도 그대로 둔다", async () => {
  const server = newServer();
  const [mac, phone] = await Promise.all([device(server), device(server)]);
  const codec = { toRow, findProblem, goesFirst: (item) => item.isReading };
  const first = await mac.add("https://example.com/first", T0, { isReading: true });
  const rest = await mac.add("https://example.com/rest", T0 + 1);
  await mac.sync();
  // 폰에는 아직 올리지 않은 것이 하나 있다
  const own = await phone.add("https://example.com/own", T0 + 2);
  server.calls = { pull: 0, push: 0, fetch: 0 };
  const seen = [];
  const early = () => receiveFirst({ store: phone.store, remote: phone.remote, codec, onChanged: (rows) => seen.push(...rows) });

  assert.deepEqual(await early(), { pulled: 2 }, "서버가 보낸 줄 수다 (남겨 둔 줄도 센다)");
  assert.deepEqual(seen.map((item) => [item.id, item.dirty, item.rev]), [[first.id, 0, server.rows.get(first.id).rev]], "조건에 맞는 줄만 적고 알린다");
  assert.deepEqual((await phone.store.all()).map((item) => item.url).sort(), ["https://example.com/first", "https://example.com/own"]);
  assert.deepEqual(server.calls, { pull: 2, push: 0, fetch: 0 }, "받기만 한다 (받은 쪽 하나 + 끝 확인 하나)");
  assert.equal((await phone.store.get(own.id)).dirty, 1, "올릴 것은 그대로 남아 있다");
  assert.equal(await phone.store.getMeta("cursor"), undefined, "어디까지 받았는지는 건드리지 않는다");
  assert.equal(await phone.store.getMeta("lastSyncAt"), undefined, "맞춘 것으로 치지 않는다");

  // 다시 불러도 같은 줄을 또 적지 않는다. 조건이 없는 규칙(항목, 폴더 줄)으로는 서버에 묻지도 않는다.
  seen.length = 0;
  assert.deepEqual(await early(), { pulled: 2 });
  assert.deepEqual(seen, []);
  server.calls.pull = 0;
  assert.deepEqual(await receiveFirst({ store: phone.store, remote: phone.remote, codec: { toRow, findProblem } }), { pulled: 0 });
  assert.equal(server.calls.pull, 0);

  // 이어지는 맞추기는 같은 자리(처음)부터 다시 받아 남겨 둔 줄을 적는다. 먼저 적은 줄은 '이미 아는 줄'로 지나간다.
  const from = [];
  const remote = { ...phone.remote, pull: (after, limit) => (from.push(after), phone.remote.pull(after, limit)) };
  const changed = [];
  const stats = await syncOnce({ store: phone.store, remote, onChanged: (rows) => changed.push(...rows) });
  assert.equal(from[0], 0, "먼저 받기가 지나간 자리를 건너뛰지 않는다");
  assert.deepEqual([stats.pulled, stats.pushed], [2 + 1, 1]);
  assert.equal(changed.filter((item) => item.id === rest.id).length, 1, "남겨 둔 줄을 이때 적는다");
  assert.equal(changed.filter((item) => item.id === first.id).length, 0, "먼저 적은 줄을 두 번 적지 않는다");
  assert.equal(await phone.store.getMeta("cursor"), 3);
  await mac.sync();
  await assertSame(mac, phone);
});

test("먼저 받기: 많으면 나누어 받고, 이 기기에서 더 나중에 고친 것은 덮어쓰지 않는다", async () => {
  const server = newServer();
  const [mac, phone] = await Promise.all([device(server), device(server)]);
  const codec = { toRow, findProblem, goesFirst: (item) => item.isReading };
  const total = PULL_PAGE + 10;
  const items = Array.from({ length: total }, (_, n) => createItem({ url: `https://example.com/${n}`, title: `글 ${n}`, isReading: n % 2 === 0 }, T0 + n).item);
  await mac.store.putLocal(items);
  await mac.sync();
  await phone.sync();

  // 맥에서 끝의 넷만 빼고 모두 고쳐 올린다. 그 가운데 둘은 폰에서도 고쳤다: 하나는 맥보다 먼저, 하나는 맥보다 나중에.
  const edited = items.slice(0, total - 4);
  await mac.store.patchLocal(edited.map((item) => ({ id: item.id, patch: { note: "맥에서 고침" } })), T0 + 5000);
  await mac.sync();
  await phone.edit(items[0].id, { title: "폰에서 먼저 고침" }, T0 + 4000);
  await phone.edit(items[2].id, { title: "폰에서 나중에 고침" }, T0 + 6000);

  server.calls.pull = 0;
  const seen = [];
  const stats = await receiveFirst({ store: phone.store, remote: phone.remote, codec, onChanged: (rows) => seen.push(...rows) });
  assert.equal(stats.pulled, edited.length, "마지막으로 받은 번호 뒤의 줄만 받는다 (고치지 않은 넷은 다시 오지 않는다)");
  assert.equal(server.calls.pull, 3, "500개, 6개, 끝 확인");
  const stored = new Map((await phone.store.all()).map((item) => [item.id, item]));
  const early = edited.filter((item) => item.isReading);
  assert.ok(early.slice(2).every((item) => stored.get(item.id).note === "맥에서 고침"), "조건에 맞는 줄은 두 쪽 모두에서 받았다");
  assert.ok(items.filter((item) => !item.isReading).every((item) => stored.get(item.id).note === ""), "나머지는 아직 받지 않았다");
  assert.deepEqual([stored.get(items[0].id).title, stored.get(items[0].id).dirty], ["글 0", 0], "서버의 줄이 더 나중이면 그쪽이 남는다");
  assert.deepEqual([stored.get(items[2].id).title, stored.get(items[2].id).dirty], ["폰에서 나중에 고침", 1], "이 기기의 줄이 더 나중이면 그대로 둔다");
  assert.equal(seen.length, early.length);
  assert.equal(await phone.store.getMeta("cursor"), total, "어디까지 받았는지는 먼저 받기 전 그대로다");

  await phone.sync();
  await mac.sync();
  await assertSame(mac, phone);
  assert.equal((await mac.store.get(items[2].id)).title, "폰에서 나중에 고침");
});

test("먼저 받기: 서버 문제는 종류와 함께 그대로 전한다. 그때까지 적은 것은 남고, 다음에 이어진다", async () => {
  const server = newServer();
  const [mac, phone] = await Promise.all([device(server), device(server)]);
  const codec = { toRow, findProblem, goesFirst: () => true };
  await mac.add("https://a.example/", T0);
  await mac.sync();
  for (const kind of ["network", "auth", "setup", "permission", "server"]) {
    server.fail(new RemoteError(kind, kind));
    await assert.rejects(receiveFirst({ store: phone.store, remote: phone.remote, codec }), (error) => error instanceof RemoteError && error.kind === kind);
  }
  assert.equal((await phone.store.all()).length, 0);
  assert.deepEqual(await receiveFirst({ store: phone.store, remote: phone.remote, codec }), { pulled: 1 });
  assert.equal((await phone.store.all()).length, 1);

  // 서버가 번호 순서를 지키지 않으면 받기와 똑같이 멈춘다 (끝없이 되묻지 않는다)
  const stuck = { ...phone.remote, pull: async () => [{ ...toRow(createItem({ url: "https://b.example/" }, T0).item), rev: 0 }] };
  await assert.rejects(receiveFirst({ store: phone.store, remote: stuck, codec }), /순서 번호/);
});
