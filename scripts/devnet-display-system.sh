#!/usr/bin/env bash
# Install / update the pow.markets display recorder (pow-display-recorder) on the dev server as a hardened
# SYSTEM service: static user pow-display, no keys, no chain access, outbound HTTPS only; no credential except the
# Meteo-France API key (docs/oracle.md section 20.22), added only if /etc/credstore/meteofrance-apikey exists (read-only: the
# value is never read here).
# Operator only, after approval. Run it as your own user (never with sudo in front): it calls
# sudo itself where needed. No prompts. Spec: docs/oracle.md §14.7 (with §13.3a, §4.8). Same shape and
# safety habits as scripts/devnet-inbox-system.sh. It never touches /opt/pow-markets, /opt/pow-web,
# /opt/pow-inbox, their units, /etc/credstore or the checkers' feed (/var/lib/pow-oracle-feed).
#
#   check                sandbox probe: a throwaway unit with the recorder's whole hardening block and
#                        User=pow-display (a DynamicUser before the user exists)
#   install              user + directories, build, staged release (allowlist) scanned before any sudo,
#                        sync-records, root-owned copy, probe, unit, swap, enable + restart, health
#                        (unit active, a new index.json within 5 minutes), rollback on failure
#   sync-records         copy the admin market records (admin-records/devnet/markets/<n>.json) to
#                        /var/lib/pow-display-records/markets/ (root 0644, atomic per file)
#   sync-stations        copy the station bookmarks (oracle/stations/9nnnnn.json, retired.json) into a root-owned
#                        staging folder, validate them as pow-display in the recorder's sandbox (docs/oracle.md
#                        §21.5), build /var/lib/pow-display-stations/gen-<stamp>-<n>/ with MANIFEST.json and swap
#                        `current` atomically; --dry-run prints the verdicts only
#   verify --market N    display only: the feed's "snow so far" for market N, or why there is none
#   verify --station N   display only: the latest value of station bookmark N (docs/oracle.md §21.7)
#   status | stop        unit state, recent log lines, feed age / stop the unit
#
# POW_SYS_ROOT (tests only, default empty, needs POW_TEST_ALLOW_SYS_ROOT=1 in the environment) is
# prefixed to every system path written or checked. Paths named inside the unit and inside probes
# (systemd-run, nsenter) are the real ones.
set -euo pipefail

ME="devnet-display-system"
die() {
  echo "$ME: $*" >&2
  exit 1
}
USAGE="usage: scripts/devnet-display-system.sh {check|install|sync-records|sync-stations [--dry-run]|verify --market N|verify --station N|status|stop}"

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
MARKET=""
STATION=""
DRY=0
case "$CMD" in
  check | install | sync-records | status | stop)
    [ $# -eq 0 ] || die "$USAGE"
    ;;
  sync-stations)
    if [ $# -eq 1 ] && [ "$1" = "--dry-run" ]; then
      DRY=1
    else
      [ $# -eq 0 ] || die "$USAGE"
    fi
    ;;
  verify)
    [ $# -eq 2 ] || die "$USAGE (verify needs exactly: --market N or --station N)"
    case "$1" in
      --market)
        [[ $2 =~ ^[0-9]+$ ]] || die "$USAGE (the market id must be a plain number)"
        MARKET="$2"
        ;;
      --station)
        [[ $2 =~ ^9[0-9]{5}$ ]] || die "$USAGE (the station id must be a bookmark id 900000..999999)"
        STATION="$2"
        ;;
      *) die "$USAGE (verify needs exactly: --market N or --station N)" ;;
    esac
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

OPT_REAL="/opt/pow-display" # as named in the unit
OPT="$SYS$OPT_REAL"
PREV="$SYS/etc/pow-markets/prev-display" # not prev/, prev-web/ or prev-inbox/: those belong to the other installers
CREDSTORE="$SYS/etc/credstore"
# docs/oracle.md section 20.22: the optional network credentials (one list, as in devnet-oracle-system.sh): each is given
# to the recorder only if /etc/credstore/<name> exists at install time. Tests may add throwaway names (POW_SYS_ROOT only).
NET_CRED_NAMES=(meteofrance-apikey)
NET_CRED_LABELS=("the Meteo-France API key")
if [ -n "${POW_TEST_NET_CREDS:-}" ]; then
  [ -n "$SYS" ] || die "POW_TEST_NET_CREDS is for tests (it needs POW_SYS_ROOT), refusing"
  for _n in $POW_TEST_NET_CREDS; do
    [[ $_n =~ ^[a-z][a-z0-9-]{3,40}$ ]] || die "POW_TEST_NET_CREDS: bad name, refusing"
    NET_CRED_NAMES+=("$_n")
    NET_CRED_LABELS+=("the $_n credential")
  done
  unset _n
fi
UNIT_DIR="$SYS/etc/systemd/system"
UNIT_NAME="pow-display-recorder.service"
UNIT="$UNIT_DIR/$UNIT_NAME"
UNIT_SRC="services/systemd/system/$UNIT_NAME"
SVC_USER="pow-display"
SYSUSERS_DIR="$SYS/etc/sysusers.d"
SYSUSERS_CONF="$SYSUSERS_DIR/pow-display.conf"
FEED_REAL="/var/lib/pow-oracle-feed-display"
FEED="$SYS$FEED_REAL"
RECORDS_REAL="/var/lib/pow-display-records"
RECORDS="$SYS$RECORDS_REAL"
STATE_REAL="/var/lib/pow-display-recorder"
NODE_IN_UNIT="$OPT_REAL/node/bin/node" # as seen inside the unit's own mount namespace
RECORDS_SRC="admin-records/devnet/markets"
STATIONS_REAL="/var/lib/pow-display-stations" # root-owned synced bookmarks (docs/oracle.md §21.3)
STATIONS="$SYS$STATIONS_REAL"
STATIONS_SRC="oracle/stations"
BROKEN="$OPT.INSTALL-BROKEN" # written when a rollback or a restore failed

if [ -n "$SYS" ]; then
  echo "$ME: WARNING: POW_SYS_ROOT=$SYS is set (tests only): system paths are prefixed with it" >&2
fi

# sudo_write <path> <mode> <content>: never wider than <mode>, not even briefly; atomic replace.
# The temp name is always fresh: uutils install fails when a /dev/stdin target already exists.
sudo_write() {
  local dst="$1" tmp
  tmp="$(dirname "$1")/.$(basename "$1").new"
  sudo rm -f "$tmp"
  printf '%s' "$3" | sudo install -m "$2" -o root -g root /dev/stdin "$tmp"
  sudo mv -f "$tmp" "$dst"
}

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

# probe <expected exit code> <command...>: runs the command in a transient unit with the recorder's
# whole hardening block (plus PROBE_EXTRA properties), as User=pow-display when PROBE_USER=1 and as a
# fresh DynamicUser before that user exists. The exit code must match exactly, or (PROBE_NONZERO=1) the
# command must merely fail: a blocked connect may time out, be refused or have no route.
PROBE_USER=0
PROBE_EXTRA=()
PROBE_NONZERO=0
PROBE_OUT=""
probe() {
  local want="$1" line rc=0 nz="$PROBE_NONZERO" props=() block=()
  shift
  PROBE_NONZERO=0
  if [ "$PROBE_USER" = 1 ]; then props=(-p "User=$SVC_USER"); else props=(-p DynamicUser=yes); fi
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
  # docs/oracle.md section 20.22 ruling 14: a probe unit never sees /run/credentials (the Meteo-France key of the real unit)
  props+=(-p "TemporaryFileSystem=/run/credentials:ro")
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
  echo "$ME: sandbox check ok: '$*' exited $rc"
}

# list_credstore <array name>: the names directly inside the credstore (NUL-separated through a
# temp file, so odd names stay intact and a failing find is noticed). Odd names are refused.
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

# sandbox_checks <release dir as named in the unit, or empty> [yes: bind that dir read-only into the probe]
sandbox_checks() {
  local rel="$1" bind="${2:-}" failed=0 range seen port host allowed=" pow-display "
  PROBE_EXTRA=()
  PROBE_USER=0
  if getent passwd "$SVC_USER" > /dev/null 2>&1; then
    PROBE_USER=1
    PROBE_EXTRA+=("ReadWritePaths=$FEED_REAL" "StateDirectory=pow-display-recorder" "StateDirectoryMode=0700")
  fi
  [ "$bind" != yes ] || PROBE_EXTRA+=("BindReadOnlyPaths=$rel")

  probe 0 test -r /etc/os-release || failed=1 # positive control: the probe really runs
  if [ -n "$rel" ]; then
    probe 0 test -r "$rel/oracle/dist/oracle/src/display-recorder-main.js" || failed=1
    probe 0 "$rel/node/bin/node" --version || failed=1
  fi
  if [ "$PROBE_USER" = 1 ]; then
    # shellcheck disable=SC2016
    probe 0 sh -c 'f="'"$FEED_REAL"'/.check.$$"; : > "$f" && rm -f "$f"' || failed=1 # the feed dir is writable
    # shellcheck disable=SC2016
    probe 0 sh -c 'f="'"$STATE_REAL"'/.check.$$"; : > "$f" && rm -f "$f"' || failed=1 # so is its state dir
    probe 0 test -r "$RECORDS_REAL/markets" || failed=1 # the records copy is readable
    # the synced bookmarks are readable but never writable by the recorder (docs/oracle.md §21.3, O46)
    probe 0 test -r "$STATIONS_REAL" || failed=1
    PROBE_NONZERO=1
    # shellcheck disable=SC2016
    probe 1 sh -c 'f="'"$STATIONS_REAL"'/.check.$$"; : > "$f" && rm -f "$f"' || failed=1
  fi

  # Files that must not exist for the recorder.
  probe 1 test -e "$HOME" || failed=1
  probe 1 test -e "$REPO/keys/relay.json" || failed=1
  # /etc/credstore is hidden by the unit (TemporaryFileSystem=/etc/credstore:ro): an empty directory,
  # and every real entry (the relay key, the inbox credentials, ...) is invisible by name.
  if probe 0 ls -A /etc/credstore; then
    if [ -n "$PROBE_OUT" ]; then
      echo "$ME: sandbox check FAILED: /etc/credstore has entries inside the sandbox" >&2
      failed=1
    fi
  else
    failed=1
  fi
  local names=() name
  list_credstore names
  for name in ${names[@]+"${names[@]}"}; do
    probe 1 test -e "/etc/credstore/$name" || failed=1
  done
  probe 1 test -e /opt/pow-markets || failed=1
  probe 1 test -e /opt/pow-web || failed=1
  probe 1 test -e /opt/pow-inbox || failed=1
  # Under /opt the sandbox sees pow-display (and the release being probed) and nothing else.
  if probe 0 ls -A /opt; then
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

  # Network. The same connect to a public host must work outside the sandbox (positive control: else
  # the result means nothing) and inside it (HTTPS to the public pages is allowed). Loopback services
  # (Caddy's admin API, the inbox) and the private ranges must NOT connect: IPAddressDeny drops the
  # packets, so a blocked connect may time out, be refused or have no route; only a success fails.
  if ! timeout 5 bash -c 'exec 3<>/dev/tcp/1.1.1.1/443' > /dev/null 2>&1; then
    echo "$ME: inconclusive: 1.1.1.1:443 is not reachable from outside the sandbox, so the network checks prove nothing" >&2
    failed=1
  fi
  probe 0 timeout 5 bash -c 'exec 3<>/dev/tcp/1.1.1.1/443' || failed=1
  local targets=()
  for port in 8787 8788 8789 8790 2019; do
    for host in 127.0.0.1 ::1; do targets+=("$host/$port"); done
  done
  targets+=(10.0.0.1/80 172.16.0.1/80 192.168.0.1/80 100.64.0.1/80)
  for range in "${targets[@]}"; do
    PROBE_NONZERO=1
    probe 1 timeout 5 bash -c 'exec 3<>/dev/tcp/'"$range" || failed=1
  done
  PROBE_EXTRA=()
  PROBE_USER=0
  if [ "$failed" != 0 ]; then
    echo "$ME: sandbox check FAILED" >&2
    return 1
  fi
  echo "$ME: sandbox check passed"
}

cmd_check() {
  if sudo test -d "$OPT"; then
    sandbox_checks "$OPT_REAL"
  else
    echo "$ME: $OPT_REAL is not installed yet: the release controls are skipped" >&2
    sandbox_checks ""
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
  oracle/package.json oracle/sources.yaml oracle/sources.lock.json oracle/display-parsers.yaml
  config/regions.yaml "$UNIT_SRC"
)

check_inputs() {
  local f missing=()
  for f in "${REQUIRED_FILES[@]}"; do [ -f "$f" ] || missing+=("$f"); done
  [ "${#missing[@]}" = 0 ] || die "not installing, these are missing: ${missing[*]}"
}

# ---------------------------------------------------------------- scan

KEY_ARRAY_RE='\[[[:space:]]*((25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])[[:space:]]*,[[:space:]]*){63}(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])[[:space:]]*\]'

# scan_tree <dir> [sudo]: aborts (exit 1) on any key-like or record-like name, 64-number array (also
# spread over several lines) or symlink. Fails closed if a search fails.
scan_tree() {
  local dir="$1" run=() hit rc f
  [ "${2:-}" = sudo ] && run=(sudo)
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

  if [ "${3:-}" != nolinks ]; then # the repo's own build output may hold links; nothing of it ships unless copied by name
    hit="$("${run[@]}" find "$dir" -type l -print -quit)" || die "symlink scan of $dir failed, aborting"
    [ -z "$hit" ] || die "symlink in the release ($hit), aborting"
  fi
  return 0
}

# ---------------------------------------------------------------- staging

STAGE=""

# assert_allowlist <dir>: every file of the release is one the allowlist names, and none is an admin
# tool (compiled src/admin) or a record.
assert_allowlist() {
  local dir="$1" f rel list
  list="$(mktemp)" || die "mktemp failed"
  (cd "$dir" && find . -mindepth 1 ! -type d -print0) > "$list" || die "listing $dir failed, aborting"
  while IFS= read -r -d '' f; do
    rel="${f#./}"
    case "$rel" in
      */src/admin/* | */admin-records/* | */keys/*) die "file that never ships ($rel), refusing" ;;
    esac
    case "$rel" in
      node/bin/node | oracle/package.json | oracle/sources.yaml | oracle/sources.lock.json) ;;
      oracle/display-parsers.yaml | config/regions.yaml) ;;
      oracle/station-formats/*/*) die "file outside the release allowlist ($rel), refusing" ;;
      oracle/station-formats/*.yaml) ;;
      oracle/dist/* | oracle/node_modules/*) ;;
      *) die "file outside the release allowlist ($rel), refusing" ;;
    esac
  done < "$list"
  rm -f "$list"
}

# The modules display-recorder-main.js really imports, resolved like the web installer does: static and
# dynamic literal imports, relative ones inside the build output, bare ones only from the production
# dependencies. Prints the paths (relative to dist/, NUL-separated). Never executes anything.
CLOSURE_JS='
const fs = require("node:fs");
const path = require("node:path");
const [dist, entry, nm, pkgPath] = process.argv.slice(1);
const builtins = new Set(require("node:module").builtinModules);
const deps = new Set(Object.keys(JSON.parse(fs.readFileSync(pkgPath, "utf8")).dependencies || {}));
const RE = /\b(?:import|export)\s*(?:[^"\x27`;()]*?\sfrom\s*)?["\x27]([^"\x27]+)["\x27]|\bimport\s*\(\s*["\x27]([^"\x27]+)["\x27]\s*\)/g;
const NEVER = /^services\/|(^|\/)(admin|inbox|signer|keeper|crosscheck)\/|(^|\/)(settle|pins|display)\.js$/;
const seen = new Set();
const queue = [entry];
const errors = [];
while (queue.length > 0) {
  const rel = queue.shift();
  if (seen.has(rel)) continue;
  seen.add(rel);
  if (NEVER.test(rel)) { errors.push(rel + ": a module the recorder must never reach"); continue; }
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
      const pkg = spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
      if (!deps.has(pkg)) errors.push(rel + ": package " + pkg + " is not a production dependency");
      else if (!fs.existsSync(path.join(nm, pkg, "package.json"))) errors.push(rel + ": package " + pkg + " is not installed");
    }
  }
}
for (const e of errors) console.error("import closure: " + e);
if (errors.length > 0) process.exit(1);
process.stdout.write([...seen].join("\0") + "\0");
'

stage_release() {
  local n list rel dist=oracle/dist
  (cd oracle && npm run build) || die "npm run build failed, refusing"
  [ -f "$dist/oracle/src/display-recorder-main.js" ] || die "the build did not produce $dist/oracle/src/display-recorder-main.js"
  # Nothing key-like or record-like may sit in the build output at all (it is not copied, but refuse anyway).
  scan_tree "$dist" "" nolinks
  list="$(mktemp)" || die "mktemp failed"
  node -e "$CLOSURE_JS" "$REPO/$dist" oracle/src/display-recorder-main.js "$REPO/oracle/node_modules" "$REPO/oracle/package.json" > "$list" ||
    die "not installing: the recorder's import closure is not shippable (reasons above)"
  STAGE="$(mktemp -d)"
  chmod 700 "$STAGE"
  mkdir -p "$STAGE/oracle/dist" "$STAGE/config" "$STAGE/node/bin"
  while IFS= read -r -d '' rel; do
    [ -f "$dist/$rel" ] && [ ! -L "$dist/$rel" ] || die "$dist/$rel is not a regular file, refusing"
    mkdir -p "$STAGE/oracle/dist/$(dirname "$rel")"
    cp -- "$dist/$rel" "$STAGE/oracle/dist/$rel"
  done < "$list"
  rm -f "$list"
  cp oracle/package.json oracle/sources.yaml oracle/sources.lock.json oracle/display-parsers.yaml "$STAGE/oracle/"
  cp config/regions.yaml "$STAGE/config/regions.yaml"
  # The station formats (docs/oracle.md §21.1, D55): reviewed data that ships with the release, never hot-loaded.
  mkdir -p "$STAGE/oracle/station-formats"
  if [ -d oracle/station-formats ]; then
    local ff
    for ff in oracle/station-formats/*; do
      [ -e "$ff" ] || continue
      [ -f "$ff" ] && [ ! -L "$ff" ] && [[ $ff =~ ^oracle/station-formats/[a-z][a-z0-9-]*\.yaml$ ]] ||
        die "$ff is not a plain station format file, refusing"
      cp -- "$ff" "$STAGE/$ff"
    done
  fi
  cp "$NODE_DIR/bin/node" "$STAGE/node/bin/node"
  chmod 755 "$STAGE/node/bin/node"
  # Production dependencies only (yaml). The lockfile is used for the install, then dropped.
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
}

# ---------------------------------------------------------------- user, directories, records

# An existing pow-display account must be a system account: uid below 1000, a no-login shell, a home
# that is not under /home or /root (sysusers never changes an existing account).
check_account() {
  local line uid home shell
  line="$(getent passwd "$SVC_USER" 2> /dev/null)" || return 0
  IFS=: read -r _ _ uid _ _ home shell <<< "$line"
  [[ $uid =~ ^[0-9]+$ ]] && [ "$uid" -ge 1 ] && [ "$uid" -lt 1000 ] ||
    die "the existing $SVC_USER account is not a system account (uid $uid, expected below 1000), refusing"
  case "$shell" in
    */nologin | */false) ;;
    *) die "the existing $SVC_USER account has a login shell ($shell), refusing" ;;
  esac
  case "$home" in
    /home | /home/* | /root | /root/*) die "the existing $SVC_USER account has a home under $home, refusing" ;;
  esac
}

ensure_user_and_dirs() {
  if ! sudo test -d "$SYSUSERS_DIR"; then sudo install -d -m 0755 -o root -g root "$SYSUSERS_DIR"; fi
  sudo_write "$SYSUSERS_CONF" 644 'u pow-display - "pow.markets display recorder" - /usr/sbin/nologin
'
  sudo systemd-sysusers "$SYSUSERS_CONF"
  getent passwd "$SVC_USER" > /dev/null 2>&1 || die "systemd-sysusers did not create $SVC_USER"
  check_account
  sudo install -d -m 0755 -o "$SVC_USER" -g "$SVC_USER" "$FEED"
  sudo install -d -m 0755 -o root -g root "$RECORDS" "$RECORDS/markets" "$RECORDS/settlements"
  sudo install -d -m 0755 -o root -g root "$STATIONS" # only root writes here (sync-stations)
}

# The admin records live in the main checkout (admin-records/ is not in git): a missing directory fails
# loudly and names the absolute path it looked for.
check_records_src() {
  local d
  for d in admin-records admin-records/devnet "$RECORDS_SRC"; do
    [ ! -L "$d" ] || die "$REPO/$d is a symlink, refusing"
  done
  [ -d "$RECORDS_SRC" ] ||
    die "the admin records directory $REPO/$RECORDS_SRC does not exist: run this from the main checkout that holds admin-records/ (usually ~/pow-markets)"
}

# One record file on stdin; argv[1] is the regex its "kind" must match. A JSON object only (never an
# array, so never a key), at most 1 MiB.
RECORD_JS='
const t = require("node:fs").readFileSync(0, "utf8");
if (t.length > 1048576) process.exit(2);
const v = JSON.parse(t);
if (v === null || typeof v !== "object" || Array.isArray(v)) process.exit(3);
if (typeof v.kind !== "string" || !new RegExp(process.argv[1]).test(v.kind)) process.exit(4);
'

# sync_dir <markets|settlements> <kind regex>: copies the plainly named files that parse as JSON objects of
# the right kind, reports the rest, and removes copies whose record is gone from the repo. Records are read
# here, as the user, from the repo's admin-records/devnet only: nothing under keys/ is ever opened, a
# symlink is skipped before it is opened, evidence is never looked at.
sync_dir() {
  local sub="$1" re="$2" src="admin-records/devnet/$1" dst="$RECORDS/$1" list name f tmp rc ok=0 skipped=0 removed=0
  local -A present=()
  local usable=1
  if [ -L "$src" ]; then
    echo "$ME: skipped $sub/ (a symlink: not followed, so no $sub records)"
    usable=0
  elif [ ! -d "$src" ]; then
    [ "$sub" != markets ] || die "$REPO/$src does not exist"
    echo "$ME: $REPO/$src does not exist: no $sub records"
    usable=0
  fi
  sudo install -d -m 0755 -o root -g root "$dst"
  list="$(mktemp)" || die "mktemp failed"
  if [ "$usable" = 1 ]; then
    find "$src" -mindepth 1 -maxdepth 1 -printf '%f\0' > "$list" || die "listing $REPO/$src failed"
  else
    : > "$list"
  fi
  while IFS= read -r -d '' name; do
    present["$name"]=1
    f="$src/$name"
    if ! [[ $name =~ ^[0-9]+\.json$ ]]; then
      echo "$ME: skipped $sub/$name (not a plain <number>.json name)"
      skipped=$((skipped + 1))
      continue
    fi
    if [ -L "$f" ]; then
      echo "$ME: skipped $sub/$name (a symlink)"
      skipped=$((skipped + 1))
      continue
    fi
    if [ ! -f "$f" ]; then
      echo "$ME: skipped $sub/$name (not a regular file)"
      skipped=$((skipped + 1))
      continue
    fi
    tmp="$(mktemp)" || die "mktemp failed"
    cp -- "$f" "$tmp" || die "cannot read $f"
    rc=0
    node -e "$RECORD_JS" "$re" < "$tmp" > /dev/null 2>&1 || rc=$?
    if [ "$rc" != 0 ]; then
      echo "$ME: skipped $sub/$name (not a JSON object of the expected kind, or too large)"
      skipped=$((skipped + 1))
      rm -f "$tmp"
      continue
    fi
    sudo rm -f "$dst/.$name.new"
    sudo install -m 0644 -o root -g root "$tmp" "$dst/.$name.new"
    sudo mv -f "$dst/.$name.new" "$dst/$name"
    rm -f "$tmp"
    ok=$((ok + 1))
  done < "$list"
  # Mirror the removals: a copy whose name is no longer in the repo goes (so does a stray temp file).
  if ! sudo find "$dst" -mindepth 1 -maxdepth 1 -printf '%f\0' > "$list"; then
    rm -f "$list"
    die "listing $dst failed"
  fi
  while IFS= read -r -d '' name; do
    [ -z "${present[$name]+x}" ] || continue
    sudo rm -rf -- "$dst/$name"
    echo "$ME: removed $sub/$name (no longer in the repo)"
    removed=$((removed + 1))
  done < "$list"
  rm -f "$list"
  echo "$ME: $sub: copied $ok, skipped $skipped, removed $removed"
}

sync_records() {
  check_records_src
  sudo install -d -m 0755 -o root -g root "$RECORDS"
  sync_dir markets '^pow\.create-market/[0-9]+$'
  sync_dir settlements '^pow\.settle-manual/[0-9]+$'
}

# ---------------------------------------------------------------- sync-stations (docs/oracle.md §21.5)

ST_STAGE=""
ST_NEWGEN=""
ST_DONE=0
st_cleanup() {
  [ -z "$ST_STAGE" ] || sudo rm -rf -- "${ST_STAGE:?}" || true
  if [ -n "$ST_NEWGEN" ] && [ "$ST_DONE" != 1 ]; then sudo rm -rf -- "${STATIONS:?}/${ST_NEWGEN:?}" || true; fi
  sudo rm -f "$STATIONS/.current.new" 2> /dev/null || true
}

# The validator: the recorder's own entry (display-recorder-main.js --validate-stations) from the release, as
# pow-display under the recorder's whole hardening block. Root never parses bookmark JSON or touches the network.
run_validator() {
  local line props=() block=() dir="$1"
  [ -f "$UNIT_SRC" ] || die "$UNIT_SRC missing"
  mapfile -t block < <(hardening_block "$UNIT_SRC")
  [ "${#block[@]}" -gt 0 ] || die "$UNIT_NAME has no '# --- hardening' block"
  props=(-p "User=$SVC_USER")
  for line in "${block[@]}"; do props+=(-p "$line"); done
  # docs/oracle.md section 20.22 ruling 14: the validator never sees /run/credentials either
  props+=(-p "TemporaryFileSystem=/run/credentials:ro")
  sudo systemd-run --wait --pipe --quiet --collect "${props[@]}" -- "$NODE_IN_UNIT" \
    "$OPT_REAL/oracle/dist/oracle/src/display-recorder-main.js" --validate-stations "$dir"
}

cmd_sync_stations() {
  local name f tmp list n=0 line rest sum sum2 bytes stamp gen maxn=0 g gn prev="" nkept=0 nref=0 joined=""
  local -A okhash=()
  local -a kept=() entries=() gens=()
  [ ! -L oracle/stations ] || die "$REPO/oracle/stations is a symlink, refusing"
  [ -d "$STATIONS_SRC" ] ||
    die "the bookmark directory $REPO/$STATIONS_SRC does not exist: run this from the main checkout (usually ~/pow-markets)"
  getent passwd "$SVC_USER" > /dev/null 2>&1 || die "the $SVC_USER account does not exist: run install first"
  sudo install -d -m 0755 -o root -g root "$STATIONS"

  # 1. Root copies plain bookmark files into a fresh root-owned staging folder (names, kinds and sizes are checked
  # here; the content is never parsed by root).
  ST_STAGE="$STATIONS/.staging-$$"
  trap st_cleanup EXIT
  sudo rm -rf -- "${ST_STAGE:?}"
  sudo install -d -m 0755 -o root -g root "$ST_STAGE"
  list="$(mktemp)" || die "mktemp failed"
  find "$STATIONS_SRC" -mindepth 1 -maxdepth 1 -printf '%f\0' > "$list" || die "listing $REPO/$STATIONS_SRC failed"
  while IFS= read -r -d '' name; do
    f="$STATIONS_SRC/$name"
    n=$((n + 1))
    if [ "$n" -gt 400 ]; then die "more than 400 entries in $REPO/$STATIONS_SRC, refusing"; fi
    if ! [[ $name =~ ^(9[0-9]{5}\.json|retired\.json)$ ]]; then
      echo "$ME: skipped $name (not a plain 9nnnnn.json or retired.json name)"
      continue
    fi
    if [ -L "$f" ]; then
      echo "$ME: skipped $name (a symlink: not followed)"
      continue
    fi
    if [ ! -f "$f" ]; then
      echo "$ME: skipped $name (not a regular file)"
      continue
    fi
    tmp="$(mktemp)" || die "mktemp failed"
    cp -- "$f" "$tmp" || die "cannot read $f"
    bytes="$(wc -c < "$tmp")"
    if [ "$bytes" -gt 4096 ] && [ "$name" != retired.json ]; then
      echo "$ME: skipped $name (larger than 4 KiB)"
      rm -f "$tmp"
      continue
    fi
    if [ "$bytes" -gt 65536 ]; then
      echo "$ME: skipped $name (larger than 64 KiB)"
      rm -f "$tmp"
      continue
    fi
    sudo install -m 0644 -o root -g root "$tmp" "$ST_STAGE/$name"
    rm -f "$tmp"
  done < "$list"
  rm -f "$list"

  # 2. The validator, as pow-display, on the staging folder.
  local out rc=0
  out="$(run_validator "$STATIONS_REAL/.staging-$$")" || rc=$?
  if [ "$rc" != 0 ]; then
    printf '%s\n' "$out" | LC_ALL=C tr -d '\000-\011\013-\037\177' | head -c 4000 >&2
    die "the validator failed (exit $rc): nothing was installed"
  fi
  while IFS= read -r line; do
    case "$line" in
      "ok "*)
        rest="${line#ok }"
        name="${rest%% *}"
        sum="${rest#* }"
        if [[ $name =~ ^9[0-9]{5}\.json$ ]] && [[ $sum =~ ^[0-9a-f]{64}$ ]]; then
          okhash["$name"]="$sum"
          echo "$ME: ok $name $sum"
        fi
        ;;
      "refused "* | "warning "*) echo "$ME: $(printf '%s' "${line:0:300}" | LC_ALL=C tr -d '\000-\037\177')" ;;
      "") ;;
      *) echo "$ME: validator: $(printf '%s' "${line:0:200}" | LC_ALL=C tr -d '\000-\037\177')" ;;
    esac
  done <<< "$out"

  # 3. Only files whose staged bytes still hash to their verdict are installed.
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    sum2="$(sha256sum "$ST_STAGE/$name" | cut -d' ' -f1)" || die "cannot hash $ST_STAGE/$name"
    if [ "$sum2" != "${okhash[$name]}" ]; then
      echo "$ME: $name changed after its verdict, not installed"
      continue
    fi
    kept+=("$name")
  done < <(printf '%s\n' ${okhash[@]+"${!okhash[@]}"} | LC_ALL=C sort)
  nkept="${#kept[@]}"

  if [ "$DRY" = 1 ]; then
    echo "$ME: dry run: $nkept bookmark(s) would be installed; nothing was changed"
    return 0
  fi

  prev="$(readlink "$STATIONS/current" 2> /dev/null || true)"
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  while IFS= read -r -d '' g; do
    gn="${g##*-}"
    if [[ $gn =~ ^[0-9]+$ ]] && [ "$gn" -gt "$maxn" ]; then maxn="$gn"; fi
  done < <(sudo find "$STATIONS" -mindepth 1 -maxdepth 1 -name 'gen-*' -printf '%f\0')
  gen="gen-$stamp-$((maxn + 1))"
  ST_NEWGEN="$gen"
  sudo install -d -m 0755 -o root -g root "$STATIONS/$gen"
  for name in ${kept[@]+"${kept[@]}"}; do
    sudo install -m 0644 -o root -g root "$ST_STAGE/$name" "$STATIONS/$gen/$name"
    bytes="$(wc -c < "$ST_STAGE/$name")"
    entries+=("{\"name\":\"$name\",\"sha256\":\"${okhash[$name]}\",\"bytes\":$bytes}")
  done
  for line in ${entries[@]+"${entries[@]}"}; do joined+="${joined:+,}$line"; done
  sudo_write "$STATIONS/$gen/MANIFEST.json" 644 "{\"v\":1,\"generation\":\"$gen\",\"files\":[$joined]}
"
  sudo sync # files and folder reach the disk before the link moves

  # 4. Atomic swap: a new link beside `current`, renamed over it.
  sudo rm -f "$STATIONS/.current.new"
  sudo ln -s "$gen" "$STATIONS/.current.new"
  sudo mv -T "$STATIONS/.current.new" "$STATIONS/current"
  ST_DONE=1
  sudo sync

  # Report removals; keep the three newest generations.
  if [ -n "$prev" ] && [[ $prev =~ ^gen-[0-9]{8}T[0-9]{6}Z-[0-9]+$ ]]; then
    while IFS= read -r name; do
      [[ $name =~ ^9[0-9]{5}\.json$ ]] || continue
      if [ ! -e "$STATIONS/$gen/$name" ]; then
        echo "$ME: removed $name (no longer in the repo, or refused)"
        nref=$((nref + 1))
      fi
    done < <(sudo ls -1 "$STATIONS/$prev" 2> /dev/null || true)
  fi
  while IFS= read -r g; do gens+=("$g"); done < <(sudo find "$STATIONS" -mindepth 1 -maxdepth 1 -name 'gen-*' -printf '%f\n' | sort -t- -k3,3nr)
  n=0
  for g in ${gens[@]+"${gens[@]}"}; do
    n=$((n + 1))
    if [ "$n" -gt 3 ] && [ "$g" != "$gen" ]; then sudo rm -rf -- "${STATIONS:?}/${g:?}"; fi
  done
  echo "$ME: $gen installed: $nkept bookmark(s), $nref removed; current -> $gen"
}

# ---------------------------------------------------------------- unit and backup

# The unit source names /opt/pow-markets; the installed one names /opt/pow-display. The result must
# still be the keyless recorder: no credential (the install adds only the Meteo-France key, if present, after
# this check), the expected user, records and feed directories.
render_unit() {
  local text
  text="$(sed 's#/opt/pow-markets#/opt/pow-display#g' "$UNIT_SRC")" || die "cannot read $UNIT_SRC"
  case "$text" in *"/opt/pow-markets"*) die "$UNIT_SRC still names /opt/pow-markets after the rewrite, refusing" ;; esac
  if grep -qE '^[[:space:]]*(LoadCredential|SetCredential|EnvironmentFile)' <<< "$text"; then
    die "$UNIT_SRC gives the recorder a credential or an env file, refusing"
  fi
  grep -qxF "User=$SVC_USER" <<< "$text" || die "$UNIT_SRC does not run as $SVC_USER, refusing"
  grep -qxF "Environment=RECORDER_RECORDS_DIR=$RECORDS_REAL" <<< "$text" || die "$UNIT_SRC: RECORDER_RECORDS_DIR is not $RECORDS_REAL, refusing"
  grep -qxF "Environment=RECORDER_FEED_DIR=$FEED_REAL" <<< "$text" || die "$UNIT_SRC: RECORDER_FEED_DIR is not $FEED_REAL, refusing"
  grep -qE "^ExecStart=$NODE_IN_UNIT $OPT_REAL/oracle/dist/oracle/src/display-recorder-main\.js\$" <<< "$text" ||
    die "$UNIT_SRC: ExecStart does not run display-recorder-main.js from $OPT_REAL, refusing"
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
  v="$(show "$u" User)"
  [ "$v" = "$SVC_USER" ] || unhealthy "$u: effective User=$v (expected $SVC_USER)" || return 1
  v="$(show "$u" DynamicUser)"
  [ "$v" = no ] || unhealthy "$u: effective DynamicUser=$v (expected no)" || return 1
  for p in ProtectHome PrivateUsers; do
    v="$(show "$u" "$p")"
    [ "$v" = yes ] || unhealthy "$u: effective $p=$v (expected yes)" || return 1
  done
  for p in "$HOME" /opt/pow-markets /opt/pow-web /opt/pow-inbox; do
    rc=0
    sudo nsenter -t "$pid" -m -- test -e "$p" || rc=$?
    [ "$rc" = 1 ] || unhealthy "$u: $p is visible in its namespace (check exited $rc, expected 1)" || return 1
  done
  # /etc/credstore: the directory is empty in the unit's namespace and no real entry is visible by name.
  local names=() out
  list_credstore names
  for p in ${names[@]+"${names[@]}"}; do
    rc=0
    sudo nsenter -t "$pid" -m -- test -e "/etc/credstore/$p" || rc=$?
    [ "$rc" = 1 ] || unhealthy "$u: /etc/credstore/$p is visible in its namespace (check exited $rc, expected 1)" || return 1
  done
  rc=0
  out="$(sudo nsenter -t "$pid" -m -- ls -A /etc/credstore)" || rc=$?
  [ "$rc" = 0 ] && [ -z "$out" ] || unhealthy "$u: /etc/credstore is not empty in its namespace" || return 1
  return 0
}

# The recorder wrote index.json after the restart returned (an index.json from the previous release, or
# one the old process wrote while it was stopping, does not count). The unit is stopped first (systemctl
# stop returns once the old process is dead), START_NS is taken after that, and only then is it started:
# an index.json at least as new as START_NS can only come from the new process.
START_NS=0
SNAP=""
poll_health() {
  local m pid nr
  systemctl is-active --quiet "$UNIT_NAME" || unhealthy "$UNIT_NAME is not active" || return 1
  [ -f "$FEED/index.json" ] || unhealthy "no index.json in $FEED_REAL yet" || return 1
  m="$(date -r "$FEED/index.json" +%s%N)" || unhealthy "cannot stat index.json" || return 1
  [ "$m" -ge "$START_NS" ] || unhealthy "index.json in $FEED_REAL was not rewritten since the restart" || return 1
  pid="$(show "$UNIT_NAME" MainPID)"
  nr="$(show "$UNIT_NAME" NRestarts)"
  unit_sandboxed "$UNIT_NAME" "$pid" || return 1
  SNAP="$pid:$nr"
}

# Healthy = a good poll within 5 minutes of the restart, then a second good poll 10 s later with the
# same MainPID and NRestarts. A unit that failed outright stops the wait early.
check_health() {
  local i first=""
  WHY="the recorder did not write a new index.json within 5 minutes"
  for ((i = 0; i < 60; i++)); do
    sleep 5
    if systemctl is-failed --quiet "$UNIT_NAME"; then
      unhealthy "$UNIT_NAME failed"
      return 1
    fi
    if poll_health; then
      first="$SNAP"
      break
    fi
  done
  [ -n "$first" ] || return 1
  sleep 10
  poll_health || return 1
  [ "$SNAP" = "$first" ] || unhealthy "the recorder restarted between the polls ($first -> $SNAP)" || return 1
  return 0
}

restart_unit() {
  sudo systemctl stop "$UNIT_NAME" || return 1
  START_NS="$(date +%s%N)"
  # A file written right after START_NS must not look older than it (file times come from a coarser clock).
  /bin/sleep 0.1
  sudo systemctl start "$UNIT_NAME"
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
    echo "$ME: first install not healthy (${WHY:-interrupted}): $UNIT_NAME stopped and disabled, unit removed" >&2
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
  restart_unit || {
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

  # Preflight: nothing is copied and sudo is not used before all of this passes.
  check_node
  check_inputs
  check_records_src
  check_account
  local unit_text hit
  unit_text="$(render_unit)"$'\n'

  PHASE=pre
  trap on_exit EXIT
  trap 'on_signal INT 130' INT
  trap 'on_signal TERM 143' TERM
  trap 'on_signal HUP 129' HUP

  # User-owned staging (built here, as the user), allowlist only, scanned before any sudo.
  stage_release
  scan_tree "$STAGE"
  echo "$ME: staged release scanned: no key material, no records, no admin tools"

  # The user and the directories, then the records copy (before the release and before the restart).
  ensure_user_and_dirs
  sync_records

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

  # docs/oracle.md section 20.22: the Meteo-France API key goes to the recorder only if the credential exists at
  # install time (systemd refuses to start a unit whose credential file is missing). A key installed later takes
  # effect at the next install; the creds subcommand of devnet-oracle-system.sh creates it. The value is never read here.
  local k nc lines=""
  for k in "${!NET_CRED_NAMES[@]}"; do
    nc="${NET_CRED_NAMES[$k]}"
    if sudo test -f "$CREDSTORE/$nc"; then
      lines+="LoadCredential=$nc"$'\n'
      echo "$ME: ${NET_CRED_LABELS[$k]} is installed: the recorder gets LoadCredential=$nc"
    else
      echo "$ME: ${NET_CRED_LABELS[$k]} is not installed (no /etc/credstore/$nc): the recorder sends no request that needs it; install it with devnet-oracle-system.sh creds, then install again"
    fi
  done
  if [ -n "$lines" ]; then
    unit_text="$(awk -v add="${lines%$'\n'}" '{ print } /^User=/ { print add }' <<< "$unit_text")"$'\n'
    for k in "${!NET_CRED_NAMES[@]}"; do
      [ "$(grep -cxF "LoadCredential=${NET_CRED_NAMES[$k]}" <<< "$unit_text")" -le 1 ] ||
        die "LoadCredential=${NET_CRED_NAMES[$k]} appears twice in the recorder unit, refusing"
    done
  fi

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
  restart_unit || true
  check_health || fail_install "the recorder is not healthy: $WHY"

  PHASE=done
  sudo rm -rf "$OPT.old"
  echo "$ME: $UNIT_NAME installed and healthy: it wrote a new index.json in $FEED_REAL"
  echo "$ME: previous unit (if any) is kept in $PREV; next: verify --market N"
}

# ---------------------------------------------------------------- verify

# Reads the feed (index.json and the market's source file) and the records copy; display only.
VERIFY_JS='
const fs = require("node:fs");
const [feed, records, market] = process.argv.slice(1);
const LIMIT_MIN = 20;
const fail = (m) => { console.error("verify: " + m); process.exit(1); };
// One open, never following a symlink and never blocking (a FIFO opens at once), then fstat on that same
// descriptor: a regular file of at most 256 KiB, read from that descriptor.
const MAX_BYTES = 256 * 1024;
const load = (p, what) => {
  let fd;
  try { fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch { fail(what + " is missing, a symlink or unreadable (" + p + ")"); }
  let t;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) fail(what + " is not a regular file (" + p + ")");
    if (st.size > MAX_BYTES) fail(what + " is larger than " + MAX_BYTES + " bytes (" + p + ")");
    const buf = Buffer.alloc(st.size);
    let n = 0;
    while (n < st.size) {
      const r = fs.readSync(fd, buf, n, st.size - n, n);
      if (r === 0) break;
      n += r;
    }
    t = buf.subarray(0, n).toString("utf8");
  } catch { fail(what + " is unreadable (" + p + ")"); }
  finally { fs.closeSync(fd); }
  try { return JSON.parse(t); } catch { fail(what + " is not valid JSON"); }
};
// Every string from the feed is printed cut to 40 characters, control and format characters as "?".
const clean = (v) => String(v === undefined || v === null ? "?" : v).replace(/[\p{Cc}\p{Cf}]/gu, "?").slice(0, 40);
const fresh = (o, what) => {
  const t = Date.parse(o && o.generated_at);
  if (!Number.isFinite(t)) fail(what + " has no valid generated_at");
  const a = (Date.now() - t) / 60000;
  if (a > LIMIT_MIN) fail(what + " is stale (" + Math.round(a) + " min old, limit " + LIMIT_MIN + ")");
};
const rec = load(records + "/markets/" + market + ".json", "the record of market " + market);
const sid = rec && rec.inputs && rec.inputs.source_id;
if (!Number.isInteger(sid)) fail("the record of market " + market + " has no source_id");
const idx = load(feed + "/index.json", "index.json");
fresh(idx, "index.json");
const ent = Array.isArray(idx.sources) ? idx.sources.find((s) => s && s.source_id === sid) : undefined;
if (!ent) fail("source " + sid + " is not listed in index.json");
const file = String(ent.file);
if (!/^[0-9]+\.json$/.test(file)) fail("index.json names an odd file for source " + sid);
const src = load(feed + "/" + file, "the source file " + file);
fresh(src, "the source file " + file);
// pins_by_market is keyed by the market ADDRESS; the market is found by its market_id.
const all = src.pins_by_market && typeof src.pins_by_market === "object" ? Object.values(src.pins_by_market) : [];
const pins = all.find((x) => x && String(x.market_id) === market);
if (!pins) fail("market " + market + " is absent from the feed of source " + sid);
console.log("market " + market + ": source " + sid + " (" + clean(ent.name || "?") + ", " + clean(ent.place || "?") + ")");
const l = src.latest;
if (l === null || l === undefined) {
  console.log("snow so far: no reading yet (reason: " + clean(src.last_error_kind || "none recorded") +
    "; last checked " + clean(src.last_checked_at || "never") + ")");
} else {
  const total = pins.total_mm_reported;
  console.log("snow so far (reported): " + (total === null || total === undefined ? "not summed yet" : clean(total) + " mm"));
  console.log("latest reading: " + clean(l.mm) + " mm (" + clean(l.value_text) + ", " + clean(l.period) + ") for " + clean(l.day));
  const stamp = typeof l.stamp_as_printed === "string" && l.stamp_as_printed !== "" ? l.stamp_as_printed : "none";
  console.log("page stamp: " + clean(stamp) + " (" + clean(l.stamp_utc || "none") + "), fetched " + clean(l.fetched_at));
}
'

# The station feed file of one bookmark (docs/oracle.md §21.7): the latest value or why there is none; fails on a
# missing, malformed or stale (> 2 x its schedule) file. One open without following links, regular file only.
VERIFY_STATION_JS='
const fs = require("node:fs");
const [feed, opt, id] = process.argv.slice(1);
const fail = (m) => { console.error("verify: " + m); process.exit(1); };
const load = (p, what) => {
  let fd;
  try { fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (e) {
    if (e.code === "ENOENT") fail(what + " is missing (" + p + ")");
    if (e.code === "ELOOP") fail(what + " is a symlink (" + p + ")");
    if (e.code === "EACCES" || e.code === "EPERM") fail(what + " exists but is not readable by " + require("node:os").userInfo().username + "; the recorder should write 0644 (" + p + ")");
    fail(what + " cannot be opened (" + (e.code || "error") + ", " + p + ")");
  }
  let t;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) fail(what + " is not a regular file (" + p + ")");
    if (st.size > 65536) fail(what + " is larger than 64 KiB (" + p + ")");
    const buf = Buffer.alloc(st.size);
    let n = 0;
    while (n < st.size) { const r = fs.readSync(fd, buf, n, st.size - n, n); if (r === 0) break; n += r; }
    t = buf.subarray(0, n).toString("utf8");
  } catch { fail(what + " is unreadable (" + p + ")"); }
  finally { fs.closeSync(fd); }
  try { return JSON.parse(t); } catch { fail(what + " is not valid JSON"); }
};
const clean = (v) => String(v === undefined || v === null ? "?" : v).replace(/[\p{Cc}\p{Cf}]/gu, "?").slice(0, 40);
const s = load(feed + "/stations/" + id + ".json", "the station file " + id + ".json");
if (s === null || typeof s !== "object" || s.display_only !== true || s.bookmark_id !== Number(id)) fail("the station file is not a display-only file of bookmark " + id);
if (s.label !== "unverified station, display only" && s.label !== "settlement station, display copy") fail("the station file has no fixed label");
const gen = Date.parse(s.generated_at);
if (!Number.isFinite(gen)) fail("the station file has no valid generated_at");
// the limit is twice the format schedule (every_min; else two days), read from the release
let limitMin = 2 * 1440;
const fmtName = String(s.format).replace(/@.*$/, "");
if (/^[a-z][a-z0-9-]{1,30}$/.test(fmtName)) {
  try {
    const y = fs.readFileSync(opt + "/oracle/station-formats/" + fmtName + ".yaml", "utf8");
    const m = /^[ \t]*every_min:[ \t]*([0-9]+)/m.exec(y);
    if (m) limitMin = 2 * Number(m[1]);
  } catch { /* the format file is not readable: the two-day default */ }
}
const age = (Date.now() - gen) / 60000;
if (age > limitMin) fail("the station file is stale (" + Math.round(age) + " min old, limit " + limitMin + ")");
console.log("station " + id + ": " + clean(s.name) + " (" + clean(s.resort) + ", " + clean(s.label) + ")");
const d = s.depth;
const n = s.new_snow;
if (d) console.log("depth: " + clean(d.mm) + " mm (" + clean(d.text) + ") read " + clean(d.at_utc) + ", fetched " + clean(d.fetched_at) + ", 24 h ago " + clean(d.mm_24h_ago === null ? "none" : d.mm_24h_ago + " mm"));
else if (n) console.log("new snow: " + clean(n.mm) + " mm (" + clean(n.text) + ", " + clean(n.period) + ") for " + clean(n.day) + ", fetched " + clean(n.fetched_at));
else console.log("no reading yet (reason: " + clean(s.last_error_kind || "none recorded") + "; last checked " + clean(s.last_checked_at || "never") + ")");
'

cmd_verify() {
  command -v node > /dev/null || die "node is not on PATH, nothing done"
  [ -d "$FEED" ] || die "the feed directory $FEED_REAL does not exist"
  if [ -n "$STATION" ]; then
    node -e "$VERIFY_STATION_JS" "$FEED" "$OPT" "$STATION"
    return
  fi
  node -e "$VERIFY_JS" "$FEED" "$RECORDS" "$MARKET"
}

# ---------------------------------------------------------------- status / stop

# warn_size <label> <dir> <limit bytes> <limit text>
warn_size() {
  local out bytes
  sudo test -d "$2" || return 0
  out="$(sudo du -sb "$2")" || {
    echo "$ME: cannot measure $1 ($2)"
    return 0
  }
  bytes="${out%%[[:space:]]*}"
  [[ $bytes =~ ^[0-9]+$ ]] || return 0
  if [ "$bytes" -gt "$3" ]; then
    echo "$ME: WARNING: the $1 is $((bytes / 1048576)) MiB, over $4 (look at what grows there)"
  fi
}

cmd_status() {
  local m
  sudo systemctl --no-pager --lines=0 status "$UNIT_NAME" || true
  echo "--- recent logs"
  { sudo journalctl --no-pager -n 15 -u pow-display-recorder || true; } || true
  echo "--- feed ($FEED_REAL)"
  if [ -f "$FEED/index.json" ]; then
    m="$(stat -c %Y "$FEED/index.json")" || die "cannot stat index.json"
    echo "index.json is $((($(date +%s) - m) / 60)) min old"
  else
    echo "no index.json yet"
  fi
  echo "--- sizes"
  warn_size "state directory $STATE_REAL" "$SYS$STATE_REAL" 2147483648 "2 GiB"
  warn_size "feed directory $FEED_REAL" "$FEED" 67108864 "64 MiB"
}

cmd_stop() {
  sudo systemctl stop "$UNIT_NAME"
  echo "$ME: $UNIT_NAME stopped (release, unit, records and feed stay)"
}

case "$CMD" in
  check) cmd_check ;;
  install) cmd_install ;;
  sync-records)
    command -v node > /dev/null || die "node is not on PATH, nothing done"
    sync_records
    ;;
  sync-stations)
    command -v node > /dev/null || die "node is not on PATH, nothing done"
    cmd_sync_stations
    ;;
  verify) cmd_verify ;;
  status) cmd_status ;;
  stop) cmd_stop ;;
esac
