#!/bin/bash
# npm, install, chown, journalctl, sleep, ss, stat, find (the helper copies this file once per name;
# $0 picks the behaviour).
#
# ss: the listening sockets. While pow-inbox is active, 127.0.0.1:8788 belongs to its MainPID (or to
#   STUB_SS_PID: a squatter); while inactive, to STUB_SS_SQUATTER_PID if set, else nobody.
#   STUB_CADDY_ADMIN=1 adds Caddy's admin API on 127.0.0.1:2019. Caddy's :80/:443 are always there.
#   An argument naming :8788 or :2019 (a filter) keeps only that port's lines. -H drops the header.
# stat: /usr/bin/stat, except that files report owner root:root (uid/gid 0), as files written through
#   sudo would on the real server (the test user cannot chown); basenames listed in
#   STUB_STAT_NONROOT ("a,b") report the real test user instead.
# find: /usr/bin/find with `-user root`/`-uid 0`/`-group root`/`-gid 0` mapped to the test user (same
#   reason). STUB_FIND_FAIL_N=<n>: the n-th find call of the run prints its real output, then fails
#   (exit 1, "find: STUB-FIND-FAIL").
__STUB_NAME="${0##*/}"
. "$(dirname "$0")/_header.sh"
# timeout, bash: a command line holding /dev/tcp/<host>/<port> is a connect OUTSIDE any sandbox (the
#   installer's positive control, docs/oracle.md §14.6): it never reaches the network here. Public
#   hosts connect while STUB_OUTSIDE_NET=ok (default) and time out (exit 124 under timeout, else
#   "Connection timed out", exit 1) while STUB_OUTSIDE_NET=fail; 127.0.0.1 answers as in systemd-run.sh.
#   Every such connect is recorded to $STUB_LOG.outside as "host:port". Any other command line runs
#   the real /usr/bin/timeout or /bin/bash.
outside_connect() {
  local h="$1" p="$2"
  echo "$h:$p" >> "$STUB_LOG.outside"
  case "$h" in
    127.0.0.1|localhost)
      if [ "$p" = 2019 ] && [ "$(knob STUB_CADDY_ADMIN 0)" = 1 ]; then exit 0; fi
      if [ "$p" = 8788 ] && [ "$(inbox_state)" = active ]; then exit 0; fi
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
    # A production install (--omit=dev / --production) in the cwd gets only the runtime dep `yaml`.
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
    # /usr/bin/install without the owner/group options (the test user cannot chown to root).
    out=()
    while [ $# -gt 0 ]; do
      case "$1" in
        -o|-g|--owner|--group) shift 2 ;;
        -o*|-g*|--owner=*|--group=*) shift ;;
        *) out+=("$1"); shift ;;
      esac
    done
    exec /usr/bin/install "${out[@]}" ;;
  chown) exit 0 ;;
  journalctl)
    printf 'Nov 30 12:00:00 dev node[5353]: {"level":"info","msg":"inbox listening","host":"127.0.0.1","port":8788}\n'
    exit 0 ;;
  sleep)
    n="${1:-0}"; n="${n%s}"
    if [[ $n =~ ^[0-9]+$ ]] && [ "$n" -ge 10 ]; then echo "$n" >> "$STUB_LOG.sleep10"; fi
    exit 0 ;;
  ss)
    header=1; filt=""
    for a in "$@"; do
      case "$a" in
        --no-header) header=0 ;;
        --*) ;;
        -*) [[ $a == *H* ]] && header=0 ;;
      esac
      case "$a" in *:8788*) filt=":8788" ;; *:2019*) filt=":2019" ;; esac
    done
    lines=()
    pid=""
    if [ "$(inbox_state)" = active ]; then pid="$(knob STUB_SS_PID "$(inbox_mainpid)")"; name=node
    elif [ -n "${STUB_SS_SQUATTER_PID:-}" ]; then pid="$STUB_SS_SQUATTER_PID"; name=python3; fi
    [ -n "$pid" ] && lines+=("LISTEN 0      511        127.0.0.1:8788      0.0.0.0:*    users:((\"$name\",pid=$pid,fd=21))")
    [ "$(knob STUB_CADDY_ADMIN 0)" = 1 ] && lines+=("LISTEN 0      4096       127.0.0.1:2019      0.0.0.0:*    users:((\"caddy\",pid=999,fd=7))")
    lines+=("LISTEN 0      4096               *:443             *:*    users:((\"caddy\",pid=999,fd=9))")
    lines+=("LISTEN 0      4096               *:80              *:*    users:((\"caddy\",pid=999,fd=8))")
    [ "$header" = 1 ] && echo "State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process"
    for l in "${lines[@]}"; do
      if [ -n "$filt" ]; then [[ $l == *"127.0.0.1$filt "* ]] || continue; fi
      printf '%s\n' "$l"
    done
    exit 0 ;;
  stat)
    me="$(id -un)"; mg="$(id -gn)"; non=0
    IFS=, read -r -a nr <<< "${STUB_STAT_NONROOT:-}"
    for a in "$@"; do for x in ${nr[@]+"${nr[@]}"}; do [ -n "$x" ] && [ "${a##*/}" = "$x" ] && non=1; done; done
    out=()
    while [ $# -gt 0 ]; do
      case "$1" in
        -c|--format|--printf)
          f="$2"
          if [ "$non" = 0 ]; then f="${f//%U/root}"; f="${f//%u/0}"; f="${f//%G/root}"; f="${f//%g/0}"; fi
          out+=("$1" "$f"); shift 2 ;;
        --format=*|--printf=*)
          k="${1%%=*}"; f="${1#*=}"
          if [ "$non" = 0 ]; then f="${f//%U/root}"; f="${f//%u/0}"; f="${f//%G/root}"; f="${f//%g/0}"; fi
          out+=("$k=$f"); shift ;;
        *) out+=("$1"); shift ;;
      esac
    done
    if [ "$non" = 0 ]; then
      /usr/bin/stat "${out[@]}" | sed -E "s/Uid: \( *[0-9]+\/ *$me\)/Uid: (    0\/    root)/; s/Gid: \( *[0-9]+\/ *$mg\)/Gid: (    0\/    root)/"
      exit "${PIPESTATUS[0]}"
    fi
    exec /usr/bin/stat "${out[@]}" ;;
  find)
    me="$(id -un)"; mg="$(id -gn)"; out=(); prev=""
    for a in "$@"; do
      case "$prev:$a" in
        -user:root) a="$me" ;; -uid:0) a="$(id -u)" ;; -group:root) a="$mg" ;; -gid:0) a="$(id -g)" ;;
      esac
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
