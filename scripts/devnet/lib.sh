# Shared guard for every scripts/devnet-*.sh. Sourced, never run directly.
# Refuses to do anything unless the RPC in .env really is Solana devnet.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO"
export PATH="$HOME/.local/share/solana/install/active_release/bin:$HOME/.cargo/bin:$HOME/.avm/bin:$PATH"
# shellcheck disable=SC1091
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh"

[ -f .env ] || { echo "devnet: .env missing (needs RPC_URL)" >&2; exit 1; }
set -a
# shellcheck disable=SC1091
. ./.env
set +a

case "${RPC_URL:-}" in
  https://devnet.helius-rpc.com/*|https://api.devnet.solana.com|https://api.devnet.solana.com/*) ;;
  *) echo "devnet: RPC_URL is not a devnet URL, refusing" >&2; exit 1 ;;
esac

DEVNET_GENESIS="EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"
GENESIS="$(curl -s -X POST -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getGenesisHash"}' "$RPC_URL" |
  python3 -c 'import sys,json; print(json.load(sys.stdin).get("result",""))')"
[ "$GENESIS" = "$DEVNET_GENESIS" ] || { echo "devnet: cluster genesis is not devnet, refusing" >&2; exit 1; }

WALLET="keys/dev-wallet.json"            # deployer, upgrade authority and admin
PROGRAM_KP="target/deploy/pow_markets-keypair.json"
CFG="config/devnet.json"                  # public addresses only, committed
mkdir -p config keys
chmod 700 keys
[ -f "$CFG" ] || echo '{}' > "$CFG"

cfg_get() { python3 -c 'import sys,json; print(json.load(open(sys.argv[1])).get(sys.argv[2],""))' "$CFG" "$1"; }
cfg_set() {
  python3 - "$CFG" "$1" "$2" <<'PY'
import sys, json
p, k, v = sys.argv[1:]
d = json.load(open(p))
d[k] = v
json.dump(d, open(p, "w"), indent=2, sort_keys=True)
open(p, "a").write("\n")
PY
}
new_key() { [ -f "$1" ] || { solana-keygen new --no-bip39-passphrase --silent -o "$1"; chmod 600 "$1"; }; }

cfg_set cluster devnet
