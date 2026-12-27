// 밖에서 들어온 저장 요청.
// 즐겨찾기 막대의 저장 단추, 갤럭시의 공유 목록, 아이패드·맥의 단축어가 앱 주소 뒤에 값을 붙여 앱을 연다.
// 여기서는 그 값을 읽는 규칙과, 저장 단추에 들어갈 코드를 만든다 (화면은 건드리지 않는다).

import { extractUrlFromText, parseUserUrl } from "./urls.js";

/** 저장 단추가 여는 작은 창의 크기 */
export const SAVE_WINDOW = { width: 540, height: 720 };

const clean = (value) => String(value ?? "").trim();

/**
 * 제목으로 쓸 수 있는 글인가를 보고 다듬는다.
 * 제목 자리에 주소가 그대로 오는 일이 있다 (맥의 공유 메뉴). 그런 것은 제목이 아니다.
 */
function tidyTitle(title) {
  const text = clean(title).replace(/\s+/g, " ");
  return /^https?:\/\/\S+$/i.test(text) ? "" : text;
}

/**
 * 앱 주소 뒤에 붙어 온 값(location.search 와 location.hash)에서 저장할 주소와 제목을 찾는다.
 *
 * 두 가지 모양으로 온다.
 *  - 저장 단추, 공유 목록: "?url=…&title=…&text=…". 값은 % 표기로 바뀌어 온다.
 *    안드로이드는 주소를 url 이 아니라 text 나 title 에 넣어 보내는 일이 많다.
 *  - 단축어: 안내대로 'URL 인코딩'을 거쳤으면 위와 같은 모양으로 온다.
 *    그 동작을 빼고 만들었으면 "?url=https://…" 처럼 주소를 바꾸지 않고 그대로 붙여 온다.
 *    이때는 그 뒤에 오는 &, # 도 모두 저장할 주소의 일부다.
 *
 * 결과: 저장 요청이 아니면 null, 맞으면 { url, title, back }
 *   url: 찾은 주소 (찾지 못했으면 ''). 저장할 모양으로 다듬는 일은 parseUserUrl 이 한다.
 *   title: 제목 (없으면 '')
 *   back: 저장한 뒤 '뒤로 가기'로 보던 페이지에 돌아갈지 (단추가 새 창을 열지 못해 같은 탭에서 열었을 때)
 */
export function readIncoming(search, hash = "") {
  let query = String(search ?? "").replace(/^\?/, "");
  let direct = "";
  // 단축어가 그대로 붙여 보낸 주소: "url=" 바로 뒤가 % 표기 없이 http(s):// 로 시작한다.
  const raw = /(^|&)url=(https?:\/\/.*)$/i.exec(query);
  if (raw) {
    direct = raw[2] + String(hash ?? "");
    query = query.slice(0, raw.index);
  }
  const params = new URLSearchParams(query);
  if (!direct && !params.has("url") && !params.has("text") && !params.has("title")) return null;

  const given = clean(params.get("url"));
  const text = clean(params.get("text"));
  const title = clean(params.get("title"));
  const back = params.get("back") === "1";

  if (direct) return { url: direct, title: tidyTitle(title), back };
  if (parseUserUrl(given).ok) return { url: given, title: tidyTitle(title), back };

  // 주소가 제자리에 없다. 글 속에서 찾는다: url 칸, text 칸, title 칸의 순서로.
  for (const [source, value] of [
    ["url", given],
    ["text", text],
    ["title", title],
  ]) {
    const found = extractUrlFromText(value);
    if (!found.url) continue;
    // 제목 칸에서 주소를 찾았으면 주소를 뺀 나머지가 제목이다 (없으면 함께 온 글).
    // 다른 칸에서 찾았으면 제목 칸이 먼저고, 없으면 주소를 뺀 나머지 글이다.
    const named = source === "title" ? tidyTitle(found.rest) || tidyTitle(text) : tidyTitle(title) || tidyTitle(found.rest);
    return { url: found.url, title: named, back };
  }
  return { url: "", title: tidyTitle(title) || tidyTitle(text), back };
}

/**
 * 즐겨찾기 막대에 다는 저장 단추의 코드("javascript:…").
 * 누른 페이지의 주소와 제목을 붙여 앱을 작은 창으로 연다.
 *  - 아이패드·아이폰·안드로이드에서는 창 크기를 주지 않는다 (어차피 새 탭으로 열리고, 크기를 주면 열리지 않는다는 보고가 있다).
 *  - 창을 열지 못하면(팝업 차단) 같은 탭에서 열고, 저장한 뒤 돌아오도록 back=1 을 붙인다.
 *  - 제목에 깨진 글자(짝을 잃은 반쪽 글자. 사이트가 이모지 가운데를 잘라 만든다)가 있으면 % 표기로 바꾸다 오류가 난다.
 *    그래도 단추는 동작해야 하므로, 고쳐 쓸 수 있으면 고쳐 쓰고(toWellFormed) 안 되면 제목 없이 연다.
 *
 * 코드에는 빈칸, %, # 를 쓰지 않는다. 즐겨찾기에 저장될 때 브라우저가 이런 글자를 바꿔 적어 코드가 깨질 수 있다.
 * appUrl: 앱의 주소 (예: https://example.com/app/). 물음표나 # 가 없어야 한다.
 */
export function saveButtonCode(appUrl) {
  const base = JSON.stringify(String(appUrl) + "?url=");
  const size = `'width=${SAVE_WINDOW.width},height=${SAVE_WINDOW.height}'`;
  return (
    "javascript:(function(d,e,n,a,w,t){" +
    `a=${base}+e(location.href)+'&title=';` +
    "try{t=d.title;a+=e(t.toWellFormed?t.toWellFormed():t)}catch(x){}" +
    "try{" +
    "w=/Android|iPhone|iPad|iPod/.test(n.userAgent)||(/Macintosh/.test(n.userAgent)&&n.maxTouchPoints>1)" +
    `?window.open(a,'_blank'):window.open(a,'_blank',${size})` +
    "}catch(x){}" +
    "if(!w)location.href=a+'&back=1'" +
    "})(document,encodeURIComponent,navigator)"
  );
}

/** 단축어의 'URL 열기' 칸에 넣을 주소의 앞부분. 바로 뒤에 '단축어 입력'을 붙여 쓴다. */
export function shortcutPrefix(appUrl) {
  return String(appUrl) + "?url=";
}

/**
 * 지금 쓰는 기기가 어느 쪽인지 짐작한다 (안내 화면에서 그 기기의 방법을 먼저 펼쳐 보이려고).
 * 결과: 'android' | 'ios' (아이패드·아이폰) | 'desktop' (윈도우·맥·그 밖)
 */
export function guessDevice({ userAgent = "", maxTouchPoints = 0 } = {}) {
  const ua = String(userAgent);
  if (/Android/i.test(ua)) return "android";
  if (/iPhone|iPad|iPod/i.test(ua)) return "ios";
  // 아이패드의 Safari 는 맥이라고 자신을 소개한다. 손가락 여러 개를 받는 '맥'은 아이패드다.
  if (/Macintosh/i.test(ua) && maxTouchPoints > 1) return "ios";
  return "desktop";
}
