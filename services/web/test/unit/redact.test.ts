// The settlement station stays private while a market is open; public once Finalized.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isFinalized, publicResort, publicSoFar, publicSource } from "../../src/redact.ts";

const SRC = fileURLToPath(new URL("../../src/", import.meta.url));

describe("open markets: no station in the API", () => {
  it("the station suffix of the on-chain resort name is dropped; other names unchanged", () => {
    assert.equal(publicResort("Kurodake (Sounkyo, 540 m, snow-depth station)"), "Kurodake");
    assert.equal(publicResort("Alta"), "Alta");
    assert.equal(
      publicResort("Mt. Alyeska (Mt. Alyeska SNOTEL 1103, 457 m, snow-depth station)"),
      "Mt. Alyeska",
    );
  });
  it("the source keeps region, time zone, metric, kind and units; a station's town (place) goes", () => {
    const full = {
      name: "NRCS SNOTEL Mt. Alyeska (1103:AK:SNTL), hourly snow depth",
      url: "https://wcc.sc.egov.usda.gov/nwcc/site?sitenum=1103",
      publisher: "USDA NRCS SNOTEL",
      kind: "station",
      tz: "America/Anchorage",
      short_name: "NRCS SNOTEL Mt. Alyeska (1103)",
      field_label: "Snow depth",
      place: "Mt. Alyeska, Alaska",
      region: "Alaska",
      units_hint: "us",
      metric: "DEPTH_GAIN",
      station: {
        name: "Mt. Alyeska SNOTEL 1103",
        network: "nrcs-snotel",
        elevation_m: 457,
        lat: 60.9,
        lon: -149.1,
      },
      station_note: "Measured at the Mt. Alyeska SNOTEL station (457 m), mid-mountain.",
    };
    const p = publicSource(full);
    assert.deepEqual(p, {
      kind: "station",
      tz: "America/Anchorage",
      place: null,
      region: "Alaska",
      units_hint: "us",
      metric: "DEPTH_GAIN",
    });
    assert.doesNotMatch(JSON.stringify(p), /SNOTEL|1103|sitenum|Mt\. Alyeska|60\.9/);
    assert.equal(publicSource(null), null);
  });
  it("snow so far keeps the derived totals; the source name and raw readings go", () => {
    const s = {
      status: "reported",
      window_total_mm: 70,
      days: [{ day: "2026-12-03", mm: 70 }],
      provisional: true,
      source_name: "NRCS SNOTEL Mt. Alyeska (1103)",
      latest: { value_text: "112 cm", day: "2026-12-03" },
      powscout: { value_mm: 80, stamp: 1 },
      depth_now_mm: 1120,
      depth_now_at: 1_765_000_000,
    };
    const p = publicSoFar(s);
    assert.equal(p.window_total_mm, 70);
    assert.deepEqual(p.days, s.days);
    assert.equal(p.provisional, true);
    assert.equal(p.source_name, null);
    assert.equal(p.latest, null);
    assert.equal(p.powscout, null);
    assert.equal(p.depth_now_mm, null);
    assert.equal(p.depth_now_at, null);
  });
  it("only Finalized markets are public", () => {
    assert.equal(isFinalized("Finalized"), true);
    for (const x of ["Created", "Trading", "Proposed", "Disputed"])
      assert.equal(isFinalized(x), false, x);
  });
  it("the routes use it: resort, source, map pin, snow so far and the rules text", () => {
    const s = readFileSync(SRC + "server.ts", "utf8");
    assert.match(s, /resort: finalized \? m\.resort : publicResort\(m\.resort\),/);
    assert.match(s, /source: finalized \? v\.source : publicSource\(v\.source\),/);
    assert.match(s, /source_id: finalized \? m\.source_id : null,/);
    assert.match(s, /snow_so_far: finalized \? soFar : publicSoFar\(soFar\),/);
    assert.match(s, /rules_text: isFinalized\(x\.account\.status\) \? v\.rules\.text : null,/);
    assert.match(s, /\? finalized\s*\? resortPointOf\(m, metadata\)\s*: resortOnlyPoint\(m\)/);
    assert.match(s, /return src\?\.station \? null : resortPointOf\(m, metadata\);/);
  });
});
