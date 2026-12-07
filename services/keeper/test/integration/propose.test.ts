// docs/services.md §2.5, §7(b) live flows, S2: early YES via `fixture` + two LocalKeypairSigners
// → Proposed → finalize after the 10 s dispute window; NO after a passed window_end. Also:
// signers used in Config order; one ed25519 instruction; nonce = max(now, last + 1) with `now` the
// chain clock of the round; fewer signers than the threshold → no transaction + keeper_error;
// mismatching fixture entries or future data → nothing; a market past window_end + 72 h is voided,
// never proposed; the report and signatures are never logged before the transaction landed.
// Config.paused = true: propose_resolution and finalize are not blocked by pause.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import {
  LAMPORTS_PER_SOL,
  NO_DATA_TIMEOUT,
  ED25519_PROGRAM_ID,
  PROGRAM_ID,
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
  decodeTxInstructions,
  send,
  tokenBalance,
  writeJson,
  safely,
} from "../../../common/test/helpers/misc.ts";
import { errorCode, ixRedeem, sha256, testCoder } from "../../../common/test/helpers/program.ts";
import { World, holderAccounts, type MarketHandle } from "../../../common/test/fixtures/world.ts";
import { createLogger } from "../../../common/src/log.ts";
import { FixtureObservationSource } from "../../src/observation.ts";
import { LocalKeypairSigner } from "../../src/signers.ts";
import {
  assertKeeperTransaction,
  makeKeeper,
  RecordingNotifier,
  resultsFor,
  writeWorldConfig,
} from "../helpers/setup.ts";

interface DecodedMarket {
  status: string;
  outcome: string | null;
  report_outcome: string | null;
  last_report_nonce: bigint;
  proposed_at: bigint;
  dispute_deadline: bigint;
}

function decode(data: Buffer): DecodedMarket {
  const d = testCoder.accounts.decode<Record<string, unknown>>("Market", data);
  const key = (o: unknown) => (o ? Object.keys(o)[0]!.toLowerCase() : null);
  const big = (x: unknown) => BigInt((x as { toString(): string }).toString());
  return {
    status: key(d.status)!,
    outcome: key(d.outcome),
    report_outcome: key(d.report_outcome),
    last_report_nonce: big(d.last_report_nonce),
    proposed_at: big(d.proposed_at),
    dispute_deadline: big(d.dispute_deadline),
  };
}

/** The report bytes inside a captured propose transaction, and the ed25519 signer keys. */
function proposalOf(
  tx: import("@solana/web3.js").VersionedTransaction,
): { report: Buffer; signers: string[]; sigs: Buffer[] } | null {
  const ixs = decodeTxInstructions(tx);
  const pow = ixs.find((i) => i.programId.equals(PROGRAM_ID));
  if (!pow) return null;
  const ed = ixs.filter((i) => i.programId.equals(ED25519_PROGRAM_ID));
  if (ed.length === 0) return null;
  assert.equal(ed.length, 1, "one ed25519 instruction");
  const d = ed[0]!.data;
  const n = d[0]!;
  const signers: string[] = [];
  const sigs: Buffer[] = [];
  for (let i = 0; i < n; i++) {
    const r = 2 + 14 * i;
    signers.push(
      new PublicKey(d.subarray(d.readUInt16LE(r + 4), d.readUInt16LE(r + 4) + 32)).toBase58(),
    );
    sigs.push(Buffer.from(d.subarray(d.readUInt16LE(r), d.readUInt16LE(r) + 64)));
  }
  return { report: Buffer.from(pow.data.subarray(8)), signers, sigs };
}

describe("keeper proposals (live, paused = true)", () => {
  let v: TestValidator;
  let proxy: RpcProxy;
  let world: World;
  let configPath: string;
  let fixturePath: string;
  let t0: bigint;
  const dir = makeTmpDir("keeper-propose");
  const payer = Keypair.generate();
  const oracle = [Keypair.generate(), Keypair.generate(), Keypair.generate()];
  const m: Record<string, MarketHandle> = {};
  const notifier = new RecordingNotifier();
  const log = captureLog();
  const THR = 300;

  before(async () => {
    t0 = nowSeconds();
    world = new World({
      t0,
      usdcMintAuthority: Keypair.generate().publicKey,
      oracleSigners: oracle.map((k) => k.publicKey),
      threshold: 2,
      disputeWindow: 10n,
      paused: true,
    });
    const trading = (ws: bigint, we: bigint) =>
      world.addMarket({ status: "Trading", windowStart: ws, windowEnd: we, thresholdMm: THR });
    m.earlyYes = trading(t0 - 3_600n, t0 + 86_400n);
    m.no = trading(t0 - 5n * 86_400n, t0 - 120n);
    m.future = trading(t0 - 3_600n, t0 + 86_400n);
    m.incomplete = trading(t0 - 3_600n, t0 + 86_400n);
    m.wrongRules = trading(t0 - 3_600n, t0 + 86_400n);
    m.tooLate = trading(t0 - NO_DATA_TIMEOUT - 3n * 86_400n, t0 - NO_DATA_TIMEOUT - 120n);
    world.addSystemAccount(payer.publicKey, 10 * LAMPORTS_PER_SOL);
    const entry = (h: MarketHandle, value: number, ou: bigint, rules = h.fields.rulesHash) => ({
      source_id: h.fields.sourceId,
      rules_hash: Buffer.from(rules).toString("hex"),
      value_mm: value,
      observed_until: Number(ou),
      raw_data_hash: sha256(`POWOBS/1 ${h.id}`).toString("hex"),
    });
    fixturePath = writeJson(dir, "fixture.json", {
      [String(m.earlyYes.id)]: entry(m.earlyYes, THR, t0 - 60n),
      [String(m.no.id)]: entry(m.no, THR - 1, t0 - 120n),
      [String(m.future.id)]: entry(m.future, THR, t0 + 3_600n),
      [String(m.incomplete.id)]: entry(m.incomplete, THR - 1, t0 - 60n),
      [String(m.wrongRules.id)]: entry(m.wrongRules, THR, t0 - 60n, sha256("other rules")),
      [String(m.tooLate.id)]: entry(m.tooLate, THR, t0 - NO_DATA_TIMEOUT - 1_000n),
    });
    v = await startValidator({ accounts: await world.build(), t0, label: "keeper-propose" });
    proxy = await startRpcProxy(v.rpcPort);
    configPath = writeWorldConfig(dir, world);
  });

  after(() =>
    safely(
      () => {
        k.close();
      },
      () => proxy.close(),
      () => v.stop(),
    ),
  );

  async function state(h: MarketHandle): Promise<DecodedMarket> {
    return decode((await v.connection.getAccountInfo(h.address, "confirmed"))!.data);
  }

  const source = () =>
    new FixtureObservationSource(fixturePath, createLogger({ write: () => undefined }));

  it("fewer signers than the threshold: no proposal transaction, keeper_error alert", async () => {
    const n = new RecordingNotifier();
    const k = makeKeeper({
      rpcUrl: proxy.url,
      configPath,
      payer,
      dbPath: join(dir, "one-signer.sqlite"),
      notifier: n,
      observationSource: source(),
      signers: [new LocalKeypairSigner(oracle[1]!), new LocalKeypairSigner(Keypair.generate())],
    });
    const before = proxy.sent.length;
    await k.runCycle();
    k.close();
    const proposals = proxy.sent.slice(before).filter((s) => proposalOf(s.tx) !== null);
    assert.equal(proposals.length, 0);
    assert.ok(n.of("keeper_error", m.earlyYes!.address).length >= 1);
    assert.ok(n.of("keeper_error", m.no!.address).length >= 1);
    assert.equal((await state(m.earlyYes!)).status, "trading");
  });

  it("the market past window_end + 72 h is voided (by that run), never proposed", async () => {
    const st = await state(m.tooLate!);
    assert.equal(st.status, "finalized");
    assert.equal(st.outcome, "void");
    assert.ok(
      proxy.sent.every((s) => {
        const p = proposalOf(s.tx);
        return p === null || !p.report.subarray(48, 80).equals(m.tooLate!.address.toBuffer());
      }),
    );
  });

  let k: ReturnType<typeof makeKeeper>;
  let firstRoundReport: Buffer | null = null;

  it("round 1: the early-YES proposal is rejected in preflight (benign) and nothing about it is logged", async () => {
    k = makeKeeper({
      rpcUrl: proxy.url,
      configPath,
      payer,
      dbPath: join(dir, "keeper.sqlite"),
      notifier,
      log,
      observationSource: source(),
      signers: [new LocalKeypairSigner(oracle[2]!), new LocalKeypairSigner(oracle[0]!)], // reverse of Config order
    });
    // Fail the first proposal transaction as a benign program error (StaleReport) at preflight.
    proxy.once("sendTransaction", () => {
      return {
        action: "error",
        code: -32002,
        message: `Transaction simulation failed: Error processing Instruction 1: custom program error: 0x${errorCode("StaleReport").toString(16)}`,
        data: {
          err: { InstructionError: [1, { Custom: errorCode("StaleReport") }] },
          logs: [],
          accounts: null,
          unitsConsumed: 0,
          returnData: null,
        },
      };
    });
    const before = proxy.sent.length;
    const s = await k.runCycle();
    const first = proxy.sent[before]!;
    const p = proposalOf(first.tx);
    assert.ok(p, "the first transaction of the cycle is the earlyYes proposal (market_id order)");
    assert.ok(p.report.subarray(48, 80).equals(m.earlyYes!.address.toBuffer()));
    firstRoundReport = p.report;
    assert.deepEqual(resultsFor(s, m.earlyYes!.address), ["propose_resolution:benign"]);
    // §2.5 / SPEC §6.1: never log the report bytes or signatures before the transaction landed.
    const forms = [p.report, ...p.sigs].flatMap((b) => [
      b.toString("hex"),
      b.toString("base64"),
      bs58.encode(b),
      JSON.stringify([...b]),
    ]);
    for (const line of log.lines)
      for (const f of forms)
        assert.ok(!line.includes(f), `unlanded report material logged: ${line}`);
  });

  it("round 1: the NO proposal after window_end landed; other markets got nothing", async () => {
    assert.equal((await state(m.no!)).status, "proposed");
    assert.equal((await state(m.no!)).report_outcome, "no");
    for (const h of [m.future!, m.incomplete!, m.wrongRules!])
      assert.equal((await state(h)).status, "trading");
  });

  it("D10: after the benign StaleReport, no early-YES proposal for 5 cycles", async () => {
    for (let c = 0; c < 5; c++) {
      const before = proxy.sent.length;
      await k.runCycle();
      const sentForMarket = proxy.sent
        .slice(before)
        .filter((x) =>
          proposalOf(x.tx)?.report.subarray(48, 80).equals(m.earlyYes!.address.toBuffer()),
        );
      assert.equal(sentForMarket.length, 0, `back-off cycle ${c + 1} sent a proposal`);
    }
    assert.equal((await state(m.earlyYes!)).status, "trading");
  });

  it("round 2 (6th cycle after the failure, later chain second): a fresh report is signed and the early YES lands", async () => {
    await v.waitForChainTime((await v.chainNow()) + 2n);
    const before = proxy.sent.length;
    const s = await k.runCycle();
    assert.deepEqual(resultsFor(s, m.earlyYes!.address), ["propose_resolution:ok"]);
    const p = proxy.sent
      .slice(before)
      .map((x) => proposalOf(x.tx))
      .find((x) => x?.report.subarray(48, 80).equals(m.earlyYes!.address.toBuffer()));
    assert.ok(p);
    assert.ok(
      !p.report.equals(firstRoundReport!),
      "each round builds and signs a fresh report (new nonce)",
    );
    const st = await state(m.earlyYes!);
    assert.equal(st.status, "proposed");
    assert.equal(st.report_outcome, "yes");
  });

  it("S2 + layout: every proposal sent is YES/NO, satisfies SPEC §5.2 for its round, uses Config-order signers", () => {
    const proposals = proxy.sent
      .map((x) => ({ x, p: proposalOf(x.tx) }))
      .filter((y) => y.p !== null);
    assert.ok(proposals.length >= 3);
    for (const { x, p } of proposals) {
      assertKeeperTransaction(x.tx, payer.publicKey);
      const r = p!.report;
      assert.equal(r.length, 175);
      assert.equal(r.subarray(0, 16).toString("ascii"), "POW_MARKETS_RPT1");
      assert.ok(r.subarray(16, 48).equals(PROGRAM_ID.toBuffer()));
      const outcome = r[122]!;
      assert.ok(outcome === 0 || outcome === 1, "never VOID");
      const h = world.markets.find((mm) => r.subarray(48, 80).equals(mm.address.toBuffer()))!;
      assert.equal(r.readBigUInt64LE(80), h.id);
      assert.equal(r.readUInt16LE(88), h.fields.sourceId);
      assert.ok(r.subarray(90, 122).equals(Buffer.from(h.fields.rulesHash)));
      const value = r.readUInt32LE(123);
      const ou = r.readBigInt64LE(127);
      const nonce = r.readBigUInt64LE(167);
      assert.ok(ou <= nonce, "observed_until ≤ now of the round (nonce = now for a fresh market)");
      if (outcome === 0) assert.ok(value >= h.fields.thresholdMm && ou > h.fields.windowStart);
      else assert.ok(value < h.fields.thresholdMm && ou >= h.fields.windowEnd);
      assert.deepEqual(
        p!.signers,
        [oracle[0]!.publicKey.toBase58(), oracle[2]!.publicKey.toBase58()],
        "Config order, threshold = 2",
      );
    }
  });

  it("nonce rule: last_report_nonce = chain now of the round (≤ proposed_at, within the round)", async () => {
    for (const h of [m.earlyYes!, m.no!]) {
      const st = await state(h);
      assert.ok(st.last_report_nonce <= st.proposed_at);
      assert.ok(st.proposed_at - st.last_report_nonce <= 30n);
      assert.ok(st.last_report_nonce >= t0 - 30n);
      assert.equal(st.dispute_deadline, st.proposed_at + 10n);
    }
  });

  it("after the 10 s dispute window: finalize → outcomes YES and NO; holders redeem", async () => {
    const yes = await state(m.earlyYes!);
    await v.waitForChainTime(yes.dispute_deadline);
    const s = await k.runCycle();
    assert.deepEqual(resultsFor(s, m.earlyYes!.address), ["finalize:ok"]);
    const no = await state(m.no!);
    if (no.status !== "finalized") {
      await v.waitForChainTime(no.dispute_deadline);
      await k.runCycle();
    }
    assert.deepEqual(
      [(await state(m.earlyYes!)).status, (await state(m.earlyYes!)).outcome],
      ["finalized", "yes"],
    );
    assert.deepEqual(
      [(await state(m.no!)).status, (await state(m.no!)).outcome],
      ["finalized", "no"],
    );
    const h = m.no!;
    const nTok = (await tokenBalance(v.connection, h.holderNo))!;
    await send(
      v.connection,
      [ixRedeem(h.holder.publicKey, h.address, holderAccounts(h), 0n, nTok)],
      [h.holder],
    );
    assert.equal(await tokenBalance(v.connection, h.holderUsdc), nTok);
  });

  it("markets with future, incomplete or mismatching data were never proposed", async () => {
    assert.equal(
      (await state(m.earlyYes!)).status,
      "finalized",
      "the keeper did run its proposal rounds",
    );
    for (const h of [m.future!, m.incomplete!, m.wrongRules!])
      assert.equal((await state(h)).status, "trading");
  });
});
