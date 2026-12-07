// Lawinenwarndienst Bayern depth reader test inputs (docs/oracle.md §20.24). Written from the spec only.
//
// Real samples (oracle/test/fixtures/depth/lwd-bayern/, saved by the 2026-12-04 build run, see README.md):
//   weatherWeb-2.json   Osterfelder (1800 m), 409 rows 2026-12-02 00:10 .. 12-04 20:10 (local clock, fixed CET)
//   weatherWeb-8.json   Fellhorn (1610 m), 408 rows (one 10-minute row, 02:20 on 12-02, is missing)
//   weatherWeb-14.json  Schneibsteinhaus (1670 m), 409 rows
//   stations-20261204.json  the station list (20 stations)
// Body (spec): a JSON array of objects, ascending by TS ("YYYY-MM-DD HH:MM:SS", no zone marker, read as UTC+01:00
// all year), each with ID (the station id as text), HS (cm: a number, null, or absent) and ignored keys.
// The samples were fetched 2026-12-04 about 19:29Z (newest row 20:10 CET = 19:10Z), so the tests read them with
// REAL_FETCHED_AT = 19:29:14Z.
//
// Everything about time is computed HERE by hand (UTC+01:00, no Intl, no zone database), so the tests are an
// independent check of the reader's fixed-offset rule.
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

export const HOST = "api-la-dok.bayern.de";
export const FIX_DIR = join(FIXTURES, "depth", "lwd-bayern");
export const fixtureName = (id: number | string): string => `weatherWeb-${String(id)}.json`;
export const FILE_STATIONS = "stations-20261204.json";
export const fixtureText = (name: string): string => readFileSync(join(FIX_DIR, name), "utf8");
/** The fetch time of the three real samples (Date headers 19:29:11-19:29:14Z). */
export const REAL_FETCHED_AT = utc(2026, 12, 4, 19, 29, 14);

/** The §20.24 endpoint of a station, by hand. */
export const urlOf = (id: string | number): string =>
  `https://${HOST}/public/weatherWeb/${String(id)}`;
export const endpointOf = urlOf;

// ------------------------------------------------------------------------------------------------ time

/** The instant of a TS text "YYYY-MM-DD HH:MM:SS" read as UTC+01:00 (the §20.24 rule). */
export function instantOf(ts: string): number {
  const m = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)$/.exec(ts);
  if (m === null) throw new Error(`not a spec TS: ${ts}`);
  return Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) - HOUR;
}
/** The TS text of an instant (UTC+01:00). */
export const tsOf = (ms: number): string =>
  new Date(ms + HOUR).toISOString().slice(0, 19).replace("T", " ");

// ------------------------------------------------------------------------------------------------ bodies

/** One body row: its TS, the raw HS token ("41.2", "null", "2.68e1", ... ; undefined = no HS key) and its ID. */
export interface Row {
  ts: string;
  hs: string | undefined;
  id: string;
}
/** The rows of a body in the real byte style (compact JSON, one object per row). */
export function rowsOf(text: string): Row[] {
  const out: Row[] = [];
  for (const m of text.matchAll(/\{[^{}]*\}/g)) {
    const o = m[0];
    out.push({
      ts: /"TS":"([^"]*)"/.exec(o)![1]!,
      hs: /"HS":([^,}]*)/.exec(o)?.[1],
      id: /"ID":"([^"]*)"/.exec(o)![1]!,
    });
  }
  return out;
}
/** One row as the service writes it (key order as the station-2 sample; wind keys omitted). */
export function rowText(r: Row, extra = ""): string {
  const hs = r.hs === undefined ? "" : `"HS":${r.hs},`;
  return `{"_id":"6b0f565c2436566ee734ee96","ID":"${r.id}","TS":"${r.ts}",${hs}"STATID":"0","TL":2.1,"TO":-14.3${extra},"__v":0}`;
}
/** A body from rows: a compact JSON array, no final newline (as served). */
export const bodyOf = (rows: Row[]): string => `[${rows.map((r) => rowText(r)).join(",")}]`;
/** The rows of a saved sample. */
export const fixtureRows = (id: number | string): Row[] => rowsOf(fixtureText(fixtureName(id)));
/**
 * Synthetic rows on the 10-minute grid for from <= t <= to (ASCENDING); `hs(t)` gives the raw token, `null` writes
 * `"HS":null` and `undefined` leaves the HS key out.
 */
export function series(
  id: string,
  from: number,
  to: number,
  hs: (t: number) => string | null | undefined,
): Row[] {
  const out: Row[] = [];
  const step = 10 * MIN;
  for (let t = Math.ceil(from / step) * step; t <= to; t += step) {
    const v = hs(t);
    out.push({ ts: tsOf(t), hs: v === null ? "null" : v, id });
  }
  return out;
}

/**
 * A saved sample as the station would have answered at `fetchedAt`: the rows (byte for byte) published by then, i.e.
 * with a time up to `fetchedAt - lagMs` (the service lags about 15-20 minutes).
 */
export function bodyAt(id: number | string, fetchedAt: number, lagMs = 15 * MIN): string {
  const raw = [...fixtureText(fixtureName(id)).matchAll(/\{[^{}]*\}/g)].map((m) => m[0]);
  const keep = raw.filter((o) => instantOf(/"TS":"([^"]*)"/.exec(o)![1]!) <= fetchedAt - lagMs);
  return `[${keep.join(",")}]`;
}

/** mm = cm x 10 cut toward zero on the decimal string (independent of the reader; tokens `-?d+(.d+)?`). */
export function mmOf(tok: string): number {
  const m = /^(-?)(\d{1,4})(?:\.(\d+))?$/.exec(tok);
  if (m === null) throw new Error(`not a spec token: ${tok}`);
  const v = Number(m[2]) * 10 + Number((m[3] ?? "0").charAt(0));
  return m[1] === "-" ? 0 - v : v;
}

export function rawResponse(
  body: string,
  url: string,
  fetchedAt: number,
  o: { status?: number; finalUrl?: string; contentType?: string } = {},
): RawResponse {
  const b = Buffer.from(body, "utf8");
  return {
    url,
    final_url: o.finalUrl ?? url,
    status: o.status ?? 200,
    headers: { "content-type": o.contentType ?? "application/json; charset=utf-8" },
    body: b,
    body_sha256: createHash("sha256").update(b).digest("hex"),
    fetched_at_ms: fetchedAt,
  };
}

/** Real 08:00 CET anchors (07:00Z; lower median of the 25 readings within +-120 min), computed by hand from the samples. */
export const REAL_ANCHORS: Record<string, Record<string, number>> = {
  "2": { "2026-12-02": 427, "2026-12-03": 413, "2026-12-04": 412 },
  "8": { "2026-12-02": 345, "2026-12-03": 335, "2026-12-04": 335 },
  "14": { "2026-12-02": 204, "2026-12-03": 203, "2026-12-04": 203 },
};
/** The newest valid reading of each sample (2026-12-04 20:10 CET = 19:10Z), in mm. */
export const REAL_NEWEST: Record<string, number> = { "2": 412, "8": 331, "14": 204 };

// ------------------------------------------------------------------------------------------------ entries

export const LWD_ID = 80; // manual, Osterfelder (2)
export const LWD_AUTO_ID = 580; // its automatic twin
export const LWD_HYBRID_ID = 581; // automatic with hand_fallback (§20.15)
export const LWD_8_ID = 82; // manual, Fellhorn (8)
export const PUBLISHER = "Lawinenwarndienst Bayern";
export const PARSER = { engine: "lwd-bayern-hs@1", extract: { field: "HS" } };
export const CONSENT = {
  date: "2026-12-04",
  ref: "granted by phone to the owner, 2026-12-04",
};

type StationId = "2" | "8" | "14";
const STATIONS: Record<StationId, Obj> = {
  // positions and sensor elevations from stations-20261204.json (altitudeSnowheight); resort points illustrative,
  // distances by the §3.9 haversine (R 6371.0088 km)
  "2": {
    resort: "Garmisch-Classic",
    name: "Lawinenwarndienst Bayern Osterfelder (2)",
    resort_lat: 47.47,
    resort_lon: 11.06,
    resort_base_m: 720,
    resort_top_m: 2050,
    station: {
      name: "Osterfelder",
      lat: 47.42977910049967,
      lon: 11.059899704272539,
      elevation_m: 1800,
      distance_km: 4.47,
    },
  },
  "8": {
    resort: "Oberstdorf",
    name: "Lawinenwarndienst Bayern Fellhorn (8)",
    resort_lat: 47.4,
    resort_lon: 10.28,
    resort_base_m: 830,
    resort_top_m: 2224,
    station: {
      name: "Fellhorn",
      lat: 47.33965101440202,
      lon: 10.219891000598096,
      elevation_m: 1610,
      distance_km: 8.09,
    },
  },
  "14": {
    resort: "Berchtesgaden",
    name: "Lawinenwarndienst Bayern Schneibsteinhaus (14)",
    resort_lat: 47.58,
    resort_lon: 13.02,
    resort_base_m: 630,
    resort_top_m: 1874,
    station: {
      name: "Schneibsteinhaus",
      lat: 47.572,
      lon: 13.04,
      elevation_m: 1670,
      distance_km: 1.74,
    },
  },
};

/** A manual lwd-bayern DEPTH_GAIN entry (days end 08:00 Europe/Berlin = 07:00Z in winter), with consent unless null. */
export function lwdEntry(
  o: { id?: number; sid?: StationId; consent?: Obj | null; status?: string } = {},
): Obj {
  const sid = o.sid ?? "2";
  const s = structuredClone(STATIONS[sid]);
  const id = o.id ?? (sid === "2" ? LWD_ID : sid === "8" ? LWD_8_ID : 84);
  const e: Obj = {
    id,
    key: `lwd-bayern-example-${sid}-${String(id)}`,
    status: o.status ?? "enabled",
    settlement: "manual",
    kind: "station",
    resort: s["resort"],
    region: "Testland",
    name: s["name"],
    publisher: PUBLISHER,
    url: `https://lawinenwarndienst.bayern.de/webclient/weather-station/${sid}`,
    named_by_resort: false,
    notes: "Lawinenwarndienst Bayern station; not run by the resort (§20.24).",
    resort_lat: s["resort_lat"],
    resort_lon: s["resort_lon"],
    resort_base_m: s["resort_base_m"],
    resort_top_m: s["resort_top_m"],
    station: { ...(s["station"] as Obj), network: "lwd-bayern", station_id: sid },
    history: true,
    metric: "DEPTH_GAIN",
    tz: "Europe/Berlin",
    day: { tz: "Europe/Berlin", ends_at: "08:00", label: "end" },
    units: "cm",
    decimal_comma: false,
    encoding: "utf8",
    markers: { zero: [], trace: [], missing: [], not_final: [] },
    max_daily_mm: 1000,
    max_hs_mm: 4000,
    allowed_hosts: [HOST],
    endpoint: urlOf(sid),
  };
  if (o.consent !== null) e["consent"] = structuredClone(o.consent ?? CONSENT);
  return e;
}
/** The automatic twin (§20.14.1): new id, settlement auto, the pinned parser, publish_lag_min 180 (R2 default). */
export function lwdAutoEntry(
  o: { id?: number; sid?: StationId; consent?: Obj | null; status?: string } = {},
): Obj {
  const e = lwdEntry({ ...o, id: o.id ?? LWD_AUTO_ID });
  e["settlement"] = "auto";
  e["parser"] = structuredClone(PARSER);
  e["publish_lag_min"] = 180;
  delete e["notes"];
  return e;
}
/** The hybrid (§20.15): the auto entry with hand_fallback: true. */
export function lwdHybridEntry(o: { id?: number } = {}): Obj {
  const e = lwdAutoEntry({ id: o.id ?? LWD_HYBRID_ID });
  e["hand_fallback"] = true;
  return e;
}
/** swobDoc() (admin fixture + depth entries + SWOB 46) plus the given entries (default: the auto entry 580 alone: one source per station, §20.24). */
export function lwdDoc(entries: Obj[] = [lwdAutoEntry()]): Doc {
  const d = swobDoc();
  d.sources.push(...entries);
  return d;
}
