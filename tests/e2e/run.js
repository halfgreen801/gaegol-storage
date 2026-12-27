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
// --test-timeout 은 시험 하나뿐 아니라 파일 전체에도 걸린다 (넘으면 남은 시험을 돌리지 않고 파일이 실패한다).
// 전체는 3~4분쯤 걸린다. 여기서는 파일 전체의 제한(12분)을 두고, 시험 하나의 제한(3분)은 app.test.js 안에 있다.
const FILE_LIMIT = 12 * 60 * 1000;
const result = spawnSync(process.execPath, ["--test", "--test-concurrency=1", `--test-timeout=${FILE_LIMIT}`, file], { stdio: "inherit" });
process.exit(result.status ?? 1);
