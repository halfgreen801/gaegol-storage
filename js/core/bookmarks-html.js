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

function stripTags(text) {
  return text.replace(/<[^>]*>/g, "");
}

/** `<` 위치에서 시작해 꼬리표의 끝(`>`)을 찾는다. 따옴표 안의 `>` 는 건너뛴다. */
function tagEnd(text, start) {
  let quote = "";
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function readAttributes(source) {
  const attrs = {};
  const re = /([a-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
  let m;
  while ((m = re.exec(source)) !== null) {
    const name = m[1].toLowerCase();
    if (!(name in attrs)) attrs[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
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
 * 즐겨찾기 파일을 읽어 { entries, folders } 를 돌려준다.
 * entries: [{ url, title, folder: ['단계1','단계2'], createdAt(ISO|null), note, tags: [] }]
 */
export function parseBookmarksHtml(text, nowMs = Date.now()) {
  const source = String(text ?? "");
  const lower = source.toLowerCase();
  const entries = [];
  const stack = [];
  let pendingFolder = null;
  let last = null;
  let i = 0;

  while (i < source.length) {
    const lt = source.indexOf("<", i);
    if (lt === -1) break;
    if (lower.startsWith("<!--", lt)) {
      const close = source.indexOf("-->", lt + 4);
      i = close === -1 ? source.length : close + 3;
      continue;
    }
    let end = tagEnd(source, lt);
    // 따옴표 짝이 안 맞는 줄이 있어도 뒤의 즐겨찾기를 잃지 않도록, 가장 가까운 닫는 표시로 물러선다.
    if (end === -1) end = source.indexOf(">", lt);
    if (end === -1) break;
    const inner = source.slice(lt + 1, end);
    const name = (inner.match(/^\/?\s*([a-z0-9]+)/i) || [])[1]?.toLowerCase() || "";
    const closing = inner.startsWith("/");
    i = end + 1;

    if (name === "h3" && !closing) {
      const close = lower.indexOf("</h3", i);
      const stop = close === -1 ? source.length : close;
      pendingFolder = decodeEntities(stripTags(source.slice(i, stop))).replace(/\s+/g, " ").trim();
      i = stop;
      last = null;
    } else if (name === "dl") {
      if (closing) {
        stack.pop();
      } else {
        stack.push(pendingFolder);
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
        folder: stack.filter((part) => part !== null && part !== ""),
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
  return { entries };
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

/** 항목들을 브라우저가 가져올 수 있는 즐겨찾기 파일로 만든다. 지운 항목은 빼고 넘겨야 한다. */
export function buildBookmarksHtml(items) {
  const root = { folders: new Map(), items: [] };
  for (const item of items) {
    let node = root;
    for (const name of item.folder ? item.folder.split("/") : []) {
      if (!node.folders.has(name)) node.folders.set(name, { folders: new Map(), items: [] });
      node = node.folders.get(name);
    }
    node.items.push(item);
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
    const names = [...node.folders.keys()].sort((a, b) => a.localeCompare(b, "ko"));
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
