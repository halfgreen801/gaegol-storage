// 전체 백업 파일(JSON) 만들기와 읽기

import { liveFolders, ORDER_MAX } from "./folders.js";
import { cleanFolder, cleanNote, cleanSource, cleanTags, cleanTitle, toIso } from "./model.js";
import { parseUserUrl } from "./urls.js";

export const BACKUP_APP = "gaegol-storage";
export const BACKUP_VERSION = 1;
/** 백업 파일에서 읽어 들이는 폴더 수의 한도 (일부러 꼬아 만든 파일이 폴더를 끝없이 만들지 못하게) */
export const BACKUP_FOLDERS_MAX = 5000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * folders: 폴더 줄들 (지운 줄이 섞여 있어도 된다). 살아 있는 폴더의 경로와 직접 정한 순서만 적는다.
 *   빈 폴더와 폴더 순서는 항목만으로는 되살릴 수 없어서 따로 적어 둔다.
 *   (폴더 목록이 없던 옛 백업 파일도 그대로 읽힌다.)
 */
export function buildBackup(items, nowMs = Date.now(), folders = []) {
  return {
    app: BACKUP_APP,
    version: BACKUP_VERSION,
    exportedAt: new Date(nowMs).toISOString(),
    folders: [...liveFolders(folders).values()]
      .map((folder) => ({ path: folder.path, sortOrder: folder.sortOrder }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    items: items.map((item) => ({
      id: item.id,
      url: item.url,
      title: item.title,
      note: item.note,
      folder: item.folder,
      tags: item.tags,
      isReading: item.isReading,
      readingAt: item.readingAt,
      source: item.source,
      createdAt: item.createdAt,
      editedAt: item.editedAt,
      deletedAt: item.deletedAt,
    })),
  };
}

/** 백업 파일의 폴더 목록을 다듬는다: [{ path, sortOrder(0 이상의 정수 또는 null) }], 같은 경로는 한 번만 */
function parseFolders(list) {
  const folders = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    if (folders.length >= BACKUP_FOLDERS_MAX) break;
    if (!raw || typeof raw !== "object" || typeof raw.path !== "string") continue;
    const path = cleanFolder(raw.path);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    const order = raw.sortOrder;
    folders.push({ path, sortOrder: Number.isInteger(order) && order >= 0 && order <= ORDER_MAX ? order : null });
  }
  return folders;
}

/**
 * 백업 파일 글자를 읽는다.
 * 결과: { ok: true, entries, folders, skipped } 또는 { ok: false, reason: 'not-json' | 'not-backup' }
 * entries 와 folders 의 값은 모두 다듬은 뒤의 값이다. 폴더 목록이 없는 옛 백업이면 folders 는 빈 목록이다.
 */
export function parseBackup(text) {
  let data;
  try {
    data = JSON.parse(String(text ?? ""));
  } catch {
    return { ok: false, reason: "not-json" };
  }
  if (!data || data.app !== BACKUP_APP || !Array.isArray(data.items)) {
    return { ok: false, reason: "not-backup" };
  }
  const entries = [];
  let skipped = 0;
  for (const raw of data.items) {
    const parsed = raw && typeof raw === "object" ? parseUserUrl(raw.url) : { ok: false };
    if (!parsed.ok) {
      skipped += 1;
      continue;
    }
    const isReading = Boolean(raw.isReading);
    entries.push({
      id: typeof raw.id === "string" && UUID.test(raw.id) ? raw.id.toLowerCase() : null,
      url: parsed.url,
      title: cleanTitle(raw.title),
      note: cleanNote(raw.note),
      folder: cleanFolder(raw.folder),
      tags: cleanTags(Array.isArray(raw.tags) ? raw.tags : []),
      isReading,
      readingAt: isReading ? toIso(raw.readingAt) : null,
      source: cleanSource(raw.source),
      createdAt: toIso(raw.createdAt),
      deletedAt: toIso(raw.deletedAt),
    });
  }
  return { ok: true, entries, folders: parseFolders(data.folders), skipped };
}
