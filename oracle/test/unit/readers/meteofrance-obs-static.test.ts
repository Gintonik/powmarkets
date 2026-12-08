// docs/oracle.md §20.22, static checks over the repository (written from the spec only):
//  1. Never in a URL: no source, script or service file builds an `apikey=` query parameter (the API accepts
//     ?apikey=; we never use it).
//  2. No test, tool or script makes a request to public-api.meteofrance.fr (no real key, no network): files that
//     mention the host have no network primitive; every *.test.ts mentioning it stubs globalThis.fetch.
//  3. The m → mm conversion is integer only: the reader (depth-readers.ts meteofranceObsDepth) uses no
//     parseFloat / toFixed / toPrecision (the behavioural float traps, which catch Number("1.005") * 1000 too,
//     are in meteofrance-obs.test.ts).
//  4. Where the key lives: never in the repo's sources.yaml, config/*.json, any .env template; no committed file holds
//     a credential named meteofrance-apikey; the repo units never hard-code LoadCredential=meteofrance-apikey (the
//     installers add it only when /etc/credstore/meteofrance-apikey exists) and the key holder / keeper units never
//     name it.
//  5. No meteofrance-obs entry in sources.yaml in this change.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { ORACLE_ROOT, REPO_ROOT } from "../../helpers/paths.ts";

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "target", "fixtures", "golden", "keys"]);
const EXT = /\.(ts|js|mjs|cjs|sh|py|service|socket|conf|yaml|yml|json)$/;
function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name) || name.startsWith(".env")) continue;
    const p = join(dir, name);
    const s = statSync(p);
    if (s.isDirectory()) walk(p, out);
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
const rel = (p: string) => relative(REPO_ROOT, p);
const NET_IMPORTS = /["'](node:)?(http|https|http2|net|tls|dns|dgram|child_process|undici)["']/;
const BARE_FETCH = /(^|[^.\w])fetch\s*\(/m;
const SHELL_NET = /\b(curl|wget|nc|httpie)\s/;
const HOST_RE = /public-api\.meteofrance\.fr/i;

describe("§20.22 static: the key is never a URL parameter", () => {
  it("no oracle/src, scripts/ or services/ file builds `?apikey=` / `&apikey=`", () => {
    const files = [
      ...walk(join(ORACLE_ROOT, "src")),
      ...walk(join(REPO_ROOT, "scripts")),
      ...walk(join(REPO_ROOT, "services")),
    ];
    const bad = files.filter((f) => /[?&]apikey=/i.test(code(readFileSync(f, "utf8")))).map(rel);
    assert.deepEqual(bad, []);
  });
});

describe("§20.22 static: no test, tool or script makes a request to public-api.meteofrance.fr", () => {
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
    .filter((f) => /\.(ts|js|mjs|cjs|sh|py)$/.test(f))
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
  it("this check sees the meteofrance-obs test files (it is not vacuous)", () => {
    assert.ok(
      files.some((f) => f.endsWith(join("readers", "meteofrance-obs.test.ts"))),
      files.map(rel).join("\n"),
    );
  });
});

describe("§20.22 static: the m → mm conversion uses no floating point", () => {
  // Integer arithmetic on digit strings (e.g. whole * 1000 + fraction, Math.floor of an integer quotient) is
  // allowed; parsing the decimal token as a float is not.
  const FLOAT: [RegExp, string][] = [
    [/\bparseFloat\b/, "parseFloat"],
    [/\.toFixed\b/, "toFixed"],
    [/\.toPrecision\b/, "toPrecision"],
    [/\bMath\s*\.\s*fround\b/, "Math.fround"],
  ];
  /** The text of the reader function (from its export to the next top-level export or EOF). */
  function readerText(): string {
    const p = join(ORACLE_ROOT, "src", "depth-readers.ts");
    const t = code(readFileSync(p, "utf8"));
    const m = /export\s+function\s+meteofranceObs\w*\s*\(/.exec(t);
    assert.ok(m, "depth-readers.ts exports no meteofranceObs… reader (§20.22 not implemented yet)");
    const rest = t.slice(m.index + m[0].length);
    const next = /\nexport\s/.exec(rest);
    return next === null ? rest : rest.slice(0, next.index);
  }
  it("meteofranceObsDepth has no float parsing or float rounding", () => {
    const t = readerText();
    const hits = FLOAT.filter(([re]) => re.test(t)).map(([, w]) => w);
    assert.deepEqual(hits, []);
  });
});

describe("§20.22 static: where the key may and may not appear", () => {
  const unit = (n: string) => join(REPO_ROOT, "services", "systemd", "system", n);
  it("the key holder and keeper units never name meteofrance-apikey", () => {
    for (const n of [
      "pow-oracle-key@.service",
      "pow-keeper.service",
      "pow-faucet.service",
      "pow-relay.service",
      "pow-web.service",
      "pow-inbox.service",
    ]) {
      const p = unit(n);
      if (existsSync(p)) assert.doesNotMatch(readFileSync(p, "utf8"), /meteofrance/i, n);
    }
  });
  it("the repo's checker and recorder units do not hard-code the credential (the installers add it conditionally)", () => {
    for (const n of ["pow-oracle-signer@.service", "pow-display-recorder.service"]) {
      const p = unit(n);
      assert.ok(existsSync(p), `${n} missing`);
      assert.doesNotMatch(readFileSync(p, "utf8"), /^\s*LoadCredential=meteofrance-apikey/m, n);
    }
  });
  it("the oracle installer and the display installer both handle meteofrance-apikey", () => {
    for (const s of ["devnet-oracle-system.sh", "devnet-display-system.sh"])
      assert.match(readFileSync(join(REPO_ROOT, "scripts", s), "utf8"), /meteofrance-apikey/, s);
  });
  it("sources.yaml, sources.lock.json and config/*.json never mention an apikey", () => {
    const files = [
      join(ORACLE_ROOT, "sources.yaml"),
      join(ORACLE_ROOT, "sources.lock.json"),
      ...readdirSync(join(REPO_ROOT, "config"))
        .filter((f) => f.endsWith(".json"))
        .map((f) => join(REPO_ROOT, "config", f)),
    ];
    for (const f of files) assert.doesNotMatch(readFileSync(f, "utf8"), /apikey/i, rel(f));
  });
  it("sources.yaml holds no meteofrance-obs entry and no public-api.meteofrance.fr host in this change", () => {
    const t = readFileSync(join(ORACLE_ROOT, "sources.yaml"), "utf8");
    assert.doesNotMatch(t, /meteofrance-obs/);
    assert.doesNotMatch(t, HOST_RE);
  });
});
