import type { MarketSummary } from "./api-types.ts";
import { priceYesBps } from "./amm.ts";
import { priceCents } from "./money.ts";

/**
 * "Opened at 69%" in place of "$0 traded": while nobody has traded since the market opened, its
 * chance is still the one it opened at (the price, as priceOf in client/market.ts). The whole percent, or null once
 * there is volume, without volume data, or once the result is in (a settled price is not an opening chance).
 */
export function openedAtPct(m: MarketSummary): number | null {
  if (m.volume_usdc !== "0" || m.outcome != null || m.phase === "called_off") return null;
  return priceCents(m.price_yes_bps ?? priceYesBps(BigInt(m.y), BigInt(m.n)) ?? 5000, m.phase === "open");
}
