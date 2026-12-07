// docs/oracle.md §18.2 ("reused, never copied"), §18.7 static checks, O20: oracle/src/admin sends only
// create_market, seed_liquidity, ATA CreateIdempotent, Compute Budget, ed25519 and
// propose_resolution (plus buy, admin_resolve and, in token-labels.ts only, set_market_token_metadata
// and the powUSD Metaplex create/update, SPEC §7.6); imports no fetch, archive, adapter, snapshot or inbox-store module; no domain
// tag or Ed25519SigVerify literal anywhere in oracle/src; the services codecs are imported.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { idlJson } from "../../../../services/common/test/helpers/program.ts";
import { ORACLE_SRC } from "../../helpers/paths.ts";

const ADMIN_SRC = join(ORACLE_SRC, "admin");
const MODULES = ["shared.ts", "create-market.ts", "settle-manual.ts"];

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...tsFiles(p));
    else if (name.endsWith(".ts")) out.push(p);
  }
  return out;
}
/** Source text without comments (block and line), strings kept. */
function code(path: string): string {
  return readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}
function imports(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:import|export)\s[^;]*?from\s*["']([^"']+)["']/g))
    out.push(m[1]!);
  for (const m of text.matchAll(/import\s*["']([^"']+)["']/g)) out.push(m[1]!);
  for (const m of text.matchAll(/import\s*\(\s*["']([^"']+)["']\s*\)/g)) out.push(m[1]!);
  return out;
}
const adminFiles = () => tsFiles(ADMIN_SRC);

describe("oracle/src/admin static checks (§18.2, §18.7, O20)", () => {
  it("the three modules exist", () => {
    for (const m of MODULES) assert.ok(existsSync(join(ADMIN_SRC, m)), m);
  });
  it("names no pow_markets instruction other than create_market, seed_liquidity, propose_resolution (buy only in set-opening-price.ts, §18.8a; admin_resolve only in admin-resolve.ts, §18.8b)", () => {
    const allowed = new Set(["create_market", "seed_liquidity", "propose_resolution"]);
    for (const f of adminFiles()) {
      const t = code(f);
      // §18.8a: the one opening trade; `buy` is allowed in this file and nowhere else.
      // §18.8b: `admin_resolve` is allowed in admin-resolve.ts and nowhere else.
      const name = relative(ADMIN_SRC, f);
      const here =
        name === "set-opening-price.ts"
          ? ["buy"]
          : name === "admin-resolve.ts"
            ? ["admin_resolve"]
            : name === "token-labels.ts"
              ? ["set_market_token_metadata"] // §7.6: the label instruction, in this file only
              : [];
      for (const ix of idlJson.instructions) {
        if (allowed.has(ix.name) || here.includes(ix.name)) continue;
        const camel = ix.name.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
        for (const n of [ix.name, camel])
          assert.ok(
            !new RegExp(`["'\`]${n}["'\`]`).test(t),
            `${relative(ORACLE_SRC, f)} names instruction ${n}`,
          );
      }
    }
  });
  it("builds no transfer, mint, close or approve instruction and no System transfer", () => {
    const banned = [
      /SystemProgram\s*\.\s*(transfer|createAccount|assign|allocate)/,
      /create(Transfer|TransferChecked|MintTo|MintToChecked|Burn|CloseAccount|Approve|SetAuthority)Instruction/,
      /createAssociatedTokenAccountInstruction\b/,
      /\bComputeBudgetProgram\s*\.\s*(?!setComputeUnitPrice\b|setComputeUnitLimit\b)\w+/,
    ];
    for (const f of adminFiles()) {
      const t = code(f);
      for (const re of banned) assert.ok(!re.test(t), `${relative(ORACLE_SRC, f)} matches ${re}`);
    }
  });
  it("imports from @solana/spl-token only the ATA helpers", () => {
    const ok = new Set([
      "createAssociatedTokenAccountIdempotentInstruction",
      "getAssociatedTokenAddressSync",
      "TOKEN_PROGRAM_ID",
      "ASSOCIATED_TOKEN_PROGRAM_ID",
    ]);
    for (const f of adminFiles()) {
      const t = code(f);
      for (const m of t.matchAll(
        /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["']@solana\/spl-token["']/g,
      ))
        for (const name of m[1]!.split(",").map(
          (s) =>
            s
              .trim()
              .replace(/^type\s+/, "")
              .split(/\s+as\s+/)[0]!,
        ))
          if (name !== "") assert.ok(ok.has(name), `${relative(ORACLE_SRC, f)} imports ${name}`);
      assert.ok(!/import\s+\*\s+as\s+\w+\s+from\s*["']@solana\/spl-token["']/.test(t));
    }
  });
  it("imports no fetch, archive, adapter, snapshot, parser, signer or inbox module except inbox/regions.ts", () => {
    for (const f of adminFiles()) {
      for (const spec of imports(code(f))) {
        const where = `${relative(ORACLE_SRC, f)} imports ${spec}`;
        assert.ok(
          !/(^|\/)(fetch|archive|adapter|snapshot|snapshots|pins|settle)(\.ts)?$/.test(spec),
          where,
        );
        assert.ok(!/\/parsers?\//.test(spec), where);
        assert.ok(!/\/signer\//.test(spec), where);
        assert.ok(!/^(node:)?(http|https|net|tls|dgram|http2)$/.test(spec), where);
        assert.ok(!/^(undici|node-fetch|axios|got)$/.test(spec), where);
        if (/\/inbox\//.test(spec)) assert.ok(/\/inbox\/regions\.ts$/.test(spec), where);
        assert.ok(!/display(\.ts)?$/.test(spec), where);
      }
    }
  });
  it("never calls fetch itself (the cluster guard gets io.fetch passed through)", () => {
    for (const f of adminFiles()) {
      const t = code(f);
      assert.ok(!/(^|[^.\w])fetch\s*\(/.test(t), `${relative(ORACLE_SRC, f)} calls fetch(`);
      assert.ok(!/globalThis\s*\.\s*fetch\s*\(/.test(t), relative(ORACLE_SRC, f));
    }
  });
  it("reads no environment variable but RPC_URL", () => {
    for (const f of adminFiles()) {
      const t = code(f);
      for (const m of t.matchAll(/process\s*\.\s*env\s*(?:\.\s*(\w+)|\[\s*["'](\w+)["']\s*\])?/g)) {
        const name = m[1] ?? m[2];
        assert.equal(
          name,
          "RPC_URL",
          `${relative(ORACLE_SRC, f)}: process.env${name ? `.${name}` : " (whole)"}`,
        );
      }
    }
  });
  it("no domain-tag literal and no Ed25519SigVerify anywhere in oracle/src (§1 static rule; keyd/ exempt from the tag, §19.1)", () => {
    for (const f of tsFiles(ORACLE_SRC)) {
      const t = readFileSync(f, "utf8");
      const rel = relative(ORACLE_SRC, f);
      // §19.1: oracle/src/keyd/report.ts is the one allowed second reader of the §5.1 layout (no-network key holder).
      if (!rel.startsWith("keyd/")) assert.ok(!t.includes("POW_MARKETS_RPT1"), rel);
      assert.ok(!t.includes("Ed25519SigVerify"), relative(ORACLE_SRC, f));
    }
  });
  it("reuses the services codecs and key loaders instead of copying them", () => {
    const all = adminFiles().map(code).join("\n");
    for (const fn of [
      "buildReport",
      "reportNonce",
      "buildEd25519Instruction",
      "buildProposeIxs",
      "selectSigners",
      "LocalKeypairSigner",
      "loadKeypairFile",
      "assertAllowedCluster",
      "assertDistinctFromRoles",
      "loadConfig",
      "loadIdl",
      "createCoder",
      "buildRulesText",
      "rulesHash",
      "windowDays",
      "loadSources",
      "loadRegions",
    ]) {
      assert.ok(new RegExp(`\\b${fn}\\b`).test(all), `${fn} is not used`);
      assert.ok(
        !new RegExp(`(function|class|const|let)\\s+${fn}\\b`).test(all),
        `${fn} is defined in oracle/src/admin (copy instead of import)`,
      );
    }
  });
  it("writes no report bytes or signatures: no hex/base64/base58 encoding of a report or signature variable", () => {
    for (const f of adminFiles()) {
      const t = code(f);
      assert.ok(
        !/\b(report|reportBytes|signature|sig|sigs|signatures)\b[^;\n]*\.toString\(\s*["'](hex|base64)["']\s*\)/.test(
          t,
        ),
        relative(ORACLE_SRC, f),
      );
      assert.ok(!/bs58\s*\.\s*encode\s*\(\s*(report|sig)/.test(t), relative(ORACLE_SRC, f));
    }
  });
  it("no service under services/ imports oracle/src/admin (never a service, §18.1)", () => {
    const servicesDir = join(ORACLE_SRC, "..", "..", "services");
    const offenders: string[] = [];
    const walk = (d: string): void => {
      for (const name of readdirSync(d)) {
        if (name === "node_modules" || name === "dist" || name === "test") continue;
        const p = join(d, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith(".ts") && /oracle\/src\/admin/.test(readFileSync(p, "utf8")))
          offenders.push(p);
      }
    };
    walk(servicesDir);
    assert.deepEqual(offenders, []);
  });
});
