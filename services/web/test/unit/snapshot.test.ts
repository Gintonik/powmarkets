// docs/webapp.md §3.2: a price point (market_id, chain_now, y, n) is appended when y or n changed since
// the last point; at most one point per market per 60 s, and the last change in a minute wins.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { shouldRecordPricePoint } from "../../src/snapshot.ts";

const last = { t: 1_000, y: 100n, n: 200n };

describe("shouldRecordPricePoint", () => {
  it("first point → insert", () => {
    assert.equal(shouldRecordPricePoint(null, { t: 5, y: 1n, n: 1n }), "insert");
  });
  it("unchanged reserves → skip (whatever the time)", () => {
    assert.equal(shouldRecordPricePoint(last, { t: 1_010, y: 100n, n: 200n }), "skip");
    assert.equal(shouldRecordPricePoint(last, { t: 99_999, y: 100n, n: 200n }), "skip");
  });
  it("changed within the same 60 s → replace (last change wins)", () => {
    assert.equal(shouldRecordPricePoint(last, { t: 1_000, y: 101n, n: 200n }), "replace");
    assert.equal(shouldRecordPricePoint(last, { t: 1_059, y: 100n, n: 199n }), "replace");
  });
  it("changed 60 s or more later → insert", () => {
    assert.equal(shouldRecordPricePoint(last, { t: 1_060, y: 101n, n: 200n }), "insert");
    assert.equal(shouldRecordPricePoint(last, { t: 5_000, y: 1n, n: 2n }), "insert");
  });
  it("u64-sized reserves compare exactly", () => {
    const big = { t: 0, y: 18_446_744_073_709_551_615n, n: 18_446_744_073_709_551_614n };
    assert.equal(shouldRecordPricePoint(big, { ...big, t: 10 }), "skip");
    assert.equal(shouldRecordPricePoint(big, { t: 10, y: big.y, n: big.y }), "replace");
  });
});
