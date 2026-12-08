// Harness self-test (docs/services.md §7(b)). Uses no service code, so it must pass before the
// services exist. It checks the validator lifecycle, the T0 clock rule, rent, and that preloaded
// fixtures are accepted by the real program in every status: the program's own instructions
// (void_market, finalize, void_stale_dispute, dispute, redeem, merge_set, remove_liquidity) run
// against them and keep the SPEC §8 balances. void_stale_dispute (v0.13): the proposed result
// stands and the bond goes to the fee vault; the disputer gets nothing back.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  DISPUTE_DAY5,
  LAMPORTS_PER_SOL,
  NO_DATA_TIMEOUT,
  PROGRAM_ID,
  RULING_TIMEOUT,
} from "../helpers/env.ts";
import { nowSeconds, startValidator, type TestValidator } from "../helpers/validator.ts";
import {
  errorCode,
  ixDispute,
  ixFinalize,
  ixMergeSet,
  ixRedeem,
  ixRemoveLiquidity,
  ixVoidMarket,
  ixVoidStaleDispute,
  testCoder,
} from "../helpers/program.ts";
import { lamports, tokenBalance, trySend, send } from "../helpers/misc.ts";
import { rentExempt } from "../fixtures/builder.ts";
import { World, holderAccounts, type MarketHandle } from "../fixtures/world.ts";

function customCode(e: unknown): number | null {
  const m = /custom program error: 0x([0-9a-f]+)/i.exec(String(e instanceof Error ? e.message : e));
  if (m?.[1]) return parseInt(m[1], 16);
  const logs = (e as { logs?: string[] } | null)?.logs ?? [];
  for (const l of logs) {
    const x = /Error Number: (\d+)/.exec(l);
    if (x?.[1]) return Number(x[1]);
  }
  return null;
}

describe("harness: validator + fixtures", () => {
  let v: TestValidator;
  let world: World;
  const payer = Keypair.generate();
  const disputerWallet = Keypair.generate();
  let disputerWalletUsdc: PublicKey;
  const m: Record<string, MarketHandle> = {};
  let t0: bigint;

  before(async () => {
    t0 = nowSeconds();
    const oracle = [Keypair.generate(), Keypair.generate(), Keypair.generate()];
    world = new World({
      t0,
      usdcMintAuthority: Keypair.generate().publicKey,
      oracleSigners: oracle.map((k) => k.publicKey),
      disputeWindow: 10n,
      paused: true,
    });
    const past = t0 - 120n;
    const future = t0 + 3600n;
    m.createdPast = world.addMarket({
      status: "Created",
      windowStart: past - NO_DATA_TIMEOUT - 86_400n,
      windowEnd: past - NO_DATA_TIMEOUT,
    });
    m.tradingPast = world.addMarket({
      status: "Trading",
      windowStart: past - NO_DATA_TIMEOUT - 86_400n,
      windowEnd: past - NO_DATA_TIMEOUT,
    });
    m.tradingFuture = world.addMarket({
      status: "Trading",
      windowStart: t0 - 3600n,
      windowEnd: future,
    });
    const ws = t0 - 3n * 86_400n;
    m.proposedPast = world.addMarket({
      status: "Proposed",
      windowStart: ws,
      windowEnd: t0 + 86_400n,
      report: { outcome: "Yes", valueMm: 300, observedUntil: ws + 3600n },
      disputeDeadline: past,
    });
    m.proposedFuture = world.addMarket({
      status: "Proposed",
      windowStart: ws,
      windowEnd: t0 + 86_400n,
      report: { outcome: "Yes", valueMm: 400, observedUntil: ws + 7200n },
      disputeDeadline: future,
    });
    const da = past - RULING_TIMEOUT;
    m.disputedPast = world.addMarket({
      status: "Disputed",
      windowStart: da - 4n * 86_400n,
      windowEnd: da - 86_400n,
      report: { outcome: "No", valueMm: 10, observedUntil: da - 86_400n },
      disputeDeadline: da + 5n,
      disputedAt: da,
      disputerAta: "present",
    });
    const da2 = t0 - DISPUTE_DAY5 - 120n;
    m.disputedDay5 = world.addMarket({
      status: "Disputed",
      windowStart: da2 - 4n * 86_400n,
      windowEnd: da2 + 86_400n,
      report: { outcome: "Yes", valueMm: 999, observedUntil: da2 - 3600n },
      disputeDeadline: da2 + 5n,
      disputedAt: da2,
      disputerAta: "absent",
    });
    m.finalized = world.addMarket({
      status: "Finalized",
      windowStart: ws,
      windowEnd: t0 - 60n,
      outcome: "Void",
    });
    world.addSystemAccount(payer.publicKey, 10 * LAMPORTS_PER_SOL);
    world.addSystemAccount(disputerWallet.publicKey, LAMPORTS_PER_SOL);
    disputerWalletUsdc = world.addUsdcAta(disputerWallet.publicKey, 50_000_000n);
    v = await startValidator({ accounts: await world.build(), t0, label: "harness" });
  });

  after(async () => {
    await v.stop();
  });

  it("loads the program at its ID as executable", async () => {
    const info = await v.connection.getAccountInfo(PROGRAM_ID);
    assert.ok(info?.executable);
  });

  it("chain clock is within 30 s of T0 (checked again here)", async () => {
    const now = await v.chainNow();
    assert.ok(now - t0 <= 30n && t0 - now <= 30n, `chain ${now} vs T0 ${t0}`);
  });

  it("rent formula used by the builder matches the validator", async () => {
    for (const len of [0, 82, 165, 265, 275]) {
      assert.equal(await v.connection.getMinimumBalanceForRentExemption(len), rentExempt(len));
    }
  });

  it("preloaded Config and Markets decode through the IDL and are owned by the program", async () => {
    const cfg = await v.connection.getAccountInfo(world.config);
    assert.ok(cfg);
    assert.ok(cfg.owner.equals(PROGRAM_ID));
    const decoded = testCoder.accounts.decode<{
      paused: boolean;
      next_market_id: { toString(): string };
    }>("Config", cfg.data);
    assert.equal(decoded.paused, true);
    assert.equal(decoded.next_market_id.toString(), String(world.markets.length));
    const all = await v.connection.getProgramAccounts(PROGRAM_ID);
    assert.equal(all.length, world.markets.length + 1);
  });

  it("preconditions honoured: finalize before the deadline fails with DisputeWindowOpen", async () => {
    const e = await trySend(v.connection, [ixFinalize(m.proposedFuture!.address)], [payer]);
    assert.equal(customCode(e), errorCode("DisputeWindowOpen"));
  });

  it("preconditions honoured: void_market before the timeout fails with TooEarly", async () => {
    const e = await trySend(
      v.connection,
      [ixVoidMarket(payer.publicKey, m.tradingFuture!.address)],
      [payer],
    );
    assert.equal(customCode(e), errorCode("TooEarly"));
  });

  it("preconditions honoured: void_stale_dispute before the ruling timeout fails", async () => {
    const h = m.disputedDay5!;
    const e = await trySend(
      v.connection,
      [ixVoidStaleDispute(payer.publicKey, h.address)],
      [payer],
    );
    assert.equal(customCode(e), errorCode("RulingTimeoutNotReached"));
  });

  it("void_market works on the passed Created and Trading fixtures (while paused)", async () => {
    for (const h of [m.createdPast!, m.tradingPast!]) {
      await send(v.connection, [ixVoidMarket(payer.publicKey, h.address)], [payer]);
      const d = testCoder.accounts.decode<{
        status: Record<string, unknown>;
        outcome: Record<string, unknown> | null;
      }>("Market", (await v.connection.getAccountInfo(h.address))!.data);
      assert.deepEqual(
        Object.keys(d.status).map((k) => k.toLowerCase()),
        ["finalized"],
      );
      assert.deepEqual(
        Object.keys(d.outcome ?? {}).map((k) => k.toLowerCase()),
        ["void"],
      );
    }
  });

  it("finalize works on the passed Proposed fixture", async () => {
    await send(v.connection, [ixFinalize(m.proposedPast!.address)], [payer]);
  });

  it("void_stale_dispute on the passed Disputed fixture: proposal stands, bond → fee vault once", async () => {
    const h = m.disputedPast!;
    assert.equal(await tokenBalance(v.connection, h.disputerUsdc), 0n);
    const feeBefore = (await tokenBalance(v.connection, world.feeVault))!;
    await send(v.connection, [ixVoidStaleDispute(payer.publicKey, h.address)], [payer]);
    const d = testCoder.accounts.decode<{
      status: Record<string, unknown>;
      outcome: Record<string, unknown> | null;
      report_outcome: Record<string, unknown> | null;
    }>("Market", (await v.connection.getAccountInfo(h.address))!.data);
    assert.deepEqual(Object.keys(d.status), ["Finalized"]);
    assert.deepEqual(Object.keys(d.outcome ?? {}), ["No"], "the proposed result (NO) stands");
    assert.deepEqual(Object.keys(d.outcome ?? {}), Object.keys(d.report_outcome ?? {}));
    assert.equal(await tokenBalance(v.connection, h.bondEscrow), 0n);
    assert.equal(await tokenBalance(v.connection, world.feeVault), feeBefore + world.disputeBond);
    assert.equal(await tokenBalance(v.connection, h.disputerUsdc), 0n, "no refund to the disputer");
    const again = await trySend(
      v.connection,
      [ixVoidStaleDispute(payer.publicKey, h.address)],
      [payer],
    );
    assert.equal(customCode(again), errorCode("InvalidState"));
    assert.equal(await tokenBalance(v.connection, world.feeVault), feeBefore + world.disputeBond);
  });

  it("dispute works on the not-yet-final Proposed fixture", async () => {
    const h = m.proposedFuture!;
    await send(
      v.connection,
      [ixDispute(disputerWallet.publicKey, h.address, world.usdcMint, disputerWalletUsdc)],
      [disputerWallet],
    );
    assert.equal(await tokenBalance(v.connection, h.bondEscrow), world.disputeBond);
  });

  it("holders can redeem after VOID / YES and the vault stays solvent (SPEC §8 inv. 4)", async () => {
    // VOID (void_market): floor(yes/2) + floor(no/2).
    for (const h of [m.createdPast!, m.tradingPast!]) {
      const yes = (await tokenBalance(v.connection, h.holderYes))!;
      const no = (await tokenBalance(v.connection, h.holderNo))!;
      await send(
        v.connection,
        [ixRedeem(h.holder.publicKey, h.address, holderAccounts(h), yes, no)],
        [h.holder],
      );
      assert.equal(await tokenBalance(v.connection, h.holderUsdc), yes / 2n + no / 2n);
      const vault = (await tokenBalance(v.connection, h.vault))!;
      assert.equal(vault, h.sets - (yes / 2n + no / 2n));
    }
    // YES (finalize of a YES proposal).
    const h = m.proposedPast!;
    const yes = (await tokenBalance(v.connection, h.holderYes))!;
    await send(
      v.connection,
      [ixRedeem(h.holder.publicKey, h.address, holderAccounts(h), yes, 0n)],
      [h.holder],
    );
    assert.equal(await tokenBalance(v.connection, h.holderUsdc), yes);
    // NO (void_stale_dispute of a NO proposal): NO pays 1:1, YES nothing.
    const s = m.disputedPast!;
    const sno = (await tokenBalance(v.connection, s.holderNo))!;
    await send(
      v.connection,
      [ixRedeem(s.holder.publicKey, s.address, holderAccounts(s), 0n, sno)],
      [s.holder],
    );
    assert.equal(await tokenBalance(v.connection, s.holderUsdc), sno);
    assert.equal(await tokenBalance(v.connection, s.vault), s.sets - sno);
  });

  it("merge_set works on a Trading fixture and remove_liquidity on a Finalized one", async () => {
    const t = m.tradingFuture!;
    await send(
      v.connection,
      [ixMergeSet(t.holder.publicKey, t.address, holderAccounts(t), 1_000_000n)],
      [t.holder],
    );
    assert.equal(await tokenBalance(v.connection, t.vault), t.sets - 1_000_000n);
    const f = m.tradingPast!;
    const lp = (await tokenBalance(v.connection, f.holderLp))!;
    await send(
      v.connection,
      [ixRemoveLiquidity(f.holder.publicKey, f.address, holderAccounts(f), lp)],
      [f.holder],
    );
    assert.equal(await tokenBalance(v.connection, f.holderLp), 0n);
    assert.equal(await tokenBalance(v.connection, f.lpLocked), 1_000n);
  });

  it("payer paid only fees", async () => {
    assert.ok((await lamports(v.connection, payer.publicKey)) < 10 * LAMPORTS_PER_SOL);
  });
});

describe("harness: teardown", () => {
  it("stop() kills the validator and frees its RPC port", async () => {
    const v = await startValidator({ label: "teardown" });
    await v.stop();
    await assert.rejects(v.connection.getSlot());
  });
});
