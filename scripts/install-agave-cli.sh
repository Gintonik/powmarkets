#!/usr/bin/env bash
# Install the pinned Agave (Solana) CLI used ONLY by scripts/devnet-deploy.sh, into its own folder.
# Why: since SIMD-0500 devnet accepts only SBPFv3 programs, and the default CLI (3.1.10, active_release)
# cannot parse an SBPFv3 ELF ("invalid file header"). This does NOT touch active_release; every other
# tool keeps using the default CLI. Downloads from the official release site and checks the sha256 that
# Anza publishes on the GitHub release before unpacking. Signs and sends nothing.
set -euo pipefail

VERSION="v4.4.2"
SHA256="165d29fa81f8a0bce57c647124e38b3e0f1a03fedbb29c2d197df1a780467b1b"
URL="https://release.anza.xyz/$VERSION/solana-release-x86_64-unknown-linux-gnu.tar.bz2"
DEST="$HOME/.local/share/solana/agave-$VERSION"
BIN="$DEST/solana-release/bin/solana"

if [ -x "$BIN" ] && "$BIN" --version | grep -q "solana-cli ${VERSION#v} "; then
  echo "install-agave-cli: $("$BIN" --version) already at $BIN"
  exit 0
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
curl -sSfL -o "$TMP/release.tar.bz2" "$URL"
GOT="$(sha256sum "$TMP/release.tar.bz2" | cut -d' ' -f1)"
if [ "$GOT" != "$SHA256" ]; then
  echo "install-agave-cli: sha256 mismatch for $URL (got $GOT, expected $SHA256); nothing installed" >&2
  exit 1
fi
mkdir -p "$DEST"
tar -xjf "$TMP/release.tar.bz2" -C "$DEST"
echo "install-agave-cli: installed $("$BIN" --version) at $BIN"
