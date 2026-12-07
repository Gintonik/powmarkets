// The "New here?" prompt never shows again for a wallet that has played: signed out it may show;
// signed in it hides once the faucet record shows a claim, the balance is above 0, or there is any position.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { showOnboarding } from "../../src/lib/onboarding.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");
const base = { signedIn: true, faucetClaimed: false, usdc: 0n, positions: 0 };

describe("New here? after the first claim", () => {
  it("signed out: may show", () => {
    assert.equal(showOnboarding({ ...base, signedIn: false, faucetClaimed: true, usdc: 5n, positions: 3 }), true);
  });
  it("signed in: hidden after a claim, with a balance, or with any position", () => {
    assert.equal(showOnboarding({ ...base, faucetClaimed: true }), false);
    assert.equal(showOnboarding({ ...base, usdc: 1n }), false);
    assert.equal(showOnboarding({ ...base, positions: 1 }), false);
  });
  it("signed in, nothing yet: shows; still loading: hidden (never a flash)", () => {
    assert.equal(showOnboarding(base), true);
    assert.equal(showOnboarding({ ...base, usdc: null }), false);
    assert.equal(showOnboarding({ ...base, positions: null }), false);
  });
  it("the home strip uses it, from data the page already has", () => {
    const f = read("src/components/Featured.tsx");
    assert.match(f, /showOnboarding\(\{\s*signedIn: mode === "signed_in",\s*faucetClaimed: app\.faucetClaimed,\s*usdc: app\.usdc,/);
    assert.match(read("src/components/Layout.tsx"), /faucetClaimed: faucetAt > 0,/);
  });
});

describe("provisional depth so far (pow-web snow_so_far.provisional, f60630d)", () => {
  it("the goal bar and the so-far text read the real field", () => {
    for (const f of ["src/components/Featured.tsx", "src/components/MarketCards.tsx", "src/pages/m/index.tsx"])
      assert.match(read(f), /provisional=\{provisionalOf\(m\)\}/, f);
    assert.match(read("src/client/snowview.ts"), /m\.snow_so_far\.provisional === true/);
    assert.doesNotMatch(read("src/lib/snow.ts"), /provisional/);
  });
});
