#!/usr/bin/env bash
# Install / update the keeper and faucet as hardened SYSTEM services (each its own DynamicUser,
# no access to /home). Operator only, after approval. Uses sudo.
# Spec: docs/services.md §5, services/REVIEW-3-DECISIONS.md F1–F11 and G1–G14.
#
#   check     sandbox probe: a throwaway unit with each service's hardening block must be able to
#             read /etc/os-release but must not see $HOME (the faucet must not read keeper.env)
#   install [--observation none|signers [--unit-only]]
#             stage a release (allowlist + production dependencies) as the user, scan it, copy it
#             root-owned to /opt/pow-markets.new, probe, write /etc/pow-markets/*.env,
#             /etc/credstore and the units, swap, enable + restart, check health; roll back if
#             unhealthy or interrupted
#             --observation signers (docs/oracle.md §19.3, called by devnet-oracle-system.sh switch-keeper) renders the
#             keeper unit with the signer additions (no drop-in) and needs the one-shot /run/pow-oracle/switch-keeper.ok
#             that only `devnet-oracle-system.sh switch-keeper --to signers --confirm` writes (after all its checks);
#             without --observation the installed keeper mode is kept. `--observation none --unit-only` only re-renders
#             the keeper unit (KEEPER_OBSERVATION_SOURCE=none), reloads and restarts the keeper: no build, no keys
#   status    unit state, recent logs, faucet /health (display only)
#   stop      stop both
#
# Keys and SOL top-ups are still done with scripts/devnet-services.sh keys|fund.
#
# POW_SYS_ROOT (tests only, default empty, needs POW_TEST_ALLOW_SYS_ROOT=1 in the environment) is
# prefixed to every system path written or checked.
set -euo pipefail

ME="devnet-services-system"
die() {
  echo "$ME: $*" >&2
  exit 1
}

# G8: the test seam and HOME are captured before lib.sh sources .env, and .env may change neither.
SYS="${POW_SYS_ROOT:-}"
if [ -n "$SYS" ]; then
  [ "${POW_TEST_ALLOW_SYS_ROOT:-}" = 1 ] ||
    die "POW_SYS_ROOT is set but POW_TEST_ALLOW_SYS_ROOT=1 is not (tests only), refusing"
else
  # Production: HOME is the invoking user's own home folder, whatever the environment says.
  HOME="$(getent passwd "$(id -u)" | cut -d: -f6)"
  export HOME
fi
[ -n "$HOME" ] && [ -d "$HOME" ] || die "HOME ($HOME) is not a directory, refusing"
ORIG_HOME="$HOME"
readonly SYS ORIG_HOME

# Values must come from the guarded .env only (F8), never from the caller's environment.
unset RPC_URL KEEPER_RPC_URL FAUCET_TRUST_PROXY FAUCET_ALLOWED_ORIGIN FAUCET_DAILY_CAP
# shellcheck source=devnet/lib.sh
. "$(dirname "$0")/devnet/lib.sh"

[ "${POW_SYS_ROOT:-}" = "$SYS" ] || die "POW_SYS_ROOT was changed by .env, refusing"
[ "$HOME" = "$ORIG_HOME" ] || die "HOME was changed by .env, refusing"

OPT="$SYS/opt/pow-markets"
ETC="$SYS/etc/pow-markets"
PREV="$ETC/prev"
CREDSTORE="$SYS/etc/credstore"
UNIT_DIR="$SYS/etc/systemd/system"
UNIT_SRC="services/systemd/system"
UNITS="pow-keeper.service pow-faucet.service"
OBSERVATION="keep" # install --observation none|signers (docs/oracle.md §19.3); keep = the installed keeper's mode
UNIT_ONLY=0
SWITCH_OK_REAL="/run/pow-oracle/switch-keeper.ok"
NODE_IN_UNIT="/opt/pow-markets/node/bin/node" # as seen inside a unit's own mount namespace (G4)
FAUCET_RPC_URL="https://api.devnet.solana.com" # public devnet: faucet traffic never spends the Helius allowance
HEALTH_URL="http://127.0.0.1:8787/health"
BROKEN="$OPT.INSTALL-BROKEN" # H2: written when a rollback or an /etc restore failed

# Key source (repo) -> credstore name (F10). Nothing else is ever copied.
KEY_DIR="keys"
KEY_SRCS=(keys/keeper.json keys/powusd-mint-authority.json keys/faucet-wallet.json)
KEY_DSTS=(keeper-key mint-authority-key faucet-wallet-key)

if [ -n "$SYS" ]; then
  echo "$ME: WARNING: POW_SYS_ROOT=$SYS is set (tests only): system paths are prefixed with it" >&2
fi

# ---------------------------------------------------------------- F4 sandbox probe

# The hardening block of a unit (F12): non-comment lines after '# --- hardening' up to [Install].
hardening_block() {
  awk '
    /^[[:space:]]*# --- hardening/ { on = 1; next }
    on && /^[[:space:]]*\[Install\]/ { exit }
    on {
      sub(/^[[:space:]]+/, ""); sub(/[[:space:]]+$/, "")
      if ($0 == "" || $0 ~ /^[#;]/) next
      print
    }' "$1"
}

# probe <unit> <expected exit code> <command...>: runs the command in a transient unit with
# DynamicUser=yes plus the unit's whole hardening block. The exit code must match exactly.
probe() {
  local unit="$1" want="$2" line rc=0
  shift 2
  local props=(-p DynamicUser=yes)
  local block=()
  [ -f "$UNIT_SRC/$unit" ] || { echo "$ME: $UNIT_SRC/$unit missing" >&2; return 1; }
  mapfile -t block < <(hardening_block "$UNIT_SRC/$unit")
  [ "${#block[@]}" -gt 0 ] || { echo "$ME: $unit has no '# --- hardening' block" >&2; return 1; }
  for line in "${block[@]}"; do props+=(-p "$line"); done
  sudo systemd-run --wait --pipe --quiet "${props[@]}" -- "$@" || rc=$?
  if [ "$rc" != "$want" ]; then
    echo "$ME: sandbox check FAILED for $unit: '$*' exited $rc (expected $want)" >&2
    return 1
  fi
  echo "$ME: sandbox check ok for $unit: '$*' exited $rc"
}

cmd_check() {
  local u failed=0
  for u in $UNITS; do
    probe "$u" 0 test -r /etc/os-release || failed=1 # positive control: the probe really runs
    probe "$u" 1 test -e "$HOME" || failed=1         # the home folder must be invisible
  done
  if sudo test -e "$ETC/keeper.env"; then
    probe pow-faucet.service 1 test -r "$ETC/keeper.env" || failed=1
  fi
  if [ "$failed" != 0 ]; then
    echo "$ME: sandbox check FAILED" >&2
    return 1
  fi
  echo "$ME: sandbox check passed (home folder invisible to both services)"
}

# ---------------------------------------------------------------- F1 / F8 / F10 preflight

NODE_DIR=""

check_node() {
  local bin rest
  bin="$(command -v node || true)"
  [ -n "$bin" ] || die "node is not on PATH (need Node 24 from nvm), nothing done"
  NODE_DIR="$(dirname "$(dirname "$bin")")"
  [ -n "$NODE_DIR" ] || die "cannot locate the Node install directory, nothing done"
  case "$NODE_DIR" in
    "$HOME"/.nvm/versions/node/v24.*) ;;
    *) die "node must be \$HOME/.nvm/versions/node/v24.*/bin/node (found $NODE_DIR), nothing done" ;;
  esac
  rest="${NODE_DIR#"$HOME"/.nvm/versions/node/}"
  case "$rest" in */*) die "unexpected Node install directory $NODE_DIR, nothing done" ;; esac
  [ -f "$NODE_DIR/bin/node" ] && [ -x "$NODE_DIR/bin/node" ] ||
    die "$NODE_DIR/bin/node is not an executable file, nothing done"
}

valid_rpc_url() { # same devnet host rule as lib.sh, plus a strict character set
  local re='^https://[A-Za-z0-9.:/?=_-]+$'
  [[ $1 =~ $re ]] || return 1
  case "$1" in
    https://devnet.helius-rpc.com/* | https://api.devnet.solana.com | https://api.devnet.solana.com/*) ;;
    *) return 1 ;;
  esac
}

check_env_values() {
  valid_rpc_url "${RPC_URL:-}" || die "RPC_URL in .env is not a plain https devnet URL, refusing"
  if [ -n "${KEEPER_RPC_URL:-}" ]; then
    valid_rpc_url "$KEEPER_RPC_URL" || die "KEEPER_RPC_URL in .env is not a plain https devnet URL, refusing"
  fi
  if [ -n "${FAUCET_TRUST_PROXY:-}" ]; then
    [[ $FAUCET_TRUST_PROXY =~ ^[01]$ ]] || die "FAUCET_TRUST_PROXY in .env must be 0 or 1, refusing"
  fi
  if [ -n "${FAUCET_DAILY_CAP:-}" ]; then
    [[ $FAUCET_DAILY_CAP =~ ^[1-9][0-9]{0,4}$ ]] && [ "$FAUCET_DAILY_CAP" -le 10000 ] || die "FAUCET_DAILY_CAP in .env must be an integer 1..10000, refusing"
  fi
  if [ -n "${FAUCET_ALLOWED_ORIGIN:-}" ]; then
    local re='^https?://[A-Za-z0-9.:-]+$'
    [[ $FAUCET_ALLOWED_ORIGIN =~ $re ]] || die "FAUCET_ALLOWED_ORIGIN in .env is not a plain origin, refusing"
  fi
}

# check_key_file <path>: a regular file (no symlink, no symlinked key directory), owned by the
# invoking user, mode 600 or 400.
check_key_file() {
  local f="$1"
  [ ! -L "$KEY_DIR" ] || die "the key directory $KEY_DIR is a symlink, refusing"
  [ ! -L "$f" ] || die "$f is a symlink, refusing"
  [ -f "$f" ] || die "$f missing or not a regular file (run scripts/devnet-services.sh keys)"
  [ "$(stat -c %u -- "$f")" = "$(id -u)" ] || die "$f is not owned by $(id -un), refusing"
  case "$(stat -c %a -- "$f")" in
    600 | 400) ;;
    *) die "$f must be mode 600 or 400, refusing" ;;
  esac
}

# The secret parts of the RPC URLs (never passed in argv; fed to grep via a file descriptor).
SECRETS=()
collect_secrets() {
  local u s
  for u in "${RPC_URL:-}" "${KEEPER_RPC_URL:-}"; do
    case "$u" in
      *api-key=*)
        s="${u##*api-key=}"
        s="${s%%&*}"
        ;;
      *\?*) s="${u#*\?}" ;;
      *) s="" ;;
    esac
    [ -n "$s" ] && SECRETS+=("$s")
  done
  return 0
}

# ---------------------------------------------------------------- F2 scan

# scan_tree <dir> [sudo]: aborts (exit 1) on any key-like name, 64-number array (also spread over
# several lines), API key value or symlink leaving the tree. Fails closed if a search fails.
scan_tree() {
  local dir="$1" run=() hit rc
  [ "${2:-}" = sudo ] && run=(sudo)
  # *keypair* code files (e.g. @solana/web3.js src/keypair.ts) are not key material (G12).
  hit="$("${run[@]}" find "$dir" \( \
    \( -name '*keypair*' ! -name '*.js' ! -name '*.cjs' ! -name '*.mjs' \
    ! -name '*.ts' ! -name '*.mts' ! -name '*.cts' ! -name '*.map' \) \
    -o -name id.json -o -name .env -o -name '.env.*' -o -name '*.env' \
    -o -name '*.sqlite*' -o -name '*.db' -o -name '*.log' \
    -o -name .npmrc -o -name '*.pem' -o -name '*.key' \
    -o -path '*/keys/*' -o -path '*test-ledger*' \) -print -quit)" ||
    die "scan of $dir failed, aborting"
  [ -z "$hit" ] || die "key-like file in the release ($hit), aborting"

  # -z: a whole file is one record, so a pretty-printed or CRLF-wrapped array is caught (G9).
  local n='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])' w='[[:space:]]*'
  rc=0
  hit="$("${run[@]}" grep -rlzE "\\[$w($n$w,$w){63}$n$w\\]" "$dir" | tr '\0' '\n')" || rc=$?
  [ "$rc" -le 1 ] || die "content scan of $dir failed, aborting"
  [ -z "$hit" ] || die "file holding a 64-number key array in the release (${hit%%$'\n'*}), aborting"

  if [ "${#SECRETS[@]}" -gt 0 ]; then
    rc=0
    if [ "${2:-}" = sudo ]; then
      hit="$(printf '%s\n' "${SECRETS[@]}" | sudo grep -rlF -f - "$dir")" || rc=$?
    else
      hit="$(grep -rlF -f <(printf '%s\n' "${SECRETS[@]}") "$dir")" || rc=$?
    fi
    [ "$rc" -le 1 ] || die "API key scan of $dir failed, aborting"
    [ -z "$hit" ] || die "file holding the RPC API key in the release (${hit%%$'\n'*}), aborting"
  fi

  local root link target links=()
  root="$("${run[@]}" realpath -- "$dir")" || die "realpath of $dir failed, aborting"
  mapfile -d '' links < <("${run[@]}" find "$dir" -type l -print0)
  wait "$!" || die "symlink listing of $dir failed, aborting"
  for link in "${links[@]}"; do
    target="$("${run[@]}" realpath -m -- "$link")" || die "realpath of $link failed, aborting"
    case "$target" in
      "$root"/*) ;;
      *) die "symlink leaving the release ($link), aborting" ;;
    esac
  done
  return 0
}

# ---------------------------------------------------------------- staging and /etc helpers

STAGE=""

stage_release() {
  STAGE="$(mktemp -d)"
  chmod 700 "$STAGE"
  mkdir -p "$STAGE/services" "$STAGE/config" "$STAGE/target/idl" "$STAGE/node/bin"
  cp services/package.json services/package-lock.json "$STAGE/services/"
  local p
  for p in common keeper faucet; do
    mkdir -p "$STAGE/services/$p"
    cp "services/$p/package.json" "$STAGE/services/$p/package.json"
    [ -d "services/$p/dist" ] || die "services/$p/dist missing (build failed?)"
    cp -R "services/$p/dist" "$STAGE/services/$p/dist"
  done
  cp config/devnet.json "$STAGE/config/devnet.json"
  cp target/idl/pow_markets.json "$STAGE/target/idl/pow_markets.json"
  cp "$NODE_DIR/bin/node" "$STAGE/node/bin/node"
  chmod 755 "$STAGE/node/bin/node"
  (cd "$STAGE/services" && npm ci --omit=dev --ignore-scripts) || die "npm ci in the staging dir failed"
}

keeper_env() {
  printf 'RPC_URL=%s\n' "$RPC_URL"
  [ -z "${KEEPER_RPC_URL:-}" ] || printf 'KEEPER_RPC_URL=%s\n' "$KEEPER_RPC_URL"
  printf 'LOG_LEVEL=info\n'
}

faucet_env() {
  printf 'RPC_URL=%s\n' "$FAUCET_RPC_URL"
  printf 'LOG_LEVEL=info\n'
  [ -z "${FAUCET_TRUST_PROXY:-}" ] || printf 'FAUCET_TRUST_PROXY=%s\n' "$FAUCET_TRUST_PROXY"
  [ -z "${FAUCET_ALLOWED_ORIGIN:-}" ] || printf 'FAUCET_ALLOWED_ORIGIN=%s\n' "$FAUCET_ALLOWED_ORIGIN"
  [ -z "${FAUCET_DAILY_CAP:-}" ] || printf 'FAUCET_DAILY_CAP=%s\n' "$FAUCET_DAILY_CAP"
}

# write_env <name> <content>: never 0644, not even briefly; atomic replace (F9). The temp name is
# always fresh: uutils install fails when a /dev/stdin target already exists.
write_env() {
  local tmp="$ETC/.$1.new"
  sudo rm -f "$tmp"
  printf '%s' "$2" | sudo install -m 600 -o root -g root /dev/stdin "$tmp"
  sudo mv -f "$tmp" "$ETC/$1"
}

# The keeper unit for --observation signers (§19.3, §14.3): the plain unit plus, right after its LoadCredential,
# the group of the checker sockets, the three IPC token credentials and the three Environment lines. The keeper
# names no oracle-signer-* credential. Specifiers (%d) are expanded by systemd in Environment=, not in an env file.
keeper_signers_unit() {
  local src="$UNIT_SRC/pow-keeper.service" text
  grep -qxF 'LoadCredential=keeper-key' "$src" || die "$src has no LoadCredential=keeper-key line, refusing"
  text="$(awk '
    { print }
    $0 == "LoadCredential=keeper-key" {
      print "SupplementaryGroups=pow-oracle-ipc"
      print "LoadCredential=oracle-ipc-token-a"
      print "LoadCredential=oracle-ipc-token-b"
      print "LoadCredential=oracle-ipc-token-c"
      print "Environment=KEEPER_OBSERVATION_SOURCE=signers"
      print "Environment=KEEPER_SIGNERS=a=/run/pow-oracle/signer-a.sock,b=/run/pow-oracle/signer-b.sock,c=/run/pow-oracle/signer-c.sock"
      print "Environment=KEEPER_SIGNER_TOKENS=a=%d/oracle-ipc-token-a,b=%d/oracle-ipc-token-b,c=%d/oracle-ipc-token-c"
    }' "$src")" || die "cannot read $src"
  case "$text" in *oracle-signer-*) die "the keeper unit would name an oracle-signer-* credential, refusing" ;; esac
  printf '%s
' "$text"
}

# The one-shot permission to put the keeper on the signers (docs/oracle.md §19.5, audit rulings): a root-owned 0600
# file written by `devnet-oracle-system.sh switch-keeper --to signers --confirm` after all its checks, younger than
# 10 minutes, naming this release (git HEAD). It is deleted here, on use, whether or not the install then succeeds.
consume_switch_token() {
  local f="$SYS$SWITCH_OK_REAL" info owner mode mtime now rel body
  sudo test -f "$f" || die "install --observation signers needs the one-shot $SWITCH_OK_REAL, which only 'devnet-oracle-system.sh switch-keeper --to signers --confirm' writes, refusing"
  info="$(sudo stat -c '%u:%g %a %Y' "$f")" || die "cannot stat $SWITCH_OK_REAL, refusing"
  body="$(sudo cat "$f")" || die "cannot read $SWITCH_OK_REAL, refusing"
  sudo rm -f "$f"
  read -r owner mode mtime <<< "$info"
  now="$(date +%s)"
  [ "$owner" = "0:0" ] && [ "$mode" = 600 ] || die "$SWITCH_OK_REAL is not root:root 0600, refusing"
  [[ $mtime =~ ^[0-9]+$ ]] && [ "$now" -ge "$mtime" ] && [ $((now - mtime)) -lt 600 ] ||
    die "$SWITCH_OK_REAL is older than 10 minutes, refusing"
  rel="$(git rev-parse HEAD)" || die "cannot name the current release, refusing"
  grep -qxF "release=$rel" <<< "$body" || die "$SWITCH_OK_REAL names another release than the current one, refusing"
}

# keeper_unit_mode: signers when the installed keeper unit has the signers line, else none.
keeper_unit_mode() {
  local u="$UNIT_DIR/pow-keeper.service"
  if [ -e "$u" ] && [ ! -r "$u" ]; then die "$u is not readable, refusing"; fi
  if [ -r "$u" ] && grep -qxF 'Environment=KEEPER_OBSERVATION_SOURCE=signers' "$u"; then
    echo signers
  else
    echo none
  fi
}

# copy_key <source> <credstore name> (G7): root never opens a path in the key directory. The file
# is opened by this (user) shell, the open descriptor is checked, and sudo reads it as stdin.
copy_key() {
  local f="$1" name="$2" info me ftype fuid fmode fsize tmp="$CREDSTORE/.$2.new"
  check_key_file "$f"
  me="$(id -u)"
  sudo rm -f "$tmp"
  {
    info="$(stat -L -c '%F|%u|%a|%s' /dev/stdin)" || die "cannot stat the open key file $f, refusing"
    IFS='|' read -r ftype fuid fmode fsize <<< "$info"
    [ "$ftype" = "regular file" ] || die "$f is not a regular file, refusing"
    [ "$fuid" = "$me" ] || die "$f is not owned by $(id -un), refusing"
    case "$fmode" in
      600 | 400) ;;
      *) die "$f must be mode 600 or 400, refusing" ;;
    esac
    [ "$fsize" -le 4096 ] || die "$f is larger than 4096 bytes, refusing"
    sudo install -m 0400 -o root -g root /dev/stdin "$tmp"
  } < "$f"
  sudo mv -f "$tmp" "$CREDSTORE/$name"
}

# The files backed up to prev/ (F6) and restored on rollback. Keys are never backed up.
etc_files() {
  echo "$UNIT_DIR/pow-keeper.service"
  echo "$UNIT_DIR/pow-faucet.service"
  echo "$ETC/keeper.env"
  echo "$ETC/faucet.env"
}

backup_etc() {
  local f
  sudo rm -rf "$PREV"
  sudo install -d -m 0700 -o root -g root "$PREV"
  while IFS= read -r f; do
    if sudo test -f "$f"; then sudo cp -p "$f" "$PREV/$(basename "$f")"; fi
  done < <(etc_files)
}

# Puts back exactly what prev/ holds (a file absent from prev/ did not exist before: removed).
# Returns non-zero if any step failed (never exits).
restore_etc() {
  local f b ok=0 n
  for n in "${KEY_DSTS[@]}"; do sudo rm -f "$CREDSTORE/.$n.new" || ok=1; done
  sudo rm -f "$ETC/.keeper.env.new" "$ETC/.faucet.env.new" || ok=1
  while IFS= read -r f; do
    b="$PREV/$(basename "$f")"
    if sudo test -f "$b"; then
      sudo rm -f "$f.restore" || ok=1
      if sudo cp -p "$b" "$f.restore"; then
        sudo mv -f "$f.restore" "$f" || ok=1
      else
        ok=1
      fi
    else
      sudo rm -f "$f" || ok=1
    fi
  done < <(etc_files)
  return "$ok"
}

# ---------------------------------------------------------------- health (F5, F6, G2–G4)

WHY=""
unhealthy() {
  WHY="$*"
  return 1
}

# show <unit> <property>: one property per call (G4).
show() { systemctl show -p "$2" --value "$1" 2>/dev/null || true; }

# F5/G4: the running unit is really sandboxed.
unit_sandboxed() {
  local u="$1" pid="$2" rc v ns_unit ns_init p
  [[ $pid =~ ^[0-9]+$ ]] && [ "$pid" -gt 0 ] || unhealthy "$u has no MainPID" || return 1
  rc=0
  sudo nsenter -t "$pid" -m -- test -e "$NODE_IN_UNIT" || rc=$?
  [ "$rc" = 0 ] || unhealthy "$u: positive control (node visible in its namespace) exited $rc" || return 1
  ns_unit="$(sudo readlink "/proc/$pid/ns/mnt" || true)"
  ns_init="$(sudo readlink /proc/1/ns/mnt || true)"
  [ -n "$ns_unit" ] && [ -n "$ns_init" ] && [ "$ns_unit" != "$ns_init" ] ||
    unhealthy "$u does not run in its own mount namespace" || return 1
  v="$(show "$u" DropInPaths)"
  [ -z "$v" ] || unhealthy "$u has drop-ins: $v" || return 1
  for p in ProtectHome DynamicUser PrivateUsers; do
    v="$(show "$u" "$p")"
    [ "$v" = yes ] || unhealthy "$u: effective $p=$v (expected yes)" || return 1
  done
  rc=0
  sudo nsenter -t "$pid" -m -- test -e "$HOME" || rc=$?
  [ "$rc" = 1 ] || unhealthy "$u: home folder check in its namespace exited $rc (expected 1)" || return 1
  return 0
}

# One poll; on success SNAP holds each unit's MainPID and NRestarts.
SNAP=""
poll_health() {
  local u body pid nr snap=""
  for u in $UNITS; do
    systemctl is-active --quiet "$u" || unhealthy "$u is not active" || return 1
  done
  body="$(curl -s --max-time 5 "$HEALTH_URL")" || unhealthy "faucet /health not answering" || return 1
  [[ $body =~ \"ok\"[[:space:]]*:[[:space:]]*true ]] || unhealthy "faucet /health is not ok" || return 1
  for u in $UNITS; do
    pid="$(show "$u" MainPID)"
    nr="$(show "$u" NRestarts)"
    unit_sandboxed "$u" "$pid" || return 1
    snap+="$u:$pid:$nr "
  done
  SNAP="$snap"
}

# Healthy = a good poll within ~30 s, then a second good poll 10 s later with the same MainPID and
# NRestarts for each unit (G3). No retry after a mismatch.
check_health() {
  local i first=""
  WHY="not healthy within 30 s"
  for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
    sleep 2
    if poll_health; then
      first="$SNAP"
      break
    fi
  done
  [ -n "$first" ] || return 1
  sleep 10
  poll_health || return 1
  [ "$SNAP" = "$first" ] || unhealthy "a unit restarted between the polls ($first -> $SNAP)" || return 1
  return 0
}

unit_states() {
  local u
  for u in $UNITS; do
    if systemctl is-active --quiet "$u"; then echo "  $u: active"; else echo "  $u: NOT active"; fi
  done
}

# ---------------------------------------------------------------- rollback (F6, G5, G6)

# Phases (G5): pre = only staging and $OPT.new exist; etc = /etc is being written; swapped = the
# release swap has begun; done = nothing to undo.
PHASE=pre
HAD_OLD=0
OPT_NEW_PENDING=0

# H2: a root-owned marker in world-readable /opt; install refuses while it exists.
mark_broken() {
  if printf '%s\n' "$1" | sudo tee "$BROKEN" >/dev/null; then
    echo "$ME: wrote $BROKEN: fix things by hand, then remove it" >&2
  else
    echo "$ME: WARNING: could not write $BROKEN" >&2
  fi
}

rollback_failed() {
  echo "$ME: rollback FAILED at: $1" >&2
  echo "$ME: unit states:" >&2
  unit_states >&2
  echo "$ME: release dirs: $OPT, $OPT.old, $OPT.failed; previous units/env in $PREV" >&2
  mark_broken "rollback failed at: $1"
  return 3
}

# Returns 1 when rolled back and healthy, 3 when anything failed. Never exits.
rollback() {
  set +e
  local u
  # shellcheck disable=SC2086
  sudo systemctl stop $UNITS || echo "$ME: warning: stopping the units failed" >&2
  if [ "$HAD_OLD" != 1 ]; then
    # First install: nothing to go back to.
    # shellcheck disable=SC2086
    sudo systemctl disable $UNITS || echo "$ME: warning: disabling the units failed" >&2
    echo "$ME: first install not healthy ($WHY): both services stopped and disabled" >&2
    return 1
  fi
  if sudo test -d "$OPT.old"; then
    if sudo test -e "$OPT"; then
      sudo rm -rf "$OPT.failed" || {
        rollback_failed "rm -rf $OPT.failed"
        return 3
      }
      sudo mv -T "$OPT" "$OPT.failed" || {
        rollback_failed "mv $OPT $OPT.failed (the old release is still in $OPT.old)"
        return 3
      }
    fi
    if sudo test -e "$OPT"; then
      rollback_failed "$OPT still exists, not moving $OPT.old onto it"
      return 3
    fi
    sudo mv -T "$OPT.old" "$OPT" || {
      rollback_failed "mv $OPT.old $OPT (the old release is still in $OPT.old)"
      return 3
    }
  fi
  if [ "$OPT_NEW_PENDING" = 1 ]; then sudo rm -rf "$OPT.new" && OPT_NEW_PENDING=0; fi
  restore_etc || {
    rollback_failed "restoring the previous units and env files from $PREV"
    return 3
  }
  sudo systemctl daemon-reload || {
    rollback_failed "systemctl daemon-reload"
    return 3
  }
  # shellcheck disable=SC2086
  sudo systemctl restart $UNITS || {
    rollback_failed "systemctl restart of the old release"
    return 3
  }
  if ! check_health; then
    rollback_failed "the old release is not healthy either ($WHY)"
    return 3
  fi
  echo "$ME: rolled back to the previous release (the failed one is kept in $OPT.failed)" >&2
  return 1
}

on_exit() {
  local rc=$?
  trap '' INT TERM HUP
  trap - EXIT
  set +e
  case "$PHASE" in
    etc)
      echo "$ME: interrupted or failed while writing /etc: restoring the previous units and env files" >&2
      if ! restore_etc; then
        echo "$ME: WARNING: restoring /etc failed; previous files are in $PREV" >&2
        mark_broken "restoring /etc after an interrupted install failed"
      fi
      sudo systemctl daemon-reload
      ;;
    swapped)
      echo "$ME: interrupted or failed after the swap began: rolling back" >&2
      rollback
      rc=$?
      ;;
  esac
  [ -z "$STAGE" ] || rm -rf "$STAGE"
  [ "$OPT_NEW_PENDING" != 1 ] || sudo rm -rf "$OPT.new"
  [ "$rc" != 0 ] || [ "$PHASE" = done ] || [ "$PHASE" = pre ] || rc=1
  exit "$rc"
}

on_signal() {
  echo "$ME: interrupted (signal $1)" >&2
  exit "$2"
}

# ---------------------------------------------------------------- install

cmd_install() {
  # H2: a previous rollback failed. Plain [ -e ] on world-readable /opt, no sudo.
  if [ -e "$BROKEN" ]; then
    die "a previous rollback failed (marker $BROKEN). Check $OPT, $OPT.old, $OPT.failed and $PREV by hand,
  fix the services, then remove the marker: sudo rm $BROKEN"
  fi

  # G5: an interrupted earlier install left the old release in $OPT.old only. Read-only, no sudo.
  if [ ! -e "$OPT" ] && [ -d "$OPT.old" ]; then
    die "previous install was interrupted: $OPT is missing and the old release is in $OPT.old.
  Put it back first: sudo mv $OPT.old $OPT"
  fi

  # Preflight: nothing is copied and sudo is not used before all of this passes.
  check_node
  check_env_values
  local switch_requested=0
  if [ "$OBSERVATION" = keep ]; then
    OBSERVATION="$(keeper_unit_mode)"
  elif [ "$OBSERVATION" = signers ]; then
    switch_requested=1
  fi
  if [ "$OBSERVATION" = signers ]; then
    [ -z "${KEEPER_ORACLE_KEYPAIRS:-}" ] || die "KEEPER_ORACLE_KEYPAIRS is set: with signers the keeper never loads an oracle key (O31), refusing"
  fi
  local f
  for f in "${KEY_SRCS[@]}"; do check_key_file "$f"; done
  [ -n "$(cfg_get keeper)" ] && [ -n "$(cfg_get faucetWallet)" ] ||
    die "config/devnet.json lacks keeper/faucetWallet"
  local kenv fenv s keeper_unit_text=""
  [ "$OBSERVATION" != signers ] || keeper_unit_text="$(keeper_signers_unit)"$'
'
  kenv="$(keeper_env)"$'\n'
  fenv="$(faucet_env)"$'\n'
  collect_secrets
  case "$fenv" in *helius*) die "faucet.env would name the Helius host, refusing" ;; esac
  for s in "${SECRETS[@]}" "${RPC_URL:-}" "${KEEPER_RPC_URL:-}"; do
    [ -n "$s" ] && [ "$s" != "$FAUCET_RPC_URL" ] || continue
    case "$fenv" in *"$s"*) die "faucet.env would hold a value of RPC_URL/KEEPER_RPC_URL, refusing" ;; esac
  done

  PHASE=pre
  trap on_exit EXIT
  trap 'on_signal INT 130' INT
  trap 'on_signal TERM 143' TERM
  trap 'on_signal HUP 129' HUP
  (cd services && { [ -d node_modules ] || npm ci; } && npm run build) || die "build failed"

  # F2: user-owned staging, allowlist only, scanned before any sudo.
  stage_release
  scan_tree "$STAGE"
  echo "$ME: staged release scanned: no key material"

  # §19.5: the root-side signers checks run only after the staging scan (F2: no sudo before it)
  [ "$switch_requested" = 0 ] || consume_switch_token
  if [ "$OBSERVATION" = signers ]; then
    for f in a b c; do
      sudo test -f "$CREDSTORE/oracle-ipc-token-$f" ||
        die "/etc/credstore/oracle-ipc-token-$f is missing: run scripts/devnet-oracle-system.sh creds first, refusing"
    done
    sudo test -f "$SYS/etc/sysusers.d/pow-oracle.conf" ||
      die "the group pow-oracle-ipc is not set up (no sysusers.d/pow-oracle.conf): run scripts/devnet-oracle-system.sh install first, refusing"
    sudo test -f "$UNIT_DIR/pow-oracle-signer@.socket" ||
      die "the checker sockets are not installed: run scripts/devnet-oracle-system.sh install first, refusing"
  fi

  # F3/G11: root copy (root 0700 the whole time), scanned again, then made world-readable.
  OPT_NEW_PENDING=1
  sudo rm -rf "$OPT.new"
  sudo install -d -m 0700 -o root -g root "$OPT.new"
  sudo cp -a --no-preserve=ownership "$STAGE/." "$OPT.new/"
  sudo chown -R root:root "$OPT.new"
  scan_tree "$OPT.new" sudo
  sudo chmod -R go-w,a+rX "$OPT.new"
  sudo chmod 0755 "$OPT.new"
  rm -rf "$STAGE"
  STAGE=""

  # F4/G14: sandbox probe before anything under /etc is written.
  cmd_check || die "not installing: the sandbox check failed (nothing under /etc was changed)"

  # F6 backup, then F10/G7 credstore, F9 env files, units.
  sudo install -d -m 0700 -o root -g root "$ETC"
  [ -d "$UNIT_DIR" ] || sudo install -d -m 0755 -o root -g root "$UNIT_DIR"
  backup_etc
  PHASE=etc
  sudo install -d -m 0700 -o root -g root "$CREDSTORE"
  local i
  for i in "${!KEY_SRCS[@]}"; do copy_key "${KEY_SRCS[$i]}" "${KEY_DSTS[$i]}"; done
  write_env keeper.env "$kenv"
  write_env faucet.env "$fenv"
  local u
  for u in $UNITS; do
    if [ "$OBSERVATION" = signers ] && [ "$u" = pow-keeper.service ]; then
      printf '%s' "$keeper_unit_text" | sudo install -m 644 -o root -g root /dev/stdin "$UNIT_DIR/.$u.new"
      sudo mv -f "$UNIT_DIR/.$u.new" "$UNIT_DIR/$u"
    else
      sudo install -m 644 -o root -g root "$UNIT_SRC/$u" "$UNIT_DIR/$u"
    fi
  done
  sudo systemctl daemon-reload

  # Swap. The phase is set before each move, so a signal right after it is rolled back (G5).
  sudo rm -rf "$OPT.old"
  if sudo test -d "$OPT"; then HAD_OLD=1; fi
  PHASE=swapped
  if [ "$HAD_OLD" = 1 ]; then sudo mv -T "$OPT" "$OPT.old"; fi
  sudo mv -T "$OPT.new" "$OPT"
  OPT_NEW_PENDING=0

  # F7: enable, then restart. F6/G2–G4: health or rollback.
  # shellcheck disable=SC2086
  sudo systemctl reset-failed $UNITS || true
  # shellcheck disable=SC2086
  sudo systemctl enable $UNITS || true
  # shellcheck disable=SC2086
  sudo systemctl restart $UNITS || true
  if check_health; then
    PHASE=done
    echo "$ME: install done, both services healthy"
    return 0
  fi

  trap '' INT TERM HUP
  echo "$ME: services not healthy: $WHY" >&2
  PHASE=done
  local rc=0
  rollback || rc=$?
  exit "$rc"
}

# --observation none --unit-only (docs/oracle.md §19.5 audit rulings): only the keeper unit is re-rendered (the plain
# unit plus Environment=KEEPER_OBSERVATION_SOURCE=none), the daemon reloaded and the keeper restarted. No build, no
# staging, no key files, no other unit. The old unit comes back if the keeper does not stay up.
cmd_unit_only_none() {
  local src="$UNIT_SRC/pow-keeper.service" u=pow-keeper.service text pid1 pid2 back="$PREV/pow-keeper.service.unit-only"
  [ ! -e "$BROKEN" ] || die "a previous rollback failed (marker $BROKEN), refusing"
  sudo test -f "$UNIT_DIR/$u" || die "the keeper unit is not installed, refusing"
  grep -qxF 'LoadCredential=keeper-key' "$src" || die "$src has no LoadCredential=keeper-key line, refusing"
  text="$(awk '{ print } $0 == "LoadCredential=keeper-key" { print "Environment=KEEPER_OBSERVATION_SOURCE=none" }' "$src")" ||
    die "cannot read $src"
  sudo install -d -m 0700 -o root -g root "$PREV"
  sudo cp -p "$UNIT_DIR/$u" "$back"
  printf '%s
' "$text" | sudo install -m 644 -o root -g root /dev/stdin "$UNIT_DIR/.$u.new"
  sudo mv -f "$UNIT_DIR/.$u.new" "$UNIT_DIR/$u"
  sudo systemctl daemon-reload
  if sudo systemctl restart "$u" && sleep 5 && systemctl is-active --quiet "$u"; then
    pid1="$(systemctl show -p MainPID --value "$u" 2> /dev/null || true)"
    sleep 10
    pid2="$(systemctl show -p MainPID --value "$u" 2> /dev/null || true)"
    if systemctl is-active --quiet "$u" && [ "$pid1" = "$pid2" ]; then
      echo "$ME: the keeper unit now has KEEPER_OBSERVATION_SOURCE=none and the keeper is running"
      return 0
    fi
  fi
  echo "$ME: the keeper did not stay up: putting the previous unit back" >&2
  sudo cp -p "$back" "$UNIT_DIR/$u.restore" && sudo mv -f "$UNIT_DIR/$u.restore" "$UNIT_DIR/$u"
  sudo systemctl daemon-reload
  sudo systemctl restart "$u" || true
  exit 1
}

cmd_status() {
  # shellcheck disable=SC2086
  sudo systemctl --no-pager --lines=0 status $UNITS || true
  echo "--- recent logs"
  # The services log redacted URLs; this sed is only a backstop (docs/services.md, L7).
  { sudo journalctl --no-pager -n 15 -u pow-keeper -u pow-faucet || true; } |
    sed -E 's/api-key=[A-Za-z0-9-]+/api-key=REDACTED/g' || true
  echo "--- faucet /health"
  curl -s --max-time 5 "$HEALTH_URL" || echo "(faucet not answering)"
  echo
}

cmd_stop() {
  # shellcheck disable=SC2086
  sudo systemctl stop $UNITS
  echo "$ME: stopped"
}

CMD="${1:-}"
[ $# -gt 0 ] && shift
case "$CMD" in
  check | status | stop) [ $# -eq 0 ] || die "usage: scripts/devnet-services-system.sh {check|install [--observation none|signers]|status|stop}" ;;
  install)
    if [ $# -ge 2 ] && [ "$1" = "--observation" ]; then
      case "$2" in
        none | signers) OBSERVATION="$2" ;;
        *) die "usage: scripts/devnet-services-system.sh install [--observation none|signers [--unit-only]]" ;;
      esac
      if [ $# -eq 3 ] && [ "$3" = "--unit-only" ] && [ "$2" = none ]; then
        UNIT_ONLY=1
      else
        [ $# -eq 2 ] || die "usage: scripts/devnet-services-system.sh install [--observation none|signers [--unit-only]]"
      fi
    else
      [ $# -eq 0 ] || die "usage: scripts/devnet-services-system.sh install [--observation none|signers]"
    fi
    ;;
esac
case "$CMD" in
  check) cmd_check ;;
  install) if [ "$UNIT_ONLY" = 1 ]; then cmd_unit_only_none; else cmd_install; fi ;;
  status) cmd_status ;;
  stop) cmd_stop ;;
  *) die "usage: scripts/devnet-services-system.sh {check|install [--observation none|signers]|status|stop}" ;;
esac
