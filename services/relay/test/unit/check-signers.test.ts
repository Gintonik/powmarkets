// docs/relay.md §3 steps 4 and 5 through `checkStatic` (pure):
//  4. exactly 2 required signatures; staticAccountKeys[0] = relay (writable signer); [1] = user U ≠
//     relay; U on the ed25519 curve and not a role key → else 400 invalid_transaction "signers".
//  5. signature 0 is 64 zero bytes; signature 1 verifies over message.serialize() by U → else 400
//     invalid_transaction "signature".
// Plus the order of steps 4 → 5 → 6 → 7 (first failure answers).
import "../helpers/blocking-stdout.ts"; // first: see the helper (force-exit truncation)
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair, SystemProgram, VersionedTransaction, type PublicKey } from "@solana/web3.js";
import {
  ADMIN,
  EMBEDDED,
  EXTERNAL,
  FAUCET_WALLET,
  KEEPER,
  MA,
  MINT_AUTHORITY,
  ORACLE1,
  ORACLE2,
  OTHER,
  POOL_A,
  RELAY,
  USDC_MINT,
  ataCreate,
  checkContext,
  cu,
  flow,
  ix,
  isRefusal,
  resign,
  signDetached,
  signEmbedded,
  unsigned,
  userSigned,
  type Version,
} from "../helpers/tx.ts";
import { pdas } from "../../../common/test/helpers/program.ts";
import * as check from "../../src/check.ts";

async function refused(tx: VersionedTransaction, error: string, reason?: string) {
  const r = check.checkStatic(tx, await checkContext());
  assert.ok(isRefusal(r), `expected ${error}/${reason ?? "*"}, got a pass`);
  assert.equal(r.status, 400, JSON.stringify(r));
  assert.equal(r.error, error, JSON.stringify(r));
  if (reason !== undefined) assert.equal(r.reason, reason, JSON.stringify(r));
}

async function passes(tx: VersionedTransaction) {
  const r = check.checkStatic(tx, await checkContext());
  assert.ok(!isRefusal(r), `expected a pass, got ${JSON.stringify(r)}`);
  return r;
}

const buyIxs = (u: PublicKey, amount = 20_000_000n) => flow.buy(u, MA, POOL_A, "yes", amount);

for (const version of ["legacy", 0] as Version[]) {
  describe(`step 4 (signers), ${version === 0 ? "v0" : "legacy"}`, () => {
    it("pass: relay at 0 (fee payer), user at 1, 2 signatures", async () => {
      const c = await passes(userSigned(buyIxs(EXTERNAL.publicKey), EXTERNAL, { version }));
      assert.ok(c.user.equals(EXTERNAL.publicKey));
    });

    it("wrong fee payer index: user is fee payer (index 0), relay at index 1 → signers", async () => {
      const ixs = buyIxs(EXTERNAL.publicKey);
      ixs.unshift(cu.limit(300_000));
      // put the relay into the message as a second signer
      ixs[0]!.keys.push({ pubkey: RELAY.publicKey, isSigner: true, isWritable: true });
      const tx = unsigned(ixs, { payer: EXTERNAL.publicKey, version });
      assert.ok(tx.message.staticAccountKeys[1]!.equals(RELAY.publicKey));
      signEmbedded(tx, EXTERNAL);
      await refused(tx, "invalid_transaction", "signers");
    });

    it("relay not in the transaction at all (user pays) → signers", async () => {
      const tx = userSigned(buyIxs(EXTERNAL.publicKey), EXTERNAL, {
        payer: EXTERNAL.publicKey,
        version,
      });
      await refused(tx, "invalid_transaction", "signers");
    });

    it("only 1 required signature (relay alone; no user signer) → signers", async () => {
      const tx = unsigned([cu.limit(200_000)], { version });
      assert.equal(tx.message.header.numRequiredSignatures, 1);
      await refused(tx, "invalid_transaction", "signers");
    });

    it("3 required signatures (an extra signer) → signers", async () => {
      const extra = Keypair.generate();
      const ixs = buyIxs(EXTERNAL.publicKey);
      ixs.push(ix.mergeSet(EXTERNAL.publicKey, MA, 1n));
      ixs[ixs.length - 1]!.keys.push({
        pubkey: extra.publicKey,
        isSigner: true,
        isWritable: false,
      });
      const tx = unsigned(ixs, { version });
      assert.equal(tx.message.header.numRequiredSignatures, 3);
      tx.sign([EXTERNAL, extra]);
      await refused(tx, "invalid_transaction", "signers");
    });

    it("relay key readonly (numReadonlySignedAccounts = 2) → signers", async () => {
      const tx = unsigned(buyIxs(EXTERNAL.publicKey), { version });
      (tx.message.header as { numReadonlySignedAccounts: number }).numReadonlySignedAccounts = 2;
      await refused(resign(tx, EXTERNAL), "invalid_transaction", "signers");
    });

    it("user = relay (both signer slots are the relay key) → signers", async () => {
      const tx = unsigned(buyIxs(EXTERNAL.publicKey), { version });
      tx.message.staticAccountKeys[1] = RELAY.publicKey;
      await refused(tx, "invalid_transaction", "signers");
    });

    it("user off the ed25519 curve (a PDA) → signers", async () => {
      const pda = pdas.market(1n)[0];
      const tx = unsigned(buyIxs(EXTERNAL.publicKey), { version });
      tx.message.staticAccountKeys[1] = pda;
      await refused(tx, "invalid_transaction", "signers");
    });

    for (const [name, kp] of [
      ["admin", ADMIN],
      ["powusdMintAuthority", MINT_AUTHORITY],
      ["faucetWallet", FAUCET_WALLET],
      ["keeper", KEEPER],
      ["oracle signer 1", ORACLE1],
      ["oracle signer 2", ORACLE2],
    ] as const) {
      it(`user is a role key (${name}), validly signed → signers`, async () => {
        await refused(
          userSigned(buyIxs(kp.publicKey), kp, { version }),
          "invalid_transaction",
          "signers",
        );
      });
    }
  });

  describe(`step 5 (signatures), ${version === 0 ? "v0" : "legacy"}`, () => {
    it("pass: embedded-style (signMessage + addSignature) and external-style (sign)", async () => {
      await passes(
        userSigned(buyIxs(EMBEDDED.publicKey), EMBEDDED, { version, signer: "embedded" }),
      );
      await passes(
        userSigned(buyIxs(EXTERNAL.publicKey), EXTERNAL, { version, signer: "external" }),
      );
    });

    it("user signature missing (64 zero bytes) → signature", async () => {
      await refused(
        unsigned(buyIxs(EXTERNAL.publicKey), { version }),
        "invalid_transaction",
        "signature",
      );
    });

    it("user signature over a message with one changed byte → signature", async () => {
      const tx = unsigned(buyIxs(EXTERNAL.publicKey), { version });
      const msg = Buffer.from(tx.message.serialize());
      msg.writeUInt8(msg.readUInt8(msg.length - 1) ^ 0x01, msg.length - 1);
      tx.addSignature(EXTERNAL.publicKey, signDetached(msg, EXTERNAL));
      await refused(tx, "invalid_transaction", "signature");
    });

    it("message changed after the user signed (wallet or attacker edits amount) → signature", async () => {
      const tx = userSigned(buyIxs(EXTERNAL.publicKey, 20_000_000n), EXTERNAL, { version });
      const other = unsigned(buyIxs(EXTERNAL.publicKey, 20_000_001n), { version });
      const forged = new VersionedTransaction(other.message, tx.signatures);
      await refused(forged, "invalid_transaction", "signature");
    });

    it("signature by another key in the user slot → signature", async () => {
      const tx = unsigned(buyIxs(EXTERNAL.publicKey), { version });
      tx.signatures[1] = signDetached(tx.message.serialize(), OTHER);
      await refused(tx, "invalid_transaction", "signature");
    });

    it("random 64 bytes in the user slot → signature", async () => {
      const tx = unsigned(buyIxs(EXTERNAL.publicKey), { version });
      tx.signatures[1] = Uint8Array.from({ length: 64 }, (_, i) => (i * 37 + 11) & 0xff);
      await refused(tx, "invalid_transaction", "signature");
    });

    it("relay slot pre-filled with random bytes → signature", async () => {
      const tx = userSigned(buyIxs(EXTERNAL.publicKey), EXTERNAL, { version });
      tx.signatures[0] = new Uint8Array(64).fill(1);
      await refused(tx, "invalid_transaction", "signature");
    });

    it("relay slot pre-filled with a VALID relay signature → signature (never accept a pre-signed tx)", async () => {
      const tx = userSigned(buyIxs(EXTERNAL.publicKey), EXTERNAL, { version });
      tx.signatures[0] = signDetached(tx.message.serialize(), RELAY);
      await refused(tx, "invalid_transaction", "signature");
    });

    it("relay slot with one non-zero byte → signature", async () => {
      const tx = userSigned(buyIxs(EXTERNAL.publicKey), EXTERNAL, { version });
      const s = new Uint8Array(64);
      s[63] = 1;
      tx.signatures[0] = s;
      await refused(tx, "invalid_transaction", "signature");
    });
  });
}

describe("order of steps 4 → 5 → 6 → 7 (first failure answers)", () => {
  it("bad signers and bad signature → signers (4 before 5)", async () => {
    const tx = unsigned(buyIxs(ADMIN.publicKey));
    await refused(tx, "invalid_transaction", "signers");
  });

  it("bad signature and a forbidden instruction → signature (5 before 6)", async () => {
    const ixs = buyIxs(EXTERNAL.publicKey);
    ixs.push(
      SystemProgram.transfer({
        fromPubkey: EXTERNAL.publicKey,
        toPubkey: OTHER.publicKey,
        lamports: 1,
      }),
    );
    await refused(unsigned(ixs), "invalid_transaction", "signature");
  });

  it("forbidden instruction and relay in a non-payer slot → not_allowed from step 6 (reason is not payer_use)", async () => {
    const ixs = buyIxs(EXTERNAL.publicKey);
    ixs.push(
      SystemProgram.transfer({
        fromPubkey: RELAY.publicKey,
        toPubkey: OTHER.publicKey,
        lamports: 1,
      }),
    );
    const r = check.checkStatic(userSigned(ixs, EXTERNAL), await checkContext());
    assert.ok(isRefusal(r));
    assert.equal(r.error, "not_allowed");
    assert.notEqual(r.reason, "payer_use");
  });

  it("an ATA create paid by the user (not the relay) also passes step 4 (user writable is fine)", async () => {
    const ixs = [
      ataCreate(EXTERNAL.publicKey, EXTERNAL.publicKey, USDC_MINT),
      ix.mergeSet(EXTERNAL.publicKey, MA, 5n),
    ];
    await passes(userSigned(ixs, EXTERNAL));
  });
});
