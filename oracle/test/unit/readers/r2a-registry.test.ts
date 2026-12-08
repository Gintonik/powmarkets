// TEST-CONTRACT.md "Milestone R2a": the engine registry holds the five station engines (§3.3), each D21
// network maps to its pinned engine (§3.1 rule 1, §3.3 "the engine is pinned to its network"), O23 (no
// reader for manual entries), O12 (no engine names a forbidden host), and the static purity rules (§3.3,
// §16) extended to the R2a engines with the one node:zlib exception for Météo-France's gunzip.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { ENGINES, parserFor } from "../../../src/adapter.ts";
import type { SourceEntry } from "../../../src/sources.ts";
import { ORACLE_SRC } from "../../helpers/paths.ts";
import { zerEntry } from "../../helpers/readers.ts";
import {
  alyeskaEntry,
  brightonEntry,
  chamonixEntry,
  naganoS1Entry,
  nozawaEntry,
  obergurglEntry,
  tignesEntry,
  valDisereEntry,
  yuzawaEntry,
} from "../../helpers/readers-r2a.ts";

const ENGINES_DIR = join(ORACLE_SRC, "engines");

describe("R2a: engine registry", () => {
  it("ENGINES holds the five station engines and (R2b) the three resort-page engines", () => {
    // §20.14.11: the three depth settlement engines (R1) are registered too
    assert.deepEqual([...ENGINES.keys()].sort(), [
      "acis-stndata@1",
      "arpav-hs@1",
      "avalanche-canada-hs@1",
      "bc-asws-sd@1",
      "geosphere-klima@1",
      "geosphere-tawes-depth@1",
      "html-fields@1",
      "jma-amedas-point@1",
      "jma-etrn@1",
      "json-path@1",
      "lwd-bayern-hs@1",
      "lwd-smet-hs@1",
      "meteofrance-obs@1",
      "meteofrance-quot@1",
      "meteoswiss-nime@1",
      "nwac-snow-depth@1",
      "slf-imis-depth@1",
      "snotel-hourly-depth@1",
      "suedtirol-hs@1",
      "swob-bc-tran-depth@1",
      "swob-ml-depth@1",
      "text-regex@1",
    ]);
    for (const [k, def] of ENGINES) assert.equal(def.engine, k);
  });

  const byNetwork: [string, () => SourceEntry, string][] = [
    ["meteoswiss", () => zerEntry(), "meteoswiss-nime@1"],
    ["geosphere", () => obergurglEntry(), "geosphere-klima@1"],
    ["meteofrance", () => tignesEntry(), "meteofrance-quot@1"],
    ["meteofrance", () => chamonixEntry(), "meteofrance-quot@1"],
    ["meteofrance", () => valDisereEntry(), "meteofrance-quot@1"],
    ["jma", () => nozawaEntry(), "jma-etrn@1"],
    ["jma", () => yuzawaEntry(), "jma-etrn@1"],
    ["jma", () => naganoS1Entry(), "jma-etrn@1"],
    ["noaa-acis", () => brightonEntry(), "acis-stndata@1"],
    ["noaa-acis", () => alyeskaEntry(), "acis-stndata@1"],
  ];
  for (const [network, make, engine] of byNetwork)
    it(`${make().key} (${network}) gets ${engine}`, () => {
      const e = make();
      assert.equal(e.station?.network, network);
      const p = parserFor(e);
      assert.ok(p !== null);
      assert.ok(p.id.startsWith(`${engine}#`), p.id);
    });

  it("O23: a manual copy of each R2a entry has no reader", () => {
    for (const make of [obergurglEntry, tignesEntry, nozawaEntry, brightonEntry]) {
      const m = make({ settlement: "manual" });
      delete m.parser;
      delete m.fetch_at;
      assert.equal(parserFor(m), null, m.key);
    }
  });

  it("an engine's extract under another engine's name is refused (extract)", () => {
    assert.throws(
      () =>
        parserFor(
          obergurglEntry({ parser: { engine: "jma-etrn@1", extract: { field: "shneu_manu" } } }),
        ),
      /extract/,
    );
    assert.throws(
      () =>
        parserFor(
          brightonEntry({ parser: { engine: "geosphere-klima@1", extract: { field: "snow" } } }),
        ),
      /extract/,
    );
  });
});

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...tsFiles(p));
    else if (/\.(ts|js|mjs|cjs|mts|cts)$/.test(name)) out.push(p);
  }
  return out;
}
const code = (p: string): string =>
  readFileSync(p, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");

describe("R2a: engine files and static rules", () => {
  for (const name of ["geosphere-klima", "meteofrance-quot", "jma-etrn", "acis-stndata"])
    it(`engines/${name}/v1.ts exists`, () => {
      assert.ok(existsSync(join(ENGINES_DIR, name, "v1.ts")));
    });

  it("node:zlib only under engines/meteofrance-quot/, and no other node: import anywhere in engines", () => {
    const hits: string[] = [];
    for (const f of tsFiles(ENGINES_DIR)) {
      const rel = relative(ENGINES_DIR, f).replaceAll("\\", "/");
      for (const m of code(f).matchAll(
        /(?:from\s*|import\s*\(?\s*|require\s*\(\s*)["'](node:[^"']+|zlib|fs|crypto|http|https|net)["']/g,
      )) {
        const spec = m[1]!;
        if (spec === "node:zlib" && rel.startsWith("meteofrance-quot/")) continue;
        hits.push(`${rel}: ${spec}`);
      }
    }
    assert.deepEqual(hits, []);
  });

  it("no R2a engine names a forbidden host or a forecast service (O12)", () => {
    for (const f of tsFiles(ENGINES_DIR))
      for (const host of [
        "snow-forecast.com",
        "snowly.eu",
        "synopticdata.com",
        "mesowest.utah.edu",
        "open-meteo.com",
      ])
        assert.ok(
          !readFileSync(f, "utf8").includes(host),
          `${relative(ORACLE_SRC, f)} names ${host}`,
        );
  });
});
