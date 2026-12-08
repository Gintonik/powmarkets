// Readers of saved depth-station bodies (docs/oracle.md §20.4, §20.10 phase 2). Pure and deterministic:
// text in, readings out; no clock, files or network. Timestamps come from the payload only. Every reading
// is floored once to whole millimetres (§3.7; South Tyrol: cut toward zero, then the sign). A malformed body throws `depth reader: ...`.
import { civilFromDays, daysFromCivil, resolveLocal, wallSeconds } from "./days.ts";
import type { DepthReading } from "./depth.ts";

export interface DepthParse {
  /** The valid readings (a published number, not flagged), whole mm, ascending by time. */
  readings: DepthReading[];
  /** The latest timestamp present in the body, valid reading or not (ms); null when there is none. */
  through_ms: number | null;
  /** Every timestamp present in the body (ms, valid reading or not), ascending, once each. */
  stamps: number[];
  /**
   * Avalanche Canada only (§20.30): the timestamps of rows that carry no `snowHeight` key (a row the station published
   * without the sensor value yet). Absent for every other reader. A snapshot whose newest row up to `anchor + 120 min`
   * is one of these does not qualify for that anchor (`resolveAnchor`).
   */
  keyless?: number[];
}

/** A text echoed in an error message: at most 40 characters (an oversized body token never fills a log line). */
function shown(text: string): string {
  return JSON.stringify(text.length > 40 ? `${text.slice(0, 40)}...` : text);
}

function bad(why: string): never {
  throw new Error(`depth reader: ${why}`);
}

/**
 * The fixed UTC offset (seconds) of the zone's local STANDARD time: the smaller of its January and July
 * offsets in a reference year, so a zone with daylight saving is read without it (Alaska: -9 h all year).
 */
export function standardOffsetSeconds(tz: string): number {
  const at = (ms: number): number => wallSeconds(tz, ms / 1000) - ms / 1000;
  return Math.min(at(Date.UTC(2026, 0, 15, 12)), at(Date.UTC(2026, 6, 15, 12)));
}

/**
 * The fixed UTC offset (seconds) of a data time zone written `Etc/GMT±n` (POSIX sign: `Etc/GMT+9` is UTC-9, NRCS
 * dataTimeZone -9.0). Any other text is refused: there is no fallback to a zone derived from the entry's `tz`.
 */
export function dataTzOffsetSeconds(dataTz: string): number {
  const m = /^Etc\/GMT([+-])(0|[1-9]|1[0-4])$/.exec(dataTz);
  if (m === null || (m[1] === "+" && Number(m[2]) > 12))
    bad(`data_tz ${JSON.stringify(dataTz)} is not Etc/GMT+n (n 0..12) or Etc/GMT-n (n 0..14)`);
  return (m[1] === "+" ? -1 : 1) * Number(m[2]) * 3600;
}

const ROW = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}),(.*)$/;
const NUM = /^(-?)(\d{1,6})(?:\.(\d{1,3}))?$/;

/** Whole inches (decimals up to 3 places) as whole mm, rounded down (floor, also below zero). */
function inchesToMm(sign: string, whole: string, frac: string | undefined): number {
  const thousandths = BigInt(whole) * 1000n + BigInt((frac ?? "").padEnd(3, "0") || "0");
  const num = (sign === "-" ? -1n : 1n) * thousandths * 254n; // mm * 10_000
  const den = 10_000n;
  let q = num / den;
  if (num % den !== 0n && num < 0n) q -= 1n;
  return Number(q);
}

/**
 * NRCS Report Generator hourly CSV (element SNWD, inches): `#` comment lines, one header line, rows
 * `YYYY-MM-DD HH:MM,<value>` in the station's fixed data time (`dataTz`, `Etc/GMT±n` from the NRCS dataTimeZone;
 * its fixed offset is applied, never daylight saving; no zone is ever derived from anything else). An empty value is missing.
 */
export function snotelHourlyCsv(
  text: string,
  dataTz: string,
  expect?: { stationId: string },
): DepthParse {
  const offset = dataTzOffsetSeconds(dataTz);
  const readings: DepthReading[] = [];
  const stamps = new Set<number>();
  const seen = new Map<number, number | null>();
  let through: number | null = null;
  let header = false;
  const comments: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("#")) {
      comments.push(line);
      continue;
    }
    if (line === "") continue;
    if (!header) {
      // the one column header of the hourly SNWD report: nothing else is read
      if (line !== "Date,Snow Depth (in)") bad("the CSV header is not 'Date,Snow Depth (in)'");
      header = true;
      continue;
    }
    const m = ROW.exec(line);
    if (m === null) bad("a row is not 'YYYY-MM-DD HH:MM,<value>'");
    const [, y = "", mo = "", d = "", h = "", mi = "", value = ""] = m;
    const wall = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi));
    const back = new Date(wall);
    if (
      Number(h) > 23 ||
      Number(mi) > 59 ||
      back.getUTCFullYear() !== Number(y) ||
      back.getUTCMonth() !== Number(mo) - 1 ||
      back.getUTCDate() !== Number(d)
    )
      bad("a row has an impossible date or time");
    const at_ms = wall - offset * 1000;
    stamps.add(at_ms);
    if (through === null || at_ms > through) through = at_ms;
    const v = value.trim();
    let mm: number | null = null; // null = missing
    if (v !== "") {
      const n = NUM.exec(v);
      if (n === null) bad("a row has a value that is not a number of inches");
      mm = inchesToMm(n[1] ?? "", n[2] ?? "0", n[3]);
    }
    // the same instant twice: identical rows are one reading, different rows (or a value and a blank) refuse the body
    if (seen.has(at_ms)) {
      if (seen.get(at_ms) !== mm) bad("a timestamp appears twice with different values");
      continue;
    }
    seen.set(at_ms, mm);
    if (mm !== null) readings.push({ at_ms, mm });
  }
  if (!header) bad("the CSV has no header line");
  if (expect !== undefined) checkSnotelComments(comments, expect.stationId);
  readings.sort((a, b) => a.at_ms - b.at_ms);
  return { readings, through_ms: through, stamps: [...stamps].sort((a, b) => a - b) };
}

/**
 * The comment block must say what the numbers are: the element SNWD in Inches, and the one site
 * `SNOTEL <n>:` that is the source's station (`stationId` is `1103` or `1103:AK:SNTL`); else no value.
 */
function checkSnotelComments(comments: string[], stationId: string): void {
  const want = /^(\d{1,6})(?::|$)/.exec(stationId)?.[1];
  if (want === undefined) bad("the expected station id has no number");
  const element = comments.filter(
    (c) => /\bSNWD\b/.test(c) && /\bInches\b/.test(c) && /^#\s*Snow Depth\b/.test(c),
  );
  if (element.length !== 1) bad("the comment block does not name the element SNWD in Inches");
  const sites = comments
    .map((c) => /^#\s*SNOTEL (\d+):/.exec(c)?.[1])
    .filter((n): n is string => n !== undefined);
  if (sites.length !== 1 || sites[0] !== want)
    bad(`the comment block does not name exactly the site SNOTEL ${want}`);
}

const JMA_KEY = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/;
const JST_OFFSET_MS = 9 * 3_600_000;

/**
 * JMA AMeDAS point JSON (3-hour block): keys `YYYYMMDDHHmmss` in JST, `snow: [cm, flag]`; flag 0 = valid,
 * any other flag or null = invalid (absent). A key without `snow` only extends `through_ms`.
 */
export function jmaAmedasPoint(json: unknown, expect?: { stationId: string }): DepthParse {
  // station 12471 = prefNumber 12, observationNumber 471 (id = pref * 1000 + observation)
  let wantPref: number | undefined;
  let wantObs: number | undefined;
  if (expect !== undefined) {
    if (!/^\d{4,6}$/.test(expect.stationId))
      bad("the expected station id is not a 4-6 digit AMeDAS id");
    const id = Number(expect.stationId);
    wantPref = Math.floor(id / 1000);
    wantObs = id % 1000;
  }
  let doc: unknown = json;
  if (typeof json === "string") {
    try {
      doc = JSON.parse(json);
    } catch {
      return bad("the body is not JSON");
    }
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc))
    return bad("the body is not a JSON object");
  const readings: DepthReading[] = [];
  const stamps: number[] = [];
  let through: number | null = null;
  // JSON.parse keeps the last of a repeated key: a body that repeats a timestamp key is refused
  if (typeof json === "string") {
    const keys = json.match(/"\d{14}"\s*:/g) ?? [];
    if (new Set(keys.map((k) => k.replace(/\s/g, ""))).size !== keys.length)
      bad("a timestamp key appears twice");
  }
  for (const [key, entry] of Object.entries(doc)) {
    const m = JMA_KEY.exec(key);
    if (m === null) bad("a key is not YYYYMMDDHHmmss");
    const [y = 0, mo = 0, d = 0, h = 0, mi = 0, s = 0] = m.slice(1).map(Number);
    const wall = Date.UTC(y, mo - 1, d, h, mi, s);
    const back = new Date(wall);
    if (
      h > 23 ||
      mi > 59 ||
      s > 59 ||
      back.getUTCFullYear() !== y ||
      back.getUTCMonth() !== mo - 1 ||
      back.getUTCDate() !== d
    )
      bad("a key has an impossible date or time");
    const at_ms = wall - JST_OFFSET_MS;
    stamps.push(at_ms);
    if (through === null || at_ms > through) through = at_ms;
    if (wantPref !== undefined) {
      // every entry of the file must be this station's: any mismatch refuses the whole file
      const e = entry as Record<string, unknown> | null;
      if (
        typeof e !== "object" ||
        e === null ||
        e["prefNumber"] !== wantPref ||
        e["observationNumber"] !== wantObs
      )
        bad("an entry is not from the expected station (prefNumber / observationNumber)");
    }
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const snow = (entry as Record<string, unknown>)["snow"];
    if (!Array.isArray(snow)) continue;
    const cm: unknown = snow[0];
    const flag: unknown = snow[1];
    if (flag !== 0 || typeof cm !== "number" || !Number.isFinite(cm)) continue;
    // whole mm, rounded down once; centimetres are read at 3 decimals to keep float noise out
    readings.push({ at_ms, mm: Math.floor(Math.round(cm * 10_000) / 1000) });
  }
  readings.sort((a, b) => a.at_ms - b.at_ms);
  return { readings, through_ms: through, stamps: [...new Set(stamps)].sort((a, b) => a - b) };
}

// ---------------------------------------------------------------- MSC SWOB-ML (docs/oracle.md §20.11)

/** A SWOB-ML station-hour file is about 8 KiB; a body over this is refused before it is looked at. */
export const SWOB_MAX_BYTES = 262_144;
const SWOB_VALUE = "avg_snw_dpth_pst5mts";
const SWOB_GOOD_QA = "100"; // qa_summary 100 = good, unflagged; any other value flags the reading
const SWOB_DECL = /^\uFEFF?<\?xml [^>]*\?>/;
const SWOB_TAG =
  /<(\/?)([A-Za-z_][A-Za-z0-9_.:-]*)((?:\s+[A-Za-z_][A-Za-z0-9_.:-]*\s*=\s*"[^"<]*")*)\s*(\/?)>/y;
const SWOB_ATTR = /([A-Za-z_][A-Za-z0-9_.:-]*)\s*=\s*"([^"<]*)"/g;
const SWOB_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?Z$/;
const SWOB_NUM = /^(-?)(\d{1,5})(?:\.(\d{1,6}))?$/;

interface SwobEl {
  parent: string;
  attrs: Map<string, string>;
  qa: string | null;
}

/**
 * A tiny strict reader for the fixed SWOB-ML shape: tags with double-quoted attributes only; no DOCTYPE, entity
 * declaration, CDATA, comment or processing instruction (other than the leading XML declaration); tags must nest.
 * Entities are never expanded and nothing is ever fetched. Returns every `<element>` with its parent tag and its
 * `qa_summary` qualifier.
 */
function swobElements(text: string): SwobEl[] {
  if (Buffer.byteLength(text, "utf8") > SWOB_MAX_BYTES)
    bad("the SWOB-ML file is larger than 256 KiB");
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(text))
    bad("the SWOB-ML file has a control character");
  const body = text.replace(SWOB_DECL, "");
  if (/<[!?]/.test(body))
    bad("the SWOB-ML file has a DOCTYPE, entity, CDATA, comment or processing instruction");
  const stack: { name: string; el: SwobEl | null }[] = [];
  const out: SwobEl[] = [];
  let pos = 0;
  let root = false;
  while (pos < body.length) {
    const lt = body.indexOf("<", pos);
    const gap = body.slice(pos, lt < 0 ? body.length : lt);
    if (stack.length === 0 && gap.trim() !== "") bad("text outside the root element");
    if (lt < 0) break;
    SWOB_TAG.lastIndex = lt;
    const m = SWOB_TAG.exec(body);
    if (m === null) bad("a tag is not well formed");
    pos = SWOB_TAG.lastIndex;
    const [, close = "", name = "", attrText = "", selfClose = ""] = m;
    if (close === "/") {
      if (selfClose === "/" || attrText.trim() !== "")
        bad("a closing tag is self-closed or has attributes");
      const top = stack.pop();
      if (top === undefined || top.name !== name) bad("tags do not nest");
      continue;
    }
    if (stack.length === 0) {
      if (root) bad("more than one root element");
      root = true;
    }
    const attrs = new Map<string, string>();
    for (const a of attrText.matchAll(SWOB_ATTR)) {
      const k = a[1] ?? "";
      if (attrs.has(k)) bad("an attribute is repeated");
      attrs.set(k, a[2] ?? "");
    }
    const parent = stack[stack.length - 1];
    let el: SwobEl | null = null;
    if (name === "element") {
      el = { parent: parent?.name ?? "", attrs, qa: null };
      out.push(el);
    } else if (name === "qualifier" && attrs.get("name") === "qa_summary") {
      const owner = parent?.el ?? null;
      if (owner !== null) {
        if (owner.qa !== null) bad("an element has two qa_summary qualifiers");
        owner.qa = attrs.get("value") ?? "";
      }
    }
    if (selfClose !== "/") stack.push({ name, el });
  }
  if (!root || stack.length > 0) bad("the SWOB-ML file is empty or not closed");
  return out;
}

/** Centimetres (up to 6 decimals) as whole mm, rounded down (floor, also below zero), by integer arithmetic. */
function cmToMm(sign: string, whole: string, frac: string | undefined): number {
  const micro = BigInt(whole) * 1_000_000n + BigInt((frac ?? "").padEnd(6, "0")); // cm * 1e6
  const num = (sign === "-" ? -1n : 1n) * micro * 10n; // mm * 1e6
  const den = 1_000_000n;
  let q = num / den;
  if (num % den !== 0n && num < 0n) q -= 1n;
  return Number(q);
}

/**
 * MSC Datamart SWOB-ML station-hour file (§20.11): the one element `avg_snw_dpth_pst5mts`, unit `cm` (checked),
 * one reading at the file's own `date_tm` (UTC; the file name is not trusted). `MSNG`, a non-number, a missing
 * element or a `qa_summary` other than 100 gives no reading (the time still counts for `through_ms`). Unit
 * conversion: cm x 10, rounded down once to whole mm. The file's identifiers are checked against the source:
 * `tc_id` / `stn_id` (`WIS`) must equal `stationId` (`CWIS`) with or without its leading `C`, `msc_id` must equal
 * `mscId`; a present identifier that fails refuses the file, and at least one must have been checked.
 * `hour` is the UTC hour the file is expected to hold (`YYYYMMDD_HH`, from its URL or its evidence name): the
 * file's `date_tm` must fall in exactly that hour, else the file is refused. A value that is neither `MSNG` nor a
 * plain decimal is a parse error, not "missing".
 */
export function swobDepth(
  xml: string,
  expect: { stationId: string; mscId?: string | undefined; hour: string },
): DepthParse {
  if (!/^[A-Z]{4}$/.test(expect.stationId))
    bad("the expected station id is not 4 upper-case letters");
  if (expect.mscId !== undefined && !/^[0-9A-Z]{7}$/.test(expect.mscId))
    bad("the expected msc_id is not 7 digits or upper-case letters");
  if (!/^\d{8}_\d{2}$/.test(expect.hour)) bad("the expected hour is not YYYYMMDD_HH");
  const els = swobElements(xml);
  const ident = new Map<string, string>();
  let reading: SwobEl | null = null;
  for (const e of els) {
    const name = e.attrs.get("name");
    if (name === undefined) continue;
    if (e.parent === "identification-elements") {
      if (ident.has(name)) bad(`identification element ${name} is repeated`);
      ident.set(name, e.attrs.get("value") ?? "");
    } else if (e.parent === "elements" && name === SWOB_VALUE) {
      if (reading !== null) bad(`element ${SWOB_VALUE} is repeated`);
      reading = e;
    }
  }
  let checked = 0;
  for (const key of ["tc_id", "stn_id"]) {
    const v = ident.get(key);
    if (v === undefined) continue;
    if (v !== expect.stationId && `C${v}` !== expect.stationId)
      bad(`${key} is not the expected station`);
    checked++;
  }
  const msc = ident.get("msc_id");
  if (msc !== undefined && expect.mscId !== undefined) {
    if (msc !== expect.mscId) bad("msc_id is not the expected station");
    checked++;
  }
  if (checked === 0) bad("the file names no station identifier that could be checked");
  const dtValue = ident.get("date_tm");
  const tm = dtValue === undefined ? null : SWOB_TIME.exec(dtValue);
  if (tm === null) return bad("date_tm is missing or not a UTC time");
  const [y = 0, mo = 0, d = 0, h = 0, mi = 0, s = 0] = tm.slice(1, 7).map(Number);
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  const back = new Date(wall);
  if (
    h > 23 ||
    mi > 59 ||
    s > 59 ||
    back.getUTCFullYear() !== y ||
    back.getUTCMonth() !== mo - 1 ||
    back.getUTCDate() !== d
  )
    bad("date_tm is an impossible date or time");
  if (`${tm[1] ?? ""}${tm[2] ?? ""}${tm[3] ?? ""}_${tm[4] ?? ""}` !== expect.hour)
    bad(`date_tm is not in the expected hour ${expect.hour}`);
  const readings: DepthReading[] = [];
  if (reading !== null) {
    const unit = reading.attrs.get("uom");
    if (unit !== "cm") bad(`${SWOB_VALUE} unit is ${JSON.stringify(unit ?? null)}, not cm`);
    const value = reading.attrs.get("value") ?? ""; // never trimmed: a padded value is a parse error
    if (value !== "MSNG") {
      const n = SWOB_NUM.exec(value);
      if (n === null) bad(`${SWOB_VALUE} value is neither MSNG nor a plain decimal`);
      if (reading.qa === SWOB_GOOD_QA)
        readings.push({ at_ms: wall, mm: cmToMm(n[1] ?? "", n[2] ?? "0", n[3]) });
    }
  }
  return { readings, through_ms: wall, stamps: [wall] };
}

// ---------------------------------------------------------------- NWAC graph-data (docs/oracle.md §20.18)

/** A graph-data body for one station and 32 h is a few KiB; a body over this is refused before it is looked at. */
export const NWAC_MAX_BYTES = 262_144;
const NWAC_JSON_NUM = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const NWAC_HOUR_MS = 3_600_000;

type RawJson =
  | { k: "num"; raw: string }
  | { k: "str"; v: string }
  | { k: "lit"; v: boolean | null }
  | { k: "arr"; v: RawJson[] }
  | { k: "obj"; v: Map<string, RawJson> };

/**
 * A strict JSON reader that keeps every number as its written token (no float is ever made): no duplicate object
 * key, no trailing text, nesting at most 8 deep.
 */
function rawJson(text: string): RawJson {
  let i = 0;
  const ws = (): void => {
    while (i < text.length && " \t\n\r".includes(text.charAt(i))) i++;
  };
  const str = (): string => {
    const start = i;
    i++;
    while (i < text.length && text.charAt(i) !== '"') {
      if (text.charCodeAt(i) < 32) bad("a string holds a control character");
      i += text.charAt(i) === "\\" ? 2 : 1;
    }
    if (i >= text.length) bad("a string is not closed");
    i++;
    try {
      return JSON.parse(text.slice(start, i)) as string;
    } catch {
      return bad("a string is not valid JSON");
    }
  };
  const val = (depth: number): RawJson => {
    if (depth > 8) bad("JSON nesting is too deep");
    ws();
    const c = text.charAt(i);
    if (c === '"') return { k: "str", v: str() };
    if (c === "{") {
      i++;
      const o = new Map<string, RawJson>();
      ws();
      if (text.charAt(i) === "}") {
        i++;
        return { k: "obj", v: o };
      }
      for (;;) {
        ws();
        if (text.charAt(i) !== '"') bad("an object key is expected");
        const key = str();
        ws();
        if (text.charAt(i) !== ":") bad("a ':' is expected");
        i++;
        if (o.has(key)) bad(`the key ${shown(key)} appears twice`);
        o.set(key, val(depth + 1));
        ws();
        const d = text.charAt(i++);
        if (d === "}") return { k: "obj", v: o };
        if (d !== ",") bad("a ',' or '}' is expected");
      }
    }
    if (c === "[") {
      i++;
      const a: RawJson[] = [];
      ws();
      if (text.charAt(i) === "]") {
        i++;
        return { k: "arr", v: a };
      }
      for (;;) {
        a.push(val(depth + 1));
        ws();
        const d = text.charAt(i++);
        if (d === "]") return { k: "arr", v: a };
        if (d !== ",") bad("a ',' or ']' is expected");
      }
    }
    for (const [word, v] of [
      ["true", true],
      ["false", false],
      ["null", null],
    ] as const)
      if (text.startsWith(word, i)) {
        i += word.length;
        return { k: "lit", v };
      }
    NWAC_JSON_NUM.lastIndex = i;
    const m = NWAC_JSON_NUM.exec(text);
    if (m === null) return bad("a JSON value is expected");
    i = NWAC_JSON_NUM.lastIndex;
    return { k: "num", raw: m[0] };
  };
  const root = val(0);
  ws();
  if (i < text.length) bad("text after the JSON value");
  return root;
}

/** floor(a / b) for whole numbers, b > 0 (also below zero). */
const floorDiv = (a: number, b: number): number => (a - (((a % b) + b) % b)) / b;

/** Whole inches as whole mm: floor(inches x 254 / 10), rounded DOWN (§3.7, §20.18; integer arithmetic). */
export function nwacInchesToMm(inches: number): number {
  return floorDiv(inches * 254, 10) + 0; // + 0: never -0
}

/**
 * NWAC graph-data JSON for ONE station (§20.18): exactly one series, variable `snow_depth`, kind `raw`, unit `in`,
 * decimals 0, `key` `nwac:<id>` and `stid` `<id>`; `points` = `[[epoch ms UTC, inches | null], ...]`. Read from the
 * raw text: a value is an integer token of 1-4 digits (inches) or `null` (a missing hour: counted for `through_ms`,
 * no reading); a timestamp is an integer ms on a whole hour, strictly ascending (a repeated hour or an out-of-order
 * one refuses the body). Any other shape, unit, kind, decimals or token refuses the whole body. Unit conversion:
 * floor(inches x 254 / 10), rounded down to whole mm.
 */
export function nwacDepth(text: string, expect: { nwacId: string }): DepthParse {
  if (!/^[1-9]\d{0,3}$/.test(expect.nwacId)) bad("the expected NWAC id is not an integer 1-9999");
  if (Buffer.byteLength(text, "utf8") > NWAC_MAX_BYTES) bad("the NWAC body is larger than 256 KiB");
  const top = rawJson(text);
  if (top.k !== "obj") return bad("the body is not a JSON object");
  const series = top.v.get("series");
  if (series?.k !== "arr" || series.v.length !== 1) return bad("series is not exactly one entry");
  const s = series.v[0];
  if (s?.k !== "obj") return bad("the series entry is not an object");
  const strOf = (key: string): string | null => {
    const x = s.v.get(key);
    return x?.k === "str" ? x.v : null;
  };
  if (strOf("variable") !== "snow_depth") bad("the series variable is not snow_depth");
  if (strOf("kind") !== "raw") bad("the series kind is not raw");
  if (strOf("unit") !== "in") bad("the series unit is not in (inches)");
  const dec = s.v.get("decimals");
  if (dec?.k !== "num" || dec.raw !== "0") bad("the series decimals is not 0");
  if (strOf("key") !== `nwac:${expect.nwacId}`) bad("the series key is not the expected station");
  if (strOf("stid") !== expect.nwacId) bad("the series stid is not the expected station");
  const pts = s.v.get("points");
  if (pts?.k !== "arr") return bad("points is not an array");
  const readings: DepthReading[] = [];
  const stamps: number[] = [];
  let prev = -1;
  for (const p of pts.v) {
    if (p.k !== "arr" || p.v.length !== 2) return bad("a point is not [time, value]");
    const t = p.v[0];
    const v = p.v[1];
    if (t?.k !== "num" || !/^\d{1,15}$/.test(t.raw))
      return bad("a point time is not an integer number of ms");
    const at_ms = Number(t.raw);
    if (at_ms % NWAC_HOUR_MS !== 0) bad("a point time is not a whole hour");
    if (at_ms === prev) bad("an hour appears twice");
    if (at_ms < prev) bad("the point times are not ascending");
    prev = at_ms;
    stamps.push(at_ms);
    if (v?.k === "lit" && v.v === null) continue;
    if (v?.k !== "num" || !/^-?\d{1,4}$/.test(v.raw))
      return bad("a point value is neither null nor an integer of 1-4 digits");
    readings.push({ at_ms, mm: nwacInchesToMm(Number(v.raw)) });
  }
  return { readings, through_ms: prev < 0 ? null : prev, stamps };
}

// ---------------------------------------------------------------- SLF IMIS measurements (docs/oracle.md §20.19)

/** A 3-day body of one station is about 45 KB (about 144 rows); a body over this is refused before it is looked at. */
export const SLF_IMIS_MAX_BYTES = 524_288;
/** The API keeps 7 days at 30 minutes: 336 rows; more than this is not the endpoint we asked for. */
const SLF_IMIS_MAX_ROWS = 400;
const SLF_IMIS_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(00|30):00Z$/;
const SLF_IMIS_HS = /^(-?)(\d{1,4})(?:\.(\d{1,6}))?$/;

/** A string of ASCII digits as a whole number, by digit arithmetic (no number parsing; the caller checked the shape). */
function digitsValue(digits: string): number {
  let n = 0;
  for (let i = 0; i < digits.length; i++) n = n * 10 + (digits.charCodeAt(i) - 48);
  return n;
}

/**
 * An IMIS `HS` token (centimetres, as written in the response) as whole millimetres: integer part x 10
 * + the first decimal digit; further digits are dropped (`44.792` -> 447, `0.4` -> 4, `57` -> 570). Integer
 * arithmetic on the decimal string only: the value is never parsed as a float (§20.19). A negative token gives a
 * negative mm (digits dropped toward zero, then the sign: `-0.4` -> -4); depth.ts applies §20.3 item 1 (-50..0 reads
 * as 0, below that is invalid). `-0` and `-0.0` are 0. Any other token shape (an exponent, a
 * sign other than `-`, more than 4 integer or 6 decimal digits) throws.
 */
export function slfImisHsToMm(token: string): number {
  const m = SLF_IMIS_HS.exec(token);
  if (m === null) return bad(`the HS token ${shown(token)} is not -?d{1,4}(.d{1,6})?`);
  const whole = digitsValue(m[2] ?? "");
  const first = (m[3] ?? "").length === 0 ? 0 : digitsValue((m[3] ?? "").slice(0, 1));
  const mm = whole * 10 + first;
  return m[1] === "-" ? 0 - mm : mm;
}

/**
 * SLF IMIS `.../station/<CODE>/measurements?period_in_days=3` JSON (§20.19): an array of rows ascending by
 * `measure_date` (`YYYY-MM-DDTHH:MM:SSZ`, UTC, on the 30-minute grid), each with `station_code` (must equal `code`)
 * and `HS` (snow depth in cm: a number or `null`); every other key is ignored. `HS` is read from the raw text (a
 * decimal token, never a float): mm = cm x 10 cut toward zero on the digits, then the sign (`slfImisHsToMm`). A `null` HS is a row without a reading
 * (its time still counts for `through_ms`); a negative HS gives a negative mm (§20.3 item 1 decides). Any other shape (not an
 * array, an empty array, a row without `station_code`, `measure_date` or `HS`, a bad, off-grid, repeated or
 * out-of-order time, another station, an exponent / string / NaN token) refuses the whole body. Values above
 * `max_hs_mm` are dropped later, where the maximum is known (depth.ts / the engine).
 */
export function slfImisDepth(text: string, expect: { code: string }): DepthParse {
  if (!/^[A-Z]{3,4}[0-9]$/.test(expect.code)) bad("the expected IMIS code is not like WFJ2");
  if (Buffer.byteLength(text, "utf8") > SLF_IMIS_MAX_BYTES)
    bad("the IMIS body is larger than 512 KiB");
  const top = rawJson(text);
  if (top.k !== "arr") return bad("the body is not a JSON array");
  if (top.v.length === 0) return bad("the body is an empty array (no data is not zero snow)");
  if (top.v.length > SLF_IMIS_MAX_ROWS) bad("the body has more rows than 7 days at 30 minutes");
  const readings: DepthReading[] = [];
  const stamps: number[] = [];
  let prev = -1;
  for (const row of top.v) {
    if (row.k !== "obj") return bad("a row is not an object");
    const code = row.v.get("station_code");
    if (code?.k !== "str") return bad("a row has no station_code text");
    if (code.v !== expect.code) bad("a row is not from the expected station (station_code)");
    const date = row.v.get("measure_date");
    if (date?.k !== "str") return bad("a row has no measure_date text");
    const tm = SLF_IMIS_TIME.exec(date.v);
    if (tm === null)
      return bad("a measure_date is not UTC YYYY-MM-DDTHH:MM:00Z on the 30-minute grid");
    const y = digitsValue(tm[1] ?? "");
    const mo = digitsValue(tm[2] ?? "");
    const d = digitsValue(tm[3] ?? "");
    const h = digitsValue(tm[4] ?? "");
    const mi = digitsValue(tm[5] ?? "");
    const at_ms = Date.UTC(y, mo - 1, d, h, mi);
    const back = new Date(at_ms);
    if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d)
      bad("a measure_date is not a real date and time");
    if (at_ms === prev) bad("a measure_date appears twice");
    if (at_ms < prev) bad("the measure_dates are not ascending");
    prev = at_ms;
    stamps.push(at_ms);
    const hs = row.v.get("HS");
    if (hs === undefined) return bad("a row has no HS key");
    if (hs.k === "lit" && hs.v === null) continue;
    if (hs.k !== "num") return bad("an HS value is neither a number nor null");
    readings.push({ at_ms, mm: slfImisHsToMm(hs.raw) });
  }
  return { readings, through_ms: prev, stamps };
}

// ---------------------------------------------------------------- South Tyrol timeseries (docs/oracle.md §20.21)

/** A timeseries body for one station and about 3 days of 10-minute rows is about 25 KiB; larger is refused unread. */
export const SUEDTIROL_MAX_BYTES = 262_144;
const SUED_TZ = "Europe/Rome";
const SUED_GRID_MS = 600_000;
const SUED_DATE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(CET|CEST)$/;
const SUED_VALUE = /^(-?)([0-9]+)(?:\.([0-9]+))?$/;
const SUED_URL =
  /^https:\/\/geoservices\.buergernetz\.bz\.it\/services\/meteo\/v1\/timeseries\?station_code=([0-9]{5}[A-Z]{2})&sensor_code=HS&date_from=([0-9]{8})&date_to=([0-9]{8})$/;

/** The value of a string of ASCII digits, by integer arithmetic only. */
function digitsInt(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) n = n * 10 + (s.charCodeAt(i) - 48);
  return n;
}

// ---------------------------------------------------------------- GeoSphere TAWES 10-min CSV (docs/oracle.md §20.20)

/** A 32 h body of 10-minute rows is a few KiB; a body over this is refused before it is looked at. */
export const TAWES_MAX_BYTES = 262_144;
const TAWES_STEP_MS = 600_000;
const TAWES_ROW = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})\+00:00,([^,]*),([^,]*)$/;
const TAWES_VALUE = /^(-?)(\d{1,4})(?:\.(\d{1,3}))?$/;

/** The number a string of ASCII digits spells, by digit arithmetic (the caller has checked it is only digits). */
function tawesDigits(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) n = n * 10 + (s.charCodeAt(i) - 48);
  return n;
}

/**
 * Whole mm from the written centimetres of a South Tyrol VALUE token (§20.21): the magnitude of cm x 10 is cut
 * toward zero and then the sign is applied, read from the decimal string with integer arithmetic (no float is ever
 * made). Grammar `-?\d+(\.\d+)?` (any number of fraction digits; only the first counts); anything else (exponent,
 * NaN, text) refuses the body. A magnitude of 5 or more integer digits is an invalid reading: null (skipped).
 * "-0.05" is 0 mm, "-2.37" is -23 mm, "26.799999999999997" is 267 mm; never -0.
 */
export function suedtirolMm(token: string): number | null {
  const m = SUED_VALUE.exec(token);
  if (m === null) return bad("a VALUE is neither null nor a plain decimal number");
  if ((m[2] ?? "").length > 4) return null;
  const frac = m[3] ?? "";
  // cm x 10 = the whole digits followed by the first fraction digit; the digits after that are dropped
  const tenths = digitsInt(m[2] ?? "0") * 10 + digitsInt(frac.slice(0, 1));
  if (m[1] !== "-") return tenths;
  return 0 - tenths; // 0 - 0 is +0, never -0
}

/** The exact request of a South Tyrol round: the window start (Europe/Rome midnight of date_from, ms). */
function suedtirolWindowStart(url: string, stationId: string): number {
  const m = SUED_URL.exec(url);
  if (m === null) return bad("the request URL is not the South Tyrol timeseries form");
  if (m[1] !== stationId) return bad("the request URL names another station_code");
  const days: number[] = [];
  for (const ymd of [m[2] ?? "", m[3] ?? ""]) {
    const y = digitsInt(ymd.slice(0, 4));
    const mo = digitsInt(ymd.slice(4, 6));
    const d = digitsInt(ymd.slice(6, 8));
    const n = daysFromCivil(y, mo, d);
    if (civilFromDays(n).replace(/-/g, "") !== ymd)
      return bad("the request URL has an impossible date");
    days.push(n);
  }
  const [from = 0, to = 0] = days;
  // FROM is 1-2 local days before the slot, TO the day after the slot (§20.21): 2 or 3 days apart
  if (to - from !== 2 && to - from !== 3)
    return bad("the request URL window is not a round window");
  const start = resolveLocal(SUED_TZ, from, 0);
  return start === null ? bad("the window start does not exist") : start * 1000;
}

/**
 * Hydrographic Office of Bolzano `timeseries` JSON for ONE station and sensor HS (§20.21): an array of
 * `{"DATE": "YYYY-MM-DDTHH:MM:SS" + "CET"|"CEST", "VALUE": number|null}`, NEWEST first. Read from the raw text
 * (no float): exactly the keys DATE and VALUE, no duplicate key, a non-empty array. The zone label must equal the
 * Europe/Rome offset at that instant (CET +01:00, CEST +02:00; it settles the repeated autumn hour; a time that
 * does not exist is refused); times strictly descending, unique, on the 10-minute grid, seconds 00. `url` (the
 * request, which carries the station_code and the window; null only for an offline replay) must be the exact
 * timeseries URL of `stationId`; no row may be before the window start. Rows after the fetch are not refused:
 * the snapshot builder drops them, as for the other networks.
 * A `null` VALUE is a time without a reading (counted in `stamps` and `through_ms`). Any violation refuses the
 * whole body. Output is ascending. Unit conversion: `suedtirolMm` (cut toward zero, then the sign).
 */
export function suedtirolDepth(
  text: string,
  expect: { stationId: string; url: string | null },
): DepthParse {
  if (!/^[0-9]{5}[A-Z]{2}$/.test(expect.stationId))
    bad("the expected South Tyrol station code is not 5 digits and 2 letters");
  if (Buffer.byteLength(text, "utf8") > SUEDTIROL_MAX_BYTES)
    bad("the South Tyrol body is larger than 256 KiB");
  const fromMs = expect.url === null ? null : suedtirolWindowStart(expect.url, expect.stationId);
  const top = rawJson(text);
  if (top.k !== "arr") return bad("the body is not a JSON array");
  if (top.v.length === 0) return bad("the body is an empty array");
  const newestFirst: { at_ms: number; mm: number | null }[] = [];
  let prev: number | null = null;
  for (const row of top.v) {
    if (row.k !== "obj" || row.v.size !== 2) return bad("a row is not exactly {DATE, VALUE}");
    const date = row.v.get("DATE");
    const value = row.v.get("VALUE");
    if (date?.k !== "str" || value === undefined) return bad("a row is not exactly {DATE, VALUE}");
    const dm = SUED_DATE.exec(date.v);
    if (dm === null) return bad("a DATE is not YYYY-MM-DDTHH:MM:SS followed by CET or CEST");
    const [y, mo, d, h, mi, s] = dm.slice(1, 7).map(digitsInt) as [
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    const day = daysFromCivil(y, mo, d);
    if (civilFromDays(day) !== (dm[1] ?? "") + "-" + (dm[2] ?? "") + "-" + (dm[3] ?? ""))
      bad("a DATE is not a real calendar date");
    if (h > 23 || mi > 59 || s !== 0) bad("a DATE has an impossible time or non-zero seconds");
    const label = dm[7] === "CEST" ? 7200 : 3600;
    const at_ms = (day * 86400 + h * 3600 + mi * 60 - label) * 1000;
    if (wallSeconds(SUED_TZ, at_ms / 1000) - at_ms / 1000 !== label)
      bad(`the zone label ${dm[7] ?? ""} is not the Europe/Rome offset at ${date.v}`);
    if (at_ms % SUED_GRID_MS !== 0) bad("a DATE is not on the 10-minute grid");
    if (prev !== null && at_ms >= prev) bad("the DATE values are not strictly descending");
    prev = at_ms;
    if (fromMs !== null && at_ms < fromMs) bad("a DATE is before the request window");
    if (value.k === "lit" && value.v === null) newestFirst.push({ at_ms, mm: null });
    else if (value.k === "num")
      newestFirst.push({ at_ms, mm: suedtirolMm(value.raw) }); // null mm: invalid, no reading
    else bad("a VALUE is neither a number nor null");
  }
  const asc = newestFirst.reverse();
  const readings: DepthReading[] = [];
  for (const r of asc) if (r.mm !== null) readings.push({ at_ms: r.at_ms, mm: r.mm });
  return {
    readings,
    through_ms: asc[asc.length - 1]?.at_ms ?? null,
    stamps: asc.map((r) => r.at_ms),
  };
}

/**
 * A TAWES SCHNEE token (centimetres, decimal text) as whole mm, cm x 10 with the digits cut toward zero, from the raw characters only:
 * integer part x 10 + first decimal digit, then the sign (digits cut toward zero: -0.55 cm is -5 mm, -0.0 is 0).
 * No float is ever made. Returns null for an empty (missing) token; a token that is not `-?\d{1,4}(\.\d{1,3})?`
 * refuses the whole body.
 */
export function tawesCmToMm(token: string): number | null {
  if (token === "") return null;
  const m = TAWES_VALUE.exec(token);
  if (m === null) return bad(`a value is not a decimal of centimetres: ${JSON.stringify(token)}`);
  const frac = m[3] ?? "";
  const tenths = tawesDigits(m[2] ?? "0") * 10 + (frac === "" ? 0 : tawesDigits(frac.charAt(0)));
  if (m[1] !== "-") return tenths;
  return tenths === 0 ? 0 : 0 - tenths;
}

/** The instant of a TAWES row time (UTC, minutes), or null when it is not a real calendar time. */
function tawesTime(m: RegExpExecArray): number | null {
  const [y = -1, mo = -1, d = -1, h = -1, mi = -1] = [1, 2, 3, 4, 5].map((i) =>
    tawesDigits(m[i] ?? ""),
  );
  if (h > 23 || mi > 59) return null;
  const at = Date.UTC(y, mo - 1, d, h, mi);
  const back = new Date(at);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d)
    return null;
  return at;
}

/**
 * GeoSphere Austria TAWES 10-minute CSV for ONE station (§20.20): first line exactly `time,station,SCHNEE`, then
 * rows `YYYY-MM-DDTHH:MM+00:00,<station>,<cm | empty>`; every row names `expect.stationId`; times strictly
 * ascending, unique, on the 10-minute grid, offset exactly `+00:00`; a header with no rows, any other shape or
 * token refuses the whole body. An empty value is a time without a reading (missing, never 0). Unit conversion:
 * centimetres to whole mm = cm x 10, cut toward zero then the sign, from the decimal text (`tawesCmToMm`). A negative or too large value is
 * passed on and judged by `anchorValue` (§20.3 item 1: -50..0 mm reads as 0, below that or above max_hs_mm is invalid).
 */
export function tawesDepth(text: string, expect: { stationId: string }): DepthParse {
  if (!/^[1-9][0-9]{3,6}$/.test(expect.stationId))
    bad("the expected TAWES station id is not 4-7 digits");
  if (Buffer.byteLength(text, "utf8") > TAWES_MAX_BYTES)
    bad("the TAWES body is larger than 256 KiB");
  const lines = text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop(); // one final newline
  if (lines[0] !== "time,station,SCHNEE") bad("the CSV header is not 'time,station,SCHNEE'");
  if (lines.length < 2) bad("the CSV has a header and no rows");
  const readings: DepthReading[] = [];
  const stamps: number[] = [];
  let prev = -1;
  for (const line of lines.slice(1)) {
    const m = TAWES_ROW.exec(line);
    if (m === null) return bad("a row is not '<time>+00:00,<station>,<value>'");
    const at_ms = tawesTime(m);
    if (at_ms === null) return bad("a row has an impossible date or time");
    if (at_ms % TAWES_STEP_MS !== 0) bad("a row time is not on the 10-minute grid");
    if (at_ms === prev) bad("a time appears twice");
    if (at_ms < prev) bad("the row times are not ascending");
    if (m[6] !== expect.stationId) bad("a row names another station");
    prev = at_ms;
    stamps.push(at_ms);
    const mm = tawesCmToMm(m[7] ?? "");
    if (mm !== null) readings.push({ at_ms, mm });
  }
  // the live edge: rows with an empty value after the last reading carry no information (a padded end must not make
  // the snapshot look as if it reached a later time), so they leave `stamps` and `through_ms`
  const last = readings[readings.length - 1]?.at_ms ?? null;
  const kept = last === null ? [] : stamps.filter((t) => t <= last);
  return { readings, through_ms: last, stamps: kept };
}

// ---------------------------------------------------------------- Lawinenwarndienst Bayern weatherWeb (docs/oracle.md §20.24)

/** A weatherWeb body for one station and 48-60 hours of 10-minute rows is about 60 KiB; larger is refused unread. */
export const LWD_BAYERN_MAX_BYTES = 262_144;
/** 60 hours at 10 minutes is 361 rows; more than this is not the endpoint we asked for. */
const LWD_BAYERN_MAX_ROWS = 500;
const LWD_BAYERN_GRID_MS = 600_000;
/** `TS` is the local clock with no zone marker; the service itself reads it as UTC+01:00 all year (§20.24). */
const LWD_BAYERN_UTC_OFFSET_S = 3600;
/** A newest `TS` (as UTC+01:00) later than the capture by more than this refuses the body (not fixed CET?). */
const LWD_BAYERN_FUTURE_SLACK_MS = 300_000;
/** A newest `TS` older than the capture by more than this refuses the body (observed lag 13-20 min; UTC or a backlog?). */
const LWD_BAYERN_MAX_LAG_MS = 3_000_000;
const LWD_BAYERN_TS = /^([0-9]{4})-([0-9]{2})-([0-9]{2}) ([0-9]{2}):([0-9]{2}):([0-9]{2})$/;
const LWD_BAYERN_ID = /^[1-9][0-9]{0,2}$/;

/**
 * Whole mm from the written centimetres of an `HS` token (§20.24): the magnitude of cm x 10 cut toward zero, then the
 * sign, by integer arithmetic on the decimal string (no float is made). Same grammar and conversion as South Tyrol
 * (`suedtirolMm`): `-?\d+(\.\d+)?`, only the first fraction digit counts, 5 or more integer digits is an invalid
 * reading (null), anything else (exponent, NaN, text) throws. `-0.04` is 0, never -0.
 */
export function lwdBayernMm(token: string): number | null {
  return suedtirolMm(token);
}

/**
 * Lawinenwarndienst Bayern `weatherWeb/<id>` JSON for ONE station (§20.24): an array of rows ASCENDING by `TS`
 * (`YYYY-MM-DD HH:MM:SS`, seconds 00, on the 10-minute grid, read as UTC+01:00 all year: no daylight-saving rule, so
 * every string is exactly one instant). Each row must carry `ID` (a string equal to `stationId`) and `TS`; `HS` is a
 * number (cm, raw token, `lwdBayernMm`), `null` or absent (a time without a reading, counted in `stamps` and
 * `through_ms`); every other key is ignored. Read from the raw text (no float, no duplicate key). `url` (the request;
 * null only for an offline replay) must be exactly the station's endpoint. `fetchedAtMs` (the capture; null only
 * offline): a newest `TS` more than 5 minutes after it, or more than 50 minutes before it, refuses the whole body
 * (the clock would then not be fixed CET, or the body is stale). Not an array, empty, over 500 rows, over 256 KiB, a bad / repeated / unordered `TS`, another `ID`, a bad `HS`
 * type or token, or no row with an `HS` key at all, all refuse the whole body. Output is ascending.
 */
export function lwdBayernDepth(
  text: string,
  expect: { stationId: string; url: string | null; fetchedAtMs: number | null },
): DepthParse {
  if (!LWD_BAYERN_ID.test(expect.stationId))
    bad("the expected Lawinenwarndienst Bayern station id is not 1-999 without leading zeros");
  if (Buffer.byteLength(text, "utf8") > LWD_BAYERN_MAX_BYTES)
    bad("the Lawinenwarndienst Bayern body is larger than 256 KiB");
  // the one endpoint of the station (also sources.ts lwdBayernEndpointFor; readers import nothing from there)
  if (
    expect.url !== null &&
    expect.url !== `https://api-la-dok.bayern.de/public/weatherWeb/${expect.stationId}`
  )
    bad("the request URL is not the station's weatherWeb endpoint");
  const top = rawJson(text);
  if (top.k !== "arr") return bad("the body is not a JSON array");
  if (top.v.length === 0) return bad("the body is an empty array (no data is not zero snow)");
  if (top.v.length > LWD_BAYERN_MAX_ROWS) bad("the body has more rows than 60 hours at 10 minutes");
  const readings: DepthReading[] = [];
  const stamps: number[] = [];
  let prev = -Infinity;
  let sawHs = false;
  for (const row of top.v) {
    if (row.k !== "obj") return bad("a row is not an object");
    const id = row.v.get("ID");
    if (id?.k !== "str") return bad("a row has no ID text");
    if (id.v !== expect.stationId) bad("a row is not from the expected station (ID)");
    const ts = row.v.get("TS");
    if (ts?.k !== "str") return bad("a row has no TS text");
    const tm = LWD_BAYERN_TS.exec(ts.v);
    if (tm === null) return bad("a TS is not YYYY-MM-DD HH:MM:SS");
    const [y, mo, d, h, mi, s] = tm.slice(1, 7).map(digitsInt) as [
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    const day = daysFromCivil(y, mo, d);
    if (civilFromDays(day) !== `${tm[1] ?? ""}-${tm[2] ?? ""}-${tm[3] ?? ""}`)
      bad("a TS is not a real calendar date");
    if (h > 23 || mi > 59 || s !== 0) bad("a TS has an impossible time or non-zero seconds");
    const at_ms = (day * 86400 + h * 3600 + mi * 60 - LWD_BAYERN_UTC_OFFSET_S) * 1000;
    if (at_ms % LWD_BAYERN_GRID_MS !== 0) bad("a TS is not on the 10-minute grid");
    if (at_ms === prev) bad("a TS appears twice");
    if (at_ms < prev) bad("the TS values are not ascending");
    prev = at_ms;
    stamps.push(at_ms);
    const hs = row.v.get("HS");
    if (hs === undefined) continue; // no HS key: a time without a reading
    sawHs = true;
    if (hs.k === "lit" && hs.v === null) continue;
    if (hs.k !== "num") return bad("an HS value is neither a number nor null");
    const mm = lwdBayernMm(hs.raw);
    if (mm !== null) readings.push({ at_ms, mm }); // null mm: 5+ integer digits, an invalid reading
  }
  if (!sawHs) bad("no row has an HS key (a renamed field is drift, not no snow)");
  if (expect.fetchedAtMs !== null) {
    if (prev > expect.fetchedAtMs + LWD_BAYERN_FUTURE_SLACK_MS)
      bad("the newest TS is later than the capture time; the clock is not fixed UTC+01:00?");
    if (prev < expect.fetchedAtMs - LWD_BAYERN_MAX_LAG_MS)
      bad(
        "the newest TS is more than 50 minutes older than the capture time (stale, or not UTC+01:00)",
      );
  }
  return { readings, through_ms: prev, stamps };
}

// ---------------------------------------------------------------- Avalanche Canada station measurements (docs/oracle.md §20.30)

/** A measurements body for one station is one small row per hour (the real 168-row, 7-day body is about 33 KB); over 256 KiB is refused unread. */
export const AVALANCHE_CANADA_MAX_BYTES = 262_144;
/** 8 days of hourly rows is 193; more than this is not the window we asked for. */
const AVCAN_MAX_ROWS = 400;
const AVCAN_HOUR_MS = 3_600_000;
/** The request window may span at most 8 days (the pricing round check asks for three mornings in one request). */
const AVCAN_MAX_WINDOW_MS = 192 * AVCAN_HOUR_MS;
const AVCAN_ID = /^[1-9][0-9]{0,3}$/;
/** `YYYY-MM-DDTHH:00:00Z`: UTC, whole hours, the literal Z, nothing else. */
const AVCAN_TIME = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):00:00Z$/;
/** A snowHeight token: sign, integer digits, optional fraction digits (no exponent, no NaN). */
const AVCAN_HEIGHT = /^(-?)([0-9]+)(?:\.([0-9]+))?$/;
const AVCAN_URL =
  /^https:\/\/weather\.prod\.avalanche\.ca\/stations\/([1-9][0-9]{0,3})\/measurements\?fromDate=([^&#]*)&toDate=([^&#]*)$/;

/**
 * Whole mm from the written centimetres of a `snowHeight` token (§20.30): the magnitude of cm x 10 cut toward zero, then
 * the sign, by integer arithmetic on the decimal string (no float is made); -0 is 0. Same grammar and conversion as South
 * Tyrol (`suedtirolMm`), with its own check and message: `-?\d+(\.\d+)?`, only the first fraction digit counts, 5 or
 * more integer digits is an invalid reading (null), anything else (exponent, NaN, text) throws.
 */
export function avalancheCanadaMm(token: string): number | null {
  const m = AVCAN_HEIGHT.exec(token);
  if (m === null) return bad("a snowHeight is not a plain decimal number of centimetres");
  if ((m[2] ?? "").length > 4) return null;
  const tenths = digitsInt(m[2] ?? "0") * 10 + digitsInt((m[3] ?? "").slice(0, 1));
  if (m[1] !== "-") return tenths;
  return 0 - tenths; // 0 - 0 is +0, never -0
}

/** The instant of a strict `YYYY-MM-DDTHH:00:00Z` text (a real calendar date, hour 0-23), or null. */
function avcanInstant(text: string): number | null {
  const m = AVCAN_TIME.exec(text);
  if (m === null) return null;
  const [y, mo, d, h] = m.slice(1, 5).map(digitsInt) as [number, number, number, number];
  const day = daysFromCivil(y, mo, d);
  if (civilFromDays(day) !== `${m[1] ?? ""}-${m[2] ?? ""}-${m[3] ?? ""}` || h > 23) return null;
  return (day * 24 + h) * AVCAN_HOUR_MS;
}

/** The window `[from, to]` (ms, inclusive) of a request URL for exactly this station, or why it is not one. */
function avcanWindow(url: string, stationId: string): { from: number; to: number } {
  const m = AVCAN_URL.exec(url);
  if (m === null) return bad("the request URL is not the station's measurements form");
  if (m[1] !== stationId) return bad("the request URL names another station");
  const from = avcanInstant(m[2] ?? "");
  const to = avcanInstant(m[3] ?? "");
  if (from === null || to === null)
    return bad("the request window is not YYYY-MM-DDTHH:00:00Z (whole hours)");
  if (to <= from) return bad("the request window is empty or reversed");
  if (to - from > AVCAN_MAX_WINDOW_MS) return bad("the request window is longer than 8 days");
  return { from, to };
}

/**
 * Avalanche Canada `stations/<id>/measurements` JSON for ONE station (§20.30): a JSON ARRAY of row objects (as served
 * newest first; any order is read, the output is ascending). Each row must carry `stationId` (a JSON number equal to
 * `stationId`) and `measurementDateTime` (`YYYY-MM-DDTHH:00:00Z`, UTC, unique); `snowHeight` is a number (cm, raw token,
 * `avalancheCanadaMm`), `null` or absent (a time without a reading, counted in `stamps` and `through_ms`); every other
 * key is ignored. Read from the raw text (no float, no duplicate key). `url` (the request; null only for an offline
 * replay) must be exactly the station's URL with a whole-hour window of at most 8 days, and no row may lie outside the
 * window (both ends included). Not an array, empty, over 400 rows, over 256 KiB, a repeated or malformed time, another
 * or non-numeric `stationId`, a `snowHeight` of another type or token, or no row with a `snowHeight` key at all, all
 * refuse the whole body. Rows after the capture are not judged here: the snapshot builder drops them.
 */
export function avalancheCanadaDepth(
  text: string,
  expect: { stationId: string; url: string | null },
): DepthParse {
  if (!AVCAN_ID.test(expect.stationId))
    bad("the expected Avalanche Canada station id is not 1-9999 without leading zeros");
  if (Buffer.byteLength(text, "utf8") > AVALANCHE_CANADA_MAX_BYTES)
    bad("the Avalanche Canada body is larger than 256 KiB");
  const window = expect.url === null ? null : avcanWindow(expect.url, expect.stationId);
  const top = rawJson(text);
  if (top.k !== "arr") return bad("the body is not a JSON array");
  if (top.v.length === 0) return bad("the body is an empty array (no data is not zero snow)");
  if (top.v.length > AVCAN_MAX_ROWS) bad("the body has more rows than 8 days at one hour");
  const readings: DepthReading[] = [];
  const stamps: number[] = [];
  const keyless: number[] = [];
  const seen = new Set<number>();
  let sawHeight = false;
  for (const row of top.v) {
    if (row.k !== "obj") return bad("a row is not an object");
    const id = row.v.get("stationId");
    if (id?.k !== "num") return bad("a row has no numeric stationId");
    if (id.raw !== expect.stationId) bad("a row is not from the expected station (stationId)");
    const ts = row.v.get("measurementDateTime");
    if (ts?.k !== "str") return bad("a row has no measurementDateTime text");
    const at_ms = avcanInstant(ts.v);
    if (at_ms === null)
      return bad(`a measurementDateTime is not YYYY-MM-DDTHH:00:00Z: ${shown(ts.v)}`);
    if (window !== null && (at_ms < window.from || at_ms > window.to))
      bad("a row lies outside the request window");
    if (seen.has(at_ms)) bad("a measurementDateTime appears twice");
    seen.add(at_ms);
    stamps.push(at_ms);
    const sh = row.v.get("snowHeight");
    if (sh === undefined) {
      keyless.push(at_ms); // no key: a time without a reading, and a row that cannot end an anchor's window
      continue;
    }
    sawHeight = true;
    if (sh.k === "lit" && sh.v === null) continue;
    if (sh.k !== "num") return bad("a snowHeight is neither a number nor null");
    const mm = avalancheCanadaMm(sh.raw);
    if (mm !== null) readings.push({ at_ms, mm }); // null mm: 5+ integer digits, an invalid reading
  }
  if (!sawHeight) bad("no row has a snowHeight key (a renamed field is drift, not no snow)");
  stamps.sort((a, b) => a - b);
  readings.sort((a, b) => a.at_ms - b.at_ms);
  keyless.sort((a, b) => a - b);
  return {
    readings,
    through_ms: stamps[stamps.length - 1] ?? null,
    stamps,
    ...(keyless.length > 0 ? { keyless } : {}),
  };
}

// ---------------------------------------------------------------- ARPAV meteogram table (docs/oracle.md §20.25)

/** One station's all-sensor table (about 60-68 h) is 380-720 KiB; larger than 2 MiB is refused unread. */
export const ARPAV_MAX_BYTES = 2_097_152;
/** The most elements of `data` (about 3000 are served today). */
export const ARPAV_MAX_ELEMENTS = 12_000;
const ARPAV_SENSOR = "Altezza neve";
const ARPAV_STATION = /^3[0-9]{8}$/;
const ARPAV_TIME = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})$/;
const ARPAV_VALUE = /^(-?)([0-9]+)(?:\.([0-9]+))?$/;
const ARPAV_CODE = /^[1-9][0-9]{0,5}$/;
const ARPAV_KEYS = [
  "aggiornamento",
  "codice",
  "dataora",
  "nome_sensore",
  "nome_stazione",
  "precisionefalda",
  "tipo",
  "unitnm",
  "valore",
];
const ARPAV_OFFSET_S = 3600; // the local clock is read as UTC+01:00
const ARPAV_FUTURE_MS = 600_000;
const ARPAV_GUARD_MS = 2 * 3_600_000;

/** The one URL of a station's table (§20.25); the reader accepts no other request URL. */
const arpavUrl = (codseqst: string): string =>
  `https://api.arpa.veneto.it/REST/v1/meteo_meteogrammi_tabella?codseqst=${codseqst}`;

/**
 * Whole mm from the written centimetres of an ARPAV `valore` string (§20.25): the magnitude of cm x 10 is cut toward
 * zero and then the sign is applied, read from the decimal string with integer arithmetic (no float is ever made).
 * Grammar `-?\d+(\.\d+)?` (any number of fraction digits; only the first counts); anything else refuses the body. A
 * magnitude of 5 or more integer digits is an invalid reading: null (skipped). "-0.05" is 0 mm, never -0.
 */
export function arpavMm(token: string): number | null {
  const m = ARPAV_VALUE.exec(token);
  if (m === null) return bad(`a valore is not a plain decimal number: ${shown(token)}`);
  if ((m[2] ?? "").length > 4) return null;
  const tenths = digitsInt(m[2] ?? "0") * 10 + digitsInt((m[3] ?? "").slice(0, 1));
  if (m[1] !== "-") return tenths;
  return 0 - tenths; // 0 - 0 is +0, never -0
}

/**
 * A local ARPAV time (`YYYY-MM-DDTHH:MM:SS`, no zone) as an instant, read as UTC+01:00. The whole body is refused
 * unless Europe/Rome is on standard time (UTC+01:00) from 2 h before to 2 h after it: the convention (solar time all
 * year or civil CET/CEST) is verified in winter only (§20.25). `whole` = seconds must be 00 (a `dataora`).
 */
function arpavInstant(text: string, whole: boolean, what: string): number {
  const m = ARPAV_TIME.exec(text);
  if (m === null) return bad(`a ${what} is not YYYY-MM-DDTHH:MM:SS: ${shown(text)}`);
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(digitsInt) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const day = daysFromCivil(y, mo, d);
  if (civilFromDays(day) !== `${m[1] ?? ""}-${m[2] ?? ""}-${m[3] ?? ""}`)
    bad(`a ${what} is not a real calendar date: ${shown(text)}`);
  if (h > 23 || mi > 59 || s > 59) bad(`a ${what} has an impossible time: ${shown(text)}`);
  if (whole && (s !== 0 || (mi !== 0 && mi !== 30)))
    bad(`a ${what} is not on the 30-minute grid: ${shown(text)}`);
  const at_ms = (day * 86400 + h * 3600 + mi * 60 + s - ARPAV_OFFSET_S) * 1000;
  for (const k of [-ARPAV_GUARD_MS, 0, ARPAV_GUARD_MS]) {
    const t = (at_ms + k) / 1000;
    if (wallSeconds(SUED_TZ, t) - t !== ARPAV_OFFSET_S)
      bad(
        `zone: ${shown(text)} is within 2 h of Europe/Rome daylight-saving time; the ARPAV clock is verified in standard time only (§20.25)`,
      );
  }
  return at_ms;
}

/**
 * ARPAV `meteo_meteogrammi_tabella` JSON for ONE station (§20.25): `{"success":true,"data":[...],"meta":{...}}`, the rows
 * of every sensor of the station; the rows with `nome_sensore` exactly `Altezza neve` are the snow-depth rows (cm, as a
 * string or null). Read from the raw text (no float): the top-level keys are exactly success (true), data (a non-empty
 * array of at most 12 000 objects) and meta (an object); every element has an integer `codice` equal to every other and a
 * string `nome_sensore`; a snow-depth row has exactly the 9 known keys, `tipo` NIVOM, `unitnm` cm, one `nome_stazione`.
 * `dataora` and `aggiornamento` are local times read as UTC+01:00 in standard time only (`arpavInstant`); `dataora`
 * strictly ascending, unique, on the 30-minute grid. `url` (the request; null only for an offline replay) must be the
 * exact table URL of `stationId`. With `fetchedAtMs` (every online use) no `dataora` or `aggiornamento` may be later than
 * the fetch + 10 minutes (a wrong clock convention would show as a time in the future). No snow-depth row, or any other
 * violation, refuses the whole body. A `null` valore is a time without a reading (counted in `stamps` and
 * `through_ms`). Rows after the fetch are not refused here: the snapshot builder drops them. Unit conversion: `arpavMm`.
 */
export function arpavDepth(
  text: string,
  expect: {
    stationId: string;
    /** the station number `codice` every row must carry (the entry's `arpav_codice`); null only for station setup (display) */
    codice: number | null;
    url: string | null;
    fetchedAtMs?: number | null;
  },
): DepthParse {
  if (!ARPAV_STATION.test(expect.stationId))
    bad("the expected ARPAV station id is not 9 digits starting with 3");
  if (
    expect.codice !== null &&
    (!Number.isSafeInteger(expect.codice) || !ARPAV_CODE.test(String(expect.codice)))
  )
    bad("the expected ARPAV codice is not a positive integer of at most 6 digits");
  if (Buffer.byteLength(text, "utf8") > ARPAV_MAX_BYTES) bad("the ARPAV body is larger than 2 MiB");
  // bound the work before the whole tree is built: every element is one object, the filters are the only nested arrays
  let braces = 0;
  let brackets = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 123) braces++;
    else if (c === 91) brackets++;
  }
  if (braces > ARPAV_MAX_ELEMENTS + 2 || brackets > 16)
    bad("the ARPAV body has too many objects or arrays");
  if (expect.url !== null && expect.url !== arpavUrl(expect.stationId))
    bad("the request URL is not the ARPAV table URL of this station");
  const fetchedAt = expect.fetchedAtMs ?? null;
  if (fetchedAt !== null && !Number.isSafeInteger(fetchedAt))
    bad("the fetch time is not an integer");
  const top = rawJson(text);
  if (top.k !== "obj" || top.v.size !== 3) return bad("the body is not {success, data, meta}");
  const success = top.v.get("success");
  const data = top.v.get("data");
  const meta = top.v.get("meta");
  if (success?.k !== "lit" || success.v !== true) return bad("success is not true");
  if (meta?.k !== "obj") return bad("meta is not an object");
  if (data?.k !== "arr") return bad("data is not an array");
  if (data.v.length === 0) return bad("data is an empty array");
  if (data.v.length > ARPAV_MAX_ELEMENTS) return bad("data has more than 12000 elements");
  // meta says what was asked and how much came back: exactly the codseqst filter, and total = the element count
  const filters = meta.v.get("filters");
  const total = meta.v.get("total");
  if (
    meta.v.size !== 2 ||
    filters?.k !== "arr" ||
    filters.v.length !== 1 ||
    filters.v[0]?.k !== "arr" ||
    filters.v[0].v.length !== 1 ||
    filters.v[0].v[0]?.k !== "str" ||
    filters.v[0].v[0].v !== "codseqst"
  )
    return bad('meta is not {"total": n, "filters": [["codseqst"]]}');
  if (total?.k !== "num" || total.raw !== String(data.v.length))
    return bad("meta.total is not the number of data elements");
  let code: string | null = expect.codice === null ? null : String(expect.codice);
  let name: string | null = null;
  let prev: number | null = null;
  const rows: { at_ms: number; mm: number | null }[] = [];
  for (const el of data.v) {
    if (el.k !== "obj") return bad("a data element is not an object");
    const c = el.v.get("codice");
    const sensor = el.v.get("nome_sensore");
    if (c?.k !== "num" || !ARPAV_CODE.test(c.raw)) return bad("a row has no integer codice");
    if (sensor?.k !== "str") return bad("a row has no nome_sensore text");
    if (code !== null && c.raw !== code)
      return bad(
        expect.codice === null
          ? "the rows do not all have the same codice"
          : "a row has another codice than the entry's arpav_codice",
      );
    code = c.raw;
    if (sensor.v !== ARPAV_SENSOR) continue;
    if (el.v.size !== ARPAV_KEYS.length || !ARPAV_KEYS.every((k) => el.v.has(k)))
      return bad("a snow-depth row does not have exactly the 9 ARPAV keys");
    const tipo = el.v.get("tipo");
    const unit = el.v.get("unitnm");
    const station = el.v.get("nome_stazione");
    const when = el.v.get("dataora");
    const upd = el.v.get("aggiornamento");
    const value = el.v.get("valore");
    if (tipo?.k !== "str" || tipo.v !== "NIVOM") return bad("a snow-depth row is not tipo NIVOM");
    if (unit?.k !== "str" || unit.v !== "cm") return bad("a snow-depth row is not in cm");
    if (station?.k !== "str") return bad("a snow-depth row has no nome_stazione text");
    if (name !== null && station.v !== name)
      return bad("the snow-depth rows do not all have the same nome_stazione");
    name = station.v;
    if (when?.k !== "str" || upd?.k !== "str") return bad("dataora or aggiornamento is not text");
    const at_ms = arpavInstant(when.v, true, "dataora");
    const upd_ms = arpavInstant(upd.v, false, "aggiornamento");
    if (
      fetchedAt !== null &&
      (at_ms > fetchedAt + ARPAV_FUTURE_MS || upd_ms > fetchedAt + ARPAV_FUTURE_MS)
    )
      bad(`clock: ${shown(when.v)} or ${shown(upd.v)} is later than the fetch time (+10 min)`);
    if (prev !== null && at_ms <= prev) bad("the dataora values are not strictly ascending");
    prev = at_ms;
    if (value?.k === "lit" && value.v === null) rows.push({ at_ms, mm: null });
    else if (value?.k === "str")
      rows.push({ at_ms, mm: arpavMm(value.v) }); // null mm: invalid, no reading
    else bad("a valore is neither a string nor null");
  }
  if (rows.length === 0) return bad("the body has no Altezza neve rows");
  const readings: DepthReading[] = [];
  for (const r of rows) if (r.mm !== null) readings.push({ at_ms: r.at_ms, mm: r.mm });
  return {
    readings,
    through_ms: rows[rows.length - 1]?.at_ms ?? null,
    stamps: rows.map((r) => r.at_ms),
  };
}

// ---------------------------------------------------------------- LWD SMET weekly files (docs/oracle.md §20.23)

/** A weekly file is about 20 KB gzipped; a compressed body over this is refused before it is read. */
export const LWD_SMET_MAX_GZ_BYTES = 262_144;
/** The inflated text of a weekly file is about 65-120 KB; output over this stops the inflation (gzip bomb). */
export const LWD_SMET_MAX_TEXT_BYTES = 1_048_576;
/** 7 days at 5 minutes is 2016 rows (plus the newest in-progress row). */
export const LWD_SMET_MAX_ROWS = 2100;
const LWD_SMET_MAX_HEADER_LINES = 64;

export type LwdSmetService = "tirol" | "vor" | "sbg" | "ooe";
/** Per service: the endpoint (`<ID>` is the station), the grid and the header's nodata value (§20.23 table). */
export const LWD_SMET_SERVICES: Readonly<
  Record<LwdSmetService, { host: string; prefix: string; cadenceMs: number; nodata: string }>
> = Object.freeze({
  tirol: {
    host: "wiski.tirol.gv.at",
    prefix: "https://wiski.tirol.gv.at/lawine/grafiken/smet/woche/",
    cadenceMs: 600_000,
    nodata: "-777",
  },
  vor: {
    host: "lawinen.at",
    prefix: "https://lawinen.at/smet/vor/woche/",
    cadenceMs: 300_000,
    nodata: "-999",
  },
  sbg: {
    host: "lawinen.at",
    prefix: "https://lawinen.at/smet/sbg/woche/",
    cadenceMs: 600_000,
    nodata: "-999",
  },
  ooe: {
    host: "lawinen.at",
    prefix: "https://lawinen.at/smet/ooe/woche/",
    cadenceMs: 600_000,
    nodata: "-999",
  },
});
/** §20.23: the LWD station number, e.g. SAUL2, ZURS1, AXLIZ1. */
export const LWD_SMET_ID = /^[A-Z]{4,5}[0-9]$/;
/** Hard limits applied before any regex runs: a header line, a data row, an HS or nodata token. */
const LWD_SMET_MAX_HEADER_LINE = 512;
const LWD_SMET_MAX_ROW_LINE = 1024;
const LWD_SMET_MAX_TOKEN = 32;

/** The service of an exact endpoint URL (`<prefix><ID>.smet.gz`), or null for any other URL. */
export function lwdSmetServiceOfUrl(url: string): LwdSmetService | null {
  for (const [service, c] of Object.entries(LWD_SMET_SERVICES)) {
    if (!url.startsWith(c.prefix) || !url.endsWith(".smet.gz")) continue;
    const id = url.slice(c.prefix.length, url.length - ".smet.gz".length);
    if (LWD_SMET_ID.test(id)) return service as LwdSmetService;
  }
  return null;
}

// --- a small pure gunzip (RFC 1951 / 1952): the shared depth modules import nothing from node (O49)

const INF_LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
];
const INF_LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const INF_DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const INF_DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];
const INF_CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

interface Huff {
  count: number[]; // codes per length 0..15
  symbol: number[]; // symbols ordered by code
}

/** The canonical Huffman code of `lengths`; refuses an over-subscribed code (the caller checks completeness). */
function huffman(lengths: number[], n: number): { h: Huff; left: number } {
  const count = new Array<number>(16).fill(0);
  for (let i = 0; i < n; i++) count[lengths[i] ?? 0] = (count[lengths[i] ?? 0] ?? 0) + 1;
  let left = 1;
  for (let len = 1; len <= 15; len++) {
    left = left * 2 - (count[len] ?? 0);
    if (left < 0) bad("the compressed data has an over-subscribed Huffman code");
  }
  const offs = new Array<number>(16).fill(0);
  for (let len = 1; len < 15; len++) offs[len + 1] = (offs[len] ?? 0) + (count[len] ?? 0);
  const symbol = new Array<number>(n).fill(0);
  for (let s = 0; s < n; s++) {
    const l = lengths[s] ?? 0;
    if (l !== 0) {
      symbol[offs[l] ?? 0] = s;
      offs[l] = (offs[l] ?? 0) + 1;
    }
  }
  return { h: { count, symbol }, left };
}

/** CRC-32 (IEEE) of `b`, by table; integer arithmetic only. */
function crc32Of(b: Uint8Array, len: number): number {
  let table = CRC_TABLE;
  if (table === null) {
    table = new Array<number>(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    CRC_TABLE = table;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < len; i++) crc = (table[(crc ^ (b[i] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
let CRC_TABLE: number[] | null = null;

/**
 * Inflates exactly ONE gzip member (RFC 1952) into at most `maxOut` bytes. Refuses: bad magic, a method other than 8,
 * reserved flag bits, malformed deflate data (any block type: stored, fixed, dynamic), data that ends early, output
 * over `maxOut` (checked while inflating, so a gzip bomb stops at the cap), a CRC-32 or length mismatch, and any byte
 * after the trailer (a second member included). Every refusal throws `depth reader: ...`.
 */
export function gunzipCapped(input: Uint8Array, maxOut: number): Uint8Array {
  const n = input.length;
  if (n < 18) bad("the compressed data is too short for a gzip file");
  if (input[0] !== 0x1f || input[1] !== 0x8b) bad("the body is not gzip (magic)");
  if (input[2] !== 8) bad("the gzip method is not deflate");
  const flg = input[3] ?? 0;
  if ((flg & 0xe0) !== 0) bad("the gzip header has reserved flag bits");
  let pos = 10;
  if ((flg & 4) !== 0) {
    if (pos + 2 > n) bad("the gzip header is cut short");
    pos += 2 + (input[pos] ?? 0) + (input[pos + 1] ?? 0) * 256;
  }
  for (const bit of [8, 16])
    if ((flg & bit) !== 0) {
      while (pos < n && input[pos] !== 0) pos++;
      pos++;
    }
  if ((flg & 2) !== 0) {
    if (pos + 2 > n - 8) bad("the gzip header is cut short");
    const want = (input[pos] ?? 0) | ((input[pos + 1] ?? 0) << 8);
    if ((crc32Of(input, pos) & 0xffff) !== want) bad("the gzip header CRC-16 does not match");
    pos += 2;
  }
  if (pos > n - 8) bad("the gzip header is cut short");

  let cap = Math.min(maxOut, 65_536);
  let out = new Uint8Array(cap);
  let outLen = 0;
  let bitBuf = 0;
  let bitCnt = 0;
  const bits = (need: number): number => {
    while (bitCnt < need) {
      if (pos >= n - 8) bad("the compressed data ends early");
      bitBuf |= (input[pos++] ?? 0) << bitCnt;
      bitCnt += 8;
    }
    const v = bitBuf & ((1 << need) - 1);
    bitBuf >>>= need;
    bitCnt -= need;
    return v;
  };
  const put = (b: number): void => {
    if (outLen >= maxOut)
      bad(`the inflated data is larger than the cap of ${String(maxOut)} bytes`);
    if (outLen >= cap) {
      cap = Math.min(maxOut, cap * 2);
      const grown = new Uint8Array(cap);
      grown.set(out);
      out = grown;
    }
    out[outLen++] = b;
  };
  const decode = (h: Huff): number => {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= 15; len++) {
      code |= bits(1);
      const count = h.count[len] ?? 0;
      if (code - count < first) return h.symbol[index + (code - first)] ?? 0;
      index += count;
      first += count;
      first <<= 1;
      code <<= 1;
    }
    return bad("the compressed data has an invalid Huffman code");
  };
  const codes = (lit: Huff, dist: Huff): void => {
    for (;;) {
      let sym = decode(lit);
      if (sym < 256) put(sym);
      else if (sym === 256) return;
      else {
        sym -= 257;
        if (sym >= 29) bad("the compressed data has an invalid length code");
        const len = (INF_LEN_BASE[sym] ?? 0) + bits(INF_LEN_EXTRA[sym] ?? 0);
        const ds = decode(dist);
        if (ds >= 30) bad("the compressed data has an invalid distance code");
        const d = (INF_DIST_BASE[ds] ?? 0) + bits(INF_DIST_EXTRA[ds] ?? 0);
        if (d > outLen) bad("the compressed data points before the start of its output");
        // a match is copied in one go (the output cap is checked once for the whole run)
        if (outLen + len > maxOut)
          bad(`the inflated data is larger than the cap of ${String(maxOut)} bytes`);
        while (outLen + len > cap) {
          cap = Math.min(maxOut, cap * 2);
          const grown = new Uint8Array(cap);
          grown.set(out);
          out = grown;
        }
        for (let i = 0; i < len; i++) out[outLen + i] = out[outLen - d + i] ?? 0;
        outLen += len;
      }
    }
  };
  let fixed: { lit: Huff; dist: Huff } | null = null;
  let last = 0;
  do {
    last = bits(1);
    const type = bits(2);
    if (type === 0) {
      bitBuf = 0; // a stored block starts on a byte boundary
      bitCnt = 0;
      if (pos + 4 > n - 8) bad("the compressed data ends early");
      const len = (input[pos] ?? 0) | ((input[pos + 1] ?? 0) << 8);
      const nlen = (input[pos + 2] ?? 0) | ((input[pos + 3] ?? 0) << 8);
      if (len !== (~nlen & 0xffff)) bad("a stored block has a bad length");
      pos += 4;
      if (pos + len > n - 8) bad("the compressed data ends early");
      for (let i = 0; i < len; i++) put(input[pos + i] ?? 0);
      pos += len;
    } else if (type === 1) {
      if (fixed === null) {
        const l = new Array<number>(288).fill(8);
        for (let i = 144; i < 256; i++) l[i] = 9;
        for (let i = 256; i < 280; i++) l[i] = 7;
        fixed = {
          lit: huffman(l, 288).h,
          dist: huffman(new Array<number>(30).fill(5), 30).h,
        };
      }
      codes(fixed.lit, fixed.dist);
    } else if (type === 2) {
      const nlen = bits(5) + 257;
      const ndist = bits(5) + 1;
      const ncode = bits(4) + 4;
      if (nlen > 286 || ndist > 30) bad("a dynamic block has too many codes");
      const lengths = new Array<number>(320).fill(0);
      for (let i = 0; i < ncode; i++) lengths[INF_CL_ORDER[i] ?? 0] = bits(3);
      const cl = huffman(lengths, 19);
      if (cl.left > 0) bad("a dynamic block has an incomplete code-length code");
      let idx = 0;
      const all = new Array<number>(320).fill(0);
      while (idx < nlen + ndist) {
        const sym = decode(cl.h);
        if (sym < 16) all[idx++] = sym;
        else {
          let prev = 0;
          let rep: number;
          if (sym === 16) {
            if (idx === 0) bad("a dynamic block repeats a length that is not there");
            prev = all[idx - 1] ?? 0;
            rep = 3 + bits(2);
          } else if (sym === 17) rep = 3 + bits(3);
          else rep = 11 + bits(7);
          if (idx + rep > nlen + ndist) bad("a dynamic block has too many lengths");
          while (rep-- > 0) all[idx++] = prev;
        }
      }
      if ((all[256] ?? 0) === 0) bad("a dynamic block has no end-of-block code");
      const lit = huffman(all.slice(0, nlen), nlen);
      // as zlib: an incomplete code is accepted only as a single code of length 1
      if (lit.left > 0 && !(nlen - (lit.h.count[0] ?? 0) === 1 && (lit.h.count[1] ?? 0) === 1))
        bad("a dynamic block has an incomplete literal/length code");
      const distLens = all.slice(nlen, nlen + ndist);
      const dist = huffman(distLens, ndist);
      if (
        dist.left > 0 &&
        ndist - (dist.h.count[0] ?? 0) > 0 &&
        !(ndist - (dist.h.count[0] ?? 0) === 1 && (dist.h.count[1] ?? 0) === 1)
      )
        bad("a dynamic block has an incomplete distance code");
      codes(lit.h, dist.h);
    } else bad("the compressed data has an invalid block type");
  } while (last === 0);
  // the deflate stream ends in the byte the bit reader stopped in; the 8-byte trailer follows, then nothing
  if (pos !== n - 8) bad("the gzip file has bytes after its compressed data or is cut short");
  const crc =
    ((input[n - 8] ?? 0) |
      ((input[n - 7] ?? 0) << 8) |
      ((input[n - 6] ?? 0) << 16) |
      ((input[n - 5] ?? 0) << 24)) >>>
    0;
  const size =
    ((input[n - 4] ?? 0) |
      ((input[n - 3] ?? 0) << 8) |
      ((input[n - 2] ?? 0) << 16) |
      ((input[n - 1] ?? 0) << 24)) >>>
    0;
  if (size !== outLen >>> 0) bad("the gzip length field does not match the inflated size");
  if (crc !== crc32Of(out, outLen)) bad("the gzip CRC-32 does not match the inflated data");
  return out.subarray(0, outLen);
}

/** The text of a weekly SMET file: size-capped gunzip, then strict UTF-8 (a leading BOM is kept, so it fails later). */
export function lwdSmetGunzip(body: Uint8Array): string {
  if (body.length > LWD_SMET_MAX_GZ_BYTES) bad("the compressed SMET body is larger than 256 KiB");
  const raw = gunzipCapped(body, LWD_SMET_MAX_TEXT_BYTES);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  } catch {
    return bad("the SMET text is not valid UTF-8");
  }
}

const LWD_SMET_TOKEN = /^(-?)([0-9]+)(?:\.([0-9]+))?$/;
const LWD_SMET_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:Z|([+-])(\d{2}):(\d{2}))$/;

/** Leading zeros removed (one digit stays), by a loop: no regex on text of unbounded length. */
function stripLeadingZeros(digits: string): string {
  let i = 0;
  while (i < digits.length - 1 && digits.charCodeAt(i) === 48) i++;
  return digits.slice(i);
}
function stripTrailingZeros(digits: string): string {
  let e = digits.length;
  while (e > 0 && digits.charCodeAt(e - 1) === 48) e--;
  return digits.slice(0, e);
}
function trimBlanksEnd(text: string): string {
  let e = text.length;
  while (e > 0 && (text.charCodeAt(e - 1) === 32 || text.charCodeAt(e - 1) === 9)) e--;
  return text.slice(0, e);
}

/** The decimal text without sign, leading zeros and trailing fraction zeros (for comparing a token with nodata). */
function decimalKey(token: string): string | null {
  if (token.length > LWD_SMET_MAX_TOKEN) return null;
  const m = LWD_SMET_TOKEN.exec(token);
  if (m === null) return null;
  const whole = stripLeadingZeros(m[2] ?? "");
  const frac = stripTrailingZeros(m[3] ?? "");
  const zero = whole === "0" && frac === "";
  return `${m[1] === "-" && !zero ? "-" : ""}${whole}${frac === "" ? "" : `.${frac}`}`;
}

/**
 * An HS token (metres, as written) as whole millimetres: the integer part x 1000 + the first three fraction digits
 * (right-padded with zeros); further digits are dropped (cut toward zero), then the sign: `0.795` -> 795,
 * `0.792958` -> 792, `0.8` -> 800, `-0.0004` -> 0 (never -0), `-0.123` -> -123. Integer arithmetic on the decimal
 * string only: no float is ever made (§20.23). An integer part of 3 or more digits (100 m or more) is an invalid
 * reading: null. A token that is not `-?\d+(\.\d+)?` throws.
 */
export function lwdSmetHsToMm(token: string): number | null {
  if (token.length > LWD_SMET_MAX_TOKEN) return bad(`the HS token ${shown(token)} is too long`);
  const m = LWD_SMET_TOKEN.exec(token);
  if (m === null) return bad(`the HS token ${shown(token)} is not -?d+(.d+)?`);
  const whole = stripLeadingZeros(m[2] ?? "");
  if (whole.length > 2) return null;
  const frac = ((m[3] ?? "") + "000").slice(0, 3);
  const mm = digitsValue(whole) * 1000 + digitsValue(frac);
  return m[1] === "-" ? 0 - mm : mm;
}

/**
 * A weekly SMET file of one station (§20.23), already inflated. Strict: first line `SMET 1.1 ASCII` or `SMET 1.2
 * ASCII`, `[HEADER]`, `key = value` lines (comments `#`), `[DATA]`, rows. The header must carry `station_id` (equal to
 * `expect.stationId`), `nodata` (the service's value) and `fields` (`timestamp` first, `HS` once, names unique); the HS
 * column is found by `fields`; a `units` key (or a `#units` comment with one entry per field) must give `m` for HS.
 * Rows: `YYYY-MM-DDTHH:MM:SS` + `Z` or a numeric offset, seconds 00, on the service's grid, strictly ascending
 * instants, one column per field. The HS token is read as text (no float): nodata is a time without a reading, a
 * plain decimal is metres converted by `lwdSmetHsToMm`, anything else refuses the body. Any violation refuses the
 * whole body.
 */
export function lwdSmetDepth(
  text: string,
  expect: { stationId: string; service: LwdSmetService },
): DepthParse {
  const svc = Object.hasOwn(LWD_SMET_SERVICES, expect.service)
    ? LWD_SMET_SERVICES[expect.service]
    : undefined;
  if (svc === undefined) return bad("the SMET service is not tirol, vor, sbg or ooe");
  if (!LWD_SMET_ID.test(expect.stationId)) bad("the expected LWD station id is not like SAUL2");
  if (text.charCodeAt(0) === 0xfeff) bad("the SMET text starts with a byte order mark");
  // count the lines before splitting: a megabyte of newlines is refused without building a megabyte of lines
  let newlines = 0;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1))
    if (++newlines > LWD_SMET_MAX_ROWS + LWD_SMET_MAX_HEADER_LINES + 8)
      bad("the text has more lines than a weekly file can have");
  // lines end with LF or CRLF (the Tirol files mix them); a carriage return anywhere else refuses
  const lines = text.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  if (lines[lines.length - 1] === "") lines.pop();
  if (lines.some((l) => l.includes("\r"))) bad("the SMET text has a stray carriage return");
  if (lines[0] !== "SMET 1.1 ASCII" && lines[0] !== "SMET 1.2 ASCII")
    bad("the first line is not SMET 1.1 ASCII or SMET 1.2 ASCII");
  if (lines[1] !== "[HEADER]") bad("the second line is not [HEADER]");
  const dataAt = lines.indexOf("[DATA]");
  if (dataAt < 0) bad("there is no [DATA] line");
  if (lines.indexOf("[DATA]", dataAt + 1) >= 0) bad("[DATA] appears twice");
  if (dataAt - 2 > LWD_SMET_MAX_HEADER_LINES) bad("the header has more than 64 lines");
  const header = new Map<string, string>();
  let commentUnits: string | null = null;
  for (const line of lines.slice(2, dataAt)) {
    if (line.length > LWD_SMET_MAX_HEADER_LINE) bad("a header line is longer than 512 characters");
    if (line.startsWith("#")) {
      const cu = /^#units[ \t]*=[ \t]*(.*)$/.exec(line);
      if (cu !== null) {
        if (commentUnits !== null) bad("the header has two #units lines");
        commentUnits = trimBlanksEnd(cu[1] ?? "");
      }
      continue;
    }
    const m = /^([A-Za-z_][A-Za-z0-9_.]*)[ \t]*=[ \t]*(.*)$/.exec(line);
    if (m === null) return bad("a header line is not key = value");
    const key = m[1] ?? "";
    if (header.has(key)) bad(`the header repeats the key ${shown(key)}`);
    header.set(key, trimBlanksEnd(m[2] ?? ""));
  }
  if (header.get("station_id") !== expect.stationId)
    bad("the header station_id is not the expected station");
  const nodata = header.get("nodata");
  if (nodata === undefined || decimalKey(nodata) !== svc.nodata)
    bad("the header nodata is not the service's value");
  const fieldsText = header.get("fields");
  if (fieldsText === undefined) return bad("the header has no fields line");
  const fields = fieldsText.split(/[ \t]+/);
  if (fields[0] !== "timestamp") bad("the first field is not timestamp");
  if (new Set(fields).size !== fields.length) bad("the fields repeat a name");
  const hs = fields.indexOf("HS");
  if (hs < 0) bad("the fields have no HS");
  // units_multiplier / units_offset would rescale HS: refused whatever they say
  if (header.has("units_multiplier") || header.has("units_offset"))
    bad("the header has units_multiplier or units_offset");
  // a `units` key must name HS's unit: one entry per field, HS exactly m
  const unitsKey = header.get("units");
  if (unitsKey !== undefined) {
    const parts = unitsKey.split(/[ \t]+/);
    if (parts.length !== fields.length) bad("the units line does not have one entry per field");
    if (parts[hs] !== "m") bad("the unit of HS is not m (metres)");
  }
  // the Tirol #units comment is only a comment: checked when it has one entry per field
  if (commentUnits !== null) {
    const parts = commentUnits.split(/[ \t]+/);
    if (parts.length === fields.length && parts[hs] !== "m")
      bad("the unit of HS is not m (metres)");
  }
  const rows = lines.slice(dataAt + 1);
  if (rows.length === 0) bad("the file has no data rows (no data is not zero snow)");
  if (rows.length > LWD_SMET_MAX_ROWS) bad("the file has more than 2100 data rows");
  const readings: DepthReading[] = [];
  const stamps: number[] = [];
  let prev = -Infinity;
  for (const row of rows) {
    if (row.length > LWD_SMET_MAX_ROW_LINE) bad("a data row is longer than 1024 characters");
    const cols = row.split(/[ \t]/);
    if (cols.length !== fields.length || cols.some((c) => c === ""))
      bad("a data row does not have one value per field");
    const tm = LWD_SMET_TIME.exec(cols[0] ?? "");
    if (tm === null) return bad("a timestamp is not YYYY-MM-DDTHH:MM:SS with Z or an offset");
    const y = digitsValue(tm[1] ?? "");
    const mo = digitsValue(tm[2] ?? "");
    const d = digitsValue(tm[3] ?? "");
    const h = digitsValue(tm[4] ?? "");
    const mi = digitsValue(tm[5] ?? "");
    if (digitsValue(tm[6] ?? "") !== 0) bad("a timestamp has non-zero seconds");
    let local = Date.UTC(y, mo - 1, d, h, mi);
    const back = new Date(local);
    if (
      back.getUTCFullYear() !== y ||
      back.getUTCMonth() !== mo - 1 ||
      back.getUTCDate() !== d ||
      h > 23 ||
      mi > 59
    )
      bad("a timestamp is not a real date and time");
    if (tm[7] !== undefined) {
      const oh = digitsValue(tm[8] ?? "");
      const om = digitsValue(tm[9] ?? "");
      if (oh > 23 || om > 59) bad("a timestamp has an impossible offset");
      const off = (oh * 60 + om) * 60_000;
      local = tm[7] === "+" ? local - off : local + off;
    }
    const at_ms = local;
    if (at_ms % svc.cadenceMs !== 0) bad("a timestamp is not on the service's grid");
    if (at_ms === prev) bad("a timestamp appears twice");
    if (at_ms < prev) bad("the timestamps are not ascending");
    prev = at_ms;
    stamps.push(at_ms);
    const token = cols[hs] ?? "";
    const key = decimalKey(token);
    if (key === null) return bad(`the HS token ${shown(token)} is not a plain decimal`);
    if (key === svc.nodata) continue; // nodata: a time without a reading, never zero
    const mm = lwdSmetHsToMm(token);
    if (mm !== null) readings.push({ at_ms, mm });
  }
  return { readings, through_ms: prev, stamps };
}

/** `lwdSmetDepth` of a gzip body as served (`lwdSmetGunzip` first). */
export function lwdSmetDepthGz(
  body: Uint8Array,
  expect: { stationId: string; service: LwdSmetService },
): DepthParse {
  return lwdSmetDepth(lwdSmetGunzip(body), expect);
}

// ---------------------------------------------------------------- BC ASWS SD.csv (docs/oracle.md §20.26)

/** The whole-season file is about 0.85 MB in December and under 5 MB in September; a body over this is refused unread. */
export const BC_ASWS_MAX_BYTES = 8_388_608;
const BC_ASWS_MAX_ROWS = 8800;
const BC_ASWS_MAX_COLS = 400;
/** Rows kept: the last 96 h of the file (the newest 3 mornings and their -120 min half, §20.26). */
export const BC_ASWS_WINDOW_MS = 96 * 3_600_000;
const BC_ASWS_TIME = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):00$/;
const BC_ASWS_CELL = /^(-?)(\d{1,4})(?:\.(\d{1,3}))?$/;
const BC_ASWS_HEAD = /^([0-9][A-Z][0-9]{2}A?[A-Z]) [^\s,"][^,"]*$/;
export const BC_ASWS_ID = /^[0-9][A-Z][0-9]{2}A?[A-Z]$/;

/**
 * Whole mm from a BC ASWS depth cell (centimetres as written): the magnitude of cm x 10 cut toward zero on the
 * digits, then the sign (`22.0` -> 220, `22.57` -> 225, `-0.4` -> -4). Integer arithmetic on the string only.
 */
export function bcAswsMm(token: string): number {
  const m = BC_ASWS_CELL.exec(token);
  if (m === null) return bad(`the depth cell ${shown(token)} is not -?d{1,4}(.d{1,3})?`);
  const mm = digitsValue(m[2] ?? "") * 10 + digitsValue((m[3] ?? "").slice(0, 1));
  return m[1] === "-" ? 0 - mm : mm;
}

/**
 * The one byte decoding of every depth body (§20.26): UTF-8, malformed input refused, a leading BOM removed. The
 * engines, the display recorder, the evidence writer and the offline tools all decode through this.
 */
export function decodeBody(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

interface BcAswsTable {
  colById: Map<string, number>;
  headerCells: string[];
  /** the 96 h window up to the capture: time, instant, the raw line */
  rows: { at_ms: number; time: string; line: string }[];
}
const BC_ASWS_CACHE_MAX = 400;
const bcAswsCache = new Map<string, BcAswsTable>();
let bcAswsScans = 0;
/** How many full scans of a shared body have run in this process (tests: one scan per body and capture, §20.26). */
export const bcAswsScanCount = (): number => bcAswsScans;
/** Tests: forget every cached scan. */
export const bcAswsCacheClear = (): void => {
  bcAswsCache.clear();
};

/** The whole-body validation and the window, once per (body hash, capture). */
function bcAswsBuild(text: string, capturedMs: number): BcAswsTable {
  bcAswsScans++;
  if (Buffer.byteLength(text, "utf8") > BC_ASWS_MAX_BYTES)
    bad("the ASWS body is larger than 8 MiB");
  if (text.includes('"')) bad("the ASWS body has a double quote");
  // row-count pre-check before any split: a body of newlines is refused at once
  let newlines = 0;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1))
    if (++newlines > BC_ASWS_MAX_ROWS + 1) bad("the ASWS body has more rows than a water year");
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  if (lines.length < 2) bad("the ASWS body has no data row");
  const clean = (l: string): string => {
    const t = l.endsWith("\r") ? l.slice(0, -1) : l;
    if (t.includes("\r") || t === "")
      bad("the ASWS body has an empty line or a stray carriage return");
    return t;
  };
  const head = clean(lines[0] ?? "").split(",");
  if (head[0] !== "DATE(UTC)") bad("the first header cell is not DATE(UTC)");
  if (head.length < 2 || head.length > BC_ASWS_MAX_COLS)
    bad("the ASWS header has a bad column count");
  const colById = new Map<string, number>();
  for (let i = 1; i < head.length; i++) {
    const m = BC_ASWS_HEAD.exec(head[i] ?? "");
    if (m === null) return bad(`a header cell is not "<ID> <name>": ${shown(head[i] ?? "")}`);
    const id = m[1] ?? "";
    if (colById.has(id)) bad(`the station id ${id} is repeated in the header`);
    colById.set(id, i);
  }
  // every row: time and cell count; the whole file is checked so that a ragged file refuses for every entry
  const all: { at_ms: number; time: string; line: string }[] = [];
  let prev = -1;
  for (let r = 1; r < lines.length; r++) {
    const line = clean(lines[r] ?? "");
    const comma = line.indexOf(",");
    const time = comma < 0 ? line : line.slice(0, comma);
    const tm = BC_ASWS_TIME.exec(time);
    if (tm === null) return bad(`a row time is not YYYY-MM-DD HH:00: ${shown(time)}`);
    const y = digitsValue(tm[1] ?? "");
    const mo = digitsValue(tm[2] ?? "");
    const d = digitsValue(tm[3] ?? "");
    const h = digitsValue(tm[4] ?? "");
    const at_ms = Date.UTC(y, mo - 1, d, h);
    const back = new Date(at_ms);
    if (
      h > 23 ||
      back.getUTCFullYear() !== y ||
      back.getUTCMonth() !== mo - 1 ||
      back.getUTCDate() !== d
    )
      bad("a row time is not a real date and hour");
    if (at_ms === prev) bad("a row time appears twice");
    if (at_ms < prev) bad("the row times are not ascending");
    prev = at_ms;
    let commas = 0;
    for (let i = 0; i < line.length; i++) if (line.charCodeAt(i) === 44) commas++;
    if (commas !== head.length - 1) bad("a row has another number of cells than the header");
    all.push({ at_ms, time, line });
  }
  // rows dated after the capture cannot have been in the response: ignored; the window is measured from the newest
  // row at or before the capture
  let end = -1;
  for (const r of all) if (r.at_ms <= capturedMs) end = r.at_ms;
  if (end < 0) bad("no row at or before the capture time");
  const lo = end - BC_ASWS_WINDOW_MS;
  return { colById, headerCells: head, rows: all.filter((r) => r.at_ms >= lo && r.at_ms <= end) };
}

function bcAswsTable(
  body: string | (() => string),
  sha256: string | undefined,
  capturedMs: number,
): BcAswsTable {
  // the depth modules are pure and import nothing else (O49): no hashing here. The cache is used only when the caller
  // names the body by its sha-256 (the fetch response, the archive row); a body given without one is scanned afresh.
  const text = (): string => (typeof body === "string" ? body : body());
  if (sha256 === undefined) return bcAswsBuild(text(), capturedMs);
  const key = `${sha256}|${String(capturedMs)}`;
  const hit = bcAswsCache.get(key);
  if (hit !== undefined) return hit;
  const t = bcAswsBuild(text(), capturedMs);
  if (bcAswsCache.size >= BC_ASWS_CACHE_MAX) {
    const oldest = bcAswsCache.keys().next();
    if (oldest.done !== true) bcAswsCache.delete(oldest.value);
  }
  bcAswsCache.set(key, t);
  return t;
}

export interface BcAswsExpect {
  stationId: string;
  /** the instant the body was fetched (ms): rows dated after it are ignored and the 96 h window ends at the newest row before it */
  capturedMs: number;
  /** the sha-256 of the body bytes when the caller already has it (archive row, fetch response) */
  sha256?: string;
}

interface BcAswsScan {
  header: string;
  rows: { at_ms: number; time: string; cell: string }[];
}

function bcAswsScan(body: string | (() => string), expect: BcAswsExpect): BcAswsScan {
  if (!BC_ASWS_ID.test(expect.stationId)) bad("the expected ASWS station id is not like 3A20P");
  const t = bcAswsTable(body, expect.sha256, expect.capturedMs);
  const col = t.colById.get(expect.stationId);
  if (col === undefined) return bad(`the file has no column for station ${expect.stationId}`);
  return {
    header: t.headerCells[col] ?? "",
    rows: t.rows.map((r) => ({ at_ms: r.at_ms, time: r.time, cell: r.line.split(",")[col] ?? "" })),
  };
}

/**
 * BC River Forecast Centre `SD.csv` (§20.26): one hourly row per UTC hour, one column per station. Reads only the
 * column `<stationId> <name>`: an empty cell is a time without a reading, otherwise the raw decimal token is converted by
 * `bcAswsMm`. Rows of the last 96 h up to the newest row at or before `capturedMs` only (later rows are ignored);
 * `stamps` / `through_ms` run to the station's newest non-blank cell (so a station whose latest hours have not arrived
 * is not "read up to the file's last row"). Any structural fault, or a bad token in the station's own window cells,
 * refuses the whole body. The structure is scanned once per (body hash, capture) and per running service.
 */
export function bcAswsDepth(body: string | (() => string), expect: BcAswsExpect): DepthParse {
  const { rows } = bcAswsScan(body, expect);
  let last = -1;
  for (let i = 0; i < rows.length; i++) if ((rows[i]?.cell ?? "") !== "") last = i;
  const readings: DepthReading[] = [];
  const stamps: number[] = [];
  for (let i = 0; i <= last; i++) {
    const r = rows[i];
    if (r === undefined) continue;
    stamps.push(r.at_ms);
    if (r.cell !== "") readings.push({ at_ms: r.at_ms, mm: bcAswsMm(r.cell) });
  }
  return { readings, through_ms: last < 0 ? null : (stamps[stamps.length - 1] ?? null), stamps };
}

/**
 * The evidence form of a body (§20.26): the header `DATE(UTC)` and the station's own header cell, and its rows of the
 * 96 h window up to the capture, CRLF. `bcAswsDepth` of the extract (same capture) equals that of the full body.
 */
export function bcAswsExtract(body: string | (() => string), expect: BcAswsExpect): string {
  const s = bcAswsScan(body, expect);
  return (
    [`DATE(UTC),${s.header}`, ...s.rows.map((r) => `${r.time},${r.cell}`)].join("\r\n") + "\r\n"
  );
}

// ---------------------------------------------------------------- SWOB partner bc-tran (docs/oracle.md §20.27)

const BCT_VALUE = "snw_dpth";

/**
 * MSC Datamart SWOB-ML partner file of the BC Ministry of Transportation (`partners/bc-tran`, §20.27): element
 * `snw_dpth`, unit cm, one reading at the file's `date_tm` (UTC, in the URL's hour). `stn_id` must equal `stationId`
 * (5 digits) and `msc_id` must equal `BC_TRAN_<stationId>` (both required); `data_pvdr`, when present, must be BC-TRAN.
 * Same strict XML reader, `MSNG` / flagged (qa_summary other than 100) / missing element = no reading, same unit
 * conversion (cm x 10, floor once) as `swobDepth`.
 */
export function swobBcTranDepth(
  xml: string,
  expect: { stationId: string; hour: string },
): DepthParse {
  if (!/^[0-9]{5}$/.test(expect.stationId)) bad("the expected bc-tran station id is not 5 digits");
  if (!/^\d{8}_\d{2}$/.test(expect.hour)) bad("the expected hour is not YYYYMMDD_HH");
  const els = swobElements(xml);
  const ident = new Map<string, string>();
  let reading: SwobEl | null = null;
  for (const e of els) {
    const name = e.attrs.get("name");
    if (name === undefined) continue;
    if (e.parent === "identification-elements") {
      if (ident.has(name)) bad(`identification element ${name} is repeated`);
      ident.set(name, e.attrs.get("value") ?? "");
    } else if (e.parent === "elements" && name === BCT_VALUE) {
      if (reading !== null) bad(`element ${BCT_VALUE} is repeated`);
      reading = e;
    }
  }
  if (ident.get("stn_id") !== expect.stationId)
    bad("stn_id is missing or not the expected station");
  if (ident.get("msc_id") !== `BC_TRAN_${expect.stationId}`)
    bad("msc_id is missing or not BC_TRAN_<station>");
  const pvdr = ident.get("data_pvdr");
  if (pvdr !== undefined && pvdr !== "BC-TRAN") bad("data_pvdr is not BC-TRAN");
  const dtValue = ident.get("date_tm");
  const tm = dtValue === undefined ? null : SWOB_TIME.exec(dtValue);
  if (tm === null) return bad("date_tm is missing or not a UTC time");
  const [y = 0, mo = 0, d = 0, h = 0, mi = 0, s = 0] = tm.slice(1, 7).map(Number);
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  const back = new Date(wall);
  if (
    h > 23 ||
    mi > 59 ||
    s > 59 ||
    back.getUTCFullYear() !== y ||
    back.getUTCMonth() !== mo - 1 ||
    back.getUTCDate() !== d
  )
    bad("date_tm is an impossible date or time");
  if (`${tm[1] ?? ""}${tm[2] ?? ""}${tm[3] ?? ""}_${tm[4] ?? ""}` !== expect.hour)
    bad(`date_tm is not in the expected hour ${expect.hour}`);
  const readings: DepthReading[] = [];
  if (reading !== null) {
    const unit = reading.attrs.get("uom");
    if (unit !== "cm") bad(`${BCT_VALUE} unit is ${JSON.stringify(unit ?? null)}, not cm`);
    const value = reading.attrs.get("value") ?? "";
    if (value !== "MSNG") {
      const n = SWOB_NUM.exec(value);
      if (n === null) bad(`${BCT_VALUE} value is neither MSNG nor a plain decimal`);
      if (reading.qa === SWOB_GOOD_QA)
        readings.push({ at_ms: wall, mm: cmToMm(n[1] ?? "", n[2] ?? "0", n[3]) });
    }
  }
  return { readings, through_ms: wall, stamps: [wall] };
}
// ---------------------------------------------------------------- Meteo-France DPObs v2 horaire (docs/oracle.md §20.22)

/** One body is a single record of about 1 KiB; a body over this is refused before it is looked at. */
export const METEOFRANCE_OBS_MAX_BYTES = 65_536;
const MF_OBS_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/;
const MF_OBS_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/;
const MF_OBS_SSS = /^(-?)(\d{1,2})(?:\.(\d{1,4}))?$/;

/**
 * An `sss` token (metres, as written in the response) as whole millimetres: the magnitude of m x 1000 cut toward
 * zero, then the sign (`0.87` -> 870, `1.2345` -> 1234, `-0.004` -> -4; `-0.0009` -> 0). Integer arithmetic on the
 * decimal string only (never a float: `1.001 * 1000` is not 1001 in binary floating point). Any other token shape
 * (an exponent, a sign other than `-`, more than 2 integer or 4 decimal digits) throws.
 */
export function meteofranceObsSssToMm(token: string): number {
  const m = MF_OBS_SSS.exec(token);
  if (m === null) return bad(`the sss token ${shown(token)} is not -?d{1,2}(.d{1,4})?`);
  const whole = digitsValue(m[2] ?? "");
  const thousandths = digitsValue((m[3] ?? "").padEnd(3, "0").slice(0, 3));
  const mm = whole * 1000 + thousandths;
  return m[1] === "-" && mm !== 0 ? 0 - mm : mm;
}

/**
 * One Meteo-France DPObs v2 `station/horaire` body (§20.22): a JSON array, `[]` (no record: a missing hour, no
 * reading) or exactly ONE object with `geo_id_insee` (text, must equal `stationId`), `validity_time`
 * (`YYYY-MM-DDTHH:MM:SSZ`, UTC) and `sss` (snow depth in metres: a number or `null`); every other key is ignored.
 * `date` is the request's `date` parameter (`YYYY-MM-DDTHH:00:00Z`) or null for the recorder's no-date call (the
 * newest record, whatever its time). A record whose `validity_time` is not the requested `date` ("nearest
 * available") gives no reading for that hour. `sss` is read from the raw token (never a float): mm = metres x 1000
 * cut toward zero on the digits, then the sign. `null` gives no reading (the hour's time still counts for
 * `through_ms`). More than one object, a missing key, a wrong type, a duplicate key, a non-UTC time, another
 * station or a bad token refuses the whole body.
 */
export function meteofranceObsDepth(
  text: string,
  expect: { stationId: string; date: string | null },
): DepthParse {
  if (!/^[0-9]{8}$/.test(expect.stationId)) bad("the expected station id is not 8 digits");
  if (expect.date !== null && !MF_OBS_DATE.test(expect.date))
    bad("the requested date is not YYYY-MM-DDTHH:00:00Z");
  if (Buffer.byteLength(text, "utf8") > METEOFRANCE_OBS_MAX_BYTES)
    bad("the DPObs body is larger than 64 KiB");
  const top = rawJson(text);
  if (top.k !== "arr") return bad("the body is not a JSON array");
  if (top.v.length === 0) return { readings: [], through_ms: null, stamps: [] };
  if (top.v.length > 1) bad("the body holds more than one record");
  const rec = top.v[0];
  if (rec?.k !== "obj") return bad("the record is not an object");
  const geo = rec.v.get("geo_id_insee");
  if (geo?.k !== "str") return bad("the record has no geo_id_insee text");
  if (geo.v !== expect.stationId) bad("the record is not from the expected station (geo_id_insee)");
  const vt = rec.v.get("validity_time");
  if (vt?.k !== "str") return bad("the record has no validity_time text");
  const tm = MF_OBS_TIME.exec(vt.v);
  if (tm === null) return bad("validity_time is not UTC YYYY-MM-DDTHH:MM:SSZ");
  const y = digitsValue(tm[1] ?? "");
  const mo = digitsValue(tm[2] ?? "");
  const d = digitsValue(tm[3] ?? "");
  const h = digitsValue(tm[4] ?? "");
  const mi = digitsValue(tm[5] ?? "");
  const s = digitsValue(tm[6] ?? "");
  if (h > 23 || mi > 59 || s > 59) bad("validity_time is not a real time");
  const at_ms = Date.UTC(y, mo - 1, d, h, mi, s);
  const back = new Date(at_ms);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d)
    bad("validity_time is not a real date");
  // a record for another time is "the nearest available": no reading for the hour asked for, and not a failure
  // (§20.22 ruling 15: decided BEFORE its sss token is looked at)
  if (expect.date !== null && vt.v !== expect.date)
    return { readings: [], through_ms: null, stamps: [] };
  const sss = rec.v.get("sss");
  if (sss === undefined) return bad("the record has no sss key");
  let mm: number | null = null;
  if (sss.k === "num") mm = meteofranceObsSssToMm(sss.raw);
  else if (!(sss.k === "lit" && sss.v === null)) return bad("sss is neither a number nor null");
  return {
    readings: mm === null ? [] : [{ at_ms, mm }],
    through_ms: at_ms,
    stamps: [at_ms],
  };
}
