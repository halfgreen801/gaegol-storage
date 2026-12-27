// 전체 백업 파일(JSON) 만들기와 읽기

import { cleanFolder, cleanNote, cleanSource, cleanTags, cleanTitle, toIso } from "./model.js";
import { parseUserUrl } from "./urls.js";

export const BACKUP_APP = "gaegol-storage";
export const BACKUP_VERSION = 1;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function buildBackup(items, nowMs = Date.now()) {
  return {
    app: BACKUP_APP,
    version: BACKUP_VERSION,
    exportedAt: new Date(nowMs).toISOString(),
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

/**
 * 백업 파일 글자를 읽는다.
 * 결과: { ok: true, entries, skipped } 또는 { ok: false, reason: 'not-json' | 'not-backup' }
 * entries 의 값은 모두 다듬은 뒤의 값이다.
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
  return { ok: true, entries, skipped };
}
