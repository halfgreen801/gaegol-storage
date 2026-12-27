import assert from "node:assert/strict";
import test from "node:test";

import { IDBFactory } from "fake-indexeddb";

import { createDeviceKv } from "../../js/core/device-kv.js";

/** 진짜 보관함을 감싸서, 정해 둔 종류의 일(readonly / readwrite)만 실패하게 만든다 */
function flaky(idb, shouldFail) {
  return {
    open(name, version) {
      const request = idb.open(name, version);
      const wrapped = {};
      request.onupgradeneeded = () => {
        wrapped.result = request.result;
        wrapped.onupgradeneeded?.();
      };
      request.onsuccess = () => {
        const db = request.result;
        wrapped.result = {
          close: () => db.close(),
          transaction(store, mode) {
            if (shouldFail(mode)) throw new DOMException("일부러 낸 실패", "QuotaExceededError");
            return db.transaction(store, mode);
          },
        };
        wrapped.onsuccess();
      };
      request.onerror = () => wrapped.onerror?.();
      return wrapped;
    },
  };
}

test("넣고, 꺼내고, 지운다. 다른 창(같은 보관함)에서도 보인다", async () => {
  const idb = new IDBFactory();
  const one = createDeviceKv({ idb });
  const two = createDeviceKv({ idb });
  assert.equal(await one.getItem("없는 것"), null);
  await one.setItem("로그인", '{"token":"abc"}');
  assert.equal(await one.getItem("로그인"), '{"token":"abc"}');
  assert.equal(await two.getItem("로그인"), '{"token":"abc"}', "다른 창에서도 읽힌다");
  assert.equal(await two.removeItem("로그인"), true);
  assert.equal(await one.getItem("로그인"), null, "다른 창에서 지우면 이 창에서도 없다");
  assert.equal(await one.removeItem("없는 것"), true);
});

test("IndexedDB 를 쓸 수 없어도 실패하지 않고, 화면이 열려 있는 동안은 기억한다", async () => {
  const none = createDeviceKv({ idb: null });
  await none.setItem("로그인", "값");
  assert.equal(await none.getItem("로그인"), "값");
  assert.equal(await none.removeItem("로그인"), true, "어디에도 적힌 적이 없으니 남은 것도 없다");
  assert.equal(await none.getItem("로그인"), null);

  const throwing = createDeviceKv({
    idb: {
      open() {
        throw new Error("SecurityError");
      },
    },
  });
  await throwing.setItem("로그인", "값");
  assert.equal(await throwing.getItem("로그인"), "값");
});

test("열기 요청이 끝나지 않는 브라우저에서도 멈추지 않는다", async () => {
  let opens = 0;
  const hanging = createDeviceKv({
    idb: {
      open() {
        opens += 1;
        return {};
      },
    },
    openWaitMs: 30,
  });
  const started = Date.now();
  await hanging.setItem("로그인", "값");
  assert.equal(await hanging.getItem("로그인"), "값");
  await hanging.setItem("다른 것", "값 2");
  assert.equal(await hanging.getItem("없는 것"), null);
  assert.equal(opens, 1, "한 번 멈춘 뒤에는 읽고 쓸 때 다시 시도하지 않는다");

  // 지울 때만은 다시 열어 본다 (로그아웃이 조용히 실패하면 안 되므로)
  assert.equal(await hanging.removeItem("로그인"), false, "지워졌다고 확인하지 못했다");
  assert.ok(opens > 1);
  assert.equal(await hanging.getItem("로그인"), null, "그래도 이 화면에서는 없는 값이다");
  assert.ok(Date.now() - started < 2000);
});

test("적다가 실패하면(공간 부족 등) 그 값은 화면이 열려 있는 동안 기억한다", async () => {
  const idb = new IDBFactory();
  await createDeviceKv({ idb }).setItem("로그인", "첫 값");
  const broken = createDeviceKv({ idb: flaky(idb, (mode) => mode === "readwrite") });
  assert.equal(await broken.getItem("로그인"), "첫 값");
  await broken.setItem("로그인", "둘째 값");
  assert.equal(await broken.getItem("로그인"), "둘째 값", "적지 못한 값도 이 화면에서는 읽힌다");
  assert.equal(await createDeviceKv({ idb }).getItem("로그인"), "첫 값", "보관함에는 옛 값이 그대로다");
});

test("지우지 못하면 알려 주고, 이 화면에서는 없는 값으로 다룬다", async () => {
  const idb = new IDBFactory();
  await createDeviceKv({ idb }).setItem("로그인", "남아 있는 값");
  let failing = true;
  const kv = createDeviceKv({ idb: flaky(idb, (mode) => failing && mode === "readwrite") });
  assert.equal(await kv.getItem("로그인"), "남아 있는 값");
  assert.equal(await kv.removeItem("로그인"), false, "지우지 못했다고 알려 준다");
  assert.equal(await kv.getItem("로그인"), null, "이 화면에서는 없는 값");
  assert.equal(await createDeviceKv({ idb }).getItem("로그인"), "남아 있는 값", "보관함에는 아직 남아 있다");

  // 보관함이 다시 말을 들으면 지워진다
  failing = false;
  assert.equal(await kv.removeItem("로그인"), true);
  assert.equal(await createDeviceKv({ idb }).getItem("로그인"), null);

  // 지우지 못한 뒤에 새 값을 넣으면 그 값이 보인다
  failing = true;
  await createDeviceKv({ idb }).setItem("로그인", "또 남은 값");
  assert.equal(await kv.removeItem("로그인"), false);
  failing = false;
  await kv.setItem("로그인", "새 로그인");
  assert.equal(await kv.getItem("로그인"), "새 로그인");
  assert.equal(await createDeviceKv({ idb }).getItem("로그인"), "새 로그인");
});
