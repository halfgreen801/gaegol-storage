// 브라우저가 내보내는 즐겨찾기 파일(HTML) 읽기와 쓰기.
// Chrome, Edge, Safari, Firefox 가 모두 같은 옛 형식(Netscape Bookmark File)을 쓴다.
// 파일 안의 글자는 그대로 화면에 넣지 않고, 필요한 값만 글자로 뽑아낸다.

const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function decodeEntities(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, body) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return whole;
      return String.fromCodePoint(code);
    }
    const named = NAMED[body.toLowerCase()];
    return named === undefined ? whole : named;
  });
}

// 아래 세 함수는 일부러 글자를 한 번씩만 훑는다. 깨졌거나 일부러 꼬아 만든 파일
// (닫히지 않는 꺾쇠나 따옴표가 수만 개 이어지는 것)을 읽다가 화면이 멈추지 않게 하기 위해서다.

/** `<…>` 를 걷어 낸다. 닫히지 않은 `<` 는 글자로 둔다. */
function stripTags(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf("<", i);
    const gt = lt === -1 ? -1 : text.indexOf(">", lt + 1);
    if (gt === -1) break;
    out += text.slice(i, lt);
    i = gt + 1;
  }
  return out + text.slice(i);
}

/**
 * `<` 위치에서 시작해 꼬리표의 끝(`>`)을 찾는다. 따옴표 안의 `>` 는 건너뛴다.
 * 결과: [끝 위치 (못 찾으면 -1), 어디까지 살폈는지]
 *
 * 따옴표가 열린 채 줄이 바뀌고 다음 줄이 새 꼬리표로 시작하면, 따옴표 짝이 어긋난 줄로 보고 그만둔다.
 * (그러지 않으면 다음에 나오는 따옴표까지, 그 사이의 즐겨찾기를 통째로 속성 값으로 삼켜 버린다.)
 */
function tagEnd(text, start) {
  let quote = "";
  let i = start + 1;
  for (; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = "";
      else if (ch === "\n" && /^\s*</.test(text.slice(i + 1, i + 200))) break;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return [i, i];
    }
  }
  return [-1, i];
}

function readAttributes(source) {
  const attrs = {};
  // 값 부분을 "있어도 되고 없어도 되는 것"으로 둔다. 그래야 `=` 없이 길게 이어진 글자를
  // 한 번에 지나간다 (값이 꼭 있어야 한다고 쓰면 글자마다 처음부터 다시 훑는다).
  const re = /([a-z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/gi;
  let m;
  while ((m = re.exec(source)) !== null) {
    const value = m[2] ?? m[3] ?? m[4];
    if (value === undefined) continue;
    const name = m[1].toLowerCase();
    if (!(name in attrs)) attrs[name] = decodeEntities(value);
  }
  return attrs;
}

/** ADD_DATE 는 보통 초 단위지만, 밀리초나 마이크로초로 쓰는 도구도 있다. */
function dateFromStamp(value, nowMs) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  let ms = n;
  if (n < 1e11) ms = n * 1000;
  else if (n > 1e14) ms = n / 1000;
  if (ms < Date.UTC(1990, 0, 1) || ms > nowMs + 86400000) return null;
  return new Date(Math.round(ms)).toISOString();
}

/**
 * 폴더 안의 폴더를 이 단계까지만 따라간다. 그보다 깊이 든 것은 이 단계의 폴더에 든 것으로 본다.
 * 보관함의 폴더 경로는 200자까지라(model.js 의 LIMITS.folder) 100단계 남짓보다 깊은 폴더는 어차피 담지 못한다.
 * 한도가 없으면 폴더가 수만 겹으로 든 파일(깨졌거나 꼬아 만든 것)을 읽다가 기억 공간이 바닥난다.
 */
const MAX_DEPTH = 128;
/**
 * 폴더 이름 칸의 한도. 폴더 하나는 제 깊이만큼의 칸을 쓴다 (바깥부터의 이름들을 폴더마다 들고 있으므로).
 * 다 쓰면 그 뒤의 폴더는 따로 세지 않고, 그 안의 것은 바깥 폴더에 든 것으로 본다.
 * 사람이 모은 즐겨찾기는 폴더가 수천 개여도 수만 칸이면 된다. 한도가 없으면 깊은 곳에 폴더를 수십만 개 넣은 파일
 * (꼬아 만든 것)을 읽고 경로로 바꾸는 데 수십 초가 걸리고, 기억 공간도 수백 MB 를 쓴다.
 */
const MAX_FOLDER_SLOTS = 200000;
const TOP = Object.freeze([]);

/**
 * 즐겨찾기 파일을 읽어 { entries, folders, toolbar } 를 돌려준다.
 * entries: [{ url, title, folder: ['단계1','단계2'], createdAt(ISO|null), note, tags: [] }]
 * folders: 파일에 적힌 폴더 전부. 하나하나가 바깥부터의 이름들이다: [['즐겨찾기 모음'], ['즐겨찾기 모음','개발'], …]
 *   링크가 하나도 없는 빈 폴더도 들어 있다 (entries 만으로는 빈 폴더를 알 수 없다).
 * toolbar: 브라우저의 '즐겨찾기 모음'(주소창 아래 막대) 폴더의 이름들. 그런 폴더가 없으면 null.
 *   Edge·Chrome·Firefox 는 그 폴더에 PERSONAL_TOOLBAR_FOLDER 표시를 붙여 내보낸다.
 *
 * 같은 폴더에 든 항목들의 folder 는 같은 배열 하나를 함께 가리킨다 (고칠 수 없게 얼려 둔다).
 */
export function parseBookmarksHtml(text, nowMs = Date.now()) {
  const source = String(text ?? "");
  const lower = source.toLowerCase();
  const entries = [];
  const folders = [];
  let toolbar = null;
  let slots = 0; // 지금까지 쓴 폴더 이름 칸 (MAX_FOLDER_SLOTS)
  const outer = []; // 열려 있는 <DL> 마다 하나: 그 안으로 들어오기 전에 있던 폴더
  let path = TOP; // 지금 들어와 있는 폴더 (바깥부터의 이름들)
  let pendingFolder = null; // 방금 읽은 <H3> 의 폴더. 이어지는 <DL> 이 그 폴더의 안이다.
  let last = null;
  let i = 0;
  // 따옴표 짝이 안 맞는 줄에서는 꼬리표의 끝을 찾느라 파일 끝까지 헛돈다.
  // 그런 줄이 아주 많은 파일에서는 따옴표 살피기를 그만두고 가장 가까운 닫는 표시만 쓴다.
  let wasted = 0;
  const patience = Math.max(source.length * 4, 1000000);

  while (i < source.length) {
    const lt = source.indexOf("<", i);
    if (lt === -1) break;
    if (lower.startsWith("<!--", lt)) {
      const close = source.indexOf("-->", lt + 4);
      i = close === -1 ? source.length : close + 3;
      continue;
    }
    let [end, reached] = wasted > patience ? [-1, lt] : tagEnd(source, lt);
    // 따옴표 짝이 안 맞는 줄이 있어도 뒤의 즐겨찾기를 잃지 않도록, 가장 가까운 닫는 표시로 물러선다.
    if (end === -1) {
      wasted += reached - lt;
      end = source.indexOf(">", lt);
    }
    if (end === -1) break;
    const inner = source.slice(lt + 1, end);
    const name = (inner.match(/^\/?\s*([a-z0-9]+)/i) || [])[1]?.toLowerCase() || "";
    const closing = inner.startsWith("/");
    i = end + 1;

    if (name === "h3" && !closing) {
      const close = lower.indexOf("</h3", i);
      const stop = close === -1 ? source.length : close;
      const title = decodeEntities(stripTags(source.slice(i, stop))).replace(/\s+/g, " ").trim();
      // 이름이 없는 폴더, 너무 깊이 든 폴더, 한도를 넘긴 뒤의 폴더는 따로 세지 않는다. 그 안의 것은 바깥 폴더에 든 것으로 본다.
      const room = title && path.length < MAX_DEPTH && slots + path.length < MAX_FOLDER_SLOTS;
      pendingFolder = room ? Object.freeze([...path, title]) : null;
      if (pendingFolder) {
        slots += pendingFolder.length;
        folders.push(pendingFolder);
        if (!toolbar && path === TOP && String(readAttributes(inner).personal_toolbar_folder).toLowerCase() === "true") toolbar = pendingFolder;
      }
      i = stop;
      last = null;
    } else if (name === "dl") {
      if (closing) {
        path = outer.pop() ?? TOP;
      } else {
        outer.push(path);
        if (pendingFolder) path = pendingFolder;
        pendingFolder = null;
      }
      last = null;
    } else if (name === "a" && !closing) {
      const attrs = readAttributes(inner);
      const close = lower.indexOf("</a", i);
      const stop = close === -1 ? source.length : close;
      const title = decodeEntities(stripTags(source.slice(i, stop))).replace(/\s+/g, " ").trim();
      i = stop;
      last = {
        url: (attrs.href || "").trim(),
        title,
        folder: path,
        createdAt: dateFromStamp(attrs.add_date, nowMs),
        note: "",
        tags: attrs.tags ? attrs.tags.split(",").map((t) => t.trim()).filter(Boolean) : [],
      };
      entries.push(last);
    } else if (name === "dd" && !closing) {
      const next = source.indexOf("<", i);
      const stop = next === -1 ? source.length : next;
      if (last) last.note = decodeEntities(source.slice(i, stop)).trim();
      i = stop;
    }
  }
  return { entries, folders, toolbar };
}

/** 파일이 즐겨찾기 형식처럼 보이는가 (안내 문구용) */
export function looksLikeBookmarksHtml(text) {
  const head = String(text ?? "").slice(0, 4000).toLowerCase();
  return head.includes("netscape-bookmark-file") || (head.includes("<dl") && head.includes("<a "));
}

function esc(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * 항목들을 브라우저가 가져올 수 있는 즐겨찾기 파일로 만든다. 지운 항목은 빼고 넘겨야 한다.
 * 웹 주소(http, https)가 아닌 것은 넣지 않는다: 이 파일을 브라우저에 넣으면 누르는 즉시 실행되는
 * 즐겨찾기(javascript: 등)가 될 수 있기 때문이다. 앱으로는 그런 주소를 저장할 수 없지만 한 번 더 막는다.
 *
 * folderOrder: 폴더 경로들을 화면에 보이는 순서대로 준 것. 주면 파일의 폴더도 그 순서를 따르고,
 *   항목이 없는 빈 폴더도 파일에 들어간다. 주지 않으면 항목이 든 폴더만 가나다순으로 적는다.
 */
export function buildBookmarksHtml(items, folderOrder = []) {
  const root = { folders: new Map(), items: [] };
  const nodeAt = (path) => {
    let node = root;
    for (const name of path ? String(path).split("/") : []) {
      if (!node.folders.has(name)) node.folders.set(name, { folders: new Map(), items: [] });
      node = node.folders.get(name);
    }
    return node;
  };
  // 폴더를 받은 순서대로 먼저 만들어 둔다 (Map 은 넣은 순서를 기억한다).
  for (const path of folderOrder) nodeAt(path);
  for (const item of items) {
    if (!/^https?:\/\//i.test(String(item.url ?? ""))) continue;
    nodeAt(item.folder).items.push(item);
  }

  const lines = [
    "<!DOCTYPE NETSCAPE-Bookmark-file-1>",
    "<!-- This is an automatically generated file.",
    "     It will be read and overwritten.",
    "     DO NOT EDIT! -->",
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    "<TITLE>Bookmarks</TITLE>",
    "<H1>Bookmarks</H1>",
  ];
  const write = (node, depth) => {
    const pad = "    ".repeat(depth);
    lines.push(`${pad}<DL><p>`);
    const names = [...node.folders.keys()];
    if (!folderOrder.length) names.sort((a, b) => a.localeCompare(b, "ko"));
    for (const name of names) {
      lines.push(`${pad}    <DT><H3>${esc(name)}</H3>`);
      write(node.folders.get(name), depth + 1);
    }
    for (const item of node.items) {
      const seconds = Math.floor(Date.parse(item.createdAt) / 1000);
      const date = Number.isFinite(seconds) ? ` ADD_DATE="${seconds}"` : "";
      const tags = item.tags.length ? ` TAGS="${esc(item.tags.join(","))}"` : "";
      lines.push(`${pad}    <DT><A HREF="${esc(item.url)}"${date}${tags}>${esc(item.title || item.url)}</A>`);
      if (item.note) lines.push(`${pad}    <DD>${esc(item.note.replace(/\s+/g, " "))}`);
    }
    lines.push(`${pad}</DL><p>`);
  };
  write(root, 0);
  return lines.join("\n") + "\n";
}
