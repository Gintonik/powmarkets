#!/usr/bin/env bash
# Get a program update ready for the upgrade authority's wallet to approve (security finding H1:
# the upgrade authority is a wallet, not a key on the server).
#
#   scripts/prepare-upgrade.sh <program.so> [program-id]
#
# Writes the .so into a new buffer (the dev wallet pays its rent; the approve sends that rent to the approving
# wallet), hands the buffer to the program's current upgrade authority, checks the buffer on chain byte for byte,
# and prints the /approve-update/ link with the program id and buffer address (nothing secret). The program id
# defaults to config/devnet.json's. Nothing is upgraded here: only the authority's wallet can do that, on the page.
# Anyone can hand a buffer to the authority, so the SHA-256 printed here (and the buffer address) is what the
# approver checks against the page and the explorer; ideally from a build checked on another machine (audit,
# 2026-12-07: a compromised server could show a matching hash for its own buffer).
# shellcheck source=devnet/lib.sh
. "$(dirname "$0")/devnet/lib.sh"

SO="${1:-}"
[ -n "$SO" ] && [ -f "$SO" ] || { echo "usage: scripts/prepare-upgrade.sh <program.so> [program-id]" >&2; exit 2; }
PID="${2:-$(cfg_get programId)}"
[ -n "$PID" ] || { echo "prepare-upgrade: no program id (config/devnet.json has none)" >&2; exit 2; }
SITE="${APPROVE_SITE:-https://pow.markets}"

# The pinned Agave CLI reads SBPFv3 binaries (scripts/install-agave-cli.sh); the default 3.1.10 can't.
DEPLOY_SOLANA="$HOME/.local/share/solana/agave-v4.4.2/solana-release/bin/solana"
[ -x "$DEPLOY_SOLANA" ] || { echo "prepare-upgrade: $DEPLOY_SOLANA missing; run scripts/install-agave-cli.sh" >&2; exit 1; }
sol() { "$DEPLOY_SOLANA" "$@" --url "$RPC_URL" --keypair "$WALLET"; }
json() { python3 -c 'import sys,json; d=json.load(sys.stdin); print(d.get(sys.argv[1]) or "")' "$1"; }

SIZE="$(stat -c %s "$SO")"
SHA="$(sha256sum "$SO" | cut -d' ' -f1)"
READELF="$HOME/.cache/solana/v1.57/platform-tools/llvm/bin/llvm-readelf"
if [ -x "$READELF" ]; then
  FLAGS="$("$READELF" -h "$SO" | awk '/Flags:/ {print $2}')"
  [ "$FLAGS" = "0x3" ] || { echo "prepare-upgrade: $SO has ELF flags '$FLAGS', expected 0x3 (SBPFv3); devnet refuses it" >&2; exit 1; }
fi

# The program: upgradeable, with an authority, and room for the new code.
SHOW="$(sol program show "$PID" --output json)"
AUTH="$(printf '%s' "$SHOW" | json authority)"
ROOM="$(printf '%s' "$SHOW" | json dataLen)"
case "$AUTH" in
  ""|none|None) echo "prepare-upgrade: $PID has no upgrade authority; it can't be updated" >&2; exit 1 ;;
esac
[ -n "$ROOM" ] && [ "$SIZE" -le "$ROOM" ] ||
  { echo "prepare-upgrade: $SO is $SIZE bytes, the program has room for ${ROOM:-?}; extend it first (devnet-program-extend.sh)" >&2; exit 1; }

# The dev wallet pays the buffer's rent until the approve hands it to the authority.
PAYER="$(solana-keygen pubkey "$WALLET")"
NEED="$(sol rent $((SIZE + 37)) --lamports --output json | json rentExemptMinimumLamports)"
HAVE="$(sol balance "$PAYER" --lamports | awk '{print $1}')"
[ "$HAVE" -gt $((NEED + 50000000)) ] ||
  { echo "prepare-upgrade: $PAYER has $HAVE lamports; the buffer needs $NEED plus fees" >&2; exit 1; }

# A fresh buffer address; its keypair is only needed to create the account and is deleted afterwards.
WORK="$(mktemp -d)"
trap 'rm -f -- "${WORK:?}/buffer.json" "${WORK:?}/check.so"; rmdir -- "${WORK:?}"' EXIT
solana-keygen new --no-bip39-passphrase --silent --force -o "$WORK/buffer.json" > /dev/null
BUF="$(solana-keygen pubkey "$WORK/buffer.json")"

echo "prepare-upgrade: writing $SO ($SIZE bytes) into buffer $BUF"
sol program write-buffer "$SO" --buffer "$WORK/buffer.json" --use-rpc > /dev/null ||
  { echo "prepare-upgrade: write-buffer failed; reclaim the half-written buffer's rent with: solana program close --buffers" >&2; exit 1; }

# Hand the buffer to the program's upgrade authority: from here on only that wallet can use, change or close it.
if [ "$AUTH" != "$PAYER" ]; then
  sol program set-buffer-authority "$BUF" --new-buffer-authority "$AUTH" > /dev/null
fi

# Check what is on chain: the authority, and the code byte for byte.
BAUTH="$(sol program show "$BUF" --output json | json authority)"
[ "$BAUTH" = "$AUTH" ] || { echo "prepare-upgrade: buffer $BUF has authority '$BAUTH', expected $AUTH; do not approve it" >&2; exit 1; }
sol program dump "$BUF" "$WORK/check.so" > /dev/null
[ "$(sha256sum "$WORK/check.so" | cut -d' ' -f1)" = "$SHA" ] ||
  { echo "prepare-upgrade: buffer $BUF does not hold $SO byte for byte; do not approve it (only $AUTH can close it)" >&2; exit 1; }

echo
echo "Program:   $PID"
echo "Authority: $AUTH"
echo "Buffer:    $BUF"
echo "Size:      $SIZE bytes"
echo "SHA-256:   $SHA"
[ "$AUTH" = "$PAYER" ] && echo "Note: the authority is still the dev wallet on this server; the page will ask for that wallet."
echo
echo "Approve it here (the authority's wallet signs):"
echo "  $SITE/approve-update/?program=$PID&buffer=$BUF"
