import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { RefusalError } from "./refusal.ts";

export interface Region {
  name: string; // what PowScout writes in `region:` (exact match)
  code: string; // storm id prefix
  season?: { from: string; to: string }; // UTC "MM-DD", inclusive; from > to wraps; absent = all year
}

const CODE_RE = /^[A-Z][A-Z0-9]{1,15}$/;

const DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function validMonthDay(s: unknown): s is string {
  if (typeof s !== "string") return false;
  const m = /^(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const mo = Number(m[1]);
  const d = Number(m[2]);
  return mo >= 1 && mo <= 12 && d >= 1 && d <= (DAYS[mo - 1] ?? 0);
}

function refuse(message: string): never {
  throw new RefusalError("regions", message);
}

/** Loads the open region list (docs/oracle.md §13, §14.4). Anything unclear refuses the start. */
export function loadRegions(path: string): Region[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return refuse("regions file is missing or unreadable");
  }
  let doc: unknown;
  try {
    doc = parse(text);
  } catch {
    return refuse("regions file is not valid YAML");
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    return refuse("regions file has no `regions` list");
  }
  const list = (doc as Record<string, unknown>)["regions"];
  if (!Array.isArray(list) || list.length === 0)
    return refuse("`regions` must be a non-empty list");
  const out: Region[] = [];
  const names = new Set<string>();
  const codes = new Set<string>();
  for (const [i, item] of (list as unknown[]).entries()) {
    const at = `regions[${String(i)}]`;
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return refuse(`${at} must be a mapping with name and code`);
    }
    for (const key of Object.keys(item))
      if (key !== "name" && key !== "code" && key !== "season")
        return refuse(`${at} has an unknown key ${JSON.stringify(key)}`);
    const { name, code, season } = item as Record<string, unknown>;
    if (typeof name !== "string" || typeof code !== "string") {
      return refuse(`${at} needs a string name and a string code`);
    }
    if (name.trim() === "" || name !== name.trim())
      return refuse(`${at} has an empty or padded name`);
    if (!CODE_RE.test(code)) return refuse(`${at} has a code that is not ^[A-Z][A-Z0-9]{1,15}$`);
    if (names.has(name)) return refuse(`${at} repeats a name`);
    if (codes.has(code)) return refuse(`${at} repeats a code`);
    let parsedSeason: Region["season"];
    if (season !== undefined) {
      if (typeof season !== "object" || season === null || Array.isArray(season)) {
        return refuse(`${at} season must be a mapping with from and to`);
      }
      const keys = Object.keys(season);
      const { from, to } = season as Record<string, unknown>;
      if (keys.length !== 2 || !validMonthDay(from) || !validMonthDay(to)) {
        return refuse(`${at} season needs exactly from and to, each a real MM-DD date`);
      }
      parsedSeason = { from, to };
    }
    names.add(name);
    codes.add(code);
    out.push(parsedSeason === undefined ? { name, code } : { name, code, season: parsedSeason });
  }
  return out;
}

/** A.3 storm id `<CODE>-<YYYYMMDD>-<short>`: any well-formed area code (§20.12), a date, a short name. */
export const STORM_ID_RE = /^([A-Z0-9]{2,16})-(\d{4})(\d{2})(\d{2})-([a-z0-9]{1,16})$/;
