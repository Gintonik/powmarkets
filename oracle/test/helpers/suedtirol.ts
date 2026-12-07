// South Tyrol (Bolzano) depth reader test inputs (docs/oracle.md §20.21). Written from the spec only.
//
// Real samples (oracle/test/fixtures/depth/suedtirol-meteo/, saved by the 2026-12-04 research run; see README.md):
//   timeseries-61690SF-20261202-20261205.json  Abtei Piz La Ila (2050 m), 364 rows 2026-12-02 00:00 .. 12-04 12:30 CET
//   timeseries-74200MS-20261203-20261205.json  Seiser Alm Zallinger (2055 m), 220 rows 2026-12-03 00:00 .. 12-04 12:30 CET
//   stations-20261204.json                     the province's station list (GeoJSON, EPSG:25832 + LAT/LONG)
// Body (spec): a JSON array of {"DATE": "YYYY-MM-DDTHH:MM:SS(CET|CEST)", "VALUE": <number|null>}, newest first, on the
// 10-minute grid; CET = UTC+01:00, CEST = UTC+02:00 and the label must match Europe/Rome at that instant.
// The exact fetch time of the saved samples was not recorded; their newest row is 2026-12-04 12:30 CET (11:30Z), so
// the tests read them with REAL_FETCHED_AT = 11:40Z (any time from 11:20Z on admits that row: fetched_at + 10 min).
//
// Europe/Rome offsets are computed HERE by the EU rule (summer time from the last Sunday of March 01:00Z to the last
// Sunday of October 01:00Z), not with Intl, so the tests are an independent check of the reader's zone handling.
//
// INTERFACES (the spec names only suedtirolEndpointFor; the rest were matched to the dev's names on 2026-12-04;
// resolved by name here so a change is one line):
//   src/depth-readers.ts   suedtirolDepth(text, { stationId, url, fetchedAtMs }): DepthParse (throws on refusal; the
//                          body has no station field, so the station code and the window start come from the request
//                          URL: the spec's window [FROM 00:00 local, fetched_at + 10 min])
//   src/depth-snapshots.ts suedtirolWindowDates(slotMs): { from, to }
//   src/depth-snapshots.ts suedtirolUrl(scode: string, slotMs: number): string            (as nwacUrl)
//   src/depth-snapshots.ts suedtirolRoundUrl(endpoint: string, slotMs: number): string | null (as nwacRoundUrl)
//   src/sources.ts         suedtirolEndpointFor(scode: string): string   (named by the spec)
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RawResponse } from "../../src/adapter.ts";
import { swobDoc, type Doc, type Obj } from "./depth.ts";
import { FIXTURES } from "./paths.ts";

export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
export const utc = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number =>
  Date.UTC(y, mo - 1, d, h, mi, s);

export const HOST = "geoservices.buergernetz.bz.it";
export const FIX_DIR = join(FIXTURES, "depth", "suedtirol-meteo");
export const FILE_61690SF = "timeseries-61690SF-20261202-20261205.json";
export const FILE_74200MS = "timeseries-74200MS-20261203-20261205.json";
export const FILE_STATIONS = "stations-20261204.json";
/** Derived (not real) bodies for refusal cases; see README.md. */
export const DERIVED = {
  cestInDecember: "derived-74200MS-cest-label-in-december.json",
  ascending: "derived-74200MS-ascending.json",
  duplicate: "derived-74200MS-duplicate-row.json",
  exponent: "derived-74200MS-exponent-value.json",
  empty: "derived-empty-array.json",
} as const;
export const fixtureText = (name: string): string => readFileSync(join(FIX_DIR, name), "utf8");
/** The assumed fetch time of the two real samples (their newest row is 11:30Z). */
export const REAL_FETCHED_AT = utc(2026, 12, 4, 11, 40);

// ------------------------------------------------------------------------------------------------ Europe/Rome

/** 01:00Z on the last Sunday of month `m` (1-12) of year `y`. */
function lastSunday01Z(y: number, m: number): number {
  const lastDay = Date.UTC(y, m, 0); // day 0 of the next month = the last day of month m
  return lastDay - new Date(lastDay).getUTCDay() * DAY + HOUR;
}
/** The Europe/Rome UTC offset in hours at instant `ms` (EU rule since 1996): 1 (CET) or 2 (CEST). */
export function romeOffsetH(ms: number): 1 | 2 {
  const y = new Date(ms).getUTCFullYear();
  return ms >= lastSunday01Z(y, 3) && ms < lastSunday01Z(y, 10) ? 2 : 1;
}
/** The body's DATE text of instant `ms`: local time and the correct label. */
export function romeLabel(ms: number): string {
  const off = romeOffsetH(ms);
  return new Date(ms + off * HOUR).toISOString().slice(0, 19) + (off === 1 ? "CET" : "CEST");
}
/** The Europe/Rome calendar date of `ms` as YYYYMMDD. */
export function romeDate(ms: number): string {
  return new Date(ms + romeOffsetH(ms) * HOUR).toISOString().slice(0, 10).replaceAll("-", "");
}
/** The calendar day after YYYYMMDD. */
export function nextDay(d: string): string {
  const t = Date.UTC(Number(d.slice(0, 4)), Number(d.slice(4, 6)) - 1, Number(d.slice(6, 8))) + DAY;
  return new Date(t).toISOString().slice(0, 10).replaceAll("-", "");
}
/** 00:00 Europe/Rome of YYYYMMDD, as UTC ms. */
export function romeMidnight(d: string): number {
  const wall = Date.UTC(Number(d.slice(0, 4)), Number(d.slice(4, 6)) - 1, Number(d.slice(6, 8)));
  for (const off of [1, 2] as const)
    if (romeOffsetH(wall - off * HOUR) === off) return wall - off * HOUR;
  throw new Error(`no local midnight for ${d}`);
}
/** The instant of a DATE text in the spec form; throws on anything else (test inputs only). */
export function instantOf(date: string): number {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(CET|CEST)$/.exec(date);
  if (m === null) throw new Error(`not a spec DATE: ${date}`);
  const off = m[7] === "CET" ? 1 : 2;
  return Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) - off * HOUR;
}

// ------------------------------------------------------------------------------------------------ URL

/** The §20.21 request window of a round at `slotMs`: FROM = Rome date of slot − 32 h, TO = Rome date of slot + 1 day. */
export function windowOf(slotMs: number): { from: string; to: string } {
  return { from: romeDate(slotMs - 32 * HOUR), to: nextDay(romeDate(slotMs)) };
}
/** The §20.21 URL, built by hand. */
export const urlFor = (scode: string, from: string, to: string): string =>
  `https://${HOST}/services/meteo/v1/timeseries?station_code=${scode}&sensor_code=HS&date_from=${from}&date_to=${to}`;
export const urlAt = (scode: string, slotMs: number): string => {
  const w = windowOf(slotMs);
  return urlFor(scode, w.from, w.to);
};
/** The entry's endpoint template (§20.21: FROM_DATE and TO_DATE placeholders). */
export const endpointOf = (scode: string): string => urlFor(scode, "FROM_DATE", "TO_DATE");
/** {scode, from, to} of a URL in the exact §20.21 form, or null. */
export function parseUrl(url: string): { scode: string; from: string; to: string } | null {
  const m =
    /^https:\/\/geoservices\.buergernetz\.bz\.it\/services\/meteo\/v1\/timeseries\?station_code=([0-9]{5}[A-Z]{2})&sensor_code=HS&date_from=(\d{8})&date_to=(\d{8})$/.exec(
      url,
    );
  return m === null ? null : { scode: m[1]!, from: m[2]!, to: m[3]! };
}

// ------------------------------------------------------------------------------------------------ bodies

/** One body row as raw text: the DATE string and the raw VALUE token ("26.8", "null", "2.68e1", …). */
export interface Row {
  date: string;
  value: string;
}
/** The rows of a body in the real byte style (one key per line). */
export function rowsOf(text: string): Row[] {
  return [...text.matchAll(/\{\n"DATE":"([^"\n]*)",\n"VALUE":([^\n]*)\n\}/g)].map((m) => ({
    date: m[1]!,
    value: m[2]!,
  }));
}
/** A body in the real byte style: `[\n{\n"DATE":"…",\n"VALUE":…\n},\n…\n]`, no final newline. */
export function bodyOf(rows: Row[]): string {
  if (rows.length === 0) return "[]";
  return `[\n${rows.map((r) => `{\n"DATE":"${r.date}",\n"VALUE":${r.value}\n}`).join(",\n")}\n]`;
}
/** The rows of a saved sample. */
export const fixtureRows = (name: string): Row[] => rowsOf(fixtureText(name));
/** A saved sample as a map instant → raw VALUE token. */
export function fixtureValues(name: string): Map<number, string> {
  return new Map(fixtureRows(name).map((r) => [instantOf(r.date), r.value]));
}
/**
 * Synthetic rows on the 10-minute grid for from ≤ t ≤ to, NEWEST FIRST, labelled by Europe/Rome; `value(t)` gives the
 * raw token (`undefined` leaves the row out).
 */
export function series(from: number, to: number, value: (t: number) => string | undefined): Row[] {
  const out: Row[] = [];
  const step = 10 * MIN;
  for (let t = Math.floor(to / step) * step; t >= from; t -= step) {
    const v = value(t);
    if (v !== undefined) out.push({ date: romeLabel(t), value: v });
  }
  return out;
}
/** The body of a §20.21 request as the station would answer it at `fetchedAt`: saved rows in [FROM 00:00, fetchedAt]. */
export function bodyForUrl(url: string, fetchedAt: number, name = FILE_61690SF): string {
  const u = parseUrl(url);
  if (u === null) throw new Error(`not a §20.21 URL: ${url}`);
  const lo = romeMidnight(u.from);
  return bodyOf(
    fixtureRows(name).filter((r) => instantOf(r.date) >= lo && instantOf(r.date) <= fetchedAt),
  );
}

/** mm = floor(cm × 10) on the decimal string (independent; non-negative tokens only). */
export function mmOf(tok: string): number {
  const m = /^(\d{1,4})(?:\.(\d{1,3}))?$/.exec(tok);
  if (m === null) throw new Error(`not a non-negative spec token: ${tok}`);
  return Number(m[1]) * 10 + Number((m[2] ?? "0").charAt(0));
}

export function rawResponse(
  body: string,
  url: string,
  fetchedAt: number,
  status = 200,
): RawResponse {
  const b = Buffer.from(body, "utf8");
  return {
    url,
    final_url: url,
    status,
    headers: { "content-type": "application/json" },
    body: b,
    body_sha256: createHash("sha256").update(b).digest("hex"),
    fetched_at_ms: fetchedAt,
  };
}

// ------------------------------------------------------------------------------------------------ entries

export const SUED_ID = 70; // manual, Piz La Ila (61690SF)
export const SUED_AUTO_ID = 570; // its automatic twin
export const SUED_HYBRID_ID = 571; // automatic with hand_fallback (§20.15)
export const SUED_74_ID = 72; // manual, Seiser Alm Zallinger (74200MS)
export const PUBLISHER = "Provincia autonoma di Bolzano - Ufficio Idrografico";
export const PARSER = { engine: "suedtirol-hs@1", extract: { field: "HS" } };

const STATIONS: Record<string, Obj> = {
  // values from stations-20261204.json (NAME_D, LAT, LONG, ALT); resort points illustrative, distances by the §3.9
  // haversine (R 6371.0088 km)
  "61690SF": {
    resort: "Alta Badia",
    name: "Südtirol Meteo Piz La Ila",
    url: "https://meteo.provincia.bz.it/stazioni-meteo-montagna.asp",
    resort_lat: 46.5869,
    resort_lon: 11.9006,
    resort_base_m: 1324,
    resort_top_m: 2550,
    station: {
      name: "Abtei Piz La Ila",
      lat: 46.565,
      lon: 11.9036,
      elevation_m: 2050,
      distance_km: 2.45,
    },
  },
  "74200MS": {
    resort: "Val Gardena",
    name: "Südtirol Meteo Seiser Alm Zallinger",
    url: "https://meteo.provincia.bz.it/stazioni-meteo-montagna.asp",
    resort_lat: 46.54,
    resort_lon: 11.67,
    resort_base_m: 1236,
    resort_top_m: 2518,
    station: {
      name: "Seiser Alm Zallinger",
      lat: 46.5119,
      lon: 11.6888,
      elevation_m: 2055,
      distance_km: 3.44,
    },
  },
};

/** A manual suedtirol-meteo DEPTH_GAIN entry (days end 08:00 Europe/Rome = 07:00Z in winter). */
export function suedtirolEntry(o: { id?: number; scode?: "61690SF" | "74200MS" } = {}): Obj {
  const scode = o.scode ?? "61690SF";
  const s = structuredClone(STATIONS[scode]!);
  const id = o.id ?? (scode === "61690SF" ? SUED_ID : SUED_74_ID);
  return {
    id,
    key: `suedtirol-example-${scode.toLowerCase()}-${String(id)}`,
    status: "enabled",
    settlement: "manual",
    kind: "station",
    resort: s["resort"],
    region: "Testland",
    name: s["name"],
    publisher: PUBLISHER,
    url: s["url"],
    named_by_resort: false,
    notes: "Province of Bolzano hydrographic office station (CC0); not run by the resort (§20.21).",
    resort_lat: s["resort_lat"],
    resort_lon: s["resort_lon"],
    resort_base_m: s["resort_base_m"],
    resort_top_m: s["resort_top_m"],
    station: { ...(s["station"] as Obj), network: "suedtirol-meteo", station_id: scode },
    history: true,
    metric: "DEPTH_GAIN",
    tz: "Europe/Rome",
    day: { tz: "Europe/Rome", ends_at: "08:00", label: "end" },
    units: "cm",
    decimal_comma: false,
    encoding: "utf8",
    markers: { zero: [], trace: [], missing: [], not_final: [] },
    max_daily_mm: 1000,
    max_hs_mm: 4000,
    allowed_hosts: [HOST],
    endpoint: endpointOf(scode),
  };
}
/** The automatic twin (§20.14.1): new id, settlement auto, the pinned parser, publish_lag_min 180 (R2 default). */
export function suedtirolAutoEntry(o: { id?: number; scode?: "61690SF" | "74200MS" } = {}): Obj {
  const e = suedtirolEntry({ id: o.id ?? SUED_AUTO_ID, scode: o.scode ?? "61690SF" });
  e["settlement"] = "auto";
  e["parser"] = structuredClone(PARSER);
  e["publish_lag_min"] = 180;
  delete e["notes"];
  return e;
}
/** The hybrid (§20.15): the auto entry with hand_fallback: true. */
export function suedtirolHybridEntry(o: { id?: number } = {}): Obj {
  const e = suedtirolAutoEntry({ id: o.id ?? SUED_HYBRID_ID });
  e["hand_fallback"] = true;
  return e;
}
/** swobDoc() (admin fixture + depth entries + SWOB 46) plus the given entries (default: 70 and 570). */
export function suedtirolDoc(entries: Obj[] = [suedtirolEntry(), suedtirolAutoEntry()]): Doc {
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
  throw new Error(`no export ${exact} (or matching ${String(re)}) in the depth modules`);
}
export interface SReading {
  at_ms: number;
  mm?: number;
  invalid?: string;
}
export interface SParse {
  readings: SReading[];
  through_ms: number | null;
  stamps: number[];
}
export interface ReadOpts {
  /** the request's date_from (the window starts at its 00:00 Europe/Rome) */
  dateFrom: string;
  /** the request's date_to (default: date_from + 2 days) */
  dateTo?: string;
  /** the body's fetch time (rows up to fetched_at + 10 min) */
  fetchedAtMs: number;
  /** the station asked for (default 61690SF) */
  stationId?: string;
  /** the request URL as given to the reader (default: the §20.21 URL of stationId, dateFrom, dateTo) */
  url?: string;
}
/** The reader: suedtirolDepth(text, {stationId, url, fetchedAtMs}) → DepthParse; throws on refusal. */
export async function suedtirolReader(): Promise<(text: string, o: ReadOpts) => SParse> {
  const m = (await import("../../src/depth-readers.ts")) as unknown as Obj;
  const f = pick(
    [m],
    "suedtirolDepth",
    /suedtirol/i,
    /url|request|endpoint|window|mm|cm/i,
  ) as unknown as (t: string, e: Obj) => SParse;
  return (text, o) => {
    const stationId = o.stationId ?? "61690SF";
    const url = o.url ?? urlFor(stationId, o.dateFrom, o.dateTo ?? nextDay(nextDay(o.dateFrom)));
    return f(text, { stationId, url, fetchedAtMs: o.fetchedAtMs });
  };
}
/** The URL builder: (scode, slotMs) → URL. */
export async function suedtirolUrlBuilder(): Promise<(scode: string, slotMs: number) => string> {
  const a = (await import("../../src/depth-snapshots.ts")) as unknown as Obj;
  const b = (await import("../../src/depth-readers.ts")) as unknown as Obj;
  const f = pick([a, b], "suedtirolUrl", /suedtirol.*url/i, /round|endpoint/i) as unknown as (
    s: string,
    t: number,
  ) => string;
  return (scode, slotMs) => f(scode, slotMs);
}
/** The round URL from an entry's endpoint: (endpoint, slotMs) → URL | null. */
export async function suedtirolRoundUrlFn(): Promise<
  (endpoint: string, slotMs: number) => string | null
> {
  const a = (await import("../../src/depth-snapshots.ts")) as unknown as Obj;
  const f = pick([a], "suedtirolRoundUrl", /suedtirol.*round/i) as unknown as (
    e: string,
    t: number,
  ) => string | null;
  return (endpoint, slotMs) => f(endpoint, slotMs);
}
/** suedtirolEndpointFor(scode) of src/sources.ts (named by the spec). */
export async function suedtirolEndpointFn(): Promise<(scode: string) => string> {
  const m = (await import("../../src/sources.ts")) as unknown as Obj;
  const f = m["suedtirolEndpointFor"];
  if (typeof f !== "function") throw new Error("src/sources.ts has no export suedtirolEndpointFor");
  return f as (scode: string) => string;
}
/** The valid readings (a number in whole mm, not marked invalid). */
export const validOf = (p: SParse): { at_ms: number; mm: number }[] =>
  p.readings
    .filter((r) => typeof r.mm === "number" && r.invalid === undefined)
    .map((r) => ({ at_ms: r.at_ms, mm: r.mm! }));
