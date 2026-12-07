// src/lib/units.ts — docs/webapp.md §5.9: mm / 10 cm, one decimal only when not whole. Design decision
// 2026-12-01: a cm / in toggle, one unit at a time; inches to one decimal (25 cm → 9.8 in).
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";

type Units = typeof import("../../src/lib/units.ts");
let u: Units;
before(async () => {
  u = await import("../../src/lib/units.ts");
});

describe("snowLabel (one unit at a time, viewer's cm / in toggle)", () => {
  const cases: [number, "us" | "metric" | null, string][] = [
    [300, "metric", "30\u00A0cm"],
    [300, null, "30\u00A0cm"],
    [305, "metric", "30.5\u00A0cm"],
    [0, "metric", "0\u00A0cm"],
    [1, "metric", "0.1\u00A0cm"],
    [1_000, "metric", "100\u00A0cm"],
    [250, "us", "9.8\u00A0in"], // 9.84: the line in inches never rounds to a whole number that changes it
    [150, "us", "5.9\u00A0in"],
    [254, "us", "10\u00A0in"],
    [127, "us", "5\u00A0in"],
    [300, "us", "11.8\u00A0in"],
    [0, "us", "0\u00A0in"],
    [13, "us", "0.5\u00A0in"],
  ];
  for (const [mm, hint, want] of cases) {
    it(`${mm} mm, ${hint} → ${want}`, () => assert.equal(u.snowLabel(mm, hint), want));
  }
  it("never two units in one label", () => {
    for (let mm = 0; mm <= 3_000; mm++) {
      assert.doesNotMatch(u.snowLabel(mm, "us"), /cm/);
      assert.doesNotMatch(u.snowLabel(mm, "metric"), /in/);
    }
  });
  it("inches: tenths, half up; whole only when exactly whole (253 mm -> 10.0, 254 mm -> 10)", () => {
    for (let mm = 0; mm <= 3_000; mm++) {
      const t = Math.floor((mm * 100 + 127) / 254);
      assert.equal(u.snowLabel(mm, "us"), `${(mm * 10) % 254 === 0 ? (mm * 10) / 254 : `${Math.floor(t / 10)}.${t % 10}`} in`);
    }
  });
  it("elevations and chart numbers", () => {
    assert.equal(u.elevLabel(540, "metric"), "540\u00A0m");
    assert.equal(u.elevLabel(540, "us"), "1,772\u00A0ft");
    assert.equal(u.snowNum(25, "us"), 9.8);
    assert.equal(u.snowNum(25, "metric"), 25);
    assert.equal(u.snowUnit("us"), "in");
  });
});
