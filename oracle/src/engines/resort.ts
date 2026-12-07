// Shared, pure helpers of the three resort-page engines (json-path@1, html-fields@1, text-regex@1;
// docs/oracle.md §3.3, §3.4, §3.7, §3.9, TEST-CONTRACT "Milestone R2b"): the body checks, the optional
// `match` regex, the value text rules (markers, strict number), the rolling-report result with its update
// stamp, and the module `parse` helper. The patterns come from the entry's extract (our own config), never
// from page content; they are anchored, have one capture group and are refused when they could backtrack
// exponentially. No clock, no I/O, no floating point on values.
import type { DayValue, EngineDef, ParseResult, RawResponse } from "../adapter.ts";
import type { SourceEntry } from "../sources.ts";
import { digitsToInt, fail, hhmm, isFailure, manualProblem, stampDay, strictMm } from "./common.ts";

/** A text longer than this that a pattern would be applied to fails the whole response. */
export const MAX_MATCH_TEXT = 4096;

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Throws an Error whose message contains "extract". */
export function badExtract(engine: string, why: string): Error {
  return new Error(`${engine}: bad extract: ${why}`);
}

/** The keys of `o` must be within `allowed` and include every one of `required`. */
export function checkKeys(
  engine: string,
  where: string,
  o: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> {
  if (!isRecord(o)) throw badExtract(engine, `${where} must be an object`);
  for (const k of Object.keys(o))
    if (!required.includes(k) && !optional.includes(k))
      throw badExtract(engine, `${where} has an unknown key ${JSON.stringify(k)}`);
  for (const k of required)
    if (!(k in o)) throw badExtract(engine, `${where} lacks ${JSON.stringify(k)}`);
  return o;
}

// ---------------------------------------------------------------- patterns

/** Thrown when a text a pattern would be applied to is too long: the whole response fails (schema). */
export class LimitError extends Error {}

const isDigit = (c: string): boolean => c >= "0" && c <= "9";
function allDigits(s: string): boolean {
  for (let k = 0; k < s.length; k++) if (!isDigit(s.charAt(k))) return false;
  return true;
}

// a sample of characters standing for "the alphabet" when two atoms are compared for overlap
const UNIVERSE: readonly string[] = [
  ...Array.from({ length: 128 }, (_, k) => String.fromCharCode(k)),
  ...[0xa0, 0x2003, 0x200b, 0x3000, 0x4e2d, 0xff11].map((k) => String.fromCharCode(k)),
  String.fromCodePoint(0x1f600),
];

interface Quantified {
  kind: "q";
  set: boolean[]; // membership over UNIVERSE
  min: number;
  unbounded: boolean;
}
type Item = Quantified | { kind: "barrier" };

function atomSet(atom: string): boolean[] {
  try {
    const re = new RegExp(`^(?:${atom})$`, "u");
    return UNIVERSE.map((c) => re.test(c));
  } catch {
    return UNIVERSE.map(() => true); // unknown: assume it can match anything
  }
}

/** The quantifier at `p[i]`: [min, unbounded, length], or null. */
function readQuantifier(p: string, i: number): [number, boolean, number] | null {
  const c = p.charAt(i);
  let min: number;
  let unb: boolean;
  let len: number;
  if (c === "*") [min, unb, len] = [0, true, 1];
  else if (c === "+") [min, unb, len] = [1, true, 1];
  else if (c === "?") [min, unb, len] = [0, false, 1];
  else if (c === "{" && isDigit(p.charAt(i + 1))) {
    const close = p.indexOf("}", i);
    if (close < 0) return null;
    const body = p.slice(i + 1, close);
    const comma = body.indexOf(",");
    const lo = comma < 0 ? body : body.slice(0, comma);
    if (lo === "" || !allDigits(lo)) return null;
    min = digitsToInt(lo);
    unb = comma >= 0 && body.slice(comma + 1) === "";
    len = close - i + 1;
  } else return null;
  if (p.charAt(i + len) === "?") len++; // lazy
  return [min, unb, len];
}

/**
 * Why a pattern is refused, or null: a top-level `|`, a back-reference, look-around, a quantified group
 * that itself holds a quantifier (`?` `*` `+` `{m,n}` all count) or an alternation, and two adjacent
 * quantified atoms (an atom that can match empty does not separate them) of which one is unbounded and
 * whose character sets can overlap. Atoms are compared over a sample alphabet; a quantified group is
 * opaque (it separates nothing when it can be empty, and is a barrier otherwise).
 */
function patternProblem(p: string): string | null {
  interface Frame {
    quant: boolean;
    alt: boolean;
    start: number; // items.length when the group opened
  }
  const items: Item[] = [];
  const stack: Frame[] = [];
  let top: Frame = { quant: false, alt: false, start: 0 };
  let i = 0;
  const atom = (text: string, next: number): void => {
    const q = readQuantifier(p, next);
    if (q === null) {
      items.push({ kind: "barrier" });
      i = next;
      return;
    }
    top.quant = true;
    items.push({ kind: "q", set: atomSet(text), min: q[0], unbounded: q[1] });
    i = next + q[2];
  };
  while (i < p.length) {
    const c = p.charAt(i);
    if (c === "\\") {
      const n = p.charAt(i + 1);
      if ((n >= "1" && n <= "9") || n === "k") return "back-reference";
      let end = i + 2;
      if ((n === "p" || n === "P") && p.charAt(end) === "{") {
        const close = p.indexOf("}", end);
        end = close < 0 ? p.length : close + 1;
      } else if (n === "u" && p.charAt(end) === "{") {
        const close = p.indexOf("}", end);
        end = close < 0 ? p.length : close + 1;
      } else if (n === "u") end = i + 6;
      else if (n === "x") end = i + 4;
      else if (n === "c") end = i + 3;
      atom(p.slice(i, end), end);
    } else if (c === "[") {
      let end = i + 1;
      while (end < p.length && p.charAt(end) !== "]") end += p.charAt(end) === "\\" ? 2 : 1;
      end++;
      atom(p.slice(i, end), end);
    } else if (c === "(") {
      if (p.startsWith("(?=", i) || p.startsWith("(?!", i)) return "look-ahead";
      if (p.startsWith("(?<=", i) || p.startsWith("(?<!", i)) return "look-behind";
      stack.push(top);
      top = { quant: false, alt: false, start: items.length };
      if (p.startsWith("(?:", i)) i += 3;
      else if (p.startsWith("(?<", i)) {
        const close = p.indexOf(">", i);
        i = close < 0 ? p.length : close + 1;
      } else i++;
    } else if (c === ")") {
      const inner = top;
      top = stack.pop() ?? { quant: false, alt: false, start: 0 };
      const q = readQuantifier(p, i + 1);
      if (q === null) {
        top.quant = top.quant || inner.quant;
        top.alt = top.alt || inner.alt;
        i++;
      } else {
        if (inner.quant || inner.alt)
          return "a quantified group holding a quantifier or an alternation";
        items.length = inner.start; // the group is opaque
        if (q[0] > 0) items.push({ kind: "barrier" });
        top.quant = true;
        i += 1 + q[2];
      }
    } else if (c === "|") {
      if (stack.length === 0) return "a top-level |";
      top.alt = true;
      items.push({ kind: "barrier" });
      i++;
    } else if (c === "^" || c === "$") {
      i++;
    } else if (c === ".") {
      atom(".", i + 1);
    } else {
      atom(c, i + 1);
    }
  }
  for (let a = 0; a < items.length; a++) {
    const x = items[a];
    if (x === undefined || x.kind !== "q") continue;
    for (let b = a + 1; b < items.length; b++) {
      const y = items[b];
      if (y === undefined || y.kind === "barrier") break;
      if ((x.unbounded || y.unbounded) && x.set.some((v, k) => v && y.set[k] === true))
        return "two adjacent quantifiers that can overlap";
      if (y.min > 0) break;
    }
  }
  return null;
}

const MAX_PATTERN = 1000;

/** `^…$`, exactly one capturing group, `u` flag, nothing risky. Throws an "extract" Error. */
export function compilePattern(engine: string, pattern: unknown, where: string): RegExp {
  if (typeof pattern !== "string" || pattern === "")
    throw badExtract(engine, `${where} must be a non-empty string`);
  if (pattern.length > MAX_PATTERN) throw badExtract(engine, `${where} is too long`);
  let slashes = 0;
  while (pattern.charAt(pattern.length - 2 - slashes) === "\\") slashes++;
  if (!pattern.startsWith("^") || !pattern.endsWith("$") || slashes % 2 === 1)
    throw badExtract(engine, `${where} must be anchored ^...$`);
  let re: RegExp;
  let groups: number;
  try {
    re = new RegExp(pattern, "u");
    groups = (new RegExp(`${pattern}|`, "u").exec("")?.length ?? 1) - 1;
  } catch {
    throw badExtract(engine, `${where} is not a valid regular expression`);
  }
  if (groups !== 1) throw badExtract(engine, `${where} must have exactly one capture group`);
  const risk = patternProblem(pattern);
  if (risk !== null) throw badExtract(engine, `${where} is refused (${risk})`);
  return re;
}

/**
 * The capture of `re` on `text`, or null when it does not match or the group did not take part. A text
 * longer than MAX_MATCH_TEXT throws LimitError (the whole response fails).
 */
export function capture(re: RegExp, text: string): string | null {
  if (text.length > MAX_MATCH_TEXT)
    throw new LimitError("a text to match is longer than 4096 characters");
  const m = re.exec(text);
  return m === null ? null : (m[1] ?? null);
}

// ---------------------------------------------------------------- entry and body checks

/** The §3.9 entry checks of a rolling report (schema). */
export function rollingEntryProblem(src: SourceEntry): ParseResult | null {
  if (src.encoding !== "utf8")
    return fail("schema", `entry encoding is ${src.encoding}, expected utf8`);
  const r = src.report;
  if (r === undefined) return fail("schema", "a rolling report needs a report block");
  if (r.field !== "value") return fail("schema", 'report.field must be "value"');
  if (r.stamp !== "stamp") return fail("schema", 'report.stamp must be "stamp"');
  if (src.day.label !== "end") return fail("schema", "a rolling report needs day.label end");
  if (r.stamp_kind !== "date-only") {
    const w = r.stamp_window;
    const a = w === undefined ? null : hhmm(w[0]);
    const b = w === undefined ? null : hhmm(w[1]);
    if (a === null || b === null || a >= b)
      return fail("schema", "a full stamp needs a valid stamp_window (start before end)");
  }
  return null;
}

/** The entry checks of a series (no stamp, so no report block). */
export function seriesEntryProblem(src: SourceEntry): ParseResult | null {
  if (src.encoding !== "utf8")
    return fail("schema", `entry encoding is ${src.encoding}, expected utf8`);
  if (src.report !== undefined) return fail("schema", "a series entry has no report block");
  return null;
}

/** status, media type, charset, empty body, strict UTF-8 (one leading BOM dropped). */
export function bodyText(
  raw: RawResponse,
  media: readonly string[],
): { text: string } | ParseResult {
  if (raw.status !== 200) return fail("http", `HTTP status ${raw.status}`);
  const ct = raw.headers["content-type"];
  const parts = (ct ?? "").split(";");
  const type = (parts[0] ?? "").trim().toLowerCase();
  if (!media.includes(type)) return fail("schema", `content-type is ${JSON.stringify(ct ?? null)}`);
  for (const param of parts.slice(1)) {
    const eq = param.indexOf("=");
    if (eq >= 0 && param.slice(0, eq).trim().toLowerCase() === "charset") {
      let v = param.slice(eq + 1).trim();
      if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
      if (v.toLowerCase() !== "utf-8") return fail("schema", `charset is ${v}`);
    }
  }
  if (raw.body.length === 0) return fail("empty", "empty body");
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(raw.body) };
  } catch {
    return fail("schema", "body is not UTF-8");
  }
}

// ---------------------------------------------------------------- values

type ValueOut = { mm: number } | { missing: true; reason: "blank" | "not_measured" | "flagged" };

/**
 * The value text rules (§3.3, §3.7): the optional `match`, the entry's markers exactly, then the strict
 * number. A value is never 0 by default (O3).
 */
export function valueFromText(
  src: SourceEntry,
  text: string,
  match: RegExp | null,
): ValueOut | ParseResult {
  let t = text;
  if (match !== null) {
    const c = capture(match, text);
    if (c === null) return fail("format", "value text does not match the pattern");
    t = c;
  }
  const m = src.markers;
  if (m.missing.includes(t)) return { missing: true, reason: t === "" ? "blank" : "not_measured" };
  if (m.not_final.includes(t)) return { missing: true, reason: "flagged" };
  if (m.zero.includes(t) || m.trace.includes(t)) return { mm: 0 };
  const v = strictMm(t, src.units, src.max_daily_mm, src.decimal_comma);
  if (!v.ok) return fail(v.error, `value ${JSON.stringify(t)}: ${v.detail}`);
  return { mm: v.value };
}

// ---------------------------------------------------------------- the rolling report

/** Runs a parse; a LimitError (a text too long for a pattern) fails the whole response (schema). */
export function guarded(run: () => ParseResult): ParseResult {
  try {
    return run();
  } catch (e) {
    if (e instanceof LimitError) return fail("schema", e.message);
    throw e;
  }
}

/** Where a field was found: its text, JSON null, nowhere, more than once, or with the wrong JSON type. */
export type Loc =
  | { kind: "text"; text: string }
  | { kind: "null" }
  | { kind: "none" }
  | { kind: "many" }
  | { kind: "type" };

export interface RollingSpec {
  valueMatch: RegExp | null;
  stampMatch: RegExp | null;
  stampFormat: string;
}

/**
 * value (first), then stamp, then the day mapping through the stamp window (§3.4 item 2). Any failure
 * fails the whole response (O4).
 */
export function rollingResult(
  src: SourceEntry,
  fetchedAtMs: number,
  value: Loc,
  stamp: Loc,
  spec: RollingSpec,
): ParseResult {
  let v: ValueOut | ParseResult;
  switch (value.kind) {
    case "none":
    case "many":
    case "type":
      return fail(
        "schema",
        `the value is ${value.kind === "none" ? "not found" : value.kind === "many" ? "found more than once" : "of the wrong type"}`,
      );
    case "null":
      if (!src.markers.missing.includes("null")) return fail("format", "the value is null");
      v = { missing: true, reason: "not_measured" };
      break;
    case "text":
      v = valueFromText(src, value.text, spec.valueMatch);
      break;
  }
  if (isFailure(v)) return v;

  let stampText: string;
  switch (stamp.kind) {
    case "none":
      return fail("date", "the update stamp is not found");
    case "many":
    case "null":
    case "type":
      return fail("schema", "the update stamp is ambiguous or of the wrong type");
    case "text": {
      const c = spec.stampMatch === null ? stamp.text : capture(spec.stampMatch, stamp.text);
      if (c === null) return fail("date", "the stamp text does not match the pattern");
      stampText = c;
      break;
    }
  }
  const out = stampDay(src, spec.stampFormat, stampText, fetchedAtMs);
  switch (out.kind) {
    case "fail":
      return fail(out.error, out.detail);
    case "intraday":
      return { ok: true, days: [], intraday: true, stamp: stampText };
    case "undated":
      return { ok: true, days: [], undated: true, stamp: stampText };
    case "day": {
      const day: DayValue =
        "mm" in v
          ? { day: out.day, mm: v.mm, final: true, stamp: stampText }
          : { day: out.day, missing: true, reason: v.reason };
      return { ok: true, days: [day], stamp: stampText };
    }
  }
}

// ---------------------------------------------------------------- the module helper

/** The module `parse(raw, entry)`: manual entries, other engines' entries and bad extracts are `schema`. */
export function helperParse(
  engineId: string,
  def: EngineDef,
  raw: RawResponse,
  entry: SourceEntry,
): ParseResult {
  const manual = manualProblem(entry);
  if (manual !== null) return manual;
  if (entry.parser === undefined || entry.parser.engine !== engineId)
    return fail("schema", `entry is not a ${engineId} entry`);
  try {
    return def.create(entry.parser.extract).parse(entry, [raw]);
  } catch (e) {
    return fail("schema", e instanceof Error ? e.message : String(e));
  }
}
