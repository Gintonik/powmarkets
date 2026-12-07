// Reader adapter types and the engine registry (docs/oracle.md §3.3, §9 parser_drift, O4, O23).
import { engine as acisStndata } from "./engines/acis-stndata/v1.ts";
import { engine as geosphereKlima } from "./engines/geosphere-klima/v1.ts";
import { engine as htmlFields } from "./engines/html-fields/v1.ts";
import { engine as jmaEtrn } from "./engines/jma-etrn/v1.ts";
import { engine as jsonPath } from "./engines/json-path/v1.ts";
import { engine as meteofranceQuot } from "./engines/meteofrance-quot/v1.ts";
import { engine as meteoswissNime } from "./engines/meteoswiss-nime/v1.ts";
import { engines as depthEngines } from "./engines/depth/v1.ts";
import { engine as textRegex } from "./engines/text-regex/v1.ts";
import { parserId } from "./parser-id.ts";
import type { Engine, SourceEntry } from "./sources.ts";

export { parserId };

export interface FetchRequest {
  url: string;
  accept?: string;
} // GET only, HTTPS only

export interface RawResponse {
  url: string;
  final_url: string;
  status: number;
  headers: Record<string, string>; // lower-cased; only content-type, content-length, date, last-modified, etag
  body: Uint8Array;
  body_sha256: string;
  fetched_at_ms: number;
}

export type DayValue =
  | { day: string; mm: number; final: boolean; stamp?: string }
  | { day: string; missing: true; reason: "blank" | "not_measured" | "absent" | "flagged" };

export type ParseErrorKind = "schema" | "units" | "range" | "format" | "date" | "empty" | "http";

/**
 * What one fetch round of a depth station gave (docs/oracle.md §20.14.2): the snapshot `depth-snapshots.ts` builds
 * from the round's files. `rows` are the valid readings the reader made (whole mm, ascending, none after
 * `capture_ms`); the range rule is applied later by `anchorValue`. `times` are every row time kept.
 */
export interface DepthRound {
  capture_ms: number;
  stamp: string; // YYYYMMDDTHHMMSSZ of capture_ms
  files: string[]; // file names inside the snapshot (SNOTEL snotel.csv, JMA <YYYYMMDD_HH>.json, SWOB <YYYYMMDD>_<HH>.xml)
  rows: [number, number][]; // [at_ms, mm]
  times: number[];
  /** Avalanche Canada only (§20.30): the row times without a snowHeight key; absent otherwise. */
  keyless?: number[];
  dropped: number;
}

export type ParseResult =
  | {
      ok: true;
      days: DayValue[];
      undated?: true;
      intraday?: true;
      stamp?: string;
      /** Depth engines only; `days` is then always empty so no HN pin can come from a depth body. */
      depth?: DepthRound;
    }
  | { ok: false; error: ParseErrorKind; detail: string };

export interface Parser {
  readonly id: string; // "<engine>#<first 12 hex of sha256(canonical JSON of extract)>"
  /** `slotMs` (depth engines, required there): the slot the round is for; every URL derives from it. */
  requests(src: SourceEntry, from: string, to: string, slotMs?: number): FetchRequest[]; // deterministic
  parse(src: SourceEntry, responses: RawResponse[]): ParseResult; // PURE
}

export interface EngineDef {
  readonly engine: Engine;
  create(extract: Record<string, unknown>): Parser; // throws Error (message contains "extract") on a bad spec
}

export const ENGINES: ReadonlyMap<string, EngineDef> = new Map<string, EngineDef>([
  [meteoswissNime.engine, meteoswissNime],
  [geosphereKlima.engine, geosphereKlima],
  [meteofranceQuot.engine, meteofranceQuot],
  [jmaEtrn.engine, jmaEtrn],
  [acisStndata.engine, acisStndata],
  [jsonPath.engine, jsonPath],
  [htmlFields.engine, htmlFields],
  [textRegex.engine, textRegex],
  ...depthEngines,
]);

/** The parser of an automatic entry; null for a manual one (O23: no reader, so no fetch or pin). */
export function parserFor(src: SourceEntry): Parser | null {
  if (src.settlement === "manual") return null;
  if (src.parser === undefined) throw new Error(`source ${src.id}: automatic entry has no parser`);
  const def = ENGINES.get(src.parser.engine);
  if (def === undefined) throw new Error(`engine ${src.parser.engine} is not registered`);
  return def.create(src.parser.extract);
}

/** O4, §9: a parse failure other than http means the layout changed. */
export function isParserDrift(r: ParseResult): boolean {
  return !r.ok && r.error !== "http";
}
