// config/regions.yaml: the "Eastern North America" region (2026-12-02; SPEC §6.5, docs/oracle.md D31).
// Reads the REAL regions file so the inbox accepts a PICK there in season and refuses it off season.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { parsePowscout } from "../../../src/inbox/powscout.ts";
import { loadRegions } from "../../../src/inbox/regions.ts";
import { ctx, edit, pickFields, report } from "../../helpers/powscout.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";

const REGIONS = loadRegions(join(REPO_ROOT, "config/regions.yaml"));

const easternPick = (start: string, end: string, stormDate: string) =>
  edit(pickFields(), {
    storm_id: `EASTNA-${stormDate}-tremblant`,
    region: "Eastern North America",
    resort: "Mont Tremblant",
    country: "CA",
    resort_lat_lon: "46.20944, -74.58556",
    resort_timezone: "America/Toronto",
    backup_resorts: null,
    storm_window_local: `${start}T07:00-05:00/${end}T07:00-05:00`,
    storm_window_utc: `${start}T12:00Z/${end}T12:00Z`,
    settlement_source_url: "https://www.tremblant.ca/en/mountain-report",
  });

describe("regions.yaml: Eastern North America (EASTNA)", () => {
  it("is in the real regions file with code EASTNA and season 11-15..04-15", () => {
    const r = REGIONS.find((x) => x.name === "Eastern North America");
    assert.ok(r, "region missing");
    assert.equal(r.code, "EASTNA");
    assert.deepEqual(r.season, { from: "11-15", to: "04-15" });
  });
  it("California (CALIFORNIA, 11-01..04-30) is in the real regions file", () => {
    const r = REGIONS.find((x) => x.name === "California");
    assert.ok(r, "region missing");
    assert.equal(r.code, "CALIFORNIA");
    assert.deepEqual(r.season, { from: "11-01", to: "04-30" });
  });
  it("Pyrenees and Carpathians (12-01..04-15) are in the real regions file", () => {
    for (const [name, code] of [
      ["Pyrenees", "PYRENEES"],
      ["Carpathians", "CARPATHIANS"],
    ] as const) {
      const r = REGIONS.find((x) => x.name === name);
      assert.ok(r, `${name} missing`);
      assert.equal(r.code, code);
      assert.deepEqual(r.season, { from: "12-01", to: "04-15" });
    }
  });
  it("the existing regions are unchanged", () => {
    for (const [name, code] of [
      ["Alps", "ALPS"],
      ["Rockies", "ROCKIES"],
      ["Pacific NW", "PNW"],
      ["Japan", "JAPAN"],
      ["New Zealand", "NZ"],
    ] as const)
      assert.equal(REGIONS.find((x) => x.name === name)?.code, code, name);
  });
  it("a PICK in season (Dec 3) is accepted", () => {
    const res = parsePowscout(
      report(easternPick("2026-12-03", "2026-12-05", "20261203")),
      ctx({ regions: REGIONS }),
    );
    assert.deepEqual(res.errors, []);
  });
  it("a PICK starting 11-10 (EST, before 11-15) is accepted with an out-of-season warning (§20.12)", () => {
    const res = parsePowscout(
      report(easternPick("2026-11-10", "2026-11-12", "20261110")),
      ctx({ regions: REGIONS }),
    );
    // only the season matters here (the window may be in the past for the fixture clock)
    assert.ok(
      !res.errors.some((e) => e.message.includes("off-season")),
      JSON.stringify(res.errors),
    );
    assert.ok(
      (res.warnings ?? []).some((e) =>
        e.message.includes(
          "region Eastern North America is outside its usual season (11-15–04-15)",
        ),
      ),
      JSON.stringify(res.warnings),
    );
  });
});
