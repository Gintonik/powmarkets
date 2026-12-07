// Property tests on src/lib/amm.ts (SPEC §3, §3.4; docs/webapp.md §9(a)). Seeded, reproducible.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { Rng } from "../helpers/rng.ts";

type Amm = typeof import("../../src/lib/amm.ts");
let amm: Amm;
before(async () => {
  amm = await import("../../src/lib/amm.ts");
});

const N = 1_500;
const FEES = [50n, 200n, 1_000n] as const; // MIN_FEE_BPS..MAX_FEE_BPS (SPEC §3)
const ALL_FEES = [0n, 50n, 200n, 1_000n, 9_999n] as const;
const SHARES = [0n, 2_500n, 5_000n, 10_000n] as const;

/** A realistic pool: reserves $0.001 .. $10M, either side up to ~99:1. */
function pool(r: Rng): { y: bigint; n: bigint } {
  const y = r.log(1_000n, 10_000_000_000_000n);
  const n = r.log(1_000n, 10_000_000_000_000n);
  return { y, n };
}

describe("k never decreases (SPEC §3, §3.4)", () => {
  it("buy: y2·n1 ≥ (y+lp_fee)(n+lp_fee) ≥ y·n", () => {
    const r = new Rng(1n);
    for (let i = 0; i < N; i++) {
      const { y, n } = pool(r);
      const a = r.log(1n, 1_000_000_000_000n);
      const f = r.pick(ALL_FEES),
        s = r.pick(SHARES);
      const q = amm.quoteBuySplit(a, y, n, f, s);
      if (!q) continue;
      const k1 = q.new_reserve_bought * q.new_reserve_other;
      assert.ok(k1 >= (y + q.lp_fee) * (n + q.lp_fee), `seed 1 case ${i}`);
      assert.ok(k1 >= y * n, `seed 1 case ${i}`);
    }
  });
  it("sell: new_sold·new_other ≥ y·n", () => {
    const r = new Rng(2n);
    for (let i = 0; i < N; i++) {
      const { y, n } = pool(r);
      const out = r.range(1n, n);
      const f = r.pick(ALL_FEES),
        s = r.pick(SHARES);
      const q = amm.quoteSellSplit(out, y, n, f, s);
      if (!q) continue;
      assert.ok(q.new_reserve_sold * q.new_reserve_other >= y * n, `seed 2 case ${i}`);
    }
  });
  it("add liquidity: k grows and reserves per share never decrease", () => {
    const r = new Rng(3n);
    for (let i = 0; i < N; i++) {
      const { y, n } = pool(r);
      const t = r.log(1_001n, 10_000_000_000_000n);
      const L = r.log(1n, 1_000_000_000_000n);
      const q = amm.quoteAddLiquidity(L, y, n, t);
      if (!q) continue;
      const y2 = y + q.add_yes,
        n2 = n + q.add_no,
        t2 = t + q.shares;
      assert.ok(y2 * n2 >= y * n);
      assert.ok(y2 * t >= y * t2, `y/T fell, seed 3 case ${i}`);
      assert.ok(n2 * t >= n * t2, `n/T fell, seed 3 case ${i}`);
      assert.equal(q.add_yes + q.yes_returned, L);
      assert.equal(q.add_no + q.no_returned, L);
    }
  });
});

describe("rounding favours the pool", () => {
  it("buy: out ≤ the exact real-valued out (y1 − k/n1)", () => {
    const r = new Rng(4n);
    for (let i = 0; i < N; i++) {
      const { y, n } = pool(r);
      const a = r.log(1n, 1_000_000_000_000n);
      const f = r.pick(ALL_FEES),
        s = r.pick(SHARES);
      const q = amm.quoteBuySplit(a, y, n, f, s);
      if (!q) continue;
      const k = (y + q.lp_fee) * (n + q.lp_fee);
      const y1 = y + a - q.protocol_fee,
        n1 = n + a - q.protocol_fee;
      assert.equal(q.new_reserve_other, n1);
      assert.ok((y1 - q.out) * n1 >= k, `out too large, seed 4 case ${i}`);
      // and the fee is rounded up
      assert.ok(q.fee * 10_000n >= a * f);
      assert.ok(q.protocol_fee * 10_000n <= q.fee * s);
      assert.equal(q.lp_fee + q.protocol_fee, q.fee);
    }
  });
  it("sell: tokens_in ≥ the exact real-valued tokens_in, and gross covers the fee", () => {
    const r = new Rng(5n);
    for (let i = 0; i < N; i++) {
      const { y, n } = pool(r);
      const out = r.range(1n, n);
      const f = r.pick(ALL_FEES),
        s = r.pick(SHARES);
      const q = amm.quoteSellSplit(out, y, n, f, s);
      if (!q) continue;
      assert.ok(q.gross * (10_000n - f) >= out * 10_000n);
      assert.equal(q.fee, q.gross - out);
      assert.ok(
        (y + q.tokens_in - q.gross) * (n - q.gross) >= y * n,
        `tokens_in too small, seed 5 case ${i}`,
      );
      assert.equal(q.lp_fee + q.protocol_fee, q.fee);
    }
  });
  it("remove liquidity: outputs are floored (never more than the pro-rata share)", () => {
    const r = new Rng(6n);
    for (let i = 0; i < N; i++) {
      const { y, n } = pool(r);
      const t = r.log(1_001n, 10_000_000_000_000n);
      const sh = r.range(1n, t - 1_000n);
      const q = amm.quoteRemoveLiquidity(sh, y, n, t);
      if (!q) continue;
      assert.ok(q.yes_out * t <= sh * y);
      assert.ok(q.no_out * t <= sh * n);
    }
  });
  it("add then remove of the new shares never returns more than was put in", () => {
    const r = new Rng(7n);
    for (let i = 0; i < N; i++) {
      const { y, n } = pool(r);
      const t = r.log(1_001n, 10_000_000_000_000n);
      const L = r.log(1n, 1_000_000_000_000n);
      const q = amm.quoteAddLiquidity(L, y, n, t);
      if (!q) continue;
      const back = amm.quoteRemoveLiquidity(q.shares, y + q.add_yes, n + q.add_no, t + q.shares);
      if (!back) continue;
      assert.ok(back.yes_out <= q.add_yes, `seed 7 case ${i}`);
      assert.ok(back.no_out <= q.add_no, `seed 7 case ${i}`);
    }
  });
});

/** Largest r whose sell needs ≤ `have` tokens (brute binary search over amm.quoteSellSplit). */
function sellAll(have: bigint, y: bigint, n: bigint, f: bigint, s: bigint): bigint {
  let lo = 0n,
    hi = n - 1n;
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    const q = amm.quoteSellSplit(mid, y, n, f, s);
    if (q && q.tokens_in <= have) lo = mid;
    else hi = mid - 1n;
  }
  return lo;
}

describe("buy-then-sell never profits the trader", () => {
  it("buy $a of a side, then sell everything received: USDC back ≤ a (any fee incl. 0, any share)", () => {
    const r = new Rng(8n);
    for (let i = 0; i < 600; i++) {
      const { y, n } = pool(r);
      const a = r.log(1n, 1_000_000_000_000n);
      const f = r.pick(ALL_FEES),
        s = r.pick(SHARES);
      const b = amm.quoteBuySplit(a, y, n, f, s);
      if (!b) continue;
      const back = sellAll(b.out, b.new_reserve_bought, b.new_reserve_other, f, s);
      assert.ok(back <= a, `profit: paid ${a}, got ${back} (seed 8 case ${i})`);
    }
  });
  it("sell for r, then buy back with r: never ends with more tokens than before", () => {
    const r = new Rng(9n);
    for (let i = 0; i < N; i++) {
      const { y, n } = pool(r);
      const out = r.range(1n, n);
      const f = r.pick(ALL_FEES),
        s = r.pick(SHARES);
      const q = amm.quoteSellSplit(out, y, n, f, s);
      if (!q) continue;
      const b = amm.quoteBuySplit(out, q.new_reserve_sold, q.new_reserve_other, f, s);
      if (!b) continue;
      assert.ok(b.out <= q.tokens_in, `seed 9 case ${i}`);
    }
  });
});

describe("seed price matches the requested probability (SPEC §3.3 step 4)", () => {
  it("within 1 bp for L ≥ 10_000, erring away from 50%", () => {
    const r = new Rng(10n);
    for (let i = 0; i < N; i++) {
      const L = r.log(10_000n, 1_000_000_000_000_000n);
      const p = r.range(100n, 9_900n);
      const s = amm.seedReserves(L, p);
      assert.ok(s, `seedReserves(${L}, ${p}) must be Some`);
      const [y, n, yr, nr] = s!;
      const err = n * 10_000n - p * (y + n); // = (price_yes − p) · (y + n), in bp units
      assert.ok(err <= y + n && -err <= y + n, `>1 bp off: L=${L} p=${p}`);
      if (p >= 5_000n) assert.ok(err >= 0n, `p_yes < p for p ≥ 5000: L=${L} p=${p}`);
      else assert.ok(err <= 0n, `p_yes > p for p < 5000: L=${L} p=${p}`);
      assert.equal(y + yr, L);
      assert.equal(n + nr, L);
    }
  });
  it("devnet opening range 30%..70% at the operational $5 seed: price_yes_bps within 1 of p", () => {
    for (let p = 3_000n; p <= 7_000n; p += 1n) {
      const [y, n] = amm.seedReserves(5_000_000n, p)!;
      const shown = BigInt(amm.priceYesBps(y, n)!);
      assert.ok(shown >= p - 1n && shown <= p + 1n, `p=${p}: shown ${shown}`);
    }
  });
});

describe("sell monotonicity (docs/webapp.md §5.2: the binary search relies on it)", () => {
  it("tokens_in is non-decreasing in r, and None is a suffix", () => {
    const r = new Rng(11n);
    for (let i = 0; i < 300; i++) {
      const { y, n } = pool(r);
      const f = r.pick(ALL_FEES),
        s = r.pick(SHARES);
      let prev = 0n,
        seenNone = false;
      const step = n / 200n + 1n;
      for (let out = 1n; out < n + 3n; out += step) {
        const q = amm.quoteSellSplit(out, y, n, f, s);
        if (!q) {
          seenNone = true;
          continue;
        }
        assert.ok(!seenNone, `Some after None at r=${out} (seed 11 case ${i})`);
        assert.ok(q.tokens_in >= prev, `tokens_in fell at r=${out} (seed 11 case ${i})`);
        prev = q.tokens_in;
      }
      // consecutive r near a random point
      const r0 = r.range(1n, n);
      const a = amm.quoteSellSplit(r0, y, n, f, s),
        b = amm.quoteSellSplit(r0 + 1n, y, n, f, s);
      if (a && b) assert.ok(b.tokens_in >= a.tokens_in);
      if (!a) assert.equal(b, null);
    }
  });
});

describe("split functions with share 0 equal the unsplit ones (SPEC §3.4 properties)", () => {
  it("buy and sell", () => {
    const r = new Rng(12n);
    for (let i = 0; i < N; i++) {
      const { y, n } = pool(r);
      const a = r.log(1n, 1_000_000_000_000n);
      const f = r.pick(ALL_FEES);
      const b = amm.quoteBuy(a, y, n, f),
        bs = amm.quoteBuySplit(a, y, n, f, 0n);
      assert.equal(b === null, bs === null);
      if (b && bs) {
        assert.deepEqual(
          [bs.fee, bs.lp_fee, bs.protocol_fee, bs.out, bs.new_reserve_bought, bs.new_reserve_other],
          [b.fee, b.fee, 0n, b.out, b.new_reserve_bought, b.new_reserve_other],
        );
      }
      const out = r.range(1n, n);
      const q = amm.quoteSell(out, y, n, f),
        qs = amm.quoteSellSplit(out, y, n, f, 0n);
      assert.equal(q === null, qs === null);
      if (q && qs) {
        assert.deepEqual(
          [
            qs.fee,
            qs.lp_fee,
            qs.protocol_fee,
            qs.gross,
            qs.tokens_in,
            qs.new_reserve_sold,
            qs.new_reserve_other,
          ],
          [q.fee, q.fee, 0n, q.gross, q.tokens_in, q.new_reserve_sold, q.new_reserve_other],
        );
      }
    }
  });
  it("fee ≥ 1 for every trade when fee_bps ≥ MIN_FEE_BPS", () => {
    const r = new Rng(13n);
    for (let i = 0; i < N; i++) {
      const { y, n } = pool(r);
      const f = r.pick(FEES);
      const b = amm.quoteBuySplit(r.log(1n, 1_000_000n), y, n, f, r.pick(SHARES));
      if (b) assert.ok(b.fee >= 1n);
      const s = amm.quoteSellSplit(r.range(1n, n), y, n, f, r.pick(SHARES));
      if (s) assert.ok(s.fee >= 1n);
    }
  });
});
