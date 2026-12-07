# Sourced by every stub in this directory (oracle/test/helpers/display-install.ts copies them onto a
# temporary PATH). Same conventions as ../inbox-stubs/_header.sh, for scripts/devnet-display-system.sh.
#
# Each call is recorded to $STUB_LOG as: name \037 cwd \037 argv... \037 \036
__stub_log() {
  { printf '%s\037' "$__STUB_NAME" "$PWD" "$@"; printf '\036'; } >> "$STUB_LOG"
}
# Fault knobs apply only while STUB_FAULT_WHEN_FILE holds STUB_FAULT_WHEN_TEXT (when that is set).
__fault_on() {
  [ -z "${STUB_FAULT_WHEN_FILE:-}" ] && return 0
  grep -qF -- "${STUB_FAULT_WHEN_TEXT:-}" "$STUB_FAULT_WHEN_FILE" 2>/dev/null
}
knob() {
  if __fault_on && [ -n "${!1+x}" ]; then printf '%s' "${!1}"; else printf '%s' "$2"; fi
}
# seq_pick "a,b,c": element number <sleeps of 10 s or more so far in this run>; the last repeats.
seq_pick() {
  local IFS=, n=0 vals
  read -r -a vals <<< "$1"
  [ -f "$STUB_LOG.sleep10" ] && n="$(wc -l < "$STUB_LOG.sleep10")"
  [ "${#vals[@]}" -eq 0 ] && { printf ''; return; }
  [ "$n" -ge "${#vals[@]}" ] && n=$((${#vals[@]} - 1))
  printf '%s' "${vals[$n]}"
}
# Unit states: $STUB_LOG.state.<unit> ("active", "inactive" or "failed"); every unit other than
# pow-display-recorder is "active" and never changes.
unit_base() { local u="${1%.service}"; printf '%s' "$u"; }
rec_state() {
  [ -f "$STUB_LOG.state.pow-display-recorder" ] || printf 'inactive' > "$STUB_LOG.state.pow-display-recorder"
  cat "$STUB_LOG.state.pow-display-recorder"
}
rec_mainpid() {
  if [ "$(rec_state)" = active ]; then seq_pick "$(knob STUB_RECORDER_MAINPID_SEQ 6363)"; else printf 0; fi
}
# The recorder writes the display feed's index.json STUB_RECORDER_INDEX_AFTER_S seconds (default 0;
# "never" = it never does) after it was (re)started. Time is the sum of the stubbed `sleep` calls
# since that start ($STUB_LOG.slept), never the wall clock.
FEED_DIR_SYS="${POW_SYS_ROOT:-}/var/lib/pow-oracle-feed-display"
maybe_write_index() {
  local after slept
  [ "$(rec_state)" = active ] || return 0
  [ -e "$STUB_LOG.index-written" ] && return 0
  after="$(knob STUB_RECORDER_INDEX_AFTER_S 0)"
  [ "$after" = never ] && return 0
  slept=0
  [ -f "$STUB_LOG.slept" ] && slept="$(cat "$STUB_LOG.slept")"
  [ "$slept" -ge "$after" ] || return 0
  [ -d "$FEED_DIR_SYS" ] || return 0
  printf '{"v":1,"display_only":true,"generated_at":"%s","sources":[]}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    > "$FEED_DIR_SYS/index.json"
  : > "$STUB_LOG.index-written"
}
__stub_log "$@"
