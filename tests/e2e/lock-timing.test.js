// 실제 브라우저(Chromium)로 폴더 잠금을 써 보는 시험, 둘째 파일: 때가 엇갈리는 경우들.
// (폴더 잠금의 기본 동작은 tests/e2e/lock.test.js 에 있다. 한 파일이 너무 길어지지 않게 나눴다.)
//
//   - 다른 기기의 변경을 아직 받지 못한 기기, 한꺼번에 하는 두 창 (폴더 비밀번호를 정하고 바꾸는 일)
//   - 기다리는 사이에 그만두거나 물음이 거둬질 때 (서버와 맞추기, 휴지통 비우기, 새 번호의 계산)
//   - 사람이 하지 않았는데 화면이 움직일 때, 화면이 가려질 때, 다시 잠긴 뒤에 남는 것
//
// 받침(데이터베이스, 흉내 서버, 도우미)은 tests/e2e/harness.js 에 있다.
// 쓰는 법: npm run test:e2e   (Playwright 와 PostgreSQL 이 있는 환경에서)

import assert from "node:assert/strict";
import { after, before, test as nodeTest } from "node:test";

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
  folderAct,
  folderNotice,
  HIDDEN,
  isOpen,
  itemRow,
  lockFolder,
  lockNoticeIs,
  lockNow,
  lockNowElsewhere,
  makeFolder,
  managed,
  noteSaid,
  openDoor,
  openFolders,
  OUT,
  phase,
  PIN,
  PIN_CHANGED_ELSEWHERE,
  pinError,
  pinOpen,
  said,
  seedSample,
  setHidden,
  settingsLockButtons,
  slowPinMath,
  startHarness,
  SYNC_FIRST,
  SYNCING,
  titles,
  typePin,
  waitFolderNotice,
  waitPinError,
  waitTitleSet,
  waitToast,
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

// ------------------------------------------------------------ 받지 못한 기기, 한꺼번에 하는 두 창, 기다리는 사이 그만두기

test("받지 못한 기기: 서버와 지금 맞추지 못하면 폴더 비밀번호를 정하거나 바꾸지 못하고 잠금도 없애지 못한다. 맞추고 나면 받은 것을 보고 정한다", async () => {
  const user = hs.freshUser();
  const pinSecret = async () => (await hs.lockRows(user)).find((row) => row.kind === "pin")?.secret ?? "";
  const a = await hs.device();
  await hs.login(a.page, user);
  await seed(a.page, user, { lock: false });
  // 뒤에서 지울 빈 폴더도 하나 만들어 둔다
  const folderOnServer = async (path, deleted) =>
    (await hs.db.pool.query("select 1 from public.storage_folders where user_id = $1 and path = $2 and (deleted_at is not null) = $3", [user.id, path, deleted]))
      .rowCount > 0;
  await openFolders(a.page);
  await makeFolder(a.page, "빈칸");
  await closeFolders(a.page);
  await hs.until(() => folderOnServer("빈칸", false), Boolean, "빈 폴더가 서버에");
  // 다른 기기 넷은 폴더 비밀번호가 생기기 전의 목록을 받아 두었다
  const others = [];
  for (let n = 0; n < 4; n += 1) {
    const each = await hs.device();
    await hs.login(each.page, user);
    await waitTitleSet(each.page, ALL_TITLES);
    await phase(each.page, "idle");
    others.push(each);
  }
  const [b, c, d, e] = others;
  await b.page.click("#settingsButton");
  await b.page.waitForFunction(() => /아직 쓰지 않습니다/.test(document.querySelector("#lockLine").textContent));
  assert.deepEqual(await settingsLockButtons(b.page), ["비밀번호 정하기"]);
  // b 는 연결이 끊긴다. 그 뒤에 주인이 a 에서 폴더 비밀번호를 정하고 '개인'을 잠근다. 빈 폴더는 지운다.
  await b.context.setOffline(true);
  await lockFolder(a.page, "개인", PIN);
  await folderAct(a.page, "빈칸", "delete");
  await a.page.waitForSelector("#folderDeleteDialog[open]");
  await a.page.click("#folderDeleteOk");
  await closed(a.page, "folderDeleteDialog");
  await closeFolders(a.page);
  await hs.until(() => hs.lockRows(user), (r) => r.length === 2, "잠금이 서버에");
  await hs.until(() => folderOnServer("빈칸", true), Boolean, "지운 폴더가 서버에");
  const ownerSecret = await pinSecret();

  // 1) b (끊긴 기기. 번호가 생긴 줄 모른다): 설정의 '비밀번호 정하기'도, 첫 '잠금 걸기'도 번호를 묻지 않고 그만둔다
  await b.page.click("#lockPinButton");
  assert.deepEqual(await answerOf(b.page, "#lockNotice"), { dialog: "", notice: SYNC_FIRST }, "끊긴 기기에서는 폴더 비밀번호를 정하지 못한다");
  assert.equal(await b.page.getAttribute("#lockNotice", "class"), "notice problem");
  await b.page.screenshot({ path: OUT + "lock-sync-first.png" });
  await closeSettings(b.page);
  await openFolders(b.page);
  await folderAct(b.page, "일", "lock");
  assert.deepEqual(await answerOf(b.page, "#foldersNotice"), { dialog: "", notice: SYNC_FIRST }, "끊긴 기기에서는 첫 잠금도 걸지 못한다");
  assert.equal(await b.page.getAttribute("#foldersNotice", "class"), "notice problem");
  await b.page.screenshot({ path: OUT + "lock-sync-first-folders.png" });
  await closeFolders(b.page);
  // 연결이 돌아오면 받아서 안다
  await b.context.setOffline(false);
  await waitTitleSet(b.page, ["회의 자료"]);
  assert.equal(await pinSecret(), ownerSecret, "주인이 정한 번호가 그대로다");

  // 2) c (연결은 되어 있지만 아직 받지 못했다): 첫 '잠금 걸기' → 맞추고 보니 번호가 있다. 번호를 묻지 않고 잠그기만 한다.
  await openFolders(c.page);
  assert.deepEqual(await managed(c.page), ["개인", "개인/사진", "빈칸", "일"], "아직 받지 못한 기기다");
  await noteSaid(c.page, "#foldersNotice");
  await folderAct(c.page, "일", "lock");
  assert.deepEqual(
    await answerOf(c.page, "#foldersNotice"),
    { dialog: "", notice: "'일' 폴더를 잠갔습니다. 안을 보려면 비밀번호가 필요합니다." },
    "받고 보니 번호가 있으면 새로 정하지 않고 잠그기만 한다",
  );
  assert.equal((await said(c.page))[0], SYNCING, "기다리는 동안 서버와 맞추는 중이라고 알린다");
  assert.deepEqual(await managed(c.page), ["개인", "일"]);
  await closeFolders(c.page);
  await hs.until(() => hs.lockedPaths(user), (paths) => paths.join() === "개인,일", "새 잠금이 서버에");
  assert.equal(await pinSecret(), ownerSecret);

  // 2-1) e (연결은 되어 있지만 아직 받지 못했다): 그 사이 다른 기기에서 지운 폴더에 첫 '잠금 걸기' → 맞추고 보니 그 폴더가 없다.
  //      번호를 묻지도, 없는 폴더에 잠금을 걸지도 않는다.
  await openFolders(e.page);
  assert.deepEqual(await managed(e.page), ["개인", "개인/사진", "빈칸", "일"], "아직 받지 못한 기기다");
  await folderAct(e.page, "빈칸", "lock");
  assert.deepEqual(
    await answerOf(e.page, "#foldersNotice"),
    { dialog: "", notice: "이 폴더는 지금 없습니다. 다른 기기에서 지웠거나 이름을 바꿨을 수 있습니다." },
    "맞추고 보니 없는 폴더에는 잠금을 걸지 않는다",
  );
  assert.deepEqual(await managed(e.page), ["개인", "일"]);
  await closeFolders(e.page);
  await e.page.waitForTimeout(1500);
  assert.deepEqual(await hs.lockedPaths(user), ["개인", "일"], "없는 폴더의 잠금이 생기지 않았다");

  // 3) d (연결은 되어 있지만 아직 받지 못했다): 설정의 '비밀번호 정하기' → 맞추고 보니 번호가 있다고 알리고, 평소의 단추를 보인다
  await d.page.click("#settingsButton");
  assert.deepEqual(await settingsLockButtons(d.page), ["비밀번호 정하기"], "아직 받지 못한 기기다");
  await noteSaid(d.page, "#lockNotice");
  await d.page.click("#lockPinButton");
  assert.deepEqual(await answerOf(d.page, "#lockNotice"), { dialog: "", notice: "다른 기기에서 정한 폴더 비밀번호가 있습니다." });
  assert.equal((await said(d.page))[0], SYNCING);
  assert.equal(await d.page.getAttribute("#lockNotice", "class"), "notice");
  assert.deepEqual(await settingsLockButtons(d.page), ["비밀번호 바꾸기", "잠금 열기", "비밀번호를 잊었어요"]);
  assert.equal(await pinSecret(), ownerSecret);

  // 4) d 는 지금 번호로 잠금을 열어 두고, b 는 다시 연결이 끊긴다. 그 뒤에 주인이 a 에서 잠금을 열어 둔 채 번호를 바꾼다.
  await d.page.click("#lockOpenButton");
  await enterPin(d.page, PIN);
  await lockNoticeIs(d.page, "잠금을 열었습니다.");
  await closeSettings(d.page);
  await e.page.click("#settingsButton");
  await e.page.click("#lockOpenButton");
  await enterPin(e.page, PIN);
  await lockNoticeIs(e.page, "잠금을 열었습니다.");
  await b.context.setOffline(true);
  await openDoor(a.page, "개인", PIN);
  await a.page.click("#settingsButton");
  await a.page.click("#lockPinButton");
  await pinOpen(a.page, "폴더 비밀번호 바꾸기");
  await typePin(a.page, PIN);
  await enterNewPin(a.page, "1357", "폴더 비밀번호 바꾸기");
  await lockNoticeIs(a.page, "폴더 비밀번호를 바꿨습니다.");
  const newSecret = await hs.until(pinSecret, (secret) => secret !== ownerSecret, "바꾼 확인값이 서버에");
  await a.page.waitForTimeout(500);
  assert.equal(await a.page.isVisible("#lockCloseButton"), true, "번호를 바꾼 창은 열린 채로 남는다 (자기가 바꾼 것이다)");
  await closeSettings(a.page);

  // 5) b (끊긴 기기. 옛 번호만 안다): '비밀번호 바꾸기'도 '잠금 없애기'도 번호를 묻지 않고 그만둔다
  await b.page.click("#settingsButton");
  assert.equal(await b.page.textContent("#lockPinButton"), "비밀번호 바꾸기");
  await b.page.click("#lockPinButton");
  assert.deepEqual(await answerOf(b.page, "#lockNotice"), { dialog: "", notice: SYNC_FIRST }, "끊긴 기기에서는 옛 번호로 번호를 바꾸지 못한다");
  await closeSettings(b.page);
  await openFolders(b.page);
  await folderAct(b.page, "개인", "unlock");
  assert.deepEqual(await answerOf(b.page, "#foldersNotice"), { dialog: "", notice: SYNC_FIRST }, "끊긴 기기에서는 잠금을 없애지 못한다");
  await closeFolders(b.page);
  assert.deepEqual(await hs.lockedPaths(user), ["개인", "일"]);
  // 잠금 열기는 끊긴 채로도 된다 (이 기기가 아는 번호로 연다). 연결이 돌아와 새 번호를 받으면 다시 잠긴다.
  await openDoor(b.page, "개인", PIN);
  await waitTitleSet(b.page, ["비밀 일기", "여름 앨범"]);
  await b.context.setOffline(false);
  await waitToast(b.page, PIN_CHANGED_ELSEWHERE);
  assert.equal(await b.page.isVisible("#lockOpenRow"), false);
  await assertNowhere(b.page, HIDDEN, "번호가 바뀌어 다시 잠긴 뒤에는 화면 어디에도 없다");

  // 6) d (옛 번호로 열어 둔 채, 아직 받지 못했다): '잠금 없애기'를 누르면 먼저 서버와 맞춘다. 새 번호를 받는 순간 다시 잠기고,
  //    그렇다는 알림을 남긴 채 지금 쓰는 번호를 묻는다. 옛 번호는 맞지 않으므로 잠금을 없애지 못한다.
  assert.equal(await d.page.isVisible("#lockOpenRow"), true);
  await openFolders(d.page);
  await folderAct(d.page, "개인", "unlock");
  await pinOpen(d.page, "잠금 열기");
  assert.equal(await folderNotice(d.page), PIN_CHANGED_ELSEWHERE, "다시 잠근 까닭이 창에 남아 있다");
  await typePin(d.page, PIN);
  await waitPinError(d.page, "비밀번호가 맞지 않습니다.");
  await d.page.click("#pinCancel");
  await closed(d.page, "pinDialog");
  assert.equal(await isOpen(d.page, "askDialog"), false, "잠금을 없앨지 묻지 않는다");
  await closeFolders(d.page);
  assert.equal(await d.page.isVisible("#lockOpenRow"), false);
  assert.deepEqual(await hs.lockedPaths(user), ["개인", "일"]);
  await assertNowhere(d.page, HIDDEN, "번호가 바뀌어 다시 잠긴 뒤에는 화면 어디에도 없다");

  // 6-1) e (옛 번호로 열어 둔 채, 아직 받지 못했다. 설정 창을 띄워 두었다): '비밀번호 바꾸기'도 먼저 서버와 맞춘다.
  //      다시 잠기고, 그 까닭을 남긴 채 방금 받은 번호와 견줘 지금 쓰는 번호를 묻는다.
  assert.equal(await e.page.isVisible("#lockCloseButton"), true);
  await e.page.click("#lockPinButton");
  await pinOpen(e.page, "폴더 비밀번호 바꾸기");
  assert.equal(await e.page.$eval("#lockNotice", (node) => (node.hidden ? "" : node.textContent)), PIN_CHANGED_ELSEWHERE, "다시 잠근 까닭이 창에 남아 있다");
  await typePin(e.page, PIN);
  await waitPinError(e.page, "비밀번호가 맞지 않습니다.");
  await e.page.click("#pinCancel");
  await closed(e.page, "pinDialog");
  assert.deepEqual(await settingsLockButtons(e.page), ["비밀번호 바꾸기", "잠금 열기", "비밀번호를 잊었어요"]);
  await closeSettings(e.page);
  await assertNowhere(e.page, HIDDEN, "번호가 바뀌어 다시 잠긴 뒤에는 화면 어디에도 없다");

  // 7) c (잠금은 닫혀 있고, 아직 받지 못했다. 옛 번호만 안다): '비밀번호 바꾸기' → 방금 받은 번호와 견준다. 옛 번호는 맞지 않는다.
  await c.page.click("#settingsButton");
  await c.page.click("#lockPinButton");
  await pinOpen(c.page, "폴더 비밀번호 바꾸기");
  await typePin(c.page, PIN);
  await c.page.waitForFunction(() => !document.querySelector("#pinError").hidden || !document.querySelector("#pinCaution").hidden, null, { timeout: 20000 });
  assert.equal(await pinError(c.page), "비밀번호가 맞지 않습니다.", "받지 못한 기기에 남아 있던 옛 번호로는 바꾸지 못한다");
  await typePin(c.page, "1357");
  await c.page.waitForSelector("#pinCaution:not([hidden])");
  await c.page.click("#pinCancel");
  await closed(c.page, "pinDialog");
  assert.equal(await pinSecret(), newSecret, "주인이 바꾼 번호가 그대로다");
  for (const each of [a, b, c, d, e]) await each.context.close();
});

test("두 창에서 한꺼번에: 폴더 비밀번호를 정하거나 바꾸는 사이 다른 창이 먼저 바꿨으면 적지 않고 알린다. 열어 둔 창은 다른 창이 번호를 바꾸면 다시 잠긴다", async () => {
  const MOVED = "그 사이 폴더 비밀번호가 바뀌었습니다. 다시 해 주세요.";
  const user = hs.freshUser();
  const pinSecret = async () => (await hs.lockRows(user)).find((row) => row.kind === "pin")?.secret ?? "";
  // 0) 다른 계정의 두 창: 둘 다 설정에서 '비밀번호 정하기'를 눌러 새 번호를 묻는 창을 띄웠다. 먼저 끝낸 쪽의 번호만 남는다.
  {
    const solo = hs.freshUser();
    const twin = await hs.device();
    await hs.login(twin.page, solo);
    await phase(twin.page, "idle");
    const late = await hs.newPage(twin.context);
    await late.goto(hs.server.url + "/");
    await late.waitForSelector("#appView:not([hidden])");
    await phase(late, "idle");
    for (const each of [late, twin.page]) {
      await each.click("#settingsButton");
      await each.click("#lockPinButton");
      await pinOpen(each, "폴더 비밀번호 정하기");
    }
    await enterNewPin(twin.page, "1357", "폴더 비밀번호 정하기");
    await lockNoticeIs(twin.page, "폴더 비밀번호를 정했습니다. 폴더 관리에서 폴더를 고르고 '잠금 걸기'를 누르면 잠깁니다.");
    const kept = await hs.until(() => hs.lockRows(solo), (r) => r.length === 1, "먼저 정한 번호가 서버에");
    await enterNewPin(late, "9999", "폴더 비밀번호 정하기");
    assert.deepEqual(await answerOf(late, "#lockNotice"), { dialog: "", notice: MOVED }, "다른 창이 먼저 정했으면 적지 않는다");
    assert.equal(await late.getAttribute("#lockNotice", "class"), "notice problem");
    assert.deepEqual(await settingsLockButtons(late), ["비밀번호 바꾸기", "비밀번호를 잊었어요"]);
    await late.waitForTimeout(1500);
    assert.deepEqual(await hs.lockRows(solo), kept, "먼저 정한 번호가 그대로다");
    await twin.context.close();
  }

  const { context, page } = await hs.device();
  await hs.login(page, user);
  await seed(page, user, { lock: false });
  await phase(page, "idle");
  const other = await hs.newPage(context);
  await other.goto(hs.server.url + "/");
  await other.waitForSelector("#appView:not([hidden])");
  await waitTitleSet(other, ALL_TITLES);
  await phase(other, "idle");

  // 1) 이 창: 첫 '잠금 걸기'로 새 번호를 묻는 창을 띄워 두었다. 그 사이 다른 창이 설정에서 번호를 먼저 정한다.
  await openFolders(page);
  await folderAct(page, "개인", "lock");
  await pinOpen(page, "폴더 비밀번호 정하기");
  await other.click("#settingsButton");
  await other.click("#lockPinButton");
  await enterNewPin(other, "1357", "폴더 비밀번호 정하기");
  await lockNoticeIs(other, "폴더 비밀번호를 정했습니다. 폴더 관리에서 폴더를 고르고 '잠금 걸기'를 누르면 잠깁니다.");
  const first = await hs.until(pinSecret, Boolean, "먼저 정한 번호가 서버에");
  // 이 창에서 마저 누른다: 번호를 적지 않고 알린다. 폴더도 잠그지 않는다 (방금 누른 번호로 잠기는 것이 아니므로).
  await page.waitForSelector("#pinCaution:not([hidden])");
  await typePin(page, "9999");
  await page.waitForFunction(() => document.querySelector("#pinDialog").open && document.querySelector("#pinCaution").hidden);
  await typePin(page, "9999");
  await closed(page, "pinDialog");
  assert.deepEqual(await answerOf(page, "#foldersNotice"), { dialog: "", notice: MOVED }, "다른 창이 먼저 정했으면 적지 않는다");
  assert.equal(await page.getAttribute("#foldersNotice", "class"), "notice problem");
  assert.deepEqual(await managed(page), ["개인", "개인/사진", "일"], "폴더도 잠기지 않았다");
  await page.screenshot({ path: OUT + "lock-pin-moved.png" });
  await page.waitForTimeout(1500);
  assert.equal(await pinSecret(), first, "먼저 정한 번호가 그대로다");
  assert.deepEqual(await hs.lockedPaths(user), []);
  // 다시 누르면, 번호가 이미 있으므로 묻지 않고 잠근다
  await folderAct(page, "개인", "lock");
  await waitFolderNotice(page, "'개인' 폴더를 잠갔습니다. 안을 보려면 비밀번호가 필요합니다.");
  assert.equal(await isOpen(page, "pinDialog"), false);
  await closeFolders(page);

  // 2) 바꾸기: 이 창이 지금 쓰는 번호를 맞게 넣고 새 번호를 묻는 창을 띄워 둔 사이, 다른 창이 먼저 바꾼다.
  //    다른 창은 잠금을 열어 둔 채 바꾼다. 자기가 바꾼 것이므로 열린 채로 남는다.
  await page.click("#settingsButton");
  await page.click("#lockPinButton");
  await pinOpen(page, "폴더 비밀번호 바꾸기");
  await typePin(page, "1357");
  await page.waitForSelector("#pinCaution:not([hidden])");
  await other.click("#lockOpenButton");
  await enterPin(other, "1357");
  await lockNoticeIs(other, "잠금을 열었습니다.");
  await other.click("#lockPinButton");
  await pinOpen(other, "폴더 비밀번호 바꾸기");
  await typePin(other, "1357");
  await enterNewPin(other, "2468", "폴더 비밀번호 바꾸기");
  await lockNoticeIs(other, "폴더 비밀번호를 바꿨습니다.");
  assert.equal(await other.isVisible("#lockCloseButton"), true, "번호를 바꾼 창은 열린 채로 남는다");
  const second = await hs.until(pinSecret, (secret) => secret !== first, "바꾼 번호가 서버에");
  // 이 창에서 마저 누른다: 확인해 둔 번호가 더는 쓰이지 않으므로 적지 않는다
  await typePin(page, "9999");
  await page.waitForFunction(() => document.querySelector("#pinDialog").open && document.querySelector("#pinCaution").hidden);
  await typePin(page, "9999");
  await closed(page, "pinDialog");
  assert.deepEqual(await answerOf(page, "#lockNotice"), { dialog: "", notice: MOVED }, "다른 창이 먼저 바꿨으면 적지 않는다");
  assert.equal(await page.getAttribute("#lockNotice", "class"), "notice problem");
  await page.waitForTimeout(1500);
  assert.equal(await pinSecret(), second, "먼저 바꾼 번호가 그대로다");

  // 3) 이 창에서 잠금을 열어 두고, 번호를 바꾸려고 지금 쓰는 번호까지 맞게 넣어 '새 번호'를 묻는 창을 띄워 둔다.
  //    다른 창이 번호를 또 바꾸면, 이 창은 다시 잠기고 (옛 번호로 열어 둔 것이다) 묻던 창도 닫힌다.
  await page.click("#lockOpenButton");
  await enterPin(page, "2468");
  await lockNoticeIs(page, "잠금을 열었습니다.");
  await page.click("#lockPinButton");
  await pinOpen(page, "폴더 비밀번호 바꾸기");
  await typePin(page, "2468");
  await page.waitForSelector("#pinCaution:not([hidden])");
  await other.click("#lockPinButton");
  await pinOpen(other, "폴더 비밀번호 바꾸기");
  await typePin(other, "2468");
  await enterNewPin(other, "8642", "폴더 비밀번호 바꾸기");
  await lockNoticeIs(other, "폴더 비밀번호를 바꿨습니다.");
  await closed(page, "pinDialog");
  await lockNoticeIs(page, PIN_CHANGED_ELSEWHERE);
  assert.deepEqual(await settingsLockButtons(page), ["비밀번호 바꾸기", "잠금 열기", "비밀번호를 잊었어요"], "이 창은 다시 잠겼다");
  assert.equal(await other.isVisible("#lockCloseButton"), true, "번호를 바꾼 창은 열린 채로 남는다");
  await closeSettings(page);
  await assertNowhere(page, HIDDEN, "다시 잠긴 창에는 화면 어디에도 없다");
  await context.close();
});

test("서버와 맞추기를 기다릴 때: 다른 창이 맞추는 중이면 끝나기를 기다렸다가 하고, 정해진 시간 안에 맞추지 못하면 그만둔다", async () => {
  const WAIT = 2500;
  // 요청 하나가 답 없이 끝나는 시간(requestTimeoutMs)은 기다리는 시간보다 훨씬 길게 둔다 (3번에서 견준다)
  const knob = await hs.serve({ lockSyncWaitMs: WAIT, requestTimeoutMs: 9000 });
  const user = hs.freshUser();
  const { context, page } = await hs.device();
  await hs.login(page, user, knob.url);
  await phase(page, "idle");
  // 같은 기기의 다른 창이 맞추는 중인 것처럼, 맞추기의 차례를 쥐고 있는다 (쥔 뒤에 돌아온다)
  const holder = await hs.newPage(context);
  await holder.goto(knob.url + "/manifest.webmanifest");
  const hold = (ms) =>
    holder.evaluate(
      ([name, time]) =>
        new Promise((granted) => {
          navigator.locks.request(name, () => {
            granted();
            return new Promise((resolve) => setTimeout(resolve, time));
          });
        }),
      [`gaegol-storage-sync:${user.id}`, ms],
    );
  await page.click("#settingsButton");
  await page.waitForFunction(() => /아직 쓰지 않습니다/.test(document.querySelector("#lockLine").textContent));

  // 1) 다른 창이 잠깐 맞추는 중: 그동안 '서버와 맞추는 중…'이라고 알리고, 끝나면 이어서 한다
  await hold(1500);
  let started = Date.now();
  await page.click("#lockPinButton");
  await page.waitForTimeout(500);
  assert.deepEqual(
    { notice: await page.textContent("#lockNotice"), pin: await isOpen(page, "pinDialog") },
    { notice: SYNCING, pin: false },
    "맞추기를 기다리는 동안에는 번호를 묻지 않는다",
  );
  await page.screenshot({ path: OUT + "lock-sync-wait.png" });
  await pinOpen(page, "폴더 비밀번호 정하기");
  assert.ok(Date.now() - started >= 1200, "다른 창의 맞추기가 끝난 뒤에 묻는다");
  assert.equal(await page.evaluate(() => document.querySelector("#lockNotice").hidden), true, "기다린다는 알림은 걷는다");
  await page.click("#pinCancel");
  await closed(page, "pinDialog");

  // 2) 다른 창이 오래 맞추는 중: 정해진 시간만 기다리고 그만둔다
  await hold(WAIT + 3000);
  started = Date.now();
  await page.click("#lockPinButton");
  assert.deepEqual(await answerOf(page, "#lockNotice"), { dialog: "", notice: SYNC_FIRST });
  let took = Date.now() - started;
  assert.ok(took >= WAIT - 300 && took < WAIT + 2000, `정해진 시간만 기다린다 (${took}ms)`);
  await page.waitForTimeout(3200);

  // 2-1) 기다리는 사이 창을 닫았으면 그만둔다 (맞추기가 끝난 뒤에 번호를 묻는 창이 불쑥 뜨지 않는다)
  await hold(1500);
  await page.click("#lockPinButton");
  await page.waitForTimeout(300);
  assert.equal(await page.textContent("#lockNotice"), SYNCING);
  await closeSettings(page);
  await page.waitForTimeout(2500);
  assert.equal(await isOpen(page, "pinDialog"), false, "설정 창을 닫았으면 번호를 묻지 않는다");
  // 폴더 관리 창의 첫 '잠금 걸기'도 같다
  await openFolders(page);
  await makeFolder(page, "개인");
  await phase(page, "idle");
  await hold(1500);
  await folderAct(page, "개인", "lock");
  await page.waitForTimeout(300);
  assert.equal(await folderNotice(page), SYNCING);
  await closeFolders(page);
  await page.waitForTimeout(2500);
  assert.equal(await isOpen(page, "pinDialog"), false, "폴더 관리 창을 닫았으면 번호를 묻지 않는다");
  await page.click("#settingsButton");

  // 3) 서버가 답하지 않을 때에도 정해진 시간만 기다린다
  knob.state.rest = "hang";
  try {
    started = Date.now();
    await page.click("#lockPinButton");
    await page.waitForTimeout(500);
    assert.equal(await page.textContent("#lockNotice"), SYNCING);
    assert.deepEqual(await answerOf(page, "#lockNotice"), { dialog: "", notice: SYNC_FIRST });
    took = Date.now() - started;
    assert.ok(took >= WAIT - 300 && took < WAIT + 2000, `정해진 시간만 기다린다 (${took}ms)`);
  } finally {
    knob.state.rest = "ok";
  }
  assert.deepEqual(await hs.lockRows(user), [], "아무것도 적지 않았다");
  await context.close();
});

test("같은 기기의 다른 창이 먼저 받아 둔 폴더 비밀번호: 그 알림이 이 창에 아직 닿지 않았어도, 맞춘 뒤에는 보관소에 든 것을 보고 정한다", async () => {
  const user = hs.freshUser();
  const { context, page } = await hs.device();
  // 다른 창이 보낸 알림이 늦게 닿는 것을 흉내 낸다: window.__late 가 참인 동안에는 받은 알림을 건네지 않고 쌓아 둔다.
  await page.addInitScript(() => {
    const real = Object.getOwnPropertyDescriptor(BroadcastChannel.prototype, "onmessage");
    Object.defineProperty(BroadcastChannel.prototype, "onmessage", {
      configurable: true,
      get() {
        return real.get.call(this);
      },
      set(handler) {
        real.set.call(this, (event) => {
          if (window.__late) (window.__held ||= []).push(() => handler.call(this, event));
          else handler.call(this, event);
        });
      },
    });
  });
  await hs.login(page, user);
  await phase(page, "idle");
  const other = await hs.newPage(context);
  await other.goto(hs.server.url + "/");
  await other.waitForSelector("#appView:not([hidden])");
  await phase(other, "idle");

  // 다른 기기에서 폴더 비밀번호를 정한다
  const far = await hs.device();
  await hs.login(far.page, user);
  await phase(far.page, "idle");
  await far.page.click("#settingsButton");
  await far.page.click("#lockPinButton");
  await enterNewPin(far.page, PIN, "폴더 비밀번호 정하기");
  const kept = await hs.until(() => hs.lockRows(user), (r) => r.length === 1, "정한 번호가 서버에");
  await far.context.close();

  // 같은 기기의 다른 창이 먼저 맞춰 그 번호를 받아 둔다 (기기 안 보관소는 두 창이 함께 쓴다).
  // 이 창에는 그 창의 알림이 아직 닿지 않았다: 이 창이 아는 대로라면 번호가 없다.
  await page.evaluate(() => {
    window.__late = true;
  });
  await other.click("#settingsButton");
  await other.click("#syncNowButton");
  await other.waitForFunction(() => document.querySelector("#lockPinButton").textContent === "비밀번호 바꾸기");
  await page.waitForFunction(() => (window.__held || []).length > 0);
  await page.click("#settingsButton");
  assert.deepEqual(await settingsLockButtons(page), ["비밀번호 정하기"], "이 창은 아직 모른다");

  // 이 창에서 '비밀번호 정하기'를 누른다. 서버에서 새로 받을 것은 없지만 (다른 창이 이미 받았다),
  // 맞춘 뒤에 보관소에 든 번호를 보고, 새 번호를 묻지 않는다.
  await page.click("#lockPinButton");
  assert.deepEqual(
    await answerOf(page, "#lockNotice"),
    { dialog: "", notice: "다른 기기에서 정한 폴더 비밀번호가 있습니다." },
    "다른 창이 받아 둔 번호가 있으면 새로 정하지 않는다",
  );
  assert.deepEqual(await settingsLockButtons(page), ["비밀번호 바꾸기", "비밀번호를 잊었어요"]);
  await page.waitForTimeout(800);
  assert.equal(await isOpen(page, "pinDialog"), false);

  // 늦은 알림이 이제 닿아도 달라지는 것이 없다
  await page.evaluate(() => {
    window.__late = false;
    for (const run of window.__held || []) run();
  });
  await page.waitForTimeout(500);
  assert.deepEqual(await settingsLockButtons(page), ["비밀번호 바꾸기", "비밀번호를 잊었어요"]);
  assert.deepEqual(await hs.lockRows(user), kept, "정해 둔 번호가 그대로다");
  await context.close();
});

test("화면이 스스로 움직인 것은 쓴 것이 아니다: 목록을 내려 둔 채 손을 떼면, 서버 오류 알림 줄이 나타나 화면이 밀려도 제때 다시 잠긴다", async () => {
  const IDLE = 6000;
  const quick = await hs.serve({ lockIdleMs: IDLE });
  const user = hs.freshUser();
  // 화면보다 긴 목록
  await asUser(hs.db.pool, user.id, async (client) => {
    for (let n = 0; n < 60; n += 1) {
      await client.query("insert into public.storage_items (id, url, title, folder) values (gen_random_uuid(), $1, $2, '일')", [
        `https://work.example.com/${n}`,
        `일 ${n}`,
      ]);
    }
  });
  const { context, page } = await hs.device({ viewport: { width: 1280, height: 600 } });
  await hs.login(page, user, quick.url);
  await page.waitForFunction(() => document.querySelectorAll("#list .item").length >= 20);
  await add(page, { url: "https://secret.example.com/diary", title: "비밀 일기", folder: "개인" });
  await lockFolder(page, "개인", PIN);
  await closeFolders(page);
  await phase(page, "idle");
  await openDoor(page, "개인", PIN);
  await page.click('#navViews [data-view="all"]');
  await page.evaluate(() => {
    window.__scrolls = 0;
    window.addEventListener("scroll", () => (window.__scrolls += 1), { capture: true });
  });

  // 사람이 마지막으로 한 일: 목록을 아래로 굴린다. 그 뒤로는 손을 대지 않는다.
  await page.mouse.move(700, 300);
  await page.mouse.wheel(0, 900);
  const last = Date.now();
  await page.waitForFunction(() => window.scrollY > 300);
  await page.waitForTimeout(1000);
  await page.evaluate(() => (window.__scrolls = 0));
  // 그 사이 서버가 오류를 답하기 시작하고, 앱이 스스로 맞춰 보다 위쪽에 알림 줄을 띄운다 (그만큼 화면이 밀린다)
  await page.waitForTimeout(Math.max(0, last + IDLE / 2 - Date.now()));
  await page.route("**/rest/v1/**", (route) => route.fulfill({ status: 500, contentType: "application/json", body: '{"message":"boom"}' }));
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.waitForFunction(() => !document.querySelector("#banner").hidden, null, { timeout: 10000 });
  // 앱이 스스로 화면을 옮기는 일도 있다 (보는 곳을 바꾸면 맨 위로 올린다). 그것도 사람이 쓴 것이 아니다.
  await page.evaluate(() => window.scrollBy(0, -40));
  await page.waitForTimeout(200);
  assert.ok((await page.evaluate(() => window.__scrolls)) > 0, "손을 뗀 뒤에 화면이 스스로 움직였다 (이 시험이 보려는 상황이다)");

  await page.waitForSelector("#lockOpenRow[hidden]", { state: "attached", timeout: 15000 });
  const took = Date.now() - last;
  assert.ok(took >= IDLE - 300 && took < IDLE + 1500, `마지막으로 만진 때부터 ${IDLE}ms 뒤에 잠겨야 하는데 ${took}ms 뒤에 잠겼다`);
  await assertNowhere(page, ["비밀 일기", "secret.example.com"], "다시 잠긴 뒤에는 화면 어디에도 없다");
  await context.close();
});

test("가림막은 빠짐없이 가린다: 좁은 화면에서 열어 둔 왼쪽 메뉴도, 떠 있는 창도 보이지 않는다", async () => {
  const user = hs.freshUser();
  const desktop = await hs.device();
  await hs.login(desktop.page, user);
  await seed(desktop.page, user);
  /**
   * 가려 둔 동안 '보이는 것'으로 계산되는 것들과 화면에 그려지는 글. 둘 다 비어 있어야 한다.
   * 요소마다, 그 앞뒤에 덧붙는 것(::before, ::after)과 떠 있는 창의 뒤 배경(::backdrop)까지 본다.
   */
  const showing = (page) =>
    page.evaluate(() => {
      const name = (el) => (el.id ? `#${el.id}` : `${el.tagName.toLowerCase()}.${el.getAttribute("class") || ""}`);
      const found = [];
      for (const el of [document.body, ...document.body.querySelectorAll("*")]) {
        const parts = ["", "::before", "::after"];
        if (el.matches("dialog[open]")) parts.push("::backdrop");
        for (const part of parts) if (getComputedStyle(el, part || null).visibility !== "hidden") found.push(name(el) + part);
      }
      return { found: [...new Set(found)].slice(0, 10), text: document.body.innerText.trim() };
    });

  // 1) 휴대폰: 잠금을 열어 둔 채 왼쪽 메뉴를 펼쳐 두고 다른 앱으로 간다
  const phone = await hs.device({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await hs.login(phone.page, user);
  await waitTitleSet(phone.page, ["회의 자료"]);
  await phase(phone.page, "idle");
  await openDoor(phone.page, "개인", PIN);
  await phone.page.waitForFunction(() => !document.querySelector("#sidebar").classList.contains("open"));
  await phone.page.click("#navToggle");
  await phone.page.waitForFunction(() => document.querySelector("#sidebar").classList.contains("open"));
  await phone.page.waitForTimeout(400);
  assert.match(await phone.page.innerText("#sidebar"), /가족/, "펼친 메뉴에 잠긴 폴더의 태그가 보이고 있다");
  await setHidden(phone.page, true);
  assert.equal(await phone.page.getAttribute("html", "data-cover"), "1");
  assert.deepEqual(await showing(phone.page), { found: [], text: "" }, "펼쳐 둔 왼쪽 메뉴까지 가려진다");
  await phone.page.screenshot({ path: OUT + "lock-cover-phone.png" });
  await setHidden(phone.page, false);
  assert.match(await phone.page.innerText("#sidebar"), /가족/, "돌아오면 다시 보인다");
  // 모양이 천천히 바뀌게 해 둔 것(transition)이 있어도 가림막은 기다리지 않는다.
  // (천천히 바뀌는 중의 값은 !important 보다도 앞선다. 그래서 가려 둔 동안에는 천천히 바꾸는 것 자체를 끈다.)
  await phone.page.evaluate(() => {
    for (const el of document.querySelectorAll("#sidebar, #sidebar *")) el.style.transition = "visibility 5s";
  });
  await phone.page.waitForTimeout(100);
  await setHidden(phone.page, true);
  assert.deepEqual(await showing(phone.page), { found: [], text: "" }, "천천히 바뀌게 해 둔 것도 곧바로 가려진다");
  await setHidden(phone.page, false);
  await phone.context.close();

  // 2) 떠 있는 창: 잠긴 항목을 고치는 창을 띄워 둔 채 다른 탭으로 간다
  const page = desktop.page;
  await openDoor(page, "개인", PIN);
  await page.click('#navViews [data-view="all"]');
  await page.click(`${itemRow("비밀 일기")} [data-act="edit"]`);
  await page.waitForSelector("#editorDialog[open]");
  assert.equal(await page.inputValue("#editorItemTitle"), "비밀 일기");
  await setHidden(page, true);
  assert.deepEqual(await showing(page), { found: [], text: "" }, "떠 있는 창과 그 뒤 배경까지 가려진다");
  await page.screenshot({ path: OUT + "lock-cover-dialog.png" });
  await setHidden(page, false);
  assert.equal(await page.isVisible("#editorItemTitle"), true);
  // 번호를 누르는 창이 떠 있을 때에도 같다 (설정에서 번호를 바꾸는 중)
  await page.click("#editorDialog [data-close]");
  await closed(page, "editorDialog");
  await page.click("#settingsButton");
  await page.click("#lockPinButton");
  await pinOpen(page, "폴더 비밀번호 바꾸기");
  await setHidden(page, true);
  assert.deepEqual(await showing(page), { found: [], text: "" }, "겹쳐 떠 있는 창들도 가려진다");
  await setHidden(page, false);
  await desktop.context.close();
});

test("휴지통 비우기: 서버와 맞추기를 기다리는 사이 그만두면 아무것도 지우지 않는다. 지웠으면 물음 창이 닫혀 있어도 알린다", async () => {
  const slow = await hs.serve({ pullWaitMs: 1500 });
  const user = hs.freshUser();
  const { context, page } = await hs.device();
  // 완전히 지우는 줄이 기기에 적히는 바로 그 순간에 시험이 끼어들 수 있게 한다 (window.__onPurge 에 할 일을 넣어 둔다)
  await page.addInitScript(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (window.__onPurge && args[0]?.url === "https://deleted.invalid/") {
        const run = window.__onPurge;
        window.__onPurge = null;
        run();
      }
      return put.apply(this, args);
    };
  });
  await hs.login(page, user, slow.url);
  await seed(page, user);
  await add(page, { url: "https://work.example.com/old", title: "버릴 글", folder: "일" });
  await add(page, { url: "https://work.example.com/older", title: "또 버릴 글", folder: "일" });
  for (const title of ["버릴 글", "또 버릴 글"]) {
    await page.click(`${itemRow(title)} [data-act="edit"]`);
    await page.waitForSelector("#editorDialog[open]");
    await page.click("#editorDelete");
    await closed(page, "editorDialog");
  }
  await hs.until(() => hs.rows(user), (r) => r.filter((row) => row.deleted).length === 2, "지운 것이 서버에");
  await phase(page, "idle");
  await page.click('#navTrash [data-view="trash"]');
  const TRASH = ["또 버릴 글", "버릴 글"];
  await waitTitleSet(page, TRASH);
  const purged = async () => (await hs.rows(user)).filter((row) => row.url === "https://deleted.invalid/").length;
  /** '휴지통 비우기' → '완전히 지우기'를 누르고, 서버와 맞추기를 기다리는 동안 창에 보이는 것을 돌려준다 */
  const pressPurge = async () => {
    await page.click("#trashEmpty");
    await page.waitForSelector("#askDialog[open]");
    assert.equal(await page.textContent("#askMessage"), "휴지통의 항목 2개를 완전히 지웁니다. 되돌릴 수 없습니다.");
    await page.click("#askOk");
    await page.waitForTimeout(500);
    await page.screenshot({ path: OUT + "lock-purge-wait.png" });
    return page.evaluate(() => {
      const wait = document.querySelector("#askWait");
      return { open: document.querySelector("#askDialog").open, wait: wait && !wait.hidden ? wait.textContent : "", okOff: document.querySelector("#askOk").disabled };
    });
  };
  const WAITING = { open: true, wait: SYNCING, okOff: true };
  /** 기다리던 시간이 다 지난 뒤의 모습 */
  const after = async () => {
    slow.state.delayMs = 0;
    await page.waitForTimeout(2500);
    return { trash: (await titles(page)).sort(), purged: await purged(), told: /완전히 지웠습니다/.test(await page.textContent("#toasts")) };
  };
  const UNTOUCHED = { trash: TRASH, purged: 0, told: false };

  // 1) 느린 연결에서 '완전히 지우기'를 누른 뒤, 기다리는 동안 '취소'를 누른다: 지우지 않는다
  slow.state.delayMs = 1000;
  let seen = await pressPurge();
  await page.click("#askCancel");
  await closed(page, "askDialog");
  assert.deepEqual({ seen, ...(await after()) }, { seen: WAITING, ...UNTOUCHED }, "취소하면 지우지 않는다");

  // 1-1) 그만둔 뒤 곧바로 다시 물었을 때: 앞 물음이 기다리던 일이 끝나도 새 물음의 창을 건드리지 않는다
  //      (새 물음은 아직 기다리는 중이다. 단추가 다시 켜지거나 '맞추는 중'이라는 말이 지워지면 안 된다.)
  slow.state.delayMs = 1000;
  await page.click("#trashEmpty");
  await page.waitForSelector("#askDialog[open]");
  await page.click("#askOk");
  const firstAsked = Date.now();
  await page.waitForTimeout(300);
  await page.click("#askCancel");
  await closed(page, "askDialog");
  await page.waitForTimeout(Math.max(0, firstAsked + 900 - Date.now()));
  await page.click("#trashEmpty");
  await page.waitForSelector("#askDialog[open]");
  await page.click("#askOk");
  const secondAsked = Date.now();
  // 앞 물음의 기다림(1.5초)이 끝난 바로 뒤
  await page.waitForTimeout(Math.max(0, firstAsked + 1500 + 300 - Date.now()));
  seen = await page.evaluate(() => {
    const wait = document.querySelector("#askWait");
    return { open: document.querySelector("#askDialog").open, wait: wait && !wait.hidden ? wait.textContent : "", okOff: document.querySelector("#askOk").disabled };
  });
  assert.ok(Date.now() < secondAsked + 1500 - 100, "새 물음이 아직 기다리는 동안에 본 것이어야 한다 (시험의 때 맞추기)");
  await page.click("#askCancel");
  await closed(page, "askDialog");
  assert.deepEqual({ seen, ...(await after()) }, { seen: WAITING, ...UNTOUCHED }, "앞 물음의 남은 일이 새 물음의 창을 건드리지 않는다");

  // 2) Esc 로 닫아도 같다
  slow.state.delayMs = 1000;
  seen = await pressPurge();
  await page.keyboard.press("Escape");
  await closed(page, "askDialog");
  assert.deepEqual({ seen, ...(await after()) }, { seen: WAITING, ...UNTOUCHED }, "Esc 로 닫아도 지우지 않는다");

  // 3) 기다리는 동안 잠금이 닫혀 물음 창이 거둬져도 같다 (다른 창에서 '지금 잠그기'를 눌렀다)
  await openDoor(page, "개인", PIN);
  await page.click('#navTrash [data-view="trash"]');
  await waitTitleSet(page, TRASH);
  slow.state.delayMs = 1000;
  seen = await pressPurge();
  await lockNowElsewhere(page, user);
  await closed(page, "askDialog");
  assert.deepEqual({ seen, ...(await after()) }, { seen: WAITING, ...UNTOUCHED }, "잠금이 닫히며 창이 거둬져도 지우지 않는다");
  assert.equal(await page.isVisible("#lockOpenRow"), false);

  // 4) 기기에 적기 시작한 뒤에는 되돌릴 수 없다. 그 순간에 창이 닫혔더라도 지웠다고 알린다.
  await page.evaluate(() => {
    window.__onPurge = () => document.querySelector("#askCancel").click();
  });
  await page.click("#trashEmpty");
  await page.waitForSelector("#askDialog[open]");
  await page.click("#askOk");
  await closed(page, "askDialog");
  await waitToast(page, "2개를 완전히 지웠습니다.");
  await waitTitleSet(page, []);
  await hs.until(purged, (n) => n === 2, "비운 줄이 서버에");
  await context.close();
});

test("새 번호의 계산을 기다리는 동안: '취소'는 꺼져 있고, 그 사이 물음이 거둬지면 번호를 바꾸지 않는다", async () => {
  const user = hs.freshUser();
  const { context, page } = await hs.device();
  await slowPinMath(page);
  // 번호 줄이 기기에 적히는 바로 그 순간에 시험이 끼어들 수 있게 한다 (window.__onPinWrite 에 할 일을 넣어 둔다. 적는 곳을 넘겨받는다)
  await page.addInitScript(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (window.__onPinWrite && args[0]?.kind === "pin") {
        const run = window.__onPinWrite;
        window.__onPinWrite = null;
        run(this);
      }
      return put.apply(this, args);
    };
  });
  await hs.login(page, user);
  await seed(page, user);
  const pinSecret = async () => (await hs.lockRows(user)).find((row) => row.kind === "pin")?.secret ?? "";
  const before = await pinSecret();

  await page.click("#settingsButton");
  await page.click("#lockPinButton");
  await pinOpen(page, "폴더 비밀번호 바꾸기");
  assert.equal(await page.isEnabled("#pinCancel"), true);
  await typePin(page, PIN);
  await page.waitForSelector("#pinCaution:not([hidden])");
  await typePin(page, "1357");
  await page.waitForFunction(() => document.querySelector("#pinDialog").open && document.querySelector("#pinCaution").hidden);
  // 느린 기기: 새 번호의 확인값을 계산하는 데 시간이 걸린다
  await page.evaluate(() => {
    window.__slow = 2500;
  });
  await typePin(page, "1357");
  await page.waitForFunction(() => document.querySelector("#pinDots").textContent.includes("확인하는 중"));
  const cancelOff = await page.isDisabled("#pinCancel");
  await page.waitForTimeout(300);
  await page.screenshot({ path: OUT + "lock-pin-busy.png" });
  // 그 사이 물음이 거둬진다 (같은 기기의 다른 창에서 '지금 잠그기'를 눌렀다)
  await lockNowElsewhere(page, user);
  await closed(page, "pinDialog");
  await page.waitForTimeout(4500);
  const changed = (await pinSecret()) !== before;
  const notice = await page.$eval("#lockNotice", (node) => (node.hidden ? "" : node.textContent));
  assert.deepEqual({ cancelOff, changed, notice }, { cancelOff: true, changed: false, notice: "" }, "계산하는 동안 '취소'는 꺼져 있고, 거둬진 물음은 번호를 바꾸지 않는다");

  // 옛 번호가 그대로 듣는다
  await page.evaluate(() => {
    window.__slow = 0;
  });
  await page.click("#lockOpenButton");
  await enterPin(page, PIN);
  await lockNoticeIs(page, "잠금을 열었습니다.");
  // 계산이 끝나면 '취소'는 다시 켜진다 (틀린 번호를 넣어 본다)
  await page.click("#lockPinButton");
  await pinOpen(page, "폴더 비밀번호 바꾸기");
  await typePin(page, "0000");
  await waitPinError(page, "비밀번호가 맞지 않습니다.");
  assert.equal(await page.isEnabled("#pinCancel"), true);
  await page.click("#pinCancel");
  await closed(page, "pinDialog");

  // 기기에 적기 시작한 뒤에는 되돌릴 수 없다. 적는 사이에 물음이 거둬졌더라도 번호는 바뀐 것이고, 바꿨다고 알린다.
  // 느린 기기를 흉내 낸다: 번호 줄을 적는 묶음을 0.8초쯤 붙잡아 두고, 그 사이에 같은 기기의 다른 창이 '지금 잠그기'를 누른다.
  await page.click("#lockPinButton");
  await pinOpen(page, "폴더 비밀번호 바꾸기");
  await typePin(page, PIN);
  await page.waitForSelector("#pinCaution:not([hidden])");
  await typePin(page, "1357");
  await page.waitForFunction(() => document.querySelector("#pinDialog").open && document.querySelector("#pinCaution").hidden);
  await page.evaluate((id) => {
    window.__times = { closed: 0, written: 0 };
    document.querySelector("#pinDialog").addEventListener("close", () => (window.__times.closed ||= performance.now()), { once: true });
    window.__onPinWrite = (store) => {
      // 적는 묶음은 안에서 하는 일이 이어지는 동안 끝나지 않는다. 읽기를 잇달아 걸어 붙잡아 둔다.
      const until = performance.now() + 800;
      const hold = () => {
        if (performance.now() < until) store.get("붙잡아 두기").onsuccess = hold;
      };
      hold();
      store.transaction.addEventListener("complete", () => (window.__times.written = performance.now()));
      const channel = new BroadcastChannel(`gaegol-storage:${id}`);
      channel.postMessage({ type: "lock-now" });
      channel.close();
    };
  }, user.id);
  await typePin(page, "1357");
  await closed(page, "pinDialog");
  await lockNoticeIs(page, "폴더 비밀번호를 바꿨습니다.");
  const times = await page.evaluate(() => window.__times);
  assert.ok(times.closed > 0 && times.written > times.closed, `물음은 적는 일이 끝나기 전에 거둬졌다 (${JSON.stringify(times)})`);
  // 다른 창이 잠갔으므로 이 창도 잠겨 있다
  assert.deepEqual(await settingsLockButtons(page), ["비밀번호 바꾸기", "잠금 열기", "비밀번호를 잊었어요"]);
  await hs.until(pinSecret, (secret) => secret !== before, "바꾼 번호가 서버에");
  await context.close();
});

test("번호를 견주는 사이 화면이 가려졌으면: 잠금은 가려 둔 채로 열린다", async () => {
  const user = hs.freshUser();
  const { context, page } = await hs.device();
  await slowPinMath(page);
  await hs.login(page, user);
  await seed(page, user);
  await page.evaluate(() => {
    window.__slow = 1500;
  });
  await page.click(door("개인"));
  await pinOpen(page, "잠금 열기");
  await typePin(page, PIN);
  await page.waitForFunction(() => document.querySelector("#pinDots").textContent.includes("확인하는 중"));
  assert.deepEqual(
    { cancel: await page.isDisabled("#pinCancel"), forgot: await page.isDisabled("#pinForgot") },
    { cancel: true, forgot: true },
    "견주는 동안에는 '취소'도 '비밀번호를 잊었어요'도 꺼져 있다",
  );
  // 번호가 맞는지 보는 사이에 다른 앱으로 간다
  await setHidden(page, true);
  await page.waitForSelector("#lockOpenRow:not([hidden])", { state: "attached" });
  const state = await page.evaluate(() => ({
    cover: document.documentElement.dataset.cover ?? null,
    body: getComputedStyle(document.body).visibility,
    list: getComputedStyle(document.querySelector("#list")).visibility,
  }));
  assert.deepEqual(state, { cover: "1", body: "hidden", list: "hidden" }, "보이지 않는 동안 열린 잠금은 가려 둔 채로 열린다");
  // 돌아오면 걷는다
  await setHidden(page, false);
  assert.equal(await page.getAttribute("html", "data-cover"), null);
  await waitTitleSet(page, ["비밀 일기", "여름 앨범"]);
  await context.close();
});

test("다시 잠기면 찾는 칸도 비운다: 잠금이 열려 있을 때 찾던 낱말이 화면에 남지 않는다", async () => {
  const user = hs.freshUser();
  const { context, page } = await hs.device();
  await hs.login(page, user);
  await seed(page, user);
  await phase(page, "idle");
  await openDoor(page, "개인", PIN);
  await page.click('#navViews [data-view="all"]');
  await page.fill("#searchInput", "여름 앨범");
  await waitTitleSet(page, ["여름 앨범"]);
  await lockNow(page);
  await waitTitleSet(page, ["회의 자료"], "찾던 낱말을 지우고 보이는 것을 모두 보인다");
  assert.equal(await page.inputValue("#searchInput"), "");
  await assertNowhere(page, HIDDEN, "찾는 칸에 적어 둔 글까지, 화면 어디에도 없다");

  // 가리는 중에 다른 창에서 폴더를 더 잠가 찾던 것이 가려질 때에도 같다
  const other = await hs.newPage(context);
  await other.goto(hs.server.url + "/");
  await other.waitForSelector("#appView:not([hidden])");
  await waitTitleSet(other, ["회의 자료"]);
  await page.fill("#searchInput", "회의 자료");
  await waitTitleSet(page, ["회의 자료"]);
  await lockFolder(other, "일");
  await closeFolders(other);
  await waitTitleSet(page, []);
  assert.equal(await page.inputValue("#searchInput"), "");
  await assertNowhere(page, [...HIDDEN, "회의 자료", "work.example.com"], "새로 가려진 것을 찾던 낱말도 남지 않는다");
  await context.close();
});

test("브라우저가 알린 문제가 없다", () => {
  assert.deepEqual(hs.problems, []);
});
