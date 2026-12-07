#!/usr/bin/env bash
# Nightly full gate on main: runs EVERYTHING (the pre-commit hook with POW_GATE_FULL=1, plus the
# slow installer suites) in a throwaway worktree of main, and writes ~/nightly-gate/{status.txt,latest.md,<date>.log}.
# POW_NIGHTLY_REF (default main) and POW_NIGHTLY_OUT (default ~/nightly-gate) are for a trial run of a branch: they
# keep the real status files untouched.
# Read-only for the repo: it never commits, pushes, fetches or touches keys/ or .env. Run by
# services/systemd/system/pow-nightly-gate.{service,timer} (user pow, ~03:00 UTC).
set -uo pipefail
REPO="${POW_REPO:-$HOME/pow-markets}"
REF="${POW_NIGHTLY_REF:-main}"
OUT="${POW_NIGHTLY_OUT:-$HOME/nightly-gate}"
WT="$HOME/.cache/pow-nightly/wt"
mkdir -p "$OUT" "$(dirname "$WT")"
exec 9> "$OUT/.lock"
flock -n 9 || { echo "nightly-gate: already running" >&2; exit 0; }
# The machine-wide gate lock (see .githooks/pre-commit), held on fd 8 for the whole run, so daytime gates queue
# behind the nightly instead of competing with it. The hook is told not to take it again (POW_GATE_LOCK_HELD=1).
mkdir -p "$HOME/.cache/pow-gate"
exec 8>> "$HOME/.cache/pow-gate/lock"
if ! flock -n 8; then
  echo "nightly-gate: waiting for another gate…" >&2
  flock 8
fi
echo "nightly gate, pid $$, since $(date -u +%H:%M:%SZ)" > "$HOME/.cache/pow-gate/owner"
stamp="$(date -u +%Y-%m-%dT%H:%MZ)"
log="$OUT/$(date -u +%F).log"
cd "$REPO" || exit 1
head="$(git rev-parse --short "$REF")"
git worktree remove --force "$WT" > /dev/null 2>&1 || true
git worktree add -q --detach "$WT" "$REF" || exit 1
cleanup() { cd "$REPO" && git worktree remove --force "$WT" > /dev/null 2>&1; }
trap cleanup EXIT
mkdir -p "$WT/target"
for d in deploy idl types; do [ -e "$REPO/target/$d" ] && ln -s "$REPO/target/$d" "$WT/target/$d"; done
# The Rust tests refuse a pow_markets.so older than any file under programs/pow_markets/src (mtime check). A fresh
# checkout stamps every file with the checkout time, so the linked .so always looked stale. Give each program source
# file its last commit time instead: the check then fails only when the source changed after the .so was built.
(cd "$WT" && git ls-files -z programs/pow_markets/src | while IFS= read -r -d '' f; do
  t="$(git log -1 --format=%ct -- "$f")"
  [ -n "$t" ] && touch -m -d "@$t" "$f"
done)
# shellcheck disable=SC1091
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" > /dev/null
rc=0
{
  echo "nightly gate on $REF $head at $stamp"
  for p in services oracle app; do [ -f "$WT/$p/package.json" ] && (cd "$WT/$p" && npm ci --silent 8>&-); done
  (cd "$WT" && POW_GATE_FULL=1 POW_GATE_LOCK_HELD=1 bash .githooks/pre-commit 8>&-) || rc=1
  (cd "$WT/oracle" && npm run -s test:slow 8>&-) || rc=1
} > "$log" 2>&1
fails="$(grep -E '^✖|^not ok|error:' "$log" | head -n 20)"
if [ "$rc" = 0 ]; then res=PASS; else res=FAIL; fi
printf 'result=%s\nmain=%s\nat=%s\nlog=%s\n' "$res" "$head" "$stamp" "$log" > "$OUT/status.txt"
{
  echo "# Nightly gate: $res"
  echo
  echo "$REF $head, $stamp (log: $log)"
  if [ "$res" = FAIL ]; then
    echo
    echo "First failures:"
    echo '```'
    echo "$fails"
    echo '```'
  fi
} > "$OUT/latest.md"
find "$OUT" -name '*.log' -mtime +14 -delete
exit "$rc"
