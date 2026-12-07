// First-load speed: the wallet adapters and Privy load only on intent; the network check runs in
// the background (no splash), and every transaction waits for it; charts render when their section is open and seen.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hasSignInToResume, REMEMBERED_KEYS } from "../../src/client/resume.ts";

const SRC = fileURLToPath(new URL("../../src/", import.meta.url));
const read = (rel: string) => readFileSync(SRC + rel, "utf8");
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(n) ? [p] : [];
  });

describe("wallet adapters and Privy load on intent", () => {
  it("only the wallet stack imports them; nothing reaches the stack except one dynamic import", () => {
    const STACK = ["client/WalletStack.tsx", "client/WalletRoot.tsx", "client/PrivyRoot.tsx"];
    for (const f of files(SRC)) {
      const rel = f.slice(SRC.length).replaceAll("\\", "/");
      if (STACK.includes(rel) || rel.startsWith("generated/")) continue;
      const s = readFileSync(f, "utf8");
      // runtime imports only (import type is erased)
      const runtime = [...s.matchAll(/^import\s+(?!type\b)[^;]*?from\s+"([^"]+)"/gms)].map((m) => m[1]!);
      for (const spec of runtime) {
        assert.ok(!/^@solana\/wallet-adapter|^@privy-io|^@solana\/kit/.test(spec), `${rel} imports ${spec}`);
        assert.ok(!/WalletRoot|PrivyRoot|WalletStack/.test(spec), `${rel} imports ${spec}`);
      }
    }
    const lazy = read("client/LazyWallets.tsx");
    assert.match(lazy, /import\("\.\/WalletStack\.tsx"\)/);
    assert.match(read("client/WalletStack.tsx"), /import\("\.\/PrivyRoot\.tsx"\)/);
    assert.match(read("pages/_app.tsx"), /<LazyWallets>\{page\}<\/LazyWallets>/);
  });
  it("the stack mounts next to the page and hands its session up (the page is never remounted)", () => {
    const lazy = read("client/LazyWallets.tsx");
    assert.match(lazy, /<SessionContext\.Provider value=\{session\}>\{children\}<\/SessionContext\.Provider>\s*\{Stack && <Stack onSession=\{onSession\} \/>\}/);
    assert.match(read("client/WalletStack.tsx"), /useEffect\(\(\) => onSession\(s\), \[s, onSession\]\)/);
    // memo: a parent update must not re-render the stack (that looped: React #185)
    assert.match(read("client/WalletStack.tsx"), /export const WalletStack = memo\(function WalletStack\(/);
  });
  it("intent: Sign in (and Buy, the faucet, Claim: all openSignIn), My bets, a remembered sign-in, a Google return", () => {
    const l = read("components/Layout.tsx");
    assert.match(l, /if \(loader\.state !== "ready" \|\| session\.mode === "loading"\) \{\s*setSignInWanted\(true\);\s*loader\.request\(\);/);
    assert.match(l, /loader\.state === "ready" && session\.mode === "signed_out"\) \{\s*setSignInWanted\(false\);\s*openChooser\(\);/);
    assert.match(l, /loading=\{session\.mode === "loading" \|\| signInWanted\}/);
    assert.match(read("pages/bets/index.tsx"), /useEffect\(\(\) => loader\.request\(\), \[loader\.request\]\)/);
    assert.match(read("client/LazyWallets.tsx"), /if \(hasSignInToResume\(store, window\.location\.search\)\) \{\s*setResume\(true\);\s*request\(\);/);
  });
  it("resume: a remembered wallet or Privy session, or the Google return; nothing for a new visitor", () => {
    const store = (o: Record<string, string>) => ({ getItem: (k: string) => o[k] ?? null });
    assert.equal(hasSignInToResume(store({}), ""), false);
    assert.equal(hasSignInToResume(null, ""), false);
    assert.equal(hasSignInToResume(store({ walletName: '"Phantom"' }), ""), true);
    assert.equal(hasSignInToResume(store({ walletName: "null" }), ""), false);
    assert.equal(hasSignInToResume(store({ "privy:refresh_token": "x" }), ""), true);
    assert.equal(hasSignInToResume(store({ "privy:caid": "x" }), ""), false); // an analytics id is not a session
    assert.equal(hasSignInToResume(null, "?privy_oauth_code=a&privy_oauth_state=b"), true);
    assert.equal(hasSignInToResume({ getItem: () => { throw new Error("blocked"); } }, ""), false);
    assert.ok(REMEMBERED_KEYS.includes("walletName"));
  });
});

describe("network check in the background (W4 kept)", () => {
  it("the page renders at once; a banner only when the check fails; no splash", () => {
    const g = read("components/ClusterGate.tsx");
    assert.doesNotMatch(g, />Checking the test network/); // no splash text rendered
    assert.doesNotMatch(g, /className="fullscreen"/);
    assert.match(g, /const failed = state\.status !== "ok" && state\.status !== "checking";/);
    assert.match(g, /\{failed && \(\s*<div className="cluster-banner" role="alert">/);
    assert.match(g, /\)\}\s*\{children\}\s*<\/ClusterContext\.Provider>/);
  });
  it("every transaction and the faucet wait for it (api is null until it passed)", () => {
    const c = read("client/chain.ts");
    assert.equal([...c.matchAll(/if \(!api\) throw new Error\("Still checking the test network\. Nothing was sent\. Try again in a moment\."\);/g)].length, 2);
    for (const fn of ["runTx", "runBatch"]) {
      const body = c.slice(c.indexOf(`export async function ${fn}(`));
      assert.ok(body.indexOf("if (!api) throw") < body.indexOf("new PublicKey(session.address)"), fn);
    }
    const l = read("components/Layout.tsx");
    assert.match(l, /if \(!api\) \{\s*toast\("Still checking the test network\. Try again in a moment\."\);\s*return;/);
  });
});

describe("charts render when their section is open and on screen", () => {
  it("Fold lazy: an IntersectionObserver after opening; the body stays once seen", () => {
    const f = read("components/Fold.tsx");
    assert.match(f, /lazy = false/);
    assert.match(f, /const \[seen, setSeen\] = useState\(!lazy\);/);
    assert.match(f, /if \(seen \|\| !open\) return;/);
    assert.match(f, /\{seen \? children : <div className="fold-wait" aria-hidden="true" \/>\}/);
  });
  it("forecast, day by day and YES price are lazy", () => {
    const p = read("pages/m/index.tsx");
    assert.equal([...p.matchAll(/<Fold\n\s+lazy\n/g)].length, 3);
  });
});
