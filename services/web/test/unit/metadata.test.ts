// docs/webapp.md §3.3: the market's `source` block. Name, url, publisher, kind and tz are the
// hash-verified sources.yaml (rules) values; short_name, field_label, place, region and units_hint come
// from display.yaml. A display url is never returned. Null unless the rules check is ok.
// loadMetadata wraps the imported oracle loaders and turns any loader error into RefusalError("config").
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { loadMetadata, sourceBlock } from "../../src/metadata.ts";
import { RefusalError } from "../../../common/src/refusal.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { display, hashFor, marketAccount, marketFields, metadata, source } from "../helpers/web.ts";

async function okMarket() {
  const f = marketFields(12n);
  f.rulesHash = await hashFor(f, source(7));
  return marketAccount(12n, f);
}

describe("sourceBlock", () => {
  it("rules values from sources.yaml, presentation values from display.yaml", async () => {
    const b = sourceBlock(await okMarket(), metadata());
    assert.deepEqual(b, {
      name: source(7).name,
      url: source(7).url,
      publisher: source(7).publisher,
      kind: "resort_report",
      tz: "America/Denver",
      short_name: display().name,
      field_label: display().field_label,
      place: display().place,
      region: display().region,
      units_hint: "us",
      metric: "HN_SUM",
      station: null,
      station_note: null,
    });
  });
  it("station and the display station line pass through (display only; depth-gain v4 is in depth-rules.test.ts)", async () => {
    const st = {
      name: "Sounkyo",
      network: "jma-amedas",
      station_id: "12471",
      lat: 43.72,
      lon: 142.95,
      elevation_m: 540,
      distance_km: 1,
    };
    const md = metadata(
      new Map([[7, { ...source(7), station: st } as never]]),
      new Map([
        [
          7,
          display({
            station_note: "Measured at the official weather station in Sounkyo (540 m)",
          } as never),
        ],
      ]),
    );
    const b = sourceBlock(await okMarket(), md)!;
    assert.ok(b, "rules still ok");
    assert.equal(b.metric, "HN_SUM");
    assert.deepEqual(b.station, {
      name: "Sounkyo",
      network: "jma-amedas",
      elevation_m: 540,
      lat: 43.72,
      lon: 142.95,
    });
    assert.equal(b.station_note, "Measured at the official weather station in Sounkyo (540 m)");
  });
  it("an unknown metric reads as new snow; an empty station line is null", async () => {
    const md = metadata(
      new Map([[7, { ...source(7), metric: "SOMETHING" } as never]]),
      new Map([[7, display({ station_note: "" } as never)]]),
    );
    const b = sourceBlock(await okMarket(), md)!;
    assert.equal(b.metric, "HN_SUM");
    assert.equal(b.station_note, null);
  });
  it("a display url that differs from the rules url is never returned", async () => {
    const md = metadata(undefined, new Map([[7, display({ url: "https://evil.example/" })]]));
    const b = sourceBlock(await okMarket(), md)!;
    assert.equal(b.url, source(7).url);
    assert.ok(!JSON.stringify(b).includes("evil.example"));
  });
  it("no display entry: rules name and url, null for the rest", async () => {
    const b = sourceBlock(await okMarket(), metadata(undefined, new Map()))!;
    assert.equal(b.name, source(7).name);
    assert.equal(b.url, source(7).url);
    for (const k of ["short_name", "field_label", "place", "units_hint"] as const)
      assert.equal(b[k], null, k);
    // the region falls back to sources.yaml (every entry names one)
    assert.equal(b.region, (source(7) as { region?: string }).region ?? null);
  });
  it("null when the rules check is not ok (mismatch, unknown source, recording)", async () => {
    assert.equal(sourceBlock(await marketAccount(12n), metadata() as never), null);
    assert.equal(sourceBlock(await okMarket(), metadata(new Map([[8, source(8)]])) as never), null);
    assert.equal(
      sourceBlock(
        await okMarket(),
        metadata(new Map([[7, source(7, { status: "recording" })]])) as never,
      ),
      null,
    );
  });
});

describe("loadMetadata refusals", () => {
  const dir = makeTmpDir("web-md");
  const p = {
    sourcesPath: join(dir, "sources.yaml"),
    lockPath: join(dir, "sources.lock.json"),
    displayPath: join(dir, "display.yaml"),
    regionsPath: join(dir, "regions.yaml"),
  };
  it("missing files → RefusalError config (exit 2)", () => {
    assert.throws(
      () => loadMetadata(p),
      (e: unknown) => {
        assert.ok(e instanceof RefusalError, String(e));
        assert.equal(e.code, "config");
        assert.equal(e.exitCode, 2);
        return true;
      },
    );
  });
});
