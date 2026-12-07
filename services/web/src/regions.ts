// docs/webapp.md §3.8: seasonal regions from config/regions.yaml. `season: { from, to }` as "MM-DD"
// UTC dates, inclusive at both ends; from > to wraps the year; no season = in season all year.
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { RefusalError } from "../../common/src/refusal.ts";

export interface Region {
  name: string;
  code: string;
  season?: { from: string; to: string };
}

const MMDD = /^(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;
const DAYS_IN = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function validMmdd(v: unknown): v is string {
  if (typeof v !== "string" || !MMDD.test(v)) return false;
  const [m, d] = v.split("-").map(Number) as [number, number];
  return d <= (DAYS_IN[m - 1] as number);
}

/** Loads and validates regions.yaml; anything malformed → RefusalError("config"). */
export function loadRegions(path: string): Region[] {
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, "utf8"));
  } catch {
    throw new RefusalError("config", `regions file ${path} is missing or not YAML`);
  }
  const list = (raw as { regions?: unknown } | null)?.regions;
  if (!Array.isArray(list))
    throw new RefusalError("config", "regions.yaml: `regions` must be a list");
  const seen = new Set<string>();
  return list.map((r: unknown, i): Region => {
    const bad = (why: string): never => {
      throw new RefusalError("config", `regions.yaml: entry ${i}: ${why}`);
    };
    if (typeof r !== "object" || r === null) return bad("not a mapping");
    const { name, code, season } = r as Record<string, unknown>;
    if (typeof name !== "string" || name === "") return bad("name missing");
    if (typeof code !== "string" || !/^[A-Za-z][A-Za-z0-9]{1,15}$/.test(code))
      return bad("bad code");
    if (seen.has(code)) return bad("duplicate code");
    seen.add(code);
    if (season === undefined) return { name, code };
    const s = season as Record<string, unknown> | null;
    if (typeof s !== "object" || s === null || !validMmdd(s.from) || !validMmdd(s.to))
      return bad("season must be { from: MM-DD, to: MM-DD }");
    return { name, code, season: { from: s.from, to: s.to } };
  });
}

function mmdd(nowS: number): { md: string; year: number } {
  const d = new Date(nowS * 1000);
  const md = d.toISOString().slice(5, 10);
  return { md, year: d.getUTCFullYear() };
}

export function inSeason(r: Region, nowS: number): boolean {
  if (!r.season) return true;
  const { md } = mmdd(nowS);
  const { from, to } = r.season;
  return from <= to ? md >= from && md <= to : md >= from || md <= to;
}

/**
 * Label of the region's current or next season: a window that wraps the year is a northern winter
 * ("Winter 2026/27"), one that does not is a southern winter ("Winter 2027 South"); no season →
 * "All year".
 */
export function seasonLabel(r: Region, nowS: number): string {
  if (!r.season) return "All year";
  const { md, year } = mmdd(nowS);
  const { from, to } = r.season;
  if (from > to) {
    const start = md >= from ? year : md <= to ? year - 1 : year;
    return `Winter ${start}/${String((start + 1) % 100).padStart(2, "0")}`;
  }
  return `Winter ${md <= to ? year : year + 1} South`;
}

export function regionRows(regions: Region[], nowS: number) {
  return regions.map((r) => ({
    name: r.name,
    code: r.code,
    in_season: inSeason(r, nowS),
    season_label: seasonLabel(r, nowS),
  }));
}
