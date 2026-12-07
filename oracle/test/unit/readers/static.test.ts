// docs/oracle.md §3.3 (purity of parse: no clock, network, file system, randomness, locale or Intl
// number parsing, no parseFloat/Number() on decimals, no floating point on any value), §16 static
// checks ("no float parsing in engines/parsers"), O5, O12 (only fetch.ts talks to the network, through
// an injected fetch): checked on the source text of oracle/src.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { ORACLE_SRC } from "../../helpers/paths.ts";

const ENGINES_DIR = join(ORACLE_SRC, "engines");
const UNITS = join(ORACLE_SRC, "units.ts");

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...tsFiles(p));
    else if (/\.(ts|js|mjs|cjs|mts|cts)$/.test(name)) out.push(p);
  }
  return out;
}
/** Source without comments (block and line), strings kept. */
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
  for (const m of text.matchAll(/import\s*\(\s*["']?([^"')]+)["']?\s*\)/g)) out.push(m[1]!);
  for (const m of text.matchAll(/require\s*\(\s*["']?([^"')]+)["']?\s*\)/g)) out.push(m[1]!);
  return out;
}

const FORBIDDEN: [RegExp, string][] = [
  [/\bparseFloat\b/, "parseFloat"],
  [/\bparseInt\b/, "parseInt"],
  [/\bNumber\s*\(/, "Number()"],
  [/\bNumber\s*\.\s*parse/, "Number.parse*"],
  [/\bMath\s*\./, "Math.*"],
  [/\bIntl\b/, "Intl"],
  [/\.toFixed\b/, "toFixed"],
  [/\.toPrecision\b/, "toPrecision"],
  [/\.toLocale\w*/, "toLocale*"],
  [/\bDate\s*\.\s*now\b/, "Date.now"],
  [/\bnew\s+Date\b/, "new Date"],
  [/\bperformance\b/, "performance"],
  [/\bfetch\s*\(/, "fetch()"],
  [/\bprocess\s*\./, "process.*"],
  [/\bglobalThis\b/, "globalThis"],
  [/\beval\s*\(/, "eval"],
  [/\bnew\s+Function\b/, "new Function"],
];

function scanned(): string[] {
  assert.ok(existsSync(ENGINES_DIR), "oracle/src/engines exists");
  assert.ok(existsSync(UNITS), "oracle/src/units.ts exists");
  return [...tsFiles(ENGINES_DIR), UNITS];
}

describe("readers static checks (§3.3 purity, §16 no float parsing)", () => {
  it("the MeteoSwiss engine lives at engines/meteoswiss-nime/v1.ts", () => {
    assert.ok(existsSync(join(ENGINES_DIR, "meteoswiss-nime", "v1.ts")));
  });

  it("no float parsing, clock, locale, network or process access in engines and units.ts", () => {
    const hits: string[] = [];
    for (const f of scanned()) {
      const text = code(f);
      for (const [re, what] of FORBIDDEN) {
        // units.ts returns a number: Number(<bigint>) is its one allowed conversion.
        if (f === UNITS && what === "Number()") continue;
        if (re.test(text)) hits.push(`${relative(ORACLE_SRC, f)}: ${what}`);
      }
    }
    assert.deepEqual(hits, []);
  });

  it("units.ts uses bigint arithmetic", () => {
    assert.match(code(UNITS), /\bBigInt\b|\b\d+n\b/);
  });

  it("engines and units.ts import no node: module and never fetch.ts or archive.ts", () => {
    // R2a exception (TEST-CONTRACT.md "Milestone R2a", Static): Météo-France's gunzip may use node:zlib.
    const zlibOk = (f: string, spec: string) =>
      spec === "node:zlib" &&
      relative(ENGINES_DIR, f).replaceAll("\\", "/").startsWith("meteofrance-quot/");
    const hits: string[] = [];
    for (const f of scanned())
      for (const spec of imports(code(f))) {
        if ((spec.startsWith("node:") || !spec.startsWith(".")) && !zlibOk(f, spec))
          hits.push(`${relative(ORACLE_SRC, f)}: ${spec}`);
        if (/(^|\/)(fetch|archive)(\.ts)?$/.test(spec))
          hits.push(`${relative(ORACLE_SRC, f)}: ${spec}`);
      }
    assert.deepEqual(hits, []);
  });

  it("the static scan catches what it should (self-test)", () => {
    const probe = (s: string) => FORBIDDEN.filter(([re]) => re.test(s)).map(([, w]) => w);
    assert.deepEqual(probe("const v = parseFloat(cell);"), ["parseFloat"]);
    assert.deepEqual(probe("const v = Number(cell) * 10;"), ["Number()"]);
    assert.deepEqual(probe("Math.floor(x)"), ["Math.*"]);
    assert.deepEqual(probe("BigInt(cell) * 10n"), []);
    assert.deepEqual(probe("Number.isSafeInteger(x)"), []);
    assert.deepEqual(
      imports('import { x } from "node:fs";\nimport type { Y } from "../../adapter.ts";'),
      ["node:fs", "../../adapter.ts"],
    );
  });

  it("only fetch.ts may call fetch among the R1 modules; it never uses globalThis.fetch", () => {
    for (const name of ["adapter.ts", "archive.ts", "units.ts"]) {
      const p = join(ORACLE_SRC, name);
      assert.ok(existsSync(p), `${name} exists`);
      assert.doesNotMatch(code(p), /\bfetch\s*\(/, name);
    }
    const f = code(join(ORACLE_SRC, "fetch.ts"));
    assert.doesNotMatch(f, /\bglobalThis\s*\.\s*fetch\b/);
    assert.doesNotMatch(f, /rejectUnauthorized\s*:\s*false/);
    for (const host of ["snow-forecast.com", "snowly.eu", "synopticdata.com", "mesowest.utah.edu"])
      for (const p of [
        ...tsFiles(ENGINES_DIR),
        ...["adapter.ts", "archive.ts", "fetch.ts", "units.ts"].map((n) => join(ORACLE_SRC, n)),
      ])
        assert.ok(
          !readFileSync(p, "utf8").includes(host),
          `${relative(ORACLE_SRC, p)} names ${host}`,
        );
  });
});
