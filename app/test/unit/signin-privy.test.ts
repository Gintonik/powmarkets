// Sign-in (live bug 2026-12-02: after Continue with Google the site came back
// signed out). Privy completes the Google return inside useLoginWithOAuth and swallows any error into oauth.state, so
// the app now shows it; and an authenticated user without a Solana wallet gets one (shown as loading meanwhile, never
// as signed out). Copy: "Trade the storm. No gas fees, test money only."
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");

describe("Google / email sign-in through Privy", () => {
  const p = read("src/client/PrivyRoot.tsx");
  it("an OAuth error on the return is surfaced (never silent)", () => {
    assert.match(p, /oauth\.state\.status === "error"/);
    assert.match(p, /error: oauthError \?\? walletError/);
    assert.match(read("src/client/session.tsx"), /signInError: string \| null;/);
    assert.match(read("src/components/Layout.tsx"), /if \(session\.signInError\) toast\(session\.signInError\);/);
  });
  it("authenticated without a Solana wallet: create one, and show loading meanwhile (not signed out)", () => {
    assert.match(p, /const \{ createWallet \} = useCreateWallet\(\);/);
    assert.match(p, /authenticated && walletsReady && !wallet && !hasSolanaWallet && !creating\.current/);
    assert.match(p, /authenticated && !wallet && !walletError/);
  });
  it("only the Privy EMBEDDED Solana wallet counts: a linked external wallet (Solflare) must not block creating one", () => {
    // the rule lives in lib/privy-wallet.ts (behaviour: test/unit/privy-wallet.test.ts)
    assert.match(p, /const hasSolanaWallet = embeddedSolanaAddresses\(linked\)\.size > 0;/);
    assert.match(read("src/lib/privy-wallet.ts"), /a\.chainType === "solana" && a\.walletClientType === "privy"/);
  });
  it("copy: Trade the storm; no 'stock market', no 'Nothing to pay for gas'", () => {
    const l = read("src/components/Layout.tsx");
    assert.match(p, /loginMessage: "Trade the storm\."/);
    // the sign-in card (2026-12-05) has no filler line; Privy's own login message keeps it
    assert.doesNotMatch(l, /<p>Trade the storm\.<\/p>/);
    assert.doesNotMatch(p + l, /stock market|Nothing to pay for gas/);
  });
});

describe("first sign-in: the $100 arrives by itself", () => {
  const l = read("src/components/Layout.tsx");
  it("signed in, balance known and $0, never claimed in this browser: claim once per wallet", () => {
    assert.match(l, /const autoClaimed = useRef<Set<string>>\(new Set\(\)\);/);
    assert.match(
      l,
      /session\.mode === "signed_in" && api && address && usdc === 0n && faucetAt === 0 && !faucetBusy && !autoClaimed\.current\.has\(address\)/,
    );
    assert.match(l, /autoClaimed\.current\.add\(address\);\s*void claimFaucet\(\);/);
  });
});

describe("sign-in never stays greyed out", () => {
  const w = read("src/client/WalletRoot.tsx");
  it("loading ends after 8 s even if Privy (or a remembered wallet) never gets ready", () => {
    assert.match(w, /const SIGNIN_WAIT_MS = 8_000;/);
    assert.match(w, /const waiting = !active && \(connecting \|\| privy === "pending" \|\| priv\?\.mode === "loading"\);/);
    assert.match(w, /setTimeout\(\(\) => setStuck\(true\), SIGNIN_WAIT_MS\)/);
    assert.match(w, /else if \(!ready \|\| disconnecting \|\| \(waiting && !stuck\)\) mode = "loading";/);
    assert.match(w, /privyBlocked: stuck && privy !== "none" && \(privy === "pending" \|\| priv\?\.ready === false\)/);
  });
  it("the buttons say Loading… meanwhile", () => {
    const t = read("src/components/TopBar.tsx");
    assert.match(t, /\{p\.loading \? "Loading…" : "Get \$100"\}/);
  });
  it("blocked: sign-in opens a dialog that names the likely cause and still offers a wallet", () => {
    const l = read("src/components/Layout.tsx");
    // every way in opens the sign-in card (2026-12-05); the blocked dialog first when Privy did not load
    assert.match(l, /if \(session\.privyBlocked\) setModal\("blocked"\);\s*else setModal\("signin"\);/);
    assert.match(l, /<BlockedModal onClose=\{\(\) => setModal\(null\)\} onWallets=\{\(\) => setModal\("signin"\)\} \/>/);
    assert.match(l, /function BlockedModal/);
    assert.match(l, /ad blocker, Brave Shields or a privacy extension/);
    assert.match(l, /allow this site/);
    assert.match(l, />\s*Connect a wallet\s*</);
  });
});
