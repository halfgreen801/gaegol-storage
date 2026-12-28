// 서버(Supabase)와 주고받는 부분. sync.js 가 쓰는 세 가지 일, 지식창고 연결 열쇠를 다루는 일,
// 그리고 계정 비밀번호가 맞는지 확인하는 일(폴더 잠금 번호를 잊었을 때)을 한다.

import { RemoteError } from "./sync.js";

export const TABLE = "storage_items";
const ITEM_COLUMNS =
  "id,url,title,note,folder,tags,is_reading,reading_at,source,created_at,edited_at,deleted_at,updated_at,rev";
/** 폴더 목록 표. 항목 표와 같은 방식으로 주고받는다. */
export const FOLDER_TABLE = "storage_folders";
export const FOLDER_COLUMNS = "id,path,sort_order,created_at,edited_at,deleted_at,updated_at,rev";
/** 폴더 잠금 표 (잠근 폴더들과 잠금 번호의 확인값). 폴더 목록 표와 같은 방식으로 주고받는다. */
export const LOCK_TABLE = "storage_locks";
export const LOCK_COLUMNS = "id,kind,path,secret,created_at,edited_at,deleted_at,updated_at,rev";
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
 * 폴더 잠금을 주고받는 창구 (잠근 폴더들과 잠금 번호의 확인값. js/core/locks.js).
 * 잠금 줄의 식별자도 사용자와 경로에서 계산한 값이라, 서버는 줄을 (사용자, 식별자)로 구분한다.
 */
export function createLockRemote(client, options = {}) {
  return createRemote(client, { ...options, table: LOCK_TABLE, columns: LOCK_COLUMNS, conflict: "user_id,id" });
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

/** 확인하려고 잠깐 만든 로그인을 닫는 요청을 기다리는 가장 긴 시간 */
const LEAVE_TIMEOUT = 5000;

/**
 * 계정(로그인) 비밀번호가 맞는지 서버에 물어보는 함수를 만든다.
 * 폴더 잠금 번호를 잊었을 때, 새 번호를 정하기 전에 본인인지 확인하는 데 쓴다.
 *
 * 만든 함수: async (email, password) => 'ok'(맞다) | 'wrong'(틀렸다) | 'limited'(너무 자주 물었다. 잠시 뒤에 다시)
 *   서버에 닿지 못했거나 정해진 시간 안에 답이 없으면 RemoteError('network'),
 *   그 밖의 답이면 RemoteError('server') 를 낸다. 확인하지 못한 것을 '틀렸다'고 답하지 않는다.
 *
 * 라이브러리의 로그인 기능을 쓰지 않고 요청을 직접 보낸다. 라이브러리로 로그인하면 이 기기에 적어 둔
 * 로그인 정보가 새것으로 바뀌고, 틀렸을 때 앱이 로그아웃된 것처럼 움직일 수 있다. 여기서는 맞는지만 본다.
 * 맞으면 서버에 로그인이 하나 새로 생기는데, 받은 표로 바로 그 로그인만 닫는다 (다른 기기와 이 기기의
 * 원래 로그인은 그대로다). 닫지 못해도 확인 결과는 같다. 받은 표는 어디에도 적어 두지 않는다.
 *
 * 비밀번호는 요청의 몸통에만 넣는다. 오류의 글이나 기록에는 넣지 않는다
 * (브라우저가 낸 원래의 오류도 그대로 넘기지 않고, 종류만 알린다).
 *
 * url, anonKey: config.js 의 서버 주소와 공개 열쇠. fetch: 통신 함수 (시험에서 바꿔 끼운다).
 * timeoutMs: 요청 하나를 기다리는 가장 긴 시간
 */
export function createAccountCheck({ url, anonKey, fetch = globalThis.fetch, timeoutMs = REQUEST_TIMEOUT } = {}) {
  const wait = waitOf(timeoutMs);
  const base = String(url || "").replace(/\/+$/, "");
  const unreachable = () => new RemoteError("network", "서버에 연결하지 못했습니다", { status: 0 });

  /** 확인하느라 생긴 로그인 하나를 닫는다. 실패해도, 답이 늦어도 그냥 지나간다. */
  async function leave(accessToken) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(wait, LEAVE_TIMEOUT));
    try {
      await fetch(`${base}/auth/v1/logout?scope=local`, {
        method: "POST",
        headers: { apikey: anonKey, Authorization: `Bearer ${accessToken}` },
        signal: controller.signal,
      });
    } catch {
      // 닫지 못해도 괜찮다. 그 로그인은 이 기기에 적어 두지 않았으므로 쓸 곳이 없고, 때가 되면 서버에서 끝난다.
    } finally {
      clearTimeout(timer);
    }
  }

  return async function checkAccount(email, password) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), wait);
    let status = 0;
    let session = null;
    try {
      const response = await fetch(`${base}/auth/v1/token?grant_type=password`, {
        method: "POST",
        headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
        signal: controller.signal,
      });
      status = response.status;
      if (status === 200) {
        try {
          session = await response.json();
        } catch (error) {
          // 답을 읽다가 끊겼으면 연결 문제다. 끝까지 받았는데 읽을 수 없는 답이면 서버 문제다 (아래에서 알린다).
          if (controller.signal.aborted) throw error;
        }
      }
    } catch {
      throw unreachable();
    } finally {
      clearTimeout(timer);
    }

    if (status === 200 && typeof session?.access_token === "string" && session.access_token) {
      await leave(session.access_token);
      return "ok";
    }
    if (status === 400) return "wrong";
    if (status === 429) return "limited";
    throw new RemoteError("server", "서버에 문제가 생겼습니다", { status });
  };
}
