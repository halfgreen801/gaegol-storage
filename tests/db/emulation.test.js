// 시험용 Supabase 흉내가 실제와 같은 함정을 갖고 있는지 확인한다.
// (흉내가 너무 너그러우면 schema.sql 의 빈틈을 시험이 알아채지 못한다.)

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { createTestDatabase } from "../support/db.js";

let db;

before(async () => {
  db = await createTestDatabase({ withSchema: false });
});

after(async () => {
  await db.drop();
});

test("새로 만든 표와 번호표는, 따로 거두지 않으면 두 역할이 모든 권한을 갖는다", async () => {
  await db.pool.query("create table public.probe (id int primary key); create sequence public.probe_seq;");
  const { rows } = await db.pool.query(
    `select has_table_privilege('authenticated', 'public.probe', 'TRUNCATE') as truncate,
            has_table_privilege('anon', 'public.probe', 'SELECT') as anon_read,
            has_sequence_privilege('authenticated', 'public.probe_seq', 'UPDATE') as setval`,
  );
  assert.deepEqual(rows[0], { truncate: true, anon_read: true, setval: true });
});
