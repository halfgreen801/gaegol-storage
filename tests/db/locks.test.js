// 폴더 잠금 표(storage_locks)를 실제 PostgreSQL 에서 확인한다:
// 예전 SQL 만 실행해 둔 서버에 지금의 SQL 을 실행해도 되는지, 제약이 앱의 규칙과 같은지, 남의 줄을 못 보는지,
// 번호와 '나중 수정 우선' 규칙이 다른 표와 같은지, 그리고 잠근 폴더의 읽을거리를 지식창고에 내주지 않는지.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

import { createLock, findLockProblem, lockArea, lockFromRow, lockId, lockToRow, makeVerifier, pinOf } from "../../js/core/locks.js";
import { LOCK_COLUMNS } from "../../js/core/remote-supabase.js";
import { openStore } from "../../js/core/store.js";
import { newWikiKey, wikiKeyHash } from "../../js/core/wiki-key.js";
import { asAnon, asUser, createTestDatabase, SCHEMA_SQL } from "../support/db.js";
import { handleRest } from "../support/mini-postgrest.js";

globalThis.IDBKeyRange = IDBKeyRange;

const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const T0 = Date.UTC(2026, 0, 2, 9, 0, 0);
const iso = (ms) => new Date(ms).toISOString();
const READY = { "개골저장소 데이터베이스": "준비 완료" };
/** 모양이 맞는 확인값 (실제 잠금 번호의 것은 아니다) */
const SECRET = "pbkdf2-sha256:600000:" + "Ab0_-".repeat(4) + "Zz" + ":" + "b".repeat(43);

let db;
let serial = 0;
const newId = () => `eeeeeeee-0000-8000-8000-${String((serial += 1)).padStart(12, "0")}`;
let people = 0;
/** 시험마다 따로 쓰는 새 사용자 */
async function newUser() {
  people += 1;
  const id = `99999999-0000-4000-8000-${String(people).padStart(12, "0")}`;
  await db.addUser(id, `user${people}@example.com`);
  return id;
}

const lock = (patch = {}) => ({
  id: newId(),
  kind: "folder",
  path: "개인",
  secret: "",
  created_at: iso(T0),
  edited_at: iso(T0),
  deleted_at: null,
  ...patch,
});
const pin = (patch = {}) => lock({ kind: "pin", path: "", secret: SECRET, ...patch });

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
const answer = (result) => (result.text === undefined ? result : { status: result.status, rows: JSON.parse(result.text) });

/** 앱이 올릴 때와 같은 요청. 앱은 줄마다 주인을 적어 보낸다. */
async function push(table, userId, rows, { conflict = table === "storage_items" ? "id" : "user_id,id", owner = userId, pool = db.pool } = {}) {
  const params = new URLSearchParams({ on_conflict: conflict, select: "id,rev,edited_at,updated_at" });
  const body = owner ? rows.map((row) => ({ ...row, user_id: owner })) : rows;
  return answer(
    await handleRest(pool, {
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
async function pull(table, userId, afterRev = 0, { pool = db.pool, select = "*" } = {}) {
  const params = new URLSearchParams({ select, rev: `gt.${afterRev}`, order: "rev.asc", limit: "500" });
  if (userId) params.set("user_id", `eq.${userId}`);
  return answer(await handleRest(pool, { method: "GET", path: "/" + table, params, claims: claimsOf(userId) }));
}

const pushLocks = (userId, rows, options) => push("storage_locks", userId, rows, options);
const pullLocks = (userId, afterRev, options) => pull("storage_locks", userId, afterRev, options);
const pushItems = (userId, rows, options) => push("storage_items", userId, rows, options);

/** 앱이나 지식창고가 함수를 부를 때와 같은 요청 */
async function rpc(userId, name, body = {}, pool = db.pool) {
  const result = await handleRest(pool, { method: "POST", path: "/rpc/" + name, params: new URLSearchParams(), body, claims: claimsOf(userId) });
  return result.text === undefined ? result : { status: result.status, data: JSON.parse(result.text) };
}

/** 앱이 하는 것과 같이 지식창고 열쇠를 만들어 지문을 서버에 적는다 */
async function makeKey(userId, pool = db.pool) {
  const key = newWikiKey();
  const set = await rpc(userId, "storage_wiki_key_set", { new_hash: await wikiKeyHash(key) }, pool);
  assert.equal(set.status, 200, JSON.stringify(set.body));
  return key;
}

/** 지식창고가 그 열쇠로 받아 가는 읽을거리 (방문자 자격으로 부른다) */
async function queue(key, extra = {}, pool = db.pool) {
  const got = await rpc(null, "storage_reading_queue", { wiki_key: key, ...extra }, pool);
  assert.equal(got.status, 200, JSON.stringify(got.body));
  return got.data;
}

/** 폴더마다 읽을거리를 하나씩 넣는다. 제목은 폴더 글자 그대로 (빈 폴더는 '(폴더 없음)') */
async function addReading(userId, folders, pool = db.pool) {
  const rows = folders.map((folder, n) => item({ folder, title: folder || "(폴더 없음)", url: `https://example.com/r/${serial}-${n}` }));
  const result = await pushItems(userId, rows, { pool });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  return rows;
}

const titles = (rows) => rows.map((row) => row.title);

before(async () => {
  // 앱 0.1 때의 SQL 만 실행해 둔 서버에서 시작한다
  db = await createTestDatabase({ withSchema: "v1" });
  await db.addUser(ALICE, "alice@example.com");
  await db.addUser(BOB, "bob@example.com");
});

after(async () => {
  await db.drop();
});

// ------------------------------------------------------------ 표가 생기는 과정

test("예전 SQL 만 실행한 서버: 잠금 표는 '준비 안 됨', 항목은 평소대로", async () => {
  const locks = await pullLocks(ALICE);
  assert.equal(locks.status, 404);
  assert.equal(locks.body.code, "PGRST205");
  const write = await pushLocks(ALICE, [lock()]);
  assert.equal(write.status, 404);
  assert.equal(write.body.code, "PGRST205");

  assert.equal((await pushItems(ALICE, [item({ title: "예전부터 있던 글", folder: "개발" })])).status, 201);
  assert.equal((await pull("storage_items", ALICE)).rows.length, 1);
});

test("지금의 SQL 을 실행하면 잠금 표가 생기고, 있던 항목은 그대로다. 다시 실행해도 잠금 줄이 남는다", async () => {
  const before = (await pull("storage_items", ALICE)).rows;
  assert.deepEqual(await db.applySchema(), READY);
  assert.deepEqual((await pull("storage_items", ALICE)).rows, before, "내용과 번호가 그대로다");
  assert.deepEqual((await pullLocks(ALICE)).rows, []);

  const kept = [lock({ path: "다시 실행해도 남는 잠금" }), pin()];
  assert.equal((await pushLocks(ALICE, kept)).status, 201);
  const stored = (await pullLocks(ALICE)).rows;
  assert.deepEqual(await db.applySchema(), READY);
  assert.deepEqual(await db.applySchema(), READY);
  assert.deepEqual((await pullLocks(ALICE)).rows, stored, "잠금 줄과 번호가 그대로다");
  assert.deepEqual(stored.map((row) => [row.id, row.kind, row.path, row.secret, row.user_id]), [
    [kept[0].id, "folder", "다시 실행해도 남는 잠금", "", ALICE],
    [kept[1].id, "pin", "", SECRET, ALICE],
  ]);
  assert.deepEqual((await pull("storage_items", ALICE)).rows, before);

  // 표의 모양: 줄 단위 보호(주인에게도 강제), 저장할 때의 방아쇠, 번호로 찾아보기, (사용자, 식별자) 열쇠
  const shape = await db.pool.query(
    `select c.relrowsecurity, c.relforcerowsecurity,
            exists (select 1 from pg_trigger t where t.tgrelid = c.oid and t.tgname = 'storage_locks_before_write') as has_trigger,
            exists (select 1 from pg_indexes i where i.schemaname = 'public' and i.indexname = 'storage_locks_user_rev_idx') as has_index,
            (select pg_get_constraintdef(k.oid) from pg_constraint k where k.conrelid = c.oid and k.contype = 'p') as key
       from pg_class c where c.oid = 'public.storage_locks'::regclass`,
  );
  assert.deepEqual(shape.rows[0], { relrowsecurity: true, relforcerowsecurity: true, has_trigger: true, has_index: true, key: "PRIMARY KEY (user_id, id)" });

  const policies = await db.pool.query(
    "select policyname, cmd, roles::text[] as roles from pg_policies where schemaname = 'public' and tablename = 'storage_locks' order by policyname",
  );
  const owner = (await db.pool.query("select current_user as name")).rows[0].name;
  assert.deepEqual(policies.rows, [
    { policyname: "storage_locks_insert_own", cmd: "INSERT", roles: ["authenticated"] },
    { policyname: "storage_locks_select_own", cmd: "SELECT", roles: ["authenticated"] },
    { policyname: "storage_locks_update_own", cmd: "UPDATE", roles: ["authenticated"] },
    // 지식창고가 읽어 가는 함수가 잠근 폴더를 알아보기 위한 규칙. 표를 만든 쪽에만 열려 있고 읽기만 된다.
    { policyname: "storage_locks_wiki_read", cmd: "SELECT", roles: [owner] },
  ]);
});

// ------------------------------------------------------------ 주고받기 (번호, 나중 수정 우선)

test("잠금 줄을 올리면 번호가 붙고, 그 번호는 항목·폴더와 한 줄로 이어진다", async () => {
  const first = await pushLocks(ALICE, [lock({ path: "가" }), lock({ path: "나" })]);
  assert.equal(first.status, 201);
  assert.equal(first.rows.length, 2);
  assert.ok(first.rows[0].rev > 0);
  assert.ok(first.rows[1].rev > first.rows[0].rev);
  const written = await pushItems(ALICE, [item()]);
  assert.ok(written.rows[0].rev > first.rows[1].rev, "세 표가 같은 번호표를 쓴다");
  const folder = await push("storage_folders", ALICE, [{ id: newId(), path: "가", sort_order: null, created_at: iso(T0), edited_at: iso(T0), deleted_at: null }]);
  assert.ok(folder.rows[0].rev > written.rows[0].rev);
  const later = await pushLocks(ALICE, [lock({ path: "다" })]);
  assert.ok(later.rows[0].rev > folder.rows[0].rev);

  // 번호 뒤로 바뀐 것만 번호 순서로, 앱이 청하는 칸만 받는다
  const newer = await pullLocks(ALICE, first.rows[1].rev, { select: LOCK_COLUMNS });
  assert.deepEqual(newer.rows.map((row) => row.path), ["다"]);
  assert.deepEqual(Object.keys(newer.rows[0]).sort(), LOCK_COLUMNS.split(",").sort());
  // 기기가 보낸 번호와 저장 시각은 무시한다
  const forged = await pushLocks(ALICE, [{ ...lock({ path: "라" }), rev: 1, updated_at: iso(0) }]);
  assert.ok(forged.rows[0].rev > later.rows[0].rev);
  assert.notEqual(forged.rows[0].updated_at, iso(0));
});

test("더 오래된 수정은 버리고, 더 나중 수정(풀기, 다시 잠그기, 잠금 번호 바꾸기)은 받는다", async () => {
  const mine = lock({ path: "나중 수정 우선" });
  const made = await pushLocks(ALICE, [mine]);
  const off = await pushLocks(ALICE, [{ ...mine, deleted_at: iso(T0 + 5000), edited_at: iso(T0 + 5000) }]);
  assert.equal(off.rows.length, 1);
  assert.ok(off.rows[0].rev > made.rows[0].rev);
  const find = async (id) => (await pullLocks(ALICE)).rows.find((row) => row.id === id);

  // 그보다 먼저 한 수정(잠가 둔 상태)이 뒤늦게 도착하면 버린다 (답에 들어 있지 않다)
  const stale = await pushLocks(ALICE, [{ ...mine, edited_at: iso(T0 + 1000) }]);
  assert.equal(stale.status, 201);
  assert.deepEqual(stale.rows, []);
  let stored = await find(mine.id);
  assert.notEqual(stored.deleted_at, null);
  assert.equal(stored.rev, off.rows[0].rev, "버린 수정에는 번호도 붙지 않는다");

  // 더 나중에 다시 잠근 것은 받는다. 고친 시각이 같은 것도 받는다 (올린 답을 못 받아 다시 올린 경우).
  const again = await pushLocks(ALICE, [{ ...mine, edited_at: iso(T0 + 9000) }]);
  assert.equal(again.rows.length, 1);
  assert.equal((await find(mine.id)).deleted_at, null);
  assert.equal((await pushLocks(ALICE, [{ ...mine, edited_at: iso(T0 + 9000) }])).rows.length, 1);

  // 잠금 번호의 확인값도 나중에 바꾼 쪽이 남는다
  const code = pin();
  const other = SECRET.replace("600000", "700000");
  await pushLocks(ALICE, [{ ...code, edited_at: iso(T0 + 3000) }]);
  assert.deepEqual((await pushLocks(ALICE, [{ ...code, secret: other, edited_at: iso(T0 + 2000) }])).rows, []);
  assert.equal((await find(code.id)).secret, SECRET);
  assert.equal((await pushLocks(ALICE, [{ ...code, secret: other, edited_at: iso(T0 + 4000) }])).rows.length, 1);
  assert.equal((await find(code.id)).secret, other);

  // 기기 시계가 5분 넘게 앞서 있으면 서버 시각으로 바로잡는다
  const future = await pushLocks(ALICE, [lock({ path: "앞선 시계", edited_at: iso(Date.now() + 3600000) })]);
  assert.ok(Date.parse(future.rows[0].edited_at) < Date.now() + 60000);
});

// ------------------------------------------------------------ 제약

test("모양이 틀린 잠금 줄은 거절한다 (제약 하나하나)", async () => {
  const bad = [
    [{ kind: "note" }, "storage_locks_kind"],
    [{ kind: "" }, "storage_locks_kind"],
    [{ kind: "Folder" }, "storage_locks_kind"],
    [{ kind: "PIN", path: "", secret: SECRET }, "storage_locks_kind"],
    // 잠근 폴더: 경로는 1자에서 200자, 폴더 목록 표와 같은 모양, 확인값은 비어 있어야 한다
    [{ path: "" }, "storage_locks_folder_path_size"],
    [{ path: "가".repeat(201) }, "storage_locks_folder_path_size"],
    [{ path: "/앞에 빗금" }, "storage_locks_folder_path_shape"],
    [{ path: "뒤에 빗금/" }, "storage_locks_folder_path_shape"],
    [{ path: "빈//단계" }, "storage_locks_folder_path_shape"],
    [{ path: "/" }, "storage_locks_folder_path_shape"],
    [{ secret: SECRET }, "storage_locks_folder_secret"],
    [{ secret: " " }, "storage_locks_folder_secret"],
    // 잠금 번호: 경로는 비어 있고, 확인값은 정해진 모양이어야 한다
    [{ kind: "pin", path: "개인", secret: SECRET }, "storage_locks_pin_path"],
    [{ kind: "pin", path: " ", secret: SECRET }, "storage_locks_pin_path"],
    [{ kind: "pin", path: "", secret: "" }, "storage_locks_pin_secret"],
    [{ kind: "pin", path: "", secret: "1234" }, "storage_locks_pin_secret"],
    [{ kind: "pin", path: "", secret: SECRET.replace("600000", "999") }, "storage_locks_pin_secret"],
    [{ kind: "pin", path: "", secret: SECRET.replace("600000", "10000000") }, "storage_locks_pin_secret"],
    [{ kind: "pin", path: "", secret: SECRET.replace("600000", "60000a") }, "storage_locks_pin_secret"],
    [{ kind: "pin", path: "", secret: SECRET.replace("pbkdf2-sha256", "pbkdf2-sha512") }, "storage_locks_pin_secret"],
    [{ kind: "pin", path: "", secret: SECRET.replace("pbkdf2-sha256", "PBKDF2-SHA256") }, "storage_locks_pin_secret"],
    [{ kind: "pin", path: "", secret: SECRET.slice(0, -1) }, "storage_locks_pin_secret"],
    [{ kind: "pin", path: "", secret: SECRET + "b" }, "storage_locks_pin_secret"],
    [{ kind: "pin", path: "", secret: SECRET.replace(":Ab0_-", ":b0_-") }, "storage_locks_pin_secret"],
    [{ kind: "pin", path: "", secret: SECRET.replace(":Ab0_-", ":AAb0_-") }, "storage_locks_pin_secret"],
    [{ kind: "pin", path: "", secret: SECRET.replace("Zz:", "Z=:") }, "storage_locks_pin_secret"],
    [{ kind: "pin", path: "", secret: SECRET.replace("Zz:", "Z+:") }, "storage_locks_pin_secret"],
    [{ kind: "pin", path: "", secret: SECRET.replace("Zz:", "Z/:") }, "storage_locks_pin_secret"],
    [{ kind: "pin", path: "", secret: SECRET + "\n" }, "storage_locks_pin_secret"],
    [{ kind: "pin", path: "", secret: " " + SECRET }, "storage_locks_pin_secret"],
    [{ kind: "pin", path: "", secret: SECRET + ":" + SECRET }, "storage_locks_pin_secret"],
  ];
  for (const [patch, constraint] of bad) {
    const result = await pushLocks(ALICE, [lock(patch)]);
    assert.equal(result.status, 400, JSON.stringify(patch));
    assert.equal(result.body.code, "23514", JSON.stringify(patch));
    assert.ok(result.body.message.includes(`"${constraint}"`), `${JSON.stringify(patch)} → ${result.body.message}`);
  }
  // 빠진 값도 받지 않는다
  for (const patch of [{ kind: null }, { path: null }, { secret: null }]) {
    const result = await pushLocks(ALICE, [lock(patch)]);
    assert.equal(result.status, 400, JSON.stringify(patch));
    assert.equal(result.body.code, "23502", JSON.stringify(patch));
  }

  // 한도에 꼭 맞는 것은 받는다 (글자 수로 센다)
  const good = [
    { path: "가".repeat(200) },
    { path: "🐸".repeat(200) },
    { path: "한 단계" },
    { path: "여러/단계/의 폴더" },
    { path: "100%_할인" },
    { kind: "pin", path: "", secret: SECRET.replace("600000", "1000") },
    { kind: "pin", path: "", secret: SECRET.replace("600000", "5000000") },
    { kind: "pin", path: "", secret: SECRET.replace("600000", "9999999") },
  ];
  for (const patch of good) assert.equal((await pushLocks(ALICE, [lock(patch)])).status, 201, JSON.stringify(patch));

  // 묶음에 거절되는 줄이 하나라도 있으면 묶음 전체가 저장되지 않는다
  const fine = lock({ path: "함께 올린 멀쩡한 잠금" });
  assert.equal((await pushLocks(ALICE, [fine, lock({ path: "" })])).status, 400);
  assert.ok(!(await pullLocks(ALICE)).rows.some((row) => row.id === fine.id));
  // 이미 있는 줄을 틀린 모양으로 고치는 것도 거절한다
  assert.equal((await pushLocks(ALICE, [fine])).status, 201);
  const broken = await pushLocks(ALICE, [{ ...fine, kind: "pin", edited_at: iso(T0 + 1000) }]);
  assert.equal(broken.status, 400);
  assert.equal((await pullLocks(ALICE)).rows.find((row) => row.id === fine.id).kind, "folder");
});

test("앱의 규칙(findLockProblem)과 서버의 제약이 같은 줄을 받고 같은 줄을 거절한다", async () => {
  const me = await newUser();
  const folderRow = (path, extra = {}) => ({ ...createLock({ id: newId(), kind: "folder", path }, T0), ...extra });
  const pinRow = (secret, extra = {}) => ({ ...createLock({ id: newId(), kind: "pin", secret }, T0), ...extra });
  const samples = [
    folderRow("개인"),
    folderRow("개인/사진"),
    folderRow("가".repeat(200)),
    folderRow("가".repeat(201)),
    folderRow("🐸".repeat(200)),
    folderRow("🐸".repeat(201)),
    folderRow(""),
    folderRow("/"),
    folderRow("/a"),
    folderRow("a/"),
    folderRow("a//b"),
    folderRow("a/b/c"),
    folderRow(" "),
    folderRow(" 앞뒤 빈칸 "),
    folderRow("100%_할인\\"),
    folderRow("개인", { secret: SECRET }),
    folderRow("개인", { secret: "x" }),
    folderRow("개인", { kind: "note" }),
    folderRow("개인", { kind: "" }),
    folderRow("개인", { kind: "FOLDER" }),
    pinRow(SECRET),
    pinRow(SECRET, { path: "개인" }),
    pinRow(""),
    pinRow("1234"),
    pinRow(SECRET + "\n"),
    pinRow("\n" + SECRET),
    pinRow(" " + SECRET),
    pinRow(SECRET + " "),
    pinRow(SECRET.replace("600000", "999")),
    pinRow(SECRET.replace("600000", "0001")),
    pinRow(SECRET.replace("600000", "1000")),
    pinRow(SECRET.replace("600000", "9999999")),
    pinRow(SECRET.replace("600000", "10000000")),
    pinRow(SECRET.replace("600000", "６０００００")),
    pinRow(SECRET.slice(0, -1)),
    pinRow(SECRET + "A"),
    pinRow(SECRET.replace("Zz:", "Z=:")),
    pinRow(SECRET.replace("Zz:", "Zé:")),
    pinRow(SECRET.toUpperCase()),
  ];
  let accepted = 0;
  for (const row of samples) {
    const local = findLockProblem(row) === null;
    const result = await pushLocks(me, [lockToRow(row)]);
    assert.ok([201, 400].includes(result.status), JSON.stringify(result.body));
    assert.equal(result.status === 201, local, `앱: ${local ? "받는다" : "거절한다"}, 서버: ${result.status} — ${JSON.stringify([row.kind, row.path.slice(0, 20), row.secret.slice(0, 30)])}`);
    if (local) accepted += 1;
  }
  assert.ok(accepted >= 8 && accepted <= samples.length - 20, "받는 것과 거절하는 것이 모두 들어 있어야 견준 것이다");
});

test("앱이 실제로 적는 잠금 줄은 서버가 모두 받고, 받아 오면 같은 줄이 된다", async () => {
  const me = await newUser();
  const store = await openStore(me, { idb: new IDBFactory() });
  try {
    // 실제 횟수(60만 번)로 만든 확인값
    const secret = await makeVerifier("482913");
    await store.applyPlan({ locks: [{ op: "pin", secret }, { op: "lock", path: "개인/사진 모음" }, { op: "lock", path: "100%_할인" }, { op: "lock", path: "일" }] }, T0);
    await store.applyPlan({ locks: [{ op: "unlock", path: "일" }, { op: "follow", from: "개인", to: "나만" }] }, T0 + 1000);
    const dirty = await store.locks.getDirty();
    assert.equal(dirty.length, 5);
    assert.deepEqual(dirty.map(findLockProblem), [null, null, null, null, null]);

    const result = await pushLocks(me, dirty.map(lockToRow));
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(result.rows.length, 5);
    assert.deepEqual(await store.locks.markPushed(dirty, result.rows).then((rows) => rows.length), 5);

    // 서버에서 받아 온 줄이 이 기기의 줄과 같다 (번호와 저장 시각까지)
    const pulled = (await pullLocks(me, 0, { select: LOCK_COLUMNS })).rows.map(lockFromRow);
    const sort = (rows) => [...rows].sort((a, b) => (a.id < b.id ? -1 : 1));
    assert.deepEqual(sort(pulled), sort(await store.locks.all()));
    assert.deepEqual(lockArea(pulled).paths, ["100%_할인", "나만/사진 모음"]);
    assert.equal(pinOf(pulled), secret);
    assert.deepEqual(await store.locks.applyRemote((await pullLocks(me, 0, { select: LOCK_COLUMNS })).rows), [], "다시 받아도 바뀌는 것이 없다");
    assert.deepEqual(pulled.map((row) => row.id).sort(), [lockId(me, "pin"), lockId(me, "folder", "개인/사진 모음"), lockId(me, "folder", "100%_할인"), lockId(me, "folder", "일"), lockId(me, "folder", "나만/사진 모음")].sort());
  } finally {
    store.close();
  }
});

// ------------------------------------------------------------ 권한

test("로그인하지 않으면 읽지도 쓰지도 못하고, 필요 이상의 권한은 없다", async () => {
  const read = await pullLocks(null);
  assert.equal(read.status, 401);
  assert.equal(read.body.code, "42501");
  assert.equal((await pushLocks(null, [lock()], { owner: null })).status, 401);
  assert.equal((await pushLocks(null, [lock()], { owner: ALICE })).status, 401);

  const granted = await db.pool.query(
    `select grantee, string_agg(privilege_type, ',' order by privilege_type) as privileges
       from information_schema.role_table_grants
      where table_schema = 'public' and table_name = 'storage_locks' and grantee in ('anon', 'authenticated', 'PUBLIC')
      group by grantee`,
  );
  assert.deepEqual(granted.rows, [{ grantee: "authenticated", privileges: "INSERT,SELECT,UPDATE" }]);
  await assert.rejects(asUser(db.pool, BOB, (c) => c.query("truncate public.storage_locks")), /permission denied/);
  // 본인 줄이라도 실제로 지우지는 못한다 ('풀었다'는 줄이 사라지면 다른 기기가 그 잠금을 되살리거나, 반대로 푼 것을 모른다)
  await pushLocks(BOB, [lock({ path: "밥의 잠금" })]);
  await assert.rejects(asUser(db.pool, BOB, (c) => c.query("delete from public.storage_locks where user_id = $1", [BOB])), /permission denied/);
  for (const sql of ["select 1 from public.storage_locks", "insert into public.storage_locks (id, kind, path) values (gen_random_uuid(), 'folder', 'x')", "update public.storage_locks set path = 'x'", "delete from public.storage_locks", "truncate public.storage_locks"]) {
    await assert.rejects(asAnon(db.pool, (c) => c.query(sql)), { code: "42501" }, "방문자: " + sql);
  }
  assert.equal((await pullLocks(BOB)).rows.length, 1, "아무것도 지워지지 않았다");
});

test("남의 잠금 줄은 보지도, 고치지도, 지우지도 못한다", async () => {
  const mine = [lock({ path: "앨리스만 아는 폴더" }), pin()];
  await pushLocks(ALICE, mine);
  const seen = (await pullLocks(BOB)).rows;
  assert.ok(!seen.some((row) => row.path === "앨리스만 아는 폴더" || row.kind === "pin"), "잠근 폴더의 이름도, 잠금 번호의 확인값도 보이지 않는다");
  // user_id 조건 없이 물어도 본인 줄만 온다
  const everything = await asUser(db.pool, BOB, (c) => c.query("select count(*)::int as n from public.storage_locks where user_id <> $1", [BOB]));
  assert.equal(everything.rows[0].n, 0);
  const byId = await handleRest(db.pool, { method: "GET", path: "/storage_locks", params: new URLSearchParams({ select: "*", id: `in.(${mine[0].id},${mine[1].id})` }), claims: claimsOf(BOB) });
  assert.deepEqual(JSON.parse(byId.text), [], "식별자를 알아도 받지 못한다");

  // 남의 잠금을 풀거나(지운 표시) 잠금 번호를 바꿔 치울 수 없다
  const updated = await asUser(db.pool, BOB, (c) => c.query("update public.storage_locks set deleted_at = now(), edited_at = now() where id = any($1::uuid[])", [mine.map((row) => row.id)]));
  assert.equal(updated.rowCount, 0);
  await assert.rejects(asUser(db.pool, BOB, (c) => c.query("delete from public.storage_locks where id = $1", [mine[0].id])), /permission denied/);
  const kept = (await pullLocks(ALICE)).rows.filter((row) => mine.some((sent) => sent.id === row.id));
  assert.deepEqual(kept.map((row) => [row.kind, row.deleted_at, row.secret]), [["folder", null, ""], ["pin", null, SECRET]]);

  // 주인을 남으로 적어 올리면 거절한다
  const forged = await pushLocks(BOB, [{ ...mine[0], deleted_at: iso(T0 + 99000), edited_at: iso(T0 + 99000) }], { owner: ALICE });
  assert.equal(forged.status, 403);
  assert.equal(forged.body.code, "42501");
  await assert.rejects(
    asUser(db.pool, BOB, (c) => c.query("insert into public.storage_locks (id, user_id, kind, path) values ($1, $2, 'folder', 'x')", [newId(), ALICE])),
    /row-level security/,
  );
});

test("다른 계정이 같은 식별자를 먼저 차지해도 서로 방해하지 못한다", async () => {
  // 잠금 줄의 식별자는 사용자와 경로에서 계산하므로 추측할 수 있다. 밥이 앨리스의 식별자로 줄을 먼저 만든다
  // (그것도 '풀었다'는, 훨씬 나중 시각의 줄로).
  const id = newId();
  const squat = await pushLocks(BOB, [lock({ id, path: "개인", deleted_at: iso(T0 + 99000), edited_at: iso(T0 + 99000) })]);
  assert.equal(squat.status, 201);

  const mine = await pushLocks(ALICE, [lock({ id, path: "개인" })]);
  assert.equal(mine.status, 201, "앨리스의 줄은 밥의 줄과 따로 저장된다");
  assert.equal(mine.rows.length, 1, "밥의 줄이 더 나중 수정이어도 앨리스의 줄에는 영향이 없다");
  const alice = (await pullLocks(ALICE)).rows.filter((row) => row.id === id);
  const bob = (await pullLocks(BOB)).rows.filter((row) => row.id === id);
  assert.deepEqual(alice.map((row) => [row.deleted_at, row.user_id]), [[null, ALICE]]);
  assert.deepEqual(bob.map((row) => [row.deleted_at !== null, row.user_id]), [[true, BOB]]);

  // 올릴 때 '같은 줄'은 (사용자, 식별자)로 가린다. 식별자만으로는 가릴 수 없다 (진짜 통로도 같은 오류로 거절한다).
  const wrong = await pushLocks(ALICE, [lock()], { conflict: "id" });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.code, "42P10");
  await assert.rejects(
    asUser(db.pool, ALICE, (c) => c.query("insert into public.storage_locks (id, kind, path) values ($1, 'folder', 'x') on conflict (id) do nothing", [newId()])),
    (error) => error.code === "42P10",
  );
  // 주인을 적지 않고 올려도 본인의 줄이 된다
  const plain = lock({ path: "주인을 적지 않은 줄" });
  assert.equal((await pushLocks(ALICE, [plain], { owner: null })).status, 201);
  assert.equal((await pullLocks(ALICE)).rows.find((row) => row.id === plain.id).user_id, ALICE);
});

test("줄의 주인과 식별자는 바꿀 수 없다", async () => {
  const mine = lock({ path: "그대로인 잠금" });
  await pushLocks(ALICE, [mine]);
  const other = newId();
  await asUser(db.pool, ALICE, (c) => c.query("update public.storage_locks set id = $2, edited_at = now() where id = $1", [mine.id, other]));
  const rows = (await pullLocks(ALICE)).rows;
  assert.ok(rows.some((row) => row.id === mine.id));
  assert.ok(!rows.some((row) => row.id === other));
  await asUser(db.pool, ALICE, (c) => c.query("update public.storage_locks set user_id = $2, edited_at = now() where id = $1", [mine.id, BOB]));
  assert.ok((await pullLocks(ALICE)).rows.some((row) => row.id === mine.id));
  assert.ok(!(await pullLocks(BOB)).rows.some((row) => row.id === mine.id));
});

test("계정을 지우면 그 사람의 잠금 줄도 함께 지워진다", async () => {
  const gone = await newUser();
  await pushLocks(gone, [lock({ path: "사라질 잠금" }), pin()]);
  assert.equal((await db.pool.query("select count(*)::int as n from public.storage_locks where user_id = $1", [gone])).rows[0].n, 2);
  await db.pool.query("delete from auth.users where id = $1", [gone]);
  assert.equal((await db.pool.query("select count(*)::int as n from public.storage_locks where user_id = $1", [gone])).rows[0].n, 0);
});

// ------------------------------------------------------------ 지식창고에 내주는 것

test("지식창고에는 잠근 폴더와 그 아래 폴더의 읽을거리를 내주지 않는다. 이름이 같은 글자로 시작할 뿐인 폴더는 내준다", async () => {
  const me = await newUser();
  const key = await makeKey(me);
  const folders = ["", "개인", "개인/사진", "개인/사진/여름", "개인사진", "개인사진/여름", "개", "개인 ", "일/개인", "일/개인/사진", "공개"];
  await addReading(me, folders);
  assert.deepEqual(titles(await queue(key)), folders.map((folder) => folder || "(폴더 없음)"), "잠그기 전에는 모두 내준다");

  const mine = lock({ path: "개인" });
  assert.equal((await pushLocks(me, [mine])).status, 201);
  const open = ["(폴더 없음)", "개인사진", "개인사진/여름", "개", "개인 ", "일/개인", "일/개인/사진", "공개"];
  const got = await queue(key);
  assert.deepEqual(titles(got), open);
  // 돌려주는 칸은 그대로다 (잠금에 대한 것은 아무것도 나가지 않는다)
  assert.deepEqual(Object.keys(got[0]).sort(), ["created_at", "folder", "id", "note", "reading_at", "rev", "tags", "title", "url"]);
  // 번호 순서, '이 번호 뒤로', '몇 개까지'도 내주는 것만 놓고 센다
  assert.deepEqual(titles(await queue(key, { max_rows: 2 })), ["(폴더 없음)", "개인사진"]);
  assert.deepEqual(titles(await queue(key, { after_rev: got[0].rev, max_rows: 2 })), ["개인사진", "개인사진/여름"]);
  assert.deepEqual(titles(await queue(key, { after_rev: got.at(-1).rev })), []);
  // 로그인한 사람이 열쇠를 내도 같다
  assert.deepEqual(titles((await rpc(BOB, "storage_reading_queue", { wiki_key: key })).data), open);

  // 잠근 뒤에 그 폴더에 넣은 읽을거리, 다른 폴더에서 옮겨 온 읽을거리도 내주지 않는다
  const [added] = await addReading(me, ["개인/새 글"]);
  const moved = (await pull("storage_items", me)).rows.find((row) => row.title === "공개");
  const { user_id, rev, updated_at, ...movedRow } = moved;
  assert.equal((await pushItems(me, [{ ...movedRow, folder: "개인/옮겨 옴", edited_at: iso(T0 + 5000) }])).status, 201);
  assert.deepEqual(titles(await queue(key)), open.filter((title) => title !== "공개"));
  assert.ok(added.id);

  // 잠금을 풀면('풀었다'는 줄이 되면) 다시 내준다
  assert.equal((await pushLocks(me, [{ ...mine, deleted_at: iso(T0 + 9000), edited_at: iso(T0 + 9000) }])).rows.length, 1);
  assert.deepEqual(titles(await queue(key)).sort(), [...folders.map((folder) => folder || "(폴더 없음)"), "개인/새 글"].sort());
  // 다시 잠그면 다시 빠진다
  assert.equal((await pushLocks(me, [{ ...mine, edited_at: iso(T0 + 10000) }])).rows.length, 1);
  assert.deepEqual(titles(await queue(key)).sort(), open.filter((title) => title !== "공개").sort());
});

test("폴더 이름에 든 % 와 _ 는 그 글자 그대로만 견준다 (아무 글자로 읽히지 않는다)", async () => {
  const me = await newUser();
  const key = await makeKey(me);
  const folders = ["100%", "100%/자료", "100점", "100점/자료", "1000", "100", "100%자료", "a_b", "a_b/c", "axb", "axb/c", "a_bc", "50%_할인/쿠폰", "50점x할인/쿠폰", "역\\빗금", "역\\빗금/안", "역빗금", "역빗금/안"];
  await addReading(me, folders);
  await pushLocks(me, [lock({ path: "100%" }), lock({ path: "a_b" }), lock({ path: "50%_할인" }), lock({ path: "역\\빗금" })]);
  assert.deepEqual(titles(await queue(key)), ["100점", "100점/자료", "1000", "100", "100%자료", "axb", "axb/c", "a_bc", "50점x할인/쿠폰", "역빗금", "역빗금/안"]);

  // 이름이 % 나 _ 한 글자뿐인 폴더를 잠가도 다른 폴더가 함께 잠기지 않는다
  const other = await newUser();
  const otherKey = await makeKey(other);
  await addReading(other, ["%", "%/안", "_", "_/안", "가", "ab", "a/안", "", "%%", "__"]);
  await pushLocks(other, [lock({ path: "%" }), lock({ path: "_" })]);
  assert.deepEqual(titles(await queue(otherKey)), ["가", "ab", "a/안", "(폴더 없음)", "%%", "__"]);
});

test("잠근 폴더 안에 또 잠근 폴더: 바깥 잠금을 풀어도 안쪽은 잠긴 채다. 푼 잠금과 잠금 번호 줄은 아무것도 가리지 않는다", async () => {
  const me = await newUser();
  const key = await makeKey(me);
  await addReading(me, ["", "가", "가/나", "가/나/다", "가/라", "마"]);
  const outer = lock({ path: "가" });
  const inner = lock({ path: "가/나" });
  // 잠금 번호 줄(경로가 빈 글자)이 있어도 폴더 없는 항목이 가려지지 않는다
  await pushLocks(me, [outer, inner, pin(), lock({ path: "마", deleted_at: iso(T0), edited_at: iso(T0) })]);
  assert.deepEqual(titles(await queue(key)), ["(폴더 없음)", "마"]);

  await pushLocks(me, [{ ...outer, deleted_at: iso(T0 + 1000), edited_at: iso(T0 + 1000) }]);
  assert.deepEqual(titles(await queue(key)), ["(폴더 없음)", "가", "가/라", "마"]);
  await pushLocks(me, [{ ...inner, deleted_at: iso(T0 + 2000), edited_at: iso(T0 + 2000) }]);
  assert.deepEqual(titles(await queue(key)), ["(폴더 없음)", "가", "가/나", "가/나/다", "가/라", "마"]);
});

test("남의 잠금은 내 항목을 가리지 않는다", async () => {
  const me = await newUser();
  const them = await newUser();
  const key = await makeKey(me);
  const theirKey = await makeKey(them);
  await addReading(me, ["개발", "개발/웹", "개인"]);
  await addReading(them, ["개발", "개인"]);
  // 다른 사람이 같은 이름의 폴더를 잠갔다. 내 잠금 줄과 식별자까지 같게 만들어도 마찬가지다.
  const id = newId();
  await pushLocks(them, [lock({ id, path: "개발" })]);
  assert.deepEqual(titles(await queue(key)), ["개발", "개발/웹", "개인"], "내 것은 그대로 나온다");
  assert.deepEqual(titles(await queue(theirKey)), ["개인"]);

  await pushLocks(me, [lock({ id, path: "개인" })]);
  assert.deepEqual(titles(await queue(key)), ["개발", "개발/웹"]);
  assert.deepEqual(titles(await queue(theirKey)), ["개인"], "내 잠금이 남의 것을 가리지도 않는다");
});

test("앱이 '잠긴 범위'로 보는 폴더와 서버가 지식창고에 내주지 않는 폴더가 같다", async () => {
  const me = await newUser();
  const key = await makeKey(me);
  const locked = ["개인", "일/비밀", "100%", "a_b", "가/나/다", "끝 빈칸 ", "é"];
  const folders = [
    "",
    "개인",
    "개인/",
    "개인//사진",
    "개인/사진",
    "개인/사진/여름/바다",
    "개인사진",
    "개인 ",
    " 개인",
    "개",
    "일",
    "일/비밀",
    "일/비밀/계약",
    "일/비밀번호",
    "일/공개",
    "비밀",
    "100%",
    "100%/x",
    "100x",
    "100",
    "a_b",
    "a_b/c",
    "aXb",
    "aXb/c",
    "가",
    "가/나",
    "가/나/다",
    "가/나/다/라",
    "가/나/다라",
    "끝 빈칸 ",
    "끝 빈칸 /안",
    "끝 빈칸",
    "é",
    "é/안",
    "e\u0301",
    "E",
  ];
  await addReading(me, folders);
  const rows = locked.map((path) => lock({ path }));
  assert.equal((await pushLocks(me, rows)).status, 201);

  const delivered = new Set((await queue(key)).map((row) => row.folder));
  // 서버의 줄을 받은 기기가 보는 잠긴 범위. '끝 빈칸 '은 앱의 모양이 아닌 경로라 기기는 잠금으로 치지 않는다.
  const area = lockArea((await pullLocks(me, 0, { select: LOCK_COLUMNS })).rows.map(lockFromRow));
  assert.deepEqual(area.paths, ["100%", "a_b", "가/나/다", "개인", "일/비밀", "é"].sort());
  let hidden = 0;
  for (const folder of folders) {
    const onServer = !delivered.has(folder);
    if (folder.startsWith("끝 빈칸 ")) {
      assert.equal(onServer, true, "서버는 제약을 통과한 경로면 가린다 (더 가리는 쪽)");
      continue;
    }
    assert.equal(area.covers(folder), onServer, `폴더 ${JSON.stringify(folder)}: 앱 ${area.covers(folder)}, 서버 ${onServer}`);
    if (onServer) hidden += 1;
  }
  assert.ok(hidden >= 10 && delivered.size >= 10, "가리는 것과 내주는 것이 모두 들어 있어야 견준 것이다");
});

// ------------------------------------------------------------ SQL 이 스스로 하는 확인

test("스스로 하는 확인: 잠근 폴더에 읽을거리가 있어도 수가 맞고, 임시로 만든 잠금과 읽을거리를 남기지 않는다", async () => {
  // 읽을거리가 가장 많은 사용자가 확인 대상이 된다
  const me = await newUser();
  await addReading(me, Array.from({ length: 40 }, (_, n) => (n % 4 === 0 ? "개인" : n % 4 === 1 ? "개인/사진" : n % 4 === 2 ? "개인사진" : "")));
  await pushLocks(me, [lock({ path: "개인" }), pin()]);
  const key = await makeKey(me);
  assert.equal((await queue(key)).length, 20);

  const snapshot = async () => ({
    locks: (await db.pool.query("select * from public.storage_locks order by user_id, id")).rows,
    items: (await db.pool.query("select * from public.storage_items order by id")).rows,
    keys: (await db.pool.query("select * from public.storage_wiki_keys order by user_id")).rows,
  });
  const before = await snapshot();
  const client = await db.pool.connect();
  try {
    const result = await client.query(await SCHEMA_SQL());
    assert.deepEqual(result.at(-1).rows[0], READY);
    const verdict = (await client.query("select current_setting('gaegol_storage.wiki_selftest', true) as v")).rows[0].v;
    assert.equal(verdict, "ok", "잠근 폴더의 것을 빼고 센 수(20)와 지식창고가 읽은 수가 같다");
    const who = (await client.query("select current_user = session_user as same, current_setting('request.jwt.claims', true) as claims")).rows[0];
    assert.equal(who.same, true, "확인하느라 바꿨던 자격이 남아 있지 않다");
    assert.ok(!who.claims);
  } finally {
    client.release();
  }
  assert.deepEqual(await snapshot(), before, "잠금 표, 항목 표, 열쇠 표가 모두 그대로다");
  assert.equal((await db.pool.query("select count(*)::int as n from public.storage_locks where path like 'selftest-%'")).rows[0].n, 0);
  assert.equal((await db.pool.query("select count(*)::int as n from public.storage_items where url like 'https://selftest.invalid/%'")).rows[0].n, 0);
  assert.equal((await queue(key)).length, 20, "다시 실행해도 열쇠와 잠금은 그대로 쓰인다");
});
