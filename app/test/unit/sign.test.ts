// src/lib/sign.ts — docs/webapp.md §2.3, W7: the wallet adds only its signature; any change to the message
// (in a copy or in place) → WalletChangedError, nothing is sent.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import {
  ComputeBudgetProgram,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
  Keypair,
} from "@solana/web3.js";
import { createPublicKey, verify } from "node:crypto";
import * as X from "../helpers/chain.ts";

type Sign = typeof import("../../src/lib/sign.ts");
let sg: Sign;
before(async () => {
  sg = await import("../../src/lib/sign.ts");
});

const BH = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY";
const BH2 = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const user = X.USER;

function buildUserTx(blockhash = BH, extra = false, payer = user.publicKey): VersionedTransaction {
  const ixs = [ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 })];
  if (extra) ixs.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }));
  const msg = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: blockhash,
    instructions: ixs,
  });
  return new VersionedTransaction(msg.compileToV0Message());
}

const signer = (f: (tx: VersionedTransaction) => Promise<VersionedTransaction>) => ({
  publicKey: user.publicKey,
  signTransaction: f,
});

describe("signAsUser", () => {
  it("honest wallet (signs in place) → returns the signed tx with a valid user signature", async () => {
    const t = buildUserTx();
    const out = await sg.signAsUser(
      signer(async (x) => (x.sign([user]), x)),
      t,
    );
    const bytes = out.message.serialize();
    assert.ok(Buffer.from(bytes).equals(Buffer.from(buildUserTx().message.serialize())));
    const key = createPublicKey({
      key: {
        kty: "OKP",
        crv: "Ed25519",
        x: Buffer.from(user.publicKey.toBytes()).toString("base64url"),
      },
      format: "jwk",
    });
    assert.ok(
      verify(null, bytes, key, out.signatures[0]!),
      "user signature over the exact message",
    );
  });
  it("honest wallet returning a fresh deserialized copy → accepted", async () => {
    const t = buildUserTx();
    const out = await sg.signAsUser(
      signer(async (x) => {
        const c = VersionedTransaction.deserialize(x.serialize());
        c.sign([user]);
        return c;
      }),
      t,
    );
    assert.ok(out instanceof VersionedTransaction);
  });
  it("wallet returns a different message (new blockhash) → WalletChangedError", async () => {
    await assert.rejects(
      sg.signAsUser(
        signer(async () => {
          const c = buildUserTx(BH2);
          c.sign([user]);
          return c;
        }),
        buildUserTx(),
      ),
      (e: unknown) => e instanceof sg.WalletChangedError && e instanceof Error,
    );
  });
  it("wallet adds a harmless compute-budget price (docs/relay.md 13.3 ruling 31) → accepted", async () => {
    const c = buildUserTx(BH, true);
    const out = await sg.signAsUser(
      signer(async () => {
        c.sign([user]);
        return c;
      }),
      buildUserTx(),
    );
    assert.equal(out.message.compiledInstructions.length, 2);
  });
  it("wallet adds a non-benign instruction → WalletChangedError", async () => {
    await assert.rejects(
      sg.signAsUser(
        signer(async () => {
          const msg = new TransactionMessage({
            payerKey: user.publicKey,
            recentBlockhash: BH,
            instructions: [
              ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
              SystemProgram.transfer({ fromPubkey: user.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 }),
            ],
          });
          const c = new VersionedTransaction(msg.compileToV0Message());
          c.sign([user]);
          return c;
        }),
        buildUserTx(),
      ),
      sg.WalletChangedError,
    );
  });
  it("wallet mutates the message in place → WalletChangedError (bytes are captured before signing)", async () => {
    await assert.rejects(
      sg.signAsUser(
        signer(async (x) => {
          x.message.recentBlockhash = BH2;
          x.sign([user]);
          return x;
        }),
        buildUserTx(),
      ),
      sg.WalletChangedError,
    );
  });
  it("wallet swaps in another fee payer → WalletChangedError", async () => {
    const other = Keypair.generate();
    await assert.rejects(
      sg.signAsUser(
        signer(async () => {
          const c = buildUserTx(BH, false, other.publicKey);
          c.sign([other]);
          return c;
        }),
        buildUserTx(),
      ),
      sg.WalletChangedError,
    );
  });
  it("a wallet rejection propagates unchanged (not reported as a changed tx)", async () => {
    const boom = new Error("User rejected the request.");
    await assert.rejects(
      sg.signAsUser(
        signer(async () => {
          throw boom;
        }),
        buildUserTx(),
      ),
      (e) => e === boom,
    );
  });
});
