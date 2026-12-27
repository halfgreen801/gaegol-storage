// 브라우저 시험을 돌린다: npm run test:e2e
// Playwright 가 있어야 한다. 없으면 이유를 알리고 끝낸다 (단위 시험·DB 시험과 달리 선택 사항).

import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
try {
  require.resolve("playwright");
} catch {
  console.error("Playwright 를 찾지 못했습니다. 브라우저 시험은 Playwright 와 Chromium 이 설치된 환경에서만 돌릴 수 있습니다.");
  process.exit(1);
}

const file = fileURLToPath(new URL("./app.test.js", import.meta.url));
const result = spawnSync(process.execPath, ["--test", "--test-concurrency=1", "--test-timeout=180000", file], { stdio: "inherit" });
process.exit(result.status ?? 1);
