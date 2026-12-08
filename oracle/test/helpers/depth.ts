// docs/oracle.md §20.10 phase 1: the admin sources fixture plus the DEPTH_GAIN entries of
// fixtures/admin/depth-sources.yaml, written with a matching lock (computed here: the lock rule of
// §3.9 is the same as in helpers/admin.ts; parser_hash null for manual entries).
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { lockHash } from "../../src/sources.ts";
import { FIXTURES, GOLDEN } from "./paths.ts";

export type Obj = Record<string, unknown>;
export type Doc = { version: unknown; sources: Obj[] } & Obj;
export type Lock = {
  version: 1;
  entries: Record<string, { sha256: string; parser_hash: string | null }>;
};

export const DEPTH_ID = 40;
const ADMIN = join(FIXTURES, "admin");

function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Obj;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/** The admin fixture with the DEPTH_GAIN entries appended (a fresh deep copy each call). */
export function depthDoc(): Doc {
  const doc = parseYaml(readFileSync(join(ADMIN, "sources.yaml"), "utf8")) as Doc;
  const extra = parseYaml(readFileSync(join(ADMIN, "depth-sources.yaml"), "utf8")) as {
    sources: Obj[];
  };
  doc.sources.push(...extra.sources);
  return doc;
}

export function depthEntry(doc: Doc, id = DEPTH_ID): Obj {
  const e = doc.sources.find((x) => x["id"] === id);
  if (e === undefined) throw new Error(`no entry ${id}`);
  return e;
}

/** The lock for every enabled or retired entry of `doc`. */
export function lockFor(doc: Doc): Lock {
  const entries: Lock["entries"] = {};
  for (const e of doc.sources) {
    if (e["status"] !== "enabled" && e["status"] !== "retired") continue;
    entries[String(e["id"])] = {
      sha256: lockHash(e),
      parser_hash:
        e["settlement"] === "manual"
          ? null
          : createHash("sha256").update(canon(e["parser"]), "utf8").digest("hex"),
    };
  }
  return { version: 1, entries };
}

let n = 0;
/** Writes `doc` (default: depthDoc()) and its lock into `dir`. */
export function writeDepthSources(
  dir: string,
  doc: Doc = depthDoc(),
  lock: Lock = lockFor(doc),
): { sources: string; lock: string } {
  // The admin tools read the lock beside the sources file as sources.lock.json: one subdir per call.
  const sub = join(dir, `depth-sources-${n++}`);
  mkdirSync(sub, { recursive: true });
  const sources = join(sub, "sources.yaml");
  const lockPath = join(sub, "sources.lock.json");
  writeFileSync(sources, stringifyYaml(doc));
  writeFileSync(lockPath, JSON.stringify(lock));
  return { sources, lock: lockPath };
}

/**
 * The create-market golden for source 40 (§20.10): rules v4, market 123, 25.0 cm,
 * 2026-12-10 08:00 to 2026-12-13 08:00 America/Anchorage (AKST, UTC-9), dispute 43200 s / 5000000.
 */
export const D40 = {
  marketId: 123n,
  windowStartLocal: "2026-12-10 08:00",
  windowEndLocal: "2026-12-13 08:00",
  windowStart: BigInt(Date.UTC(2026, 11, 10, 17) / 1000),
  windowEnd: BigInt(Date.UTC(2026, 11, 13, 17) / 1000),
  thresholdMm: 250,
  resort: "Alyeska (NRCS SNOTEL Example Mid, 457 m, snow-depth station)",
  text: () => readFileSync(join(GOLDEN, "admin", "create-depth-v4.txt"), "utf8"),
  hash: () => readFileSync(join(GOLDEN, "admin", "create-depth-v4.sha256"), "utf8").slice(0, 64),
  textStands: () => readFileSync(join(GOLDEN, "admin", "create-depth-v4-stands.txt"), "utf8"),
  hashStands: () =>
    readFileSync(join(GOLDEN, "admin", "create-depth-v4-stands.sha256"), "utf8").slice(0, 64),
};

/** The Utah-like entry of fixtures/admin/depth-sources-utah.yaml (§21.12a item 13). */
export const UTAH_ID = 44;

/**
 * depthDoc() plus entry 44: tz America/Denver (MST, UTC-7 in winter), station.data_tz Etc/GMT+8 (NRCS
 * dataTimeZone -8.0). Its SNOTEL rows must be read as UTC-8.
 */
export function utahDoc(): Doc {
  const doc = depthDoc();
  const extra = parseYaml(readFileSync(join(ADMIN, "depth-sources-utah.yaml"), "utf8")) as {
    sources: Obj[];
  };
  doc.sources.push(...extra.sources);
  return doc;
}

/** "YYYY-MM-DD HH:MM" of `ms` at a fixed UTC offset of `offsetH` hours (UTC-8 = -8). */
export function fixedLocal(ms: number, offsetH: number): string {
  return new Date(ms + offsetH * 3_600_000).toISOString().slice(0, 16).replace("T", " ");
}

/** The MSC SWOB-ML entry of fixtures/admin/depth-sources-swob.yaml (docs/oracle.md §20.11). */
export const SWOB_ID = 46;

/**
 * depthDoc() plus entry 46: network eccc-swob, station_id CWIS, msc_id 7041312, data_tz Etc/GMT+0, tz
 * America/Toronto (EST, UTC-5 in winter: an 08:00 day end is 13:00Z), units cm, max_hs_mm 4000.
 */
export function swobDoc(): Doc {
  const doc = depthDoc();
  const extra = parseYaml(readFileSync(join(ADMIN, "depth-sources-swob.yaml"), "utf8")) as {
    sources: Obj[];
  };
  doc.sources.push(...extra.sources);
  return doc;
}
