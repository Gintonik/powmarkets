// oracle/display-parsers.yaml (docs/oracle.md §13.3a, D39): display parsers for MANUAL sources. A display parser
// never settles anything: it only lets the display recorder fill "snow so far". Each entry is validated exactly as
// an `auto` entry of sources.yaml would be (same loader rules), then used through `effectiveEntry`. The file is not
// in sources.lock.json and nothing here changes a sources.yaml field. O24: no import of pins, settle, signer or
// keeper code. A display entry may carry its own display-only `report.stamp_window` (the auto rule against the
// source's day.ends_at still applies); it is never written to sources.yaml or the lock.
import { readFileSync } from "node:fs";
import { parserFor } from "./adapter.ts";
import { parseSourcesText, parseYamlPlain } from "./sources.ts";
import type { Engine, SourceEntry } from "./sources.ts";

export interface DisplayParserEntry {
  source_id: number;
  endpoint: string;
  parser: { engine: Engine; extract: Record<string, unknown> };
  report?: { field: string; stamp: string; stamp_window?: [string, string] };
  fetch_at?: string[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function fail(where: string, why: string): never {
  throw new Error(`config: display-parsers${where === "" ? "" : ` ${where}`}: ${why}`);
}

function keys(where: string, v: unknown, allowed: readonly string[]): Obj {
  if (!isObj(v)) return fail(where, "must be a mapping");
  for (const k of Object.keys(v)) if (!allowed.includes(k)) fail(where, `unknown key ${k}`);
  return v;
}

/** The source as an automatic entry (the frozen report keys stay the source's). */
export function effectiveEntry(src: SourceEntry, p: DisplayParserEntry): SourceEntry {
  const e: SourceEntry = structuredClone(src);
  e.settlement = "auto";
  e.parser = structuredClone(p.parser);
  e.endpoint = p.endpoint;
  if (p.fetch_at !== undefined) e.fetch_at = [...p.fetch_at];
  else delete e.fetch_at;
  if (p.report !== undefined) e.report = { ...(src.report ?? {}), ...p.report };
  return e;
}

/** Everything the sources.yaml loader would refuse on this entry as `auto`, as an Error. */
function checkAsAuto(id: number, e: SourceEntry): void {
  const copy: Obj = JSON.parse(JSON.stringify(e)) as Obj;
  delete copy["backup_id"]; // the backup entry is not part of this check
  try {
    parseSourcesText(JSON.stringify({ version: 1, sources: [copy] }));
    parserFor(e);
    const w = e.report?.stamp_window;
    if (w !== undefined) {
      const m = (s: string): number => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
      if (m(w[0]) >= m(w[1])) throw new Error("report.stamp_window: from must be before to");
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return fail(String(id), msg.replace(/^config: /, ""));
  }
}

export function loadDisplayParsers(
  path: string,
  opts: { sources: ReadonlyMap<number, SourceEntry> },
): Map<number, DisplayParserEntry> {
  let top: Obj;
  try {
    top = keys("", parseYamlPlain(readFileSync(path, "utf8")), ["version", "sources"]);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("config: display-parsers")) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    return fail("", msg.replace(/^config: /, ""));
  }
  if (top["version"] !== 1) fail("", "version must be 1");
  const raw = top["sources"];
  if (!isObj(raw)) return fail("", "sources must be a mapping");

  const out = new Map<number, DisplayParserEntry>();
  for (const [k, v] of Object.entries(raw)) {
    if (!/^[1-9][0-9]*$/.test(k)) fail(k, "the key is not a decimal source id");
    const id = Number(k);
    const src = opts.sources.get(id);
    if (src === undefined) fail(k, "not a source");
    if (src.settlement !== "manual") fail(k, "not a manual source (O23)");
    if (src.status !== "enabled") fail(k, "the source is not enabled");
    const e = keys(k, v, ["parser", "report", "fetch_at", "endpoint"]);
    if (e["parser"] === undefined) fail(k, "missing key parser");
    const p = keys(`${k}.parser`, e["parser"], ["engine", "extract"]);
    if (typeof p["engine"] !== "string") fail(k, "parser.engine must be a string");
    if (!isObj(p["extract"])) fail(k, "parser.extract must be a mapping");

    let endpoint = src.endpoint;
    if (e["endpoint"] !== undefined) {
      if (typeof e["endpoint"] !== "string") fail(k, "endpoint must be a string");
      endpoint = e["endpoint"];
    }
    let host: string;
    try {
      const u = new URL(endpoint);
      if (u.protocol !== "https:") fail(k, "the endpoint must be https://");
      host = u.hostname.toLowerCase();
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("config:")) throw err;
      return fail(k, "the endpoint is not a URL");
    }
    if (!src.allowed_hosts.some((h) => h.toLowerCase() === host))
      fail(k, `the endpoint host ${host} is not in the source's allowed_hosts`);

    const entry: DisplayParserEntry = {
      source_id: id,
      endpoint,
      parser: { engine: p["engine"] as Engine, extract: p["extract"] },
    };
    if (e["report"] !== undefined) {
      const r = keys(`${k}.report`, e["report"], ["field", "stamp", "stamp_window"]);
      if (typeof r["field"] !== "string" || typeof r["stamp"] !== "string")
        fail(k, "report needs field and stamp (strings)");
      entry.report = { field: r["field"], stamp: r["stamp"] };
      if (r["stamp_window"] !== undefined) {
        const w = r["stamp_window"];
        if (
          !Array.isArray(w) ||
          w.length !== 2 ||
          !w.every((x) => typeof x === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(x))
        )
          fail(k, "report.stamp_window must be two HH:MM times");
        entry.report.stamp_window = [w[0] as string, w[1] as string];
      }
    }
    if (e["fetch_at"] !== undefined) {
      if (!Array.isArray(e["fetch_at"]) || e["fetch_at"].some((x) => typeof x !== "string"))
        fail(k, "fetch_at must be a list of strings");
      entry.fetch_at = e["fetch_at"] as string[];
    }
    checkAsAuto(id, effectiveEntry(src, entry));
    out.set(id, entry);
  }
  return out;
}
