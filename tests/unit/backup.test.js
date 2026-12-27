import assert from "node:assert/strict";
import test from "node:test";

import { BACKUP_FOLDERS_MAX, buildBackup, parseBackup } from "../../js/core/backup.js";
import { liveFolders, ORDER_MAX, planRestore } from "../../js/core/folders.js";
import { planImport } from "../../js/core/importer.js";
import { createItem, trashItem } from "../../js/core/model.js";

const NOW = Date.UTC(2026, 11, 27, 9, 0, 0);

/** 폴더 줄 (기기 안 보관소에 들어 있는 모양) */
function folderRow(path, { sortOrder = null, deleted = false, at = NOW } = {}) {
  const iso = new Date(at).toISOString();
  return { id: "id-" + path + "-" + at, path, sortOrder, createdAt: iso, editedAt: iso, deletedAt: deleted ? iso : null, rev: 0, dirty: 1 };
}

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

test("백업에는 살아 있는 폴더의 경로와 직접 정한 순서가 들어간다 (빈 폴더 포함, 지운 폴더 제외)", () => {
  const a = createItem({ url: "https://example.com/a", folder: "개발/웹" }, NOW).item;
  const folders = [
    folderRow("여행", { sortOrder: 0 }),
    folderRow("개발", { sortOrder: 1 }),
    folderRow("개발/웹"),
    folderRow("지운 폴더", { deleted: true }),
    // 같은 경로의 줄이 둘이면 나중에 고친 줄을 따른다: 지웠다가 다시 만든 폴더는 살아 있다
    folderRow("다시 만든 폴더", { deleted: true, at: NOW - 5000 }),
    folderRow("다시 만든 폴더", { sortOrder: 2, at: NOW }),
  ];
  const backup = buildBackup([a], NOW, folders);
  assert.deepEqual(backup.folders, [
    { path: "개발", sortOrder: 1 },
    { path: "개발/웹", sortOrder: null },
    { path: "다시 만든 폴더", sortOrder: 2 },
    { path: "여행", sortOrder: 0 },
  ]);
  assert.deepEqual(Object.keys(backup.folders[0]), ["path", "sortOrder"], "식별자처럼 계정에 묶인 값은 넣지 않는다");

  const parsed = parseBackup(JSON.stringify(backup));
  assert.deepEqual(parsed.folders, backup.folders);

  // 빈 보관함에 되살리면 같은 폴더가 같은 순서로 생긴다
  const plan = planRestore({ items: [], folders: [] }, parsed.folders);
  assert.deepEqual(plan.folders, [
    { op: "order", path: "개발", sortOrder: 1 },
    { op: "order", path: "개발/웹", sortOrder: null },
    { op: "order", path: "다시 만든 폴더", sortOrder: 2 },
    { op: "order", path: "여행", sortOrder: 0 },
  ]);
  // 이미 있는 폴더는 건드리지 않는다 (지금 정해 둔 순서가 백업의 순서로 바뀌지 않는다)
  const existing = [folderRow("여행", { sortOrder: 7 }), folderRow("개발", { deleted: true })];
  assert.deepEqual(planRestore({ items: [], folders: existing }, parsed.folders).folders.map((f) => f.path), ["개발", "개발/웹", "다시 만든 폴더"]);
  assert.equal(liveFolders(existing).get("여행").sortOrder, 7);

  // 아래 폴더만 적힌 파일이면 윗단계 폴더도 함께 만든다 (이미 있는 윗단계는 그대로 둔다)
  assert.deepEqual(planRestore({ items: [], folders: [folderRow("가")] }, [{ path: "가/나/다", sortOrder: 4 }, { path: "라/마" }]).folders, [
    { op: "order", path: "가/나/다", sortOrder: 4 },
    { op: "order", path: "라/마", sortOrder: null },
    { op: "ensure", path: "가/나" },
    { op: "ensure", path: "라" },
  ]);
});

test("폴더 목록이 없는 옛 백업도 읽힌다", () => {
  const a = createItem({ url: "https://example.com/a", folder: "개발" }, NOW).item;
  const old = buildBackup([a], NOW);
  delete old.folders;
  const parsed = parseBackup(JSON.stringify(old));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.entries.length, 1);
  assert.deepEqual(parsed.folders, []);
  assert.deepEqual(buildBackup([a], NOW).folders, [], "폴더 줄을 넘기지 않으면 빈 목록");
});

test("백업의 폴더 목록이 이상해도 다듬어서 읽고, 끝없이 만들지는 않는다", () => {
  const read = (folders) => parseBackup(JSON.stringify({ app: "gaegol-storage", items: [], folders })).folders;
  assert.deepEqual(read("개발"), []);
  assert.deepEqual(read({ path: "개발" }), []);
  assert.deepEqual(read(null), []);
  assert.deepEqual(
    read([
      null,
      "개발",
      { path: 123 },
      { path: "   " },
      { path: " / / " },
      { path: "  개발 /  웹  ", sortOrder: 3 },
      { path: "개발/웹", sortOrder: 9 },
      { path: "음수", sortOrder: -1 },
      { path: "소수", sortOrder: 1.5 },
      { path: "글자", sortOrder: "2" },
      { path: "너무 큼", sortOrder: ORDER_MAX + 1 },
      { path: "가장 큼", sortOrder: ORDER_MAX },
      { path: "영", sortOrder: 0 },
      { path: "없음" },
      { path: "<script>alert(1)</script>", sortOrder: 1 },
    ]),
    [
      { path: "개발/웹", sortOrder: 3 },
      { path: "음수", sortOrder: null },
      { path: "소수", sortOrder: null },
      { path: "글자", sortOrder: null },
      { path: "너무 큼", sortOrder: null },
      { path: "가장 큼", sortOrder: ORDER_MAX },
      { path: "영", sortOrder: 0 },
      { path: "없음", sortOrder: null },
      // 꺾쇠는 그대로 글자다 (화면에는 글자로만 넣는다)
      { path: "<script>alert(1)</script>", sortOrder: 1 },
    ],
  );

  const long = read([{ path: "가".repeat(500) }]);
  assert.equal(Array.from(long[0].path).length, 200, "경로 길이는 항목의 폴더 칸과 같은 한도로 자른다");

  const many = Array.from({ length: BACKUP_FOLDERS_MAX + 50 }, (_, n) => ({ path: "폴더 " + n }));
  assert.equal(read(many).length, BACKUP_FOLDERS_MAX);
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
