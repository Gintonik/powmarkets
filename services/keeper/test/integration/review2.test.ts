// Review round 2 keeper regressions that need a validator (services/REVIEW-2-DECISIONS.md):
// E5 — a permanent send-time rejection is `error` (alert + 10-cycle skip); 5 consecutive transient
//      results for one (market, action) → exactly one keeper_error alert with subject
//      `keeper_error:<market>:transient_streak`; 5 consecutive failed market fetches → one alert
//      `keeper_error:cycle:transient_streak`.
// E6 — the D10 propose back-off never applies in the final hour
//      (chain now ≥ window_end + NO_DATA_TIMEOUT − 3600): try_propose is attempted every cycle.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Keypair } from "@solana/web3.js";
import { LAMPORTS_PER_SOL, NO_DATA_TIMEOUT } from "../../../common/test/helpers/env.ts";
import {
  nowSeconds,
  startValidator,
  type TestValidator,
} from "../../../common/test/helpers/validator.ts";
import {
  sendTouches,
  startRpcProxy,
  type RpcProxy,
} from "../../../common/test/helpers/rpc-proxy.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { safely, writeJson } from "../../../common/test/helpers/misc.ts";
import { errorCode, sha256 } from "../../../common/test/helpers/program.ts";
import { World, type MarketHandle } from "../../../common/test/fixtures/world.ts";
import { createLogger } from "../../../common/src/log.ts";
import { FixtureObservationSource } from "../../src/observation.ts";
import { LocalKeypairSigner } from "../../src/signers.ts";
import type { Keeper } from "../../src/keeper.ts";
import { makeKeeper, RecordingNotifier, resultsFor, writeWorldConfig } from "../helpers/setup.ts";

describe("review-2 keeper regressions (E5, E6)", () => {
  let v: TestValidator;
  let proxy: RpcProxy;
  let world: World;
  let keeper: Keeper;
  const dir = makeTmpDir("keeper-r2");
  const dbPath = join(dir, "keeper.sqlite");
  const payer = Keypair.generate();
  const oracle = [Keypair.generate(), Keypair.generate()];
  const notifier = new RecordingNotifier();
  const m: Record<string, MarketHandle> = {};
  const THR = 300;

  before(async () => {
    const t0 = nowSeconds();
    world = new World({
      t0,
      usdcMintAuthority: Keypair.generate().publicKey,
      oracleSigners: oracle.map((k) => k.publicKey),
      threshold: 2,
      disputeWindow: 600n,
    });
    const passed = t0 - 120n;
    const proposed = () =>
      world.addMarket({
        status: "Proposed",
        windowStart: passed - 5n * 86_400n,
        windowEnd: passed + 86_400n,
        report: { outcome: "Yes", valueMm: 400, observedUntil: passed - 4n * 86_400n },
        disputeDeadline: passed,
      });
    m.streak = proposed(); // every send fails with HTTP 503 → transient
    m.permanent = proposed(); // send rejected: signature verification failure → error
    // Final hour: window_end + NO_DATA_TIMEOUT is 30 min after T0.
    const we = t0 + 1_800n - NO_DATA_TIMEOUT;
    m.finalHour = world.addMarket({
      status: "Trading",
      windowStart: we - 3n * 86_400n,
      windowEnd: we,
      thresholdMm: THR,
    });
    world.addSystemAccount(payer.publicKey, 10 * LAMPORTS_PER_SOL);
    const fixture = writeJson(dir, "fixture.json", {
      [String(m.finalHour.id)]: {
        source_id: m.finalHour.fields.sourceId,
        rules_hash: Buffer.from(m.finalHour.fields.rulesHash).toString("hex"),
        value_mm: THR,
        observed_until: Number(we - 86_400n),
        raw_data_hash: sha256("obs final hour").toString("hex"),
      },
    });
    v = await startValidator({ accounts: await world.build(), t0, label: "keeper-r2" });
    proxy = await startRpcProxy(v.rpcPort);
    keeper = makeKeeper({
      rpcUrl: proxy.url,
      configPath: writeWorldConfig(dir, world),
      payer,
      dbPath,
      notifier,
      observationSource: new FixtureObservationSource(
        fixture,
        createLogger({ write: () => undefined }),
      ),
      signers: oracle.map((k) => new LocalKeypairSigner(k)),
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

  function keeperErrorSubjects(): string[] {
    const db = new DatabaseSync(dbPath);
    try {
      return (
        db
          .prepare("SELECT subject FROM alerts WHERE kind = 'keeper_error' ORDER BY subject")
          .all() as { subject: string }[]
      ).map((r) => r.subject);
    } finally {
      db.close();
    }
  }
  const streakSubject = () => `keeper_error:${m.streak!.address.toBase58()}:transient_streak`;
  const removers: (() => void)[] = [];

  it("E5 + E6: cycle 1 — streak market transient, permanent rejection is error, final-hour proposal gets a benign InvalidReport", async () => {
    removers.push(
      proxy.on("sendTransaction", (req) =>
        sendTouches(req, m.streak!.address.toBase58())
          ? { action: "http_error", status: 503 }
          : { action: "forward" },
      ),
      proxy.on("sendTransaction", (req) =>
        sendTouches(req, m.permanent!.address.toBase58())
          ? { action: "error", code: -32003, message: "Transaction signature verification failure" }
          : { action: "forward" },
      ),
    );
    const shot = { done: false };
    removers.push(
      proxy.on("sendTransaction", (req) => {
        if (shot.done || !sendTouches(req, m.finalHour!.address.toBase58()))
          return { action: "forward" };
        shot.done = true;
        return {
          action: "error",
          code: -32002,
          message: `Transaction simulation failed: Error processing Instruction 1: custom program error: 0x${errorCode("InvalidReport").toString(16)}`,
          data: {
            err: { InstructionError: [1, { Custom: errorCode("InvalidReport") }] },
            logs: [],
          },
        };
      }),
    );
    const s = await keeper.runCycle();
    assert.deepEqual(resultsFor(s, m.streak!.address), ["finalize:transient"]);
    assert.deepEqual(
      resultsFor(s, m.permanent!.address),
      ["finalize:error"],
      "E5: permanent rejection is error",
    );
    assert.ok(
      notifier.of("keeper_error", m.permanent!.address).length >= 1,
      "E5: the permanent rejection alerts",
    );
  });

  it("E6: cycle 2 — the final-hour market proposes again at once (no 5-cycle back-off) and lands", async () => {
    const s = await keeper.runCycle();
    assert.deepEqual(resultsFor(s, m.finalHour!.address), ["propose_resolution:ok"]);
    assert.deepEqual(
      resultsFor(s, m.permanent!.address),
      ["finalize:skipped"],
      "E5: an error is skipped like any error",
    );
  });

  it("E5: no transient_streak alert after 4 transient results", async () => {
    for (let c = 3; c <= 4; c++) await keeper.runCycle();
    assert.ok(!keeperErrorSubjects().includes(streakSubject()), keeperErrorSubjects().join(" "));
  });

  it("E5: the 5th consecutive transient result sends exactly one keeper_error transient_streak alert", async () => {
    const s = await keeper.runCycle();
    assert.deepEqual(resultsFor(s, m.streak!.address), ["finalize:transient"]);
    assert.equal(keeperErrorSubjects().filter((x) => x === streakSubject()).length, 1);
    assert.equal(notifier.of("keeper_error", m.streak!.address).length, 1);
  });

  it("E5: further transient results in the same streak do not alert again", async () => {
    for (let c = 6; c <= 8; c++) await keeper.runCycle();
    assert.equal(notifier.of("keeper_error", m.streak!.address).length, 1);
    for (const rm of removers.splice(0)) rm();
  });

  it("E5: 5 consecutive cycles whose market fetch fails → one keeper_error:cycle:transient_streak alert", async () => {
    const rm = proxy.on("getProgramAccounts", () => ({ action: "http_error", status: 503 }));
    try {
      for (let c = 1; c <= 4; c++) await keeper.runCycle().catch(() => null);
      assert.ok(
        !keeperErrorSubjects().includes("keeper_error:cycle:transient_streak"),
        "no alert after 4",
      );
      await keeper.runCycle().catch(() => null);
      assert.equal(
        keeperErrorSubjects().filter((x) => x === "keeper_error:cycle:transient_streak").length,
        1,
      );
      await keeper.runCycle().catch(() => null);
      assert.equal(
        keeperErrorSubjects().filter((x) => x === "keeper_error:cycle:transient_streak").length,
        1,
      );
    } finally {
      rm();
    }
  });
});
