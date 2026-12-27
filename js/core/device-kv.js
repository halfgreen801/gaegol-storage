// 기기 안 작은 보관함: 이름표와 값을 한 쌍씩 IndexedDB 에 둔다.
// 로그인 정보와 "이 기기에서 마지막으로 로그인한 사람"을 여기에 둔다.
//
// 브라우저의 작은 저장 칸(localStorage)을 쓰지 않는 이유: 그 칸은 같은 주소를 쓰는 개골튜브와
// 한도(약 5MB)를 나눠 쓴다. 개골튜브가 그 칸을 다 채우면 로그인 정보를 적지 못해,
// 비밀번호가 맞아도 로그인이 되지 않는다. IndexedDB 는 한도가 훨씬 크고 따로 센다.
//
// Supabase 라이브러리가 로그인 정보를 맡기는 곳으로 그대로 쓸 수 있게
// getItem / setItem / removeItem 세 가지를 갖는다. 어느 것도 실패로 끝나지 않는다:
// IndexedDB 를 쓸 수 없으면 화면을 닫을 때까지만 기억한다.

export const DEVICE_DB = "gaegol-storage:device";
const STORE = "kv";
const OPEN_WAIT = 4000;

export function createDeviceKv({ idb = globalThis.indexedDB, name = DEVICE_DB, openWaitMs = OPEN_WAIT } = {}) {
  // IndexedDB 와 다르게 알고 있는 값. 글자면 "적지 못한 값", null 이면 "지웠는데 IndexedDB 에서는 못 지운 값".
  const memory = new Map();
  let opening = null;
  let gaveUp = false; // 열기 요청이 끝나지 않아, 이 화면에서는 (지울 때 말고는) 더 시도하지 않기로 했다

  function open(again = false) {
    if (!idb) return Promise.resolve(null);
    if (gaveUp && !again) return Promise.resolve(null);
    if (!opening) {
      const attempt = new Promise((resolve) => {
        let settled = false;
        const finish = (db, hung = false) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          gaveUp = hung;
          resolve(db);
        };
        // 열기 요청이 끝나지 않는 브라우저가 있다. 부를 때마다 몇 초씩 멈추지 않도록 한 번만 기다린다.
        const timer = setTimeout(() => finish(null, true), openWaitMs);
        let request;
        try {
          request = idb.open(name, 1);
        } catch {
          finish(null);
          return;
        }
        request.onupgradeneeded = () => {
          if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
        };
        request.onerror = () => finish(null);
        request.onblocked = () => finish(null);
        request.onsuccess = () => {
          const db = request.result;
          if (settled) {
            db.close();
            return;
          }
          const forget = () => {
            if (opening === attempt) opening = null;
          };
          db.onversionchange = () => {
            db.close();
            forget();
          };
          db.onclose = forget;
          finish(db);
        };
      });
      opening = attempt;
      attempt.then((db) => {
        if (!db && opening === attempt) opening = null;
      });
    }
    return opening;
  }

  /** 한 가지 일을 한다. 됐으면 { ok: true, value }, 안 됐으면 { ok: false } */
  async function run(mode, work, again = false) {
    const db = await open(again);
    if (!db) return { ok: false };
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE, mode);
        const request = work(tx.objectStore(STORE));
        tx.oncomplete = () => resolve({ ok: true, value: request.result });
        tx.onerror = () => resolve({ ok: false });
        tx.onabort = () => resolve({ ok: false });
      } catch {
        opening = null;
        resolve({ ok: false });
      }
    });
  }

  return {
    async getItem(key) {
      if (memory.has(key)) return memory.get(key);
      const result = await run("readonly", (store) => store.get(key));
      return result.ok && typeof result.value === "string" ? result.value : null;
    },

    async setItem(key, value) {
      const text = String(value);
      const result = await run("readwrite", (store) => store.put(text, key));
      if (result.ok) memory.delete(key);
      else memory.set(key, text);
    },

    /**
     * 지운다. 돌려주는 값은 "이 브라우저에 그 값이 남아 있지 않다고 확인했는가".
     * false 여도 이 화면에서는 없는 값으로 다룬다. 다만 화면을 새로 열면 되살아날 수 있으므로,
     * 로그아웃처럼 꼭 지워져야 하는 경우에는 사용자에게 알려야 한다.
     */
    async removeItem(key) {
      if (!idb) {
        memory.delete(key);
        return true;
      }
      let result = await run("readwrite", (store) => store.delete(key), true);
      if (!result.ok) result = await run("readwrite", (store) => store.delete(key), true);
      if (result.ok) memory.delete(key);
      else memory.set(key, null);
      return result.ok;
    },
  };
}
