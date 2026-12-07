// "Collect your winnings": a player who won had no sign of it outside My bets. A slim banner
// under the top bar and a dot on "My bets" say so on every page; one button collects everything (the same packed
// claim path as My bets' "Claim all"). Only what the app already has: the market list and the wallet's shares.
import { claimPlan } from "./claims.ts";
import { formatUsd } from "./money.ts";
import type { Outcome } from "./trade.ts";

export type CollectKind = "win" | "half" | "other";

export interface CollectItem {
  market_id: string;
  name: string;
  kind: CollectKind;
  /** What collecting pays, in micro powUSD. */
  payout: bigint;
}

/** The fields of a market this needs (a MarketSummary has them all). */
export interface CollectMarket {
  market_id: string;
  phase: string;
  outcome: Outcome | null;
  y: string;
  n: string;
  total_shares: string;
}

export interface CollectHoldings {
  yes: bigint;
  no: bigint;
  lp: bigint;
}

const SETTLED = new Set(["settled_yes", "settled_no", "called_off"]);

/** "90.48 powUSD": floored to the cent, like every payout the app shows. */
export function powUsd(micro: bigint): string {
  return `${formatUsd(micro, "floor").replace("$", "")} powUSD`;
}

/** A win (the winning side), a 50/50 market, or something else that pays (pool shares). */
export function collectKind(phase: string, h: CollectHoldings): CollectKind {
  if (phase === "called_off") return "half";
  if ((phase === "settled_yes" && h.yes > 0n) || (phase === "settled_no" && h.no > 0n)) return "win";
  return "other";
}

/** This market's item when it has something to collect, else null. */
export function collectItem(m: CollectMarket, h: CollectHoldings, name: string): CollectItem | null {
  if (!SETTLED.has(m.phase) || !m.outcome) return null;
  const plan = claimPlan({ outcome: m.outcome, y: BigInt(m.y), n: BigInt(m.n), total_shares: BigInt(m.total_shares) }, h);
  // under a cent would read "0.00 powUSD" (review, 2026-12-07); My bets still lists it
  if (!plan || plan.payout < 10_000n) return null;
  return { market_id: m.market_id, name, kind: collectKind(m.phase, h), payout: plan.payout };
}

/** The banner's sentence, or null when there is nothing to collect. */
export function collectLine(items: readonly CollectItem[]): string | null {
  if (items.length === 0) return null;
  const total = powUsd(items.reduce((t, x) => t + x.payout, 0n));
  const n = items.length;
  if (n === 1) {
    const x = items[0] as CollectItem;
    if (x.kind === "win") return `You won ${total} on ${x.name}.`;
    if (x.kind === "half") return `${x.name} resolved 50/50: ${total} to collect.`;
    return `${total} to collect on ${x.name}.`;
  }
  if (items.every((x) => x.kind === "win")) return `You won ${total} on ${n} markets.`;
  if (items.every((x) => x.kind === "half")) return `${n} markets resolved 50/50: ${total} to collect.`;
  return `${total} to collect from ${n} markets.`;
}

/** The toast after collecting (a batch stops at its first failure, so some may not have gone through). */
export function collectToast(r: readonly { payout: bigint; landed: boolean }[]): string {
  const ok = r.filter((x) => x.landed);
  const sum = ok.reduce((t, x) => t + x.payout, 0n);
  if (ok.length === 0) return "Nothing was collected. Try again.";
  if (ok.length < r.length) return `Collected ${powUsd(sum)}. The rest didn't go through. Try again.`;
  return `Collected ${powUsd(sum)}.`;
}

/** Which markets are ready, as one string (what a closed banner was showing). */
export function collectKey(ids: readonly string[]): string {
  return [...ids].sort((a, b) => Number(a) - Number(b) || a.localeCompare(b)).join(",");
}

/** A closed banner comes back only for a market it was not showing (a new win), not when one was collected
 *  elsewhere (review, 2026-12-07). */
export function collectHasNew(readyKey: string, closedKey: string | null): boolean {
  if (readyKey === "") return false;
  if (closedKey === null) return true;
  const closed = new Set(closedKey.split(","));
  return readyKey.split(",").some((id) => !closed.has(id));
}
