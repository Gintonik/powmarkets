// Review round 1 keeper regressions around proposals and alert retries (REVIEW-1-DECISIONS.md):
// D10 — after a benign InvalidReport or StaleReport on propose, that market's proposal attempts back
//       off for 5 cycles, then resume;
// D13 — a notify that failed in this cycle is not retried again in the same cycle (exactly one
//       notify per pending alert per cycle).
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { LAMPORTS_PER_SOL } from "../../../common/test/helpers/env.ts";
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
import type { Alert, Notifier } from "../../src/notifier.ts";
import type { Keeper } from "../../src/keeper.ts";
import { makeKeeper, resultsFor, writeWorldConfig } from "../helpers/setup.ts";

class FailingNotifier implements Notifier {
  calls = new Map<string, number>();
  async notify(a: Alert): Promise<void> {
    const k = `${a.kind}:${a.market ?? ""}`;
    this.calls.set(k, (this.calls.get(k) ?? 0) + 1);
    await Promise.resolve();
    throw new Error("channel down");
  }
}

describe("review-1 keeper regressions (D10 propose back-off, D13 one retry per cycle)", () => {
  let v: TestValidator;
  let proxy: RpcProxy;
  let world: World;
  let keeper: Keeper;
  const dir = makeTmpDir("keeper-r1p");
  const payer = Keypair.generate();
  const oracle = [Keypair.generate(), Keypair.generate()];
  const notifier = new FailingNotifier();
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
    m.p = world.addMarket({
      status: "Trading",
      windowStart: t0 - 3_600n,
      windowEnd: t0 + 86_400n,
      thresholdMm: THR,
    });
    m.q = world.addMarket({
      status: "Trading",
      windowStart: t0 - 3_600n,
      windowEnd: t0 + 86_400n,
      thresholdMm: THR,
    });
    const da = t0 - 3_600n; // disputed an hour ago: dispute_new due, ruling deadline far away
    m.d = world.addMarket({
      status: "Disputed",
      windowStart: da - 4n * 86_400n,
      windowEnd: da - 86_400n,
      report: { outcome: "No", valueMm: 10, observedUntil: da - 86_400n },
      disputeDeadline: da + 5n,
      disputedAt: da,
    });
    world.addSystemAccount(payer.publicKey, 10 * LAMPORTS_PER_SOL);
    const entry = (h: MarketHandle) => ({
      source_id: h.fields.sourceId,
      rules_hash: Buffer.from(h.fields.rulesHash).toString("hex"),
      value_mm: THR,
      observed_until: Number(t0 - 60n),
      raw_data_hash: sha256(`obs ${h.id}`).toString("hex"),
    });
    const fixture = writeJson(dir, "fixture.json", {
      [String(m.p.id)]: entry(m.p),
      [String(m.q.id)]: entry(m.q),
    });
    v = await startValidator({ accounts: await world.build(), t0, label: "keeper-r1p" });
    proxy = await startRpcProxy(v.rpcPort);
    keeper = makeKeeper({
      rpcUrl: proxy.url,
      configPath: writeWorldConfig(dir, world),
      payer,
      dbPath: join(dir, "keeper.sqlite"),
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

  const benign = (name: string) => ({
    action: "error" as const,
    code: -32002,
    message: `Transaction simulation failed: Error processing Instruction 1: custom program error: 0x${errorCode(name).toString(16)}`,
    data: { err: { InstructionError: [1, { Custom: errorCode(name) }] }, logs: [] },
  });

  function proposalsFor(from: number, h: MarketHandle): number {
    return proxy.sent
      .slice(from)
      .filter((s) => s.tx.message.staticAccountKeys.some((k) => k.equals(h.address))).length;
  }

  it("D10: cycle 1 — P gets a benign InvalidReport, Q a benign StaleReport", async () => {
    const hooks = [
      proxy.on("sendTransaction", (req) =>
        sendTouches(req, m.p!.address.toBase58()) ? benign("InvalidReport") : { action: "forward" },
      ),
      proxy.on("sendTransaction", (req) =>
        sendTouches(req, m.q!.address.toBase58()) ? benign("StaleReport") : { action: "forward" },
      ),
    ];
    const s = await keeper.runCycle();
    for (const rm of hooks) rm();
    assert.deepEqual(resultsFor(s, m.p!.address), ["propose_resolution:benign"]);
    assert.deepEqual(resultsFor(s, m.q!.address), ["propose_resolution:benign"]);
  });

  it("D13: in cycle 1 each failing alert was notified exactly once", () => {
    assert.equal(notifier.calls.get(`dispute_new:${m.d!.address.toBase58()}`), 1);
  });

  it("D10: cycles 2–6 send no proposal for P or Q; D13: one notify retry per cycle", async () => {
    for (let c = 2; c <= 6; c++) {
      const from = proxy.sent.length;
      await keeper.runCycle();
      assert.equal(proposalsFor(from, m.p!), 0, `cycle ${c}: P proposed during its back-off`);
      assert.equal(proposalsFor(from, m.q!), 0, `cycle ${c}: Q proposed during its back-off`);
      assert.equal(
        notifier.calls.get(`dispute_new:${m.d!.address.toBase58()}`),
        c,
        `cycle ${c}: notify count`,
      );
    }
  });

  it("D10: cycle 7 — both proposals are attempted again and land", async () => {
    const s = await keeper.runCycle();
    assert.deepEqual(resultsFor(s, m.p!.address), ["propose_resolution:ok"]);
    assert.deepEqual(resultsFor(s, m.q!.address), ["propose_resolution:ok"]);
    assert.equal(notifier.calls.get(`dispute_new:${m.d!.address.toBase58()}`), 7);
  });
});
