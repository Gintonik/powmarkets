// D56 as amended 2026-12-01 (docs/oracle.md §21.6 step 4, docs/oracle-decisions.md D56): PowScout's
// `station_N_depth_now` is compared with OUR reading nearest PowScout's stated station time (not our latest one);
// that reading must be within 2 h of the stated time, else `pick_unverifiable`; the values must agree within
// max(10 cm, 20%), else `pick_mismatch`. Written from the spec only.
//
// ASSUMED INTERFACE (stations.ts is pure, §21.4, so the comparison lives there):
//   depthCrossCheck(readings: readonly { at_ms: number; mm: number }[], stated: { at_ms: number; mm: number })
//     -> { ok: true; reading: { at_ms; mm } } | { ok: false; reason: "pick_unverifiable" | "pick_mismatch"; detail }
// §21.12a item 5 (binding): refuse when |ours - PowScout's| > max(100 mm, 0.2 x ours); <= 2 h is usable.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { depthCrossCheck } from "../../../src/stations.ts";

const H = 3_600_000;
const T = Date.parse("2026-12-01T06:00:00Z");
type R =
  | { ok: true; reading: { at_ms: number; mm: number } }
  | { ok: false; reason: string; detail: string };
const run = (readings: { at_ms: number; mm: number }[], stated: { at_ms: number; mm: number }) =>
  depthCrossCheck(readings, stated) as unknown as R;

function agrees(
  readings: { at_ms: number; mm: number }[],
  stated: { at_ms: number; mm: number },
  at?: number,
): void {
  const r = run(readings, stated);
  assert.ok(r.ok, r.ok ? "" : `${r.reason}: ${r.detail}`);
  if (at !== undefined) assert.equal(r.reading.at_ms, at);
}
function fails(
  readings: { at_ms: number; mm: number }[],
  stated: { at_ms: number; mm: number },
  reason: string,
): void {
  const r = run(readings, stated);
  assert.ok(!r.ok, "accepted");
  assert.equal(r.reason, reason, r.detail);
}

describe("D56 amended: the reading nearest PowScout's stated time, not the latest", () => {
  it("a storm since PowScout's reading: ours then agrees, our latest does not → accepted", () => {
    const readings = [
      { at_ms: T - H, mm: 1000 },
      { at_ms: T, mm: 1000 },
      { at_ms: T + 6 * H, mm: 1600 },
    ];
    agrees(readings, { at_ms: T + 20 * 60_000, mm: 1000 }, T);
  });
  it("PowScout's value matches only our latest, not the reading at its time → pick_mismatch", () => {
    const readings = [
      { at_ms: T, mm: 1000 },
      { at_ms: T + 6 * H, mm: 1600 },
    ];
    fails(readings, { at_ms: T, mm: 1600 }, "pick_mismatch");
  });
  it("the order of the readings does not matter", () => {
    const readings = [
      { at_ms: T + 6 * H, mm: 1600 },
      { at_ms: T, mm: 1000 },
      { at_ms: T - 6 * H, mm: 400 },
    ];
    agrees(readings, { at_ms: T - 5 * H, mm: 400 }, T - 6 * H);
  });
});

describe("D56: within 2 h, else pick_unverifiable", () => {
  it("exactly 2 h away is still within", () => {
    agrees([{ at_ms: T, mm: 1000 }], { at_ms: T + 2 * H, mm: 1000 }, T);
    agrees([{ at_ms: T, mm: 1000 }], { at_ms: T - 2 * H, mm: 1000 }, T);
  });
  it("2 h and 1 min away (both sides) → pick_unverifiable", () => {
    fails([{ at_ms: T, mm: 1000 }], { at_ms: T + 2 * H + 60_000, mm: 1000 }, "pick_unverifiable");
    fails([{ at_ms: T, mm: 1000 }], { at_ms: T - 2 * H - 60_000, mm: 1000 }, "pick_unverifiable");
  });
  it("no reading at all → pick_unverifiable", () => {
    fails([], { at_ms: T, mm: 1000 }, "pick_unverifiable");
  });
  it("too far away AND a different value → pick_unverifiable (time is checked first: a human looks)", () => {
    fails([{ at_ms: T, mm: 1000 }], { at_ms: T + 5 * H, mm: 3000 }, "pick_unverifiable");
  });
});

describe("D56: within max(10 cm, 20%), else pick_mismatch", () => {
  it("shallow snow: the 10 cm floor (30 cm vs 40 cm ok, 41 cm refused)", () => {
    agrees([{ at_ms: T, mm: 300 }], { at_ms: T, mm: 400 });
    agrees([{ at_ms: T, mm: 400 }], { at_ms: T, mm: 300 });
    fails([{ at_ms: T, mm: 300 }], { at_ms: T, mm: 410 }, "pick_mismatch");
    fails([{ at_ms: T, mm: 410 }], { at_ms: T, mm: 300 }, "pick_mismatch");
  });
  it("deep snow: the 20% band (200 cm vs 235 cm ok, vs 150 cm and 255 cm refused)", () => {
    agrees([{ at_ms: T, mm: 2000 }], { at_ms: T, mm: 2350 });
    fails([{ at_ms: T, mm: 2000 }], { at_ms: T, mm: 1500 }, "pick_mismatch");
    fails([{ at_ms: T, mm: 2000 }], { at_ms: T, mm: 2550 }, "pick_mismatch");
  });
  it("zero snow: PowScout 0 cm vs ours 10 cm ok, 11 cm refused", () => {
    agrees([{ at_ms: T, mm: 100 }], { at_ms: T, mm: 0 });
    fails([{ at_ms: T, mm: 110 }], { at_ms: T, mm: 0 }, "pick_mismatch");
  });
  it("§21.12a: the 20% is of OUR value (ours 200 cm: PowScout 160 cm ok; ours 160 cm: PowScout 200 cm refused)", () => {
    agrees([{ at_ms: T, mm: 2000 }], { at_ms: T, mm: 1600 });
    fails([{ at_ms: T, mm: 1600 }], { at_ms: T, mm: 2000 }, "pick_mismatch");
  });
  it("exactly 20% of ours is accepted, one mm more refused", () => {
    agrees([{ at_ms: T, mm: 1500 }], { at_ms: T, mm: 1800 });
    fails([{ at_ms: T, mm: 1500 }], { at_ms: T, mm: 1801 }, "pick_mismatch");
  });
  it("exactly equal is accepted", () => {
    agrees([{ at_ms: T, mm: 1820 }], { at_ms: T, mm: 1820 });
  });
});

describe("review H1: D56 compares against our reading clamped at 0", () => {
  it("ours -45 mm (counts as 0) vs PowScout 6 cm: agreement (60 mm ≤ 100 mm), and the reading used is 0", () => {
    const r = run([{ at_ms: T, mm: -45 }], { at_ms: T, mm: 60 });
    assert.ok(r.ok, r.ok ? "" : `${r.reason}: ${r.detail}`);
    assert.equal(r.reading.mm, 0);
  });
});
