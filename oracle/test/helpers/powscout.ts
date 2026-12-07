// Builders for PowScout report v2 text (docs/oracle.md Appendix A).
// Every builder below yields a report that is valid at NOW with REGIONS (relayed or not).
import assert from "node:assert/strict";
import type { Region } from "../../src/inbox/regions.ts";
import type { ParseContext, ParseError, ParseResult } from "../../src/inbox/powscout.ts";

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

/** Receipt time used by the parser tests: 2026-12-01 08:00 UTC. */
export const NOW = Date.parse("2026-12-01T08:00:00Z");
/** PowScout's run time in the fixtures: 4 h before NOW. */
export const RUN = "2026-12-01T04:00Z";

export const ORIGIN = "https://pow.markets";

/** The 10 regions of SPEC §6.5 with the codes of docs/oracle.md §14.4. */
export const REGIONS: readonly Region[] = [
  { name: "Alps", code: "ALPS" },
  { name: "Balkans", code: "BALKANS" },
  { name: "Caucasus", code: "CAUCASUS" },
  { name: "Scandinavia", code: "SCANDI" },
  { name: "Rockies", code: "ROCKIES" },
  { name: "Alaska", code: "ALASKA" },
  { name: "Pacific NW", code: "PNW" },
  { name: "Japan", code: "JAPAN" },
  { name: "Andes", code: "ANDES" },
  { name: "New Zealand", code: "NZ" },
];

/** Every Appendix A.4 key, in table order (v0.9 table: forecast keys after `confidence`, then
 * the optional `settlement_stamp`). */
export const A4_KEYS: readonly string[] = [
  "type",
  "run_time_utc",
  "storm_id",
  "rank",
  "region",
  "resort",
  "country",
  "resort_lat_lon",
  "resort_timezone",
  "backup_resorts",
  "storm_window_local",
  "storm_window_utc",
  "open_status",
  "base_depth_cm",
  "lifts_open",
  "models_cm",
  "freezing_level_m",
  "wind",
  "rain_risk",
  "chance_20cm",
  "chance_30cm",
  "chance_50cm",
  "chance_80cm",
  "confidence",
  "forecast_top_cm",
  "forecast_bottom_cm",
  "fair_line_cm",
  "settlement_stamp",
  "settlement_source_url",
  "settlement_field_label",
  "settlement_value_now",
  "settlement_period",
  "settlement_updates",
  "settlement_measured",
  "resort_station",
  "after_storm_total_cm",
  "after_storm_period",
  "other_sources",
  "notes",
];

/** Appendix A.5. */
export const REQUIRED: Readonly<Record<BlockKind, readonly string[]>> = {
  PICK: [
    "type",
    "run_time_utc",
    "storm_id",
    "rank",
    "region",
    "resort",
    "country",
    "resort_lat_lon",
    "resort_timezone",
    "storm_window_local",
    "storm_window_utc",
    "models_cm",
    "confidence",
    "settlement_source_url",
    "settlement_field_label",
    "settlement_period",
    "settlement_measured",
  ],
  MARKET_READING: [
    "type",
    "run_time_utc",
    "storm_id",
    "resort",
    "settlement_source_url",
    "settlement_field_label",
    "settlement_value_now",
    "settlement_period",
  ],
  AFTER_STORM: [
    "type",
    "run_time_utc",
    "storm_id",
    "resort",
    "after_storm_total_cm",
    "after_storm_period",
  ],
};

export type BlockKind = "PICK" | "MARKET_READING" | "AFTER_STORM";
export type Fields = [string, string][];

/** A complete rank-1 PICK with every A.4 key a pick can carry. */
export function pickFields(): Fields {
  return [
    ["type", "PICK"],
    ["run_time_utc", RUN],
    ["storm_id", "ALPS-20261203-a1"],
    ["rank", "1"],
    ["region", "Alps"],
    ["resort", "Cervinia"],
    ["country", "IT"],
    ["resort_lat_lon", "45.93361, 7.62944"],
    ["resort_timezone", "Europe/Rome"],
    ["backup_resorts", "Champoluc, La Thuile"],
    ["storm_window_local", "2026-12-03T07:00+01:00/2026-12-05T07:00+01:00"],
    ["storm_window_utc", "2026-12-03T06:00Z/2026-12-05T06:00Z"],
    ["open_status", "open"],
    ["base_depth_cm", "80 cm"],
    ["lifts_open", "12/21"],
    ["models_cm", "ICON-EU=58, IFS=64.5, GFS=41, GEM=unknown"],
    ["freezing_level_m", "1400"],
    ["wind", "35 km/h SW"],
    ["rain_risk", "low"],
    ["chance_20cm", "95%"],
    ["chance_30cm", "85%"],
    ["chance_50cm", "55"],
    ["chance_80cm", "15%"],
    ["confidence", "medium - ICON-EU and IFS agree on the peak"],
    ["forecast_top_cm", "62 cm"],
    ["forecast_bottom_cm", "30 cm"],
    ["fair_line_cm", "45 cm"],
    ["settlement_source_url", "https://www.cervinia.it/en/snow-report"],
    ["settlement_field_label", "Neve fresca 24h"],
    ["settlement_period", "fixed 15:00-08:00"],
    ["settlement_updates", "07:30, 16:00"],
    ["settlement_measured", "yes"],
    ["resort_station", "none"],
    ["notes", "Southerly flow; Stau on the Italian side."],
  ];
}

export function readingFields(): Fields {
  return [
    ["type", "MARKET_READING"],
    ["run_time_utc", RUN],
    ["storm_id", "ALPS-20261203-a1"],
    ["resort", "Cervinia"],
    ["settlement_source_url", "https://www.cervinia.it/en/snow-report"],
    ["settlement_field_label", "Neve fresca 24h"],
    ["settlement_value_now", "12 cm @ 2026-12-01T04:30+01:00 | 2026-12-01T03:30Z"],
    ["settlement_period", "24h"],
  ];
}

export function afterFields(): Fields {
  return [
    ["type", "AFTER_STORM"],
    ["run_time_utc", RUN],
    ["storm_id", "ALPS-20261128-b2"],
    ["resort", "Cervinia"],
    ["after_storm_total_cm", "48 cm (18.9 in)"],
    ["after_storm_period", "2026-11-28T06:00Z/2026-11-30T06:00Z"],
    [
      "other_sources",
      "Centro Funzionale VdA ; 45 cm ; 2026-11-28T06:00Z/2026-11-30T06:00Z ; https://cf.regione.vda.it/neve",
    ],
  ];
}

export const BUILDERS: Readonly<Record<BlockKind, () => Fields>> = {
  PICK: pickFields,
  MARKET_READING: readingFields,
  AFTER_STORM: afterFields,
};

/** Replace values in place (keeping order), delete with null, append keys that are not present. */
export function edit(fields: Fields, changes: Record<string, string | null>): Fields {
  const out: Fields = [];
  const done = new Set<string>();
  for (const [k, v] of fields) {
    if (k in changes) {
      done.add(k);
      const nv = changes[k];
      if (nv !== null && nv !== undefined) out.push([k, nv]);
    } else {
      out.push([k, v]);
    }
  }
  for (const [k, v] of Object.entries(changes)) {
    if (!done.has(k) && v !== null) out.push([k, v]);
  }
  return out;
}

export function blockText(fields: Fields): string {
  return fields.map(([k, v]) => `${k}: ${v}`).join("\n");
}

/** `POWSCOUT REPORT v2`, the blocks separated by one blank line, `END`. */
export function report(...blocks: Fields[]): string {
  return ["POWSCOUT REPORT v2", blocks.map(blockText).join("\n\n"), "END"].join("\n");
}

export function fullReport(): string {
  return report(pickFields(), readingFields(), afterFields());
}

/** `YYYY-MM-DDTHH:MMZ` for a time in ms. */
export function utcMinute(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16) + "Z";
}

export function heartbeat(ms: number, dash: "—" | "-" = "—"): string {
  return `POWSCOUT ${utcMinute(ms)} ${dash} no picks`;
}

/** 1-based line number of the n-th line (1-based) that starts with `prefix`. */
export function lineOf(text: string, prefix: string, nth = 1): number {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let seen = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.startsWith(prefix)) {
      seen++;
      if (seen === nth) return i + 1;
    }
  }
  throw new Error(`no line starting with ${JSON.stringify(prefix)} (#${nth})`);
}

export function ctx(over: Partial<ParseContext> = {}): ParseContext {
  return { now: NOW, relayed: false, regions: REGIONS, ...over };
}

function show(errors: readonly ParseError[]): string {
  return JSON.stringify(errors, null, 1);
}

export function assertOk(r: ParseResult): void {
  assert.deepEqual(r.errors, [], `expected no errors, got ${show(r.errors)}`);
}

/** Rejected as a whole: some error, and nothing returned (A.1 "any error rejects the whole submission"). */
export function assertRejected(r: ParseResult): void {
  assert.ok(r.errors.length > 0, "expected at least one error");
  assert.deepEqual(r.reports, [], "a rejected submission returns no reports");
  assert.deepEqual(r.heartbeats, [], "a rejected submission returns no heartbeats");
}

/** Rejected with an error on exactly this line and key (key null = a line that has no key). */
export function assertErrorAt(r: ParseResult, line: number, key: string | null): void {
  assertRejected(r);
  assert.ok(
    r.errors.some((e) => e.line === line && e.key === key),
    `expected an error at line ${line}, key ${String(key)}; got ${show(r.errors)}`,
  );
}

/** Rejected with an error on this line whose key is one of `keys`. */
export function assertErrorAtOneOf(r: ParseResult, line: number | null, keys: string[]): void {
  assertRejected(r);
  assert.ok(
    r.errors.some(
      (e) => (line === null || e.line === line) && e.key !== null && keys.includes(e.key),
    ),
    `expected an error${line === null ? "" : ` at line ${line}`} with key in ${keys.join("|")}; got ${show(r.errors)}`,
  );
}

/** Text of exactly `nBytes` UTF-8 bytes, lines of at most 500 characters, using `é` when wide. */
export function filler(nBytes: number, wide = false): string {
  let out = "";
  let bytes = 0;
  let lineLen = 0;
  while (bytes < nBytes) {
    const left = nBytes - bytes;
    if (lineLen >= 500 && left >= 2) {
      out += "\n";
      bytes += 1;
      lineLen = 0;
    } else if (wide && left >= 2) {
      out += "é";
      bytes += 2;
      lineLen++;
    } else {
      out += "x";
      bytes += 1;
      lineLen++;
    }
  }
  return out;
}

/** `other_sources` value of 4 valid entries whose total length is exactly `len` (≥ 300). */
export function otherSourcesOfLength(len: number): string {
  const span = "2026-11-28T06:00Z/2026-11-30T06:00Z";
  const entry = (i: number, pad: number) =>
    `Src${i} ; 45 cm ; ${span} ; https://e.org/${"a".repeat(pad)}`;
  const pads = [0, 0, 0, 0];
  const total = () => pads.map((p, i) => entry(i, p)).join(" || ").length;
  let need = len - total();
  for (let i = 0; i < pads.length && need > 0; i++) {
    const room = 300 - entry(i, 0).split(" ; ")[3]!.length;
    const add = Math.min(room, need);
    pads[i] = add;
    need -= add;
  }
  const v = pads.map((p, i) => entry(i, p)).join(" || ");
  assert.equal(v.length, len, "otherSourcesOfLength could not reach the requested length");
  return v;
}

// ---------------------------------------------------------------------------------------------
// Seasons (docs/oracle.md §13 D31). `season` is optional on a Region: absent = in season all year.

export interface Season {
  from: string; // "MM-DD", UTC calendar date, inclusive
  to: string; // "MM-DD", inclusive; from > to wraps the year
}
/** A Region as loaded from a regions.yaml that may carry `season` (v0.9). */
export type SeasonedRegion = Region & { season?: Season };

const NORTH: Season = { from: "11-01", to: "04-30" };
const SOUTH: Season = { from: "05-01", to: "10-31" };

/** The shipped config/regions.yaml (v0.9): the 10 regions with their seasons. */
export const SEASONED_REGIONS: readonly SeasonedRegion[] = [
  { name: "Alps", code: "ALPS", season: NORTH },
  { name: "Balkans", code: "BALKANS", season: NORTH },
  { name: "Caucasus", code: "CAUCASUS", season: NORTH },
  { name: "Scandinavia", code: "SCANDI", season: NORTH },
  { name: "Rockies", code: "ROCKIES", season: NORTH },
  { name: "Alaska", code: "ALASKA", season: NORTH },
  { name: "Pacific NW", code: "PNW", season: NORTH },
  { name: "Japan", code: "JAPAN", season: NORTH },
  { name: "Andes", code: "ANDES", season: SOUTH },
  { name: "New Zealand", code: "NZ", season: SOUTH },
];

/** `±HH:MM` offset of `tz` at instant `ms` (from Intl, so DST is real). */
export function offsetOf(tz: string, ms: number): string {
  const part = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset" })
    .formatToParts(new Date(ms))
    .find((p) => p.type === "timeZoneName")!.value;
  return part === "GMT" ? "+00:00" : part.slice(3);
}

/** `YYYY-MM-DDTHH:MM±HH:MM` local wall time of `ms` in `tz`. */
export function localMinute(tz: string, ms: number): string {
  const off = offsetOf(tz, ms);
  const sign = off.startsWith("-") ? -1 : 1;
  const offMs = sign * (Number(off.slice(1, 3)) * 60 + Number(off.slice(4, 6))) * MINUTE;
  return new Date(ms + offMs).toISOString().slice(0, 16) + off;
}

export interface PickPlace {
  region: string;
  code: string;
  resort: string;
  country: string;
  latlon: string;
  tz: string;
}
export const PLACES = {
  alps: {
    region: "Alps",
    code: "ALPS",
    resort: "Zermatt",
    country: "CH",
    latlon: "46.02000, 7.75000",
    tz: "Europe/Zurich",
  },
  andes: {
    region: "Andes",
    code: "ANDES",
    resort: "Valle Nevado",
    country: "CL",
    latlon: "-33.35000, -70.25000",
    tz: "America/Santiago",
  },
} as const satisfies Record<string, PickPlace>;

/**
 * A valid rank-1 PICK whose storm_window_utc starts at `startUtc` (`YYYY-MM-DDTHH:MMZ`) and lasts
 * 2 days, plus the receipt time to parse it at (run 12 h before the start, received 1 h later).
 * The storm id carries the UTC date of the start.
 */
export function pickAt(place: PickPlace, startUtc: string): { text: string; now: number } {
  const start = Date.parse(startUtc);
  assert.ok(Number.isFinite(start), `bad start ${startUtc}`);
  const end = start + 2 * DAY;
  const run = start - 12 * HOUR;
  const fields = edit(pickFields(), {
    run_time_utc: utcMinute(run),
    storm_id: `${place.code}-${startUtc.slice(0, 10).replace(/-/g, "")}-s1`,
    region: place.region,
    resort: place.resort,
    country: place.country,
    resort_lat_lon: place.latlon,
    resort_timezone: place.tz,
    storm_window_local: `${localMinute(place.tz, start)}/${localMinute(place.tz, end)}`,
    storm_window_utc: `${utcMinute(start)}/${utcMinute(end)}`,
  });
  return { text: report(fields), now: run + HOUR };
}

// ---------------------------------------------------------------------------------------------
// docs/oracle.md §20.12 (open world): seasons and a known region's own code are warnings only.
// The parser accepts and exposes warnings as `ParseResult.warnings` (strings or {message}); the
// inbox CLI prints each as `warning: <message>`.

export const seasonWarning = (name: string, from: string, to: string): string =>
  `region ${name} is outside its usual season (${from}–${to})`;
export const codeWarning = (code: string, name: string, regionCode: string): string =>
  `storm_id code ${code} differs from region ${name} code ${regionCode}`;

/** The warning messages of a parse result (§20.12). */
export function warningsOf(r: ParseResult): string[] {
  const w = (r as unknown as { warnings?: unknown }).warnings;
  assert.ok(Array.isArray(w), `ParseResult.warnings should be an array: ${JSON.stringify(r)}`);
  return (w as unknown[]).map((x) =>
    typeof x === "string" ? x : String((x as { message?: unknown }).message),
  );
}

/** Accepted, and the warnings include `message` (exactly, as a whole message). */
export function assertWarned(r: ParseResult, message: string): void {
  assertOk(r);
  const w = warningsOf(r);
  assert.ok(
    w.includes(message),
    `expected warning ${JSON.stringify(message)}; got ${JSON.stringify(w)}`,
  );
}

/** Accepted with no season warning at all. */
export function assertNoSeasonWarning(r: ParseResult): void {
  assertOk(r);
  const w = warningsOf(r).filter((m) => m.includes("outside its usual season"));
  assert.deepEqual(w, [], "no season warning expected");
}
