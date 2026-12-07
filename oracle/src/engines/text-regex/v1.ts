// `text-regex@1` (docs/oracle.md §3.3 v0.9): a plain-text report (the Powdr agent-friendly feeds). The value
// and the update stamp are each found by one anchored per-line pattern with exactly one capture group; a
// pattern must match exactly one line. Anchors are exact lines that must be present. Fail closed: any
// deviation fails the whole response (§3.6, O4). The patterns are our own config, linear and anchored.
import type { EngineDef, ParseResult, Parser, RawResponse } from "../../adapter.ts";
import { parserId } from "../../parser-id.ts";
import type { SourceEntry } from "../../sources.ts";
import { checkStampFormat, fail } from "../common.ts";
import {
  bodyText,
  capture,
  checkKeys,
  badExtract,
  compilePattern,
  guarded,
  helperParse,
  MAX_MATCH_TEXT,
  isRecord,
  rollingEntryProblem,
  rollingResult,
  type Loc,
} from "../resort.ts";

export const ENGINE = "text-regex@1" as const;

interface Compiled {
  value: RegExp;
  stamp: RegExp;
  format: string;
  anchors: string[];
}

function compile(extract: Record<string, unknown>): Compiled {
  const x = checkKeys(ENGINE, "extract", extract, ["value", "stamp"], ["anchors"]);
  const value = checkKeys(ENGINE, "extract.value", x["value"], ["pattern"]);
  const stamp = checkKeys(ENGINE, "extract.stamp", x["stamp"], ["pattern", "format"]);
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
  let anchors: string[] = [];
  if ("anchors" in x) {
    const a = x["anchors"];
    if (
      !Array.isArray(a) ||
      a.length === 0 ||
      !a.every((s) => typeof s === "string" && s !== "" && !s.includes("\n") && !s.includes("\r"))
    )
      throw badExtract(ENGINE, "anchors must be a non-empty list of non-empty single lines");
    anchors = a as string[];
  }
  return {
    value: compilePattern(ENGINE, value["pattern"], "value.pattern"),
    stamp: compilePattern(ENGINE, stamp["pattern"], "stamp.pattern"),
    format,
    anchors,
  };
}

/** The text of the one line a pattern matches. */
function find(lines: string[], re: RegExp): Loc {
  let found: string | null = null;
  for (const line of lines) {
    const c = capture(re, line);
    if (c === null) continue;
    if (found !== null) return { kind: "many" };
    found = c;
  }
  return found === null ? { kind: "none" } : { kind: "text", text: found };
}

function parseWith(c: Compiled, src: SourceEntry, responses: RawResponse[]): ParseResult {
  const raw = responses[0];
  if (responses.length !== 1 || raw === undefined)
    return fail("format", `expected exactly 1 response, got ${responses.length}`);
  const bad = rollingEntryProblem(src);
  if (bad !== null) return bad;
  const body = bodyText(raw, ["text/plain"]);
  if ("ok" in body) return body;

  // lines: LF, one CR before an LF is dropped, any other CR is an error
  const parts = body.text.split("\n");
  const finalLf = parts[parts.length - 1] === "";
  if (finalLf) parts.pop();
  const lines = parts.map((l, i) =>
    (i < parts.length - 1 || finalLf) && l.endsWith("\r") ? l.slice(0, -1) : l,
  );
  if (lines.some((l) => l.length > MAX_MATCH_TEXT))
    return fail("schema", "a line is longer than 4096 characters");
  if (lines.some((l) => l.includes("\r"))) return fail("format", "a CR that is not part of a CRLF");

  for (const a of c.anchors)
    if (lines.filter((l) => l === a).length !== 1)
      return fail("schema", `anchor line ${JSON.stringify(a)} is not present exactly once`);

  return rollingResult(src, raw.fetched_at_ms, find(lines, c.value), find(lines, c.stamp), {
    valueMatch: null,
    stampMatch: null,
    stampFormat: c.format,
  });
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
