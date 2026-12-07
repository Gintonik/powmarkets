"use client";
// "You paid" and "paid out" per market: the indexer's numbers (/api/wallets/:wallet) plus this browser's own
// just-landed trades until the indexer has caught up (docs/webapp.md §4.7).
import { useEffect, useMemo } from "react";
import type { WalletResponse } from "../lib/api-types.ts";
import { useWalletStats } from "./data.ts";
import { loadLocalTrades, saveLocalTrades } from "./storage.ts";

export interface MarketMoney {
  paid: bigint;
  received: bigint;
  settled: boolean;
  profit: bigint | null;
}

export function useMoney(address: string | null, refreshKey: number | null) {
  const stats = useWalletStats(address);
  const data = stats.data;
  const through = data?.indexed_through_slot ?? 0;
  // Drop local trades the indexer has now seen.
  useEffect(() => {
    if (!address || !data) return;
    const all = loadLocalTrades(address);
    const keep = all.filter((t) => t.slot > through);
    if (keep.length !== all.length) saveLocalTrades(address, keep);
  }, [address, data, through]);
  const byMarket = useMemo(() => {
    const out = new Map<string, MarketMoney>();
    const w: WalletResponse | null = data;
    for (const r of w?.markets ?? [])
      out.set(r.market_id, {
        paid: BigInt(r.paid_usdc),
        received: BigInt(r.received_usdc),
        settled: r.settled,
        profit: r.profit_usdc === null ? null : BigInt(r.profit_usdc),
      });
    if (address) {
      for (const t of loadLocalTrades(address)) {
        if (t.slot <= through) continue;
        const cur = out.get(t.market_id) ?? { paid: 0n, received: 0n, settled: false, profit: null };
        out.set(t.market_id, { ...cur, paid: cur.paid + BigInt(t.paid), received: cur.received + BigInt(t.received) });
      }
    }
    return out;
    // refreshKey changes when a balance read lands, so a trade just made shows up
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, address, through, refreshKey]);
  return { stats, byMarket };
}
