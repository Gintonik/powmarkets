// "Opened at 69%" in place of "$0 traded" while nobody has traded since the market opened.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { openedAtPct } from "../../src/lib/opened.ts";
import type { MarketSummary } from "../../src/lib/api-types.ts";

const m = (o: Partial<MarketSummary>) =>
  ({
    price_yes_bps: 6900,
    y: "1",
    n: "1",
    volume_usdc: "0",
    outcome: null,
    phase: "open",
    ...o,
  }) as MarketSummary;

describe("openedAtPct", () => {
  it("no volume yet: the chance it opened at, whole percent", () => {
    assert.equal(openedAtPct(m({})), 69);
    assert.equal(openedAtPct(m({ price_yes_bps: 5049 })), 50);
  });
  it("back to volume once anyone trades, without volume data, and once the result is in", () => {
    assert.equal(openedAtPct(m({ volume_usdc: "1" })), null);
    assert.equal(openedAtPct(m({ volume_usdc: null })), null);
    assert.equal(openedAtPct(m({ outcome: "Yes" as never })), null);
    assert.equal(openedAtPct(m({ phase: "called_off" })), null);
  });
});
