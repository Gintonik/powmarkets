// Which open market the home page features (display only).
import type { MarketSummary } from "./api-types.ts";
import { measuringFirst } from "./market-order.ts";

/** A depth-gain market. A new-snow report market is featured only when no depth-gain one can be. */
const isDepth = (m: MarketSummary): boolean => m.source?.metric === "DEPTH_GAIN";

/** The market to feature: open before paused; within each, depth-gain markets before new-snow report ones; then the
 *  grid's order at chain time `now` (lib/market-order.ts: measuring first, closest to finishing at
 *  the top; it was closing soonest, which featured markets that hadn't started). Never one whose rules don't check
 *  (those are off the site). */
export function pickFeatured(ms: readonly MarketSummary[], now: number): MarketSummary | null {
  const best = (phase: MarketSummary["phase"]): MarketSummary | null => {
    const all = ms.filter((m) => m.phase === phase && m.rules_status === "ok");
    const depth = all.filter(isDepth);
    return [...(depth.length > 0 ? depth : all)].sort((a, b) => measuringFirst(a, b, now))[0] ?? null;
  };
  return best("open") ?? best("paused");
}
