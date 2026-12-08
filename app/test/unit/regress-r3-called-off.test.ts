// Regression, docs/webapp.md §13 ruling 3 (§3.7, §5.5). In phase `called_off` the result value is never shown.
// No proposal ever made (void_market): "{source} never reported {day}" (or "every day"). After a challenge ruled
// called off (admin_resolve VOID; since SPEC v0.13 an unruled challenge keeps the posted result instead): "After a
// challenge, the market was called off."
// Both: every share pays 50¢.
//
// NEW CONTRACT HOOKS (src/lib/snow.ts):
//   export function calledOffText(m: { report: object | null; dispute: object | null }, sourceName: string,
//     missingDay: string | null /* "YYYY-MM-DD" */): string;
//   SnowCtx gains `phase?: Phase`; with phase "called_off" snowSoFarText never shows a result value.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";

type Snow = typeof import("../../src/lib/snow.ts");
let sn: Snow;
before(async () => {
  sn = await import("../../src/lib/snow.ts");
});

const SRC = "Niseko Grand Hirafu snow report";
const report = {
  outcome: "Yes",
  value_mm: 410,
  observed_until: 1,
  proposed_at: 1,
  dispute_deadline: 2,
};
const dispute = {
  disputer: "8GvFdXxAp1e867m63mLf3jdSpKXF2vLMRFoYDVeV4oNH",
  disputed_at: 2,
  ruling_deadline: 3,
};
const NO_RESULT = /\d+(\.\d)? cm|\d+ in\b/;

describe("R3: calledOffText", () => {
  it("void_market with a known missing day: '{source} never reported {day}', 50¢, no value", () => {
    const t = sn.calledOffText({ report: null, dispute: null }, SRC, "2026-11-25");
    assert.ok(t.includes(`${SRC} never reported`), t);
    assert.ok(t.includes("Nov 25"), t);
    assert.ok(t.includes("50¢"), t);
    assert.ok(!NO_RESULT.test(t), t);
  });
  it("void_market with no known day: '… never reported every day'", () => {
    const t = sn.calledOffText({ report: null, dispute: null }, SRC, null);
    assert.ok(t.includes(`${SRC} never reported every day`), t);
    assert.ok(t.includes("50¢"), t);
  });
  it("void_stale_dispute: the exact challenge sentence, 50¢, and never the proposed value", () => {
    const t = sn.calledOffText({ report, dispute }, SRC, "2026-11-25");
    assert.ok(t.includes("After a challenge, the market was called off."), t);
    assert.ok(t.includes("50¢"), t);
    assert.ok(!t.includes("41") && !NO_RESULT.test(t), t);
    assert.ok(!t.includes("never reported"), t);
  });
});

describe("R3: snowSoFarText never shows a result value in phase called_off", () => {
  const snow = {
    status: "settled",
    window_total_mm: 380,
    days_reported: 2,
    days_in_window: 3,
    latest: null,
    source_name: SRC,
    usual_update_local: null,
    base_depth_mm: null,
    powscout: null,
    feed_generated_at: null,
    is_live: false,
  } as never;
  const ctx = {
    shortName: "Niseko",
    sourceName: SRC,
    tz: "Asia/Tokyo",
    nowS: 1_764_860_000,
    reportValueMm: 410,
  };
  for (const hint of ["us", "metric", null] as const) {
    it(`hint ${hint}`, () => {
      const r = sn.snowSoFarText(snow, { ...ctx, hint, phase: "called_off" } as never);
      assert.ok(r.main.trim().length > 0);
      assert.ok(!r.main.includes("41\u00A0cm") && !r.main.includes("38\u00A0cm"), r.main);
      assert.ok(!NO_RESULT.test(r.main), r.main);
    });
  }
  it("other settled phases still show the result (no over-correction)", () => {
    const r = sn.snowSoFarText(snow, { ...ctx, hint: "metric", phase: "settled_yes" } as never);
    assert.ok(r.main.includes("41\u00A0cm"), r.main);
  });
});
