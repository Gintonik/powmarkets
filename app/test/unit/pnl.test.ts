// P&L display (2026-12-02): sells count. Per open position "Net in → now" (net in = put in − taken out)
// with the P&L; past bets (settled or sold off in full) "Put in → Got back"; tiles Total P&L (incl. sells),
// In open bets (value now) and the season's live P&L. Amounts are rounded to the cent first, so every row adds
// up exactly as shown. The project lead's own numbers: Alta put in $30, took out $21.968838 by selling, still worth
// $9.21 (P&L +$1.18); Kurodake put in $20, worth $19.97.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { openLine, openTitle, pastLine, position, summarize } from "../../src/lib/pnl.ts";

const $ = (x: number) => BigInt(Math.round(x * 1_000_000));
const alta = { paid: $(30), received: 21_968_838n, settled: false, profit: null, holds: true, worth: $(9.21), seasonId: "north-2026" };
const kuro = { paid: $(20), received: 0n, settled: false, profit: null, holds: true, worth: $(19.97), seasonId: "north-2026" };

describe("position", () => {
  it("open (Alta): net in $8.03 → now $9.21, P&L +$1.18", () => {
    const p = position(alta);
    assert.equal(p.kind, "open");
    assert.equal(p.netIn, $(8.03));
    assert.equal(p.now, $(9.21));
    assert.equal(p.pnl, $(1.18));
    assert.equal(openLine(p), "Net in $8.03 → now $9.21");
    assert.equal(openTitle(p), "Put in $30.00 · Took out $21.97 · Worth now $9.21");
  });
  it("open with nothing sold: net in = put in", () => {
    const p = position(kuro);
    assert.equal(openLine(p), "Net in $20.00 → now $19.97");
    assert.equal(p.pnl, -$(0.03));
  });
  it("took out more than put in: net in is negative", () => {
    const p = position({ ...alta, received: $(35), worth: $(5) });
    assert.equal(openLine(p), "Net in −$5.00 → now $5.00");
    assert.equal(p.pnl, $(10));
  });
  it("sold off in full (not settled): Put in → Got back, P&L = got back − put in", () => {
    const p = position({ ...alta, holds: false, worth: 0n, received: $(31.5) });
    assert.equal(p.kind, "sold");
    assert.equal(pastLine(p), "Put in $30.00 → Got back $31.50");
    assert.equal(p.pnl, $(1.5));
  });
  it("settled: got back = put in + the indexer's profit", () => {
    const p = position({ paid: $(10), received: $(4), settled: true, profit: $(2.5), holds: null, worth: null, seasonId: "north-2026" });
    assert.equal(p.kind, "settled");
    assert.equal(pastLine(p), "Put in $10.00 → Got back $12.50");
    assert.equal(p.pnl, $(2.5));
  });
  it("holdings unknown (balances still loading): no P&L yet", () => {
    const p = position({ ...alta, holds: null, worth: null });
    assert.equal(p.kind, null);
    assert.equal(p.pnl, null);
  });
});

describe("summarize", () => {
  it("a real case: Total P&L +$1.15, in open bets $29.18, season +$1.15", () => {
    const s = summarize([alta, kuro], "north-2026");
    assert.equal(s.total, $(1.15));
    assert.equal(s.inOpen, $(29.18));
    assert.equal(s.season, $(1.15));
  });
  it("sold and settled bets count in the total; only the season's markets in the season", () => {
    const sold = { paid: $(5), received: $(7), settled: false, profit: null, holds: false, worth: 0n, seasonId: "south-2026" };
    const won = { paid: $(10), received: 0n, settled: true, profit: $(4), holds: null, worth: null, seasonId: "north-2026" };
    const s = summarize([alta, sold, won], "north-2026");
    assert.equal(s.total, $(1.18) + $(2) + $(4));
    assert.equal(s.inOpen, $(9.21));
    assert.equal(s.season, $(1.18) + $(4));
  });
  it("unknown holdings → total, in-open and season unknown (never a partial number)", () => {
    const s = summarize([{ ...alta, holds: null, worth: null }], "north-2026");
    assert.deepEqual([s.total, s.inOpen, s.season], [null, null, null]);
  });
});
