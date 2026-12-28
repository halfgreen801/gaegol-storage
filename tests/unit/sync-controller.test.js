import assert from "node:assert/strict";
import test from "node:test";

import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

import { adoptFolders, FOLDER_CODEC, liveFolders, planCreate, planRename } from "../../js/core/folders.js";
import { createLock, LOCK_CODEC, lockArea, lockFromRow, lockId, lockToRow, makeVerifier, pinOf } from "../../js/core/locks.js";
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

/** 잠금 줄들을 짧게 적는다: " +나만 -개인" (+ 는 살아 있는 줄, - 는 푼 줄, 잠금 번호는 pin) */
const lockMarks = (rows) =>
  rows
    .map((row) => ` ${row.deletedAt || row.deleted_at ? "-" : "+"}${row.kind === "pin" ? "pin" : row.path}`)
    .sort()
    .join("");

async function setup(t, options = {}) {
  // options.servers: 다른 기기와 같은 서버를 쓰게 할 때 넘긴다 (앞선 setup 이 돌려준 것)
  const server = options.servers?.server || new FakeServer();
  const store = await openStore("user-1", { idb: new IDBFactory() });
  const win = options.win || fakeWindow();
  // order: 기기에 적혔다고 알린 순서 ("items", "folders", "locks +개인 -옛것")
  const seen = { statuses: [], changed: [], folders: [], locks: [], order: [], refreshes: 0 };
  // 폴더 목록용 서버 (options.folders 가 참일 때만 함께 맞춘다)
  const folderServer = options.servers?.folderServer || new FakeServer();
  // 폴더 잠금용 서버 (options.locks 가 참일 때만 함께 맞춘다. 앱처럼 폴더 목록 다음 차례다)
  const lockServer = options.servers?.lockServer || new FakeServer();
  const also = options.folders
    ? [
        {
          name: "folders",
          store: store.folders,
          remote: folderServer.remote(),
          codec: FOLDER_CODEC,
          afterPull: () => adoptFolders(store),
          onChanged: (rows) => {
            seen.order.push("folders");
            seen.folders.push(...rows);
          },
        },
      ]
    : [];
  if (options.locks) {
    also.push({
      name: "locks",
      store: store.locks,
      remote: lockServer.remote(),
      codec: LOCK_CODEC,
      onChanged: (rows) => {
        seen.order.push("locks" + lockMarks(rows));
        seen.locks.push(...rows);
      },
    });
  }
  // options.more(store): 함께 맞출 것을 더 넣는다 (시험이 직접 만든 것)
  if (options.more) also.push(...options.more(store));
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
    onChanged: (items) => {
      seen.order.push("items");
      seen.changed.push(...items);
    },
    lockName: options.lockName,
    win,
    sessionWaitMs: options.sessionWaitMs,
    also,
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
  return { server, folderServer, lockServer, store, win, seen, hooks, controller, add };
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

// ------------------------------------------------------------ 폴더 목록을 함께 맞추기

const tableMissing = () => new RemoteError("setup", "데이터베이스 준비가 아직 끝나지 않았습니다", { status: 404, code: "PGRST205" });

test("폴더 목록: 항목 다음에 함께 맞추고, 받은 변경을 따로 알린다", async (t) => {
  const { server, folderServer, store, seen, controller, add } = await setup(t, { folders: true });
  await add("https://a.example/");
  await store.applyPlan(planCreate({ items: [], folders: [] }, { name: "읽을거리" }).plan);
  // 다른 기기가 올려 둔 폴더
  await folderServer.remote().push([{ id: "f0000000-0000-8000-8000-000000000001", path: "자연", sort_order: null, created_at: "2026-12-01T00:00:00.000Z", edited_at: "2026-12-01T00:00:00.000Z", deleted_at: null }]);

  const result = await controller.start();
  assert.deepEqual(result, { outcome: "done", stats: { pulled: 1, pushed: 1, failed: 0, trashed: 0 } }, "결과 숫자는 항목의 것이다");
  assert.equal(server.rows.size, 1);
  assert.deepEqual([...folderServer.rows.values()].map((row) => row.path).sort(), ["읽을거리", "자연"]);
  assert.deepEqual(controller.status.missing, []);
  assert.equal(controller.status.phase, "idle");
  assert.equal(controller.status.waiting, 0);
  assert.ok(seen.folders.some((row) => row.path === "자연"), "받은 폴더를 알린다");
  assert.ok(seen.changed.every((item) => "url" in item), "항목 알림에는 항목만 들어 있다");
  assert.equal(await store.folders.getMeta("ready"), true);
});

test("폴더 목록: 서버에 표가 아직 없으면 그것만 건너뛰고 항목은 평소대로 맞춘다", async (t) => {
  const { server, folderServer, store, win, controller } = await setup(t, { folders: true });
  folderServer.always = tableMissing();
  const item = createItem({ url: "https://a.example/", title: "a", folder: "개발" }).item;
  await store.putLocal([item]);
  assert.equal((await store.folders.getDirty()).length, 1, "항목을 넣은 폴더가 올릴 것으로 기다린다");

  const result = await controller.start();
  assert.equal(result.outcome, "done");
  assert.equal(server.rows.size, 1, "항목은 올라갔다");
  assert.equal(controller.status.phase, "idle");
  assert.deepEqual(controller.status.missing, ["folders"]);
  assert.equal(controller.status.waiting, 0, "표가 없는 동안 폴더의 '올릴 것'은 세지 않는다");
  assert.equal(controller.status.failed, 0);
  assert.equal((await store.folders.getDirty()).length, 1, "폴더 변경은 기기에 남아 있다");
  assert.equal(folderServer.rows.size, 0);

  // 표가 생기면(SQL 을 다시 실행하면) 다음 맞추기에서 올라간다
  folderServer.always = null;
  assert.equal((await controller.request()).outcome, "done");
  assert.deepEqual(controller.status.missing, []);
  assert.deepEqual([...folderServer.rows.values()].map((row) => row.path), ["개발"]);
  assert.equal((await store.folders.getDirty()).length, 0);
  assert.equal(await store.folders.getMeta("ready"), true);

  // 한 번 맞춘 뒤로는, 연결이 없을 때 만든 폴더도 '올릴 것'으로 센다
  win.navigator.onLine = false;
  await store.applyPlan(planCreate({ items: [], folders: [] }, { name: "새 폴더" }).plan);
  await controller.request();
  assert.equal(controller.status.phase, "offline");
  assert.equal(controller.status.waiting, 1);

  // 표가 다시 사라지면 다시 건너뛴다
  win.navigator.onLine = true;
  folderServer.always = tableMissing();
  assert.equal((await controller.request()).outcome, "done");
  assert.deepEqual(controller.status.missing, ["folders"]);
  assert.equal(controller.status.waiting, 0);
  assert.equal(await store.folders.getMeta("ready"), false);
});

test("폴더 목록: 표가 없는 동안에는 예전 폴더를 자동으로 등록하지 않는다", async (t) => {
  const { server, folderServer, store, controller } = await setup(t, { folders: true });
  // 옛 판의 앱이 올려 둔 항목 (폴더 줄 없음)
  await server.remote().push([toRow(createItem({ url: "https://old.example/", title: "옛 글", folder: "옛 폴더" }).item)]);
  folderServer.always = tableMissing();
  await controller.start();
  assert.equal((await store.all()).length, 1);
  assert.deepEqual(await store.folders.all(), [], "서버의 폴더 목록을 모르는 채로는 등록하지 않는다");

  folderServer.always = null;
  await controller.request();
  assert.deepEqual((await store.folders.all()).map((row) => [row.path, row.dirty]), [["옛 폴더", 0]]);
  assert.equal(folderServer.rows.size, 1);
});

test("폴더 목록: 표가 없는 것 말고 다른 문제는 맞추기 실패로 알리고 다시 시도한다", async (t) => {
  const { server, folderServer, controller, add } = await setup(t, { folders: true });
  await add("https://a.example/");
  folderServer.fail(new RemoteError("server", "서버에 문제가 생겼습니다", { status: 500 }));
  const result = await controller.start();
  assert.equal(result.outcome, "failed");
  assert.equal(controller.status.phase, "error");
  assert.deepEqual(controller.status.missing, []);
  assert.equal(server.rows.size, 1, "항목은 이미 올라갔다");
  assert.equal((await controller.request()).outcome, "done");
  assert.equal(controller.status.phase, "idle");
});

test("폴더 목록: 로그인 정보가 오래됐다는 답을 받으면 새로 받아 다시 맞춘다", async (t) => {
  const { folderServer, store, seen, controller } = await setup(t, { folders: true });
  await store.applyPlan(planCreate({ items: [], folders: [] }, { name: "읽을거리" }).plan);
  folderServer.fail(new RemoteError("auth", "로그인이 필요합니다", { status: 401 }));
  const result = await controller.start();
  assert.equal(result.outcome, "done");
  assert.equal(seen.refreshes, 1);
  assert.equal(folderServer.rows.size, 1);
});

test("폴더 목록: '전체 다시 맞추기'와 '다시 시도'가 폴더에도 적용된다", async (t) => {
  const { folderServer, store, controller } = await setup(t, { folders: true });
  await store.applyPlan(planCreate({ items: [], folders: [] }, { name: "읽을거리" }).plan);
  await controller.start();
  assert.equal(folderServer.rows.size, 1);

  // 서버가 거절한 폴더 줄은 '다시 시도'에서만 다시 올린다
  await store.applyPlan(planCreate({ items: [], folders: [] }, { name: "거절될 폴더" }).plan);
  folderServer.rejectRow = (row) => row.path === "거절될 폴더";
  await controller.request();
  assert.equal(controller.status.failed, 1);
  folderServer.rejectRow = null;
  await controller.request();
  assert.equal(folderServer.rows.size, 1, "보통의 맞추기는 거절된 것을 다시 올리지 않는다");
  await controller.request({ includeFailed: true });
  assert.equal(folderServer.rows.size, 2);
  assert.equal(controller.status.failed, 0);

  // 전체 다시 맞추기: 서버에 없는 폴더 줄은 지운 것으로 본다
  folderServer.rows.clear();
  await controller.request({ full: true });
  assert.ok((await store.folders.all()).every((row) => row.deletedAt), "서버에 없는 폴더 줄은 지운 것으로 표시된다");
});

// ------------------------------------------------------------ 폴더 잠금을 함께 맞추기
//
// 순서가 중요하다. 더 잠그는 변경(살아 있는 잠금 줄)은 항목보다 먼저, 푸는 변경은 항목보다 나중에 오간다.
// - 올릴 때: 서버는 자기가 아는 잠금만 지식창고에서 빼 주므로, 어느 순간에 보아도 서버의 모습이 "항목은 새 자리에
//   있는데 그 자리의 잠금은 아직 없다"여서는 안 된다.
// - 받을 때: 화면은 기기에 든 잠금만 가려 주므로, 어느 순간에 보아도 기기의 모습이 "잠근 폴더의 항목은 와 있는데
//   그 잠금은 아직 없다"여서는 안 된다.

/**
 * 요청이 올 때마다 적어 두고 알려 주는 서버.
 *   watch.trace   요청을 온 순서대로 적은 것: "items pull", "locks push +나만 -개인" (잠금을 올릴 때는 무엇을 올렸는지도)
 *   watch.before  있으면, 요청이 서버에 닿기 직전에 부르고 끝나기를 기다린다: (이름, 'pull' | 'push', 값)
 *                 값은 받기면 "이 번호 뒤부터", 올리기면 올리는 줄들
 *   watch.onPush  올린 것이 서버에 반영된 직후에 부른다: (이름)
 * server.plain() 은 적지도 알리지도 않는 창구다 (시험이 다른 기기인 척 서버에 바로 올릴 때 쓴다).
 */
function watchedServer(name, watch) {
  const server = new FakeServer();
  const make = server.remote.bind(server);
  server.plain = make;
  server.remote = () => {
    const remote = make();
    return {
      ...remote,
      async pull(afterRev, limit) {
        watch.trace.push(`${name} pull`);
        if (watch.before) await watch.before(name, "pull", afterRev);
        return remote.pull(afterRev, limit);
      },
      async push(rows) {
        watch.trace.push(`${name} push${name === "locks" ? lockMarks(rows) : ""}`);
        if (watch.before) await watch.before(name, "push", rows);
        const accepted = await remote.push(rows);
        watch.onPush(name);
        return accepted;
      },
    };
  };
  return server;
}

/** 항목·폴더 목록·잠금 서버 셋. log 에는 무언가 올라갈 때마다 그 순간 서버의 모습을 적는다. */
function watchedServers() {
  const log = [];
  const servers = {};
  const lockedOnServer = () => lockArea([...servers.lockServer.rows.values()].map(lockFromRow));
  /** 지금 서버에서, 잠긴 범위 밖에 놓인 항목의 폴더들 (지식창고가 가져갈 수 있는 것) */
  const exposed = () => {
    const area = lockedOnServer();
    return [...servers.server.rows.values()].filter((row) => !row.deleted_at && row.folder && !area.covers(row.folder)).map((row) => row.folder);
  };
  const watch = { trace: [], before: null, onPush: (name) => log.push({ name, locked: [...lockedOnServer().paths], exposed: exposed() }) };
  Object.assign(servers, { server: watchedServer("items", watch), folderServer: watchedServer("folders", watch), lockServer: watchedServer("locks", watch) });
  return { servers, log, watch, trace: watch.trace };
}

/** 그 요청("items pull" 같은 것)이 처음 올 때 한 번, 서버에 닿기 직전에 일을 시킨다 */
function once(watch, at, work) {
  watch.before = async (name, kind, value) => {
    if (`${name} ${kind}` !== at) return;
    watch.before = null;
    await work(value);
  };
}

/** 같은 요청이 잇달아 온 것은 하나로 적는다 (받기는 "더 없다"는 답이 올 때까지 되묻는다) */
const steps = (trace) => trace.filter((entry, index) => entry !== trace[index - 1]);

/** 지금 이 기기에서, 잠긴 범위 밖에 놓인 항목의 폴더들 (잠금을 열지 않아도 화면에 보이는 것) */
async function exposedOn(store) {
  const area = lockArea(await store.locks.all());
  const folders = (await store.all()).filter((item) => !item.deletedAt && item.folder && !area.covers(item.folder)).map((item) => item.folder);
  return [...new Set(folders)].sort();
}

/** 지금 이 기기의 폴더 목록에서, 잠긴 범위 밖에 놓인 폴더들 (이름이 그대로 보이는 것) */
async function bareOn(store) {
  const area = lockArea(await store.locks.all());
  return [...liveFolders(await store.folders.all()).keys()].filter((path) => !area.covers(path)).sort();
}

test("폴더 잠금: 서버에 잠금 표가 아직 없으면 그것만 건너뛰고, 항목과 폴더 목록은 평소대로 맞춘다", async (t) => {
  const { server, folderServer, lockServer, store, win, seen, controller } = await setup(t, { folders: true, locks: true });
  lockServer.always = tableMissing();
  const item = createItem({ url: "https://a.example/", title: "a", folder: "개인" }).item;
  const secret = await makeVerifier("1234", { iterations: 1000 });
  await store.applyPlan({ newItems: [item], locks: [{ op: "pin", secret }, { op: "lock", path: "개인" }] });
  assert.equal((await store.locks.getDirty()).length, 2);

  const result = await controller.start();
  assert.equal(result.outcome, "done");
  assert.equal(server.rows.size, 1, "항목은 올라갔다");
  assert.deepEqual([...folderServer.rows.values()].map((row) => row.path), ["개인"], "폴더 목록도 올라갔다");
  assert.equal(lockServer.rows.size, 0);
  assert.equal(controller.status.phase, "idle");
  assert.deepEqual(controller.status.missing, ["locks"]);
  assert.deepEqual(seen.statuses.at(-1).missing, ["locks"], "화면에도 그렇게 알린다");
  assert.equal(controller.status.waiting, 0, "표가 없는 동안 잠금의 '올릴 것'은 세지 않는다");
  assert.equal(controller.status.failed, 0);
  assert.equal((await store.locks.getDirty()).length, 2, "잠금 변경은 기기에 남아 있다");
  assert.deepEqual(lockArea(await store.locks.all()).paths, ["개인"], "이 기기에서는 잠겨 있다");
  assert.equal(await store.locks.getMeta("ready"), undefined);

  // 표가 생기면(SQL 을 다시 실행하면) 다음 맞추기에서 올라간다
  lockServer.always = null;
  assert.equal((await controller.request()).outcome, "done");
  assert.deepEqual(controller.status.missing, []);
  assert.deepEqual([...lockServer.rows.values()].map((row) => [row.kind, row.path]).sort(), [["folder", "개인"], ["pin", ""]]);
  assert.equal((await store.locks.getDirty()).length, 0);
  assert.equal(await store.locks.getMeta("ready"), true);

  // 한 번 맞춘 뒤로는, 연결이 없을 때 바꾼 잠금도 '올릴 것'으로 센다
  win.navigator.onLine = false;
  await store.applyPlan({ locks: [{ op: "lock", path: "일" }] });
  await controller.request();
  assert.equal(controller.status.phase, "offline");
  assert.equal(controller.status.waiting, 1);

  // 폴더 표와 잠금 표가 둘 다 없으면 둘 다 건너뛴다 (예전 SQL 만 실행해 둔 서버)
  win.navigator.onLine = true;
  folderServer.always = tableMissing();
  lockServer.always = tableMissing();
  assert.equal((await controller.request()).outcome, "done");
  assert.deepEqual(controller.status.missing, ["folders", "locks"]);
  assert.equal(controller.status.waiting, 0);
});

test("폴더 잠금: 잠금을 먼저 받지 못하면(표가 없는 것 말고 다른 문제) 항목도 받지 않고, 실패로 알린 뒤 다시 시도한다", async (t) => {
  const { servers, trace } = watchedServers();
  const { lockServer } = servers;
  const one = await setup(t, { folders: true, locks: true, servers });
  const item = createItem({ url: "https://a.example/", title: "잠근 폴더의 글", folder: "개인" }).item;
  await one.store.applyPlan({ newItems: [item], locks: [{ op: "lock", path: "개인" }] });
  assert.equal((await one.controller.start()).outcome, "done");

  // 새 기기: 잠금을 받는 요청(맞출 때마다 가장 먼저 가는 요청)이 실패한다
  const two = await setup(t, { folders: true, locks: true, servers });
  for (const error of [new RemoteError("server", "서버에 문제가 생겼습니다", { status: 500 }), new RemoteError("network", "서버에 연결하지 못했습니다")]) {
    trace.length = 0;
    lockServer.fail(error);
    const result = await two.controller.request();
    assert.equal(result.outcome, "failed");
    assert.equal(two.controller.status.phase, error.kind === "network" ? "offline" : "error");
    assert.deepEqual(two.controller.status.missing, [], "표가 없는 것과는 다르게 다룬다");
    assert.deepEqual(trace, ["locks pull"], "잠금을 받지 못했으면 항목은 묻지도 않는다");
    assert.equal((await two.store.all()).length, 0, "잠근 폴더의 글이 잠금 없이 이 기기에 들어오지 않는다");
  }

  // 로그인 정보가 오래돼 거절당한 것이면, 새로 받아 처음부터 다시 한다
  trace.length = 0;
  lockServer.fail(new RemoteError("auth", "로그인이 필요합니다", { status: 401 }));
  assert.equal((await two.controller.request()).outcome, "done");
  assert.equal(two.seen.refreshes, 1);
  assert.deepEqual(steps(trace).slice(0, 2), ["locks pull", "items pull"]);
  assert.equal(two.controller.status.phase, "idle");
  assert.equal((await two.store.all()).length, 1);
  assert.deepEqual(await exposedOn(two.store), []);
});

test("폴더 잠금: 제 차례의 맞추기에서 생긴 문제(표가 없는 것 말고)도 실패로 알리고 다시 시도한다", async (t) => {
  const { servers, watch } = watchedServers();
  const { server, lockServer, store, controller, add } = await setup(t, { folders: true, locks: true, servers });
  await add("https://a.example/");
  assert.equal((await controller.start()).outcome, "done");

  // 올릴 항목이 없을 때: 잠금은 제 차례(항목과 폴더 목록 다음)에 올라간다. 먼저 받기는 지나가고, 거기서 실패한다.
  await store.applyPlan({ locks: [{ op: "lock", path: "개인" }] });
  once(watch, "folders pull", () => lockServer.fail(new RemoteError("server", "서버에 문제가 생겼습니다", { status: 500 })));
  const result = await controller.request();
  assert.equal(result.outcome, "failed");
  assert.equal(controller.status.phase, "error");
  assert.deepEqual(controller.status.missing, []);
  assert.equal(server.rows.size, 1, "항목은 그대로다");
  assert.equal(lockServer.rows.size, 0);
  assert.equal(controller.status.waiting, 1, "잠금 변경이 '올릴 것'으로 남아 있다");
  assert.equal((await controller.request()).outcome, "done");
  assert.equal(lockServer.rows.size, 1);
  assert.equal(controller.status.phase, "idle");
});

test("폴더 잠금: 새로 잠근 폴더의 잠금은 그 폴더의 항목보다 먼저 올라간다", async (t) => {
  const { servers, log } = watchedServers();
  const { store, controller, seen } = await setup(t, { folders: true, locks: true, servers });
  // 연결이 없는 동안 폴더를 잠그고 그 안에 글을 넣은 것과 같다: 아직 아무것도 올라가지 않았다
  const secret = await makeVerifier("482913", { iterations: 1000 });
  const item = createItem({ url: "https://a.example/", title: "잠근 폴더의 글", folder: "개인/사진", isReading: true }).item;
  await store.applyPlan({ newItems: [item], locks: [{ op: "pin", secret }, { op: "lock", path: "개인" }] });

  assert.equal((await controller.start()).outcome, "done");
  assert.deepEqual(log.map((entry) => entry.name), ["locks", "items", "folders"], "잠금이 가장 먼저 올라가고, 뒤에서 다시 올리지 않는다");
  assert.deepEqual(log.map((entry) => entry.exposed), [[], [], []], "서버에서 그 글이 잠기지 않은 채 놓인 순간이 없다");
  assert.deepEqual(log[0].locked, ["개인"]);
  assert.equal(servers.lockServer.rows.size, 2, "잠금 번호의 확인값도 잠금과 함께 올라간다");
  assert.equal(servers.lockServer.calls.push, 1);
  assert.deepEqual(seen.locks.filter((row) => !row.dirty).map((row) => row.kind).sort(), ["folder", "pin"], "먼저 올린 줄이 올라갔다고 알린다");
  assert.deepEqual(await store.locks.countPending(), { waiting: 0, failed: 0 });
  assert.equal(controller.status.waiting, 0);
});

test("폴더 잠금: 잠근 폴더의 이름을 바꾸면 새 이름의 잠금 → 항목 → 옛 이름의 잠금 풀기 순서로 올라간다", async (t) => {
  const { servers, log } = watchedServers();
  const { store, controller } = await setup(t, { folders: true, locks: true, servers });
  const items = ["개인", "개인/사진", "일"].map((folder, n) => createItem({ url: `https://a.example/${n}`, title: folder, folder, isReading: true }).item);
  await store.applyPlan({ newItems: items, locks: [{ op: "lock", path: "개인" }, { op: "lock", path: "개인/사진" }] });
  assert.equal((await controller.start()).outcome, "done");
  assert.ok(log.every((entry) => entry.exposed.every((folder) => folder === "일")));

  log.length = 0;
  const state = { items: await store.all(), folders: await store.folders.all() };
  await store.applyPlan(planRename(state, { path: "개인", name: "나만" }).plan);
  assert.equal((await controller.request()).outcome, "done");
  assert.deepEqual(
    log.map((entry) => [entry.name, entry.locked]),
    [
      // 새 이름을 먼저 잠근다. 항목이 옮겨 가는 동안에는 옛 이름과 새 이름이 모두 잠겨 있다.
      ["locks", ["개인", "개인/사진", "나만", "나만/사진"]],
      ["items", ["개인", "개인/사진", "나만", "나만/사진"]],
      ["folders", ["개인", "개인/사진", "나만", "나만/사진"]],
      // 항목이 다 옮겨 간 뒤에야 옛 이름의 잠금을 푼다
      ["locks", ["나만", "나만/사진"]],
    ],
  );
  assert.ok(log.every((entry) => entry.exposed.every((folder) => folder === "일")), "옮겨 가는 글이 잠기지 않은 채 서버에 놓인 순간이 없다");
  assert.deepEqual([...servers.server.rows.values()].map((row) => row.folder).sort(), ["나만", "나만/사진", "일"]);
  assert.deepEqual(await store.locks.countPending(), { waiting: 0, failed: 0 });

  // 푸는 것만 있을 때는 먼저 올리지 않는다: 항목 다음, 제 차례에 올라간다
  log.length = 0;
  const extra = createItem({ url: "https://a.example/new", title: "새 글", folder: "일" }).item;
  await store.applyPlan({ newItems: [extra], locks: [{ op: "unlock", path: "나만/사진" }] });
  assert.equal((await controller.request()).outcome, "done");
  assert.deepEqual(log.map((entry) => [entry.name, entry.locked]), [["items", ["나만", "나만/사진"]], ["locks", ["나만"]]]);
});

test("폴더 잠금: 잠금을 먼저 올리지 못하면 그 폴더의 항목도 올리지 않고, 다음 시도에 함께 올린다", async (t) => {
  const { servers, log, watch } = watchedServers();
  const { server, lockServer, store, controller } = await setup(t, { folders: true, locks: true, servers });
  const item = createItem({ url: "https://a.example/", title: "잠근 폴더의 글", folder: "개인", isReading: true }).item;
  await store.applyPlan({ newItems: [item], locks: [{ op: "lock", path: "개인" }] });

  for (const error of [new RemoteError("server", "서버에 문제가 생겼습니다", { status: 500 }), new RemoteError("network", "서버에 연결하지 못했습니다")]) {
    // 먼저 받기는 지나가고, 항목을 올리기 직전의 '먼저 올리기'가 실패한다
    once(watch, "items pull", () => lockServer.fail(error));
    const result = await controller.request();
    assert.equal(result.outcome, "failed");
    assert.equal(controller.status.phase, error.kind === "network" ? "offline" : "error");
    assert.equal(server.rows.size, 0, "잠근 것을 서버가 모르는 채로 그 글만 올라가지 않는다");
    assert.equal(lockServer.rows.size, 0);
    assert.deepEqual(await store.countPending(), { waiting: 1, failed: 0 }, "글은 '올릴 것'으로 남아 있다");
  }
  assert.equal((await controller.request()).outcome, "done");
  assert.deepEqual(log.map((entry) => [entry.name, entry.exposed]), [["locks", []], ["items", []], ["folders", []]]);
  assert.equal(controller.status.phase, "idle");
  assert.equal(controller.status.waiting, 0);
});

test("폴더 잠금: 서버가 받지 않아 거절된 잠금 줄은 '다시 시도'할 때만 먼저 올려 본다", async (t) => {
  const { servers, log } = watchedServers();
  const { store, controller } = await setup(t, { folders: true, locks: true, servers });
  await store.applyPlan({ locks: [{ op: "lock", path: "개인" }] });
  const [row] = await store.locks.all();
  assert.equal(row.id, lockId("user-1", "folder", "개인"));
  await store.locks.markFailed(row, "서버가 이 잠금 설정을 받지 않았습니다");

  await store.applyPlan({ newItems: [createItem({ url: "https://a.example/1", title: "a", folder: "개인" }).item] });
  assert.equal((await controller.start()).outcome, "done");
  assert.deepEqual(log.map((entry) => entry.name), ["items", "folders"], "거절된 줄은 평소에는 다시 보내지 않는다");

  log.length = 0;
  await store.applyPlan({ newItems: [createItem({ url: "https://a.example/2", title: "b", folder: "개인" }).item] });
  assert.equal((await controller.request({ includeFailed: true })).outcome, "done");
  assert.deepEqual(log.map((entry) => entry.name), ["locks", "items"]);
  assert.deepEqual(log.at(-1).exposed, []);
});

test("폴더 잠금: 한 번 맞출 때의 순서 — 잠금을 가장 먼저 받고, 더 잠그는 것은 항목보다 먼저, 푸는 것은 맨 나중에 올린다", async (t) => {
  const { servers, trace } = watchedServers();
  const { store, controller } = await setup(t, { folders: true, locks: true, servers });
  const items = ["개인", "개인/사진"].map((folder, n) => createItem({ url: `https://a.example/${n}`, title: folder, folder }).item);
  await store.applyPlan({ newItems: items, locks: [{ op: "lock", path: "개인" }] });
  assert.equal((await controller.start()).outcome, "done");

  // 잠근 폴더의 이름을 바꾼다: 새 이름의 잠금(더 잠그는 것), 옮겨 갈 항목, 옛 이름을 푼 줄(푸는 것)이 올릴 것으로 남는다
  trace.length = 0;
  const state = { items: await store.all(), folders: await store.folders.all() };
  await store.applyPlan(planRename(state, { path: "개인", name: "나만" }).plan);
  assert.equal((await controller.request()).outcome, "done");
  assert.deepEqual(steps(trace), [
    "locks pull", // 먼저 받기
    "items pull",
    "locks push +나만", // 먼저 올리기: 살아 있는 줄만
    "items push",
    "items pull",
    "folders pull",
    "folders push",
    "folders pull",
    "locks pull", // 잠금의 제 차례
    "locks push -개인", // 푼 줄은 항목이 다 옮겨 간 뒤에
    "locks pull",
  ]);

  // 바뀐 것이 없을 때: 표마다 한 번씩 묻고, 잠금 표에는 먼저 받기까지 두 번 묻는다
  trace.length = 0;
  assert.equal((await controller.request()).outcome, "done");
  assert.deepEqual(trace, ["locks pull", "items pull", "folders pull", "locks pull"]);
});

test("폴더 잠금: 새 기기에서는 잠금과 잠금 번호가 어떤 항목보다도 먼저 도착한다", async (t) => {
  const { servers, watch } = watchedServers();
  const one = await setup(t, { folders: true, locks: true, servers });
  const secret = await makeVerifier("482913", { iterations: 1000 });
  const items = ["개인", "개인/사진", "일"].map((folder, n) => createItem({ url: `https://a.example/${n}`, title: folder, folder }).item);
  await one.store.applyPlan({ newItems: items, locks: [{ op: "pin", secret }, { op: "lock", path: "개인" }, { op: "lock", path: "옛것" }] });
  assert.equal((await one.controller.start()).outcome, "done");
  await one.store.applyPlan({ locks: [{ op: "unlock", path: "옛것" }] });
  assert.equal((await one.controller.request()).outcome, "done");

  // 새 기기가 서버에 무언가 물을 때마다, 그 순간 이 기기의 모습을 적어 둔다
  const two = await setup(t, { folders: true, locks: true, servers });
  const shots = [];
  watch.before = async (name, kind) => {
    const locks = await two.store.locks.all();
    shots.push({ at: `${name} ${kind}`, items: (await two.store.all()).length, locked: lockArea(locks).paths, pin: pinOf(locks), exposed: await exposedOn(two.store) });
  };
  assert.equal((await two.controller.start()).outcome, "done");
  watch.before = null;

  // 화면에 알린 순서: 잠금(잠근 폴더와 잠금 번호)이 가장 먼저, 항목은 그다음. 푼 잠금은 맨 나중에 제 차례에 온다.
  assert.equal(two.seen.order[0], "locks +pin +개인");
  assert.equal(two.seen.order[1], "items");
  assert.equal(two.seen.order.at(-1), "locks -옛것");
  // 항목을 처음 받으러 갈 때 이 기기는 이미 잠겨 있다
  const firstItems = shots.find((shot) => shot.at === "items pull");
  assert.deepEqual([firstItems.items, firstItems.locked, firstItems.pin], [0, ["개인"], secret]);
  assert.ok(shots.some((shot) => shot.items > 0), "받는 도중의 모습도 보았다");
  assert.ok(shots.every((shot) => shot.exposed.every((folder) => folder === "일")), "잠근 폴더의 글이 잠기지 않은 채 놓인 순간이 없다");
  assert.deepEqual(await exposedOn(two.store), ["일"]);
  assert.equal((await two.store.all()).length, 3);
});

test("폴더 잠금: 다른 기기가 잠근 폴더의 이름을 바꿔도, 받는 동안 그 안의 글이 잠기지 않은 채 놓이는 순간이 없다", async (t) => {
  const { servers, watch } = watchedServers();
  const one = await setup(t, { folders: true, locks: true, servers });
  const two = await setup(t, { folders: true, locks: true, servers });
  const items = ["개인", "개인/사진", "일"].map((folder, n) => createItem({ url: `https://a.example/${n}`, title: folder, folder }).item);
  await one.store.applyPlan({ newItems: items, locks: [{ op: "lock", path: "개인" }, { op: "lock", path: "개인/사진" }] });
  assert.equal((await one.controller.start()).outcome, "done");
  assert.equal((await two.controller.start()).outcome, "done");
  const state = { items: await one.store.all(), folders: await one.store.folders.all() };
  await one.store.applyPlan(planRename(state, { path: "개인", name: "나만" }).plan);
  assert.equal((await one.controller.request()).outcome, "done");
  const lockedOn = async (store) => lockArea(await store.locks.all()).paths;

  // 잠금만 받고 끊긴다 (항목을 받지 못했다): 글은 아직 옛 이름의 폴더에 있고, 그 폴더는 잠긴 그대로다.
  // 옛 이름을 푼 줄까지 먼저 받았다면 여기서 글이 드러난 채로, 다음에 맞출 때까지 남는다.
  once(watch, "items pull", () => servers.server.fail(new RemoteError("network", "서버에 연결하지 못했습니다")));
  assert.equal((await two.controller.request()).outcome, "failed");
  assert.deepEqual(await lockedOn(two.store), ["개인", "개인/사진", "나만", "나만/사진"], "새 이름의 잠금만 먼저 받았다");
  assert.deepEqual((await two.store.all()).map((item) => item.folder).sort(), ["개인", "개인/사진", "일"]);
  assert.deepEqual(await exposedOn(two.store), ["일"]);

  // 이어서 끝까지 맞춘다. 서버에 무언가 물을 때마다 그 순간 이 기기의 모습을 적어 둔다.
  const shots = [];
  watch.before = async (name, kind) => {
    shots.push({ at: `${name} ${kind}`, locked: await lockedOn(two.store), exposed: await exposedOn(two.store), bare: await bareOn(two.store) });
  };
  two.seen.order.length = 0;
  assert.equal((await two.controller.request()).outcome, "done");
  watch.before = null;
  assert.ok(shots.length >= 4);
  assert.ok(shots.every((shot) => shot.exposed.every((folder) => folder === "일")), "옮겨 오는 글이 잠기지 않은 채 놓인 순간이 없다");
  // 폴더 목록도 그렇다: 옛 이름의 폴더 줄이 지워진 다음에야 옛 이름의 잠금이 풀린다 (잠금이 폴더 목록 다음 차례인 까닭).
  // 순서가 반대면 가려져 있던 아래 폴더('개인/사진')가 잠깐 잠기지 않은 빈 폴더로 보인다.
  assert.deepEqual([...new Set(shots.flatMap((shot) => shot.bare))], ["일"]);
  assert.deepEqual(await bareOn(two.store), ["일"]);
  // 옛 이름을 푼 줄은 항목과 폴더 목록이 다 옮겨 온 뒤, 맨 나중에 온다
  assert.equal(two.seen.order.at(-1), "locks -개인 -개인/사진");
  assert.ok(two.seen.order.indexOf("items") !== -1 && two.seen.order.lastIndexOf("items") < two.seen.order.length - 1);
  assert.ok(two.seen.order.lastIndexOf("folders") < two.seen.order.length - 1);
  assert.deepEqual(await lockedOn(two.store), ["나만", "나만/사진"]);
  assert.deepEqual((await two.store.all()).map((item) => item.folder).sort(), ["나만", "나만/사진", "일"]);
  assert.deepEqual(await exposedOn(two.store), ["일"]);
});

test("폴더 잠금: 표가 없는 서버에는 맞출 때마다 요청이 하나만 간다. 표가 생기면 제 차례에 알아보고, 다음부터 다시 먼저 주고받는다", async (t) => {
  const { servers, trace } = watchedServers();
  const { server, lockServer, store, controller } = await setup(t, { folders: true, locks: true, servers });
  lockServer.always = tableMissing();
  const add = (n) => store.applyPlan({ newItems: [createItem({ url: `https://a.example/${n}`, title: `글 ${n}`, folder: "개인" }).item] });
  const toLocks = () => trace.filter((entry) => entry.startsWith("locks"));
  await store.applyPlan({ locks: [{ op: "lock", path: "개인" }] });
  await add(1);

  // 처음: 먼저 받으려다 표가 없음을 알고(문제로 치지 않는다) 먼저 올리기는 건너뛴다. 제 차례에 한 번 더 확인해 알린다.
  assert.equal((await controller.start()).outcome, "done");
  assert.equal(trace[0], "locks pull");
  assert.deepEqual(toLocks(), ["locks pull", "locks pull"]);
  assert.equal(server.rows.size, 1, "항목은 평소대로 맞춘다");
  assert.equal(controller.status.phase, "idle");
  assert.deepEqual(controller.status.missing, ["locks"]);

  // 그다음부터: 올릴 잠금과 항목이 있어도 잠금 표에는 제 차례의 요청 하나만 간다
  trace.length = 0;
  await add(2);
  assert.equal((await controller.request()).outcome, "done");
  assert.deepEqual(toLocks(), ["locks pull"]);
  assert.equal(trace.at(-1), "locks pull", "그 하나는 맨 뒤, 제 차례의 것이다");
  assert.equal(server.rows.size, 2);
  assert.deepEqual(controller.status.missing, ["locks"]);

  // 표가 생겼다 (SQL 을 다시 실행했다): 제 차례에 알아보고 잠금을 올린다
  lockServer.always = null;
  trace.length = 0;
  await add(3);
  assert.equal((await controller.request()).outcome, "done");
  assert.equal(trace[0], "items pull", "표가 없는 줄 알고 있는 동안에는 먼저 묻지 않는다");
  assert.deepEqual(steps(toLocks()), ["locks pull", "locks push +개인", "locks pull"]);
  assert.deepEqual(controller.status.missing, []);
  assert.equal(lockServer.rows.size, 1);

  // 그다음부터는 다시 잠금을 가장 먼저 받고, 더 잠그는 변경을 항목보다 먼저 올린다
  trace.length = 0;
  await store.applyPlan({ locks: [{ op: "lock", path: "일" }] });
  await add(4);
  assert.equal((await controller.request()).outcome, "done");
  assert.deepEqual(steps(trace).slice(0, 4), ["locks pull", "items pull", "locks push +일", "items push"]);
});

test("폴더 잠금: 먼저 받기는 '어디까지 받았는지'를 올리지 않는다. 제 차례의 받기가 같은 자리에서 다시 받아, 두 번 적히는 줄도 빠지는 줄도 없다", async (t) => {
  const { servers, watch } = watchedServers();
  const { lockServer } = servers;
  const one = await setup(t, { folders: true, locks: true, servers });
  const secret = await makeVerifier("482913", { iterations: 1000 });
  const item = createItem({ url: "https://a.example/", title: "잠근 폴더의 글", folder: "개인" }).item;
  await one.store.applyPlan({ newItems: [item], locks: [{ op: "pin", secret }, { op: "lock", path: "개인" }, { op: "lock", path: "옛것" }] });
  assert.equal((await one.controller.start()).outcome, "done");
  await one.store.applyPlan({ locks: [{ op: "unlock", path: "옛것" }] });
  assert.equal((await one.controller.request()).outcome, "done");
  const top = Math.max(...[...lockServer.rows.values()].map((row) => row.rev));

  // 새 기기. 잠금 표에 "이 번호 뒤부터 달라"고 한 번호들을 적어 둔다.
  const two = await setup(t, { folders: true, locks: true, servers });
  const asked = [];
  let cursorBeforeItems = "아직";
  let late = null;
  watch.before = async (name, kind, value) => {
    if (name === "locks" && kind === "pull") asked.push(value);
    if (name !== "items" || late) return;
    // 먼저 받기가 끝나고 항목을 받기 직전이다
    cursorBeforeItems = await two.store.locks.getMeta("cursor");
    // 바로 이때 다른 기기가 폴더 하나를 더 잠근다 (먼저 받기와 제 차례 사이에 서버에 올라온 줄)
    late = createLock({ id: lockId("user-1", "folder", "늦게"), kind: "folder", path: "늦게" });
    await lockServer.plain().push([lockToRow(late)]);
  };
  assert.equal((await two.controller.start()).outcome, "done");
  assert.deepEqual(asked, [0, top, 0, top + 1], "제 차례의 받기도 먼저 받기가 시작한 자리(처음)에서 시작한다");
  assert.equal(cursorBeforeItems, undefined, "먼저 받기는 어디까지 받았는지를 적지 않는다");
  assert.equal(await two.store.locks.getMeta("cursor"), top + 1);
  // 줄마다 한 번씩만 적고 알렸다: 살아 있는 줄은 먼저, 푼 줄과 그 사이에 올라온 줄은 제 차례에
  assert.deepEqual(two.seen.order.filter((entry) => entry.startsWith("locks")), ["locks +pin +개인", "locks +늦게 -옛것"]);
  assert.deepEqual(two.seen.locks.map((row) => row.id).sort(), [...lockServer.rows.keys()].sort());
  assert.deepEqual(lockArea(await two.store.locks.all()).paths, ["개인", "늦게"]);
  assert.equal(pinOf(await two.store.locks.all()), secret);

  // 다음부터는 받은 데서 이어 받는다 (먼저 받기도, 제 차례도). 새로 적는 줄은 없다.
  asked.length = 0;
  two.seen.locks.length = 0;
  assert.equal((await two.controller.request()).outcome, "done");
  assert.deepEqual(asked, [top + 1, top + 1]);
  assert.deepEqual(two.seen.locks, []);

  // '전체 다시 맞추기'여도 먼저 받기는 새 줄만 받는다. 처음부터 다시 받는 일은 제 차례에 한다.
  asked.length = 0;
  assert.equal((await two.controller.request({ full: true })).outcome, "done");
  assert.deepEqual(asked, [top + 1, 0, top + 1]);
  watch.before = null;
});

test("폴더 잠금: 잠금을 먼저 받는 도중에 멈추면(로그아웃) 그 뒤로는 서버에 묻지 않는다", async (t) => {
  const { servers, watch, trace } = watchedServers();
  const one = await setup(t, { folders: true, locks: true, servers });
  const item = createItem({ url: "https://a.example/", title: "잠근 폴더의 글", folder: "개인" }).item;
  await one.store.applyPlan({ newItems: [item], locks: [{ op: "lock", path: "개인" }] });
  assert.equal((await one.controller.start()).outcome, "done");

  // 새 기기. 먼저 받을 것이 둘이다 (잠금, 그리고 시험이 만든 것 하나). 첫 번째를 받는 도중에 멈춘다.
  const moreServer = watchedServer("more", watch);
  const more = (store) => [{ name: "more", store: store.folders, remote: moreServer.remote(), codec: { ...FOLDER_CODEC, goesFirst: () => true } }];
  const two = await setup(t, { locks: true, servers, more });
  trace.length = 0;
  once(watch, "locks pull", () => two.controller.stop());
  assert.deepEqual(await two.controller.start(), { outcome: "stopped", stats: null });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(steps(trace), ["locks pull"], "하던 받기만 마치고, 다음 것도 항목도 묻지 않는다");
  assert.deepEqual(two.seen.order, [], "멈춘 뒤에는 화면에 알리지 않는다");
  assert.equal((await two.store.all()).length, 0);

  // 멈추지 않았다면: 먼저 받을 것들을 차례로 받고 나서 항목을 받는다
  const three = await setup(t, { locks: true, servers, more });
  trace.length = 0;
  assert.equal((await three.controller.start()).outcome, "done");
  assert.deepEqual(steps(trace).slice(0, 3), ["locks pull", "more pull", "items pull"]);
});

test("폴더 잠금: 표가 있으면 두 기기의 잠금과 잠금 번호가 서버를 거쳐 오간다", async (t) => {
  const one = await setup(t, { folders: true, locks: true });
  const two = await setup(t, { folders: true, locks: true, servers: one });
  const secret = await makeVerifier("482913", { iterations: 1000 });
  const item = createItem({ url: "https://a.example/", title: "a", folder: "개인/사진" }).item;
  await one.store.applyPlan({ newItems: [item], locks: [{ op: "pin", secret }, { op: "lock", path: "개인" }] });

  assert.equal((await one.controller.start()).outcome, "done");
  assert.equal(one.lockServer.rows.size, 2);
  assert.deepEqual(one.controller.status.missing, []);
  assert.equal(one.controller.status.waiting, 0);

  // 다른 기기가 받는다
  assert.equal((await two.controller.start()).outcome, "done");
  assert.deepEqual(lockArea(await two.store.locks.all()).paths, ["개인"]);
  assert.equal(pinOf(await two.store.locks.all()), secret);
  assert.deepEqual(two.seen.locks.map((row) => row.kind).sort(), ["folder", "pin"], "받은 잠금을 따로 알린다");
  assert.ok(two.seen.changed.every((row) => "url" in row), "항목 알림에는 항목만 들어 있다");
  assert.ok(two.seen.folders.every((row) => "sortOrder" in row), "폴더 알림에는 폴더 줄만 들어 있다");

  // 다른 기기에서 잠근 폴더의 이름을 바꾸고 다른 폴더를 더 잠근다: 처음 기기에 그대로 나타난다
  const state = { items: await two.store.all(), folders: await two.store.folders.all() };
  await two.store.applyPlan(planRename(state, { path: "개인", name: "나만" }).plan);
  await two.store.applyPlan({ locks: [{ op: "lock", path: "일" }] });
  assert.equal((await two.controller.request()).outcome, "done");
  one.seen.locks.length = 0;
  assert.equal((await one.controller.request()).outcome, "done");
  assert.deepEqual(lockArea(await one.store.locks.all()).paths, ["나만", "일"]);
  assert.equal((await one.store.get(item.id)).folder, "나만/사진");
  assert.equal(lockArea(await one.store.locks.all()).covers((await one.store.get(item.id)).folder), true);
  assert.ok(one.seen.locks.length >= 3, "옛 이름의 잠금이 풀린 것, 새 이름의 잠금, 새로 잠근 폴더를 알린다");

  // 처음 기기에서 푼 것도 전해진다
  await one.store.applyPlan({ locks: [{ op: "unlock", path: "일" }] });
  await one.controller.request();
  await two.controller.request();
  assert.deepEqual(lockArea(await two.store.locks.all()).paths, ["나만"]);
  for (const store of [one.store, two.store]) assert.deepEqual(await store.locks.countPending(), { waiting: 0, failed: 0 });
});

test("폴더 잠금: '전체 다시 맞추기'에서도 서버에 없는 잠금을 풀지 않고 다시 올린다", async (t) => {
  const { folderServer, lockServer, store, controller } = await setup(t, { folders: true, locks: true });
  await store.applyPlan({ folders: [{ op: "ensure", path: "개인" }], locks: [{ op: "lock", path: "개인" }] });
  await controller.start();
  assert.equal(lockServer.rows.size, 1);

  folderServer.rows.clear();
  lockServer.rows.clear();
  assert.equal((await controller.request({ full: true })).outcome, "done");
  assert.ok((await store.folders.all()).every((row) => row.deletedAt), "폴더 줄은 지운 것으로 본다 (예전 그대로)");
  assert.deepEqual(lockArea(await store.locks.all()).paths, ["개인"], "잠금은 남는다");
  assert.equal(lockServer.rows.size, 1, "서버에 다시 올라갔다");
  assert.equal(controller.status.waiting, 0);
});
