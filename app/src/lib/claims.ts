// Claim payouts and guards (docs/webapp.md §13 ruling 10, §5.5).
import { quoteRemoveLiquidity, type RemoveLiquidityQuote } from "./amm.ts";
import { formatUsd } from "./money.ts";
import { redeemPayout, type Outcome } from "./trade.ts";

export const CLAIM_GUARD_BPS = 10;

const guard = (out: bigint): bigint => {
  if (out === 0n) return 0n;
  const g = (out * BigInt(10_000 - CLAIM_GUARD_BPS)) / 10_000n;
  return g === 0n ? 1n : g;
};

export function claimGuards(q: RemoveLiquidityQuote): { minYesOut: bigint; minNoOut: bigint } {
  return { minYesOut: guard(q.yes_out), minNoOut: guard(q.no_out) };
}

export function claimPlan(
  m: { outcome: Outcome; y: bigint; n: bigint; total_shares: bigint },
  h: { yes: bigint; no: bigint; lp: bigint },
): { payout: bigint; lpGuards: { minYesOut: bigint; minNoOut: bigint } | null } | null {
  let lpGuards: { minYesOut: bigint; minNoOut: bigint } | null = null;
  if (h.lp > 0n) {
    const q = quoteRemoveLiquidity(h.lp, m.y, m.n, m.total_shares);
    if (q) lpGuards = claimGuards(q);
  }
  const payout = redeemPayout(
    m.outcome,
    h.yes + (lpGuards ? lpGuards.minYesOut : 0n),
    h.no + (lpGuards ? lpGuards.minNoOut : 0n),
  );
  return payout > 0n ? { payout, lpGuards } : null;
}

export function claimAllSummary(r: { market_id: string; payout: bigint; landed: boolean }[]): {
  text: string;
  landed: string[];
} {
  const ok = r.filter((x) => x.landed);
  const sum = ok.reduce((t, x) => t + x.payout, 0n);
  const landed = ok.map((x) => x.market_id);
  if (ok.length === 0) return { text: "None of the claims went through. Try again.", landed };
  if (ok.length < r.length)
    return { text: `Claimed ${formatUsd(sum, "floor")}; the rest didn't go through. Try again.`, landed };
  return { text: `Claimed ${formatUsd(sum, "floor")} and added it to your balance.`, landed };
}
