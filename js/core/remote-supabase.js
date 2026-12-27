// 서버(Supabase)와 주고받는 부분. sync.js 가 쓰는 세 가지 일과, 지식창고 연결 열쇠를 다루는 일을 한다.

import { RemoteError } from "./sync.js";

export const TABLE = "storage_items";
const ITEM_COLUMNS =
  "id,url,title,note,folder,tags,is_reading,reading_at,source,created_at,edited_at,deleted_at,updated_at,rev";
/** 폴더 목록 표. 항목 표와 같은 방식으로 주고받는다. */
export const FOLDER_TABLE = "storage_folders";
export const FOLDER_COLUMNS = "id,path,sort_order,created_at,edited_at,deleted_at,updated_at,rev";
const PUSH_RETURN = "id,rev,edited_at,updated_at";

/** 요청 하나를 기다리는 가장 긴 시간. 답이 없는 요청이 맞추기 전체를 붙잡아 두지 않게 한다. */
export const REQUEST_TIMEOUT = 30000;

/** Supabase 가 돌려준 오류를 앱이 다루는 종류로 나눈다. */
export function toRemoteError(error, status = 0) {
  const code = String(error?.code || "");
  const message = String(error?.message || "알 수 없는 오류");
  const info = { status, code };
  if (!status || /failed to fetch|networkerror|load failed|network request failed|fetch failed/i.test(message)) {
    return new RemoteError("network", "서버에 연결하지 못했습니다", info);
  }
  if (status === 401 || code === "PGRST301" || code === "PGRST303" || /jwt/i.test(message)) {
    return new RemoteError("auth", "로그인이 필요합니다", info);
  }
  if (status === 404 || ["PGRST205", "PGRST204", "42P01", "42703"].includes(code)) {
    return new RemoteError("setup", "데이터베이스 준비가 아직 끝나지 않았습니다", info);
  }
  if (status === 403 || code === "42501") {
    return new RemoteError("permission", "이 계정에 권한이 없습니다", info);
  }
  if (code.startsWith("22") || code.startsWith("23") || [400, 409, 413, 422].includes(status)) {
    return new RemoteError("data", message, info);
  }
  if (status >= 500) return new RemoteError("server", "서버에 문제가 생겼습니다", info);
  return new RemoteError("unknown", message, info);
}

/**
 * userId: 이 기기 안 보관소의 주인. 주면 그 사람의 줄만 읽고, 올리는 줄에도 주인을 적는다.
 *   서버도 본인 줄만 허락하지만(RLS), 같은 브라우저의 다른 창에서 다른 계정으로 바꾼 직후에
 *   두 계정의 목록이 섞이는 일을 한 번 더 막는다: 다른 계정의 로그인 정보로는 읽으면 빈 답이,
 *   올리면 거절이 돌아온다.
 * timeoutMs: 요청 하나를 기다리는 가장 긴 시간
 * table, columns: 주고받을 표와 그 칸들. 주지 않으면 항목 표.
 * conflict: 올릴 때 "같은 줄"을 가리는 칸들 (그 표의 기본 키).
 */
const waitOf = (timeoutMs) => (Number(timeoutMs) > 0 ? Number(timeoutMs) : REQUEST_TIMEOUT);

/**
 * 요청을 보내고 답을 기다린다. 정해진 시간 안에 답이 없으면 끊는다 (연결 문제로 다룬다).
 * 다시 시도하는 일은 부른 쪽이 맡으므로 라이브러리의 자체 재시도는 끈다.
 * 그래야 연결이 끊겼을 때 곧바로 '오프라인'으로 보인다.
 */
async function request(build, wait) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), wait);
  try {
    let query = build().abortSignal(controller.signal);
    if (typeof query.retry === "function") query = query.retry(false);
    const { data, error, status } = await query;
    if (error) throw toRemoteError(error, status);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

export function createRemote(
  client,
  { userId = null, timeoutMs = REQUEST_TIMEOUT, table = TABLE, columns = ITEM_COLUMNS, conflict = "id" } = {},
) {
  const wait = waitOf(timeoutMs);
  const mine = (query) => (userId ? query.eq("user_id", userId) : query);
  const send = async (build) => (await request(build, wait)) || [];

  return {
    /** afterRev 보다 번호가 큰 줄을 번호 순서로 limit 개까지 */
    pull(afterRev, limit) {
      return send(() => mine(client.from(table).select(columns)).gt("rev", afterRev).order("rev", { ascending: true }).limit(limit));
    },

    /** 줄들을 올린다. 서버가 받아들인 줄의 번호와 시각을 돌려준다. */
    push(rows) {
      const owned = userId ? rows.map((row) => ({ ...row, user_id: userId })) : rows;
      return send(() => client.from(table).upsert(owned, { onConflict: conflict }).select(PUSH_RETURN));
    },

    /** 식별자로 줄들을 받는다 (서버가 받지 않은 항목을 정리할 때) */
    fetch(ids) {
      if (!ids.length) return Promise.resolve([]);
      return send(() => mine(client.from(table).select(columns)).in("id", ids));
    },

    /** 표에 닿을 수 있는지만 본다 (연결 점검용) */
    async probe() {
      await send(() => mine(client.from(table).select("id")).limit(1));
      return true;
    },
  };
}

/**
 * 폴더 목록을 주고받는 창구.
 * 폴더 줄의 식별자는 경로에서 계산한 값이라, 서버는 줄을 (사용자, 식별자)로 구분한다 (supabase/schema.sql).
 */
export function createFolderRemote(client, options = {}) {
  return createRemote(client, { ...options, table: FOLDER_TABLE, columns: FOLDER_COLUMNS, conflict: "user_id,id" });
}

/**
 * 지식창고 연결 열쇠를 다루는 창구 (supabase/schema.sql 의 함수 세 개).
 * 줄을 주고받는 맞추기와 달리 서버의 함수를 바로 부른다. 그래서 연결이 있을 때만 된다.
 * 서버는 로그인한 본인의 열쇠만 다루고, 열쇠 자체는 받지 않는다 (지문만 받는다. js/core/wiki-key.js).
 */
export function createWikiRemote(client, { timeoutMs = REQUEST_TIMEOUT } = {}) {
  const wait = waitOf(timeoutMs);
  const call = (name, args) => request(() => client.rpc(name, args), wait);
  return {
    /** 내 열쇠의 정보 { created_at, last_used_at }. 열쇠가 없으면 null */
    async info() {
      const rows = await call("storage_wiki_key_info");
      return Array.isArray(rows) && rows.length ? rows[0] : null;
    },
    /** 새 열쇠의 지문을 적는다 (있던 열쇠는 그 순간부터 쓸 수 없다). 만든 때를 돌려준다. */
    set(hash) {
      return call("storage_wiki_key_set", { new_hash: hash });
    },
    /** 내 열쇠를 지운다. 지운 것이 있으면 참. */
    clear() {
      return call("storage_wiki_key_clear");
    },
  };
}
