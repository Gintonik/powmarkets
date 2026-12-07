#!/usr/bin/env bash
# Create the powUSD test-dollar mint on devnet: 6 decimals, NO freeze authority.
# The mint authority is a separate key so the faucet never holds the admin key.
# shellcheck source=devnet/lib.sh
. "$(dirname "$0")/devnet/lib.sh"

if [ -n "$(cfg_get powusdMint)" ]; then
  echo "devnet-create-mint: powUSD already exists at $(cfg_get powusdMint), nothing to do"
  exit 0
fi

new_key keys/powusd-mint-authority.json
new_key keys/powusd-mint.json
AUTH="$(solana-keygen pubkey keys/powusd-mint-authority.json)"
MINT="$(solana-keygen pubkey keys/powusd-mint.json)"

spl-token create-token keys/powusd-mint.json \
  --decimals 6 \
  --mint-authority "$AUTH" \
  --fee-payer "$WALLET" \
  --url "$RPC_URL"

# Hard check: no freeze authority, 6 decimals, right mint authority.
spl-token display "$MINT" --url "$RPC_URL" --output json |
  python3 -c '
import sys, json
d = json.load(sys.stdin)
assert d.get("freezeAuthority") in (None, ""), "freeze authority is set"
assert d["decimals"] == 6, "wrong decimals"
assert d["mintAuthority"] == sys.argv[1], "wrong mint authority"
print("devnet-create-mint: checks passed (no freeze, 6 decimals)")
' "$AUTH"

cfg_set powusdMint "$MINT"
cfg_set powusdMintAuthority "$AUTH"
echo "devnet-create-mint: done, powUSD $MINT"
