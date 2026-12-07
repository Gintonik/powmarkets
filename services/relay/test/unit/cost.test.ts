// docs/relay.md §3 steps 10–11 pure parts:
//  maxCostLamports: the reserved maximum = fee + CU price × CU limit + rent × ATAs to create.
//  simulationOk: err == null; unitsConsumed ≤ the CU limit;
//    relay_before − relay_after ≤ fee + n_create × rent(165).
// And sign.ts: signAsFeePayer signs only at index 0, only for the relay as fee payer (§5, R1).
import "../helpers/blocking-stdout.ts"; // first: see the helper (force-exit truncation)
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair, type PublicKey, type VersionedTransaction } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";
import {
  EXTERNAL,
  MA,
  POOL_A,
  RELAY,
  RENT_165,
  USDC_MINT,
  ata,
  flow,
  userSigned,
} from "../helpers/tx.ts";
import * as check from "../../src/check.ts";
import * as sign from "../../src/sign.ts";

const FEE = 10_000;

function checked(o: { cuLimit?: number; cuPrice?: number; creates?: number } = {}) {
  const tx = userSigned(flow.buy(EXTERNAL.publicKey, MA, POOL_A, "yes", 20_000_000n), EXTERNAL);
  const creates: { ata: PublicKey; owner: PublicKey; mint: PublicKey }[] = Array.from(
    { length: o.creates ?? 0 },
    () => ({ ata: ata(EXTERNAL.publicKey, USDC_MINT), owner: EXTERNAL.publicKey, mint: USDC_MINT }),
  );
  return {
    tx,
    user: EXTERNAL.publicKey,
    ixNames: ["buy"],
    ataCreatesByRelay: creates,
    cuLimit: o.cuLimit ?? 400_000,
    cuPrice: o.cuPrice ?? 0,
  };
}

describe("maxCostLamports", () => {
  it("no priority fee, no ATA: = fee", () => {
    assert.equal(check.maxCostLamports(checked(), FEE, RENT_165, 0), FEE);
  });
  it("no priority fee, 2 ATAs to create: = fee + 2 × rent", () => {
    assert.equal(
      check.maxCostLamports(checked({ creates: 2 }), FEE, RENT_165, 2),
      FEE + 2 * RENT_165,
    );
  });
  it("§13 ruling 9: the fee from getFeeForMessage already includes the priority fee — no CU × price term", () => {
    assert.equal(
      check.maxCostLamports(
        checked({ creates: 1, cuPrice: 5_000, cuLimit: 400_000 }),
        FEE + 2_000,
        RENT_165,
        1,
      ),
      FEE + 2_000 + RENT_165,
    );
  });
});

describe("simulationOk", () => {
  const before = 5_000_000_000;
  const c = checked({ cuLimit: 300_000, creates: 1 });
  const sim = (o: { err?: unknown; units?: number; spent: number }) => ({
    err: o.err ?? null,
    unitsConsumed: o.units ?? 100_000,
    relayLamportsBefore: before,
    relayLamportsAfter: before - o.spent,
  });

  it("spent exactly fee: ok (no ATA was missing)", () => {
    assert.equal(check.simulationOk(sim({ spent: FEE }), c, FEE, RENT_165, 0), true);
  });
  it("spent fee + 1 with no ATA missing → false (rent for an existing ATA, or any other drain)", () => {
    assert.equal(check.simulationOk(sim({ spent: FEE + 1 }), c, FEE, RENT_165, 0), false);
  });
  it("spent exactly fee + 1 × rent with 1 ATA missing: ok; + 1 lamport → false", () => {
    assert.equal(check.simulationOk(sim({ spent: FEE + RENT_165 }), c, FEE, RENT_165, 1), true);
    assert.equal(
      check.simulationOk(sim({ spent: FEE + RENT_165 + 1 }), c, FEE, RENT_165, 1),
      false,
    );
  });
  it("relay pays rent for an ATA that already exists (missing 0) → false", () => {
    assert.equal(check.simulationOk(sim({ spent: FEE + RENT_165 }), c, FEE, RENT_165, 0), false);
  });
  it("relay gains or spends nothing: ok", () => {
    assert.equal(check.simulationOk(sim({ spent: 0 }), c, FEE, RENT_165, 0), true);
    assert.equal(check.simulationOk(sim({ spent: -5 }), c, FEE, RENT_165, 0), true);
  });
  it("err non-null → false (program error, InstructionError)", () => {
    assert.equal(
      check.simulationOk(
        sim({ spent: FEE, err: { InstructionError: [1, { Custom: 6005 }] } }),
        c,
        FEE,
        RENT_165,
        0,
      ),
      false,
    );
    assert.equal(
      check.simulationOk(sim({ spent: FEE, err: "AccountNotFound" }), c, FEE, RENT_165, 0),
      false,
    );
  });
  it("§13 ruling 11: unitsConsumed missing does not refuse", () => {
    const noUnits = {
      err: null,
      relayLamportsBefore: before,
      relayLamportsAfter: before - FEE,
    };
    assert.equal(check.simulationOk(noUnits, c, FEE, RENT_165, 0), true);
  });
  it("unitsConsumed = CU limit ok; CU limit + 1 → false", () => {
    assert.equal(
      check.simulationOk(sim({ spent: FEE, units: 300_000 }), c, FEE, RENT_165, 0),
      true,
    );
    assert.equal(
      check.simulationOk(sim({ spent: FEE, units: 300_001 }), c, FEE, RENT_165, 0),
      false,
    );
  });
});

describe("signAsFeePayer (sign.ts, the only module that touches the key)", () => {
  function fresh(): VersionedTransaction {
    return userSigned(flow.buy(EXTERNAL.publicKey, MA, POOL_A, "yes", 20_000_000n), EXTERNAL);
  }

  it("fills signature 0 with a valid relay signature over the unchanged message; signature 1 untouched", () => {
    const tx = fresh();
    const msg = Buffer.from(tx.message.serialize());
    const userSig = Buffer.from(tx.signatures[1]!);
    const out = sign.signAsFeePayer(tx, RELAY);
    assert.deepEqual(Buffer.from(out.message.serialize()), msg);
    assert.ok(ed25519.verify(out.signatures[0]!, msg, RELAY.publicKey.toBytes()));
    assert.deepEqual(Buffer.from(out.signatures[1]!), userSig);
    assert.equal(out.signatures.length, 2);
  });

  it("refuses (throws) when the relay is not the fee payer at index 0", () => {
    const tx = userSigned(flow.buy(EXTERNAL.publicKey, MA, POOL_A, "yes", 20_000_000n), EXTERNAL, {
      payer: EXTERNAL.publicKey,
    });
    assert.equal(typeof sign.signAsFeePayer, "function");
    assert.throws(() => sign.signAsFeePayer(tx, RELAY));
  });

  it("refuses (throws) with a different relay keypair than the fee payer", () => {
    assert.equal(typeof sign.signAsFeePayer, "function");
    assert.throws(() => sign.signAsFeePayer(fresh(), Keypair.generate()));
  });
});
