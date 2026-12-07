// Privy signs only with the user's embedded wallet (audit, 2026-12-07).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { embeddedSolanaAddresses, embeddedWalletOf } from "../../src/lib/privy-wallet.ts";

const EMB = "Emb1111111111111111111111111111111111111111";
const EXT = "Ext2222222222222222222222222222222222222222";
const linked = [
  { type: "google_oauth" },
  { type: "wallet", chainType: "solana", walletClientType: "solflare", address: EXT },
  { type: "wallet", chainType: "solana", walletClientType: "privy", address: EMB },
  { type: "wallet", chainType: "ethereum", walletClientType: "privy", address: "0xabc" },
];

describe("the Privy signer is the embedded wallet", () => {
  it("an external wallet listed first is never picked", () => {
    const w = embeddedWalletOf([{ address: EXT, n: 1 }, { address: EMB, n: 2 }], linked);
    assert.equal(w?.address, EMB);
    assert.equal(w?.n, 2);
  });
  it("no embedded wallet listed yet: none (the app makes one), not the external one", () => {
    assert.equal(embeddedWalletOf([{ address: EXT }], linked), null);
    assert.equal(embeddedWalletOf([{ address: EXT }], [linked[1]!]), null);
    assert.equal(embeddedWalletOf([], linked), null);
    assert.equal(embeddedWalletOf([{ address: EMB }], null), null);
  });
  it("only Solana wallets of client type privy count", () => {
    assert.deepEqual([...embeddedSolanaAddresses(linked)], [EMB]);
    assert.equal(embeddedSolanaAddresses(undefined).size, 0);
  });
  it("PrivyRoot uses it: no wallets[0]", () => {
    const r = readFileSync(join(import.meta.dirname, "../../src/client/PrivyRoot.tsx"), "utf8");
    assert.doesNotMatch(r, /wallets\[0\]/);
    assert.match(r, /const wallet = embeddedWalletOf\(wallets, linked\);/);
    assert.match(r, /const hasSolanaWallet = embeddedSolanaAddresses\(linked\)\.size > 0;/);
    // never stuck: an embedded wallet Privy doesn't list ends in words after WALLET_WAIT_MS; sign-out resets the
    // create-once guard and the error
    assert.match(r, /if \(!\(ready && authenticated && walletsReady && !wallet && hasSolanaWallet\)\) return;/);
    assert.match(r, /"We couldn't find your wallet\. Sign out and sign in again\."/);
    assert.match(r, /if \(ready && !authenticated\) \{\s*creating\.current = false;\s*setWalletError\(null\);/);
  });
});
