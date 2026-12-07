// "More snow: from Tue evening, heaviest Wed": computed from the models' 3-hour forecast,
// never hand-written; display only; shown before and during the window, hidden after it.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { forecastTiming, partOfDay } from "../../src/lib/forecast-timing.ts";

const SRC = fileURLToPath(new URL("../../src/", import.meta.url));
const read = (rel: string) => readFileSync(SRC + rel, "utf8");

const TZ = "America/Los_Angeles";
const START = 1_796_745_600; // Tue Dec 8 2026 08:00 Pacific
const steps = (n: number) => Array.from({ length: n }, (_, i) => START + (i + 1) * 10_800);
const cum = (incs: number[]) => incs.reduce<number[]>((a, v) => [...a, (a.at(-1) ?? 0) + v], []);
const from = (n: number, i: number, cm = 3) => cum(Array.from({ length: n }, (_, k) => (k >= i ? cm : 0)));
const before = START - 86_400;

describe("forecast timing line", () => {
  it("Stevens Pass, live forecast of 2026-12-05: snow from Tue evening, heaviest night", () => {
    const s = steps(16);
    const models = [
      { model: "ECMWF", cumulative_cm: [0, 2, 4, 6, 10, 13, 18, 20, 21, 21, 21, 22, 23, 25, 32, 39] },
      { model: "GFS", cumulative_cm: [0, 0, 0, 0, 5, 11, 12, 12, 12, 12, 13, 14, 14, 14, 14, 17] },
      { model: "ICON", cumulative_cm: [0, 0, 0, 0, 2, 6, 7, 8, 8, 8, 8, 9, 11, 11, 11, 11] },
      { model: "GEM", cumulative_cm: Array(16).fill(0) },
    ];
    assert.equal(
      forecastTiming({ models, steps: s, tz: TZ, nowS: before, windowEnd: s[15]! }),
      "More snow: from Tue evening, heaviest night",
    );
  });
  it("models more than 12 h apart on the start: a range", () => {
    const s = steps(16);
    const models = [from(16, 1), from(16, 1), from(16, 7), from(16, 7)].map((c, i) => ({ model: `M${i}`, cumulative_cm: c }));
    assert.equal(forecastTiming({ models, steps: s, tz: TZ, nowS: before, windowEnd: s[15]! }), "More snow: Tue afternoon – Wed morning, heaviest Wed");
  });
  it("models more than 48 h apart: they disagree on timing", () => {
    const s = steps(40); // a 5-day window
    const models = [from(40, 0), from(40, 0), from(40, 20), from(40, 20)].map((c, i) => ({ model: `M${i}`, cumulative_cm: c }));
    assert.equal(forecastTiming({ models, steps: s, tz: TZ, nowS: before, windowEnd: s[39]! }), "More snow: models disagree on timing");
  });
  it("only one model shows real snow: they disagree on snow; none does: little snow", () => {
    const s = steps(16);
    const zero = Array(16).fill(0);
    const one = [{ model: "A", cumulative_cm: from(16, 2) }, { model: "B", cumulative_cm: zero }, { model: "C", cumulative_cm: zero }];
    assert.equal(forecastTiming({ models: one, steps: s, tz: TZ, nowS: before, windowEnd: s[15]! }), "More snow: models disagree");
    // a 1 cm trickle is not snow
    const none = [{ model: "A", cumulative_cm: zero }, { model: "B", cumulative_cm: cum(zero.map((_, k) => (k === 15 ? 1 : 0))) }];
    assert.equal(forecastTiming({ models: none, steps: s, tz: TZ, nowS: before, windowEnd: s[15]! }), "More snow: little expected before close");
  });
  it("during the window: 'snow now' when it is already snowing; hidden after the window", () => {
    const s = steps(16);
    const models = [{ model: "A", cumulative_cm: from(16, 0) }, { model: "B", cumulative_cm: from(16, 1) }];
    assert.match(forecastTiming({ models, steps: s, tz: TZ, nowS: s[2]! - 3600, windowEnd: s[15]! })!, /^More snow: falling now, heaviest /);
    assert.equal(forecastTiming({ models, steps: s, tz: TZ, nowS: s[15]!, windowEnd: s[15]! }), null);
  });
  it("parts of the day in the market's own time; the small hours belong to the night before", () => {
    assert.equal(partOfDay(START, TZ).label, "Tue morning"); // 08:00
    assert.equal(partOfDay(START + 4 * 3600, TZ).label, "Tue afternoon"); // 12:00
    assert.equal(partOfDay(START + 10 * 3600, TZ).label, "Tue evening"); // 18:00
    assert.equal(partOfDay(START + 18 * 3600, TZ).label, "Tue night"); // 02:00 Wednesday
    assert.equal(partOfDay(START, "Asia/Tokyo").label, "Tue night"); // 01:00 Wednesday in Tokyo is still Tuesday night
  });
  it("always 'Forecast:', short enough for one line on a phone", () => {
    const s = steps(16);
    const models = [from(16, 1), from(16, 1), from(16, 7), from(16, 7)].map((c, i) => ({ model: `M${i}`, cumulative_cm: c }));
    const line = forecastTiming({ models, steps: s, tz: TZ, nowS: before, windowEnd: s[15]! })!;
    assert.match(line, /^More snow: /);
    assert.ok(line.length <= 60, line);
    // Crystal Mountain, live: the longest one-day line
    const crystal = [
      { model: "ECMWF", cumulative_cm: [0, 0, 0, 2, 7, 9, 9, 9, 9, 9, 9, 9, 10, 11, 14, 20] },
      { model: "GFS", cumulative_cm: [1, 8, 15, 20, 23, 25, 25, 25, 25, 25, 26, 26, 26, 27, 29, 37] },
      { model: "ICON", cumulative_cm: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1] },
      { model: "GEM", cumulative_cm: [2, 2, 4, 6, 7, 7, 7, 8, 8, 8, 8, 8, 8, 8, 8, 8] },
    ];
    assert.equal(forecastTiming({ models: crystal, steps: s, tz: TZ, nowS: before, windowEnd: s[15]! }), "More snow: from Tue morning, heaviest evening");
  });
  it("not under the bar anywhere: the cards, the featured market and the market page (its Forecast panel has it)", () => {
    for (const f of ["pages/m/index.tsx", "components/MarketCards.tsx", "components/Featured.tsx"]) assert.doesNotMatch(read(f), /timing=/, f);
    assert.match(read("pages/m/index.tsx"), /<GoalBar\s+size="page"\s+brief/);
    assert.match(read("components/GoalBar.tsx"), /\{p\.timing && !p\.brief && <div className="goal-timing">\{p\.timing\}<\/div>\}/);
    assert.match(read("client/snowview.ts"), /if \(finalPhases\.has\(m\.phase\) \|\| !fc \|\| \(fc\.status !== "ok" && fc\.status !== "stale"\)\) return null;/);
  });
});
