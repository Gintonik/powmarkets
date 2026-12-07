// The goal bar's details on the market page : one chip per counted day, the next reading for
// depth markets, the time left in words. The bar itself is in goal.test.ts.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dayChips, inWords, nextReading } from "../../src/lib/snowbar.ts";
import { modelTotalsOf, soFarMmOf } from "../../src/client/snowview.ts";
import type { ForecastResponse, MarketSummary } from "../../src/lib/api-types.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");

describe("what the goal bar is fed", () => {
  const base = { phase: "open", report: null, snow_so_far: { status: "reported", window_total_mm: 40 } } as unknown as MarketSummary;
  const fc = { status: "ok", models: [{ model: "GFS", total_cm: 23, cumulative_cm: [] }, { model: "ECMWF", total_cm: 12, cumulative_cm: [] }] } as unknown as ForecastResponse;
  it("fallen so far from the reports; the reported result once in", () => {
    assert.equal(soFarMmOf(base), 40);
    assert.equal(soFarMmOf({ ...base, phase: "result_in", report: { value_mm: 160 } } as unknown as MarketSummary), 160);
    assert.equal(soFarMmOf({ ...base, snow_so_far: { status: "waiting_first_report", window_total_mm: null } } as unknown as MarketSummary), null);
  });
  it("the models' totals while it runs, none once a result is in or with no forecast", () => {
    assert.deepEqual(modelTotalsOf(base, fc).map((x) => x.model), ["ECMWF", "GFS"]);
    assert.deepEqual(modelTotalsOf({ ...base, phase: "settled_yes" } as unknown as MarketSummary, fc), []);
    assert.deepEqual(modelTotalsOf(base, { status: "unavailable" } as ForecastResponse), []);
  });
});

describe("chips and next reading", () => {
  const wd = [
    { date: "2026-12-03", start: 100, end: 200 },
    { date: "2026-12-04", start: 200, end: 300 },
    { date: "2026-12-05", start: 300, end: 400 },
  ];
  it("one chip per window day that has a number, in order; other days are ignored", () => {
    assert.deepEqual(dayChips(wd, [{ day: "2026-12-04", mm: 120 }, { day: "2026-12-03", mm: 0 }, { day: "2026-12-09", mm: 50 }]), [
      { date: "2026-12-03", mm: 0 },
      { date: "2026-12-04", mm: 120 },
    ]);
    assert.deepEqual(dayChips(wd, undefined), []);
    assert.deepEqual(dayChips(null, []), []);
  });
  it("the next reading is the next day boundary after now", () => {
    assert.equal(nextReading(wd, 150), 200);
    assert.equal(nextReading(wd, 200), 300);
    assert.equal(nextReading(wd, 400), null);
    assert.equal(nextReading(null, 0), null);
  });
  it("time left in words", () => {
    assert.equal(inWords(1000 + 18 * 3600, 1000), "≈ in 18 h");
    assert.equal(inWords(1000 + 40 * 60, 1000), "≈ in 40 min");
    assert.equal(inWords(1000, 1000), null);
  });
});

describe("market page top card", () => {
  const p = read("src/pages/m/index.tsx");
  it("the goal bar sits under the Settles line; chance and buttons share a row", () => {
    assert.doesNotMatch(p, /<StakeSVG|<SnowBar|className="legend"|className="stake-row"/);
    assert.ok(p.indexOf('className="settles"') < p.indexOf("<GoalBar"));
    assert.ok(p.indexOf("<GoalBar") < p.indexOf('className="odds-row"'));
    assert.match(p, /<div className="odds-row">[\s\S]*?<YesNoPills m=\{m\} big onPick=\{pickSide\} \/>/);
    assert.match(p, /<GoalBar[\s\S]*?size="page"[\s\S]*?details=\{\{/);
  });
  it("the page's details: next reading, snow on the ground, per-day chips", () => {
    const b = read("src/components/GoalBar.tsx");
    assert.match(b, /On the ground now/);
    assert.match(b, /Next reading/);
    assert.match(b, /className="goal-chip"/);
  });
});
