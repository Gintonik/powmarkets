// docs/oracle.md §20.25 "Tests: … decimal-string mm (static no-float test) … and no network request to the host".
//  1. The depth value is read as an integer from the raw valore text ("engines static rule"): the ARPAV part of
//     oracle/src/depth-readers.ts (from its section start to the next section or the end) makes no float: no
//     parseFloat, Number.parseFloat, toFixed, toPrecision, Math.round/floor/ceil/trunc, and no Number() of a text that
//     can hold a '.', checked as: no Number( … ) whose argument names a value/token/raw variable followed by "* 10"
//     (the float-times-ten shortcut).
//  2. oracle/src: a file that names a api.arpa.veneto.it URL does no network itself (it only builds it).
//  3. oracle/test, tools, scripts, services: a file that mentions the host has no network primitive, and every
//     *.test.ts that mentions it stubs globalThis.fetch (installOfflineFetch).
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
/** The text without comments (strings kept). */
const code = (t: string): string =>
  t
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split(/\r?\n/)
    .map((l) => l.replace(/(^|[^:"'`])\/\/.*$/, "$1"))
    .join("\n");

const NET_IMPORTS = /["'](node:)?(http|https|http2|net|tls|dns|dgram|child_process|undici)["']/;
const BARE_FETCH = /(^|[^.\w])fetch\s*\(/m;
const SHELL_NET = /\b(curl|wget|nc|httpie)\s/;
const HOST_RE = /api\.arpa\.veneto\.it/i;
const rel = (p: string) => relative(REPO_ROOT, p);

// ---------------------------------------------------------------- 1. no float

/** The ARPAV section of depth-readers.ts: from the section header before arpavDepth to the next one. */
function arpavSection(): string {
  const text = readFileSync(join(ORACLE_ROOT, "src", "depth-readers.ts"), "utf8");
  const at = text.search(/export\s+function\s+arpavDepth\b/);
  assert.ok(at >= 0, "depth-readers.ts has no export function arpavDepth");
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
    /\bNumber\s*\([^)]*\b(value|VALUE|tok|token|raw|cm)\w*\b[^)]*\)\s*\*\s*10\b/,
    "Number(token) * 10",
  ],
  [/\+\s*\w*(value|token|raw)\w*\s*\*\s*10\b/i, "+token * 10"],
  [/\bparseInt\s*\([^)]*\./, "parseInt of a decimal"],
];
const floatUses = (t: string): string[] => FLOAT.filter(([re]) => re.test(t)).map(([, n]) => n);

describe("§20.25 static: the ARPAV reader makes no float (decimal-string mm)", () => {
  it("the scan catches what it should (self-test)", () => {
    assert.deepEqual(floatUses("const mm = Math.floor(parseFloat(tok) * 10);"), [
      "parseFloat",
      "Math.round/floor/ceil/trunc",
    ]);
    assert.deepEqual(floatUses("const mm = Number(v.raw) * 10;"), ["Number(token) * 10"]);
    assert.deepEqual(floatUses("const x = (26.8).toFixed(1);"), ["toFixed"]);
    assert.deepEqual(floatUses("const mm = Number(int) * 10 + Number(frac.charAt(0));"), []);
  });
  it("the ARPAV section of depth-readers.ts is found and is not trivial", () => {
    const s = arpavSection();
    assert.ok(s.length > 500, `section is only ${String(s.length)} characters`);
    assert.ok(/arpavDepth/.test(s));
  });
  it("no float in the ARPAV section of depth-readers.ts", () => {
    assert.deepEqual(floatUses(arpavSection()), []);
  });
});

// ---------------------------------------------------------------- 2. src builds the URL, never fetches it

describe("§20.25 static: src builds api.arpa.veneto.it URLs but never fetches them itself", () => {
  // fetch.ts names the host only in its consent list (CONSENT_HOSTS); it is the one fetcher and requests nothing by itself
  const files = walk(join(ORACLE_ROOT, "src"))
    .filter((f) => !f.endsWith(join("src", "fetch.ts")))
    .filter((f) => HOST_RE.test(readFileSync(f, "utf8")));
  it("at least one src file builds the §20.25 URL", () => {
    assert.ok(
      files.some((f) =>
        readFileSync(f, "utf8").includes(
          "api.arpa.veneto.it/REST/v1/meteo_meteogrammi_tabella?codseqst=",
        ),
      ),
      files.map(rel).join(", ") || "no src file names the host",
    );
  });
  it("no src file that names the host does network itself", () => {
    const bad: string[] = [];
    for (const f of files) {
      const c = code(readFileSync(f, "utf8"));
      if (NET_IMPORTS.test(c) || BARE_FETCH.test(c) || SHELL_NET.test(c)) bad.push(rel(f));
    }
    assert.deepEqual(bad, []);
  });
});

// ---------------------------------------------------------------- 3. tests and tools never request it

describe("§20.25 static: no test, tool or script makes a request to api.arpa.veneto.it", () => {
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
  it("files mentioning the host have no network primitive", () => {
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
  it("every *.test.ts mentioning the host stubs globalThis.fetch (installOfflineFetch)", () => {
    const bad = files
      .filter((f) => f.endsWith(".test.ts"))
      .filter((f) => !readFileSync(f, "utf8").includes("installOfflineFetch("))
      .map(rel);
    assert.deepEqual(bad, []);
  });
  it("this check sees the ARPAV test helper (it is not vacuous)", () => {
    assert.ok(
      files.some((f) => f.endsWith(join("helpers", "arpav.ts"))),
      files.map(rel).join("\n"),
    );
  });
});
