// Regression, docs/webapp.md §13 ruling 10 (claims, §5.5) and ruling 11 (Back the pool, §5.6).
// R10: the Claim button shows whenever the claim payout > 0, pool shares included. Claims use the minimum guard
//      (10 bps); a guard that floors to 0 on one side uses 1 on the non-zero side. Claim all reports a partial
//      result ("Claimed $X; the rest didn't go through. Try again.") and records each landed claim.
// R11: a withdrawal records `received` = the merged USDC amount.
//
// NEW CONTRACT HOOKS:
//   src/lib/claims.ts
//   export const CLAIM_GUARD_BPS: 10;
//   export function claimGuards(q: RemoveLiquidityQuote): { minYesOut: bigint; minNoOut: bigint };
//     // floor(out·(10_000 − 10)/10_000); a side with out > 0 that floors to 0 → 1; out = 0 → 0
//   export function claimPlan(m: { outcome: Outcome; y: bigint; n: bigint; total_shares: bigint },
//     h: { yes: bigint; no: bigint; lp: bigint }):
//     { payout: bigint; lpGuards: { minYesOut: bigint; minNoOut: bigint } | null } | null;  // null when payout = 0
//   export function claimAllSummary(r: { market_id: string; payout: bigint; landed: boolean }[]):
//     { text: string; landed: string[] };
//   src/lib/trade.ts
//   export function poolWithdrawal(p: PoolState, shares: bigint, yesBal: bigint, noBal: bigint, slipBps: number):
//     { plan: ReturnType<typeof removeLiquidityPlan>; merge: bigint; received_usdc: bigint } | null;
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import * as ref from "../helpers/ref-amm.ts";

type Claims = typeof import("../../src/lib/claims.ts");
type Trade = typeof import("../../src/lib/trade.ts");
let cl: Claims;
let t: Trade;
before(async () => {
  cl = await import("../../src/lib/claims.ts");
  t = await import("../../src/lib/trade.ts");
});

const MKT = { y: 120_000_000n, n: 80_000_000n, total_shares: 100_000_000n };
const guard = (x: bigint) => (x === 0n ? 0n : (x * 9_990n) / 10_000n || 1n);

describe("R10: claim guards are 10 bps, never 0 on a non-zero side", () => {
  it("CLAIM_GUARD_BPS", () => assert.equal(cl.CLAIM_GUARD_BPS, 10));
  it("floor(out·0.999) on normal sizes", () => {
    assert.deepEqual(cl.claimGuards({ yes_out: 10_000_000n, no_out: 7_000_001n }), {
      minYesOut: 9_990_000n,
      minNoOut: 6_993_000n,
    });
  });
  it("a side that floors to 0 uses 1; an empty side stays 0", () => {
    assert.deepEqual(cl.claimGuards({ yes_out: 1n, no_out: 0n }), { minYesOut: 1n, minNoOut: 0n });
    assert.deepEqual(cl.claimGuards({ yes_out: 0n, no_out: 999n }), {
      minYesOut: 0n,
      minNoOut: 998n,
    });
    assert.deepEqual(cl.claimGuards({ yes_out: 1_000n, no_out: 1_001n }), {
      minYesOut: 999n,
      minNoOut: 999n,
    });
    assert.deepEqual(cl.claimGuards({ yes_out: 2n, no_out: 1n }), { minYesOut: 1n, minNoOut: 1n });
  });
});

describe("R10: claimPlan shows the button whenever the payout > 0, pool shares included", () => {
  for (const outcome of ["Yes", "No", "Void"] as const) {
    it(`${outcome}: only pool shares held → a claim with LP guards`, () => {
      const h = { yes: 0n, no: 0n, lp: 5_000_000n };
      const q = ref.quoteRemoveLiquidity(h.lp, MKT.y, MKT.n, MKT.total_shares)!;
      const g = { minYesOut: guard(q.yes_out), minNoOut: guard(q.no_out) };
      const r = cl.claimPlan({ outcome, ...MKT }, h);
      assert.ok(r, "Claim must show for an LP-only holder");
      assert.deepEqual(r.lpGuards, g);
      const lo = t.redeemPayout(outcome, g.minYesOut, g.minNoOut);
      const hi = t.redeemPayout(outcome, q.yes_out, q.no_out);
      assert.ok(
        r.payout > 0n && r.payout >= lo && r.payout <= hi,
        `payout ${r.payout} not in [${lo}, ${hi}]`,
      );
    });
  }
  it("tokens only: payout = redeemPayout, no LP guards", () => {
    assert.deepEqual(cl.claimPlan({ outcome: "Void", ...MKT }, { yes: 3n, no: 5n, lp: 0n }), {
      payout: 3n,
      lpGuards: null,
    });
  });
  it("nothing to pay → no button (null)", () => {
    assert.equal(
      cl.claimPlan({ outcome: "No", ...MKT }, { yes: 9_000_000n, no: 0n, lp: 0n }),
      null,
    );
    assert.equal(cl.claimPlan({ outcome: "Void", ...MKT }, { yes: 1n, no: 1n, lp: 0n }), null);
    assert.equal(cl.claimPlan({ outcome: "Yes", ...MKT }, { yes: 0n, no: 0n, lp: 0n }), null);
  });
});

describe("R10: claim all reports a partial result and records each landed claim", () => {
  it("partial: exact text with the landed sum (floored to the cent), landed ids listed", () => {
    const r = cl.claimAllSummary([
      { market_id: "1", payout: 47_600_000n, landed: true },
      { market_id: "2", payout: 5_000_000n, landed: false },
      { market_id: "3", payout: 2_349_999n, landed: true },
    ]);
    assert.equal(r.text, "Claimed $49.94; the rest didn't go through. Try again.");
    assert.deepEqual(r.landed, ["1", "3"]);
  });
  it("all landed: no 'rest' wording", () => {
    const r = cl.claimAllSummary([
      { market_id: "1", payout: 1_000_000n, landed: true },
      { market_id: "2", payout: 2_000_000n, landed: true },
    ]);
    assert.ok(r.text.startsWith("Claimed $3.00"), r.text);
    assert.ok(!r.text.includes("rest"), r.text);
    assert.deepEqual(r.landed, ["1", "2"]);
  });
  it("none landed: records nothing and never claims money was paid", () => {
    const r = cl.claimAllSummary([{ market_id: "1", payout: 1_000_000n, landed: false }]);
    assert.deepEqual(r.landed, []);
    assert.ok(!r.text.startsWith("Claimed $"), r.text);
  });
});

describe("R11: a pool withdrawal records received = the merged USDC", () => {
  const P = { ...MKT, fee_bps: 200, protocol_fee_share_bps: 2_500 };
  it("received_usdc equals the merge amount (never yes_out + no_out or a quote value)", () => {
    for (const [yesBal, noBal] of [
      [0n, 0n],
      [3_000_000n, 0n],
      [0n, 9_000_000n],
      [1n, 1n],
    ] as [bigint, bigint][]) {
      const w = t.poolWithdrawal(P, 10_000_000n, yesBal, noBal, 100)!;
      const plan = t.removeLiquidityPlan(P, 10_000_000n, 100)!;
      const merge = t.mergeAfterRemove(yesBal, noBal, plan.min_yes_out, plan.min_no_out);
      assert.deepEqual(w.plan, plan);
      assert.equal(w.merge, merge);
      assert.equal(w.received_usdc, merge, `balances ${yesBal}/${noBal}`);
    }
  });
  it("null when the withdrawal cannot be quoted", () => {
    assert.equal(t.poolWithdrawal(P, P.total_shares, 0n, 0n, 100), null);
  });
});
