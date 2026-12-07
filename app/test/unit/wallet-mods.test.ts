// Docs/relay.md section 13.3, rulings 29 to 33: the app accepts only benign wallet additions (ComputeBudget within
// the caps, Lighthouse asserts that read accounts), refuses anything else, and shows a landed bet at once.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  CB_LIMIT_MAX,
  CB_PRICE_MAX,
  LIGHTHOUSE,
  LIGHTHOUSE_ASSERT_DISCRIMINATORS,
  MAX_LIGHTHOUSE_IXS,
  WalletChangedError,
  assertOnlyBenignChanges,
  feeNotice,
  signAsUser,
} from "../../src/lib/sign.ts";
import { applyExpected, expectHolding, placedSummary, pruneExpected, type Expectation } from "../../src/lib/expected.ts";

const USER = Keypair.fromSeed(new Uint8Array(32).fill(7));
const RELAY = Keypair.fromSeed(new Uint8Array(32).fill(9));
const OTHER = Keypair.fromSeed(new Uint8Array(32).fill(11));
const PROGRAM = Keypair.fromSeed(new Uint8Array(32).fill(13)).publicKey;
const ACCT = Keypair.fromSeed(new Uint8Array(32).fill(15)).publicKey;
const BH = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY";
const BH2 = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

const appIx = (n = 1) =>
  new TransactionInstruction({
    programId: PROGRAM,
    keys: [
      { pubkey: USER.publicKey, isSigner: true, isWritable: false },
      { pubkey: ACCT, isSigner: false, isWritable: true },
    ],
    data: Buffer.from([9, n]),
  });
const limit = (u: number) => ComputeBudgetProgram.setComputeUnitLimit({ units: u });
const price = (p: number) => ComputeBudgetProgram.setComputeUnitPrice({ microLamports: p });
const lh = (disc: number, keys: { pubkey: PublicKey; isSigner?: boolean; isWritable?: boolean }[] = [{ pubkey: ACCT }]) =>
  new TransactionInstruction({
    programId: LIGHTHOUSE,
    keys: keys.map((k) => ({ pubkey: k.pubkey, isSigner: k.isSigner ?? false, isWritable: k.isWritable ?? false })),
    data: Buffer.from([disc, 1, 2, 3]),
  });

function tx(ixs: TransactionInstruction[], o: { payer?: PublicKey; bh?: string } = {}): VersionedTransaction {
  return new VersionedTransaction(
    new TransactionMessage({ payerKey: o.payer ?? RELAY.publicKey, recentBlockhash: o.bh ?? BH, instructions: ixs }).compileToV0Message(),
  );
}
const built = () => tx([limit(200_000), price(1_000), appIx(1), appIx(2)]);

/** A wallet that returns the app's transaction rebuilt with these instructions, signed by the user. */
async function through(walletIxs: TransactionInstruction[], o: { payer?: PublicKey; bh?: string } = {}, app = built()) {
  return signAsUser(
    {
      publicKey: USER.publicKey,
      signTransaction: async () => {
        const t = tx(walletIxs, o);
        t.sign([USER]);
        return t;
      },
    },
    app,
  );
}
const ok = (ixs: TransactionInstruction[]) => through(ixs);
const refused = (ixs: TransactionInstruction[], o: { payer?: PublicKey; bh?: string } = {}) =>
  assert.rejects(through(ixs, o), WalletChangedError);

describe("ruling 31: benign wallet changes are accepted", () => {
  it("an unchanged transaction", async () => {
    await ok([limit(200_000), price(1_000), appIx(1), appIx(2)]);
  });
  it("the wallet replaces our compute-budget values within the caps", async () => {
    await ok([limit(CB_LIMIT_MAX), price(CB_PRICE_MAX), appIx(1), appIx(2)]);
    await ok([price(5), limit(1), appIx(1), appIx(2)]);
  });
  it("the wallet adds its own compute budget when we had none", async () => {
    await through([limit(300_000), price(100), appIx(1)], {}, tx([appIx(1)]));
  });
  it("the wallet drops our compute-budget instructions", async () => {
    await ok([appIx(1), appIx(2)]);
  });
  it("Lighthouse assert instructions before, between and after ours (read-only, non-signer accounts)", async () => {
    await ok([limit(200_000), price(1_000), lh(2), appIx(1), lh(5, [{ pubkey: ACCT }, { pubkey: RELAY.publicKey }]), appIx(2), lh(15, [])]);
  });
  it("an assert that names the user (a signer in our instructions) is accepted", async () => {
    await ok([limit(200_000), price(1_000), lh(6, [{ pubkey: USER.publicKey }, { pubkey: OTHER.publicKey }]), appIx(1), appIx(2)]);
  });
  it("every assert discriminator is accepted", async () => {
    for (const d of LIGHTHOUSE_ASSERT_DISCRIMINATORS) await ok([limit(200_000), price(1_000), lh(d), appIx(1), appIx(2)]);
  });
  it("up to the Lighthouse cap", async () => {
    const many = Array.from({ length: MAX_LIGHTHOUSE_IXS }, () => lh(2));
    await ok([limit(200_000), price(1_000), ...many, appIx(1), appIx(2)]);
  });
});

describe("ruling 31: everything else is a changed transaction", () => {
  it("another fee payer or blockhash", async () => {
    await refused([limit(200_000), price(1_000), appIx(1), appIx(2)], { payer: OTHER.publicKey });
    await refused([limit(200_000), price(1_000), appIx(1), appIx(2)], { bh: BH2 });
  });
  it("a compute limit above the cap", async () => {
    await refused([limit(CB_LIMIT_MAX + 1), price(1_000), appIx(1), appIx(2)]);
  });
  it("two limits or two prices", async () => {
    await refused([limit(200_000), limit(100_000), price(1_000), appIx(1), appIx(2)]);
    await refused([limit(200_000), price(1_000), price(10), appIx(1), appIx(2)]);
  });
  it("RequestHeapFrame and SetLoadedAccountsDataSizeLimit", async () => {
    const cb = (data: number[]) => new TransactionInstruction({ programId: ComputeBudgetProgram.programId, keys: [], data: Buffer.from(data) });
    await refused([limit(200_000), price(1_000), cb([1, 0, 0, 4, 0]), appIx(1), appIx(2)]);
    await refused([limit(200_000), price(1_000), cb([4, 0, 0, 4, 0]), appIx(1), appIx(2)]);
  });
  it("Lighthouse MemoryWrite, MemoryClose and unknown instructions", async () => {
    for (const d of [0, 1, 16, 17, 18, 99, 255]) await refused([limit(200_000), price(1_000), lh(d), appIx(1), appIx(2)]);
  });
  it("a Lighthouse assert that names a writable or signer account", async () => {
    // An account only the wallet's own instruction names must stay read-only and non-signer. (Accounts our own
    // instructions already use keep their flags: a compiled message cannot say which instruction set them.)
    await refused([limit(200_000), price(1_000), lh(2, [{ pubkey: OTHER.publicKey, isWritable: true }]), appIx(1), appIx(2)]);
    await refused([limit(200_000), price(1_000), lh(2, [{ pubkey: OTHER.publicKey, isSigner: true }]), appIx(1), appIx(2)]);
  });
  it("a flag flip on an account we already had (fee payer and user included) is refused", async () => {
    // Our message has two signers: the relay (writable) and the user (read-only). Moving the read-only boundary of the
    // signers makes the user writable without any instruction naming it: the compiled flags changed.
    const wallet = async () => {
      const t = tx([limit(200_000), price(1_000), appIx(1), appIx(2)]);
      t.message.header.numReadonlySignedAccounts = 0;
      t.sign([USER]);
      return t;
    };
    await assert.rejects(signAsUser({ publicKey: USER.publicKey, signTransaction: wallet }, built()), WalletChangedError);
    // And the other way: the relay (fee payer) made read-only.
    const wallet2 = async () => {
      const t = tx([limit(200_000), price(1_000), appIx(1), appIx(2)]);
      t.message.header.numReadonlySignedAccounts = 2;
      t.sign([USER]);
      return t;
    };
    await assert.rejects(signAsUser({ publicKey: USER.publicKey, signTransaction: wallet2 }, built()), WalletChangedError);
  });
  it("too many Lighthouse instructions", async () => {
    const many = Array.from({ length: MAX_LIGHTHOUSE_IXS + 1 }, () => lh(2));
    await refused([limit(200_000), price(1_000), ...many, appIx(1), appIx(2)]);
  });
  it("any other extra instruction", async () => {
    const t = SystemProgram.transfer({ fromPubkey: USER.publicKey, toPubkey: OTHER.publicKey, lamports: 1 });
    await refused([limit(200_000), price(1_000), appIx(1), t, appIx(2)]);
  });
  it("one of our instructions missing, reordered or edited", async () => {
    await refused([limit(200_000), price(1_000), appIx(1)]);
    await refused([limit(200_000), price(1_000), appIx(2), appIx(1)]);
    await refused([limit(200_000), price(1_000), appIx(1), appIx(3)]);
    const flipped = new TransactionInstruction({
      programId: PROGRAM,
      keys: [
        { pubkey: USER.publicKey, isSigner: true, isWritable: false },
        { pubkey: OTHER.publicKey, isSigner: false, isWritable: true },
      ],
      data: Buffer.from([9, 2]),
    });
    await refused([limit(200_000), price(1_000), appIx(1), flipped]);
  });
  it("an in-place edit of the message (captured before the wallet sees it)", async () => {
    await assert.rejects(
      signAsUser(
        {
          publicKey: USER.publicKey,
          signTransaction: async (x) => {
            x.message.recentBlockhash = BH2;
            x.sign([USER]);
            return x;
          },
        },
        built(),
      ),
      WalletChangedError,
    );
  });
  it("a wallet rejection is not a changed transaction", async () => {
    const boom = new Error("User rejected the request.");
    await assert.rejects(
      signAsUser({ publicKey: USER.publicKey, signTransaction: async () => Promise.reject(boom) }, built()),
      (e) => e === boom,
    );
  });
});

describe("the price is the relay's to refuse (Solflare, 2026-12-03); the limit cap stays", () => {
  const bytes = () => Uint8Array.from(built().message.serialize());
  const after = (p: number, payer = RELAY.publicKey) => tx([limit(200_000), price(p), appIx(1), appIx(2)], { payer });
  it("a wallet price above the relay's cap is passed on (the relay answers cu_price_too_high, runTx retries user-paid)", async () => {
    assertOnlyBenignChanges(bytes(), after(2_001), { maxPrice: 2_000, maxLimit: CB_LIMIT_MAX });
    await ok([limit(200_000), price(CB_PRICE_MAX + 1), appIx(1), appIx(2)]);
    await ok([limit(300_000), price(1_000_000), appIx(1), appIx(2)]);
  });
  it("a lower limit cap is honoured", () => {
    assert.throws(() => assertOnlyBenignChanges(bytes(), after(1_001), { maxPrice: 2_000, maxLimit: 100_000 }), WalletChangedError);
  });
  it("with the user as fee payer any price is accepted, but the limit cap stays", async () => {
    const own = () => tx([limit(200_000), price(1_000), appIx(1), appIx(2)], { payer: USER.publicKey });
    const send = (ixs: TransactionInstruction[]) =>
      signAsUser(
        {
          publicKey: USER.publicKey,
          signTransaction: async () => {
            const t = tx(ixs, { payer: USER.publicKey });
            t.sign([USER]);
            return t;
          },
        },
        own(),
      );
    await send([limit(200_000), price(50_000), appIx(1), appIx(2)]);
    await assert.rejects(send([limit(CB_LIMIT_MAX + 1), price(1), appIx(1), appIx(2)]), WalletChangedError);
  });
});

describe("ruling 32: the wallet set a higher network fee", () => {
  it("no notice without a compute price", async () => {
    assert.equal(feeNotice(tx([appIx(1)])), null);
  });
  it("plain words with a small amount in SOL when we have no SOL price", async () => {
    const signed = await through([limit(400_000), price(4_000), appIx(1), appIx(2)]);
    const n = feeNotice(signed);
    assert.ok(n && n.startsWith("Your wallet set a higher network fee, so you pay this one yourself ("), String(n));
    assert.match(n, /a small network fee, \u2248 [0-9.]+ SOL\)\.$/);
  });
  it("dollars only when a price is given", async () => {
    const signed = await through([limit(400_000), price(4_000), appIx(1), appIx(2)]);
    assert.match(feeNotice(signed, 150) ?? "", /\(about \$0\.\d{4}\)\.$/);
  });
});

describe("ruling 33: a landed bet is visible at once", () => {
  const NOW = 1_000_000;
  const e = (o: Partial<Expectation> = {}): Expectation => ({ side: "yes", amount: 5_000_000n, kind: "min", until: NOW + 60_000, ...o });
  it("the position card shows the expected shares until the chain read catches up", () => {
    const store = new Map<string, Expectation[]>();
    expectHolding(store, "M", e());
    assert.deepEqual(applyExpected(store, "M", { yes: 0n, no: 0n, lp: 0n }, NOW), { yes: 5_000_000n, no: 0n, lp: 0n });
    assert.deepEqual(applyExpected(store, "M", { yes: 5_000_000n, no: 0n, lp: 0n }, NOW).yes, 5_000_000n);
    assert.deepEqual(applyExpected(store, "M", { yes: 7_000_000n, no: 0n, lp: 0n }, NOW).yes, 7_000_000n);
  });
  it("it expires and never touches other markets or the other side", () => {
    const store = new Map<string, Expectation[]>();
    expectHolding(store, "M", e());
    assert.equal(applyExpected(store, "M", { yes: 0n, no: 0n, lp: 0n }, NOW + 60_001).yes, 0n);
    assert.equal(applyExpected(store, "X", { yes: 0n, no: 0n, lp: 0n }, NOW).yes, 0n);
    assert.equal(applyExpected(store, "M", { yes: 0n, no: 3n, lp: 0n }, NOW).no, 3n);
  });
  it("a sale lowers the shown shares until the chain read catches up", () => {
    const store = new Map<string, Expectation[]>();
    expectHolding(store, "M", e({ kind: "max", amount: 2_000_000n }));
    assert.equal(applyExpected(store, "M", { yes: 9_000_000n, no: 0n, lp: 0n }, NOW).yes, 2_000_000n);
    assert.equal(applyExpected(store, "M", { yes: 1_000_000n, no: 0n, lp: 0n }, NOW).yes, 1_000_000n);
  });
  it("expired entries are pruned", () => {
    const store = new Map<string, Expectation[]>();
    expectHolding(store, "M", e());
    expectHolding(store, "N", e({ until: NOW - 1 }));
    pruneExpected(store, NOW);
    assert.deepEqual([...store.keys()], ["M"]);
  });
  it("the sheet says Bet placed with the shares and the payout", () => {
    const s = placedSummary({ word: "YES", shares: "5.2 shares", payout: "$5.20" });
    assert.equal(s.title, "Bet placed");
    assert.deepEqual(s.lines, ["You got about 5.2 shares of YES", "Pays $5.20 if YES"]);
  });
});

describe("shared relay vectors (services/relay/test/fixtures/wallet-mods.json)", () => {
  const file = fileURLToPath(new URL("../../../services/relay/test/fixtures/wallet-mods.json", import.meta.url));
  it("the vector file is present", () => assert.ok(existsSync(file), file));
  const j = existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as {
        vectors: { name: string; before_b64: string; after_b64: string; expect: "accept" | "refuse"; app_expect?: "accept" }[];
      })
    : { vectors: [] };
  for (const v of j.vectors)
    it(`${v.app_expect ?? v.expect}: ${v.name}`, () => {
      const before = Uint8Array.from(Buffer.from(v.before_b64, "base64"));
      const after = new VersionedTransaction(VersionedMessage.deserialize(Uint8Array.from(Buffer.from(v.after_b64, "base64"))));
      if ((v.app_expect ?? v.expect) === "accept") assertOnlyBenignChanges(before, after);
      else assert.throws(() => assertOnlyBenignChanges(before, after), WalletChangedError);
    });
});

describe("a refusal says what changed (Details line only)", () => {
  const reasonOf = async (ixs: TransactionInstruction[], o: { payer?: PublicKey; bh?: string } = {}) => {
    try {
      await through(ixs, o);
    } catch (e) {
      assert.ok(e instanceof WalletChangedError);
      assert.equal(e.message, "This wallet changed the transaction; nothing was sent.");
      return e.reason;
    }
    throw new Error("expected a refusal");
  };
  it("names the blockhash, the signers, a compute limit, an added program and our own instructions", async () => {
    assert.equal(await reasonOf([limit(200_000), price(1_000), appIx(1), appIx(2)], { bh: BH2 }), "blockhash");
    assert.equal(await reasonOf([limit(200_000), price(1_000), appIx(1), appIx(2)], { payer: OTHER.publicKey }), "fee payer or signers");
    assert.match(await reasonOf([limit(CB_LIMIT_MAX + 1), appIx(1), appIx(2)]), /^ix 0: compute limit 1400001 > 1400000$/);
    assert.match(await reasonOf([limit(200_000), limit(1), appIx(1), appIx(2)]), /second compute limit/);
    assert.match(await reasonOf([limit(200_000), lh(0), appIx(1), appIx(2)]), /^ix 1: Lighthouse kind 0$/);
    const memo = new TransactionInstruction({ programId: OTHER.publicKey, keys: [], data: Buffer.from("hi") });
    assert.equal(await reasonOf([appIx(1), memo, appIx(2)]), `added program ${OTHER.publicKey.toBase58().slice(0, 4)}…`);
    const t = SystemProgram.transfer({ fromPubkey: USER.publicKey, toPubkey: OTHER.publicKey, lamports: 1 });
    assert.match(await reasonOf([appIx(1), t, appIx(2)]), /^account flags /);
    assert.equal(await reasonOf([appIx(1)]), "our instructions 2 -> 1");
    assert.equal(await reasonOf([appIx(2), appIx(1)]), "our instruction 0 differs");
  });
  it("the Details line carries the reason", async () => {
    const { errorDetail } = await import("../../src/lib/error-detail.ts");
    assert.equal(errorDetail(new WalletChangedError("blockhash")), "WalletChangedError: This wallet changed the transaction; nothing was sent. · blockhash");
  });
});
