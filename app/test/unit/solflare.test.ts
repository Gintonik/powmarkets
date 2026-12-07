// Solflare (2026-12-03): after approving, a bet failed with "TypeError: n.readBigUInt64LE is not a function". The wallet
// returns the signed transaction with its own compute-budget instructions, so the post-sign check reads their numbers;
// the browser's Buffer polyfill has no BigInt readers. The check now reads plain bytes (DataView), never Buffer methods.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ComputeBudgetProgram,
  Keypair,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { VersionedMessage } from "@solana/web3.js";
import { assertOnlyBenignChanges, computeBudgetOf, signAsUser } from "../../src/lib/sign.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const USER = Keypair.fromSeed(new Uint8Array(32).fill(7));
const RELAY = Keypair.fromSeed(new Uint8Array(32).fill(9));
const PROGRAM = Keypair.fromSeed(new Uint8Array(32).fill(13)).publicKey;
const BH = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY";

const ours = () =>
  new TransactionInstruction({ programId: PROGRAM, keys: [{ pubkey: USER.publicKey, isSigner: true, isWritable: true }], data: Buffer.from([1, 2, 3]) });

function tx(ixs: TransactionInstruction[]): VersionedTransaction {
  return new VersionedTransaction(new TransactionMessage({ payerKey: RELAY.publicKey, recentBlockhash: BH, instructions: ixs }).compileToV0Message());
}

/** A wallet round trip: plain Uint8Array bytes in and out, as from Solflare's standard-wallet adapter. */
const viaWallet = (t: VersionedTransaction) => VersionedTransaction.deserialize(new Uint8Array(t.serialize()));

/** Runs `f` with Buffer's integer readers removed (the browser polyfill lacks the BigInt ones). */
function withoutBufferReaders<T>(f: () => T): T {
  const proto = Buffer.prototype as unknown as Record<string, unknown>;
  const names = ["readBigUInt64LE", "readBigInt64LE", "readUInt32LE", "readUInt16LE"];
  const saved = names.map((n) => [n, proto[n]] as const);
  for (const n of names) delete proto[n];
  try {
    return f();
  } finally {
    for (const [n, v] of saved) proto[n] = v;
  }
}

describe("Solflare: the post-sign check reads plain bytes", () => {
  const before = tx([
    ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000 }),
    ours(),
  ]);
  const beforeBytes = Uint8Array.from(before.message.serialize());
  // The wallet replaced our compute budget with its own (within the caps), the way Solflare does.
  const signed = viaWallet(
    tx([
      ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 2_000 }),
      ours(),
    ]),
  );

  it("a wallet's compute-budget change passes without Buffer's readers (no TypeError)", () => {
    withoutBufferReaders(() => assertOnlyBenignChanges(beforeBytes, signed));
  });
  it("the compute budget is read from plain bytes", () => {
    const cb = withoutBufferReaders(() => computeBudgetOf(signed));
    assert.deepEqual(cb, { limit: 300_000, price: 2_000 });
  });
  it("a price above the relay's cap is passed on (round 2: the relay refuses it and the app retries user-paid)", () => {
    const greedy = viaWallet(
      tx([ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 999_999 }), ours()]),
    );
    withoutBufferReaders(() => assertOnlyBenignChanges(beforeBytes, greedy));
  });
  it("still refuses a limit above the cap, without a crash", () => {
    const big = viaWallet(
      tx([ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_001 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }), ours()]),
    );
    assert.throws(() => withoutBufferReaders(() => assertOnlyBenignChanges(beforeBytes, big)), { name: "WalletChangedError" });
  });
  it("no Buffer integer methods left in the sign check", () => {
    const s = readFileSync(APP + "src/lib/sign.ts", "utf8");
    assert.doesNotMatch(s, /\.read(Big)?U?Int\d+(LE|BE)\(|Buffer\.from\(ix\.data\)/);
  });
});

describe("wallet profiles (shared vectors): accepted or a clear WalletChangedError, never a crash", () => {
  const file = fileURLToPath(new URL("../../../services/relay/test/fixtures/wallet-mods.json", import.meta.url));
  const j = JSON.parse(readFileSync(file, "utf8")) as {
    vectors: { name: string; before_b64: string; after_b64: string; expect: "accept" | "refuse"; app_expect?: "accept" }[];
  };
  const b64 = (x: string) => Uint8Array.from(atob(x), (c) => c.charCodeAt(0));
  it("the profiles are in the shared file", () => {
    const names = j.vectors.map((v) => v.name);
    for (const w of ["Backpack", "Solflare", "Phantom"]) assert.ok(names.some((n) => n.startsWith(`wallet profile: ${w}`)), w);
  });
  for (const v of j.vectors)
    it(`${v.name} → ${v.app_expect ?? v.expect}`, async () => {
      const before = new VersionedTransaction(VersionedMessage.deserialize(b64(v.before_b64)));
      // the "wallet" hands back plain Uint8Array bytes, as the adapter does
      const returned = () => Promise.resolve(VersionedTransaction.deserialize(new VersionedTransaction(VersionedMessage.deserialize(b64(v.after_b64))).serialize()));
      const signer = { publicKey: before.message.staticAccountKeys[1]!, signTransaction: returned };
      const proto = Buffer.prototype as unknown as Record<string, unknown>;
      const saved = ["readBigUInt64LE", "readUInt32LE"].map((n) => [n, proto[n]] as const);
      for (const [n] of saved) delete proto[n];
      try {
        if ((v.app_expect ?? v.expect) === "accept") await signAsUser(signer, before);
        else await assert.rejects(signAsUser(signer, before), { name: "WalletChangedError" });
      } finally {
        for (const [n, f] of saved) proto[n] = f;
      }
    });
});

