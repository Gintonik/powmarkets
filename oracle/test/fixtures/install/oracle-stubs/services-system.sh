#!/bin/bash
# The keeper installer, as scripts/devnet-oracle-system.sh sees it in the fake repo (docs/services.md
# `install --observation none|signers`). Records its argv (name "devnet-services-system.sh"); exits
# STUB_SERVICES_EXIT (default 0). On success it does what the real one does: the installed keeper unit gets
# (signers) or loses (none), right after LoadCredential=keeper-key: SupplementaryGroups=pow-oracle-ipc,
# LoadCredential=oracle-ipc-token-a|b|c and Environment=KEEPER_OBSERVATION_SOURCE=signers, KEEPER_SIGNERS=...,
# KEEPER_SIGNER_TOKENS=... . keeper.env is unchanged.
# Audit ruling: `--observation signers` refuses unless $POW_SYS_ROOT/run/pow-oracle/switch-keeper.ok exists and is
# younger than 10 minutes and holds the line release=<git HEAD>; it is deleted on use (its content is copied to
# $STUB_LOG.switch-ok first).
# STUB_SKIP_OK=1 (test setup only) skips the gate. The file must also be root:root 0600 (recorded owner, real mode).
# `install --observation none --unit-only` (the way back, used by switch-keeper --to none and stop): only re-renders
# the keeper unit (the plain unit plus Environment=KEEPER_OBSERVATION_SOURCE=none), then `sudo systemctl daemon-reload`
# and `sudo systemctl restart pow-keeper.service` through the stubs; if the restart fails (STUB_KEEPER_RESTART_EXIT)
# the old unit is put back and it exits 1. No build, no key files.
__STUB_NAME=devnet-services-system.sh
. "${STUB_BIN:?STUB_BIN is not set}/_header.sh"
mode=""
prev=""
for a in "$@"; do
  case "$prev" in --observation) mode="$a" ;; esac
  case "$a" in --observation=*) mode="${a#*=}" ;; esac
  prev="$a"
done
rc="${STUB_SERVICES_EXIT:-0}"
[ "$rc" = 0 ] || { echo "devnet-services-system: STUB failure" >&2; exit "$rc"; }
if [ "${1:-}" = install ] && [ "$mode" = signers ] && [ "${STUB_SKIP_OK:-0}" != 1 ]; then
  ok="$SYS/run/pow-oracle/switch-keeper.ok"
  if [ ! -f "$ok" ] || [ $(( $(date +%s) - $(stat -c %Y "$ok") )) -ge 600 ]; then
    echo "devnet-services-system: --observation signers needs a fresh $ok (run devnet-oracle-system.sh switch-keeper), refusing" >&2
    exit 1
  fi
  okmode="$(/usr/bin/stat -c %a "$ok")"; okowner="$(owner_of "$ok")"
  cp "$ok" "$STUB_LOG.switch-ok"
  rm -f "$ok"
  [ "$okmode" = 600 ] && [ "$okowner" = root:root ] ||
    { echo "devnet-services-system: switch-keeper.ok is not root:root 0600, refusing" >&2; exit 1; }
  grep -qxF "release=$(git rev-parse HEAD)" "$STUB_LOG.switch-ok" ||
    { echo "devnet-services-system: switch-keeper.ok names another release, refusing" >&2; exit 1; }
fi
unit_only=0
for a in "$@"; do [ "$a" = --unit-only ] && unit_only=1; done
if [ "$unit_only" = 1 ] && [ "$mode" = none ]; then
  unit="$SYS/etc/systemd/system/pow-keeper.service"
  cp "$unit" "$unit.unit-only-back"
  grep -v -E '^(SupplementaryGroups=pow-oracle-ipc|LoadCredential=oracle-ipc-token-|Environment=KEEPER_(OBSERVATION_SOURCE|SIGNERS|SIGNER_TOKENS)=)' "$unit" > "$unit.tmp" || true
  awk '{ print } /^LoadCredential=keeper-key/ && !d { print "Environment=KEEPER_OBSERVATION_SOURCE=none"; d = 1 }' "$unit.tmp" > "$unit.tmp2"
  mv -f "$unit.tmp2" "$unit"; rm -f "$unit.tmp"
  sudo systemctl daemon-reload
  if ! sudo systemctl restart pow-keeper.service; then
    mv -f "$unit.unit-only-back" "$unit"
    sudo systemctl daemon-reload
    echo "devnet-services-system: the keeper did not restart; the old unit is back" >&2
    exit 1
  fi
  rm -f "$unit.unit-only-back"
  echo "devnet-services-system: keeper unit re-rendered for observation none and restarted"
  exit 0
fi
if [ "${1:-}" = install ] && [ -n "$mode" ]; then
  unit="$SYS/etc/systemd/system/pow-keeper.service"
  grep -v -E '^(SupplementaryGroups=pow-oracle-ipc|LoadCredential=oracle-ipc-token-|Environment=KEEPER_(OBSERVATION_SOURCE|SIGNERS|SIGNER_TOKENS)=)' "$unit" > "$unit.tmp" || true
  if [ "$mode" = signers ]; then
    add=(SupplementaryGroups=pow-oracle-ipc LoadCredential=oracle-ipc-token-a LoadCredential=oracle-ipc-token-b
      LoadCredential=oracle-ipc-token-c Environment=KEEPER_OBSERVATION_SOURCE=signers
      Environment=KEEPER_SIGNERS=a=/run/pow-oracle/signer-a.sock,b=/run/pow-oracle/signer-b.sock,c=/run/pow-oracle/signer-c.sock
      Environment=KEEPER_SIGNER_TOKENS=a=%d/oracle-ipc-token-a,b=%d/oracle-ipc-token-b,c=%d/oracle-ipc-token-c)
    anchor='^LoadCredential=keeper-key'
    grep -q "$anchor" "$unit.tmp" || anchor='^\[Service\]$'
    done=0
    while IFS= read -r l; do
      printf '%s\n' "$l"
      if [ "$done" = 0 ] && [[ $l =~ $anchor ]]; then printf '%s\n' "${add[@]}"; done=1; fi
    done < "$unit.tmp" > "$unit.tmp2"
    mv -f "$unit.tmp2" "$unit.tmp"
  fi
  mv -f "$unit.tmp" "$unit"
  echo "devnet-services-system: keeper observation source is now $mode"
fi
exit 0
