// Factor selection (docs/pricing.md §11.4.4, rule P3) for one pricing. Pure. Every lookup in a
// table goes through `own` (§11.14 A5), so a name such as `constructor` never reaches the prototype.
import { Refused } from "./args.ts";
import { SHRINK_K } from "./fit.ts";
import { r4, r6 } from "./maths.ts";
import { own, type Band, type Factors, type FactorOut, type TableN } from "./schema.ts";

/** r6(ln 1.2): the same-day uplift (P3.3). */
export const SAME_DAY_LOG = 0.182322;

export function tableFor(table: Factors, nDays: number): TableN {
  const t = own(table.tables, String(nDays));
  if (t === undefined) throw new Refused(`no table for ${nDays.toString()}-day windows`);
  return t;
}

/** Every region any table of the factor file knows. */
function knownRegions(table: Factors): string[] {
  const all = new Set<string>();
  for (const t of Object.values(table.tables)) for (const r of Object.keys(t.regions)) all.add(r);
  for (const s of Object.values(table.stations)) if (s.region !== "none") all.add(s.region);
  return [...all].sort();
}

export interface RegionChoice {
  region: string;
  from: "table" | "flag";
}

/**
 * Step 1: the region of this station, from the table or from --region. All refusals happen here,
 * before any request: a differing or unknown region, and a region without rows for this window length.
 */
export function resolveRegion(
  table: Factors,
  t: TableN,
  nDays: number,
  key: string,
  flag: string | null,
): RegionChoice {
  const known = own(table.stations, key);
  let choice: RegionChoice;
  if (known !== undefined) {
    if (flag !== null && flag !== known.region)
      throw new Refused(
        `--region ${flag} differs from the table's region ${known.region} for this station`,
      );
    choice = { region: known.region, from: "table" };
  } else {
    if (flag === null) throw new Refused("--region is required for a station not in the table");
    const all = knownRegions(table);
    if (flag !== "none" && !all.includes(flag))
      throw new Refused(`unknown region ${flag} (known: ${all.join(", ")}, or none)`);
    choice = { region: flag, from: "flag" };
  }
  if (choice.region !== "none" && own(t.regions, choice.region) === undefined)
    throw new Refused(`region ${choice.region} has no rows for ${nDays.toString()}-day windows`);
  return choice;
}

export interface FactorResult {
  factor: FactorOut;
  residuals: { from: string; values: number[] };
}

/** A21.3 (network nwac only; others pass null): whose rows stand in for the station (null: its own, or none) and the sha256 of the proxies file. */
export interface ProxyChoice {
  station_proxy: string | null;
  proxies_sha256: string;
}

/**
 * Steps 2-6. `band` null (no precipitation) is computed as mild, a warm one as warm, for display.
 * With a proxy (A21.3) the station row is the proxy's, in the same band; the region is the caller's.
 */
export function chooseFactor(
  t: TableN,
  key: string,
  region: RegionChoice,
  band: Band | null,
  leadH: number,
  proxy: ProxyChoice | null,
): FactorResult {
  const b: Band = band ?? "mild";
  const adj = own(t.band, b)?.adj_log ?? 0; // a band with no rows adds nothing (§11.4.4 step 2)
  const regionRow = own(t.regions, region.region);
  if (region.region !== "none" && regionRow === undefined)
    throw new Refused(`region ${region.region} has no rows for this window length`);
  const base = regionRow === undefined ? t.pooled_log : regionRow.shrunk_log;
  const rb = r6(base + adj);
  const stationRow = own(t.stations, proxy?.station_proxy ?? key);
  const sb = stationRow === undefined ? undefined : own(stationRow.bands, b);
  const pooledName = region.region === "none";
  let logF: number;
  let how: FactorOut["how"];
  if (sb !== undefined && sb.n >= 1) {
    logF = (sb.n * sb.median_log + SHRINK_K * rb) / (sb.n + SHRINK_K);
    how = pooledName ? "pooled" : "station+region";
  } else {
    logF = rb;
    how = pooledName ? "pooled" : "region";
  }
  const sameDay = leadH < 12;
  if (sameDay) logF += SAME_DAY_LOG;
  logF = r6(logF);
  const own1 = own(t.residuals, region.region);
  const pooled = own(t.residuals, "pooled");
  if (pooled === undefined) throw new Refused("the table has no pooled residuals");
  return {
    factor: {
      region: region.region,
      region_from: region.from,
      how,
      station_n: sb?.n ?? 0,
      station_band_log: sb?.median_log ?? null,
      region_band_log: rb,
      same_day: sameDay,
      log_f: logF,
      f: r4(Math.exp(logF)),
      ...(proxy === null ? {} : proxy),
    },
    residuals:
      own1 === undefined
        ? { from: "pooled", values: pooled }
        : { from: region.region, values: own1 },
  };
}
