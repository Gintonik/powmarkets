// docs/oracle.md §20.19 "Tests: … the decimal-string mm conversion (floor, never a float on the path) … and that no
// test or tool makes a network request to measurement-api.slf.ch". Static checks over the repo:
//  1. No float on the path: every slf-imis function/const in oracle/src (name containing slf, any case) is free of
//     parseFloat, Number.parseFloat, Math.floor/round/trunc/ceil, toFixed and toPrecision, and a JSON.parse inside it
//     must use a reviver (a second argument).
//  2. oracle/src: a file that names an SLF URL ("https://measurement-api.slf.ch") does no network itself (no fetch(),
//     no node:http/https/net/tls/dns, no child processes); requests go through fetch.ts.
//  3. oracle/test, tools, scripts, services: a file that mentions measurement-api.slf.ch imports no network module
//     (http/https/http2/net/tls/dns/dgram/undici), calls no bare fetch(), runs no curl/wget; and every slf-imis test
//     file (name containing "slf") stubs globalThis.fetch (installOfflineFetch). Older tests that only use an SLF URL
//     as data in pure functions (sources.test.ts, stations/*.test.ts) are not required to stub; a child process
//     (station-setup-cli.test.ts runs export-pick) is not a network request by itself.
// Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { ORACLE_ROOT, REPO_ROOT } from "../../helpers/paths.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "target", "fixtures", "golden"]);
const EXT = /\.(ts|js|mjs|cjs|sh|py)$/;
function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    const s = statSync(p);
    if (s.isDirectory()) walk(p, out);
    else if (EXT.test(name)) out.push(p);
  }
  return out;
}
/** The text without // line comments and block comments (strings are kept). */
const code = (t: string): string =>
  t
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split(/\r?\n/)
    .map((l) => l.replace(/(^|[^:"'`])\/\/.*$/, "$1"))
    .join("\n");

const NET_IMPORTS = /["'](node:)?(http|https|http2|net|tls|dns|dgram|child_process|undici)["']/;
const BARE_FETCH = /(^|[^.\w])fetch\s*\(/m;
const SHELL_NET = /\b(curl|wget|nc|httpie)\s/;
/** An import/require of a network module (not just the string "http", e.g. an error kind compared in a test). */
const TEST_NET_IMPORTS =
  /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](node:)?(http|https|http2|net|tls|dns|dgram|undici)["']/;
const rel = (p: string) => relative(REPO_ROOT, p);

/**
 * The bodies of every top-level `function <name>` / `const <name> =` whose name contains "slf" (any case), by brace
 * matching from the first "{" (or to the end of the statement for an arrow without braces).
 */
function slfRegions(text: string): { name: string; body: string }[] {
  const c = code(text);
  const out: { name: string; body: string }[] = [];
  const re =
    /^(?:export\s+)?(?:async\s+)?(?:function\s+([A-Za-z_$][\w$]*)|const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=)/gm;
  for (let m = re.exec(c); m !== null; m = re.exec(c)) {
    const name = m[1] ?? m[2]!;
    if (!/slf/i.test(name)) continue;
    const i = m.index + m[0].length;
    const semi = c.indexOf(";\n", i);
    const brace = c.indexOf("{", i);
    if (brace < 0 || (semi >= 0 && semi < brace)) {
      out.push({ name, body: c.slice(i, semi < 0 ? c.length : semi) });
      continue;
    }
    let depth = 0;
    let j = brace;
    for (; j < c.length; j++) {
      if (c[j] === "{") depth++;
      else if (c[j] === "}" && --depth === 0) break;
    }
    out.push({ name, body: c.slice(i, j + 1) });
  }
  return out;
}

describe("§20.19 static: no float on the slf-imis depth path", () => {
  const files = walk(join(ORACLE_ROOT, "src"));
  const regions = files.flatMap((f) =>
    slfRegions(readFileSync(f, "utf8")).map((r) => ({ ...r, file: rel(f) })),
  );
  it("the slf-imis reader exists in src (at least one function named …slf… in depth-readers.ts)", () => {
    assert.ok(
      regions.some((r) => r.file.endsWith(join("src", "depth-readers.ts")) && r.body.length > 50),
      regions.map((r) => `${r.file}:${r.name}`).join("\n") || "no slf function in src",
    );
  });
  it("no slf-imis function uses parseFloat, Math.floor/round/trunc/ceil, toFixed or toPrecision", () => {
    // (an integer `× 10` of the integer part is the spec's own rule and allowed; the float operations are not)
    const FLOAT = /\bparseFloat\b|\bMath\.(floor|round|trunc|ceil)\b|\.toFixed\(|\.toPrecision\(/;
    const bad = regions
      .filter((r) => FLOAT.test(r.body))
      .map((r) => `${r.file}:${r.name}: ${FLOAT.exec(r.body)![0]}`);
    assert.deepEqual(bad, []);
  });
  it("a JSON.parse inside an slf-imis function has a reviver (raw source text access), never a bare parse", () => {
    const bad: string[] = [];
    for (const r of regions)
      for (const m of r.body.matchAll(/JSON\.parse\s*\(/g)) {
        // find the matching ")" and require a top-level "," inside
        let depth = 0;
        let comma = false;
        for (let j = m.index + m[0].length - 1; j < r.body.length; j++) {
          const ch = r.body[j];
          if (ch === "(" || ch === "[" || ch === "{") depth++;
          else if (ch === ")" || ch === "]" || ch === "}") {
            if (--depth === 0) break;
          } else if (ch === "," && depth === 1) comma = true;
        }
        if (!comma) bad.push(`${r.file}:${r.name}`);
      }
    assert.deepEqual(bad, []);
  });
});

describe("§20.19 static: src builds measurement-api.slf.ch URLs but never fetches them itself", () => {
  const files = walk(join(ORACLE_ROOT, "src")).filter((f) =>
    readFileSync(f, "utf8").includes("https://measurement-api.slf.ch"),
  );
  it("at least one src file builds the §20.19 endpoint (slfImisEndpointFor exists)", () => {
    assert.ok(
      files.some((f) => readFileSync(f, "utf8").includes("/public/api/imis/station/")),
      files.map(rel).join(", ") || "no src file names https://measurement-api.slf.ch",
    );
  });
  it("no src file that names an SLF URL does network itself", () => {
    const bad: string[] = [];
    for (const f of files) {
      const c = code(readFileSync(f, "utf8"));
      if (NET_IMPORTS.test(c) || BARE_FETCH.test(c) || SHELL_NET.test(c)) bad.push(rel(f));
    }
    assert.deepEqual(bad, []);
  });
  it("no src file names the forbidden endpoints (/daily-snow, the all-stations /imis/measurements)", () => {
    const bad: string[] = [];
    for (const f of walk(join(ORACLE_ROOT, "src"))) {
      const c = code(readFileSync(f, "utf8"));
      if (
        /measurement-api\.slf\.ch[^"'`\s]*daily-snow/.test(c) ||
        /\/public\/api\/imis\/measurements\b/.test(c)
      )
        bad.push(rel(f));
    }
    assert.deepEqual(bad, []);
  });
});

describe("§20.19 static: no test, tool or script makes a request to measurement-api.slf.ch", () => {
  const roots = [
    join(ORACLE_ROOT, "test"),
    join(ORACLE_ROOT, "tools"),
    join(ORACLE_ROOT, "scripts"),
    join(REPO_ROOT, "scripts"),
    join(REPO_ROOT, "services"),
    join(REPO_ROOT, "tests"),
  ];
  const self = new URL(import.meta.url).pathname;
  const files = roots
    .flatMap((r) => walk(r))
    .filter((f) => f !== self && !f.endsWith(join("helpers", "readers.ts")))
    .filter((f) => /measurement-api\.slf\.ch/i.test(readFileSync(f, "utf8")));
  it("files mentioning measurement-api.slf.ch have no network primitive", () => {
    const bad: string[] = [];
    for (const f of files) {
      const c = code(readFileSync(f, "utf8"));
      const why = [
        TEST_NET_IMPORTS.test(c) ? "network import" : "",
        BARE_FETCH.test(c) ? "fetch(" : "",
        SHELL_NET.test(c) ? "curl/wget" : "",
        /\bsystemLookup\b/.test(c) ? "systemLookup" : "",
        /globalThis\.fetch\s*\(|[:(,]\s*globalThis\.fetch\b|=\s*globalThis\.fetch\b/.test(c)
          ? "globalThis.fetch"
          : "",
      ].filter((x) => x !== "");
      if (why.length > 0) bad.push(`${rel(f)}: ${why.join(", ")}`);
    }
    assert.deepEqual(bad, []);
  });
  it("every slf-imis *.test.ts stubs globalThis.fetch (installOfflineFetch)", () => {
    const bad = walk(join(ORACLE_ROOT, "test"))
      .filter((f) => f.endsWith(".test.ts") && /slf/i.test(f.split(/[/]/).pop()!))
      .filter((f) => !readFileSync(f, "utf8").includes("installOfflineFetch("))
      .map(rel);
    assert.deepEqual(bad, []);
  });
  it("this check sees the slf-imis test helper (it is not vacuous)", () => {
    assert.ok(
      files.some((f) => f.endsWith(join("helpers", "slf-imis.ts"))),
      files.map(rel).join("\n"),
    );
  });
});
