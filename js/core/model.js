// 보관함 항목 한 개의 모양과, 만들고 고치는 규칙.
// 여기의 길이 한도는 supabase/schema.sql 의 제약과 같아야 한다.

import { parseUserUrl } from "./urls.js";

export const LIMITS = Object.freeze({
  url: 2048,
  title: 300,
  note: 5000,
  folder: 200,
  tag: 50,
  tags: 20,
  source: 30,
});

export const TRASH_DAYS = 30;

/** 글자 수(유니코드 문자 기준)로 자른다. 이모지 같은 글자가 반으로 잘리지 않는다. */
export function cut(text, max) {
  if (text.length <= max) return text;
  return Array.from(text).slice(0, max).join("");
}

function plain(value) {
  return String(value ?? "")
    .normalize("NFC")
    // 보이지 않는 제어 문자 제거 (줄바꿈과 탭은 남긴다)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

export function cleanTitle(value) {
  return cut(plain(value).replace(/\s+/g, " ").trim(), LIMITS.title);
}

export function cleanNote(value) {
  return cut(plain(value).replace(/\r\n?/g, "\n").trim(), LIMITS.note);
}

/** 폴더는 "개발/웹"처럼 빗금으로 단계를 나눈 글자다. 빈 글자는 폴더 없음. */
export function cleanFolder(value) {
  const parts = plain(value)
    .split("/")
    .map((part) => part.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  let path = parts.join("/");
  if (Array.from(path).length > LIMITS.folder) {
    path = cut(path, LIMITS.folder).replace(/[\s/]+$/, "");
  }
  return path;
}

/** 태그: 배열이나 쉼표로 나눈 글자를 받아, 다듬고 겹치는 것을 뺀다. */
export function cleanTags(value) {
  const list = Array.isArray(value) ? value : String(value ?? "").split(/[,\n]/);
  const seen = new Set();
  const tags = [];
  for (const entry of list) {
    const tag = cut(plain(entry).replace(/\s+/g, " ").trim().replace(/^#+\s*/, ""), LIMITS.tag).trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
    if (tags.length >= LIMITS.tags) break;
  }
  return tags;
}

export function cleanSource(value) {
  return cut(plain(value).trim() || "web", LIMITS.source);
}

export function toIso(value) {
  if (value === null || value === undefined || value === "") return null;
  const ms = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** 새 식별자. 오래된 브라우저에서도 동작하도록 대비한다. */
export function newId() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const b = c.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = Array.from(b, (n) => n.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * 고친 시각은 항목마다 뒤로 가지 않는다. 기기 시계가 조금 틀려도,
 * 남의 수정을 본 뒤에 고친 것은 항상 그 수정보다 나중으로 기록된다.
 */
export function nextEditedAt(previousIso, nowMs) {
  const previous = previousIso ? Date.parse(previousIso) : NaN;
  const ms = Number.isFinite(previous) ? Math.max(nowMs, previous + 1) : nowMs;
  return new Date(ms).toISOString();
}

/**
 * 새 항목을 만든다. 주소가 잘못되면 { ok: false, reason } 을 돌려준다.
 * input: { url, title, note, folder, tags, isReading, source, createdAt, id }
 */
export function createItem(input, nowMs = Date.now()) {
  const parsed = parseUserUrl(input.url);
  if (!parsed.ok) return parsed;
  const nowIso = new Date(nowMs).toISOString();
  const isReading = Boolean(input.isReading);
  return {
    ok: true,
    item: {
      id: input.id || newId(),
      url: parsed.url,
      title: cleanTitle(input.title),
      note: cleanNote(input.note),
      folder: cleanFolder(input.folder),
      tags: cleanTags(input.tags),
      isReading,
      readingAt: isReading ? toIso(input.readingAt) || nowIso : null,
      source: cleanSource(input.source),
      createdAt: toIso(input.createdAt) || nowIso,
      editedAt: nowIso,
      deletedAt: null,
      rev: 0,
      updatedAt: null,
      dirty: 1,
      syncError: null,
    },
  };
}

/**
 * 항목을 고친 새 항목을 만든다. patch 에 들어 있는 칸만 바뀐다.
 * 주소가 잘못되면 { ok: false, reason }.
 */
export function editItem(item, patch, nowMs = Date.now()) {
  const next = { ...item };
  if ("url" in patch) {
    const parsed = parseUserUrl(patch.url);
    if (!parsed.ok) return parsed;
    next.url = parsed.url;
  }
  if ("title" in patch) next.title = cleanTitle(patch.title);
  if ("note" in patch) next.note = cleanNote(patch.note);
  if ("folder" in patch) next.folder = cleanFolder(patch.folder);
  if ("tags" in patch) next.tags = cleanTags(patch.tags);
  if ("isReading" in patch) {
    const isReading = Boolean(patch.isReading);
    if (isReading !== item.isReading) {
      next.isReading = isReading;
      next.readingAt = isReading ? new Date(nowMs).toISOString() : null;
    }
  }
  if ("deletedAt" in patch) next.deletedAt = toIso(patch.deletedAt);
  next.editedAt = nextEditedAt(item.editedAt, nowMs);
  next.dirty = 1;
  next.syncError = null;
  return { ok: true, item: next };
}

export function trashItem(item, nowMs = Date.now()) {
  return editItem(item, { deletedAt: new Date(nowMs).toISOString() }, nowMs).item;
}

export function restoreItem(item, nowMs = Date.now()) {
  return editItem(item, { deletedAt: null }, nowMs).item;
}

/** 휴지통에 보이는 기간 안에 지운 항목인가 */
export function isInTrash(item, nowMs = Date.now()) {
  if (!item.deletedAt) return false;
  return nowMs - Date.parse(item.deletedAt) < TRASH_DAYS * 86400000;
}

/**
 * 완전히 지운 항목(휴지통 비우기)에 적는 표시.
 *
 * 서버의 줄은 없애지 않는다. 줄이 없어지면 다른 기기는 그 항목이 지워진 줄 모르고 다시 올린다.
 * 대신 줄은 남긴 채 내용을 모두 비우고, 지운 때를 아주 오래전으로 적는다. 그러면 휴지통 기간이
 * 한참 지난 항목이 되어 어느 기기에서도 보이지 않는다 (이 기능이 없던 옛 판의 앱에서도 그렇다).
 * 주소 칸은 비울 수 없어(서버 제약) 실제로는 없는 주소를 적는다.
 *
 * 이 두 값은 바꾸면 안 된다. 이미 서버에 적힌 줄과 다른 기기가 이 값으로 '완전히 지운 줄'을 알아본다.
 */
export const PURGED_AT = "1970-01-01T00:00:00.000Z";
export const PURGED_URL = "https://deleted.invalid/";

/** 완전히 지운 항목인가 (내용을 비우고 표시해 둔 줄). 되살릴 내용이 남아 있지 않다. */
export function isPurged(item) {
  return item.deletedAt === PURGED_AT && item.url === PURGED_URL;
}

/** 항목을 완전히 지울 때 고칠 칸들 */
export function purgePatch() {
  return { url: PURGED_URL, title: "", note: "", folder: "", tags: [], isReading: false, deletedAt: PURGED_AT };
}

/**
 * 완전히 지우기를 기기에 적을 때 쓰는 조각 (js/core/store.js 의 applyPlan 에 patch 로 넘긴다).
 * 적는 순간 보관소에 들어 있는 항목을 보고 정한다: 지워져 있으면 내용을 비우고,
 * 그 사이 되살렸거나 이미 비운 것이면 건드리지 않는다.
 */
export function purgeIfDeleted(now) {
  return now.deletedAt && !isPurged(now) ? purgePatch() : null;
}

/**
 * 되살리기를 기기에 적을 때 쓰는 조각. 적는 순간 지워져 있는 항목만 되살린다.
 * 완전히 지운 항목은 건드리지 않는다. 되살릴 내용이 남아 있지 않아, 지운 표시만 걷으면 주소도 제목도 없는 빈 항목이 살아난다.
 */
export function restoreIfDeleted(now) {
  return now.deletedAt && !isPurged(now) ? { deletedAt: null } : null;
}

/** 서버에 보내는 모양. 모든 항목이 같은 칸을 갖도록 항상 전부 채운다. */
export function toRow(item) {
  return {
    id: item.id,
    url: item.url,
    title: item.title,
    note: item.note,
    folder: item.folder,
    tags: item.tags,
    is_reading: item.isReading,
    reading_at: item.readingAt,
    source: item.source,
    created_at: item.createdAt,
    edited_at: item.editedAt,
    deleted_at: item.deletedAt,
  };
}

/** 서버에서 받은 줄을 기기 안의 모양으로 바꾼다. */
export function fromRow(row) {
  return {
    id: row.id,
    url: String(row.url ?? ""),
    title: String(row.title ?? ""),
    note: String(row.note ?? ""),
    folder: String(row.folder ?? ""),
    tags: Array.isArray(row.tags) ? row.tags.map(String) : [],
    isReading: Boolean(row.is_reading),
    readingAt: toIso(row.reading_at),
    source: String(row.source ?? "web"),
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
export function findProblem(item) {
  const len = (text) => Array.from(String(text ?? "")).length;
  if (!item.url || len(item.url) > LIMITS.url) return "주소가 비었거나 너무 깁니다";
  if (len(item.title) > LIMITS.title) return "제목이 너무 깁니다";
  if (len(item.note) > LIMITS.note) return "메모가 너무 깁니다";
  if (len(item.folder) > LIMITS.folder) return "폴더 이름이 너무 깁니다";
  if (!Array.isArray(item.tags) || item.tags.length > LIMITS.tags) return "태그가 너무 많습니다";
  if (item.tags.some((tag) => typeof tag !== "string" || len(tag) > LIMITS.tag)) return "태그가 너무 깁니다";
  if (!toIso(item.createdAt) || !toIso(item.editedAt)) return "날짜가 올바르지 않습니다";
  return null;
}
