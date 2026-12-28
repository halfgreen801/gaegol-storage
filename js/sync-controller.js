// 언제 서버와 맞출지 정하고, 그 상태를 화면에 알려 준다.
//
// 맞추는 때: 앱을 열 때, 화면으로 돌아올 때, 인터넷이 다시 연결될 때,
//           이 기기에서 무언가 바꾼 직후, 그리고 화면이 켜져 있는 동안 2분마다.
// 실패하면 간격을 늘려 가며 다시 시도한다.

import { receiveFirst, RemoteError, sendFirst, syncOnce } from "./core/sync.js";

export const RETRY_STEPS = [5000, 15000, 30000, 60000, 120000, 300000];
export const SLOW_RETRY = 60000;
export const BUSY_RETRY = 3000;
export const PERIODIC = 120000;
export const DEBOUNCE = 800;
export const SESSION_WAIT = 10000;
const RETURN_GAP = 10000;

const STOPPED = { outcome: "stopped", stats: null };

/** 일을 시키고 ms 만큼만 기다린다. 늦으면 연결 문제로 다룬다 (실패는 그대로 넘긴다). */
function orUnreachable(work, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new RemoteError("network", "서버에 연결하지 못했습니다")), ms);
    Promise.resolve()
      .then(work)
      .then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
  });
}

/** 일을 시키고 ms 만큼만 기다린다. 늦거나 실패하면 null. */
function settleWithin(work, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    const done = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    Promise.resolve()
      .then(work)
      .then(done, () => done(null));
  });
}

/**
 * 화면에 알리는 상태(status)
 *   phase: 'idle' | 'syncing' | 'offline' | 'setup' | 'auth' | 'error'
 *   lastSyncAt: 마지막으로 맞춘 때 (ISO 글자) 또는 null
 *   waiting / failed: 아직 올리지 못한 항목 수 / 서버가 거절한 항목 수
 *   message / code: 문제가 있을 때의 설명
 *   missing: 서버에 표가 아직 없어 맞추지 못한 '함께 맞출 것'의 이름들 (예: ['folders'], ['locks'])
 *
 * also: 항목 다음에 함께 맞출 것들 (폴더 목록, 폴더 잠금). [{ name, store, remote, codec, afterPull, onChanged }]
 *   store·remote·codec 은 그것의 보관소·창구·규칙이고, onChanged(줄들) 은 기기 안에 적힐 때마다 불린다.
 *   afterPull 은 sync.js 의 syncOnce 에 그대로 넘긴다.
 *   서버에 그 표가 아직 없으면(옛 SQL 만 실행한 상태) 그것만 건너뛴다. 항목은 평소대로 맞춰지고,
 *   그것의 변경은 기기에 남아 있다가 표가 생기면 올라간다. 그동안 그것의 '올리지 못한 수'는 세지 않는다.
 *   codec 에 goesFirst 가 있으면(폴더 잠금) 그 조건에 맞는 줄은 차례를 기다리지 않고 항목보다 먼저 주고받는다:
 *   항목을 받기 전에 먼저 받고, 항목을 올리기 직전에 먼저 올린다. 잠근 폴더를 알기 전에 그 폴더의 항목이
 *   이 기기에 나타나거나 서버에 올라가지 않게 하려는 것이다. 나머지 줄(푼 잠금)은 제 차례에 오간다.
 *
 * request() 가 돌려주는 결과
 *   { outcome: 'done', stats }          맞췄다
 *   { outcome: 'failed', stats: null }  맞추지 못했다 (이유는 status 에 있다)
 *   { outcome: 'busy', stats: null }    같은 기기의 다른 창이 맞추는 중이라 미뤘다
 *   { outcome: 'stopped', stats: null } 멈춘 뒤다
 */
export function createSyncController({
  store,
  remote,
  getSession,
  refreshSession,
  onStatus,
  onChanged,
  lockName,
  win = globalThis,
  sessionWaitMs = SESSION_WAIT,
  also = [],
}) {
  const status = { phase: "idle", lastSyncAt: null, waiting: 0, failed: 0, message: "", code: "" };
  // ready: 이 기기에서 그것을 서버와 맞춘 적이 있다 (보관소에 적어 두어 다음에 열 때도 안다).
  // missing: 방금 맞추려 했더니 서버에 표가 없었다.
  const extras = also.map((extra) => ({ ...extra, ready: false, missing: false }));
  const snapshot = () => ({ ...status, missing: extras.filter((extra) => extra.missing).map((extra) => extra.name) });
  let running = null;
  let queued = null; // 맞추는 중에 들어온 다음 요청 { options, promise, resolve }
  let carried = {}; // 다른 창 때문에 미뤄 둔 특별 요청 (full, includeFailed)
  let attempts = 0;
  let lastDoneMs = 0;
  let retryTimer = null;
  let pokeTimer = null;
  let periodicTimer = null;
  let stopped = false;

  const isOffline = () => Boolean(win.navigator) && win.navigator.onLine === false;

  function emit() {
    if (stopped) return;
    try {
      onStatus(snapshot());
    } catch (error) {
      console.error(error);
    }
  }

  function notifyExtra(extra, rows) {
    if (stopped || !rows.length || !extra.onChanged) return;
    try {
      extra.onChanged(rows);
    } catch (error) {
      console.error(error);
    }
  }

  async function loadReady() {
    for (const extra of extras) {
      try {
        extra.ready = Boolean(await extra.store.getMeta("ready"));
      } catch {
        // 보관소가 닫힌 뒤일 수 있다
      }
    }
  }

  async function setReady(extra, ready) {
    extra.missing = !ready;
    if (extra.ready === ready) return;
    extra.ready = ready;
    try {
      await extra.store.setMeta("ready", ready);
    } catch {
      // 보관소가 닫힌 뒤일 수 있다
    }
  }

  /** 함께 맞출 것 하나를 맞춘다. 서버에 표가 없으면 건너뛴다 (그 밖의 문제는 그대로 넘긴다). */
  async function syncExtra(extra, options) {
    try {
      await syncOnce({
        store: extra.store,
        remote: extra.remote,
        codec: extra.codec,
        ...options,
        afterPull: extra.afterPull || null,
        onChanged: (rows) => notifyExtra(extra, rows),
      });
    } catch (error) {
      if (!(error instanceof RemoteError) || error.kind !== "setup") throw error;
      await setReady(extra, false);
      return;
    }
    await setReady(extra, true);
  }

  /**
   * 항목을 받기 전에 불린다: 함께 맞출 것들 가운데 항목보다 먼저 와야 하는 줄을 받는다
   * (폴더 잠금의 '더 잠그는' 변경. 까닭은 js/core/locks.js 의 LOCK_CODEC 에 있다).
   * 받아 적은 줄은 그것의 onChanged 로 바로 알린다. 화면이 항목보다 먼저 잠금을 알게 된다.
   *
   * 서버에 그 표가 없으면 그냥 지나간다: 받을 잠금이 없고, 표가 없다는 것은 뒤에서 그것을 맞출 때(syncExtra)
   * 알린다. 표가 없다고 이미 알려진 것은 묻지도 않는다. 표 없는 서버에 맞출 때마다 실패하는 요청이 하나만
   * 가게 하려는 것이다 (표가 생겼는지는 syncExtra 가 매번 확인한다).
   * 그 밖의 문제는 그대로 넘겨 이번 맞추기를 멈춘다 (항목을 맞추다 실패한 것과 똑같이 다뤄진다).
   * 잠금을 받지 못한 채 항목부터 받으면, 다른 기기에서 잠근 폴더의 내용이 이 기기에 잠기지 않은 채 나타난다.
   *
   * 돌려주는 값: 이번에 물어보니 서버에 표가 없던 것들 (이번 맞추기의 먼저 올리기도 건너뛴다)
   */
  async function receiveExtrasFirst() {
    const absent = new Set();
    for (const extra of extras) {
      if (stopped) break;
      if (!extra.codec?.goesFirst || extra.missing) continue;
      try {
        await receiveFirst({
          store: extra.store,
          remote: extra.remote,
          codec: extra.codec,
          onChanged: (rows) => notifyExtra(extra, rows),
        });
      } catch (error) {
        if (!(error instanceof RemoteError) || error.kind !== "setup") throw error;
        absent.add(extra);
      }
    }
    return absent;
  }

  /**
   * 항목을 올리기 직전에 불린다: 함께 맞출 것들 가운데 항목보다 먼저 올라가야 하는 줄을 올린다.
   * 서버에 그 표가 없으면 그냥 지나간다: 잠금을 모르는 서버는 어차피 가려 주지 못하고, 표가 없다는 것은
   * 뒤에서 그것을 맞출 때(syncExtra) 알린다. 표가 없다고 알려진 것(absent: 방금 먼저 받다가 알게 된 것)은
   * 보내 보지도 않는다. 그 밖의 문제는 그대로 넘겨 이번 맞추기를 멈춘다.
   * 잠근 것을 서버에 알리지 못한 채로 그 폴더의 항목만 올라가면 안 되기 때문이다 (다음 시도에 함께 올라간다).
   */
  async function sendExtrasFirst(options, absent) {
    for (const extra of extras) {
      if (!extra.codec?.goesFirst || extra.missing || absent.has(extra)) continue;
      try {
        await sendFirst({
          store: extra.store,
          remote: extra.remote,
          codec: extra.codec,
          includeFailed: Boolean(options.includeFailed),
          onChanged: (rows) => notifyExtra(extra, rows),
        });
      } catch (error) {
        if (!(error instanceof RemoteError) || error.kind !== "setup") throw error;
      }
    }
  }

  /**
   * 맞추는 도중 기기 안 보관소에 무언가 적힐 때마다 불린다. 맞추기가 끝까지 가지 못해도
   * 그때까지 받은 것은 화면에 나타나야 한다 (다음 맞추기는 그 줄들을 다시 알려 주지 않는다).
   */
  function notifyChanged(items) {
    if (stopped || !items.length) return;
    try {
      onChanged(items);
    } catch (error) {
      console.error(error);
    }
  }

  async function refreshCounts() {
    try {
      let { waiting, failed } = await store.countPending();
      for (const extra of extras) {
        if (!extra.ready) continue;
        const counts = await extra.store.countPending();
        waiting += counts.waiting;
        failed += counts.failed;
      }
      status.waiting = waiting;
      status.failed = failed;
    } catch {
      // 보관소가 닫힌 뒤일 수 있다
    }
  }

  async function loadLastSync() {
    try {
      const saved = await store.getMeta("lastSyncAt");
      if (saved && (!status.lastSyncAt || saved > status.lastSyncAt)) status.lastSyncAt = saved;
    } catch {
      // 보관소가 닫힌 뒤일 수 있다
    }
  }

  function scheduleRetry(delay) {
    clearTimeout(retryTimer);
    if (stopped) return;
    retryTimer = setTimeout(() => request(), delay);
  }

  function fail(phase, error) {
    status.phase = phase;
    status.message = error?.message || "";
    status.code = error instanceof RemoteError ? [error.status || "", error.code || ""].filter(Boolean).join(" ") : "";
    const slow = phase === "setup" || phase === "auth" || error?.kind === "permission";
    scheduleRetry(slow ? SLOW_RETRY : RETRY_STEPS[Math.min(attempts, RETRY_STEPS.length - 1)]);
    attempts += 1;
  }

  /** 한 번 맞춰 본다. 성공하면 결과 숫자를, 실패하면 null 을 돌려준다. */
  async function attempt(options, allowRefresh = true) {
    if (isOffline()) {
      fail("offline", null);
      return null;
    }
    // 로그인 정보가 오래됐는데 서버에 닿지 않으면 확인이 수십 초 걸릴 수 있다.
    // 그동안 '맞추는 중'으로 보이지 않도록 정해진 시간만 기다린다.
    const session = await settleWithin(getSession, sessionWaitMs);
    if (stopped) return null;
    if (!session) {
      // 로그인이 정말 풀린 경우에는 앱이 로그인 화면으로 돌아가며 이 일을 멈춘다.
      // 여기 남아 있다면 연결이 안 되어 확인하지 못한 것이다.
      fail("offline", null);
      return null;
    }

    let stats;
    try {
      // 순서: 잠금 먼저 받기 → 항목(받기 → 잠금 먼저 올리기 → 올리기) → 함께 맞출 것들을 차례로.
      // '전체 다시 맞추기'여도 먼저 받기는 평소처럼 새 줄만 받는다. 처음부터 다시 받는 일은 제 차례에 한다.
      const absent = await receiveExtrasFirst();
      if (stopped) return null;
      stats = await syncOnce({ store, remote, ...options, onChanged: notifyChanged, beforePush: () => sendExtrasFirst(options, absent) });
      for (const extra of extras) {
        if (stopped) return null;
        await syncExtra(extra, options);
      }
    } catch (error) {
      if (stopped) return null;
      if (!(error instanceof RemoteError)) {
        fail("error", error);
        return null;
      }
      if (error.kind === "auth" && allowRefresh) {
        let refreshed = false;
        let unreachable = null;
        try {
          refreshed = Boolean(await orUnreachable(refreshSession, sessionWaitMs));
        } catch (refreshError) {
          // 연결이 끊겨 새 로그인 정보를 받지 못한 것은 로그인이 풀린 것과 다르다.
          if (refreshError instanceof RemoteError && refreshError.kind === "network") unreachable = refreshError;
        }
        if (stopped) return null;
        if (refreshed) return attempt(options, false);
        if (unreachable) {
          fail("offline", unreachable);
          return null;
        }
      }
      fail({ network: "offline", auth: "auth", setup: "setup" }[error.kind] || "error", error);
      return null;
    }
    if (stopped) return null;

    attempts = 0;
    lastDoneMs = Date.now();
    clearTimeout(retryTimer);
    status.phase = "idle";
    status.message = "";
    status.code = "";
    status.lastSyncAt = new Date().toISOString();
    return { pulled: stats.pulled, pushed: stats.pushed, failed: stats.failed, trashed: stats.trashed };
  }

  async function run(options) {
    const merged = { ...carried, ...options };
    let result = { outcome: "failed", stats: null };
    if (!isOffline()) {
      status.phase = "syncing";
      emit();
    }
    try {
      let lock = "unsupported";
      if (lockName && win.navigator?.locks?.request) {
        try {
          lock = await win.navigator.locks.request(lockName, { ifAvailable: true }, async (held) => {
            if (!held) return "busy";
            const stats = await attempt(merged);
            if (stats) result = { outcome: "done", stats };
            return "held";
          });
        } catch {
          // 잠금 기능을 쓸 수 없는 환경이면 잠금 없이 맞춘다.
          lock = "unsupported";
        }
      }
      if (lock === "unsupported") {
        const stats = await attempt(merged);
        if (stats) result = { outcome: "done", stats };
      }
      if (lock === "busy") {
        // 같은 기기의 다른 창이 맞추는 중이다. 조금 뒤에 다시 본다.
        // (바뀐 항목은 그 창이 알려 주므로 목록은 이미 최신이다.)
        result = { outcome: "busy", stats: null };
        carried = {};
        if (merged.full) carried.full = true;
        if (merged.includeFailed) carried.includeFailed = true;
        await loadLastSync();
        await loadReady();
        scheduleRetry(BUSY_RETRY);
      } else {
        carried = {};
      }
    } catch (error) {
      if (!stopped) fail("error", error);
    }
    await refreshCounts();
    emit();
    return stopped ? STOPPED : result;
  }

  /**
   * 지금 맞춘다. 이미 맞추는 중이면 끝난 뒤 한 번 더 맞춘다.
   * 돌려주는 약속은 요청한 맞추기가 끝났을 때 풀린다 (실패해도 거절하지 않는다).
   */
  function request(options = {}) {
    if (stopped) return Promise.resolve(STOPPED);
    clearTimeout(pokeTimer);
    if (running) {
      if (!queued) {
        let resolve;
        const promise = new Promise((done) => {
          resolve = done;
        });
        queued = { options: {}, promise, resolve };
      }
      Object.assign(queued.options, options);
      return queued.promise;
    }
    running = run(options).then((result) => {
      running = null;
      const next = queued;
      queued = null;
      if (next) {
        if (stopped) next.resolve(STOPPED);
        else request(next.options).then(next.resolve);
      }
      return result;
    });
    return running;
  }

  const onVisible = () => {
    if (win.document.visibilityState !== "visible") return;
    // 창을 자주 오갈 때마다 서버를 부르지 않도록, 방금 맞췄으면 건너뛴다.
    if (status.phase === "idle" && Date.now() - lastDoneMs < RETURN_GAP) return;
    request();
  };
  const onPageShow = (event) => {
    // 뒤로 가기로 되살아난 화면만 다룬다 (처음 열 때는 start() 가 이미 맞춘다).
    if (event?.persisted) request();
  };
  const onOnline = () => request();
  const onOffline = () => {
    if (!running) {
      status.phase = "offline";
      emit();
    }
  };

  return {
    get status() {
      return snapshot();
    },

    start() {
      win.document.addEventListener("visibilitychange", onVisible);
      win.addEventListener("online", onOnline);
      win.addEventListener("offline", onOffline);
      win.addEventListener("pageshow", onPageShow);
      periodicTimer = setInterval(() => {
        if (win.document.visibilityState === "visible" && !running) request();
      }, PERIODIC);
      Promise.all([loadReady().then(refreshCounts), loadLastSync()]).then(emit);
      return request();
    },

    /** 이 기기에서 무언가 바꾼 직후에 부른다. 잠깐 모았다가 한 번에 올린다. */
    poke() {
      if (stopped) return;
      refreshCounts().then(emit);
      clearTimeout(pokeTimer);
      pokeTimer = setTimeout(() => request(), DEBOUNCE);
    },

    /** 같은 기기의 다른 창이 무언가 바꿨을 때: 숫자만 다시 센다. */
    recount() {
      if (stopped) return;
      Promise.all([loadReady().then(refreshCounts), loadLastSync()]).then(emit);
    },

    request,

    stop() {
      stopped = true;
      clearTimeout(retryTimer);
      clearTimeout(pokeTimer);
      clearInterval(periodicTimer);
      win.document.removeEventListener("visibilitychange", onVisible);
      win.removeEventListener("online", onOnline);
      win.removeEventListener("offline", onOffline);
      win.removeEventListener("pageshow", onPageShow);
      if (queued) {
        queued.resolve(STOPPED);
        queued = null;
      }
    },
  };
}
