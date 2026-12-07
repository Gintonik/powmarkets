// docs/relay.md §4 guards (design decision 10) and invariant R4, through `checkStatic` (pure).
// q = the pure quote on the market's own reserves and fee numbers (Market.fee_bps and
// Market.protocol_fee_share_bps, never Config's), T = maxSlippageBps:
//   buy    min_out ≥ floor(q.out · (10_000 − T) / 10_000) and min_out ≥ 1
//   sell   max_in ≤ ceil(t⁺ · (10_000 + T) / 10_000), t⁺ = quote_sell_split(r + 1).tokens_in, or
//          quote_sell_split(r).tokens_in when r + 1 is None (§13 ruling 1)
//   add    min_shares ≥ max(1, floor(q.shares · (10_000 − T)/10_000)); max_yes_in / max_no_in ≤ ceil(q.add_* · (10_000 + T)/10_000)
//   remove min_yes_out / min_no_out ≥ floor(q.*_out · (10_000 − T)/10_000)
// and q must be Some. Each bound is tested exactly at the limit and one unit past it, at T = 500
// (the decided value) and T = 100 (the setting is honoured), on both sides and on two markets.
import "../helpers/blocking-stdout.ts"; // first: see the helper (force-exit truncation)
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { TransactionInstruction } from "@solana/web3.js";
import {
  EXTERNAL,
  MA,
  MB,
  plan,
  POOL_A,
  POOL_B,
  U64_MAX,
  bound,
  checkContext,
  ix,
  isRefusal,
  quoteAdd,
  quoteBuy,
  quoteRemove,
  quoteSell,
  userSigned,
  type MarketKeys,
  type Pool,
  type Side,
} from "../helpers/tx.ts";
import { MIN_LIQUIDITY } from "./../helpers/ref-amm.ts";
import * as check from "../../src/check.ts";

const U = EXTERNAL;
const UP = U.publicKey;

async function verdict(i: TransactionInstruction, t: number) {
  return check.checkStatic(userSigned([i], U), await checkContext({ maxSlippageBps: t }));
}
async function pass(i: TransactionInstruction, t: number) {
  const r = await verdict(i, t);
  assert.ok(!isRefusal(r), `expected a pass at T=${t}, got ${JSON.stringify(r)}`);
}
async function refuse(i: TransactionInstruction, t: number) {
  const r = await verdict(i, t);
  assert.ok(isRefusal(r), `expected not_allowed at T=${t}, got a pass`);
  assert.equal(r.status, 400);
  assert.equal(r.error, "not_allowed", JSON.stringify(r));
}

const MARKETS: [string, MarketKeys, Pool][] = [
  ["market A (fee 200, share 2500, y > n)", MA, POOL_A],
  ["market B (fee 300, share 1000, y < n)", MB, POOL_B],
];

for (const t of [500, 100]) {
  for (const [mlabel, m, p] of MARKETS) {
    for (const side of ["yes", "no"] as Side[]) {
      describe(`buy ${side}, ${mlabel}, T=${t}`, () => {
        const a = 25_000_000n;
        const q = quoteBuy(p, side, a)!;
        const b = bound.buyMinOut(q.out, t);
        it("min_out at the bound passes", async () => {
          assert.ok(b > 1n);
          await pass(ix.buy(UP, m, side, a, b), t);
        });
        it("min_out one unit looser → not_allowed", async () => {
          await refuse(ix.buy(UP, m, side, a, b - 1n), t);
        });
        it("min_out = q.out (exact quote, tighter) passes; u64::MAX (tighter) passes", async () => {
          await pass(ix.buy(UP, m, side, a, q.out), t);
          await pass(ix.buy(UP, m, side, a, U64_MAX), t);
        });
        it("min_out = 0 (guard off) → not_allowed", async () => {
          await refuse(ix.buy(UP, m, side, a, 0n), t);
        });
      });

      describe(`sell ${side}, ${mlabel}, T=${t}`, () => {
        const r = 12_000_000n;
        const q = quoteSell(p, side, r)!;
        const b = bound.sell(p, side, r, t)!;
        it("max_in at the bound passes", async () => {
          await pass(ix.sell(UP, m, side, r, b), t);
        });
        it("max_in one unit looser → not_allowed", async () => {
          await refuse(ix.sell(UP, m, side, r, b + 1n), t);
        });
        it("max_in = q.tokens_in passes", async () => {
          await pass(ix.sell(UP, m, side, r, q.tokens_in), t);
        });
        it("max_in = u64::MAX (guard off) → not_allowed", async () => {
          await refuse(ix.sell(UP, m, side, r, U64_MAX), t);
        });
      });
    }

    describe(`add_liquidity, ${mlabel}, T=${t}`, () => {
      const L = 40_000_000n;
      const q = quoteAdd(p, L)!;
      const ms = bound.addMinShares(q.shares, t);
      const my = bound.addMaxIn(q.add_yes, t);
      const mn = bound.addMaxIn(q.add_no, t);
      it("all three at their bounds pass", async () => {
        await pass(ix.addLiquidity(UP, m, L, ms, my, mn), t);
      });
      it("min_shares one unit looser → not_allowed", async () => {
        await refuse(ix.addLiquidity(UP, m, L, ms - 1n, my, mn), t);
      });
      it("max_yes_in one unit looser → not_allowed", async () => {
        await refuse(ix.addLiquidity(UP, m, L, ms, my + 1n, mn), t);
      });
      it("max_no_in one unit looser → not_allowed", async () => {
        await refuse(ix.addLiquidity(UP, m, L, ms, my, mn + 1n), t);
      });
      it("min_shares = 0 → not_allowed", async () => {
        await refuse(ix.addLiquidity(UP, m, L, 0n, my, mn), t);
      });
      it("max_*_in = u64::MAX → not_allowed", async () => {
        await refuse(ix.addLiquidity(UP, m, L, ms, U64_MAX, mn), t);
        await refuse(ix.addLiquidity(UP, m, L, ms, my, U64_MAX), t);
      });
    });

    describe(`remove_liquidity, ${mlabel}, T=${t}`, () => {
      const s = 60_000_000n;
      const q = quoteRemove(p, s)!;
      const by = bound.removeMinOut(q.yes_out, t);
      const bn = bound.removeMinOut(q.no_out, t);
      it("both at their bounds pass", async () => {
        await pass(ix.removeLiquidity(UP, m, s, by, bn), t);
      });
      it("min_yes_out one unit looser → not_allowed", async () => {
        await refuse(ix.removeLiquidity(UP, m, s, by - 1n, bn), t);
      });
      it("min_no_out one unit looser → not_allowed", async () => {
        await refuse(ix.removeLiquidity(UP, m, s, by, bn - 1n), t);
      });
      it("both 0 (guards off) → not_allowed", async () => {
        await refuse(ix.removeLiquidity(UP, m, s, 0n, 0n), t);
      });
    });
  }
}

describe("guards use the Market's fee numbers and reserves, not Config's", () => {
  it("buy on B at B's own bound passes, although it is looser than a Config-fee (200/2500) bound", async () => {
    const a = 25_000_000n;
    const own = bound.buyMinOut(quoteBuy(POOL_B, "yes", a)!.out, 500);
    const cfg = bound.buyMinOut(
      quoteBuy({ ...POOL_B, feeBps: 200n, shareBps: 2500n }, "yes", a)!.out,
      500,
    );
    assert.ok(own < cfg, "precondition: the bounds differ");
    await pass(ix.buy(UP, MB, "yes", a, own), 500);
  });
  it("sell on B: one unit past B's bound is refused, although it would pass with Config's fee", async () => {
    const r = 12_000_000n;
    const own = bound.sell(POOL_B, "no", r, 500)!;
    const cfg = bound.sell({ ...POOL_B, feeBps: 200n }, "no", r, 500)!;
    assert.ok(own !== cfg, "precondition: the bounds differ");
    await refuse(ix.sell(UP, MB, "no", r, own + 1n), 500);
  });
});

describe("§13 ruling 1: the sell bound uses t⁺ = tokens_in(r + 1)", () => {
  it("the app's 5 % sale of 30_000_001 shares (r = 13_407_130, tokens_in 30_000_000, max_in 31_500_002) passes", async () => {
    const s = plan.sell(POOL_A, "yes", 30_000_001n, 1_000_000_000n, 500);
    assert.equal(s.amountOut, 13_407_130n, "precondition: r");
    assert.equal(s.q.tokens_in, 30_000_000n, "precondition: tokens_in(r)");
    assert.equal(s.maxIn, 31_500_002n, "precondition: the app's max_in");
    assert.ok(
      s.maxIn > bound.sellMaxIn(s.q.tokens_in, 500),
      "precondition: looser than the old bound",
    );
    await pass(ix.sell(UP, MA, "yes", s.amountOut, s.maxIn), 500);
  });
  it("one unit over the new bound → not_allowed", async () => {
    const r = 13_407_130n;
    const b = bound.sell(POOL_A, "yes", r, 500)!;
    assert.ok(b >= 31_500_002n);
    await pass(ix.sell(UP, MA, "yes", r, b), 500);
    await refuse(ix.sell(UP, MA, "yes", r, b + 1n), 500);
  });
  it("app sales at slip 10 / 100 / 500 bps over 40 share counts all pass at T=500", async () => {
    for (const slip of [10, 100, 500])
      for (let sh = 30_000_000n; sh < 30_000_040n; sh++) {
        const s = plan.sell(POOL_A, "no", sh, 1_000_000_000n, slip);
        await pass(ix.sell(UP, MA, "no", s.amountOut, s.maxIn), 500);
      }
  });
  it("None fallback: r is the largest sellable amount (r + 1 is None) → t⁺ = tokens_in(r)", async () => {
    // binary search for the largest r with quote_sell_split(r) Some (YES side, other reserve n)
    let lo = 1n;
    let hi = POOL_A.n;
    while (lo < hi) {
      const mid = (lo + hi + 1n) / 2n;
      if (quoteSell(POOL_A, "yes", mid)) lo = mid;
      else hi = mid - 1n;
    }
    const r = lo;
    const q = quoteSell(POOL_A, "yes", r)!;
    assert.equal(quoteSell(POOL_A, "yes", r + 1n), null, "precondition: r + 1 is None");
    const b = bound.sellMaxIn(q.tokens_in, 500);
    assert.equal(bound.sell(POOL_A, "yes", r, 500), b);
    await pass(ix.sell(UP, MA, "yes", r, b), 500);
    await refuse(ix.sell(UP, MA, "yes", r, b + 1n), 500);
  });
});

describe("quote must be Some (and min_out ≥ 1)", () => {
  it("buy of 1 base unit: the quote is None (fee eats it) → not_allowed", async () => {
    assert.equal(quoteBuy(POOL_A, "yes", 1n), null);
    await refuse(ix.buy(UP, MA, "yes", 1n, 1n), 500);
  });
  it("buy amount_in = u64::MAX: quote None → not_allowed", async () => {
    assert.equal(quoteBuy(POOL_A, "yes", U64_MAX), null);
    await refuse(ix.buy(UP, MA, "yes", U64_MAX, 1n), 500);
  });
  it("tiny buy whose floored bound is 0 (out = 1): min_out = 1 passes, 0 refused", async () => {
    // on market B, YES is the dearer side, so a few base units buy exactly 1 token
    let a = 1n;
    while (a < 1_000n && quoteBuy(POOL_B, "yes", a)?.out !== 1n) a++;
    const q = quoteBuy(POOL_B, "yes", a);
    assert.equal(q?.out, 1n, "precondition: an amount buying exactly 1 token");
    assert.equal((q.out * 9_500n) / 10_000n, 0n);
    await pass(ix.buy(UP, MB, "yes", a, 1n), 500);
    await refuse(ix.buy(UP, MB, "yes", a, 0n), 500);
  });
  it("sell amount_out ≥ the other reserve: quote None → not_allowed", async () => {
    assert.equal(quoteSell(POOL_A, "yes", POOL_A.n), null);
    await refuse(ix.sell(UP, MA, "yes", POOL_A.n, U64_MAX - 1n), 500);
  });
  it("add_liquidity amount = u64::MAX: quote None → not_allowed", async () => {
    assert.equal(quoteAdd(POOL_A, U64_MAX), null);
    await refuse(ix.addLiquidity(UP, MA, U64_MAX, 1n, U64_MAX, U64_MAX), 500);
  });
  it("remove_liquidity shares = total − MIN_LIQUIDITY passes; + 1 → quote None → not_allowed", async () => {
    const max = POOL_A.totalShares - MIN_LIQUIDITY;
    const q = quoteRemove(POOL_A, max)!;
    await pass(
      ix.removeLiquidity(
        UP,
        MA,
        max,
        bound.removeMinOut(q.yes_out, 500),
        bound.removeMinOut(q.no_out, 500),
      ),
      500,
    );
    assert.equal(quoteRemove(POOL_A, max + 1n), null);
    await refuse(ix.removeLiquidity(UP, MA, max + 1n, 1n, 1n), 500);
  });
});

describe("app guards at its own settings pass (docs/webapp.md §5.2)", () => {
  // slip 0.1 %, 1 % (default) and 5 % (max): every app-built guard is within the relay's 5 %.
  for (const slip of [10, 100, 500]) {
    it(`buy / add / remove at slip ${slip} bps pass at T=500`, async () => {
      const a = 25_000_000n;
      const q = quoteBuy(POOL_A, "yes", a)!;
      let mo = (q.out * BigInt(10_000 - slip)) / 10_000n;
      if (mo < 1n) mo = 1n;
      await pass(ix.buy(UP, MA, "yes", a, mo), 500);
      const L = 40_000_000n;
      const qa = quoteAdd(POOL_A, L)!;
      const ceil = (v: bigint) => (v * BigInt(10_000 + slip) + 9_999n) / 10_000n;
      const cap = (v: bigint) => (ceil(v) < L ? ceil(v) : L);
      let msh = (qa.shares * BigInt(10_000 - slip)) / 10_000n;
      if (msh < 1n) msh = 1n;
      await pass(ix.addLiquidity(UP, MA, L, msh, cap(qa.add_yes), cap(qa.add_no)), 500);
      const s = 60_000_000n;
      const qr = quoteRemove(POOL_A, s)!;
      await pass(
        ix.removeLiquidity(
          UP,
          MA,
          s,
          (qr.yes_out * BigInt(10_000 - slip)) / 10_000n,
          (qr.no_out * BigInt(10_000 - slip)) / 10_000n,
        ),
        500,
      );
    });
  }
});
