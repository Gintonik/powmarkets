// docs/services.md §7(b)/(c), keeper: deadlines placed at T0 − 120 s (passed), T0 + 3600 s (not
// reached) and T0 + 40 s (crossed during the test, waiting on the chain clock). Config.paused =
// true for the whole file (§2.1 "Pause": the keeper never reads it and keeps working).
// Covers: each action once when crossed and not before; a Created market voided; void_stale_dispute
// (v0.13) with and without the disputer's ATA (the proposed result stands, the bond goes to the fee
// vault once, the disputer's ATA is never created or paid, the keeper pays only fees); second run
// sends nothing; alerts (dispute_new, dispute_day5, low_sol); S1 on every transaction; holders can
// redeem after the keeper acted.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { DatabaseSync } from "node:sqlite";
import {
  DISPUTE_DAY5,
  LAMPORTS_PER_SOL,
  NO_DATA_TIMEOUT,
  RULING_TIMEOUT,
} from "../../../common/test/helpers/env.ts";
import {
  nowSeconds,
  startValidator,
  type TestValidator,
} from "../../../common/test/helpers/validator.ts";
import { startRpcProxy, type RpcProxy } from "../../../common/test/helpers/rpc-proxy.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import {
  captureLog,
  lamports,
  send,
  tokenBalance,
  safely,
} from "../../../common/test/helpers/misc.ts";
import { ixRedeem, testCoder } from "../../../common/test/helpers/program.ts";
import { World, holderAccounts, type MarketHandle } from "../../../common/test/fixtures/world.ts";
import type { CycleSummary, Keeper } from "../../src/keeper.ts";
import {
  assertKeeperTransaction,
  makeKeeper,
  RecordingNotifier,
  resultsFor,
  writeWorldConfig,
} from "../helpers/setup.ts";

function decodeMarket(data: Buffer): { status: string; outcome: string | null } {
  const d = testCoder.accounts.decode<{
    status: Record<string, unknown>;
    outcome: Record<string, unknown> | null;
  }>("Market", data);
  const key = (o: Record<string, unknown> | null) => (o ? Object.keys(o)[0]!.toLowerCase() : null);
  return { status: key(d.status)!, outcome: key(d.outcome) };
}

describe("keeper deadlines (paused = true)", () => {
  let v: TestValidator;
  let proxy: RpcProxy;
  let keeper: Keeper;
  const notifier = new RecordingNotifier();
  const log = captureLog();
  const payer = Keypair.generate();
  const PAYER_LAMPORTS = 40_000_000; // 0.04 SOL: below the 0.05 SOL low_sol line
  const dir = makeTmpDir("keeper-deadlines");
  const m: Record<string, MarketHandle> = {};
  let world: World;
  let t0: bigint;
  const cycles: CycleSummary[] = [];

  before(async () => {
    t0 = nowSeconds();
    world = new World({
      t0,
      usdcMintAuthority: Keypair.generate().publicKey,
      oracleSigners: [
        Keypair.generate().publicKey,
        Keypair.generate().publicKey,
        Keypair.generate().publicKey,
      ],
      threshold: 2,
      disputeWindow: 10n,
      paused: true,
    });
    const passed = t0 - 120n;
    const later = t0 + 3_600n;
    const cross = t0 + 40n;
    const voidAt = (d: bigint) => ({
      windowStart: d - NO_DATA_TIMEOUT - 86_400n,
      windowEnd: d - NO_DATA_TIMEOUT,
    });
    m.createdPassed = world.addMarket({ status: "Created", ...voidAt(passed) });
    m.createdLater = world.addMarket({ status: "Created", ...voidAt(later) });
    m.tradingPassed = world.addMarket({ status: "Trading", ...voidAt(passed) });
    m.tradingLater = world.addMarket({ status: "Trading", ...voidAt(later) });
    m.tradingCross = world.addMarket({ status: "Trading", ...voidAt(cross) });
    const proposed = (deadline: bigint): MarketHandle =>
      world.addMarket({
        status: "Proposed",
        windowStart: deadline - 5n * 86_400n,
        windowEnd: deadline + 86_400n,
        report: { outcome: "Yes", valueMm: 400, observedUntil: deadline - 4n * 86_400n },
        disputeDeadline: deadline,
      });
    m.proposedPassed = proposed(passed);
    m.proposedLater = proposed(later);
    m.proposedCross = proposed(cross);
    const disputed = (rulingDeadline: bigint, ata: "present" | "absent"): MarketHandle => {
      const da = rulingDeadline - RULING_TIMEOUT;
      return world.addMarket({
        status: "Disputed",
        windowStart: da - 4n * 86_400n,
        windowEnd: da - 86_400n,
        report: { outcome: "No", valueMm: 10, observedUntil: da - 86_400n },
        disputeDeadline: da + 5n,
        disputedAt: da,
        disputerAta: ata,
      });
    };
    m.disputedPassedAta = disputed(passed, "present");
    m.disputedPassedNoAta = disputed(passed, "absent");
    m.disputedLater = disputed(later, "present");
    m.disputedCross = disputed(cross, "present");
    // Disputed, past day 5 but before the ruling deadline: alerts only.
    const da5 = t0 - DISPUTE_DAY5 - 60n;
    m.disputedDay5 = world.addMarket({
      status: "Disputed",
      windowStart: da5 - 4n * 86_400n,
      windowEnd: da5 - 86_400n,
      report: { outcome: "No", valueMm: 10, observedUntil: da5 - 86_400n },
      disputeDeadline: da5 + 5n,
      disputedAt: da5,
    });
    // Disputed one hour ago: dispute_new only.
    const daFresh = t0 - 3_600n;
    m.disputedFresh = world.addMarket({
      status: "Disputed",
      windowStart: daFresh - 4n * 86_400n,
      windowEnd: daFresh - 86_400n,
      report: { outcome: "No", valueMm: 10, observedUntil: daFresh - 86_400n },
      disputeDeadline: daFresh + 5n,
      disputedAt: daFresh,
    });
    m.finalized = world.addMarket({
      status: "Finalized",
      windowStart: t0 - 10n * 86_400n,
      windowEnd: t0 - 9n * 86_400n,
      outcome: "Yes",
    });
    world.addSystemAccount(payer.publicKey, PAYER_LAMPORTS);

    v = await startValidator({ accounts: await world.build(), t0, label: "keeper-deadlines" });
    proxy = await startRpcProxy(v.rpcPort);
    keeper = makeKeeper({
      rpcUrl: proxy.url,
      configPath: writeWorldConfig(dir, world),
      payer,
      dbPath: join(dir, "keeper.sqlite"),
      notifier,
      log,
    });
  });

  after(() =>
    safely(
      () => {
        keeper.close();
      },
      () => proxy.close(),
      () => v.stop(),
    ),
  );

  async function status(h: MarketHandle) {
    return decodeMarket((await v.connection.getAccountInfo(h.address, "confirmed"))!.data);
  }

  it("cycle 1 (before T0 + 40): passed deadlines are acted on, exactly once each", async () => {
    const chainNow = await v.chainNow();
    assert.ok(chainNow < t0 + 35n, `too slow to start: chain ${chainNow}, T0 ${t0}`);
    const s = await keeper.runCycle();
    cycles.push(s);
    assert.ok(s.chain_now >= chainNow && s.chain_now < t0 + 40n);
    assert.equal(s.markets_seen, world.markets.length);
    assert.deepEqual(resultsFor(s, m.createdPassed!.address), ["void_market:ok"]);
    assert.deepEqual(resultsFor(s, m.tradingPassed!.address), ["void_market:ok"]);
    assert.deepEqual(resultsFor(s, m.proposedPassed!.address), ["finalize:ok"]);
    assert.deepEqual(resultsFor(s, m.disputedPassedAta!.address), ["void_stale_dispute:ok"]);
    assert.deepEqual(resultsFor(s, m.disputedPassedNoAta!.address), ["void_stale_dispute:ok"]);
    assert.equal(s.actions_sent, 5);
    assert.equal(s.errors, 0);
    assert.equal(s.benign_failures, 0);
  });

  it("cycle 1: markets before their deadline were not touched", async () => {
    const s = cycles[0]!;
    for (const k of [
      "createdLater",
      "tradingLater",
      "tradingCross",
      "proposedLater",
      "proposedCross",
      "disputedLater",
      "disputedCross",
      "disputedDay5",
      "disputedFresh",
      "finalized",
    ]) {
      assert.deepEqual(resultsFor(s, m[k]!.address), [], k);
    }
    assert.equal((await status(m.createdLater!)).status, "created");
    assert.equal((await status(m.tradingCross!)).status, "trading");
    assert.equal((await status(m.proposedCross!)).status, "proposed");
    assert.equal((await status(m.disputedCross!)).status, "disputed");
  });

  it("cycle 1: chain state after each action (Created voided, finalize keeps the proposal)", async () => {
    assert.deepEqual(await status(m.createdPassed!), { status: "finalized", outcome: "void" });
    assert.deepEqual(await status(m.tradingPassed!), { status: "finalized", outcome: "void" });
    assert.deepEqual(await status(m.proposedPassed!), { status: "finalized", outcome: "yes" });
    // void_stale_dispute (v0.13): the proposed result (NO) stands.
    assert.deepEqual(await status(m.disputedPassedAta!), { status: "finalized", outcome: "no" });
    assert.deepEqual(await status(m.disputedPassedNoAta!), { status: "finalized", outcome: "no" });
  });

  it("void_stale_dispute: bond → fee vault once per market; the disputer gets nothing, no ATA created", async () => {
    for (const h of [m.disputedPassedAta!, m.disputedPassedNoAta!])
      assert.equal(await tokenBalance(v.connection, h.bondEscrow), 0n);
    assert.equal(await tokenBalance(v.connection, world.feeVault), 2n * world.disputeBond);
    assert.equal(await tokenBalance(v.connection, m.disputedPassedAta!.disputerUsdc), 0n);
    const ata = await v.connection.getAccountInfo(m.disputedPassedNoAta!.disputerUsdc);
    assert.equal(ata, null, "the keeper does not create the disputer's ATA");
  });

  it("S1 + rent: every transaction is allowlisted and keeper-signed; the keeper paid only fees (no ATA rent)", async () => {
    assert.equal(proxy.sent.length, 5);
    let fees = 0;
    for (const sent of proxy.sent) {
      const names = assertKeeperTransaction(sent.tx, payer.publicKey);
      const t = await v.connection.getTransaction(sent.signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      assert.ok(t?.meta && !t.meta.err, `transaction ${sent.signature} landed`);
      fees += t.meta.fee;
      const keys = t.transaction.message.staticAccountKeys;
      const idx = keys.findIndex((k) => k.equals(payer.publicKey));
      const spent = t.meta.preBalances[idx]! - t.meta.postBalances[idx]!;
      assert.equal(spent, t.meta.fee, `${names[0]} costs only the fee`);
      for (const h of [m.disputedPassedAta!, m.disputedPassedNoAta!])
        assert.ok(!keys.some((k) => k.equals(h.disputerUsdc)), "no disputer account in any tx");
    }
    assert.equal(await lamports(v.connection, payer.publicKey), PAYER_LAMPORTS - fees);
  });

  it("cycle 2 right after: nothing is sent again (S3), no errors", async () => {
    const before = proxy.countCalls("sendTransaction");
    const s = await keeper.runCycle();
    cycles.push(s);
    assert.equal(s.errors, 0);
    const okNow = s.actions.filter((a) => a.result === "ok");
    assert.deepEqual(okNow, [], "no second effective transition");
    assert.ok(
      proxy.countCalls("sendTransaction") - before <= s.benign_failures,
      "at most one benign attempt per market",
    );
  });

  it("alerts: dispute_new for every Disputed market seen, dispute_day5 where due, each once", () => {
    for (const k of [
      "disputedPassedAta",
      "disputedPassedNoAta",
      "disputedLater",
      "disputedCross",
      "disputedDay5",
    ]) {
      assert.equal(notifier.of("dispute_new", m[k]!.address).length, 1, `${k} dispute_new`);
    }
    assert.equal(
      notifier.of("dispute_new", m.disputedFresh!.address).length,
      1,
      "disputedFresh dispute_new",
    );
    assert.equal(notifier.of("dispute_day5", m.disputedFresh!.address).length, 0, "not yet day 5");
    // disputed_at + 432_000 ≤ now for every other Disputed market here.
    for (const k of [
      "disputedPassedAta",
      "disputedPassedNoAta",
      "disputedLater",
      "disputedCross",
      "disputedDay5",
    ]) {
      assert.equal(notifier.of("dispute_day5", m[k]!.address).length, 1, `${k} dispute_day5`);
    }
    for (const k of ["proposedLater", "tradingLater", "createdLater", "finalized"]) {
      assert.equal(
        notifier.alerts.filter((a) => a.market === m[k]!.address.toBase58()).length,
        0,
        k,
      );
    }
    const a = notifier.of("dispute_new", m.disputedDay5!.address)[0]!;
    assert.equal(a.market_id, m.disputedDay5!.id);
    assert.equal(a.resort, m.disputedDay5!.fields.resort);
    assert.equal(a.disputed_at, m.disputedDay5!.fields.disputedAt);
    assert.equal(a.ruling_deadline, m.disputedDay5!.fields.disputedAt + RULING_TIMEOUT);
  });

  it("low_sol: fee payer below 0.05 SOL → one low_sol alert per UTC day", () => {
    assert.equal(notifier.of("low_sol").length, 1, "two cycles so far, one alert");
    assert.ok(cycles[0]!.fee_payer_lamports < 0.05 * LAMPORTS_PER_SOL);
  });

  it("alerts are recorded in the outbox (KEEPER_DB) with the spec subjects", () => {
    const db = new DatabaseSync(join(dir, "keeper.sqlite"));
    const rows = db.prepare("SELECT subject, kind, state FROM alerts").all() as {
      subject: string;
      kind: string;
      state: string;
    }[];
    db.close();
    assert.ok(rows.every((r) => r.state === "sent"));
    assert.ok(
      rows.some((r) => r.kind === "low_sol" && /^low_sol:\d{4}-\d{2}-\d{2}$/.test(r.subject)),
    );
    // dispute_new / dispute_day5 subject = the market address (§2.4).
    const disputed = [
      "disputedPassedAta",
      "disputedPassedNoAta",
      "disputedLater",
      "disputedCross",
      "disputedDay5",
      "disputedFresh",
    ];
    assert.deepEqual(
      rows
        .filter((r) => r.kind === "dispute_new")
        .map((r) => r.subject)
        .sort(),
      disputed.map((k) => m[k]!.address.toBase58()).sort(),
    );
    for (const r of rows.filter((x) => x.kind === "dispute_day5"))
      assert.ok(disputed.some((k) => m[k]!.address.toBase58() === r.subject));
  });

  it("the cycle logs one summary line", () => {
    const lines = log.records().filter((r) => "markets_seen" in r && "actions_sent" in r);
    assert.ok(lines.length >= 2);
  });

  it("after T0 + 40 (chain clock): the crossed deadlines are acted on, once", async () => {
    await v.waitForChainTime(t0 + 41n);
    const s = await keeper.runCycle();
    cycles.push(s);
    assert.deepEqual(resultsFor(s, m.tradingCross!.address), ["void_market:ok"]);
    assert.deepEqual(resultsFor(s, m.proposedCross!.address), ["finalize:ok"]);
    assert.deepEqual(resultsFor(s, m.disputedCross!.address), ["void_stale_dispute:ok"]);
    assert.deepEqual(await status(m.disputedCross!), { status: "finalized", outcome: "no" });
    assert.equal(await tokenBalance(v.connection, world.feeVault), 3n * world.disputeBond);
    assert.equal(await tokenBalance(v.connection, m.disputedCross!.disputerUsdc), 0n);
    for (const k of [
      "createdLater",
      "tradingLater",
      "proposedLater",
      "disputedLater",
      "disputedDay5",
    ]) {
      assert.deepEqual(resultsFor(s, m[k]!.address), [], k);
    }
    assert.equal(s.errors, 0);
    const again = await keeper.runCycle();
    assert.deepEqual(
      again.actions.filter((a) => a.result === "ok"),
      [],
    );
  });

  it("holders redeem after the keeper's VOID and finalize (fixtures + keeper effects are consistent)", async () => {
    const h = m.tradingCross!;
    const yes = (await tokenBalance(v.connection, h.holderYes))!;
    const no = (await tokenBalance(v.connection, h.holderNo))!;
    await send(
      v.connection,
      [ixRedeem(h.holder.publicKey, h.address, holderAccounts(h), yes, no)],
      [h.holder],
    );
    assert.equal(await tokenBalance(v.connection, h.holderUsdc), yes / 2n + no / 2n);
    const p = m.proposedCross!;
    const pyes = (await tokenBalance(v.connection, p.holderYes))!;
    await send(
      v.connection,
      [ixRedeem(p.holder.publicKey, p.address, holderAccounts(p), pyes, 0n)],
      [p.holder],
    );
    assert.equal(await tokenBalance(v.connection, p.holderUsdc), pyes);
  });

  it("low_sol is still a single alert after four cycles the same day", () => {
    assert.equal(notifier.of("low_sol").length, 1);
  });

  it("Config.paused is still true (the keeper never changes it)", async () => {
    const c = testCoder.accounts.decode<{ paused: boolean }>(
      "Config",
      (await v.connection.getAccountInfo(world.config))!.data,
    );
    assert.equal(c.paused, true);
  });

  it("the keeper never used the server wall clock for decisions: chain_now comes from the Clock sysvar", () => {
    const clockReads = proxy.calls.filter((c) =>
      JSON.stringify(c.params ?? []).includes("SysvarC1ock11111111111111111111111111111111"),
    );
    assert.ok(clockReads.length >= cycles.length, "one Clock read per cycle");
  });
});
