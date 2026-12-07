// docs/webapp.md §4.5 (W12, W13, W19): residual value, settled profit, powder, seasons, ranking.
import type { Flow } from "./parse.ts";

export interface Holding {
  owner: string;
  yes: bigint;
  no: bigint;
  lp: bigint;
}

export interface FinalMarket {
  marketId: bigint;
  outcome: "Yes" | "No" | "Void";
  y: bigint;
  n: bigint;
  totalShares: bigint;
  reportValueMm: number;
  thresholdMm: number;
  windowEnd: number;
}

const MIN_LIQUIDITY = 1_000n;
const U64_MAX = 18_446_744_073_709_551_615n;
const ONE_SHARE = 1_000_000n;

/** Port of math.rs quote_remove_liquidity (null = None). */
function quoteRemoveLiquidity(
  s: bigint,
  y: bigint,
  n: bigint,
  t: bigint,
): { yesOut: bigint; noOut: bigint } | null {
  if (s === 0n || y === 0n || n === 0n || t === 0n) return null;
  if (t < MIN_LIQUIDITY || s > t - MIN_LIQUIDITY) return null;
  const yesOut = (s * y) / t;
  const noOut = (s * n) / t;
  if (yesOut > U64_MAX || noOut > U64_MAX) return null;
  if (yesOut === 0n && noOut === 0n) return null;
  return { yesOut, noOut };
}

function valueAt(yes: bigint, no: bigint, outcome: FinalMarket["outcome"]): bigint {
  if (outcome === "Yes") return yes;
  if (outcome === "No") return no;
  return yes / 2n + no / 2n;
}

/** Value of a holding at the outcome (micro-USDC); LP valued through its removal quote. */
export function residualValue(h: Holding, m: FinalMarket): bigint {
  let v = valueAt(h.yes, h.no, m.outcome);
  if (h.lp > 0n) {
    const q = quoteRemoveLiquidity(h.lp, m.y, m.n, m.totalShares);
    if (q) v += valueAt(q.yesOut, q.noOut, m.outcome);
  }
  return v;
}

export interface MarketResult {
  owner: string;
  paid: bigint;
  received: bigint;
  residual: bigint;
  profit: bigint;
  heldYes: boolean;
  powderMm: number;
}

/** Per owner of one finalized market, from flows with slot ≤ snapshotSlot and holdings at it. */
export function marketResults(
  flows: Flow[],
  holdings: Holding[],
  snapshotSlot: number,
  m: FinalMarket,
  excluded: Set<string>,
): MarketResult[] {
  const acc = new Map<
    string,
    { paid: bigint; received: bigint; yesRedeemed: bigint; h: Holding | null }
  >();
  const entry = (owner: string) => {
    let e = acc.get(owner);
    if (!e) {
      e = { paid: 0n, received: 0n, yesRedeemed: 0n, h: null };
      acc.set(owner, e);
    }
    return e;
  };
  for (const f of flows) {
    if (f.marketId !== m.marketId || f.slot > snapshotSlot || excluded.has(f.owner)) continue;
    if (f.kind === "volume") continue;
    const e = entry(f.owner);
    if (f.kind === "paid") e.paid += f.amount;
    else if (f.kind === "received") e.received += f.amount;
    else e.yesRedeemed += f.amount;
  }
  for (const h of holdings) {
    if (excluded.has(h.owner)) continue;
    const e = entry(h.owner);
    e.h = e.h ? { owner: h.owner, yes: e.h.yes + h.yes, no: e.h.no + h.no, lp: e.h.lp + h.lp } : h;
  }
  const powder = Math.max(m.reportValueMm, m.thresholdMm);
  return [...acc.entries()].map(([owner, e]) => {
    const residual = e.h ? residualValue(e.h, m) : 0n;
    const heldYes = (e.h?.yes ?? 0n) + e.yesRedeemed >= ONE_SHARE;
    return {
      owner,
      paid: e.paid,
      received: e.received,
      residual,
      profit: e.received + residual - e.paid,
      heldYes,
      powderMm: m.outcome === "Yes" && heldYes ? powder : 0,
    };
  });
}

/**
 * Finished bets on a market that has not settled (2026-12-02): owners with flows (slot ≤ snapshotSlot)
 * and no YES, NO or pool share left in the holdings at that slot. Profit = received − paid; a partly sold
 * position counts only once it is closed or settled.
 */
export function closedResults(
  flows: Flow[],
  holdings: Holding[],
  snapshotSlot: number,
  marketId: bigint,
  excluded: Set<string>,
): MarketResult[] {
  const holds = new Set(holdings.filter((h) => h.yes + h.no + h.lp > 0n).map((h) => h.owner));
  const acc = new Map<string, { paid: bigint; received: bigint }>();
  for (const f of flows) {
    if (
      f.marketId !== marketId ||
      f.slot > snapshotSlot ||
      excluded.has(f.owner) ||
      holds.has(f.owner)
    )
      continue;
    if (f.kind !== "paid" && f.kind !== "received") continue;
    const e = acc.get(f.owner) ?? { paid: 0n, received: 0n };
    if (f.kind === "paid") e.paid += f.amount;
    else e.received += f.amount;
    acc.set(f.owner, e);
  }
  return [...acc.entries()].map(([owner, e]) => ({
    owner,
    paid: e.paid,
    received: e.received,
    residual: 0n,
    profit: e.received - e.paid,
    heldYes: false,
    powderMm: 0,
  }));
}

// ---------------------------------------------------------------- seasons (UTC, by window_end)

export interface Season {
  id: string;
  label: string;
  startsAt: number;
  endsAt: number;
}

const utc = (y: number, month: number): number => Date.UTC(y, month - 1, 1) / 1000;

function north(y: number): Season {
  return {
    id: `north-${y}`,
    label: `Winter ${y}/${String((y + 1) % 100).padStart(2, "0")}`,
    startsAt: utc(y, 11),
    endsAt: utc(y + 1, 5),
  };
}
function south(y: number): Season {
  return { id: `south-${y}`, label: `Winter ${y} South`, startsAt: utc(y, 5), endsAt: utc(y, 11) };
}

/** north-YYYY = [YYYY-11-01, YYYY+1-05-01), south-YYYY = [YYYY-05-01, YYYY-11-01), 00:00:00Z. */
export function seasonOf(windowEnd: number): Season {
  const y = new Date(windowEnd * 1000).getUTCFullYear();
  if (windowEnd < utc(y, 5)) return north(y - 1);
  if (windowEnd < utc(y, 11)) return south(y);
  return north(y);
}

export function parseSeasonId(id: string): Season | null {
  const m = /^(north|south)-([1-9][0-9]{3})$/.exec(id);
  if (!m) return null;
  const y = Number(m[2]);
  return m[1] === "north" ? north(y) : south(y);
}

/** First 4 + "…" + last 4 base58 characters. */
export function walletTag(wallet: string): string {
  return `${wallet.slice(0, 4)}…${wallet.slice(-4)}`;
}

/** Descending by key; ties share a rank (1,1,3), ordered by display name (ci), then wallet. */
export function rankRows<T extends { displayName: string; wallet: string }>(
  rows: T[],
  key: (r: T) => bigint,
): (T & { rank: number })[] {
  const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const sorted = [...rows].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    if (ka !== kb) return ka > kb ? -1 : 1;
    return (
      cmpStr(a.displayName.toLowerCase(), b.displayName.toLowerCase()) || cmpStr(a.wallet, b.wallet)
    );
  });
  let rank = 0;
  return sorted.map((r, i) => {
    if (i === 0 || key(r) !== key(sorted[i - 1] as T)) rank = i + 1;
    return { ...r, rank };
  });
}
