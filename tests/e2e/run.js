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

// 파일마다 따로 돌린다 (파일마다 제 데이터베이스와 흉내 서버, 브라우저를 띄운다).
//   app.test.js          보관함 전반 (4~5분쯤)
//   lock.test.js         폴더 잠금 (4분쯤)
//   lock-timing.test.js  폴더 잠금 가운데 때가 엇갈리는 경우들 (2분쯤)
// --test-timeout 은 시험 하나뿐 아니라 파일 전체에도 걸린다 (넘으면 남은 시험을 돌리지 않고 파일이 실패한다).
// 여기서는 파일 하나의 제한(12분)을 두고, 시험 하나의 제한(3분)은 각 시험 파일 안에 있다.
const FILES = ["app.test.js", "lock.test.js", "lock-timing.test.js"];
const FILE_LIMIT = 12 * 60 * 1000;

let failed = false;
for (const name of FILES) {
  const file = fileURLToPath(new URL(`./${name}`, import.meta.url));
  const started = Date.now();
  const result = spawnSync(process.execPath, ["--test", "--test-concurrency=1", `--test-timeout=${FILE_LIMIT}`, file], { stdio: "inherit" });
  console.log(`# ${name}: ${result.status === 0 ? "통과" : "실패"} (${Math.round((Date.now() - started) / 1000)}초)`);
  // 하나가 실패해도 나머지를 마저 돌려, 한 번에 다 볼 수 있게 한다.
  if (result.status !== 0) failed = true;
}
process.exit(failed ? 1 : 0);
