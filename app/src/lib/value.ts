// Display values of holdings at a price (profiles; never a quote).

/** Shares at a YES price in basis points: YES at p, NO at 1 - p (micro-USD, floor). */
export function sharesWorth(yes: bigint, no: bigint, priceYesBps: bigint): bigint {
  return (yes * priceYesBps + no * (10_000n - priceYesBps)) / 10_000n;
}

/** A pool share: its share of the reserves (y, n of total t), valued at the price. 0 for an empty pool. */
export function lpWorth(lp: bigint, y: bigint, n: bigint, t: bigint, priceYesBps: bigint): bigint {
  if (lp <= 0n || t <= 0n) return 0n;
  return sharesWorth((lp * y) / t, (lp * n) / t, priceYesBps);
}
