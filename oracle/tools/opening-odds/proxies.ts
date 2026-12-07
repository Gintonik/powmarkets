// Station proxies (docs/pricing.md §11.14 A21.3): a reviewed data file beside the factor table that names, for a
// station with no history rows of its own, the history station whose station factor stands in for it (within the
// same temperature band). Read like the table: its sha256 goes into every pricing file (`factor.proxies_sha256`)
// and re-derivation reads the file beside the table again, so an edit is refused. Local file only.
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { Refused } from "./args.ts";
import { readRegularFile } from "./files.ts";
import { STATION_KEY_RE, isObj, own, type Factors } from "./schema.ts";

export const PROXIES_NAME = "station-proxies.json";

export interface Proxies {
  /** station key -> proxy (history station key) */
  proxy: Map<string, string>;
  /** sha256 of the file's bytes */
  sha256: string;
}

/** The proxies file in the directory of the table at `tablePath`; missing or malformed is a refusal. */
export function loadProxies(tablePath: string): Proxies {
  const path = join(dirname(tablePath), PROXIES_NAME);
  const bytes = readRegularFile(path, "the station proxies beside the table");
  let json: unknown;
  try {
    json = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Refused("the station proxies file is malformed: not JSON");
  }
  if (!isObj(json)) throw new Refused("the station proxies file is malformed: not an object");
  const proxy = new Map<string, string>();
  for (const [k, v] of Object.entries(json)) {
    const bad = (what: string): Refused =>
      new Refused(`the station proxies file is malformed: ${k} ${what}`);
    if (!/^nwac:[1-9]\d{0,3}$/.test(k)) throw bad("is not an nwac station key");
    if (!isObj(v)) throw bad("is not an object");
    const keys = Object.keys(v).sort();
    if (keys.length !== 2 || keys[0] !== "proxy" || keys[1] !== "why")
      throw bad("must have exactly proxy and why");
    const p = v["proxy"];
    const why = v["why"];
    if (typeof p !== "string" || !STATION_KEY_RE.test(p)) throw bad("has no valid proxy key");
    if (typeof why !== "string" || why.length === 0) throw bad("has no why");
    proxy.set(k, p);
  }
  return { proxy, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/**
 * A21.3: the proxy of a station, or null. A station with its own rows in the table uses them and
 * never its proxy. A proxy that is not a station of the table, or whose region is not the region in use, is refused.
 */
export function proxyFor(
  table: Factors,
  proxies: Proxies,
  key: string,
  region: string,
): string | null {
  if (own(table.stations, key) !== undefined) return null;
  const p = proxies.proxy.get(key);
  if (p === undefined) return null;
  const row = own(table.stations, p);
  if (row === undefined)
    throw new Refused(`the proxy ${p} of ${key} is not a station of the table`);
  if (row.region !== region)
    throw new Refused(
      `the proxy ${p} of ${key} is in region ${row.region}, not the region in use (${region})`,
    );
  return p;
}
