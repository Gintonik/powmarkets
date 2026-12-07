#!/usr/bin/env bash
# Install / update the pow.markets website on the dev server: Caddy (apt) serving the static app, the
# web API (pow-web) and the fee relay (pow-relay) as hardened SYSTEM services (each its own
# DynamicUser, no access to /home). Operator only, after approval. Run it as your own user
# (never with sudo in front): it calls sudo itself where needed. No prompts.
# Spec: docs/webapp.md §1.1–1.4, §7, §13; docs/relay.md §1, §7, §13; docs/oracle.md §14.5. Same F/G/H
# rules as scripts/devnet-services-system.sh (services/REVIEW-3-DECISIONS.md).
#
#   check          sandbox probe: a throwaway unit with each service's hardening block must read
#                  /etc/os-release but must not see $HOME (and, once they exist, pow-web must not read
#                  the relay key, pow-relay must not read web.env)
#   install-caddy  apt install of Caddy from Caddy's official repo (signing key fingerprint checked),
#                  pinned to the 2.10 series; refuses unless `caddy version` is >= 2.8
#   build          as the user: app/ (npm ci --ignore-scripts, npm run build) and services/ (npm ci,
#                  build of common, web, relay). --require-privy refuses while config/web-devnet.json
#                  still holds the Privy placeholder
#   install        stage a release (allowlist + production dependencies) as the user, scan it, copy it
#                  root-owned to /opt/pow-web.new, probe, write /etc/pow-markets/{web,relay,caddy}.env,
#                  /etc/credstore/relay-key and the units, swap, enable + restart, check health, then
#                  `caddy validate` the release's Caddyfile, install it to /etc/caddy/Caddyfile, reload
#                  Caddy and check it; roll back if unhealthy or interrupted.
#                  [--acme-email ADDRESS] (else POW_ACME_EMAIL from .env)
#   verify         post-install proof: site + CSP, API and relay routes, inbox log scrub (oracle §14.5),
#                  inbox up/down responses, cross-service sandbox probes, secret scan of the release
#   status         unit state, recent logs, local health (display only)
#   stop           stop pow-web and pow-relay (Caddy keeps serving the site and the faucet route)
#
# The relay key (keys/relay.json, mode 600) is created and funded with devnet SOL outside this script,
# after approval; this script only checks it and copies it to /etc/credstore.
#
# POW_SYS_ROOT (tests only, default empty, needs POW_TEST_ALLOW_SYS_ROOT=1 in the environment) is
# prefixed to every system path written or checked.
set -euo pipefail

ME="devnet-web-system"
die() {
  echo "$ME: $*" >&2
  exit 1
}
USAGE="usage: scripts/devnet-web-system.sh {check|install-caddy|build [--require-privy]|install [--acme-email ADDRESS]|verify|status|stop}"

[ "$(id -u)" != 0 ] || die "run this as your own user, not as root or with sudo in front: it calls sudo itself"

# G8: the test seam and HOME are captured before lib.sh sources .env, and .env may change neither.
SYS="${POW_SYS_ROOT:-}"
if [ -n "$SYS" ]; then
  [ "${POW_TEST_ALLOW_SYS_ROOT:-}" = 1 ] ||
    die "POW_SYS_ROOT is set but POW_TEST_ALLOW_SYS_ROOT=1 is not (tests only), refusing"
else
  HOME="$(getent passwd "$(id -u)" | cut -d: -f6)" || die "getent passwd failed, refusing"
  export HOME
fi
[ -n "$HOME" ] && [ -d "$HOME" ] || die "HOME ($HOME) is not a directory, refusing"
ORIG_HOME="$HOME"
readonly SYS ORIG_HOME

# Arguments are parsed before anything else runs (a usage error touches nothing).
CMD="${1:-}"
[ $# -gt 0 ] && shift
ARG_EMAIL=""
REQUIRE_PRIVY=0
while [ $# -gt 0 ]; do
  case "$CMD:$1" in
    install:--acme-email)
      [ $# -ge 2 ] || die "$USAGE"
      ARG_EMAIL="$2"
      shift 2
      ;;
    install:--acme-email=*)
      ARG_EMAIL="${1#--acme-email=}"
      shift
      ;;
    build:--require-privy)
      REQUIRE_PRIVY=1
      shift
      ;;
    *) die "$USAGE" ;;
  esac
done
case "$CMD" in
  check | install-caddy | build | install | verify | status | stop) ;;
  *) die "$USAGE" ;;
esac

# Values must come from the guarded .env only (F8), never from the caller's environment.
RELAY_LIMIT_VARS=(RELAY_MAX_CU_PRICE RELAY_MAX_SLIPPAGE_BPS RELAY_MIN_LAMPORTS RELAY_DAILY_CAP_LAMPORTS
  RELAY_WALLET_TX_PER_DAY RELAY_WALLET_ATA_PER_DAY RELAY_IP_TX_PER_DAY RELAY_IP_ATA_PER_DAY)
RELAY_LIMIT_DEFAULTS=(100000 500 50000000 2000000000 300 10 1000 30) # docs/relay.md §7
unset RPC_URL KEEPER_RPC_URL POW_ACME_EMAIL WEB_RELAY_ENABLED "${RELAY_LIMIT_VARS[@]}"
# shellcheck source=devnet/lib.sh
. "$(dirname "$0")/devnet/lib.sh"

[ "${POW_SYS_ROOT:-}" = "$SYS" ] || die "POW_SYS_ROOT was changed by .env, refusing"
[ "$HOME" = "$ORIG_HOME" ] || die "HOME was changed by .env, refusing"

OPT_REAL="/opt/pow-web" # as named in the units and the Caddyfile
OPT="$SYS$OPT_REAL"
ETC="$SYS/etc/pow-markets"
PREV="$ETC/prev-web" # not prev/: that one belongs to devnet-services-system.sh
CREDSTORE="$SYS/etc/credstore"
UNIT_DIR="$SYS/etc/systemd/system"
CADDY_DIR="$SYS/etc/caddy"
DROPIN_DIR="$UNIT_DIR/caddy.service.d"
FEED_DIR="$SYS/var/lib/pow-oracle-feed"
FEED_DISPLAY_DIR="$SYS/var/lib/pow-oracle-feed-display" # D39 display recorder (its installer owns it)
UNIT_SRC="services/systemd/system"
UNITS="pow-web.service pow-relay.service"
NODE_IN_UNIT="$OPT_REAL/node/bin/node" # as seen inside a unit's own mount namespace (G4)
RELAY_RPC_URL="https://api.devnet.solana.com" # public devnet: relay traffic never spends the Helius allowance
WEB_ORIGIN="https://pow.markets"
SITE_HOST="pow.markets"
WEB_HEALTH_URL="http://127.0.0.1:8789/api/health"
RELAY_HEALTH_URL="http://127.0.0.1:8790/health"
BROKEN="$OPT.INSTALL-BROKEN" # H2: written when a rollback or an /etc restore failed

# Caddy's official apt repo (https://caddyserver.com/docs/install#debian-ubuntu-raspbian).
CADDY_KEY_URL="https://dl.cloudsmith.io/public/caddy/stable/gpg.key"
CADDY_KEY_FPR="65760C51EDEA2017CEA2CA15155B6D79CA56EA34"
CADDY_KEYRING="/usr/share/keyrings/caddy-stable-archive-keyring.gpg"
CADDY_APT_LINE="deb [signed-by=$CADDY_KEYRING] https://dl.cloudsmith.io/public/caddy/stable/deb/debian any-version main"
CADDY_SERIES="2.10"
# The apt package's binary, by absolute path (never looked up on PATH, so tests see only $SYS).
CADDY="$SYS/usr/bin/caddy"

# The one key this script copies (F10/G7). Nothing else is ever copied.
KEY_DIR="keys"
RELAY_KEY_SRC="keys/relay.json"
RELAY_KEY_NAME="relay-key"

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

# probe <unit> <expected exit code> <command...>: runs the command in a transient unit with the
# unit's whole hardening block, as a fresh DynamicUser, or as PROBE_UID:PROBE_GID when set (verify:
# the running service's own uid and gid). The exit code must match exactly.
PROBE_UID=""
PROBE_GID=""
probe() {
  local unit="$1" want="$2" line rc=0
  shift 2
  local props=()
  if [ -n "$PROBE_UID" ]; then
    props=(-p "User=$PROBE_UID" -p "Group=$PROBE_GID")
  else
    props=(-p DynamicUser=yes)
  fi
  local block=()
  [ -f "$UNIT_SRC/$unit" ] || { echo "$ME: $UNIT_SRC/$unit missing" >&2; return 1; }
  mapfile -t block < <(hardening_block "$UNIT_SRC/$unit")
  [ "${#block[@]}" -gt 0 ] || { echo "$ME: $unit has no '# --- hardening' block" >&2; return 1; }
  for line in "${block[@]}"; do props+=(-p "$line"); done
  sudo systemd-run --wait --pipe --quiet "${props[@]}" -- "$@" || rc=$?
  if [ "$rc" != "$want" ]; then
    echo "$ME: sandbox check FAILED for $unit${PROBE_UID:+ (uid $PROBE_UID)}: '$*' exited $rc (expected $want)" >&2
    return 1
  fi
  echo "$ME: sandbox check ok for $unit${PROBE_UID:+ (uid $PROBE_UID)}: '$*' exited $rc"
}

cmd_check() {
  local u failed=0
  for u in $UNITS; do
    probe "$u" 0 test -r /etc/os-release || failed=1 # positive control: the probe really runs
    probe "$u" 1 test -e "$HOME" || failed=1         # the home folder must be invisible
  done
  if sudo test -e "$CREDSTORE/$RELAY_KEY_NAME"; then
    probe pow-web.service 1 test -r "/etc/credstore/$RELAY_KEY_NAME" || failed=1
  fi
  if sudo test -e "$ETC/web.env"; then
    probe pow-relay.service 1 test -r /etc/pow-markets/web.env || failed=1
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
  local i v
  valid_rpc_url "${RPC_URL:-}" || die "RPC_URL in .env is not a plain https devnet URL, refusing"
  if [ -n "${WEB_RELAY_ENABLED:-}" ]; then
    [[ $WEB_RELAY_ENABLED =~ ^[01]$ ]] || die "WEB_RELAY_ENABLED in .env must be 0 or 1, refusing"
  fi
  for i in "${!RELAY_LIMIT_VARS[@]}"; do
    v="${!RELAY_LIMIT_VARS[$i]:-}"
    [ -z "$v" ] || [[ $v =~ ^[0-9]{1,12}$ ]] ||
      die "${RELAY_LIMIT_VARS[$i]} in .env must be a plain decimal integer, refusing"
  done
}

ACME_EMAIL=""
check_acme_email() {
  ACME_EMAIL="${ARG_EMAIL:-${POW_ACME_EMAIL:-}}"
  [ -n "$ACME_EMAIL" ] ||
    die "no ACME e-mail: pass --acme-email ADDRESS or set POW_ACME_EMAIL in .env, refusing"
  local re='^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$'
  [[ $ACME_EMAIL =~ $re ]] || die "the ACME e-mail is not a plain address, refusing"
}

# caddy_version: prints "<major> <minor> <patch>" of the caddy on PATH, or fails.
caddy_version() {
  local out re='^v?([0-9]+)\.([0-9]+)\.([0-9]+)'
  out="$("$CADDY" version 2>/dev/null)" || return 1
  [[ $out =~ $re ]] || return 1
  echo "${BASH_REMATCH[1]} ${BASH_REMATCH[2]} ${BASH_REMATCH[3]}"
}

# check_caddy: Caddy >= 2.8 (log_skip, handle_errors <codes>; docs/webapp.md §1.1) is installed.
check_caddy() {
  local v ma mi pa
  [ -x "$CADDY" ] || die "caddy is not installed (run: scripts/devnet-web-system.sh install-caddy), refusing"
  v="$(caddy_version)" || die "cannot read 'caddy version', refusing"
  read -r ma mi pa <<< "$v"
  if [ "$ma" -lt 2 ] || { [ "$ma" = 2 ] && [ "$mi" -lt 8 ]; }; then
    die "caddy $ma.$mi.$pa is older than 2.8, refusing"
  fi
}

# check_key_file <path>: a regular file (no symlink, no symlinked key directory), owned by the
# invoking user, mode 600 or 400.
check_key_file() {
  local f="$1"
  [ ! -L "$KEY_DIR" ] || die "the key directory $KEY_DIR is a symlink, refusing"
  [ ! -L "$f" ] || die "$f is a symlink, refusing"
  [ -f "$f" ] || die "$f missing or not a regular file (create it after approval: solana-keygen new --no-bip39-passphrase -o $f && chmod 600 $f)"
  [ "$(stat -c %u -- "$f")" = "$(id -u)" ] || die "$f is not owned by $(id -un), refusing"
  case "$(stat -c %a -- "$f")" in
    600 | 400) ;;
    *) die "$f must be mode 600 or 400, refusing" ;;
  esac
}

# Reads a Solana keypair file on stdin, checks that its public half matches its secret half and
# prints the base58 public key. The key itself never appears in argv.
PUBKEY_JS='
const c = require("node:crypto");
let s = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { s += d; });
process.stdin.on("end", () => {
  let a;
  try { a = JSON.parse(s); } catch { process.exit(3); }
  if (!Array.isArray(a) || a.length !== 64 || !a.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) process.exit(3);
  const b = Buffer.from(a);
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), b.subarray(0, 32)]);
  const pub = c.createPublicKey(c.createPrivateKey({ key: der, format: "der", type: "pkcs8" }))
    .export({ format: "der", type: "spki" }).subarray(-32);
  if (!pub.equals(b.subarray(32))) process.exit(4);
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let x = BigInt("0x" + pub.toString("hex")), o = "";
  while (x > 0n) { o = A[Number(x % 58n)] + o; x /= 58n; }
  for (const v of pub) { if (v !== 0) break; o = "1" + o; }
  process.stdout.write(o + "\n");
});'

RELAY_PUBKEY=""
# docs/relay.md §1, R6: the relay key is no other role's key, and matches config.relay if that is set.
check_relay_key() {
  local role k relay_cfg fee_payer keys=()
  check_key_file "$RELAY_KEY_SRC"
  RELAY_PUBKEY="$(node -e "$PUBKEY_JS" < "$RELAY_KEY_SRC")" ||
    die "$RELAY_KEY_SRC is not a valid Solana keypair file, refusing"
  [[ $RELAY_PUBKEY =~ ^[1-9A-HJ-NP-Za-km-z]{32,44}$ ]] || die "cannot derive the relay public key, refusing"
  for role in admin powusdMintAuthority faucetWallet keeper oracleSigners; do
    IFS=',' read -r -a keys <<< "$(cfg_get "$role")"
    for k in "${keys[@]}"; do
      k="${k// /}"
      [ "$k" != "$RELAY_PUBKEY" ] || die "$RELAY_KEY_SRC is the $role key in config/devnet.json, refusing"
    done
  done
  relay_cfg="$(cfg_get relay)"
  [ -z "$relay_cfg" ] || [ "$relay_cfg" = "$RELAY_PUBKEY" ] ||
    die "config/devnet.json relay ($relay_cfg) is not the public key of $RELAY_KEY_SRC ($RELAY_PUBKEY), refusing"
  fee_payer="$(python3 -c 'import sys,json; v=json.load(open(sys.argv[1])).get("relayFeePayer"); print(v or "")' config/web-devnet.json)" ||
    die "cannot read config/web-devnet.json, refusing"
  [ -z "$fee_payer" ] || [ "$fee_payer" = "$RELAY_PUBKEY" ] ||
    die "config/web-devnet.json relayFeePayer ($fee_payer) is not the public key of $RELAY_KEY_SRC, refusing"
}

# The secret parts of the RPC URL (never passed in argv; fed to grep via a file descriptor).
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

# Files pow-web and pow-relay need at start (missing = they refuse to start, so refuse now).
REQUIRED_FILES=(
  services/package.json services/package-lock.json
  services/common/package.json services/keeper/package.json services/faucet/package.json
  services/web/package.json services/relay/package.json
  services/web/dist/services/web/src/main.js services/relay/dist/relay/src/main.js
  services/web/data/blocked-words.txt services/web/data/hidden-markets.txt
  config/devnet.json config/web-devnet.json config/regions.yaml
  target/idl/pow_markets.json
  app/out/index.html app/out-meta/csp.caddy
  oracle/sources.yaml oracle/display.yaml
  services/caddy/Caddyfile
)

check_inputs() {
  local f missing=()
  for f in "${REQUIRED_FILES[@]}"; do [ -f "$f" ] || missing+=("$f"); done
  [ -d services/common/dist ] || missing+=(services/common/dist)
  [ "${#missing[@]}" = 0 ] || die "not installing, these are missing (run build first; oracle files come from the oracle maintainer): ${missing[*]}"
}

# ---------------------------------------------------------------- F2 scan

KEY_ARRAY_RE='\[[[:space:]]*((25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])[[:space:]]*,[[:space:]]*){63}(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])[[:space:]]*\]'

# scan_tree <dir> [sudo]: aborts (exit 1) on any key-like name, 64-number array (also spread over
# several lines; under app/out only arrays holding a non-zero number count: bundles carry all-zero
# 64-byte constants), API key value, Helius host under app/out, or symlink leaving the tree. Fails
# closed if a search fails.
scan_tree() {
  local dir="$1" run=() hit rc f m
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
  rc=0
  hit="$("${run[@]}" grep -rlzE "$KEY_ARRAY_RE" "$dir" | tr '\0' '\n')" || rc=$?
  [ "$rc" -le 1 ] || die "content scan of $dir failed, aborting"
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    case "$f" in
      "$dir"/app/out/*)
        m="$("${run[@]}" grep -zoE "$KEY_ARRAY_RE" -- "$f" | tr '\0' '\n')" ||
          die "content scan of $f failed, aborting"
        if ! grep -qE '[1-9]' <<< "$m"; then continue; fi
        ;;
    esac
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

  # docs/webapp.md §1.5: the browser bundle never names the Helius host.
  if [ -d "$dir/app/out" ] || "${run[@]}" test -d "$dir/app/out"; then
    rc=0
    hit="$("${run[@]}" grep -rliF helius-rpc "$dir/app/out")" || rc=$?
    [ "$rc" -le 1 ] || die "Helius scan of $dir/app/out failed, aborting"
    [ -z "$hit" ] || die "app/out names the Helius host (${hit%%$'\n'*}), aborting"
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

# ---------------------------------------------------------------- staging

# Import closure of the two entry points, resolved inside the staged release (dynamic imports
# included, parsed with the TypeScript scanner, never executed). Every relative import must resolve
# inside the release (pow-web's dist carries the compiled oracle modules itself; nothing is added from
# the repo), and no file of the oracle inbox may be reached. Bare imports must be installed under a
# node_modules of the release.
IMPORTS_JS='
import { builtinModules, createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
const [stage0, repo, ...entries] = process.argv.slice(1);
const stage = resolve(stage0);
const ts = createRequire(join(repo, "services/package.json"))("typescript");
const CODE = /\.(js|mjs|ts|mts)$/;
const builtins = new Set(builtinModules);
const within = (p) => p === stage || p.startsWith(stage + sep);
const seen = new Set();
const queue = [...entries];
const errors = [];
while (queue.length > 0) {
  const rel = queue.shift();
  if (seen.has(rel)) continue;
  seen.add(rel);
  const abs = join(stage, rel);
  if (!existsSync(abs)) { errors.push(`${rel}: missing from the release`); continue; }
  const info = ts.preProcessFile(readFileSync(abs, "utf8"), true, true);
  for (const { fileName: spec } of info.importedFiles) {
    if (spec.startsWith("node:") || builtins.has(spec)) continue;
    if (spec.startsWith("./") || spec.startsWith("../")) {
      const target = resolve(dirname(abs), spec);
      const trel = relative(stage, target).split(sep).join("/");
      if (!within(target)) { errors.push(`${rel}: import ${spec} leaves the release`); continue; }
      if (trel.split("/").includes("inbox")) { errors.push(`${rel}: import ${spec} reaches the oracle inbox`); continue; }
      if (!existsSync(target)) { errors.push(`${rel}: import ${spec} (${trel}) is not in the release`); continue; }
      if (CODE.test(trel)) queue.push(trel);
    } else if (spec.startsWith("/") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(spec)) {
      errors.push(`${rel}: absolute or URL import ${spec}`);
    } else {
      const parts = spec.split("/");
      const pkg = spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
      let found = false;
      for (let d = dirname(abs); within(d); d = dirname(d)) {
        if (existsSync(join(d, "node_modules", pkg, "package.json"))) { found = true; break; }
        if (d === stage) break;
      }
      if (!found) errors.push(`${rel}: package ${pkg} is not installed in the release`);
    }
  }
}
for (const e of errors) console.error(`import check: ${e}`);
process.exit(errors.length === 0 ? 0 : 1);'

STAGE=""

stage_release() {
  STAGE="$(mktemp -d)"
  chmod 700 "$STAGE"
  mkdir -p "$STAGE/services/caddy" "$STAGE/services/web/data" "$STAGE/config" "$STAGE/target/idl" \
    "$STAGE/node/bin" "$STAGE/app/out-meta" "$STAGE/oracle"
  cp services/package.json services/package-lock.json "$STAGE/services/"
  local p
  # Every workspace's package.json, so `npm ci` matches the lockfile; dist only for the three we run.
  for p in common keeper faucet web relay; do
    mkdir -p "$STAGE/services/$p"
    cp "services/$p/package.json" "$STAGE/services/$p/package.json"
  done
  for p in common web relay; do
    [ -d "services/$p/dist" ] || die "services/$p/dist missing (run build first)"
    cp -R "services/$p/dist" "$STAGE/services/$p/dist"
  done
  cp services/web/data/blocked-words.txt "$STAGE/services/web/data/blocked-words.txt"
  cp services/web/data/hidden-markets.txt "$STAGE/services/web/data/hidden-markets.txt"
  cp config/devnet.json config/web-devnet.json config/regions.yaml "$STAGE/config/"
  cp target/idl/pow_markets.json "$STAGE/target/idl/pow_markets.json"
  cp -R app/out "$STAGE/app/out"
  cp app/out-meta/csp.caddy "$STAGE/app/out-meta/csp.caddy"
  cp oracle/sources.yaml oracle/display.yaml "$STAGE/oracle/"
  if [ -f oracle/sources.lock.json ]; then cp oracle/sources.lock.json "$STAGE/oracle/"; fi
  # The site is served from this release (/opt/pow-web), not from /opt/pow-markets.
  sed 's#/opt/pow-markets/app/#/opt/pow-web/app/#g' services/caddy/Caddyfile > "$STAGE/services/caddy/Caddyfile"
  ! grep -q '/opt/pow-markets' "$STAGE/services/caddy/Caddyfile" ||
    die "services/caddy/Caddyfile names /opt/pow-markets outside app/, refusing"
  grep -qF "root * $OPT_REAL/app/out" "$STAGE/services/caddy/Caddyfile" ||
    die "services/caddy/Caddyfile does not serve $OPT_REAL/app/out, refusing"
  cp "$NODE_DIR/bin/node" "$STAGE/node/bin/node"
  chmod 755 "$STAGE/node/bin/node"
  (cd "$STAGE/services" && npm ci --omit=dev --ignore-scripts) || die "npm ci in the staging dir failed"
  # Only compiled code ships: no TypeScript source (the oracle's .ts included) outside node_modules.
  local ts
  ts="$(find "$STAGE" -path "$STAGE/services/node_modules" -prune -o \( -name '*.ts' -o -name '*.mts' -o -name '*.cts' \) -print -quit)" ||
    die "listing the staging dir failed"
  [ -z "$ts" ] || die "TypeScript source in the release (${ts#"$STAGE"/}), refusing"
  node --input-type=module -e "$IMPORTS_JS" "$STAGE" "$REPO" \
    services/web/dist/services/web/src/main.js services/relay/dist/relay/src/main.js ||
    die "not installing: pow-web or pow-relay would not load from the release (import check above)"
}

# ---------------------------------------------------------------- /etc helpers

web_env() {
  printf 'RPC_URL=%s\n' "$RPC_URL"
  printf 'WEB_ORIGIN=%s\n' "$WEB_ORIGIN"
  printf 'WEB_TRUST_PROXY=1\n'
  # pow-web enables the relay in /api/config only when config.relay matches the relay's /info.
  printf 'WEB_RELAY_ENABLED=%s\n' "${WEB_RELAY_ENABLED:-1}"
  printf 'LOG_LEVEL=info\n'
}

relay_env() {
  local i v
  printf 'RELAY_RPC_URL=%s\n' "$RELAY_RPC_URL"
  printf 'RELAY_TRUST_PROXY=1\n'
  printf 'LOG_LEVEL=info\n'
  for i in "${!RELAY_LIMIT_VARS[@]}"; do
    v="${!RELAY_LIMIT_VARS[$i]:-${RELAY_LIMIT_DEFAULTS[$i]}}"
    printf '%s=%s\n' "${RELAY_LIMIT_VARS[$i]}" "$v"
  done
}

caddy_env() { printf 'POW_ACME_EMAIL=%s\n' "$ACME_EMAIL"; }

# The ACME e-mail for {$POW_ACME_EMAIL}, and /run/caddy (caddy-owned 0750) for the admin socket
# (`admin unix//run/caddy/admin.sock`: no unauthenticated admin API on loopback TCP).
CADDY_DROPIN='# Installed by scripts/devnet-web-system.sh: the ACME e-mail and the admin socket directory.
[Service]
EnvironmentFile=/etc/pow-markets/caddy.env
RuntimeDirectory=caddy
RuntimeDirectoryMode=0750
'
CADDY_SOCK="/run/caddy/admin.sock"

# admin_line <Caddyfile>: its global `admin` line (trimmed), empty when there is none.
admin_line() {
  sudo awk '/^[[:space:]]*admin[[:space:]]/ { sub(/^[[:space:]]+/, ""); sub(/[[:space:]]+$/, ""); print; exit }' "$1"
}

# sudo_write <path> <mode> <content>: never wider than <mode>, not even briefly; atomic replace (F9).
# The temp name is always fresh: uutils install fails when a /dev/stdin target already exists.
sudo_write() {
  local dst="$1" tmp
  tmp="$(dirname "$1")/.$(basename "$1").new"
  sudo rm -f "$tmp"
  printf '%s' "$3" | sudo install -m "$2" -o root -g root /dev/stdin "$tmp"
  sudo mv -f "$tmp" "$dst"
}

write_env() { sudo_write "$ETC/$1" 600 "$2"; }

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

# The files backed up to prev-web/ (F6) and restored on rollback. Keys are never backed up.
etc_files() {
  echo "$UNIT_DIR/pow-web.service"
  echo "$UNIT_DIR/pow-relay.service"
  echo "$ETC/web.env"
  echo "$ETC/relay.env"
  echo "$ETC/caddy.env"
  echo "$CADDY_DIR/Caddyfile"
  echo "$DROPIN_DIR/pow-markets.conf"
}

backup_etc() {
  local f
  sudo rm -rf "$PREV"
  sudo install -d -m 0700 -o root -g root "$PREV"
  while IFS= read -r f; do
    if sudo test -f "$f"; then sudo cp -p "$f" "$PREV/$(basename "$f")"; fi
  done < <(etc_files)
}

# Puts back exactly what prev-web/ holds (a file absent from it did not exist before: removed).
# Returns non-zero if any step failed (never exits).
restore_etc() {
  local f b ok=0
  sudo rm -f "$CREDSTORE/.$RELAY_KEY_NAME.new" || ok=1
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

# http_get <url>: prints the body, then a last line with the HTTP status code.
http_get() { curl -s --max-time 5 -w '\n%{http_code}' "$1"; }

# One poll; on success SNAP holds each unit's MainPID and NRestarts. RELAY_FUNDED: 1 when the relay's
# /health is ok, 0 when it answers only "fee payer below RELAY_MIN_LAMPORTS" (not funded yet).
SNAP=""
RELAY_FUNDED=""
poll_health() {
  local u out code body pid nr snap=""
  for u in $UNITS; do
    systemctl is-active --quiet "$u" || unhealthy "$u is not active" || return 1
  done
  out="$(http_get "$WEB_HEALTH_URL")" || unhealthy "pow-web /api/health not answering" || return 1
  code="${out##*$'\n'}"
  body="${out%$'\n'*}"
  [ "$code" = 200 ] && [[ $body =~ \"ok\"[[:space:]]*:[[:space:]]*true ]] ||
    unhealthy "pow-web /api/health is not ok (HTTP $code)" || return 1
  out="$(http_get "$RELAY_HEALTH_URL")" || unhealthy "pow-relay /health not answering" || return 1
  code="${out##*$'\n'}"
  body="${out%$'\n'*}"
  if [ "$code" = 200 ] && [[ $body =~ \"ok\"[[:space:]]*:[[:space:]]*true ]]; then
    RELAY_FUNDED=1
  elif [ "$code" = 503 ] && [[ $body == *"below RELAY_MIN_LAMPORTS"* ]]; then
    RELAY_FUNDED=0
  else
    unhealthy "pow-relay /health is not ok (HTTP $code)" || return 1
  fi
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

# Caddy runs the new site config: port 80 redirects pow.markets to https (the apt default config
# answers 200 there instead), and the two services still answer with unchanged PIDs.
caddy_health() {
  local i out before="$SNAP"
  WHY="Caddy is not serving the new config"
  for i in 1 2 3 4 5; do
    sleep 2
    systemctl is-active --quiet caddy.service || { unhealthy "caddy is not active"; continue; }
    out="$(curl -s -o /dev/null --max-time 5 -w '%{http_code} %{redirect_url}' -H "Host: $SITE_HOST" http://127.0.0.1/)" ||
      { unhealthy "Caddy is not answering on port 80"; continue; }
    case "$out" in
      "308 https://$SITE_HOST/" | "301 https://$SITE_HOST/") ;;
      *)
        unhealthy "Caddy does not serve the $SITE_HOST config (port 80 answered: $out)"
        continue
        ;;
    esac
    poll_health || return 1
    [ "$SNAP" = "$before" ] || unhealthy "a unit restarted during the Caddy reload ($before -> $SNAP)" || return 1
    return 0
  done
  return 1
}

unit_states() {
  local u
  for u in $UNITS caddy.service; do
    if systemctl is-active --quiet "$u"; then echo "  $u: active"; else echo "  $u: NOT active"; fi
  done
}

# ---------------------------------------------------------------- rollback (F6, G5, G6)

# Phases (G5): pre = only staging and $OPT.new exist; etc = /etc is being written; swapped = the
# release swap has begun; caddy = /etc/caddy is being changed; done = nothing to undo.
PHASE=pre
HAD_OLD=0
OPT_NEW_PENDING=0
CADDY_TOUCHED=0
CADDY_RESTART=0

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
  echo "$ME: release dirs: $OPT, $OPT.old, $OPT.failed; previous units/env/Caddyfile in $PREV" >&2
  mark_broken "rollback failed at: $1"
  return 3
}

# Caddy back on the restored Caddyfile (only when this run changed /etc/caddy). A restart when the
# forward step needed one: the admin endpoint or the drop-in differ in this direction too.
caddy_back() {
  [ "$CADDY_TOUCHED" = 1 ] || return 0
  if [ "$CADDY_RESTART" = 1 ]; then
    sudo systemctl restart caddy.service
  else
    sudo systemctl reload-or-restart caddy.service
  fi
}

# Returns 1 when rolled back (and healthy), 3 when anything failed. Never exits.
rollback() {
  set +e
  # shellcheck disable=SC2086
  sudo systemctl stop $UNITS || echo "$ME: warning: stopping the units failed" >&2
  if [ "$HAD_OLD" != 1 ]; then
    # First install: nothing to go back to. /etc goes back to what it was (Caddy included).
    # shellcheck disable=SC2086
    sudo systemctl disable $UNITS || echo "$ME: warning: disabling the units failed" >&2
    restore_etc || {
      rollback_failed "restoring the previous units, env files and Caddyfile from $PREV"
      return 3
    }
    sudo systemctl daemon-reload || {
      rollback_failed "systemctl daemon-reload"
      return 3
    }
    caddy_back || {
      rollback_failed "reloading Caddy with the previous Caddyfile"
      return 3
    }
    echo "$ME: first install not healthy (${WHY:-interrupted}): both services stopped and disabled, /etc restored" >&2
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
    rollback_failed "restoring the previous units, env files and Caddyfile from $PREV"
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
  caddy_back || {
    rollback_failed "reloading Caddy with the previous Caddyfile"
    return 3
  }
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
    swapped | caddy)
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

# H1: no signal between the decision and the rollback.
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
  # H2: a previous rollback failed. Plain [ -e ] on world-readable /opt, no sudo.
  if [ -e "$BROKEN" ]; then
    die "a previous rollback failed (marker $BROKEN). Check $OPT, $OPT.old, $OPT.failed and $PREV by hand,
  fix the services, then remove the marker: sudo rm $BROKEN"
  fi
  # G5: an interrupted earlier install left the old release in $OPT.old only. Read-only, no sudo.
  if [ ! -e "$OPT" ] && [ -d "$OPT.old" ]; then
    die "previous install was interrupted: $OPT is missing and the old release is in $OPT.old.
  Put it back first: sudo mv -T $OPT.old $OPT"
  fi

  # Preflight: nothing is copied and sudo is not used before all of this passes.
  check_node
  check_env_values
  check_acme_email
  check_caddy
  check_inputs
  check_relay_key
  local wenv renv cenv s
  wenv="$(web_env)"$'\n'
  renv="$(relay_env)"$'\n'
  cenv="$(caddy_env)"$'\n'
  collect_secrets
  case "$renv" in *helius*) die "relay.env would name the Helius host, refusing" ;; esac
  for s in "${SECRETS[@]}" "${RPC_URL:-}"; do
    [ -n "$s" ] && [ "$s" != "$RELAY_RPC_URL" ] || continue
    case "$renv$cenv" in *"$s"*) die "relay.env or caddy.env would hold a value of RPC_URL, refusing" ;; esac
  done

  PHASE=pre
  trap on_exit EXIT
  trap 'on_signal INT 130' INT
  trap 'on_signal TERM 143' TERM
  trap 'on_signal HUP 129' HUP

  # F2: user-owned staging, allowlist only, scanned before any sudo.
  stage_release
  scan_tree "$STAGE"
  echo "$ME: staged release scanned: no key material"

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
  if ! sudo test -d "$UNIT_DIR"; then sudo install -d -m 0755 -o root -g root "$UNIT_DIR"; fi
  backup_etc
  PHASE=etc
  sudo install -d -m 0700 -o root -g root "$CREDSTORE"
  copy_key "$RELAY_KEY_SRC" "$RELAY_KEY_NAME"
  write_env web.env "$wenv"
  write_env relay.env "$renv"
  write_env caddy.env "$cenv"
  local u
  for u in $UNITS; do sudo install -m 644 -o root -g root "$UNIT_SRC/$u" "$UNIT_DIR/$u"; done
  # pow-web's ReadOnlyPaths= must exist (the oracle's feed writers fill them later; empty is fine).
  # An existing directory is never touched (the display recorder's installer owns its own).
  if ! sudo test -d "$FEED_DIR"; then sudo install -d -m 0755 -o root -g root "$FEED_DIR"; fi
  if ! sudo test -d "$FEED_DISPLAY_DIR"; then sudo install -d -m 0755 -o root -g root "$FEED_DISPLAY_DIR"; fi
  sudo systemctl daemon-reload

  # Swap. The phase is set before each move, so a signal right after it is rolled back (G5).
  sudo rm -rf "$OPT.old"
  if sudo test -d "$OPT"; then HAD_OLD=1; fi
  PHASE=swapped
  if [ "$HAD_OLD" = 1 ]; then sudo mv -T "$OPT" "$OPT.old"; fi
  sudo mv -T "$OPT.new" "$OPT"
  OPT_NEW_PENDING=0

  # F7: enable, then restart. F6/G2–G4: health or rollback. Both listen before Caddy reloads.
  # shellcheck disable=SC2086
  sudo systemctl reset-failed $UNITS || true
  # shellcheck disable=SC2086
  sudo systemctl enable $UNITS || true
  # shellcheck disable=SC2086
  sudo systemctl restart $UNITS || true
  check_health || fail_install "services not healthy: $WHY"

  # Caddy: validate the release's (root-owned) Caddyfile first, then install it and reload.
  if ! POW_ACME_EMAIL="$ACME_EMAIL" "$CADDY" validate --adapter caddyfile --config "$OPT/services/caddy/Caddyfile"; then
    WHY="caddy validate refused $OPT/services/caddy/Caddyfile"
    fail_install "$WHY"
  fi
  # `caddy reload` posts to the admin address of the NEW config: when that address changes (or there
  # was no Caddyfile, or the drop-in that creates /run/caddy changes), only a restart works.
  if ! sudo test -f "$CADDY_DIR/Caddyfile" || ! sudo test -f "$DROPIN_DIR/pow-markets.conf"; then
    CADDY_RESTART=1
  elif [ "$(admin_line "$CADDY_DIR/Caddyfile")" != "$(admin_line "$OPT/services/caddy/Caddyfile")" ]; then
    CADDY_RESTART=1
  elif ! printf '%s' "$CADDY_DROPIN" | sudo cmp -s - "$DROPIN_DIR/pow-markets.conf"; then
    CADDY_RESTART=1
  fi
  PHASE=caddy
  CADDY_TOUCHED=1
  if ! sudo test -d "$CADDY_DIR"; then sudo install -d -m 0755 -o root -g root "$CADDY_DIR"; fi
  if ! sudo test -d "$DROPIN_DIR"; then sudo install -d -m 0755 -o root -g root "$DROPIN_DIR"; fi
  sudo rm -f "$CADDY_DIR/.Caddyfile.new"
  sudo install -m 644 -o root -g root "$OPT/services/caddy/Caddyfile" "$CADDY_DIR/.Caddyfile.new"
  sudo mv -f "$CADDY_DIR/.Caddyfile.new" "$CADDY_DIR/Caddyfile"
  sudo_write "$DROPIN_DIR/pow-markets.conf" 644 "$CADDY_DROPIN"
  sudo systemctl daemon-reload
  sudo systemctl enable caddy.service || true
  if [ "$CADDY_RESTART" = 1 ]; then
    sudo systemctl restart caddy.service || fail_install "restarting Caddy failed"
  else
    sudo systemctl reload-or-restart caddy.service || fail_install "reloading Caddy failed"
  fi
  caddy_health || fail_install "Caddy not healthy: $WHY"

  PHASE=done
  echo "$ME: install done: pow-web, pow-relay and Caddy healthy"
  if [ "$RELAY_FUNDED" = 0 ]; then
    echo "$ME: NOTE: the relay ($RELAY_PUBKEY) is below RELAY_MIN_LAMPORTS: fund it with devnet SOL (with approval)"
  fi
  echo "$ME: next: scripts/devnet-web-system.sh verify (needs DNS for $SITE_HOST pointing here)"
  return 0
}

# ---------------------------------------------------------------- install-caddy

cmd_install_caddy() {
  local v ma mi pa tmp fpr
  if [ -x "$CADDY" ]; then
    v="$(caddy_version)" || die "caddy is installed but 'caddy version' is unreadable, refusing"
    read -r ma mi pa <<< "$v"
    [ "$ma.$mi" = "$CADDY_SERIES" ] ||
      die "caddy $ma.$mi.$pa is already installed, not the $CADDY_SERIES series; not changing it"
    echo "$ME: caddy $ma.$mi.$pa (the $CADDY_SERIES series) is already installed"
    return 0
  fi
  tmp="$(mktemp -d)"
  # shellcheck disable=SC2064
  trap "rm -rf '$tmp'" EXIT
  curl -fsSL --proto '=https' --tlsv1.2 --max-time 60 -o "$tmp/caddy.asc" "$CADDY_KEY_URL" ||
    die "downloading Caddy's signing key failed"
  fpr="$(gpg --show-keys --with-colons "$tmp/caddy.asc" | awk -F: '$1 == "fpr" { print $10; exit }')" ||
    die "reading Caddy's signing key failed"
  [ "$fpr" = "$CADDY_KEY_FPR" ] || die "Caddy's signing key has fingerprint '$fpr', expected $CADDY_KEY_FPR; refusing"
  gpg --dearmor < "$tmp/caddy.asc" > "$tmp/caddy.gpg" || die "gpg --dearmor failed"
  local d
  for d in "$SYS/usr/share/keyrings" "$SYS/etc/apt/sources.list.d" "$SYS/etc/apt/preferences.d"; do
    if ! sudo test -d "$d"; then sudo install -d -m 0755 -o root -g root "$d"; fi
  done
  sudo rm -f "$SYS$CADDY_KEYRING.new"
  sudo install -m 644 -o root -g root "$tmp/caddy.gpg" "$SYS$CADDY_KEYRING.new"
  sudo mv -f "$SYS$CADDY_KEYRING.new" "$SYS$CADDY_KEYRING"
  sudo_write "$SYS/etc/apt/sources.list.d/caddy-stable.list" 644 "$CADDY_APT_LINE"$'\n'
  sudo_write "$SYS/etc/apt/preferences.d/caddy-pow-markets" 644 \
    "Package: caddy"$'\n'"Pin: version $CADDY_SERIES.*"$'\n'"Pin-Priority: 1001"$'\n'
  sudo apt-get update || die "apt-get update failed"
  sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y caddy || die "apt-get install caddy failed"
  [ -x "$CADDY" ] || die "$CADDY is missing after the install"
  v="$(caddy_version)" || die "cannot read 'caddy version' after the install"
  read -r ma mi pa <<< "$v"
  [ "$ma.$mi" = "$CADDY_SERIES" ] || die "apt installed caddy $ma.$mi.$pa, not the $CADDY_SERIES series"
  check_caddy
  echo "$ME: caddy $ma.$mi.$pa installed (pinned to $CADDY_SERIES.*); it serves its default page until install"
}

# ---------------------------------------------------------------- build (as the user)

cmd_build() {
  local id p
  if [ "$REQUIRE_PRIVY" = 1 ]; then
    id="$(python3 -c 'import sys,json; print(json.load(open(sys.argv[1])).get("privyAppId") or "")' config/web-devnet.json)" ||
      die "cannot read config/web-devnet.json"
    [ -n "$id" ] && [ "$id" != PRIVY_APP_ID_PLACEHOLDER ] ||
      die "config/web-devnet.json still has the Privy placeholder (--require-privy), refusing"
  fi
  check_node
  echo "$ME: building app/ (static export)"
  (cd app && npm ci --ignore-scripts && NEXT_TELEMETRY_DISABLED=1 npm run build) || die "app build failed"
  [ -f app/out/index.html ] && [ -f app/out-meta/csp.caddy ] ||
    die "app build did not produce app/out/index.html and app/out-meta/csp.caddy"
  echo "$ME: building services/ (common, web, relay)"
  for p in common web relay; do rm -rf "services/$p/dist"; done
  (
    cd services
    npm ci
    for p in common web relay; do ./node_modules/.bin/tsc -p "$p/tsconfig.build.json"; done
  ) || die "services build failed"
  echo "$ME: build done"
}

# ---------------------------------------------------------------- verify

V_FAILED=0
V_WARNED=0
vok() { echo "$ME: verify ok: $*"; }
vfail() {
  echo "$ME: verify FAILED: $*" >&2
  V_FAILED=1
}
vwarn() {
  echo "$ME: verify WARNING: $*" >&2
  V_WARNED=1
}

VTMP=""
INBOX_WAS_ACTIVE=0
INBOX_STOPPED=0
verify_cleanup() {
  local rc=$?
  trap - EXIT
  trap '' INT TERM HUP
  if [ "$INBOX_STOPPED" = 1 ]; then
    if sudo systemctl start pow-inbox.service; then
      echo "$ME: pow-inbox started again"
    else
      echo "$ME: WARNING: could not start pow-inbox again: sudo systemctl start pow-inbox" >&2
      rc=1
    fi
  fi
  [ -z "$VTMP" ] || rm -rf "$VTMP"
  exit "$rc"
}

# fetch <name> <curl args...>: body to $VTMP/<name>.body, headers to .hdr, prints the status code.
fetch() {
  local n="$1" c=""
  shift
  : > "$VTMP/$n.body"
  : > "$VTMP/$n.hdr"
  c="$(curl -s --max-time 15 -o "$VTMP/$n.body" -D "$VTMP/$n.hdr" -w '%{http_code}' "$@")" || true
  [[ $c =~ ^[0-9]{3}$ ]] || c=000
  echo "$c"
}

# Local requests to this server's Caddy (its logs are the ones checked), raw path (no normalising).
LOCAL=(--resolve "$SITE_HOST:443:127.0.0.1" --path-as-is)

# shape <name>: status, sorted header names and body length of a fetched response.
shape() {
  local n="$1" code="$2" names len
  names="$(sed -n 's/^\([A-Za-z0-9-]*\):.*/\1/p' "$VTMP/$n.hdr" | tr 'A-Z' 'a-z' | sort -u | tr '\n' ' ')"
  len="$(wc -c < "$VTMP/$n.body")"
  printf 'status %s | headers %s| body %s bytes' "$code" "$names" "$len"
}

rand_hex() { od -An -N16 -tx1 /dev/urandom | tr -d ' \n'; }

cmd_verify() {
  local code body csp
  VTMP="$(mktemp -d)"
  trap verify_cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP

  # (a) the site, with its CSP, and the API.
  code="$(fetch site "https://$SITE_HOST/")"
  csp="$(grep -i '^content-security-policy:' "$VTMP/site.hdr" | head -n 1 || true)"
  if [ "$code" = 200 ] && grep -qi '<html' "$VTMP/site.body" &&
    [[ $csp == *"default-src 'self'"* ]] && [[ $csp == *"frame-ancestors 'none'"* ]]; then
    vok "(a) https://$SITE_HOST/ serves the app with its Content-Security-Policy"
  else
    vfail "(a) https://$SITE_HOST/: HTTP $code, CSP header: ${csp:-none}"
  fi
  if grep -qi '^cache-control:.*no-cache' "$VTMP/site.hdr"; then
    vok "(a) pages are served with Cache-Control: no-cache (a deploy is seen at once)"
  else
    vfail "(a) https://$SITE_HOST/ has no Cache-Control: no-cache (browsers may keep a stale page)"
  fi
  code="$(fetch apihealth "https://$SITE_HOST/api/health")"
  body="$(cat "$VTMP/apihealth.body")"
  if [ "$code" = 200 ] && [[ $body =~ \"ok\"[[:space:]]*:[[:space:]]*true ]]; then
    vok "(a) /api/health answers ok"
  else
    vfail "(a) /api/health: HTTP $code"
  fi

  # (a2) map.pow.markets: the map's page, GET /api/markets only, the forecast lock file hidden.
  local MAP="map.$SITE_HOST"
  code="$(fetch mapsite "https://$MAP/")"
  if [ "$code" = 200 ] && grep -qi '<html' "$VTMP/mapsite.body" &&
    grep -qi '^cache-control:.*no-cache' "$VTMP/mapsite.hdr"; then
    vok "(a2) https://$MAP/ serves the map's index.html (no-cache)"
  else
    vfail "(a2) https://$MAP/: HTTP $code (expected 200 html with Cache-Control no-cache)"
  fi
  code="$(fetch mapmissing "https://$MAP/assets/missing-$(rand_hex).js")"
  if [ "$code" = 404 ]; then
    vok "(a2) a missing map asset is a plain 404"
  else
    vfail "(a2) a missing map asset: HTTP $code (expected 404, never the page)"
  fi
  local asset
  asset="$(grep -o '/assets/[A-Za-z0-9._-]*\.js' "$VTMP/mapsite.body" | head -n 1 || true)"
  if [ -n "$asset" ]; then
    code="$(fetch mapasset "https://$MAP$asset")"
    if [ "$code" = 200 ] && grep -qi '^cache-control:.*immutable' "$VTMP/mapasset.hdr"; then
      vok "(a2) map build files are cached as immutable"
    else
      vfail "(a2) https://$MAP$asset: HTTP $code (expected 200, immutable)"
    fi
  else
    vwarn "(a2) no /assets/*.js named in the map's page: immutable caching not checked"
  fi
  code="$(fetch mapapi "https://$MAP/api/markets")"
  if [ "$code" = 200 ] && grep -q '"markets"' "$VTMP/mapapi.body"; then
    vok "(a2) GET https://$MAP/api/markets answers"
  else
    vfail "(a2) GET https://$MAP/api/markets: HTTP $code"
  fi
  code="$(fetch mappost -X POST -H 'Content-Type: application/json' --data '{}' "https://$MAP/api/markets")"
  if [ "$code" = 404 ]; then
    vok "(a2) POST https://$MAP/api/markets is not proxied (404)"
  else
    vfail "(a2) POST https://$MAP/api/markets: HTTP $code (expected 404: GET only)"
  fi
  code="$(fetch mapother "https://$MAP/api/health")"
  if [ "$code" = 404 ]; then
    vok "(a2) other /api/* paths on $MAP are 404"
  else
    vfail "(a2) https://$MAP/api/health: HTTP $code (expected 404)"
  fi
  code="$(fetch maplock "https://$MAP/data/forecast/.job.lock")"
  if [ "$code" = 404 ]; then
    vok "(a2) the map's forecast lock file is hidden (404)"
  else
    vfail "(a2) https://$MAP/data/forecast/.job.lock: HTTP $code (expected 404)"
  fi

  # (b) relay routes: /info public, /health never public (pow-web's 404), /health on loopback.
  code="$(fetch relayinfo "https://$SITE_HOST/api/relay/info")"
  if [ "$code" = 200 ] && grep -q '"fee_payer"' "$VTMP/relayinfo.body"; then
    vok "(b) /api/relay/info answers"
  else
    vfail "(b) /api/relay/info: HTTP $code"
  fi
  code="$(fetch relayhealth "https://$SITE_HOST/api/relay/health")"
  if [ "$code" = 404 ] && grep -q '"not_found"' "$VTMP/relayhealth.body"; then
    vok "(b) /api/relay/health is not public (404 from pow-web)"
  else
    vfail "(b) /api/relay/health answered HTTP $code (expected pow-web's 404)"
  fi
  code="$(fetch localrelay "$RELAY_HEALTH_URL")"
  body="$(cat "$VTMP/localrelay.body")"
  if [ "$code" = 200 ] && [[ $body =~ \"ok\"[[:space:]]*:[[:space:]]*true ]]; then
    vok "(b) 127.0.0.1:8790/health answers ok"
  elif [ "$code" = 503 ] && [[ $body == *"below RELAY_MIN_LAMPORTS"* ]]; then
    vok "(b) 127.0.0.1:8790/health answers"
    vwarn "(b) the relay is not funded yet (below RELAY_MIN_LAMPORTS)"
  else
    vfail "(b) 127.0.0.1:8790/health: HTTP $code"
  fi

  # (c) + (d) inbox: responses with the inbox up and down, then the log scrub (oracle §14.5).
  local start tok nope look p up_in up_nope
  start="$(date -d '-2 seconds' '+%Y-%m-%d %H:%M:%S')"
  tok="$(rand_hex)"
  nope="nope-$(rand_hex)"
  look="$(rand_hex)"
  if systemctl is-active --quiet pow-inbox.service; then INBOX_WAS_ACTIVE=1; fi
  if [ "$INBOX_WAS_ACTIVE" = 1 ]; then
    up_in="$(shape inup "$(fetch inup "${LOCAL[@]}" "https://$SITE_HOST/in/x")")"
    up_nope="$(shape nopeup "$(fetch nopeup "${LOCAL[@]}" "https://$SITE_HOST/nope")")"
    INBOX_STOPPED=1
    sudo systemctl stop pow-inbox.service || vfail "(c) could not stop pow-inbox"
  else
    vwarn "(d) pow-inbox is not running: the inbox-up responses cannot be compared"
  fi
  local down_in down_nope
  down_in="$(shape indown "$(fetch indown "${LOCAL[@]}" "https://$SITE_HOST/in/x")")"
  down_nope="$(shape nopedown "$(fetch nopedown "${LOCAL[@]}" "https://$SITE_HOST/nope")")"
  if [ "$INBOX_WAS_ACTIVE" = 1 ]; then
    [ "$up_in" = "$down_in" ] || vwarn "(d) /in/x differs with the inbox up ($up_in) and down ($down_in)"
    [ "$up_nope" = "$down_nope" ] || vwarn "(d) /nope differs with the inbox up ($up_nope) and down ($down_nope)"
    [ "$up_in" != "$down_in" ] || [ "$up_nope" != "$down_nope" ] || vok "(d) /in/x and /nope look the same with the inbox up and down"
  fi
  case "$down_in" in "status 404 "*) ;; *) vfail "(d) /in/x with the inbox down: $down_in (expected 404)" ;; esac

  local paths=("/in/$tok/report" "//in/$tok" "/In/$tok" "/%69%6E/$tok" "/%49n/$tok" "/i%4E/$tok" "/I%6e/$tok" "/./in/$tok" "/x/../in/$tok")
  local i=0
  for p in "${paths[@]}"; do
    i=$((i + 1))
    code="$(fetch "post$i" "${LOCAL[@]}" -X POST -H 'Content-Type: application/json' --data '{}' "https://$SITE_HOST$p")"
    [ "$code" != 000 ] || vfail "(c) POST $p got no answer"
  done
  # Positive control: an ordinary 404 that must show up in the access log.
  code="$(fetch control "${LOCAL[@]}" "https://$SITE_HOST/$nope")"
  # Negative control: a lookalike that is NOT an inbox path (/iNn/...) must be logged normally,
  # so the scrub is shown not to hide ordinary paths.
  code="$(fetch lookalike "${LOCAL[@]}" "https://$SITE_HOST/iNn/$look")"
  if [ "$INBOX_STOPPED" = 1 ]; then
    if sudo systemctl start pow-inbox.service; then INBOX_STOPPED=0; else vfail "(c) could not start pow-inbox again"; fi
  fi
  sleep 2
  sudo journalctl -u caddy.service --since "$start" --no-pager -o cat > "$VTMP/journal" ||
    vfail "(c) journalctl -u caddy failed"
  if sudo test -d "$SYS/var/log/caddy"; then
    sudo find "$SYS/var/log/caddy" -type f -newermt "$start" -exec cat {} + >> "$VTMP/journal" ||
      vfail "(c) reading /var/log/caddy failed"
  fi
  # No pipe into grep -q here: under pipefail an early grep exit can turn a hit into a pass.
  sed 's#/in/\[redacted\]##g' "$VTMP/journal" > "$VTMP/journal.rest"
  if ! grep -qF "/$nope" "$VTMP/journal"; then
    vfail "(c) the control request /$nope is not in Caddy's log: the scrub cannot be proven"
  elif ! grep -qF "/iNn/$look" "$VTMP/journal"; then
    vfail "(c) the lookalike control /iNn/<random> is not in Caddy's log: a non-inbox path was hidden"
  elif grep -qiF "$tok" "$VTMP/journal"; then
    vfail "(c) the random inbox token appears in Caddy's log"
  elif grep -qiE '(/|%2f)(i|%69|%49)(n|%6e|%4e)(/|%2f|\?|"|$)' "$VTMP/journal.rest"; then
    vfail "(c) Caddy's log holds an unredacted inbox path"
  else
    vok "(c) Caddy's log holds no inbox path other than /in/[redacted] and no token"
  fi

  # (e) cross-service isolation, probed as each running service's own uid.
  local web_uid relay_uid web_gid relay_gid
  web_uid="$(show pow-web.service UID)"
  relay_uid="$(show pow-relay.service UID)"
  web_gid="$(show pow-web.service GID)"
  relay_gid="$(show pow-relay.service GID)"
  if ! [[ "$web_uid:$web_gid:$relay_uid:$relay_gid" =~ ^[0-9]+:[0-9]+:[0-9]+:[0-9]+$ ]]; then
    vfail "(e) pow-web / pow-relay are not running (UID '$web_uid' / '$relay_uid')"
  elif ! sudo test -e "$CREDSTORE/$RELAY_KEY_NAME" || ! sudo test -d "$SYS/var/lib/pow-relay" ||
    ! sudo test -d "$SYS/var/lib/pow-web" || ! sudo test -f "$ETC/web.env"; then
    vfail "(e) the relay key, a state dir or web.env is missing: isolation cannot be proven"
  else
    local ok=1
    PROBE_UID="$web_uid"
    PROBE_GID="$web_gid"
    probe pow-web.service 0 test -r /etc/os-release || ok=0
    probe pow-web.service 1 test -r "/etc/credstore/$RELAY_KEY_NAME" || ok=0
    probe pow-web.service 1 test -r /var/lib/pow-relay || ok=0
    PROBE_UID="$relay_uid"
    PROBE_GID="$relay_gid"
    probe pow-relay.service 0 test -r /etc/os-release || ok=0
    probe pow-relay.service 1 test -r /var/lib/pow-web || ok=0
    probe pow-relay.service 1 test -r /etc/pow-markets/web.env || ok=0
    PROBE_UID=""
    PROBE_GID=""
    if [ "$ok" = 1 ]; then
      vok "(e) pow-web cannot read the relay key or its state; pow-relay cannot read pow-web's state or web.env"
    else
      vfail "(e) a cross-service probe failed (see above)"
    fi
  fi

  # (g) Caddy's admin API only on its unix socket: nothing on loopback TCP 2019, and the socket is
  # owned by caddy inside a directory others cannot enter.
  local a rc sk dir
  for a in "http://127.0.0.1:2019/config/" "http://[::1]:2019/config/"; do
    rc=0
    curl -s -o /dev/null --max-time 3 "$a" || rc=$?
    if [ "$rc" = 7 ]; then
      vok "(g) $a refuses connections"
    else
      vfail "(g) $a: curl exit $rc (expected 7, connection refused)"
    fi
  done
  sk="$(sudo stat -c '%U|%a|%F' -- "$SYS$CADDY_SOCK" 2>/dev/null || true)"
  dir="$(sudo stat -c '%U|%a|%F' -- "$SYS${CADDY_SOCK%/*}" 2>/dev/null || true)"
  if [[ $sk =~ ^caddy\|[0-7]+\|socket$ ]] && [[ $dir =~ ^caddy\|[0-7]*0\|directory$ ]]; then
    vok "(g) $CADDY_SOCK is caddy's socket ($sk) in a directory others cannot enter ($dir)"
  else
    vfail "(g) $CADDY_SOCK: '${sk:-missing}', ${CADDY_SOCK%/*}: '${dir:-missing}' (expected a socket owned by caddy in a caddy-owned directory with no access for others)"
  fi

  # (f) no secret in the installed release.
  collect_secrets
  if (scan_tree "$OPT" sudo); then
    vok "(f) the release $OPT holds no key material, API key or Helius host"
  else
    vfail "(f) the secret scan of $OPT failed (see above)"
  fi

  if [ "$V_FAILED" != 0 ]; then
    echo "$ME: verify FAILED" >&2
    return 1
  fi
  if [ "$V_WARNED" != 0 ]; then echo "$ME: verify passed with warnings"; else echo "$ME: verify passed"; fi
}

# ---------------------------------------------------------------- status / stop

cmd_status() {
  # shellcheck disable=SC2086
  sudo systemctl --no-pager --lines=0 status $UNITS caddy.service || true
  echo "--- recent logs"
  # The services log redacted URLs; this sed is only a backstop (docs/services.md, L7).
  { sudo journalctl --no-pager -n 15 -u pow-web -u pow-relay || true; } |
    sed -E 's/api-key=[A-Za-z0-9-]+/api-key=REDACTED/g' || true
  echo "--- pow-web /api/health"
  curl -s --max-time 5 "$WEB_HEALTH_URL" || echo "(pow-web not answering)"
  echo
  echo "--- pow-relay /health"
  curl -s --max-time 5 "$RELAY_HEALTH_URL" || echo "(pow-relay not answering)"
  echo
  echo "--- caddy"
  "$CADDY" version 2>/dev/null || echo "(caddy not installed)"
}

cmd_stop() {
  # shellcheck disable=SC2086
  sudo systemctl stop $UNITS
  echo "$ME: pow-web and pow-relay stopped (Caddy still serves the site; the API answers 502 until install or a start)"
}

case "$CMD" in
  check) cmd_check ;;
  install-caddy) cmd_install_caddy ;;
  build) cmd_build ;;
  install) cmd_install ;;
  verify) cmd_verify ;;
  status) cmd_status ;;
  stop) cmd_stop ;;
esac
