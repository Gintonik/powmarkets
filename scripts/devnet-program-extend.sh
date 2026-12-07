#!/usr/bin/env bash
# Before a program upgrade on devnet: back up the live binary, show the space, and extend ProgramData
# when the new build does not fit. Operator only, after approval.
# Usage: scripts/devnet-program-extend.sh [extra_bytes]
#   Without extra_bytes it only backs up and reports; it extends by extra_bytes when given.
# shellcheck source=devnet/lib.sh
. "$(dirname "$0")/devnet/lib.sh"

PID="$(cfg_get programId)"
[ -n "$PID" ] || { echo "devnet-program-extend: programId missing in $CFG" >&2; exit 1; }
SO="target/deploy/pow_markets.so"
[ -f "$SO" ] || { echo "devnet-program-extend: $SO missing; run scripts/build-program.sh first" >&2; exit 1; }

mkdir -p backups
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP="backups/pow_markets-$PID-$STAMP.so"
solana program dump "$PID" "$BACKUP" --url "$RPC_URL"
echo "devnet-program-extend: live binary backed up to $BACKUP ($(stat -c %s "$BACKUP") bytes, sha256 $(sha256sum "$BACKUP" | cut -d' ' -f1))"

PDATA="$(curl -s -X POST -H 'Content-Type: application/json' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"getAccountInfo\",\"params\":[\"$PID\",{\"encoding\":\"jsonParsed\"}]}" "$RPC_URL" |
  python3 -c 'import sys,json; print(json.load(sys.stdin)["result"]["value"]["data"]["parsed"]["info"]["programData"])')"
SPACE="$(curl -s -X POST -H 'Content-Type: application/json' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"getAccountInfo\",\"params\":[\"$PDATA\",{\"encoding\":\"base64\",\"dataSlice\":{\"offset\":0,\"length\":0}}]}" "$RPC_URL" |
  python3 -c 'import sys,json; print(json.load(sys.stdin)["result"]["value"]["space"])')"
HAVE=$((SPACE - 45))
NEED="$(stat -c %s "$SO")"
echo "devnet-program-extend: ProgramData $PDATA holds $HAVE program bytes; new build is $NEED bytes"

if [ "$NEED" -le "$HAVE" ]; then
  echo "devnet-program-extend: fits, no extend needed"
  exit 0
fi
MIN=$((NEED - HAVE))
EXTRA="${1:-}"
if [ -z "$EXTRA" ]; then
  echo "devnet-program-extend: needs at least $MIN more bytes; re-run with an extra_bytes argument >= $MIN" >&2
  exit 3
fi
case "$EXTRA" in *[!0-9]*) echo "devnet-program-extend: extra_bytes must be a number" >&2; exit 2 ;; esac
[ "$EXTRA" -ge "$MIN" ] || { echo "devnet-program-extend: $EXTRA < $MIN needed" >&2; exit 2; }

solana program extend "$PID" "$EXTRA" --keypair "$WALLET" --url "$RPC_URL"
solana program show "$PID" --url "$RPC_URL" --keypair "$WALLET"
echo "devnet-program-extend: done, extended by $EXTRA bytes"
