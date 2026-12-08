# Sourced by every stub in this directory (oracle/test/helpers/oracle-install.ts copies them onto a temporary
# PATH). Same conventions as ../display-stubs/_header.sh, for scripts/devnet-oracle-system.sh (docs/oracle.md
# §19.5, with the §19.7b rulings 15, 17 and 18).
#
# Each call is recorded to $STUB_LOG as: name \037 cwd \037 argv... \037 \036
#
# The fake host is modelled on a real systemd 259 host, because earlier installers had bugs that slipped
# through unrealistic stubs:
#   - `systemctl show -p LoadCredential` prints `LoadCredential=[unprintable]` (as systemd 259 really does);
#   - a unit starts only after a daemon-reload saw its (template) file; a socket needs its SocketGroup to exist;
#   - Type=simple: `systemctl start` returns 0 even when the process then fails (bad credential, missing
#     EnvironmentFile, wrong key): the unit then shows "failed";
#   - every new process has a new MainPID; DynamicUser state lives in /var/lib/private/<name> with a symlink
#     /var/lib/<name> -> private/<name>; credentials appear in /run/credentials/<unit>/;
#   - the key holder exits 2 when its credential's public key is not KEYD_PUBKEY_HEX (RestartPreventExitStatus=2).
__stub_log() {
  { printf '%s\037' "$__STUB_NAME" "$PWD" "$@"; printf '\036'; } >> "$STUB_LOG"
}
SYS="${POW_SYS_ROOT:-}"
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
record_owner() { # record_owner <path> <owner> <R?>
  local p="$1"
  case "$p" in /*) ;; *) p="$PWD/$p" ;; esac
  printf '%s\t%s\t%s\n' "$p" "$2" "${3:-}" >> "$STUB_LOG.owners"
}
# owner_of <abs path>: the last recorded owner covering it, else root:root.
owner_of() {
  local abs="$1" o="root:root" path who rec norm
  [ -f "$STUB_LOG.owners" ] || { printf '%s' "$o"; return; }
  while IFS=$'\t' read -r path who rec; do
    [ -n "$path" ] && [ -n "$who" ] || continue
    norm="${path%/}"
    if [ "$norm" = "$abs" ] || { [ "$rec" = R ] && [[ $abs == "$norm"/* ]]; }; then o="$who"; fi
  done < "$STUB_LOG.owners"
  printf '%s' "$o"
}
group_exists() { # created through systemd-sysusers, or a real group of this host
  grep -qx -- "$1" "$STUB_LOG.groups" 2>/dev/null && return 0
  /usr/bin/getent group "$1" > /dev/null 2>&1
}

# ---------------------------------------------------------------- units
# Instances: pow-oracle-signer@<i>.service|.socket, pow-oracle-key@<i>.service|.socket (i = a|b|c).
# Knob key of a unit: signer_a, key_b, signersock_c, keysock_a, keeper.
norm_unit() { # adds .service when there is no suffix
  case "$1" in *.service|*.socket|*.timer|*.target|*.mount|*.path|*.slice|*.scope) printf '%s' "$1" ;; *) printf '%s.service' "$1" ;; esac
}
ukey() {
  local u; u="$(norm_unit "$1")"
  case "$u" in
    pow-oracle-signer@?.service) printf 'signer_%s' "${u:18:1}" ;;
    pow-oracle-key@?.service) printf 'key_%s' "${u:15:1}" ;;
    pow-oracle-signer@?.socket) printf 'signersock_%s' "${u:18:1}" ;;
    pow-oracle-key@?.socket) printf 'keysock_%s' "${u:15:1}" ;;
    pow-keeper.service) printf 'keeper' ;;
    *) printf 'other' ;;
  esac
}
is_oracle() { [[ $(ukey "$1") =~ ^(signer|key|signersock|keysock)_[abc]$ ]]; }
inst_of() { local k; k="$(ukey "$1")"; printf '%s' "${k##*_}"; }
idx_of() { case "$1" in a) printf 0 ;; b) printf 1 ;; c) printf 2 ;; esac; }
# The installed (template) unit file of a unit.
unit_file() {
  local u; u="$(norm_unit "$1")"
  case "$u" in
    *@?.service|*@?.socket) printf '%s/etc/systemd/system/%s@.%s' "$SYS" "${u%%@*}" "${u##*.}" ;;
    *) printf '%s/etc/systemd/system/%s' "$SYS" "$u" ;;
  esac
}
loaded() { # a daemon-reload saw the unit's file
  local f; f="$(unit_file "$1")"
  grep -qxF -- "$f" "$STUB_LOG.loaded" 2>/dev/null
}
u_state() {
  local k; k="$(ukey "$1")"
  if [ "$k" = keeper ]; then
    # active, unless a test wrote a state for it (deactivating, reloading, ...)
    local kf="$STUB_LOG.state.other.pow-keeper.service"
    if [ -f "$kf" ]; then cat "$kf"; else printf active; fi
    return
  fi
  if [ "$k" = other ]; then
    # a unit of another system: an explicit state file, else active when its unit file is installed, else inactive
    local f; f="$STUB_LOG.state.other.$(norm_unit "$1")"
    if [ -f "$f" ]; then cat "$f"; elif [ -f "$(unit_file "$1")" ]; then printf active; else printf inactive; fi
    return
  fi
  [ -f "$STUB_LOG.state.$k" ] && cat "$STUB_LOG.state.$k" || printf inactive
}
set_state() { printf '%s' "$2" > "$STUB_LOG.state.$(ukey "$1")"; }
starts_of() { local k; k="$(ukey "$1")"; [ -f "$STUB_LOG.starts.$k" ] && wc -l < "$STUB_LOG.starts.$k" || echo 0; }
base_pid() {
  case "$(ukey "$1")" in
    signer_a) echo 7001 ;; signer_b) echo 7002 ;; signer_c) echo 7003 ;;
    key_a) echo 7101 ;; key_b) echo 7102 ;; key_c) echo 7103 ;;
    keeper) echo 4242 ;; *) echo 4343 ;;
  esac
}
u_mainpid() {
  local k sq; k="$(ukey "$1")"
  [ "$(u_state "$1")" = active ] || { printf 0; return; }
  # STUB_MAINPID_FLAP_<key>=1: a crash loop: every MainPID query sees a new process.
  if [ "$(knob "STUB_MAINPID_FLAP_$k" 0)" = 1 ]; then
    echo x >> "$STUB_LOG.flap.$k"
    echo $(( $(base_pid "$1") + 500 + $(wc -l < "$STUB_LOG.flap.$k") )); return
  fi
  sq="STUB_MAINPID_SEQ_$k"
  if [ -n "${!sq:-}" ]; then seq_pick "$(knob "$sq" "")"; return; fi
  echo $(( $(base_pid "$1") + 1000 * $(starts_of "$1") ))
}
# unit_prop <unit> <Key>: the last Key= value in the installed unit file ("" if none); %i expanded.
unit_prop() {
  local f i v=""; f="$(unit_file "$1")"; i="$(inst_of "$1")"
  [ -f "$f" ] || { printf ''; return; }
  v="$(grep -E "^[[:space:]]*$2=" "$f" | tail -n1 | sed -E "s/^[[:space:]]*$2=//")"
  printf '%s' "${v//%i/$i}"
}
unit_props_all() { # every Key= value, one per line, %i expanded
  local f i; f="$(unit_file "$1")"; i="$(inst_of "$1")"
  [ -f "$f" ] || return 0
  grep -E "^[[:space:]]*$2=" "$f" | sed -E "s/^[[:space:]]*$2=//; s/%i/$i/g"
}

# ---------------------------------------------------------------- the checker's health file
HEALTH_DIR() { printf '%s/var/lib/private/pow-oracle-signer-%s' "$SYS" "$1"; }
# The base58 public key of config.oracleSigners[i] in the INSTALLED release.
config_signer() {
  local cfg="$SYS/opt/pow-oracle/config/devnet.json"
  [ -f "$cfg" ] || { printf ''; return; }
  python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["oracleSigners"].split(",")[int(sys.argv[2])])' "$cfg" "$(idx_of "$1")"
}
write_health() { # write_health <i>
  local i="$1" d pk skew ok
  d="$(HEALTH_DIR "$i")"
  mkdir -p "$d"; chmod 700 "$d"
  ln -sfn "private/pow-oracle-signer-$i" "$SYS/var/lib/pow-oracle-signer-$i"
  pk="$(knob "STUB_HEALTH_PUBKEY_$i" "$(config_signer "$i")")"
  skew="$(knob "STUB_HEALTH_SKEW_$i" 2)"
  ok=true; [ "$(u_state "pow-oracle-key@$i.service")" = active ] || ok=false
  printf '{"index":"%s","pubkey":"%s","build":"stub-build","ok":%s,"sources_ok":3,"sources_failing":0,"last_scan_chain_s":"%s","clock_skew_s":%s,"markets":[{"market_id":"7","status":"Trading","observation":{"outcome":1,"value_mm":412,"observed_until":"1765177200","raw_data_hash":"%s"},"reason":null}]}\n' \
    "$i" "$pk" "$ok" "$(date +%s)" "$skew" "$(printf 'e%.0s' {1..64})" > "$d/.health.json.tmp"
  chmod 600 "$d/.health.json.tmp"
  mv -f "$d/.health.json.tmp" "$d/health.json"
}
# The checker writes health.json once per start, STUB_HEALTH_AFTER_S_<i> seconds (default 0; "never")
# after it started. Time is the sum of the stubbed `sleep` calls since that start, never the wall clock.
maybe_write_health() {
  local i after slept
  for i in a b c; do
    [ "$(u_state "pow-oracle-signer@$i.service")" = active ] || continue
    [ -e "$STUB_LOG.health-written.$i" ] && continue
    after="$(knob "STUB_HEALTH_AFTER_S_$i" 0)"
    [ "$after" = never ] && continue
    slept=0; [ -f "$STUB_LOG.slept.$i" ] && slept="$(cat "$STUB_LOG.slept.$i")"
    [ "$slept" -ge "$after" ] || continue
    write_health "$i"
    : > "$STUB_LOG.health-written.$i"
  done
}
__stub_log "$@"
