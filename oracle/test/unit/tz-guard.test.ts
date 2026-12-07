// Time-zone guard: Node's bundled ICU time-zone data must agree with the system tzdata
// for every zone our sources use. Node 24.10 shipped tz 2025b and put America/Vancouver at UTC-8 after British
// Columbia moved to permanent UTC-7; every window, anchor and rules-text hour in that zone was then one hour off
// from local clocks. Settlement, the rules text and the site all compute local hours with Node's Intl, so a
// stale Node must fail the gate, not drift silently. This compares UTC offsets, every 3 hours from 30 days ago to
// 400 days ahead, for each `tz` and `day.tz` in sources.yaml, against Python's zoneinfo (which reads the system's
// /usr/share/zoneinfo). It is a general rule, not a per-zone patch. It checks the Node that runs the gate (the nvm
// default on the dev server, the only host with the system tzdata it needs; elsewhere it skips). The services run
// their own copy of Node under /opt, copied from the nvm default at install: scripts/check-node-tz.sh checks those.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const ORACLE = fileURLToPath(new URL("../../", import.meta.url));
const SYSTEM_TZDATA = "/usr/share/zoneinfo/tzdata.zi";

/** Every zone named by a source entry (`tz`, `day.tz`, `station.data_tz`, `report.tz`). */
function sourceZones(): string[] {
  const doc = parse(readFileSync(join(ORACLE, "sources.yaml"), "utf8")) as {
    sources: {
      tz?: string;
      day?: { tz?: string };
      station?: { data_tz?: string };
      report?: { tz?: string };
    }[];
  };
  const zones = new Set<string>();
  for (const s of doc.sources) {
    for (const z of [s.tz, s.day?.tz, s.station?.data_tz, s.report?.tz])
      if (typeof z === "string") zones.add(z);
  }
  return [...zones].sort();
}

/** Node's UTC offset in minutes of `zone` at `ms` (Intl, the same data our tools use). */
function nodeOffsetMin(zone: string, ms: number): number {
  const part = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })
    .formatToParts(new Date(ms))
    .find((p) => p.type === "timeZoneName")?.value;
  if (part === undefined) throw new Error(`no offset for ${zone}`);
  if (part === "GMT") return 0;
  const m = /^GMT([+-])(\d{2}):(\d{2})$/.exec(part);
  if (m === null) throw new Error(`unexpected offset ${part} for ${zone}`);
  const v = Number(m[2]) * 60 + Number(m[3]);
  return m[1] === "-" ? -v : v;
}

const PY = `
import json, sys
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
req = json.load(sys.stdin)
out = {}
for z in req["zones"]:
    zi = ZoneInfo(z)
    out[z] = [int(datetime.fromtimestamp(t, timezone.utc).astimezone(zi).utcoffset().total_seconds() // 60) for t in req["times"]]
print(json.dumps(out))
`;

describe("time-zone guard: Node's tz data agrees with the system tzdata for every source zone", () => {
  it("UTC offsets match every 3 h from 30 days ago to 400 days ahead", (t) => {
    if (!existsSync(SYSTEM_TZDATA)) {
      t.skip(`no system tzdata at ${SYSTEM_TZDATA} (not the dev server)`);
      return;
    }
    const sys = /^# version (\S+)/m.exec(readFileSync(SYSTEM_TZDATA, "utf8"))?.[1] ?? "unknown";
    t.diagnostic(`node ${process.version} tz ${String(process.versions.tz)}; system tzdata ${sys}`);
    const zones = sourceZones();
    assert.ok(zones.length >= 5, `zones: ${zones.join(", ")}`);
    const now = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    const times: number[] = [];
    for (let ms = now - 30 * 86_400_000; ms <= now + 400 * 86_400_000; ms += 3 * 3_600_000)
      times.push(ms / 1000);
    const sysOffsets = JSON.parse(
      execFileSync("/usr/bin/python3", ["-I", "-c", PY], {
        input: JSON.stringify({ zones, times }),
        encoding: "utf8",
      }),
    ) as Record<string, number[]>;
    const bad: string[] = [];
    for (const z of zones) {
      const first = times.findIndex((s, i) => nodeOffsetMin(z, s * 1000) !== sysOffsets[z]![i]);
      if (first >= 0) {
        const s = times[first]!;
        bad.push(
          `${z} at ${new Date(s * 1000).toISOString()}: node ${String(nodeOffsetMin(z, s * 1000))} min, system ${String(sysOffsets[z]![first])} min`,
        );
      }
    }
    assert.deepEqual(
      bad,
      [],
      `Node ${process.version} (tz ${String(process.versions.tz)}) disagrees with the system tzdata ${sys}; ` +
        "install a Node 24 release whose tz data is current (nvm) and make it the default, then reinstall the services",
    );
  });
});
