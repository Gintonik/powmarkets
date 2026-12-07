// Buys over 15% price impact are refused (lib/impact.ts). Instead of a dead end, the panel offers the largest amount
// this pool takes. Whole cents, found by bisection over the same quote and impact formulas. Pure.
import { buyImpactBps, IMPACT_BLOCK_BPS } from "./impact.ts";
import { buyPlan, type PoolState, type Side } from "./trade.ts";

const MIN = 1_000_000n; // $1, the smallest bet
const MAX = 1_000_000_000_000n; // $1,000,000

const okAt = (pool: PoolState, side: Side, a: bigint, bought: bigint, other: bigint): boolean => {
  const p = buyPlan(pool, side, a, 100);
  return p !== null && buyImpactBps(p.quote, a, bought, other) <= IMPACT_BLOCK_BPS;
};

/** The largest buy (micro-USDC, whole cents) at or under the block limit; null when even $1 is too big. */
export function maxBuy(pool: PoolState, side: Side, bought: bigint, other: bigint): bigint | null {
  if (!okAt(pool, side, MIN, bought, other)) return null;
  let lo = MIN / 10_000n; // in cents
  let hi = MAX / 10_000n;
  if (okAt(pool, side, hi * 10_000n, bought, other)) return MAX;
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (okAt(pool, side, mid * 10_000n, bought, other)) lo = mid;
    else hi = mid;
  }
  return lo * 10_000n;
}
