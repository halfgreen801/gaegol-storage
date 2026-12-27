import assert from "node:assert/strict";
import test from "node:test";

import { displayHost, displayUrl, extractUrlFromText, parseUserUrl, urlKey } from "../../js/core/urls.js";

test("주소 정리: 앞머리가 없으면 https 를 붙인다", () => {
  assert.deepEqual(parseUserUrl("example.com/a"), { ok: true, url: "https://example.com/a" });
  assert.deepEqual(parseUserUrl("  https://Example.com  "), { ok: true, url: "https://example.com/" });
  assert.deepEqual(parseUserUrl("example.com:8080/x"), { ok: true, url: "https://example.com:8080/x" });
  assert.deepEqual(parseUserUrl("http://nas/files"), { ok: true, url: "http://nas/files" });
});

test("주소 정리: 웹 주소가 아닌 것은 거절한다", () => {
  assert.equal(parseUserUrl("").reason, "empty");
  assert.equal(parseUserUrl("   ").reason, "empty");
  assert.equal(parseUserUrl("메모").reason, "invalid");
  assert.equal(parseUserUrl("두 낱말").reason, "invalid");
  assert.equal(parseUserUrl("javascript:alert(1)").reason, "scheme");
  assert.equal(parseUserUrl("JavaScript:alert(1)").reason, "scheme");
  assert.equal(parseUserUrl("data:text/html,<b>x</b>").reason, "scheme");
  assert.equal(parseUserUrl("file:///etc/passwd").reason, "scheme");
  assert.equal(parseUserUrl("ftp://example.com/a").reason, "scheme");
  assert.equal(parseUserUrl("edge://settings").reason, "scheme");
  assert.equal(parseUserUrl("https://example.com/" + "a".repeat(2100)).reason, "too-long");
});

test("주소 정리: 추적 꼬리표만 지우고 나머지는 그대로 둔다", () => {
  assert.equal(
    parseUserUrl("https://example.com/a?utm_source=x&id=7&fbclid=abc&UTM_Medium=y#top").url,
    "https://example.com/a?id=7#top",
  );
  assert.equal(parseUserUrl("https://example.com/a?utm_source=x").url, "https://example.com/a");
  // 지울 것이 없으면 원래 표기를 건드리지 않는다
  assert.equal(parseUserUrl("https://example.com/a?q=a+b&x=%20").url, "https://example.com/a?q=a+b&x=%20");
  assert.equal(parseUserUrl("https://youtu.be/abc?si=keep").url, "https://youtu.be/abc?si=keep");
});

test("중복 열쇠: 같은 글은 같은 열쇠", () => {
  const same = [
    "https://www.example.com/post/1/",
    "http://example.com/post/1",
    "https://EXAMPLE.com/post/1?utm_campaign=x",
    "https://example.com/post/1#section-2",
  ];
  assert.equal(new Set(same.map(urlKey)).size, 1);
  assert.equal(urlKey("https://example.com/a?b=2&a=1"), urlKey("https://example.com/a?a=1&b=2"));
});

test("중복 열쇠: 다른 글은 다른 열쇠", () => {
  assert.notEqual(urlKey("https://example.com/a"), urlKey("https://example.com/b"));
  assert.notEqual(urlKey("https://example.com/a?id=1"), urlKey("https://example.com/a?id=2"));
  assert.notEqual(urlKey("https://example.com/Post"), urlKey("https://example.com/post"));
  assert.notEqual(urlKey("https://example.com:8443/a"), urlKey("https://example.com/a"));
  assert.notEqual(urlKey("https://app.example.com/#/inbox"), urlKey("https://app.example.com/#/sent"));
  assert.notEqual(urlKey("https://m.example.com/a"), urlKey("https://example.com/a"));
});

test("화면 표시용 이름", () => {
  assert.equal(displayHost("https://www.example.com/a"), "example.com");
  assert.equal(displayHost("엉터리"), "");
  assert.equal(displayUrl("https://www.example.com/"), "example.com");
  assert.equal(displayUrl("https://ko.wikipedia.org/wiki/%EA%B0%9C%EA%B5%AC%EB%A6%AC"), "ko.wikipedia.org/wiki/개구리");
  assert.equal(displayUrl("https://example.com/%E0%A4%A"), "example.com/%E0%A4%A");
});

test("공유받은 글에서 주소 찾기", () => {
  assert.deepEqual(extractUrlFromText("이 글 좋아요 https://example.com/a?x=1 꼭 보세요"), {
    url: "https://example.com/a?x=1",
    rest: "이 글 좋아요 꼭 보세요",
  });
  assert.equal(extractUrlFromText("(참고: https://example.com/a).").url, "https://example.com/a");
  assert.equal(
    extractUrlFromText("https://en.wikipedia.org/wiki/Frog_(disambiguation)").url,
    "https://en.wikipedia.org/wiki/Frog_(disambiguation)",
  );
  assert.deepEqual(extractUrlFromText("주소 없음"), { url: "", rest: "주소 없음" });
  assert.deepEqual(extractUrlFromText(null), { url: "", rest: "" });
});
