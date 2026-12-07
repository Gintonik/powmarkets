#!/usr/bin/env bash
# Admin tool `depth-anchors` (docs/oracle.md §20.10 phase 2): reads saved depth-station bodies (--evidence)
# and prints each anchor's readings used, the lower median and its validity, in the form `settle-manual
# --anchor` takes. No network, no keys, no chain: it does not source devnet/lib.sh (no .env, no RPC) and
# writes nothing. Relative --evidence and --sources paths are made absolute from the caller's directory
# before this script changes to the repo root.
# Build first: cd services && npm ci && cd ../oracle && npm ci && npm run build
set -euo pipefail

args=()
mode=""
for arg in "$@"; do
  case "$arg" in
    --*)
      mode=""
      case "$arg" in
        --evidence | --sources) mode="path" ;;
      esac
      args+=("$arg")
      continue
      ;;
  esac
  # every value after --evidence (one or more files) and after --sources becomes absolute
  if [ "$mode" = "path" ]; then
    case "$arg" in
      /*) ;;
      *) arg="$PWD/$arg" ;;
    esac
  fi
  args+=("$arg")
  # --sources takes one value; --evidence takes all values up to the next flag
  case "${args[${#args[@]}-2]:-}" in
    --sources) mode="" ;;
  esac
done

REPO="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO"
# shellcheck disable=SC1091
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh"

[ -d oracle/dist ] || {
  echo "devnet-depth-anchors: oracle/dist is missing; run: cd services && npm ci && cd ../oracle && npm ci && npm run build" >&2
  exit 2
}

exec node oracle/dist/oracle/src/admin/depth-anchors.js ${args[@]+"${args[@]}"}
