// 시험용 데이터 통로. Supabase 의 REST 통로(PostgREST)가 이 앱의 요청에 대해 하는 일을
// 실제 PostgreSQL 위에서 그대로 한다: 요청마다 역할을 바꾸고, 같은 모양의 SQL 을 실행하고,
// 같은 모양으로 답한다.
//
// 앱이 실제로 보내는 요청 모양만 받는다. 그 밖의 모양은 조용히 넘기지 않고 거절해서,
// 시험이 "진짜 통로라면 안 됐을 요청"을 통과시키는 일이 없게 한다.

import { asRole } from "./db.js";

export const TABLE = "storage_items";
const COLUMNS = new Set([
  "id", "user_id", "url", "title", "note", "folder", "tags", "is_reading", "reading_at",
  "source", "created_at", "edited_at", "deleted_at", "updated_at", "rev",
]);

function fail(status, code, message, extra = {}) {
  return { status, body: { code, message, details: null, hint: null, ...extra } };
}

function parseColumns(value, what) {
  const names = String(value)
    .split(",")
    .map((name) => name.trim().replace(/^"(.*)"$/, "$1"));
  for (const name of names) {
    if (!COLUMNS.has(name)) throw fail(400, "PGRST204", `Could not find the '${name}' column of '${TABLE}' in the schema cache (${what})`);
  }
  return names;
}

function selectList(params) {
  const select = params.get("select");
  if (!select || select === "*") return "*";
  return parseColumns(select, "select").map((c) => `"${c}"`).join(", ");
}

function pgError(error, role) {
  const code = String(error.code || "");
  const body = { code, message: error.message, details: error.detail || null, hint: error.hint || null };
  if (code === "42P01") {
    return { status: 404, body: { ...body, code: "PGRST205", message: `Could not find the table 'public.${TABLE}' in the schema cache` } };
  }
  if (code === "42501") return { status: role === "authenticated" ? 403 : 401, body };
  if (code === "23505" || code === "23503") return { status: 409, body };
  if (code.startsWith("22") || code.startsWith("23")) return { status: 400, body };
  if (code === "42703") return { status: 400, body };
  return { status: 500, body };
}

/**
 * 요청 하나를 처리한다.
 * request: { method, path, params(URLSearchParams), prefer(글자), body(풀어낸 JSON), claims }
 * 결과: { status, body }
 */
export async function handleRest(pool, request) {
  const { method, path, params, claims } = request;
  const prefer = String(request.prefer || "");
  const role = claims?.role === "authenticated" ? "authenticated" : "anon";
  try {
    if (path !== "/" + TABLE) {
      throw fail(404, "PGRST205", `Could not find the table 'public.${path.slice(1)}' in the schema cache`);
    }

    if (method === "GET") {
      const where = [];
      const values = [];
      let order = "";
      let limit = "";
      for (const [key, value] of params) {
        if (key === "select") continue;
        if (key === "rev") {
          const m = /^gt\.(\d+)$/.exec(value);
          if (!m) throw fail(400, "PGRST100", `unsupported filter: rev=${value}`);
          values.push(m[1]);
          where.push(`rev > $${values.length}::bigint`);
        } else if (key === "user_id") {
          // user_id=eq.<식별자> — 이 사람의 줄만
          const m = /^eq\.([0-9a-fA-F-]{36})$/.exec(value);
          if (!m) throw fail(400, "PGRST100", `unsupported filter: user_id=${value}`);
          values.push(m[1]);
          where.push(`user_id = $${values.length}::uuid`);
        } else if (key === "id") {
          // id=in.(a,b,c) — 식별자로 받기
          const m = /^in\.\(([0-9a-fA-F,"-]*)\)$/.exec(value);
          if (!m) throw fail(400, "PGRST100", `unsupported filter: id=${value}`);
          const ids = m[1].split(",").map((id) => id.replace(/^"(.*)"$/, "$1")).filter(Boolean);
          values.push(ids);
          where.push(`id = any($${values.length}::uuid[])`);
        } else if (key === "order") {
          if (value !== "rev.asc") throw fail(400, "PGRST100", `unsupported order: ${value}`);
          order = " order by rev asc";
        } else if (key === "limit") {
          if (!/^\d+$/.test(value)) throw fail(400, "PGRST100", `bad limit: ${value}`);
          limit = ` limit ${Number(value)}`;
        } else {
          throw fail(400, "PGRST100", `unsupported query parameter: ${key}`);
        }
      }
      const sql =
        `select coalesce(json_agg(t), '[]'::json)::text as body from (` +
        `select ${selectList(params)} from public.${TABLE}` +
        (where.length ? " where " + where.join(" and ") : "") + order + limit + `) t`;
      const result = await asRole(pool, claims, (client) => client.query(sql, values));
      return { status: 200, text: result.rows[0].body };
    }

    if (method === "POST") {
      for (const key of params.keys()) {
        if (!["select", "on_conflict", "columns"].includes(key)) throw fail(400, "PGRST100", `unsupported query parameter: ${key}`);
      }
      if (params.get("on_conflict") !== "id") throw fail(400, "PGRST100", "on_conflict=id is required");
      if (!/resolution=merge-duplicates/.test(prefer)) throw fail(400, "PGRST100", "Prefer: resolution=merge-duplicates is required");
      const rows = Array.isArray(request.body) ? request.body : [request.body];
      if (!rows.length || rows.some((row) => !row || typeof row !== "object" || Array.isArray(row))) {
        throw fail(400, "PGRST102", "Empty or invalid json");
      }
      const keys = Object.keys(rows[0]);
      const columns = params.has("columns") ? parseColumns(params.get("columns"), "columns") : parseColumns(keys.join(","), "body");
      // PostgREST 는 줄마다 칸이 다르면 묶음을 거절한다 (columns 를 주지 않았을 때).
      if (!params.has("columns")) {
        for (const row of rows) {
          const mine = Object.keys(row);
          if (mine.length !== keys.length || mine.some((k) => !keys.includes(k))) {
            throw fail(400, "PGRST102", "All object keys must match");
          }
        }
      }
      for (const row of rows) for (const key of Object.keys(row)) parseColumns(key, "body");
      if (!columns.includes("id")) throw fail(400, "23502", 'null value in column "id" violates not-null constraint');

      const list = columns.map((c) => `"${c}"`).join(", ");
      const updates = columns.map((c) => `"${c}" = excluded."${c}"`).join(", ");
      const returning = /return=representation/.test(prefer);
      const sql =
        `with pgrst_source as (` +
        `insert into public.${TABLE} (${list}) ` +
        `select ${list} from json_populate_recordset(null::public.${TABLE}, $1::json) ` +
        `on conflict (id) do update set ${updates} returning ${returning ? selectList(params) : "1"}` +
        `) select coalesce(json_agg(t), '[]'::json)::text as body from pgrst_source t`;
      const result = await asRole(pool, claims, (client) => client.query(sql, [JSON.stringify(rows)]));
      return returning ? { status: 201, text: result.rows[0].body } : { status: 201, text: "" };
    }

    throw fail(405, "PGRST117", `Unsupported HTTP method: ${method}`);
  } catch (error) {
    if (error && error.status && error.body) return error;
    return pgError(error, role);
  }
}
