#!/usr/bin/env bash
# Download the Metaplex Token Metadata program binary used by the LiteSVM tests (SPEC §7.6).
# Read-only: it fetches the public program from devnet, signs nothing and needs no key.
# The binary is committed under programs/pow_markets/tests/fixtures/; re-run this only to refresh it,
# then update EXPECTED_SHA256 below after checking the change.
set -euo pipefail
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"

cd "$(dirname "$0")/.."
PROGRAM_ID="metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"
OUT="programs/pow_markets/tests/fixtures/mpl_token_metadata.so"
EXPECTED_SHA256="bb0842f6d5740eabe8f9fb3b723b9ecd89cadf9f48ef9ad6a9dc6cfa8a9658e4"

mkdir -p "$(dirname "$OUT")"
TMP="$(mktemp "${OUT}.XXXXXX")"
trap 'rm -f "$TMP"' EXIT
solana program dump --url https://api.devnet.solana.com "$PROGRAM_ID" "$TMP"
GOT="$(sha256sum "$TMP" | cut -d' ' -f1)"
if [ "$GOT" != "$EXPECTED_SHA256" ]; then
  # The committed fixture is left untouched; the new dump stays only in the temp file (removed on exit).
  echo "fetch-metaplex-fixture: sha256 changed ($GOT); Metaplex was upgraded on devnet." >&2
  echo "The fixture was NOT replaced. To adopt the new binary, update EXPECTED_SHA256 here and in the" >&2
  echo "tests (common.rs), re-run this script, and re-run the tests." >&2
  exit 1
fi
mv "$TMP" "$OUT"
trap - EXIT
echo "fetch-metaplex-fixture: ok ($OUT, sha256 $GOT)"
