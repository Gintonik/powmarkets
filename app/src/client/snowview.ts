// What the goal bar and the forecast chart show for a market (display only: forecasts never touch quotes or guards, W10).
import type { ForecastResponse, MarketSummary } from "../lib/api-types.ts";
import { forecastList, type ModelTotal } from "../lib/goal.ts";
import { forecastTiming } from "../lib/forecast-timing.ts";

const finalPhases = new Set(["result_in", "challenged", "settled_yes", "settled_no", "called_off"]);

/** Snow counted so far in the window, mm (the reported result once it is in); null before anything counts. */
export function soFarMmOf(m: MarketSummary): number | null {
  const s = m.snow_so_far;
  if (m.report && finalPhases.has(m.phase) && m.phase !== "called_off") return m.report.value_mm;
  if ((s.status === "reported" || s.status === "feed_stale") && s.window_total_mm !== null) return s.window_total_mm;
  if (m.phase === "called_off" && s.window_total_mm !== null) return s.window_total_mm;
  return null;
}

/** The depth "so far" is provisional until the day closes (never once a result is in). */
export function provisionalOf(m: MarketSummary): boolean {
  return !m.report && m.snow_so_far.provisional === true && soFarMmOf(m) !== null;
}

/** "More snow: from Tue evening, heaviest Wed" (lib/forecast-timing.ts) while the market runs, before and during
 *  the window; null after it, once a result is in, or with no usable forecast. Display only. */
export function forecastTimingOf(m: MarketSummary, fc: ForecastResponse | null, nowS: number): string | null {
  if (finalPhases.has(m.phase) || !fc || (fc.status !== "ok" && fc.status !== "stale")) return null;
  const tz = m.source?.tz;
  if (!tz || !fc.models || !fc.steps) return null;
  return forecastTiming({ models: fc.models, steps: fc.steps, tz, nowS, windowEnd: m.window_end });
}

/** Each model's total for the window while the market is still running; empty once a result is in or with no forecast. */
export function modelTotalsOf(m: MarketSummary, fc: ForecastResponse | null): ModelTotal[] {
  if (finalPhases.has(m.phase) || !fc || (fc.status !== "ok" && fc.status !== "stale")) return [];
  return forecastList(fc.models);
}

export interface EnsembleBands {
  steps: number[];
  p10: number[];
  p90: number[];
}

/** Per-step 10th / 90th percentile of the ensemble's running totals (cm). Null when there is nothing usable. */
export function ensembleBands(fc: ForecastResponse | null): EnsembleBands | null {
  if (!fc || (fc.status !== "ok" && fc.status !== "stale")) return null;
  const runs = fc.ensemble?.cumulative_cm ?? [];
  const steps = fc.steps ?? [];
  if (runs.length < 3 || steps.length < 2) return null;
  if (!steps.every((t) => Number.isFinite(t))) return null;
  if (!runs.every((r) => r.length === steps.length && r.every((v) => Number.isFinite(v) && v >= 0))) return null;
  const q = (i: number, p: number) => {
    const col = runs.map((r) => r[i] as number).sort((a, b) => a - b);
    return col[Math.round(p * (col.length - 1))] as number;
  };
  const at = (p: number) => steps.map((_, i) => q(i, p));
  return { steps, p10: at(0.1), p90: at(0.9) };
}
