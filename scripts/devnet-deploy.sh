#!/usr/bin/env bash
# Deploy (or upgrade) the pow_markets program to devnet. Operator only, after approval.
# shellcheck source=devnet/lib.sh
. "$(dirname "$0")/devnet/lib.sh"

PID="$(solana-keygen pubkey "$PROGRAM_KP")"
grep -q "declare_id!(\"$PID\")" programs/pow_markets/src/lib.rs ||
  { echo "devnet-deploy: declare_id does not match $PROGRAM_KP" >&2; exit 1; }

# SBPFv3 only: devnet refuses v0/v1/v2 deploys since SIMD-0500 (scripts/build-program.sh checks the flag).
scripts/build-program.sh

# The default CLI (3.1.10) cannot parse an SBPFv3 ELF, so the deploy uses the pinned Agave 4.4.2 CLI from
# its own folder (scripts/install-agave-cli.sh); every other tool keeps the default CLI.
DEPLOY_CLI_VERSION="4.4.2"
DEPLOY_SOLANA="$HOME/.local/share/solana/agave-v$DEPLOY_CLI_VERSION/solana-release/bin/solana"
[ -x "$DEPLOY_SOLANA" ] ||
  { echo "devnet-deploy: $DEPLOY_SOLANA missing; run scripts/install-agave-cli.sh" >&2; exit 1; }
"$DEPLOY_SOLANA" --version | grep -q "^solana-cli $DEPLOY_CLI_VERSION " ||
  { echo "devnet-deploy: $DEPLOY_SOLANA is not solana-cli $DEPLOY_CLI_VERSION" >&2; exit 1; }

"$DEPLOY_SOLANA" program deploy target/deploy/pow_markets.so \
  --program-id "$PROGRAM_KP" \
  --keypair "$WALLET" \
  --upgrade-authority "$WALLET" \
  --url "$RPC_URL" \
  --use-rpc
"$DEPLOY_SOLANA" program show "$PID" --url "$RPC_URL" --keypair "$WALLET"

cfg_set programId "$PID"
cfg_set admin "$(solana-keygen pubkey "$WALLET")"
echo "devnet-deploy: done, program $PID"
