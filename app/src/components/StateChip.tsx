// The state chip and dot (lib/market-state.ts): one label and one colour per state, everywhere a market's state shows.
import { STATE_TONE, type MarketState, type StateKey } from "../lib/market-state.ts";

/** The state alone ("Open", "Result: YES"); its timing is in the bar row. */
export function StateChip({ s }: { s: MarketState }) {
  return (
    <span className={`state state-${s.tone}`}>
      <span className="state-dot" aria-hidden="true" />
      {s.label}
    </span>
  );
}

/** A state's dot alone (the docs lifecycle table). */
export function StateDot({ k }: { k: StateKey }) {
  return <span className={`state-dot state-${STATE_TONE[k]}`} aria-hidden="true" />;
}
