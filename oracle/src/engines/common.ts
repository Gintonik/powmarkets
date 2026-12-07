// Shared, pure helpers of the station engines (docs/oracle.md §3.3, §3.7, "R1 review additions"):
// Gregorian dates without any clock or locale, the day sequence with its bounds, the strict value cell,
// the CSV line splitter and the common entry checks. No clock, no I/O, no float arithmetic on values.
import type { DayValue, ParseErrorKind, ParseResult, RawResponse } from "../adapter.ts";
import { resolveLocal, zoneShortName } from "../days.ts";
import type { Network, SourceEntry } from "../sources.ts";
import { textToMm, type Unit, type UnitResult } from "../units.ts";

export const fail = (error: ParseErrorKind, detail: string): ParseResult => ({
  ok: false,
  error,
  detail,
});

// ---------------------------------------------------------------- dates

export interface Ymd {
  y: number;
  m: number;
  d: number;
}
export const MIN_YEAR = 1900;
export const MAX_YEAR = 2100;
export const MAX_ROW_GAP_DAYS = 400; // between two consecutive rows
export const MAX_DAYS = 40000; // first to last date, inclusive, per response

export const isLeap = (y: number): boolean => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
export function monthDays(y: number, m: number): number {
  if (m === 2) return isLeap(y) ? 29 : 28;
  return m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31;
}
export const key = (t: Ymd): number => t.y * 10000 + t.m * 100 + t.d;
export function next(t: Ymd): Ymd {
  if (t.d < monthDays(t.y, t.m)) return { y: t.y, m: t.m, d: t.d + 1 };
  if (t.m < 12) return { y: t.y, m: t.m + 1, d: 1 };
  return { y: t.y + 1, m: 1, d: 1 };
}
/** Days since 0001-01-01 (exact integer arithmetic). */
export function ordinal(t: Ymd): number {
  const y = t.y - 1;
  let n = y * 365 + (y - (y % 4)) / 4 - (y - (y % 100)) / 100 + (y - (y % 400)) / 400;
  for (let m = 1; m < t.m; m++) n += monthDays(t.y, m);
  return n + t.d;
}
export const label = (t: Ymd): string =>
  `${String(t.y).padStart(4, "0")}-${String(t.m).padStart(2, "0")}-${String(t.d).padStart(2, "0")}`;

/** The integer value of a string of ASCII digits (the caller has checked the characters). */
export function digitsToInt(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) n = n * 10 + (s.charCodeAt(i) - 48);
  return n;
}

/** A real Gregorian date within 1900-2100, else null. */
export function boundedDate(y: number, m: number, d: number): Ymd | null {
  if (y < MIN_YEAR || y > MAX_YEAR || m < 1 || m > 12 || d < 1 || d > monthDays(y, m)) return null;
  return { y, m, d };
}

const ISO_DATE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;
/** `YYYY-MM-DD` of a real Gregorian date (any year), else null; used for request windows. */
export function isoDate(text: string): Ymd | null {
  const m = ISO_DATE.exec(text);
  if (m === null) return null;
  const y = digitsToInt(m[1] ?? "");
  const mo = digitsToInt(m[2] ?? "");
  const d = digitsToInt(m[3] ?? "");
  if (y < 1 || mo < 1 || mo > 12 || d < 1 || d > monthDays(y, mo)) return null;
  return { y, m: mo, d };
}
/** The two dates of a request window; throws on a bad date or from > to. */
export function requestWindow(from: string, to: string): [Ymd, Ymd] {
  const a = isoDate(from);
  const b = isoDate(to);
  if (a === null) throw new Error(`requests: ${JSON.stringify(from)} is not a YYYY-MM-DD date`);
  if (b === null) throw new Error(`requests: ${JSON.stringify(to)} is not a YYYY-MM-DD date`);
  if (key(a) > key(b)) throw new Error(`requests: from ${from} is after to ${to}`);
  return [a, b];
}

/**
 * Ascending day sequence of one response: fills calendar days between two rows with `absent`, and
 * enforces the row-gap and total-span bounds (R1 review additions). `push` returns a detail text on
 * a date error, null otherwise.
 */
export class DaySeq {
  readonly days: DayValue[] = [];
  private prev: Ymd | null = null;
  private firstOrd = 0;

  push(
    date: Ymd,
    value:
      | { mm: number; final: boolean }
      | { missing: true; reason: "blank" | "not_measured" | "flagged" },
  ): string | null {
    const prev = this.prev;
    if (prev !== null && key(date) <= key(prev)) return "date is a duplicate or goes backwards";
    const ord = ordinal(date);
    if (prev === null) this.firstOrd = ord;
    else if (ord - ordinal(prev) > MAX_ROW_GAP_DAYS)
      return `more than ${MAX_ROW_GAP_DAYS} days after the previous row`;
    if (ord - this.firstOrd + 1 > MAX_DAYS) return `more than ${MAX_DAYS} days in one response`;
    if (prev !== null)
      for (let g = next(prev); key(g) < key(date); g = next(g))
        this.days.push({ day: label(g), missing: true, reason: "absent" });
    this.days.push({ day: label(date), ...value });
    this.prev = date;
    return null;
  }
}

// ---------------------------------------------------------------- value cells

const WS = /[\s\u00a0\u2000-\u200b\u3000\ufeff]/;

/**
 * A strict value cell (R1 review additions): never trimmed, no leading zeros (`0` and `0.5` are fine),
 * then §3.7 (`textToMm`, exact, rounded down once, bounded by max_daily_mm; a negative is `range`).
 */
export function strictMm(
  cell: string,
  unit: Unit,
  maxDailyMm: number,
  decimalComma = false,
): UnitResult<number> {
  if (cell === "" || WS.test(cell))
    return { ok: false, error: "format", detail: `not a number: ${JSON.stringify(cell)}` };
  const unsigned = cell.startsWith("-") ? cell.slice(1) : cell;
  const sep = decimalComma ? "," : ".";
  if (unsigned.length > 1 && unsigned.startsWith("0") && unsigned.charAt(1) !== sep)
    return { ok: false, error: "format", detail: `leading zero: ${JSON.stringify(cell)}` };
  return textToMm(cell, unit, { maxDailyMm, ...(decimalComma ? { decimalComma: true } : {}) });
}

// ---------------------------------------------------------------- text and lines

/** Latin-1 decoding: every byte is one code unit; cannot throw. */
export function latin1(bytes: Uint8Array, start: number): string {
  const parts: string[] = [];
  for (let i = start; i < bytes.length; i += 8192)
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
  return parts.join("");
}

export const mediaType = (raw: RawResponse): string => {
  const ct = raw.headers["content-type"];
  return ct === undefined ? "" : (ct.split(";")[0] ?? "").trim().toLowerCase();
};

/**
 * The common response checks, in the contract's order: status, content type, empty body.
 * `what` is the media type the engine expects.
 */
export function responseProblem(raw: RawResponse, what: string): ParseResult | null {
  if (raw.status !== 200) return fail("http", `HTTP status ${raw.status}`);
  if (mediaType(raw) !== what)
    return fail("schema", `content-type is ${JSON.stringify(raw.headers["content-type"] ?? null)}`);
  if (raw.body.length === 0) return fail("empty", "empty body");
  return null;
}

/**
 * Splits a CSV text into its data lines. The first line must be one of `headers` (else schema; a
 * leading UTF-8 BOM is the caller's business), the text must end with a line end (else format), no
 * data line is `empty`; a line is LF or CRLF terminated, may hold no other CR and may not be empty
 * (format). Returns the index of the matched header and the lines.
 */
export function csvLines(
  text: string,
  headers: readonly string[],
): { header: number; lines: string[] } | ParseResult {
  const firstEol = text.indexOf("\n");
  const first = firstEol < 0 ? text : text.slice(0, firstEol);
  const header = headers.indexOf(first.endsWith("\r") ? first.slice(0, -1) : first);
  if (header < 0) return fail("schema", "header line differs from the expected columns");
  if (firstEol < 0 || !text.endsWith("\n"))
    return fail("format", "body does not end with a line end (truncated)");
  if (firstEol + 1 === text.length) return fail("empty", "no data rows");
  const lines = text.slice(firstEol + 1, -1).split("\n");
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i] ?? "";
    if (line.endsWith("\r")) line = line.slice(0, -1);
    const at = `line ${i + 2}`;
    if (line.includes("\r")) return fail("format", `${at}: stray CR inside the line`);
    if (line === "") return fail("format", `${at}: empty line`);
    lines[i] = line;
  }
  return { header, lines };
}

export const isFailure = (x: unknown): x is ParseResult =>
  typeof x === "object" && x !== null && "ok" in x;

// ---------------------------------------------------------------- entry checks

export interface EntrySpec {
  unit: Unit;
  network: Network;
  endpoint: (url: string) => boolean;
  encoding: string;
  markers: SourceEntry["markers"];
  day: (d: SourceEntry["day"]) => boolean;
}

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** The per-network entry checks of Parser.parse: units first, then schema (§3.1 rule 1). */
export function entryProblem(src: SourceEntry, spec: EntrySpec): ParseResult | null {
  if (src.units !== spec.unit)
    return fail("units", `entry units are ${src.units}, this engine reads ${spec.unit}`);
  if (src.station === undefined) return fail("schema", "entry has no station block");
  if (src.station.network !== spec.network)
    return fail("schema", `station network ${src.station.network} is not ${spec.network}`);
  if (!spec.endpoint(src.endpoint)) return fail("schema", "entry endpoint is not the pinned form");
  if (src.encoding !== spec.encoding)
    return fail("schema", `entry encoding is ${src.encoding}, expected ${spec.encoding}`);
  const m = src.markers;
  const w = spec.markers;
  if (
    !sameList(m.zero, w.zero) ||
    !sameList(m.trace, w.trace) ||
    !sameList(m.missing, w.missing) ||
    !sameList(m.not_final, w.not_final)
  )
    return fail("schema", "entry markers differ from the engine's");
  if (src.decimal_comma) return fail("schema", "entry decimal_comma must be false");
  if (!spec.day(src.day)) return fail("schema", "entry day differs from the engine's");
  return null;
}

/** O23: the module-level `parse` helpers refuse a manual entry. */
export const manualProblem = (src: SourceEntry): ParseResult | null =>
  src.settlement === "manual" ? fail("schema", "manual entry: no reader (O23)") : null;

/** A deep, key-order-insensitive check that `extract` is exactly `want` (scalars and arrays). */
export function sameExtract(
  extract: Record<string, unknown>,
  want: Record<string, unknown>,
): boolean {
  const eq = (a: unknown, b: unknown): boolean => {
    if (Array.isArray(a) || Array.isArray(b))
      return (
        Array.isArray(a) &&
        Array.isArray(b) &&
        a.length === b.length &&
        a.every((x, i) => eq(x, b[i]))
      );
    return a === b;
  };
  const ka = Object.keys(extract).sort();
  const kb = Object.keys(want).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && eq(extract[k], want[k]));
}

// ---------------------------------------------------------------- update stamps (docs/oracle.md §3.4 items 2-5, D20)
// A resort page prints when it was updated. The stamp is read in a fixed format language (below), located in
// report.tz with the help of days.ts (the only module that knows zones; this file has no zone data, no clock
// and no locale), and mapped to a measuring day through the entry's stamp window.

export const STAMP_FUTURE_MS = 600000 as const; // 10 min: a stamp this far ahead of the fetch is refused
export const STAMP_MAX_AGE_MS = 172800000 as const; // 48 h: an older stamp is refused

/** Zone abbreviation -> allowed [UTC offset in minutes east, on daylight time]. */
export const ZONE_ABBREVIATIONS: Readonly<Record<string, readonly (readonly [number, boolean])[]>> =
  {
    PST: [[-480, false]],
    PDT: [[-420, true]],
    PT: [
      [-480, false],
      [-420, true],
    ],
    MST: [[-420, false]],
    MDT: [[-360, true]],
    MT: [
      [-420, false],
      [-360, true],
    ],
    CST: [[-360, false]],
    CDT: [[-300, true]],
    CT: [
      [-360, false],
      [-300, true],
    ],
    EST: [[-300, false]],
    EDT: [[-240, true]],
    ET: [
      [-300, false],
      [-240, true],
    ],
    AKST: [[-540, false]],
    AKDT: [[-480, true]],
    HST: [[-600, false]],
    JST: [[540, false]],
    UTC: [[0, false]],
    GMT: [[0, false]],
  };

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const WEEKDAY_NAMES = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
];

type TokenName =
  | "YYYY"
  | "MMMM"
  | "MMM"
  | "MM"
  | "M"
  | "dddd"
  | "ddd"
  | "DD"
  | "D"
  | "HH"
  | "H"
  | "hh"
  | "h"
  | "mm"
  | "ss"
  | "SSS"
  | "ZZ"
  | "Z"
  | "A"
  | "a";
// longest first, so that "MMMM" is read before "MM" and "ZZ" before "Z"
const TOKENS: readonly TokenName[] = [
  "YYYY",
  "MMMM",
  "MMM",
  "MM",
  "M",
  "dddd",
  "ddd",
  "DD",
  "D",
  "HH",
  "H",
  "hh",
  "h",
  "mm",
  "ss",
  "SSS",
  "ZZ",
  "Z",
  "A",
  "a",
];
type Tok = { lit: string } | { tok: TokenName };

const isAsciiLetter = (c: string): boolean => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z");

function badFormat(format: string, why: string): Error {
  return new Error(`stamp format ${JSON.stringify(format)}: ${why}`);
}

/** Tokenises a stamp format; throws an Error whose message contains "format" when it is invalid. */
function compileFormat(format: string, dateOnly: boolean): Tok[] {
  if (format === "") throw badFormat(format, "empty");
  const out: Tok[] = [];
  const addLit = (s: string): void => {
    const last = out[out.length - 1];
    if (last !== undefined && "lit" in last) last.lit += s;
    else out.push({ lit: s });
  };
  let i = 0;
  while (i < format.length) {
    const c = format.charAt(i);
    if (c === "[") {
      const end = format.indexOf("]", i + 1);
      if (end < 0) throw badFormat(format, "unclosed [");
      const inner = format.slice(i + 1, end);
      if (inner.includes("[")) throw badFormat(format, "nested [");
      addLit(inner);
      i = end + 1;
    } else if (c === "]") {
      throw badFormat(format, "stray ]");
    } else if (isAsciiLetter(c)) {
      const t = TOKENS.find((k) => format.startsWith(k, i));
      if (t === undefined) throw badFormat(format, `letter ${c} is no token (use [..])`);
      out.push({ tok: t });
      i += t.length;
    } else {
      addLit(c);
      i += 1;
    }
  }
  const names = out.flatMap((t) => ("tok" in t ? [t.tok] : []));
  const count = (...ks: TokenName[]): number => names.filter((n) => ks.includes(n)).length;
  const nYear = count("YYYY");
  const nMonth = count("MMMM", "MMM", "MM", "M");
  const nDay = count("DD", "D");
  const nWeekday = count("dddd", "ddd");
  const nHour24 = count("HH", "H");
  const nHour12 = count("hh", "h");
  const nMin = count("mm");
  const nSec = count("ss");
  const nMs = count("SSS");
  const nZone = count("ZZ", "Z");
  const nAmPm = count("A", "a");
  if (
    nYear > 1 ||
    nMonth > 1 ||
    nDay > 1 ||
    nWeekday > 1 ||
    nHour24 + nHour12 > 1 ||
    nMin > 1 ||
    nSec > 1 ||
    nMs > 1 ||
    nZone > 1 ||
    nAmPm > 1
  )
    throw badFormat(format, "a token is repeated");
  if (nMonth === 0 || nDay === 0) throw badFormat(format, "needs a month and a day");
  if (dateOnly) {
    if (nYear === 0) throw badFormat(format, "a date-only format needs YYYY");
    if (nHour24 + nHour12 + nMin + nSec + nMs + nZone + nAmPm > 0)
      throw badFormat(format, "a date-only format has no time or zone");
    return out;
  }
  if (nHour24 + nHour12 === 0 || nMin === 0)
    throw badFormat(format, "needs hours and minutes (a time-only or date-only stamp is refused)");
  if (nHour12 > 0 && nAmPm === 0) throw badFormat(format, "12-hour needs A or a");
  if (nHour24 > 0 && nAmPm > 0) throw badFormat(format, "24-hour with A or a");
  if (nSec > 0 && nMin === 0) throw badFormat(format, "ss needs mm");
  if (nMs > 0 && nSec === 0) throw badFormat(format, "SSS needs ss");
  return out;
}

/** Throws an Error (message contains "format") when `format` is not a valid stamp format. */
export function checkStampFormat(format: string, opts?: { dateOnly?: boolean }): void {
  compileFormat(format, opts?.dateOnly === true);
}

export type StampOutcome =
  | { kind: "day"; day: string } // the measuring-day label L, YYYY-MM-DD
  | { kind: "intraday" }
  | { kind: "undated" }
  | { kind: "fail"; error: "date" | "schema"; detail: string };

interface StampParts {
  y: number | null;
  mon: number;
  d: number;
  hour: number; // 0-23
  minute: number;
  second: number;
  zone: { abbr: string } | { offsetMin: number } | null;
  weekday: number | null; // 0 = Monday
  hasTime: boolean;
}

const isDigit = (c: string): boolean => c >= "0" && c <= "9";

/** Reads the stamp text against the tokens; null when it does not match exactly. */
function readStamp(toks: Tok[], text: string): StampParts | null {
  const p: StampParts = {
    y: null,
    mon: 0,
    d: 0,
    hour: 0,
    minute: 0,
    second: 0,
    zone: null,
    weekday: null,
    hasTime: false,
  };
  let at = 0;
  let pm: boolean | null = null;
  let hour12 = false;
  const fixed = (n: number): number | null => {
    if (at + n > text.length) return null;
    for (let k = 0; k < n; k++) if (!isDigit(text.charAt(at + k))) return null;
    const v = digitsToInt(text.slice(at, at + n));
    at += n;
    return v;
  };
  const upToTwo = (): number | null => {
    let n = 0;
    while (n < 2 && at + n < text.length && isDigit(text.charAt(at + n))) n++;
    if (n === 0) return null;
    if (n === 2 && text.charAt(at) === "0") return null; // no leading zero
    const v = digitsToInt(text.slice(at, at + n));
    at += n;
    return v;
  };
  const name = (list: readonly string[], short: boolean): number | null => {
    for (let k = 0; k < list.length; k++) {
      const full = list[k] ?? "";
      const s = short ? full.slice(0, 3) : full;
      if (text.startsWith(s, at)) {
        at += s.length;
        return k;
      }
    }
    return null;
  };
  for (const t of toks) {
    if ("lit" in t) {
      if (!text.startsWith(t.lit, at)) return null;
      at += t.lit.length;
      continue;
    }
    let v: number | null;
    switch (t.tok) {
      case "YYYY":
        v = fixed(4);
        if (v === null) return null;
        p.y = v;
        break;
      case "MM":
        v = fixed(2);
        if (v === null) return null;
        p.mon = v;
        break;
      case "M":
        v = upToTwo();
        if (v === null) return null;
        p.mon = v;
        break;
      case "MMMM":
      case "MMM": {
        v = name(MONTH_NAMES, t.tok === "MMM");
        if (v === null) return null;
        p.mon = v + 1;
        break;
      }
      case "dddd":
      case "ddd":
        v = name(WEEKDAY_NAMES, t.tok === "ddd");
        if (v === null) return null;
        p.weekday = v;
        break;
      case "DD":
        v = fixed(2);
        if (v === null) return null;
        p.d = v;
        break;
      case "D":
        v = upToTwo();
        if (v === null) return null;
        p.d = v;
        break;
      case "HH":
        v = fixed(2);
        if (v === null) return null;
        p.hour = v;
        p.hasTime = true;
        break;
      case "H":
        v = upToTwo();
        if (v === null) return null;
        p.hour = v;
        p.hasTime = true;
        break;
      case "hh":
        v = fixed(2);
        if (v === null) return null;
        p.hour = v;
        hour12 = true;
        p.hasTime = true;
        break;
      case "h":
        v = upToTwo();
        if (v === null) return null;
        p.hour = v;
        hour12 = true;
        p.hasTime = true;
        break;
      case "mm":
        v = fixed(2);
        if (v === null) return null;
        p.minute = v;
        break;
      case "ss":
        v = fixed(2);
        if (v === null) return null;
        p.second = v;
        break;
      case "SSS":
        if (fixed(3) === null) return null;
        break;
      case "A": {
        if (text.startsWith("AM", at)) pm = false;
        else if (text.startsWith("PM", at)) pm = true;
        else return null;
        at += 2;
        break;
      }
      case "a": {
        if (text.startsWith("am", at)) pm = false;
        else if (text.startsWith("pm", at)) pm = true;
        else return null;
        at += 2;
        break;
      }
      case "Z": {
        let n = 0;
        while (n < 5 && at + n < text.length) {
          const c = text.charAt(at + n);
          if (c < "A" || c > "Z") break;
          n++;
        }
        if (n === 0) return null;
        p.zone = { abbr: text.slice(at, at + n) };
        at += n;
        break;
      }
      case "ZZ": {
        const sign = text.charAt(at);
        if (sign !== "+" && sign !== "-") return null;
        at += 1;
        const hh = fixed(2);
        if (hh === null || text.charAt(at) !== ":") return null;
        at += 1;
        const mi = fixed(2);
        if (mi === null || hh > 23 || mi > 59) return null;
        p.zone = { offsetMin: (sign === "-" ? -1 : 1) * (hh * 60 + mi) };
        break;
      }
    }
  }
  if (at !== text.length) return null;
  if (hour12) {
    if (p.hour < 1 || p.hour > 12) return null;
    p.hour = (p.hour % 12) + (pm === true ? 12 : 0);
  }
  return p;
}

// ---- zones, through days.ts (the only place that knows them)

const floorDiv = (a: number, b: number): number => (a - (((a % b) + b) % b)) / b;
let epochOrdinal = 0;
const dayNum = (t: Ymd): number => {
  if (epochOrdinal === 0) epochOrdinal = ordinal({ y: 1970, m: 1, d: 1 });
  return ordinal(t) - epochOrdinal;
};

/** The civil date of a day number (days since 1970-01-01). */
function civil(dn: number): Ymd {
  let y = 1970 + floorDiv(dn * 400, 146097);
  while (dayNum({ y: y + 1, m: 1, d: 1 }) <= dn) y++;
  while (dayNum({ y, m: 1, d: 1 }) > dn) y--;
  let m = 1;
  while (m < 12 && dayNum({ y, m: m + 1, d: 1 }) <= dn) m++;
  return { y, m, d: dn - dayNum({ y, m, d: 1 }) + 1 };
}

/** The zone's UTC offset in seconds at local noon of day number `dn`, or null. */
function noonOffset(tz: string, dn: number): number | null {
  const r = resolveLocal(tz, dn, 43200);
  return r === null ? null : dn * 86400 + 43200 - r;
}

/** The zone's UTC offset in seconds at instant `t` (unix seconds), or null. */
function offsetAt(tz: string, t: number): number | null {
  const dn0 = floorDiv(t, 86400);
  const cands = new Set<number>();
  for (const k of [-1, 0, 1]) {
    const o = noonOffset(tz, dn0 + k);
    if (o !== null) cands.add(o);
  }
  for (const o of cands) {
    const w = t + o;
    const dn = floorDiv(w, 86400);
    const r = resolveLocal(tz, dn, w - dn * 86400);
    if (r === t) return o;
    if (r === null) {
      // a fall-back day repeats an hour: both instants of it map to the same wall time
      const before = noonOffset(tz, dn - 1);
      const after = noonOffset(tz, dn + 1);
      if (before !== null && after !== null && before > after) return o;
    }
  }
  return null;
}

/** The instants (unix seconds, earliest first) with their offsets whose wall time is `sod` on `date`. */
function wallInstants(tz: string, date: Ymd, sod: number): { t: number; o: number }[] {
  const dn = dayNum(date);
  const offsets = new Set<number>();
  for (const k of [-1, 0, 1]) {
    const o = noonOffset(tz, dn + k);
    if (o !== null) offsets.add(o);
  }
  const out: { t: number; o: number }[] = [];
  for (const o of offsets) {
    const t = dn * 86400 + sod - o;
    if (offsetAt(tz, t) === o) out.push({ t, o });
  }
  return out.sort((a, b) => a.t - b.t);
}

/**
 * True when `offset` (seconds) is above the zone's standard offset around the instant `t` (unix seconds): the
 * smallest offset at noon on 13 days 30 days apart, centred on `t` (about 12 months). A window around the instant, not the
 * calendar year, so a zone whose rule changes inside a year is judged by the rule in force (British Columbia keeps
 * UTC-7 from 2026-11-01: standard time "MST" in tzdata 2026e+, while 1 January 2026 was still UTC-8).
 */
function onDaylightTime(tz: string, t: number, offset: number): boolean {
  const day = floorDiv(t, 86400);
  let min: number | null = null;
  for (let k = -6; k <= 6; k++) {
    const o = noonOffset(tz, day + k * 30);
    if (o === null) return false;
    if (min === null || o < min) min = o;
  }
  return min !== null && offset > min;
}

/**
 * True when the printed abbreviation `abbr` (one of ZONE_ABBREVIATIONS) names instant `i` of zone `tz`: by its offset
 * and daylight flag, or as Node's own short name for that instant (ICU 78 prints "PDT" for British Columbia's
 * permanent UTC-7 where tzdata says "MST"; both name the same instant). The offset itself is `i.o`, the zone's.
 */
function abbreviationNames(
  tz: string,
  abbr: string,
  pairs: readonly (readonly [number, boolean])[],
  i: { t: number; o: number },
): boolean {
  const dst = onDaylightTime(tz, i.t, i.o);
  if (pairs.some(([min, d]) => min * 60 === i.o && d === dst)) return true;
  return pairs.some(([min]) => min * 60 === i.o) && zoneShortName(tz, i.t) === abbr;
}

const fmtErr = (error: "date" | "schema", detail: string): StampOutcome => ({
  kind: "fail",
  error,
  detail,
});

export const hhmm = (s: string): number | null => {
  if (s.length !== 5 || s.charAt(2) !== ":") return null;
  const a = s.slice(0, 2);
  const b = s.slice(3);
  for (const c of a + b) if (!isDigit(c)) return null;
  const h = digitsToInt(a);
  const m = digitsToInt(b);
  return h > 23 || m > 59 ? null : h * 3600 + m * 60;
};

/**
 * The measuring day of a rolling report's update stamp (docs/oracle.md §3.4 items 2-5, D20), or why it
 * cannot be used. `text` is the stamp as printed, `format` its declared format.
 */
export function stampDay(
  src: SourceEntry,
  format: string,
  text: string,
  fetchedAtMs: number,
): StampOutcome {
  try {
    return stampDayChecked(src, format, text, fetchedAtMs);
  } catch (e) {
    return fmtErr("schema", `stamp: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function stampDayChecked(
  src: SourceEntry,
  format: string,
  text: string,
  fetchedAtMs: number,
): StampOutcome {
  const rep = src.report;
  if (rep === undefined) return fmtErr("schema", "entry has no report block");
  if (src.day.label !== "end")
    return fmtErr("schema", "a rolling report labels the day that ends at ends_at (label end)");
  const dateOnly = rep.stamp_kind === "date-only";
  let toks: Tok[];
  try {
    toks = compileFormat(format, dateOnly);
  } catch (e) {
    return fmtErr("schema", e instanceof Error ? e.message : String(e));
  }
  let from = 0;
  let to = 0;
  if (!dateOnly) {
    const w = rep.stamp_window;
    const a = w === undefined ? null : hhmm(w[0]);
    const b = w === undefined ? null : hhmm(w[1]);
    if (a === null || b === null || a >= b)
      return fmtErr("schema", "a full stamp needs a valid stamp_window (start before end)");
    from = a;
    to = b;
  }
  const tz = rep.tz ?? src.tz;

  const p = readStamp(toks, text);
  if (p === null) return fmtErr("date", "stamp text does not match its format");
  const fetchedSec = floorDiv(fetchedAtMs, 1000);
  const offNow = offsetAt(tz, fetchedSec);
  if (offNow === null) return fmtErr("schema", "cannot place the fetch time in the zone");
  const fetchLocal = civil(floorDiv(fetchedSec + offNow, 86400));

  const valid = (y: number): Ymd | null => {
    if (p.mon < 1 || p.mon > 12 || p.d < 1 || p.d > monthDays(y, p.mon)) return null;
    if (y < MIN_YEAR || y > MAX_YEAR) return null;
    return { y, m: p.mon, d: p.d };
  };
  const weekdayOk = (date: Ymd): boolean =>
    p.weekday === null || (ordinal(date) - 1) % 7 === p.weekday;
  if (p.hour > 23 || p.minute > 59 || p.second > 59) return fmtErr("date", "time out of range");
  if (p.mon < 1 || p.mon > 12 || p.d < 1 || p.d > 31)
    return fmtErr("date", "month or day out of range");

  if (dateOnly) {
    const date = p.y === null ? null : valid(p.y);
    if (date === null) return fmtErr("date", "date out of range");
    if (!weekdayOk(date)) return fmtErr("date", "the weekday disagrees with the date");
    const ahead = ordinal(date) - ordinal(fetchLocal);
    if (ahead > 0) return fmtErr("date", "the printed date is in the future");
    if (ahead < -1) return fmtErr("date", "stale_stamp: the printed date is more than a day old");
    return { kind: "day", day: label(date) };
  }

  const sod = p.hour * 3600 + p.minute * 60 + p.second;
  const fromMs = fetchedAtMs - STAMP_MAX_AGE_MS;
  const toMs = fetchedAtMs + STAMP_FUTURE_MS;

  // the year: printed, or the one year (of the local year -1, 0, +1) that puts the stamp within 48 h
  let date: Ymd | null;
  if (p.y !== null) {
    date = valid(p.y);
    if (date === null) return fmtErr("date", "date out of range");
  } else {
    if (p.mon === 2 && p.d > 29) return fmtErr("date", "date out of range");
    date = null;
    for (const y of [fetchLocal.y - 1, fetchLocal.y, fetchLocal.y + 1]) {
      const cand = valid(y);
      if (cand === null) continue;
      const first = wallInstants(tz, cand, sod)[0];
      if (first === undefined) {
        // a DST gap: the local time does not exist; if the instant it would be fits, it is an error
        const before = noonOffset(tz, dayNum(cand) - 1);
        if (before !== null) {
          const ms = (dayNum(cand) * 86400 + sod - before) * 1000;
          if (ms >= fromMs && ms <= toMs)
            return fmtErr("date", "the local time does not exist (DST gap)");
        }
        continue;
      }
      const ms = first.t * 1000;
      if (ms >= fromMs && ms <= toMs) {
        date = cand;
        break;
      }
    }
    if (date === null) return { kind: "undated" };
  }
  if (!weekdayOk(date)) return fmtErr("date", "the weekday disagrees with the date");

  // the instant: the earliest zone-less reading (a fold), or the one the abbreviation / offset names
  const insts = wallInstants(tz, date, sod);
  if (insts.length === 0) return fmtErr("date", "the local time does not exist (DST gap)");
  let chosen = insts;
  const z = p.zone;
  if (z !== null) {
    if ("offsetMin" in z) chosen = insts.filter((i) => i.o === z.offsetMin * 60);
    else {
      const pairs = ZONE_ABBREVIATIONS[z.abbr];
      if (pairs === undefined) return fmtErr("schema", `unknown zone abbreviation ${z.abbr}`);
      chosen = insts.filter((i) => abbreviationNames(tz, z.abbr, pairs, i));
    }
    if (chosen.length === 0)
      return fmtErr("schema", "the printed zone does not match the zone's offset at that time");
  }
  const inst = chosen[0];
  if (inst === undefined) return fmtErr("schema", "no instant");
  const ms = inst.t * 1000;
  if (ms > toMs) return fmtErr("date", "the stamp is in the future");
  if (ms < fromMs) return fmtErr("date", "stale_stamp: the stamp is more than 48 h old");
  return sod >= from && sod < to ? { kind: "day", day: label(date) } : { kind: "intraday" };
}

/**
 * A date-only text (`format` is a date-only format with a year) as a real date in 1900-2100, else null
 * (no match, an impossible date, or a weekday that disagrees with the date).
 */
export function parseDateText(format: string, text: string): Ymd | null {
  const p = readStamp(compileFormat(format, true), text);
  if (p === null || p.y === null) return null;
  const date = boundedDate(p.y, p.mon, p.d);
  if (date === null) return null;
  if (p.weekday !== null && (ordinal(date) - 1) % 7 !== p.weekday) return null;
  return date;
}

/**
 * The instant (ms) a stamp text names, for a rolling report whose stamp is read in `tz` (docs/oracle.md §21.7):
 * the format must print the year. A printed offset or abbreviation must match the zone's offset. Null when the
 * text does not match, the date is impossible, or the local time is ambiguous or absent. No staleness check.
 */
export function stampInstantMs(tz: string, format: string, text: string): number | null {
  try {
    const p = readStamp(compileFormat(format, false), text);
    if (p === null || p.y === null) return null;
    const date = boundedDate(p.y, p.mon, p.d);
    if (date === null || p.hour > 23 || p.minute > 59 || p.second > 59) return null;
    const insts = wallInstants(tz, date, p.hour * 3600 + p.minute * 60 + p.second);
    let chosen = insts;
    const z = p.zone;
    if (z !== null) {
      if ("offsetMin" in z) chosen = insts.filter((i) => i.o === z.offsetMin * 60);
      else {
        const pairs = ZONE_ABBREVIATIONS[z.abbr];
        if (pairs === undefined) return null;
        chosen = insts.filter((i) => abbreviationNames(tz, z.abbr, pairs, i));
      }
    }
    const first = chosen[0];
    return first === undefined ? null : first.t * 1000;
  } catch {
    return null;
  }
}
