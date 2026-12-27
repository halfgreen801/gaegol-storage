// 서버와 주고받는 부분을, 앱이 실제로 쓰는 Supabase 라이브러리에 가짜 통신을 물려 확인한다.

import assert from "node:assert/strict";
import test from "node:test";

import { createFolderRemote, createRemote, createWikiRemote, toRemoteError } from "../../js/core/remote-supabase.js";
import { RemoteError } from "../../js/core/sync.js";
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
