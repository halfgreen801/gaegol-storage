#!/bin/bash
#
# 개골 위키 받기 (맥용)
#
# 하는 일
#   10분마다 GitHub 의 글 저장소에서 "검사를 통과한 글 묶음"(delivery 가지)을 받아,
#   옵시디언 볼트 안의 '지식창고' 폴더 하나를 그 묶음과 똑같게 맞춘다.
#
# 지키는 것
#   - 받기만 한다. 올리지 않고, 받은 것을 실행하지도 않는다. 받은 것은 모두 자료다.
#   - 묶음을 끝까지 확인한 뒤에만 볼트를 건드린다. 조금이라도 이상하면 아무것도 하지 않는다.
#   - '지식창고' 폴더 밖은 쓰지도 지우지도 않는다. 그 안에서도 .md 글만 다룬다.
#   - 내용이 같은 글은 건드리지 않는다. (Remotely Save 가 고친 시각과 크기를 보고 올리기 때문)
#   - 열쇠(토큰)는 키체인에만 두고, 화면·기록·명령줄 어디에도 내보내지 않는다.
#
# 쓰는 법
#   wiki-receiver.sh install     설치 (처음 한 번. 고칠 때 다시 해도 된다)
#   wiki-receiver.sh run         지금 한 번 받기 (뒤에서 10분마다 저절로 하는 일)
#   wiki-receiver.sh status      상태 보기
#   wiki-receiver.sh uninstall   지우기
#
# 만들 때 지킨 것
#   - 맥에 처음부터 있는 것만 쓴다: bash 3.2 와 curl, tar, find, cmp 같은 기본 도구.
#   - 모든 코드는 함수 안에 있고, 맨 마지막 줄에서 main 을 부른다.
#     내려받다가 끊긴 파일은 마지막 줄이 없으므로 아무 일도 하지 않는다.
#   - set -e 에 기대지 않고, 실패할 수 있는 곳마다 직접 확인한다.

# ───────────── 정해진 이름과 기본값 ─────────────

set_constants() {
  VERSION='1'
  APP_ID='gaegol-wiki-receiver'
  LABEL='io.github.halfgreen801.gaegol-wiki-receiver'
  KEYCHAIN_SERVICE='gaegol-wiki-receiver'
  KEYCHAIN_ACCOUNT='github-token'
  FOLDER_NAME='지식창고'
  MARKER_NAME='.gaegol-wiki-receiver'
  TMP_PREFIX='.gaegol-tmp-'
  DEFAULT_API='https://api.github.com'
  DEFAULT_REPO='halfgreen801/gaegol-wiki'
  DEFAULT_BRANCH='delivery'
  DEFAULT_SOURCE='https://halfgreen801.github.io/gaegol-storage/mac/wiki-receiver.sh'
  # shellcheck disable=SC2016  # 화면에 그대로 보여 줄 명령이라 일부러 풀지 않는다
  INSTALL_COMMAND='bash -c "$(curl -fsSL https://halfgreen801.github.io/gaegol-storage/mac/wiki-receiver.sh)"'
  # shellcheck disable=SC2016  # 온전한 파일인지 확인할 때 견주는 마지막 줄
  LAST_LINE='main "$@"'
  TAB=$'\t'
  # 뒤에서 도는 작업은 맥의 기본 bash(/bin/bash)로 돈다. 설치할 때의 문법 확인과 첫 받기도 같은 것으로 한다.
  # (터미널에 다른 bash 를 깔아 쓰는 맥에서도, 설치 때 본 결과와 뒤에서 도는 결과가 같도록)
  SYSTEM_BASH=/bin/bash
  [ -x "$SYSTEM_BASH" ] || SYSTEM_BASH=${BASH:-bash}
  ALLOW_BIG_OPTION='--allow-big-delete'
  PRIVACY_HINT='맥의 개인정보 보호 기능이 폴더를 막고 있습니다. 시스템 설정 → 개인정보 보호 및 보안 → 파일 및 폴더 (또는 전체 디스크 접근 권한) 에서 bash 를 허용해 주세요.'

  # 끝내는 번호
  EXIT_CONFIG=10  # 설정이 없다 (설치 전)
  EXIT_NETWORK=20 # 인터넷·서버 문제 (다음에 다시 하면 된다)
  EXIT_AUTH=30    # 열쇠 문제
  EXIT_INVALID=40 # 받은 묶음이 올바르지 않다
  EXIT_LOCAL=50   # 이 Mac 쪽 문제 (폴더가 없다, 쓸 수 없다)

  # 실행하면서 채우는 값. set -u 에 걸리지 않게 미리 비워 둔다.
  WORK_DIR=''
  LOCK_HELD=0
  TOKEN=''
  VAULT_DIR=''
  TARGET_DIR=''
  OPEN_OBSIDIAN=0
  HTTP_CODE=''
  HTTP_KIND=''
  CURL_STATUS=0
  CURL_PROTO='=https'
  HEAD_COMMIT=''
  SOURCE_COMMIT=''
  DELIVERY_ROOT=''
  REJECT_REASON=''
  PATH_PROBLEM=''
  APPLY_PROBLEM=''
  ENTRY_COUNT=0
  HAVE_COUNT=0
  DELETE_COUNT=0
  RENAME_COUNT=0
  WRITTEN=0
  DELETED=0
  WRITE_SEQ=0
  ANSWER=''
  TRIMMED=''
  PROBE=''
  CHOSEN_VAULT=''
}

# 파일을 두는 자리. 괄호 안은 시험할 때 자리를 바꾸는 환경 변수다.
set_paths() {
  if [ -z "${HOME:-}" ]; then
    warn '홈 폴더를 알 수 없어 실행할 수 없습니다.'
    exit 1
  fi
  HOME_DIR=${GAEGOL_WIKI_HOME:-$HOME/Library/Application Support/$APP_ID} # (GAEGOL_WIKI_HOME)
  LOG_FILE=${GAEGOL_WIKI_LOG:-$HOME/Library/Logs/$APP_ID.log}             # (GAEGOL_WIKI_LOG)
  AGENT_DIR=${GAEGOL_WIKI_AGENT_DIR:-$HOME/Library/LaunchAgents}          # (GAEGOL_WIKI_AGENT_DIR)
  # 어디서 실행하든 같은 곳을 가리키도록 / 로 시작하는 경로만 받는다.
  case "$HOME_DIR" in /*) ;; *) warn '프로그램 폴더 경로가 올바르지 않습니다.'; exit 1 ;; esac
  case "$LOG_FILE" in /*) ;; *) warn '기록 파일 경로가 올바르지 않습니다.'; exit 1 ;; esac
  case "$AGENT_DIR" in /*) ;; *) warn '등록 폴더 경로가 올바르지 않습니다.'; exit 1 ;; esac
  SCRIPT_FILE=$HOME_DIR/wiki-receiver.sh
  CONFIG_FILE=$HOME_DIR/config
  STATE_FILE=$HOME_DIR/state
  LOCK_DIR=$HOME_DIR/lock
  PLIST_FILE=$AGENT_DIR/$LABEL.plist
}

# 어디서 받을지 정한다. 순서: 환경 변수(시험용) → 설치 때 config 에 적어 둔 값 → 기본값.
# (GAEGOL_WIKI_API, GAEGOL_WIKI_REPO, GAEGOL_WIKI_BRANCH)
load_remote() {
  API=${GAEGOL_WIKI_API:-}
  [ -n "$API" ] || API=$(kv_get "$CONFIG_FILE" API) || API=''
  [ -n "$API" ] || API=$DEFAULT_API
  API=${API%/}
  REPO=${GAEGOL_WIKI_REPO:-}
  [ -n "$REPO" ] || REPO=$(kv_get "$CONFIG_FILE" REPO) || REPO=''
  [ -n "$REPO" ] || REPO=$DEFAULT_REPO
  BRANCH=${GAEGOL_WIKI_BRANCH:-}
  [ -n "$BRANCH" ] || BRANCH=$(kv_get "$CONFIG_FILE" BRANCH) || BRANCH=''
  [ -n "$BRANCH" ] || BRANCH=$DEFAULT_BRANCH
}

# 위 값들은 주소 줄에 그대로 들어가므로, 엉뚱한 글자가 없는지 본다.
# 열쇠가 암호화 없이 나가지 않도록 https 만 받는다. (http 는 시험용 가짜 서버인 이 컴퓨터 자신만)
check_remote() {
  case "$API" in
    https://?*) CURL_PROTO='=https' ;;
    http://127.0.0.1 | http://127.0.0.1[:/]* | http://localhost | http://localhost[:/]*) CURL_PROTO='=http,https' ;;
    *) return 1 ;;
  esac
  case "${API#*://}" in *[!A-Za-z0-9._:/-]*) return 1 ;; esac
  case "$REPO" in
    */*/* | /* | */ | *[!A-Za-z0-9._/-]*) return 1 ;;
    ?*/?*) ;;
    *) return 1 ;;
  esac
  case "$BRANCH" in '' | -* | *..* | *[!A-Za-z0-9._/-]*) return 1 ;; esac
  return 0
}

# ───────────── 화면에 말하기, 기록 남기기, 알리기 ─────────────

say() { printf '%s\n' "$*"; }
warn() { printf '%s\n' "$*" >&2; }

# 기록 파일에 한 줄 남긴다. 예: "2026-12-28 07:31 변함 없음"
log_line() {
  local dir=${LOG_FILE%/*}
  if [ ! -d "$dir" ]; then
    mkdir -p -- "$dir" 2> /dev/null || return 0
  fi
  printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M')" "$*" >> "$LOG_FILE" 2> /dev/null
  return 0
}

# 기록에 남기고, 사람이 보고 있으면(터미널이면) 화면에도 보여 준다.
report() {
  log_line "$*"
  if [ -t 1 ]; then say "$*"; fi
  return 0
}

# 기록 파일이 커지지 않게 한다: 512KB 를 넘으면 마지막 200줄만 남긴다.
trim_log() {
  local size
  [ -f "$LOG_FILE" ] || return 0
  size=$(wc -c < "$LOG_FILE" 2> /dev/null) || return 0
  size=${size//[!0-9]/}
  [ -n "$size" ] || return 0
  [ "$size" -gt 524288 ] || return 0
  if tail -n 200 "$LOG_FILE" > "$LOG_FILE.tmp" 2> /dev/null; then
    mv -f -- "$LOG_FILE.tmp" "$LOG_FILE" 2> /dev/null
  fi
  return 0
}

# 화면 오른쪽 위에 알림을 띄운다. 실패해도 받기에는 영향이 없다.
notify() { # $1 = 알릴 말
  [ "${GAEGOL_WIKI_NO_NOTIFY:-}" = 1 ] && return 0
  command -v osascript > /dev/null 2>&1 || return 0
  # 알릴 말은 스크립트 글 속에 넣지 않고 인자로 넘긴다. (따옴표 같은 글자가 명령으로 읽히지 않게)
  # launchd 는 언어 설정 없이 시작하므로, UTF-8 이라고 알려 줘야 한글이 깨지지 않는다.
  env LC_ALL=en_US.UTF-8 osascript \
    -e 'on run argv' \
    -e 'display notification (item 1 of argv) with title (item 2 of argv)' \
    -e 'end run' \
    "$1" '개골 위키 받기' > /dev/null 2>&1 || true
  return 0
}

# 같은 종류의 알림은 하루(24시간)에 한 번만 띄운다.
notify_daily() { # $1 = 종류(AUTH·NET·INVALID·LOCAL), $2 = 알릴 말
  local now last
  now=$(date +%s)
  last=$(kv_get "$STATE_FILE" "NOTIFIED_$1") || last=''
  case "$last" in '' | *[!0-9]*) last=0 ;; esac
  [ $((now - last)) -ge 86400 ] || return 0
  notify "$2"
  kv_put "$STATE_FILE" "NOTIFIED_$1" "$now" 2> /dev/null
  return 0
}

# 마지막으로 성공한 뒤 24시간이 넘었는지. (한 번도 성공한 적이 없으면 처음 실패한 때부터 센다)
long_without_success() {
  local now since
  now=$(date +%s)
  since=$(kv_get "$STATE_FILE" LAST_OK) || since=''
  case "$since" in '' | *[!0-9]*) since=$(kv_get "$STATE_FILE" FAIL_SINCE) || since='' ;; esac
  case "$since" in
    '' | *[!0-9]*)
      kv_put "$STATE_FILE" FAIL_SINCE "$now" 2> /dev/null
      return 1
      ;;
  esac
  [ $((now - since)) -gt 86400 ]
}

# ───────────── KEY=값 파일 (config, state) ─────────────

# 값을 읽는다. 첫 "=" 에서만 나누고 값은 글자 그대로 쓴다.
# (source 하지 않는다: 볼트 경로에 빈칸·따옴표·$ 가 있어도 명령으로 읽히지 않는다)
kv_get() { # $1 = 파일, $2 = 이름
  local line value='' found=1
  [ -f "$1" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      "$2="*)
        value=${line#*=}
        found=0
        ;;
    esac
  done < "$1"
  [ "$found" -eq 0 ] || return 1
  printf '%s\n' "$value"
}

# 값을 적는다. 임시 파일에 다 쓴 뒤 이름을 바꾸므로, 중간에 끊겨도 반쪽짜리 파일이 남지 않는다.
kv_put() { # $1 = 파일, 그 뒤로 이름 값 이름 값 …
  local file=$1 tmp line key keep i
  shift
  tmp=$file.tmp.$$
  (
    umask 077
    {
      if [ -f "$file" ]; then
        while IFS= read -r line || [ -n "$line" ]; do
          key=${line%%=*}
          keep=1
          i=1
          while [ "$i" -le "$#" ]; do
            if [ "${!i}" = "$key" ]; then keep=0; fi
            i=$((i + 2))
          done
          if [ "$keep" -eq 1 ]; then printf '%s\n' "$line"; fi
        done < "$file"
      fi
      while [ "$#" -ge 2 ]; do
        printf '%s=%s\n' "$1" "$2"
        shift 2
      done
    } > "$tmp"
  ) && mv -f -- "$tmp" "$file"
}

load_config() {
  VAULT_DIR=$(kv_get "$CONFIG_FILE" VAULT) || VAULT_DIR=''
  OPEN_OBSIDIAN=$(kv_get "$CONFIG_FILE" OPEN_OBSIDIAN) || OPEN_OBSIDIAN=0
  case "$VAULT_DIR" in /?*) ;; *) return 1 ;; esac
  TARGET_DIR=$VAULT_DIR/$FOLDER_NAME
}

# 받는 곳(API·REPO·BRANCH)은 기본값과 다를 때만 적는다. 뒤에서 도는 작업도 같은 곳에서 받게 하려는 것이다.
write_config() { # $1 = 볼트 폴더, $2 = 새 글을 받으면 옵시디언을 열지(1 또는 0)
  local tmp=$CONFIG_FILE.tmp.$$
  (
    umask 077
    {
      printf 'VAULT=%s\n' "$1"
      printf 'OPEN_OBSIDIAN=%s\n' "$2"
      if [ "$API" != "$DEFAULT_API" ]; then printf 'API=%s\n' "$API"; fi
      if [ "$REPO" != "$DEFAULT_REPO" ]; then printf 'REPO=%s\n' "$REPO"; fi
      if [ "$BRANCH" != "$DEFAULT_BRANCH" ]; then printf 'BRANCH=%s\n' "$BRANCH"; fi
    } > "$tmp"
  ) && mv -f -- "$tmp" "$CONFIG_FILE"
}

# ───────────── 잠금과 임시 폴더 ─────────────

# 잠금 폴더를 만든 쪽만 일한다. (mkdir 은 둘이 동시에 해도 하나만 성공한다)
# 돌려주는 값: 0 = 잡았다, 1 = 다른 받기가 진행 중이다, 2 = 잠금을 만들 수 없다
take_lock() {
  local waited=0 broke=0 limit=${GAEGOL_WIKI_LOCK_WAIT:-0}
  case "$limit" in '' | *[!0-9]*) limit=0 ;; esac
  while :; do
    if mkdir "$LOCK_DIR" 2> /dev/null; then
      LOCK_HELD=1
      printf '%s\n' "$$" > "$LOCK_DIR/pid" 2> /dev/null
      return 0
    fi
    [ -d "$LOCK_DIR" ] || return 2
    if [ "$broke" -eq 0 ] && lock_is_stale; then
      # 죽은 잠금은 치우고 한 번만 다시 해 본다.
      broke=1
      rm -f -- "$LOCK_DIR/pid" 2> /dev/null
      rmdir -- "$LOCK_DIR" 2> /dev/null
      continue
    fi
    [ "$waited" -lt "$limit" ] || return 1
    sleep 1
    waited=$((waited + 1))
  done
}

# 한 시간이 넘은 잠금, 또는 잠근 프로그램이 이미 끝난 잠금은 죽은 것으로 본다.
lock_is_stale() {
  local pid
  if [ -n "$(find "$LOCK_DIR" -maxdepth 0 -mmin +60 2> /dev/null)" ]; then return 0; fi
  pid=$(head -n 1 "$LOCK_DIR/pid" 2> /dev/null) || pid=''
  case "$pid" in '' | *[!0-9]*) return 1 ;; esac
  if kill -0 "$pid" 2> /dev/null; then return 1; fi
  return 0
}

drop_lock() {
  [ "$LOCK_HELD" -eq 1 ] || return 0
  rm -f -- "$LOCK_DIR/pid" 2> /dev/null
  rmdir -- "$LOCK_DIR" 2> /dev/null
  LOCK_HELD=0
}

# 받은 묶음을 풀어 볼 임시 폴더. 시스템 임시 자리에 만든다. (혹시 남아도 맥이 알아서 치운다)
make_work_dir() {
  local base=${TMPDIR:-/tmp}
  base=${base%/}
  WORK_DIR=$(mktemp -d "$base/$APP_ID.XXXXXX" 2> /dev/null) || WORK_DIR=''
  [ -n "$WORK_DIR" ] && [ -d "$WORK_DIR" ]
}

# 끝날 때 늘 하는 뒷정리. 이번 실행에서 mktemp 로 만든 폴더만, 이름을 다시 확인하고 지운다.
cleanup() {
  if [ -n "${WORK_DIR:-}" ] && [ -d "$WORK_DIR" ] && [ ! -L "$WORK_DIR" ]; then
    case "$WORK_DIR" in
      */"$APP_ID".??????) rm -rf -- "$WORK_DIR" ;;
    esac
  fi
  WORK_DIR=''
  drop_lock
}

# ───────────── 열쇠 (키체인) ─────────────

# 열쇠가 영문·숫자·밑줄로만 되어 있는지. (curl 설정 한 줄에 넣어도 다른 설정으로 읽히지 않는다)
token_usable() {
  case "$1" in '' | *[!A-Za-z0-9_]*) return 1 ;; esac
  [ "${#1}" -le 255 ]
}

# 새로 받는 열쇠는 fine-grained 방식(github_pat_ 로 시작)만 받는다.
token_format_ok() {
  case "$1" in github_pat_*) ;; *) return 1 ;; esac
  case "${1#github_pat_}" in '' | *[!A-Za-z0-9_]*) return 1 ;; esac
  [ "${#1}" -ge 30 ] && [ "${#1}" -le 255 ]
}

# (GAEGOL_WIKI_KEYCHAIN: 시험할 때 로그인 키체인 대신 쓸 키체인 파일)
keychain_read() {
  command -v security > /dev/null 2>&1 || return 1
  if [ -n "${GAEGOL_WIKI_KEYCHAIN:-}" ]; then
    security find-generic-password -s "$KEYCHAIN_SERVICE" -a "$KEYCHAIN_ACCOUNT" -w "$GAEGOL_WIKI_KEYCHAIN" 2> /dev/null
  else
    security find-generic-password -s "$KEYCHAIN_SERVICE" -a "$KEYCHAIN_ACCOUNT" -w 2> /dev/null
  fi
}

# 열쇠가 들어 있는지만 본다. (값은 읽지 않는다)
keychain_has() {
  command -v security > /dev/null 2>&1 || return 1
  if [ -n "${GAEGOL_WIKI_KEYCHAIN:-}" ]; then
    security find-generic-password -s "$KEYCHAIN_SERVICE" -a "$KEYCHAIN_ACCOUNT" "$GAEGOL_WIKI_KEYCHAIN" > /dev/null 2>&1
  else
    security find-generic-password -s "$KEYCHAIN_SERVICE" -a "$KEYCHAIN_ACCOUNT" > /dev/null 2>&1
  fi
}

keychain_store() { # $1 = 열쇠
  local token=$1 extra=''
  command -v security > /dev/null 2>&1 || return 1
  token_usable "$token" || return 1
  if [ -n "${GAEGOL_WIKI_KEYCHAIN:-}" ]; then
    case "$GAEGOL_WIKI_KEYCHAIN" in
      *[!A-Za-z0-9_./+-]*) extra='?' ;; # 아래 한 줄 명령에 안전하게 적을 수 없는 경로
      *) extra=" $GAEGOL_WIKI_KEYCHAIN" ;;
    esac
  fi
  if [ "$extra" != '?' ]; then
    # 명령을 표준 입력으로 넘긴다. 열쇠가 명령줄(ps 로 보이는 곳)에 나타나지 않는다.
    printf 'add-generic-password -U -s %s -a %s -w %s%s\n' \
      "$KEYCHAIN_SERVICE" "$KEYCHAIN_ACCOUNT" "$token" "$extra" | security -i > /dev/null 2>&1
    if [ "$(keychain_read)" = "$token" ]; then return 0; fi
  fi
  # 위 방법이 안 될 때만 인자로 넘긴다. (아주 잠깐 명령줄에 보인다)
  if [ -n "${GAEGOL_WIKI_KEYCHAIN:-}" ]; then
    security add-generic-password -U -s "$KEYCHAIN_SERVICE" -a "$KEYCHAIN_ACCOUNT" -w "$token" "$GAEGOL_WIKI_KEYCHAIN" > /dev/null 2>&1
  else
    security add-generic-password -U -s "$KEYCHAIN_SERVICE" -a "$KEYCHAIN_ACCOUNT" -w "$token" > /dev/null 2>&1
  fi
  [ "$(keychain_read)" = "$token" ]
}

keychain_delete() {
  command -v security > /dev/null 2>&1 || return 0
  if [ -n "${GAEGOL_WIKI_KEYCHAIN:-}" ]; then
    security delete-generic-password -s "$KEYCHAIN_SERVICE" -a "$KEYCHAIN_ACCOUNT" "$GAEGOL_WIKI_KEYCHAIN" > /dev/null 2>&1
  else
    security delete-generic-password -s "$KEYCHAIN_SERVICE" -a "$KEYCHAIN_ACCOUNT" > /dev/null 2>&1
  fi
  return 0
}

# 받기에 쓸 열쇠를 꺼낸다. (GAEGOL_WIKI_TOKEN: 시험할 때 키체인 대신 쓰는 열쇠)
load_token() {
  TOKEN=${GAEGOL_WIKI_TOKEN:-}
  [ -n "$TOKEN" ] || TOKEN=$(keychain_read) || TOKEN=''
  token_usable "$TOKEN"
}

# ───────────── GitHub 에 묻기 ─────────────

# 주소 하나를 받아 파일에 담고, 결과를 HTTP_CODE(응답 번호)와 HTTP_KIND(종류)에 적는다.
# 열쇠는 명령줄에 쓰지 않고 curl 설정으로 표준 입력에 넘긴다. (명령줄은 ps 로 누구나 볼 수 있다)
# -L 로 다른 서버로 넘어갈 때 curl 은 열쇠를 따라 보내지 않는다. 그대로 둔다.
ask_github() { # $1 = 담을 파일, $2 = Accept 값(없으면 빈 글자), $3 = 주소
  HTTP_CODE=$(
    {
      printf 'header = "Authorization: Bearer %s"\n' "$TOKEN"
      if [ -n "$2" ]; then printf 'header = "Accept: %s"\n' "$2"; fi
    } | curl -q -K - -sS -L --max-redirs 5 --connect-timeout 20 --max-time 300 \
      --proto "$CURL_PROTO" --proto-redir "$CURL_PROTO" \
      -H 'X-GitHub-Api-Version: 2022-11-28' -H 'User-Agent: gaegol-wiki-receiver' \
      -D "$WORK_DIR/headers" -o "$1" -w '%{http_code}' "$3" 2> /dev/null
  )
  CURL_STATUS=$?
  if [ "$CURL_STATUS" -ne 0 ]; then
    HTTP_KIND=offline
    return 0
  fi
  case "$HTTP_CODE" in
    200) HTTP_KIND=ok ;;
    401) HTTP_KIND=unauthorized ;;
    403 | 429)
      # 너무 자주 물어서 잠시 막힌 것이면 열쇠 문제가 아니다.
      if [ "$HTTP_CODE" = 429 ] ||
        grep -qi '^x-ratelimit-remaining: *0' "$WORK_DIR/headers" 2> /dev/null ||
        grep -qi '^retry-after:' "$WORK_DIR/headers" 2> /dev/null; then
        HTTP_KIND=busy
      else
        HTTP_KIND=forbidden
      fi
      ;;
    404 | 409 | 422) HTTP_KIND=missing ;;
    5??) HTTP_KIND=busy ;;
    *) HTTP_KIND=odd ;;
  esac
  return 0
}

# 글자가 소문자 16진수이고 길이가 맞는지
is_hex() { # $1 = 글자, $2 = 길이
  [ "${#1}" -eq "$2" ] || return 1
  case "$1" in *[!0-9a-f]*) return 1 ;; esac
  return 0
}

# 전달 가지의 지금 판 번호(40자)를 묻는다.
read_head_commit() {
  HEAD_COMMIT=''
  ask_github "$WORK_DIR/head" 'application/vnd.github.sha' "$API/repos/$REPO/commits/$BRANCH"
  [ "$HTTP_KIND" = ok ] || return 1
  HEAD_COMMIT=$(head -c 100 "$WORK_DIR/head" 2> /dev/null | tr -d ' \t\r\n')
  if ! is_hex "$HEAD_COMMIT" 40; then
    HEAD_COMMIT=''
    HTTP_KIND=odd
    return 1
  fi
  return 0
}

# 그 판의 묶음(tar.gz)을 받아 임시 폴더에 푼다. 볼트는 아직 건드리지 않는다.
download_delivery() { # $1 = 판 번호
  ask_github "$WORK_DIR/delivery.tar.gz" '' "$API/repos/$REPO/tarball/$1"
  [ "$HTTP_KIND" = ok ] || return 1
  mkdir "$WORK_DIR/tree" 2> /dev/null || return 1
  if ! tar -xzf "$WORK_DIR/delivery.tar.gz" -C "$WORK_DIR/tree" > /dev/null 2>&1; then
    HTTP_KIND=broken
    return 1
  fi
  return 0
}

# ───────────── 받은 묶음 확인 ─────────────

# 경로가 올바른 UTF-8 인지 본다. 올바른 글자 묶음을 X 로 바꿔 나가고, 끝까지 남는 바이트가 있으면 깨진 것이다.
# (깨진 이름은 맥에서 파일을 만들 수 없어, 미리 걸러야 받다가 중간에 멈추지 않는다)
utf8_ok() {
  local t=$1
  case "$t" in *[!$'\x01'-$'\x7f']*) ;; *) return 0 ;; esac
  t=${t//[$'\xc2'-$'\xdf'][$'\x80'-$'\xbf']/X}
  t=${t//$'\xe0'[$'\xa0'-$'\xbf'][$'\x80'-$'\xbf']/X}
  t=${t//[$'\xe1'-$'\xec'$'\xee'$'\xef'][$'\x80'-$'\xbf'][$'\x80'-$'\xbf']/X}
  t=${t//$'\xed'[$'\x80'-$'\x9f'][$'\x80'-$'\xbf']/X}
  t=${t//$'\xf0'[$'\x90'-$'\xbf'][$'\x80'-$'\xbf'][$'\x80'-$'\xbf']/X}
  t=${t//[$'\xf1'-$'\xf3'][$'\x80'-$'\xbf'][$'\x80'-$'\xbf'][$'\x80'-$'\xbf']/X}
  t=${t//$'\xf4'[$'\x80'-$'\x8f'][$'\x80'-$'\xbf'][$'\x80'-$'\xbf']/X}
  case "$t" in *[!$'\x01'-$'\x7f']*) return 1 ;; esac
  return 0
}

# 경로 하나가 규칙에 맞는지 본다. 맞지 않으면 PATH_PROBLEM 에 까닭을 적고 실패한다.
check_path() {
  local path=$1 rest part
  PATH_PROBLEM=''
  if [ -z "$path" ]; then PATH_PROBLEM='경로가 비어 있습니다'; return 1; fi
  if [ "${#path}" -gt 400 ]; then PATH_PROBLEM='경로가 너무 깁니다'; return 1; fi
  case "$path" in
    *[[:cntrl:]]*) PATH_PROBLEM='줄바꿈이나 탭 같은 제어 글자가 들어 있습니다'; return 1 ;;
    *\\*) PATH_PROBLEM='역슬래시가 들어 있습니다'; return 1 ;;
    /*) PATH_PROBLEM='/ 로 시작합니다'; return 1 ;;
  esac
  case "$path" in
    *.md) ;;
    *) PATH_PROBLEM='.md 로 끝나지 않습니다'; return 1 ;;
  esac
  # / 로 나눈 이름 하나하나: 비어 있지 않고, 점으로 시작하지 않고(. 과 .. 포함), 140바이트 이하
  rest=$path
  while :; do
    part=${rest%%/*}
    if [ -z "$part" ]; then PATH_PROBLEM='빈 이름이 들어 있습니다'; return 1; fi
    case "$part" in .*) PATH_PROBLEM='점으로 시작하는 이름이 들어 있습니다'; return 1 ;; esac
    if [ "${#part}" -gt 140 ]; then PATH_PROBLEM='이름 하나가 너무 깁니다'; return 1; fi
    case "$rest" in */*) rest=${rest#*/} ;; *) break ;; esac
  done
  if ! utf8_ok "$path"; then PATH_PROBLEM='글자가 깨져 있습니다'; return 1; fi
  # 한글이 풀어쓴 모양(NFD: 첫소리 + 가운뎃소리 낱자)으로 들어온 것은 다른 기기에서 이름이 깨져 보인다.
  case "$path" in
    *$'\xe1\x84'[$'\x80'-$'\x92']$'\xe1\x85'[$'\xa1'-$'\xb5']*) PATH_PROBLEM='한글이 풀어쓴 모양으로 들어 있습니다'; return 1 ;;
  esac
  return 0
}

# 줄 수를 숫자만으로 돌려준다. (맥의 wc 는 앞에 빈칸을 붙인다)
count_lines() {
  local n
  n=$(wc -l < "$1" 2> /dev/null) || n=0
  n=${n//[!0-9]/}
  printf '%s\n' "${n:-0}"
}

# 내용의 SHA-256 을 계산할 도구를 고른다. 둘 다 없으면 none.
# (GAEGOL_WIKI_HASH_TOOL: 시험할 때 도구를 정해 준다)
pick_hash_tool() {
  case "${GAEGOL_WIKI_HASH_TOOL:-}" in
    shasum | openssl | none) say "$GAEGOL_WIKI_HASH_TOOL"; return 0 ;;
  esac
  if command -v shasum > /dev/null 2>&1; then
    say shasum
  elif command -v openssl > /dev/null 2>&1; then
    say openssl
  else
    say none
  fi
}

# 목록에 적힌 내용 파일마다, 내용의 SHA-256 이 파일 이름과 같은지 확인한다.
verify_blobs() { # $1 = 묶음 폴더
  local root=$1 tool
  tool=$(pick_hash_tool)
  if [ "$tool" = none ]; then
    if [ -z "$(kv_get "$STATE_FILE" NO_HASH_NOTED)" ]; then
      log_line '내용 확인 도구(shasum, openssl)가 없어 내용 검사는 건너뜁니다.'
      kv_put "$STATE_FILE" NO_HASH_NOTED 1 2> /dev/null
    fi
    return 0
  fi
  # 기대하는 줄: "이름 이름". 실제로 계산한 줄: "계산값 이름". 기대하는 줄이 모두 실제에 있어야 한다.
  sed "s/^.*${TAB}\\(.*\\)\$/\\1 \\1/" "$WORK_DIR/want" | sort -u > "$WORK_DIR/hash.want"
  (
    cd "$root/blobs" || exit 1
    if [ "$tool" = shasum ]; then
      find . -maxdepth 1 -type f -exec shasum -a 256 {} +
    else
      find . -maxdepth 1 -type f -exec openssl dgst -sha256 -r {} +
    fi
  ) 2> /dev/null |
    sed -n 's|^\([0-9a-f]\{64\}\) [ *]\./\([0-9a-f]\{64\}\)$|\1 \2|p' | sort -u > "$WORK_DIR/hash.have"
  [ -z "$(comm -23 "$WORK_DIR/hash.want" "$WORK_DIR/hash.have" | head -n 1)" ]
}

# 받은 묶음을 처음부터 끝까지 확인한다. 하나라도 어긋나면 묶음 전체를 받지 않는다.
# 통과하면 $WORK_DIR/want 에 "경로<TAB>내용이름" 줄이 경로 순서로 놓인다.
validate_delivery() { # $1 = 묶음 폴더 (manifest.txt 가 있는 곳)
  local root=$1 manifest=$1/manifest.txt
  local line n=0 expected sha path rest walked all bare

  REJECT_REASON=''
  if [ ! -f "$manifest" ] || [ -L "$manifest" ]; then REJECT_REASON='목록 파일이 없습니다'; return 1; fi
  # 빈 바이트(NUL)는 줄 단위로 읽을 때 소리 없이 사라지므로 미리 막는다.
  all=$(wc -c < "$manifest") || all=''
  bare=$(tr -d '\000' < "$manifest" | wc -c) || bare=''
  if [ -z "${all//[!0-9]/}" ] || [ "${all//[!0-9]/}" != "${bare//[!0-9]/}" ]; then
    REJECT_REASON='목록 파일에 읽을 수 없는 글자가 있습니다'
    return 1
  fi

  {
    # 머리 세 줄은 글자 하나까지 정해진 꼴이어야 한다.
    IFS= read -r line || line=''
    if [ "$line" != 'gaegol-wiki-delivery 1' ]; then REJECT_REASON='목록의 첫 줄이 약속한 꼴이 아닙니다'; return 1; fi
    IFS= read -r line || line=''
    SOURCE_COMMIT=${line#commit }
    if [ "$line" != "commit $SOURCE_COMMIT" ] || ! is_hex "$SOURCE_COMMIT" 40; then
      REJECT_REASON='목록의 둘째 줄이 약속한 꼴이 아닙니다'
      return 1
    fi
    IFS= read -r line || line=''
    expected=${line#files }
    case "$expected" in
      0 | [1-9] | [1-9][0-9] | [1-9][0-9][0-9] | [1-9][0-9][0-9][0-9] | [1-9][0-9][0-9][0-9][0-9]) ;;
      *) expected='' ;;
    esac
    if [ -z "$expected" ] || [ "$line" != "files $expected" ]; then
      REJECT_REASON='목록의 셋째 줄이 약속한 꼴이 아닙니다'
      return 1
    fi

    # 글 한 줄: "내용이름(64자)<TAB>경로"
    while IFS= read -r line; do
      n=$((n + 1))
      if [ "$n" -gt "$expected" ]; then REJECT_REASON='글의 수가 적힌 수보다 많습니다'; return 1; fi
      sha=${line%%"$TAB"*}
      path=${line#*"$TAB"}
      if [ "$sha" = "$line" ] || ! is_hex "$sha" 64; then
        REJECT_REASON="목록 $((n + 3))번째 줄이 약속한 꼴이 아닙니다"
        return 1
      fi
      if ! check_path "$path"; then
        REJECT_REASON="목록 $((n + 3))번째 줄의 경로가 규칙에 맞지 않습니다: $PATH_PROBLEM"
        return 1
      fi
      # 내용 파일은 묶음 안에 진짜 파일로 있어야 한다. (바로가기이면 이 Mac 의 다른 파일을 가리킬 수 있다)
      if [ ! -f "$root/blobs/$sha" ] || [ -L "$root/blobs/$sha" ] || [ -L "$root/blobs" ]; then
        REJECT_REASON="목록 $((n + 3))번째 줄의 내용 파일이 묶음에 없습니다"
        return 1
      fi
      printf '%s\t%s\n' "$path" "$sha" >&4
      printf '%s\n' "$path" >&5
      # 이 글이 들어갈 폴더들 (아래에서 이름이 겹치는지 볼 때 쓴다)
      rest=$path
      walked=''
      while :; do
        case "$rest" in */*) ;; *) break ;; esac
        walked=$walked${walked:+/}${rest%%/*}
        rest=${rest#*/}
        printf '%s\n' "$walked" >&6
      done
    done
    if [ -n "$line" ]; then REJECT_REASON='목록의 마지막 줄이 끝나지 않았습니다'; return 1; fi
  } < "$manifest" 4> "$WORK_DIR/entries" 5> "$WORK_DIR/paths" 6> "$WORK_DIR/folders.raw"

  if [ "$n" -ne "$expected" ]; then REJECT_REASON='글의 수가 적힌 수와 다릅니다'; return 1; fi
  ENTRY_COUNT=$n

  # 같은 경로가 두 번 나오면 안 된다. 맥은 대소문자를 가리지 않으므로, 대소문자만 다른 것도 같은 것으로 본다.
  # (대소문자 비교는 영문자만 한다. main 에서 정한 LC_ALL=C 에서는 [:upper:] 가 A-Z 뿐이다)
  sort -u "$WORK_DIR/paths" > "$WORK_DIR/paths.sorted"
  if [ "$(count_lines "$WORK_DIR/paths.sorted")" -ne "$n" ]; then REJECT_REASON='같은 경로가 두 번 나옵니다'; return 1; fi
  tr '[:upper:]' '[:lower:]' < "$WORK_DIR/paths" | sort -u > "$WORK_DIR/paths.lower"
  if [ "$(count_lines "$WORK_DIR/paths.lower")" -ne "$n" ]; then REJECT_REASON='대소문자만 다른 경로가 있습니다'; return 1; fi
  sort -u "$WORK_DIR/folders.raw" > "$WORK_DIR/folders"
  tr '[:upper:]' '[:lower:]' < "$WORK_DIR/folders" | sort -u > "$WORK_DIR/folders.lower"
  if [ "$(count_lines "$WORK_DIR/folders.lower")" -ne "$(count_lines "$WORK_DIR/folders")" ]; then
    REJECT_REASON='대소문자만 다른 폴더 이름이 있습니다'
    return 1
  fi
  # 같은 이름이 글이면서 폴더일 수는 없다.
  if [ -n "$(comm -12 "$WORK_DIR/folders.lower" "$WORK_DIR/paths.lower" | head -n 1)" ]; then
    REJECT_REASON='같은 이름이 글이기도 하고 폴더이기도 합니다'
    return 1
  fi

  # 경로 순서로 늘어놓는다. (탭은 경로에 쓸 수 있는 어떤 글자보다 앞이라, 줄 순서가 곧 경로 순서다)
  sort "$WORK_DIR/entries" > "$WORK_DIR/want"
  if ! cmp -s "$WORK_DIR/paths" "$WORK_DIR/paths.sorted"; then
    log_line '참고: 받은 목록이 경로 순서로 놓여 있지 않습니다. (받기는 그대로 합니다)'
  fi

  if [ "$n" -gt 0 ] && ! verify_blobs "$root"; then
    REJECT_REASON='내용이 목록에 적힌 것과 다른 글이 있습니다'
    return 1
  fi
  return 0
}

# ───────────── 지식창고 폴더 다루기 ─────────────

# 오류 글을 보고, 맥의 개인정보 보호(문서·데스크탑·다운로드·iCloud 폴더)에 막힌 것인지 알아낸다.
blocked_by_privacy() {
  case "$1" in *'Operation not permitted'*) return 0 ;; esac
  return 1
}

# 받을 폴더가 제자리에 있는지 본다. 진짜 폴더이고, 설치 때 넣어 둔 표시 파일이 있어야 한다.
# 하나라도 아니면 아무것도 바꾸지 않고 멈춘다.
check_target() {
  local marker=$TARGET_DIR/$MARKER_NAME problem=''
  if [ -L "$TARGET_DIR" ]; then
    stop_local "'$FOLDER_NAME' 폴더가 바로가기(링크)로 바뀌어 있어 받지 않았습니다. 설치 명령을 다시 실행해 주세요."
  fi
  if [ -d "$TARGET_DIR" ] && [ -f "$marker" ] && [ ! -L "$marker" ]; then
    # 실제로 읽어 본다. 개인정보 보호에 막혀 있으면 여기서 드러난다.
    problem=$(head -n 1 "$marker" 2>&1 > /dev/null) && return 0
    stop_local "'$FOLDER_NAME' 폴더를 읽을 수 없어 받지 못했습니다." "$problem"
  fi
  # 없다고 나오지만, 사실은 막혀서 안 보이는 것일 수 있다.
  problem=$(ls -a "$VAULT_DIR" 2>&1 > /dev/null)
  if blocked_by_privacy "$problem"; then
    stop_local '볼트 폴더를 읽을 수 없어 받지 못했습니다.' "$problem"
  fi
  if [ ! -d "$VAULT_DIR" ]; then
    stop_local '볼트 폴더를 찾지 못해 받지 않았습니다. 볼트를 옮기거나 이름을 바꾸셨다면 설치 명령을 다시 실행해 주세요.'
  fi
  stop_local "볼트 안의 '$FOLDER_NAME' 폴더(또는 그 안의 표시 파일)가 없어 받지 않았습니다. 설치 명령을 다시 실행해 주세요."
}

# 지식창고 안에서 이 프로그램이 다루는 글(.md)의 상대 경로를 한 줄에 하나씩 적는다.
# 점으로 시작하는 파일·폴더는 보지 않고, 바로가기(링크)는 따라가지 않는다.
# 이름에 줄바꿈이 든 파일·폴더도 보지 않는다. (한 줄에 하나씩 적는 목록에서 다른 글의 이름으로 잘못 읽히지 않게)
list_notes() { # $1 = 지식창고 폴더
  (cd "$1" && find . -mindepth 1 \( -name '.*' -o -name $'*\n*' \) -prune -o -type f -name '*.md' -print)
}

# 지식창고 안쪽을 가리키는, 이 프로그램이 다뤄도 되는 상대 경로인지. (밖으로 나가는 길은 모두 거절한다)
safe_relative() {
  case "$1" in '' | /* | */ | *//*) return 1 ;; esac
  case "/$1" in */.*) return 1 ;; esac
  case "$1" in *.md) return 0 ;; esac
  return 1
}

# 경로 중간의 폴더 가운데 바로가기(링크)가 있으면 실패한다.
# (링크를 따라가서 지식창고 밖에 쓰거나 지우는 일이 없게 한다)
parents_are_real() { # $1 = 상대 경로
  local rest=$1 walked=$TARGET_DIR
  while :; do
    case "$rest" in */*) ;; *) return 0 ;; esac
    walked=$walked/${rest%%/*}
    rest=${rest#*/}
    if [ -L "$walked" ]; then return 1; fi
  done
}

# 무엇을 쓰고 무엇을 지울지 먼저 다 정한다. 여기서는 아무것도 바꾸지 않는다.
#   delete.list : 지울 글 (지금 있는데 목록에 없는 것)
#   write.list  : 쓸 글 "경로<TAB>내용이름" (없거나 내용이 다른 것)
# 이름은 바이트 그대로 견준다. (sort 와 comm 은 main 에서 정한 LC_ALL=C 로 돈다)
build_plan() { # $1 = 묶음 폴더
  local root=$1 path sha next
  APPLY_PROBLEM=''

  if ! list_notes "$TARGET_DIR" > "$WORK_DIR/have.raw" 2> "$WORK_DIR/problem"; then
    APPLY_PROBLEM=$(head -n 1 "$WORK_DIR/problem" 2> /dev/null)
    return 1
  fi
  # sort -u: 같은 줄이 두 번 나오면 comm 이 하나를 "목록에 없는 글"로 보고 지우게 된다.
  sed -n -e '/\.md$/!d' -e 's|^\./||p' "$WORK_DIR/have.raw" | sort -u > "$WORK_DIR/have"
  sed "s/${TAB}.*\$//" "$WORK_DIR/want" > "$WORK_DIR/want.paths"
  comm -23 "$WORK_DIR/have" "$WORK_DIR/want.paths" > "$WORK_DIR/delete.list"
  comm -13 "$WORK_DIR/have" "$WORK_DIR/want.paths" > "$WORK_DIR/missing.list"
  HAVE_COUNT=$(count_lines "$WORK_DIR/have")
  DELETE_COUNT=$(count_lines "$WORK_DIR/delete.list")
  RENAME_COUNT=0

  # want 와 missing.list 는 같은 순서라서, 나란히 한 번만 훑으면 된다.
  {
    IFS= read -r next <&7 || next=''
    while IFS="$TAB" read -r path sha; do
      if [ -n "$next" ] && [ "$path" = "$next" ]; then
        # 이 이름 그대로는 없다 → 쓴다.
        IFS= read -r next <&7 || next=''
        # 이름은 없는데 파일은 열린다면, 대소문자나 글자 조합만 다른 옛 이름이 있는 것이다.
        # 옛 이름은 지우고 새 이름으로 다시 쓰게 되므로, "지우는 글"로 세지 않는다.
        if [ -f "$TARGET_DIR/$path" ] && [ ! -L "$TARGET_DIR/$path" ]; then
          RENAME_COUNT=$((RENAME_COUNT + 1))
        fi
      elif cmp -s "$root/blobs/$sha" "$TARGET_DIR/$path"; then
        continue # 내용이 같다 → 건드리지 않는다.
      fi
      if ! parents_are_real "$path" || [ -L "$TARGET_DIR/$path" ]; then
        APPLY_PROBLEM="'$FOLDER_NAME' 안에 바로가기(링크)가 있어 받지 않았습니다."
        return 1
      fi
      printf '%s\t%s\n' "$path" "$sha" >&8
    done
  } < "$WORK_DIR/want" 7< "$WORK_DIR/missing.list" 8> "$WORK_DIR/write.list"
  return 0
}

# 한꺼번에 너무 많이 지우려는 계획은 받지 않는다. (묶음이 잘못 만들어졌을 때 글을 지키려는 것)
plan_is_too_destructive() {
  local removing=$((DELETE_COUNT - RENAME_COUNT))
  if [ "$removing" -gt 20 ] && [ $((removing * 2)) -gt "$HAVE_COUNT" ]; then return 0; fi
  if [ "$ENTRY_COUNT" -eq 0 ] && [ "$HAVE_COUNT" -gt 3 ]; then return 0; fi
  return 1
}

# 글을 지운 뒤 비게 된 폴더를 위로 올라가며 치운다. 비어 있지 않으면 rmdir 이 알아서 그만둔다.
# 지식창고 폴더 자신은 건드리지 않는다. (상대 경로가 남아 있는 동안만 돈다)
remove_empty_parents() { # $1 = 지운 글의 상대 경로
  local rel=$1
  while :; do
    case "$rel" in */*) ;; *) return 0 ;; esac
    rel=${rel%/*}
    rmdir -- "$TARGET_DIR/$rel" 2> /dev/null || return 0
  done
}

# 글 하나를 놓는다. 같은 폴더에 임시 이름으로 다 쓴 뒤 이름을 바꾸므로, 반쯤 쓰인 글이 보이는 순간이 없다.
# 임시 이름은 점으로 시작해서 옵시디언이 보지 않는다.
put_note() { # $1 = 받은 내용 파일, $2 = 지식창고 안의 상대 경로
  local blob=$1 rel=$2 dest dir tmp
  if ! safe_relative "$rel" || ! parents_are_real "$rel"; then
    APPLY_PROBLEM='경로가 올바르지 않아 쓰지 않았습니다.'
    return 1
  fi
  dest=$TARGET_DIR/$rel
  dir=${dest%/*}
  if [ -L "$dest" ]; then
    APPLY_PROBLEM='글이 놓일 자리에 바로가기(링크)가 있습니다.'
    return 1
  fi
  if [ -d "$dest" ] && ! rmdir -- "$dest" 2> /dev/null; then
    APPLY_PROBLEM='글이 놓일 자리에 같은 이름의 폴더가 있습니다.'
    return 1
  fi
  WRITE_SEQ=$((WRITE_SEQ + 1))
  tmp=$dir/$TMP_PREFIX$$-$WRITE_SEQ
  if ! {
    mkdir -p -- "$dir" &&
      cp -- "$blob" "$tmp" &&
      chmod 644 "$tmp" &&
      mv -f -- "$tmp" "$dest"
  } 2> "$WORK_DIR/problem"; then
    APPLY_PROBLEM=$(head -n 1 "$WORK_DIR/problem" 2> /dev/null)
    rm -f -- "$tmp" 2> /dev/null
    return 1
  fi
  return 0
}

# 정해 둔 대로 옮긴다. 지우기를 먼저 하고(이름의 대소문자만 바뀐 글, 글이 폴더로 바뀐 경우를 위해), 그다음에 쓴다.
apply_plan() { # $1 = 묶음 폴더
  local root=$1 rel sha full
  WRITTEN=0
  DELETED=0
  while IFS= read -r rel; do
    # find 가 알려 준 경로라도, 확인하지 않은 경로는 지우지 않는다.
    safe_relative "$rel" || continue
    full=$TARGET_DIR/$rel
    if [ ! -f "$full" ] || [ -L "$full" ]; then continue; fi
    if ! parents_are_real "$rel"; then
      APPLY_PROBLEM="'$FOLDER_NAME' 안에 바로가기(링크)가 있어 멈췄습니다."
      return 1
    fi
    if ! rm -f -- "$full" 2> "$WORK_DIR/problem" || [ -e "$full" ]; then
      APPLY_PROBLEM=$(head -n 1 "$WORK_DIR/problem" 2> /dev/null)
      return 1
    fi
    DELETED=$((DELETED + 1))
    remove_empty_parents "$rel"
  done < "$WORK_DIR/delete.list"

  while IFS="$TAB" read -r rel sha; do
    put_note "$root/blobs/$sha" "$rel" || return 1
    WRITTEN=$((WRITTEN + 1))
  done < "$WORK_DIR/write.list"
  return 0
}

# 지난번에 쓰다가 끊겨 남은 임시 파일을 치운다. (이 프로그램이 만든 이름만, 진짜 파일만)
clear_leftovers() {
  find "$TARGET_DIR" -type d -name '.*' -prune -o -type f -name "$TMP_PREFIX*" -exec rm -f -- {} + 2> /dev/null
  return 0
}

# 새 글을 받았는데 옵시디언이 꺼져 있으면 뒤에서 조용히 연다. (창을 앞으로 가져오지 않는다)
# 옵시디언이 켜질 때 Remotely Save 가 한 번 올리도록 맞춰 두었기 때문이다.
wake_obsidian() {
  [ "$OPEN_OBSIDIAN" = 1 ] || return 0
  [ "${GAEGOL_WIKI_NO_NOTIFY:-}" = 1 ] && return 0
  [ "$(uname -s)" = Darwin ] || return 0
  if pgrep -x Obsidian > /dev/null 2>&1; then return 0; fi
  open -g -j -a Obsidian > /dev/null 2>&1 || true
  return 0
}

# ───────────── 받기를 멈추는 여러 길 ─────────────

# 인터넷·서버 문제. 조용히 끝내고 다음 차례에 다시 한다. 하루 넘게 이어질 때만 알린다.
stop_network() { # $1 = 기록할 말
  report "$1"
  if long_without_success; then
    notify_daily NET '하루 넘게 새 글을 받지 못했습니다. 인터넷 연결을 확인해 주세요.'
  fi
  exit "$EXIT_NETWORK"
}

stop_auth() { # $1 = 기록하고 알릴 말
  report "$1"
  notify_daily AUTH "$1"
  exit "$EXIT_AUTH"
}

stop_invalid() { # $1 = 기록할 말, $2 = 알릴 말
  report "$1"
  notify_daily INVALID "$2"
  exit "$EXIT_INVALID"
}

stop_local() { # $1 = 기록할 말, $2 = (있으면) 도구가 낸 오류 글
  local detail=${2:-}
  if blocked_by_privacy "$detail"; then
    report "$1 $PRIVACY_HINT"
    notify_daily LOCAL "$PRIVACY_HINT"
  else
    if [ -n "$detail" ]; then
      report "$1 (${detail:0:200})"
    else
      report "$1"
    fi
    notify_daily LOCAL "$1"
  fi
  exit "$EXIT_LOCAL"
}

# ───────────── run: 한 번 받기 ─────────────

cmd_run() { # $1 = (있으면) --allow-big-delete: 글을 많이 지우는 변경도 이번 한 번은 받는다
  local rc last now stamp today noted allow_big=0

  if [ "$#" -gt 1 ]; then usage; exit 2; fi
  case "${1:-}" in
    '') ;;
    "$ALLOW_BIG_OPTION") allow_big=1 ;;
    *) usage; exit 2 ;;
  esac

  # 어떻게 끝나든 임시 폴더와 잠금을 치운다.
  trap cleanup EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM

  if [ ! -f "$CONFIG_FILE" ]; then
    warn '아직 설치되지 않았습니다. 터미널에 아래 명령을 붙여 넣어 설치해 주세요.'
    warn "  $INSTALL_COMMAND"
    exit "$EXIT_CONFIG"
  fi
  trim_log

  # 1) 잠금: 두 번이 겹쳐 돌지 않게 한다.
  take_lock
  rc=$?
  if [ "$rc" -eq 1 ]; then
    report '다른 받기가 아직 끝나지 않아 이번에는 건너뜁니다.'
    exit 0
  elif [ "$rc" -ne 0 ]; then
    stop_local '프로그램 폴더에 쓸 수 없어 받지 못했습니다.'
  fi

  # 2) 설정
  if ! load_config || ! check_remote; then
    warn '설정이 올바르지 않습니다. 터미널에 아래 명령을 붙여 넣어 다시 설치해 주세요.'
    warn "  $INSTALL_COMMAND"
    log_line '설정이 올바르지 않아 받지 못했습니다. 설치 명령을 다시 실행해 주세요.'
    exit "$EXIT_CONFIG"
  fi

  # 3) 받을 폴더 (문제가 있으면 여기서 멈춘다)
  check_target

  # 4) 열쇠
  if ! load_token; then
    stop_auth 'GitHub 접근 열쇠가 만료되었거나 지워졌습니다. 설치 명령을 다시 실행해 새 열쇠를 넣어 주세요'
  fi
  if ! make_work_dir; then
    stop_local '임시 폴더를 만들 수 없어 받지 못했습니다.'
  fi
  clear_leftovers

  # 5) 지금 판 번호를 묻는다. 지난번에 받은 것과 같으면 할 일이 없다.
  if ! read_head_commit; then
    case "$HTTP_KIND" in
      unauthorized)
        stop_auth 'GitHub 접근 열쇠가 만료되었거나 지워졌습니다. 설치 명령을 다시 실행해 새 열쇠를 넣어 주세요'
        ;;
      forbidden)
        stop_auth 'GitHub 이 이 열쇠로는 글 읽기를 허락하지 않습니다. 설치 명령을 다시 실행해 새 열쇠를 넣어 주세요'
        ;;
      missing)
        # 전달 가지가 아직 없을 수 있다. 조용히 끝낸다.
        today=$(date '+%Y-%m-%d')
        noted=$(kv_get "$STATE_FILE" EMPTY_DAY) || noted=''
        if [ "$noted" != "$today" ]; then
          log_line '아직 전달된 내용이 없습니다'
          kv_put "$STATE_FILE" EMPTY_DAY "$today" 2> /dev/null
        fi
        if [ -t 1 ]; then say '아직 전달된 내용이 없습니다'; fi
        # 전에는 잘 받다가 하루 넘게 이러면, 열쇠나 저장소에 일이 생긴 것이다.
        last=$(kv_get "$STATE_FILE" LAST_COMMIT) || last=''
        if [ -n "$last" ] && long_without_success; then
          notify_daily NET '하루 넘게 글 저장소가 보이지 않습니다. 설치 명령을 다시 실행해 열쇠를 확인해 주세요.'
        fi
        exit 0
        ;;
      offline) stop_network "GitHub 에 연결하지 못했습니다. 다음 차례에 다시 받습니다. (연결 오류 $CURL_STATUS)" ;;
      *) stop_network "GitHub 이 제대로 답하지 않았습니다. 다음 차례에 다시 받습니다. (응답 $HTTP_CODE)" ;;
    esac
  fi

  now=$(date +%s)
  stamp=$(date '+%Y-%m-%d %H:%M')
  today=${stamp%% *}
  last=$(kv_get "$STATE_FILE" LAST_COMMIT) || last=''
  if [ "$HEAD_COMMIT" = "$last" ]; then
    # "변함 없음"은 하루에 한 줄만 남긴다.
    noted=$(kv_get "$STATE_FILE" NOCHANGE_DAY) || noted=''
    if [ "$noted" != "$today" ]; then log_line '변함 없음'; fi
    if [ -t 1 ]; then say '변함 없음'; fi
    kv_put "$STATE_FILE" LAST_OK "$now" LAST_OK_TEXT "$stamp" FAIL_SINCE '' NOCHANGE_DAY "$today" 2> /dev/null
    exit 0
  fi

  # 6) 받아서 임시 폴더에 풀고, 끝까지 확인한다.
  if ! download_delivery "$HEAD_COMMIT"; then
    case "$HTTP_KIND" in
      unauthorized)
        stop_auth 'GitHub 접근 열쇠가 만료되었거나 지워졌습니다. 설치 명령을 다시 실행해 새 열쇠를 넣어 주세요'
        ;;
      offline) stop_network "글 묶음을 받다가 연결이 끊겼습니다. 다음 차례에 다시 받습니다. (연결 오류 $CURL_STATUS)" ;;
      broken) stop_network '받은 글 묶음을 풀 수 없습니다. 다음 차례에 다시 받습니다.' ;;
      ok) stop_local '임시 폴더에 쓸 수 없어 받지 못했습니다.' ;;
      *) stop_network "글 묶음을 받지 못했습니다. 다음 차례에 다시 받습니다. (응답 $HTTP_CODE)" ;;
    esac
  fi
  # 묶음 맨 위 폴더의 이름은 짐작하지 않고, 목록 파일이 있는 곳을 찾는다.
  find "$WORK_DIR/tree" -mindepth 2 -maxdepth 2 -type f -name manifest.txt > "$WORK_DIR/found" 2> /dev/null
  if [ "$(count_lines "$WORK_DIR/found")" -ne 1 ]; then
    stop_invalid '받은 내용이 올바르지 않아 그대로 두었습니다: 목록 파일이 없습니다' \
      "새로 받은 내용에 문제가 있어 '$FOLDER_NAME'는 그대로 두었습니다. Claude에게 알려 주세요."
  fi
  IFS= read -r DELIVERY_ROOT < "$WORK_DIR/found"
  DELIVERY_ROOT=${DELIVERY_ROOT%/manifest.txt}
  if ! validate_delivery "$DELIVERY_ROOT"; then
    stop_invalid "받은 내용이 올바르지 않아 그대로 두었습니다: $REJECT_REASON" \
      "새로 받은 내용에 문제가 있어 '$FOLDER_NAME'는 그대로 두었습니다. Claude에게 알려 주세요."
  fi

  # 7) 계획을 세운다. (아직 아무것도 바꾸지 않는다)
  if ! build_plan "$DELIVERY_ROOT"; then
    stop_local "'$FOLDER_NAME' 폴더를 살펴보다가 멈췄습니다. 바뀐 것은 없습니다." "$APPLY_PROBLEM"
  fi
  if plan_is_too_destructive; then
    if [ "$allow_big" -ne 1 ]; then
      # 일부러 한 큰 정리라면, 아래에 적힌 명령으로 이번 한 번만 받을 수 있다.
      stop_invalid "새 내용이 지금 있는 글 ${HAVE_COUNT}개 가운데 $((DELETE_COUNT - RENAME_COUNT))개를 지우려고 해서 받지 않았습니다. 지금 글은 그대로 있습니다. (일부러 한 정리라면: bash $(shell_quote "$SCRIPT_FILE") run $ALLOW_BIG_OPTION)" \
        '새로 받은 내용이 글을 너무 많이 지우려고 해서 받지 않았습니다. 지금 글은 그대로 있습니다. Claude에게 알려 주세요.'
    fi
    report "글 ${HAVE_COUNT}개 가운데 $((DELETE_COUNT - RENAME_COUNT))개를 지우는 변경이지만, 허락을 받아 이번 한 번은 그대로 받습니다."
  fi

  # 8) 옮긴다.
  if ! apply_plan "$DELIVERY_ROOT"; then
    stop_local "'$FOLDER_NAME' 폴더에 글을 옮기다가 멈췄습니다. 다음 차례에 이어서 합니다." "$APPLY_PROBLEM"
  fi

  # 9) 어디까지 받았는지 적어 둔다.
  if ! kv_put "$STATE_FILE" LAST_COMMIT "$HEAD_COMMIT" SOURCE_COMMIT "$SOURCE_COMMIT" \
    LAST_OK "$now" LAST_OK_TEXT "$stamp" LAST_APPLIED_TEXT "$stamp" FAIL_SINCE '' \
    TOTAL "$ENTRY_COUNT" WRITTEN "$WRITTEN" DELETED "$DELETED"; then
    stop_local '받기는 끝났지만 프로그램 폴더에 적어 두지 못했습니다.'
  fi
  report "새로 받음: 추가·바뀜 $WRITTEN, 지움 $DELETED (전체 $ENTRY_COUNT)"

  # 10) 바뀐 것이 있으면 옵시디언을 깨운다.
  if [ $((WRITTEN + DELETED)) -gt 0 ]; then wake_obsidian; fi
  exit 0
}

# ───────────── install: 설치 ─────────────

# 묻고 답을 받는 곳을 연다. 보통은 터미널이다. (GAEGOL_WIKI_TTY: 시험할 때 답을 읽어 올 파일)
# bash -c "$(curl …)" 로 시작해도, curl … | bash 로 시작해도 터미널에서 직접 읽는다.
open_input() {
  local source=${GAEGOL_WIKI_TTY:-/dev/tty}
  if (exec 3< "$source") 2> /dev/null; then
    exec 3< "$source"
    return 0
  fi
  warn '터미널 창에서 실행해 주세요. (글자를 입력받을 수 없습니다)'
  return 1
}

# 한 줄 입력받기 → ANSWER. 입력이 끊기면(창을 닫음) 실패한다.
ask() { # $1 = 물음
  ANSWER=''
  printf '%s' "$1"
  if ! IFS= read -r ANSWER <&3; then
    printf '\n'
    return 1
  fi
  return 0
}

# 글자가 화면에 보이지 않게 입력받기 → ANSWER (열쇠를 받을 때)
ask_hidden() { # $1 = 물음
  ANSWER=''
  printf '%s' "$1"
  if ! IFS= read -rs ANSWER <&3; then
    printf '\n'
    return 1
  fi
  printf '\n'
  return 0
}

# 앞뒤 빈칸을 떼어 낸다 → TRIMMED
trim() {
  local s=$1
  s=${s#"${s%%[![:space:]]*}"}
  s=${s%"${s##*[![:space:]]}"}
  TRIMMED=$s
}

# 예/아니오를 묻는다. Enter 만 누르면 기본값이다.
# 한글 자판 그대로 눌러도 알아듣는다. (y 자리는 ㅛ, n 자리는 ㅜ)
# 돌려주는 값: 0 = 예, 1 = 아니오, 2 = 입력이 끊김
ask_yes_no() { # $1 = 물음, $2 = 기본값(yes 또는 no)
  local tries=0
  while [ "$tries" -lt 3 ]; do
    tries=$((tries + 1))
    ask "$1" || return 2
    trim "$ANSWER"
    case "$TRIMMED" in
      '') break ;;
      y | Y | yes | Yes | YES | 예 | 네 | ㅛ) return 0 ;;
      n | N | no | No | NO | 아니오 | 아니요 | ㅜ) return 1 ;;
    esac
    say '   y 또는 n 을 입력하고 Enter 를 눌러 주세요.'
  done
  [ "$2" = yes ]
}

# 설치할 수 있는 곳인지 본다.
check_platform() {
  local tool missing=''
  if [ "$(uname -s)" != Darwin ] && [ "${GAEGOL_WIKI_NO_LAUNCHCTL:-}" != 1 ]; then
    # 맥이 아니면 뒤에서 도는 작업을 등록할 수 없다. (시험에서는 등록을 끄고 나머지만 확인한다)
    say '이 프로그램은 Mac 에서만 설치할 수 있습니다.'
    return 1
  fi
  for tool in curl tar find cmp cp mv rm mkdir rmdir mktemp sort comm sed grep date wc tr head tail id; do
    command -v "$tool" > /dev/null 2>&1 || missing="$missing $tool"
  done
  if [ "$(uname -s)" = Darwin ]; then
    for tool in security osascript launchctl plutil; do
      command -v "$tool" > /dev/null 2>&1 || missing="$missing $tool"
    done
  fi
  if [ -n "$missing" ]; then
    say "이 Mac 에 꼭 있어야 할 기본 도구가 없어 설치할 수 없습니다:$missing"
    return 1
  fi
  return 0
}

# 열쇠 하나를 GitHub 에 대 본다 → PROBE
#   ok = 글을 읽을 수 있다          empty = 저장소는 보이지만 아직 전달된 것이 없다
#   bad = 열쇠가 맞지 않다           blind = 이 열쇠로는 저장소가 보이지 않는다
#   denied = 읽을 권한이 없다        offline = 인터넷·서버 문제
probe_token() { # $1 = 열쇠
  TOKEN=$1
  ask_github "$WORK_DIR/probe" 'application/vnd.github.sha' "$API/repos/$REPO/commits/$BRANCH"
  case "$HTTP_KIND" in
    ok) PROBE=ok ;;
    unauthorized) PROBE=bad ;;
    forbidden) PROBE=denied ;;
    missing)
      # 저장소가 안 보이는 것인지, 저장소는 보이는데 전달 가지가 아직 없는 것인지 가린다.
      ask_github "$WORK_DIR/probe" 'application/vnd.github+json' "$API/repos/$REPO"
      case "$HTTP_KIND" in
        ok) PROBE=empty ;;
        unauthorized) PROBE=bad ;;
        missing | forbidden) PROBE=blind ;;
        *) PROBE=offline ;;
      esac
      ;;
    *) PROBE=offline ;;
  esac
}

say_probe_problem() {
  case "$PROBE" in
    bad) say '   열쇠가 맞지 않습니다. 기한이 지났거나 일부만 복사되었을 수 있습니다.' ;;
    blind) say '   이 열쇠로는 글 저장소가 보이지 않습니다. 열쇠를 만들 때 저장소 선택에서 gaegol-wiki 를 골랐는지, Contents 를 Read-only 로 했는지 확인해 주세요.' ;;
    denied) say '   이 열쇠에는 글을 읽을 권한이 없습니다. 열쇠를 만들 때 Contents 를 Read-only 로 했는지 확인해 주세요.' ;;
    *) say '   GitHub 에 연결하지 못했습니다. 인터넷 연결을 확인한 뒤 설치 명령을 다시 실행해 주세요.' ;;
  esac
}

# 설치 1단계: 열쇠를 받아 확인하고 키체인에 넣는다.
step_token() {
  local tries=0 old candidate
  say ''
  say '1. GitHub 열쇠'

  if [ -n "${GAEGOL_WIKI_TOKEN:-}" ]; then
    # 시험용: 환경 변수로 받은 열쇠는 확인만 하고 키체인에는 넣지 않는다.
    if ! token_usable "$GAEGOL_WIKI_TOKEN"; then say '   열쇠 모양이 맞지 않습니다.'; return 1; fi
    probe_token "$GAEGOL_WIKI_TOKEN"
    case "$PROBE" in
      ok | empty) say '   열쇠를 확인했습니다.'; return 0 ;;
    esac
    say_probe_problem
    return 1
  fi

  old=$(keychain_read) || old=''
  if token_usable "$old"; then
    probe_token "$old"
    case "$PROBE" in
      ok | empty)
        ask_yes_no '   전에 넣어 둔 열쇠가 잘 작동합니다. 그대로 쓸까요? (그대로: Enter / 새 열쇠로 바꾸기: n 입력 후 Enter) ' yes
        case $? in
          0) return 0 ;;
          2) return 1 ;;
        esac
        ;;
      offline)
        say_probe_problem
        return 1
        ;;
      *) say '   전에 넣어 둔 열쇠는 이제 쓸 수 없습니다. 새 열쇠를 넣어 주세요.' ;;
    esac
  fi

  say '   글 저장소를 읽기만 할 수 있는 열쇠가 필요합니다.'
  say '   안내받은 대로 브라우저에서 만든 열쇠(github_pat_ 로 시작하는 긴 글자)를 복사해서'
  say '   여기에 붙여 넣고 Enter 를 눌러 주세요. 붙여 넣은 글자는 화면에 보이지 않습니다.'
  while [ "$tries" -lt 3 ]; do
    tries=$((tries + 1))
    ask_hidden '   열쇠: ' || return 1
    trim "$ANSWER"
    candidate=$TRIMMED
    ANSWER=''
    if [ -z "$candidate" ]; then
      say '   아무것도 들어오지 않았습니다. 열쇠를 복사한 뒤 다시 붙여 넣어 주세요.'
      continue
    fi
    if ! token_format_ok "$candidate"; then
      case "$candidate" in
        ghp_* | gho_* | ghu_* | ghs_*) say '   이 열쇠는 옛 방식(classic)이라 쓸 수 없습니다. Fine-grained token 으로 새로 만들어 주세요.' ;;
        *) say '   열쇠 모양이 맞지 않습니다. github_pat_ 로 시작하는 글자를 처음부터 끝까지 복사했는지 확인해 주세요.' ;;
      esac
      continue
    fi
    probe_token "$candidate"
    case "$PROBE" in
      ok | empty)
        if ! keychain_store "$candidate"; then
          say '   열쇠를 이 Mac 의 키체인에 넣지 못했습니다. Mac 을 다시 시작한 뒤 설치 명령을 한 번 더 실행해 주세요.'
          return 1
        fi
        say '   열쇠를 확인했고, 이 Mac 의 키체인에 넣어 두었습니다.'
        if [ "$PROBE" = empty ]; then say '   (아직 전달된 글은 없습니다. 준비되면 저절로 받습니다.)'; fi
        return 0
        ;;
      offline)
        say_probe_problem
        return 1
        ;;
      *) say_probe_problem ;;
    esac
  done
  say '   세 번 모두 맞지 않아 설치를 멈춥니다. 열쇠를 다시 확인한 뒤 설치 명령을 한 번 더 실행해 주세요.'
  return 1
}

# 옵시디언이 적어 둔 볼트 목록을 읽어, 볼트 폴더를 한 줄에 하나씩 적는다. (최근에 연 것부터)
# 맥에 처음부터 있는 "자동화용 자바스크립트"로 JSON 파일을 읽는다. 파일 경로는 인자로 넘긴다.
list_obsidian_vaults() {
  local list_file="$HOME/Library/Application Support/obsidian/obsidian.json" js
  [ -f "$list_file" ] || return 0
  command -v osascript > /dev/null 2>&1 || return 0
  # shellcheck disable=SC2016  # 자바스크립트 글이다. 셸이 풀면 안 된다.
  js='
function run(argv) {
  try {
    ObjC.import("Foundation");
    var raw = $.NSString.stringWithContentsOfFileEncodingError(argv[0], $.NSUTF8StringEncoding, null);
    var text = ObjC.unwrap(raw);
    if (typeof text !== "string") { return ""; }
    var vaults = JSON.parse(text).vaults || {};
    var found = [];
    for (var id in vaults) {
      var one = vaults[id] || {};
      if (typeof one.path === "string" && one.path.charAt(0) === "/" && !/[\u0000-\u001f\u007f]/.test(one.path)) {
        found.push({ path: one.path, ts: Number(one.ts) || 0 });
      }
    }
    found.sort(function (a, b) { return b.ts - a.ts; });
    return found.map(function (one) { return one.path; }).join("\n");
  } catch (error) {
    return "";
  }
}'
  env LC_ALL=en_US.UTF-8 osascript -l JavaScript -e "$js" "$list_file" 2> /dev/null
  return 0
}

# 터미널 창에 폴더를 끌어다 놓으면 빈칸 앞에 \ 가 붙거나 따옴표로 감싸여 들어온다. 그것을 실제 경로로 되돌린다.
clean_dragged_path() { # $1 = 입력된 글자 → 표준 출력에 경로
  local s rest n=0
  trim "$1"
  s=$TRIMMED
  # 맨 끝이 "\ "(이름 끝의 빈칸)였다면 위에서 빈칸이 떨어져 \ 만 남는다. 빈칸을 돌려놓는다.
  rest=$s
  while [ "${rest%\\}" != "$rest" ]; do
    rest=${rest%\\}
    n=$((n + 1))
  done
  if [ $((n % 2)) -eq 1 ]; then s="$s "; fi
  case "$s" in
    \'*\')
      # '…' 꼴. 안에 있는 작은따옴표는 '\'' 로 들어온다.
      s=${s#\'}
      s=${s%\'}
      s=$(printf '%s\n' "$s" | sed "s/'\\\\''/'/g")
      ;;
    \"*\")
      # "…" 꼴
      s=${s#\"}
      s=${s%\"}
      s=$(printf '%s\n' "$s" | sed 's/\\\(["\\$`]\)/\1/g')
      ;;
    *)
      # 따옴표 없이 글자마다 \ 로 막은 꼴 (맥 터미널이 넣어 주는 모양)
      s=$(printf '%s\n' "$s" | sed 's/\\\(.\)/\1/g')
      ;;
  esac
  # shellcheck disable=SC2088  # 입력된 글자 ~ 를 직접 홈 폴더로 바꾸는 것이다
  case "$s" in
    '~') s=$HOME ;;
    '~/'*) s=$HOME/${s#'~/'} ;;
  esac
  while [ "${#s}" -gt 1 ] && [ "${s%/}" != "$s" ]; do s=${s%/}; done
  printf '%s\n' "$s"
}

# 볼트로 쓸 수 있는 폴더인지 본다. (설정 파일에 한 줄로 적을 수 있어야 한다)
vault_usable() {
  case "$1" in /?*) ;; *) return 1 ;; esac
  case "$1" in *[[:cntrl:]]*) return 1 ;; esac
  [ -d "$1" ]
}

# 볼트가 맞는지 마지막으로 확인한다. 옵시디언 설정 폴더(.obsidian)가 없으면 한 번 더 묻는다.
confirm_vault() { # $1 = 폴더 → 맞으면 CHOSEN_VAULT 에 담는다
  if ! vault_usable "$1"; then
    say '   그런 폴더를 찾지 못했습니다.'
    return 1
  fi
  if [ ! -d "$1/.obsidian" ]; then
    say '   이 폴더에는 옵시디언 설정(.obsidian 폴더)이 없어서, 볼트가 아닌 것 같습니다.'
    ask_yes_no '   그래도 이 폴더를 쓸까요? (쓰기: y 입력 후 Enter / 다시 고르기: Enter) ' no || return 1
  fi
  CHOSEN_VAULT=$1
  return 0
}

# 설치 2단계: 글을 넣을 볼트를 고른다 → CHOSEN_VAULT
step_vault() {
  local current line count=0 i tries=0
  local -a found
  found=()
  CHOSEN_VAULT=''
  say ''
  say '2. 옵시디언 볼트 (옵시디언이 글을 모아 두는 폴더)'

  # 전에 고른 볼트가 그대로 있으면 그것부터 권한다.
  current=$(kv_get "$CONFIG_FILE" VAULT) || current=''
  if vault_usable "$current"; then
    say "   지금 쓰는 볼트: $current"
    ask_yes_no '   이 볼트를 그대로 쓸까요? (그대로: Enter / 바꾸기: n 입력 후 Enter) ' yes
    case $? in
      0) confirm_vault "$current" && return 0 ;;
      2) return 1 ;;
    esac
  fi

  # 옵시디언이 알고 있는 볼트 가운데 실제로 있는 폴더만 추린다.
  list_obsidian_vaults > "$WORK_DIR/vaults" 2> /dev/null
  while IFS= read -r line || [ -n "$line" ]; do
    if vault_usable "$line" && [ "$line" != "$current" ]; then
      found[count]=$line
      count=$((count + 1))
    fi
  done < "$WORK_DIR/vaults"

  if [ "$count" -eq 1 ]; then
    say '   옵시디언 볼트를 찾았습니다:'
    say "     ${found[0]}"
    ask_yes_no '   이 볼트에 넣을까요? (맞으면: Enter / 다른 폴더 고르기: n 입력 후 Enter) ' yes
    case $? in
      0) confirm_vault "${found[0]}" && return 0 ;;
      2) return 1 ;;
    esac
  elif [ "$count" -gt 1 ]; then
    say '   옵시디언 볼트가 여러 개 있습니다:'
    i=0
    while [ "$i" -lt "$count" ]; do
      say "     $((i + 1))) ${found[$i]}"
      i=$((i + 1))
    done
    ask '   글을 넣을 볼트의 번호를 입력하고 Enter 를 눌러 주세요. (목록에 없으면 0) ' || return 1
    trim "$ANSWER"
    case "$TRIMMED" in
      '' | *[!0-9]* | 0*) ;;
      *)
        if [ "${#TRIMMED}" -le 3 ] && [ "$TRIMMED" -le "$count" ]; then
          confirm_vault "${found[$((TRIMMED - 1))]}" && return 0
        fi
        ;;
    esac
  else
    say '   옵시디언 볼트를 저절로 찾지는 못했습니다.'
  fi

  # 직접 고르기: 폴더를 창에 끌어다 놓는다.
  while [ "$tries" -lt 3 ]; do
    tries=$((tries + 1))
    say '   Finder 에서 볼트 폴더를 이 창 위로 끌어다 놓은 뒤 Enter 를 눌러 주세요.'
    ask '   볼트 폴더: ' || return 1
    confirm_vault "$(clean_dragged_path "$ANSWER")" && return 0
  done
  say '   볼트 폴더를 정하지 못해 설치를 멈춥니다. 설치 명령을 한 번 더 실행해 주세요.'
  return 1
}

# 폴더가 비어 있는지. (Finder 가 만드는 .DS_Store 는 없는 것으로 친다)
folder_is_empty() {
  local inside
  inside=$(find "$1" -mindepth 1 -maxdepth 1 ! -name .DS_Store 2> /dev/null) || return 1
  [ -z "$inside" ]
}

# 볼트 안의 '지식창고' 폴더를 어떻게 할지 정한다 → reuse(그대로 쓴다) / create(새로 만든다) / refuse(손대지 않는다)
decide_target() { # $1 = 볼트 폴더
  local target=$1/$FOLDER_NAME
  if [ -L "$target" ]; then
    say refuse
  elif [ ! -e "$target" ]; then
    say create
  elif [ ! -d "$target" ]; then
    say refuse
  elif [ -f "$target/$MARKER_NAME" ] && [ ! -L "$target/$MARKER_NAME" ]; then
    say reuse
  elif folder_is_empty "$target"; then
    say create
  else
    say refuse
  fi
}

# 폴더와 표시 파일을 만든다. 표시 파일이 있어야만 이 폴더에 글을 받는다.
create_target() { # $1 = 볼트 폴더
  local target=$1/$FOLDER_NAME
  mkdir -p -- "$target" || return 1
  {
    printf '%s\n' "이 폴더는 '개골 위키 받기'가 자동으로 채웁니다."
    printf '%s\n' '여기 있는 글은 읽기만 해 주세요. 여기서 고친 내용은 다음에 받을 때 덮어씁니다.'
    printf '%s\n' '이 파일은 지우지 마세요. 이 파일이 있어야 이 폴더에 글을 받습니다.'
  } > "$target/$MARKER_NAME"
}

# 설치 3단계: 볼트 안에 받을 폴더를 준비한다.
step_target() { # $1 = 볼트 폴더
  local problem
  say ''
  say "3. 글을 넣을 '$FOLDER_NAME' 폴더"
  case "$(decide_target "$1")" in
    reuse)
      say "   볼트 안에 '$FOLDER_NAME' 폴더가 이미 준비되어 있어 그대로 씁니다."
      ;;
    create)
      if ! problem=$(create_target "$1" 2>&1); then
        if blocked_by_privacy "$problem"; then
          say "   폴더를 만들지 못했습니다. 맥의 개인정보 보호 기능이 막고 있습니다."
          say '   시스템 설정 → 개인정보 보호 및 보안 → 파일 및 폴더 에서 터미널을 허용한 뒤 설치 명령을 다시 실행해 주세요.'
        else
          say '   폴더를 만들지 못했습니다. 볼트 폴더에 쓸 수 있는지 확인한 뒤 설치 명령을 다시 실행해 주세요.'
        fi
        return 1
      fi
      say "   볼트 안에 '$FOLDER_NAME' 폴더를 만들었습니다."
      ;;
    *)
      say "   이미 같은 이름의 폴더가 있습니다. 이름을 바꾸거나 옮긴 뒤 다시 실행해 주세요."
      say "   (볼트 안의 '$FOLDER_NAME' 폴더에 다른 내용이 들어 있어, 건드리지 않았습니다.)"
      return 1
      ;;
  esac
  return 0
}

# 온전한 스크립트 파일인지 본다. (첫 줄, 마지막 줄, 그리고 이 프로그램의 이름이 들어 있는지)
script_is_complete() { # $1 = 파일
  [ -f "$1" ] || return 1
  [ "$(head -n 1 "$1" 2> /dev/null)" = '#!/bin/bash' ] || return 1
  [ "$(tail -n 1 "$1" 2> /dev/null)" = "$LAST_LINE" ] || return 1
  grep -q "$LABEL" "$1" 2> /dev/null || return 1
  "$SYSTEM_BASH" -n "$1" 2> /dev/null
}

# 프로그램 파일을 제자리에 놓는다.
#   bash -c "$(curl …)" 로 시작했으면 파일이 없으므로 다시 내려받고, 끝까지 받았는지 확인한다.
#   파일로 시작했으면 그 파일을 복사한다.
# (GAEGOL_WIKI_SOURCE: 시험할 때 내려받을 주소)
install_script_file() {
  local tmp=$SCRIPT_FILE.new.$$ source=${GAEGOL_WIKI_SOURCE:-$DEFAULT_SOURCE} ready=0
  (umask 077 && mkdir -p -- "$HOME_DIR") || return 1
  if [ -n "${BASH_EXECUTION_STRING:-}" ]; then
    if curl -q -fsSL --connect-timeout 20 --max-time 120 -o "$tmp" "$source" 2> /dev/null &&
      script_is_complete "$tmp"; then
      ready=1
    elif printf '%s\n' "${BASH_EXECUTION_STRING%$'\n'}" > "$tmp" && script_is_complete "$tmp"; then
      # 다시 내려받지 못하면, 지금 돌고 있는 이 글을 그대로 적는다. (끝의 줄바꿈은 하나만 둔다)
      ready=1
    fi
  elif script_is_complete "$0"; then
    if [ "$0" -ef "$SCRIPT_FILE" ]; then return 0; fi
    if cp -- "$0" "$tmp"; then ready=1; fi
  elif curl -q -fsSL --connect-timeout 20 --max-time 120 -o "$tmp" "$source" 2> /dev/null &&
    script_is_complete "$tmp"; then
    ready=1
  fi
  if [ "$ready" -ne 1 ]; then
    rm -f -- "$tmp" 2> /dev/null
    return 1
  fi
  chmod 700 "$tmp" && mv -f -- "$tmp" "$SCRIPT_FILE"
}

# XML 에 넣을 수 있게 & < > 를 바꾼다.
xml_escape() {
  printf '%s\n' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

# 뒤에서 도는 작업(LaunchAgent)의 등록 파일을 쓴다: 로그인할 때 한 번, 그 뒤로 10분마다 run.
# 시험용 환경 변수로 자리를 바꿔 설치했으면, 뒤에서 도는 작업도 같은 자리를 쓰도록 함께 적는다.
write_plist() {
  local tmp=$PLIST_FILE.tmp.$$ name value extra=''
  case "$SCRIPT_FILE" in *[[:cntrl:]]*) return 1 ;; esac
  mkdir -p -- "$AGENT_DIR" || return 1
  for name in GAEGOL_WIKI_HOME GAEGOL_WIKI_LOG GAEGOL_WIKI_KEYCHAIN GAEGOL_WIKI_NO_NOTIFY; do
    value=${!name:-}
    [ -n "$value" ] || continue
    case "$value" in *[[:cntrl:]]*) return 1 ;; esac
    extra="$extra$(printf '\t\t<key>%s</key>\n\t\t<string>%s</string>' "$name" "$(xml_escape "$value")")
"
  done
  {
    printf '%s\n' '<?xml version="1.0" encoding="UTF-8"?>'
    printf '%s\n' '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
    printf '%s\n' '<plist version="1.0">' '<dict>'
    printf '\t<key>Label</key>\n\t<string>%s</string>\n' "$LABEL"
    printf '\t<key>ProgramArguments</key>\n\t<array>\n'
    printf '\t\t<string>/bin/bash</string>\n\t\t<string>%s</string>\n\t\t<string>run</string>\n' "$(xml_escape "$SCRIPT_FILE")"
    printf '\t</array>\n'
    printf '\t<key>StartInterval</key>\n\t<integer>600</integer>\n'
    printf '\t<key>RunAtLoad</key>\n\t<true/>\n'
    printf '\t<key>ProcessType</key>\n\t<string>Background</string>\n'
    if [ -n "$extra" ]; then
      printf '\t<key>EnvironmentVariables</key>\n\t<dict>\n%s\t</dict>\n' "$extra"
    fi
    printf '%s\n' '</dict>' '</plist>'
  } > "$tmp" || return 1
  if command -v plutil > /dev/null 2>&1 && ! plutil -lint "$tmp" > /dev/null 2>&1; then
    rm -f -- "$tmp"
    return 1
  fi
  mv -f -- "$tmp" "$PLIST_FILE"
}

agent_is_loaded() {
  command -v launchctl > /dev/null 2>&1 || return 1
  launchctl print "gui/$(id -u)/$LABEL" > /dev/null 2>&1
}

# 뒤에서 도는 작업을 내린다. (GAEGOL_WIKI_NO_LAUNCHCTL=1: 시험할 때 launchctl 을 부르지 않는다)
agent_unload() {
  local waited=0
  [ "${GAEGOL_WIKI_NO_LAUNCHCTL:-}" = 1 ] && return 0
  command -v launchctl > /dev/null 2>&1 || return 0
  launchctl bootout "gui/$(id -u)/$LABEL" > /dev/null 2>&1
  # 완전히 내려갈 때까지 잠깐 기다린다. (곧바로 다시 올리면 실패하는 일이 있다)
  while agent_is_loaded && [ "$waited" -lt 5 ]; do
    sleep 1
    waited=$((waited + 1))
  done
  if agent_is_loaded && [ -f "$PLIST_FILE" ]; then
    launchctl unload "$PLIST_FILE" > /dev/null 2>&1
  fi
  return 0
}

# 뒤에서 도는 작업을 올린다. 새 방식(bootstrap)이 안 되면 옛 방식(load)으로 한다.
agent_load() {
  local domain
  [ "${GAEGOL_WIKI_NO_LAUNCHCTL:-}" = 1 ] && return 0
  command -v launchctl > /dev/null 2>&1 || return 1
  domain="gui/$(id -u)"
  launchctl bootstrap "$domain" "$PLIST_FILE" > /dev/null 2>&1 && return 0
  sleep 2
  launchctl bootstrap "$domain" "$PLIST_FILE" > /dev/null 2>&1 && return 0
  launchctl unload "$PLIST_FILE" > /dev/null 2>&1
  launchctl load -w "$PLIST_FILE" > /dev/null 2>&1
  agent_is_loaded
}

# 맥이 따로 허락을 묻는 자리(문서·데스크탑·다운로드·iCloud·외장 디스크)에 있는 폴더인지
in_guarded_place() {
  case "$1" in
    "$HOME"/Documents | "$HOME"/Documents/* | "$HOME"/Desktop | "$HOME"/Desktop/* | \
      "$HOME"/Downloads | "$HOME"/Downloads/* | "$HOME"/Library/Mobile\ Documents/* | \
      "$HOME"/Library/CloudStorage/* | /Volumes/*) return 0 ;;
  esac
  return 1
}

# 터미널에 그대로 붙여 넣을 수 있게, 경로를 작은따옴표로 감싼다.
shell_quote() {
  printf "'%s'\n" "$(printf '%s\n' "$1" | sed "s/'/'\\\\''/g")"
}

# 설치의 마지막: 한 번 받아 보고 결과를 알려 준다.
first_run() {
  local rc total
  say ''
  say '처음으로 한 번 받아 봅니다. 잠시만 기다려 주세요…'
  # 설치한 파일 그대로 실행한다. (뒤에서 도는 작업이 하는 것과 똑같이)
  GAEGOL_WIKI_LOCK_WAIT=60 "$SYSTEM_BASH" "$SCRIPT_FILE" run
  rc=$?
  case "$rc" in
    0)
      if [ -n "$(kv_get "$STATE_FILE" LAST_COMMIT)" ]; then
        total=$(kv_get "$STATE_FILE" TOTAL) || total=0
        say "받기 성공: 문서 ${total}개"
      else
        say '아직 전달된 글이 없습니다. 글이 준비되면 10분 안에 저절로 받습니다.'
      fi
      ;;
    "$EXIT_NETWORK") say '받기 실패: GitHub 에 연결하지 못했습니다. 인터넷이 연결되면 10분 안에 저절로 다시 받습니다.' ;;
    "$EXIT_AUTH") say '받기 실패: 열쇠에 문제가 있습니다. 설치 명령을 다시 실행해 새 열쇠를 넣어 주세요.' ;;
    "$EXIT_INVALID") say "받기 실패: 전달된 내용에 문제가 있어 '$FOLDER_NAME' 폴더는 그대로 두었습니다. Claude에게 알려 주세요." ;;
    "$EXIT_LOCAL")
      say "받기 실패: 볼트의 '$FOLDER_NAME' 폴더에 글을 넣지 못했습니다."
      say "  $PRIVACY_HINT"
      ;;
    *) say "받기 실패: 알 수 없는 문제가 생겼습니다. (번호 $rc) 아래의 상태 보기 화면을 Claude에게 보여 주세요." ;;
  esac
  return 0
}

cmd_install() {
  local open_choice=1 old_open quoted

  trap cleanup EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM

  check_platform || exit 1
  if ! check_remote; then
    say '받을 곳의 주소가 올바르지 않아 설치할 수 없습니다.'
    exit 1
  fi
  open_input || exit 1
  if ! make_work_dir; then
    say '임시 폴더를 만들 수 없어 설치할 수 없습니다.'
    exit 1
  fi

  say '개골 위키 받기를 설치합니다.'
  say "이 Mac 이 10분마다 위키의 새 글을 받아, 옵시디언 볼트 안의 '$FOLDER_NAME' 폴더에 넣어 둡니다."

  step_token || exit 1
  step_vault || exit 1
  if in_guarded_place "$CHOSEN_VAULT"; then
    say ''
    say "   (폴더에 접근해도 되는지 묻는 창이 뜨면 '허용'을 눌러 주세요.)"
  fi
  step_target "$CHOSEN_VAULT" || exit 1

  say ''
  say '4. 옵시디언 자동으로 열기'
  old_open=$(kv_get "$CONFIG_FILE" OPEN_OBSIDIAN) || old_open=1
  if [ "$old_open" = 0 ]; then
    ask_yes_no '   새 내용을 받았을 때 옵시디언이 꺼져 있으면 뒤에서 조용히 열까요? (지금은 아니오입니다. 그대로: Enter / 예: y 입력 후 Enter) ' no
  else
    ask_yes_no '   새 내용을 받았을 때 옵시디언이 꺼져 있으면 뒤에서 조용히 열까요? (권장: 예) (예: Enter / 아니오: n 입력 후 Enter) ' yes
  fi
  case $? in
    0) open_choice=1 ;;
    1) open_choice=0 ;;
    *) exit 1 ;;
  esac

  say ''
  say '5. 설치'
  # 전에 설치한 것이 뒤에서 돌고 있으면 먼저 내린다. (파일을 바꾸는 동안 돌지 않게)
  agent_unload
  if ! install_script_file; then
    say '   프로그램 파일을 받지 못했습니다. 인터넷 연결을 확인한 뒤 설치 명령을 다시 실행해 주세요.'
    exit 1
  fi
  if ! write_config "$CHOSEN_VAULT" "$open_choice"; then
    say '   설정을 적지 못했습니다. 설치 명령을 다시 실행해 주세요.'
    exit 1
  fi
  # 볼트가 바뀌었을 수 있으니 "어디까지 받았는지"를 잊고 처음부터 다시 견준다. (내용이 같은 글은 건드리지 않는다)
  kv_put "$STATE_FILE" LAST_COMMIT '' 2> /dev/null
  if ! write_plist; then
    say '   뒤에서 도는 작업을 등록할 파일을 쓰지 못했습니다. 설치 명령을 다시 실행해 주세요.'
    exit 1
  fi
  say '   프로그램을 설치했습니다.'

  # 먼저 한 번 받아 결과를 보여 주고, 그다음에 뒤에서 도는 작업을 올린다.
  # (작업은 올리자마자 한 번 도는데, 둘이 겹치면 한쪽이 건너뛰어 결과를 보여 줄 수 없다)
  first_run
  if agent_load; then
    say '이제 10분마다 저절로 받습니다.'
  else
    say '뒤에서 10분마다 받도록 등록하지 못했습니다. Mac 을 다시 시작한 뒤 설치 명령을 한 번 더 실행해 주세요.'
  fi

  quoted=$(shell_quote "$SCRIPT_FILE")
  say ''
  say '── 마지막으로 해 주실 일 ──'
  if in_guarded_place "$CHOSEN_VAULT"; then
    say "· 잠시 뒤 \"bash 가 문서 폴더의 파일에 접근하려고 합니다\" 같은 창이 뜨면 '허용'을 눌러 주세요."
  fi
  say '· 옵시디언의 Remotely Save 설정에서 "Schedule For Auto Run" 을 "every 10 minutes" 로,'
  say '  "Run Once On Start Up Automatically" 를 "sync once after 10 seconds of start up" 으로 맞추고 옵시디언을 켜 두세요.'
  say "· '$FOLDER_NAME' 폴더 안의 글은 읽기만 하세요. 여기서 고친 내용은 다음에 받을 때 덮어씁니다."
  say '· 상태를 보려면 터미널에 아래 줄을 붙여 넣으세요.'
  say "    bash $quoted status"
  say '· 모두 지우려면 아래 줄을 붙여 넣으세요.'
  say "    bash $quoted uninstall"
  exit 0
}

# ───────────── status: 상태 보기 ─────────────

cmd_status() {
  local vault target text commit origin total notes
  say "개골 위키 받기 상태 (프로그램 판 $VERSION)"
  if [ -f "$CONFIG_FILE" ] && [ -f "$SCRIPT_FILE" ]; then
    say '· 설치: 되어 있습니다'
  else
    say '· 설치: 되어 있지 않습니다'
    say '  설치하려면 터미널에 아래 줄을 붙여 넣으세요.'
    say "    $INSTALL_COMMAND"
  fi

  vault=$(kv_get "$CONFIG_FILE" VAULT) || vault=''
  if [ -n "$vault" ]; then
    target=$vault/$FOLDER_NAME
    if [ -d "$target" ] && [ ! -L "$target" ] && [ -f "$target/$MARKER_NAME" ]; then
      say "· 볼트 폴더: $target"
      notes=$(list_notes "$target" 2> /dev/null | wc -l)
      say "· 폴더 안의 글: ${notes//[!0-9]/}개"
    else
      say "· 볼트 폴더: $target (지금은 찾을 수 없습니다)"
    fi
  else
    say '· 볼트 폴더: 정해지지 않았습니다'
  fi

  text=$(kv_get "$STATE_FILE" LAST_OK_TEXT) || text=''
  say "· 마지막으로 확인에 성공한 때: ${text:-아직 없습니다}"
  commit=$(kv_get "$STATE_FILE" LAST_COMMIT) || commit=''
  if [ -n "$commit" ]; then
    text=$(kv_get "$STATE_FILE" LAST_APPLIED_TEXT) || text=''
    total=$(kv_get "$STATE_FILE" TOTAL) || total=''
    origin=$(kv_get "$STATE_FILE" SOURCE_COMMIT) || origin=''
    say "· 마지막으로 받은 판: ${commit:0:7} (받은 때 ${text:-모름}, 글 ${total:-?}개, 원본 판 ${origin:0:7})"
  else
    say '· 마지막으로 받은 판: 아직 없습니다'
  fi

  if keychain_has; then
    say '· GitHub 열쇠: 키체인에 들어 있습니다'
  else
    say '· GitHub 열쇠: 키체인에 없습니다'
  fi
  if agent_is_loaded; then
    say '· 뒤에서 10분마다 받기: 켜져 있습니다'
  else
    say '· 뒤에서 10분마다 받기: 꺼져 있습니다'
  fi

  say '· 최근 기록:'
  if [ -f "$LOG_FILE" ]; then
    tail -n 5 "$LOG_FILE" 2> /dev/null | sed 's/^/    /'
  else
    say '    (아직 없습니다)'
  fi
  say ''
  say '문제가 있으면 이 화면을 Claude에게 보여 주세요.'
}

# ───────────── uninstall: 지우기 ─────────────

cmd_uninstall() {
  local name
  agent_unload
  rm -f -- "$PLIST_FILE" 2> /dev/null
  keychain_delete

  # 프로그램 폴더는 통째로 지우지 않는다. 이 프로그램이 만든 파일만 이름으로 골라 지우고, 폴더는 비었을 때만 치운다.
  rm -f -- "$LOCK_DIR/pid" 2> /dev/null
  rmdir -- "$LOCK_DIR" 2> /dev/null
  for name in wiki-receiver.sh config state; do
    rm -f -- "$HOME_DIR/$name" 2> /dev/null
  done
  find "$HOME_DIR" -mindepth 1 -maxdepth 1 -type f \
    \( -name 'config.tmp.*' -o -name 'state.tmp.*' -o -name 'wiki-receiver.sh.new.*' \) \
    -exec rm -f -- {} + 2> /dev/null
  rmdir -- "$HOME_DIR" 2> /dev/null
  rm -f -- "$LOG_FILE" "$LOG_FILE.tmp" 2> /dev/null

  say '개골 위키 받기를 지웠습니다. (뒤에서 도는 작업, 프로그램 파일, 키체인의 열쇠, 기록)'
  if [ -d "$HOME_DIR" ]; then
    say "프로그램 폴더에 다른 파일이 남아 있어 폴더는 그대로 두었습니다: $HOME_DIR"
  fi
  say "볼트의 '$FOLDER_NAME' 폴더와 그 안의 글은 그대로 두었습니다. 필요 없으면 직접 지우셔도 됩니다."
}

# ───────────── 시작 ─────────────

usage() {
  say '개골 위키 받기: 위키의 새 글을 받아 옵시디언 볼트의 지식창고 폴더에 넣어 둡니다.'
  say ''
  say '설치하려면 터미널에 아래 줄을 붙여 넣으세요.'
  say "  $INSTALL_COMMAND"
  say ''
  say '설치한 뒤에는 이렇게 씁니다.'
  say '  wiki-receiver.sh status      상태 보기'
  say '  wiki-receiver.sh run         지금 한 번 받기'
  say "  wiki-receiver.sh run $ALLOW_BIG_OPTION   글을 많이 지우는 변경도 이번 한 번은 받기"
  say '  wiki-receiver.sh install     다시 설치하기 (열쇠나 볼트를 바꿀 때)'
  say '  wiki-receiver.sh uninstall   지우기'
}

# 시험용: 안쪽 함수 하나를 직접 불러 본다. 예) wiki-receiver.sh __test clean_dragged_path '/a/b\ c'
test_hook() {
  if [ "$#" -lt 1 ] || ! declare -F "$1" > /dev/null; then
    warn '시험용 명령입니다: __test 함수이름 [인자…]'
    exit 2
  fi
  "$@"
}

main() {
  set -u
  # 글자를 바이트 그대로 다룬다. 한글 이름을 견주거나 길이를 잴 때, 컴퓨터나 bash 판에 따라 결과가 달라지지 않는다.
  LC_ALL=C
  export LC_ALL
  # 맥에 처음부터 있는 도구를 먼저 쓴다. (터미널에서 돌 때와 뒤에서 돌 때가 같도록)
  PATH="/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"
  export PATH
  umask 022

  set_constants
  set_paths
  # 관리자 권한으로 돌면 볼트에 주인이 다른 파일이 생긴다. (GAEGOL_WIKI_ALLOW_ROOT=1: 시험용 컨테이너에서만)
  if [ "$(id -u)" = 0 ] && [ "${GAEGOL_WIKI_ALLOW_ROOT:-}" != 1 ]; then
    warn '관리자 권한(sudo)으로는 실행하지 않습니다. sudo 없이 다시 실행해 주세요.'
    exit 1
  fi
  load_remote

  case "${1:-}" in
    install) cmd_install ;;
    run)
      shift
      cmd_run "$@"
      ;;
    status) cmd_status ;;
    uninstall) cmd_uninstall ;;
    __test)
      shift
      test_hook "$@"
      ;;
    -h | --help | help) usage ;;
    '')
      if [ -t 0 ]; then
        cmd_install
      else
        usage
        exit 2
      fi
      ;;
    *)
      usage
      exit 2
      ;;
  esac
}

main "$@"
