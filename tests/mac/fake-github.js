// 시험용 가짜 GitHub.
// 받기 프로그램이 부르는 주소만 흉내 낸다: 판 번호 묻기, 묶음 받기(다른 주소로 넘겨 줌), 저장소 보기.
// 고장 난 모습(열쇠 거절, 가지 없음, 서버 오류, 느린 응답, 잘린 묶음)으로 바꿀 수 있다.

import { randomBytes } from "node:crypto";
import http from "node:http";

export class FakeGitHub {
  constructor({ token, repo = "halfgreen801/gaegol-wiki", branch = "delivery" } = {}) {
    this.token = token;
    this.repo = repo;
    this.branch = branch;
    /** 전달 가지의 지금 판 번호. 없으면 가지가 아직 없는 것이다. */
    this.commit = null;
    /** 그 판의 묶음 (tar.gz) */
    this.tarball = null;
    /** 받은 요청 기록: { kind, method, path, headers } */
    this.requests = [];
    /** 숫자를 넣으면 그 요청에 그 번호로 답한다 */
    this.commitStatus = null;
    this.tarballStatus = null;
    this.repoStatus = null;
    /** 403 에 "너무 자주 물었다"는 표시를 붙인다 */
    this.rateLimited = false;
    /** 판 번호 요청에 이만큼 늦게 답한다 */
    this.delayMs = 0;
    /** "short": 묶음을 반만 보내고 다 보낸 척한다. "drop": 반만 보내고 연결을 끊는다. */
    this.cut = null;
    /** 판 번호 뒤에 줄바꿈을 붙여 답한다 */
    this.trailingNewline = false;
    /** 판 번호 대신 이 글자를 200 으로 답한다 (엉뚱한 답을 흉내 낼 때) */
    this.commitBody = null;
    /** 넘겨받은 주소에서 묶음을 줄 때의 응답 번호 */
    this.downloadStatus = null;
    this.server = http.createServer((req, res) => this.handle(req, res));
    this.url = "";
  }

  async start() {
    await new Promise((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${this.server.address().port}`;
    return this;
  }

  async stop() {
    this.server.closeAllConnections?.();
    await new Promise((resolve) => this.server.close(resolve));
  }

  /** 새 판을 전달 가지에 올려놓는다 */
  publish(delivery) {
    this.commit = delivery.commit;
    this.tarball = delivery.tarball;
  }

  count(kind) {
    return this.requests.filter((request) => request.kind === kind).length;
  }

  forget() {
    this.requests = [];
  }

  handle(req, res) {
    const path = new URL(req.url, "http://fake").pathname;
    const entry = { kind: "other", method: req.method, path, headers: req.headers };
    this.requests.push(entry);
    const send = (status, body = "{}", headers = {}) => {
      res.writeHead(status, headers);
      res.end(body);
    };
    const allowed = req.headers.authorization === `Bearer ${this.token}`;
    const base = `/repos/${this.repo}`;

    if (path === `${base}/commits/${this.branch}`) {
      entry.kind = "commit";
      const answer = () => {
        if (!allowed) return send(401, '{"message":"Bad credentials"}');
        if (this.commitStatus) {
          return send(this.commitStatus, "{}", this.rateLimited ? { "x-ratelimit-remaining": "0" } : {});
        }
        if (this.commitBody !== null) return send(200, this.commitBody, { "content-type": "text/html" });
        if (!this.commit) return send(422, '{"message":"No commit found for SHA: delivery"}');
        return send(200, this.commit + (this.trailingNewline ? "\n" : ""), {
          "content-type": "application/vnd.github.sha; charset=utf-8",
        });
      };
      if (this.delayMs) setTimeout(answer, this.delayMs);
      else answer();
      return;
    }

    if (path.startsWith(`${base}/tarball/`)) {
      entry.kind = "tarball";
      if (!allowed) return send(401, '{"message":"Bad credentials"}');
      if (this.tarballStatus) return send(this.tarballStatus);
      const sha = path.slice(`${base}/tarball/`.length);
      if (sha !== this.commit) return send(404, '{"message":"Not Found"}');
      // 실제 GitHub 처럼 다른 주소로 넘겨 준다. (같은 서버의 다른 경로)
      return send(302, "", { location: `${this.url}/download/${randomBytes(6).toString("hex")}/${sha}.tar.gz` });
    }

    if (path.startsWith("/download/")) {
      entry.kind = "download";
      const body = this.tarball;
      if (this.downloadStatus) return send(this.downloadStatus, "");
      if (!body) return send(404, "");
      if (this.cut === "short") {
        const half = body.subarray(0, Math.floor(body.length / 2));
        return send(200, half, { "content-type": "application/x-gzip", "content-length": half.length });
      }
      if (this.cut === "drop") {
        res.writeHead(200, { "content-type": "application/x-gzip", "content-length": body.length });
        res.write(body.subarray(0, Math.floor(body.length / 2)), () => res.destroy());
        return;
      }
      return send(200, body, { "content-type": "application/x-gzip", "content-length": body.length });
    }

    if (path === base) {
      entry.kind = "repo";
      if (!allowed) return send(401, '{"message":"Bad credentials"}');
      if (this.repoStatus) return send(this.repoStatus);
      return send(200, JSON.stringify({ full_name: this.repo, private: true }));
    }

    return send(404, '{"message":"Not Found"}');
  }
}
