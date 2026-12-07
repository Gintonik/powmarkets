// Who may set a first profile picture (security review M2; 2026-12-06: a wallet that has only claimed the free
// powUSD was refused, because a faucet mint is never a market flow).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Keypair, type PublicKey } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";
import bs58 from "bs58";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { knownWallet, powusdHeld } from "../../src/known-wallet.ts";
import { createPictureStore, pictureMessage } from "../../src/picture.ts";

const DOMAIN = "pow.markets";
const CLUSTER = "devnet";
const T = 1_765_000_000;
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const WEBP_OUT = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.alloc(4),
  Buffer.from("WEBPVP8 "),
  Buffer.alloc(32),
]);

function signer() {
  const kp = Keypair.generate();
  const wallet = kp.publicKey.toBase58();
  const sign = (bytes: Buffer, issuedAt: number) => {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const msg = pictureMessage({ domain: DOMAIN, cluster: CLUSTER, wallet, sha256, issuedAt });
    return bs58.encode(ed25519.sign(msg, kp.secretKey.slice(0, 32)));
  };
  return { wallet, sign };
}

function store() {
  return createPictureStore(new DatabaseSync(":memory:"), {
    dir: join(makeTmpDir("pics-faucet"), "p"),
    domain: DOMAIN,
    cluster: CLUSTER,
    roleKeys: [],
    now: () => T * 1000,
    reencode: () => Promise.resolve(WEBP_OUT),
  });
}

describe("known wallets for pictures", () => {
  it("a wallet that has only claimed the free powUSD can set a first picture; a wallet that never used the site can't", async () => {
    const faucetOnly = signer();
    const stranger = signer();
    const s = store();
    // the indexer has seen neither (a faucet mint is no flow); only the faucet-only wallet holds powUSD
    s.setKnown(
      knownWallet({
        joinedAt: () => null,
        powusd: (w) => Promise.resolve(w === faucetOnly.wallet ? 1_000_000_000n : 0n),
      }),
    );
    const first = await s.set({
      wallet: faucetOnly.wallet,
      issuedAt: T,
      signature: faucetOnly.sign(PNG, T),
      bytes: PNG,
    });
    assert.equal(first.ok, true);
    assert.deepEqual(
      await s.set({
        wallet: stranger.wallet,
        issuedAt: T,
        signature: stranger.sign(PNG, T),
        bytes: PNG,
      }),
      { ok: false, error: "unknown_wallet" },
    );
  });
  it("when the chain can't be asked, the upload is refused as check_failed, never as unknown_wallet", async () => {
    const w = signer();
    const s = store();
    s.setKnown(
      knownWallet({ joinedAt: () => null, powusd: () => Promise.reject(new Error("rpc down")) }),
    );
    assert.deepEqual(
      await s.set({ wallet: w.wallet, issuedAt: T, signature: w.sign(PNG, T), bytes: PNG }),
      {
        ok: false,
        error: "check_failed",
      },
    );
  });
  it("a wallet the indexer has seen is known without asking the chain; a yes is remembered, a no is asked again", async () => {
    let asked = 0;
    let held = 0n;
    const known = knownWallet({
      joinedAt: (w) => (w === "traded" ? T : null),
      powusd: () => {
        asked++;
        return Promise.resolve(held);
      },
    });
    assert.equal(await known("traded"), true);
    assert.equal(asked, 0);
    assert.equal(await known("new"), false);
    held = 5n;
    assert.equal(await known("new"), true);
    held = 0n; // spent it all on a bet: still a player
    assert.equal(await known("new"), true);
    assert.equal(asked, 2);
  });
  it("a chain that doesn't answer in time is check_failed, not a held upload slot", async () => {
    const w = signer();
    const s = store();
    s.setKnown(
      knownWallet({
        joinedAt: () => null,
        powusd: () => new Promise<bigint>(() => {}),
        timeoutMs: 20,
      }),
    );
    assert.deepEqual(
      await s.set({ wallet: w.wallet, issuedAt: T, signature: w.sign(PNG, T), bytes: PNG }),
      {
        ok: false,
        error: "check_failed",
      },
    );
  });
  it("the cheap checks come first: bad bytes from an unknown wallet never ask the chain", async () => {
    const w = signer();
    const s = store();
    let asked = 0;
    s.setKnown(
      knownWallet({
        joinedAt: () => null,
        powusd: () => {
          asked++;
          return Promise.resolve(0n);
        },
      }),
    );
    const junk = Buffer.from("not an image");
    assert.deepEqual(
      await s.set({ wallet: w.wallet, issuedAt: T, signature: w.sign(junk, T), bytes: junk }),
      {
        ok: false,
        error: "bad_image",
      },
    );
    assert.equal(asked, 0);
  });
  it("powusdHeld sums the wallet's token accounts for the powUSD mint only", async () => {
    const mint = Keypair.generate().publicKey;
    const wallet = Keypair.generate().publicKey.toBase58();
    let seen: unknown[] = [];
    const acct = (amount: unknown, m = mint.toBase58(), program = "spl-token") => ({
      account: { data: { program, parsed: { info: { mint: m, tokenAmount: { amount } } } } },
    });
    const connection = {
      getParsedTokenAccountsByOwner: (...a: unknown[]) => {
        seen = a;
        return Promise.resolve({
          value: [
            acct("700"),
            acct("300", mint.toBase58(), "spl-token-2022"),
            acct(undefined),
            acct("-1"),
            acct("5", Keypair.generate().publicKey.toBase58()), // another mint
            acct("5", mint.toBase58(), "not-spl"),
          ],
        });
      },
    };
    assert.equal(await powusdHeld(connection as never, mint, wallet), 1000n);
    assert.equal((seen[0] as PublicKey).toBase58(), wallet);
    assert.deepEqual(seen[1], { mint });
  });
  it("the server asks both, the indexer and the wallet's powUSD; the refusal message stays true", () => {
    const src = readFileSync(join(import.meta.dirname, "../../src/server.ts"), "utf8");
    assert.match(
      src,
      /joinedAt: \(w\) => indexer\.joinedAt\(w\),\s*powusd: \(w\) => powusdHeld\(connection, config\.powusdMint, w\),/,
    );
    assert.match(
      src,
      /"Place a bet or get your free powUSD first, then you can add a picture\. If you just did, try again in a minute\."/,
    );
    assert.match(src, /check_failed: 503,/);
    // the log text is redacted whole, then cut
    assert.match(src, /redactUpstream\(String\(e\), settings\.rpcUrl\)/);
    assert.match(src, /error: msg\.slice\(0, 300\)/);
  });
});
