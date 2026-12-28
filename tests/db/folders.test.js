// 폴더 목록 표(storage_folders)를 실제 PostgreSQL 에서 확인한다:
// 예전 SQL 만 실행해 둔 서버에 지금의 SQL 을 다시 실행해도 되는지, 남의 줄을 못 보는지,
// 번호와 '나중 수정 우선' 규칙이 항목 표와 같은지.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { asAnon, asUser, createTestDatabase } from "../support/db.js";
import { handleRest } from "../support/mini-postgrest.js";

const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const CAROL = "33333333-3333-4333-8333-333333333333";
const T0 = Date.UTC(2026, 0, 2, 9, 0, 0);
const iso = (ms) => new Date(ms).toISOString();

let db;
let serial = 0;
const newId = () => `ffffffff-0000-8000-8000-${String((serial += 1)).padStart(12, "0")}`;

const folder = (patch = {}) => ({
  id: newId(),
  path: "개발/웹",
  sort_order: null,
  created_at: iso(T0),
  edited_at: iso(T0),
  deleted_at: null,
  ...patch,
});

const item = (patch = {}) => ({
  id: newId(),
  url: "https://example.com/a",
  title: "제목",
  note: "",
  folder: "개발",
  tags: [],
  is_reading: false,
  reading_at: null,
  source: "web",
  created_at: iso(T0),
  edited_at: iso(T0),
  deleted_at: null,
  ...patch,
});

const claimsOf = (userId) => (userId ? { role: "authenticated", sub: userId } : { role: "anon" });
const answer = (result) => (result.text === undefined ? result : { status: result.status, rows: JSON.parse(result.text) });

/** 앱이 올릴 때와 같은 요청. 앱은 줄마다 주인을 적어 보낸다. */
async function push(table, userId, rows, { conflict = table === "storage_folders" ? "user_id,id" : "id", owner = userId } = {}) {
  const params = new URLSearchParams({ on_conflict: conflict, select: "id,rev,edited_at,updated_at" });
  const body = owner ? rows.map((row) => ({ ...row, user_id: owner })) : rows;
  return answer(
    await handleRest(db.pool, {
      method: "POST",
      path: "/" + table,
      params,
      prefer: "resolution=merge-duplicates,return=representation",
      body,
      claims: claimsOf(userId),
    }),
  );
}

/** 앱이 받을 때와 같은 요청 */
async function pull(table, userId, afterRev = 0) {
  const params = new URLSearchParams({ select: "*", rev: `gt.${afterRev}`, order: "rev.asc", limit: "500" });
  if (userId) params.set("user_id", `eq.${userId}`);
  return answer(await handleRest(db.pool, { method: "GET", path: "/" + table, params, claims: claimsOf(userId) }));
}

const pushFolders = (userId, rows, options) => push("storage_folders", userId, rows, options);
const pullFolders = (userId, afterRev) => pull("storage_folders", userId, afterRev);

before(async () => {
  // 앱 0.1 때의 SQL 만 실행해 둔 서버에서 시작한다
  db = await createTestDatabase({ withSchema: "v1" });
  await db.addUser(ALICE, "alice@example.com");
  await db.addUser(BOB, "bob@example.com");
  await db.addUser(CAROL, "carol@example.com");
});

after(async () => {
  await db.drop();
});

test("예전 SQL 만 실행한 서버: 폴더 표는 '준비 안 됨', 항목은 평소대로", async () => {
  const folders = await pullFolders(ALICE);
  assert.equal(folders.status, 404);
  assert.equal(folders.body.code, "PGRST205");
  const write = await pushFolders(ALICE, [folder()]);
  assert.equal(write.status, 404);
  assert.equal(write.body.code, "PGRST205");

  assert.equal((await push("storage_items", ALICE, [item({ title: "예전부터 있던 글" })])).status, 201);
  assert.equal((await pull("storage_items", ALICE)).rows.length, 1);
});

test("지금의 SQL 을 다시 실행하면 폴더 표가 생기고, 있던 항목은 그대로다", async () => {
  const before = (await pull("storage_items", ALICE)).rows;
  assert.deepEqual(await db.applySchema(), { "개골저장소 데이터베이스": "준비 완료" });
  assert.deepEqual((await pull("storage_items", ALICE)).rows, before, "내용과 번호가 그대로다");
  assert.deepEqual((await pullFolders(ALICE)).rows, []);

  // 한 번 더 실행해도 같다 (폴더 줄도 남는다)
  const kept = folder({ path: "다시 실행해도 남는 폴더", sort_order: 3 });
  assert.equal((await pushFolders(ALICE, [kept])).status, 201);
  assert.deepEqual(await db.applySchema(), { "개골저장소 데이터베이스": "준비 완료" });
  const rows = (await pullFolders(ALICE)).rows;
  assert.deepEqual(rows.map((row) => [row.id, row.path, row.sort_order, row.user_id]), [[kept.id, kept.path, 3, ALICE]]);
  assert.deepEqual((await pull("storage_items", ALICE)).rows, before);

  const policies = await db.pool.query(
    "select tablename, count(*)::int as n from pg_policies where schemaname = 'public' group by tablename order by tablename",
  );
  // 폴더 표에는 읽기·넣기·고치기 규칙 3개. 항목 표에는 예전 SQL 이 만든 지우기 규칙(쓰이지 않는다)과
  // 지식창고가 읽어 가는 함수를 위한 읽기 규칙이 하나씩 더 있다. 잠금 표에는 규칙 3개와, 그 함수가
  // 잠근 폴더를 알아보기 위한 읽기 규칙 하나. 열쇠 표에는 규칙이 없다 (함수만 드나든다).
  assert.deepEqual(policies.rows, [
    { tablename: "storage_folders", n: 3 },
    { tablename: "storage_items", n: 5 },
    { tablename: "storage_locks", n: 4 },
  ]);
  // 예전 SQL 이 주었던 '줄 지우기' 권한은 거둔다
  const canDelete = await db.pool.query(
    `select has_table_privilege('authenticated', 'public.storage_items', 'DELETE') as items,
            has_table_privilege('authenticated', 'public.storage_folders', 'DELETE') as folders`,
  );
  assert.deepEqual(canDelete.rows[0], { items: false, folders: false });
});

test("폴더 줄을 올리면 번호가 붙고, 그 번호는 항목과 한 줄로 이어진다", async () => {
  const first = await pushFolders(ALICE, [folder({ path: "가" }), folder({ path: "나" })]);
  assert.equal(first.status, 201);
  assert.equal(first.rows.length, 2);
  assert.ok(first.rows[1].rev > first.rows[0].rev);
  const written = await push("storage_items", ALICE, [item()]);
  assert.ok(written.rows[0].rev > first.rows[1].rev, "두 표가 같은 번호표를 쓴다");
  const later = await pushFolders(ALICE, [folder({ path: "다" })]);
  assert.ok(later.rows[0].rev > written.rows[0].rev);

  // 번호 뒤로 바뀐 것만 번호 순서로 받는다
  const newer = await pullFolders(ALICE, first.rows[1].rev);
  assert.deepEqual(newer.rows.map((row) => row.path), ["다"]);
  // 기기가 보낸 번호와 저장 시각은 무시한다
  const forged = await pushFolders(ALICE, [{ ...folder({ path: "라" }), rev: 1, updated_at: iso(0) }]);
  assert.ok(forged.rows[0].rev > later.rows[0].rev);
  assert.notEqual(forged.rows[0].updated_at, iso(0));
});

test("더 오래된 수정은 버리고, 더 나중 수정(지우기, 되살리기, 순서)은 받는다", async () => {
  const mine = folder({ path: "나중 수정 우선" });
  const made = await pushFolders(ALICE, [mine]);
  const removed = await pushFolders(ALICE, [{ ...mine, deleted_at: iso(T0 + 5000), edited_at: iso(T0 + 5000) }]);
  assert.equal(removed.rows.length, 1);
  assert.ok(removed.rows[0].rev > made.rows[0].rev);

  // 그보다 먼저 한 수정이 뒤늦게 도착하면 버린다 (답에 들어 있지 않다)
  const stale = await pushFolders(ALICE, [{ ...mine, sort_order: 4, edited_at: iso(T0 + 1000) }]);
  assert.equal(stale.status, 201);
  assert.deepEqual(stale.rows, []);
  let stored = (await pullFolders(ALICE)).rows.find((row) => row.id === mine.id);
  assert.equal(stored.deleted_at !== null, true);
  assert.equal(stored.sort_order, null);

  const revived = await pushFolders(ALICE, [{ ...mine, sort_order: 2, edited_at: iso(T0 + 9000) }]);
  assert.equal(revived.rows.length, 1);
  stored = (await pullFolders(ALICE)).rows.find((row) => row.id === mine.id);
  assert.deepEqual([stored.deleted_at, stored.sort_order], [null, 2]);

  // 기기 시계가 5분 넘게 앞서 있으면 서버 시각으로 바로잡는다
  const future = await pushFolders(ALICE, [folder({ path: "앞선 시계", edited_at: iso(Date.now() + 3600000) })]);
  assert.ok(Date.parse(future.rows[0].edited_at) < Date.now() + 60000);
});

test("앱이 저절로 만든 줄(가장 오래된 시각)은 사람이 한 결정을 덮지 못하고, 결정은 뒤늦게 도착해도 그 줄을 덮는다", async () => {
  const oldest = iso(0);
  // 한 기기가 줄이 없던 예전 폴더를 저절로 올렸다
  const auto = folder({ path: "예전부터 쓰던 폴더", created_at: iso(T0 + 7200000), edited_at: oldest });
  const adopted = await pushFolders(ALICE, [auto]);
  assert.equal(adopted.status, 201);
  assert.equal(adopted.rows.length, 1);
  assert.equal(adopted.rows[0].edited_at.slice(0, 19), "1970-01-01T00:00:00");

  // 다른 기기가 같은 폴더를 저절로 올려도 받아 준다 (같은 줄에 겹쳐 적힌다)
  const again = await pushFolders(ALICE, [auto]);
  assert.equal(again.rows.length, 1);
  assert.ok(again.rows[0].rev > adopted.rows[0].rev);

  // 그보다 두 시간 '전에' 다른 기기에서 정해 둔 순서가 뒤늦게 도착한다: 받아 준다
  const decided = await pushFolders(ALICE, [{ ...auto, sort_order: 2, edited_at: iso(T0) }]);
  assert.equal(decided.rows.length, 1);
  let stored = (await pullFolders(ALICE)).rows.find((row) => row.id === auto.id);
  assert.equal(stored.sort_order, 2);

  // 그 뒤에 또 다른 기기가 저절로 올리는 줄은 버린다 (정해 둔 순서가 남는다)
  const late = await pushFolders(ALICE, [auto]);
  assert.deepEqual(late.rows, []);
  stored = (await pullFolders(ALICE)).rows.find((row) => row.id === auto.id);
  assert.equal(stored.sort_order, 2);

  // 지운 결정도 마찬가지로 남는다
  const gone = folder({ path: "다른 기기에서 지운 폴더", edited_at: iso(T0), deleted_at: iso(T0) });
  await pushFolders(ALICE, [gone]);
  assert.deepEqual((await pushFolders(ALICE, [{ ...gone, edited_at: oldest, deleted_at: null }])).rows, []);
  stored = (await pullFolders(ALICE)).rows.find((row) => row.id === gone.id);
  assert.notEqual(stored.deleted_at, null);
});

test("로그인하지 않으면 읽지도 쓰지도 못하고, 필요 이상의 권한은 없다", async () => {
  const read = await pullFolders(null);
  assert.equal(read.status, 401);
  assert.equal(read.body.code, "42501");
  assert.equal((await pushFolders(null, [folder()], { owner: null })).status, 401);

  const granted = await db.pool.query(
    `select grantee, string_agg(privilege_type, ',' order by privilege_type) as privileges
       from information_schema.role_table_grants
      where table_schema = 'public' and table_name = 'storage_folders' and grantee in ('anon', 'authenticated', 'PUBLIC')
      group by grantee`,
  );
  assert.deepEqual(granted.rows, [{ grantee: "authenticated", privileges: "INSERT,SELECT,UPDATE" }]);
  await assert.rejects(asUser(db.pool, BOB, (c) => c.query("truncate public.storage_folders")), /permission denied/);
  // 본인 줄이라도 실제로 지우지는 못한다 ('지웠다'는 줄이 사라지면 다른 기기가 그 폴더를 되살린다)
  await assert.rejects(asUser(db.pool, BOB, (c) => c.query("delete from public.storage_folders where user_id = $1", [BOB])), /permission denied/);
  await assert.rejects(asAnon(db.pool, (c) => c.query("select 1 from public.storage_folders")), /permission denied/);
  const rls = await db.pool.query("select relrowsecurity, relforcerowsecurity from pg_class where oid = 'public.storage_folders'::regclass");
  assert.deepEqual(rls.rows[0], { relrowsecurity: true, relforcerowsecurity: true });
});

test("남의 폴더 줄은 보지도, 고치지도, 지우지도 못한다", async () => {
  const mine = folder({ path: "앨리스의 폴더" });
  await pushFolders(ALICE, [mine]);
  assert.ok(!(await pullFolders(BOB)).rows.some((row) => row.path === "앨리스의 폴더"));
  // user_id 조건 없이 물어도 본인 줄만 온다
  const everything = await asUser(db.pool, BOB, (c) => c.query("select count(*)::int as n from public.storage_folders where user_id <> $1", [BOB]));
  assert.equal(everything.rows[0].n, 0);

  const updated = await asUser(db.pool, BOB, (c) => c.query("update public.storage_folders set path = 'x' where id = $1", [mine.id]));
  assert.equal(updated.rowCount, 0);
  await assert.rejects(asUser(db.pool, BOB, (c) => c.query("delete from public.storage_folders where id = $1", [mine.id])), /permission denied/);
  assert.ok((await pullFolders(ALICE)).rows.some((row) => row.id === mine.id));

  // 주인을 남으로 적어 올리면 거절한다
  const forged = await pushFolders(BOB, [folder({ path: "남의 이름으로" })], { owner: ALICE });
  assert.equal(forged.status, 403);
  assert.equal(forged.body.code, "42501");
  await assert.rejects(
    asUser(db.pool, BOB, (c) => c.query("insert into public.storage_folders (id, user_id, path) values ($1, $2, 'x')", [newId(), ALICE])),
    /row-level security/,
  );
});

test("다른 계정이 같은 식별자를 먼저 차지해도 서로 방해하지 못한다", async () => {
  // 폴더 줄의 식별자는 사용자와 경로에서 계산하므로 추측할 수 있다. 밥이 앨리스의 식별자로 줄을 먼저 만든다.
  const id = newId();
  const squat = await pushFolders(BOB, [folder({ id, path: "밥이 차지한 줄", edited_at: iso(T0 + 99000) })]);
  assert.equal(squat.status, 201);

  const mine = await pushFolders(ALICE, [folder({ id, path: "앨리스의 폴더 2" })]);
  assert.equal(mine.status, 201, "앨리스의 줄은 밥의 줄과 따로 저장된다");
  assert.equal(mine.rows.length, 1);
  const again = await pushFolders(ALICE, [folder({ id, path: "앨리스의 폴더 2", sort_order: 1, edited_at: iso(T0 + 1000) })]);
  assert.equal(again.rows.length, 1, "밥의 줄이 더 나중 수정이어도 앨리스의 줄에는 영향이 없다");

  const alice = (await pullFolders(ALICE)).rows.filter((row) => row.id === id);
  const bob = (await pullFolders(BOB)).rows.filter((row) => row.id === id);
  assert.deepEqual(alice.map((row) => [row.path, row.sort_order, row.user_id]), [["앨리스의 폴더 2", 1, ALICE]]);
  assert.deepEqual(bob.map((row) => [row.path, row.user_id]), [["밥이 차지한 줄", BOB]]);
});

test("줄의 주인과 식별자는 바꿀 수 없다", async () => {
  const mine = folder({ path: "그대로인 폴더" });
  await pushFolders(ALICE, [mine]);
  const other = newId();
  await asUser(db.pool, ALICE, (c) =>
    c.query("update public.storage_folders set id = $2, edited_at = now() where id = $1", [mine.id, other]),
  );
  const rows = (await pullFolders(ALICE)).rows;
  assert.ok(rows.some((row) => row.id === mine.id));
  assert.ok(!rows.some((row) => row.id === other));
  // 주인을 바꾸려 해도 그대로다 (바꾼 값은 무시된다)
  await asUser(db.pool, ALICE, (c) =>
    c.query("update public.storage_folders set user_id = $2, edited_at = now() where id = $1", [mine.id, BOB]),
  );
  assert.ok((await pullFolders(ALICE)).rows.some((row) => row.id === mine.id));
  assert.ok(!(await pullFolders(BOB)).rows.some((row) => row.id === mine.id));
});

test("모양이 틀린 폴더 줄은 거절한다", async () => {
  const bad = [
    { path: "" },
    { path: "가".repeat(201) },
    { path: "/앞에 빗금" },
    { path: "뒤에 빗금/" },
    { path: "빈//단계" },
    { sort_order: -1 },
    { sort_order: 100001 },
  ];
  for (const patch of bad) {
    const result = await pushFolders(ALICE, [folder(patch)]);
    assert.equal(result.status, 400, JSON.stringify(patch));
    assert.equal(result.body.code, "23514", JSON.stringify(patch));
  }
  // 한도에 꼭 맞는 것은 받는다 (글자 수로 센다)
  for (const patch of [{ path: "가".repeat(200) }, { path: "🐸".repeat(200) }, { sort_order: 0 }, { sort_order: 100000 }, { path: "한 단계" }]) {
    assert.equal((await pushFolders(ALICE, [folder(patch)])).status, 201, JSON.stringify(patch));
  }
  // 묶음에 거절되는 줄이 하나라도 있으면 묶음 전체가 저장되지 않는다
  const good = folder({ path: "함께 올린 멀쩡한 폴더" });
  assert.equal((await pushFolders(ALICE, [good, folder({ path: "" })])).status, 400);
  assert.ok(!(await pullFolders(ALICE)).rows.some((row) => row.id === good.id));
});

test("올릴 때 '같은 줄'은 (사용자, 식별자)로 가린다", async () => {
  // 식별자만으로는 가릴 수 없다 (그런 고유 규칙이 없다). 진짜 통로도 같은 오류로 거절한다.
  const wrong = await pushFolders(ALICE, [folder()], { conflict: "id" });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.code, "42P10");
  await assert.rejects(
    asUser(db.pool, ALICE, (c) => c.query("insert into public.storage_folders (id, path) values ($1, 'x') on conflict (id) do nothing", [newId()])),
    (error) => error.code === "42P10",
  );
  // 주인을 적지 않고 올려도 본인의 줄이 된다
  const mine = folder({ path: "주인을 적지 않은 줄" });
  const result = await pushFolders(ALICE, [mine], { owner: null });
  assert.equal(result.status, 201);
  assert.equal((await pullFolders(ALICE)).rows.find((row) => row.id === mine.id).user_id, ALICE);
});

test("계정을 지우면 그 사람의 폴더 줄도 함께 지워진다", async () => {
  await pushFolders(CAROL, [folder({ path: "캐럴의 폴더" })]);
  const count = () => db.pool.query("select count(*)::int as n from public.storage_folders where user_id = $1", [CAROL]);
  assert.equal((await count()).rows[0].n, 1);
  await db.pool.query("delete from auth.users where id = $1", [CAROL]);
  assert.equal((await count()).rows[0].n, 0);
});
