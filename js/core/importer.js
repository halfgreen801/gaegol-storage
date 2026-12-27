// 가져오기 준비: 파일에서 읽은 줄들을 보관함 항목으로 바꾸고, 이미 있는 주소는 뺀다.

import { createItem } from "./model.js";
import { urlKey } from "./urls.js";

/**
 * existing: 지금 보관함의 항목들 (지운 것 포함)
 * entries: [{ url, title, note, folder(배열 또는 글자), tags, createdAt, isReading, readingAt, id, deletedAt }]
 * prefix: 가져온 항목을 모두 이 폴더 아래에 둔다 (빈 글자면 그대로)
 * 결과: { items: 새로 넣을 항목, duplicates: 이미 있어서 뺀 수, invalid: 주소가 맞지 않아 뺀 수 }
 *
 * 파일에 적힌 식별자(id)는 쓰지 않고 항상 새로 붙인다. 다른 계정에서 만든 백업을 넣었을 때
 * 그 계정의 줄과 식별자가 겹치면 서버가 거절해 동기화 전체가 막히기 때문이다.
 */
export function planImport(existing, entries, { prefix = "", source = "import", nowMs = Date.now() } = {}) {
  const keys = new Set();
  for (const item of existing) {
    if (!item.deletedAt) keys.add(urlKey(item.url));
  }

  const items = [];
  let duplicates = 0;
  let invalid = 0;
  let order = 0;
  for (const entry of entries) {
    if (entry.deletedAt) continue;
    const folderParts = Array.isArray(entry.folder) ? entry.folder : [entry.folder];
    // 날짜가 없는 파일은 파일에 적힌 순서가 목록에서도 유지되도록 1밀리초씩 차이를 둔다.
    const fallbackDate = new Date(nowMs - order).toISOString();
    order += 1;
    const made = createItem(
      {
        url: entry.url,
        title: entry.title,
        note: entry.note,
        folder: [prefix, ...folderParts].filter(Boolean).join("/"),
        tags: entry.tags,
        isReading: entry.isReading,
        readingAt: entry.readingAt,
        source,
        createdAt: entry.createdAt || fallbackDate,
      },
      nowMs,
    );
    if (!made.ok) {
      invalid += 1;
      continue;
    }
    const key = urlKey(made.item.url);
    if (keys.has(key)) {
      duplicates += 1;
      continue;
    }
    keys.add(key);
    items.push(made.item);
  }
  return { items, duplicates, invalid };
}
