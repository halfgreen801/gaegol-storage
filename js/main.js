// 개골저장소 화면 전체를 움직이는 코드: 로그인, 목록, 편집, 폴더 관리, 설정, 가져오기·내보내기.

import { buildBackup, parseBackup } from "./core/backup.js";
import { buildBookmarksHtml, parseBookmarksHtml } from "./core/bookmarks-html.js";
import { countTags, countViews, filterItems } from "./core/filter.js";
import {
  adoptFolders,
  buildFolderTree,
  chainOf,
  flattenTree,
  FOLDER_CODEC,
  FOLDER_NAME_MAX,
  isWithin,
  liveFolders,
  nameOf,
  parentOf,
  planCreate,
  planDelete,
  planMove,
  planRename,
  planReorder,
  planResetOrder,
  planRestore,
} from "./core/folders.js";
import { planImport } from "./core/importer.js";
import { guessDevice, readIncoming, saveButtonCode, shortcutPrefix } from "./core/incoming.js";
import { createDeviceKv } from "./core/device-kv.js";
import {
  cleanFolder,
  cleanNote,
  cleanTags,
  cleanTitle,
  createItem,
  isInTrash,
  isPurged,
  LIMITS,
  purgeIfDeleted,
  restoreIfDeleted,
  TRASH_DAYS,
} from "./core/model.js";
import { createFolderRemote, createRemote, createWikiRemote } from "./core/remote-supabase.js";
import { openStore } from "./core/store.js";
import { RemoteError } from "./core/sync.js";
import { displayHost, displayUrl, parseUserUrl, urlKey } from "./core/urls.js";
import { newWikiKey, wikiKeyHash, wikiStatusText } from "./core/wiki-key.js";
import { createSyncController } from "./sync-controller.js";
import { $, clear, h, hueOf, icon, relativeDay, relativeTime } from "./ui/dom.js";

const VERSION = "0.4.0";
const THEME_KEY = "gaegol-storage:theme";
const LAST_USER_KEY = "gaegol-storage:last-user";
const INCOMING_KEY = "gaegol-storage:incoming";
const AUTH_STORAGE_KEY = "gaegol-storage-auth";
const PAGE = 80;
const MAX_IMPORT_BYTES = 30 * 1024 * 1024;
const TAGS_SHOWN = 30;

const config = window.GAEGOL_STORAGE_CONFIG || {};
const deviceKv = createDeviceKv();

const els = {};
for (const id of [
  "bootView", "bootText", "bootRetry", "loginView", "loginForm", "loginNotice", "loginEmail", "loginPassword", "loginError", "loginSubmit",
  "quickView", "quickTitle", "quickText", "quickOpen",
  "appView", "navToggle", "searchInput", "syncButton", "syncText", "addButton", "settingsButton", "sidebar",
  "navViews", "navFolders", "navTags", "navTrash", "scrim", "banner", "listTitle", "listCount",
  "folderManageButton", "folderManageHere", "sortSelect", "trashEmpty", "selectButton", "scopeHint", "list", "listSentinel", "emptyState",
  "bulkBar", "bulkAll", "bulkCount", "bulkMove", "bulkReadOn", "bulkReadOff", "bulkRestore", "bulkPurge", "bulkDelete", "bulkDone",
  "fab", "editorDialog", "editorForm", "editorTitle", "editorNotice", "editorUrl", "editorCopy", "editorUrlError",
  "editorItemTitle", "editorFolder", "editorNewFolder", "editorTags", "editorNote", "editorReading", "editorDelete", "editorSave",
  "folderOptions", "settingsDialog", "settingsSyncLine", "settingsSyncDetail", "syncNowButton", "retryFailedButton",
  "diagnoseButton", "fullSyncButton", "diagnosis", "diagnosisText", "diagnosisCopy", "importButton", "importFile",
  "exportHtmlButton", "exportJsonButton", "installSection", "installButton", "settingsAccount", "logoutButton",
  "saveGuideButton", "saveGuideDialog", "saveGuideDesktop", "saveGuideIos", "saveGuideAndroid", "saveLink", "saveLinkHint", "saveCode",
  "shortcutAddress",
  "wikiSection", "wikiLine", "wikiFresh", "wikiKeyText", "wikiSecretLink", "wikiStepNew", "wikiStepReplace",
  "wikiCreateButton", "wikiClearButton", "wikiRetryButton", "wikiMac", "wikiTokenLink", "wikiMacCommand",
  "settingsVersion", "importDialog", "importForm", "importSummary", "importPrefix", "importPrefixField",
  "importUnwrap", "importUnwrapField", "importUnwrapLabel", "importUnwrapHint", "importError", "importConfirm",
  "foldersDialog", "foldersSetup", "foldersNotice", "foldersNew", "foldersResetOrder", "foldersHint", "foldersTree", "foldersEmpty",
  "foldersActions", "foldersPicked",
  "folderDeleteDialog", "folderDeleteForm", "folderDeleteMessage", "folderDeleteChoices", "folderDeleteLegend",
  "folderDeleteTarget", "folderDeleteError", "folderDeleteCancel", "folderDeleteOk",
  "askDialog", "askForm", "askTitle", "askMessage", "askField", "askLabel", "askInput", "askSelectField", "askSelectLabel",
  "askSelect", "askError", "askCancel", "askOk", "toasts",
]) {
  els[id] = $(id);
}

/** 지금 로그인한 사람의 작업 공간. 로그인 전에는 null. */
let app = null;
let client = null;
let entering = null;
let installPrompt = null;

const ui = {
  scope: { type: "all" },
  query: "",
  sort: "newest",
  selecting: false,
  selected: new Set(),
  expanded: new Set(),
  allTags: false,
  rendered: PAGE,
  list: [],
  all: [],
  folders: [], // 폴더 줄 전체 (지운 줄 포함)
  tree: [], // 지금 보이는 폴더 나무
  flat: [], // 그 나무를 보이는 순서대로 한 줄로 편 것
  status: { phase: "idle", lastSyncAt: null, waiting: 0, failed: 0, message: "", code: "", missing: [] },
};

let editing = null; // { id, shown } 고치는 중인 항목과 창을 열 때 보여 준 내용. 새로 추가할 때는 id 가 null
/**
 * 가져오기 창에 띄워 둔 파일. 평소에는 null.
 *   kind: 'html' 브라우저가 내보낸 즐겨찾기 파일 | 'backup' 개골저장소 백업 파일
 *   entries: 파일에서 읽은 항목들
 *   folders: 백업 파일에 적힌 폴더 목록 (빈 폴더와 순서를 되살리는 데 쓴다)
 *   tree: 즐겨찾기 파일에 적힌 폴더들 (빈 폴더까지 그대로 만드는 데 쓴다). toolbar: 그 가운데 '즐겨찾기 모음' 폴더
 *   counts: 창을 띄울 때 세어 둔 수 { fresh, duplicates, repeated, invalid }. '넣을 폴더'를 바꿔도 달라지지 않는다.
 */
let pendingImport = null;
/**
 * 밖에서 들어온 저장 요청(저장 단추, 공유 목록, 단축어)으로 연 '저장 창'. 평소에는 null.
 * 이때는 목록을 감추고 저장 창만 보여 주며, 저장이 끝나면 창을 닫거나 보던 페이지로 돌아간다.
 *   incoming: 들어온 값 { url, title, back }
 *   phase: 'editing' 저장 창을 채우는 중 | 'saving' '저장'을 눌러 기기에 적고 서버에 올리는 중 | 'done' 끝났다고 알리는 중
 *   id: 저장한 항목
 *   kind: 알리고 있는 내용 (QUICK_TEXT 의 이름). 아직 알리는 것이 없으면 ''
 */
let quick = null;
/**
 * 폴더 관리 창.
 * selected: 고른 폴더의 경로. notice: 방금 한 일의 알림 { text, kind }.
 * after: 다음에 그린 뒤 보이게 할 폴더 줄 { path, focus(눌림 자리도 줄지) }.
 * drawn: 지금 그려져 있는 목록의 요약 (같으면 다시 그리지 않는다).
 */
const fm = { selected: null, notice: null, after: null, drawn: "" };
/** 폴더를 이보다 깊이 넣어도 들여쓰기는 더 늘리지 않는다 (좁은 화면에서 이름이 보이도록). */
const INDENT_MAX = 6;
/** 고르는 칸에서 "새 폴더 만들기"를 뜻하는 값. 폴더 경로로는 나올 수 없는 글자다. */
const NEW_FOLDER = "\u0000new";

// ---------------------------------------------------------------- 작은 도구

function show(view) {
  els.bootView.hidden = view !== "boot";
  els.loginView.hidden = view !== "login";
  els.quickView.hidden = view !== "quick";
  els.appView.hidden = view !== "app";
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const BOOT_FAILED = "앱을 여는 중에 문제가 생겼습니다. 화면을 새로 고쳐 주세요.";

/** 여는 화면의 글. retry 를 주면 '새로 고침' 단추도 보인다 (누르는 일은 js/boot-guard.js 가 맡는다). */
function bootMessage(text, { retry = false } = {}) {
  els.bootText.textContent = text;
  // 옛 화면 파일과 섞여 받아졌으면 단추가 없을 수 있다.
  if (els.bootRetry) els.bootRetry.hidden = !retry;
}

function toast(message, { action = "", onAction = null, duration = 5000 } = {}) {
  const node = h("div", { class: "toast" }, h("span", { text: message }));
  const remove = () => node.remove();
  if (action && onAction) {
    node.append(
      h("button", {
        type: "button",
        text: action,
        onclick: () => {
          remove();
          onAction();
        },
      }),
    );
  }
  els.toasts.append(node);
  while (els.toasts.children.length > 3) els.toasts.firstElementChild.remove();
  setTimeout(remove, action ? Math.max(duration, 7000) : duration);
}

/** 고르는 칸을 채운다. options: [{ value, label }]. value 가 목록에 없으면 첫 번째가 골라진다. */
function fillSelect(select, options, value = "") {
  clear(select);
  for (const option of options) select.append(h("option", { value: option.value, text: option.label }));
  select.value = value;
  if (select.value !== value) select.selectedIndex = 0;
}

/**
 * 창이 닫힌 뒤 눌림 자리가 갈 곳을 잃었는가: 아무 데도 없거나, 방금 닫힌 창 안에 남아 있다.
 * (브라우저는 창을 띄운 단추로 돌려주려 하지만, 그 단추가 사라졌으면 돌려줄 곳이 없다.)
 */
function focusLost(closedDialog) {
  const active = document.activeElement;
  return !active || active === document.body || closedDialog.contains(active);
}

function showAskError(message) {
  els.askError.hidden = !message;
  els.askError.textContent = message;
}

/**
 * 확인 창.
 * - input 도 select 도 없으면 true/false 를 돌려준다.
 * - input(글자 칸)만 주면 적은 글자를, select(고르는 칸)만 주면 고른 값을 돌려준다. 취소는 null.
 * - 둘 다 주면 { input, select } 를 돌려준다. 취소는 null.
 * run 을 주면 '확인'을 눌렀을 때 그 값으로 일을 시킨다. run 이 까닭(글자)을 돌려주면 창을 닫지 않고
 * 그 까닭을 보여 준다 (예: 같은 이름의 폴더가 이미 있음). 아무것도 돌려주지 않으면 창을 닫는다.
 */
function ask({ title, message = "", input = null, select = null, okText = "확인", danger = false, run = null }) {
  return new Promise((resolve) => {
    els.askTitle.textContent = title;
    els.askMessage.textContent = message;
    els.askField.hidden = !input;
    if (input) {
      els.askLabel.textContent = input.label;
      els.askInput.value = input.value || "";
      els.askInput.placeholder = input.placeholder || "";
    }
    els.askSelectField.hidden = !select;
    if (select) {
      els.askSelectLabel.textContent = select.label;
      fillSelect(els.askSelect, select.options, select.value ?? "");
    }
    showAskError("");
    els.askOk.textContent = okText;
    els.askOk.disabled = false;
    els.askOk.classList.toggle("danger", danger);
    const cancelled = input || select ? null : false;
    const read = () => {
      if (input && select) return { input: els.askInput.value, select: els.askSelect.value };
      if (input) return els.askInput.value;
      if (select) return els.askSelect.value;
      return true;
    };
    let settled = false;
    let working = false;
    // 이 창을 띄운 단추. 창이 닫히면 눌림 자리를 여기로 돌려준다
    // (브라우저가 해 주기도 하지만, 해 주지 않는 브라우저에서는 자판으로 하던 일이 끊긴다).
    const opener = document.activeElement;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      els.askForm.removeEventListener("submit", onSubmit);
      els.askCancel.removeEventListener("click", onCancel);
      els.askDialog.removeEventListener("close", onClose);
      if (els.askDialog.open) els.askDialog.close();
      if (opener?.isConnected && focusLost(els.askDialog)) opener.focus();
      resolve(value);
    };
    const onSubmit = async (event) => {
      event.preventDefault();
      if (working) return;
      const value = read();
      if (run) {
        working = true;
        els.askOk.disabled = true;
        let problem = "";
        try {
          problem = (await run(value)) || "";
        } catch (error) {
          console.error(error);
          problem = "하지 못했습니다. 잠시 뒤에 다시 해 주세요.";
        }
        working = false;
        els.askOk.disabled = false;
        if (settled) return;
        if (problem) {
          showAskError(problem);
          if (input) els.askInput.focus();
          return;
        }
      }
      finish(value);
    };
    const onCancel = () => finish(cancelled);
    // 창이 닫혔다는 알림은 한 박자 늦게 온다. 그 사이 다음 물음으로 창이 다시 열렸다면
    // 앞 물음이 닫힌 알림이므로 흘려보낸다 (그러지 않으면 새 물음이 뜨자마자 닫힌다).
    const onClose = () => {
      if (!els.askDialog.open) finish(cancelled);
    };
    els.askForm.addEventListener("submit", onSubmit);
    els.askCancel.addEventListener("click", onCancel);
    els.askDialog.addEventListener("close", onClose);
    els.askDialog.showModal();
    if (input) {
      els.askInput.focus();
      els.askInput.select();
    } else if (select) {
      els.askSelect.focus();
    } else {
      els.askOk.focus();
    }
  });
}

function readJson(storage, key) {
  try {
    const raw = storage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeJson(storage, key, value) {
  try {
    if (value === null) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify(value));
  } catch {
    // 저장소를 못 쓰는 환경에서는 그냥 넘어간다
  }
}

/** 이 기기에서 마지막으로 로그인한 사람. 오프라인에서도 목록을 바로 열기 위해 기억한다. */
async function readLastUser() {
  try {
    const user = JSON.parse((await deviceKv.getItem(LAST_USER_KEY)) || "null");
    return user && typeof user.id === "string" && user.id ? { id: user.id, email: String(user.email || "") } : null;
  } catch {
    return null;
  }
}

function writeLastUser(user) {
  return user ? deviceKv.setItem(LAST_USER_KEY, JSON.stringify(user)) : deviceKv.removeItem(LAST_USER_KEY);
}

/**
 * 이 기기의 로그인 정보를 지운다. 서버에 닿지 않아도 지운다.
 * (라이브러리의 로그아웃 기능은 서버에 닿지 못하면 로그인 정보를 그대로 남겨 둔다.
 *  그러면 로그아웃한 줄 알았던 기기에서 다음 사람이 비밀번호 없이 보관함을 열 수 있다.)
 * 돌려주는 값: 이 브라우저에 로그인 정보가 남아 있지 않다고 확인했는가.
 */
async function dropLocalSession() {
  let accessToken = "";
  try {
    accessToken = JSON.parse((await deviceKv.getItem(AUTH_STORAGE_KEY)) || "null")?.access_token || "";
  } catch {
    // 읽지 못해도 지우는 일은 계속한다
  }
  const removed = await Promise.all(["", "-code-verifier", "-user"].map((suffix) => deviceKv.removeItem(AUTH_STORAGE_KEY + suffix)));

  // 서버에도 "이 기기의 로그인만 끝났다"고 알린다 (다른 기기의 로그인은 그대로 둔다).
  // 답은 기다리지 않는다. 닿지 않아도 이 기기에는 이미 로그인 정보가 없다.
  if (accessToken && navigator.onLine !== false) {
    try {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 5000);
      fetch(`${String(config.supabaseUrl).replace(/\/+$/, "")}/auth/v1/logout?scope=local`, {
        method: "POST",
        headers: { apikey: config.supabaseAnonKey, Authorization: `Bearer ${accessToken}` },
        signal: controller.signal,
        keepalive: true,
      }).catch(() => {});
    } catch {
      // 알리지 못해도 괜찮다
    }
  }
  return removed.every(Boolean);
}

const LEFTOVER_MESSAGE =
  "로그아웃했지만, 이 브라우저에 남은 자료를 다 지우지 못했습니다. 다른 사람과 함께 쓰는 기기라면 브라우저 설정에서 이 사이트의 자료를 지워 주세요.";

const count = (n) => Number(n).toLocaleString("ko-KR");

// ---------------------------------------------------------------- 밝기 설정

function initTheme() {
  let saved = "auto";
  try {
    saved = localStorage.getItem(THEME_KEY) || "auto";
  } catch {
    saved = "auto";
  }
  for (const radio of document.querySelectorAll('input[name="theme"]')) {
    radio.checked = radio.value === saved;
    radio.addEventListener("change", () => {
      if (!radio.checked) return;
      document.documentElement.dataset.theme = radio.value;
      try {
        if (radio.value === "auto") localStorage.removeItem(THEME_KEY);
        else localStorage.setItem(THEME_KEY, radio.value);
      } catch {
        // 저장하지 못해도 이번 화면에는 적용된다
      }
    });
  }
}

// ---------------------------------------------------------------- 밖에서 들어온 저장 요청

/**
 * 저장 단추, 공유 목록, 단축어가 앱 주소 뒤에 저장할 주소를 붙여 앱을 연다 (읽는 규칙은 js/core/incoming.js).
 * 주소창에서 바로 지우고, 로그인이 끝난 뒤 저장 창을 띄우기 위해 잠시 보관한다.
 */
function captureIncoming() {
  const incoming = readIncoming(location.search, location.hash);
  if (!incoming) return;
  stashIncoming(incoming);
  history.replaceState(null, "", location.pathname);
}

/**
 * 로그인을 기다리는 동안 저장 요청을 보관해 두는 가장 긴 시간.
 * 로그인하지 않고 떠났다가 한참 뒤 같은 탭에서 앱을 열었을 때, 옛 페이지의 저장 창이 느닷없이 뜨지 않게 한다.
 */
const INCOMING_KEEP_MS = 10 * 60 * 1000;

/** 저장 요청을 이 탭에 잠시 보관한다 (로그인하는 동안, 또는 화면을 새로 고쳐도 남도록) */
function stashIncoming(incoming) {
  writeJson(sessionStorage, INCOMING_KEY, { url: incoming.url, title: incoming.title, back: incoming.back, at: Date.now() });
}

/** 보관해 둔 저장 요청. 없거나 너무 오래됐으면 null */
function stashedIncoming() {
  const kept = readJson(sessionStorage, INCOMING_KEY);
  const age = Date.now() - Number(kept?.at);
  return kept && age >= 0 && age < INCOMING_KEEP_MS ? kept : null;
}

/** 로그인한 뒤에 저장 창을 띄울 요청이 기다리고 있는가 */
function incomingWaiting() {
  return parseUserUrl(stashedIncoming()?.url).ok;
}

function consumeIncoming() {
  if (!app) return;
  const incoming = stashedIncoming();
  writeJson(sessionStorage, INCOMING_KEY, null);
  if (!incoming) return;
  const parsed = parseUserUrl(incoming.url);
  if (!parsed.ok) {
    toast("공유받은 내용에서 웹 주소를 찾지 못했습니다.");
    return;
  }
  // 여기부터는 '저장 창'만 보인다. 목록은 감춘다.
  // url: 저장하려는 주소 (다듬은 것). shownId: 저장 창에 띄운 항목 (새 항목이면 null).
  // pulled: 서버의 목록을 받아 왔는지 (firstPull). '저장'을 누르면 이것을 잠깐 기다린다.
  const current = { incoming, url: parsed.url, phase: "editing", id: null, kind: "", shownId: null, pulled: firstPull(app) };
  quick = current;
  document.documentElement.dataset.mode = "save";
  openIncoming(current);
}

/** 저장 창을 띄운다: 이미 저장한 주소면 그 항목을, 아니면 주소와 제목이 채워진 새 항목을 보여 준다 */
function openIncoming(current) {
  const existing = findByUrl(current.url);
  current.shownId = existing ? existing.id : null;
  if (!existing) {
    openEditor({ draft: { url: current.url, title: current.incoming.title || "" } });
    return;
  }
  openEditor({ item: existing, notice: "이미 저장한 주소입니다. 내용을 고칠 수 있습니다." });
  if (!existing.title && current.incoming.title) {
    // 제목 없이 저장해 둔 항목(단축어로 저장한 것)이면 지금 보는 페이지의 제목을 채워 준다. 저장을 누르면 함께 반영된다.
    els.editorItemTitle.value = current.incoming.title;
    editing.start = tidyFields(readEditor());
  }
}

/**
 * 저장 창이 떠 있는 동안 보관소의 내용이 바뀌었다 (서버에서 받아 왔다).
 * 이 기기의 사본은 오래됐을 수 있다 (저장 단추만 쓰는 브라우저에서는 늘 그렇다): 그 사이 다른 기기에서
 * 같은 주소를 저장했거나, 그 항목을 고쳤거나, 지웠을 수 있다. 달라졌으면 받아 온 내용으로 바꿔 보여 준다.
 */
function refreshIncoming() {
  const current = quick;
  if (!current || current.phase !== "editing" || !editing || editing.id !== current.shownId || els.askDialog.open) return;
  // 그 사이 무언가 적었다면 그대로 둔다 (저장을 누를 때 받아 온 내용 위에 반영한다).
  if (editorTouched()) return;
  const found = findByUrl(current.url);
  if (editing.id ? found?.id === editing.id && sameAsShown(found) : !found) return;
  // 내용을 바꿔 보여 주되, 커서를 두었던 칸은 그대로 둔다.
  const focused = document.activeElement;
  openIncoming(current);
  if (focused instanceof HTMLElement && focused !== els.editorSave && els.editorForm.contains(focused)) focused.focus();
}

/** 보관소의 내용을 처음부터 다시 읽어 화면 쪽 목록을 맞춘다 (같은 기기의 다른 창이 무언가 바꿨을 때) */
async function reloadAll(current) {
  const [all, allFolders] = await Promise.all([current.store.all(), current.store.folders.all()]);
  if (app !== current) return;
  current.items = new Map(all.map((item) => [item.id, item]));
  current.folders = new Map(allFolders.map((folder) => [folder.id, folder]));
  current.sync.recount();
  refresh();
  refreshIncoming();
}

/**
 * 앱을 연 뒤 서버의 목록을 처음으로 다 받아 오면 true 로 끝난다. 받지 못했으면(오프라인, 오류, 로그인 풀림) false.
 * 같은 기기의 다른 창이 맞추는 중이라 차례를 얻지 못했으면, 그 창이 끝나기를 기다렸다가 다시 맞춘다.
 * 그 창이 받아 온 것은 이 창의 목록에 조금 늦게 들어오므로, 보관소에서 다시 읽은 뒤에 끝낸다.
 */
async function firstPull(current) {
  let result = await current.firstSync;
  let waited = false;
  while (app === current && result.outcome === "busy") {
    waited = true;
    await sleep(500);
    if (app !== current) break;
    result = await current.sync.request();
  }
  if (app !== current || result.outcome !== "done") return false;
  if (waited) await reloadAll(current);
  return app === current;
}

// ---------------------------------------------------------------- 저장 창 (밖에서 들어온 저장 요청)

/**
 * '저장'을 누른 뒤, 서버의 목록을 받아 오기를 기다리는 가장 긴 시간.
 * 받아 와야 다른 기기에서 같은 주소를 이미 저장했는지 알고, 이미 저장한 항목을 고칠 때 다른 기기의 변경을 덮지 않는다.
 */
const QUICK_PULL_WAIT = Number(config.pullWaitMs) || 3000;
/** 저장한 뒤 서버에 올라가기를 기다리는 시간. 넘기면 '이 기기에만 저장했다'고 알린다. */
const QUICK_UPLOAD_WAIT = Number(config.saveWaitMs) || 8000;
/** '저장했습니다'가 눈에 들어올 틈. 이만큼 보여 준 뒤 창을 닫는다. */
const QUICK_LEAVE_DELAY = 350;

const QUICK_TEXT = {
  saving: ["저장하는 중…", ""],
  saved: ["저장했습니다", "이 창은 닫으셔도 됩니다."],
  kept: ["이미 저장되어 있습니다", "이 창은 닫으셔도 됩니다."],
  cancel: ["저장하지 않았습니다", "이 창은 닫으셔도 됩니다."],
  local: [
    "이 기기에만 저장했습니다",
    "서버에 올리지 못해 다른 기기에는 아직 보이지 않습니다. 인터넷에 연결된 채로 개골저장소가 열려 있으면 저절로 올라갑니다.",
  ],
  // 사람이 손을 써야 올라가는 경우 (다시 로그인, 데이터베이스 준비). 무엇을 할지는 보관함 화면의 안내 띠에 있다.
  blocked: [
    "이 기기에만 저장했습니다",
    "서버에 올리지 못해 다른 기기에는 아직 보이지 않습니다. '보관함 열기'를 누르면 화면 위쪽에 해야 할 일이 적혀 있습니다.",
  ],
  refused: [
    "이 기기에만 저장했습니다",
    "서버가 이 항목을 받지 않았습니다. '보관함 열기'를 누르면 목록의 그 항목에 까닭이 적혀 있습니다.",
  ],
  trashed: [
    "저장하지 못했습니다",
    "다른 기기에서 지운 항목이라 휴지통에 있습니다. '보관함 열기'를 눌러 휴지통에서 되살려 주세요.",
  ],
  failed: ["저장하지 못했습니다", "'보관함 열기'를 눌러 다시 저장해 주세요."],
};

/** 저장 창 대신 알림을 보인다. kind 가 'saving' 이면 아직 일하는 중이고, 나머지는 끝난 것이다. */
function showQuick(kind) {
  if (!quick) return;
  quick.kind = kind;
  if (kind !== "saving") quick.phase = "done";
  const [title, text] = QUICK_TEXT[kind];
  for (const dialog of [els.askDialog, els.editorDialog]) if (dialog.open) dialog.close();
  // 알림을 먼저 보이게 한 뒤에 글을 적는다 (화면을 읽어 주는 도구는 보이는 곳의 글이 바뀔 때 읽어 준다).
  const first = els.quickView.hidden;
  show("quick");
  els.quickTitle.textContent = title;
  els.quickText.textContent = text;
  els.quickText.hidden = !text;
  els.quickOpen.hidden = kind === "saving";
  if (first) els.quickTitle.focus();
}

/** 저장 창이 일하는 동안 칸과 단추를 잠근다 (잠긴 동안 Esc 로 닫으면 '저장하는 중…' 알림으로 바뀐다) */
function lockEditor(locked) {
  els.editorForm.inert = locked;
  els.editorSave.disabled = locked;
  els.editorSave.textContent = locked ? "저장하는 중…" : "저장";
}

/** 저장 창에서 다시 손봐야 할 일이 생겼다: 잠근 것을 풀고 까닭을 적는다 */
function quickStay(message, existing = null) {
  if (quick) quick.phase = "editing";
  lockEditor(false);
  showUrlError(message, existing);
}

/**
 * 방금 저장한 항목이 서버에 올라갔는지 본다. 올라갈 때까지 정해진 시간만 기다린다.
 * 같은 기기의 다른 창이 맞추는 중이면 그 창이 끝나기를 기다렸다가 다시 본다.
 * until: 기다릴 수 있는 마지막 시각 (Date.now() 와 같은 단위)
 * 결과: 'uploaded' 올라갔다 | 'refused' 서버가 받지 않았다 | 'waiting' 아직 올리지 못했다
 *   | 'trashed' 맞추고 보니 지워진 항목이다 (다른 기기에서 지운 것을 방금 받아 왔다)
 */
async function waitUploaded(id, until) {
  const current = app;
  for (;;) {
    const left = until - Date.now();
    if (left <= 0) return "waiting";
    const result = await Promise.race([current.sync.request(), sleep(left).then(() => null)]);
    if (app !== current) return "waiting";
    let row = null;
    try {
      row = await current.store.get(id);
    } catch {
      return "waiting";
    }
    if (app !== current) return "waiting";
    if (row && !row.dirty) return row.deletedAt ? "trashed" : "uploaded";
    if (row?.syncError) return "refused";
    if (!result || result.outcome !== "busy") return "waiting";
    await sleep(Math.min(500, Math.max(0, until - Date.now())));
  }
}

/**
 * 저장 창에서 '저장'을 눌러 기기에 적은 뒤: 서버에 올리고 창을 떠난다.
 * kind: 'saved' | 'kept'. fields: 저장 창에 적혀 있던 내용 (readEditor 의 모양)
 */
async function finishQuick(id, kind, fields) {
  const current = quick;
  current.id = id;
  // 저장 단추를 누르는 사람은 곧 창을 떠난다. 그 전에 서버에 올려야 다른 기기에서 바로 보인다.
  const until = Date.now() + QUICK_UPLOAD_WAIT;
  let state = await waitUploaded(id, until);
  if (quick !== current) return; // 그 사이 로그인이 풀렸다
  if (state === "trashed") {
    // 다른 기기에서 지운 것을 방금 받아 왔다 (받아 오기가 늦어 '저장'을 누를 때는 몰랐다).
    // 방금 '저장'을 눌렀으니 되살린다. 되살리기는 받아 온 삭제보다 늦은 시각으로 적히므로(nextEditedAt) 서버가 받는다.
    // 그래도 지워진 채라면(기기에 적지 못했거나, 그 사이 또 지웠다) 저장했다고 하지 않고 그렇다고 알린다.
    // 완전히 지운 것이면(휴지통 비우기) 남은 내용이 없으므로, 저장 창에 적혀 있던 내용 전부로 되살린다.
    const revive = (now) => (isPurged(now) ? { ...fields, deletedAt: null } : now.deletedAt ? { deletedAt: null } : null);
    const restored = await commitPatches([{ id, patch: revive }]);
    if (quick !== current) return;
    kind = "saved";
    state = restored === null ? "trashed" : await waitUploaded(id, until);
    if (quick !== current) return;
  }
  if (state === "uploaded") leaveQuick(kind);
  // 저절로 다시 올라가는 경우(연결 끊김, 서버가 느림)와 사람이 손을 써야 하는 경우를 나눠 알린다.
  else if (state === "waiting") showQuick(["auth", "setup", "error"].includes(ui.status.phase) ? "blocked" : "local");
  else showQuick(state);
}

/**
 * 저장 창을 떠난다: 알림을 보이고, 창을 닫거나 보던 페이지로 돌아간다.
 * 브라우저가 창을 닫아 주지 않으면 알림이 그대로 남아 '닫아도 된다'고 알려 준다.
 */
function leaveQuick(kind, { now = false } = {}) {
  const current = quick;
  if (!current) return;
  showQuick(kind);
  const go = () => {
    if (quick !== current || current.phase !== "done") return;
    if (current.incoming.back && history.length > 1) history.back();
    else window.close();
  };
  // 사람이 창을 닫은 것이면(now) 바로 떠난다. 저장이 끝난 것이면 알림이 눈에 들어올 틈을 준다.
  if (now) go();
  else setTimeout(go, QUICK_LEAVE_DELAY);
}

/** 올리지 못했다고 알린 뒤에 서버와 맞춰졌으면 알림을 고친다 */
async function recheckQuick() {
  const current = quick;
  const pending = () => quick === current && ["local", "blocked", "refused"].includes(current.kind);
  if (!current || !pending() || !app) return;
  let row = null;
  try {
    row = await app.store.get(current.id);
  } catch {
    return;
  }
  // 올라갔으면 알림을 고친다. 그 사이 다른 기기에서 지운 것이 이겼다면(받아 와 보니 지워져 있다) 저장했다고 하지 않는다.
  if (pending() && row && !row.dirty) showQuick(row.deletedAt ? "trashed" : "saved");
}

/** 저장 창을 그만두고 평소의 보관함 화면으로 간다 */
function endQuick() {
  quick = null;
  delete document.documentElement.dataset.mode;
  if (!app) return;
  show("app");
  refresh();
}

// ---------------------------------------------------------------- 로그인

const LOGIN_MESSAGES = [
  [/invalid login credentials/i, "이메일 또는 비밀번호가 맞지 않습니다."],
  [/email not confirmed/i, "이메일 확인이 끝나지 않은 계정입니다."],
  [/rate limit|too many/i, "시도가 너무 많았습니다. 잠시 뒤에 다시 해 주세요."],
  [/failed to fetch|network|load failed/i, "서버에 연결하지 못했습니다. 인터넷 연결을 확인해 주세요."],
];

function loginMessage(error) {
  const text = String(error?.message || "");
  for (const [pattern, message] of LOGIN_MESSAGES) if (pattern.test(text)) return message;
  return "로그인하지 못했습니다. 잠시 뒤에 다시 해 주세요.";
}

function showLogin(message = "") {
  show("login");
  // 저장 단추나 공유로 들어왔는데 로그인이 안 되어 있으면, 왜 로그인 화면이 떴는지 알려 준다.
  els.loginNotice.hidden = !incomingWaiting();
  els.loginError.hidden = !message;
  els.loginError.textContent = message;
  els.loginPassword.value = "";
  els.loginSubmit.disabled = false;
  els.loginSubmit.textContent = "로그인";
}

async function onLoginSubmit(event) {
  event.preventDefault();
  const email = els.loginEmail.value.trim();
  const password = els.loginPassword.value;
  if (!email || !password) {
    els.loginError.hidden = false;
    els.loginError.textContent = "이메일과 비밀번호를 넣어 주세요.";
    return;
  }
  els.loginError.hidden = true;
  els.loginSubmit.disabled = true;
  els.loginSubmit.textContent = "로그인하는 중…";
  let result;
  try {
    result = await client.auth.signInWithPassword({ email, password });
  } catch (error) {
    result = { error };
  }
  if (result.error || !result.data?.user) {
    showLogin(loginMessage(result.error));
    return;
  }
  els.loginPassword.value = "";
  await enterApp({ id: result.data.user.id, email: result.data.user.email || email });
}

async function loadSession() {
  try {
    const { data, error } = await client.auth.getSession();
    return { session: data?.session || null, failed: Boolean(error) };
  } catch {
    return { session: null, failed: true };
  }
}

/**
 * 로그인이 저절로 풀렸을 때 (다른 창에서 로그아웃, 개골튜브에서 로그아웃, 로그인 정보 만료).
 * 이 기기의 목록과 아직 올리지 못한 변경은 지우지 않는다. 다시 로그인하면 이어서 올라간다.
 */
function onSessionGone(userId = null) {
  if (app && (!userId || app.user.id === userId)) {
    leaveApp().then(() => showLogin("로그인이 풀렸습니다. 다시 로그인해 주세요."));
  }
  writeLastUser(null);
}

/**
 * 같은 브라우저의 다른 창에서 다른 계정으로 로그인했을 때: 이 창도 그 계정의 보관함으로 바꾼다.
 * (기기 안 보관소는 계정마다 따로 있으므로 두 계정의 목록이 섞이지 않는다.)
 */
function onOtherUser(user) {
  if (!user?.id || !app || app.user.id === user.id) return;
  enterApp({ id: user.id, email: user.email || "" });
}

function onAuthEvent(event, session) {
  if (event === "SIGNED_OUT") {
    // 사용자가 직접 로그아웃한 경우는 logout() 이 이미 정리했다.
    onSessionGone();
  } else if ((event === "SIGNED_IN" || event === "TOKEN_REFRESHED") && session?.user && app) {
    if (app.user.id !== session.user.id) onOtherUser(session.user);
    else if (ui.status.phase !== "idle" && ui.status.phase !== "syncing") app.sync.request();
  }
}

async function logout() {
  if (!app) return;
  // 폴더 목록의 변경도 센다. 서버에 폴더 표가 아직 없어 올라가지 못한 것도 로그아웃하면 사라진다.
  const [itemCounts, folderCounts] = await Promise.all([app.store.countPending(), app.store.folders.countPending()]);
  const pending = itemCounts.waiting + itemCounts.failed + folderCounts.waiting + folderCounts.failed;
  const ok = await ask({
    title: "로그아웃",
    message: pending
      ? `아직 서버에 올리지 못한 변경이 ${count(pending)}건 있습니다.\n로그아웃하면 그 변경은 이 기기에서 사라집니다.`
      : "이 기기에 받아 둔 목록을 지우고 로그아웃합니다.\n다시 로그인하면 서버에서 다시 받습니다.",
    okText: "로그아웃",
    danger: true,
  });
  if (!ok || !app) return;
  const store = app.store;
  els.settingsDialog.close();
  // 같은 기기의 다른 창에도 알린다 (그 창도 로그인 화면으로 간다).
  app.channel?.postMessage({ type: "signed-out" });
  await leaveApp();
  show("boot");
  bootMessage("로그아웃하는 중…");
  // 이 기기에서만 로그아웃한다. 다른 기기의 로그인은 그대로 둔다.
  const [sessionGone, lastGone] = await Promise.all([dropLocalSession(), writeLastUser(null)]);
  let storeGone = true;
  try {
    await store.destroy();
  } catch {
    storeGone = false;
  }
  // 지우지 못한 것이 있으면 조용히 넘어가지 않는다 (함께 쓰는 기기에서는 사용자가 알아야 한다).
  showLogin(sessionGone && lastGone && storeGone ? "" : LEFTOVER_MESSAGE);
}

// ---------------------------------------------------------------- 작업 공간 열고 닫기

function enterApp(user) {
  if (app && app.user.id === user.id) return Promise.resolve();
  if (!entering) {
    entering = (async () => {
      if (app) await leaveApp();
      let store;
      try {
        store = await openStore(user.id);
      } catch (error) {
        show("boot");
        bootMessage("이 브라우저에서는 기기 안 보관소를 열 수 없습니다. 사생활 보호 창이 아닌 일반 창에서 열어 주세요.");
        return;
      }
      writeLastUser(user);
      const remote = createRemote(client, { userId: user.id, timeoutMs: config.requestTimeoutMs });
      const folderRemote = createFolderRemote(client, { userId: user.id, timeoutMs: config.requestTimeoutMs });
      const wikiRemote = createWikiRemote(client, { timeoutMs: config.requestTimeoutMs });
      const items = new Map();
      for (const item of await store.all()) items.set(item.id, item);
      const folders = new Map();
      for (const folder of await store.folders.all()) folders.set(folder.id, folder);
      const channel = "BroadcastChannel" in window ? new BroadcastChannel(`gaegol-storage:${user.id}`) : null;
      const sync = createSyncController({
        store,
        remote,
        lockName: `gaegol-storage-sync:${user.id}`,
        getSession: async () => {
          const { session, failed } = await loadSession();
          // 오류 없이 "로그인 정보 없음"이면 정말 풀린 것이다 (연결 문제와 구분).
          if (!session && !failed) setTimeout(() => onSessionGone(user.id), 0);
          // 다른 창에서 다른 계정으로 바꿨다면 이 창의 목록을 그 계정으로 올리면 안 된다.
          if (session && session.user?.id !== user.id) {
            setTimeout(() => onOtherUser(session.user), 0);
            return null;
          }
          return session;
        },
        refreshSession: async () => {
          const { data, error } = await client.auth.refreshSession();
          // 연결이 끊겨 받지 못한 것은 "로그인이 풀림"이 아니라 "오프라인"으로 다룬다.
          if (error && (error.name === "AuthRetryableFetchError" || !error.status)) {
            throw new RemoteError("network", "서버에 연결하지 못했습니다");
          }
          return !error && Boolean(data?.session);
        },
        onStatus: (status) => {
          ui.status = status;
          renderStatus();
          recheckQuick();
        },
        onChanged: (changed) => {
          if (!app) return;
          for (const item of changed) app.items.set(item.id, item);
          channel?.postMessage({ type: "changed" });
          refresh();
          refreshIncoming();
        },
        // 폴더 목록도 항목 다음에 함께 맞춘다. 서버에 폴더 표가 아직 없으면 이것만 건너뛴다.
        also: [
          {
            name: "folders",
            store: store.folders,
            remote: folderRemote,
            codec: FOLDER_CODEC,
            // 서버의 폴더 목록을 다 받은 직후에, 항목은 들어 있는데 폴더 목록에는 없는 폴더를 올린다
            // (옛 판에서 쓰던 폴더가 이렇게 폴더 목록에 들어온다).
            afterPull: () => adoptFolders(store),
            onChanged: (changed) => {
              if (!app) return;
              for (const folder of changed) app.folders.set(folder.id, folder);
              channel?.postMessage({ type: "changed" });
              refresh();
            },
          },
        ],
      });
      // firstSync: 앱을 열 때 시작한 첫 맞추기 (끝나면 풀리는 약속). 저장 창이 서버의 목록을 받아 왔는지 볼 때 쓴다 (firstPull).
      app = { user, store, remote, folderRemote, wikiRemote, items, folders, channel, sync, firstSync: null };
      if (channel) {
        channel.onmessage = async (event) => {
          if (!app || app.channel !== channel) return;
          if (event.data?.type === "signed-out") {
            // 다른 창에서 로그아웃했다 (또는 다시 로그인하려고 로그인 정보를 지웠다).
            onSessionGone(user.id);
            return;
          }
          await reloadAll(app);
        };
      }
      resetUi();
      show("app");
      refresh();
      renderStatus();
      app.firstSync = sync.start();
      consumeIncoming();
    })().finally(() => {
      entering = null;
    });
  }
  return entering;
}

async function leaveApp() {
  if (!app) return;
  const old = app;
  app = null;
  if (quick) {
    // 저장 창에서 아직 이 기기에 적기 전에 로그인이 풀렸다면 ('저장'을 누르고 받아 오기를 기다리던 중이어도),
    // 다시 로그인한 뒤 이어서 열 수 있게 들어온 값을 되돌려 둔다. 이미 적은 뒤라면 다음 맞추기 때 올라간다.
    if (quick.phase === "editing" || (quick.phase === "saving" && !quick.id)) stashIncoming(quick.incoming);
    quick = null;
    delete document.documentElement.dataset.mode;
  }
  old.sync.stop();
  old.channel?.close();
  old.store.close();
  forgetWiki();
  for (const dialog of [
    els.askDialog,
    els.folderDeleteDialog,
    els.foldersDialog,
    els.editorDialog,
    els.saveGuideDialog,
    els.settingsDialog,
    els.importDialog,
  ]) {
    if (dialog.open) dialog.close();
  }
  closeNav();
  selectWatcher?.destroy();
  selectWatcher = null;
  clear(els.list);
}

function resetUi() {
  ui.scope = { type: "all" };
  ui.query = "";
  ui.sort = "newest";
  ui.selecting = false;
  ui.selected.clear();
  ui.expanded.clear();
  ui.allTags = false;
  ui.rendered = PAGE;
  ui.status = { phase: "idle", lastSyncAt: null, waiting: 0, failed: 0, message: "", code: "", missing: [] };
  fm.selected = null;
  fm.notice = null;
  fm.after = null;
  els.searchInput.value = "";
  els.sortSelect.value = "newest";
}

const SAVE_FAILED = "기기에 저장하지 못했습니다. 저장 공간을 확인해 주세요.";

/**
 * 이 기기에서 한 변경 한 묶음(js/core/store.js 의 applyPlan)을 기기 안 보관소에 적고,
 * 화면과 다른 창에 알리고, 서버에 올리도록 알린다.
 * 항목과 폴더 줄을 한 번에 적으므로, 폴더 이름 바꾸기처럼 둘을 함께 고치는 일이 반만 적히지 않는다.
 * before: 적는 데 성공한 뒤 화면을 다시 그리기 직전에 부른다 (보고 있던 폴더를 새 이름으로 바꿔 둘 때 쓴다).
 * 돌려주는 값: { items, folders } 실제로 바뀐 것들. 기기에 적지 못했으면 null,
 *   그 사이 로그아웃했거나 다른 계정으로 바뀌었으면 undefined (이때는 아무 말도 하지 않는다).
 */
async function commitPlan(plan, before = null) {
  const current = app;
  if (!current) return undefined;
  let written;
  try {
    written = await current.store.applyPlan(plan);
  } catch (error) {
    if (app !== current) return undefined;
    console.error(error);
    return null;
  }
  if (app !== current) return undefined;
  for (const item of written.items) app.items.set(item.id, item);
  for (const folder of written.folders) app.folders.set(folder.id, folder);
  if (before) before(written);
  if (written.items.length || written.folders.length) {
    app.channel?.postMessage({ type: "changed" });
    app.sync.poke();
  }
  refresh();
  return written;
}

/** 이 기기에서 새로 만든 항목을 적는다. 적었으면 true. */
async function commit(items) {
  if (!app || !items.length) return false;
  const written = await commitPlan({ newItems: items });
  if (written === null) toast(SAVE_FAILED);
  return Boolean(written);
}

/**
 * 있던 항목을 고친다. 화면이 들고 있는 사본이 아니라 기기 안 보관소에 지금 들어 있는 항목에
 * '고칠 칸'만 덧입힌다. 화면을 보는 사이 다른 기기의 변경이 들어와 있어도 그것을 옛 내용으로
 * 덮어쓰지 않기 위해서다.
 * changes: [{ id, patch }]
 * 돌려주는 값: 실제로 바뀐 항목들. 적지 못했으면 null.
 */
async function commitPatches(changes) {
  if (!app || !changes.length) return [];
  const written = await commitPlan({ items: changes });
  if (written === null) toast(SAVE_FAILED);
  return written ? written.items : null;
}

function findByUrl(url, exceptId = null) {
  if (!app) return null;
  const key = urlKey(url);
  for (const item of app.items.values()) {
    if (!item.deletedAt && item.id !== exceptId && urlKey(item.url) === key) return item;
  }
  return null;
}

// ---------------------------------------------------------------- 무엇을 보여 줄지

function filterOptions() {
  const scope = ui.scope;
  const sort = scope.type === "reading" && ui.sort === "newest" ? "reading" : ui.sort;
  const base = { query: ui.query, sort };
  if (scope.type === "folder") return { ...base, view: "all", folder: scope.path };
  if (scope.type === "tag") return { ...base, view: "all", tag: scope.tag };
  return { ...base, view: scope.type };
}

function scopeTitle(scope = ui.scope) {
  if (scope.type === "reading") return "읽을거리";
  if (scope.type === "unfiled") return "폴더 없음";
  if (scope.type === "trash") return "휴지통";
  if (scope.type === "folder") return folderLabel(scope.path);
  if (scope.type === "tag") return "#" + scope.tag;
  return "전체";
}

function setScope(scope) {
  ui.scope = scope;
  ui.selected.clear();
  ui.rendered = PAGE;
  if (scope.type === "folder") {
    const parts = scope.path.split("/");
    for (let i = 1; i <= parts.length; i += 1) ui.expanded.add(parts.slice(0, i).join("/"));
  }
  closeNav();
  refresh();
  window.scrollTo(0, 0);
}

function refresh() {
  if (!app) return;
  ui.all = [...app.items.values()];
  ui.folders = [...app.folders.values()];
  ui.tree = buildFolderTree(ui.all, ui.folders);
  ui.flat = flattenTree(ui.tree);
  // 보고 있던 폴더가 없어졌으면 (이 기기나 다른 기기에서 지웠거나 이름을 바꿨으면) 전체 보기로 돌아간다.
  if (ui.scope.type === "folder" && !hasFolder(ui.scope.path)) {
    ui.scope = { type: "all" };
    ui.selected.clear();
    ui.rendered = PAGE;
  }
  ui.list = filterItems(ui.all, filterOptions());
  const visible = new Set(ui.list.map((item) => item.id));
  for (const id of ui.selected) if (!visible.has(id)) ui.selected.delete(id);
  renderSidebar();
  renderHead();
  renderList();
  renderBulk();
  renderFolderOptions();
  renderFolders();
  syncEditorFolders();
}

/** 지금 보이는 폴더 가운데 그 경로가 있는가 */
function hasFolder(path) {
  return ui.flat.some((row) => row.path === path);
}

/** 폴더 경로를 사람이 읽기 좋게: "개발/웹" → "개발 / 웹" */
function folderLabel(path) {
  return path.split("/").join(" / ");
}

/** 지금의 항목과 폴더 줄 (폴더 규칙이 계획을 세울 때 본다) */
function folderState() {
  return { items: app.items.values(), folders: app.folders.values() };
}

/**
 * 폴더를 고르는 칸에 넣을 목록. 맨 앞에 top(예: "폴더 없음", "맨 위")이 오고, 폴더는 화면에 보이는 순서대로 온다.
 * except: 이 폴더와 그 아래 폴더는 뺀다 (자기 자신 안으로 옮길 수는 없으므로).
 * keep: 목록에 없더라도 넣어 둘 경로 (지금 골라져 있는 값이 사라지지 않게).
 */
function folderChoices({ top, except = null, keep = "", allowNew = false }) {
  const options = [{ value: "", label: top }];
  let kept = !keep;
  for (const row of ui.flat) {
    if (except && isWithin(row.path, except)) continue;
    if (row.path === keep) kept = true;
    options.push({ value: row.path, label: folderLabel(row.path) });
  }
  if (!kept) options.push({ value: keep, label: folderLabel(keep) });
  if (allowNew) options.push({ value: NEW_FOLDER, label: "＋ 새 폴더 만들기…" });
  return options;
}

// ---------------------------------------------------------------- 왼쪽 메뉴

function navButton({ label, iconName, total, current, dataset }) {
  return h(
    "button",
    { class: "nav-item", type: "button", "aria-current": current ? "true" : null, dataset },
    icon(iconName),
    h("span", { class: "nav-label", text: label }),
    h("span", { class: "nav-count", text: count(total) }),
  );
}

function renderFolderNodes(nodes, depth, container) {
  for (const node of nodes) {
    const hasChildren = node.children.length > 0;
    const expanded = hasChildren && ui.expanded.has(node.path);
    const current = ui.scope.type === "folder" && ui.scope.path === node.path;
    container.append(
      h(
        "div",
        { class: "folder-row" },
        h(
          "button",
          {
            class: "folder-toggle" + (hasChildren ? "" : " leaf"),
            type: "button",
            style: { "--depth": Math.min(depth, INDENT_MAX) },
            dataset: { toggle: node.path },
            "aria-expanded": hasChildren ? String(expanded) : null,
            "aria-label": `${node.name} 아래 폴더 ${expanded ? "접기" : "펼치기"}`,
            tabindex: hasChildren ? null : "-1",
            "aria-hidden": hasChildren ? null : "true",
          },
          icon("chevron"),
        ),
        navButton({ label: node.name, iconName: "folder", total: node.total, current, dataset: { folder: node.path } }),
      ),
    );
    if (expanded) renderFolderNodes(node.children, depth + 1, container);
  }
}

function renderSidebar() {
  const counts = countViews(ui.all);
  const type = ui.scope.type;

  clear(els.navViews);
  els.navViews.append(
    navButton({ label: "전체", iconName: "bookmark", total: counts.all, current: type === "all", dataset: { view: "all" } }),
    navButton({ label: "읽을거리", iconName: "book", total: counts.reading, current: type === "reading", dataset: { view: "reading" } }),
  );
  if (counts.unfiled > 0 && counts.unfiled < counts.all) {
    els.navViews.append(
      navButton({ label: "폴더 없음", iconName: "inbox", total: counts.unfiled, current: type === "unfiled", dataset: { view: "unfiled" } }),
    );
  }

  clear(els.navFolders);
  if (ui.tree.length) renderFolderNodes(ui.tree, 0, els.navFolders);
  else els.navFolders.append(h("p", { class: "nav-empty", text: "아직 폴더가 없습니다. '관리'에서 만들 수 있습니다." }));

  clear(els.navTags);
  const tags = countTags(ui.all);
  if (!tags.length) els.navTags.append(h("p", { class: "nav-empty", text: "항목에 태그를 적으면 여기에 나타납니다." }));
  const shown = ui.allTags ? tags : tags.slice(0, TAGS_SHOWN);
  for (const { tag, count: n } of shown) {
    const current = type === "tag" && ui.scope.tag.toLowerCase() === tag.toLowerCase();
    els.navTags.append(
      h(
        "button",
        { class: "chip", type: "button", "aria-current": current ? "true" : null, dataset: { tag } },
        h("span", { text: tag }),
        h("span", { class: "nav-count", text: count(n) }),
      ),
    );
  }
  if (tags.length > TAGS_SHOWN) {
    els.navTags.append(
      h("button", {
        class: "chip more",
        type: "button",
        dataset: { moreTags: "1" },
        text: ui.allTags ? "줄이기" : `${count(tags.length - TAGS_SHOWN)}개 더 보기`,
      }),
    );
  }

  clear(els.navTrash);
  els.navTrash.append(
    navButton({ label: "휴지통", iconName: "trash", total: counts.trash, current: type === "trash", dataset: { view: "trash" } }),
  );
}

function onSidebarClick(event) {
  const target = event.target.closest("button");
  if (!target) return;
  const data = target.dataset;
  if (data.toggle !== undefined) {
    if (ui.expanded.has(data.toggle)) ui.expanded.delete(data.toggle);
    else ui.expanded.add(data.toggle);
    renderSidebar();
  } else if (data.folder !== undefined) {
    setScope({ type: "folder", path: data.folder });
  } else if (data.view !== undefined) {
    setScope({ type: data.view });
  } else if (data.tag !== undefined) {
    setScope({ type: "tag", tag: data.tag });
  } else if (data.moreTags !== undefined) {
    ui.allTags = !ui.allTags;
    renderSidebar();
  }
}

/**
 * 휴대폰의 '뒤로' 단추(또는 Esc)를 눌렀을 때 앱이 닫히는 대신 열려 있는 것만 닫히게 한다.
 * 이 기능(CloseWatcher)이 없는 브라우저에서는 아무 일도 하지 않는다.
 */
function watchClose(onClose) {
  if (typeof window.CloseWatcher !== "function") return null;
  try {
    const watcher = new window.CloseWatcher();
    watcher.onclose = onClose;
    return watcher;
  } catch {
    return null;
  }
}

let navWatcher = null;
let selectWatcher = null;

function openNav() {
  if (els.sidebar.classList.contains("open")) return;
  els.sidebar.classList.add("open");
  els.scrim.hidden = false;
  els.navToggle.setAttribute("aria-expanded", "true");
  navWatcher = watchClose(closeNav);
}

function closeNav() {
  els.sidebar.classList.remove("open");
  els.scrim.hidden = true;
  els.navToggle.setAttribute("aria-expanded", "false");
  navWatcher?.destroy();
  navWatcher = null;
}

// ---------------------------------------------------------------- 목록

function renderHead() {
  const scope = ui.scope;
  els.listTitle.textContent = scopeTitle();
  els.listCount.textContent = `${count(ui.list.length)}개`;
  els.folderManageHere.hidden = scope.type !== "folder" || ui.selecting;
  els.sortSelect.closest(".select").hidden = scope.type === "trash";
  // 찾는 낱말로 목록을 좁혀 두었어도, 휴지통에 무언가 있으면 비울 수 있다.
  els.trashEmpty.hidden = scope.type !== "trash" || ui.selecting || wholeTrash().length === 0;
  els.selectButton.hidden = ui.list.length === 0 && !ui.selecting;
  els.selectButton.setAttribute("aria-pressed", String(ui.selecting));
  els.selectButton.textContent = ui.selecting ? "선택 끝" : "선택";

  clear(els.scopeHint);
  if (ui.query && scope.type !== "all") {
    els.scopeHint.hidden = false;
    els.scopeHint.append(
      `'${scopeTitle()}' 안에서 찾은 결과입니다. `,
      h("button", { class: "link-btn", type: "button", text: "전체에서 찾기", onclick: () => setScope({ type: "all" }) }),
    );
  } else if (scope.type === "trash" && ui.list.length) {
    els.scopeHint.hidden = false;
    els.scopeHint.textContent = `지운 항목은 ${TRASH_DAYS}일 동안 여기에 보이고, 그 안에 되살릴 수 있습니다. 휴지통을 비우면 되살릴 수 없습니다.`;
  } else {
    els.scopeHint.hidden = true;
  }
}

function monogram(host) {
  const first = Array.from(host)[0];
  return first ? first.toUpperCase() : "?";
}

function renderItem(item) {
  const inTrash = ui.scope.type === "trash";
  const selected = ui.selected.has(item.id);
  const host = displayHost(item.url);
  const title = item.title || displayUrl(item.url);
  const when = inTrash ? `${relativeDay(item.deletedAt)} 지움` : relativeDay(item.createdAt);
  const meta = [host, item.folder ? folderLabel(item.folder) : "", when].filter(Boolean).join(" · ");

  const text = h(
    "span",
    { class: "item-text" },
    h("span", { class: "item-title", text: title }),
    h("span", { class: "item-meta", text: meta }),
    item.note ? h("span", { class: "item-note", text: item.note }) : null,
    item.syncError ? h("span", { class: "item-problem", text: `서버에 올리지 못했습니다: ${item.syncError}` }) : null,
  );
  const mono = h("span", { class: "mono", "aria-hidden": "true", style: { "--hue": hueOf(host) }, text: monogram(host) });
  // 저장된 값이 웹 주소가 아닐 때는 누를 수 있는 링크로 만들지 않는다.
  const main = /^https?:\/\//i.test(item.url)
    ? h("a", { class: "item-main", href: item.url, target: "_blank", rel: "noopener noreferrer" }, mono, text)
    : h("div", { class: "item-main" }, mono, text);

  const tags =
    item.tags.length && !inTrash
      ? h(
          "div",
          { class: "item-tags" },
          item.tags.map((tag) => h("button", { class: "chip", type: "button", dataset: { tag }, text: tag })),
        )
      : null;

  let actions = null;
  if (!ui.selecting) {
    actions = inTrash
      ? h(
          "div",
          { class: "item-actions" },
          h("button", { class: "btn quiet", type: "button", dataset: { act: "restore" } }, icon("restore"), "되살리기"),
        )
      : h(
          "div",
          { class: "item-actions" },
          h(
            "button",
            {
              class: "icon-btn read-btn",
              type: "button",
              dataset: { act: "read" },
              "aria-pressed": String(item.isReading),
              "aria-label": item.isReading ? "읽을거리에서 빼기" : "읽을거리에 넣기",
              title: item.isReading ? "읽을거리에서 빼기" : "읽을거리에 넣기",
            },
            icon("book"),
          ),
          h("button", { class: "icon-btn", type: "button", dataset: { act: "edit" }, "aria-label": "고치기", title: "고치기" }, icon("edit")),
        );
  }

  return h(
    "li",
    { class: "item" + (selected ? " selected" : ""), dataset: { id: item.id } },
    ui.selecting
      ? h("label", { class: "item-check" }, h("input", { type: "checkbox", checked: selected, "aria-label": `${title} 선택` }))
      : null,
    h("div", { class: "item-body" }, main, tags),
    actions,
  );
}

function renderList() {
  clear(els.list);
  const until = Math.min(ui.rendered, ui.list.length);
  const fragment = document.createDocumentFragment();
  for (let i = 0; i < until; i += 1) fragment.append(renderItem(ui.list[i]));
  els.list.append(fragment);
  renderEmpty();
  requestAnimationFrame(fillViewport);
}

/** 아래로 내려가면 다음 묶음을 이어 붙인다. */
function fillViewport() {
  // 저장 창에서는 목록이 감춰져 있어 '어디까지 보이는지'를 잴 수 없다 (재면 늘 '더 그려야 한다'가 나온다).
  if (!app || quick || ui.rendered >= ui.list.length) return;
  const box = els.listSentinel.getBoundingClientRect();
  if (box.top > window.innerHeight + 800) return;
  const from = ui.rendered;
  ui.rendered = Math.min(ui.rendered + PAGE, ui.list.length);
  const fragment = document.createDocumentFragment();
  for (let i = from; i < ui.rendered; i += 1) fragment.append(renderItem(ui.list[i]));
  els.list.append(fragment);
  requestAnimationFrame(fillViewport);
}

function renderEmpty() {
  clear(els.emptyState);
  if (ui.list.length) {
    els.emptyState.hidden = true;
    return;
  }
  els.emptyState.hidden = false;
  const scope = ui.scope;
  const hasAny = ui.all.some((item) => !item.deletedAt);
  if (ui.query) {
    els.emptyState.append(icon("search"), h("strong", { text: "찾는 내용이 없습니다" }), h("p", { text: "다른 낱말로 찾아보세요. 제목, 주소, 메모, 태그, 폴더 이름에서 찾습니다." }));
  } else if (scope.type === "trash") {
    els.emptyState.append(icon("trash"), h("strong", { text: "휴지통이 비어 있습니다" }), h("p", { text: `지운 항목은 ${TRASH_DAYS}일 동안 여기에서 되살릴 수 있습니다.` }));
  } else if (scope.type === "reading") {
    els.emptyState.append(icon("book"), h("strong", { text: "읽을거리가 비어 있습니다" }), h("p", { text: "목록에서 책 모양 단추를 누르면 여기에 모입니다." }));
  } else if (!hasAny) {
    els.emptyState.append(
      icon("bookmark"),
      h("strong", { text: "아직 저장한 즐겨찾기가 없습니다" }),
      h("p", { text: "주소를 하나씩 추가하거나, 브라우저에서 내보낸 즐겨찾기 파일을 한 번에 가져올 수 있습니다." }),
      h(
        "div",
        { class: "button-row" },
        h("button", { class: "btn primary", type: "button", text: "즐겨찾기 추가", onclick: () => openEditor({}) }),
        h("button", { class: "btn", type: "button", text: "파일에서 가져오기", onclick: () => els.importFile.click() }),
      ),
    );
  } else {
    els.emptyState.append(icon("folder"), h("strong", { text: "여기에는 항목이 없습니다" }));
  }
}

function onListClick(event) {
  if (!app) return;
  const row = event.target.closest(".item");
  if (!row) return;
  const item = app.items.get(row.dataset.id);
  if (!item) return;

  if (ui.selecting) {
    // 선택하는 동안에는 줄 어디를 눌러도 선택만 바뀐다 (링크가 열리지 않는다).
    if (!event.target.closest(".item-check")) event.preventDefault();
    if (event.target.closest(".item-check") && event.target.tagName !== "INPUT") return;
    toggleSelected(item.id);
    return;
  }

  const button = event.target.closest("button");
  if (!button) return;
  if (button.dataset.tag !== undefined) setScope({ type: "tag", tag: button.dataset.tag });
  else if (button.dataset.act === "read") toggleReading(item);
  else if (button.dataset.act === "edit") openEditor({ item });
  else if (button.dataset.act === "restore") restoreItems([item.id]);
}

async function toggleReading(item) {
  const on = !item.isReading;
  const changed = await commitPatches([{ id: item.id, patch: (now) => (now.isReading === on ? null : { isReading: on }) }]);
  if (changed?.length) toast(on ? "읽을거리에 넣었습니다." : "읽을거리에서 뺐습니다.", { duration: 2500 });
}

async function trashItems(ids) {
  if (!app || !ids.length) return;
  const deletedAt = new Date().toISOString();
  const changed = await commitPatches(ids.map((id) => ({ id, patch: (now) => (now.deletedAt ? null : { deletedAt }) })));
  if (!changed?.length) return;
  toast(changed.length === 1 ? "지웠습니다." : `${count(changed.length)}개를 지웠습니다.`, {
    action: "실행 취소",
    onAction: () => restoreItems(changed.map((item) => item.id), { quiet: true }),
  });
}

async function restoreItems(ids, { quiet = false } = {}) {
  if (!app || !ids.length) return;
  // 적는 순간 지워져 있는 것만 되살린다. 그 사이 완전히 지운 항목은 되살릴 내용이 없으므로 건드리지 않는다.
  const changed = await commitPatches(ids.map((id) => ({ id, patch: restoreIfDeleted })));
  if (changed?.length && !quiet) {
    toast(changed.length === 1 ? "되살렸습니다." : `${count(changed.length)}개를 되살렸습니다.`, { duration: 2500 });
  }
}

// ---------------------------------------------------------------- 완전히 지우기 (휴지통 비우기)
//
// 서버의 줄을 없애지 않고 내용만 비운다. 규칙은 js/core/model.js 의 PURGED_AT 에 있다.

/**
 * '완전히 지우기'를 누른 뒤, 비우기 전에 서버의 지금 내용을 받아 오기를 기다리는 가장 긴 시간.
 * 다른 기기에서 방금 되살린 항목을 이 기기가 아직 모르는 채 비우면, 비운 쪽이 더 나중이라 그 내용이 어디에도 남지 않는다.
 * 연결이 안 되면 이만큼만 기다리고, 이 기기가 아는 대로 비운다.
 */
const PURGE_PULL_WAIT = Number(config.pullWaitMs) || 3000;

/** 지금 휴지통에 보이는 항목 전부 (찾는 낱말로 좁히지 않은 것) */
function wholeTrash() {
  return ui.all.filter((item) => isInTrash(item));
}

/**
 * 지운 항목을 완전히 지울지 묻고, 그러라고 하면 지운다. 되돌릴 수 없으므로 몇 개인지 알리고 확인을 받는다.
 * ids: 물을 때 알려 준 항목들. 알려 준 것만 지운다 (창이 떠 있는 사이 휴지통에 새로 들어온 것은 남는다).
 * also: 묻지 않고 함께 비울 항목들 (휴지통 기간이 지나 화면에는 보이지 않는 것). 개수에는 넣지 않는다.
 * 적는 순간에 지워져 있는 것만 비우므로, 창이 떠 있는 사이 되살린 항목은 그대로 남는다.
 * 다른 기기에서 되살린 것도 남도록, 적기 직전에 서버와 한 번 맞춘다 (PURGE_PULL_WAIT).
 * 돌려주는 값: 지웠으면 true
 */
async function askPurge({ title, message, ids, also = [] }) {
  if (!app || !ids.length) return false;
  let purged = 0;
  const ok = await ask({
    title,
    message,
    okText: "완전히 지우기",
    danger: true,
    run: async () => {
      await Promise.race([app?.sync.request(), sleep(PURGE_PULL_WAIT)]);
      const written = await commitPlan({ items: [...ids, ...also].map((id) => ({ id, patch: purgeIfDeleted })) });
      // 아래쪽 알림은 이 창에 가려 보이지 않는다. 창 안에 적는다.
      if (written === null) return SAVE_FAILED;
      const told = new Set(ids);
      purged = written ? written.items.filter((item) => told.has(item.id)).length : 0;
      return "";
    },
  });
  if (!ok || !app) return false;
  // 방금 지운 것의 '실행 취소'가 아직 떠 있으면 거둔다. 완전히 지운 것은 되돌릴 수 없다.
  for (const node of [...els.toasts.children]) if (node.querySelector("button")) node.remove();
  toast(purged ? `${count(purged)}개를 완전히 지웠습니다.` : "완전히 지운 항목이 없습니다.");
  return true;
}

async function emptyTrash() {
  const ids = wholeTrash().map((item) => item.id);
  // 휴지통 기간이 지나 보이지 않는 것도 기기와 서버에는 내용이 남아 있다. 비울 때 함께 비운다.
  const also = ui.all.filter((item) => item.deletedAt && !isInTrash(item) && !isPurged(item)).map((item) => item.id);
  let message = `휴지통의 항목 ${count(ids.length)}개를 완전히 지웁니다. 되돌릴 수 없습니다.`;
  if (ui.query && ui.list.length !== ids.length) message += " 찾은 것만이 아니라 휴지통에 있는 전부입니다.";
  // 휴지통이 비면 '휴지통 비우기' 단추도 사라진다.
  if (await askPurge({ title: "휴지통 비우기", message, ids, also })) focusFallback(els.askDialog);
}

async function bulkPurge() {
  // 고른 항목의 식별자만 기억한다. 창이 떠 있는 사이 되살린 것은 적을 때 걸러진다.
  const ids = [...ui.selected];
  const done = await askPurge({
    title: "완전히 지우기",
    message: `고른 항목 ${count(ids.length)}개를 완전히 지웁니다. 되돌릴 수 없습니다.`,
    ids,
  });
  if (done) setSelecting(false);
}

// ---------------------------------------------------------------- 여러 개 선택

function setSelecting(on) {
  ui.selecting = on;
  ui.selected.clear();
  selectWatcher?.destroy();
  selectWatcher = on ? watchClose(() => setSelecting(false)) : null;
  refresh();
}

function toggleSelected(id) {
  if (ui.selected.has(id)) ui.selected.delete(id);
  else ui.selected.add(id);
  const row = els.list.querySelector(`.item[data-id="${CSS.escape(id)}"]`);
  if (row) {
    const on = ui.selected.has(id);
    row.classList.toggle("selected", on);
    const box = row.querySelector(".item-check input");
    if (box) box.checked = on;
  }
  renderBulk();
}

function renderBulk() {
  els.bulkBar.hidden = !ui.selecting;
  els.fab.hidden = ui.selecting;
  if (!ui.selecting) return;
  const n = ui.selected.size;
  const inTrash = ui.scope.type === "trash";
  els.bulkCount.textContent = `${count(n)}개 선택`;
  els.bulkAll.checked = n > 0 && n === ui.list.length;
  els.bulkAll.indeterminate = n > 0 && n < ui.list.length;
  els.bulkMove.hidden = inTrash;
  els.bulkReadOn.hidden = inTrash;
  els.bulkReadOff.hidden = inTrash;
  els.bulkDelete.hidden = inTrash;
  els.bulkRestore.hidden = !inTrash;
  els.bulkPurge.hidden = !inTrash;
  for (const button of [els.bulkMove, els.bulkReadOn, els.bulkReadOff, els.bulkDelete, els.bulkRestore, els.bulkPurge]) button.disabled = n === 0;
}

async function bulkMove() {
  // 고른 항목의 식별자만 기억한다. 창이 떠 있는 사이 내용이 바뀔 수 있으므로 내용은 적을 때 다시 읽는다.
  const ids = [...ui.selected];
  const folder = await pickFolder({
    title: "폴더 이동",
    message: `${count(ids.length)}개 항목을 옮깁니다.`,
    label: "옮길 폴더",
    value: ui.scope.type === "folder" ? ui.scope.path : "",
    okText: "옮기기",
  });
  if (folder === null || !app) return;
  setSelecting(false);
  const changed = await commitPatches(ids.map((id) => ({ id, patch: (now) => (now.folder === folder ? null : { folder }) })));
  if (changed?.length) {
    toast(
      folder
        ? `${count(changed.length)}개를 '${folderLabel(folder)}'(으)로 옮겼습니다.`
        : `${count(changed.length)}개를 폴더에서 꺼냈습니다.`,
    );
  }
}

async function bulkReading(on) {
  const ids = [...ui.selected];
  setSelecting(false);
  const changed = await commitPatches(ids.map((id) => ({ id, patch: (now) => (now.isReading === on ? null : { isReading: on }) })));
  if (changed?.length) {
    toast(on ? `${count(changed.length)}개를 읽을거리에 넣었습니다.` : `${count(changed.length)}개를 읽을거리에서 뺐습니다.`);
  }
}

// ---------------------------------------------------------------- 폴더 고르기와 만들기
//
// 폴더는 사용자가 직접 관리한다. 항목에 폴더 이름을 글자로 적는 대신, 있는 폴더 가운데서 고른다.
// 폴더를 만들고, 이름을 바꾸고, 옮기고, 지우는 규칙은 js/core/folders.js 에 있다.

const FOLDER_PROBLEMS = {
  empty: "폴더 이름을 넣어 주세요.",
  slash: "폴더 이름에는 빗금(/)을 쓸 수 없습니다.",
  "too-long": `이름이 너무 깁니다. 폴더 이름은 ${FOLDER_NAME_MAX}자, 윗단계까지 합친 길이는 ${LIMITS.folder}자까지입니다.`,
  exists: "그 자리에 같은 이름의 폴더가 이미 있습니다.",
  "no-parent": "고른 위치의 폴더가 지금은 없습니다. 창을 닫고 다시 해 주세요.",
  "no-target": "옮길 폴더가 지금은 없습니다. 창을 닫고 다시 해 주세요.",
  missing: "이 폴더는 지금 없습니다. 다른 기기에서 지웠거나 이름을 바꿨을 수 있습니다.",
  "into-itself": "폴더를 자기 자신이나 그 아래 폴더로 옮길 수는 없습니다.",
};

/** 이름을 같게 바꾸는 것으로는 두 폴더가 합쳐지지 않는다. 합치는 길을 알려 준다. */
const MERGE_HINT = " 두 폴더를 합치려면, 한쪽을 삭제하면서 '다른 폴더로 옮기기'를 고르세요.";

/**
 * 하지 못한 까닭을 알리는 글.
 * merge: 같은 이름이 있을 때 합치는 길을 덧붙인다.
 * nesting: 이름에 빗금을 넣었을 때, 폴더 안에 폴더를 만드는 길을 덧붙인다 (그 창에서 쓸 수 있는 방법으로).
 */
function folderProblem(reason, { merge = false, nesting = "" } = {}) {
  const text = FOLDER_PROBLEMS[reason] || "하지 못했습니다. 잠시 뒤에 다시 해 주세요.";
  if (merge && reason === "exists") return text + MERGE_HINT;
  if (nesting && reason === "slash") return `${text} ${nesting}`;
  return text;
}

/** 서버에 폴더 표가 아직 없어, 폴더 목록이 이 기기에만 남아 있는가 */
function foldersMissing() {
  return Boolean(ui.status.missing?.includes("folders"));
}

/**
 * 새 폴더를 만드는 물음. parent: 처음에 골라 둘 위치 (맨 위면 빈 글자).
 * 돌려주는 값: 만든 폴더의 경로. 취소했으면 null.
 */
async function newFolderFlow({ parent = "" } = {}) {
  let created = null;
  const answer = await ask({
    title: "새 폴더",
    input: { label: "폴더 이름", placeholder: "예: 개발" },
    select: { label: "만들 위치", options: folderChoices({ top: "맨 위" }), value: parent },
    okText: "만들기",
    run: async ({ input, select }) => {
      if (!app) return "";
      const planned = planCreate(folderState(), { parent: select, name: input });
      if (!planned.ok) {
        return folderProblem(planned.reason, { nesting: "다른 폴더 안에 만들려면 아래 '만들 위치'에서 그 폴더를 골라 주세요." });
      }
      const written = await commitPlan(planned.plan);
      if (written === null) return SAVE_FAILED;
      if (written) created = planned.path;
      return "";
    },
  });
  return answer === null ? null : created;
}

/**
 * 폴더를 하나 고르게 한다 ("폴더 없음"도 고를 수 있다). "새 폴더 만들기"를 고르면 이어서 새 폴더를 만든다.
 * 돌려주는 값: 고른 폴더의 경로 (폴더 없음은 빈 글자). 취소했으면 null.
 */
async function pickFolder({ title, message = "", label, value = "", okText = "확인" }) {
  const picked = await ask({
    title,
    message,
    select: { label, options: folderChoices({ top: "폴더 없음", allowNew: true }), value },
    okText,
  });
  if (picked === null || !app) return null;
  return picked === NEW_FOLDER ? newFolderFlow() : picked;
}

// ---------------------------------------------------------------- 폴더 관리 창

// 창의 짜임: 위에 알림, 가운데에 폴더 목록(길면 이 부분만 움직인다), 아래에 고른 폴더로 할 일 단추들.
// 단추를 폴더 줄 옆이 아니라 창 아래쪽에 둔 까닭: '위로'를 누르면 폴더 줄이 움직이는데, 단추까지
// 따라 움직이면 같은 자리를 이어 누를 때 엉뚱한 것이 눌린다.

function openFolders({ select = null } = {}) {
  if (!app) return;
  closeNav();
  fm.selected = select && hasFolder(select) ? select : null;
  fm.notice = null;
  fm.after = fm.selected ? { path: fm.selected, focus: true } : null;
  fm.drawn = "";
  if (!els.foldersDialog.open) els.foldersDialog.showModal();
  renderFolders();
}

/** 폴더 관리 창 위에 다른 창(물음 창, 삭제 창)이 떠 있는가 */
function foldersCovered() {
  return els.askDialog.open || els.folderDeleteDialog.open;
}

function folderRow(path) {
  return [...els.foldersTree.children].find((node) => node.dataset.path === path) || null;
}

function folderAction(act) {
  return els.foldersActions.querySelector(`[data-act="${act}"]`);
}

function renderFolders() {
  if (!els.foldersDialog.open) return;
  if (fm.selected && !hasFolder(fm.selected)) fm.selected = null;
  els.foldersSetup.hidden = !foldersMissing();
  els.foldersHint.hidden = ui.flat.length === 0;
  els.foldersEmpty.hidden = ui.flat.length > 0;

  const live = liveFolders(ui.folders);
  let ordered = false;
  for (const folder of live.values()) if (folder.sortOrder !== null) ordered = true;
  // 사라질 단추에 눌림 자리가 있으면 먼저 옮겨 둔다 (그러지 않으면 자리를 잃는다).
  if (!ordered && document.activeElement === els.foldersResetOrder) els.foldersNew.focus();
  els.foldersResetOrder.hidden = !ordered;

  // 목록. 보이는 내용이 그대로면 다시 그리지 않는다: 다른 기기와 맞출 때마다 다시 그리면
  // 누르고 있던 줄이 바뀌고 눌림 자리도 사라진다.
  const rows = ui.flat.map((row) => ({ ...row, problem: live.get(row.path)?.syncError || "" }));
  const drawn = JSON.stringify([fm.selected, rows.map((row) => [row.path, row.total, row.problem])]);
  if (drawn !== fm.drawn) {
    fm.drawn = drawn;
    const fragment = document.createDocumentFragment();
    for (const row of rows) {
      const selected = fm.selected === row.path;
      const depth = Math.min(row.depth, INDENT_MAX);
      fragment.append(
        h(
          "li",
          { class: selected ? "fm-item selected" : "fm-item", dataset: { path: row.path } },
          h(
            "button",
            { class: "fm-row", type: "button", style: { "--depth": depth }, "aria-pressed": String(selected) },
            icon("folder"),
            h("span", { class: "fm-name", text: row.name }),
            h("span", { class: "fm-count", text: row.total ? `항목 ${count(row.total)}` : "비어 있음" }),
          ),
          row.problem ? h("p", { class: "fm-problem", style: { "--depth": depth }, text: `서버에 올리지 못했습니다: ${row.problem}` }) : null,
        ),
      );
    }
    // 눌림 자리가 목록 안에 있었다면, 다시 그린 뒤 같은 폴더의 줄에 돌려준다.
    const held = els.foldersTree.contains(document.activeElement) ? document.activeElement.closest(".fm-item")?.dataset.path : null;
    els.foldersTree.replaceChildren(fragment);
    if (held != null) folderRow(held)?.querySelector(".fm-row").focus({ preventScroll: true });
  }

  // 아래쪽 단추들
  const picked = fm.selected;
  if (!picked && els.foldersActions.contains(document.activeElement)) els.foldersNew.focus();
  els.foldersActions.hidden = !picked;
  if (picked) {
    els.foldersPicked.textContent = `고른 폴더: ${folderLabel(picked)}`;
    const siblings = ui.flat.filter((row) => parentOf(row.path) === parentOf(picked));
    const index = siblings.findIndex((row) => row.path === picked);
    const ends = { up: index <= 0, down: index === siblings.length - 1 };
    for (const act of ["up", "down"]) {
      const button = folderAction(act);
      if (ends[act] && document.activeElement === button) {
        // 맨 위(맨 아래)에 닿아 단추가 꺼진다. 눌림 자리를 반대쪽 단추나 그 폴더 줄로 옮긴다.
        const other = act === "up" ? "down" : "up";
        (ends[other] ? folderRow(picked)?.querySelector(".fm-row") : folderAction(other))?.focus({ preventScroll: true });
      }
      button.disabled = ends[act];
    }
  }

  // 다른 창이 위에 떠 있는 동안에는 알림과 눌림 자리를 건드리지 않는다. 그 창이 닫힌 뒤에 다시 부른다.
  if (foldersCovered()) return;
  els.foldersNotice.hidden = !fm.notice;
  els.foldersNotice.textContent = fm.notice?.text || "";
  els.foldersNotice.className = fm.notice?.kind ? `notice ${fm.notice.kind}` : "notice";
  if (fm.after) {
    const { path, focus } = fm.after;
    fm.after = null;
    const item = folderRow(path);
    if (item) {
      if (focus) item.querySelector(".fm-row").focus({ preventScroll: true });
      item.scrollIntoView({ block: "nearest" });
    }
  }
}

/** 폴더 줄을 누르면 그 폴더를 고른다 (다시 누르면 고르기를 푼다). */
function onFoldersClick(event) {
  if (!app) return;
  const item = event.target.closest(".fm-row")?.closest(".fm-item");
  if (!item) return;
  const path = item.dataset.path;
  fm.selected = fm.selected === path ? null : path;
  fm.after = { path, focus: true };
  renderFolders();
}

/** 아래쪽 단추: 고른 폴더에 그 일을 한다. */
function onFolderAction(event) {
  if (!app) return;
  const act = event.target.closest("button")?.dataset.act;
  const path = fm.selected;
  if (!act || !path) return;
  if (act === "rename") renameFolderFlow(path);
  else if (act === "move") moveFolderFlow(path);
  else if (act === "child") addFolderFlow(path);
  else if (act === "up") reorderFolder(path, -1);
  else if (act === "down") reorderFolder(path, 1);
  else if (act === "delete") deleteFolderFlow(path);
}

/**
 * 폴더 from 이 to 로 바뀌었다 (이름을 바꿨거나 옮겼다).
 * 보고 있던 곳, 펼쳐 둔 곳, 관리 창에서 골라 둔 곳이 그 폴더나 그 아래였다면 새 자리로 따라간다.
 */
function followFolder(from, to) {
  const moved = (path) => to + path.slice(from.length);
  if (ui.scope.type === "folder" && isWithin(ui.scope.path, from)) {
    ui.scope = { type: "folder", path: moved(ui.scope.path) };
    // 옮겨 간 자리가 왼쪽 메뉴에서도 보이도록 윗단계를 펼쳐 둔다.
    for (let up = parentOf(ui.scope.path); up; up = parentOf(up)) ui.expanded.add(up);
  }
  for (const path of [...ui.expanded]) {
    if (!isWithin(path, from)) continue;
    ui.expanded.delete(path);
    ui.expanded.add(moved(path));
  }
  if (fm.selected && isWithin(fm.selected, from)) fm.selected = moved(fm.selected);
}

function folderFailed(text) {
  fm.notice = { text, kind: "problem" };
  renderFolders();
}

async function addFolderFlow(parent = "") {
  const path = await newFolderFlow({ parent });
  if (path === null || !app) return;
  fm.selected = path;
  fm.notice = { text: `'${folderLabel(path)}' 폴더를 만들었습니다.` };
  fm.after = { path, focus: false };
  renderFolders();
}

async function renameFolderFlow(path) {
  await ask({
    title: "폴더 이름 바꾸기",
    message: `'${folderLabel(path)}' 폴더의 이름을 바꿉니다.\n안에 있는 항목과 아래 폴더는 그대로 따라갑니다.`,
    input: { label: "새 이름", value: nameOf(path) },
    okText: "바꾸기",
    run: async (name) => {
      if (!app) return "";
      const planned = planRename(folderState(), { path, name });
      if (!planned.ok) {
        return folderProblem(planned.reason, { merge: true, nesting: "다른 폴더 안으로 넣으려면 '옮기기'를 눌러 주세요." });
      }
      if (planned.unchanged) return "";
      const written = await commitPlan(planned.plan, () => {
        followFolder(path, planned.path);
        fm.selected = planned.path;
        fm.notice = { text: `'${nameOf(path)}' 폴더의 이름을 '${nameOf(planned.path)}'(으)로 바꿨습니다.` };
        fm.after = { path: planned.path, focus: false };
      });
      return written === null ? SAVE_FAILED : "";
    },
  });
  // 물음 창이 닫혔으니, 미뤄 둔 알림을 보이고 그 폴더 줄이 보이게 한다.
  renderFolders();
}

async function moveFolderFlow(path) {
  await ask({
    title: "폴더 옮기기",
    message: `'${folderLabel(path)}' 폴더를 다른 폴더 아래로 옮기거나 맨 위로 꺼냅니다.\n안에 있는 항목과 아래 폴더도 함께 옮겨집니다.`,
    select: { label: "옮길 위치", options: folderChoices({ top: "맨 위", except: path }), value: parentOf(path) },
    okText: "옮기기",
    run: async (parent) => {
      if (!app) return "";
      const planned = planMove(folderState(), { path, parent });
      if (!planned.ok) return folderProblem(planned.reason, { merge: true });
      if (planned.unchanged) return "";
      const written = await commitPlan(planned.plan, () => {
        followFolder(path, planned.path);
        fm.selected = planned.path;
        fm.notice = {
          text: parent
            ? `'${nameOf(path)}' 폴더를 '${folderLabel(parent)}' 아래로 옮겼습니다.`
            : `'${nameOf(path)}' 폴더를 맨 위로 옮겼습니다.`,
        };
        fm.after = { path: planned.path, focus: false };
      });
      return written === null ? SAVE_FAILED : "";
    },
  });
  renderFolders();
}

async function reorderFolder(path, direction) {
  if (!app) return;
  const planned = planReorder(folderState(), { path, direction });
  if (!planned.ok) {
    folderFailed(folderProblem(planned.reason));
    return;
  }
  if (planned.unchanged) return;
  const written = await commitPlan(planned.plan, () => {
    // 잘 됐다는 알림은 따로 띄우지 않는다 (줄이 움직인 것이 보인다). 앞서 뜬 문제 알림만 지운다.
    if (fm.notice?.kind === "problem") fm.notice = null;
    fm.after = { path, focus: false };
  });
  if (written === null) folderFailed(SAVE_FAILED);
}

async function resetFolderOrder() {
  const ok = await ask({
    title: "가나다순으로 정렬",
    message: "직접 정한 폴더 순서를 모두 지우고 가나다순으로 되돌립니다.",
    okText: "되돌리기",
  });
  if (!ok || !app) return;
  const written = await commitPlan(planResetOrder(folderState()), () => {
    fm.notice = { text: "폴더를 가나다순으로 되돌렸습니다." };
    if (fm.selected) fm.after = { path: fm.selected, focus: false };
  });
  if (written === null) folderFailed(SAVE_FAILED);
}

let deleting = null; // 지우려는 폴더 { path, items(창을 열 때 안에 있던 항목 수) }

function showDeleteError(message) {
  els.folderDeleteError.hidden = !message;
  els.folderDeleteError.textContent = message;
}

function deleteMode() {
  return els.folderDeleteForm.elements.folderDeleteMode.value;
}

function deleteFolderFlow(path) {
  if (!app) return;
  const preview = planDelete(folderState(), { path, mode: "trash" });
  if (!preview.ok) {
    folderFailed(folderProblem(preview.reason));
    return;
  }
  deleting = { path, items: preview.items };
  const lines = [`'${folderLabel(path)}' 폴더를 삭제합니다.`];
  if (preview.folders) lines.push(`아래 폴더 ${count(preview.folders)}개도 함께 삭제됩니다.`);
  if (!preview.items) lines.push("안에 든 항목이 없어, 폴더만 사라집니다.");
  els.folderDeleteMessage.textContent = lines.join("\n");
  els.folderDeleteChoices.hidden = preview.items === 0;
  els.folderDeleteLegend.textContent = `안에 있는 항목 ${count(preview.items)}개는 어떻게 할까요?`;
  fillSelect(els.folderDeleteTarget, folderChoices({ top: "폴더 없음", except: path }), parentOf(path));
  for (const radio of els.folderDeleteForm.elements.folderDeleteMode) radio.checked = radio.value === "move";
  els.folderDeleteTarget.disabled = false;
  els.folderDeleteOk.disabled = false;
  showDeleteError("");
  els.folderDeleteDialog.showModal();
  // 되돌리기 번거로운 일이므로, 엔터를 잘못 눌러도 지워지지 않게 '취소'에 눌림 자리를 둔다.
  els.folderDeleteCancel.focus();
}

async function onFolderDeleteSubmit(event) {
  event.preventDefault();
  if (!app || !deleting) return;
  const { path } = deleting;
  const asked = deleting.items > 0;
  const mode = asked ? deleteMode() : "move";
  const target = asked && mode === "move" ? els.folderDeleteTarget.value : "";
  const planned = planDelete(folderState(), { path, mode, target });
  if (!planned.ok) {
    showDeleteError(folderProblem(planned.reason));
    return;
  }
  if (!asked && planned.items > 0) {
    // 창을 열어 둔 사이 이 폴더에 항목이 들어왔다. 묻지 않고 옮기지 않는다.
    deleting.items = planned.items;
    els.folderDeleteChoices.hidden = false;
    els.folderDeleteLegend.textContent = `안에 있는 항목 ${count(planned.items)}개는 어떻게 할까요?`;
    showDeleteError("그 사이 이 폴더에 항목이 들어왔습니다. 어떻게 할지 고른 뒤 다시 눌러 주세요.");
    return;
  }
  els.folderDeleteOk.disabled = true;
  const written = await commitPlan(planned.plan, (done) => {
    const n = done.items.length;
    let text = `'${folderLabel(path)}' 폴더를 삭제했습니다.`;
    if (n && mode === "trash") text += ` 항목 ${count(n)}개는 휴지통으로 보냈습니다.`;
    else if (n && target) text += ` 항목 ${count(n)}개는 '${folderLabel(target)}'(으)로 옮겼습니다.`;
    else if (n) text += ` 항목 ${count(n)}개는 폴더에서 꺼냈습니다.`;
    fm.notice = { text };
    fm.selected = null;
  });
  els.folderDeleteOk.disabled = false;
  if (written === null) {
    showDeleteError(SAVE_FAILED);
    return;
  }
  if (els.folderDeleteDialog.open) els.folderDeleteDialog.close();
  if (els.foldersDialog.open) {
    // 지운 폴더의 단추들은 사라졌다. 눌림 자리를 '새 폴더'에 두고, 미뤄 둔 알림을 보인다.
    els.foldersNew.focus();
    renderFolders();
  }
}

/** 폴더 관리 창이 닫혔는데 돌아갈 단추가 사라졌으면 (보던 폴더를 지운 경우 등) 눌림 자리를 보이는 단추에 둔다. */
function onFoldersClosed() {
  focusFallback(els.foldersDialog);
}

/** 방금 닫힌 창을 띄운 단추가 사라져 눌림 자리가 갈 곳을 잃었으면, 늘 보이는 단추에 둔다. */
function focusFallback(closedDialog) {
  if (!app || !focusLost(closedDialog)) return;
  const narrow = getComputedStyle(els.navToggle).display !== "none";
  (narrow ? els.navToggle : els.folderManageButton).focus();
}

// ---------------------------------------------------------------- 추가·고치기 창

const URL_MESSAGES = {
  empty: "주소를 넣어 주세요.",
  invalid: "주소 모양이 맞지 않습니다. 예: https://example.com/글",
  scheme: "http 또는 https 로 시작하는 웹 주소만 저장할 수 있습니다.",
  "too-long": "주소가 너무 깁니다. 2,048자까지 저장할 수 있습니다.",
};

function showUrlError(message, existing = null) {
  clear(els.editorUrlError);
  els.editorUrlError.hidden = !message;
  if (!message) return;
  els.editorUrlError.append(message);
  if (existing) {
    els.editorUrlError.append(
      " ",
      h("button", { class: "link-btn", type: "button", text: "그 항목 열기", onclick: () => openEditor({ item: existing }) }),
    );
  }
}

/** 편집 창에 지금 적혀 있는 내용 */
function readEditor() {
  return {
    url: els.editorUrl.value,
    title: els.editorItemTitle.value,
    folder: els.editorFolder.value,
    tags: els.editorTags.value,
    note: els.editorNote.value,
    isReading: els.editorReading.checked,
  };
}

/** 저장될 모양으로 다듬은 내용. 무엇이 바뀌었는지 견줄 때 쓴다. */
function tidyFields(fields) {
  const parsed = parseUserUrl(fields.url);
  return {
    url: parsed.ok ? parsed.url : String(fields.url),
    title: cleanTitle(fields.title),
    folder: cleanFolder(fields.folder),
    tags: cleanTags(fields.tags).join("\n"),
    note: cleanNote(fields.note),
    isReading: Boolean(fields.isReading),
  };
}

let editorFolderList = ""; // 편집 창의 폴더 고르는 칸에 지금 들어 있는 목록 (같으면 다시 채우지 않는다)

/**
 * 편집 창의 폴더 고르는 칸을 지금의 폴더 목록으로 채우고 value 를 고른다.
 * 목록이 그대로면 건드리지 않는다 (고르는 중에 목록이 닫히지 않도록).
 * value 가 목록에 없는 폴더여도 그 값은 남겨 둔다 (저장할 때 폴더가 슬쩍 바뀌지 않도록).
 */
function fillEditorFolders(value) {
  const options = folderChoices({ top: "폴더 없음", keep: value });
  const list = JSON.stringify(options);
  if (list !== editorFolderList) {
    fillSelect(els.editorFolder, options, value);
    editorFolderList = list;
  } else {
    els.editorFolder.value = value;
  }
}

/** 폴더 목록이 바뀌었을 때, 열려 있는 편집 창의 폴더 고르는 칸도 맞춘다 */
function syncEditorFolders() {
  if (els.editorDialog.open) fillEditorFolders(els.editorFolder.value);
}

function openEditor({ item = null, draft = null, notice = "" }) {
  if (!app) return;
  // shown: 보관소에 있던 내용 (저장할 때 이것과 달라진 칸만 반영한다). start: 창을 띄웠을 때 칸에 들어 있던 내용.
  editing = { id: item ? item.id : null, shown: null, start: null };
  const scope = ui.scope;
  const source = item || {
    url: draft?.url || "",
    title: draft?.title || "",
    folder: scope.type === "folder" ? scope.path : "",
    tags: scope.type === "tag" ? [scope.tag] : [],
    note: "",
    isReading: scope.type === "reading",
  };
  els.editorTitle.textContent = item ? "즐겨찾기 고치기" : "즐겨찾기 추가";
  els.editorNotice.hidden = !notice;
  els.editorNotice.textContent = notice;
  els.editorUrl.value = source.url;
  els.editorItemTitle.value = source.title;
  fillEditorFolders(source.folder);
  els.editorTags.value = source.tags.join(", ");
  els.editorNote.value = source.note;
  els.editorReading.checked = Boolean(source.isReading);
  // 저장 창(밖에서 들어온 저장 요청)에서는 저장하거나 그만두는 일만 한다.
  els.editorDelete.hidden = !item || Boolean(quick);
  els.editorCopy.hidden = !item || Boolean(quick);
  lockEditor(false);
  editing.shown = tidyFields(readEditor());
  editing.start = editing.shown;
  showUrlError("");
  if (!els.editorDialog.open) els.editorDialog.showModal();
  // 저장 창에서는 주소와 제목이 이미 채워져 있다. 바로 '저장'을 누를 수 있게 하고, 화면 자판이 내용을 가리지 않게 한다.
  if (quick) els.editorSave.focus();
  else if (!item && !source.url) els.editorUrl.focus();
  else if (!item) els.editorItemTitle.focus();
}

async function onEditorSubmit(event) {
  event.preventDefault();
  if (!app || !editing) return;
  const fields = readEditor();
  const parsed = parseUserUrl(fields.url);
  if (!parsed.ok) {
    showUrlError(URL_MESSAGES[parsed.reason] || URL_MESSAGES.invalid);
    els.editorUrl.focus();
    return;
  }
  // 저장 창(밖에서 들어온 저장 요청)에서는 '저장'을 누른 뒤로 끝날 때까지 칸과 단추를 잠근다.
  // 그동안 창이 닫혀도(Esc) 하던 일은 끝까지 하고, 결과를 알림으로 보여 준다.
  const saving = quick;
  const open = editing;
  /**
   * 저장하지 못하고 다시 손봐야 할 때. 저장 창이 그 사이 닫혔으면(Esc) 까닭을 적을 곳이 없으므로 알림으로 끝낸다:
   * 이미 저장되어 있는 주소면(left: 'kept') 그렇다고 알리고 떠나고, 저장하지 못한 것이면('failed') 창을 닫지 않고 알린다.
   */
  const stay = (message, existing = null, left = "failed") => {
    if (!saving) showUrlError(message, existing);
    else if (els.editorDialog.open && editing === open) quickStay(message, existing);
    else if (left === "kept") leaveQuick(left);
    else showQuick(left);
  };
  if (saving) {
    saving.phase = "saving";
    lockEditor(true);
    // 이 기기의 사본은 오래됐을 수 있다. 앱을 열 때 시작한 받아 오기가 끝나기를 잠깐 기다린다.
    // 새 주소면: 다른 기기에서 이미 저장했는지 알 수 있다 (겹쳐 저장하지 않는다).
    // 이미 저장한 항목이면: 다른 기기에서 고친 내용 위에 여기서 바꾼 칸만 얹고, 지운 것이면 되살린다.
    await Promise.race([saving.pulled, sleep(QUICK_PULL_WAIT)]);
    if (!app || quick !== saving) return;
  }

  const existing = findByUrl(parsed.url, open.id);
  if (existing) {
    stay("이미 저장한 주소입니다.", existing, "kept");
    return;
  }

  if (!open.id) {
    const result = createItem({ ...fields, source: "web" });
    if (!result.ok) {
      stay(URL_MESSAGES[result.reason] || URL_MESSAGES.invalid);
      return;
    }
    els.editorSave.disabled = true;
    const saved = await commit([result.item]);
    if (saving) {
      if (!app || quick !== saving) return;
      if (saved) finishQuick(result.item.id, "saved", fields);
      // 저장 창에서는 아래쪽 알림이 창에 가려 보이지 않는다. 창 안에 적는다.
      else stay(SAVE_FAILED);
      return;
    }
    els.editorSave.disabled = false;
    if (!saved) return;
    els.editorDialog.close();
    toast("저장했습니다.", { duration: 2500 });
    return;
  }

  // 이 창에서 실제로 바꾼 칸만 반영한다. 창을 열어 둔 사이 다른 기기에서 바꾼 나머지 칸은 그대로 둔다.
  const id = open.id;
  const tidy = tidyFields(fields);
  const patch = {};
  for (const key of Object.keys(tidy)) {
    if (tidy[key] !== open.shown[key]) patch[key] = fields[key];
  }
  els.editorSave.disabled = true;
  const changed = await commitPatches([
    {
      id,
      patch: (now) => {
        // 고치는 사이 다른 기기에서 지웠더라도, 지금 저장하면 되살린다.
        // 완전히 지운 것이면 남은 내용이 없다. 바꾼 칸만이 아니라 창에 적힌 내용 전부로 되살린다.
        if (isPurged(now)) return { ...fields, deletedAt: null };
        const next = now.deletedAt ? { ...patch, deletedAt: null } : patch;
        return Object.keys(next).length ? next : null;
      },
    },
  ]);
  if (saving) {
    if (!app || quick !== saving) return;
    if (changed !== null) finishQuick(id, changed.length ? "saved" : "kept", fields);
    else stay(SAVE_FAILED);
    return;
  }
  els.editorSave.disabled = false;
  if (changed === null) return;
  els.editorDialog.close();
  if (changed.length) toast("고쳤습니다.", { duration: 2500 });
}

/** 편집 창을 연 뒤에 사람이 무언가 바꿨는가 */
function editorTouched() {
  const now = tidyFields(readEditor());
  return Object.keys(now).some((key) => now[key] !== editing.start[key]);
}

/** 편집 창에 띄워 둔 항목이 보관소에서 그때와 같은 내용인가 (그 사이 다른 기기에서 고친 것을 받아 왔는지 볼 때) */
function sameAsShown(item) {
  const now = tidyFields({
    url: item.url,
    title: item.title,
    folder: item.folder,
    tags: item.tags.join(", "),
    note: item.note,
    isReading: item.isReading,
  });
  return Object.keys(now).every((key) => now[key] === editing.shown[key]);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- 동기화 상태 표시

const PHASE_TEXT = {
  idle: "동기화됨",
  syncing: "맞추는 중",
  offline: "오프라인",
  setup: "준비 필요",
  auth: "로그인 필요",
  error: "동기화 오류",
};

function renderStatus() {
  const status = ui.status;
  const pending = status.waiting + status.failed;
  let text = PHASE_TEXT[status.phase] || "";
  if (status.phase === "offline" && status.waiting) text = `오프라인 · 대기 ${count(status.waiting)}`;
  if (status.phase === "idle" && status.waiting) text = `올릴 것 ${count(status.waiting)}`;
  if (status.phase === "idle" && status.failed) text = `올리지 못함 ${count(status.failed)}`;
  els.syncButton.dataset.phase = status.phase === "idle" && status.failed ? "error" : status.phase;
  els.syncText.textContent = text;
  els.syncButton.setAttribute("aria-label", `동기화 상태: ${text}`);

  clear(els.banner);
  let banner = null;
  if (status.phase === "setup") {
    banner = {
      title: "데이터베이스 준비가 필요합니다",
      body: "준비 SQL 을 한 번 실행해야 다른 기기와 맞춰집니다. 그때까지는 이 기기에만 저장됩니다.",
      action: "다시 확인",
      run: () => app?.sync.request(),
    };
  } else if (status.phase === "auth") {
    banner = {
      title: "다시 로그인이 필요합니다",
      body: "로그인 정보가 오래되어 서버와 맞추지 못하고 있습니다. 이 기기의 변경은 그대로 남아 있습니다.",
      action: "다시 로그인",
      run: relogin,
    };
  } else if (status.phase === "error") {
    banner = {
      title: "서버와 맞추지 못했습니다",
      body: [status.message, status.code ? `(${status.code})` : ""].filter(Boolean).join(" "),
      action: "다시 시도",
      run: () => app?.sync.request(),
    };
  } else if (status.failed) {
    banner = {
      title: `서버에 올리지 못한 변경이 ${count(status.failed)}건 있습니다`,
      body: "해당 항목에 이유가 표시됩니다 (폴더는 폴더 관리 창에 표시됩니다). 내용을 고치면 다시 올라갑니다.",
      action: "다시 올리기",
      run: () => app?.sync.request({ includeFailed: true }),
    };
  } else if (foldersMissing()) {
    // 옛 준비 SQL 만 실행한 상태다. 즐겨찾기는 평소대로 맞춰지고, 폴더 목록만 기다린다.
    banner = {
      title: "폴더 목록을 다른 기기와 맞추려면 준비가 한 번 더 필요합니다",
      body: "Supabase 에서 준비 SQL 을 한 번 더 실행해 주세요. 그때까지 폴더 목록과 순서는 이 기기에만 저장됩니다. 즐겨찾기는 평소대로 맞춰집니다.",
      action: "다시 확인",
      run: () => app?.sync.request(),
    };
  }
  els.foldersSetup.hidden = !foldersMissing();
  els.banner.hidden = !banner;
  if (banner) {
    els.banner.append(
      icon("warning"),
      h("div", { class: "banner-text" }, h("strong", { text: banner.title }), banner.body),
      h("button", { class: "btn", type: "button", text: banner.action, onclick: banner.run }),
    );
  }
  renderSettingsSync();
}

function renderSettingsSync() {
  if (!els.settingsDialog.open) return;
  const status = ui.status;
  const last = status.lastSyncAt ? `마지막으로 맞춘 때: ${relativeTime(status.lastSyncAt)}` : "아직 서버와 맞추지 못했습니다";
  els.settingsSyncLine.textContent = `${PHASE_TEXT[status.phase] || ""} · ${last}`;
  const parts = [];
  if (status.waiting) parts.push(`올릴 것 ${count(status.waiting)}건`);
  if (status.failed) parts.push(`올리지 못한 것 ${count(status.failed)}건`);
  if (status.phase === "error" || status.phase === "setup") parts.push([status.message, status.code].filter(Boolean).join(" "));
  if (foldersMissing()) parts.push("폴더 목록은 이 기기에만 저장 중 (준비 SQL 을 한 번 더 실행해야 함)");
  els.settingsSyncDetail.textContent = parts.join(" · ");
  els.settingsSyncDetail.hidden = !parts.length;
  els.retryFailedButton.hidden = !status.failed;
}

async function relogin() {
  if (!app) return;
  // 이 기기의 목록과 아직 올리지 못한 변경은 남겨 둔 채 로그인 화면으로 간다.
  app.channel?.postMessage({ type: "signed-out" });
  await leaveApp();
  await writeLastUser(null);
  await dropLocalSession();
  showLogin("다시 로그인해 주세요. 이 기기의 변경은 그대로 남아 있습니다.");
}

async function diagnose() {
  if (!app) return;
  els.diagnosis.hidden = false;
  els.diagnosisText.textContent = "점검하는 중…";
  const lines = [`개골저장소 ${VERSION}`, `점검 시각: ${new Date().toLocaleString("ko-KR")}`];
  lines.push(`인터넷 연결: ${navigator.onLine === false ? "끊김" : "연결됨"}`);

  const { session, failed } = await loadSession();
  if (session) lines.push("로그인: 정상");
  else lines.push(failed ? "로그인: 확인하지 못함 (서버에 연결되지 않음)" : "로그인: 풀려 있음");

  // 서버의 표 두 개(즐겨찾기, 폴더 목록)에 닿는지 본다.
  const probe = async (label, remote, setupText) => {
    try {
      await remote.probe();
      lines.push(`${label}: 정상`);
    } catch (error) {
      const kinds = {
        network: "연결하지 못함",
        auth: "로그인이 필요함",
        setup: setupText,
        permission: "권한 없음 (준비 SQL 이 끝까지 실행되지 않았을 수 있음)",
      };
      const detail = error instanceof RemoteError ? [error.status || "", error.code].filter(Boolean).join(" ") : String(error?.message || "");
      lines.push(`${label}: ${kinds[error?.kind] || "문제 있음"}${detail ? ` (${detail})` : ""}`);
    }
  };
  const current = app;
  if (!current) return;
  await probe("서버의 표", current.remote, "표가 아직 없음 (준비 SQL 을 실행해야 함)");
  await probe("서버의 폴더 표", current.folderRemote, "표가 아직 없음 (준비 SQL 을 한 번 더 실행해야 함)");

  // 점검하는 사이 로그아웃했으면 그만둔다 (닫힌 보관소는 읽을 수 없다).
  if (app !== current) return;
  let pending;
  let folderPending;
  let last;
  try {
    [pending, folderPending, last] = await Promise.all([
      current.store.countPending(),
      current.store.folders.countPending(),
      current.store.getMeta("lastSyncAt"),
    ]);
  } catch {
    return;
  }
  if (app !== current) return;
  const all = [...current.items.values()];
  const live = all.filter((item) => !item.deletedAt).length;
  lines.push(`이 기기의 항목: ${count(live)}개 (지운 것 ${count(all.length - live)}개)`);
  lines.push(`올릴 것: ${count(pending.waiting)}건, 올리지 못한 것: ${count(pending.failed)}건`);
  lines.push(`이 기기의 폴더: ${count(ui.flat.length)}개`);
  lines.push(`폴더 목록에서 올릴 것: ${count(folderPending.waiting)}건, 올리지 못한 것: ${count(folderPending.failed)}건`);
  lines.push(`마지막으로 맞춘 때: ${last ? new Date(last).toLocaleString("ko-KR") : "없음"}`);
  if (ui.status.message) lines.push(`마지막 문제: ${ui.status.message} ${ui.status.code}`.trim());
  lines.push(`브라우저: ${navigator.userAgent}`);
  els.diagnosisText.textContent = lines.join("\n");
}

// ---------------------------------------------------------------- 설정 창

function openSettings() {
  if (!app) return;
  els.settingsAccount.textContent = app.user.email || "로그인됨";
  els.settingsVersion.textContent = `개골저장소 ${VERSION}`;
  els.diagnosis.hidden = true;
  els.installSection.hidden = !installPrompt;
  els.settingsDialog.showModal();
  renderSettingsSync();
  openWiki();
}

// ---------------------------------------------------------------- 지식창고 연결 (설정 창)

/**
 * 설정 창의 '지식창고 연결' 상태.
 * phase: 'loading'(확인하는 중) | 'none'(열쇠 없음) | 'has'(열쇠 있음) | 'problem'(확인하지 못함)
 * info: 열쇠 정보 { created_at, last_used_at }
 * fresh: 방금 만든 열쇠. 설정 창이 열려 있는 동안만 들고 있고, 닫으면 버린다 (서버에는 지문만 있어 다시 볼 수 없다).
 * replaced: 방금 만든 열쇠가 예전 열쇠를 바꾼 것인가 (GitHub 에서 '새로 넣기'가 아니라 '고치기'를 해야 한다)
 * busy: 서버에 요청하는 중
 * message: 'problem' 일 때 보일 글
 */
const blankWiki = () => ({ phase: "loading", info: null, fresh: "", replaced: false, busy: false, message: "" });
let wiki = blankWiki();
/** 요청의 차례. 늦게 온 답이 그 뒤의 상태를 덮지 않게 한다 (창을 닫았다 열었거나, 계정이 바뀐 경우). */
let wikiTurn = 0;

const WIKI_PROBLEM = {
  setup: "데이터베이스 준비를 한 번 더 해야 합니다. 새 SQL 을 실행한 뒤 '다시 확인'을 눌러 주세요.",
  network: "서버에 연결하지 못했습니다. 연결을 확인한 뒤 '다시 확인'을 눌러 주세요.",
  auth: "로그인 정보를 확인하지 못했습니다. 설정 창을 닫고 다시 로그인한 뒤 해 주세요.",
};
const wikiProblemText = (error) => WIKI_PROBLEM[error?.kind] || `확인하지 못했습니다. ${error?.message || ""}`.trim();

/**
 * 열쇠를 다루는 서버의 함수를 부른다.
 * - 다른 창에서 다른 계정으로 바꿔 둔 상태라면 부르지 않는다 (서버는 로그인 정보의 주인을 따르므로, 그 계정의 열쇠가 바뀐다).
 * - 로그인 정보가 오래됐다는 답이면 한 번 새로 받아 다시 부른다.
 */
async function wikiCall(owner, run) {
  const { session } = await loadSession();
  if (session && session.user?.id !== owner.user.id) throw new RemoteError("auth", "다른 계정으로 로그인되어 있습니다");
  try {
    return await run(owner.wikiRemote);
  } catch (error) {
    if (error?.kind !== "auth") throw error;
    const { data, error: failed } = await client.auth.refreshSession().catch((thrown) => ({ data: null, error: thrown }));
    if (failed || !data?.session || data.session.user?.id !== owner.user.id) throw error;
    return run(owner.wikiRemote);
  }
}

function renderWiki() {
  const { phase, busy } = wiki;
  els.wikiLine.textContent =
    phase === "loading" ? "확인하는 중…" : phase === "problem" ? wiki.message : wikiStatusText(phase === "has" ? wiki.info : null);
  els.wikiFresh.hidden = !wiki.fresh;
  els.wikiKeyText.textContent = wiki.fresh;
  els.wikiStepNew.hidden = wiki.replaced;
  els.wikiStepReplace.hidden = !wiki.replaced;
  const known = phase === "none" || phase === "has";
  els.wikiCreateButton.textContent = phase === "has" ? "새 열쇠로 바꾸기" : "열쇠 만들기";
  els.wikiCreateButton.disabled = !known || busy;
  els.wikiClearButton.hidden = phase !== "has";
  els.wikiClearButton.disabled = busy;
  els.wikiRetryButton.hidden = phase !== "problem";
  els.wikiRetryButton.disabled = busy;

  // 지식창고 저장소의 이름은 config.js 에 있다 ("주인/이름"). 모양이 다르면 링크를 걸지 않는다.
  const repo = /^[\w.-]+\/[\w.-]+$/.test(String(config.wikiRepo || "")) ? config.wikiRepo : "";
  const secrets = repo ? `https://github.com/${repo}/settings/secrets/actions` : "";
  setLink(els.wikiSecretLink, secrets && (wiki.replaced ? secrets : `${secrets}/new`));
  // 읽기 전용 열쇠를 만드는 화면을 미리 채워서 연다: 내용 읽기(contents=read)만, 만료 없음
  setLink(
    els.wikiTokenLink,
    repo &&
      `https://github.com/settings/personal-access-tokens/new?${new URLSearchParams({
        name: "gaegol-wiki-mac",
        description: "개골저장소 지식창고를 맥이 받아 가는 읽기 전용 열쇠",
        target_name: repo.split("/")[0],
        expires_in: "none",
        contents: "read",
      })}`,
  );
  els.wikiMacCommand.textContent = `bash -c "$(curl -fsSL ${new URL("./mac/wiki-receiver.sh", location.href).href})"`;
}

/** 링크의 주소를 정한다. 주소가 없으면 눌러도 아무 데도 가지 않는 글자로 둔다. */
function setLink(link, href) {
  if (href) link.href = href;
  else link.removeAttribute("href");
}

/** 서버에 열쇠 정보를 묻는다 */
async function loadWiki() {
  if (!app) return;
  const owner = app;
  const turn = ++wikiTurn;
  wiki = { ...wiki, phase: "loading", busy: true, message: "" };
  renderWiki();
  let next;
  try {
    const info = await wikiCall(owner, (remote) => remote.info());
    next = { phase: info ? "has" : "none", info };
  } catch (error) {
    next = { phase: "problem", info: null, message: wikiProblemText(error) };
  }
  if (owner !== app || turn !== wikiTurn) return;
  wiki = { ...wiki, ...next, busy: false };
  renderWiki();
}

function openWiki() {
  wiki = blankWiki();
  renderWiki();
  loadWiki();
}

/** 열쇠를 화면과 기억에서 지운다 (설정 창을 닫을 때, 로그아웃할 때) */
function forgetWiki() {
  wikiTurn += 1;
  wiki = blankWiki();
  els.wikiKeyText.textContent = "";
  els.wikiFresh.hidden = true;
}

/** 열쇠를 만들거나(없을 때) 새것으로 바꾼다(있을 때). 열쇠는 이 기기에서 만들고 서버에는 지문만 보낸다. */
async function onWikiCreate() {
  if (!app || wiki.busy || (wiki.phase !== "none" && wiki.phase !== "has")) return;
  const owner = app;
  const replacing = wiki.phase === "has";
  if (replacing) {
    const ok = await ask({
      title: "새 열쇠로 바꾸기",
      message: "지금 열쇠는 바로 쓸 수 없게 됩니다.\nGitHub 에 넣어 둔 열쇠(WIKI_KEY)도 새 열쇠로 바꿔야 지식창고가 다시 읽어 갑니다.",
      okText: "바꾸기",
      danger: true,
    });
    if (!ok || owner !== app || !els.settingsDialog.open) return;
  }
  const turn = ++wikiTurn;
  wiki = { ...wiki, busy: true };
  renderWiki();
  let next;
  try {
    const key = newWikiKey();
    const hash = await wikiKeyHash(key);
    const made = await wikiCall(owner, (remote) => remote.set(hash));
    next = { phase: "has", info: { created_at: made, last_used_at: null }, fresh: key, replaced: replacing, message: "" };
  } catch (error) {
    next = { phase: "problem", message: wikiProblemText(error), fresh: "" };
  }
  if (owner !== app || turn !== wikiTurn) return;
  wiki = { ...wiki, ...next, busy: false };
  renderWiki();
}

async function onWikiClear() {
  if (!app || wiki.busy || wiki.phase !== "has") return;
  const owner = app;
  const ok = await ask({
    title: "열쇠 지우기",
    message: "지우면 지식창고가 읽을거리를 가져가지 못합니다.\n다시 연결하려면 열쇠를 새로 만들어 GitHub 에 넣어야 합니다.",
    okText: "지우기",
    danger: true,
  });
  if (!ok || owner !== app || !els.settingsDialog.open) return;
  const turn = ++wikiTurn;
  wiki = { ...wiki, busy: true };
  renderWiki();
  let next;
  try {
    await wikiCall(owner, (remote) => remote.clear());
    next = { phase: "none", info: null, fresh: "", replaced: false, message: "" };
  } catch (error) {
    next = { phase: "problem", message: wikiProblemText(error), fresh: "" };
  }
  if (owner !== app || turn !== wikiTurn) return;
  wiki = { ...wiki, ...next, busy: false };
  renderWiki();
}

// ---------------------------------------------------------------- 저장 단추 달기 (안내)

/**
 * 브라우저에 저장 단추를 다는 방법을 보여 준다. 지금 쓰는 기기의 방법을 펼쳐 둔다.
 * 단추의 코드와 단축어에 넣을 주소는 이 앱이 열려 있는 주소로 만든다 (js/core/incoming.js).
 */
function openSaveGuide() {
  const appUrl = new URL("./", location.href).href;
  const code = saveButtonCode(appUrl);
  els.saveLink.href = code;
  els.saveLinkHint.hidden = true;
  els.saveCode.textContent = code;
  els.shortcutAddress.textContent = shortcutPrefix(appUrl);
  const device = guessDevice(navigator);
  const parts = { desktop: els.saveGuideDesktop, ios: els.saveGuideIos, android: els.saveGuideAndroid };
  for (const [name, part] of Object.entries(parts)) {
    part.open = name === device;
    part.classList.toggle("here", name === device);
  }
  els.saveGuideDialog.showModal();
}

/** 안내 창의 '복사' 단추: 알림은 창에 가려 보이지 않으므로, 단추의 글자로 결과를 알린다 */
async function onGuideCopy(button) {
  const label = button.dataset.label || button.textContent;
  button.dataset.label = label;
  const ok = await copyText(els[button.dataset.copy].textContent);
  button.textContent = ok ? "복사했습니다" : "복사하지 못했습니다";
  clearTimeout(button.copyTimer);
  button.copyTimer = setTimeout(() => {
    button.textContent = label;
  }, 2000);
}

/** 가져오기 창의 '넣을 폴더' 칸이 있는 폴더를 제안하도록 한다 */
function renderFolderOptions() {
  clear(els.folderOptions);
  for (const row of ui.flat) els.folderOptions.append(h("option", { value: row.path }));
}

// ---------------------------------------------------------------- 가져오기·내보내기

function readFileText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

async function onImportFile() {
  const file = els.importFile.files?.[0];
  els.importFile.value = "";
  if (!file || !app) return;
  if (file.size > MAX_IMPORT_BYTES) {
    toast("파일이 너무 큽니다. 30MB 이하의 파일만 가져올 수 있습니다.");
    return;
  }
  let text;
  try {
    text = await readFileText(file);
  } catch {
    toast("파일을 읽지 못했습니다.");
    return;
  }

  let entries = [];
  let folders = [];
  let tree = [];
  let toolbar = null;
  let kind = "html";
  const looksJson = /\.json$/i.test(file.name) || /^\s*\{/.test(text);
  if (looksJson) {
    const parsed = parseBackup(text);
    if (!parsed.ok) {
      toast("개골저장소 백업 파일이 아닙니다.");
      return;
    }
    kind = "backup";
    entries = parsed.entries.filter((entry) => !entry.deletedAt);
    folders = parsed.folders;
  } else {
    ({ entries, folders: tree, toolbar } = parseBookmarksHtml(text));
  }
  if (!entries.length && !tree.length && !countNewFolders(folders)) {
    toast("이 파일에서 즐겨찾기를 찾지 못했습니다.");
    return;
  }

  pendingImport = { kind, entries, folders, tree, toolbar, counts: null };
  els.importPrefix.value = "";
  els.importPrefixField.hidden = kind === "backup";
  els.importUnwrap.checked = false;
  els.importUnwrapField.hidden = !toolbar;
  if (toolbar) {
    const name = toolbar.join(" / ");
    els.importUnwrapLabel.textContent = `'${name}' 폴더를 풀어 그 안의 폴더를 맨 위에 두기`;
    els.importUnwrapHint.textContent = `켜면 '${name}' 폴더 없이, 그 안의 폴더와 링크가 바로 들어갑니다.`;
  }
  const plan = importPlan();
  pendingImport.counts = { fresh: plan.items.length, duplicates: plan.duplicates, repeated: plan.repeated, invalid: plan.invalid };
  renderImportSummary();
  showImportError("");
  els.importDialog.showModal();
}

/** 가져오기 창 안에 적는 알림 (아래쪽 알림은 이 창에 가려 보이지 않는다) */
function showImportError(message) {
  els.importError.hidden = !message;
  els.importError.textContent = message;
}

/** 가져오기 창에 적어 둔 대로(넣을 폴더, 즐겨찾기 모음 풀기) 가져오면 무엇이 들어가는지. only: 'folders' 면 폴더만 본다 */
function importPlan(only = "") {
  const { kind, entries, tree, toolbar } = pendingImport;
  const backup = kind === "backup";
  const options = {
    prefix: backup ? "" : cleanFolder(els.importPrefix.value),
    source: backup ? "backup" : "import",
    folders: tree,
    unwrap: els.importUnwrap.checked ? toolbar : null,
  };
  if (only === "folders") return planImport([], [], options);
  // 잠금과 상관없이 전체: 지금 화면에 보이지 않는 항목의 주소도 '이미 있는 주소'다
  return planImport(app.items.values(), entries, options);
}

/** 가져오기 창의 숫자들. '넣을 폴더'나 '즐겨찾기 모음 풀기'를 바꾸면 폴더의 수가 달라지므로 다시 적는다. */
function renderImportSummary() {
  if (!app || !pendingImport) return;
  const { kind, entries, folders, counts } = pendingImport;
  const row = (label, value, strong = false) => [
    h("dt", { class: strong ? "strong" : "", text: label }),
    h("dd", { text: `${count(value)}개` }),
  ];
  clear(els.importSummary);
  els.importSummary.append(
    ...row("파일에서 찾은 항목", entries.length),
    ...row("새로 넣을 항목", counts.fresh, true),
    ...row("보관함에 이미 있는 주소 (넣지 않음)", counts.duplicates),
  );
  if (counts.repeated) els.importSummary.append(...row("파일 안에서 겹치는 주소 (하나만 넣음)", counts.repeated));
  els.importSummary.append(...row("웹 주소가 아닌 것 (넣지 않음)", counts.invalid));

  let newFolders;
  if (kind === "backup") {
    newFolders = countNewFolders(folders);
    if (newFolders) els.importSummary.append(...row("되살릴 폴더", newFolders));
  } else {
    // 파일의 폴더는 빈 것까지 모두 만든다. 항목이 '넣을 폴더'에 바로 들어가면 그 폴더도 생긴다.
    const plan = importPlan("folders");
    const prefix = cleanFolder(els.importPrefix.value);
    newFolders = countMissingFolders(counts.fresh && prefix ? [...plan.folders, prefix] : plan.folders);
    els.importSummary.append(...row("새로 만들 폴더", newFolders));
    if (plan.shortened) els.importSummary.append(...row("이름이 너무 길어 줄일 폴더", plan.shortened));
  }
  els.importConfirm.disabled = counts.fresh === 0 && newFolders === 0;
}

/** 백업 파일의 폴더 목록 가운데 지금은 없는 폴더의 수 */
function countNewFolders(folders) {
  return folders.filter((folder) => !hasFolder(folder.path)).length;
}

/** 그 폴더들과 그 윗단계 폴더들 가운데, 지금 폴더 목록에 없어 새로 생길 폴더의 수 */
function countMissingFolders(paths) {
  // 잠금과 상관없이 전체: 지금 화면에 보이지 않는 폴더도 이미 있는 폴더다 (새로 만들지 않는다)
  const live = liveFolders(app.folders.values());
  const missing = new Set();
  for (const path of paths) for (const step of chainOf(path)) if (!live.has(step)) missing.add(step);
  return missing.size;
}

async function onImportConfirm(event) {
  event.preventDefault();
  if (!app || !pendingImport) return;
  const { kind, folders } = pendingImport;
  const plan = importPlan();
  // 항목을 넣으면 그 폴더는 저절로 폴더 목록에 들어간다. 백업 파일이면 빈 폴더와 폴더 순서도 되살리고,
  // 즐겨찾기 파일이면 파일에 있던 폴더를 빈 것까지 모두 만든다 (순서는 정하지 않는다. 가나다순으로 보인다).
  const listed = kind === "backup" ? folders : plan.folders.map((path) => ({ path, sortOrder: null }));
  // 잠금과 상관없이 전체: 지금 화면에 보이지 않는 폴더도 이미 있는 폴더다 (folderState 는 전부를 본다)
  const restore = planRestore(folderState(), listed).folders;
  let newFolders = kind === "backup" ? countNewFolders(folders) : 0;
  if (plan.items.length || restore.length) {
    showImportError("");
    els.importConfirm.disabled = true;
    const written = await commitPlan({ newItems: plan.items, folders: restore });
    els.importConfirm.disabled = false;
    // 기기에 적지 못했으면 하나도 들어가지 않았다 (한 묶음으로 적는다). 창을 그대로 두고 창 안에 알린다.
    if (written === null) showImportError(SAVE_FAILED);
    if (!written) return;
    // 즐겨찾기 파일: 항목이 들어가며 저절로 생긴 폴더까지, 실제로 새로 생긴 폴더를 센다.
    if (kind !== "backup") newFolders = written.folders.filter((folder) => !folder.deletedAt).length;
  }
  pendingImport = null;
  els.importDialog.close();
  if (els.settingsDialog.open) els.settingsDialog.close();
  const made = kind === "backup" ? "되살렸습니다" : "만들었습니다";
  if (!newFolders) toast(`${count(plan.items.length)}개를 가져왔습니다.`);
  else if (!plan.items.length) toast(`폴더 ${count(newFolders)}개를 ${made}.`);
  else toast(`${count(plan.items.length)}개를 가져오고, 폴더 ${count(newFolders)}개를 ${made}.`);
}

function download(filename, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = h("a", { href: url, download: filename });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function exportFile(kind) {
  if (!app) return;
  const live = filterItems(ui.all, { view: "all", sort: "newest" });
  // 빈 폴더만 있어도 내보낼 것이 있다 (폴더 목록과 순서가 파일에 들어간다).
  if (!live.length && !ui.flat.length) {
    toast("내보낼 항목이 없습니다.");
    return;
  }
  const day = new Date().toLocaleDateString("sv-SE");
  if (kind === "html") {
    // 폴더는 화면에 보이는 순서대로, 빈 폴더까지 적는다.
    const order = ui.flat.map((row) => row.path);
    download(`gaegol-storage-${day}.html`, buildBookmarksHtml(live, order), "text/html;charset=utf-8");
  } else {
    const backup = buildBackup(live, Date.now(), ui.folders);
    download(`gaegol-storage-${day}.json`, JSON.stringify(backup, null, 2), "application/json;charset=utf-8");
  }
  // 항목 없이 빈 폴더만 있을 때 "0개를 내보냈습니다"라고 하면 실패한 것처럼 읽힌다.
  toast(live.length ? `${count(live.length)}개를 파일로 내보냈습니다.` : `폴더 ${count(ui.flat.length)}개를 파일로 내보냈습니다.`);
}

// ---------------------------------------------------------------- 단추와 입력 연결

function bindEvents() {
  els.loginForm.addEventListener("submit", onLoginSubmit);

  els.navToggle.addEventListener("click", () => (els.sidebar.classList.contains("open") ? closeNav() : openNav()));
  els.scrim.addEventListener("click", closeNav);
  els.sidebar.addEventListener("click", onSidebarClick);
  document.querySelector(".brand").addEventListener("click", (event) => {
    event.preventDefault();
    ui.query = "";
    els.searchInput.value = "";
    setScope({ type: "all" });
  });

  let searchTimer = null;
  els.searchInput.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      ui.query = els.searchInput.value;
      ui.rendered = PAGE;
      refresh();
    }, 120);
  });

  els.sortSelect.addEventListener("change", () => {
    ui.sort = els.sortSelect.value;
    ui.rendered = PAGE;
    refresh();
  });
  els.selectButton.addEventListener("click", () => setSelecting(!ui.selecting));
  els.trashEmpty.addEventListener("click", emptyTrash);
  els.list.addEventListener("click", onListClick);

  // 폴더 관리 창
  els.folderManageButton.addEventListener("click", () => openFolders());
  els.folderManageHere.addEventListener("click", () => openFolders({ select: ui.scope.type === "folder" ? ui.scope.path : null }));
  els.foldersNew.addEventListener("click", () => addFolderFlow(""));
  els.foldersResetOrder.addEventListener("click", resetFolderOrder);
  els.foldersTree.addEventListener("click", onFoldersClick);
  els.foldersActions.addEventListener("click", onFolderAction);
  els.foldersDialog.addEventListener("close", onFoldersClosed);
  els.folderDeleteForm.addEventListener("submit", onFolderDeleteSubmit);
  els.folderDeleteCancel.addEventListener("click", () => els.folderDeleteDialog.close());
  els.folderDeleteDialog.addEventListener("close", () => {
    deleting = null;
    // 눌림 자리를 돌려주지 않는 브라우저에서도 하던 자리로 돌아가게 한다.
    if (!els.foldersDialog.open) return;
    if (focusLost(els.folderDeleteDialog)) (fm.selected ? folderAction("delete") : els.foldersNew).focus();
    // 이 창이 떠 있는 동안 미뤄 둔 것(알림, 보이게 할 줄)을 마저 한다.
    renderFolders();
  });
  for (const radio of els.folderDeleteForm.elements.folderDeleteMode) {
    radio.addEventListener("change", () => {
      els.folderDeleteTarget.disabled = deleteMode() !== "move";
    });
  }
  els.editorNewFolder.addEventListener("click", async () => {
    const path = await newFolderFlow();
    if (path !== null && els.editorDialog.open) fillEditorFolders(path);
  });
  window.addEventListener("scroll", fillViewport, { passive: true });
  window.addEventListener("resize", fillViewport, { passive: true });

  els.bulkAll.addEventListener("change", () => {
    if (els.bulkAll.checked) for (const item of ui.list) ui.selected.add(item.id);
    else ui.selected.clear();
    renderList();
    renderBulk();
  });
  els.bulkMove.addEventListener("click", bulkMove);
  els.bulkReadOn.addEventListener("click", () => bulkReading(true));
  els.bulkReadOff.addEventListener("click", () => bulkReading(false));
  els.bulkDelete.addEventListener("click", () => {
    const ids = [...ui.selected];
    setSelecting(false);
    trashItems(ids);
  });
  els.bulkRestore.addEventListener("click", () => {
    const ids = [...ui.selected];
    setSelecting(false);
    restoreItems(ids);
  });
  els.bulkPurge.addEventListener("click", bulkPurge);
  els.bulkDone.addEventListener("click", () => setSelecting(false));

  els.addButton.addEventListener("click", () => openEditor({}));
  els.fab.addEventListener("click", () => openEditor({}));
  els.editorForm.addEventListener("submit", onEditorSubmit);
  els.editorUrl.addEventListener("input", () => showUrlError(""));
  els.editorDelete.addEventListener("click", () => {
    if (!editing?.id) return;
    const id = editing.id;
    els.editorDialog.close();
    trashItems([id]);
  });
  els.editorCopy.addEventListener("click", async () => {
    toast((await copyText(els.editorUrl.value)) ? "주소를 복사했습니다." : "복사하지 못했습니다. 주소를 길게 눌러 복사해 주세요.", { duration: 2500 });
  });
  els.editorDialog.addEventListener("close", () => {
    editing = null;
    // 저장 창을 닫았다: 채우던 중이면 그만둔 것이고, 저장하던 중이면 끝날 때까지 알림으로 보여 준다.
    // 이미 저장해 둔 주소였다면 '저장하지 않았다'가 아니라 '이미 저장되어 있다'가 맞다.
    if (quick?.phase === "editing") leaveQuick(findByUrl(quick.url) ? "kept" : "cancel", { now: true });
    else if (quick?.phase === "saving" && quick.kind !== "saving") showQuick("saving");
  });
  els.quickOpen.addEventListener("click", endQuick);

  els.settingsButton.addEventListener("click", openSettings);
  els.syncButton.addEventListener("click", openSettings);
  els.saveGuideButton.addEventListener("click", openSaveGuide);
  els.saveLink.addEventListener("click", (event) => {
    // 이 단추는 즐겨찾기 막대로 끌어다 놓는 것이다. 이 화면에서 누르면 아무 일도 하지 않고 방법을 알려 준다.
    event.preventDefault();
    els.saveLinkHint.hidden = false;
  });
  for (const button of [...els.saveGuideDialog.querySelectorAll("[data-copy]"), ...els.wikiSection.querySelectorAll("[data-copy]")]) {
    button.addEventListener("click", () => onGuideCopy(button));
  }
  els.wikiCreateButton.addEventListener("click", onWikiCreate);
  els.wikiClearButton.addEventListener("click", onWikiClear);
  els.wikiRetryButton.addEventListener("click", loadWiki);
  // 설정 창을 닫으면 방금 만든 열쇠를 화면과 기억에서 지운다
  els.settingsDialog.addEventListener("close", forgetWiki);
  els.syncNowButton.addEventListener("click", () => app?.sync.request());
  els.retryFailedButton.addEventListener("click", () => app?.sync.request({ includeFailed: true }));
  els.fullSyncButton.addEventListener("click", async () => {
    const ok = await ask({
      title: "전체 다시 맞추기",
      message: "서버의 목록을 처음부터 다시 받습니다.\n서버에 없는 항목은 이 기기의 휴지통으로 옮겨지며, 휴지통에서 되살릴 수 있습니다.",
      okText: "다시 맞추기",
    });
    if (!ok || !app) return;
    const result = await app.sync.request({ full: true });
    if (result.outcome === "done") {
      const moved = result.stats.trashed;
      toast(moved ? `다시 맞췄습니다. ${count(moved)}개를 휴지통으로 옮겼습니다.` : "다시 맞췄습니다. 서버와 같습니다.");
    } else if (result.outcome === "busy") {
      toast("다른 창에서 맞추는 중입니다. 끝나는 대로 이어서 다시 맞춥니다.");
    } else if (result.outcome === "failed") {
      toast("다시 맞추지 못했습니다. 위쪽 안내를 확인해 주세요.");
    }
  });
  els.diagnoseButton.addEventListener("click", diagnose);
  els.diagnosisCopy.addEventListener("click", async () => {
    toast((await copyText(els.diagnosisText.textContent)) ? "점검 결과를 복사했습니다." : "복사하지 못했습니다.", { duration: 2500 });
  });
  els.importButton.addEventListener("click", () => els.importFile.click());
  els.importFile.addEventListener("change", onImportFile);
  els.importForm.addEventListener("submit", onImportConfirm);
  els.importPrefix.addEventListener("input", renderImportSummary);
  els.importUnwrap.addEventListener("change", renderImportSummary);
  els.importDialog.addEventListener("close", () => {
    pendingImport = null;
  });
  els.exportHtmlButton.addEventListener("click", () => exportFile("html"));
  els.exportJsonButton.addEventListener("click", () => exportFile("json"));
  els.logoutButton.addEventListener("click", logout);
  els.installButton.addEventListener("click", async () => {
    if (!installPrompt) return;
    const prompt = installPrompt;
    installPrompt = null;
    els.installSection.hidden = true;
    prompt.prompt();
  });

  for (const button of document.querySelectorAll("[data-close]")) {
    button.addEventListener("click", () => button.closest("dialog").close());
  }
  // 설정 창, 폴더 관리 창, 안내 창은 바깥을 눌러도 닫힌다. 내용을 적는 창은 실수로 닫히지 않게 그대로 둔다.
  for (const dialog of [els.settingsDialog, els.foldersDialog, els.saveGuideDialog]) {
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });
  }

  document.addEventListener("keydown", (event) => {
    if (!app || event.defaultPrevented) return;
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || "");
    if (event.key === "/" && !typing && !document.querySelector("dialog[open]")) {
      event.preventDefault();
      els.searchInput.focus();
    } else if (event.key === "Escape" && els.sidebar.classList.contains("open")) {
      closeNav();
    }
  });

  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    installPrompt = event;
    if (els.settingsDialog.open) els.installSection.hidden = false;
  });
}

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  const local = location.hostname === "localhost" || location.hostname === "127.0.0.1";
  if (location.protocol !== "https:" && !local) return;
  navigator.serviceWorker.register("./sw.js").catch(() => {
    // 등록에 실패해도 앱은 그대로 쓸 수 있다 (오프라인에서 열리지 않을 뿐이다)
  });
}

// ---------------------------------------------------------------- 시작

async function boot() {
  captureIncoming();
  initTheme();
  bindEvents();
  // 여기까지 왔으면 화면 파일과 코드가 서로 맞는다. 이 표시가 없으면 js/boot-guard.js 가 '새로 고침' 안내를 띄운다.
  document.documentElement.dataset.app = "started";
  bootMessage("여는 중…");
  registerServiceWorker();

  if (!config.supabaseUrl || !config.supabaseAnonKey || typeof window.supabase?.createClient !== "function") {
    bootMessage("앱 설정을 읽지 못했습니다. 화면을 새로 고쳐 주세요.", { retry: true });
    return;
  }
  client = window.supabase.createClient(config.supabaseUrl, config.supabaseAnonKey, {
    // 로그인 정보는 기기 안 작은 보관함(IndexedDB)에 둔다. 이유는 js/core/device-kv.js 에 있다.
    auth: { storage: deviceKv, storageKey: AUTH_STORAGE_KEY, persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
  });
  // 로그인 상태 알림 안에서 다른 로그인 기능을 바로 부르면 멈출 수 있어, 한 박자 늦춰 처리한다.
  client.auth.onAuthStateChange((event, session) => setTimeout(() => onAuthEvent(event, session), 0));

  // 전에 로그인한 기기라면 기기 안의 목록부터 바로 보여 준다 (오프라인에서도 열린다).
  const last = await readLastUser();
  if (last) await enterApp(last);

  const { session, failed } = await loadSession();
  if (session?.user) {
    await enterApp({ id: session.user.id, email: session.user.email || "" });
  } else if (!failed) {
    // 로그인 정보가 없다. 기기 안의 목록은 남겨 두고 로그인 화면으로 간다.
    await leaveApp();
    writeLastUser(null);
    showLogin();
  } else if (!app) {
    showLogin("서버에 연결하지 못했습니다. 인터넷 연결을 확인해 주세요.");
  }
}

boot().catch((error) => {
  console.error(error);
  // 시작하다가 멈췄다 (예: 새 판으로 바뀌는 중에 옛 화면 파일과 새 코드가 섞여 받아졌다).
  // '여는 중…'에 머물지 않게 알린다.
  if (els.bootView && !els.bootView.hidden) bootMessage(BOOT_FAILED, { retry: true });
});
