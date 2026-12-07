#!/bin/bash
# systemctl for the display installer. pow-display-recorder follows $STUB_LOG.state.pow-display-recorder:
# start/restart/enable --now make it active (or "failed" while STUB_RECORDER_ACTIVE=0), stop/disable --now
# inactive; a (re)start forgets the previous index.json write (see _header.sh maybe_write_index).
# Every other unit is "active" and never changes. show: MainPID (STUB_RECORDER_MAINPID_SEQ, default
# 6363), NRestarts (STUB_RECORDER_NRESTARTS_SEQ, default 0), User=pow-display, DynamicUser=no,
# ProtectHome/PrivateUsers=yes, DropInPaths empty.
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
is_rec() { [ "$(unit_base "$1")" = pow-display-recorder ]; }
start_rec() {
  # STUB_RECORDER_STOP_WRITES=1: the OLD process, while being stopped by a restart, writes one last
  # index.json; the restart then takes ~1.2 s of real time before it returns.
  if [ "$(rec_state)" = active ] && [ "$(knob STUB_RECORDER_STOP_WRITES 0)" = 1 ] && [ -d "$FEED_DIR_SYS" ]; then
    printf '{"v":1,"display_only":true,"generated_at":"%s","sources":[]}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      > "$FEED_DIR_SYS/index.json"
    /bin/sleep 1.2
  fi
  rm -f "$STUB_LOG.index-written" "$STUB_LOG.slept"
  if [ "$(knob STUB_RECORDER_ACTIVE 1)" = 1 ]; then printf active; else printf failed; fi \
    > "$STUB_LOG.state.pow-display-recorder"
  maybe_write_index
}
case "$sub" in
  is-active)
    [ "${#units[@]}" -eq 1 ] || { echo "systemctl stub: is-active needs exactly one unit" >&2; exit 3; }
    if is_rec "${units[0]}"; then [ "$(rec_state)" = active ] && exit 0 || exit 3; fi
    exit 0 ;;
  is-failed)
    if is_rec "${units[0]:-}"; then [ "$(rec_state)" = failed ] && exit 0 || exit 1; fi
    exit 1 ;;
  is-enabled)
    if is_rec "${units[0]:-}"; then [ -f "$STUB_LOG.rec-enabled" ] && { echo enabled; exit 0; }; echo disabled; exit 1; fi
    echo enabled; exit 0 ;;
  show)
    u="${units[${#units[@]}-1]:-}"
    for p in "${props[@]}"; do
      d=""
      if is_rec "$u"; then
        st="$(rec_state)"
        case "$p" in
          MainPID) d="$(rec_mainpid)" ;;
          ActiveState) d="$st" ;;
          SubState) [ "$st" = active ] && d=running || d=dead ;;
          LoadState) d=loaded ;;
          NRestarts) d="$(seq_pick "$(knob STUB_RECORDER_NRESTARTS_SEQ 0)")" ;;
          DropInPaths) d="" ;;
          User) d=pow-display ;;
          DynamicUser) d=no ;;
          ProtectHome|PrivateUsers|NoNewPrivileges) d=yes ;;
          UID|GID) d=997 ;;
        esac
      else
        case "$p" in MainPID) d=4242 ;; ActiveState) d=active ;; SubState) d=running ;; LoadState) d=loaded ;; NRestarts) d=0 ;; esac
      fi
      if [ "$value" = 1 ]; then printf '%s\n' "$d"; else printf '%s=%s\n' "$p" "$d"; fi
    done
    exit 0 ;;
  start|restart|reload-or-restart|try-restart)
    for x in "${units[@]}"; do
      if is_rec "$x"; then
        if [ "$sub" = try-restart ] && [ "$(rec_state)" != active ]; then continue; fi
        start_rec
      fi
    done
    exit 0 ;;
  stop)
    # STUB_RECORDER_STOP_WRITES=quick: the old process writes one last index.json while it is being stopped
    # and `stop` returns at once (the race a "newer than the restart minus slack" check loses).
    for x in "${units[@]}"; do
      if is_rec "$x"; then
        if [ "$(rec_state)" = active ] && [ "$(knob STUB_RECORDER_STOP_WRITES 0)" != 0 ] && [ -d "$FEED_DIR_SYS" ]; then
          printf '{"v":1,"display_only":true,"generated_at":"%s","sources":[]}
' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"             > "$FEED_DIR_SYS/index.json"
          [ "$(knob STUB_RECORDER_STOP_WRITES 0)" = 1 ] && /bin/sleep 1.2
        fi
        printf inactive > "$STUB_LOG.state.pow-display-recorder"
      fi
    done
    exit 0 ;;
  enable)
    for x in "${units[@]}"; do is_rec "$x" && : > "$STUB_LOG.rec-enabled"; done
    if [ "$now" = 1 ]; then for x in "${units[@]}"; do is_rec "$x" && start_rec; done; fi
    exit 0 ;;
  disable)
    for x in "${units[@]}"; do is_rec "$x" && rm -f "$STUB_LOG.rec-enabled"; done
    if [ "$now" = 1 ]; then for x in "${units[@]}"; do is_rec "$x" && printf inactive > "$STUB_LOG.state.pow-display-recorder"; done; fi
    exit 0 ;;
  status)
    for x in "${units[@]}"; do
      if is_rec "$x"; then
        st="$(rec_state)"
        printf '* pow-display-recorder.service - pow.markets display recorder\n     Active: %s\n' "$st"
        [ "$st" = active ] || exit 3
      fi
    done
    exit 0 ;;
  reset-failed)
    for x in "${units[@]}"; do
      is_rec "$x" && [ "$(rec_state)" = failed ] && printf inactive > "$STUB_LOG.state.pow-display-recorder"
    done
    exit 0 ;;
  *) exit 0 ;;
esac
