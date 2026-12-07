import type { MarketSummary } from "./api-types.ts";

/** On the site for players: its rules check. A market whose rules don't is off every list, the map and the
 *  featured spot; only its holders see its page, to sell or claim. */
export const playable = (m: Pick<MarketSummary, "rules_status">): boolean => m.rules_status === "ok";
