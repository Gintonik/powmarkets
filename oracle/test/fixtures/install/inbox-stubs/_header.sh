# Sourced by every stub in this directory (oracle/test/helpers/inbox-install.ts copies them onto a
# temporary PATH as `sudo`, `systemctl`, ...). Never run on a real system path: see sudo.sh.
#
# Each call is recorded to $STUB_LOG as: name \037 cwd \037 argv... \037 \036
# (the format services/common/test/helpers/fake-repo.ts parseCalls() reads).
__stub_log() {
  { printf '%s\037' "$__STUB_NAME" "$PWD" "$@"; printf '\036'; } >> "$STUB_LOG"
}
# Fault knobs apply only while STUB_FAULT_WHEN_FILE holds STUB_FAULT_WHEN_TEXT (when that is set).
__fault_on() {
  [ -z "${STUB_FAULT_WHEN_FILE:-}" ] && return 0
  grep -qF -- "${STUB_FAULT_WHEN_TEXT:-}" "$STUB_FAULT_WHEN_FILE" 2>/dev/null
}
# knob NAME DEFAULT: the value of $NAME while the fault condition holds, else DEFAULT.
knob() {
  if __fault_on && [ -n "${!1+x}" ]; then printf '%s' "${!1}"; else printf '%s' "$2"; fi
}
# seq_pick "a,b,c": element number <sleeps of 10 s or more so far in this run>; the last repeats.
# (The installer's health check polls, sleeps 10 s, polls again: "5353,5454" changes between polls.)
seq_pick() {
  local IFS=, n=0 vals
  read -r -a vals <<< "$1"
  [ -f "$STUB_LOG.sleep10" ] && n="$(wc -l < "$STUB_LOG.sleep10")"
  [ "${#vals[@]}" -eq 0 ] && { printf ''; return; }
  [ "$n" -ge "${#vals[@]}" ] && n=$((${#vals[@]} - 1))
  printf '%s' "${vals[$n]}"
}
# The pow-inbox unit state ("active" or "inactive"), changed by systemctl start/stop/restart.
inbox_state() {
  [ -f "$STUB_LOG.inbox-state" ] || printf 'inactive' > "$STUB_LOG.inbox-state"
  cat "$STUB_LOG.inbox-state"
}
# pow-inbox's MainPID: 0 while inactive, else STUB_INBOX_MAINPID_SEQ (default 5353).
inbox_mainpid() {
  if [ "$(inbox_state)" = active ]; then seq_pick "$(knob STUB_INBOX_MAINPID_SEQ 5353)"; else printf 0; fi
}
__stub_log "$@"
