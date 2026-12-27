// 기기 안 보관소 (IndexedDB).
// 항목과 "서버에서 어디까지 받았는지"를 같은 보관소에 둔다. 브라우저가 보관소를
// 통째로 비우더라도 둘이 함께 사라져서, 다음에 처음부터 다시 받게 된다.

import { editItem, fromRow, nextEditedAt, toIso } from "./model.js";

const ITEMS = "items";
const META = "meta";
const VERSION = 1;

export function dbNameFor(userId) {
  return `gaegol-storage:${userId}`;
}

function request(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function finished(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("기기 안 보관소에 쓰지 못했습니다"));
  });
}

export function openStore(userId, { idb = globalThis.indexedDB } = {}) {
  return new Promise((resolve, reject) => {
    if (!idb) {
      reject(new Error("이 브라우저는 기기 안 보관소(IndexedDB)를 쓸 수 없습니다"));
      return;
    }
    const open = idb.open(dbNameFor(userId), VERSION);
    open.onupgradeneeded = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains(ITEMS)) {
        const items = db.createObjectStore(ITEMS, { keyPath: "id" });
        items.createIndex("dirty", "dirty");
      }
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
    };
    open.onerror = () => reject(open.error);
    open.onblocked = () => reject(new Error("다른 창에서 보관소를 쓰고 있어 열지 못했습니다"));
    open.onsuccess = () => resolve(makeStore(open.result, idb, userId));
  });
}

function makeStore(db, idb, userId) {
  let closed = false;
  // 다른 창이 보관소를 지우거나 올리려 할 때 길을 비켜 준다.
  db.onversionchange = () => {
    closed = true;
    db.close();
  };

  /** 한 묶음의 읽고 쓰기를 한 번에(전부 되거나 전부 안 되거나) 처리한다. */
  async function write(storeNames, work) {
    const tx = db.transaction(storeNames, "readwrite");
    const end = finished(tx);
    let result;
    try {
      result = await work(tx);
    } catch (error) {
      try {
        tx.abort();
      } catch {
        // 이미 끝난 묶음
      }
      await end.catch(() => {});
      throw error;
    }
    await end;
    return result;
  }

  return {
    userId,

    get isClosed() {
      return closed;
    },

    /** 지운 항목을 포함한 전체 */
    all() {
      return request(db.transaction(ITEMS).objectStore(ITEMS).getAll());
    },

    get(id) {
      return request(db.transaction(ITEMS).objectStore(ITEMS).get(id));
    },

    /**
     * 이 기기에서 새로 만든 항목을 적는다. 항목은 이미 dirty 표시가 된 상태로 받는다.
     * (있던 항목을 고칠 때는 patchLocal 을 쓴다.)
     * 돌려주는 값: 실제로 적은 항목들
     */
    putLocal(items) {
      return write([ITEMS], async (tx) => {
        const store = tx.objectStore(ITEMS);
        const written = [];
        for (const item of items) {
          const stored = await request(store.get(item.id));
          // 같은 식별자의 항목이 이미 있으면 그것을 고친 것으로 다뤄, 수정 시각이 뒤로 가지 않게 한다.
          const next = stored
            ? { ...item, rev: stored.rev, updatedAt: stored.updatedAt, editedAt: nextEditedAt(stored.editedAt, Date.parse(item.editedAt) || 0) }
            : item;
          store.put(next);
          written.push(next);
        }
        return written;
      });
    },

    /**
     * 이 기기에서 고친 내용을 적는다. 화면이 들고 있던 사본이 아니라, 보관소에 지금 들어 있는
     * 항목에 '고칠 칸'만 덧입힌다. 화면을 보는 사이 다른 기기의 변경이 들어와 있어도 그 변경을
     * 옛 내용으로 덮어쓰지 않고, 수정 시각도 항상 지금 들어 있는 것보다 뒤가 된다.
     *
     * changes: [{ id, patch }]
     *   patch 는 고칠 칸들, 또는 (지금 들어 있는 항목) => 고칠 칸들 | null 인 함수.
     *   null 이면 그 항목은 건드리지 않는다.
     * 지운 항목은 건드리지 않는다. 되살리거나 지우려면 patch 에 deletedAt 을 넣는다.
     * 돌려주는 값: 실제로 바뀐 항목들
     */
    patchLocal(changes, nowMs = Date.now()) {
      return write([ITEMS], async (tx) => {
        const store = tx.objectStore(ITEMS);
        const changed = [];
        for (const change of changes) {
          const stored = await request(store.get(change.id));
          if (!stored) continue;
          const patch = typeof change.patch === "function" ? change.patch(stored) : change.patch;
          if (!patch) continue;
          if (stored.deletedAt && !("deletedAt" in patch)) continue;
          const result = editItem(stored, patch, nowMs);
          if (!result.ok) continue;
          store.put(result.item);
          changed.push(result.item);
        }
        return changed;
      });
    },

    /** 아직 서버에 올리지 못한 항목 */
    async getDirty({ includeFailed = false } = {}) {
      const rows = await request(db.transaction(ITEMS).objectStore(ITEMS).index("dirty").getAll(IDBKeyRange.only(1)));
      return includeFailed ? rows : rows.filter((item) => !item.syncError);
    },

    async countPending() {
      const rows = await request(db.transaction(ITEMS).objectStore(ITEMS).index("dirty").getAll(IDBKeyRange.only(1)));
      let failed = 0;
      for (const item of rows) if (item.syncError) failed += 1;
      return { waiting: rows.length - failed, failed };
    },

    /**
     * 서버에서 받은 줄을 반영하고, 어디까지 받았는지(cursor)를 같은 묶음 안에서 올린다.
     * 이 기기에서 더 나중에 고친 항목은 덮어쓰지 않는다.
     * full: '전체 다시 맞추기' 중이다. 서버의 줄을 번호와 상관없이 그대로 믿는다.
     * 돌려주는 값: 실제로 바뀐 항목들
     */
    applyRemote(rows, { full = false } = {}) {
      return write([ITEMS, META], async (tx) => {
        const store = tx.objectStore(ITEMS);
        const meta = tx.objectStore(META);
        const changed = [];
        let maxRev = 0;
        for (const row of rows) {
          const remote = fromRow(row);
          if (remote.rev > maxRev) maxRev = remote.rev;
          const local = await request(store.get(remote.id));
          // 이미 더 새 번호의 줄을 알고 있다. 늦게 도착한 옛 답이므로 버린다.
          if (local && !full && remote.rev < local.rev) continue;
          if (local && !local.dirty && local.rev === remote.rev && local.updatedAt === remote.updatedAt) continue;
          if (local && local.dirty && Date.parse(remote.editedAt) < Date.parse(local.editedAt)) {
            if (local.rev !== remote.rev) {
              const kept = { ...local, rev: remote.rev };
              store.put(kept);
              changed.push(kept);
            }
            continue;
          }
          store.put(remote);
          changed.push(remote);
        }
        const cursor = Number(await request(meta.get("cursor"))) || 0;
        if (maxRev > cursor) meta.put(maxRev, "cursor");
        return changed;
      });
    },

    /**
     * 올리기가 끝난 뒤 정리한다. sent 는 올린 시점의 항목, accepted 는 서버가 받아들인 줄.
     * 올리는 사이에 또 고친 항목은 '올릴 것' 표시를 그대로 둔다.
     */
    markPushed(sent, accepted) {
      const byId = new Map(accepted.map((row) => [row.id, row]));
      return write([ITEMS], async (tx) => {
        const store = tx.objectStore(ITEMS);
        const changed = [];
        for (const before of sent) {
          const row = byId.get(before.id);
          if (!row) continue;
          const local = await request(store.get(before.id));
          if (!local) continue;
          const rev = Number(row.rev) || local.rev;
          const next =
            local.editedAt === before.editedAt
              ? {
                  ...local,
                  dirty: 0,
                  syncError: null,
                  rev,
                  updatedAt: toIso(row.updated_at),
                  editedAt: toIso(row.edited_at) || local.editedAt,
                }
              : { ...local, rev };
          store.put(next);
          changed.push(next);
        }
        return changed;
      });
    },

    /** 올렸던 항목들 가운데, 그 뒤로 바뀌지 않은 채 아직 '올릴 것'으로 남아 있는 것 */
    async stillWaiting(sent) {
      const tx = db.transaction(ITEMS);
      const store = tx.objectStore(ITEMS);
      const waiting = [];
      for (const before of sent) {
        const local = await request(store.get(before.id));
        if (local && local.dirty && local.editedAt === before.editedAt) waiting.push(before);
      }
      return waiting;
    },

    /**
     * 서버가 "더 나중 수정이 이미 있다"며 받지 않았는데, 받기로도 정리되지 않은 항목을 정리한다.
     * sent: 올렸던 시점의 항목들, rows: 그 항목들에 대해 서버가 지금 갖고 있는 줄들.
     * - 서버의 줄이 더 나중 수정이면 서버의 줄로 바꾼다 (나중에 고친 쪽 우선).
     * - 서버의 줄이 더 오래됐는데도 거절됐다면 이 기기의 시계가 많이 앞서 있는 것이다.
     *   서버가 시각을 바로잡아 받아 줄 때까지 '올릴 것'으로 남긴다.
     * - 서버에 그 줄이 없으면 올리지 못한 항목으로 표시한다.
     * 올린 뒤 이 기기에서 또 고친 항목은 건드리지 않는다.
     * 돌려주는 값: 실제로 바뀐 항목들
     */
    resolveRejected(sent, rows) {
      const byId = new Map(rows.map((row) => [row.id, row]));
      return write([ITEMS], async (tx) => {
        const store = tx.objectStore(ITEMS);
        const changed = [];
        for (const before of sent) {
          const local = await request(store.get(before.id));
          if (!local || !local.dirty || local.editedAt !== before.editedAt) continue;
          const row = byId.get(before.id);
          let next;
          if (!row) {
            next = { ...local, syncError: "서버가 이 항목을 받지 않았습니다" };
          } else {
            const remote = fromRow(row);
            if (Date.parse(remote.editedAt) >= Date.parse(local.editedAt)) next = remote;
            else if (local.rev !== remote.rev) next = { ...local, rev: remote.rev };
            else continue;
          }
          store.put(next);
          changed.push(next);
        }
        return changed;
      });
    },

    /** 서버가 받아 주지 않는 항목에 이유를 적어 둔다. 다시 고치면 지워진다. */
    markFailed(before, message) {
      return write([ITEMS], async (tx) => {
        const store = tx.objectStore(ITEMS);
        const local = await request(store.get(before.id));
        if (!local || local.editedAt !== before.editedAt) return [];
        const next = { ...local, syncError: String(message || "올리지 못했습니다") };
        store.put(next);
        return [next];
      });
    },

    /**
     * '전체 다시 맞추기'용. 서버에 없는 항목을 이 기기의 휴지통으로 옮긴다.
     * 바로 없애지 않으므로, 잘못 옮겨졌다면 휴지통에서 되살릴 수 있다.
     */
    trashMissing(serverIds, nowIso) {
      return write([ITEMS], async (tx) => {
        const store = tx.objectStore(ITEMS);
        const all = await request(store.getAll());
        const changed = [];
        for (const item of all) {
          if (item.dirty || item.deletedAt || serverIds.has(item.id)) continue;
          const next = { ...item, deletedAt: nowIso };
          store.put(next);
          changed.push(next);
        }
        return changed;
      });
    },

    getMeta(key) {
      return request(db.transaction(META).objectStore(META).get(key));
    },

    setMeta(key, value) {
      return write([META], async (tx) => {
        tx.objectStore(META).put(value, key);
      });
    },

    close() {
      closed = true;
      db.close();
    },

    /** 이 기기에서 이 사용자의 보관소를 통째로 지운다 (로그아웃할 때). */
    destroy() {
      closed = true;
      db.close();
      return new Promise((resolve, reject) => {
        const req = idb.deleteDatabase(dbNameFor(userId));
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
        req.onblocked = () => resolve();
      });
    },
  };
}
