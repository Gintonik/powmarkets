// The sign-in card: wallets with their own icons (Phantom and Solflare first, "Detected" when
// installed), a devnet tip only once a wallet is picked or detected, one divider, email and Google (Privy), a quiet
// footer. And the word "money" is gone from what people read.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { devnetTip, signInRows, WALLET_ORDER } from "../../src/lib/signin.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");
const LOGOS = { Phantom: "data:p", Solflare: "data:s", Backpack: "data:b", Jupiter: "data:j", Ledger: "data:l" };

describe("wallet rows", () => {
  it("Phantom, Solflare, Backpack, Jupiter, Ledger; not installed: the official logo and a link to the wallet's site", () => {
    const rows = signInRows([], LOGOS);
    assert.deepEqual(rows.map((r) => r.name), [...WALLET_ORDER]);
    assert.equal(rows[0]!.icon, "data:p");
    assert.equal(rows[0]!.installUrl, "https://phantom.app/");
    assert.equal(rows.find((r) => r.name === "Ledger")!.installUrl, null); // no install site; it connects over USB
  });
  it("installed: the wallet's own icon, Detected, no link; other installed wallets follow", () => {
    const rows = signInRows(
      [
        { name: "Solflare", icon: "data:own-solflare", detected: true },
        { name: "Ledger", icon: "data:own-ledger", detected: false },
        { name: "Glow", icon: "data:glow", detected: true },
        { name: "Unused", icon: null, detected: false },
      ],
      LOGOS,
    );
    const sol = rows.find((r) => r.name === "Solflare")!;
    assert.deepEqual(sol, { name: "Solflare", icon: "data:own-solflare", detected: true, installUrl: null });
    assert.equal(rows.find((r) => r.name === "Ledger")!.installUrl, null);
    assert.deepEqual(rows.map((r) => r.name), ["Phantom", "Solflare", "Backpack", "Jupiter", "Ledger", "Glow"]);
  });
  it("devnet tips per wallet (each wallet's help pages, 2026-12-05)", () => {
    assert.equal(devnetTip("Phantom"), "Switch Phantom to devnet: Settings › Developer Settings › Testnet Mode › Solana Devnet.");
    assert.match(devnetTip("Solflare")!, /Settings › Network › Devnet/);
    assert.match(devnetTip("Backpack")!, /Developer Mode/);
    assert.match(devnetTip("Jupiter")!, /no devnet switch/);
    assert.match(devnetTip("Ledger")!, /Solana app/);
    assert.equal(devnetTip("Glow"), null);
  });
});

describe("the card", () => {
  const l = read("src/components/Layout.tsx");
  const start = l.indexOf("function SignInModal");
  const next = l.indexOf("\nfunction ", start + 1);
  const card = l.slice(start, next < 0 ? undefined : next);
  it("logo, 'Sign in to play', '100 free powUSD to start'", () => {
    assert.match(card, /<Wordmark height=\{20\} \/>/);
    assert.match(card, /<h2>Sign in to play<\/h2>/);
    assert.match(card, /<p className="signin-sub">100 free powUSD to start<\/p>/);
  });
  it("the devnet tip only once a wallet is picked or detected", () => {
    assert.match(card, /const tipFor = picked \?\? rows\.find\(\(r\) => r\.detected\)\?\.name \?\? null;/);
    assert.match(card, /\{tip && \(\s*<p className="signin-tip" role="status">/);
  });
  it("one divider, email with a send arrow, Google's own G and wording, a quiet footer", () => {
    assert.equal([...card.matchAll(/className="signin-or"/g)].length, 1);
    assert.match(card, /<span>or without a wallet<\/span>/);
    assert.match(card, /<button type="submit" className="signin-send" aria-label="Email me a sign-in code"/);
    assert.match(card, /<span>Continue with Google<\/span>/);
    assert.match(l, /function GoogleG\(\)/);
    assert.match(card, /"Email and Google sign-in by Privy · " : ""\}powUSD has no real value/);
    assert.match(read("src/styles/pow.css"), /\.signin-google\{[^}]*background:#131314;border:1px solid #8E918F;color:#E3E3E3/);
  });
  it("the session hands the card the adapter's wallets and a connect", () => {
    const w = read("src/client/WalletRoot.tsx");
    assert.match(w, /detected: w\.readyState === WalletReadyState\.Installed/);
    assert.match(w, /const connectWallet = useCallback\(\(name: string\) => select\(name as WalletName\), \[select\]\);/);
  });
});

describe('no "money" in what people read', () => {
  const walk = (dir: string): string[] =>
    readdirSync(APP + dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`]));
  it("strings and JSX text in src/ and the public token file: none (code names like useMoney are not text)", () => {
    for (const f of walk("src").filter((x) => /\.tsx?$/.test(x))) {
      const lines = read(f)
        .split("\n")
        .filter((x) => !/^\s*(\/\/|\*|\/\*)/.test(x)) // comments
        .map((x) => x.replace(/\/\/.*$/, ""))
        .join("\n")
        .replace(/useMoney|MarketMoney|money\.ts|money\?\.|const money\b|byMarket/g, "")
        .replace(/"test-money":/g, ""); // the old /docs/test-money/ link keeps redirecting
      assert.doesNotMatch(lines, /money/i, f);
    }
    assert.doesNotMatch(read("public/brand/tokens/powusd.json"), /money/i);
  });
});
