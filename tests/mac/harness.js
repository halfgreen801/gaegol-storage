// 시험 도우미: 임시 홈 폴더, 프로그램 실행, 전달 묶음 만들기, 폴더 모습 적어 두기.
// 실제 홈 폴더·키체인·볼트는 건드리지 않는다. 모든 것은 임시 폴더 안에서 일어난다.

import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FakeGitHub } from "./fake-github.js";

export const ROOT = path.resolve(import.meta.dirname, "../..");
export const SCRIPT = path.join(ROOT, "mac", "wiki-receiver.sh");
/** 맥에서는 기본 bash(3.2)로 돈다. 다른 bash 로 돌려 보려면 GAEGOL_TEST_BASH 에 경로를 준다. */
export const BASH = process.env.GAEGOL_TEST_BASH || "/bin/bash";
export const IS_MAC = process.platform === "darwin";
export const IS_LINUX = process.platform === "linux";
export const IS_ROOT = process.getuid?.() === 0;
/** 시험용 가짜 열쇠 (진짜 열쇠와 같은 모양) */
export const TOKEN = `github_pat_11TESTONLY0${"a1B2c3D4e5".repeat(2)}_${"Zy9Xw8Vu7Ts6".repeat(5)}`;
export const FOLDER = "지식창고";
export const MARKER = ".gaegol-wiki-receiver";
export const LABEL = "io.github.halfgreen801.gaegol-wiki-receiver";
export const LAST_LINE = 'main "$@"';

export const sha256 = (data) => createHash("sha256").update(data).digest("hex");
export const randomCommit = () => randomBytes(20).toString("hex");
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function startGitHub(t, options = {}) {
  const server = await new FakeGitHub({ token: TOKEN, ...options }).start();
  t.after(() => server.stop());
  return server;
}

/** KEY=값 줄로 된 파일(config, state)을 읽는다 */
export function readKeyValues(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) out[line.slice(0, at)] = line.slice(at + 1);
  }
  return out;
}

/** 프로그램 하나를 끝날 때까지 돌린다. (가짜 서버가 같은 프로세스에서 답해야 하므로 기다리며 돌린다) */
export function execute(command, args, { env, cwd, input = null, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    const err = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });
}

export class Sandbox {
  constructor(t, { vaultName = "내 볼트" } = {}) {
    this.root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gaegol-mac-")));
    this.home = path.join(this.root, "home");
    this.tmp = path.join(this.root, "tmp");
    this.app = path.join(this.home, "Library", "Application Support", "gaegol-wiki-receiver");
    this.log = path.join(this.home, "Library", "Logs", "gaegol-wiki-receiver.log");
    this.agents = path.join(this.home, "Library", "LaunchAgents");
    this.plist = path.join(this.agents, `${LABEL}.plist`);
    this.installed = path.join(this.app, "wiki-receiver.sh");
    this.vault = path.join(this.home, vaultName);
    this.target = path.join(this.vault, FOLDER);
    for (const dir of [this.home, this.tmp, this.vault]) fs.mkdirSync(dir, { recursive: true });
    t.after(() => fs.rmSync(this.root, { recursive: true, force: true }));
  }

  /** 설치를 마친 것처럼 꾸민다: 설정 파일, 받을 폴더, 표시 파일 */
  setUp({ open = 0, config = {} } = {}) {
    fs.mkdirSync(this.app, { recursive: true });
    const lines = [`VAULT=${this.vault}`, `OPEN_OBSIDIAN=${open}`];
    for (const [key, value] of Object.entries(config)) lines.push(`${key}=${value}`);
    fs.writeFileSync(path.join(this.app, "config"), `${lines.join("\n")}\n`);
    fs.mkdirSync(this.target, { recursive: true });
    fs.writeFileSync(path.join(this.target, MARKER), "이 폴더는 자동으로 채웁니다.\n");
    return this;
  }

  env(server, extra = {}) {
    const env = {
      PATH: process.env.PATH,
      HOME: this.home,
      TMPDIR: this.tmp,
      GAEGOL_WIKI_NO_NOTIFY: "1",
      GAEGOL_WIKI_NO_LAUNCHCTL: "1",
    };
    if (server) {
      env.GAEGOL_WIKI_API = server.url;
      env.GAEGOL_WIKI_TOKEN = TOKEN;
    }
    if (IS_ROOT) env.GAEGOL_WIKI_ALLOW_ROOT = "1";
    for (const [key, value] of Object.entries(extra)) {
      if (value === null || value === undefined) delete env[key];
      else env[key] = value;
    }
    return env;
  }

  /** wiki-receiver.sh 를 돌린다. 표준 입력은 터미널이 아니다. */
  run(args, { server = null, env = {}, input = null, script = SCRIPT } = {}) {
    return execute(BASH, [script, ...args], { env: this.env(server, env), cwd: this.root, input });
  }

  /** 안쪽 함수 하나를 직접 불러 본다 */
  call(name, args = [], options = {}) {
    return this.run(["__test", name, ...args], options);
  }

  state() {
    return readKeyValues(path.join(this.app, "state"));
  }

  config() {
    return readKeyValues(path.join(this.app, "config"));
  }

  logText() {
    return fs.existsSync(this.log) ? fs.readFileSync(this.log, "utf8") : "";
  }

  logLines() {
    return this.logText().split("\n").filter(Boolean);
  }

  note(relative) {
    return path.join(this.target, ...relative.split("/"));
  }

  /** 임시 폴더와 잠금이 남아 있지 않은지 */
  leftovers() {
    const found = fs.readdirSync(this.tmp).map((name) => `tmp/${name}`);
    if (fs.existsSync(path.join(this.app, "lock"))) found.push("lock");
    return found;
  }
}

/** 폴더 안의 모든 것(점 파일 포함)을 이름·내용·고친 시각·파일 번호까지 적어 둔다. 그대로인지 견줄 때 쓴다. */
export function snapshot(dir) {
  const out = {};
  const walk = (current, relative) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const key = relative ? `${relative}/${name}` : name;
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        out[key] = `link:${fs.readlinkSync(full)}`;
      } else if (stat.isDirectory()) {
        out[`${key}/`] = "dir";
        walk(full, key);
      } else {
        out[key] = `${sha256(fs.readFileSync(full))}:${stat.mtimeMs}:${stat.ino}`;
      }
    }
  };
  walk(dir, "");
  return out;
}

/** 폴더 안의 글(.md)과 내용. 점으로 시작하는 것은 뺀다. */
export function notesIn(dir) {
  const out = {};
  const walk = (current, relative) => {
    for (const name of fs.readdirSync(current).sort()) {
      if (name.startsWith(".")) continue;
      const full = path.join(current, name);
      const key = relative ? `${relative}/${name}` : name;
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) walk(full, key);
      else if (stat.isFile() && name.endsWith(".md")) out[key] = fs.readFileSync(full, "utf8");
    }
  };
  walk(dir, "");
  return out;
}

/** 폴더 안의 폴더들 (빈 폴더가 치워졌는지 볼 때) */
export function foldersIn(dir) {
  const out = [];
  const walk = (current, relative) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const key = relative ? `${relative}/${name}` : name;
      if (fs.lstatSync(full).isDirectory()) {
        out.push(key);
        walk(full, key);
      }
    }
  };
  walk(dir, "");
  return out;
}

/** 한 폴더의 이름들을 바이트 그대로 (16진수로) 돌려준다. 한글 이름이 글자 조합까지 같은지 볼 때 쓴다. */
export function rawNames(dir) {
  return fs
    .readdirSync(dir, { encoding: "buffer" })
    .map((name) => name.toString("hex"))
    .sort();
}

const hexOf = (text) => Buffer.from(text, "utf8").toString("hex");
export const hexNames = (names) => names.map(hexOf).sort();

/**
 * 전달 묶음(tar.gz)을 만든다. files 는 { "위키/목차.md": "내용" } 꼴이다.
 * change(draft) 로 일부러 망가뜨릴 수 있다:
 *   draft.manifest (글자 또는 Buffer), draft.blobs (이름 → 내용), draft.links (이름 → 가리키는 곳),
 *   draft.extras (맨 위 폴더에 더 넣을 파일), draft.top (맨 위 폴더 이름), draft.blobsDir (false 면 blobs 폴더를 만들지 않음),
 *   draft.blobsLink (blobs 폴더 대신 이곳을 가리키는 바로가기), draft.manifestLink (목록 파일 대신 바로가기)
 */
export function makeDelivery(files, { commit = randomCommit(), source = randomCommit(), change = null } = {}) {
  const entries = Object.entries(files)
    .map(([name, content]) => {
      const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
      return { path: name, data, sha: sha256(data) };
    })
    .sort((a, b) => Buffer.compare(Buffer.from(a.path, "utf8"), Buffer.from(b.path, "utf8")));
  const lines = ["gaegol-wiki-delivery 1", `commit ${source}`, `files ${entries.length}`];
  for (const entry of entries) lines.push(`${entry.sha}\t${entry.path}`);
  const draft = {
    manifest: `${lines.join("\n")}\n`,
    blobs: new Map(entries.map((entry) => [entry.sha, entry.data])),
    links: new Map(),
    extras: new Map(),
    top: `halfgreen801-gaegol-wiki-${commit}`,
    // git 은 빈 폴더를 담지 않는다. 글이 하나도 없으면 blobs 폴더도 없다.
    blobsDir: entries.length > 0,
    blobsLink: null,
    manifestLink: null,
  };
  change?.(draft, entries);
  return { commit, source, entries, manifest: draft.manifest, tarball: pack(draft) };
}

function pack(draft) {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "gaegol-pack-"));
  try {
    const top = path.join(stage, draft.top);
    fs.mkdirSync(top, { recursive: true });
    if (draft.manifestLink) fs.symlinkSync(draft.manifestLink, path.join(top, "manifest.txt"));
    else if (draft.manifest !== null) fs.writeFileSync(path.join(top, "manifest.txt"), draft.manifest);
    if (draft.blobsLink) {
      fs.symlinkSync(draft.blobsLink, path.join(top, "blobs"));
    } else {
      if (draft.blobsDir) fs.mkdirSync(path.join(top, "blobs"), { recursive: true });
      for (const [name, data] of draft.blobs) fs.writeFileSync(path.join(top, "blobs", name), data);
      for (const [name, to] of draft.links) fs.symlinkSync(to, path.join(top, "blobs", name));
    }
    for (const [name, data] of draft.extras) {
      fs.mkdirSync(path.dirname(path.join(top, name)), { recursive: true });
      fs.writeFileSync(path.join(top, name), data);
    }
    const out = path.join(stage, "delivery.tar.gz");
    // COPYFILE_DISABLE: 맥의 tar 가 "._이름" 꼴의 덤 파일을 넣지 않게 한다.
    execFileSync("tar", ["-czf", out, "-C", stage, draft.top], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    return fs.readFileSync(out);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

/** 조건이 참이 될 때까지 기다린다 */
export async function waitFor(check, { timeoutMs = 30000, everyMs = 100 } = {}) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return true;
    if (Date.now() > until) return false;
    await sleep(everyMs);
  }
}
