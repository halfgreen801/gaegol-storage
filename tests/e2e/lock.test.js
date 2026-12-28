// 실제 브라우저(Chromium)로 폴더 잠금을 써 보는 시험.
// 받침(데이터베이스, 흉내 서버, 도우미)은 tests/e2e/harness.js 에 있다.
// 때가 엇갈리는 경우들(아직 받지 못한 기기, 한꺼번에 하는 두 창, 기다리는 사이 그만두기 …)은
// tests/e2e/lock-timing.test.js 에 따로 있다 (한 파일이 너무 길어지지 않게 나눴다).
//
// 쓰는 법: npm run test:e2e   (Playwright 와 PostgreSQL 이 있는 환경에서)
//
// 폴더 비밀번호를 정하거나 견줄 때마다 실제 계산(PBKDF2 60만 번)이 돈다. 그래서 시험마다 꼭 필요한 만큼만 넣는다.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test as nodeTest } from "node:test";

import { makeVerifier } from "../../js/core/locks.js";
import { asUser } from "../support/db.js";
import {
  add,
  ALL_TITLES,
  answerOf,
  assertNowhere,
  closed,
  closeFolders,
  closeSettings,
  door,
  enterNewPin,
  enterPin,
  escapeClose,
  folderAct,
  folderNotice,
  HIDDEN,
  importSummary,
  isOpen,
  itemRow,
  leaked,
  lockFolder,
  lockNoticeIs,
  lockNow,
  makeFolder,
  managed,
  navFolders,
  openDoor,
  openFolders,
  optionsOf,
  OUT,
  phase,
  pickFolder,
  pickImportFile,
  PIN,
  PIN_CHANGED_ELSEWHERE,
  pinDots,
  pinError,
  pinOpen,
  pressPin,
  seedSample,
  setHidden,
  settingsLockButtons,
  shiftClock,
  startAdding,
  startHarness,
  SYNC_FIRST,
  syncNow,
  titles,
  typePin,
  waitFolderNotice,
  waitPinError,
  waitTitleSet,
  waitToast,
  watchLeaks,
} from "./harness.js";

// 시험 하나는 3분 안에 끝나야 한다. 파일 전체의 제한은 tests/e2e/run.js 에 있다.
const TEST_LIMIT = 180000;
const test = (name, fn) => nodeTest(name, { timeout: TEST_LIMIT }, fn);

let hs;
let starting = null;
before(async () => {
  starting = startHarness();
  hs = await starting;
});
after(async () => {
  // 이름으로 고른 시험(--test-name-pattern)이 이 파일에 하나도 없으면, Node 는 before 가 끝나기 전에 after 를 부른다.
  // 그때에도 띄우던 받침을 끝까지 기다렸다가 닫는다 (닫지 않으면 브라우저와 서버가 남아 시험이 끝나지 않는다).
  const started = await starting?.catch(() => null);
  await started?.close();
});

/** 견본을 넣는다 (harness.js 의 seedSample) */
const seed = (page, user, options) => seedSample(hs, page, user, options);

/** 왼쪽 메뉴의 보기와 휴지통에 적힌 수: ["전체1", "읽을거리0", "휴지통0"] */
const viewCounts = (page) => page.$$eval("#navViews .nav-item, #navTrash .nav-item", (nodes) => nodes.map((n) => n.textContent));
const tagChips = (page) => page.$$eval("#navTags .chip", (nodes) => nodes.map((n) => n.textContent));
/** 폴더 관리 창 아래쪽에 지금 보이는 잠금 단추들 */
const lockButtons = (page) => page.$$eval("#foldersActions .fm-lock button:not([hidden])", (nodes) => nodes.map((n) => n.textContent));

// ------------------------------------------------------------ 시험

test("처음 쓰기: 잠금을 걸며 폴더 비밀번호를 정하면, 폴더는 이름만 남고 안의 것은 어디에도 나오지 않는다", async () => {
  const user = hs.freshUser();
  // 잠글 폴더에서 40일 전에 지운 항목: 휴지통 기간이 지나 화면에는 보이지 않지만, 내용은 기기와 서버에 남아 있다
  await asUser(hs.db.pool, user.id, (c) =>
    c.query(
      `insert into public.storage_items (id, url, title, folder, created_at, edited_at, deleted_at)
       values (gen_random_uuid(), 'https://secret.example.com/long-gone', '오래전 비밀', '개인',
               now() - interval '90 days', now() - interval '40 days', now() - interval '40 days')`,
    ),
  );
  const { context, page } = await hs.device();
  await hs.login(page, user);
  await seed(page, user, { lock: false, rows: async (who) => (await hs.rows(who)).filter((row) => row.title !== "오래전 비밀") });
  // 휴지통에도 잠긴 폴더의 항목을 하나 둔다
  await add(page, { url: "https://secret.example.com/old", title: "지운 비밀", folder: "개인" });
  await page.click(`${itemRow("지운 비밀")} [data-act="edit"]`);
  await page.click("#editorDelete");
  await closed(page, "editorDialog");
  await waitTitleSet(page, ALL_TITLES);
  await phase(page, "idle");
  assert.deepEqual(await viewCounts(page), ["전체3", "읽을거리1", "휴지통1"]);

  // 잠금 걸기 → 폴더 비밀번호를 처음 정한다 (화면의 숫자 단추로)
  await openFolders(page);
  await pickFolder(page, "개인");
  assert.deepEqual(await lockButtons(page), ["잠금 걸기"], "잠기지 않은 폴더에는 '잠금 걸기'만 보인다");
  await page.click('#foldersActions [data-act="lock"]');
  await pinOpen(page, "폴더 비밀번호 정하기");
  assert.match(await page.textContent("#pinLead"), /폴더 잠금을 처음 씁니다/);
  assert.equal(await page.isVisible("#pinCaution"), true, "다른 곳의 숫자와 다르게 정하라는 주의가 보인다");
  assert.equal(await page.textContent("#pinCaution"), "휴대폰이나 은행에서 쓰는 숫자와 다르게 정해 주세요.");
  assert.equal(await page.textContent("#pinDots"), "숫자 4~12자리", "아무것도 누르지 않았을 때의 안내");
  assert.equal(await page.isVisible("#pinForgot"), false, "새로 정할 때는 '잊었어요'가 없다");
  await page.screenshot({ path: OUT + "lock-pin-new.png" });
  await pressPin(page, PIN);
  await page.waitForFunction(() => document.querySelector("#pinDialog").open && document.querySelector("#pinCaution").hidden);
  assert.match(await page.textContent("#pinLead"), /한 번 더/);
  await pressPin(page, PIN);
  await closed(page, "pinDialog");
  await waitFolderNotice(page, "'개인' 폴더를 잠갔습니다. 안을 보려면 비밀번호가 필요합니다.");

  // 폴더 관리 창: 문만 보이고, 수 대신 '잠김'
  assert.deepEqual(await managed(page), ["개인", "일"], "잠근 폴더의 아래 폴더는 목록에서 사라진다");
  assert.equal(await page.textContent('#foldersTree .fm-item[data-path="개인"] .fm-count'), "잠김");
  assert.equal(await page.getAttribute('#foldersTree .fm-item[data-path="개인"] use', "href"), "#i-lock");
  assert.deepEqual(await lockButtons(page), ["잠금 열기", "잠금 없애기"], "잠근 폴더에는 '잠금 열기'와 '잠금 없애기'가 보인다");
  await page.screenshot({ path: OUT + "lock-folders-closed.png" });
  await closeFolders(page);

  // 왼쪽 메뉴: 자물쇠, 수 없음, 펼칠 것 없음. 다른 수에도 잠긴 폴더의 것은 들어가지 않는다.
  assert.deepEqual(await navFolders(page), [
    { name: "개인", icon: "lock", count: null },
    { name: "일", icon: "folder", count: "1" },
  ]);
  assert.equal(await page.locator("#navFolders .folder-toggle:not(.leaf)").count(), 0, "닫힌 문에는 펼치는 단추가 없다");
  assert.equal(await page.isVisible("#lockOpenRow"), false, "잠금이 닫혀 있으면 '열려 있습니다' 줄이 없다");
  assert.deepEqual(await viewCounts(page), ["전체1", "읽을거리0", "휴지통0"]);
  assert.deepEqual(await tagChips(page), ["업무1"], "태그와 그 수");

  // 전체, 찾기, 읽을거리, 휴지통
  await waitTitleSet(page, ["회의 자료"]);
  assert.equal(await page.textContent("#listCount"), "1개");
  for (const word of ["일기", "secret", "속마음", "사진", "개인"]) {
    await page.fill("#searchInput", word);
    await page.waitForFunction(() => document.querySelectorAll("#list .item").length === 0 && !document.querySelector("#emptyState").hidden);
    assert.match(await page.textContent("#emptyState"), /찾는 내용이 없습니다/, `'${word}'(으)로 찾아도 나오지 않는다`);
  }
  await page.fill("#searchInput", "");
  await waitTitleSet(page, ["회의 자료"]);
  await page.click('#navViews [data-view="reading"]');
  await page.waitForFunction(() => document.querySelector("#listTitle").textContent === "읽을거리");
  assert.deepEqual(await titles(page), []);
  await page.click('#navTrash [data-view="trash"]');
  await page.waitForFunction(() => document.querySelector("#listTitle").textContent === "휴지통");
  assert.deepEqual(await titles(page), [], "휴지통에서도 가려진다");
  assert.equal(await page.isVisible("#trashEmpty"), false, "비울 것이 없어 '휴지통 비우기'도 없다");
  await assertNowhere(page, HIDDEN.concat("지운 비밀"), "화면 전체(고르는 칸, 닫힌 창 포함)에 잠긴 폴더의 것이 없다");

  // 문을 누르면 그 폴더를 보는 곳으로 삼고 비밀번호를 묻는다. 그만두면 '잠긴 폴더입니다'가 남는다.
  await page.click(door("개인"));
  await pinOpen(page, "잠금 열기");
  assert.equal(await page.isVisible("#pinForgot"), true, "지금 쓰는 비밀번호를 물을 때는 '잊었어요'가 보인다");
  assert.equal(await page.isVisible("#pinCaution"), false);
  await page.screenshot({ path: OUT + "lock-pin-open.png" });
  await page.keyboard.press("Escape");
  await closed(page, "pinDialog");
  assert.equal(await page.textContent("#listTitle"), "개인");
  assert.equal(await page.textContent("#listCount"), "", "잠긴 폴더는 몇 개인지도 적지 않는다");
  assert.equal(await page.textContent("#emptyState strong"), "잠긴 폴더입니다");
  assert.match(await page.textContent("#emptyState"), /비밀번호를 넣어야 안을 볼 수 있습니다\./);
  assert.equal(await page.textContent("#emptyState .btn"), "잠금 열기");
  await page.mouse.move(640, 700);
  await page.screenshot({ path: OUT + "lock-panel.png" });
  // 찾는 낱말이 있어도 잠긴 폴더라고 알린다
  await page.fill("#searchInput", "일기");
  await page.waitForTimeout(300);
  assert.equal(await page.textContent("#emptyState strong"), "잠긴 폴더입니다");
  assert.equal(await page.isVisible("#scopeHint"), false);
  await page.fill("#searchInput", "");

  // 서버: 잠근 폴더와 비밀번호의 확인값이 올라간다. 숫자 자체는 어디에도 없다.
  const locks = await hs.until(() => hs.lockRows(user), (r) => r.length === 2, "잠금 줄이 서버에");
  assert.deepEqual(locks.map((row) => [row.kind, row.path, row.deleted]), [["folder", "개인", false], ["pin", "", false]]);
  assert.match(locks[1].secret, /^pbkdf2-sha256:600000:/);

  // 설정 창의 상태 줄과 연결 점검
  await page.click("#settingsButton");
  assert.equal(await page.textContent("#lockLine"), "잠긴 폴더 1개 · 지금 잠겨 있습니다");
  assert.deepEqual(
    await page.$$eval("#lockSection .button-row button:not([hidden])", (nodes) => nodes.map((n) => n.textContent)),
    ["비밀번호 바꾸기", "잠금 열기", "비밀번호를 잊었어요"],
  );
  assert.equal(await page.isVisible("#lockLeftovers"), false);
  await page.locator("#lockSection").scrollIntoViewIfNeeded();
  await page.screenshot({ path: OUT + "lock-settings-closed.png" });
  // (폴더 잠금과는 상관없는 한 줄: Edge 안내의 단추 이름은 실제 Edge 에서 확인하지 못했다고 적어 둔다)
  assert.match(await page.textContent("#edgeGuide"), /Edge 판에 따라 단추의 자리와 이름이 조금 다를 수 있습니다\./);
  await page.click("#diagnoseButton");
  await page.waitForFunction(() => /브라우저:/.test(document.querySelector("#diagnosisText").textContent));
  const report = await page.textContent("#diagnosisText");
  assert.match(report, /서버의 잠금 표: 정상/);
  assert.match(report, /이 기기의 항목: 1개 \(지운 것 0개\)/, "가려진 항목은 세지 않는다");
  assert.match(report, /이 기기의 폴더: 2개/, "가려진 폴더는 세지 않는다");
  assert.match(report, /폴더 잠금: 잠긴 폴더 1개 \(지금 잠겨 있음/);
  await assertNowhere(page, HIDDEN.concat("지운 비밀"), "연결 점검에도 잠긴 폴더의 것이 없다");
  await page.click("#settingsDialog [data-close]");
  await closed(page, "settingsDialog");

  // 휴지통 비우기: 보이는 것만 비운다. 잠긴 폴더에서 지운 항목은 건드리지 않는다.
  await page.click('#navViews [data-view="all"]');
  await add(page, { url: "https://work.example.com/throw", title: "버릴 글" });
  await page.click(`${itemRow("버릴 글")} [data-act="edit"]`);
  await page.click("#editorDelete");
  await closed(page, "editorDialog");
  await page.click('#navTrash [data-view="trash"]');
  await waitTitleSet(page, ["버릴 글"]);
  assert.deepEqual(await viewCounts(page), ["전체1", "읽을거리0", "휴지통1"]);
  await page.click("#trashEmpty");
  await page.waitForSelector("#askDialog[open]");
  assert.equal(await page.textContent("#askMessage"), "휴지통의 항목 1개를 완전히 지웁니다. 되돌릴 수 없습니다.");
  await page.click("#askOk");
  await closed(page, "askDialog");
  await waitToast(page, "1개를 완전히 지웠습니다.");
  const after = await hs.until(() => hs.rows(user), (r) => r.some((row) => row.url === "https://deleted.invalid/"), "비운 것이 서버에");
  assert.deepEqual(
    after.filter((row) => row.deleted).map((row) => [row.title, row.url]).sort(),
    [
      ["", "https://deleted.invalid/"],
      ["오래전 비밀", "https://secret.example.com/long-gone"],
      ["지운 비밀", "https://secret.example.com/old"],
    ],
    "잠긴 폴더에서 지운 항목은 (휴지통 기간이 지나 보이지 않던 것까지) 내용이 그대로 남아 있다",
  );
  // 잠금을 열면 휴지통에 그대로 있다
  await page.click(door("개인"));
  await enterPin(page, PIN);
  await page.waitForSelector("#lockOpenRow:not([hidden])");
  await page.click('#navTrash [data-view="trash"]');
  await waitTitleSet(page, ["지운 비밀"]);
  // 잠금을 연 채로 비우면 잠긴 폴더의 것도 비워진다 (기간이 지나 보이지 않던 것도 함께)
  await page.click("#trashEmpty");
  await page.waitForSelector("#askDialog[open]");
  assert.equal(await page.textContent("#askMessage"), "휴지통의 항목 1개를 완전히 지웁니다. 되돌릴 수 없습니다.");
  await page.click("#askOk");
  await closed(page, "askDialog");
  await waitToast(page, "1개를 완전히 지웠습니다.");
  const emptied = await hs.until(
    () => hs.rows(user),
    (r) => r.filter((row) => row.deleted).every((row) => row.url === "https://deleted.invalid/"),
    "잠금을 열고 비운 것이 서버에",
  );
  assert.deepEqual(emptied.filter((row) => row.deleted).map((row) => row.title), ["", "", ""]);
  await context.close();
});

test("잠금 열기: 틀리면 알리고 점을 지운다. 다섯 번 틀리면 기다려야 하고, 맞으면 보인다. '지금 잠그기'와 새로 고침으로 다시 가려진다", async () => {
  const user = hs.freshUser();
  const { context, page } = await hs.device();
  await hs.login(page, user);
  await seed(page, user);
  await page.click(door("개인"));
  await pinOpen(page, "잠금 열기");

  // 틀린 번호: 알리고, 찍힌 점을 지운다
  await page.keyboard.type("1111");
  assert.equal(await pinDots(page), 4);
  assert.equal(await page.textContent("#pinCount"), "4자리를 넣었습니다.");
  // 견주는 동안(계산이 일부러 느리다)에는 숫자 단추가 꺼지고 '확인하는 중…'이 보인다. 그 사이의 화면을 적어 둔다.
  await page.evaluate(() => {
    const dots = document.querySelector("#pinDots");
    window.__busy = [];
    new MutationObserver(() => {
      if (dots.textContent !== "확인하는 중…") return;
      const off = [...document.querySelectorAll("#pinPad button")].every((button) => button.disabled);
      window.__busy.push({ off, said: document.querySelector("#pinCount").textContent });
    }).observe(dots, { childList: true, subtree: true });
  });
  await page.keyboard.press("Enter");
  await waitPinError(page, "비밀번호가 맞지 않습니다.");
  assert.deepEqual(await page.evaluate(() => window.__busy), [{ off: true, said: "확인하는 중…" }]);
  assert.equal(await page.isEnabled('#pinPad [data-key="1"]'), true, "견준 뒤에는 단추가 다시 켜진다");
  assert.equal(await pinError(page), "비밀번호가 맞지 않습니다.");
  assert.equal(await pinDots(page), 0, "점을 지운다");
  assert.equal(await page.textContent("#pinDots"), "숫자 4~12자리");
  assert.equal(await page.isVisible("#lockOpenRow"), false);
  // 다시 누르기 시작하면 알림은 사라진다
  await page.keyboard.type("1");
  assert.equal(await pinError(page), "");
  await page.keyboard.press("Backspace");

  // 네 번 더 틀린다 (모두 다섯 번). 다섯 번째부터는 기다려야 다시 넣을 수 있다.
  for (let n = 2; n <= 5; n += 1) {
    await typePin(page, "1111");
    await waitPinError(page, n < 5 ? "비밀번호가 맞지 않습니다." : "여러 번 틀려서");
  }
  assert.equal(await pinError(page), "비밀번호가 맞지 않습니다. 여러 번 틀려서, 잠시 뒤에 다시 넣을 수 있습니다.");
  const left = Number((await page.textContent("#pinDots")).match(/^(\d+)초 뒤에 다시 넣을 수 있습니다$/)?.[1]);
  assert.ok(left >= 28 && left <= 30, `30초를 기다려야 한다 (남은 시간 ${left}초)`);
  assert.equal(await page.locator("#pinPad button:not([disabled])").count(), 0, "기다리는 동안 숫자 단추는 꺼져 있다");
  await page.screenshot({ path: OUT + "lock-pin-wait.png" });
  // 기다리는 동안에는 맞는 번호를 쳐도 받지 않는다
  await typePin(page, PIN);
  await page.waitForTimeout(600);
  assert.equal(await page.evaluate(() => document.querySelector("#pinDialog").open), true);
  assert.equal(await page.isVisible("#lockOpenRow"), false);
  // 창을 닫았다 다시 열어도 기다려야 한다
  await page.keyboard.press("Escape");
  await closed(page, "pinDialog");
  await page.click("#emptyState .btn");
  await pinOpen(page, "잠금 열기");
  assert.equal(await pinError(page), "비밀번호를 여러 번 틀렸습니다. 잠시 뒤에 다시 넣을 수 있습니다.");
  assert.match(await page.textContent("#pinDots"), /^\d+초 뒤에 다시 넣을 수 있습니다$/);
  assert.equal(await page.locator("#pinPad button:not([disabled])").count(), 0);

  // 시간이 지나면 다시 넣을 수 있다. 또 틀리면 또 기다린다.
  await shiftClock(page, 31000);
  await page.waitForFunction(() => document.querySelectorAll("#pinPad button:not([disabled])").length === 12);
  assert.equal(await page.textContent("#pinDots"), "숫자 4~12자리");
  await typePin(page, "1111");
  await waitPinError(page, "여러 번 틀려서");
  assert.equal(await page.locator("#pinPad button:not([disabled])").count(), 0);
  await shiftClock(page, 31000);
  await page.waitForFunction(() => document.querySelectorAll("#pinPad button:not([disabled])").length === 12);

  // 맞는 번호: 잠근 폴더가 모두 보인다
  await typePin(page, PIN);
  await closed(page, "pinDialog");
  await page.waitForSelector("#lockOpenRow:not([hidden])");
  assert.equal(await page.textContent("#lockOpenRow span"), "잠금 열림");
  await waitTitleSet(page, ["비밀 일기", "여름 앨범"], "잠근 폴더와 그 아래 폴더의 항목이 보인다");
  assert.equal(await page.textContent("#listCount"), "2개");
  assert.deepEqual(await navFolders(page), [
    { name: "개인", icon: "unlock", count: "2" },
    { name: "사진", icon: "folder", count: "1" },
    { name: "일", icon: "folder", count: "1" },
  ]);
  assert.deepEqual(await viewCounts(page), ["전체3", "읽을거리1", "휴지통0"]);
  assert.deepEqual(await tagChips(page), ["가족1", "속마음1", "업무1"]);
  await page.mouse.move(640, 700);
  await page.screenshot({ path: OUT + "lock-open.png" });
  await page.click('#navViews [data-view="all"]');
  await waitTitleSet(page, ALL_TITLES);

  // 설정 창에 연결 점검 결과를 띄워 둔 채 그 창의 '지금 잠그기'를 누르면, 그 결과(잠긴 폴더의 것까지 센 수)도 거둔다
  await page.click("#settingsButton");
  await page.click("#diagnoseButton");
  await page.waitForFunction(() => /브라우저:/.test(document.querySelector("#diagnosisText").textContent));
  assert.match(await page.textContent("#diagnosisText"), /이 기기의 항목: 3개 \(지운 것 0개\)/);
  assert.match(await page.textContent("#diagnosisText"), /폴더 잠금: 잠긴 폴더 1개 \(지금 열려 있음\)/);
  await page.click("#lockCloseButton");
  await page.waitForFunction(() => document.querySelector("#lockNotice").textContent === "잠갔습니다.");
  assert.equal(await page.isVisible("#diagnosis"), false, "잠금이 열려 있을 때의 점검 결과를 거둔다");
  assert.equal(await page.textContent("#diagnosisText"), "");
  assert.equal(await page.textContent("#lockLine"), "잠긴 폴더 1개 · 지금 잠겨 있습니다");
  await page.click("#settingsDialog [data-close]");
  await closed(page, "settingsDialog");
  await waitTitleSet(page, ["회의 자료"]);
  await openDoor(page, "개인", PIN);
  await page.click('#navViews [data-view="all"]');
  await waitTitleSet(page, ALL_TITLES);

  // 지금 잠그기 → 다시 가려진다. 맞게 넣은 뒤라, 틀린 횟수는 처음부터 다시 센다.
  await lockNow(page);
  await waitToast(page, "잠갔습니다.");
  await waitTitleSet(page, ["회의 자료"]);
  await assertNowhere(page, HIDDEN, "다시 잠근 뒤에는 화면 어디에도 없다");
  await page.click(door("개인"));
  await pinOpen(page, "잠금 열기");
  await typePin(page, "9999");
  await waitPinError(page, "비밀번호가 맞지 않습니다.");
  assert.equal(await pinError(page), "비밀번호가 맞지 않습니다.", "한 번 틀린 것으로는 기다리지 않는다");
  await typePin(page, PIN);
  await closed(page, "pinDialog");
  await page.waitForSelector("#lockOpenRow:not([hidden])");

  // 잠긴 폴더의 아래 폴더를 보다가 잠그면, 그 폴더의 이름이 제목에 남지 않고 문('개인')으로 옮겨 간다
  const listTitle = (text) => page.waitForFunction((want) => document.querySelector("#listTitle").textContent === want, text);
  await page.click(door("사진"));
  await listTitle("개인 / 사진");
  await waitTitleSet(page, ["여름 앨범"]);
  await lockNow(page);
  await listTitle("개인");
  await page.waitForFunction(() => document.querySelector("#emptyState strong")?.textContent === "잠긴 폴더입니다");
  assert.deepEqual(await titles(page), []);
  await assertNowhere(page, HIDDEN, "보던 아래 폴더의 이름도 남지 않는다");

  // 잠긴 항목에만 붙은 태그를 보다가 잠그면, 그 태그의 이름이 제목에 남지 않고 전체 보기로 돌아간다
  await openDoor(page, "개인", PIN);
  await page.click('#navTags .chip[data-tag="가족"]');
  await listTitle("#가족");
  await waitTitleSet(page, ["여름 앨범"]);
  await lockNow(page);
  await listTitle("전체");
  await waitTitleSet(page, ["회의 자료"]);
  await assertNowhere(page, HIDDEN, "보던 태그의 이름도 남지 않는다");

  // 보이는 항목에도 붙어 있는 태그를 보고 있었으면 그대로 그 태그를 본다
  await openDoor(page, "개인", PIN);
  await page.click('#navTags .chip[data-tag="업무"]');
  await listTitle("#업무");
  await lockNow(page);
  await waitToast(page, "잠갔습니다.");
  assert.equal(await page.textContent("#listTitle"), "#업무");
  assert.deepEqual(await titles(page), ["회의 자료"]);
  await page.click('#navViews [data-view="all"]');
  await openDoor(page, "개인", PIN);

  // 새로 고침: 잠금을 열어 둔 것은 이 창이 떠 있는 동안뿐이다. 다시 열면 닫혀 있고, 잠깐도 비치지 않는다.
  await watchLeaks(page, HIDDEN);
  await page.reload();
  await page.waitForSelector("#appView:not([hidden])");
  await waitTitleSet(page, ["회의 자료"]);
  await phase(page, "idle");
  assert.equal(await page.isVisible("#lockOpenRow"), false);
  assert.deepEqual(await navFolders(page), [
    { name: "개인", icon: "lock", count: null },
    { name: "일", icon: "folder", count: "1" },
  ]);
  assert.deepEqual(await leaked(page), [], "새로 고치는 동안 한 번도 화면에 나오지 않았다");
  await context.close();
});

test("쓰지 않으면 다시 잠긴다: 화면을 만지는 동안에는 열려 있고, 정해진 시간 동안 만지지 않으면 가려진다", async () => {
  // 시험에서는 5분 대신 3초로 줄인다 (config.js 의 lockIdleMs)
  const quick = await hs.serve({ lockIdleMs: 3000 });
  const user = hs.freshUser();
  const { context, page } = await hs.device();
  await hs.login(page, user, quick.url);
  await seed(page, user);
  await openDoor(page, "개인", PIN);
  await page.click('#navViews [data-view="all"]');
  await waitTitleSet(page, ALL_TITLES);

  // 누르고, 자판을 치고, 굴리는 동안에는 3초가 넘어도 열려 있다
  const started = Date.now();
  for (let n = 0; Date.now() - started < 5000; n += 1) {
    if (n % 3 === 0) await page.click("#listTitle");
    else if (n % 3 === 1) await page.keyboard.press("Shift");
    else await page.mouse.wheel(0, 40);
    await page.waitForTimeout(600);
  }
  assert.equal(await page.isVisible("#lockOpenRow"), true, "쓰는 동안에는 잠기지 않는다");
  assert.deepEqual((await titles(page)).sort(), ALL_TITLES);

  // 잠긴 폴더의 이름이 적힌 알림을 띄워 두고, 항목도 골라 둔다 (다시 잠길 때 함께 거둬야 한다)
  await page.click("#selectButton");
  await page.click(itemRow("비밀 일기"));
  await page.click("#bulkMove");
  await page.waitForSelector("#askDialog[open]");
  await page.selectOption("#askSelect", { value: "개인/사진" });
  await page.click("#askOk");
  await waitToast(page, "1개를 '개인 / 사진'(으)로 옮겼습니다.");
  await page.click("#selectButton");
  await page.click(itemRow("회의 자료"));
  await page.click(itemRow("여름 앨범"));
  assert.equal(await page.textContent("#bulkCount"), "2개 선택");

  // 손을 떼면 3초 뒤에 다시 잠긴다
  await page.waitForSelector("#lockOpenRow[hidden]", { state: "attached", timeout: 8000 });
  await waitToast(page, "3초 동안 쓰지 않아 폴더를 다시 잠갔습니다.");
  await waitTitleSet(page, ["회의 자료"]);
  await assertNowhere(page, HIDDEN, "다시 잠긴 뒤에는 화면 어디에도 없다 (떠 있던 알림에도)");
  assert.equal(await page.textContent("#bulkCount"), "0개 선택", "골라 둔 것도 푼다");
  await page.click("#selectButton");
  await page.screenshot({ path: OUT + "lock-idle.png" });
  await context.close();
});

test("잠금이 닫힐 때: 잠긴 항목을 고치던 창과 물음 창은 닫히고, 새로 적던 창은 남아 잠긴 폴더에 넣을 수 있다", async () => {
  const quick = await hs.serve({ lockIdleMs: 3000 });
  const user = hs.freshUser();
  const { context, page } = await hs.device();
  await hs.login(page, user, quick.url);
  await seed(page, user);

  // 1) 잠긴 항목을 고치던 창
  await openDoor(page, "개인", PIN);
  await page.click(`${itemRow("비밀 일기")} [data-act="edit"]`);
  await page.waitForSelector("#editorDialog[open]");
  assert.equal(await page.inputValue("#editorItemTitle"), "비밀 일기");
  await page.waitForSelector("#editorDialog:not([open])", { state: "attached", timeout: 8000 });
  await waitToast(page, "3초 동안 쓰지 않아 폴더를 다시 잠갔습니다.");
  assert.equal(await page.isVisible("#lockOpenRow"), false);
  await assertNowhere(page, HIDDEN, "닫힌 편집 창에도 내용이 남아 있지 않다");

  // 2) 새로 적던 창: 그대로 남고, 고르던 폴더가 가려졌으면 그 폴더의 문으로 바뀐다
  await openDoor(page, "개인", PIN);
  await startAdding(page, { url: "https://new.example.com/later", title: "나중에 넣은 글", folder: "개인/사진" });
  await page.waitForSelector("#lockOpenRow[hidden]", { state: "attached", timeout: 8000 });
  assert.equal(await page.evaluate(() => document.querySelector("#editorDialog").open), true, "새로 적던 창은 닫히지 않는다");
  assert.equal(await page.inputValue("#editorItemTitle"), "나중에 넣은 글");
  assert.deepEqual(await optionsOf(page, "#editorFolder"), [["", "폴더 없음"], ["개인", "개인 (잠김)"], ["일", "일"]]);
  assert.equal(await page.inputValue("#editorFolder"), "개인", "가려진 폴더 대신 그 문이 골라져 있다 (여전히 잠긴 폴더 안이다)");
  await page.click("#editorSave");
  await closed(page, "editorDialog");
  await waitToast(page, "잠긴 폴더 '개인'에 넣었습니다. 잠금을 열면 보입니다.");
  await hs.until(() => hs.rows(user), (r) => r.some((row) => row.title === "나중에 넣은 글" && row.folder === "개인"), "잠긴 폴더에 들어갔다");
  assert.equal((await titles(page)).includes("나중에 넣은 글"), false);

  // 3) 폴더 관리 창 위의 물음 창: 물음 창은 닫히고, 폴더 관리 창에는 문만 남는다
  await openDoor(page, "개인", PIN);
  await openFolders(page);
  await folderAct(page, "개인/사진", "rename");
  await page.waitForSelector("#askDialog[open]");
  assert.match(await page.textContent("#askMessage"), /'개인 \/ 사진' 폴더의 이름을 바꿉니다/);
  await page.waitForSelector("#askDialog:not([open])", { state: "attached", timeout: 8000 });
  await waitFolderNotice(page, "3초 동안 쓰지 않아 폴더를 다시 잠갔습니다.");
  assert.deepEqual(await managed(page), ["개인", "일"]);
  await assertNowhere(page, HIDDEN, "물음 창과 폴더 관리 창에도 남아 있지 않다");
  await closeFolders(page);
  await context.close();
});

test("화면이 가려졌다 돌아올 때: 잠금을 열어 둔 채 가려지면 통째로 가려 두고, 돌아오면 걷는다. 그 사이 시간이 지났으면 먼저 다시 잠근다", async () => {
  const user = hs.freshUser();
  const { context, page } = await hs.device();
  await hs.login(page, user);
  await seed(page, user);
  const covered = () => page.evaluate(() => [document.documentElement.dataset.cover ?? null, getComputedStyle(document.body).visibility]);

  // 잠금이 닫혀 있을 때는 가릴 것이 없다
  await setHidden(page, true);
  assert.deepEqual(await covered(), [null, "visible"]);
  await setHidden(page, false);

  await openDoor(page, "개인", PIN);
  await page.click('#navViews [data-view="all"]');
  await waitTitleSet(page, ALL_TITLES);

  // 가려지면 화면을 통째로 가린다
  await setHidden(page, true);
  assert.deepEqual(await covered(), ["1", "hidden"]);
  // 금방 돌아오면 걷고, 잠금은 열린 채다
  await setHidden(page, false);
  assert.deepEqual(await covered(), [null, "visible"]);
  assert.equal(await page.isVisible("#lockOpenRow"), true);
  assert.deepEqual((await titles(page)).sort(), ALL_TITLES);

  // 가려진 채 5분이 넘게 지났다 (가려진 동안에는 브라우저가 시계 장치를 멈춰 두기도 한다).
  // 돌아오는 순간: 가린 것을 걷을 때에는 이미 다시 잠겨 있어야 한다.
  await setHidden(page, true);
  assert.deepEqual(await covered(), ["1", "hidden"]);
  await shiftClock(page, 6 * 60 * 1000);
  await page.evaluate(() => {
    window.__atUncover = null;
    new MutationObserver(() => {
      if (window.__atUncover === null && !document.documentElement.hasAttribute("data-cover")) {
        window.__atUncover = document.querySelector("#appView").textContent.includes("비밀 일기") ? "보였다" : "가려져 있었다";
      }
    }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-cover"] });
  });
  await setHidden(page, false);
  assert.deepEqual(await covered(), [null, "visible"]);
  assert.equal(await page.evaluate(() => window.__atUncover), "가려져 있었다");
  assert.equal(await page.isVisible("#lockOpenRow"), false, "시간이 지났으므로 다시 잠겼다");
  await waitTitleSet(page, ["회의 자료"]);
  await waitToast(page, "5분 동안 쓰지 않아 폴더를 다시 잠갔습니다.");
  await assertNowhere(page, HIDDEN, "돌아온 화면 어디에도 없다");

  // 창이 다시 앞에 왔을 때(focus)에도 같은 일을 한다
  await openDoor(page, "개인", PIN);
  await setHidden(page, true);
  await shiftClock(page, 6 * 60 * 1000);
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    window.dispatchEvent(new Event("focus"));
  });
  assert.deepEqual(await covered(), [null, "visible"]);
  assert.equal(await page.isVisible("#lockOpenRow"), false);

  // 페이지를 떠나거나 브라우저가 보관해 둘 때(pagehide)에도 가려 두고, 보관본에서 되살아날 때(pageshow) 걷는다
  await openDoor(page, "개인", PIN);
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  assert.deepEqual(await covered(), ["1", "hidden"]);
  await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
  assert.deepEqual(await covered(), [null, "visible"]);
  assert.equal(await page.isVisible("#lockOpenRow"), true, "시간이 지나지 않았으면 열린 채다");
  await context.close();
});

test("기기가 잠들었다 깨어나 시계만 흘렀을 때: 화면을 만져도 잠금을 더 열어 두지 않고 다시 잠근다. 만지지 않아도 곧 잠근다", async () => {
  // 기기가 잠든 동안에는 화면이 가려졌다는 알림 없이 시계 장치만 멈춰 있기도 하다. 깨어나면 화면에는 옛 목록이 그대로 있다.
  const user = hs.freshUser();
  const { context, page } = await hs.device();
  await hs.login(page, user);
  await seed(page, user);
  await openDoor(page, "개인", PIN);
  await page.click('#navViews [data-view="all"]');
  await waitTitleSet(page, ALL_TITLES);

  // 화면을 쓴 것으로 치는 일들: 글쇠, 굴리기, 손가락 대기 (누르기는 아래에서 본다). 하나하나가 쓰지 않은 시간을 처음부터 다시 세게 한다.
  // 3분이 흐른 뒤 그 일이 일어나고, 다시 3분이 흐른 뒤 화면을 누른다. 그 일을 쓴 것으로 치지 않았다면 6분이 지난 것이라 잠긴다.
  // (목록 안에서 일어난 일로 보낸다.)
  for (const type of ["keydown", "wheel", "touchstart"]) {
    await shiftClock(page, 3 * 60 * 1000);
    await page.evaluate((name) => document.querySelector("#list").dispatchEvent(new Event(name)), type);
    await shiftClock(page, 3 * 60 * 1000);
    await page.click("#listTitle");
    assert.equal(await page.isVisible("#lockOpenRow"), true, `${type}: 화면을 쓴 것으로 친다`);
  }

  // 화면이 움직인 것(scroll)과 마우스가 움직인 것은 쓴 것으로 치지 않는다: 사람이 손대지 않아도 생기는 일이다
  // (위쪽에 알림 줄이 나타나면 브라우저가 화면을 스스로 밀고, 가만히 둔 마우스 아래에서 화면이 바뀌어도 움직였다고 알린다).
  // 3분 뒤에 그런 일이 있었고, 다시 3분이 흐른 뒤에 화면을 만진다: 쓰지 않은 시간(6분)이 이미 지났으므로,
  // 만진 것으로 잠금을 더 열어 두지 않고 다시 잠근다.
  await shiftClock(page, 3 * 60 * 1000);
  await page.evaluate(() => {
    for (const target of [document.querySelector("#list"), document, window]) {
      for (const type of ["scroll", "pointermove", "mousemove"]) target.dispatchEvent(new Event(type, { bubbles: true }));
    }
  });
  await shiftClock(page, 3 * 60 * 1000);
  await page.click("#listTitle");
  await waitToast(page, "5분 동안 쓰지 않아 폴더를 다시 잠갔습니다.");
  assert.equal(await page.isVisible("#lockOpenRow"), false);
  await waitTitleSet(page, ["회의 자료"]);
  await assertNowhere(page, HIDDEN, "다시 잠긴 뒤에는 화면 어디에도 없다");

  // 만지지 않아도, 맞춰 둔 시계 장치가 울릴 때(5분 뒤)까지 기다리지 않고 곧 알아챈다
  await openDoor(page, "개인", PIN);
  await shiftClock(page, 6 * 60 * 1000);
  await page.waitForSelector("#lockOpenRow[hidden]", { state: "attached", timeout: 14000 });
  // 보고 있던 잠긴 폴더는 이름과 '잠긴 폴더입니다'만 남는다
  assert.deepEqual(await titles(page), []);
  assert.equal(await page.textContent("#emptyState strong"), "잠긴 폴더입니다");
  await assertNowhere(page, HIDDEN, "다시 잠긴 뒤에는 화면 어디에도 없다");
  await context.close();
});

test("비밀번호를 묻는 창을 내버려 두면: 잠금이 열려 있든 닫혀 있든, 쓰지 않은 채 시간이 지나면 창이 닫힌다. 확인을 마치고 '새 번호'를 묻던 창도 그렇다", async () => {
  const quick = await hs.serve({ lockIdleMs: 3000 });
  const user = hs.freshUser();
  const { context, page } = await hs.device();
  await hs.login(page, user, quick.url);
  await seed(page, user);
  const pinSecret = async () => (await hs.lockRows(user)).find((row) => row.kind === "pin")?.secret;
  const secret = await pinSecret();
  const notice = (text) => page.waitForFunction((want) => document.querySelector("#lockNotice").textContent === want, text, { timeout: 8000 });
  const pinGone = () => page.waitForSelector("#pinDialog:not([open])", { state: "attached", timeout: 8000 });
  const RELOCKED = "3초 동안 쓰지 않아 폴더를 다시 잠갔습니다.";
  const CLOSED = "3초 동안 쓰지 않아 비밀번호를 묻는 창을 닫았습니다.";

  // 1) 잠금을 열어 둔 채: 지금 쓰는 번호를 맞게 넣고, '새 번호'를 묻는 창에서 자리를 떴다.
  //    다시 잠길 때 그 창도 닫힌다 (남아 있으면 지나가던 사람이 번호를 새로 정해 잠금을 열 수 있다).
  await openDoor(page, "개인", PIN);
  await page.click("#settingsButton");
  await page.click("#lockPinButton");
  await pinOpen(page, "폴더 비밀번호 바꾸기");
  await typePin(page, PIN);
  await page.waitForSelector("#pinCaution:not([hidden])");
  await page.keyboard.type("13");
  assert.equal(await pinDots(page), 2);
  await pinGone();
  await notice(RELOCKED);
  assert.equal(await page.isVisible("#lockCloseButton"), false, "잠금이 닫혔다");
  assert.equal(await page.evaluate(() => document.querySelector("#pinDots").childElementCount), 0, "닫힌 창에 점이 남아 있지 않다");

  // 2) 잠금이 닫혀 있을 때에도 같다: 번호를 맞게 넣은 뒤의 '새 번호' 창을 내버려 두면 닫힌다
  await page.click("#lockPinButton");
  await pinOpen(page, "폴더 비밀번호 바꾸기");
  await typePin(page, PIN);
  await page.waitForSelector("#pinCaution:not([hidden])");
  await page.keyboard.type("13");
  await pinGone();
  await notice(CLOSED);

  // 3) 로그인 비밀번호를 묻는 창: 적어 둔 것과 함께 닫힌다
  await page.click("#lockForgotButton");
  await page.waitForSelector("#accountDialog[open]");
  await page.keyboard.type(user.password);
  assert.equal(await page.inputValue("#accountCheckText"), user.password);
  await page.waitForSelector("#accountDialog:not([open])", { state: "attached", timeout: 8000 });
  assert.equal(await page.inputValue("#accountCheckText"), "", "적어 둔 로그인 비밀번호도 지운다");
  await notice(CLOSED);

  // 4) 쓰는 동안에는 닫히지 않는다. 손을 떼면 닫힌다.
  await page.click("#lockOpenButton");
  await pinOpen(page, "잠금 열기");
  const started = Date.now();
  while (Date.now() - started < 4500) {
    await page.keyboard.press("7");
    await page.waitForTimeout(500);
    await page.keyboard.press("Backspace");
    await page.waitForTimeout(500);
  }
  assert.equal(await page.evaluate(() => document.querySelector("#pinDialog").open), true, "쓰는 동안에는 닫히지 않는다");
  await pinGone();
  await notice(CLOSED);
  assert.equal(await pinSecret(), secret, "폴더 비밀번호는 바뀌지 않았다");
  assert.equal(await page.isVisible("#lockOpenButton"), true, "잠금은 닫힌 채다");
  await page.click("#settingsDialog [data-close]");
  await closed(page, "settingsDialog");

  // 5) 화면이 보이지 않는 동안 다시 잠갔으면, 돌아왔을 때 알린다 (알림은 몇 초 뒤에 사라지므로)
  await openDoor(page, "개인", PIN);
  await setHidden(page, true);
  await page.waitForSelector("#lockOpenRow[hidden]", { state: "attached", timeout: 8000 });
  assert.equal(await page.textContent("#toasts"), "", "보이지 않는 동안에는 알림을 띄우지 않는다");
  await setHidden(page, false);
  await waitToast(page, RELOCKED);
  await assertNowhere(page, HIDDEN, "다시 잠긴 뒤에는 화면 어디에도 없다");
  await context.close();
});

test("다른 기기: 한 기기에서 잠그면 다른 기기에서도 잠기고 같은 비밀번호로 열린다. 잠금을 없애면 다른 기기에서도 풀린다", async () => {
  const user = hs.freshUser();
  const a = await hs.device();
  await hs.login(a.page, user);
  await seed(a.page, user, { lock: false });
  // 다른 기기는 잠그기 전의 목록을 이미 받아 두었다
  const b = await hs.device();
  await hs.login(b.page, user);
  await waitTitleSet(b.page, ALL_TITLES);
  await phase(b.page, "idle");
  // 그 기기에는 폴더 관리 창이 떠 있고, 방금 한 일의 알림에 곧 잠길 폴더의 이름이 적혀 있다
  await openFolders(b.page);
  await makeFolder(b.page, "여행", "개인/사진");
  await waitFolderNotice(b.page, "'개인 / 사진 / 여행' 폴더를 만들었습니다.");
  await hs.until(() => b.page.evaluate(() => document.querySelector("#syncButton").dataset.phase), (now) => now === "idle", "새 폴더가 올라갔다");

  await lockFolder(a.page, "개인", PIN);
  await closeFolders(a.page);
  await hs.until(() => hs.lockRows(user), (r) => r.length === 2, "잠금이 서버에");

  // 다른 기기: 맞추고 나면 가려진다. 띄워 둔 폴더 관리 창에도 문만 남고, 알림에 적혀 있던 이름도 사라진다.
  await b.page.evaluate(() => window.dispatchEvent(new Event("online")));
  await b.page.waitForFunction(() => document.querySelectorAll("#foldersTree .fm-item").length === 2);
  assert.deepEqual(await managed(b.page), ["개인", "일"]);
  assert.equal(await folderNotice(b.page), "", "알림에 적혀 있던 가려진 폴더의 이름도 거둔다");
  await assertNowhere(b.page, [...HIDDEN, "여행"], "띄워 둔 폴더 관리 창에도 남아 있지 않다");
  await closeFolders(b.page);
  await waitTitleSet(b.page, ["회의 자료"]);
  assert.deepEqual(await navFolders(b.page), [
    { name: "개인", icon: "lock", count: null },
    { name: "일", icon: "folder", count: "1" },
  ]);
  await assertNowhere(b.page, HIDDEN, "다른 기기에서도 화면 어디에도 없다");
  // 같은 비밀번호로 열린다
  await openDoor(b.page, "개인", PIN);
  await waitTitleSet(b.page, ["비밀 일기", "여름 앨범"]);

  // 처음 로그인하는 세 번째 기기: 잠금을 항목보다 먼저 받으므로, 받는 동안에도 한 번도 비치지 않는다
  const c = await hs.device();
  await watchLeaks(c.page, HIDDEN);
  await hs.login(c.page, user);
  await waitTitleSet(c.page, ["회의 자료"]);
  await phase(c.page, "idle");
  assert.deepEqual(await navFolders(c.page), [
    { name: "개인", icon: "lock", count: null },
    { name: "일", icon: "folder", count: "1" },
  ]);
  assert.deepEqual(await leaked(c.page), [], "새 기기가 목록을 받는 동안 한 번도 화면에 나오지 않았다");
  await c.context.close();

  // 다른 기기에서 잠금을 없앤다 (잠금이 열려 있으므로 비밀번호를 다시 묻지 않는다)
  await openFolders(b.page);
  await folderAct(b.page, "개인", "unlock");
  await b.page.waitForSelector("#askDialog[open]");
  assert.equal(await b.page.textContent("#askMessage"), "'개인' 폴더의 잠금을 없앱니다. 비밀번호 없이 볼 수 있게 됩니다.");
  await b.page.click("#askOk");
  await closed(b.page, "askDialog");
  await waitFolderNotice(b.page, "'개인' 폴더의 잠금을 없앴습니다.");
  await closeFolders(b.page);
  await hs.until(() => hs.lockedPaths(user), (paths) => paths.length === 0, "서버에서도 잠금이 없어졌다");

  // 처음 기기: 맞추고 나면 비밀번호 없이 보인다
  await syncNow(a.page);
  await waitTitleSet(a.page, ALL_TITLES);
  assert.deepEqual(await navFolders(a.page), [
    { name: "개인", icon: "folder", count: "2" },
    { name: "일", icon: "folder", count: "1" },
  ]);
  assert.equal(await a.page.isVisible("#lockOpenRow"), false);
  await a.context.close();
  await b.context.close();
});

test("같은 기기의 다른 창: 한 창에서 잠그면 다른 창에서도 바로 가려진다. 잠금을 여는 것은 창마다 따로지만, '지금 잠그기'는 모든 창을 잠근다", async () => {
  const user = hs.freshUser();
  const { context, page } = await hs.device();
  await hs.login(page, user);
  await seed(page, user, { lock: false });
  await phase(page, "idle");
  const other = await hs.newPage(context);
  await other.goto(hs.server.url + "/");
  await other.waitForSelector("#appView:not([hidden])");
  await waitTitleSet(other, ALL_TITLES);
  await phase(other, "idle");

  // 폴더 비밀번호는 연결된 채로 정해 둔다 (처음 정할 때에는 서버와 지금 맞춰야 한다).
  await page.click("#settingsButton");
  await page.click("#lockPinButton");
  await enterNewPin(page, PIN, "폴더 비밀번호 정하기");
  await closeSettings(page);
  // 연결이 끊긴 채로 한 창에서 잠근다 (번호가 있으면 끊긴 채로도 잠글 수 있다):
  // 다른 창은 서버가 아니라 같은 기기의 보관소에서 바로 알게 된다
  await context.setOffline(true);
  await lockFolder(page, "개인");
  await closeFolders(page);
  await waitTitleSet(other, ["회의 자료"]);
  assert.deepEqual(await navFolders(other), [
    { name: "개인", icon: "lock", count: null },
    { name: "일", icon: "folder", count: "1" },
  ]);
  await assertNowhere(other, HIDDEN, "다른 창에도 화면 어디에도 없다");
  await context.setOffline(false);
  await hs.until(() => hs.lockRows(user), (r) => r.length === 2, "연결이 돌아오면 잠금이 서버에 올라간다");

  // 한 창에서 잠금을 열어도 다른 창은 닫힌 채다
  await openDoor(page, "개인", PIN);
  await waitTitleSet(page, ["비밀 일기", "여름 앨범"]);
  await other.waitForTimeout(500);
  assert.equal(await other.isVisible("#lockOpenRow"), false, "잠금을 여는 것은 창마다 따로다");
  assert.deepEqual(await titles(other), ["회의 자료"]);

  // 두 창 모두 열어 둔 뒤 한 창에서 '지금 잠그기'를 누르면, 다른 창에 열어 둔 것도 잠긴다.
  // 이 창에서는 가져오기 창을 띄워 '넣을 폴더'에 잠긴 폴더 안의 폴더를 적었다가 그만둔 뒤다 (닫힌 창에도 그 이름이 남으면 안 된다).
  const file = ['<!DOCTYPE NETSCAPE-Bookmark-file-1>', "<DL><p>", '    <DT><A HREF="https://new.example.com/a">새 글</A>', "</DL><p>"].join("\n");
  await pickImportFile(page, "bookmarks.html", file);
  await page.fill("#importPrefix", "개인/사진");
  await page.click("#importDialog [data-close]");
  await closed(page, "importDialog");
  // 닫힌 가져오기 창에 적어 둔 것을 남기지 않는다 (창이 닫혔다는 알림을 받은 뒤에 비우므로, 비워지기를 기다린다)
  await page.waitForFunction(() => document.querySelector("#importPrefix").value === "", null, { timeout: 5000 });
  assert.equal(await page.$$eval("#importSummary *", (nodes) => nodes.length), 0);
  await page.click("#settingsDialog [data-close]");
  await closed(page, "settingsDialog");
  await openDoor(other, "개인", PIN);
  await waitTitleSet(other, ["비밀 일기", "여름 앨범"]);
  await lockNow(other);
  await waitToast(other, "잠갔습니다.");
  await page.waitForSelector("#lockOpenRow[hidden]", { state: "attached", timeout: 8000 });
  await waitToast(page, "다른 창에서 잠가, 이 창도 잠갔습니다.");
  assert.equal(await page.textContent("#emptyState strong"), "잠긴 폴더입니다");
  await assertNowhere(page, HIDDEN, "다른 창에서 잠근 뒤에는 이 창에도 없다");

  // 가져오기 창이 떠 있는 채로 잠기면, '넣을 폴더'에 적어 둔 가려진 폴더는 그 폴더의 문으로 바뀐다 (넣는 곳은 여전히 잠긴 폴더 안이다)
  await openDoor(page, "개인", PIN);
  await openDoor(other, "개인", PIN);
  await pickImportFile(page, "bookmarks.html", file);
  await page.fill("#importPrefix", "개인/사진");
  await lockNow(other);
  await page.waitForFunction(() => document.querySelector("#lockNotice").textContent === "다른 창에서 잠가, 이 창도 잠갔습니다.");
  assert.equal(await page.inputValue("#importPrefix"), "개인");
  await assertNowhere(page, HIDDEN, "떠 있는 가져오기 창에도 없다");
  await page.click("#importDialog [data-close]");
  await closed(page, "importDialog");
  await page.click("#settingsDialog [data-close]");
  await closed(page, "settingsDialog");

  // 잠금이 닫힌 창에 비밀번호를 묻는 창만 떠 있었다면, 다른 창의 '지금 잠그기'에 그 창도 닫힌다
  await openDoor(other, "개인", PIN);
  await page.click("#emptyState .btn");
  await pinOpen(page, "잠금 열기");
  await page.keyboard.type("24");
  await lockNow(other);
  await page.waitForSelector("#pinDialog:not([open])", { state: "attached", timeout: 8000 });
  assert.equal(await page.isVisible("#lockOpenRow"), false);

  // 가리는 중인 창에 폴더 관리 창의 알림이 떠 있는데 다른 창에서 폴더를 더 잠그면, 새로 가려진 이름이 적힌 그 알림도 거둔다
  await openFolders(page);
  await makeFolder(page, "모임", "일");
  await waitFolderNotice(page, "'일 / 모임' 폴더를 만들었습니다.");
  await lockFolder(other, "일");
  await closeFolders(other);
  await page.waitForFunction(() => document.querySelectorAll("#foldersTree .fm-item").length === 2);
  assert.deepEqual(await managed(page), ["개인", "일"]);
  assert.equal(await folderNotice(page), "", "새로 가려진 폴더의 이름이 적힌 알림을 거둔다");
  await assertNowhere(page, [...HIDDEN, "모임", "회의 자료"], "다른 창에서 더 잠근 뒤에도 이 창 어디에도 없다");

  // 한 창에서 잠금을 없애면 다른 창에서도 바로 보인다 (따로 잠근 '일'은 그 창에서 여전히 가려져 있다)
  await folderAct(page, "개인", "unlock");
  await enterPin(page, PIN);
  await page.waitForSelector("#askDialog[open]");
  await page.click("#askOk");
  await waitFolderNotice(page, "'개인' 폴더의 잠금을 없앴습니다.");
  await closeFolders(page);
  await other.click('#navViews [data-view="all"]');
  await waitTitleSet(other, ["비밀 일기", "여름 앨범"]);
  await context.close();
});

test("폴더를 바꿀 때: 가려진 폴더는 이름도 나오지 않고, 닫힌 문은 바꾸거나 지울 수 없다. 윗단계의 이름을 바꾸면 잠금이 따라간다", async () => {
  const user = hs.freshUser();
  const { context, page } = await hs.device();
  await hs.login(page, user);
  await add(page, { url: "https://secret.example.com/diary", title: "비밀 일기", folder: "집/개인", tags: "속마음" });
  await add(page, { url: "https://secret.example.com/album", title: "여름 앨범", folder: "집/개인/사진", tags: "가족" });
  await add(page, { url: "https://open.example.com/note", title: "공개 글", folder: "집/공개" });
  await add(page, { url: "https://work.example.com/plan", title: "회의 자료", folder: "일" });
  await hs.until(() => hs.rows(user), (r) => r.length === 4, "견본이 서버에");
  await lockFolder(page, "집/개인", PIN);
  const refusedNotice = async (text) => {
    await waitFolderNotice(page, text);
    assert.equal(await page.getAttribute("#foldersNotice", "class"), "notice problem");
    // 다음 알림이 새로 뜨는지 볼 수 있게, 본 알림은 시험이 지워 둔다
    await page.evaluate(() => {
      document.querySelector("#foldersNotice").textContent = "";
    });
    assert.equal(await page.evaluate(() => document.querySelector("#askDialog").open || document.querySelector("#folderDeleteDialog").open), false, "물음 창은 뜨지 않는다");
  };

  // 가리는 중: 문 안쪽 폴더는 이름도 없다. 윗단계 폴더의 수에도 들어가지 않는다.
  assert.deepEqual(await managed(page), ["일", "집", "집/개인", "집/공개"]);
  assert.equal(await page.textContent('#foldersTree .fm-item[data-path="집"] .fm-count'), "항목 1");
  await assertNowhere(page, HIDDEN, "폴더 관리 창에도 가려진 폴더의 이름이 없다");

  // 닫힌 문은 이름을 바꾸거나, 옮기거나, 지우거나, 그 안에 폴더를 만들 수 없다
  for (const act of ["rename", "move", "delete"]) {
    await folderAct(page, "집/개인", act);
    await refusedNotice("잠긴 폴더입니다. 먼저 잠금을 열어 주세요.");
  }
  await folderAct(page, "집/개인", "child");
  await refusedNotice("잠긴 폴더 안에는 잠금을 연 뒤에 만들거나 옮길 수 있습니다.");
  // 문의 자리(순서)는 바꿀 수 있다: 이름이 보이는 폴더다
  await folderAct(page, "집/개인", "down");
  await page.waitForFunction(() => document.querySelector("#foldersNotice").hidden);
  assert.deepEqual(await managed(page), ["일", "집", "집/공개", "집/개인"]);
  await folderAct(page, "집/개인", "up");
  await page.waitForFunction(() => JSON.stringify([...document.querySelectorAll("#foldersTree .fm-item")].map((n) => n.dataset.path)) === JSON.stringify(["일", "집", "집/개인", "집/공개"]));
  // 잠긴 폴더를 품은 윗단계 폴더는 지울 수 없다
  await folderAct(page, "집", "delete");
  await refusedNotice("안에 잠긴 폴더가 있어 지울 수 없습니다. 먼저 잠금을 열어 주세요.");
  // 폴더를 만들 곳과 옮길 곳을 고르는 칸에는 닫힌 문이 없다
  await page.click("#foldersNew");
  await page.waitForSelector("#askDialog[open]");
  assert.deepEqual(await optionsOf(page, "#askSelect"), [["", "맨 위"], ["일", "일"], ["집", "집"], ["집/공개", "집 / 공개"]]);
  await page.click("#askCancel");
  await closed(page, "askDialog");
  await folderAct(page, "일", "move");
  await page.waitForSelector("#askDialog[open]");
  assert.deepEqual(await optionsOf(page, "#askSelect"), [["", "맨 위"], ["집", "집"], ["집/공개", "집 / 공개"]]);
  await page.click("#askCancel");
  await closed(page, "askDialog");

  // 윗단계 폴더의 이름은 바꿀 수 있다. 잠금이 따라가고, 여전히 닫혀 있다.
  await folderAct(page, "집", "rename");
  await page.waitForSelector("#askDialog[open]");
  await page.fill("#askInput", "우리집");
  await page.click("#askOk");
  await closed(page, "askDialog");
  await waitFolderNotice(page, "'집' 폴더의 이름을 '우리집'(으)로 바꿨습니다.");
  assert.deepEqual(await managed(page), ["우리집", "우리집/개인", "우리집/공개", "일"]);
  assert.equal(await page.textContent('#foldersTree .fm-item[data-path="우리집/개인"] .fm-count'), "잠김");
  await hs.until(() => hs.lockedPaths(user), (paths) => paths.join() === "우리집/개인", "잠금이 새 이름을 따라갔다");
  await assertNowhere(page, HIDDEN, "이름을 바꾼 뒤에도 가려져 있다");
  await page.screenshot({ path: OUT + "lock-folders-nested.png" });

  // 잠금을 열면 바꿀 수 있다: 문의 이름을 바꾸고 맨 위로 꺼내도 잠금이 따라간다
  await folderAct(page, "우리집/개인", "open");
  await enterPin(page, PIN);
  await waitFolderNotice(page, "잠금을 열었습니다.");
  assert.deepEqual(await managed(page), ["우리집", "우리집/개인", "우리집/개인/사진", "우리집/공개", "일"]);
  assert.equal(await page.getAttribute('#foldersTree .fm-item[data-path="우리집/개인"] use', "href"), "#i-unlock");
  assert.equal(await page.textContent('#foldersTree .fm-item[data-path="우리집/개인"] .fm-count'), "항목 2");
  assert.equal(await page.textContent("#foldersLockHint"), "", "문 자신에게는 덧붙일 말이 없다");
  await page.screenshot({ path: OUT + "lock-folders-open.png" });
  // 문 안쪽의 폴더에는 따로 잠그거나 풀 것이 없다
  await pickFolder(page, "우리집/개인/사진");
  assert.deepEqual(await lockButtons(page), []);
  assert.equal(await page.textContent("#foldersLockHint"), "위의 '우리집 / 개인' 폴더가 잠겨 있어 이 폴더도 함께 잠깁니다.");
  await folderAct(page, "우리집/개인", "rename");
  await page.waitForSelector("#askDialog[open]");
  await page.fill("#askInput", "사적");
  await page.click("#askOk");
  await closed(page, "askDialog");
  await waitFolderNotice(page, "'개인' 폴더의 이름을 '사적'(으)로 바꿨습니다.");
  await folderAct(page, "우리집/사적", "move");
  await page.waitForSelector("#askDialog[open]");
  await page.selectOption("#askSelect", { value: "" });
  await page.click("#askOk");
  await closed(page, "askDialog");
  await waitFolderNotice(page, "'사적' 폴더를 맨 위로 옮겼습니다.");
  await hs.until(() => hs.lockedPaths(user), (paths) => paths.join() === "사적", "잠금이 옮긴 자리를 따라갔다");

  // 잠기지 않은 폴더를 잠긴 폴더 안으로 옮기면 함께 잠기고, 밖으로 꺼내면 풀린다. 그때마다 알린다.
  await folderAct(page, "일", "move");
  await page.waitForSelector("#askDialog[open]");
  await page.selectOption("#askSelect", { value: "사적" });
  await page.click("#askOk");
  await closed(page, "askDialog");
  await waitFolderNotice(page, "'일' 폴더를 잠긴 폴더 안으로 옮겼습니다. 지금은 잠금이 열려 있어 보입니다.");
  await folderAct(page, "사적/사진", "move");
  await page.waitForSelector("#askDialog[open]");
  await page.selectOption("#askSelect", { value: "" });
  await page.click("#askOk");
  await closed(page, "askDialog");
  await waitFolderNotice(page, "'사진' 폴더를 잠긴 폴더 밖으로 옮겼습니다. 이제 비밀번호 없이 보입니다.");
  await closeFolders(page);

  // 다시 잠그면: 밖으로 꺼낸 '사진'과 그 항목은 보이고, 안으로 넣은 '일'은 가려진다
  await lockNow(page);
  await page.click('#navViews [data-view="all"]');
  await waitTitleSet(page, ["공개 글", "여름 앨범"]);
  assert.deepEqual(await navFolders(page), [
    { name: "사적", icon: "lock", count: null },
    { name: "사진", icon: "folder", count: "1" },
    { name: "우리집", icon: "folder", count: "1" },
  ]);
  await assertNowhere(page, ["비밀 일기", "회의 자료", "속마음", "work.example.com"], "잠긴 폴더 안으로 옮긴 것도 가려진다");

  // 잠금을 연 채로 문을 지운다 (항목은 휴지통으로): 휴지통의 항목이 가려져 있어야 하므로 잠금은 남는다
  await openDoor(page, "사적", PIN);
  await openFolders(page);
  await folderAct(page, "사적", "delete");
  await page.waitForSelector("#folderDeleteDialog[open]");
  await page.check('#folderDeleteForm input[name="folderDeleteMode"][value="trash"]');
  await page.click("#folderDeleteOk");
  await closed(page, "folderDeleteDialog");
  await waitFolderNotice(page, "휴지통에 이 폴더의 항목이 남아 있어 잠금은 그대로 둡니다.");
  assert.match(await folderNotice(page), /^'사적' 폴더를 삭제했습니다\. 항목 2개는 휴지통으로 보냈습니다\./);
  await closeFolders(page);
  // 설정 창: 폴더가 없는 잠금은 잠금이 열려 있을 때만 이름이 보인다
  await page.click("#settingsButton");
  await page.waitForSelector("#lockLeftovers:not([hidden])");
  assert.deepEqual(await page.$$eval("#lockLeftoverList li span", (nodes) => nodes.map((n) => n.textContent)), ["사적"]);
  assert.equal(await page.textContent("#lockLine"), "잠긴 폴더는 없고, 지워진 폴더의 잠금만 남아 있습니다 · 지금 열려 있습니다");
  await page.locator("#lockLeftovers").scrollIntoViewIfNeeded();
  await page.screenshot({ path: OUT + "lock-settings-leftover.png" });
  await page.click("#lockCloseButton");
  await page.waitForFunction(() => document.querySelector("#lockNotice").textContent === "잠갔습니다.");
  assert.equal(await page.isVisible("#lockLeftovers"), false, "잠그면 폴더가 없는 잠금의 이름도 가려진다");
  assert.equal(await page.locator("#lockLeftoverList li").count(), 0);
  assert.equal(await page.textContent("#lockLine"), "잠긴 폴더는 없고, 지워진 폴더의 잠금만 남아 있습니다 · 지금 잠겨 있습니다");
  await page.click("#settingsDialog [data-close]");
  await closed(page, "settingsDialog");
  // 휴지통: 지운 문의 항목은 여전히 가려져 있다
  await page.click('#navTrash [data-view="trash"]');
  await page.waitForFunction(() => document.querySelector("#listTitle").textContent === "휴지통");
  assert.deepEqual(await titles(page), []);
  assert.deepEqual(await viewCounts(page), ["전체2", "읽을거리0", "휴지통0"]);
  await assertNowhere(page, ["비밀 일기", "회의 자료", "사적"], "지운 문의 이름과 항목은 어디에도 없다");

  // 폴더가 없는 잠금과 같은 이름으로 폴더를 다시 만들면 잠긴 채로 생긴다. 그렇다고 알린다.
  await openFolders(page);
  await makeFolder(page, "사적");
  await waitFolderNotice(page, "'사적' 폴더를 만들었습니다. 전에 잠근 폴더와 이름이 같아 잠긴 채로 만들었습니다.");
  assert.equal(await page.textContent('#foldersTree .fm-item[data-path="사적"] .fm-count'), "잠김");
  assert.equal(await page.getAttribute('#foldersTree .fm-item[data-path="사적"] use', "href"), "#i-lock");
  await closeFolders(page);
  assert.deepEqual((await navFolders(page))[0], { name: "사적", icon: "lock", count: null });

  // 폴더가 없는 잠금 없애기 (설정 창). 없애면, 그 폴더에 있다가 휴지통으로 간 항목이 비밀번호 없이 보인다.
  await openDoor(page, "사적", PIN);
  await openFolders(page);
  await folderAct(page, "사적", "delete");
  await page.waitForSelector("#folderDeleteDialog[open]");
  await page.click("#folderDeleteOk");
  await closed(page, "folderDeleteDialog");
  await waitFolderNotice(page, "'사적' 폴더를 삭제했습니다. 휴지통에 이 폴더의 항목이 남아 있어 잠금은 그대로 둡니다.");
  await closeFolders(page);
  await page.click("#settingsButton");
  await page.waitForSelector("#lockLeftovers:not([hidden])");
  await page.click("#lockLeftoverList li button");
  await page.waitForSelector("#askDialog[open]");
  assert.equal(await page.textContent("#askTitle"), "잠금 없애기");
  assert.equal(
    await page.textContent("#askMessage"),
    "'사적' 폴더는 지금 없고 잠금만 남아 있습니다. 이 잠금을 없앱니다.\n이 폴더에 있다가 휴지통으로 간 항목이 있으면, 비밀번호 없이 보이게 됩니다.",
  );
  await page.click("#askCancel");
  await closed(page, "askDialog");
  assert.equal(await page.locator("#lockLeftoverList li").count(), 1, "취소하면 그대로다");
  assert.deepEqual(await hs.lockedPaths(user), ["사적"]);
  await page.click("#lockLeftoverList li button");
  await page.waitForSelector("#askDialog[open]");
  await page.click("#askOk");
  await closed(page, "askDialog");
  await page.waitForFunction(() => document.querySelector("#lockNotice").textContent === "'사적'에 남아 있던 잠금을 없앴습니다.");
  assert.equal(await page.isVisible("#lockLeftovers"), false);
  assert.equal(await page.textContent("#lockLine"), "잠긴 폴더가 없습니다. 폴더 관리에서 폴더를 고르고 '잠금 걸기'를 누르면 잠깁니다.");
  await page.click("#settingsDialog [data-close]");
  await closed(page, "settingsDialog");
  await hs.until(() => hs.lockedPaths(user), (paths) => paths.length === 0, "남아 있던 잠금이 서버에서도 없어졌다");
  // 새로 고쳐도 (폴더 비밀번호를 넣지 않아도) 휴지통에 그 항목들이 보인다
  await page.reload();
  await page.waitForSelector("#appView:not([hidden])");
  await page.click('#navTrash [data-view="trash"]');
  await waitTitleSet(page, ["비밀 일기", "회의 자료"]);
  await context.close();
});

test("넣는 것은 자유: 잠금이 닫혀 있어도 닫힌 문을 넣을 곳으로 고를 수 있고, 넣은 것은 잠금을 열어야 보인다", async () => {
  const user = hs.freshUser();
  const { context, page } = await hs.device();
  await hs.login(page, user);
  await seed(page, user);
  await add(page, { url: "https://work.example.com/a", title: "옮길 글 하나" });
  await add(page, { url: "https://work.example.com/b", title: "옮길 글 둘" });

  // 편집 창: 고르는 칸에 닫힌 문이 '(잠김)'으로 나온다. 안쪽 폴더는 나오지 않는다.
  await startAdding(page, { url: "https://new.example.com/editor", title: "편집 창으로 넣은 글" });
  assert.deepEqual(await optionsOf(page, "#editorFolder"), [["", "폴더 없음"], ["개인", "개인 (잠김)"], ["일", "일"]]);
  await page.selectOption("#editorFolder", { value: "개인" });
  await page.screenshot({ path: OUT + "lock-editor-door.png" });
  await page.click("#editorSave");
  await closed(page, "editorDialog");
  await waitToast(page, "잠긴 폴더 '개인'에 넣었습니다. 잠금을 열면 보입니다.");
  await waitTitleSet(page, ["옮길 글 둘", "옮길 글 하나", "회의 자료"], "넣은 것은 목록에 보이지 않는다");

  // 여러 개 옮기기
  await page.click("#selectButton");
  await page.click(itemRow("옮길 글 하나"));
  await page.click(itemRow("옮길 글 둘"));
  await page.click("#bulkMove");
  await page.waitForSelector("#askDialog[open]");
  assert.deepEqual((await optionsOf(page, "#askSelect")).slice(0, 3), [["", "폴더 없음"], ["개인", "개인 (잠김)"], ["일", "일"]]);
  await page.selectOption("#askSelect", { value: "개인" });
  await page.click("#askOk");
  await closed(page, "askDialog");
  await waitToast(page, "2개를 잠긴 폴더 '개인'에 넣었습니다. 잠금을 열면 보입니다.");
  await waitTitleSet(page, ["회의 자료"]);
  assert.deepEqual(await viewCounts(page), ["전체1", "읽을거리0", "휴지통0"]);

  // 저장 창 (즐겨찾기 막대의 저장 단추가 여는 작은 창)
  const popup = await hs.openQuick(context, page, { url: "https://new.example.com/quick", title: "저장 창으로 넣은 글" });
  await popup.waitForSelector("#editorDialog[open]");
  assert.deepEqual(await optionsOf(popup, "#editorFolder"), [["", "폴더 없음"], ["개인", "개인 (잠김)"], ["일", "일"]]);
  await popup.selectOption("#editorFolder", { value: "개인" });
  const gone = popup.waitForEvent("close");
  const saved = Date.now();
  await popup.click("#editorSave");
  const told = await popup.waitForFunction(() => {
    const shown = !document.querySelector("#quickView").hidden && document.querySelector("#quickTitle").textContent === "저장했습니다";
    return shown ? document.querySelector("#quickText").textContent : false;
  });
  assert.equal(await told.jsonValue(), "잠긴 폴더 '개인'에 넣었습니다. 잠금을 열면 보입니다. 이 창은 닫으셔도 됩니다.");
  await popup.screenshot({ path: OUT + "lock-quick-saved.png" }).catch(() => {});
  await gone;
  assert.ok(Date.now() - saved >= 2000, "잠긴 폴더에 넣었다는 말을 읽을 틈을 두고 닫힌다");
  await hs.until(
    () => hs.rows(user),
    (r) => r.filter((row) => row.folder === "개인").length === 5,
    "넣은 것이 모두 서버의 잠긴 폴더에 들어갔다",
  );
  await waitTitleSet(page, ["회의 자료"], "보관함 창에도 보이지 않는다");

  // 폴더를 지우며 그 안의 항목을 닫힌 문으로 옮긴다
  await add(page, { url: "https://work.example.com/temp", title: "임시 폴더의 글", folder: "임시" });
  await openFolders(page);
  await folderAct(page, "임시", "delete");
  await page.waitForSelector("#folderDeleteDialog[open]");
  assert.deepEqual(await optionsOf(page, "#folderDeleteTarget"), [["", "폴더 없음"], ["개인", "개인 (잠김)"], ["일", "일"]]);
  await page.selectOption("#folderDeleteTarget", { value: "개인" });
  await page.click("#folderDeleteOk");
  await closed(page, "folderDeleteDialog");
  await waitFolderNotice(page, "'임시' 폴더를 삭제했습니다. 항목 1개는 '개인'(으)로 옮겼습니다. 잠긴 폴더라서, 옮긴 항목은 잠금을 열면 보입니다.");
  await closeFolders(page);
  await waitTitleSet(page, ["회의 자료"]);
  await hs.until(
    () => hs.rows(user),
    (r) => r.filter((row) => row.folder === "개인").length === 6,
    "지운 폴더의 항목도 잠긴 폴더에 들어갔다",
  );

  // 잠금을 열면 모두 보인다
  await openDoor(page, "개인", PIN);
  await waitTitleSet(page, ["비밀 일기", "여름 앨범", "옮길 글 둘", "옮길 글 하나", "임시 폴더의 글", "저장 창으로 넣은 글", "편집 창으로 넣은 글"]);
  // 잠금이 열려 있을 때는 '(잠김)'이 붙지 않고, 넣어도 따로 알리지 않는다
  await startAdding(page, { url: "https://new.example.com/open", title: "열린 채로 넣은 글" });
  assert.deepEqual(await optionsOf(page, "#editorFolder"), [["", "폴더 없음"], ["개인", "개인"], ["개인/사진", "개인 / 사진"], ["일", "일"]]);
  await page.click("#editorSave");
  await closed(page, "editorDialog");
  await waitToast(page, "저장했습니다.");
  await context.close();
});

test("가려진 항목은 없는 것이다: 잠긴 폴더에만 있는 주소를 다시 저장해도 '이미 저장한 주소'라고 하지 않는다", async () => {
  const user = hs.freshUser();
  const { context, page } = await hs.device();
  await hs.login(page, user);
  await seed(page, user);

  // 잠금이 닫혀 있을 때: 같은 주소를 넣어도 알리지 않고 그대로 저장한다
  await startAdding(page, { url: "https://secret.example.com/diary", title: "같은 주소 다시" });
  await page.click("#editorSave");
  await closed(page, "editorDialog");
  await waitToast(page, "저장했습니다.");
  await waitTitleSet(page, ["같은 주소 다시", "회의 자료"]);
  const same = await hs.until(() => hs.rows(user), (r) => r.filter((row) => row.url === "https://secret.example.com/diary").length === 2, "같은 주소가 둘");
  assert.deepEqual(same.filter((row) => row.url === "https://secret.example.com/diary").map((row) => row.folder).sort(), ["", "개인"]);

  // 저장 창에서도 처음 저장하는 주소처럼 뜬다 (가려진 항목을 띄우지 않는다)
  const popup = await hs.openQuick(context, page, { url: "https://secret.example.com/album", title: "남의 글" });
  await popup.waitForSelector("#editorDialog[open]");
  assert.equal(await popup.textContent("#editorTitle"), "즐겨찾기 추가");
  assert.equal(await popup.inputValue("#editorItemTitle"), "남의 글");
  assert.equal(await popup.isVisible("#editorNotice"), false);
  await assertNowhere(popup, ["여름 앨범", "가족", "사진"], "저장 창에도 가려진 항목의 내용이 없다");
  await escapeClose(popup);

  // 잠금이 열려 있을 때는 평소처럼 알린다
  await openDoor(page, "개인", PIN);
  await startAdding(page, { url: "https://secret.example.com/album" });
  await page.click("#editorSave");
  await page.waitForSelector("#editorUrlError:not([hidden])");
  assert.match(await page.textContent("#editorUrlError"), /이미 저장한 주소입니다/);
  await page.click("#editorDialog [data-close]");
  await closed(page, "editorDialog");
  await context.close();
});

test("저장 창에 띄워 둔 항목이 그 사이 잠겼을 때: 다른 기기에서 건 잠금을 받으면 띄워 둔 내용을 거둔다. 채우던 중이면 처음 저장하는 주소처럼 다시 띄운다", async () => {
  const user = hs.freshUser();
  // 두 기기(휴대폰, 태블릿)가 잠금이 걸리기 전의 목록을 받아 두었다. 보관함 창은 닫아 둔다 (기기 안 보관소는 남는다).
  const stale = async () => {
    const one = await hs.device();
    // 저장 창이 무엇을 보여 주었는지 적어 둔다.
    //   __shown: [편집 창의 알림 | 제목 칸]
    //   __stayed: 잠금을 받은 뒤에도 (왼쪽 메뉴에 자물쇠가 생긴 뒤에도) 편집 창에 떠 있던 옛 제목
    await one.context.addInitScript(() => {
      window.__shown = [];
      window.__stayed = null;
      new MutationObserver(() => {
        const notice = document.querySelector("#editorNotice");
        const title = document.querySelector("#editorItemTitle")?.value;
        if (notice && !notice.hidden && notice.textContent) window.__shown.push(`${notice.textContent} | ${title}`);
        const locked = document.querySelector('#navFolders use[href="#i-lock"]');
        if (locked && document.querySelector("#editorDialog").open && title !== "밖에서 본 제목") window.__stayed = title;
      }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
    });
    await hs.login(one.page, user);
    return one;
  };
  const phone = await stale();
  await seed(phone.page, user, { lock: false });
  await phase(phone.page, "idle");
  const tablet = await stale();
  await waitTitleSet(tablet.page, ALL_TITLES);
  await phase(tablet.page, "idle");
  for (const one of [phone, tablet]) await one.page.goto("about:blank");

  // 그 사이 다른 기기에서 '개인'을 잠근다
  const mac = await hs.device();
  await hs.login(mac.page, user);
  await waitTitleSet(mac.page, ALL_TITLES);
  await lockFolder(mac.page, "개인", PIN);
  await hs.until(() => hs.lockRows(user), (r) => r.length === 2, "잠금이 서버에");
  await mac.context.close();

  // 잠금 줄을 받아 오는 것을 조금 늦춘다: 기기에 받아 둔 내용이 먼저 뜨고, 잠금은 그 뒤에 도착한다
  const slowLocks = (context, ms) =>
    context.route("**/rest/v1/storage_locks*", async (route) => {
      await new Promise((done) => setTimeout(done, ms));
      await route.continue();
    });

  // 1) 채우던 중: 잠긴 폴더에 있는 주소의 저장 창. 처음에는 기기에 있던 그 항목이 뜬다 (이 기기는 아직 잠금을 모른다).
  await slowLocks(phone.context, 1500);
  const first = await hs.openQuick(phone.context, phone.page, { url: "https://secret.example.com/diary", title: "밖에서 본 제목" });
  await first.waitForFunction(() => document.querySelector("#editorDialog")?.open && document.querySelector("#editorItemTitle").value === "비밀 일기");
  // 그 항목에 무언가 적던 중이었어도 마찬가지다 (적던 것도 그 항목의 내용과 함께 거둔다)
  await first.fill("#editorNote", "적던 메모");
  // 잠금을 받으면: 그 항목은 없는 것이 되고, 처음 저장하는 주소처럼 다시 뜬다
  await first.waitForFunction(() => document.querySelector("#editorDialog")?.open && document.querySelector("#editorItemTitle").value === "밖에서 본 제목", null, { timeout: 15000 });
  assert.deepEqual(await first.evaluate(() => [...new Set(window.__shown)]), ["이미 저장한 주소입니다. 내용을 고칠 수 있습니다. | 비밀 일기"], "잠금을 받기 전에는 기기에 있던 항목이 떠 있었다");
  assert.equal(await first.evaluate(() => window.__stayed), null, "잠금을 받은 뒤에는 한순간도 떠 있지 않았다");
  assert.equal(await first.textContent("#editorTitle"), "즐겨찾기 추가");
  assert.equal(await first.isVisible("#editorNotice"), false);
  assert.equal(await first.inputValue("#editorTags"), "");
  assert.equal(await first.inputValue("#editorNote"), "");
  assert.equal(await first.isChecked("#editorReading"), false);
  assert.deepEqual(await optionsOf(first, "#editorFolder"), [["", "폴더 없음"], ["개인", "개인 (잠김)"], ["일", "일"]]);
  assert.equal(await first.inputValue("#editorFolder"), "");
  await assertNowhere(first, ["비밀 일기", "속마음", "여름 앨범", "가족", "사진"], "저장 창에 가려진 항목의 내용이 남아 있지 않다");
  await escapeClose(first);

  // 2) '저장'을 누른 뒤: 하던 저장은 마저 하되, 창에는 내용 대신 알림만 보인다
  await slowLocks(tablet.context, 1500);
  const second = await hs.openQuick(tablet.context, tablet.page, { url: "https://secret.example.com/album", title: "밖에서 본 제목" });
  await second.waitForFunction(() => document.querySelector("#editorDialog")?.open && document.querySelector("#editorItemTitle").value === "여름 앨범");
  await second.fill("#editorNote", "저장 창에서 적은 메모");
  await second.click("#editorSave");
  // 알림이 뜨면 창이 곧 스스로 닫히므로, 볼 것을 한 번에 읽어 온다
  const told = await second.waitForFunction(
    (words) => {
      if (document.querySelector("#quickView").hidden || document.querySelector("#quickTitle").textContent !== "저장했습니다") return false;
      const html = document.documentElement.outerHTML;
      const values = [...document.querySelectorAll("input, textarea")].map((node) => node.value).join("\n");
      return {
        text: document.querySelector("#quickText").textContent,
        editorOpen: document.querySelector("#editorDialog").open,
        stayed: window.__stayed,
        found: words.filter((word) => html.includes(word) || values.includes(word)),
      };
    },
    ["비밀 일기", "속마음", "여름 앨범", "가족", "사진", "저장 창에서 적은 메모"],
    { timeout: 15000 },
  );
  assert.deepEqual(await told.jsonValue(), {
    text: "잠긴 폴더 '개인'에 넣었습니다. 잠금을 열면 보입니다. 이 창은 닫으셔도 됩니다.",
    editorOpen: false,
    // 잠금을 받은 뒤에는 편집 창이 한순간도 떠 있지 않았고, 닫힌 창에도 내용이 남아 있지 않다
    stayed: null,
    found: [],
  });
  const saved = await hs.until(() => hs.rows(user, "title, folder, note"), (r) => r.some((row) => row.note === "저장 창에서 적은 메모"), "고친 것이 서버에");
  assert.deepEqual(saved.filter((row) => row.note).map((row) => [row.title, row.folder]), [["여름 앨범", "개인/사진"]], "잠긴 폴더 안의 그 항목이 그대로 고쳐졌다");
  await tablet.context.close();

  // 3) 거꾸로, 잠금이 없어진 것을 받았을 때: 처음 저장하는 주소처럼 떠 있던 창이 이미 저장한 그 항목으로 바뀐다
  //    (휴대폰은 1)에서 잠금을 받아 두었다. 그 사이 다른 기기에서 잠금을 없앤다.)
  const again = await hs.device();
  await hs.login(again.page, user);
  await waitTitleSet(again.page, ["회의 자료"]);
  await openFolders(again.page);
  await folderAct(again.page, "개인", "unlock");
  await enterPin(again.page, PIN);
  await again.page.waitForSelector("#askDialog[open]");
  await again.page.click("#askOk");
  await waitFolderNotice(again.page, "'개인' 폴더의 잠금을 없앴습니다.");
  await hs.until(() => hs.lockedPaths(user), (paths) => paths.length === 0, "서버에서도 잠금이 없어졌다");
  await again.context.close();
  const third = await hs.openQuick(phone.context, phone.page, { url: "https://secret.example.com/diary", title: "밖에서 본 제목" });
  await third.waitForFunction(() => document.querySelector("#editorDialog")?.open && document.querySelector("#editorItemTitle").value === "비밀 일기", null, { timeout: 15000 });
  assert.equal(await third.textContent("#editorNotice"), "이미 저장한 주소입니다. 내용을 고칠 수 있습니다.");
  assert.equal(await third.inputValue("#editorFolder"), "개인");
  assert.deepEqual(
    await third.evaluate(() => [...new Set(window.__shown)]),
    ["이미 저장한 주소입니다. 내용을 고칠 수 있습니다. | 비밀 일기"],
    "다른 알림은 뜬 적이 없다",
  );
  await phone.context.close();
});

test("내보내기와 가져오기: 잠금이 닫혀 있으면 잠긴 폴더의 내용은 파일에 넣지 않는다. 잠금 정보는 어느 때에도 파일에 넣지 않는다", async () => {
  const user = hs.freshUser();
  const { context, page } = await hs.device();
  await hs.login(page, user);
  await seed(page, user);
  const exported = async (button) => {
    const [file] = await Promise.all([page.waitForEvent("download"), page.click(button)]);
    return readFile(await file.path(), "utf8");
  };
  const noLockRows = (text, label) => {
    assert.ok(!/pbkdf2/i.test(text), `${label}: 비밀번호의 확인값이 없다`);
    assert.ok(!/"locks"|"secret"|"kind"/.test(text), `${label}: 잠금 줄이 없다`);
  };

  // 잠금이 닫혀 있을 때
  await page.click("#settingsButton");
  const closedJson = await exported("#exportJsonButton");
  assert.equal(
    await page.textContent("#exportNotice"),
    "1개를 파일로 내보냈습니다. 잠긴 폴더의 내용은 넣지 않았습니다. 넣으려면 먼저 잠금을 여세요.",
  );
  await page.locator("#exportNotice").scrollIntoViewIfNeeded();
  await page.screenshot({ path: OUT + "lock-export-closed.png" });
  const closedBackup = JSON.parse(closedJson);
  assert.deepEqual(closedBackup.items.map((item) => item.title), ["회의 자료"]);
  assert.deepEqual(closedBackup.folders.map((folder) => folder.path), ["개인", "일"], "문의 이름만 빈 폴더로 들어간다");
  for (const word of HIDDEN) assert.ok(!closedJson.includes(word), `백업 파일에 '${word}'이(가) 없다`);
  noLockRows(closedJson, "닫힌 채 내보낸 백업 파일");
  const closedHtml = await exported("#exportHtmlButton");
  assert.ok(closedHtml.includes("<H3>개인</H3>") && closedHtml.includes("회의 자료"));
  for (const word of HIDDEN) assert.ok(!closedHtml.includes(word), `즐겨찾기 파일에 '${word}'이(가) 없다`);
  noLockRows(closedHtml, "닫힌 채 내보낸 즐겨찾기 파일");

  // 잠금이 열려 있을 때: 내용은 들어가고, 그렇다고 알린다. 잠금 줄은 여전히 없다.
  await page.click("#lockOpenButton");
  await enterPin(page, PIN);
  await page.waitForFunction(() => document.querySelector("#lockNotice").textContent === "잠금을 열었습니다.");
  assert.equal(await page.textContent("#lockLine"), "잠긴 폴더 1개 · 지금 열려 있습니다");
  await page.locator("#lockSection").scrollIntoViewIfNeeded();
  await page.screenshot({ path: OUT + "lock-settings-open.png" });
  const openJson = await exported("#exportJsonButton");
  assert.equal(await page.textContent("#exportNotice"), "3개를 파일로 내보냈습니다. 잠긴 폴더의 내용도 들어 있습니다. 파일은 잠기지 않습니다.");
  const openBackup = JSON.parse(openJson);
  assert.deepEqual(openBackup.items.map((item) => item.title).sort(), ALL_TITLES);
  assert.deepEqual(openBackup.folders.map((folder) => folder.path), ["개인", "개인/사진", "일"]);
  noLockRows(openJson, "열린 채 내보낸 백업 파일");
  const openHtml = await exported("#exportHtmlButton");
  assert.ok(openHtml.includes("비밀 일기") && openHtml.includes("<H3>사진</H3>"));
  noLockRows(openHtml, "열린 채 내보낸 즐겨찾기 파일");
  await page.click("#lockCloseButton");
  await page.waitForFunction(() => document.querySelector("#lockNotice").textContent === "잠갔습니다.");
  // 열려 있을 때 내보낸 수(잠긴 폴더의 것까지 센 수)는 다시 잠그면 거둔다
  assert.equal(await page.isVisible("#exportNotice"), false, "내보낸 수를 남겨 두지 않는다");
  assert.equal(await page.textContent("#exportNotice"), "");

  // 가져오기 (잠금이 닫혀 있다): 가려진 항목과 같은 주소는 '이미 있는 주소'로 센다. 잠긴 폴더로 들어간 것은 그렇다고 알린다.
  const bookmarks = (links) =>
    [
      "<!DOCTYPE NETSCAPE-Bookmark-file-1>",
      '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
      "<TITLE>Bookmarks</TITLE>",
      "<H1>Bookmarks</H1>",
      "<DL><p>",
      ...links,
      "</DL><p>",
    ].join("\n");
  await pickImportFile(
    page,
    "bookmarks.html",
    bookmarks([
      '    <DT><A HREF="https://secret.example.com/diary">겹치는 글</A>',
      '    <DT><A HREF="https://new.example.com/top">밖에 넣을 글</A>',
      "    <DT><H3>개인</H3>",
      "    <DL><p>",
      "        <DT><H3>새것</H3>",
      "        <DL><p>",
      '            <DT><A HREF="https://new.example.com/inside">안에 넣을 글</A>',
      "        </DL><p>",
      "    </DL><p>",
    ]),
  );
  assert.deepEqual(await importSummary(page), [
    ["파일에서 찾은 항목", "3개"],
    ["새로 넣을 항목", "2개"],
    ["보관함에 이미 있는 주소 (넣지 않음)", "1개"],
    ["웹 주소가 아닌 것 (넣지 않음)", "0개"],
    ["새로 만들 폴더", "1개"],
  ]);
  // 넣을 폴더를 제안하는 목록에도 문만 있다
  assert.deepEqual(await page.$$eval("#folderOptions option", (nodes) => nodes.map((n) => n.value)), ["개인", "일"]);
  await page.click("#importConfirm");
  await closed(page, "importDialog");
  await waitToast(page, "2개를 가져오고, 폴더 1개를 만들었습니다. 이 가운데 1개는 잠긴 폴더에 들어갔습니다. 잠금을 열면 보입니다.");
  await waitTitleSet(page, ["밖에 넣을 글", "회의 자료"]);
  await assertNowhere(page, ["안에 넣을 글", "새것"], "잠긴 폴더로 들어간 것은 보이지 않는다");
  // 넣을 폴더로 닫힌 문을 적어도 된다
  await pickImportFile(
    page,
    "more.html",
    bookmarks(['    <DT><A HREF="https://work.example.com/plan">이미 있는 글</A>', '    <DT><A HREF="https://new.example.com/prefixed">문에 넣을 글</A>']),
  );
  await page.fill("#importPrefix", "개인");
  assert.deepEqual((await importSummary(page)).slice(0, 3), [
    ["파일에서 찾은 항목", "2개"],
    ["새로 넣을 항목", "1개"],
    ["보관함에 이미 있는 주소 (넣지 않음)", "1개"],
  ]);
  await page.click("#importConfirm");
  await closed(page, "importDialog");
  await waitToast(page, "1개를 가져왔습니다. 이 가운데 1개는 잠긴 폴더에 들어갔습니다. 잠금을 열면 보입니다.");
  await hs.until(
    () => hs.rows(user),
    (r) => r.some((row) => row.url === "https://new.example.com/prefixed" && row.folder === "개인") && r.some((row) => row.folder === "개인/새것"),
    "가져온 것이 서버의 잠긴 폴더에 들어갔다",
  );

  // 백업 파일에 잠금 줄을 끼워 넣어도, 가져오기는 잠금을 만들지도 바꾸지도 않는다
  const before = await hs.lockRows(user);
  const forged = {
    ...openBackup,
    items: [...openBackup.items, { ...openBackup.items[0], url: "https://new.example.com/forged", title: "끼워 넣은 글", folder: "일" }],
    locks: [
      { kind: "folder", path: "일" },
      { kind: "pin", path: "", secret: "pbkdf2-sha256:1:AAAA:BBBB" },
    ],
  };
  await pickImportFile(page, "backup.json", JSON.stringify(forged));
  await page.click("#importConfirm");
  await closed(page, "importDialog");
  await waitTitleSet(page, ["끼워 넣은 글", "밖에 넣을 글", "회의 자료"]);
  await hs.until(() => hs.rows(user), (r) => r.some((row) => row.title === "끼워 넣은 글"), "가져온 항목이 서버에");
  await syncNow(page);
  await phase(page, "idle");
  assert.deepEqual(await hs.lockRows(user), before, "서버의 잠금 줄은 그대로다");
  assert.deepEqual(await navFolders(page), [
    { name: "개인", icon: "lock", count: null },
    { name: "일", icon: "folder", count: "2" },
  ]);
  await context.close();
});

test("폴더 비밀번호를 잊었을 때: 로그인 비밀번호가 맞으면 새로 정한다. 옛 번호는 듣지 않고 새 번호로 열린다. 설정에서 바꿀 수도 있다", async () => {
  const user = hs.freshUser();
  const { context, page } = await hs.device();
  await hs.login(page, user);
  await seed(page, user);
  const pinSecret = async () => (await hs.lockRows(user)).find((row) => row.kind === "pin")?.secret ?? "";
  const firstSecret = await pinSecret();
  assert.match(firstSecret, /^pbkdf2-sha256:600000:/);

  await page.click(door("개인"));
  await pinOpen(page, "잠금 열기");
  await page.click("#pinForgot");
  await page.waitForSelector("#accountDialog[open]");
  assert.equal(await page.evaluate(() => document.querySelector("#pinDialog").open), false);
  // 로그인 비밀번호를 적는 칸은 비밀번호 칸이 아니다 (브라우저가 저장하겠다고 묻지 않게). 글자는 가려서 보인다.
  const field = () =>
    page.$eval("#accountCheckText", (node) => ({
      type: node.type,
      auto: node.autocomplete,
      name: node.name,
      masked: getComputedStyle(node).webkitTextSecurity,
      value: node.value,
    }));
  assert.deepEqual(await field(), { type: "text", auto: "off", name: "gs-account-check", masked: "disc", value: "" });
  // 자판이 적은 것을 고치거나 배워 두지 않게 하는 표시들
  assert.deepEqual(
    await page.$eval("#accountCheckText", (node) => ["autocapitalize", "autocorrect", "spellcheck"].map((name) => node.getAttribute(name))),
    ["off", "off", "false"],
  );
  assert.doesNotMatch(await page.$eval("#accountCheckText", (node) => `${node.id} ${node.name}`), /pass|pw|비밀/i, "이름에 비밀번호라는 낱말이 없다");
  assert.equal(await page.locator('#accountDialog input[type="password"]').count(), 0);
  assert.equal(await page.textContent("#accountDialog label.field span"), "로그인 비밀번호");

  // 틀린 로그인 비밀번호: 알리고 칸을 비운다
  await page.fill("#accountCheckText", "wrong-password");
  await page.screenshot({ path: OUT + "lock-account.png" });
  await page.click("#accountOk");
  await page.waitForSelector("#accountError:not([hidden])");
  assert.equal(await page.textContent("#accountError"), "로그인 비밀번호가 맞지 않습니다.");
  assert.equal((await field()).value, "", "틀린 값은 칸에 남기지 않는다");
  // '보기'를 켜면 적은 글자가 보인다
  await page.check("#accountShow");
  assert.equal((await field()).masked, "none");
  await page.uncheck("#accountShow");
  assert.equal((await field()).masked, "disc");
  // 빈 채로 누르면
  await page.click("#accountOk");
  assert.equal(await page.textContent("#accountError"), "로그인 비밀번호를 넣어 주세요.");
  // 연결이 끊겼을 때
  hs.server.state.auth = "down";
  try {
    await page.fill("#accountCheckText", user.password);
    await page.click("#accountOk");
    await page.waitForFunction(() => /연결이 필요합니다/.test(document.querySelector("#accountError").textContent));
    assert.equal(await page.textContent("#accountError"), "연결이 필요합니다. 연결을 확인한 뒤 다시 해 주세요.");
    assert.equal((await field()).value, "");
  } finally {
    hs.server.state.auth = "ok";
  }
  // 서버가 너무 잦다고 막을 때와, 알 수 없는 답을 줄 때
  const isCheck = (url) => url.pathname.endsWith("/auth/v1/token") && url.searchParams.get("grant_type") === "password";
  for (const [status, text] of [
    [429, "잠시 뒤에 다시 해 주세요."],
    [500, "확인하지 못했습니다. 잠시 뒤에 다시 해 주세요."],
  ]) {
    await context.route(isCheck, (route) => route.fulfill({ status, contentType: "application/json", body: "{}" }), { times: 1 });
    await page.fill("#accountCheckText", user.password);
    await page.click("#accountOk");
    await page.waitForFunction((want) => document.querySelector("#accountError").textContent === want, text);
    assert.equal((await field()).value, "", "칸은 시도할 때마다 비운다");
  }

  // 로그인 비밀번호는 맞지만 목록을 주고받는 통로가 끊겨 있을 때: 서버와 지금 맞추지 못했으므로 새 번호를 정하러 가지 않는다
  hs.server.state.rest = "down";
  try {
    await page.fill("#accountCheckText", user.password);
    await page.click("#accountOk");
    await page.waitForFunction((want) => document.querySelector("#accountError").textContent === want, SYNC_FIRST);
    await page.screenshot({ path: OUT + "lock-account-sync.png" });
    assert.deepEqual([await isOpen(page, "accountDialog"), await isOpen(page, "pinDialog")], [true, false], "새 번호를 묻지 않는다");
    assert.equal((await field()).value, "");
    assert.equal(await page.textContent("#accountOk"), "확인", "다시 해 볼 수 있다");
  } finally {
    hs.server.state.rest = "ok";
  }

  // 맞는 로그인 비밀번호 → 새 폴더 비밀번호를 정한다. 두 번이 다르면 처음부터 다시 묻는다.
  await page.fill("#accountCheckText", user.password);
  await page.keyboard.press("Enter");
  await closed(page, "accountDialog");
  await pinOpen(page, "폴더 비밀번호 새로 정하기");
  assert.equal(await page.isVisible("#pinForgot"), false);
  await typePin(page, "135790");
  await page.waitForFunction(() => document.querySelector("#pinDialog").open && document.querySelector("#pinCaution").hidden);
  await typePin(page, "135791");
  await waitPinError(page, "두 번 입력한 숫자가 다릅니다.");
  assert.equal(await page.isVisible("#pinCaution"), true, "처음부터 다시 묻는다");
  await enterNewPin(page, "135790", "폴더 비밀번호 새로 정하기");
  // 새로 정하고 나면 잠금이 열려 있다
  await page.waitForSelector("#lockOpenRow:not([hidden])");
  await waitTitleSet(page, ["비밀 일기", "여름 앨범"]);
  const secondSecret = await hs.until(pinSecret, (secret) => secret !== firstSecret, "새 확인값이 서버에");
  assert.match(secondSecret, /^pbkdf2-sha256:600000:/);

  // 옛 번호는 듣지 않고, 새 번호로 열린다
  await lockNow(page);
  await page.click(door("개인"));
  await pinOpen(page, "잠금 열기");
  await typePin(page, PIN);
  await waitPinError(page, "비밀번호가 맞지 않습니다.");
  await typePin(page, "135790");
  await closed(page, "pinDialog");
  await page.waitForSelector("#lockOpenRow:not([hidden])");

  // 설정 창에서 바꾸기: 지금 쓰는 번호를 먼저 묻는다
  await page.click("#settingsButton");
  await page.click("#lockPinButton");
  await pinOpen(page, "폴더 비밀번호 바꾸기");
  assert.equal(await page.isVisible("#pinForgot"), true);
  await typePin(page, "0000");
  await waitPinError(page, "비밀번호가 맞지 않습니다.");
  await typePin(page, "135790");
  await enterNewPin(page, "8642", "폴더 비밀번호 바꾸기");
  await page.waitForFunction(() => document.querySelector("#lockNotice").textContent === "폴더 비밀번호를 바꿨습니다.");
  const lastSecret = await hs.until(pinSecret, (secret) => secret !== secondSecret, "바꾼 확인값이 서버에");
  await page.click("#lockCloseButton");
  await page.waitForFunction(() => document.querySelector("#lockNotice").textContent === "잠갔습니다.");
  await page.click("#lockOpenButton");
  await pinOpen(page, "잠금 열기");
  await typePin(page, "135790");
  await waitPinError(page, "비밀번호가 맞지 않습니다.");
  await typePin(page, "8642");
  await closed(page, "pinDialog");
  await page.waitForFunction(() => document.querySelector("#lockNotice").textContent === "잠금을 열었습니다.");

  // 설정 창의 '비밀번호를 잊었어요': 그만두면 아무것도 바뀌지 않고, 적던 것은 지운다
  await page.click("#lockForgotButton");
  await page.waitForSelector("#accountDialog[open]");
  await page.fill("#accountCheckText", "아무 글자");
  await page.click("#accountCancel");
  await closed(page, "accountDialog");
  assert.equal(await page.inputValue("#accountCheckText"), "", "그만둘 때에도 적은 것을 지운다");
  await page.waitForTimeout(500);
  assert.equal(await pinSecret(), lastSecret);
  await context.close();
});

test("잠금 없애기: 잠금이 닫혀 있으면 폴더 비밀번호를 먼저 묻는다. 없앤 뒤에는 비밀번호 없이 보이고, 다시 걸 때는 번호를 묻지 않는다", async () => {
  const user = hs.freshUser();
  const { context, page } = await hs.device();
  await hs.login(page, user);
  await seed(page, user);

  await openFolders(page);
  await folderAct(page, "개인", "unlock");
  // 먼저 비밀번호를 묻는다. 그만두면 아무 일도 없다.
  await pinOpen(page, "잠금 열기");
  await page.click("#pinCancel");
  await closed(page, "pinDialog");
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => document.querySelector("#askDialog").open), false);
  assert.deepEqual(await hs.lockedPaths(user), ["개인"]);
  assert.deepEqual(await managed(page), ["개인", "일"]);

  await folderAct(page, "개인", "unlock");
  await enterPin(page, PIN);
  await page.waitForSelector("#askDialog[open]");
  assert.equal(await page.textContent("#askTitle"), "잠금 없애기");
  assert.equal(await page.textContent("#askMessage"), "'개인' 폴더의 잠금을 없앱니다. 비밀번호 없이 볼 수 있게 됩니다.");
  assert.equal(await page.textContent("#askOk"), "잠금 없애기");
  await page.screenshot({ path: OUT + "lock-remove.png" });
  await page.click("#askOk");
  await closed(page, "askDialog");
  await waitFolderNotice(page, "'개인' 폴더의 잠금을 없앴습니다.");
  assert.deepEqual(await managed(page), ["개인", "개인/사진", "일"]);
  assert.equal(await page.getAttribute('#foldersTree .fm-item[data-path="개인"] use', "href"), "#i-folder");
  assert.deepEqual(await lockButtons(page), ["잠금 걸기"]);
  await closeFolders(page);
  await hs.until(() => hs.lockedPaths(user), (paths) => paths.length === 0, "서버에서도 잠금이 없어졌다");
  assert.equal(await page.isVisible("#lockOpenRow"), false, "잠근 폴더가 없으면 열어 둘 것도 없다");
  await page.click('#navViews [data-view="all"]');
  await waitTitleSet(page, ALL_TITLES);
  await page.click("#settingsButton");
  assert.equal(await page.textContent("#lockLine"), "잠긴 폴더가 없습니다. 폴더 관리에서 폴더를 고르고 '잠금 걸기'를 누르면 잠깁니다.");
  await page.click("#settingsDialog [data-close]");
  await closed(page, "settingsDialog");

  // 다시 잠금 걸기: 폴더 비밀번호가 이미 있으므로 묻지 않고 바로 잠근다.
  // 조금 전에 번호를 넣어 잠금을 열었지만, 잠근 폴더가 하나도 없어졌을 때 열어 둔 것도 끝났다. 그래서 새로 잠근 폴더는 바로 가려진다.
  await openFolders(page);
  await folderAct(page, "일", "lock");
  await waitFolderNotice(page, "'일' 폴더를 잠갔습니다. 안을 보려면 비밀번호가 필요합니다.");
  assert.equal(await page.evaluate(() => document.querySelector("#pinDialog").open), false);
  assert.equal(await page.textContent('#foldersTree .fm-item[data-path="일"] .fm-count'), "잠김");
  await closeFolders(page);
  await waitTitleSet(page, ["비밀 일기", "여름 앨범"]);
  assert.equal(await page.isVisible("#lockOpenRow"), false);

  // 새로 고쳐도, 잠금을 없앤 폴더는 비밀번호 없이 보인다
  await page.reload();
  await page.waitForSelector("#appView:not([hidden])");
  await waitTitleSet(page, ["비밀 일기", "여름 앨범"]);
  await phase(page, "idle");

  // 잠금을 연 채로 걸면: 잠갔지만 지금은 보인다고 알린다
  await openFolders(page);
  await folderAct(page, "일", "open");
  await enterPin(page, PIN);
  await waitFolderNotice(page, "잠금을 열었습니다.");
  await folderAct(page, "개인/사진", "lock");
  await waitFolderNotice(page, "'개인 / 사진' 폴더를 잠갔습니다. 지금은 잠금이 열려 있어 보입니다.");
  // 잠긴 폴더 안의 폴더에 따로 건 잠금: 윗단계를 잠그면 그 안에 든다
  await folderAct(page, "개인", "lock");
  await waitFolderNotice(page, "'개인' 폴더를 잠갔습니다. 지금은 잠금이 열려 있어 보입니다.");
  await pickFolder(page, "개인/사진");
  assert.deepEqual(await lockButtons(page), ["잠금 없애기"]);
  assert.equal(await page.textContent("#foldersLockHint"), "이 잠금을 없애도, 위의 '개인' 폴더가 잠겨 있어 계속 잠깁니다.");
  await closeFolders(page);
  await hs.until(() => hs.lockedPaths(user), (paths) => paths.join() === "개인,개인/사진,일", "잠금 셋이 서버에");
  await page.click("#settingsButton");
  assert.equal(await page.textContent("#lockLine"), "잠긴 폴더 2개 · 지금 열려 있습니다", "문의 수만 센다 (문 안에 따로 건 잠금은 세지 않는다)");
  await page.click("#settingsDialog [data-close]");
  await closed(page, "settingsDialog");

  // 잠금을 연 채로 잠근 폴더를 지우며 항목을 밖으로 꺼낸다: 잠금도 없어지고, 꺼낸 항목은 비밀번호 없이 보인다고 알린다
  await openFolders(page);
  await folderAct(page, "일", "delete");
  await page.waitForSelector("#folderDeleteDialog[open]");
  await page.selectOption("#folderDeleteTarget", { value: "" });
  await page.click("#folderDeleteOk");
  await closed(page, "folderDeleteDialog");
  await waitFolderNotice(page, "'일' 폴더를 삭제했습니다. 항목 1개는 폴더에서 꺼냈습니다. 이 폴더의 잠금도 없앴습니다. 옮긴 항목은 이제 비밀번호 없이 보입니다.");
  await closeFolders(page);
  await hs.until(() => hs.lockedPaths(user), (paths) => paths.join() === "개인,개인/사진", "지운 폴더의 잠금이 서버에서도 없어졌다");

  // 잠긴 폴더 안에 따로 잠근 폴더를 지워 잠금만 남았을 때: 없애도 윗단계의 잠금 때문에 계속 가려진다고 알린다
  await openFolders(page);
  await folderAct(page, "개인/사진", "delete");
  await page.waitForSelector("#folderDeleteDialog[open]");
  await page.check('#folderDeleteForm input[name="folderDeleteMode"][value="trash"]');
  await page.click("#folderDeleteOk");
  await closed(page, "folderDeleteDialog");
  await waitFolderNotice(page, "휴지통에 이 폴더의 항목이 남아 있어 잠금은 그대로 둡니다.");
  await closeFolders(page);
  await page.click("#settingsButton");
  await page.waitForSelector("#lockLeftovers:not([hidden])");
  assert.deepEqual(await page.$$eval("#lockLeftoverList li span", (nodes) => nodes.map((n) => n.textContent)), ["개인 / 사진"]);
  // 이것도 잠금을 없애는 일이다: 서버와 지금 맞추지 못하면 묻지도 않고 그만둔다
  await context.setOffline(true);
  await page.click("#lockLeftoverList li button");
  assert.deepEqual(await answerOf(page, "#lockNotice"), { dialog: "", notice: SYNC_FIRST }, "끊긴 채로는 남은 잠금도 없애지 못한다");
  await context.setOffline(false);
  await phase(page, "idle");
  // 이 기기가 모르는 사이 다른 기기에서 폴더 비밀번호를 바꿨다면 (서버의 확인값을 다른 번호의 것으로 바꿔 둔다):
  // 없애려고 누를 때 먼저 서버와 맞추고, 새 번호를 받는 순간 다시 잠긴다. 가려진 잠금의 이름을 적은 물음 창은 뜨지 않는다.
  await hs.db.pool.query("update public.storage_locks set secret = $2, edited_at = now() where user_id = $1 and kind = 'pin'", [
    user.id,
    await makeVerifier("1357"),
  ]);
  await page.click("#lockLeftoverList li button");
  assert.deepEqual(await answerOf(page, "#lockNotice"), { dialog: "", notice: PIN_CHANGED_ELSEWHERE });
  await page.waitForTimeout(800);
  assert.equal(await isOpen(page, "askDialog"), false, "다시 잠겼으면 잠금을 없앨지 묻지 않는다");
  assert.deepEqual(await settingsLockButtons(page), ["비밀번호 바꾸기", "잠금 열기", "비밀번호를 잊었어요"]);
  await assertNowhere(page, HIDDEN, "다시 잠긴 뒤에는 남은 잠금의 이름도 화면 어디에 없다");
  assert.deepEqual(await hs.lockedPaths(user), ["개인", "개인/사진"]);
  // 새 번호로 잠금을 열면 다시 없앨 수 있다
  await page.click("#lockOpenButton");
  await enterPin(page, "1357");
  await lockNoticeIs(page, "잠금을 열었습니다.");
  await page.waitForSelector("#lockLeftovers:not([hidden])");
  await page.click("#lockLeftoverList li button");
  await page.waitForSelector("#askDialog[open]");
  assert.equal(
    await page.textContent("#askMessage"),
    "'개인 / 사진' 폴더는 지금 없고 잠금만 남아 있습니다. 이 잠금을 없앱니다.\n위의 '개인' 폴더가 잠겨 있어, 이 폴더에 있다가 휴지통으로 간 항목은 계속 가려집니다.",
  );
  await page.click("#askOk");
  await closed(page, "askDialog");
  await page.waitForFunction(() => document.querySelector("#lockNotice").textContent === "'개인 / 사진'에 남아 있던 잠금을 없앴습니다.");
  await page.click("#settingsDialog [data-close]");
  await closed(page, "settingsDialog");
  await hs.until(() => hs.lockedPaths(user), (paths) => paths.join() === "개인", "남아 있던 잠금이 서버에서도 없어졌다");

  await lockNow(page);
  await page.click('#navViews [data-view="all"]');
  await waitTitleSet(page, ["회의 자료"], "꺼낸 항목은 잠가도 보인다");
  await page.click('#navTrash [data-view="trash"]');
  await page.waitForFunction(() => document.querySelector("#listTitle").textContent === "휴지통");
  assert.deepEqual(await titles(page), [], "윗단계가 잠겨 있어, 휴지통으로 간 항목은 계속 가려진다");

  // 다른 기기에서 이 잠금을 이미 없앴다면 (이 기기는 아직 모른다): '잠금 없애기'를 누르면 먼저 서버와 맞추고,
  // 번호도 묻지 않고 없앨지도 묻지 않는다. 잠금이 없다고 알린다.
  await hs.db.pool.query("update public.storage_locks set deleted_at = now(), edited_at = now() where user_id = $1 and kind = 'folder' and path = '개인'", [user.id]);
  await openFolders(page);
  await folderAct(page, "개인", "unlock");
  assert.deepEqual(await answerOf(page, "#foldersNotice"), { dialog: "", notice: "이 폴더에는 잠금이 걸려 있지 않습니다." });
  assert.deepEqual(await lockButtons(page), ["잠금 걸기"]);
  await closeFolders(page);
  await context.close();
});

test("로그아웃: 잠금을 열어 둔 채 로그아웃하면 화면 뒤에 남는 것이 없고, 같은 창에서 다시 로그인해도 닫혀 있다", async () => {
  const user = hs.freshUser();
  const { context, page } = await hs.device();
  await hs.login(page, user);
  await seed(page, user);
  await openDoor(page, "개인", PIN);
  await page.click('#navViews [data-view="all"]');
  await waitTitleSet(page, ALL_TITLES);
  await phase(page, "idle");

  // 연결이 끊긴 채 폴더를 하나 더 잠가 둔다. 올리지 못한 잠금도 로그아웃하면 사라지므로, 묻는 글의 수에 들어가야 한다.
  await context.setOffline(true);
  await lockFolder(page, "일");
  await closeFolders(page);

  // 로그아웃 (화면을 가려 둔 채였더라도 로그인 화면은 보여야 한다)
  await page.evaluate(() => {
    document.documentElement.dataset.cover = "1";
  });
  await page.evaluate(() => document.querySelector("#settingsButton").click());
  await page.evaluate(() => document.querySelector("#logoutButton").click());
  await page.waitForSelector("#askDialog[open]", { state: "attached" });
  assert.equal(
    await page.textContent("#askMessage"),
    "아직 서버에 올리지 못한 변경이 1건 있습니다.\n로그아웃하면 그 변경은 이 기기에서 사라집니다.",
    "올리지 못한 잠금도 센다",
  );
  await page.evaluate(() => document.querySelector("#askOk").click());
  await page.waitForFunction(() => !document.querySelector("#loginView").hidden, null, { timeout: 15000 });
  assert.equal(await page.evaluate(() => document.documentElement.dataset.cover ?? null), null, "가린 것을 걷는다");
  await page.waitForSelector("#loginView:not([hidden])");
  await assertNowhere(page, [...ALL_TITLES, ...HIDDEN, "개인", "업무"], "로그아웃한 뒤에는 문서 어디에도 목록의 것이 남아 있지 않다");
  await context.setOffline(false);

  // 같은 창에서 (새로 고치지 않고) 다시 로그인한다: 잠금은 닫혀 있고, 받아 오는 동안에도 한 번도 비치지 않는다
  await page.evaluate((list) => {
    const seen = new Set();
    window.__leaked = seen;
    const check = () => {
      const text = document.documentElement.textContent || "";
      for (const word of list) if (text.includes(word)) seen.add(word);
    };
    new MutationObserver(check).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  }, HIDDEN);
  await page.fill("#loginEmail", user.email);
  await page.fill("#loginPassword", user.password);
  await page.click("#loginSubmit");
  await page.waitForSelector("#appView:not([hidden])");
  await waitTitleSet(page, ["회의 자료"]);
  await phase(page, "idle");
  assert.equal(await page.isVisible("#lockOpenRow"), false, "다시 로그인하면 잠금은 닫혀 있다");
  assert.deepEqual(await navFolders(page), [
    { name: "개인", icon: "lock", count: null },
    { name: "일", icon: "folder", count: "1" },
  ]);
  assert.deepEqual(await leaked(page), [], "다시 받아 오는 동안 한 번도 화면에 나오지 않았다");
  await context.close();
});

test("로그인이 풀렸을 때: 잠금을 열어 둔 채였어도, 다시 로그인하면 잠금은 닫혀 있다 (기기에 받아 둔 목록은 지워지지 않는다)", async () => {
  const user = hs.freshUser();
  const { context, page } = await hs.device();
  await hs.login(page, user);
  await seed(page, user);
  await openDoor(page, "개인", PIN);
  await page.click('#navViews [data-view="all"]');
  await waitTitleSet(page, ALL_TITLES);
  await phase(page, "idle");

  // 잠긴 폴더의 이름이 적힌 알림이 떠 있는 채로 로그인이 풀린다
  await page.click("#selectButton");
  await page.click(itemRow("비밀 일기"));
  await page.click("#bulkMove");
  await page.waitForSelector("#askDialog[open]");
  await page.selectOption("#askSelect", { value: "개인/사진" });
  await page.click("#askOk");
  await waitToast(page, "1개를 '개인 / 사진'(으)로 옮겼습니다.");
  await phase(page, "idle");

  // 다른 창이 로그인 정보를 지웠다고 알려 온다 (로그아웃과 달리, 기기 안 보관소는 그대로 남는다)
  await page.evaluate((id) => {
    const channel = new BroadcastChannel(`gaegol-storage:${id}`);
    channel.postMessage({ type: "signed-out" });
    channel.close();
  }, user.id);
  await page.waitForSelector("#loginView:not([hidden])");
  assert.match(await page.textContent("#loginError"), /로그인이 풀렸습니다/);
  await assertNowhere(page, [...ALL_TITLES, ...HIDDEN, "개인", "업무"], "로그인 화면 뒤에 목록의 것이 남아 있지 않다 (떠 있던 알림에도)");

  // 같은 창에서 다시 로그인한다. 기기에 남아 있던 목록이 바로 그려지는데, 잠긴 폴더의 것은 한 번도 나오지 않는다.
  await page.evaluate((list) => {
    const seen = new Set();
    window.__leaked = seen;
    const check = () => {
      const text = document.documentElement.textContent || "";
      for (const word of list) if (text.includes(word)) seen.add(word);
    };
    new MutationObserver(check).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  }, HIDDEN);
  await page.fill("#loginEmail", user.email);
  await page.fill("#loginPassword", user.password);
  await page.click("#loginSubmit");
  await page.waitForSelector("#appView:not([hidden])");
  await waitTitleSet(page, ["회의 자료"]);
  await phase(page, "idle");
  assert.equal(await page.isVisible("#lockOpenRow"), false, "다시 로그인하면 잠금은 닫혀 있다");
  assert.deepEqual(await navFolders(page), [
    { name: "개인", icon: "lock", count: null },
    { name: "일", icon: "folder", count: "1" },
  ]);
  assert.deepEqual(await leaked(page), [], "한 번도 화면에 나오지 않았다");
  // 폴더 비밀번호를 넣으면 다시 보인다
  await openDoor(page, "개인", PIN);
  await page.click('#navViews [data-view="all"]');
  await waitTitleSet(page, ALL_TITLES);
  await context.close();
});

test("서버가 준비되지 않았을 때: 잠금 표가 없으면 SQL 을 다시 실행하라고 알리고, 나머지는 평소대로 된다. 아직 맞추지 못한 기기에서는 시작하지 않는다", async () => {
  // 옛 준비 SQL 만 실행한 서버 (잠금 표가 없다)
  const old = await hs.serveApart({ withSchema: "v1" });
  const rows = (user) => hs.rows(user, undefined, old.db.pool);
  const user = hs.freshUser();
  const { context, page } = await hs.device();
  await hs.login(page, user, old.server.url);
  await seed(page, user, { lock: false, rows });
  await openFolders(page);
  await folderAct(page, "개인", "lock");
  await waitFolderNotice(page, "폴더 잠금을 쓰려면 Supabase 에서 준비 SQL 을 한 번 더 실행해 주세요.");
  assert.equal(await page.getAttribute("#foldersNotice", "class"), "notice problem");
  assert.equal(await page.evaluate(() => document.querySelector("#pinDialog").open), false, "비밀번호를 정하는 창은 뜨지 않는다");
  await page.screenshot({ path: OUT + "lock-old-server.png" });
  await closeFolders(page);
  await page.click("#settingsButton");
  assert.equal(await page.textContent("#lockLine"), "폴더 잠금을 쓰려면 Supabase 에서 준비 SQL 을 한 번 더 실행해 주세요.");
  assert.deepEqual(await page.$$eval("#lockSection .button-row button:not([hidden])", (nodes) => nodes.map((n) => n.textContent)), []);
  await page.click("#diagnoseButton");
  await page.waitForFunction(() => /브라우저:/.test(document.querySelector("#diagnosisText").textContent));
  assert.match(await page.textContent("#diagnosisText"), /서버의 잠금 표: 표가 아직 없음 \(폴더 잠금을 쓰려면 준비 SQL 을 한 번 더 실행해야 함\)/);
  await page.click("#settingsDialog [data-close]");
  await closed(page, "settingsDialog");
  // 나머지는 평소대로: 저장하고, 서버에 올라간다
  await add(page, { url: "https://work.example.com/more", title: "옛 서버에서도 저장", folder: "일" });
  await hs.until(() => rows(user), (r) => r.some((row) => row.title === "옛 서버에서도 저장"), "옛 서버에 올라갔다");
  await waitTitleSet(page, [...ALL_TITLES, "옛 서버에서도 저장"]);

  // 준비 SQL 을 다시 실행하고 한 번 맞추면 쓸 수 있다
  await old.db.applySchema();
  await syncNow(page);
  await phase(page, "idle");
  await page.click("#settingsButton");
  await page.waitForFunction(() => /아직 쓰지 않습니다/.test(document.querySelector("#lockLine").textContent));
  assert.equal(await page.textContent("#lockLine"), "아직 쓰지 않습니다. 폴더 관리에서 폴더를 고르고 '잠금 걸기'를 누르면 시작합니다.");
  assert.deepEqual(await page.$$eval("#lockSection .button-row button:not([hidden])", (nodes) => nodes.map((n) => n.textContent)), ["비밀번호 정하기"]);
  await page.click("#settingsDialog [data-close]");
  await closed(page, "settingsDialog");
  await lockFolder(page, "개인", PIN);
  await closeFolders(page);
  await waitTitleSet(page, ["옛 서버에서도 저장", "회의 자료"]);

  // 잠금을 쓰던 중에 서버의 잠금 표가 없어졌다 (서버를 옛 상태로 되돌렸다). 맞추기는 끝나도 잠금 표는 맞추지 못한 것이므로,
  // 번호를 바꾸거나 잠금을 없애지 않고 준비 SQL 을 실행하라고 알린다.
  const SQL_AGAIN = "폴더 잠금을 쓰려면 Supabase 에서 준비 SQL 을 한 번 더 실행해 주세요.";
  await hs.until(() => hs.lockRows(user, old.db.pool), (r) => r.length === 2, "잠금이 옛 서버에");
  await phase(page, "idle");
  await old.db.pool.query("drop table public.storage_locks cascade");
  await page.click("#settingsButton");
  assert.equal(await page.textContent("#lockPinButton"), "비밀번호 바꾸기");
  await page.click("#lockPinButton");
  assert.deepEqual(await answerOf(page, "#lockNotice"), { dialog: "", notice: SQL_AGAIN }, "잠금 표를 맞추지 못했으면 번호를 바꾸지 못한다");
  assert.equal(await page.getAttribute("#lockNotice", "class"), "notice problem");
  await closeSettings(page);
  await openFolders(page);
  await folderAct(page, "개인", "unlock");
  assert.deepEqual(await answerOf(page, "#foldersNotice"), { dialog: "", notice: SQL_AGAIN }, "잠금 표를 맞추지 못했으면 잠금을 없애지 못한다");
  await closeFolders(page);
  await waitTitleSet(page, ["옛 서버에서도 저장", "회의 자료"]);
  await context.close();

  // 서버와 아직 한 번도 맞추지 못한 기기: 다른 기기에서 이미 정한 비밀번호나 잠근 폴더를 모를 수 있으므로 시작하지 않는다
  const away = await hs.serve({ requestTimeoutMs: 1500 });
  const other = hs.freshUser();
  const second = await hs.device();
  away.state.rest = "down";
  await hs.login(second.page, other, away.url);
  await phase(second.page, "offline");
  await openFolders(second.page);
  await makeFolder(second.page, "개인");
  await folderAct(second.page, "개인", "lock");
  await waitFolderNotice(second.page, "서버와 한 번 맞춘 뒤에 쓸 수 있습니다. 연결을 확인해 주세요.");
  assert.equal(await second.page.evaluate(() => document.querySelector("#pinDialog").open), false);
  await closeFolders(second.page);
  await second.page.click("#settingsButton");
  assert.equal(await second.page.textContent("#lockLine"), "서버와 한 번 맞춘 뒤에 쓸 수 있습니다. 연결을 확인해 주세요.");
  await second.page.click("#settingsDialog [data-close]");
  await closed(second.page, "settingsDialog");
  away.state.rest = "ok";
  await syncNow(second.page);
  await phase(second.page, "idle");
  await lockFolder(second.page, "개인", PIN);
  await closeFolders(second.page);
  await second.context.close();
});

test("비밀번호 정보를 받지 못했을 때: 잠근 폴더는 받았는데 비밀번호의 확인값이 없으면, 숫자를 받지 않고 번호를 새로 정하지도 않는다. 잊었을 때의 길로만 새로 정한다", async () => {
  const NOT_RECEIVED = "폴더 비밀번호 정보를 아직 받지 못했습니다. 연결을 확인한 뒤 다시 해 주세요.";
  const user = hs.freshUser();
  const first = await hs.device();
  await hs.login(first.page, user);
  await seed(first.page, user);
  await first.context.close();
  // 서버에 잠근 폴더의 줄만 남긴다 (비밀번호의 확인값이 아직 올라오지 않았을 때와 같다)
  await hs.db.pool.query("delete from public.storage_locks where user_id = $1 and kind = 'pin'", [user.id]);
  assert.deepEqual((await hs.lockRows(user)).map((row) => [row.kind, row.path]), [["folder", "개인"]]);

  const { context, page } = await hs.device();
  await watchLeaks(page, HIDDEN);
  await hs.login(page, user);
  await waitTitleSet(page, ["회의 자료"]);
  await phase(page, "idle");
  assert.deepEqual(await navFolders(page), [
    { name: "개인", icon: "lock", count: null },
    { name: "일", icon: "folder", count: "1" },
  ]);

  // 문을 누르면 창은 뜨지만, 견줘 볼 것이 없으니 숫자를 받지 않는다
  await page.click(door("개인"));
  await pinOpen(page, "잠금 열기");
  assert.equal(await pinError(page), NOT_RECEIVED);
  assert.equal(await page.locator("#pinPad button:not([disabled])").count(), 0, "숫자 단추가 꺼져 있다");
  await page.keyboard.type(PIN);
  await page.keyboard.press("Enter");
  assert.equal(await pinDots(page), 0, "자판으로도 들어가지 않는다");
  assert.equal(await page.isVisible("#pinForgot"), true, "잊었을 때의 길은 열려 있다");
  await page.click("#pinCancel");
  await closed(page, "pinDialog");
  assert.equal(await page.isVisible("#lockOpenRow"), false);

  // 잠금 걸기: 여기서 번호를 새로 정하면 있던 번호를 덮어쓰게 되므로, 하지 않는다
  await openFolders(page);
  await folderAct(page, "일", "lock");
  await waitFolderNotice(page, NOT_RECEIVED);
  assert.equal(await page.evaluate(() => document.querySelector("#pinDialog").open), false, "번호를 새로 정하는 창이 뜨지 않는다");
  await closeFolders(page);

  // 설정 창: 번호를 정하는 단추는 없고, '잠금 열기'와 '비밀번호를 잊었어요'만 있다
  await page.click("#settingsButton");
  await page.waitForFunction(() => /잠긴 폴더 1개/.test(document.querySelector("#lockLine").textContent));
  assert.equal(await page.textContent("#lockLine"), "잠긴 폴더 1개 · 지금 잠겨 있습니다");
  assert.deepEqual(
    await page.$$eval("#lockSection .button-row button:not([hidden])", (nodes) => nodes.map((n) => n.textContent)),
    ["잠금 열기", "비밀번호를 잊었어요"],
  );
  assert.deepEqual((await hs.lockRows(user)).map((row) => [row.kind, row.path]), [["folder", "개인"]], "서버에 새로 올라간 것이 없다");

  // 잊었을 때의 길: 로그인 비밀번호가 맞으면 새로 정하고, 그 번호로 열린다
  await page.click("#lockForgotButton");
  await page.waitForSelector("#accountDialog[open]");
  await page.fill("#accountCheckText", user.password);
  await page.click("#accountOk");
  await closed(page, "accountDialog");
  await enterNewPin(page, "9753", "폴더 비밀번호 새로 정하기");
  await page.waitForFunction(() => document.querySelector("#lockNotice").textContent === "폴더 비밀번호를 새로 정하고 잠금을 열었습니다.");
  await page.click("#settingsDialog [data-close]");
  await closed(page, "settingsDialog");
  await page.click('#navViews [data-view="all"]');
  await waitTitleSet(page, ALL_TITLES);
  await hs.until(() => hs.lockRows(user), (r) => r.some((row) => row.kind === "pin" && /^pbkdf2-sha256:600000:/.test(row.secret)), "새 확인값이 서버에");
  await lockNow(page);
  await openDoor(page, "개인", "9753");
  await context.close();
});

test("비밀번호를 견줄 수 없는 브라우저: 폴더 잠금을 쓸 수 없다고 알리고, 번호를 묻거나 잠금을 걸지 않는다. 잠긴 폴더는 가려진 채로 있다", async () => {
  const NO_CRYPTO = "이 브라우저에서는 폴더 잠금을 쓸 수 없습니다.";
  const user = hs.freshUser();
  const first = await hs.device();
  await hs.login(first.page, user);
  await seed(first.page, user);
  await first.context.close();

  const { context, page } = await hs.device();
  // https 가 아닌 주소에서 브라우저가 그러듯, 비밀번호를 견주는 데 쓰는 기능(crypto.subtle)이 없다
  await page.addInitScript(() => Object.defineProperty(Crypto.prototype, "subtle", { get: () => undefined, configurable: true }));
  await watchLeaks(page, HIDDEN);
  await hs.login(page, user);
  assert.equal(await page.evaluate(() => globalThis.crypto.subtle), undefined);
  await waitTitleSet(page, ["회의 자료"]);
  await phase(page, "idle");
  assert.deepEqual(await navFolders(page), [
    { name: "개인", icon: "lock", count: null },
    { name: "일", icon: "folder", count: "1" },
  ]);
  const pinShown = () => page.evaluate(() => document.querySelector("#pinDialog").open || document.querySelector("#accountDialog").open);

  // 문을 눌러도 번호를 묻지 않고 까닭을 알린다
  await page.click(door("개인"));
  await waitToast(page, NO_CRYPTO);
  assert.equal(await pinShown(), false);
  assert.equal(await page.textContent("#emptyState strong"), "잠긴 폴더입니다");

  // 폴더 관리 창: 잠금을 걸지 않는다 (걸면 이 브라우저에서는 다시 열 수 없다). 잠금 열기와 없애기도 마찬가지다.
  for (const [path, act] of [["일", "lock"], ["개인", "open"], ["개인", "unlock"]]) {
    await openFolders(page);
    await folderAct(page, path, act);
    await waitFolderNotice(page, NO_CRYPTO);
    assert.equal(await folderNotice(page), NO_CRYPTO, `${path}: ${act}`);
    assert.equal(await pinShown(), false);
    assert.equal(await page.evaluate(() => document.querySelector("#askDialog").open), false);
    await closeFolders(page);
  }

  // 설정 창: 비밀번호 바꾸기, 잠금 열기, 잊었어요
  await page.click("#settingsButton");
  for (const button of ["#lockPinButton", "#lockOpenButton", "#lockForgotButton"]) {
    await page.click("#settingsDialog h2");
    await page.click(button);
    await page.waitForFunction((want) => document.querySelector("#lockNotice").textContent === want, NO_CRYPTO);
    assert.equal(await pinShown(), false, button);
    // 다음 단추를 보기 전에 알림이 지워졌다가 다시 뜨는 것을 볼 수 있게 한다
    await page.evaluate(() => {
      document.querySelector("#lockNotice").textContent = "";
    });
  }
  await page.click("#settingsDialog [data-close]");
  await closed(page, "settingsDialog");

  assert.deepEqual(await hs.lockedPaths(user), ["개인"], "서버의 잠금은 그대로다");
  await assertNowhere(page, HIDDEN, "잠긴 폴더의 것은 어디에도 없다");
  assert.deepEqual(await leaked(page), []);
  await context.close();
});

test("번호를 누르는 창: 글자를 적는 칸이 없다. 숫자 단추와 자판(숫자, 지우기, 엔터, Esc)으로만 넣고, 12자리까지만 받는다", async () => {
  const user = hs.freshUser();
  const { context, page } = await hs.device();
  await hs.login(page, user);
  await seed(page, user);
  await page.click(door("개인"));
  await pinOpen(page, "잠금 열기");

  // 브라우저가 비밀번호로 여겨 저장하겠다고 묻지 않도록, 이 창에는 적는 칸이 하나도 없다
  assert.equal(await page.locator("#pinDialog input, #pinDialog textarea, #pinDialog select, #pinDialog [contenteditable]").count(), 0);
  assert.equal(await page.locator("#pinDialog form").count(), 0);
  assert.deepEqual(
    await page.$$eval("#pinPad button", (nodes) => nodes.map((n) => n.textContent)),
    ["1", "2", "3", "4", "5", "6", "7", "8", "9", "지우기", "0", "확인"],
  );
  assert.equal(await page.getAttribute("#pinError", "role"), "alert");
  assert.equal(await page.getAttribute("#pinCount", "aria-live"), "polite");

  // 자판: 숫자(숫자판 포함), 지우기
  await page.keyboard.type("12");
  // 숫자판의 3 (NumLock 이 켜져 있을 때 브라우저가 알려 주는 모양 그대로)
  await page.evaluate(() => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "3", code: "Numpad3", location: 3, bubbles: true, cancelable: true })));
  assert.equal(await pinDots(page), 3);
  assert.equal(await page.textContent("#pinCount"), "3자리를 넣었습니다.");
  await page.keyboard.press("Backspace");
  assert.equal(await pinDots(page), 2);
  // 글자와 기호는 받지 않는다
  await page.keyboard.type("a-. ");
  assert.equal(await pinDots(page), 2);
  // 숫자 단추와 섞어 눌러도 된다. 단추를 누른 뒤에도 자판의 엔터는 '확인'이다.
  await page.click('#pinPad [data-key="9"]');
  assert.equal(await pinDots(page), 3);
  await page.keyboard.press("Enter");
  await waitPinError(page, "숫자를 4자리 이상 눌러 주세요.");
  assert.equal(await pinDots(page), 0);
  // 화면의 '지우기'
  await page.keyboard.type("77");
  await page.click('#pinPad [data-key="Backspace"]');
  assert.equal(await pinDots(page), 1);
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  assert.equal(await pinDots(page), 0, "더 지울 것이 없어도 탈이 없다");
  // 12자리까지만 받는다
  await page.keyboard.type("123456789012345");
  assert.equal(await pinDots(page), 12);
  assert.equal(await page.textContent("#pinCount"), "12자리를 넣었습니다.");
  await page.screenshot({ path: OUT + "lock-pin-dots.png" });
  await page.keyboard.press("Enter");
  await waitPinError(page, "비밀번호가 맞지 않습니다.");
  // 아무것도 누르지 않고 확인
  await page.keyboard.press("Enter");
  await waitPinError(page, "숫자를 눌러 주세요.");
  // Esc 는 그만두기
  await page.keyboard.type("24");
  await page.keyboard.press("Escape");
  await closed(page, "pinDialog");
  assert.equal(await page.isVisible("#lockOpenRow"), false);
  // 다시 열면 앞서 누르던 숫자는 남아 있지 않다
  await page.click("#emptyState .btn");
  await pinOpen(page, "잠금 열기");
  assert.equal(await pinDots(page), 0);
  assert.equal(await pinError(page), "");
  // 자판으로 눌림 자리를 단추에 옮겨 두었으면, 엔터는 '확인'이 아니라 그 단추를 누른 것이다 (맞는 번호를 넣어 둔 채로 본다)
  await page.keyboard.type(PIN);
  await page.focus('#pinPad [data-key="5"]');
  await page.keyboard.press("Enter");
  assert.equal(await pinDots(page), 5, "숫자 단추에 눌림 자리가 있으면 엔터는 그 숫자다");
  assert.equal(await page.evaluate(() => document.activeElement.dataset.key), "5", "자판으로 누른 단추에는 눌림 자리가 그대로 있다");
  await page.keyboard.press("Backspace");
  assert.equal(await pinDots(page), 4);
  await page.focus("#pinCancel");
  await page.keyboard.press("Enter");
  await closed(page, "pinDialog");
  assert.equal(await page.isVisible("#lockOpenRow"), false, "'취소'에 눌림 자리가 있으면 엔터는 취소다. 맞는 번호가 들어 있어도 열리지 않는다");
  await page.click("#emptyState .btn");
  await pinOpen(page, "잠금 열기");
  assert.equal(await pinDots(page), 0);
  // 엔터로 확인: 맞는 번호
  await page.keyboard.type(PIN);
  await page.keyboard.press("Enter");
  await closed(page, "pinDialog");
  await page.waitForSelector("#lockOpenRow:not([hidden])");
  assert.equal(await page.evaluate(() => document.querySelector("#pinDots").childElementCount), 0, "닫힌 창에 점이 남아 있지 않다");
  await context.close();
});

test("화면 모양: 휴대폰, 작은 휴대폰, 태블릿, 어두운 화면에서 번호를 누르는 창과 잠긴 폴더", async () => {
  const user = hs.freshUser();
  const desktop = await hs.device();
  await hs.login(desktop.page, user);
  await seed(desktop.page, user);
  await desktop.context.close();

  /** 창이 화면 밖으로 나가지 않고, 숫자 단추가 누를 만한 크기인지 */
  const pinFits = (page) =>
    page.evaluate(() => {
      const dialog = document.querySelector("#pinDialog").getBoundingClientRect();
      const keys = [...document.querySelectorAll("#pinPad button")].map((n) => n.getBoundingClientRect());
      return {
        inside: dialog.left >= 0 && dialog.right <= window.innerWidth + 0.5 && dialog.top >= 0 && dialog.bottom <= window.innerHeight + 0.5,
        keys: keys.every((box) => box.width >= 44 && box.height >= 44 && box.bottom <= window.innerHeight + 0.5),
        sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
  const shots = [
    ["phone", { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true }],
    ["phone-small", { viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true }],
    ["tablet", { viewport: { width: 820, height: 1180 }, isMobile: true, hasTouch: true }],
    ["dark", { colorScheme: "dark" }],
    ["phone-dark", { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true, colorScheme: "dark" }],
  ];
  for (const [name, options] of shots) {
    const { context, page } = await hs.device(options);
    await hs.login(page, user);
    await waitTitleSet(page, ["회의 자료"]);
    await phase(page, "idle");
    const narrow = await page.isVisible("#navToggle");
    if (narrow) await page.click("#navToggle");
    await page.waitForSelector(door("개인"));
    if (narrow) {
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${OUT}lock-${name}-menu.png` });
    }
    await page.click(door("개인"));
    await pinOpen(page, "잠금 열기");
    await page.click('#pinPad [data-key="2"]');
    await page.click('#pinPad [data-key="4"]');
    await page.waitForTimeout(300);
    assert.deepEqual(await pinFits(page), { inside: true, keys: true, sideways: 0 }, `${name}: 번호를 누르는 창이 화면 안에 있다`);
    await page.screenshot({ path: `${OUT}lock-${name}-pin.png` });
    await page.click("#pinCancel");
    await closed(page, "pinDialog");
    await page.screenshot({ path: `${OUT}lock-${name}-panel.png` });
    // 폴더 관리 창: 닫힌 문을 골랐을 때의 단추들
    await openFolders(page);
    await pickFolder(page, "개인");
    await page.waitForTimeout(300);
    const buttons = await page.$$eval("#foldersActions .btn:not([hidden])", (nodes) =>
      nodes.map((n) => {
        const box = n.getBoundingClientRect();
        return box.left >= 0 && box.right <= window.innerWidth + 0.5 && box.bottom <= window.innerHeight + 0.5 && box.height >= 40;
      }),
    );
    assert.deepEqual(buttons, Array(8).fill(true), `${name}: 폴더 관리 창의 단추 여덟 개가 화면 안에 있다`);
    await page.screenshot({ path: `${OUT}lock-${name}-folders.png` });
    // 닫힌 문에서 '이름 바꾸기'를 누르면 먼저 잠금을 열라고 알린다. 그 알림은 창을 밀어 보지 않아도 보이는 자리에 뜬다
    // (창 위쪽, 폴더 목록 바로 위의 움직이지 않는 자리).
    await page.click('#foldersActions [data-act="rename"]');
    await waitFolderNotice(page, "잠긴 폴더입니다. 먼저 잠금을 열어 주세요.");
    const refusal = await page.evaluate(() => {
      const node = document.querySelector("#foldersNotice");
      const box = node.getBoundingClientRect();
      const list = document.querySelector("#foldersTree").getBoundingClientRect();
      const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return {
        inside: box.height > 0 && box.top >= 0 && box.left >= 0 && box.right <= window.innerWidth + 0.5 && box.bottom <= window.innerHeight + 0.5,
        onTop: top === node || node.contains(top),
        aboveList: box.bottom <= list.top + 0.5,
        asked: document.querySelector("#askDialog").open,
      };
    });
    assert.deepEqual(refusal, { inside: true, onTop: true, aboveList: true, asked: false }, `${name}: 잠금을 먼저 열라는 알림이 화면 안에 보인다`);
    if (narrow) await page.screenshot({ path: `${OUT}lock-${name}-refused.png` });
    await closeFolders(page);
    // 설정 창의 폴더 잠금 칸
    await page.click("#settingsButton");
    await page.locator("#lockSection").scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${OUT}lock-${name}-settings.png` });
    // 로그인 비밀번호를 묻는 창
    await page.click("#lockForgotButton");
    await page.waitForSelector("#accountDialog[open]");
    await page.fill("#accountCheckText", "password");
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${OUT}lock-${name}-account.png` });
    await page.click("#accountCancel");
    await closed(page, "accountDialog");
    // 잠금을 열어 둔 모습: 왼쪽 메뉴의 '잠금 열림'과 '지금 잠그기' (한 줄에 나란히 있다)
    await page.click("#lockOpenButton");
    await enterPin(page, PIN);
    await page.waitForFunction(() => document.querySelector("#lockNotice").textContent === "잠금을 열었습니다.");
    await page.click("#settingsDialog [data-close]");
    await closed(page, "settingsDialog");
    if (narrow) await page.click("#navToggle");
    await page.waitForSelector("#lockNowButton");
    await page.waitForTimeout(300);
    const row = await page.evaluate(() => {
      const box = document.querySelector("#lockOpenRow").getBoundingClientRect();
      const button = document.querySelector("#lockNowButton").getBoundingClientRect();
      const label = document.querySelector("#lockOpenRow span");
      const words = document.createRange();
      words.selectNodeContents(label);
      return {
        inside: box.left >= 0 && button.right <= window.innerWidth + 0.5,
        tall: button.height >= 32,
        // 글이 한 줄이고 (두 줄로 접히지 않는다), 잘리지도 않는다
        lines: words.getClientRects().length,
        cut: label.scrollWidth > label.clientWidth,
      };
    });
    assert.deepEqual(row, { inside: true, tall: true, lines: 1, cut: false }, `${name}: '잠금 열림'과 '지금 잠그기'가 한 줄에, 누를 만한 크기로 보인다`);
    await page.screenshot({ path: `${OUT}lock-${name}-open.png` });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0, `${name}: 가로로 넘치지 않는다`);
    await context.close();
  }
});

test("기기 안 보관소의 판: 다른 탭이 옛 판을 쥐고 있으면 그 탭을 닫으라고 알리고, 다른 탭이 새 판으로 바꾸면 새로 고치라고 알린다", async () => {
  const user = hs.freshUser();
  const name = "gaegol-storage:" + user.id;

  // 1) 다른 탭이 옛 판(2)의 보관소를 연 채 놓아 주지 않는다.
  //    앱은 어느 판이든 (첫 판부터) 새 판이 열리려 하면 스스로 놓아 준다. 그러니 실제로 이렇게 되는 것은 그 탭이 멈춰 있어
  //    (브라우저가 재워 둔 탭) 그 알림을 처리하지 못할 때다. 여기서는 놓아 주는 장치 없이 보관소만 열어 둔 탭으로 흉내 낸다.
  const { context, page } = await hs.device();
  const old = await hs.newPage(context);
  await old.goto(hs.server.url + "/manifest.webmanifest");
  await old.evaluate(
    (dbName) =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open(dbName, 2);
        // 옛 판(2)의 모양: 항목과 폴더 줄, 그리고 적어 두는 곳. 잠금 줄을 두는 곳은 아직 없다.
        open.onupgradeneeded = () => {
          for (const store of ["items", "folders"]) open.result.createObjectStore(store, { keyPath: "id" }).createIndex("dirty", "dirty");
          open.result.createObjectStore("meta");
        };
        open.onsuccess = () => {
          window.__held = open.result; // 닫지 않고 쥐고 있는다
          resolve();
        };
        open.onerror = () => reject(open.error);
      }),
    name,
  );
  await page.goto(hs.server.url + "/");
  await page.waitForSelector("#loginView:not([hidden])");
  await page.fill("#loginEmail", user.email);
  await page.fill("#loginPassword", user.password);
  await page.click("#loginSubmit");
  await page.waitForFunction(() => /다른 탭이나 창에도 열려 있습니다/.test(document.querySelector("#bootView")?.textContent || ""), null, { timeout: 15000 });
  assert.equal(await page.isVisible("#appView"), false);
  assert.match(await page.textContent("#bootView"), /이 앱이 다른 탭이나 창에도 열려 있습니다\. 그쪽을 닫고 여기서 새로 고침해 주세요\./);
  await page.screenshot({ path: OUT + "lock-store-held.png" });
  // 그 탭을 닫고 새로 고치면 열린다
  await old.close();
  await page.reload();
  await page.waitForSelector("#appView:not([hidden])", { timeout: 15000 });
  await phase(page, "idle");

  // 2) 다른 탭이 더 새 판의 앱을 열어 보관소의 모양을 바꿨다: 이 창의 보관소는 닫힌다. 새로 고치라고 알린다.
  const newer = await hs.newPage(context);
  await newer.goto(hs.server.url + "/manifest.webmanifest");
  await newer.evaluate(
    (dbName) =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open(dbName, 99);
        open.onupgradeneeded = () => {};
        open.onsuccess = () => {
          open.result.close();
          resolve();
        };
        open.onerror = () => reject(open.error);
        open.onblocked = () => reject(new Error("이 창이 보관소를 놓아 주지 않았다"));
      }),
    name,
  );
  await page.waitForFunction(() => /앱이 새 판으로 바뀌었습니다/.test(document.querySelector("#banner").textContent), null, { timeout: 15000 });
  assert.equal(await page.textContent("#banner strong"), "앱이 새 판으로 바뀌었습니다. 새로 고침해 주세요.");
  assert.equal(await page.textContent("#banner .btn"), "새로 고침");
  await page.screenshot({ path: OUT + "lock-store-replaced.png" });
  // '새로 고침'을 누르면 화면을 다시 연다 (이 시험에서는 이 탭의 코드가 옛 판인 셈이라, 다른 탭 안내가 나온다)
  await Promise.all([page.waitForNavigation(), page.click("#banner .btn")]);
  await page.waitForFunction(() => /다른 탭이나 창에도 열려 있습니다/.test(document.querySelector("#bootView")?.textContent || ""), null, { timeout: 15000 });
  await context.close();
});

test("브라우저가 알린 문제가 없다", () => {
  assert.deepEqual(hs.problems, []);
});
