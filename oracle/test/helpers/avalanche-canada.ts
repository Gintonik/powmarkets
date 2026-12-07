// Avalanche Canada depth reader test inputs (docs/oracle.md §20.30). Written from the spec only.
//
// Real samples (oracle/test/fixtures/depth/avalanche-canada/, saved by the 2026-12-05 build run, see README.md):
//   measurements-20-default-20261205T1045Z.json         Blowdown Mid (BC MoTI, 1890 m): the service's default window, 168
//                                                       hourly rows 2026-11-28T11:00Z .. 2026-12-05T10:00Z, newest first,
//                                                       fetched about 10:45Z (no request window, so no URL form to bind)
//   measurements-20-20250210T1100Z-20250211T1900Z.json  the same station for fromDate=2025-02-10T11:00:00Z,
//                                                       toDate=2025-02-11T19:00:00Z: 31 rows (some hours have no row, some
//                                                       rows have no snowHeight key), fetched 2026-12-05 11:22:56Z
//   measurements-20-20240212T1100Z-20240213T1900Z.json  the same station for fromDate=2024-02-12T11:00:00Z,
//                                                       toDate=2024-02-13T19:00:00Z: 24 rows (one without a snowHeight key),
//                                                       fetched 2026-12-05 12:01:21Z (third season, 2023-24)
//   stations-20261205T1044Z.json                        the station list (159 stations)
// The three measurements bodies are the three past seasons 2026-27, 2024-25 and 2023-24 (about 33 KB for the 168 rows).
// Body (spec): a JSON array of row objects, newest first, with stationId (a JSON number), measurementDateTime
// ("YYYY-MM-DDTHH:00:00Z", UTC) and snowHeight (cm: a number, null, or the key absent) and ignored keys.
//
// Everything about time is computed HERE by hand (UTC, no Intl, no zone database).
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

export const HOST = "weather.prod.avalanche.ca";
export const FIX_DIR = join(FIXTURES, "depth", "avalanche-canada");
export const FILE_DEFAULT = "measurements-20-default-20261205T1045Z.json";
export const FILE_2025 = "measurements-20-20250210T1100Z-20250211T1900Z.json";
export const FILE_STATIONS = "stations-20261205T1044Z.json";
export const fixtureText = (name: string): string => readFileSync(join(FIX_DIR, name), "utf8");
export const fixtureBytes = (name: string): Buffer => readFileSync(join(FIX_DIR, name));
/** When the default-window sample was fetched (the file stamp; the newest row is 10:00Z). */
export const DEFAULT_FETCHED_AT = utc(2026, 12, 5, 10, 45);
/** When the 2025 window was fetched (its Date header). */
export const W2025_FETCHED_AT = utc(2026, 12, 5, 11, 22, 56);
/** The request window of the 2025 sample. */
export const W2025_FROM = utc(2025, 2, 10, 11);
export const W2025_TO = utc(2025, 2, 11, 19);
/** The third season (2023-24): window, fetch time (its Date header) and file. */
export const FILE_2024 = "measurements-20-20240212T1100Z-20240213T1900Z.json";
export const W2024_FETCHED_AT = utc(2026, 12, 5, 12, 1, 21);
export const W2024_FROM = utc(2024, 2, 12, 11);
export const W2024_TO = utc(2024, 2, 13, 19);

/** `YYYY-MM-DDTHH:00:00Z` of an instant on the hour, by hand. */
export const isoOf = (ms: number): string => new Date(ms).toISOString().slice(0, 19) + "Z";
/** The entry endpoint of a station (template with the two placeholders), by hand. */
export const endpointOf = (id: string | number): string =>
  `https://${HOST}/stations/${String(id)}/measurements?fromDate=FROM_ISO&toDate=TO_ISO`;
/** The request URL of a round, by hand. */
export const urlOf = (id: string | number, from: number, to: number): string =>
  `https://${HOST}/stations/${String(id)}/measurements?fromDate=${isoOf(from)}&toDate=${isoOf(to)}`;
/** The round URL of a slot by the §20.30 rule: TO = the slot floored to the hour, FROM = TO - 36 h. */
export function roundUrlOf(id: string | number, slotMs: number): string {
  const to = Math.floor(slotMs / HOUR) * HOUR;
  return urlOf(id, to - 36 * HOUR, to);
}
/** The URL the 2025 sample was fetched with. */
export const url2025 = (): string => urlOf(20, W2025_FROM, W2025_TO);

// ------------------------------------------------------------------------------------------------ bodies

/** One body row as the service writes it (key order of the real samples), `snowHeight` as a raw JSON token or absent. */
export interface Row {
  t: number; // the instant (ms)
  sh: string | undefined; // raw token of snowHeight ("56", "null", "5.6e1", '"56"', ...) or undefined = key absent
  id?: string; // raw token of stationId, default "20"
  time?: string; // raw measurementDateTime text, default isoOf(t)
}
export function rowText(r: Row): string {
  const sh = r.sh === undefined ? "" : `"snowHeight":${r.sh},`;
  return `{"stationId":${r.id ?? "20"},"measurementDateTime":"${r.time ?? isoOf(r.t)}","hourlyPrecip":0,${sh}"airTempAvg":-5.1,"airTempMax":-3.1,"airTempMin":-5.1,"relativeHumidity":90.5,"stationPressure":838}`;
}
/** A body from rows: a compact JSON array in the given order, no final newline. */
export const bodyOf = (rows: Row[]): string => `[${rows.map((r) => rowText(r)).join(",")}]`;
/** The parsed rows of a saved sample (by JSON.parse: the test's own reader, independent of the oracle's). */
export const parsedRows = (name: string): Obj[] => JSON.parse(fixtureText(name)) as Obj[];
/** Rows newest first for from <= t <= to on the hour; `sh(t)` gives the raw token (null token = JSON null; undefined = no key). */
export function series(
  from: number,
  to: number,
  sh: (t: number) => string | null | undefined,
  id = "20",
): Row[] {
  const out: Row[] = [];
  for (let t = Math.floor(to / HOUR) * HOUR; t >= from; t -= HOUR) {
    const v = sh(t);
    out.push({ t, sh: v === null ? "null" : v, id });
  }
  return out;
}

/** mm = cm x 10 cut toward zero on the decimal string (independent of the reader; tokens `-?d+(.d+)?`). */
export function mmOf(tok: string): number {
  const m = /^(-?)(\d{1,4})(?:\.(\d+))?$/.exec(tok);
  if (m === null) throw new Error(`not a spec token: ${tok}`);
  const v = Number(m[2]) * 10 + Number((m[3] ?? "0").charAt(0));
  return m[1] === "-" ? 0 - v : v;
}

export function rawResponse(
  body: string | Uint8Array,
  url: string,
  fetchedAt: number,
  o: { status?: number; finalUrl?: string; contentType?: string } = {},
): RawResponse {
  const b = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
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

// ---------------------------------------------------------------- the doctored variants (derived from the real bodies)

/** The real 2025 body with every `"stationId":20` replaced by 21 (a body of another station). */
export const wrongStationBody = (): string =>
  fixtureText(FILE_2025).replaceAll('"stationId":20,', '"stationId":21,');
/** The real 2025 body with the stationId of ONE row (the third) written as the text "20". */
export const stringStationBody = (): string =>
  fixtureText(FILE_2025).replace('"stationId":20,', '"stationId":"20",');
/** The real 2025 body with its second row's time repeated from the first row. */
export function duplicateTimeBody(): string {
  const rows = parsedRows(FILE_2025);
  rows[1]!["measurementDateTime"] = rows[0]!["measurementDateTime"];
  return JSON.stringify(rows);
}
/** The real 2025 body with one time malformed: `bad` replaces the first row's measurementDateTime text. */
export const badTimeBody = (bad: string): string =>
  fixtureText(FILE_2025).replace('"2025-02-11T19:00:00Z"', JSON.stringify(bad));
/** The real 2025 body with one snowHeight token replaced (the row at 2025-02-11T16:00Z, real value 108). */
export const tokenBody = (raw: string): string => {
  const text = fixtureText(FILE_2025);
  const at = text.indexOf('"2025-02-11T16:00:00Z"');
  if (at < 0) throw new Error("row not found");
  const from = text.indexOf('"snowHeight":108', at);
  if (from < 0) throw new Error("snowHeight not found");
  return text.slice(0, from) + `"snowHeight":${raw}` + text.slice(from + '"snowHeight":108'.length);
};
/** The real default body with two rows added after `captureMs` (a body that holds the future). */
export function afterCaptureBody(name: string, extra: Row[]): string {
  const text = fixtureText(name);
  return `[${extra.map((r) => rowText(r)).join(",")},${text.slice(1)}`;
}
/** A body of `n` distinct hourly rows (valid) ending at `end`: used for the row cap. */
export const manyRowsBody = (n: number, end = utc(2026, 12, 5, 10)): string =>
  bodyOf(series(end - (n - 1) * HOUR, end, () => "56"));

// ------------------------------------------------------------------------------------------------ real anchors

/**
 * Real 08:00 America/Vancouver (UTC-7 all year under tz 2026e, MST: 15:00Z) anchors of Blowdown Mid, computed by hand: the lower median of
 * the readings at 13:00Z..17:00Z (five hourly cells, 06:00-10:00 local), in mm. Default sample, by anchor day (UTC date of the 15:00Z).
 */
export const REAL_ANCHORS_DEFAULT: Record<string, number> = {
  "2026-11-28": 600,
  "2026-11-29": 570,
  "2026-11-30": 560,
  "2026-12-01": 580,
  "2026-12-02": 600,
  "2026-12-03": 590,
  "2026-12-04": 570,
};
/** The 2025 window: 02-10 has five readings (lower median 1090 mm); 02-11 has two (13:00, 14:00, 17:00 have no value): no anchor. */
export const REAL_ANCHOR_2025_0210 = 1090;

/**
 * The 2024 window (Blowdown Mid, anchors 08:00 MST (UTC-7) = 15:00Z, readings 13:00Z..17:00Z in mm, lower median):
 * 02-12: 13:00 1060, 14:00 1060, 16:00 1060 (15:00 and 17:00 have no row) -> 3 readings -> 1060;
 * 02-13: 13:00 1050, 14:00 1050, 15:00 1040, 17:00 1040 (16:00 has no row) -> 4 readings, sorted 1040 1040 1050 1050 -> 1040.
 */
export const REAL_ANCHORS_2024: Record<string, { mm: number; n: number }> = {
  "2024-02-12": { mm: 1060, n: 3 },
  "2024-02-13": { mm: 1040, n: 4 },
};

// ------------------------------------------------------------------------------------------------ entries

export const AV_ID = 90; // manual, Blowdown Mid (20)
export const AV_AUTO_ID = 590; // its automatic twin
export const AV_HYBRID_ID = 591; // automatic with hand_fallback (§20.15)
export const PUBLISHER = "Avalanche Canada";
export const PARSER = { engine: "avalanche-canada-hs@1", extract: { field: "snowHeight" } };
export const CONSENT = { date: "2026-12-05", ref: "granted to the owner, 2026-12-05" };

/** A manual avalanche-canada DEPTH_GAIN entry (days end 08:00 America/Vancouver = 15:00Z, UTC-7 all year under tz 2026e), with consent unless null. */
export function avEntry(
  o: { id?: number; sid?: string; consent?: Obj | null; status?: string } = {},
): Obj {
  const sid = o.sid ?? "20";
  const id = o.id ?? AV_ID;
  const e: Obj = {
    id,
    key: `avalanche-canada-example-${sid}-${String(id)}`,
    status: o.status ?? "enabled",
    settlement: "manual",
    kind: "station",
    resort: "Blowdown Test Resort",
    region: "Testland",
    name: `Avalanche Canada Blowdown Mid (${sid})`,
    publisher: PUBLISHER,
    url: `https://avalanche.ca/weather/stations/${sid}`,
    named_by_resort: false,
    notes: "Avalanche Canada station (BC MoTI sensor); not run by the resort (§20.30).",
    resort_lat: 50.42,
    resort_lon: -122.28,
    resort_base_m: 1200,
    resort_top_m: 2200,
    station: {
      name: "Blowdown Mid",
      lat: 50.40222,
      lon: -122.26472,
      elevation_m: 1890,
      distance_km: 2.25,
      network: "avalanche-canada",
      station_id: sid,
    },
    history: true,
    metric: "DEPTH_GAIN",
    tz: "America/Vancouver",
    day: { tz: "America/Vancouver", ends_at: "08:00", label: "end" },
    units: "cm",
    decimal_comma: false,
    encoding: "utf8",
    markers: { zero: [], trace: [], missing: [], not_final: [] },
    max_daily_mm: 1000,
    max_hs_mm: 4000,
    allowed_hosts: [HOST],
    endpoint: endpointOf(sid),
  };
  if (o.consent !== null) e["consent"] = structuredClone(o.consent ?? CONSENT);
  return e;
}
/** The automatic twin (§20.14.1): new id, settlement auto, the pinned parser, publish_lag_min 180 (R2 default). */
export function avAutoEntry(
  o: { id?: number; sid?: string; consent?: Obj | null; status?: string } = {},
): Obj {
  const e = avEntry({ ...o, id: o.id ?? AV_AUTO_ID });
  e["settlement"] = "auto";
  e["parser"] = structuredClone(PARSER);
  e["publish_lag_min"] = 180;
  delete e["notes"];
  return e;
}
/** The hybrid (§20.15): the auto entry with hand_fallback: true. */
export function avHybridEntry(o: { id?: number } = {}): Obj {
  const e = avAutoEntry({ id: o.id ?? AV_HYBRID_ID });
  e["hand_fallback"] = true;
  return e;
}
/** swobDoc() (admin fixture + depth entries + SWOB 46) plus the given entries (default: the auto entry 590 alone: one source per station, §20.30). */
export function avDoc(entries: Obj[] = [avAutoEntry()]): Doc {
  const d = swobDoc();
  d.sources.push(...entries);
  return d;
}

// ---------------------------------------------------------------- the fake station

/**
 * What the service answers to a request URL (`...?fromDate=<FROM>&toDate=<TO>`) at `at`: the real rows of a saved
 * sample, byte for byte per row (re-serialised by JSON.stringify), with a time inside the inclusive window and published
 * by then (`at - lagMs`; the service lags about 45 minutes). An empty selection is the empty array.
 */
export function serveBody(
  url: string,
  at: number,
  o: { file?: string; lagMs?: number } = {},
): string {
  const m = /fromDate=([^&]+)&toDate=(.+)$/.exec(url);
  if (m === null) throw new Error(`not a round URL: ${url}`);
  const from = Date.parse(m[1]!);
  const to = Date.parse(m[2]!);
  const lag = o.lagMs ?? 45 * MIN;
  const rows = parsedRows(o.file ?? FILE_DEFAULT).filter((r) => {
    const t = Date.parse(r["measurementDateTime"] as string);
    return t >= from && t <= to && t <= at - lag;
  });
  return JSON.stringify(rows);
}
/** The same as a RawResponse fetched at `at`. */
export const serveResponse = (url: string, at: number, o: { file?: string; lagMs?: number } = {}) =>
  rawResponse(serveBody(url, at, o), url, at);
