// 가져오기 준비: 파일에서 읽은 줄들을 보관함 항목으로 바꾸고, 이미 있는 주소는 뺀다.
// 즐겨찾기 파일이면 파일의 폴더들(빈 폴더 포함)도 보관함의 폴더 경로로 바꿔 준다.

import { cleanFolder, createItem } from "./model.js";
import { urlKey } from "./urls.js";

/** 이름들이 그 이름들로 시작하는가 */
const startsWith = (names, head) => head.length <= names.length && head.every((name, n) => names[n] === name);

/**
 * 즐겨찾기 파일의 폴더 하나(바깥부터의 이름들)를 보관함의 폴더 경로로 바꾼다.
 *
 * 이름 안의 빗금(/)은 '-' 로 바꾼다. 보관함에서 빗금은 단계를 나누는 글자라, 그대로 두면
 * "읽을거리/나중에"라는 폴더 하나가 '읽을거리' 안의 '나중에' 두 단계로 갈라진다.
 *
 * 경로가 길이 한도(200자)를 넘으면 뒤를 자른다 (cleanFolder). 넘치는 단계의 이름이 남은 자리만큼
 * 줄고, 그보다 아래 단계의 것들은 그 폴더로 모인다.
 *
 * 결과: { path, cut: 한도를 넘어 잘렸는가 }
 */
function folderPath(prefix, names) {
  const parts = names.map((name) => cleanFolder(String(name ?? "").replace(/\//g, "-"))).filter(Boolean);
  const full = [prefix, ...parts].filter(Boolean).join("/");
  const path = cleanFolder(full);
  return { path, cut: path !== full };
}

/**
 * existing: 지금 보관함의 항목들 (지운 것 포함)
 * entries: [{ url, title, note, folder(배열 또는 글자), tags, createdAt, isReading, readingAt, id, deletedAt }]
 *   folder 가 배열이면 즐겨찾기 파일의 폴더(바깥부터의 이름들)이고, 글자면 보관함의 폴더 경로다 (백업 파일).
 * prefix: 가져온 항목을 모두 이 폴더 아래에 둔다 (빈 글자면 그대로). 다듬은 경로(cleanFolder)로 넘긴다.
 * folders: 즐겨찾기 파일에 적힌 폴더 전부 (parseBookmarksHtml 의 folders). 빈 폴더도 만들 수 있게 경로로 바꿔 돌려준다.
 * unwrap: 이 폴더(이름들)는 풀어서, 그 안의 것을 한 단계 위에 둔다. 브라우저의 '즐겨찾기 모음' 폴더를 풀 때 쓴다.
 *
 * 결과:
 *   items: 새로 넣을 항목
 *   duplicates: 보관함에 이미 있는 주소라 뺀 수
 *   repeated: 파일 안에서 같은 주소가 또 나와 뺀 수 (주소 하나에 항목 하나만 둔다. 먼저 나온 것이 남는다)
 *   invalid: 웹 주소(http, https)가 아니어서 뺀 수
 *   folders: 파일의 폴더들을 보관함의 폴더 경로로 바꾼 것 (겹치는 것은 하나로, 파일에 나온 순서대로)
 *   shortened: 그 가운데 경로가 너무 길어 뒤를 자른 폴더의 수
 *
 * 파일에 적힌 식별자(id)는 쓰지 않고 항상 새로 붙인다. 다른 계정에서 만든 백업을 넣었을 때
 * 그 계정의 줄과 식별자가 겹치면 서버가 거절해 동기화 전체가 막히기 때문이다.
 */
export function planImport(existing, entries, { prefix = "", source = "import", nowMs = Date.now(), folders = [], unwrap = null } = {}) {
  const had = new Set();
  for (const item of existing) {
    if (!item.deletedAt) had.add(urlKey(item.url));
  }

  // 같은 폴더에 든 항목들은 같은 이름 배열을 함께 가리킨다. 폴더마다 한 번만 경로로 바꾼다.
  const paths = new Map();
  const pathOf = (names) => {
    let made = paths.get(names);
    if (!made) {
      const inside = unwrap && startsWith(names, unwrap) ? names.slice(unwrap.length) : names;
      made = folderPath(prefix, inside);
      paths.set(names, made);
    }
    return made;
  };

  const items = [];
  const seen = new Set();
  let duplicates = 0;
  let repeated = 0;
  let invalid = 0;
  let order = 0;
  for (const entry of entries) {
    if (entry.deletedAt) continue;
    const folder = Array.isArray(entry.folder) ? pathOf(entry.folder).path : [prefix, entry.folder].filter(Boolean).join("/");
    // 날짜가 없는 파일은 파일에 적힌 순서가 목록에서도 유지되도록 1밀리초씩 차이를 둔다.
    const fallbackDate = new Date(nowMs - order).toISOString();
    order += 1;
    const made = createItem(
      {
        url: entry.url,
        title: entry.title,
        note: entry.note,
        folder,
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
    if (had.has(key)) {
      duplicates += 1;
      continue;
    }
    if (seen.has(key)) {
      repeated += 1;
      continue;
    }
    seen.add(key);
    items.push(made.item);
  }

  const wanted = new Set();
  let shortened = 0;
  for (const names of folders) {
    const { path, cut } = pathOf(names);
    if (cut) shortened += 1;
    if (path) wanted.add(path);
  }
  return { items, duplicates, repeated, invalid, folders: [...wanted], shortened };
}
