// Otta wallet (2026-12-06), as general rules for every Wallet Standard wallet:
// 1) betting showed "This site is requesting a Mainnet transaction, but your wallet is set to Devnet" with Approve
//    off: the wallet adapter calls solana:signTransaction with no chain, and Otta reads that as mainnet;
// 2) "Save picture" did nothing visible: the message signature never came back and nothing said so.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Keypair, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";
import { chainOf, fromStandard, isStdWallet, standardSigner, withWalletTimeout, type StdAccount, chainRefusal } from "../../src/lib/standard-sign.ts";
import { walletErrorText } from "../../src/lib/wallet-errors.ts";
import { config } from "../../src/generated/config.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (f: string) => readFileSync(APP + f, "utf8");
const USER = Keypair.fromSeed(new Uint8Array(32).fill(3));
const RELAY = Keypair.fromSeed(new Uint8Array(32).fill(5));
const CHAIN = chainOf(config.cluster);

function tx(): VersionedTransaction {
  const ix = new TransactionInstruction({
    programId: Keypair.fromSeed(new Uint8Array(32).fill(8)).publicKey,
    keys: [{ pubkey: USER.publicKey, isSigner: true, isWritable: true }],
    data: Buffer.from([1]),
  });
  return new VersionedTransaction(
    new TransactionMessage({ payerKey: RELAY.publicKey, recentBlockhash: "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY", instructions: [ix] }).compileToV0Message(),
  );
}

/** An Otta-like standard wallet: a missing chain means mainnet, and it refuses mainnet while set to devnet. */
function otta(over: { chains?: string[]; signMessage?: (m: Uint8Array) => Promise<unknown[]> } = {}) {
  const seen: { chain?: unknown }[] = [];
  const account: StdAccount = {
    address: USER.publicKey.toBase58(),
    chains: over.chains ?? ["solana:mainnet", "solana:devnet"],
    features: ["solana:signTransaction", "solana:signMessage"],
  };
  const wallet = {
    name: "Otta",
    accounts: [account],
    features: {
      "solana:signTransaction": {
        signTransaction: async (...inputs: { transaction: Uint8Array; chain?: string }[]) => {
          seen.push(...inputs);
          return inputs.map((i) => {
            if ((i.chain ?? "solana:mainnet") !== "solana:devnet")
              throw new Error("This site is requesting a Mainnet transaction, but your wallet is set to Devnet");
            const t = VersionedTransaction.deserialize(i.transaction);
            t.sign([USER]);
            return { signedTransaction: t.serialize() };
          });
        },
      },
      "solana:signMessage": {
        signMessage:
          over.signMessage ??
          (async (i: { message: Uint8Array }) => [{ signedMessage: i.message, signature: ed25519.sign(i.message, USER.secretKey.slice(0, 32)) }]),
      },
    },
  };
  return { wallet, seen };
}

describe("standard wallets always sign with the chain named", () => {
  it("the app's chain is solana:devnet", () => {
    assert.equal(CHAIN, "solana:devnet");
  });
  it("an Otta-like wallet signs a bet: the call names solana:devnet, and the signed transaction comes back", async () => {
    const { wallet, seen } = otta();
    const w = fromStandard(wallet, USER.publicKey.toBase58(), CHAIN);
    const signed = await w.signTransaction(tx());
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.chain, "solana:devnet");
    assert.ok(signed.signatures.some((s) => s.some((b) => b !== 0)), "the user's signature is in");
  });
  it("the same wallet without the chain (what the adapter sends) refuses: the bug, reproduced", async () => {
    const { wallet } = otta();
    const f = wallet.features["solana:signTransaction"];
    await assert.rejects(f.signTransaction({ transaction: tx().serialize() }), /Mainnet transaction/);
  });
  it("an account that lists only mainnet is never refused up front: the wallet decides, and this one signs Devnet", async () => {
    const { wallet, seen } = otta({ chains: ["solana:mainnet"] });
    const signed = await fromStandard(wallet, USER.publicKey.toBase58(), CHAIN).signTransaction(tx());
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.chain, "solana:devnet");
    assert.ok(signed.signatures.some((s) => s.some((b) => b !== 0)));
  });
  it("a wallet set to mainnet that refuses over the network: the plain switch-to-Devnet words", async () => {
    const { wallet, seen } = otta({ chains: ["solana:mainnet"] });
    wallet.features["solana:signTransaction"].signTransaction = async (...inputs: { transaction: Uint8Array; chain?: string }[]) => {
      seen.push(...inputs);
      throw new Error("This site is requesting a Devnet transaction, but your wallet is set to Mainnet");
    };
    const e = await fromStandard(wallet, USER.publicKey.toBase58(), CHAIN).signTransaction(tx()).catch((x: unknown) => x);
    assert.equal(seen.length, 1, "the wallet was asked");
    assert.equal((e as Error).name, "WalletChainError");
    assert.match(walletErrorText(e), /isn't on Solana Devnet\. Switch it to Devnet/);
  });
  it("a cancel on an account that doesn't list Devnet is still a cancel", async () => {
    const { wallet } = otta({ chains: ["solana:mainnet"] });
    wallet.features["solana:signTransaction"].signTransaction = () => Promise.reject(new Error("User rejected the request"));
    const e = await fromStandard(wallet, USER.publicKey.toBase58(), CHAIN).signTransaction(tx()).catch((x: unknown) => x);
    assert.equal((e as Error).name, "WalletSignTransactionError");
    assert.equal(walletErrorText(e), "You cancelled the signature. Nothing was sent.");
  });
  it("chainRefusal: network words, or an unlisted chain and not a cancel", () => {
    assert.equal(chainRefusal("Wrong network", [], CHAIN), true);
    assert.equal(chainRefusal("requesting a Mainnet transaction", ["solana:devnet"], CHAIN), true);
    assert.equal(chainRefusal("Something went wrong", ["solana:mainnet"], CHAIN), true);
    assert.equal(chainRefusal("Something went wrong", ["solana:mainnet", "solana:devnet"], CHAIN), false);
    assert.equal(chainRefusal("Something went wrong", [], CHAIN), false);
    assert.equal(chainRefusal("User rejected the request", ["solana:mainnet"], CHAIN), false);
    assert.equal(chainRefusal("Network request failed", ["solana:devnet"], CHAIN), false);
    assert.equal(chainRefusal("User rejected the Devnet transaction", ["solana:devnet"], CHAIN), false);
  });
  it("a wallet's refusal keeps the adapter's error names, so the usual words show", async () => {
    const { wallet } = otta();
    wallet.features["solana:signTransaction"].signTransaction = () => Promise.reject(new Error("User rejected the request"));
    const e = await fromStandard(wallet, USER.publicKey.toBase58(), CHAIN).signTransaction(tx()).catch((x: unknown) => x);
    assert.equal((e as Error).name, "WalletSignTransactionError");
    assert.equal(walletErrorText(e), "You cancelled the signature. Nothing was sent.");
  });
  it("message signatures: a plain array is accepted, a different signed message or no signature is an error", async () => {
    const addr = USER.publicKey.toBase58();
    const m = new TextEncoder().encode("pow.markets picture v1\n");
    const sig = ed25519.sign(m, USER.secretKey.slice(0, 32));
    const asArray = otta({ signMessage: async () => [{ signature: [...sig] }] }).wallet;
    assert.deepEqual(await standardSigner(asArray, addr, CHAIN).signMessage?.(m), sig);
    const other = otta({ signMessage: async () => [{ signedMessage: new Uint8Array([1]), signature: sig }] }).wallet;
    await assert.rejects(standardSigner(other, addr, CHAIN).signMessage?.(m) ?? Promise.resolve(), { name: "WalletSignMessageError" });
    const none = otta({ signMessage: async () => [{}] }).wallet;
    await assert.rejects(standardSigner(none, addr, CHAIN).signMessage?.(m) ?? Promise.resolve(), { name: "WalletSignMessageError" });
  });
  it("a wallet whose accounts no longer include the connected one signs nothing", async () => {
    const { wallet, seen } = otta();
    const moved = { ...wallet, accounts: [{ ...wallet.accounts[0]!, address: RELAY.publicKey.toBase58() }] };
    const s = standardSigner(moved, USER.publicKey.toBase58(), CHAIN);
    await assert.rejects(s.signTransaction(tx().serialize()), { name: "WalletNotConnectedError" });
    assert.equal(s.signMessage, null); // no message signing offered for an account that isn't there
    assert.equal(seen.length, 0);
  });
  it("no message signing when the connected account doesn't offer it, even if the wallet does (as the adapter)", () => {
    const { wallet } = otta();
    const hw = { ...wallet, accounts: [{ ...wallet.accounts[0]!, features: ["solana:signTransaction"] }] };
    assert.equal(standardSigner(hw, USER.publicKey.toBase58(), CHAIN).signMessage, null);
    assert.equal(fromStandard(hw, USER.publicKey.toBase58(), CHAIN).signMessage, null);
    const noFeature = { ...wallet, features: { "solana:signTransaction": wallet.features["solana:signTransaction"] } };
    assert.equal(standardSigner(noFeature, USER.publicKey.toBase58(), CHAIN).signMessage, null);
  });
  it("a signedMessage that can't be read is refused too", async () => {
    const sig = new Uint8Array(64).fill(1);
    const w = otta({ signMessage: async () => [{ signedMessage: "base58?", signature: sig }] }).wallet;
    await assert.rejects(standardSigner(w, USER.publicKey.toBase58(), CHAIN).signMessage?.(new Uint8Array([1])) ?? Promise.resolve(), { name: "WalletSignMessageError" });
  });
  it("odd signature shapes are refused: bad numbers, 63 or 65 bytes, a non-array answer", async () => {
    const addr = USER.publicKey.toBase58();
    const m = new Uint8Array([1, 2, 3]);
    const ok = [...new Uint8Array(64).fill(1)];
    for (const signature of [[...ok.slice(1), 256], [...ok.slice(1), -1], [...ok.slice(1), 1.5], [...ok.slice(1), "1"], ok.slice(1), [...ok, 1]]) {
      const w = otta({ signMessage: async () => [{ signature }] }).wallet;
      await assert.rejects(standardSigner(w, addr, CHAIN).signMessage?.(m) ?? Promise.resolve(), { name: "WalletSignMessageError" });
    }
    const notArray = otta({ signMessage: async () => ({ signature: ok }) as never }).wallet;
    await assert.rejects(standardSigner(notArray, addr, CHAIN).signMessage?.(m) ?? Promise.resolve(), { name: "WalletSignMessageError" });
  });
  it("only Wallet Standard wallets take this path; Ledger (no features) keeps the adapter", () => {
    assert.equal(isStdWallet(otta().wallet), true);
    assert.equal(isStdWallet(undefined), false);
    assert.equal(isStdWallet({ accounts: [], features: {} }), false);
  });
  it("WalletRoot uses it for every standard wallet, with the chain from the config", () => {
    const r = read("src/client/WalletRoot.tsx");
    assert.match(r, /const CHAIN = chainOf\(config\.cluster\);/);
    assert.match(r, /isStdWallet\(std\)\s*\?\s*fromStandard\(std, publicKey\.toBase58\(\), CHAIN\)\s*:\s*fromAdapter\(/);
  });
});

describe("saving a picture never ends in silence", () => {
  it("a wallet that never answers ends after the wait as WalletTimeoutError", async () => {
    await assert.rejects(withWalletTimeout(new Promise(() => {}), 20), { name: "WalletTimeoutError" });
    assert.equal(await withWalletTimeout(Promise.resolve(7), 20), 7);
  });
  it("every return in save() follows a visible message; the sign waits 60 s at most", () => {
    const p = read("src/components/PictureEdit.tsx");
    const body = p.slice(p.indexOf("const save = async"), p.indexOf("const shown"));
    assert.ok(body.length > 0);
    const returns = body.match(/return;/g) ?? [];
    const announced = body.match(/setErr\([^;]*\);\s*return;/g) ?? [];
    assert.ok(returns.length >= 4);
    assert.equal(announced.length, returns.length, "a return without a message");
    assert.doesNotMatch(body, /return [^;]/);
    assert.match(body, /withWalletTimeout\(session\.signMessage\(msg\), SIGN_WAIT_MS\)/);
    assert.match(p, /const SIGN_WAIT_MS = 60_000;/);
    assert.match(body, /toast\("Picture saved\."\)/);
    assert.match(body, /\} catch \(e\) \{\s*setErr\(e instanceof ApiFail/);
    assert.match(p, /noAnswer: "Your wallet didn't answer, so the picture wasn't saved\. Close the wallet window, then try again\.",/);
  });
});
