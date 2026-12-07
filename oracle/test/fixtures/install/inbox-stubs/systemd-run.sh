#!/bin/bash
# systemd-run (the sandbox probe, docs/oracle.md §14.6 `check` + "Review 1 additions"). The command
# after the options runs nowhere; its result is decided from the command line and the -p properties,
# as a sandbox built from those properties would answer:
#
# /opt: with TemporaryFileSystem=/opt[:ro] only what BindReadOnlyPaths=/BindPaths= (a leading `-`
#   = skipped when missing under $POW_SYS_ROOT; a missing non-optional bind fails the start) put
#   there is visible; without it, whatever exists under $POW_SYS_ROOT/opt. Leaks to simulate:
#   STUB_SDRUN_OPT_EXTRA="name,name" (e.g. pow-markets.old), STUB_SDRUN_OTHER_OPT=0 (pow-markets
#   and pow-web). `ls [-A] /opt` prints that view; any /opt/<name>... of a hidden <name> exits 1.
# $HOME anywhere in the command        -> STUB_SDRUN_HOME (default 1: invisible)
# /etc/credstore anywhere              -> STUB_SDRUN_CREDSTORE (default 1: unreadable)
# $CREDENTIALS_DIRECTORY               -> 1 unless every inbox-* credential named in the command (or,
#                                         naming none, at least one) has a LoadCredential=<name>
# /dev/tcp/<host>/<port> (bash):
#   127.0.0.1|localhost port 2019      -> connects (exit 0) while STUB_CADDY_ADMIN=1 (Caddy's admin API)
#   127.0.0.1|localhost port 8788      -> connects while pow-inbox is active
#   127.0.0.1|localhost other ports    -> STUB_SDRUN_LOOPBACK: refused (default; "Connection refused",
#                                         exit 1) | eperm ("Operation not permitted", exit 1)
#   any other host                     -> STUB_SDRUN_NET_MODE: timeout (default: IPAddressDeny drops the
#                                         packets via BPF, so a blocked connect times out: exit 124
#                                         silently under `timeout`, else "Connection timed out", exit 1)
#                                         | eperm ("Operation not permitted", exit 1) | refused
#                                         ("Connection refused", exit 1) | noroute ("No route to host",
#                                         exit 1) | open (exit 0: it connected).
#                                         STUB_SDRUN_NET=0 is the old spelling of open.
# curl/wget/nc/ncat as the command: the same, with curl-like messages and exit 7.
# anything else (positive controls)    -> STUB_SDRUN_OK (default 0)
# STUB_SYSTEMD_RUN_EXIT: systemd-run itself fails. Like the real one, a space-separated
# IPAddressAllow/Deny list holding a keyword (any, localhost, ...) is a parse error.
__STUB_NAME=systemd-run
. "$(dirname "$0")/_header.sh"
SYS="${POW_SYS_ROOT:-}"
args=("$@")
props=()
for ((i = 0; i < ${#args[@]}; i++)); do
  a="${args[$i]}"
  v=""
  case "$a" in
    -p|--property) v="${args[$((i + 1))]:-}"; i=$((i + 1)) ;;
    --property=*) v="${a#--property=}" ;;
    --) break ;;
    *) continue ;;
  esac
  props+=("$v")
  case "$v" in
    IPAddressAllow=*|IPAddressDeny=*)
      read -r -a ws <<< "${v#*=}"
      if [ "${#ws[@]}" -gt 1 ]; then
        for w in "${ws[@]}"; do
          case "$w" in any|localhost|link-local|multicast) echo "Failed to parse IP address prefix '$w'" >&2; exit 1 ;; esac
        done
      fi ;;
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

# ---- the /opt view
tmpfs=0
for v in ${props[@]+"${props[@]}"}; do
  case "$v" in TemporaryFileSystem=/opt|TemporaryFileSystem=/opt:*|TemporaryFileSystem=/opt/) tmpfs=1 ;; esac
done
view=()
if [ "$tmpfs" = 1 ]; then
  for v in ${props[@]+"${props[@]}"}; do
    case "$v" in BindReadOnlyPaths=*|BindPaths=*) ;; *) continue ;; esac
    read -r -a ws <<< "${v#*=}"
    for w in "${ws[@]}"; do
      opt=0
      case "$w" in -*) opt=1; w="${w#-}" ;; esac
      src="${w%%:*}"; dst="$src"
      [[ $w == *:* ]] && { dst="${w#*:}"; dst="${dst%%:*}"; }
      if [ ! -e "$SYS$src" ]; then
        [ "$opt" = 1 ] && continue
        echo "STUB-SDRUN: Failed to set up mount namespacing: $src: No such file or directory" >&2; exit 1
      fi
      case "$dst" in /opt/*) n="${dst#/opt/}"; view+=("${n%%/*}") ;; esac
    done
  done
else
  [ -d "$SYS/opt" ] && while IFS= read -r n; do [ -n "$n" ] && view+=("$n"); done < <(ls -A "$SYS/opt")
fi
if [ -n "${STUB_SDRUN_OPT_EXTRA:-}" ]; then IFS=, read -r -a ex <<< "$(knob STUB_SDRUN_OPT_EXTRA "")"; view+=("${ex[@]}"); fi
if [ "$(knob STUB_SDRUN_OTHER_OPT 1)" = 0 ]; then view+=(pow-markets pow-web); fi
in_view() { local x; for x in ${view[@]+"${view[@]}"}; do [ "$x" = "$1" ] && return 0; done; return 1; }

if [[ $c == *"$HOME"* ]]; then exit "$(knob STUB_SDRUN_HOME 1)"; fi
if [[ $c =~ (^|[^A-Za-z0-9_])ls([[:space:]]+-[A-Za-z]+)*[[:space:]]+/opt/?([[:space:]\'\"\;]|$) ]]; then
  [ ${#view[@]} -gt 0 ] && printf '%s\n' "${view[@]}" | sort -u
  exit 0
fi
rest="$c"
while [[ $rest =~ /opt/([A-Za-z0-9._-]+) ]]; do
  in_view "${BASH_REMATCH[1]}" || exit 1
  rest="${rest#*"${BASH_REMATCH[0]}"}"
done
if [[ $c == *"/etc/credstore"* ]]; then
  # STUB_SDRUN_CREDSTORE_READABLE="a,b": exactly these entries are readable (exit 0) in the sandbox;
  # every other /etc/credstore probe follows STUB_SDRUN_CREDSTORE (default 1).
  if [ -n "${STUB_SDRUN_CREDSTORE_READABLE:-}" ]; then
    IFS=, read -r -a rd <<< "$STUB_SDRUN_CREDSTORE_READABLE"
    for x in "${rd[@]}"; do
      [ -n "$x" ] || continue
      for end in " " "'" '"' ";"; do
        [[ $c == *"/etc/credstore/$x$end"* ]] && exit 0
      done
    done
  fi
  exit "$(knob STUB_SDRUN_CREDSTORE 1)"
fi
if [[ $c == *CREDENTIALS_DIRECTORY* ]]; then
  named=0
  for n in inbox-secret inbox-tokens inbox-nonce-key; do
    [[ $c == *"$n"* ]] || continue
    named=1
    ok=0
    for v in ${props[@]+"${props[@]}"}; do
      case "$v" in "LoadCredential=$n"|"LoadCredential=$n:"*) ok=1 ;; esac
    done
    [ "$ok" = 1 ] || exit 1
  done
  if [ "$named" = 0 ]; then
    ok=0
    for v in ${props[@]+"${props[@]}"}; do case "$v" in LoadCredential=*) ok=1 ;; esac; done
    [ "$ok" = 1 ] || exit 1
  fi
fi

# ---- network
net_mode() { if [ "$(knob STUB_SDRUN_NET 1)" = 0 ]; then printf open; else knob STUB_SDRUN_NET_MODE timeout; fi; }
connect() { # connect <host> <port> <style: bash|curl>
  local h="$1" p="$2" style="$3" m msg
  case "$h" in
    127.0.0.1|localhost)
      if [ "$p" = 2019 ] && [ "$(knob STUB_CADDY_ADMIN 0)" = 1 ]; then return 0; fi
      if [ "$p" = 8788 ] && [ "$(inbox_state)" = active ]; then return 0; fi
      m="$(knob STUB_SDRUN_LOOPBACK refused)" ;;
    *) m="$(net_mode)" ;;
  esac
  case "$m" in
    open) return 0 ;;
    eperm) msg="Operation not permitted" ;;
    refused) msg="Connection refused" ;;
    timeout) [ "$b0" = timeout ] && exit 124; msg="Connection timed out" ;;
    noroute) msg="No route to host" ;;
    *) msg="$m" ;;
  esac
  if [ "$style" = curl ]; then
    echo "curl: (7) Failed to connect to $h port $p after 0 ms: $msg" >&2; exit 7
  fi
  echo "bash: connect: $msg" >&2
  echo "bash: line 1: /dev/tcp/$h/$p: $msg" >&2
  exit 1
}
if [[ $c =~ /dev/tcp/([^/[:space:]\'\"]+)/([0-9]+) ]]; then
  connect "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" bash
  exit 0
fi
case "$b0" in
  curl|wget|nc|ncat)
    if [[ $c =~ https?://([^/:[:space:]]+)(:([0-9]+))? ]]; then
      h="${BASH_REMATCH[1]}"; p="${BASH_REMATCH[3]:-80}"
    else
      h="${cmd[1]:-1.1.1.1}"; p="${cmd[2]:-80}"
    fi
    connect "$h" "$p" curl
    exit 0 ;;
esac
exit "$(knob STUB_SDRUN_OK 0)"
