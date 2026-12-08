// docs/services.md §2.4, §2.6, §7(c), S3/S4 (paused = false here; the deadlines file runs paused).
// The scenarios run in order on one validator, because every keeper cycle looks at every market:
// 1. two keepers as two OS processes at once, sharing KEEPER_DB, on fresh due markets: exactly one
//    success per market, the other benign (or nothing), each alert once;
// 2. then a keeper run twice in a row: no second effect, it sends nothing or gets a benign error;
// 3. S1 on every transaction sent;
// 4. a non-benign failure → error log + one keeper_error alert, market skipped for 10 cycles;
// 5. kill between claiming and sending an alert, restart → resent once the claim is 10 min old.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import {
  NO_DATA_TIMEOUT,
  RULING_TIMEOUT,
  LAMPORTS_PER_SOL,
} from "../../../common/test/helpers/env.ts";
import {
  nowSeconds,
  startValidator,
  type TestValidator,
} from "../../../common/test/helpers/validator.ts";
import { startRpcProxy, type RpcProxy } from "../../../common/test/helpers/rpc-proxy.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { writeKeypair } from "../../../common/test/helpers/keys.ts";
import { captureLog, tokenBalance, safely } from "../../../common/test/helpers/misc.ts";
import { testCoder } from "../../../common/test/helpers/program.ts";
import { World, type MarketHandle } from "../../../common/test/fixtures/world.ts";
import {
  assertKeeperTransaction,
  makeKeeper,
  readFileAlerts,
  RecordingNotifier,
  resultsFor,
  runChildKeeper,
  writeWorldConfig,
} from "../helpers/setup.ts";

const MIN = 60_000;

describe("keeper idempotency, concurrency and alert durability (paused = false)", () => {
  let v: TestValidator;
  let proxy: RpcProxy;
  let world: World;
  let configPath: string;
  const dir = makeTmpDir("keeper-idem");
  const payerA = writeKeypair(dir, "keeper-a");
  const payerB = writeKeypair(dir, "keeper-b");
  const m: Record<string, MarketHandle> = {};
  let due: MarketHandle[];

  before(async () => {
    const t0 = nowSeconds();
    world = new World({
      t0,
      usdcMintAuthority: Keypair.generate().publicKey,
      oracleSigners: [Keypair.generate().publicKey, Keypair.generate().publicKey],
      threshold: 2,
      disputeWindow: 10n,
      paused: false,
    });
    const passed = t0 - 120n;
    const voidSpec = {
      windowStart: passed - NO_DATA_TIMEOUT - 86_400n,
      windowEnd: passed - NO_DATA_TIMEOUT,
    };
    const disputedSpec = (rulingDeadline: bigint) => {
      const da = rulingDeadline - RULING_TIMEOUT;
      return {
        status: "Disputed" as const,
        windowStart: da - 4n * 86_400n,
        windowEnd: da - 86_400n,
        report: { outcome: "No" as const, valueMm: 10, observedUntil: da - 86_400n },
        disputeDeadline: da + 5n,
        disputedAt: da,
      };
    };
    m.voidTrading = world.addMarket({ status: "Trading", ...voidSpec });
    m.voidCreated = world.addMarket({ status: "Created", ...voidSpec });
    m.fin = world.addMarket({
      status: "Proposed",
      windowStart: passed - 5n * 86_400n,
      windowEnd: passed + 86_400n,
      report: { outcome: "Yes", valueMm: 400, observedUntil: passed - 4n * 86_400n },
      disputeDeadline: passed,
    });
    m.staleAta = world.addMarket({ ...disputedSpec(passed), disputerAta: "present" });
    m.staleNoAta = world.addMarket({ ...disputedSpec(passed), disputerAta: "absent" });
    // Fault: bond escrow under-funded → void_stale_dispute fails in SPL Token (not benign).
    m.broken = world.addMarket({
      ...disputedSpec(passed),
      disputerAta: "present",
      bondEscrowAmount: 0n,
    });
    due = [m.voidTrading, m.voidCreated, m.fin, m.staleAta, m.staleNoAta];
    world.addSystemAccount(payerA.keypair.publicKey, 10 * LAMPORTS_PER_SOL);
    world.addSystemAccount(payerB.keypair.publicKey, 10 * LAMPORTS_PER_SOL);
    v = await startValidator({ accounts: await world.build(), t0, label: "keeper-idem" });
    proxy = await startRpcProxy(v.rpcPort);
    configPath = writeWorldConfig(dir, world);
  });

  after(() =>
    safely(
      () => proxy.close(),
      () => v.stop(),
    ),
  );

  it("two OS processes at once, shared KEEPER_DB: one success per market, the other benign or nothing", async () => {
    const db = join(dir, "procs.sqlite");
    const alertsFile = join(dir, "proc-alerts.jsonl");
    const args = (payerPath: string) => ({
      rpcUrl: proxy.url,
      configPath,
      payerPath,
      dbPath: db,
      alertsFile,
    });
    const [r1, r2] = await Promise.all([
      runChildKeeper(args(payerA.path)),
      runChildKeeper(args(payerB.path)),
    ]);
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(r2.code, 0, r2.stderr);
    const actions = [
      ...((r1.summary?.actions ?? []) as { market: string; action: string; result: string }[]),
      ...((r2.summary?.actions ?? []) as { market: string; action: string; result: string }[]),
    ];
    for (const h of due) {
      const mine = actions.filter((x) => x.market === h.address.toBase58());
      assert.equal(
        mine.filter((x) => x.result === "ok").length,
        1,
        `market ${h.id}: ${JSON.stringify(mine)}`,
      );
      assert.ok(
        mine.every((x) => x.result === "ok" || x.result === "benign"),
        JSON.stringify(mine),
      );
    }
    // One attempt per (market, action) per cycle and process: never a retry loop.
    for (const h of due) {
      const sends = proxy.sent.filter((s) =>
        s.tx.message.staticAccountKeys.some((k) => k.equals(h.address)),
      );
      assert.ok(
        sends.length <= 2,
        `market ${h.id}: ${sends.length} sends from two single-cycle keepers`,
      );
    }
    const alerts = readFileAlerts(alertsFile);
    const keys = alerts.map((x) => `${x.kind}:${x.market ?? ""}`);
    assert.equal(new Set(keys).size, keys.length, `an alert was sent twice: ${keys.join(" ")}`);
    for (const h of [m.staleAta!, m.staleNoAta!, m.broken!]) {
      assert.ok(
        alerts.some((x) => x.kind === "dispute_new" && x.market === h.address.toBase58()),
        `dispute_new ${h.id}`,
      );
    }
    assert.equal(
      alerts.filter((x) => x.kind === "keeper_error").length,
      1,
      "one keeper_error for the broken market",
    );
  });

  it("chain effects happened exactly once (bond → fee vault once, proposal stands, statuses final)", async () => {
    for (const h of [m.staleAta!, m.staleNoAta!]) {
      assert.equal(await tokenBalance(v.connection, h.bondEscrow), 0n);
      const d = testCoder.accounts.decode<{ outcome: Record<string, unknown> | null }>(
        "Market",
        (await v.connection.getAccountInfo(h.address, "confirmed"))!.data,
      );
      assert.deepEqual(Object.keys(d.outcome ?? {}), ["No"], "the proposed result stands");
    }
    // Two stale markets settled, the broken one never: exactly two bonds in the treasury.
    assert.equal(await tokenBalance(v.connection, world.feeVault), 2n * world.disputeBond);
    assert.equal(await tokenBalance(v.connection, m.staleAta!.disputerUsdc), 0n, "no refund");
    assert.equal(
      await v.connection.getAccountInfo(m.staleNoAta!.disputerUsdc),
      null,
      "no ATA made",
    );
    for (const h of due) {
      const d = testCoder.accounts.decode<{ status: Record<string, unknown> }>(
        "Market",
        (await v.connection.getAccountInfo(h.address, "confirmed"))!.data,
      );
      assert.deepEqual(
        Object.keys(d.status).map((k) => k.toLowerCase()),
        ["finalized"],
      );
    }
  });

  it("run twice in a row afterwards: no second effect; nothing sent, or only benign failures", async () => {
    const k = makeKeeper({
      rpcUrl: proxy.url,
      configPath,
      payer: payerA.keypair,
      dbPath: join(dir, "procs.sqlite"),
    });
    for (let run = 0; run < 2; run++) {
      const before = proxy.countCalls("sendTransaction");
      const s = await k.runCycle();
      for (const h of due) {
        const r = resultsFor(s, h.address);
        assert.ok(
          r.every((x) => x.endsWith(":benign")),
          `run ${run + 1}, market ${h.id}: ${r.join(",")}`,
        );
      }
      const dueAttempts = s.actions.filter((a) =>
        due.some((h) => h.address.toBase58() === a.market),
      ).length;
      const brokenAttempts = s.actions.filter(
        (a) => a.market === m.broken!.address.toBase58() && a.result !== "skipped",
      ).length;
      assert.ok(
        proxy.countCalls("sendTransaction") - before <= dueAttempts + brokenAttempts,
        "one send per attempt at most",
      );
    }
    k.close();
  });

  it("every transaction sent is allowlisted and signed only by its keeper (S1)", () => {
    const keepers = [payerA.keypair.publicKey, payerB.keypair.publicKey];
    assert.ok(proxy.sent.length >= due.length);
    for (const s of proxy.sent) {
      const signer = s.tx.message.staticAccountKeys[0]!;
      assert.ok(
        keepers.some((k) => k.equals(signer)),
        `unexpected fee payer ${signer.toBase58()}`,
      );
      assertKeeperTransaction(s.tx, signer);
    }
  });

  it("a non-benign failure: error, one keeper_error alert, then the market is skipped for 10 cycles", async () => {
    const n = new RecordingNotifier();
    const log = captureLog();
    const k = makeKeeper({
      rpcUrl: proxy.url,
      configPath,
      payer: payerA.keypair,
      dbPath: join(dir, "err.sqlite"),
      notifier: n,
      log,
    });
    const results: string[][] = [];
    for (let i = 0; i < 12; i++) results.push(resultsFor(await k.runCycle(), m.broken!.address));
    assert.deepEqual(results[0], ["void_stale_dispute:error"]);
    for (let i = 1; i <= 10; i++) {
      assert.ok(
        results[i]!.length > 0 && results[i]!.every((x) => x.endsWith(":skipped")),
        `cycle ${i + 1}: ${results[i]!.join(",")}`,
      );
    }
    assert.deepEqual(
      results[11],
      ["void_stale_dispute:error"],
      "attempted again after 10 skipped cycles",
    );
    const errs = n.of("keeper_error");
    assert.equal(errs.length, 1, "keeper_error deduped by (market + error name)");
    assert.equal(errs[0]!.market, m.broken!.address.toBase58());
    assert.ok(log.records().some((r) => r.level === "error"));
    const db = new (await import("node:sqlite")).DatabaseSync(join(dir, "err.sqlite"));
    const rows = db.prepare("SELECT subject FROM alerts WHERE kind = 'keeper_error'").all() as {
      subject: string;
    }[];
    db.close();
    assert.equal(rows.length, 1);
    assert.ok(
      rows[0]!.subject.includes(m.broken!.address.toBase58()),
      "subject = market + error name",
    );
    k.close();
  });

  it("kill between claiming and sending an alert → resent after restart, once the claim is 10 min old", async () => {
    const db = join(dir, "crash.sqlite");
    const marker = join(dir, "claimed.marker");
    const t = 1_800_000_000_000;
    const crashed = await runChildKeeper(
      {
        rpcUrl: proxy.url,
        configPath,
        payerPath: payerA.path,
        dbPath: db,
        alertsFile: join(dir, "unused.jsonl"),
        nowMs: String(t),
        hangMarker: marker,
      },
      { killWhenFileExists: marker },
    );
    assert.equal(crashed.signal, "SIGKILL", "the child was killed inside notify");

    // Restarted within 10 minutes of the claim: the claimed alert is not sent (another keeper may
    // hold it); other alerts may go out.
    const early = new RecordingNotifier();
    let now = t + 5 * MIN;
    const k1 = makeKeeper({
      rpcUrl: proxy.url,
      configPath,
      payer: payerA.keypair,
      dbPath: db,
      notifier: early,
      now: () => now,
    });
    await k1.runCycle();
    k1.close();

    // After 10 minutes: the claimed alert is resent, exactly once.
    const late = new RecordingNotifier();
    now = t + 10 * MIN + 1_000;
    const k2 = makeKeeper({
      rpcUrl: proxy.url,
      configPath,
      payer: payerA.keypair,
      dbPath: db,
      notifier: late,
      now: () => now,
    });
    await k2.runCycle();
    await k2.runCycle();
    k2.close();
    const keysEarly = early.alerts.map((x) => `${x.kind}:${x.market ?? ""}`);
    const keysLate = late.alerts.map((x) => `${x.kind}:${x.market ?? ""}`);
    assert.equal(keysLate.length, 1, `exactly the crashed alert is resent: ${keysLate.join(" ")}`);
    assert.ok(!keysEarly.includes(keysLate[0]!), "it was not sent during the 10-minute claim");
    assert.equal(
      new Set([...keysEarly, ...keysLate]).size,
      keysEarly.length + keysLate.length,
      "nothing sent twice",
    );
  });
});
