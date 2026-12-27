import assert from "node:assert/strict";
import test from "node:test";

import { guessDevice, readIncoming, SAVE_WINDOW, saveButtonCode, shortcutPrefix } from "../../js/core/incoming.js";
import { parseUserUrl } from "../../js/core/urls.js";

const APP = "https://example.org/app/";
const enc = encodeURIComponent;

test("들어온 값 읽기: 저장 요청이 아니면 아무것도 돌려주지 않는다", () => {
  assert.equal(readIncoming(""), null);
  assert.equal(readIncoming("?"), null);
  assert.equal(readIncoming("?foo=1&bar=2"), null);
  assert.equal(readIncoming("?back=1"), null, "돌아가기 표시만으로는 저장 요청이 아니다");
});

test("들어온 값 읽기: 저장 단추가 보낸 주소와 제목", () => {
  const page = "https://news.example.com/글/1?a=1&b=2#본문";
  const got = readIncoming(`?url=${enc(page)}&title=${enc("오늘의 소식 & 내일의 날씨")}`);
  assert.deepEqual(got, { url: page, title: "오늘의 소식 & 내일의 날씨", back: false });
  assert.equal(readIncoming(`?url=${enc(page)}&title=x&back=1`).back, true, "같은 탭에서 열었다는 표시");
  assert.equal(readIncoming(`?url=${enc(page)}&back=0`).back, false);
  assert.equal(readIncoming(`?url=${enc(page)}`, "#앱의-표시").url, page, "% 표기로 온 주소에는 앱 주소의 # 뒤를 붙이지 않는다");
  assert.equal(readIncoming("?url=example.com/a").url, "example.com/a", "앞머리가 없어도 주소로 본다 (다듬는 일은 저장할 때 한다)");
  assert.equal(readIncoming("?title=a+b&url=" + enc(page)).title, "a b", "공유 목록은 빈칸을 + 로 보낸다");
  assert.equal(readIncoming(`?url=${enc(page)}&title=${enc("  여러   줄의\n 제목 ")}`).title, "여러 줄의 제목");
});

test("들어온 값 읽기: 안드로이드처럼 주소가 다른 칸에 들어 온 경우", () => {
  // 삼성 인터넷·Chrome: 제목은 title, 주소는 text
  assert.deepEqual(readIncoming(`?title=${enc("공유한 글")}&text=${enc("https://example.com/a?x=1")}&url=`), {
    url: "https://example.com/a?x=1",
    title: "공유한 글",
    back: false,
  });
  // 글 속에 주소가 섞여 있고 제목이 없다
  assert.deepEqual(readIncoming(`?text=${enc("이 글 보세요 https://example.com/in-text 추천!")}`), {
    url: "https://example.com/in-text",
    title: "이 글 보세요 추천!",
    back: false,
  });
  // 글 속에 주소가 섞여 있고 제목도 따로 왔으면, 제목 칸의 것이 제목이다 (글의 나머지가 아니라)
  assert.deepEqual(readIncoming(`?title=${enc("진짜 제목")}&text=${enc("이 글 보세요 https://example.com/both")}`), {
    url: "https://example.com/both",
    title: "진짜 제목",
    back: false,
  });
  // 주소가 제목 칸에 들어 있다
  assert.deepEqual(readIncoming(`?title=${enc("볼 만한 글 https://example.com/t")}`), {
    url: "https://example.com/t",
    title: "볼 만한 글",
    back: false,
  });
  // 글 칸에는 설명만 있고 주소는 제목 칸에 있다 (예전에는 이 주소를 놓쳤다)
  assert.deepEqual(readIncoming(`?text=${enc("추천합니다")}&title=${enc("https://example.com/only-title")}`), {
    url: "https://example.com/only-title",
    title: "추천합니다",
    back: false,
  });
  // url 칸에 글이 섞여 온 경우
  assert.equal(readIncoming(`?url=${enc("보세요 https://example.com/u.")}`).url, "https://example.com/u");
  // 글 칸과 제목 칸에 모두 주소가 있으면 글 칸의 것을 쓰고, 제목 자리의 주소는 제목으로 쓰지 않는다
  assert.deepEqual(readIncoming(`?text=${enc("https://example.com/1")}&title=${enc("https://example.com/2")}`), {
    url: "https://example.com/1",
    title: "",
    back: false,
  });
});

test("들어온 값 읽기: 제목 자리에 주소가 그대로 오면 제목으로 쓰지 않는다 (맥의 공유 메뉴)", () => {
  const page = "https://example.com/post/7";
  assert.equal(readIncoming(`?url=${enc(page)}&title=${enc(page)}`).title, "");
  assert.equal(readIncoming(`?url=${enc(page)}&title=${enc("HTTP://Example.com/다른-주소")}`).title, "");
  assert.equal(readIncoming(`?url=${enc(page)}&title=${enc("https 이야기")}`).title, "https 이야기", "주소가 아닌 제목은 그대로 둔다");
  assert.equal(readIncoming(`?url=${enc(page)}&title=${enc("example.com 사용법")}`).title, "example.com 사용법");
});

test("들어온 값 읽기: 단축어가 주소를 바꾸지 않고 그대로 붙여 온 경우, 뒤의 &, # 도 주소의 일부다", () => {
  assert.deepEqual(readIncoming("?url=https://example.com/a?b=1&c=2", "#frag"), {
    url: "https://example.com/a?b=1&c=2#frag",
    title: "",
    back: false,
  });
  // 저장할 주소에 title, text, back 이라는 이름의 값이 들어 있어도 떼어 내지 않는다
  const wiki = "https://ko.wikipedia.org/w/index.php?action=history&title=%EB%8C%80%ED%95%9C%EB%AF%BC%EA%B5%AD&text=x&back=1";
  assert.deepEqual(readIncoming("?url=" + wiki), { url: wiki, title: "", back: false });
  assert.equal(readIncoming("?url=HTTP://example.com/x").url, "HTTP://example.com/x");
  // 앞에 다른 값이 붙어 온 경우
  assert.deepEqual(readIncoming("?back=1&title=" + enc("제목") + "&url=https://example.com/a?b=1&c=2"), {
    url: "https://example.com/a?b=1&c=2",
    title: "제목",
    back: true,
  });
  // 그대로 붙여 온 주소는 저장할 수 있는 주소다
  assert.deepEqual(parseUserUrl(readIncoming("?url=https://example.com/a?b=1&c=2", "#frag").url), {
    ok: true,
    url: "https://example.com/a?b=1&c=2#frag",
  });
});

test("들어온 값 읽기: 주소가 어디에도 없으면 주소는 비고, 글은 제목으로 남는다", () => {
  assert.deepEqual(readIncoming(`?text=${enc("주소 없는 글")}`), { url: "", title: "주소 없는 글", back: false });
  assert.deepEqual(readIncoming(`?title=${enc("제목만")}&text=${enc("글")}`), { url: "", title: "제목만", back: false });
  assert.deepEqual(readIncoming("?url="), { url: "", title: "", back: false });
  assert.equal(readIncoming("?url=" + enc("javascript:alert(1)")).url, "", "웹 주소가 아닌 것은 주소로 치지 않는다");
});

// ---- 저장 단추의 코드

/** 저장 단추를 어떤 페이지에서 누른 것처럼 코드를 돌려 본다 */
function press(code, { href, title, userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/140.0", maxTouchPoints = 0, open }) {
  assert.ok(code.startsWith("javascript:"));
  const calls = [];
  const location = { href };
  const window = {
    open: (...args) => {
      calls.push(args);
      return open ? open(...args) : {};
    },
  };
  const result = new Function("document", "location", "navigator", "window", "return " + code.slice("javascript:".length))(
    { title },
    location,
    { userAgent, maxTouchPoints },
    window,
  );
  return { calls, location, result };
}

test("저장 단추: 누른 페이지의 주소와 제목을 붙여 앱을 작은 창으로 연다", () => {
  const code = saveButtonCode(APP);
  const page = { href: "https://news.example.com/글/1?a=1&b=2#본문", title: "오늘의 '소식' & \"날씨\" 100%" };
  const { calls, location, result } = press(code, page);
  assert.equal(result, undefined, "돌려주는 값이 없어야 보던 페이지가 바뀌지 않는다");
  assert.equal(calls.length, 1);
  const [opened, target, features] = calls[0];
  assert.ok(opened.startsWith(APP + "?url="));
  assert.equal(target, "_blank");
  assert.equal(features, `width=${SAVE_WINDOW.width},height=${SAVE_WINDOW.height}`);
  assert.equal(location.href, page.href, "보던 페이지는 그대로다");
  // 앱이 그 주소를 받아 읽으면 원래 주소와 제목이 그대로 나온다
  const got = readIncoming(new URL(opened).search, new URL(opened).hash);
  assert.deepEqual(got, { url: page.href, title: page.title, back: false });
});

test("저장 단추: 아이패드·아이폰·안드로이드에서는 창 크기를 주지 않는다", () => {
  const code = saveButtonCode(APP);
  const page = { href: "https://example.com/a", title: "글" };
  const devices = [
    { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/26.0 Safari/605.1.15", maxTouchPoints: 5 },
    { userAgent: "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1", maxTouchPoints: 5 },
    { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1", maxTouchPoints: 5 },
    { userAgent: "Mozilla/5.0 (Linux; Android 15; SM-S928N) AppleWebKit/537.36 SamsungBrowser/28.0 Chrome/130.0 Mobile Safari/537.36", maxTouchPoints: 5 },
  ];
  for (const device of devices) {
    const { calls } = press(code, { ...page, ...device });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].length, 2, device.userAgent);
    assert.equal(calls[0][1], "_blank");
  }
  // 맥(손가락 입력 없음)과 화면을 누를 수 있는 윈도우 노트북은 작은 창으로 연다
  const mac = press(code, { ...page, userAgent: devices[0].userAgent, maxTouchPoints: 0 });
  assert.equal(mac.calls[0].length, 3);
  const touchLaptop = press(code, { ...page, maxTouchPoints: 10 });
  assert.equal(touchLaptop.calls[0].length, 3);
});

test("저장 단추: 창을 열지 못하면 같은 탭에서 열고, 저장한 뒤 돌아오도록 표시한다", () => {
  const code = saveButtonCode(APP);
  const page = { href: "https://example.com/a?b=1", title: "글" };
  for (const open of [
    () => null,
    () => undefined,
    () => {
      throw new Error("막힘");
    },
  ]) {
    const { location } = press(code, { ...page, open });
    assert.ok(location.href.startsWith(APP + "?url="), "앱으로 옮겨 갔다");
    assert.deepEqual(readIncoming(new URL(location.href).search), { url: page.href, title: "글", back: true });
  }
});

test("저장 단추: 제목에 깨진 글자(짝을 잃은 반쪽 글자)가 있어도 창이 열린다", () => {
  const code = saveButtonCode(APP);
  const href = "https://example.com/a";
  const broken = "잘린 제목 \ud83d"; // 이모지의 앞쪽 반만 남았다. 그대로 % 표기로 바꾸면 오류가 난다.
  assert.throws(() => encodeURIComponent(broken), URIError);
  // 요즘 브라우저: 깨진 글자만 바꿔 넣고 나머지 제목은 살린다.
  const modern = press(code, { href, title: broken });
  assert.equal(modern.calls.length, 1);
  assert.deepEqual(readIncoming(new URL(modern.calls[0][0]).search), { url: href, title: "잘린 제목 \ufffd", back: false });
  // 고쳐 쓰는 기능이 없는 옛 브라우저: 제목 없이 연다.
  const old = press(code, { href, title: { toString: () => broken, valueOf: () => broken } });
  assert.equal(old.calls.length, 1);
  assert.deepEqual(readIncoming(new URL(old.calls[0][0]).search), { url: href, title: "", back: false });
  // 창이 막혔을 때의 길도 같다.
  const blocked = press(code, { href, title: { toString: () => broken }, open: () => null });
  assert.deepEqual(readIncoming(new URL(blocked.location.href).search), { url: href, title: "", back: true });
});

test("저장 단추: 즐겨찾기에 저장될 때 깨질 수 있는 글자(빈칸, %, #, 줄바꿈)를 쓰지 않는다", () => {
  for (const app of [APP, "https://halfgreen801.github.io/gaegol-storage/", "http://127.0.0.1:4173/"]) {
    const code = saveButtonCode(app);
    assert.doesNotMatch(code, /[\s%#]/);
    assert.equal(decodeURIComponent(code), code, "브라우저가 % 표기를 풀어도 같은 코드다");
    // 브라우저가 % 표기로 바꿔 적었다가 풀어서 돌려도 같은 코드다
    assert.equal(decodeURIComponent(encodeURI(code)), code);
    assert.ok(code.length < 600, "주소 칸에 넣을 수 있는 길이다");
    assert.ok(code.includes(JSON.stringify(app + "?url=")));
  }
});

test("저장 단추: 앱 주소에 따옴표나 역슬래시가 있어도 코드가 깨지지 않는다", () => {
  const odd = "https://example.org/it's\"odd\\app/";
  const { calls } = press(saveButtonCode(odd), { href: "https://example.com/a", title: "글" });
  assert.ok(calls[0][0].startsWith(odd + "?url="));
});

test("저장 단추: 브라우저가 즐겨찾기에 적어 둘 때 글자를 바꿔 적어도, 되돌리면 같은 코드다", () => {
  // 브라우저는 "javascript:…" 도 주소로 다뤄, 물음표 뒤의 따옴표나 > 를 %22, %3E 처럼 바꿔 적어 둔다.
  // 누를 때는 그것을 되돌려(% 표기 풀기) 실행한다. 되돌린 것이 처음 코드와 같아야 단추가 동작한다.
  for (const appUrl of [APP, "http://localhost:8080/"]) {
    const code = saveButtonCode(appUrl);
    const stored = new URL(code).href;
    assert.notEqual(stored, code, "주소로 다루면 실제로 글자가 바뀐다 (이 시험이 보는 것)");
    assert.equal(decodeURIComponent(stored), code);
    // Chromium 은 작은따옴표도 바꿔 적는다.
    assert.equal(decodeURIComponent(stored.replaceAll("'", "%27")), code);
  }
});

test("단축어에 넣을 주소: 앱 주소 뒤에 바로 저장할 주소를 붙이면 된다", () => {
  assert.equal(shortcutPrefix(APP), APP + "?url=");
  const shared = "https://example.com/a?b=1&c=2";
  const opened = new URL(shortcutPrefix(APP) + shared);
  assert.equal(readIncoming(opened.search, opened.hash).url, shared);
});

test("기기 짐작: 안내 화면에서 먼저 보여 줄 방법을 고른다", () => {
  assert.equal(guessDevice({ userAgent: "Mozilla/5.0 (Linux; Android 15; SM-S928N) SamsungBrowser/28.0 Mobile Safari/537.36", maxTouchPoints: 5 }), "android");
  assert.equal(guessDevice({ userAgent: "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) Safari/604.1", maxTouchPoints: 5 }), "ios");
  assert.equal(guessDevice({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1", maxTouchPoints: 5 }), "ios");
  assert.equal(guessDevice({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/26.0 Safari/605.1.15", maxTouchPoints: 5 }), "ios", "아이패드의 Safari 는 맥이라고 소개한다");
  assert.equal(guessDevice({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/26.0 Safari/605.1.15", maxTouchPoints: 0 }), "desktop");
  assert.equal(guessDevice({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0 Safari/537.36 Edg/140.0", maxTouchPoints: 10 }), "desktop");
  assert.equal(guessDevice({}), "desktop");
  assert.equal(guessDevice(), "desktop");
});
