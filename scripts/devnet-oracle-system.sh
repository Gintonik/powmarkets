#!/usr/bin/env bash
# Install / update the pow.markets automatic-settlement system on the dev server: three checkers
# (pow-oracle-signer@a|b|c, DynamicUser, outbound HTTPS only) and three key holders (pow-oracle-key@a|b|c,
# DynamicUser, no network at all), each with its socket. Operator only, after approval. Run it as your
# own user (never with sudo in front): it calls sudo itself where needed. No prompts.
# Spec: docs/oracle.md §19.5 with §19.7b items 15, 17 and 18. Same F/G/H rules and the same shape as
# scripts/devnet-inbox-system.sh and scripts/devnet-display-system.sh. Release: /opt/pow-oracle. It never touches
# /opt/pow-markets, /opt/pow-web, /opt/pow-inbox, /opt/pow-display or their units, except `switch-keeper`, which
# goes through scripts/devnet-services-system.sh.
#
#   check                          sandbox probes per instance a, b, c (checker block, key holder block), the socket
#                                  gates (throwaway socket units with the real group and mode), NTP
#   creds                          create the three IPC tokens ONCE (refuses if any exists), root 0400, never printed
#   creds --meteofrance-key <file> (owner's go; docs/oracle.md section 20.22) copy the Meteo-France API key file into
#                                  /etc/credstore/meteofrance-apikey (root 0400) with the user-fd copy of G7: this
#                                  shell opens the file, root never names the path; refuses if the credential exists;
#                                  the value is never printed. `install` then adds LoadCredential=meteofrance-apikey
#                                  to the checker template (only if that file exists at install time)
#   creds --oracle-keys [--keep-hand-keys] --confirm  (owner's go; the ONLY path that reads keys/oracle-*.json) copy keys/oracle-*.json to oracle-signer-a|b|c-key, matched BY PUBLIC KEY to
#                                  config.oracleSigners (never by file name); root never opens a path under keys/
#                                  --keep-hand-keys (devnet/localnet only; docs/oracle.md §20.15): open markets on a manual source do
#                                  not refuse; they are printed as staying on hand settlement and recorded (ids only) in
#                                  /etc/pow-markets/keep-hand-keys.log. A chain-read failure still refuses. The hand key files stay
#   retire-hand-keys --confirm     (owner's go; cutover) shred keys/oracle-*.json as the user once the credentials hold the same
#                                  public keys and no manual-source market is open; list stray copies in $HOME
#   reset-keyd --confirm           after a restore of the server: stop the key holders, move their state aside
#                                  (never delete), start them fresh (new sign epoch)
#   install                        build, stage (allowlist only), scan, root-owned copy to /opt/pow-oracle.new,
#                                  probes, env files, sysusers, tmpfiles, four template units, swap, enable, health;
#                                  rollback on failure. Does NOT switch the keeper
#   switch-keeper --to signers [--keep-hand-keys] --confirm   (owner's go; --keep-hand-keys, devnet/localnet only, lets the switch
#                                  happen while keys/oracle-*.json still exist: docs/oracle.md §20.15. Existence by name only; printed and recorded.
#                                  It also turns the open-manual-market refusal into a printed, recorded note: those markets stay on hand settlement)
#   (install has no open-manual guard; retire-hand-keys keeps its full guard, with or without any of the above)
#   switch-keeper --to none --confirm   (owner's go) goes through scripts/devnet-services-system.sh install --observation ...
#   status                         unit and socket states, NRestarts, recent log lines (redacted), each health.json
#   verify [--market N]            read-only end-to-end proof; exit 0 only if everything holds
#   verify --recording <source_id> read-only (§20.14.1): from the three health.json files only, is the depth source's
#                                  recording rule met on the anchors (three consecutive boundaries, identical mm on
#                                  a, b, c)? Reads no key, no credential, no keys/ path. The history backtest and the
#                                  ok:false check are not in health.json and stay a separate, human step
#   stop                           switch the keeper to none (if it is on signers), then stop services and sockets
#
# POW_SYS_ROOT (tests only, default empty, needs POW_TEST_ALLOW_SYS_ROOT=1 in the environment) is prefixed to
# every system path written or checked. Paths named inside the units and inside probes (systemd-run, nsenter) are
# the real ones.
set -euo pipefail

ME="devnet-oracle-system"
die() {
  echo "$ME: $*" >&2
  exit 1
}
USAGE="usage: scripts/devnet-oracle-system.sh {check|creds|creds --meteofrance-key FILE|creds --oracle-keys [--keep-hand-keys] --confirm|retire-hand-keys --confirm|reset-keyd --confirm|install|switch-keeper --to signers|none [--keep-hand-keys] --confirm|status|verify [--market N|--recording SOURCE_ID]|stop}"

[ "$(id -u)" != 0 ] || die "run this as your own user, not as root or with sudo in front: it calls sudo itself"

# The test seam and HOME are settled before anything else runs.
SYS_RAW="${POW_SYS_ROOT:-}"
SYS="$SYS_RAW"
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
HOME0="$HOME"
readonly SYS SYS_RAW HOME0

# Optional network credentials (docs/oracle.md section 20.22, and the keyed networks after it): ONE list. Each is a
# systemd credential given to the checker template (and the display recorder) only if /etc/credstore/<name> exists at
# install time, and refused on a key holder or the keeper. NET_CRED_FLAGS are the `creds` options that create them.
NET_CRED_NAMES=(meteofrance-apikey)
NET_CRED_FLAGS=(--meteofrance-key)
NET_CRED_LABELS=("the Meteo-France API key")
if [ -n "${POW_TEST_NET_CREDS:-}" ]; then
  # tests only: extra throwaway credential names, honoured only under the POW_SYS_ROOT seam
  [ -n "$SYS" ] || die "POW_TEST_NET_CREDS is for tests (it needs POW_SYS_ROOT), refusing"
  for _n in $POW_TEST_NET_CREDS; do
    [[ $_n =~ ^[a-z][a-z0-9-]{3,40}$ ]] || die "POW_TEST_NET_CREDS: bad name, refusing"
    NET_CRED_NAMES+=("$_n")
    NET_CRED_FLAGS+=("--$_n")
    NET_CRED_LABELS+=("the $_n credential")
  done
  unset _n
fi
NET_IDX=-1
# net_cred_index <creds option>: sets NET_IDX to its place in the list, returns 1 if it is not one of them
net_cred_index() {
  local k
  for k in "${!NET_CRED_FLAGS[@]}"; do
    if [ "${NET_CRED_FLAGS[$k]}" = "$1" ]; then
      NET_IDX="$k"
      return 0
    fi
  done
  return 1
}
is_net_cred() { # <name>
  local n
  for n in "${NET_CRED_NAMES[@]}"; do [ "$n" != "$1" ] || return 0; done
  return 1
}

# Arguments are parsed before anything else runs (a usage error touches nothing).
CMD="${1:-}"
[ $# -gt 0 ] && shift
CREDS_KEYS=0
CREDS_NET=-1
CREDS_NET_FILE=""
SWITCH_TO=""
VERIFY_MARKET=""
VERIFY_RECORDING=""
KEEP_HAND_KEYS=0
case "$CMD" in
  check | install | status | stop)
    [ $# -eq 0 ] || die "$USAGE"
    ;;
  creds)
    if [ $# -ge 1 ] && [ "$1" = "--oracle-keys" ]; then
      if [ $# -eq 3 ] && [ "$2" = "--keep-hand-keys" ]; then
        KEEP_HAND_KEYS=1
        set -- "$1" "$3"
      fi
      [ $# -eq 2 ] && [ "$2" = "--confirm" ] ||
        die "creds --oracle-keys copies the hand-settlement keys into the credstore and needs the owner's go (decision D40). Re-run with --confirm ($USAGE)"
      CREDS_KEYS=1
    elif [ $# -ge 1 ] && net_cred_index "$1"; then
      [ $# -eq 2 ] && [ -n "$2" ] || die "creds $1 needs exactly one file path ($USAGE)"
      CREDS_NET="$NET_IDX"
      # a relative path means relative to where the operator stands, not to the repo root this script moves to below
      case "$2" in
        /*) CREDS_NET_FILE="$2" ;;
        *) CREDS_NET_FILE="$PWD/$2" ;;
      esac
    else
      [ $# -eq 0 ] || die "$USAGE"
    fi
    ;;
  retire-hand-keys)
    [ $# -eq 1 ] && [ "$1" = "--confirm" ] ||
      die "retire-hand-keys shreds keys/oracle-*.json for good and needs the owner's go. Re-run with --confirm ($USAGE)"
    ;;
  reset-keyd)
    [ $# -eq 1 ] && [ "$1" = "--confirm" ] ||
      die "reset-keyd moves the key holders' sign record aside, so they sit out running markets. Re-run with --confirm after a restore of the server ($USAGE)"
    ;;
  switch-keeper)
    [ $# -ge 2 ] && [ "$1" = "--to" ] || die "$USAGE"
    if [ $# -eq 4 ] && [ "$3" = "--keep-hand-keys" ] && [ "$2" = signers ]; then
      KEEP_HAND_KEYS=1
      set -- "$1" "$2" "$4"
    fi
    [ $# -eq 3 ] && [ "$3" = "--confirm" ] ||
      die "switch-keeper changes how the keeper settles markets and needs the owner's go. Re-run with --confirm ($USAGE)"
    case "$2" in
      signers | none) SWITCH_TO="$2" ;;
      *) die "$USAGE" ;;
    esac
    ;;
  verify)
    if [ $# -eq 2 ] && [ "$1" = "--market" ]; then
      [[ $2 =~ ^[0-9]+$ ]] || die "$USAGE (the market id must be a plain number)"
      VERIFY_MARKET="$2"
    elif [ $# -eq 2 ] && [ "$1" = "--recording" ]; then
      [[ $2 =~ ^[0-9]{1,5}$ ]] || die "$USAGE (the source id must be a plain number)"
      VERIFY_RECORDING="$2"
    else
      [ $# -eq 0 ] || die "$USAGE"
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

INSTANCES=(a b c)
OPT_REAL="/opt/pow-oracle" # as named in the units
OPT="$SYS$OPT_REAL"
ETC="$SYS/etc/pow-markets"
PREV="$ETC/prev-oracle" # not prev/, prev-web/, prev-inbox/ or prev-display/: those belong to the other installers
CREDSTORE="$SYS/etc/credstore"
UNIT_DIR="$SYS/etc/systemd/system"
SYSUSERS_CONF="$SYS/etc/sysusers.d/pow-oracle.conf"
TMPFILES_CONF="$SYS/etc/tmpfiles.d/pow-oracle.conf"
SRC_DIR="services/systemd/system"
UNIT_FILES=("pow-oracle-signer@.service" "pow-oracle-signer@.socket" "pow-oracle-key@.service" "pow-oracle-key@.socket")
SIGNER_SRC="$SRC_DIR/pow-oracle-signer@.service"
KEY_SRC="$SRC_DIR/pow-oracle-key@.service"
KEEPER_SRC="$SRC_DIR/pow-keeper.service"
NODE_IN_UNIT="$OPT_REAL/node/bin/node" # as seen inside a unit's own mount namespace
SERVICES_INSTALLER="$REPO/scripts/devnet-services-system.sh"
BROKEN="$OPT.INSTALL-BROKEN" # written when a rollback or a restore failed
KEYD_DIR="oracle/src/keyd"
KEYD_HASHES="$KEYD_DIR/FILES.sha256"
PROBE_RUN_REAL="/run/pow-oracle-probe" # throwaway socket directories of `check`
GROUPS_ALL=(pow-oracle-ipc pow-oracle-key-a pow-oracle-key-b pow-oracle-key-c)

idx_of() { case "$1" in a) echo 0 ;; b) echo 1 ;; c) echo 2 ;; esac; }
tok_name() { echo "oracle-ipc-token-$1"; }
key_name() { echo "oracle-signer-$1-key"; }
CRED_NAMES=()
for _i in "${INSTANCES[@]}"; do CRED_NAMES+=("$(tok_name "$_i")" "$(key_name "$_i")"); done
unset _i
# Every credential id this system keeps, for the scan of the other units of the host (round 9: built from the lists
# above, not copied): the optional network keys, the oracle tokens and keys, and the keeper's key (another installer's).
KEEPER_CRED_NAME=keeper-key
OWN_CREDS=("${NET_CRED_NAMES[@]}" "${CRED_NAMES[@]}" "$KEEPER_CRED_NAME")
is_own_cred() { # <id>
  local n
  for n in "${OWN_CREDS[@]}"; do [ "$n" != "$1" ] || return 0; done
  return 1
}

if [ -n "$SYS" ]; then
  echo "$ME: WARNING: POW_SYS_ROOT=$SYS is set (tests only): system paths are prefixed with it" >&2
fi

# ---------------------------------------------------------------- small helpers

# sudo_write <path> <mode> <content>: never wider than <mode>, not even briefly; atomic replace (F9). The content
# goes through stdin (never argv). The temp name is always fresh: uutils install fails when a /dev/stdin target
# already exists.
sudo_write() {
  local dst="$1" tmp
  tmp="$(dirname "$1")/.$(basename "$1").new"
  sudo rm -f "$tmp"
  printf '%s' "$3" | sudo install -m "$2" -o root -g root /dev/stdin "$tmp"
  sudo mv -f "$tmp" "$dst"
}

show() { systemctl show -p "$2" --value "$1" 2> /dev/null || true; }

# The hardening block of a unit: non-comment lines after '# --- <marker>' up to [Install].
hardening_block() {
  awk -v m="$2" '
    $0 ~ ("^[[:space:]]*# --- " m) { on = 1; next }
    on && /^[[:space:]]*\[Install\]/ { exit }
    on {
      sub(/^[[:space:]]+/, ""); sub(/[[:space:]]+$/, "")
      if ($0 == "" || $0 ~ /^[#;]/) next
      print
    }' "$1"
}

# list_credstore <array name>: the names directly inside the credstore (NUL-separated through a temp file, so odd
# names stay intact and a failing find is noticed). Odd names are refused.
list_credstore() {
  local -n _out="$1"
  local tmp name
  _out=()
  sudo test -d "$CREDSTORE" || return 0
  tmp="$(mktemp)" || die "mktemp failed"
  if ! sudo find "$CREDSTORE" -mindepth 1 -maxdepth 1 -printf '%f\0' > "$tmp"; then
    rm -f "$tmp"
    die "cannot list $CREDSTORE"
  fi
  mapfile -d '' _out < "$tmp"
  rm -f "$tmp"
  for name in ${_out[@]+"${_out[@]}"}; do
    [[ $name =~ ^[A-Za-z0-9_][A-Za-z0-9._-]*$ ]] ||
      die "unexpected name in /etc/credstore (${name//[^[:print:]]/?}), refusing: look at it by hand"
  done
}

# The credentials that exist are regular files, root-owned, mode 0400 (0600 also accepted).
check_cred_files() {
  local n info
  for n in "${CRED_NAMES[@]}" "${NET_CRED_NAMES[@]}"; do
    sudo test -e "$CREDSTORE/$n" || continue
    info="$(sudo stat -c '%a %u:%g' "$CREDSTORE/$n")" || die "cannot stat /etc/credstore/$n"
    case "$info" in
      "400 0:0" | "600 0:0") ;;
      *) die "/etc/credstore/$n must be root:root mode 0400 or 0600 (found: $info), refusing" ;;
    esac
  done
}

# ---------------------------------------------------------------- config (public values only) and base58

B58_JS='
const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const b58enc = (b) => {
  let n = 0n;
  for (const x of b) n = n * 256n + BigInt(x);
  let s = "";
  while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; }
  for (const x of b) { if (x !== 0) break; s = "1" + s; }
  return s;
};
const b58dec = (s) => {
  let n = 0n;
  for (const c of s) { const i = A.indexOf(c); if (i < 0) return null; n = n * 58n + BigInt(i); }
  let h = n.toString(16);
  if (h.length % 2) h = "0" + h;
  const body = n === 0n ? [] : [...Buffer.from(h, "hex")];
  let z = 0;
  for (const c of s) { if (c !== "1") break; z++; }
  return Buffer.from([...new Array(z).fill(0), ...body]);
};
'

# Prints: "cluster <name>", "program <b58> <hex>", "signer <0|1|2> <b58> <hex>". Public values only.
CONFIG_JS="$B58_JS"'
const fs = require("node:fs");
const fail = (m) => { console.error("config: " + m); process.exit(1); };
let c;
try { c = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch { fail("config/devnet.json is missing or not JSON"); }
if (c === null || typeof c !== "object" || Array.isArray(c)) fail("config/devnet.json is not an object");
const key32 = (v, what) => {
  if (typeof v !== "string") fail(what + " is missing");
  const b = b58dec(v.trim());
  if (b === null || b.length !== 32) fail(what + " is not a base58 public key");
  return [v.trim(), b.toString("hex")];
};
if (c.cluster !== "devnet") fail("cluster must be devnet");
const [pb, ph] = key32(c.programId, "programId");
const sigs = typeof c.oracleSigners === "string" ? c.oracleSigners.split(",") : [];
if (sigs.length !== 3) fail("oracleSigners must list exactly three public keys");
const out = ["cluster devnet", "program " + pb + " " + ph];
const seen = new Set();
sigs.forEach((s, i) => {
  const [b, h] = key32(s, "oracleSigners[" + i + "]");
  if (seen.has(b)) fail("oracleSigners lists a key twice");
  seen.add(b);
  out.push("signer " + i + " " + b + " " + h);
});
process.stdout.write(out.join("\n") + "\n");
'

# One keypair file (a JSON array of 64 integers) on stdin: prints its PUBLIC key (derived from the seed) in base58 and
# nothing else, whatever the input. The message on failure never holds input.
DERIVE_JS="$B58_JS"'
const t = require("node:fs").readFileSync(0, "utf8");
let a;
try { a = JSON.parse(t); } catch { console.error("not a keypair file"); process.exit(1); }
if (!Array.isArray(a) || a.length !== 64 || !a.every((x) => Number.isInteger(x) && x >= 0 && x <= 255)) {
  console.error("not a keypair file");
  process.exit(1);
}
// The public key is RE-DERIVED from the 32-byte seed (Ed25519) and the embedded half must equal it: a file whose
// halves disagree would install a key that does not sign as the configured signer. The seed is never printed.
const c = require("node:crypto");
let derived;
try {
  const pre = Buffer.from("302e020100300506032b657004220420", "hex");
  const priv = c.createPrivateKey({ key: Buffer.concat([pre, Buffer.from(a.slice(0, 32))]), format: "der", type: "pkcs8" });
  derived = c.createPublicKey(priv).export({ format: "der", type: "spki" }).subarray(-32);
} catch { console.error("not a keypair file"); process.exit(1); }
if (!derived.equals(Buffer.from(a.slice(32)))) { console.error("the public half does not match the seed"); process.exit(1); }
process.stdout.write(b58enc(derived) + "\n");
'

CLUSTER=""
SIGNER_B58=()
SIGNER_HEX=()
PROGRAM_B58=""
PROGRAM_HEX=""
config_load() {
  local out kind a b c
  [ -f config/devnet.json ] || die "config/devnet.json is missing"
  out="$(node -e "$CONFIG_JS" config/devnet.json)" || die "config/devnet.json is not usable (see above)"
  SIGNER_B58=()
  SIGNER_HEX=()
  while read -r kind a b c; do
    case "$kind" in
      cluster) CLUSTER="$a" ;;
      program)
        PROGRAM_B58="$a"
        PROGRAM_HEX="$b"
        ;;
      signer)
        SIGNER_B58[a]="$b"
        SIGNER_HEX[a]="$c"
        ;;
    esac
  done <<< "$out"
  [ "${#SIGNER_B58[@]}" = 3 ] && [[ $PROGRAM_HEX =~ ^[0-9a-f]{64}$ ]] || die "unexpected config output, refusing"
}

# The guarded .env (F8): RPC_URL comes from it only, after scripts/devnet/lib.sh has proven the cluster is devnet.
valid_rpc_url() {
  local re='^https://[A-Za-z0-9.:/?=_-]+$'
  [[ $1 =~ $re ]] || return 1
  case "$1" in
    https://devnet.helius-rpc.com/* | https://api.devnet.solana.com | https://api.devnet.solana.com/*) ;;
    *) return 1 ;;
  esac
}
ENV_LOADED=0
load_env() {
  [ "$ENV_LOADED" = 0 ] || return 0
  unset RPC_URL
  # shellcheck source=devnet/lib.sh
  . "$REPO/scripts/devnet/lib.sh"
  [ "${POW_SYS_ROOT:-}" = "$SYS_RAW" ] || die "POW_SYS_ROOT was changed by .env, refusing"
  [ "$HOME" = "$HOME0" ] || die "HOME was changed by .env, refusing"
  valid_rpc_url "${RPC_URL:-}" || die "RPC_URL in .env is not a plain https devnet URL, refusing"
  ENV_LOADED=1
}

# ---------------------------------------------------------------- groups, throwaway sockets

# The groups the units need (sysusers). Written before the probes, like the display installer's user: a group is
# the one thing the socket-gate probes cannot do without. Idempotent; a rollback leaves it (harmless).
ensure_groups() {
  local g conf=""
  for g in "${GROUPS_ALL[@]}"; do conf+="g $g -"$'\n'; done
  if ! sudo test -d "$(dirname "$SYSUSERS_CONF")"; then sudo install -d -m 0755 -o root -g root "$(dirname "$SYSUSERS_CONF")"; fi
  sudo_write "$SYSUSERS_CONF" 644 "$conf"
  sudo systemd-sysusers "$SYSUSERS_CONF"
  for g in "${GROUPS_ALL[@]}"; do
    getent group "$g" > /dev/null 2>&1 || die "systemd-sysusers did not create the group $g"
  done
}

PROBE_UNITS=()
probe_cleanup() {
  local u
  for u in ${PROBE_UNITS[@]+"${PROBE_UNITS[@]}"}; do
    sudo systemctl stop "$u.socket" "$u.service" > /dev/null 2>&1 || true
    sudo systemctl reset-failed "$u.socket" "$u.service" > /dev/null 2>&1 || true
  done
  PROBE_UNITS=()
  # SYS is empty in production (it is only the tests' fake-root prefix): guard the probe directory itself
  local d="$SYS${PROBE_RUN_REAL:?}"
  if [ "${d##*/}" = pow-oracle-probe ]; then sudo rm -rf -- "$d" > /dev/null 2>&1 || true; fi
}

# ---------------------------------------------------------------- sandbox probe

# probe <expected exit code> <command...>: runs the command in a transient unit as a fresh DynamicUser with the
# whole hardening block of the unit PROBE_KIND names (signer | key | keeper), or with no block at all (plain), plus
# the PROBE_EXTRA properties. The exit code must match exactly, or (PROBE_NONZERO=1) the command must merely fail
# (a blocked connect may time out, be refused or have no route); PROBE_WANT_MSG demands a text in the output.
# Commands never carry secret values.
PROBE_KIND=signer
PROBE_EXTRA=()
PROBE_OUT=""
PROBE_WANT_MSG=""
PROBE_NONZERO=0
probe() {
  local want="$1" line rc=0 msg="$PROBE_WANT_MSG" nz="$PROBE_NONZERO" src="" marker=hardening
  local props=(-p DynamicUser=yes) block=()
  shift
  PROBE_WANT_MSG=""
  PROBE_NONZERO=0
  case "$PROBE_KIND" in
    signer) src="$SIGNER_SRC" ;;
    key)
      src="$KEY_SRC"
      marker=isolation
      ;;
    keeper) src="$KEEPER_SRC" ;;
    plain) src="" ;;
    *) die "internal: unknown probe kind $PROBE_KIND" ;;
  esac
  if [ -n "$src" ]; then
    [ -f "$src" ] || {
      echo "$ME: $src missing" >&2
      return 1
    }
    mapfile -t block < <(hardening_block "$src" "$marker")
    [ "${#block[@]}" -gt 0 ] || {
      echo "$ME: $src has no '# --- $marker' block" >&2
      return 1
    }
    for line in "${block[@]}"; do props+=(-p "$line"); done
  fi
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

# Connecting to a public host from outside the sandbox (positive control: without it a blocked connect proves nothing).
outside_https_ok() {
  timeout 5 bash -c 'exec 3<>/dev/tcp/1.1.1.1/443' > /dev/null 2>&1
}

# net_denied <host/port>...: each connect must fail inside the current probe (PROBE_KIND, PROBE_EXTRA).
net_denied() {
  local t failed=0
  for t in "$@"; do
    PROBE_NONZERO=1
    probe 1 timeout 5 bash -c 'exec 3<>/dev/tcp/'"$t" || failed=1
  done
  return "$failed"
}

# opt_listing <allowed names, space separated with a leading and trailing space>: nothing else is visible under /opt.
opt_listing() {
  local allowed="$1" seen failed=0
  if probe 0 ls -A /opt; then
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
  return "$failed"
}

# other_credential_probes <own credential name>: of the six oracle credentials, none but its own can be read, neither
# through its credentials directory nor by path.
other_credential_probes() {
  local own="$1" n failed=0
  for n in "${CRED_NAMES[@]}"; do
    [ "$n" != "$own" ] || continue
    # shellcheck disable=SC2016
    probe 1 sh -c 'test -r "$CREDENTIALS_DIRECTORY/'"$n"'"' || failed=1
    probe 1 test -r "/etc/credstore/$n" || failed=1
  done
  return "$failed"
}

# Probes common to both kinds: the other releases, $HOME and every credstore name but the unit's own.
isolation_probes() {
  local rel="$1" bind="$2" own="$3" failed=0 name allowed=" pow-oracle "
  local names=()
  probe 1 test -e "$HOME" || failed=1
  probe 1 test -e /opt/pow-markets || failed=1
  probe 1 test -e /opt/pow-web || failed=1
  probe 1 test -e /opt/pow-inbox || failed=1
  probe 1 test -e /opt/pow-display || failed=1
  [ "$bind" != yes ] || allowed+="$(basename "$rel") "
  opt_listing "$allowed" || failed=1
  list_credstore names
  for name in ${names[@]+"${names[@]}"}; do
    [ "$name" != "$own" ] || continue
    probe 1 test -e "/etc/credstore/$name" || failed=1
  done
  return "$failed"
}

# checker_probes <instance> <release as named in the unit, or empty> <yes|"">: one checker, its whole block.
checker_probes() {
  local i="$1" rel="$2" bind="$3" failed=0 tok
  tok="$(tok_name "$i")"
  PROBE_KIND=signer
  PROBE_EXTRA=()
  [ "$bind" != yes ] || PROBE_EXTRA+=("BindReadOnlyPaths=$rel")
  # Its own token: the real credential when it exists, else a dummy one (the probe only tests who can read what).
  if sudo test -f "$CREDSTORE/$tok"; then PROBE_EXTRA+=("LoadCredential=$tok"); else PROBE_EXTRA+=("SetCredential=$tok:probe"); fi
  echo "$ME: checker $i"
  probe 0 test -r /etc/os-release || failed=1 # positive control: the probe really runs
  if [ -n "$rel" ]; then
    probe 0 test -r "$rel/oracle/dist/oracle/src/signer/main.js" || failed=1
    probe 0 "$rel/node/bin/node" --version || failed=1
  fi
  # Its one credential arrives through $CREDENTIALS_DIRECTORY only (the single quotes are deliberate).
  # shellcheck disable=SC2016
  probe 0 sh -c 'test -r "$CREDENTIALS_DIRECTORY/'"$tok"'" && test -s "$CREDENTIALS_DIRECTORY/'"$tok"'"' || failed=1
  probe 1 test -r "/etc/credstore/$tok" || failed=1
  other_credential_probes "$tok" || failed=1
  isolation_probes "$rel" "$bind" "$tok" || failed=1
  # Network: outbound HTTPS works; loopback services, [::1] and the private ranges do not; only the stub answers.
  probe 0 timeout 5 bash -c 'exec 3<>/dev/tcp/1.1.1.1/443' || failed=1
  probe 0 timeout 5 bash -c 'exec 3<>/dev/tcp/127.0.0.53/53' || failed=1
  local t targets=()
  for t in 2019 8787 8788 8789 8790; do targets+=("127.0.0.1/$t" "::1/$t"); done
  targets+=(10.0.0.1/80 172.16.0.1/80 192.168.0.1/80 100.64.0.1/80)
  net_denied "${targets[@]}" || failed=1
  PROBE_EXTRA=()
  return "$failed"
}

# keyd_probes <instance> <release or empty> <yes|"">: one key holder, its whole block.
keyd_probes() {
  local i="$1" rel="$2" bind="$3" failed=0 kn
  kn="$(key_name "$i")"
  PROBE_KIND=key
  PROBE_EXTRA=()
  [ "$bind" != yes ] || PROBE_EXTRA+=("BindReadOnlyPaths=$rel")
  if sudo test -f "$CREDSTORE/$kn"; then PROBE_EXTRA+=("LoadCredential=$kn"); else PROBE_EXTRA+=("SetCredential=$kn:probe"); fi
  echo "$ME: key holder $i"
  probe 0 test -r /etc/os-release || failed=1
  if [ -n "$rel" ]; then
    probe 0 test -r "$rel/oracle/src/keyd/main.ts" || failed=1
    probe 0 "$rel/node/bin/node" --version || failed=1
  fi
  # shellcheck disable=SC2016
  probe 0 sh -c 'test -r "$CREDENTIALS_DIRECTORY/'"$kn"'" && test -s "$CREDENTIALS_DIRECTORY/'"$kn"'"' || failed=1
  probe 1 test -r "/etc/credstore/$kn" || failed=1
  other_credential_probes "$kn" || failed=1
  # It reads no credential by path and sees no other release (its own key arrives as a credential, nothing else).
  isolation_probes "$rel" "$bind" "" || failed=1
  # No network at all: not a public address, not loopback.
  PROBE_NONZERO=1
  probe 1 timeout 5 bash -c 'exec 3<>/dev/tcp/1.1.1.1/443' || failed=1
  net_denied 127.0.0.1/2019 ::1/2019 10.0.0.1/80 || failed=1
  PROBE_EXTRA=()
  return "$failed"
}

# A throwaway socket unit with the real SocketGroup and SocketMode in a directory made like tmpfiles.d makes it
# (0750 root:<group>). Prints nothing; the socket path is $PROBE_RUN_REAL/<name>/s.sock.
make_probe_socket() {
  local name="$1" group="$2" dir
  dir="$PROBE_RUN_REAL/$name"
  sudo install -d -m 0750 -o root -g "$group" "$SYS$dir"
  PROBE_UNITS+=("pow-oracle-probe-$name")
  sudo systemd-run --quiet "--unit=pow-oracle-probe-$name" \
    "--socket-property=ListenStream=$dir/s.sock" "--socket-property=SocketUser=root" \
    "--socket-property=SocketGroup=$group" "--socket-property=SocketMode=0660" \
    -- /usr/bin/sleep 300
}

# A connect to a unix socket: exit 0 when it connects, 1 with the system's message when it does not.
CONNECT_PY='import socket,sys
s=socket.socket(socket.AF_UNIX)
s.settimeout(4)
s.connect(sys.argv[1])
'

# connects_ok / connects_denied <kind> <socket path> [extra property]...
connect_probe() {
  local want="$1" kind="$2" path="$3"
  shift 3
  PROBE_KIND="$kind"
  PROBE_EXTRA=("$@")
  if [ "$want" = ok ]; then
    probe 0 /usr/bin/python3 -c "$CONNECT_PY" "$path"
  else
    PROBE_WANT_MSG="Permission denied"
    probe 1 /usr/bin/python3 -c "$CONNECT_PY" "$path"
  fi
}

socket_gates() {
  local failed=0 i j p="$PROBE_RUN_REAL"
  sudo install -d -m 0755 -o root -g root "$SYS$p"
  # The checker sockets: only the keeper (group pow-oracle-ipc) gets through.
  make_probe_socket ipc pow-oracle-ipc || return 1
  connect_probe ok keeper "$p/ipc/s.sock" "SupplementaryGroups=pow-oracle-ipc" || failed=1
  connect_probe denied plain "$p/ipc/s.sock" || failed=1
  # The key holder sockets: only checker i, through group pow-oracle-key-i.
  for i in "${INSTANCES[@]}"; do
    make_probe_socket "key-$i" "pow-oracle-key-$i" || return 1
    connect_probe ok signer "$p/key-$i/s.sock" "SupplementaryGroups=pow-oracle-key-$i" || failed=1
    for j in "${INSTANCES[@]}"; do
      [ "$j" != "$i" ] || continue
      connect_probe denied signer "$p/key-$i/s.sock" "SupplementaryGroups=pow-oracle-key-$j" || failed=1
    done
    connect_probe denied keeper "$p/key-$i/s.sock" "SupplementaryGroups=pow-oracle-ipc" || failed=1
    connect_probe denied plain "$p/key-$i/s.sock" || failed=1
  done
  PROBE_EXTRA=()
  PROBE_KIND=signer
  return "$failed"
}

# sandbox_checks <release dir as named in the unit, or empty> [yes: bind that dir read-only into the probes]
sandbox_checks() {
  local rel="$1" bind="${2:-}" failed=0 i
  PROBE_EXTRA=()
  ensure_groups
  # Host clock: the checkers and the key holders refuse on a skewed clock.
  if [ "$(timedatectl show -p NTPSynchronized --value 2> /dev/null || true)" != yes ]; then
    echo "$ME: sandbox check FAILED: the host clock is not NTP-synchronized (timedatectl NTPSynchronized is not yes)" >&2
    failed=1
  fi
  if ! outside_https_ok; then
    echo "$ME: inconclusive: 1.1.1.1:443 is not reachable from outside the sandbox, so the network checks prove nothing" >&2
    failed=1
  fi
  for i in "${INSTANCES[@]}"; do
    checker_probes "$i" "$rel" "$bind" || failed=1
    keyd_probes "$i" "$rel" "$bind" || failed=1
  done
  socket_gates || failed=1
  probe_cleanup
  PROBE_EXTRA=()
  PROBE_KIND=signer
  if [ "$failed" != 0 ]; then
    echo "$ME: sandbox check FAILED" >&2
    return 1
  fi
  echo "$ME: sandbox check passed"
}

cmd_check() {
  trap 'rc=$?; probe_cleanup; exit "$rc"' EXIT # install has its own on_exit, which cleans up the probes too
  check_cred_files
  if sudo test -d "$OPT"; then
    sandbox_checks "$OPT_REAL"
  else
    echo "$ME: $OPT_REAL is not installed yet: the release controls are skipped" >&2
    sandbox_checks ""
  fi
}

# ---------------------------------------------------------------- creds

# 32 bytes from the kernel CSPRNG as 64 lowercase hex characters.
rand_hex() {
  local v
  v="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')" || return 1
  [[ $v =~ ^[0-9a-f]{64}$ ]] || return 1
  printf '%s' "$v"
}

CREDS_TMPS=()
CREDS_TOUCHED=0
cleanup_creds() {
  local t
  trap - EXIT
  set +e
  if [ "$CREDS_TOUCHED" = 1 ]; then
    for t in ${CREDS_TMPS[@]+"${CREDS_TMPS[@]}"}; do sudo rm -f "$t"; done
  fi
  exit "${1:-0}"
}

creds_arm() {
  CREDS_TOUCHED=1
  trap 'cleanup_creds "$?"' EXIT
  trap 'echo "$ME: interrupted" >&2; exit 130' INT
  trap 'echo "$ME: interrupted" >&2; exit 143' TERM
  trap 'echo "$ME: interrupted" >&2; exit 129' HUP
  if ! sudo test -d "$CREDSTORE"; then sudo install -d -m 0700 -o root -g root "$CREDSTORE"; fi
}

# The temp files are all in place before the first rename, and signals are ignored while the files move.
creds_commit() {
  local n
  trap '' INT TERM HUP
  for n in "$@"; do sudo mv -f "$CREDSTORE/.$n.new" "$CREDSTORE/$n"; done
  CREDS_TOUCHED=0
  trap - EXIT INT TERM HUP
}

creds_tokens() {
  local i n v vals=() names=()
  for i in "${INSTANCES[@]}"; do
    n="$(tok_name "$i")"
    if sudo test -e "$CREDSTORE/$n"; then die "/etc/credstore/$n already exists, refusing (tokens are created once)"; fi
    names+=("$n")
  done
  for n in "${names[@]}"; do
    v="$(rand_hex)" || die "could not read random bytes"
    vals+=("$v")
  done
  [ "${vals[0]}" != "${vals[1]}" ] && [ "${vals[0]}" != "${vals[2]}" ] && [ "${vals[1]}" != "${vals[2]}" ] ||
    die "random values collided, refusing"
  for n in "${names[@]}"; do CREDS_TMPS+=("$CREDSTORE/.$n.new"); done
  creds_arm
  for n in "${names[@]}"; do sudo rm -f "$CREDSTORE/.$n.new"; done
  # printf is a builtin: no value ever reaches a command line.
  for i in 0 1 2; do
    printf '%s' "${vals[$i]}" | sudo install -m 0400 -o root -g root /dev/stdin "$CREDSTORE/.${names[$i]}.new"
  done
  creds_commit "${names[@]}"
  unset vals v
  echo "$ME: created the three IPC tokens in /etc/credstore (root 0400): ${names[*]}"
}

# user_fd_pubkey <file>: G7. This (user) shell opens the file; the open descriptor is checked (regular file, owned
# by the invoking user, mode 600 or 400, at most 4096 bytes) and read by the derive script; only the public key is
# printed. Root never opens a path under keys/.
user_fd_pubkey() {
  local f="$1" info me ftype fuid fmode fsize pub
  me="$(id -u)"
  [ ! -L keys ] || die "the key directory keys is a symlink, refusing"
  [ ! -L "$f" ] || die "$f is a symlink, refusing"
  [ -f "$f" ] || die "$f is not a regular file, refusing"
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
    pub="$(node -e "$DERIVE_JS")" || die "$f is not a keypair file (a JSON array of 64 integers), refusing"
  } < "$f"
  [[ $pub =~ ^[1-9A-HJ-NP-Za-km-z]{32,44}$ ]] || die "unexpected public key from $f, refusing"
  printf '%s' "$pub"
}

# copy_key_fd <source> <credstore name> <expected public key>: the G7 user-fd copy to a root temp file, then the
# temp file's public key (root cats it, this user's node derives it) must equal the expected one.
copy_key_fd() {
  local f="$1" name="$2" want="$3" info me ftype fuid fmode fsize tmp="$CREDSTORE/.$2.new" got
  me="$(id -u)"
  [ ! -L keys ] || die "the key directory keys is a symlink, refusing"
  [ ! -L "$f" ] || die "$f is a symlink, refusing"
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
  got="$(sudo cat "$tmp" | node -e "$DERIVE_JS")" || die "the copy for $name is not a keypair file, refusing"
  [ "$got" = "$want" ] || die "the copy for $name does not hold the expected public key (file changed meanwhile?), refusing"
}

creds_keys() {
  local i n f pub idx files=() names=() srcs=()
  local -A found=()
  for i in "${INSTANCES[@]}"; do
    n="$(key_name "$i")"
    if sudo test -e "$CREDSTORE/$n"; then die "/etc/credstore/$n already exists, refusing (the key credentials are created once)"; fi
  done
  config_load
  if [ "$KEEP_HAND_KEYS" = 1 ]; then
    case "$CLUSTER" in
      devnet | localnet) ;;
      *) die "--keep-hand-keys is only accepted when config.cluster is devnet or localnet (found '$CLUSTER'), refusing" ;;
    esac
    no_open_manual_markets keep
  else
    no_open_manual_markets
  fi
  [ ! -L keys ] || die "the key directory keys is a symlink, refusing"
  shopt -s nullglob
  files=(keys/oracle-*.json)
  shopt -u nullglob
  [ "${#files[@]}" -ge 3 ] || die "expected the three hand-settlement key files keys/oracle-*.json, found ${#files[@]}"
  # Every file is matched BY PUBLIC KEY (never by name) before anything is written.
  for f in "${files[@]}"; do
    pub="$(user_fd_pubkey "$f")"
    idx=""
    for i in 0 1 2; do
      [ "${SIGNER_B58[$i]}" != "$pub" ] || idx="$i"
    done
    [ -n "$idx" ] || die "the public key of $f ($pub) is not in config.oracleSigners, refusing"
    [ -z "${found[$idx]+x}" ] || die "$f and ${found[$idx]} hold the same oracle key (signer $idx), refusing"
    found["$idx"]="$f"
  done
  for i in 0 1 2; do
    [ -n "${found[$i]+x}" ] || die "no key file for oracle signer $i (${SIGNER_B58[$i]}), refusing"
  done
  for i in 0 1 2; do
    n="$(key_name "${INSTANCES[$i]}")"
    names+=("$n")
    srcs+=("${found[$i]}")
    CREDS_TMPS+=("$CREDSTORE/.$n.new")
  done
  if [ "$KEEP_HAND_KEYS" = 1 ]; then keep_hand_log "creds-oracle-keys"; fi
  creds_arm
  for i in 0 1 2; do copy_key_fd "${srcs[$i]}" "${names[$i]}" "${SIGNER_B58[$i]}"; done
  creds_commit "${names[@]}"
  for i in 0 1 2; do echo "$ME: signer ${INSTANCES[$i]}: ${names[$i]} <- public key ${SIGNER_B58[$i]}"; done
}

# creds <option of NET_CRED_FLAGS> <file>: the G7 user-fd copy of an optional network credential (--meteofrance-key). This (user) shell opens the file;
# the open descriptor is checked (regular file, owned by the invoking user, mode 600 or 400, at most 8192 bytes) and
# copied to a root temp file by `install /dev/stdin` (root never names the path). Then the temp copy is checked by
# shape (an `eyJ` JWT of 100-4096 characters matching the strict allowlist, after one trailing newline is stripped, as the checker
# reads it): the value lives only in a shell variable, is never printed and never reaches a command line.
creds_net() {
  local LC_ALL=C f="$CREDS_NET_FILE" name="${NET_CRED_NAMES[$CREDS_NET]}" info me ftype fuid fmode fsize tmp val sz rp ng nl other ov re
  tmp="$CREDSTORE/.$name.new"
  if sudo test -e "$CREDSTORE/$name"; then die "/etc/credstore/$name already exists, refusing (the credential is created once)"; fi
  me="$(id -u)"
  [ ! -L "$f" ] || die "the key file is a symlink, refusing"
  [ -f "$f" ] || die "the key file is not a regular file, refusing"
  # Never a key of this system: a Solana keypair, a hand key, or any file of the credstore is not an API key.
  rp="$(realpath -e -- "$f")" || die "cannot resolve the key file path, refusing"
  case "$rp" in
    "$REPO/keys" | "$REPO/keys/"* | */pow-markets*/keys | */pow-markets*/keys/* | "$HOME0/pow-markets/keys" | "$HOME0/pow-markets/keys/"* | "$HOME0/.config/solana" | "$HOME0/.config/solana/"* | "$CREDSTORE" | "$CREDSTORE/"*)
      die "the key file is under keys/, ~/.config/solana or the credstore: those hold this system's own keys, refusing"
      ;;
  esac
  CREDS_TMPS+=("$tmp")
  creds_arm
  sudo rm -f "$tmp"
  {
    info="$(stat -L -c '%F|%u|%a|%s' /dev/stdin)" || die "cannot stat the open key file, refusing"
    IFS='|' read -r ftype fuid fmode fsize <<< "$info"
    [ "$ftype" = "regular file" ] || die "the key file is not a regular file, refusing"
    [ "$fuid" = "$me" ] || die "the key file is not owned by $(id -un), refusing"
    case "$fmode" in
      600 | 400) ;;
      *) die "the key file must be mode 600 or 400, refusing" ;;
    esac
    [ "$fsize" -le 8192 ] || die "the key file is larger than 8192 bytes, refusing"
    sudo install -m 0400 -o root -g root /dev/stdin "$tmp"
  } < "$f"
  # The bytes are counted without bash: a shell variable drops NUL bytes silently. Besides the printable characters
  # (0x21-0x7E) the copy may hold at most ONE byte, a final newline; the counts are read by the root-owned copy.
  ng="$(sudo cat "$tmp" | tr -d '\041-\176' | wc -c)" || die "cannot measure the copy, refusing"
  ng=$((ng))
  if [ "$ng" -gt 1 ]; then
    die "the key file is not 100-4096 printable ASCII characters (one trailing newline allowed), refusing"
  fi
  if [ "$ng" = 1 ]; then
    nl="$(sudo tail -c 1 "$tmp" | tr -d '\n' | wc -c)" || die "cannot measure the copy, refusing"
    [ $((nl)) = 0 ] ||
      die "the key file is not 100-4096 printable ASCII characters (one trailing newline allowed), refusing"
  fi
  val="$(sudo cat "$tmp")" || die "cannot read the copy, refusing"
  [[ $val =~ ^[[:graph:]]{100,4096}$ ]] ||
    die "the key file is not 100-4096 printable ASCII characters (one trailing newline allowed), refusing"
  # The strict ALLOWLIST (the same as oracle/src/meteofrance-key.ts): the portal's key is a JWT, `eyJ...`, three
  # dot-separated base64url parts, `=` padding (0-2) allowed at the end of a part, 100-4096 characters. It runs FIRST:
  # a real key (a padded first part with no `-` or `_`) also looks like `NAME=value`, so the clearer messages below
  # are only for a value that already failed the allowlist.
  re='^eyJ[A-Za-z0-9_-]+={0,2}\.[A-Za-z0-9_-]+={0,2}\.[A-Za-z0-9_-]+={0,2}$'
  if [[ ! $val =~ $re ]]; then
    # a Solana keypair file (a JSON array of byte values), a pasted `NAME=value` line, a URL, a bare base58 string of
    # 64-88 characters (a Solana secret key or signature): named, for a clearer message
    [[ $val =~ ^\[[0-9]{1,3}(,[0-9]{1,3}){31,}\]$ ]] &&
      die "the key file is a Solana keypair, not an API key, refusing"
    [[ $val =~ ^[A-Za-z_][A-Za-z0-9_]*=. ]] &&
      die "the key file is a NAME=value line, not an API key, refusing"
    [[ $val == *"://"* ]] && die "the key file holds a URL, not an API key, refusing"
    [[ $val =~ ^[1-9A-HJ-NP-Za-km-z]{64,88}$ ]] &&
      die "the key file looks like a base58 Solana key, not an API key, refusing"
    die "the key file is not a Meteo-France API key (an eyJ token of three dot-separated parts), refusing"
  fi
  # a value that already is in the credstore (a token, a signer or hand key, the keeper key ...) is not an API key
  # either: compared by this shell with the value as read by root; nothing is printed or put in argv
  while IFS= read -r other; do
    [ -n "$other" ] || continue
    [ "$other" != "$tmp" ] || continue
    ov="$(sudo cat "$other" 2> /dev/null)" || continue
    [ -z "$ov" ] || [ "$ov" != "$val" ] ||
      die "the key file holds the same value as a file of the credstore, refusing"
  done < <(sudo find "$CREDSTORE" -maxdepth 1 -type f)
  unset val ov
  creds_commit "$name"
  echo "$ME: created /etc/credstore/$name (root 0400); the value is not printed. Run install to give it to the checkers"
}

cmd_creds() {
  if [ "$CREDS_KEYS" = 1 ]; then
    creds_keys
  elif [ "$CREDS_NET" -ge 0 ]; then
    creds_net
  else
    creds_tokens
  fi
}

# ---------------------------------------------------------------- chain read: open manual markets

# Markets on a manual source that are still Created, Trading, Proposed or Disputed (docs/oracle.md §19.4, O33, §19.5 guardrails), read from the chain by
# the repo's own read-only tool, as the user. Exit 0 none, 1 some (listed), anything else is an error: refuse (in every mode).
# no_open_manual_markets keep: with the argument "keep" (--keep-hand-keys, the caller has already checked the cluster), "some open"
# is not a refusal: the list is printed as a note, MANUAL_OPEN_IDS holds the market ids. Never any key material.
MANUAL_OPEN_IDS=""
no_open_manual_markets() {
  local rc=0 out keep="${1:-}"
  MANUAL_OPEN_IDS=""
  load_env
  [ -f oracle/dist/oracle/src/admin/open-manual.js ] ||
    die "oracle/dist/oracle/src/admin/open-manual.js is missing: build first (cd oracle && npm run build)"
  out="$(node oracle/dist/oracle/src/admin/open-manual.js --config config/devnet.json --idl target/idl/pow_markets.json \
    --sources oracle/sources.yaml --lock oracle/sources.lock.json)" || rc=$?
  case "$rc" in
    0) return 0 ;;
    1)
      if [ "$keep" = keep ]; then
        # Only real manual-source markets may stay on hand settlement: a source not in sources.yaml still refuses.
        case "$out" in
          *"an unknown source"*) die "an open market is on a source that is not in sources.yaml (unknown source); only markets on a manual source may stay on hand settlement, refusing:
$out" ;;
        esac
        MANUAL_OPEN_IDS="$(printf '%s\n' "$out" | sed -n 's/^market \([0-9][0-9]*\) is .*/\1/p' | paste -sd, -)"
        [ -n "$MANUAL_OPEN_IDS" ] || die "could not read the market ids from the open-manual output (format changed?), refusing:
$out"
        echo "$ME: NOTE (--keep-hand-keys): these markets on a manual source are still open and stay on hand settlement (the checkers ignore manual sources):"
        printf '%s\n' "$out"
        return 0
      fi
      die "markets on a manual source are still open; this step needs the owner's go and waits until they are settled or have run out:
$out"
      ;;
    *) die "could not read the markets from the chain (exit $rc), refusing" ;;
  esac
}

# keep_hand_log <what>: the durable, append-only record (root 0644) of a --keep-hand-keys step: time, release, the open manual
# market ids if any. Never any key material.
keep_hand_log() {
  local klog="$ETC/keep-hand-keys.log"
  sudo install -d -m 0755 -o root -g root "$ETC"
  printf '%s release=%s keep-hand-keys %s open_manual_markets=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(git rev-parse HEAD)" "$1" "${MANUAL_OPEN_IDS:-none}" |
    sudo tee -a "$klog" > /dev/null
  sudo chmod 644 "$klog"
  echo "$ME: --keep-hand-keys recorded in /etc/pow-markets/keep-hand-keys.log"
}

# ---------------------------------------------------------------- retire-hand-keys

# A file's 64-integer arrays (stdin) whose public key is one of argv[1..3]: prints "match" and exits 0, else exits 1.
HOMESCAN_JS="$B58_JS"'
const t = require("node:fs").readFileSync(0, "latin1").slice(0, 8388608);
const want = new Set(process.argv.slice(1));
const re = /\[\s*(?:\d{1,3}\s*,\s*){63}\d{1,3}\s*\]/g;
for (const m of t.matchAll(re)) {
  const a = m[0].slice(1, -1).split(",").map((x) => Number(x.trim()));
  if (a.length === 64 && a.every((x) => x >= 0 && x <= 255) && want.has(b58enc(Buffer.from(a.slice(32))))) {
    process.stdout.write("match\n");
    process.exit(0);
  }
}
process.exit(1);
'
KEY_ARRAY_RE='\[[[:space:]]*((25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])[[:space:]]*,[[:space:]]*){63}(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])[[:space:]]*\]'

# cred_pubkey <instance>: the public key of an installed oracle-signer-<i>-key credential. Root reads the
# credential; the key bytes never leave a pipe; only the public key is printed.
cred_pubkey() {
  sudo cat "$CREDSTORE/$(key_name "$1")" | node -e "$DERIVE_JS"
}

# cred_keys_match_config: all three oracle-signer-*-key credentials exist and hold config.oracleSigners[i].
cred_keys_match_config() {
  local i n pub
  for i in 0 1 2; do
    n="$(key_name "${INSTANCES[$i]}")"
    sudo test -f "$CREDSTORE/$n" || die "/etc/credstore/$n is missing (run creds --oracle-keys first), refusing"
    pub="$(cred_pubkey "${INSTANCES[$i]}")" || die "/etc/credstore/$n is not a keypair file, refusing"
    [ "$pub" = "${SIGNER_B58[$i]}" ] ||
      die "/etc/credstore/$n holds public key $pub, config.oracleSigners[$i] is ${SIGNER_B58[$i]}, refusing"
    echo "$ME: credential $n holds ${SIGNER_B58[$i]}"
  done
}

# home_key_copies: STRAYS = every file anywhere under the user's home that holds a 64-integer array whose public key is
# an oracle signer's (the same content scan as F2, compact or pretty-printed). The user's own process reads them; root
# opens nothing here. Needs config_load.
STRAYS=()
home_key_copies() {
  local f hit rc list skip="${1:-}"
  STRAYS=()
  list="$(mktemp)" || die "mktemp failed"
  rc=0
  grep -rlzZEI --exclude-dir=node_modules --exclude-dir=.nvm --exclude-dir=.git --exclude-dir=.cargo     --exclude-dir=.rustup --exclude-dir=.npm --exclude-dir=.cache --exclude-dir=target     "$KEY_ARRAY_RE" "$HOME" > "$list" 2> /dev/null || rc=$?
  [ "$rc" -le 2 ] || die "content scan of $HOME failed, refusing"
  while IFS= read -r -d '' f; do
    [ -f "$f" ] && [ ! -L "$f" ] || continue
    # skip = the repo's own keys/ directory (--keep-hand-keys): those files are the hand keys allowed to stay.
    if [ -n "$skip" ]; then case "$f" in "$skip"/*) continue ;; esac; fi
    hit="$(node -e "$HOMESCAN_JS" "${SIGNER_B58[@]}" < "$f" 2> /dev/null || true)"
    [ "$hit" != match ] || STRAYS+=("$f")
  done < "$list"
  rm -f "$list"
}

cmd_retire() {
  local f files=()
  config_load
  cred_keys_match_config
  no_open_manual_markets
  [ ! -L keys ] || die "the key directory keys is a symlink, refusing"
  shopt -s nullglob
  files=(keys/oracle-*.json)
  shopt -u nullglob
  for f in ${files[@]+"${files[@]}"}; do
    [ ! -L "$f" ] || die "$f is a symlink, refusing"
    [ -f "$f" ] || die "$f is not a regular file, refusing"
  done
  for f in ${files[@]+"${files[@]}"}; do
    shred -u -z "$f" || die "shred of $f failed"
    [ ! -e "$f" ] || die "$f is still there after shred"
    echo "$ME: shredded $f"
  done
  home_key_copies
  if [ "${#STRAYS[@]}" -gt 0 ]; then
    for f in "${STRAYS[@]}"; do echo "$ME: STRAY oracle key copy: $f" >&2; done
    die "${#STRAYS[@]} other file(s) in $HOME hold an oracle signer's key: remove them (shred -u), then run retire-hand-keys --confirm again"
  fi
  echo "$ME: the hand-settlement keys are gone: no keys/oracle-*.json, no other copy found in $HOME"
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
  oracle/package.json oracle/package-lock.json oracle/sources.yaml oracle/sources.lock.json
  services/package.json services/package-lock.json
  config/devnet.json target/idl/pow_markets.json
  "$KEYD_HASHES" "$KEYD_DIR/main.ts"
  "$SRC_DIR/pow-oracle-signer@.service" "$SRC_DIR/pow-oracle-signer@.socket"
  "$SRC_DIR/pow-oracle-key@.service" "$SRC_DIR/pow-oracle-key@.socket"
)

check_inputs() {
  local f missing=()
  for f in "${REQUIRED_FILES[@]}"; do [ -f "$f" ] || missing+=("$f"); done
  [ "${#missing[@]}" = 0 ] || die "not installing, these are missing: ${missing[*]}"
}

# The six credentials must exist (creds, creds --oracle-keys) and be root-owned.
check_credentials() {
  local n missing=()
  for n in "${CRED_NAMES[@]}"; do
    sudo test -f "$CREDSTORE/$n" || missing+=("/etc/credstore/$n")
  done
  [ "${#missing[@]}" = 0 ] ||
    die "these credentials are missing: ${missing[*]}. Run 'scripts/devnet-oracle-system.sh creds' and 'creds --oracle-keys' first"
  check_cred_files
}

# ---------------------------------------------------------------- scan

SECRETS=()
collect_secrets() {
  local u="${RPC_URL:-}" s
  case "$u" in
    *api-key=*)
      s="${u##*api-key=}"
      s="${s%%&*}"
      ;;
    *\?*) s="${u#*\?}" ;;
    *) s="" ;;
  esac
  [ -n "$s" ] && SECRETS+=("$s")
  return 0
}

# scan_tree <dir> [sudo]: aborts (exit 1) on any key-like name, 64-number array (also spread over several lines),
# API key value or symlink. Fails closed if a search fails.
scan_tree() {
  local dir="$1" run=() hit rc f
  [ "${2:-}" = sudo ] && run=(sudo)
  # *keypair* code files (e.g. @solana/web3.js src/keypair.ts) are not key material (G12).
  hit="$("${run[@]}" find "$dir" \( \
    \( -name '*keypair*' ! -name '*.js' ! -name '*.cjs' ! -name '*.mjs' \
    ! -name '*.ts' ! -name '*.mts' ! -name '*.cts' ! -name '*.map' \) \
    -o -name id.json -o -name .env -o -name '.env.*' -o -name '*.env' \
    -o -name '*.sqlite*' -o -name '*.db' -o -name '*.log' \
    -o -name .npmrc -o -name '*.pem' -o -name '*.key' \
    -o -path '*/keys/*' -o -path '*test-ledger*' -o -path '*admin-records*' \) -print -quit)" ||
    die "scan of $dir failed, aborting"
  [ -z "$hit" ] || die "key-like or record-like file in the release ($hit), aborting"

  # -z: a whole file is one record, so a pretty-printed or CRLF-wrapped array is caught.
  rc=0
  hit="$("${run[@]}" grep -rlzE "$KEY_ARRAY_RE" "$dir" | tr '\0' '\n')" || rc=$?
  [ "$rc" -le 1 ] || die "content scan of $dir failed, aborting"
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    die "file holding a 64-number key array in the release ($f), aborting"
  done <<< "$hit"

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

  hit="$("${run[@]}" find "$dir" -type l -print -quit)" || die "symlink scan of $dir failed, aborting"
  [ -z "$hit" ] || die "symlink in the release ($hit), aborting"
  return 0
}

# ---------------------------------------------------------------- the key holder's source files (D45, O36)

# verify_keyd_tree <dir holding oracle/src/keyd> [sudo]: FILES.sha256 is a list of "<sha256>  <name>.ts" lines; the
# directory holds exactly those files and FILES.sha256, and every hash matches. Refuses on any difference.
verify_keyd_tree() {
  local dir="$1/$KEYD_DIR" run=() line sum name got listed="" n=0 present="" f
  local -A want=()
  [ "${2:-}" = sudo ] && run=(sudo)
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    [[ $line =~ ^([0-9a-f]{64})\ \ ([A-Za-z0-9._-]+\.ts)$ ]] || die "$KEYD_HASHES has a malformed line, refusing"
    sum="${BASH_REMATCH[1]}"
    name="${BASH_REMATCH[2]}"
    [ -z "${want[$name]+x}" ] || die "$KEYD_HASHES lists $name twice, refusing"
    want["$name"]="$sum"
    n=$((n + 1))
  done < <("${run[@]}" cat "$dir/FILES.sha256")
  [ "$n" -gt 0 ] || die "$KEYD_HASHES lists no file, refusing"
  while IFS= read -r -d '' f; do
    present+="$f"$'\n'
  done < <("${run[@]}" find "$dir" -mindepth 1 -maxdepth 1 -printf '%f\0')
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    if [ "$f" = FILES.sha256 ]; then continue; fi
    [ -n "${want[$f]+x}" ] || die "$KEYD_DIR/$f is not listed in $KEYD_HASHES, refusing"
    listed+="$f"$'\n'
  done <<< "$present"
  for name in "${!want[@]}"; do
    case $'\n'"$present" in *$'\n'"$name"$'\n'*) ;; *) die "$KEYD_DIR/$name (listed in $KEYD_HASHES) is missing, refusing" ;; esac
    got="$("${run[@]}" sha256sum "$dir/$name" | cut -d' ' -f1)" || die "cannot hash $KEYD_DIR/$name"
    [ "$got" = "${want[$name]}" ] ||
      die "$KEYD_DIR/$name does not match $KEYD_HASHES (the key holder runs from source: refusing)"
  done
  echo "$ME: $KEYD_DIR: $n files match $KEYD_HASHES"
}

# ---------------------------------------------------------------- staging

STAGE=""

# assert_allowlist <dir>: every file of the release is one the allowlist names; no admin tool, inbox, display
# recorder, record or key.
assert_allowlist() {
  local dir="$1" f rel list
  list="$(mktemp)" || die "mktemp failed"
  (cd "$dir" && find . -mindepth 1 ! -type d -print0) > "$list" || die "listing $dir failed, aborting"
  while IFS= read -r -d '' f; do
    rel="${f#./}"
    case "$rel" in
      node_modules/* | oracle/node_modules/*) continue ;;
    esac
    case "$rel" in
      */src/admin/* | */src/inbox/* | */admin-records/* | */keys/* | */display-recorder*)
        die "file that never ships ($rel), refusing"
        ;;
    esac
    case "$rel" in
      node/bin/node | oracle/package.json | oracle/sources.yaml | oracle/sources.lock.json) ;;
      config/devnet.json | target/idl/pow_markets.json) ;;
      oracle/src/keyd/FILES.sha256) ;;
      oracle/src/keyd/*/*) die "file outside the release allowlist ($rel), refusing" ;;
      oracle/src/keyd/*.ts) ;;
      oracle/dist/oracle/src/*.js | oracle/dist/services/common/src/*.js) ;;
      *) die "file outside the release allowlist ($rel), refusing" ;;
    esac
  done < "$list"
  rm -f "$list"
}

# The modules the checker (signer/main.js) really imports, resolved like the display installer does: static and
# dynamic literal imports, relative ones inside the build output (oracle/ and services/common/ only), bare ones
# listed in a file for the dependency check. Prints the paths (relative to dist/, NUL-separated). Never executes
# anything.
CLOSURE_JS='
const fs = require("node:fs");
const path = require("node:path");
const [dist, entry, bareOut] = process.argv.slice(1);
const builtins = new Set(require("node:module").builtinModules);
const RE = /\b(?:import|export)\s*(?:[^"\x27`;()]*?\sfrom\s*)?["\x27]([^"\x27]+)["\x27]|\bimport\s*\(\s*["\x27]([^"\x27]+)["\x27]\s*\)/g;
const NEVER = /(^|\/)(admin|inbox|keyd|keeper|crosscheck)\/|(^|\/)(display-recorder|display-recorder-main|stations-cli)\.js$|^services\/(?!common\/)/;
const seen = new Set();
const bare = new Set();
const queue = [entry];
const errors = [];
while (queue.length > 0) {
  const rel = queue.shift();
  if (seen.has(rel)) continue;
  seen.add(rel);
  if (NEVER.test(rel)) { errors.push(rel + ": a module the checker must never reach"); continue; }
  let src;
  try { src = fs.readFileSync(path.join(dist, rel), "utf8"); } catch { errors.push(rel + ": missing from the build"); continue; }
  if (/\bimport\s*\(\s*[^"\x27\s)]/.test(src)) errors.push(rel + ": a dynamic import that is not a plain string");
  for (const m of src.matchAll(RE)) {
    const spec = m[1] || m[2];
    if (spec.startsWith("node:") || builtins.has(spec)) continue;
    if (spec.startsWith("./") || spec.startsWith("../")) {
      const target = path.normalize(path.join(path.dirname(rel), spec));
      if (target.startsWith("..") || path.isAbsolute(target)) errors.push(rel + ": import " + spec + " leaves the build output");
      else if (!target.endsWith(".js")) errors.push(rel + ": import " + spec + " is not a .js module");
      else queue.push(target);
    } else if (spec.startsWith("/") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(spec)) {
      errors.push(rel + ": absolute or URL import " + spec);
    } else {
      const parts = spec.split("/");
      bare.add(spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]);
    }
  }
}
for (const e of errors) console.error("import closure: " + e);
if (errors.length > 0) process.exit(1);
fs.writeFileSync(bareOut, [...bare].sort().join("\n") + "\n");
process.stdout.write([...seen].join("\0") + "\0");
'

stage_release() {
  local n list rel pkg ff dist=oracle/dist bare entry=oracle/src/signer/main.js ktmp p
  [ -f "$dist/$entry" ] || die "the build did not produce $dist/$entry"
  # Nothing key-like may sit in the build output at all (it is not copied wholesale, but refuse anyway).
  list="$(mktemp)" || die "mktemp failed"
  bare="$(mktemp)" || die "mktemp failed"
  node -e "$CLOSURE_JS" "$REPO/$dist" "$entry" "$bare" > "$list" ||
    die "not installing: the checker's import closure is not shippable (reasons above)"
  STAGE="$(mktemp -d)"
  chmod 700 "$STAGE"
  mkdir -p "$STAGE/oracle/dist" "$STAGE/oracle/src/keyd" "$STAGE/config" "$STAGE/target/idl" "$STAGE/node/bin"
  while IFS= read -r -d '' rel; do
    [ -f "$dist/$rel" ] && [ ! -L "$dist/$rel" ] || die "$dist/$rel is not a regular file, refusing"
    mkdir -p "$STAGE/oracle/dist/$(dirname "$rel")"
    cp -- "$dist/$rel" "$STAGE/oracle/dist/$rel"
  done < "$list"
  rm -f "$list"
  cp oracle/package.json oracle/sources.yaml oracle/sources.lock.json "$STAGE/oracle/"
  cp config/devnet.json "$STAGE/config/devnet.json"
  cp target/idl/pow_markets.json "$STAGE/target/idl/pow_markets.json"
  cp "$NODE_DIR/bin/node" "$STAGE/node/bin/node"
  chmod 755 "$STAGE/node/bin/node"

  # The key holder runs from SOURCE (D45, O36, §19.7b item 15): oracle/src/keyd/*.ts exactly as committed
  # (git archive HEAD), each file checked against the committed FILES.sha256 before it is staged.
  if [ -n "$(git status --porcelain --untracked-files=all -- "$KEYD_DIR")" ]; then
    die "$KEYD_DIR has uncommitted changes: the key holder is installed from HEAD only, refusing"
  fi
  ktmp="$(mktemp -d)" || die "mktemp failed"
  git archive --format=tar HEAD "$KEYD_DIR" | tar -x -C "$ktmp" || die "git archive of $KEYD_DIR failed"
  verify_keyd_tree "$ktmp"
  for ff in "$ktmp/$KEYD_DIR"/*; do
    [ -f "$ff" ] && [ ! -L "$ff" ] || die "$ff is not a regular file, refusing"
    cp -- "$ff" "$STAGE/$KEYD_DIR/"
  done
  rm -rf "$ktmp"
  verify_keyd_tree "$STAGE"

  # Production dependencies only, installed from the lockfiles without running any package script. The checker's
  # code reaches @solana/web3.js and @anchor-lang/core through services/common (the services workspace) and yaml
  # through the oracle package: yaml stays under oracle/node_modules, the services packages go to the release root
  # node_modules (where oracle/dist/services/common finds them); no link and no workspace package ships.
  cp oracle/package-lock.json "$STAGE/oracle/package-lock.json"
  (cd "$STAGE/oracle" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund) ||
    die "npm ci --omit=dev in the staging dir (oracle) failed"
  rm -f "$STAGE/oracle/package-lock.json"
  mkdir -p "$STAGE/services"
  cp services/package.json services/package-lock.json "$STAGE/services/"
  for p in common keeper faucet web relay; do
    [ -f "services/$p/package.json" ] || continue
    mkdir -p "$STAGE/services/$p"
    cp "services/$p/package.json" "$STAGE/services/$p/package.json"
  done
  (cd "$STAGE/services" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund) ||
    die "npm ci --omit=dev in the staging dir (services) failed"
  [ -d "$STAGE/services/node_modules" ] || die "npm ci produced no services/node_modules, refusing"
  # npm 7+ installs peer dependencies even with --omit=dev: @solana/codecs (via @solana/spl-token) names typescript
  # as a peer for its type definitions only. Nothing the checker runs loads it (the closure check below would refuse
  # an import of it), and --omit=peer would also drop @solana/web3.js, so the peer-installed copy is removed here.
  rm -rf "$STAGE/services/node_modules/typescript" "$STAGE/oracle/node_modules/typescript"
  mv "$STAGE/services/node_modules" "$STAGE/node_modules"
  rm -rf "$STAGE/services"
  find "$STAGE/node_modules" "$STAGE/oracle/node_modules" -type l -delete || die "removing links failed"
  rm -rf "$STAGE/node_modules/.bin" "$STAGE/node_modules/.package-lock.json"
  rm -rf "$STAGE/oracle/node_modules/.bin" "$STAGE/oracle/node_modules/.package-lock.json"
  # Every bare package the closure names must be installed where Node looks for it.
  while IFS= read -r pkg; do
    [ -n "$pkg" ] || continue
    [ -f "$STAGE/oracle/node_modules/$pkg/package.json" ] || [ -f "$STAGE/node_modules/$pkg/package.json" ] ||
      die "the checker imports package $pkg, which is not a production dependency in the release, refusing"
  done < "$bare"
  rm -f "$bare"
  for n in typescript eslint prettier; do
    [ ! -e "$STAGE/oracle/node_modules/$n" ] && [ ! -e "$STAGE/node_modules/$n" ] ||
      die "dev dependency $n in the release, refusing"
  done
  assert_allowlist "$STAGE"
}

# ---------------------------------------------------------------- units, env files, backup

# render_unit <source> <ExecStart regexp> <EnvironmentFile line>: the unit as it will be installed. The source must
# already name /opt/pow-oracle (refused, never rewritten, if it names /opt/pow-markets) and hold what §19.1/§19.1a
# and §19.7b items 15, 17 and 18 require.
render_unit() {
  local src="$1" exec_re="$2" envfile="$3" text
  text="$(cat "$src")" || die "cannot read $src"
  case "$text" in
    *"/opt/pow-markets"*) die "$src names /opt/pow-markets (it must name $OPT_REAL), refusing" ;;
  esac
  grep -qE "^ExecStart=$NODE_IN_UNIT $exec_re\$" <<< "$text" || die "$src: ExecStart is not the expected one, refusing"
  grep -qxF "EnvironmentFile=$envfile" <<< "$text" || die "$src: EnvironmentFile is not $envfile, refusing"
  grep -qxF "LimitCORE=0" <<< "$text" || die "$src: LimitCORE=0 is missing, refusing"
  grep -qxF "DynamicUser=yes" <<< "$text" || die "$src: DynamicUser=yes is missing, refusing"
  if [ -n "$(unit_forbidden_lines <<< "$text")" ]; then
    die "$src: SetCredential is not allowed, refusing"
  fi
  printf '%s\n' "$text"
}

RENDERED_SIGNER=""
RENDERED_KEY=""
render_all_units() {
  local t
  RENDERED_SIGNER="$(render_unit "$SIGNER_SRC" "$OPT_REAL/oracle/dist/oracle/src/signer/main\\.js" "/etc/pow-markets/oracle-signer-%i.env")"$'\n'
  RENDERED_KEY="$(render_unit "$KEY_SRC" "$OPT_REAL/oracle/src/keyd/main\\.ts" "/etc/pow-markets/oracle-key-%i.env")"$'\n'
  # Credentials: the checker names only its own token, the key holder only its own key (§19.5 verify).
  t="$(unit_normalize <<< "$RENDERED_SIGNER" | grep -E '^LoadCredential=' || true)"
  [ "$t" = "LoadCredential=oracle-ipc-token-%i" ] || die "$SIGNER_SRC: its only LoadCredential must be oracle-ipc-token-%i, refusing"
  t="$(unit_normalize <<< "$RENDERED_KEY" | grep -E '^LoadCredential=' || true)"
  [ "$t" = "LoadCredential=oracle-signer-%i-key" ] || die "$KEY_SRC: its only LoadCredential must be oracle-signer-%i-key, refusing"
  # docs/oracle.md section 20.22: each optional network credential goes to the checker template only, and only if its
  # file exists at install time (systemd refuses to start a unit whose credential file is missing). One installed
  # later takes effect at the next install.
  local k nc present=() lines="" want
  for k in "${!NET_CRED_NAMES[@]}"; do
    nc="${NET_CRED_NAMES[$k]}"
    if sudo test -f "$CREDSTORE/$nc"; then
      present+=("$nc")
      lines+="LoadCredential=$nc"$'\n'
      echo "$ME: ${NET_CRED_LABELS[$k]} is installed: the checkers get LoadCredential=$nc"
    else
      echo "$ME: ${NET_CRED_LABELS[$k]} is not installed (no /etc/credstore/$nc): the checkers get no such credential and send no request that needs it; creds ${NET_CRED_FLAGS[$k]} FILE, then install again"
    fi
  done
  if [ "${#present[@]}" -gt 0 ]; then
    RENDERED_SIGNER="$(awk -v add="${lines%$'\n'}" '
      { print; n = $0; sub(/^[ \t]+/, "", n); sub(/[ \t]*=[ \t]*/, "=", n); sub(/[ \t]+$/, "", n) }
      n == "LoadCredential=oracle-ipc-token-%i" { print add }
    ' <<< "$RENDERED_SIGNER")"$'\n'
    t="$(unit_normalize <<< "$RENDERED_SIGNER" | grep -E '^LoadCredential=' | sort | tr '\n' ' ')"
    want="$( (printf '%s' "$lines"; echo "LoadCredential=oracle-ipc-token-%i") | sort | tr '\n' ' ')"
    [ "$t" = "$want" ] || die "$SIGNER_SRC: could not add the network credentials, refusing"
  fi
  grep -qxF "PrivateNetwork=yes" <<< "$RENDERED_KEY" || die "$KEY_SRC: PrivateNetwork=yes is missing, refusing"
  grep -qE '^ExecStart=.*\.ts$' <<< "$RENDERED_KEY" || die "$KEY_SRC: the key holder does not run from a .ts source, refusing"
}

signer_env() { # <index letter>
  printf 'RPC_URL=%s\n' "$RPC_URL"
  printf 'ORACLE_SIGNER_INDEX=%s\n' "$(idx_of "$1")"
  printf 'LOG_LEVEL=info\n'
}

key_env() { # <index letter>
  local k
  k="$(idx_of "$1")"
  printf 'KEYD_INDEX=%s\n' "$k"
  printf 'KEYD_PUBKEY_HEX=%s\n' "${SIGNER_HEX[$k]}"
  printf 'KEYD_PROGRAM_ID_HEX=%s\n' "$PROGRAM_HEX"
  printf 'KEYD_CLUSTER=devnet\n'
}

tmpfiles_conf() {
  local i
  printf 'd /run/pow-oracle 0750 root pow-oracle-ipc -\n'
  for i in "${INSTANCES[@]}"; do printf 'd /run/pow-oracle-key-%s 0750 root pow-oracle-key-%s -\n' "$i" "$i"; done
}

# The files the install writes under /etc: backed up to $PREV before, put back on rollback. The sysusers file is
# written earlier (the probes need the groups) and is not part of this list. Credentials are never backed up.
etc_files() {
  local u i
  for u in "${UNIT_FILES[@]}"; do echo "$UNIT_DIR/$u"; done
  for i in "${INSTANCES[@]}"; do
    echo "$ETC/oracle-signer-$i.env"
    echo "$ETC/oracle-key-$i.env"
  done
  echo "$TMPFILES_CONF"
}

backup_etc() {
  local f
  sudo rm -rf "$PREV"
  sudo install -d -m 0700 -o root -g root "$PREV"
  while IFS= read -r f; do
    if sudo test -f "$f"; then sudo cp -p "$f" "$PREV/$(basename "$f")"; fi
  done < <(etc_files)
}

# Puts back exactly what the backup holds (a file absent from the backup did not exist before: removed). Returns
# non-zero if any step failed (never exits).
restore_etc() {
  local f b ok=0
  while IFS= read -r f; do
    sudo rm -f "$(dirname "$f")/.$(basename "$f").new" || ok=1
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

# ---------------------------------------------------------------- health

WHY=""
unhealthy() {
  WHY="$*"
  return 1
}

SERVICES=()
SOCKETS=()
for _i in "${INSTANCES[@]}"; do
  SERVICES+=("pow-oracle-key@$_i.service")
  SOCKETS+=("pow-oracle-key@$_i.socket")
done
for _i in "${INSTANCES[@]}"; do
  SERVICES+=("pow-oracle-signer@$_i.service")
  SOCKETS+=("pow-oracle-signer@$_i.socket")
done
unset _i

# The sockets: present, a socket, owner:group and mode as the spec says; the directory 0750.
socket_ok() { # <instance> <checker|keyd>
  local i="$1" kind="$2" path dir grp info
  if [ "$kind" = checker ]; then
    path="$SYS/run/pow-oracle/signer-$i.sock"
    grp="pow-oracle-ipc"
  else
    path="$SYS/run/pow-oracle-key-$i/key.sock"
    grp="pow-oracle-key-$i"
  fi
  dir="$(dirname "$path")"
  sudo test -S "$path" || unhealthy "the socket $path is missing" || return 1
  info="$(sudo stat -c '%U:%G %a' "$path")" || unhealthy "cannot stat $path" || return 1
  [ "$info" = "root:$grp 660" ] || unhealthy "$path is '$info' (expected root:$grp 660)" || return 1
  info="$(sudo stat -c '%a' "$dir")" || unhealthy "cannot stat $dir" || return 1
  [ "$info" = 750 ] || unhealthy "$dir has mode $info (expected 750)" || return 1
}

# The running unit is really sandboxed (checked inside its own mount namespace). <kind> is checker or keyd.
unit_sandboxed() {
  local u="$1" pid="$2" kind="$3" rc v ns_unit ns_init p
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
  for p in DynamicUser ProtectHome ProtectClock; do
    v="$(show "$u" "$p")"
    [ "$v" = yes ] || unhealthy "$u: effective $p=$v (expected yes)" || return 1
  done
  if [ "$kind" = keyd ]; then
    # The key holder has its own user and network namespace (the checker keeps the real groups, see its unit).
    for p in PrivateUsers PrivateNetwork; do
      v="$(show "$u" "$p")"
      [ "$v" = yes ] || unhealthy "$u: effective $p=$v (expected yes)" || return 1
    done
  fi
  v="$(show "$u" LimitCORE)"
  [ "$v" = 0 ] || unhealthy "$u: effective LimitCORE=$v (expected 0)" || return 1
  for p in "$HOME" /opt/pow-markets /opt/pow-web /opt/pow-inbox /opt/pow-display; do
    rc=0
    sudo nsenter -t "$pid" -m -- test -e "$p" || rc=$?
    [ "$rc" = 1 ] || unhealthy "$u: $p is visible in its namespace (check exited $rc, expected 1)" || return 1
  done
  return 0
}

# health.json of checker <i> is a file the new process wrote after START_NS (see restart_units).
START_NS=0
health_file() { echo "$SYS/var/lib/private/pow-oracle-signer-$1/health.json"; }

# One poll; on success SNAP holds each service's MainPID and NRestarts.
SNAP=""
poll_health() {
  local u i pid nr snap="" m kind
  for u in "${SERVICES[@]}" "${SOCKETS[@]}"; do
    systemctl is-active --quiet "$u" || unhealthy "$u is not active" || return 1
  done
  for i in "${INSTANCES[@]}"; do
    socket_ok "$i" keyd || return 1
    socket_ok "$i" checker || return 1
    sudo test -f "$(health_file "$i")" || unhealthy "no health.json of checker $i yet" || return 1
    m="$(sudo date -r "$(health_file "$i")" +%s%N)" || unhealthy "cannot stat health.json of checker $i" || return 1
    [ "$m" -ge "$START_NS" ] || unhealthy "health.json of checker $i was not rewritten since the restart" || return 1
  done
  for u in "${SERVICES[@]}"; do
    pid="$(show "$u" MainPID)"
    nr="$(show "$u" NRestarts)"
    kind=checker
    case "$u" in pow-oracle-key@*) kind=keyd ;; esac
    unit_sandboxed "$u" "$pid" "$kind" || return 1
    snap+="$u:$pid:$nr "
  done
  SNAP="$snap"
}

# Healthy = a good poll within 5 minutes of the restart, then a second good poll 10 s later with the same MainPID
# and NRestarts for each service. A unit that failed outright stops the wait early.
check_health() {
  local i u first="" pid nr
  local -A seen=()
  WHY="the checkers did not write a new health.json within 5 minutes"
  for ((i = 0; i < 60; i++)); do
    sleep 5
    for u in "${SERVICES[@]}"; do
      if systemctl is-failed --quiet "$u"; then
        unhealthy "$u failed"
        return 1
      fi
      # A MainPID or NRestarts that changes while we wait is a crash loop: no point in waiting five minutes.
      pid="$(show "$u" MainPID)"
      nr="$(show "$u" NRestarts)"
      if [[ $pid =~ ^[1-9][0-9]*$ ]]; then
        if [ -n "${seen[$u]+x}" ] && [ "${seen[$u]}" != "$pid:$nr" ]; then
          unhealthy "$u restarted while waiting for health (${seen[$u]} -> $pid:$nr)"
          return 1
        fi
        seen["$u"]="$pid:$nr"
      fi
    done
    if poll_health; then
      first="$SNAP"
      break
    fi
  done
  [ -n "$first" ] || return 1
  sleep 10
  poll_health || return 1
  [ "$SNAP" = "$first" ] || unhealthy "a service restarted between the polls ($first -> $SNAP)" || return 1
  return 0
}

# Stop the six services (the sockets stay), take START_NS once stop has returned, then start the key holders first.
restart_units() {
  local u i
  sudo systemctl stop "${SERVICES[@]}" || return 1
  START_NS="$(date +%s%N)"
  # A file written right after START_NS must not look older than it (file times come from a coarser clock).
  /bin/sleep 0.1
  for i in "${INSTANCES[@]}"; do sudo systemctl restart "pow-oracle-key@$i.service" || return 1; done
  for u in "${SERVICES[@]}"; do
    case "$u" in pow-oracle-signer@*) sudo systemctl restart "$u" || return 1 ;; esac
  done
}

# ---------------------------------------------------------------- rollback

# Phases: pre = only staging and $OPT.new exist; etc = /etc is being written; swapped = the release swap has begun;
# done = nothing to undo.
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

unit_states() {
  local u
  for u in "${SERVICES[@]}" "${SOCKETS[@]}"; do
    if systemctl is-active --quiet "$u"; then echo "  $u: active"; else echo "  $u: NOT active"; fi
  done
}

rollback_failed() {
  echo "$ME: rollback FAILED at: $1" >&2
  echo "$ME: unit states:" >&2
  unit_states >&2
  echo "$ME: release dirs: $OPT, $OPT.old, $OPT.failed; previous units/env in $PREV" >&2
  mark_broken "rollback failed at: $1"
  return 3
}

# Returns 1 when rolled back (and healthy), 3 when anything failed. Never exits.
rollback() {
  set +e
  sudo systemctl stop "${SOCKETS[@]}" "${SERVICES[@]}" || echo "$ME: warning: stopping the units failed" >&2
  if [ "$HAD_OLD" != 1 ]; then
    # First install: nothing to go back to.
    sudo systemctl disable "${SOCKETS[@]}" "${SERVICES[@]}" || echo "$ME: warning: disabling the units failed" >&2
    if sudo test -e "$OPT"; then
      sudo rm -rf "$OPT.failed"
      sudo mv -T "$OPT" "$OPT.failed" || {
        rollback_failed "mv $OPT $OPT.failed"
        return 3
      }
    fi
    restore_etc || {
      rollback_failed "restoring the previous units and env files from $PREV"
      return 3
    }
    sudo systemctl daemon-reload || {
      rollback_failed "systemctl daemon-reload"
      return 3
    }
    echo "$ME: first install not healthy (${WHY:-interrupted}): the six services and their sockets stopped and disabled, units removed" >&2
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
  sudo systemctl start "${SOCKETS[@]}" || {
    rollback_failed "starting the sockets of the old release"
    return 3
  }
  restart_units || {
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
  probe_cleanup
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
  fix the services, then remove the marker: sudo rm $BROKEN"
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
  config_load
  load_env
  collect_secrets
  check_credentials
  render_all_units
  local hit

  PHASE=pre
  trap on_exit EXIT
  trap 'on_signal INT 130' INT
  trap 'on_signal TERM 143' TERM
  trap 'on_signal HUP 129' HUP

  # Build (as the user), then a user-owned staging dir, allowlist only, scanned before any sudo.
  (cd services && { [ -d node_modules ] || npm ci --ignore-scripts; }) || die "npm ci in services failed"
  (cd oracle && npm ci --ignore-scripts && npm run build) || die "the oracle build failed"
  stage_release
  scan_tree "$STAGE"
  echo "$ME: staged release scanned: no key material, no records, no admin tools"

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
  verify_keyd_tree "$OPT.new" sudo
  sudo chmod -R go-w,a+rX "$OPT.new"
  sudo chmod 0755 "$OPT.new"
  rm -rf "$STAGE"
  STAGE=""

  # Sandbox probes (the new release, still at $OPT.new) before anything but the groups is written under /etc.
  sandbox_checks "$OPT_REAL.new" yes || die "not installing: the sandbox check failed (only the group file under /etc/sysusers.d was written)"

  # Backup, then env files, tmpfiles and the four units.
  sudo install -d -m 0700 -o root -g root "$ETC"
  if ! sudo test -d "$UNIT_DIR"; then sudo install -d -m 0755 -o root -g root "$UNIT_DIR"; fi
  if ! sudo test -d "$(dirname "$TMPFILES_CONF")"; then sudo install -d -m 0755 -o root -g root "$(dirname "$TMPFILES_CONF")"; fi
  backup_etc
  PHASE=etc
  local i
  for i in "${INSTANCES[@]}"; do
    sudo_write "$ETC/oracle-signer-$i.env" 600 "$(signer_env "$i")"$'\n'
    sudo_write "$ETC/oracle-key-$i.env" 600 "$(key_env "$i")"$'\n'
  done
  sudo_write "$TMPFILES_CONF" 644 "$(tmpfiles_conf)"$'\n'
  sudo_write "$UNIT_DIR/pow-oracle-signer@.service" 644 "$RENDERED_SIGNER"
  sudo_write "$UNIT_DIR/pow-oracle-key@.service" 644 "$RENDERED_KEY"
  sudo install -m 644 -o root -g root "$SRC_DIR/pow-oracle-signer@.socket" "$UNIT_DIR/pow-oracle-signer@.socket"
  sudo install -m 644 -o root -g root "$SRC_DIR/pow-oracle-key@.socket" "$UNIT_DIR/pow-oracle-key@.socket"
  sudo systemd-tmpfiles --create "$TMPFILES_CONF"
  sudo systemctl daemon-reload

  # Swap. The phase is set before each move, so a signal right after it is rolled back.
  if sudo test -d "$OPT"; then HAD_OLD=1; fi
  PHASE=swapped
  if [ "$HAD_OLD" = 1 ]; then sudo mv -T "$OPT" "$OPT.old"; fi
  sudo mv -T "$OPT.new" "$OPT"
  OPT_NEW_PENDING=0

  # Enable, then restart; health or rollback.
  sudo systemctl reset-failed "${SOCKETS[@]}" "${SERVICES[@]}" || true
  sudo systemctl enable --now "${SOCKETS[@]}" || true
  sudo systemctl enable "${SERVICES[@]}" || true
  restart_units || true
  check_health || fail_install "the services are not healthy: $WHY"

  PHASE=done
  sudo rm -rf "$OPT.old"
  echo "$ME: the three checkers and the three key holders are installed and healthy"
  echo "$ME: previous units (if any) are kept in $PREV. The keeper is NOT switched: next, verify; later switch-keeper --to signers"
}

# ---------------------------------------------------------------- health.json (display only)

# stdin: one health.json. Modes: status | check <pubkey> | market <id>. Strings are cut and cleaned.
HEALTH_JS='
const t = require("node:fs").readFileSync(0, "utf8");
const [mode, arg, age] = process.argv.slice(1);
const fail = (m) => { console.error(m); process.exit(1); };
if (t.length > 1048576) fail("health.json is too large");
let h;
try { h = JSON.parse(t); } catch { fail("health.json is not valid JSON"); }
if (h === null || typeof h !== "object") fail("health.json is not an object");
const clean = (v) => String(v === undefined || v === null ? "?" : v).replace(/[\p{Cc}\p{Cf}]/gu, "?").slice(0, 60);
const n = (v) => (Array.isArray(v) ? v.length : v);
if (mode === "check") {
  if (h.pubkey !== arg) fail("pubkey " + clean(h.pubkey) + " is not " + arg);
  if (typeof h.clock_skew_s !== "number" || !Number.isFinite(h.clock_skew_s)) fail("clock_skew_s is unknown");
  if (Math.abs(h.clock_skew_s) > 300) fail("clock_skew_s " + clean(h.clock_skew_s) + " is over 300");
} else if (mode === "status") {
  console.log("index " + clean(h.index) + ", build " + clean(h.build) + ", age " + clean(age) + " s, sources ok " +
    clean(n(h.sources_ok)) + ", failing " + clean(n(h.sources_failing)) + ", clock skew " + clean(h.clock_skew_s) + " s");
} else if (mode === "anchors") {
  // depth_anchors: {"<source_id>": [{anchor_utc, mm}, ...]}; prints one compact JSON array, ascending.
  const da = h.depth_anchors;
  const list = da !== null && typeof da === "object" && !Array.isArray(da) ? da[arg] : undefined;
  if (!Array.isArray(list)) fail("no depth_anchors for source " + arg);
  const out = [];
  for (const e of list) {
    if (!e || typeof e.anchor_utc !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(e.anchor_utc) ||
      Number.isNaN(Date.parse(e.anchor_utc)) || !Number.isSafeInteger(e.mm) || e.mm < 0) fail("a depth_anchors entry is malformed");
    out.push([e.anchor_utc, e.mm]);
  }
  out.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
  console.log(JSON.stringify(out));
} else if (mode === "market") {
  const ms = Array.isArray(h.markets) ? h.markets : [];
  const m = ms.find((x) => x && String(x.market_id) === arg);
  if (!m) { console.log("market " + arg + ": not in this checker\x27s list"); process.exit(0); }
  const o = m.observation;
  console.log("market " + arg + ": status " + clean(m.status) + ", " + (o ? "observation " + clean(o.outcome) +
    ", value_mm " + clean(o.value_mm) + ", observed_until " + clean(o.observed_until) + ", raw_data_hash " + clean(o.raw_data_hash)
    : "no observation (" + clean(m.reason) + ")"));
}
'

# ---------------------------------------------------------------- verify

# stdin: nothing. argv: three JSON arrays of [anchor_utc, mm] (checkers a, b, c). Exit 0 only when the newest three
# boundaries seen are present on all three checkers with identical mm, one boundary every 23 to 25 hours (DST), so
# they cover three calendar days. Pure comparison; prints the reason otherwise.
RECORDING_JS='
const sets = process.argv.slice(1).map((a) => new Map(JSON.parse(a)));
const bad = (m) => { console.log(m); process.exit(1); };
if (sets.length !== 3) bad("expected three checkers");
const all = [...new Set(sets.flatMap((m) => [...m.keys()]))].sort();
for (const k of all) {
  const vals = sets.map((m) => m.get(k));
  const seen = vals.filter((v) => v !== undefined);
  if (seen.length >= 2 && new Set(seen).size > 1)
    bad("checkers disagree at " + k + ": a=" + vals[0] + " b=" + vals[1] + " c=" + vals[2]);
}
const newest = all.slice(-3);
if (newest.length < 3) bad("only " + all.length + " boundary(ies) pinned so far, need 3");
for (const k of newest) {
  const vals = sets.map((m) => m.get(k));
  if (vals.some((v) => v === undefined)) bad("boundary " + k + " is not pinned on every checker yet (a=" + vals[0] + " b=" + vals[1] + " c=" + vals[2] + ")");
}
for (let i = 1; i < 3; i++) {
  const gap = (Date.parse(newest[i]) - Date.parse(newest[i - 1])) / 3600000;
  if (gap < 23 || gap > 25) bad("boundaries " + newest[i - 1] + " and " + newest[i] + " are not one day apart");
}
console.log("three consecutive boundaries identical on a, b, c: " + newest.map((k) => k + "=" + sets[0].get(k) + " mm").join(", "));
'

# verify --recording <source_id>: reads only the checkers' health.json (display state, no keys). Never calls
# anything under keys/ or the credstore.
cmd_verify_recording() {
  local id="$1" i out arr=() rc=0
  for i in "${INSTANCES[@]}"; do
    sudo test -f "$(health_file "$i")" || die "no health.json of checker $i (is the system installed and running?)"
    out="$(sudo cat "$(health_file "$i")" | node -e "$HEALTH_JS" anchors "$id" 2>&1)" ||
      die "checker $i: $out"
    arr+=("$out")
  done
  out="$(node -e "$RECORDING_JS" "${arr[0]}" "${arr[1]}" "${arr[2]}")" || rc=$?
  if [ "$rc" != 0 ]; then
    echo "$ME: recording NOT met for source $id: $out" >&2
    return 1
  fi
  echo "$ME: source $id: $out"
  echo "$ME: anchors part met. Still to check by hand (not in health.json): no ok:false other than http (and the SWOB current-hour 404), and the §12 history backtest with hand-checked anchors"
}

VFAIL=0
vfail() {
  echo "$ME: verify FAILED: $*" >&2
  VFAIL=1
}

# The server's backup list (/etc/pow-markets/backup-paths, one path per line; absent = nothing is backed up) must
# not name the key holders' state, nor a parent directory of it (docs/oracle.md §19.1a).
backup_list_ok() {
  local f="$ETC/backup-paths" line p
  if ! sudo test -e "$f"; then
    echo "$ME: no backup list at /etc/pow-markets/backup-paths: no backups are configured, so the key state is not backed up"
    return 0
  fi
  while IFS= read -r line; do
    p="${line%/}"
    [ -n "$line" ] || continue
    [ -n "$p" ] || p=/
    case "$p" in
      /var/lib/private/pow-oracle-key-* | /var/lib/pow-oracle-key-* | /var/lib | /var/lib/private | /var | /)
        vfail "the backup list $f names $line (the key holders' state is never backed up)"
        return 0
        ;;
    esac
  done < <(sudo cat "$f")
}

# unit_normalize: unit text on stdin -> one `Key=value` line per directive, as systemd reads it: a backslash at the end
# of a line joins the next line (with a space), leading whitespace and the whitespace around the first `=` are dropped,
# blank lines and comment lines (# or ;) are dropped. Every check of unit text below goes through it, so no spelling
# of a directive (indented, `Key = value`, split over lines) gets past a grep.
unit_normalize() {
  awk '
    function emit(line,   i, k, v) {
      sub(/^[ \t]+/, "", line)
      if (line == "" || line ~ /^[#;]/) return
      i = index(line, "=")
      if (i > 0) {
        k = substr(line, 1, i - 1); v = substr(line, i + 1)
        sub(/[ \t]+$/, "", k); sub(/^[ \t]+/, "", v)
        line = k "=" v
      }
      print line
    }
    { sub(/\r$/, ""); c = $0; sub(/^[ \t]+/, "", c) }
    c ~ /^[#;]/ { next }
    has { $0 = held " " $0; has = 0; held = "" }
    match($0, /\\+$/) && RLENGTH % 2 == 1 { sub(/\\$/, ""); held = $0; has = 1; next }
    { emit($0) }
    END { if (has) emit(held) }
  '
}

# unit_odd_bytes <unit>: how many CR, NUL or 0xEF (UTF-8 BOM) bytes the raw `systemctl cat` bytes hold (never in the text
# held in a shell variable, which would drop NULs). A unit of this system has none: a CR in the middle of a line, a NUL
# or a BOM hides a directive from the line-based checks above. A `systemctl cat` that fails makes the function fail
# (the caller must not read a failed cat as a clean unit).
unit_odd_bytes() {
  local n rc
  n="$(
    systemctl cat "$1" 2> /dev/null | LC_ALL=C tr -dc '\r\000\357' | wc -c
    exit "${PIPESTATUS[0]}"
  )"
  rc=$?
  printf '%s\n' "$n"
  return "$rc"
}

# unit_busctl_path <unit>: the D-Bus object path of a unit. LoadUnit, not GetUnit: GetUnit fails for a unit that is not
# in memory (an installed unit that is inactive), which would fail verify falsely. LoadUnit changes nothing on disk or
# in a unit's state; for a unit that does not exist it still answers (the properties are then empty), so the caller
# looks at LoadState where that matters.
unit_busctl_path() {
  local p
  p="$(busctl call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager LoadUnit s "$1" 2> /dev/null)" || return 1
  case "$p" in 'o "/'*'"') ;; *) return 1 ;; esac
  p="${p#o \"}"
  printf '%s\n' "${p%\"}"
}

# busctl_service_prop <object path> <Property> [<interface: Service (default), Socket, Mount, Swap>]: a Service property as busctl prints it (`a(ss) 1 "name" "path"`),
# rc 1 on a failure or an empty answer. `systemctl show` cannot be used: on systemd 259 it prints `Name=[unprintable]`
# for these properties, set or not.
busctl_service_prop() {
  local out
  out="$(busctl get-property org.freedesktop.systemd1 "$1" "org.freedesktop.systemd1.${3:-Service}" "$2" 2> /dev/null)" || return 1
  [ -n "$out" ] || return 1
  printf '%s\n' "$out"
}

# unit_busctl_prop <unit> <Property>: busctl_service_prop of the unit's object path. Any failure is rc 1.
unit_busctl_prop() {
  local p
  p="$(unit_busctl_path "$1")" || return 1
  busctl_service_prop "$p" "$2"
}

# LISTUNITS_JS: `busctl --json=short call ... ListUnits` on stdin -> `name objectpath Interface` for every loaded unit
# that can carry credentials (service, socket, mount, swap: the unit types with an exec context), in ANY ActiveState: an
# inactive unit that a timer or a socket starts later gets its credentials then (round 9). Nothing else is filtered: not
# the description (a `[systemd-run]` unit is a unit like any other; `systemd-run --collect` removes the dead ones) and not
# the load state.
LISTUNITS_JS='
const j = JSON.parse(require("fs").readFileSync(0, "utf8"));
const iface = { service: "Service", socket: "Socket", mount: "Mount", swap: "Swap" };
for (const x of j.data[0]) {
  const t = iface[x[0].slice(x[0].lastIndexOf(".") + 1)];
  if (t !== undefined) console.log(x[0] + " " + x[6] + " " + t);
}
'

# busctl_tokens <type> <busctl output>: the strings of an `as` or `a(ss)` answer, one per line, quotes removed; rc 1 when
# the type, the count or the number of fields does not fit.
busctl_tokens() {
  local -a f
  local n per i x
  read -ra f <<< "$2"
  [ "${f[0]:-}" = "$1" ] || return 1
  n="${f[1]:-}"
  [[ $n =~ ^[0-9]+$ ]] || return 1
  case "$1" in as) per=1 ;; 'a(ss)') per=2 ;; *) return 1 ;; esac
  [ "${#f[@]}" -eq $((2 + per * n)) ] || return 1
  for ((i = 2; i < ${#f[@]}; i++)); do
    x="${f[i]}"
    x="${x#\"}"
    printf '%s\n' "${x%\"}"
  done
}

# path_norm <absolute path>: the path with `//`, `.` and `..` segments resolved by STRING work only (like `realpath -m`
# without reading anything: no symlink is followed, nothing on disk is looked at). `/..` is `/`.
path_norm() {
  local seg r=""
  local -a parts=() st=()
  IFS=/ read -ra parts <<< "$1"
  for seg in ${parts[@]+"${parts[@]}"}; do
    case "$seg" in
      "" | .) ;;
      ..) [ "${#st[@]}" -eq 0 ] || unset 'st[${#st[@]}-1]' ;;
      *) st+=("$seg") ;;
    esac
  done
  for seg in ${st[@]+"${st[@]}"}; do r+="/$seg"; done
  printf '%s\n' "${r:-/}"
}

# cred_path_problem <credential id> <path or name>: for one (id, path) pair of a LoadCredential or LoadCredentialEncrypted
# of a unit outside this system, prints why it reaches a credential of ours (nothing printed = it does not): the id is one
# of ours; the path is an absolute path into a credential store (/etc/credstore, /etc/credstore.encrypted, /run/credstore,
# /run/credstore.encrypted, /usr/lib/credstore, /usr/lib/credstore.encrypted, /run/credentials: the directory or anything
# below it) after `.`/`..` are resolved as strings, or a parent of one (/, /etc, /run, /usr, /usr/lib); or the path is not
# absolute, which systemd takes as a credential NAME looked up in the stores, and that name is one of ours. Symlinks and
# hard links are not followed (a configuration check, docs/oracle.md section 23).
cred_path_problem() {
  local id="$1" raw="$2" p root
  if is_own_cred "$id"; then
    echo "$id"
    return 0
  fi
  case "$raw" in
    /*)
      p="$(path_norm "$raw")"
      for root in /etc/credstore /etc/credstore.encrypted /run/credstore /run/credstore.encrypted \
        /usr/lib/credstore /usr/lib/credstore.encrypted /run/credentials; do
        if [ "$p" = "$root" ] || [[ $p == "$root"/* ]]; then
          echo "path $raw"
          return 0
        fi
        if [ "$p" = / ] || [[ $root == "$p"/* ]]; then
          echo "path $raw (a parent of $root)"
          return 0
        fi
      done
      ;;
    *)
      if is_own_cred "$raw" || is_own_cred "${raw##*/}"; then echo "path $raw"; fi
      ;;
  esac
  return 0
}

# unit_foreign_key_users <allowed units, space separated>: the loaded units outside that set (any ActiveState) that reach,
# by id, by a LoadCredential or LoadCredentialEncrypted path, or by an Import glob, one of the credentials this system
# keeps (OWN_CREDS); one line each. A listing or a property that cannot be read is reported too (fail closed). Nothing
# printed means none. This is a check against SETUP MISTAKES (a second unit given a credential by hand), not a defence
# against root, who can read the credential store directly.
unit_foreign_key_users() {
  local list name path iface out ids g id why pr i ty step
  local -a t
  list="$(busctl --json=short call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager ListUnits 2> /dev/null | node -e "$LISTUNITS_JS" 2> /dev/null)" || {
    echo "(the unit list could not be read)"
    return 0
  }
  [ -n "$list" ] || {
    echo "(the unit list is empty)"
    return 0
  }
  while read -r name path iface; do
    case " $1 " in *" $name "*) continue ;; esac
    # LoadCredential and LoadCredentialEncrypted: (id, path) pairs
    for pr in LoadCredential LoadCredentialEncrypted; do
      out="$(busctl_service_prop "$path" "$pr" "$iface")" && ids="$(busctl_tokens 'a(ss)' "$out")" || {
        echo "$name ($pr could not be read)"
        continue 2
      }
      mapfile -t t <<< "$ids"
      for ((i = 0; i + 1 < ${#t[@]}; i += 2)); do
        why="$(cred_path_problem "${t[i]}" "${t[i + 1]}")"
        if [ -n "$why" ]; then
          echo "$name ($why)"
          continue 3
        fi
      done
    done
    # ImportCredential (globs) and ImportCredentialEx ((glob, rename) pairs): a glob that matches one of our ids
    for pr in ImportCredential ImportCredentialEx; do
      ty=as
      step=1
      if [ "$pr" = ImportCredentialEx ]; then
        ty='a(ss)'
        step=2
      fi
      out="$(busctl_service_prop "$path" "$pr" "$iface")" && ids="$(busctl_tokens "$ty" "$out")" || {
        echo "$name ($pr could not be read)"
        continue 2
      }
      mapfile -t t <<< "$ids"
      for ((i = 0; i < ${#t[@]}; i += step)); do
        g="${t[i]}"
        [ -n "$g" ] || continue
        for id in "${OWN_CREDS[@]}"; do
          # shellcheck disable=SC2053
          if [[ $id == $g ]]; then
            echo "$name ($pr $g)"
            continue 4
          fi
        done
      done
    done
  done <<< "$list"
}

# unit_foreign_runtime_users <allowed units, space separated>: one line per credential of this system that is found, by
# NAME, in the runtime directory (/run/credentials/<unit>/) of a unit outside that set. Listed as root, two levels deep,
# names only: no file is opened or read. A listing that fails is reported (fail closed).
unit_foreign_runtime_users() {
  local base="$SYS/run/credentials" rc e rel unit name
  local -a hv=()
  mapfile -d '' -t hv < <(
    rc=0
    sudo find "$base" -mindepth 2 -maxdepth 2 -printf '%h/%f\0' 2> /dev/null || rc=$?
    printf 'RC=%s\0' "$rc"
  )
  rc="${hv[${#hv[@]} - 1]#RC=}"
  unset "hv[${#hv[@]} - 1]"
  if [ "$rc" != 0 ]; then
    echo "(the runtime credential directories could not be listed)"
    return 0
  fi
  for e in ${hv[@]+"${hv[@]}"}; do
    rel="${e#"$base"/}"
    unit="${rel%%/*}"
    name="${rel#*/}"
    case " $1 " in *" $unit "*) continue ;; esac
    if is_own_cred "$name"; then echo "${unit//[^A-Za-z0-9_.@:-]/?} (runtime credential $name)"; fi
  done
  return 0
}

# unit_busctl_forbidden <unit>: the credential properties that are never allowed on a unit of this system and that
# systemd reports as anything but empty (or could not report): exactly `a(say) 0` for SetCredential and
# SetCredentialEncrypted, `a(ss) 0` for LoadCredentialEncrypted and ImportCredentialEx, `as 0` for ImportCredential.
# Prints one line per bad property; nothing means clean. LoadCredential, the one allowed directive, is unit_load_problem's.
unit_busctl_forbidden() {
  local spec prop want got
  for spec in 'SetCredential|a(say) 0' 'SetCredentialEncrypted|a(say) 0' 'LoadCredentialEncrypted|a(ss) 0' \
    'ImportCredentialEx|a(ss) 0' 'ImportCredential|as 0'; do
    prop="${spec%%|*}"
    want="${spec#*|}"
    got="$(unit_busctl_prop "$1" "$prop")" || {
      echo "$prop (busctl failed)"
      continue
    }
    [ "$got" = "$want" ] || echo "$prop"
  done
}

# unit_effective_load <unit>: the LoadCredential pairs systemd holds, one `name path` per line; rc 1 on any failure or
# an answer whose count and fields disagree.
unit_effective_load() {
  local out n i a b
  local -a f
  out="$(unit_busctl_prop "$1" LoadCredential)" || return 1
  read -ra f <<< "$out"
  [ "${f[0]:-}" = 'a(ss)' ] || return 1
  n="${f[1]:-}"
  [[ $n =~ ^[0-9]+$ ]] || return 1
  [ "${#f[@]}" -eq $((2 + 2 * n)) ] || return 1
  for ((i = 0; i < n; i++)); do
    a="${f[2 + 2 * i]}"
    b="${f[3 + 2 * i]}"
    [[ $a =~ ^\"[^\"]+\"$ && $b =~ ^\"[^\"]+\"$ ]] || return 1
    a="${a#\"}"
    b="${b#\"}"
    printf '%s %s\n' "${a%\"}" "${b%\"}"
  done
}

# unit_load_problem <unit> <instance letter>: prints a line when the LoadCredential systemd holds is not exactly what
# the unit text names. The text check allows plain names only (no :path), and systemd then reports each as (name,
# name); so the effective list must be those pairs, in any order. Nothing printed means they agree.
unit_load_problem() {
  local want got
  want="$(unit_credentials "$1" "$2" | grep -v '^$' | awk '{ print $0 " " $0 }' | sort || true)"
  got="$(unit_effective_load "$1")" || {
    echo "systemd's LoadCredential of $1 could not be read"
    return 0
  }
  got="$(sort <<< "$got")"
  [ "$got" = "$want" ] || echo "systemd holds LoadCredential '$(tr '\n' ',' <<< "$got")' but the unit text names '$(tr '\n' ',' <<< "$want")'"
}

# unit_forbidden_lines: the normalised lines of the unit text on stdin that are never allowed on a unit of this system
# (they would pull credentials the checks above do not list).
unit_forbidden_lines() {
  unit_normalize | grep -E '^(ImportCredential|LoadCredentialEncrypted|SetCredential|SetCredentialEncrypted)=' || true
}

# unit_path_lines: the normalised LoadCredential= lines with the NAME:PATH form (the names are read before the colon,
# so a path could point a listed name at any file).
unit_path_lines() {
  unit_normalize | grep -E '^LoadCredential=[^:]*:' || true
}

# unit_load_values <instance letter>: the LoadCredential= values of the unit text on stdin, %i replaced.
unit_load_values() {
  unit_normalize | grep -E '^LoadCredential=' | sed -E "s/^LoadCredential=//; s/%i/$1/g" || true
}

# unit_credentials <unit> <instance letter>: the LoadCredential= values of the unit as `systemctl cat` prints it.
unit_credentials() {
  local text
  text="$(systemctl cat "$1" 2> /dev/null)" || return 1
  unit_load_values "$2" <<< "$text"
}

# unit_runtime_problem <unit> <instance letter> <unit text> <ActiveState>: prints why the credential names in the unit's
# runtime directory (/run/credentials/<unit>/, tested and listed as root, NAMES only) are not exactly the names its unit
# text gives; nothing printed means they are. A name outside [A-Za-z0-9_.-] is refused (dot-names are listed). A directory
# that exists and cannot be listed is a failure whatever the unit names. A directory that does not exist is a failure only
# when the unit names credentials; a unit that is still starting (activating, auto-restart, maintenance) is said to be so.
# Safe under `set -e` on its own: every status is captured with `|| rc=$?`.
unit_runtime_problem() {
  local dir="$SYS/run/credentials/$1" st="${4:-active}" ss want have n rc missing extra
  local -a hv=()
  want="$(unit_load_values "$2" <<< "$3" | sed 's/:.*//' | grep -v '^$' | sort -u || true)"
  rc=0
  sudo test -e "$dir" || rc=$?
  if [ "$rc" != 0 ]; then
    # missing, or sudo itself does not work: the parent tells them apart
    rc=0
    sudo test -d "$SYS/run/credentials" || rc=$?
    if [ "$rc" != 0 ]; then
      echo "its runtime credentials cannot be listed"
      return 0
    fi
    [ -z "$want" ] || {
      ss="$(systemctl show -p SubState --value "$1" 2> /dev/null)" || ss=""
      case "$st" in
        activating | maintenance | deactivating | refreshing)
          echo "its runtime credential directory does not exist (ActiveState $st, SubState ${ss:-unknown}): the unit is not up, so what it holds cannot be checked; run verify again when it is running (its unit names: ${want//$'\n'/ })"
          ;;
        *)
          echo "its running process lacks credentials its unit names: ${want//$'\n'/ } (ActiveState $st, SubState ${ss:-unknown}; its runtime directory does not exist: is the file in /etc/credstore? then restart the unit)"
          ;;
      esac
    }
    return 0
  fi
  mapfile -d '' -t hv < <(
    rc=0
    sudo find "$dir" -mindepth 1 -maxdepth 1 -printf '%f\0' 2> /dev/null || rc=$?
    printf 'RC=%s\0' "$rc"
  )
  rc="${hv[${#hv[@]} - 1]#RC=}"
  unset "hv[${#hv[@]} - 1]"
  if [ "$rc" != 0 ]; then
    echo "its runtime credentials cannot be listed"
    return 0
  fi
  for n in ${hv[@]+"${hv[@]}"}; do
    [[ $n =~ ^[A-Za-z0-9_.-]+$ ]] || {
      echo "a runtime credential has a name outside [A-Za-z0-9_.-]"
      return 0
    }
  done
  have="$( (printf '%s\n' ${hv[@]+"${hv[@]}"} | grep -v '^$' || true) | sort -u)"
  extra="$(comm -13 <(printf '%s\n' "$want") <(printf '%s\n' "$have") | grep -v '^$' | tr '\n' ' ' || true)"
  missing="$(comm -23 <(printf '%s\n' "$want") <(printf '%s\n' "$have") | grep -v '^$' | tr '\n' ' ' || true)"
  [ -z "$extra" ] || echo "its running process holds credentials its unit does not name: ${extra% } (a removed drop-in? restart the unit)"
  [ -z "$missing" ] || echo "its running process lacks credentials its unit names: ${missing% } (is the file in /etc/credstore? then restart the unit)"
  return 0
}

# unit_optional_state <unit>: for a unit that may be absent (the keeper, the display recorder): `check` when systemd
# has it loaded, `skip` only when systemd does not know it (not-found) AND it is not running (inactive or failed),
# else `bad:<why>` (an empty or failed `systemctl show`, bad-setting, masked, error, or not-found while active).
unit_optional_state() {
  local ls as
  ls="$(systemctl show -p LoadState --value "$1" 2> /dev/null)" || ls=""
  as="$(systemctl show -p ActiveState --value "$1" 2> /dev/null)" || as=""
  if [ -z "$ls" ] || [ -z "$as" ]; then
    echo "bad:systemctl show gave no LoadState or ActiveState"
    return 0
  fi
  case "$ls" in
    loaded) echo check ;;
    not-found)
      case "$as" in
        inactive | failed) echo skip ;;
        *) echo "bad:systemd cannot load it (not-found) but it is $as" ;;
      esac
      ;;
    *) echo "bad:LoadState is $ls" ;;
  esac
}

# net_creds_ok <names, space separated with a trailing space> <expected first name, or empty>: the first name is the
# one expected (if any), every other is a listed network credential, none twice
net_creds_ok() {
  local -a arr
  local n seen=" "
  read -ra arr <<< "$1"
  if [ -n "$2" ]; then
    [ "${#arr[@]}" -ge 1 ] && [ "${arr[0]}" = "$2" ] || return 1
    arr=("${arr[@]:1}")
  fi
  for n in ${arr[@]+"${arr[@]}"}; do
    is_net_cred "$n" || return 1
    case "$seen" in *" $n "*) return 1 ;; esac
    seen+="$n "
  done
  return 0
}

cmd_verify() {
  local u i pid1 imp pid2 first="" second="" kind v lc names t since healthf age pub out k text odd letter st want have OPT_CHECK=" "
  VFAIL=0
  config_load
  for u in "${SERVICES[@]}"; do
    systemctl is-active --quiet "$u" || vfail "$u is not active"
  done
  [ "$VFAIL" = 0 ] || return 1
  # Stable MainPID and NRestarts: two reads a few seconds apart.
  for u in "${SERVICES[@]}"; do first+="$(show "$u" MainPID):$(show "$u" NRestarts) "; done
  sleep 5
  for u in "${SERVICES[@]}"; do second+="$(show "$u" MainPID):$(show "$u" NRestarts) "; done
  [ "$first" = "$second" ] || vfail "a service restarted during the check ($first -> $second)"
  for u in "${SERVICES[@]}"; do
    pid1="$(show "$u" MainPID)"
    kind=checker
    case "$u" in pow-oracle-key@*) kind=keyd ;; esac
    unit_sandboxed "$u" "$pid1" "$kind" || vfail "$WHY"
  done
  for i in "${INSTANCES[@]}"; do
    socket_ok "$i" checker || vfail "$WHY"
    socket_ok "$i" keyd || vfail "$WHY"
  done
  # Credentials named by each unit, read from the rendered unit files (systemctl cat): systemd 259 prints
  # LoadCredential as [unprintable] in `show`. %i in the template is the instance letter.
  for i in "${INSTANCES[@]}"; do
    v="$(unit_credentials "pow-oracle-signer@$i.service" "$i")" || {
      vfail "pow-oracle-signer@$i.service: systemctl cat failed (its credentials cannot be read)"
      v=""
    }
    names=""
    while IFS= read -r t; do [ -z "$t" ] || names+="${t%%:*} "; done <<< "$v"
    # docs/oracle.md section 20.22: its own IPC token first, then any subset of the listed network credentials, each once
    net_creds_ok "$names" "$(tok_name "$i")" ||
      vfail "checker $i names credentials '$names' (expected its IPC token $(tok_name "$i"), then listed network credentials at most once each)"
    v="$(unit_credentials "pow-oracle-key@$i.service" "$i")" || {
      vfail "pow-oracle-key@$i.service: systemctl cat failed (its credentials cannot be read)"
      v=""
    }
    names=""
    while IFS= read -r t; do [ -z "$t" ] || names+="${t%%:*} "; done <<< "$v"
    [ "$names" = "$(key_name "$i") " ] || vfail "key holder $i names credentials '$names' (expected only $(key_name "$i"))"
    [ "$(show "pow-oracle-key@$i.service" PrivateNetwork)" = yes ] || vfail "key holder $i does not have PrivateNetwork=yes"
  done
  # the keeper and the display recorder (installed by their own installers, if present): skipped only when systemd does
  # not know the unit AND it is not running; anything else that is not `loaded` is a failure
  for u in pow-keeper.service pow-display-recorder.service; do
    st="$(unit_optional_state "$u")"
    case "$st" in
      check) OPT_CHECK+="$u " ;;
      skip) ;;
      *) vfail "$u: ${st#bad:}" ;;
    esac
  done
  case "$OPT_CHECK" in
    *" pow-keeper.service "*)
      v="$(unit_credentials pow-keeper.service x)" || {
        vfail "pow-keeper.service: systemctl cat failed (its credentials cannot be read)"
        v=""
      }
      case "$v" in *oracle-signer-*) vfail "the keeper names an oracle-signer-* credential" ;; esac
      for t in "${NET_CRED_NAMES[@]}"; do
        case "$v" in *"$t"*) vfail "the keeper names the $t credential" ;; esac
      done
      ;;
  esac
  # the display recorder may carry any subset of the listed ones
  case "$OPT_CHECK" in
    *" pow-display-recorder.service "*)
      names=""
      v="$(unit_credentials pow-display-recorder.service x)" || {
        vfail "pow-display-recorder.service: systemctl cat failed (its credentials cannot be read)"
        v=""
      }
      while IFS= read -r t; do [ -z "$t" ] || names+="${t%%:*} "; done <<< "$v"
      net_creds_ok "$names" "" || vfail "the display recorder names credentials '$names' (expected only listed network credentials, once each)"
      ;;
  esac
  # docs/oracle.md section 20.22 ruling 14: no unit of this system has an ImportCredential= line at all (it would pull
  # credentials the lines above do not list), and no LoadCredential= line has the NAME:PATH form (the names above are
  # read before the colon, so a path could point a listed name at any file)
  for u in "${SERVICES[@]}" pow-keeper.service pow-display-recorder.service; do
    # a unit of this system is read strictly; the keeper and the optional display recorder may be absent (not loaded)
    case " ${SERVICES[*]} $OPT_CHECK" in
      *" $u "*) ;;
      *) continue ;;
    esac
    text="$(systemctl cat "$u" 2> /dev/null)" || {
      vfail "$u: systemctl cat failed (the unit cannot be checked)"
      continue
    }
    # raw bytes first (a CR, NUL or BOM hides a directive from the line checks), then what systemd itself reports
    odd="$(unit_odd_bytes "$u")" || odd=failed
    [ "$odd" = 0 ] || vfail "$u has a CR, NUL or UTF-8 BOM byte in its unit text, or it could not be read (not allowed on any unit)"
    imp="$(unit_busctl_forbidden "$u")"
    [ -z "$imp" ] ||
      vfail "$u: systemd reports (or could not report) a credential setting that is never allowed: $(tr '\n' ',' <<< "$imp")"
    letter="${u#*@}"
    case "$u" in *@*) letter="${letter%%.*}" ;; *) letter=x ;; esac
    imp="$(unit_load_problem "$u" "$letter")"
    [ -z "$imp" ] || vfail "$u: $imp"
    # what the RUNNING process holds: a credential from a drop-in removed since the process started stays in
    # /run/credentials/<unit>/ until the unit restarts (and daemon-reload does not show it). Names only, never contents.
    # Any state but inactive or failed counts (activating, reloading and deactivating units still hold them).
    st="$(systemctl show -p ActiveState --value "$u" 2> /dev/null)" || st=""
    case "$st" in
      inactive | failed) ;;
      "") vfail "$u: systemctl show gave no ActiveState" ;;
      *)
        imp="$(unit_runtime_problem "$u" "$letter" "$text" "$st")"
        [ -z "$imp" ] || vfail "$u: $imp"
        ;;
    esac
    imp="$(unit_forbidden_lines <<< "$text")"
    [ -z "$imp" ] || vfail "$u has an ImportCredential=, LoadCredentialEncrypted=, SetCredential= or SetCredentialEncrypted= line (not allowed on any unit)"
    imp="$(unit_path_lines <<< "$text")"
    [ -z "$imp" ] || vfail "$u has a LoadCredential= line with a :path (only plain credential names are allowed)"
  done
  # no other unit loads a credential of this system
  imp="$(unit_foreign_key_users "${SERVICES[*]} pow-keeper.service pow-display-recorder.service")"
  [ -z "$imp" ] || vfail "a unit outside this system loads one of its credentials: $(tr '\n' ',' <<< "$imp")"
  # ... and none holds one at runtime (names only, as root; no file is read)
  imp="$(unit_foreign_runtime_users "${SERVICES[*]} pow-keeper.service pow-display-recorder.service")"
  [ -z "$imp" ] || vfail "a unit outside this system holds one of its credentials at runtime: $(tr '\n' ',' <<< "$imp")"
  backup_list_ok
  # health.json of each checker: fresh, the right key, a sane clock.
  for i in "${INSTANCES[@]}"; do
    k="$(idx_of "$i")"
    healthf="$(health_file "$i")"
    if ! sudo test -f "$healthf"; then
      vfail "no health.json of checker $i"
      continue
    fi
    age=$(($(date +%s) - $(sudo stat -c %Y "$healthf")))
    [ "$age" -lt 900 ] || vfail "health.json of checker $i is $age s old (limit 900)"
    out="$(sudo cat "$healthf" | node -e "$HEALTH_JS" check "${SIGNER_B58[$k]}" 2>&1)" || vfail "health.json of checker $i: $out"
  done
  # From inside checker a, checker b's credential path does not exist.
  pid1="$(show pow-oracle-signer@a.service MainPID)"
  for t in /run/credentials/pow-oracle-signer@b.service "/etc/credstore/$(tok_name b)" "/etc/credstore/$(key_name b)"; do
    lc=0
    sudo nsenter -t "$pid1" -m -- test -e "$t" || lc=$?
    [ "$lc" = 1 ] || vfail "from inside checker a, $t is visible (check exited $lc, expected 1)"
  done
  journal_clean || vfail "the journal of the oracle units holds a key-like or token-like string (look: journalctl -u 'pow-oracle-*')"
  if [ "$VFAIL" != 0 ]; then
    echo "$ME: verify FAILED" >&2
    return 1
  fi
  if [ -n "$VERIFY_MARKET" ]; then
    for i in "${INSTANCES[@]}"; do
      echo -n "checker $i: "
      sudo cat "$(health_file "$i")" | node -e "$HEALTH_JS" market "$VERIFY_MARKET" || echo "(no readable health.json)"
    done
  fi
  echo "$ME: verify passed: six services and sockets healthy, sandboxes in place, credentials and keys as designed"
}

# The journal of the oracle units since the install holds no 128-hex or 64-integer-array string and no token. Output
# goes through a pipe to grep (whose own output is discarded): nothing is printed, nothing is stored. A journal that
# cannot be read counts as not clean.
journal_grep() { # <grep arguments>: 0 = found, 1 = not found, 2 = the journal could not be read
  local since_s since units=() u rcs
  since_s="$(sudo stat -c %Y "$ETC/oracle-key-a.env" 2> /dev/null || echo 0)"
  since="$(date -u -d "@$since_s" '+%Y-%m-%d %H:%M:%S')"
  for u in "${SERVICES[@]}" "${SOCKETS[@]}" pow-display-recorder.service; do units+=(-u "$u"); done
  set +e
  sudo journalctl --no-pager -o cat --since "$since" "${units[@]}" 2> /dev/null | grep "$@" > /dev/null 2>&1
  rcs=("${PIPESTATUS[@]}")
  set -e
  [ "${rcs[0]}" = 0 ] || return 2
  return "${rcs[1]}"
}

journal_clean() {
  local i rc=0
  journal_grep -E "[0-9a-f]{128}|$KEY_ARRAY_RE" || rc=$?
  [ "$rc" = 1 ] || return 1
  rc=0
  journal_grep -F -f <(for i in "${INSTANCES[@]}"; do
    sudo cat "$CREDSTORE/$(tok_name "$i")"
    echo
  done) || rc=$?
  [ "$rc" = 1 ] || return 1
  # docs/oracle.md section 20.22: the value of every listed network credential, raw and base64 (read by root, compared,
  # never printed or put in argv)
  local nc v any=0
  for nc in "${NET_CRED_NAMES[@]}"; do
    sudo test -f "$CREDSTORE/$nc" || continue
    v="$(sudo cat "$CREDSTORE/$nc")" || return 1
    [ -n "$v" ] || return 1
    any=1
  done
  unset v
  if [ "$any" = 1 ]; then
    rc=0
    journal_grep -F -f <(
      for nc in "${NET_CRED_NAMES[@]}"; do
        sudo test -f "$CREDSTORE/$nc" || continue
        v="$(sudo cat "$CREDSTORE/$nc")"
        printf '%s\n' "$v"
        printf '%s' "$v" | base64 -w0
        echo
      done
    ) || rc=$?
    [ "$rc" = 1 ] || return 1
  fi
  return 0
}

# ---------------------------------------------------------------- status / stop

cmd_status() {
  local u i age f
  for u in "${SERVICES[@]}" "${SOCKETS[@]}"; do
    echo "$u: $(systemctl is-active "$u" 2> /dev/null || true) (NRestarts $(show "$u" NRestarts))"
  done
  echo "--- recent logs"
  # The units never log a key or a token; this sed is only a backstop.
  { sudo journalctl --no-pager -n 20 -u 'pow-oracle-key@*' -u 'pow-oracle-signer@*' || true; } |
    sed -E 's/[0-9a-fA-F]{64,}/REDACTED/g; s/api-key=[A-Za-z0-9-]+/api-key=REDACTED/g' || true
  echo "--- health.json (display only)"
  for i in "${INSTANCES[@]}"; do
    f="$(health_file "$i")"
    if sudo test -f "$f"; then
      age=$(($(date +%s) - $(sudo stat -c %Y "$f")))
      echo -n "checker $i: "
      sudo cat "$f" | node -e "$HEALTH_JS" status x "$age" || echo "(unreadable)"
    else
      echo "checker $i: no health.json"
    fi
  done
}

# The keeper's mode is the Environment=KEEPER_OBSERVATION_SOURCE= line of the installed keeper unit (docs/services.md §5).
keeper_on_signers() {
  sudo test -f "$UNIT_DIR/pow-keeper.service" && sudo cat "$UNIT_DIR/pow-keeper.service" |
    grep -xF 'Environment=KEEPER_OBSERVATION_SOURCE=signers' > /dev/null
}

cmd_stop() {
  if keeper_on_signers; then
    echo "$ME: the keeper is currently on signers: switching it to none first (stop does this only in that case)"
    if ! "$SERVICES_INSTALLER" install --observation none --unit-only; then
      # With the checkers down the keeper cannot propose on signers: stop them anyway, and say so.
      sudo systemctl stop "${SOCKETS[@]}" "${SERVICES[@]}" || true
      die "switching the keeper to none failed (the keeper may still be on signers); the checkers and key holders are stopped anyway, so it cannot propose. Fix the keeper by hand"
    fi
  fi
  sudo systemctl stop "${SOCKETS[@]}" "${SERVICES[@]}"
  echo "$ME: the checkers, the key holders and their sockets are stopped (release, units, credentials and state stay)"
}

# ---------------------------------------------------------------- reset-keyd

cmd_reset_keyd() {
  local i stamp d moved=0 keys=()
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  for i in "${INSTANCES[@]}"; do keys+=("pow-oracle-key@$i.socket" "pow-oracle-key@$i.service"); done
  # Sockets first, so a request cannot start a key holder on the old state while it is being moved.
  sudo systemctl stop "${keys[@]}" || die "stopping the key holders failed, nothing moved"
  for i in "${INSTANCES[@]}"; do
    for d in "$SYS/var/lib/private/pow-oracle-key-$i" "$SYS/var/lib/private/pow-oracle-key-$i-hwm"; do
      sudo test -e "$d" || continue
      sudo test ! -e "$d.restored-$stamp" || die "$d.restored-$stamp exists, refusing"
      sudo mv -T "$d" "$d.restored-$stamp" || die "moving $d aside failed (the key holders stay stopped)"
      echo "$ME: moved $d to $d.restored-$stamp"
      moved=$((moved + 1))
    done
  done
  sudo systemctl start "${keys[@]}" || die "starting the key holders failed"
  echo "$ME: $moved state directories moved aside (never deleted); the key holders started fresh and sit out running markets until a new sign epoch begins"
}

# ---------------------------------------------------------------- switch-keeper

cmd_switch_keeper() {
  local f
  [ -x "$SERVICES_INSTALLER" ] || die "$SERVICES_INSTALLER is missing or not executable"
  if [ "$SWITCH_TO" = none ]; then
    # The way back: always allowed (the open-market refusal applies to signers only).
    "$SERVICES_INSTALLER" install --observation none --unit-only
    return
  fi
  # signers: the whole system healthy, verify passing, no hand keys left, no manual market open (O33).
  config_load
  for f in "$UNIT_DIR/pow-oracle-signer@.service" "$UNIT_DIR/pow-oracle-key@.service"; do
    sudo test -f "$f" || die "the oracle system is not installed ($f is missing): run install first, refusing"
  done
  START_NS=0
  # verify first: it fails fast on a structural problem (a drop-in, a shared namespace); the health wait is for slow starts.
  cmd_verify || die "verify did not pass, refusing to switch the keeper"
  check_health || die "the signers are not healthy: $WHY. Refusing to switch the keeper"
  shopt -s nullglob
  local hand=(keys/oracle-*.json)
  shopt -u nullglob
  if [ "$KEEP_HAND_KEYS" = 1 ]; then
    # §20.15: only on a devnet/localnet config; the key files are named, never opened.
    case "$CLUSTER" in
      devnet | localnet) ;;
      *) die "--keep-hand-keys is only accepted when config.cluster is devnet or localnet (found '$CLUSTER'), refusing" ;;
    esac
    echo "$ME: --keep-hand-keys: switching the keeper to signers while ${#hand[@]} hand key file(s) keys/oracle-*.json still exist (devnet hybrid settlement, docs/oracle.md section 20.15); the same oracle key then exists twice"
  else
    [ "${#hand[@]}" = 0 ] || die "${hand[*]} still exist: run retire-hand-keys --confirm first, refusing to switch the keeper (devnet only: --keep-hand-keys, docs/oracle.md section 20.15)"
  fi
  # A copy of an oracle key anywhere under $HOME (not only in this checkout) is a hand key that still exists.
  # With --keep-hand-keys only the repo's own keys/ directory is exempt; any other copy still refuses.
  if [ "$KEEP_HAND_KEYS" = 1 ]; then home_key_copies "$REPO/keys"; else home_key_copies; fi
  if [ "${#STRAYS[@]}" -gt 0 ]; then
    for f in "${STRAYS[@]}"; do echo "$ME: STRAY oracle key copy: $f" >&2; done
    die "${#STRAYS[@]} file(s) in $HOME hold an oracle signer's key: remove them (shred -u) and run retire-hand-keys --confirm, refusing to switch the keeper"
  fi
  if [ "$KEEP_HAND_KEYS" = 1 ]; then no_open_manual_markets keep; else no_open_manual_markets; fi
  # All checks passed: the one-shot permission the services installer demands (root 0600, naming this release).
  sudo install -d -m 0750 -o root -g pow-oracle-ipc "$SYS/run/pow-oracle"
  sudo_write "$SYS/run/pow-oracle/switch-keeper.ok" 600 "release=$(git rev-parse HEAD)"$'
'
  if [ "$KEEP_HAND_KEYS" = 1 ]; then
    sudo_write "$SYS/run/pow-oracle/keep-hand-keys.note" 600 "release=$(git rev-parse HEAD) keep_hand_keys=1 hand_key_files=${#hand[@]}"$'
'
    # Durable record (the /run note is tmpfs): append-only, in the same /etc/pow-markets the installer owns.
    keep_hand_log "switch-keeper hand_key_files=${#hand[@]}"
  fi
  local rc=0
  "$SERVICES_INSTALLER" install --observation signers || rc=$?
  sudo rm -f "$SYS/run/pow-oracle/switch-keeper.ok" # it is deleted on use; this covers an installer that died first
  return "$rc"
}

case "$CMD" in
  check) cmd_check ;;
  creds) cmd_creds ;;
  retire-hand-keys) cmd_retire ;;
  reset-keyd) cmd_reset_keyd ;;
  install) cmd_install ;;
  switch-keeper) cmd_switch_keeper ;;
  status) cmd_status ;;
  verify)
    if [ -n "$VERIFY_RECORDING" ]; then cmd_verify_recording "$VERIFY_RECORDING"; else cmd_verify; fi
    ;;
  stop) cmd_stop ;;
esac
