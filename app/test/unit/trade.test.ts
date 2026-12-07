// src/lib/trade.ts — guards (docs/webapp.md §5.2, W6), auto-merge (§5.4, W8), claim payouts (§5.5, SPEC §2).
// Expected quotes come from test/helpers/ref-amm.ts (checked against the math.rs golden vectors).
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import * as ref from "../helpers/ref-amm.ts";
import { Rng } from "../helpers/rng.ts";

type Trade = typeof import("../../src/lib/trade.ts");
let t: Trade;
before(async () => {
  t = await import("../../src/lib/trade.ts");
});

const U64_MAX = ref.U64_MAX;
type Side = "yes" | "no";
interface Pool {
  y: bigint;
  n: bigint;
  total_shares: bigint;
  fee_bps: number;
  protocol_fee_share_bps: number;
}

// A seeded $100 pool at ~46% YES that has traded a bit; Market.fee_bps 200, share 2500 (SPEC defaults).
const P: Pool = {
  y: 117_391_304n,
  n: 100_000_000n,
  total_shares: 108_000_000n,
  fee_bps: 200,
  protocol_fee_share_bps: 2_500,
};
const SLIPS = [10, 50, 100, 200, 500];
const sides: Side[] = ["yes", "no"];
const res = (p: Pool, s: Side): [bigint, bigint] => (s === "yes" ? [p.y, p.n] : [p.n, p.y]);
const floorTol = (x: bigint, slip: number) => (x * (10_000n - BigInt(slip))) / 10_000n;
const ceilTol = (x: bigint, slip: number) => (x * (10_000n + BigInt(slip)) + 9_999n) / 10_000n;
const min = (a: bigint, b: bigint) => (a < b ? a : b);

/** Independent definition of maxSellForShares: the largest r in [1, other − 1] with tokens_in ≤ shares. */
function refMaxSell(p: Pool, side: Side, shares: bigint): bigint | null {
  const [sold, other] = res(p, side);
  const f = BigInt(p.fee_bps),
    s = BigInt(p.protocol_fee_share_bps);
  const fits = (r: bigint) => {
    const q = ref.quoteSellSplit(r, sold, other, f, s);
    return q !== null && q.tokens_in <= shares;
  };
  if (other < 2n || !fits(1n)) return null;
  let lo = 1n,
    hi = other - 1n;
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    if (fits(mid)) lo = mid;
    else hi = mid - 1n;
  }
  return lo;
}
const refSell = (p: Pool, side: Side, r: bigint) => {
  const [sold, other] = res(p, side);
  return ref.quoteSellSplit(r, sold, other, BigInt(p.fee_bps), BigInt(p.protocol_fee_share_bps));
};
const strip = <T extends object>(q: T, keys: (keyof T)[]) =>
  Object.fromEntries(keys.map((k) => [k, q[k]]));
const SELL_KEYS = [
  "fee",
  "lp_fee",
  "protocol_fee",
  "gross",
  "tokens_in",
  "new_reserve_sold",
  "new_reserve_other",
] as const;
const BUY_KEYS = [
  "fee",
  "lp_fee",
  "protocol_fee",
  "out",
  "new_reserve_bought",
  "new_reserve_other",
] as const;

describe("slippage settings (default 1%, adjustable 0.1%–5%)", () => {
  it("default 1%, range 0.1% (10 bps) .. 5% (500 bps)", () => {
    assert.equal(t.DEFAULT_SLIPPAGE_BPS, 100);
    assert.equal(t.MIN_SLIPPAGE_BPS, 10);
    assert.equal(t.MAX_SLIPPAGE_BPS, 500);
  });
  it("every *Plan throws RangeError for slipBps outside 10..500 (never 0, never above 5%)", () => {
    for (const bad of [0, 1, 9, -1, -50, 501, 1_000, 10_000, Number.NaN, 10.5, Infinity]) {
      assert.throws(() => t.buyPlan(P, "yes", 20_000_000n, bad), RangeError, `buyPlan ${bad}`);
      assert.throws(
        () => t.sellPlan(P, "yes", 10_000_000n, 10_000_000n, bad),
        RangeError,
        `sellPlan ${bad}`,
      );
      assert.throws(
        () => t.addLiquidityPlan(P, 10_000_000n, bad),
        RangeError,
        `addLiquidityPlan ${bad}`,
      );
      assert.throws(
        () => t.removeLiquidityPlan(P, 1_000_000n, bad),
        RangeError,
        `removeLiquidityPlan ${bad}`,
      );
    }
  });
  it("10 and 500 are accepted", () => {
    for (const ok of [10, 500]) {
      assert.ok(t.buyPlan(P, "yes", 20_000_000n, ok));
      assert.ok(t.sellPlan(P, "yes", 10_000_000n, 10_000_000n, ok));
      assert.ok(t.addLiquidityPlan(P, 10_000_000n, ok));
      assert.ok(t.removeLiquidityPlan(P, 1_000_000n, ok));
    }
  });
});

describe("buyPlan: quote = quoteBuySplit with Market fee/share; min_out = floor(out·(1 − slip)), ≥ 1 (W6)", () => {
  for (const side of sides) {
    for (const slip of SLIPS) {
      it(`${side}, slip ${slip}`, () => {
        for (const a of [1_000_000n, 20_000_000n, 333_333_333n, 5_000_000_000n]) {
          const [b, o] = res(P, side);
          const q = ref.quoteBuySplit(a, b, o, 200n, 2_500n)!;
          const plan = t.buyPlan(P, side, a, slip)!;
          assert.ok(plan, `buyPlan(${side}, ${a}) null`);
          assert.deepEqual(strip(plan.quote, [...BUY_KEYS]), strip(q, [...BUY_KEYS]));
          const want = floorTol(q.out, slip) > 0n ? floorTol(q.out, slip) : 1n;
          assert.equal(plan.min_out, want);
          assert.ok(plan.min_out >= 1n && plan.min_out <= q.out && plan.min_out !== U64_MAX);
        }
      });
    }
  }
  it("min_out is at least 1 even when the floor would be 0", () => {
    const p: Pool = {
      y: 1_000_000n,
      n: 1_000_000n,
      total_shares: 1_000_000n,
      fee_bps: 0,
      protocol_fee_share_bps: 0,
    };
    const plan = t.buyPlan(p, "yes", 1n, 100)!;
    assert.equal(plan.quote.out, 1n);
    assert.equal(plan.min_out, 1n);
  });
  it("uses the market's fee and share, not defaults", () => {
    const p: Pool = { ...P, fee_bps: 1_000, protocol_fee_share_bps: 5_000 };
    const q = ref.quoteBuySplit(20_000_000n, p.y, p.n, 1_000n, 5_000n)!;
    assert.deepEqual(
      strip(t.buyPlan(p, "yes", 20_000_000n, 50)!.quote, [...BUY_KEYS]),
      strip(q, [...BUY_KEYS]),
    );
  });
  it("null when the quote is None (zero amount, empty pool, out = 0)", () => {
    assert.equal(t.buyPlan(P, "yes", 0n, 50), null);
    assert.equal(t.buyPlan({ ...P, y: 0n, n: 0n, total_shares: 0n }, "yes", 20_000_000n, 50), null);
    assert.equal(t.buyPlan({ ...P, y: 1n, n: 10_000_000_000n }, "yes", 1n, 50), null);
    assert.equal(t.buyPlan(P, "no", U64_MAX, 50), null);
  });
});

describe("maxSellForShares (§5.2: largest r ≥ 1 with tokens_in ≤ shares, r ≤ other reserve − 1)", () => {
  for (const side of sides) {
    it(`${side}: equals the independent binary search, and is maximal`, () => {
      for (const shares of [
        2_000_000n,
        10_000_000n,
        47_000_000n,
        99_999_999n,
        1_000_000_000n,
        U64_MAX,
      ]) {
        const got = t.maxSellForShares(P, side, shares)!;
        const want = refMaxSell(P, side, shares)!;
        assert.equal(got.amount_out, want, `${side} ${shares}`);
        assert.deepEqual(
          strip(got.quote, [...SELL_KEYS]),
          strip(refSell(P, side, want)!, [...SELL_KEYS]),
        );
        assert.ok(got.quote.tokens_in <= shares);
        const next = refSell(P, side, got.amount_out + 1n);
        assert.ok(next === null || next.tokens_in > shares, "not maximal");
        const [, other] = res(P, side);
        assert.ok(got.amount_out <= other - 1n);
      }
    });
    it(`${side}: exact fit and one unit short`, () => {
      const r0 = 12_345_678n;
      const exact = refSell(P, side, r0)!.tokens_in;
      const fit = t.maxSellForShares(P, side, exact)!;
      assert.ok(fit.amount_out >= r0);
      assert.ok(fit.quote.tokens_in <= exact);
      const short = t.maxSellForShares(P, side, exact - 1n)!;
      assert.ok(
        short.amount_out < r0 || refSell(P, side, short.amount_out)!.tokens_in <= exact - 1n,
      );
      assert.equal(short.amount_out, refMaxSell(P, side, exact - 1n));
    });
  }
  it("null when nothing fits (0 shares, 1 base unit, empty pool)", () => {
    assert.equal(t.maxSellForShares(P, "yes", 0n), null);
    assert.equal(t.maxSellForShares(P, "yes", 1n), null); // r = 1 needs ≥ 2 tokens at 2% fee
    assert.equal(
      t.maxSellForShares({ ...P, y: 0n, n: 0n, total_shares: 0n }, "no", 10_000_000n),
      null,
    );
  });
  it("random pools: always the maximal r", () => {
    const r = new Rng(21n);
    for (let i = 0; i < 150; i++) {
      const p: Pool = {
        y: r.log(1_001n, 10_000_000_000_000n),
        n: r.log(1_001n, 10_000_000_000_000n),
        total_shares: 1_000_000n,
        fee_bps: r.pick([0, 50, 200, 1_000]),
        protocol_fee_share_bps: r.pick([0, 2_500, 5_000]),
      };
      const side = r.pick(sides);
      const shares = r.log(1n, 100_000_000_000_000n);
      const got = t.maxSellForShares(p, side, shares);
      assert.equal(got?.amount_out ?? null, refMaxSell(p, side, shares), `case ${i}`);
    }
  });
});

describe("sellPlan: amount_out = maxSellForShares(s); max_in = min(balance, ceil(s·(1 + slip))) (W6)", () => {
  for (const side of sides) {
    for (const slip of SLIPS) {
      it(`${side}, slip ${slip}`, () => {
        for (const [s, bal] of [
          [10_000_000n, 50_000_000n],
          [10_000_000n, 10_020_000n],
          [10_000_000n, 10_000_000n],
          [1_000_001n, 5_000_000n],
          [47_300_000n, 47_300_000n],
        ] as [bigint, bigint][]) {
          const plan = t.sellPlan(P, side, s, bal, slip)!;
          const r = refMaxSell(P, side, s)!;
          assert.equal(plan.amount_out, r);
          assert.deepEqual(
            strip(plan.quote, [...SELL_KEYS]),
            strip(refSell(P, side, r)!, [...SELL_KEYS]),
          );
          assert.equal(plan.max_in, min(bal, ceilTol(s, slip)));
          assert.ok(plan.max_in <= bal && plan.max_in >= plan.quote.tokens_in);
          assert.ok(plan.max_in > 0n && plan.max_in !== U64_MAX);
        }
      });
    }
  }
  it("ceil, not floor or round, on the tolerance", () => {
    // 1_000_001 · 1.005 = 1_005_001.005 → 1_005_002
    assert.equal(t.sellPlan(P, "yes", 1_000_001n, 9_000_000n, 50)!.max_in, 1_005_002n);
  });
  it("null when no amount can be quoted", () => {
    assert.equal(t.sellPlan(P, "yes", 0n, 10_000_000n, 50), null);
    assert.equal(t.sellPlan(P, "yes", 1n, 10_000_000n, 50), null);
  });
});

describe("sellAllPlan: s = balance, max_in = balance (no dust left)", () => {
  for (const side of sides) {
    it(side, () => {
      for (const bal of [2_000_000n, 41_399_999n, 100_000_000n, 99_999_999_999n]) {
        const plan = t.sellAllPlan(P, side, bal)!;
        const r = refMaxSell(P, side, bal)!;
        assert.equal(plan.amount_out, r);
        assert.equal(plan.max_in, bal);
        assert.deepEqual(
          strip(plan.quote, [...SELL_KEYS]),
          strip(refSell(P, side, r)!, [...SELL_KEYS]),
        );
      }
    });
  }
  it("null for a zero balance", () => assert.equal(t.sellAllPlan(P, "yes", 0n), null));
});

describe("addLiquidityPlan: all three guards set (SPEC §3.3; W6: min_shares ≥ 1, max_*_in ≤ L)", () => {
  const pools: Pool[] = [
    P,
    { ...P, y: P.n, n: P.y },
    { ...P, y: 100_000_000n, n: 100_000_000n, total_shares: 100_000_000n },
  ];
  for (const [pi, p] of pools.entries()) {
    for (const slip of SLIPS) {
      it(`pool ${pi}, slip ${slip}`, () => {
        for (const L of [1_000_000n, 10_000_000n, 250_000_000n, 3n]) {
          const q = ref.quoteAddLiquidity(L, p.y, p.n, p.total_shares);
          const plan = t.addLiquidityPlan(p, L, slip);
          if (!q) {
            assert.equal(plan, null);
            continue;
          }
          assert.ok(plan);
          assert.deepEqual(plan.quote, q);
          const ms = floorTol(q.shares, slip);
          assert.equal(plan.min_shares, ms > 0n ? ms : 1n);
          assert.equal(plan.max_yes_in, min(L, ceilTol(q.add_yes, slip)));
          assert.equal(plan.max_no_in, min(L, ceilTol(q.add_no, slip)));
          assert.ok(plan.min_shares >= 1n && plan.min_shares <= q.shares);
          assert.ok(plan.max_yes_in >= q.add_yes && plan.max_yes_in <= L);
          assert.ok(plan.max_no_in >= q.add_no && plan.max_no_in <= L);
        }
      });
    }
  }
  it("null when the quote is None", () => {
    assert.equal(t.addLiquidityPlan(P, 0n, 50), null);
    assert.equal(t.addLiquidityPlan({ ...P, total_shares: 0n }, 10_000_000n, 50), null);
  });
});

describe("removeLiquidityPlan: min_yes_out / min_no_out = floor(out·(1 − slip))", () => {
  for (const slip of SLIPS) {
    it(`slip ${slip}`, () => {
      for (const s of [1_000_000n, 54_321_000n, P.total_shares - 1_000n]) {
        const q = ref.quoteRemoveLiquidity(s, P.y, P.n, P.total_shares)!;
        const plan = t.removeLiquidityPlan(P, s, slip)!;
        assert.deepEqual(plan.quote, q);
        assert.equal(plan.min_yes_out, floorTol(q.yes_out, slip));
        assert.equal(plan.min_no_out, floorTol(q.no_out, slip));
        assert.ok(plan.min_yes_out > 0n && plan.min_no_out > 0n); // W6 for normal sizes
        assert.ok(plan.min_yes_out <= q.yes_out && plan.min_no_out <= q.no_out);
      }
    });
  }
  it("null when the quote is None (locked MIN_LIQUIDITY, zero)", () => {
    assert.equal(t.removeLiquidityPlan(P, P.total_shares - 999n, 50), null);
    assert.equal(t.removeLiquidityPlan(P, 0n, 50), null);
    assert.equal(t.removeLiquidityPlan({ ...P, total_shares: 1_000n }, 1n, 50), null);
  });
});

describe("auto-merge amounts never exceed what the user is guaranteed to hold (§5.4, W8)", () => {
  it("mergeAfterBuy = min(other balance, side balance + min_out); 0 = no merge", () => {
    assert.equal(t.mergeAfterBuy("yes", 0n, 0n, 47_000_000n), 0n);
    assert.equal(t.mergeAfterBuy("yes", 0n, 30_000_000n, 47_000_000n), 30_000_000n);
    assert.equal(t.mergeAfterBuy("no", 5_000_000n, 30_000_000n, 20_000_000n), 25_000_000n);
    assert.equal(t.mergeAfterBuy("no", 0n, 30_000_000n, 30_000_000n), 30_000_000n);
    assert.equal(t.mergeAfterBuy("yes", 10_000_000n, 0n, 1n), 0n);
  });
  it("mergeAfterRemove = min(yes + min_yes_out, no + min_no_out)", () => {
    assert.equal(t.mergeAfterRemove(0n, 0n, 9_000_000n, 7_000_000n), 7_000_000n);
    assert.equal(t.mergeAfterRemove(5_000_000n, 0n, 9_000_000n, 7_000_000n), 7_000_000n);
    assert.equal(t.mergeAfterRemove(0n, 5_000_000n, 9_000_000n, 7_000_000n), 9_000_000n);
    assert.equal(t.mergeAfterRemove(0n, 0n, 0n, 7_000_000n), 0n);
  });
  it("random: equals the min, never above either guaranteed side", () => {
    const r = new Rng(22n);
    for (let i = 0; i < 2_000; i++) {
      const [sb, ob, mo] = [
        r.log(1n, U64_MAX / 4n) - 1n,
        r.log(1n, U64_MAX / 4n) - 1n,
        r.log(1n, U64_MAX / 4n),
      ];
      const m = t.mergeAfterBuy(r.pick(sides), sb, ob, mo);
      assert.equal(m, min(ob, sb + mo));
      const [y, n, my, mn] = [sb, ob, mo, r.log(1n, U64_MAX / 4n) - 1n];
      assert.equal(t.mergeAfterRemove(y, n, my, mn), min(y + my, n + mn));
    }
  });
});

describe("redeemPayout (SPEC §2; Called off pays floor(yes/2) + floor(no/2))", () => {
  it("YES / NO / Void", () => {
    assert.equal(t.redeemPayout("Yes", 47_600_000n, 3_000_000n), 47_600_000n);
    assert.equal(t.redeemPayout("No", 47_600_000n, 3_000_000n), 3_000_000n);
    assert.equal(t.redeemPayout("Void", 47_600_000n, 3_000_000n), 25_300_000n);
    assert.equal(t.redeemPayout("Yes", 0n, 9n), 0n);
    assert.equal(t.redeemPayout("No", 9n, 0n), 0n);
    assert.equal(t.redeemPayout("Yes", U64_MAX, 0n), U64_MAX);
  });
  it("Void with odd amounts floors each side separately", () => {
    assert.equal(t.redeemPayout("Void", 1n, 1n), 0n); // not floor(2/2) = 1
    assert.equal(t.redeemPayout("Void", 3n, 5n), 3n); // 1 + 2, not 4
    assert.equal(t.redeemPayout("Void", 47_600_001n, 3n), 23_800_001n);
    assert.equal(t.redeemPayout("Void", 0n, 0n), 0n);
    assert.equal(t.redeemPayout("Void", U64_MAX, U64_MAX), U64_MAX - 1n);
  });
});

describe("parseSlippagePercent (Advanced setting: 0.1%..5% in 0.1% steps → bps)", () => {
  const ok: [string, number][] = [
    ["0.1", 10],
    ["1", 100],
    ["1.0", 100],
    ["2.5", 250],
    ["0.5", 50],
    ["5", 500],
    ["5.0", 500],
    ["4.9", 490],
  ];
  for (const [s, want] of ok)
    it(`${JSON.stringify(s)} → ${want}`, () => assert.equal(t.parseSlippagePercent(s), want));
  const bad = [
    "0",
    "0.0",
    "0.05",
    "0.09",
    "5.1",
    "6",
    "10",
    "-1",
    "1.25",
    "1e0",
    " 1",
    "1 ",
    "1.",
    "",
    "%1",
    "1%",
    "NaN",
    "Infinity",
    "0x1",
  ];
  for (const s of bad)
    it(`refuses ${JSON.stringify(s)}`, () => assert.equal(t.parseSlippagePercent(s), null));
  it("every accepted value is a valid *Plan slippage", () => {
    for (let tenths = 1; tenths <= 50; tenths++) {
      const s = `${Math.floor(tenths / 10)}.${tenths % 10}`;
      const bps = t.parseSlippagePercent(s);
      assert.equal(bps, tenths * 10, s);
      assert.ok(t.buyPlan(P, "yes", 20_000_000n, bps as number));
    }
  });
});
