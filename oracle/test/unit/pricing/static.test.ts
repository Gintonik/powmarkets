// docs/pricing.md §11.1, §11.14 A1 and §11.10 test 18 (PO1, keyless by construction): the full
// transitive import graph of oracle/tools/opening-odds/ reaches no chain, key or signer code and no
// package other than `yaml`; every file of the tool directory (any extension) is free of `require(`,
// `getBuiltinModule`, `Function(` and `eval(`. Static text checks only; the tool is never imported.
// The checker itself is tested on planted trees (A1 regression tests).
// A19.4 / A19 item 6 (erratum to §11 / PO1): `learn` (only learn) reads the chain, read-only. The services
// modules are loaded only through a dynamic `import()` in learn.ts of a learn-only module ("the chain zone": the
// targets of learn.ts's literal import() and their tool-local static closure, minus anything in the static
// closure of cli.ts or create-check.ts). Only a chain-zone module may import
// services/common/src/{config,idl,cluster,solana,types}.ts; those may reach only the pinned allowlist (exactly
// the static closure of the five), @solana/web3.js and @anchor-lang/core. The static import closure of cli.ts
// (and so of price, attach, fit) and of create-check.ts has no services module; fit lives outside learn.ts.
// Only learn.ts and the chain zone may name `Connection` and `RPC_URL`.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { ORACLE_ROOT, REPO_ROOT } from "../../helpers/paths.ts";
import { TOOL_DIR } from "../../helpers/pricing.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const FILES = [
  "cli.ts",
  "args.ts",
  "maths.ts",
  "fit.ts",
  "factor.ts",
  "openmeteo.ts",
  "station.ts",
  "schema.ts",
  "price.ts",
  "attach.ts",
  "learn.ts",
  "files.ts",
];
/** §11.1: the tool's own modules may use only these built-ins. */
const TOOL_BUILTINS = ["node:crypto", "node:fs", "node:path"];
/** Built-ins no module in the graph may use (processes, raw network, code loading). */
const BANNED_BUILTINS = [
  "child_process",
  "net",
  "http",
  "https",
  "http2",
  "dgram",
  "tls",
  "vm",
  "worker_threads",
  "module",
  "inspector",
  "cluster",
];
const CODE_EXT = [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"];
/** A19.4: the services modules learn may import. */
const CHAIN_MODULES = ["config.ts", "idl.ts", "cluster.ts", "solana.ts", "types.ts"].map(
  (f) => `services/common/src/${f}`,
);
/**
 * A19 item 6: the services modules the chain zone may reach, pinned: exactly the static closure of the five
 * (checked against the repo below, so a new import in services/common shows up here).
 */
const CHAIN_ALLOWLIST = [
  "services/common/src/cluster.ts",
  "services/common/src/config.ts",
  "services/common/src/idl.ts",
  "services/common/src/log.ts",
  "services/common/src/refusal.ts",
  "services/common/src/solana.ts",
  "services/common/src/types.ts",
];
/** A19.4: the packages those services modules may reach. */
const CHAIN_PACKAGES = ["@solana/web3.js", "@anchor-lang/core"];
/** A19 item 6: names learn.ts and the chain zone may use (still forbidden everywhere else). */
const CHAIN_NAMES = ["Connection", "RPC_URL"];
const FORBIDDEN_CALLS: [RegExp, string][] = [
  [/\brequire\s*\(/, "require("],
  [/getBuiltinModule/, "getBuiltinModule"],
  [/\bFunction\s*\(/, "Function("],
  [/\beval\s*\(/, "eval("],
];
const FORBIDDEN_NAMES = [
  "Keypair",
  "Connection",
  "loadKeypairFile",
  "RPC_URL",
  "sendRawTransaction",
  "@solana",
];

/** Import specifiers of a module: static import/export-from, side-effect imports, import(…). */
export function specifiers(text: string): { spec: string; literal: boolean }[] {
  const out: { spec: string; literal: boolean }[] = [];
  const re =
    /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?[^;"'`]*?\s*from\s*["']([^"']+)["']|(?:^|\n)\s*import\s*["']([^"']+)["']/g;
  for (const m of text.matchAll(re)) out.push({ spec: m[1] ?? m[2]!, literal: true });
  for (const m of text.matchAll(/\bimport\s*\(\s*([^)]*)\)/g)) {
    const lit = /^["']([^"']+)["']$/.exec(m[1]!.trim());
    out.push(
      lit === null ? { spec: m[1]!.trim(), literal: false } : { spec: lit[1]!, literal: true },
    );
  }
  return out;
}

/** Static import specifiers only (no import(): what loads when the module loads). */
export function staticSpecifiers(text: string): string[] {
  const re =
    /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?[^;"'`]*?\s*from\s*["']([^"']+)["']|(?:^|\n)\s*import\s*["']([^"']+)["']/g;
  return [...text.matchAll(re)].map((m) => m[1] ?? m[2]!);
}
/** Repo-local static closure (relative static imports only) of `entries`, resolved paths. */
export function staticClosure(entries: string[]): Set<string> {
  const seen = new Set<string>();
  const queue = entries.filter((f) => existsSync(f));
  while (queue.length > 0) {
    const f = queue.shift()!;
    if (seen.has(f)) continue;
    seen.add(f);
    for (const spec of staticSpecifiers(readFileSync(f, "utf8")))
      if (spec.startsWith(".")) {
        const t = resolve(dirname(f), spec);
        if (existsSync(t)) queue.push(t);
      }
  }
  return seen;
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (lstatSync(p).isDirectory()) out.push(...walkFiles(p));
    else out.push(p);
  }
  return out.sort();
}
const under = (p: string, root: string) => p === root || p.startsWith(root + sep);

/**
 * A19 item 6: the chain zone: the tool modules learn.ts loads by a literal dynamic import(), with their
 * tool-local static closure, minus every module in the static closure of cli.ts or create-check.ts.
 */
export function chainZone(toolDir: string): Set<string> {
  const learn = join(toolDir, "learn.ts");
  if (!existsSync(learn)) return new Set();
  const targets = [
    ...readFileSync(learn, "utf8").matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g),
  ]
    .map((m) => resolve(toolDir, m[1]!))
    .filter((t) => under(t, toolDir) && existsSync(t));
  const local = (set: Set<string>) => new Set([...set].filter((f) => under(f, toolDir)));
  const others = staticClosure([join(toolDir, "cli.ts"), join(toolDir, "create-check.ts")]);
  const out = new Set<string>();
  for (const f of local(staticClosure(targets))) if (!others.has(f) && f !== learn) out.add(f);
  return out;
}

/**
 * PO1 (§11.14 A1) violations for a tool directory: forbidden calls in any file, and the transitive
 * import graph from every code file in it (cli.ts first). A19 item 6: learn's part may import the
 * chain modules (see the header).
 */
export function po1Violations(
  toolDir: string,
  roots: { oracle: string; repo: string } = { oracle: ORACLE_ROOT, repo: REPO_ROOT },
): string[] {
  const bad: string[] = [];
  const files = walkFiles(toolDir);
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    for (const [re, what] of FORBIDDEN_CALLS)
      if (re.test(text)) bad.push(`${relative(toolDir, f)}: ${what}`);
  }
  const code = files.filter((f) => CODE_EXT.includes(extname(f)));
  const start = join(toolDir, "cli.ts");
  const queue = [...(existsSync(start) ? [start] : []), ...code.filter((f) => f !== start)];
  const seen = new Set<string>();
  const adminDir = join(roots.oracle, "src", "admin");
  const servicesDir = join(roots.repo, "services");
  const commonDir = join(servicesDir, "common", "src");
  const chainOk = chainZone(toolDir);
  const relOf = (p: string) => relative(roots.repo, p).split(sep).join("/");
  while (queue.length > 0) {
    const f = queue.shift()!;
    if (seen.has(f)) continue;
    seen.add(f);
    const own = under(f, toolDir);
    const where = relative(roots.repo, f);
    const text = readFileSync(f, "utf8");
    // A19.4: a chain module (reached only from learn's part) and what it imports
    if (under(f, servicesDir)) {
      for (const { spec, literal } of specifiers(text)) {
        if (!literal) bad.push(`${where}: non-literal import(${spec})`);
        else if (!spec.startsWith(".")) {
          const builtin = spec.replace(/^node:/, "").split("/")[0]!;
          if (spec.startsWith("node:") || !spec.includes("/") || spec.startsWith("@")) {
            if (BANNED_BUILTINS.includes(builtin) && !spec.startsWith("@"))
              bad.push(`${where}: built-in ${spec}`);
            else if (!spec.startsWith("node:") && !CHAIN_PACKAGES.includes(spec))
              bad.push(`${where}: package ${spec}`);
          } else bad.push(`${where}: package ${spec}`);
        } else {
          const t = resolve(dirname(f), spec);
          const rel = relOf(t);
          if (!under(t, commonDir) || !CHAIN_ALLOWLIST.includes(rel))
            bad.push(`${where}: services module ${rel} (not in the A19 allowlist)`);
          else if (!existsSync(t)) bad.push(`${where}: missing module ${rel}`);
          else queue.push(t);
        }
      }
      continue;
    }
    for (const { spec, literal } of specifiers(text)) {
      if (!literal) {
        bad.push(`${where}: non-literal import(${spec})`);
        continue;
      }
      if (spec.startsWith("node:") || !spec.startsWith(".")) {
        const builtin = spec.replace(/^node:/, "").split("/")[0]!;
        if (spec.startsWith("@solana/")) bad.push(`${where}: ${spec}`);
        else if (spec.startsWith("node:")) {
          if (own && !TOOL_BUILTINS.includes(spec)) bad.push(`${where}: built-in ${spec}`);
          if (BANNED_BUILTINS.includes(builtin)) bad.push(`${where}: built-in ${spec}`);
        } else if (spec !== "yaml") bad.push(`${where}: package ${spec}`);
        continue;
      }
      const target = resolve(dirname(f), spec);
      const rel = relative(roots.repo, target).split(sep).join("/");
      if (under(target, servicesDir)) {
        if (chainOk.has(f) && CHAIN_MODULES.includes(rel) && existsSync(target)) queue.push(target);
        else bad.push(`${where}: services module ${rel}`);
      } else if (under(target, adminDir)) bad.push(`${where}: oracle/src/admin module ${rel}`);
      else if (/(^|\/)keys\/|signer|keyd/.test(rel)) bad.push(`${where}: key/signer module ${rel}`);
      else if (!existsSync(target)) bad.push(`${where}: missing module ${rel}`);
      else if (own && !under(target, toolDir) && !under(target, join(roots.oracle, "src")))
        bad.push(`${where}: outside the tool and oracle/src: ${rel}`);
      else queue.push(target);
    }
  }
  return bad;
}

/** PO1 forbidden names per tool file; learn.ts and the chain zone (A19 item 6) may name Connection, RPC_URL. */
export function nameViolations(toolDir: string): string[] {
  const bad: string[] = [];
  const chainOk = chainZone(toolDir);
  chainOk.add(join(toolDir, "learn.ts"));
  for (const f of walkFiles(toolDir).filter((x) => CODE_EXT.includes(extname(x)))) {
    const text = readFileSync(f, "utf8");
    for (const w of FORBIDDEN_NAMES)
      if (text.includes(w) && !(chainOk.has(f) && CHAIN_NAMES.includes(w)))
        bad.push(`${relative(toolDir, f)} names ${w}`);
  }
  return bad;
}

describe("§11.14 A1 regression: the PO1 checker catches planted violations", () => {
  /** A fake repo: <repo>/oracle/tools/opening-odds, <repo>/oracle/src, <repo>/services. */
  function plant(files: Record<string, string>): {
    tool: string;
    roots: { oracle: string; repo: string };
  } {
    const repo = makeTmpDir("po1");
    const oracle = join(repo, "oracle");
    const tool = join(oracle, "tools", "opening-odds");
    for (const [p, text] of Object.entries(files)) {
      const full = join(repo, p);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, text);
    }
    mkdirSync(tool, { recursive: true });
    return { tool, roots: { oracle, repo } };
  }
  const T = "oracle/tools/opening-odds";
  it("a clean tree passes", () => {
    const p = plant({
      [`${T}/cli.ts`]:
        'import { a } from "./helper.ts";\nimport { readFileSync } from "node:fs";\n',
      [`${T}/helper.ts`]: 'import { b } from "../../src/days.ts";\nexport const a = b;\n',
      "oracle/src/days.ts":
        'import { parse } from "yaml";\nimport { join } from "node:path";\nexport const b = 1;\n',
    });
    assert.deepEqual(po1Violations(p.tool, p.roots), []);
  });
  it("@solana/web3.js imported through a helper (two hops into oracle/src) is caught", () => {
    const p = plant({
      [`${T}/cli.ts`]: 'import { a } from "./helper.ts";\n',
      [`${T}/helper.ts`]: 'export { b as a } from "../../src/util.ts";\n',
      "oracle/src/util.ts": 'import { Keyless } from "./deep.ts";\nexport const b = Keyless;\n',
      "oracle/src/deep.ts":
        'import { PublicKey } from "@solana/web3.js";\nexport const Keyless = PublicKey;\n',
    });
    assert.ok(po1Violations(p.tool, p.roots).some((v) => v.includes("@solana/web3.js")));
  });
  it("oracle/src/admin/**, services/**, signer/keyd paths and other packages are caught", () => {
    const p = plant({
      [`${T}/cli.ts`]:
        'import { x } from "../../src/admin/shared.ts";\nimport { y } from "../../../services/common/src/a.ts";\n' +
        'import { z } from "../../src/signer/sign.ts";\nimport { w } from "../../src/keyd/k.ts";\nimport q from "lodash";\n',
      "oracle/src/admin/shared.ts": "export const x = 1;\n",
      "services/common/src/a.ts": "export const y = 1;\n",
      "oracle/src/signer/sign.ts": "export const z = 1;\n",
      "oracle/src/keyd/k.ts": "export const w = 1;\n",
    });
    const v = po1Violations(p.tool, p.roots).join("\n");
    for (const w of ["oracle/src/admin", "services module", "signer", "keyd", "package lodash"])
      assert.ok(v.includes(w), `${w} not caught:\n${v}`);
  });
  it("a .js sibling is scanned (require, and its imports)", () => {
    const p = plant({
      [`${T}/cli.ts`]: "export const ok = 1;\n",
      [`${T}/sneaky.js`]: 'const s = require("@solana/web3.js");\n',
      [`${T}/other.mjs`]: 'import { Connection } from "@solana/web3.js";\n',
    });
    const v = po1Violations(p.tool, p.roots).join("\n");
    assert.ok(v.includes("sneaky.js: require("), v);
    assert.ok(v.includes("other.mjs") && v.includes("@solana/web3.js"), v);
  });
  it("getBuiltinModule, Function(, eval( and a non-literal import() are caught in any file", () => {
    const p = plant({
      [`${T}/cli.ts`]: 'const m = process.getBuiltinModule("node:child_process");\n',
      [`${T}/a.ts`]: 'const f = new Function("return 1");\n',
      [`${T}/b.ts`]: 'eval("1");\nconst n = "x";\nawait import(n);\n',
      [`${T}/notes.txt`]: "eval(1)\n",
    });
    const v = po1Violations(p.tool, p.roots).join("\n");
    for (const w of [
      "cli.ts: getBuiltinModule",
      "a.ts: Function(",
      "b.ts: eval(",
      "notes.txt: eval(",
      "non-literal import(n)",
    ])
      assert.ok(v.includes(w), `${w} not caught:\n${v}`);
  });
  it("tool modules may use only node:crypto, node:fs, node:path; nobody may use child_process", () => {
    const p = plant({
      [`${T}/cli.ts`]: 'import { x } from "node:os";\nimport { y } from "../../src/u.ts";\n',
      "oracle/src/u.ts": 'import { spawn } from "node:child_process";\nexport const y = spawn;\n',
    });
    const v = po1Violations(p.tool, p.roots).join("\n");
    assert.ok(v.includes("built-in node:os"), v);
    assert.ok(v.includes("built-in node:child_process"), v);
  });
});

describe("A19.4 / item 6 regression: only the dynamically loaded chain zone may reach the chain modules", () => {
  function plant(files: Record<string, string>): {
    tool: string;
    roots: { oracle: string; repo: string };
  } {
    const repo = makeTmpDir("po1-a19");
    const oracle = join(repo, "oracle");
    const tool = join(oracle, "tools", "opening-odds");
    for (const [p, text] of Object.entries(files)) {
      const full = join(repo, p);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, text);
    }
    return { tool, roots: { oracle, repo } };
  }
  const T = "oracle/tools/opening-odds";
  const C = "services/common/src";
  const S = "../../../services/common/src";
  const common = {
    [`${C}/idl.ts`]:
      'import anchor from "@anchor-lang/core";\nimport { PublicKey } from "@solana/web3.js";\nimport { R } from "./refusal.ts";\nimport type { M } from "./types.ts";\nexport const i = 1;\n',
    [`${C}/solana.ts`]: 'export { Connection, PublicKey } from "@solana/web3.js";\n',
    [`${C}/cluster.ts`]:
      'import { L } from "./log.ts";\nimport { R } from "./refusal.ts";\nexport const c = 1;\n',
    [`${C}/config.ts`]: 'import { R } from "./refusal.ts";\nexport const g = 1;\n',
    [`${C}/types.ts`]: 'import type { PublicKey } from "@solana/web3.js";\nexport type M = 1;\n',
    [`${C}/log.ts`]: 'import { R } from "./refusal.ts";\nexport const L = 1;\n',
    [`${C}/refusal.ts`]: "export class R {}\n",
    [`${C}/keys.ts`]: "export const k = 1;\n",
    [`${C}/other.ts`]: "export const o = 1;\n",
  };
  const cli =
    'import { l } from "./learn.ts";\nimport { a } from "./attach.ts";\nimport { f } from "./fitcmd.ts";\n';
  const chain =
    `import { Connection } from "${S}/solana.ts";\nimport type { M } from "${S}/types.ts";\n` +
    `import { g } from "${S}/config.ts";\nimport { i } from "${S}/idl.ts";\nimport { c } from "${S}/cluster.ts";\n` +
    "export const url = process.env.RPC_URL;\nexport const r = Connection;\n";
  const base = {
    ...common,
    [`${T}/cli.ts`]: cli,
    [`${T}/attach.ts`]: 'import { s } from "./shared.ts";\nexport const a = s;\n',
    [`${T}/fitcmd.ts`]: "export const f = 1;\n",
    [`${T}/shared.ts`]: "export const s = 1;\n",
    [`${T}/learn.ts`]:
      'import { s } from "./shared.ts";\nexport async function l() {\n  const m = await import("./chain.ts");\n  return m.r;\n}\n',
    [`${T}/chain.ts`]: chain,
  };
  it("a clean tree passes: learn.ts loads chain.ts by import(); chain.ts imports the five, names Connection, RPC_URL", () => {
    const p = plant(base);
    assert.deepEqual(po1Violations(p.tool, p.roots), []);
    assert.deepEqual(nameViolations(p.tool), []);
    assert.deepEqual(
      [...chainZone(p.tool)].map((f) => relative(p.tool, f)),
      ["chain.ts"],
    );
  });
  it("learn.ts importing a chain module statically, or chain.ts imported statically by learn.ts, is caught", () => {
    const p = plant({
      ...base,
      [`${T}/learn.ts`]: `import { s } from "./shared.ts";\nimport { g } from "${S}/config.ts";\nimport { r } from "./chain.ts";\nexport const l = r;\n`,
    });
    const v = po1Violations(p.tool, p.roots).join("\n");
    assert.ok(v.includes("learn.ts: services module services/common/src/config.ts"), v);
    assert.ok(v.includes("chain.ts: services module services/common/src/solana.ts"), v);
  });
  it("attach.ts, a shared module or cli.ts importing a chain module is caught", () => {
    const p = plant({
      ...base,
      [`${T}/cli.ts`]: cli + `import { x } from "${S}/solana.ts";\n`,
      [`${T}/attach.ts`]: `import { s } from "./shared.ts";\nimport { i } from "${S}/idl.ts";\nexport const a = s;\n`,
      [`${T}/shared.ts`]: `import { g } from "${S}/config.ts";\nexport const s = 1;\n`,
    });
    const v = po1Violations(p.tool, p.roots).join("\n");
    for (const w of [
      "attach.ts: services module services/common/src/idl.ts",
      "shared.ts: services module services/common/src/config.ts",
      "cli.ts: services module services/common/src/solana.ts",
    ])
      assert.ok(v.includes(w), `${w} not caught:\n${v}`);
  });
  it("the chain zone importing keys.ts or another services module, or a chain module reaching one, is caught", () => {
    const p = plant({
      ...base,
      [`${C}/cluster.ts`]:
        'import { k } from "./keys.ts";\nimport { o } from "./other.ts";\nexport const c = 1;\n',
      [`${T}/chain.ts`]:
        chain +
        `import { k } from "${S}/keys.ts";\nimport { o } from "${S}/other.ts";\nimport { w } from "@solana/web3.js";\n`,
    });
    const v = po1Violations(p.tool, p.roots).join("\n");
    for (const w of [
      "chain.ts: services module services/common/src/keys.ts",
      "chain.ts: services module services/common/src/other.ts",
      "cluster.ts: services module services/common/src/keys.ts",
      "cluster.ts: services module services/common/src/other.ts",
      "chain.ts: @solana/web3.js",
    ])
      assert.ok(v.includes(w), `${w} not caught:\n${v}`);
  });
  it("Connection or RPC_URL outside learn.ts and the chain zone, and Keypair anywhere, are caught", () => {
    const p = plant({
      ...base,
      [`${T}/attach.ts`]: "const u = process.env.RPC_URL;\nexport const a = 1;\n",
      [`${T}/chain.ts`]: chain + "const k = Keypair.generate();\n",
    });
    const v = nameViolations(p.tool).join("\n");
    assert.ok(v.includes("attach.ts names RPC_URL"), v);
    assert.ok(v.includes("chain.ts names Keypair"), v);
    assert.ok(!v.includes("chain.ts names Connection"), v);
  });
});

describe("A19 item 6: the tool's static closures and the pinned allowlist", () => {
  const rel = (f: string) => relative(REPO_ROOT, f).split(sep).join("/");
  it("the allowlist is exactly the static closure of config, idl, cluster, solana and types", () => {
    const five = ["config.ts", "idl.ts", "cluster.ts", "solana.ts", "types.ts"].map((f) =>
      join(REPO_ROOT, "services", "common", "src", f),
    );
    assert.deepEqual([...staticClosure(five)].map(rel).sort(), CHAIN_ALLOWLIST);
  });
  it("the static closure of cli.ts (price, attach, fit, learn.ts) and of create-check.ts has no services module", () => {
    for (const entry of ["cli.ts", "create-check.ts"]) {
      const files = [...staticClosure([join(TOOL_DIR, entry)])].map(rel);
      assert.deepEqual(
        files.filter((f) => f.startsWith("services/")),
        [],
        entry,
      );
    }
  });
  it("learn.ts loads a learn-only module by import(), and that module reaches the chain modules", () => {
    const zone = chainZone(TOOL_DIR);
    assert.ok(zone.size > 0, "learn.ts has no literal import() of a learn-only tool module");
    const reached = [...staticClosure([...zone])].map(rel);
    assert.ok(
      CHAIN_MODULES.some((m) => reached.includes(m)),
      `the chain zone (${[...zone].map(rel).join(", ")}) reaches none of ${CHAIN_MODULES.join(", ")}`,
    );
  });
  it("the chain zone is reached only by learn.ts's dynamic import(), and its static closure in services is the allowlist", () => {
    const zone = chainZone(TOOL_DIR);
    assert.ok(zone.size > 0, "learn.ts has no literal import() of a learn-only tool module");
    const toolCode = walkFiles(TOOL_DIR).filter((f) => CODE_EXT.includes(extname(f)));
    for (const f of toolCode) {
      const text = readFileSync(f, "utf8");
      // statically imported only by other chain-zone modules
      for (const spec of staticSpecifiers(text)) {
        if (!spec.startsWith(".")) continue;
        const t = resolve(dirname(f), spec);
        if (zone.has(t))
          assert.ok(zone.has(f), `${rel(f)} statically imports the chain module ${rel(t)}`);
      }
      // dynamically imported only by learn.ts
      for (const m of text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) {
        const t = resolve(dirname(f), m[1]!);
        if (zone.has(t))
          assert.equal(rel(f), rel(join(TOOL_DIR, "learn.ts")), `${rel(f)} loads ${rel(t)}`);
      }
    }
    const services = [...staticClosure([...zone])]
      .map(rel)
      .filter((f) => f.startsWith("services/"));
    assert.deepEqual(services.sort(), CHAIN_ALLOWLIST);
  });
  it("fit lives outside learn.ts", () => {
    const text = readFileSync(join(TOOL_DIR, "learn.ts"), "utf8");
    assert.ok(!/\bfunction\s+runFit\b|\brunFit\s*=/.test(text), "learn.ts defines runFit");
    const cli = readFileSync(join(TOOL_DIR, "cli.ts"), "utf8");
    const from = /import\s*\{[^}]*\brunFit\b[^}]*\}\s*from\s*["']([^"']+)["']/.exec(cli)?.[1];
    assert.ok(from !== undefined, "cli.ts does not import runFit");
    assert.notEqual(from, "./learn.ts", "cli.ts imports runFit from learn.ts");
  });
});

describe("test 18 / PO1 (§11.14 A1): oracle/tools/opening-odds", () => {
  it("the §11.1 modules (and files.ts, A1) exist", () => {
    for (const f of FILES) assert.ok(existsSync(join(TOOL_DIR, f)), `missing ${f}`);
  });
  it("the transitive import graph is keyless and chain-free; no forbidden call in any file", () => {
    assert.deepEqual(po1Violations(TOOL_DIR), []);
  });
  it("the tool no longer imports oracle/src/admin/shared.ts (A1)", () => {
    for (const f of walkFiles(TOOL_DIR).filter((x) => CODE_EXT.includes(extname(x))))
      assert.ok(!readFileSync(f, "utf8").includes("admin/shared"), relative(TOOL_DIR, f));
  });
  it("no module names Keypair, Connection, loadKeypairFile, RPC_URL, sendRawTransaction, @solana (A19: learn's part may name Connection, RPC_URL)", () => {
    assert.deepEqual(nameViolations(TOOL_DIR), []);
  });
  it("no module reads a key file or .env", () => {
    for (const f of walkFiles(TOOL_DIR).filter((x) => CODE_EXT.includes(extname(x)))) {
      const text = readFileSync(f, "utf8");
      for (const w of [
        /["'`][^"'`]*keys\/[^"'`]*["'`]/,
        /["'`][^"'`]*\.env["'`]/,
        /keypair/i,
        /CREDENTIALS_DIRECTORY/,
      ])
        assert.ok(!w.test(text), `${relative(TOOL_DIR, f)} matches ${String(w)}`);
    }
  });
  it("cli.ts runs only when executed (import.meta.main) through its own toolMain (A1)", () => {
    const text = readFileSync(join(TOOL_DIR, "cli.ts"), "utf8");
    assert.match(text, /if \(import\.meta\.main\)/);
    assert.match(text, /toolMain\(/);
    assert.ok(!text.includes("cliMain("), "cliMain (admin/shared.ts) is no longer used");
  });
});
