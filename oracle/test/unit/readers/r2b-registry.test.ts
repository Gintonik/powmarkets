// TEST-CONTRACT.md "Milestone R2b": the registry gains json-path@1, html-fields@1 and text-regex@1 (§3.3), each
// resort entry gets its engine through parserFor, O23 (a manual copy has no reader), and the R1 static purity rules
// apply to the new engine files (no clock, Intl, float parsing, network, file system or node: imports; §3.3, §16).
// The static rules themselves are in static.test.ts; here only that the three engine modules exist where the
// contract says, so the static scan covers them.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ENGINES, parserFor } from "../../../src/adapter.ts";
import { ORACLE_SRC } from "../../helpers/paths.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { resortEntries } from "../../helpers/readers-r2b.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

describe("R2b: engine registry", () => {
  it("ENGINES holds the five station engines and the three resort-page engines", () => {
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

  it("the engines live in engines/<name>/v1.ts", () => {
    for (const name of ["json-path", "html-fields", "text-regex"])
      assert.ok(existsSync(join(ORACLE_SRC, "engines", name, "v1.ts")), name);
  });

  it("csv-columns@1 is not registered in R2b (no verified resort publishes CSV)", () => {
    assert.equal(ENGINES.get("csv-columns@1"), undefined);
  });

  for (const e of resortEntries().values())
    it(`${e.key} gets ${e.parser!.engine}; a manual copy has no reader (O23)`, () => {
      const p = parserFor(e);
      assert.ok(p !== null);
      assert.ok(p.id.startsWith(`${e.parser!.engine}#`), p.id);
      const manual = { ...e, settlement: "manual" as const };
      delete manual.parser;
      assert.equal(parserFor(manual), null);
    });

  it("no R2b engine file names a forbidden forecast host (O12)", () => {
    for (const name of ["json-path", "html-fields", "text-regex"]) {
      const p = join(ORACLE_SRC, "engines", name, "v1.ts");
      if (!existsSync(p)) assert.fail(`${p} is missing`);
      const text = readFileSync(p, "utf8");
      for (const host of [
        "snow-forecast.com",
        "snowly.eu",
        "synopticdata.com",
        "mesowest.utah.edu",
      ])
        assert.equal(text.includes(host), false, `${name}: ${host}`);
    }
  });
});
