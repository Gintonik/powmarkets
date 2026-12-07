// Test oracle for docs/oracle.md §18.8a (set-opening-price): the program's integer math (ref-amm port
// of programs/pow_markets/src/math.rs) and the minimal amount_in that lands the YES price n/(y+n)
// within ±1 percentage point of the target. Written from the spec, independent of the tool.
import {
  quoteBuySplit,
  seedReserves,
  type BuySplit,
} from "../../../services/relay/test/helpers/ref-amm.ts";

export type Side = "yes" | "no";
export interface Pool {
  y: bigint;
  n: bigint;
  feeBps: bigint;
  shareBps: bigint;
}

/** Reserves and LP supply exactly as seed_liquidity leaves them. */
export function seeded(seed: bigint, pBps: bigint): { y: bigint; n: bigint; lp: bigint } {
  const r = seedReserves(seed, pBps);
  if (r === null) throw new Error(`seed_reserves(${seed}, ${pBps}) is None`);
  return { y: r[0], n: r[1], lp: seed };
}

/** ±1 pp band, inclusive: (pct−1)/100 ≤ n/(y+n) ≤ (pct+1)/100, in integers. */
export function inBand(y: bigint, n: bigint, pct: bigint): boolean {
  return (pct - 1n) * (y + n) <= 100n * n && 100n * n <= (pct + 1n) * (y + n);
}

/** The program's buy on `side`: new (y, n) and the quote, or null when the program refuses. */
export function buy(
  p: Pool,
  side: Side,
  amountIn: bigint,
): { y: bigint; n: bigint; q: BuySplit } | null {
  const [sr, or] = side === "yes" ? [p.y, p.n] : [p.n, p.y];
  const q = quoteBuySplit(amountIn, sr, or, p.feeBps, p.shareBps);
  if (q === null) return null;
  return side === "yes"
    ? { y: q.new_reserve_bought, n: q.new_reserve_other, q }
    : { y: q.new_reserve_other, n: q.new_reserve_bought, q };
}

/** The side that moves the price toward the target, or null when already within ±1 pp. */
export function sideFor(p: Pool, pct: bigint): Side | null {
  if (inBand(p.y, p.n, pct)) return null;
  return 100n * p.n > pct * (p.y + p.n) ? "no" : "yes";
}

/** |n/(y+n) − pct/100| as a fraction num/den (den > 0), for exact comparison. */
const dist = (y: bigint, n: bigint, pct: bigint): [bigint, bigint] => {
  const d = 100n * n - pct * (y + n);
  return [d < 0n ? -d : d, 100n * (y + n)];
};
const closer = (a: [bigint, bigint], b: [bigint, bigint]): boolean => a[0] * b[1] < b[0] * a[1];

/**
 * §18.8a item 4 (rev.): the amount_in whose post-trade price is closest to the target (ties: the
 * smaller amount), within the band. Binary search for the first amount at or past the target, then
 * an exact scan of `radius` amounts on both sides (integer rounding can make the price wobble).
 */
export function closestAmount(
  p: Pool,
  pct: bigint,
  radius = 2_000n,
): { side: Side; amountIn: bigint; out: bigint; fee: bigint; y: bigint; n: bigint } {
  const side = sideFor(p, pct);
  if (side === null) throw new Error("already in band");
  const past = (a: bigint): boolean => {
    const r = buy(p, side, a);
    if (r === null) return false;
    return side === "no" ? 100n * r.n <= pct * (r.y + r.n) : 100n * r.n >= pct * (r.y + r.n);
  };
  let hi = 1n;
  while (!past(hi)) {
    hi *= 2n;
    if (hi > 1n << 50n) throw new Error("target unreachable");
  }
  let lo = 1n;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if (past(mid)) hi = mid;
    else lo = mid + 1n;
  }
  let best: { a: bigint; d: [bigint, bigint] } | null = null;
  const from = lo - radius < 1n ? 1n : lo - radius;
  for (let a = from; a <= lo + radius; a++) {
    const r = buy(p, side, a);
    if (r === null || !inBand(r.y, r.n, pct)) continue;
    const d = dist(r.y, r.n, pct);
    if (best === null || closer(d, best.d)) best = { a, d };
  }
  if (best === null) throw new Error("no amount in band near the target");
  const r = buy(p, side, best.a)!;
  return { side, amountIn: best.a, out: r.q.out, fee: r.q.fee, y: r.y, n: r.n };
}

/** floor(10000 · n / (y+n)). */
export const yesBps = (y: bigint, n: bigint): bigint => (10_000n * n) / (y + n);
