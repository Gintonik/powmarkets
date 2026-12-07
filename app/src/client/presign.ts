// Fresh market read and the checks made before anything is signed (docs/webapp.md §13 rulings 8 and 11).
import type { MarketDetail, MarketsResponse } from "../lib/api-types.ts";
import { marketReadFresh, preSignCheck, type PreSignAction } from "../lib/presign.ts";
import { apiGet } from "./api.ts";
import { programId } from "./chain.ts";

export type FreshMarket = MarketDetail & MarketsResponse & { readAtMs: number };

export class PreSignRefused extends Error {
  constructor(text: string) {
    super(text);
    this.name = "PreSignRefused";
  }
}

/** Read the market again, right now. */
export async function readFreshMarket(id: string): Promise<FreshMarket> {
  const m = await apiGet<MarketDetail & MarketsResponse>(`/api/markets/${id}`);
  return { ...m, readAtMs: Date.now() };
}

/** Throws PreSignRefused (with the words to show) unless this action may be signed against this read. */
export function assertSignable(action: PreSignAction, m: FreshMarket): void {
  if (!marketReadFresh(m.readAtMs, Date.now())) throw new PreSignRefused("Prices are out of date right now. Try again in a moment.");
  const r = preSignCheck({
    action,
    programId,
    market: { address: m.address, market_id: m.market_id, rules_status: m.rules_status },
    stale: m.stale === true,
    paused: m.paused === true || m.phase === "paused",
  });
  if (!r.ok) throw new PreSignRefused(r.text);
}
