import assert from "node:assert/strict";
import test from "node:test";

import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

import { createItem, toRow } from "../../js/core/model.js";
import { openStore } from "../../js/core/store.js";
import { RemoteError } from "../../js/core/sync.js";
import { createSyncController } from "../../js/sync-controller.js";
import { FakeServer } from "../support/fake-remote.js";

globalThis.IDBKeyRange = IDBKeyRange;

/** 브라우저 창 흉내: 연결 상태, 화면 보임, 사건 알림, (원하면) 창 사이 잠금 */
function fakeWindow({ locks = null } = {}) {
  const listeners = new Map();
  const add = (type, fn) => listeners.set(type, [...(listeners.get(type) || []), fn]);
  const remove = (type, fn) => listeners.set(type, (listeners.get(type) || []).filter((f) => f !== fn));
  return {
    navigator: { onLine: true, ...(locks ? { locks } : {}) },
    document: { visibilityState: "visible", addEventListener: add, removeEventListener: remove },
    addEventListener: add,
    removeEventListener: remove,
    fire(type, event = {}) {
      for (const fn of listeners.get(type) || []) fn(event);
    },
    count: () => [...listeners.values()].reduce((n, list) => n + list.length, 0),
  };
}

async function setup(t, options = {}) {
  const server = new FakeServer();
  const store = await openStore("user-1", { idb: new IDBFactory() });
  const win = options.win || fakeWindow();
  const seen = { statuses: [], changed: [], refreshes: 0 };
  const hooks = {
    session: { user: { id: "user-1" } },
    refresh: async () => true,
  };
  const controller = createSyncController({
    store,
    remote: server.remote(),
    getSession: () => (hooks.getSession ? hooks.getSession() : Promise.resolve(hooks.session)),
    refreshSession: async () => {
      seen.refreshes += 1;
      return hooks.refresh();
    },
    onStatus: (status) => seen.statuses.push(status),
    onChanged: (items) => seen.changed.push(...items),
    lockName: options.lockName,
    win,
    sessionWaitMs: options.sessionWaitMs,
  });
  t.after(() => {
    controller.stop();
    store.close();
  });
  const add = async (url) => {
    const item = createItem({ url, title: url }).item;
    await store.putLocal([item]);
    return item;
  };
  return { server, store, win, seen, hooks, controller, add };
}

test("시작하면 한 번 맞추고, 결과와 상태를 알린다", async (t) => {
  const { server, seen, controller, add } = await setup(t);
  await add("https://a.example/");
  const result = await controller.start();
  assert.deepEqual(result, { outcome: "done", stats: { pulled: 1, pushed: 1, failed: 0, trashed: 0 } });
  assert.equal(server.rows.size, 1);
  assert.equal(controller.status.phase, "idle");
  assert.ok(controller.status.lastSyncAt);
  assert.equal(controller.status.waiting, 0);
  assert.ok(seen.statuses.some((s) => s.phase === "syncing"), "맞추는 동안을 알린다");
  assert.equal(seen.statuses.at(-1).phase, "idle");
  assert.equal(seen.changed.length >= 1, true);
});

test("전에 맞춘 때를 보관소에서 읽어 와, 연결이 없어도 보여 준다", async (t) => {
  const { store, win, controller } = await setup(t);
  await store.setMeta("lastSyncAt", "2026-12-01T00:00:00.000Z");
  win.navigator.onLine = false;
  const result = await controller.start();
  assert.equal(result.outcome, "failed");
  assert.equal(controller.status.phase, "offline");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(controller.status.lastSyncAt, "2026-12-01T00:00:00.000Z");
});

test("연결이 없으면 서버를 부르지 않고, 연결되면 바로 올린다", async (t) => {
  const { server, win, controller, add } = await setup(t);
  win.navigator.onLine = false;
  await add("https://a.example/");
  await controller.start();
  assert.deepEqual(server.calls, { pull: 0, push: 0, fetch: 0 });
  assert.equal(controller.status.phase, "offline");
  assert.equal(controller.status.waiting, 1);

  win.navigator.onLine = true;
  win.fire("online");
  await controller.request();
  assert.equal(server.rows.size, 1);
  assert.equal(controller.status.phase, "idle");
  assert.equal(controller.status.waiting, 0);
});

test("맞추는 중에 들어온 요청은 끝난 뒤 한 번에 모아서 하고, 그 결과를 돌려준다", async (t) => {
  const { server, controller } = await setup(t);
  const first = controller.start();
  const second = controller.request({ full: true });
  const third = controller.request({ includeFailed: true });
  assert.equal(second, third, "기다리는 요청은 하나로 합쳐진다");
  assert.equal((await first).outcome, "done");
  assert.deepEqual((await second).stats, { pulled: 0, pushed: 0, failed: 0, trashed: 0 });
  assert.equal(server.calls.pull, 2, "두 번만 맞춘다 (처음 한 번, 모아서 한 번)");
});

test("표가 없으면 '준비 필요'로 알리고, 준비되면 정상으로 돌아온다", async (t) => {
  const { server, controller } = await setup(t);
  server.fail(new RemoteError("setup", "데이터베이스 준비가 아직 끝나지 않았습니다", { status: 404, code: "PGRST205" }));
  const result = await controller.start();
  assert.equal(result.outcome, "failed");
  assert.equal(controller.status.phase, "setup");
  assert.equal(controller.status.code, "404 PGRST205");
  assert.equal((await controller.request()).outcome, "done");
  assert.equal(controller.status.phase, "idle");
  assert.equal(controller.status.message, "");
});

test("로그인 정보가 오래됐다는 답이 오면 새로 받아 한 번 더 해 본다", async (t) => {
  const { server, seen, controller, add } = await setup(t);
  await add("https://a.example/");
  server.fail(new RemoteError("auth", "로그인이 필요합니다", { status: 401, code: "PGRST303" }));
  const result = await controller.start();
  assert.equal(result.outcome, "done");
  assert.equal(seen.refreshes, 1);
  assert.equal(server.rows.size, 1);
});

test("새 로그인 정보를 받지 못하면: 연결 문제는 '오프라인', 거절은 '로그인 필요'", async (t) => {
  const { server, seen, hooks, controller } = await setup(t);
  const expired = () => new RemoteError("auth", "로그인이 필요합니다", { status: 401, code: "PGRST303" });

  server.fail(expired());
  hooks.refresh = async () => {
    throw new RemoteError("network", "서버에 연결하지 못했습니다");
  };
  await controller.start();
  assert.equal(controller.status.phase, "offline");

  server.fail(expired());
  hooks.refresh = async () => false;
  await controller.request();
  assert.equal(controller.status.phase, "auth");

  // 새로 받았는데도 또 거절당하면 되풀이하지 않는다
  server.fail(expired(), 2);
  hooks.refresh = async () => true;
  const before = seen.refreshes;
  await controller.request();
  assert.equal(controller.status.phase, "auth");
  assert.equal(seen.refreshes, before + 1);
});

test("새 로그인 정보를 받는 일이 끝나지 않으면 기다리지 않고 '오프라인'으로 알린다", async (t) => {
  const { server, hooks, controller } = await setup(t, { sessionWaitMs: 40 });
  server.fail(new RemoteError("auth", "로그인이 필요합니다", { status: 401, code: "PGRST303" }));
  hooks.refresh = () => new Promise(() => {});
  const started = Date.now();
  const result = await controller.start();
  assert.equal(result.outcome, "failed");
  assert.ok(Date.now() - started < 1000);
  assert.equal(controller.status.phase, "offline");
});

test("맞추기가 도중에 실패해도, 그때까지 받은 것은 화면에 알린다", async (t) => {
  const { server, seen, controller, add } = await setup(t);
  // 서버에는 다른 기기가 올린 줄이 있고, 이 기기에는 올릴 것이 하나 있다
  const other = createItem({ url: "https://other.example/", title: "다른 기기에서" }).item;
  await server.remote().push([toRow(other)]);
  server.calls = { pull: 0, push: 0, fetch: 0 };
  await add("https://mine.example/");
  // 받기 두 번(줄 받기, 끝 확인)은 되고, 그다음 올리기에서 연결이 끊긴다
  server.failNext.push(null, null, new RemoteError("network", "서버에 연결하지 못했습니다"));

  const result = await controller.start();
  assert.equal(result.outcome, "failed");
  assert.equal(controller.status.phase, "offline");
  assert.deepEqual(server.calls, { pull: 2, push: 1, fetch: 0 });
  assert.deepEqual(seen.changed.map((item) => item.title), ["다른 기기에서"], "실패했어도 받은 줄은 화면에 알렸다");
  assert.equal(controller.status.waiting, 1);

  // 연결이 돌아오면 올릴 것이 올라간다
  assert.equal((await controller.request()).outcome, "done");
  assert.equal(server.rows.size, 2);
});

test("로그인 정보를 확인하지 못하면(연결 안 됨) 서버를 부르지 않는다", async (t) => {
  const { server, hooks, controller } = await setup(t);
  hooks.session = null;
  await controller.start();
  assert.equal(controller.status.phase, "offline");
  assert.deepEqual(server.calls, { pull: 0, push: 0, fetch: 0 });
});

test("로그인 확인이 오래 걸리면 기다리지 않고 '오프라인'으로 알린다", async (t) => {
  const { server, hooks, controller } = await setup(t, { sessionWaitMs: 40 });
  let release;
  hooks.getSession = () => new Promise((resolve) => (release = resolve));
  const started = Date.now();
  const result = await controller.start();
  assert.equal(result.outcome, "failed");
  assert.ok(Date.now() - started < 1000);
  assert.equal(controller.status.phase, "offline");
  assert.deepEqual(server.calls, { pull: 0, push: 0, fetch: 0 });

  // 뒤늦게 확인이 끝나면 다음 번에는 정상으로 맞춘다
  release({ user: { id: "user-1" } });
  hooks.getSession = null;
  assert.equal((await controller.request()).outcome, "done");
  assert.equal(controller.status.phase, "idle");
});

test("로그인 확인이 실패해도(오류) 멈추지 않고 '오프라인'으로 알린다", async (t) => {
  const { hooks, controller } = await setup(t);
  hooks.getSession = () => Promise.reject(new Error("저장소를 읽지 못함"));
  await controller.start();
  assert.equal(controller.status.phase, "offline");
});

test("서버 문제와 예상하지 못한 오류는 '오류'로 알리고 내용을 남긴다", async (t) => {
  const { server, controller } = await setup(t);
  server.fail(new RemoteError("server", "서버에 문제가 생겼습니다", { status: 503 }));
  await controller.start();
  assert.equal(controller.status.phase, "error");
  assert.equal(controller.status.message, "서버에 문제가 생겼습니다");
  assert.equal(controller.status.code, "503");

  server.fail(new TypeError("뜻밖의 오류"));
  await controller.request();
  assert.equal(controller.status.phase, "error");
  assert.equal(controller.status.message, "뜻밖의 오류");
});

test("이 기기에서 바꾼 뒤에는 잠깐 모았다가 한 번에 올린다", async (t) => {
  const { server, controller, add } = await setup(t);
  await controller.start();
  const pushesBefore = server.calls.push;
  await add("https://a.example/");
  controller.poke();
  await add("https://b.example/");
  controller.poke();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(controller.status.waiting, 2, "올릴 것이 있음을 바로 알린다");
  assert.equal(server.calls.push, pushesBefore, "바로 올리지는 않는다");
  await new Promise((resolve) => setTimeout(resolve, 1000));
  await controller.request();
  assert.equal(server.rows.size, 2);
  assert.equal(server.calls.push, pushesBefore + 1, "한 번에 올린다");
});

test("다른 창이 맞추는 중이면 미루고, '전체 다시 맞추기' 같은 요청은 잊지 않는다", async (t) => {
  let busy = true;
  const locks = {
    async request(name, options, callback) {
      assert.equal(name, "lock-1");
      assert.deepEqual(options, { ifAvailable: true });
      return callback(busy ? null : { name });
    },
  };
  const { server, store, controller, add } = await setup(t, { win: fakeWindow({ locks }), lockName: "lock-1" });
  // 서버에는 없고 이 기기에만 남아 있는(이미 올린 적 있는) 항목: 전체 다시 맞추기에서만 휴지통으로 간다
  const ghost = createItem({ url: "https://ghost.example/" }).item;
  await store.applyRemote([{ ...toRow(ghost), rev: 7, updated_at: ghost.editedAt }]);

  const first = await controller.request({ full: true });
  assert.deepEqual(first, { outcome: "busy", stats: null });
  assert.deepEqual(server.calls, { pull: 0, push: 0, fetch: 0 });

  busy = false;
  const second = await controller.request();
  assert.equal(second.outcome, "done");
  assert.equal(second.stats.trashed, 1, "미뤄 둔 '전체 다시 맞추기'가 이번에 실행된다");

  const third = await controller.request();
  assert.equal(third.stats.trashed, 0, "한 번 실행한 뒤에는 보통 맞추기로 돌아온다");
});

test("잠금 기능이 오류를 내는 환경에서도 맞춘다", async (t) => {
  const locks = {
    async request() {
      throw new DOMException("not allowed", "SecurityError");
    },
  };
  const { controller } = await setup(t, { win: fakeWindow({ locks }), lockName: "lock-1" });
  assert.equal((await controller.start()).outcome, "done");
});

test("화면으로 돌아오면 맞추되, 방금 맞췄으면 건너뛴다", async (t) => {
  const { server, win, controller } = await setup(t);
  await controller.start();
  const pulls = server.calls.pull;
  win.fire("visibilitychange");
  await controller.request();
  assert.equal(server.calls.pull, pulls + 1, "방금 맞췄으므로 돌아온 것만으로는 다시 부르지 않는다");

  win.document.visibilityState = "hidden";
  win.fire("visibilitychange");
  win.fire("pageshow", { persisted: false });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(server.calls.pull, pulls + 1);

  win.fire("pageshow", { persisted: true });
  await controller.request();
  assert.ok(server.calls.pull >= pulls + 2, "뒤로 가기로 되살아난 화면은 다시 맞춘다");
});

test("멈춘 뒤에는 아무것도 하지 않고, 기다리던 요청은 풀어 준다", async (t) => {
  const { server, win, seen, controller } = await setup(t);
  const first = controller.start();
  const waiting = controller.request();
  controller.stop();
  assert.deepEqual(await waiting, { outcome: "stopped", stats: null });
  assert.deepEqual(await first, { outcome: "stopped", stats: null });
  assert.equal(win.count(), 0, "창에 걸어 둔 것을 모두 거둔다");
  const pulls = server.calls.pull;
  const statuses = seen.statuses.length;
  assert.deepEqual(await controller.request(), { outcome: "stopped", stats: null });
  controller.poke();
  win.fire("online");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(server.calls.pull, pulls);
  assert.equal(seen.statuses.length, statuses);
});
