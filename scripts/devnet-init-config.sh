#!/usr/bin/env bash
# One-time init_config on devnet: fees 2% (25% to treasury), 2-of-3 oracle signers,
# 12h challenge window, 5 powUSD dispute bond.
# shellcheck source=devnet/lib.sh
. "$(dirname "$0")/devnet/lib.sh"

[ -n "$(cfg_get programId)" ] || { echo "devnet-init-config: deploy first" >&2; exit 1; }
[ -n "$(cfg_get powusdMint)" ] || { echo "devnet-init-config: create the mint first" >&2; exit 1; }

for i in 1 2 3; do new_key "keys/oracle-$i.json"; done
SIGNERS="$(for i in 1 2 3; do solana-keygen pubkey "keys/oracle-$i.json"; done | paste -sd, -)"

(cd scripts/devnet && [ -d node_modules ] || npm ci --silent --no-audit --no-fund)
node scripts/devnet/init-config.mjs \
  --program "$(cfg_get programId)" \
  --mint "$(cfg_get powusdMint)" \
  --signers "$SIGNERS" \
  --wallet "$WALLET"

cfg_set oracleSigners "$SIGNERS"
cfg_set oracleThreshold 2
echo "devnet-init-config: done"
