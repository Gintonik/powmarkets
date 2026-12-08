// The home page's order for open and paused markets, the grid and the featured card alike (// "measuring first"): markets whose snow window is running come first, closest to finishing at the top; then the
// ones not started yet, starting soonest first; ties: most traded, then market id. Display only.
import type { MarketSummary } from "./api-types.ts";

export type Ordered = Pick<MarketSummary, "market_id" | "window_start" | "window_end" | "volume_usdc">;

/** Traded volume in micro-powUSD; unreadable or missing counts as none. */
export function volumeOf(m: Pick<MarketSummary, "volume_usdc">): bigint {
  try {
    return m.volume_usdc === null ? 0n : BigInt(m.volume_usdc);
  } catch {
    return 0n;
  }
}

/** 0: measuring now (window_start <= now < window_end); 1: not started; 2: window over, waiting for its result. */
export function windowStage(m: Ordered, now: number): 0 | 1 | 2 {
  if (now < m.window_start) return 1;
  return now < m.window_end ? 0 : 2;
}

/** Compare two markets for the home page at chain time `now` (unix seconds). */
export function measuringFirst(a: Ordered, b: Ordered, now: number): number {
  const sa = windowStage(a, now);
  const sb = windowStage(b, now);
  if (sa !== sb) return sa - sb;
  // measuring (and over): closest to finishing first; not started: starting soonest first
  const d = sa === 1 ? a.window_start - b.window_start : a.window_end - b.window_end;
  if (d !== 0) return d;
  const v = volumeOf(b) - volumeOf(a);
  if (v !== 0n) return v > 0n ? 1 : -1;
  const ia = Number(a.market_id);
  const ib = Number(b.market_id);
  if (Number.isFinite(ia) && Number.isFinite(ib) && ia !== ib) return ia - ib;
  return a.market_id.localeCompare(b.market_id);
}

/** A sorted copy. */
export function sortMeasuringFirst<T extends Ordered>(ms: readonly T[], now: number): T[] {
  return [...ms].sort((a, b) => measuringFirst(a, b, now));
}
