// 앱이 실제로 쓰는 Supabase 라이브러리(vendor/supabase-js.min.js)를 시험에서 그대로 불러온다.
// 브라우저용 파일이라 `supabase` 라는 전역 이름을 만드는 방식이다. 그 이름만 꺼내 돌려준다.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SOURCE = fileURLToPath(new URL("../../vendor/supabase-js.min.js", import.meta.url));

export function loadSupabase() {
  const code = readFileSync(SOURCE, "utf8");
  return new Function(`${code}\n;return supabase;`)();
}

/**
 * 가짜 통신. respond(요청) 이 돌려준 값을 답으로 준다.
 * 요청: { method, url(풀어 쓴 주소), params(URLSearchParams), headers, body(풀어낸 JSON), signal }
 * calls 에 받은 요청이 차례로 쌓인다.
 */
export function fakeFetch(respond) {
  const calls = [];
  const fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    const headers = {};
    if (init.headers && typeof init.headers.forEach === "function") init.headers.forEach((value, key) => (headers[key.toLowerCase()] = value));
    else for (const [key, value] of Object.entries(init.headers || {})) headers[key.toLowerCase()] = value;
    const request = {
      method: init.method || "GET",
      url: decodeURIComponent(url.href),
      path: url.pathname,
      params: url.searchParams,
      headers,
      body: init.body ? JSON.parse(init.body) : null,
      signal: init.signal || null,
    };
    calls.push(request);
    return respond(request);
  };
  return { fetch, calls };
}

export function jsonResponse(status, body) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/** 끊길 때까지 답하지 않는 통신 (답 없는 서버 흉내) */
export function neverAnswers(request) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new DOMException("This operation was aborted", "AbortError"));
    if (request.signal?.aborted) abort();
    else request.signal?.addEventListener("abort", abort);
  });
}
