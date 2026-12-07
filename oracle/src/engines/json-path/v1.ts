// `json-path@1` (docs/oracle.md §3.3): a restricted JSONPath (`$.a.b`, `$["a b"]`, `$.a[0]`) over a strict
// RFC 8259 document, optionally embedded in a page (`json_after`). Numbers stay text (no floats); duplicate
// keys, nesting deeper than MAX_JSON_DEPTH and `"isModeled": true` (§3.2 item 4a) are refused. Two shapes:
// a rolling report (one value and its update stamp) and a series (`rows`, one dated value per row).
// Fail closed: any deviation fails the whole response (§3.6, O4). The document is hostile input: strict
// parser, depth and size caps, no eval, no dynamic code.
import type { EngineDef, ParseResult, Parser, RawResponse } from "../../adapter.ts";
import { parserId } from "../../parser-id.ts";
import type { SourceEntry } from "../../sources.ts";
import {
  DaySeq,
  checkStampFormat,
  digitsToInt,
  fail,
  isFailure,
  parseDateText,
} from "../common.ts";
import {
  badExtract,
  bodyText,
  checkKeys,
  compilePattern,
  guarded,
  helperParse,
  isRecord,
  rollingEntryProblem,
  rollingResult,
  seriesEntryProblem,
  valueFromText,
  type Loc,
} from "../resort.ts";

export const ENGINE = "json-path@1" as const;
export const MAX_EMBEDDED_JSON = 1048576 as const; // UTF-16 code units from `{` to its `}` inclusive
export const MAX_JSON_DEPTH = 64 as const;

// ---------------------------------------------------------------- strict JSON

type J =
  | { t: "s"; v: string }
  | { t: "n"; v: string } // the number as written
  | { t: "b"; v: boolean }
  | { t: "z" }
  | { t: "o"; m: Map<string, J> }
  | { t: "a"; a: J[] };

class JsonError extends Error {}

const isDigit = (c: number): boolean => c >= 48 && c <= 57;

function hexValue(c: number): number {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 97 && c <= 102) return c - 87;
  if (c >= 65 && c <= 70) return c - 55;
  return -1;
}

/** A JSON string literal starting at the opening quote of `s[i]`; returns the text and the next index. */
function readString(s: string, start: number): [string, number] {
  let i = start + 1;
  let out = "";
  let from = i;
  for (;;) {
    if (i >= s.length) throw new JsonError("unterminated string");
    const c = s.charCodeAt(i);
    if (c === 34) {
      out += s.slice(from, i);
      return [out, i + 1];
    }
    if (c < 32) throw new JsonError("control character in a string");
    if (c === 92) {
      out += s.slice(from, i);
      const e = s.charAt(i + 1);
      i += 2;
      switch (e) {
        case '"':
        case "\\":
        case "/":
          out += e;
          break;
        case "b":
          out += "\b";
          break;
        case "f":
          out += "\f";
          break;
        case "n":
          out += "\n";
          break;
        case "r":
          out += "\r";
          break;
        case "t":
          out += "\t";
          break;
        case "u": {
          let v = 0;
          for (let k = 0; k < 4; k++) {
            const h = hexValue(s.charCodeAt(i + k));
            if (h < 0) throw new JsonError("bad \\u escape");
            v = v * 16 + h;
          }
          out += String.fromCharCode(v);
          i += 4;
          break;
        }
        default:
          throw new JsonError("bad escape");
      }
      from = i;
    } else i++;
  }
}

const MODELED_KEY = /is_?modeled/i;
const FORECAST_SERVICE =
  /snow-?forecast|snowly|open-?meteo|openweather|weatherapi|visual-?crossing|tomorrow\.io|meteoblue|windy|accuweather|dark-?sky|synoptic|mesowest/i;

/** True for a JSON value that is "on": true, a non-empty string, a non-zero number, an object or array. */
function truthy(v: J): boolean {
  switch (v.t) {
    case "b":
      return v.v;
    case "s":
      return v.v !== "";
    case "n": {
      const e = v.v.search(/[eE]/);
      return /[1-9]/.test(e < 0 ? v.v : v.v.slice(0, e));
    }
    case "o":
    case "a":
      return true;
    case "z":
      return false;
  }
}

/** §3.2 item 4a: a modelled-data flag or a forecast-service provider anywhere refuses the document. */
function modelledProblem(key: string, v: J): string | null {
  if (MODELED_KEY.test(key) && truthy(v)) return `${key} is set (modelled data)`;
  if (key.toLowerCase() === "provider" && v.t === "s" && FORECAST_SERVICE.test(v.v))
    return "provider is a forecast service";
  return null;
}

function parseJson(text: string): J {
  let i = 0;
  const ws = (): void => {
    for (;;) {
      const c = text.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13) i++;
      else return;
    }
  };
  const number = (): J => {
    const start = i;
    if (text.charCodeAt(i) === 45) i++;
    if (text.charCodeAt(i) === 48) i++;
    else if (isDigit(text.charCodeAt(i))) while (isDigit(text.charCodeAt(i))) i++;
    else throw new JsonError("bad number");
    if (text.charCodeAt(i) === 46) {
      i++;
      if (!isDigit(text.charCodeAt(i))) throw new JsonError("bad number");
      while (isDigit(text.charCodeAt(i))) i++;
    }
    const e = text.charCodeAt(i);
    if (e === 101 || e === 69) {
      i++;
      const sg = text.charCodeAt(i);
      if (sg === 43 || sg === 45) i++;
      if (!isDigit(text.charCodeAt(i))) throw new JsonError("bad number");
      while (isDigit(text.charCodeAt(i))) i++;
    }
    return { t: "n", v: text.slice(start, i) };
  };
  const value = (depth: number): J => {
    ws();
    const c = text.charAt(i);
    if (c === '"') {
      const [v, next] = readString(text, i);
      i = next;
      return { t: "s", v };
    }
    if (c === "{") {
      if (depth + 1 > MAX_JSON_DEPTH) throw new JsonError("nesting too deep");
      i++;
      const m = new Map<string, J>();
      ws();
      if (text.charAt(i) === "}") {
        i++;
        return { t: "o", m };
      }
      for (;;) {
        ws();
        if (text.charAt(i) !== '"') throw new JsonError("object key expected");
        const [k, next] = readString(text, i);
        i = next;
        ws();
        if (text.charAt(i) !== ":") throw new JsonError("':' expected");
        i++;
        const v = value(depth + 1);
        if (m.has(k)) throw new JsonError(`duplicate key ${JSON.stringify(k)}`);
        const flagged = modelledProblem(k, v);
        if (flagged !== null) throw new JsonError(flagged);
        m.set(k, v);
        ws();
        const d = text.charAt(i);
        i++;
        if (d === "}") return { t: "o", m };
        if (d !== ",") throw new JsonError("',' or '}' expected");
      }
    }
    if (c === "[") {
      if (depth + 1 > MAX_JSON_DEPTH) throw new JsonError("nesting too deep");
      i++;
      const a: J[] = [];
      ws();
      if (text.charAt(i) === "]") {
        i++;
        return { t: "a", a };
      }
      for (;;) {
        a.push(value(depth + 1));
        ws();
        const d = text.charAt(i);
        i++;
        if (d === "]") return { t: "a", a };
        if (d !== ",") throw new JsonError("',' or ']' expected");
      }
    }
    if (text.startsWith("true", i)) {
      i += 4;
      return { t: "b", v: true };
    }
    if (text.startsWith("false", i)) {
      i += 5;
      return { t: "b", v: false };
    }
    if (text.startsWith("null", i)) {
      i += 4;
      return { t: "z" };
    }
    return number();
  };
  const v = value(0);
  ws();
  if (i !== text.length) throw new JsonError("trailing characters");
  return v;
}

/** The object that starts right after the literal `marker` (found exactly once), as text. */
function embedded(text: string, marker: string): string | ParseResult {
  const first = text.indexOf(marker);
  if (first < 0) return fail("schema", "json_after literal not found");
  if (text.indexOf(marker, first + 1) >= 0) return fail("schema", "json_after literal found twice");
  const start = first + marker.length;
  if (text.charAt(start) !== "{") return fail("schema", "no object right after json_after");
  let depth = 0;
  let inString = false;
  const limit = text.length < start + MAX_EMBEDDED_JSON ? text.length : start + MAX_EMBEDDED_JSON;
  for (let i = start; i < limit; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 92) i++;
      else if (c === 34) inString = false;
    } else if (c === 34) inString = true;
    else if (c === 123) depth++;
    else if (c === 125) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return fail("schema", "embedded object has no end within the size cap");
}

// ---------------------------------------------------------------- paths

type Seg = { key: string } | { index: number };

function parsePath(path: unknown, root: "$" | "@", where: string): Seg[] {
  if (typeof path !== "string" || path.charAt(0) !== root)
    throw badExtract(ENGINE, `${where} must be a string starting with ${root}`);
  const segs: Seg[] = [];
  let i = 1;
  while (i < path.length) {
    const c = path.charAt(i);
    if (c === ".") {
      let j = i + 1;
      const first = path.charAt(j);
      if (!(first === "_" || (first >= "a" && first <= "z") || (first >= "A" && first <= "Z")))
        throw badExtract(ENGINE, `${where}: bad name after '.'`);
      while (j < path.length) {
        const d = path.charAt(j);
        if (d === "_" || (d >= "a" && d <= "z") || (d >= "A" && d <= "Z") || (d >= "0" && d <= "9"))
          j++;
        else break;
      }
      segs.push({ key: path.slice(i + 1, j) });
      i = j;
    } else if (c === "[") {
      if (path.charAt(i + 1) === '"') {
        let r: [string, number];
        try {
          r = readString(path, i + 1);
        } catch {
          throw badExtract(ENGINE, `${where}: bad string in brackets`);
        }
        if (path.charAt(r[1]) !== "]") throw badExtract(ENGINE, `${where}: ']' expected`);
        segs.push({ key: r[0] });
        i = r[1] + 1;
      } else {
        let j = i + 1;
        while (j < path.length && path.charAt(j) >= "0" && path.charAt(j) <= "9") j++;
        const digits = path.slice(i + 1, j);
        if (
          digits === "" ||
          digits.length > 9 ||
          (digits.length > 1 && digits.startsWith("0")) ||
          path.charAt(j) !== "]"
        )
          throw badExtract(ENGINE, `${where}: bad index`);
        segs.push({ index: digitsToInt(digits) });
        i = j + 1;
      }
    } else throw badExtract(ENGINE, `${where}: unexpected ${JSON.stringify(c)}`);
  }
  if (segs.length === 0) throw badExtract(ENGINE, `${where} needs at least one segment`);
  return segs;
}

function get(j: J, segs: readonly Seg[]): J | undefined {
  let cur: J | undefined = j;
  for (const s of segs) {
    if (cur === undefined) return undefined;
    if ("key" in s) cur = cur.t === "o" ? cur.m.get(s.key) : undefined;
    else cur = cur.t === "a" ? cur.a[s.index] : undefined;
  }
  return cur;
}

// ---------------------------------------------------------------- the extract

interface Field {
  segs: Seg[];
  type: "string" | "number";
  match: RegExp | null;
}
interface Rolling {
  kind: "rolling";
  value: Field;
  stampSegs: Seg[];
  stampFormat: string;
  stampMatch: RegExp | null;
  unit: { segs: Seg[]; equals: string } | null;
  anchors: { segs: Seg[]; equals: string }[];
  after: string | null;
}
interface Series {
  kind: "series";
  rows: Seg[];
  daySegs: Seg[];
  dayFormat: string;
  value: Field;
  anchors: { segs: Seg[]; equals: string }[];
  after: string | null;
}

function field(x: unknown, where: string, root: "$" | "@"): Field {
  const o = checkKeys(ENGINE, where, x, ["path", "type"], ["match"]);
  const type = o["type"];
  if (type !== "string" && type !== "number") throw badExtract(ENGINE, `${where}.type`);
  if ("match" in o && type !== "string")
    throw badExtract(ENGINE, `${where}.match needs type string`);
  return {
    segs: parsePath(o["path"], root, `${where}.path`),
    type,
    match: "match" in o ? compilePattern(ENGINE, o["match"], `${where}.match`) : null,
  };
}

function common(x: Record<string, unknown>): {
  anchors: { segs: Seg[]; equals: string }[];
  after: string | null;
} {
  const anchors: { segs: Seg[]; equals: string }[] = [];
  if ("anchors" in x) {
    const a = x["anchors"];
    if (!isRecord(a) || Object.keys(a).length === 0)
      throw badExtract(ENGINE, "anchors must be a non-empty object");
    for (const [p, v] of Object.entries(a)) {
      if (typeof v !== "string") throw badExtract(ENGINE, "an anchor value must be a string");
      anchors.push({ segs: parsePath(p, "$", `anchor ${p}`), equals: v });
    }
  }
  let after: string | null = null;
  if ("json_after" in x) {
    const a = x["json_after"];
    if (typeof a !== "string" || a === "")
      throw badExtract(ENGINE, "json_after must be a non-empty string");
    after = a;
  }
  return { anchors, after };
}

function compile(extract: Record<string, unknown>): Rolling | Series {
  if ("rows" in extract) {
    const x = checkKeys(
      ENGINE,
      "extract",
      extract,
      ["rows", "day", "value"],
      ["anchors", "json_after"],
    );
    const day = checkKeys(ENGINE, "extract.day", x["day"], ["path", "format"]);
    const format = day["format"];
    if (typeof format !== "string") throw badExtract(ENGINE, "day.format must be a string");
    try {
      checkStampFormat(format, { dateOnly: true });
    } catch (e) {
      throw badExtract(ENGINE, e instanceof Error ? e.message : "day format");
    }
    return {
      kind: "series",
      rows: parsePath(x["rows"], "$", "rows"),
      daySegs: parsePath(day["path"], "@", "day.path"),
      dayFormat: format,
      value: field(x["value"], "extract.value", "@"),
      ...common(x),
    };
  }
  const x = checkKeys(
    ENGINE,
    "extract",
    extract,
    ["value", "stamp"],
    ["unit", "anchors", "json_after"],
  );
  const stamp = checkKeys(ENGINE, "extract.stamp", x["stamp"], ["path", "format"], ["match"]);
  const format = stamp["format"];
  if (typeof format !== "string") throw badExtract(ENGINE, "stamp.format must be a string");
  try {
    checkStampFormat(format);
  } catch {
    try {
      checkStampFormat(format, { dateOnly: true });
    } catch (e) {
      throw badExtract(ENGINE, e instanceof Error ? e.message : "stamp format");
    }
  }
  let unit: Rolling["unit"] = null;
  if ("unit" in x) {
    const u = checkKeys(ENGINE, "extract.unit", x["unit"], ["path", "equals"]);
    if (typeof u["equals"] !== "string" || u["equals"] === "")
      throw badExtract(ENGINE, "unit.equals must be a non-empty string");
    unit = { segs: parsePath(u["path"], "$", "unit.path"), equals: u["equals"] };
  }
  const shared = common(x);
  return {
    kind: "rolling",
    value: field(x["value"], "extract.value", "$"),
    stampSegs: parsePath(stamp["path"], "$", "stamp.path"),
    stampFormat: format,
    stampMatch: "match" in stamp ? compilePattern(ENGINE, stamp["match"], "stamp.match") : null,
    unit,
    ...shared,
  };
}

// ---------------------------------------------------------------- parsing a response

function loc(j: J | undefined, type: "string" | "number"): Loc {
  if (j === undefined) return { kind: "none" };
  if (j.t === "z") return { kind: "null" };
  if (type === "string" && j.t === "s") return { kind: "text", text: j.v };
  if (type === "number" && j.t === "n") return { kind: "text", text: j.v };
  return { kind: "type" };
}

function parseWith(c: Rolling | Series, src: SourceEntry, responses: RawResponse[]): ParseResult {
  const raw = responses[0];
  if (responses.length !== 1 || raw === undefined)
    return fail("format", `expected exactly 1 response, got ${responses.length}`);
  const bad = c.kind === "rolling" ? rollingEntryProblem(src) : seriesEntryProblem(src);
  if (bad !== null) return bad;
  const body = bodyText(raw, [c.after === null ? "application/json" : "text/html"]);
  if ("ok" in body) return body;

  let jsonText = body.text;
  if (c.after !== null) {
    const e = embedded(body.text, c.after);
    if (typeof e !== "string") return e;
    jsonText = e;
  }
  let doc: J;
  try {
    doc = parseJson(jsonText);
  } catch (e) {
    return fail("schema", `not strict JSON: ${e instanceof Error ? e.message : String(e)}`);
  }

  for (const a of c.anchors) {
    const v = get(doc, a.segs);
    if (v === undefined || v.t !== "s" || v.v !== a.equals)
      return fail("schema", "an anchor is missing or differs");
  }

  if (c.kind === "rolling") {
    if (c.unit !== null) {
      const u = get(doc, c.unit.segs);
      if (u === undefined || u.t !== "s") return fail("schema", "the unit label is not found");
      if (u.v !== c.unit.equals) return fail("units", `unit label is ${JSON.stringify(u.v)}`);
    }
    const stamp = get(doc, c.stampSegs);
    return rollingResult(
      src,
      raw.fetched_at_ms,
      loc(get(doc, c.value.segs), c.value.type),
      stamp === undefined
        ? { kind: "none" }
        : stamp.t === "s"
          ? { kind: "text", text: stamp.v }
          : { kind: "type" },
      { valueMatch: c.value.match, stampMatch: c.stampMatch, stampFormat: c.stampFormat },
    );
  }

  // series
  const rows = get(doc, c.rows);
  if (rows === undefined || rows.t !== "a") return fail("schema", "rows is not an array");
  if (rows.a.length === 0) return fail("empty", "rows is empty");
  const seq = new DaySeq();
  for (let i = 0; i < rows.a.length; i++) {
    const row = rows.a[i];
    if (row === undefined || row.t !== "o") return fail("schema", `row ${i} is not an object`);
    const d = get(row, c.daySegs);
    if (d === undefined || d.t !== "s") return fail("schema", `row ${i}: no day string`);
    const date = parseDateText(c.dayFormat, d.v);
    if (date === null) return fail("date", `row ${i}: day ${JSON.stringify(d.v)} is not a date`);
    const l = loc(get(row, c.value.segs), c.value.type);
    let v: ReturnType<typeof valueFromText>;
    switch (l.kind) {
      case "text":
        v = valueFromText(src, l.text, c.value.match);
        break;
      case "null":
        if (!src.markers.missing.includes("null")) return fail("format", `row ${i}: value is null`);
        v = { missing: true, reason: "not_measured" };
        break;
      default:
        return fail(
          "schema",
          `row ${i}: value ${l.kind === "none" ? "not found" : "has the wrong type"}`,
        );
    }
    if (isFailure(v)) return v;
    const err = seq.push(date, "mm" in v ? { mm: v.mm, final: true } : v);
    if (err !== null) return fail("date", `row ${i}: ${err}`);
  }
  return { ok: true, days: seq.days };
}

export const engine: EngineDef = {
  engine: ENGINE,
  create(extract: Record<string, unknown>): Parser {
    if (!isRecord(extract)) throw badExtract(ENGINE, "must be an object");
    const c = compile(extract);
    return {
      id: parserId(ENGINE, extract),
      requests: (src) => [{ url: src.endpoint }],
      parse: (src, responses) => guarded(() => parseWith(c, src, responses)),
    };
  },
};

/** The module helper; a manual entry has no reader (O23). */
export function parse(raw: RawResponse, entry: SourceEntry): ParseResult {
  return helperParse(ENGINE, engine, raw, entry);
}

// ---------------------------------------------------------------- station metadata (docs/oracle.md §21.12a item 9)

export interface MetaFields {
  name: string;
  lat: string; // numbers stay text; the caller range-checks them
  lon: string;
  elevation_m: string;
}

/**
 * Validates a station-format `metadata.extract` (name, lat, lon, elevation_m as `{path, type}` fields, optional
 * `anchors` and `json_after`) and returns its reader: `(text, id)` gives the four fields, or a reason text. An
 * anchor value `{id}` is compared with `id`. Throws an "extract" Error on a bad spec. Pure.
 */
export function metadataReader(
  extract: Record<string, unknown>,
): (text: string, id: string) => MetaFields | string {
  const x = checkKeys(
    ENGINE,
    "metadata.extract",
    extract,
    ["name", "lat", "lon", "elevation_m"],
    ["anchors", "json_after"],
  );
  const fields = {
    name: field(x["name"], "metadata.extract.name", "$"),
    lat: field(x["lat"], "metadata.extract.lat", "$"),
    lon: field(x["lon"], "metadata.extract.lon", "$"),
    elevation_m: field(x["elevation_m"], "metadata.extract.elevation_m", "$"),
  };
  if (fields.name.type !== "string") throw badExtract(ENGINE, "metadata name must be type string");
  for (const k of ["lat", "lon", "elevation_m"] as const)
    if (fields[k].type !== "number") throw badExtract(ENGINE, `metadata ${k} must be type number`);
  const shared = common(x);
  return (text, id) => {
    let jsonText = text;
    if (shared.after !== null) {
      const e = embedded(text, shared.after);
      if (typeof e !== "string") return "the embedded document was not found";
      jsonText = e;
    }
    let doc: J;
    try {
      doc = parseJson(jsonText);
    } catch (e) {
      return `not strict JSON: ${e instanceof Error ? e.message : String(e)}`;
    }
    for (const a of shared.anchors) {
      const v = get(doc, a.segs);
      const want = a.equals === "{id}" ? id : a.equals;
      if (v === undefined || v.t !== "s" || v.v !== want) return "an anchor is missing or differs";
    }
    const out: Record<string, string> = {};
    for (const [k, f] of Object.entries(fields)) {
      const l = loc(get(doc, f.segs), f.type);
      if (l.kind !== "text") return `${k} is ${l.kind === "none" ? "not found" : "not usable"}`;
      out[k] = l.text;
    }
    return out as unknown as MetaFields;
  };
}
