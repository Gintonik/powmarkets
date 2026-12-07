#!/usr/bin/env bash
# Manual-settlement admin tool `create-market` on devnet (docs/oracle.md §18.3, §18.4).
# A person always types `yes` at the prompt, so `--yes` is refused here (exit 2). Relative values of
# --evidence, --oracle-key, --fee-payer and --admin-key are made absolute from the caller's directory
# before this script changes to the repo root (lib.sh does the cd).
# Build first: cd services && npm ci && cd ../oracle && npm ci && npm run build
# shellcheck source=devnet/lib.sh
set -euo pipefail

args=()
prev=""
have_tokens_dir=0
for arg in "$@"; do
  if [ "$arg" = "--yes" ]; then
    echo "devnet-create-market: --yes is not allowed on devnet; type yes at the prompt" >&2
    exit 2
  fi
  [ "$arg" = "--tokens-dir" ] && have_tokens_dir=1
  case "$prev" in
    --evidence | --oracle-key | --fee-payer | --admin-key | --tokens-dir)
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
  echo "devnet-create-market: oracle/dist is missing; run: cd services && npm ci && cd ../oracle && npm ci && npm run build" >&2
  exit 2
}

# SPEC §7.6: the token-label JSON files go to the web app's folder unless the caller chose another
extra=()
[ "$have_tokens_dir" = 1 ] || extra+=(--tokens-dir "$REPO/app/public/brand/tokens")

exec node oracle/dist/oracle/src/admin/create-market.js \
  --config config/devnet.json \
  --idl target/idl/pow_markets.json \
  --records-dir admin-records/devnet \
  --admin-key "$WALLET" \
  ${extra[@]+"${extra[@]}"} \
  ${args[@]+"${args[@]}"}
