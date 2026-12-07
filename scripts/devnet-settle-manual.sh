#!/usr/bin/env bash
# Manual-settlement admin tool `settle-manual` on devnet (docs/oracle.md §18.3, §18.5).
# A person always types `yes` at the prompt, so `--yes` is refused here (exit 2). The operator names
# both oracle keys and the fee payer; the wrapper passes no key. Relative values of --evidence,
# --oracle-key, --fee-payer and --admin-key are made absolute from the caller's directory before
# this script changes to the repo root (lib.sh does the cd).
# Build first: cd services && npm ci && cd ../oracle && npm ci && npm run build
# shellcheck source=devnet/lib.sh
set -euo pipefail

args=()
prev=""
for arg in "$@"; do
  if [ "$arg" = "--yes" ]; then
    echo "devnet-settle-manual: --yes is not allowed on devnet; type yes at the prompt" >&2
    exit 2
  fi
  case "$prev" in
    --evidence | --oracle-key | --fee-payer | --admin-key)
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
  echo "devnet-settle-manual: oracle/dist is missing; run: cd services && npm ci && cd ../oracle && npm ci && npm run build" >&2
  exit 2
}

exec node oracle/dist/oracle/src/admin/settle-manual.js \
  --config config/devnet.json \
  --idl target/idl/pow_markets.json \
  --records-dir admin-records/devnet \
  ${args[@]+"${args[@]}"}
