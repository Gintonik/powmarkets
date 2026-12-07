#!/usr/bin/env bash
# Read-only check (2026-12-06): every Node our services run must agree with the system tzdata on the UTC offsets of
# every zone in oracle/sources.yaml. The services carry their own copy of Node under /opt (copied from the nvm default at
# install), so the gate's tz-guard test alone cannot see a stale service. Run it after every service install.
# Usage: scripts/check-node-tz.sh [node binary ...]   (default: /opt/pow-*/node/bin/node and the nvm default)
# Exit 0 when every binary agrees, 1 when one does not, 2 on a usage or setup error.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -r /usr/share/zoneinfo/tzdata.zi ]; then
  echo "check-node-tz: no system tzdata (/usr/share/zoneinfo/tzdata.zi)" >&2
  exit 2
fi

bins=("$@")
if [ "${#bins[@]}" -eq 0 ]; then
  for b in /opt/pow-*/node/bin/node; do
    case "$b" in *.old/*) continue ;; esac
    [ -x "$b" ] && bins+=("$b")
  done
  if [ -s "$HOME/.nvm/nvm.sh" ]; then
    # shellcheck disable=SC1091
    . "$HOME/.nvm/nvm.sh" >/dev/null
    n="$(command -v node || true)"
    [ -n "$n" ] && bins+=("$n")
  fi
fi
[ "${#bins[@]}" -gt 0 ] || { echo "check-node-tz: no Node binary found" >&2; exit 2; }

zones="$(/usr/bin/python3 -I - oracle/sources.yaml <<'PY'
import re, sys
zones = set()
for line in open(sys.argv[1], encoding="utf-8"):
    for m in re.finditer(r'\b(?:tz|data_tz):\s*"([A-Za-z0-9_+\-/]+)"', line):
        zones.add(m.group(1))
print(",".join(sorted(zones)))
PY
)"
[ -n "$zones" ] || { echo "check-node-tz: no zones found in oracle/sources.yaml" >&2; exit 2; }

# The instants: every 3 h from 30 days ago to 400 days ahead.
now=$(( $(date -u +%s) / 3600 * 3600 ))
want="$(/usr/bin/python3 -I - "$zones" "$now" <<'PY'
import sys
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
zones, now = sys.argv[1].split(","), int(sys.argv[2])
times = range(now - 30 * 86400, now + 400 * 86400 + 1, 3 * 3600)
for z in zones:
    zi = ZoneInfo(z)
    print(z, ",".join(str(int(datetime.fromtimestamp(t, timezone.utc).astimezone(zi).utcoffset().total_seconds() // 60)) for t in times))
PY
)"

# Node side: a fixed script, the zones and the start instant as arguments.
NODE_JS='
const [zones, now] = [process.argv[1].split(","), Number(process.argv[2])];
const off = (z, ms) => {
  const v = new Intl.DateTimeFormat("en-US", { timeZone: z, timeZoneName: "longOffset" }).formatToParts(new Date(ms)).find((p) => p.type === "timeZoneName").value;
  if (v === "GMT") return 0;
  const m = /^GMT([+-])(\d{2}):(\d{2})$/.exec(v);
  return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
};
for (const z of zones) {
  const out = [];
  for (let t = now - 30 * 86400; t <= now + 400 * 86400; t += 3 * 3600) out.push(off(z, t * 1000));
  console.log(z + " " + out.join(","));
}'

bad=0
for b in "${bins[@]}"; do
  if ! ver="$("$b" -p 'process.version + " tz " + process.versions.tz' 2>&1)" ||
    ! got="$("$b" -e "$NODE_JS" "$zones" "$now" 2>&1)"; then
    bad=1
    echo "FAIL $b: node error: $(printf '%s' "${got:-$ver}" | tail -1)"
    continue
  fi
  if [ "$got" = "$want" ]; then
    echo "ok   $b ($ver)"
  else
    bad=1
    diffz="$({ diff <(echo "$want") <(echo "$got") || true; } | awk '/^>/ {print $2}' | sort -u | tr '\n' ' ')"
    echo "FAIL $b ($ver): disagrees with the system tzdata on: $diffz"
  fi
done
exit "$bad"
