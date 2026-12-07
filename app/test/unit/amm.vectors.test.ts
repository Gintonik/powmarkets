// W5: every app quote equals math.rs exactly (same Some/None, same integers) — docs/webapp.md §5.1, §9(a).
// The vectors come from the real math.rs (app/test/gen/amm-vectors), not from a hand port.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { VECTORS, pick } from "../helpers/vectors.ts";

type Amm = typeof import("../../src/lib/amm.ts");
let amm: Amm;
before(async () => {
  amm = await import("../../src/lib/amm.ts");
});

const TS_NAME: Record<string, string> = {
  seed_reserves: "seedReserves",
  quote_buy: "quoteBuy",
  quote_sell: "quoteSell",
  split_fee: "splitFee",
  quote_buy_split: "quoteBuySplit",
  quote_sell_split: "quoteSellSplit",
  quote_add_liquidity: "quoteAddLiquidity",
  quote_remove_liquidity: "quoteRemoveLiquidity",
};

describe("amm.ts constants", () => {
  it("BPS, MIN_LIQUIDITY, U64_MAX are the math.rs bigints", () => {
    assert.equal(amm.BPS, 10_000n);
    assert.equal(amm.MIN_LIQUIDITY, 1_000n);
    assert.equal(amm.U64_MAX, 18_446_744_073_709_551_615n);
  });
});

describe("amm.ts equals math.rs on every golden vector (W5)", () => {
  for (const fn of Object.keys(TS_NAME)) {
    it(`${TS_NAME[fn]} ≡ ${fn}`, () => {
      const f = (amm as unknown as Record<string, (...a: bigint[]) => unknown>)[
        TS_NAME[fn] as string
      ];
      assert.equal(typeof f, "function", `amm.ts must export ${TS_NAME[fn]}`);
      let checked = 0;
      for (const [i, v] of VECTORS.entries()) {
        if (v.fn !== fn) continue;
        const got = pick(fn, f(...v.args.map(BigInt)), v.result ? Object.keys(v.result) : []);
        assert.deepEqual(got, v.result, `vector #${i}: ${fn}(${v.args.join(", ")})`);
        checked++;
      }
      assert.ok(checked > 0);
    });
  }
});

describe("amm.ts: every argument is a u64 (negative or > U64_MAX → null, never a result, never a throw)", () => {
  // A valid Some case per function; each argument in turn is replaced by -1 and U64_MAX + 1.
  const ok: Record<string, bigint[]> = {
    seedReserves: [100_000_000n, 4_600n],
    quoteBuy: [20_000_000n, 100_000_000n, 100_000_000n, 200n],
    quoteSell: [5_000_000n, 100_000_000n, 100_000_000n, 200n],
    splitFee: [400_000n, 2_500n],
    quoteBuySplit: [20_000_000n, 100_000_000n, 100_000_000n, 200n, 2_500n],
    quoteSellSplit: [5_000_000n, 100_000_000n, 100_000_000n, 200n, 2_500n],
    quoteAddLiquidity: [10_000_000n, 100_000_000n, 80_000_000n, 100_000_000n],
    quoteRemoveLiquidity: [10_000_000n, 100_000_000n, 80_000_000n, 100_000_000n],
    priceYesBps: [100_000_000n, 80_000_000n],
  };
  for (const [name, args] of Object.entries(ok)) {
    it(`${name}`, () => {
      const f = (amm as unknown as Record<string, (...a: bigint[]) => unknown>)[name];
      assert.equal(typeof f, "function", `amm.ts must export ${name}`);
      assert.notEqual(f!(...args), null, `${name}(${args.join(", ")}) should be Some`);
      for (let i = 0; i < args.length; i++) {
        for (const bad of [-1n, -(1n << 64n), 1n << 64n, 1n << 128n]) {
          const a = [...args];
          a[i] = bad;
          assert.equal(f!(...a), null, `${name} with arg ${i} = ${bad} must be null`);
        }
      }
    });
  }
});

describe("priceYesBps (docs/webapp.md §5.1: floor(n·10000/(y+n)); null if y+n = 0)", () => {
  it("formula, rounding down, and the zero pool", () => {
    assert.equal(amm.priceYesBps(0n, 0n), null);
    assert.equal(amm.priceYesBps(1n, 1n), 5_000);
    assert.equal(amm.priceYesBps(2n, 1n), 3_333); // 3333.33 → floor
    assert.equal(amm.priceYesBps(1n, 2n), 6_666); // 6666.67 → floor, not 6667
    assert.equal(amm.priceYesBps(0n, 5n), 10_000);
    assert.equal(amm.priceYesBps(5n, 0n), 0);
    assert.equal(amm.priceYesBps(54_000_000n, 46_000_000n), 4_600);
    assert.equal(amm.priceYesBps(amm.U64_MAX, amm.U64_MAX), 5_000); // y + n > u64: no overflow in the client
    assert.equal(amm.priceYesBps(1n, amm.U64_MAX), 9_999);
    assert.equal(typeof amm.priceYesBps(3n, 7n), "number");
  });
  it("matches floor(n·10000/(y+n)) on random pools", () => {
    let s = 12345n;
    for (let i = 0; i < 2_000; i++) {
      s = (s * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
      const y = s >> 20n;
      s = (s * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
      const n = s >> BigInt(i % 60);
      const want = y + n === 0n ? null : Number((n * 10_000n) / (y + n));
      assert.equal(amm.priceYesBps(y, n), want, `priceYesBps(${y}, ${n})`);
    }
  });
});
