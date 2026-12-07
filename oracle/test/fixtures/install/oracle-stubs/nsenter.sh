#!/bin/bash
# nsenter -t <pid> -m -- <cmd>: a command inside the mount namespace of the oracle unit whose MainPID is <pid>
# ($STUB_LOG.pid.<key>, written by the systemctl stub). Inside unit U:
#   /run/credentials/<U>/<id>      exists when the file exists (U's own credentials)
#   /run/credentials/<other>/...   does not exist (STUB_NSENTER_OTHER_CRED=1: it does, a leak)
#   /etc/credstore/...             invisible for the checker (TemporaryFileSystem); unreadable otherwise
#   $HOME, /opt/<name> other than pow-oracle -> invisible (1); anything else exists (0).
# An unknown pid: "nsenter: cannot open /proc/<pid>/ns/mnt: No such file or directory" (1).
__STUB_NAME=nsenter
. "$(dirname "$0")/_header.sh"
pid=""; cmd=()
while [ $# -gt 0 ]; do
  case "$1" in
    --) shift; cmd=("$@"); break ;;
    -t|--target) pid="$2"; shift 2 ;;
    --target=*) pid="${1#*=}"; shift ;;
    -t*) pid="${1#-t}"; shift ;;
    -*) shift ;;
    *) cmd=("$@"); break ;;
  esac
done
unit=""
for f in "$STUB_LOG".pid.*; do
  [ -f "$f" ] || continue
  if [ "$(cat "$f")" = "$pid" ]; then
    k="${f##*.pid.}"
    case "$k" in signer_?) unit="pow-oracle-signer@${k#signer_}.service" ;; key_?) unit="pow-oracle-key@${k#key_}.service" ;; esac
  fi
done
[ -n "$unit" ] || { echo "nsenter: cannot open /proc/$pid/ns/mnt: No such file or directory" >&2; exit 1; }
c=" ${cmd[*]} "
if [[ $c =~ /run/credentials/([^/[:space:]\'\"]+)(/([A-Za-z0-9._-]+))? ]]; then
  u="${BASH_REMATCH[1]}"; id="${BASH_REMATCH[3]}"
  if [ "$u" != "$unit" ] && [ "$(knob STUB_NSENTER_OTHER_CRED 0)" != 1 ]; then exit 1; fi
  [ -e "$SYS/run/credentials/$u/$id" ] && exit 0
  exit 1
fi
[[ $c == *"$HOME"* ]] && exit 1
[[ $c == *"/etc/credstore"* ]] && exit 1
rest="$c"
while [[ $rest =~ /opt/([A-Za-z0-9._-]+) ]]; do
  [ "${BASH_REMATCH[1]}" = pow-oracle ] || exit 1
  rest="${rest#*"${BASH_REMATCH[0]}"}"
done
exit 0
