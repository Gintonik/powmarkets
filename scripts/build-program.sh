#!/usr/bin/env bash
# Build the pow_markets program the way it is deployed: SBPFv3.
# Since SIMD-0500 (devnet slot 528,768,000) the loader refuses to deploy or upgrade SBPF v0/v1/v2 binaries
# ("Detected sbpf_version required by the executable which are not enabled"). Anchor CLI 1.1.2's
# `anchor build` still emits v0, so this script runs it for the IDL and types, then rebuilds the program
# with platform-tools v1.57 for --arch v3 and refuses to finish unless the ELF says SBPFv3 (flags 0x3).
# The LiteSVM tests load target/deploy/pow_markets.so and check the same flag, so they test this binary.
# Local only: builds, signs nothing, sends nothing.
set -euo pipefail
export PATH="$HOME/.local/share/solana/install/active_release/bin:$HOME/.cargo/bin:$HOME/.avm/bin:$PATH"
cd "$(dirname "$0")/.."

TOOLS="v1.57"
SO="target/deploy/pow_markets.so"

anchor build
cargo build-sbf --tools-version "$TOOLS" --arch v3

READELF="$HOME/.cache/solana/$TOOLS/platform-tools/llvm/bin/llvm-readelf"
FLAGS="$("$READELF" -h "$SO" | awk '/Flags:/ {print $2}')"
if [ "$FLAGS" != "0x3" ]; then
  echo "build-program: $SO has ELF flags '$FLAGS', expected 0x3 (SBPFv3); not deployable on devnet" >&2
  exit 1
fi
echo "build-program: $SO is SBPFv3, $(stat -c %s "$SO") bytes, sha256 $(sha256sum "$SO" | cut -d' ' -f1)"
