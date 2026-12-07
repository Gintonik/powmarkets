// PowScout report v2 and v3 (docs/oracle.md Appendix A, A.10): one strict, pure parser. Nothing here does I/O.
// Error messages never quote the offending value or any other input text.
import { Buffer } from "node:buffer";
import { STORM_ID_RE, type Region } from "./regions.ts";
export { STORM_ID_RE };

export const MAX_INPUT_BYTES = 32768 as const;
export const MAX_LINE_CHARS = 1100 as const;
export const MAX_BLOCKS = 12 as const;
export const MAX_REPORTS = 4 as const;

/** Every A.4 key, in table order. */
export const POWSCOUT_KEYS: readonly string[] = [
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

/** A.11: the three "new snow next N days" list keys of a SNOW_TABLE block. */
const SNOW_LIST_KEYS = ["next_0_3_days", "next_3_6_days", "next_6_9_days"] as const;

/**
 * The keys that exist only in v3 reports (A.10), in table order. POWSCOUT_KEYS stays the A.4 list.
 * station_N_* is listed for N = 1, 2, 3.
 */
export const POWSCOUT_V3_KEYS: readonly string[] = [
  "resort_top_m",
  "resort_base_m",
  "resort_report_url",
  ...([1, 2, 3] as const).flatMap((n) =>
    [
      "name",
      "network",
      "id",
      "url",
      "elevation_m",
      "lat_lon",
      "distance_km",
      "updates",
      "measures",
      "data_url",
      "depth_now",
      "how_to_read",
      "last_storm_check",
    ].map((k) => `station_${String(n)}_${k}`),
  ),
  "station_id",
  "station_depth_now",
  "station_depth_start",
  // A.10b pricing keys (display and pricing records only, never settlement)
  ...([1, 2, 3] as const).flatMap((n) =>
    ["source", "url", "issued_utc", "snow_cm", "period_local"].map(
      (k) => `expert_${String(n)}_${k}`,
    ),
  ),
  "snowforecast_cm",
  ...([1, 2, 3] as const).flatMap((n) =>
    ["source", "url", "total_cm", "period_local"].map((k) => `nearby_${String(n)}_${k}`),
  ),
  // A.11 SNOW_TABLE keys (display and triage only)
  "source",
  ...SNOW_LIST_KEYS,
];

export type BlockType = "PICK" | "MARKET_READING" | "AFTER_STORM" | "SNOW_TABLE";

export interface ParseContext {
  now: number; // receipt time, ms
  relayed?: boolean; // true: run_time_utc may be 48 h old instead of 6 h
  regions: readonly Region[];
}

export interface ParseError {
  line: number; // 1-based, over the whole input after CRLF -> LF; 0 = the input as a whole
  key: string | null;
  message: string;
}

export interface ParsedBlock {
  type: BlockType;
  line: number;
  fields: Readonly<Record<string, string>>;
}

export interface ParsedReport {
  line: number;
  blocks: ParsedBlock[];
}

export interface Heartbeat {
  line: number;
  at: number;
}

export interface ParseResult {
  reports: ParsedReport[];
  heartbeats: Heartbeat[];
  errors: ParseError[];
  /** §20.12: notes that do not refuse the input (an out-of-season PICK). Never non-empty for a rejected input. */
  warnings?: ParseError[];
}

const HOUR = 3_600_000;
const DAY = 86_400_000;
const KEY_SET: ReadonlySet<string> = new Set(POWSCOUT_KEYS);
const KEY_SET_V3: ReadonlySet<string> = new Set([...POWSCOUT_KEYS, ...POWSCOUT_V3_KEYS]);
const STATION_KEY_RE = /^station_([123])_([a-z_]+)$/;
const EXPERT_KEY_RE = /^expert_([123])_(?:source|url|issued_utc|snow_cm|period_local)$/;
const NEARBY_KEY_RE = /^nearby_([123])_(?:source|url|total_cm|period_local)$/;
const BLOCK_TYPES: readonly string[] = ["PICK", "MARKET_READING", "AFTER_STORM", "SNOW_TABLE"];

/** A.11: the keys a SNOW_TABLE block may hold (all required but notes). */
const SNOW_TABLE_KEYS: ReadonlySet<string> = new Set([
  "type",
  "run_time_utc",
  "source",
  ...SNOW_LIST_KEYS,
  "notes",
]);
const SNOW_TABLE_MAX_ENTRIES = 15;
const SNOW_ENTRY_RE = /^(\S(?:.*\S)?) ([A-Z]{2}) (0|[1-9]\d{0,2})$/su;

export interface SnowTableEntry {
  name: string;
  cc: string;
  cm: number;
}

/**
 * A.11: one `next_*` value. `none` is the empty list; otherwise 1-15 entries `<name> <CC> <cm>` separated by
 * "; ", a trailing " ..." or "; ..." dropped. Returns undefined when the text is not exactly that. Pure; the
 * name only has to be free text of 1-48 characters (the A.2 character rule is applied to the whole line).
 */
export function parseSnowList(v: string): SnowTableEntry[] | undefined {
  let t = v;
  if (/(?:; | )\.\.\.$/.test(t)) t = t.replace(/(?:; | )\.\.\.$/, "");
  if (t === "none") return [];
  const parts = t.split("; ");
  if (parts.length > SNOW_TABLE_MAX_ENTRIES) return undefined;
  const out: SnowTableEntry[] = [];
  for (const part of parts) {
    const m = SNOW_ENTRY_RE.exec(part);
    if (m === null) return undefined;
    const name = m[1] ?? "";
    if (codePoints(name) > 48) return undefined;
    out.push({ name, cc: m[2] ?? "", cm: Number(m[3]) });
  }
  return out;
}

/** The canonical text of a parsed list (the form stored in the block). */
function snowListText(list: readonly SnowTableEntry[]): string {
  return list.length === 0
    ? "none"
    : list.map((e) => `${e.name} ${e.cc} ${String(e.cm)}`).join("; ");
}

const REQUIRED: Readonly<Record<BlockType, readonly string[]>> = {
  PICK: [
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
    "run_time_utc",
    "storm_id",
    "resort",
    "settlement_source_url",
    "settlement_field_label",
    "settlement_value_now",
    "settlement_period",
  ],
  AFTER_STORM: ["run_time_utc", "storm_id", "resort", "after_storm_total_cm", "after_storm_period"],
  SNOW_TABLE: ["run_time_utc", "source", ...SNOW_LIST_KEYS],
};

/** A.10: v3 required keys per type; MARKET_READING's depth-or-settlement rule is checked separately. */
const REQUIRED_V3: Readonly<Record<BlockType, readonly string[]>> = {
  PICK: [
    "run_time_utc",
    "storm_id",
    "rank",
    "region",
    "resort",
    "country",
    "resort_lat_lon",
    "resort_timezone",
    "resort_top_m",
    "storm_window_local",
    "storm_window_utc",
    "models_cm",
    "confidence",
  ],
  MARKET_READING: ["run_time_utc", "storm_id", "resort"],
  AFTER_STORM: REQUIRED.AFTER_STORM,
  SNOW_TABLE: REQUIRED.SNOW_TABLE,
};

// ISO 3166-1 alpha-2, officially assigned codes (249).
const COUNTRIES: ReadonlySet<string> = new Set(
  (
    "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR " +
    "BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ " +
    "EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW " +
    "GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY " +
    "KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV " +
    "MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY " +
    "QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG " +
    "TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW"
  ).split(" "),
);

const MODEL_NAMES: readonly string[] = ["ICON-EU", "IFS", "GFS", "GEM"];

function codePoints(s: string): number {
  return Array.from(s).length;
}

// ---------------------------------------------------------------------------------------------
// Scalar parsers (all return undefined when the text is not exactly the A.3 syntax)

const UTC_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?Z$/;
const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?([+-])(\d{2}):(\d{2})$/;

/** A wall-clock date and time read as UTC, in ms; undefined for an impossible date or time. */
function wallMs(
  y: string,
  mo: string,
  d: string,
  h: string,
  mi: string,
  s: string | undefined,
): number | undefined {
  const Y = Number(y);
  const M = Number(mo);
  const D = Number(d);
  const H = Number(h);
  const I = Number(mi);
  const S = Number(s ?? "0");
  if (Y < 1970 || M < 1 || M > 12 || D < 1 || D > 31 || H > 23 || I > 59 || S > 59) {
    return undefined;
  }
  const ms = Date.UTC(Y, M - 1, D, H, I, S);
  const back = new Date(ms);
  if (back.getUTCFullYear() !== Y || back.getUTCMonth() !== M - 1 || back.getUTCDate() !== D) {
    return undefined;
  }
  return ms;
}

function parseUtc(v: string): number | undefined {
  const m = UTC_RE.exec(v);
  if (!m) return undefined;
  return wallMs(m[1] ?? "", m[2] ?? "", m[3] ?? "", m[4] ?? "", m[5] ?? "", m[6]);
}

interface LocalStamp {
  instant: number;
  offsetMin: number;
}

function parseLocal(v: string): LocalStamp | undefined {
  const m = LOCAL_RE.exec(v);
  if (!m) return undefined;
  const wall = wallMs(m[1] ?? "", m[2] ?? "", m[3] ?? "", m[4] ?? "", m[5] ?? "", m[6]);
  if (wall === undefined) return undefined;
  const hh = Number(m[8]);
  const mm = Number(m[9]);
  if (hh > 23 || mm > 59) return undefined;
  const offsetMin = (m[7] === "-" ? -1 : 1) * (hh * 60 + mm);
  return { instant: wall - offsetMin * 60_000, offsetMin };
}

function parseSpanUtc(v: string): [number, number] | undefined {
  const parts = v.split("/");
  if (parts.length !== 2) return undefined;
  const a = parseUtc(parts[0] ?? "");
  const b = parseUtc(parts[1] ?? "");
  if (a === undefined || b === undefined || b <= a) return undefined;
  return [a, b];
}

function parseSpanLocal(v: string): [LocalStamp, LocalStamp] | undefined {
  const parts = v.split("/");
  if (parts.length !== 2) return undefined;
  const a = parseLocal(parts[0] ?? "");
  const b = parseLocal(parts[1] ?? "");
  if (a === undefined || b === undefined || b.instant <= a.instant) return undefined;
  return [a, b];
}

const SNOW_RE = /^(\d{1,4})(?:\.(\d))? cm(?: \((\d{1,4})(?:\.(\d))? in\))?$/;

/** `<n> cm` or `<n> cm (<m> in)`; the conversion is re-checked: |n - m * 2.54| <= 0.6. */
function parseSnow(v: string): { cmTenths: number } | undefined {
  const m = SNOW_RE.exec(v);
  if (!m) return undefined;
  const cmTenths = Number(m[1]) * 10 + Number(m[2] ?? "0");
  if (m[3] === undefined) return { cmTenths };
  const inTenths = Number(m[3]) * 10 + Number(m[4] ?? "0");
  // n = cmTenths / 10, m = inTenths / 10: |n - m * 2.54| <= 0.6  <=>  |cmTenths * 100 - inTenths * 254| <= 600
  if (Math.abs(cmTenths * 100 - inTenths * 254) > 600) return undefined;
  return { cmTenths };
}

const LATLON_PART = /^-?\d{1,3}\.\d{1,5}$/;

function validLatLon(v: string): boolean {
  const parts = v.split(", ");
  if (parts.length !== 2) return false;
  const [lat, lon] = parts as [string, string];
  if (!LATLON_PART.test(lat) || !LATLON_PART.test(lon)) return false;
  return Math.abs(Number(lat)) <= 90 && Math.abs(Number(lon)) <= 180;
}

const tzFormatters = new Map<string, Intl.DateTimeFormat | null>();

function zoneFormatter(tz: string): Intl.DateTimeFormat | null {
  const cached = tzFormatters.get(tz);
  if (cached !== undefined) return cached;
  let f: Intl.DateTimeFormat | null = null;
  if (
    /^(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific)(?:\/[A-Za-z0-9_+-]+)+$/.test(
      tz,
    )
  ) {
    try {
      f = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset" });
    } catch {
      f = null;
    }
  }
  tzFormatters.set(tz, f);
  return f;
}

/** The zone's real UTC offset in minutes at an instant; undefined if it cannot be determined. */
function zoneOffsetMin(tz: string, ms: number): number | undefined {
  const f = zoneFormatter(tz);
  if (f === null) return undefined;
  const name = f.formatToParts(new Date(ms)).find((p) => p.type === "timeZoneName")?.value;
  if (name === undefined) return undefined;
  const m = /^GMT(?:([+\-−])(\d{1,2})(?::(\d{2}))?)?$/.exec(name);
  if (!m) return undefined;
  if (m[1] === undefined) return 0;
  return (m[1] === "+" ? 1 : -1) * (Number(m[2]) * 60 + Number(m[3] ?? "0"));
}

// STORM_ID_RE (A.3) lives in regions.ts so admin code can share it (O20 allows only inbox/regions.ts)

interface StormId {
  code: string;
  dateMs: number;
}

function parseStormId(v: string): StormId | undefined {
  const m = STORM_ID_RE.exec(v);
  if (!m) return undefined;
  const code = m[1] ?? "";
  // §20.12: any well-formed code is accepted; a known region with another code only warns (finalizeBlock)
  const dateMs = wallMs(m[2] ?? "", m[3] ?? "", m[4] ?? "", "00", "00", undefined);
  if (dateMs === undefined) return undefined;
  return { code, dateMs };
}

/** True for a well-formed storm id of A.3 (any code, §20.12) with a real date. */
export function isStormId(v: string): boolean {
  return parseStormId(v) !== undefined;
}

/** Letters of one writing system; Han, Hiragana and Katakana count as one (Japanese mixes them). */
const SCRIPT_GROUPS: readonly [string, RegExp][] = [
  ["Latin", /\p{Script=Latin}/u],
  ["Cyrillic", /\p{Script=Cyrillic}/u],
  ["Greek", /\p{Script=Greek}/u],
  ["Armenian", /\p{Script=Armenian}/u],
  ["Hebrew", /\p{Script=Hebrew}/u],
  ["Arabic", /\p{Script=Arabic}/u],
  ["Hangul", /\p{Script=Hangul}/u],
  ["CJK", /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u],
];

/** The scripts a label's letters use (several means a possible lookalike). */
function scriptsOf(label: string): string[] {
  const found = new Set<string>();
  for (const ch of label)
    for (const [name, re] of SCRIPT_GROUPS)
      if (re.test(ch)) {
        found.add(name);
        break;
      }
  return [...found];
}

const LOOKALIKES: Readonly<Record<string, string>> = {
  а: "a",
  в: "b",
  с: "c",
  е: "e",
  к: "k",
  м: "m",
  н: "h",
  о: "o",
  р: "p",
  т: "t",
  у: "y",
  х: "x",
  і: "i",
  ј: "j",
  ѕ: "s",
  ԁ: "d",
  ԛ: "q",
  ԝ: "w",
  α: "a",
  ε: "e",
  ι: "i",
  κ: "k",
  ν: "v",
  ο: "o",
  ρ: "p",
  τ: "t",
  υ: "u",
  χ: "x",
  "0": "o",
  "1": "l",
};

/** NFKC, lower case, accents dropped, and common Cyrillic/Greek/digit lookalikes mapped to Latin. */
function foldLabel(label: string): string {
  const plain = label.normalize("NFKC").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
  return Array.from(plain, (c) => LOOKALIKES[c] ?? c).join("");
}

/** §20.12: a region is a free label, 1-64 printable characters, trimmed. */
function regionLabelProblem(v: string): string | undefined {
  if (v !== v.trim() || v === "" || codePoints(v) > 64 || hasControl(v))
    return "expected a region label of 1-64 printable characters";
  return undefined;
}

const MODEL_VALUE_RE = /^(?:\d{1,4}(?:\.\d)?|unknown)$/;

/** `ICON-EU=<v>, IFS=<v>, GFS=<v>, GEM=<v>`: the four names exactly once, in any order. */
function parseModels(v: string): { numeric: number } | undefined {
  const parts = v.split(", ");
  if (parts.length !== MODEL_NAMES.length) return undefined;
  const seen = new Set<string>();
  let numeric = 0;
  for (const p of parts) {
    const eq = p.indexOf("=");
    if (eq < 0) return undefined;
    const rawName = p.slice(0, eq);
    const val = p.slice(eq + 1);
    // A.12: PowScout v4 writes ICON for ICON-EU; both name the same model (counted once)
    const name = rawName === "ICON" ? "ICON-EU" : rawName;
    if (!MODEL_NAMES.includes(name) || seen.has(name)) return undefined;
    if (!MODEL_VALUE_RE.test(val)) return undefined;
    seen.add(name);
    if (val !== "unknown") numeric++;
  }
  return { numeric };
}

function parsePct(v: string): number | undefined {
  const m = /^(\d{1,3})%?$/.exec(v);
  if (!m) return undefined;
  const n = Number(m[1]);
  return n <= 100 ? n : undefined;
}

const HHMM = "(?:[01]\\d|2[0-3]):[0-5]\\d";
const PERIOD_FIXED_RE = new RegExp(`^fixed ${HHMM}-${HHMM}$`);

function validUrl(v: string): boolean {
  return v.length <= 300 && /^https:\/\/[^\s/?#]\S*$/.test(v);
}

function validStamped(v: string): boolean {
  const m = /^(.+?) @ (\S+) \| (\S+)$/.exec(v);
  if (!m) return false;
  if (parseSnow(m[1] ?? "") === undefined) return false;
  const local = parseLocal(m[2] ?? "");
  const utc = parseUtc(m[3] ?? "");
  return local !== undefined && utc !== undefined && local.instant === utc;
}

const validSettlementValueNow = validStamped;

// ---------------------------------------------------------------------------------------------
// Value check per key: an error message (never quoting the value) or undefined.

/** The run_time_utc freshness rule (also used for heartbeats): not in the future, 6 h (relayed 48 h). */
function runTimeError(t: number, ctx: ParseContext): string | undefined {
  if (t > ctx.now) return "time is in the future";
  const relayed = ctx.relayed === true;
  if (ctx.now - t > (relayed ? 48 : 6) * HOUR) {
    return `time is more than ${relayed ? "48" : "6"} h old`;
  }
  return undefined;
}

function checkValue(key: string, v: string, ctx: ParseContext): string | undefined {
  const want = (what: string): string => `expected ${what}`;
  switch (key) {
    case "type":
      return BLOCK_TYPES.includes(v)
        ? undefined
        : want("PICK, MARKET_READING, AFTER_STORM or SNOW_TABLE");
    case "run_time_utc": {
      const t = parseUtc(v);
      if (t === undefined) return want("a UTC time YYYY-MM-DDTHH:MMZ");
      return runTimeError(t, ctx);
    }
    case "storm_id":
      return parseStormId(v) === undefined
        ? want("<REGIONCODE>-<YYYYMMDD>-<short> with a well-formed code and a real date")
        : undefined;
    case "rank":
      return /^[123]$/.test(v) ? undefined : want("1, 2 or 3");
    case "region":
      return regionLabelProblem(v);
    case "resort":
      return codePoints(v) <= 64 ? undefined : want("text of at most 64 characters");
    case "country":
      return COUNTRIES.has(v) ? undefined : want("an assigned ISO 3166-1 alpha-2 code");
    case "resort_lat_lon":
      return validLatLon(v) ? undefined : want("<lat>, <lon> with 1-5 decimals");
    case "resort_timezone":
      return zoneFormatter(v) === null ? want("an IANA zone (Area/City)") : undefined;
    case "source":
      return codePoints(v) <= 120 ? undefined : want("text of at most 120 characters");
    case "next_0_3_days":
    case "next_3_6_days":
    case "next_6_9_days":
      return parseSnowList(v) === undefined
        ? want("'none' or up to 15 entries '<name> <CC> <cm>' separated by '; ' (name 1-48 chars)")
        : undefined;
    case "backup_resorts":
    case "notes":
    case "base_depth_cm":
    case "lifts_open":
    case "open_status":
    case "freezing_level_m":
    case "wind":
    case "settlement_updates":
    case "resort_station":
    case "other_sources":
      return undefined; // display-only free text (A.2); length and characters are checked by the caller
    case "settlement_stamp":
      return v === "full" || v === "date-only" ? undefined : want("full or date-only");
    case "storm_window_local":
      return parseSpanLocal(v) === undefined
        ? want("<local>/<local> with the end after the start")
        : undefined;
    case "storm_window_utc":
    case "after_storm_period":
      return parseSpanUtc(v) === undefined
        ? want("<utc>/<utc> with the end after the start")
        : undefined;
    case "forecast_top_cm":
    case "forecast_bottom_cm":
    case "fair_line_cm":
      return /^\d{1,4}(?:\.\d)?$/.test(v) || parseSnow(v) !== undefined
        ? undefined
        : want("a number of cm or '<n> cm' / '<n> cm (<m> in)' with a consistent conversion");
    case "after_storm_total_cm":
      return parseSnow(v) === undefined
        ? want("'<n> cm' or '<n> cm (<m> in)' with a consistent conversion")
        : undefined;
    case "models_cm":
      return parseModels(v) === undefined
        ? want("ICON-EU=<v>, IFS=<v>, GFS=<v>, GEM=<v> (each name once, <v> a number or unknown)")
        : undefined;
    case "rain_risk":
      return ["none", "low", "medium", "high"].includes(v)
        ? undefined
        : want("none, low, medium or high");
    case "chance_20cm":
    case "chance_30cm":
    case "chance_50cm":
    case "chance_80cm":
      return parsePct(v) === undefined ? want("a percentage 0-100") : undefined;
    case "confidence": {
      const m = /^(low|medium|high) [-—–] (.+)$/s.exec(v);
      return m !== null && codePoints(m[2] ?? "") <= 200
        ? undefined
        : want("low|medium|high, then - or an em or en dash, <reason of at most 200 characters>");
    }
    case "settlement_source_url":
      return validUrl(v) ? undefined : want("an https URL of at most 300 characters, no spaces");
    case "settlement_field_label":
      return codePoints(v) <= 100 ? undefined : want("text of at most 100 characters");
    case "settlement_value_now":
      return validSettlementValueNow(v)
        ? undefined
        : want("'<snow> @ <local> | <utc>' with both stamps the same instant");
    case "settlement_period":
      return v === "24h" || v === "48h" || v === "since last report" || PERIOD_FIXED_RE.test(v)
        ? undefined
        : want("24h, 48h, since last report or fixed HH:MM-HH:MM");
    case "settlement_measured":
      return v === "yes" || v === "no" ? undefined : want("yes or no");
    case "resort_top_m":
      return /^\d{1,5}$/.test(v) ? undefined : want("an integer of at most 5 digits");
    case "resort_base_m":
      return /^(?:0|[1-9]\d{0,3})$/.test(v) && Number(v) <= 9000
        ? undefined
        : want("an integer 0-9000 (or unknown)");
    case "resort_report_url":
      return validUrl(v) ? undefined : want("an https URL of at most 300 characters, no spaces");
    case "station_id":
      return codePoints(v) <= 64 ? undefined : want("text of at most 64 characters");
    case "station_depth_now":
    case "station_depth_start":
      return validStamped(v)
        ? undefined
        : want("'<snow> @ <local> | <utc>' with both stamps the same instant");
    default: {
      const pricing = checkPricingValue(key, v, ctx);
      return pricing === null ? checkStationValue(key, v) : pricing; // null = not a pricing key
    }
  }
}

const ELEV = String.raw`(\d{1,4}|unknown)`;
const EXPERT_SNOW_RE = new RegExp(String.raw`^(\d{1,4})-(\d{1,4}) cm @ ${ELEV} m$`);
const POINT_CM_RE = new RegExp(String.raw`^(\d{1,4}) cm @ ${ELEV} m$`);

/** A.10b value checks; `null` when `key` is not a pricing key. */
function checkPricingValue(key: string, v: string, ctx: ParseContext): string | undefined | null {
  const want = (what: string): string => `expected ${what}`;
  const field =
    key === "snowforecast_cm"
      ? key
      : (/^(?:expert|nearby)_[123]_([a-z_]+)$/.exec(key)?.[1] ?? null);
  if (field === null) return null;
  switch (field) {
    case "source":
      return codePoints(v) <= 64 ? undefined : want("text of at most 64 characters");
    case "url":
      return validUrl(v) ? undefined : want("an https URL of at most 300 characters, no spaces");
    case "issued_utc": {
      const t = parseUtc(v);
      if (t === undefined) return want("a UTC time YYYY-MM-DDTHH:MMZ");
      return t > ctx.now ? "time is in the future" : undefined;
    }
    case "snow_cm": {
      const m = EXPERT_SNOW_RE.exec(v);
      return m !== null && Number(m[1]) <= Number(m[2])
        ? undefined
        : want("'<lo>-<hi> cm @ <elev> m' with lo <= hi and elev 0-9999 or unknown");
    }
    case "snowforecast_cm":
    case "total_cm":
      return POINT_CM_RE.test(v)
        ? undefined
        : want("'<cm> cm @ <elev> m' with cm 0-9999 and elev 0-9999 or unknown");
    case "period_local":
      return parseSpanLocal(v) === undefined
        ? want("<local>/<local> with the end after the start")
        : undefined;
    default:
      return null;
  }
}

function checkStationValue(key: string, v: string): string | undefined {
  const m = STATION_KEY_RE.exec(key);
  if (m === null) return "unknown key";
  const n = m[1];
  const want = (what: string): string => `expected ${what}`;
  switch (m[2]) {
    case "name":
      if (v === "none") {
        return n === "1" ? undefined : want("a station name (none is only allowed for station 1)");
      }
      return codePoints(v) <= 64 ? undefined : want("text of at most 64 characters");
    case "network":
    case "id":
      return codePoints(v) <= 64 ? undefined : want("text of at most 64 characters");
    case "url":
      return validUrl(v) ? undefined : want("an https URL of at most 300 characters, no spaces");
    case "elevation_m":
      return /^\d{1,5}$/.test(v) ? undefined : want("an integer of at most 5 digits");
    case "lat_lon":
      return validLatLon(v) ? undefined : want("<lat>, <lon> with 1-5 decimals");
    case "distance_km":
      return /^\d{1,4}(?:\.\d{1,2})?$/.test(v)
        ? undefined
        : want("a number of km with at most 2 decimals");
    case "updates":
    case "how_to_read":
      return undefined;
    case "last_storm_check":
      return codePoints(v) <= 200 ? undefined : want("text of at most 200 characters");
    case "data_url":
      return validUrl(v) ? undefined : want("an https URL of at most 300 characters, no spaces");
    case "depth_now":
      return validStamped(v)
        ? undefined
        : want("'<snow> @ <local> | <utc>' with both stamps the same instant");
    case "measures":
      return v === "depth" || v === "new snow" || v === "both"
        ? undefined
        : want("depth, new snow or both");
    default:
      return "unknown key";
  }
}

// ---------------------------------------------------------------------------------------------
// The parser

interface Entry {
  key: string;
  value: string;
  line: number;
  ok: boolean; // false when the line was already reported as an error
}

interface RawBlock {
  v3: boolean;
  line: number;
  entries: Map<string, Entry>;
}

interface OpenReport {
  v3: boolean;
  line: number;
  blocks: RawBlock[];
  cur: RawBlock | null;
}

const HEADER_V2 = "POWSCOUT REPORT v2";
const HEADER_V3 = "POWSCOUT REPORT v3";
const HEADER_V4 = "POWSCOUT REPORT v4"; // A.12: an alias of v3
const HEADER_V1 = "POWSCOUT REPORT v1";
const HEARTBEAT_RE = /^POWSCOUT (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?Z) (?:—|-) no picks$/;
const NEAR_MISS_RE = /^POWSCOUT\s+(?:REPORT\b|\d{4}-)/i;
const KEY_LINE_RE = /^([a-z0-9_]+): (.*)$/s;
const KEY_LOOSE_RE = /^([a-z0-9_]+):/;

/** An error key is only ever an Appendix A key; unknown names are never echoed (R9). */
const known = (k: string | null | undefined, v3: boolean): string | null =>
  k !== null && k !== undefined && (v3 ? KEY_SET_V3 : KEY_SET).has(k) ? k : null;

/** Unicode format characters (Cf), line and paragraph separators (Zl, Zp) and NBSP. */
const HIDDEN_CHARS_RE = /[\p{Cf}\p{Zl}\p{Zp}\u00A0]/u;

type ErrFn = (line: number, key: string | null, message: string) => void;

function trimSpaces(s: string): string {
  return s.replace(/^ +| +$/g, "");
}

/** Every C0 control except LF and TAB, DEL and every C1 control. */
function hasControl(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if ((c < 0x20 && c !== 0x09) || (c >= 0x7f && c <= 0x9f)) return true;
  }
  return false;
}

export function parsePowscout(input: string, ctx: ParseContext): ParseResult {
  const errors: ParseError[] = [];
  const err: ErrFn = (line, key, message) => {
    errors.push({ line, key, message });
  };
  const warnings: ParseError[] = [];
  const warn: ErrFn = (line, key, message) => {
    warnings.push({ line, key, message });
  };
  const rejected = (): ParseResult => ({
    reports: [],
    heartbeats: [],
    warnings: [],
    errors: errors
      .map((e, i) => ({ e, i }))
      .sort((a, b) => a.e.line - b.e.line || a.i - b.i)
      .map((x) => x.e),
  });

  if (Buffer.byteLength(input, "utf8") > MAX_INPUT_BYTES) {
    err(0, null, `input is larger than ${String(MAX_INPUT_BYTES)} bytes`);
    return rejected();
  }

  const lines = input.replace(/\r\n/g, "\n").split("\n");
  const reports: { line: number; blocks: RawBlock[] }[] = [];
  const heartbeats: Heartbeat[] = [];
  let open: OpenReport | null = null;
  let reportCount = 0;

  const blockOf = (o: OpenReport, n: number): RawBlock => {
    if (o.cur === null) {
      o.cur = { v3: o.v3, line: n, entries: new Map() };
      o.blocks.push(o.cur);
    }
    return o.cur;
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const n = idx + 1;
    const line = lines[idx] ?? "";
    const tooLong = line.length > MAX_LINE_CHARS && codePoints(line) > MAX_LINE_CHARS;
    const control = hasControl(line);
    const trimmed = trimSpaces(line);

    if (tooLong || control) {
      const key = open !== null ? known(KEY_LOOSE_RE.exec(line)?.[1], open.v3) : null;
      err(
        n,
        key,
        control ? "control character in the input" : "line is longer than 1100 characters",
      );
      if (open !== null && trimmed !== "") {
        const b = blockOf(open, n);
        if (key !== null && !b.entries.has(key)) {
          b.entries.set(key, { key, value: "", line: n, ok: false });
        }
      }
      continue;
    }

    if (
      trimmed === HEADER_V2 ||
      trimmed === HEADER_V3 ||
      trimmed === HEADER_V4 ||
      trimmed === HEADER_V1
    ) {
      if (open !== null) {
        err(open.line, null, "report is not closed by END before the next header");
        open = null;
      }
      if (trimmed === HEADER_V1) err(n, null, "v1 not accepted, send v2");
      else {
        reportCount++;
        if (reportCount > MAX_REPORTS) {
          err(n, null, `more than ${String(MAX_REPORTS)} reports in one submission`);
        }
        open = {
          v3: trimmed === HEADER_V3 || trimmed === HEADER_V4,
          line: n,
          blocks: [],
          cur: null,
        };
      }
      continue;
    }

    if (open === null) {
      const hb = HEARTBEAT_RE.exec(trimmed);
      if (hb) {
        const at = parseUtc(hb[1] ?? "");
        const msg =
          at === undefined ? "heartbeat time is not a valid UTC time" : runTimeError(at, ctx);
        if (msg !== undefined || at === undefined) err(n, null, msg ?? "heartbeat time is invalid");
        else heartbeats.push({ line: n, at });
      } else if (NEAR_MISS_RE.test(trimmed)) {
        // a near-miss header or heartbeat must never be dropped silently
        err(n, null, "line starts with POWSCOUT but is not a v2 header or a valid heartbeat");
      }
      continue; // anything else outside a report is chat noise
    }

    if (trimmed === "END") {
      reports.push({ line: open.line, blocks: open.blocks });
      if (open.blocks.length === 0) err(open.line, null, "report has no block");
      if (open.blocks.length > MAX_BLOCKS) {
        err(open.line, null, `report has more than ${String(MAX_BLOCKS)} blocks`);
      }
      open = null;
      continue;
    }
    if (trimmed === "") {
      open.cur = null;
      continue;
    }

    // a line inside a block
    const block = blockOf(open, n);
    const m = KEY_LINE_RE.exec(line);
    if (!m) {
      const key = known(KEY_LOOSE_RE.exec(line)?.[1], block.v3);
      err(n, key, "expected 'key: value' with exactly one space after the colon");
      if (key !== null && !block.entries.has(key)) {
        block.entries.set(key, { key, value: "", line: n, ok: false });
      }
      continue;
    }
    const key = m[1] ?? "";
    const value = trimSpaces(m[2] ?? "");
    if (block.line === n && key !== "type") {
      err(n, known(key, block.v3), "the first line of a block must be type");
    }
    if (!(block.v3 ? KEY_SET_V3 : KEY_SET).has(key)) {
      err(n, null, "unknown key");
      continue;
    }
    if (block.entries.has(key)) {
      err(n, key, "duplicate key in this block");
      continue;
    }
    const entry: Entry = { key, value, line: n, ok: false };
    block.entries.set(key, entry);
    if (value === "") {
      err(n, key, "empty value");
    } else if (value.includes("\t")) {
      err(n, key, "TAB in a value");
    } else if (HIDDEN_CHARS_RE.test(value)) {
      err(n, key, "value contains a format, separator or non-breaking-space character");
    } else {
      const max =
        key === "notes" ||
        key === "other_sources" ||
        (SNOW_LIST_KEYS as readonly string[]).includes(key)
          ? 1000
          : 300;
      if (codePoints(value) > max) {
        err(n, key, `value is longer than ${String(max)} characters`);
      } else if (value === "unknown" && key !== "type") {
        entry.ok = true;
      } else {
        const msg = checkValue(key, value, ctx);
        if (msg === undefined) entry.ok = true;
        else err(n, key, msg);
      }
    }
  }

  if (open !== null) err(open.line, null, "report has no END line");

  const seenPicks = new Set<string>();
  const snowTables = { n: 0 };
  const parsedReports: ParsedReport[] = reports.map((r) =>
    finalizeReport(r, ctx, err, warn, seenPicks, snowTables),
  );

  if (errors.length === 0 && parsedReports.length === 0 && heartbeats.length === 0) {
    err(0, null, "no PowScout report and no heartbeat found");
  }
  if (errors.length > 0) return rejected();
  return { reports: parsedReports, heartbeats, errors: [], warnings };
}

function finalizeReport(
  r: { line: number; blocks: RawBlock[] },
  ctx: ParseContext,
  err: ErrFn,
  warn: ErrFn,
  seenPicks: Set<string>,
  snowTables: { n: number },
): ParsedReport {
  const out: ParsedBlock[] = [];
  let runRef: number | undefined;
  for (const b of r.blocks) {
    const type = finalizeBlock(b, ctx, err, warn);
    if (type === "SNOW_TABLE" && ++snowTables.n > 1) {
      err(
        b.entries.get("type")?.line ?? b.line,
        "type",
        "more than one SNOW_TABLE in this submission",
      );
    }
    const sid = b.entries.get("storm_id");
    const rank = b.entries.get("rank");
    if (type === "PICK" && sid?.ok === true && rank?.ok === true) {
      const id = `${sid.value}|${rank.value}`;
      if (seenPicks.has(id)) {
        err(sid.line, "storm_id", "repeated (storm_id, rank) among the PICK blocks");
      }
      seenPicks.add(id);
    }
    const run = b.entries.get("run_time_utc");
    if (run?.ok === true && run.value !== "unknown") {
      const t = parseUtc(run.value);
      if (t !== undefined) {
        if (runRef === undefined) runRef = t;
        else if (runRef !== t) {
          err(
            run.line,
            "run_time_utc",
            "run_time_utc differs from the other blocks of this report",
          );
        }
      }
    }
    if (type !== undefined) {
      const fields: Record<string, string> = {};
      for (const [k, e] of b.entries) fields[k] = e.value;
      out.push({ type, line: b.entries.get("type")?.line ?? b.line, fields });
    }
  }
  return { line: r.line, blocks: out };
}

/** Per-block rules that need several keys: required keys, A.5 specials and cross-key checks. */
function finalizeBlock(
  b: RawBlock,
  ctx: ParseContext,
  err: ErrFn,
  warn: ErrFn,
): BlockType | undefined {
  /** A key that is present, valid and not `unknown`. */
  const get = (k: string): Entry | undefined => {
    const e = b.entries.get(k);
    return e?.ok === true && e.value !== "unknown" ? e : undefined;
  };
  const typeEntry = b.entries.get("type");
  if (typeEntry === undefined) {
    err(b.line, "type", "block has no type line");
    return undefined;
  }
  if (!typeEntry.ok) return undefined;
  const type = typeEntry.value as BlockType;
  const typeLine = typeEntry.line;

  // A.11: SNOW_TABLE only in v3 reports, with only its own keys; its keys nowhere else
  if (type === "SNOW_TABLE") {
    if (!b.v3) err(typeLine, "type", "SNOW_TABLE needs a POWSCOUT REPORT v3");
    else {
      for (const [k, e] of b.entries) {
        if (!SNOW_TABLE_KEYS.has(k)) {
          err(e.line, k, "key is not allowed in a SNOW_TABLE block");
          e.ok = false;
        }
      }
      const notes = b.entries.get("notes");
      if (notes?.ok === true && codePoints(notes.value) > 300) {
        err(notes.line, "notes", "value is longer than 300 characters");
      }
      const src = b.entries.get("source");
      if (src?.ok === true && src.value !== "unknown" && codePoints(src.value) > 120) {
        err(src.line, "source", "value is longer than 120 characters");
      }
      // keep the canonical list text (a trailing "..." dropped)
      for (const k of SNOW_LIST_KEYS) {
        const e = b.entries.get(k);
        const list = e?.ok === true ? parseSnowList(e.value) : undefined;
        if (e !== undefined && list !== undefined) e.value = snowListText(list);
      }
    }
  } else if (b.v3) {
    for (const [k, e] of b.entries) {
      if (k === "source" || (SNOW_LIST_KEYS as readonly string[]).includes(k)) {
        err(e.line, null, "unknown key");
        e.ok = false;
      }
    }
  }

  // A.10: station_N_* only in PICK, station_id / station_depth_* only in MARKET_READING;
  // A.10b: expert_N_* and snowforecast_cm only in PICK, nearby_N_* only in AFTER_STORM
  if (b.v3) {
    for (const [k, e] of b.entries) {
      const stationKey =
        STATION_KEY_RE.test(k) ||
        EXPERT_KEY_RE.test(k) ||
        k === "snowforecast_cm" ||
        k === "resort_base_m";
      const readingKey =
        k === "station_id" || k === "station_depth_now" || k === "station_depth_start";
      const nearbyKey = NEARBY_KEY_RE.test(k);
      if (
        (stationKey && type !== "PICK") ||
        (readingKey && type !== "MARKET_READING") ||
        (nearbyKey && type !== "AFTER_STORM")
      ) {
        err(e.line, null, "unknown key");
        e.ok = false;
      }
    }
  }

  for (const k of (b.v3 ? REQUIRED_V3 : REQUIRED)[type]) {
    const e = b.entries.get(k);
    if (e === undefined) err(typeLine, k, "required key is missing");
    else if (e.ok && e.value === "unknown") err(e.line, k, "required key may not be unknown");
  }

  if (type === "PICK") {
    const models = get("models_cm");
    const parsed = models ? parseModels(models.value) : undefined;
    if (models !== undefined && parsed !== undefined && parsed.numeric < 2) {
      err(models.line, "models_cm", "a PICK needs at least two numeric model values");
    }
    const period = get("settlement_period");
    if (
      !b.v3 &&
      period !== undefined &&
      period.value !== "24h" &&
      !PERIOD_FIXED_RE.test(period.value)
    ) {
      err(
        period.line,
        "settlement_period",
        "a PICK needs a dated daily value: 24h or fixed HH:MM-HH:MM",
      );
    }
    const measured = get("settlement_measured");
    if (!b.v3 && measured !== undefined && measured.value !== "yes") {
      err(measured.line, "settlement_measured", "a PICK needs a measured field (yes)");
    }
  }

  if (b.v3) {
    if (type === "PICK") {
      const base = get("resort_base_m");
      const top = get("resort_top_m");
      if (base !== undefined && top !== undefined && Number(base.value) > Number(top.value)) {
        err(base.line, "resort_base_m", "resort_base_m must not exceed resort_top_m");
      }
      checkStations(b, err);
      checkPricing(b, "expert", err);
    }
    if (type === "AFTER_STORM") checkPricing(b, "nearby", err);
    if (type === "MARKET_READING") checkReading3(b, typeLine, get, err);
  }

  // chance_* are non-increasing from 20 to 80 cm
  let prev: number | undefined;
  for (const k of ["chance_20cm", "chance_30cm", "chance_50cm", "chance_80cm"]) {
    const e = get(k);
    const v = e ? parsePct(e.value) : undefined;
    if (e === undefined || v === undefined) continue;
    if (prev !== undefined && v > prev) {
      err(e.line, k, "chance values must not increase from 20 cm to 80 cm");
    }
    prev = v;
  }

  // storm_id against region and against the window date
  const sid = get("storm_id");
  const stormId = sid ? parseStormId(sid.value) : undefined;
  const region = get("region");
  if (sid !== undefined && stormId !== undefined && region !== undefined) {
    const reg = ctx.regions.find((x) => x.name === region.value);
    if (reg !== undefined && reg.code !== stormId.code) {
      warn(
        sid.line,
        "storm_id",
        `storm_id code ${stormId.code} differs from region ${reg.name} code ${reg.code}`,
      );
    }
  }
  if (region !== undefined) {
    const scripts = scriptsOf(region.value);
    if (scripts.length > 1)
      warn(
        region.line,
        "region",
        `region ${region.value} mixes scripts (${scripts.join(", ")}); it may imitate another name`,
      );
    if (!ctx.regions.some((x) => x.name === region.value)) {
      const folded = foldLabel(region.value);
      const known = ctx.regions.find((x) => foldLabel(x.name) === folded);
      if (known !== undefined)
        warn(region.line, "region", `region ${region.value} looks like known region ${known.name}`);
    }
  }
  const wUtc = get("storm_window_utc");
  const spanUtc = wUtc ? parseSpanUtc(wUtc.value) : undefined;
  if (sid !== undefined && stormId !== undefined && spanUtc !== undefined) {
    const startDay = Math.floor(spanUtc[0] / DAY) * DAY;
    if (Math.abs(stormId.dateMs - startDay) > 3 * DAY) {
      err(sid.line, "storm_id", "storm_id date is more than 3 days from the window start");
    }
  }

  // local and UTC windows: the same instants, and the zone's real offsets
  const wLocal = get("storm_window_local");
  const spanLocal = wLocal ? parseSpanLocal(wLocal.value) : undefined;
  if (wLocal !== undefined && spanLocal !== undefined && spanUtc !== undefined) {
    if (spanLocal[0].instant !== spanUtc[0] || spanLocal[1].instant !== spanUtc[1]) {
      err(wLocal.line, "storm_window_local", "local and UTC windows are not the same instants");
    } else {
      const tz = get("resort_timezone");
      if (tz !== undefined) {
        for (const stamp of spanLocal) {
          const real = zoneOffsetMin(tz.value, stamp.instant);
          if (real === undefined || real !== stamp.offsetMin) {
            err(
              wLocal.line,
              "storm_window_local",
              "local offset is not the zone's offset at that instant",
            );
            break;
          }
        }
      }
    }
  }

  // settlement_value_now: its local offset must be the zone's real offset at that instant
  const now = get("settlement_value_now");
  const zone = get("resort_timezone");
  if (now !== undefined && zone !== undefined) {
    const local = parseLocal(/^(.+?) @ (\S+) \| (\S+)$/.exec(now.value)?.[2] ?? "");
    if (local !== undefined) {
      const real = zoneOffsetMin(zone.value, local.instant);
      if (real === undefined || real !== local.offsetMin) {
        err(
          now.line,
          "settlement_value_now",
          "local offset is not the zone's offset at that instant",
        );
      }
    }
  }

  // station_depth_*: the offset must be the zone's real offset (no settlement_stamp exception)
  // station_depth_now, station_depth_start and station_N_depth_now accept any offset (A.10 time-zone amendment)

  // settlement_stamp: date-only means the page gives a date only, read as local T00:00
  const stamp = b.entries.get("settlement_stamp");
  if (now !== undefined && stamp?.ok === true && stamp.value === "date-only") {
    const stampLocal = /^(.+?) @ (\S+) \| (\S+)$/.exec(now.value)?.[2] ?? "";
    if (!/T00:00(?::00)?[+-]\d{2}:\d{2}$/.test(stampLocal)) {
      err(
        now.line,
        "settlement_value_now",
        "settlement_stamp date-only needs the local time T00:00",
      );
    }
  }

  // §20.12 (was D31): a PICK outside its region's season is only a warning
  if (type === "PICK" && region !== undefined && spanUtc !== undefined) {
    const season = ctx.regions.find((x) => x.name === region.value)?.season;
    if (season !== undefined) {
      const d = new Date(spanUtc[0]);
      const md = `${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
      const inside =
        season.from <= season.to
          ? md >= season.from && md <= season.to
          : md >= season.from || md <= season.to;
      if (!inside) {
        warn(
          region.line,
          "region",
          `region ${region.value} is outside its usual season (${season.from}–${season.to})`,
        );
      }
    }
  }
  return type;
}

/** A.10 station rules of a v3 PICK block. Errors are on the line of the key that needs the other. */
function checkStations(b: RawBlock, err: ErrFn): void {
  const okEntry = (k: string): Entry | undefined => {
    const e = b.entries.get(k);
    return e?.ok === true ? e : undefined;
  };
  for (const n of [1, 2, 3]) {
    const pre = `station_${String(n)}_`;
    const name = b.entries.get(`${pre}name`);
    const others = [...b.entries.values()].filter(
      (e) => e.key.startsWith(pre) && e.key !== `${pre}name`,
    );
    if (name === undefined) {
      for (const e of others) err(e.line, e.key, `needs ${pre}name in the same block`);
      continue;
    }
    if (!name.ok) continue;
    if (name.value === "unknown") {
      err(name.line, name.key, "station name may not be unknown");
    } else if (name.value === "none") {
      // station_1_name: none allows no other station_* key in the block
      for (const e of b.entries.values()) {
        if (STATION_KEY_RE.test(e.key) && e.key !== name.key) {
          err(e.line, e.key, "station_1_name is none: no other station key is allowed");
        }
      }
    }
    if (n > 1 && okEntry(`station_${String(n - 1)}_name`) === undefined) {
      err(name.line, name.key, `station ${String(n)} needs station ${String(n - 1)}`);
    }
  }
}

/**
 * A.10b chaining of `expert_N_*` (PICK) and `nearby_N_*` (AFTER_STORM): any key of group N needs
 * `<prefix>_N_source` (not `unknown`) in the block, and group N > 1 needs group N - 1. Errors are on the
 * line of the dependent key.
 */
function checkPricing(b: RawBlock, prefix: "expert" | "nearby", err: ErrFn): void {
  const usable = (k: string): boolean => {
    const e = b.entries.get(k);
    return e?.ok === true && e.value !== "unknown";
  };
  for (const n of [1, 2, 3]) {
    const pre = `${prefix}_${String(n)}_`;
    const group = [...b.entries.values()].filter((e) => e.key.startsWith(pre));
    if (group.length === 0) continue;
    const source = b.entries.get(`${pre}source`);
    if (source === undefined || (source.ok && source.value === "unknown")) {
      for (const e of group)
        if (e !== source) err(e.line, e.key, `needs ${pre}source (not unknown) in the same block`);
    }
    if (n > 1 && !usable(`${prefix}_${String(n - 1)}_source`)) {
      const at = source ?? group[0];
      if (at !== undefined)
        err(at.line, at.key, `${prefix} ${String(n)} needs ${prefix} ${String(n - 1)}`);
    }
  }
}

/** A.10 rules of a v3 MARKET_READING: station_id for depths, depth-or-settlement, settlement keys. */
function checkReading3(
  b: RawBlock,
  typeLine: number,
  get: (k: string) => Entry | undefined,
  err: ErrFn,
): void {
  const stationId = get("station_id");
  for (const k of ["station_depth_now", "station_depth_start"]) {
    const d = b.entries.get(k);
    if (d !== undefined && d.ok && stationId === undefined) {
      err(d.line, k, "needs station_id");
    }
  }
  if (get("station_depth_now") === undefined && get("settlement_value_now") === undefined) {
    err(typeLine, "station_depth_now", "needs station_depth_now or settlement_value_now");
  }
  const sv = get("settlement_value_now");
  if (sv !== undefined) {
    for (const k of ["settlement_source_url", "settlement_field_label", "settlement_period"]) {
      if (get(k) === undefined) {
        err(sv.line, "settlement_value_now", `needs ${k} (not unknown)`);
      }
    }
  }
}
