// The viewer's cm / in toggle: default by browser language, remembered, read by namesOf; one unit everywhere.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defaultUnits, setViewerUnits, viewerUnits } from "../../src/client/units.ts";
import { stationLabel } from "../../src/lib/station.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");

describe("units toggle", () => {
  it("imperial only for an en-US browser", () => {
    assert.equal(defaultUnits("en-US"), "us");
    assert.equal(defaultUnits("en-GB"), "metric");
    assert.equal(defaultUnits("ja-JP"), "metric");
    assert.equal(defaultUnits(undefined), "metric");
  });
  it("the current choice is what labels read", () => {
    setViewerUnits("us");
    assert.equal(viewerUnits(), "us");
    setViewerUnits("metric");
    assert.equal(viewerUnits(), "metric");
  });
  it("station elevation follows the unit", () => {
    const st = { name: "Sounkyo", network: "jma-amedas", elevation_m: 540 };
    assert.equal(stationLabel(st, "metric"), "Sounkyo (JMA AMeDAS, 540 m)");
    assert.equal(stationLabel(st, "us"), "Sounkyo (JMA AMeDAS, 1,772 ft)");
  });
  it("storage is always wrapped; the header has the toggle; the page re-draws on change", () => {
    const u = read("src/client/units.ts");
    assert.equal((u.match(/window\.localStorage/g) ?? []).length, 2);
    assert.equal((u.match(/try \{/g) ?? []).length, 3);
    assert.match(read("src/components/ProfileCard.tsx"), /role="group" aria-label="Units"/);
    const l = read("src/components/Layout.tsx");
    assert.match(l, /<div className="wrap" key=\{units\}>/);
    assert.match(read("src/client/market.ts"), /hint: viewerUnits\(\),/);
  });
  it("no dual labels left in the app source", () => {
    for (const f of ["src/lib/units.ts", "src/client/snowview.ts", "src/components/Charts.tsx", "src/pages/m/index.tsx"])
      assert.doesNotMatch(read(f), /cm \(\$\{|\(\$\{inch/, f);
  });
});
