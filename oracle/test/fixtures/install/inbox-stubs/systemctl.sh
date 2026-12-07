#!/bin/bash
# systemctl: pow-inbox follows a state file ($STUB_LOG.inbox-state, initially inactive) that
# start/restart/enable --now make active and stop/disable --now make inactive. Every other unit is
# "active" and untouched. show answers per property: MainPID (_header.sh inbox_mainpid) and NRestarts
# follow STUB_INBOX_MAINPID_SEQ / STUB_INBOX_NRESTARTS_SEQ ("a,b": a before the 10 s sleep, b after);
# StateDirectory is pow-inbox once the unit file is installed.
__STUB_NAME=systemctl
. "$(dirname "$0")/_header.sh"
sub=""; skip=0; units=(); props=(); value=0; now=0; prev=""
for a in "$@"; do
  if [ "$skip" = 1 ]; then
    skip=0
    case "$prev" in -p|-P|--property) IFS=, read -r -a ps <<< "$a"; props+=("${ps[@]}") ;; esac
    continue
  fi
  prev="$a"
  case "$a" in
    -P) skip=1; value=1 ;;
    -p|-n|-t|-H|-M|--property|--lines|--type) skip=1 ;;
    --property=*) IFS=, read -r -a ps <<< "${a#--property=}"; props+=("${ps[@]}") ;;
    --value) value=1 ;;
    --now) now=1 ;;
    -*) ;;
    *) if [ -z "$sub" ]; then sub="$a"; else units+=("$a"); fi ;;
  esac
done
is_inbox() { case "$1" in pow-inbox|pow-inbox.service) return 0 ;; *) return 1 ;; esac; }
set_inbox() {
  local x
  for x in "${units[@]}"; do is_inbox "$x" && printf '%s' "$1" > "$STUB_LOG.inbox-state"; done
  return 0
}
case "$sub" in
  is-active)
    [ "${#units[@]}" -eq 1 ] || { echo "systemctl stub: is-active needs exactly one unit" >&2; exit 3; }
    if is_inbox "${units[0]}"; then [ "$(inbox_state)" = active ] && exit 0 || exit 3; fi
    exit 0 ;;
  is-enabled)
    if is_inbox "${units[0]:-}"; then [ -f "$STUB_LOG.inbox-enabled" ] && { echo enabled; exit 0; }; echo disabled; exit 1; fi
    echo enabled; exit 0 ;;
  show)
    u="${units[${#units[@]}-1]:-}"
    for p in "${props[@]}"; do
      d=""
      if is_inbox "$u"; then
        st="$(inbox_state)"
        case "$p" in
          MainPID) d="$(inbox_mainpid)" ;;
          ActiveState) d="$st" ;;
          SubState) [ "$st" = active ] && d=running || d=dead ;;
          LoadState) d=loaded ;;
          UnitFileState) [ -f "$STUB_LOG.inbox-enabled" ] && d=enabled || d=disabled ;;
          NRestarts) d="$(seq_pick "$(knob STUB_INBOX_NRESTARTS_SEQ 0)")" ;;
          DropInPaths) d="" ;;
          # StateDirectory= as in the installed unit (the real one: /var/lib/private/pow-inbox behind
          # the /var/lib/pow-inbox link); empty while no unit is installed, as for a not-found unit.
          StateDirectory) [ -f "${POW_SYS_ROOT:-}/etc/systemd/system/pow-inbox.service" ] && d=pow-inbox ;;
          ProtectHome|DynamicUser|PrivateUsers|NoNewPrivileges) d=yes ;;
          UID|GID) d=61003 ;;
        esac
      else
        case "$p" in
          MainPID) d=4242 ;; ActiveState) d=active ;; SubState) d=running ;; LoadState) d=loaded ;;
          NRestarts) d=0 ;; ProtectHome|DynamicUser|PrivateUsers) d=yes ;;
        esac
      fi
      if [ "$value" = 1 ]; then printf '%s\n' "$d"; else printf '%s=%s\n' "$p" "$d"; fi
    done
    exit 0 ;;
  start|restart|reload-or-restart)
    set_inbox active; exit "$(knob STUB_SYSTEMCTL_EXIT 0)" ;;
  try-restart|reload-or-try-restart|condrestart)
    exit "$(knob STUB_SYSTEMCTL_EXIT 0)" ;;
  stop)
    set_inbox inactive; exit 0 ;;
  enable)
    for x in "${units[@]}"; do is_inbox "$x" && : > "$STUB_LOG.inbox-enabled"; done
    [ "$now" = 1 ] && set_inbox active
    exit "$(knob STUB_SYSTEMCTL_EXIT 0)" ;;
  disable)
    for x in "${units[@]}"; do is_inbox "$x" && rm -f "$STUB_LOG.inbox-enabled"; done
    [ "$now" = 1 ] && set_inbox inactive
    exit 0 ;;
  status)
    for x in "${units[@]}"; do
      if is_inbox "$x"; then
        st="$(inbox_state)"
        printf '* pow-inbox.service - pow.markets PowScout inbox (devnet)\n     Active: %s\n' "$st"
        [ "$st" = active ] || exit 3
      fi
    done
    exit 0 ;;
  *) exit 0 ;;
esac
