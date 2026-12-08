#!/bin/bash
# systemctl for the oracle installer (docs/oracle.md §19.5). Models a systemd 259 host (see _header.sh):
#
# State: $STUB_LOG.state.<key> ("active", "inactive" or "failed") for the twelve oracle units
# (key = signer_<i>, key_<i>, signersock_<i>, keysock_<i>); every other unit (pow-keeper, ...) is "active" and
# never changes. A unit is known only after a daemon-reload saw its (template) file under
# $POW_SYS_ROOT/etc/systemd/system ("Unit ... not found.", exit 5, otherwise).
#
# start/restart/enable --now of a service: its socket starts too (Requires=/activation); a start is counted
# (MainPID = base + 1000 * starts unless STUB_MAINPID_SEQ_<key>); `start` returns 0 (Type=simple) and the unit
# becomes "failed" when, as in real life: the EnvironmentFile is missing, a LoadCredential is not in the credstore,
# the ExecStart files are missing, a SupplementaryGroups group does not exist, STUB_ACTIVE_<key>=0, or (key holder)
# the credential's public key is not KEYD_PUBKEY_HEX of its env file (exit 2, no restart). Active units get
# /run/credentials/<unit>/<id> and their StateDirectory under /var/lib/private (+ symlink). The checker writes
# health.json as _header.sh maybe_write_health says.
# A socket start needs its SocketGroup to exist (else "failed", exit 1); a missing parent directory is created
# 0755 root:root (as systemd does); the socket file is a real AF_UNIX socket with SocketMode
# (STUB_SOCKET_MODE_<i> overrides the checker socket's mode) and owner root:<SocketGroup>.
# stop: STUB_SIGNER_STOP_WRITES=1: a checker being stopped writes one last health.json, and stop takes ~1.2 s.
# Stopping a key-holder socket stops its service (Requires=).
#
# show: MainPID, NRestarts (STUB_NRESTARTS_SEQ_<key>, default 0), ActiveState, SubState, LoadState, Result,
# DropInPaths (real *.d/*.conf files), FragmentPath, and every unit-file setting read from the INSTALLED file
# (%i expanded; booleans default "no"; LimitCORE "infinity" unless set). LoadCredential prints
# "[unprintable]", exactly as systemd 259 does. cat: the installed file(s), as systemctl cat prints them.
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
    -p|-n|-t|-H|-M|--property|--lines|--type|--state|-o|--output|--signal|-s) skip=1 ;;
    --property=*) IFS=, read -r -a ps <<< "${a#--property=}"; props+=("${ps[@]}") ;;
    --value) value=1 ;;
    --now) now=1 ;;
    -*) ;;
    *) if [ -z "$sub" ]; then sub="$a"; else units+=("$a"); fi ;;
  esac
done
ALL_ORACLE=()
for i in a b c; do
  ALL_ORACLE+=("pow-oracle-key@$i.socket" "pow-oracle-signer@$i.socket" "pow-oracle-key@$i.service" "pow-oracle-signer@$i.service")
done
expanded=()
for u in ${units[@]+"${units[@]}"}; do
  if [[ $u == *[\*\?\[]* ]]; then
    for x in "${ALL_ORACLE[@]}"; do
      # shellcheck disable=SC2053
      [[ $x == $u || ${x%.service} == $u ]] && expanded+=("$x")
    done
  else
    expanded+=("$(norm_unit "$u")")
  fi
done
units=(${expanded[@]+"${expanded[@]}"})

not_found() { echo "Failed to $sub $1: Unit $1 not found." >&2; exit 5; }

fail_unit() { # fail_unit <unit> <why>
  set_state "$1" failed
  echo "$1: $2" >> "$STUB_LOG.failures"
}

start_socket() {
  local u="$1" ls grp mode dir i
  is_oracle "$u" || return 0
  loaded "$u" || not_found "$u"
  [ "$(u_state "$u")" = active ] && return 0
  i="$(inst_of "$u")"
  ls="$(unit_prop "$u" ListenStream)"; grp="$(unit_prop "$u" SocketGroup)"; mode="$(unit_prop "$u" SocketMode)"
  [ -n "$mode" ] || mode=0666
  case "$(ukey "$u")" in signersock_*) mode="$(knob "STUB_SOCKET_MODE_$i" "$mode")" ;; esac
  if [ -n "$grp" ] && ! group_exists "$grp"; then
    fail_unit "$u" "Failed to resolve group $grp"
    echo "Job for $u failed. See \"systemctl status $u\" and \"journalctl -xeu $u\" for details." >&2
    return 1
  fi
  dir="$(dirname "$ls")"
  if [ ! -d "$SYS$dir" ]; then
    mkdir -p "$SYS$dir"; chmod 755 "$SYS$dir"; record_owner "$SYS$dir" "root:root"
  fi
  rm -f "$SYS$ls"
  "${STUB_NODE:-node}" -e 'const s=require("node:net").createServer();s.listen(process.argv[1],()=>process.exit(0))' "$SYS$ls" ||
    { fail_unit "$u" "cannot bind"; return 1; }
  chmod "$mode" "$SYS$ls"
  record_owner "$SYS$ls" "root:${grp:-root}"
  set_state "$u" active
}

key_pub_hex() { # hex public key of a 64-int JSON key file (derived from the seed), or ""
  "${STUB_NODE:-node}" -e '
    const fs=require("node:fs"),c=require("node:crypto");
    try{const a=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
      if(!Array.isArray(a)||a.length!==64)process.exit(0);
      const der=Buffer.concat([Buffer.from("302e020100300506032b657004220420","hex"),Buffer.from(a.slice(0,32))]);
      const pub=c.createPublicKey(c.createPrivateKey({key:der,format:"der",type:"pkcs8"})).export({format:"der",type:"spki"});
      process.stdout.write(pub.subarray(-32).toString("hex"));}catch{}' "$1"
}

start_service() {
  local u="$1" k i envf cred w exec1 exec2 grp sd want got
  is_oracle "$u" || return 0
  loaded "$u" || not_found "$u"
  k="$(ukey "$u")"; i="$(inst_of "$u")"
  case "$k" in key_*) start_socket "pow-oracle-key@$i.socket" || { fail_unit "$u" "dependency failed"; echo "A dependency job for $u failed." >&2; return 1; } ;; esac
  [ "$(u_state "$u")" = active ] && return 0
  echo x >> "$STUB_LOG.starts.$k"
  rm -f "$STUB_LOG.pid.$k"
  if [[ $k == signer_* ]]; then rm -f "$STUB_LOG.health-written.$i" "$STUB_LOG.slept.$i"; fi
  envf="$(unit_prop "$u" EnvironmentFile)"; envf="${envf#-}"
  if [ -n "$envf" ] && [ ! -f "$SYS$envf" ]; then fail_unit "$u" "Failed to load environment files: $envf"; return 0; fi
  while IFS= read -r cred; do
    [ -n "$cred" ] || continue
    [ -f "$SYS/etc/credstore/${cred%%:*}" ] || { fail_unit "$u" "Failed to set up credentials: ${cred%%:*} (243/CREDENTIALS)"; return 0; }
  done < <(unit_props_all "$u" LoadCredential)
  read -r exec1 exec2 _ <<< "$(unit_prop "$u" ExecStart)"
  [ -x "$SYS$exec1" ] || { fail_unit "$u" "Failed to execute $exec1 (203/EXEC)"; return 0; }
  [ -z "$exec2" ] || [ -f "$SYS$exec2" ] || { fail_unit "$u" "Cannot find module $exec2 (exit 1)"; return 0; }
  for grp in $(unit_prop "$u" SupplementaryGroups); do
    group_exists "$grp" || { fail_unit "$u" "Failed to determine supplementary groups (216/GROUP)"; return 0; }
  done
  [ "$(knob "STUB_ACTIVE_$k" 1)" = 1 ] || { fail_unit "$u" "main process exited, code=exited, status=1"; return 0; }
  if [[ $k == key_* ]]; then
    want="$(grep -E '^KEYD_PUBKEY_HEX=' "$SYS$envf" 2>/dev/null | tail -n1 | cut -d= -f2-)"
    got="$(key_pub_hex "$SYS/etc/credstore/oracle-signer-$i-key")"
    if [ -z "$got" ] || [ "$got" != "$want" ]; then fail_unit "$u" "keyd_refused key (exit 2)"; return 0; fi
  fi
  set_state "$u" active
  u_mainpid "$u" > "$STUB_LOG.pid.$k"
  mkdir -p "$SYS/run/credentials/$u"
  while IFS= read -r cred; do
    [ -n "$cred" ] && cp "$SYS/etc/credstore/${cred%%:*}" "$SYS/run/credentials/$u/${cred%%:*}"
  done < <(unit_props_all "$u" LoadCredential)
  for sd in $(unit_prop "$u" StateDirectory); do
    if [ ! -d "$SYS/var/lib/private/$sd" ]; then mkdir -p "$SYS/var/lib/private/$sd"; chmod 700 "$SYS/var/lib/private/$sd"; fi
    ln -sfn "private/$sd" "$SYS/var/lib/$sd"
  done
  if [[ $k == key_* ]]; then
    [ -e "$SYS/var/lib/private/pow-oracle-key-$i/sign.sqlite" ] || printf 'SQLite format 3\0fresh %s\n' "$i" > "$SYS/var/lib/private/pow-oracle-key-$i/sign.sqlite"
    [ -e "$SYS/var/lib/private/pow-oracle-key-$i-hwm/hwm.json" ] || printf '{"seq":0,"last_alive_s":%s}\n' "$(date +%s)" > "$SYS/var/lib/private/pow-oracle-key-$i-hwm/hwm.json"
  fi
  maybe_write_health
}

stop_unit() {
  local u="$1" k i
  is_oracle "$u" || return 0
  loaded "$u" || not_found "$u"
  k="$(ukey "$u")"; i="$(inst_of "$u")"
  if [[ $k == signer_* ]] && [ "$(u_state "$u")" = active ] && [ "$(knob STUB_SIGNER_STOP_WRITES 0)" = 1 ]; then
    write_health "$i"
    /bin/sleep 1.2
  fi
  [[ $k == keysock_* ]] && stop_unit "pow-oracle-key@$i.service"
  # A failed unit stays "failed" after stop (until reset-failed or a start), as in systemd.
  [ "$(u_state "$u")" = active ] && set_state "$u" inactive
  rm -rf "$SYS/run/credentials/$u" "$STUB_LOG.pid.$k"
  return 0
}
start_any() { case "$1" in *.socket) start_socket "$1" ;; *) start_service "$1" ;; esac; }

show_prop() { # show_prop <unit> <Prop>
  local u="$1" p="$2" k d="" f st
  k="$(ukey "$u")"; st="$(u_state "$u")"
  case "$p" in
    MainPID) if [ "$k" = keeper ] || [ "$k" = other ]; then d=4242; elif [ "$st" = active ]; then d="$(u_mainpid "$u")"; else d=0; fi ;;
    ActiveState) d="$st" ;;
    SubState) case "$st" in active) [[ $u == *.socket ]] && d=listening || d=running ;; failed) d=failed ;; activating) d=auto-restart ;; *) d=dead ;; esac ;;
    LoadState)
      if is_oracle "$u"; then loaded "$u" && d=loaded || d=not-found; elif [ -f "$(unit_file "$u")" ]; then d=loaded; else d=not-found; fi
      # STUB_LOADSTATE_<key>=bad-setting|masked|error|...: what systemd says instead
      d="$(knob "STUB_LOADSTATE_$k" "$d")" ;;
    Result) [ "$st" = failed ] && d=exit-code || d=success ;;
    NRestarts) if is_oracle "$u"; then d="$(seq_pick "$(knob "STUB_NRESTARTS_SEQ_$k" 0)")"; else d=0; fi ;;
    DropInPaths)
      local tmpl="${u%%@*}@.${u##*.}" list=()
      for f in "$SYS/etc/systemd/system/$u.d/"*.conf "$SYS/etc/systemd/system/$tmpl.d/"*.conf; do
        [ -f "$f" ] && list+=("${f#"$SYS"}")
      done
      d="${list[*]:-}" ;;
    FragmentPath) f="$(unit_file "$u")"; [ -f "$f" ] && d="${f#"$SYS"}" ;;
    LoadCredential|LoadCredentialEncrypted|SetCredential|ImportCredential)
      [ -n "$(unit_prop "$u" "$p")" ] && d="[unprintable]" ;;
    LimitCORE|LimitCORESoft) d="$(unit_prop "$u" LimitCORE)"; [ -n "$d" ] || d=infinity ;;
    DynamicUser|PrivateUsers|ProtectClock|PrivateNetwork|NoNewPrivileges|PrivateTmp|PrivateDevices|PrivateIPC|ProtectKernelTunables|ProtectKernelModules|ProtectControlGroups|RestrictSUIDSGID|RestrictRealtime|LockPersonality|ProtectHostname|ProtectKernelLogs|RemainAfterExit)
      d="$(unit_prop "$u" "$p")"; [ -n "$d" ] || d=no ;;
    SupplementaryGroups|StateDirectory|IPAddressDeny|IPAddressAllow|RestrictAddressFamilies|TemporaryFileSystem|BindReadOnlyPaths|Environment)
      d="$(unit_props_all "$u" "$p" | tr '\n' ' ' | sed 's/ $//')" ;;
    Listen) d="$(unit_prop "$u" ListenStream)"; [ -n "$d" ] && d="$d (Stream)" ;;
    *) d="$(unit_prop "$u" "$p")" ;;
  esac
  if [ "$value" = 1 ]; then printf '%s\n' "$d"; else printf '%s=%s\n' "$p" "$d"; fi
}

rc=0
case "$sub" in
  daemon-reload)
    : > "$STUB_LOG.loaded"
    for f in "$SYS/etc/systemd/system/"*; do [ -f "$f" ] && printf '%s\n' "$f" >> "$STUB_LOG.loaded"; done
    exit 0 ;;
  is-active)
    [ "${#units[@]}" -ge 1 ] || { echo "Too few arguments." >&2; exit 1; }
    for u in "${units[@]}"; do
      st="$(u_state "$u")"; echo "$st"
      [ "$st" = active ] || rc=3
    done
    exit "$rc" ;;
  is-failed)
    for u in "${units[@]}"; do [ "$(u_state "$u")" = failed ] && { echo failed; exit 0; }; done
    exit 1 ;;
  is-enabled)
    for u in "${units[@]}"; do
      if is_oracle "$u" && [ ! -e "$STUB_LOG.enabled.$(ukey "$u")" ]; then echo disabled; rc=1; else echo enabled; fi
    done
    exit "$rc" ;;
  show)
    # STUB_SHOW_FAIL=<unit>: `systemctl show` of that unit fails with no output
    for u in "${units[@]}"; do
      [ "$u" = "$(norm_unit "$(knob STUB_SHOW_FAIL none)")" ] && exit 1
    done
    [ "${#props[@]}" -gt 0 ] || props=(Id ActiveState SubState MainPID NRestarts LoadState)
    n=0
    for u in "${units[@]}"; do
      [ "$n" -gt 0 ] && [ "$value" = 0 ] && echo
      n=$((n + 1))
      for p in "${props[@]}"; do
        if [ "$p" = Id ]; then [ "$value" = 1 ] && echo "$u" || echo "Id=$u"; else show_prop "$u" "$p"; fi
      done
    done
    exit 0 ;;
  cat)
    # STUB_CAT_FAIL=<unit>: `systemctl cat` of that unit fails (rc 1, no output)
    for u in "${units[@]}"; do
      [ "$u" = "$(norm_unit "$(knob STUB_CAT_FAIL none)")" ] && exit 1
    done
    for u in "${units[@]}"; do
      f="$(unit_file "$u")"
      [ -f "$f" ] || { echo "No files found for $u." >&2; exit 1; }
      echo "# ${f#"$SYS"}"; cat "$f"
      tmpl="${u%%@*}@.${u##*.}"
      for d in "$SYS/etc/systemd/system/$u.d/"*.conf "$SYS/etc/systemd/system/$tmpl.d/"*.conf; do
        [ -f "$d" ] && { echo; echo "# ${d#"$SYS"}"; cat "$d"; }
      done
    done
    exit 0 ;;
  start|restart|reload-or-restart|try-restart|reload)
    # STUB_KEEPER_RESTART_EXIT=<n>: a (re)start of pow-keeper.service fails with exit <n>.
    for u in "${units[@]}"; do
      if [ "$(ukey "$u")" = keeper ] && [ -n "${STUB_KEEPER_RESTART_EXIT:-}" ]; then
        echo "Job for pow-keeper.service failed because the control process exited with error code." >&2
        exit "$(knob STUB_KEEPER_RESTART_EXIT 1)"
      fi
    done
    for u in "${units[@]}"; do
      if [ "$sub" = try-restart ] && [ "$(u_state "$u")" != active ]; then continue; fi
      if [ "$sub" != start ]; then stop_unit "$u"; fi
      start_any "$u" || rc=1
    done
    exit "$rc" ;;
  stop)
    for u in "${units[@]}"; do stop_unit "$u"; done
    exit 0 ;;
  kill) exit 0 ;;
  enable|reenable)
    for u in "${units[@]}"; do
      is_oracle "$u" || continue
      [ -f "$(unit_file "$u")" ] || { echo "Failed to enable unit: Unit file $u does not exist." >&2; exit 1; }
      : > "$STUB_LOG.enabled.$(ukey "$u")"
    done
    if [ "$now" = 1 ]; then for u in "${units[@]}"; do start_any "$u" || rc=1; done; fi
    exit "$rc" ;;
  disable)
    for u in "${units[@]}"; do is_oracle "$u" && rm -f "$STUB_LOG.enabled.$(ukey "$u")"; done
    if [ "$now" = 1 ]; then for u in "${units[@]}"; do stop_unit "$u"; done; fi
    exit 0 ;;
  status)
    for u in "${units[@]}"; do
      st="$(u_state "$u")"
      printf '%s %s - pow.markets\n     Loaded: loaded\n     Active: %s\n' "$([ "$st" = active ] && echo '*' || echo 'x')" "$u" "$st"
      [ "$st" = active ] || rc=3
    done
    exit "$rc" ;;
  reset-failed)
    for u in "${units[@]}"; do [ "$(u_state "$u")" = failed ] && set_state "$u" inactive; done
    exit 0 ;;
  list-units|list-sockets|list-unit-files)
    for u in "${ALL_ORACLE[@]}"; do
      loaded "$u" && printf '%s loaded %s\n' "$u" "$(u_state "$u")"
    done
    exit 0 ;;
  *) exit 0 ;;
esac
