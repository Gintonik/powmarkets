// Which open market the home page features (display only).
import type { MarketSummary } from "./api-types.ts";

function vol(m: MarketSummary): bigint {
  try {
    return m.volume_usdc === null ? 0n : BigInt(m.volume_usdc);
  } catch {
    return 0n;
  }
}

/** A depth-gain market. A new-snow report market is featured only when no depth-gain one can be. */
const isDepth = (m: MarketSummary): boolean => m.source?.metric === "DEPTH_GAIN";

/** The market to feature: open before paused; within each, depth-gain markets before new-snow report ones; then
 *  closing soonest (window_end, as "Closes in"), most traded as the tie-breaker (it was most
 *  traded, then closing soonest). Never one whose rules don't check (those are off the site). */
export function pickFeatured(ms: readonly MarketSummary[]): MarketSummary | null {
  const rank = (a: MarketSummary, b: MarketSummary) => {
    if (a.window_end !== b.window_end) return a.window_end - b.window_end;
    const d = vol(b) - vol(a);
    if (d !== 0n) return d > 0n ? 1 : -1;
    return a.market_id.localeCompare(b.market_id);
  };
  const best = (phase: MarketSummary["phase"]): MarketSummary | null => {
    const all = ms.filter((m) => m.phase === phase && m.rules_status === "ok");
    const depth = all.filter(isDepth);
    return (depth.length > 0 ? depth : all).sort(rank)[0] ?? null;
  };
  return best("open") ?? best("paused");
}
