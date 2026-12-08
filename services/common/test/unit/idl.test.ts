// docs/services.md §1 "IDL": encoding/decoding only through an IDL-driven Borsh coder loaded from
// POW_IDL; no hand-written discriminators; IDL `address` must equal `programId`, else refuse;
// program errors matched by name from the IDL `errors` list.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import { createCoder, loadIdl } from "../../src/idl.ts";
import { RefusalError } from "../../src/refusal.ts";
import { IDL_PATH, PROGRAM_ID } from "../helpers/env.ts";
import { accountDiscriminator, idlJson, ixDiscriminator, sha256 } from "../helpers/program.ts";
import { makeTmpDir } from "../helpers/tmp.ts";
import { encodeConfig, encodeMarket, type MarketFields } from "../fixtures/builder.ts";

const dir = makeTmpDir("idl");

function refusedIdl(fn: () => unknown): void {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof RefusalError, `expected RefusalError, got ${String(e)}`);
    assert.equal(e.code, "idl");
    return true;
  });
}

const signers = [Keypair.generate().publicKey, Keypair.generate().publicKey];
const disputer = Keypair.generate().publicKey;

function marketFields(over: Partial<MarketFields> = {}): MarketFields {
  return {
    marketId: 42n,
    resort: "Cervinia — Plateau Rosà",
    thresholdMm: 350,
    windowStart: 1_790_000_000n,
    windowEnd: 1_790_604_800n,
    sourceId: 513,
    rulesHash: sha256("rules"),
    openingPBps: 4_200,
    lowConfidence: true,
    feeBps: 200,
    protocolFeeShareBps: 2_500,
    disputeWindow: 43_200n,
    disputeBond: 5_000_000n,
    status: "Disputed",
    y: 123n,
    n: 456n,
    totalShares: 789n,
    outcome: null,
    reportOutcome: "Yes",
    reportValueMm: 351,
    reportObservedUntil: 1_790_100_000n,
    reportRawDataHash: sha256("obs"),
    lastReportNonce: 1_790_100_500n,
    proposedAt: 1_790_100_500n,
    disputeDeadline: 1_790_143_700n,
    disputer,
    disputedAt: 1_790_120_000n,
    bumps: {
      bump: 255,
      yesMint: 254,
      noMint: 253,
      lpMint: 252,
      vault: 251,
      poolYes: 250,
      poolNo: 249,
      bondEscrow: 248,
    },
    ...over,
  };
}

describe("loadIdl", () => {
  it("loads target/idl/pow_markets.json for the program ID", () => {
    const idl = loadIdl(IDL_PATH, PROGRAM_ID);
    assert.equal((idl as { address: string }).address, PROGRAM_ID.toBase58());
  });

  it("refuses when the IDL address differs from programId", () => {
    refusedIdl(() => loadIdl(IDL_PATH, Keypair.generate().publicKey));
  });

  it("refuses a missing or non-JSON IDL", () => {
    refusedIdl(() => loadIdl(join(dir, "missing.json"), PROGRAM_ID));
    const p = join(dir, "bad.json");
    writeFileSync(p, "nope");
    refusedIdl(() => loadIdl(p, PROGRAM_ID));
  });
});

describe("createCoder", () => {
  const coder = createCoder(loadIdl(IDL_PATH, PROGRAM_ID));

  it("discriminators come from the IDL", () => {
    for (const name of ["finalize", "void_market", "void_stale_dispute", "propose_resolution"]) {
      assert.deepEqual(Buffer.from(coder.instructionDiscriminator(name)), ixDiscriminator(name));
    }
    assert.deepEqual(
      Buffer.from(coder.accountDiscriminator("Market")),
      accountDiscriminator("Market"),
    );
    assert.deepEqual(
      Buffer.from(coder.accountDiscriminator("Config")),
      accountDiscriminator("Config"),
    );
  });

  it("void_stale_dispute (v0.13): no args; caller, config, market, bond_escrow, fee_vault, token_program", () => {
    const ix = idlJson.instructions.find((i) => i.name === "void_stale_dispute")!;
    assert.deepEqual(ix.args, []);
    assert.deepEqual(
      ix.accounts.map((a) => [a.name, a.signer ?? false, a.writable ?? false]),
      [
        ["caller", true, false],
        ["config", false, false],
        ["market", false, true],
        ["bond_escrow", false, true],
        ["fee_vault", false, true],
        ["token_program", false, false],
      ],
    );
  });

  it("set_dispute_bond(amount: u64) is in the IDL (admin signer, config writable)", () => {
    const ix = idlJson.instructions.find((i) => i.name === "set_dispute_bond");
    assert.ok(ix, "set_dispute_bond missing from the IDL");
    assert.deepEqual(ix.args, [{ name: "amount", type: "u64" }]);
    assert.deepEqual(
      ix.accounts.map((a) => [a.name, a.signer ?? false, a.writable ?? false]),
      [
        ["admin", true, false],
        ["config", false, true],
      ],
    );
    assert.deepEqual(
      Buffer.from(coder.instructionDiscriminator("set_dispute_bond")),
      ixDiscriminator("set_dispute_bond"),
    );
  });

  it("encodes argument-less instructions as their 8-byte discriminator", () => {
    assert.deepEqual(
      Buffer.from(coder.encodeInstruction("finalize", {})),
      ixDiscriminator("finalize"),
    );
  });

  it("encodes propose_resolution as discriminator + the 175 report bytes", () => {
    const report = new Uint8Array(175).map((_, i) => i);
    const data = Buffer.from(
      coder.encodeInstruction("propose_resolution", { report: Array.from(report) }),
    );
    assert.equal(data.length, 8 + 175);
    assert.deepEqual(data.subarray(0, 8), ixDiscriminator("propose_resolution"));
    assert.deepEqual(data.subarray(8), Buffer.from(report));
  });

  it("decodes a Market with bigint times, string status and canonical fields", async () => {
    const f = marketFields();
    const m = coder.decodeMarket(await encodeMarket(f));
    assert.equal(m.market_id, 42n);
    assert.equal(m.resort, f.resort);
    assert.equal(m.threshold_mm, 350);
    assert.equal(m.window_start, f.windowStart);
    assert.equal(m.window_end, f.windowEnd);
    assert.equal(m.source_id, 513);
    assert.deepEqual(Buffer.from(m.rules_hash), Buffer.from(f.rulesHash));
    assert.equal(m.opening_p_bps, 4_200);
    assert.equal(m.low_confidence, true);
    assert.equal(m.dispute_window, 43_200n);
    assert.equal(m.dispute_bond, 5_000_000n);
    assert.equal(m.status, "Disputed");
    assert.equal(m.y, 123n);
    assert.equal(m.n, 456n);
    assert.equal(m.total_shares, 789n);
    assert.equal(m.outcome, null);
    assert.equal(m.report_outcome, "Yes");
    assert.equal(m.report_value_mm, 351);
    assert.equal(m.report_observed_until, f.reportObservedUntil);
    assert.deepEqual(Buffer.from(m.report_raw_data_hash), Buffer.from(f.reportRawDataHash));
    assert.equal(m.last_report_nonce, f.lastReportNonce);
    assert.equal(m.proposed_at, f.proposedAt);
    assert.equal(m.dispute_deadline, f.disputeDeadline);
    assert.ok(m.disputer.equals(disputer));
    assert.equal(m.disputed_at, f.disputedAt);
    assert.equal(m.bond_escrow_bump, 248);
  });

  for (const status of ["Created", "Trading", "Proposed", "Disputed", "Finalized"] as const) {
    it(`decodes status ${status}`, async () => {
      const m = coder.decodeMarket(await encodeMarket(marketFields({ status })));
      assert.equal(m.status, status);
    });
  }

  for (const outcome of ["Yes", "No", "Void"] as const) {
    it(`decodes outcome Some(${outcome})`, async () => {
      const m = coder.decodeMarket(
        await encodeMarket(marketFields({ status: "Finalized", outcome })),
      );
      assert.equal(m.outcome, outcome);
    });
  }

  it("decodes i64 extremes without precision loss", async () => {
    const big = 2n ** 63n - 1n;
    const m = coder.decodeMarket(
      await encodeMarket(marketFields({ windowEnd: big, disputedAt: -(2n ** 63n) })),
    );
    assert.equal(m.window_end, big);
    assert.equal(m.disputed_at, -(2n ** 63n));
  });

  it("decodes a Config with the signer list and threshold", async () => {
    const admin = Keypair.generate().publicKey;
    const mint = Keypair.generate().publicKey;
    const c = coder.decodeConfig(
      await encodeConfig({
        admin,
        usdcMint: mint,
        feeBps: 200,
        protocolFeeShareBps: 2_500,
        oracleSigners: signers,
        threshold: 2,
        disputeWindow: 10n,
        disputeBond: 5_000_000n,
        paused: true,
        nextMarketId: 7n,
        bump: 254,
        feeVaultBump: 253,
      }),
    );
    assert.ok(c.admin.equals(admin));
    assert.ok(c.usdc_mint.equals(mint));
    assert.equal(c.oracle_signer_count, 2);
    assert.equal(c.threshold, 2);
    assert.equal(c.oracle_signers.length, 5);
    assert.ok(c.oracle_signers[0]!.equals(signers[0]!));
    assert.ok(c.oracle_signers[1]!.equals(signers[1]!));
    assert.ok(c.oracle_signers[2]!.equals(PublicKey.default));
    assert.equal(c.dispute_window, 10n);
    assert.equal(c.dispute_bond, 5_000_000n);
    assert.equal(c.paused, true);
    assert.equal(c.next_market_id, 7n);
  });

  it("refuses to decode a Config as a Market (discriminator check)", async () => {
    const data = await encodeConfig({
      admin: PublicKey.default,
      usdcMint: PublicKey.default,
      feeBps: 200,
      protocolFeeShareBps: 0,
      oracleSigners: signers,
      threshold: 1,
      disputeWindow: 1n,
      disputeBond: 1n,
      paused: false,
      nextMarketId: 0n,
      bump: 1,
      feeVaultBump: 1,
    });
    assert.equal(coder.decodeConfig(data).threshold, 1); // control: it is a valid Config
    assert.throws(() => coder.decodeMarket(data));
  });

  it("throws on truncated Market data", async () => {
    const data = await encodeMarket(marketFields());
    assert.equal(coder.decodeMarket(data).market_id, 42n); // control
    assert.throws(() => coder.decodeMarket(data.subarray(0, 40)));
  });

  it("errorName maps codes by the IDL errors list", () => {
    for (const e of idlJson.errors) assert.equal(coder.errorName(e.code), e.name);
    assert.equal(coder.errorName(0), null);
    assert.equal(coder.errorName(1), null);
    assert.equal(coder.errorName(9999), null);
  });

  it("errorName follows the IDL, not hard-coded numbers", () => {
    const shifted = JSON.parse(JSON.stringify(idlJson)) as typeof idlJson;
    for (const e of shifted.errors) e.code += 1000;
    const p = join(dir, "shifted.json");
    writeFileSync(p, JSON.stringify(shifted));
    const c2 = createCoder(loadIdl(p, PROGRAM_ID));
    assert.equal(c2.errorName(7002), "InvalidState");
    assert.equal(c2.errorName(6002), null);
  });
});
