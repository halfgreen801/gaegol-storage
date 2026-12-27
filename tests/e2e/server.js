// 브라우저 시험용 서버. 한 주소에서 세 가지를 한다.
//  - 앱 파일을 그대로 내준다 (config.js 만 시험용으로 바꿔서)
//  - /auth/v1/…  Supabase 로그인 통로를 흉내 낸다
//  - /rest/v1/…  Supabase 데이터 통로를 흉내 낸다 (실제 PostgreSQL 에서 실행)
//
// 앱과 서버가 같은 주소를 쓰므로, 앱의 보안 설정(CSP)을 고치지 않고 그대로 시험한다.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

import { handleRest } from "../support/mini-postgrest.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
  ".json": "application/json",
};
const SERVED = [/^index\.html$/, /^styles\.css$/, /^sw\.js$/, /^manifest\.webmanifest$/, /^icon[\w-]*\.(svg|png)$/, /^apple-touch-icon\.png$/, /^js\/[\w/-]+\.js$/, /^vendor\/[\w.-]+\.js$/];

const b64 = (value) => Buffer.from(value).toString("base64url");

export function signJwt(payload, secret) {
  const head = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64(JSON.stringify(payload));
  const sig = createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}

function verifyJwt(token, secret) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  const expected = createHmac("sha256", secret).update(`${parts[0]}.${parts[1]}`).digest();
  const given = Buffer.from(parts[2], "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * pool: 시험용 데이터베이스
 * users: [{ id, email, password }]
 * config: 앱 설정(config.js)에 더 넣을 값 (예: { requestTimeoutMs: 1500 })
 * 결과: { url, anonKey, state, close() }
 *   state.rest: 시험이 바꿔 가며 쓴다
 *     'ok' | 'down'(연결 끊김) | 'push-down'(받기는 되고 올리기만 끊김) | 'hang'(답을 하지 않음)
 *     | 'unauthorized-once'(다음 한 번 401) | 'unauthorized'(계속 401)
 *   state.delayMs: 데이터 통로가 이만큼 늦게 답한다 (느린 연결 흉내). 없거나 0 이면 바로 답한다.
 *   state.auth: 'ok' | 'down'(로그인 통로 연결 끊김)
 *   state.log: 받은 요청 기록
 */
export async function startServer({ pool, users, tokenSeconds = 3600, config = {} }) {
  const secret = randomBytes(24).toString("hex");
  const anonKey = signJwt({ role: "anon", iss: "test", exp: Math.floor(Date.now() / 1000) + 86400 }, secret);
  const refreshTokens = new Map();
  const state = { rest: "ok", auth: "ok", log: [], pool };

  function session(user) {
    const now = Math.floor(Date.now() / 1000);
    const accessToken = signJwt(
      { sub: user.id, role: "authenticated", aud: "authenticated", email: user.email, iat: now, exp: now + tokenSeconds },
      secret,
    );
    const refreshToken = randomBytes(12).toString("hex");
    refreshTokens.set(refreshToken, user.id);
    return {
      access_token: accessToken,
      token_type: "bearer",
      expires_in: tokenSeconds,
      expires_at: now + tokenSeconds,
      refresh_token: refreshToken,
      user: publicUser(user),
    };
  }

  const publicUser = (user) => ({
    id: user.id,
    aud: "authenticated",
    role: "authenticated",
    email: user.email,
    app_metadata: { provider: "email" },
    user_metadata: {},
    created_at: "2026-01-01T00:00:00Z",
  });

  function send(res, status, body, headers = {}) {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
    res.end(text);
  }

  async function readBody(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString("utf8");
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  }

  async function handleAuth(req, res, url) {
    if (state.auth === "down") {
      req.socket.destroy();
      return;
    }
    const path = url.pathname.slice("/auth/v1".length);
    const body = req.method === "POST" ? await readBody(req) : null;
    if (path === "/token" && req.method === "POST") {
      const grant = url.searchParams.get("grant_type");
      if (grant === "password") {
        const user = users.find((u) => u.email === body?.email && u.password === body?.password);
        if (!user) return send(res, 400, { code: 400, error_code: "invalid_credentials", msg: "Invalid login credentials" });
        return send(res, 200, session(user));
      }
      if (grant === "refresh_token") {
        const userId = refreshTokens.get(body?.refresh_token);
        const user = users.find((u) => u.id === userId);
        if (!user) return send(res, 400, { code: 400, error_code: "refresh_token_not_found", msg: "Invalid Refresh Token: Refresh Token Not Found" });
        refreshTokens.delete(body.refresh_token);
        return send(res, 200, session(user));
      }
    }
    if (path === "/logout" && req.method === "POST") {
      res.writeHead(204);
      return res.end();
    }
    if (path === "/user" && req.method === "GET") {
      const claims = verifyJwt((req.headers.authorization || "").replace(/^Bearer\s+/i, ""), secret);
      const user = users.find((u) => u.id === claims?.sub);
      return user ? send(res, 200, publicUser(user)) : send(res, 401, { code: 401, msg: "invalid JWT" });
    }
    return send(res, 404, { code: 404, msg: "not found" });
  }

  async function handleData(req, res, url) {
    if (state.rest === "down" || (state.rest === "push-down" && req.method === "POST")) {
      req.socket.destroy();
      return;
    }
    // 답을 하지 않고 붙잡아 둔다 (끊지도 않는다). 서버를 닫을 때 함께 정리된다.
    if (state.rest === "hang") return;
    // 느린 연결 흉내: 정한 시간만큼 뒤에 답한다.
    if (state.delayMs) await new Promise((resolve) => setTimeout(resolve, state.delayMs));
    if (!req.headers.apikey) return send(res, 401, { message: "No API key found in request" });
    const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const claims = verifyJwt(token, secret);
    if (!claims) return send(res, 401, { code: "PGRST301", message: "JWSError JWSInvalidSignature", details: null, hint: null });
    if (claims.exp && claims.exp < Date.now() / 1000) {
      return send(res, 401, { code: "PGRST303", message: "JWT expired", details: null, hint: null });
    }
    if (state.rest === "unauthorized-once" || state.rest === "unauthorized") {
      if (state.rest === "unauthorized-once") state.rest = "ok";
      return send(res, 401, { code: "PGRST303", message: "JWT expired", details: null, hint: null });
    }
    const body = req.method === "POST" ? await readBody(req) : null;
    if (body === undefined) return send(res, 400, { code: "PGRST102", message: "Empty or invalid json" });
    const result = await handleRest(state.pool, {
      method: req.method,
      path: url.pathname.slice("/rest/v1".length),
      params: url.searchParams,
      prefer: req.headers.prefer || "",
      body,
      claims,
    });
    if (result.text !== undefined) return send(res, result.status, result.text);
    return send(res, result.status, result.body);
  }

  async function handleFile(req, res, url) {
    let path = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    if (path === "") path = "index.html";
    if (path === "config.js") {
      res.writeHead(200, { "content-type": TYPES[".js"], "cache-control": "no-store" });
      const extra = JSON.stringify(config);
      return res.end(`window.GAEGOL_STORAGE_CONFIG = { ...${extra}, supabaseUrl: location.origin, supabaseAnonKey: ${JSON.stringify(anonKey)} };\n`);
    }
    if (normalize(path).startsWith("..") || !SERVED.some((pattern) => pattern.test(path))) {
      res.writeHead(404, { "content-type": "text/plain" });
      return res.end("not found");
    }
    try {
      const data = await readFile(join(ROOT, path));
      res.writeHead(200, { "content-type": TYPES[extname(path)] || "application/octet-stream", "cache-control": "no-cache" });
      res.end(data);
    } catch {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    }
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    state.log.push(`${req.method} ${url.pathname}${url.search}`);
    const run = url.pathname.startsWith("/auth/v1/")
      ? handleAuth(req, res, url)
      : url.pathname.startsWith("/rest/v1/")
        ? handleData(req, res, url)
        : handleFile(req, res, url);
    run.catch((error) => {
      if (!res.headersSent) send(res, 500, { message: String(error?.message || error) });
      else res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://localhost:${port}`,
    anonKey,
    state,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
