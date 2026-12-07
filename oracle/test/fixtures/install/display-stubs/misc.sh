#!/bin/bash
# npm, install, chown, journalctl, sleep, ss, stat, find, timeout, bash, systemd-sysusers, getent, id
# (the helper copies this file once per name; $0 picks the behaviour).
#
# npm: `run build` in a directory holding src/display-recorder-main.ts (the fake oracle/) writes the
#   compiled tree the way the real build does: dist/oracle/src/*.js (the main file says
#   "// built by npm run build from: <first line of the .ts>"), dist/oracle/src/admin/*.js,
#   dist/oracle/src/inbox/main.js, dist/services/common/src/*.js, and the two dist/node_modules
#   symlinks into ../../../services/node_modules (@solana, @anchor-lang). STUB_NPM_BUILD_EXIT fails it;
#   STUB_NPM_BUILD_PLANT=<path relative to oracle/> (+ STUB_NPM_BUILD_PLANT_TEXT) adds one more file.
#   A production install (--omit=dev / --production) leaves only node_modules/yaml.
# install, chown: run without owner changes (the test user cannot chown); the intended owner of every
#   path is recorded to $STUB_LOG.owners as "<abs path>\t<user>:<group>\t<R if recursive>".
# systemd-sysusers: reads the sysusers.d files named (or $POW_SYS_ROOT/etc/sysusers.d/*.conf, or
#   <root>/etc/sysusers.d/*.conf for --root=<root>); every `u <name> ...` line creates the user in
#   $STUB_LOG.users ("<name>\t<the whole line>").
# getent passwd|group <name>, id [-u|-g] <name>: answer from $STUB_LOG.users for created users (uid/gid 997),
#   else the real command.
# sleep: adds its seconds to $STUB_LOG.slept (the recorder's clock, _header.sh), records sleeps >= 10 s
#   to $STUB_LOG.sleep10, and lets the recorder write index.json when due. Never sleeps.
# timeout, bash: a /dev/tcp/<host>/<port> command line is a connect OUTSIDE any sandbox (never the
#   network): public hosts connect while STUB_OUTSIDE_NET=ok (default), time out otherwise; recorded to
#   $STUB_LOG.outside. Anything else runs the real command.
# ss, stat, find: as ../inbox-stubs/misc.sh (find: STUB_FIND_FAIL_N; stat: owner root unless
#   STUB_STAT_NONROOT names the basename).
__STUB_NAME="${0##*/}"
. "$(dirname "$0")/_header.sh"
record_owner() { # record_owner <path> <owner> <R?>
  local p="$1"
  case "$p" in /*) ;; *) p="$PWD/$p" ;; esac
  printf '%s\t%s\t%s\n' "$p" "$2" "${3:-}" >> "$STUB_LOG.owners"
}
outside_connect() {
  local h="$1" p="$2"
  echo "$h:$p" >> "$STUB_LOG.outside"
  case "$h" in
    127.*|localhost)
      if [ "$p" = 2019 ] && [ "$(knob STUB_CADDY_ADMIN 0)" = 1 ]; then exit 0; fi
      if [ "$p" = 8788 ]; then exit 0; fi
      echo "bash: connect: Connection refused" >&2; exit 1 ;;
  esac
  [ "$(knob STUB_OUTSIDE_NET ok)" = ok ] && exit 0
  [ "$__STUB_NAME" = timeout ] && exit 124
  echo "bash: connect: Connection timed out" >&2
  exit 1
}
case "$__STUB_NAME" in
  timeout|bash)
    c=" $* "
    if [[ $c =~ /dev/tcp/([^/[:space:]\'\"]+)/([0-9]+) ]]; then
      outside_connect "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
    fi
    if [ "$__STUB_NAME" = timeout ]; then exec /usr/bin/timeout "$@"; fi
    exec /bin/bash "$@" ;;
  npm)
    if [ "${1:-}" = run ] && [ "${2:-}" = build ]; then
      [ -n "${STUB_NPM_BUILD_EXIT:-}" ] && { echo "npm ERR! build failed (stub)" >&2; exit "$STUB_NPM_BUILD_EXIT"; }
      [ -f src/display-recorder-main.ts ] || { echo "npm stub: no src/display-recorder-main.ts in $PWD" >&2; exit 1; }
      rm -rf dist
      mkdir -p dist/oracle/src/admin dist/oracle/src/inbox dist/services/common/src dist/services/keeper/src dist/node_modules
      # The import graph mirrors the real build (tsc output: static ESM imports, a multi-line one, `import
      # type` erased, node: built-ins, the bare `yaml`). Reachable from display-recorder-main.js: see
      # RECORDER_CLOSURE in ../../helpers/display-install.ts. Everything else is in dist but unreachable.
      mkdir -p dist/oracle/src/engines
      mod() { # mod <path under dist/> <import specifier>...
        local f="dist/$1" s; shift
        : > "$f"
        for s in "$@"; do printf 'import * as m%s from "%s";\n' "$RANDOM" "$s" >> "$f"; done
        printf 'export const x = 1;\n' >> "$f"
      }
      {
        printf '// built by npm run build from: %s\n' "$(head -n1 src/display-recorder-main.ts)"
        printf 'import { existsSync, readdirSync, readFileSync } from "node:fs";\n'
        printf 'import { isAbsolute, join } from "node:path";\n'
        printf 'import { loadDisplayParsers } from "./display-parsers.js";\n'
        printf 'import { createRecorder } from "./display-recorder.js";\n'
        printf 'import {\n    assertTlsEnv,\n    createFetcher,\n} from "./fetch.js";\n'
        printf 'import { loadSources } from "./sources.js";\n'
        printf 'export function runMain() { return [existsSync, readdirSync, readFileSync, isAbsolute, join, loadDisplayParsers, createRecorder, assertTlsEnv, createFetcher, loadSources]; }\n'
      } > dist/oracle/src/display-recorder-main.js
      mod oracle/src/display-recorder.js ./adapter.js ./archive.js ./display-parsers.js ./feed.js ./prune.js ./schedule.js
      mod oracle/src/fetch.js node:crypto node:dns node:https node:net node:tls ./text.js
      mod oracle/src/display-parsers.js node:fs ./adapter.js ./sources.js
      mod oracle/src/sources.js node:crypto node:fs yaml ./parser-id.js ./days.js ./rules.js ./text.js ./tz.js
      mod oracle/src/feed.js node:fs node:path ./days.js
      mod oracle/src/adapter.js ./engines/index.js ./days.js
      mod oracle/src/engines/index.js ./json-path.js ./text-regex.js
      for m in engines/json-path engines/text-regex archive prune schedule parser-id days rules text tz; do
        mod "oracle/src/$m.js"
      done
      # Built, but never reachable from the recorder.
      mod oracle/src/settle.js ./days.js ./rules.js
      mod oracle/src/pins.js ./days.js
      mod oracle/src/series.js
      mod oracle/src/units.js
      mod oracle/src/display.js node:fs yaml
      mod oracle/src/admin/settle-manual.js ../settle.js ../../../services/common/src/config.js @solana/web3.js
      mod oracle/src/admin/create-market.js ../rules.js @solana/web3.js
      mod oracle/src/inbox/main.js ./server.js
      mod oracle/src/inbox/server.js node:http
      mod services/common/src/config.js node:fs
      mod services/keeper/src/main.js ../../common/src/config.js
      ln -sfn ../../../services/node_modules/@solana dist/node_modules/@solana
      ln -sfn ../../../services/node_modules/@anchor-lang dist/node_modules/@anchor-lang
      if [ -n "${STUB_NPM_BUILD_PLANT:-}" ]; then # a file the build output must never ship
        mkdir -p "$(dirname "$STUB_NPM_BUILD_PLANT")"
        printf '%s\n' "${STUB_NPM_BUILD_PLANT_TEXT:-planted}" >> "$STUB_NPM_BUILD_PLANT"
      fi
      exit 0
    fi
    for a in "$@"; do
      case "$a" in
        --omit=dev|--production|--only=prod|--only=production)
          rm -rf node_modules
          mkdir -p node_modules/yaml
          echo '{"name":"yaml","version":"2.9.1"}' > node_modules/yaml/package.json
          echo 'export default {};' > node_modules/yaml/index.js ;;
      esac
    done
    exit "${STUB_NPM_EXIT:-0}" ;;
  install)
    out=(); owner=""; group=""; dir=0
    while [ $# -gt 0 ]; do
      case "$1" in
        -o|--owner) owner="$2"; shift 2 ;;
        -g|--group) group="$2"; shift 2 ;;
        --owner=*) owner="${1#*=}"; shift ;;
        --group=*) group="${1#*=}"; shift ;;
        -d|--directory) dir=1; out+=("$1"); shift ;;
        -m|--mode) out+=("$1" "$2"); shift 2 ;;
        -*) [[ $1 =~ ^-[A-Za-z]*d ]] && dir=1; out+=("$1"); shift ;;
        *) out+=("$1"); shift ;;
      esac
    done
    rc=0
    /usr/bin/install "${out[@]}" || rc=$?
    if [ "$rc" = 0 ]; then
      files=(); skipn=0
      for a in "${out[@]}"; do
        if [ "$skipn" = 1 ]; then skipn=0; continue; fi
        case "$a" in -m|--mode) skipn=1 ;; -*) ;; *) files+=("$a") ;; esac
      done
      if [ "$dir" = 1 ]; then targets=("${files[@]}"); else targets=("${files[${#files[@]}-1]}"); fi
      for t in "${targets[@]}"; do
        if [ "$dir" = 0 ] && [ -d "$t" ] && [ "${#files[@]}" -gt 1 ]; then t="$t/$(basename "${files[0]}")"; fi
        record_owner "$t" "${owner:-root}:${group:-${owner:-root}}"
      done
    fi
    exit "$rc" ;;
  chown)
    rec=""; spec=""; paths=()
    for a in "$@"; do
      case "$a" in
        -R|--recursive) rec=R ;;
        --*) ;;
        -*) [[ $a == *R* ]] && rec=R ;;
        *) if [ -z "$spec" ]; then spec="$a"; else paths+=("$a"); fi ;;
      esac
    done
    case "$spec" in *:*) u="${spec%%:*}"; g="${spec#*:}"; [ -n "$g" ] || g="$u" ;; *) u="$spec"; g="" ;; esac
    for p in "${paths[@]}"; do record_owner "$p" "$u:${g:-?}" "$rec"; done
    exit 0 ;;
  systemd-sysusers)
    files=(); root="${POW_SYS_ROOT:-}"
    for a in "$@"; do
      case "$a" in
        --root=*) root="${a#--root=}" ;;
        -*) ;;
        *) files+=("$a") ;;
      esac
    done
    if [ "${#files[@]}" = 0 ]; then
      for f in "$root"/etc/sysusers.d/*.conf; do [ -f "$f" ] && files+=("$f"); done
    fi
    for f in "${files[@]}"; do
      [ -f "$f" ] || { echo "systemd-sysusers stub: $f: No such file" >&2; exit 1; }
      while IFS= read -r line; do
        if [[ $line =~ ^u!?[[:space:]]+([A-Za-z0-9_-]+) ]]; then
          n="${BASH_REMATCH[1]}"
          grep -q "^$n"$'	' "$STUB_LOG.users" 2>/dev/null || printf '%s\t%s\n' "$n" "$line" >> "$STUB_LOG.users"
        fi
      done < "$f"
    done
    exit 0 ;;
  getent)
    db="${1:-}"; key="${2:-}"
    # STUB_POWDISPLAY_ACCOUNT="<uid>:<home>:<shell>": pow-display already exists on the server (sysusers
    # never changes an existing account).
    if [ "$key" = pow-display ] && [ -n "${STUB_POWDISPLAY_ACCOUNT:-}" ]; then
      IFS=: read -r xu xh xs <<< "$STUB_POWDISPLAY_ACCOUNT"
      case "$db" in
        passwd) echo "pow-display:x:$xu:$xu:pow-display:$xh:$xs"; exit 0 ;;
        group) echo "pow-display:x:$xu:"; exit 0 ;;
      esac
    fi
    if [ -n "$key" ] && grep -q "^$key"$'	' "$STUB_LOG.users" 2>/dev/null; then
      case "$db" in
        passwd) echo "$key:x:997:997::/:/usr/sbin/nologin"; exit 0 ;;
        group) echo "$key:x:997:"; exit 0 ;;
      esac
    fi
    if [ "$key" = pow-display ]; then exit 2; fi
    exec /usr/bin/getent "$@" ;;
  id)
    last="${*: -1}"
    if [ "$last" = pow-display ] && [ -n "${STUB_POWDISPLAY_ACCOUNT:-}" ]; then
      xu="${STUB_POWDISPLAY_ACCOUNT%%:*}"
      case "${1:-}" in -u|-g) echo "$xu" ;; *) echo "uid=$xu(pow-display) gid=$xu(pow-display) groups=$xu(pow-display)" ;; esac
      exit 0
    fi
    if [ "$last" = pow-display ]; then
      grep -q "^pow-display"$'	' "$STUB_LOG.users" 2>/dev/null || { echo "id: 'pow-display': no such user" >&2; exit 1; }
      case "${1:-}" in -u|-g) echo 997 ;; *) echo "uid=997(pow-display) gid=997(pow-display) groups=997(pow-display)" ;; esac
      exit 0
    fi
    exec /usr/bin/id "$@" ;;
  du)
    # Apparent sizes, so the sparse multi-GiB files the tests create count at their full size.
    exec /usr/bin/du --apparent-size "$@" ;;
  journalctl)
    printf 'Dec 01 12:00:00 dev node[6363]: {"level":"info","msg":"display feed written","sources":1}\n'
    exit 0 ;;
  sleep)
    n="${1:-0}"; n="${n%s}"; n="${n%%.*}"
    [[ $n =~ ^[0-9]+$ ]] || n=0
    [ "$n" -ge 10 ] && echo "$n" >> "$STUB_LOG.sleep10"
    t=0; [ -f "$STUB_LOG.slept" ] && t="$(cat "$STUB_LOG.slept")"
    echo $((t + n)) > "$STUB_LOG.slept"
    maybe_write_index
    exit 0 ;;
  ss)
    header=1
    for a in "$@"; do case "$a" in --no-header) header=0 ;; --*) ;; -*) [[ $a == *H* ]] && header=0 ;; esac; done
    [ "$header" = 1 ] && echo "State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process"
    echo 'LISTEN 0      511        127.0.0.1:8788      0.0.0.0:*    users:(("node",pid=5353,fd=21))'
    [ "$(knob STUB_CADDY_ADMIN 0)" = 1 ] && echo 'LISTEN 0      4096       127.0.0.1:2019      0.0.0.0:*    users:(("caddy",pid=999,fd=7))'
    echo 'LISTEN 0      4096               *:443             *:*    users:(("caddy",pid=999,fd=9))'
    exit 0 ;;
  stat)
    non=0
    IFS=, read -r -a nr <<< "${STUB_STAT_NONROOT:-}"
    for a in "$@"; do for x in ${nr[@]+"${nr[@]}"}; do [ -n "$x" ] && [ "${a##*/}" = "$x" ] && non=1; done; done
    out=()
    while [ $# -gt 0 ]; do
      case "$1" in
        -c|--format|--printf)
          f="$2"
          if [ "$non" = 0 ]; then f="${f//%U/root}"; f="${f//%u/0}"; f="${f//%G/root}"; f="${f//%g/0}"; fi
          out+=("$1" "$f"); shift 2 ;;
        *) out+=("$1"); shift ;;
      esac
    done
    exec /usr/bin/stat "${out[@]}" ;;
  find)
    me="$(/usr/bin/id -un)"; mg="$(/usr/bin/id -gn)"; out=(); prev=""
    for a in "$@"; do
      case "$prev:$a" in -user:root) a="$me" ;; -uid:0) a="$(/usr/bin/id -u)" ;; -group:root) a="$mg" ;; -gid:0) a="$(/usr/bin/id -g)" ;; esac
      out+=("$a"); prev="$a"
    done
    k=0
    [ -f "$STUB_LOG.findcount" ] && k="$(wc -l < "$STUB_LOG.findcount")"
    k=$((k + 1)); echo x >> "$STUB_LOG.findcount"
    if [ -n "${STUB_FIND_FAIL_N:-}" ] && [ "$k" = "$STUB_FIND_FAIL_N" ]; then
      /usr/bin/find "${out[@]}" || true
      echo "find: STUB-FIND-FAIL" >&2
      exit 1
    fi
    exec /usr/bin/find "${out[@]}" ;;
esac
exit 0
