// SLF IMIS test inputs (docs/oracle.md §20.19, "SLF IMIS reader"). Written from the spec only.
//
// Real samples (test/fixtures/depth/slf-imis/, the 2026-12-04 research run, see README.md there):
//   measurements-WFJ2-3d-20261204.json  GET https://measurement-api.slf.ch/public/api/imis/station/WFJ2/measurements?period_in_days=3
//   measurements-GOR2-3d-20261204.json  the same for GOR2
//   stations-20261204.json              the IMIS station list (code, label, lat, lon, elevation, type)
// Each measurements body: a compact JSON array of 144 rows, 2026-12-01T12:00:00Z ... 2026-12-04T11:30:00Z, every 30 min,
// no gap, no null HS, HS tokens with 3 decimals (cm), 15 keys per row (station_code, measure_date, HS and 12 others).
//
// ASSUMED INTERFACES (the spec fixes only slfImisEndpointFor(code), the engine ids and the network name; the rest
// mirrors the nwac naming and is resolved by name here, so a different export name is a one-line change):
//   src/sources.ts          slfImisEndpointFor(code: string): string   (named in §20.19)
//   src/depth-readers.ts    slfImisDepth(text: string, expect: { stationCode: string }): DepthParse  (throws on refusal)
//                           (the expect object below also carries stationId and code, so either key name works)
//   a source entry: the nwac entry shape with network slf-imis, station.station_id = the IMIS code, no data_tz,
//   endpoint = slfImisEndpointFor(code), units cm; auto parser {engine: slf-imis-depth@1, extract: {field: HS}}.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RawResponse } from "../../src/adapter.ts";
import { swobDoc, type Doc, type Obj } from "./depth.ts";
import { FIXTURES } from "./paths.ts";

export const MIN = 60_000;
export const HALF = 30 * MIN;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
export const utc = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number =>
  Date.UTC(y, mo - 1, d, h, mi, s);
/** The API's time form: YYYY-MM-DDTHH:MM:SSZ (no milliseconds). */
export const isoS = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19)}Z`;

// ------------------------------------------------------------------------------------------------ spec constants

export const NETWORK = "slf-imis";
export const HOST = "measurement-api.slf.ch";
export const PUBLISHER = "WSL Institute for Snow and Avalanche Research SLF";
export const CREDIT = "Data: WSL Institute for Snow and Avalanche Research SLF (slf.ch).";
export const SETTLE_ENGINE = "slf-imis-depth@1";
export const FIELD = "HS";
export const FORMAT_ENGINE = "depth-slf-imis@1";
export const SLF_PARSER = { engine: SETTLE_ENGINE, extract: { field: FIELD } };

/** The §20.19 endpoint, built by hand (independent of the code). */
export const slfUrl = (code: string): string =>
  `https://measurement-api.slf.ch/public/api/imis/station/${code}/measurements?period_in_days=3`;

// ------------------------------------------------------------------------------------------------ fixtures

export const SLF_DIR = join(FIXTURES, "depth", "slf-imis");
export const fixtureText = (name: string): string => readFileSync(join(SLF_DIR, name), "utf8");
export const REAL_WFJ2 = "measurements-WFJ2-3d-20261204.json";
export const REAL_GOR2 = "measurements-GOR2-3d-20261204.json";
export const STATIONS = "stations-20261204.json";
export const REAL_WFJ2_TEXT = fixtureText(REAL_WFJ2);
export const REAL_GOR2_TEXT = fixtureText(REAL_GOR2);
export const realText = (code: "WFJ2" | "GOR2"): string =>
  code === "WFJ2" ? REAL_WFJ2_TEXT : REAL_GOR2_TEXT;
/** First and last row times of both real bodies. */
export const REAL_FIRST = utc(2026, 12, 1, 12);
export const REAL_LAST = utc(2026, 12, 4, 11, 30);
export const REAL_ROWS = 144;

/** The raw row texts of a flat JSON array of flat objects (the real bodies have no nested values). */
export function rowTexts(text: string): string[] {
  if (!text.startsWith("[{") || !text.endsWith("}]")) throw new Error("not a row array");
  return text
    .slice(2, -2)
    .split("},{")
    .map((r) => `{${r}}`);
}
export const joinRows = (rows: readonly string[]): string => `[${rows.join(",")}]`;

/** [measure_date ms, raw HS token] of every row, read from the TEXT with a regex (no float). */
export function realTokens(code: "WFJ2" | "GOR2"): [number, string][] {
  return rowTexts(realText(code)).map((r) => {
    const d = /"measure_date":"([^"]+)"/.exec(r);
    const h = /"HS":(null|-?[0-9][0-9.eE+-]*)/.exec(r);
    if (d === null || h === null) throw new Error(`bad row ${r}`);
    return [Date.parse(d[1]!), h[1]!];
  });
}

/**
 * §20.19 mm = floor(cm × 10) on the decimal string: integer part × 10 + first decimal digit, further digits dropped;
 * a negative token gives a negative mm (-0.4 → -4: floor toward zero on the digits, then the sign). Independent of
 * the code.
 */
export function cmTokenToMm(tok: string): number {
  const m = /^(-?)(\d{1,4})(?:\.(\d{1,6}))?$/.exec(tok);
  if (m === null) throw new Error(`not a §20.19 token: ${tok}`);
  const dec = m[3] ?? "0";
  const abs = Number(m[2]) * 10 + (dec.charCodeAt(0) - 48);
  // a negative token: floor toward zero on the digits, then the sign (-0.4 → -4; -0 → 0, never -0)
  return m[1] === "-" && abs !== 0 ? -abs : abs;
}

// ------------------------------------------------------------------------------------------------ synthetic bodies

/** One row: HS a raw token (e.g. "44.792", "null", "4.4e1"), or undefined to leave the HS key out. */
export interface RowSpec {
  code?: string;
  /** ms (written as YYYY-MM-DDTHH:MM:SSZ) or a raw measure_date string */
  date: number | string;
  hs?: string | undefined;
  /** raw text appended inside the object, e.g. `"HN_24H":5` */
  extra?: string;
}
/** A body in the real byte style (compact JSON, the real key order, two of the other real keys). */
export function slfBody(rows: readonly RowSpec[], code = "WFJ2"): string {
  return joinRows(
    rows.map((r) => {
      const parts: string[] = [];
      parts.push(`"station_code":${JSON.stringify(r.code ?? code)}`);
      parts.push(
        `"measure_date":${JSON.stringify(typeof r.date === "number" ? isoS(r.date) : r.date)}`,
      );
      if (r.hs !== undefined) parts.push(`"HS":${r.hs}`);
      parts.push(`"TA_30MIN_MEAN":-3.125`, `"DW_30MIN_SD":null`);
      if (r.extra !== undefined) parts.push(r.extra);
      return `{${parts.join(",")}}`;
    }),
  );
}
/** Rows every 30 min from `from` (ceiled to the grid) to `to`; `hs(t)` undefined leaves the row out. */
export function grid(
  from: number,
  to: number,
  hs: (t: number) => string | null | undefined,
  code = "WFJ2",
): RowSpec[] {
  const out: RowSpec[] = [];
  for (let t = Math.ceil(from / HALF) * HALF; t <= to; t += HALF) {
    const v = hs(t);
    if (v !== undefined) out.push({ code, date: t, hs: v === null ? "null" : v });
  }
  return out;
}
/** Consecutive 30-min rows from `start`, one per token. */
export const seq = (toks: readonly string[], start: number, code = "WFJ2"): RowSpec[] =>
  toks.map((hs, i) => ({ code, date: start + i * HALF, hs }));

/**
 * What the API serves at `fetchedAt` for period_in_days=3 (relative to the request time): rows from
 * fetchedAt − 3 days up to the newest 30-min grid point ≤ fetchedAt − lagMs.
 */
export function bodyAt(
  code: string,
  fetchedAt: number,
  hs: (t: number) => string | null | undefined,
  lagMs = 0,
): string {
  return slfBody(grid(fetchedAt - 3 * DAY, fetchedAt - lagMs, hs, code), code);
}

export function rawResponse(
  body: string,
  url: string,
  fetchedAt: number,
  status = 200,
  contentType = "application/json",
): RawResponse {
  const b = Buffer.from(body, "utf8");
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

// ------------------------------------------------------------------------------------------------ derived fixtures

/**
 * Edited copies of the real WFJ2 body (each one change), saved as files in test/fixtures/depth/slf-imis/ and checked
 * byte for byte against these derivations by the reader test. Row i of the real body is 2026-12-01T12:00Z + i × 30 min.
 * `want`: "ok" (still reads), "format" (whole response refused, §20.19 Body/Depth value), "drift" (parser_drift:
 * a row's station_code is another station).
 */
export interface Derived {
  file: string;
  want: "ok" | "format" | "drift";
  what: string;
  make: (real: string) => string;
}
const editRow = (real: string, i: number, f: (row: string) => string): string => {
  const rows = rowTexts(real);
  const before = rows[i]!;
  rows[i] = f(before);
  if (rows[i] === before) throw new Error(`edit of row ${i} changed nothing`);
  return joinRows(rows);
};
const setHs = (tok: string) => (row: string) => row.replace(/"HS":[^,}]+/, `"HS":${tok}`);
export const DERIVED: readonly Derived[] = [
  {
    file: "ok-null-hs-WFJ2.json",
    want: "ok",
    what: "row 140 (2026-12-04T10:00:00Z) HS null: a missing reading, the row's time still counts",
    make: (r) => editRow(r, 140, setHs("null")),
  },
  {
    file: "ok-negative-hs-WFJ2.json",
    want: "ok",
    what: "row 140 HS -0.4: a negative token gives -4 mm (then §20.3 item 1 reads it as 0), not a failed response",
    make: (r) => editRow(r, 140, setHs("-0.4")),
  },
  {
    file: "ok-above-max-hs-WFJ2.json",
    want: "ok",
    what: "row 140 HS 9999.9 (99999 mm, above any max_hs_mm): an invalid reading (range)",
    make: (r) => editRow(r, 140, setHs("9999.9")),
  },
  {
    file: "refuse-not-array-WFJ2.json",
    want: "format",
    what: 'the real array wrapped in an object {"data": [...]}',
    make: (r) => `{"data":${r}}`,
  },
  {
    file: "refuse-empty-array.json",
    want: "format",
    what: "an empty array (no data is not zero snow)",
    make: () => "[]",
  },
  {
    file: "refuse-duplicate-time-WFJ2.json",
    want: "format",
    what: "row 100 repeated right after itself (a duplicate time)",
    make: (r) => {
      const rows = rowTexts(r);
      rows.splice(101, 0, rows[100]!);
      return joinRows(rows);
    },
  },
  {
    file: "refuse-unordered-WFJ2.json",
    want: "format",
    what: "rows 50 and 51 swapped (times not ascending)",
    make: (r) => {
      const rows = rowTexts(r);
      [rows[50], rows[51]] = [rows[51]!, rows[50]!];
      return joinRows(rows);
    },
  },
  {
    file: "refuse-off-grid-WFJ2.json",
    want: "format",
    what: "row 60 at 2026-12-02T18:15:00Z (minutes not 00 or 30; still ascending)",
    make: (r) =>
      editRow(r, 60, (row) => row.replace("2026-12-02T18:00:00Z", "2026-12-02T18:15:00Z")),
  },
  {
    file: "refuse-non-utc-WFJ2.json",
    want: "format",
    what: "row 60 written 2026-12-02T19:00:00+01:00 (the same instant, not the Z form)",
    make: (r) =>
      editRow(r, 60, (row) => row.replace("2026-12-02T18:00:00Z", "2026-12-02T19:00:00+01:00")),
  },
  {
    file: "refuse-exponent-hs-WFJ2.json",
    want: "format",
    what: "the last row's HS 44.752 written 4.4752e1",
    make: (r) => editRow(r, 143, setHs("4.4752e1")),
  },
  {
    file: "refuse-string-hs-WFJ2.json",
    want: "format",
    what: 'the last row\'s HS written as the string "44.752"',
    make: (r) => editRow(r, 143, setHs('"44.752"')),
  },
  {
    file: "refuse-nan-hs-WFJ2.json",
    want: "format",
    what: "the last row's HS written NaN (not JSON)",
    make: (r) => editRow(r, 143, setHs("NaN")),
  },
  {
    file: "refuse-hs-missing-WFJ2.json",
    want: "format",
    what: "row 10 without the HS key",
    make: (r) => editRow(r, 10, (row) => row.replace(/"HS":[^,}]+,/, "")),
  },
  {
    file: "drift-station-code-WFJ2.json",
    want: "drift",
    what: 'row 70 (2026-12-02T23:00:00Z) with station_code "GOR2"',
    make: (r) =>
      editRow(r, 70, (row) => row.replace('"station_code":"WFJ2"', '"station_code":"GOR2"')),
  },
];

// ------------------------------------------------------------------------------------------------ entries

export const SLF_ID = 70; // manual, WFJ2
export const SLF_GOR2_ID = 71; // manual, GOR2
export const SLF_AUTO_ID = 570; // auto twin of 70
export const SLF_HYBRID_ID = 571; // auto + hand_fallback (§20.15), WFJ2
export const MAX_HS_MM = 5000;

/**
 * A manual slf-imis DEPTH_GAIN entry on WFJ2 "Weissfluhjoch" (2536 m; 46.829638, 9.809289 from the station list,
 * rounded to 6 decimals). Resort Davos Parsenn, resort point illustrative (0.56 km by the §3.9 haversine,
 * R = 6371 km), base 1560 m, top 2844 m (placement band base − 300 .. top + 300). Days end 08:00 Europe/Zurich
 * (07:00Z in winter). Units cm, no data_tz (UTC times), no consent key (none needed, §20.19 Terms).
 */
export function slfEntry(o: { id?: number; code?: "WFJ2" | "GOR2"; status?: string } = {}): Obj {
  const code = o.code ?? "WFJ2";
  const id = o.id ?? (code === "WFJ2" ? SLF_ID : SLF_GOR2_ID);
  const st =
    code === "WFJ2"
      ? {
          name: "Weissfluhjoch",
          lat: 46.829638,
          lon: 9.809289,
          elevation_m: 2536,
          distance_km: 0.56,
          resort: "Davos Parsenn",
          resort_lat: 46.834,
          resort_lon: 9.813,
          base: 1560,
          top: 2844,
        }
      : {
          name: "Gornergratsee",
          lat: 45.987192,
          lon: 7.783599,
          elevation_m: 2953,
          distance_km: 4.58,
          resort: "Zermatt",
          resort_lat: 46.0207,
          resort_lon: 7.7491,
          base: 1620,
          top: 3883,
        };
  return {
    id,
    key: `slf-imis-example-${code.toLowerCase()}-${String(id)}`,
    status: o.status ?? "enabled",
    settlement: "manual",
    kind: "station",
    resort: st.resort,
    region: "Testland",
    name: `SLF IMIS ${st.name} (${code})`,
    publisher: PUBLISHER,
    url: "https://www.slf.ch/en/avalanche-bulletin-and-snow-situation/measured-values/",
    named_by_resort: false,
    notes: "SLF IMIS automatic station, flat study plot; not run by the resort (§20.19).",
    resort_lat: st.resort_lat,
    resort_lon: st.resort_lon,
    resort_base_m: st.base,
    resort_top_m: st.top,
    station: {
      name: st.name,
      network: NETWORK,
      station_id: code,
      lat: st.lat,
      lon: st.lon,
      elevation_m: st.elevation_m,
      distance_km: st.distance_km,
    },
    history: true,
    metric: "DEPTH_GAIN",
    tz: "Europe/Zurich",
    day: { tz: "Europe/Zurich", ends_at: "08:00", label: "end" },
    units: "cm",
    decimal_comma: false,
    encoding: "utf8",
    markers: { zero: [], trace: [], missing: [], not_final: [] },
    max_daily_mm: 1000,
    max_hs_mm: MAX_HS_MM,
    allowed_hosts: [HOST],
    endpoint: slfUrl(code),
  };
}

/** The automatic twin (§20.14.1): new id, settlement auto, the pinned parser, publish_lag_min 180. */
export function slfAutoEntry(
  o: { id?: number; code?: "WFJ2" | "GOR2"; hybrid?: boolean } = {},
): Obj {
  const e = slfEntry({
    id: o.id ?? (o.hybrid === true ? SLF_HYBRID_ID : SLF_AUTO_ID),
    code: o.code,
  });
  e["settlement"] = "auto";
  e["parser"] = structuredClone(SLF_PARSER);
  e["publish_lag_min"] = 180;
  if (o.hybrid === true) e["hand_fallback"] = true;
  return e;
}

/** swobDoc() (admin fixture + depth entries + SWOB 46) plus the given slf-imis entries (default 70 and 570). */
export function slfDoc(entries: Obj[] = [slfEntry(), slfAutoEntry()]): Doc {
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
  throw new Error(`no export ${exact} (or matching ${String(re)}) in the searched modules`);
}
export interface SlfParse {
  readings: { at_ms: number; mm: number; invalid?: string }[];
  through_ms: number | null;
  stamps?: number[];
}
/** The valid readings of a parse (a reader may also list invalid ones with an `invalid` mark, §20.4). */
export const validOf = (p: SlfParse): { at_ms: number; mm: number }[] =>
  p.readings
    .filter((r) => r.invalid === undefined && typeof r.mm === "number")
    .map((r) => ({ at_ms: r.at_ms, mm: r.mm }));

/** The slf-imis reader: (text, code) → DepthParse; throws on refusal. */
export async function slfReader(): Promise<(text: string, code?: string) => SlfParse> {
  const m = (await import("../../src/depth-readers.ts")) as unknown as Obj;
  const f = pick(
    [m],
    "slfImisDepth",
    /slf/i,
    /url|endpoint|request|mm$|tomm|token/i,
  ) as unknown as (t: string, e: Obj) => SlfParse;
  return (text, code = "WFJ2") => f(text, { stationCode: code, stationId: code, code });
}
/** The endpoint builder named by §20.19: slfImisEndpointFor(code). */
export async function slfEndpointFor(): Promise<(code: string) => string> {
  const mods: Obj[] = [];
  for (const p of [
    "../../src/sources.ts",
    "../../src/depth-snapshots.ts",
    "../../src/depth-readers.ts",
  ])
    mods.push((await import(p)) as Obj);
  for (const m of mods)
    if (typeof m["slfImisEndpointFor"] === "function")
      return m["slfImisEndpointFor"] as (code: string) => string;
  throw new Error(
    "no export slfImisEndpointFor in src/sources.ts, depth-snapshots.ts or depth-readers.ts",
  );
}
