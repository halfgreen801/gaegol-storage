// 개골저장소 화면 전체를 움직이는 코드: 로그인, 목록, 편집, 설정, 가져오기·내보내기.

import { buildBackup, parseBackup } from "./core/backup.js";
import { buildBookmarksHtml, parseBookmarksHtml } from "./core/bookmarks-html.js";
import { buildFolderTree, countTags, countViews, filterItems, isInFolder, listFolders } from "./core/filter.js";
import { planImport } from "./core/importer.js";
import { createDeviceKv } from "./core/device-kv.js";
import { cleanFolder, cleanNote, cleanTags, cleanTitle, createItem, TRASH_DAYS } from "./core/model.js";
import { createRemote } from "./core/remote-supabase.js";
import { openStore } from "./core/store.js";
import { RemoteError } from "./core/sync.js";
import { displayHost, displayUrl, extractUrlFromText, parseUserUrl, urlKey } from "./core/urls.js";
import { createSyncController } from "./sync-controller.js";
import { $, clear, h, hueOf, icon, relativeDay, relativeTime } from "./ui/dom.js";

const VERSION = "0.1.1";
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
  "bootView", "bootText", "loginView", "loginForm", "loginEmail", "loginPassword", "loginError", "loginSubmit",
  "appView", "navToggle", "searchInput", "syncButton", "syncText", "addButton", "settingsButton", "sidebar",
  "navViews", "navFolders", "navTags", "navTrash", "scrim", "banner", "listTitle", "listCount",
  "folderRenameButton", "sortSelect", "selectButton", "scopeHint", "list", "listSentinel", "emptyState",
  "bulkBar", "bulkAll", "bulkCount", "bulkMove", "bulkReadOn", "bulkReadOff", "bulkRestore", "bulkDelete", "bulkDone",
  "fab", "editorDialog", "editorForm", "editorTitle", "editorNotice", "editorUrl", "editorCopy", "editorUrlError",
  "editorItemTitle", "editorFolder", "editorTags", "editorNote", "editorReading", "editorDelete", "editorSave",
  "folderOptions", "settingsDialog", "settingsSyncLine", "settingsSyncDetail", "syncNowButton", "retryFailedButton",
  "diagnoseButton", "fullSyncButton", "diagnosis", "diagnosisText", "diagnosisCopy", "importButton", "importFile",
  "exportHtmlButton", "exportJsonButton", "installSection", "installButton", "settingsAccount", "logoutButton",
  "settingsVersion", "importDialog", "importForm", "importSummary", "importPrefix", "importPrefixField", "importConfirm",
  "askDialog", "askForm", "askTitle", "askMessage", "askField", "askLabel", "askInput", "askCancel", "askOk", "toasts",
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
  status: { phase: "idle", lastSyncAt: null, waiting: 0, failed: 0, message: "", code: "" },
};

let editing = null; // { id, shown } 고치는 중인 항목과 창을 열 때 보여 준 내용. 새로 추가할 때는 id 가 null
let pendingImport = null;

// ---------------------------------------------------------------- 작은 도구

function show(view) {
  els.bootView.hidden = view !== "boot";
  els.loginView.hidden = view !== "login";
  els.appView.hidden = view !== "app";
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

/**
 * 확인 창. input 을 주면 글자를 받아 돌려주고(취소는 null), 없으면 true/false 를 돌려준다.
 */
function ask({ title, message = "", input = null, okText = "확인", danger = false }) {
  return new Promise((resolve) => {
    els.askTitle.textContent = title;
    els.askMessage.textContent = message;
    els.askField.hidden = !input;
    if (input) {
      els.askLabel.textContent = input.label;
      els.askInput.value = input.value || "";
      els.askInput.placeholder = input.placeholder || "";
    }
    els.askOk.textContent = okText;
    els.askOk.classList.toggle("danger", danger);
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      els.askForm.removeEventListener("submit", onSubmit);
      els.askCancel.removeEventListener("click", onCancel);
      els.askDialog.removeEventListener("close", onClose);
      if (els.askDialog.open) els.askDialog.close();
      resolve(value);
    };
    const onSubmit = (event) => {
      event.preventDefault();
      finish(input ? els.askInput.value : true);
    };
    const onCancel = () => finish(input ? null : false);
    const onClose = () => finish(input ? null : false);
    els.askForm.addEventListener("submit", onSubmit);
    els.askCancel.addEventListener("click", onCancel);
    els.askDialog.addEventListener("close", onClose);
    els.askDialog.showModal();
    if (input) {
      els.askInput.focus();
      els.askInput.select();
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
 * 공유 메뉴나 저장 단추가 "?url=…&title=…&text=…" 를 붙여 앱을 연다.
 * 주소창에서 바로 지우고, 로그인이 끝난 뒤 저장 창을 띄우기 위해 잠시 보관한다.
 */
function captureIncoming() {
  const params = new URLSearchParams(location.search);
  if (!params.has("url") && !params.has("text") && !params.has("title")) return;
  const title = (params.get("title") || "").trim();
  const text = (params.get("text") || "").trim();
  let url = (params.get("url") || "").trim();
  let rest = "";
  if (!parseUserUrl(url).ok) {
    const found = extractUrlFromText(text || title);
    url = found.url;
    rest = found.rest;
  }
  writeJson(sessionStorage, INCOMING_KEY, { url, title: title || rest });
  history.replaceState(null, "", location.pathname);
}

function consumeIncoming() {
  const incoming = readJson(sessionStorage, INCOMING_KEY);
  if (!incoming || !app) return;
  writeJson(sessionStorage, INCOMING_KEY, null);
  const parsed = parseUserUrl(incoming.url);
  if (!parsed.ok) {
    toast("공유받은 내용에서 웹 주소를 찾지 못했습니다.");
    return;
  }
  const existing = findByUrl(parsed.url);
  if (existing) {
    openEditor({ item: existing, notice: "이미 저장한 주소입니다. 내용을 고칠 수 있습니다." });
    if (!existing.title && incoming.title) els.editorItemTitle.value = incoming.title;
  } else {
    openEditor({ draft: { url: parsed.url, title: incoming.title || "" } });
  }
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
  const { waiting, failed } = await app.store.countPending();
  const pending = waiting + failed;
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
  els.bootText.textContent = "로그아웃하는 중…";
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
        els.bootText.textContent = "이 브라우저에서는 기기 안 보관소를 열 수 없습니다. 사생활 보호 창이 아닌 일반 창에서 열어 주세요.";
        return;
      }
      writeLastUser(user);
      const remote = createRemote(client, { userId: user.id, timeoutMs: config.requestTimeoutMs });
      const items = new Map();
      for (const item of await store.all()) items.set(item.id, item);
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
        },
        onChanged: (changed) => {
          if (!app) return;
          for (const item of changed) app.items.set(item.id, item);
          channel?.postMessage({ type: "changed" });
          refresh();
        },
      });
      app = { user, store, remote, items, channel, sync };
      if (channel) {
        channel.onmessage = async (event) => {
          if (!app || app.channel !== channel) return;
          if (event.data?.type === "signed-out") {
            // 다른 창에서 로그아웃했다 (또는 다시 로그인하려고 로그인 정보를 지웠다).
            onSessionGone(user.id);
            return;
          }
          const all = await app.store.all();
          if (!app || app.channel !== channel) return;
          app.items = new Map(all.map((item) => [item.id, item]));
          app.sync.recount();
          refresh();
        };
      }
      resetUi();
      show("app");
      refresh();
      renderStatus();
      sync.start();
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
  old.sync.stop();
  old.channel?.close();
  old.store.close();
  for (const dialog of [els.editorDialog, els.settingsDialog, els.importDialog]) if (dialog.open) dialog.close();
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
  ui.status = { phase: "idle", lastSyncAt: null, waiting: 0, failed: 0, message: "", code: "" };
  els.searchInput.value = "";
  els.sortSelect.value = "newest";
}

/** 기기 안 보관소에 적힌 변경을 화면과 다른 창에 알리고, 서버에 올리도록 알린다. */
function announce(changed) {
  for (const item of changed) app.items.set(item.id, item);
  app.channel?.postMessage({ type: "changed" });
  refresh();
  app.sync.poke();
}

/** 이 기기에서 새로 만든 항목을 적는다. 적었으면 true. */
async function commit(items) {
  const current = app;
  if (!current || !items.length) return false;
  let written;
  try {
    written = await current.store.putLocal(items);
  } catch (error) {
    toast("기기에 저장하지 못했습니다. 저장 공간을 확인해 주세요.");
    return false;
  }
  if (app !== current) return false;
  announce(written);
  return true;
}

/**
 * 있던 항목을 고친다. 화면이 들고 있는 사본이 아니라 기기 안 보관소에 지금 들어 있는 항목에
 * '고칠 칸'만 덧입힌다 (js/core/store.js 의 patchLocal). 화면을 보는 사이 다른 기기의 변경이
 * 들어와 있어도 그것을 옛 내용으로 덮어쓰지 않기 위해서다.
 * changes: [{ id, patch }]
 * 돌려주는 값: 실제로 바뀐 항목들. 적지 못했으면 null.
 */
async function commitPatches(changes) {
  const current = app;
  if (!current || !changes.length) return [];
  let changed;
  try {
    changed = await current.store.patchLocal(changes);
  } catch (error) {
    toast("기기에 저장하지 못했습니다. 저장 공간을 확인해 주세요.");
    return null;
  }
  if (app !== current) return null;
  if (changed.length) announce(changed);
  return changed;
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
  if (scope.type === "folder") return scope.path.split("/").join(" / ");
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
  ui.list = filterItems(ui.all, filterOptions());
  const visible = new Set(ui.list.map((item) => item.id));
  for (const id of ui.selected) if (!visible.has(id)) ui.selected.delete(id);
  renderSidebar();
  renderHead();
  renderList();
  renderBulk();
  renderFolderOptions();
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
            style: { "--depth": depth },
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
  const tree = buildFolderTree(ui.all);
  if (tree.length) renderFolderNodes(tree, 0, els.navFolders);
  else els.navFolders.append(h("p", { class: "nav-empty", text: "항목에 폴더를 적으면 여기에 나타납니다." }));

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
  els.folderRenameButton.hidden = scope.type !== "folder" || ui.selecting;
  els.sortSelect.closest(".select").hidden = scope.type === "trash";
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
    els.scopeHint.textContent = `지운 항목은 ${TRASH_DAYS}일 동안 여기에 보이고, 그 안에 되살릴 수 있습니다.`;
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
  const meta = [host, item.folder ? item.folder.split("/").join(" / ") : "", when].filter(Boolean).join(" · ");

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
  if (!app || ui.rendered >= ui.list.length) return;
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
  const changed = await commitPatches(ids.map((id) => ({ id, patch: (now) => (now.deletedAt ? { deletedAt: null } : null) })));
  if (changed?.length && !quiet) {
    toast(changed.length === 1 ? "되살렸습니다." : `${count(changed.length)}개를 되살렸습니다.`, { duration: 2500 });
  }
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
  for (const button of [els.bulkMove, els.bulkReadOn, els.bulkReadOff, els.bulkDelete, els.bulkRestore]) button.disabled = n === 0;
}

async function bulkMove() {
  // 고른 항목의 식별자만 기억한다. 창이 떠 있는 사이 내용이 바뀔 수 있으므로 내용은 적을 때 다시 읽는다.
  const ids = [...ui.selected];
  const value = await ask({
    title: "폴더 이동",
    message: `${count(ids.length)}개 항목을 옮깁니다. 비워 두면 폴더에서 꺼냅니다.`,
    input: { label: "옮길 폴더", value: ui.scope.type === "folder" ? ui.scope.path : "", placeholder: "예: 개발/웹" },
    okText: "옮기기",
  });
  if (value === null || !app) return;
  const folder = cleanFolder(value);
  setSelecting(false);
  const changed = await commitPatches(ids.map((id) => ({ id, patch: (now) => (now.folder === folder ? null : { folder }) })));
  if (changed?.length) {
    toast(folder ? `${count(changed.length)}개를 '${folder}'(으)로 옮겼습니다.` : `${count(changed.length)}개를 폴더에서 꺼냈습니다.`);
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

async function renameFolder() {
  if (ui.scope.type !== "folder") return;
  const from = ui.scope.path;
  const inside = ui.all.filter((item) => !item.deletedAt && isInFolder(item.folder, from));
  const value = await ask({
    title: "폴더 이름 바꾸기",
    message: `이 폴더와 그 아래에 있는 ${count(inside.length)}개 항목이 함께 옮겨집니다.\n비워 두면 항목을 폴더에서 꺼냅니다.`,
    input: { label: "새 이름 (빗금 / 으로 단계를 나눕니다)", value: from },
    okText: "바꾸기",
  });
  if (value === null || !app) return;
  const to = cleanFolder(value);
  if (to === from) return;
  // 창이 떠 있는 사이 목록이 바뀌었을 수 있으므로 지금 이 폴더에 있는 항목을 다시 고른다.
  const ids = [...app.items.values()].filter((item) => !item.deletedAt && isInFolder(item.folder, from)).map((item) => item.id);
  const changed = await commitPatches(
    ids.map((id) => ({
      id,
      patch: (now) => (isInFolder(now.folder, from) ? { folder: [to, now.folder.slice(from.length + 1)].filter(Boolean).join("/") } : null),
    })),
  );
  if (changed === null) return;
  ui.scope = to ? { type: "folder", path: to } : { type: "all" };
  ui.expanded.add(to);
  refresh();
  if (changed.length) toast(`${count(changed.length)}개 항목의 폴더를 바꿨습니다.`);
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

function openEditor({ item = null, draft = null, notice = "" }) {
  if (!app) return;
  editing = { id: item ? item.id : null, shown: null };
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
  els.editorFolder.value = source.folder;
  els.editorTags.value = source.tags.join(", ");
  els.editorNote.value = source.note;
  els.editorReading.checked = Boolean(source.isReading);
  els.editorDelete.hidden = !item;
  els.editorCopy.hidden = !item;
  els.editorSave.disabled = false;
  editing.shown = tidyFields(readEditor());
  showUrlError("");
  if (!els.editorDialog.open) els.editorDialog.showModal();
  if (!item && !source.url) els.editorUrl.focus();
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
  const existing = findByUrl(parsed.url, editing.id);
  if (existing) {
    showUrlError("이미 저장한 주소입니다.", existing);
    return;
  }

  if (!editing.id) {
    const result = createItem({ ...fields, source: "web" });
    if (!result.ok) {
      showUrlError(URL_MESSAGES[result.reason] || URL_MESSAGES.invalid);
      return;
    }
    els.editorSave.disabled = true;
    const saved = await commit([result.item]);
    els.editorSave.disabled = false;
    if (!saved) return;
    els.editorDialog.close();
    toast("저장했습니다.", { duration: 2500 });
    return;
  }

  // 이 창에서 실제로 바꾼 칸만 반영한다. 창을 열어 둔 사이 다른 기기에서 바꾼 나머지 칸은 그대로 둔다.
  const tidy = tidyFields(fields);
  const patch = {};
  for (const key of Object.keys(tidy)) {
    if (tidy[key] !== editing.shown[key]) patch[key] = fields[key];
  }
  els.editorSave.disabled = true;
  const changed = await commitPatches([
    {
      id: editing.id,
      patch: (now) => {
        // 고치는 사이 다른 기기에서 지웠더라도, 지금 저장하면 되살린다.
        const next = now.deletedAt ? { ...patch, deletedAt: null } : patch;
        return Object.keys(next).length ? next : null;
      },
    },
  ]);
  els.editorSave.disabled = false;
  if (changed === null) return;
  els.editorDialog.close();
  if (changed.length) toast("고쳤습니다.", { duration: 2500 });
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
      title: `서버에 올리지 못한 항목이 ${count(status.failed)}개 있습니다`,
      body: "해당 항목에 이유가 표시됩니다. 내용을 고치면 다시 올라갑니다.",
      action: "다시 올리기",
      run: () => app?.sync.request({ includeFailed: true }),
    };
  }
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

  if (!app) return;
  try {
    await app.remote.probe();
    lines.push("서버의 표: 정상");
  } catch (error) {
    const kinds = {
      network: "연결하지 못함",
      auth: "로그인이 필요함",
      setup: "표가 아직 없음 (준비 SQL 을 실행해야 함)",
      permission: "권한 없음 (준비 SQL 이 끝까지 실행되지 않았을 수 있음)",
    };
    const detail = error instanceof RemoteError ? [error.status || "", error.code].filter(Boolean).join(" ") : String(error?.message || "");
    lines.push(`서버의 표: ${kinds[error?.kind] || "문제 있음"}${detail ? ` (${detail})` : ""}`);
  }

  if (!app) return;
  const all = [...app.items.values()];
  const live = all.filter((item) => !item.deletedAt).length;
  const pending = await app.store.countPending();
  lines.push(`이 기기의 항목: ${count(live)}개 (지운 것 ${count(all.length - live)}개)`);
  lines.push(`올릴 것: ${count(pending.waiting)}건, 올리지 못한 것: ${count(pending.failed)}건`);
  const last = await app.store.getMeta("lastSyncAt");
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
}

function renderFolderOptions() {
  clear(els.folderOptions);
  for (const path of listFolders(ui.all)) els.folderOptions.append(h("option", { value: path }));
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
  } else {
    entries = parseBookmarksHtml(text).entries;
  }
  if (!entries.length) {
    toast("이 파일에서 즐겨찾기를 찾지 못했습니다.");
    return;
  }

  const plan = planImport(ui.all, entries, {});
  pendingImport = { kind, entries };
  clear(els.importSummary);
  const row = (label, value, strong = false) => [
    h("dt", { class: strong ? "strong" : "", text: label }),
    h("dd", { text: `${count(value)}개` }),
  ];
  els.importSummary.append(
    ...row("파일에서 찾은 항목", entries.length),
    ...row("새로 넣을 항목", plan.items.length, true),
    ...row("이미 있는 주소 (넣지 않음)", plan.duplicates),
    ...row("웹 주소가 아닌 것 (넣지 않음)", plan.invalid),
  );
  els.importPrefix.value = "";
  els.importPrefixField.hidden = kind === "backup";
  els.importConfirm.disabled = plan.items.length === 0;
  els.importDialog.showModal();
}

async function onImportConfirm(event) {
  event.preventDefault();
  if (!app || !pendingImport) return;
  const { kind, entries } = pendingImport;
  const plan = planImport(ui.all, entries, {
    prefix: kind === "backup" ? "" : cleanFolder(els.importPrefix.value),
    source: kind === "backup" ? "backup" : "import",
  });
  els.importConfirm.disabled = true;
  const saved = await commit(plan.items);
  els.importConfirm.disabled = false;
  if (!saved && plan.items.length) return;
  pendingImport = null;
  els.importDialog.close();
  if (els.settingsDialog.open) els.settingsDialog.close();
  toast(`${count(plan.items.length)}개를 가져왔습니다.`);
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
  if (!live.length) {
    toast("내보낼 항목이 없습니다.");
    return;
  }
  const day = new Date().toLocaleDateString("sv-SE");
  if (kind === "html") {
    download(`gaegol-storage-${day}.html`, buildBookmarksHtml(live), "text/html;charset=utf-8");
  } else {
    download(`gaegol-storage-${day}.json`, JSON.stringify(buildBackup(live), null, 2), "application/json;charset=utf-8");
  }
  toast(`${count(live.length)}개를 파일로 내보냈습니다.`);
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
  els.folderRenameButton.addEventListener("click", renameFolder);
  els.list.addEventListener("click", onListClick);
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
  });

  els.settingsButton.addEventListener("click", openSettings);
  els.syncButton.addEventListener("click", openSettings);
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
  // 설정 창은 바깥을 눌러도 닫힌다. 내용을 적는 창은 실수로 닫히지 않게 그대로 둔다.
  els.settingsDialog.addEventListener("click", (event) => {
    if (event.target === els.settingsDialog) els.settingsDialog.close();
  });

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
  registerServiceWorker();

  if (!config.supabaseUrl || !config.supabaseAnonKey || typeof window.supabase?.createClient !== "function") {
    els.bootText.textContent = "앱 설정을 읽지 못했습니다. 화면을 새로 고쳐 주세요.";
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

boot();
