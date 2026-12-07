// The fit (docs/pricing.md §11.5): history.json -> factors.json. Pure. The table is only ever made
// by this function (the `fit` and `learn` commands); nobody edits it by hand.
import { createHash } from "node:crypto";
import { canonical } from "../../src/parser-id.ts";
import { lr, median, r6 } from "./maths.ts";
import { BANDS, validateHistory, type Factors, type HistoryRow, type TableN } from "./schema.ts";

/** The shrinkage weight K of the research (analyze2.py section O). */
export const SHRINK_K = 15;

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sortedEntries = <T>(m: Map<string, T>): [string, T][] =>
  [...m.entries()].sort((a, b) => cmpStr(a[0], b[0]));
const push = <T>(m: Map<string, T[]>, k: string, v: T): void => {
  const l = m.get(k);
  if (l === undefined) m.set(k, [v]);
  else l.push(v);
};

function tableFor(rows: readonly HistoryRow[]): TableN {
  const x = (r: HistoryRow): number => lr(r.obs_mm, r.fc_mean_mm);
  const pooledLog = median(rows.map(x));
  const band: TableN["band"] = {};
  for (const b of BANDS) {
    const xb = rows.filter((r) => r.band === b).map(x);
    if (xb.length > 0) band[b] = { n: xb.length, adj_log: r6(median(xb) - pooledLog) };
  }
  const byRegion = new Map<string, number[]>();
  const byStation = new Map<string, HistoryRow[]>();
  for (const r of rows) {
    if (r.region !== "none") push(byRegion, r.region, x(r));
    push(byStation, r.key, r);
  }
  const regions: TableN["regions"] = {};
  const residuals: TableN["residuals"] = {
    pooled: rows.map((r) => r6(x(r) - pooledLog)).sort((a, b) => a - b),
  };
  for (const [region, xs] of sortedEntries(byRegion)) {
    const m = median(xs);
    const n = xs.length;
    regions[region] = {
      n,
      median_log: r6(m),
      shrunk_log: r6((n * m + SHRINK_K * pooledLog) / (n + SHRINK_K)),
    };
    if (n >= SHRINK_K) residuals[region] = xs.map((v) => r6(v - m)).sort((a, b) => a - b);
  }
  const stations: TableN["stations"] = {};
  for (const [key, rs] of sortedEntries(byStation)) {
    const bands: TableN["stations"][string]["bands"] = {};
    for (const b of BANDS) {
      const xb = rs.filter((r) => r.band === b).map(x);
      if (xb.length > 0) bands[b] = { n: xb.length, median_log: r6(median(xb)) };
    }
    stations[key] = { n: rs.length, bands };
  }
  return { n: rows.length, pooled_log: r6(pooledLog), band, regions, stations, residuals };
}

/** The sha256 (hex) of the canonical JSON of a parsed history. */
export const historySha256 = (history: unknown): string =>
  createHash("sha256").update(canonical(history), "utf8").digest("hex");

/** fit(history) -> factors. The input is validated first (a malformed history is refused). */
export function fit(historyInput: unknown): Factors {
  const history = validateHistory(historyInput);
  const stationRegion = new Map<string, { region: string }>();
  for (const r of history.rows) stationRegion.set(r.key, { region: r.region });
  const tables: Factors["tables"] = {};
  for (const n of [1, 2, 3, 4]) {
    const rows = history.rows.filter((r) => r.n_days === n);
    if (rows.length > 0) tables[String(n)] = tableFor(rows);
  }
  return {
    format: "pow.pricing-factors/1",
    version: history.version,
    fitted_on: history.fitted_on,
    history_sha256: historySha256(history),
    stations: Object.fromEntries(sortedEntries(stationRegion)),
    tables,
  };
}
