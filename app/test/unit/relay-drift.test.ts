// App ↔ relay drift test (docs/relay.md §3 steps 3–7 and §4; §13.2 ruling 15; docs/webapp.md §5.3–§5.5).
// The app's real builders (src/lib/tx.ts + trade.ts plans) are signed by the user with the relay as fee payer and
// fed through the relay's own pure checks (services/relay/src/check.ts decodeSubmitted + checkStatic). Every
// transaction the app can produce for the relay must be accepted.
// Plus packClaims regressions: relay-paid ATA creates are deduplicated across the packed claim items (the USDC ATA
// is created at most once per transaction), and a packed transaction never exceeds the relay's 12 instructions or
// 6 pow_markets instructions.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import {
  Keypair,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import * as X from "../helpers/chain.ts";

type Tx = typeof import("../../src/lib/tx.ts");
type Trade = typeof import("../../src/lib/trade.ts");
type Check = typeof import("../../../services/relay/src/check.ts");
type RH = typeof import("../../../services/relay/test/helpers/tx.ts");
let tx: Tx;
let t: Trade;
let check: Check;
let rh: RH;
before(async () => {
  tx = await import("../../src/lib/tx.ts");
  t = await import("../../src/lib/trade.ts");
  check = await import("../../../services/relay/src/check.ts");
  rh = await import("../../../services/relay/test/helpers/tx.ts");
});

// The relay helpers use their own @solana/web3.js copy (services/node_modules); cross over by base58 only.
const pk = (k: { toBase58(): string }) => new PublicKey(k.toBase58());
const USER = Keypair.fromSeed(new Uint8Array(32).fill(11));
const BH = "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi";
const SETTLED_IDS = [20n, 21n, 22n, 23n, 24n, 25n];

function appCtx(existing: Set<string>, cuLimit?: number) {
  return {
    programId: X.PROGRAM_ID,
    usdcMint: pk(rh.USDC_MINT),
    coder: X.testCoder(),
    feePayer: pk(rh.RELAY.publicKey),
    user: USER.publicKey,
    existingAtas: existing,
    ...(cuLimit ? { cuLimit } : {}),
  };
}
const ref = (id: bigint) => ({ address: X.expMarket(id), market_id: id });
function atas(id: bigint) {
  const p = X.expMarketPdas(X.expMarket(id));
  return {
    usdc: X.expAta(USER.publicKey, pk(rh.USDC_MINT)),
    yes: X.expAta(USER.publicKey, p.yesMint),
    no: X.expAta(USER.publicKey, p.noMint),
    lp: X.expAta(USER.publicKey, p.lpMint),
  };
}
const set = (...ks: PublicKey[]) => new Set(ks.map((k) => k.toBase58()));
function poolOf(f: {
  y: bigint;
  n: bigint;
  totalShares: bigint;
  feeBps: number;
  protocolFeeShareBps: number;
}) {
  return {
    y: f.y,
    n: f.n,
    total_shares: f.totalShares,
    fee_bps: f.feeBps,
    protocol_fee_share_bps: f.protocolFeeShareBps,
  };
}

function signedB64(ixs: TransactionInstruction[]): string {
  const msg = new TransactionMessage({
    payerKey: pk(rh.RELAY.publicKey),
    recentBlockhash: BH,
    instructions: ixs,
  });
  const v = new VersionedTransaction(msg.compileToV0Message());
  v.sign([USER]);
  return Buffer.from(v.serialize()).toString("base64");
}
async function ctxWithSettled() {
  const fields = [
    rh.FIELDS_A,
    rh.FIELDS_B,
    ...SETTLED_IDS.map((id) =>
      rh.marketFields(id, {
        status: "Finalized",
        outcome: id % 2n === 0n ? "Yes" : "Void",
      } as never),
    ),
  ];
  return rh.checkContext({ markets: await rh.marketsMap(fields) });
}
async function accepted(label: string, b64: string) {
  const decoded = check.decodeSubmitted(b64);
  assert.ok(!rh.isRefusal(decoded), `${label}: decode refused ${JSON.stringify(decoded)}`);
  const r = check.checkStatic(decoded as never, (await ctxWithSettled()) as never);
  assert.ok(!rh.isRefusal(r), `${label}: relay refused ${JSON.stringify(r)}`);
}

describe("app builders pass the relay's static checks", () => {
  const A = () => rh.FIELDS_A; // Trading
  const idA = () => rh.MARKET_A_ID;
  it("buy YES and NO, with and without missing ATAs, with a compute limit", async () => {
    const p = poolOf(A());
    for (const side of ["yes", "no"] as const) {
      const plan = t.buyPlan(p, side, 20_000_000n, 100)!;
      for (const existing of [new Set<string>(), set(...Object.values(atas(idA())))]) {
        await accepted(
          `buy ${side}`,
          signedB64(
            tx.buildBuyIxs(
              appCtx(existing, 300_000),
              ref(idA()),
              side,
              20_000_000n,
              plan.min_out,
              0n,
            ),
          ),
        );
      }
    }
  });
  it("buy with auto-merge after it (rule 1)", async () => {
    const p = poolOf(A());
    const plan = t.buyPlan(p, "yes", 20_000_000n, 100)!;
    const a = atas(idA());
    const merge = t.mergeAfterBuy("yes", 0n, 5_000_000n, plan.min_out);
    await accepted(
      "buy+merge",
      signedB64(
        tx.buildBuyIxs(
          appCtx(set(a.usdc, a.no)),
          ref(idA()),
          "yes",
          20_000_000n,
          plan.min_out,
          merge,
        ),
      ),
    );
  });
  it("sell and sell all", async () => {
    const p = poolOf(A());
    const s = t.sellPlan(p, "no", 10_000_000n, 50_000_000n, 100)!;
    await accepted(
      "sell",
      signedB64(tx.buildSellIxs(appCtx(new Set()), ref(idA()), "no", s.amount_out, s.max_in)),
    );
    const all = t.sellAllPlan(p, "yes", 41_399_999n)!;
    await accepted(
      "sell all",
      signedB64(tx.buildSellIxs(appCtx(new Set()), ref(idA()), "yes", all.amount_out, all.max_in)),
    );
  });
  it("merge-first (rule 3) before a sell", async () => {
    const p = poolOf(A());
    const after = t.postMergeBalances(10_000_000n, 4_000_000n, "open");
    const all = t.sellAllPlan(p, "yes", after.yes)!;
    const a = atas(idA());
    const c = appCtx(set(a.usdc, a.yes, a.no));
    await accepted(
      "merge-first sell",
      signedB64(
        tx.prependMerge(
          c,
          ref(idA()),
          after.merged,
          tx.buildSellIxs(c, ref(idA()), "yes", all.amount_out, all.max_in),
        ),
      ),
    );
  });
  it("merge alone", async () => {
    await accepted("merge", signedB64(tx.buildMergeIxs(appCtx(new Set()), ref(idA()), 3_000_000n)));
  });
  it("add liquidity and remove liquidity (with and without merge)", async () => {
    const p = poolOf(A());
    const add = t.addLiquidityPlan(p, 10_000_000n, 100)!;
    await accepted(
      "add",
      signedB64(
        tx.buildAddLiquidityIxs(
          appCtx(new Set()),
          ref(idA()),
          10_000_000n,
          add.min_shares,
          add.max_yes_in,
          add.max_no_in,
        ),
      ),
    );
    const rm = t.removeLiquidityPlan(p, 5_000_000n, 100)!;
    const a = atas(idA());
    for (const merge of [0n, t.mergeAfterRemove(0n, 0n, rm.min_yes_out, rm.min_no_out)])
      await accepted(
        `remove merge=${merge}`,
        signedB64(
          tx.buildRemoveLiquidityIxs(
            appCtx(set(a.lp)),
            ref(idA()),
            5_000_000n,
            rm.min_yes_out,
            rm.min_no_out,
            merge,
          ),
        ),
      );
  });
  it("claim without LP and with LP (10 bps guards)", async () => {
    const id = SETTLED_IDS[0]!;
    const f = rh.marketFields(id);
    const a = atas(id);
    await accepted(
      "claim",
      signedB64(
        tx.buildClaimIxs(
          appCtx(set(a.usdc)),
          ref(id),
          { yes: 7_000_000n, no: 2_000_000n, lp: 0n },
          null,
        ),
      ),
    );
    const rm = t.removeLiquidityPlan(poolOf(f), 9_000_000n, 10)!;
    await accepted(
      "claim+LP",
      signedB64(
        tx.buildClaimIxs(
          appCtx(set(a.usdc, a.lp)),
          ref(id),
          { yes: 0n, no: 0n, lp: 9_000_000n },
          { minYesOut: rm.min_yes_out, minNoOut: rm.min_no_out },
        ),
      ),
    );
  });
  it("dispute on a Proposed market (USDC ATA missing)", async () => {
    await accepted(
      "dispute",
      signedB64(tx.buildDisputeIxs(appCtx(new Set()), ref(rh.MARKET_B_ID))),
    );
  });
});

describe("packClaims for the relay: dedup creates, ≤ 12 instructions, ≤ 6 pow_markets instructions", () => {
  function claimItems(withLp: boolean) {
    return SETTLED_IDS.map((id) => {
      const a = atas(id);
      const c = appCtx(withLp ? set(a.lp) : new Set()); // USDC ATA missing in every item
      if (!withLp)
        return tx.buildClaimIxs(c, ref(id), { yes: 1_000_000n, no: 1_000_000n, lp: 0n }, null);
      const rm = t.removeLiquidityPlan(poolOf(rh.marketFields(id)), 3_000_000n, 10)!;
      return tx.buildClaimIxs(
        c,
        ref(id),
        { yes: 1_000_000n, no: 0n, lp: 3_000_000n },
        { minYesOut: rm.min_yes_out, minNoOut: rm.min_no_out },
      );
    });
  }
  const usdc = () => atas(SETTLED_IDS[0]!).usdc;
  const decoded = (v: VersionedTransaction) => TransactionMessage.decompile(v.message).instructions;
  for (const withLp of [false, true]) {
    const label = `6 markets, USDC ATA missing, ${withLp ? "with" : "without"} LP`;
    it(`${label}: the USDC ATA is created exactly once per tx, before its first use; no duplicate creates`, () => {
      for (const [i, v] of tx.packClaims(appCtx(new Set()), claimItems(withLp), BH).entries()) {
        const ixs = decoded(v);
        const creates = ixs.filter((x) => x.programId.equals(X.ATA_PROGRAM));
        const usdcCreates = creates.filter((x) => x.keys[1]!.pubkey.equals(usdc()));
        // at most once (dedup), and at least once because every tx must stand on its own
        assert.equal(
          usdcCreates.length,
          1,
          `tx ${i}: USDC ATA created ${usdcCreates.length} times`,
        );
        const firstPow = ixs.findIndex((x) => x.programId.equals(X.PROGRAM_ID));
        assert.ok(
          ixs.indexOf(usdcCreates[0]!) < firstPow,
          `tx ${i}: USDC create after its first use`,
        );
        const keys = creates.map((x) => x.keys[1]!.pubkey.toBase58());
        assert.equal(new Set(keys).size, keys.length, `tx ${i}: duplicate ATA create`);
      }
    });
    it(`${label}: ≤ 12 instructions and ≤ 6 pow_markets instructions per tx; every market claimed once`, () => {
      let redeems = 0;
      for (const [i, v] of tx.packClaims(appCtx(new Set()), claimItems(withLp), BH).entries()) {
        const ixs = decoded(v);
        assert.ok(ixs.length <= 12, `tx ${i}: ${ixs.length} instructions`);
        const pow = ixs.filter((x) => x.programId.equals(X.PROGRAM_ID));
        assert.ok(pow.length <= 6, `tx ${i}: ${pow.length} pow_markets instructions`);
        redeems += pow.filter((x) => X.decodeIx(x).name === "redeem").length;
        assert.ok(v.serialize().length <= 1232);
      }
      assert.equal(redeems, SETTLED_IDS.length);
    });
    it(`${label}: every packed tx is accepted by the relay`, async () => {
      for (const [i, v] of tx.packClaims(appCtx(new Set()), claimItems(withLp), BH).entries()) {
        v.sign([USER]);
        await accepted(`claim-all tx ${i}`, Buffer.from(v.serialize()).toString("base64"));
      }
    });
  }
  it("many tiny claims (12 markets) still respect the relay's instruction limits", () => {
    const ids = Array.from({ length: 12 }, (_, i) => 40n + BigInt(i));
    const items = ids.map((id) =>
      tx.buildClaimIxs(
        appCtx(set(atas(id).usdc, atas(id).yes, atas(id).no)),
        ref(id),
        { yes: 1n, no: 0n, lp: 0n },
        null,
      ),
    );
    for (const [i, v] of tx.packClaims(appCtx(new Set()), items, BH).entries()) {
      const ixs = decoded(v);
      assert.ok(ixs.length <= 12, `tx ${i}: ${ixs.length} instructions`);
      assert.ok(
        ixs.filter((x) => x.programId.equals(X.PROGRAM_ID)).length <= 6,
        `tx ${i}: > 6 pow_markets instructions`,
      );
    }
  });
});
