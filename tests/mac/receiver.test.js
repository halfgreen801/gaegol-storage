// 맥용 받기 프로그램(mac/wiki-receiver.sh)을 가짜 GitHub 에 물려, 임시 홈 폴더에서 실제로 돌려 본다.
// 볼트 안의 글을 지우고 덮어쓰는 프로그램이라, 결과 파일을 이름의 바이트까지 견준다.
//
// 차례: 받기(run) → 받은 묶음 검사 → 고장 났을 때 → 볼트 지키기 → 열쇠 지키기 → 설치 → 상태·지우기 → 맥에서만

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import {
  BASH,
  FOLDER,
  IS_LINUX,
  IS_MAC,
  IS_ROOT,
  LABEL,
  LAST_LINE,
  MARKER,
  SCRIPT,
  Sandbox,
  TOKEN,
  execute,
  foldersIn,
  hexNames,
  makeDelivery,
  notesIn,
  rawNames,
  readKeyValues,
  sleep,
  snapshot,
  startGitHub,
  waitFor,
} from "./harness.js";

const FIRST = {
  "규칙.md": "# 규칙\n",
  "위키/목차.md": "# 목차\n\n- [[느린 독서의 기술]]\n",
  "위키/글/느린 독서의 기술.md": "# 느린 독서의 기술\n\n천천히 읽는다.\n",
  "원문/2026-12-27 느린 독서의 기술.md": "원문 내용\n",
};
const NEXT = {
  "규칙.md": "# 규칙 (고침)\n",
  "위키/목차.md": "# 목차\n\n- [[새 글]]\n",
  "위키/글/새 글.md": "새 글\n",
};
const INSTALL_URL = "https://halfgreen801.github.io/gaegol-storage/mac/wiki-receiver.sh";

/** 설치를 마친 임시 홈과 가짜 GitHub */
async function ready(t, options = {}) {
  const github = await startGitHub(t);
  const box = new Sandbox(t, options).setUp();
  return { github, box };
}

/** 한 번 받기 */
function receive(box, github, env = {}) {
  return box.run(["run"], { server: github, env });
}

/** 좋은 묶음을 한 번 받아 둔 볼트 */
async function received(t, files = FIRST, options = {}) {
  const { github, box } = await ready(t, options);
  const delivery = makeDelivery(files);
  github.publish(delivery);
  const result = await receive(box, github);
  assert.equal(result.code, 0, result.stderr);
  github.forget();
  return { github, box, delivery };
}

const many = (count) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`모음/글 ${String(i + 1).padStart(2, "0")}.md`, `글 ${i + 1}\n`]));
const pick = (files, count) => Object.fromEntries(Object.entries(files).slice(0, count));

/** 시험용 실행 파일을 임시 폴더의 bin 에 놓고, 그 폴더를 앞세운 PATH 를 돌려준다 */
function fakeTool(box, name, body) {
  const bin = path.join(box.root, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  return `${bin}:${process.env.PATH}`;
}

// ───────────── 받기 ─────────────

test("처음 받기: 목록에 적힌 그대로 파일이 생긴다 (한글 이름의 바이트까지 같다)", async (t) => {
  const { github, box } = await ready(t);
  const delivery = makeDelivery(FIRST);
  github.publish(delivery);

  const result = await receive(box, github);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "", "뒤에서 돌 때는 화면에 아무것도 쓰지 않는다");
  assert.equal(result.stderr, "");

  assert.deepEqual(notesIn(box.target), FIRST);
  // 이름은 목록에 적힌 바이트(NFC) 그대로여야 한다. tar 나 파일 시스템이 바꾼 이름이면 안 된다.
  assert.deepEqual(rawNames(box.target), hexNames([MARKER, "규칙.md", "원문", "위키"]));
  assert.deepEqual(rawNames(box.note("위키")), hexNames(["글", "목차.md"]));
  assert.deepEqual(rawNames(box.note("위키/글")), hexNames(["느린 독서의 기술.md"]));
  assert.deepEqual(rawNames(box.note("원문")), hexNames(["2026-12-27 느린 독서의 기술.md"]));
  assert.equal(fs.statSync(box.note("규칙.md")).mode & 0o777, 0o644);

  const state = box.state();
  assert.equal(state.LAST_COMMIT, delivery.commit);
  assert.equal(state.SOURCE_COMMIT, delivery.source);
  assert.equal(state.TOTAL, "4");
  assert.equal(state.WRITTEN, "4");
  assert.equal(state.DELETED, "0");
  assert.match(state.LAST_OK, /^\d{10}$/);
  assert.match(state.LAST_OK_TEXT, /^\d{4}-\d\d-\d\d \d\d:\d\d$/);
  assert.equal(fs.statSync(path.join(box.app, "state")).mode & 0o777, 0o600);
  assert.match(box.logLines().at(-1), /^\d{4}-\d\d-\d\d \d\d:\d\d 새로 받음: 추가·바뀜 4, 지움 0 \(전체 4\)$/);

  // 요청: 판 번호 한 번, 묶음 한 번(다른 주소로 넘어가서 받음). 정해진 머리말이 붙는다.
  assert.deepEqual(github.requests.map((request) => request.kind), ["commit", "tarball", "download"]);
  const [commit, tarball] = github.requests;
  assert.equal(commit.path, "/repos/halfgreen801/gaegol-wiki/commits/delivery");
  assert.equal(commit.headers.accept, "application/vnd.github.sha");
  assert.equal(tarball.path, `/repos/halfgreen801/gaegol-wiki/tarball/${delivery.commit}`);
  for (const request of [commit, tarball]) {
    assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(request.headers["x-github-api-version"], "2022-11-28");
    assert.equal(request.headers["user-agent"], "gaegol-wiki-receiver");
  }
  assert.deepEqual(box.leftovers(), [], "임시 폴더와 잠금이 남지 않는다");
});

test("다음 받기: 같은 글은 그대로 두고, 바뀐 글만 바꾸고, 빠진 글은 지운다", async (t) => {
  const { github, box } = await received(t);

  // 사람이 넣어 둔 다른 파일들: .md 가 아니거나 점으로 시작하면 건드리지 않는다.
  fs.writeFileSync(box.note("위키/그림.png"), "PNG");
  fs.writeFileSync(box.note("위키/글/.숨김.md"), "숨김");
  fs.mkdirSync(box.note(".obsidian"));
  fs.writeFileSync(box.note(".obsidian/설정.md"), "설정");
  fs.writeFileSync(box.note("메모.txt"), "메모");
  fs.writeFileSync(box.note("대문자.MD"), "확장자가 대문자인 것은 이 프로그램의 글이 아니다");
  // 고친 시각을 옛날로 돌려 둔다. 다시 쓰이면 시각이 바뀌므로 알 수 있다.
  const old = new Date("2020-01-02T03:04:05Z");
  for (const name of Object.keys(FIRST)) fs.utimesSync(box.note(name), old, old);
  const before = snapshot(box.target);

  const second = {
    "규칙.md": FIRST["규칙.md"],
    "위키/목차.md": "# 목차\n\n- [[새 글]]\n",
    "위키/글/새 글.md": "새 글\n",
  };
  github.publish(makeDelivery(second));
  const result = await receive(box, github);
  assert.equal(result.code, 0, result.stderr);

  assert.deepEqual(notesIn(box.target), second);
  const after = snapshot(box.target);
  // 내용이 같은 글: 고친 시각도 파일 번호도 그대로 (Remotely Save 가 다시 올리지 않는다)
  assert.equal(after["규칙.md"], before["규칙.md"]);
  assert.equal(fs.statSync(box.note("규칙.md")).mtimeMs, old.getTime());
  // 바뀐 글: 새 내용, 새 시각
  assert.notEqual(after["위키/목차.md"], before["위키/목차.md"]);
  assert.ok(fs.statSync(box.note("위키/목차.md")).mtimeMs > old.getTime());
  // 빠진 글은 지워지고, 비게 된 폴더(원문)도 치워진다. 다른 파일이 남은 폴더는 그대로다.
  assert.ok(!fs.existsSync(box.note("원문")));
  assert.deepEqual(foldersIn(box.target), [".obsidian", "위키", "위키/글"]);
  for (const kept of ["위키/그림.png", "위키/글/.숨김.md", ".obsidian/설정.md", "메모.txt", "대문자.MD", MARKER]) {
    assert.equal(after[kept], before[kept], `${kept} 는 그대로여야 한다`);
  }

  const state = box.state();
  assert.equal(state.WRITTEN, "2");
  assert.equal(state.DELETED, "2");
  assert.equal(state.TOTAL, "3");
  assert.match(box.logLines().at(-1), /새로 받음: 추가·바뀜 2, 지움 2 \(전체 3\)$/);
});

test("같은 판이면 묶음을 받지 않고, '변함 없음'은 하루에 한 줄만 남긴다", async (t) => {
  const { github, box } = await received(t);
  const before = snapshot(box.target);

  for (let i = 0; i < 3; i += 1) {
    const result = await receive(box, github);
    assert.equal(result.code, 0);
    assert.equal(result.stdout + result.stderr, "");
  }
  assert.deepEqual(github.requests.map((request) => request.kind), ["commit", "commit", "commit"], "묶음은 한 번도 받지 않는다");
  assert.deepEqual(snapshot(box.target), before);
  assert.equal(box.logLines().filter((line) => line.endsWith(" 변함 없음")).length, 1);
  assert.equal(box.logLines().length, 2);
  assert.deepEqual(box.leftovers(), []);

  // 판 번호 뒤에 줄바꿈이 붙어 와도 같은 판으로 안다.
  github.trailingNewline = true;
  github.forget();
  assert.equal((await receive(box, github)).code, 0);
  assert.equal(github.count("tarball"), 0);
});

test("같은 판인 동안에는 사람이 고친 것도 그대로 두고, 새 판이 오면 목록대로 되돌린다", async (t) => {
  const { github, box } = await received(t);
  fs.writeFileSync(box.note("규칙.md"), "내가 고친 규칙\n");
  fs.rmSync(box.note("위키/목차.md"));
  assert.equal((await receive(box, github)).code, 0);
  assert.equal(fs.readFileSync(box.note("규칙.md"), "utf8"), "내가 고친 규칙\n");
  assert.ok(!fs.existsSync(box.note("위키/목차.md")));

  // 내용은 그대로인 새 판: 고친 글은 덮어쓰고, 지운 글은 다시 놓는다. 나머지는 건드리지 않는다.
  const untouched = snapshot(box.target)["원문/2026-12-27 느린 독서의 기술.md"];
  github.publish(makeDelivery(FIRST));
  assert.equal((await receive(box, github)).code, 0);
  assert.deepEqual(notesIn(box.target), FIRST);
  assert.equal(snapshot(box.target)["원문/2026-12-27 느린 독서의 기술.md"], untouched);
  assert.equal(box.state().WRITTEN, "2");
});

test("받을 폴더가 제자리에 없으면 아무것도 하지 않는다 (표시 파일 없음, 바로가기, 볼트 없음)", async (t) => {
  const delivery = makeDelivery(FIRST);

  await t.test("표시 파일이 없다", async (t) => {
    const { github, box } = await ready(t);
    github.publish(delivery);
    fs.rmSync(box.note(MARKER));
    fs.writeFileSync(box.note("내가 쓴 글.md"), "소중한 글");
    const before = snapshot(box.vault);
    const result = await receive(box, github);
    assert.equal(result.code, 50);
    assert.deepEqual(snapshot(box.vault), before);
    assert.equal(github.requests.length, 0, "GitHub 에 묻지도 않는다");
    assert.match(box.logText(), /표시 파일\)가 없어 받지 않았습니다\. 설치 명령을 다시 실행해 주세요/);
    assert.equal(box.state().LAST_COMMIT, undefined);
    assert.deepEqual(box.leftovers(), []);
  });

  await t.test("표시 파일이 바로가기다", async (t) => {
    const { github, box } = await ready(t);
    github.publish(delivery);
    fs.rmSync(box.note(MARKER));
    fs.symlinkSync("/etc/hosts", box.note(MARKER));
    assert.equal((await receive(box, github)).code, 50);
    assert.equal(github.requests.length, 0);
  });

  await t.test("받을 폴더가 다른 곳을 가리키는 바로가기다", async (t) => {
    const { github, box } = await ready(t);
    github.publish(delivery);
    const elsewhere = path.join(box.home, "다른 곳");
    fs.renameSync(box.target, elsewhere);
    fs.symlinkSync(elsewhere, box.target);
    const result = await receive(box, github);
    assert.equal(result.code, 50);
    assert.deepEqual(Object.keys(snapshot(elsewhere)), [MARKER], "바로가기가 가리키는 곳에 아무것도 쓰지 않는다");
    assert.ok(fs.lstatSync(box.target).isSymbolicLink());
    assert.equal(github.requests.length, 0);
    assert.match(box.logText(), /바로가기\(링크\)로 바뀌어 있어 받지 않았습니다/);
  });

  await t.test("볼트 폴더가 없어졌다", async (t) => {
    const { github, box } = await ready(t);
    github.publish(delivery);
    fs.renameSync(box.vault, path.join(box.home, "옮긴 볼트"));
    const result = await receive(box, github);
    assert.equal(result.code, 50);
    assert.equal(github.requests.length, 0);
    assert.ok(!fs.existsSync(box.vault), "없어진 볼트를 새로 만들지 않는다");
    assert.match(box.logText(), /볼트 폴더를 찾지 못해 받지 않았습니다\. 볼트를 옮기거나 이름을 바꾸셨다면 설치 명령을 다시 실행해 주세요/);
  });
});

test("설치 전이면 설치하라고 알려 주고 끝낸다 (10)", async (t) => {
  const github = await startGitHub(t);
  const box = new Sandbox(t);
  const result = await receive(box, github);
  assert.equal(result.code, 10);
  assert.match(result.stderr, /아직 설치되지 않았습니다/);
  assert.ok(result.stderr.includes(`bash -c "$(curl -fsSL ${INSTALL_URL})"`));
  assert.equal(github.requests.length, 0);
  assert.ok(!fs.existsSync(box.app), "아무것도 만들지 않는다");

  // 설정에 볼트가 적혀 있지 않거나 받을 곳이 이상해도 같은 번호로 끝낸다.
  fs.mkdirSync(box.app, { recursive: true });
  fs.writeFileSync(path.join(box.app, "config"), "OPEN_OBSIDIAN=1\n");
  assert.equal((await receive(box, github)).code, 10);
  box.setUp({ config: { API: "http://example.com", REPO: "a b/c" } });
  const odd = await box.run(["run"], { env: { GAEGOL_WIKI_TOKEN: TOKEN } });
  assert.equal(odd.code, 10);
  assert.match(odd.stderr, /설정이 올바르지 않습니다/);
  assert.deepEqual(box.leftovers(), []);
});

test("받을 곳은 설치 때 적어 둔 설정을 따른다 (환경 변수 없이도)", async (t) => {
  const github = await startGitHub(t, { repo: "someone/other-wiki", branch: "release/delivery-2" });
  const box = new Sandbox(t).setUp({ config: { API: github.url, REPO: "someone/other-wiki", BRANCH: "release/delivery-2" } });
  const delivery = makeDelivery(FIRST);
  github.publish(delivery);
  const result = await box.run(["run"], { env: { GAEGOL_WIKI_TOKEN: TOKEN } });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(notesIn(box.target), FIRST);
  assert.deepEqual(github.requests.map((request) => request.path).slice(0, 2), [
    "/repos/someone/other-wiki/commits/release/delivery-2",
    `/repos/someone/other-wiki/tarball/${delivery.commit}`,
  ]);
});

test("별난 글자가 든 경로: 볼트 경로와 글 이름 모두 (빈칸, 따옴표, $, !, 괄호, 한글)", async (t) => {
  const vaultName = `볼트 (내 것) $HOME "큰" '작은' !느낌 [a] * & ; # % ~ \`백틱\` \\역슬래시`;
  const files = {
    [`위키/글/느린 독서 (1) $HOME "큰" '작은' !느낌 [a] * & ; # % ~ \`백틱\`.md`]: "별난 이름 1\n",
    "위키/$(touch 실행되면안됨).md": "별난 이름 2\n",
    "위키/-대시로 시작.md": "별난 이름 3\n",
    "위키/ 앞뒤 빈칸 .md": "별난 이름 4\n",
    "위키/*.md": "별난 이름 5\n",
    "위키/물음표?.md": "별난 이름 6\n",
    "$HOME/글.md": "별난 이름 7\n",
    "이모지 😀 글.md": "별난 이름 8\n",
  };
  const { github, box } = await received(t, files, { vaultName });
  assert.deepEqual(notesIn(box.target), files);
  assert.deepEqual(rawNames(box.note("위키/글")), hexNames([`느린 독서 (1) $HOME "큰" '작은' !느낌 [a] * & ; # % ~ \`백틱\`.md`]));
  assert.ok(!fs.existsSync(path.join(box.root, "실행되면안됨")), "이름 속의 명령은 실행되지 않는다");
  assert.deepEqual(fs.readdirSync(box.root).sort(), ["home", "tmp"]);

  // 다음 판: 하나 바꾸고 하나 지운다.
  const next = { ...files, "위키/*.md": "바뀐 내용\n" };
  delete next["위키/물음표?.md"];
  const before = snapshot(box.target);
  github.publish(makeDelivery(next));
  const result = await receive(box, github);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(notesIn(box.target), next);
  const after = snapshot(box.target);
  assert.equal(after["위키/-대시로 시작.md"], before["위키/-대시로 시작.md"], "'*.md' 라는 이름 때문에 다른 글이 건드려지지 않는다");
  assert.equal(box.state().WRITTEN, "1");
  assert.equal(box.state().DELETED, "1");

  // 상태 보기도 별난 경로를 그대로 보여 준다.
  const status = await box.run(["status"], { server: github });
  assert.ok(status.stdout.includes(`볼트 폴더: ${box.target}\n`));
  assert.ok(status.stdout.includes("폴더 안의 글: 7개"));
});

test("규칙 안에 드는 이름은 그대로 받는다 (길이 한도, 옛한글 낱자, 순서가 뒤섞인 목록, 덤으로 든 파일)", async (t) => {
  const { github, box } = await ready(t);
  const name140 = `${"가".repeat(45)}ab.md`;
  const path400 = `${["나", "다", "라"].map((letter) => letter.repeat(40)).join("/")}/${"마".repeat(11)}a.md`;
  assert.equal(Buffer.byteLength(name140), 140);
  assert.equal(Buffer.byteLength(path400), 400);
  const files = {
    [name140]: "140바이트 이름\n",
    [path400]: "400바이트 경로\n",
    "점이..가운데.md": "가운데 점\n",
    "폴더..이름/글.md": "폴더 가운데 점\n",
    "옛한글 \u1112\u119e\u11ab.md": "조합되지 않는 낱자는 풀어쓴 것이 아니다\n",
    "낱자 \u1100.md": "첫소리 하나\n",
    "빈 글.md": "",
    "같은 내용 1.md": "같은 내용\n",
    "같은 내용 2.md": "같은 내용\n",
  };
  github.publish(
    makeDelivery(files, {
      change(draft) {
        // 글 줄의 순서를 뒤집고, 묶음에 다른 파일도 넣어 둔다.
        const lines = draft.manifest.trimEnd().split("\n");
        draft.manifest = `${[...lines.slice(0, 3), ...lines.slice(3).reverse()].join("\n")}\n`;
        draft.extras.set("README.md", "이 가지는 자동으로 만들어집니다\n");
        draft.extras.set(".nojekyll", "");
        draft.extras.set("blobs/not-a-blob.txt", "목록에 없는 파일\n");
      },
    }),
  );
  const result = await receive(box, github);
  assert.equal(result.code, 0, box.logText());
  assert.deepEqual(notesIn(box.target), files);
  assert.match(box.logText(), /참고: 받은 목록이 경로 순서로 놓여 있지 않습니다/);
  assert.ok(!fs.existsSync(box.note("README.md")), "목록에 없는 파일은 옮기지 않는다");
});

test("이름의 대소문자만 바뀐 글, 글이 폴더로 바뀐 경우도 목록대로 된다", async (t) => {
  const { github, box } = await received(t, { "글/abc.md": "내용\n", "글/주제.md": "주제\n", "그대로.md": "그대로\n" });
  const untouched = snapshot(box.target)["그대로.md"];

  github.publish(makeDelivery({ "글/ABC.md": "내용\n", "글/주제.md/하위.md": "하위\n", "그대로.md": "그대로\n" }));
  let result = await receive(box, github);
  assert.equal(result.code, 0, box.logText());
  assert.deepEqual(rawNames(box.note("글")), hexNames(["ABC.md", "주제.md"]), "이름이 목록의 대소문자 그대로다");
  assert.deepEqual(notesIn(box.target), { "글/ABC.md": "내용\n", "글/주제.md/하위.md": "하위\n", "그대로.md": "그대로\n" });
  assert.equal(snapshot(box.target)["그대로.md"], untouched);

  // 다시 거꾸로: 폴더였던 이름이 글이 된다.
  github.publish(makeDelivery({ "글/abc.md": "내용\n", "글/주제.md": "주제 다시\n", "그대로.md": "그대로\n" }));
  result = await receive(box, github);
  assert.equal(result.code, 0, box.logText());
  assert.deepEqual(rawNames(box.note("글")), hexNames(["abc.md", "주제.md"]));
  assert.deepEqual(notesIn(box.target), { "글/abc.md": "내용\n", "글/주제.md": "주제 다시\n", "그대로.md": "그대로\n" });
});

// ───────────── 받은 묶음 검사 ─────────────

/** 목록에서 경로 하나를 다른 것(글자 또는 바이트)으로 바꾼다 */
const swapPath = (from, to) => (draft) => {
  const before = Buffer.from(draft.manifest);
  const needle = Buffer.from(`\t${from}\n`);
  const at = before.indexOf(needle);
  assert.ok(at >= 0, "바꿀 경로가 목록에 있어야 한다");
  draft.manifest = Buffer.concat([
    before.subarray(0, at),
    Buffer.from("\t"),
    Buffer.isBuffer(to) ? to : Buffer.from(to),
    Buffer.from("\n"),
    before.subarray(at + needle.length),
  ]);
};
const editManifest = (edit) => (draft) => {
  draft.manifest = edit(draft.manifest);
};
const bytes = (...parts) => Buffer.concat(parts.map((part) => (typeof part === "string" ? Buffer.from(part) : Buffer.from(part))));
const TARGET_PATH = "위키/목차.md";

const BAD_DELIVERIES = [
  ["첫 줄이 약속과 다르다", editManifest((m) => m.replace("gaegol-wiki-delivery 1", "gaegol-wiki-delivery 2")), /첫 줄/],
  ["첫 줄 앞에 BOM 이 있다", editManifest((m) => `\ufeff${m}`), /첫 줄/],
  ["줄바꿈이 CRLF 다", editManifest((m) => m.replaceAll("\n", "\r\n")), /첫 줄/],
  ["첫 줄 끝에 빈칸이 있다", editManifest((m) => m.replace("delivery 1\n", "delivery 1 \n")), /첫 줄/],
  ["commit 줄이 없다", editManifest((m) => m.replace(/^commit .*\n/m, "")), /둘째 줄/],
  ["commit 이 39자다", editManifest((m) => m.replace(/^commit (.{39}).$/m, "commit $1")), /둘째 줄/],
  ["commit 에 대문자가 있다", editManifest((m) => m.replace(/^commit .{40}$/m, `commit ${"A".repeat(40)}`)), /둘째 줄/],
  ["files 수가 실제보다 크다", editManifest((m) => m.replace("files 3", "files 4")), /글의 수가 적힌 수와 다릅니다/],
  ["files 수가 실제보다 작다", editManifest((m) => m.replace("files 3", "files 2")), /글의 수가 적힌 수보다 많습니다/],
  ["files 수가 0 으로 시작한다", editManifest((m) => m.replace("files 3", "files 03")), /셋째 줄/],
  ["files 수가 숫자가 아니다", editManifest((m) => m.replace("files 3", "files three")), /셋째 줄/],
  ["files 줄 끝에 빈칸이 있다", editManifest((m) => m.replace("files 3\n", "files 3 \n")), /셋째 줄/],
  ["files 수가 터무니없이 크다", editManifest((m) => m.replace("files 3", "files 99999999999999999999")), /셋째 줄/],
  ["경로에 .. 이 있다", swapPath(TARGET_PATH, "위키/../밖으로.md"), /점으로 시작하는 이름/],
  ["경로가 .. 로 시작한다", swapPath(TARGET_PATH, "../밖으로.md"), /점으로 시작하는 이름/],
  ["경로가 / 로 시작한다", swapPath(TARGET_PATH, "/etc/밖으로.md"), /\/ 로 시작합니다/],
  ["이름이 점으로 시작한다", swapPath(TARGET_PATH, "위키/.숨김.md"), /점으로 시작하는 이름/],
  ["폴더 이름이 점으로 시작한다", swapPath(TARGET_PATH, ".obsidian/설정.md"), /점으로 시작하는 이름/],
  ["경로가 ./ 로 시작한다", swapPath(TARGET_PATH, "./목차.md"), /점으로 시작하는 이름/],
  ["경로에 역슬래시가 있다", swapPath(TARGET_PATH, "위키\\목차.md"), /역슬래시/],
  ["경로에 탭이 있다", swapPath(TARGET_PATH, "위키/목\t차.md"), /제어 글자/],
  ["경로에 제어 글자(0x01)가 있다", swapPath(TARGET_PATH, bytes("위키/목", [0x01], "차.md")), /제어 글자/],
  ["경로에 제어 글자(0x1f)가 있다", swapPath(TARGET_PATH, bytes("위키/목", [0x1f], "차.md")), /제어 글자/],
  ["경로에 제어 글자(0x7f)가 있다", swapPath(TARGET_PATH, bytes("위키/목", [0x7f], "차.md")), /제어 글자/],
  ["경로 끝에 CR 이 있다", swapPath(TARGET_PATH, "위키/목차.md\r"), /제어 글자/],
  ["경로에 빈 바이트(NUL)가 있다", swapPath(TARGET_PATH, bytes("위키/목", [0x00], "차.md")), /읽을 수 없는 글자/],
  ["경로에 빈 이름이 있다 (//)", swapPath(TARGET_PATH, "위키//목차.md"), /빈 이름/],
  ["경로가 / 로 끝난다", swapPath(TARGET_PATH, "위키/목차.md/"), /\.md 로 끝나지 않습니다/],
  ["경로가 비어 있다", swapPath(TARGET_PATH, ""), /경로가 비어 있습니다/],
  [".md 가 아니다 (.txt)", swapPath(TARGET_PATH, "위키/목차.txt"), /\.md 로 끝나지 않습니다/],
  [".md 가 아니다 (.MD)", swapPath(TARGET_PATH, "위키/목차.MD"), /\.md 로 끝나지 않습니다/],
  [".md 가 아니다 (확장자 없음)", swapPath(TARGET_PATH, "위키/목차"), /\.md 로 끝나지 않습니다/],
  ["경로가 400바이트를 넘는다", swapPath(TARGET_PATH, `${["나", "다", "라"].map((l) => l.repeat(40)).join("/")}/${"마".repeat(11)}ab.md`), /경로가 너무 깁니다/],
  ["이름 하나가 140바이트를 넘는다", swapPath(TARGET_PATH, `${"가".repeat(45)}abc.md`), /이름 하나가 너무 깁니다/],
  ["폴더 이름이 140바이트를 넘는다", swapPath(TARGET_PATH, `${"가".repeat(47)}/글.md`), /이름 하나가 너무 깁니다/],
  ["글자가 깨져 있다 (0xff)", swapPath(TARGET_PATH, bytes("위키/목", [0xff], "차.md")), /글자가 깨져/],
  ["글자가 깨져 있다 (잘린 한글)", swapPath(TARGET_PATH, bytes("위키/", [0xeb, 0xaa], ".md")), /글자가 깨져/],
  ["글자가 깨져 있다 (돌려 적은 /)", swapPath(TARGET_PATH, bytes("위키", [0xc0, 0xaf], "목차.md")), /글자가 깨져/],
  ["글자가 깨져 있다 (짝 없는 대리 글자)", swapPath(TARGET_PATH, bytes("위키/", [0xed, 0xa0, 0x80], ".md")), /글자가 깨져/],
  ["한글이 풀어쓴 모양(NFD)이다", swapPath(TARGET_PATH, "위키/목차.md".normalize("NFD")), /풀어쓴 모양/],
  ["내용 이름이 63자다", editManifest((m) => m.replace(/^([0-9a-f]{63})[0-9a-f]\t위키\/목차/m, "$1\t위키/목차")), /약속한 꼴이 아닙니다/],
  ["내용 이름에 대문자가 있다", editManifest((m) => m.replace(/^[0-9a-f]{64}(\t위키\/목차)/m, `${"A".repeat(64)}$1`)), /약속한 꼴이 아닙니다/],
  ["탭 대신 빈칸으로 나눴다", editManifest((m) => m.replace("\t위키/목차", " 위키/목차")), /약속한 꼴이 아닙니다/],
  ["목록 끝에 빈 줄이 있다", editManifest((m) => `${m}\n`), /적힌 수보다 많습니다/],
  ["마지막 줄이 줄바꿈으로 끝나지 않는다", editManifest((m) => m.trimEnd()), /마지막 줄이 끝나지 않았습니다/],
  [
    "내용 파일이 묶음에 없다",
    (draft, entries) => draft.blobs.delete(entries.find((entry) => entry.path === TARGET_PATH).sha),
    /내용 파일이 묶음에 없습니다/,
  ],
  [
    "내용이 이름(SHA-256)과 다르다",
    (draft, entries) => draft.blobs.set(entries.find((entry) => entry.path === TARGET_PATH).sha, Buffer.from("바꿔치기한 내용\n")),
    /내용이 목록에 적힌 것과 다른 글/,
  ],
  [
    "내용 파일이 이 Mac 의 다른 파일을 가리키는 바로가기다",
    (draft, entries) => {
      const { sha } = entries.find((entry) => entry.path === TARGET_PATH);
      draft.blobs.delete(sha);
      draft.links.set(sha, "/etc/hosts");
    },
    /내용 파일이 묶음에 없습니다/,
  ],
  ["목록 파일이 없다", (draft) => (draft.manifest = null), /목록 파일이 없습니다/],
  ["목록 파일이 바로가기다", (draft) => (draft.manifestLink = "/etc/hosts"), /목록 파일이 없습니다/],
];

test("올바르지 않은 묶음은 통째로 받지 않는다 (40, 볼트는 그대로)", async (t) => {
  const { github, box, delivery } = await received(t);
  fs.writeFileSync(box.note("메모.txt"), "메모");
  const before = snapshot(box.vault);

  for (const [name, change, reason] of BAD_DELIVERIES) {
    await t.test(name, async () => {
      github.publish(makeDelivery(NEXT, { change }));
      const result = await receive(box, github);
      assert.equal(result.code, 40, `${result.stderr}\n${box.logLines().at(-1)}`);
      assert.equal(result.stdout + result.stderr, "");
      assert.deepEqual(snapshot(box.vault), before, "볼트가 조금도 바뀌지 않는다");
      assert.equal(box.state().LAST_COMMIT, delivery.commit);
      assert.match(box.logLines().at(-1), /받은 내용이 올바르지 않아 그대로 두었습니다: /);
      assert.match(box.logLines().at(-1), reason);
      assert.deepEqual(box.leftovers(), []);
    });
  }

  await t.test("같은 경로가 두 번 나온다", async () => {
    const change = editManifest((m) => {
      const lines = m.trimEnd().split("\n");
      return `${[lines[0], lines[1], "files 4", ...lines.slice(3), lines.at(-1)].join("\n")}\n`;
    });
    github.publish(makeDelivery(NEXT, { change }));
    assert.equal((await receive(box, github)).code, 40);
    assert.match(box.logLines().at(-1), /같은 경로가 두 번 나옵니다/);
    assert.deepEqual(snapshot(box.vault), before);
  });

  await t.test("대소문자만 다른 경로, 대소문자만 다른 폴더, 글이면서 폴더인 이름", async () => {
    const cases = [
      [{ "위키/ABC.md": "1", "위키/abc.md": "2" }, /대소문자만 다른 경로가 있습니다/],
      [{ "위키/Sub/가.md": "1", "위키/sub/나.md": "2" }, /대소문자만 다른 폴더 이름이 있습니다/],
      [{ "위키/주제.md": "1", "위키/주제.md/하위.md": "2" }, /글이기도 하고 폴더이기도 합니다/],
      [{ "위키/Topic.md": "1", "위키/topic.MD/하위.md": "2" }, /글이기도 하고 폴더이기도 합니다/],
    ];
    for (const [files, reason] of cases) {
      github.publish(makeDelivery(files));
      assert.equal((await receive(box, github)).code, 40);
      assert.match(box.logLines().at(-1), reason);
      assert.deepEqual(snapshot(box.vault), before);
    }
  });

  await t.test("내용 폴더(blobs)가 이 Mac 의 다른 폴더를 가리키는 바로가기다", async () => {
    const outside = path.join(box.root, "밖의 폴더");
    fs.mkdirSync(outside);
    const change = (draft) => {
      for (const [name, data] of draft.blobs) fs.writeFileSync(path.join(outside, name), data);
      draft.blobsLink = outside;
    };
    github.publish(makeDelivery(NEXT, { change }));
    assert.equal((await receive(box, github)).code, 40);
    assert.deepEqual(snapshot(box.vault), before);
    fs.rmSync(outside, { recursive: true });
  });

  await t.test("그 뒤에 온 올바른 묶음은 받는다", async () => {
    github.publish(makeDelivery(NEXT));
    assert.equal((await receive(box, github)).code, 0);
    assert.deepEqual(notesIn(box.target), NEXT);
  });
});

test("내용 검사는 shasum 으로도 openssl 로도 하고, 둘 다 없으면 건너뛴다고 한 번만 적는다", async (t) => {
  const tamper = (draft, entries) => draft.blobs.set(entries[0].sha, Buffer.from("바꿔치기\n"));

  for (const tool of ["shasum", "openssl"]) {
    await t.test(tool, async (t) => {
      const { github, box } = await ready(t);
      const env = { GAEGOL_WIKI_HASH_TOOL: tool };
      github.publish(makeDelivery(FIRST));
      assert.equal((await receive(box, github, env)).code, 0, box.logText());
      assert.deepEqual(notesIn(box.target), FIRST);
      github.publish(makeDelivery(NEXT, { change: tamper }));
      assert.equal((await receive(box, github, env)).code, 40);
      assert.deepEqual(notesIn(box.target), FIRST);
    });
  }

  await t.test("도구가 없을 때", async (t) => {
    const { github, box } = await ready(t);
    const env = { GAEGOL_WIKI_HASH_TOOL: "none" };
    github.publish(makeDelivery(FIRST));
    assert.equal((await receive(box, github, env)).code, 0);
    github.publish(makeDelivery(NEXT));
    assert.equal((await receive(box, github, env)).code, 0);
    assert.deepEqual(notesIn(box.target), NEXT);
    assert.equal(box.logLines().filter((line) => line.includes("내용 검사는 건너뜁니다")).length, 1);
  });
});

test("한꺼번에 너무 많이 지우려는 묶음은 받지 않는다", async (t) => {
  await t.test("30개 가운데 21개를 지우려 하면 거절한다 (20개를 넘고 절반도 넘는다)", async (t) => {
    const all = many(30);
    const { github, box, delivery } = await received(t, all);
    const before = snapshot(box.vault);
    github.publish(makeDelivery(pick(all, 9)));
    const result = await receive(box, github);
    assert.equal(result.code, 40);
    assert.deepEqual(snapshot(box.vault), before);
    assert.equal(box.state().LAST_COMMIT, delivery.commit);
    assert.match(box.logLines().at(-1), /지금 있는 글 30개 가운데 21개를 지우려고 해서 받지 않았습니다\. 지금 글은 그대로 있습니다/);
    assert.deepEqual(box.leftovers(), []);
  });

  await t.test("일부러 한 큰 정리는 --allow-big-delete 로 이번 한 번만 받는다", async (t) => {
    const all = many(30);
    const { github, box } = await received(t, all);
    const small = makeDelivery(pick(all, 9));
    github.publish(small);
    assert.equal((await receive(box, github)).code, 40);
    // 거절한 기록에 받는 방법이 적혀 있다 (상태 보기의 '최근 기록'에 그대로 보인다)
    const hint = `bash '${box.installed}' run --allow-big-delete`;
    assert.ok(box.logLines().at(-1).includes(`(일부러 한 정리라면: ${hint})`), box.logLines().at(-1));

    const forced = await box.run(["run", "--allow-big-delete"], { server: github });
    assert.equal(forced.code, 0, box.logText());
    assert.deepEqual(notesIn(box.target), pick(all, 9));
    assert.equal(box.state().LAST_COMMIT, small.commit);
    assert.equal(box.state().DELETED, "21");
    assert.match(box.logText(), /글 30개 가운데 21개를 지우는 변경이지만, 허락을 받아 이번 한 번은 그대로 받습니다\./);

    // 허락은 그 한 번뿐이다: 다음에 또 많이 지우려 하면 다시 거절한다
    github.publish(makeDelivery(many(60)));
    assert.equal((await receive(box, github)).code, 0);
    github.publish(makeDelivery(pick(many(60), 5)));
    assert.equal((await receive(box, github)).code, 40);
    assert.equal(Object.keys(notesIn(box.target)).length, 60);
  });

  await t.test("모르는 선택이 붙으면 아무것도 하지 않고 쓰는 법만 알려 준다 (2)", async (t) => {
    const all = many(30);
    const { github, box } = await received(t, all);
    const before = snapshot(box.vault);
    github.publish(makeDelivery(pick(all, 9)));
    for (const args of [["run", "--force"], ["run", "--allow-big-delete", "더"], ["run", ""]]) {
      const result = await box.run(args, { server: github });
      assert.equal(result.code, args[1] === "" ? 40 : 2, args.join(" "));
      assert.deepEqual(snapshot(box.vault), before);
    }
    assert.equal(github.count("tarball"), 1, "빈 선택은 그냥 받기와 같고, 나머지는 GitHub 에 묻지도 않는다");
  });

  await t.test("30개 가운데 20개를 지우는 것은 받는다", async (t) => {
    const all = many(30);
    const { github, box } = await received(t, all);
    github.publish(makeDelivery(pick(all, 10)));
    assert.equal((await receive(box, github)).code, 0);
    assert.deepEqual(notesIn(box.target), pick(all, 10));
    assert.equal(box.state().DELETED, "20");
  });

  await t.test("50개 가운데 21개를 지우는 것은 받는다 (절반을 넘지 않는다)", async (t) => {
    const all = many(50);
    const { github, box } = await received(t, all);
    github.publish(makeDelivery(pick(all, 29)));
    assert.equal((await receive(box, github)).code, 0);
    assert.deepEqual(notesIn(box.target), pick(all, 29));
  });

  await t.test("글이 하나도 없는 묶음: 지금 글이 4개면 거절하고, 3개면 받는다", async (t) => {
    const { github, box } = await received(t, many(4));
    const before = snapshot(box.vault);
    github.publish(makeDelivery({}));
    assert.equal((await receive(box, github)).code, 40);
    assert.deepEqual(snapshot(box.vault), before);

    fs.rmSync(box.note("모음/글 04.md"));
    assert.equal((await receive(box, github)).code, 0, box.logText());
    assert.deepEqual(notesIn(box.target), {});
    assert.deepEqual(fs.readdirSync(box.target), [MARKER], "빈 폴더는 치우고 표시 파일만 남는다");
    assert.equal(box.state().TOTAL, "0");
    assert.equal(box.state().DELETED, "3");
  });

  await t.test("사람이 넣은 다른 파일과 점 파일은 글 수에 넣지 않는다", async (t) => {
    const all = many(30);
    const { github, box } = await received(t, all);
    for (let i = 0; i < 40; i += 1) {
      fs.writeFileSync(box.note(`모음/그림 ${i}.png`), "PNG");
      fs.writeFileSync(box.note(`모음/.숨김 ${i}.md`), "숨김");
    }
    github.publish(makeDelivery(pick(all, 9)));
    assert.equal((await receive(box, github)).code, 40, "글 30개 가운데 21개이므로 여전히 거절이다");
  });
});

// ───────────── 고장 났을 때 ─────────────

test("GitHub 쪽 문제는 종류별로 다른 번호로 끝내고, 볼트는 그대로 둔다", async (t) => {
  const cases = [
    ["열쇠 거절 (401)", (g) => (g.commitStatus = 401), 30, /GitHub 접근 열쇠가 만료되었거나 지워졌습니다\. 설치 명령을 다시 실행해 새 열쇠를 넣어 주세요/],
    ["읽기 권한 없음 (403)", (g) => (g.commitStatus = 403), 30, /글 읽기를 허락하지 않습니다/],
    ["너무 자주 물음 (403 과 표시)", (g) => ((g.commitStatus = 403), (g.rateLimited = true)), 20, /응답 403/],
    ["너무 자주 물음 (429)", (g) => (g.commitStatus = 429), 20, /응답 429/],
    ["서버 오류 (500)", (g) => (g.commitStatus = 500), 20, /응답 500/],
    ["서버 오류 (503)", (g) => (g.commitStatus = 503), 20, /응답 503/],
    ["판 번호 대신 엉뚱한 답", (g) => (g.commitBody = "<html>로그인하세요</html>"), 20, /제대로 답하지 않았습니다/],
    ["판 번호 대신 너무 긴 답", (g) => (g.commitBody = "a".repeat(41)), 20, /제대로 답하지 않았습니다/],
    ["묶음 요청에 서버 오류", (g) => (g.tarballStatus = 502), 20, /글 묶음을 받지 못했습니다.*응답 502/],
    ["묶음 요청에 열쇠 거절", (g) => (g.tarballStatus = 401), 30, /열쇠가 만료되었거나/],
    ["묶음이 그새 사라짐 (404)", (g) => (g.tarballStatus = 404), 20, /응답 404/],
    ["넘겨받은 주소가 실패", (g) => (g.downloadStatus = 503), 20, /응답 503/],
    ["묶음이 반만 오고 끊김", (g) => (g.cut = "drop"), 20, /연결이 끊겼습니다/],
    ["묶음이 반만 왔는데 다 온 척", (g) => (g.cut = "short"), 20, /묶음을 풀 수 없습니다/],
    ["묶음이 tar 가 아님", (g) => (g.tarball = Buffer.from("tar 가 아닌 글자들")), 20, /묶음을 풀 수 없습니다/],
  ];
  for (const [name, breakIt, code, reason] of cases) {
    await t.test(name, async (t) => {
      const { github, box, delivery } = await received(t);
      const before = snapshot(box.vault);
      github.publish(makeDelivery(NEXT));
      breakIt(github);
      const result = await receive(box, github);
      assert.equal(result.code, code, box.logText());
      assert.equal(result.stdout + result.stderr, "");
      assert.deepEqual(snapshot(box.vault), before);
      assert.equal(box.state().LAST_COMMIT, delivery.commit);
      assert.match(box.logLines().at(-1), reason);
      assert.ok(!box.logText().includes(TOKEN));
      assert.deepEqual(box.leftovers(), []);
    });
  }
});

test("GitHub 에 닿지 않으면 조용히 끝내고 다음에 다시 한다 (20)", async (t) => {
  const { github, box } = await received(t);
  const before = snapshot(box.vault);
  await github.stop();
  const result = await receive(box, github);
  assert.equal(result.code, 20);
  assert.equal(result.stdout + result.stderr, "");
  assert.deepEqual(snapshot(box.vault), before);
  assert.match(box.logLines().at(-1), /GitHub 에 연결하지 못했습니다\. 다음 차례에 다시 받습니다\. \(연결 오류 \d+\)$/);
  assert.deepEqual(box.leftovers(), []);
});

test("전달 가지가 아직 없으면 조용히 끝낸다 (404, 422, 409 → 0)", async (t) => {
  for (const status of [404, 422, 409]) {
    const { github, box } = await ready(t);
    github.commitStatus = status;
    for (let i = 0; i < 2; i += 1) {
      const result = await receive(box, github);
      assert.equal(result.code, 0, `${status}`);
      assert.equal(result.stdout + result.stderr, "");
    }
    assert.deepEqual(box.logLines().map((line) => line.slice(17)), ["아직 전달된 내용이 없습니다"], "기록은 하루에 한 줄");
    assert.deepEqual(github.requests.map((request) => request.kind), ["commit", "commit"]);
    assert.deepEqual(fs.readdirSync(box.target), [MARKER]);
    assert.deepEqual(box.leftovers(), []);
  }
});

test("열쇠가 없거나 모양이 이상하면 GitHub 에 묻지 않고 멈춘다 (30)", async (t) => {
  const { github, box } = await ready(t);
  github.publish(makeDelivery(FIRST));
  for (const token of [null, "", "빈칸 있는 열쇠", 'x"\nurl = "http://127.0.0.1:1/', "a".repeat(300)]) {
    const result = await receive(box, github, { GAEGOL_WIKI_TOKEN: token });
    assert.equal(result.code, 30);
    assert.match(box.logLines().at(-1), /GitHub 접근 열쇠가 만료되었거나 지워졌습니다/);
  }
  assert.equal(github.requests.length, 0);
  assert.deepEqual(notesIn(box.target), {});

  // 모양은 맞지만 틀린 열쇠: GitHub 이 거절한다.
  const wrong = await receive(box, github, { GAEGOL_WIKI_TOKEN: "github_pat_wrong000000000000000000000" });
  assert.equal(wrong.code, 30);
  assert.equal(github.requests.length, 1);
});

test("알림: 같은 종류는 하루에 한 번, 연결 문제는 하루 넘게 이어질 때만", { skip: !IS_LINUX && "가짜 osascript 를 쓸 수 있는 곳에서만" }, async (t) => {
  const { github, box } = await received(t);
  const record = path.join(box.root, "알림 기록");
  const PATH = fakeTool(box, "osascript", `{ printf '%s\\n' "LC_ALL=$LC_ALL" "$@"; echo ---; } >> "$FAKE_NOTIFY_LOG"`);
  const env = { PATH, FAKE_NOTIFY_LOG: record, GAEGOL_WIKI_NO_NOTIFY: null };
  const shown = () => (fs.existsSync(record) ? fs.readFileSync(record, "utf8").split("---\n").filter(Boolean) : []);
  const setState = (changes) => {
    const lines = Object.entries({ ...box.state(), ...changes }).map(([key, value]) => `${key}=${value}`);
    fs.writeFileSync(path.join(box.app, "state"), `${lines.join("\n")}\n`);
  };

  // 열쇠 문제: 바로 알리고, 그 뒤 하루 동안은 다시 알리지 않는다.
  github.commitStatus = 401;
  assert.equal((await receive(box, github, env)).code, 30);
  assert.equal((await receive(box, github, env)).code, 30);
  assert.equal(shown().length, 1);
  const lines = shown()[0].split("\n");
  assert.equal(lines[0], "LC_ALL=en_US.UTF-8", "한글이 깨지지 않게 UTF-8 로 부른다");
  // 알릴 말은 스크립트 글 속이 아니라 인자로 넘어간다.
  assert.deepEqual(lines.slice(1, 7), ["-e", "on run argv", "-e", "display notification (item 1 of argv) with title (item 2 of argv)", "-e", "end run"]);
  assert.equal(lines[7], "GitHub 접근 열쇠가 만료되었거나 지워졌습니다. 설치 명령을 다시 실행해 새 열쇠를 넣어 주세요");
  assert.equal(lines[8], "개골 위키 받기");
  // 하루가 지나면 다시 알린다.
  setState({ NOTIFIED_AUTH: String(Math.floor(Date.now() / 1000) - 90000) });
  assert.equal((await receive(box, github, env)).code, 30);
  assert.equal(shown().length, 2);

  // 연결 문제: 마지막 성공이 하루 안이면 알리지 않는다.
  github.commitStatus = 500;
  assert.equal((await receive(box, github, env)).code, 20);
  assert.equal(shown().length, 2);
  // 마지막 성공이 하루를 넘겼으면 알린다. 그것도 하루에 한 번만.
  setState({ LAST_OK: String(Math.floor(Date.now() / 1000) - 90000) });
  assert.equal((await receive(box, github, env)).code, 20);
  assert.equal((await receive(box, github, env)).code, 20);
  assert.equal(shown().length, 3);
  assert.match(shown()[2], /하루 넘게 새 글을 받지 못했습니다\. 인터넷 연결을 확인해 주세요/);

  // 올바르지 않은 묶음, 이 Mac 쪽 문제도 저마다 하루에 한 번.
  github.commitStatus = null;
  github.publish(makeDelivery(NEXT, { change: (draft) => (draft.manifest = null) }));
  assert.equal((await receive(box, github, env)).code, 40);
  assert.equal((await receive(box, github, env)).code, 40);
  assert.equal(shown().length, 4);
  assert.match(shown()[3], /새로 받은 내용에 문제가 있어 '지식창고'는 그대로 두었습니다\. Claude에게 알려 주세요/);
  fs.rmSync(box.note(MARKER));
  assert.equal((await receive(box, github, env)).code, 50);
  assert.equal((await receive(box, github, env)).code, 50);
  assert.equal(shown().length, 5);

  // 알림을 꺼 두면 부르지 않는다.
  setState({ NOTIFIED_LOCAL: "0" });
  assert.equal((await receive(box, github, { ...env, GAEGOL_WIKI_NO_NOTIFY: "1" })).code, 50);
  assert.equal(shown().length, 5);
});

test("한 번도 성공하지 못한 채 연결 문제가 이어지면, 처음 실패한 때부터 하루를 센다", async (t) => {
  const { github, box } = await ready(t);
  github.commitStatus = 503;
  assert.equal((await receive(box, github)).code, 20);
  const since = Number(box.state().FAIL_SINCE);
  assert.ok(Math.abs(since - Date.now() / 1000) < 60);
  assert.equal(box.state().NOTIFIED_NET, undefined);
  assert.equal((await receive(box, github)).code, 20);
  assert.equal(Number(box.state().FAIL_SINCE), since, "처음 실패한 때는 바뀌지 않는다");

  fs.writeFileSync(path.join(box.app, "state"), `FAIL_SINCE=${since - 90000}\n`);
  assert.equal((await receive(box, github)).code, 20);
  assert.match(box.state().NOTIFIED_NET, /^\d{10}$/, "하루가 넘으면 알릴 차례가 된다");

  // 성공하면 다시 처음부터 센다.
  github.commitStatus = null;
  github.publish(makeDelivery(FIRST));
  assert.equal((await receive(box, github)).code, 0);
  assert.equal(box.state().FAIL_SINCE, "");
});

test("기록 파일이 커지면 마지막 200줄만 남긴다", async (t) => {
  const { github, box } = await received(t);
  const filler = "가".repeat(100);
  const lines = Array.from({ length: 3000 }, (_, i) => `2026-12-27 00:00 줄 ${i} ${filler}`);
  fs.writeFileSync(box.log, `${lines.join("\n")}\n`);
  assert.ok(fs.statSync(box.log).size > 512 * 1024);
  assert.equal((await receive(box, github)).code, 0);
  const kept = box.logLines();
  assert.equal(kept.length, 201);
  assert.equal(kept[0], lines[2800]);
  assert.equal(kept[199], lines[2999]);
  assert.match(kept[200], /변함 없음$/);

  // 512KB 가 안 되면 그대로 둔다.
  fs.writeFileSync(box.log, `${lines.slice(0, 1000).join("\n")}\n`);
  assert.equal((await receive(box, github)).code, 0);
  assert.equal(box.logLines().length, 1000);
});

// ───────────── 볼트 지키기 ─────────────

test("겹쳐 돌지 않는다: 잠금이 잡혀 있으면 아무것도 하지 않고, 죽은 잠금은 치우고 받는다", async (t) => {
  const delivery = makeDelivery(FIRST);
  const lockOf = (box) => path.join(box.app, "lock");

  await t.test("다른 받기가 진행 중이다", async (t) => {
    const { github, box } = await ready(t);
    github.publish(delivery);
    fs.mkdirSync(lockOf(box));
    fs.writeFileSync(path.join(lockOf(box), "pid"), `${process.pid}\n`);
    const result = await receive(box, github);
    assert.equal(result.code, 0);
    assert.equal(github.requests.length, 0);
    assert.deepEqual(notesIn(box.target), {});
    assert.equal(fs.readFileSync(path.join(lockOf(box), "pid"), "utf8"), `${process.pid}\n`, "남의 잠금을 건드리지 않는다");
    assert.match(box.logLines().at(-1), /다른 받기가 아직 끝나지 않아 이번에는 건너뜁니다/);
  });

  await t.test("방금 잡혀서 아직 번호가 적히지 않은 잠금도 잡힌 것으로 본다", async (t) => {
    const { github, box } = await ready(t);
    github.publish(delivery);
    fs.mkdirSync(lockOf(box));
    assert.equal((await receive(box, github)).code, 0);
    assert.equal(github.requests.length, 0);
    assert.ok(fs.existsSync(lockOf(box)));
  });

  await t.test("잠근 프로그램이 이미 끝났으면 죽은 잠금이다", async (t) => {
    const { github, box } = await ready(t);
    github.publish(delivery);
    const gone = await execute(BASH, ["-c", "echo $$"]);
    fs.mkdirSync(lockOf(box));
    fs.writeFileSync(path.join(lockOf(box), "pid"), gone.stdout);
    assert.equal((await receive(box, github)).code, 0);
    assert.deepEqual(notesIn(box.target), FIRST);
    assert.deepEqual(box.leftovers(), []);
  });

  await t.test("한 시간이 넘은 잠금은 죽은 잠금이다", async (t) => {
    const { github, box } = await ready(t);
    github.publish(delivery);
    fs.mkdirSync(lockOf(box));
    fs.writeFileSync(path.join(lockOf(box), "pid"), `${process.pid}\n`);
    const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000);
    fs.utimesSync(lockOf(box), twoHoursAgo, twoHoursAgo);
    assert.equal((await receive(box, github)).code, 0);
    assert.deepEqual(notesIn(box.target), FIRST);
    assert.deepEqual(box.leftovers(), []);
  });

  await t.test("설치 때는 앞선 받기가 끝나기를 잠깐 기다린다", async (t) => {
    const { github, box } = await ready(t);
    github.publish(delivery);
    fs.mkdirSync(lockOf(box));
    fs.writeFileSync(path.join(lockOf(box), "pid"), `${process.pid}\n`);
    setTimeout(() => fs.rmSync(lockOf(box), { recursive: true }), 1200);
    const result = await receive(box, github, { GAEGOL_WIKI_LOCK_WAIT: "20" });
    assert.equal(result.code, 0);
    assert.deepEqual(notesIn(box.target), FIRST);
  });
});

test("지난번에 쓰다 남은 임시 파일은 치우고, 이름이 비슷한 다른 것은 두고 간다", async (t) => {
  const { github, box } = await received(t);
  fs.writeFileSync(box.note("위키/.gaegol-tmp-999-1"), "쓰다 만 글");
  fs.writeFileSync(box.note(".gaegol-tmp-1-2"), "쓰다 만 글");
  fs.mkdirSync(box.note(".obsidian"));
  fs.writeFileSync(box.note(".obsidian/.gaegol-tmp-3-4"), "점 폴더 안은 보지 않는다");
  fs.mkdirSync(box.note("위키/.gaegol-tmp-폴더"));
  fs.writeFileSync(box.note("위키/gaegol-tmp-아님.md.bak"), "다른 파일");
  assert.equal((await receive(box, github)).code, 0);
  assert.ok(!fs.existsSync(box.note("위키/.gaegol-tmp-999-1")));
  assert.ok(!fs.existsSync(box.note(".gaegol-tmp-1-2")));
  assert.ok(fs.existsSync(box.note(".obsidian/.gaegol-tmp-3-4")));
  assert.ok(fs.existsSync(box.note("위키/.gaegol-tmp-폴더")));
  assert.ok(fs.existsSync(box.note("위키/gaegol-tmp-아님.md.bak")));
});

test("바로가기(링크)를 따라 지식창고 밖을 쓰거나 지우지 않는다", async (t) => {
  await t.test("안쪽 폴더가 밖을 가리키는 바로가기면 받지 않는다", async (t) => {
    const { github, box } = await ready(t);
    const outside = path.join(box.home, "밖의 글");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "목차.md"), "밖에 있는 소중한 글\n");
    fs.writeFileSync(path.join(outside, "다른 글.md"), "이것도 소중한 글\n");
    fs.symlinkSync(outside, box.note("위키"));
    const before = [snapshot(box.vault), snapshot(outside)];
    github.publish(makeDelivery(FIRST));
    const result = await receive(box, github);
    assert.equal(result.code, 50, box.logText());
    assert.deepEqual([snapshot(box.vault), snapshot(outside)], before, "밖의 글도, 지식창고도 그대로다 (일부만 옮기지도 않는다)");
    assert.match(box.logLines().at(-1), /바로가기\(링크\)가 있어 받지 않았습니다/);
    assert.deepEqual(box.leftovers(), []);
  });

  await t.test("글 자리에 밖을 가리키는 바로가기가 있으면 받지 않는다", async (t) => {
    const { github, box } = await ready(t);
    const outside = path.join(box.home, "밖의 글.md");
    fs.writeFileSync(outside, "밖에 있는 소중한 글\n");
    fs.symlinkSync(outside, box.note("규칙.md"));
    github.publish(makeDelivery(FIRST));
    assert.equal((await receive(box, github)).code, 50);
    assert.equal(fs.readFileSync(outside, "utf8"), "밖에 있는 소중한 글\n");
    assert.deepEqual(notesIn(box.target), {}, "일부만 옮기지 않는다");
  });

  await t.test("목록에 없는 바로가기와 그 너머의 글은 지우지 않는다", async (t) => {
    const { github, box } = await received(t);
    const outside = path.join(box.home, "밖의 폴더");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "밖의 글.md"), "밖에 있는 소중한 글\n");
    fs.symlinkSync(outside, box.note("위키/밖으로"));
    fs.symlinkSync(path.join(outside, "밖의 글.md"), box.note("위키/밖의 글.md"));
    github.publish(makeDelivery(NEXT));
    assert.equal((await receive(box, github)).code, 0, box.logText());
    assert.deepEqual(notesIn(outside), { "밖의 글.md": "밖에 있는 소중한 글\n" });
    assert.ok(fs.lstatSync(box.note("위키/밖으로")).isSymbolicLink());
    assert.ok(fs.lstatSync(box.note("위키/밖의 글.md")).isSymbolicLink());
  });
});

test("이름에 줄바꿈이 든 파일이 있어도 엉뚱한 글을 지우지 않는다", async (t) => {
  const { github, box } = await received(t);
  fs.writeFileSync(box.note("이상한.md\n규칙.md"), "줄바꿈 이름\n");
  fs.mkdirSync(box.note("이상한\n폴더"));
  fs.writeFileSync(box.note("이상한\n폴더/글.md"), "줄바꿈 폴더 안의 글\n");
  github.publish(makeDelivery(NEXT));
  const result = await receive(box, github);
  assert.equal(result.code, 0, box.logText());
  assert.equal(fs.readFileSync(box.note("규칙.md"), "utf8"), NEXT["규칙.md"]);
  assert.ok(fs.existsSync(box.note("이상한.md\n규칙.md")), "알아볼 수 없는 이름은 건드리지 않는다");
  assert.ok(fs.existsSync(box.note("이상한\n폴더/글.md")));
});

test("줄바꿈으로 끝나는 폴더 안의 글이 목록의 글과 같은 이름으로 읽혀도, 목록의 글을 지우지 않는다", async (t) => {
  const { github, box } = await received(t);
  // find 는 이 글을 "./속임\n./위키/목차.md" 로 적는다. 둘째 줄만 보면 목록에 있는 글과 똑같다.
  const trap = path.join(box.target, "속임\n.", "위키");
  fs.mkdirSync(trap, { recursive: true });
  fs.writeFileSync(path.join(trap, "목차.md"), "속임수\n");
  const kept = snapshot(path.join(box.target, "속임\n."));

  // 내용은 같고 판 번호만 다른 묶음: 아무 글도 지우거나 다시 쓰면 안 된다
  const before = snapshot(box.target);
  github.publish(makeDelivery(FIRST));
  const result = await receive(box, github);
  assert.equal(result.code, 0, box.logText());
  assert.deepEqual(snapshot(box.target), before);
  assert.equal(box.state().DELETED, "0");
  assert.equal(box.state().WRITTEN, "0");

  // 글이 바뀌는 묶음에서도 목록의 글만 다루고, 속임수 폴더는 그대로 둔다
  github.publish(makeDelivery(NEXT));
  assert.equal((await receive(box, github)).code, 0, box.logText());
  const mine = Object.fromEntries(Object.entries(notesIn(box.target)).filter(([name]) => !name.startsWith("속임")));
  assert.deepEqual(mine, NEXT);
  assert.deepEqual(snapshot(path.join(box.target, "속임\n.")), kept);
});

test("옮기다가 막히면 멈추고(50), 막힌 것이 풀리면 다음에 이어서 끝낸다", async (t) => {
  await t.test("글이 놓일 자리에 비지 않은 폴더가 있다", async (t) => {
    const { github, box, delivery } = await received(t);
    fs.mkdirSync(box.note("위키/글/새 글.md"));
    fs.writeFileSync(box.note("위키/글/새 글.md/사람이 둔 파일.txt"), "지우면 안 되는 파일");
    const next = makeDelivery(NEXT);
    github.publish(next);
    const result = await receive(box, github);
    assert.equal(result.code, 50, box.logText());
    assert.match(box.logLines().at(-1), /글을 옮기다가 멈췄습니다\. 다음 차례에 이어서 합니다\. \(글이 놓일 자리에 같은 이름의 폴더가 있습니다\.\)/);
    assert.equal(box.state().LAST_COMMIT, delivery.commit, "끝까지 못 했으므로 받았다고 적지 않는다");
    assert.equal(fs.readFileSync(box.note("위키/글/새 글.md/사람이 둔 파일.txt"), "utf8"), "지우면 안 되는 파일");
    assert.deepEqual(box.leftovers(), []);
    assert.deepEqual(
      fs.readdirSync(box.note("위키/글")).filter((name) => name.startsWith(".gaegol-tmp-")),
      [],
      "쓰다 만 임시 파일이 남지 않는다",
    );

    fs.rmSync(box.note("위키/글/새 글.md"), { recursive: true });
    assert.equal((await receive(box, github)).code, 0);
    assert.deepEqual(notesIn(box.target), NEXT);
    assert.equal(box.state().LAST_COMMIT, next.commit);
  });

  await t.test("폴더가 놓일 자리에 다른 파일이 있다", async (t) => {
    const { github, box } = await ready(t);
    fs.writeFileSync(box.note("위키"), "폴더가 아니라 파일");
    github.publish(makeDelivery(FIRST));
    const result = await receive(box, github);
    assert.equal(result.code, 50);
    assert.equal(fs.readFileSync(box.note("위키"), "utf8"), "폴더가 아니라 파일");
    assert.equal(box.state().LAST_COMMIT, undefined);
    fs.rmSync(box.note("위키"));
    assert.equal((await receive(box, github)).code, 0);
    assert.deepEqual(notesIn(box.target), FIRST);
  });
});

test("관리자 권한으로는 돌지 않는다", { skip: !IS_ROOT && "관리자로 시험을 돌릴 때만 확인할 수 있다" }, async (t) => {
  const { github, box } = await ready(t);
  github.publish(makeDelivery(FIRST));
  for (const args of [["run"], ["install"], ["status"], ["uninstall"]]) {
    const result = await box.run(args, { server: github, env: { GAEGOL_WIKI_ALLOW_ROOT: null } });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /관리자 권한\(sudo\)으로는 실행하지 않습니다\. sudo 없이 다시 실행해 주세요/);
  }
  assert.equal(github.requests.length, 0);
  assert.deepEqual(notesIn(box.target), {});
});

test("쓰는 법: 모르는 명령이거나 터미널이 아닌 곳에서 그냥 부르면 안내만 한다", async (t) => {
  const box = new Sandbox(t);
  for (const args of [[], ["그런명령없음"], ["__test"], ["__test", "없는_함수"]]) {
    const result = await box.run(args);
    assert.equal(result.code, 2, args.join(" "));
    assert.equal(fs.existsSync(box.app), false);
  }
  const plain = await box.run([]);
  assert.match(plain.stdout, /설치하려면 터미널에 아래 줄을 붙여 넣으세요/);
  assert.ok(plain.stdout.includes(`bash -c "$(curl -fsSL ${INSTALL_URL})"`));
  const help = await box.run(["--help"]);
  assert.equal(help.code, 0);
  assert.equal(help.stdout, plain.stdout);

  // 내려받다가 끊긴 파일은 아무 일도 하지 않는다. (마지막 줄에서야 일을 시작하므로)
  const text = fs.readFileSync(SCRIPT, "utf8");
  assert.ok(text.endsWith(`\n${LAST_LINE}\n`));
  const cut = path.join(box.root, "끊긴 파일.sh");
  fs.writeFileSync(cut, text.slice(0, text.lastIndexOf(LAST_LINE)));
  const nothing = await execute(BASH, [cut, "run"], { env: box.env(null), cwd: box.root });
  assert.equal(nothing.code, 0);
  assert.equal(nothing.stdout + nothing.stderr, "");
  assert.deepEqual(fs.readdirSync(box.home), ["내 볼트"]);
});

// ───────────── 열쇠 지키기 ─────────────

/** 지금 돌고 있는 프로그램들의 명령줄 */
async function commandLines() {
  if (IS_LINUX) {
    const lines = [];
    for (const pid of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        lines.push(fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" "));
      } catch {
        // 그새 끝난 프로그램
      }
    }
    return lines;
  }
  return (await execute("ps", ["-axww", "-o", "command="])).stdout.split("\n");
}

test("열쇠는 기록에도, 화면에도, 어떤 프로그램의 명령줄에도 나타나지 않는다", async (t) => {
  const { github, box } = await ready(t);
  github.publish(makeDelivery(FIRST));
  github.delayMs = 1500; // curl 이 돌고 있는 동안 명령줄을 들여다볼 틈을 만든다

  let finished = false;
  const running = receive(box, github).then((result) => {
    finished = true;
    return result;
  });
  const seen = new Set();
  while (!finished) {
    for (const line of await commandLines()) seen.add(line);
    await sleep(20);
  }
  const result = await running;
  assert.equal(result.code, 0);
  assert.equal(github.requests[0].headers.authorization, `Bearer ${TOKEN}`, "열쇠는 요청 머리말로만 간다");

  const curls = [...seen].filter((line) => /(^|\/)curl /.test(line) && line.includes(github.url));
  assert.ok(curls.length > 0, "curl 이 도는 동안의 명령줄을 실제로 보았다");
  assert.deepEqual([...seen].filter((line) => line.includes(TOKEN)), []);
  assert.deepEqual([...seen].filter((line) => line.includes("Bearer")), []);

  // 여러 가지로 실패시켜 본 뒤에도 기록과 화면에는 없다.
  github.delayMs = 0;
  const outputs = [result];
  github.commitStatus = 401;
  outputs.push(await receive(box, github));
  github.commitStatus = 500;
  outputs.push(await receive(box, github));
  github.commitStatus = null;
  github.publish(makeDelivery(NEXT, { change: (draft) => (draft.manifest = null) }));
  outputs.push(await receive(box, github));
  outputs.push(await box.run(["status"], { server: github }));
  for (const output of outputs) assert.ok(!(output.stdout + output.stderr).includes(TOKEN));
  assert.ok(box.logLines().length >= 4);
  assert.ok(!box.logText().includes(TOKEN));
  for (const name of fs.readdirSync(box.app)) {
    const file = path.join(box.app, name);
    if (fs.statSync(file).isFile()) assert.ok(!fs.readFileSync(file, "utf8").includes(TOKEN), `${name} 에 열쇠가 적혀 있으면 안 된다`);
  }
});

const FAKE_SECURITY = `
# 시험용 가짜 security: 키체인 대신 파일 하나에 적는다. 불린 인자를 적어 둔다.
printf '%s\\n' "$*" >> "$FAKE_SECURITY_LOG"
one() {
  local cmd=\${1:-} service='' account='' secret='' show=0 s a p
  shift
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -s) service=$2; shift 2 ;;
      -a) account=$2; shift 2 ;;
      -w) if [ "$cmd" = add-generic-password ]; then secret=$2; shift 2; else show=1; shift; fi ;;
      *) shift ;;
    esac
  done
  case "$cmd" in
    add-generic-password) printf '%s %s %s\\n' "$service" "$account" "$secret" > "$FAKE_KEYCHAIN" ;;
    find-generic-password)
      [ -f "$FAKE_KEYCHAIN" ] || return 44
      read -r s a p < "$FAKE_KEYCHAIN"
      [ "$s" = "$service" ] && [ "$a" = "$account" ] || return 44
      if [ "$show" = 1 ]; then printf '%s\\n' "$p"; else echo 'keychain: "fake"'; fi ;;
    delete-generic-password) rm -f "$FAKE_KEYCHAIN" ;;
    *) return 1 ;;
  esac
}
if [ "\${1:-}" = -i ]; then
  [ "\${FAKE_SECURITY_NO_STDIN:-}" = 1 ] && exit 1
  status=0
  while read -r line; do one $line || status=$?; done
  exit "$status"
fi
one "$@"
`;

/** 가짜 security 를 쓰는 환경 (맥이 아닌 곳에서 키체인 다루는 순서를 확인한다) */
function withFakeKeychain(box, extra = {}) {
  return {
    PATH: fakeTool(box, "security", FAKE_SECURITY),
    FAKE_KEYCHAIN: path.join(box.root, "가짜 키체인"),
    FAKE_SECURITY_LOG: path.join(box.root, "security 기록"),
    GAEGOL_WIKI_TOKEN: null,
    GAEGOL_WIKI_KEYCHAIN: null,
    ...extra,
  };
}

test("키체인: 열쇠를 넣을 때 명령줄에 쓰지 않는다 (가짜 security)", { skip: !IS_LINUX && "맥에서는 아래의 진짜 키체인 시험으로 확인한다" }, async (t) => {
  const box = new Sandbox(t);
  const env = withFakeKeychain(box);
  const calls = () => fs.readFileSync(env.FAKE_SECURITY_LOG, "utf8");

  assert.notEqual((await box.call("keychain_read", [], { env })).code, 0, "처음에는 없다");
  assert.notEqual((await box.call("keychain_has", [], { env })).code, 0);
  assert.equal((await box.call("keychain_store", [TOKEN], { env })).code, 0);
  assert.equal(fs.readFileSync(env.FAKE_KEYCHAIN, "utf8"), `gaegol-wiki-receiver github-token ${TOKEN}\n`);
  assert.ok(!calls().includes(TOKEN), "security 의 인자에 열쇠가 없다 (표준 입력으로 넘겼다)");
  assert.ok(calls().split("\n").includes("-i"));
  assert.equal((await box.call("keychain_read", [], { env })).stdout, `${TOKEN}\n`);
  assert.equal((await box.call("keychain_has", [], { env })).code, 0);
  assert.equal((await box.call("keychain_has", [], { env })).stdout, "", "있는지만 보고 아무것도 보여 주지 않는다");

  // 시험용 키체인 파일을 따로 정한 경우에도 같다.
  const named = { ...env, GAEGOL_WIKI_KEYCHAIN: path.join(box.root, "test.keychain-db") };
  fs.rmSync(env.FAKE_SECURITY_LOG);
  assert.equal((await box.call("keychain_store", [`${TOKEN}2`], { env: named })).code, 0);
  assert.ok(!calls().includes(TOKEN));

  // 표준 입력 방식이 안 되는 맥이라면, 그때만 인자로 넘긴다.
  fs.rmSync(env.FAKE_KEYCHAIN);
  assert.equal((await box.call("keychain_store", [TOKEN], { env: { ...env, FAKE_SECURITY_NO_STDIN: "1" } })).code, 0);
  assert.equal((await box.call("keychain_read", [], { env })).stdout, `${TOKEN}\n`);

  // 이상한 글자가 든 열쇠는 넣지 않는다.
  assert.notEqual((await box.call("keychain_store", ["x y"], { env })).code, 0);
  assert.equal((await box.call("keychain_read", [], { env })).stdout, `${TOKEN}\n`);

  assert.equal((await box.call("keychain_delete", [], { env })).code, 0);
  assert.notEqual((await box.call("keychain_read", [], { env })).code, 0);
});

// ───────────── 설치 ─────────────

test("설정 파일: 별난 경로도 글자 그대로 적고 읽는다 (명령으로 읽지 않는다)", async (t) => {
  const box = new Sandbox(t);
  fs.mkdirSync(box.app, { recursive: true });
  const file = path.join(box.app, "config");
  const odd = `/Users/누구/볼트 "큰" '작은' $HOME $(touch ${box.root}/실행됨) \`id\` \\n =a=b # ; & | * ? ! ~ (괄호) [대괄호]  두 칸 `;

  assert.equal((await box.call("write_config", [odd, "1"])).code, 0);
  assert.equal(fs.readFileSync(file, "utf8"), `VAULT=${odd}\nOPEN_OBSIDIAN=1\n`, "받는 곳이 기본값이면 적지 않는다");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal((await box.call("kv_get", [file, "VAULT"])).stdout, `${odd}\n`);
  assert.equal((await box.call("kv_get", [file, "OPEN_OBSIDIAN"])).stdout, "1\n");
  assert.notEqual((await box.call("kv_get", [file, "없는이름"])).code, 0);
  assert.notEqual((await box.call("kv_get", [file, "VAUL"])).code, 0, "이름의 앞부분만 같은 것은 다른 이름이다");
  assert.ok(!fs.existsSync(path.join(box.root, "실행됨")));

  // 받는 곳을 바꿔 설치하면 뒤에서 도는 작업도 알 수 있게 적어 둔다.
  const env = { GAEGOL_WIKI_API: "http://127.0.0.1:9", GAEGOL_WIKI_REPO: "someone/other", GAEGOL_WIKI_BRANCH: "next" };
  assert.equal((await box.call("write_config", ["/볼트", "0"], { env })).code, 0);
  assert.deepEqual(box.config(), { VAULT: "/볼트", OPEN_OBSIDIAN: "0", API: "http://127.0.0.1:9", REPO: "someone/other", BRANCH: "next" });

  // 값 여러 개를 한 번에 바꾸기: 다른 줄은 그대로 남는다.
  const state = path.join(box.app, "state");
  assert.equal((await box.call("kv_put", [state, "A", "1", "B", "x=y z", "C", ""])).code, 0);
  assert.equal((await box.call("kv_put", [state, "B", `바뀜 "따옴표" $x`, "D", "4"])).code, 0);
  assert.deepEqual(readKeyValues(state), { A: "1", C: "", B: `바뀜 "따옴표" $x`, D: "4" });
  assert.deepEqual(fs.readdirSync(box.app).sort(), ["config", "state"], "임시 파일이 남지 않는다");
});

test("받는 곳 주소 확인: https 만 받고, 이름에 엉뚱한 글자가 있으면 거절한다", async (t) => {
  const box = new Sandbox(t);
  const check = async (env) => (await box.call("check_remote", [], { env })).code;
  assert.equal(await check({}), 0, "기본값");
  assert.equal(await check({ GAEGOL_WIKI_API: "https://github.example.com/api/v3" }), 0);
  assert.equal(await check({ GAEGOL_WIKI_API: "http://127.0.0.1:8080" }), 0, "시험용: 이 컴퓨터 자신");
  assert.equal(await check({ GAEGOL_WIKI_API: "http://localhost:8080" }), 0);
  for (const api of ["http://api.github.com", "http://127.0.0.1.example.com", "ftp://x", "https://", "https://a b", 'https://x"y', "file:///etc"]) {
    assert.equal(await check({ GAEGOL_WIKI_API: api }), 1, api);
  }
  for (const repo of ["하나", "a/b/c", "/b", "a/", "a b/c", "a/b?x", "a/$(id)", "../x"]) {
    const code = await check({ GAEGOL_WIKI_REPO: repo });
    assert.equal(code, repo === "../x" ? 0 : 1, repo);
  }
  for (const branch of ["-x", "a..b", "a b", "a?b", "a#b"]) {
    assert.equal(await check({ GAEGOL_WIKI_BRANCH: branch }), 1, branch);
  }
});

/** 아주 단순한 XML 확인: 꼬리표의 짝이 맞는지 보고, 값들을 차례로 돌려준다 */
function readPlist(xml) {
  const body = xml.replace(/^<\?xml [^>]*\?>\n<!DOCTYPE [^>]*>\n/, "");
  assert.notEqual(body, xml, "머리말이 있다");
  const open = [];
  const values = [];
  const pattern = /<(\/?)([A-Za-z]+)( [^<>]*)?(\/?)>|([^<]+)/gy;
  let text = "";
  let at = 0;
  for (let match = pattern.exec(body); match; match = pattern.exec(body)) {
    at = pattern.lastIndex;
    if (match[5] !== undefined) {
      text = match[5];
      assert.ok(!/&(?!amp;|lt;|gt;)/.test(text), "& 는 바꿔 적어야 한다");
      continue;
    }
    if (match[4]) values.push([match[2], true]);
    else if (match[1]) {
      assert.equal(open.pop(), match[2], "꼬리표의 짝");
      if (["key", "string", "integer"].includes(match[2])) {
        values.push([match[2], text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")]);
      }
    } else open.push(match[2]);
    text = "";
  }
  assert.equal(at, body.length, "끝까지 올바른 XML 이다");
  assert.deepEqual(open, []);
  return values;
}

test("등록 파일(plist): 올바른 XML 이고, 경로의 & < > 를 바꿔 적는다", async (t) => {
  const box = new Sandbox(t);
  const plain = await box.call("write_plist", [], { env: { GAEGOL_WIKI_KEYCHAIN: null, GAEGOL_WIKI_NO_NOTIFY: null } });
  assert.equal(plain.code, 0, plain.stderr);
  assert.deepEqual(readPlist(fs.readFileSync(box.plist, "utf8")), [
    ["key", "Label"],
    ["string", LABEL],
    ["key", "ProgramArguments"],
    ["string", "/bin/bash"],
    ["string", box.installed],
    ["string", "run"],
    ["key", "StartInterval"],
    ["integer", "600"],
    ["key", "RunAtLoad"],
    ["true", true],
    ["key", "ProcessType"],
    ["string", "Background"],
  ]);
  assert.equal(fs.statSync(box.plist).mode & 0o022, 0, "다른 사람이 고칠 수 없다");

  // 시험용으로 자리를 바꿔 설치하면, 뒤에서 도는 작업도 같은 자리를 쓰도록 함께 적는다. 열쇠는 적지 않는다.
  const oddHome = path.join(box.root, `프로그램 <a> & "b" 'c' >`);
  const agents = path.join(box.root, "등록 폴더");
  const env = {
    GAEGOL_WIKI_HOME: oddHome,
    GAEGOL_WIKI_LOG: path.join(box.root, "기록 & 파일.log"),
    GAEGOL_WIKI_AGENT_DIR: agents,
    GAEGOL_WIKI_KEYCHAIN: path.join(box.root, "test.keychain-db"),
    GAEGOL_WIKI_TOKEN: TOKEN,
  };
  assert.equal((await box.call("write_plist", [], { env })).code, 0);
  const xml = fs.readFileSync(path.join(agents, `${LABEL}.plist`), "utf8");
  assert.ok(xml.includes(`<string>${path.join(box.root, `프로그램 &lt;a&gt; &amp; "b" 'c' &gt;`)}/wiki-receiver.sh</string>`));
  const values = readPlist(xml);
  assert.deepEqual(values[4], ["string", path.join(oddHome, "wiki-receiver.sh")]);
  assert.deepEqual(values.slice(12), [
    ["key", "EnvironmentVariables"],
    ["key", "GAEGOL_WIKI_HOME"],
    ["string", oddHome],
    ["key", "GAEGOL_WIKI_LOG"],
    ["string", path.join(box.root, "기록 & 파일.log")],
    ["key", "GAEGOL_WIKI_KEYCHAIN"],
    ["string", path.join(box.root, "test.keychain-db")],
    ["key", "GAEGOL_WIKI_NO_NOTIFY"],
    ["string", "1"],
  ]);
  assert.ok(!xml.includes(TOKEN));

  // 줄바꿈이 든 경로로는 등록 파일을 쓰지 않는다.
  const broken = await box.call("write_plist", [], { env: { GAEGOL_WIKI_HOME: `${box.root}/줄\n바꿈`, GAEGOL_WIKI_AGENT_DIR: path.join(box.root, "다른 등록 폴더") } });
  assert.notEqual(broken.code, 0);
  assert.ok(!fs.existsSync(path.join(box.root, "다른 등록 폴더", `${LABEL}.plist`)));
});

test("끌어다 놓은 경로 다듬기: 터미널이 붙인 \\ 와 따옴표를 걷어 낸다", async (t) => {
  const box = new Sandbox(t);
  const cases = [
    ["/Users/kim/Obsidian", "/Users/kim/Obsidian"],
    ["/Users/kim/My\\ Vault ", "/Users/kim/My Vault"],
    ["/Users/kim/볼트\\ \\(글\\)/", "/Users/kim/볼트 (글)"],
    ["/Users/kim/a\\$b\\!c\\&d\\'e\\\"f\\;g\\*h", "/Users/kim/a$b!c&d'e\"f;g*h"],
    ["/Users/kim/back\\\\slash", "/Users/kim/back\\slash"],
    ["'/Users/kim/My Vault'", "/Users/kim/My Vault"],
    ["'/Users/kim/It'\\''s here' ", "/Users/kim/It's here"],
    ['"/Users/kim/My Vault"', "/Users/kim/My Vault"],
    ['"/Users/kim/a\\"b\\$c\\\\d"', '/Users/kim/a"b$c\\d'],
    ["  /Users/kim/한글 볼트  ", "/Users/kim/한글 볼트"],
    ["/Users/kim/끝에 빈칸\\  ", "/Users/kim/끝에 빈칸 "],
    ["~/Documents/볼트", `${box.home}/Documents/볼트`],
    ["~", box.home],
    ["/", "/"],
    ["", ""],
  ];
  for (const [typed, expected] of cases) {
    const result = await box.call("clean_dragged_path", [typed]);
    assert.equal(result.code, 0);
    assert.equal(result.stdout, `${expected}\n`, typed);
  }
});

test("열쇠 모양 확인: github_pat_ 로 시작하는 새 방식만 받는다", async (t) => {
  const box = new Sandbox(t);
  const ok = async (token) => (await box.call("token_format_ok", [token])).code === 0;
  assert.equal(await ok(TOKEN), true);
  assert.equal(await ok(`github_pat_${"a".repeat(19)}`), true, "모두 30자");
  assert.equal(await ok(`github_pat_${"a".repeat(18)}`), false, "모두 29자");
  assert.equal(await ok(`github_pat_${"a".repeat(244)}`), true);
  assert.equal(await ok(`github_pat_${"a".repeat(245)}`), false);
  for (const bad of [
    "",
    "github_pat_",
    `ghp_${"a".repeat(36)}`,
    `GITHUB_PAT_${"a".repeat(30)}`,
    `github_pat_${"a".repeat(30)}-b`,
    `github_pat_${"a".repeat(30)} b`,
    `github_pat_${"a".repeat(30)}\nb`,
    `github_pat_${"가".repeat(30)}`,
    ` github_pat_${"a".repeat(30)}`,
  ]) {
    assert.equal(await ok(bad), false, JSON.stringify(bad));
  }
});

test("받을 폴더 정하기: 표시가 있으면 그대로 쓰고, 없거나 비었으면 만들고, 다른 것이 들어 있으면 손대지 않는다", async (t) => {
  const box = new Sandbox(t);
  const decide = async () => (await box.call("decide_target", [box.vault])).stdout;

  assert.equal(await decide(), "create\n", "폴더가 없다");
  fs.mkdirSync(box.target);
  assert.equal(await decide(), "create\n", "빈 폴더");
  fs.writeFileSync(box.note(".DS_Store"), "Finder 가 만든 파일");
  assert.equal(await decide(), "create\n", ".DS_Store 만 있으면 빈 것으로 친다");
  fs.writeFileSync(box.note("내가 쓴 글.md"), "소중한 글");
  assert.equal(await decide(), "refuse\n", "다른 내용이 들어 있다");
  fs.rmSync(box.note("내가 쓴 글.md"));
  fs.mkdirSync(box.note(".obsidian"));
  assert.equal(await decide(), "refuse\n", "점으로 시작하는 것이라도 들어 있으면 빈 것이 아니다");
  fs.rmSync(box.note(".obsidian"), { recursive: true });

  assert.equal((await box.call("create_target", [box.vault])).code, 0);
  const marker = fs.readFileSync(box.note(MARKER), "utf8");
  assert.match(marker, /자동으로 채웁니다/);
  assert.match(marker, /여기서 고친 내용은 다음에 받을 때 덮어씁니다/);
  assert.equal(await decide(), "reuse\n");
  fs.writeFileSync(box.note("받은 글.md"), "글");
  assert.equal(await decide(), "reuse\n", "표시가 있으면 글이 있어도 그대로 쓴다");

  fs.rmSync(box.note(MARKER));
  fs.symlinkSync("/etc/hosts", box.note(MARKER));
  assert.equal(await decide(), "refuse\n", "표시 파일이 바로가기면 믿지 않는다");

  fs.rmSync(box.target, { recursive: true });
  fs.writeFileSync(box.target, "폴더가 아니라 파일");
  assert.equal(await decide(), "refuse\n");
  fs.rmSync(box.target);
  fs.symlinkSync(box.home, box.target);
  assert.equal(await decide(), "refuse\n", "바로가기");
});

test("프로그램 파일 놓기: 파일로 시작하면 복사하고, bash -c 로 시작하면 내려받아 끝까지 왔는지 확인한다", async (t) => {
  const text = fs.readFileSync(SCRIPT, "utf8");

  await t.test("파일로 시작", async (t) => {
    const box = new Sandbox(t);
    assert.equal((await box.call("install_script_file")).code, 0);
    assert.equal(fs.readFileSync(box.installed, "utf8"), text);
    assert.equal(fs.statSync(box.installed).mode & 0o777, 0o700);
    assert.equal(fs.statSync(box.app).mode & 0o077, 0, "프로그램 폴더는 나만 본다");
    // 설치된 파일로 다시 설치해도 된다.
    assert.equal((await box.call("install_script_file", [], { script: box.installed })).code, 0);
    assert.equal(fs.readFileSync(box.installed, "utf8"), text);
    assert.deepEqual(fs.readdirSync(box.app), ["wiki-receiver.sh"]);
  });

  // 실제로는 bash -c "$(curl …)" 이므로, 끝의 줄바꿈이 떨어진 글이 넘어온다.
  const viaDashC = (box, source, code = text.trimEnd()) =>
    execute(BASH, ["-c", code, "bash", "__test", "install_script_file"], {
      env: box.env(null, { GAEGOL_WIKI_SOURCE: source }),
      cwd: box.root,
    });

  await t.test("bash -c 로 시작: 정해 준 주소에서 다시 받는다", async (t) => {
    const box = new Sandbox(t);
    const copy = path.join(box.root, "받을 곳 (한글).sh");
    fs.writeFileSync(copy, `${text}# 내려받은 것임을 알아보는 표시\n${LAST_LINE}\n`);
    const result = await viaDashC(box, pathToFileURL(copy).href);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(fs.readFileSync(box.installed, "utf8"), fs.readFileSync(copy, "utf8"));
    assert.equal(fs.statSync(box.installed).mode & 0o777, 0o700);
  });

  await t.test("bash -c 로 시작: 받은 것이 끊겼거나 받지 못하면, 지금 돌고 있는 글을 그대로 적는다", async (t) => {
    for (const broken of [text.slice(0, text.length - 200), "#!/bin/bash\necho 다른 프로그램\n", ""]) {
      const box = new Sandbox(t);
      const copy = path.join(box.root, "끊긴 것.sh");
      fs.writeFileSync(copy, broken);
      const result = await viaDashC(box, pathToFileURL(copy).href);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(fs.readFileSync(box.installed, "utf8"), text, "끊긴 파일은 설치되지 않는다");
    }
    const box = new Sandbox(t);
    assert.equal((await viaDashC(box, pathToFileURL(path.join(box.root, "없는 파일.sh")).href)).code, 0);
    assert.equal(fs.readFileSync(box.installed, "utf8"), text);
    // 끝에 줄바꿈이 붙은 채 넘어와도 같은 파일이 된다.
    const other = new Sandbox(t);
    assert.equal((await viaDashC(other, pathToFileURL(path.join(other.root, "없는 파일.sh")).href, text)).code, 0);
    assert.equal(fs.readFileSync(other.installed, "utf8"), text);
  });
});

/** 설치를 처음부터 끝까지 돌린다. answers 는 터미널에 입력할 줄들이다. */
function install(box, github, answers, env = {}) {
  const file = path.join(box.root, "입력");
  fs.writeFileSync(file, answers.map((line) => `${line}\n`).join(""));
  return box.run(["install"], { server: github, env: { GAEGOL_WIKI_TTY: file, ...env } });
}
/** 터미널에 폴더를 끌어다 놓았을 때 들어오는 글자 */
const dragged = (folder) => `${folder.replace(/([ ()'"$!&;*?\\[\]])/g, "\\$1")} `;

test("설치: 처음부터 끝까지 한 번에 된다", async (t) => {
  const github = await startGitHub(t);
  const delivery = makeDelivery(FIRST);
  github.publish(delivery);
  const box = new Sandbox(t, { vaultName: "내 볼트 (글) & 메모" });
  fs.mkdirSync(path.join(box.vault, ".obsidian"));
  fs.writeFileSync(path.join(box.vault, "원래 있던 글.md"), "볼트의 다른 글\n");

  // 입력: 볼트 폴더를 끌어다 놓고 Enter, 옵시디언 열기는 Enter(예)
  const result = await install(box, github, [dragged(box.vault), ""]);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const out = result.stdout;
  assert.match(out, /^개골 위키 받기를 설치합니다\.\n이 Mac 이 10분마다 위키의 새 글을 받아, 옵시디언 볼트 안의 '지식창고' 폴더에 넣어 둡니다\.\n/);
  assert.match(out, /볼트 안에 '지식창고' 폴더를 만들었습니다/);
  assert.match(out, /새 내용을 받았을 때 옵시디언이 꺼져 있으면 뒤에서 조용히 열까요\? \(권장: 예\)/);
  assert.match(out, /받기 성공: 문서 4개/);
  // Remotely Save 의 설정 이름은 화면에 보이는 영어 그대로 알려 준다.
  assert.ok(out.includes('"Schedule For Auto Run" 을 "every 10 minutes" 로'));
  assert.ok(out.includes('"Run Once On Start Up Automatically" 를 "sync once after 10 seconds of start up" 으로'));
  assert.match(out, /'지식창고' 폴더 안의 글은 읽기만 하세요\. 여기서 고친 내용은 다음에 받을 때 덮어씁니다/);
  assert.ok(out.includes(`    bash '${box.installed}' status\n`));
  assert.ok(out.includes(`    bash '${box.installed}' uninstall\n`));
  assert.ok(!out.includes(TOKEN));
  assert.equal(result.stderr, "");

  assert.deepEqual(box.config(), { VAULT: box.vault, OPEN_OBSIDIAN: "1", API: github.url });
  assert.equal(fs.readFileSync(box.installed, "utf8"), fs.readFileSync(SCRIPT, "utf8"));
  assert.equal(fs.statSync(box.installed).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(box.app, "config")).mode & 0o777, 0o600);
  assert.ok(fs.readFileSync(box.plist, "utf8").includes(`<string>${box.installed.replaceAll("&", "&amp;")}</string>`));
  assert.deepEqual(notesIn(box.target), FIRST);
  assert.match(fs.readFileSync(box.note(MARKER), "utf8"), /자동으로 채웁니다/);
  assert.equal(fs.readFileSync(path.join(box.vault, "원래 있던 글.md"), "utf8"), "볼트의 다른 글\n");
  assert.equal(box.state().LAST_COMMIT, delivery.commit);
  assert.deepEqual(box.leftovers(), []);

  // 설치된 파일이 혼자서도 돈다. (뒤에서 도는 작업이 부르는 그대로)
  github.publish(makeDelivery(NEXT));
  const later = await box.run(["run"], { script: box.installed, env: { GAEGOL_WIKI_TOKEN: TOKEN } });
  assert.equal(later.code, 0, later.stderr);
  assert.deepEqual(notesIn(box.target), NEXT);

  // 다시 설치해도 안전하다: 볼트는 Enter 로 그대로, 받은 글은 건드리지 않는다.
  const before = snapshot(box.vault);
  const again = await install(box, github, ["", ""]);
  assert.equal(again.code, 0, again.stdout + again.stderr);
  assert.ok(again.stdout.includes(`지금 쓰는 볼트: ${box.vault}\n`));
  assert.match(again.stdout, /'지식창고' 폴더가 이미 준비되어 있어 그대로 씁니다/);
  assert.match(again.stdout, /받기 성공: 문서 3개/);
  assert.deepEqual(snapshot(box.vault), before, "내용이 같은 글은 다시 쓰지 않는다");
  assert.deepEqual(box.config(), { VAULT: box.vault, OPEN_OBSIDIAN: "1", API: github.url });

  // 옵시디언 열기를 끄면 그대로 기억하고, 다음 설치 때 Enter 는 "그대로"다.
  assert.equal((await install(box, github, ["", "n"])).code, 0);
  assert.equal(box.config().OPEN_OBSIDIAN, "0");
  const kept = await install(box, github, ["", ""]);
  assert.match(kept.stdout, /지금은 아니오입니다/);
  assert.equal(box.config().OPEN_OBSIDIAN, "0");
  assert.equal((await install(box, github, ["", "ㅛ"])).code, 0, "한글 자판 그대로 y 자리를 눌러도 된다");
  assert.equal(box.config().OPEN_OBSIDIAN, "1");
});

test("설치: 볼트를 바꾸면 새 볼트에 처음부터 다시 받는다", async (t) => {
  const github = await startGitHub(t);
  github.publish(makeDelivery(FIRST));
  const box = new Sandbox(t);
  const other = path.join(box.home, "새 볼트");
  for (const vault of [box.vault, other]) fs.mkdirSync(path.join(vault, ".obsidian"), { recursive: true });

  assert.equal((await install(box, github, [dragged(box.vault), ""])).code, 0);
  // 지금 볼트를 그대로 쓰겠느냐는 물음에 n, 그리고 새 볼트를 끌어다 놓는다.
  const result = await install(box, github, ["n", `'${other}'`, ""]);
  assert.equal(result.code, 0, result.stdout);
  assert.equal(box.config().VAULT, other);
  assert.deepEqual(notesIn(path.join(other, FOLDER)), FIRST, "판 번호가 같아도 새 볼트에는 다시 받는다");
  assert.deepEqual(notesIn(box.target), FIRST, "옛 볼트의 글은 그대로 둔다");
});

test("설치: 옵시디언 설정이 없는 폴더는 한 번 더 묻고, 없는 폴더는 다시 묻는다", async (t) => {
  const github = await startGitHub(t);
  github.publish(makeDelivery(FIRST));
  const box = new Sandbox(t);

  // 없는 폴더 → 설정 없는 폴더에 Enter(아니오) → 같은 폴더에 y
  const result = await install(box, github, ["/없는/폴더", dragged(box.vault), "", dragged(box.vault), "y", ""]);
  assert.equal(result.code, 0, result.stdout);
  assert.match(result.stdout, /그런 폴더를 찾지 못했습니다/);
  assert.match(result.stdout, /옵시디언 설정\(\.obsidian 폴더\)이 없어서, 볼트가 아닌 것 같습니다/);
  assert.deepEqual(notesIn(box.target), FIRST);

  // 세 번 모두 못 고르면 멈춘다. 아무것도 설치하지 않는다.
  const lost = new Sandbox(t);
  const stopped = await install(lost, github, ["/없는/폴더", "상대/경로", "/또/없는/폴더"]);
  assert.equal(stopped.code, 1);
  assert.match(stopped.stdout, /볼트 폴더를 정하지 못해 설치를 멈춥니다/);
  assert.ok(!fs.existsSync(lost.app));
  assert.ok(!fs.existsSync(lost.plist));
});

test("설치: 볼트에 이미 같은 이름의 폴더가 있으면 손대지 않고 멈춘다", async (t) => {
  const github = await startGitHub(t);
  github.publish(makeDelivery(FIRST));
  const box = new Sandbox(t);
  fs.mkdirSync(path.join(box.vault, ".obsidian"));
  fs.mkdirSync(box.target);
  fs.writeFileSync(box.note("내가 쓴 글.md"), "소중한 글\n");
  const before = snapshot(box.home);

  const result = await install(box, github, [dragged(box.vault), ""]);
  assert.equal(result.code, 1);
  assert.match(result.stdout, /이미 같은 이름의 폴더가 있습니다\. 이름을 바꾸거나 옮긴 뒤 다시 실행해 주세요\./);
  assert.deepEqual(snapshot(box.home), before, "볼트도 그대로, 설치된 것도 없다");
  assert.equal(github.count("tarball"), 0);
  assert.deepEqual(box.leftovers(), []);
});

test("설치: 열쇠를 확인하다 걸리면 까닭을 알려 주고 멈춘다", async (t) => {
  const setUp = async (t) => {
    const github = await startGitHub(t);
    const box = new Sandbox(t);
    fs.mkdirSync(path.join(box.vault, ".obsidian"));
    return { github, box };
  };

  await t.test("열쇠가 맞지 않는다", async (t) => {
    const { github, box } = await setUp(t);
    const result = await install(box, github, [dragged(box.vault), ""], { GAEGOL_WIKI_TOKEN: "github_pat_wrong000000000000000000000" });
    assert.equal(result.code, 1);
    assert.match(result.stdout, /열쇠가 맞지 않습니다/);
    assert.ok(!fs.existsSync(box.app));
  });

  await t.test("이 열쇠로는 저장소가 보이지 않는다", async (t) => {
    const { github, box } = await setUp(t);
    github.commitStatus = 404;
    github.repoStatus = 404;
    const result = await install(box, github, [dragged(box.vault), ""]);
    assert.equal(result.code, 1);
    assert.match(result.stdout, /이 열쇠로는 글 저장소가 보이지 않습니다\. 열쇠를 만들 때 저장소 선택에서 gaegol-wiki 를 골랐는지, Contents 를 Read-only 로 했는지 확인해 주세요/);
    assert.deepEqual(github.requests.map((request) => request.kind), ["commit", "repo"]);
  });

  await t.test("읽을 권한이 없다", async (t) => {
    const { github, box } = await setUp(t);
    github.commitStatus = 403;
    const result = await install(box, github, [dragged(box.vault), ""]);
    assert.equal(result.code, 1);
    assert.match(result.stdout, /이 열쇠에는 글을 읽을 권한이 없습니다\. 열쇠를 만들 때 Contents 를 Read-only 로 했는지 확인해 주세요/);
  });

  await t.test("인터넷이 안 된다", async (t) => {
    const { github, box } = await setUp(t);
    await github.stop();
    const result = await install(box, github, [dragged(box.vault), ""]);
    assert.equal(result.code, 1);
    assert.match(result.stdout, /GitHub 에 연결하지 못했습니다\. 인터넷 연결을 확인한 뒤 설치 명령을 다시 실행해 주세요/);
    assert.ok(!fs.existsSync(box.app));
  });

  await t.test("저장소는 보이는데 아직 전달된 것이 없으면 설치는 끝까지 한다", async (t) => {
    const { github, box } = await setUp(t);
    const result = await install(box, github, [dragged(box.vault), ""]);
    assert.equal(result.code, 0, result.stdout);
    assert.match(result.stdout, /아직 전달된 글이 없습니다\. 글이 준비되면 10분 안에 저절로 받습니다/);
    assert.ok(fs.existsSync(box.installed));
    assert.ok(fs.existsSync(box.plist));
    assert.deepEqual(fs.readdirSync(box.target), [MARKER]);
    // 글이 올라오면 다음 차례에 받는다.
    github.publish(makeDelivery(FIRST));
    assert.equal((await receive(box, github)).code, 0);
    assert.deepEqual(notesIn(box.target), FIRST);
  });

  await t.test("입력이 끊기면 멈춘다", async (t) => {
    const { github, box } = await setUp(t);
    const result = await install(box, github, []);
    assert.equal(result.code, 1);
    assert.ok(!fs.existsSync(box.app));
  });
});

test("설치: 처음 받기가 실패해도 설치는 마치고, 까닭과 할 일을 알려 준다", async (t) => {
  const github = await startGitHub(t);
  const box = new Sandbox(t);
  fs.mkdirSync(path.join(box.vault, ".obsidian"));
  github.publish(makeDelivery(FIRST, { change: (draft) => (draft.manifest = null) }));
  const result = await install(box, github, [dragged(box.vault), ""]);
  assert.equal(result.code, 0, result.stdout);
  assert.match(result.stdout, /받기 실패: 전달된 내용에 문제가 있어 '지식창고' 폴더는 그대로 두었습니다\. Claude에게 알려 주세요/);
  assert.ok(fs.existsSync(box.plist), "뒤에서 도는 작업은 등록해 둔다 (고쳐지면 저절로 받는다)");
});

test("설치: 맥이 아니면 설치하지 않는다", { skip: !IS_LINUX && "맥이 아닌 곳에서만 확인할 수 있다" }, async (t) => {
  const github = await startGitHub(t);
  const box = new Sandbox(t);
  const result = await install(box, github, [dragged(box.vault), ""], { GAEGOL_WIKI_NO_LAUNCHCTL: null });
  assert.equal(result.code, 1);
  assert.match(result.stdout, /이 프로그램은 Mac 에서만 설치할 수 있습니다/);
  assert.equal(github.requests.length, 0);
  assert.ok(!fs.existsSync(box.app));
});

test("설치: 열쇠를 입력받아 확인하고 키체인에 넣는다 (가짜 security)", { skip: !IS_LINUX && "맥에서는 아래의 진짜 키체인 시험으로 확인한다" }, async (t) => {
  const start = async (t) => {
    const github = await startGitHub(t);
    github.publish(makeDelivery(FIRST));
    const box = new Sandbox(t);
    fs.mkdirSync(path.join(box.vault, ".obsidian"));
    return { github, box, env: withFakeKeychain(box) };
  };
  const stored = (env) => (fs.existsSync(env.FAKE_KEYCHAIN) ? fs.readFileSync(env.FAKE_KEYCHAIN, "utf8") : "");

  await t.test("옛 방식 열쇠와 잘린 열쇠는 까닭을 알려 주고 다시 묻는다", async (t) => {
    const { github, box, env } = await start(t);
    const result = await install(box, github, [`ghp_${"a".repeat(36)}`, "github_pat_잘림", `  ${TOKEN}  `, dragged(box.vault), ""], env);
    assert.equal(result.code, 0, result.stdout);
    assert.match(result.stdout, /이 열쇠는 옛 방식\(classic\)이라 쓸 수 없습니다\. Fine-grained token 으로 새로 만들어 주세요/);
    assert.match(result.stdout, /열쇠 모양이 맞지 않습니다\. github_pat_ 로 시작하는 글자를 처음부터 끝까지 복사했는지 확인해 주세요/);
    assert.match(result.stdout, /열쇠를 확인했고, 이 Mac 의 키체인에 넣어 두었습니다/);
    assert.equal(stored(env), `gaegol-wiki-receiver github-token ${TOKEN}\n`);
    assert.ok(!result.stdout.includes(TOKEN), "입력한 열쇠를 화면에 되비추지 않는다");
    assert.ok(!fs.readFileSync(env.FAKE_SECURITY_LOG, "utf8").includes(TOKEN));
    assert.ok(!fs.readFileSync(box.plist, "utf8").includes(TOKEN));
    assert.deepEqual(notesIn(box.target), FIRST, "처음 받기는 키체인의 열쇠로 한다");

    // 다시 설치: 넣어 둔 열쇠가 작동하면 Enter 로 그대로 쓴다.
    fs.rmSync(env.FAKE_SECURITY_LOG);
    const again = await install(box, github, ["", "", ""], env);
    assert.equal(again.code, 0, again.stdout);
    assert.match(again.stdout, /전에 넣어 둔 열쇠가 잘 작동합니다/);
    assert.ok(!fs.readFileSync(env.FAKE_SECURITY_LOG, "utf8").includes("add-generic-password"));

    // 넣어 둔 열쇠가 더는 안 되면 새로 받는다.
    const renewed = `${TOKEN}_new`;
    github.token = renewed;
    const third = await install(box, github, [renewed, "", ""], env);
    assert.equal(third.code, 0, third.stdout);
    assert.match(third.stdout, /전에 넣어 둔 열쇠는 이제 쓸 수 없습니다\. 새 열쇠를 넣어 주세요/);
    assert.equal(stored(env), `gaegol-wiki-receiver github-token ${renewed}\n`);

    // 잘 되는 열쇠라도 n 을 누르면 바꿀 수 있다.
    const newest = `${TOKEN}_newest`;
    const fourth = await install(box, github, ["n", newest, "", ""], env);
    assert.equal(fourth.code, 1, "GitHub 이 모르는 열쇠이므로 세 번 안에 맞추지 못하고 멈춘다");
    assert.equal(stored(env), `gaegol-wiki-receiver github-token ${renewed}\n`, "확인되지 않은 열쇠는 넣지 않는다");
  });

  await t.test("세 번 틀리면 멈춘다", async (t) => {
    const { github, box, env } = await start(t);
    const result = await install(box, github, ["", "github_pat_wrong000000000000000000000", "ghp_x", TOKEN, dragged(box.vault), ""], env);
    assert.equal(result.code, 1);
    assert.match(result.stdout, /아무것도 들어오지 않았습니다/);
    assert.match(result.stdout, /열쇠가 맞지 않습니다/);
    assert.match(result.stdout, /세 번 모두 맞지 않아 설치를 멈춥니다/);
    assert.equal(stored(env), "");
    assert.ok(!fs.existsSync(box.app));
  });

  await t.test("키체인에 넣지 못하면 멈춘다", async (t) => {
    const { github, box, env } = await start(t);
    fakeTool(box, "security", "exit 1");
    const result = await install(box, github, [TOKEN, dragged(box.vault), ""], env);
    assert.equal(result.code, 1);
    assert.match(result.stdout, /열쇠를 이 Mac 의 키체인에 넣지 못했습니다/);
    assert.ok(!fs.existsSync(box.app));
  });
});

// ───────────── 상태 보기, 지우기 ─────────────

test("상태 보기: 한눈에 보이게 한글로 알려 주고, 열쇠는 보여 주지 않는다", async (t) => {
  const github = await startGitHub(t);
  const box = new Sandbox(t);
  const fresh = await box.run(["status"], { server: github });
  assert.equal(fresh.code, 0);
  assert.match(fresh.stdout, /^개골 위키 받기 상태 \(프로그램 판 \d+\)\n· 설치: 되어 있지 않습니다\n/);
  assert.ok(fresh.stdout.includes(`    bash -c "$(curl -fsSL ${INSTALL_URL})"\n`));
  assert.match(fresh.stdout, /· 볼트 폴더: 정해지지 않았습니다\n/);
  assert.match(fresh.stdout, /· 마지막으로 확인에 성공한 때: 아직 없습니다\n/);
  assert.match(fresh.stdout, /· 마지막으로 받은 판: 아직 없습니다\n/);
  assert.match(fresh.stdout, /· 최근 기록:\n {4}\(아직 없습니다\)\n/);
  assert.ok(fresh.stdout.endsWith("\n문제가 있으면 이 화면을 Claude에게 보여 주세요.\n"));
  assert.ok(!fs.existsSync(box.app), "상태를 보는 것만으로는 아무것도 만들지 않는다");

  fs.mkdirSync(path.join(box.vault, ".obsidian"));
  const delivery = makeDelivery(FIRST);
  github.publish(delivery);
  assert.equal((await install(box, github, [dragged(box.vault), ""])).code, 0);
  fs.writeFileSync(box.note("그림.png"), "PNG");
  for (let i = 0; i < 7; i += 1) fs.appendFileSync(box.log, `2026-12-27 0${i}:00 옛 기록 ${i}\n`);

  const status = await box.run(["status"], { server: github });
  assert.equal(status.code, 0);
  assert.equal(status.stderr, "");
  const lines = status.stdout.split("\n");
  assert.equal(lines[1], "· 설치: 되어 있습니다");
  assert.equal(lines[2], `· 볼트 폴더: ${box.target}`);
  assert.equal(lines[3], "· 폴더 안의 글: 4개");
  assert.match(lines[4], /^· 마지막으로 확인에 성공한 때: \d{4}-\d\d-\d\d \d\d:\d\d$/);
  assert.match(lines[5], new RegExp(`^· 마지막으로 받은 판: ${delivery.commit.slice(0, 7)} \\(받은 때 \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d, 글 4개, 원본 판 ${delivery.source.slice(0, 7)}\\)$`));
  assert.match(lines[6], /^· GitHub 열쇠: 키체인에 (들어 있습니다|없습니다)$/);
  if (IS_LINUX) assert.equal(lines[7], "· 뒤에서 10분마다 받기: 꺼져 있습니다");
  assert.equal(lines[8], "· 최근 기록:");
  assert.deepEqual(lines.slice(9, 14), [2, 3, 4, 5, 6].map((i) => `    2026-12-27 0${i}:00 옛 기록 ${i}`), "마지막 다섯 줄");
  assert.ok(status.stdout.endsWith("\n문제가 있으면 이 화면을 Claude에게 보여 주세요.\n"));
  assert.ok(!status.stdout.includes(TOKEN));
  assert.ok(!status.stdout.includes(delivery.commit), "판 번호는 앞의 일곱 글자만");

  // 볼트를 옮겨 버렸을 때
  fs.renameSync(box.vault, path.join(box.home, "옮긴 볼트"));
  const moved = await box.run(["status"], { server: github });
  assert.ok(moved.stdout.includes(`· 볼트 폴더: ${box.target} (지금은 찾을 수 없습니다)\n`));
});

test("지우기: 프로그램이 만든 것만 지우고, 볼트의 글은 그대로 둔다", async (t) => {
  const github = await startGitHub(t);
  github.publish(makeDelivery(FIRST));
  const box = new Sandbox(t);
  fs.mkdirSync(path.join(box.vault, ".obsidian"));
  assert.equal((await install(box, github, [dragged(box.vault), ""])).code, 0);
  fs.writeFileSync(path.join(box.app, "config.tmp.123"), "쓰다 만 설정");
  const vault = snapshot(box.vault);

  // 설치된 파일로 지운다. (돌고 있는 자기 자신을 지워도 끝까지 간다)
  const result = await box.run(["uninstall"], { script: box.installed, server: github });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /개골 위키 받기를 지웠습니다/);
  assert.match(result.stdout, /볼트의 '지식창고' 폴더와 그 안의 글은 그대로 두었습니다/);
  assert.ok(!fs.existsSync(box.app));
  assert.ok(!fs.existsSync(box.plist));
  assert.ok(!fs.existsSync(box.log));
  assert.deepEqual(snapshot(box.vault), vault);

  // 설치한 적이 없어도, 두 번 지워도 탈이 없다.
  assert.equal((await box.run(["uninstall"], { server: github })).code, 0);

  // 프로그램 폴더에 모르는 파일이 있으면 그 파일과 폴더는 남긴다.
  assert.equal((await install(box, github, [dragged(box.vault), ""])).code, 0);
  fs.writeFileSync(path.join(box.app, "내가 둔 파일.txt"), "모르는 파일");
  fs.mkdirSync(path.join(box.app, "내가 둔 폴더"));
  const kept = await box.run(["uninstall"], { server: github });
  assert.equal(kept.code, 0);
  assert.ok(kept.stdout.includes(`프로그램 폴더에 다른 파일이 남아 있어 폴더는 그대로 두었습니다: ${box.app}\n`));
  assert.deepEqual(fs.readdirSync(box.app).sort(), ["내가 둔 파일.txt", "내가 둔 폴더"]);
  assert.deepEqual(snapshot(box.vault), vault);
});

test("지우기: 키체인의 열쇠도 지운다 (가짜 security)", { skip: !IS_LINUX && "맥에서는 아래의 진짜 키체인 시험으로 확인한다" }, async (t) => {
  const box = new Sandbox(t).setUp();
  const env = withFakeKeychain(box);
  assert.equal((await box.call("keychain_store", [TOKEN], { env })).code, 0);
  assert.equal((await box.run(["uninstall"], { env })).code, 0);
  assert.ok(!fs.existsSync(env.FAKE_KEYCHAIN));
  assert.deepEqual(fs.readdirSync(box.target), [MARKER]);
});

// ───────────── 맥에서만 ─────────────

/** 임시 키체인을 만들어 열어 둔다. 끝나면 지우는 함수를 돌려준다. */
async function temporaryKeychain(box) {
  const keychain = path.join(box.root, "test.keychain-db");
  const security = (...args) => execute("security", args);
  const made = await security("create-keychain", "-p", "", keychain);
  assert.equal(made.code, 0, made.stderr);
  await security("set-keychain-settings", keychain);
  assert.equal((await security("unlock-keychain", "-p", "", keychain)).code, 0);
  return { keychain, remove: () => security("delete-keychain", keychain) };
}

test("맥: 등록 파일을 plutil 이 올바르다고 본다", { skip: !IS_MAC && "맥에서만" }, async (t) => {
  const box = new Sandbox(t);
  const oddHome = path.join(box.root, `프로그램 <a> & "b" 'c' >`);
  const result = await box.call("write_plist", [], { env: { GAEGOL_WIKI_HOME: oddHome } });
  assert.equal(result.code, 0, result.stderr);
  const lint = await execute("plutil", ["-lint", box.plist]);
  assert.equal(lint.code, 0, lint.stdout + lint.stderr);
  const converted = await execute("plutil", ["-convert", "json", "-o", "-", box.plist]);
  assert.equal(converted.code, 0, converted.stderr);
  const plist = JSON.parse(converted.stdout);
  assert.equal(plist.Label, LABEL);
  assert.deepEqual(plist.ProgramArguments, ["/bin/bash", path.join(oddHome, "wiki-receiver.sh"), "run"]);
  assert.equal(plist.StartInterval, 600);
  assert.equal(plist.RunAtLoad, true);
  assert.equal(plist.ProcessType, "Background");
  assert.equal(plist.EnvironmentVariables.GAEGOL_WIKI_HOME, oddHome);
});

test("맥: 옵시디언이 적어 둔 볼트 목록을 읽는다 (최근에 연 것부터)", { skip: !IS_MAC && "맥에서만" }, async (t) => {
  const box = new Sandbox(t);
  const folder = path.join(box.home, "Library", "Application Support", "obsidian");
  fs.mkdirSync(folder, { recursive: true });
  const vaults = {
    a1: { path: "/Users/누구/오래된 볼트", ts: 100 },
    b2: { path: box.vault, ts: 300, open: true },
    c3: { path: `/Users/누구/따옴표 "큰" '작은' $HOME \\ 볼트`, ts: 200 },
    d4: { path: "상대/경로", ts: 999 },
    e5: { ts: 1 },
    f6: { path: "/줄\n바꿈", ts: 998 },
  };
  fs.writeFileSync(path.join(folder, "obsidian.json"), JSON.stringify({ vaults }));
  const result = await box.call("list_obsidian_vaults");
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(
    result.stdout.split("\n").filter(Boolean).map((line) => line.normalize("NFC")),
    [box.vault, vaults.c3.path, vaults.a1.path],
  );

  for (const broken of ["{ 깨진 JSON", "[]", '{"vaults": 3}', ""]) {
    fs.writeFileSync(path.join(folder, "obsidian.json"), broken);
    const empty = await box.call("list_obsidian_vaults");
    assert.equal(empty.code, 0);
    assert.equal(empty.stdout.trim(), "", broken);
  }
  fs.rmSync(path.join(folder, "obsidian.json"));
  assert.equal((await box.call("list_obsidian_vaults")).stdout, "");
});

test("맥: 열쇠를 키체인에 넣고, 꺼내고, 바꾸고, 지운다 (임시 키체인)", { skip: !IS_MAC && "맥에서만" }, async (t) => {
  const box = new Sandbox(t);
  const { keychain, remove } = await temporaryKeychain(box);
  try {
    const env = { GAEGOL_WIKI_KEYCHAIN: keychain };
    assert.notEqual((await box.call("keychain_read", [], { env })).code, 0, "처음에는 없다");
    assert.notEqual((await box.call("keychain_has", [], { env })).code, 0);

    assert.equal((await box.call("keychain_store", [TOKEN], { env })).code, 0);
    assert.equal((await box.call("keychain_read", [], { env })).stdout, `${TOKEN}\n`);
    assert.equal((await box.call("keychain_has", [], { env })).code, 0);

    const next = `${TOKEN}_2`;
    assert.equal((await box.call("keychain_store", [next], { env })).code, 0, "있던 것을 바꿔 넣는다");
    assert.equal((await box.call("keychain_read", [], { env })).stdout, `${next}\n`);

    assert.equal((await box.call("keychain_delete", [], { env })).code, 0);
    assert.notEqual((await box.call("keychain_read", [], { env })).code, 0);
    assert.equal((await box.call("keychain_delete", [], { env })).code, 0, "없어도 탈이 없다");
  } finally {
    await remove();
  }
});

test("맥: 설치를 처음부터 끝까지 (열쇠 입력, 옵시디언 볼트 찾기, 키체인)", { skip: !IS_MAC && "맥에서만" }, async (t) => {
  const github = await startGitHub(t);
  github.publish(makeDelivery(FIRST));
  const box = new Sandbox(t);
  fs.mkdirSync(path.join(box.vault, ".obsidian"));
  const folder = path.join(box.home, "Library", "Application Support", "obsidian");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "obsidian.json"), JSON.stringify({ vaults: { a1: { path: box.vault, ts: 1, open: true } } }));
  const { keychain, remove } = await temporaryKeychain(box);
  try {
    const env = { GAEGOL_WIKI_KEYCHAIN: keychain, GAEGOL_WIKI_TOKEN: null };
    // 입력: 열쇠, 찾은 볼트에 Enter, 옵시디언 열기에 Enter
    const result = await install(box, github, [TOKEN, "", ""], env);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /열쇠를 확인했고, 이 Mac 의 키체인에 넣어 두었습니다/);
    assert.match(result.stdout, /옵시디언 볼트를 찾았습니다/);
    assert.match(result.stdout, /받기 성공: 문서 4개/);
    assert.ok(!result.stdout.includes(TOKEN));
    assert.equal((await box.call("keychain_read", [], { env })).stdout, `${TOKEN}\n`);
    assert.deepEqual(notesIn(box.target), FIRST);
    assert.equal((await execute("plutil", ["-lint", box.plist])).code, 0);

    // 그 뒤로는 키체인의 열쇠로 받는다.
    github.publish(makeDelivery(NEXT));
    assert.equal((await receive(box, github, env)).code, 0);
    assert.deepEqual(notesIn(box.target), NEXT);
    const status = await box.run(["status"], { env });
    assert.match(status.stdout, /· GitHub 열쇠: 키체인에 들어 있습니다\n/);
    assert.ok(!status.stdout.includes(TOKEN));

    // 다시 설치: 넣어 둔 열쇠와 볼트를 Enter 로 그대로 쓴다.
    const again = await install(box, github, ["", "", ""], env);
    assert.equal(again.code, 0, again.stdout);
    assert.match(again.stdout, /전에 넣어 둔 열쇠가 잘 작동합니다/);

    // 지우면 키체인의 열쇠도 없어진다.
    assert.equal((await box.run(["uninstall"], { env })).code, 0);
    assert.notEqual((await box.call("keychain_read", [], { env })).code, 0);
    assert.deepEqual(notesIn(box.target), NEXT);
  } finally {
    await remove();
  }
});

test("맥: 옵시디언을 깨우려다 안 되어도 받기는 성공한다", { skip: !(IS_MAC && process.env.CI) && "맥의 자동 시험에서만 (옵시디언이 깔린 Mac 에서는 정말로 열린다)" }, async (t) => {
  const github = await startGitHub(t);
  const box = new Sandbox(t).setUp({ open: 1 });
  github.publish(makeDelivery(FIRST));
  const result = await receive(box, github, { GAEGOL_WIKI_NO_NOTIFY: null });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout + result.stderr, "");
  assert.deepEqual(notesIn(box.target), FIRST);
});

test("맥: 뒤에서 도는 작업으로 등록하면 실제로 받아 온다 (launchd)", { skip: !IS_MAC && "맥에서만" }, async (t) => {
  const domain = `gui/${process.getuid()}`;
  const service = `${domain}/${LABEL}`;
  const launchctl = (...args) => execute("launchctl", args);
  if ((await launchctl("print", domain)).code !== 0) {
    t.skip("화면에 로그인한 사용자가 없는 곳이라 건너뜁니다");
    return;
  }
  if ((await launchctl("print", service)).code === 0) {
    t.skip("같은 이름의 작업이 이미 돌고 있어(실제로 설치해 쓰는 Mac) 건드리지 않습니다");
    return;
  }

  const github = await startGitHub(t);
  const first = makeDelivery(FIRST);
  github.publish(first);
  const box = new Sandbox(t);
  const { keychain, remove } = await temporaryKeychain(box);
  // 뒤에서 도는 작업은 이 시험의 환경 변수를 물려받지 않는다. 자리를 모두 임시 폴더로 정해 등록 파일에 적히게 한다.
  const env = {
    GAEGOL_WIKI_HOME: box.app,
    GAEGOL_WIKI_LOG: box.log,
    GAEGOL_WIKI_AGENT_DIR: box.agents,
    GAEGOL_WIKI_KEYCHAIN: keychain,
    GAEGOL_WIKI_TOKEN: null,
    GAEGOL_WIKI_NO_LAUNCHCTL: null,
  };
  const call = async (name, args = []) => {
    const result = await box.call(name, args, { server: github, env });
    assert.equal(result.code, 0, `${name}: ${result.stdout}${result.stderr}`);
    return result;
  };
  try {
    await call("keychain_store", [TOKEN]);
    await call("install_script_file");
    await call("write_config", [box.vault, "0"]);
    await call("create_target", [box.vault]);
    await call("write_plist");
    assert.equal((await execute("plutil", ["-lint", box.plist])).code, 0);

    // 올리자마자 한 번 돈다.
    await call("agent_load");
    assert.equal((await launchctl("print", service)).code, 0, "작업이 올라가 있다");
    assert.ok(await waitFor(() => box.state().LAST_COMMIT === first.commit, { timeoutMs: 90000 }), `처음 받기가 끝나지 않았다:\n${box.logText()}`);
    assert.deepEqual(notesIn(box.target), FIRST);
    const status = await box.run(["status"], { server: github, env });
    assert.match(status.stdout, /· 뒤에서 10분마다 받기: 켜져 있습니다\n/);

    // 새 판을 올리고 지금 당장 돌려 본다.
    const second = makeDelivery(NEXT);
    github.publish(second);
    assert.equal((await launchctl("kickstart", "-k", service)).code, 0);
    assert.ok(await waitFor(() => box.state().LAST_COMMIT === second.commit, { timeoutMs: 90000 }), `다음 받기가 끝나지 않았다:\n${box.logText()}`);
    assert.deepEqual(notesIn(box.target), NEXT);

    // 지우면 작업이 내려간다.
    const removed = await box.run(["uninstall"], { server: github, env });
    assert.equal(removed.code, 0, removed.stderr);
    assert.notEqual((await launchctl("print", service)).code, 0, "작업이 내려가 있다");
    assert.ok(!fs.existsSync(box.plist));
    assert.deepEqual(notesIn(box.target), NEXT);
  } finally {
    await launchctl("bootout", service);
    await remove();
  }
});
