// 폴더 목록: 폴더를 직접 만들고, 이름을 바꾸고, 옮기고, 지우고, 순서를 정하는 규칙.
//
// 원칙
// - 항목이 어느 폴더에 있는지는 항목의 folder 칸("개발/웹" 같은 경로 글자)이 정한다. 예전 그대로다.
//   그래서 폴더 이름을 바꾸거나 옮기면 그 안의 항목들의 folder 칸도 함께 고친다.
// - 여기서 다루는 '폴더 줄'은 그 경로가 "있다"는 것과 "몇 번째로 보일지"만 적는다.
//   그래서 빈 폴더도 남고, 직접 정한 순서도 기기끼리 맞춰진다.
// - 폴더 줄의 식별자는 사용자와 경로에서 계산한다. 두 기기가 같은 경로의 폴더를 따로 만들어도
//   같은 줄이 되어, 겹치지 않고 나중에 고친 쪽으로 합쳐진다.
// - 화면에 보이는 폴더 = 살아 있는 폴더 줄 + 항목이 들어 있는 경로 (와 그 위 단계들).
//
// 이 파일의 '계획(plan)'은 기기 안 보관소에 한 번에 적을 변경 묶음이다 (js/core/store.js 의 applyPlan).
//   { items: [{ id, patch, evenDeleted }], newItems: [항목], folders: [{ op, path, sortOrder, mark }], locks: [{ op, ... }] }
//   folders 의 op: 'ensure'(없으면 만든다) | 'adopt'(한 번도 만든 적 없을 때만 만든다) | 'remove'(지운다) |
//       'order'(만들고 순서를 정한다)
//   locks 는 폴더 잠금(js/core/locks.js)에 대한 지시다. 여기서는 폴더가 옮겨지거나 없어질 때 잠금을 함께
//   옮기거나 푸는 것만 넣는다: { op: 'follow', from, to } | { op: 'drop', path }.
//   잠금은 경로에 걸려 있어서, 폴더의 경로를 바꾸는 묶음 안에서 함께 옮기지 않으면 잠근 폴더가 조용히 풀린다.

import { cleanFolder, isInTrash, LIMITS, nextEditedAt, toIso } from "./model.js";

export const FOLDER_NAME_MAX = 60;
export const ORDER_MAX = 100000;

// ------------------------------------------------------------ 식별자 계산 (SHA-256)

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * SHA-256. 브라우저에 들어 있는 것은 답을 기다려야 해서(비동기) 기기 안 보관소에 적는 도중에는
 * 쓸 수 없다. 그래서 바로 답하는 것을 따로 둔다. 정수 계산만 쓰므로 어느 브라우저에서나 답이 같다.
 * bytes: Uint8Array → Uint8Array(32)
 */
export function sha256(bytes) {
  const length = bytes.length;
  const padded = new Uint8Array((((length + 8) >> 6) + 1) << 6);
  padded.set(bytes);
  padded[length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(length / 0x20000000));
  view.setUint32(padded.length - 4, (length << 3) >>> 0);

  const state = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, h] = state;
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + s1 + ch + K[i] + w[i]) | 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    state[0] += a;
    state[1] += b;
    state[2] += c;
    state[3] += d;
    state[4] += e;
    state[5] += f;
    state[6] += g;
    state[7] += h;
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i += 1) outView.setUint32(i * 4, state[i]);
  return out;
}

/**
 * 폴더 줄의 식별자. 같은 사용자의 같은 경로는 어느 기기에서 계산해도 같다.
 * (이 계산법을 바꾸면 기기마다 다른 줄이 생기므로 바꾸지 않는다.)
 */
export function folderId(userId, path) {
  const hash = sha256(new TextEncoder().encode(`gaegol-storage/folder\n${String(userId).toLowerCase()}\n${path}`));
  hash[6] = (hash[6] & 0x0f) | 0x80;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  let hex = "";
  for (let i = 0; i < 16; i += 1) hex += hash[i].toString(16).padStart(2, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ------------------------------------------------------------ 경로 다루기

/** 윗단계 폴더의 경로. 맨 위 폴더면 빈 글자 */
export function parentOf(path) {
  const cut = path.lastIndexOf("/");
  return cut === -1 ? "" : path.slice(0, cut);
}

/** 경로의 마지막 단계 이름 */
export function nameOf(path) {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function joinPath(parent, name) {
  return parent ? parent + "/" + name : name;
}

/** "a/b/c" → ["a", "a/b", "a/b/c"] */
export function chainOf(path) {
  const chain = [];
  let at = "";
  for (const name of path ? path.split("/") : []) {
    at = joinPath(at, name);
    chain.push(at);
  }
  return chain;
}

/** 경로 path 가 폴더 folder 자신이거나 그 아래인가 */
export function isWithin(path, folder) {
  return path === folder || path.startsWith(folder + "/");
}

const size = (text) => Array.from(text).length;

/**
 * 폴더 한 단계의 이름을 다듬는다. 빗금(/)은 단계를 나누는 글자라 이름에 쓸 수 없다.
 * 결과: { ok: true, name } 또는 { ok: false, reason: 'empty' | 'slash' | 'too-long' }
 */
export function cleanFolderName(value) {
  const text = String(value ?? "");
  if (text.includes("/")) return { ok: false, reason: "slash" };
  const name = cleanFolder(text);
  if (!name) return { ok: false, reason: "empty" };
  if (size(name) > FOLDER_NAME_MAX) return { ok: false, reason: "too-long" };
  return { ok: true, name };
}

// ------------------------------------------------------------ 폴더 줄 한 개의 모양

function cleanOrder(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 0 && n <= ORDER_MAX ? n : null;
}

/**
 * 사람이 정한 것이 아니라 앱이 저절로 만든 폴더 줄에 적는 수정 시각 (가장 오래된 시각).
 *
 * 저절로 만드는 경우: 줄이 없던 예전 폴더를 폴더 목록에 올릴 때(adopt), 항목을 넣은 폴더의 줄이
 * 아직 없어서 만들 때(auto 가 붙은 ensure). 이런 줄에 '지금' 시각을 적으면, 다른 기기에서 그보다
 * 먼저 사람이 한 결정(순서 정하기, 삭제)이 나중에 서버에 도착했을 때 '더 오래된 수정'이라며 버려진다.
 * 가장 오래된 시각으로 적어 두면 사람이 한 결정은 언제 도착하든 이 줄을 이긴다.
 */
export const AUTO_EDITED_AT = new Date(0).toISOString();

/** 새 폴더 줄 (서버에 올릴 것으로 표시된 상태) */
export function createFolder({ id, path, sortOrder = null }, nowMs = Date.now()) {
  const nowIso = new Date(nowMs).toISOString();
  return {
    id,
    path,
    sortOrder: cleanOrder(sortOrder),
    createdAt: nowIso,
    editedAt: nowIso,
    deletedAt: null,
    rev: 0,
    updatedAt: null,
    dirty: 1,
    syncError: null,
  };
}

/** 폴더 줄을 고친 새 줄. patch 에 들어 있는 칸(sortOrder, deletedAt)만 바뀐다. */
export function editFolder(folder, patch, nowMs = Date.now()) {
  const next = { ...folder };
  if ("sortOrder" in patch) next.sortOrder = cleanOrder(patch.sortOrder);
  if ("deletedAt" in patch) next.deletedAt = toIso(patch.deletedAt);
  next.editedAt = nextEditedAt(folder.editedAt, nowMs);
  next.dirty = 1;
  next.syncError = null;
  return { ok: true, item: next };
}

export function folderToRow(folder) {
  return {
    id: folder.id,
    path: folder.path,
    sort_order: folder.sortOrder,
    created_at: folder.createdAt,
    edited_at: folder.editedAt,
    deleted_at: folder.deletedAt,
  };
}

export function folderFromRow(row) {
  return {
    id: row.id,
    // 다른 방법으로 들어온 줄이라도 앱이 쓰는 모양으로 다듬어 받는다 (빈 단계나 앞뒤 빗금이 없도록).
    path: cleanFolder(row.path),
    sortOrder: cleanOrder(row.sort_order),
    createdAt: toIso(row.created_at) || toIso(row.edited_at) || new Date(0).toISOString(),
    editedAt: toIso(row.edited_at) || new Date(0).toISOString(),
    deletedAt: toIso(row.deleted_at),
    rev: Number(row.rev) || 0,
    updatedAt: toIso(row.updated_at),
    dirty: 0,
    syncError: null,
  };
}

/** 서버 제약에 걸릴 내용이 있는지 미리 본다. 문제가 없으면 null. */
export function findFolderProblem(folder) {
  if (!folder.path || folder.path !== cleanFolder(folder.path)) return "폴더 이름이 올바르지 않습니다";
  if (size(folder.path) > LIMITS.folder) return "폴더 이름이 너무 깁니다";
  if (!toIso(folder.createdAt) || !toIso(folder.editedAt)) return "날짜가 올바르지 않습니다";
  return null;
}

/** 기기 안 보관소와 맞추기 절차가 폴더 줄을 다룰 때 쓰는 규칙 묶음 */
export const FOLDER_CODEC = Object.freeze({
  toRow: folderToRow,
  fromRow: folderFromRow,
  findProblem: findFolderProblem,
  edit: editFolder,
});

// ------------------------------------------------------------ 목록과 나무

/**
 * 살아 있는 폴더 줄을 경로별로 하나씩. 같은 경로의 줄이 여럿이면 가장 나중에 고친 줄이 그 경로를
 * 대표하고, 그 줄이 지운 줄이면 그 경로는 지워진 것이다.
 * 결과: Map(경로 → 폴더 줄)
 */
export function liveFolders(folders) {
  const latest = new Map();
  for (const folder of folders) {
    if (!folder.path) continue;
    const seen = latest.get(folder.path);
    if (!seen || isNewerFolder(folder, seen)) latest.set(folder.path, folder);
  }
  for (const [path, folder] of latest) if (folder.deletedAt) latest.delete(path);
  return latest;
}

/** 같은 경로의 두 줄 가운데 a 가 그 경로를 대표하는가 (나중에 고친 쪽) */
export function isNewerFolder(a, b) {
  if (a.editedAt !== b.editedAt) return a.editedAt > b.editedAt;
  if (a.rev !== b.rev) return a.rev > b.rev;
  return a.id > b.id;
}

function byOrder(a, b) {
  const ao = a.sortOrder === null ? Infinity : a.sortOrder;
  const bo = b.sortOrder === null ? Infinity : b.sortOrder;
  if (ao !== bo) return ao < bo ? -1 : 1;
  return a.name.localeCompare(b.name, "ko") || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

/**
 * 폴더 나무. 각 마디: { name, path, count(바로 안의 항목), total(아래 포함), sortOrder, children }
 * 직접 순서를 정한 폴더가 먼저 그 순서대로, 나머지는 가나다순으로 뒤에 온다.
 * also: 폴더 줄도 항목도 없지만 나무에 마디로 나와야 하는 경로들. 닫혀 있는 잠금의 문이 쓴다
 *   (js/core/locks.js 의 shownState: 가리는 중에는 문 안의 줄과 항목을 넘기지 않으므로, 문의 이름이 나오게 따로 알려 준다).
 */
export function buildFolderTree(items, folders = [], also = []) {
  const live = liveFolders(folders);
  const root = { name: "", path: "", count: 0, total: 0, sortOrder: null, children: [], index: new Map() };
  const step = (node, name) => {
    let child = node.index.get(name);
    if (!child) {
      const path = joinPath(node.path, name);
      child = { name, path, count: 0, total: 0, sortOrder: live.get(path)?.sortOrder ?? null, children: [], index: new Map() };
      node.index.set(name, child);
      node.children.push(child);
    }
    return child;
  };
  for (const path of [...live.keys(), ...also]) {
    if (!path) continue;
    let node = root;
    for (const name of path.split("/")) node = step(node, name);
  }
  for (const item of items) {
    if (item.deletedAt || !item.folder) continue;
    let node = root;
    for (const name of item.folder.split("/")) {
      node = step(node, name);
      node.total += 1;
    }
    node.count += 1;
  }
  const finish = (node) => {
    delete node.index;
    node.children.sort(byOrder);
    node.children.forEach(finish);
  };
  finish(root);
  return root.children;
}

/** 나무를 화면에 보이는 순서의 한 줄 목록으로: [{ path, name, depth, count, total, children(수) }] */
export function flattenTree(nodes, depth = 0, out = []) {
  for (const node of nodes) {
    out.push({ path: node.path, name: node.name, depth, count: node.count, total: node.total, children: node.children.length });
    flattenTree(node.children, depth + 1, out);
  }
  return out;
}

function findNode(nodes, path) {
  let level = nodes;
  let found = null;
  for (const step of chainOf(path)) {
    found = level.find((node) => node.path === step) || null;
    if (!found) return null;
    level = found.children;
  }
  return found;
}


// ------------------------------------------------------------ 계획 만들기

const emptyPlan = () => ({ items: [], newItems: [], folders: [], locks: [] });

/**
 * 계획을 세울 때 보는 지금의 모습. state.items 와 state.folders 는 한 번만 읽는다
 * (Map 의 values() 처럼 한 번만 돌 수 있는 것을 넘겨도 된다).
 */
function snapshot(state) {
  const items = [...state.items];
  const folders = [...state.folders];
  return { items, folders, tree: buildFolderTree(items, folders) };
}

/** 폴더 path 와 그 아래에 지금 보이는 모든 폴더의 경로 */
function shownWithin(node) {
  return [node.path, ...flattenTree(node.children).map((inner) => inner.path)];
}

/**
 * 새 폴더. parent 는 윗단계 폴더의 경로(맨 위면 빈 글자).
 * 결과: { ok: true, path, plan } 또는 { ok: false, reason }
 *   reason: 'empty' | 'slash' | 'too-long' | 'no-parent' | 'exists'
 */
export function planCreate(state, { parent = "", name }) {
  const cleaned = cleanFolderName(name);
  if (!cleaned.ok) return cleaned;
  const { tree } = snapshot(state);
  if (parent && !findNode(tree, parent)) return { ok: false, reason: "no-parent" };
  const path = joinPath(parent, cleaned.name);
  if (size(path) > LIMITS.folder) return { ok: false, reason: "too-long" };
  if (findNode(tree, path)) return { ok: false, reason: "exists" };
  const plan = emptyPlan();
  plan.folders.push({ op: "ensure", path });
  return { ok: true, path, plan };
}

/**
 * 폴더(와 그 아래 전부)를 다른 경로로 옮긴다. 이름 바꾸기와 다른 폴더 아래로 옮기기가 모두 이것이다.
 * 휴지통에 있는 항목의 폴더도 함께 고친다 (되살렸을 때 옛 이름의 폴더가 다시 생기지 않도록).
 */
function planRelocate({ items, folders, tree }, from, to, nowMs) {
  const node = findNode(tree, from);
  if (!node) return { ok: false, reason: "missing" };
  if (to === from) return { ok: true, path: to, plan: emptyPlan(), unchanged: true, moved: 0 };
  if (isWithin(to, from)) return { ok: false, reason: "into-itself" };
  if (findNode(tree, to)) return { ok: false, reason: "exists" };

  const moved = (path) => to + path.slice(from.length);
  const live = liveFolders(folders);
  const shown = shownWithin(node);
  const touched = items.filter((item) => item.folder && isWithin(item.folder, from) && (!item.deletedAt || isInTrash(item, nowMs)));
  for (const path of [...shown, ...touched.map((item) => item.folder)]) {
    if (size(moved(path)) > LIMITS.folder) return { ok: false, reason: "too-long" };
  }

  const plan = emptyPlan();
  const sameParent = parentOf(from) === parentOf(to);
  plan.folders.push({ op: "ensure", path: to });
  for (const path of shown) {
    // 옛 경로에는 줄이 없었더라도 '지웠다'는 줄을 남긴다. 다른 기기에 옛 경로의 항목이 남아 있어도
    // 옛 이름의 폴더가 '직접 만든 폴더'로 되살아나지 않게 하기 위해서다.
    plan.folders.push({ op: "remove", path, mark: true });
    if (!live.has(path)) continue;
    // 같은 자리에서 이름만 바꾼 폴더와, 함께 따라가는 아래 폴더들은 순서를 그대로 지닌다.
    const keepOrder = path !== from || sameParent;
    plan.folders.push({ op: "order", path: moved(path), sortOrder: keepOrder ? live.get(path).sortOrder : null });
  }
  for (const item of touched) {
    plan.items.push({
      id: item.id,
      evenDeleted: true,
      // 적는 순간에 다시 본다. 그 사이 다른 폴더로 옮겨진 항목은 건드리지 않는다.
      patch: (now) => (now.folder && isWithin(now.folder, from) ? { folder: to + now.folder.slice(from.length) } : null),
    });
  }
  // 이 폴더나 그 아래 폴더에 걸린 잠금이 새 경로로 따라간다. 어떤 잠금이 있는지는 여기서 알 필요가 없다:
  // 적는 순간에 보관소에 들어 있는 잠금 줄을 보고 옮긴다 (store.js 의 applyPlan).
  plan.locks.push({ op: "follow", from, to });
  return { ok: true, path: to, plan, unchanged: false, moved: touched.filter((item) => !item.deletedAt).length };
}

/**
 * 이름 바꾸기.
 * 결과: { ok: true, path(새 경로), plan, unchanged, moved(함께 옮겨지는 항목 수) } 또는 { ok: false, reason }
 *   reason: 'empty' | 'slash' | 'too-long' | 'missing' | 'exists'
 */
export function planRename(state, { path, name }, nowMs = Date.now()) {
  const cleaned = cleanFolderName(name);
  if (!cleaned.ok) return cleaned;
  return planRelocate(snapshot(state), path, joinPath(parentOf(path), cleaned.name), nowMs);
}

/**
 * 다른 폴더 아래로 옮기기. parent 가 빈 글자면 맨 위로 꺼낸다.
 *   reason: 'missing' | 'no-parent' | 'into-itself' | 'exists' | 'too-long'
 */
export function planMove(state, { path, parent = "" }, nowMs = Date.now()) {
  const snap = snapshot(state);
  if (parent) {
    if (isWithin(parent, path)) return { ok: false, reason: "into-itself" };
    if (!findNode(snap.tree, parent)) return { ok: false, reason: "no-parent" };
  }
  return planRelocate(snap, path, joinPath(parent, nameOf(path)), nowMs);
}

/**
 * 폴더(와 그 아래 폴더 전부)를 지운다.
 * mode 'move': 안의 항목을 target 폴더로 옮긴다 (빈 글자면 폴더 없음). 아래 폴더의 항목도 모두 target 에 모인다.
 *   이미 휴지통에 있던 항목은 옮기지 않는다. 있던 폴더의 경로를 그대로 지닌다.
 * mode 'trash': 안의 항목을 휴지통으로 보낸다. 항목은 폴더 경로를 그대로 지니므로, 되살리면 폴더도 다시 생긴다.
 * 결과: { ok: true, plan, items(영향받는 항목 수), folders(함께 지워지는 아래 폴더 수), unlocks } 또는 { ok: false, reason }
 *   unlocks: 이 폴더와 그 아래에 걸린 폴더 잠금을 함께 푸는가 (참일 때만 계획에 잠금을 푸는 지시가 들어 있다).
 *     'move' 이고, 이 폴더나 그 아래에 있던 항목이 지금 휴지통에 하나도 없을 때만 참이다. 거짓이면 잠금은 그대로 남는다.
 *     그래서 state.items 에는 지운 항목도 빠짐없이 들어 있어야 한다 (화면에 보이는 것만 넘기면 휴지통의 항목을 보지 못한다).
 *     잠금이 실제로 걸려 있는지는 여기서 알지 못한다 (걸린 잠금이 없으면 참이어도 풀리는 것이 없다).
 *   reason: 'missing' | 'no-target' | 'into-itself'
 */
export function planDelete(state, { path, mode = "move", target = "" }, nowMs = Date.now()) {
  const { items, tree } = snapshot(state);
  const node = findNode(tree, path);
  if (!node) return { ok: false, reason: "missing" };
  const trash = mode === "trash";
  if (!trash && target) {
    if (isWithin(target, path)) return { ok: false, reason: "into-itself" };
    if (!findNode(tree, target)) return { ok: false, reason: "no-target" };
  }

  const plan = emptyPlan();
  const shown = shownWithin(node);
  // 줄이 없던 경로에도 '지웠다'는 줄을 남긴다. 다른 기기에 이 폴더의 항목이 남아 있어도
  // 지운 폴더가 '직접 만든 폴더'로 되살아나지 않게 하기 위해서다.
  for (const inner of shown) plan.folders.push({ op: "remove", path: inner, mark: true });
  // 받는 폴더는 이미 보이는 폴더다. 줄이 아직 없어서 만들게 되더라도 사람이 새로 정한 것은 아니다.
  if (!trash && target) plan.folders.push({ op: "ensure", path: target, auto: true });

  const deletedAt = new Date(nowMs).toISOString();
  const inside = items.filter((item) => item.folder && isWithin(item.folder, path));
  const affected = inside.filter((item) => !item.deletedAt);
  for (const item of affected) {
    plan.items.push({
      id: item.id,
      patch: (now) => {
        if (now.deletedAt || !now.folder || !isWithin(now.folder, path)) return null;
        return trash ? { deletedAt } : { folder: target };
      },
    });
  }
  // 이 폴더와 그 아래에 걸린 잠금은, 가릴 것이 하나도 남지 않을 때만 푼다: 항목을 다른 곳으로 옮기고,
  // 이 폴더나 그 아래에 있던 항목이 휴지통에도 없을 때다 (잠글 폴더가 없어지고 항목도 모두 떠났다).
  // 휴지통의 항목은 있던 폴더의 경로를 그대로 지닌다. 지금 휴지통으로 보내는 것도, 전부터 휴지통에 있던 것도
  // 그렇다. 잠금이 남아 있어야 그 항목이 휴지통에서도 가려지고, 되살렸을 때 다시 생기는 폴더도 잠긴 채로 돌아온다.
  // 사람은 살아 있는 항목을 어디로 보낼지만 정했다. 휴지통에 있던 것까지 드러내라고 한 적은 없다.
  // 휴지통에 보이는 기간이 지난 항목은 어디에도 보이지 않으므로 따지지 않는다.
  const unlocks = !trash && !inside.some((item) => isInTrash(item, nowMs));
  if (unlocks) plan.locks.push({ op: "drop", path });
  return { ok: true, plan, items: affected.length, folders: shown.length - 1, unlocks };
}

/**
 * 같은 단계 안에서 한 칸 위(direction -1)나 아래(+1)로 옮긴다.
 * 그 단계의 폴더 모두에 지금 보이는 순서대로 번호를 적는다 (바뀐 번호만 실제로 적힌다).
 * 결과: { ok: true, plan, unchanged } 또는 { ok: false, reason: 'missing' }
 */
export function planReorder(state, { path, direction }) {
  const { tree } = snapshot(state);
  if (!findNode(tree, path)) return { ok: false, reason: "missing" };
  const parent = parentOf(path);
  const siblings = (parent ? findNode(tree, parent).children : tree).map((node) => node.path);
  const from = siblings.indexOf(path);
  const to = from + (direction < 0 ? -1 : 1);
  if (to < 0 || to >= siblings.length) return { ok: true, plan: emptyPlan(), unchanged: true };
  siblings.splice(from, 1);
  siblings.splice(to, 0, path);
  const plan = emptyPlan();
  siblings.forEach((sibling, index) => plan.folders.push({ op: "order", path: sibling, sortOrder: index }));
  return { ok: true, plan, unchanged: false };
}

/** 직접 정한 순서를 모두 없애 가나다순으로 되돌린다. */
export function planResetOrder(state) {
  const plan = emptyPlan();
  for (const [path, folder] of liveFolders(state.folders)) {
    if (folder.sortOrder !== null) plan.folders.push({ op: "order", path, sortOrder: null });
  }
  plan.folders.sort((a, b) => (a.path < b.path ? -1 : 1));
  return plan;
}

/**
 * 항목은 들어 있는데 폴더 줄이 한 번도 만들어진 적 없는 경로를 폴더로 올린다.
 * (옛 판에서 만든 폴더, 다른 방법으로 저장된 항목의 폴더가 여기에 해당한다.)
 * 이렇게 해 두면 모든 폴더가 "직접 지우기 전까지 남는" 같은 규칙을 따른다.
 * 지운 적이 있는 경로(지운 줄이 남아 있는 경로)는 올리지 않는다. 지운 결정을 존중한다.
 * 서버의 폴더 목록을 다 받은 직후에만 쓴다. 그래야 다른 기기에서 지운 폴더를 되살리지 않는다.
 */
export function planAdopt(state) {
  const folders = [...state.folders];
  const known = new Set(folders.map((folder) => folder.path));
  const wanted = new Set();
  const want = (path) => {
    for (const step of chainOf(path)) if (!known.has(step)) wanted.add(step);
  };
  for (const item of state.items) if (!item.deletedAt && item.folder) want(item.folder);
  for (const path of liveFolders(folders).keys()) want(path);
  const plan = emptyPlan();
  for (const path of [...wanted].sort()) {
    if (path === cleanFolder(path)) plan.folders.push({ op: "adopt", path });
  }
  return plan;
}

/**
 * planAdopt 를 기기 안 보관소에 적용한다. 맞추기 절차가 서버의 폴더 목록을 다 받은 직후에 부른다.
 * state 를 주지 않으면 보관소에서 읽는다. 돌려주는 값: 새로 만든 폴더 줄들
 */
export async function adoptFolders(store, state = null, nowMs = Date.now()) {
  const plan = planAdopt(state || { items: await store.all(), folders: await store.folders.all() });
  if (!plan.folders.length) return [];
  return (await store.applyPlan(plan, nowMs)).folders;
}

/**
 * 백업 파일에 적힌 폴더 목록을 되살린다. 지금 없는 폴더만 만들고, 있는 폴더의 순서는 건드리지 않는다.
 * 파일에 아래 폴더만 적혀 있으면("가/나"만 있고 "가"는 없으면) 윗단계 폴더도 함께 만든다.
 * entries: [{ path, sortOrder }]
 */
export function planRestore(state, entries) {
  const live = liveFolders(state.folders);
  const plan = emptyPlan();
  const seen = new Set();
  for (const entry of entries || []) {
    const path = cleanFolder(entry?.path);
    if (!path || seen.has(path) || live.has(path)) continue;
    seen.add(path);
    plan.folders.push({ op: "order", path, sortOrder: entry.sortOrder ?? null });
  }
  const parents = new Set();
  for (const path of seen) {
    for (const parent of chainOf(parentOf(path))) {
      if (!seen.has(parent) && !live.has(parent)) parents.add(parent);
    }
  }
  for (const path of parents) plan.folders.push({ op: "ensure", path });
  return plan;
}
