#!/usr/bin/env bash
# One-time toolchain setup inside WSL2 Ubuntu for pow.markets.
# Installs: build deps, Rust, Solana CLI (Agave), Anchor (via avm), Node + Yarn,
# using the official Solana quick installer (solana.com/docs/intro/installation).
set -euo pipefail

echo "==> apt build dependencies"
sudo apt-get update -y
sudo apt-get install -y build-essential pkg-config libssl-dev libudev-dev curl git

echo "==> Solana quick installer (Rust, Solana CLI, Anchor, Node, Yarn)"
curl --proto '=https' --tlsv1.2 -sSfL https://solana-install.solana.workers.dev | bash

# Make the tools available in this shell
export PATH="$HOME/.local/share/solana/install/active_release/bin:$HOME/.cargo/bin:$HOME/.avm/bin:$PATH"
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh"

echo "==> Pin Anchor to the version in Anchor.toml"
ANCHOR_VER="$(grep -Po '(?<=anchor_version = ")[^"]+' "$(dirname "$0")/../Anchor.toml" || echo 0.31.1)"
avm install "$ANCHOR_VER" || true
avm use "$ANCHOR_VER"

echo "==> Localnet config + throwaway dev wallet (never fund on mainnet)"
solana config set --url localhost
REPO="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$REPO/keys"
[ -f "$REPO/keys/dev-wallet.json" ] || solana-keygen new --no-bip39-passphrase --silent -o "$REPO/keys/dev-wallet.json"

echo "==> Versions"
rustc --version; cargo --version; solana --version; anchor --version; node --version; yarn --version
echo "Done. Open a new shell (or 'source ~/.bashrc') so PATH changes stick."
