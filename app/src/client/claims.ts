// What a claim pays and how to build it (docs/webapp.md §5.5, §13 ruling 10).
import { PublicKey } from "@solana/web3.js";
import type { MarketSummary } from "../lib/api-types.ts";
import { claimPlan } from "../lib/claims.ts";
import { buildClaimIxs, type MarketRef, type TxCtx } from "../lib/tx.ts";
import type { Holdings } from "./market.ts";

export interface ClaimInfo {
  payout: bigint;
  guards: { minYesOut: bigint; minNoOut: bigint } | null;
  /** Pool shares included in this claim (0 when they cannot be quoted). */
  lp: bigint;
}

/** The claim for these holdings, or null when it pays nothing. Pool shares count. */
export function claimInfo(m: MarketSummary, h: Holdings): ClaimInfo | null {
  if (!m.outcome) return null;
  const plan = claimPlan(
    { outcome: m.outcome, y: BigInt(m.y), n: BigInt(m.n), total_shares: BigInt(m.total_shares) },
    h,
  );
  if (!plan) return null;
  return { payout: plan.payout, guards: plan.lpGuards, lp: plan.lpGuards ? h.lp : 0n };
}

export function claimBuilder(m: MarketSummary, h: Holdings, info: ClaimInfo) {
  const ref: MarketRef = { address: new PublicKey(m.address), market_id: BigInt(m.market_id) };
  return (c: TxCtx) => buildClaimIxs(c, ref, { yes: h.yes, no: h.no, lp: info.lp }, info.guards);
}
