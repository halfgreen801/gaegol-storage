// 시험용 서버. supabase/schema.sql 의 규칙(번호 붙이기, 나중 수정 우선, 시계 바로잡기)을
// 메모리 안에서 똑같이 따른다. 실제 SQL 이 같은 규칙인지는 tests/db 에서 따로 확인한다.

import { RemoteError } from "../../js/core/sync.js";

export class FakeServer {
  constructor() {
    this.rows = new Map();
    this.rev = 0;
    this.now = () => Date.now();
    this.calls = { pull: 0, push: 0 };
    this.failNext = [];
    this.rejectRow = null;
  }

  /** 다음 요청 n번을 주어진 오류로 실패시킨다 */
  fail(error, times = 1) {
    for (let i = 0; i < times; i += 1) this.failNext.push(error);
  }

  remote() {
    const server = this;
    const guard = () => {
      const error = server.failNext.shift();
      if (error) throw error;
    };
    return {
      async pull(afterRev, limit) {
        server.calls.pull += 1;
        guard();
        return [...server.rows.values()]
          .filter((row) => row.rev > afterRev)
          .sort((a, b) => a.rev - b.rev)
          .slice(0, limit)
          .map((row) => structuredClone(row));
      },
      async push(rows) {
        server.calls.push += 1;
        guard();
        if (server.rejectRow && rows.some(server.rejectRow)) {
          throw new RemoteError("data", "제약 조건 위반", { status: 400, code: "23514" });
        }
        const accepted = [];
        for (const incoming of rows) {
          const old = server.rows.get(incoming.id);
          let editedAt = incoming.edited_at;
          if (old && Date.parse(editedAt) < Date.parse(old.edited_at)) continue;
          if (Date.parse(editedAt) > server.now() + 5 * 60000) editedAt = new Date(server.now()).toISOString();
          server.rev += 1;
          const row = {
            ...structuredClone(incoming),
            edited_at: editedAt,
            updated_at: new Date(server.now()).toISOString(),
            rev: server.rev,
          };
          server.rows.set(row.id, row);
          accepted.push({ id: row.id, rev: row.rev, edited_at: row.edited_at, updated_at: row.updated_at });
        }
        return accepted;
      },
      async probe() {
        guard();
        return true;
      },
    };
  }
}
