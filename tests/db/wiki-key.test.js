// 지식창고 연결(열쇠 표와 함수들)을 실제 PostgreSQL 에서 확인한다:
// 열쇠로는 주인의 읽을거리만 읽을 수 있는지, 열쇠 표는 함수 말고는 아무도 못 드나드는지,
// 표를 만든 쪽이 '보호를 건너뛰는 자격'이 아니어도 되는지, SQL 이 스스로 하는 확인이 맞는지.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";

import pg from "pg";

import { newWikiKey, wikiKeyHash, WIKI_KEY_PATTERN } from "../../js/core/wiki-key.js";
import { ADMIN_URL, asAnon, asUser, createTestDatabase, SCHEMA_SQL } from "../support/db.js";
import { handleRest } from "../support/mini-postgrest.js";

const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const T0 = Date.UTC(2026, 0, 2, 9, 0, 0);
const iso = (ms) => new Date(ms).toISOString();
const READY = { "개골저장소 데이터베이스": "준비 완료" };

let db;
let serial = 0;
const newId = () => `cccccccc-0000-4000-8000-${String((serial += 1)).padStart(12, "0")}`;

const item = (patch = {}) => ({
  id: newId(),
  url: "https://example.com/a",
  title: "제목",
  note: "",
  folder: "",
  tags: [],
  is_reading: true,
  reading_at: iso(T0),
  source: "web",
  created_at: iso(T0),
  edited_at: iso(T0),
  deleted_at: null,
  ...patch,
});

const claimsOf = (userId) => (userId ? { role: "authenticated", sub: userId } : { role: "anon" });

/** 앱이 올릴 때와 같은 요청 */
async function push(pool, userId, rows) {
  const params = new URLSearchParams({ on_conflict: "id", select: "id,rev,edited_at,updated_at" });
  const result = await handleRest(pool, {
    method: "POST",
    path: "/storage_items",
    params,
    prefer: "resolution=merge-duplicates,return=representation",
    body: rows.map((row) => ({ ...row, user_id: userId })),
    claims: claimsOf(userId),
  });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  return JSON.parse(result.text);
}

/** 앱이나 지식창고가 함수를 부를 때와 같은 요청 */
async function rpc(pool, userId, name, body = {}) {
  const result = await handleRest(pool, { method: "POST", path: "/rpc/" + name, params: new URLSearchParams(), body, claims: claimsOf(userId) });
  return result.text === undefined ? result : { status: result.status, data: JSON.parse(result.text) };
}

const queue = (pool, key, extra = {}) => rpc(pool, null, "storage_reading_queue", { wiki_key: key, ...extra });

/** 앱이 하는 것과 같이 열쇠를 만들어 지문을 서버에 적는다 */
async function makeKey(pool, userId) {
  const key = newWikiKey();
  const set = await rpc(pool, userId, "storage_wiki_key_set", { new_hash: await wikiKeyHash(key) });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  return key;
}

before(async () => {
  db = await createTestDatabase({ withSchema: false });
  await db.addUser(ALICE, "alice@example.com");
  await db.addUser(BOB, "bob@example.com");
});

after(async () => {
  await db.drop();
});

test("SQL 을 실행하기 전에는 함수가 '준비 안 됨'으로 답한다", async () => {
  for (const [who, name, body] of [
    [ALICE, "storage_wiki_key_info", {}],
    [ALICE, "storage_wiki_key_set", { new_hash: "0".repeat(64) }],
    [null, "storage_reading_queue", { wiki_key: "gwk_" + "a".repeat(43) }],
  ]) {
    const result = await rpc(db.pool, who, name, body);
    assert.equal(result.status, 404, name);
    assert.equal(result.body.code, "PGRST202", name);
  }
});

test("예전 SQL 만 실행해 둔 서버에 지금의 SQL 을 실행하면 지식창고 연결이 생기고, 있던 항목은 그대로다", async () => {
  const old = await createTestDatabase({ withSchema: "v1" });
  try {
    await old.addUser(ALICE, "alice@example.com");
    const kept = await push(old.pool, ALICE, [item({ title: "예전부터 있던 읽을거리" })]);
    assert.equal((await rpc(old.pool, ALICE, "storage_wiki_key_info")).status, 404);
    assert.deepEqual(await old.applySchema(), READY);
    const key = await makeKey(old.pool, ALICE);
    const got = await queue(old.pool, key);
    assert.deepEqual(got.data.map((row) => [row.id, row.title]), [[kept[0].id, "예전부터 있던 읽을거리"]]);
  } finally {
    await old.drop();
  }
});

test("열쇠가 없을 때: 정보는 빈 답, 어떤 열쇠도 맞지 않는다", async () => {
  assert.deepEqual(await db.applySchema(), READY);
  assert.deepEqual(await rpc(db.pool, ALICE, "storage_wiki_key_info"), { status: 200, data: [] });
  const result = await queue(db.pool, "gwk_" + "a".repeat(43));
  assert.equal(result.status, 403);
  assert.equal(result.body.code, "28000");
});

test("열쇠를 만들면 그 열쇠로 주인의 읽을거리만, 번호 순서로 읽는다", async () => {
  const mine = await push(db.pool, ALICE, [
    item({ title: "읽을거리 하나", note: "이유", folder: "개발/웹", tags: ["독서", "a b"], url: "https://example.com/1" }),
    item({ title: "읽을거리가 아닌 것", is_reading: false, reading_at: null }),
    item({ title: "지운 읽을거리", deleted_at: iso(T0 + 1000), edited_at: iso(T0 + 1000) }),
    item({ title: "읽을거리 둘", url: "https://example.com/2", reading_at: iso(T0 + 5000) }),
  ]);
  await push(db.pool, BOB, [item({ title: "남의 읽을거리" })]);

  const key = await makeKey(db.pool, ALICE);
  assert.match(key, WIKI_KEY_PATTERN);
  const got = await queue(db.pool, key);
  assert.equal(got.status, 200);
  assert.deepEqual(got.data.map((row) => row.title), ["읽을거리 하나", "읽을거리 둘"]);
  const first = got.data[0];
  assert.deepEqual(Object.keys(first).sort(), ["created_at", "folder", "id", "note", "reading_at", "rev", "tags", "title", "url"]);
  assert.equal(first.id, mine[0].id);
  assert.equal(first.url, "https://example.com/1");
  assert.equal(first.note, "이유");
  assert.equal(first.folder, "개발/웹");
  assert.deepEqual(first.tags, ["독서", "a b"]);
  assert.equal(new Date(first.reading_at).getTime(), T0);
  assert.equal(new Date(first.created_at).getTime(), T0);
  assert.equal(typeof first.rev, "number");
  assert.equal(first.rev, mine[0].rev);
  assert.ok(got.data[0].rev < got.data[1].rev, "번호 순서");

  // 로그인한 사람이 내도 같다 (열쇠가 주인을 정한다. 낸 사람이 누구인지는 상관없다)
  const asBob = await rpc(db.pool, BOB, "storage_reading_queue", { wiki_key: key });
  assert.deepEqual(asBob.data.map((row) => row.title), ["읽을거리 하나", "읽을거리 둘"]);
});

test("after_rev 뒤의 것만, max_rows 개까지 (1개 이상 500개 이하로 맞춘다)", async () => {
  const key = await makeKey(db.pool, ALICE);
  const all = (await queue(db.pool, key)).data;
  assert.equal(all.length, 2);
  assert.deepEqual((await queue(db.pool, key, { after_rev: all[0].rev })).data.map((row) => row.id), [all[1].id]);
  assert.deepEqual((await queue(db.pool, key, { after_rev: all[1].rev })).data, []);
  assert.deepEqual((await queue(db.pool, key, { max_rows: 1 })).data.map((row) => row.id), [all[0].id]);
  assert.equal((await queue(db.pool, key, { max_rows: 0 })).data.length, 1, "0 이하는 1로");
  assert.equal((await queue(db.pool, key, { max_rows: -5 })).data.length, 1);
  assert.equal((await queue(db.pool, key, { max_rows: null, after_rev: null })).data.length, 2, "비우면 기본값");

  // 많을 때: 한 번에 500개를 넘지 않고, 이어 받으면 빠짐없이 한 번씩 받는다
  await db.addUser("44444444-4444-4444-8444-444444444444", "many@example.com");
  const MANY = "44444444-4444-4444-8444-444444444444";
  const rows = Array.from({ length: 520 }, (_, n) => item({ title: `글 ${n}`, url: `https://example.com/many/${n}` }));
  await push(db.pool, MANY, rows);
  const manyKey = await makeKey(db.pool, MANY);
  const page1 = (await queue(db.pool, manyKey, { max_rows: 100000 })).data;
  assert.equal(page1.length, 500);
  const page2 = (await queue(db.pool, manyKey, { max_rows: 100000, after_rev: page1.at(-1).rev })).data;
  assert.equal(page2.length, 20);
  assert.equal(new Set([...page1, ...page2].map((row) => row.id)).size, 520);
});

test("맞지 않는 열쇠는 이유를 알려 주지 않고 거절한다", async () => {
  const key = await makeKey(db.pool, ALICE);
  for (const bad of [key + "x", key.slice(0, -1), key.toUpperCase(), "", "gwk_", "a".repeat(19), "a".repeat(201), "a".repeat(5000), " " + key, null]) {
    const result = await queue(db.pool, bad);
    assert.equal(result.status, 403, String(bad).slice(0, 30));
    assert.equal(result.body.code, "28000");
    assert.equal(result.body.message, "열쇠가 맞지 않습니다", "모든 경우에 같은 글");
  }
  // 지문을 열쇠 자리에 내도 안 된다 (서버에 적힌 값을 알아도 쓸 수 없다)
  assert.equal((await queue(db.pool, await wikiKeyHash(key))).status, 403);
  // 값 이름이 틀리면 그런 함수가 없다고 답한다
  assert.equal((await rpc(db.pool, null, "storage_reading_queue", { key })).status, 404);
  assert.equal((await rpc(db.pool, null, "storage_reading_queue", {})).status, 404);
});

test("새 열쇠로 바꾸면 예전 열쇠는 바로 못 쓰고, 지우면 아무 열쇠도 못 쓴다", async () => {
  const first = await makeKey(db.pool, ALICE);
  assert.equal((await queue(db.pool, first)).status, 200);
  const second = await makeKey(db.pool, ALICE);
  assert.notEqual(first, second);
  assert.equal((await queue(db.pool, first)).status, 403);
  assert.equal((await queue(db.pool, second)).status, 200);
  const rows = await db.pool.query("select count(*)::int as n from public.storage_wiki_keys where user_id = $1", [ALICE]);
  assert.equal(rows.rows[0].n, 1, "사람마다 열쇠는 하나");

  const bobKey = await makeKey(db.pool, BOB);
  assert.deepEqual(await rpc(db.pool, ALICE, "storage_wiki_key_clear"), { status: 200, data: true });
  assert.equal((await queue(db.pool, second)).status, 403);
  assert.equal((await queue(db.pool, bobKey)).status, 200, "남의 열쇠는 지워지지 않는다");
  assert.deepEqual(await rpc(db.pool, BOB, "storage_wiki_key_clear"), { status: 200, data: true });
  assert.deepEqual(await rpc(db.pool, ALICE, "storage_wiki_key_info"), { status: 200, data: [] });
  assert.deepEqual(await rpc(db.pool, ALICE, "storage_wiki_key_clear"), { status: 200, data: false }, "없는 것을 지우면 거짓");
});

test("정보에는 만든 때와 마지막으로 쓰인 때가 나오고, 열쇠나 지문은 나오지 않는다", async () => {
  const before = Date.now() - 2000;
  const key = await makeKey(db.pool, ALICE);
  let info = (await rpc(db.pool, ALICE, "storage_wiki_key_info")).data;
  assert.equal(info.length, 1);
  assert.deepEqual(Object.keys(info[0]).sort(), ["created_at", "last_used_at"]);
  assert.ok(new Date(info[0].created_at).getTime() >= before);
  assert.equal(info[0].last_used_at, null);

  // 틀린 열쇠로는 '쓰인 때'가 바뀌지 않는다
  await queue(db.pool, key + "x");
  assert.equal((await rpc(db.pool, ALICE, "storage_wiki_key_info")).data[0].last_used_at, null);

  await queue(db.pool, key);
  info = (await rpc(db.pool, ALICE, "storage_wiki_key_info")).data;
  assert.ok(new Date(info[0].last_used_at).getTime() >= before);
  // 남의 정보는 보이지 않는다
  assert.deepEqual((await rpc(db.pool, BOB, "storage_wiki_key_info")).data, []);

  // 새 열쇠로 바꾸면 '쓰인 때'는 다시 비고 '만든 때'는 새로 적힌다
  const made = info[0].created_at;
  await makeKey(db.pool, ALICE);
  info = (await rpc(db.pool, ALICE, "storage_wiki_key_info")).data;
  assert.equal(info[0].last_used_at, null);
  assert.ok(new Date(info[0].created_at).getTime() >= new Date(made).getTime());
});

test("지문의 모양이 맞지 않으면 받지 않는다", async () => {
  for (const bad of ["", "abc", "g".repeat(64), "A".repeat(64), "0".repeat(63), "0".repeat(65), null]) {
    const result = await rpc(db.pool, ALICE, "storage_wiki_key_set", { new_hash: bad });
    assert.equal(result.status, 400, String(bad));
    assert.equal(result.body.code, "22023");
  }
});

test("남의 열쇠와 같은 지문은 적을 수 없다 (열쇠를 가로채지 못한다)", async () => {
  const key = await makeKey(db.pool, ALICE);
  const result = await rpc(db.pool, BOB, "storage_wiki_key_set", { new_hash: await wikiKeyHash(key) });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, "23505");
  assert.deepEqual((await queue(db.pool, key)).data.map((row) => row.title), ["읽을거리 하나", "읽을거리 둘"], "여전히 주인의 것만");
});

test("로그인하지 않으면 열쇠를 만들거나 지우거나 볼 수 없다", async () => {
  for (const [name, body] of [
    ["storage_wiki_key_info", {}],
    ["storage_wiki_key_set", { new_hash: "0".repeat(64) }],
    ["storage_wiki_key_clear", {}],
  ]) {
    const result = await rpc(db.pool, null, name, body);
    assert.equal(result.status, 401, name);
    assert.equal(result.body.code, "42501", name);
  }
});

test("열쇠 표는 앱 사용자도 방문자도 직접 읽거나 쓰지 못한다", async () => {
  await makeKey(db.pool, ALICE);
  const before = (await db.pool.query("select * from public.storage_wiki_keys order by user_id")).rows;
  assert.ok(before.some((row) => row.user_id === ALICE));
  const tries = [
    "select * from public.storage_wiki_keys",
    `insert into public.storage_wiki_keys (user_id, key_hash) values ('${BOB}', '${"1".repeat(64)}')`,
    `update public.storage_wiki_keys set key_hash = '${"2".repeat(64)}'`,
    "delete from public.storage_wiki_keys",
    "truncate public.storage_wiki_keys",
  ];
  for (const sql of tries) {
    await assert.rejects(asUser(db.pool, ALICE, (c) => c.query(sql)), { code: "42501" }, "로그인한 사용자: " + sql);
    await assert.rejects(asAnon(db.pool, (c) => c.query(sql)), { code: "42501" }, "방문자: " + sql);
  }
  const kept = (await db.pool.query("select * from public.storage_wiki_keys order by user_id")).rows;
  assert.deepEqual(kept, before, "아무것도 바뀌지 않았다");
});

test("열쇠로는 읽기만 된다: 항목을 고치거나 지우는 길이 없다", async () => {
  const key = await makeKey(db.pool, ALICE);
  const before = (await db.pool.query("select id, rev, title, deleted_at from public.storage_items where user_id = $1 order by id", [ALICE])).rows;
  await queue(db.pool, key);
  await queue(db.pool, key, { after_rev: 0, max_rows: 500 });
  const after = (await db.pool.query("select id, rev, title, deleted_at from public.storage_items where user_id = $1 order by id", [ALICE])).rows;
  assert.deepEqual(after, before, "읽어 가도 항목과 번호는 그대로");
  // 방문자 자격으로 직접 표를 읽는 길은 여전히 막혀 있다
  await assert.rejects(asAnon(db.pool, (c) => c.query("select * from public.storage_items")), { code: "42501" });
});

test("사용자가 없어지면 그 사람의 열쇠도 없어진다", async () => {
  const GONE = "55555555-5555-4555-8555-555555555555";
  await db.addUser(GONE, "gone@example.com");
  const key = await makeKey(db.pool, GONE);
  assert.equal((await queue(db.pool, key)).status, 200);
  await db.pool.query("delete from auth.users where id = $1", [GONE]);
  assert.equal((await queue(db.pool, key)).status, 403);
});

test("SQL 을 다시 실행해도 열쇠는 그대로 쓸 수 있고, 스스로 하는 확인이 임시 열쇠를 남기지 않는다", async () => {
  const key = await makeKey(db.pool, ALICE);
  await queue(db.pool, key);
  const before = (await db.pool.query("select * from public.storage_wiki_keys order by user_id")).rows;
  assert.ok(before.length >= 1);

  const client = await db.pool.connect();
  let verdict;
  try {
    const result = await client.query(await SCHEMA_SQL());
    assert.deepEqual(result.at(-1).rows[0], READY);
    verdict = (await client.query("select current_setting('gaegol_storage.wiki_selftest', true) as v")).rows[0].v;
    // 확인하느라 바꿨던 자격이 남아 있지 않다
    const who = (await client.query("select current_user = session_user as same, current_setting('request.jwt.claims', true) as claims")).rows[0];
    assert.equal(who.same, true);
    assert.ok(!who.claims, "로그인 정보 흉내가 남지 않는다");
  } finally {
    client.release();
  }
  assert.equal(verdict, "ok");

  const after = (await db.pool.query("select * from public.storage_wiki_keys order by user_id")).rows;
  assert.deepEqual(after, before, "열쇠 표가 그대로다 (임시 열쇠 없음, 쓰인 때도 그대로)");
  assert.equal((await queue(db.pool, key)).status, 200);
});

test("사용자가 한 명도 없으면 스스로 하는 확인은 건너뛰고, 준비 완료로 답한다", async () => {
  const empty = await createTestDatabase({ withSchema: false });
  try {
    const client = await empty.pool.connect();
    try {
      const result = await client.query(await SCHEMA_SQL());
      assert.deepEqual(result.at(-1).rows[0], READY);
      const verdict = (await client.query("select current_setting('gaegol_storage.wiki_selftest', true) as v")).rows[0].v;
      assert.equal(verdict, "skipped: 사용자가 없음");
    } finally {
      client.release();
    }
  } finally {
    await empty.drop();
  }
});

test("지식창고가 실제로 읽어 가지 못하는 상태면 '확인 필요'로 답한다", async () => {
  const broken = await createTestDatabase({ withSchema: false });
  try {
    await broken.addUser(ALICE, "alice@example.com");
    // 방문자 자격이 public 을 쓰지 못하게 해서, 열쇠를 내도 함수를 부를 수 없는 상태를 만든다
    // (PostgreSQL 은 public 을 모두에게 열어 두므로, 그것까지 거둬야 방문자가 막힌다)
    await broken.pool.query("revoke usage on schema public from public, anon");
    const status = (await broken.applySchema())["개골저장소 데이터베이스"];
    assert.match(status, /^확인 필요: 이 화면을 Claude에게 보여 주세요 \(지식창고 읽기 확인 — fail: 42501 /);
    // 고치고 다시 실행하면 준비 완료
    await broken.pool.query("grant usage on schema public to anon");
    assert.deepEqual(await broken.applySchema(), READY);
  } finally {
    await broken.drop();
  }
});

/**
 * Supabase 에서 SQL 을 실행하는 자격(postgres)은 최고 관리자가 아니다.
 * 시험용 데이터베이스의 기본 자격은 최고 관리자라 줄 단위 보호를 늘 건너뛰고 어떤 자격으로든 바꿀 수 있어서,
 * 그것만으로는 "표를 만든 쪽의 자격으로 실행되는 함수가 보호에 막혀 빈 답을 내는" 문제를 알아채지 못한다.
 * 그래서 최고 관리자도 아니고 보호를 건너뛰지도 못하는 자격으로 따로 접속해 SQL 을 실행해 본다.
 * member: 이 자격이 anon, authenticated 로 바꿔 볼 수 있는지 (Supabase 의 postgres 는 그렇다)
 */
async function withPlainOwner({ member }, work) {
  const plain = await createTestDatabase({ withSchema: false });
  const role = "gs_plain_" + randomBytes(5).toString("hex");
  const password = randomBytes(9).toString("hex");
  const ownerUrl = new URL(plain.url);
  ownerUrl.username = role;
  ownerUrl.password = password;

  /** 그 자격으로 접속해 SQL 전체를 실행하고, 결과 글과 스스로 한 확인의 판정을 돌려준다 */
  async function apply() {
    const client = new pg.Client({ connectionString: ownerUrl.href });
    await client.connect();
    try {
      const attrs = (await client.query("select session_user = current_user as same, rolsuper, rolbypassrls from pg_roles where rolname = current_user")).rows[0];
      assert.deepEqual(attrs, { same: true, rolsuper: false, rolbypassrls: false });
      const result = await client.query(await SCHEMA_SQL());
      const status = result.at(-1).rows[0]["개골저장소 데이터베이스"];
      const verdict = (await client.query("select current_setting('gaegol_storage.wiki_selftest', true) as v")).rows[0].v;
      return { status, verdict };
    } finally {
      await client.end();
    }
  }

  try {
    await plain.pool.query(`create role ${role} login nosuperuser nobypassrls password '${password}'`);
    await plain.pool.query(`grant usage, create on schema public to ${role}`);
    await plain.pool.query(`grant usage on schema auth to ${role}`);
    await plain.pool.query(`grant select, references on auth.users to ${role}`);
    await plain.pool.query(`grant execute on function auth.uid() to ${role}`);
    // Supabase 는 이 자격이 만드는 것에도 권한을 미리 준다
    for (const what of ["tables", "sequences", "functions"]) {
      await plain.pool.query(`alter default privileges for role ${role} in schema public grant all on ${what} to anon, authenticated`);
    }
    if (member) await plain.pool.query(`grant anon, authenticated to ${role}`);
    await plain.addUser(ALICE, "alice@example.com");
    await plain.addUser(BOB, "bob@example.com");

    const first = await apply();
    await work({ pool: plain.pool, role, ...first, applyAgain: apply });
  } finally {
    await plain.drop();
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    // 이름이 매번 달라서, 지우지 못해도 다음 시험에 영향이 없다
    await admin.query(`drop role if exists ${role}`).catch(() => {});
    await admin.end();
  }
}

test("보호를 건너뛰지 못하는 자격으로 SQL 을 실행해도, 열쇠로 읽을거리가 읽힌다", async () => {
  await withPlainOwner({ member: true }, async ({ pool, role, status, verdict, applyAgain }) => {
    assert.equal(status, "준비 완료");
    assert.equal(verdict, "ok", "읽을거리가 없어도 확인은 돈다");

    const mine = await push(pool, ALICE, [
      item({ title: "앨리스의 읽을거리 1", url: "https://example.com/p1" }),
      item({ title: "앨리스의 읽을거리 2", url: "https://example.com/p2" }),
      item({ title: "읽을거리 아님", is_reading: false, reading_at: null }),
    ]);
    await push(pool, BOB, [item({ title: "밥의 읽을거리" })]);
    assert.equal(mine.length, 3);

    const key = await makeKey(pool, ALICE);
    const got = await queue(pool, key);
    assert.equal(got.status, 200, JSON.stringify(got.body));
    assert.deepEqual(got.data.map((row) => row.title), ["앨리스의 읽을거리 1", "앨리스의 읽을거리 2"]);
    assert.ok((await rpc(pool, ALICE, "storage_wiki_key_info")).data[0].last_used_at, "쓰인 때도 적힌다");

    // 읽을거리가 있는 상태에서 다시 실행: 스스로 하는 확인이 실제 수를 견준다
    const again = await applyAgain();
    assert.equal(again.status, "준비 완료");
    assert.equal(again.verdict, "ok");
    assert.equal((await queue(pool, key)).status, 200, "다시 실행해도 열쇠는 그대로");

    // 지식창고용 읽기 규칙은 이 자격에만 열려 있다. 앱 사용자가 남의 줄을 보게 되지는 않는다.
    const policy = await pool.query("select roles::text[] as roles from pg_policies where policyname = 'storage_items_wiki_read'");
    assert.deepEqual(policy.rows[0].roles, [role]);
    const seenByBob = await asUser(pool, BOB, (c) => c.query("select title from public.storage_items order by title"));
    assert.deepEqual(seenByBob.rows.map((row) => row.title), ["밥의 읽을거리"]);
    await assert.rejects(asAnon(pool, (c) => c.query("select * from public.storage_items")), { code: "42501" });
    await assert.rejects(asUser(pool, BOB, (c) => c.query("select * from public.storage_wiki_keys")), { code: "42501" });

    // 함수가 오류 없이 "아무것도 못 읽는" 상태 (읽기 규칙이 막혀 있을 때): 스스로 하는 확인이 수가 다른 것을 알아챈다
    await pool.query("drop policy storage_items_wiki_read on public.storage_items");
    await pool.query(`create policy storage_items_wiki_read on public.storage_items for select to ${role} using (false)`);
    assert.deepEqual((await queue(pool, key)).data, [], "오류는 아니지만 빈 답");
    const blind = await applyAgain();
    assert.equal(blind.verdict, "fail: 읽을거리 2개 가운데 0개만 읽힘");
    assert.equal(blind.status, "확인 필요: 이 화면을 Claude에게 보여 주세요 (지식창고 읽기 확인 — fail: 읽을거리 2개 가운데 0개만 읽힘)");
  });
});

test("보호를 건너뛰지 못하는 자격으로 SQL 을 실행해도, 잠근 폴더의 읽을거리는 내주지 않는다", async () => {
  await withPlainOwner({ member: true }, async ({ pool, role, status, verdict, applyAgain }) => {
    assert.equal(status, "준비 완료");
    assert.equal(verdict, "ok");
    /** 앱이 잠금 줄을 올릴 때와 같은 요청 */
    const pushLocks = async (userId, rows) => {
      const result = await handleRest(pool, {
        method: "POST",
        path: "/storage_locks",
        params: new URLSearchParams({ on_conflict: "user_id,id", select: "id,rev,edited_at,updated_at" }),
        prefer: "resolution=merge-duplicates,return=representation",
        body: rows.map((row) => ({ ...row, user_id: userId })),
        claims: claimsOf(userId),
      });
      assert.equal(result.status, 201, JSON.stringify(result.body));
    };
    const lock = (path) => ({ id: newId(), kind: "folder", path, secret: "", created_at: iso(T0), edited_at: iso(T0), deleted_at: null });
    const blind = async (rule) => {
      await pool.query("drop policy storage_locks_wiki_read on public.storage_locks");
      await pool.query(`create policy storage_locks_wiki_read on public.storage_locks for select to ${role} using (${rule})`);
    };

    // 잠금 표의 읽기 규칙도 이 자격에만 열려 있다
    const policy = await pool.query("select roles::text[] as roles, cmd from pg_policies where policyname = 'storage_locks_wiki_read'");
    assert.deepEqual(policy.rows, [{ roles: [role], cmd: "SELECT" }]);

    // 함수가 잠금 줄을 보지 못하는 상태 (읽기 규칙이 막혀 있을 때). 오류 없이 잠근 폴더의 것까지 내주게 되므로,
    // 잠금이 아직 하나도 없는 처음 실행에서도 스스로 하는 확인이 알아채야 한다.
    await blind("false");
    const early = await applyAgain();
    assert.equal(early.verdict, "fail: 잠근 폴더의 읽을거리가 읽힘");
    assert.equal(early.status, "확인 필요: 이 화면을 Claude에게 보여 주세요 (지식창고 읽기 확인 — fail: 잠근 폴더의 읽을거리가 읽힘)");
    await blind("true");
    assert.deepEqual(await applyAgain(), { status: "준비 완료", verdict: "ok" });

    await push(pool, ALICE, [
      item({ title: "잠근 폴더의 글", folder: "개인", url: "https://example.com/l1" }),
      item({ title: "잠근 폴더 아래의 글", folder: "개인/사진", url: "https://example.com/l2" }),
      item({ title: "열린 글", folder: "공개", url: "https://example.com/l3" }),
    ]);
    await push(pool, BOB, [item({ title: "밥의 글", folder: "개인" })]);
    await pushLocks(ALICE, [lock("개인")]);
    const key = await makeKey(pool, ALICE);
    const bobKey = await makeKey(pool, BOB);
    assert.deepEqual((await queue(pool, key)).data.map((row) => row.title), ["열린 글"]);
    assert.deepEqual((await queue(pool, bobKey)).data.map((row) => row.title), ["밥의 글"], "남의 잠금은 내 것을 가리지 않는다");

    // 잠근 폴더에 읽을거리가 있는 상태에서 다시 실행: 그것을 빼고 센 수와 견준다
    const again = await applyAgain();
    assert.deepEqual(again, { status: "준비 완료", verdict: "ok" });
    assert.deepEqual((await queue(pool, key)).data.map((row) => row.title), ["열린 글"], "다시 실행해도 잠금은 그대로");
    const left = await pool.query("select (select count(*)::int from public.storage_locks) as locks, (select count(*)::int from public.storage_items) as items");
    assert.deepEqual(left.rows[0], { locks: 1, items: 4 }, "확인하느라 넣은 잠금과 읽을거리가 남지 않는다");

    // 앱 사용자는 여전히 남의 잠금을 보지 못한다
    const seenByBob = await asUser(pool, BOB, (c) => c.query("select count(*)::int as n from public.storage_locks"));
    assert.equal(seenByBob.rows[0].n, 0);
    await assert.rejects(asAnon(pool, (c) => c.query("select * from public.storage_locks")), { code: "42501" });

    // 읽기 규칙이 막히면 잠근 폴더의 글이 새고, 스스로 하는 확인이 그것을 알아챈다
    await blind("false");
    assert.deepEqual((await queue(pool, key)).data.map((row) => row.title), ["잠근 폴더의 글", "잠근 폴더 아래의 글", "열린 글"]);
    const leaking = await applyAgain();
    assert.equal(leaking.verdict, "fail: 잠근 폴더의 읽을거리가 읽힘");
    assert.match(leaking.status, /^확인 필요: /);
  });
});

test("자격을 바꿔 볼 수 없는 서버에서는 스스로 하는 확인을 건너뛰고, 준비 완료로 답한다", async () => {
  await withPlainOwner({ member: false }, async ({ pool, status, verdict }) => {
    assert.equal(verdict, "skipped: 자격을 바꿀 수 없음");
    assert.equal(status, "준비 완료");
    const key = await makeKey(pool, ALICE);
    assert.equal((await queue(pool, key)).status, 200, "확인만 건너뛸 뿐, 함수는 제대로 돈다");
    const kept = await pool.query("select count(*)::int as n from public.storage_wiki_keys");
    assert.equal(kept.rows[0].n, 1, "확인하다 만 임시 열쇠가 남지 않는다");
  });
});
