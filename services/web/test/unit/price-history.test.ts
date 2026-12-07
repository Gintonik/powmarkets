// The price history the site draws: opens where the market opened, nothing before a role trade.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { priceHistory } from "../../src/snapshot.ts";

describe("priceHistory", () => {
  const pts: [number, number][] = [
    [100, 5000],
    [100, 5000],
    [160, 6900],
    [300, 7100],
  ];
  it("no opening trade: starts at the seed price, every point kept", () => {
    assert.deepEqual(priceHistory(pts, 100, 5000, null), [[100, 5000], ...pts]);
  });
  it("an opening trade: starts at its price at the first time, no seed point and nothing before it", () => {
    assert.deepEqual(priceHistory(pts, 100, 5000, { at: 150, bps: 6900 }), [
      [100, 6900],
      [160, 6900],
      [300, 7100],
    ]);
  });
  it("no point after the trade yet: one point at the opening price", () => {
    assert.deepEqual(priceHistory(pts.slice(0, 2), 100, 5000, { at: 150, bps: 6900 }), [
      [100, 6900],
    ]);
  });
});
