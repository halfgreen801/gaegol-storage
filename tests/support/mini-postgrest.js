// 시험용 데이터 통로. Supabase 의 REST 통로(PostgREST)가 이 앱의 요청에 대해 하는 일을
// 실제 PostgreSQL 위에서 그대로 한다: 요청마다 역할을 바꾸고, 같은 모양의 SQL 을 실행하고,
// 같은 모양으로 답한다.
//
// 앱이 실제로 보내는 요청 모양만 받는다. 그 밖의 모양은 조용히 넘기지 않고 거절해서,
// 시험이 "진짜 통로라면 안 됐을 요청"을 통과시키는 일이 없게 한다.

import { asRole } from "./db.js";

export const TABLE = "storage_items";
export const FOLDER_TABLE = "storage_folders";
export const LOCK_TABLE = "storage_locks";

/** 앱이 쓰는 표들: 칸 이름과, 올릴 때 "같은 줄"을 가리는 칸들 (그 표의 기본 키와 같아야 한다) */
const TABLES = {
  [TABLE]: {
    columns: new Set([
      "id", "user_id", "url", "title", "note", "folder", "tags", "is_reading", "reading_at",
      "source", "created_at", "edited_at", "deleted_at", "updated_at", "rev",
    ]),
    conflict: ["id"],
  },
  [FOLDER_TABLE]: {
    columns: new Set(["id", "user_id", "path", "sort_order", "created_at", "edited_at", "deleted_at", "updated_at", "rev"]),
    conflict: ["user_id", "id"],
  },
  [LOCK_TABLE]: {
    columns: new Set(["id", "user_id", "kind", "path", "secret", "created_at", "edited_at", "deleted_at", "updated_at", "rev"]),
    conflict: ["user_id", "id"],
  },
};

/**
 * 앱과 지식창고가 부르는 함수들: 받는 값의 이름과 종류, 꼭 주어야 하는 값, 여러 줄을 돌려주는지.
 * 진짜 통로처럼, 여기 없는 함수나 모르는 이름의 값은 "그런 함수 없음"(PGRST202)으로 거절한다.
 */
const FUNCTIONS = {
  storage_wiki_key_info: { args: {}, required: [], rows: true },
  storage_wiki_key_set: { args: { new_hash: "text" }, required: ["new_hash"], rows: false },
  storage_wiki_key_clear: { args: {}, required: [], rows: false },
  storage_reading_queue: { args: { wiki_key: "text", after_rev: "bigint", max_rows: "integer" }, required: ["wiki_key"], rows: true },
};

function fail(status, code, message, extra = {}) {
  return { status, body: { code, message, details: null, hint: null, ...extra } };
}

function missingFunction(name, given) {
  const shown = given.length ? "(" + given.join(", ") + ")" : " without parameters";
  const searched = given.length ? "parameters " + given.join(", ") : "no parameters";
  return fail(404, "PGRST202", "Could not find the function public." + name + shown + " in the schema cache", {
    details: "Searched for the function public." + name + " with " + searched + ", but no matches were found in the schema cache.",
  });
}

const missingTable = (name) => fail(404, "PGRST205", `Could not find the table 'public.${name}' in the schema cache`);

function parseColumns(table, value, what) {
  const names = String(value)
    .split(",")
    .map((name) => name.trim().replace(/^"(.*)"$/, "$1"));
  for (const name of names) {
    if (!TABLES[table].columns.has(name)) throw fail(400, "PGRST204", `Could not find the '${name}' column of '${table}' in the schema cache (${what})`);
  }
  return names;
}

function selectList(table, params) {
  const select = params.get("select");
  if (!select || select === "*") return "*";
  return parseColumns(table, select, "select").map((c) => `"${c}"`).join(", ");
}

function pgError(error, role, table) {
  const code = String(error.code || "");
  const body = { code, message: error.message, details: error.detail || null, hint: error.hint || null };
  // 표가 없는 데이터베이스 (SQL 을 아직 실행하지 않았거나, 옛 SQL 만 실행한 상태)
  if (code === "42P01") return missingTable(table);
  if (code === "42501") return { status: role === "authenticated" ? 403 : 401, body };
  // 함수가 "자격 없음"으로 거절한 경우 (예: 맞지 않는 지식창고 열쇠)
  if (code.startsWith("28")) return { status: 403, body };
  if (code === "23505" || code === "23503") return { status: 409, body };
  if (code.startsWith("22") || code.startsWith("23")) return { status: 400, body };
  if (code === "42703") return { status: 400, body };
  return { status: 500, body };
}

/**
 * 함수 호출 하나를 처리한다: POST /rpc/<함수 이름>, 본문은 { 값 이름: 값 }.
 * 여러 줄을 돌려주는 함수는 줄의 목록으로, 값 하나를 돌려주는 함수는 그 값 그대로 답한다.
 */
async function handleRpc(pool, request) {
  const { method, path, claims } = request;
  const role = claims?.role === "authenticated" ? "authenticated" : "anon";
  const name = path.slice("/rpc/".length);
  const body = request.body ?? {};
  const given = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
  try {
    if (method !== "POST") throw fail(405, "PGRST117", `Unsupported HTTP method: ${method}`);
    if (typeof body !== "object" || Array.isArray(body)) throw fail(400, "PGRST102", "Empty or invalid json");
    const known = Object.hasOwn(FUNCTIONS, name) ? FUNCTIONS[name] : null;
    if (!known || given.some((key) => !Object.hasOwn(known.args, key)) || known.required.some((key) => !given.includes(key))) {
      throw missingFunction(name, given);
    }
    const values = given.map((key) => body[key]);
    const list = given.map((key, index) => `"${key}" => $${index + 1}::${known.args[key]}`).join(", ");
    const sql = known.rows
      ? `select coalesce(json_agg(t), '[]'::json)::text as body from public.${name}(${list}) t`
      : `select coalesce(to_json(public.${name}(${list})), 'null'::json)::text as body`;
    const result = await asRole(pool, claims, (client) => client.query(sql, values));
    return { status: 200, text: result.rows[0].body };
  } catch (error) {
    if (error && error.status && error.body) return error;
    // 함수가 없는 데이터베이스 (SQL 을 아직 실행하지 않았거나, 옛 SQL 만 실행한 상태)
    if (String(error.code) === "42883") return missingFunction(name, given);
    return pgError(error, role, name);
  }
}

/**
 * 요청 하나를 처리한다.
 * request: { method, path, params(URLSearchParams), prefer(글자), body(풀어낸 JSON), claims }
 * 결과: { status, body }
 */
export async function handleRest(pool, request) {
  const { method, path, params, claims } = request;
  if (path.startsWith("/rpc/")) return handleRpc(pool, request);
  const prefer = String(request.prefer || "");
  const role = claims?.role === "authenticated" ? "authenticated" : "anon";
  const table = path.slice(1);
  try {
    if (!Object.hasOwn(TABLES, table)) throw missingTable(table);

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
        `select ${selectList(table, params)} from public.${table}` +
        (where.length ? " where " + where.join(" and ") : "") + order + limit + `) t`;
      const result = await asRole(pool, claims, (client) => client.query(sql, values));
      return { status: 200, text: result.rows[0].body };
    }

    if (method === "POST") {
      for (const key of params.keys()) {
        if (!["select", "on_conflict", "columns"].includes(key)) throw fail(400, "PGRST100", `unsupported query parameter: ${key}`);
      }
      const conflict = TABLES[table].conflict;
      // 진짜 통로는 on_conflict 의 칸들과 꼭 맞는 고유 규칙(기본 키)이 없으면 PostgreSQL 오류(42P10)로 거절한다.
      if (params.get("on_conflict") !== conflict.join(",")) {
        throw fail(400, "42P10", "there is no unique or exclusion constraint matching the ON CONFLICT specification");
      }
      if (!/resolution=merge-duplicates/.test(prefer)) throw fail(400, "PGRST100", "Prefer: resolution=merge-duplicates is required");
      const rows = Array.isArray(request.body) ? request.body : [request.body];
      if (!rows.length || rows.some((row) => !row || typeof row !== "object" || Array.isArray(row))) {
        throw fail(400, "PGRST102", "Empty or invalid json");
      }
      const keys = Object.keys(rows[0]);
      const columns = params.has("columns") ? parseColumns(table, params.get("columns"), "columns") : parseColumns(table, keys.join(","), "body");
      // PostgREST 는 줄마다 칸이 다르면 묶음을 거절한다 (columns 를 주지 않았을 때).
      if (!params.has("columns")) {
        for (const row of rows) {
          const mine = Object.keys(row);
          if (mine.length !== keys.length || mine.some((k) => !keys.includes(k))) {
            throw fail(400, "PGRST102", "All object keys must match");
          }
        }
      }
      for (const row of rows) for (const key of Object.keys(row)) parseColumns(table, key, "body");
      if (!columns.includes("id")) throw fail(400, "23502", 'null value in column "id" violates not-null constraint');

      const list = columns.map((c) => `"${c}"`).join(", ");
      const updates = columns.map((c) => `"${c}" = excluded."${c}"`).join(", ");
      const returning = /return=representation/.test(prefer);
      const sql =
        `with pgrst_source as (` +
        `insert into public.${table} (${list}) ` +
        `select ${list} from json_populate_recordset(null::public.${table}, $1::json) ` +
        `on conflict (${conflict.map((c) => `"${c}"`).join(", ")}) do update set ${updates} returning ${returning ? selectList(table, params) : "1"}` +
        `) select coalesce(json_agg(t), '[]'::json)::text as body from pgrst_source t`;
      const result = await asRole(pool, claims, (client) => client.query(sql, [JSON.stringify(rows)]));
      return returning ? { status: 201, text: result.rows[0].body } : { status: 201, text: "" };
    }

    throw fail(405, "PGRST117", `Unsupported HTTP method: ${method}`);
  } catch (error) {
    if (error && error.status && error.body) return error;
    return pgError(error, role, table);
  }
}
