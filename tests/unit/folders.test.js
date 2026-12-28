import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";

import {
  buildFolderTree,
  chainOf,
  cleanFolderName,
  createFolder,
  editFolder,
  findFolderProblem,
  flattenTree,
  FOLDER_NAME_MAX,
  folderFromRow,
  folderId,
  folderToRow,
  isWithin,
  joinPath,
  liveFolders,
  nameOf,
  ORDER_MAX,
  parentOf,
  planAdopt,
  planRestore,
  sha256,
} from "../../js/core/folders.js";
import { createItem, trashItem } from "../../js/core/model.js";

const T0 = Date.UTC(2026, 11, 27, 9, 0, 0);
const USER = "3f2b8c1e-5d4a-4f6b-9a7c-0e1d2c3b4a59";
const iso = (ms) => new Date(ms).toISOString();
let clock = T0;
const item = (folder, extra = {}) => createItem({ url: `https://example.com/${(clock += 1)}`, title: folder, folder, ...extra }, clock).item;
/** 서버에서 받은 것 같은 폴더 줄 */
const row = (path, extra = {}) => ({ ...createFolder({ id: folderId(USER, path), path }, T0), dirty: 0, rev: 1, ...extra });
const paths = (nodes) => nodes.map((node) => node.path);

test("SHA-256: 내장 암호 기능과 같은 답을 낸다 (길이 경계, 한글, 이모지 포함)", () => {
  const hex = (bytes) => Buffer.from(bytes).toString("hex");
  const expect = (bytes) => createHash("sha256").update(bytes).digest("hex");
  assert.equal(hex(sha256(new Uint8Array(0))), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(hex(sha256(new TextEncoder().encode("abc"))), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  for (const text of ["개발/웹", "🐸 개골저장소 🐸", "a".repeat(1000)]) {
    const bytes = new TextEncoder().encode(text);
    assert.equal(hex(sha256(bytes)), expect(bytes), text);
  }
  // 한 덩어리(64바이트)의 경계 앞뒤 길이를 모두 본다
  for (const length of [1, 54, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 300]) {
    const bytes = new Uint8Array(randomBytes(length));
    assert.equal(hex(sha256(bytes)), expect(bytes), `길이 ${length}`);
  }
});

test("폴더 식별자: 같은 사용자의 같은 경로는 늘 같고, UUID 모양이다", () => {
  const id = folderId(USER, "개발/웹");
  // 이 값이 바뀌면 이미 쓰고 있는 기기들과 식별자가 어긋난다. 계산법을 바꾸지 않는다.
  assert.equal(id, "a84f7967-ddc6-8bb2-aefe-74985b30b072");
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(folderId(USER.toUpperCase(), "개발/웹"), id, "사용자 식별자의 대소문자는 가리지 않는다");
  assert.notEqual(folderId(USER, "개발/웹 "), id);
  assert.notEqual(folderId(USER, "개발"), id);
  assert.notEqual(folderId("11111111-2222-4333-8444-555555555555", "개발/웹"), id, "사용자가 다르면 다르다");
  // 다른 곳에서 따로 계산해도 같은 값이 나온다 (계산법을 글로 적은 것과 같다)
  const hash = createHash("sha256").update(`gaegol-storage/folder\n${USER}\n개발/웹`).digest();
  hash[6] = (hash[6] & 0x0f) | 0x80;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.toString("hex");
  assert.equal(id, `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`);
});

test("경로 다루기", () => {
  assert.equal(parentOf("개발/웹/CSS"), "개발/웹");
  assert.equal(parentOf("개발"), "");
  assert.equal(nameOf("개발/웹/CSS"), "CSS");
  assert.equal(nameOf("개발"), "개발");
  assert.equal(joinPath("", "개발"), "개발");
  assert.equal(joinPath("개발", "웹"), "개발/웹");
  assert.deepEqual(chainOf("개발/웹/CSS"), ["개발", "개발/웹", "개발/웹/CSS"]);
  assert.deepEqual(chainOf(""), []);
  assert.equal(isWithin("개발/웹", "개발"), true);
  assert.equal(isWithin("개발", "개발"), true);
  assert.equal(isWithin("개발자", "개발"), false);
  assert.equal(isWithin("개발", "개발/웹"), false);
});

test("폴더 이름 다듬기", () => {
  assert.deepEqual(cleanFolderName("  읽을   거리  "), { ok: true, name: "읽을 거리" });
  assert.deepEqual(cleanFolderName("개발/웹"), { ok: false, reason: "slash" });
  assert.deepEqual(cleanFolderName("   "), { ok: false, reason: "empty" });
  assert.deepEqual(cleanFolderName(null), { ok: false, reason: "empty" });
  assert.equal(cleanFolderName("가".repeat(FOLDER_NAME_MAX)).ok, true);
  assert.deepEqual(cleanFolderName("가".repeat(FOLDER_NAME_MAX + 1)), { ok: false, reason: "too-long" });
  assert.equal(cleanFolderName("🐸".repeat(FOLDER_NAME_MAX)).ok, true, "이모지도 한 글자로 센다");
});

test("폴더 줄: 만들기, 고치기, 서버 모양으로 바꾸기", () => {
  const made = createFolder({ id: folderId(USER, "개발"), path: "개발", sortOrder: 2 }, T0);
  assert.deepEqual(made, {
    id: folderId(USER, "개발"),
    path: "개발",
    sortOrder: 2,
    createdAt: iso(T0),
    editedAt: iso(T0),
    deletedAt: null,
    rev: 0,
    updatedAt: null,
    dirty: 1,
    syncError: null,
  });
  assert.deepEqual(folderToRow(made), {
    id: made.id,
    path: "개발",
    sort_order: 2,
    created_at: iso(T0),
    edited_at: iso(T0),
    deleted_at: null,
  });

  const clean = { ...made, dirty: 0, syncError: "전에 실패", rev: 7 };
  const moved = editFolder(clean, { sortOrder: 0 }, T0 + 5000).item;
  assert.equal(moved.sortOrder, 0);
  assert.equal(moved.editedAt, iso(T0 + 5000));
  assert.equal(moved.dirty, 1);
  assert.equal(moved.syncError, null);
  assert.equal(moved.rev, 7);
  assert.equal(moved.deletedAt, null);
  // 기기 시계가 뒤로 가 있어도 고친 시각은 뒤로 가지 않는다
  assert.equal(editFolder(moved, { deletedAt: iso(T0) }, T0).item.editedAt, iso(T0 + 5001));

  const back = folderFromRow({ ...folderToRow(moved), rev: 9, updated_at: iso(T0 + 6000) });
  assert.deepEqual(back, { ...moved, rev: 9, updatedAt: iso(T0 + 6000), dirty: 0 });
});

test("폴더 줄: 순서 값이 이상하면 '순서 없음'으로, 경로는 앱의 모양으로 다듬어 받는다", () => {
  for (const bad of [-1, ORDER_MAX + 1, "abc", NaN, null, undefined, ""]) {
    assert.equal(folderFromRow({ id: "x", path: "a", sort_order: bad }).sortOrder, null, String(bad));
  }
  assert.equal(folderFromRow({ id: "x", path: "a", sort_order: "3" }).sortOrder, 3);
  assert.equal(folderFromRow({ id: "x", path: "a", sort_order: 2.7 }).sortOrder, 2);
  assert.equal(folderFromRow({ id: "x", path: "/개발//웹/ " }).path, "개발/웹");
  assert.equal(folderFromRow({ id: "x", path: null }).path, "");
});

test("폴더 줄: 서버가 거절할 내용을 미리 가려낸다", () => {
  const ok = createFolder({ id: "x", path: "개발/웹" }, T0);
  assert.equal(findFolderProblem(ok), null);
  assert.ok(findFolderProblem({ ...ok, path: "" }));
  assert.ok(findFolderProblem({ ...ok, path: "개발//웹" }));
  assert.ok(findFolderProblem({ ...ok, path: " 개발" }));
  assert.ok(findFolderProblem({ ...ok, editedAt: "언젠가" }));
});

test("살아 있는 폴더: 같은 경로의 줄이 여럿이면 나중에 고친 줄이 대표한다", () => {
  const live = row("개발", { editedAt: iso(T0 + 1000) });
  const gone = row("자연", { deletedAt: iso(T0), editedAt: iso(T0) });
  assert.deepEqual([...liveFolders([live, gone]).keys()], ["개발"]);

  // 다른 방법으로 들어온 같은 경로의 줄 (식별자가 다르다)
  const strayGone = { ...row("개발"), id: "stray-1", deletedAt: iso(T0 + 2000), editedAt: iso(T0 + 2000) };
  assert.deepEqual([...liveFolders([live, strayGone]).keys()], [], "더 나중의 지운 줄이 이긴다");
  const strayOld = { ...strayGone, editedAt: iso(T0 + 500) };
  assert.deepEqual([...liveFolders([strayOld, live]).keys()], ["개발"], "더 오래된 지운 줄은 진다");
  assert.equal(liveFolders([strayOld, live]).get("개발"), live);
  assert.deepEqual([...liveFolders([{ ...live, path: "" }]).keys()], [], "경로가 빈 줄은 버린다");
});

test("폴더 나무: 항목만으로 (예전과 같은 모양)", () => {
  const items = [item("자연/양서류"), item("개발/웹"), item("개발/웹/CSS"), item(""), trashItem(item("개발"), clock + 1)];
  const tree = buildFolderTree(items);
  assert.deepEqual(tree.map((n) => [n.path, n.count, n.total]), [["개발", 0, 2], ["자연", 0, 1]]);
  const web = tree[0].children[0];
  assert.deepEqual([web.name, web.path, web.count, web.total], ["웹", "개발/웹", 1, 2]);
  assert.deepEqual(paths(web.children), ["개발/웹/CSS"]);
  assert.deepEqual(
    flattenTree(tree).map((n) => [n.path, n.depth, n.children]),
    [["개발", 0, 1], ["개발/웹", 1, 1], ["개발/웹/CSS", 2, 0], ["자연", 0, 1], ["자연/양서류", 1, 0]],
  );
});

test("폴더 나무: 직접 만든 빈 폴더가 보이고, 지운 폴더는 항목이 남아 있을 때만 보인다", () => {
  const items = [item("개발/웹")];
  const folders = [row("읽을거리"), row("자연/양서류"), row("옛것", { deletedAt: iso(T0) }), row("개발", { deletedAt: iso(T0) })];
  const tree = buildFolderTree(items, folders);
  assert.deepEqual(flattenTree(tree).map((n) => [n.path, n.total]), [
    ["개발", 1],
    ["개발/웹", 1],
    ["읽을거리", 0],
    ["자연", 0],
    ["자연/양서류", 0],
  ]);
});

test("폴더 나무: 직접 정한 순서가 먼저, 나머지는 가나다순으로 뒤에", () => {
  const folders = [
    row("하늘", { sortOrder: 0 }),
    row("가을", { sortOrder: 1 }),
    row("나무"),
    row("다람쥐"),
    row("가을/b", { sortOrder: 1 }),
    row("가을/a", { sortOrder: 1 }),
    row("가을/c", { sortOrder: 0 }),
  ];
  const tree = buildFolderTree([item("마을")], folders);
  assert.deepEqual(paths(tree), ["하늘", "가을", "나무", "다람쥐", "마을"]);
  // 같은 번호면 이름순 (두 기기가 따로 순서를 정해 번호가 겹쳐도 어디서나 같은 순서로 보인다)
  assert.deepEqual(paths(tree[1].children), ["가을/c", "가을/a", "가을/b"]);
  assert.equal(tree[0].sortOrder, 0);
  assert.equal(tree[2].sortOrder, null);
});

test("폴더 나무: 따로 알려 준 경로는 줄도 항목도 없어도 마디로 나온다 (닫힌 잠금의 문)", () => {
  const items = [item("개발/웹")];
  const folders = [row("자연", { sortOrder: 0 }), row("개인", { deletedAt: iso(T0) })];
  const tree = buildFolderTree(items, folders, ["개인", "일/비밀", "개발", ""]);
  assert.deepEqual(
    flattenTree(tree).map((n) => [n.path, n.count, n.total, n.children]),
    [
      ["자연", 0, 0, 0],
      ["개발", 0, 1, 1],
      ["개발/웹", 1, 1, 0],
      ["개인", 0, 0, 0],
      ["일", 0, 0, 1],
      ["일/비밀", 0, 0, 0],
    ],
    "항목이나 줄이 있는 폴더와 똑같이 자리 잡고, 이미 있는 폴더는 두 번 나오지 않는다",
  );
  assert.equal(tree.find((n) => n.path === "개인").sortOrder, null);
  // 알려 주지 않으면 예전과 같다
  assert.deepEqual(flattenTree(buildFolderTree(items, folders)).map((n) => n.path), ["자연", "개발", "개발/웹"]);
  assert.deepEqual(flattenTree(buildFolderTree(items, folders, [])).map((n) => n.path), ["자연", "개발", "개발/웹"]);
});

test("자동 등록: 줄이 한 번도 없던 경로만 폴더로 올린다", () => {
  const items = [item("개발/웹/CSS"), item("자연"), item("옛것/안"), trashItem(item("버린것"), clock + 1), item("")];
  const folders = [row("개발"), row("옛것", { deletedAt: iso(T0) }), row("읽기/나중")];
  const plan = planAdopt({ items, folders });
  assert.deepEqual(plan.folders, [
    { op: "adopt", path: "개발/웹" },
    { op: "adopt", path: "개발/웹/CSS" },
    // '옛것'은 지운 적이 있어 올리지 않지만, 그 아래의 새 경로는 올린다
    { op: "adopt", path: "옛것/안" },
    // 직접 만든 폴더의 윗단계
    { op: "adopt", path: "읽기" },
    { op: "adopt", path: "자연" },
  ]);
  assert.deepEqual(plan.items, []);
  assert.deepEqual(planAdopt({ items: [], folders: [] }).folders, []);
  // 한 번만 돌 수 있는 것을 넘겨도 된다
  const once = planAdopt({ items: new Map(items.map((i) => [i.id, i])).values(), folders: new Set(folders).values() });
  assert.equal(once.folders.length, 5);
});

test("백업의 폴더 되살리기: 지금 없는 폴더만 만든다", () => {
  const folders = [row("개발", { sortOrder: 3 }), row("옛것", { deletedAt: iso(T0) })];
  const plan = planRestore({ items: [], folders }, [
    { path: "개발", sortOrder: 0 },
    { path: "옛것", sortOrder: 1 },
    { path: " 자연 / 양서류 ", sortOrder: null },
    { path: "자연/양서류" },
    { path: "" },
    null,
  ]);
  assert.deepEqual(plan.folders, [
    { op: "order", path: "옛것", sortOrder: 1 },
    { op: "order", path: "자연/양서류", sortOrder: null },
    // 파일에 없는 윗단계 폴더도 함께 만든다
    { op: "ensure", path: "자연" },
  ]);
  assert.deepEqual(planRestore({ items: [], folders }, undefined).folders, []);
});
