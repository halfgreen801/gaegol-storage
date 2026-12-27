// 기기 안 보관소와 서버를 맞추는 절차.
//
// 원칙
// - 서버는 저장할 때마다 줄에 번호(rev)를 새로 붙인다. 기기는 "마지막으로 받은 번호"만
//   기억하고, 그 뒤 번호의 줄만 받는다.
// - 같은 항목을 두 기기에서 고쳤으면 나중에 고친 쪽(edited_at)이 남는다. 이 판정은
//   기기(받을 때)와 서버(올릴 때) 양쪽에서 같은 규칙으로 한다.
// - 지운 항목도 '지웠다'는 표시가 붙은 줄로 서버에 남는다. 그래서 오래 꺼 두었던
//   기기도 지운 사실을 놓치지 않는다.

import { findProblem, toRow } from "./model.js";

/** 항목을 서버에 올릴 때 쓰는 규칙. 폴더 줄처럼 다른 것을 맞출 때는 그것의 규칙을 넘긴다. */
const ITEM_CODEC = Object.freeze({ toRow, findProblem });

export const PULL_PAGE = 500;
export const PUSH_BATCH = 100;
export const FETCH_BATCH = 50;

/**
 * 서버와 주고받다 생긴 문제.
 * kind: 'network'(연결 안 됨) | 'auth'(로그인 필요) | 'setup'(표가 아직 없음) |
 *       'permission'(권한 없음) | 'data'(이 항목의 내용을 서버가 거절) | 'server' | 'unknown'
 */
export class RemoteError extends Error {
  constructor(kind, message, { status = 0, code = "" } = {}) {
    super(message);
    this.name = "RemoteError";
    this.kind = kind;
    this.status = status;
    this.code = code;
  }
}

async function pullAll(ctx, from) {
  const { store, remote, stats } = ctx;
  let cursor = from;
  for (;;) {
    const rows = await remote.pull(cursor, PULL_PAGE);
    if (!rows.length) return;
    const last = Number(rows[rows.length - 1].rev);
    if (!(last > cursor)) {
      throw new RemoteError("server", "서버가 보낸 순서 번호가 올바르지 않습니다");
    }
    ctx.note(await store.applyRemote(rows, { full: ctx.full }));
    stats.pulled += rows.length;
    if (ctx.seen) {
      for (const row of rows) ctx.seen.add(row.id);
      if (last > ctx.maxRev) ctx.maxRev = last;
    }
    cursor = last;
  }
}

async function pushRows(ctx, batch) {
  const { store, remote, stats, codec } = ctx;
  const sendable = [];
  for (const item of batch) {
    const problem = codec.findProblem(item);
    if (problem) {
      ctx.note(await store.markFailed(item, problem));
      stats.failed += 1;
    } else {
      sendable.push(item);
    }
  }
  if (!sendable.length) return;

  let accepted;
  try {
    accepted = await remote.push(sendable.map(codec.toRow));
  } catch (error) {
    if (!(error instanceof RemoteError) || error.kind !== "data") throw error;
    // 묶음 가운데 한 줄만 문제여도 묶음 전체가 거절된다. 하나씩 다시 보내 문제의 줄을 가려낸다.
    if (sendable.length === 1) {
      ctx.note(await store.markFailed(sendable[0], error.message));
      stats.failed += 1;
      return;
    }
    for (const item of sendable) await pushRows(ctx, [item]);
    return;
  }
  ctx.note(await store.markPushed(sendable, accepted));
  stats.pushed += accepted.length;
  // 서버가 더 나중 수정을 이미 갖고 있어 받아들이지 않은 줄. 뒤에서 정리한다.
  const taken = new Set(accepted.map((row) => row.id));
  for (const item of sendable) {
    if (!taken.has(item.id)) ctx.rejected.push(item);
  }
  stats.superseded = ctx.rejected.length;
}

/**
 * 서버가 받지 않은 줄을 정리한다. 대부분은 바로 앞의 받기에서 서버의 더 새 줄이 들어와
 * 이미 정리됐다. 그래도 '올릴 것'으로 남아 있는 것만 서버의 지금 줄을 따로 받아 맞춘다.
 * (이 절차가 없으면 그런 항목은 올리기와 거절을 끝없이 되풀이한다.)
 */
async function settleRejected(ctx) {
  const { store, remote } = ctx;
  const waiting = await store.stillWaiting(ctx.rejected);
  for (let i = 0; i < waiting.length; i += FETCH_BATCH) {
    const part = waiting.slice(i, i + FETCH_BATCH);
    const rows = await remote.fetch(part.map((item) => item.id));
    ctx.note(await store.resolveRejected(part, rows));
  }
}

/**
 * 한 번 맞춘다: 받기 → 올리기 → (올린 것이 있으면) 다시 받기.
 * full: 서버의 전체 목록을 처음부터 다시 받고, 서버에 없는 항목을 휴지통으로 옮긴다.
 * includeFailed: 전에 거절당한 항목도 다시 올려 본다.
 * onChanged(항목들): 기기 안 보관소에 무언가 적을 때마다 바로 부른다. 맞추기가 중간에
 *   실패해도 그때까지 적힌 것은 화면에 나타나야 하기 때문이다.
 * codec: 올릴 때 쓰는 규칙 { toRow, findProblem }. 주지 않으면 항목의 규칙.
 *   (항목이 아닌 것을 맞출 때는 store 와 remote 도 그것의 것을 넘긴다.)
 * afterPull(): 서버의 지금 내용을 다 받은 뒤, 올리기 전에 한 번 부른다. 서버의 내용을 알아야만
 *   할 수 있는 기기 쪽 정리를 여기서 하고, 그때 바뀐 것들을 돌려준다. 방금 적은 것은 이어서 올라간다.
 * 결과: { pulled, pushed, superseded, failed, trashed, changed: 바뀐 항목들 }
 */
export async function syncOnce({
  store,
  remote,
  codec = ITEM_CODEC,
  full = false,
  includeFailed = false,
  nowMs = Date.now(),
  onChanged = null,
  afterPull = null,
}) {
  const stats = { pulled: 0, pushed: 0, superseded: 0, failed: 0, trashed: 0, changed: [] };
  const ctx = {
    store,
    remote,
    codec,
    stats,
    full,
    seen: full ? new Set() : null,
    maxRev: 0,
    rejected: [],
    note(items) {
      if (!items.length) return;
      stats.changed.push(...items);
      if (onChanged) onChanged(items);
    },
  };

  const cursor = full ? 0 : Number(await store.getMeta("cursor")) || 0;
  await pullAll(ctx, cursor);
  if (full) {
    const trashed = await store.trashMissing(ctx.seen, new Date(nowMs).toISOString());
    stats.trashed = trashed.length;
    ctx.note(trashed);
    // 서버를 예전 상태로 되돌린 뒤라면 번호가 뒤로 갔을 수 있다. 방금 본 것에 맞춘다.
    await store.setMeta("cursor", ctx.maxRev);
    ctx.full = false;
    ctx.seen = null;
  }
  if (afterPull) ctx.note((await afterPull()) || []);

  const dirty = await store.getDirty({ includeFailed });
  for (let i = 0; i < dirty.length; i += PUSH_BATCH) {
    await pushRows(ctx, dirty.slice(i, i + PUSH_BATCH));
  }

  if (stats.pushed || ctx.rejected.length) {
    await pullAll(ctx, Number(await store.getMeta("cursor")) || 0);
  }
  if (ctx.rejected.length) await settleRejected(ctx);

  await store.setMeta("lastSyncAt", new Date(nowMs).toISOString());
  return stats;
}
