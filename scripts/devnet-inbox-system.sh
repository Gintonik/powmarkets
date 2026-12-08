#!/usr/bin/env bash
# Install / update the pow.markets PowScout inbox (pow-inbox) on the dev server as a hardened SYSTEM
# service (DynamicUser, no access to /home, no outbound network). Operator only, after the project lead's
# OK. Run it as your own user (never with sudo in front): it calls sudo itself where needed. No prompts.
# Spec: docs/oracle.md §14.4-§14.6. Same F/G/H rules as scripts/devnet-web-system.sh. It never touches
# /opt/pow-markets (keeper, faucet), /opt/pow-web, their units or any other /etc/credstore entry.
#
#   check          sandbox probe: a throwaway unit with pow-inbox's whole hardening block can read its
#                  credentials and the release, cannot see $HOME, other releases under /opt or any other
#                  credstore entry, and cannot open an outbound connection
#   secrets        create the three credentials ONCE (refuses if any exists): inbox-secret, inbox-nonce-key
#                  and inbox-tokens (the hash of one fresh PowScout token) in /etc/credstore, plus the
#                  hand-off file /root/pow-inbox-handoff.txt (URL and plain token, root 0600). Nothing
#                  secret is ever printed, logged or put on a command line
#   rotate         --confirm-rotate: replace all three and write a new hand-off file; restarts pow-inbox
#                  if it is installed (the old URL and token stop working)
#   handoff-done   shred the hand-off file once the project lead has stored the URL and token
#   install        stage a release (allowlist only) as the user, scan it, copy it root-owned to
#                  /opt/pow-inbox.new, probe, install the unit (paths already /opt/pow-inbox), swap,
#                  enable + restart, check health; roll back if unhealthy or interrupted
#   status         unit state, recent log lines, local health (display only)
#   stop           stop pow-inbox
#   recent [N]     read-only view of the last N submissions (default 10, 1-50): as root it copies
#                  inbox.sqlite and inbox.sqlite-wal (never -shm) from the unit's state directory into a
#                  fresh 0700 temp dir, runs oracle/src/inbox/recent.ts on the copy, removes it on exit
#                  (docs/oracle.md §14.6). Never writes to the live database; never prints the body
#   export-pick --storm ID [--run UTC]
#                  the same private copy, then oracle/src/inbox/export-pick.ts on it: writes the PICK blocks
#                  of one storm (nothing else from the database) as JSON to ~/inbox-export/<ID>.json, owned
#                  by you, mode 0600, for `station-setup --pick-file`. Delete the file after use
#                  (docs/oracle.md §21.12a item 16)
#
# POW_SYS_ROOT (tests only, default empty, needs POW_TEST_ALLOW_SYS_ROOT=1 in the environment) is
# prefixed to every system path written or checked. Paths named inside the unit and inside probes
# (systemd-run, nsenter) are the real ones.
set -euo pipefail

ME="devnet-inbox-system"
die() {
  echo "$ME: $*" >&2
  exit 1
}
USAGE="usage: scripts/devnet-inbox-system.sh {check|secrets|rotate --confirm-rotate|handoff-done|install|status|stop|recent [N]|export-pick --storm ID [--run UTC]}"

[ "$(id -u)" != 0 ] || die "run this as your own user, not as root or with sudo in front: it calls sudo itself"

# The test seam and HOME are settled before anything else runs.
SYS="${POW_SYS_ROOT:-}"
if [ -n "$SYS" ]; then
  [ "${POW_TEST_ALLOW_SYS_ROOT:-}" = 1 ] ||
    die "POW_SYS_ROOT is set but POW_TEST_ALLOW_SYS_ROOT=1 is not (tests only), refusing"
  case "$SYS" in
    /*) ;;
    *) die "POW_SYS_ROOT must be an absolute path, refusing" ;;
  esac
  while [ "${SYS%/}" != "$SYS" ]; do SYS="${SYS%/}"; done
  [ -n "$SYS" ] || die "POW_SYS_ROOT must not be /, refusing"
else
  HOME="$(getent passwd "$(id -u)" | cut -d: -f6)" || die "getent passwd failed, refusing"
  export HOME
fi
[ -n "$HOME" ] && [ -d "$HOME" ] || die "HOME ($HOME) is not a directory, refusing"
readonly SYS

# Arguments are parsed before anything else runs (a usage error touches nothing).
CMD="${1:-}"
[ $# -gt 0 ] && shift
CONFIRM_ROTATE=0
RECENT_N=10
EXPORT_STORM=""
EXPORT_RUN=""
case "$CMD" in
  check | secrets | handoff-done | install | status | stop)
    [ $# -eq 0 ] || die "$USAGE"
    ;;
  recent)
    [ $# -le 1 ] || die "$USAGE"
    # N defaults to 10 only when absent: an empty N is invalid
    RECENT_N=10
    [ $# -eq 0 ] || RECENT_N="$1"
    if ! [[ $RECENT_N =~ ^[1-9][0-9]?$ ]] || [ "$RECENT_N" -gt 50 ]; then
      echo "$ME: recent: N must be a whole number from 1 to 50" >&2
      exit 2
    fi
    ;;
  export-pick)
    while [ $# -gt 0 ]; do
      case "$1" in
        --storm)
          [ $# -ge 2 ] || { echo "$ME: $USAGE" >&2; exit 2; }
          EXPORT_STORM="$2"
          shift 2
          ;;
        --run)
          [ $# -ge 2 ] || { echo "$ME: $USAGE" >&2; exit 2; }
          EXPORT_RUN="$2"
          shift 2
          ;;
        *)
          echo "$ME: $USAGE" >&2
          exit 2
          ;;
      esac
    done
    if ! [[ $EXPORT_STORM =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$ ]]; then
      echo "$ME: export-pick: --storm is required (letters, digits, . _ -; at most 100)" >&2
      exit 2
    fi
    if [ -n "$EXPORT_RUN" ] && ! [[ $EXPORT_RUN =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2})?Z$ ]]; then
      echo "$ME: export-pick: --run must be YYYY-MM-DDTHH:MMZ (seconds optional)" >&2
      exit 2
    fi
    ;;
  rotate)
    if [ $# -eq 1 ] && [ "$1" = "--confirm-rotate" ]; then
      CONFIRM_ROTATE=1
    elif [ $# -eq 0 ]; then
      die "rotate replaces the secret URL, the PowScout token and the nonce key: the old URL and token stop
  working. Re-run with --confirm-rotate if that is what you want"
    else
      die "$USAGE"
    fi
    ;;
  *) die "$USAGE" ;;
esac

REPO="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO"

# Node comes from nvm (same as scripts/devnet/lib.sh). Sourcing is tolerant: nvm.sh is not strict-mode clean.
if [ -s "$HOME/.nvm/nvm.sh" ]; then
  set +eu
  # shellcheck disable=SC1091
  . "$HOME/.nvm/nvm.sh"
  set -eu
fi

OPT_REAL="/opt/pow-inbox" # as named in the unit
OPT="$SYS$OPT_REAL"
PREV="$SYS/etc/pow-markets/prev-inbox" # not prev/ or prev-web/: those belong to the other installers
CREDSTORE="$SYS/etc/credstore"
UNIT_DIR="$SYS/etc/systemd/system"
UNIT_NAME="pow-inbox.service"
UNIT="$UNIT_DIR/$UNIT_NAME"
UNIT_SRC="services/systemd/system/$UNIT_NAME"
HANDOFF="$SYS/root/pow-inbox-handoff.txt"
HANDOFF_REAL="/root/pow-inbox-handoff.txt"
CRED_NAMES=(inbox-secret inbox-tokens inbox-nonce-key)
URL_BASE="https://pow.markets/in"
NODE_IN_UNIT="$OPT_REAL/node/bin/node" # as seen inside the unit's own mount namespace
HEALTH_ROOT="http://127.0.0.1:8788/"
HEALTH_IN="http://127.0.0.1:8788/in/not-the-secret/report" # never the real secret
BROKEN="$OPT.INSTALL-BROKEN" # written when a rollback or a restore failed

if [ -n "$SYS" ]; then
  echo "$ME: WARNING: POW_SYS_ROOT=$SYS is set (tests only): system paths are prefixed with it" >&2
fi

# ---------------------------------------------------------------- sandbox probe

# The hardening block of a unit: non-comment lines after '# --- hardening' up to [Install].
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

# probe <expected exit code> <command...>: runs the command in a transient unit with pow-inbox's
# whole hardening block (plus PROBE_EXTRA properties), as a fresh DynamicUser. The exit code must
# match exactly. Commands never carry secret values.
PROBE_EXTRA=()
PROBE_OUT=""      # combined output of the last probe
PROBE_WANT_MSG="" # when set: the output must contain this text (reset by every probe)
PROBE_NONZERO=0 # 1: any failing exit code passes (a connect may time out, be refused or have no route)
probe() {
  local want="$1" line rc=0 msg="$PROBE_WANT_MSG" nz="$PROBE_NONZERO"
  shift
  PROBE_WANT_MSG=""
  PROBE_NONZERO=0
  local props=(-p DynamicUser=yes) block=()
  [ -f "$UNIT_SRC" ] || {
    echo "$ME: $UNIT_SRC missing" >&2
    return 1
  }
  mapfile -t block < <(hardening_block "$UNIT_SRC")
  [ "${#block[@]}" -gt 0 ] || {
    echo "$ME: $UNIT_NAME has no '# --- hardening' block" >&2
    return 1
  }
  for line in "${block[@]}"; do props+=(-p "$line"); done
  for line in ${PROBE_EXTRA[@]+"${PROBE_EXTRA[@]}"}; do props+=(-p "$line"); done
  PROBE_OUT="$(sudo systemd-run --wait --pipe --quiet --collect "${props[@]}" -- "$@" 2>&1)" || rc=$?
  if [ "$nz" = 1 ]; then
    if [ "$rc" = 0 ]; then
      echo "$ME: sandbox check FAILED: '$*' succeeded inside the sandbox (expected a failure)" >&2
      return 1
    fi
  elif [ "$rc" != "$want" ]; then
    echo "$ME: sandbox check FAILED: '$*' exited $rc (expected $want)" >&2
    return 1
  fi
  if [ -n "$msg" ] && [[ $PROBE_OUT != *"$msg"* ]]; then
    echo "$ME: sandbox check FAILED: '$*' did not fail with '$msg' (got: ${PROBE_OUT:-nothing})" >&2
    return 1
  fi
  echo "$ME: sandbox check ok: '$*' exited $rc"
}

# list_credstore <array name>: the names directly inside the credstore (NUL-separated through a
# temp file, so odd names stay intact and a failing find is noticed).
list_credstore() {
  local -n _out="$1"
  local tmp
  _out=()
  sudo test -d "$CREDSTORE" || return 0
  tmp="$(mktemp)" || die "mktemp failed"
  if ! sudo find "$CREDSTORE" -mindepth 1 -maxdepth 1 -printf '%f\0' > "$tmp"; then
    rm -f "$tmp"
    die "cannot list $CREDSTORE"
  fi
  mapfile -d '' _out < "$tmp"
  rm -f "$tmp"
}

# The credentials that exist are regular files, root-owned, mode 0600 (0400 also accepted).
check_cred_files() {
  local n info
  for n in "${CRED_NAMES[@]}"; do
    sudo test -e "$CREDSTORE/$n" || continue
    info="$(sudo stat -c '%a %u:%g' "$CREDSTORE/$n")" || die "cannot stat /etc/credstore/$n"
    case "$info" in
      "600 0:0" | "400 0:0") ;;
      *) die "/etc/credstore/$n must be root:root mode 0600 or 0400 (found: $info), refusing" ;;
    esac
  done
}

# sandbox_checks <release dir as named in the unit, or empty> [extra bind of that dir: yes]
sandbox_checks() {
  local rel="$1" bind="${2:-}" failed=0 n name have=()
  PROBE_EXTRA=()
  [ "$bind" != yes ] || PROBE_EXTRA+=("BindReadOnlyPaths=$rel")
  for n in "${CRED_NAMES[@]}"; do
    if sudo test -f "$CREDSTORE/$n"; then
      have+=("$n")
      PROBE_EXTRA+=("LoadCredential=$n")
    fi
  done

  probe 0 test -r /etc/os-release || failed=1 # positive control: the probe really runs
  if [ -n "$rel" ]; then
    probe 0 test -r "$rel/oracle/src/inbox/main.ts" || failed=1
    probe 0 "$rel/node/bin/node" --version || failed=1
  fi
  # Its own credentials arrive through $CREDENTIALS_DIRECTORY only (the single quotes are deliberate).
  for n in ${have[@]+"${have[@]}"}; do
    # shellcheck disable=SC2016
    probe 0 sh -c 'test -r "$CREDENTIALS_DIRECTORY/'"$n"'" && test -s "$CREDENTIALS_DIRECTORY/'"$n"'"' || failed=1
    probe 1 test -r "/etc/credstore/$n" || failed=1
  done
  # No other credstore entry (the relay key, ...) is readable; odd names are refused, not skipped.
  local names=()
  list_credstore names
  for name in ${names[@]+"${names[@]}"}; do
    if ! [[ $name =~ ^[A-Za-z0-9_][A-Za-z0-9._-]*$ ]]; then
      echo ": unexpected name in /etc/credstore (${name//[^[:print:]]/?}), refusing: look at it by hand" >&2
      failed=1
      continue
    fi
    case " ${CRED_NAMES[*]} " in *" $name "*) continue ;; esac
    probe 1 test -r "/etc/credstore/$name" || failed=1
  done
  probe 1 test -e "$HOME" || failed=1 # the home folder must be invisible
  # Under /opt the sandbox sees pow-inbox (and the release being probed) and nothing else.
  if probe 0 ls -A /opt; then
    local seen allowed=" pow-inbox "
    [ "$bind" != yes ] || allowed+="$(basename "$rel") "
    while IFS= read -r seen; do
      [ -n "$seen" ] || continue
      case "$allowed" in
        *" $seen "*) ;;
        *)
          echo "$ME: sandbox check FAILED: /opt/$seen is visible inside the sandbox" >&2
          failed=1
          ;;
      esac
    done <<< "$PROBE_OUT"
  else
    failed=1
  fi
  probe 1 test -e /opt/pow-markets || failed=1
  probe 1 test -e /opt/pow-web || failed=1
  # No outbound connection. IPAddressDeny=any drops packets through BPF, so a blocked connect may
  # time out, be refused or have no route: any failure passes, a success fails. The same connect
  # must succeed OUTSIDE the sandbox first (positive control), else the result means nothing.
  if ! timeout 5 bash -c 'exec 3<>/dev/tcp/1.1.1.1/443' > /dev/null 2>&1; then
    echo "$ME: inconclusive: 1.1.1.1:443 is not reachable from outside the sandbox, so a blocked connect proves nothing" >&2
    failed=1
  fi
  PROBE_NONZERO=1
  probe 1 timeout 5 bash -c 'exec 3<>/dev/tcp/1.1.1.1/443' || failed=1
  # Loopback positive control: a closed port gives "Connection refused" (loopback is allowed).
  PROBE_WANT_MSG="Connection refused"
  probe 1 timeout 5 bash -c 'exec 3<>/dev/tcp/127.0.0.1/9' || failed=1
  probe 1 timeout 5 bash -c 'exec 3<>/dev/tcp/127.0.0.1/2019' ||
    {
      echo "$ME: Caddy's admin API answers on 127.0.0.1:2019 (make it a unix socket or switch it off), refusing" >&2
      failed=1
    }
  PROBE_EXTRA=()
  if [ "$failed" != 0 ]; then
    echo "$ME: sandbox check FAILED" >&2
    return 1
  fi
  echo "$ME: sandbox check passed"
}

cmd_check() {
  check_cred_files
  if sudo test -d "$OPT"; then
    sandbox_checks "$OPT_REAL"
  else
    echo "$ME: $OPT_REAL is not installed yet: the release controls are skipped" >&2
    sandbox_checks ""
  fi
}

# ---------------------------------------------------------------- secrets

# 32 bytes from the kernel CSPRNG as base64url without padding (43 characters).
rand_b64url() {
  local v
  v="$(head -c 32 /dev/urandom | base64 -w0 | tr '+/' '-_' | tr -d '=')" || return 1
  [[ $v =~ ^[A-Za-z0-9_-]{43}$ ]] || return 1
  printf '%s' "$v"
}

# sudo_write <path> <mode> <content>: never wider than <mode>, not even briefly; atomic replace.
# The content goes through stdin (never argv). The temp name is always fresh: uutils install fails
# when a /dev/stdin target already exists.
sudo_write() {
  local dst="$1" tmp
  tmp="$(dirname "$1")/.$(basename "$1").new"
  sudo rm -f "$tmp"
  printf '%s' "$3" | sudo install -m "$2" -o root -g root /dev/stdin "$tmp"
  sudo mv -f "$tmp" "$dst"
}

cred_tmps() {
  local n
  for n in "${CRED_NAMES[@]}"; do echo "$CREDSTORE/.$n.new"; done
  echo "$SYS/root/.pow-inbox-handoff.txt.new"
}

CREDS_TOUCHED=0
cleanup_creds() {
  local t
  trap - EXIT
  set +e
  if [ "$CREDS_TOUCHED" = 1 ]; then
    while IFS= read -r t; do sudo rm -f "$t"; done < <(cred_tmps)
  fi
  exit "${1:-0}"
}

# Creates (or replaces) the three credentials and the hand-off file. The values live in shell
# variables only; printf is a builtin, so no value ever reaches a command line.
write_credentials() {
  local secret nonce token hash body t n
  secret="$(rand_b64url)" || die "could not read random bytes"
  nonce="$(rand_b64url)" || die "could not read random bytes"
  token="$(rand_b64url)" || die "could not read random bytes"
  [ "$secret" != "$nonce" ] && [ "$secret" != "$token" ] && [ "$nonce" != "$token" ] ||
    die "random values collided, refusing"
  hash="$(printf '%s' "$token" | sha256sum | cut -d' ' -f1)" || die "sha256sum failed"
  [[ $hash =~ ^[0-9a-f]{64}$ ]] || die "unexpected sha256sum output"

  body="pow.markets PowScout inbox hand-off (devnet), created $(date -u +%Y-%m-%dT%H:%MZ)

Report URL (POST each report here):
$URL_BASE/$secret/report

Token (sent by PowScout's form; only its hash is stored on the server):
$token

Give both to the owner over a private channel. Once PowScout has stored them, run:
scripts/devnet-inbox-system.sh handoff-done
"

  CREDS_TOUCHED=1
  trap 'cleanup_creds "$?"' EXIT
  trap 'echo "$ME: interrupted" >&2; exit 130' INT
  trap 'echo "$ME: interrupted" >&2; exit 143' TERM
  trap 'echo "$ME: interrupted" >&2; exit 129' HUP
  if ! sudo test -d "$CREDSTORE"; then sudo install -d -m 0700 -o root -g root "$CREDSTORE"; fi
  if ! sudo test -d "$SYS/root"; then sudo install -d -m 0700 -o root -g root "$SYS/root"; fi
  while IFS= read -r t; do sudo rm -f "$t"; done < <(cred_tmps)
  printf '%s\n' "$secret" | sudo install -m 0600 -o root -g root /dev/stdin "$CREDSTORE/.inbox-secret.new"
  printf '%s\n' "$nonce" | sudo install -m 0600 -o root -g root /dev/stdin "$CREDSTORE/.inbox-nonce-key.new"
  printf 'powscout %s\n' "$hash" | sudo install -m 0600 -o root -g root /dev/stdin "$CREDSTORE/.inbox-tokens.new"
  printf '%s' "$body" | sudo install -m 0600 -o root -g root /dev/stdin "$SYS/root/.pow-inbox-handoff.txt.new"
  # The old hand-off file goes first (it names credentials that are about to stop working).
  if sudo test -e "$HANDOFF"; then
    sudo shred -u -z "$HANDOFF"
    if sudo test -e "$HANDOFF"; then die "$HANDOFF_REAL is still there after shred"; fi
  fi
  # Signals are ignored while the files move, so the three credentials and the hand-off file are
  # replaced together (a failing move stops the run and the temp files are cleaned up). Credentials
  # first, the hand-off file last: a half-finished run never leaves a hand-off file that names
  # credentials the server does not have.
  trap '' INT TERM HUP
  for n in "${CRED_NAMES[@]}"; do sudo mv -f "$CREDSTORE/.$n.new" "$CREDSTORE/$n"; done
  sudo mv -f "$SYS/root/.pow-inbox-handoff.txt.new" "$HANDOFF"
  CREDS_TOUCHED=0
  trap - EXIT INT TERM HUP
  unset secret nonce token hash body
}

cmd_secrets() {
  local n
  for n in "${CRED_NAMES[@]}"; do
    if sudo test -e "$CREDSTORE/$n"; then
      die "/etc/credstore/$n already exists, refusing (rotate replaces all three: rotate --confirm-rotate)"
    fi
  done
  write_credentials
  echo "$ME: created the three credentials in /etc/credstore (root 0600)"
  echo "$ME: URL and token are in $HANDOFF_REAL (root 0600); read it with: sudo cat $HANDOFF_REAL"
  echo "$ME: next: install; later, once the owner has stored them: handoff-done"
}

cmd_rotate() {
  [ "$CONFIRM_ROTATE" = 1 ] || die "rotate needs --confirm-rotate"
  [ ! -e "$BROKEN" ] || die "a previous install rollback failed (marker $BROKEN): fix that first, refusing to rotate"
  write_credentials
  echo "$ME: replaced the three credentials; a new hand-off file is in $HANDOFF_REAL (root 0600)"
  if systemctl is-active --quiet "$UNIT_NAME"; then
    sudo systemctl restart "$UNIT_NAME" || die "systemctl restart $UNIT_NAME failed (credentials are already replaced)"
    check_health || die "pow-inbox is not healthy after the restart: $WHY"
    echo "$ME: pow-inbox restarted with the new credentials; the old URL and token no longer work"
  else
    echo "$ME: pow-inbox is not running: the new credentials apply when it starts"
  fi
}

cmd_handoff_done() {
  if sudo test -e "$HANDOFF"; then
    sudo shred -u -z "$HANDOFF"
    if sudo test -e "$HANDOFF"; then die "$HANDOFF_REAL is still there after shred"; fi
    echo "$ME: shredded $HANDOFF_REAL (the credentials in /etc/credstore are untouched)"
  else
    echo "$ME: no hand-off file at $HANDOFF_REAL, nothing to do"
  fi
}

# ---------------------------------------------------------------- preflight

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

REQUIRED_FILES=(
  oracle/package.json oracle/src/inbox/main.ts config/regions.yaml "$UNIT_SRC"
)

check_inputs() {
  local f missing=()
  for f in "${REQUIRED_FILES[@]}"; do [ -f "$f" ] || missing+=("$f"); done
  [ "${#missing[@]}" = 0 ] || die "not installing, these are missing: ${missing[*]}"
}

check_credentials() {
  local n missing=()
  for n in "${CRED_NAMES[@]}"; do
    sudo test -f "$CREDSTORE/$n" || missing+=("/etc/credstore/$n")
  done
  [ "${#missing[@]}" = 0 ] ||
    die "these credentials are missing: ${missing[*]}. Run 'scripts/devnet-inbox-system.sh secrets' first"
  check_cred_files
}

# ---------------------------------------------------------------- scan

KEY_ARRAY_RE='\[[[:space:]]*((25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])[[:space:]]*,[[:space:]]*){63}(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])[[:space:]]*\]'

# scan_tree <dir> [sudo]: aborts (exit 1) on any key-like name, 64-number array (also spread over
# several lines) or symlink. Fails closed if a search fails.
scan_tree() {
  local dir="$1" run=() hit rc f
  [ "${2:-}" = sudo ] && run=(sudo)
  # *keypair* code files (e.g. @solana/web3.js src/keypair.ts) are not key material.
  hit="$("${run[@]}" find "$dir" \( \
    \( -name '*keypair*' ! -name '*.js' ! -name '*.cjs' ! -name '*.mjs' \
    ! -name '*.ts' ! -name '*.mts' ! -name '*.cts' ! -name '*.map' \) \
    -o -name id.json -o -name .env -o -name '.env.*' -o -name '*.env' \
    -o -name '*.sqlite*' -o -name '*.db' -o -name '*.log' \
    -o -name .npmrc -o -name '*.pem' -o -name '*.key' \
    -o -path '*/keys/*' -o -path '*test-ledger*' \) -print -quit)" ||
    die "scan of $dir failed, aborting"
  [ -z "$hit" ] || die "key-like file in the release ($hit), aborting"

  # -z: a whole file is one record, so a pretty-printed or CRLF-wrapped array is caught.
  rc=0
  hit="$("${run[@]}" grep -rlzE "$KEY_ARRAY_RE" "$dir" | tr '\0' '\n')" || rc=$?
  [ "$rc" -le 1 ] || die "content scan of $dir failed, aborting"
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    die "file holding a 64-number key array in the release ($f), aborting"
  done <<< "$hit"

  hit="$("${run[@]}" find "$dir" -type l -print -quit)" || die "symlink scan of $dir failed, aborting"
  [ -z "$hit" ] || die "symlink in the release ($hit), aborting"
  return 0
}

# ---------------------------------------------------------------- staging

STAGE=""

# list_files <dir> <outfile>: NUL-separated non-directory paths below dir, relative.
list_files() {
  (cd "$1" && find . -mindepth 1 ! -type d -print0) > "$2" || die "listing $1 failed, aborting"
}

# assert_allowlist <dir>: every file of the release is one the allowlist names.
assert_allowlist() {
  local dir="$1" f rel list
  list="$(mktemp)" || die "mktemp failed"
  list_files "$dir" "$list"
  while IFS= read -r -d '' f; do
    rel="${f#./}"
    case "$rel" in
      node/bin/node | oracle/package.json | config/regions.yaml) ;;
      oracle/src/inbox/* | oracle/node_modules/*) ;;
      *) die "file outside the release allowlist ($rel), refusing" ;;
    esac
  done < "$list"
  rm -f "$list"
}

# Every relative import of the staged inbox must resolve inside oracle/src/inbox/ (the release holds
# nothing else of the oracle), and bare imports must be installed.
check_imports() {
  local f spec dir="$STAGE/oracle/src/inbox" pkg list specs
  list="$(mktemp)" || die "mktemp failed"
  find "$dir" -type f \( -name '*.ts' -o -name '*.js' -o -name '*.mjs' \) -print0 > "$list" ||
    die "listing $dir failed, aborting"
  while IFS= read -r -d '' f; do
    specs="$(grep -hoE "(from|import)[[:space:]]*\(?[[:space:]]*[\"'][^\"']+[\"']" "$f" || true)"
    specs="$(printf '%s\n' "$specs" | sed -E "s/^[^\"']*[\"']//; s/[\"']\$//")" || die "sed failed"
    while IFS= read -r spec; do
      [ -n "$spec" ] || continue
      [[ $spec =~ ^[@A-Za-z0-9_./:-]+$ ]] || continue # prose in a comment, not an import
      case "$spec" in
        ./*)
          case "$spec" in */../* | */./*) die "$f imports $spec, refusing" ;; esac
          [ -f "$(dirname "$f")/${spec#./}" ] || die "$f imports $spec, which is not in the release, refusing"
          ;;
        .*) die "$f imports $spec, which leaves oracle/src/inbox, refusing" ;;
        node:*) ;;
        /* | *:*) die "$f imports $spec (absolute or URL), refusing" ;;
        *)
          pkg="${spec%%/*}"
          case "$spec" in @*) pkg="$(printf '%s' "$spec" | cut -d/ -f1,2)" ;; esac
          if [ ! -f "$STAGE/oracle/node_modules/$pkg/package.json" ]; then
            # Built-in modules (fs, path, ...) carry no node_modules entry.
            node -e 'process.exit(require("node:module").builtinModules.includes(process.argv[1]) ? 0 : 1)' "$spec" ||
              die "$f imports package $spec, which is not in the release, refusing"
          fi
          ;;
      esac
    done <<< "$specs"
  done < "$list"
  rm -f "$list"
}

stage_release() {
  local n
  STAGE="$(mktemp -d)"
  chmod 700 "$STAGE"
  mkdir -p "$STAGE/oracle/src" "$STAGE/config" "$STAGE/node/bin"
  cp -R oracle/src/inbox "$STAGE/oracle/src/inbox"
  cp oracle/package.json "$STAGE/oracle/package.json"
  cp config/regions.yaml "$STAGE/config/regions.yaml"
  cp "$NODE_DIR/bin/node" "$STAGE/node/bin/node"
  chmod 755 "$STAGE/node/bin/node"
  # Production dependencies only (yaml). The lockfile is used for the install, then dropped: it is
  # not part of the release.
  if [ -f oracle/package-lock.json ]; then
    cp oracle/package-lock.json "$STAGE/oracle/package-lock.json"
    (cd "$STAGE/oracle" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund) ||
      die "npm ci --omit=dev in the staging dir failed"
  else
    (cd "$STAGE/oracle" && npm install --omit=dev --ignore-scripts --no-audit --no-fund) ||
      die "npm install --omit=dev in the staging dir failed"
  fi
  rm -f "$STAGE/oracle/package-lock.json"
  rm -rf "$STAGE/oracle/node_modules/.bin" "$STAGE/oracle/node_modules/.package-lock.json"
  [ -f "$STAGE/oracle/node_modules/yaml/package.json" ] || die "yaml is not in the staged release, refusing"
  for n in typescript eslint prettier; do
    [ ! -e "$STAGE/oracle/node_modules/$n" ] || die "dev dependency $n in the release, refusing"
  done
  assert_allowlist "$STAGE"
  check_imports
}

# ---------------------------------------------------------------- unit and backup

# The unit's paths must name /opt/pow-inbox already: a source that still names /opt/pow-markets is
# refused (never rewritten), and so is one whose ExecStart does not run main.ts from /opt/pow-inbox.
render_unit() {
  local text
  text="$(cat "$UNIT_SRC")" || die "cannot read $UNIT_SRC"
  case "$text" in
    *"/opt/pow-markets"*) die "$UNIT_SRC names /opt/pow-markets (it must name $OPT_REAL), refusing" ;;
  esac
  grep -qE "^ExecStart=$NODE_IN_UNIT .*$OPT_REAL/oracle/src/inbox/main\.ts\$" <<< "$text" ||
    die "$UNIT_SRC: ExecStart does not run main.ts from $OPT_REAL, refusing"
  printf '%s\n' "$text"
}

backup_unit() {
  sudo rm -rf "$PREV"
  sudo install -d -m 0700 -o root -g root "$PREV"
  if sudo test -f "$UNIT"; then sudo cp -p "$UNIT" "$PREV/$UNIT_NAME"; fi
}

# Puts back exactly what the backup holds (no backup = no unit before: removed). Returns non-zero
# if any step failed (never exits).
restore_unit() {
  local ok=0 b="$PREV/$UNIT_NAME"
  sudo rm -f "$UNIT_DIR/.$UNIT_NAME.new" || ok=1
  if sudo test -f "$b"; then
    sudo rm -f "$UNIT.restore" || ok=1
    if sudo cp -p "$b" "$UNIT.restore"; then
      sudo mv -f "$UNIT.restore" "$UNIT" || ok=1
    else
      ok=1
    fi
  else
    sudo rm -f "$UNIT" || ok=1
  fi
  return "$ok"
}

# ---------------------------------------------------------------- health

WHY=""
unhealthy() {
  WHY="$*"
  return 1
}

show() { systemctl show -p "$2" --value "$1" 2>/dev/null || true; }

# The running unit is really sandboxed (checked inside its own mount namespace).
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
  for p in "$HOME" /opt/pow-markets /opt/pow-web; do
    rc=0
    sudo nsenter -t "$pid" -m -- test -e "$p" || rc=$?
    [ "$rc" = 1 ] || unhealthy "$u: $p is visible in its namespace (check exited $rc, expected 1)" || return 1
  done
  return 0
}

# http_code <url>: the HTTP status code, or 000 when nothing answers.
http_code() {
  local c
  c="$(curl -s -o /dev/null --max-time 5 -w '%{http_code}' "$1" 2>/dev/null)" || true
  printf '%s' "${c:-000}"
}

# listener_is <pid>: every listener on port 8788 is 127.0.0.1:8788 and belongs to <pid> (a squatter
# on the port, while the inbox is down or next to it, is detected).
listener_is() {
  local pid="$1" out line a b c local_addr rest pids n=0
  out="$(sudo ss -ltnpH sport = :8788)" || unhealthy "ss failed" || return 1
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    read -r a b c local_addr rest <<< "$line"
    [ "$local_addr" = "127.0.0.1:8788" ] || unhealthy "port 8788 is also bound on $local_addr" || return 1
    pids="$(printf '%s' "$rest" | grep -oE 'pid=[0-9]+' | sort -u || true)"
    [ "$pids" = "pid=$pid" ] ||
      unhealthy "the listener on 127.0.0.1:8788 is not pow-inbox's MainPID $pid (${pids:-unknown})" || return 1
    n=$((n + 1))
  done <<< "$out"
  [ "$n" -ge 1 ] || unhealthy "nothing listens on 127.0.0.1:8788" || return 1
  return 0
}

# One poll; on success SNAP holds MainPID and NRestarts. The inbox answers 404 to everything it does
# not serve, so health is "404 on / and on a wrong secret path", never a 200 and never a refusal.
SNAP=""
poll_health() {
  local code pid nr
  systemctl is-active --quiet "$UNIT_NAME" || unhealthy "$UNIT_NAME is not active" || return 1
  code="$(http_code "$HEALTH_ROOT")"
  [ "$code" = 404 ] || unhealthy "GET / on 127.0.0.1:8788 answered $code (expected 404)" || return 1
  code="$(http_code "$HEALTH_IN")"
  [ "$code" = 404 ] || unhealthy "GET /in/<wrong>/report on 127.0.0.1:8788 answered $code (expected 404)" || return 1
  pid="$(show "$UNIT_NAME" MainPID)"
  nr="$(show "$UNIT_NAME" NRestarts)"
  listener_is "$pid" || return 1
  unit_sandboxed "$UNIT_NAME" "$pid" || return 1
  SNAP="$pid:$nr"
}

# Healthy = a good poll within ~30 s, then a second good poll 10 s later with the same MainPID and
# NRestarts. No retry after a mismatch.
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
  [ "$SNAP" = "$first" ] || unhealthy "pow-inbox restarted between the polls ($first -> $SNAP)" || return 1
  return 0
}

# ---------------------------------------------------------------- rollback

# Phases: pre = only staging and $OPT.new exist; etc = the unit is being written; swapped = the
# release swap has begun; done = nothing to undo.
PHASE=pre
HAD_OLD=0
OPT_NEW_PENDING=0

mark_broken() {
  if printf '%s\n' "$1" | sudo tee "$BROKEN" > /dev/null; then
    echo "$ME: wrote $BROKEN: fix things by hand, then remove it" >&2
  else
    echo "$ME: WARNING: could not write $BROKEN" >&2
  fi
}

rollback_failed() {
  echo "$ME: rollback FAILED at: $1" >&2
  echo "$ME: release dirs: $OPT, $OPT.old, $OPT.failed; previous unit in $PREV" >&2
  mark_broken "rollback failed at: $1"
  return 3
}

# Returns 1 when rolled back (and healthy), 3 when anything failed. Never exits.
rollback() {
  set +e
  sudo systemctl stop "$UNIT_NAME" || echo "$ME: warning: stopping $UNIT_NAME failed" >&2
  if [ "$HAD_OLD" != 1 ]; then
    # First install: nothing to go back to.
    sudo systemctl disable "$UNIT_NAME" || echo "$ME: warning: disabling $UNIT_NAME failed" >&2
    if sudo test -e "$OPT"; then
      sudo rm -rf "$OPT.failed"
      sudo mv -T "$OPT" "$OPT.failed" || {
        rollback_failed "mv $OPT $OPT.failed"
        return 3
      }
    fi
    restore_unit || {
      rollback_failed "restoring the previous unit from $PREV"
      return 3
    }
    sudo systemctl daemon-reload || {
      rollback_failed "systemctl daemon-reload"
      return 3
    }
    echo "$ME: first install not healthy (${WHY:-interrupted}): pow-inbox stopped and disabled, unit removed" >&2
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
  restore_unit || {
    rollback_failed "restoring the previous unit from $PREV"
    return 3
  }
  sudo systemctl daemon-reload || {
    rollback_failed "systemctl daemon-reload"
    return 3
  }
  sudo systemctl restart "$UNIT_NAME" || {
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
      echo "$ME: interrupted or failed while writing the unit: restoring the previous unit" >&2
      if ! restore_unit; then
        echo "$ME: WARNING: restoring the unit failed; the previous one is in $PREV" >&2
        mark_broken "restoring the unit after an interrupted install failed"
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

# No signal between the decision and the rollback.
fail_install() {
  trap '' INT TERM HUP
  echo "$ME: $1" >&2
  PHASE=done
  local rc=0
  rollback || rc=$?
  exit "$rc"
}

# ---------------------------------------------------------------- install

cmd_install() {
  # A previous rollback failed. Plain [ -e ] on world-readable /opt, no sudo.
  if [ -e "$BROKEN" ]; then
    die "a previous rollback failed (marker $BROKEN). Check $OPT, $OPT.old, $OPT.failed and $PREV by hand,
  fix the service, then remove the marker: sudo rm $BROKEN"
  fi
  # An interrupted earlier install left a release in $OPT.old: never deleted silently.
  if [ ! -e "$OPT" ] && [ -d "$OPT.old" ]; then
    die "previous install was interrupted: $OPT is missing and the old release is in $OPT.old.
  Put it back first: sudo mv -T $OPT.old $OPT"
  fi
  if [ -e "$OPT.old" ]; then
    die "$OPT.old exists (left by an earlier install): look at it, remove it by hand, then run install again"
  fi

  # Preflight: nothing is copied before all of this passes.
  check_node
  check_inputs
  check_credentials
  local unit_text hit
  unit_text="$(render_unit)"$'\n'

  PHASE=pre
  trap on_exit EXIT
  trap 'on_signal INT 130' INT
  trap 'on_signal TERM 143' TERM
  trap 'on_signal HUP 129' HUP

  # User-owned staging, allowlist only, scanned before any sudo.
  stage_release
  scan_tree "$STAGE"
  echo "$ME: staged release scanned: no key material"

  # Root copy (root 0700 the whole time), scanned again, then made world-readable.
  OPT_NEW_PENDING=1
  sudo rm -rf "$OPT.new"
  sudo install -d -m 0700 -o root -g root "$OPT.new"
  sudo cp -a --no-preserve=ownership "$STAGE/." "$OPT.new/"
  # The symlink scan runs as root before any chown, and chown never follows a link.
  hit="$(sudo find "$OPT.new" -type l -print -quit)" || die "symlink scan of $OPT.new failed, aborting"
  [ -z "$hit" ] || die "symlink in the copied release ($hit), aborting"
  sudo chown -R -h root:root "$OPT.new"
  scan_tree "$OPT.new" sudo
  sudo chmod -R go-w,a+rX "$OPT.new"
  sudo chmod 0755 "$OPT.new"
  rm -rf "$STAGE"
  STAGE=""

  # Sandbox probe (the new release, still at $OPT.new) before anything under /etc is written.
  sandbox_checks "$OPT_REAL.new" yes || die "not installing: the sandbox check failed (nothing under /etc was changed)"

  # Backup, then the unit.
  if ! sudo test -d "$UNIT_DIR"; then sudo install -d -m 0755 -o root -g root "$UNIT_DIR"; fi
  backup_unit
  PHASE=etc
  sudo_write "$UNIT" 644 "$unit_text"
  sudo systemctl daemon-reload

  # Swap. The phase is set before each move, so a signal right after it is rolled back.
  if sudo test -d "$OPT"; then HAD_OLD=1; fi
  PHASE=swapped
  if [ "$HAD_OLD" = 1 ]; then sudo mv -T "$OPT" "$OPT.old"; fi
  sudo mv -T "$OPT.new" "$OPT"
  OPT_NEW_PENDING=0

  # Enable, then restart; health or rollback.
  sudo systemctl reset-failed "$UNIT_NAME" || true
  sudo systemctl enable "$UNIT_NAME" || true
  sudo systemctl restart "$UNIT_NAME" || true
  check_health || fail_install "pow-inbox not healthy: $WHY"

  PHASE=done
  sudo rm -rf "$OPT.old"
  echo "$ME: pow-inbox installed and healthy: 127.0.0.1:8788 answers 404 to / and to a wrong secret path"
  echo "$ME: previous unit (if any) is kept in $PREV"
}

# ---------------------------------------------------------------- status / stop

cmd_status() {
  sudo systemctl --no-pager --lines=0 status "$UNIT_NAME" || true
  echo "--- recent logs"
  # The inbox never logs the secret or tokens; this sed is only a backstop.
  { sudo journalctl --no-pager -n 15 -u pow-inbox || true; } |
    sed -E 's#/in/[A-Za-z0-9_-]{16,}#/in/REDACTED#g' || true
  echo "--- health (127.0.0.1:8788, never the real secret)"
  echo "GET /                    -> $(http_code "$HEALTH_ROOT") (expected 404)"
  echo "GET /in/<wrong>/report   -> $(http_code "$HEALTH_IN") (expected 404)"
}

cmd_stop() {
  sudo systemctl stop "$UNIT_NAME"
  echo "$ME: pow-inbox stopped (release, unit and credentials stay; Caddy answers 404 on /in/* meanwhile)"
}

# ---------------------------------------------------------------- recent (read-only view, §14.6)

RECENT_TMP=""
recent_cleanup() {
  local rc=$?
  trap - EXIT
  trap '' INT TERM HUP
  set +e
  [ -z "$RECENT_TMP" ] || sudo rm -rf -- "$RECENT_TMP"
  exit "$rc"
}

RECENT_MAX=67108864 # 64 MiB per file

# recent_copy_one <src> <dst>: a bounded copy of one live file as root. The live file is opened
# without following links (nofollow) and without blocking (a FIFO), reads at most 65 MiB, and the copy
# must be a regular file of at most 64 MiB (the database at least 1 byte; an idle -wal may be empty): a link, FIFO, device or oversized file is refused
# (exit 3, no retry). The live file is named directly in the sudo command (never sh -c).
recent_copy_one() {
  local src="$1" dst="$2" minimum="$3" size
  if sudo test -L "$src" || ! sudo test -f "$src"; then
    echo "$ME: recent: ${src##*/} is not a regular file, refusing" >&2
    return 3
  fi
  sudo dd if="$src" of="$dst" iflag=nofollow,nonblock bs=1M count=65 status=none || return 1
  size="$(sudo stat -c %s -- "$dst")" || return 1
  [[ $size =~ ^[0-9]+$ ]] || return 1
  if [ "$size" -gt "$RECENT_MAX" ]; then
    echo "$ME: recent: ${src##*/} is larger than 64 MiB, refusing" >&2
    return 3
  fi
  [ "$size" -ge "$minimum" ] || return 1
  return 0
}

# Copies inbox.sqlite and, if there is one, inbox.sqlite-wal (never -shm: sqlite rebuilds it) from the
# live state directory into <dst> (a fresh, empty directory per attempt). The live files are only read.
recent_copy() {
  local live="$1" dst="$2" rc
  recent_copy_one "$live/inbox.sqlite" "$dst/inbox.sqlite" 1 || return $?
  if sudo test -e "$live/inbox.sqlite-wal" || sudo test -L "$live/inbox.sqlite-wal"; then
    rc=0
    recent_copy_one "$live/inbox.sqlite-wal" "$dst/inbox.sqlite-wal" 0 || rc=$?
    # a -wal that vanished meanwhile (a checkpoint on stop) is not an error: the main file has it all
    if [ "$rc" != 0 ]; then
      if [ "$rc" = 3 ] || sudo test -e "$live/inbox.sqlite-wal"; then return "$rc"; fi
      sudo rm -f -- "$dst/inbox.sqlite-wal"
    fi
  fi
  return 0
}

cmd_recent() {
  local sd live attempt rc
  if [ ! -f "$UNIT" ] || [ ! -x "$OPT/node/bin/node" ] || [ ! -f "$OPT/oracle/src/inbox/recent.ts" ]; then
    echo "$ME: pow-inbox is not installed (run install first)" >&2
    exit 2
  fi
  sd="$(show "$UNIT_NAME" StateDirectory)"
  sd="${sd%% *}"
  [[ $sd =~ ^[A-Za-z0-9_.-]+$ ]] || {
    echo "$ME: pow-inbox is not installed (no StateDirectory)" >&2
    exit 2
  }
  # DynamicUser: the real directory is /var/lib/private/<name> behind the /var/lib/<name> link
  live="$SYS/var/lib/private/$sd"
  sudo test -f "$live/inbox.sqlite" || die "no inbox database yet in the state directory of pow-inbox"

  RECENT_TMP="$(sudo mktemp -d)" || die "mktemp failed"
  [ -n "$RECENT_TMP" ] || die "mktemp returned nothing"
  trap recent_cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP

  attempt=0
  while [ "$attempt" -lt 3 ]; do
    attempt=$((attempt + 1))
    rc=0
    # a fresh 0700 directory per attempt: nothing of an earlier (inconsistent) copy, not even a -shm
    sudo mkdir -m 700 -- "$RECENT_TMP/$attempt" || die "mkdir failed"
    recent_copy "$live" "$RECENT_TMP/$attempt" || rc=$?
    [ "$rc" != 3 ] || exit 3
    [ "$rc" = 0 ] || rc=1
    if [ "$rc" = 0 ]; then
      # exit 4: the copy fails PRAGMA quick_check (taken while the inbox was writing): copy again
      (cd "$OPT" && sudo "$OPT/node/bin/node" "$OPT/oracle/src/inbox/recent.ts" \
        --db "$RECENT_TMP/$attempt/inbox.sqlite" --limit "$RECENT_N") || rc=$?
      [ "$rc" = 4 ] || exit "$rc"
    fi
  done
  die "inbox database snapshot inconsistent, try again"
}

# export-pick: the copy and quick_check of `recent`, then oracle/src/inbox/export-pick.ts as root on the copy.
# The JSON goes to stdout and is written by THIS shell (so the file belongs to the invoking user, 0600) to a temp
# file in ~/inbox-export, then renamed to <storm>.json once the run succeeded. Only PICK blocks are in it.
cmd_export_pick() {
  local sd live attempt rc dir args
  if [ ! -f "$UNIT" ] || [ ! -x "$OPT/node/bin/node" ] || [ ! -f "$OPT/oracle/src/inbox/export-pick.ts" ]; then
    echo "$ME: pow-inbox is not installed (run install first)" >&2
    exit 2
  fi
  sd="$(show "$UNIT_NAME" StateDirectory)"
  sd="${sd%% *}"
  [[ $sd =~ ^[A-Za-z0-9_.-]+$ ]] || {
    echo "$ME: pow-inbox is not installed (no StateDirectory)" >&2
    exit 2
  }
  live="$SYS/var/lib/private/$sd"
  sudo test -f "$live/inbox.sqlite" || die "no inbox database yet in the state directory of pow-inbox"

  dir="$HOME/inbox-export"
  [ ! -L "$dir" ] || die "$dir is a link, refusing"
  (umask 077 && mkdir -p -- "$dir") || die "cannot create $dir"
  chmod 700 -- "$dir" || die "cannot protect $dir"
  EXPORT_TMP="$dir/.export-$$.tmp"
  [ ! -e "$EXPORT_TMP" ] || die "$EXPORT_TMP exists, refusing"

  RECENT_TMP="$(sudo mktemp -d)" || die "mktemp failed"
  [ -n "$RECENT_TMP" ] || die "mktemp returned nothing"
  trap 'rc=$?; rm -f -- "$EXPORT_TMP"; (exit "$rc"); recent_cleanup' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP

  args=(--storm "$EXPORT_STORM")
  [ -z "$EXPORT_RUN" ] || args+=(--run "$EXPORT_RUN")
  attempt=0
  while [ "$attempt" -lt 3 ]; do
    attempt=$((attempt + 1))
    rc=0
    sudo mkdir -m 700 -- "$RECENT_TMP/$attempt" || die "mkdir failed"
    recent_copy "$live" "$RECENT_TMP/$attempt" || rc=$?
    [ "$rc" != 3 ] || exit 3
    [ "$rc" = 0 ] || rc=1
    if [ "$rc" = 0 ]; then
      # exit 4: the copy fails PRAGMA quick_check (taken while the inbox was writing): copy again
      (umask 077 && cd "$OPT" && sudo "$OPT/node/bin/node" "$OPT/oracle/src/inbox/export-pick.ts" \
        --db "$RECENT_TMP/$attempt/inbox.sqlite" "${args[@]}" > "$EXPORT_TMP") || rc=$?
      if [ "$rc" = 0 ]; then
        chmod 600 -- "$EXPORT_TMP"
        mv -f -- "$EXPORT_TMP" "$dir/$EXPORT_STORM.json"
        echo "$ME: export-pick: wrote $dir/$EXPORT_STORM.json (0600); delete it after use"
        exit 0
      fi
      rm -f -- "$EXPORT_TMP"
      [ "$rc" = 4 ] || exit "$rc"
    fi
  done
  die "inbox database snapshot inconsistent, try again"
}

case "$CMD" in
  check) cmd_check ;;
  secrets) cmd_secrets ;;
  rotate) cmd_rotate ;;
  handoff-done) cmd_handoff_done ;;
  install) cmd_install ;;
  status) cmd_status ;;
  stop) cmd_stop ;;
  recent) cmd_recent ;;
  export-pick) cmd_export_pick ;;
esac
