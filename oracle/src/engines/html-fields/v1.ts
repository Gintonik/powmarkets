// `html-fields@1` (docs/oracle.md §3.3): a small deterministic HTML reader and a structured selector subset
// ({tag, attrs, text, has} steps, `sibling`, `attr`). No script is run or even parsed: `script` and `style`
// contents are raw text that is neither markup nor text. The reader never fails on markup (no implied end
// tags beyond "an end tag closes the nearest open element of its name"); the selectors refuse ambiguity:
// every step must match exactly one element. The page is hostile input: size, depth and work are capped.
import type { EngineDef, ParseResult, Parser, RawResponse } from "../../adapter.ts";
import { parserId } from "../../parser-id.ts";
import type { SourceEntry } from "../../sources.ts";
import { checkStampFormat, fail } from "../common.ts";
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
  type Loc,
} from "../resort.ts";

export const ENGINE = "html-fields@1" as const;
export const VOID_ELEMENTS: readonly string[] = [
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
];
export const RAW_TEXT_ELEMENTS: readonly string[] = ["script", "style"];
// their content is text, never markup (RCDATA/RAWTEXT in a browser; an inert template here)
const TEXT_ELEMENTS: readonly string[] = ["title", "textarea", "xmp", "noscript", "template"];
const RCDATA_ELEMENTS: readonly string[] = ["title", "textarea"]; // entities are decoded in them

const MAX_DEPTH = 512; // open elements at once
const MAX_ELEMENTS = 100000;
const MAX_WORK = 3000000; // element and text-node visits (text, has, step searches), per response
const MAX_PATH = 8;

// ---------------------------------------------------------------- the reader

interface El {
  tag: string;
  attrs: Map<string, string>;
  content: (string | El)[];
  idx: number; // position in document order (root: -1)
  end: number; // index of its last descendant in document order
  parent: El | null;
}
interface Doc {
  root: El;
  all: El[];
}

class HtmlLimit extends Error {}

const isAsciiLetter = (c: string): boolean => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z");
const isSpace = (c: string): boolean =>
  c === " " || c === "\t" || c === "\n" || c === "\f" || c === "\r";

function asciiLower(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charAt(i);
    out += c >= "A" && c <= "Z" ? String.fromCharCode(s.charCodeAt(i) + 32) : c;
  }
  return out;
}

const NAMED: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: String.fromCharCode(0xa0),
  ndash: String.fromCharCode(0x2013),
  mdash: String.fromCharCode(0x2014),
  lsquo: String.fromCharCode(0x2018),
  rsquo: String.fromCharCode(0x2019),
  ldquo: String.fromCharCode(0x201c),
  rdquo: String.fromCharCode(0x201d),
  hellip: String.fromCharCode(0x2026),
  deg: String.fromCharCode(0xb0),
  times: String.fromCharCode(0xd7),
  middot: String.fromCharCode(0xb7),
};
const REPLACEMENT = String.fromCharCode(0xfffd);
const ENTITY = /&(#[0-9]{1,10}|#[xX][0-9a-fA-F]{1,8}|[a-zA-Z]{2,8});/g;

function codePoint(digits: string, radix: number): string {
  let v = 0;
  for (let i = 0; i < digits.length; i++) {
    const c = digits.charCodeAt(i);
    const d = c <= 57 ? c - 48 : c <= 70 ? c - 55 : c - 87;
    v = v * radix + d;
    if (v > 0x10ffff) return REPLACEMENT;
  }
  if (v === 0 || (v >= 0xd800 && v <= 0xdfff)) return REPLACEMENT;
  return String.fromCodePoint(v);
}

function decode(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(ENTITY, (all: string, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) return codePoint(body.slice(2), 16);
    if (body.startsWith("#")) return codePoint(body.slice(1), 10);
    return Object.hasOwn(NAMED, body) ? (NAMED[body] ?? all) : all;
  });
}

function readDocument(html: string): Doc {
  const root: El = { tag: "#root", attrs: new Map(), content: [], idx: -1, end: -1, parent: null };
  const all: El[] = [];
  const stack: El[] = [root];
  const top = (): El => stack[stack.length - 1] ?? root;
  const addText = (s: string): void => {
    if (s !== "") top().content.push(decode(s));
  };
  const close = (name: string): void => {
    for (let k = stack.length - 1; k >= 1; k--) {
      if (stack[k]?.tag === name) {
        while (stack.length > k) {
          const e = stack.pop();
          if (e !== undefined) e.end = all.length - 1;
        }
        return;
      }
    }
  };
  const n = html.length;
  let i = 0;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      addText(html.slice(i));
      break;
    }
    addText(html.slice(i, lt));
    const next = html.charAt(lt + 1);
    if (html.startsWith("<!--", lt)) {
      // WHATWG: "<!-->" and "<!--->" are whole comments; otherwise "-->" or "--!>" ends it
      if (html.startsWith(">", lt + 4)) i = lt + 5;
      else if (html.startsWith("->", lt + 4)) i = lt + 6;
      else {
        const a = html.indexOf("-->", lt + 4);
        const b = html.indexOf("--!>", lt + 4);
        if (a < 0 && b < 0) i = n;
        else if (b < 0 || (a >= 0 && a < b)) i = a + 3;
        else i = b + 4;
      }
    } else if (next === "!" || next === "?") {
      const e = html.indexOf(">", lt + 2);
      i = e < 0 ? n : e + 1;
    } else if (next === "/") {
      if (!isAsciiLetter(html.charAt(lt + 2))) {
        addText("<");
        i = lt + 1;
        continue;
      }
      let j = lt + 2;
      while (j < n && !isSpace(html.charAt(j)) && html.charAt(j) !== ">" && html.charAt(j) !== "/")
        j++;
      close(asciiLower(html.slice(lt + 2, j)));
      const e = html.indexOf(">", j);
      i = e < 0 ? n : e + 1;
    } else if (isAsciiLetter(next)) {
      let j = lt + 1;
      while (j < n && !isSpace(html.charAt(j)) && html.charAt(j) !== ">" && html.charAt(j) !== "/")
        j++;
      const tag = asciiLower(html.slice(lt + 1, j));
      const attrs = new Map<string, string>();
      let terminated = false;
      while (j < n) {
        while (j < n && isSpace(html.charAt(j))) j++;
        const c = html.charAt(j);
        if (c === ">") {
          j++;
          terminated = true;
          break;
        }
        if (c === "/") {
          j++; // "/>" on any element is ignored, as in a browser
          continue;
        }
        let k = j;
        while (
          k < n &&
          !isSpace(html.charAt(k)) &&
          html.charAt(k) !== "=" &&
          html.charAt(k) !== ">" &&
          html.charAt(k) !== "/"
        )
          k++;
        if (k === j) {
          j++; // a stray "=" or similar: skip it
          continue;
        }
        const name = asciiLower(html.slice(j, k));
        j = k;
        while (j < n && isSpace(html.charAt(j))) j++;
        let value = "";
        if (html.charAt(j) === "=") {
          j++;
          while (j < n && isSpace(html.charAt(j))) j++;
          const q = html.charAt(j);
          if (q === '"' || q === "'") {
            const e = html.indexOf(q, j + 1);
            if (e < 0) {
              value = html.slice(j + 1);
              j = n;
            } else {
              value = html.slice(j + 1, e);
              j = e + 1;
            }
          } else {
            let e = j;
            while (e < n && !isSpace(html.charAt(e)) && html.charAt(e) !== ">") e++;
            value = html.slice(j, e);
            j = e;
          }
        }
        if (!attrs.has(name)) attrs.set(name, decode(value));
      }
      i = j;
      if (!terminated) break; // an unterminated tag at the end: nothing more to read
      if (all.length >= MAX_ELEMENTS) throw new HtmlLimit("too many elements");
      const parent = top();
      const el: El = { tag, attrs, content: [], idx: all.length, end: all.length, parent };
      all.push(el);
      parent.content.push(el);
      if (VOID_ELEMENTS.includes(tag)) continue;
      if (RAW_TEXT_ELEMENTS.includes(tag) || TEXT_ELEMENTS.includes(tag)) {
        // the content is text up to the matching end tag: never markup; script and style are not even text
        const contentStart = i;
        let k = i;
        let contentEnd = n;
        for (;;) {
          const e = html.indexOf("</", k);
          if (e < 0) {
            i = n;
            break;
          }
          const after = html.charAt(e + 2 + tag.length);
          if (
            asciiLower(html.slice(e + 2, e + 2 + tag.length)) === tag &&
            (after === ">" || after === "/" || isSpace(after) || after === "")
          ) {
            contentEnd = e;
            const gt = html.indexOf(">", e);
            i = gt < 0 ? n : gt + 1;
            break;
          }
          k = e + 2;
        }
        if (TEXT_ELEMENTS.includes(tag)) {
          const raw = html.slice(contentStart, contentEnd);
          if (raw !== "") el.content.push(RCDATA_ELEMENTS.includes(tag) ? decode(raw) : raw);
        }
        continue;
      }
      if (stack.length >= MAX_DEPTH) throw new HtmlLimit("nesting too deep");
      stack.push(el);
    } else {
      addText("<");
      i = lt + 1;
    }
  }
  while (stack.length > 1) {
    const e = stack.pop();
    if (e !== undefined) e.end = all.length - 1;
  }
  return { root, all };
}

// ---------------------------------------------------------------- text and selectors

interface Step {
  tag: string;
  attrs?: Record<string, string>;
  text?: string;
  has?: Step;
}
interface Sibling extends Step {
  dir: "next" | "prev";
}
interface Field {
  path: Step[];
  sibling: Sibling | null;
  attr: string | null;
  match: RegExp | null;
}

class Reader {
  private work = 0;
  private readonly memo = new Map<El, string>();
  readonly doc: Doc;
  constructor(doc: Doc) {
    this.doc = doc;
  }

  /** Charges `n` visits to the one work budget of this parse. */
  private charge(n: number): void {
    this.work += n;
    if (this.work > MAX_WORK) throw new HtmlLimit("too much work for this page");
  }

  /**
   * The decoded descendant text: `<br>` is one space, ASCII whitespace runs collapse, ends trimmed.
   * Computed at most once per element; every visited node is charged.
   */
  text(el: El): string {
    const cached = this.memo.get(el);
    if (cached !== undefined) return cached;
    const parts: string[] = [];
    const st: { e: El; i: number }[] = [{ e: el, i: 0 }];
    while (st.length > 0) {
      const f = st[st.length - 1];
      if (f === undefined) break;
      if (f.i >= f.e.content.length) {
        st.pop();
        continue;
      }
      const c = f.e.content[f.i];
      f.i++;
      if (c === undefined) continue;
      if (typeof c === "string") {
        this.charge(1 + (c.length >> 4));
        parts.push(c);
      } else {
        this.charge(1);
        if (c.tag === "br") parts.push(" ");
        else st.push({ e: c, i: 0 });
      }
    }
    const raw = parts.join("");
    let out = "";
    let pendingSpace = false;
    for (let k = 0; k < raw.length; k++) {
      const ch = raw.charAt(k);
      if (isSpace(ch)) pendingSpace = out !== "";
      else {
        if (pendingSpace) out += " ";
        pendingSpace = false;
        out += ch;
      }
    }
    this.memo.set(el, out);
    return out;
  }

  matches(el: El, s: Step): boolean {
    this.charge(1);
    if (el.tag !== s.tag) return false;
    if (s.attrs !== undefined)
      for (const [k, v] of Object.entries(s.attrs)) if (el.attrs.get(k) !== v) return false;
    if (s.text !== undefined && this.text(el) !== s.text) return false;
    if (s.has !== undefined) {
      let found = false;
      for (let k = el.idx + 1; k <= el.end && !found; k++) {
        const d = this.doc.all[k];
        if (d !== undefined && this.matches(d, s.has)) found = true;
      }
      if (!found) return false;
    }
    return true;
  }

  /** The one element a path selects, or why not. */
  locate(path: readonly Step[]): El | "none" | "many" {
    let lo = 0;
    let hi = this.doc.all.length - 1;
    let cur: El | null = null;
    for (const step of path) {
      let found: El | null = null;
      for (let k = lo; k <= hi; k++) {
        const e = this.doc.all[k];
        if (e === undefined || !this.matches(e, step)) continue;
        if (found !== null) return "many";
        found = e;
      }
      if (found === null) return "none";
      cur = found;
      lo = found.idx + 1;
      hi = found.end;
    }
    return cur ?? "none";
  }

  /**
   * Reads a field. `single`: a value element read as text must hold no child element, only text.
   * More than one qualifying sibling in the direction is ambiguous ("many").
   */
  field(f: Field, single: boolean): Loc {
    let el = this.locate(f.path);
    if (typeof el === "string") return { kind: el };
    if (f.sibling !== null) {
      const sib = f.sibling;
      const list = (el.parent?.content ?? []).filter((c): c is El => typeof c !== "string");
      const step = sib.dir === "next" ? 1 : -1;
      let found: El | null = null;
      for (let k = list.indexOf(el) + step; k >= 0 && k < list.length; k += step) {
        const cand = list[k];
        if (cand === undefined || !this.matches(cand, sib)) continue;
        if (found !== null) return { kind: "many" };
        found = cand;
      }
      if (found === null) return { kind: "none" };
      el = found;
    }
    if (f.attr !== null) {
      const v = el.attrs.get(f.attr);
      return v === undefined ? { kind: "none" } : { kind: "text", text: v };
    }
    if (single && el.content.some((c) => typeof c !== "string")) return { kind: "type" };
    return { kind: "text", text: this.text(el) };
  }
}

// ---------------------------------------------------------------- the extract

const TAG = /^[a-z][a-z0-9-]*$/;
const ATTR = /^[a-z_:][a-z0-9_:.-]*$/;

function step(x: unknown, where: string, allowHas: boolean, dir: boolean): Step | Sibling {
  const o = checkKeys(
    ENGINE,
    where,
    x,
    dir ? ["tag", "dir"] : ["tag"],
    allowHas ? ["attrs", "text", "has"] : ["attrs", "text"],
  );
  const tag = o["tag"];
  if (typeof tag !== "string" || !TAG.test(tag))
    throw badExtract(ENGINE, `${where}.tag must be a lower-case element name`);
  const s: Step = { tag };
  if ("attrs" in o) {
    const a = o["attrs"];
    if (!isRecord(a) || Object.keys(a).length === 0)
      throw badExtract(ENGINE, `${where}.attrs must be a non-empty object`);
    const attrs: Record<string, string> = {};
    for (const [k, v] of Object.entries(a)) {
      if (!ATTR.test(k) || typeof v !== "string")
        throw badExtract(ENGINE, `${where}.attrs: bad attribute ${JSON.stringify(k)}`);
      attrs[k] = v;
    }
    s.attrs = attrs;
  }
  if ("text" in o) {
    if (typeof o["text"] !== "string" || o["text"] === "")
      throw badExtract(ENGINE, `${where}.text must be a non-empty string`);
    s.text = o["text"];
  }
  if ("has" in o) s.has = step(o["has"], `${where}.has`, false, false);
  if (!dir) return s;
  if (o["dir"] !== "next" && o["dir"] !== "prev")
    throw badExtract(ENGINE, `${where}.dir must be next or prev`);
  return { ...s, dir: o["dir"] };
}

function path(x: unknown, where: string): Step[] {
  if (!Array.isArray(x) || x.length < 1 || x.length > MAX_PATH)
    throw badExtract(ENGINE, `${where} must be a list of 1 to ${MAX_PATH} steps`);
  return x.map((s, i) => step(s, `${where}[${i}]`, true, false));
}

function field(x: unknown, where: string, withFormat: boolean): Field & { format: string } {
  const o = checkKeys(ENGINE, where, x, withFormat ? ["path", "format"] : ["path"], [
    "sibling",
    "attr",
    "match",
  ]);
  let attr: string | null = null;
  if ("attr" in o) {
    if (typeof o["attr"] !== "string" || !ATTR.test(o["attr"]))
      throw badExtract(ENGINE, `${where}.attr must be a lower-case attribute name`);
    attr = o["attr"];
  }
  return {
    path: path(o["path"], `${where}.path`),
    sibling:
      "sibling" in o ? (step(o["sibling"], `${where}.sibling`, true, true) as Sibling) : null,
    attr,
    match: "match" in o ? compilePattern(ENGINE, o["match"], `${where}.match`) : null,
    format: withFormat && typeof o["format"] === "string" ? o["format"] : "",
  };
}

interface Compiled {
  value: Field;
  stamp: Field & { format: string };
  anchors: Step[][];
}

function compile(extract: Record<string, unknown>): Compiled {
  const x = checkKeys(ENGINE, "extract", extract, ["value", "stamp"], ["anchors"]);
  const value = field(x["value"], "extract.value", false);
  const stamp = field(x["stamp"], "extract.stamp", true);
  try {
    checkStampFormat(stamp.format);
  } catch {
    try {
      checkStampFormat(stamp.format, { dateOnly: true });
    } catch (e) {
      throw badExtract(ENGINE, e instanceof Error ? e.message : "stamp format");
    }
  }
  let anchors: Step[][] = [];
  if ("anchors" in x) {
    const a = x["anchors"];
    if (!Array.isArray(a) || a.length === 0)
      throw badExtract(ENGINE, "anchors must be a non-empty list of paths");
    anchors = a.map((p, i) => path(p, `anchors[${i}]`));
  }
  return { value, stamp, anchors };
}

function parseWith(c: Compiled, src: SourceEntry, responses: RawResponse[]): ParseResult {
  const raw = responses[0];
  if (responses.length !== 1 || raw === undefined)
    return fail("format", `expected exactly 1 response, got ${responses.length}`);
  const bad = rollingEntryProblem(src);
  if (bad !== null) return bad;
  const body = bodyText(raw, ["text/html"]);
  if ("ok" in body) return body;
  try {
    const reader = new Reader(readDocument(body.text));
    for (const a of c.anchors) {
      const e = reader.locate(a);
      if (typeof e === "string")
        return fail("schema", `an anchor is ${e === "none" ? "absent" : "ambiguous"}`);
    }
    return rollingResult(
      src,
      raw.fetched_at_ms,
      reader.field(c.value, true),
      reader.field(c.stamp, false),
      {
        valueMatch: c.value.match,
        stampMatch: c.stamp.match,
        stampFormat: c.stamp.format,
      },
    );
  } catch (e) {
    if (e instanceof HtmlLimit) return fail("schema", `page refused: ${e.message}`);
    throw e;
  }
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
