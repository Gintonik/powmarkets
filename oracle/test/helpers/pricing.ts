// Test helpers for the opening-odds admin tool (docs/pricing.md §11). Written from the spec only.
//
// 1. THE CONTRACT: the module shapes the tests import (loaded at call time, so the rest of the oracle
//    suite runs before the tool exists). Names not fixed by §11 are chosen here; see `*Module` below.
// 2. AN INDEPENDENT REFERENCE of §11.4/§11.5 (numbers, fit, factor, lines, anchors, the pricing file and
//    the attach block). Expected values come from here or from hand vectors, never from the tool.
// 3. SCENARIOS: synthetic Open-Meteo / SNOTEL / JMA bodies in the real shapes (see
//    test/fixtures/pricing/README.md), a fake fetch that records every request, and a CLI runner.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { parse as parseYaml } from "yaml";
import { canonical } from "../../src/parser-id.ts";
import { lockHash } from "../../src/sources.ts";
import { localToInstant, type AdminIo } from "../../src/admin/shared.ts";
import { FIXTURES, ORACLE_ROOT } from "./paths.ts";
import { makeTmpDir } from "./tmp.ts";

export const TOOL_DIR = join(ORACLE_ROOT, "tools", "opening-odds");
export const DATA_HISTORY = join(TOOL_DIR, "data", "history.json");
export const DATA_FACTORS = join(TOOL_DIR, "data", "factors.json");
export const PRICING_FIXTURES = join(FIXTURES, "pricing");
export const REAL = join(PRICING_FIXTURES, "real");
export const UA = "pow-markets-opening-odds/1 (non-commercial)";
export const HOSTS = {
  det: "api.open-meteo.com",
  ens: "ensemble-api.open-meteo.com",
  snotel: "wcc.sc.egov.usda.gov",
  jma: "www.jma.go.jp",
  /** §11.14 A21: network nwac (docs/oracle.md §20.18) */
  nwac: "nwac.us",
};
export const H = 3_600_000;
export const MIB = 1024 * 1024;

// ================================================================ 1. the contract

export interface Reading {
  /** unix milliseconds (UTC) */
  at: number;
  /** whole mm; null = present but invalid/missing (a reader may also omit such a reading) */
  mm: number | null;
}
export type AnchorResult =
  { mm: number; n_valid: number } | { why: "few" | "spread"; n_valid: number };
export interface Parts {
  hits: number;
  pairs: number;
}
/** maths.ts (§11.4.1, §11.4.5, §11.4.6), pure. */
export interface MathsModule {
  r1(x: number): number;
  r2(x: number): number;
  r4(x: number): number;
  r6(x: number): number;
  lr(o: number, f: number): number;
  median(xs: readonly number[]): number;
  /** floor((20000·num + den) / (2·den)) in BigInt; the result may be a number or a bigint. */
  roundHalfUpBps(num: bigint, den: bigint): number | bigint;
  /** #{(i, j) : Math.exp(logF + e_j) * (v_i + 10) - 10 >= lineMm} */
  hitsAt(
    logF: number,
    residuals: readonly number[],
    totals: readonly number[],
    lineMm: number,
  ): number;
  /** Equal-weight pooled probability of the models' hits/pairs, as one rational, rounded once. */
  pooledBps(parts: readonly Parts[]): number;
  /** opening_bps = min(7000, max(3000, raw)). */
  clampBps(raw: number): number;
  /** §11.4.6 scan of the grid 10..3000 for one set; `at(L)` gives that set's per-model parts. */
  scanLines(at: (lineMm: number) => readonly Parts[]): {
    nearest_50_mm: number;
    band_25_35_mm: number[];
  };
  /** §11.4.6 point line: 10·floor((exp(logF)·(F + 10) − 10)/10 + 0.5), at least 10. */
  pointLineMm(logF: number, fMm: number): number;
}
/** fit.ts (§11.5), pure: the parsed history.json object -> the factors.json object. */
export interface FitModule {
  fit(history: unknown): unknown;
}
/** station.ts (§11.4.7), pure; a reader throws on any format violation. */
export interface StationModule {
  anchorValue(readings: readonly Reading[], aMs: number, maxHsMm: number): AnchorResult;
  snotelHourlyCsv(text: string, units: "in" | "cm", standardOffsetMin: number): Reading[];
  jmaAmedasPoint(json: unknown): Reading[];
}
/** cli.ts: `run(io)` dispatches on io.argv[0] (price | attach | learn | fit); it does not run on import. */
export interface CliModule {
  run(io: AdminIo): Promise<number>;
}

export const maths = async (): Promise<MathsModule> =>
  await import("../../tools/opening-odds/maths.ts");
export const fitModule = async (): Promise<FitModule> =>
  await import("../../tools/opening-odds/fit.ts");
export const station = async (): Promise<StationModule> =>
  await import("../../tools/opening-odds/station.ts");
export const cli = async (): Promise<CliModule> => await import("../../tools/opening-odds/cli.ts");

// ================================================================ 2. the reference

export const rnd = (k: number) => (x: number) => Math.round(x * k) / k;
export const r1 = rnd(10);
export const r2 = rnd(100);
export const r4 = rnd(10_000);
export const r6 = rnd(1_000_000);
export const lr = (o: number, f: number): number => Math.log((o + 10) / (f + 10));
export function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  if (n === 0) throw new Error("median of nothing");
  return n % 2 === 1 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2;
}
export const rhuBps = (num: bigint, den: bigint): number =>
  Number((20_000n * num + den) / (2n * den));
export interface Rat {
  num: bigint;
  den: bigint;
}
export function pooled(parts: readonly Parts[]): Rat {
  const D = parts.reduce((a, p) => a * BigInt(p.pairs), 1n);
  const num = parts.reduce((a, p) => a + BigInt(p.hits) * (D / BigInt(p.pairs)), 0n);
  return { num, den: BigInt(parts.length) * D };
}
export const clamp = (raw: number): number => Math.min(7000, Math.max(3000, raw));
/** Adjusted totals exp(logF + e)·(v + 10) − 10 for every (member, residual), ascending. */
export function adjusted(
  logF: number,
  res: readonly number[],
  totals: readonly number[],
): number[] {
  const out: number[] = [];
  for (const v of totals) for (const e of res) out.push(Math.exp(logF + e) * (v + 10) - 10);
  return out.sort((a, b) => a - b);
}
/** Count of sorted values >= L. */
export function countAtLeast(sorted: readonly number[], L: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! >= L) hi = mid;
    else lo = mid + 1;
  }
  return sorted.length - lo;
}
export const refHits = (
  logF: number,
  res: readonly number[],
  totals: readonly number[],
  L: number,
) => countAtLeast(adjusted(logF, res, totals), L);
/** |P − 1/2| as a rational. */
const dist50 = (p: Rat): Rat => {
  const d = 2n * p.num - p.den;
  return { num: d < 0n ? -d : d, den: 2n * p.den };
};
const lt = (a: Rat, b: Rat): boolean => a.num * b.den < b.num * a.den;
export const GRID: readonly number[] = Array.from({ length: 300 }, (_, i) => 10 * (i + 1));
export function refScan(at: (L: number) => readonly Parts[]): {
  nearest_50_mm: number;
  band_25_35_mm: number[];
} {
  let best: { L: number; d: Rat } | null = null;
  const band: number[] = [];
  for (const L of GRID) {
    const p = pooled(at(L));
    const d = dist50(p);
    if (best === null || lt(d, best.d)) best = { L, d };
    if (4n * p.num >= p.den && 20n * p.num <= 7n * p.den) band.push(L);
  }
  return { nearest_50_mm: best!.L, band_25_35_mm: band };
}
export const refPointLine = (logF: number, F: number): number =>
  Math.max(10, 10 * Math.floor((Math.exp(logF) * (F + 10) - 10) / 10 + 0.5));

/**
 * §11.14 A20.1 station step grid by the source's units: `in` → "N inches or more" at
 * floor((2N − 1)·127/10) mm, N = 1..118, label `N in (X.X cm)` (X.X = mm / 10); else 50·k mm, k = 1..60,
 * label `K cm`.
 */
export function refLineGrid(units: "in" | "cm"): {
  grid: "inch" | "5cm";
  lines: { line_mm: number; label: string }[];
} {
  if (units === "in")
    return {
      grid: "inch",
      lines: Array.from({ length: 118 }, (_, i) => {
        const mm = Math.floor(((2 * (i + 1) - 1) * 127) / 10);
        return { line_mm: mm, label: `${i + 1} in (${(mm / 10).toFixed(1)} cm)` };
      }),
    };
  return {
    grid: "5cm",
    lines: Array.from({ length: 60 }, (_, i) => ({
      line_mm: 50 * (i + 1),
      label: `${5 * (i + 1)} cm`,
    })),
  };
}
/**
 * §11.14 A20.2: the grid line whose exact pooled P is nearest 1/2 (equal distance → the lowest line) and
 * the next 4 grid lines above it (fewer at the top).
 */
export function refFairLines(
  gridMm: readonly number[],
  at: (L: number) => readonly Parts[],
): { fair_mm: number; fair_up_mm: number[] } {
  let best: { i: number; d: Rat } | null = null;
  gridMm.forEach((L, i) => {
    const d = dist50(pooled(at(L)));
    if (best === null || lt(d, best.d)) best = { i, d };
  });
  const i = (best as { i: number; d: Rat } | null)!.i;
  return { fair_mm: gridMm[i]!, fair_up_mm: gridMm.slice(i + 1, i + 5) };
}
/** §11.14 A20.3: the A20 blocks of a fair line, appended after the others (texts not specified). */
export function refFairBlocks(
  fairMm: number,
  label: string,
  /** the parts of the P the opening uses (A25: the one `mean` part) */
  parts: readonly Parts[],
): PricingFile["blocks"] {
  const p = pooled(parts);
  const out: PricingFile["blocks"] = [];
  if (5n * p.num < 2n * p.den || 5n * p.num > 3n * p.den)
    out.push({
      code: "fair_line_off",
      text: `fair line ${label}: model ${(rhuBps(p.num, p.den) / 100).toFixed(2)}% is outside 40-60%`,
    });
  if (fairMm < 100)
    out.push({
      code: "fair_line_under_10cm",
      text: `fair line ${label} (${fairMm} mm) is under 10 cm`,
    });
  return out;
}
/**
 * §11.14 A20.2: the fair and fair-up lines of a pricing file, from its own stored members, residuals and
 * log_f (lineFromFile) on the grid of its source's units (SRC), independent of the file's `why` tags.
 */
export function refFairOfFile(p: PricingFile): { fair_mm: number; fair_up_mm: number[] } {
  const src = srcOf(p.source_id, p.station.network);
  if (src === undefined) throw new Error(`helper: source ${p.source_id} not in SRC`);
  // §11.14 A25.3: on the four-model mean P
  return refFairLines(
    refLineGrid(src.units).lines.map((g) => g.line_mm),
    (L) => [lineFromFile(p, L).mean],
  );
}
/** §11.14 A20.5/A20.6: the opening rule of a line (fair_50 at the fair line, model at a fair-up line). */
export function refOpeningRule(p: PricingFile, L: number): "fair_50" | "model" | "other" {
  // from the reference fair line of the file's own numbers, not from its `why` tags
  const f = refFairOfFile(p);
  if (L === f.fair_mm) return "fair_50";
  if (f.fair_up_mm.includes(L)) return "model";
  return "other";
}

// ---------------------------------------------------------------- history and fit (§11.3.3, §11.5)

export type Band = "cold" | "mild" | "warm";
export const BANDS: readonly Band[] = ["cold", "mild", "warm"];
export interface HistoryRow {
  origin: string;
  key: string;
  region: string;
  start: string;
  n_days: number;
  band: Band;
  fc_mean_mm: number;
  obs_mm: number;
  partial: boolean;
  note?: string;
}
export interface History {
  format: "pow.pricing-history/1";
  version: number;
  fitted_on: string;
  rows: HistoryRow[];
}
export function row(
  o: Partial<HistoryRow> & Pick<HistoryRow, "key" | "region" | "start">,
): HistoryRow {
  const r: HistoryRow = {
    origin: o.origin ?? "research",
    key: o.key,
    region: o.region,
    start: o.start,
    n_days: o.n_days ?? 2,
    band: o.band ?? "cold",
    fc_mean_mm: o.fc_mean_mm ?? 90,
    obs_mm: o.obs_mm ?? 90,
    partial: o.partial ?? false,
  };
  if (o.note !== undefined) r.note = o.note;
  return r;
}
const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
export function sortRows(rows: HistoryRow[]): HistoryRow[] {
  return [...rows].sort(
    (a, b) =>
      a.n_days - b.n_days ||
      cmpStr(a.key, b.key) ||
      cmpStr(a.start, b.start) ||
      cmpStr(a.origin, b.origin),
  );
}
export function history(rows: HistoryRow[], version = 1, fittedOn = "2026-12-01"): History {
  return { format: "pow.pricing-history/1", version, fitted_on: fittedOn, rows: sortRows(rows) };
}

/** Test 8/9 station keys: s1 (= source 410's station), two others. */
export const S1 = "nrcs-snotel:1103:AK:SNTL";
export const K2 = "nrcs-snotel:954:AK:SNTL";
export const K3 = "nrcs-snotel:518:CA:SNTL";
const jan = (d: number) => `2024-01-${String(d).padStart(2, "0")}`;
/** Test 8: 5 rows R1 (fc 90, obs 190, x = ln 2; 3 of them s1), 6 rows R2 (fc 90, obs 90), all cold. */
export function h8(): History {
  return history([
    ...[1, 2, 3].map((d) => row({ key: S1, region: "R1", start: jan(d), obs_mm: 190 })),
    ...[4, 5].map((d) => row({ key: K2, region: "R1", start: jan(d), obs_mm: 190 })),
    ...[1, 2, 3, 4, 5, 6].map((d) => row({ key: K3, region: "R2", start: jan(d), obs_mm: 90 })),
  ]);
}
/** Test 9: as h8, but s1's three rows are mild (so the mild band adj is ln 2 ≠ 0). */
export function h9(): History {
  return history(h8().rows.map((r) => (r.key === S1 ? { ...r, band: "mild" as const } : r)));
}
export const jsonText = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`;
export const sha256hex = (b: string | Uint8Array): string =>
  createHash("sha256").update(b).digest("hex");

// ---------------------------------------------------------------- station proxies (§11.14 A21.3)

export const WELLS_CREEK = "nrcs-snotel:909:WA:SNTL";
export const STEVENS_PASS = "nrcs-snotel:791:WA:SNTL";
/**
 * Test fixture data for station-proxies.json (A21.3's mapping: Baker nwac:5 -> Wells Creek 909, Stevens nwac:14
 * -> Stevens Pass 791, no proxy for Crystal nwac:27; the `why` texts are test text). makeEnv writes it beside the
 * table (A21 assumption 5: the file is read from the table's directory).
 */
export const TEST_PROXIES: Record<string, { proxy: string; why: string }> = {
  "nwac:5": {
    proxy: WELLS_CREEK,
    why: "test fixture: Wells Creek SNOTEL 909 stands in for Heather Meadows (distance and elevation as reviewed)",
  },
  "nwac:14": {
    proxy: STEVENS_PASS,
    why: "test fixture: Stevens Pass SNOTEL 791 stands in for Grace Lakes (distance and elevation as reviewed)",
  },
};
export const TEST_PROXIES_BYTES: Buffer = Buffer.from(jsonText(TEST_PROXIES));

export interface TableN {
  n: number;
  pooled_log: number;
  band: Partial<Record<Band, { n: number; adj_log: number }>>;
  regions: Record<string, { n: number; median_log: number; shrunk_log: number }>;
  stations: Record<
    string,
    { n: number; bands: Partial<Record<Band, { n: number; median_log: number }>> }
  >;
  residuals: Record<string, number[]>;
}
export interface Factors {
  format: "pow.pricing-factors/1";
  version: number;
  fitted_on: string;
  history_sha256: string;
  stations: Record<string, { region: string }>;
  tables: Record<string, TableN>;
}
const sortedKeys = <T>(m: Map<string, T>): [string, T][] =>
  [...m.entries()].sort((a, b) => cmpStr(a[0], b[0]));
export function refFit(h: History): Factors {
  const stations = new Map<string, { region: string }>();
  for (const r of h.rows) stations.set(r.key, { region: r.region });
  const tables: Record<string, TableN> = {};
  for (const n of [1, 2, 3, 4]) {
    const rows = h.rows.filter((r) => r.n_days === n);
    if (rows.length === 0) continue;
    const x = (r: HistoryRow) => lr(r.obs_mm, r.fc_mean_mm);
    const pooledLog = median(rows.map(x));
    const band: TableN["band"] = {};
    for (const b of BANDS) {
      const xb = rows.filter((r) => r.band === b).map(x);
      if (xb.length > 0) band[b] = { n: xb.length, adj_log: r6(median(xb) - pooledLog) };
    }
    const byRegion = new Map<string, number[]>();
    const byStation = new Map<string, HistoryRow[]>();
    for (const r of rows) {
      if (r.region !== "none") byRegion.set(r.region, [...(byRegion.get(r.region) ?? []), x(r)]);
      byStation.set(r.key, [...(byStation.get(r.key) ?? []), r]);
    }
    const regions: TableN["regions"] = {};
    const residuals: TableN["residuals"] = {
      pooled: rows.map((r) => r6(x(r) - pooledLog)).sort((a, b) => a - b),
    };
    for (const [reg, xs] of sortedKeys(byRegion)) {
      const m = median(xs);
      const k = xs.length;
      regions[reg] = {
        n: k,
        median_log: r6(m),
        shrunk_log: r6((k * m + 15 * pooledLog) / (k + 15)),
      };
      if (k >= 15) residuals[reg] = xs.map((v) => r6(v - m)).sort((a, b) => a - b);
    }
    const st: TableN["stations"] = {};
    for (const [key, rs] of sortedKeys(byStation)) {
      const bands: TableN["stations"][string]["bands"] = {};
      for (const b of BANDS) {
        const xb = rs.filter((r) => r.band === b).map(x);
        if (xb.length > 0) bands[b] = { n: xb.length, median_log: r6(median(xb)) };
      }
      st[key] = { n: rs.length, bands };
    }
    tables[String(n)] = {
      n: rows.length,
      pooled_log: r6(pooledLog),
      band,
      regions,
      stations: st,
      residuals,
    };
  }
  return {
    format: "pow.pricing-factors/1",
    version: h.version,
    fitted_on: h.fitted_on,
    history_sha256: sha256hex(canonical(h)),
    stations: Object.fromEntries(sortedKeys(stations)),
    tables,
  };
}

// ---------------------------------------------------------------- factor (§11.4.4)

export interface FactorOut {
  factor: {
    region: string;
    region_from: "table" | "flag";
    how: "station+region" | "region" | "pooled";
    station_n: number;
    station_band_log: number | null;
    region_band_log: number;
    same_day: boolean;
    log_f: number;
    f: number;
    /** §11.14 A21.3, nwac files only: the proxy key whose station factor stood in, or null (after f) */
    station_proxy?: string | null;
    /** §11.14 A21.3, nwac files only: sha256 hex of the station-proxies.json bytes beside the table */
    proxies_sha256?: string;
  };
  residuals: { from: string; values: number[] };
}
/**
 * Reading used (spec ambiguity, see the report): RB is stored and used as r6(shrunk_log + adj_log),
 * the stored table values being r6 already.
 */
export function refFactor(
  t: Factors,
  o: {
    key: string;
    nDays: number;
    band: Band | null;
    region?: string;
    leadH: number;
    /** §11.14 A21.3: the station-proxies.json bytes in use (default: TEST_PROXIES) */
    proxiesBytes?: Uint8Array;
  },
): FactorOut | string {
  const proxiesBytes = o.proxiesBytes ?? TEST_PROXIES_BYTES;
  const proxies = JSON.parse(Buffer.from(proxiesBytes).toString("utf8")) as Record<
    string,
    { proxy: string; why: string }
  >;
  const tab = t.tables[String(o.nDays)];
  if (tab === undefined) return `no table for ${o.nDays}-day windows`;
  const b: Band = o.band ?? "mild";
  let region: string;
  let from: "table" | "flag";
  const known = t.stations[o.key];
  if (known !== undefined) {
    if (o.region !== undefined && o.region !== known.region)
      return `--region ${o.region} differs from the table's region ${known.region} for this station`;
    region = known.region;
    from = "table";
  } else {
    if (o.region === undefined) return "--region is required for a station not in the table";
    if (o.region !== "none" && tab.regions[o.region] === undefined)
      return `unknown region ${o.region}`;
    region = o.region;
    from = "flag";
  }
  const adj = tab.band[b]?.adj_log ?? 0;
  const RB = r6(region === "none" ? tab.pooled_log + adj : tab.regions[region]!.shrunk_log + adj);
  // A21.3: a proxy stands in only when the station itself has no history rows (not in the table at all)
  // (A21.3: only nwac stations read the proxies file; its keys must be nwac stations, and the proxy must be a
  // table station of the region used)
  const isNwac = o.key.startsWith("nwac:");
  if (isNwac)
    for (const k of Object.keys(proxies))
      if (!k.startsWith("nwac:")) return `station proxy key ${k} is not an nwac station`;
  const proxy =
    isNwac && known === undefined && Object.hasOwn(proxies, o.key) ? proxies[o.key]!.proxy : null;
  if (proxy !== null && t.stations[proxy]?.region !== region)
    return `station proxy ${proxy} is not a ${region} table station`;
  const sb = tab.stations[proxy ?? o.key]?.bands[b];
  let logF: number;
  let how: FactorOut["factor"]["how"];
  if (sb !== undefined && sb.n >= 1) {
    logF = (sb.n * sb.median_log + 15 * RB) / (sb.n + 15);
    how = region === "none" ? "pooled" : "station+region";
  } else {
    logF = RB;
    how = region === "none" ? "pooled" : "region";
  }
  const sameDay = o.leadH < 12;
  if (sameDay) logF += 0.182322;
  logF = r6(logF);
  const resFrom = tab.residuals[region] !== undefined ? region : "pooled";
  return {
    factor: {
      region,
      region_from: from,
      how,
      station_n: sb?.n ?? 0,
      station_band_log: sb === undefined ? null : sb.median_log,
      region_band_log: RB,
      same_day: sameDay,
      log_f: logF,
      f: r4(Math.exp(logF)),
      ...(isNwac ? { station_proxy: proxy, proxies_sha256: sha256hex(proxiesBytes) } : {}),
    },
    residuals: { from: resFrom, values: tab.residuals[resFrom]! },
  };
}

// ---------------------------------------------------------------- anchors (§11.4.7)

export function refAnchor(readings: readonly Reading[], aMs: number, maxHs: number): AnchorResult {
  const v: number[] = [];
  for (const r of readings) {
    if (r.mm === null) continue;
    let mm = r.mm;
    if (mm < -50 || mm > maxHs) continue;
    if (mm <= 0) mm = 0;
    if (r.at >= aMs - 120 * 60_000 && r.at <= aMs + 120 * 60_000) v.push(mm);
  }
  v.sort((a, b) => a - b);
  const n = v.length;
  if (n < 3) return { why: "few", n_valid: n };
  const m = v[Math.floor((n - 1) / 2)]!;
  const near = v.filter((x) => Math.abs(x - m) <= 100).length;
  return near >= Math.ceil(n / 2) ? { mm: m, n_valid: n } : { why: "spread", n_valid: n };
}
/** Exact decimal text × (in: 25.4 | cm: 10), floored toward −∞. */
export function decToMm(text: string, units: "in" | "cm"): number {
  const m = /^(-?)(\d+)(?:\.(\d{1,3}))?$/.exec(text);
  if (m === null) throw new Error(`bad decimal ${text}`);
  const milli = BigInt(`${m[2]!}${(m[3] ?? "").padEnd(3, "0")}`) * (m[1] === "-" ? -1n : 1n);
  const [num, den] = units === "in" ? [254n, 10_000n] : [10n, 1_000n];
  const p = milli * num;
  let q = p / den;
  if (p % den !== 0n && p < 0n) q -= 1n;
  return Number(q);
}

// ================================================================ 3. sources, scenarios, network

export const DET_MODELS = [
  "ecmwf_ifs025",
  "gfs_seamless",
  "icon_seamless",
  "gem_seamless",
] as const;
export const ENS_MODELS = ["ecmwf_ifs025", "gfs025", "icon_seamless", "gem_global"] as const;
export type DetModel = (typeof DET_MODELS)[number];
export type EnsModel = (typeof ENS_MODELS)[number];

export interface Src {
  id: number;
  name: string;
  network: "nrcs-snotel" | "jma-amedas" | "nwac";
  /** for nwac: the nwac_id as text */
  stationId: string;
  lat: number;
  lon: number;
  elev: number;
  tz: string;
  units: "in" | "cm";
  maxHs: number;
  /** SNOTEL only (§11.14 A14): hours behind UTC of `station.data_tz` (Etc/GMT+9 → 9); default 9 */
  dataOffsetH?: number;
  /** §11.14 A18: the entry's depth_floor_mm (absent = 20) */
  floorMm?: 10 | 20;
}
/** The DEPTH_GAIN entries of test/fixtures/pricing/sources.yaml (mirrored here for the reference). */
export const SRC: Record<number, Src> = {
  410: {
    id: 410,
    name: "Mt. Alyeska SNOTEL 1103",
    network: "nrcs-snotel",
    stationId: "1103:AK:SNTL",
    lat: 60.95842,
    lon: -149.08858,
    elev: 457,
    tz: "America/Anchorage",
    units: "in",
    maxHs: 6000,
  },
  411: {
    id: 411,
    name: "JMA AMeDAS Sounkyo 12471",
    network: "jma-amedas",
    stationId: "12471",
    lat: 43.7533,
    lon: 142.93,
    elev: 540,
    tz: "Asia/Tokyo",
    units: "cm",
    maxHs: 4000,
  },
  413: {
    id: 413,
    name: "Example SNOTEL 9999 (not in any table)",
    network: "nrcs-snotel",
    stationId: "9999:AK:SNTL",
    lat: 60.95842,
    lon: -149.08858,
    elev: 457,
    tz: "America/Anchorage",
    units: "in",
    maxHs: 6000,
  },
  430: {
    id: 430,
    name: "Snowbird SNOTEL 766",
    network: "nrcs-snotel",
    stationId: "766:UT:SNTL",
    lat: 40.56,
    lon: -111.66,
    elev: 2938,
    tz: "America/Denver",
    units: "in",
    maxHs: 6000,
    dataOffsetH: 8,
  },
};
/**
 * §11.14 A21: the entries of test/fixtures/pricing/sources-nwac.yaml (= oracle/sources.yaml 412-414; 415 a retired
 * entry without consent). A separate map: SRC's 413 is another fixture file's station.
 */
const nwacSrc = (
  id: number,
  stid: string,
  name: string,
  lat: number,
  lon: number,
  elev: number,
): Src => ({
  id,
  name,
  network: "nwac",
  stationId: stid,
  lat,
  lon,
  elev,
  tz: "America/Los_Angeles",
  units: "in",
  maxHs: 6000,
  floorMm: 10,
});
export const NWAC_SRC: Record<number, Src> = {
  412: nwacSrc(412, "5", "Mt. Baker - Heather Meadows", 48.86302, -121.67785, 1283),
  413: nwacSrc(413, "27", "Crystal - Green Valley", 46.93943, -121.49433, 1899),
  414: nwacSrc(414, "14", "Stevens Pass - Grace Lakes", 47.74085, -121.11708, 1460),
  415: nwacSrc(415, "54", "Crystal - Campbell Basin", 46.93, -121.48, 1811),
};
/** The reference source of a pricing file (by network: SRC and NWAC_SRC share ids). */
export function srcOf(sourceId: number, network: string): Src | undefined {
  return network === "nwac" ? NWAC_SRC[sourceId] : SRC[sourceId];
}
export const stationKey = (s: Src): string => `${s.network}:${s.stationId}`;

/** Copies test/fixtures/pricing/<file> into a temp dir with a matching sources.lock.json beside it. */
export function writeSources(dir: string, file = "sources.yaml"): string {
  return writeSourcesText(dir, readFileSync(join(PRICING_FIXTURES, file), "utf8"));
}
/** Writes a sources.yaml text into `dir` with a matching sources.lock.json beside it. */
export function writeSourcesText(dir: string, text: string): string {
  const doc = parseYaml(text) as { sources: Record<string, unknown>[] };
  const entries: Record<string, { sha256: string; parser_hash: null }> = {};
  for (const e of doc.sources) {
    if (e["status"] !== "enabled" && e["status"] !== "retired") continue;
    entries[String(e["id"])] = { sha256: lockHash(e), parser_hash: null };
  }
  mkdirSync(dir, { recursive: true });
  const p = join(dir, "sources.yaml");
  writeFileSync(p, text);
  writeFileSync(join(dir, "sources.lock.json"), JSON.stringify({ version: 1, entries }));
  return p;
}

export const isoMin = (ms: number): string => new Date(ms).toISOString().slice(0, 16);
export const isoSec = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19)}Z`;
export const ymd = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const compact = (ms: number, sec: boolean): string =>
  new Date(ms)
    .toISOString()
    .slice(0, sec ? 19 : 16)
    .replace(/[-:]/g, "")
    .concat("Z");
export function localText(ms: number, tz: string): string {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  const p: Record<string, string> = {};
  for (const part of f.formatToParts(ms)) p[part.type] = part.value;
  return `${p["year"]!}-${p["month"]!}-${p["day"]!} ${p["hour"]!}:${p["minute"]!}`;
}
export const instantMs = (local: string, tz: string): number =>
  Number(localToInstant(local, tz)) * 1000;
/** Every whole UTC hour t with ws < t <= we (ms). */
export function windowHours(wsMs: number, weMs: number): number[] {
  const out: number[] = [];
  for (let t = Math.floor(wsMs / H) * H + H; t <= weMs; t += H) out.push(t);
  return out;
}

export type V = number | null;
export interface DetSeries {
  snow: (i: number) => V;
  precip: (i: number) => V;
  temp: (i: number) => V;
}
export interface EnsSeries {
  members: number;
  snow: (j: number, i: number) => V;
}
export type JmaSnow = [number | null, number] | null | undefined;
export interface Scenario {
  source: Src;
  wsLocal: string;
  weLocal: string;
  nowMs: number;
  det: Record<DetModel, DetSeries>;
  ens: Record<EnsModel, EnsSeries>;
  /** SNOTEL value text (inches) for an hour given in ms; "" = missing. */
  snotel: (atMs: number) => string;
  /** JMA `snow` of an hourly key (undefined = no `snow` key). */
  jma: (atMs: number) => JmaSnow;
  /** JMA dates (JST YYYYMMDD) on and before which every block answers 404; null = none. */
  jmaHeldAfter: string | null;
  /**
   * §11.14 A21: NWAC whole inches for an hour (ms); null = a null point, undefined = the hour left out.
   * Default 20 in everywhere. The body covers the request's from..to (read from the URL).
   */
  nwac?: (atMs: number) => number | null | undefined;
  /** Raw body overrides, keyed by request name (det, ens:<model>, snotel, jma:<YYYYMMDD>_<HH>). */
  respond?: (name: string, url: URL) => Response | Error | undefined;
  /** Rewrites a JSON body before it is served (det and ens only). */
  edit?: (name: string, body: OmBody) => void;
}
export interface OmBody {
  [k: string]: unknown;
  hourly: Record<string, (number | string | null)[]>;
  hourly_units: Record<string, string>;
}

/**
 * Outside-window hours carry large values (inside the §11.14 A7 plausibility bounds): counting one of
 * them shows at once.
 */
const POISON = { snow: 29, precip: 99, temp: 49 };
export const constant = (v: V) => (): V => v;
export function detSeries(snow: number, precip: number, temp: number): DetSeries {
  return { snow: constant(snow), precip: constant(precip), temp: constant(temp) };
}
/** Alyeska default: 0.25/0.5/0.375/0.125 cm/h → 180/360/270/90 mm over 72 h; F 225.0; T −0.50 (mild). */
export function defaultDet(): Record<DetModel, DetSeries> {
  return {
    ecmwf_ifs025: detSeries(0.25, 1, -1),
    gfs_seamless: detSeries(0.5, 1, 0),
    icon_seamless: detSeries(0.375, 1, -0.5),
    gem_seamless: detSeries(0.125, 1, -0.5),
  };
}
/** Member j snows base + j/256 cm/h (exact binary fractions). */
export function defaultEns(): Record<EnsModel, EnsSeries> {
  const m = (members: number, base: number): EnsSeries => ({
    members,
    snow: (j) => base + j / 256,
  });
  return {
    ecmwf_ifs025: m(51, 0.125),
    gfs025: m(31, 0.25),
    icon_seamless: m(40, 0.1875),
    gem_global: m(21, 0.0625),
  };
}
export const ALYESKA_NOW = Date.UTC(2026, 11, 1, 14, 45, 7, 400);
export function alyeska(o: Partial<Scenario> = {}): Scenario {
  return {
    source: SRC[410]!,
    wsLocal: "2026-12-02 08:00",
    weLocal: "2026-12-05 08:00",
    nowMs: ALYESKA_NOW,
    det: defaultDet(),
    ens: defaultEns(),
    snotel: (at) => String(30 + (Math.floor(at / H) % 3)),
    jma: () => [50, 0],
    jmaHeldAfter: null,
    ...o,
  };
}
export function sounkyo(o: Partial<Scenario> = {}): Scenario {
  return alyeska({
    source: SRC[411]!,
    wsLocal: "2026-12-03 08:00",
    weLocal: "2026-12-05 08:00",
    jma: (at) => [50 + (Math.floor(at / H) % 3), 0],
    ...o,
  });
}

export const wsMs = (sc: Scenario): number => instantMs(sc.wsLocal, sc.source.tz);
export const weMs = (sc: Scenario): number => instantMs(sc.weLocal, sc.source.tz);
function bodyHours(sc: Scenario): number[] {
  const s = Date.parse(`${ymd(wsMs(sc))}T00:00:00Z`);
  const e = Date.parse(`${ymd(weMs(sc))}T23:00:00Z`);
  const out: number[] = [];
  for (let t = s; t <= e; t += H) out.push(t);
  return out;
}
function omBase(sc: Scenario): OmBody {
  return {
    latitude: Math.round(sc.source.lat),
    longitude: Math.round(sc.source.lon),
    generationtime_ms: 0.5,
    utc_offset_seconds: 0,
    timezone: "GMT",
    timezone_abbreviation: "GMT",
    elevation: sc.source.elev,
    hourly_units: { time: "iso8601" },
    hourly: {},
  };
}
export function detBody(sc: Scenario): OmBody {
  const b = omBase(sc);
  const hours = bodyHours(sc);
  const win = windowHours(wsMs(sc), weMs(sc));
  b.hourly["time"] = hours.map(isoMin);
  for (const m of DET_MODELS) {
    const s = sc.det[m];
    const val = (f: (i: number) => V, poison: number) =>
      hours.map((t) => {
        const i = win.indexOf(t);
        return i < 0 ? poison : f(i);
      });
    b.hourly[`snowfall_${m}`] = val(s.snow, POISON.snow);
    b.hourly[`precipitation_${m}`] = val(s.precip, POISON.precip);
    b.hourly[`temperature_2m_${m}`] = val(s.temp, POISON.temp);
    b.hourly_units[`snowfall_${m}`] = "cm";
    b.hourly_units[`precipitation_${m}`] = "mm";
    b.hourly_units[`temperature_2m_${m}`] = "°C";
  }
  return b;
}
export function ensBody(sc: Scenario, m: EnsModel): OmBody {
  const b = omBase(sc);
  const hours = bodyHours(sc);
  const win = windowHours(wsMs(sc), weMs(sc));
  b.hourly["time"] = hours.map(isoMin);
  const e = sc.ens[m];
  for (let j = 0; j < e.members; j++) {
    const k = j === 0 ? "snowfall" : `snowfall_member${String(j).padStart(2, "0")}`;
    b.hourly[k] = hours.map((t) => {
      const i = win.indexOf(t);
      return i < 0 ? POISON.snow : e.snow(j, i);
    });
    b.hourly_units[k] = "cm";
  }
  return b;
}
/** SNOTEL CSV: hourly rows in local standard time (UTC−9 for AK) for the last 340 hours. */
export function snotelCsv(sc: Scenario): string {
  const lines = [
    "#------------------------------------------------- WARNING --------------------------------------------",
    "# Synthetic test body in the shape of the NRCS Report Generator hourly CSV.",
    "#",
    "Date,Snow Depth (in)",
  ];
  const end = Math.floor(sc.nowMs / H) * H;
  for (let t = end - 340 * H; t <= end; t += H)
    lines.push(`${isoMin(t - (sc.source.dataOffsetH ?? 9) * H).replace("T", " ")},${sc.snotel(t)}`);
  return `${lines.join("\n")}\n`;
}
/** The JST date (YYYYMMDD) of an instant. */
export const jstDate = (ms: number): string =>
  isoMin(ms + 9 * H)
    .slice(0, 10)
    .replace(/-/g, "");
export function jmaBlock(sc: Scenario, date: string, hh: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const startJst = Date.parse(
    `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}T${hh}:00:00Z`,
  );
  for (let k = 0; k < 18; k++) {
    const tJst = startJst + k * 600_000;
    const key = isoMin(tJst).replace(/[-T:]/g, "").concat("00");
    const e: Record<string, unknown> = { prefNumber: 12, observationNumber: 471 };
    if (k % 6 === 0) {
      const s = sc.jma(tJst - 9 * H);
      if (s !== undefined) e["snow"] = s;
      e["precipitation1h"] = [0.5, 0];
    }
    out[key] = e;
  }
  return out;
}

/**
 * §11.14 A21: a one-station NWAC graph-data body (docs/oracle.md §20.18 shape: one series, snow_depth, raw, in,
 * decimals 0, points [[ms, inches | null]]) for the from..to of a request URL; null if the URL has no window.
 */
export function nwacJson(sc: Scenario, u: URL): string | null {
  const from = Date.parse(u.searchParams.get("from") ?? "");
  const to = Date.parse(u.searchParams.get("to") ?? "");
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  const id = sc.source.stationId;
  const f = sc.nwac ?? (() => 20);
  const points: [number, number | null][] = [];
  for (let t = Math.ceil(from / H) * H; t <= to; t += H) {
    const v = f(t);
    if (v !== undefined) points.push([t, v]);
  }
  return JSON.stringify({
    series: [
      {
        kind: "raw",
        key: `nwac:${id}`,
        stid: id,
        source: "nwac",
        stationName: sc.source.name,
        variable: "snow_depth",
        label: sc.source.name,
        unit: "in",
        decimals: 0,
        points,
      },
    ],
    aggregated: false,
    timezone: sc.source.tz,
  });
}

export interface Req {
  name: string;
  url: string;
  init: RequestInit | undefined;
  /** virtual ms: real elapsed time plus every injected sleep */
  t: number;
  status: number | null;
  body: Uint8Array | null;
}
export const reqName = (u: URL): string => {
  if (u.hostname === HOSTS.det) return "det";
  if (u.hostname === HOSTS.ens) return `ens:${u.searchParams.get("models") ?? "?"}`;
  if (u.hostname === HOSTS.snotel) return "snotel";
  if (u.hostname === HOSTS.nwac) return "nwac";
  const m = /\/(\d{8})_(\d{2})\.json$/.exec(u.pathname);
  if (u.hostname === HOSTS.jma && m !== null) return `jma:${m[1]!}_${m[2]!}`;
  return `other:${u.hostname}`;
};
/** The body the scenario serves for a request name (null = 404 for JMA). */
export function serve(sc: Scenario, name: string, u: URL): Response | Error {
  const o = sc.respond?.(name, u);
  if (o !== undefined) return o;
  const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
  if (name === "det") {
    const b = detBody(sc);
    sc.edit?.(name, b);
    return json(b);
  }
  if (name.startsWith("ens:")) {
    const m = name.slice(4) as EnsModel;
    if (!ENS_MODELS.includes(m)) return new Response("{}", { status: 400 });
    const b = ensBody(sc, m);
    sc.edit?.(name, b);
    return json(b);
  }
  if (name === "snotel") return new Response(snotelCsv(sc), { status: 200 });
  if (name === "nwac") {
    const b = nwacJson(sc, u);
    return b === null ? new Response("bad window", { status: 400 }) : new Response(b);
  }
  if (name.startsWith("jma:")) {
    const [date, hh] = name.slice(4).split("_") as [string, string];
    if (sc.jmaHeldAfter !== null && date <= sc.jmaHeldAfter)
      return new Response("<!DOCTYPE html><html><body>404 Not Found</body></html>", {
        status: 404,
      });
    return json(jmaBlock(sc, date, hh));
  }
  return new Error(`test: unexpected request ${u.href}`);
}

export interface Net {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  reqs: Req[];
  slept: number[];
}
export function fakeNet(sc: Scenario): Net {
  const reqs: Req[] = [];
  const slept: number[] = [];
  const t0 = performance.now();
  let virt = 0;
  const now = () => performance.now() - t0 + virt;
  const f = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : (input as Request).url;
    const u = new URL(url);
    const name = reqName(u);
    const r: Req = { name, url, init, t: now(), status: null, body: null };
    reqs.push(r);
    const res = serve(sc, name, u);
    if (res instanceof Error) throw res;
    const body = new Uint8Array(await res.clone().arrayBuffer());
    r.status = res.status;
    r.body = body;
    return res;
  };
  return {
    fetch: f,
    sleep: (ms: number) => {
      slept.push(ms);
      virt += ms;
      return Promise.resolve();
    },
    reqs,
    slept,
  };
}

export interface RunResult {
  code: number;
  out: string[];
  err: string[];
  all: string;
  net: Net;
}
/**
 * The chain hooks of A19.4 on ToolIo (learn only): base58 addresses in, index-aligned
 * `{owner (base58), data} | null` out; `assertCluster` runs once with config.cluster before reading.
 * Tests inject them (oracle/test/helpers/pricing-chain.ts `FakeChain`); without them learn builds them from RPC_URL.
 */
export interface ChainHooks {
  readMarkets: (addresses: string[]) => Promise<({ owner: string; data: Uint8Array } | null)[]>;
  assertCluster: (configCluster: string) => Promise<void>;
}
export async function runCli(
  argv: string[],
  o: {
    net?: Net;
    nowMs?: number;
    /** a moving clock (overrides nowMs) */
    clock?: () => number;
    chain?: ChainHooks;
    /** §11.14 A21.2: the per-host NWAC ledger file (ToolIo.nwacLedgerPath); default a fresh temp path */
    ledger?: string;
  } = {},
): Promise<RunResult> {
  const out: string[] = [];
  const err: string[] = [];
  const net =
    o.net ??
    ({
      fetch: (() => Promise.reject(new Error("test: no network expected"))) as typeof fetch,
      sleep: () => Promise.resolve(),
      reqs: [],
      slept: [],
    } satisfies Net);
  const io: AdminIo & {
    sleep: (ms: number) => Promise<void>;
    nwacLedgerPath: string;
  } & Partial<ChainHooks> = {
    argv,
    env: {},
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
    prompt: {
      isTTY: false,
      readLine: () => Promise.reject(new Error("test: no prompt expected")),
    },
    fetch: net.fetch,
    sleep: net.sleep,
    wallNowMs: o.clock ?? (() => o.nowMs ?? ALYESKA_NOW),
    // never the real $XDG_STATE_HOME in a test
    nwacLedgerPath: o.ledger ?? join(makeTmpDir("nwac-state"), "pow-pricing", "nwac-requests.json"),
    ...(o.chain === undefined
      ? {}
      : { readMarkets: o.chain.readMarkets, assertCluster: o.chain.assertCluster }),
  };
  const code = await (await cli()).run(io);
  return { code, out, err, all: [...out, ...err].join("\n"), net };
}
export function refusedLine(r: RunResult): string {
  const line = [...r.out, ...r.err].find((l) => l.startsWith("refused:"));
  if (line === undefined) throw new Error(`no "refused:" line in output:\n${r.all}`);
  return line;
}
/** Exit 2 with a `refused:` line containing `frag`. */
export function assertRefused(r: RunResult, frag: string): string {
  if (r.code !== 2) throw new Error(`exit ${r.code}, want 2 (refused: …${frag}…)\n${r.all}`);
  const line = refusedLine(r);
  if (!line.includes(frag)) throw new Error(`"${frag}" not in: ${line}`);
  return line;
}

// ---------------------------------------------------------------- environment for one run

export interface Env {
  dir: string;
  records: string;
  sources: string;
  /** <dir>/tbl/factors.json, with the history it is fitted from beside it (§11.14 A2) */
  table: string;
  tableBytes: Buffer;
  history: string;
  historyBytes: Buffer;
  /** §11.14 A21.3: <dir>/tbl/station-proxies.json (TEST_PROXIES), beside the table */
  proxies: string;
  proxiesBytes: Buffer;
  /** §11.14 A21.2: this env's "host" NWAC ledger, <dir>/state/pow-pricing/nwac-requests.json (not created) */
  ledger: string;
}
let cachedRealHistory: History | null = null;
/** The real data/history.json. */
export function realHistory(): History {
  cachedRealHistory ??= JSON.parse(readFileSync(DATA_HISTORY, "utf8")) as History;
  return cachedRealHistory;
}
let cachedRealFit: Factors | null = null;
/** The reference fit of the real data/history.json (independent of the tool). */
export function realFit(): Factors {
  cachedRealFit ??= refFit(JSON.parse(readFileSync(DATA_HISTORY, "utf8")) as History);
  return cachedRealFit;
}
/**
 * A temp run directory: records/, cfg/sources.yaml (+ lock), and tbl/ holding history.json and its
 * reference fit factors.json (A2: the table must be byte-equal to fit(history beside it)).
 */
export function makeEnv(h: History = realHistory(), sourcesFile = "sources.yaml"): Env {
  const dir = makeTmpDir("pricing");
  const records = join(dir, "records");
  mkdirSync(records, { recursive: true });
  const sources = writeSources(join(dir, "cfg"), sourcesFile);
  mkdirSync(join(dir, "tbl"));
  const historyPath = join(dir, "tbl", "history.json");
  const historyBytes = Buffer.from(jsonText(h));
  writeFileSync(historyPath, historyBytes);
  const tablePath = join(dir, "tbl", "factors.json");
  const tableBytes = Buffer.from(h === realHistory() ? jsonText(realFit()) : jsonText(refFit(h)));
  writeFileSync(tablePath, tableBytes);
  const proxiesPath = join(dir, "tbl", "station-proxies.json");
  writeFileSync(proxiesPath, TEST_PROXIES_BYTES);
  return {
    dir,
    records,
    sources,
    table: tablePath,
    tableBytes,
    history: historyPath,
    historyBytes,
    proxies: proxiesPath,
    proxiesBytes: TEST_PROXIES_BYTES,
    ledger: join(dir, "state", "pow-pricing", "nwac-requests.json"),
  };
}
/** Writes a reference pricing file and its raw bodies under <records>/pricing/. */
export function placePricing(
  records: string,
  ref: { name: string; bodies: Uint8Array[] },
  file: unknown,
): { path: string; text: string } {
  mkdirSync(join(records, "pricing", "raw"), { recursive: true });
  for (const b of ref.bodies) writeFileSync(join(records, "pricing", "raw", sha256hex(b)), b);
  const path = join(records, "pricing", ref.name);
  const text = jsonText(file);
  writeFileSync(path, text);
  return { path, text };
}
export function priceArgv(e: Env, sc: Scenario, extra: string[] = []): string[] {
  return [
    "price",
    "--source",
    String(sc.source.id),
    "--window-start",
    sc.wsLocal,
    "--window-end",
    sc.weLocal,
    "--records",
    e.records,
    "--sources",
    e.sources,
    "--table",
    e.table,
    ...extra,
  ];
}
export async function runPrice(e: Env, sc: Scenario, extra: string[] = []): Promise<RunResult> {
  return runCli(priceArgv(e, sc, extra), { net: fakeNet(sc), nowMs: sc.nowMs, ledger: e.ledger });
}
/** Every regular file under `dir`, relative, sorted. */
export function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (lstatSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p));
    }
  };
  walk(dir);
  return out.sort();
}
export const NAME_RE = /^\d{1,5}-\d{8}T\d{4}Z-\d{8}T\d{4}Z-\d{8}T\d{6}Z\.json$/;
/** The one pricing file written under <records>/pricing/. */
export function pricingFile(e: Env): {
  name: string;
  path: string;
  text: string;
  json: PricingFile;
} {
  const names = existsSync(join(e.records, "pricing"))
    ? readdirSync(join(e.records, "pricing")).filter((n) => NAME_RE.test(n))
    : [];
  if (names.length !== 1) throw new Error(`want one pricing file, got ${JSON.stringify(names)}`);
  const name = names[0]!;
  const path = join(e.records, "pricing", name);
  const text = readFileSync(path, "utf8");
  return { name, path, text, json: JSON.parse(text) as PricingFile };
}

// ---------------------------------------------------------------- the reference pricing (§11.3.1)

export interface ModelParts {
  model: string;
  hits: number;
  pairs: number;
  bps: number;
}
export interface Line {
  line_mm: number;
  why: string[];
  ens: ModelParts[];
  det: ModelParts[];
  /** §11.14 A25.1: the four-model mean F_mm with every residual, after `det` */
  mean: ModelParts;
  p_ens_bps: number;
  p_det_bps: number;
  /** §11.14 A25.1: after `p_det_bps` */
  p_mean_bps: number;
  opening_raw_bps: number;
  opening_bps: number;
  clamped: boolean;
}
export interface Anchor {
  local: string;
  at: string;
  mm: number | null;
  n_valid: number;
  why: string | null;
}
export interface PricingFile {
  kind: "pow.opening-odds/1";
  run_at: string;
  source_id: number;
  floor_mm: 10 | 20;
  station: {
    key: string;
    name: string;
    network: string;
    lat: number;
    lon: number;
    elevation_m: number;
  };
  tz: string;
  window: { start_local: string; end_local: string; start: string; end: string; n_days: number };
  lead_h: number;
  table: { version: number; sha256: string; n_days_table: string };
  forecast: {
    deterministic: { model: string; snow_mm: number; precip_mm: number; t_wet_c: number | null }[];
    F_mm: number;
    T_c: number | null;
    band: Band | null;
    ensemble: { model: string; members_mm: number[]; dropped: number }[];
  };
  factor: FactorOut["factor"];
  residuals: { from: string; values: number[] };
  lines: Line[];
  /** §11.14 A20.2: the fair line, right after `lines` */
  fair: { line_mm: number; label: string; grid: "inch" | "5cm"; p_raw_bps: number };
  /** §11.14 A22.3: right after `fair` */
  model_spread: ModelSpread;
  line_scan: {
    set: "ens" | "det" | "mean";
    model: string;
    nearest_50_mm: number;
    band_25_35_mm: number[];
  }[];
  station_check: {
    anchors: Anchor[];
    held_back_to: string | null;
    latest_mm: number | null;
    max_hs_mm: number;
  };
  blocks: { code: string; text: string }[];
  warnings: string[];
  decision: "open" | "do_not_open";
  responses: { name: string; url: string; status: number; bytes: number; sha256: string }[];
  /** §11.14 A13: the --line-cm values × 10, in the order given, deduplicated (position not specified) */
  requested_mm?: number[];
}
export const PRICING_KEYS = [
  "kind",
  "run_at",
  "source_id",
  "floor_mm",
  "station",
  "tz",
  "window",
  "lead_h",
  "table",
  "forecast",
  "factor",
  "residuals",
  "lines",
  "fair",
  "model_spread",
  "line_scan",
  "station_check",
  "blocks",
  "warnings",
  "decision",
  "responses",
];

const bodyJson = (r: Response | Error): Promise<OmBody> => {
  if (r instanceof Error) throw r;
  return r.json() as Promise<OmBody>;
};
/** JSON round trip: what a stored file holds (−0 → 0, key order kept). */
export const norm = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
/** protocol, host, decoded path and the ordered query pairs (encoding of `,` and `:` may differ). */
export function urlParts(url: string): unknown {
  const u = new URL(url);
  return {
    protocol: u.protocol,
    host: u.host,
    path: decodeURIComponent(u.pathname),
    query: [...u.searchParams.entries()],
  };
}
/**
 * A pricing file against the reference: keys in order and every value equal, except what §11 leaves
 * open: response names, URL encoding, the station_gap/small block texts, the lead warning text, and
 * n_valid of a no_data anchor.
 */
export function assertPricing(actual: PricingFile, want: PricingFile): void {
  const a = norm(actual);
  const w = norm(want);
  // §11.14 A2: the file also records history_sha256 (position not specified: top level or in `table`)
  const ar = a as unknown as Record<string, unknown>;
  const tbl = a.table as unknown as Record<string, unknown>;
  const hs = ar["history_sha256"] ?? tbl["history_sha256"];
  assert.ok(typeof hs === "string" && /^[0-9a-f]{64}$/.test(hs), "history_sha256 recorded");
  delete ar["history_sha256"];
  delete tbl["history_sha256"];
  // §11.14 A13: requested_mm (position not specified)
  assert.deepEqual(ar["requested_mm"], w.requested_mm ?? [], "requested_mm");
  delete ar["requested_mm"];
  delete (w as unknown as Record<string, unknown>)["requested_mm"];
  assert.deepEqual(Object.keys(a), PRICING_KEYS, "top-level keys in §11.3.1 order");
  const loose = new Set(["blocks", "warnings", "responses", "station_check"]);
  for (const k of PRICING_KEYS) {
    if (loose.has(k)) continue;
    assert.deepEqual(
      (a as unknown as Record<string, unknown>)[k],
      (w as unknown as Record<string, unknown>)[k],
      `pricing.${k}`,
    );
  }
  assert.deepEqual(
    a.blocks.map((b) => b.code),
    w.blocks.map((b) => b.code),
    "block codes",
  );
  a.blocks.forEach((b, i) => {
    // §11.14 A16.1: fewer than 3 mornings checked → `no_data` (text not specified)
    if (b.code === "no_data") assert.ok(b.text.length > 0);
    // §11.14 A20.3: the texts of the fair-line blocks are not specified
    else if (b.code === "fair_line_off" || b.code === "fair_line_under_10cm")
      assert.ok(b.text.length > 0);
    else if (b.code === "station_gap") assert.match(b.text, /^station has no depth at /);
    else if (b.code === "warm") {
      // A9: ASCII only; the exact ASCII form of `°C (≥ +0.5 °C)` is not specified
      assert.ok(b.text.startsWith(`warm storm: T = ${signed2(a.forecast.T_c!)} `), b.text);
    } else assert.equal(b.text, w.blocks[i]!.text, `block ${b.code}`);
  });
  assert.equal(a.warnings.length, w.warnings.length, `warnings: ${JSON.stringify(a.warnings)}`);
  // A16.1: `station_gap_old: <n> of the 4-14 day mornings had no depth (<dates>)` (order not specified)
  const old = (ws: string[]) => ws.filter((x) => x.startsWith("station_gap_old: "));
  assert.deepEqual(
    old(a.warnings).map((x) => x.split(" (")[0]),
    old(w.warnings).map((x) => x.split(" (")[0]),
    "station_gap_old warning",
  );
  for (const x of a.warnings) assert.match(x, /lead|^station_gap_old: /);
  for (const x of [...a.blocks.map((b) => b.text), ...a.warnings]) {
    assert.ok(isAscii(x), `A9: not ASCII: ${x}`);
    assert.ok(x.length <= 200, `A9: over 200 characters: ${x}`);
  }
  const sc = a.station_check;
  assert.deepEqual(Object.keys(sc), ["anchors", "held_back_to", "latest_mm", "max_hs_mm"]);
  assert.deepEqual(
    { ...sc, anchors: [] },
    { ...w.station_check, anchors: [] },
    "station_check fields",
  );
  assert.equal(sc.anchors.length, w.station_check.anchors.length, "anchors checked");
  sc.anchors.forEach((x, i) => {
    const y = w.station_check.anchors[i]!;
    assert.deepEqual(Object.keys(x), ["local", "at", "mm", "n_valid", "why"]);
    if (y.why === "no_data") assert.deepEqual({ ...x, n_valid: 0 }, y, `anchor ${i}`);
    else assert.deepEqual(x, y, `anchor ${i}`);
  });
  assert.equal(a.responses.length, w.responses.length, "responses");
  a.responses.forEach((r, i) => {
    const y = w.responses[i]!;
    assert.deepEqual(Object.keys(r), ["name", "url", "status", "bytes", "sha256"]);
    assert.equal(typeof r.name, "string");
    assert.deepEqual(urlParts(r.url), urlParts(y.url), `response ${i} url`);
    assert.deepEqual([r.status, r.bytes, r.sha256], [y.status, y.bytes, y.sha256], `response ${i}`);
  });
}
export const signed2 = (T: number): string => `${T >= 0 ? "+" : "-"}${Math.abs(T).toFixed(2)}`;
export const isAscii = (s: string): boolean =>
  Array.from({ length: s.length }, (_, i) => s.charCodeAt(i)).every((c) => c >= 0x20 && c < 0x7f);
export function bandOf(T: number | null): Band | null {
  if (T === null) return null;
  return T < -1.5 ? "cold" : T < 0.5 ? "mild" : "warm";
}
export const blockTextWarm = (T: number): string =>
  `warm storm: T = ${T >= 0 ? "+" : "-"}${Math.abs(T).toFixed(2)} °C (≥ +0.5 °C)`;

/** Expected URLs (query order of §11.6). */
export function detUrl(s: Src, sd: string, ed: string): string {
  return (
    `https://${HOSTS.det}/v1/forecast?latitude=${s.lat}&longitude=${s.lon}&elevation=${s.elev}` +
    `&hourly=snowfall,precipitation,temperature_2m&models=${DET_MODELS.join(",")}` +
    `&timezone=GMT&start_date=${sd}&end_date=${ed}`
  );
}
export function ensUrl(s: Src, m: string, sd: string, ed: string): string {
  return (
    `https://${HOSTS.ens}/v1/ensemble?latitude=${s.lat}&longitude=${s.lon}&elevation=${s.elev}` +
    `&hourly=snowfall&models=${m}&timezone=GMT&start_date=${sd}&end_date=${ed}`
  );
}
export const snotelUrlSuffix = "%7Cid=%22%22%7Cname/-340,0/SNWD::value";
export const jmaUrl = (s: Src, date: string, hh: string): string =>
  `https://${HOSTS.jma}/bosai/amedas/data/point/${s.stationId}/${date}_${hh}.json`;
/** §11.14 A21.2 / docs/oracle.md §20.18: the exact graph-data URL (ISO times with `:` as %3A). */
export function nwacUrl(s: Src, fromMs: number, toMs: number): string {
  const enc = (ms: number) => new Date(ms).toISOString().replaceAll(":", "%3A");
  return (
    `https://${HOSTS.nwac}/weather/graph-data?stations=nwac%3A${s.stationId}&vars=snow_depth` +
    `&from=${enc(fromMs)}&to=${enc(toMs)}&units=default`
  );
}
/**
 * An independent reading of an NWAC body (§20.18): exactly one series for this station (key, stid), variable
 * snow_depth, kind raw, unit in, decimals 0; points whole-hour ms strictly ascending, values whole inches or null;
 * mm = floor(inches x 254 / 10). Anything else rejects the body (null: the anchors get no_data).
 */
export function parseNwacRef(text: string, s: Src): Reading[] | null {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (/\d\.\d|\d[eE][+-]?\d/.test(text)) return null; // a non-integer number token anywhere
  const series = (j as { series?: unknown }).series;
  if (!Array.isArray(series) || series.length !== 1) return null;
  const e = series[0] as Record<string, unknown>;
  if (
    e["key"] !== `nwac:${s.stationId}` ||
    e["stid"] !== s.stationId ||
    e["variable"] !== "snow_depth" ||
    e["kind"] !== "raw" ||
    e["unit"] !== "in" ||
    e["decimals"] !== 0 ||
    !Array.isArray(e["points"])
  )
    return null;
  const out: Reading[] = [];
  let prev = -1;
  for (const p of e["points"] as unknown[]) {
    if (!Array.isArray(p) || p.length !== 2) return null;
    const [t, v] = p as [unknown, unknown];
    if (typeof t !== "number" || !Number.isInteger(t) || t % H !== 0 || t <= prev) return null;
    prev = t;
    if (v === null) continue;
    if (typeof v !== "number" || !Number.isInteger(v) || Math.abs(v) > 9999) return null;
    out.push({ at: t, mm: Math.floor((v * 254) / 10) });
  }
  return out;
}

/** The eligible day-boundary anchors (08:00 local), newest first (§11.4.7). */
export function eligibleAnchors(s: Src, nowMs: number): number[] {
  const out: number[] = [];
  for (let d = 0; d <= 16; d++) {
    const day = ymd(nowMs + 86_400_000 - d * 86_400_000);
    const a = instantMs(`${day} 08:00`, s.tz);
    if (nowMs - 14 * 24 * H <= a && a + 180 * 60_000 <= nowMs && !out.includes(a)) out.push(a);
  }
  return out.sort((x, y) => y - x);
}
export function parseSnotelRef(text: string, offsetH = 9): Reading[] | null {
  const out: Reading[] = [];
  let header = false;
  for (const raw of text.split("\n")) {
    const l = raw.replace(/\r$/, "");
    if (l.startsWith("#") || l === "") continue;
    if (!header) {
      header = true;
      continue;
    }
    const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2}),(.*)$/.exec(l);
    if (m === null) return null;
    const at = Date.parse(`${m[1]!}T${m[2]!}:${m[3]!}:00Z`) + offsetH * H;
    out.push({ at, mm: m[4] === "" ? null : decToMm(m[4]!, "in") });
  }
  return out;
}
function parseJmaRef(j: Record<string, { snow?: unknown }>): Reading[] {
  const out: Reading[] = [];
  for (const [k, v] of Object.entries(j)) {
    if (!k.endsWith("0000")) continue;
    const at =
      Date.parse(`${k.slice(0, 4)}-${k.slice(4, 6)}-${k.slice(6, 8)}T${k.slice(8, 10)}:00:00Z`) -
      9 * H;
    const s = v.snow as [number | null, number] | undefined;
    out.push({
      at,
      mm: s !== undefined && s[1] === 0 && s[0] !== null ? Math.floor(s[0] * 10) : null,
    });
  }
  return out;
}

export interface RefPricing {
  file: PricingFile;
  name: string;
  /** expected request names, in order */
  names: string[];
  /** response bodies in fetch order */
  bodies: Uint8Array[];
  exit: 0 | 3;
}
/**
 * The pricing file §11.3.1 for a scenario, computed independently. `responses[].name` uses this
 * helper's names (det, ens:<model>, snotel, jma:<date>_<HH>); tests compare names only loosely.
 */
export async function refPricing(
  sc: Scenario,
  tableBytes: Buffer,
  o: { lineCms?: number[]; region?: string; proxiesBytes?: Uint8Array } = {},
): Promise<RefPricing> {
  const s = sc.source;
  const table = JSON.parse(tableBytes.toString("utf8")) as Factors;
  const ws = wsMs(sc);
  const we = weMs(sc);
  const runAtSec = Math.floor(sc.nowMs / 1000);
  const nDays = Math.round((we - ws) / 86_400_000);
  const sd = ymd(ws);
  const ed = ymd(we);
  const hours = windowHours(ws, we);
  const responses: PricingFile["responses"] = [];
  const names: string[] = [];
  const bodies: Uint8Array[] = [];
  const get = async (name: string, url: string): Promise<Response | Error> => {
    const r = serve(sc, name, new URL(url));
    names.push(name);
    if (r instanceof Error) return r;
    const b = new Uint8Array(await r.clone().arrayBuffer());
    bodies.push(b);
    responses.push({ name, url, status: r.status, bytes: b.length, sha256: sha256hex(b) });
    return r;
  };
  // deterministic
  const det = await bodyJson(await get("det", detUrl(s, sd, ed)));
  const idx = new Map((det.hourly["time"] as string[]).map((t, i) => [t, i]));
  const at = (arr: unknown[], t: number) => arr[idx.get(isoMin(t))!] as number;
  const deterministic = DET_MODELS.map((m) => {
    let sn = 0;
    let p = 0;
    let pt = 0;
    let pw = 0;
    for (const t of hours) {
      const pv = at(det.hourly[`precipitation_${m}`]!, t);
      sn += at(det.hourly[`snowfall_${m}`]!, t);
      p += pv;
      if (pv > 0) {
        pt += pv * at(det.hourly[`temperature_2m_${m}`]!, t);
        pw += pv;
      }
    }
    return {
      model: m,
      snow_mm: r1(10 * sn),
      precip_mm: r1(p),
      t_wet_c: pw > 0 ? r2(pt / pw) : null,
    };
  });
  const F = r1(deterministic.reduce((a, d) => a + d.snow_mm, 0) / 4);
  const tw = deterministic.map((d) => d.t_wet_c).filter((t): t is number => t !== null);
  const T = tw.length === 0 ? null : r2(tw.reduce((a, b) => a + b, 0) / tw.length);
  const band = bandOf(T);
  const ensemble: PricingFile["forecast"]["ensemble"] = [];
  for (const m of ENS_MODELS) {
    const b = await bodyJson(await get(`ens:${m}`, ensUrl(s, m, sd, ed)));
    const ix = new Map((b.hourly["time"] as string[]).map((t, i) => [t, i]));
    const members: number[] = [];
    let dropped = 0;
    for (const k of Object.keys(b.hourly)) {
      if (!/^snowfall(_member\d{2})?$/.test(k)) continue;
      let sum = 0;
      let ok = true;
      for (const t of hours) {
        const v = b.hourly[k]![ix.get(isoMin(t))!];
        if (typeof v !== "number") ok = false;
        else sum += v;
      }
      if (ok) members.push(r1(10 * sum));
      else dropped += 1;
    }
    ensemble.push({ model: m, members_mm: members, dropped });
  }
  // factor
  const leadH = r2((ws / 1000 - runAtSec) / 3600);
  const fo = refFactor(table, {
    key: stationKey(s),
    nDays,
    band,
    ...(o.region === undefined ? {} : { region: o.region }),
    leadH,
    proxiesBytes: o.proxiesBytes ?? TEST_PROXIES_BYTES,
  });
  if (typeof fo === "string") throw new Error(`reference refused: ${fo}`);
  const logF = fo.factor.log_f;
  const res = fo.residuals.values;
  // lines
  const ensAdj = ensemble.map((e) => adjusted(logF, res, e.members_mm));
  const detAdj = deterministic.map((d) => adjusted(logF, res, [d.snow_mm]));
  const partsOf = (adj: number[][], models: readonly string[], L: number): ModelParts[] =>
    adj.map((a, i) => {
      const hits = countAtLeast(a, L);
      return {
        model: models[i]!,
        hits,
        pairs: a.length,
        bps: rhuBps(BigInt(hits), BigInt(a.length)),
      };
    });
  const ensAt = (L: number) => partsOf(ensAdj, ENS_MODELS, L);
  const detAt = (L: number) => partsOf(detAdj, DET_MODELS, L);
  // §11.14 A25.1: the mean part, hitsAt with totals = [F]
  const meanAt = (L: number): ModelParts => partsOf([adjusted(logF, res, [F])], ["mean"], L)[0]!;
  const scanEns = refScan(ensAt);
  const point = refPointLine(logF, F);
  const req = (o.lineCms ?? []).map((c) => 10 * c);
  // §11.14 A20.1/A20.2: the fair line and the fair-up lines on the station step grid (by units)
  const grid = refLineGrid(s.units);
  // §11.14 A25.3: the fair line follows the four-model mean P
  const fairSet = refFairLines(
    grid.lines.map((g) => g.line_mm),
    (L) => [meanAt(L)],
  );
  const fairLabel = grid.lines.find((g) => g.line_mm === fairSet.fair_mm)!.label;
  const all = [
    ...new Set([scanEns.nearest_50_mm, point, ...req, fairSet.fair_mm, ...fairSet.fair_up_mm]),
  ].sort((a, b) => a - b);
  const lines: Line[] = all.map((L) => {
    const why: string[] = [];
    if (L === scanEns.nearest_50_mm) why.push("nearest_50");
    if (L === point) why.push("point");
    if (req.includes(L)) why.push("requested");
    if (L === fairSet.fair_mm) why.push("fair");
    if (fairSet.fair_up_mm.includes(L)) why.push("fair_up");
    return { line_mm: L, why, ...lineAt(ensAt(L), detAt(L), meanAt(L)) };
  });
  const fair: PricingFile["fair"] = {
    line_mm: fairSet.fair_mm,
    label: fairLabel,
    grid: grid.grid,
    p_raw_bps: meanAt(fairSet.fair_mm).bps, // §11.14 A25.3: the fair line's p_mean_bps
  };
  const line_scan: PricingFile["line_scan"] = [
    { set: "ens", model: "pooled", ...scanEns },
    { set: "det", model: "pooled", ...refScan(detAt) },
    // §11.14 A25.4: after the pooled det entry
    { set: "mean", model: "mean", ...refScan((L) => [meanAt(L)]) },
    ...ENS_MODELS.map((m, i) => ({
      set: "ens" as const,
      model: m,
      ...refScan((L) => [ensAt(L)[i]!]),
    })),
    ...DET_MODELS.map((m, i) => ({
      set: "det" as const,
      model: m,
      ...refScan((L) => [detAt(L)[i]!]),
    })),
  ];
  // station
  const eligible = eligibleAnchors(s, sc.nowMs);
  const anchors: Anchor[] = [];
  let heldBackTo: string | null = null;
  const anchorRow = (a: number, rs: Reading[] | null): Anchor => {
    const local = localText(a, s.tz);
    const atS = String(a / 1000);
    if (rs === null) return { local, at: atS, mm: null, n_valid: 0, why: "no_data" };
    const v = refAnchor(rs, a, s.maxHs);
    return "mm" in v
      ? { local, at: atS, mm: v.mm, n_valid: v.n_valid, why: null }
      : { local, at: atS, mm: null, n_valid: v.n_valid, why: v.why };
  };
  if (s.network === "nrcs-snotel") {
    const r = await get(
      "snotel",
      `https://${HOSTS.snotel}/reportGenerator/view_csv/customSingleStationReport/hourly/start_of_period/${encodeURIComponent(s.stationId)}${snotelUrlSuffix}`,
    );
    const rs =
      r instanceof Error || r.status !== 200
        ? null
        : parseSnotelRef(await r.text(), s.dataOffsetH ?? 9);
    for (const a of eligible) anchors.push(anchorRow(a, rs));
  } else if (s.network === "nwac") {
    // §11.14 A21.2: one request, FROM_ISO = the oldest eligible anchor - 120 min, TO_ISO = the run hour
    const r = await get("nwac", nwacUrl(s, eligible.at(-1)! - 2 * H, Math.floor(sc.nowMs / H) * H));
    const rs = r instanceof Error || r.status !== 200 ? null : parseNwacRef(await r.text(), s);
    for (const a of eligible) anchors.push(anchorRow(a, rs));
  } else {
    for (const a of eligible.slice(0, 8)) {
      const date = jstDate(a);
      let stop = false;
      let failed = false;
      const rs: Reading[] = [];
      for (const hh of ["09", "06"]) {
        const r = await get(`jma:${date}_${hh}`, jmaUrl(s, date, hh));
        if (!(r instanceof Error) && r.status === 404) {
          stop = true;
          break;
        }
        if (r instanceof Error || r.status !== 200) failed = true;
        else rs.push(...parseJmaRef((await r.json()) as Record<string, { snow?: unknown }>));
      }
      if (stop) {
        heldBackTo = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`;
        break;
      }
      anchors.push(anchorRow(a, failed ? null : rs));
    }
  }
  const latest = anchors.find((x) => x.mm !== null)?.mm ?? null;
  // blocks
  const blocks: PricingFile["blocks"] = [];
  if (band === "warm") blocks.push({ code: "warm", text: blockTextWarm(T!) });
  if (T === null) blocks.push({ code: "no_precip", text: "no precipitation in any model" });
  if (F < 100)
    blocks.push({
      code: "small",
      text: `forecast ${(Math.floor(F) / 10).toFixed(1)} cm is under 10 cm`,
    });
  // §11.14 A16.1: a gap in the last 3 mornings blocks; 4-14 mornings back only warns;
  // fewer than 3 mornings checked blocks as `no_data`
  const gaps = anchors.slice(0, 3).filter((x) => x.mm === null);
  const oldGaps = anchors.slice(3).filter((x) => x.mm === null);
  if (anchors.length < 3)
    blocks.push({
      code: "no_data",
      text: `the station site holds only ${anchors.length} mornings`,
    });
  else if (gaps.length > 0)
    blocks.push({
      code: "station_gap",
      text: `station has no depth at ${gaps.map((g) => g.local).join(", ")} (${gaps.map((g) => g.why ?? "").join(", ")})`,
    });
  if (latest !== null && latest >= s.maxHs - 300)
    blocks.push({
      code: "near_max",
      text: `snow depth ${latest} mm is within 300 mm of the sensor maximum ${s.maxHs} mm`,
    });
  // §11.14 A20.3: appended after the existing blocks
  blocks.push(...refFairBlocks(fair.line_mm, fair.label, [meanAt(fair.line_mm)]));
  const warnings = leadH > 60 ? [`lead ${leadH} h: the table is for 1-2 days ahead`] : [];
  if (oldGaps.length > 0)
    warnings.push(
      `station_gap_old: ${oldGaps.length} of the 4-14 day mornings had no depth (${oldGaps.map((g) => g.local.slice(0, 10)).join(", ")})`,
    );
  const file: PricingFile = {
    kind: "pow.opening-odds/1",
    run_at: isoSec(runAtSec * 1000),
    source_id: s.id,
    floor_mm: s.floorMm ?? 20, // sources.yaml fixture: no depth_floor_mm (20); sources-nwac.yaml: 10
    station: {
      key: stationKey(s),
      name: s.name,
      network: s.network,
      lat: s.lat,
      lon: s.lon,
      elevation_m: s.elev,
    },
    tz: s.tz,
    window: {
      start_local: sc.wsLocal,
      end_local: sc.weLocal,
      start: String(ws / 1000),
      end: String(we / 1000),
      n_days: nDays,
    },
    lead_h: leadH,
    table: { version: table.version, sha256: sha256hex(tableBytes), n_days_table: String(nDays) },
    forecast: { deterministic, F_mm: F, T_c: T, band, ensemble },
    factor: fo.factor,
    residuals: fo.residuals,
    lines,
    fair,
    model_spread: refModelSpread(deterministic),
    line_scan,
    station_check: { anchors, held_back_to: heldBackTo, latest_mm: latest, max_hs_mm: s.maxHs },
    blocks,
    warnings,
    decision: blocks.length === 0 ? "open" : "do_not_open",
    responses,
    requested_mm: [...new Set(req)],
  };
  return {
    file,
    name: pricingName(s.id, ws, we, runAtSec * 1000),
    names,
    bodies,
    exit: blocks.length === 0 ? 0 : 3,
  };
}
export interface ModelSpread {
  min: { model: string; cm: number };
  max: { model: string; cm: number };
  ratio: number;
}
/**
 * §11.14 A22.3: over the four deterministic window totals in the fixed order, cm = r1(snow_mm / 10); min and max
 * on those cm, ties -> the first model; ratio = r2(max / max(min, 1 cm)).
 */
export function refModelSpread(det: readonly { model: string; snow_mm: number }[]): ModelSpread {
  const cm = det.map((d) => ({ model: d.model, cm: r1(d.snow_mm / 10) }));
  let lo = cm[0]!;
  let hi = cm[0]!;
  for (const x of cm.slice(1)) {
    if (x.cm < lo.cm) lo = x;
    if (x.cm > hi.cm) hi = x;
  }
  return {
    min: { model: lo.model, cm: lo.cm },
    max: { model: hi.model, cm: hi.cm },
    ratio: r2(hi.cm / Math.max(lo.cm, 1)),
  };
}
export function lineAt(
  ens: ModelParts[],
  det: ModelParts[],
  mean: ModelParts,
): Omit<Line, "line_mm" | "why"> {
  const pe = pooled(ens);
  const pd = pooled(det);
  // §11.14 A25.2: the opening is the four-model mean P; the A22 blend and the ensemble are information only
  const raw = rhuBps(BigInt(mean.hits), BigInt(mean.pairs));
  const open = clamp(raw);
  return {
    ens,
    det,
    mean,
    p_ens_bps: rhuBps(pe.num, pe.den),
    p_det_bps: rhuBps(pd.num, pd.den),
    p_mean_bps: raw,
    opening_raw_bps: raw,
    opening_bps: open,
    clamped: open !== raw,
  };
}
/** Recomputes one line from a pricing file's own stored numbers (attach step 3). */
export function lineFromFile(p: PricingFile, L: number): Omit<Line, "line_mm" | "why"> {
  const logF = p.factor.log_f;
  const res = p.residuals.values;
  const mk = (model: string, totals: number[]): ModelParts => {
    const hits = refHits(logF, res, totals, L);
    const pairs = totals.length * res.length;
    return { model, hits, pairs, bps: rhuBps(BigInt(hits), BigInt(pairs)) };
  };
  return lineAt(
    p.forecast.ensemble.map((e) => mk(e.model, e.members_mm)),
    p.forecast.deterministic.map((d) => mk(d.model, [d.snow_mm])),
    mk("mean", [p.forecast.F_mm]), // §11.14 A25.1
  );
}
export const pricingName = (id: number, ws: number, we: number, runAtMs: number): string =>
  `${id}-${compact(ws, false)}-${compact(we, false)}-${compact(runAtMs, true)}.json`;

// ---------------------------------------------------------------- records and the attach block (§11.3.2)

export function marketRecord(o: {
  id: number;
  sourceId?: number;
  wsLocal?: string;
  weLocal?: string;
  ws: number;
  we: number;
  thresholdMm?: number;
  openingBps?: number;
  writtenAt: string;
  rulesHash?: string;
}): Record<string, unknown> {
  return {
    kind: "pow.create-market/1",
    cluster: "devnet",
    program_id: "Pow1111111111111111111111111111111111111111",
    market: `Market${o.id}111111111111111111111111111111111`,
    market_id: String(o.id),
    state: "seeded",
    inputs: {
      source_id: o.sourceId ?? 410,
      backup_source_id: null,
      resort: "Alyeska",
      tz: "America/Anchorage",
      window_start_local: o.wsLocal ?? "2026-12-02 08:00",
      window_end_local: o.weLocal ?? "2026-12-05 08:00",
      window_start: String(o.ws / 1000),
      window_end: String(o.we / 1000),
      threshold_mm: o.thresholdMm ?? 200,
      opening_p_bps: o.openingBps ?? 5000,
      low_confidence: false,
      seed: "500000000",
    },
    config: {
      admin: "Admin111111111111111111111111111111111111111",
      dispute_window: "43200",
      dispute_bond: "5000000",
    },
    rules_version: "v4",
    rules_text: "pow.markets rules v4\n",
    rules_hash: o.rulesHash ?? "ab".repeat(32),
    txs: { create_market: "SigCreate", seed_liquidity: "SigSeed" },
    written_at: o.writtenAt,
  };
}
const quant = (sorted: number[], p: number): number =>
  sorted[Math.max(1, Math.ceil((p / 100) * sorted.length)) - 1]!;
export function refAttachBlock(
  p: PricingFile,
  pricingText: string,
  pricingRel: string,
  record: Record<string, unknown>,
  attachedAt: string,
): Record<string, unknown> {
  const inputs = record["inputs"] as { threshold_mm: number; opening_p_bps: number };
  const L = inputs.threshold_mm;
  const atT = lineFromFile(p, L);
  return {
    kind: "pow.opening-odds-attach/1",
    pricing_file: pricingRel,
    pricing_sha256: sha256hex(pricingText),
    floor_mm: p.floor_mm,
    run_at: p.run_at,
    lead_h: p.lead_h,
    table_version: p.table.version,
    table_sha256: p.table.sha256,
    responses_sha256: p.responses.map((r) => r.sha256),
    station_key: p.station.key,
    region: p.factor.region,
    n_days: p.window.n_days,
    F_mm: p.forecast.F_mm,
    models_mm: Object.fromEntries(p.forecast.deterministic.map((d) => [d.model, d.snow_mm])),
    T_c: p.forecast.T_c,
    band: p.forecast.band,
    // §11.14 A22.3: carried with the forecast numbers (position not specified by A22; after band)
    model_spread: p.model_spread,
    ensemble_quantiles_mm: p.forecast.ensemble.map((e) => {
      const s = [...e.members_mm].sort((a, b) => a - b);
      return {
        model: e.model,
        n: s.length,
        p10: quant(s, 10),
        p50: quant(s, 50),
        p90: quant(s, 90),
      };
    }),
    factor: {
      how: p.factor.how,
      station_n: p.factor.station_n,
      region: p.factor.region,
      same_day: p.factor.same_day,
      log_f: p.factor.log_f,
      f: p.factor.f,
      // §11.14 A21.3: an nwac file's block carries station_proxy; SNOTEL/JMA blocks are unchanged
      ...(p.station.network === "nwac" ? { station_proxy: p.factor.station_proxy ?? null } : {}),
    },
    lines: p.lines.map((l) => ({
      line_mm: l.line_mm,
      why: l.why,
      p_ens_bps: l.p_ens_bps,
      p_det_bps: l.p_det_bps,
      opening_raw_bps: l.opening_raw_bps,
      opening_bps: l.opening_bps,
      clamped: l.clamped,
    })),
    at_threshold: { line_mm: L, ...atT },
    market_opening_p_bps: inputs.opening_p_bps,
    // §11.14 A20.6 (position in the block not specified; deepEqual ignores key order)
    opening_rule: refOpeningRule(p, L),
    decision: p.decision,
    blocks: p.blocks,
    attached_at: attachedAt,
  };
}
