// 실제 브라우저(Chromium)로 앱 전체를 써 보는 시험.
// 로그인 통로와 데이터 통로는 tests/e2e/server.js 가 흉내 내고, 데이터는 실제 PostgreSQL 에 들어간다.
//
// 쓰는 법: npm run test:e2e   (Playwright 와 PostgreSQL 이 있는 환경에서)

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { after, before, test as nodeTest } from "node:test";
import { fileURLToPath } from "node:url";

import { saveButtonCode } from "../../js/core/incoming.js";
import { edgeLarge, edgeSample, LONG_NAMES } from "../fixtures/edge-favorites.js";
import { asUser, createTestDatabase } from "../support/db.js";
import { startServer } from "./server.js";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = fileURLToPath(new URL("./output/", import.meta.url));

const AUTH_KEY = "gaegol-storage-auth";
const LAST_USER_KEY = "gaegol-storage:last-user";

const USERS = Array.from({ length: 60 }, (_, n) => ({
  id: `00000000-0000-4000-8000-${String(n + 1).padStart(12, "0")}`,
  email: `user${n + 1}@example.com`,
  password: `password-${n + 1}`,
}));
let nextUser = 0;
const freshUser = () => {
  // 시험을 늘리다 계정이 모자라면 엉뚱한 곳에서 실패하므로, 여기서 바로 알린다
  if (nextUser >= USERS.length) throw new Error("시험용 계정이 모자랍니다. USERS 의 수를 늘려 주세요.");
  return USERS[nextUser++];
};

// 시험 하나는 3분 안에 끝나야 한다. 명령줄의 --test-timeout 은 시험 하나만이 아니라 이 파일 전체에도 걸리므로,
// 그쪽은 넉넉히 두고(tests/e2e/run.js) 시험 하나의 제한은 여기서 둔다.
const TEST_LIMIT = 180000;
const test = (name, fn) => nodeTest(name, { timeout: TEST_LIMIT }, fn);

let db;
let server;
let foreign; // 남의 사이트 (앱과 주소가 다르다). 저장 단추를 누르는 곳.
let browser;
const problems = [];

const FOREIGN_TITLE = "남의 글 & 제목";
const WIKI_REPO = "some-owner/some-wiki";

/** 어떤 주소로 열어도 같은 글을 보여 주는 남의 사이트 */
async function startForeign() {
  const site = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>남의 글 &amp; 제목</title></head><body><h1>남의 사이트</h1></body></html>`);
  });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${site.address().port}`,
    close: () =>
      new Promise((resolve) => {
        site.closeAllConnections?.();
        site.close(() => resolve());
      }),
  };
}

let starting = null;
before(async () => {
  starting = (async () => {
    await mkdir(OUT, { recursive: true });
    db = await createTestDatabase();
    for (const user of USERS) await db.addUser(user.id, user.email);
    server = await startServer({ pool: db.pool, users: USERS, config: { wikiRepo: WIKI_REPO } });
    foreign = await startForeign();
    browser = await chromium.launch();
  })();
  await starting;
});

after(async () => {
  // 이름으로 고른 시험(--test-name-pattern)이 이 파일에 하나도 없으면, Node 는 before 가 끝나기 전에 after 를 부른다.
  // 그때에도 띄우던 것을 끝까지 기다렸다가 닫는다 (닫지 않으면 브라우저와 서버가 남아 시험이 끝나지 않는다).
  await starting?.catch(() => null);
  await browser?.close();
  await foreign?.close();
  await server?.close();
  await db?.drop();
});

// ------------------------------------------------------------ 도우미

// 사람에게 보여 줄 선명한 그림이 필요할 때만 SHOT_SCALE=2 로 돌린다 (평소에는 1).
const SHOT_SCALE = Number(process.env.SHOT_SCALE) || 1;

async function device(options = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: SHOT_SCALE, ...options });
  const page = await newPage(context);
  return { context, page };
}

async function newPage(context) {
  return track(await context.newPage());
}

/** 이 창에서 브라우저가 알리는 문제를 모은다 (마지막 시험이 하나도 없는지 본다) */
function track(page) {
  page.on("pageerror", (error) => problems.push(`[pageerror] ${error.message}`));
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    // 연결을 일부러 끊는 시험에서 브라우저가 남기는 기록은 문제로 세지 않는다.
    if (/Failed to load resource|net::ERR_|ERR_INTERNET_DISCONNECTED|Failed to fetch/i.test(text)) return;
    problems.push(`[console] ${text}`);
  });
  return page;
}

/**
 * 남의 사이트의 페이지에 저장 단추를 달아 둔다. 즐겨찾기 막대에 달린 단추와 같은 코드가 그 페이지에서 돈다.
 * blocked: 새 창을 열어 주지 않는 브라우저를 흉내 낸다.
 */
async function plantSaveButton(page, code, { blocked = false } = {}) {
  await page.evaluate(
    ([href, block]) => {
      if (block) window.open = () => null;
      const link = document.createElement("a");
      link.id = "saveButton";
      link.href = href;
      link.textContent = "개골저장";
      document.body.prepend(link);
    },
    [code, blocked],
  );
}

/** 저장 단추를 눌러 새로 뜬 저장 창을 돌려준다 */
async function pressSaveButton(context, page) {
  const [popup] = await Promise.all([context.waitForEvent("page"), page.click("#saveButton")]);
  return track(popup);
}

/** 저장 창이 끝난 뒤의 알림이 그 글로 떠 있기를 기다린다 */
const quickNotice = (page, title) =>
  page.waitForFunction(
    (want) => !document.querySelector("#quickView").hidden && document.querySelector("#quickTitle").textContent === want,
    title,
    { timeout: 15000 },
  );

async function login(page, user, base = server.url) {
  await page.goto(base + "/");
  await page.waitForSelector("#loginView:not([hidden])");
  await page.fill("#loginEmail", user.email);
  await page.fill("#loginPassword", user.password);
  await page.click("#loginSubmit");
  await page.waitForSelector("#appView:not([hidden])");
}

const phase = (page, name, timeout = 15000) => page.waitForSelector(`#syncButton[data-phase="${name}"]`, { timeout });
const closed = (page, id) => page.waitForSelector(`#${id}:not([open])`, { state: "attached" });
const titles = (page) => page.$$eval("#list .item-title", (nodes) => nodes.map((n) => n.textContent));

async function waitTitles(page, expected, message) {
  try {
    await page.waitForFunction(
      (want) => JSON.stringify([...document.querySelectorAll("#list .item-title")].map((n) => n.textContent)) === JSON.stringify(want),
      expected,
      { timeout: 15000 },
    );
  } catch {
    assert.deepEqual(await titles(page), expected, message);
  }
}

/** 목록에 그 제목들이 (순서와 상관없이) 보이기를 기다린다. 휴지통은 한꺼번에 지운 것들의 순서가 정해져 있지 않다. */
async function waitTitleSet(page, expected, message) {
  const want = [...expected].sort();
  try {
    await page.waitForFunction(
      (list) => JSON.stringify([...document.querySelectorAll("#list .item-title")].map((n) => n.textContent).sort()) === JSON.stringify(list),
      want,
      { timeout: 15000 },
    );
  } catch {
    assert.deepEqual((await titles(page)).sort(), want, message);
  }
}

/** 목록에서 그 제목의 줄 */
const itemRow = (title) => `#list .item:has(.item-title:text-is("${title}"))`;

/**
 * 편집 창의 폴더 고르는 칸에서 폴더를 고른다.
 * 아직 없는 폴더는 사용자가 하듯 '새 폴더' 단추로 윗단계부터 만든다.
 */
async function chooseFolder(page, path) {
  const steps = path.split("/");
  for (let i = 1; i <= steps.length; i += 1) {
    const at = steps.slice(0, i).join("/");
    const exists = await page.$eval("#editorFolder", (select, value) => [...select.options].some((o) => o.value === value), at);
    if (exists) continue;
    await page.click("#editorNewFolder");
    await page.waitForSelector("#askDialog[open]");
    await page.fill("#askInput", steps[i - 1]);
    await page.selectOption("#askSelect", { value: steps.slice(0, i - 1).join("/") });
    await page.click("#askOk");
    await closed(page, "askDialog");
  }
  await page.selectOption("#editorFolder", { value: path });
}

async function add(page, fields) {
  const fab = await page.isVisible("#fab");
  await page.click(fab ? "#fab" : "#addButton");
  await page.waitForSelector("#editorDialog[open]");
  await page.fill("#editorUrl", fields.url);
  if (fields.title !== undefined) await page.fill("#editorItemTitle", fields.title);
  if (fields.folder !== undefined) await chooseFolder(page, fields.folder);
  if (fields.tags !== undefined) await page.fill("#editorTags", fields.tags);
  if (fields.note !== undefined) await page.fill("#editorNote", fields.note);
  if (fields.reading) await page.check("#editorReading");
  await page.click("#editorSave");
  await closed(page, "editorDialog");
}

/**
 * 기기 안 작은 보관함(로그인 정보가 든 곳)을 읽거나 고친다.
 * value 를 주지 않으면 읽고, 주면 그 값으로 바꾼다. 없는 값은 null.
 */
function deviceValue(page, key, value) {
  return page.evaluate(
    ([name, next]) =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open("gaegol-storage:device");
        // 앱이 아직 만들지 않았다면 시험이 대신 만들지 않는다
        open.onupgradeneeded = () => open.transaction.abort();
        open.onerror = () => resolve(null);
        open.onsuccess = () => {
          const database = open.result;
          const tx = database.transaction("kv", next === null ? "readonly" : "readwrite");
          const request = next === null ? tx.objectStore("kv").get(name) : tx.objectStore("kv").put(next, name);
          tx.oncomplete = () => {
            database.close();
            resolve(next === null ? (request.result ?? null) : next);
          };
          tx.onerror = () => {
            database.close();
            reject(tx.error);
          };
        };
      }),
    [key, value ?? null],
  );
}

/** 이 기기에 받아 둔 목록(계정별 보관소)이 남아 있는가 */
const hasLocalStore = (page, user) =>
  page.evaluate(async (id) => (await indexedDB.databases()).some((d) => d.name === "gaegol-storage:" + id), user.id);

async function logout(page) {
  await page.click("#settingsButton");
  await page.click("#logoutButton");
  await page.waitForSelector("#askDialog[open]");
  await page.click("#askOk");
  await page.waitForSelector("#loginView:not([hidden])");
}

async function syncNow(page) {
  await page.click("#settingsButton");
  await page.click("#syncNowButton");
  await page.click("#settingsDialog [data-close]");
  await closed(page, "settingsDialog");
}

async function rows(user, columns = "title, folder, tags, is_reading, deleted_at is not null as deleted, url") {
  const result = await db.pool.query(`select ${columns} from public.storage_items where user_id = $1 order by created_at, title`, [user.id]);
  return result.rows;
}

/** 서버의 폴더 목록: [{ path, sort_order, deleted }] 경로의 글자 순 */
async function folderRows(user, pool = db.pool) {
  const result = await pool.query(
    "select path, sort_order, deleted_at is not null as deleted from public.storage_folders where user_id = $1",
    [user.id],
  );
  return result.rows.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

async function waitFolders(user, predicate, message, pool = db.pool) {
  const until = Date.now() + 15000;
  let last = [];
  while (Date.now() < until) {
    last = await folderRows(user, pool);
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  assert.fail(`${message}: ${JSON.stringify(last)}`);
}

/** 서버에 살아 있는 폴더의 경로들 (경로 순) */
const livePaths = (list) => list.filter((row) => !row.deleted).map((row) => row.path);

// ---- 폴더 관리 창을 다루는 도우미

async function openFolders(page) {
  if (await page.isVisible("#navToggle")) await page.click("#navToggle");
  await page.click("#folderManageButton");
  await page.waitForSelector("#foldersDialog[open]");
}

async function closeFolders(page) {
  await page.click("#foldersDialog [data-close]");
  await closed(page, "foldersDialog");
}

/** 폴더 관리 창에 보이는 폴더들: 위에서부터 ["개발", "개발/웹", …] */
const managed = (page) => page.$$eval("#foldersTree .fm-item", (nodes) => nodes.map((n) => n.dataset.path));

/** 왼쪽 메뉴에 지금 보이는 폴더 이름들 (접힌 폴더의 아래는 보이지 않는다) */
const navFolders = (page) => page.$$eval("#navFolders .nav-label", (nodes) => nodes.map((n) => n.textContent));

/** 폴더 관리 창에서 지금 고른 폴더의 경로 (없으면 null) */
const pickedFolder = (page) => page.evaluate(() => document.querySelector("#foldersTree .fm-item.selected")?.dataset.path ?? null);

/** 폴더 관리 창에서 폴더를 눌러 고른 뒤, 창 아래쪽의 단추를 누른다. act: rename | move | child | up | down | delete */
async function folderAct(page, path, act) {
  if ((await pickedFolder(page)) !== path) {
    await page.locator(`#foldersTree .fm-item[data-path="${path}"] .fm-row`).click();
    await page.waitForFunction((want) => document.querySelector("#foldersTree .fm-item.selected")?.dataset.path === want, path);
  }
  await page.click(`#foldersActions [data-act="${act}"]`);
}

/** 폴더 관리 창에서 새 폴더를 만든다. parent 를 주면 그 폴더 아래에 만든다. */
async function makeFolder(page, name, parent = "") {
  if (parent) await folderAct(page, parent, "child");
  else await page.click("#foldersNew");
  await page.waitForSelector("#askDialog[open]");
  assert.equal(await page.inputValue("#askSelect"), parent, "만들 위치가 미리 골라져 있다");
  await page.fill("#askInput", name);
  await page.click("#askOk");
  await closed(page, "askDialog");
}

async function waitRowsWith(user, columns, predicate, message) {
  const until = Date.now() + 15000;
  let last = [];
  while (Date.now() < until) {
    last = await rows(user, columns);
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  assert.fail(`${message}: ${JSON.stringify(last)}`);
}

const waitRows = (user, predicate, message) => waitRowsWith(user, undefined, predicate, message);

/** 여러 개 선택했을 때의 단추가 모두 화면 안에 보이는지 */
async function assertBulkButtonsVisible(page, width, height) {
  for (const id of ["bulkMove", "bulkReadOn", "bulkReadOff", "bulkDelete", "bulkDone"]) {
    const box = await page.locator("#" + id).boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= height, `${id} 단추가 화면 안에 보인다: ${JSON.stringify(box)}`);
  }
}

// ------------------------------------------------------------ 시험

test("로그인: 틀린 비밀번호는 안내하고, 맞으면 빈 보관함이 열린다", async () => {
  const user = freshUser();
  const { context, page } = await device();
  await page.goto(server.url + "/");
  await page.waitForSelector("#loginView:not([hidden])");
  await page.fill("#loginEmail", user.email);
  await page.fill("#loginPassword", "wrong");
  await page.click("#loginSubmit");
  await page.waitForSelector("#loginError:not([hidden])");
  assert.equal(await page.textContent("#loginError"), "이메일 또는 비밀번호가 맞지 않습니다.");
  assert.equal(await page.inputValue("#loginPassword"), "", "틀린 비밀번호는 칸에 남기지 않는다");

  await page.fill("#loginPassword", user.password);
  await page.click("#loginSubmit");
  await page.waitForSelector("#appView:not([hidden])");
  await phase(page, "idle");
  assert.match(await page.textContent("#emptyState"), /아직 저장한 즐겨찾기가 없습니다/);
  assert.equal(await page.textContent("#listCount"), "0개");
  await context.close();
});

test("저장, 고치기, 읽을거리, 지우기와 실행 취소가 서버까지 반영된다", async () => {
  const user = freshUser();
  const { context, page } = await device();
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await login(page, user);

  await add(page, { url: "react.dev/learn?utm_source=x", title: "React 배우기", folder: "개발/웹", tags: "React, #프런트, react", note: "훅부터" });
  await waitTitles(page, ["React 배우기"]);
  let saved = await waitRows(user, (r) => r.length === 1, "서버에 한 줄");
  assert.deepEqual(saved[0], { title: "React 배우기", folder: "개발/웹", tags: ["React", "프런트"], is_reading: false, deleted: false, url: "https://react.dev/learn" });
  assert.match(await page.textContent("#list .item-meta"), /^react\.dev · 개발 \/ 웹 · 오늘$/);

  // 잘못된 주소와 이미 있는 주소
  await page.click("#addButton");
  await page.fill("#editorUrl", "javascript:alert(1)");
  await page.click("#editorSave");
  assert.match(await page.textContent("#editorUrlError"), /웹 주소만 저장/);
  await page.fill("#editorUrl", "https://www.react.dev/learn/");
  await page.click("#editorSave");
  assert.match(await page.textContent("#editorUrlError"), /이미 저장한 주소입니다/);
  await page.click("#editorUrlError .link-btn");
  assert.equal(await page.textContent("#editorTitle"), "즐겨찾기 고치기");
  assert.equal(await page.inputValue("#editorItemTitle"), "React 배우기");

  // 고치기
  await page.fill("#editorItemTitle", "React 공식 안내");
  await page.check("#editorReading");
  await page.click("#editorCopy");
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "https://react.dev/learn");
  await page.click("#editorSave");
  await closed(page, "editorDialog");
  await waitTitles(page, ["React 공식 안내"]);
  saved = await waitRows(user, (r) => r[0].title === "React 공식 안내" && r[0].is_reading, "고친 내용이 서버에");
  assert.equal(saved.length, 1, "고쳐도 줄이 늘지 않는다");

  // 목록의 책 단추로 읽을거리 끄기
  assert.equal(await page.getAttribute("#list .read-btn", "aria-pressed"), "true");
  await page.click("#list .read-btn");
  await page.waitForSelector('#list .read-btn[aria-pressed="false"]');
  await waitRows(user, (r) => r[0].is_reading === false, "읽을거리 해제가 서버에");

  // 지우기와 실행 취소
  await page.click('#list [data-act="edit"]');
  await page.click("#editorDelete");
  await waitTitles(page, []);
  await waitRows(user, (r) => r[0].deleted === true, "지운 표시가 서버에");
  await page.click(".toast button");
  await waitTitles(page, ["React 공식 안내"]);
  await waitRows(user, (r) => r[0].deleted === false, "실행 취소가 서버에");

  // 다시 지우고 휴지통에서 되살리기
  await page.click('#list [data-act="edit"]');
  await page.click("#editorDelete");
  await waitTitles(page, []);
  await page.click('#navTrash [data-view="trash"]');
  await waitTitles(page, ["React 공식 안내"]);
  assert.match(await page.textContent("#scopeHint"), /30일/);
  await page.click('#list [data-act="restore"]');
  await waitTitles(page, []);
  await page.click('#navViews [data-view="all"]');
  await waitTitles(page, ["React 공식 안내"]);
  await context.close();
});

test("한 기기에서 바꾼 것이 다른 기기에 나타나고, 같은 항목은 나중에 고친 쪽이 남는다", async () => {
  const user = freshUser();
  const mac = await device();
  const phone = await device({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
  await login(mac.page, user);
  await add(mac.page, { url: "https://example.com/1", title: "맥에서 저장" });
  await waitRows(user, (r) => r.length === 1, "맥의 저장이 서버에");

  await login(phone.page, user);
  await waitTitles(phone.page, ["맥에서 저장"]);

  await add(phone.page, { url: "https://example.com/2", title: "폰에서 저장", reading: true });
  await waitRows(user, (r) => r.length === 2, "폰의 저장이 서버에");
  await syncNow(mac.page);
  await waitTitles(mac.page, ["폰에서 저장", "맥에서 저장"]);

  // 두 기기가 서로 모르는 채 같은 항목을 고친다: 맥이 먼저, 폰이 나중
  await mac.context.setOffline(true);
  await phone.context.setOffline(true);
  await mac.page.click('#list .item:last-child [data-act="edit"]');
  await mac.page.fill("#editorItemTitle", "맥에서 먼저 고침");
  await mac.page.click("#editorSave");
  await closed(mac.page, "editorDialog");
  await phase(mac.page, "offline");
  assert.match(await mac.page.textContent("#syncText"), /오프라인 · 대기 1/);
  await phone.page.waitForTimeout(50);
  await phone.page.click('#list .item:last-child [data-act="edit"]');
  await phone.page.fill("#editorItemTitle", "폰에서 나중에 고침");
  await phone.page.click("#editorSave");
  await closed(phone.page, "editorDialog");

  // 나중에 고친 폰이 먼저 연결되고, 먼저 고친 맥이 뒤늦게 연결된다
  await phone.context.setOffline(false);
  await waitRows(user, (r) => r.some((x) => x.title === "폰에서 나중에 고침"), "폰의 수정이 서버에");
  await mac.context.setOffline(false);
  await phase(mac.page, "idle");
  await waitTitles(mac.page, ["폰에서 저장", "폰에서 나중에 고침"]);
  const final = await rows(user);
  assert.deepEqual(final.map((r) => r.title).sort(), ["폰에서 나중에 고침", "폰에서 저장"]);
  await mac.context.close();
  await phone.context.close();
});

test("오프라인에서 저장한 것은 연결되면 저절로 올라간다", async () => {
  const user = freshUser();
  const { context, page } = await device();
  await login(page, user);
  await phase(page, "idle");
  await context.setOffline(true);
  await add(page, { url: "https://example.com/offline-1", title: "연결 없이 저장 1" });
  await add(page, { url: "https://example.com/offline-2", title: "연결 없이 저장 2" });
  await phase(page, "offline");
  assert.match(await page.textContent("#syncText"), /대기 2/);
  assert.equal((await rows(user)).length, 0);

  // 새로 고쳐도 기기 안에 남아 있다
  await context.setOffline(false);
  server.state.rest = "down";
  await page.reload();
  await page.waitForSelector("#appView:not([hidden])");
  await waitTitles(page, ["연결 없이 저장 2", "연결 없이 저장 1"]);
  // 서버에 닿지 않는 것은 '오류'가 아니라 '오프라인'으로 보여야 한다
  await phase(page, "offline");
  assert.equal(await page.isHidden("#banner"), true);
  server.state.rest = "ok";
  await syncNow(page);
  await waitRows(user, (r) => r.length === 2, "연결된 뒤 서버에 올라감");
  await phase(page, "idle");
  await context.close();
});

test("표가 아직 없으면 안내하고, 준비가 끝나면 이어서 맞춘다", async () => {
  const user = freshUser();
  const bare = await createTestDatabase({ withSchema: false });
  await bare.addUser(user.id, user.email);
  const second = await startServer({ pool: bare.pool, users: [user] });
  const { context, page } = await device();
  try {
    await login(page, user, second.url);
    await phase(page, "setup");
    assert.match(await page.textContent("#banner"), /데이터베이스 준비가 필요합니다/);
    await add(page, { url: "https://example.com/before-setup", title: "준비 전에 저장" });
    await waitTitles(page, ["준비 전에 저장"]);

    await page.click("#settingsButton");
    await page.click("#diagnoseButton");
    await page.waitForFunction(() => document.querySelector("#diagnosisText").textContent.includes("브라우저"));
    assert.match(await page.textContent("#diagnosisText"), /서버의 표: 표가 아직 없음/);
    await page.click("#settingsDialog [data-close]");

    await bare.applySchema();
    await page.click("#banner button");
    await phase(page, "idle");
    assert.equal(await page.isHidden("#banner"), true);
    const stored = await bare.pool.query("select title from public.storage_items");
    assert.deepEqual(stored.rows, [{ title: "준비 전에 저장" }]);
  } finally {
    await context.close();
    await second.close();
    await bare.drop();
  }
});

test("로그인 정보가 오래됐다는 답을 받으면 새로 받아 이어서 맞춘다", async () => {
  const user = freshUser();
  const { context, page } = await device();
  await login(page, user);
  await phase(page, "idle");
  server.state.log.length = 0;
  server.state.rest = "unauthorized-once";
  await add(page, { url: "https://example.com/after-401", title: "401 뒤에 저장" });
  await waitRows(user, (r) => r.length === 1, "다시 로그인 정보를 받아 올림");
  assert.ok(server.state.log.some((line) => line.includes("grant_type=refresh_token")));
  await phase(page, "idle");
  assert.equal(await page.isHidden("#banner"), true);
  await context.close();
});

test("즐겨찾기 파일 가져오기, 찾기, 폴더와 태그, 여러 개 선택", async () => {
  const user = freshUser();
  const { context, page } = await device();
  await login(page, user);
  await add(page, { url: "https://react.dev/", title: "이미 있던 React" });

  const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE><H1>Bookmarks</H1>
<DL><p>
  <DT><H3 PERSONAL_TOOLBAR_FOLDER="true">즐겨찾기 모음</H3>
  <DL><p>
    <DT><A HREF="https://example.com/a" ADD_DATE="1700000100" TAGS="독서,메모">첫 글 &amp; &lt;b&gt;굵게&lt;/b&gt;</A>
    <DT><H3>개발</H3>
    <DL><p>
      <DT><A HREF="https://www.react.dev" ADD_DATE="1700000200">React (겹침)</A>
      <DT><A HREF="https://web.dev/grid" ADD_DATE="1700000300">CSS 그리드</A>
      <DT><A HREF="javascript:window.__xss=1" ADD_DATE="1700000400">북마클릿</A>
    </DL><p>
    <DT><A HREF="https://example.com/x" ADD_DATE="1700000500">&lt;img src=x onerror="window.__xss=1"&gt;</A>
  </DL><p>
</DL><p>`;
  await page.click("#settingsButton");
  await page.setInputFiles("#importFile", { name: "favorites.html", mimeType: "text/html", buffer: Buffer.from(html) });
  await page.waitForSelector("#importDialog[open]");
  // 찾은 것 5, 넣을 것 3, 이미 있는 주소 1, 웹 주소가 아닌 것 1, 새로 만들 폴더 2 (즐겨찾기 모음과 그 안의 개발)
  assert.deepEqual(await page.$$eval("#importSummary dd", (n) => n.map((x) => x.textContent)), ["5개", "3개", "1개", "1개", "2개"]);
  await page.fill("#importPrefix", "Edge");
  // '넣을 폴더'를 적으면 그 폴더까지 셋을 만든다
  assert.deepEqual(await page.$$eval("#importSummary dd", (n) => n.map((x) => x.textContent)), ["5개", "3개", "1개", "1개", "3개"]);
  await page.click("#importConfirm");
  await closed(page, "importDialog");
  await closed(page, "settingsDialog");
  assert.match(await page.textContent("#toasts"), /3개를 가져오고, 폴더 3개를 만들었습니다/);
  await waitTitles(page, ["이미 있던 React", '<img src=x onerror="window.__xss=1">', "CSS 그리드", "첫 글 & <b>굵게</b>"]);
  assert.equal(await page.evaluate(() => window.__xss), undefined, "파일 속 글자가 코드로 실행되지 않는다");
  assert.equal(await page.$$eval("#list img, #list b", (n) => n.length), 0);
  await waitRows(user, (r) => r.length === 4, "가져온 항목이 서버에");

  // 폴더 나무
  assert.deepEqual(await page.$$eval("#navFolders .nav-label", (n) => n.map((x) => x.textContent)), ["Edge"]);
  await page.click('#navFolders [data-toggle="Edge"]');
  await page.click('#navFolders [data-toggle="Edge/즐겨찾기 모음"]');
  assert.deepEqual(await page.$$eval("#navFolders .nav-label", (n) => n.map((x) => x.textContent)), ["Edge", "즐겨찾기 모음", "개발"]);
  await page.click('#navFolders [data-folder="Edge/즐겨찾기 모음/개발"]');
  await waitTitles(page, ["CSS 그리드"]);
  assert.equal(await page.textContent("#listTitle"), "Edge / 즐겨찾기 모음 / 개발");

  // 폴더 안에서 새로 추가하면 그 폴더가 미리 들어가 있다
  await page.click("#addButton");
  assert.equal(await page.inputValue("#editorFolder"), "Edge/즐겨찾기 모음/개발");
  await page.click("#editorDialog [data-close]");

  // 보고 있는 폴더에서 폴더 관리 창을 열면 그 폴더가 골라져 있다. 이름을 바꾸면 보고 있던 화면도 따라간다.
  await page.click("#folderManageHere");
  await page.waitForSelector("#foldersDialog[open]");
  assert.deepEqual(await managed(page), ["Edge", "Edge/즐겨찾기 모음", "Edge/즐겨찾기 모음/개발"]);
  assert.equal(await pickedFolder(page), "Edge/즐겨찾기 모음/개발");
  assert.equal(await page.textContent("#foldersPicked"), "고른 폴더: Edge / 즐겨찾기 모음 / 개발");
  await page.click('#foldersActions [data-act="rename"]');
  await page.waitForSelector("#askDialog[open]");
  assert.equal(await page.inputValue("#askInput"), "개발", "지금 이름이 미리 들어가 있다");
  await page.fill("#askInput", "웹");
  await page.click("#askOk");
  await closed(page, "askDialog");
  assert.match(await page.textContent("#foldersNotice"), /'개발' 폴더의 이름을 '웹'\(으\)로 바꿨습니다/);
  await page.waitForFunction(() => document.querySelector("#listTitle").textContent === "Edge / 즐겨찾기 모음 / 웹");
  await waitRows(user, (r) => r.some((x) => x.folder === "Edge/즐겨찾기 모음/웹"), "폴더 이름이 서버에");

  // 맨 위에 새 폴더를 만들고, 그 아래로 옮긴다
  await makeFolder(page, "개발");
  await folderAct(page, "Edge/즐겨찾기 모음/웹", "move");
  await page.waitForSelector("#askDialog[open]");
  assert.equal(await page.inputValue("#askSelect"), "Edge/즐겨찾기 모음", "지금 있는 자리가 미리 골라져 있다");
  assert.deepEqual(
    await page.$$eval("#askSelect option", (n) => n.map((x) => x.value)),
    ["", "개발", "Edge", "Edge/즐겨찾기 모음"],
    "자기 자신과 그 아래 폴더로는 옮길 수 없다",
  );
  await page.selectOption("#askSelect", { value: "개발" });
  await page.click("#askOk");
  await closed(page, "askDialog");
  await page.waitForFunction(() => document.querySelector("#listTitle").textContent === "개발 / 웹");
  assert.deepEqual(await managed(page), ["개발", "개발/웹", "Edge", "Edge/즐겨찾기 모음"]);
  await closeFolders(page);
  await waitTitles(page, ["CSS 그리드"]);
  await waitRows(user, (r) => r.some((x) => x.folder === "개발/웹"), "옮긴 폴더가 서버에");
  // 비게 된 폴더도 직접 지우기 전까지 남는다
  await waitFolders(
    user,
    (list) => JSON.stringify(livePaths(list)) === JSON.stringify(["Edge", "Edge/즐겨찾기 모음", "개발", "개발/웹"]),
    "폴더 목록이 서버에",
  );

  // 찾기
  await page.click(".brand");
  await page.fill("#searchInput", "그리드");
  await waitTitles(page, ["CSS 그리드"]);
  await page.fill("#searchInput", "굵게 example");
  await waitTitles(page, ["첫 글 & <b>굵게</b>"]);
  await page.fill("#searchInput", "없는낱말");
  await waitTitles(page, []);
  assert.match(await page.textContent("#emptyState"), /찾는 내용이 없습니다/);
  await page.fill("#searchInput", "");

  // 태그
  await page.click('#navTags [data-tag="독서"]');
  await waitTitles(page, ["첫 글 & <b>굵게</b>"]);
  assert.equal(await page.textContent("#listTitle"), "#독서");
  await page.click(".brand");

  // 여러 개 선택: 읽을거리에 넣기, 폴더 이동, 지우기
  await page.click("#selectButton");
  await page.click("#bulkAll");
  assert.equal(await page.textContent("#bulkCount"), "4개 선택");
  await page.click("#bulkReadOn");
  await waitRows(user, (r) => r.every((x) => x.is_reading), "모두 읽을거리로");
  await page.click('#navViews [data-view="reading"]');
  assert.equal((await titles(page)).length, 4);

  await page.click("#selectButton");
  await page.click("#list .item:nth-child(1)");
  await page.click("#list .item:nth-child(2)");
  assert.equal(await page.textContent("#bulkCount"), "2개 선택");
  // 옮길 폴더는 있는 폴더 가운데서 고른다. 그 자리에서 새 폴더를 만들어 옮길 수도 있다.
  await page.click("#bulkMove");
  await page.waitForSelector("#askDialog[open]");
  assert.deepEqual(await page.$$eval("#askSelect option", (n) => n.map((x) => x.textContent)), [
    "폴더 없음",
    "개발",
    "개발 / 웹",
    "Edge",
    "Edge / 즐겨찾기 모음",
    "＋ 새 폴더 만들기…",
  ]);
  await page.selectOption("#askSelect", { label: "＋ 새 폴더 만들기…" });
  await page.click("#askOk");
  await page.waitForSelector("#askInput:visible");
  await page.fill("#askInput", "나중에");
  await page.click("#askOk");
  await closed(page, "askDialog");
  await waitRows(user, (r) => r.filter((x) => x.folder === "나중에").length === 2, "두 개가 폴더로");
  assert.match(await page.textContent("#toasts"), /2개를 '나중에'\(으\)로 옮겼습니다/);

  // 있는 폴더를 골라 옮긴다
  await page.click("#selectButton");
  await page.click("#list .item:nth-child(1)");
  await page.click("#bulkMove");
  await page.waitForSelector("#askDialog[open]");
  await page.selectOption("#askSelect", { value: "개발/웹" });
  await page.click("#askOk");
  await closed(page, "askDialog");
  await waitRows(user, (r) => r.filter((x) => x.folder === "나중에").length === 1, "하나가 있는 폴더로");
  await page.waitForFunction(() => document.querySelector("#toasts").textContent.includes("1개를 '개발 / 웹'(으)로 옮겼습니다"));

  await page.click('#navViews [data-view="all"]');
  await page.click("#selectButton");
  await page.click("#bulkAll");
  await page.click("#bulkDelete");
  await waitTitles(page, []);
  await waitRows(user, (r) => r.every((x) => x.deleted), "모두 지움");
  await page.click(".toast button");
  await waitRows(user, (r) => r.every((x) => !x.deleted), "실행 취소로 모두 되살림");
  assert.equal((await titles(page)).length, 4);
  await context.close();
});

test("내보낸 파일에 내용이 들어 있고, 백업 파일은 빈 보관함에 다시 넣을 수 있다", async () => {
  const user = freshUser();
  const other = freshUser();
  const { context, page } = await device({ acceptDownloads: true });
  await login(page, user);
  await add(page, { url: "https://example.com/a", title: '따옴표 "와" <꺾쇠>', folder: "개발/웹", tags: "a, b", note: "메모", reading: true });
  await add(page, { url: "https://example.com/b", title: "둘째" });
  await waitRows(user, (r) => r.length === 2, "두 줄");

  // 빈 폴더를 하나 만들고, 그 폴더를 맨 위에 둔다
  await openFolders(page);
  await makeFolder(page, "빈 폴더");
  await waitManaged(page, ["개발", "개발/웹", "빈 폴더"]);
  await folderAct(page, "빈 폴더", "up");
  await waitManaged(page, ["빈 폴더", "개발", "개발/웹"]);
  await closeFolders(page);

  await page.click("#settingsButton");
  const [htmlFile] = await Promise.all([page.waitForEvent("download"), page.click("#exportHtmlButton")]);
  assert.match(htmlFile.suggestedFilename(), /^gaegol-storage-\d{4}-\d{2}-\d{2}\.html$/);
  const html = await readFile(await htmlFile.path(), "utf8");
  assert.match(html, /NETSCAPE-Bookmark-file-1/);
  assert.match(html, /<H3>개발<\/H3>/);
  assert.match(html, /HREF="https:\/\/example\.com\/a"[^>]*TAGS="a,b">따옴표 &quot;와&quot; &lt;꺾쇠&gt;<\/A>/);
  assert.ok(html.includes("<H3>빈 폴더</H3>"), "빈 폴더도 파일에 들어간다");
  assert.ok(html.indexOf("<H3>빈 폴더</H3>") < html.indexOf("<H3>개발</H3>"), "직접 정한 순서대로 적힌다");

  const [jsonFile] = await Promise.all([page.waitForEvent("download"), page.click("#exportJsonButton")]);
  const backupText = await readFile(await jsonFile.path(), "utf8");
  const backup = JSON.parse(backupText);
  assert.equal(backup.app, "gaegol-storage");
  assert.equal(backup.items.length, 2);
  assert.deepEqual(backup.folders, [
    { path: "개발", sortOrder: 1 },
    { path: "개발/웹", sortOrder: null },
    { path: "빈 폴더", sortOrder: 0 },
  ]);
  await context.close();

  // 다른 계정(빈 보관함)에 백업을 넣는다
  const second = await device();
  await login(second.page, other);
  await phase(second.page, "idle");
  await second.page.setInputFiles("#importFile", { name: "backup.json", mimeType: "application/json", buffer: Buffer.from(backupText) });
  await second.page.waitForSelector("#importDialog[open]");
  assert.equal(await second.page.isHidden("#importPrefixField"), true);
  assert.match(await second.page.textContent("#importSummary"), /되살릴 폴더\s*3개/);
  await second.page.click("#importConfirm");
  await closed(second.page, "importDialog");
  assert.match(await second.page.textContent("#toasts"), /2개를 가져오고, 폴더 3개를 되살렸습니다/);
  const restored = await waitRows(other, (r) => r.length === 2, "백업이 서버에");
  assert.deepEqual(restored.map((r) => [r.title, r.folder, r.tags, r.is_reading]), [
    ['따옴표 "와" <꺾쇠>', "개발/웹", ["a", "b"], true],
    ["둘째", "", [], false],
  ]);
  // 빈 폴더와 폴더 순서도 돌아온다
  const restoredFolders = await waitFolders(other, (list) => list.length === 3, "폴더 목록이 서버에");
  assert.deepEqual(restoredFolders.map((row) => [row.path, row.sort_order, row.deleted]), [
    ["개발", 1, false],
    ["개발/웹", null, false],
    ["빈 폴더", 0, false],
  ]);
  assert.deepEqual(await navFolders(second.page), ["빈 폴더", "개발"]);

  // 같은 백업을 다시 넣으면 넣을 것이 없다
  await second.page.setInputFiles("#importFile", { name: "backup.json", mimeType: "application/json", buffer: Buffer.from(backupText) });
  await second.page.waitForSelector("#importDialog[open]");
  assert.doesNotMatch(await second.page.textContent("#importSummary"), /되살릴 폴더/);
  assert.equal(await second.page.isDisabled("#importConfirm"), true);
  await second.page.click("#importDialog .dialog-foot [data-close]");
  await closed(second.page, "importDialog");

  // 폴더만 든 백업
  const onlyFolders = JSON.stringify({ app: "gaegol-storage", version: 1, items: [], folders: [{ path: "폴더만/하나", sortOrder: null }] });
  await second.page.setInputFiles("#importFile", { name: "folders.json", mimeType: "application/json", buffer: Buffer.from(onlyFolders) });
  await second.page.waitForSelector("#importDialog[open]");
  assert.match(await second.page.textContent("#importSummary"), /되살릴 폴더\s*1개/);
  await second.page.click("#importConfirm");
  await closed(second.page, "importDialog");
  await second.page.waitForFunction(() => document.querySelector("#toasts").textContent.includes("폴더 1개를 되살렸습니다"));
  await waitFolders(other, (list) => livePaths(list).join() === "개발,개발/웹,빈 폴더,폴더만,폴더만/하나", "폴더만 든 백업이 서버에");

  // 엉뚱한 파일
  await second.page.setInputFiles("#importFile", { name: "x.json", mimeType: "application/json", buffer: Buffer.from('{"app":"other"}') });
  await second.page.waitForSelector(".toast");
  assert.match(await second.page.textContent("#toasts"), /백업 파일이 아닙니다/);
  await second.context.close();
});

test("저장 단추: 보던 페이지의 주소와 제목이 채워진 작은 저장 창이 뜨고, 저장하면 서버에 올린 뒤 창이 닫힌다", async () => {
  const user = freshUser();
  const { context, page } = await device();
  await login(page, user);
  await phase(page, "idle");
  const code = saveButtonCode(server.url + "/");

  const other = await newPage(context);
  await other.goto(foreign.url + "/article?id=7&utm_source=news#part");
  await plantSaveButton(other, code);
  const popup = await pressSaveButton(context, other);
  await popup.waitForSelector("#editorDialog[open]");
  assert.deepEqual(await popup.evaluate(() => [innerWidth, innerHeight]), [540, 720], "작은 창으로 뜬다");
  assert.equal(new URL(popup.url()).search, "", "주소창의 꼬리표는 지운다");
  assert.equal(await popup.textContent("#editorTitle"), "즐겨찾기 추가");
  assert.equal(await popup.inputValue("#editorUrl"), foreign.url + "/article?id=7#part");
  assert.equal(await popup.inputValue("#editorItemTitle"), FOREIGN_TITLE);
  assert.equal(await popup.isVisible("#appView"), false, "목록은 보이지 않고 저장 창만 보인다");
  assert.equal(await popup.evaluate(() => document.activeElement.id), "editorSave", "바로 저장을 누를 수 있다");
  await popup.screenshot({ path: OUT + "save-window.png" });
  await popup.check("#editorReading");
  const gone = popup.waitForEvent("close");
  await popup.click("#editorSave");
  await gone;
  // 창이 닫힌 때에는 이미 서버에 올라가 있다 (기다리지 않고 바로 본다).
  assert.deepEqual(
    (await rows(user)).map((r) => [r.url, r.title, r.is_reading]),
    [[foreign.url + "/article?id=7#part", FOREIGN_TITLE, true]],
  );
  // 열어 두었던 보관함 창에도 나타난다.
  await waitTitles(page, [FOREIGN_TITLE]);
  assert.equal(other.url(), foreign.url + "/article?id=7&utm_source=news#part", "보던 페이지는 그대로다");

  // 같은 페이지에서 다시 누르면 이미 저장한 주소라고 알려 준다. 저장 단추에 눌림 자리가 있어 Enter 로 끝난다.
  const again = await pressSaveButton(context, other);
  await again.waitForSelector("#editorDialog[open]");
  assert.equal(await again.textContent("#editorTitle"), "즐겨찾기 고치기");
  assert.match(await again.textContent("#editorNotice"), /이미 저장한 주소/);
  assert.equal(await again.isChecked("#editorReading"), true);
  assert.equal(await again.isVisible("#editorDelete"), false, "저장 창에서는 지우지 않는다");
  const goneAgain = again.waitForEvent("close");
  await again.keyboard.press("Enter");
  await goneAgain;
  assert.equal((await rows(user)).length, 1);

  // 그만두면(Esc) 저장하지 않고 닫힌다.
  await other.goto(foreign.url + "/second");
  await plantSaveButton(other, code);
  const third = await pressSaveButton(context, other);
  await third.waitForSelector("#editorDialog[open]");
  const goneThird = third.waitForEvent("close");
  await third.keyboard.press("Escape");
  await goneThird;
  await page.waitForTimeout(300);
  assert.equal((await rows(user)).length, 1, "그만두면 저장하지 않는다");
  await context.close();
});

test("저장 단추: 새 창을 열지 못하면 같은 탭에서 저장 창을 열고, 끝나면 보던 페이지로 돌아간다 (로그인이 먼저 필요해도)", async () => {
  const user = freshUser();
  const { context, page } = await device();
  const code = saveButtonCode(server.url + "/");

  // 이 브라우저에서는 아직 로그인하지 않았다.
  await page.goto(foreign.url + "/first");
  await plantSaveButton(page, code, { blocked: true });
  await page.click("#saveButton");
  await page.waitForSelector("#loginView:not([hidden])");
  assert.equal(await page.isVisible("#loginNotice"), true, "왜 로그인 화면이 떴는지 알려 준다");
  // 비밀번호를 틀려도 저장하려던 주소는 남아 있다.
  await page.fill("#loginEmail", user.email);
  await page.fill("#loginPassword", "wrong-password");
  await page.click("#loginSubmit");
  await page.waitForSelector("#loginError:not([hidden])");
  assert.equal(await page.isVisible("#loginNotice"), true);
  await page.fill("#loginPassword", user.password);
  await page.click("#loginSubmit");
  await page.waitForSelector("#editorDialog[open]");
  assert.equal(await page.inputValue("#editorUrl"), foreign.url + "/first");
  assert.equal(await page.inputValue("#editorItemTitle"), FOREIGN_TITLE);
  await page.click("#editorSave");
  await page.waitForURL(foreign.url + "/first");
  assert.deepEqual((await rows(user)).map((r) => r.url), [foreign.url + "/first"], "돌아왔을 때는 이미 서버에 올라가 있다");

  // 그만두어도 보던 페이지로 돌아간다.
  await page.goto(foreign.url + "/second");
  await plantSaveButton(page, code, { blocked: true });
  await page.click("#saveButton");
  await page.waitForSelector("#editorDialog[open]");
  await page.click("#editorDialog footer [data-close]");
  await page.waitForURL(foreign.url + "/second");
  assert.equal((await rows(user)).length, 1);
  await context.close();
});

test("공유 목록·단축어로 들어온 주소는 저장 창에 미리 들어가 있고, 창이 닫히지 않는 곳에서는 끝났다는 알림이 남는다", async () => {
  const user = freshUser();
  const { context, page } = await device();
  await login(page, user);
  await phase(page, "idle");
  const mode = () => page.evaluate(() => document.documentElement.dataset.mode ?? null);

  // 주소와 제목이 따로 온 경우. 이 탭은 앞서 다른 화면을 본 탭이라 브라우저가 닫아 주지 않는다.
  await page.goto(server.url + "/index.html?url=" + encodeURIComponent("https://example.com/shared?utm_medium=social") + "&title=" + encodeURIComponent("공유한 글"));
  await page.waitForSelector("#editorDialog[open]");
  assert.equal(await page.inputValue("#editorUrl"), "https://example.com/shared");
  assert.equal(await page.inputValue("#editorItemTitle"), "공유한 글");
  assert.equal(new URL(page.url()).search, "", "주소창의 꼬리표는 지운다");
  assert.equal(await mode(), "save");
  await page.click("#editorSave");
  await quickNotice(page, "저장했습니다");
  assert.equal((await rows(user)).length, 1, "알림이 떴을 때는 이미 서버에 올라가 있다");
  await page.waitForTimeout(700);
  assert.equal(page.isClosed(), false);
  assert.equal(await page.isVisible("#quickView"), true, "닫히지 않는 창에는 알림이 남는다");
  assert.match(await page.textContent("#quickText"), /닫으셔도 됩니다/);
  assert.equal(await page.evaluate(() => document.activeElement.id), "quickTitle", "알림으로 자리를 옮긴다 (화면을 읽어 주는 도구가 읽도록)");
  await page.click("#quickOpen");
  await waitTitles(page, ["공유한 글"]);
  assert.equal(await mode(), null, "'보관함 열기'를 누르면 평소 화면이다");
  assert.equal(await page.isVisible("#quickView"), false);
  // 끝난 저장 요청은 잊는다: 화면을 새로 고쳐도 저장 창이 다시 뜨지 않는다.
  await page.reload();
  await waitTitles(page, ["공유한 글"]);
  await phase(page, "idle");
  assert.equal(await mode(), null);
  assert.equal(await page.isVisible("#editorDialog"), false, "새로 고쳐도 저장 창이 다시 뜨지 않는다");

  // 안드로이드처럼 주소가 글 속에 섞여 온 경우. 그만두면 저장하지 않는다.
  await page.goto(server.url + "/?text=" + encodeURIComponent("이 글 보세요 https://example.com/in-text 추천!"));
  await page.waitForSelector("#editorDialog[open]");
  assert.equal(await page.inputValue("#editorUrl"), "https://example.com/in-text");
  assert.equal(await page.inputValue("#editorItemTitle"), "이 글 보세요 추천!");
  await page.click("#editorDialog footer [data-close]");
  await quickNotice(page, "저장하지 않았습니다");
  await page.click("#quickOpen");
  await waitTitles(page, ["공유한 글"]);

  // 단축어가 주소를 다듬지 않고 그대로 붙여 연 경우: 주소 속의 & 와 # 뒤까지 모두 한 주소다.
  await page.goto(server.url + "/?url=https://example.com/watch?v=abc&list=xyz#t=30");
  await page.waitForSelector("#editorDialog[open]");
  assert.equal(await page.inputValue("#editorUrl"), "https://example.com/watch?v=abc&list=xyz#t=30");
  assert.equal(await page.inputValue("#editorItemTitle"), "", "단축어는 제목을 넘기지 않는다");
  await page.fill("#editorItemTitle", "단축어로 저장");
  await page.click("#editorSave");
  await quickNotice(page, "저장했습니다");
  assert.deepEqual((await rows(user)).map((r) => r.title).sort(), ["공유한 글", "단축어로 저장"]);

  // 이미 저장한 주소 (www 와 끝의 / 만 다르다): 고치는 창으로 뜨고, 바꾼 것이 없으면 그대로 둔다.
  await page.goto(server.url + "/?url=" + encodeURIComponent("http://www.example.com/shared/"));
  await page.waitForSelector("#editorDialog[open]");
  assert.equal(await page.textContent("#editorTitle"), "즐겨찾기 고치기");
  assert.match(await page.textContent("#editorNotice"), /이미 저장한 주소/);
  assert.equal(await page.inputValue("#editorItemTitle"), "공유한 글");
  await page.click("#editorSave");
  await quickNotice(page, "이미 저장되어 있습니다");

  // 이미 저장한 주소의 저장 창을 그냥 닫으면: '저장하지 않았다'가 아니라 '이미 저장되어 있다'고 알린다.
  await page.goto(server.url + "/?url=" + encodeURIComponent("https://example.com/shared"));
  await page.waitForSelector("#editorDialog[open]");
  await page.keyboard.press("Escape");
  await quickNotice(page, "이미 저장되어 있습니다");

  // 이미 저장한 주소를 읽을거리로 바꿔 저장하면 고친 것이 올라간다.
  await page.goto(server.url + "/?url=" + encodeURIComponent("https://example.com/shared"));
  await page.waitForSelector("#editorDialog[open]");
  await page.check("#editorReading");
  await page.click("#editorSave");
  await quickNotice(page, "저장했습니다");
  assert.deepEqual((await rows(user)).filter((r) => r.is_reading).map((r) => r.title), ["공유한 글"]);
  assert.equal((await rows(user)).length, 2, "겹쳐 저장하지 않는다");

  // 로그인하지 않고 떠나 이 탭에 남아 있던 오래된 저장 요청은 버린다: 한참 뒤에 앱을 열어도 옛 페이지의 저장 창이 뜨지 않는다.
  const leftBehind = (minutesAgo) =>
    page.evaluate(
      (ago) =>
        sessionStorage.setItem(
          "gaegol-storage:incoming",
          JSON.stringify({ url: "https://example.com/left-behind", title: "두고 간 글", back: false, at: Date.now() - ago * 60000 }),
        ),
      minutesAgo,
    );
  await leftBehind(11);
  await page.goto(server.url + "/");
  await page.waitForSelector("#appView:not([hidden])");
  await phase(page, "idle");
  assert.equal(await mode(), null);
  assert.equal(await page.isVisible("#editorDialog"), false, "오래된 저장 요청으로는 저장 창을 띄우지 않는다");
  assert.equal(await page.evaluate(() => sessionStorage.getItem("gaegol-storage:incoming")), null, "버린 요청은 지운다");
  // 방금 남긴 것이면 이어서 연다 (로그인하는 사이 화면을 새로 고친 경우).
  await leftBehind(1);
  await page.reload();
  await page.waitForSelector("#editorDialog[open]");
  assert.equal(await page.inputValue("#editorUrl"), "https://example.com/left-behind");
  await page.keyboard.press("Escape");
  await quickNotice(page, "저장하지 않았습니다");

  // 주소가 없는 글: 저장 창을 띄우지 않고 알린다.
  await page.goto(server.url + "/?text=" + encodeURIComponent("주소 없는 글"));
  await page.waitForSelector(".toast");
  assert.match(await page.textContent("#toasts"), /웹 주소를 찾지 못했습니다/);
  assert.equal(await page.isVisible("#editorDialog"), false);
  assert.equal(await page.isVisible("#appView"), true, "평소의 보관함 화면이다");
  assert.equal(await mode(), null);
  await context.close();

  // 로그인 전에 들어온 경우: 까닭을 알리고, 로그인한 뒤에 저장 창이 뜬다.
  const fresh = await device();
  await fresh.page.goto(server.url + "/");
  await fresh.page.waitForSelector("#loginView:not([hidden])");
  assert.equal(await fresh.page.isVisible("#loginNotice"), false, "평소의 로그인 화면에는 안내가 없다");
  await fresh.page.goto(server.url + "/?url=" + encodeURIComponent("https://example.com/before-login") + "&title=" + encodeURIComponent("로그인 전 공유"));
  await fresh.page.waitForSelector("#loginView:not([hidden])");
  assert.equal(await fresh.page.isVisible("#loginNotice"), true);
  await fresh.page.fill("#loginEmail", user.email);
  await fresh.page.fill("#loginPassword", user.password);
  await fresh.page.click("#loginSubmit");
  await fresh.page.waitForSelector("#editorDialog[open]");
  assert.equal(await fresh.page.inputValue("#editorUrl"), "https://example.com/before-login");
  assert.equal(await fresh.page.inputValue("#editorItemTitle"), "로그인 전 공유");

  // 저장 창을 채우던 중에 다른 창에서 로그아웃하면: 저장하려던 주소를 잊지 않고, 다시 로그인하면 저장 창이 이어진다.
  const main = await newPage(fresh.context);
  await main.goto(server.url + "/");
  await main.waitForSelector("#appView:not([hidden])");
  await logout(main);
  await fresh.page.waitForSelector("#loginView:not([hidden])");
  assert.equal(await fresh.page.isVisible("#loginNotice"), true);
  assert.equal(await fresh.page.evaluate(() => document.documentElement.dataset.mode ?? null), null);
  await fresh.page.fill("#loginEmail", user.email);
  await fresh.page.fill("#loginPassword", user.password);
  await fresh.page.click("#loginSubmit");
  await fresh.page.waitForSelector("#editorDialog[open]");
  assert.equal(await fresh.page.inputValue("#editorUrl"), "https://example.com/before-login");
  assert.equal(await fresh.page.evaluate(() => document.documentElement.dataset.mode), "save");
  await fresh.page.click("#editorSave");
  await quickNotice(fresh.page, "저장했습니다");

  // '저장'을 누른 뒤 서버의 목록을 받아 오기를 기다리는 사이에 로그인이 풀려도, 저장하려던 주소를 잊지 않는다.
  try {
    // (앞에서 저장 창이 다시 로그인했으므로, 같은 브라우저의 이 창도 로그인된 채로 열린다.)
    await main.goto(server.url + "/");
    await main.waitForSelector("#appView:not([hidden])");
    await phase(main, "idle");
    await main.click("#settingsButton");
    await main.click("#logoutButton");
    await main.waitForSelector("#askDialog[open]");
    server.state.delayMs = 1500; // 받아 오기가 느리다
    await fresh.page.goto(server.url + "/?url=" + encodeURIComponent("https://example.com/during-save") + "&title=" + encodeURIComponent("저장하던 글"));
    await fresh.page.waitForSelector("#editorDialog[open]");
    await fresh.page.click("#editorSave");
    assert.equal(await fresh.page.textContent("#editorSave"), "저장하는 중…");
    await main.click("#askOk");
    await fresh.page.waitForSelector("#loginView:not([hidden])");
    assert.equal(await fresh.page.isVisible("#loginNotice"), true, "다시 로그인하면 저장 창이 이어진다고 알린다");
    server.state.delayMs = 0;
    await fresh.page.fill("#loginEmail", user.email);
    await fresh.page.fill("#loginPassword", user.password);
    await fresh.page.click("#loginSubmit");
    await fresh.page.waitForSelector("#editorDialog[open]");
    assert.equal(await fresh.page.inputValue("#editorUrl"), "https://example.com/during-save");
    assert.equal(await fresh.page.inputValue("#editorItemTitle"), "저장하던 글");
    await fresh.page.click("#editorSave");
    await quickNotice(fresh.page, "저장했습니다");
    assert.equal((await rows(user)).filter((r) => r.url === "https://example.com/during-save").length, 1);
  } finally {
    server.state.delayMs = 0;
  }
  await fresh.context.close();
});

test("저장 창: 서버에 올리지 못하면 창을 닫지 않고 '이 기기에만 저장했다'고 알리며, 올라가면 알림을 고친다", async () => {
  const user = freshUser();
  const own = await startServer({ pool: db.pool, users: [user], config: { requestTimeoutMs: 1500, saveWaitMs: 1200 } });
  const { context, page } = await device();
  try {
    await login(page, user, own.url);
    await phase(page, "idle");
    const code = saveButtonCode(own.url + "/");
    const other = await newPage(context);
    await other.goto(foreign.url + "/unreachable");
    await plantSaveButton(other, code);

    // 서버와 연결이 끊겨 있다.
    own.state.rest = "down";
    const popup = await pressSaveButton(context, other);
    await popup.waitForSelector("#editorDialog[open]");
    await popup.click("#editorSave");
    await quickNotice(popup, "이 기기에만 저장했습니다");
    assert.match(await popup.textContent("#quickText"), /다른 기기에는 아직 보이지 않습니다/);
    await popup.waitForTimeout(700);
    assert.equal(popup.isClosed(), false, "올리지 못했으면 창을 닫지 않는다");
    assert.equal((await rows(user)).length, 0);

    // 연결이 돌아오면 저절로 올라가고 알림이 바뀐다.
    own.state.rest = "ok";
    await popup.evaluate(() => window.dispatchEvent(new Event("online")));
    await quickNotice(popup, "저장했습니다");
    assert.equal((await rows(user)).length, 1);
    await popup.click("#quickOpen");
    await waitTitles(popup, [FOREIGN_TITLE]);
    await popup.close();

    // 서버가 답을 하지 않는 경우: 정해진 시간만 기다린다. 기다리는 동안 창을 닫아도(Esc) 하던 일은 끝까지 한다.
    own.state.rest = "hang";
    await other.goto(foreign.url + "/no-answer");
    await plantSaveButton(other, code);
    const slow = await pressSaveButton(context, other);
    await slow.waitForSelector("#editorDialog[open]");
    const started = Date.now();
    await slow.click("#editorSave");
    assert.equal(await slow.textContent("#editorSave"), "저장하는 중…");
    assert.equal(await slow.evaluate(() => document.querySelector("#editorForm").inert), true, "저장하는 동안에는 칸을 고칠 수 없다");
    await slow.keyboard.press("Escape");
    await quickNotice(slow, "저장하는 중…");
    assert.equal(await slow.isVisible("#quickOpen"), false);
    await quickNotice(slow, "이 기기에만 저장했습니다");
    assert.ok(Date.now() - started < 8000, `기다리는 시간에 끝이 있다 (${Date.now() - started}ms)`);
    assert.equal(slow.isClosed(), false);
    assert.equal(await slow.isVisible("#quickOpen"), true);
    assert.equal((await rows(user)).length, 1, "아직 올라가지 않았다");

    // 보관함을 열면 올리지 못한 항목이 그대로 있고, 서버가 답하기 시작하면 올라간다.
    await slow.click("#quickOpen");
    await waitTitles(slow, [FOREIGN_TITLE, FOREIGN_TITLE]);
    own.state.rest = "ok";
    await syncNow(slow);
    await waitRows(user, (r) => r.length === 2, "답하기 시작한 뒤 올라감");
    await slow.close();

    // 사람이 손을 써야 올라가는 경우 (서버가 로그인 정보를 받아 주지 않는다): 저절로 올라간다고 하지 않고, 할 일을 볼 곳을 알려 준다.
    own.state.rest = "unauthorized";
    await other.goto(foreign.url + "/needs-login");
    await plantSaveButton(other, code);
    const blocked = await pressSaveButton(context, other);
    await blocked.waitForSelector("#editorDialog[open]");
    await blocked.click("#editorSave");
    await quickNotice(blocked, "이 기기에만 저장했습니다");
    assert.match(await blocked.textContent("#quickText"), /화면 위쪽에 해야 할 일/);
    assert.doesNotMatch(await blocked.textContent("#quickText"), /저절로/);
    await blocked.click("#quickOpen");
    await blocked.waitForSelector("#banner:not([hidden])");
    assert.match(await blocked.textContent("#banner"), /다시 로그인이 필요합니다/);
    own.state.rest = "ok";
    await syncNow(blocked);
    await waitRows(user, (r) => r.length === 3, "서버가 받아 주기 시작한 뒤 올라감");
    await blocked.close();

    // 이 기기에 적지 못한 경우 (브라우저의 보관소가 받아 주지 않는다): '저장'을 누르고 창을 닫았어도(Esc),
    // 조용히 창을 닫지 않고 저장하지 못했다고 알린다. (일부러 낸 오류가 기록되므로 이 창은 문제 모으기에 넣지 않는다.)
    own.state.delayMs = 600;
    await other.goto(foreign.url + "/cannot-write");
    await plantSaveButton(other, code);
    const [broken] = await Promise.all([context.waitForEvent("page"), other.click("#saveButton")]);
    await broken.waitForSelector("#editorDialog[open]");
    await broken.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        if (this.name === "items") throw new Error("시험: 이 기기에 적지 못함");
        return put.apply(this, args);
      };
    });
    await broken.click("#editorSave");
    await broken.keyboard.press("Escape");
    await quickNotice(broken, "저장하는 중…");
    await quickNotice(broken, "저장하지 못했습니다");
    assert.match(await broken.textContent("#quickText"), /다시 저장해 주세요/);
    await broken.waitForTimeout(700);
    assert.equal(broken.isClosed(), false, "저장하지 못했으면 창을 닫지 않는다");
    assert.equal(await broken.isVisible("#quickOpen"), true);
    own.state.delayMs = 0;
    await broken.close();
    assert.equal((await rows(user)).length, 3);

    // 서버가 그 항목만 받지 않는 경우 (서버의 규칙에 걸림): 저절로 올라간다고 하지 않고, 까닭을 볼 곳을 알려 준다.
    await db.pool.query(`
      create function public.test_refuse() returns trigger language plpgsql as $$
      begin
        if new.url like '%/refused-by-test%' then raise exception 'refused by test' using errcode = '23514'; end if;
        return new;
      end $$;
      create trigger test_refuse before insert or update on public.storage_items for each row execute function public.test_refuse();
    `);
    await other.goto(foreign.url + "/refused-by-test");
    await plantSaveButton(other, code);
    const refused = await pressSaveButton(context, other);
    await refused.waitForSelector("#editorDialog[open]");
    await refused.click("#editorSave");
    await quickNotice(refused, "이 기기에만 저장했습니다");
    assert.match(await refused.textContent("#quickText"), /서버가 이 항목을 받지 않았습니다/);
    await refused.waitForTimeout(700);
    assert.equal(refused.isClosed(), false);
    await refused.click("#quickOpen");
    await refused.waitForSelector("#list .item-problem");
    assert.match(await refused.textContent("#list .item-problem"), /refused by test/);
    assert.equal((await rows(user)).length, 3, "받지 않은 항목은 서버에 없다");
  } finally {
    await db.pool.query("drop trigger if exists test_refuse on public.storage_items; drop function if exists public.test_refuse();");
    await context.close();
    await own.close();
  }
});

test("저장 창: 다른 기기에서 이미 저장한 주소는 받아 온 뒤 알려 주어, 겹쳐 저장하지 않는다", async () => {
  const user = freshUser();
  const own = await startServer({ pool: db.pool, users: [user] });
  const first = await device();
  const second = await device();
  const page = second.page;
  const share = (path, title = "") => own.url + "/?url=" + encodeURIComponent("https://example.com/" + path) + (title ? "&title=" + encodeURIComponent(title) : "");
  const editorTitle = (text) => page.waitForFunction((want) => document.querySelector("#editorTitle").textContent === want, text);
  try {
    // 두 기기 모두 로그인해 두었다. 둘째 기기는 그 뒤로 앱을 열지 않아, 첫 기기에서 저장한 것을 아직 모른다.
    await login(page, user, own.url);
    await phase(page, "idle");
    await page.goto(foreign.url + "/elsewhere");
    await login(first.page, user, own.url);
    await phase(first.page, "idle");
    const saveOnFirst = async (path, count) => {
      own.state.delayMs = 0;
      await add(first.page, { url: "https://example.com/" + path, title: "첫 기기에서 저장한 " + path });
      await waitRows(user, (r) => r.length === count, "첫 기기에서 올라감");
      // 둘째 기기는 연결이 느려, 서버에서 받아 오는 데 시간이 걸린다.
      own.state.delayMs = 600;
    };

    // 1) 저장 창을 그대로 두면: 받아 온 뒤 '이미 저장한 주소'를 고치는 창으로 바뀐다.
    await saveOnFirst("one", 1);
    await page.goto(share("one", "둘째 기기에서 본 제목"));
    await page.waitForSelector("#editorDialog[open]");
    assert.equal(await page.textContent("#editorTitle"), "즐겨찾기 추가", "받아 오기 전에는 새 주소로 보인다");
    await editorTitle("즐겨찾기 고치기");
    assert.match(await page.textContent("#editorNotice"), /이미 저장한 주소/);
    assert.equal(await page.inputValue("#editorItemTitle"), "첫 기기에서 저장한 one", "저장해 둔 제목을 보여 준다");
    await page.click("#editorSave");
    await quickNotice(page, "이미 저장되어 있습니다");

    // 2) 받아 오기 전에 곧바로 '저장'을 누르면: 받아 올 때까지 기다렸다가 알려 준다.
    await saveOnFirst("two", 2);
    await page.goto(share("two"));
    await page.waitForSelector("#editorDialog[open]");
    await page.click("#editorSave");
    assert.equal(await page.textContent("#editorSave"), "저장하는 중…");
    await page.waitForSelector("#editorUrlError:not([hidden])");
    assert.match(await page.textContent("#editorUrlError"), /이미 저장한 주소입니다/);
    assert.equal(await page.textContent("#editorSave"), "저장", "다시 손볼 수 있게 풀어 준다");
    await page.click("#editorUrlError button");
    await editorTitle("즐겨찾기 고치기");
    assert.equal(await page.inputValue("#editorItemTitle"), "첫 기기에서 저장한 two");
    await page.click("#editorSave");
    await quickNotice(page, "이미 저장되어 있습니다");

    // 3) 받아 오기 전에 무언가 적었다면 창을 바꾸지 않고, '저장'을 누를 때 알려 준다.
    await saveOnFirst("three", 3);
    await page.goto(share("three"));
    await page.waitForSelector("#editorDialog[open]");
    await page.fill("#editorNote", "적던 메모");
    await first.page.waitForTimeout(2500);
    assert.equal(await page.textContent("#editorTitle"), "즐겨찾기 추가", "적던 내용을 지우지 않는다");
    assert.equal(await page.inputValue("#editorNote"), "적던 메모");
    await page.click("#editorSave");
    await page.waitForSelector("#editorUrlError:not([hidden])");
    assert.match(await page.textContent("#editorUrlError"), /이미 저장한 주소입니다/);

    // 4) '저장'을 누르고 곧바로 창을 닫아도(Esc): 받아 온 뒤 이미 저장되어 있다고 알린다 (저장하지 않았다고 하지 않는다).
    await saveOnFirst("four", 4);
    await page.goto(share("four"));
    await page.waitForSelector("#editorDialog[open]");
    await page.click("#editorSave");
    await page.keyboard.press("Escape");
    await quickNotice(page, "저장하는 중…");
    await quickNotice(page, "이미 저장되어 있습니다");

    assert.deepEqual(
      (await rows(user)).map((r) => r.url).sort(),
      ["https://example.com/four", "https://example.com/one", "https://example.com/three", "https://example.com/two"],
      "겹쳐 저장한 줄이 없다",
    );
  } finally {
    await first.context.close();
    await second.context.close();
    await own.close();
  }
});

test("저장 창: 이 기기의 사본이 오래됐어도, 다른 기기에서 고치거나 지운 것을 받아 온 뒤에 반영한다", async () => {
  const user = freshUser();
  const own = await startServer({ pool: db.pool, users: [user] });
  // 받아 오기를 거의 기다려 주지 않는 설정 (받아 오기가 기다리는 시간보다 느린 연결을 흉내 낸다)
  const hasty = await startServer({ pool: db.pool, users: [user], config: { pullWaitMs: 100 } });
  const second = await device();
  const third = await device();
  const page = second.page;
  const url = (path) => "https://example.com/" + path;
  const share = (path, title = "", base = own.url) => base + "/?url=" + encodeURIComponent(url(path)) + (title ? "&title=" + encodeURIComponent(title) : "");
  const editorTitle = (target, text) => target.waitForFunction((want) => document.querySelector("#editorTitle").textContent === want, text);
  const COLUMNS = "title, folder, tags, note, is_reading, deleted_at is not null as deleted, url";
  const row = async (path) => (await rows(user, COLUMNS)).filter((r) => r.url === url(path));
  /** 다른 기기가 서버의 항목을 고쳤다 (set: SQL 의 고칠 내용) */
  const elsewhere = (path, set, values = []) =>
    asUser(db.pool, user.id, (c) => c.query(`update public.storage_items set ${set} where url = $1`, [url(path), ...values]));
  const editElsewhere = (path, set, values) => elsewhere(path, set + ", edited_at = clock_timestamp()", values);
  const trashElsewhere = (path) => elsewhere(path, "deleted_at = clock_timestamp(), edited_at = clock_timestamp()");
  /** 다른 기기가 그 항목을 지운 뒤 휴지통까지 비웠다 (줄은 남고 내용만 비워진다: js/core/model.js 의 PURGED_AT) */
  const purgeElsewhere = (path) =>
    elsewhere(
      path,
      `url = 'https://deleted.invalid/', title = '', note = '', folder = '', tags = '{}', is_reading = false, reading_at = null,
       deleted_at = '1970-01-01T00:00:00Z', edited_at = clock_timestamp()`,
    );
  /** 이 기기가 앱을 떠난다: 이때부터 서버의 변경을 모른다 (저장 단추만 쓰는 브라우저가 늘 이렇다) */
  const away = (target) => target.goto(foreign.url + "/elsewhere");
  try {
    await login(page, user, own.url);
    for (const [path, title] of [
      ["stale", "처음 제목"],
      ["gone", "지울 글"],
      ["back-again", "되살릴 글"],
      ["gone-late", "늦게 알게 될 글"],
      ["gone-ahead", "시계가 앞선 기기가 지울 글"],
      ["purged-late", "다른 기기가 완전히 지울 글"],
      ["untitled", ""], // 단축어로 저장해 제목이 없는 항목
    ]) {
      await add(page, { url: url(path), title });
    }
    await waitRows(user, (r) => r.length === 7, "서버에 올라감");
    await phase(page, "idle");
    await login(third.page, user, hasty.url);
    await third.page.waitForFunction(() => document.querySelector("#listCount").textContent === "7개");
    await phase(third.page, "idle");
    await away(page);
    await away(third.page);

    // 1) 다른 기기에서 폴더에 넣고 메모를 적었다. 저장 단추를 누르면 오래된 내용으로 창이 뜨지만,
    //    받아 온 뒤에는 고친 내용으로 바뀐다 (커서를 둔 칸에서 내쫓지 않는다).
    await editElsewhere("stale", "folder = $2, note = $3", ["개발", "다른 기기에서 적은 메모"]);
    own.state.delayMs = 600;
    await page.goto(share("stale"));
    await page.waitForSelector("#editorDialog[open]");
    assert.equal(await page.textContent("#editorTitle"), "즐겨찾기 고치기");
    assert.equal(await page.inputValue("#editorNote"), "", "받아 오기 전에는 이 기기의 오래된 내용이다");
    await page.focus("#editorTags");
    await page.waitForFunction(() => document.querySelector("#editorNote").value === "다른 기기에서 적은 메모");
    assert.equal(await page.inputValue("#editorFolder"), "개발");
    assert.equal(await page.evaluate(() => document.activeElement.id), "editorTags", "커서를 둔 칸에서 내쫓지 않는다");
    await page.keyboard.press("Escape");
    await quickNotice(page, "이미 저장되어 있습니다");

    // 제목 없이 저장해 둔 항목에는 지금 보는 페이지의 제목을 채워 준다. 그것은 사람이 적은 것이 아니므로,
    // 받아 온 뒤에 다른 기기에서 고친 내용으로 바꿔 보여 주는 일을 막지 않는다 (채운 제목은 그대로 둔다).
    await away(page);
    await editElsewhere("untitled", "folder = $2", ["개발"]);
    await page.goto(share("untitled", "지금 본 제목"));
    await page.waitForSelector("#editorDialog[open]");
    assert.equal(await page.inputValue("#editorItemTitle"), "지금 본 제목");
    assert.equal(await page.inputValue("#editorFolder"), "", "받아 오기 전이다");
    await page.waitForFunction(() => document.querySelector("#editorFolder").value === "개발");
    assert.equal(await page.inputValue("#editorItemTitle"), "지금 본 제목");
    await page.click("#editorSave");
    await quickNotice(page, "저장했습니다");
    assert.deepEqual(
      (await row("untitled")).map((r) => [r.title, r.folder]),
      [["지금 본 제목", "개발"]],
    );

    // 2) 받아 오기 전에 곧바로 한 칸만 바꿔 '저장'을 눌러도: 다른 기기에서 고친 나머지 칸을 옛 내용으로 덮지 않는다.
    await away(page);
    await editElsewhere("stale", "note = $2, tags = $3", ["두 번째 메모", ["가", "나"]]);
    await page.goto(share("stale"));
    await page.waitForSelector("#editorDialog[open]");
    assert.equal(await page.inputValue("#editorNote"), "다른 기기에서 적은 메모", "아직 받아 오기 전이다");
    await page.check("#editorReading");
    await page.click("#editorSave");
    await quickNotice(page, "저장했습니다");
    assert.deepEqual(await row("stale"), [
      { title: "처음 제목", folder: "개발", tags: ["가", "나"], note: "두 번째 메모", is_reading: true, deleted: false, url: url("stale") },
    ]);

    // 3) 다른 기기에서 지운 주소: 받아 온 뒤에는 새로 저장하는 창으로 바뀐다. 그냥 닫으면 '저장하지 않았다'가 맞다.
    await away(page);
    await trashElsewhere("gone");
    await page.goto(share("gone", "지금 본 제목"));
    await page.waitForSelector("#editorDialog[open]");
    assert.equal(await page.textContent("#editorTitle"), "즐겨찾기 고치기", "받아 오기 전에는 저장되어 있는 줄 안다");
    await editorTitle(page, "즐겨찾기 추가");
    assert.equal(await page.inputValue("#editorItemTitle"), "지금 본 제목");
    assert.equal(await page.isVisible("#editorNotice"), false);
    await page.keyboard.press("Escape");
    await quickNotice(page, "저장하지 않았습니다");

    // 4) 지운 줄 모르고 곧바로 '저장'을 누르면: 받아 온 뒤 되살려 저장한다 (휴지통에 둔 채 '이미 저장되어 있다'고 하지 않는다).
    await away(page);
    await trashElsewhere("back-again");
    await page.goto(share("back-again"));
    await page.waitForSelector("#editorDialog[open]");
    assert.equal(await page.textContent("#editorTitle"), "즐겨찾기 고치기");
    await page.click("#editorSave");
    await quickNotice(page, "저장했습니다");
    assert.deepEqual((await row("back-again")).map((r) => r.deleted), [false], "되살아났고, 겹쳐 저장하지 않았다");

    // 5) 받아 오기가 기다려 주는 시간보다 늦어도: 올리고 보니 지워진 항목이면 되살린 뒤에 '저장했다'고 한다.
    await trashElsewhere("gone-late");
    hasty.state.delayMs = 600;
    await third.page.goto(share("gone-late", "", hasty.url));
    await third.page.waitForSelector("#editorDialog[open]");
    assert.equal(await third.page.textContent("#editorTitle"), "즐겨찾기 고치기");
    await third.page.click("#editorSave");
    await quickNotice(third.page, "저장했습니다");
    assert.deepEqual((await row("gone-late")).map((r) => r.deleted), [false]);

    // 6) 지운 기기의 시계가 앞서 있었어도(지운 시각이 지금보다 나중으로 적혀 있어도) 되살리기가 이긴다:
    //    받아 온 삭제보다 늦은 시각으로 적어 올리기 때문이다.
    await away(third.page);
    await elsewhere("gone-ahead", "deleted_at = clock_timestamp(), edited_at = clock_timestamp() + interval '3 minutes'");
    await third.page.goto(share("gone-ahead", "", hasty.url));
    await third.page.waitForSelector("#editorDialog[open]");
    assert.equal(await third.page.textContent("#editorTitle"), "즐겨찾기 고치기");
    await third.page.click("#editorSave");
    await quickNotice(third.page, "저장했습니다");
    assert.deepEqual((await row("gone-ahead")).map((r) => r.deleted), [false]);

    // 6-1) 다른 기기에서 지우고 휴지통까지 비운 것이면 그 줄에는 내용이 남아 있지 않다.
    //      지운 표시만 걷지 않고, 저장 창에 적혀 있던 내용 전부로 되살린다 (주소도 제목도 없는 빈 항목이 생기지 않는다).
    await away(third.page);
    await purgeElsewhere("purged-late");
    await third.page.goto(share("purged-late", "", hasty.url));
    await third.page.waitForSelector("#editorDialog[open]");
    assert.equal(await third.page.textContent("#editorTitle"), "즐겨찾기 고치기", "받아 오기 전에는 저장되어 있는 줄 안다");
    assert.equal(await third.page.inputValue("#editorItemTitle"), "다른 기기가 완전히 지울 글");
    await third.page.click("#editorSave");
    await quickNotice(third.page, "저장했습니다");
    assert.deepEqual(
      (await row("purged-late")).map((r) => [r.title, r.deleted]),
      [["다른 기기가 완전히 지울 글", false]],
    );
    assert.equal((await rows(user, COLUMNS)).filter((r) => r.url === "https://deleted.invalid/").length, 0, "비워진 채 되살아난 줄이 없다");
    assert.equal((await rows(user, COLUMNS)).length, 7, "새 줄을 만들지 않고 그 줄에 다시 적었다");

    // 7) 올리지 못하고 있는 사이에 다른 기기에서 지운 것이 이기면: 연결이 돌아와도 '저장했다'고 고쳐 알리지 않는다.
    own.state.delayMs = 0;
    own.state.rest = "down";
    await page.goto(share("stale"));
    await page.waitForSelector("#editorDialog[open]");
    await page.fill("#editorNote", "연결이 끊긴 채 고친 메모");
    await page.click("#editorSave");
    await quickNotice(page, "이 기기에만 저장했습니다");
    await elsewhere("stale", "deleted_at = clock_timestamp(), edited_at = clock_timestamp() + interval '1 minute'");
    own.state.rest = "ok";
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await quickNotice(page, "저장하지 못했습니다");
    assert.match(await page.textContent("#quickText"), /휴지통/);
    assert.deepEqual((await row("stale")).map((r) => r.deleted), [true]);
  } finally {
    await second.context.close();
    await third.context.close();
    await own.close();
    await hasty.close();
  }
});

test("저장 창: 같은 브라우저의 다른 창이 서버와 맞추는 중이어도, 받아 온 뒤에 저장해 겹쳐 저장하지 않는다", async () => {
  const user = freshUser();
  const first = await device();
  const second = await device();
  const main = second.page;
  try {
    await login(main, user);
    await phase(main, "idle");
    await login(first.page, user);
    await phase(first.page, "idle");
    await add(first.page, { url: "https://example.com/while-busy", title: "첫 기기에서 저장" });
    await waitRows(user, (r) => r.length === 1, "첫 기기에서 올라감");

    // 보관함을 열어 둔 창이 맞추는 중이다 (맞추는 동안 쥐고 있는 차례를 시험이 대신 쥔다).
    await main.evaluate(
      (name) =>
        new Promise((held) => {
          navigator.locks.request(name, () => {
            held();
            return new Promise((release) => {
              window.releaseSync = release;
            });
          });
        }),
      "gaegol-storage-sync:" + user.id,
    );

    // 그 사이 저장 창이 떴고, 곧바로 '저장'을 눌렀다.
    const popup = await newPage(second.context);
    await popup.goto(server.url + "/?url=" + encodeURIComponent("https://example.com/while-busy"));
    await popup.waitForSelector("#editorDialog[open]");
    assert.equal(await popup.textContent("#editorTitle"), "즐겨찾기 추가", "아직 받아 오지 못해 새 주소로 보인다");
    await popup.click("#editorSave");
    await popup.waitForTimeout(900);
    assert.equal(await popup.textContent("#editorSave"), "저장하는 중…", "차례를 기다린다");
    await main.evaluate(() => window.releaseSync());
    await popup.waitForSelector("#editorUrlError:not([hidden])");
    assert.match(await popup.textContent("#editorUrlError"), /이미 저장한 주소입니다/);
    assert.equal((await rows(user)).length, 1, "겹쳐 저장하지 않는다");
  } finally {
    await first.context.close();
    await second.context.close();
  }
});

test("'저장 단추 달기' 안내: 쓰는 기기의 방법이 펼쳐져 있고, 단추의 코드와 단축어에 넣을 주소를 그대로 가져갈 수 있다", async () => {
  const user = freshUser();
  const code = saveButtonCode(server.url + "/");
  const openGuide = async (page) => {
    await page.click("#settingsButton");
    await page.click("#saveGuideButton");
    await page.waitForSelector("#saveGuideDialog[open]");
  };
  const openParts = (page) => page.$$eval("#saveGuideDialog details", (nodes) => nodes.filter((n) => n.open).map((n) => n.id));
  const fits = (page) => page.$eval("#saveGuideDialog", (dialog) => dialog.scrollWidth <= dialog.clientWidth && document.documentElement.scrollWidth <= document.documentElement.clientWidth);

  const { context, page } = await device({ permissions: ["clipboard-read", "clipboard-write"] });
  await login(page, user);
  await openGuide(page);
  assert.deepEqual(await openParts(page), ["saveGuideDesktop"], "컴퓨터에서는 컴퓨터의 방법이 펼쳐져 있다");
  assert.equal(await page.getAttribute("#saveLink", "href"), code);
  assert.equal(await page.textContent("#saveCode"), code);
  assert.equal(await page.textContent("#shortcutAddress"), server.url + "/?url=");
  await page.screenshot({ path: OUT + "guide-desktop.png" });

  // 초록 단추를 끌면 브라우저가 단추의 코드를 주소로 들고 간다 (즐겨찾기 막대는 그것을 저장한다).
  await page.evaluate(() => {
    window.draggedAddress = null;
    document.addEventListener("dragstart", (event) => (window.draggedAddress = event.dataTransfer.getData("text/uri-list")), { once: true });
  });
  const box = await page.locator("#saveLink").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 40, box.y - 80, { steps: 6 });
  await page.mouse.up();
  // 브라우저는 주소 속의 따옴표 같은 글자를 %22 처럼 바꿔 적어 두었다가, 누를 때 되돌려 실행한다.
  assert.equal(decodeURIComponent(await page.evaluate(() => window.draggedAddress)), code);

  // 이 화면에서 누르면 아무 데도 가지 않고, 끌어다 놓으라고 알려 준다.
  assert.equal(await page.isVisible("#saveLinkHint"), false);
  await page.click("#saveLink");
  assert.equal(await page.isVisible("#saveLinkHint"), true);
  assert.equal(page.url(), server.url + "/");
  assert.equal(context.pages().length, 1, "새 창도 뜨지 않는다");

  // 복사 단추
  const copyCode = '#saveGuideDesktop [data-copy="saveCode"]';
  await page.click(copyCode);
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), code);
  assert.equal(await page.textContent(copyCode), "복사했습니다");
  await page.click("#saveGuideIos summary");
  await page.click('[data-copy="shortcutAddress"]');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), server.url + "/?url=");
  await page.waitForFunction((selector) => document.querySelector(selector).textContent === "코드 복사", copyCode);
  await page.click("#saveGuideDialog [data-close]");
  await closed(page, "saveGuideDialog");
  assert.equal(await page.isVisible("#settingsDialog"), true, "안내를 닫으면 설정 창으로 돌아온다");
  await context.close();

  // 아이패드에서는 아이패드의 방법이, 갤럭시에서는 갤럭시의 방법이 펼쳐져 있다.
  const pad = await device({
    viewport: { width: 820, height: 1180 },
    isMobile: true,
    hasTouch: true,
    userAgent: "Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  });
  await login(pad.page, user);
  await openGuide(pad.page);
  assert.deepEqual(await openParts(pad.page), ["saveGuideIos"]);
  assert.equal(await fits(pad.page), true, "태블릿에서 옆으로 넘치지 않는다");
  await pad.page.screenshot({ path: OUT + "guide-ipad.png" });
  await pad.context.close();

  const galaxy = await device({
    viewport: { width: 360, height: 780 },
    isMobile: true,
    hasTouch: true,
    userAgent: "Mozilla/5.0 (Linux; Android 14; SAMSUNG SM-S921N) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36",
  });
  await login(galaxy.page, user);
  await openGuide(galaxy.page);
  assert.deepEqual(await openParts(galaxy.page), ["saveGuideAndroid"]);
  assert.equal(await fits(galaxy.page), true, "좁은 휴대폰에서 옆으로 넘치지 않는다");
  await galaxy.page.screenshot({ path: OUT + "guide-galaxy.png" });
  // 다른 기기의 방법도 펼쳐 볼 수 있고, 펼쳐도 옆으로 넘치지 않는다.
  await galaxy.page.click("#saveGuideIos summary");
  await galaxy.page.click("#saveGuideDesktop summary");
  assert.equal(await fits(galaxy.page), true, "모두 펼쳐도 옆으로 넘치지 않는다");
  await galaxy.context.close();
});

// ------------------------------------------------------------ 지식창고 연결 (설정 창)

const WIKI_NONE = "열쇠가 없습니다. 지식창고가 읽을거리를 가져가지 못합니다.";
const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");

/** 지식창고가 하듯, 로그인 없이 열쇠만으로 읽을거리 목록을 청한다 */
async function readQueue(base, anonKey, key) {
  const response = await fetch(base + "/rest/v1/rpc/storage_reading_queue", {
    method: "POST",
    headers: { apikey: anonKey, authorization: "Bearer " + anonKey, "content-type": "application/json" },
    body: JSON.stringify({ wiki_key: key }),
  });
  return { status: response.status, body: await response.json() };
}

const wikiLine = (page) => page.textContent("#wikiLine");
const waitWikiLine = (page, pattern) =>
  page.waitForFunction((source) => new RegExp(source).test(document.querySelector("#wikiLine").textContent), pattern.source, { timeout: 15000 });

async function openWikiSettings(page) {
  await page.click("#settingsButton");
  await page.waitForSelector("#settingsDialog[open]");
  await page.waitForFunction(() => document.querySelector("#wikiLine").textContent !== "확인하는 중…");
}

async function closeSettings(page) {
  await page.click("#settingsDialog [data-close]");
  await closed(page, "settingsDialog");
}

test("지식창고 연결: 열쇠는 만든 직후에만 보이고, 그 열쇠로는 읽을거리만 읽힌다. 바꾸면 옛 열쇠가 막히고, 지우면 아무 열쇠도 통하지 않는다", async () => {
  const user = freshUser();
  const other = freshUser();
  const keyRows = async (who) => (await db.pool.query("select key_hash, last_used_at from public.storage_wiki_keys where user_id = $1", [who.id])).rows;
  const { context, page } = await device({ permissions: ["clipboard-read", "clipboard-write"] });
  await login(page, user);
  await add(page, { url: "https://example.com/wiki-read", title: "읽을 글", reading: true, note: "나중에 정리", tags: "ai, 메모" });
  await add(page, { url: "https://example.com/wiki-plain", title: "그냥 즐겨찾기" });
  await waitRows(user, (r) => r.length === 2, "두 항목이 서버에 올라감");

  // 처음에는 열쇠가 없다
  await openWikiSettings(page);
  assert.equal(await wikiLine(page), WIKI_NONE);
  assert.equal(await page.textContent("#wikiCreateButton"), "열쇠 만들기");
  assert.equal(await page.isEnabled("#wikiCreateButton"), true);
  assert.equal(await page.isVisible("#wikiClearButton"), false);
  assert.equal(await page.isVisible("#wikiRetryButton"), false);
  assert.equal(await page.isVisible("#wikiFresh"), false);
  assert.deepEqual(await keyRows(user), []);

  // 만들면 열쇠가 보이고, 서버에는 지문만 있다
  await page.click("#wikiCreateButton");
  await page.waitForSelector("#wikiFresh:not([hidden])");
  const first = await page.textContent("#wikiKeyText");
  assert.match(first, /^gwk_[A-Za-z0-9_-]{43}$/);
  assert.match(await wikiLine(page), /^열쇠 있음 · 만든 때 \d{4}-\d{2}-\d{2} 오[전후] \d{1,2}:\d{2} · 아직 읽어 간 적 없음$/);
  assert.equal(await page.textContent("#wikiCreateButton"), "새 열쇠로 바꾸기");
  assert.equal(await page.isVisible("#wikiClearButton"), true);
  assert.equal(await page.isVisible("#wikiStepNew"), true);
  assert.equal(await page.isVisible("#wikiStepReplace"), false);
  assert.equal(await page.getAttribute("#wikiSecretLink", "href"), `https://github.com/${WIKI_REPO}/settings/secrets/actions/new`);
  assert.deepEqual(await keyRows(user), [{ key_hash: sha256Hex(first), last_used_at: null }], "서버에는 열쇠가 아니라 지문이 있다");
  assert.equal(
    (await db.pool.query("select count(*)::int as n from public.storage_wiki_keys where key_hash = $1 or key_hash like $2", [first, "%" + first.slice(4, 20) + "%"])).rows[0].n,
    0,
    "열쇠 자체는 서버에 없다",
  );
  await page.screenshot({ path: OUT + "wiki-key-fresh.png" });

  // 복사 단추
  await page.click('#wikiFresh [data-copy="wikiKeyText"]');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), first);
  assert.equal(await page.textContent('#wikiFresh [data-copy="wikiKeyText"]'), "복사했습니다");

  // 그 열쇠로 읽을거리만 읽힌다 (로그인 없이)
  const got = await readQueue(server.url, server.anonKey, first);
  assert.equal(got.status, 200);
  assert.deepEqual(got.body.map((row) => [row.url, row.title, row.note, row.tags]), [["https://example.com/wiki-read", "읽을 글", "나중에 정리", ["ai", "메모"]]]);
  assert.deepEqual((await readQueue(server.url, server.anonKey, first.slice(0, -1) + (first.endsWith("A") ? "B" : "A"))).status, 403, "한 글자만 달라도 막힌다");

  // 설정 창을 닫으면 열쇠는 화면과 기억에서 사라진다. 다시 열어도 볼 수 없다.
  await closeSettings(page);
  // 창이 닫혔다는 알림(close)은 닫힌 바로 다음 순간에 온다. 앱은 그때 열쇠를 지우므로 그 순간까지만 기다린다.
  await page
    .waitForFunction((key) => !document.documentElement.innerHTML.includes(key), first, { timeout: 3000 })
    .catch(() => assert.fail("닫은 뒤에는 화면 어디에도 열쇠가 없다"));
  await openWikiSettings(page);
  assert.equal(await page.isVisible("#wikiFresh"), false);
  assert.equal(await page.textContent("#wikiKeyText"), "");
  assert.match(await wikiLine(page), /^열쇠 있음 · 만든 때 .+ · 지식창고가 마지막으로 읽어 간 때 \d{4}-\d{2}-\d{2} 오[전후] \d{1,2}:\d{2}$/, "읽어 간 때가 보인다");

  // 다른 계정의 열쇠는 그 계정의 읽을거리만 읽는다
  const second = await device();
  await login(second.page, other);
  await add(second.page, { url: "https://example.com/other-read", title: "남의 읽을 글", reading: true });
  await waitRows(other, (r) => r.length === 1, "다른 계정의 항목이 올라감");
  await openWikiSettings(second.page);
  assert.equal(await wikiLine(second.page), WIKI_NONE, "남의 열쇠는 보이지 않는다");
  await second.page.click("#wikiCreateButton");
  await second.page.waitForSelector("#wikiFresh:not([hidden])");
  const otherKey = await second.page.textContent("#wikiKeyText");
  assert.notEqual(otherKey, first);
  assert.deepEqual((await readQueue(server.url, server.anonKey, otherKey)).body.map((row) => row.title), ["남의 읽을 글"]);
  assert.deepEqual((await readQueue(server.url, server.anonKey, first)).body.map((row) => row.title), ["읽을 글"]);
  await second.context.close();

  // 바꾸기: 먼저 묻고, 취소하면 그대로다
  await page.click("#wikiCreateButton");
  await page.waitForSelector("#askDialog[open]");
  assert.equal(await page.textContent("#askTitle"), "새 열쇠로 바꾸기");
  assert.match(await page.textContent("#askMessage"), /지금 열쇠는 바로 쓸 수 없게 됩니다/);
  await page.click("#askCancel");
  await closed(page, "askDialog");
  assert.equal(await page.isVisible("#wikiFresh"), false);
  assert.equal((await keyRows(user))[0].key_hash, sha256Hex(first), "취소하면 열쇠가 그대로다");

  await page.click("#wikiCreateButton");
  await page.waitForSelector("#askDialog[open]");
  await page.click("#askOk");
  await closed(page, "askDialog");
  await page.waitForSelector("#wikiFresh:not([hidden])");
  const replaced = await page.textContent("#wikiKeyText");
  assert.match(replaced, /^gwk_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(replaced, first);
  assert.equal(await page.isVisible("#wikiStepNew"), false, "이미 넣어 둔 열쇠를 고치는 방법을 알려 준다");
  assert.equal(await page.isVisible("#wikiStepReplace"), true);
  assert.equal(await page.getAttribute("#wikiSecretLink", "href"), `https://github.com/${WIKI_REPO}/settings/secrets/actions`);
  assert.match(await wikiLine(page), /아직 읽어 간 적 없음$/, "새 열쇠는 아직 쓰인 적이 없다");
  assert.deepEqual(await keyRows(user), [{ key_hash: sha256Hex(replaced), last_used_at: null }]);
  assert.equal((await readQueue(server.url, server.anonKey, first)).status, 403, "옛 열쇠는 바로 막힌다");
  assert.deepEqual((await readQueue(server.url, server.anonKey, replaced)).body.map((row) => row.title), ["읽을 글"]);

  // 지우기: 묻고, 지우면 아무 열쇠도 통하지 않는다. 다른 계정의 열쇠는 그대로다.
  await page.click("#wikiClearButton");
  await page.waitForSelector("#askDialog[open]");
  assert.equal(await page.textContent("#askTitle"), "열쇠 지우기");
  await page.click("#askOk");
  await closed(page, "askDialog");
  await waitWikiLine(page, /^열쇠가 없습니다/);
  assert.equal(await wikiLine(page), WIKI_NONE);
  assert.equal(await page.isVisible("#wikiFresh"), false, "지운 열쇠를 보여 주지 않는다");
  assert.equal(await page.textContent("#wikiKeyText"), "");
  assert.equal(await page.textContent("#wikiCreateButton"), "열쇠 만들기");
  assert.equal(await page.isVisible("#wikiClearButton"), false);
  assert.deepEqual(await keyRows(user), []);
  assert.equal((await readQueue(server.url, server.anonKey, replaced)).status, 403);
  assert.deepEqual((await readQueue(server.url, server.anonKey, otherKey)).body.map((row) => row.title), ["남의 읽을 글"]);

  // 지운 뒤 새로 만들면 '새로 넣기' 방법을 알려 준다
  await page.click("#wikiCreateButton");
  await page.waitForSelector("#wikiFresh:not([hidden])");
  assert.equal(await page.isVisible("#wikiStepNew"), true);
  assert.equal(await page.getAttribute("#wikiSecretLink", "href"), `https://github.com/${WIKI_REPO}/settings/secrets/actions/new`);

  // 로그아웃하면 열쇠가 화면에 남지 않는다
  const last = await page.textContent("#wikiKeyText");
  await page.click("#logoutButton");
  await page.waitForSelector("#askDialog[open]");
  await page.click("#askOk");
  await page.waitForSelector("#loginView:not([hidden])");
  assert.equal(await page.evaluate((key) => document.documentElement.innerHTML.includes(key), last), false);
  await context.close();
});

test("지식창고 연결: 맥에 받기 설치 안내의 링크와 명령이 맞고, 좁은 화면에서도 넘치지 않는다", async () => {
  const user = freshUser();
  const { context, page } = await device({ permissions: ["clipboard-read", "clipboard-write"] });
  await login(page, user);
  await openWikiSettings(page);
  assert.equal(await page.isVisible("#wikiMac ol"), false, "접혀 있다");
  await page.click("#wikiMac summary");
  const token = new URL(await page.getAttribute("#wikiTokenLink", "href"));
  assert.equal(token.origin + token.pathname, "https://github.com/settings/personal-access-tokens/new");
  assert.deepEqual(Object.fromEntries(token.searchParams), {
    name: "gaegol-wiki-mac",
    description: "개골저장소 지식창고를 맥이 받아 가는 읽기 전용 열쇠",
    target_name: "some-owner",
    expires_in: "none",
    contents: "read",
  });
  const command = `bash -c "$(curl -fsSL ${server.url}/mac/wiki-receiver.sh)"`;
  assert.equal(await page.textContent("#wikiMacCommand"), command);
  await page.click('#wikiMac [data-copy="wikiMacCommand"]');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), command);
  // 새 창으로 열리고, 연 쪽을 건드리지 못하게 한다
  for (const id of ["wikiTokenLink", "wikiSecretLink"]) {
    assert.equal(await page.getAttribute("#" + id, "target"), "_blank");
    assert.equal(await page.getAttribute("#" + id, "rel"), "noopener");
  }
  await page.screenshot({ path: OUT + "wiki-mac.png" });
  await context.close();

  const phone = await device({ viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true });
  await login(phone.page, user);
  await openWikiSettings(phone.page);
  await phone.page.click("#wikiCreateButton");
  await phone.page.waitForSelector("#wikiFresh:not([hidden])");
  await phone.page.click("#wikiMac summary");
  const fits = await phone.page.$eval(
    "#settingsDialog",
    (dialog) => dialog.scrollWidth <= dialog.clientWidth && document.documentElement.scrollWidth <= document.documentElement.clientWidth,
  );
  assert.equal(fits, true, "좁은 휴대폰에서 옆으로 넘치지 않는다");
  for (const selector of ["#wikiFresh", "#wikiKeyText", "#wikiMacCommand", '#wikiFresh [data-copy="wikiKeyText"]']) {
    const box = await phone.page.locator(selector).boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 360, `${selector} 가 화면 안에 있다: ${JSON.stringify(box)}`);
  }
  await phone.page.locator("#wikiSection").scrollIntoViewIfNeeded();
  await phone.page.screenshot({ path: OUT + "wiki-phone.png" });
  await phone.context.close();
});

test("지식창고 연결: 서버에 닿지 않으면 까닭을 알리고 열쇠를 보여 주지 않으며, '다시 확인'으로 이어진다", async () => {
  const user = freshUser();
  const own = await startServer({ pool: db.pool, users: [user], config: { wikiRepo: WIKI_REPO, requestTimeoutMs: 1500 } });
  const { context, page } = await device();
  const keyCount = async () => (await db.pool.query("select count(*)::int as n from public.storage_wiki_keys where user_id = $1", [user.id])).rows[0].n;
  try {
    await login(page, user, own.url);
    await phase(page, "idle");

    // 확인할 때 끊겨 있다
    own.state.rest = "down";
    await page.click("#settingsButton");
    await waitWikiLine(page, /^서버에 연결하지 못했습니다/);
    assert.equal(await page.isDisabled("#wikiCreateButton"), true, "상태를 모르면 만들지 못한다");
    assert.equal(await page.isVisible("#wikiRetryButton"), true);
    assert.equal(await page.isVisible("#wikiClearButton"), false);
    own.state.rest = "ok";
    await page.click("#wikiRetryButton");
    await waitWikiLine(page, /^열쇠가 없습니다/);
    assert.equal(await page.isEnabled("#wikiCreateButton"), true);
    assert.equal(await page.isVisible("#wikiRetryButton"), false);

    // 만드는 순간 끊긴다: 열쇠를 보여 주지 않는다 (서버에 적히지 않은 열쇠를 가져가면 안 된다)
    own.state.rest = "down";
    await page.click("#wikiCreateButton");
    await waitWikiLine(page, /^서버에 연결하지 못했습니다/);
    assert.equal(await page.isVisible("#wikiFresh"), false);
    assert.equal(await page.textContent("#wikiKeyText"), "");
    assert.equal(await keyCount(), 0);
    own.state.rest = "ok";
    await page.click("#wikiRetryButton");
    await waitWikiLine(page, /^열쇠가 없습니다/);

    // 서버가 답하지 않으면 정해진 시간 뒤에 알린다 (끝없이 기다리지 않는다)
    own.state.rest = "hang";
    await page.click("#wikiCreateButton");
    assert.equal(await page.isDisabled("#wikiCreateButton"), true, "기다리는 동안에는 다시 누르지 못한다");
    await waitWikiLine(page, /^서버에 연결하지 못했습니다/);
    assert.equal(await page.isVisible("#wikiFresh"), false);
    own.state.rest = "ok";
    await page.click("#wikiRetryButton");
    await waitWikiLine(page, /^열쇠가 없습니다/);

    // 로그인 정보가 오래됐다는 답이면 새로 받아 이어서 한다
    own.state.log.length = 0;
    own.state.rest = "unauthorized-once";
    await page.click("#wikiCreateButton");
    await page.waitForSelector("#wikiFresh:not([hidden])");
    assert.ok(own.state.log.some((line) => line.includes("grant_type=refresh_token")));
    assert.equal(await keyCount(), 1);
    assert.equal((await readQueue(own.url, own.anonKey, await page.textContent("#wikiKeyText"))).status, 200);

    // 지우다가 끊기면 열쇠는 그대로 있고, 다시 확인하면 '있음'으로 돌아온다
    own.state.rest = "down";
    await page.click("#wikiClearButton");
    await page.waitForSelector("#askDialog[open]");
    await page.click("#askOk");
    await closed(page, "askDialog");
    await waitWikiLine(page, /^서버에 연결하지 못했습니다/);
    assert.equal(await page.isVisible("#wikiFresh"), false, "문제가 생기면 열쇠를 화면에 남기지 않는다");
    assert.equal(await keyCount(), 1);
    own.state.rest = "ok";
    await page.click("#wikiRetryButton");
    await waitWikiLine(page, /^열쇠 있음/);
    assert.equal(await page.isVisible("#wikiClearButton"), true);

    // 바꾸는 요청을 보내 놓고 답이 오기 전에 창을 닫으면, 늦게 온 답의 열쇠를 닫힌 창에 넣어 두지 않는다
    const hashNow = async () => (await db.pool.query("select key_hash from public.storage_wiki_keys where user_id = $1", [user.id])).rows[0].key_hash;
    const before = await hashNow();
    own.state.delayMs = 600;
    await page.click("#wikiCreateButton");
    await page.waitForSelector("#askDialog[open]");
    await page.click("#askOk");
    await closed(page, "askDialog");
    await closeSettings(page);
    const until = Date.now() + 15000;
    while ((await hashNow()) === before && Date.now() < until) await page.waitForTimeout(100);
    assert.notEqual(await hashNow(), before, "요청은 서버에 닿아 열쇠가 바뀌었다");
    await page.waitForTimeout(500);
    assert.equal(await page.evaluate(() => /gwk_[A-Za-z0-9_-]{43}/.test(document.documentElement.innerHTML)), false);
    own.state.delayMs = 0;
    await openWikiSettings(page);
    assert.match(await wikiLine(page), /^열쇠 있음 · 만든 때 .+ · 아직 읽어 간 적 없음$/);
    assert.equal(await page.isVisible("#wikiFresh"), false, "보지 못한 열쇠는 새로 바꿔 받으면 된다");
  } finally {
    await context.close();
    await own.close();
  }
});

test("지식창고 연결: 준비 SQL 이 옛것이면 한 번 더 실행하라고 알리고, 실행한 뒤에는 열쇠를 만들 수 있다", async () => {
  const user = freshUser();
  const old = await createTestDatabase({ withSchema: "v1" });
  await old.addUser(user.id, user.email);
  const own = await startServer({ pool: old.pool, users: [user], config: { wikiRepo: WIKI_REPO } });
  const { context, page } = await device();
  try {
    await login(page, user, own.url);
    await phase(page, "idle");
    await add(page, { url: "https://example.com/old-reading", title: "옛 서버의 읽을 글", reading: true });
    await page.click("#settingsButton");
    await waitWikiLine(page, /^데이터베이스 준비를 한 번 더 해야 합니다/);
    assert.equal(await page.isDisabled("#wikiCreateButton"), true);
    assert.equal(await page.isVisible("#wikiRetryButton"), true);
    assert.equal(await page.isVisible("#wikiFresh"), false);
    await page.screenshot({ path: OUT + "wiki-setup.png" });

    await old.applySchema();
    await page.click("#wikiRetryButton");
    await waitWikiLine(page, /^열쇠가 없습니다/);
    await page.click("#wikiCreateButton");
    await page.waitForSelector("#wikiFresh:not([hidden])");
    const key = await page.textContent("#wikiKeyText");
    const until = Date.now() + 15000;
    let got = await readQueue(own.url, own.anonKey, key);
    while (got.body.length === 0 && Date.now() < until) {
      await page.waitForTimeout(150);
      got = await readQueue(own.url, own.anonKey, key);
    }
    assert.deepEqual(got.body.map((row) => row.title), ["옛 서버의 읽을 글"]);
  } finally {
    await context.close();
    await own.close();
    await old.drop();
  }
});

test("지식창고 연결: 다른 창에서 다른 계정으로 바꿔 둔 동안에는 그 계정의 열쇠를 건드리지 않는다", async () => {
  const user = freshUser();
  const other = freshUser();
  const { context, page } = await device();
  await login(page, user);
  await phase(page, "idle");
  await openWikiSettings(page);
  assert.equal(await wikiLine(page), WIKI_NONE);

  // 같은 브라우저의 다른 창에서 다른 계정으로 로그인한다. 이 창은 아직 그 사실을 모른다고 치고 바로 누른다.
  const login2 = await context.request.post(server.url + "/auth/v1/token?grant_type=password", {
    headers: { apikey: server.anonKey },
    data: { email: other.email, password: other.password },
  });
  const session = await login2.json();
  await deviceValue(page, AUTH_KEY, JSON.stringify(session));
  await page.click("#wikiCreateButton");
  await page.waitForFunction(
    () => document.querySelector("#loginView:not([hidden])") || /로그인 정보를 확인하지 못했습니다|열쇠 있음/.test(document.querySelector("#wikiLine").textContent) || !document.querySelector("#settingsDialog").open,
    null,
    { timeout: 15000 },
  );
  const keys = (await db.pool.query("select user_id from public.storage_wiki_keys where user_id = any($1)", [[user.id, other.id]])).rows;
  assert.deepEqual(keys.filter((row) => row.user_id === other.id), [], "다른 계정의 열쇠가 만들어지지 않았다");
  assert.equal(await page.isVisible("#wikiFresh"), false);
  await context.close();
});

test("저장 창 모양: 휴대폰에서는 화면을 가득 채우고, 제목과 주소가 길어도 '저장'이 화면 안에 있다", async () => {
  const user = freshUser();
  const longTitle = "제목이 아주 길어서 한 줄에 다 들어가지 않는 글 ".repeat(6).trim();
  const share = server.url + "/?title=" + encodeURIComponent(longTitle) + "&text=" + encodeURIComponent("https://example.com/a-very-long-path/" + "segment-".repeat(30));
  const sizes = [
    { name: "phone", viewport: { width: 412, height: 915 }, colorScheme: "light", done: "저장했습니다" },
    // 둘째 기기에서는 이미 저장한 주소라는 안내가 더 붙는다 (내용이 더 길다).
    { name: "phone-small-dark", viewport: { width: 360, height: 640 }, colorScheme: "dark", done: "이미 저장되어 있습니다" },
  ];
  for (const size of sizes) {
    const { context, page } = await device({ viewport: size.viewport, colorScheme: size.colorScheme, isMobile: true, hasTouch: true });
    await login(page, user);
    await phase(page, "idle");
    await page.goto(share);
    await page.waitForSelector("#editorDialog[open]");
    const { width, height } = size.viewport;
    const box = await page.locator("#editorDialog").boundingBox();
    assert.deepEqual([box.x, box.y, box.width, box.height], [0, 0, width, height], `${size.name}: 저장 창이 화면을 가득 채운다`);
    const save = await page.locator("#editorSave").boundingBox();
    assert.ok(save.x >= 0 && save.x + save.width <= width && save.y >= 0 && save.y + save.height <= height, `${size.name}: 저장 단추가 화면 안에 있다 ${JSON.stringify(save)}`);
    const overflow = await page.evaluate(() => [
      document.documentElement.scrollWidth - document.documentElement.clientWidth,
      document.querySelector("#editorDialog .dialog-body").scrollWidth - document.querySelector("#editorDialog .dialog-body").clientWidth,
    ]);
    assert.deepEqual(overflow, [0, 0], `${size.name}: 옆으로 넘치지 않는다`);
    await page.screenshot({ path: OUT + `save-${size.name}.png` });
    await page.click("#editorSave");
    await quickNotice(page, size.done);
    await page.screenshot({ path: OUT + `save-${size.name}-done.png` });
    await context.close();
  }
  assert.equal((await rows(user)).length, 1);
});

test("같은 기기의 다른 창에도 바로 나타난다", async () => {
  const user = freshUser();
  const { context, page } = await device();
  await login(page, user);
  await phase(page, "idle");
  const second = await newPage(context);
  await second.goto(server.url + "/");
  await second.waitForSelector("#appView:not([hidden])");
  await add(page, { url: "https://example.com/tab", title: "첫 창에서 저장" });
  await waitTitles(second, ["첫 창에서 저장"]);

  // 한 창에서 로그아웃하면 다른 창도 로그인 화면으로 간다 (지워진 보관소를 붙잡고 멈추지 않는다)
  await waitRows(user, (r) => r.length === 1, "서버에 올라감");
  await page.click("#settingsButton");
  await page.click("#logoutButton");
  await page.waitForSelector("#askDialog[open]");
  await page.click("#askOk");
  await page.waitForSelector("#loginView:not([hidden])");
  await second.waitForSelector("#loginView:not([hidden])");
  assert.match(await second.textContent("#loginError"), /로그인이 풀렸습니다/);
  await context.close();
});

test("서버가 꺼져 있어도 앱이 열리고 목록이 보인다 (로그인 정보가 오래됐어도)", async () => {
  const user = freshUser();
  const own = await startServer({ pool: db.pool, users: [user] });
  const { context, page } = await device();
  try {
    await login(page, user, own.url);
    await add(page, { url: "https://example.com/kept", title: "기기에 남아 있는 글" });
    await phase(page, "idle");
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload();
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    await waitTitles(page, ["기기에 남아 있는 글"]);
    await phase(page, "idle");

    // 오프라인용 보관 파일에는 앱 파일만 있어야 한다 (서버와 주고받은 내용이 들어가면 옛 답이 되돌아온다)
    const cached = await page.evaluate(async () => {
      const urls = [];
      for (const name of await caches.keys()) {
        for (const request of await (await caches.open(name)).keys()) urls.push(new URL(request.url).pathname);
      }
      return urls;
    });
    assert.ok(cached.includes("/index.html") && cached.includes("/js/main.js"), "앱 파일이 보관되어 있다");
    assert.deepEqual(cached.filter((path) => path.startsWith("/rest/") || path.startsWith("/auth/")), []);

    // 로그인 정보의 유효 시간이 지난 것처럼 만든다
    const session = JSON.parse(await deviceValue(page, AUTH_KEY));
    assert.ok(session.refresh_token, "로그인 정보가 기기 안 작은 보관함에 있다");
    session.expires_at = Math.floor(Date.now() / 1000) - 60;
    await deviceValue(page, AUTH_KEY, JSON.stringify(session));
    await own.close();

    const started = Date.now();
    await page.reload();
    await page.waitForSelector("#appView:not([hidden])");
    await waitTitles(page, ["기기에 남아 있는 글"]);
    assert.ok(Date.now() - started < 5000, `바로 열려야 한다 (${Date.now() - started}ms)`);
    await add(page, { url: "https://example.com/while-down", title: "서버가 꺼진 동안 저장" });
    await waitTitles(page, ["서버가 꺼진 동안 저장", "기기에 남아 있는 글"]);
    // 로그인 정보도 오래됐고 서버에도 닿지 않는 경우: 확인을 10초까지만 기다린 뒤 오프라인으로 알린다
    await phase(page, "offline", 30000);
    assert.match(await page.textContent("#syncText"), /오프라인 · 대기 1/);
  } finally {
    await context.close();
    await own.close().catch(() => {});
  }
});

test("항목이 수천 개여도 받아서 보여 주고, 내려가면 이어서 나온다", async () => {
  const user = freshUser();
  await asUser(db.pool, user.id, (client) =>
    client.query(
      `insert into public.storage_items (id, url, title, folder, tags, created_at, edited_at)
       select gen_random_uuid(), 'https://example.com/bulk/' || n, '글 ' || lpad(n::text, 4, '0'),
              '묶음/' || (n % 20), array['t' || (n % 7)], now() - (n || ' minutes')::interval, now()
       from generate_series(1, 3000) n`,
    ),
  );
  const { context, page } = await device();
  const started = Date.now();
  await login(page, user);
  await page.waitForFunction(() => document.querySelector("#listCount").textContent === "3,000개", null, { timeout: 30000 });
  const took = Date.now() - started;
  await phase(page, "idle");
  const first = await page.$$eval("#list .item", (n) => n.length);
  assert.ok(first >= 80 && first < 400, `처음에는 일부만 그린다 (${first})`);
  assert.equal((await titles(page))[0], "글 0001");
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForFunction((n) => document.querySelectorAll("#list .item").length > n, first);

  const searchStarted = Date.now();
  await page.fill("#searchInput", "글 2999");
  await waitTitles(page, ["글 2999"]);
  console.log(`      3,000개 받기 ${took}ms, 찾기 ${Date.now() - searchStarted}ms`);
  assert.ok(took < 20000);

  // 저장 창에서는 목록이 감춰져 있다. 보이지 않는 목록을 끝까지 그리느라 저장 창이 느려지면 안 된다.
  await page.goto(server.url + "/?url=" + encodeURIComponent("https://example.com/with-many"));
  await page.waitForSelector("#editorDialog[open]");
  await page.waitForTimeout(600);
  const hidden = await page.$$eval("#list .item", (n) => n.length);
  assert.ok(hidden <= 80, `감춰진 목록은 첫 묶음만 그린다 (${hidden})`);
  await page.keyboard.press("Escape");
  await quickNotice(page, "저장하지 않았습니다");
  await page.click("#quickOpen");
  await page.waitForFunction(() => !document.querySelector("#appView").hidden && document.querySelectorAll("#list .item").length >= 80);
  // 보관함으로 돌아오면 평소처럼 내려가는 만큼 이어서 그린다.
  const shown = await page.$$eval("#list .item", (n) => n.length);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForFunction((n) => document.querySelectorAll("#list .item").length > n, shown);
  await context.close();
});

test("로그아웃하면 이 기기의 목록이 지워지고, 서버의 목록은 남는다", async () => {
  const user = freshUser();
  const { context, page } = await device();
  await login(page, user);
  await add(page, { url: "https://example.com/stay", title: "서버에 남을 글" });
  await waitRows(user, (r) => r.length === 1, "서버에 한 줄");
  await page.click("#settingsButton");
  assert.equal(await page.textContent("#settingsAccount"), user.email);
  await page.click("#logoutButton");
  await page.waitForSelector("#askDialog[open]");
  assert.match(await page.textContent("#askMessage"), /다시 로그인하면 서버에서 다시 받습니다/);
  await page.click("#askOk");
  await page.waitForSelector("#loginView:not([hidden])");
  const left = {
    db: await hasLocalStore(page, user),
    auth: await deviceValue(page, AUTH_KEY),
    last: await deviceValue(page, LAST_USER_KEY),
    // 브라우저의 작은 저장 칸(개골튜브와 함께 쓰는 곳)에는 로그인 정보를 두지 않는다
    small: await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith("gaegol-storage") && !key.endsWith(":theme"))),
  };
  assert.deepEqual(left, { db: false, auth: null, last: null, small: [] });
  assert.equal((await rows(user)).length, 1);

  await page.reload();
  await page.waitForSelector("#loginView:not([hidden])");
  await page.fill("#loginEmail", user.email);
  await page.fill("#loginPassword", user.password);
  await page.click("#loginSubmit");
  await waitTitles(page, ["서버에 남을 글"]);
  await context.close();
});

test("서버에 닿지 않는 동안 로그아웃해도 이 기기에 로그인 정보가 남지 않는다", async () => {
  const user = freshUser();
  const own = await startServer({ pool: db.pool, users: [user] });
  const { context, page } = await device();
  const leftovers = async () => [await deviceValue(page, AUTH_KEY), await deviceValue(page, LAST_USER_KEY), await hasLocalStore(page, user)];
  const loginAgain = async () => {
    await page.fill("#loginEmail", user.email);
    await page.fill("#loginPassword", user.password);
    await page.click("#loginSubmit");
    await page.waitForSelector("#appView:not([hidden])");
  };
  try {
    await login(page, user, own.url);
    await add(page, { url: "https://example.com/private", title: "남이 보면 안 되는 글" });
    await waitRows(user, (r) => r.length === 1, "서버에 한 줄");
    await phase(page, "idle");
    assert.ok(JSON.parse(await deviceValue(page, AUTH_KEY)).refresh_token, "로그인 정보가 기기에 있다");

    // 1) 연결은 되어 있는데 서버가 답하지 않는 경우 (서버 장애, 로그인 창이 뜨는 공용 와이파이 등)
    own.state.auth = "down";
    own.state.rest = "down";
    await logout(page);
    assert.deepEqual(await leftovers(), [null, null, false]);

    // 연결이 돌아온 뒤 다음 사람이 이 브라우저를 열어도 보관함은 열리지 않는다
    own.state.auth = "ok";
    own.state.rest = "ok";
    await page.reload();
    await page.waitForSelector("#loginView:not([hidden])");
    await page.waitForTimeout(1500);
    assert.equal(await page.isVisible("#appView"), false);
    assert.equal(await page.isVisible("#loginView"), true);

    // 2) 기기가 아예 오프라인인 경우
    await loginAgain();
    await waitTitles(page, ["남이 보면 안 되는 글"]);
    await phase(page, "idle");
    await context.setOffline(true);
    await logout(page);
    assert.deepEqual(await leftovers(), [null, null, false]);
    await context.setOffline(false);
    await page.reload();
    await page.waitForSelector("#loginView:not([hidden])");
    await page.waitForTimeout(1500);
    assert.equal(await page.isVisible("#appView"), false);

    // 3) 연결되어 있을 때는 서버에도 "이 기기의 로그인만 끝났다"고 알린다
    await loginAgain();
    await phase(page, "idle");
    own.state.log.length = 0;
    await logout(page);
    await page.waitForTimeout(500);
    assert.ok(own.state.log.includes("POST /auth/v1/logout?scope=local"), own.state.log.join("\n"));
  } finally {
    await context.close();
    await own.close();
  }
});

test("로그아웃할 때 브라우저가 자료를 지워 주지 않으면 조용히 넘어가지 않고 알린다", async () => {
  const user = freshUser();
  const { context, page } = await device();
  // 브라우저의 저장소가 "지우기"만 거절하는 상황을 만든다
  await page.addInitScript(() => {
    const original = IDBObjectStore.prototype.delete;
    IDBObjectStore.prototype.delete = function (key) {
      if (window.__failDeviceDelete && this.name === "kv") throw new DOMException("일부러 낸 실패", "UnknownError");
      return original.call(this, key);
    };
  });
  await login(page, user);
  await phase(page, "idle");
  await page.evaluate(() => {
    window.__failDeviceDelete = true;
  });
  await logout(page);
  assert.match(await page.textContent("#loginError"), /남은 자료를 다 지우지 못했습니다/);
  // 지우지 못했어도 이 화면에서는 로그인 정보가 없는 것으로 다룬다
  await page.waitForTimeout(800);
  assert.equal(await page.isVisible("#appView"), false);
  assert.equal(await page.isVisible("#loginView"), true);
  await context.close();
});

test("'다시 로그인'은 로그인 정보만 지우고, 이 기기의 목록과 올리지 못한 변경은 남긴다", async () => {
  const user = freshUser();
  const own = await startServer({ pool: db.pool, users: [user] });
  const { context, page } = await device();
  try {
    await login(page, user, own.url);
    await add(page, { url: "https://example.com/kept-1", title: "이미 올라간 글" });
    await waitRows(user, (r) => r.length === 1, "서버에 한 줄");
    await phase(page, "idle");

    // 로그인 정보를 새로 받아도 서버가 계속 받아 주지 않는 상황
    own.state.rest = "unauthorized";
    await add(page, { url: "https://example.com/kept-2", title: "아직 올리지 못한 글" });
    await phase(page, "auth", 30000);
    assert.match(await page.textContent("#banner"), /다시 로그인이 필요합니다/);

    // 로그인 통로에 닿지 않아도 이 기기의 로그인 정보는 지워져야 한다
    own.state.auth = "down";
    await page.click("#banner button");
    await page.waitForSelector("#loginView:not([hidden])");
    assert.match(await page.textContent("#loginError"), /이 기기의 변경은 그대로 남아 있습니다/);
    assert.deepEqual([await deviceValue(page, AUTH_KEY), await deviceValue(page, LAST_USER_KEY), await hasLocalStore(page, user)], [null, null, true]);

    own.state.auth = "ok";
    own.state.rest = "ok";
    await page.fill("#loginEmail", user.email);
    await page.fill("#loginPassword", user.password);
    await page.click("#loginSubmit");
    await waitTitles(page, ["아직 올리지 못한 글", "이미 올라간 글"]);
    await waitRows(user, (r) => r.length === 2, "남겨 둔 변경이 다시 로그인한 뒤 올라간다");
    await phase(page, "idle");
  } finally {
    await context.close();
    await own.close();
  }
});

test("브라우저의 작은 저장 칸이 가득 차 있어도 로그인되고, 다시 열어도 로그인된 채다", async () => {
  const user = freshUser();
  const { context, page } = await device();
  await page.goto(server.url + "/");
  await page.waitForSelector("#loginView:not([hidden])");
  // 같은 주소를 쓰는 개골튜브가 이 칸(약 5MB)을 다 채운 상황을 만든다
  const full = await page.evaluate(() => {
    let n = 0;
    for (const size of [1 << 20, 1 << 14, 1 << 8, 1]) {
      const chunk = "x".repeat(size);
      try {
        for (;;) {
          localStorage.setItem("t" + n.toString(36), chunk);
          n += 1;
        }
      } catch {
        // 이 크기로는 더 못 넣는다. 더 작은 크기로 마저 채운다.
      }
    }
    try {
      localStorage.setItem("probe", "x".repeat(1000));
      return false;
    } catch {
      return true;
    }
  });
  assert.equal(full, true, "작은 저장 칸에 로그인 정보만 한 크기도 더 들어가지 않는다");

  await page.fill("#loginEmail", user.email);
  await page.fill("#loginPassword", user.password);
  await page.click("#loginSubmit");
  await page.waitForSelector("#appView:not([hidden])");
  await add(page, { url: "https://example.com/quota", title: "저장 칸이 가득 찬 채 저장" });
  await waitRows(user, (r) => r.length === 1, "서버에 한 줄");
  await phase(page, "idle");

  await page.reload();
  await page.waitForSelector("#appView:not([hidden])");
  await waitTitles(page, ["저장 칸이 가득 찬 채 저장"]);
  await phase(page, "idle");
  assert.equal(await page.isVisible("#loginView"), false, "로그인 화면으로 돌아가지 않는다");
  await context.close();
});

test("받기는 되고 올리기에서 끊겨도, 받은 것은 바로 화면에 나타난다", async () => {
  const user = freshUser();
  const own = await startServer({ pool: db.pool, users: [user] });
  const { context, page } = await device();
  try {
    await login(page, user, own.url);
    await phase(page, "idle");
    own.state.rest = "push-down";
    // 다른 기기가 서버에 올려 둔 글
    await asUser(db.pool, user.id, (c) =>
      c.query("insert into public.storage_items (id, url, title, created_at, edited_at) values ($1, $2, $3, now() - interval '1 minute', now() - interval '1 minute')", [
        randomUUID(),
        "https://example.com/from-other-device",
        "다른 기기에서 온 글",
      ]),
    );
    // 이 기기에서 저장하면 맞추기가 시작된다: 받기는 되고, 올리기는 끊긴다
    await add(page, { url: "https://example.com/mine", title: "이 기기에서 저장" });
    await waitTitles(page, ["이 기기에서 저장", "다른 기기에서 온 글"]);
    await phase(page, "offline");
    assert.match(await page.textContent("#syncText"), /오프라인 · 대기 1/);
    assert.equal((await rows(user)).length, 1, "이 기기의 글은 아직 올라가지 않았다");

    own.state.rest = "ok";
    await syncNow(page);
    await waitRows(user, (r) => r.length === 2, "연결된 뒤 올라감");
    await phase(page, "idle");
  } finally {
    await context.close();
    await own.close();
  }
});

test("고치는 창을 열어 둔 사이 다른 기기가 바꾼 칸은 덮어쓰지 않는다", async () => {
  const user = freshUser();
  const { context, page } = await device();
  await login(page, user);
  await add(page, { url: "https://example.com/merge", title: "처음 제목", note: "처음 메모", folder: "처음 폴더" });
  await waitRows(user, (r) => r.length === 1, "서버에 한 줄");
  await phase(page, "idle");

  await page.click('#list .item [data-act="edit"]');
  await page.waitForSelector("#editorDialog[open]");

  // 창이 열려 있는 동안 다른 기기가 메모와 폴더를 고치고, 이 기기가 그것을 받는다
  await asUser(db.pool, user.id, (c) =>
    c.query("update public.storage_items set note = $1, folder = $2, edited_at = clock_timestamp() where url = $3", [
      "다른 기기가 고친 메모",
      "다른 기기 폴더",
      "https://example.com/merge",
    ]),
  );
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.waitForFunction(() => document.querySelector("#list .item-meta")?.textContent.includes("다른 기기 폴더"));
  assert.equal(await page.inputValue("#editorNote"), "처음 메모", "열려 있는 창의 내용은 멋대로 바뀌지 않는다");

  // 이 기기는 제목만 고쳐서 저장한다
  await page.fill("#editorItemTitle", "이 기기가 고친 제목");
  await page.click("#editorSave");
  await closed(page, "editorDialog");
  const saved = await waitRowsWith(user, "title, note, folder", (r) => r[0].title === "이 기기가 고친 제목", "제목이 서버에");
  assert.deepEqual(saved, [{ title: "이 기기가 고친 제목", note: "다른 기기가 고친 메모", folder: "다른 기기 폴더" }]);
  await phase(page, "idle");
  await waitTitles(page, ["이 기기가 고친 제목"]);
  assert.match(await page.textContent("#list .item-meta"), /다른 기기 폴더/);
  await context.close();
});

test("서버가 답을 하지 않으면 정해진 시간 뒤 오프라인으로 알리고, 답하기 시작하면 이어서 올린다", async () => {
  const user = freshUser();
  const own = await startServer({ pool: db.pool, users: [user], config: { requestTimeoutMs: 1500 } });
  const { context, page } = await device();
  try {
    await login(page, user, own.url);
    await phase(page, "idle");
    own.state.rest = "hang";
    const started = Date.now();
    await add(page, { url: "https://example.com/no-answer", title: "답 없는 서버에 저장" });
    await phase(page, "syncing");
    await phase(page, "offline", 12000);
    assert.ok(Date.now() - started < 10000, `기다리는 시간에 끝이 있다 (${Date.now() - started}ms)`);
    assert.match(await page.textContent("#syncText"), /오프라인 · 대기 1/);
    assert.equal(await page.isHidden("#banner"), true);

    own.state.rest = "ok";
    await syncNow(page);
    await waitRows(user, (r) => r.length === 1, "답하기 시작한 뒤 올라감");
    await phase(page, "idle");
  } finally {
    await context.close();
    await own.close();
  }
});

test("다른 창에서 다른 계정으로 로그인하면 이 창도 그 계정의 보관함으로 바뀐다 (두 계정의 목록이 섞이지 않는다)", async () => {
  const one = freshUser();
  const two = freshUser();
  const { context, page } = await device();
  await page.goto(server.url + "/");
  await page.waitForSelector("#loginView:not([hidden])");
  const second = await newPage(context);
  await second.goto(server.url + "/");
  await second.waitForSelector("#loginView:not([hidden])");

  // 첫 창: 첫 계정으로 로그인해서 저장
  await page.fill("#loginEmail", one.email);
  await page.fill("#loginPassword", one.password);
  await page.click("#loginSubmit");
  await page.waitForSelector("#appView:not([hidden])");
  await add(page, { url: "https://example.com/one", title: "첫 계정의 글" });
  await waitRows(one, (r) => r.length === 1, "첫 계정의 글이 서버에");
  await phase(page, "idle");

  // 둘째 창: 둘째 계정으로 로그인해서 저장
  await second.fill("#loginEmail", two.email);
  await second.fill("#loginPassword", two.password);
  await second.click("#loginSubmit");
  await second.waitForSelector("#appView:not([hidden])");
  await add(second, { url: "https://example.com/two", title: "둘째 계정의 글" });
  await waitRows(two, (r) => r.length === 1, "둘째 계정의 글이 서버에");

  // 첫 창도 둘째 계정의 보관함으로 바뀐다
  await waitTitles(page, ["둘째 계정의 글"]);
  await page.click("#settingsButton");
  assert.equal(await page.textContent("#settingsAccount"), two.email);
  await page.click("#settingsDialog [data-close]");
  await closed(page, "settingsDialog");

  // 바뀐 창에서 저장한 것은 둘째 계정에만 들어간다
  await add(page, { url: "https://example.com/after-switch", title: "바뀐 창에서 저장" });
  await waitRows(two, (r) => r.length === 2, "둘째 계정에 두 줄");
  await phase(page, "idle");
  assert.deepEqual((await rows(one)).map((r) => r.title), ["첫 계정의 글"]);
  assert.deepEqual((await rows(two)).map((r) => r.title).sort(), ["둘째 계정의 글", "바뀐 창에서 저장"].sort());
  await context.close();
});

/** 폴더 관리 창에 폴더들이 이 순서로 보일 때까지 기다린다 */
async function waitManaged(page, expected) {
  try {
    await page.waitForFunction(
      (want) => JSON.stringify([...document.querySelectorAll("#foldersTree .fm-item")].map((n) => n.dataset.path)) === JSON.stringify(want),
      expected,
      { timeout: 15000 },
    );
  } catch {
    assert.deepEqual(await managed(page), expected);
  }
}

test("폴더 관리: 직접 만든 빈 폴더와 순서가 다른 기기에도 그대로 나타나고, 이름 바꾸기와 삭제가 항목까지 반영된다", async () => {
  const user = freshUser();
  const mac = await device({ acceptDownloads: true });
  await login(mac.page, user);
  await phase(mac.page, "idle");
  assert.match(await mac.page.textContent("#navFolders"), /아직 폴더가 없습니다/);

  await openFolders(mac.page);
  assert.equal(await mac.page.isVisible("#foldersEmpty"), true);
  assert.equal(await mac.page.isHidden("#foldersSetup"), true, "서버가 준비돼 있으면 준비 안내는 뜨지 않는다");

  // 이름이 비었거나 빗금이 들어 있으면 창을 닫지 않고 까닭을 알려 준다. 앞뒤 빈칸은 다듬는다.
  await mac.page.click("#foldersNew");
  await mac.page.waitForSelector("#askDialog[open]");
  await mac.page.click("#askOk");
  assert.match(await mac.page.textContent("#askError"), /폴더 이름을 넣어 주세요/);
  await mac.page.fill("#askInput", "개발/웹");
  await mac.page.click("#askOk");
  assert.match(await mac.page.textContent("#askError"), /빗금\(\/\)을 쓸 수 없습니다\. 다른 폴더 안에 만들려면 아래 '만들 위치'에서 그 폴더를 골라 주세요/);
  await mac.page.fill("#askInput", "  개발  ");
  await mac.page.click("#askOk");
  await closed(mac.page, "askDialog");
  await waitManaged(mac.page, ["개발"]);
  assert.match(await mac.page.textContent("#foldersNotice"), /'개발' 폴더를 만들었습니다/);
  // 방금 만든 폴더가 골라져 있고, 창 아래쪽에 그 폴더로 할 일이 보인다
  assert.equal(await pickedFolder(mac.page), "개발");
  const buttonsAt = await mac.page.locator('#foldersActions [data-act="up"]').boundingBox();

  // 같은 자리에 같은 이름은 만들 수 없다
  await mac.page.click("#foldersNew");
  await mac.page.waitForSelector("#askDialog[open]");
  await mac.page.fill("#askInput", "개발");
  await mac.page.click("#askOk");
  assert.match(await mac.page.textContent("#askError"), /같은 이름의 폴더가 이미 있습니다/);
  await mac.page.click("#askCancel");
  await closed(mac.page, "askDialog");

  await makeFolder(mac.page, "여행");
  await makeFolder(mac.page, "가계");
  await makeFolder(mac.page, "웹", "개발");
  await waitManaged(mac.page, ["가계", "개발", "개발/웹", "여행"]);
  // 넓은 화면에서는 창 높이가 정해져 있어, 폴더가 늘고 알림이 바뀌어도 아래쪽 단추가 움직이지 않는다
  assert.deepEqual(await mac.page.locator('#foldersActions [data-act="up"]').boundingBox(), buttonsAt);

  // 순서를 직접 정한다: 여행을 맨 위로
  await folderAct(mac.page, "여행", "up");
  await waitManaged(mac.page, ["가계", "여행", "개발", "개발/웹"]);
  await folderAct(mac.page, "여행", "up");
  await waitManaged(mac.page, ["여행", "가계", "개발", "개발/웹"]);
  assert.equal(await mac.page.isDisabled('#foldersActions [data-act="up"]'), true, "맨 위에서는 더 올릴 수 없다");
  assert.equal(await mac.page.isDisabled('#foldersActions [data-act="down"]'), false);
  assert.equal(await mac.page.isVisible("#foldersResetOrder"), true);
  await mac.page.screenshot({ path: OUT + "desktop-folders.png" });
  await closeFolders(mac.page);
  assert.deepEqual(await navFolders(mac.page), ["여행", "가계", "개발"]);

  // 항목 없이 빈 폴더만 있어도 내보낼 수 있고, 알림은 폴더 수로 말한다 ("0개를 내보냈습니다"가 아니다)
  await mac.page.click("#settingsButton");
  const [onlyFolders] = await Promise.all([mac.page.waitForEvent("download"), mac.page.click("#exportJsonButton")]);
  assert.equal(JSON.parse(await readFile(await onlyFolders.path(), "utf8")).folders.length, 4);
  await mac.page.waitForFunction(() => document.querySelector("#toasts").textContent.includes("폴더 4개를 파일로 내보냈습니다"));
  await mac.page.click("#settingsDialog [data-close]");
  await closed(mac.page, "settingsDialog");
  await waitFolders(
    user,
    (list) =>
      JSON.stringify(list) ===
      JSON.stringify([
        { path: "가계", sort_order: 1, deleted: false },
        { path: "개발", sort_order: 2, deleted: false },
        { path: "개발/웹", sort_order: null, deleted: false },
        { path: "여행", sort_order: 0, deleted: false },
      ]),
    "폴더 목록과 순서가 서버에",
  );

  // 다른 기기(휴대폰): 항목이 하나도 없어도 같은 폴더가 같은 순서로 보인다
  const phone = await device({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
  await login(phone.page, user);
  await phase(phone.page, "idle");
  await phone.page.click("#navToggle");
  await phone.page.waitForSelector("#sidebar.open");
  await phone.page.waitForFunction(() => document.querySelectorAll("#navFolders .nav-label").length === 3);
  assert.deepEqual(await navFolders(phone.page), ["여행", "가계", "개발"]);
  await phone.page.click("#folderManageButton");
  await phone.page.waitForSelector("#foldersDialog[open]");
  assert.equal(await phone.page.evaluate(() => document.querySelector("#sidebar").classList.contains("open")), false, "관리 창을 열면 메뉴는 닫힌다");
  assert.deepEqual(await managed(phone.page), ["여행", "가계", "개발", "개발/웹"]);
  assert.equal(await phone.page.isHidden("#foldersActions"), true, "고른 폴더가 없으면 단추 줄은 보이지 않는다");
  await phone.page.click('#foldersTree .fm-item[data-path="개발"] .fm-row');
  await phone.page.waitForSelector("#foldersActions:not([hidden])");
  await phone.page.waitForTimeout(200);
  await phone.page.screenshot({ path: OUT + "phone-folders.png" });
  // 보이는 단추만 본다 (잠기지 않은 폴더에는 '잠금 걸기'가 보이고, '잠금 열기'와 '잠금 없애기'는 숨어 있다).
  const actions = await phone.page.locator("#foldersActions .btn:not([hidden])").evaluateAll((nodes) =>
    nodes.map((n) => {
      const box = n.getBoundingClientRect();
      return box.left >= 0 && box.right <= window.innerWidth && box.bottom <= window.innerHeight && box.height >= 40;
    }),
  );
  assert.deepEqual(actions, [true, true, true, true, true, true, true], "휴대폰에서도 단추 일곱 개가 화면 안에 누를 만한 크기로 보인다");
  // 고른 폴더를 다시 누르면 고르기가 풀린다
  await phone.page.click('#foldersTree .fm-item[data-path="개발"] .fm-row');
  await phone.page.waitForSelector("#foldersActions", { state: "hidden" });
  await closeFolders(phone.page);

  // 휴대폰에서 빈 폴더에 항목을 넣는다. 폴더는 글자로 적지 않고 있는 폴더 가운데서 고른다.
  await phone.page.click("#fab");
  await phone.page.waitForSelector("#editorDialog[open]");
  assert.deepEqual(await phone.page.$$eval("#editorFolder option", (n) => n.map((x) => x.textContent)), ["폴더 없음", "여행", "가계", "개발", "개발 / 웹"]);
  await phone.page.fill("#editorUrl", "https://example.com/in-folder");
  await phone.page.fill("#editorItemTitle", "폴더에 넣은 글");
  await phone.page.selectOption("#editorFolder", { value: "개발/웹" });
  await phone.page.click("#editorSave");
  await closed(phone.page, "editorDialog");
  await waitRows(user, (r) => r.length === 1 && r[0].folder === "개발/웹", "항목이 서버에");
  await phone.page.click("#navToggle");
  await phone.page.click('#navFolders [data-toggle="개발"]');
  await phone.page.click('#navFolders [data-folder="개발/웹"]');
  await waitTitles(phone.page, ["폴더에 넣은 글"]);

  // 맥이 받으면 폴더에 든 항목 수가 보인다 (윗단계 폴더는 아래 폴더의 항목까지 센다)
  await syncNow(mac.page);
  await waitTitles(mac.page, ["폴더에 넣은 글"]);
  await openFolders(mac.page);
  assert.deepEqual(await mac.page.$$eval("#foldersTree .fm-count", (n) => n.map((x) => x.textContent)), ["비어 있음", "비어 있음", "항목 1", "항목 1"]);

  // 이름 바꾸기: 같은 자리에 있는 이름으로는 바꿀 수 없고, 합치는 방법을 알려 준다
  await folderAct(mac.page, "개발", "rename");
  await mac.page.waitForSelector("#askDialog[open]");
  await mac.page.fill("#askInput", "가계");
  await mac.page.click("#askOk");
  assert.match(await mac.page.textContent("#askError"), /같은 이름의 폴더가 이미 있습니다\. 두 폴더를 합치려면/);
  await mac.page.fill("#askInput", "코딩");
  await mac.page.click("#askOk");
  await closed(mac.page, "askDialog");
  // 이름만 바꾼 폴더는 정해 둔 자리(세 번째)를 지키고, 아래 폴더와 항목이 따라간다
  await waitManaged(mac.page, ["여행", "가계", "코딩", "코딩/웹"]);
  assert.equal(await pickedFolder(mac.page), "코딩");
  await waitRows(user, (r) => r[0].folder === "코딩/웹", "항목의 폴더가 서버에");
  await waitFolders(
    user,
    (list) =>
      JSON.stringify(livePaths(list)) === JSON.stringify(["가계", "여행", "코딩", "코딩/웹"]) &&
      list.filter((row) => row.deleted).map((row) => row.path).join() === "개발,개발/웹",
    "바뀐 폴더 목록이 서버에",
  );

  // 휴대폰은 옛 이름의 폴더를 보고 있었다. 받고 나면 그 폴더가 없으므로 전체 보기로 돌아가고, 항목은 새 폴더에 있다.
  await syncNow(phone.page);
  await phone.page.waitForFunction(() => document.querySelector("#listTitle").textContent === "전체");
  await waitTitles(phone.page, ["폴더에 넣은 글"]);
  assert.match(await phone.page.textContent("#list .item-meta"), /코딩 \/ 웹/);
  await phone.page.click("#navToggle");
  await phone.page.waitForSelector("#sidebar.open");
  assert.deepEqual(await navFolders(phone.page), ["여행", "가계", "코딩"]);
  await phone.context.close();

  // 삭제 1: 안의 항목을 다른 폴더로 옮긴다. 아래 폴더도 함께 사라진다.
  await folderAct(mac.page, "코딩", "delete");
  await mac.page.waitForSelector("#folderDeleteDialog[open]");
  assert.equal(await mac.page.textContent("#folderDeleteMessage"), "'코딩' 폴더를 삭제합니다.\n아래 폴더 1개도 함께 삭제됩니다.");
  assert.match(await mac.page.textContent("#folderDeleteLegend"), /항목 1개/);
  assert.equal(await mac.page.evaluate(() => document.activeElement.id), "folderDeleteCancel", "엔터를 잘못 눌러도 지워지지 않는다");
  assert.deepEqual(await mac.page.$$eval("#folderDeleteTarget option", (n) => n.map((x) => x.value)), ["", "여행", "가계"]);
  await mac.page.selectOption("#folderDeleteTarget", { value: "가계" });
  await mac.page.click("#folderDeleteOk");
  await closed(mac.page, "folderDeleteDialog");
  assert.match(await mac.page.textContent("#foldersNotice"), /'코딩' 폴더를 삭제했습니다\. 항목 1개는 '가계'\(으\)로 옮겼습니다/);
  await waitManaged(mac.page, ["여행", "가계"]);
  await waitRows(user, (r) => r[0].folder === "가계" && !r[0].deleted, "항목이 옮겨짐");

  // 삭제 2: 안의 항목을 휴지통으로 보낸다
  await folderAct(mac.page, "가계", "delete");
  await mac.page.waitForSelector("#folderDeleteDialog[open]");
  await mac.page.check('input[name="folderDeleteMode"][value="trash"]');
  assert.equal(await mac.page.isDisabled("#folderDeleteTarget"), true);
  await mac.page.click("#folderDeleteOk");
  await closed(mac.page, "folderDeleteDialog");
  assert.match(await mac.page.textContent("#foldersNotice"), /항목 1개는 휴지통으로 보냈습니다/);
  await waitManaged(mac.page, ["여행"]);
  await waitRows(user, (r) => r[0].deleted === true, "항목이 휴지통으로");

  // 삭제 3: 빈 폴더는 물을 것이 없다
  await folderAct(mac.page, "여행", "delete");
  await mac.page.waitForSelector("#folderDeleteDialog[open]");
  assert.equal(await mac.page.isHidden("#folderDeleteChoices"), true);
  await mac.page.click("#folderDeleteOk");
  await closed(mac.page, "folderDeleteDialog");
  await waitManaged(mac.page, []);
  assert.equal(await mac.page.isVisible("#foldersEmpty"), true);
  await closeFolders(mac.page);
  await waitFolders(user, (list) => list.length === 6 && list.every((row) => row.deleted), "지운 폴더가 모두 지운 것으로 서버에");

  // 휴지통에서 항목을 되살리면 그 항목이 있던 폴더도 다시 생긴다
  await mac.page.click('#navTrash [data-view="trash"]');
  await waitTitles(mac.page, ["폴더에 넣은 글"]);
  await mac.page.click('#list [data-act="restore"]');
  await waitTitles(mac.page, []);
  await mac.page.waitForFunction(() => [...document.querySelectorAll("#navFolders .nav-label")].map((n) => n.textContent).join() === "가계");
  await waitFolders(user, (list) => livePaths(list).join() === "가계", "되살아난 폴더가 서버에");
  await mac.context.close();
});

test("옛 준비 SQL 만 실행된 서버: 즐겨찾기는 평소대로 맞춰지고, 폴더 목록은 SQL 을 다시 실행하면 올라간다", async () => {
  const user = freshUser();
  const old = await createTestDatabase({ withSchema: "v1" });
  await old.addUser(user.id, user.email);
  const own = await startServer({ pool: old.pool, users: [user] });
  const { context, page } = await device();
  const itemsOnServer = async () => (await old.pool.query("select title, folder from public.storage_items where user_id = $1", [user.id])).rows;
  try {
    await login(page, user, own.url);
    await phase(page, "idle");
    await page.waitForSelector("#banner:not([hidden])");
    assert.match(await page.textContent("#banner"), /폴더 목록을 다른 기기와 맞추려면 준비가 한 번 더 필요합니다/);

    // 즐겨찾기는 평소대로 서버에 올라간다
    await add(page, { url: "https://example.com/old-server", title: "옛 서버에 저장", folder: "개발" });
    const until = Date.now() + 15000;
    while ((await itemsOnServer()).length === 0 && Date.now() < until) await page.waitForTimeout(150);
    assert.deepEqual(await itemsOnServer(), [{ title: "옛 서버에 저장", folder: "개발" }]);
    await phase(page, "idle");
    assert.equal(await page.textContent("#syncText"), "동기화됨", "기다리는 폴더 목록은 '올릴 것'으로 세지 않는다");

    // 폴더 관리는 이 기기에서 그대로 된다. 다만 이 기기에만 저장된다고 알려 준다.
    await openFolders(page);
    assert.equal(await page.isVisible("#foldersSetup"), true);
    await makeFolder(page, "빈 폴더");
    await waitManaged(page, ["개발", "빈 폴더"]);
    await closeFolders(page);
    await phase(page, "idle");
    assert.equal(await page.textContent("#syncText"), "동기화됨");

    await page.click("#settingsButton");
    assert.match(await page.textContent("#settingsSyncDetail"), /폴더 목록은 이 기기에만 저장 중/);
    await page.click("#diagnoseButton");
    await page.waitForFunction(() => document.querySelector("#diagnosisText").textContent.includes("브라우저"));
    const report = await page.textContent("#diagnosisText");
    assert.match(report, /서버의 표: 정상/);
    assert.match(report, /서버의 폴더 표: 표가 아직 없음 \(준비 SQL 을 한 번 더 실행해야 함\)/);
    assert.match(report, /이 기기의 폴더: 2개/);
    assert.match(report, /폴더 목록에서 올릴 것: 2건/);
    await page.click("#settingsDialog [data-close]");
    await closed(page, "settingsDialog");

    // 새로 고쳐도 폴더는 이 기기에 남아 있다
    await page.reload();
    await page.waitForSelector("#appView:not([hidden])");
    await page.waitForFunction(() => document.querySelectorAll("#navFolders .nav-label").length === 2);
    assert.deepEqual(await navFolders(page), ["개발", "빈 폴더"]);

    // 준비 SQL 을 한 번 더 실행하면 기다리던 폴더 목록이 올라가고 안내가 사라진다
    await page.waitForSelector("#banner:not([hidden])");
    await old.applySchema();
    await page.click("#banner button");
    await page.waitForSelector("#banner", { state: "hidden" });
    const list = await waitFolders(user, (rows) => livePaths(rows).join() === "개발,빈 폴더", "폴더 목록이 서버에", old.pool);
    assert.equal(list.length, 2);
    assert.deepEqual(await itemsOnServer(), [{ title: "옛 서버에 저장", folder: "개발" }], "SQL 을 다시 실행해도 즐겨찾기는 그대로다");
    await openFolders(page);
    assert.equal(await page.isHidden("#foldersSetup"), true);
    await closeFolders(page);
  } finally {
    await context.close();
    await own.close();
    await old.drop();
  }
});

test("SQL 을 다시 실행하기 전에 한 기기에서 정해 둔 폴더 순서는, 다른 기기가 먼저 맞춰도 남는다", async () => {
  const user = freshUser();
  const old = await createTestDatabase({ withSchema: "v1" });
  await old.addUser(user.id, user.email);
  // 옛 판에서 쓰던 폴더들: 항목에만 폴더가 적혀 있다
  await asUser(old.pool, user.id, (c) =>
    c.query(
      `insert into public.storage_items (id, url, title, folder, created_at, edited_at) values
         ($1, 'https://example.com/ga', '가의 글', '가', now() - interval '3 minutes', now() - interval '3 minutes'),
         ($2, 'https://example.com/na', '나의 글', '나', now() - interval '2 minutes', now() - interval '2 minutes'),
         ($3, 'https://example.com/da', '다의 글', '다', now() - interval '1 minute', now() - interval '1 minute')`,
      [randomUUID(), randomUUID(), randomUUID()],
    ),
  );
  const own = await startServer({ pool: old.pool, users: [user] });
  const pad = await device();
  const mac = await device();
  const navIs = (page, want) =>
    page.waitForFunction((names) => [...document.querySelectorAll("#navFolders .nav-label")].map((n) => n.textContent).join() === names, want.join());
  try {
    for (const one of [pad, mac]) {
      await login(one.page, user, own.url);
      await waitTitles(one.page, ["다의 글", "나의 글", "가의 글"]);
      await phase(one.page, "idle");
      await navIs(one.page, ["가", "나", "다"]);
    }

    // 한 기기에서 순서를 다·가·나로 정한다. 서버에 폴더 표가 없으니 이 기기에만 적힌다
    await openFolders(pad.page);
    await folderAct(pad.page, "다", "up");
    await waitManaged(pad.page, ["가", "다", "나"]);
    await folderAct(pad.page, "다", "up");
    await waitManaged(pad.page, ["다", "가", "나"]);
    await closeFolders(pad.page);
    await navIs(pad.page, ["다", "가", "나"]);
    await pad.context.setOffline(true);

    // 준비 SQL 을 다시 실행한 뒤, 아무것도 정하지 않은 기기가 먼저 맞춘다 (옛 폴더들을 저절로 폴더 목록에 올린다)
    await old.applySchema();
    await mac.page.waitForSelector("#banner:not([hidden])");
    await mac.page.click("#banner button");
    const adopted = await waitFolders(user, (list) => livePaths(list).join() === "가,나,다", "먼저 맞춘 기기가 올린 폴더 목록", old.pool);
    assert.deepEqual(adopted.map((row) => row.sort_order), [null, null, null]);
    await phase(mac.page, "idle");

    // 순서를 정해 둔 기기가 뒤늦게 맞춘다
    await pad.context.setOffline(false);
    await syncNow(pad.page);
    const ordered = await waitFolders(user, (list) => list.every((row) => row.sort_order !== null), "정해 둔 순서가 서버에", old.pool);
    assert.deepEqual(
      ordered.sort((a, b) => a.sort_order - b.sort_order).map((row) => row.path),
      ["다", "가", "나"],
    );
    await phase(pad.page, "idle");
    await navIs(pad.page, ["다", "가", "나"]);
    await syncNow(mac.page);
    await navIs(mac.page, ["다", "가", "나"]);
  } finally {
    await pad.context.close();
    await mac.context.close();
    await own.close();
    await old.drop();
  }
});

test("옛 판에서 쓰던 폴더는 폴더 목록으로 올라와, 비어도 직접 지우기 전까지 남는다. 순서는 가나다순으로 되돌릴 수 있다", async () => {
  const user = freshUser();
  // 옛 판이 남긴 모습: 항목에만 폴더가 적혀 있고, 폴더 목록은 비어 있다
  await asUser(db.pool, user.id, (c) =>
    c.query(
      `insert into public.storage_items (id, url, title, folder, created_at, edited_at) values
         ($1, 'https://example.com/old-1', '옛 글 1', '자료/논문', now() - interval '2 minutes', now() - interval '2 minutes'),
         ($2, 'https://example.com/old-2', '옛 글 2', '요리', now() - interval '1 minute', now() - interval '1 minute')`,
      [randomUUID(), randomUUID()],
    ),
  );
  const { context, page } = await device();
  await login(page, user);
  await waitTitles(page, ["옛 글 2", "옛 글 1"]);
  await waitFolders(user, (list) => livePaths(list).join() === "요리,자료,자료/논문", "옛 폴더가 폴더 목록으로");
  await phase(page, "idle");

  // 같은 기기의 다른 창
  const second = await newPage(context);
  await second.goto(server.url + "/");
  await second.waitForSelector("#appView:not([hidden])");
  await second.waitForFunction(() => document.querySelectorAll("#navFolders .nav-label").length === 2);

  // 폴더의 항목을 모두 꺼내도 폴더는 남는다
  await page.click('#navFolders [data-folder="요리"]');
  await waitTitles(page, ["옛 글 2"]);
  await page.click("#selectButton");
  await page.click("#bulkAll");
  await page.click("#bulkMove");
  await page.waitForSelector("#askDialog[open]");
  assert.equal(await page.inputValue("#askSelect"), "요리", "보고 있는 폴더가 미리 골라져 있다");
  await page.selectOption("#askSelect", { value: "" });
  await page.click("#askOk");
  await closed(page, "askDialog");
  await waitRows(user, (r) => r.find((x) => x.title === "옛 글 2").folder === "", "폴더에서 꺼냄");
  assert.equal(await page.textContent("#listTitle"), "요리", "비어도 그 폴더는 남아 있다");
  assert.match(await page.textContent("#emptyState"), /여기에는 항목이 없습니다/);
  assert.deepEqual(await navFolders(page), ["요리", "자료"]);

  // 순서를 바꾸면 같은 기기의 다른 창에도 바로 나타난다.
  // 서버를 거쳐서가 아니라 창끼리 바로 알리는지 보려고, 연결을 끊고 바꾼다.
  await phase(page, "idle");
  await context.setOffline(true);
  await openFolders(page);
  assert.equal(await page.isHidden("#foldersResetOrder"), true, "순서를 정한 적이 없으면 되돌릴 것도 없다");
  await folderAct(page, "자료", "up");
  await waitManaged(page, ["자료", "자료/논문", "요리"]);
  await second.waitForFunction(() => [...document.querySelectorAll("#navFolders .nav-label")].map((n) => n.textContent).join() === "자료,요리");
  assert.equal((await folderRows(user)).find((row) => row.path === "자료").sort_order, null, "아직 서버에는 올라가지 않았다");
  await context.setOffline(false);
  await closeFolders(page);
  await syncNow(page);
  await waitFolders(user, (list) => list.find((row) => row.path === "자료").sort_order === 0, "순서가 서버에");
  await openFolders(page);

  // 가나다순으로 되돌린다
  await page.click("#foldersResetOrder");
  await page.waitForSelector("#askDialog[open]");
  await page.click("#askOk");
  await closed(page, "askDialog");
  await waitManaged(page, ["요리", "자료", "자료/논문"]);
  assert.equal(await page.isHidden("#foldersResetOrder"), true);
  await waitFolders(user, (list) => list.every((row) => row.sort_order === null), "순서를 지운 것이 서버에");
  await second.waitForFunction(() => [...document.querySelectorAll("#navFolders .nav-label")].map((n) => n.textContent).join() === "요리,자료");
  await closeFolders(page);
  await context.close();
});

test("폴더 관리 창: 이름이 길거나 폴더가 깊고 많아도 옆으로 밀리지 않고, 단추가 제자리에 있어 이어서 누를 수 있다", async () => {
  const user = freshUser();
  const longName = "띄어쓰기없이아주길게지은폴더이름".repeat(4).slice(0, 60);
  const deep = ["가", "나", "다", "라", "마", "바", "사", "아", "자", "차", "카", "타"].join("/");
  assert.equal(Array.from(longName).length, 60);
  // 옛 판이 남긴 모습으로 넣는다 (항목에 적힌 폴더는 폴더 목록으로 올라온다): 묶음 01 ~ 40, 긴 이름 하나, 12단계 하나
  await asUser(db.pool, user.id, (c) =>
    c.query(
      `insert into public.storage_items (id, url, title, folder, created_at, edited_at)
       select gen_random_uuid(), 'https://example.com/many/' || n, '글 ' || n, '묶음 ' || lpad(n::text, 2, '0'), now() - (n || ' minutes')::interval, now()
       from generate_series(1, 40) n`,
    ),
  );
  await asUser(db.pool, user.id, (c) =>
    c.query(
      `insert into public.storage_items (id, url, title, folder, created_at, edited_at) values
         (gen_random_uuid(), 'https://example.com/long', '긴 이름의 폴더에 든 글', $1, now(), now()),
         (gen_random_uuid(), 'https://example.com/deep', '깊은 폴더에 든 글', $2, now(), now())`,
      [longName, deep],
    ),
  );
  const rowIndex = (page, path) => page.evaluate((want) => [...document.querySelectorAll("#foldersTree .fm-item")].findIndex((n) => n.dataset.path === want), path);
  const waitIndex = (page, path, want) =>
    page.waitForFunction((arg) => [...document.querySelectorAll("#foldersTree .fm-item")].findIndex((n) => n.dataset.path === arg.path) === arg.want, { path, want });
  /** 고른 폴더의 줄이 목록의 보이는 범위 안에 있는가, 그리고 (x, y) 자리에 지금 어떤 단추가 있는가 */
  const probe = (page, x, y) =>
    page.evaluate(
      (at) => {
        const body = document.querySelector("#foldersDialog .dialog-body").getBoundingClientRect();
        const row = document.querySelector("#foldersTree .fm-item.selected").getBoundingClientRect();
        return {
          rowVisible: row.top >= body.top - 1 && row.bottom <= body.bottom + 1,
          under: document.elementFromPoint(at.x, at.y)?.closest("button")?.dataset.act ?? null,
        };
      },
      { x, y },
    );
  const center = async (page, selector) => {
    const box = await page.locator(selector).boundingBox();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };

  // ---- 좁은 휴대폰 (360px)
  const phone = await device({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true });
  await login(phone.page, user);
  await phone.page.waitForFunction(() => document.querySelector("#listCount").textContent === "42개", null, { timeout: 30000 });
  await waitFolders(user, (list) => list.length === 53, "폴더 53개가 폴더 목록으로");
  await phase(phone.page, "idle");
  await openFolders(phone.page);
  assert.equal((await managed(phone.page)).length, 53);
  const widths = () => {
    const over = (el) => el.scrollWidth - el.clientWidth;
    const dialog = document.querySelector("#foldersDialog");
    const inside = (selector) => [...document.querySelectorAll(selector)].every((n) => n.getBoundingClientRect().right <= window.innerWidth + 0.5);
    return {
      page: over(document.documentElement),
      dialog: over(dialog),
      body: over(dialog.querySelector(".dialog-body")),
      tree: over(document.querySelector("#foldersTree")),
      rows: inside("#foldersTree .fm-row"),
      counts: inside("#foldersTree .fm-count"),
    };
  };
  assert.deepEqual(await phone.page.evaluate(widths), { page: 0, dialog: 0, body: 0, tree: 0, rows: true, counts: true }, "긴 이름이 창을 옆으로 밀지 않는다");
  const deepName = await phone.page.evaluate((path) => {
    const item = [...document.querySelectorAll("#foldersTree .fm-item")].find((n) => n.dataset.path === path);
    return item.querySelector(".fm-name").getBoundingClientRect().width;
  }, deep);
  assert.ok(deepName >= 60, `12단계 아래 폴더도 이름이 보인다 (보이는 폭 ${Math.round(deepName)}px)`);

  // 긴 이름의 폴더를 고르면 아래쪽에 보이는 단추 일곱 개('잠금 걸기'까지)가 모두 화면 안에 있다
  await phone.page.locator("#foldersTree .fm-item", { hasText: "띄어쓰기없이" }).locator(".fm-row").click();
  await phone.page.waitForSelector("#foldersActions:not([hidden])");
  const toolbar = await phone.page.evaluate(() => {
    const within = (n) => {
      const box = n.getBoundingClientRect();
      return box.width > 0 && box.left >= 0 && box.right <= window.innerWidth + 0.5 && box.top >= 0 && box.bottom <= window.innerHeight + 0.5;
    };
    return { buttons: [...document.querySelectorAll("#foldersActions .btn:not([hidden])")].map(within), label: within(document.querySelector("#foldersPicked")) };
  });
  assert.deepEqual(toolbar, { buttons: [true, true, true, true, true, true, true], label: true });
  assert.deepEqual(await phone.page.evaluate(widths), { page: 0, dialog: 0, body: 0, tree: 0, rows: true, counts: true });
  await phone.page.screenshot({ path: OUT + "phone-folders-long.png" });

  // 물음 창의 안내 글과 고르는 칸에 긴 이름이 들어가도 창 밖으로 나가지 않는다
  const fits = (selector) =>
    phone.page.evaluate((sel) => {
      const node = document.querySelector(sel);
      const box = node.getBoundingClientRect();
      const dialog = node.closest("dialog");
      return box.width > 0 && box.left >= 0 && box.right <= window.innerWidth + 0.5 && dialog.scrollWidth <= dialog.clientWidth;
    }, selector);
  await phone.page.click('#foldersActions [data-act="move"]');
  await phone.page.waitForSelector("#askDialog[open]");
  assert.equal(await fits("#askSelect"), true);
  assert.equal(await fits("#askMessage"), true);
  await phone.page.click("#askCancel");
  await closed(phone.page, "askDialog");
  await phone.page.click('#foldersActions [data-act="delete"]');
  await phone.page.waitForSelector("#folderDeleteDialog[open]");
  assert.equal(await fits("#folderDeleteTarget"), true);
  assert.equal(await fits("#folderDeleteMessage"), true);
  await phone.page.click("#folderDeleteCancel");
  await closed(phone.page, "folderDeleteDialog");
  assert.equal(await pickedFolder(phone.page), longName, "취소하면 고른 폴더가 그대로다");

  // '위로'를 같은 자리에서 세 번 누른다: 누를 때마다 한 칸씩 올라가고, 그 자리에는 계속 '위로'가 있다
  const target = "묶음 20";
  await phone.page.locator(`#foldersTree .fm-item[data-path="${target}"] .fm-row`).click();
  await phone.page.waitForFunction((want) => document.querySelector("#foldersTree .fm-item.selected")?.dataset.path === want, target);
  const start = await rowIndex(phone.page, target);
  const up = await center(phone.page, '#foldersActions [data-act="up"]');
  for (let step = 1; step <= 3; step += 1) {
    await phone.page.touchscreen.tap(up.x, up.y);
    await waitIndex(phone.page, target, start - step);
    assert.deepEqual(await probe(phone.page, up.x, up.y), { rowVisible: true, under: "up" }, `위로 ${step}번째`);
  }
  const down = await center(phone.page, '#foldersActions [data-act="down"]');
  for (let step = 1; step <= 2; step += 1) {
    await phone.page.touchscreen.tap(down.x, down.y);
    await waitIndex(phone.page, target, start - 3 + step);
    assert.deepEqual(await probe(phone.page, down.x, down.y), { rowVisible: true, under: "down" }, `아래로 ${step}번째`);
  }
  assert.equal(await pickedFolder(phone.page), target, "다른 폴더가 대신 골라지지 않았다");
  assert.equal(await phone.page.isHidden("#askDialog"), true, "엉뚱한 창이 열리지 않았다");

  // 목록 맨 아래의 폴더 이름을 바꿔도 알림이 화면 안에 보인다
  await phone.page.locator('#foldersTree .fm-item[data-path="묶음 40"] .fm-row').click();
  await phone.page.click('#foldersActions [data-act="rename"]');
  await phone.page.waitForSelector("#askDialog[open]");
  await phone.page.fill("#askInput", "개발/웹");
  await phone.page.click("#askOk");
  assert.match(await phone.page.textContent("#askError"), /빗금\(\/\)을 쓸 수 없습니다\. 다른 폴더 안으로 넣으려면 '옮기기'를 눌러 주세요/);
  await phone.page.fill("#askInput", "묶음 40 끝");
  await phone.page.click("#askOk");
  await closed(phone.page, "askDialog");
  await phone.page.waitForFunction(() => document.querySelector("#foldersNotice").textContent.includes("'묶음 40' 폴더의 이름을 '묶음 40 끝'(으)로 바꿨습니다"));
  const notice = await phone.page.evaluate(() => {
    const box = document.querySelector("#foldersNotice").getBoundingClientRect();
    const dialog = document.querySelector("#foldersDialog").getBoundingClientRect();
    return box.height > 0 && box.top >= dialog.top && box.bottom <= window.innerHeight && box.top >= 0;
  });
  assert.equal(notice, true, "알림이 목록 밖(창 위쪽)에 있어 목록을 내려 두었어도 보인다");
  assert.deepEqual(await probe(phone.page, 0, 0), { rowVisible: true, under: null }, "이름을 바꾼 폴더의 줄이 보인다");
  await closeFolders(phone.page);

  // 왼쪽 메뉴도 긴 이름에 밀리지 않는다
  await phone.page.click("#navToggle");
  await phone.page.waitForSelector("#sidebar.open");
  await phone.page.waitForTimeout(300);
  const nav = await phone.page.evaluate(() => {
    const sidebar = document.querySelector("#sidebar");
    const edge = sidebar.getBoundingClientRect().right;
    return {
      over: sidebar.scrollWidth - sidebar.clientWidth,
      inside: [...sidebar.querySelectorAll(".nav-item, .nav-count")].every((n) => n.getBoundingClientRect().right <= edge + 0.5),
    };
  });
  assert.deepEqual(nav, { over: 0, inside: true });
  await phone.page.click('#navFolders [data-folder="묶음 01"]');
  await waitTitles(phone.page, ["글 1"]);

  // 저장 창의 폴더 고르는 칸도 창 안에 있다
  await phone.page.click("#fab");
  await phone.page.waitForSelector("#editorDialog[open]");
  assert.equal(await phone.page.inputValue("#editorFolder"), "묶음 01");
  await phone.page.selectOption("#editorFolder", { value: longName });
  assert.equal(await fits("#editorFolder"), true);
  assert.equal(await fits("#editorNewFolder"), true);
  await phone.page.click("#editorDialog [data-close]");
  await closed(phone.page, "editorDialog");
  await phone.context.close();

  // ---- 넓은 화면: 자판으로도 이어서 할 수 있고, 다른 기기의 변경을 받아도 하던 자리를 잃지 않는다
  const desk = await device();
  await login(desk.page, user);
  await desk.page.waitForFunction(() => document.querySelector("#listCount").textContent === "42개", null, { timeout: 30000 });
  await phase(desk.page, "idle");
  await openFolders(desk.page);
  assert.deepEqual(await desk.page.evaluate(widths), { page: 0, dialog: 0, body: 0, tree: 0, rows: true, counts: true });

  // 창 높이가 정해져 있어, 알림이 뜨고 사라져도 아래쪽 단추는 움직이지 않는다
  await desk.page.locator('#foldersTree .fm-item[data-path="묶음 05"] .fm-row').click();
  await desk.page.waitForSelector("#foldersActions:not([hidden])");
  const before = await center(desk.page, '#foldersActions [data-act="up"]');
  await makeFolder(desk.page, "새로 만든 폴더");
  assert.match(await desk.page.textContent("#foldersNotice"), /'새로 만든 폴더' 폴더를 만들었습니다/);
  assert.deepEqual(await center(desk.page, '#foldersActions [data-act="up"]'), before);
  assert.equal(await pickedFolder(desk.page), "새로 만든 폴더");
  assert.deepEqual(await probe(desk.page, 0, 0), { rowVisible: true, under: null }, "새로 만든 폴더의 줄이 보인다");

  // 자판: '위로'에 눌림 자리를 두고 엔터를 두 번 누르면 두 칸 올라간다 (다시 그려도 자리를 잃지 않는다)
  const made = await rowIndex(desk.page, "새로 만든 폴더");
  await desk.page.focus('#foldersActions [data-act="up"]');
  await desk.page.keyboard.press("Enter");
  await waitIndex(desk.page, "새로 만든 폴더", made - 1);
  assert.equal(await desk.page.evaluate(() => document.activeElement.dataset.act), "up");
  await desk.page.keyboard.press("Enter");
  await waitIndex(desk.page, "새로 만든 폴더", made - 2);
  assert.equal(await desk.page.evaluate(() => document.activeElement.dataset.act), "up");

  // 맨 위에 닿으면 '위로'가 꺼진다. 눌림 자리는 '아래로'로 옮겨 가 자판으로 계속할 수 있다.
  await desk.page.locator("#foldersTree .fm-item", { hasText: "띄어쓰기없이" }).locator(".fm-row").click();
  await desk.page.waitForFunction(() => document.querySelector("#foldersTree .fm-item.selected .fm-name").textContent.startsWith("띄어쓰기없이"));
  await desk.page.focus('#foldersActions [data-act="up"]');
  await desk.page.keyboard.press("Enter");
  await waitIndex(desk.page, longName, 0);
  assert.equal(await desk.page.isDisabled('#foldersActions [data-act="up"]'), true);
  assert.equal(await desk.page.evaluate(() => document.activeElement.dataset.act), "down");

  // 폴더 줄에 눌림 자리가 있을 때 다른 기기의 변경이 들어와 목록을 다시 그려도, 같은 폴더의 줄에 자리가 남는다
  await desk.page.focus('#foldersTree .fm-item[data-path="묶음 30"] .fm-row');
  await asUser(db.pool, user.id, (c) =>
    c.query(
      "insert into public.storage_items (id, url, title, folder, created_at, edited_at) values (gen_random_uuid(), 'https://example.com/from-other', '다른 기기에서 넣은 글', '묶음 01', now(), now())",
    ),
  );
  await desk.page.evaluate(() => window.dispatchEvent(new Event("online")));
  await desk.page.waitForFunction(() => document.querySelector('#foldersTree .fm-item[data-path="묶음 01"] .fm-count').textContent === "항목 2");
  assert.equal(await desk.page.evaluate(() => document.activeElement.closest(".fm-item")?.dataset.path ?? null), "묶음 30");

  // '가나다순으로 정렬'을 하면 그 단추는 사라진다. 눌림 자리는 '새 폴더'로 간다.
  await desk.page.click("#foldersResetOrder");
  await desk.page.waitForSelector("#askDialog[open]");
  await desk.page.click("#askOk");
  await closed(desk.page, "askDialog");
  await desk.page.waitForSelector("#foldersResetOrder", { state: "hidden" });
  assert.equal(await desk.page.evaluate(() => document.activeElement.id), "foldersNew");
  await desk.page.screenshot({ path: OUT + "desktop-folders-many.png" });

  // 보던 폴더에서 관리 창을 열어 그 폴더를 지우고 창을 닫으면, 돌아갈 단추('폴더 관리')가 없다. 눌림 자리는 보이는 단추로 간다.
  await closeFolders(desk.page);
  await desk.page.click('#navFolders [data-folder="새로 만든 폴더"]');
  await desk.page.click("#folderManageHere");
  await desk.page.waitForSelector("#foldersDialog[open]");
  await desk.page.click('#foldersActions [data-act="delete"]');
  await desk.page.waitForSelector("#folderDeleteDialog[open]");
  await desk.page.click("#folderDeleteOk");
  await closed(desk.page, "folderDeleteDialog");
  assert.equal(await desk.page.evaluate(() => document.activeElement.id), "foldersNew");
  await closeFolders(desk.page);
  assert.equal(await desk.page.textContent("#listTitle"), "전체");
  await desk.page.waitForFunction(() => document.activeElement.id === "folderManageButton");
  await desk.context.close();
});

test("앱을 열다가 멈추면 '여는 중…'에 머물지 않고 새로 고침 단추가 나온다", async () => {
  // 일부러 문제를 일으키는 시험이라, 브라우저가 알린 문제를 세지 않는 창을 따로 쓴다.
  // 보관 일꾼(서비스 워커)은 끈다: 일꾼이 받아 가는 요청은 시험에서 가로챌 수 없다.
  const open = async () => {
    const context = await browser.newContext({ viewport: { width: 412, height: 915 }, serviceWorkers: "block" });
    return { context, page: await context.newPage() };
  };
  const home = server.url + "/";
  const stuck = async (page) => {
    // 문제를 알아챈 즉시 알린다 (15초를 다 기다리게 하지 않는다)
    await page.waitForSelector("#bootRetry:not([hidden])", { timeout: 5000 });
    assert.match(await page.textContent("#bootText"), /여는 중에 문제가 생겼습니다/);
    assert.equal(await page.isVisible("#bootView"), true);
    assert.equal(await page.isVisible("#loginView"), false);
  };
  const recovered = async (page) => {
    await page.waitForSelector("#loginView:not([hidden])");
    assert.equal(await page.isVisible("#bootRetry"), false);
  };

  // (1) 앱 코드가 불러오는 파일 하나를 받지 못했다
  const one = await open();
  await one.page.route("**/js/core/store.js", (route) => route.abort());
  await one.page.goto(home);
  await stuck(one.page);
  await one.page.unroute("**/js/core/store.js");
  await one.page.click("#bootRetry");
  await recovered(one.page);

  // (2) 새 판으로 바뀌는 중에 옛 화면 파일과 새 코드가 섞여 받아졌다 (새 코드가 찾는 것이 화면 파일에 없다)
  const mixed = (strip) => async (route) => {
    const response = await route.fetch();
    let html = await response.text();
    for (const [from, to] of strip) {
      assert.ok(html.includes(from), `화면 파일에 ${from} 이 있어야 이 시험이 뜻이 있다`);
      html = html.replace(from, to);
    }
    await route.fulfill({ response, body: html });
  };
  await one.page.route(home, mixed([['id="foldersActions"', 'id="oldActions"']]));
  await one.page.goto(home);
  await stuck(one.page);
  await one.page.unroute(home);
  await one.page.click("#bootRetry");
  await recovered(one.page);

  // 옛 화면 파일에는 새로 고침 단추와 지킴이도 없다. 그래도 글로 알린다
  await one.page.route(
    home,
    mixed([
      ['id="foldersActions"', 'id="oldActions"'],
      ['<script src="js/boot-guard.js"></script>', ""],
      ['<button id="bootRetry" class="btn" type="button" hidden>새로 고침</button>', ""],
    ]),
  );
  await one.page.goto(home);
  await one.page.waitForFunction(() => /문제가 생겼습니다/.test(document.querySelector("#bootText").textContent));
  assert.equal(await one.page.isVisible("#bootView"), true);
  await one.context.close();

  // (3) 옛 코드와 새 화면 파일이 섞였다: 코드가 시작하다 멈추면(잡아 주는 곳 없는 오류) 지킴이가 알린다
  const two = await open();
  await two.page.route("**/js/main.js", (route) =>
    route.fulfill({ contentType: "text/javascript", body: 'Promise.reject(new Error("옛 코드가 시작하다 멈춤"));' }),
  );
  await two.page.goto(home);
  await stuck(two.page);
  await two.page.unroute("**/js/main.js");
  await two.page.click("#bootRetry");
  await recovered(two.page);
  await two.context.close();

  // (4) 아무 알림 없이 오래 걸린다 (앱 코드가 아직 오지 않았다): 15초 뒤에 알리고, 늦게라도 열리면 안내를 거둔다
  const three = await open();
  await three.page.clock.install();
  let arrive;
  const held = new Promise((resolve) => (arrive = resolve));
  await three.page.route("**/js/main.js", async (route) => {
    await held;
    await route.continue();
  });
  await three.page.goto(home, { waitUntil: "commit" });
  await three.page.waitForSelector("#bootText");
  await three.page.clock.fastForward(14000);
  assert.equal(await three.page.isVisible("#bootRetry"), false, "아직은 기다린다");
  assert.equal(await three.page.textContent("#bootText"), "여는 중…");
  await three.page.clock.fastForward(2000);
  await stuck(three.page);
  arrive();
  await recovered(three.page);
  assert.equal(await three.page.textContent("#bootText"), "여는 중…");
  await three.context.close();
});

test("휴지통 비우기: 지운 항목의 내용이 서버에서도 비워지고, 다른 기기의 휴지통에서도 사라진다", async () => {
  const user = freshUser();
  const PURGED = "https://deleted.invalid/";
  // 40일 전에 지워 휴지통에는 보이지 않지만, 내용은 서버에 남아 있는 항목
  await asUser(db.pool, user.id, (c) =>
    c.query(
      `insert into public.storage_items (id, url, title, note, created_at, edited_at, deleted_at)
       values (gen_random_uuid(), 'https://example.com/long-gone', '오래전에 지운 글', '남아 있던 메모',
               now() - interval '90 days', now() - interval '40 days', now() - interval '40 days')`,
    ),
  );
  const mac = await device();
  const phone = await device({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
  const phoneNav = async (selector) => {
    await phone.page.click("#navToggle");
    await phone.page.click(selector);
  };
  await login(mac.page, user);
  for (const n of [1, 2, 3, 4, 5]) await add(mac.page, { url: `https://example.com/secret-${n}`, title: `글 ${n}`, note: `메모 ${n}`, tags: "비밀" });
  await waitRows(user, (r) => r.length === 6, "서버에 여섯 줄");

  // 휴지통이 비어 있으면 비우는 단추가 없다 (40일 전에 지운 것은 휴지통에 보이지 않는다)
  await mac.page.click('#navTrash [data-view="trash"]');
  await waitTitles(mac.page, []);
  assert.equal(await mac.page.isHidden("#trashEmpty"), true);

  // 넷을 지운다
  await mac.page.click('#navViews [data-view="all"]');
  await waitTitles(mac.page, ["글 5", "글 4", "글 3", "글 2", "글 1"]);
  await mac.page.click("#selectButton");
  for (const n of [1, 2, 3, 4]) await mac.page.click(`#list .item:nth-child(${n})`);
  await mac.page.click("#bulkDelete");
  await waitTitles(mac.page, ["글 1"]);
  await waitRows(user, (r) => r.filter((x) => x.deleted).length === 5, "지운 표시가 서버에");

  await mac.page.click('#navTrash [data-view="trash"]');
  await waitTitleSet(mac.page, ["글 2", "글 3", "글 4", "글 5"]);
  assert.match(await mac.page.textContent("#scopeHint"), /30일 동안 여기에 보이고.*휴지통을 비우면 되살릴 수 없습니다/);
  assert.equal(await mac.page.isVisible("#trashEmpty"), true);

  // 다른 기기도 같은 휴지통을 본다
  await login(phone.page, user);
  await phoneNav('#navTrash [data-view="trash"]');
  await waitTitleSet(phone.page, ["글 2", "글 3", "글 4", "글 5"]);

  // 1) 고른 것만 완전히 지우기. 취소하면 아무 일도 없다.
  await mac.page.click("#selectButton");
  await mac.page.click(itemRow("글 2"));
  assert.equal(await mac.page.isHidden("#trashEmpty"), true, "고르는 동안에는 '휴지통 비우기'를 감춘다");
  await mac.page.click("#bulkPurge");
  await mac.page.waitForSelector("#askDialog[open]");
  assert.equal(await mac.page.textContent("#askTitle"), "완전히 지우기");
  assert.equal(await mac.page.textContent("#askMessage"), "고른 항목 1개를 완전히 지웁니다. 되돌릴 수 없습니다.");
  assert.equal(await mac.page.textContent("#askOk"), "완전히 지우기");
  await mac.page.click("#askCancel");
  await closed(mac.page, "askDialog");
  assert.equal(await mac.page.textContent("#bulkCount"), "1개 선택");
  assert.equal((await rows(user)).filter((x) => x.url === PURGED).length, 0);
  await mac.page.click("#bulkPurge");
  await mac.page.waitForSelector("#askDialog[open]");
  await mac.page.click("#askOk");
  await closed(mac.page, "askDialog");
  await waitTitleSet(mac.page, ["글 3", "글 4", "글 5"]);
  await mac.page.waitForFunction(() => document.querySelector("#toasts").textContent.includes("1개를 완전히 지웠습니다"));
  assert.equal(await mac.page.isHidden("#bulkBar"), true, "지운 뒤에는 고르기를 끝낸다");

  // 서버의 줄은 남고 내용만 비워진다
  const columns = "url, title, note, tags, is_reading, deleted_at is not null as deleted";
  let saved = await waitRowsWith(user, columns, (r) => r.filter((x) => x.url === PURGED).length === 1, "비운 줄이 서버에");
  assert.equal(saved.length, 6, "줄은 없어지지 않는다");
  assert.deepEqual(
    saved.find((x) => x.url === PURGED),
    { url: PURGED, title: "", note: "", tags: [], is_reading: false, deleted: true },
  );
  assert.ok(!JSON.stringify(saved).includes("secret-2") && !JSON.stringify(saved).includes("메모 2"), "지운 내용은 서버에 남지 않는다");

  // 다른 기기의 휴지통에서도 사라진다
  await syncNow(phone.page);
  await waitTitleSet(phone.page, ["글 3", "글 4", "글 5"]);

  // 2) 찾는 낱말로 목록을 좁혀 두어도 휴지통 전체를 비운다. 몇 개인지 그대로 알린다.
  await mac.page.fill("#searchInput", "글 4");
  await waitTitles(mac.page, ["글 4"]);
  await mac.page.click("#trashEmpty");
  await mac.page.waitForSelector("#askDialog[open]");
  assert.equal(await mac.page.textContent("#askTitle"), "휴지통 비우기");
  assert.equal(
    await mac.page.textContent("#askMessage"),
    "휴지통의 항목 3개를 완전히 지웁니다. 되돌릴 수 없습니다. 찾은 것만이 아니라 휴지통에 있는 전부입니다.",
  );
  await mac.page.click("#askCancel");
  await closed(mac.page, "askDialog");
  await mac.page.fill("#searchInput", "");
  await waitTitleSet(mac.page, ["글 3", "글 4", "글 5"]);

  // 3) 확인 창이 떠 있는 사이 다른 기기에서 되살린 항목은 지우지 않는다.
  //    이 기기는 그것을 아직 받지 못했다. '완전히 지우기'를 누르면 서버의 지금 내용을 먼저 받고 나서 비운다.
  await mac.page.click("#trashEmpty");
  await mac.page.waitForSelector("#askDialog[open]");
  assert.equal(await mac.page.textContent("#askMessage"), "휴지통의 항목 3개를 완전히 지웁니다. 되돌릴 수 없습니다.");
  await phone.page.click(`${itemRow("글 3")} [data-act="restore"]`);
  await waitRowsWith(user, "title, deleted_at is not null as deleted", (r) => r.some((x) => x.title === "글 3" && !x.deleted), "되살린 것이 서버에");
  // (이 기기가 그 사이 저절로 맞췄는지는 여기서 따지지 않는다. 2분에 한 번은 저절로 맞추기 때문이다.)
  await mac.page.click("#askOk");
  await closed(mac.page, "askDialog");
  await waitTitles(mac.page, []);
  await mac.page.waitForFunction(() => document.querySelector("#toasts").textContent.includes("2개를 완전히 지웠습니다"));
  assert.match(await mac.page.textContent("#emptyState"), /휴지통이 비어 있습니다/);
  assert.equal(await mac.page.isHidden("#trashEmpty"), true);
  assert.equal(await mac.page.textContent("#navTrash .nav-count"), "0", "왼쪽 메뉴의 휴지통 숫자도 0 이 된다");

  // 서버: 지우지 않은 글 1 과 되살린 글 3 은 그대로다. 나머지는 비워졌고, 40일 전에 지운 것도 함께 비워졌다.
  saved = await waitRowsWith(user, columns, (r) => r.filter((x) => x.url === PURGED).length === 4, "비운 줄들이 서버에");
  assert.equal(saved.length, 6);
  assert.deepEqual(
    saved.filter((x) => x.url !== PURGED).map((x) => [x.url, x.title, x.note, x.tags, x.deleted]),
    [
      ["https://example.com/secret-1", "글 1", "메모 1", ["비밀"], false],
      ["https://example.com/secret-3", "글 3", "메모 3", ["비밀"], false],
    ],
  );
  for (const row of saved.filter((x) => x.url === PURGED)) assert.deepEqual([row.title, row.note, row.tags, row.deleted], ["", "", [], true]);
  assert.ok(!/long-gone|오래전에 지운 글|남아 있던 메모/.test(JSON.stringify(saved)), "휴지통 기간이 지난 것의 내용도 남지 않는다");

  // 다른 기기: 휴지통이 비고, 되살린 글은 남아 있다
  await syncNow(phone.page);
  await waitTitles(phone.page, []);
  await phoneNav('#navViews [data-view="all"]');
  await waitTitles(phone.page, ["글 3", "글 1"]);

  // 4) 방금 지운 것의 '실행 취소'가 아직 떠 있어도, 휴지통을 비우면 거둔다 (완전히 지운 것은 되돌릴 수 없다)
  await mac.page.click('#navViews [data-view="all"]');
  await mac.page.click(`${itemRow("글 1")} [data-act="edit"]`);
  await mac.page.click("#editorDelete");
  await mac.page.waitForSelector(".toast button");
  await mac.page.click('#navTrash [data-view="trash"]');
  await mac.page.click("#trashEmpty");
  await mac.page.waitForSelector("#askDialog[open]");
  assert.equal(await mac.page.textContent("#askMessage"), "휴지통의 항목 1개를 완전히 지웁니다. 되돌릴 수 없습니다.");
  await mac.page.click("#askOk");
  await closed(mac.page, "askDialog");
  await mac.page.waitForFunction(() => document.querySelector("#toasts").textContent.includes("1개를 완전히 지웠습니다"));
  assert.equal(await mac.page.$$eval("#toasts button", (n) => n.length), 0, "'실행 취소'가 남아 있지 않다");
  await waitRowsWith(user, columns, (r) => r.filter((x) => x.url === PURGED).length === 5, "마지막으로 비운 줄이 서버에");
  await mac.context.close();
  await phone.context.close();
});

test("고치는 창을 열어 둔 사이 다른 기기에서 완전히 지운 항목을 저장하면, 창에 적힌 내용 그대로 다시 저장된다", async () => {
  const user = freshUser();
  const mac = await device();
  const other = await device();
  await login(mac.page, user);
  await add(mac.page, { url: "https://example.com/keep", title: "창에 띄워 둔 글", note: "메모", folder: "개발", tags: "a, b" });
  await waitRows(user, (r) => r.length === 1, "서버에 한 줄");
  await phase(mac.page, "idle");
  await login(other.page, user);
  await waitTitles(other.page, ["창에 띄워 둔 글"]);

  await mac.page.click('#list .item [data-act="edit"]');
  await mac.page.waitForSelector("#editorDialog[open]");

  // 다른 기기가 그 항목을 지우고 휴지통을 비운다
  await other.page.click('#list .item [data-act="edit"]');
  await other.page.click("#editorDelete");
  await waitTitles(other.page, []);
  await other.page.click('#navTrash [data-view="trash"]');
  await other.page.click("#trashEmpty");
  await other.page.waitForSelector("#askDialog[open]");
  await other.page.click("#askOk");
  await closed(other.page, "askDialog");
  await waitRowsWith(user, "url", (r) => r[0].url === "https://deleted.invalid/", "비운 줄이 서버에");

  // 이 기기가 그것을 받는다. 창은 그대로 떠 있다.
  await mac.page.evaluate(() => window.dispatchEvent(new Event("online")));
  await mac.page.waitForFunction(() => document.querySelectorAll("#list .item").length === 0);
  assert.equal(await mac.page.inputValue("#editorUrl"), "https://example.com/keep");

  // 제목만 고쳐 저장한다. 비워진 줄에 바꾼 칸만 얹지 않고, 창에 적힌 내용 전부가 들어간다.
  await mac.page.fill("#editorItemTitle", "고쳐서 저장한 글");
  await mac.page.click("#editorSave");
  await closed(mac.page, "editorDialog");
  const saved = await waitRowsWith(
    user,
    "url, title, note, folder, tags, deleted_at is not null as deleted",
    (r) => r[0].title === "고쳐서 저장한 글",
    "다시 저장한 내용이 서버에",
  );
  assert.deepEqual(saved, [{ url: "https://example.com/keep", title: "고쳐서 저장한 글", note: "메모", folder: "개발", tags: ["a", "b"], deleted: false }]);
  await waitTitles(mac.page, ["고쳐서 저장한 글"]);
  await syncNow(other.page);
  await other.page.click('#navViews [data-view="all"]');
  await waitTitles(other.page, ["고쳐서 저장한 글"]);
  await mac.context.close();
  await other.context.close();
});

/** 가져오기 창의 숫자들: [["파일에서 찾은 항목", "17개"], …] */
const importSummary = (page) => page.$$eval("#importSummary dt", (nodes) => nodes.map((dt) => [dt.textContent, dt.nextElementSibling.textContent]));

/**
 * work 를 하는 동안, 이 기기에서 한 변경을 기기 안 보관소에 적는 일(js/core/store.js 의 applyPlan)이 실패하게 한다.
 * 저장 공간이 가득 찬 기기를 흉내 낸다. 서버와 맞추며 적는 일은 건드리지 않는다.
 * 앱은 적지 못한 까닭을 기록(console.error)에 남긴다. 일부러 낸 것이므로 마지막 시험이 세는 문제에서 뺀다.
 */
async function failLocalWrites(page, work) {
  const before = problems.length;
  const logged = page.waitForEvent("console", (msg) => msg.type() === "error");
  logged.catch(() => {});
  await page.evaluate(() => {
    const real = IDBDatabase.prototype.transaction;
    window.realTransaction = real;
    IDBDatabase.prototype.transaction = function (names, mode, ...rest) {
      const list = [].concat(names);
      if (mode === "readwrite" && list.includes("items") && list.includes("folders")) {
        throw new DOMException("시험: 저장 공간이 가득 찼다", "QuotaExceededError");
      }
      return real.call(this, names, mode, ...rest);
    };
  });
  let added = [];
  try {
    await work();
    await logged;
  } finally {
    await page.evaluate(() => {
      IDBDatabase.prototype.transaction = window.realTransaction;
      delete window.realTransaction;
    });
    added = problems.splice(before);
  }
  assert.equal(added.length, 1, `앱이 남긴 기록은 적지 못했다는 것 하나다: ${added.join(" | ")}`);
  assert.match(added[0], /저장 공간이 가득 찼다|QuotaExceededError/);
}

/** 설정 창에서 가져올 파일을 고르고, 가져오기 창이 뜨기를 기다린다 */
async function pickImportFile(page, name, text) {
  if (!(await page.isVisible("#settingsDialog"))) await page.click("#settingsButton");
  await page.setInputFiles("#importFile", { name, mimeType: "text/html", buffer: Buffer.from(text) });
  await page.waitForSelector("#importDialog[open]", { timeout: 30000 });
}

test("Edge 즐겨찾기 한꺼번에 옮기기: 내보낸 파일 하나로 폴더와 링크가 그대로 들어오고, 다른 기기에도 같게 보인다", async () => {
  const user = freshUser();
  const pc = await device();
  await login(pc.page, user);
  await add(pc.page, { url: "https://naver.com/", title: "이미 있던 네이버" });
  await waitRows(user, (r) => r.length === 1, "있던 항목이 서버에");

  // 설정의 '가져오기'에 옮기는 순서가 적혀 있다 (평소에는 접혀 있다)
  await pc.page.click("#settingsButton");
  assert.equal(await pc.page.isVisible("#edgeGuide ol"), false);
  assert.equal(await pc.page.textContent("#edgeGuide summary"), "Edge 즐겨찾기 한꺼번에 옮기기");
  await pc.page.click("#edgeGuide summary");
  const steps = await pc.page.$$eval("#edgeGuide ol > li", (nodes) => nodes.map((li) => li.textContent.replace(/\s+/g, " ").trim()));
  assert.equal(steps.length, 4);
  assert.match(steps[0], /^Edge 에서 즐겨찾기를 엽니다\. Ctrl \+ Shift \+ O$/);
  assert.match(steps[1], /… 단추를 누르고 '즐겨찾기 내보내기'를 고릅니다/);
  assert.match(steps[2], /^파일을 저장합니다/);
  assert.match(steps[3], /^이 화면의 '파일 고르기'를 누르고, 방금 저장한 파일을 고릅니다/);

  // Edge 가 내보낸 파일을 고른다. 무엇이 들어가고 무엇을 왜 빼는지 먼저 보여 준다.
  await pickImportFile(pc.page, "favorites_12_28_26.html", edgeSample());
  assert.deepEqual(await importSummary(pc.page), [
    ["파일에서 찾은 항목", "17개"],
    ["새로 넣을 항목", "10개"],
    ["보관함에 이미 있는 주소 (넣지 않음)", "2개"],
    ["파일 안에서 겹치는 주소 (하나만 넣음)", "1개"],
    ["웹 주소가 아닌 것 (넣지 않음)", "4개"],
    ["새로 만들 폴더", "15개"],
    ["이름이 너무 길어 줄일 폴더", "1개"],
  ]);
  // '즐겨찾기 모음' 폴더를 풀지 고를 수 있다 (기본은 풀지 않는다). 고르면 만들 폴더의 수가 바로 바뀐다.
  assert.equal(await pc.page.isVisible("#importUnwrapField"), true);
  assert.equal(await pc.page.isChecked("#importUnwrap"), false);
  assert.equal(await pc.page.textContent("#importUnwrapLabel"), "'즐겨찾기 모음' 폴더를 풀어 그 안의 폴더를 맨 위에 두기");
  await pc.page.check("#importUnwrap");
  assert.deepEqual((await importSummary(pc.page))[5], ["새로 만들 폴더", "14개"]);
  await pc.page.fill("#importPrefix", "옮긴 것");
  assert.deepEqual((await importSummary(pc.page))[5], ["새로 만들 폴더", "15개"]);
  await pc.page.uncheck("#importUnwrap");
  assert.deepEqual((await importSummary(pc.page))[5], ["새로 만들 폴더", "16개"]);
  await pc.page.fill("#importPrefix", "");
  assert.deepEqual((await importSummary(pc.page))[5], ["새로 만들 폴더", "15개"]);
  await pc.page.screenshot({ path: OUT + "desktop-import-edge.png" });

  // 기기에 적지 못하면(저장 공간이 가득 찼을 때) 창을 닫지 않고 창 안에 알린다. 반만 들어가는 일도 없다.
  assert.equal(await pc.page.isHidden("#importError"), true);
  await failLocalWrites(pc.page, async () => {
    await pc.page.click("#importConfirm");
    await pc.page.waitForSelector("#importError:not([hidden])");
  });
  assert.equal(await pc.page.textContent("#importError"), "기기에 저장하지 못했습니다. 저장 공간을 확인해 주세요.");
  assert.equal(await pc.page.isVisible("#importDialog[open]"), true, "창은 그대로 떠 있다");
  assert.equal(await pc.page.isEnabled("#importConfirm"), true, "다시 누를 수 있다");
  assert.equal(await pc.page.textContent("#listCount"), "1개", "하나도 들어가지 않았다");
  assert.doesNotMatch(await pc.page.textContent("#toasts"), /저장하지 못했습니다/, "창에 가려 보이지 않는 아래쪽 알림으로 알리지 않는다");
  await pc.page.screenshot({ path: OUT + "desktop-import-failed.png" });

  // 다시 누르면 들어간다
  await pc.page.click("#importConfirm");
  await closed(pc.page, "importDialog");
  await closed(pc.page, "settingsDialog");
  assert.match(await pc.page.textContent("#toasts"), /10개를 가져오고, 폴더 15개를 만들었습니다/);
  await pc.page.waitForFunction(() => document.querySelector("#listCount").textContent === "11개");

  // 폴더 나무: Edge 에 있던 모양 그대로다. 빈 폴더도 있고, 이름의 빗금은 '-' 로 바뀌었고, 너무 긴 경로는 200자에서 잘렸다.
  const long = LONG_NAMES.map((_, n) => "즐겨찾기 모음/" + LONG_NAMES.slice(0, n + 1).join("/"));
  const cut = long[3] + "/5단계 마마마마";
  assert.equal(Array.from(cut).length, 200);
  const tree = [
    "기타의 빈 폴더",
    "쇼핑",
    "즐겨찾기 모음",
    ...long.slice(0, 4),
    cut,
    "즐겨찾기 모음/개발",
    "즐겨찾기 모음/개발/빈 폴더",
    "즐겨찾기 모음/개발/웹",
    "즐겨찾기 모음/개발/웹/깊은 곳",
    "즐겨찾기 모음/개발/웹/깊은 곳/더 깊은 곳",
    "즐겨찾기 모음/읽을거리-나중에",
    `즐겨찾기 모음/Q&A <모음> 'x' "y"`,
  ];
  await openFolders(pc.page);
  const shown = await managed(pc.page);
  assert.deepEqual([...shown].sort(), [...tree].sort());
  // 폴더의 순서는 파일의 순서가 아니라 가나다순이다 (파일에는 즐겨찾기 모음, 쇼핑, 기타의 빈 폴더 순으로 적혀 있다)
  assert.deepEqual(shown.filter((path) => !path.includes("/")), ["기타의 빈 폴더", "쇼핑", "즐겨찾기 모음"]);
  await pc.page.screenshot({ path: OUT + "desktop-import-edge-folders.png" });
  await closeFolders(pc.page);

  // 서버: 링크마다 제 폴더에 들어 있고, Edge 에 저장한 날짜가 남아 있다
  const saved = await waitRowsWith(user, "title, folder, url, created_at, source", (r) => r.length === 11, "가져온 항목이 서버에");
  assert.deepEqual(
    Object.fromEntries(saved.map((row) => [row.title, row.folder])),
    {
      "이미 있던 네이버": "",
      "MDN Web Docs": "즐겨찾기 모음/개발",
      [`React – 'Hooks' & "State" <가이드>`]: "즐겨찾기 모음/개발",
      "CSS 그리드": "즐겨찾기 모음/개발/웹",
      "아주 깊이 든 글": "즐겨찾기 모음/개발/웹/깊은 곳/더 깊은 곳",
      "개구리 - 위키백과": "즐겨찾기 모음/읽을거리-나중에",
      "스택 오버플로": `즐겨찾기 모음/Q&A <모음> 'x' "y"`,
      "경로가 한도에 드는 글": long[3],
      "경로가 넘치는 글": cut,
      "기타에 그냥 둔 글": "",
      장바구니: "쇼핑",
    },
  );
  const mdn = saved.find((row) => row.title === "MDN Web Docs");
  assert.deepEqual([mdn.url, mdn.created_at.toISOString(), mdn.source], ["https://developer.mozilla.org/ko/", "2023-03-28T10:40:10.000Z", "import"]);
  assert.ok(!saved.some((row) => /^(edge|javascript|file|ftp):/.test(row.url)), "웹 주소가 아닌 것은 들어가지 않는다");
  const folders = await waitFolders(user, (list) => list.length === 15, "폴더 목록이 서버에");
  assert.deepEqual(livePaths(folders), [...tree].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  await phase(pc.page, "idle");
  assert.equal(await pc.page.isHidden("#banner"), true, "올리다 생긴 문제가 없다");

  // 왼쪽 메뉴에서 폴더를 눌러 들어가 본다. 빈 폴더는 비어 있다.
  await pc.page.click('#navFolders [data-toggle="즐겨찾기 모음"]');
  await pc.page.click('#navFolders [data-toggle="즐겨찾기 모음/개발"]');
  await pc.page.click('#navFolders [data-folder="즐겨찾기 모음/개발"]');
  await waitTitles(pc.page, ["아주 깊이 든 글", "CSS 그리드", `React – 'Hooks' & "State" <가이드>`, "MDN Web Docs"], "개발 폴더와 그 아래 폴더의 것 (Edge 에 저장한 날짜의 최근 순)");
  await pc.page.click('#navFolders [data-folder="즐겨찾기 모음/개발/빈 폴더"]');
  await waitTitles(pc.page, []);
  assert.equal(await pc.page.textContent("#listTitle"), "즐겨찾기 모음 / 개발 / 빈 폴더");

  // 다른 기기(휴대폰)에도 같은 폴더와 링크가 보인다
  const phone = await device({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
  await login(phone.page, user);
  await phone.page.waitForFunction(() => document.querySelector("#listCount").textContent === "11개");
  await openFolders(phone.page);
  assert.deepEqual(await managed(phone.page), shown);
  await closeFolders(phone.page);
  await phone.page.click("#navToggle");
  await phone.page.waitForSelector("#sidebar.open");
  await phone.page.click('#navFolders [data-toggle="즐겨찾기 모음"]');
  await phone.page.click('#navFolders [data-toggle="즐겨찾기 모음/개발"]');
  await phone.page.click('#navFolders [data-folder="즐겨찾기 모음/개발/웹"]');
  await waitTitles(phone.page, ["아주 깊이 든 글", "CSS 그리드"]);
  await phone.context.close();

  // 같은 파일을 다시 고르면 넣을 링크는 없다. 폴더도 이미 있어 할 일이 없으므로 '가져오기'를 누를 수 없다.
  await pc.page.click('#navViews [data-view="all"]');
  await pickImportFile(pc.page, "favorites_12_28_26.html", edgeSample());
  assert.deepEqual(await importSummary(pc.page), [
    ["파일에서 찾은 항목", "17개"],
    ["새로 넣을 항목", "0개"],
    ["보관함에 이미 있는 주소 (넣지 않음)", "13개"],
    ["웹 주소가 아닌 것 (넣지 않음)", "4개"],
    ["새로 만들 폴더", "0개"],
    ["이름이 너무 길어 줄일 폴더", "1개"],
  ]);
  assert.equal(await pc.page.isDisabled("#importConfirm"), true);

  // '즐겨찾기 모음'을 풀고 다른 폴더 아래에 넣기로 하면, 링크 없이 폴더만 새로 만든다
  await pc.page.check("#importUnwrap");
  await pc.page.fill("#importPrefix", "다시");
  assert.deepEqual((await importSummary(pc.page))[4], ["새로 만들 폴더", "15개"]);
  assert.equal(await pc.page.isDisabled("#importConfirm"), false);
  await pc.page.click("#importConfirm");
  await closed(pc.page, "importDialog");
  assert.match(await pc.page.textContent("#toasts"), /폴더 15개를 만들었습니다/);
  const all = await waitFolders(user, (list) => list.length === 30, "새 폴더들이 서버에");
  const again = livePaths(all).filter((path) => path === "다시" || path.startsWith("다시/"));
  assert.equal(again.length, 15);
  assert.ok(again.includes("다시/개발/빈 폴더") && again.includes("다시/기타의 빈 폴더") && again.includes("다시/읽을거리-나중에"));
  assert.ok(!again.some((path) => path.includes("즐겨찾기 모음")), "풀기로 한 폴더는 만들지 않는다");
  assert.equal((await rows(user)).length, 11, "링크는 늘지 않는다");
  await pc.context.close();
});

test("Edge 즐겨찾기 5,000개: 가져오기 창이 금방 뜨고, 나눠 올려 서버와 다른 기기에 모두 들어간다", async () => {
  const user = freshUser();
  const pc = await device();
  await login(pc.page, user);
  await phase(pc.page, "idle");
  const text = edgeLarge({ total: 5000, folders: 50 });
  const cdp = await pc.context.newCDPSession(pc.page);
  await cdp.send("Performance.enable");
  const heap = async () => {
    const { metrics } = await cdp.send("Performance.getMetrics");
    return Math.round(metrics.find((m) => m.name === "JSHeapUsedSize").value / 1e6);
  };
  const heapBefore = await heap();

  // 파일을 고른 뒤 가져오기 창이 뜨기까지
  let started = Date.now();
  await pickImportFile(pc.page, "favorites_12_28_26.html", text);
  const opened = Date.now() - started;
  assert.deepEqual(await importSummary(pc.page), [
    ["파일에서 찾은 항목", "5,000개"],
    ["새로 넣을 항목", "5,000개"],
    ["보관함에 이미 있는 주소 (넣지 않음)", "0개"],
    ["웹 주소가 아닌 것 (넣지 않음)", "0개"],
    ["새로 만들 폴더", "61개"],
  ]);
  // '넣을 폴더'에 글자를 넣을 때마다 숫자를 다시 적어도 버벅이지 않는다
  started = Date.now();
  await pc.page.type("#importPrefix", "Edge 에서 옮긴 것");
  assert.deepEqual((await importSummary(pc.page))[4], ["새로 만들 폴더", "62개"]);
  const typed = Date.now() - started;
  await pc.page.fill("#importPrefix", "");

  // '가져오기'를 누른 뒤 이 기기에 적고 목록에 보이기까지
  server.state.log.length = 0;
  started = Date.now();
  await pc.page.click("#importConfirm");
  await closed(pc.page, "importDialog");
  await pc.page.waitForFunction(() => document.querySelector("#listCount").textContent === "5,000개", null, { timeout: 60000 });
  const written = Date.now() - started;
  const heapAfter = await heap();
  assert.match(await pc.page.textContent("#toasts"), /5,000개를 가져오고, 폴더 61개를 만들었습니다/);

  // 서버에 모두 올라가기까지. 100개씩 나눠 올린다.
  const total = async () => Number((await db.pool.query("select count(*) from public.storage_items where user_id = $1", [user.id])).rows[0].count);
  const until = Date.now() + 120000;
  while ((await total()) < 5000 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 250));
  const pushed = Date.now() - started;
  assert.equal(await total(), 5000, "모두 서버에 올라갔다");
  await phase(pc.page, "idle", 120000);
  const synced = Date.now() - started;
  const pushes = server.state.log.filter((line) => line.startsWith("POST /rest/v1/storage_items")).length;
  assert.equal(pushes, 50, "100개씩 50번에 나눠 올린다");
  assert.equal(await pc.page.isHidden("#banner"), true, "올리다 생긴 문제가 없다");
  await waitFolders(user, (list) => list.length === 61 && list.every((row) => !row.deleted), "폴더 목록이 서버에");
  const sample = (await db.pool.query("select title, folder, url from public.storage_items where user_id = $1 and title = $2", [user.id, "글 00001 & 제목"])).rows;
  assert.deepEqual(sample, [{ title: "글 00001 & 제목", folder: "즐겨찾기 모음/묶음 01/하위", url: "https://site0.example.com/page/1?ref=edge&n=1" }]);
  await pc.page.click("#settingsButton");
  assert.equal(await pc.page.isHidden("#settingsSyncDetail"), true, "올릴 것도, 올리지 못한 것도 남지 않았다");
  await pc.page.click("#settingsDialog [data-close]");
  await closed(pc.page, "settingsDialog");

  // 다른 기기가 모두 받는다
  const other = await device();
  started = Date.now();
  await login(other.page, user);
  await other.page.waitForFunction(() => document.querySelector("#listCount").textContent === "5,000개", null, { timeout: 60000 });
  const received = Date.now() - started;
  await openFolders(other.page);
  assert.equal((await managed(other.page)).length, 61);
  await closeFolders(other.page);
  console.log(
    `      5,000개 가져오기: 파일 ${(text.length / 1e6).toFixed(1)}MB, 창이 뜨기까지 ${opened}ms, 폴더 이름 치기 ${typed}ms, 기기에 적고 보이기까지 ${written}ms, ` +
      `서버에 다 올라가기까지 ${pushed}ms (맞추기가 끝나기까지 ${synced}ms, 올리기 ${pushes}번), 다른 기기가 받기까지 ${received}ms, 기억 공간 ${heapBefore}MB → ${heapAfter}MB`,
  );
  assert.ok(opened < 10000, `가져오기 창이 뜨기까지 ${opened}ms`);
  assert.ok(typed < 10000, `폴더 이름 치기 ${typed}ms`);
  assert.ok(written < 30000, `기기에 적기까지 ${written}ms`);
  assert.ok(heapAfter < 600, `기억 공간 ${heapAfter}MB`);
  await pc.context.close();
  await other.context.close();
});

test("화면 모양: 휴대폰, 태블릿, 어두운 화면", async () => {
  const user = freshUser();
  const desktop = await device();
  await login(desktop.page, user);
  const samples = [
    { url: "react.dev/learn", title: "React 배우기", folder: "개발/웹", tags: "React, 프런트엔드", reading: true },
    { url: "https://ko.wikipedia.org/wiki/개구리", title: "개구리 - 위키백과, 우리 모두의 백과사전", folder: "자연", note: "양서류 정리할 때 참고" },
    { url: "https://web.dev/articles/css-grid", title: "", folder: "개발/웹/CSS", tags: "CSS" },
    { url: "https://www.example.com/아주/긴/제목", title: "제목이 아주 길어서 두 줄로 넘어가는 경우에 목록이 어떻게 보이는지 확인하기 위한 항목입니다 정말 길게 써 봅니다", tags: "긴글, 시험, 확인, 여러개, 태그가많은경우" },
    { url: "https://news.example.org/2026/12/27/a-very-long-path-segment-without-any-spaces-to-test-wrapping-behaviour", title: "", note: "주소만 있는 항목" },
  ];
  for (const sample of samples) await add(desktop.page, sample);
  await waitRows(user, (r) => r.length === samples.length, "견본이 서버에");
  await desktop.page.waitForTimeout(5500);
  await desktop.page.mouse.move(640, 800);
  await desktop.page.screenshot({ path: OUT + "desktop-light.png" });

  await desktop.page.click("#selectButton");
  await desktop.page.click("#list .item:nth-child(1)");
  await desktop.page.click("#list .item:nth-child(3)");
  await desktop.page.mouse.move(640, 700);
  await desktop.page.waitForTimeout(300);
  await desktop.page.screenshot({ path: OUT + "desktop-select.png" });
  await desktop.page.click("#bulkDone");
  await desktop.context.close();

  const dark = await device({ colorScheme: "dark" });
  await login(dark.page, user);
  await dark.page.waitForFunction(() => document.querySelectorAll("#list .item").length === 5);
  await dark.page.screenshot({ path: OUT + "desktop-dark.png" });
  await dark.page.click('#list [data-act="edit"]');
  await dark.page.screenshot({ path: OUT + "desktop-dark-editor.png" });
  await dark.page.click("#editorDialog [data-close]");
  await closed(dark.page, "editorDialog");
  await openFolders(dark.page);
  await dark.page.click("#foldersTree .fm-item .fm-row");
  await dark.page.waitForSelector("#foldersActions:not([hidden])");
  await dark.page.screenshot({ path: OUT + "desktop-dark-folders.png" });
  await closeFolders(dark.page);
  await dark.context.close();

  const phone = await device({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
  await login(phone.page, user);
  await phone.page.waitForFunction(() => document.querySelectorAll("#list .item").length === 5);
  await phone.page.screenshot({ path: OUT + "phone-list.png" });
  const overflow = await phone.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.equal(overflow, 0, "휴대폰에서 가로로 넘치지 않는다");
  await phone.page.click("#navToggle");
  await phone.page.waitForSelector("#sidebar.open");
  await phone.page.waitForTimeout(400);
  await phone.page.screenshot({ path: OUT + "phone-nav.png" });
  await phone.page.click('#navViews [data-view="reading"]');
  await waitTitles(phone.page, ["React 배우기"]);
  assert.equal(await phone.page.evaluate(() => document.querySelector("#sidebar").classList.contains("open")), false);
  await phone.page.click("#fab");
  await phone.page.waitForSelector("#editorDialog[open]");
  assert.equal(await phone.page.isChecked("#editorReading"), true, "읽을거리 화면에서 추가하면 읽을거리로 표시된다");
  await phone.page.screenshot({ path: OUT + "phone-editor.png" });
  await phone.page.click("#editorDialog [data-close]");
  await phone.page.click("#settingsButton");
  await phone.page.screenshot({ path: OUT + "phone-settings.png" });
  await phone.page.click("#settingsDialog [data-close]");
  await phone.page.click("#navToggle");
  await phone.page.click('#navViews [data-view="all"]');
  await phone.page.click("#selectButton");
  await phone.page.click("#list .item:nth-child(2)");
  await phone.page.waitForTimeout(300);
  await phone.page.screenshot({ path: OUT + "phone-select.png" });
  await assertBulkButtonsVisible(phone.page, 412, 915);

  // '뒤로'(시험에서는 Esc)를 누르면 앱이 닫히지 않고 선택 상태와 메뉴만 닫힌다
  await phone.page.keyboard.press("Escape");
  await phone.page.waitForSelector("#bulkBar", { state: "hidden" });
  assert.equal(await phone.page.textContent("#selectButton"), "선택");
  await phone.page.click("#navToggle");
  await phone.page.waitForSelector("#sidebar.open");
  await phone.page.keyboard.press("Escape");
  await phone.page.waitForFunction(() => !document.querySelector("#sidebar").classList.contains("open"));
  await phone.context.close();

  // 폭이 더 좁은 휴대폰
  const small = await device({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true });
  await login(small.page, user);
  await small.page.waitForFunction(() => document.querySelectorAll("#list .item").length === 5);
  assert.equal(await small.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0, "좁은 휴대폰에서도 가로로 넘치지 않는다");
  await small.page.click("#selectButton");
  await small.page.click("#list .item:nth-child(1)");
  await small.page.waitForTimeout(300);
  await small.page.screenshot({ path: OUT + "phone-small-select.png" });
  await assertBulkButtonsVisible(small.page, 360, 740);
  await small.context.close();

  const tablet = await device({ viewport: { width: 820, height: 1180 }, isMobile: true, hasTouch: true });
  await login(tablet.page, user);
  await tablet.page.waitForFunction(() => document.querySelectorAll("#list .item").length === 5);
  await tablet.page.screenshot({ path: OUT + "tablet-portrait.png" });
  await tablet.context.close();

  const wideTablet = await device({ viewport: { width: 1180, height: 820 }, isMobile: true, hasTouch: true });
  await login(wideTablet.page, user);
  await wideTablet.page.waitForFunction(() => document.querySelectorAll("#list .item").length === 5);
  await wideTablet.page.screenshot({ path: OUT + "tablet-landscape.png" });
  await wideTablet.context.close();
});

test("화면 모양: 휴지통 비우기와 Edge 가져오기 (휴대폰, 태블릿, 어두운 화면)", async () => {
  const user = freshUser();
  // 살아 있는 글 둘과, 지운 지 몇 시간 된 글 여섯
  await asUser(db.pool, user.id, (c) =>
    c.query(
      `insert into public.storage_items (id, url, title, created_at, edited_at, deleted_at)
       select gen_random_uuid(), 'https://example.com/trash/' || n,
              case when n = 2 then '제목이 아주 길어서 두 줄로 넘어가는 지운 항목입니다 휴지통에서 어떻게 보이는지 확인합니다' else '글 ' || n end,
              now() - (n || ' days')::interval, now() - (n || ' hours')::interval,
              case when n <= 6 then now() - (n || ' hours')::interval end
       from generate_series(1, 8) n`,
    ),
  );
  const screens = [
    { name: "phone", options: { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true } },
    { name: "phone-small", options: { viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true } },
    { name: "tablet", options: { viewport: { width: 820, height: 1180 }, isMobile: true, hasTouch: true } },
    { name: "desktop-dark", options: { colorScheme: "dark" } },
  ];
  for (const { name, options } of screens) {
    const { context, page } = await device(options);
    const { width, height } = page.viewportSize();
    const inside = async (selector) => {
      const box = await page.locator(selector).boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= height, `${name}: ${selector} 가 화면 안에 보인다: ${JSON.stringify(box)}`);
    };
    const fits = async (selector) =>
      assert.equal(await page.$eval(selector, (el) => el.scrollWidth - el.clientWidth), 0, `${name}: ${selector} 가 가로로 넘치지 않는다`);
    await login(page, user);
    await page.waitForFunction(() => document.querySelectorAll("#list .item").length === 2);

    // 휴지통: 비우는 단추, 확인 창, 골라서 완전히 지우기
    if (await page.isVisible("#navToggle")) await page.click("#navToggle");
    await page.click('#navTrash [data-view="trash"]');
    await page.waitForFunction(() => document.querySelectorAll("#list .item").length === 6);
    await page.waitForTimeout(400);
    await inside("#trashEmpty");
    await inside("#selectButton");
    await fits("html");
    await page.screenshot({ path: OUT + `${name}-trash.png` });
    await page.click("#trashEmpty");
    await page.waitForSelector("#askDialog[open]");
    assert.equal(await page.textContent("#askMessage"), "휴지통의 항목 6개를 완전히 지웁니다. 되돌릴 수 없습니다.");
    await inside("#askCancel");
    await inside("#askOk");
    await page.screenshot({ path: OUT + `${name}-trash-ask.png` });
    await page.click("#askCancel");
    await closed(page, "askDialog");
    await page.click("#selectButton");
    await page.click("#list .item:nth-child(1)");
    await page.click("#list .item:nth-child(2)");
    await page.waitForTimeout(300);
    for (const id of ["bulkAll", "bulkRestore", "bulkPurge", "bulkDone"]) await inside("#" + id);
    for (const id of ["bulkMove", "bulkReadOn", "bulkReadOff", "bulkDelete"]) assert.equal(await page.isHidden("#" + id), true, `${name}: 휴지통에서는 ${id} 가 없다`);
    await fits("html");
    await page.screenshot({ path: OUT + `${name}-trash-select.png` });
    await page.click("#bulkDone");
    await page.waitForSelector("#bulkBar", { state: "hidden" });

    // 설정의 Edge 안내와 가져오기 창
    await page.click("#settingsButton");
    await page.click("#edgeGuide summary");
    // 사람이 하듯 설정 창의 내용만 내려, 안내가 창의 위쪽에 오게 한다
    await page.$eval("#edgeGuide", (el) => {
      const body = el.closest(".dialog-body");
      body.scrollTop += el.getBoundingClientRect().top - body.getBoundingClientRect().top - 16;
    });
    await page.waitForTimeout(200);
    await fits("#settingsDialog .dialog-body");
    await inside("#edgeGuide ol");
    await page.screenshot({ path: OUT + `${name}-edge-guide.png` });
    await pickImportFile(page, "favorites_12_28_26.html", edgeSample());
    await fits("#importDialog .dialog-body");
    await inside("#importUnwrap");
    await inside("#importConfirm");
    await page.screenshot({ path: OUT + `${name}-import.png` });
    // 기기에 적지 못했을 때의 알림도 창 안에 들어온다
    await failLocalWrites(page, async () => {
      await page.click("#importConfirm");
      await page.waitForSelector("#importError:not([hidden])");
    });
    await fits("#importDialog .dialog-body");
    await inside("#importError");
    await inside("#importConfirm");
    await page.screenshot({ path: OUT + `${name}-import-failed.png` });
    await page.click("#importDialog footer [data-close]");
    await closed(page, "importDialog");
    await context.close();
  }
  assert.equal((await rows(user)).filter((row) => row.deleted).length, 6, "보기만 했다 (지운 것은 그대로다)");
});

test("시험하는 동안 브라우저가 알린 문제가 없다", () => {
  assert.deepEqual(problems, []);
});
