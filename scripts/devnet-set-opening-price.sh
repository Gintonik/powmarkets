#!/usr/bin/env bash
# Manual-settlement admin tool `set-opening-price` on devnet (docs/oracle.md §18.8a).
# A person always types `yes` at the prompt, so `--yes` is refused here (exit 2). A relative --admin-key
# is made absolute from the caller's directory before this script changes to the repo root (lib.sh does
# the cd). --admin-key is required (the tool refuses without it), as for create-market.
# Build first: cd services && npm ci && cd ../oracle && npm ci && npm run build
# shellcheck source=devnet/lib.sh
set -euo pipefail

args=()
prev=""
for arg in "$@"; do
  if [ "$arg" = "--yes" ]; then
    echo "devnet-set-opening-price: --yes is not allowed on devnet; type yes at the prompt" >&2
    exit 2
  fi
  case "$prev" in
    --admin-key)
      case "$arg" in
        /*) ;;
        *) arg="$PWD/$arg" ;;
      esac
      ;;
  esac
  args+=("$arg")
  prev="$arg"
done

. "$(dirname "$0")/devnet/lib.sh"

[ -d oracle/dist ] || {
  echo "devnet-set-opening-price: oracle/dist is missing; run: cd services && npm ci && cd ../oracle && npm ci && npm run build" >&2
  exit 2
}

exec node oracle/dist/oracle/src/admin/set-opening-price.js \
  --config config/devnet.json \
  --idl target/idl/pow_markets.json \
  --records-dir admin-records/devnet \
  ${args[@]+"${args[@]}"}
