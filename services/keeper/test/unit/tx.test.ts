// docs/services.md §2.1 allowlist + §2.5/§2.6 transaction shapes + S1. The builder module exposes
// only finalize, void_market, void_stale_dispute, propose_resolution (plus ed25519, Compute Budget
// and ATA CreateIdempotent); a unit test asserts the allowlist.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import * as txModule from "../../src/tx.ts";
import {
  buildFinalizeIxs,
  buildProposeIxs,
  buildVoidMarketIxs,
  buildVoidStaleDisputeIxs,
  KEEPER_INSTRUCTIONS,
} from "../../src/tx.ts";
import { createCoder, loadIdl } from "../../../common/src/idl.ts";
import {
  ATA_PROGRAM_ID,
  COMPUTE_BUDGET_PROGRAM_ID,
  ED25519_PROGRAM_ID,
  IDL_PATH,
  INSTRUCTIONS_SYSVAR_ID,
  PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "../../../common/test/helpers/env.ts";
import { seededKeypair } from "../../../common/test/helpers/keys.ts";
import {
  ataOf,
  idlAccounts,
  idlJson,
  ixDiscriminator,
  pdas,
  refEd25519Data,
  signDetached,
} from "../../../common/test/helpers/program.ts";

const coder = createCoder(loadIdl(IDL_PATH, PROGRAM_ID));
const payer = Keypair.generate().publicKey;
const market = pdas.market(5n)[0];
const usdcMint = Keypair.generate().publicKey;
const ALLOWED_PROGRAMS = [
  PROGRAM_ID,
  ED25519_PROGRAM_ID,
  COMPUTE_BUDGET_PROGRAM_ID,
  ATA_PROGRAM_ID,
].map((p) => p.toBase58());
const ALLOWED = ["finalize", "void_market", "void_stale_dispute", "propose_resolution"];
const FORBIDDEN = idlJson.instructions.map((i) => i.name).filter((n) => !ALLOWED.includes(n));

function powIxName(ix: TransactionInstruction): string {
  const disc = Buffer.from(ix.data.subarray(0, 8));
  const found = idlJson.instructions.find((i) => Buffer.from(i.discriminator).equals(disc));
  assert.ok(found, "pow_markets instruction with an unknown discriminator");
  return found.name;
}

function assertAllowlisted(ixs: TransactionInstruction[]): void {
  for (const ix of ixs) {
    assert.ok(
      ALLOWED_PROGRAMS.includes(ix.programId.toBase58()),
      `program ${ix.programId.toBase58()} not allowed`,
    );
    if (ix.programId.equals(PROGRAM_ID)) assert.ok(ALLOWED.includes(powIxName(ix)), powIxName(ix));
    if (ix.programId.equals(ATA_PROGRAM_ID))
      assert.deepEqual([...ix.data], [1], "ATA: CreateIdempotent only");
  }
  // S1: no account other than the payer signs.
  for (const ix of ixs)
    for (const k of ix.keys)
      if (k.isSigner) assert.ok(k.pubkey.equals(payer), `unexpected signer ${k.pubkey.toBase58()}`);
}

/** The pow_markets instruction's accounts must follow the IDL order and flags. */
function assertIdlAccounts(ix: TransactionInstruction, name: string, expected: PublicKey[]): void {
  assert.deepEqual(Buffer.from(ix.data.subarray(0, 8)), ixDiscriminator(name));
  const spec = idlAccounts(name);
  assert.equal(ix.keys.length, spec.length, `${name}: account count`);
  spec.forEach((a, i) => {
    const k = ix.keys[i]!;
    assert.equal(k.pubkey.toBase58(), expected[i]!.toBase58(), `${name}: account ${a.name}`);
    assert.equal(k.isSigner, a.signer ?? false, `${name}: ${a.name} signer flag`);
    assert.equal(k.isWritable, a.writable ?? false, `${name}: ${a.name} writable flag`);
  });
}

describe("allowlist", () => {
  it("KEEPER_INSTRUCTIONS is exactly the four keeper instructions", () => {
    assert.deepEqual([...KEEPER_INSTRUCTIONS].sort(), [...ALLOWED].sort());
  });

  it("the module exports no builder for any forbidden instruction", () => {
    const names = Object.keys(txModule).map((n) => n.toLowerCase().replaceAll("_", ""));
    for (const f of FORBIDDEN) {
      const key = f.replaceAll("_", "");
      for (const n of names)
        assert.ok(
          !n.includes(key) || (f === "dispute" && n.includes("stale")),
          `export ${n} looks like ${f}`,
        );
    }
    for (const n of names) {
      assert.ok(
        !/admin|seed|pause|withdraw|createmarket|initconfig|buy|sell|mintset|mergeset|liquidity|redeem/.test(
          n,
        ),
        n,
      );
    }
  });

  it("the module never encodes a forbidden discriminator (source scan)", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const src = readFileSync(fileURLToPath(new URL("../../src/tx.ts", import.meta.url)), "utf8");
    for (const f of FORBIDDEN)
      assert.ok(!src.includes(`"${f}"`) && !src.includes(`'${f}'`), `tx.ts mentions ${f}`);
  });
});

describe("finalize", () => {
  it("[finalize] with accounts per IDL", () => {
    const ixs = buildFinalizeIxs({ coder, payer }, market);
    assertAllowlisted(ixs);
    assert.equal(ixs.length, 1);
    assertIdlAccounts(ixs[0]!, "finalize", [market]);
  });
});

describe("void_market", () => {
  it("[void_market] with caller = keeper", () => {
    const ixs = buildVoidMarketIxs({ coder, payer }, market);
    assertAllowlisted(ixs);
    assert.equal(ixs.length, 1);
    assertIdlAccounts(ixs[0]!, "void_market", [payer, market]);
  });
});

describe("void_stale_dispute", () => {
  for (const [label, disputer] of [
    ["on-curve disputer", Keypair.generate().publicKey],
    ["off-curve (PDA) disputer", pdas.market(99n)[0]],
  ] as const) {
    it(`[CreateIdempotent(ATA of disputer, payer = keeper), void_stale_dispute] — ${label}`, () => {
      const ixs = buildVoidStaleDisputeIxs({ coder, payer }, { market, disputer, usdcMint });
      assertAllowlisted(ixs);
      assert.equal(ixs.length, 2);
      const [ata, vsd] = ixs as [TransactionInstruction, TransactionInstruction];
      const expectedAta = ataOf(disputer, usdcMint);
      assert.ok(ata.programId.equals(ATA_PROGRAM_ID));
      assert.deepEqual([...ata.data], [1]);
      assert.deepEqual(
        ata.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]),
        [
          [payer.toBase58(), true, true],
          [expectedAta.toBase58(), false, true],
          [disputer.toBase58(), false, false],
          [usdcMint.toBase58(), false, false],
          [SYSTEM_PROGRAM_ID.toBase58(), false, false],
          [TOKEN_PROGRAM_ID.toBase58(), false, false],
        ],
      );
      assertIdlAccounts(vsd, "void_stale_dispute", [
        payer,
        pdas.config()[0],
        market,
        pdas.bond(market)[0],
        expectedAta,
        TOKEN_PROGRAM_ID,
      ]);
    });
  }
});

describe("propose_resolution", () => {
  const report = new Uint8Array(175).map((_, i) => i);
  report[122] = 0; // outcome YES
  const ks = [seededKeypair(21), seededKeypair(22)];
  const signatures = ks.map((k) => ({
    publicKey: k.publicKey,
    signature: signDetached(report, k),
  }));

  it("[ed25519 (one instruction, all signatures), propose_resolution], nothing else", () => {
    const ixs = buildProposeIxs({ coder, payer }, { market, report, signatures });
    assertAllowlisted(ixs);
    assert.equal(ixs.length, 2);
    assert.ok(ixs[0]!.programId.equals(ED25519_PROGRAM_ID));
    assert.deepEqual(Buffer.from(ixs[0]!.data), refEd25519Data(signatures, report));
    assertIdlAccounts(ixs[1]!, "propose_resolution", [
      payer,
      pdas.config()[0],
      market,
      INSTRUCTIONS_SYSVAR_ID,
    ]);
    assert.deepEqual(Buffer.from(ixs[1]!.data.subarray(8)), Buffer.from(report));
  });

  it("refuses a report of the wrong length", () => {
    assert.equal(buildProposeIxs({ coder, payer }, { market, report, signatures }).length, 2); // control
    assert.throws(() =>
      buildProposeIxs({ coder, payer }, { market, report: new Uint8Array(174), signatures }),
    );
  });

  it("refuses an outcome byte of 2 (VOID) in the report", () => {
    assert.equal(buildProposeIxs({ coder, payer }, { market, report, signatures }).length, 2); // control
    const voidReport = Uint8Array.from(report);
    voidReport[122] = 2;
    assert.throws(() =>
      buildProposeIxs({ coder, payer }, { market, report: voidReport, signatures }),
    );
  });
});

describe("Compute Budget only when KEEPER_CU_PRICE_MICROLAMPORTS > 0", () => {
  const cases = [
    [
      "finalize",
      (c: number) => buildFinalizeIxs({ coder, payer, cuPriceMicroLamports: c }, market),
    ],
    [
      "void_market",
      (c: number) => buildVoidMarketIxs({ coder, payer, cuPriceMicroLamports: c }, market),
    ],
    [
      "void_stale_dispute",
      (c: number) =>
        buildVoidStaleDisputeIxs(
          { coder, payer, cuPriceMicroLamports: c },
          { market, disputer: Keypair.generate().publicKey, usdcMint },
        ),
    ],
    [
      "propose_resolution",
      (c: number) => {
        const report = new Uint8Array(175);
        const k = seededKeypair(23);
        return buildProposeIxs(
          { coder, payer, cuPriceMicroLamports: c },
          {
            market,
            report,
            signatures: [{ publicKey: k.publicKey, signature: signDetached(report, k) }],
          },
        );
      },
    ],
  ] as const;

  for (const [name, build] of cases) {
    it(`${name}: price 0 → no Compute Budget instruction`, () => {
      assert.ok(build(0).every((ix) => !ix.programId.equals(COMPUTE_BUDGET_PROGRAM_ID)));
    });
    it(`${name}: price 1500 → SetComputeUnitPrice(1500) first, nothing after the program instruction`, () => {
      const ixs = build(1_500);
      assertAllowlisted(ixs);
      const first = ixs[0]!;
      assert.ok(first.programId.equals(COMPUTE_BUDGET_PROGRAM_ID));
      assert.equal(first.data[0], 3, "SetComputeUnitPrice");
      assert.equal(Buffer.from(first.data).readBigUInt64LE(1), 1_500n);
      assert.ok(ixs[ixs.length - 1]!.programId.equals(PROGRAM_ID), "program instruction is last");
      const cbIdx = ixs
        .map((ix, i) => (ix.programId.equals(COMPUTE_BUDGET_PROGRAM_ID) ? i : -1))
        .filter((i) => i >= 0);
      const powIdx = ixs.findIndex((ix) => ix.programId.equals(PROGRAM_ID));
      assert.ok(cbIdx.every((i) => i < powIdx));
    });
  }
});
