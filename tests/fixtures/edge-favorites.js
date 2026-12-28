// Edge 가 '즐겨찾기 내보내기'로 만드는 파일과 같은 모양의 글자를 만든다 (시험용).
//
// Edge 는 Chromium 의 내보내기 코드(chrome/browser/bookmarks/bookmark_html_writer.cc)를 쓴다. 그 코드가 적는 모양:
//  - 줄 끝은 \r\n, 한 단계에 빈칸 4개씩 들여 쓴다.
//  - 즐겨찾기 모음: <DT><H3 ADD_DATE=".." LAST_MODIFIED=".." PERSONAL_TOOLBAR_FOLDER="true">이름</H3> 와 그 아래 <DL><p> … </DL><p>
//  - '기타 즐겨찾기'는 폴더 이름을 적지 않는다. 그 안의 것들이 즐겨찾기 모음 폴더와 같은 단계(맨 위)에 이어서 적힌다.
//  - 링크: <DT><A HREF=".." ADD_DATE=".." ICON="data:image/png;base64,..">제목</A>  (아이콘이 없으면 ICON 도 없다)
//  - 폴더: <DT><H3 ADD_DATE=".." LAST_MODIFIED="..">이름</H3> 와 <DL><p> … </DL><p>. 빈 폴더도 빈 <DL><p> 와 함께 적힌다.
//  - 제목과 폴더 이름은 & < > " ' 를 바꿔 적고(&amp; &lt; &gt; &quot; &#39;), 주소는 " 만 &quot; 로 바꾼다.
//  - 웹 주소가 아닌 것(edge://, javascript:, file:///)도 거르지 않고 그대로 적는다.

const escContent = (text) =>
  String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const escAttr = (text) => String(text).replace(/"/g, "&quot;");

/** 아이콘 자리에 들어가는 글자 (실제 그림은 아니고, 길이만 비슷하다). size: base64 글자 수 */
export function fakeIcon(size = 600) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let body = "";
  for (let i = 0; body.length < size; i += 1) body += alphabet[(i * 7 + (i >> 3)) % 64];
  return "data:image/png;base64," + body;
}

/** 링크 하나. added: 저장한 때 (초). icon: 아이콘 글자 (없으면 적지 않는다) */
export const link = (title, url, { added = 1680000000, icon = "" } = {}) => ({ title, url, added, icon });

/** 폴더 하나. children: 그 안의 링크와 폴더 */
export const folder = (title, children = [], { added = 1680000000, modified = 1700000000 } = {}) => ({ title, children, added, modified });

function writeNodes(nodes, depth, newline, lines) {
  const pad = "    ".repeat(depth);
  for (const node of nodes) {
    if (!node.children) {
      const icon = node.icon ? `" ICON="${escAttr(node.icon)}` : "";
      lines.push(`${pad}<DT><A HREF="${escAttr(node.url)}" ADD_DATE="${node.added}${icon}">${escContent(node.title)}</A>`);
      continue;
    }
    lines.push(`${pad}<DT><H3 ADD_DATE="${node.added}" LAST_MODIFIED="${node.modified}">${escContent(node.title)}</H3>`);
    lines.push(`${pad}<DL><p>`);
    writeNodes(node.children, depth + 1, newline, lines);
    lines.push(`${pad}</DL><p>`);
  }
}

/**
 * Edge 가 내보낸 파일의 글자.
 * bar: 즐겨찾기 모음 안의 것들. others: '기타 즐겨찾기' 안의 것들 (파일에는 맨 위 단계에 이어서 적힌다).
 * barTitle: 즐겨찾기 모음의 이름 (한국어 Edge 에서는 "즐겨찾기 모음"). newline: 줄 끝 (윈도우는 \r\n)
 */
export function edgeFile(bar, others = [], { barTitle = "즐겨찾기 모음", newline = "\r\n" } = {}) {
  const lines = [
    "<!DOCTYPE NETSCAPE-Bookmark-file-1>",
    "<!-- This is an automatically generated file.",
    "     It will be read and overwritten.",
    "     DO NOT EDIT! -->",
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    "<TITLE>Bookmarks</TITLE>",
    "<H1>Bookmarks</H1>",
    "<DL><p>",
    `    <DT><H3 ADD_DATE="1650000000" LAST_MODIFIED="1700000000" PERSONAL_TOOLBAR_FOLDER="true">${escContent(barTitle)}</H3>`,
    "    <DL><p>",
  ];
  writeNodes(bar, 2, newline, lines);
  lines.push("    </DL><p>");
  writeNodes(others, 1, newline, lines);
  lines.push("</DL><p>");
  return lines.join(newline) + newline;
}

/**
 * 이름이 긴 폴더 다섯 단계 (단계마다 45자). '즐겨찾기 모음' 아래에서 넷째 단계까지는 경로가 191자로 한도(200자)에 들고,
 * 다섯째 단계에서 넘친다.
 */
export const LONG_NAMES = ["가", "나", "다", "라", "마"].map((ch, n) => `${n + 1}단계 ` + ch.repeat(41));

/**
 * 손으로 만든 견본. 실제 즐겨찾기에서 볼 만한 것들을 모았다:
 * 여러 단계의 폴더, 한글 이름, 빈 폴더, 이름에 빗금(/)이 든 폴더, 경로가 아주 긴 폴더, 두 폴더에 든 같은 링크,
 * 웹 주소가 아닌 것(edge://, javascript:, file:///, ftp://), 바꿔 적힌 글자(& ' " <), 큰 아이콘.
 */
export function edgeSample(options = {}) {
  const bar = [
    link("네이버", "https://www.naver.com/", { added: 1680000001, icon: fakeIcon(900) }),
    link("설정", "edge://settings/profiles", { added: 1680000002 }),
    link("번역 단추", "javascript:(function(){location.href='https://translate.example/?u='+encodeURIComponent(location.href)})()", { added: 1680000003 }),
    folder("개발", [
      link("MDN Web Docs", "https://developer.mozilla.org/ko/", { added: 1680000010, icon: fakeIcon(60000) }),
      link("React – 'Hooks' & \"State\" <가이드>", "https://react.dev/learn?a=1&b=2", { added: 1680000011, icon: fakeIcon() }),
      folder("웹", [
        link("CSS 그리드", "https://web.dev/articles/css-grid", { added: 1680000020, icon: fakeIcon() }),
        folder("깊은 곳", [
          folder("더 깊은 곳", [link("아주 깊이 든 글", "https://example.com/deep", { added: 1680000030 })]),
        ]),
      ]),
      folder("빈 폴더", []),
    ]),
    folder("읽을거리/나중에", [
      link("네이버 (겹침)", "https://naver.com", { added: 1680000040 }),
      link("개구리 - 위키백과", "https://ko.wikipedia.org/wiki/%EA%B0%9C%EA%B5%AC%EB%A6%AC", { added: 1680000041 }),
    ]),
    folder("Q&A <모음> 'x' \"y\"", [link("스택 오버플로", "https://stackoverflow.com/questions?tab=Votes", { added: 1680000050 })]),
    folder(LONG_NAMES[0], [
      folder(LONG_NAMES[1], [
        folder(LONG_NAMES[2], [
          folder(LONG_NAMES[3], [
            link("경로가 한도에 드는 글", "https://example.com/long-4", { added: 1680000060 }),
            folder(LONG_NAMES[4], [link("경로가 넘치는 글", "https://example.com/long-5", { added: 1680000061 })]),
          ]),
        ]),
      ]),
    ]),
  ];
  const others = [
    link("기타에 그냥 둔 글", "https://example.org/loose", { added: 1680000070, icon: fakeIcon() }),
    link("내 컴퓨터의 문서", "file:///C:/Users/me/Documents/memo.html", { added: 1680000071 }),
    link("옛 자료실", "ftp://ftp.example.com/pub/", { added: 1680000072 }),
    folder("쇼핑", [
      link("CSS 그리드 (겹침)", "https://web.dev/articles/css-grid/", { added: 1680000080 }),
      link("장바구니", "https://shop.example.com/cart?id=1", { added: 1680000081 }),
    ]),
    folder("기타의 빈 폴더", []),
  ];
  return edgeFile(bar, others, options);
}

/** 링크가 아주 많은 파일. 폴더 folders 개에 링크 total 개를 고루 나눠 담고, 링크마다 아이콘을 붙인다. */
export function edgeLarge({ total = 5000, folders = 50, iconSize = 700 } = {}) {
  const icon = fakeIcon(iconSize);
  const bar = [];
  const others = [];
  for (let f = 0; f < folders; f += 1) {
    const children = [];
    for (let n = f; n < total; n += folders) {
      children.push(link(`글 ${String(n + 1).padStart(5, "0")} & 제목`, `https://site${f}.example.com/page/${n + 1}?ref=edge&n=${n + 1}`, { added: 1600000000 + n, icon }));
    }
    const node = folder(`묶음 ${String(f + 1).padStart(2, "0")}`, f % 5 === 0 ? [folder("하위", children)] : children);
    (f % 2 ? others : bar).push(node);
  }
  return edgeFile(bar, others);
}
