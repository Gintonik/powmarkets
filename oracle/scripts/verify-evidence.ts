// Offline check of one evidence bundle (docs/oracle.md §8, §20.14.11): `node scripts/verify-evidence.ts <dir>`.
// Every market: sha256(series.txt) equals series-hash.txt and the on-chain hash, the header source_id matches
// source.json and the chain, the rules_hash matches rules.txt when present, and the day values add up to the
// on-chain value. Depth markets (POWOBS/3): the anchors are recomputed from `depth/` with the same readers and
// `resolveAnchor` the checker uses, then each day's rise with `dayRise`, and `anchors.csv` is compared with them.
// Prints one PASS/FAIL line per check; exit 1 on any FAIL. Reads files only; never the network, a key or the
// signer's state.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { civilFromDays, daysFromCivil } from "../src/days.ts";
import { dayRise } from "../src/depth.ts";
import { decodeBody, jmaAmedasPoint, snotelHourlyCsv, swobDepth } from "../src/depth-readers.ts";
import { EVIDENCE_BODY_NETWORKS, parseEvidenceBody } from "../src/evidence-bodies.ts";
import {
  buildSnapshots,
  meteofranceObsFileDate,
  meteofranceObsRoundParses,
  resolveAnchor,
  swobFileHour,
} from "../src/depth-snapshots.ts";
import type { SnapshotFile } from "../src/depth-snapshots.ts";
import { dayEndMs } from "../src/schedule.ts";
import { isSwobNetwork, type SourceEntry } from "../src/sources.ts";

const dir = process.argv[2];
if (dir === undefined) {
  console.error("usage: node scripts/verify-evidence.ts <evidence dir>");
  process.exit(2);
}
const state = { failed: false };
const check = (name: string, ok: boolean, detail = ""): void => {
  if (!ok) state.failed = true;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail === "" ? "" : `: ${detail}`}`);
};
const finish = (): never => process.exit(state.failed ? 1 : 0);
const read = (n: string): string | null =>
  existsSync(join(dir, n)) ? readFileSync(join(dir, n), "utf8") : null;
const json = (n: string): Record<string, unknown> | null => {
  const t = read(n);
  if (t === null) return null;
  try {
    return JSON.parse(t) as Record<string, unknown>;
  } catch {
    return null;
  }
};

const series = read("series.txt");
const hashTxt = read("series-hash.txt")?.trim() ?? null;
const onchain = json("onchain.json");
const sourceDoc = json("source.json") as { entry?: SourceEntry } | null;
if (series === null || hashTxt === null) {
  check("series", false, "no series.txt / series-hash.txt (no observation)");
  finish();
}
const text = series ?? "";
const sha = createHash("sha256").update(text, "utf8").digest("hex");
check("hash of series.txt", sha === hashTxt);
if (onchain === null) check("onchain.json", false, "missing or not JSON");
for (const k of ["report_raw_data_hash", "report_value_mm", "source_id"])
  if (onchain !== null && onchain[k] === undefined) check(`onchain.${k}`, false, "missing");
if (typeof onchain?.["report_raw_data_hash"] === "string")
  check("on-chain hash", sha === onchain["report_raw_data_hash"]);
const lines = text.split("\n");
const days = lines.slice(3).filter((l) => l !== "");
const sum = days.reduce((a, l) => a + Number(l.split(",")[1]), 0);
if (typeof onchain?.["report_value_mm"] === "number")
  check("sum of the days", sum === onchain["report_value_mm"], `${sum} mm`);
const headId = /^source_id=(\d+)$/.exec(lines[1] ?? "")?.[1];
const headRules = /^rules_hash=([0-9a-f]{64})$/.exec(lines[2] ?? "")?.[1];
check("header source_id", headId !== undefined);
if (sourceDoc?.entry !== undefined)
  check("header source_id = source.json", Number(headId) === sourceDoc.entry.id);
if (typeof onchain?.["source_id"] === "number")
  check("header source_id = on-chain", Number(headId) === onchain["source_id"]);
const rulesTxt = read("rules.txt");
if (rulesTxt !== null && headRules !== undefined)
  check(
    "header rules_hash = sha256(rules.txt)",
    createHash("sha256").update(rulesTxt, "utf8").digest("hex") === headRules,
  );

if (lines[0] === "POWOBS/3") {
  const entry = sourceDoc?.entry;
  if (entry?.station === undefined || entry.max_hs_mm === undefined) {
    check("source.json", false, "no depth station entry");
    finish();
  }
  const e = entry as SourceEntry;
  const station = e.station;
  const net = station?.network;
  const depthDir = join(dir, "depth");
  if (!existsSync(depthDir)) {
    check("bodies", false, "bodies_pruned (no depth/ directory)");
    finish();
  }
  const files: SnapshotFile[] = [];
  let readable = true;
  for (const f of readdirSync(depthDir).sort()) {
    const m = /^(\d{8}T\d{6}Z)_(.+)$/.exec(f);
    if (m === null) continue;
    const [, stamp = "", name = ""] = m;
    try {
      const raw = readFileSync(join(depthDir, f));
      const id = station?.station_id ?? "";
      const iso = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}Z`;
      // the networks whose body has no station field of its own (or needs the entry) are read by evidence-bodies.ts, the
      // one dispatch; the legacy networks are read here. Every body is decoded the one way (decodeBody, §20.26).
      const parse =
        net !== undefined && EVIDENCE_BODY_NETWORKS.includes(net)
          ? parseEvidenceBody(e, name, raw, Date.parse(iso))
          : net === "nrcs-snotel"
            ? snotelHourlyCsv(decodeBody(raw), station?.data_tz ?? "", { stationId: id })
            : net === "jma-amedas"
              ? jmaAmedasPoint(decodeBody(raw), { stationId: id })
              : swobDepth(decodeBody(raw), {
                  stationId: id,
                  mscId: station?.msc_id,
                  hour: swobFileHour(name) ?? "",
                });
      files.push({ name, stamp, captured: Date.parse(iso), parse });
    } catch (err) {
      readable = false;
      check(`read ${f}`, false, err instanceof Error ? err.message : String(err));
    }
  }
  if (!readable) finish();
  if (net === "meteofrance-obs") {
    // §20.22 ruling 10: only a complete (five hours) or final (13:00 local on) round can reach the anchor
    const byStamp = new Map<string, SnapshotFile[]>();
    for (const f of files) byStamp.set(f.stamp, [...(byStamp.get(f.stamp) ?? []), f]);
    for (const group of byStamp.values()) {
      const items = group.map((f) => ({
        hourMs: Date.parse(meteofranceObsFileDate(f.name) ?? ""),
        parse: f.parse,
      }));
      const adj = meteofranceObsRoundParses(
        items,
        group.reduce((m, f) => Math.max(m, f.captured), 0),
        e.day.tz,
        e.day.ends_at,
      );
      group.forEach((f, k) => {
        f.parse = adj[k] ?? f.parse;
      });
    }
  }
  const snaps = buildSnapshots(files).snapshots;
  const opts = { jmaBlocks: net === "jma-amedas", swobHours: isSwobNetwork(net) };
  const anchor = (ms: number): number | null =>
    resolveAnchor(snaps, ms, e.max_hs_mm ?? 0, opts).pinned?.r.mm ?? null;
  const rebuilt: string[] = [];
  for (const l of days) {
    const [day = "", mm = "", src = "", start = "", end = ""] = l.split(",");
    const prev = civilFromDays(
      daysFromCivil(+day.slice(0, 4), +day.slice(5, 7), +day.slice(8, 10)) - 1,
    );
    const a = anchor(dayEndMs(e.day, prev));
    const b = anchor(dayEndMs(e.day, day));
    const rise = a === null || b === null ? null : dayRise(a, b);
    check(
      `day ${day}`,
      a === Number(start) && b === Number(end) && rise === Number(mm),
      `recomputed ${String(a)} -> ${String(b)} = ${String(rise)} mm; series ${start} -> ${end} = ${mm} mm`,
    );
    rebuilt.push(`${day},${String(rise)},${src},${String(a)},${String(b)}`);
  }
  check("series lines", rebuilt.join("\n") === days.join("\n"));
  // anchors.csv: every numeric row must equal the recomputed anchor at that instant
  const csv = read("anchors.csv");
  if (csv === null) check("anchors.csv", false, "missing");
  else
    for (const row of csv.split("\n").slice(1)) {
      const c = row.split(",");
      if (c.length < 3 || c[0] === "" || c[0] === undefined) continue;
      const at = Date.parse(`${c[0].slice(0, 16)}:00Z`);
      const rec = anchor(at);
      const shown = /^\d+$/.test(c[2] ?? "") ? Number(c[2]) : null;
      check(
        `anchors.csv ${c[0]}`,
        shown === rec,
        `csv ${String(shown)}, recomputed ${String(rec)}`,
      );
    }
}
finish();
