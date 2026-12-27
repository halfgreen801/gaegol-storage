import assert from "node:assert/strict";
import test from "node:test";

import { buildBackup, parseBackup } from "../../js/core/backup.js";
import { planImport } from "../../js/core/importer.js";
import { createItem, trashItem } from "../../js/core/model.js";

const NOW = Date.UTC(2026, 11, 27, 9, 0, 0);

test("백업을 만들고 다시 읽는다", () => {
  const a = createItem({ url: "https://example.com/a", title: "가", folder: "f", tags: ["t"], isReading: true, note: "n" }, NOW).item;
  const b = trashItem(createItem({ url: "https://example.com/b" }, NOW).item, NOW + 1000);
  const backup = buildBackup([a, b], NOW + 2000);
  assert.equal(backup.app, "gaegol-storage");
  assert.equal(backup.exportedAt, new Date(NOW + 2000).toISOString());
  assert.ok(!("dirty" in backup.items[0]) && !("rev" in backup.items[0]), "기기 안에서만 쓰는 값은 넣지 않는다");

  const parsed = parseBackup(JSON.stringify(backup));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.skipped, 0);
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.entries[0].id, a.id);
  assert.equal(parsed.entries[0].readingAt, a.readingAt);
  assert.equal(parsed.entries[1].deletedAt, b.deletedAt);
});

test("빈 보관함에 백업을 넣으면 지우지 않은 항목이 돌아온다 (식별자는 새로 붙인다)", () => {
  const a = createItem({ url: "https://example.com/a", title: "가", isReading: true }, NOW).item;
  const b = trashItem(createItem({ url: "https://example.com/b" }, NOW).item, NOW + 1000);
  const { entries } = parseBackup(JSON.stringify(buildBackup([a, b], NOW)));
  const plan = planImport([], entries, { nowMs: NOW + 5000 });
  assert.equal(plan.items.length, 1);
  // 다른 계정의 백업일 수도 있다. 같은 식별자를 쓰면 그 계정의 줄과 겹쳐 서버가 거절한다.
  assert.notEqual(plan.items[0].id, a.id);
  assert.match(plan.items[0].id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(plan.items[0].dirty, 1);
  assert.equal(plan.items[0].createdAt, a.createdAt);
  assert.equal(plan.items[0].isReading, true);
  assert.equal(plan.items[0].readingAt, a.readingAt);
});

test("지운 항목이 남아 있는 보관함에 백업을 넣으면 새 항목으로 돌아오고, 이미 있으면 넣지 않는다", () => {
  const a = createItem({ url: "https://example.com/a", title: "가" }, NOW).item;
  const { entries } = parseBackup(JSON.stringify(buildBackup([a], NOW)));
  const plan = planImport([trashItem(a, NOW + 1000)], entries, { nowMs: NOW + 5000 });
  assert.equal(plan.items.length, 1);
  assert.notEqual(plan.items[0].id, a.id);
  assert.equal(planImport([a], entries, { nowMs: NOW }).duplicates, 1);
});

test("다른 파일과 망가진 내용은 받지 않는다", () => {
  assert.deepEqual(parseBackup("<html>"), { ok: false, reason: "not-json" });
  assert.deepEqual(parseBackup('{"app":"other","items":[]}'), { ok: false, reason: "not-backup" });
  assert.deepEqual(parseBackup("null"), { ok: false, reason: "not-backup" });
  const odd = parseBackup(JSON.stringify({
    app: "gaegol-storage",
    items: [
      null,
      { url: "javascript:alert(1)" },
      { url: "https://ok.example/", id: "<script>", title: 123, tags: "x", folder: ["a"], isReading: "yes", createdAt: "엉터리" },
    ],
  }));
  assert.equal(odd.skipped, 2);
  assert.deepEqual(odd.entries, [{
    id: null,
    url: "https://ok.example/",
    title: "123",
    note: "",
    folder: "a",
    tags: [],
    isReading: true,
    readingAt: null,
    source: "web",
    createdAt: null,
    deletedAt: null,
  }]);
});
