// 앱이 불러오는 파일이 오프라인 보관 목록(sw.js 의 SHELL_FILES)에 빠짐없이 들어 있는지 확인한다.
// 하나라도 빠지면, 연결이 없을 때 그 파일을 못 불러 앱이 열리지 않는다.

import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { posix } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (path) => readFile(ROOT + path, "utf8");

async function shellFiles() {
  const sw = await read("sw.js");
  const block = sw.slice(sw.indexOf("const SHELL_FILES"), sw.indexOf("];", sw.indexOf("const SHELL_FILES")));
  return [...block.matchAll(/"\.\/([^"]*)"/g)].map((m) => m[1]);
}

/** 파일 하나가 불러오는 다른 파일들 (같은 저장소 안의 것만) */
async function references(path) {
  const text = await read(path);
  const found = [];
  if (path.endsWith(".html")) {
    for (const m of text.matchAll(/<(?:script|link|img)\b[^>]*?\b(?:src|href)="([^"]+)"/g)) found.push(m[1]);
  } else if (path.endsWith(".js")) {
    for (const m of text.matchAll(/\bfrom\s+"(\.[^"]+)"/g)) found.push(m[1]);
    for (const m of text.matchAll(/\bimport\s*\(?\s*"(\.[^"]+)"/g)) found.push(m[1]);
  } else if (path.endsWith(".webmanifest")) {
    for (const icon of JSON.parse(text).icons || []) found.push(icon.src);
  }
  return found
    .filter((ref) => !/^[a-z][a-z0-9+.-]*:/i.test(ref) && !ref.startsWith("#") && ref !== "./")
    .map((ref) => posix.normalize(posix.join(posix.dirname(path), ref.split(/[?#]/)[0])));
}

test("앱이 불러오는 파일이 모두 오프라인 보관 목록에 있고, 목록의 파일은 모두 실제로 있다", async () => {
  const listed = await shellFiles();
  assert.ok(listed.includes("") && listed.includes("index.html"), "첫 화면이 목록에 있다");
  assert.equal(new Set(listed).size, listed.length, "같은 파일을 두 번 적지 않는다");

  const needed = new Set(["index.html"]);
  const queue = ["index.html"];
  while (queue.length) {
    for (const ref of await references(queue.pop())) {
      if (needed.has(ref)) continue;
      needed.add(ref);
      if (/\.(html|js|webmanifest)$/.test(ref)) queue.push(ref);
    }
  }
  // 설치할 때만 쓰는 그림(둥근 틀용)은 앱을 여는 데 필요하지 않다.
  needed.delete("icon-maskable-512.png");

  const missing = [...needed].filter((path) => !listed.includes(path)).sort();
  assert.deepEqual(missing, [], "sw.js 의 SHELL_FILES 에 넣어야 하는 파일");
  assert.ok(needed.has("js/core/store.js") && needed.has("vendor/supabase-js.min.js") && needed.has("styles.css"), "따라가기가 제대로 됐다");

  for (const path of listed) {
    if (path === "") continue;
    await access(ROOT + path);
  }
});
