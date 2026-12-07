// docs/oracle.md §20.18 "Tests: … and that no test or tool makes a network request to nwac.us" (development uses
// saved samples only, no polling, until the owner records NWAC's written consent). Static checks over the repo:
//  1. oracle/src: a file that names an nwac.us URL ("https://nwac.us") does no network itself (no fetch(), no
//     node:http/https/net/tls/dns, no child processes): the URL is only BUILT there (the reader's URL builder, the
//     loader's endpoint form, the attribution link) and every request goes through fetch.ts, which holds the
//     consent guard and never names an nwac.us URL.
//  2. oracle/test, oracle/tools, oracle/scripts, scripts/, services/: a file that mentions nwac.us has no network
//     primitive at all (no bare fetch(), globalThis.fetch only inside installOfflineFetch, no systemLookup, no
//     node:http/https/net/tls/dns, no child processes, no curl/wget).
//  3. Every *.test.ts that mentions nwac.us stubs globalThis.fetch (installOfflineFetch) so an accidental call fails.
// Written from the spec only.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { ORACLE_ROOT, REPO_ROOT } from "../../helpers/paths.ts";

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
/** The text without // line comments and block comments (good enough for these checks; strings are kept). */
const code = (t: string): string =>
  t
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split(/\r?\n/)
    .map((l) => l.replace(/(^|[^:"'`])\/\/.*$/, "$1"))
    .join("\n");

const NET_IMPORTS = /["'](node:)?(http|https|http2|net|tls|dns|dgram|child_process|undici)["']/;
const BARE_FETCH = /(^|[^.\w])fetch\s*\(/m;
const SHELL_NET = /\b(curl|wget|nc|httpie)\s/;

const rel = (p: string) => relative(REPO_ROOT, p);

describe("§20.18 static: src builds nwac.us URLs but never fetches them itself", () => {
  const files = walk(join(ORACLE_ROOT, "src")).filter((f) =>
    readFileSync(f, "utf8").includes("https://nwac.us"),
  );
  it("at least one src file builds the §20.18 URL (the reader's URL builder exists)", () => {
    assert.ok(
      files.some((f) =>
        readFileSync(f, "utf8").includes("nwac.us/weather/graph-data?stations=nwac%3A"),
      ),
      files.map(rel).join(", ") || "no src file names https://nwac.us",
    );
  });
  it("no src file that names an nwac.us URL does network itself", () => {
    const bad: string[] = [];
    for (const f of files) {
      const c = code(readFileSync(f, "utf8"));
      if (NET_IMPORTS.test(c) || BARE_FETCH.test(c) || SHELL_NET.test(c)) bad.push(rel(f));
    }
    assert.deepEqual(bad, []);
  });
  it("fetch.ts (the only network module) names no nwac.us URL, only the host for its consent guard", () => {
    const t = readFileSync(join(ORACLE_ROOT, "src", "fetch.ts"), "utf8");
    assert.ok(!t.includes("https://nwac.us"), "fetch.ts contains an nwac.us URL");
    assert.ok(t.includes("nwac.us"), "fetch.ts does not name nwac.us (no consent guard?)");
    assert.ok(t.includes("consent_missing"), "fetch.ts has no consent_missing refusal");
  });
});

describe("§20.18 static: no test, tool or script makes a request to nwac.us", () => {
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
    .filter((f) => /nwac\.us/i.test(readFileSync(f, "utf8")));
  it("files mentioning nwac.us have no network primitive", () => {
    const bad: string[] = [];
    for (const f of files) {
      const c = code(readFileSync(f, "utf8"));
      const why = [
        NET_IMPORTS.test(c) ? "network import" : "",
        BARE_FETCH.test(c) ? "fetch(" : "",
        SHELL_NET.test(c) ? "curl/wget" : "",
        /\bsystemLookup\b/.test(c) ? "systemLookup" : "",
        // used as a value or called (a stub assignment `globalThis.fetch = stub` is allowed)
        /globalThis\.fetch\s*\(|[:(,]\s*globalThis\.fetch\b|=\s*globalThis\.fetch\b/.test(c)
          ? "globalThis.fetch"
          : "",
      ].filter((x) => x !== "");
      if (why.length > 0) bad.push(`${rel(f)}: ${why.join(", ")}`);
    }
    assert.deepEqual(bad, []);
  });
  it("every *.test.ts mentioning nwac.us stubs globalThis.fetch (installOfflineFetch)", () => {
    const bad = files
      .filter((f) => f.endsWith(".test.ts"))
      .filter((f) => !readFileSync(f, "utf8").includes("installOfflineFetch("))
      .map(rel);
    assert.deepEqual(bad, []);
  });
  it("this check sees the nwac test files (it is not vacuous)", () => {
    assert.ok(
      files.some((f) => f.endsWith(join("readers", "nwac.test.ts"))),
      files.map(rel).join("\n"),
    );
  });
});
