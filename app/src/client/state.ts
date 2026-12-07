// A market's state for the screens (lib/market-state.ts).
import type { MarketSummary } from "../lib/api-types.ts";
import { marketState, type MarketState } from "../lib/market-state.ts";

export function stateOf(m: MarketSummary, nowS: number): MarketState {
  return marketState(
    { phase: m.phase, window_start: m.window_start, window_end: m.window_end, threshold_mm: m.threshold_mm, report: m.report, soFarMm: null },
    nowS,
  );
}
