// `meteoswiss-nime@1` (docs/oracle.md §11.2): MeteoSwiss OGD "nime" daily CSV, column hns000d0 (fresh
// snow, cm). Row D covers 06 UTC D to 06 UTC D+1 (day label = start). Blank = missing, never 0.
// Unit conversion: cm to whole mm, x10, rounded down once (units.ts, exact bigint).
// Fail closed: any deviation fails the WHOLE response and yields no values (§3.6, O4).
import type {
  DayValue,
  EngineDef,
  ParseErrorKind,
  ParseResult,
  Parser,
  RawResponse,
} from "../../adapter.ts";
import { parserId } from "../../parser-id.ts";
import type { SourceEntry } from "../../sources.ts";
import { textToMm } from "../../units.ts";

export const ENGINE = "meteoswiss-nime@1" as const;
export const HEADER = "station_abbr;reference_timestamp;rre150d0;hns000d0;hto000d0" as const;

const fail = (error: ParseErrorKind, detail: string): ParseResult => ({ ok: false, error, detail });

/** Latin-1 decoding: every byte is one code unit; cannot throw. */
function latin1(bytes: Uint8Array, start: number): string {
  const parts: string[] = [];
  for (let i = start; i < bytes.length; i += 8192)
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
  return parts.join("");
}

interface Ymd {
  y: number;
  m: number;
  d: number;
}
const key = (t: Ymd): number => t.y * 10000 + t.m * 100 + t.d;
const MIN_YEAR = 1900;
const MAX_YEAR = 2100;
const MAX_ROW_GAP_DAYS = 400; // between two consecutive rows
const MAX_DAYS = 40000; // first to last date, inclusive, per response
/** Days since 0001-01-01 of a Gregorian date (exact integer arithmetic). */
function ordinal(t: Ymd): number {
  const y = t.y - 1;
  let n = y * 365 + (y - (y % 4)) / 4 - (y - (y % 100)) / 100 + (y - (y % 400)) / 400;
  for (let m = 1; m < t.m; m++) n += monthDays(t.y, m);
  return n + t.d;
}
const isLeap = (y: number): boolean => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
function monthDays(y: number, m: number): number {
  if (m === 2) return isLeap(y) ? 29 : 28;
  return m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31;
}
function next(t: Ymd): Ymd {
  if (t.d < monthDays(t.y, t.m)) return { y: t.y, m: t.m, d: t.d + 1 };
  if (t.m < 12) return { y: t.y, m: t.m + 1, d: 1 };
  return { y: t.y + 1, m: 1, d: 1 };
}
const label = (t: Ymd): string =>
  `${String(t.y).padStart(4, "0")}-${String(t.m).padStart(2, "0")}-${String(t.d).padStart(2, "0")}`;

const digit = (s: string, i: number): number => s.charCodeAt(i) - 48;
const TIMESTAMP = /^[0-9]{2}\.[0-9]{2}\.[0-9]{4} 00:00$/;

/** `DD.MM.YYYY 00:00` of a real Gregorian date, else null. */
function parseTimestamp(s: string): Ymd | null {
  if (!TIMESTAMP.test(s)) return null;
  const d = digit(s, 0) * 10 + digit(s, 1);
  const m = digit(s, 3) * 10 + digit(s, 4);
  const y = digit(s, 6) * 1000 + digit(s, 7) * 100 + digit(s, 8) * 10 + digit(s, 9);
  if (y < MIN_YEAR || y > MAX_YEAR || m < 1 || m > 12 || d < 1 || d > monthDays(y, m)) return null;
  return { y, m, d };
}

function parseOne(src: SourceEntry, responses: RawResponse[]): ParseResult {
  const raw = responses[0];
  if (responses.length !== 1 || raw === undefined)
    return fail("format", `expected exactly 1 response, got ${responses.length}`);
  if (src.units !== "cm") return fail("units", `entry units are ${src.units}, the file is in cm`);
  const station = src.station?.station_id;
  if (station === undefined) return fail("schema", "entry has no station block");
  if (src.encoding !== "latin1") return fail("schema", `entry encoding is ${src.encoding}`);
  const missing = src.markers.missing;
  if (missing.length !== 1 || missing[0] !== "")
    return fail("schema", 'entry markers.missing must be [""]');
  if (src.decimal_comma) return fail("schema", "entry decimal_comma must be false");

  if (raw.status !== 200) return fail("http", `HTTP status ${raw.status}`);
  const ct = raw.headers["content-type"];
  const media = ct === undefined ? "" : (ct.split(";")[0] ?? "").trim().toLowerCase();
  if (media !== "text/csv") return fail("schema", `content-type is ${JSON.stringify(ct ?? null)}`);

  const b = raw.body;
  if (b.length === 0) return fail("empty", "empty body");
  const bom = b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf;
  const text = latin1(b, bom ? 3 : 0);

  const firstEol = text.indexOf("\n");
  const first = firstEol < 0 ? text : text.slice(0, firstEol);
  const header = first.endsWith("\r") ? first.slice(0, -1) : first;
  if (header !== HEADER) return fail("schema", "header line differs from the expected columns");
  if (firstEol < 0 || !text.endsWith("\n"))
    return fail("format", "body does not end with a line end (truncated)");
  if (firstEol + 1 === text.length) return fail("empty", "no data rows");

  const lines = text.slice(firstEol + 1, -1).split("\n");
  const days: DayValue[] = [];
  let prev: Ymd | null = null;
  let firstOrd = 0;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i] ?? "";
    if (line.endsWith("\r")) line = line.slice(0, -1);
    const at = `line ${i + 2}`;
    if (line.includes("\r")) return fail("format", `${at}: stray CR inside the line`);
    if (line === "") return fail("format", `${at}: empty line`);
    const cells = line.split(";");
    if (cells.length !== 5) return fail("format", `${at}: ${cells.length} cells, expected 5`);
    if (cells[0] !== station) return fail("schema", `${at}: station is not ${station}`);
    const date = parseTimestamp(cells[1] ?? "");
    if (date === null) return fail("date", `${at}: bad reference_timestamp`);
    if (prev !== null && key(date) <= key(prev))
      return fail("date", `${at}: date is a duplicate or goes backwards`);
    const ord = ordinal(date);
    if (prev === null) firstOrd = ord;
    else if (ord - ordinal(prev) > MAX_ROW_GAP_DAYS)
      return fail("date", `${at}: more than ${MAX_ROW_GAP_DAYS} days after the previous row`);
    if (ord - firstOrd + 1 > MAX_DAYS)
      return fail("date", `${at}: more than ${MAX_DAYS} days in one response`);
    if (prev !== null)
      for (let g = next(prev); key(g) < key(date); g = next(g))
        days.push({ day: label(g), missing: true, reason: "absent" });
    prev = date;

    const cell = cells[3] ?? "";
    if (cell === "") {
      days.push({ day: label(date), missing: true, reason: "blank" });
      continue;
    }
    if (cell !== cell.trim()) return fail("format", `${at}: whitespace around the value`);
    const unsigned = cell.startsWith("-") ? cell.slice(1) : cell;
    if (unsigned.length > 1 && unsigned.startsWith("0") && unsigned.charAt(1) !== ".")
      return fail("format", `${at}: leading zero in the value`);
    const v = textToMm(cell, "cm", { maxDailyMm: src.max_daily_mm });
    if (!v.ok) return fail(v.error, `${at}: hns000d0: ${v.detail}`);
    days.push({ day: label(date), mm: v.value, final: true });
  }
  return { ok: true, days };
}

export const engine: EngineDef = {
  engine: ENGINE,
  create(extract: Record<string, unknown>): Parser {
    const keys = Object.keys(extract);
    if (keys.length !== 1 || keys[0] !== "field" || extract["field"] !== "hns000d0")
      throw new Error(`${ENGINE}: extract must be exactly { field: "hns000d0" }`);
    return {
      id: parserId(ENGINE, extract),
      requests: (src) => [{ url: src.endpoint }],
      parse: parseOne,
    };
  },
};

/** The module helper; a manual entry has no reader (O23). */
export function parse(raw: RawResponse, entry: SourceEntry): ParseResult {
  if (entry.settlement === "manual") return fail("schema", "manual entry: no reader (O23)");
  return engine.create({ field: "hns000d0" }).parse(entry, [raw]);
}
