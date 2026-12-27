// 지식창고 연결 열쇠: 만들기, 지문 계산, 상태를 글로 바꾸기.
//
// 지식창고(읽을거리를 매일 가져가 정리하는 작업)는 로그인하지 않고 이 열쇠를 낸다.
// 열쇠는 이 기기에서 만들고, 서버에는 지문(SHA-256)만 보낸다. 그래서 열쇠는 만든 직후
// 한 번만 볼 수 있고, 서버를 들여다봐도 열쇠를 알아낼 수 없다.

export const WIKI_KEY_PREFIX = "gwk_";
/** 열쇠의 무작위 부분 크기(바이트). 256비트라 추측으로 맞힐 수 없다. */
const WIKI_KEY_BYTES = 32;
export const WIKI_KEY_PATTERN = /^gwk_[A-Za-z0-9_-]{43}$/;

function base64url(bytes) {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 새 열쇠 (글자 47자: gwk_ + 43자) */
export function newWikiKey(cryptoImpl = globalThis.crypto) {
  const bytes = new Uint8Array(WIKI_KEY_BYTES);
  cryptoImpl.getRandomValues(bytes);
  return WIKI_KEY_PREFIX + base64url(bytes);
}

/** 열쇠의 지문: SHA-256 을 16진수 소문자 64자로. 서버(supabase/schema.sql)가 계산하는 것과 같아야 한다. */
export async function wikiKeyHash(key, cryptoImpl = globalThis.crypto) {
  const digest = await cryptoImpl.subtle.digest("SHA-256", new TextEncoder().encode(String(key)));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const pad = (n) => String(n).padStart(2, "0");

/** 2026-12-28 오전 6:05 같은 모양 (이 기기의 시간대) */
export function wikiTimeText(iso) {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return "";
  const hour = date.getHours();
  const half = hour < 12 ? "오전" : "오후";
  const shown = hour % 12 === 0 ? 12 : hour % 12;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${half} ${shown}:${pad(date.getMinutes())}`;
}

/**
 * 설정 화면의 상태 줄.
 * info: null(열쇠 없음) 또는 { created_at, last_used_at }
 */
export function wikiStatusText(info) {
  if (!info) return "열쇠가 없습니다. 지식창고가 읽을거리를 가져가지 못합니다.";
  const made = wikiTimeText(info.created_at);
  const used = wikiTimeText(info.last_used_at);
  const parts = ["열쇠 있음"];
  if (made) parts.push(`만든 때 ${made}`);
  parts.push(used ? `지식창고가 마지막으로 읽어 간 때 ${used}` : "아직 읽어 간 적 없음");
  return parts.join(" · ");
}
