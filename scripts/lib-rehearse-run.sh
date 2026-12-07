#!/usr/bin/env bash
# Shared by scripts/localnet-rehearse-*.sh (sourced, not run). Run directories live on disk under
# ~/.cache/pow-rehearse/ (never /tmp: on pow-dev it is a small RAM tmpfs that a validator ledger can fill).
# Provides: rehearse_prepare NAME   -> checks disk, sweeps stale runs, creates $tmp, exports POW_TEST_TMP_BASE
#           rehearse_run_group CMD... (in $PWD) -> runs CMD in its own process group (sets $test_pid)
#           rehearse_cleanup        -> kills the group and everything left under $tmp, removes $tmp
REHEARSE_CACHE="${HOME}/.cache/pow-rehearse"
tmp=""
test_pid=""

# Kills every process whose command line mentions "$1/" (validator ledger, key holders, checkers, keeper, strace).
rehearse_kill_under() {
  local dir="$1" p cmd
  for p in /proc/[0-9]*; do
    p="${p#/proc/}"
    [ "$p" = "$$" ] && continue
    cmd="$(rehearse_cmdline "$p")"
    case "$cmd" in
      *"$dir/"*) kill -KILL "$p" 2>/dev/null || true ;;
    esac
  done
}

# The command line of a process, or nothing if it is gone (no shell noise).
rehearse_cmdline() {
  { tr '\0' ' ' <"/proc/$1/cmdline"; } 2>/dev/null || true
}

rehearse_prepare() {
  local name="$1" avail_kb d fd
  mkdir -p "$REHEARSE_CACHE"
  avail_kb="$(df -Pk "$REHEARSE_CACHE" | awk 'NR==2 {print $4}')"
  if [ "${avail_kb:-0}" -lt 3145728 ]; then
    echo "$name: refusing: less than 3 GB free on the disk holding $REHEARSE_CACHE" >&2
    exit 2
  fi
  # Stale runs. A live run holds flock on run-*/lock for its whole life (fd 9, closed for its children, so an
  # orphaned validator does not keep it). Only a run whose lock is FREE is stale: its processes are killed and its
  # dir deleted. A dir without a lock file (older script version) is only removed by the 6 h age rule.
  for d in "$REHEARSE_CACHE"/run-*/; do
    d="${d%/}"
    [ -f "$d/lock" ] || continue
    if { exec {fd}>"$d/lock"; } 2>/dev/null && flock -n "$fd"; then
      rehearse_kill_under "$d"
      rm -rf "$d"
    fi
    { exec {fd}>&-; } 2>/dev/null || true
  done
  find "$REHEARSE_CACHE" -mindepth 1 -maxdepth 1 -type d -mmin +360 ! -exec test -f '{}/lock' \; -exec rm -rf {} + 2>/dev/null || true
  tmp="$(mktemp -d "$REHEARSE_CACHE/run-XXXXXX")"
  exec 9>"$tmp/lock"
  flock -n 9 || { echo "$name: cannot lock the run dir" >&2; exit 2; }
  export POW_TEST_TMP_BASE="$tmp"
  trap rehearse_cleanup EXIT
  trap 'exit 130' INT TERM HUP
}

rehearse_run_group() {
  set -m   # job control: the background test is its own process group leader
  "$@" 9>&- &
  test_pid=$!
  set +m
}

rehearse_cleanup() {
  trap - EXIT INT TERM HUP
  if [ -n "$test_pid" ]; then
    kill -TERM -- "-$test_pid" 2>/dev/null || kill -TERM "$test_pid" 2>/dev/null || true
    sleep 2
    kill -KILL -- "-$test_pid" 2>/dev/null || kill -KILL "$test_pid" 2>/dev/null || true
  fi
  if [ -n "$tmp" ]; then
    rehearse_kill_under "$tmp"
    rm -rf "$tmp"
  fi
}
