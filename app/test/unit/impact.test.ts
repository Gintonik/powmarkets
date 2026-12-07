// src/lib/impact.ts — docs/webapp.md §5.2a, W18 (design decision 10). Integer formulas, fee excluded,
// floored at 0:
//   buy:  max(0, ceil((amount_in − fee)·(side + other)·10_000 / (out·other)) − 10_000)
//   sell: max(0, 10_000 − floor(gross·(side + other)·10_000 / (tokens_in·other)))
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import * as ref from "../helpers/ref-amm.ts";
import { Rng } from "../helpers/rng.ts";

type Impact = typeof import("../../src/lib/impact.ts");
let im: Impact;
before(async () => {
  im = await import("../../src/lib/impact.ts");
});

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const buyFormula = (q: { fee: bigint; out: bigint }, a: bigint, s: bigint, o: bigint) => {
  const x = ceilDiv((a - q.fee) * (s + o) * 10_000n, q.out * o) - 10_000n;
  return Number(x > 0n ? x : 0n);
};
const sellFormula = (q: { gross: bigint; tokens_in: bigint }, s: bigint, o: bigint) => {
  const x = 10_000n - (q.gross * (s + o) * 10_000n) / (q.tokens_in * o);
  return Number(x > 0n ? x : 0n);
};

describe("thresholds", () => {
  it("warn above 500 bps, block/confirm above 1500 bps", () => {
    assert.equal(im.IMPACT_WARN_BPS, 500);
    assert.equal(im.IMPACT_BLOCK_BPS, 1_500);
  });
});

describe("buyImpactBps", () => {
  it("hand-computed: fee 0, 1:1 pool of 1_000_000, buy 1_000_000 → out 1_500_000, impact 3334 bps", () => {
    const q = ref.quoteBuySplit(1_000_000n, 1_000_000n, 1_000_000n, 0n, 0n)!;
    assert.equal(q.out, 1_500_000n);
    assert.equal(im.buyImpactBps(q as never, 1_000_000n, 1_000_000n, 1_000_000n), 3_334); // ceil(13_333.3) − 10_000
  });
  it("a $1 bet on a $1M-a-side pool shows ~0 (fee excluded): at most 1 bp", () => {
    const q = ref.quoteBuySplit(1_000_000n, 1_000_000_000_000n, 1_000_000_000_000n, 200n, 2_500n)!;
    assert.equal(
      im.buyImpactBps(q as never, 1_000_000n, 1_000_000_000_000n, 1_000_000_000_000n),
      buyFormula(q, 1_000_000n, 1_000_000_000_000n, 1_000_000_000_000n),
    );
    assert.ok(im.buyImpactBps(q as never, 1_000_000n, 1_000_000_000_000n, 1_000_000_000_000n) <= 1);
  });
  it("uses side/other correctly (cheap side vs expensive side)", () => {
    // YES at ~20%: side = y = 400, other = n = 100 (scaled); buying 10% of the pool
    const y = 400_000_000n,
      n = 100_000_000n,
      a = 10_000_000n;
    const qy = ref.quoteBuySplit(a, y, n, 200n, 2_500n)!;
    const qn = ref.quoteBuySplit(a, n, y, 200n, 2_500n)!;
    assert.equal(im.buyImpactBps(qy as never, a, y, n), buyFormula(qy, a, y, n));
    assert.equal(im.buyImpactBps(qn as never, a, n, y), buyFormula(qn, a, n, y));
    assert.notEqual(buyFormula(qy, a, y, n), buyFormula(qn, a, n, y));
  });
  it("random pools: equals the §5.2a formula, never negative", () => {
    const r = new Rng(31n);
    for (let i = 0; i < 1_000; i++) {
      const y = r.log(1_000n, 10_000_000_000_000n),
        n = r.log(1_000n, 10_000_000_000_000n);
      const f = r.pick([0n, 50n, 200n, 1_000n]),
        s = r.pick([0n, 2_500n, 5_000n]);
      const a = r.log(1n, 1_000_000_000_000n);
      const q = ref.quoteBuySplit(a, y, n, f, s);
      if (!q) continue;
      const x = im.buyImpactBps(q as never, a, y, n);
      assert.equal(x, buyFormula(q, a, y, n), `case ${i}`);
      assert.ok(Number.isInteger(x) && x >= 0);
    }
  });
});

describe("sellImpactBps", () => {
  it("hand-computed: fee 0, 1:1 pool of 1_000_000, sell for 500_000 → tokens_in 1_500_000, impact 3334 bps", () => {
    const q = ref.quoteSellSplit(500_000n, 1_000_000n, 1_000_000n, 0n, 0n)!;
    assert.equal(q.tokens_in, 1_500_000n);
    assert.equal(im.sellImpactBps(q as never, 1_000_000n, 1_000_000n), 3_334); // 10_000 − floor(6_666.7)
  });
  it("random pools: equals the §5.2a formula, never negative", () => {
    const r = new Rng(32n);
    for (let i = 0; i < 1_000; i++) {
      const y = r.log(1_000n, 10_000_000_000_000n),
        n = r.log(1_000n, 10_000_000_000_000n);
      const f = r.pick([0n, 50n, 200n, 1_000n]),
        s = r.pick([0n, 2_500n, 5_000n]);
      const out = r.range(1n, n);
      const q = ref.quoteSellSplit(out, y, n, f, s);
      if (!q) continue;
      const x = im.sellImpactBps(q as never, y, n);
      assert.equal(x, sellFormula(q, y, n), `case ${i}`);
      assert.ok(Number.isInteger(x) && x >= 0);
    }
  });
});

describe("impactLevel (W18: block applies to buys only; big sales need a second confirmation)", () => {
  const cases: [number, string, string][] = [
    [0, "ok", "ok"],
    [500, "ok", "ok"],
    [501, "warn", "warn"],
    [1_500, "warn", "warn"],
    [1_501, "block", "confirm"],
    [10_000, "block", "confirm"],
  ];
  for (const [bps, buy, sell] of cases) {
    it(`${bps} bps → buy ${buy}, sell ${sell}`, () => {
      assert.equal(im.impactLevel("buy", bps), buy);
      assert.equal(im.impactLevel("sell", bps), sell);
    });
  }
  it("a sale is never blocked", () => {
    for (let b = 0; b <= 10_000; b += 7) assert.notEqual(im.impactLevel("sell", b), "block");
  });
});
