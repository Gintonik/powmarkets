#!/usr/bin/env bash
# Localnet rehearsal of the switch from hand to automatic settlement (docs/oracle.md section 19.6): runs
# oracle/test/rehearsal/switch.test.ts. The test starts its own fresh solana-test-validator on 127.0.0.1, three key
# holders, three checkers (fixture fetchers) and the real keeper (observation source "signers"), and drives them
# with throwaway keys. This wrapper refuses anything else: --yes (the admin tools get it inside the test, on
# localnet only), any argument at all, and any RPC setting from the caller (RPC_URL and friends). It touches no
# devnet config, no keys/ and no .env, and it sends no devnet transaction.
# Needs: node >= 24 (nvm is sourced if node is not on PATH), the installed packages of services/ and oracle/,
# target/deploy/pow_markets.so, target/idl/pow_markets.json, solana-test-validator. strace is used when present
# (row 13 proves which processes opened a key file).
# Prints a PASS/FAIL table, one row per step; exit 0 only when every step is PASS. Takes about 25 minutes (it
# waits for real fetch slots and a real 12 minute gap between two of them).
set -euo pipefail

for arg in "$@"; do
  if [ "$arg" = "--yes" ]; then
    echo "localnet-rehearse-auto: --yes is not allowed" >&2
    exit 2
  fi
done
if [ "$#" -ne 0 ]; then
  echo "localnet-rehearse-auto: takes no arguments (the rehearsal starts its own validator)" >&2
  exit 2
fi
for var in RPC_URL SOLANA_RPC_URL ANCHOR_PROVIDER_URL HELIUS_RPC_URL KEEPER_RPC_URL; do
  if [ -n "${!var:-}" ]; then
    echo "localnet-rehearse-auto: refusing: $var is set; only the validator this script starts is allowed" >&2
    exit 2
  fi
done
unset RPC_URL SOLANA_RPC_URL ANCHOR_PROVIDER_URL HELIUS_RPC_URL KEEPER_RPC_URL

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

if ! command -v node >/dev/null 2>&1 && [ -s "$HOME/.nvm/nvm.sh" ]; then
  # shellcheck disable=SC1091
  . "$HOME/.nvm/nvm.sh" >/dev/null
fi
command -v node >/dev/null 2>&1 || { echo "localnet-rehearse-auto: node not found" >&2; exit 2; }

# the program is SBPFv3 (scripts/build-program.sh): prefer the pinned Agave 4.4.2 validator (scripts/install-agave-cli.sh),
# as services/common/test/helpers/env.ts does; the 3.1.10 active_release cannot load the program
validator="$HOME/.local/share/solana/agave-v4.4.2/solana-release/bin/solana-test-validator"
[ -x "$validator" ] || validator="$HOME/.local/share/solana/install/active_release/bin/solana-test-validator"
[ -x "$validator" ] || { echo "localnet-rehearse-auto: $validator is missing" >&2; exit 2; }
for f in target/deploy/pow_markets.so target/idl/pow_markets.json; do
  [ -f "$f" ] || { echo "localnet-rehearse-auto: $f is missing (the program build is not done here)" >&2; exit 2; }
done

# build if needed: install the packages when they are missing
for pkg in services oracle; do
  if [ ! -d "$pkg/node_modules" ]; then
    echo "localnet-rehearse-auto: installing $pkg packages (npm ci)"
    (cd "$pkg" && npm ci --no-audit --no-fund >/dev/null)
  fi
done

# shellcheck disable=SC1091
. "$root/scripts/lib-rehearse-run.sh"
rehearse_prepare localnet-rehearse-auto
result="$tmp/result.json"
log="$tmp/test.log"

echo "localnet-rehearse-auto: starting the rehearsal (about 25 minutes: real fetch slots, a 12 minute wait between two of them)"
set +e
rehearse_run_group bash -c 'cd oracle && exec env REHEARSE_RESULT_FILE="$1" node --test --test-concurrency=1 --test-timeout=3000000 --test-reporter=spec test/rehearsal/switch.test.ts >"$2" 2>&1' _ "$result" "$log"
wait "$test_pid"
code=$?
set -e

if [ ! -s "$result" ]; then
  echo "FAIL: the rehearsal produced no result (exit $code); last log lines:" >&2
  tail -40 "$log" >&2
  exit 1
fi

node -e '
const r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
const pad = (s, n) => String(s).padEnd(n);
console.log("");
console.log(pad("STEP", 6) + pad("RESULT", 9) + "WHAT");
for (const x of r.rows) console.log(pad(x.step, 6) + pad(x.result + (x.result === "PASS" && x.closest ? "*" : ""), 9) + x.what + (x.detail ? "  [" + x.detail + "]" : ""));
const ok = r.rows.every((x) => x.result === "PASS");
console.log("");
console.log("(* = closest honest check; see the header of oracle/test/rehearsal/switch.test.ts)");
console.log((ok ? "PASS" : "FAIL") + " (" + r.seconds + " s)");
process.exit(ok ? 0 : 1);
' "$result" && table=0 || table=1

if [ "$table" -ne 0 ] || [ "$code" -ne 0 ]; then
  [ "$table" -eq 0 ] && echo "FAIL: the test process exited $code" >&2
  echo "--- last log lines ---" >&2
  tail -40 "$log" >&2
  exit 1
fi
exit 0
