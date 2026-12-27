// 아이콘 그림(icon.svg)에서 앱 설치용 PNG 를 만든다.
// 쓰는 법: node tools/make-icons.cjs   (Playwright 와 Chromium 이 있는 환경에서)
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

const root = path.join(__dirname, "..");
const plain = fs.readFileSync(path.join(root, "icon.svg"), "utf8");
const full = fs.readFileSync(path.join(__dirname, "icon-maskable.svg"), "utf8");

const jobs = [
  // 일반 아이콘: 모서리가 둥근 그림 그대로 (바깥은 투명)
  { file: "icon-192.png", size: 192, svg: plain, transparent: true },
  { file: "icon-512.png", size: 512, svg: plain, transparent: true },
  // 안드로이드가 원이나 둥근 네모로 잘라 쓰는 아이콘: 바탕을 꽉 채우고 그림은 가운데에 작게
  { file: "icon-maskable-512.png", size: 512, svg: full, transparent: false },
  // 아이폰·아이패드 홈 화면용: 바탕을 꽉 채운다 (모서리는 기기가 둥글린다)
  { file: "apple-touch-icon.png", size: 180, svg: full.replace("scale(0.78)", "scale(0.9)"), transparent: false },
];

(async () => {
  const browser = await chromium.launch();
  for (const job of jobs) {
    const page = await browser.newPage({ viewport: { width: job.size, height: job.size }, deviceScaleFactor: 1 });
    const data = "data:image/svg+xml;base64," + Buffer.from(job.svg).toString("base64");
    await page.setContent(
      `<style>html,body{margin:0;background:transparent}img{display:block;width:${job.size}px;height:${job.size}px}</style><img src="${data}">`,
    );
    await page.screenshot({ path: path.join(root, job.file), omitBackground: job.transparent });
    await page.close();
    console.log("만듦:", job.file);
  }
  await browser.close();
})();
