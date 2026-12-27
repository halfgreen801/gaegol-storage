// 서버(Supabase)와 주고받는 부분. sync.js 가 쓰는 세 가지 일만 한다.

import { RemoteError } from "./sync.js";

export const TABLE = "storage_items";
const COLUMNS =
  "id,url,title,note,folder,tags,is_reading,reading_at,source,created_at,edited_at,deleted_at,updated_at,rev";
const PUSH_RETURN = "id,rev,edited_at,updated_at";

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

export function createRemote(client) {
  return {
    /** afterRev 보다 번호가 큰 줄을 번호 순서로 limit 개까지 */
    async pull(afterRev, limit) {
      const { data, error, status } = await client
        .from(TABLE)
        .select(COLUMNS)
        .gt("rev", afterRev)
        .order("rev", { ascending: true })
        .limit(limit);
      if (error) throw toRemoteError(error, status);
      return data || [];
    },

    /** 줄들을 올린다. 서버가 받아들인 줄의 번호와 시각을 돌려준다. */
    async push(rows) {
      const { data, error, status } = await client
        .from(TABLE)
        .upsert(rows, { onConflict: "id" })
        .select(PUSH_RETURN);
      if (error) throw toRemoteError(error, status);
      return data || [];
    },

    /** 표에 닿을 수 있는지만 본다 (연결 점검용) */
    async probe() {
      const { error, status } = await client.from(TABLE).select("id").limit(1);
      if (error) throw toRemoteError(error, status);
      return true;
    },
  };
}
