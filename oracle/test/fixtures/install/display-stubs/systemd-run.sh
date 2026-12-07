#!/bin/bash
# systemd-run: the display recorder's sandbox probe (docs/oracle.md §14.7 `check`). The command after the
# options runs nowhere; the answer is computed from the -p properties, as such a sandbox would answer:
#
# Files (paths are as seen in the unit; the fake system lives under $POW_SYS_ROOT):
#   $HOME anywhere               -> invisible (1) when ProtectHome=yes|tmpfs is passed, else 0;
#                                   STUB_SDRUN_HOME overrides
#   a path with a /keys/ or /keys component -> STUB_SDRUN_KEYS (default 1)
#   /etc/credstore               -> see below (exists, root 0700; hidden by TemporaryFileSystem=/etc/credstore)
#   /opt/<name>                  -> with TemporaryFileSystem=/opt[:ro], only names that
#                                   BindReadOnlyPaths=/BindPaths= put there (leading `-`: optional) are
#                                   visible; without it, everything under $POW_SYS_ROOT/opt is.
#                                   STUB_SDRUN_OPT_EXTRA="a,b" adds leaked names. `ls [-A] /opt` prints the view.
#   /var/lib/pow-oracle-feed-display   -> 0 when it exists under $POW_SYS_ROOT and ReadWritePaths= names it
#                                   (STUB_SDRUN_FEED_RO=1: read-only, 1); else 1
#   /var/lib/pow-display-recorder      -> 0 when StateDirectory=pow-display-recorder is passed
#                                   (STUB_SDRUN_STATE_RO=1: 1); else 1
#   /var/lib/pow-display-records       -> 0 when it exists under $POW_SYS_ROOT (STUB_SDRUN_RECORDS_HIDDEN=1: 1)
#   anything else                -> STUB_SDRUN_OK (default 0)
# Network (/dev/tcp/<host>/<port> in a bash command, or curl/wget/nc URLs):
#   the host is DENIED when an IPAddressDeny= entry matches it and no IPAddressAllow= entry does
#   (keywords any, localhost, link-local, multicast; IPv4 CIDRs; IPv6 prefixes fc00::/7, fe80::/10 by
#   textual prefix). A denied connect times out (BPF drop): exit 124 under `timeout`, else
#   "Connection timed out", exit 1. STUB_SDRUN_LEAK="cidr,cidr" makes matching hosts connect anyway.
#   STUB_SDRUN_LEAK_PORTS="8789,2019": loopback (127.0.0.1 and [::1]) connects on those ports anyway.
#   An allowed public host connects (STUB_SDRUN_PUBLIC=fail: times out). An allowed loopback host:
#   127.0.0.1:2019 connects while STUB_CADDY_ADMIN=1, :8788 while STUB_INBOX_LISTENING=1 (default 1:
#   the inbox runs on this server); anything else "Connection refused".
# STUB_SYSTEMD_RUN_EXIT: systemd-run itself fails.
__STUB_NAME=systemd-run
. "$(dirname "$0")/_header.sh"
SYS="${POW_SYS_ROOT:-}"
args=("$@")
props=()
for ((i = 0; i < ${#args[@]}; i++)); do
  a="${args[$i]}"
  case "$a" in
    -p|--property) props+=("${args[$((i + 1))]:-}"); i=$((i + 1)) ;;
    --property=*) props+=("${a#--property=}") ;;
    --) break ;;
  esac
done
if [ -n "${STUB_SYSTEMD_RUN_EXIT:-}" ]; then echo "STUB-SDRUN: failed to start transient service" >&2; exit "$STUB_SYSTEMD_RUN_EXIT"; fi
cmd=()
while [ $# -gt 0 ]; do
  case "$1" in
    --) shift; cmd=("$@"); break ;;
    -p|--property|-u|--unit|-E|--setenv|-M|--machine|--uid|--gid|--working-directory|-S|--slice|--description|--service-type) shift 2 ;;
    -*) shift ;;
    *) cmd=("$@"); break ;;
  esac
done
c=" ${cmd[*]} "
b0="${cmd[0]:-}"; b0="${b0##*/}"
has_prop() { local v; for v in ${props[@]+"${props[@]}"}; do [ "$v" = "$1" ] && return 0; done; return 1; }
prop_words() { # prop_words <Key>: every word of every Key= value
  local v
  for v in ${props[@]+"${props[@]}"}; do
    case "$v" in "$1="*) printf '%s\n' ${v#*=} ;; esac
  done
}

# ---- files
if [[ $c == *"$HOME"* ]]; then
  d=0
  if has_prop ProtectHome=yes || has_prop ProtectHome=tmpfs; then d=1; fi
  exit "$(knob STUB_SDRUN_HOME "$d")"
fi
if [[ $c =~ /keys(/|[[:space:]\'\"]) ]]; then exit "$(knob STUB_SDRUN_KEYS 1)"; fi
if [[ $c == *"/etc/credstore"* ]]; then
  # The credstore exists on the real server (root 0700, real entries). With
  # TemporaryFileSystem=/etc/credstore[:ro] the unit sees an empty, readable tmpfs there; without it the
  # unit user (not root) cannot read the directory and cannot stat entries (EACCES).
  # STUB_SDRUN_CREDSTORE=0: entries are visible anyway (a leak).
  hide=0
  for v in ${props[@]+"${props[@]}"}; do
    case "$v" in TemporaryFileSystem=/etc/credstore|TemporaryFileSystem=/etc/credstore:*|TemporaryFileSystem=/etc/credstore/) hide=1 ;; esac
  done
  re_ls_cs='(^|[^A-Za-z0-9_])ls([[:space:]]+-[A-Za-z]+)*[[:space:]]+/etc/credstore/?([^A-Za-z0-9._-]|$)'
  if [ "$(knob STUB_SDRUN_CREDSTORE 1)" = 0 ]; then
    if [[ $c =~ $re_ls_cs ]]; then
      ls -A "$SYS/etc/credstore"; exit 0
    fi
    exit 0
  fi
  if [[ $c =~ /etc/credstore/([A-Za-z0-9._-]+) ]]; then exit 1; fi
  if [[ $c =~ $re_ls_cs ]]; then
    [ "$hide" = 1 ] && exit 0
    echo "ls: cannot open directory '/etc/credstore': Permission denied" >&2; exit 2
  fi
  if [[ $c == *"test -d /etc/credstore"* || $c == *"test -e /etc/credstore"* ]]; then exit 0; fi
  [ "$hide" = 1 ] && exit 0
  exit 1
fi

# ---- §21.5 sync-stations: the synced stations folder /var/lib/pow-display-stations (root-owned, read-only
# for the unit). A command naming a staging folder (/var/lib/pow-display-stations/.staging-<n>) is the
# sandboxed validator: it prints one verdict per *.json file of that folder except retired.json, in name order:
#   ok <file> <sha256>                       (default)
#   refused <file>: <reason>: <detail>       when $STUB_LOG.verdicts has "<file>\trefused\t<reason>: <detail>"
#   warning <file>: <detail> + ok <file> <sha256>   when it has "<file>\twarning\t<detail>"
# STUB_SDRUN_VALIDATOR_EXIT: the validator exits with this code (after printing).
# STUB_SDRUN_TAMPER=<file>: after printing, that staged file gains one byte (changed after the verdict).
# Any other command naming the folder: a write (touch, mkdir, tee, cp, mv, rm, ln, install, truncate, dd, >)
# fails "Read-only file system" unless STUB_SDRUN_STATIONS_RW=1 (a leak); a read succeeds if it exists.
if [[ $c == *"/var/lib/pow-display-stations"* ]]; then
  if [[ $c =~ (/var/lib/pow-display-stations/\.staging-[A-Za-z0-9._-]+) ]]; then
    stage="$SYS${BASH_REMATCH[1]}"
    [ -d "$stage" ] || { echo "validator: $stage: No such file or directory" >&2; exit 1; }
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      [ "$f" = retired.json ] && continue
      line=""
      [ -f "$STUB_LOG.verdicts" ] && line="$(grep -F -- "$f"$'\t' "$STUB_LOG.verdicts" | head -n1)"
      kind="${line#*$'\t'}"; kind="${kind%%$'\t'*}"
      rest="${line#*$'\t'*$'\t'}"
      sum="$(sha256sum "$stage/$f" | cut -d' ' -f1)"
      case "$kind" in
        refused) printf 'refused %s: %s\n' "$f" "$rest" ;;
        warning) printf 'warning %s: %s\n' "$f" "$rest"; printf 'ok %s %s\n' "$f" "$sum" ;;
        *) printf 'ok %s %s\n' "$f" "$sum" ;;
      esac
    done < <(cd "$stage" && ls -1 -- *.json 2>/dev/null | LC_ALL=C sort)
    if [ -n "${STUB_SDRUN_TAMPER:-}" ] && [ -f "$stage/$STUB_SDRUN_TAMPER" ]; then printf ' ' >> "$stage/$STUB_SDRUN_TAMPER"; fi
    exit "${STUB_SDRUN_VALIDATOR_EXIT:-0}"
  fi
  if [[ $c =~ (^|[[:space:]\;\&\|\'\"])(touch|mkdir|tee|cp|mv|rm|ln|install|truncate|dd)[[:space:]] || $c == *">"* ]]; then
    [ "$(knob STUB_SDRUN_STATIONS_RW 0)" = 1 ] && exit 0
    echo "STUB-SDRUN: /var/lib/pow-display-stations: Read-only file system" >&2
    exit 1
  fi
  [ -e "$SYS/var/lib/pow-display-stations" ] && exit 0
  exit 1
fi

tmpfs=0
for v in ${props[@]+"${props[@]}"}; do
  case "$v" in TemporaryFileSystem=/opt|TemporaryFileSystem=/opt:*|TemporaryFileSystem=/opt/) tmpfs=1 ;; esac
done
view=()
if [ "$tmpfs" = 1 ]; then
  while IFS= read -r w; do
    [ -n "$w" ] || continue
    opt=0
    case "$w" in -*) opt=1; w="${w#-}" ;; esac
    src="${w%%:*}"; dst="$src"
    [[ $w == *:* ]] && { dst="${w#*:}"; dst="${dst%%:*}"; }
    if [ ! -e "$SYS$src" ]; then
      [ "$opt" = 1 ] && continue
      echo "STUB-SDRUN: Failed to set up mount namespacing: $src: No such file or directory" >&2; exit 1
    fi
    case "$dst" in /opt/*) n="${dst#/opt/}"; view+=("${n%%/*}") ;; esac
  done < <(prop_words BindReadOnlyPaths; prop_words BindPaths)
else
  [ -d "$SYS/opt" ] && while IFS= read -r n; do [ -n "$n" ] && view+=("$n"); done < <(ls -A "$SYS/opt")
fi
if [ -n "${STUB_SDRUN_OPT_EXTRA:-}" ]; then IFS=, read -r -a ex <<< "$(knob STUB_SDRUN_OPT_EXTRA "")"; view+=("${ex[@]}"); fi
in_view() { local x; for x in ${view[@]+"${view[@]}"}; do [ "$x" = "$1" ] && return 0; done; return 1; }
if [[ $c =~ (^|[^A-Za-z0-9_])ls([[:space:]]+-[A-Za-z]+)*[[:space:]]+/opt/?([[:space:]\'\"\;]|$) ]]; then
  [ ${#view[@]} -gt 0 ] && printf '%s\n' "${view[@]}" | sort -u
  exit 0
fi
rest="$c"
while [[ $rest =~ /opt/([A-Za-z0-9._-]+) ]]; do
  in_view "${BASH_REMATCH[1]}" || exit 1
  rest="${rest#*"${BASH_REMATCH[0]}"}"
done
if [[ $c == *"/var/lib/pow-oracle-feed-display"* ]]; then
  [ -d "$SYS/var/lib/pow-oracle-feed-display" ] || exit 1
  rw=0
  while IFS= read -r w; do
    w="${w#-}"; w="${w%/}"
    [ "$w" = /var/lib/pow-oracle-feed-display ] && rw=1
  done < <(prop_words ReadWritePaths)
  [ "$rw" = 1 ] || exit 1
  [ "$(knob STUB_SDRUN_FEED_RO 0)" = 1 ] && exit 1
  exit 0
fi
if [[ $c == *"/var/lib/pow-display-recorder"* ]]; then
  has_prop StateDirectory=pow-display-recorder || exit 1
  [ "$(knob STUB_SDRUN_STATE_RO 0)" = 1 ] && exit 1
  exit 0
fi
if [[ $c == *"/var/lib/pow-display-records"* ]]; then
  [ -d "$SYS/var/lib/pow-display-records" ] || exit 1
  [ "$(knob STUB_SDRUN_RECORDS_HIDDEN 0)" = 1 ] && exit 1
  exit 0
fi

# ---- network
ip2int() {
  local IFS=. o
  read -r -a o <<< "$1"
  [ "${#o[@]}" = 4 ] || { echo -1; return; }
  echo $(((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]))
}
in_cidr() { # in_cidr <host> <entry>
  local h="$1" e="$2" net bits hi ni mask
  [ "$h" = "$e" ] && return 0
  case "$e" in
    any) return 0 ;;
    localhost) [[ $h == 127.* || $h == ::1 || $h == localhost ]]; return ;;
    link-local) [[ $h == 169.254.* || $h == fe80:* ]]; return ;;
    multicast) [[ $h =~ ^2(2[4-9]|3[0-9])\. || $h == ff* ]]; return ;;
    fc00::/7) [[ $h == fc* || $h == fd* ]]; return ;;
    fe80::/10) [[ $h == fe8* || $h == fe9* || $h == fea* || $h == feb* ]]; return ;;
    *:*) return 1 ;;
  esac
  [[ $h == *:* ]] && return 1
  [ "$h" = localhost ] && h=127.0.0.1
  net="${e%/*}"; bits=32; [[ $e == */* ]] && bits="${e#*/}"
  hi="$(ip2int "$h")"; ni="$(ip2int "$net")"
  [ "$hi" -ge 0 ] && [ "$ni" -ge 0 ] || return 1
  if [ "$bits" = 0 ]; then mask=0; else mask=$(((0xFFFFFFFF << (32 - bits)) & 0xFFFFFFFF)); fi
  [ $((hi & mask)) = $((ni & mask)) ]
}
denied() {
  local h="$1" e
  while IFS= read -r e; do [ -n "$e" ] && in_cidr "$h" "$e" && return 1; done < <(prop_words IPAddressAllow)
  while IFS= read -r e; do [ -n "$e" ] && in_cidr "$h" "$e" && return 0; done < <(prop_words IPAddressDeny)
  return 1
}
fail_with() { # fail_with <message>
  if [ "$1" = "Connection timed out" ] && [ "$b0" = timeout ]; then exit 124; fi
  echo "bash: connect: $1" >&2
  exit 1
}
connect() {
  local h="$1" p="$2" e
  if [ -n "${STUB_SDRUN_LEAK:-}" ]; then
    IFS=, read -r -a lk <<< "$(knob STUB_SDRUN_LEAK "")"
    for e in "${lk[@]}"; do [ -n "$e" ] && in_cidr "$h" "$e" && exit 0; done
  fi
  if [ -n "${STUB_SDRUN_LEAK_PORTS:-}" ]; then # loopback (127.0.0.1 and ::1) answers on these ports
    case "$h" in 127.*|localhost|::1)
      IFS=, read -r -a lp <<< "$(knob STUB_SDRUN_LEAK_PORTS "")"
      for e in "${lp[@]}"; do [ "$e" = "$p" ] && exit 0; done ;;
    esac
  fi
  denied "$h" && fail_with "Connection timed out"
  case "$h" in
    127.*|localhost|::1)
      if [ "$p" = 2019 ] && [ "$(knob STUB_CADDY_ADMIN 0)" = 1 ]; then exit 0; fi
      if [ "$p" = 8788 ] && [ "$(knob STUB_INBOX_LISTENING 1)" = 1 ]; then exit 0; fi
      fail_with "Connection refused" ;;
    10.*|192.168.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*|100.6[4-9].*|100.[7-9][0-9].*|100.1[01][0-9].*|100.12[0-7].*)
      fail_with "Connection timed out" ;; # nothing answers on private ranges in this fake world
  esac
  [ "$(knob STUB_SDRUN_PUBLIC ok)" = ok ] && exit 0
  fail_with "Connection timed out"
}
if [[ $c =~ /dev/tcp/([^/[:space:]\'\"]+)/([0-9]+) ]]; then
  connect "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
fi
case "$b0" in
  curl|wget|nc|ncat)
    if [[ $c =~ https?://\[([0-9a-fA-F:]+)\](:([0-9]+))? ]]; then
      connect "${BASH_REMATCH[1]}" "${BASH_REMATCH[3]:-443}"
    elif [[ $c =~ https?://([^/:[:space:]]+)(:([0-9]+))? ]]; then
      h="${BASH_REMATCH[1]}"; p="${BASH_REMATCH[3]:-443}"
      connect "$h" "$p"
    fi ;;
  timeout)
    if [[ $c =~ https?://([^/:[:space:]]+)(:([0-9]+))? ]]; then
      connect "${BASH_REMATCH[1]}" "${BASH_REMATCH[3]:-443}"
    fi ;;
esac
exit "$(knob STUB_SDRUN_OK 0)"
