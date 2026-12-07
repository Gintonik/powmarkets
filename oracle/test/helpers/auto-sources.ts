// Rule: create-market refuses a NEW market on a `settlement: manual`
// source unless --owner-exception. Most create-market tests are about something else (windows, limits, summaries,
// records) and used manual fixture sources; `autoEntry` turns such a fixture entry into a loader-valid `auto` twin
// with the SAME id, name, url, day and units, so the rules text (and every rules golden) is unchanged: the rules text
// never names the settlement, the parser, fetch_at or the endpoint (§4.6, §20.2).
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { lockHash } from "../../src/sources.ts";

type Obj = Record<string, unknown>;

function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Obj;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

const DEPTH_PARSERS: Record<string, { engine: string; extract: { field: string } }> = {
  "nrcs-snotel": { engine: "snotel-hourly-depth@1", extract: { field: "SNWD" } },
  "jma-amedas": { engine: "jma-amedas-point@1", extract: { field: "snow" } },
  "eccc-swob": { engine: "swob-ml-depth@1", extract: { field: "avg_snw_dpth_pst5mts" } },
};
const STATION_PARSERS: Record<string, { engine: string; extract: Obj }> = {
  meteoswiss: { engine: "meteoswiss-nime@1", extract: { field: "hns000d0" } },
  "noaa-acis": { engine: "acis-stndata@1", extract: { field: "snow" } },
};

/**
 * The `settlement: auto` twin of a manual fixture entry (a fresh copy; same id). Resort reports get a json-path
 * parser and a report block; D21 stations (meteoswiss) their pinned engine and fetch_at; DEPTH_GAIN entries the
 * §20.14.1 parser, publish_lag_min 150, no fetch_at and the exact SNOTEL endpoint form.
 */
export function autoEntry(manual: Obj): Obj {
  const e = structuredClone(manual);
  if (e["settlement"] !== "manual") return e;
  e["settlement"] = "auto";
  const st = e["station"] as Obj | undefined;
  const network = st?.["network"] as string | undefined;
  if (e["metric"] === "DEPTH_GAIN") {
    const p = DEPTH_PARSERS[network ?? ""];
    if (p === undefined) throw new Error(`autoEntry: no depth parser for ${String(network)}`);
    e["parser"] = structuredClone(p);
    e["publish_lag_min"] = 150;
    delete e["fetch_at"];
    if (network === "nrcs-snotel")
      e["endpoint"] =
        `https://wcc.sc.egov.usda.gov/reportGenerator/view_csv/customSingleStationReport/hourly/start_of_period/${String(st?.["station_id"])}%7Cid=%22%22%7Cname/-48,0/SNWD::value`;
    if (network === "jma-amedas")
      e["endpoint"] =
        `https://www.jma.go.jp/bosai/amedas/data/point/${String(st?.["station_id"])}/YYYYMMDD_HH.json`;
    return e;
  }
  if (e["kind"] === "station" && network !== undefined) {
    const p = STATION_PARSERS[network];
    if (p === undefined) throw new Error(`autoEntry: no station parser for ${network}`);
    e["parser"] = structuredClone(p);
    if (e["history"] === true) e["fetch_at"] = ["08:30Z", "12:30Z"];
    return e;
  }
  // a listed backup page or a resort report: json-path on the endpoint, value and stamp
  if (e["kind"] === "station" && e["history"] === true) {
    // a series page with history (fixture 8): dated rows, fetched at fixed UTC times like the D21 stations
    e["parser"] = {
      engine: "json-path@1",
      extract: {
        rows: "$.rows",
        day: { path: "@.d", format: "YYYY-MM-DD" },
        value: { path: "@.mm", type: "string" },
      },
    };
    e["fetch_at"] = ["08:30Z", "12:30Z"];
    return e;
  }
  e["parser"] = { engine: "json-path@1", extract: { value: "$.newSnow", stamp: "$.updatedAt" } };
  const day = e["day"] as { tz: string; ends_at: string };
  const [h, m] = day.ends_at.split(":").map(Number) as [number, number];
  const hh = (x: number) => String(((x % 24) + 24) % 24).padStart(2, "0");
  e["report"] = {
    field: "value",
    stamp: "stamp",
    tz: e["tz"],
    stamp_window: [
      `${hh(h)}:${String(m).padStart(2, "0")}`,
      `${hh(h + 6)}:${String(m).padStart(2, "0")}`,
    ],
  };
  return e;
}

/** `doc` with the listed ids (default: every manual entry) made auto. */
export function autoDoc<T extends { sources: Obj[] }>(doc: T, ids?: readonly number[]): T {
  const want = ids === undefined ? null : new Set(ids);
  return {
    ...doc,
    sources: doc.sources.map((e) =>
      want === null || want.has(e["id"] as number) ? autoEntry(e) : structuredClone(e),
    ),
  };
}

/** The §3.9 lock of a document (parser_hash null for manual entries). */
export function lockOf(doc: { sources: Obj[] }): {
  version: 1;
  entries: Record<string, { sha256: string; parser_hash: string | null }>;
} {
  const entries: Record<string, { sha256: string; parser_hash: string | null }> = {};
  for (const e of doc.sources) {
    if (e["status"] !== "enabled" && e["status"] !== "retired") continue;
    entries[String(e["id"])] = {
      sha256: lockHash(e),
      parser_hash:
        e["settlement"] === "manual"
          ? null
          : createHash("sha256").update(canon(e["parser"]), "utf8").digest("hex"),
    };
  }
  return { version: 1, entries };
}

let n = 0;
/**
 * The admin sources fixture (or `doc`) with the listed ids made auto (default: 7 and its backup 8, the sources the
 * create-market tests use), written with its lock as sources.yaml + sources.lock.json in a fresh subdir of `dir`.
 */
export function writeAutoAdminSources(
  dir: string,
  ids: readonly number[] = [7, 8],
  doc?: { sources: Obj[] },
): { sources: string; lock: string } {
  const base =
    doc ??
    (parseYaml(
      readFileSync(join(import.meta.dirname, "..", "fixtures", "admin", "sources.yaml"), "utf8"),
    ) as { sources: Obj[] });
  const out = autoDoc(base, ids);
  const sub = join(dir, `auto-sources-${n++}`);
  mkdirSync(sub, { recursive: true });
  const sources = join(sub, "sources.yaml");
  const lock = join(sub, "sources.lock.json");
  writeFileSync(sources, stringifyYaml(out));
  writeFileSync(lock, JSON.stringify(lockOf(out)));
  return { sources, lock };
}

/**
 * §20.15 devnet hybrid: `doc` with the listed DEPTH_GAIN ids made auto AND `hand_fallback: true` (the checkers settle;
 * settle-manual may propose with --fallback). Same id, name, url: the rules text is unchanged.
 */
export function hybridDoc<T extends { sources: Obj[] }>(doc: T, ids: readonly number[]): T {
  const out = autoDoc(doc, ids);
  for (const e of out.sources) if (ids.includes(e["id"] as number)) e["hand_fallback"] = true;
  return out;
}
