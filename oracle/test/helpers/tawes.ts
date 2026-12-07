// GeoSphere TAWES test inputs (docs/oracle.md §20.20, "GeoSphere TAWES reader"). Written from the spec only.
//
// Real samples (test/fixtures/depth/geosphere-tawes/, see its README): CSV bodies of the dataset API for station
// 8989044 (HAHNENKAMM/SONNENRAST, 1667 m; 2026-12-02T07:00 .. 2026-12-04T11:00Z) and 11311 (ST.ANTON/ARLBERG,
// 1304 m; 2026-12-03T03:00 .. 2026-12-04T11:00Z, exactly the 32 h window of a round in the hour 11:00Z), plus
// derived bodies for the refusal cases.
//
// The §20.20 URL is built here BY HAND (template literal), so the tests are an independent check of the builder:
//   https://dataset.api.hub.geosphere.at/v1/station/historical/tawes-v1-10min?parameters=SCHNEE&station_ids=<ID>
//   &start=<FROM>&end=<TO>&output_format=csv, <FROM>/<TO> = YYYY-MM-DDTHH:MM (UTC, ':' unencoded),
//   TO = the slot floored to the hour, FROM = TO - 32 h.
//
// GUESSED INTERFACES (the spec fixes only network geosphere-tawes, engine geosphere-tawes-depth@1 / SCHNEE, parser
// depth-geosphere-tawes@1, tawesEndpointFor(id), the endpoint tokens FROM_ISO / TO_ISO and the format file name;
// everything else mirrors the nwac names, resolved by name below so a different export name is a one-line change):
//   src/depth-readers.ts   tawesDepth(text: string, expect: { stationId: string }): DepthParse  (throws on refusal)
//   src/depth-snapshots.ts tawesRoundUrl(endpoint: string, slotMs: number): string | null       (as nwacRoundUrl)
//   src/sources.ts         tawesEndpointFor(id): string                                         (as nwacEndpointFor)
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RawResponse } from "../../src/adapter.ts";
import { swobDoc, type Doc, type Obj } from "./depth.ts";
import { FIXTURES } from "./paths.ts";

export const HOST = "dataset.api.hub.geosphere.at";
export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
export const utc = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number =>
  Date.UTC(y, mo - 1, d, h, mi, s);

export const TAWES_DIR = join(FIXTURES, "depth", "geosphere-tawes");
export const F_8989044 = "historical-8989044-20261202T0700-20261204T1100.csv";
export const F_11311 = "historical-11311-20261203T0300-20261204T1100.csv";
export const fixture = (name: string): string => readFileSync(join(TAWES_DIR, name), "utf8");
export const REAL_8989044_TEXT: string = fixture(F_8989044);
export const REAL_11311_TEXT: string = fixture(F_11311);
export const realText = (id: 8989044 | 11311): string =>
  id === 8989044 ? REAL_8989044_TEXT : REAL_11311_TEXT;

export const HEADER = "time,station,SCHNEE";

/** `YYYY-MM-DDTHH:MM` (UTC, no seconds, no zone) of an instant: the §20.20 FROM/TO form. */
export const minuteIso = (ms: number): string => new Date(ms).toISOString().slice(0, 16);
/** The row time form `YYYY-MM-DDTHH:MM+00:00`. */
export const rowTime = (ms: number): string => `${minuteIso(ms)}+00:00`;

/** The §20.20 request for station `id` with window end `toMs` (from = to - 32 h), built by hand. */
export function tawesUrlTo(id: number | string, toMs: number): string {
  return (
    `https://${HOST}/v1/station/historical/tawes-v1-10min?parameters=SCHNEE&station_ids=${String(id)}` +
    `&start=${minuteIso(toMs - 32 * HOUR)}&end=${minuteIso(toMs)}&output_format=csv`
  );
}
/** The §20.20 request of a round at slot `slotMs`: to = the slot floored to the hour. */
export const tawesUrlAt = (id: number | string, slotMs: number): string =>
  tawesUrlTo(id, Math.floor(slotMs / HOUR) * HOUR);

/** The entry's endpoint: the template with the FROM_ISO / TO_ISO tokens (§20.20, tawesEndpointFor). */
export const tawesEndpoint = (id: number | string): string =>
  `https://${HOST}/v1/station/historical/tawes-v1-10min?parameters=SCHNEE&station_ids=${String(id)}&start=FROM_ISO&end=TO_ISO&output_format=csv`;

/** {id, from, to} of a URL in the exact §20.20 form, or null. */
export function parseTawesUrl(url: string): { id: string; from: number; to: number } | null {
  const m =
    /^https:\/\/dataset\.api\.hub\.geosphere\.at\/v1\/station\/historical\/tawes-v1-10min\?parameters=SCHNEE&station_ids=([1-9]\d{3,6})&start=(\d{4}-\d\d-\d\dT\d\d:\d\d)&end=(\d{4}-\d\d-\d\dT\d\d:\d\d)&output_format=csv$/.exec(
      url,
    );
  if (m === null) return null;
  return { id: m[1]!, from: Date.parse(`${m[2]!}:00Z`), to: Date.parse(`${m[3]!}:00Z`) };
}

/** The rows of a body: [ms, station text, value text]. Test-side parse of the REAL bodies only. */
export function rowsOf(text: string): [number, string, string][] {
  const lines = text.split("\n");
  if (lines[0] !== HEADER) throw new Error("not a TAWES body");
  return lines
    .slice(1)
    .filter((l) => l !== "")
    .map((l) => {
      const [t, s, v] = l.split(",");
      return [Date.parse(t!.replace("+00:00", "Z")), s!, v!];
    });
}
/** The real rows of station 8989044 or 11311 as a map ms -> value text. */
export function realValues(id: 8989044 | 11311): Map<number, string> {
  return new Map(rowsOf(realText(id)).map(([t, , v]) => [t, v]));
}

/** A row: [ms or a raw time text, value text] (station = the body's id unless `station` is given). */
export type Row = [number | { raw: string }, string] | [number | { raw: string }, string, string];
/** A body in the real shape: the header, then `time,station,value` rows, LF, a final LF. */
export function tawesBody(id: number | string, rows: Row[], header = HEADER): string {
  const lines = rows.map((r) => {
    const t = typeof r[0] === "number" ? rowTime(r[0]) : r[0].raw;
    const st = r.length === 3 ? r[2] : String(id);
    return `${t},${st},${r[1]}`;
  });
  return `${[header, ...lines].join("\n")}\n`;
}
/** Rows on the 10-minute grid from `from` to `to` (both included), values from `v` (undefined leaves the row out). */
export function grid(from: number, to: number, v: (t: number) => string | undefined): Row[] {
  const out: Row[] = [];
  for (let t = Math.ceil(from / (10 * MIN)) * 10 * MIN; t <= to; t += 10 * MIN) {
    const x = v(t);
    if (x !== undefined) out.push([t, x]);
  }
  return out;
}

/**
 * The body the API would give for a §20.20 URL: the real rows of the station (8989044 or 11311) inside
 * [from, to] and not after `publishedTo` (default: no limit). Other station ids get the 8989044 values.
 */
export function bodyForUrl(url: string, publishedTo = Number.MAX_SAFE_INTEGER): string {
  const u = parseTawesUrl(url);
  if (u === null) throw new Error(`not a §20.20 URL: ${url}`);
  const real = realValues(u.id === "11311" ? 11311 : 8989044);
  const last = Math.min(u.to, publishedTo);
  return tawesBody(
    u.id,
    grid(u.from, last, (t) => real.get(t)),
  );
}

export function rawResponse(
  body: string,
  url: string,
  fetchedAt: number,
  status = 200,
  contentType = "text/csv; charset=utf-8", // the API's real Content-Type (observed 2026-12-04)
): RawResponse {
  const b = new Uint8Array(Buffer.from(body, "utf8"));
  return {
    url,
    final_url: url,
    status,
    headers: { "content-type": contentType },
    body: b,
    body_sha256: createHash("sha256").update(b).digest("hex"),
    fetched_at_ms: fetchedAt,
  };
}

/** mm per §20.20 from a value text, computed independently on the decimal string (integer part x 10 + first decimal). */
export function cmTextToMm(v: string): number {
  const m = /^(-?)(\d{1,4})(?:\.(\d{1,3}))?$/.exec(v);
  if (m === null) throw new Error(`not a value token: ${v}`);
  const tenths = Number(m[2]) * 10 + Number((m[3] ?? "0")[0]);
  return m[1] === "-" ? -tenths : tenths;
}

// ------------------------------------------------------------------------------------------------ entries

export const TAWES_ID = 70; // manual, station 8989044 (Kitzbühel / Hahnenkamm)
export const TAWES_AUTO_ID = 570; // its automatic twin (D38: new id)
export const TAWES_PARSER = {
  engine: "geosphere-tawes-depth@1",
  extract: { field: "SCHNEE" },
};

/**
 * A manual geosphere-tawes DEPTH_GAIN entry: Kitzbühel on TAWES 8989044 HAHNENKAMM/SONNENRAST (47.409167 N,
 * 12.359444 E, 1667 m, from metadata-20261204.json). Resort point illustrative (Kitzbühel town, 47.4467 N, 12.3925 E;
 * 4.86 km from the station by the §3.9 haversine); base 800 m, top 2000 m (station inside base - 300 .. top + 300).
 * Days end 08:00 Europe/Vienna (07:00Z in winter). Units cm, no data_tz (not allowed), host exactly the API host.
 * Attribution per §20.20: name "GeoSphere TAWES ...", publisher "GeoSphere Austria", url on data.hub.geosphere.at.
 */
export function tawesEntry(o: { id?: number; stationId?: string; status?: string } = {}): Obj {
  const id = o.id ?? TAWES_ID;
  const sid = o.stationId ?? "8989044";
  return {
    id,
    key: `geosphere-tawes-example-${String(id)}`,
    status: o.status ?? "enabled",
    settlement: "manual",
    kind: "station",
    resort: "Kitzbuehel",
    region: "Alps",
    name: "GeoSphere TAWES Hahnenkamm/Sonnenrast",
    publisher: "GeoSphere Austria",
    url: "https://data.hub.geosphere.at/dataset/tawes-v1-10min",
    named_by_resort: false,
    notes: "GeoSphere Austria TAWES automatic station; not run by the resort (§20.20).",
    resort_lat: 47.4467,
    resort_lon: 12.3925,
    resort_base_m: 800,
    resort_top_m: 2000,
    station: {
      name: "Hahnenkamm/Sonnenrast",
      network: "geosphere-tawes",
      station_id: sid,
      lat: 47.409167,
      lon: 12.359444,
      elevation_m: 1667,
      distance_km: 4.86,
    },
    history: true,
    metric: "DEPTH_GAIN",
    tz: "Europe/Vienna",
    day: { tz: "Europe/Vienna", ends_at: "08:00", label: "end" },
    units: "cm",
    decimal_comma: false,
    encoding: "utf8",
    markers: { zero: [], trace: [], missing: [], not_final: [] },
    max_daily_mm: 1000,
    max_hs_mm: 4000,
    allowed_hosts: [HOST],
    endpoint: tawesEndpoint(sid),
  };
}

/** The automatic twin (§20.14.1): new id, settlement auto, parser block, publish_lag_min 180 (the §20.20 default). */
export function tawesAutoEntry(o: { id?: number; stationId?: string } = {}): Obj {
  const e = tawesEntry({
    id: o.id ?? TAWES_AUTO_ID,
    ...(o.stationId ? { stationId: o.stationId } : {}),
  });
  e["settlement"] = "auto";
  e["parser"] = structuredClone(TAWES_PARSER);
  e["publish_lag_min"] = 180;
  return e;
}

/** swobDoc() (admin fixture + depth entries + SWOB 46) plus the given TAWES entries (default: 70 and 570). */
export function tawesDoc(entries: Obj[] = [tawesEntry(), tawesAutoEntry()]): Doc {
  const d = swobDoc();
  d.sources.push(...entries);
  return d;
}

// ------------------------------------------------------------------------------------------------ interfaces

type Fn = (...a: never[]) => unknown;
function pick(mods: Obj[], exact: string, re: RegExp, not?: RegExp): Fn {
  for (const m of mods) if (typeof m[exact] === "function") return m[exact] as Fn;
  for (const m of mods)
    for (const [k, v] of Object.entries(m))
      if (typeof v === "function" && re.test(k) && !(not?.test(k) ?? false)) return v as Fn;
  throw new Error(`no export ${exact} (or matching ${String(re)}) in the modules`);
}
export interface TawesParse {
  readings: { at_ms: number; mm: number }[];
  through_ms: number | null;
  stamps?: number[];
}
/** The TAWES reader: (text, stationId) -> DepthParse; throws on refusal. */
export async function tawesReader(): Promise<(text: string, id?: string) => TawesParse> {
  const m = (await import("../../src/depth-readers.ts")) as unknown as Obj;
  const f = pick(
    [m],
    "tawesDepth",
    /tawes/i,
    /url|request|endpoint|window|iso|mm|cm/i,
  ) as unknown as (t: string, e: Obj) => TawesParse;
  return (text, id = "11311") => f(text, { stationId: id });
}
/** endpoint template + slot -> URL (as nwacRoundUrl). */
export async function tawesRoundUrlFn(): Promise<
  (endpoint: string, slotMs: number) => string | null
> {
  const a = (await import("../../src/depth-snapshots.ts")) as unknown as Obj;
  const b = (await import("../../src/depth-readers.ts")) as unknown as Obj;
  const f = pick([a, b], "tawesRoundUrl", /tawes.*round.*url/i) as unknown as (
    e: string,
    s: number,
  ) => string | null;
  return (e, s) => f(e, s);
}
/** tawesEndpointFor(id) (§20.20 names it). */
export async function tawesEndpointForFn(): Promise<(id: string) => string> {
  const a = (await import("../../src/sources.ts")) as unknown as Obj;
  const f = pick([a], "tawesEndpointFor", /^tawesEndpointFor$/) as unknown as (i: string) => string;
  return (id) => f(id);
}
