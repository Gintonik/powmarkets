#!/usr/bin/env bash
# Token-label admin tool `token-labels` on devnet (SPEC §7.6): wallet names and pictures for the
# market tokens (YES, NO, LP) and for powUSD.
#   scripts/devnet-token-metadata.sh market --id 0,1,2           label (or relabel) those markets
#   scripts/devnet-token-metadata.sh market --id 0,1,2 --json-only   only write the JSON files (no key, no send)
#   scripts/devnet-token-metadata.sh powusd                      create or update the powUSD label
#   scripts/devnet-token-metadata.sh powusd --json-only          only write powusd.json (no key, no send)
# A person always types `yes` at the prompt, so `--yes` is refused here (exit 2). Relative values of
# --admin-key, --mint-authority-key and --out-dir are made absolute from the caller's directory before
# this script changes to the repo root (lib.sh does the cd). The admin wallet ($WALLET) pays the fee and
# the rent; for powusd the powUSD mint-authority key (the file keys/powusd-mint-authority.json unless
# --mint-authority-key is given) signs as mint and update authority.
# Build first: cd services && npm ci && cd ../oracle && npm ci && npm run build
# shellcheck source=devnet/lib.sh
set -euo pipefail

sub="${1:-}"
case "$sub" in
  market | powusd) shift ;;
  *)
    echo "usage: devnet-token-metadata.sh powusd | market --id N[,N...] [--json-only] [--dry-run]" >&2
    exit 2
    ;;
esac

args=()
prev=""
have_admin_key=0
have_mint_key=0
have_out_dir=0
json_only=0
for arg in "$@"; do
  if [ "$arg" = "--yes" ]; then
    echo "devnet-token-metadata: --yes is not allowed on devnet; type yes at the prompt" >&2
    exit 2
  fi
  [ "$arg" = "--admin-key" ] && have_admin_key=1
  [ "$arg" = "--mint-authority-key" ] && have_mint_key=1
  [ "$arg" = "--json-only" ] && json_only=1
  [ "$arg" = "--out-dir" ] && have_out_dir=1
  case "$prev" in
    --admin-key | --mint-authority-key | --out-dir)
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
  echo "devnet-token-metadata: oracle/dist is missing; run: cd services && npm ci && cd ../oracle && npm ci && npm run build" >&2
  exit 2
}

# --json-only opens no key at all, so no key flag is added for it. The JSON folder is the web app's
# unless the caller chose another with --out-dir.
extra=()
[ "$have_out_dir" = 1 ] || extra+=(--out-dir "$REPO/app/public/brand/tokens")
if [ "$json_only" = 0 ]; then
  [ "$have_admin_key" = 1 ] || extra+=(--admin-key "$REPO/$WALLET")
  if [ "$sub" = powusd ] && [ "$have_mint_key" = 0 ]; then
    extra+=(--mint-authority-key "$REPO/keys/powusd-mint-authority.json")
  fi
fi

exec node oracle/dist/oracle/src/admin/token-labels.js "$sub" \
  --config config/devnet.json \
  --idl target/idl/pow_markets.json \
  --records-dir admin-records/devnet \
  ${extra[@]+"${extra[@]}"} \
  ${args[@]+"${args[@]}"}
