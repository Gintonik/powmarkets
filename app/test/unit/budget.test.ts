// Every transaction the app builds carries SetComputeUnitLimit + SetComputeUnitPrice, with a price the relay accepts.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ComputeBudgetProgram, Keypair, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { APP_BUDGET, APP_CU_LIMIT, APP_CU_PRICE, withComputeBudget } from "../../src/lib/tx.ts";

const RELAY_MAX_CU_PRICE = 100_000; // services/relay/src/settings.ts
const RELAY_MAX_CU_LIMIT = 400_000; // services/relay/src/check.ts MAX_CU_LIMIT
const noop = () => SystemProgram.transfer({ fromPubkey: Keypair.generate().publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 });
const kinds = (ixs: TransactionInstruction[]) =>
  ixs.filter((i) => i.programId.equals(ComputeBudgetProgram.programId)).map((i) => i.data[0]);

describe("compute budget on every app transaction", () => {
  it("the price is small and within what the relay accepts; the limit within its cap", () => {
    assert.ok(APP_CU_PRICE > 0 && APP_CU_PRICE <= RELAY_MAX_CU_PRICE);
    assert.ok(APP_CU_LIMIT > 0 && APP_CU_LIMIT <= RELAY_MAX_CU_LIMIT);
  });
  it("adds exactly one limit (2) and one price (3), first", () => {
    const out = withComputeBudget(APP_BUDGET, [noop(), noop()]);
    assert.deepEqual(kinds(out), [2, 3]);
    assert.ok(out[0]!.programId.equals(ComputeBudgetProgram.programId) && out[1]!.programId.equals(ComputeBudgetProgram.programId));
    assert.equal(out.length, 4);
  });
  it("replaces any compute-budget instructions already there (no duplicates the relay would refuse)", () => {
    const dup = [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 999_999 }),
      noop(),
      ComputeBudgetProgram.setComputeUnitLimit({ units: 2 }),
    ];
    const out = withComputeBudget(APP_BUDGET, dup);
    assert.deepEqual(kinds(out), [2, 3]);
    assert.equal(out[1]!.data.readBigUInt64LE(1), BigInt(APP_CU_PRICE));
  });
  it("runTx and runBatch both use it", () => {
    const src = readFileSync(fileURLToPath(new URL("../../src/client/chain.ts", import.meta.url)), "utf8");
    assert.match(src, /withComputeBudget\(budget/);
    assert.match(src, /existingAtas: bal\.atas, \.\.\.budget \}/);
  });
});
