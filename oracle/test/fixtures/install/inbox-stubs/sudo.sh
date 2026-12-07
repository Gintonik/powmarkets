#!/bin/bash
# sudo: runs the rest of argv UNPRIVILEGED. Refuses an absolute path to a stubbed command and any real
# system path the script forgot to prefix with POW_SYS_ROOT (exit 97 / 98), so nothing ever reaches
# the real /opt, /etc, /root or /var/lib.
#
# Fault knobs:
#   STUB_MV_FAIL_DEST=<path>       `mv` whose last argument is <path> fails (after STUB_MV_FAIL_SKIP ok ones)
#   STUB_SIGNAL_AFTER_CMD/_ARG     after the first <cmd> whose last argument is <arg> has run, the
#                                  calling script gets STUB_SIGNAL (default TERM)
#   STUB_SIGNAL_ON_CRED_MV=<SIG>   after the first `mv` onto /etc/credstore/inbox-{secret,tokens,nonce-key},
#                                  the calling script gets <SIG>
__STUB_NAME=sudo
. "$(dirname "$0")/_header.sh"
STUBBED=" sudo systemctl systemd-run nsenter curl npm install chown journalctl sleep find ss stat timeout bash "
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
  systemd-run|nsenter|systemctl|journalctl|curl|ss) ;; # these take paths as seen by systemd / a unit
  *)
    for a in "${args[@]}"; do
      n="$(printf '%s' "$a" | sed 's#//*#/#g')"
      case "$n" in
        /opt|/opt/|/opt/pow-*|/etc/pow-markets*|/etc/credstore*|/etc/systemd/system*|/var/lib/pow-*|/var/lib/private*|/root|/root/*)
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
      if [ "${BASH_REMATCH[1]}" = 1 ]; then echo 'mnt:[4026531841]'; else echo 'mnt:[4026532999]'; fi
      exit 0
    fi
  done
fi
# STUB_DB_LIVE=<the live inbox.sqlite under POW_SYS_ROOT> (`recent`, docs/oracle.md §14.6): every
#   cp/install/cat/dd/rsync that reads it (by any path, e.g. through the /var/lib/pow-inbox link) is
#   counted in $STUB_LOG.dbcopies; the first STUB_DB_CORRUPT_COPIES (default 0) of them read a corrupted
#   copy instead (page 1 kept, every later page overwritten with 0xA5), so PRAGMA quick_check on that
#   copy is not "ok".
if [ -n "${STUB_DB_LIVE:-}" ]; then
  case "$b0" in
    cp|install|cat|dd|rsync)
      live="$(realpath -e -- "$STUB_DB_LIVE" 2>/dev/null || true)"
      for ((i = 1; i < ${#args[@]}; i++)); do
        a="${args[$i]}"; pre=""
        case "$a" in if=*) pre="if="; a="${a#if=}" ;; esac
        [ -n "$live" ] && [ -f "$a" ] || continue
        [ "$(realpath -e -- "$a")" = "$live" ] || continue
        n=0; [ -f "$STUB_LOG.dbcopies" ] && n="$(wc -l < "$STUB_LOG.dbcopies")"
        echo x >> "$STUB_LOG.dbcopies"
        if [ "$n" -lt "${STUB_DB_CORRUPT_COPIES:-0}" ]; then
          d="$STUB_LOG.corrupt.$n"; mkdir -p "$d"; bad="$d/${a##*/}"
          size="$(/usr/bin/stat -c %s -- "$live")"
          { head -c 4096 -- "$live"; head -c "$((size > 4096 ? size - 4096 : 0))" /dev/zero | tr "\0" "\245"; } > "$bad"
          args[$i]="$pre$bad"
        fi
      done ;;
  esac
fi
# While STUB_DB_LIVE is set, every sudo'd command runs under `ulimit -f STUB_FSIZE_KB` (default 131072
#   KiB = 128 MiB, above the 64 MiB per-file cap of `recent`): an unbounded copy (a -wal linked to
#   /dev/zero) dies with SIGXFSZ ("File size limit exceeded") instead of filling the tmpfs.
if [ -n "${STUB_DB_LIVE:-}" ]; then ulimit -f "${STUB_FSIZE_KB:-131072}"; fi
last="${args[${#args[@]}-1]}"
last="${last%/}"
if [ "$b0" = mv ] && [ -n "${STUB_MV_FAIL_DEST:-}" ] && [ "$last" = "${STUB_MV_FAIL_DEST%/}" ]; then
  echo x >> "$STUB_LOG.mvfail"
  if [ "$(wc -l < "$STUB_LOG.mvfail")" -gt "${STUB_MV_FAIL_SKIP:-0}" ]; then
    echo "mv: cannot move to '$last': STUB-MV-FAIL" >&2
    exit 1
  fi
fi
sig=""
if [ -n "${STUB_SIGNAL_AFTER_CMD:-}" ] && [ "$b0" = "$STUB_SIGNAL_AFTER_CMD" ] &&
  [ "$last" = "${STUB_SIGNAL_AFTER_ARG%/}" ]; then
  sig="${STUB_SIGNAL:-TERM}"
fi
if [ -n "${STUB_SIGNAL_ON_CRED_MV:-}" ] && [ "$b0" = mv ]; then
  case "$last" in */etc/credstore/inbox-secret|*/etc/credstore/inbox-tokens|*/etc/credstore/inbox-nonce-key)
    sig="$STUB_SIGNAL_ON_CRED_MV" ;;
  esac
fi
if [ -n "$sig" ] && [ ! -e "$STUB_LOG.signalled" ]; then
  rc=0
  "${args[@]}" || rc=$?
  : > "$STUB_LOG.signalled"
  kill -s "$sig" "$PPID"
  exit "$rc"
fi
exec "${args[@]}"
