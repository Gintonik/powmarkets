// Sign out / Disconnect wallet (2026-12-02): the profile offers a way to disconnect the wallet.
// Wallet users stay connected after a refresh (autoConnect remembers the wallet in localStorage);
// disconnecting must also forget it, so the next visit starts signed out. Email / Google users
// sign out of Privy. Switch wallet = forget this one, then open the wallet chooser.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");

describe("sign out and switch wallet", () => {
  const w = read("src/client/WalletRoot.tsx");
  const s = read("src/client/session.tsx");
  it("disconnecting forgets the remembered wallet (select(null)) even when the disconnect fails", () => {
    assert.match(w, /const forgetWallet = useCallback\(async \(\) => \{\s*try \{\s*if \(wallet\) await disconnect\(\);\s*\} finally \{\s*select\(null\);\s*\}/);
    assert.match(w, /logout: async \(\) => \{\s*await forgetWallet\(\);\s*if \(priv && priv\.mode === "signed_in"\) await priv\.logout\(\);/);
  });
  it("switch wallet: forget this one, then open the chooser", () => {
    assert.match(w, /switchWallet: async \(\) => \{\s*await forgetWallet\(\);\s*setVisible\(true\);/);
    assert.match(s, /switchWallet\(\): Promise<void>;/);
  });
  it("the card names how you are signed in: the wallet's name, or Email / Google", () => {
    assert.match(s, /signInLabel: string \| null;/);
    assert.match(w, /signInLabel: direct \? walletName : priv\?\.method \?\? null/);
    assert.match(read("src/client/PrivyRoot.tsx"), /method: user\?\.google \? "Google" : user\?\.email \? "Email" : null/);
    const l = read("src/components/Layout.tsx");
    assert.match(l, /account=\{\{ kind: session\.source === "wallet" \? "wallet" : "privy", label: session\.signInLabel \}\}/);
    assert.match(l, /onSwitchWallet=\{\(\) => void session\.switchWallet\(\)\}/);
  });
});
