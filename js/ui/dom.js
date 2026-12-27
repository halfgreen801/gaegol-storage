// 화면 조각을 만드는 작은 도구.
// 사용자가 저장한 글자는 항상 '글자'로만 넣는다 (HTML 로 해석하지 않는다).

const SVG_NS = "http://www.w3.org/2000/svg";
const PROPERTIES = new Set(["hidden", "checked", "disabled", "value", "type", "id", "title", "htmlFor"]);

export function $(id) {
  return document.getElementById(id);
}

/**
 * h('button', { class: 'btn', text: '저장', onclick: fn, dataset: { id }, style: { '--hue': 120 } }, ...자식)
 */
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") el.className = value;
    else if (key === "text") el.textContent = value;
    else if (key === "dataset") Object.assign(el.dataset, value);
    else if (key === "style") for (const [name, v] of Object.entries(value)) el.style.setProperty(name, String(v));
    else if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2), value);
    else if (PROPERTIES.has(key)) el[key] = value;
    else el.setAttribute(key, value === true ? "" : String(value));
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) append(el, child);
    else el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

export function icon(name) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(SVG_NS, "use");
  use.setAttribute("href", "#i-" + name);
  svg.append(use);
  return svg;
}

export function clear(el) {
  el.replaceChildren();
}

/** 글자에서 0~359 사이의 색상 값을 만든다 (같은 글자는 늘 같은 색) */
export function hueOf(text) {
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  return hash % 360;
}

const DAY = 86400000;

/** "오늘", "어제", "3일 전", 그보다 오래되면 날짜 */
export function relativeDay(iso, nowMs = Date.now()) {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "";
  const startOfToday = new Date(nowMs);
  startOfToday.setHours(0, 0, 0, 0);
  const days = Math.ceil((startOfToday.getTime() - then) / DAY);
  if (days <= 0) return "오늘";
  if (days === 1) return "어제";
  if (days < 7) return `${days}일 전`;
  return new Date(then).toLocaleDateString("ko-KR", { year: "numeric", month: "numeric", day: "numeric" });
}

/** "방금", "5분 전", "3시간 전", 그보다 오래되면 날짜와 시각 */
export function relativeTime(iso, nowMs = Date.now()) {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "";
  const minutes = Math.floor((nowMs - then) / 60000);
  if (minutes < 1) return "방금";
  if (minutes < 60) return `${minutes}분 전`;
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}시간 전`;
  return new Date(then).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" });
}
