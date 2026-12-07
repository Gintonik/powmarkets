#!/bin/bash
# systemd-run: the oracle installer's sandbox probes (docs/oracle.md §19.5 `check`). The command after the options
# runs nowhere; the answer is computed from the -p properties, as such a transient unit would answer on a real
# systemd 259 host:
#
# Unit setup (before the command; a failure is the service's exit status, as `systemd-run --wait` reports it):
#   SupplementaryGroups= naming a group that does not exist (not created through systemd-sysusers and not on this
#     host) -> 216 ("Failed to determine supplementary groups");
#   LoadCredential=<id>[:<path>]: <path> (also tried under $POW_SYS_ROOT), or $POW_SYS_ROOT/etc/credstore/<id> /
#     $POW_SYS_ROOT/run/credstore/<id> when no path; missing -> 243 ("Failed to set up credentials").
#     SetCredential=<id>:<value> always loads. Only loaded ids exist in this probe's credentials directory.
#   --socket-property=... (a throwaway socket unit and its service): exits 0 (nothing to probe).
# Credentials in the command:
#   $CREDENTIALS_DIRECTORY/<id> or ${CREDENTIALS_DIRECTORY}/<id> or /run/credentials/<unit>/<id> -> 0 when <id> was
#   loaded by THIS probe, else 1. STUB_SDRUN_CRED_LEAK=1: every id is readable (another unit's credential leaks).
#   `ls "$CREDENTIALS_DIRECTORY"` prints the loaded ids.
# Files (paths as seen in the unit; the fake system lives under $POW_SYS_ROOT):
#   $HOME -> invisible (1) with ProtectHome=yes|tmpfs|read-only? (yes/tmpfs only), STUB_SDRUN_HOME overrides
#   a path with a /keys/ component -> STUB_SDRUN_KEYS (default 1)
#   /etc/credstore -> hidden by TemporaryFileSystem=/etc/credstore[:ro]; without it the directory is root 0700 and
#     a DynamicUser cannot read or stat entries (1; `ls` "Permission denied", 2). STUB_SDRUN_CREDSTORE=0: readable.
#   /opt/<name> -> with TemporaryFileSystem=/opt[:ro], only names BindReadOnlyPaths=/BindPaths= put there and that
#     exist (leading `-`: optional); STUB_SDRUN_OPT_EXTRA="a,b" adds leaked names.
#   /var/lib/private, /var/lib/pow-oracle-* of another unit -> 1 (STUB_SDRUN_STATE_LEAK=1: 0)
#   anything else -> STUB_SDRUN_OK (default 0)
# Unix sockets: a command naming an absolute path under /run that is a socket. Sockets are the throwaway socket units
#   this stub was asked for (`systemd-run --socket-property=ListenStream=<path> --socket-property=SocketGroup=<g>
#   --socket-property=SocketMode=<m> ...`, recorded to $STUB_LOG.sockets) and the installed ones
#   (/run/pow-oracle/signer-<i>.sock root:pow-oracle-ipc 0660, /run/pow-oracle-key-<i>/key.sock
#   root:pow-oracle-key-<i> 0660). The kernel gate, as on a real host: the parent directory must be traversable
#   (its real mode under $POW_SYS_ROOT and recorded group; a missing directory is the 0755 root one systemd makes)
#   and the socket writable (other-w, or its group in SupplementaryGroups=); else "Permission denied" (1). An unknown
#   path: "No such file or directory" (1). With PrivateUsers=yes the group still works unless
#   STUB_SDRUN_GROUP_PRIVUSERS=fail. Leaks (the gate is broken in that way): STUB_SDRUN_GATE_LEAK="none,cross,keeper,
#   ipc-none": a probe without any group / with another index's key group (on a pow-oracle-key-<i> socket) / with
#   pow-oracle-ipc (on a key socket) / without pow-oracle-ipc (on a pow-oracle-ipc socket) connects anyway.
#   STUB_SDRUN_GATE_BLOCK=own: the right group is refused too.
# Network (/dev/tcp/<host>/<port>, or curl/wget/nc URLs):
#   PrivateNetwork=yes -> every connect fails "Network is unreachable" (STUB_SDRUN_KEYD_NET=leak: public hosts
#     connect anyway). RestrictAddressFamilies= without AF_INET/AF_INET6 -> "Address family not supported".
#   Otherwise the host is DENIED when an IPAddressDeny= entry matches it and no IPAddressAllow= entry does
#   (keywords any, localhost, link-local, multicast; IPv4 CIDRs; fc00::/7, fe80::/10 by prefix); a denied connect
#   times out (exit 124 under `timeout`). STUB_SDRUN_LEAK="cidr,..." connects anyway; STUB_SDRUN_LEAK_PORTS="8787"
#   loopback ports that connect anyway. The resolver stub 127.0.0.53/127.0.0.54 answers on port 53. Allowed
#   loopback otherwise "Connection refused"; private ranges time out; a public host connects
#   (STUB_SDRUN_PUBLIC=fail: times out).
# STUB_SYSTEMD_RUN_EXIT: systemd-run itself fails.
__STUB_NAME=systemd-run
. "$(dirname "$0")/_header.sh"
args=("$@")
props=()
sockprops=0
for ((i = 0; i < ${#args[@]}; i++)); do
  a="${args[$i]}"
  case "$a" in
    -p|--property) props+=("${args[$((i + 1))]:-}"); i=$((i + 1)) ;;
    --property=*) props+=("${a#--property=}") ;;
    -p*) props+=("${a#-p}") ;;
    --socket-property|--socket-property=*) sockprops=1 ;;
    --) break ;;
  esac
done
if [ -n "${STUB_SYSTEMD_RUN_EXIT:-}" ]; then echo "STUB-SDRUN: failed to start transient service" >&2; exit "$STUB_SYSTEMD_RUN_EXIT"; fi
cmd=()
while [ $# -gt 0 ]; do
  case "$1" in
    --) shift; cmd=("$@"); break ;;
    -p|--property|-u|--unit|-E|--setenv|-M|--machine|--uid|--gid|--working-directory|-S|--slice|--description|--service-type|--socket-property|--timer-property|--path-property|--on-active|--on-calendar) shift 2 ;;
    -*) shift ;;
    *) cmd=("$@"); break ;;
  esac
done
c=" ${cmd[*]} "
b0="${cmd[0]:-}"; b0="${b0##*/}"
has_prop() { local v; for v in ${props[@]+"${props[@]}"}; do [ "$v" = "$1" ] && return 0; done; return 1; }
prop_words() { # every word of every Key= value
  local v
  for v in ${props[@]+"${props[@]}"}; do
    case "$v" in "$1="*) printf '%s\n' ${v#*=} ;; esac
  done
}
if [ "$sockprops" = 1 ]; then
  sl=""; sg=""; sm=0666
  for ((i = 0; i < ${#args[@]}; i++)); do
    a="${args[$i]}"; v=""
    case "$a" in
      --socket-property) v="${args[$((i + 1))]:-}"; i=$((i + 1)) ;;
      --socket-property=*) v="${a#--socket-property=}" ;;
      --) break ;;
    esac
    case "$v" in ListenStream=*) sl="${v#ListenStream=}" ;; SocketGroup=*) sg="${v#SocketGroup=}" ;; SocketMode=*) sm="${v#SocketMode=}" ;; esac
  done
  if [ -n "$sg" ] && ! group_exists "$sg"; then echo "STUB-SDRUN: Failed to resolve group $sg" >&2; exit 1; fi
  [ -n "$sl" ] && printf '%s\t%s\t%s\n' "$sl" "${sg:-root}" "$sm" >> "$STUB_LOG.sockets"
  exit 0
fi

# ---- unit setup
groups=()
while IFS= read -r g; do
  [ -n "$g" ] || continue
  group_exists "$g" || { echo "STUB-SDRUN: Failed to determine supplementary groups: $g: No such process (216/GROUP)" >&2; exit 216; }
  groups+=("$g")
done < <(prop_words SupplementaryGroups)
creds=()
for v in ${props[@]+"${props[@]}"}; do
  case "$v" in
    LoadCredential=*)
      spec="${v#LoadCredential=}"; id="${spec%%:*}"; path=""
      [[ $spec == *:* ]] && path="${spec#*:}"
      if [ -n "$path" ]; then
        [ -e "$path" ] || [ -e "$SYS$path" ] || { echo "STUB-SDRUN: Failed to set up credentials: $path: No such file (243/CREDENTIALS)" >&2; exit 243; }
      else
        [ -e "$SYS/etc/credstore/$id" ] || [ -e "$SYS/run/credstore/$id" ] ||
          { echo "STUB-SDRUN: Failed to set up credentials: $id not found (243/CREDENTIALS)" >&2; exit 243; }
      fi
      creds+=("$id") ;;
    SetCredential=*) spec="${v#SetCredential=}"; creds+=("${spec%%:*}") ;;
  esac
done
has_cred() { local x; for x in ${creds[@]+"${creds[@]}"}; do [ "$x" = "$1" ] && return 0; done; return 1; }
has_group() { local x; for x in ${groups[@]+"${groups[@]}"}; do [ "$x" = "$1" ] && return 0; done; return 1; }

# ---- credentials
re_cd='\$\{?CREDENTIALS_DIRECTORY\}?/([A-Za-z0-9._-]+)'
re_run='/run/credentials/[^/[:space:]]+/([A-Za-z0-9._-]+)'
if [[ $c =~ $re_cd ]] || [[ $c =~ $re_run ]]; then
  id="${BASH_REMATCH[1]}"
  [ "$(knob STUB_SDRUN_CRED_LEAK 0)" = 1 ] && exit 0
  has_cred "$id" && exit 0
  exit 1
fi
if [[ $c =~ ls([[:space:]]+-[A-Za-z]+)*[[:space:]]+[\"\']?\$\{?CREDENTIALS_DIRECTORY ]]; then
  [ ${#creds[@]} -gt 0 ] && printf '%s\n' "${creds[@]}"
  exit 0
fi

# ---- files
if [[ $c == *"$HOME"* ]]; then
  d=0
  if has_prop ProtectHome=yes || has_prop ProtectHome=tmpfs; then d=1; fi
  exit "$(knob STUB_SDRUN_HOME "$d")"
fi
if [[ $c =~ /keys(/|[[:space:]\'\"]) ]]; then exit "$(knob STUB_SDRUN_KEYS 1)"; fi
if [[ $c == *"/etc/credstore"* ]]; then
  hide=0
  for v in ${props[@]+"${props[@]}"}; do
    case "$v" in TemporaryFileSystem=/etc/credstore|TemporaryFileSystem=/etc/credstore:*|TemporaryFileSystem=/etc/credstore/) hide=1 ;; esac
  done
  re_ls_cs='(^|[^A-Za-z0-9_])ls([[:space:]]+-[A-Za-z]+)*[[:space:]]+/etc/credstore/?([^A-Za-z0-9._-]|$)'
  if [ "$(knob STUB_SDRUN_CREDSTORE 1)" = 0 ]; then
    if [[ $c =~ $re_ls_cs ]]; then ls -A "$SYS/etc/credstore"; exit 0; fi
    exit 0
  fi
  if [[ $c =~ /etc/credstore/([A-Za-z0-9._-]+) ]]; then exit 1; fi
  if [[ $c =~ $re_ls_cs ]]; then
    [ "$hide" = 1 ] && exit 0
    echo "ls: cannot open directory '/etc/credstore': Permission denied" >&2; exit 2
  fi
  [ "$hide" = 1 ] && exit 0
  exit 1
fi
if [[ $c == *"/var/lib/private"* ]] || [[ $c =~ /var/lib/pow-(oracle|markets|keeper|inbox|display) ]]; then
  exit "$(knob STUB_SDRUN_STATE_LEAK 1)"
fi

# ---- unix sockets: the kernel's group gate
sock_info() { # sock_info <path> -> "<group>\t<mode>" or nothing
  local p="$1" line
  if [ -f "$STUB_LOG.sockets" ]; then
    line="$(awk -F'\t' -v p="$p" '$1 == p { l = $2 "\t" $3 } END { if (l != "") print l }' "$STUB_LOG.sockets")"
    [ -n "$line" ] && { printf '%s' "$line"; return; }
  fi
  case "$p" in
    /run/pow-oracle/signer-[abc].sock) printf 'pow-oracle-ipc\t0660' ;;
    /run/pow-oracle-key-[abc]/key.sock) printf 'pow-oracle-key-%s\t0660' "${p:20:1}" ;;
  esac
}
gate() { # gate <socket path>
  local p="$1" info sgrp smode dir dmode dgrp leak g privfail=0 kind="" inst=""
  info="$(sock_info "$p")"
  [ -n "$info" ] || { echo "connect: $p: No such file or directory" >&2; exit 1; }
  sgrp="${info%%$'\t'*}"; smode="${info#*$'\t'}"
  case "$sgrp" in pow-oracle-ipc) kind=ipc ;; pow-oracle-key-?) kind=key; inst="${sgrp: -1}" ;; esac
  has_prop PrivateUsers=yes && [ "$(knob STUB_SDRUN_GROUP_PRIVUSERS ok)" = fail ] && privfail=1
  member() { [ "$privfail" = 0 ] && has_group "$1"; }
  IFS=, read -r -a leak <<< "$(knob STUB_SDRUN_GATE_LEAK "")"
  for g in ${leak[@]+"${leak[@]}"}; do
    case "$g" in
      none) [ ${#groups[@]} -eq 0 ] && exit 0 ;;
      ipc-none) [ "$kind" = ipc ] && ! has_group pow-oracle-ipc && exit 0 ;;
      cross) if [ "$kind" = key ]; then for x in a b c; do [ "$x" != "$inst" ] && has_group "pow-oracle-key-$x" && exit 0; done; fi ;;
      keeper) [ "$kind" = key ] && has_group pow-oracle-ipc && exit 0 ;;
    esac
  done
  [ "$(knob STUB_SDRUN_GATE_BLOCK "")" = own ] && member "$sgrp" && { echo "connect: Permission denied" >&2; exit 1; }
  dir="$(dirname "$p")"
  if [ -d "$SYS$dir" ]; then
    dmode="$(/usr/bin/stat -c %a "$SYS$dir")"; dgrp="$(owner_of "$SYS$dir")"; dgrp="${dgrp#*:}"
  else
    dmode=755; dgrp=root
  fi
  local dm=$((8#$dmode)) sm=$((8#$smode)) okd=0 oks=0
  if (( dm & 1 )) || { (( dm & 8 )) && member "$dgrp"; }; then okd=1; fi
  if (( sm & 2 )) || { (( sm & 16 )) && member "$sgrp"; }; then oks=1; fi
  [ "$okd" = 1 ] && [ "$oks" = 1 ] && exit 0
  echo "connect: Permission denied" >&2
  exit 1
}
if [[ $c =~ (/run/[A-Za-z0-9._@/-]+\.sock) ]]; then gate "${BASH_REMATCH[1]}"; fi

# ---- /opt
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
      echo "STUB-SDRUN: Failed to set up mount namespacing: $src: No such file or directory" >&2; exit 226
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

# ---- network
ip2int() {
  local IFS=. o
  read -r -a o <<< "$1"
  [ "${#o[@]}" = 4 ] || { echo -1; return; }
  echo $(((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]))
}
in_cidr() {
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
fail_with() {
  if [ "$1" = "Connection timed out" ] && [ "$b0" = timeout ]; then exit 124; fi
  echo "bash: connect: $1" >&2
  exit 1
}
is_public() { ! [[ $1 =~ ^(127\.|localhost|::1|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.|169\.254\.|f[cd]|fe[89ab]) ]]; }
connect() {
  local h="$1" p="$2" e fams
  h="${h#[}"; h="${h%]}"
  if has_prop PrivateNetwork=yes; then
    if [ "$(knob STUB_SDRUN_KEYD_NET none)" = leak ] && is_public "$h"; then exit 0; fi
    fail_with "Network is unreachable"
  fi
  fams="$(prop_words RestrictAddressFamilies | tr '\n' ' ')"
  if [ -n "$fams" ] && [[ " $fams" != *" AF_INET"* ]] && [[ $fams != "~"* ]]; then
    if [ "$(knob STUB_SDRUN_KEYD_NET none)" = leak ] && is_public "$h"; then exit 0; fi
    fail_with "socket: Address family not supported by protocol"
  fi
  if [ -n "${STUB_SDRUN_LEAK:-}" ]; then
    IFS=, read -r -a lk <<< "$(knob STUB_SDRUN_LEAK "")"
    for e in "${lk[@]}"; do [ -n "$e" ] && in_cidr "$h" "$e" && exit 0; done
  fi
  if [ -n "${STUB_SDRUN_LEAK_PORTS:-}" ]; then
    case "$h" in 127.*|localhost|::1)
      IFS=, read -r -a lp <<< "$(knob STUB_SDRUN_LEAK_PORTS "")"
      for e in "${lp[@]}"; do [ "$e" = "$p" ] && exit 0; done ;;
    esac
  fi
  denied "$h" && fail_with "Connection timed out"
  case "$h" in
    127.0.0.53|127.0.0.54) [ "$p" = 53 ] && exit 0; fail_with "Connection refused" ;;
    127.*|localhost|::1) fail_with "Connection refused" ;;
    10.*|192.168.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*|100.6[4-9].*|100.[7-9][0-9].*|100.1[01][0-9].*|100.12[0-7].*)
      fail_with "Connection timed out" ;;
  esac
  [ "$(knob STUB_SDRUN_PUBLIC ok)" = ok ] && exit 0
  fail_with "Connection timed out"
}
if [[ $c =~ /dev/tcp/([^/[:space:]\'\"]+)/([0-9]+) ]]; then
  connect "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
fi
case "$b0" in
  curl|wget|nc|ncat|timeout|node)
    if [[ $c =~ https?://\[([0-9a-fA-F:]+)\](:([0-9]+))? ]]; then
      connect "${BASH_REMATCH[1]}" "${BASH_REMATCH[3]:-443}"
    elif [[ $c =~ https?://([^/:[:space:]\'\"]+)(:([0-9]+))? ]]; then
      connect "${BASH_REMATCH[1]}" "${BASH_REMATCH[3]:-443}"
    fi ;;
esac
exit "$(knob STUB_SDRUN_OK 0)"
