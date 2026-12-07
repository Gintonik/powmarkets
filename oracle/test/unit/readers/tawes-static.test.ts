// docs/oracle.md §20.20 static checks:
//  1. "Depth value, integer only (engines static rule) ... mm = cm x 10 cut toward zero, then the sign, on the decimal string": the TAWES
//     reader code in depth-readers.ts (every top-level declaration whose name contains "tawes", plus every top-level
//     function or const of the file it reaches by name) uses no float parsing or float arithmetic: no parseFloat,
//     Number.parseFloat, Math.*, toFixed, toPrecision, Intl, float literals or "/ 10" scaling. (Number() on an
//     integer part is allowed, as in the NWAC reader; tawesCmToMm, if exported, is checked value by value.)
//  2. "no test or tool makes a network request to the host": src files naming the API host do no network
//     themselves; tests, tools and scripts mentioning it have no network primitive; every *.test.ts mentioning it
//     stubs globalThis.fetch (installOfflineFetch); the check is not vacuous.
// Written from the spec only.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { ORACLE_ROOT, ORACLE_SRC, REPO_ROOT } from "../../helpers/paths.ts";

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
const rel = (p: string) => relative(REPO_ROOT, p);

// ---------------------------------------------------------------- 1. no float on the mm path

/** Top-level declarations of a module: name -> source text (until the next top-level declaration). */
function topLevel(text: string): Map<string, string> {
  const re =
    /^(?:export\s+)?(?:async\s+)?(?:function\*?|const|let|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm;
  const starts: [number, string][] = [];
  for (const m of text.matchAll(re)) starts.push([m.index, m[1]!]);
  const out = new Map<string, string>();
  for (const [i, [at, name]] of starts.entries())
    out.set(name, text.slice(at, starts[i + 1]?.[0] ?? text.length));
  return out;
}
function tawesCode(): { names: string[]; text: string } {
  const src = code(readFileSync(join(ORACLE_SRC, "depth-readers.ts"), "utf8"));
  const decls = topLevel(src);
  const seen = new Set([...decls.keys()].filter((n) => /tawes/i.test(n)));
  const queue = [...seen];
  while (queue.length > 0) {
    const t = decls.get(queue.pop()!)!;
    for (const n of decls.keys())
      if (!seen.has(n) && new RegExp(`\\b${n.replace(/\$/g, "\\$")}\\b`).test(t)) {
        seen.add(n);
        queue.push(n);
      }
  }
  const names = [...seen].sort();
  return { names, text: names.map((n) => decls.get(n)!).join("\n") };
}

const FLOAT: [RegExp, string][] = [
  [/\bparseFloat\b/, "parseFloat"],
  [/\bNumber\s*\.\s*parseFloat\b/, "Number.parseFloat"],
  [/\bMath\s*\./, "Math.*"],
  [/\.toFixed\b/, "toFixed"],
  [/\.toPrecision\b/, "toPrecision"],
  [/\bIntl\b/, "Intl"],
  [/\bNumber\s*\.\s*EPSILON\b/, "Number.EPSILON"],
  [/\d\.\d/, "a float literal"],
  [/\*\s*0?\.\d|\/\s*10(?!\d)/, "float scaling (x 0.1 or / 10)"],
];

describe("§20.20 static: the TAWES reader computes mm on the decimal string, no float on the path", () => {
  it("depth-readers.ts has the TAWES reader (tawesDepth) and this check sees it (not vacuous)", () => {
    const { names, text } = tawesCode();
    assert.ok(names.includes("tawesDepth"), names.join(", "));
    assert.ok(text.length > 200, "the TAWES code is not empty");
  });
  it("no float parsing or float arithmetic in the TAWES reader and the helpers it reaches", () => {
    const { names, text } = tawesCode();
    // string literals out (error messages name "§20.20"), so the literal and scaling probes see code only
    const bare = text.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g, '""');
    const hits = FLOAT.filter(([re]) => re.test(bare)).map(([, w]) => w);
    assert.deepEqual(hits, [], `in ${names.join(", ")}`);
  });
  it("the probe catches the float forms (self-check)", () => {
    const probe = (s: string) => FLOAT.filter(([re]) => re.test(s)).map(([, w]) => w);
    assert.deepEqual(probe("const mm = Math.floor(parseFloat(v) * 10);"), ["parseFloat", "Math.*"]);
    assert.deepEqual(probe("const cm = x / 10;"), ["float scaling (x 0.1 or / 10)"]);
    assert.deepEqual(probe("const mm = int * 10 + d;"), []);
  });
  it("tawesCmToMm agrees with the decimal-string rule on every 1-decimal value 0.0 .. 999.9", async () => {
    const m = (await import("../../../src/depth-readers.ts")) as unknown as Record<string, unknown>;
    const f = m["tawesCmToMm"] as (t: string) => number;
    assert.equal(typeof f, "function", "depth-readers.ts exports tawesCmToMm");
    for (let d = 0; d < 10000; d++) {
      const s = `${String((d - (d % 10)) / 10)}.${String(d % 10)}`;
      assert.equal(f(s), d, s);
    }
    for (const [s, want] of [
      ["20.59", 205],
      ["21.999", 219],
      ["0.05", 0],
      ["9999.999", 99999],
      ["7", 70],
    ] as const)
      assert.equal(f(s), want, s);
  });
});

// ---------------------------------------------------------------- 2. no network to the host

const HOST_RE = /dataset\.api\.hub\.geosphere\.at/i;
// an import, dynamic import or require of a network module (a bare "http" string, e.g. an error kind, is not one)
const NET_IMPORTS =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s*)["'](node:)?(http|https|http2|net|tls|dns|dgram|child_process|undici)["']/m;
const BARE_FETCH = /(^|[^.\w])fetch\s*\(/m;
const SHELL_NET = /\b(curl|wget|nc|httpie)\s/;

describe("§20.20 static: src builds the API URL but never fetches it itself", () => {
  const files = walk(join(ORACLE_ROOT, "src")).filter((f) => HOST_RE.test(readFileSync(f, "utf8")));
  it("at least one src file builds the §20.20 URL (the URL builder exists)", () => {
    assert.ok(
      files.some((f) =>
        readFileSync(f, "utf8").includes(
          "dataset.api.hub.geosphere.at/v1/station/historical/tawes-v1-10min?parameters=SCHNEE&station_ids=",
        ),
      ),
      files.map(rel).join(", ") || "no src file names the host",
    );
  });
  it("no src file that names the host does network itself (fetch.ts excepted: the only network module)", () => {
    const bad: string[] = [];
    for (const f of files) {
      if (f === join(ORACLE_SRC, "fetch.ts")) continue;
      const c = code(readFileSync(f, "utf8"));
      if (NET_IMPORTS.test(c) || BARE_FETCH.test(c) || SHELL_NET.test(c)) bad.push(rel(f));
    }
    assert.deepEqual(bad, []);
  });
});

describe("§20.20 static: no test, tool or script makes a request to the host", () => {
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
  // Scope: the TAWES tests (files naming "tawes"). The host also serves the older daily geosphere-klima@1 network,
  // whose tests are covered by the network-primitive check above.
  it("every *.test.ts mentioning the host and TAWES stubs globalThis.fetch (installOfflineFetch)", () => {
    const bad = files
      .filter((f) => f.endsWith(".test.ts"))
      .filter((f) => /tawes/i.test(readFileSync(f, "utf8")))
      .filter((f) => !readFileSync(f, "utf8").includes("installOfflineFetch("))
      .map(rel);
    assert.deepEqual(bad, []);
  });
  it("this check sees the TAWES test files (it is not vacuous)", () => {
    assert.ok(
      files.some((f) => f.endsWith(join("readers", "tawes.test.ts"))),
      files.map(rel).join("\n"),
    );
  });
});
