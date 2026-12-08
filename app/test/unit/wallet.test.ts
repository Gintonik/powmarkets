// Wallet sign-in (wallet-adapter): connected-wallet abstraction, error words, the sign.ts check with an adapter
// fake that alters the message, the Ledger no-signMessage path, the Privy mount decision, and static guards.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { ComputeBudgetProgram, Keypair, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import * as base from "@solana/wallet-adapter-base";
import { fromAdapter, faucetBody, pickActive, type AdapterLike } from "../../src/lib/connected.ts";
import { signAsUser, WalletChangedError } from "../../src/lib/sign.ts";
import { NAMED_WALLETS, NO_SIGN_MESSAGE_TEXT, nicknamePath, privyMount } from "../../src/lib/wallets.ts";
import {
  CONNECT_CANCELLED_TEXT,
  SIGN_CANCELLED_TEXT,
  isWalletError,
  walletErrorText,
} from "../../src/lib/wallet-errors.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const USER = Keypair.fromSeed(new Uint8Array(32).fill(7));
const RELAY = Keypair.fromSeed(new Uint8Array(32).fill(9));
const BH = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY";
const BH2 = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

function buildTx(payer: PublicKey, blockhash = BH): VersionedTransaction {
  const ixs = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
    // the user is a signer that is not the fee payer: an authority, as in the real transactions
    {
      programId: ComputeBudgetProgram.programId,
      keys: [{ pubkey: USER.publicKey, isSigner: true, isWritable: false }],
      data: Buffer.from([2, 0, 0, 0, 0]),
    },
  ];
  return new VersionedTransaction(
    new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message(),
  );
}

/** What a real adapter does: serialize (partial signatures kept), add the user's signature, hand it back. */
function honestAdapter(extra: Partial<AdapterLike> = {}): AdapterLike {
  return {
    publicKey: USER.publicKey,
    signTransaction: async <T extends VersionedTransaction>(tx: T): Promise<T> => {
      const copy = VersionedTransaction.deserialize(tx.serialize());
      copy.sign([USER]);
      return copy as T;
    },
    signMessage: async (m) => new Uint8Array(64).fill(m.length % 256),
    ...extra,
  };
}

const viaSignAsUser = (w: NonNullable<ReturnType<typeof fromAdapter>>, tx: VersionedTransaction) =>
  signAsUser({ publicKey: new PublicKey(w.address), signTransaction: (t) => w.signTransaction(t) }, tx);

describe("connected wallet abstraction", () => {
  it("is null when not connected or when the wallet cannot sign transactions", () => {
    assert.equal(fromAdapter({ publicKey: null, signTransaction: honestAdapter().signTransaction }), null);
    assert.equal(fromAdapter({ publicKey: USER.publicKey }), null);
  });
  it("exposes the base58 address; faucet and relay use the same object", () => {
    const w = fromAdapter(honestAdapter());
    assert.ok(w);
    assert.equal(w.address, USER.publicKey.toBase58());
    assert.deepEqual(faucetBody(w), { wallet: USER.publicKey.toBase58() });
    assert.throws(() => faucetBody(null), /Sign in first/);
  });
  it("relay path: relay is fee payer at index 0, the user's partial signature is added and the message is unchanged", async () => {
    const w = fromAdapter(honestAdapter());
    assert.ok(w);
    const tx = buildTx(RELAY.publicKey);
    const before = Buffer.from(tx.message.serialize());
    const signed = await viaSignAsUser(w, tx);
    assert.ok(Buffer.from(signed.message.serialize()).equals(before));
    assert.ok(signed.message.staticAccountKeys[0]!.equals(RELAY.publicKey));
    assert.ok(signed.signatures[0]!.every((b) => b === 0), "the relay's slot is left for the relay");
    const i = signed.message.staticAccountKeys.findIndex((k) => k.equals(USER.publicKey));
    assert.ok(i > 0 && signed.signatures[i]!.some((b) => b !== 0), "the user's slot is signed");
    assert.ok(signed.serialize().length > 0, "serialises for /api/relay/submit");
  });
  it("direct-send path: the user is the fee payer and signs with the same function", async () => {
    const w = fromAdapter(honestAdapter());
    assert.ok(w);
    const signed = await viaSignAsUser(w, buildTx(USER.publicKey));
    assert.ok(signed.signatures[0]!.some((b) => b !== 0));
  });
  it("an adapter that changes the blockhash is refused", async () => {
    const w = fromAdapter(
      honestAdapter({
        signTransaction: async <T extends VersionedTransaction>(): Promise<T> => {
          const evil = buildTx(RELAY.publicKey, BH2);
          evil.sign([USER]);
          return evil as unknown as T;
        },
      }),
    );
    assert.ok(w);
    await assert.rejects(viaSignAsUser(w, buildTx(RELAY.publicKey)), WalletChangedError);
  });
  it("an adapter that swaps the fee payer is refused", async () => {
    const w = fromAdapter(
      honestAdapter({
        signTransaction: async <T extends VersionedTransaction>(): Promise<T> => {
          const evil = buildTx(USER.publicKey);
          evil.sign([USER]);
          return evil as unknown as T;
        },
      }),
    );
    assert.ok(w);
    await assert.rejects(viaSignAsUser(w, buildTx(RELAY.publicKey)), WalletChangedError);
  });
  it("an adapter that edits the message in place is refused", async () => {
    const w = fromAdapter(
      honestAdapter({
        signTransaction: async <T extends VersionedTransaction>(tx: T): Promise<T> => {
          (tx.message as { recentBlockhash: string }).recentBlockhash = BH2;
          return tx;
        },
      }),
    );
    assert.ok(w);
    await assert.rejects(viaSignAsUser(w, buildTx(RELAY.publicKey)), WalletChangedError);
  });
  it("a direct wallet wins over Privy", () => {
    const a = fromAdapter(honestAdapter());
    assert.ok(a);
    const p = { address: "P", signTransaction: async (t: VersionedTransaction) => t, signMessage: null };
    assert.equal(pickActive(a, p), a);
    assert.equal(pickActive(null, p), p);
    assert.equal(pickActive(null, null), null);
  });
});

describe("Ledger: no signMessage", () => {
  it("the real Ledger adapter has no signMessage", async () => {
    // The package's ES build does not load under plain Node (extensionless imports); its CommonJS build does.
    const { LedgerWalletAdapter } = createRequire(import.meta.url)("@solana/wallet-adapter-ledger") as typeof import("@solana/wallet-adapter-ledger");
    assert.equal(typeof (LedgerWalletAdapter.prototype as unknown as { signMessage?: unknown }).signMessage, "undefined");
    assert.equal(typeof LedgerWalletAdapter.prototype.signTransaction, "function");
  });
  it("a wallet without signMessage still plays; only nicknames are skipped, with the exact words", () => {
    const w = fromAdapter(honestAdapter({ signMessage: undefined }));
    assert.ok(w);
    assert.equal(w.signMessage, null);
    assert.equal(typeof w.signTransaction, "function");
    assert.equal(nicknamePath(w.signMessage !== null), "unsupported");
    assert.equal(nicknamePath(true), "sign");
    assert.equal(
      NO_SIGN_MESSAGE_TEXT,
      "Your wallet can't sign messages, so nicknames need Phantom, Solflare, Backpack or Jupiter for now. You can still play.",
    );
  });
  it("a wallet with signMessage passes the message through", async () => {
    const w = fromAdapter(honestAdapter());
    assert.ok(w?.signMessage);
    assert.equal((await w.signMessage(new Uint8Array(5))).length, 64);
  });
});

describe("wallet errors in plain words", () => {
  const cls = base as unknown as Record<string, new (m?: string) => Error>;
  const text = (name: string, msg?: string, wallet: string | null = "Phantom") =>
    walletErrorText(new cls[name]!(msg), wallet, "sign");

  it("WalletNotReadyError is Install {wallet} first", () => {
    assert.equal(text("WalletNotReadyError"), "Install Phantom first");
    assert.equal(text("WalletNotReadyError", undefined, "Solflare"), "Install Solflare first");
    assert.equal(text("WalletNotReadyError", undefined, null), "Install your wallet first");
  });
  it("WalletConnectionError and a user rejection while connecting are Connection cancelled", () => {
    assert.equal(text("WalletConnectionError", "User rejected the request."), CONNECT_CANCELLED_TEXT);
    assert.equal(CONNECT_CANCELLED_TEXT, "Connection cancelled");
    assert.equal(walletErrorText(new Error("User rejected the request"), "Phantom", "connect"), CONNECT_CANCELLED_TEXT);
    assert.equal(text("WalletWindowClosedError"), CONNECT_CANCELLED_TEXT);
  });
  it("WalletSignTransactionError and a rejection while signing say you cancelled the signature", () => {
    assert.equal(text("WalletSignTransactionError", "User rejected the request."), SIGN_CANCELLED_TEXT);
    assert.equal(text("WalletSignTransactionError"), "You cancelled the signature. Nothing was sent.");
    assert.equal(walletErrorText(new Error("Transaction was rejected by the user"), "Phantom", "sign"), SIGN_CANCELLED_TEXT);
    assert.equal(text("WalletSignMessageError", "User declined"), SIGN_CANCELLED_TEXT);
  });
  it("WalletDisconnectedError and timeouts are plain sentences", () => {
    assert.match(text("WalletDisconnectedError"), /disconnected/);
    assert.match(text("WalletDisconnectionError"), /disconnected/);
    assert.match(text("WalletTimeoutError"), /too long/);
    assert.match(text("WalletNotConnectedError"), /Connect your wallet/);
  });
  it("every adapter error class gets a sentence with no stack, class name or newline", () => {
    const names = Object.keys(base).filter((k) => /^Wallet\w*Error$/.test(k) && k !== "WalletError");
    assert.ok(names.length >= 15, String(names.length));
    for (const n of names) {
      const e = new cls[n]!("boom\n    at x (file.js:1:1)");
      assert.ok(isWalletError(e), n);
      for (const a of ["connect", "sign", "message"] as const) {
        const t = walletErrorText(e, "Phantom", a);
        assert.ok(t.length > 5 && !/\n| at |Error|boom|file\.js/.test(t), `${n}/${a}: ${t}`);
      }
    }
    assert.ok(!/ at |Error/.test(walletErrorText(new TypeError("x is not a function"), null)));
  });
});

describe("Privy mount decision", () => {
  it("no App ID, empty or the placeholder: Privy is not mounted", () => {
    for (const v of [null, undefined, "", "   ", "PRIVY_APP_ID_PLACEHOLDER"]) assert.equal(privyMount(v), null, String(v));
  });
  it("a real App ID: mounted with that ID", () => {
    assert.equal(privyMount(" cm1abcdefg "), "cm1abcdefg");
  });
});

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}
const SRC = join(APP, "src");
const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");

describe("static guards", () => {
  const files = walk(SRC).filter((f) => /\.(ts|tsx|css)$/.test(f));
  it('"Sign-in not configured yet" never appears in the app', () => {
    for (const f of files) assert.ok(!/Sign-in not configured|not configured yet/i.test(readFileSync(f, "utf8")), f);
  });
  it("the named wallets are Phantom, Solflare, Backpack, Jupiter", () => {
    assert.deepEqual(NAMED_WALLETS.map((w) => w.name), ["Phantom", "Solflare", "Backpack", "Jupiter"]);
    for (const w of NAMED_WALLETS) assert.match(w.url, /^https:\/\//);
  });
  it("WalletProvider wraps everything; Privy is inside it and only mounted through privyMount", () => {
    // Since 2026-12-04 the stack loads on intent (LazyWallets) and lives in WalletStack.tsx; the structure inside is the same.
    const app = read("client/WalletStack.tsx");
    assert.match(app, /privyMount\(/);
    assert.match(app, /return <WalletRoot>\{body\}<\/WalletRoot>;/, "the wallet provider wraps the whole stack, Privy included");
    const root = read("client/WalletRoot.tsx");
    assert.ok(!/PrivyRoot|@privy-io/.test(root), "WalletRoot knows nothing about Privy");
    assert.match(root, /<WalletProvider/);
    const privy = read("client/PrivyRoot.tsx");
    assert.ok(!/<WalletProvider\b/.test(privy), "Privy never provides the wallet adapter");
  });
  it("the wallet-adapter stylesheet is local: no @import, no http(s) URL, no CDN", () => {
    const css = read("styles/wallet-adapter.css");
    assert.ok(!/@import|https?:\/\/|url\(/i.test(css));
    assert.ok(!/wallet-adapter-react-ui\/styles\.css/.test(read("pages/_app.tsx")), "the package css has a Google Fonts @import");
    assert.match(read("pages/_app.tsx"), /styles\/wallet-adapter\.css/);
  });
  it("transactions are only signed, never sent by the wallet", () => {
    // one exception (2026-12-07): the program's upgrade authority approving an update on /approve-update/ (pow-web's
    // /api/rpc relays this site's own program only). The wallet's send lives in lib/standard-sign.ts (standardSender)
    // and only that page calls session.signAndSend.
    const SEND_OK = ["/pages/approve-update/index.tsx", "/client/session.tsx", "/client/WalletRoot.tsx"];
    for (const f of files.filter((x) => /\.tsx?$/.test(x))) {
      const s = readFileSync(f, "utf8").replace(/\/\/.*$/gm, "");
      if (f.endsWith("/lib/standard-sign.ts")) {
        // exactly one wallet send, inside standardSender
        assert.equal(s.match(/\.signAndSendTransaction\(/g)?.length, 1);
        assert.match(s, /export function standardSender\([\s\S]*\.signAndSendTransaction\(\{[\s\S]*export function fromStandard/);
        continue;
      }
      assert.ok(!/signAndSendTransaction|sendTransaction\s*\(/.test(s), f);
      if (/\bsignAndSend\b/.test(s)) assert.ok(SEND_OK.some((ok) => f.endsWith(ok)), f);
    }
    assert.doesNotMatch(read("pages/approve-update/index.tsx").replace(/\/\/.*$/gm, ""), /\{[^}]*\bsignAndSend\b[^}]*\}\s*=/);
  });
  it("no hand-rolled Wallet Standard layer; the adapter packages are pinned exactly", () => {
    for (const f of files) assert.ok(!/@wallet-standard\/app|getWallets\s*\(/.test(readFileSync(f, "utf8")), f);
    const pkg = JSON.parse(readFileSync(join(APP, "package.json"), "utf8")) as { dependencies: Record<string, string> };
    for (const d of [
      "@solana/wallet-adapter-react",
      "@solana/wallet-adapter-react-ui",
      "@solana/wallet-adapter-base",
      "@solana/wallet-adapter-ledger",
    ])
      assert.match(pkg.dependencies[d] ?? "", /^\d+\.\d+\.\d+$/, d);
  });
  it("Ledger is registered explicitly", () => {
    assert.match(read("client/WalletRoot.tsx"), /LedgerWalletAdapter/);
  });
});
