// Static source checks for docs/relay.md §5 and R1/R6 (a test scans the sources):
//  - the key signs only through signAsFeePayer in src/sign.ts; no other module signs or touches
//    secret key bytes;
//  - exactly one key is loaded (loadKeypairFile once, no test-only second argument);
//  - the relay never uses RPC_URL (the web/Helius URL) or any Privy secret;
//  - check.ts is pure (no I/O imports, no Connection);
//  - preflight stays on (skipPreflight: false).
import "../helpers/blocking-stdout.ts"; // first: see the helper (force-exit truncation)
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../../src", import.meta.url));

function files(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...files(p));
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

/** Source without comments, so a comment mentioning a primitive does not count. */
function code(p: string): string {
  return readFileSync(p, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("relay sources (§5, R1, R6)", () => {
  it("src has the modules of §11", () => {
    const names = files(SRC)
      .map((p) => relative(SRC, p))
      .sort();
    for (const m of ["check.ts", "main.ts", "server.ts", "settings.ts", "sign.ts"])
      assert.ok(names.includes(m), `missing src/${m}`);
  });

  it("no module other than sign.ts signs or reads secret key bytes (verifying is fine)", () => {
    const forbidden = [
      /\.sign\s*\(/,
      /\.partialSign\s*\(/,
      /\.addSignature\s*\(/,
      /\bsecretKey\b/,
      /\bsign_detached\b|\bsignDetached\b/,
      /\bed25519\.sign\s*\(|\bsign\.detached\s*\(/, // signing (verification is allowed in check.ts)
      /createSign\s*\(|crypto\.sign\s*\(/,
      /sendAndConfirmTransaction/,
    ];
    for (const f of files(SRC)) {
      if (relative(SRC, f) === "sign.ts") continue;
      const c = code(f);
      for (const re of forbidden) assert.ok(!re.test(c), `${relative(SRC, f)} matches ${re}`);
    }
  });

  it("signAsFeePayer is defined only in sign.ts and is the signing path used by the server", () => {
    let defs = 0;
    let calls = 0;
    for (const f of files(SRC)) {
      const c = code(f);
      if (/export\s+function\s+signAsFeePayer\b/.test(c)) {
        assert.equal(relative(SRC, f), "sign.ts");
        defs++;
      }
      if (relative(SRC, f) !== "sign.ts") calls += (c.match(/\bsignAsFeePayer\s*\(/g) ?? []).length;
    }
    assert.equal(defs, 1);
    assert.ok(calls >= 1, "signAsFeePayer must be used");
  });

  it("exactly one key is loaded: one loadKeypairFile call with a single argument", () => {
    const calls: string[] = [];
    for (const f of files(SRC))
      for (const m of code(f).matchAll(/loadKeypairFile\s*\(([^)]*)\)/g)) calls.push(m[1]!);
    assert.equal(calls.length, 1, JSON.stringify(calls));
    assert.ok(!calls[0]!.includes(","), `no second (test-only) argument: ${calls[0]}`);
    assert.ok(
      !files(SRC).some((f) => /Keypair\.fromSecretKey|Keypair\.fromSeed/.test(code(f))),
      "no other key construction",
    );
  });

  it("never reads RPC_URL (the web/Helius URL), KEEPER/FAUCET keys or any Privy secret", () => {
    for (const f of files(SRC)) {
      const c = code(f);
      assert.ok(
        !/["'.]RPC_URL\b|\[\s*["']RPC_URL["']\s*\]/.test(c.replace(/RELAY_RPC_URL/g, "")),
        `${relative(SRC, f)} uses RPC_URL`,
      );
      assert.ok(!/PRIVY/i.test(c), `${relative(SRC, f)} mentions Privy`);
      assert.ok(
        !/KEEPER_KEYPAIR|FAUCET_.*KEYPAIR|ADMIN_KEYPAIR/.test(c),
        `${relative(SRC, f)} names another role's key`,
      );
    }
  });

  it("check.ts is pure: no node I/O imports, no Connection, no fetch", () => {
    const c = code(join(SRC, "check.ts"));
    assert.ok(!/from\s+["']node:(fs|http|https|net|sqlite|child_process)["']/.test(c));
    assert.ok(!/\bnew\s+Connection\b|\bfetch\s*\(/.test(c));
  });

  it("preflight is never skipped", () => {
    for (const f of files(SRC))
      assert.ok(!/skipPreflight\s*:\s*true/.test(code(f)), relative(SRC, f));
  });
});
