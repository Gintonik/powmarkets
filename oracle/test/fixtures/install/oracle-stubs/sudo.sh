#!/bin/bash
# sudo: runs the rest of argv UNPRIVILEGED. Refuses an absolute path to a stubbed command and any real
# system path the script forgot to prefix with POW_SYS_ROOT (exit 97 / 98), so nothing ever reaches
# the real /opt, /etc, /run, /root or /var/lib.
#
# readlink /proc/<pid>/ns/mnt: PID 1 is mnt:[4026531841], every other pid mnt:[4026532999]
#   (STUB_NS_SAME=1: every pid shares PID 1's mount namespace).
# Fault knobs:
#   STUB_MV_FAIL_DEST=<path>       `mv` whose last argument is <path> fails (after STUB_MV_FAIL_SKIP ok ones)
#   STUB_SIGNAL_AFTER_CMD/_ARG     after the first <cmd> whose last argument is <arg> has run, the
#                                  calling script gets STUB_SIGNAL (default TERM)
__STUB_NAME=sudo
. "$(dirname "$0")/_header.sh"
STUBBED=" sudo systemctl systemd-run nsenter curl npm install chown journalctl sleep find ss stat timeout bash systemd-sysusers systemd-tmpfiles getent id du shred timedatectl "
args=("$@")
while [ ${#args[@]} -gt 0 ]; do
  case "${args[0]}" in
    --) args=("${args[@]:1}"); break ;;
    -u|-g|-C|-D|-h|-p|-r|-t|-U) args=("${args[@]:2}") ;;
    -*) args=("${args[@]:1}") ;;
    *) break ;;
  esac
done
[ ${#args[@]} -eq 0 ] && exit 0
b0="${args[0]##*/}"
case "$b0" in
  systemd-run|nsenter|systemctl|journalctl|curl|ss|timedatectl) ;; # these take paths as seen by systemd / a unit
  *)
    for a in "${args[@]}"; do
      n="$(printf '%s' "$a" | sed 's#//*#/#g')"
      case "$n" in
        /opt|/opt/|/opt/pow-*|/etc/pow-markets*|/etc/credstore*|/etc/systemd/system*|/etc/sysusers.d*|/etc/tmpfiles.d*|/var/lib/pow-*|/var/lib/private*|/run/pow-oracle*|/run/credentials*|/root|/root/*)
          echo "sudo stub: unprefixed system path (not under POW_SYS_ROOT): $a" >&2; exit 98 ;;
      esac
    done ;;
esac
case "${args[0]}" in
  */*)
    case "$STUBBED" in
      *" $b0 "*) echo "sudo stub: absolute path to a stubbed command: ${args[0]}" >&2; exit 97 ;;
    esac ;;
esac
if [ "$b0" = readlink ]; then
  for a in "${args[@]:1}"; do
    if [[ $a =~ ^/proc/([0-9]+)/ns/mnt$ ]]; then
      if [ "${BASH_REMATCH[1]}" = 1 ] || [ "$(knob STUB_NS_SAME 0)" = 1 ]; then echo 'mnt:[4026531841]'; else echo 'mnt:[4026532999]'; fi
      exit 0
    fi
  done
fi
last="${args[${#args[@]}-1]}"
last="${last%/}"
# The runtime credential directory of a unit of another system that is "running" in the fake (the keeper) and has no
# directory on disk: the fake process holds exactly what its installed unit names (as a real unit does), so `test -e`
# says it exists and `find` lists those names. A unit that is still starting (activating) has no directory yet.
synth=""
for a in "${args[@]:1}"; do
  if [[ $a == */run/credentials/* ]]; then
    cd_="${a%/}"
    cu="${cd_##*/}"
    if [ ! -d "$cd_" ] && ! is_oracle "$cu" && [ -f "$(unit_file "$cu")" ]; then
      case "$(u_state "$cu")" in inactive | failed | activating | maintenance) ;; *) synth="$cu" ;; esac
    fi
  fi
done
if [ "$b0" = test ] && [ -n "$synth" ]; then exit 0; fi
if [ "$b0" = find ] && [ "${args[1]:-}" != "" ] && [[ ${args[1]} == */run/credentials/* ]]; then
  # STUB_CRED_LS_FAIL=1: listing a runtime credential directory fails
  [ "$(knob STUB_CRED_LS_FAIL 0)" = 0 ] || { echo "find: cannot read ${args[1]}" >&2; exit 1; }
  if [ -n "$synth" ]; then
    unit_props_all "$synth" LoadCredential | sed 's/:.*//' | sort | while IFS= read -r nm; do printf '%s\0' "$nm"; done
    exit 0
  fi
fi
if [ "$b0" = mv ] && [ -n "${STUB_MV_FAIL_DEST:-}" ] && [ "$last" = "${STUB_MV_FAIL_DEST%/}" ]; then
  echo x >> "$STUB_LOG.mvfail"
  if [ "$(wc -l < "$STUB_LOG.mvfail")" -gt "${STUB_MV_FAIL_SKIP:-0}" ]; then
    echo "mv: cannot move to '$last': STUB-MV-FAIL" >&2
    exit 1
  fi
fi
if [ -n "${STUB_SIGNAL_AFTER_CMD:-}" ] && [ "$b0" = "$STUB_SIGNAL_AFTER_CMD" ] &&
  [ "$last" = "${STUB_SIGNAL_AFTER_ARG%/}" ] && [ ! -e "$STUB_LOG.signalled" ]; then
  rc=0
  "${args[@]}" || rc=$?
  : > "$STUB_LOG.signalled"
  kill -s "${STUB_SIGNAL:-TERM}" "$PPID"
  exit "$rc"
fi
exec "${args[@]}"
