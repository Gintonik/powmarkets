// Loader for app/test/fixtures/amm-vectors.json (generated from the real math.rs by
// app/test/gen/amm-vectors; regenerate with `npm run gen:amm-vectors`).
import { readFileSync } from "node:fs";

export interface Vector {
  fn: string;
  args: string[];
  result: Record<string, string> | null;
}

export const VECTORS: Vector[] = JSON.parse(
  readFileSync(new URL("../fixtures/amm-vectors.json", import.meta.url), "utf8"),
);

/** Tuple-returning Rust functions: field order of the TS tuple. */
export const TUPLE_FIELDS: Record<string, string[]> = {
  seed_reserves: ["yes_reserve", "no_reserve", "yes_returned", "no_returned"],
  split_fee: ["lp_fee", "protocol_fee"],
};

/** Normalise a quote (object or tuple) to `{field: decimal string}` for comparison with a vector. */
export function normalise(fn: string, r: unknown): Record<string, string> | null {
  if (r === null) return null;
  const tuple = TUPLE_FIELDS[fn];
  if (tuple) {
    if (!Array.isArray(r)) throw new Error(`${fn} must return a tuple (array), got ${typeof r}`);
    if (r.length !== tuple.length) throw new Error(`${fn} tuple length ${r.length}`);
    return Object.fromEntries(tuple.map((k, i) => [k, big(r[i], `${fn}[${i}]`)]));
  }
  if (typeof r !== "object" || r === undefined) throw new Error(`${fn} returned ${String(r)}`);
  return r as Record<string, string>;
}

/** Pick the vector's fields out of an object result, as decimal strings (and insist they are bigints). */
export function pick(fn: string, r: unknown, fields: string[]): Record<string, string> | null {
  if (r === null) return null;
  if (TUPLE_FIELDS[fn]) return normalise(fn, r);
  const o = r as Record<string, unknown>;
  return Object.fromEntries(fields.map((k) => [k, big(o[k], `${fn}.${k}`)]));
}

function big(v: unknown, where: string): string {
  if (typeof v !== "bigint")
    throw new Error(`${where} must be a bigint, got ${typeof v} (${String(v)})`);
  return v.toString();
}
