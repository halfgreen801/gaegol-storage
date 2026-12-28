// 완전히 지운 줄(휴지통 비우기)을 실제 PostgreSQL 의 supabase/schema.sql 이 받아 주는지 확인한다.
// 앱은 줄을 없애지 않고 내용만 비워 올린다 (js/core/model.js 의 PURGED_AT). 서버 SQL 은 바꾸지 않는다.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { createItem, editItem, fromRow, isInTrash, isPurged, PURGED_AT, PURGED_URL, purgeIfDeleted, toRow, trashItem } from "../../js/core/model.js";
import { newWikiKey, wikiKeyHash } from "../../js/core/wiki-key.js";
import { asUser, createTestDatabase } from "../support/db.js";
import { handleRest } from "../support/mini-postgrest.js";

const ALICE = "11111111-1111-4111-8111-111111111111";
const T0 = Date.UTC(2026, 0, 2, 9, 0, 0);

let db;
const claims = { role: "authenticated", sub: ALICE };

/** 앱이 올릴 때와 같은 요청 (js/core/remote-supabase.js) */
async function push(items) {
  const params = new URLSearchParams({ on_conflict: "id", select: "id,rev,edited_at,updated_at" });
  const result = await handleRest(db.pool, {
    method: "POST",
    path: "/storage_items",
    params,
    prefer: "resolution=merge-duplicates,return=representation",
    body: items.map((item) => ({ ...toRow(item), user_id: ALICE })),
    claims,
  });
  return result.text === undefined ? result : { status: result.status, rows: JSON.parse(result.text) };
}

/** 앱이 받을 때와 같은 요청 */
async function pull(afterRev = 0) {
  const params = new URLSearchParams({ select: "*", rev: `gt.${afterRev}`, order: "rev.asc", limit: "500" });
  const result = await handleRest(db.pool, { method: "GET", path: "/storage_items", params, claims });
  return JSON.parse(result.text);
}

const stored = async (id) => (await db.pool.query("select * from public.storage_items where id = $1", [id])).rows[0];
const purge = (item, nowMs) => editItem(item, purgeIfDeleted(item), nowMs).item;

before(async () => {
  db = await createTestDatabase();
  await db.addUser(ALICE, "alice@example.com");
});

after(async () => {
  await db.drop();
});

test("완전히 지운 줄을 서버가 받고, 줄은 남은 채 내용만 비워진다", async () => {
  const item = createItem(
    { url: "https://example.com/secret", title: "남기고 싶지 않은 글", note: "메모", folder: "개발/웹", tags: ["a", "b"], isReading: true },
    T0,
  ).item;
  const first = await push([item]);
  assert.equal(first.status, 201);

  const trashed = trashItem(item, T0 + 1000);
  await push([trashed]);
  const before = await stored(item.id);
  assert.equal(before.title, "남기고 싶지 않은 글", "휴지통에 있는 동안에는 내용이 서버에 남아 있다");

  const purged = purge(trashed, T0 + 2000);
  const result = await push([purged]);
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.equal(result.rows.length, 1, "서버가 버리지 않고 받았다");
  assert.ok(result.rows[0].rev > before.rev, "바뀐 번호를 받아 다른 기기가 받아 간다");

  const row = await stored(item.id);
  assert.ok(row, "줄은 없어지지 않는다");
  assert.deepEqual(
    { url: row.url, title: row.title, note: row.note, folder: row.folder, tags: row.tags, is_reading: row.is_reading, reading_at: row.reading_at },
    { url: PURGED_URL, title: "", note: "", folder: "", tags: [], is_reading: false, reading_at: null },
  );
  assert.equal(row.deleted_at.toISOString(), PURGED_AT);
  assert.ok(!JSON.stringify(row).includes("secret") && !JSON.stringify(row).includes("남기고"), "앞의 내용은 서버 어디에도 남지 않는다");
  const total = await db.pool.query("select count(*)::int as n from public.storage_items where user_id = $1", [ALICE]);
  assert.equal(total.rows[0].n, 1);

  // 다른 기기가 받아 가면 '완전히 지운 줄'로 알아보고, 휴지통에도 보이지 않는다
  const received = (await pull(before.rev)).map(fromRow);
  assert.equal(received.length, 1);
  assert.equal(isPurged(received[0]), true);
  assert.equal(isInTrash(received[0], T0 + 3000), false);
});

test("완전히 지운 뒤에 도착한, 그보다 먼저 고친 내용은 버려진다 (비운 내용이 되살아나지 않는다)", async () => {
  const item = createItem({ url: "https://example.com/late", title: "늦게 도착하는 수정" }, T0).item;
  await push([item]);
  const trashed = trashItem(item, T0 + 2000);
  await push([trashed]);
  await push([purge(trashed, T0 + 3000)]);

  // 다른 기기가 지우기 전(T0+1000)에 오프라인에서 고친 것이 뒤늦게 올라온다
  const stale = editItem(item, { title: "먼저 고친 제목" }, T0 + 1000).item;
  const result = await push([stale]);
  assert.equal(result.rows.length, 0, "서버가 버린다");
  const row = await stored(item.id);
  assert.equal(row.url, PURGED_URL);
  assert.equal(row.title, "");
});

test("완전히 지운 것보다 나중에 저장한 내용은 그 줄에 다시 들어간다 (나중에 고친 쪽이 남는다)", async () => {
  const item = createItem({ url: "https://example.com/again", title: "다시 저장하는 글" }, T0).item;
  await push([item]);
  const trashed = trashItem(item, T0 + 1000);
  const purged = purge(trashed, T0 + 2000);
  await push([trashed]);
  await push([purged]);

  // 고치는 창을 열어 둔 기기가 창에 적힌 내용 전부로 되살린다 (js/main.js 의 onEditorSubmit)
  const revived = editItem(purged, { url: "https://example.com/again", title: "다시 저장하는 글", deletedAt: null }, T0 + 3000).item;
  const result = await push([revived]);
  assert.equal(result.rows.length, 1);
  const row = await stored(item.id);
  assert.deepEqual([row.url, row.title, row.deleted_at], ["https://example.com/again", "다시 저장하는 글", null]);
});

test("완전히 지운 읽을거리는 지식창고가 읽어 가는 목록에 나오지 않는다", async () => {
  const key = newWikiKey();
  const hash = await wikiKeyHash(key);
  await asUser(db.pool, ALICE, (c) => c.query("select public.storage_wiki_key_set($1)", [hash]));
  const queue = async () => (await db.pool.query("select url from public.storage_reading_queue($1, 0, 500)", [key])).rows.map((r) => r.url);

  const item = createItem({ url: "https://example.com/reading", title: "읽을거리", isReading: true }, T0).item;
  await push([item]);
  assert.ok((await queue()).includes("https://example.com/reading"));

  const trashed = trashItem(item, T0 + 1000);
  await push([trashed]);
  await push([purge(trashed, T0 + 2000)]);
  const urls = await queue();
  assert.ok(!urls.includes("https://example.com/reading"));
  assert.ok(!urls.includes(PURGED_URL), "비운 줄 자체도 나오지 않는다");
});
