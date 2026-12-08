#!/usr/bin/env bash
# Admin tool `set-dispute-bond` on devnet: changes the dispute bond (USDC base units, 6 decimals) that NEW markets
# copy at creation (existing markets keep theirs).
#   scripts/devnet-set-dispute-bond.sh --amount 50000000 --dry-run    look only: nothing sent, no key opened
#   scripts/devnet-set-dispute-bond.sh --amount 50000000              the real change (type yes at the prompt)
# It shares a lock with create-market (never run both at once; a held lock makes this refuse). A person
# always types `yes`, so `--yes` is refused here (exit 2). The admin wallet ($WALLET) is used unless
# --admin-key is given; a relative --admin-key is made absolute from the caller's directory before
# lib.sh changes to the repo root.
# Build first: cd services && npm ci && cd ../oracle && npm ci && npm run build
# shellcheck source=devnet/lib.sh
set -euo pipefail

args=()
prev=""
have_admin_key=0
for arg in "$@"; do
  if [ "$arg" = "--yes" ]; then
    echo "devnet-set-dispute-bond: --yes is not allowed on devnet; type yes at the prompt" >&2
    exit 2
  fi
  [ "$arg" = "--admin-key" ] && have_admin_key=1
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
  echo "devnet-set-dispute-bond: oracle/dist is missing; run: cd services && npm ci && cd ../oracle && npm ci && npm run build" >&2
  exit 2
}

extra=()
[ "$have_admin_key" = 1 ] || extra+=(--admin-key "$REPO/$WALLET")

exec node oracle/dist/oracle/src/admin/set-dispute-bond.js \
  --config config/devnet.json \
  --idl target/idl/pow_markets.json \
  --records-dir admin-records/devnet \
  ${extra[@]+"${extra[@]}"} \
  ${args[@]+"${args[@]}"}
