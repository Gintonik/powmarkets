#!/usr/bin/env bash
# Devnet helper for the off-chain services (docs/services.md §5). Run only by the operator,
# and every subcommand that changes something asks for a typed "yes" first.
#
#   check    read-only: key files, public keys, SOL balances, the devnet guard
#   keys     create keys/keeper.json and keys/faucet-wallet.json if missing (chmod 600) and record
#            their PUBLIC keys in config/devnet.json (keeper, faucetWallet)
#   fund     top up the keeper and the faucet wallet with devnet SOL from the deployer wallet
#   build    npm ci (if needed) + tsc build of services/ (no network side effects on devnet)
#
# The services run as hardened SYSTEM units (docs/services.md §5): check, install, status and stop
# of the services live in scripts/devnet-services-system.sh. The old user-unit subcommands here
# (install, start, stop, status) always refuse, so they can never start a second keeper or faucet.
#
# F15/G13: the user units are gone (services/systemd/system replaces them). These subcommands
# always refuse, before lib.sh runs (no devnet call, no config or key-directory change), so they
# can never start a second keeper or faucet next to the system units.
case "${1:-}" in
  install | start | stop | status)
    echo "devnet-services: '$1' no longer exists here: the keeper and faucet run as system services." >&2
    echo "  Use scripts/devnet-services-system.sh {check|install|status|stop} instead." >&2
    exit 1
    ;;
esac

# shellcheck source=devnet/lib.sh
. "$(dirname "$0")/devnet/lib.sh" # devnet genesis guard: refuses anything but devnet

KEEPER_KEY="keys/keeper.json"
FAUCET_KEY="keys/faucet-wallet.json"
KEEPER_TARGET_SOL="0.5"
FAUCET_TARGET_SOL="3"

confirm() {
  echo
  echo "$1"
  if [ ! -t 0 ]; then
    echo "devnet-services: not an interactive terminal, nothing done" >&2
    exit 1
  fi
  printf 'Type yes to continue: '
  local answer
  read -r answer
  [ "$answer" = "yes" ] || { echo "devnet-services: cancelled, nothing done"; exit 1; }
}

pubkey_of() { solana-keygen pubkey "$1"; }

sol_balance() { # prints the balance in SOL, or "?" if the RPC call fails (display only)
  local b
  b="$(solana balance "$1" --url "$RPC_URL" 2>/dev/null | awk '{print $1}')" || b=""
  case "$b" in
    ''|*[!0-9.]*) echo "?" ;;
    *) echo "$b" ;;
  esac
}

sol_balance_strict() { # like sol_balance, but aborts the whole command when the read fails
  local b
  b="$(sol_balance "$1")"
  [ "$b" != "?" ] || { echo "devnet-services: could not read the balance of $1, aborting" >&2; exit 1; }
  echo "$b"
}

key_report() { # name path
  if [ -f "$2" ]; then
    local mode
    mode="$(stat -c '%a' "$2")"
    echo "  $1: $2 present (mode $mode), public key $(pubkey_of "$2"), balance $(sol_balance "$(pubkey_of "$2")") SOL"
    [ "$mode" = "600" ] || [ "$mode" = "400" ] || echo "  WARNING: $2 must be chmod 600 (the services refuse looser keys)"
  else
    echo "  $1: $2 MISSING (run: scripts/devnet-services.sh keys)"
  fi
}

cmd_check() {
  echo "devnet-services check (read-only). Devnet guard passed (genesis hash is devnet)."
  key_report "keeper fee payer" "$KEEPER_KEY"
  key_report "faucet wallet   " "$FAUCET_KEY"
  key_report "mint authority  " "keys/powusd-mint-authority.json"
  echo "  config/devnet.json: faucetWallet = '$(cfg_get faucetWallet)', keeper = '$(cfg_get keeper)'"
  echo "  deployer wallet balance: $(sol_balance "$(pubkey_of "$WALLET")") SOL"
  [ -f services/keeper/dist/keeper/src/main.js ] && echo "  build: present" || echo "  build: missing (run: build)"
}

cmd_keys() {
  local need="" kp fp
  [ -f "$KEEPER_KEY" ] || need="$need $KEEPER_KEY"
  [ -f "$FAUCET_KEY" ] || need="$need $FAUCET_KEY"
  if [ -z "$need" ]; then
    kp="$(pubkey_of "$KEEPER_KEY")"
    fp="$(pubkey_of "$FAUCET_KEY")"
    if [ "$(cfg_get keeper)" = "$kp" ] && [ "$(cfg_get faucetWallet)" = "$fp" ]; then
      echo "devnet-services keys: keys exist and $CFG already records them, nothing to do"
      return 0
    fi
  fi
  confirm "This will:
  - create new devnet-only key files:${need:- (none, they exist)}
  - write the PUBLIC keys 'keeper' and 'faucetWallet' into $CFG (a file that is committed)
Existing keys are never touched."
  new_key "$KEEPER_KEY"
  new_key "$FAUCET_KEY"
  chmod 600 "$KEEPER_KEY" "$FAUCET_KEY"
  cfg_set keeper "$(pubkey_of "$KEEPER_KEY")"
  cfg_set faucetWallet "$(pubkey_of "$FAUCET_KEY")"
  echo "devnet-services keys: keeper $(cfg_get keeper), faucetWallet $(cfg_get faucetWallet) recorded in $CFG"
}

cmd_fund() {
  [ -f "$KEEPER_KEY" ] && [ -f "$FAUCET_KEY" ] || { echo "devnet-services: run 'keys' first" >&2; exit 1; }
  local kp fp kb fb
  kp="$(pubkey_of "$KEEPER_KEY")"
  fp="$(pubkey_of "$FAUCET_KEY")"
  kb="$(sol_balance_strict "$kp")"
  fb="$(sol_balance_strict "$fp")"
  local wb
  wb="$(sol_balance_strict "$(pubkey_of "$WALLET")")"
  # Amounts to send = target minus current balance (never negative).
  local ka fa
  ka="$(awk -v t="$KEEPER_TARGET_SOL" -v b="$kb" 'BEGIN{d=t-b; if (d<0.01) d=0; printf "%.4f", d}')"
  fa="$(awk -v t="$FAUCET_TARGET_SOL" -v b="$fb" 'BEGIN{d=t-b; if (d<0.01) d=0; printf "%.4f", d}')"
  echo "devnet-services fund would do (devnet SOL is free test money):"
  echo "  keeper        $kp  has $kb SOL, target $KEEPER_TARGET_SOL, would send $ka SOL"
  echo "  faucet wallet $fp  has $fb SOL, target $FAUCET_TARGET_SOL, would send $fa SOL"
  echo "  from the deployer wallet $(pubkey_of "$WALLET") ($wb SOL)"
  if [ "$ka" = "0.0000" ] && [ "$fa" = "0.0000" ]; then
    echo "devnet-services fund: both are already at target, nothing to do"
    return 0
  fi
  confirm "Send the amounts above on devnet?"
  if [ "$ka" != "0.0000" ]; then
    solana transfer "$kp" "$ka" --from "$WALLET" --fee-payer "$WALLET" --url "$RPC_URL" --allow-unfunded-recipient
  fi
  if [ "$fa" != "0.0000" ]; then
    solana transfer "$fp" "$fa" --from "$WALLET" --fee-payer "$WALLET" --url "$RPC_URL" --allow-unfunded-recipient
  fi
  echo "devnet-services fund: done. keeper $(sol_balance "$kp") SOL, faucet wallet $(sol_balance "$fp") SOL"
}

cmd_build() {
  (
    cd services
    [ -d node_modules ] || npm ci
    npm run build
  )
  echo "devnet-services build: done (services/*/dist)"
}

case "${1:-}" in
  check) cmd_check ;;
  keys) cmd_keys ;;
  fund) cmd_fund ;;
  build) cmd_build ;;
  *)
    echo "usage: scripts/devnet-services.sh {check|keys|fund|build}" >&2
    echo "  (install, status, stop: scripts/devnet-services-system.sh)" >&2
    exit 1
    ;;
esac
