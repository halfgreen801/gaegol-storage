// 목록 거르기, 찾기, 줄 세우기, 폴더·태그 모으기

import { isInTrash } from "./model.js";
import { displayUrl } from "./urls.js";

const haystacks = new WeakMap();

export function fold(text) {
  return String(text ?? "").normalize("NFC").toLowerCase();
}

function haystack(item) {
  let text = haystacks.get(item);
  if (text === undefined) {
    text = fold([item.title, displayUrl(item.url), item.url, item.note, item.folder, item.tags.join(" ")].join("\n"));
    haystacks.set(item, text);
  }
  return text;
}

export function queryTerms(query) {
  return fold(query).split(/\s+/).filter(Boolean);
}

/** 폴더 a 가 폴더 b 자신이거나 그 아래에 있는가 */
export function isInFolder(itemFolder, folder) {
  return itemFolder === folder || itemFolder.startsWith(folder + "/");
}

const SORTERS = {
  newest: (a, b) => cmp(b.createdAt, a.createdAt) || cmp(a.id, b.id),
  oldest: (a, b) => cmp(a.createdAt, b.createdAt) || cmp(a.id, b.id),
  edited: (a, b) => cmp(b.editedAt, a.editedAt) || cmp(a.id, b.id),
  title: (a, b) => titleOf(a).localeCompare(titleOf(b), "ko") || cmp(a.id, b.id),
  reading: (a, b) => cmp(b.readingAt || "", a.readingAt || "") || cmp(a.id, b.id),
  deleted: (a, b) => cmp(b.deletedAt || "", a.deletedAt || "") || cmp(a.id, b.id),
};

function cmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function titleOf(item) {
  return item.title || displayUrl(item.url);
}

/**
 * 조건에 맞는 항목을 줄 세워 돌려준다.
 * view: 'all' | 'reading' | 'unfiled' | 'trash'
 */
export function filterItems(items, { view = "all", folder = null, tag = null, query = "", sort = "newest", now = Date.now() } = {}) {
  const terms = queryTerms(query);
  const tagKey = tag === null ? null : fold(tag);
  const out = [];
  for (const item of items) {
    if (view === "trash") {
      if (!isInTrash(item, now)) continue;
    } else {
      if (item.deletedAt) continue;
      if (view === "reading" && !item.isReading) continue;
      if (view === "unfiled" && item.folder) continue;
      if (folder !== null && !isInFolder(item.folder, folder)) continue;
      if (tagKey !== null && !item.tags.some((t) => fold(t) === tagKey)) continue;
    }
    if (terms.length) {
      const text = haystack(item);
      if (!terms.every((term) => text.includes(term))) continue;
    }
    out.push(item);
  }
  const sorter = view === "trash" ? SORTERS.deleted : SORTERS[sort] || SORTERS.newest;
  return out.sort(sorter);
}

/** 화면 왼쪽에 보여 줄 숫자들 */
export function countViews(items, now = Date.now()) {
  const counts = { all: 0, reading: 0, unfiled: 0, trash: 0 };
  for (const item of items) {
    if (item.deletedAt) {
      if (isInTrash(item, now)) counts.trash += 1;
      continue;
    }
    counts.all += 1;
    if (item.isReading) counts.reading += 1;
    if (!item.folder) counts.unfiled += 1;
  }
  return counts;
}

/**
 * 폴더 나무. 각 마디: { name, path, count(바로 안), total(아래 포함), children }
 */
export function buildFolderTree(items) {
  const root = { name: "", path: "", count: 0, total: 0, children: [], index: new Map() };
  for (const item of items) {
    if (item.deletedAt || !item.folder) continue;
    let node = root;
    let path = "";
    for (const name of item.folder.split("/")) {
      path = path ? path + "/" + name : name;
      let child = node.index.get(name);
      if (!child) {
        child = { name, path, count: 0, total: 0, children: [], index: new Map() };
        node.index.set(name, child);
        node.children.push(child);
      }
      child.total += 1;
      node = child;
    }
    node.count += 1;
  }
  const finish = (node) => {
    delete node.index;
    node.children.sort((a, b) => a.name.localeCompare(b.name, "ko"));
    node.children.forEach(finish);
  };
  finish(root);
  return root.children;
}

/** 폴더 경로 전체 목록 (입력 도우미용), 가나다순 */
export function listFolders(items) {
  const set = new Set();
  for (const item of items) {
    if (item.deletedAt || !item.folder) continue;
    let path = "";
    for (const name of item.folder.split("/")) {
      path = path ? path + "/" + name : name;
      set.add(path);
    }
  }
  return [...set].sort((a, b) => a.localeCompare(b, "ko"));
}

/** 태그와 쓰인 횟수. 많이 쓴 순서, 같으면 가나다순 */
export function countTags(items) {
  const map = new Map();
  for (const item of items) {
    if (item.deletedAt) continue;
    for (const tag of item.tags) {
      const key = fold(tag);
      const entry = map.get(key);
      if (entry) entry.count += 1;
      else map.set(key, { tag, count: 1 });
    }
  }
  return [...map.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, "ko"));
}
