// 시험용 데이터베이스 만들기. 실제 PostgreSQL 에 Supabase 흉내(역할, auth.uid)와
// supabase/schema.sql 을 그대로 넣는다.
//
// 접속 주소는 TEST_DATABASE_URL 로 준다 (데이터베이스를 만들 수 있는 계정이어야 한다).

import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import pg from "pg";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const ADMIN_URL = process.env.TEST_DATABASE_URL || "postgres://gs_test:gs_test@127.0.0.1:5432/postgres";

export const SCHEMA_SQL = () => readFile(ROOT + "supabase/schema.sql", "utf8");
/** 앱 0.1 때의 SQL (폴더 목록 표가 없다) */
export const SCHEMA_V1_SQL = () => readFile(ROOT + "tests/support/schema-v1.sql", "utf8");
export const EMULATION_SQL = () => readFile(ROOT + "tests/support/supabase-emulation.sql", "utf8");

/**
 * 새 데이터베이스를 만들어 돌려준다.
 * withSchema: false 면 표를 만들지 않는다 ("SQL 을 아직 실행하지 않은 상태" 시험용).
 *   'v1' 이면 앱 0.1 때의 SQL 만 실행한다 ("예전 SQL 만 실행해 둔 상태" 시험용).
 * 결과: { pool, url, name, applySchema(), drop() }
 */
export async function createTestDatabase({ withSchema = true } = {}) {
  const name = "gs_test_" + randomBytes(6).toString("hex");
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  try {
    await admin.query(`create database ${name}`);
    await admin.query(`alter database ${name} set timezone to 'UTC'`);
  } finally {
    await admin.end();
  }
  const url = new URL(ADMIN_URL);
  url.pathname = "/" + name;
  const pool = new pg.Pool({ connectionString: url.href, max: 8 });
  pool.on("error", () => {});
  await pool.query(await EMULATION_SQL());

  const run = async (sql) => {
    const result = await pool.query(sql);
    const last = Array.isArray(result) ? result[result.length - 1] : result;
    return last.rows[0];
  };
  const applySchema = async () => run(await SCHEMA_SQL());
  if (withSchema === "v1") await run(await SCHEMA_V1_SQL());
  else if (withSchema) await applySchema();

  return {
    pool,
    url: url.href,
    name,
    applySchema,
    async addUser(id, email) {
      await pool.query("insert into auth.users (id, email) values ($1, $2) on conflict (id) do nothing", [id, email]);
    },
    async drop() {
      await pool.end();
      const again = new pg.Client({ connectionString: ADMIN_URL });
      await again.connect();
      try {
        await again.query(`drop database if exists ${name} with (force)`);
      } finally {
        await again.end();
      }
    },
  };
}

/**
 * 로그인한 사용자(또는 로그인하지 않은 방문자)로서 한 묶음의 일을 한다.
 * Supabase 가 요청마다 하는 것과 같이, 역할을 바꾸고 사용자 정보를 설정한다.
 */
export async function asRole(pool, claims, work) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const role = claims?.role === "authenticated" ? "authenticated" : "anon";
    await client.query(`set local role ${role}`);
    await client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims || {})]);
    const result = await work(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export const asUser = (pool, userId, work) => asRole(pool, { role: "authenticated", sub: userId }, work);
export const asAnon = (pool, work) => asRole(pool, { role: "anon" }, work);
