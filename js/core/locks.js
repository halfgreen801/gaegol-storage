// 폴더 잠금: 잠근 폴더와 잠금 번호(PIN)의 규칙. 화면을 다루는 코드는 여기에 없다.
//
// 원칙
// - 화면 잠금이다. 암호화가 아니다. 잠금 번호를 넣기 전에는 잠근 폴더와 그 아래 폴더의 내용을 화면에
//   보여 주지 않을 뿐이고, 자료는 기기와 서버에 그대로 들어 있다.
// - 잠금은 항목이나 폴더 줄의 칸이 아니라 따로 둔 '잠금 줄'에 적는다 (기기 안 locks, 서버 storage_locks).
//   칸으로 두면, 잠근 것을 아직 모르는 기기가 그 줄의 다른 칸을 고쳐 올릴 때 "나중에 고친 줄이 통째로
//   남는다"는 규칙 때문에 잠금 표시가 조용히 지워진다.
// - 잠금 줄은 두 가지다.
//     kind 'folder'  잠근 폴더 하나. path 에 그 폴더의 경로, secret 은 빈 글자.
//     kind 'pin'     잠금 번호의 확인값. path 는 빈 글자, secret 에 확인값.
//                    잠금 번호는 하나이고, 잠근 폴더 모두에 같은 번호를 쓴다.
// - 잠금은 폴더의 경로에 건다 (폴더에는 바뀌지 않는 식별자가 없다. 이름을 바꾸면 새 폴더 줄이 된다).
//   그래서 폴더 이름을 바꾸거나 옮길 때는 잠금도 같은 묶음 안에서 따라 옮긴다 (js/core/store.js 의 applyPlan).
// - 저절로 일어나는 일은 더 잠그는 쪽으로만 간다. 사람이 풀라고 하지 않았는데 잠금이 풀리는 길을 만들지 않는다.
// - 잠금 줄도 폴더 줄과 똑같이 서버와 맞춘다 (줄마다 나중에 고친 쪽이 남고, 서버가 번호 rev 를 붙이고,
//   지운 줄은 deletedAt 이 붙은 채 남는다).

import { chainOf, liveFolders, parentOf, sha256 } from "./folders.js";
import { cleanFolder, LIMITS, nextEditedAt, toIso } from "./model.js";

/** 잠금 번호의 자릿수 (숫자만) */
export const PIN_MIN = 4;
export const PIN_MAX = 12;
/** 새 확인값을 만들 때 되풀이하는 횟수. 이미 만든 확인값은 자기 횟수를 지니고 있어, 이 값을 바꿔도 계속 쓸 수 있다. */
export const PIN_ITERATIONS = 600000;

// 읽어 들이는 확인값의 되풀이 횟수 범위. 너무 큰 횟수가 적힌 줄(깨졌거나 다른 방법으로 들어온 줄)이
// 잠금 번호를 넣을 때마다 화면을 몇 분씩 멈춰 세우지 못하게 한다.
const ITERATIONS_MIN = 1000;
const ITERATIONS_MAX = 5000000;
const SALT_BYTES = 16;
const HASH_BYTES = 32;

// ------------------------------------------------------------ 잠금 줄 한 개의 모양

/**
 * 잠금 줄의 식별자. 같은 사용자의 같은 종류·같은 경로는 어느 기기에서 계산해도 같다
 * (두 기기가 같은 폴더를 따로 잠가도 같은 줄이 된다).
 * 폴더 줄의 식별자(folders.js 의 folderId)와 같은 방법으로 계산하되 앞머리 글자가 달라서,
 * 폴더 줄의 식별자와 같은 값은 나오지 않는다.
 * (이 계산법을 바꾸면 기기마다 다른 줄이 생기므로 바꾸지 않는다. tests/unit/locks.test.js 에 값이 박혀 있다.)
 */
export function lockId(userId, kind, path = "") {
  const hash = sha256(new TextEncoder().encode(`gaegol-storage/lock\n${String(userId).toLowerCase()}\n${kind}\n${path}`));
  hash[6] = (hash[6] & 0x0f) | 0x80;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  let hex = "";
  for (let i = 0; i < 16; i += 1) hex += hash[i].toString(16).padStart(2, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** 새 잠금 줄 (서버에 올릴 것으로 표시된 상태) */
export function createLock({ id, kind, path = "", secret = "" }, nowMs = Date.now()) {
  const nowIso = new Date(nowMs).toISOString();
  return {
    id,
    kind,
    path,
    secret,
    createdAt: nowIso,
    editedAt: nowIso,
    deletedAt: null,
    rev: 0,
    updatedAt: null,
    dirty: 1,
    syncError: null,
  };
}

/** 잠금 줄을 고친 새 줄. patch 에 들어 있는 칸(secret, deletedAt)만 바뀐다. */
export function editLock(row, patch, nowMs = Date.now()) {
  const next = { ...row };
  if ("secret" in patch) next.secret = String(patch.secret ?? "");
  if ("deletedAt" in patch) next.deletedAt = toIso(patch.deletedAt);
  next.editedAt = nextEditedAt(row.editedAt, nowMs);
  next.dirty = 1;
  next.syncError = null;
  return { ok: true, item: next };
}

export function lockToRow(row) {
  return {
    id: row.id,
    kind: row.kind,
    path: row.path,
    secret: row.secret,
    created_at: row.createdAt,
    edited_at: row.editedAt,
    deleted_at: row.deletedAt,
  };
}

/**
 * 서버에서 받은 줄을 기기 안의 모양으로 바꾼다.
 * 경로와 종류는 받은 그대로 둔다 (다듬어 받으면, 다른 방법으로 들어온 이상한 줄이 엉뚱한 폴더를 잠근다).
 * 모르는 종류나 앱의 모양이 아닌 경로의 줄은 기기에 그대로 두되, 아래 pinOf 와 lockArea 가 없는 것으로 친다.
 */
export function lockFromRow(row) {
  return {
    id: row.id,
    kind: String(row.kind ?? ""),
    path: String(row.path ?? ""),
    secret: String(row.secret ?? ""),
    createdAt: toIso(row.created_at) || toIso(row.edited_at) || new Date(0).toISOString(),
    editedAt: toIso(row.edited_at) || new Date(0).toISOString(),
    deletedAt: toIso(row.deleted_at),
    rev: Number(row.rev) || 0,
    updatedAt: toIso(row.updated_at),
    dirty: 0,
    syncError: null,
  };
}

/** 서버 표(supabase/schema.sql 의 storage_locks)가 받는 확인값의 모양. 서버의 제약과 글자 하나까지 같아야 한다. */
const SECRET_SHAPE = /^pbkdf2-sha256:[0-9]{4,7}:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]{43}$/;

/** 서버 제약에 걸릴 내용이 있는지 미리 본다. 문제가 없으면 null. (서버 표의 제약과 같은 것을 본다.) */
export function findLockProblem(row) {
  const path = String(row.path ?? "");
  const secret = String(row.secret ?? "");
  if (row.kind === "folder") {
    const length = Array.from(path).length;
    if (length < 1 || length > LIMITS.folder || /(^\/|\/$|\/\/)/.test(path)) return "잠근 폴더의 이름이 올바르지 않습니다";
    if (secret !== "") return "잠금 설정의 내용이 올바르지 않습니다";
  } else if (row.kind === "pin") {
    if (path !== "" || !SECRET_SHAPE.test(secret)) return "잠금 번호의 확인값이 올바르지 않습니다";
  } else {
    return "잠금 설정의 종류가 올바르지 않습니다";
  }
  if (!toIso(row.createdAt) || !toIso(row.editedAt)) return "날짜가 올바르지 않습니다";
  return null;
}

/**
 * 맞추기 절차가 잠금 줄을 주고받을 때 쓰는 규칙 묶음.
 *
 * goesFirst(줄): 항목보다 먼저 오가야 하는 줄인가. 살아 있는 줄(더 잠그는 변경: 잠근 폴더, 잠금 번호)이 그렇다.
 *   맞추기는 항목 → 폴더 목록 → 잠금 순서로 한다. 그대로 두면 잠금이 항목보다 늦게 오가는 사이에,
 *   잠근 폴더의 항목이 잠기지 않은 채로 놓인다. 그래서 살아 있는 잠금 줄만은 양쪽에서 항목보다 먼저 주고받는다
 *   (js/core/sync.js 의 receiveFirst / sendFirst, 부르는 곳은 js/sync-controller.js).
 *   - 받을 때: 항목을 받기 전에 먼저 받는다. 새 기기에서, 또 다른 기기가 폴더를 잠그거나 잠근 폴더의 이름을
 *     바꾼 뒤에, 그 폴더의 항목이 이 기기에 잠금보다 먼저 도착해 화면에 보이지 않게 한다.
 *   - 올릴 때: 항목을 올리기 직전에 먼저 올린다. 새로 잠근 폴더에 넣은 항목이나 이름을 바꾼 잠근 폴더의 항목이
 *     새 경로로 먼저 올라가, 서버가 그것을 잠기지 않은 것으로 보고 지식창고에 내주지 않게 한다.
 *   푼 잠금('풀었다'는 줄)은 양쪽 모두 평소대로 항목 다음에 오간다. 먼저 오가면 반대의 일이 생긴다: 이름을 바꾼
 *   폴더의 항목이 아직 옛 경로에 있는데 옛 경로의 잠금부터 풀린다. 나중에 오가면 옮겨 간 항목이 다 도착할 때까지
 *   옛 경로와 새 경로가 함께 잠겨 있다. 어느 쪽이든 어긋나는 동안에는 더 잠긴 쪽으로만 어긋난다.
 */
export const LOCK_CODEC = Object.freeze({
  toRow: lockToRow,
  findProblem: findLockProblem,
  goesFirst: (row) => !row.deletedAt,
});

// ------------------------------------------------------------ 잠금 번호와 확인값
//
// 잠금 번호 자체는 어디에도 적지 않는다. 대신 번호가 맞는지 견줘 볼 수 있는 '확인값'을 적는다:
//   pbkdf2-sha256:<되풀이 횟수>:<소금 16바이트>:<결과 32바이트>     (바이트는 base64url, 채움 글자 없이)
// 결과 = PBKDF2-HMAC-SHA256(잠금 번호의 UTF-8 바이트, 소금, 되풀이 횟수).
// 이 모양은 서버 표의 제약과 다른 기기가 함께 알고 있으므로 바꾸지 않는다 (바꾸려면 새 앞머리 글자로 더한다).
// 숫자 몇 자리는 경우의 수가 적어서, 확인값을 읽을 수 있는 사람(계정에 들어온 사람, 이 기기를 쓸 수 있어
// 개발자 도구를 여는 사람)은 번호를 알아낼 수 있다. 그런 사람은 어차피 자료도 읽을 수 있다 (화면 잠금이므로).

/**
 * 사람이 넣은 잠금 번호를 살핀다. 숫자(0~9)만, PIN_MIN 자리 이상 PIN_MAX 자리 이하.
 * 앞뒤의 빈칸은 뗀다 (붙여 넣다 딸려 온 것). 가운데 빈칸이나 다른 글자가 있으면 받지 않는다.
 * 결과: { ok: true, pin } 또는 { ok: false, reason: 'empty' | 'digits' | 'short' | 'long' }
 */
export function cleanPin(value) {
  const pin = String(value ?? "").trim();
  if (!pin) return { ok: false, reason: "empty" };
  if (!/^[0-9]+$/.test(pin)) return { ok: false, reason: "digits" };
  if (pin.length < PIN_MIN) return { ok: false, reason: "short" };
  if (pin.length > PIN_MAX) return { ok: false, reason: "long" };
  return { ok: true, pin };
}

const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function toBase64url(bytes) {
  let text = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    text += BASE64URL[a >> 2] + BASE64URL[((a & 3) << 4) | (b >> 4)];
    if (i + 1 < bytes.length) text += BASE64URL[((b & 15) << 2) | (c >> 6)];
    if (i + 2 < bytes.length) text += BASE64URL[c & 63];
  }
  return text;
}

/** base64url 글자를 바이트로. 그 글자들이 아닌 것이 섞여 있으면 null. */
function fromBase64url(text) {
  const bytes = new Uint8Array(Math.floor((text.length * 6) / 8));
  let held = 0;
  let bits = 0;
  let at = 0;
  for (const letter of text) {
    const value = BASE64URL.indexOf(letter);
    if (value < 0) return null;
    held = ((held << 6) | value) & 0x3fff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[at] = (held >> bits) & 0xff;
      at += 1;
    }
  }
  return bytes;
}

async function derive(pin, salt, iterations, subtle) {
  if (!subtle) throw new Error("이 브라우저에서는 잠금 번호를 확인하는 기능을 쓸 수 없습니다");
  const key = await subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, HASH_BYTES * 8));
}

/**
 * 잠금 번호의 확인값을 만든다. 소금은 만들 때마다 새로 뽑으므로 같은 번호라도 확인값은 매번 다르다.
 * 계산에 시간이 걸린다 (기기에 따라 0.1초에서 몇 초). 답을 기다려야 하므로 기기 안 보관소에 적는 도중에는
 * 부를 수 없다: 먼저 만들어서 계획(plan.locks 의 'pin')에 넣어 보낸다.
 * 번호가 cleanPin 을 통과하지 못하면 오류를 낸다 (화면은 먼저 cleanPin 으로 까닭을 알린다).
 * iterations: 되풀이 횟수, subtle: 계산 도구, random(bytes): bytes 를 무작위 값으로 채운다 (시험에서 바꿔 끼운다)
 */
export async function makeVerifier(
  pin,
  {
    iterations = PIN_ITERATIONS,
    subtle = globalThis.crypto?.subtle,
    random = (bytes) => globalThis.crypto.getRandomValues(bytes),
  } = {},
) {
  const cleaned = cleanPin(pin);
  if (!cleaned.ok) throw new Error("잠금 번호는 숫자 " + PIN_MIN + "~" + PIN_MAX + "자리여야 합니다");
  if (!Number.isInteger(iterations) || iterations < ITERATIONS_MIN || iterations > ITERATIONS_MAX) {
    throw new Error("되풀이 횟수가 올바르지 않습니다");
  }
  const salt = new Uint8Array(SALT_BYTES);
  random(salt);
  const hash = await derive(cleaned.pin, salt, iterations, subtle);
  return `pbkdf2-sha256:${iterations}:${toBase64url(salt)}:${toBase64url(hash)}`;
}

const VERIFIER_SHAPE = /^pbkdf2-sha256:([1-9][0-9]{3,6}):([A-Za-z0-9_-]{22}):([A-Za-z0-9_-]{43})$/;

/**
 * 확인값을 풀어 읽는다. 결과: { iterations, salt: Uint8Array(16), hash: Uint8Array(32) } 또는 null.
 * 모양이 조금이라도 다르면 null 이다. 여기서 받는 것은 모두 서버 표의 제약도 통과한다
 * (그래서 이것을 통과한 확인값만 적으면 서버가 거절할 일이 없다).
 */
export function parseVerifier(text) {
  const found = typeof text === "string" ? VERIFIER_SHAPE.exec(text) : null;
  if (!found) return null;
  const iterations = Number(found[1]);
  if (iterations < ITERATIONS_MIN || iterations > ITERATIONS_MAX) return null;
  const salt = fromBase64url(found[2]);
  const hash = fromBase64url(found[3]);
  if (!salt || salt.length !== SALT_BYTES || !hash || hash.length !== HASH_BYTES) return null;
  return { iterations, salt, hash };
}

/**
 * 잠금 번호가 확인값과 맞는가. 확인값을 읽을 수 없거나 번호가 cleanPin 을 통과하지 못하면 거짓.
 * (계산 도구를 쓸 수 없는 브라우저에서는 오류를 낸다. 견줘 보지 못한 것을 '틀렸다'고 답하지 않는다.)
 */
export async function checkPin(pin, verifier, { subtle = globalThis.crypto?.subtle } = {}) {
  const parsed = parseVerifier(verifier);
  const cleaned = cleanPin(pin);
  if (!parsed || !cleaned.ok) return false;
  const hash = await derive(cleaned.pin, parsed.salt, parsed.iterations, subtle);
  // 다른 바이트를 만나도 멈추지 않고 끝까지 견준다 (걸린 시간으로 어디까지 맞았는지 드러나지 않게).
  let differs = hash.length ^ parsed.hash.length;
  for (let i = 0; i < parsed.hash.length; i += 1) differs |= hash[i] ^ parsed.hash[i];
  return differs === 0;
}

/**
 * 지금 쓰는 잠금 번호의 확인값. 없으면 빈 글자.
 * 살아 있는 'pin' 줄 가운데 확인값을 읽을 수 있는 것만 보고, 그 가운데 가장 나중에 고친 줄의 것을 쓴다
 * (고친 시각이 같으면 식별자가 큰 쪽. 어느 기기에서나 같은 줄을 고르게 하려는 것이다).
 * rows: 잠금 줄 전부 (지운 줄, 폴더 잠금 줄이 섞여 있어도 된다)
 */
export function pinOf(rows) {
  let best = null;
  for (const row of rows) {
    if (row.kind !== "pin" || row.deletedAt || !parseVerifier(row.secret)) continue;
    if (!best || (row.editedAt !== best.editedAt ? row.editedAt > best.editedAt : row.id > best.id)) best = row;
  }
  return best ? best.secret : "";
}

// ------------------------------------------------------------ 잠긴 범위

/**
 * 잠금 줄들에서 "어디가 잠겨 있는가"를 답하는 것을 만든다.
 * rows: 잠금 줄 전부. 살아 있는 'folder' 줄 가운데 경로가 앱의 모양(cleanFolder 를 거쳐도 그대로)인 것만 쓴다.
 *   같은 경로의 줄이 여럿이면 하나라도 살아 있을 때 잠긴 것이다 (더 잠그는 쪽).
 *
 * 결과
 *   paths          잠근 경로들 (겹치지 않게, 글자 순서로)
 *   size           그 개수
 *   has(path)      바로 그 경로를 잠갔는가
 *   covers(path)   그 경로가 잠긴 범위 안인가: 잠근 폴더 자신이거나 그 아래 (빈 경로는 늘 거짓)
 *   doorOf(path)   그 경로를 덮는 잠근 폴더 가운데 가장 위의 것 (가장 짧은 경로). 없으면 빈 글자.
 *                  잠근 폴더 안에 또 잠근 폴더가 있어도, 들어갈 때 번호를 묻는 '문'은 가장 위의 것 하나다.
 *   isDoor(path)   그 경로가 문인가 (잠갔고, 더 위에 잠근 폴더가 없다)
 *   doors          문들 (글자 순서로)
 *   holds(path)    그 폴더가 잠근 폴더를 품고 있는가: 자신이 잠근 폴더이거나 그 아래에 잠근 폴더가 있다
 *   touches(path)  covers(path) || holds(path)
 *
 * "아래"는 빗금(/)을 경계로 본다. '개인'을 잠가도 '개인사진'은 그 아래가 아니다.
 * 서버(supabase/schema.sql 의 storage_reading_queue)도 같은 규칙으로 잠근 폴더의 항목을 가려낸다. 한쪽만 고치지 않는다.
 */
export function lockArea(rows) {
  const locked = new Set();
  for (const row of rows) {
    if (row.kind !== "folder" || row.deletedAt) continue;
    const path = row.path;
    if (typeof path !== "string" || !path || path !== cleanFolder(path)) continue;
    locked.add(path);
  }
  const paths = [...locked].sort();
  // 잠근 폴더 자신과 그 윗단계들
  const above = new Set();
  for (const path of paths) for (const step of chainOf(path)) above.add(step);

  const text = (path) => String(path ?? "");
  const doorOf = (value) => {
    const path = text(value);
    if (!path || !locked.size) return "";
    // 빗금 앞까지를 위에서부터 차례로 본다: "가/나/다" → "가", "가/나"
    for (let cut = path.indexOf("/"); cut !== -1; cut = path.indexOf("/", cut + 1)) {
      const head = path.slice(0, cut);
      if (locked.has(head)) return head;
    }
    return locked.has(path) ? path : "";
  };
  const has = (path) => locked.has(text(path));
  const covers = (path) => doorOf(path) !== "";
  const isDoor = (path) => has(path) && doorOf(path) === text(path);
  const holds = (path) => above.has(text(path));
  const touches = (path) => covers(path) || holds(path);

  return Object.freeze({
    paths: Object.freeze(paths),
    size: paths.length,
    doors: Object.freeze(paths.filter(isDoor)),
    has,
    covers,
    doorOf,
    isDoor,
    holds,
    touches,
  });
}

/**
 * 폴더를 바꾸는 일을 지금 해도 되는지 본다. 되면 null, 안 되면 까닭을 돌려준다.
 * area: lockArea 의 결과, open: 이 창에서 잠금 번호를 넣어 잠금이 열려 있는가
 *
 * change 와, 잠금이 닫혀 있을 때(open 이 거짓) 막는 경우
 *   { kind: 'create', parent }        윗단계가 잠긴 범위 안이면 'locked-parent'
 *   { kind: 'rename', path }          잠긴 범위 안이면 'locked'
 *   { kind: 'move', path, parent }    옮길 폴더가 잠긴 범위 안이면 'locked', 받는 쪽이 잠긴 범위 안이면 'locked-parent'
 *   { kind: 'delete', path, target }  잠긴 범위 안이면 'locked', 아니어도 잠근 폴더를 품고 있으면 'holds-locked'
 *                                     (항목을 받는 target 이 잠긴 범위 안인 것은 괜찮다: 더 잠그는 쪽이다)
 *   { kind: 'reorder', path }         잠긴 범위 안이고 문이 아니면 'locked' (문은 밖에서 보이므로 순서를 바꿔도 된다)
 * 잠근 폴더를 품은 윗단계 폴더의 이름을 바꾸거나 옮기는 것은 닫혀 있어도 된다 (잠금이 따라간다).
 * 지우는 것은 안 된다 (안의 항목이 잠긴 범위 밖으로 나온다).
 * 잠금이 열려 있으면 위의 것은 모두 된다.
 *
 * 잠그고 푸는 일 (열려 있든 닫혀 있든 같은 것은 따로 적지 않았다)
 *   { kind: 'lock', path }    경로가 비었으면 'no-path', 이미 잠긴 범위 안이면 'already-locked'
 *   { kind: 'unlock', path }  닫혀 있으면 'locked', 열려 있어도 바로 그 경로를 잠근 것이 아니면 'not-locked'
 *
 * 모르는 종류의 일은 'unknown' 으로 막는다 (새 일을 더하면서 여기를 빠뜨렸을 때 조용히 통과하지 않게).
 */
export function guardFolderChange(area, open, change) {
  const kind = change?.kind;
  const path = String(change?.path ?? "");
  const parent = String(change?.parent ?? "");
  if (kind === "lock") {
    if (!path) return "no-path";
    return area.covers(path) ? "already-locked" : null;
  }
  if (kind === "unlock") {
    if (!open) return "locked";
    return area.has(path) ? null : "not-locked";
  }
  if (!["create", "rename", "move", "delete", "reorder"].includes(kind)) return "unknown";
  if (open) return null;
  if (kind === "create") return area.covers(parent) ? "locked-parent" : null;
  if (kind === "rename") return area.covers(path) ? "locked" : null;
  if (kind === "move") {
    if (area.covers(path)) return "locked";
    return area.covers(parent) ? "locked-parent" : null;
  }
  if (kind === "delete") {
    if (area.covers(path)) return "locked";
    return area.holds(path) ? "holds-locked" : null;
  }
  return area.covers(path) && !area.isDoor(path) ? "locked" : null;
}

// ------------------------------------------------------------ 화면에 보여도 되는 것

/**
 * 화면에 보여도 되는 것을 가려낸다. 화면(js/main.js 의 refresh)은 이것이 돌려준 것만 그린다.
 * "잠긴 범위 안의 것을 가린다"는 판단은 여기 한 곳에만 둔다. 그리는 곳마다 따로 따지면 한 곳만 빠뜨려도 샌다.
 * 가리는 중에는 잠긴 범위 안의 항목이 '없는 것'이다: 목록, 찾기, 태그, 숫자, 휴지통, 내보내기 어디에도 나오지 않는다.
 *
 * items: 항목 전부 (지운 것 포함), folders: 폴더 줄 전부 (지운 줄 포함). 한 번만 돌 수 있는 것을 넘겨도 된다.
 * area: lockArea 의 결과, hiding: 가리는 중인가 (잠근 폴더가 있고, 이 창에서 잠금을 열지 않았다)
 *
 * 결과
 *   items      보여도 되는 항목. 가리는 중에는 잠긴 범위 안의 항목이 휴지통의 것까지 빠진다.
 *   folders    보여도 되는 폴더 줄. 가리는 중에는 잠긴 범위 안의 줄이 빠지고 문의 줄만 남는다.
 *              받은 줄 그대로이고 지어낸 줄은 없다 (백업에 넣거나 계획에 넘겨도 된다).
 *   doors      있는 문들의 경로 (글자 순서로). '있다'는 것은 그 경로나 그 아래에 살아 있는 폴더 줄이나
 *              지우지 않은 항목이 있다는 뜻이다. 폴더가 없어진 잠금은 문으로 치지 않는다.
 *              가리는 중에는 문 안의 줄과 항목이 빠지므로, 문이 폴더 나무에 나오려면 이 경로들을
 *              buildFolderTree 의 셋째 값으로 넘겨야 한다 (나무의 마디로만 생기고, 폴더 줄은 지어내지 않는다).
 *   marks      Map(경로 → 'closed' | 'open'): 자물쇠 그림을 붙일 폴더.
 *              가리는 중에는 문마다 'closed', 잠금이 열려 있으면 잠근 폴더마다(문 안에 따로 잠근 폴더도) 'open'.
 *   leftovers  폴더가 없는 잠금의 경로들 (글자 순서로). 잠금이 열려 있을 때만 채운다.
 *              가리는 중에는 비운다 (이름도 개수도 드러내지 않는다).
 */
export function shownState({ items, folders, area, hiding }) {
  const all = [...items];
  const rows = [...folders];
  if (!area.size) return { items: all, folders: rows, doors: [], marks: new Map(), leftovers: [] };

  // 실제로 있는 폴더의 경로들 (윗단계 포함): 그 경로나 그 아래에 살아 있는 폴더 줄이나 지우지 않은 항목이 있다
  const exists = new Set();
  const noted = new Set();
  const note = (path) => {
    if (!path || noted.has(path)) return;
    noted.add(path);
    for (const step of chainOf(path)) exists.add(step);
  };
  for (const path of liveFolders(rows).keys()) note(path);
  for (const item of all) if (!item.deletedAt) note(item.folder);
  const doors = area.doors.filter((path) => exists.has(path));

  if (!hiding) {
    const marks = new Map();
    for (const path of area.paths) if (exists.has(path)) marks.set(path, "open");
    return { items: all, folders: rows, doors, marks, leftovers: area.paths.filter((path) => !exists.has(path)) };
  }

  // 같은 폴더의 항목이 많으므로 폴더마다 한 번만 따진다
  const known = new Map();
  const covered = (path) => {
    let answer = known.get(path);
    if (answer === undefined) {
      answer = area.covers(path);
      known.set(path, answer);
    }
    return answer;
  };
  return {
    items: all.filter((item) => !covered(item.folder)),
    folders: rows.filter((row) => !covered(row.path) || area.isDoor(row.path)),
    doors,
    marks: new Map(doors.map((path) => [path, "closed"])),
    leftovers: [],
  };
}

/**
 * 폴더를 옮기거나 이름을 바꾸거나 새로 만들 때, 그 폴더가 잠긴 범위의 안팎을 넘나드는가.
 * 적기 전의 잠금 줄로 본다. from: 지금 경로 (새로 만들 때는 빈 글자), to: 옮겨 갈(만들) 경로
 * 결과
 *   'out'        윗단계의 잠금에 덮여 있다가 잠긴 범위 밖으로 나온다 (이제 번호 없이 보인다)
 *   'in'         잠긴 폴더 안으로 들어간다
 *   'same-name'  폴더가 없어진 채 남아 있던 잠금의 자리에 들어가, 그 잠금으로 잠긴다
 *   ''           달라지지 않는다
 * 폴더 자신에 건 잠금은 폴더를 따라가므로(store.js 의 follow) 그런 폴더는 어디로 가도 잠긴 채다.
 */
export function coverChange(area, { from = "", to = "" }) {
  const before = Boolean(from) && area.covers(from);
  const after = (Boolean(from) && area.has(from)) || area.covers(to);
  if (before === after) return "";
  if (before) return "out";
  return area.covers(parentOf(String(to ?? ""))) ? "in" : "same-name";
}

// ------------------------------------------------------------ 번호를 누르는 창

/**
 * 번호를 누르는 창에서 글쇠 하나를 누른 뒤의 숫자들.
 * key: '0'~'9' 한 글자(화면의 숫자 단추, 자판의 숫자)면 뒤에 붙이고, 'Backspace' 면 한 자리를 지운다.
 * PIN_MAX 자리를 넘는 숫자와 그 밖의 글쇠는 아무 일도 하지 않는다.
 */
export function typePin(digits, key) {
  const now = String(digits ?? "");
  if (key === "Backspace") return now.slice(0, -1);
  if (typeof key !== "string" || !/^[0-9]$/.test(key)) return now;
  return now.length >= PIN_MAX ? now : now + key;
}

/** 틀린 번호를 잇달아 이만큼 넣으면, 그 뒤로는 틀릴 때마다 PIN_WAIT_MS 를 기다려야 다시 넣을 수 있다 */
export const PIN_FREE_TRIES = 5;
export const PIN_WAIT_MS = 30000;

/**
 * 번호를 한 번 더 틀린 뒤의 상태. fails: 지금까지 잇달아 틀린 횟수
 * 결과: { fails(이번 것까지), waitUntil(이때까지는 다시 넣을 수 없다. 기다릴 필요가 없으면 0) }
 * (맞는 번호를 넣거나 번호를 새로 정하면 화면이 횟수를 0 으로 되돌린다.)
 */
export function afterWrongPin(fails, nowMs = Date.now()) {
  const next = (Number(fails) || 0) + 1;
  return { fails: next, waitUntil: next >= PIN_FREE_TRIES ? nowMs + PIN_WAIT_MS : 0 };
}
