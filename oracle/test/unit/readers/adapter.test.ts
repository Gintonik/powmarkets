// docs/oracle.md §3.3 (parser interface, engines, parser id = engine + sha256 of the extract spec),
// §9 `parser_drift` (any ok:false other than http), O4 (a deviation yields no values), O23 (readers
// ignore `settlement: manual` entries): oracle/src/adapter.ts.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  ENGINES,
  isParserDrift,
  parserFor,
  parserId,
  type ParseResult,
} from "../../../src/adapter.ts";
import { engine as nimeEngine } from "../../../src/engines/meteoswiss-nime/v1.ts";
import { loadSources } from "../../../src/sources.ts";
import { ORACLE_ROOT } from "../../helpers/paths.ts";
import { zerEntry } from "../../helpers/readers.ts";

const sha12 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex").slice(0, 12);

describe("adapter: engine registry", () => {
  it("R2b registers the five station engines and the three resort-page engines; meteoswiss-nime@1 is the v1 module's engine", () => {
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
    assert.equal(ENGINES.get("meteoswiss-nime@1"), nimeEngine);
    assert.equal(nimeEngine.engine, "meteoswiss-nime@1");
  });
});

describe("adapter: parserId (§3.3: <engine>@<version>#<sha256(extract) first 12 hex>)", () => {
  it("hashes the canonical JSON of the extract spec", () => {
    assert.equal(
      parserId("meteoswiss-nime@1", { field: "hns000d0" }),
      `meteoswiss-nime@1#${sha12('{"field":"hns000d0"}')}`,
    );
  });
  it("keys are sorted at every level and whitespace is dropped", () => {
    const want = `json-path@1#${sha12('{"anchors":{"$.a":"A","$.b":"B"},"value":"$.v"}')}`;
    assert.equal(
      parserId("json-path@1", { value: "$.v", anchors: { "$.b": "B", "$.a": "A" } }),
      want,
    );
    assert.equal(
      parserId("json-path@1", { anchors: { "$.a": "A", "$.b": "B" }, value: "$.v" }),
      want,
    );
  });
  it("any change of the spec changes the id", () => {
    assert.notEqual(
      parserId("meteoswiss-nime@1", { field: "hns000d0" }),
      parserId("meteoswiss-nime@1", { field: "hto000d0" }),
    );
    assert.match(
      parserId("meteoswiss-nime@1", { field: "hns000d0" }),
      /^meteoswiss-nime@1#[0-9a-f]{12}$/,
    );
  });
});

describe("adapter: parserFor", () => {
  it("an automatic MeteoSwiss entry gets the meteoswiss-nime@1 parser", () => {
    const p = parserFor(zerEntry());
    assert.ok(p !== null);
    assert.equal(p.id, `meteoswiss-nime@1#${sha12('{"field":"hns000d0"}')}`);
  });

  it("O23: a manual entry has no reader", () => {
    const manual = zerEntry({ settlement: "manual" });
    delete manual.parser;
    delete manual.fetch_at;
    assert.equal(parserFor(manual), null);
  });

  it("O23: every manual entry of the shipped sources.yaml has no reader", () => {
    const sources = loadSources(
      join(ORACLE_ROOT, "sources.yaml"),
      join(ORACLE_ROOT, "sources.lock.json"),
    );
    const manual = [...sources.values()].filter((s) => s.settlement === "manual");
    assert.ok(manual.length > 0);
    for (const s of manual) assert.equal(parserFor(s), null, `source ${s.id}`);
    for (const id of [200, 201, 202, 203]) {
      const s = sources.get(id);
      assert.ok(s !== undefined, `MeteoSwiss source ${id} exists`);
      assert.equal(s.station?.network, "meteoswiss");
      assert.equal(parserFor(s), null, `MeteoSwiss source ${id} is manual: no reader`);
    }
  });

  it("an engine that is not registered throws, naming the engine", () => {
    assert.throws(
      () => parserFor(zerEntry({ parser: { engine: "csv-columns@1", extract: { value: "$.v" } } })),
      /engine/,
    );
  });

  it("a bad extract spec for a registered engine throws, naming extract", () => {
    assert.throws(
      () =>
        parserFor(
          zerEntry({ parser: { engine: "meteoswiss-nime@1", extract: { field: "hto000d0" } } }),
        ),
      /extract/,
    );
  });
});

describe("adapter: isParserDrift (§9, O4)", () => {
  const kinds = ["schema", "units", "range", "format", "date", "empty"] as const;
  for (const k of kinds)
    it(`${k} is parser drift`, () => {
      assert.equal(isParserDrift({ ok: false, error: k, detail: "x" }), true);
    });
  it("http is not parser drift (source_down handles it)", () => {
    assert.equal(isParserDrift({ ok: false, error: "http", detail: "503" }), false);
  });
  it("ok results are not parser drift, even with missing days", () => {
    const r: ParseResult = {
      ok: true,
      days: [{ day: "2026-11-29", missing: true, reason: "blank" }],
    };
    assert.equal(isParserDrift(r), false);
    assert.equal(isParserDrift({ ok: true, days: [] }), false);
  });
});
