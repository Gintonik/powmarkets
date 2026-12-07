// Add liquidity: what you get for a deposit, in plain dollars. When the pool isn't at 50/50, part
// of a deposit comes straight back as YES or NO shares (they land in My bets); the rest is your pool share. Nothing is
// lost: pool share + shares back ≈ what you put in. Pure.
import { quoteRemoveLiquidity, type AddLiquidityQuote } from "./amm.ts";

/** Liquidity providers' cut of every trade: the fee less the protocol's share, as "1.5%" (fee 2%, 25% to the protocol). */
export function lpFeeText(feeBps: number, shareBps: number): string {
  // fee bps × LP part (bps of 10 000) / 10 000 = LP bps; / 10 = tenths of a percent
  const tenths = Math.floor((feeBps * (10_000 - shareBps)) / 100_000);
  return `${Math.floor(tenths / 10)}${tenths % 10 ? `.${tenths % 10}` : ""}%`;
}

/** Dollar value (micro-USDC) of YES and NO shares at the YES price in bps. */
export const worthAt = (yes: bigint, no: bigint, pyBps: bigint): bigint => (yes * pyBps + no * (10_000n - pyBps)) / 10_000n;

export interface SharesBack {
  side: "YES" | "NO";
  /** Shares, 6-decimal units. */
  shares: bigint;
  /** Their value now, micro-USDC. */
  worth: bigint;
}

export interface AddPreview {
  /** What the new pool share is worth right after the deposit, micro-USDC. */
  shareWorth: bigint;
  /** The shares handed straight back (none when the pool is at 50/50). */
  back: SharesBack | null;
  /** Pool share + shares back. */
  total: bigint;
}

export function sharesBack(yes: bigint, no: bigint, pyBps: bigint): SharesBack | null {
  if (yes > 0n) return { side: "YES", shares: yes, worth: worthAt(yes, 0n, pyBps) };
  if (no > 0n) return { side: "NO", shares: no, worth: worthAt(0n, no, pyBps) };
  return null;
}

/** "You'll get: pool share ≈ $9.62 · 0.6 NO shares back (≈ $0.37)". */
export function addPreview(pool: { y: bigint; n: bigint; total_shares: bigint }, q: AddLiquidityQuote, pyBps: bigint): AddPreview | null {
  const out = quoteRemoveLiquidity(q.shares, pool.y + q.add_yes, pool.n + q.add_no, pool.total_shares + q.shares);
  if (!out) return null;
  const shareWorth = worthAt(out.yes_out, out.no_out, pyBps);
  const back = sharesBack(q.yes_returned, q.no_returned, pyBps);
  return { shareWorth, back, total: shareWorth + (back?.worth ?? 0n) };
}

/** Shares handed back on deposits, kept per wallet and market ("yes,no" in 6-decimal units). */
export function parseBack(raw: string | null): { yes: bigint; no: bigint } {
  const m = raw ? /^(\d+),(\d+)$/.exec(raw) : null;
  return m ? { yes: BigInt(m[1] as string), no: BigInt(m[2] as string) } : { yes: 0n, no: 0n };
}
