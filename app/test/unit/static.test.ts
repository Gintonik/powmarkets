// Static checks — docs/webapp.md §1.1, §1.6, §9(a), app/TEST-CONTRACT.md conventions.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const LIB = join(APP, "src", "lib");

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir)) {
    if (["node_modules", ".next", "out", "test", "mockup", "target"].includes(e)) continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|js|jsx|mjs)$/.test(e)) out.push(p);
  }
  return out;
}

describe("dependencies (§1.6)", () => {
  it("app/package.json pins exact versions only", () => {
    const pkg = JSON.parse(readFileSync(join(APP, "package.json"), "utf8"));
    for (const field of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
    ]) {
      for (const [name, v] of Object.entries((pkg[field] ?? {}) as Record<string, string>))
        assert.match(v, /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/, `${field}.${name} = ${v}`);
    }
  });
  it("a lockfile is committed", () => assert.ok(existsSync(join(APP, "package-lock.json"))));
});

describe("src/lib contract modules exist and stay pure", () => {
  const MODULES = [
    "amm",
    "money",
    "units",
    "impact",
    "snow",
    "api-types",
    "trade",
    "status",
    "pda",
    "tx",
    "cluster",
    "sign",
    "nickname",
    "errors",
  ];
  it("every contract module is present", () => {
    for (const m of MODULES) assert.ok(existsSync(join(LIB, `${m}.ts`)), `missing src/lib/${m}.ts`);
  });
  it("no clock, network or window reads in src/lib (signatures take them as arguments)", () => {
    const files = walk(LIB);
    assert.ok(files.length > 0, "src/lib is empty");
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      for (const re of [
        /Date\.now\s*\(/,
        /new Date\s*\(\s*\)/,
        /\bfetch\s*\(/,
        /\bwindow\./,
        /localStorage/,
        /performance\.now/,
      ])
        assert.ok(!re.test(src), `${f}: ${re}`);
      assert.ok(!/\benum\s+\w+|\bnamespace\s+\w+/.test(src), `${f}: non-erasable TypeScript`);
      assert.ok(
        !/\bparseFloat\s*\(|Number\.parseFloat/.test(src),
        `${f}: parseFloat on the money path`,
      );
    }
  });
});

describe("static export only (§1.1) and no RPC host in the app (§2.1, W2)", () => {
  const files = walk(APP);
  it("no next/headers, server actions, route handlers or middleware", () => {
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      assert.ok(!src.includes("next/headers"), f);
      assert.ok(!/^\s*["']use server["']/m.test(src), f);
      assert.ok(
        !/(^|[\\/])(route|middleware)\.(ts|js)$/.test(f) || f.includes(join("src", "lib")),
        f,
      );
    }
  });
  it("no Solana RPC host or Helius anywhere in app/src", () => {
    for (const f of walk(join(APP, "src"))) {
      const src = readFileSync(f, "utf8");
      assert.ok(
        !/helius|api\.(devnet|mainnet-beta|testnet)\.solana\.com|rpcpool|quiknode|alchemy/i.test(
          src,
        ),
        f,
      );
    }
  });
});
