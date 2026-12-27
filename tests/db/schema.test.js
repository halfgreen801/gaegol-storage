// supabase/schema.sql 을 실제 PostgreSQL 에 넣고 확인한다:
// 여러 번 실행해도 되는지, 남의 줄을 못 보는지, 번호와 '나중 수정 우선' 규칙이 맞는지.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { asAnon, asUser, createTestDatabase } from "../support/db.js";
import { handleRest } from "../support/mini-postgrest.js";

const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const T0 = Date.UTC(2026, 0, 2, 9, 0, 0);
const iso = (ms) => new Date(ms).toISOString();

let db;
let serial = 0;
const newId = () => `aaaaaaaa-0000-4000-8000-${String((serial += 1)).padStart(12, "0")}`;

function row(patch = {}) {
  return {
    id: newId(),
    url: "https://example.com/a",
    title: "제목",
    note: "",
    folder: "",
    tags: [],
    is_reading: false,
    reading_at: null,
    source: "web",
    created_at: iso(T0),
    edited_at: iso(T0),
    deleted_at: null,
    ...patch,
  };
}

/** 앱이 올릴 때와 같은 요청 */
async function push(userId, rows) {
  const params = new URLSearchParams({ on_conflict: "id", select: "id,rev,edited_at,updated_at" });
  const result = await handleRest(db.pool, {
    method: "POST",
    path: "/storage_items",
    params,
    prefer: "resolution=merge-duplicates,return=representation",
    body: rows,
    claims: userId ? { role: "authenticated", sub: userId } : { role: "anon" },
  });
  return result.text === undefined ? result : { status: result.status, rows: JSON.parse(result.text) };
}

/** 앱이 받을 때와 같은 요청 */
async function pull(userId, afterRev = 0, limit = 500) {
  const params = new URLSearchParams({ select: "*", rev: `gt.${afterRev}`, order: "rev.asc", limit: String(limit) });
  const result = await handleRest(db.pool, {
    method: "GET",
    path: "/storage_items",
    params,
    claims: userId ? { role: "authenticated", sub: userId } : { role: "anon" },
  });
  return result.text === undefined ? result : { status: result.status, rows: JSON.parse(result.text) };
}

before(async () => {
  db = await createTestDatabase({ withSchema: false });
  await db.addUser(ALICE, "alice@example.com");
  await db.addUser(BOB, "bob@example.com");
});

after(async () => {
  await db.drop();
});

test("표가 없을 때는 '준비 안 됨'으로 답한다", async () => {
  const result = await pull(ALICE);
  assert.equal(result.status, 404);
  assert.equal(result.body.code, "PGRST205");
});

test("SQL 을 여러 번 실행해도 같은 결과가 나온다", async () => {
  const first = await db.applySchema();
  assert.deepEqual(first, { "개골저장소 데이터베이스": "준비 완료" });
  await push(ALICE, [row({ title: "다시 실행해도 남아 있어야 하는 글" })]);
  const second = await db.applySchema();
  assert.deepEqual(second, { "개골저장소 데이터베이스": "준비 완료" });
  const { rows } = await pull(ALICE);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, "다시 실행해도 남아 있어야 하는 글");
  const policies = await db.pool.query("select count(*)::int as n from pg_policies where tablename = 'storage_items'");
  assert.equal(policies.rows[0].n, 4);
});

test("로그인하지 않으면 읽지도 쓰지도 못한다", async () => {
  const read = await pull(null);
  assert.equal(read.status, 401);
  assert.equal(read.body.code, "42501");
  const write = await push(null, [row()]);
  assert.equal(write.status, 401);
  await assert.rejects(asAnon(db.pool, (c) => c.query("select nextval('public.storage_items_rev_seq')")), /permission denied/);
});

test("남의 줄은 보지도, 고치지도, 지우지도, 가로채지도 못한다", async () => {
  const mine = row({ title: "앨리스의 글" });
  const pushed = await push(ALICE, [mine]);
  assert.equal(pushed.status, 201);

  const seen = await pull(BOB);
  assert.ok(!seen.rows.some((r) => r.id === mine.id));

  const stolen = await push(BOB, [{ ...mine, title: "밥이 덮어씀", edited_at: iso(T0 + 9000) }]);
  assert.equal(stolen.status, 403);
  assert.equal(stolen.body.code, "42501");

  const updated = await asUser(db.pool, BOB, (c) => c.query("update public.storage_items set title = 'x' where id = $1", [mine.id]));
  assert.equal(updated.rowCount, 0);
  const removed = await asUser(db.pool, BOB, (c) => c.query("delete from public.storage_items where id = $1", [mine.id]));
  assert.equal(removed.rowCount, 0);

  await assert.rejects(
    asUser(db.pool, BOB, (c) => c.query("insert into public.storage_items (id, user_id, url) values ($1, $2, 'https://x.example/')", [newId(), ALICE])),
    /row-level security/,
  );

  const still = (await pull(ALICE)).rows.find((r) => r.id === mine.id);
  assert.equal(still.title, "앨리스의 글");
  assert.equal(still.user_id, ALICE);
});

test("주인을 다른 사람으로 바꿀 수 없다", async () => {
  const mine = row();
  await push(ALICE, [mine]);
  await asUser(db.pool, ALICE, (c) => c.query("update public.storage_items set user_id = $2, edited_at = $3 where id = $1", [mine.id, BOB, iso(T0 + 1000)]));
  const owner = await db.pool.query("select user_id from public.storage_items where id = $1", [mine.id]);
  assert.equal(owner.rows[0].user_id, ALICE);
});

test("저장할 때마다 번호가 커지고, 기기가 보낸 번호는 무시한다", async () => {
  const a = row();
  const b = row();
  const first = await push(ALICE, [a, b]);
  assert.equal(first.rows.length, 2);
  const [ra, rb] = first.rows;
  assert.ok(ra.rev > 0 && rb.rev > ra.rev);

  const second = await push(ALICE, [{ ...a, title: "고침", edited_at: iso(T0 + 1000) }]);
  assert.ok(second.rows[0].rev > rb.rev);

  // 번호를 직접 지정해도 서버가 다시 붙인다
  const forged = { ...row(), rev: 1, updated_at: "2000-01-01T00:00:00Z" };
  const result = await handleRest(db.pool, {
    method: "POST",
    path: "/storage_items",
    params: new URLSearchParams({ on_conflict: "id", select: "id,rev,updated_at" }),
    prefer: "resolution=merge-duplicates,return=representation",
    body: [forged],
    claims: { role: "authenticated", sub: ALICE },
  });
  const stored = JSON.parse(result.text)[0];
  assert.ok(stored.rev > second.rows[0].rev);
  assert.ok(Date.parse(stored.updated_at) > Date.UTC(2020, 0, 1));
});

test("번호 뒤로 바뀐 것만 번호 순서로 받는다", async () => {
  const before = (await pull(ALICE)).rows;
  const cursor = before[before.length - 1].rev;
  const a = row({ title: "새 글 1" });
  const b = row({ title: "새 글 2" });
  await push(ALICE, [a]);
  await push(ALICE, [b]);
  const next = await pull(ALICE, cursor);
  assert.deepEqual(next.rows.map((r) => r.title), ["새 글 1", "새 글 2"]);
  assert.equal((await pull(ALICE, cursor, 1)).rows.length, 1);
  assert.deepEqual((await pull(ALICE, next.rows[1].rev)).rows, []);
  // 태그와 날짜가 앱이 기대하는 모양으로 온다
  assert.deepEqual(next.rows[0].tags, []);
  assert.equal(Date.parse(next.rows[0].edited_at), T0);
  assert.equal(next.rows[0].deleted_at, null);
});

test("더 오래된 수정은 버리고, 같거나 더 나중 수정은 받는다", async () => {
  const item = row({ title: "처음", edited_at: iso(T0 + 5000) });
  await push(ALICE, [item]);

  const older = await push(ALICE, [{ ...item, title: "뒤늦게 온 옛 수정", edited_at: iso(T0 + 1000) }]);
  assert.equal(older.status, 201);
  assert.deepEqual(older.rows, [], "버린 줄은 답에 들어 있지 않다");

  const same = await push(ALICE, [{ ...item, title: "같은 시각 (다시 올림)" }]);
  assert.equal(same.rows.length, 1);

  const newer = await push(ALICE, [{ ...item, title: "더 나중 수정", edited_at: iso(T0 + 9000) }]);
  assert.equal(newer.rows.length, 1);

  const stored = (await pull(ALICE)).rows.find((r) => r.id === item.id);
  assert.equal(stored.title, "더 나중 수정");
  assert.equal(stored.rev, newer.rows[0].rev);
});

test("한 묶음 안에서 받는 줄과 버리는 줄이 섞여도 된다", async () => {
  const a = row({ edited_at: iso(T0 + 5000) });
  const b = row({ edited_at: iso(T0 + 5000) });
  await push(ALICE, [a, b]);
  const mixed = await push(ALICE, [
    { ...a, title: "옛 수정", edited_at: iso(T0 + 1000) },
    { ...b, title: "새 수정", edited_at: iso(T0 + 8000) },
    row({ title: "새 항목" }),
  ]);
  assert.equal(mixed.rows.length, 2);
  assert.ok(!mixed.rows.some((r) => r.id === a.id));
});

test("기기 시계가 5분 넘게 앞서 있으면 서버 시각으로 바로잡는다", async () => {
  const future = row({ edited_at: iso(Date.now() + 3 * 3600000) });
  const result = await push(ALICE, [future]);
  const stored = Date.parse(result.rows[0].edited_at);
  assert.ok(Math.abs(stored - Date.now()) < 60000);

  const slightly = row({ edited_at: iso(Date.now() + 60000) });
  const kept = await push(ALICE, [slightly]);
  assert.equal(Date.parse(kept.rows[0].edited_at), Date.parse(slightly.edited_at), "5분 이내는 그대로 둔다");

  // 바로잡힌 뒤에는, 정상 시계의 기기가 그 뒤에 고친 내용이 받아들여진다
  const later = await push(ALICE, [{ ...future, title: "정상 시계에서 고침", edited_at: iso(stored + 1) }]);
  assert.equal(later.rows.length, 1);
});

test("길이 한도를 넘거나 모양이 틀린 내용은 거절한다", async () => {
  const cases = [
    ["제목 301자", { title: "가".repeat(301) }],
    ["빈 주소", { url: "" }],
    ["주소 2049자", { url: "https://example.com/" + "a".repeat(2030) }],
    ["메모 5001자", { note: "가".repeat(5001) }],
    ["폴더 201자", { folder: "가".repeat(201) }],
    ["태그 21개", { tags: Array.from({ length: 21 }, (_, i) => `t${i}`) }],
    ["빈 태그 값", { tags: ["a", null] }],
  ];
  for (const [name, patch] of cases) {
    const result = await push(ALICE, [row(patch)]);
    assert.equal(result.status, 400, name);
    assert.equal(result.body.code, "23514", name);
  }
  const edge = await push(ALICE, [row({
    title: "가".repeat(300),
    note: "😀".repeat(5000),
    folder: "가".repeat(200),
    tags: Array.from({ length: 20 }, (_, i) => String(i).padStart(2, "0") + "가".repeat(48)),
    url: "https://example.com/" + "a".repeat(2028),
  })]);
  assert.equal(edge.status, 201, "한도와 꼭 같은 길이는 받는다");
  const bad = await push(ALICE, [row({ created_at: "엉터리 날짜" })]);
  assert.equal(bad.status, 400);
});

test("묶음에 거절되는 줄이 하나라도 있으면 묶음 전체가 저장되지 않는다", async () => {
  const good = row({ title: "멀쩡한 글" });
  const result = await push(ALICE, [good, row({ title: "가".repeat(301) })]);
  assert.equal(result.status, 400);
  assert.ok(!(await pull(ALICE)).rows.some((r) => r.id === good.id));
});

test("같은 사람의 저장은 한 줄로 서서, 번호 순서와 저장 순서가 같다", async () => {
  const first = await db.pool.connect();
  const second = await db.pool.connect();
  const setup = async (client) => {
    await client.query("begin");
    await client.query("set local role authenticated");
    await client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role: "authenticated", sub: ALICE })]);
  };
  try {
    await setup(first);
    await setup(second);
    const a = await first.query("insert into public.storage_items (id, url) values ($1, 'https://a.example/') returning rev", [newId()]);

    let secondDone = false;
    const pending = second
      .query("insert into public.storage_items (id, url) values ($1, 'https://b.example/') returning rev", [newId()])
      .then((r) => {
        secondDone = true;
        return r;
      });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(secondDone, false, "앞선 저장이 끝날 때까지 기다린다");

    // 그동안 다른 사람의 저장은 막히지 않는다
    await push(BOB, [row({ title: "밥의 글" })]);

    await first.query("commit");
    const b = await pending;
    await second.query("commit");
    assert.ok(Number(b.rows[0].rev) > Number(a.rows[0].rev));
  } finally {
    await first.query("rollback").catch(() => {});
    await second.query("rollback").catch(() => {});
    first.release();
    second.release();
  }
});

test("계정을 지우면 그 사람의 줄도 함께 지워진다", async () => {
  const CAROL = "33333333-3333-4333-8333-333333333333";
  await db.addUser(CAROL, "carol@example.com");
  await push(CAROL, [row()]);
  await db.pool.query("delete from auth.users where id = $1", [CAROL]);
  const left = await db.pool.query("select count(*)::int as n from public.storage_items where user_id = $1", [CAROL]);
  assert.equal(left.rows[0].n, 0);
});

test("시험용 통로는 앱이 쓰지 않는 요청 모양을 거절한다", async () => {
  const claims = { role: "authenticated", sub: ALICE };
  const get = (query) => handleRest(db.pool, { method: "GET", path: "/storage_items", params: new URLSearchParams(query), claims });
  assert.equal((await get({ title: "eq.x" })).status, 400);
  assert.equal((await get({ order: "rev.desc" })).status, 400);
  assert.equal((await get({ select: "id,no_such_column" })).status, 400);
  assert.equal((await handleRest(db.pool, { method: "GET", path: "/other_table", params: new URLSearchParams(), claims })).status, 404);
  const post = (params, prefer, body) => handleRest(db.pool, { method: "POST", path: "/storage_items", params: new URLSearchParams(params), prefer, body, claims });
  assert.equal((await post({}, "resolution=merge-duplicates", [row()])).status, 400);
  assert.equal((await post({ on_conflict: "id" }, "return=representation", [row()])).status, 400);
  assert.equal((await post({ on_conflict: "id" }, "resolution=merge-duplicates", [row(), { id: newId() }])).status, 400);
  assert.equal((await handleRest(db.pool, { method: "DELETE", path: "/storage_items", params: new URLSearchParams(), claims })).status, 405);
});
