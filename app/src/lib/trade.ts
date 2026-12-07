// Trade guards (docs/webapp.md §5.2, W6) and auto-merge amounts (§5.4, W8). All amounts are bigint.
import {
  quoteAddLiquidity,
  quoteBuySplit,
  quoteRemoveLiquidity,
  quoteSellSplit,
  type AddLiquidityQuote,
  type BuySplitQuote,
  type RemoveLiquidityQuote,
  type SellSplitQuote,
} from "./amm.ts";
import type { Phase } from "./status.ts";

export interface PoolState {
  y: bigint;
  n: bigint;
  total_shares: bigint;
  fee_bps: number;
  protocol_fee_share_bps: number;
}
export type Side = "yes" | "no";
export type Outcome = "Yes" | "No" | "Void";

export const DEFAULT_SLIPPAGE_BPS = 100;
export const MIN_SLIPPAGE_BPS = 10;
export const MAX_SLIPPAGE_BPS = 500;

const BP = 10_000n;

function checkSlip(slipBps: number): bigint {
  if (!Number.isInteger(slipBps) || slipBps < MIN_SLIPPAGE_BPS || slipBps > MAX_SLIPPAGE_BPS)
    throw new RangeError(`slippage must be ${MIN_SLIPPAGE_BPS}..${MAX_SLIPPAGE_BPS} bps`);
  return BigInt(slipBps);
}
const floorDown = (x: bigint, slip: bigint): bigint => (x * (BP - slip)) / BP;
const ceilUp = (x: bigint, slip: bigint): bigint => (x * (BP + slip) + (BP - 1n)) / BP;
const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const reserves = (p: PoolState, side: Side): [bigint, bigint] =>
  side === "yes" ? [p.y, p.n] : [p.n, p.y];

/** "0.1".."5" with at most one decimal -> bps, else null. */
export function parseSlippagePercent(s: string): number | null {
  const m = /^([0-9])(?:\.([0-9]))?$/.exec(s);
  if (!m) return null;
  const bps = (Number(m[1]) * 10 + Number(m[2] ?? "0")) * 10;
  return bps >= MIN_SLIPPAGE_BPS && bps <= MAX_SLIPPAGE_BPS ? bps : null;
}

export function buyPlan(
  p: PoolState,
  side: Side,
  amountIn: bigint,
  slipBps: number,
): { quote: BuySplitQuote; min_out: bigint } | null {
  const slip = checkSlip(slipBps);
  const [bought, other] = reserves(p, side);
  const quote = quoteBuySplit(
    amountIn,
    bought,
    other,
    BigInt(p.fee_bps),
    BigInt(p.protocol_fee_share_bps),
  );
  if (!quote) return null;
  const f = floorDown(quote.out, slip);
  return { quote, min_out: f > 0n ? f : 1n };
}

function sellQuote(p: PoolState, side: Side, r: bigint): SellSplitQuote | null {
  const [sold, other] = reserves(p, side);
  return quoteSellSplit(r, sold, other, BigInt(p.fee_bps), BigInt(p.protocol_fee_share_bps));
}

/** Largest r >= 1 (r <= other - 1) whose sale costs at most `shares` tokens; binary search (tokens_in is non-decreasing in r). */
export function maxSellForShares(
  p: PoolState,
  side: Side,
  shares: bigint,
): { amount_out: bigint; quote: SellSplitQuote } | null {
  const [, other] = reserves(p, side);
  if (other < 2n) return null;
  const fits = (r: bigint): boolean => {
    const q = sellQuote(p, side, r);
    return q !== null && q.tokens_in <= shares;
  };
  if (!fits(1n)) return null;
  let lo = 1n;
  let hi = other - 1n;
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    if (fits(mid)) lo = mid;
    else hi = mid - 1n;
  }
  const quote = sellQuote(p, side, lo);
  return quote ? { amount_out: lo, quote } : null;
}

export function sellPlan(
  p: PoolState,
  side: Side,
  shares: bigint,
  balance: bigint,
  slipBps: number,
): { amount_out: bigint; max_in: bigint; quote: SellSplitQuote } | null {
  const slip = checkSlip(slipBps);
  const m = maxSellForShares(p, side, shares);
  if (!m) return null;
  return { amount_out: m.amount_out, max_in: min(balance, ceilUp(shares, slip)), quote: m.quote };
}

export function sellAllPlan(
  p: PoolState,
  side: Side,
  balance: bigint,
): { amount_out: bigint; max_in: bigint; quote: SellSplitQuote } | null {
  const m = maxSellForShares(p, side, balance);
  if (!m) return null;
  return { amount_out: m.amount_out, max_in: balance, quote: m.quote };
}

export function addLiquidityPlan(
  p: PoolState,
  amount: bigint,
  slipBps: number,
): { quote: AddLiquidityQuote; min_shares: bigint; max_yes_in: bigint; max_no_in: bigint } | null {
  const slip = checkSlip(slipBps);
  const quote = quoteAddLiquidity(amount, p.y, p.n, p.total_shares);
  if (!quote) return null;
  const ms = floorDown(quote.shares, slip);
  return {
    quote,
    min_shares: ms > 0n ? ms : 1n,
    max_yes_in: min(amount, ceilUp(quote.add_yes, slip)),
    max_no_in: min(amount, ceilUp(quote.add_no, slip)),
  };
}

export function removeLiquidityPlan(
  p: PoolState,
  shares: bigint,
  slipBps: number,
): { quote: RemoveLiquidityQuote; min_yes_out: bigint; min_no_out: bigint } | null {
  const slip = checkSlip(slipBps);
  const quote = quoteRemoveLiquidity(shares, p.y, p.n, p.total_shares);
  if (!quote) return null;
  return {
    quote,
    min_yes_out: floorDown(quote.yes_out, slip),
    min_no_out: floorDown(quote.no_out, slip),
  };
}

/** Pairs to merge after a buy: only what the user is guaranteed to hold. 0 = no merge. */
export function mergeAfterBuy(
  side: Side,
  sideBalanceBefore: bigint,
  otherBalance: bigint,
  minOut: bigint,
): bigint {
  void side;
  return min(otherBalance, sideBalanceBefore + minOut);
}

export function mergeAfterRemove(
  yesBal: bigint,
  noBal: bigint,
  minYesOut: bigint,
  minNoOut: bigint,
): bigint {
  return min(yesBal + minYesOut, noBal + minNoOut);
}

/** What redeem pays for these holdings (SPEC §2). Called off: yes/2 + no/2, each floored. */
export function redeemPayout(outcome: Outcome, yes: bigint, no: bigint): bigint {
  if (outcome === "Yes") return yes;
  if (outcome === "No") return no;
  return yes / 2n + no / 2n;
}

const FINAL_PHASES = new Set<Phase>(["settled_yes", "settled_no", "called_off"]);

/** Rule 3 (ruling 9): holding both sides of a non-Finalized market, the next transaction merges min(yes, no) first. */
export function preMergeAmount(yes: bigint, no: bigint, phase: Phase): bigint {
  if (FINAL_PHASES.has(phase)) return 0n;
  return min(yes, no);
}

/** Balances after that merge; later quotes use these. */
export function postMergeBalances(
  yes: bigint,
  no: bigint,
  phase: Phase,
): { yes: bigint; no: bigint; merged: bigint } {
  const merged = preMergeAmount(yes, no, phase);
  return { yes: yes - merged, no: no - merged, merged };
}

/** A pool withdrawal with its guards, the merge that follows it, and the USDC that merge pays out. */
export function poolWithdrawal(
  p: PoolState,
  shares: bigint,
  yesBal: bigint,
  noBal: bigint,
  slipBps: number,
): { plan: NonNullable<ReturnType<typeof removeLiquidityPlan>>; merge: bigint; received_usdc: bigint } | null {
  const plan = removeLiquidityPlan(p, shares, slipBps);
  if (!plan) return null;
  const merge = mergeAfterRemove(yesBal, noBal, plan.min_yes_out, plan.min_no_out);
  return { plan, merge, received_usdc: merge };
}
