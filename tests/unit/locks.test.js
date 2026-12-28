import assert from "node:assert/strict";
import { createHash, pbkdf2Sync } from "node:crypto";
import test from "node:test";

import { folderId } from "../../js/core/folders.js";
import {
  checkPin,
  cleanPin,
  createLock,
  editLock,
  findLockProblem,
  guardFolderChange,
  LOCK_CODEC,
  lockArea,
  lockFromRow,
  lockId,
  lockToRow,
  makeVerifier,
  parseVerifier,
  PIN_ITERATIONS,
  PIN_MAX,
  PIN_MIN,
  pinOf,
} from "../../js/core/locks.js";

const T0 = Date.UTC(2026, 11, 27, 9, 0, 0);
const USER = "3f2b8c1e-5d4a-4f6b-9a7c-0e1d2c3b4a59";
const iso = (ms) => new Date(ms).toISOString();
/** 시험에서는 되풀이 횟수를 가장 작게 한다 (실제 횟수로는 한 번에 0.1초쯤 걸린다) */
const QUICK = { iterations: 1000 };
const SALT = Uint8Array.from({ length: 16 }, (_, n) => n * 7 + 1);
const fixedSalt = (bytes) => bytes.set(SALT);
const b64url = (bytes) => Buffer.from(bytes).toString("base64url");
/** 서버에서 받은 것 같은 잠금 줄 */
const folderLock = (path, extra = {}) => ({ ...createLock({ id: lockId(USER, "folder", path), kind: "folder", path }, T0), dirty: 0, rev: 1, ...extra });
const pinLock = (secret, extra = {}) => ({ ...createLock({ id: lockId(USER, "pin"), kind: "pin", secret }, T0), dirty: 0, rev: 1, ...extra });

// ------------------------------------------------------------ 잠금 줄

test("잠금 식별자: 같은 사용자의 같은 종류·경로는 늘 같고, 폴더 식별자와는 겹치지 않는다", () => {
  const id = lockId(USER, "folder", "개발/웹");
  // 이 값들이 바뀌면 이미 쓰고 있는 기기들과 식별자가 어긋난다. 계산법을 바꾸지 않는다.
  assert.equal(id, "a3f62c38-add1-897f-9958-917ab2d4fb54");
  assert.equal(lockId(USER, "pin"), "eb0f8652-606c-8712-930d-c388ca572b8a");
  assert.equal(lockId(USER, "pin", ""), lockId(USER, "pin"));
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

  // 계산법: 'gaegol-storage/lock', 사용자, 종류, 경로를 줄바꿈으로 이은 글의 SHA-256 앞 16바이트
  const expected = (kind, path) => {
    const hash = createHash("sha256").update(`gaegol-storage/lock\n${USER}\n${kind}\n${path}`).digest();
    hash[6] = (hash[6] & 0x0f) | 0x80;
    hash[8] = (hash[8] & 0x3f) | 0x80;
    const hex = hash.subarray(0, 16).toString("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };
  assert.equal(id, expected("folder", "개발/웹"));
  assert.equal(lockId(USER, "pin"), expected("pin", ""));

  assert.equal(lockId(USER.toUpperCase(), "folder", "개발/웹"), id, "사용자 식별자의 대소문자는 가리지 않는다");
  assert.notEqual(lockId(USER, "folder", "개발/웹 "), id);
  assert.notEqual(lockId(USER, "folder", "개발"), id);
  assert.notEqual(lockId("00000000-0000-4000-8000-000000000001", "folder", "개발/웹"), id, "사용자마다 다르다");
  assert.notEqual(lockId(USER, "pin", "개발/웹"), id, "종류가 다르면 다르다");
  assert.notEqual(id, folderId(USER, "개발/웹"), "같은 경로의 폴더 줄과 식별자가 겹치지 않는다");
  assert.notEqual(lockId(USER, "pin"), folderId(USER, ""));
});

test("잠금 줄 만들기와 고치기", () => {
  const made = createLock({ id: lockId(USER, "folder", "개인"), kind: "folder", path: "개인" }, T0);
  assert.deepEqual(made, {
    id: lockId(USER, "folder", "개인"),
    kind: "folder",
    path: "개인",
    secret: "",
    createdAt: iso(T0),
    editedAt: iso(T0),
    deletedAt: null,
    rev: 0,
    updatedAt: null,
    dirty: 1,
    syncError: null,
  });
  const pin = createLock({ id: lockId(USER, "pin"), kind: "pin", secret: "확인값" }, T0);
  assert.equal(pin.path, "");
  assert.equal(pin.secret, "확인값");

  // 풀기: 지운 시각을 적고, 수정 시각이 새로워지고, 올릴 것으로 표시된다
  const synced = { ...made, dirty: 0, rev: 7, syncError: "예전 오류" };
  const off = editLock(synced, { deletedAt: iso(T0 + 5000) }, T0 + 5000);
  assert.equal(off.ok, true);
  assert.equal(off.item.deletedAt, iso(T0 + 5000));
  assert.equal(off.item.editedAt, iso(T0 + 5000));
  assert.equal(off.item.dirty, 1);
  assert.equal(off.item.syncError, null);
  assert.equal(off.item.rev, 7, "서버 번호는 그대로");
  assert.equal(off.item.createdAt, iso(T0));
  assert.equal(synced.deletedAt, null, "받은 줄은 건드리지 않는다");

  // 다시 잠그기, 확인값 바꾸기
  assert.equal(editLock(off.item, { deletedAt: null }, T0 + 6000).item.deletedAt, null);
  const changed = editLock(pin, { secret: "새 확인값" }, T0 + 1000).item;
  assert.equal(changed.secret, "새 확인값");
  assert.equal(changed.kind, "pin");

  // 시계가 뒤로 가 있어도 수정 시각은 앞선 것보다 뒤다 (서버가 '더 오래된 수정'이라며 버리지 않게)
  const late = { ...made, editedAt: iso(T0 + 60000) };
  assert.equal(editLock(late, { deletedAt: iso(T0) }, T0).item.editedAt, iso(T0 + 60001));
  // 고칠 칸이 아닌 것은 바뀌지 않는다
  const same = editLock(made, { path: "다른 곳", kind: "pin", id: "x" }, T0 + 1).item;
  assert.deepEqual([same.path, same.kind, same.id], ["개인", "folder", made.id]);
});

test("서버 줄과 바꾸기: 올릴 때는 서버가 정하는 칸을 빼고, 받을 때는 받은 그대로 둔다", () => {
  const made = { ...createLock({ id: lockId(USER, "folder", "개인/사진"), kind: "folder", path: "개인/사진" }, T0), deletedAt: iso(T0 + 1) };
  assert.deepEqual(lockToRow(made), {
    id: made.id,
    kind: "folder",
    path: "개인/사진",
    secret: "",
    created_at: iso(T0),
    edited_at: iso(T0),
    deleted_at: iso(T0 + 1),
  });
  const back = lockFromRow({ ...lockToRow(made), rev: "12", updated_at: "2026-12-27T09:00:05+00:00" });
  assert.deepEqual(back, { ...made, rev: 12, updatedAt: iso(T0 + 5000), dirty: 0 });

  // 경로와 종류는 다듬지 않는다: 이상한 줄이 다듬어져 엉뚱한 폴더를 잠그면 안 된다
  const odd = lockFromRow({ id: "x", kind: "later", path: " 개인//사진 ", secret: "s", edited_at: iso(T0), rev: 1 });
  assert.equal(odd.kind, "later");
  assert.equal(odd.path, " 개인//사진 ");
  assert.equal(odd.secret, "s");
  // 빠진 칸이 있어도 멈추지 않는다
  const bare = lockFromRow({ id: "y" });
  assert.deepEqual(bare, {
    id: "y",
    kind: "",
    path: "",
    secret: "",
    createdAt: iso(0),
    editedAt: iso(0),
    deletedAt: null,
    rev: 0,
    updatedAt: null,
    dirty: 0,
    syncError: null,
  });
  assert.equal(lockFromRow({ id: "z", edited_at: iso(T0) }).createdAt, iso(T0), "만든 때가 없으면 고친 때로");
});

test("서버가 받지 않을 줄을 미리 알아본다 (서버 표의 제약과 같은 것을 본다)", async () => {
  const secret = await makeVerifier("1234", QUICK);
  assert.equal(findLockProblem(folderLock("개인")), null);
  assert.equal(findLockProblem(folderLock("개인/사진 모음")), null);
  assert.equal(findLockProblem(folderLock("가".repeat(200))), null);
  assert.equal(findLockProblem(pinLock(secret)), null);
  // 서버는 횟수의 범위를 보지 않고 자릿수(4~7)만 본다
  assert.equal(findLockProblem(pinLock(secret.replace(":1000:", ":0001:"))), null);
  assert.equal(findLockProblem(pinLock(secret.replace(":1000:", ":9999999:"))), null);

  for (const [what, row] of [
    ["빈 경로", folderLock("")],
    ["너무 긴 경로", folderLock("가".repeat(201))],
    ["빗금으로 시작", folderLock("/개인")],
    ["빗금으로 끝", folderLock("개인/")],
    ["빈 단계", folderLock("개인//사진")],
    ["폴더 잠금에 확인값", folderLock("개인", { secret })],
    ["잠금 번호 줄에 경로", pinLock(secret, { path: "개인" })],
    ["빈 확인값", pinLock("")],
    ["모양이 다른 확인값", pinLock("1234")],
    ["횟수가 세 자리", pinLock(secret.replace(":1000:", ":999:"))],
    ["횟수가 여덟 자리", pinLock(secret.replace(":1000:", ":10000000:"))],
    ["확인값 뒤에 줄바꿈", pinLock(secret + "\n")],
    ["확인값 앞에 빈칸", pinLock(" " + secret)],
    ["소금이 짧다", pinLock(secret.replace(/:[^:]{22}:/, ":" + "A".repeat(21) + ":"))],
    ["결과가 길다", pinLock(secret + "A")],
    ["모르는 종류", { ...folderLock("개인"), kind: "note" }],
    ["종류 없음", { ...folderLock("개인"), kind: undefined }],
    ["날짜 없음", { ...folderLock("개인"), editedAt: "" }],
    ["날짜가 아님", { ...folderLock("개인"), createdAt: "어제" }],
  ]) {
    assert.equal(typeof findLockProblem(row), "string", what);
  }
  // 글자 수는 서버처럼 '글자'로 센다 (이모지 하나는 한 글자)
  assert.equal(findLockProblem(folderLock("🐸".repeat(200))), null);
  assert.equal(typeof findLockProblem(folderLock("🐸".repeat(201))), "string");

  assert.equal(LOCK_CODEC.toRow, lockToRow);
  assert.equal(LOCK_CODEC.findProblem, findLockProblem);
  assert.ok(Object.isFrozen(LOCK_CODEC));
  // 항목보다 먼저 올라가야 하는 줄: 살아 있는 줄(잠근 폴더, 잠금 번호). 푼 잠금은 제 차례에 올라간다.
  const live = createLock({ id: lockId(USER, "folder", "개인"), kind: "folder", path: "개인" }, T0);
  const code = createLock({ id: lockId(USER, "pin"), kind: "pin", secret: "pbkdf2-sha256:1000:" + "A".repeat(22) + ":" + "B".repeat(43) }, T0);
  assert.equal(LOCK_CODEC.goesFirst(live), true);
  assert.equal(LOCK_CODEC.goesFirst(code), true);
  assert.equal(LOCK_CODEC.goesFirst(editLock(live, { deletedAt: T0 + 1000 }, T0 + 1000).item), false);
  assert.equal(LOCK_CODEC.goesFirst(editLock(code, { deletedAt: T0 + 1000 }, T0 + 1000).item), false);
});

// ------------------------------------------------------------ 잠금 번호

test("잠금 번호 살피기: 숫자만, 4자리에서 12자리", () => {
  assert.equal(PIN_MIN, 4);
  assert.equal(PIN_MAX, 12);
  assert.deepEqual(cleanPin("1234"), { ok: true, pin: "1234" });
  assert.deepEqual(cleanPin("000000"), { ok: true, pin: "000000" }, "0 으로 시작해도 글자 그대로 둔다");
  assert.deepEqual(cleanPin("123456789012"), { ok: true, pin: "123456789012" });
  assert.deepEqual(cleanPin(123456), { ok: true, pin: "123456" });
  assert.deepEqual(cleanPin("  1234\n"), { ok: true, pin: "1234" }, "앞뒤의 빈칸은 뗀다");

  for (const empty of ["", "   ", null, undefined]) assert.deepEqual(cleanPin(empty), { ok: false, reason: "empty" });
  for (const bad of ["12a4", "12 34", "1234-", "-1234", "12.34", "１２３４", "١٢٣٤", "abcd", "1234\u200b", "0x1234"]) {
    assert.deepEqual(cleanPin(bad), { ok: false, reason: "digits" }, JSON.stringify(bad));
  }
  for (const short of ["1", "12", "123"]) assert.deepEqual(cleanPin(short), { ok: false, reason: "short" });
  assert.deepEqual(cleanPin("1234567890123"), { ok: false, reason: "long" });
  assert.deepEqual(cleanPin("1".repeat(500)), { ok: false, reason: "long" });
});

test("확인값 만들기: 정해진 모양이고, 알려진 계산(PBKDF2-HMAC-SHA256)과 같은 값이다", async () => {
  const verifier = await makeVerifier("482913", { iterations: 1000, random: fixedSalt });
  const expected = pbkdf2Sync("482913", SALT, 1000, 32, "sha256");
  assert.equal(verifier, `pbkdf2-sha256:1000:${b64url(SALT)}:${b64url(expected)}`);
  assert.match(verifier, /^pbkdf2-sha256:1000:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]{43}$/, "채움 글자(=)가 없다");

  // 횟수가 다르면 값도 다르다
  const more = await makeVerifier("482913", { iterations: 1001, random: fixedSalt });
  assert.equal(more, `pbkdf2-sha256:1001:${b64url(SALT)}:${b64url(pbkdf2Sync("482913", SALT, 1001, 32, "sha256"))}`);

  // 소금은 만들 때마다 새로 뽑는다: 같은 번호라도 확인값이 다르다
  const a = await makeVerifier("482913", QUICK);
  const b = await makeVerifier("482913", QUICK);
  assert.notEqual(a, b);
  assert.notEqual(a.split(":")[2], b.split(":")[2]);

  // 바이트의 모든 값이 글자로 바뀌었다가 그대로 돌아온다 (62, 63 번째 글자인 - 와 _ 포함)
  const edge = Uint8Array.from([0xfb, 0xff, 0xfe, 0x00, 0x3e, 0x3f, 0xf8, 0x01, 0x80, 0x7f, 0xff, 0xff, 0xfa, 0x10, 0x00, 0xff]);
  const withEdge = await makeVerifier("0000", { iterations: 1000, random: (bytes) => bytes.set(edge) });
  assert.equal(withEdge.split(":")[2], b64url(edge));
  assert.match(withEdge.split(":")[2], /[-_]/);
  assert.deepEqual([...parseVerifier(withEdge).salt], [...edge]);
});

test("확인값 만들기: 쓸 수 없는 잠금 번호나 횟수로는 만들지 않고, 오류 글에 번호를 넣지 않는다", async () => {
  // (오류 글에는 자릿수 4 와 12 가 들어 있으므로, 그 숫자가 없는 값으로 본다)
  for (const bad of ["", "77", "77ab", "7777777777777", null]) {
    await assert.rejects(makeVerifier(bad, QUICK), (error) => {
      assert.ok(error instanceof Error);
      if (bad) assert.ok(!error.message.includes(bad) && !error.message.includes("77"), "오류 글에 넣은 값이 없다");
      return true;
    });
  }
  for (const iterations of [0, 999, 5000001, 1000.5, "1000", NaN]) {
    await assert.rejects(makeVerifier("1234", { iterations }), /되풀이 횟수/, String(iterations));
  }
  // 계산 도구가 없는 브라우저: 까닭을 알리는 오류
  await assert.rejects(makeVerifier("1234", { iterations: 1000, subtle: null }), /쓸 수 없습니다/);
});

test("확인값 만들기: 따로 정하지 않으면 실제 횟수(60만 번)로 만들고, 그 확인값으로 번호가 확인된다", async () => {
  assert.equal(PIN_ITERATIONS, 600000);
  const verifier = await makeVerifier("2580");
  assert.match(verifier, /^pbkdf2-sha256:600000:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]{43}$/);
  const parsed = parseVerifier(verifier);
  assert.equal(parsed.iterations, 600000);
  assert.deepEqual(Buffer.from(parsed.hash), pbkdf2Sync("2580", parsed.salt, 600000, 32, "sha256"));
  assert.equal(await checkPin("2580", verifier), true);
  assert.equal(await checkPin("2581", verifier), false);
});

test("확인값 읽기: 모양이 조금이라도 다르면 읽지 않는다", async () => {
  const verifier = await makeVerifier("1234", { iterations: 1000, random: fixedSalt });
  const [, , salt, hash] = verifier.split(":");
  const parsed = parseVerifier(verifier);
  assert.equal(parsed.iterations, 1000);
  assert.ok(parsed.salt instanceof Uint8Array && parsed.hash instanceof Uint8Array);
  assert.equal(parsed.salt.length, 16);
  assert.equal(parsed.hash.length, 32);
  assert.deepEqual([...parsed.salt], [...SALT]);
  assert.deepEqual(Buffer.from(parsed.hash), pbkdf2Sync("1234", SALT, 1000, 32, "sha256"));

  // 횟수는 1000 번에서 500만 번까지만
  assert.equal(parseVerifier(`pbkdf2-sha256:5000000:${salt}:${hash}`).iterations, 5000000);
  for (const iterations of ["999", "5000001", "9999999", "10000000", "0", "", "01000", "0999", "1e3", "1000.0", "-1000", "+1000", " 1000", "１０００"]) {
    assert.equal(parseVerifier(`pbkdf2-sha256:${iterations}:${salt}:${hash}`), null, `횟수 '${iterations}'`);
  }
  for (const [what, text] of [
    ["다른 방식", verifier.replace("pbkdf2-sha256", "pbkdf2-sha512")],
    ["대문자", verifier.replace("pbkdf2-sha256", "PBKDF2-SHA256")],
    ["소금이 한 글자 짧다", `pbkdf2-sha256:1000:${salt.slice(1)}:${hash}`],
    ["소금이 한 글자 길다", `pbkdf2-sha256:1000:${salt}A:${hash}`],
    ["결과가 한 글자 짧다", `pbkdf2-sha256:1000:${salt}:${hash.slice(1)}`],
    ["결과가 한 글자 길다", `pbkdf2-sha256:1000:${salt}:${hash}A`],
    ["채움 글자", `pbkdf2-sha256:1000:${salt}==:${hash}=`],
    ["보통 base64 글자(+)", `pbkdf2-sha256:1000:${"+".repeat(22)}:${hash}`],
    ["보통 base64 글자(/)", `pbkdf2-sha256:1000:${salt}:${"/".repeat(43)}`],
    ["칸이 모자람", `pbkdf2-sha256:1000:${salt}`],
    ["칸이 남음", verifier + ":더"],
    ["앞에 빈칸", " " + verifier],
    ["뒤에 줄바꿈", verifier + "\n"],
    ["빈 글자", ""],
    ["잠금 번호 그대로", "1234"],
  ]) {
    assert.equal(parseVerifier(text), null, what);
  }
  for (const notText of [null, undefined, 1234, {}, [verifier], new String(verifier)]) assert.equal(parseVerifier(notText), null);
});

test("잠금 번호 확인: 맞는 번호만 참이고, 읽을 수 없는 확인값이나 쓸 수 없는 번호는 거짓이다", async () => {
  const verifier = await makeVerifier("482913", QUICK);
  assert.equal(await checkPin("482913", verifier), true);
  assert.equal(await checkPin(" 482913 ", verifier), true, "앞뒤 빈칸은 뗀다");
  assert.equal(await checkPin(482913, verifier), true);
  for (const wrong of ["482914", "48291", "4829130", "0482913", "000000", "482913a", "", null, undefined, "1".repeat(13)]) {
    assert.equal(await checkPin(wrong, verifier), false, JSON.stringify(wrong));
  }
  for (const broken of ["", null, undefined, "482913", verifier.slice(0, -1), verifier + "A", verifier.replace(":1000:", ":999:")]) {
    assert.equal(await checkPin("482913", broken), false, JSON.stringify(broken));
  }

  // 0 으로 시작하는 번호는 0 을 뗀 번호와 다르다
  const zeros = await makeVerifier("0012", QUICK);
  assert.equal(await checkPin("0012", zeros), true);
  assert.equal(await checkPin("12", zeros), false);
  assert.equal(await checkPin("00012", zeros), false);

  // 확인값에 적힌 횟수로 견준다 (횟수의 기본값을 나중에 바꿔도 예전 확인값을 쓸 수 있다)
  const other = await makeVerifier("482913", { iterations: 2345 });
  assert.equal(await checkPin("482913", other), true);
  assert.equal(await checkPin("482913", other.replace(":2345:", ":2346:")), false, "횟수가 다르면 값이 다르다");

  // 결과의 어느 바이트가 달라도 틀린 것이다 (맨 앞, 가운데, 맨 끝)
  const { salt, hash } = parseVerifier(verifier);
  for (const at of [0, 15, 31]) {
    const bent = Uint8Array.from(hash);
    bent[at] ^= 0x01;
    assert.equal(await checkPin("482913", `pbkdf2-sha256:1000:${b64url(salt)}:${b64url(bent)}`), false, `바이트 ${at}`);
  }
  // 소금이 다르면 같은 번호라도 맞지 않는다
  const otherSalt = Uint8Array.from(salt);
  otherSalt[0] ^= 0xff;
  assert.equal(await checkPin("482913", `pbkdf2-sha256:1000:${b64url(otherSalt)}:${b64url(hash)}`), false);

  // 계산 도구가 없으면 '틀렸다'고 하지 않고 오류를 낸다
  await assert.rejects(checkPin("482913", verifier, { subtle: null }), /쓸 수 없습니다/);
});

test("지금 쓰는 잠금 번호의 확인값: 살아 있고 읽을 수 있는 것 가운데 가장 나중에 고친 것", async () => {
  const first = await makeVerifier("1111", QUICK);
  const second = await makeVerifier("2222", QUICK);
  const third = await makeVerifier("3333", QUICK);
  assert.equal(pinOf([]), "");
  assert.equal(pinOf([folderLock("개인")]), "", "폴더 잠금 줄은 잠금 번호가 아니다");
  assert.equal(pinOf([pinLock(first)]), first);
  assert.equal(pinOf(new Map([["a", pinLock(first)]]).values()), first, "한 번만 돌 수 있는 것을 넘겨도 된다");

  // 줄이 여럿이면(다른 방법으로 들어온 줄) 나중에 고친 쪽
  const rows = [
    pinLock(first, { id: "aaaa", editedAt: iso(T0 + 1000) }),
    pinLock(second, { id: "bbbb", editedAt: iso(T0 + 3000) }),
    pinLock(third, { id: "cccc", editedAt: iso(T0 + 2000) }),
  ];
  assert.equal(pinOf(rows), second);
  assert.equal(pinOf([...rows].reverse()), second, "순서와 상관없다");
  // 고친 시각이 같으면 식별자가 큰 쪽 (어느 기기에서나 같은 줄을 고른다)
  const tied = [pinLock(first, { id: "aaaa" }), pinLock(third, { id: "cccc" }), pinLock(second, { id: "bbbb" })];
  assert.equal(pinOf(tied), third);
  assert.equal(pinOf([...tied].reverse()), third);

  // 지운 줄, 읽을 수 없는 확인값, 폴더 줄은 건너뛴다
  assert.equal(pinOf([pinLock(second, { deletedAt: iso(T0 + 9000), editedAt: iso(T0 + 9000) })]), "");
  assert.equal(
    pinOf([
      pinLock(first, { id: "aaaa", editedAt: iso(T0 + 1000) }),
      pinLock(second, { id: "bbbb", editedAt: iso(T0 + 9000), deletedAt: iso(T0 + 9000) }),
      pinLock("읽을 수 없는 값", { id: "cccc", editedAt: iso(T0 + 8000) }),
      pinLock(second.replace(":1000:", ":999:"), { id: "dddd", editedAt: iso(T0 + 7000) }),
      { ...folderLock("개인"), secret: third, editedAt: iso(T0 + 6000) },
      { ...pinLock(third, { id: "eeee", editedAt: iso(T0 + 5000) }), kind: "later" },
    ]),
    first,
  );
});

// ------------------------------------------------------------ 잠긴 범위

test("잠긴 범위: 잠근 폴더와 그 아래만 덮는다. 이름이 같은 글자로 시작할 뿐인 폴더는 아니다", () => {
  const area = lockArea([folderLock("개인"), folderLock("일/비밀")]);
  assert.deepEqual(area.paths, ["개인", "일/비밀"]);
  assert.equal(area.size, 2);
  assert.deepEqual(area.doors, ["개인", "일/비밀"]);

  assert.equal(area.has("개인"), true);
  assert.equal(area.has("개인/사진"), false, "바로 그 경로를 잠근 것만");
  assert.equal(area.has("일"), false);

  for (const inside of ["개인", "개인/사진", "개인/사진/여름", "일/비밀", "일/비밀/계약"]) {
    assert.equal(area.covers(inside), true, inside);
    assert.equal(area.touches(inside), true, inside);
  }
  for (const outside of ["개인사진", "개인 ", "개", "개인사진/여름", "일", "일/비밀번호", "일/공개", "사진/개인", "", "다른 곳"]) {
    assert.equal(area.covers(outside), false, JSON.stringify(outside));
    assert.equal(area.doorOf(outside), "", JSON.stringify(outside));
  }
  assert.equal(area.doorOf("개인/사진/여름"), "개인");
  assert.equal(area.doorOf("일/비밀/계약"), "일/비밀");
  assert.equal(area.isDoor("개인"), true);
  assert.equal(area.isDoor("개인/사진"), false);

  // 잠근 폴더를 품은 윗단계
  assert.equal(area.holds("일"), true);
  assert.equal(area.holds("일/비밀"), true, "자신이 잠근 폴더여도 품은 것이다");
  assert.equal(area.holds("개인"), true);
  for (const not of ["일/비밀/계약", "일/공개", "개인/사진", "개", "개인사진", "", "일/비"]) assert.equal(area.holds(not), false, JSON.stringify(not));
  assert.equal(area.touches("일"), true, "잠긴 범위 밖이어도 잠근 폴더를 품었으면 닿아 있다");
  assert.equal(area.touches("일/공개"), false);
  assert.equal(area.touches(""), false);

  // 값이 없거나 글자가 아니어도 멈추지 않는다
  for (const odd of [null, undefined, 0]) {
    assert.equal(area.covers(odd), false);
    assert.equal(area.has(odd), false);
    assert.equal(area.holds(odd), false);
    assert.equal(area.doorOf(odd), "");
    assert.equal(area.isDoor(odd), false);
  }
  assert.ok(Object.isFrozen(area) && Object.isFrozen(area.paths) && Object.isFrozen(area.doors));
});

test("잠긴 범위: 잠근 폴더 안에 또 잠근 폴더가 있으면 문은 가장 위의 것 하나다", () => {
  const area = lockArea([folderLock("가/나/다"), folderLock("가"), folderLock("가/나"), folderLock("라/마")]);
  assert.deepEqual(area.paths, ["가", "가/나", "가/나/다", "라/마"]);
  assert.deepEqual(area.doors, ["가", "라/마"]);
  assert.equal(area.size, 4);
  for (const path of ["가", "가/나", "가/나/다", "가/나/다/라", "가/바"]) assert.equal(area.doorOf(path), "가", path);
  assert.equal(area.has("가/나"), true);
  assert.equal(area.isDoor("가/나"), false, "잠갔지만 더 위에 잠근 폴더가 있다");
  assert.equal(area.isDoor("가"), true);
  assert.equal(area.isDoor("라/마"), true);
  assert.equal(area.isDoor("라"), false, "잠그지 않은 폴더는 문이 아니다");
  assert.equal(area.holds("가/나"), true);
  assert.equal(area.holds("라"), true);

  // 위의 잠금이 풀리면 아래 잠금이 문이 된다
  const below = lockArea([folderLock("가", { deletedAt: iso(T0 + 1) }), folderLock("가/나"), folderLock("가/나/다")]);
  assert.deepEqual(below.doors, ["가/나"]);
  assert.equal(below.covers("가"), false);
  assert.equal(below.covers("가/바"), false);
  assert.equal(below.doorOf("가/나/다"), "가/나");
  assert.equal(below.holds("가"), true);
});

test("잠긴 범위: 푼 잠금, 잠금 번호 줄, 모르는 종류, 앱의 모양이 아닌 경로는 없는 것으로 친다", () => {
  const area = lockArea([
    folderLock("풀었음", { deletedAt: iso(T0 + 1) }),
    pinLock("pbkdf2-sha256:1000:x:y", { path: "번호 줄의 경로" }),
    { ...folderLock("나중 종류"), kind: "later" },
    folderLock(""),
    folderLock("/앞 빗금"),
    folderLock("뒤 빗금/"),
    folderLock("빈//단계"),
    folderLock(" 앞 빈칸"),
    folderLock("두  칸"),
    folderLock("e\u0301"), // 풀어 쓴 글자: 앱은 늘 모아 쓴 꼴(NFC)로 적는다
    { ...folderLock("x"), path: null },
    { ...folderLock("x"), path: 5 },
    folderLock("멀쩡한 것"),
  ]);
  assert.deepEqual(area.paths, ["멀쩡한 것"]);
  for (const path of ["풀었음", "번호 줄의 경로", "나중 종류", "앞 빗금", "뒤 빗금", "빈", "빈/단계", "앞 빈칸", "두 칸", "\u00e9", "x"]) {
    assert.equal(area.covers(path), false, path);
    assert.equal(area.holds(path), false, path);
  }
  assert.equal(lockArea([]).size, 0);
  assert.equal(lockArea([]).covers("어디든"), false);
  assert.deepEqual(lockArea(new Map([["a", folderLock("개인")]]).values()).paths, ["개인"], "한 번만 돌 수 있는 것을 넘겨도 된다");
});

test("잠긴 범위: 같은 경로의 줄이 여럿이면 하나라도 살아 있을 때 잠긴 것이다", () => {
  const dead = folderLock("개인", { deletedAt: iso(T0 + 5000), editedAt: iso(T0 + 5000) });
  const stray = folderLock("개인", { id: "ffffffff-0000-4000-8000-000000000001", editedAt: iso(T0 + 1000) });
  assert.equal(lockArea([dead, stray]).has("개인"), true, "더 잠그는 쪽으로");
  assert.equal(lockArea([stray, dead]).has("개인"), true);
  assert.deepEqual(lockArea([stray, folderLock("개인")]).paths, ["개인"], "겹치지 않게 한 번만");
  assert.equal(lockArea([dead, { ...stray, deletedAt: iso(T0 + 6000) }]).size, 0);
});

// ------------------------------------------------------------ 해도 되는 일

test("폴더를 바꾸는 일: 잠금이 닫혀 있으면 잠긴 범위 안의 일을 막고, 열려 있으면 모두 된다", () => {
  const area = lockArea([folderLock("개인"), folderLock("개인/사진"), folderLock("일/비밀")]);
  const closed = (change) => guardFolderChange(area, false, change);
  const open = (change) => guardFolderChange(area, true, change);

  // 새 폴더
  assert.equal(closed({ kind: "create", parent: "" }), null);
  assert.equal(closed({ kind: "create", parent: "일" }), null);
  assert.equal(closed({ kind: "create", parent: "개인사진" }), null);
  assert.equal(closed({ kind: "create", parent: "개인" }), "locked-parent");
  assert.equal(closed({ kind: "create", parent: "개인/사진/여름" }), "locked-parent");
  assert.equal(closed({ kind: "create" }), null, "윗단계를 주지 않으면 맨 위");
  assert.equal(open({ kind: "create", parent: "개인" }), null);

  // 이름 바꾸기
  assert.equal(closed({ kind: "rename", path: "공개" }), null);
  assert.equal(closed({ kind: "rename", path: "일" }), null, "잠근 폴더를 품은 폴더는 바꿔도 된다 (잠금이 따라간다)");
  assert.equal(closed({ kind: "rename", path: "개인" }), "locked");
  assert.equal(closed({ kind: "rename", path: "일/비밀/계약" }), "locked");
  assert.equal(open({ kind: "rename", path: "개인" }), null);

  // 옮기기
  assert.equal(closed({ kind: "move", path: "공개", parent: "" }), null);
  assert.equal(closed({ kind: "move", path: "공개", parent: "일" }), null);
  assert.equal(closed({ kind: "move", path: "일", parent: "공개" }), null, "잠근 폴더를 품은 폴더는 옮겨도 된다");
  assert.equal(closed({ kind: "move", path: "개인", parent: "" }), "locked");
  assert.equal(closed({ kind: "move", path: "개인/사진", parent: "공개" }), "locked");
  assert.equal(closed({ kind: "move", path: "공개", parent: "개인" }), "locked-parent");
  assert.equal(closed({ kind: "move", path: "공개", parent: "일/비밀/계약" }), "locked-parent");
  assert.equal(closed({ kind: "move", path: "개인", parent: "일/비밀" }), "locked", "둘 다 걸리면 옮길 폴더 쪽 까닭");
  assert.equal(open({ kind: "move", path: "개인", parent: "일/비밀" }), null);
  assert.equal(open({ kind: "move", path: "공개", parent: "개인" }), null);

  // 지우기
  assert.equal(closed({ kind: "delete", path: "공개", target: "" }), null);
  assert.equal(closed({ kind: "delete", path: "공개", target: "개인" }), null, "잠긴 폴더로 항목을 보내는 것은 된다 (더 잠그는 쪽)");
  assert.equal(closed({ kind: "delete", path: "개인", target: "" }), "locked");
  assert.equal(closed({ kind: "delete", path: "개인/사진/여름", target: "" }), "locked");
  assert.equal(closed({ kind: "delete", path: "일", target: "" }), "holds-locked", "잠근 폴더를 품은 폴더는 지우지 못한다");
  assert.equal(closed({ kind: "delete", path: "일/공개", target: "" }), null);
  assert.equal(open({ kind: "delete", path: "개인", target: "" }), null);
  assert.equal(open({ kind: "delete", path: "일", target: "" }), null);

  // 순서: 문은 밖에서 보이므로 바꿔도 된다. 그 안쪽은 안 된다.
  assert.equal(closed({ kind: "reorder", path: "공개" }), null);
  assert.equal(closed({ kind: "reorder", path: "일" }), null);
  assert.equal(closed({ kind: "reorder", path: "개인" }), null);
  assert.equal(closed({ kind: "reorder", path: "일/비밀" }), null);
  assert.equal(closed({ kind: "reorder", path: "개인/사진" }), "locked", "잠갔어도 문이 아니면 안쪽이다");
  assert.equal(closed({ kind: "reorder", path: "개인/메모" }), "locked");
  assert.equal(open({ kind: "reorder", path: "개인/사진" }), null);
});

test("잠그기와 풀기: 이미 잠긴 범위는 또 잠그지 않고, 푸는 일은 잠금이 열려 있을 때만 된다", () => {
  const area = lockArea([folderLock("개인"), folderLock("개인/사진"), folderLock("일/비밀")]);
  for (const open of [false, true]) {
    assert.equal(guardFolderChange(area, open, { kind: "lock", path: "공개" }), null);
    assert.equal(guardFolderChange(area, open, { kind: "lock", path: "일" }), null, "잠근 폴더를 품은 폴더도 잠글 수 있다");
    assert.equal(guardFolderChange(area, open, { kind: "lock", path: "개인사진" }), null);
    assert.equal(guardFolderChange(area, open, { kind: "lock", path: "" }), "no-path");
    assert.equal(guardFolderChange(area, open, { kind: "lock" }), "no-path");
    assert.equal(guardFolderChange(area, open, { kind: "lock", path: "개인" }), "already-locked");
    assert.equal(guardFolderChange(area, open, { kind: "lock", path: "개인/메모" }), "already-locked");
    assert.equal(guardFolderChange(area, open, { kind: "lock", path: "일/비밀/계약" }), "already-locked");
  }
  // 풀기: 닫혀 있으면 무엇이든 'locked'
  for (const path of ["개인", "개인/사진", "공개", "개인/메모", ""]) {
    assert.equal(guardFolderChange(area, false, { kind: "unlock", path }), "locked", path);
  }
  assert.equal(guardFolderChange(area, true, { kind: "unlock", path: "개인" }), null);
  assert.equal(guardFolderChange(area, true, { kind: "unlock", path: "개인/사진" }), null, "안쪽에 따로 건 잠금도 풀 수 있다");
  assert.equal(guardFolderChange(area, true, { kind: "unlock", path: "개인/메모" }), "not-locked", "덮여 있을 뿐 직접 잠근 것이 아니다");
  assert.equal(guardFolderChange(area, true, { kind: "unlock", path: "공개" }), "not-locked");
  assert.equal(guardFolderChange(area, true, { kind: "unlock", path: "일" }), "not-locked");
  assert.equal(guardFolderChange(area, true, { kind: "unlock", path: "" }), "not-locked");

  // 모르는 일은 열려 있어도 막는다 (새 일을 더하며 빠뜨렸을 때 조용히 통과하지 않게)
  for (const open of [false, true]) {
    assert.equal(guardFolderChange(area, open, { kind: "explode", path: "공개" }), "unknown");
    assert.equal(guardFolderChange(area, open, {}), "unknown");
    assert.equal(guardFolderChange(area, open, null), "unknown");
  }
  // 잠금이 하나도 없으면 닫혀 있어도 폴더 일은 모두 된다
  const none = lockArea([]);
  for (const change of [
    { kind: "create", parent: "개인" },
    { kind: "rename", path: "개인" },
    { kind: "move", path: "개인", parent: "일" },
    { kind: "delete", path: "개인", target: "" },
    { kind: "reorder", path: "개인/사진" },
    { kind: "lock", path: "개인" },
  ]) {
    assert.equal(guardFolderChange(none, false, change), null, change.kind);
  }
});
