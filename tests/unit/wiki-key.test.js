// 지식창고 연결 열쇠: 만들기, 지문, 상태 글

import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import test from "node:test";

import { newWikiKey, WIKI_KEY_PATTERN, WIKI_KEY_PREFIX, wikiKeyHash, wikiStatusText, wikiTimeText } from "../../js/core/wiki-key.js";

test("새 열쇠는 gwk_ 로 시작하는 47자이고, 주소나 명령에 넣어도 깨지지 않는 글자만 쓴다", () => {
  const keys = new Set();
  for (let i = 0; i < 200; i += 1) {
    const key = newWikiKey();
    assert.equal(key.length, 47);
    assert.match(key, WIKI_KEY_PATTERN);
    assert.ok(key.startsWith(WIKI_KEY_PREFIX));
    assert.doesNotMatch(key, /[+/=\s]/);
    keys.add(key);
  }
  assert.equal(keys.size, 200, "매번 다르다");
});

test("열쇠는 무작위 32바이트(256비트)를 그대로 담는다", () => {
  const seen = [];
  const fake = {
    getRandomValues(bytes) {
      seen.push(bytes.length);
      for (let i = 0; i < bytes.length; i += 1) bytes[i] = 251 + (i % 5); // 251..255: + 와 / 로 바뀌는 값이 나오게
      return bytes;
    },
  };
  const key = newWikiKey(fake);
  assert.deepEqual(seen, [32]);
  const expected = Buffer.from(Array.from({ length: 32 }, (_, i) => 251 + (i % 5))).toString("base64url");
  assert.equal(key, "gwk_" + expected);
  assert.match(expected, /[-_]/, "이 값에는 - 나 _ 가 들어 있다 (바꿔 쓰기가 실제로 일어난다)");
  assert.deepEqual([...Buffer.from(key.slice(4), "base64url")], Array.from({ length: 32 }, (_, i) => 251 + (i % 5)), "되돌리면 같은 바이트");
});

test("지문은 SHA-256 을 16진수 소문자 64자로 적은 것이다", async () => {
  assert.equal(await wikiKeyHash("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(await wikiKeyHash(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  const key = newWikiKey();
  const hash = await wikiKeyHash(key);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(hash, createHash("sha256").update(key, "utf8").digest("hex"));
  // 한글도 UTF-8 바이트로 계산한다 (서버의 계산과 같은 방식)
  assert.equal(await wikiKeyHash("열쇠"), createHash("sha256").update("열쇠", "utf8").digest("hex"));
  assert.notEqual(await wikiKeyHash(key), await wikiKeyHash(key + " "));
  assert.equal(await wikiKeyHash(key, webcrypto), hash, "브라우저의 계산 도구를 넘겨도 같다");
});

test("때를 '2026-12-28 오전 6:05' 모양으로 적는다 (이 기기의 시간대)", () => {
  const at = (h, m) => new Date(2026, 11, 28, h, m, 0).toISOString();
  assert.equal(wikiTimeText(at(6, 5)), "2026-12-28 오전 6:05");
  assert.equal(wikiTimeText(at(0, 0)), "2026-12-28 오전 12:00");
  assert.equal(wikiTimeText(at(12, 30)), "2026-12-28 오후 12:30");
  assert.equal(wikiTimeText(at(23, 59)), "2026-12-28 오후 11:59");
  assert.equal(wikiTimeText(new Date(2026, 0, 2, 9, 7).toISOString()), "2026-01-02 오전 9:07");
  assert.equal(wikiTimeText(null), "");
  assert.equal(wikiTimeText(""), "");
  assert.equal(wikiTimeText("엉뚱한 값"), "");
});

test("상태 줄: 열쇠가 없을 때, 있을 때, 지식창고가 읽어 간 적이 있을 때", () => {
  assert.equal(wikiStatusText(null), "열쇠가 없습니다. 지식창고가 읽을거리를 가져가지 못합니다.");
  const made = new Date(2026, 11, 27, 21, 3).toISOString();
  const used = new Date(2026, 11, 28, 6, 5).toISOString();
  assert.equal(wikiStatusText({ created_at: made, last_used_at: null }), "열쇠 있음 · 만든 때 2026-12-27 오후 9:03 · 아직 읽어 간 적 없음");
  assert.equal(
    wikiStatusText({ created_at: made, last_used_at: used }),
    "열쇠 있음 · 만든 때 2026-12-27 오후 9:03 · 지식창고가 마지막으로 읽어 간 때 2026-12-28 오전 6:05",
  );
  assert.equal(wikiStatusText({ created_at: "", last_used_at: "" }), "열쇠 있음 · 아직 읽어 간 적 없음", "때를 모르면 빼고 적는다");
});
