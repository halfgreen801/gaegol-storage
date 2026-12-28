// 기기 안 보관소 (IndexedDB).
// 항목, 폴더 목록, 폴더 잠금, 그리고 "서버에서 어디까지 받았는지"를 같은 보관소에 둔다. 브라우저가 보관소를
// 통째로 비우더라도 모두 함께 사라져서, 다음에 처음부터 다시 받게 된다.
//
// 항목(items), 폴더 줄(folders), 잠금 줄(locks)은 서버와 맞추는 방식이 같아서 같은 코드를 쓴다 (makeCollection).
// 이 기기에서 한 변경은 모두 applyPlan 한 곳을 지난다. 항목과 폴더 줄과 잠금 줄을 한 묶음으로 적으므로
// 폴더 이름 바꾸기처럼 여럿을 함께 고치는 일이 중간에 끊겨 반만 적히는 일이 없다.

import { AUTO_EDITED_AT, chainOf, createFolder, editFolder, folderFromRow, folderId, isNewerFolder, isWithin } from "./folders.js";
import { createLock, editLock, lockFromRow, lockId, parseVerifier, pinOf } from "./locks.js";
import { cleanFolder, editItem, fromRow, nextEditedAt, toIso } from "./model.js";

const ITEMS = "items";
const FOLDERS = "folders";
const LOCKS = "locks";
const META = "meta";
// 판 번호: 1 항목만 (앱 0.1), 2 폴더 줄을 더함, 3 잠금 줄을 더함.
// 올릴 때는 저장소를 더하기만 한다 (있던 저장소와 그 안의 자료는 건드리지 않는다).
const VERSION = 3;

const ITEM_KIND = { name: ITEMS, fromRow, metaPrefix: "", refused: "서버가 이 항목을 받지 않았습니다" };
const FOLDER_KIND = { name: FOLDERS, fromRow: folderFromRow, metaPrefix: "folders:", refused: "서버가 이 폴더를 받지 않았습니다" };
// keepMissing: '전체 다시 맞추기'에서 서버에 없는 줄을 지운 것으로 치지 않고 다시 올린다 (trashMissing).
const LOCK_KIND = { name: LOCKS, fromRow: lockFromRow, metaPrefix: "locks:", refused: "서버가 이 잠금 설정을 받지 않았습니다", keepMissing: true };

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

/**
 * 보관소를 열지 못한 까닭이 "이 앱이 다른 탭이나 창에 다른 판으로 열려 있어서"인가.
 * - 다른 창이 옛 판의 보관소를 연 채 비켜 주지 않는다 (code 'blocked').
 *   이 앱은 어느 판이든 새 판이 열리려 하면 스스로 닫아 비켜 준다 (아래 makeStore 의 onversionchange. 첫 판부터 있었다).
 *   그러니 이것은 그 창이 그 알림을 처리하지 못할 때의 일이다 (브라우저가 재워 둔 탭처럼, 멈춰 있는 창).
 * - 이 창의 코드가 보관소보다 옛 판이다 (VersionError: 다른 창의 새 판이 보관소를 이미 올렸다)
 * 화면은 이때 사생활 보호 창 이야기가 아니라, 다른 쪽을 닫고 새로 고치라고 알린다.
 */
export function isHeldElsewhere(error) {
  return Boolean(error) && (error.code === "blocked" || error.name === "VersionError");
}

/**
 * onClosed({ upgraded }): 이 창이 쓰던 보관소가 다른 창 때문에 닫혔을 때 한 번 부른다.
 *   upgraded 가 참이면 다른 창의 새 판이 보관소를 올린 것이고(이 창은 새로 고쳐야 한다),
 *   거짓이면 다른 창이 보관소를 지운 것이다(로그아웃).
 *   이 창이 스스로 닫거나 지울 때(close, destroy)는 부르지 않는다.
 */
export function openStore(userId, { idb = globalThis.indexedDB, onClosed = null } = {}) {
  return new Promise((resolve, reject) => {
    if (!idb) {
      reject(new Error("이 브라우저는 기기 안 보관소(IndexedDB)를 쓸 수 없습니다"));
      return;
    }
    const open = idb.open(dbNameFor(userId), VERSION);
    open.onupgradeneeded = () => {
      const db = open.result;
      for (const name of [ITEMS, FOLDERS, LOCKS]) {
        if (db.objectStoreNames.contains(name)) continue;
        const store = db.createObjectStore(name, { keyPath: "id" });
        store.createIndex("dirty", "dirty");
      }
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
    };
    open.onerror = () => reject(open.error);
    open.onblocked = () => reject(Object.assign(new Error("다른 창에서 보관소를 쓰고 있어 열지 못했습니다"), { code: "blocked" }));
    open.onsuccess = () => resolve(makeStore(open.result, idb, userId, onClosed));
  });
}

function makeStore(db, idb, userId, onClosed) {
  let closed = false;
  // 다른 창이 보관소를 지우거나 올리려 할 때 길을 비켜 준다.
  db.onversionchange = (event) => {
    closed = true;
    db.close();
    // 지울 때는 새 판 번호가 없다 (null)
    if (onClosed) onClosed({ upgraded: event?.newVersion != null });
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

  /** 서버와 맞추는 한 종류(항목, 폴더 줄, 잠금 줄)의 읽기와, 맞추기 절차가 쓰는 쓰기 */
  function makeCollection(kind) {
    const NAME = kind.name;
    const metaKey = (key) => kind.metaPrefix + key;
    const dirtyRows = () => request(db.transaction(NAME).objectStore(NAME).index("dirty").getAll(IDBKeyRange.only(1)));

    return {
      /** 지운 것을 포함한 전체 */
      all() {
        return request(db.transaction(NAME).objectStore(NAME).getAll());
      },

      get(id) {
        return request(db.transaction(NAME).objectStore(NAME).get(id));
      },

      /** 아직 서버에 올리지 못한 것 */
      async getDirty({ includeFailed = false } = {}) {
        const rows = await dirtyRows();
        return includeFailed ? rows : rows.filter((item) => !item.syncError);
      },

      async countPending() {
        const rows = await dirtyRows();
        let failed = 0;
        for (const item of rows) if (item.syncError) failed += 1;
        return { waiting: rows.length - failed, failed };
      },

      /**
       * 서버에서 받은 줄을 반영하고, 어디까지 받았는지(cursor)를 같은 묶음 안에서 올린다.
       * 이 기기에서 더 나중에 고친 것은 덮어쓰지 않는다.
       * full: '전체 다시 맞추기' 중이다. 서버의 줄을 번호와 상관없이 그대로 믿는다.
       * only(줄): 주면, 이 조건에 맞는 줄만 반영한다 (줄은 기기 안의 모양으로 넘긴다). 차례를 건너뛰어 일부만
       *   먼저 받는 것이므로 cursor 는 올리지 않는다. 남겨 둔 줄은 제 차례의 받기가 같은 번호부터 다시 받아
       *   반영한다 (먼저 반영한 줄은 그때 '이미 아는 줄'로 지나간다). 폴더 잠금이 쓴다 (sync.js 의 receiveFirst).
       * 돌려주는 값: 실제로 바뀐 것들
       */
      applyRemote(rows, { full = false, only = null } = {}) {
        return write([NAME, META], async (tx) => {
          const store = tx.objectStore(NAME);
          const meta = tx.objectStore(META);
          const changed = [];
          let maxRev = 0;
          for (const row of rows) {
            const remote = kind.fromRow(row);
            if (only && !only(remote)) continue;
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
          // 일부만 먼저 받았을 때는 올리지 않는다: 올리면 남겨 둔 줄을 다시는 받지 못한다.
          if (only) return changed;
          const cursor = Number(await request(meta.get(metaKey("cursor")))) || 0;
          if (maxRev > cursor) meta.put(maxRev, metaKey("cursor"));
          return changed;
        });
      },

      /**
       * 올리기가 끝난 뒤 정리한다. sent 는 올린 시점의 것, accepted 는 서버가 받아들인 줄.
       * 올리는 사이에 또 고친 것은 '올릴 것' 표시를 그대로 둔다.
       */
      markPushed(sent, accepted) {
        const byId = new Map(accepted.map((row) => [row.id, row]));
        return write([NAME], async (tx) => {
          const store = tx.objectStore(NAME);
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

      /** 올렸던 것들 가운데, 그 뒤로 바뀌지 않은 채 아직 '올릴 것'으로 남아 있는 것 */
      async stillWaiting(sent) {
        const tx = db.transaction(NAME);
        const store = tx.objectStore(NAME);
        const waiting = [];
        for (const before of sent) {
          const local = await request(store.get(before.id));
          if (local && local.dirty && local.editedAt === before.editedAt) waiting.push(before);
        }
        return waiting;
      },

      /**
       * 서버가 "더 나중 수정이 이미 있다"며 받지 않았는데, 받기로도 정리되지 않은 것을 정리한다.
       * sent: 올렸던 시점의 것들, rows: 그것들에 대해 서버가 지금 갖고 있는 줄들.
       * - 서버의 줄이 더 나중 수정이면 서버의 줄로 바꾼다 (나중에 고친 쪽 우선).
       * - 서버의 줄이 더 오래됐는데도 거절됐다면 이 기기의 시계가 많이 앞서 있는 것이다.
       *   서버가 시각을 바로잡아 받아 줄 때까지 '올릴 것'으로 남긴다.
       * - 서버에 그 줄이 없으면 올리지 못한 것으로 표시한다.
       * 올린 뒤 이 기기에서 또 고친 것은 건드리지 않는다.
       * 돌려주는 값: 실제로 바뀐 것들
       */
      resolveRejected(sent, rows) {
        const byId = new Map(rows.map((row) => [row.id, row]));
        return write([NAME], async (tx) => {
          const store = tx.objectStore(NAME);
          const changed = [];
          for (const before of sent) {
            const local = await request(store.get(before.id));
            if (!local || !local.dirty || local.editedAt !== before.editedAt) continue;
            const row = byId.get(before.id);
            let next;
            if (!row) {
              next = { ...local, syncError: kind.refused };
            } else {
              const remote = kind.fromRow(row);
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

      /** 서버가 받아 주지 않는 것에 이유를 적어 둔다. 다시 고치면 지워진다. */
      markFailed(before, message) {
        return write([NAME], async (tx) => {
          const store = tx.objectStore(NAME);
          const local = await request(store.get(before.id));
          if (!local || local.editedAt !== before.editedAt) return [];
          const next = { ...local, syncError: String(message || "올리지 못했습니다") };
          store.put(next);
          return [next];
        });
      },

      /**
       * '전체 다시 맞추기'용. 서버에 없는 것을 이 기기에서 지운 것으로 표시한다.
       * 항목은 바로 없애지 않고 휴지통으로 가므로, 잘못 옮겨졌다면 되살릴 수 있다.
       *
       * 잠금 줄(keepMissing)은 다르게 다룬다: 지운 것으로 치지 않고 '올릴 것'으로 돌려놓아 서버에 다시 올린다.
       * 잠금은 사람이 풀 때만 풀린다. 서버에서 줄이 사라졌다고(서버를 예전 상태로 되돌렸거나 표를 다시 만든 경우)
       * 이 기기의 잠금까지 조용히 풀면 안 되고, 서버가 잠근 폴더를 다시 알아야 지식창고에도 내주지 않는다.
       * 돌려주는 값: 실제로 바뀐 것들
       */
      trashMissing(serverIds, nowIso) {
        return write([NAME], async (tx) => {
          const store = tx.objectStore(NAME);
          const all = await request(store.getAll());
          const changed = [];
          for (const item of all) {
            if (item.dirty || item.deletedAt || serverIds.has(item.id)) continue;
            const next = kind.keepMissing ? { ...item, dirty: 1, syncError: null } : { ...item, deletedAt: nowIso };
            store.put(next);
            changed.push(next);
          }
          return changed;
        });
      },

      getMeta(key) {
        return request(db.transaction(META).objectStore(META).get(metaKey(key)));
      },

      setMeta(key, value) {
        return write([META], async (tx) => {
          tx.objectStore(META).put(value, metaKey(key));
        });
      },
    };
  }

  /**
   * 폴더 줄에 대한 지시들을 적는다. 같은 경로의 줄이 여럿이어도(다른 방법으로 들어온 줄)
   * 가장 나중에 고친 줄이 그 경로를 대표한다고 보고, 이 앱의 줄(경로로 계산한 식별자)을
   * 그보다 나중 시각으로 적어 대표로 만든다.
   */
  async function applyFolderOps(store, ops, nowMs) {
    const rows = await request(store.getAll());
    const byId = new Map(rows.map((row) => [row.id, row]));
    const latest = new Map();
    for (const row of rows) {
      const seen = latest.get(row.path);
      if (!seen || isNewerFolder(row, seen)) latest.set(row.path, row);
    }
    const nowIso = new Date(nowMs).toISOString();
    const changed = new Map();
    for (const op of ops) {
      const path = op.path;
      // 앱이 쓰는 모양이 아닌 경로(다른 방법으로 들어온 항목의 폴더 글자: 빈 단계, 앞뒤 빈칸)에는 줄을 만들지 않는다.
      // 서버가 받지 않는 줄이라, 만들면 '올리지 못한 것'으로 영영 남는다.
      if (!path || path !== cleanFolder(path)) continue;
      const current = latest.get(path) || null;
      const live = Boolean(current && !current.deletedAt);
      let patch;
      // 앱이 저절로 만드는 줄인가 (사람이 정한 것이 아닌가). 줄이 한 번도 없던 경로일 때만 그렇다.
      let auto = false;
      if (op.op === "remove") {
        // 이미 지워졌거나, 줄이 없는데 '지웠다'는 표시까지 남길 필요는 없는 경우
        if (current ? !live : !op.mark) continue;
        patch = { deletedAt: nowIso, sortOrder: null };
      } else if (op.op === "order") {
        patch = { deletedAt: null, sortOrder: op.sortOrder ?? null };
      } else if (op.op === "adopt") {
        // 지운 줄이라도 있으면 그대로 둔다 (지운 결정을 되돌리지 않는다).
        if (current) continue;
        auto = true;
        patch = { deletedAt: null, sortOrder: null };
      } else if (op.op === "ensure") {
        if (live) continue;
        // 지웠던 폴더를 되살리는 것은 사람이 지금 한 일이다 (지운 줄보다 나중이어야 한다).
        auto = Boolean(op.auto) && !current;
        patch = { deletedAt: null, sortOrder: null };
      } else {
        continue;
      }
      const id = folderId(userId, path);
      const own = byId.get(id) || null;
      let next;
      if (auto && !own) {
        // 가장 오래된 수정 시각으로 적는다. 까닭은 js/core/folders.js 의 AUTO_EDITED_AT 에 있다.
        next = { ...createFolder({ id, path }, nowMs), editedAt: AUTO_EDITED_AT };
      } else {
        // 대표 줄보다 반드시 나중이 되도록, 대표 줄의 시각을 바탕으로 고친다.
        const base = { ...(own || createFolder({ id, path }, nowMs)), path };
        if (current && current.editedAt > base.editedAt) base.editedAt = current.editedAt;
        next = editFolder(base, patch, nowMs).item;
      }
      if (op.op === "order" && live && current.sortOrder === next.sortOrder) continue;
      store.put(next);
      byId.set(id, next);
      latest.set(path, next);
      changed.set(id, next);
    }
    return [...changed.values()];
  }

  /**
   * 잠금 줄에 대한 지시들을 차례로 적는다 (지시의 뜻은 아래 applyPlan 의 설명에 있다).
   *
   * 같은 경로의 잠금 줄이 여럿이어도(다른 방법으로 들어온 줄) 살아 있는 줄이 하나라도 있으면 그 폴더는
   * 잠긴 것이다. 그래서 풀 때는 그 경로의 살아 있는 줄을 모두 지우고, 잠글 때는 이 앱의 줄(종류와 경로로
   * 계산한 식별자) 하나를 살린다.
   * 모두 사람이 지금 한 일이라 지금의 시각을 적는다. 폴더 줄의 '저절로 만든 줄'처럼 가장 오래된 시각
   * (AUTO_EDITED_AT)을 쓰는 경우는 없다: 그 시각으로 적은 잠금은 다른 기기의 어떤 줄에도 져서 풀려 버린다.
   *
   * 여기서는 답을 기다려야 하는 계산(브라우저의 암호 기능)을 하지 않는다. 기기 안 보관소의 묶음은
   * 보관소 요청이 아닌 것을 기다리는 순간 끝나 버리기 때문이다. 그래서 잠금 번호의 확인값은 다 만든 것을
   * 받고, 식별자는 바로 답하는 계산(lockId)으로 만든다.
   */
  async function applyLockOps(store, ops, nowMs) {
    const byId = new Map((await request(store.getAll())).map((row) => [row.id, row]));
    const nowIso = new Date(nowMs).toISOString();
    const changed = new Map();
    const put = (row) => {
      store.put(row);
      byId.set(row.id, row);
      changed.set(row.id, row);
    };
    const rowsOf = (kind) => [...byId.values()].filter((row) => row.kind === kind);
    /**
     * 이 앱의 줄(fresh 와 식별자가 같은 줄)을 살려 적는다. 그런 줄이 없으면 fresh 를 넣는다. patch 는 살린 줄에 적을 칸들.
     * 같은 자리를 두고 견주는 줄들(rivals: 같은 경로의 잠금 줄들, 또는 잠금 번호 줄들) 어느 것보다도
     * 나중 시각이 되게 한다. 그래야 서버와 다른 기기에서도 이 줄이 남는다.
     */
    const revive = (fresh, rivals, patch) => {
      const own = byId.get(fresh.id);
      if (!own && !rivals.length) {
        put(fresh);
        return;
      }
      const base = own ? { ...own, kind: fresh.kind, path: fresh.path } : fresh;
      for (const row of rivals) if (row.editedAt > base.editedAt) base.editedAt = row.editedAt;
      put(editLock(base, patch, nowMs).item);
    };

    const lock = (path) => {
      // 앱의 모양이 아닌 경로에는 줄을 만들지 않는다 (서버가 받지 않고, 그런 폴더는 화면에서도 잠글 수 없다).
      if (!path || path !== cleanFolder(path)) return;
      const same = rowsOf("folder").filter((row) => row.path === path);
      if (same.some((row) => !row.deletedAt)) return;
      const fresh = createLock({ id: lockId(userId, "folder", path), kind: "folder", path }, nowMs);
      revive(fresh, same, { secret: "", deletedAt: null });
    };
    /** 살아 있는 폴더 잠금 줄 가운데 경로가 조건에 맞는 것을 모두 지운 줄로 바꾼다. 돌려주는 값: 그 경로들 */
    const unlock = (matches) => {
      const paths = new Set();
      for (const row of rowsOf("folder")) {
        if (row.deletedAt || typeof row.path !== "string" || !matches(row.path)) continue;
        paths.add(row.path);
        put(editLock(row, { deletedAt: nowIso }, nowMs).item);
      }
      return [...paths];
    };

    const isPath = (value) => typeof value === "string" && value !== "";
    for (const op of ops) {
      if (op.op === "lock") {
        if (isPath(op.path)) lock(op.path);
      } else if (op.op === "unlock") {
        if (isPath(op.path)) unlock((path) => path === op.path);
      } else if (op.op === "drop") {
        if (isPath(op.path)) unlock((path) => isWithin(path, op.path));
      } else if (op.op === "follow") {
        const { from, to } = op;
        if (!isPath(from) || !isPath(to) || from === to) continue;
        // 옛 경로의 잠금을 모두 푼 다음에 새 경로를 잠근다. 하나씩 번갈아 하면, 새 경로가 아직 풀지 않은
        // 옛 경로와 같은 글자일 때 "이미 잠겨 있다"며 건너뛴 뒤 그 줄이 풀려, 잠금이 사라질 수 있다.
        for (const path of unlock((old) => isWithin(old, from))) lock(to + path.slice(from.length));
      } else if (op.op === "pin") {
        if (!parseVerifier(op.secret)) continue;
        // 견줘 보고 적기: 화면이 본 것과 적는 순간 사이에 번호가 달라졌으면(다른 창이 바꿨다, 다른 기기의 번호가 도착했다) 적지 않는다.
        // 지금 쓰이는 번호는 이 묶음의 앞 지시가 적은 것까지 넣어서 본다.
        const inForce = pinOf(byId.values());
        if (op.first && inForce) continue;
        if ("from" in op && !(parseVerifier(op.from) && op.from === inForce)) continue;
        const fresh = createLock({ id: lockId(userId, "pin", ""), kind: "pin", secret: op.secret }, nowMs);
        revive(fresh, rowsOf("pin"), { secret: op.secret, deletedAt: null });
      }
    }
    return [...changed.values()];
  }

  /**
   * 이 기기에서 한 변경 한 묶음을 적는다 (전부 되거나 전부 안 되거나).
   *
   * plan.newItems: 새로 만든 항목들. 이미 '올릴 것' 표시가 된 상태로 받는다.
   * plan.items: [{ id, patch, evenDeleted }] 있던 항목 고치기.
   *   화면이 들고 있던 사본이 아니라, 보관소에 지금 들어 있는 항목에 '고칠 칸'만 덧입힌다.
   *   화면을 보는 사이 다른 기기의 변경이 들어와 있어도 그 변경을 옛 내용으로 덮어쓰지 않고,
   *   수정 시각도 항상 지금 들어 있는 것보다 뒤가 된다.
   *   patch 는 고칠 칸들, 또는 (지금 들어 있는 항목) => 고칠 칸들 | null 인 함수. null 이면 건드리지 않는다.
   *   지운 항목은 건드리지 않는다. 되살리거나 지우려면 patch 에 deletedAt 을 넣는다.
   *   (evenDeleted 가 참이면 지운 항목의 다른 칸도 고친다. 폴더 이름을 바꿀 때 쓴다.)
   * plan.folders: [{ op, path, sortOrder, mark, auto }] 폴더 줄에 대한 지시.
   *   'ensure' 그 경로의 폴더가 있게 한다 (지웠던 폴더면 되살린다)
   *     auto: 사람이 새로 정한 것이 아니라 딸려서 생기는 줄이다 (항목을 넣은 폴더, 옮겨 받는 폴더)
   *   'adopt' 그 경로의 줄이 한 번도 없었을 때만 만든다 (줄이 없던 예전 폴더를 목록에 올릴 때)
   *   'remove' 지운다 (mark: 줄이 없어도 '지웠다'는 줄을 남긴다)
   *   'order' 있게 하고 순서를 정한다 (sortOrder 가 null 이면 가나다순)
   *   adopt 와 auto 로 '줄이 한 번도 없던 경로'에 만드는 줄은 가장 오래된 수정 시각으로 적는다.
   *   다른 기기에서 사람이 한 결정이 언제 도착하든 그쪽이 남게 하기 위해서다 (folders.js 의 AUTO_EDITED_AT).
   * plan.locks: [{ op, path, from, to, secret, first }] 잠금 줄에 대한 지시 (js/core/locks.js). 폴더 줄 다음에, 적힌 순서대로 한다.
   *   'lock'   그 경로의 폴더를 잠근다 (이미 잠겨 있으면 그대로 둔다. 앱의 모양이 아닌 경로는 건너뛴다)
   *   'unlock' 바로 그 경로의 잠금을 푼다 (그 경로의 살아 있는 잠금 줄을 모두 지운 줄로 바꾼다)
   *   'follow' 폴더가 from 에서 to 로 옮겨졌다. from 과 그 아래에 걸린 잠금을 풀고, 옮겨 간 경로를 잠근다
   *            (옮겨 간 경로가 앱의 모양이 아니면 풀기만 한다)
   *   'drop'   그 경로와 그 아래에 걸린 잠금을 모두 푼다 (폴더를 지우며 안의 항목을 다른 곳으로 옮길 때.
   *            그 폴더의 항목이 휴지통에 남아 있으면 넣지 않는다: folders.js 의 planDelete)
   *   'pin'    잠금 번호의 확인값을 적는다. secret 은 다 만든 확인값이고(makeVerifier), 읽을 수 없는 값이면 건너뛴다.
   *            적는 순간에 쓰이고 있는 번호(pinOf: 살아 있고 확인값을 읽을 수 있는 번호 줄)와 견줘 보고 적는다:
   *              first: true   쓰이는 번호가 없을 때만 적는다 (처음 정하기)
   *              from: 확인값  쓰이는 번호가 바로 그 확인값일 때만 적는다 (바꾸기. 사람이 방금 맞게 넣은 번호의 확인값을 넘긴다)
   *              둘 다 없으면  무엇이 쓰이고 있든 적는다 (로그인 비밀번호로 본인임을 확인한 '잊었을 때'의 길만 쓴다)
   *            조건이 맞지 않으면 번호 줄을 적지 않는다. 화면은 돌려받은 locks 에 번호 줄이 없는 것으로 그것을 안다.
   *            같은 묶음의 다른 지시는 그대로 한다 (번호가 적혔을 때만 해야 하는 일은 화면이 묶음을 나눠 따로 적는다).
   *            화면이 본 것과 적는 순간 사이에 다른 창이 번호를 바꾸거나 다른 기기의 번호가 도착해도, 그것을 모른 채
   *            덮어쓰지 않게 하려는 것이다. (from 칸이 있기만 하면 조건으로 본다. 값이 비었거나 확인값이 아니면 적지 않는다.)
   *   적는 순간에 보관소에 들어 있는 잠금 줄을 기준으로 한다. 계획을 세운 뒤 다른 기기의 잠금이 도착했더라도
   *   폴더와 함께 따라 옮겨진다.
   *
   * 항목을 어떤 폴더에 새로 넣으면(새 항목, 폴더를 바꾼 항목, 되살린 항목) 그 폴더와 윗단계
   * 폴더들이 폴더 목록에 있게 한다. 폴더는 직접 지우기 전까지 남는다는 규칙을 한 곳에서 지킨다.
   *
   * 돌려주는 값: { items: 실제로 바뀐 항목들, folders: 실제로 바뀐 폴더 줄들, locks: 실제로 바뀐 잠금 줄들 }
   */
  function applyPlan(plan, nowMs = Date.now()) {
    return write([ITEMS, FOLDERS, LOCKS], async (tx) => {
      const items = tx.objectStore(ITEMS);
      const changed = [];
      const placed = new Set();

      for (const item of plan.newItems || []) {
        const stored = await request(items.get(item.id));
        // 같은 식별자의 항목이 이미 있으면 그것을 고친 것으로 다뤄, 수정 시각이 뒤로 가지 않게 한다.
        const next = stored
          ? { ...item, rev: stored.rev, updatedAt: stored.updatedAt, editedAt: nextEditedAt(stored.editedAt, Date.parse(item.editedAt) || 0) }
          : item;
        items.put(next);
        changed.push(next);
        if (next.folder && !next.deletedAt) placed.add(next.folder);
      }

      for (const change of plan.items || []) {
        const stored = await request(items.get(change.id));
        if (!stored) continue;
        const patch = typeof change.patch === "function" ? change.patch(stored) : change.patch;
        if (!patch) continue;
        if (stored.deletedAt && !("deletedAt" in patch) && !change.evenDeleted) continue;
        const result = editItem(stored, patch, nowMs);
        if (!result.ok) continue;
        const next = result.item;
        items.put(next);
        changed.push(next);
        if (next.folder && !next.deletedAt && (next.folder !== stored.folder || stored.deletedAt)) placed.add(next.folder);
      }

      const ops = [...(plan.folders || [])];
      for (const folder of placed) for (const path of chainOf(folder)) ops.push({ op: "ensure", path, auto: true });
      const folders = ops.length ? await applyFolderOps(tx.objectStore(FOLDERS), ops, nowMs) : [];
      const lockOps = plan.locks || [];
      const locks = lockOps.length ? await applyLockOps(tx.objectStore(LOCKS), lockOps, nowMs) : [];
      return { items: changed, folders, locks };
    });
  }

  return {
    userId,

    get isClosed() {
      return closed;
    },

    ...makeCollection(ITEM_KIND),

    /** 폴더 줄 (서버와 맞추는 두 번째 종류). 항목과 같은 읽기·맞추기 기능을 갖는다. */
    folders: makeCollection(FOLDER_KIND),

    /** 잠금 줄 (서버와 맞추는 세 번째 종류: 잠근 폴더들과 잠금 번호의 확인값). 규칙은 js/core/locks.js */
    locks: makeCollection(LOCK_KIND),

    applyPlan,

    /**
     * 이 기기에서 새로 만든 항목을 적는다. 항목은 이미 dirty 표시가 된 상태로 받는다.
     * (있던 항목을 고칠 때는 patchLocal 을 쓴다.)
     * 돌려주는 값: 실제로 적은 항목들
     */
    async putLocal(items) {
      return (await applyPlan({ newItems: items })).items;
    },

    /**
     * 이 기기에서 고친 내용을 적는다. changes: [{ id, patch }] (applyPlan 의 plan.items 와 같다)
     * 돌려주는 값: 실제로 바뀐 항목들
     */
    async patchLocal(changes, nowMs = Date.now()) {
      return (await applyPlan({ items: changes }, nowMs)).items;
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
