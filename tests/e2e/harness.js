// 브라우저 시험이 함께 쓰는 받침: 시험용 데이터베이스, 흉내 서버, 브라우저, 그리고 앱을 다루는 도우미들.
// tests/e2e/lock.test.js 와 tests/e2e/lock-timing.test.js 가 쓴다. (app.test.js 에는 같은 도우미가 그 파일 안에 따로 있다. 고칠 때는 양쪽을 함께 본다.)

import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { createTestDatabase } from "../support/db.js";
import { startServer } from "./server.js";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

export const OUT = fileURLToPath(new URL("./output/", import.meta.url));

// 사람에게 보여 줄 선명한 그림이 필요할 때만 SHOT_SCALE=2 로 돌린다 (평소에는 1).
const SHOT_SCALE = Number(process.env.SHOT_SCALE) || 1;

/**
 * 시험 받침을 만든다.
 *   users: 시험용 계정의 수 (시험마다 새 계정을 쓴다)
 *   firstUser: 계정 번호의 시작 (다른 시험 파일과 겹치지 않아도 된다. 데이터베이스가 따로다.)
 * 결과: 아래의 것들. 끝나면 close() 를 부른다.
 */
export async function startHarness({ users: userCount = 40 } = {}) {
  await mkdir(OUT, { recursive: true });
  const users = Array.from({ length: userCount }, (_, n) => ({
    id: `00000000-0000-4000-8000-${String(n + 1).padStart(12, "0")}`,
    email: `lock${n + 1}@example.com`,
    password: `password-${n + 1}`,
  }));
  let nextUser = 0;
  const freshUser = () => {
    // 시험을 늘리다 계정이 모자라면 엉뚱한 곳에서 실패하므로, 여기서 바로 알린다
    if (nextUser >= users.length) throw new Error("시험용 계정이 모자랍니다. startHarness 의 users 를 늘려 주세요.");
    return users[nextUser++];
  };

  const db = await createTestDatabase();
  for (const user of users) await db.addUser(user.id, user.email);
  const server = await startServer({ pool: db.pool, users });
  const browser = await chromium.launch();
  const problems = [];
  const extras = []; // 따로 띄운 서버와 데이터베이스 (끝날 때 함께 닫는다)

  /** 같은 데이터베이스와 계정으로, 앱 설정만 다른 서버를 하나 더 띄운다 (예: { lockIdleMs: 3000 }) */
  async function serve(config) {
    const other = await startServer({ pool: db.pool, users, config });
    extras.push(() => other.close());
    return other;
  }

  /** 데이터베이스까지 따로인 서버를 띄운다. withSchema: 'v1' 이면 옛 SQL 만 실행한 서버다. */
  async function serveApart({ withSchema = true, config = {} } = {}) {
    const otherDb = await createTestDatabase({ withSchema });
    for (const user of users) await otherDb.addUser(user.id, user.email);
    const other = await startServer({ pool: otherDb.pool, users, config });
    extras.push(async () => {
      await other.close();
      await otherDb.drop();
    });
    return { server: other, db: otherDb };
  }

  async function close() {
    await browser.close();
    for (const end of extras) await end();
    await server.close();
    await db.drop();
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

  const newPage = async (context) => track(await context.newPage());

  async function device(options = {}) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: SHOT_SCALE, ...options });
    const page = await newPage(context);
    return { context, page };
  }

  async function login(page, user, base = server.url) {
    await page.goto(base + "/");
    await page.waitForSelector("#loginView:not([hidden])");
    await page.fill("#loginEmail", user.email);
    await page.fill("#loginPassword", user.password);
    await page.click("#loginSubmit");
    await page.waitForSelector("#appView:not([hidden])");
  }

  async function rows(user, columns = "title, folder, deleted_at is not null as deleted, url", pool = db.pool) {
    const result = await pool.query(`select ${columns} from public.storage_items where user_id = $1 order by created_at, title`, [user.id]);
    return result.rows;
  }

  /** 서버의 잠금 줄: [{ kind, path, secret, deleted }] 종류와 경로의 글자 순 */
  async function lockRows(user, pool = db.pool) {
    const result = await pool.query(
      "select kind, path, secret, deleted_at is not null as deleted from public.storage_locks where user_id = $1",
      [user.id],
    );
    return result.rows.sort((a, b) => (a.kind + a.path < b.kind + b.path ? -1 : 1));
  }

  /** 서버에 살아 있는 잠근 폴더의 경로들 */
  const lockedPaths = async (user, pool = db.pool) =>
    (await lockRows(user, pool)).filter((row) => row.kind === "folder" && !row.deleted).map((row) => row.path);

  /** 값이 조건에 맞을 때까지 다시 읽는다 */
  async function until(read, predicate, message, timeout = 15000) {
    const end = Date.now() + timeout;
    let last;
    for (;;) {
      last = await read();
      if (predicate(last)) return last;
      if (Date.now() > end) assert.fail(`${message}: ${JSON.stringify(last)}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }

  /**
   * 저장 창(밖에서 들어온 저장 요청)을 작은 새 창으로 띄운다. 즐겨찾기 막대의 저장 단추가 하는 것과 같다
   * (앱 주소 뒤에 저장할 주소와 제목을 붙여 연다). opener: 같은 브라우저에 이미 열려 있는 아무 창.
   */
  async function openQuick(context, opener, { url, title = "" }, base = server.url) {
    const target = `${base}/?url=${encodeURIComponent(url)}&title=${encodeURIComponent(title)}`;
    const [popup] = await Promise.all([
      context.waitForEvent("page"),
      opener.evaluate((href) => {
        window.open(href, "_blank", "width=540,height=720");
      }, target),
    ]);
    return track(popup);
  }

  return { db, server, browser, problems, users, freshUser, serve, serveApart, close, track, newPage, device, login, rows, lockRows, lockedPaths, until, openQuick };
}

// ------------------------------------------------------------ 앱을 다루는 도우미 (받침과 상관없이 쓴다)

export const phase = (page, name, timeout = 15000) => page.waitForSelector(`#syncButton[data-phase="${name}"]`, { timeout });
/**
 * 그 창이 닫히기를 기다린다. 창은 '닫혔다'는 알림(close)을 받은 뒤에 제 내용을 비우는데, 그 알림은 닫힌 바로 뒤에 따로 온다.
 * 닫힌 창에 남은 것이 없는지 보는 시험이 그 틈에 걸리지 않도록, 알림이 지나갈 틈을 준다.
 */
export async function closed(page, id) {
  await page.waitForSelector(`#${id}:not([open])`, { state: "attached" });
  await page.evaluate(() => new Promise((resolve) => setTimeout(() => setTimeout(resolve, 0), 0)));
}
export const titles = (page) => page.$$eval("#list .item-title", (nodes) => nodes.map((n) => n.textContent));

/** 목록에 그 제목들이 (순서와 상관없이) 보이기를 기다린다 */
export async function waitTitleSet(page, expected, message) {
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
export const itemRow = (title) => `#list .item:has(.item-title:text-is("${title}"))`;

/** 알림(화면 아래쪽)에 그 글이 뜨기를 기다린다 */
export const waitToast = (page, text) =>
  page.waitForFunction((want) => document.querySelector("#toasts").textContent.includes(want), text, { timeout: 15000 });

/**
 * 편집 창의 폴더 고르는 칸에서 폴더를 고른다.
 * 아직 없는 폴더는 사용자가 하듯 '새 폴더' 단추로 윗단계부터 만든다.
 */
export async function chooseFolder(page, path) {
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

/** 편집 창을 열어 칸을 채운다 (저장은 누르지 않는다) */
export async function startAdding(page, fields) {
  const fab = await page.isVisible("#fab");
  await page.click(fab ? "#fab" : "#addButton");
  await page.waitForSelector("#editorDialog[open]");
  await page.fill("#editorUrl", fields.url);
  if (fields.title !== undefined) await page.fill("#editorItemTitle", fields.title);
  if (fields.folder !== undefined) await chooseFolder(page, fields.folder);
  if (fields.tags !== undefined) await page.fill("#editorTags", fields.tags);
  if (fields.note !== undefined) await page.fill("#editorNote", fields.note);
  if (fields.reading) await page.check("#editorReading");
}

export async function add(page, fields) {
  await startAdding(page, fields);
  await page.click("#editorSave");
  await closed(page, "editorDialog");
}

export async function syncNow(page) {
  await page.click("#settingsButton");
  await page.click("#syncNowButton");
  await page.click("#settingsDialog [data-close]");
  await closed(page, "settingsDialog");
}

// ---- 폴더 관리 창

export async function openFolders(page) {
  if (await page.isVisible("#navToggle")) await page.click("#navToggle");
  await page.click("#folderManageButton");
  await page.waitForSelector("#foldersDialog[open]");
}

export async function closeFolders(page) {
  await page.click("#foldersDialog [data-close]");
  await closed(page, "foldersDialog");
}

/** 폴더 관리 창에 보이는 폴더들: 위에서부터 ["개발", "개발/웹", …] */
export const managed = (page) => page.$$eval("#foldersTree .fm-item", (nodes) => nodes.map((n) => n.dataset.path));

/** 폴더 관리 창의 알림 글 (없으면 빈 글자) */
export const folderNotice = (page) => page.$eval("#foldersNotice", (node) => (node.hidden ? "" : node.textContent));

/** 폴더 관리 창의 알림에 그 글이 뜨기를 기다린다 */
export const waitFolderNotice = (page, text) =>
  page.waitForFunction(
    (want) => {
      const node = document.querySelector("#foldersNotice");
      return !node.hidden && node.textContent.includes(want);
    },
    text,
    { timeout: 15000 },
  );

/** 왼쪽 메뉴에 지금 보이는 폴더들: [{ name, icon('folder'|'lock'|'unlock'), count(숫자 글자. 없으면 null) }] */
export const navFolders = (page) =>
  page.$$eval("#navFolders .nav-item", (nodes) =>
    nodes.map((n) => ({
      name: n.querySelector(".nav-label").textContent,
      icon: n.querySelector("use").getAttribute("href").replace("#i-", ""),
      count: n.querySelector(".nav-count")?.textContent ?? null,
    })),
  );

/** 폴더 관리 창에서 폴더를 눌러 고른다 */
export async function pickFolder(page, path) {
  const picked = await page.evaluate(() => document.querySelector("#foldersTree .fm-item.selected")?.dataset.path ?? null);
  if (picked === path) return;
  await page.locator(`#foldersTree .fm-item[data-path="${path}"] .fm-row`).click();
  await page.waitForFunction((want) => document.querySelector("#foldersTree .fm-item.selected")?.dataset.path === want, path);
}

/** 폴더 관리 창에서 폴더를 고른 뒤 아래쪽의 단추를 누른다. act: rename | move | child | up | down | delete | lock | unlock | open */
export async function folderAct(page, path, act) {
  await pickFolder(page, path);
  await page.click(`#foldersActions [data-act="${act}"]`);
}

/** 폴더 관리 창에서 새 폴더를 만든다. parent 를 주면 그 폴더 아래에 만든다. */
export async function makeFolder(page, name, parent = "") {
  if (parent) await folderAct(page, parent, "child");
  else await page.click("#foldersNew");
  await page.waitForSelector("#askDialog[open]");
  await page.fill("#askInput", name);
  await page.click("#askOk");
  await closed(page, "askDialog");
}

// ---- 폴더 잠금

/** 번호를 누르는 창이 그 제목으로 떠 있기를 기다린다 */
export const pinOpen = (page, title) =>
  page.waitForFunction(
    (want) => {
      const dialog = document.querySelector("#pinDialog");
      return dialog.open && (!want || document.querySelector("#pinTitle").textContent === want);
    },
    title ?? "",
    { timeout: 15000 },
  );

/** 번호를 누르는 창에 찍힌 점의 수 */
export const pinDots = (page) => page.$$eval("#pinDots .pin-dot", (nodes) => nodes.length);

/** 번호를 누르는 창의 알림 글 (없으면 빈 글자) */
export const pinError = (page) => page.$eval("#pinError", (node) => (node.hidden ? "" : node.textContent));

/** 화면의 숫자 단추로 숫자를 누르고 '확인'을 누른다 */
export async function pressPin(page, digits) {
  for (const digit of digits) await page.click(`#pinPad [data-key="${digit}"]`);
  await page.click('#pinPad [data-key="Enter"]');
}

/** 자판으로 숫자를 치고 엔터를 누른다 */
export async function typePin(page, digits) {
  await page.keyboard.type(digits);
  await page.keyboard.press("Enter");
}

/** 번호를 누르는 창에 그 알림이 뜨기를 기다린다 (틀렸을 때) */
export const waitPinError = (page, text) =>
  page.waitForFunction(
    (want) => {
      const node = document.querySelector("#pinError");
      return !node.hidden && node.textContent.includes(want);
    },
    text,
    { timeout: 20000 },
  );

/** 새 폴더 비밀번호를 정하는 두 번의 물음에 같은 숫자를 넣는다 */
export async function enterNewPin(page, pin, title = "") {
  await pinOpen(page, title);
  await page.waitForSelector("#pinCaution:not([hidden])");
  await typePin(page, pin);
  // 두 번째 물음: 주의 한 줄이 없는 창
  await page.waitForFunction(() => document.querySelector("#pinDialog").open && document.querySelector("#pinCaution").hidden);
  await typePin(page, pin);
  await closed(page, "pinDialog");
}

/**
 * 폴더 관리 창에서 그 폴더에 잠금을 건다. pin 을 주면 폴더 비밀번호를 처음 정하는 것이다 (두 번 넣는다).
 * 폴더 관리 창은 열어 둔 채로 돌아온다.
 */
export async function lockFolder(page, path, pin = "") {
  await openFolders(page);
  await folderAct(page, path, "lock");
  if (pin) await enterNewPin(page, pin, "폴더 비밀번호 정하기");
  await waitFolderNotice(page, "폴더를 잠갔습니다");
}

/** 잠금 열기: 번호를 누르는 창이 떠 있을 때 숫자를 넣어 연다 */
export async function enterPin(page, pin) {
  await pinOpen(page);
  await typePin(page, pin);
  await closed(page, "pinDialog");
}

/** 왼쪽 메뉴에서 닫힌 문을 눌러 잠금을 연다 */
export async function openDoor(page, name, pin) {
  if (await page.isVisible("#navToggle")) await page.click("#navToggle");
  await page.click(`#navFolders .nav-item:has(.nav-label:text-is("${name}"))`);
  await enterPin(page, pin);
  await page.waitForSelector("#lockOpenRow:not([hidden])", { state: "attached" });
}

/** 왼쪽 메뉴의 '지금 잠그기' */
export async function lockNow(page) {
  if (await page.isVisible("#navToggle")) await page.click("#navToggle");
  await page.click("#lockNowButton");
  await page.waitForSelector("#lockOpenRow[hidden]", { state: "attached" });
}

/**
 * 폴더 잠금의 단추를 누른 뒤 무엇으로 답했는지 기다려 돌려준다: 창이 떴으면 { dialog: 그 창의 id, notice: "" },
 * 알림 칸(selector)에 글이 떴으면 { dialog: "", notice: 그 글 }. '서버와 맞추는 중…'은 답이 아니므로 지나가기를 기다린다.
 */
export async function answerOf(page, selector) {
  const handle = await page.waitForFunction(
    (where) => {
      for (const id of ["pinDialog", "askDialog", "accountDialog"]) if (document.getElementById(id).open) return { dialog: id, notice: "" };
      const node = document.querySelector(where);
      const text = node.hidden ? "" : node.textContent;
      return text && text !== "서버와 맞추는 중…" ? { dialog: "", notice: text } : null;
    },
    selector,
    { timeout: 15000 },
  );
  return handle.jsonValue();
}

/** 그 알림 칸에 앞으로 뜨는 글을 모두 적어 둔다 (잠깐 떴다 바뀌는 글까지). said(page) 가 적어 둔 것을 돌려준다. */
export const noteSaid = (page, selector) =>
  page.evaluate((where) => {
    const node = document.querySelector(where);
    const seen = [];
    window.__said = seen;
    const note = () => {
      const text = node.hidden ? "" : node.textContent;
      if (text && seen.at(-1) !== text) seen.push(text);
    };
    new MutationObserver(note).observe(node, { childList: true, characterData: true, subtree: true, attributes: true });
  }, selector);

export const said = (page) => page.evaluate(() => [...(window.__said || [])]);

/** 화면 어디에도 그 글자들이 없는지 본다 (보이지 않는 곳과 고르는 칸, 칸에 적어 둔 글까지 포함해, 문서 전체에서 찾는다) */
export async function assertNowhere(page, words, message) {
  const found = await page.evaluate((list) => {
    const html = document.documentElement.outerHTML;
    const values = [...document.querySelectorAll("input, textarea, select")].map((node) => node.value).join("\n");
    return list.filter((word) => html.includes(word) || values.includes(word) || document.title.includes(word));
  }, words);
  assert.deepEqual(found, [], message);
}

/**
 * 이 창이 앞으로 여는 화면(새로 고침 포함)에서, 그 글자들이 한 번이라도 화면의 글에 나타나는지 지켜본다.
 * 잠깐 비쳤다 사라지는 것까지 잡는다. 나타났으면 leaked(page) 가 그 글자들을 돌려준다.
 */
export async function watchLeaks(page, words) {
  await page.addInitScript((list) => {
    const seen = new Set();
    window.__leaked = seen;
    const check = () => {
      const text = document.documentElement?.textContent || "";
      for (const word of list) if (text.includes(word)) seen.add(word);
    };
    new MutationObserver(check).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  }, words);
}

export const leaked = (page) => page.evaluate(() => [...(window.__leaked || [])]);

/** 화면이 가려졌다가(다른 탭, 다른 앱, 화면 꺼짐) 다시 보이는 것을 흉내 낸다 */
export const setHidden = (page, hidden) =>
  page.evaluate((value) => {
    Object.defineProperty(document, "hidden", { value, configurable: true });
    Object.defineProperty(document, "visibilityState", { value: value ? "hidden" : "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);

/**
 * 이 창의 시계를 그만큼 앞으로 돌린다 (Date.now 만. 맞춰 둔 시계 장치는 울리지 않는다).
 * 화면이 가려진 동안 브라우저가 시계 장치를 멈춰 두었다가 한참 뒤에 돌아온 것과 같다.
 */
export const shiftClock = (page, ms) =>
  page.evaluate((by) => {
    const before = Date.now.bind(Date);
    Date.now = () => before() + by;
  }, ms);

// ---- 가져오기

export const importSummary = (page) => page.$$eval("#importSummary dt", (nodes) => nodes.map((dt) => [dt.textContent, dt.nextElementSibling.textContent]));

export async function pickImportFile(page, name, text) {
  if (!(await page.isVisible("#settingsDialog"))) await page.click("#settingsButton");
  await page.setInputFiles("#importFile", { name, mimeType: name.endsWith(".json") ? "application/json" : "text/html", buffer: Buffer.from(text) });
  await page.waitForSelector("#importDialog[open]", { timeout: 30000 });
}

/**
 * 저장 창(작은 창)에서 Esc 를 눌러 닫는다.
 * 창이 글쇠를 받자마자 스스로 닫히므로, 누르는 일이 '창이 닫혔다'는 오류로 끝나기도 한다. 그 오류는 바라던 결과다.
 */
export async function escapeClose(popup) {
  const gone = popup.waitForEvent("close");
  await popup.keyboard.press("Escape").catch((error) => {
    if (!/closed/i.test(String(error?.message))) throw error;
  });
  await gone;
}

/** 고르는 칸에 들어 있는 것들: [[값, 보이는 글], …] */
export const optionsOf = (page, selector) => page.$$eval(`${selector} option`, (nodes) => nodes.map((n) => [n.value, n.textContent]));

/** 왼쪽 메뉴에서 그 이름의 폴더 줄 */
export const door = (name) => `#navFolders .nav-item:has(.nav-label:text-is("${name}"))`;

// ---- 폴더 잠금 시험 파일들이 함께 쓰는 것 (lock.test.js, lock-timing.test.js)

/** 시험에서 쓰는 폴더 비밀번호 */
export const PIN = "2468";

/**
 * 견본을 넣는다: '개인'(안에 '개인/사진')과 '일' 폴더, 항목 셋. lock 이 참이면 '개인'을 잠근다 (폴더 비밀번호는 PIN).
 * 잠근 뒤에는 잠금이 닫혀 있다. 폴더 관리 창은 닫아 둔다. hs: startHarness 가 돌려준 받침.
 */
export async function seedSample(hs, page, user, { lock = true, rows = hs.rows } = {}) {
  await add(page, { url: "https://secret.example.com/diary", title: "비밀 일기", folder: "개인", tags: "속마음", reading: true });
  await add(page, { url: "https://secret.example.com/album", title: "여름 앨범", folder: "개인/사진", tags: "가족" });
  await add(page, { url: "https://work.example.com/plan", title: "회의 자료", folder: "일", tags: "업무" });
  await hs.until(() => rows(user), (r) => r.length === 3, "견본이 서버에");
  if (!lock) return;
  await lockFolder(page, "개인", PIN);
  await closeFolders(page);
  // 잠근 폴더와 비밀번호의 확인값이 서버에 올라간 뒤에 시험을 잇는다 (다른 기기가 받아 갈 수 있게)
  await hs.until(() => hs.lockRows(user), (r) => r.length === 2, "잠금이 서버에");
}

/** 잠긴 폴더 안의 것이라, 잠금이 닫혀 있는 동안 화면 어디에도 나오면 안 되는 글자들 */
export const HIDDEN = ["비밀 일기", "여름 앨범", "secret.example.com", "속마음", "가족", "사진"];
export const ALL_TITLES = ["비밀 일기", "여름 앨범", "회의 자료"];

/** 서버와 맞추기를 기다리는 동안 보이는 말, 맞추지 못해 하지 않았을 때의 말, 번호가 바뀌어 다시 잠겼을 때의 말 */
export const SYNCING = "서버와 맞추는 중…";
export const SYNC_FIRST = "서버와 맞춘 뒤에 할 수 있습니다. 연결을 확인한 뒤 다시 해 주세요.";
export const PIN_CHANGED_ELSEWHERE = "다른 기기에서 폴더 비밀번호를 바꿔 다시 잠갔습니다.";

/** 그 창(dialog)이 떠 있는가 */
export const isOpen = (page, id) => page.evaluate((name) => document.getElementById(name).open, id);

/** 설정 창의 폴더 잠금 칸의 알림에 그 글이 뜨기를 기다린다 */
export const lockNoticeIs = (page, text) =>
  page.waitForFunction(
    (want) => {
      const node = document.querySelector("#lockNotice");
      return !node.hidden && node.textContent === want;
    },
    text,
    { timeout: 15000 },
  );

/** 설정 창의 폴더 잠금 칸에 지금 보이는 단추들 */
export const settingsLockButtons = (page) =>
  page.$$eval("#lockSection .button-row button:not([hidden])", (nodes) => nodes.map((n) => n.textContent));

export async function closeSettings(page) {
  await page.click("#settingsDialog [data-close]");
  await closed(page, "settingsDialog");
}

/** 번호를 견주는 계산을 느리게 만들 수 있게 해 둔다 (느린 휴대폰 흉내). window.__slow 에 넣은 시간만큼 더 걸린다. */
export const slowPinMath = (page) =>
  page.addInitScript(() => {
    const real = SubtleCrypto.prototype.deriveBits;
    SubtleCrypto.prototype.deriveBits = async function (...args) {
      if (window.__slow) await new Promise((resolve) => setTimeout(resolve, window.__slow));
      return real.apply(this, args);
    };
  });

/** 같은 기기의 다른 창이 '지금 잠그기'를 누른 것과 같은 알림을 보낸다 */
export const lockNowElsewhere = (page, user) =>
  page.evaluate((id) => {
    const channel = new BroadcastChannel(`gaegol-storage:${id}`);
    channel.postMessage({ type: "lock-now" });
    channel.close();
  }, user.id);
