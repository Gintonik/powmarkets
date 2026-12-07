// Price impact (docs/webapp.md §5.2a, W18). Integer formulas, fee excluded, floored at 0. UI-level only.
import type { BuySplitQuote, SellSplitQuote } from "./amm.ts";

export const IMPACT_WARN_BPS = 500;
export const IMPACT_BLOCK_BPS = 1500;

const BP = 10_000n;

/** max(0, ceil((amount_in - fee)(side + other)·10000 / (out·other)) - 10000) */
export function buyImpactBps(
  q: BuySplitQuote,
  amountIn: bigint,
  reserveBought: bigint,
  reserveOther: bigint,
): number {
  const den = q.out * reserveOther;
  if (den === 0n) return 0;
  const num = (amountIn - q.fee) * (reserveBought + reserveOther) * BP;
  const x = (num + den - 1n) / den - BP;
  return x > 0n ? Number(x) : 0;
}

/** max(0, 10000 - floor(gross·(side + other)·10000 / (tokens_in·other))) */
export function sellImpactBps(q: SellSplitQuote, reserveSold: bigint, reserveOther: bigint): number {
  const den = q.tokens_in * reserveOther;
  if (den === 0n) return 0;
  const x = BP - (q.gross * (reserveSold + reserveOther) * BP) / den;
  return x > 0n ? Number(x) : 0;
}

export type ImpactLevel = "ok" | "warn" | "block" | "confirm";

export function impactLevel(kind: "buy" | "sell", impactBps: number): ImpactLevel {
  if (impactBps <= IMPACT_WARN_BPS) return "ok";
  if (impactBps <= IMPACT_BLOCK_BPS) return "warn";
  return kind === "buy" ? "block" : "confirm";
}
