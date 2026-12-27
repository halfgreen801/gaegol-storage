// 실제 브라우저(Chromium)로 앱 전체를 써 보는 시험.
// 로그인 통로와 데이터 통로는 tests/e2e/server.js 가 흉내 내고, 데이터는 실제 PostgreSQL 에 들어간다.
//
// 쓰는 법: npm run test:e2e   (Playwright 와 PostgreSQL 이 있는 환경에서)

import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { asUser, createTestDatabase } from "../support/db.js";
import { startServer } from "./server.js";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = fileURLToPath(new URL("./output/", import.meta.url));

const USERS = Array.from({ length: 24 }, (_, n) => ({
  id: `00000000-0000-4000-8000-${String(n + 1).padStart(12, "0")}`,
  email: `user${n + 1}@example.com`,
  password: `password-${n + 1}`,
}));
let nextUser = 0;
const freshUser = () => USERS[nextUser++];

let db;
let server;
let browser;
const problems = [];

before(async () => {
  await mkdir(OUT, { recursive: true });
  db = await createTestDatabase();
  for (const user of USERS) await db.addUser(user.id, user.email);
  server = await startServer({ pool: db.pool, users: USERS });
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  await server?.close();
  await db?.drop();
});

// ------------------------------------------------------------ 도우미

async function device(options = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1, ...options });
  const page = await newPage(context);
  return { context, page };
}

async function newPage(context) {
  const page = await context.newPage();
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

async function add(page, fields) {
  const fab = await page.isVisible("#fab");
  await page.click(fab ? "#fab" : "#addButton");
  await page.waitForSelector("#editorDialog[open]");
  await page.fill("#editorUrl", fields.url);
  if (fields.title !== undefined) await page.fill("#editorItemTitle", fields.title);
  if (fields.folder !== undefined) await page.fill("#editorFolder", fields.folder);
  if (fields.tags !== undefined) await page.fill("#editorTags", fields.tags);
  if (fields.note !== undefined) await page.fill("#editorNote", fields.note);
  if (fields.reading) await page.check("#editorReading");
  await page.click("#editorSave");
  await closed(page, "editorDialog");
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

async function waitRows(user, predicate, message) {
  const until = Date.now() + 15000;
  let last = [];
  while (Date.now() < until) {
    last = await rows(user);
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  assert.fail(`${message}: ${JSON.stringify(last)}`);
}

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

  await add(page, { url: "react.dev/learn?utm_source=x", title: "React 배우기", folder: " 개발 / 웹 ", tags: "React, #프런트, react", note: "훅부터" });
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
  assert.deepEqual(await page.$$eval("#importSummary dd", (n) => n.map((x) => x.textContent)), ["5개", "3개", "1개", "1개"]);
  await page.fill("#importPrefix", "Edge");
  await page.click("#importConfirm");
  await closed(page, "importDialog");
  await closed(page, "settingsDialog");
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

  // 폴더 이름 바꾸기
  await page.click("#folderRenameButton");
  await page.fill("#askInput", "개발/웹");
  await page.click("#askOk");
  await page.waitForFunction(() => document.querySelector("#listTitle").textContent === "개발 / 웹");
  await waitTitles(page, ["CSS 그리드"]);
  await waitRows(user, (r) => r.some((x) => x.folder === "개발/웹"), "폴더 이름이 서버에");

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
  await page.click("#bulkMove");
  await page.fill("#askInput", "나중에");
  await page.click("#askOk");
  await waitRows(user, (r) => r.filter((x) => x.folder === "나중에").length === 2, "두 개가 폴더로");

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

  await page.click("#settingsButton");
  const [htmlFile] = await Promise.all([page.waitForEvent("download"), page.click("#exportHtmlButton")]);
  assert.match(htmlFile.suggestedFilename(), /^gaegol-storage-\d{4}-\d{2}-\d{2}\.html$/);
  const html = await readFile(await htmlFile.path(), "utf8");
  assert.match(html, /NETSCAPE-Bookmark-file-1/);
  assert.match(html, /<H3>개발<\/H3>/);
  assert.match(html, /HREF="https:\/\/example\.com\/a"[^>]*TAGS="a,b">따옴표 &quot;와&quot; &lt;꺾쇠&gt;<\/A>/);

  const [jsonFile] = await Promise.all([page.waitForEvent("download"), page.click("#exportJsonButton")]);
  const backupText = await readFile(await jsonFile.path(), "utf8");
  const backup = JSON.parse(backupText);
  assert.equal(backup.app, "gaegol-storage");
  assert.equal(backup.items.length, 2);
  await context.close();

  // 다른 계정(빈 보관함)에 백업을 넣는다
  const second = await device();
  await login(second.page, other);
  await phase(second.page, "idle");
  await second.page.setInputFiles("#importFile", { name: "backup.json", mimeType: "application/json", buffer: Buffer.from(backupText) });
  await second.page.waitForSelector("#importDialog[open]");
  assert.equal(await second.page.isHidden("#importPrefixField"), true);
  await second.page.click("#importConfirm");
  await closed(second.page, "importDialog");
  const restored = await waitRows(other, (r) => r.length === 2, "백업이 서버에");
  assert.deepEqual(restored.map((r) => [r.title, r.folder, r.tags, r.is_reading]), [
    ['따옴표 "와" <꺾쇠>', "개발/웹", ["a", "b"], true],
    ["둘째", "", [], false],
  ]);

  // 엉뚱한 파일
  await second.page.setInputFiles("#importFile", { name: "x.json", mimeType: "application/json", buffer: Buffer.from('{"app":"other"}') });
  await second.page.waitForSelector(".toast");
  assert.match(await second.page.textContent("#toasts"), /백업 파일이 아닙니다/);
  await second.context.close();
});

test("공유 메뉴나 저장 단추로 들어온 주소는 저장 창에 미리 들어가 있다", async () => {
  const user = freshUser();
  const { context, page } = await device();
  await login(page, user);
  await phase(page, "idle");

  // 주소와 제목이 따로 온 경우
  await page.goto(server.url + "/index.html?url=" + encodeURIComponent("https://example.com/shared?utm_medium=social") + "&title=" + encodeURIComponent("공유한 글"));
  await page.waitForSelector("#editorDialog[open]");
  assert.equal(await page.inputValue("#editorUrl"), "https://example.com/shared");
  assert.equal(await page.inputValue("#editorItemTitle"), "공유한 글");
  assert.equal(new URL(page.url()).search, "", "주소창의 꼬리표는 지운다");
  await page.click("#editorSave");
  await closed(page, "editorDialog");
  await waitRows(user, (r) => r.length === 1, "공유로 저장");

  // 안드로이드처럼 주소가 글 속에 섞여 온 경우
  await page.goto(server.url + "/?text=" + encodeURIComponent("이 글 보세요 https://example.com/in-text 추천!"));
  await page.waitForSelector("#editorDialog[open]");
  assert.equal(await page.inputValue("#editorUrl"), "https://example.com/in-text");
  assert.equal(await page.inputValue("#editorItemTitle"), "이 글 보세요 추천!");
  await page.click("#editorDialog [data-close]");

  // 이미 저장한 주소
  await page.goto(server.url + "/?url=" + encodeURIComponent("http://www.example.com/shared/"));
  await page.waitForSelector("#editorDialog[open]");
  assert.equal(await page.textContent("#editorTitle"), "즐겨찾기 고치기");
  assert.match(await page.textContent("#editorNotice"), /이미 저장한 주소/);
  await page.click("#editorDialog [data-close]");

  // 주소가 없는 글
  await page.goto(server.url + "/?text=" + encodeURIComponent("주소 없는 글"));
  await page.waitForSelector(".toast");
  assert.match(await page.textContent("#toasts"), /웹 주소를 찾지 못했습니다/);
  assert.equal(await page.isVisible("#editorDialog"), false);
  await context.close();

  // 로그인 전에 들어온 경우: 로그인한 뒤에 저장 창이 뜬다
  const fresh = await device();
  await fresh.page.goto(server.url + "/?url=" + encodeURIComponent("https://example.com/before-login") + "&title=" + encodeURIComponent("로그인 전 공유"));
  await fresh.page.waitForSelector("#loginView:not([hidden])");
  await fresh.page.fill("#loginEmail", user.email);
  await fresh.page.fill("#loginPassword", user.password);
  await fresh.page.click("#loginSubmit");
  await fresh.page.waitForSelector("#editorDialog[open]");
  assert.equal(await fresh.page.inputValue("#editorUrl"), "https://example.com/before-login");
  await fresh.context.close();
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
    await page.evaluate(() => {
      const key = "gaegol-storage-auth";
      const session = JSON.parse(localStorage.getItem(key));
      session.expires_at = Math.floor(Date.now() / 1000) - 60;
      localStorage.setItem(key, JSON.stringify(session));
    });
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
  const left = await page.evaluate(async (id) => {
    const names = (await indexedDB.databases()).map((d) => d.name);
    return { db: names.includes("gaegol-storage:" + id), auth: localStorage.getItem("gaegol-storage-auth"), last: localStorage.getItem("gaegol-storage:last-user") };
  }, user.id);
  assert.deepEqual(left, { db: false, auth: null, last: null });
  assert.equal((await rows(user)).length, 1);

  await page.reload();
  await page.waitForSelector("#loginView:not([hidden])");
  await page.fill("#loginEmail", user.email);
  await page.fill("#loginPassword", user.password);
  await page.click("#loginSubmit");
  await waitTitles(page, ["서버에 남을 글"]);
  await context.close();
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

test("시험하는 동안 브라우저가 알린 문제가 없다", () => {
  assert.deepEqual(problems, []);
});
