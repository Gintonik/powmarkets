// docs/oracle.md §20.23 static rules. Written from the spec only.
//  1. The LWD SMET part of oracle/src/depth-readers.ts (its section) makes no float on the value path (no parseFloat,
//     toFixed, Math.round/floor/ceil/trunc, Number(token) * 10) and imports nothing from node (own gunzip, O49).
//  2. oracle/src: a file that names wiski.tirol.gv.at or lawinen.at does no network itself (it only builds URLs); the
//     robots-disallowed hosts lawine.tirol.gv.at and hydro.tirol.gv.at appear in src only in sources.ts (the credit
//     link prefix), never as a request target anywhere else (tools, scripts).
//  3. oracle/test, tools, scripts, services: a file that mentions either host has no network primitive, and every
//     *.test.ts that mentions it stubs globalThis.fetch (installOfflineFetch).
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
    if (statSync(p).isDirectory()) walk(p, out);
    else if (EXT.test(name)) out.push(p);
  }
  return out;
}
const code = (t: string): string =>
  t
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split(/\r?\n/)
    .map((l) => l.replace(/(^|[^:"'`])\/\/.*$/, "$1"))
    .join("\n");
const NET_IMPORTS = /["'](node:)?(http|https|http2|net|tls|dns|dgram|child_process|undici)["']/;
const BARE_FETCH = /(^|[^.\w])fetch\s*\(/m;
const SHELL_NET = /\b(curl|wget|nc|httpie)\s/;
const HOST_RE = /wiski\.tirol\.gv\.at|lawinen\.at/i;
const DISALLOWED_RE = /lawine\.tirol\.gv\.at|hydro\.tirol\.gv\.at/i;
const rel = (p: string) => relative(REPO_ROOT, p);

function lwdSection(): string {
  const text = readFileSync(join(ORACLE_ROOT, "src", "depth-readers.ts"), "utf8");
  const at = text.search(/export\s+function\s+lwdSmetDepth\b/);
  assert.ok(at >= 0, "depth-readers.ts has no export function lwdSmetDepth");
  const header = /^\/\/ -{8,}.*$/gm;
  let start = 0;
  let end = text.length;
  for (const m of text.matchAll(header)) {
    if (m.index < at) start = m.index;
    else if (m.index > at) {
      end = m.index;
      break;
    }
  }
  return code(text.slice(start, end));
}
const FLOAT: [RegExp, string][] = [
  [/\bparseFloat\b/, "parseFloat"],
  [/\.toFixed\b/, "toFixed"],
  [/\.toPrecision\b/, "toPrecision"],
  [/\bMath\s*\.\s*(round|floor|ceil|trunc|fround)\b/, "Math.round/floor/ceil/trunc"],
  [
    /\bNumber\s*\([^)]*\b(value|VALUE|tok|token|raw|m)\w*\b[^)]*\)\s*\*\s*1000?\b/,
    "Number(token) * 10(00)",
  ],
  [/\bparseInt\s*\([^)]*\./, "parseInt of a decimal"],
];
const floatUses = (t: string): string[] => FLOAT.filter(([re]) => re.test(t)).map(([, n]) => n);

describe("§20.23 static: the LWD SMET reader makes no float and imports nothing from node", () => {
  it("the scan catches what it should (self-test)", () => {
    assert.deepEqual(floatUses("const mm = Math.floor(parseFloat(tok) * 1000);"), [
      "parseFloat",
      "Math.round/floor/ceil/trunc",
    ]);
    assert.deepEqual(floatUses("const mm = Number(token) * 1000;"), ["Number(token) * 10(00)"]);
    assert.deepEqual(floatUses("const x = (0.8).toFixed(3);"), ["toFixed"]);
    assert.deepEqual(floatUses("const mm = digitsValue(whole) * 1000 + digitsValue(frac);"), []);
  });
  it("the section is found and is not trivial", () => {
    const s = lwdSection();
    assert.ok(s.length > 3000, String(s.length));
    assert.ok(/lwdSmetDepth/.test(s) && /gunzipCapped/.test(s));
  });
  it("no float in the LWD SMET section", () => {
    assert.deepEqual(floatUses(lwdSection()), []);
  });
  it("depth-readers.ts has no node: import (the shared depth modules stay pure)", () => {
    const t = code(readFileSync(join(ORACLE_ROOT, "src", "depth-readers.ts"), "utf8"));
    assert.ok(!/from\s+["']node:/.test(t) && !/require\s*\(/.test(t));
  });
});

describe("§20.23 static: src builds the URLs but never fetches them; robots-disallowed hosts are never targets", () => {
  // fetch.ts is the one module that fetches; it names the consent hosts only in its guard list
  const src = walk(join(ORACLE_ROOT, "src")).filter((f) => !f.endsWith(join("src", "fetch.ts")));
  it("no src file that names a consent host does network itself", () => {
    const bad: string[] = [];
    for (const f of src.filter((x) => HOST_RE.test(readFileSync(x, "utf8")))) {
      const c = code(readFileSync(f, "utf8"));
      if (NET_IMPORTS.test(c) || BARE_FETCH.test(c) || SHELL_NET.test(c)) bad.push(rel(f));
    }
    assert.deepEqual(bad, []);
  });
  it("lawine.tirol.gv.at and hydro.tirol.gv.at appear in src only as the credit-link prefix in sources.ts", () => {
    const names = src
      .filter((f) => DISALLOWED_RE.test(readFileSync(f, "utf8")))
      .map((f) => rel(f).replaceAll("\\", "/"));
    assert.deepEqual(names, ["oracle/src/sources.ts"]);
    const t = readFileSync(join(ORACLE_ROOT, "src", "sources.ts"), "utf8");
    assert.ok(!/hydro\.tirol\.gv\.at/.test(t));
  });
  it("no tool or script names those hosts", () => {
    const bad = [
      join(ORACLE_ROOT, "tools"),
      join(ORACLE_ROOT, "scripts"),
      join(REPO_ROOT, "scripts"),
      join(REPO_ROOT, "services"),
    ]
      .flatMap((r) => walk(r))
      .filter((f) => DISALLOWED_RE.test(readFileSync(f, "utf8")))
      .map(rel);
    assert.deepEqual(bad, []);
  });
});

describe("§20.23 static: no test, tool or script makes a request to either host", () => {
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
    .filter((f) => HOST_RE.test(readFileSync(f, "utf8")));
  it("files mentioning a host have no network primitive", () => {
    const bad: string[] = [];
    for (const f of files) {
      const c = code(readFileSync(f, "utf8"));
      const why = [
        NET_IMPORTS.test(c) ? "network import" : "",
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
  it("every *.test.ts mentioning a host stubs globalThis.fetch (installOfflineFetch)", () => {
    const bad = files
      .filter((f) => f.endsWith(".test.ts"))
      .filter((f) => !readFileSync(f, "utf8").includes("installOfflineFetch("))
      .map(rel);
    assert.deepEqual(bad, []);
  });
  it("this check sees the lwd-smet test files (it is not vacuous)", () => {
    assert.ok(
      files.some((f) => f.endsWith(join("readers", "lwd-smet.test.ts"))),
      files.map(rel).join("\n"),
    );
  });
});
