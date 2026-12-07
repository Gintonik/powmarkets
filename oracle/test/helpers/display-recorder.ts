// Shared inputs for the D39 display-recorder tests (TEST-CONTRACT.md "C: display recorder (D39)"; docs/oracle.md
// §13.3a). Manual sources are the R2b fixture entries (Snowbird 101, Whistler 117, Alta 100) and ZER 200 in the
// form the live oracle/sources.yaml holds manual entries (no parser, no fetch_at, report without field/stamp);
// their former automatic extracts become a display-parsers.yaml written into a temp dir. The fetcher is a fake that
// serves real recorded bodies; nothing touches the network.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import type { FetchRequest, RawResponse } from "../../src/adapter.ts";
import type { FetchOutcome, Fetcher } from "../../src/fetch.ts";
import type { SourceEntry } from "../../src/sources.ts";
import { zerEntry } from "./readers.ts";
import { resortEntry } from "./readers-r2b.ts";
import { makeTmpDir } from "./tmp.ts";

/** A source as the live sources.yaml holds a manual entry (D38). */
export function manualOf(src: SourceEntry, over: Partial<SourceEntry> = {}): SourceEntry {
  const m = structuredClone(src);
  m.settlement = "manual";
  m.status = "enabled";
  delete m.parser;
  delete m.fetch_at;
  if (m.report) {
    delete m.report.field;
    delete m.report.stamp;
  }
  return { ...m, ...over };
}

export const AUTO = {
  alta: (): SourceEntry => resortEntry("alta-report"),
  snowbird: (): SourceEntry => resortEntry("snowbird-report"),
  whistler: (): SourceEntry => resortEntry("whistler-report"),
  zer: (): SourceEntry => zerEntry(),
};

/** The manual sources by id: 100 Alta, 101 Snowbird, 117 Whistler, 200 ZER. */
export function manualSources(): Map<number, SourceEntry> {
  return new Map(
    [AUTO.alta(), AUTO.snowbird(), AUTO.whistler(), AUTO.zer()].map((e) => [e.id, manualOf(e)]),
  );
}

/** The display-parsers.yaml value for one former automatic entry (its parser, report keys, fetch_at). */
export function parserBlock(auto: SourceEntry): Record<string, unknown> {
  const b: Record<string, unknown> = { parser: structuredClone(auto.parser) };
  if (auto.report?.field !== undefined)
    b.report = { field: auto.report.field, stamp: auto.report.stamp };
  if (auto.fetch_at) b.fetch_at = [...auto.fetch_at];
  return b;
}

/** display-parsers.yaml text for the four test sources, with per-id overrides (null removes an id). */
export function parsersYaml(over: Record<string, Record<string, unknown> | null> = {}): string {
  const sources = new Map<string, unknown>();
  for (const a of [AUTO.alta(), AUTO.snowbird(), AUTO.whistler(), AUTO.zer()])
    sources.set(String(a.id), parserBlock(a));
  for (const [k, v] of Object.entries(over)) {
    if (v === null) sources.delete(k);
    else sources.set(k, v);
  }
  return stringify({ version: 1, sources: Object.fromEntries(sources) });
}

/** Writes a display-parsers.yaml into a fresh temp dir and returns its path. */
export function writeParsers(text: string): string {
  const p = join(makeTmpDir("pow-dparsers"), "display-parsers.yaml");
  writeFileSync(p, text);
  return p;
}

export interface FakeFetcher extends Fetcher {
  calls: { url: string; allowedHosts: string[]; at: number }[];
}
/**
 * A Fetcher that answers each request with `serve(url)`: a RawResponse (re-stamped with the injected clock) or a
 * fetch error outcome.
 */
export function fakeFetcher(
  now: () => number,
  serve: (url: string) => RawResponse | { error: "robots" | "timeout" | "network" },
): FakeFetcher {
  const f: FakeFetcher = {
    calls: [],
    get(req: FetchRequest, allowedHosts: readonly string[]): Promise<FetchOutcome> {
      f.calls.push({ url: req.url, allowedHosts: [...allowedHosts], at: now() });
      const r = serve(req.url);
      if ("error" in r)
        return Promise.resolve({ ok: false, error: r.error, detail: "fake", url: req.url });
      return Promise.resolve({ ok: true, response: { ...r, url: req.url, fetched_at_ms: now() } });
    },
  };
  return f;
}
