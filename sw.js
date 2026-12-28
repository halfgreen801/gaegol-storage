// 오프라인에서도 앱 화면이 열리게 하는 일꾼.
// 연결되어 있으면 항상 서버의 새 파일을 쓰고(받은 것은 보관), 연결이 안 되면 보관해 둔 파일을 쓴다.
// 그래서 새 판을 올린 뒤 따로 손대지 않아도 다음에 열 때 새 판이 적용된다.

const CACHE_PREFIX = "gaegol-storage-shell-";
const CACHE_NAME = CACHE_PREFIX + "v5";
const SHELL_FILES = [
  "./",
  "./index.html",
  "./styles.css",
  "./config.js",
  "./manifest.webmanifest",
  "./icon.svg",
  "./icon-192.png",
  "./icon-512.png",
  "./apple-touch-icon.png",
  "./vendor/supabase-js.min.js",
  "./js/theme-init.js",
  "./js/boot-guard.js",
  "./js/main.js",
  "./js/sync-controller.js",
  "./js/ui/dom.js",
  "./js/core/backup.js",
  "./js/core/bookmarks-html.js",
  "./js/core/device-kv.js",
  "./js/core/filter.js",
  "./js/core/folders.js",
  "./js/core/importer.js",
  "./js/core/incoming.js",
  "./js/core/locks.js",
  "./js/core/model.js",
  "./js/core/remote-supabase.js",
  "./js/core/store.js",
  "./js/core/sync.js",
  "./js/core/urls.js",
  "./js/core/wiki-key.js",
];
const NETWORK_WAIT = 4000;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_FILES.map((file) => new Request(file, { cache: "no-cache" }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

// 이 앱의 파일 주소들 (꼬리표 없는 온전한 주소). 여기에 없는 요청은 건드리지 않는다.
// 서버와 주고받는 내용이 보관되어 옛 답이 되돌아오는 일을 막기 위해서다.
const SHELL_URLS = new Set(SHELL_FILES.map((file) => new URL(file, self.registration.scope).href));

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  // 공유 메뉴가 붙여 보내는 "?url=…" 같은 꼬리표는 떼고 본다.
  const plain = url.origin + url.pathname;
  if (!SHELL_URLS.has(plain)) return;
  event.respondWith(networkFirst(event, plain));
});

async function networkFirst(event, plain) {
  // 보관함을 못 여는 브라우저(저장 공간 부족 등)에서도 앱은 열려야 한다.
  const cache = await caches.open(CACHE_NAME).catch(() => null);
  let response;
  try {
    response = await withTimeout(fetch(event.request, { cache: "no-cache" }), NETWORK_WAIT);
  } catch (error) {
    const hit = cache ? await cache.match(plain).catch(() => undefined) : undefined;
    if (hit) return hit;
    throw error;
  }
  // 보관에 실패해도 방금 받은 파일은 그대로 쓴다.
  if (response.ok && cache) event.waitUntil(cache.put(plain, response.clone()).catch(() => {}));
  return response;
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
