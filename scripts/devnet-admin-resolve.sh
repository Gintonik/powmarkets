#!/usr/bin/env bash
# Admin tool `admin-resolve` on devnet (docs/oracle.md §18.8b): the project lead's ruling on a disputed market.
# A person always types `yes` at the prompt, so `--yes` is refused here (exit 2). Relative values of
# --admin-key and --evidence are made absolute from the caller's directory before this script changes to
# the repo root (lib.sh does the cd). --admin-key is required (the tool refuses without it).
# Build first: cd services && npm ci && cd ../oracle && npm ci && npm run build
# shellcheck source=devnet/lib.sh
set -euo pipefail

args=()
prev=""
for arg in "$@"; do
  if [ "$arg" = "--yes" ]; then
    echo "devnet-admin-resolve: --yes is not allowed on devnet; type yes at the prompt" >&2
    exit 2
  fi
  case "$prev" in
    --admin-key | --evidence)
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
  echo "devnet-admin-resolve: oracle/dist is missing; run: cd services && npm ci && cd ../oracle && npm ci && npm run build" >&2
  exit 2
}

exec node oracle/dist/oracle/src/admin/admin-resolve.js \
  --config config/devnet.json \
  --idl target/idl/pow_markets.json \
  --records-dir admin-records/devnet \
  ${args[@]+"${args[@]}"}
