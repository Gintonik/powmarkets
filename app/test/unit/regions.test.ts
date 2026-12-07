// Regions are seasonal (docs/webapp.md §3.8, product rule 2026-11-30). Data: GET /api/regions →
// [{ name, code, in_season, season_label }]. The filter shows "All" plus in-season regions; off-season regions sit
// under one collapsed "Off-season" entry (choosing one shows its settled markets only); no "no markets because…"
// card for an off-season region; an in-season region with no open market shows the plain empty state.
//
// NOT YET IN app/TEST-CONTRACT.md — invented names (to be aligned):
//   src/lib/regions.ts
//   export interface Region { name: string; code: string; in_season: boolean; season_label: string }
//   export function regionFilterModel(regions: Region[], selected: string | null): {
//     chips: { code: string; name: string; selected: boolean }[];   // "all" first, then in-season, API order
//     offSeason: { code: string; name: string; season_label: string; selected: boolean }[];
//     offSeasonOpen: boolean;   // true only when the selected region is off-season
//     settledOnly: boolean };   // true only when the selected region is off-season
//   export function regionEmptyState(region: Region | null, openMarkets: number): string | null;
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";

type Regions = typeof import("../../src/lib/regions.ts");
let rg: Regions;
before(async () => {
  rg = await import("../../src/lib/regions.ts");
});

const R = [
  { name: "Alps", code: "alps", in_season: true, season_label: "Nov–Apr" },
  { name: "Andes", code: "andes", in_season: false, season_label: "Jun–Oct" },
  { name: "Japan", code: "japan", in_season: true, season_label: "Dec–Mar" },
  { name: "New Zealand", code: "nz", in_season: false, season_label: "Jun–Oct" },
  { name: "Rockies", code: "rockies", in_season: true, season_label: "Nov–Apr" },
];

describe("regionFilterModel", () => {
  it("All first, then in-season regions in API order; off-season collapsed separately", () => {
    const m = rg.regionFilterModel(R, null);
    assert.deepEqual(
      m.chips.map((c) => [c.code, c.name]),
      [
        ["all", "All"],
        ["alps", "Alps"],
        ["japan", "Japan"],
        ["rockies", "Rockies"],
      ],
    );
    assert.deepEqual(
      m.offSeason.map((c) => c.code),
      ["andes", "nz"],
    );
    assert.equal(m.offSeason[0]!.season_label, "Jun–Oct");
    assert.equal(m.offSeasonOpen, false);
    assert.equal(m.settledOnly, false);
    assert.deepEqual(
      m.chips.filter((c) => c.selected).map((c) => c.code),
      ["all"],
    );
  });
  it("selecting an in-season region", () => {
    const m = rg.regionFilterModel(R, "japan");
    assert.deepEqual(
      m.chips.filter((c) => c.selected).map((c) => c.code),
      ["japan"],
    );
    assert.equal(m.offSeasonOpen, false);
    assert.equal(m.settledOnly, false);
  });
  it("selecting an off-season region opens the Off-season entry and shows settled markets only", () => {
    const m = rg.regionFilterModel(R, "andes");
    assert.equal(m.offSeasonOpen, true);
    assert.equal(m.settledOnly, true);
    assert.deepEqual(
      m.offSeason.filter((c) => c.selected).map((c) => c.code),
      ["andes"],
    );
    assert.ok(!m.chips.some((c) => c.selected));
    assert.ok(!m.chips.some((c) => c.code === "andes"), "off-season region never becomes a chip");
  });
  it("unknown selection falls back to All", () => {
    const m = rg.regionFilterModel(R, "atlantis");
    assert.deepEqual(
      m.chips.filter((c) => c.selected).map((c) => c.code),
      ["all"],
    );
  });
  it("no off-season regions → empty Off-season list; all off-season → only All", () => {
    assert.deepEqual(
      rg.regionFilterModel(
        R.filter((r) => r.in_season),
        null,
      ).offSeason,
      [],
    );
    const m = rg.regionFilterModel(
      R.map((r) => ({ ...r, in_season: false })),
      null,
    );
    assert.deepEqual(
      m.chips.map((c) => c.code),
      ["all"],
    );
    assert.equal(m.offSeason.length, R.length);
  });
});

describe("regionEmptyState", () => {
  it("in-season with no open market → the plain empty state", () => {
    assert.equal(
      rg.regionEmptyState(R[0]!, 0),
      "No storms here right now. We open a market when one lines up.",
    );
  });
  it("never a card for an off-season region", () => {
    assert.equal(rg.regionEmptyState(R[1]!, 0), null);
  });
  it("no empty state when markets are open", () => {
    assert.equal(rg.regionEmptyState(R[0]!, 2), null);
  });
});
