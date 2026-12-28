// 서버와 주고받는 부분을, 앱이 실제로 쓰는 Supabase 라이브러리에 가짜 통신을 물려 확인한다.

import assert from "node:assert/strict";
import test from "node:test";

import {
  createAccountCheck,
  createFolderRemote,
  createLockRemote,
  createRemote,
  createWikiRemote,
  LOCK_COLUMNS,
  LOCK_TABLE,
  toRemoteError,
} from "../../js/core/remote-supabase.js";
import { RemoteError } from "../../js/core/sync.js";
import { startServer } from "../e2e/server.js";
import { fakeFetch, jsonResponse, loadSupabase, neverAnswers } from "../support/load-supabase.js";

const supabase = loadSupabase();
const ME = "11111111-1111-4111-8111-111111111111";
const ID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function setup(respond, options = {}) {
  const net = fakeFetch(respond);
  const client = supabase.createClient("https://project.example.test", "ANON", {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: net.fetch },
  });
  return { calls: net.calls, remote: createRemote(client, { userId: ME, ...options }) };
}

const row = (id) => ({
  id,
  url: "https://example.com/",
  title: "글",
  note: "",
  folder: "",
  tags: ["a", "b"],
  is_reading: false,
  reading_at: null,
  source: "web",
  created_at: "2026-12-27T00:00:00.000Z",
  edited_at: "2026-12-27T00:00:00.000Z",
  deleted_at: null,
});

test("받기: 이 사람의 줄만, 번호 순서로, 정해진 개수만 청한다", async () => {
  const { calls, remote } = setup(() => jsonResponse(200, [{ id: ID_A, rev: 42 }]));
  const rows = await remote.pull(41, 500);
  assert.deepEqual(rows, [{ id: ID_A, rev: 42 }]);
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.method, "GET");
  assert.equal(call.path, "/rest/v1/storage_items");
  assert.equal(call.params.get("user_id"), `eq.${ME}`);
  assert.equal(call.params.get("rev"), "gt.41");
  assert.equal(call.params.get("order"), "rev.asc");
  assert.equal(call.params.get("limit"), "500");
  assert.match(call.params.get("select"), /^id,url,title,.*,updated_at,rev$/);
});

test("올리기: 줄마다 주인을 적어 보내고, 받아들인 줄의 번호를 돌려받는다", async () => {
  const { calls, remote } = setup(() => jsonResponse(201, [{ id: ID_A, rev: 7, edited_at: "x", updated_at: "y" }]));
  const accepted = await remote.push([row(ID_A), row(ID_B)]);
  assert.deepEqual(accepted, [{ id: ID_A, rev: 7, edited_at: "x", updated_at: "y" }]);
  const [call] = calls;
  assert.equal(call.method, "POST");
  assert.equal(call.params.get("on_conflict"), "id");
  assert.equal(call.params.get("select"), "id,rev,edited_at,updated_at");
  assert.match(call.params.get("columns"), /"user_id"/);
  assert.match(call.headers.prefer, /resolution=merge-duplicates/);
  assert.match(call.headers.prefer, /return=representation/);
  assert.equal(call.body.length, 2);
  assert.ok(call.body.every((sent) => sent.user_id === ME), "다른 계정의 로그인 정보로는 서버가 거절하도록 주인을 적는다");
  assert.deepEqual(call.body[0].tags, ["a", "b"]);
});

test("식별자로 받기와 연결 점검도 이 사람의 줄만 본다", async () => {
  const { calls, remote } = setup(() => jsonResponse(200, []));
  assert.deepEqual(await remote.fetch([]), [], "청할 것이 없으면 서버를 부르지 않는다");
  assert.equal(calls.length, 0);

  await remote.fetch([ID_A, ID_B]);
  assert.equal(calls[0].params.get("id"), `in.(${ID_A},${ID_B})`);
  assert.equal(calls[0].params.get("user_id"), `eq.${ME}`);

  assert.equal(await remote.probe(), true);
  assert.equal(calls[1].params.get("user_id"), `eq.${ME}`);
  assert.equal(calls[1].params.get("limit"), "1");
});

test("폴더 목록: 폴더 표와 주고받고, 올릴 때는 (사용자, 식별자)로 같은 줄을 가린다", async () => {
  const net = fakeFetch((call) => (call.method === "POST" ? jsonResponse(201, [{ id: ID_A, rev: 9, edited_at: "x", updated_at: "y" }]) : jsonResponse(200, [])));
  const client = supabase.createClient("https://project.example.test", "ANON", {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: net.fetch },
  });
  const remote = createFolderRemote(client, { userId: ME });
  const sent = { id: ID_A, path: "개발/웹", sort_order: 2, created_at: "2026-12-27T00:00:00.000Z", edited_at: "2026-12-27T00:00:00.000Z", deleted_at: null };

  assert.deepEqual(await remote.push([sent]), [{ id: ID_A, rev: 9, edited_at: "x", updated_at: "y" }]);
  const push = net.calls[0];
  assert.equal(push.method, "POST");
  assert.equal(push.path, "/rest/v1/storage_folders");
  // 폴더 줄의 식별자는 경로에서 계산한 값이라 계정끼리 겹칠 수 있다. 서버의 열쇠가 (user_id, id) 인 것과 맞아야 한다.
  assert.equal(push.params.get("on_conflict"), "user_id,id");
  assert.equal(push.params.get("select"), "id,rev,edited_at,updated_at");
  assert.match(push.headers.prefer, /resolution=merge-duplicates/);
  assert.deepEqual(push.body, [{ ...sent, user_id: ME }]);

  await remote.pull(3, 500);
  const pull = net.calls[1];
  assert.equal(pull.path, "/rest/v1/storage_folders");
  assert.equal(pull.params.get("select"), "id,path,sort_order,created_at,edited_at,deleted_at,updated_at,rev");
  assert.equal(pull.params.get("user_id"), `eq.${ME}`);
  assert.equal(pull.params.get("rev"), "gt.3");
  assert.equal(pull.params.get("order"), "rev.asc");

  await remote.fetch([ID_A]);
  assert.equal(net.calls[2].path, "/rest/v1/storage_folders");
  assert.equal(net.calls[2].params.get("id"), `in.(${ID_A})`);
  assert.equal(net.calls[2].params.get("user_id"), `eq.${ME}`);
  assert.equal(await remote.probe(), true);
  assert.equal(net.calls[3].path, "/rest/v1/storage_folders");
});

test("폴더 잠금: 잠금 표와 주고받고, 올릴 때는 (사용자, 식별자)로 같은 줄을 가린다", async () => {
  const net = fakeFetch((call) => (call.method === "POST" ? jsonResponse(201, [{ id: ID_A, rev: 9, edited_at: "x", updated_at: "y" }]) : jsonResponse(200, [])));
  const client = supabase.createClient("https://project.example.test", "ANON", {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: net.fetch },
  });
  const remote = createLockRemote(client, { userId: ME });
  assert.equal(LOCK_TABLE, "storage_locks");
  assert.equal(LOCK_COLUMNS, "id,kind,path,secret,created_at,edited_at,deleted_at,updated_at,rev");
  const folder = { id: ID_A, kind: "folder", path: "개인/사진", secret: "", created_at: "2026-12-27T00:00:00.000Z", edited_at: "2026-12-27T00:00:00.000Z", deleted_at: null };
  const pin = { id: ID_B, kind: "pin", path: "", secret: "pbkdf2-sha256:600000:" + "A".repeat(22) + ":" + "B".repeat(43), created_at: "2026-12-27T00:00:00.000Z", edited_at: "2026-12-27T00:00:00.000Z", deleted_at: null };

  assert.deepEqual(await remote.push([folder, pin]), [{ id: ID_A, rev: 9, edited_at: "x", updated_at: "y" }]);
  const push = net.calls[0];
  assert.equal(push.method, "POST");
  assert.equal(push.url.split("?")[0], "https://project.example.test/rest/v1/storage_locks");
  // 잠금 줄의 식별자도 계산한 값이라 계정끼리 겹칠 수 있다. 서버의 열쇠가 (user_id, id) 인 것과 맞아야 한다.
  assert.equal(push.params.get("on_conflict"), "user_id,id");
  assert.equal(push.params.get("select"), "id,rev,edited_at,updated_at");
  assert.equal(push.params.get("columns"), '"id","kind","path","secret","created_at","edited_at","deleted_at","user_id"');
  assert.deepEqual([...push.params.keys()].sort(), ["columns", "on_conflict", "select"]);
  assert.match(push.headers.prefer, /resolution=merge-duplicates/);
  assert.match(push.headers.prefer, /return=representation/);
  assert.deepEqual(push.body, [{ ...folder, user_id: ME }, { ...pin, user_id: ME }]);

  await remote.pull(3, 500);
  const pull = net.calls[1];
  assert.equal(pull.method, "GET");
  assert.equal(pull.path, "/rest/v1/storage_locks");
  assert.equal(pull.params.get("select"), "id,kind,path,secret,created_at,edited_at,deleted_at,updated_at,rev");
  assert.equal(pull.params.get("user_id"), `eq.${ME}`);
  assert.equal(pull.params.get("rev"), "gt.3");
  assert.equal(pull.params.get("order"), "rev.asc");
  assert.equal(pull.params.get("limit"), "500");

  await remote.fetch([ID_A]);
  assert.equal(net.calls[2].path, "/rest/v1/storage_locks");
  assert.equal(net.calls[2].params.get("id"), `in.(${ID_A})`);
  assert.equal(net.calls[2].params.get("user_id"), `eq.${ME}`);
  assert.equal(net.calls[2].params.get("select"), LOCK_COLUMNS);
  assert.equal(await remote.probe(), true);
  assert.equal(net.calls[3].path, "/rest/v1/storage_locks");

  // 표가 아직 없는 서버(SQL 을 다시 실행하지 않은 상태)는 '준비 안 됨'으로, 답이 없으면 끊는다
  const missing = fakeFetch(() => jsonResponse(404, { code: "PGRST205", message: "Could not find the table 'public.storage_locks' in the schema cache" }));
  const old = createLockRemote(supabase.createClient("https://project.example.test", "ANON", { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }, global: { fetch: missing.fetch } }), { userId: ME });
  await assert.rejects(old.pull(0, 500), (error) => error instanceof RemoteError && error.kind === "setup");
  const silent = fakeFetch(neverAnswers);
  const slow = createLockRemote(supabase.createClient("https://project.example.test", "ANON", { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }, global: { fetch: silent.fetch } }), { userId: ME, timeoutMs: 60 });
  const started = Date.now();
  await assert.rejects(slow.push([folder]), (error) => error instanceof RemoteError && error.kind === "network");
  assert.ok(Date.now() - started < 1500);
});

test("서버가 답하지 않으면 정해진 시간 뒤에 끊고 '연결 문제'로 알린다", async () => {
  for (const act of [(remote) => remote.pull(0, 10), (remote) => remote.push([row(ID_A)]), (remote) => remote.fetch([ID_A]), (remote) => remote.probe()]) {
    const { calls, remote } = setup(neverAnswers, { timeoutMs: 60 });
    const started = Date.now();
    await assert.rejects(act(remote), (error) => error instanceof RemoteError && error.kind === "network");
    const took = Date.now() - started;
    assert.ok(took >= 50 && took < 1500, `정해진 시간쯤에 끊어야 한다 (${took}ms)`);
    assert.equal(calls.length, 1, "끊은 뒤 스스로 다시 보내지 않는다");
  }
});

test("연결이 끊겨 있으면 곧바로 '연결 문제'로 알린다 (라이브러리가 몇 초씩 다시 해 보지 않는다)", async () => {
  const { calls, remote } = setup(() => Promise.reject(new TypeError("Failed to fetch")));
  const started = Date.now();
  await assert.rejects(remote.pull(0, 10), (error) => error instanceof RemoteError && error.kind === "network");
  assert.ok(Date.now() - started < 700);
  assert.equal(calls.length, 1);
});

test("서버의 거절은 종류별로 나누어 알린다", async () => {
  const cases = [
    [401, { code: "PGRST303", message: "JWT expired" }, "auth"],
    [404, { code: "PGRST205", message: "Could not find the table 'public.storage_items' in the schema cache" }, "setup"],
    [403, { code: "42501", message: "new row violates row-level security policy" }, "permission"],
    [400, { code: "23514", message: "violates check constraint" }, "data"],
    [503, { code: "", message: "upstream" }, "server"],
  ];
  for (const [status, body, kind] of cases) {
    const { remote } = setup(() => jsonResponse(status, body));
    await assert.rejects(remote.push([row(ID_A)]), (error) => {
      assert.ok(error instanceof RemoteError);
      assert.equal(error.kind, kind, `${status} ${body.code}`);
      assert.equal(error.status, status);
      return true;
    });
  }
});

test("끊긴 요청의 오류 번호가 '내용 문제'로 잘못 읽히지 않는다", () => {
  // 시간 초과(TimeoutError)의 옛 오류 번호는 23 이다. 23 으로 시작하는 서버 오류(내용 거절)와 섞이면 안 된다.
  const error = toRemoteError({ message: "TimeoutError: signal timed out", code: "23" }, 0);
  assert.equal(error.kind, "network");
});

// ---------------------------------------------------------------- 지식창고 연결 열쇠

function setupWiki(respond, options = {}) {
  const net = fakeFetch(respond);
  const client = supabase.createClient("https://project.example.test", "ANON", {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: net.fetch },
  });
  return { calls: net.calls, wiki: createWikiRemote(client, options) };
}

test("열쇠 정보: 서버의 함수를 부르고, 있으면 그 줄을, 없으면 null 을 돌려준다", async () => {
  const info = { created_at: "2026-12-27T12:03:00+00:00", last_used_at: null };
  const has = setupWiki(() => jsonResponse(200, [info]));
  assert.deepEqual(await has.wiki.info(), info);
  assert.equal(has.calls.length, 1);
  assert.equal(has.calls[0].method, "POST");
  assert.equal(has.calls[0].path, "/rest/v1/rpc/storage_wiki_key_info");
  assert.ok(!has.calls[0].body || Object.keys(has.calls[0].body).length === 0, "보내는 값이 없다");

  const none = setupWiki(() => jsonResponse(200, []));
  assert.equal(await none.wiki.info(), null);
});

test("열쇠 적기와 지우기: 서버에는 지문만 보낸다", async () => {
  const hash = "ab".repeat(32);
  const set = setupWiki(() => jsonResponse(200, "2026-12-27T12:03:00+00:00"));
  assert.equal(await set.wiki.set(hash), "2026-12-27T12:03:00+00:00");
  assert.equal(set.calls[0].method, "POST");
  assert.equal(set.calls[0].path, "/rest/v1/rpc/storage_wiki_key_set");
  assert.deepEqual(set.calls[0].body, { new_hash: hash });

  const clear = setupWiki(() => jsonResponse(200, true));
  assert.equal(await clear.wiki.clear(), true);
  assert.equal(clear.calls[0].path, "/rest/v1/rpc/storage_wiki_key_clear");
  const nothing = setupWiki(() => jsonResponse(200, false));
  assert.equal(await nothing.wiki.clear(), false, "지울 것이 없었으면 거짓 (빈 목록으로 바꾸지 않는다)");
});

test("열쇠 창구도 거절을 종류별로 나누고, 답이 없으면 끊는다", async () => {
  const cases = [
    [404, { code: "PGRST202", message: "Could not find the function public.storage_wiki_key_info without parameters in the schema cache" }, "setup"],
    [401, { code: "PGRST303", message: "JWT expired" }, "auth"],
    [409, { code: "23505", message: "duplicate key value violates unique constraint" }, "data"],
    [503, { code: "", message: "upstream" }, "server"],
  ];
  for (const [status, body, kind] of cases) {
    const { wiki } = setupWiki(() => jsonResponse(status, body));
    await assert.rejects(wiki.info(), (error) => error instanceof RemoteError && error.kind === kind && error.status === status, `${status}`);
  }
  const down = setupWiki(() => Promise.reject(new TypeError("Failed to fetch")));
  await assert.rejects(down.wiki.set("0".repeat(64)), (error) => error instanceof RemoteError && error.kind === "network");
  assert.equal(down.calls.length, 1, "다시 해 보지 않는다");

  const slow = setupWiki(neverAnswers, { timeoutMs: 80 });
  const started = Date.now();
  await assert.rejects(slow.wiki.info(), (error) => error instanceof RemoteError && error.kind === "network");
  assert.ok(Date.now() - started < 1500);
});

// ---------------------------------------------------------------- 계정 비밀번호 확인 (폴더 잠금 번호를 잊었을 때)

const EMAIL = "owner@example.com";
const PASSWORD = "correct horse battery staple 9731";
const TOKEN = "header.payload.signature-of-the-new-session";
const sessionBody = () => ({ access_token: TOKEN, token_type: "bearer", expires_in: 3600, refresh_token: "r-1", user: { id: ME, email: EMAIL } });

/** 계정 확인 함수와, 그 함수가 보낸 요청들. respond(요청) 은 요청마다 답을 정한다. */
function setupCheck(respond, options = {}) {
  const net = fakeFetch(respond);
  const check = createAccountCheck({ url: "https://project.example.test", anonKey: "ANON", fetch: net.fetch, ...options });
  return { calls: net.calls, check };
}

/** 오류의 어디에도 그 글이 들어 있지 않은지 (글, 이름, 쌓인 자리, 딸린 값들) */
function assertHides(error, secret) {
  const seen = new Set();
  const walk = (value, depth) => {
    if (depth > 4 || value === null || value === undefined) return;
    if (typeof value === "string") {
      assert.ok(!value.includes(secret), "오류에 비밀번호가 들어 있으면 안 된다");
      return;
    }
    if (typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    for (const key of [...Object.getOwnPropertyNames(value), "message", "stack", "name", "cause"]) walk(value[key], depth + 1);
  };
  walk(error, 0);
  assert.ok(!String(error).includes(secret));
  assert.ok(!JSON.stringify(error).includes(secret));
}

/** work 를 하는 동안 console 에 적힌 것을 모은다 */
async function withConsole(work) {
  const names = ["log", "info", "warn", "error", "debug", "trace"];
  const kept = Object.fromEntries(names.map((name) => [name, console[name]]));
  const lines = [];
  for (const name of names) console[name] = (...args) => lines.push(args.map((arg) => (arg instanceof Error ? `${arg.stack}` : typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
  try {
    await work();
  } finally {
    Object.assign(console, kept);
  }
  return lines;
}

test("계정 확인: 비밀번호가 맞으면 'ok'. 확인하느라 생긴 로그인은 받은 표로 바로 닫는다", async () => {
  const { calls, check } = setupCheck((call) => (call.path === "/auth/v1/token" ? jsonResponse(200, sessionBody()) : new Response(null, { status: 204 })));
  assert.equal(await check(EMAIL, PASSWORD), "ok");
  assert.equal(calls.length, 2);

  const [ask, leave] = calls;
  assert.equal(ask.method, "POST");
  assert.equal(ask.url, "https://project.example.test/auth/v1/token?grant_type=password");
  assert.deepEqual(ask.headers, { apikey: "ANON", authorization: "Bearer ANON", "content-type": "application/json" });
  assert.deepEqual(ask.body, { email: EMAIL, password: PASSWORD });
  assert.ok(ask.signal, "시간 제한이 걸려 있다");

  assert.equal(leave.method, "POST");
  assert.equal(leave.url, "https://project.example.test/auth/v1/logout?scope=local", "이 로그인 하나만 닫는다 (다른 기기의 로그인은 그대로)");
  assert.deepEqual(leave.headers, { apikey: "ANON", authorization: `Bearer ${TOKEN}` });
  assert.equal(leave.body, null);
  assert.ok(leave.signal);

  // 서버 주소 끝에 빗금이 있어도 같은 주소로 보낸다
  const slashed = setupCheck((call) => (call.path === "/auth/v1/token" ? jsonResponse(200, sessionBody()) : new Response(null, { status: 204 })), { url: "https://project.example.test//" });
  assert.equal(await slashed.check(EMAIL, PASSWORD), "ok");
  assert.deepEqual(slashed.calls.map((call) => call.url), ["https://project.example.test/auth/v1/token?grant_type=password", "https://project.example.test/auth/v1/logout?scope=local"]);
});

test("계정 확인: 로그인을 닫지 못해도(거절, 연결 끊김, 답 없음) 결과는 'ok' 이고 오래 붙잡히지 않는다", async () => {
  const leaveWith = [
    () => jsonResponse(401, { code: 401, error_code: "no_authorization", msg: "This endpoint requires a Bearer token" }),
    () => jsonResponse(500, { message: "boom" }),
    () => Promise.reject(new TypeError("Failed to fetch")),
    () => {
      throw new Error("통신 함수가 바로 오류를 냈다");
    },
    neverAnswers,
  ];
  for (const respond of leaveWith) {
    const { calls, check } = setupCheck((call) => (call.path === "/auth/v1/token" ? jsonResponse(200, sessionBody()) : respond(call)), { timeoutMs: 80 });
    const started = Date.now();
    assert.equal(await check(EMAIL, PASSWORD), "ok");
    assert.ok(Date.now() - started < 1500, "닫는 요청에도 시간 제한이 있다");
    assert.equal(calls.length, 2);
    assert.equal(calls[1].path, "/auth/v1/logout");
  }
});

test("계정 확인: 비밀번호가 틀리면 'wrong', 너무 자주 물으면 'limited'. 이때는 닫을 로그인이 없다", async () => {
  const wrong = setupCheck(() => jsonResponse(400, { code: 400, error_code: "invalid_credentials", msg: "Invalid login credentials" }));
  assert.equal(await wrong.check(EMAIL, "틀린 비밀번호"), "wrong");
  assert.deepEqual(wrong.calls.map((call) => call.path), ["/auth/v1/token"]);
  assert.deepEqual(wrong.calls[0].body, { email: EMAIL, password: "틀린 비밀번호" });

  const limited = setupCheck(() => jsonResponse(429, { code: 429, error_code: "over_request_rate_limit", msg: "Request rate limit reached" }));
  assert.equal(await limited.check(EMAIL, PASSWORD), "limited");
  assert.equal(limited.calls.length, 1);

  // 몸통이 없거나 JSON 이 아니어도 답의 번호만 본다
  assert.equal(await setupCheck(() => new Response("Bad Request", { status: 400 })).check(EMAIL, PASSWORD), "wrong");
  assert.equal(await setupCheck(() => new Response(null, { status: 429 })).check(EMAIL, PASSWORD), "limited");
});

test("계정 확인: 서버에 닿지 못했거나 답이 없으면 '연결 문제'로 알린다 (틀렸다고 하지 않는다)", async () => {
  const isNetwork = (error) => {
    assert.ok(error instanceof RemoteError);
    assert.equal(error.kind, "network");
    assert.equal(error.message, "서버에 연결하지 못했습니다");
    assertHides(error, PASSWORD);
    return true;
  };
  const down = setupCheck(() => Promise.reject(new TypeError("Failed to fetch")));
  await assert.rejects(down.check(EMAIL, PASSWORD), isNetwork);
  assert.equal(down.calls.length, 1, "다시 해 보지 않는다");

  // 통신 함수가 바로 오류를 내도, 그 오류의 글에 요청 내용이 들어 있어도 그대로 넘기지 않는다
  const rude = setupCheck((call) => {
    throw new Error(`could not send ${JSON.stringify(call.body)}`);
  });
  await assert.rejects(rude.check(EMAIL, PASSWORD), isNetwork);
  // 통신 함수가 아예 없는 환경
  await assert.rejects(createAccountCheck({ url: "https://project.example.test", anonKey: "ANON", fetch: null })(EMAIL, PASSWORD), isNetwork);

  // 답이 없으면 정해진 시간 뒤에 끊는다
  const silent = setupCheck(neverAnswers, { timeoutMs: 60 });
  const started = Date.now();
  await assert.rejects(silent.check(EMAIL, PASSWORD), isNetwork);
  const took = Date.now() - started;
  assert.ok(took >= 50 && took < 1500, `정해진 시간쯤에 끊어야 한다 (${took}ms)`);
  assert.equal(silent.calls.length, 1);

  // 답의 머리만 오고 몸통이 오다 끊겨도 연결 문제다
  const half = setupCheck(
    (call) => ({
      status: 200,
      json: () => new Promise((resolve, reject) => call.signal.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")))),
    }),
    { timeoutMs: 60 },
  );
  await assert.rejects(half.check(EMAIL, PASSWORD), isNetwork);
  assert.equal(half.calls.length, 1, "받지 못한 로그인은 닫을 것도 없다");
});

test("계정 확인: 그 밖의 답은 '서버 문제'로 알린다", async () => {
  const answers = [
    () => jsonResponse(500, { message: "Internal Server Error" }),
    () => jsonResponse(503, { message: "upstream" }),
    () => jsonResponse(401, { message: "Invalid API key" }),
    () => jsonResponse(403, { message: "forbidden" }),
    () => jsonResponse(404, { message: "not found" }),
    () => jsonResponse(422, { error_code: "validation_failed" }),
    () => jsonResponse(201, sessionBody()),
    // 200 인데 로그인 정보가 아니다 (중간의 다른 장치가 답한 경우 등)
    () => jsonResponse(200, {}),
    () => jsonResponse(200, { access_token: "" }),
    () => jsonResponse(200, { access_token: 12345 }),
    () => jsonResponse(200, null),
    () => new Response("<html>로그인하세요</html>", { status: 200, headers: { "content-type": "text/html" } }),
  ];
  for (const [index, respond] of answers.entries()) {
    const { calls, check } = setupCheck(respond);
    await assert.rejects(check(EMAIL, PASSWORD), (error) => {
      assert.ok(error instanceof RemoteError, `경우 ${index}`);
      assert.equal(error.kind, "server", `경우 ${index}`);
      assert.equal(error.message, "서버에 문제가 생겼습니다");
      assertHides(error, PASSWORD);
      return true;
    });
    assert.equal(calls.length, 1, "로그인 정보를 받지 못했으면 닫는 요청도 보내지 않는다");
  }
  const failed = await setupCheck(() => jsonResponse(503, {})).check(EMAIL, PASSWORD).catch((error) => error);
  assert.equal(failed.status, 503, "답의 번호는 남긴다");
});

test("계정 확인: 비밀번호는 요청의 몸통에만 있고, 어떤 오류에도 기록에도 남지 않는다", async () => {
  const outcomes = [];
  const lines = await withConsole(async () => {
    const cases = [
      (call) => (call.path === "/auth/v1/token" ? jsonResponse(200, sessionBody()) : new Response(null, { status: 204 })),
      (call) => (call.path === "/auth/v1/token" ? jsonResponse(200, sessionBody()) : Promise.reject(new TypeError(`Failed to fetch ${PASSWORD}`))),
      () => jsonResponse(400, { msg: "Invalid login credentials", echoed: PASSWORD }),
      () => jsonResponse(429, { msg: PASSWORD }),
      () => jsonResponse(500, { message: PASSWORD }),
      () => jsonResponse(200, { note: PASSWORD }),
      () => Promise.reject(new TypeError(`Failed to fetch ${PASSWORD}`)),
      (call) => {
        throw new Error(JSON.stringify(call.body));
      },
    ];
    for (const respond of cases) {
      const { calls, check } = setupCheck(respond);
      try {
        outcomes.push(await check(EMAIL, PASSWORD));
      } catch (error) {
        outcomes.push(error.kind);
        assertHides(error, PASSWORD);
      }
      // 주소와 머리말에는 없다. 몸통에만 있다.
      for (const call of calls) {
        assert.ok(!call.url.includes(PASSWORD) && !call.url.includes(encodeURIComponent(PASSWORD)));
        assert.ok(!JSON.stringify(call.headers).includes(PASSWORD));
      }
      assert.equal(calls.filter((call) => JSON.stringify(call.body || {}).includes(PASSWORD)).length, 1, "비밀번호는 확인 요청 한 번에만 실린다");
    }
  });
  assert.deepEqual(outcomes, ["ok", "ok", "wrong", "limited", "server", "server", "network", "network"]);
  assert.deepEqual(lines, [], "아무것도 기록하지 않는다");
});

test("계정 확인: 브라우저 시험용 서버(로그인 통로 흉내)와 실제 통신으로도 같은 답이 나온다", async (t) => {
  const server = await startServer({ pool: null, users: [{ id: ME, email: EMAIL, password: PASSWORD }] });
  t.after(() => server.close());
  const check = createAccountCheck({ url: server.url, anonKey: server.anonKey, timeoutMs: 5000 });
  const authCalls = () => server.state.log.filter((line) => line.includes("/auth/v1/"));

  assert.equal(await check(EMAIL, PASSWORD), "ok");
  assert.deepEqual(authCalls(), ["POST /auth/v1/token?grant_type=password", "POST /auth/v1/logout?scope=local"]);

  server.state.log.length = 0;
  assert.equal(await check(EMAIL, PASSWORD + "x"), "wrong");
  assert.equal(await check("someone-else@example.com", PASSWORD), "wrong");
  assert.equal(await check(EMAIL, ""), "wrong");
  assert.deepEqual(authCalls(), Array(3).fill("POST /auth/v1/token?grant_type=password"), "틀렸을 때는 닫을 로그인이 없다");

  // 로그인 통로에 닿지 못하면 연결 문제
  server.state.auth = "down";
  await assert.rejects(check(EMAIL, PASSWORD), (error) => {
    assert.ok(error instanceof RemoteError);
    assert.equal(error.kind, "network");
    assertHides(error, PASSWORD);
    return true;
  });
});
