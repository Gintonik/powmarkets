// Parser id (docs/oracle.md §3.3): "<engine>#<first 12 hex of sha256(canonical JSON of extract)>".
// Kept apart from adapter.ts so that engine modules can use it without an import cycle. `canonical` is
// the one canonical-JSON function (also used by sources.ts for lock and parser hashes).
import { createHash } from "node:crypto";

/** Canonical JSON: keys sorted by UTF-16 code units at every level, no whitespace (as parser_hash). */
export function canonical(v: unknown): string {
  if (v === undefined) return "null";
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (typeof v === "object" && v !== null) {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

export function parserId(engine: string, extract: Record<string, unknown>): string {
  const hex = createHash("sha256").update(canonical(extract), "utf8").digest("hex");
  return `${engine}#${hex.slice(0, 12)}`;
}
