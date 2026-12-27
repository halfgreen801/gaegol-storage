// 주소 다루기: 입력 정리, 중복 판별용 열쇠, 화면 표시용 이름

export const MAX_URL_LENGTH = 2048;

// 광고·유입 추적용으로만 쓰이고 지워도 같은 화면이 열리는 꼬리표
const TRACKING_PARAMS = new Set([
  "fbclid", "gclid", "dclid", "gbraid", "wbraid", "msclkid", "yclid",
  "igshid", "mc_cid", "mc_eid", "_hsenc", "_hsmi", "mkt_tok",
]);
const TRACKING_PREFIXES = ["utm_"];

// "//" 없이 쓰는 주소 종류. 이런 것은 웹 주소로 고쳐 쓰지 않고 그대로 거절한다.
const BARE_SCHEMES = /^(javascript|data|mailto|tel|sms|about|blob|file|vbscript|view-source|place|chrome|edge):/i;

function isTrackingParam(name) {
  const lower = name.toLowerCase();
  return TRACKING_PARAMS.has(lower) || TRACKING_PREFIXES.some((p) => lower.startsWith(p));
}

function stripTracking(u) {
  const kept = [];
  let removed = false;
  for (const [name, value] of u.searchParams) {
    if (isTrackingParam(name)) removed = true;
    else kept.push([name, value]);
  }
  if (!removed) return;
  // searchParams.delete 는 남는 값의 표기를 바꿀 수 있어, 지울 때만 다시 조립한다.
  u.search = kept.length ? "?" + new URLSearchParams(kept).toString() : "";
}

/**
 * 사람이 넣은 글자를 저장할 수 있는 웹 주소로 바꾼다.
 * 결과: { ok: true, url } 또는 { ok: false, reason: 'empty' | 'invalid' | 'scheme' | 'too-long' }
 */
export function parseUserUrl(input) {
  const raw = String(input ?? "").trim();
  if (!raw) return { ok: false, reason: "empty" };
  if (/\s/.test(raw)) return { ok: false, reason: "invalid" };

  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
  if (!hasScheme && BARE_SCHEMES.test(raw)) return { ok: false, reason: "scheme" };

  let u;
  try {
    u = new URL(hasScheme ? raw : "https://" + raw);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, reason: "scheme" };
  if (!u.hostname) return { ok: false, reason: "invalid" };
  // "메모" 같은 낱말을 주소로 착각하지 않도록, 앞머리 없이 넣은 글자는 점이 있어야 주소로 본다.
  if (!hasScheme && !u.hostname.includes(".") && u.hostname !== "localhost") {
    return { ok: false, reason: "invalid" };
  }

  stripTracking(u);
  const url = u.href;
  if (url.length > MAX_URL_LENGTH) return { ok: false, reason: "too-long" };
  return { ok: true, url };
}

/** 같은 글인지 가려내는 열쇠. http/https, www, 끝 슬래시, 추적 꼬리표의 차이는 무시한다. */
export function urlKey(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return String(url ?? "").trim().toLowerCase();
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const port = u.port ? ":" + u.port : "";
  const path = u.pathname.replace(/\/+$/, "");
  const params = [...u.searchParams].filter(([name]) => !isTrackingParam(name));
  params.sort((a, b) => (a[0] === b[0] ? cmp(a[1], b[1]) : cmp(a[0], b[0])));
  const query = params.length ? "?" + new URLSearchParams(params).toString() : "";
  // "#/경로", "#!경로"처럼 화면을 가르는 표시만 남기고, 글 안의 위치 표시는 버린다.
  const hash = /^#[/!]/.test(u.hash) ? u.hash : "";
  return host + port + path + query + hash;
}

function cmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 목록에 보여 줄 사이트 이름 (www 제외) */
export function displayHost(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** 제목이 없을 때 대신 보여 줄, 사람이 읽을 수 있는 주소 */
export function displayUrl(url) {
  try {
    const u = new URL(url);
    let rest = u.pathname + u.search;
    try {
      rest = decodeURI(rest);
    } catch {
      // 풀 수 없는 표기는 그대로 둔다
    }
    if (rest === "/") rest = "";
    return u.hostname.replace(/^www\./, "") + rest;
  } catch {
    return String(url ?? "");
  }
}

/**
 * 공유받은 글에서 주소를 찾는다. 안드로이드 앱은 주소를 글 속에 섞어 보내는 일이 많다.
 * 결과: { url, rest } — url 은 찾은 주소(없으면 ''), rest 는 주소를 뺀 나머지 글
 */
export function extractUrlFromText(text) {
  const source = String(text ?? "");
  const match = source.match(/https?:\/\/[^\s<>"'`]+/i);
  if (!match) return { url: "", rest: source.trim() };
  let url = match[0];
  // 문장 끝에 붙은 문장 부호는 주소가 아니다. 닫는 괄호는 짝이 안 맞을 때만 뗀다.
  for (;;) {
    const last = url[url.length - 1];
    if (/[.,!?;:…。、'"’”」』>\]]/.test(last)) url = url.slice(0, -1);
    else if (last === ")" && count(url, ")") > count(url, "(")) url = url.slice(0, -1);
    else break;
  }
  const rest = (source.slice(0, match.index) + " " + source.slice(match.index + match[0].length))
    .replace(/\s+/g, " ")
    .trim();
  return { url, rest };
}

function count(text, ch) {
  let n = 0;
  for (const c of text) if (c === ch) n += 1;
  return n;
}
