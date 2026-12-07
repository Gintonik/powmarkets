// Shared inputs for the R2b reader tests (TEST-CONTRACT.md "Milestone R2b"; docs/oracle.md §3.3, §3.4, §3.9,
// §11.1, §12): the test-only automatic resort entries of test/fixtures/sources/resorts/sources.r2b.yaml (loaded
// with the real loader, so the §3.9 report.field / report.stamp rules apply), the recorded snapshots as
// RawResponses, a synthetic resort entry for the conformance battery, and drift helpers that edit real bytes.
// The live oracle/sources.yaml is never read here.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RawResponse } from "../../src/adapter.ts";
import { parseSourcesText, type Engine, type SourceEntry } from "../../src/sources.ts";
import { sha256hex } from "./readers.ts";

export const RESORT_FIXTURES = fileURLToPath(
  new URL("../fixtures/sources/resorts/", import.meta.url),
);
export const R2B_YAML = join(RESORT_FIXTURES, "sources.r2b.yaml");

/** A fresh copy of every test-only R2b entry, by id (the real loader validates them). */
export function resortEntries(): Map<number, SourceEntry> {
  return parseSourcesText(readFileSync(R2B_YAML, "utf8")).entries;
}

/** One test-only entry by key, with optional top-level overrides. */
export function resortEntry(key: string, over: Partial<SourceEntry> = {}): SourceEntry {
  for (const e of resortEntries().values()) if (e.key === key) return { ...e, ...over };
  throw new Error(`no R2b fixture entry ${key}`);
}

/** The entry with its extract replaced (deep copy; the parser block keeps its engine). */
export function withExtract(e: SourceEntry, extract: Record<string, unknown>): SourceEntry {
  return { ...structuredClone(e), parser: { engine: e.parser!.engine, extract } };
}

/** The entry with `report` merged over its own (deep copy). */
export function withReport(e: SourceEntry, report: Partial<NonNullable<SourceEntry["report"]>>) {
  const c = structuredClone(e);
  c.report = { ...c.report, ...report };
  return c;
}

export interface Recorded {
  key: string;
  file: string;
  bytes: Uint8Array;
  raw: RawResponse;
}

/** The recorded snapshots of one resort (ascending file name = ascending fetch time). */
export function recordings(key: string): Recorded[] {
  const dir = join(RESORT_FIXTURES, key);
  return readdirSync(dir)
    .filter((f) => !f.endsWith(".headers.json"))
    .sort()
    .map((file) => {
      const meta = JSON.parse(readFileSync(join(dir, `${file}.headers.json`), "utf8")) as Omit<
        RawResponse,
        "body" | "body_sha256"
      >;
      const bytes = new Uint8Array(readFileSync(join(dir, file)));
      return {
        key,
        file,
        bytes,
        raw: { ...meta, body: bytes, body_sha256: sha256hex(bytes) },
      };
    });
}

/** The single recorded snapshot of a resort (R2b recorded one per resort). */
export function recorded(key: string): Recorded {
  const all = recordings(key);
  if (all.length !== 1) throw new Error(`${key}: expected one recording, found ${all.length}`);
  return all[0]!;
}

/** A copy of `raw` with its body re-encoded from edited UTF-8 text (sha256 recomputed). */
export function edited(raw: RawResponse, edit: (text: string) => string): RawResponse {
  const before = Buffer.from(raw.body).toString("utf8");
  const after = edit(before);
  if (after === before)
    throw new Error("the edit changed nothing (the drift case would be vacuous)");
  const body = new Uint8Array(Buffer.from(after, "utf8"));
  return { ...raw, body, body_sha256: sha256hex(body) };
}

/** Replace exactly one occurrence of `from` (throws when it occurs 0 or ≥ 2 times). */
export function replaceOnce(text: string, from: string, to: string): string {
  const i = text.indexOf(from);
  if (i < 0 || text.indexOf(from, i + 1) >= 0)
    throw new Error(`${JSON.stringify(from)} occurs ${i < 0 ? 0 : "more than one"} times`);
  return text.slice(0, i) + to + text.slice(i + from.length);
}

export const HOUR = 3_600_000;
export const MINUTE = 60_000;

/** `raw` fetched `ms` later (or earlier) than recorded. */
export const shifted = (raw: RawResponse, ms: number): RawResponse => ({
  ...raw,
  fetched_at_ms: raw.fetched_at_ms + ms,
});

/**
 * A synthetic automatic resort entry (id 900, America/Denver, cm, day ends 06:00 `end`, stamp window
 * 05:00–11:00) for `engine` with `extract`.
 */
export function testResort(
  engine: Engine,
  extract: Record<string, unknown>,
  over: Partial<SourceEntry> = {},
): SourceEntry {
  return {
    id: 900,
    key: "test-resort",
    status: "recording",
    settlement: "auto",
    kind: "resort_report",
    resort: "Test Resort",
    region: "Rockies",
    name: "Test Resort snow report, new snow 24h",
    publisher: "Test Resort",
    url: "https://snow.example.org/report",
    listing: {
      url: "https://snow.example.org/report",
      quote: "new snow 24h",
      snapshot_sha256: "0".repeat(64),
    },
    metric: "HN_SUM",
    tz: "America/Denver",
    day: { tz: "America/Denver", ends_at: "06:00", label: "end" },
    report: {
      field: "value",
      stamp: "stamp",
      tz: "America/Denver",
      stamp_window: ["05:00", "11:00"],
      stamp_kind: "full",
    },
    units: "cm",
    decimal_comma: false,
    encoding: "utf8",
    markers: { zero: [], trace: [], missing: [""], not_final: [] },
    max_daily_mm: 2000,
    allowed_hosts: ["snow.example.org"],
    endpoint: "https://snow.example.org/report",
    parser: { engine, extract },
    ...over,
  };
}

/** The synthetic fetch time: 2026-11-30 08:00 MST. */
export const T_FETCH = Date.parse("2026-11-30T15:00:00Z");

/** A RawResponse for a synthetic body (UTF-8). */
export function synthetic(
  body: string | Uint8Array,
  contentType: string,
  over: Partial<Omit<RawResponse, "body">> = {},
): RawResponse {
  const bytes = typeof body === "string" ? new Uint8Array(Buffer.from(body, "utf8")) : body;
  return {
    url: over.url ?? "https://snow.example.org/report",
    final_url: over.final_url ?? over.url ?? "https://snow.example.org/report",
    status: over.status ?? 200,
    headers: over.headers ?? { "content-type": contentType },
    body: bytes,
    body_sha256: over.body_sha256 ?? sha256hex(bytes),
    fetched_at_ms: over.fetched_at_ms ?? T_FETCH,
  };
}
