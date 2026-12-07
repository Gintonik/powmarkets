// P&L display (2026-12-02): sells count. Pure, so it is unit-tested with the project lead's own numbers.
// Every amount is rounded to the nearest cent first, so each row adds up exactly as shown
// (net in $8.03 → now $9.21 is +$1.18) and the tiles are the sum of the rows.
import { formatUsd } from "./money.ts";

export interface PosInput {
  /** Micro-USD put in (buys, adding to the pool). */
  paid: bigint;
  /** Micro-USD taken out (sells, pool withdrawals, claims). */
  received: bigint;
  /** The indexer has the settled result of this market. */
  settled: boolean;
  /** Settled profit (received + what was left at the outcome − paid); null unless settled. */
  profit: bigint | null;
  /** Still holds YES, NO or a pool share; null while the holdings are unknown. Unused when settled. */
  holds: boolean | null;
  /** Value now of what is still held (today's price); null while unknown. Unused when settled. */
  worth: bigint | null;
  seasonId?: string | null;
}

export interface Pos {
  /** open = still held; sold = sold off in full before settling; null = holdings unknown. */
  kind: "open" | "sold" | "settled" | null;
  paid: bigint;
  received: bigint;
  /** Put in − taken out (open positions). */
  netIn: bigint;
  /** Value now (open positions). */
  now: bigint | null;
  /** Everything that came back (past bets). */
  gotBack: bigint | null;
  pnl: bigint | null;
}

const CENT = 10_000n;

/** Nearest cent, halves away from zero. */
export function toCent(micro: bigint): bigint {
  const neg = micro < 0n;
  const a = neg ? -micro : micro;
  const c = ((a + CENT / 2n) / CENT) * CENT;
  return neg ? -c : c;
}

export function position(x: PosInput): Pos {
  const paid = toCent(x.paid);
  const received = toCent(x.received);
  const base = { paid, received, netIn: paid - received, now: null, gotBack: null, pnl: null };
  if (x.settled) {
    if (x.profit === null) return { ...base, kind: "settled" };
    const pnl = toCent(x.profit);
    return { ...base, kind: "settled", gotBack: paid + pnl, pnl };
  }
  if (x.holds === null || (x.holds && x.worth === null)) return { ...base, kind: null };
  if (!x.holds) return { ...base, kind: "sold", gotBack: received, pnl: received - paid };
  const now = toCent(x.worth ?? 0n);
  return { ...base, kind: "open", now, pnl: now - base.netIn };
}

const usd = (m: bigint): string => formatUsd(m, "floor"); // exact: amounts are whole cents here

export const openLine = (p: Pos): string => `Net in ${usd(p.netIn)} → now ${usd(p.now ?? 0n)}`;
export const openTitle = (p: Pos): string =>
  `Put in ${usd(p.paid)} · Took out ${usd(p.received)} · Worth now ${usd(p.now ?? 0n)}`;
export const pastLine = (p: Pos): string => `Put in ${usd(p.paid)} → Got back ${usd(p.gotBack ?? 0n)}`;

export interface Summary {
  /** Every bet: settled, sold and open at today's price. */
  total: bigint | null;
  /** Value now of the open positions. */
  inOpen: bigint | null;
  /** Like total, for the markets of one season. */
  season: bigint | null;
}

/** Null when any position is still unknown: never a partial number. */
export function summarize(xs: PosInput[], seasonId: string | null): Summary {
  let total = 0n;
  let inOpen = 0n;
  let season = 0n;
  for (const x of xs) {
    const p = position(x);
    if (p.kind === null) return { total: null, inOpen: null, season: null };
    const v = p.pnl ?? 0n;
    total += v;
    if (p.kind === "open") inOpen += p.now ?? 0n;
    if (seasonId !== null && x.seasonId === seasonId) season += v;
  }
  return { total, inOpen, season: seasonId === null ? null : season };
}
