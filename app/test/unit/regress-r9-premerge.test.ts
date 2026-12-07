// Regression, docs/webapp.md §13 ruling 9 (auto-merge rule 3, §5.4). When the user holds both sides of a
// non-Finalized market, the next transaction on that market (sell, buy, add/remove liquidity) starts with
// merge_set(min(yes, no)), and later quotes use the balances after it. Never in a Finalized market (W8).
//
// NEW CONTRACT HOOKS:
//   src/lib/trade.ts
//   export function preMergeAmount(yes: bigint, no: bigint, phase: Phase): bigint;   // 0 = none
//   export function postMergeBalances(yes: bigint, no: bigint, phase: Phase): { yes: bigint; no: bigint; merged: bigint };
//   src/lib/tx.ts
//   export function prependMerge(c: TxCtx, m: MarketRef, amount: bigint, ixs: TransactionInstruction[]): TransactionInstruction[];
//     // [SetComputeUnitLimit?] [CreateIdempotent for USDC/YES/NO still missing, no duplicates] merge_set(amount)
//     // then the program instruction(s) of `ixs`; amount 0 → `ixs` unchanged.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import type { TransactionInstruction } from "@solana/web3.js";
import * as X from "../helpers/chain.ts";

type Trade = typeof import("../../src/lib/trade.ts");
type Tx = typeof import("../../src/lib/tx.ts");
let t: Trade;
let tx: Tx;
before(async () => {
  t = await import("../../src/lib/trade.ts");
  tx = await import("../../src/lib/tx.ts");
});

const OPEN_PHASES = ["opening", "open", "paused", "waiting", "result_in", "challenged"] as const;
const FINAL = ["settled_yes", "settled_no", "called_off"] as const;
const P = {
  y: 117_391_304n,
  n: 100_000_000n,
  total_shares: 108_000_000n,
  fee_bps: 200,
  protocol_fee_share_bps: 2_500,
};

describe("R9: preMergeAmount / postMergeBalances", () => {
  it("min(yes, no) in every non-Finalized phase", () => {
    for (const ph of OPEN_PHASES) {
      assert.equal(t.preMergeAmount(10_000_000n, 4_000_000n, ph), 4_000_000n, ph);
      assert.equal(t.preMergeAmount(3n, 7n, ph), 3n, ph);
      assert.deepEqual(t.postMergeBalances(10_000_000n, 4_000_000n, ph), {
        yes: 6_000_000n,
        no: 0n,
        merged: 4_000_000n,
      });
    }
  });
  it("0 when one side is empty", () => {
    assert.equal(t.preMergeAmount(10n, 0n, "open"), 0n);
    assert.equal(t.preMergeAmount(0n, 10n, "open"), 0n);
    assert.deepEqual(t.postMergeBalances(0n, 10n, "open"), { yes: 0n, no: 10n, merged: 0n });
  });
  it("never in a Finalized market (W8)", () => {
    for (const ph of FINAL) {
      assert.equal(t.preMergeAmount(10n, 10n, ph), 0n, ph);
      assert.deepEqual(t.postMergeBalances(10n, 10n, ph), { yes: 10n, no: 10n, merged: 0n });
    }
  });
  it("later quotes use the post-merge balance: sell all YES after the merge sells only what is left", () => {
    const after = t.postMergeBalances(10_000_000n, 4_000_000n, "open");
    const plan = t.sellAllPlan(P, "yes", after.yes)!;
    assert.equal(plan.max_in, 6_000_000n);
    assert.ok(plan.quote.tokens_in <= 6_000_000n);
    // and a buy of YES after the merge needs no second merge (the user holds no NO any more)
    assert.equal(t.mergeAfterBuy("yes", after.yes, after.no, 1_000_000n), 0n);
  });
});

describe("R9: prependMerge puts merge_set first", () => {
  const ID = 12n;
  const M = { address: X.expMarket(ID), market_id: ID };
  const pd = X.expMarketPdas(M.address);
  const user = X.USER.publicKey;
  const A = {
    usdc: X.expAta(user, X.USDC_MINT),
    yes: X.expAta(user, pd.yesMint),
    no: X.expAta(user, pd.noMint),
    lp: X.expAta(user, pd.lpMint),
  };
  const ctx = (existing: string[], cuLimit?: number) => ({
    programId: X.PROGRAM_ID,
    usdcMint: X.USDC_MINT,
    coder: X.testCoder(),
    feePayer: X.RELAY.publicKey,
    user,
    existingAtas: new Set(existing),
    ...(cuLimit ? { cuLimit } : {}),
  });
  const names = (ixs: TransactionInstruction[]) =>
    ixs.map((i) =>
      i.programId.equals(X.PROGRAM_ID)
        ? X.decodeIx(i).name
        : i.programId.equals(X.ATA_PROGRAM)
          ? `create:${i.keys[1]!.pubkey.toBase58()}`
          : "cu",
    );

  it("sell: merge_set(min) precedes sell", () => {
    const c = ctx([A.usdc, A.yes, A.no].map((k) => k.toBase58()));
    const ixs = tx.prependMerge(
      c,
      M,
      4_000_000n,
      tx.buildSellIxs(c, M, "yes", 5_000_000n, 6_000_000n),
    );
    assert.deepEqual(names(ixs), ["merge_set", "sell"]);
    assert.deepEqual(X.decodeIx(ixs[0]!).args, { amount: 4_000_000n });
  });
  for (const [label, build] of [
    ["buy", (c: never) => tx.buildBuyIxs(c, M, "no", 20_000_000n, 1n, 0n)],
    [
      "add_liquidity",
      (c: never) => tx.buildAddLiquidityIxs(c, M, 10_000_000n, 1n, 10_000_000n, 10_000_000n),
    ],
    ["remove_liquidity", (c: never) => tx.buildRemoveLiquidityIxs(c, M, 1_000_000n, 1n, 1n, 0n)],
  ] as const) {
    it(`${label}: merge_set first, then ${label}`, () => {
      const c = ctx([A.usdc, A.yes, A.no, A.lp].map((k) => k.toBase58()));
      assert.deepEqual(names(tx.prependMerge(c, M, 7n, build(c as never))), ["merge_set", label]);
    });
  }
  it("creates (no duplicates) and the compute-budget ix stay in front of the merge", () => {
    const c = ctx([A.yes.toBase58(), A.no.toBase58()], 300_000);
    const ixs = tx.prependMerge(c, M, 1_000n, tx.buildSellIxs(c, M, "no", 5_000_000n, 6_000_000n));
    assert.deepEqual(names(ixs), ["cu", `create:${A.usdc.toBase58()}`, "merge_set", "sell"]);
  });
  it("amount 0 → unchanged", () => {
    const c = ctx([A.usdc, A.yes, A.no].map((k) => k.toBase58()));
    const base = tx.buildSellIxs(c, M, "yes", 5_000_000n, 6_000_000n);
    assert.deepEqual(names(tx.prependMerge(c, M, 0n, base)), names(base));
  });
});
