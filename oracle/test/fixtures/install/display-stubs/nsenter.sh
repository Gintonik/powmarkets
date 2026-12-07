#!/bin/bash
# nsenter -t <pid> -m -- <cmd>: a command inside the running recorder's mount namespace. $HOME
# (STUB_NSENTER_HOME, default 1) and every /opt/<name> other than pow-display are invisible (exit 1);
# /etc/credstore follows the installed unit (below); everything else exists (exit 0).
__STUB_NAME=nsenter
. "$(dirname "$0")/_header.sh"
cmd=()
while [ $# -gt 0 ]; do
  case "$1" in
    --) shift; cmd=("$@"); break ;;
    -t|--target) shift 2 ;;
    -*) shift ;;
    *) cmd=("$@"); break ;;
  esac
done
c=" ${cmd[*]} "
if [[ $c == *"$HOME"* ]]; then exit "$(knob STUB_NSENTER_HOME 1)"; fi
if [[ $c == *"/etc/credstore"* ]]; then
  # Root inside the running unit's mount namespace: the real credstore entries are there unless the
  # INSTALLED unit hides the directory (TemporaryFileSystem=/etc/credstore). STUB_NSENTER_CREDSTORE_VISIBLE=1:
  # visible anyway (the property did not take effect).
  unitf="${POW_SYS_ROOT:-}/etc/systemd/system/pow-display-recorder.service"
  hidden=0
  grep -qE '^[[:space:]]*TemporaryFileSystem=/etc/credstore(:|/|[[:space:]]|$)' "$unitf" 2>/dev/null && hidden=1
  [ "$(knob STUB_NSENTER_CREDSTORE_VISIBLE 0)" = 1 ] && hidden=0
  if [[ $c =~ /etc/credstore/([A-Za-z0-9._-]+) ]]; then
    [ "$hidden" = 1 ] && exit 1
    [ -e "${POW_SYS_ROOT:-}/etc/credstore/${BASH_REMATCH[1]}" ] && exit 0
    exit 1
  fi
  if [[ $c =~ ls([[:space:]]+-[A-Za-z]+)*[[:space:]]+/etc/credstore ]]; then
    [ "$hidden" = 1 ] || ls -A "${POW_SYS_ROOT:-}/etc/credstore"
    exit 0
  fi
  exit 0
fi
rest="$c"
while [[ $rest =~ /opt/([A-Za-z0-9._-]+) ]]; do
  [ "${BASH_REMATCH[1]}" = pow-display ] || exit 1
  rest="${rest#*"${BASH_REMATCH[0]}"}"
done
exit 0
