// 올린 뒤 확인: 실제 주소가 이 저장소의 파일을 그대로 내주는지, 브라우저에서 로그인 화면까지 열리는지 본다.
// 읽기만 한다 (로그인하지 않고, 아무것도 저장하지 않는다).
//
//   node tools/check-live.cjs            # 기본 주소
//   node tools/check-live.cjs <주소>      # 다른 주소 (끝에 / 를 붙인다)
//
// 방금 올렸다면 배포에 1분쯤 걸린다. '다름'이 나오면 잠시 뒤 다시 돌려 본다.
// Playwright 가 필요하다 (작업 환경에 미리 설치된 것을 쓴다). 작업 환경의 연결 통로(HTTPS_PROXY)가 있으면 그것을 거친다.

const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { chromium } = require("playwright");

const ROOT = join(__dirname, "..");
const BASE = process.argv[2] || "https://halfgreen801.github.io/gaegol-storage/";

/** 앱의 파일은 아니지만 같은 주소에서 내주어야 하는 것 (맥의 설치 명령이 내려받는다) */
const EXTRA_FILES = ["mac/wiki-receiver.sh"];

/** sw.js 의 오프라인 보관 목록 = 앱을 이루는 파일들 */
function shellFiles() {
  const source = readFileSync(join(ROOT, "sw.js"), "utf8");
  const list = source.slice(source.indexOf("SHELL_FILES"), source.indexOf("];", source.indexOf("SHELL_FILES")));
  const files = [...list.matchAll(/"\.\/([^"]+)"/g)].map((match) => match[1]);
  return ["sw.js", ...files, ...EXTRA_FILES];
}

function proxyFromEnv() {
  const raw = process.env.HTTPS_PROXY || process.env.https_proxy || "";
  if (!raw) return undefined;
  const url = new URL(raw);
  const proxy = { server: `${url.protocol}//${url.host}` };
  if (url.username) {
    proxy.username = decodeURIComponent(url.username);
    proxy.password = decodeURIComponent(url.password);
  }
  return proxy;
}

async function main() {
  const files = shellFiles();
  const browser = await chromium.launch({ proxy: proxyFromEnv() });
  const problems = [];
  try {
    const page = await (await browser.newContext()).newPage();
    page.on("pageerror", (error) => problems.push(`화면 오류: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() === "error") problems.push(`브라우저 기록: ${message.text()}`);
    });

    await page.goto(BASE, { timeout: 45000 });
    // 로그인한 적 없는 새 브라우저이므로 로그인 화면이 나와야 한다
    await page.waitForSelector("#loginView:not([hidden])", { timeout: 30000 });
    if ((await page.evaluate(() => document.documentElement.dataset.app)) !== "started") problems.push("앱이 시작 표시를 남기지 않았다");
    if (!(await page.isHidden("#bootRetry"))) problems.push("'새로 고침' 안내가 떠 있다");

    // 실제 주소가 내주는 파일의 지문(SHA-256)을 브라우저에서 계산해, 이 저장소의 파일과 견준다
    const stamp = Date.now();
    const served = await page.evaluate(
      async ({ names, tag }) => {
        const hex = (buffer) => [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
        const out = {};
        for (const name of names) {
          try {
            const response = await fetch(`${name}?check=${tag}`, { cache: "no-store" });
            const body = await response.arrayBuffer();
            out[name] = { status: response.status, type: response.headers.get("content-type") || "", hash: hex(await crypto.subtle.digest("SHA-256", body)) };
          } catch (error) {
            out[name] = { status: 0, type: "", hash: "", error: String(error) };
          }
        }
        return out;
      },
      { names: files, tag: stamp },
    );
    let same = 0;
    for (const name of files) {
      const local = createHash("sha256").update(readFileSync(join(ROOT, name))).digest("hex");
      const remote = served[name];
      if (remote.status === 200 && remote.hash === local) same += 1;
      else problems.push(`다름: ${name} (응답 ${remote.status}${remote.error ? ", " + remote.error : ""})`);
      if (name.endsWith(".js") && remote.status === 200 && !/javascript/i.test(remote.type)) problems.push(`형식이 스크립트가 아님: ${name} → ${remote.type}`);
    }
    console.log(`${BASE}`);
    console.log(`파일 ${files.length}개 중 ${same}개가 이 저장소의 파일과 같음`);
  } finally {
    await browser.close();
  }
  if (problems.length) {
    console.log("문제:");
    for (const problem of problems) console.log("  - " + problem);
    process.exitCode = 1;
  } else {
    console.log("로그인 화면까지 문제없이 열림");
  }
}

main().catch((error) => {
  console.log("확인하지 못함: " + String(error.message).split("\n")[0]);
  process.exitCode = 1;
});
