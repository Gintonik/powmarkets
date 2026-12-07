// "Snow so far" on the forecast chart: a bold line of the measured snow at the settlement station,
// in the counting state's blue, with one mark per counted day ("Fri +10.1", the day chip's own number). The numbers
// come from pow-web (readings.ts measuredLine), never recomputed here. And the forecast hint is about the snow still to
// come: "More snow: little expected before close", never "Forecast: little snow expected" next to "IT'S DUMPING".
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { TONE_COLOR } from "../../src/lib/market-state.ts";
import { forecastTiming } from "../../src/lib/forecast-timing.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");

describe("forecast chart: measured so far", () => {
  const c = read("src/components/Charts.tsx");
  it("a thin glowing line: red under the line, green once reached, the whole line at once", () => {
    assert.match(c, /export const MEASURED_SHORT = "#FF6B7A";/);
    assert.match(read("src/styles/night.css"), /--no:#FF6B7A;/);
    assert.match(c, /export const MEASURED_REACHED = "#3fb886";/);
    assert.equal(TONE_COLOR.green, "#3fb886");
    assert.match(c, /const reached = measEnd !== null && measEnd\[1\] >= m\.threshold_mm;/);
    assert.match(c, /const MEASURED = reached \? MEASURED_REACHED : MEASURED_SHORT;/);
    assert.match(c, /const measD = meas \? monotonePath\(/);
    assert.match(c, /<path d=\{measD\} fill="none" stroke=\{MEASURED\} strokeWidth="2\.4" /);
    assert.match(c, /filter="url\(#meas-glow\)"/);
    // the glow barely there, the end label "live"
    assert.match(c, /<feGaussianBlur stdDeviation="1\.5" \/>/);
    assert.match(c, /strokeWidth="5" opacity="\.12" filter="url\(#meas-glow\)"/);
    assert.match(c, /\n\s+live\n/);
    assert.doesNotMatch(c, /\n\s+measured\n/);
    // no fill under the line (the red/green hue felt weird)
    assert.doesNotMatch(c, /meas-fill|measAreaD/);
    assert.match(c, /opacity=\{meas \? "\.6" : undefined\}/);
    assert.match(c, /m\.snow_so_far\.measured/);
  });
  it("no dots or day labels on the chart; under it only the total so far (the line is easy to read)", () => {
    const svg = c.slice(c.indexOf('<g className="measured">'), c.indexOf("</svg>", c.indexOf('<g className="measured">')));
    assert.doesNotMatch(svg, /<circle/);
    assert.doesNotMatch(svg, /marks\.map/);
    assert.match(c, /<div className="meas-row" style=\{\{ color: MEASURED \}\}>/);
    // no wrapped line starts with a "·": each separator sits at the end of the item before it
    assert.match(c, /\{i < all\.length - 1 && " ·"\}/);
    assert.doesNotMatch(c, /\{" · "\}/);
    assert.match(c, /const numOf = \(mm: number\) => snowLabel\(mm, n\.hint\)\.replace\(/);
    // no per-day numbers in the row: the day chips already have them
    const row = c.slice(c.indexOf('<div className="meas-row"'), c.indexOf("</div>", c.indexOf('<div className="meas-row"')));
    assert.doesNotMatch(row, /marks/);
    assert.match(row, /Live <b className="mono">/);
    assert.doesNotMatch(row, /Measured so far/);
    assert.match(row, /line reached/);
  });
  it("no separate 'so far' dot when the line is there; the (i) explains the colours", () => {
    assert.match(c, /\{!meas && reportedCm !== null && reportedCm > 0 && \(/);
    assert.match(read("src/pages/m/index.tsx"), /the live line is the snow measured at the settlement station so far: red until it reaches the line, then green/);
  });
});

describe("forecast hint: the snow still to come", () => {
  const H = 3600;
  const s = Array.from({ length: 16 }, (_, i) => 1_796_400_000 + (i + 1) * 3 * H);
  const flat = [0, 0, 0].map((_, k) => ({ model: `M${k}`, cumulative_cm: s.map(() => 0) }));
  it("little snow: 'More snow: little expected before close'", () => {
    assert.equal(
      forecastTiming({ models: flat, steps: s, tz: "UTC", nowS: s[0]! - 3 * H, windowEnd: s[15]! }),
      "More snow: little expected before close",
    );
  });
  it("no variant starts with 'Forecast:'", () => {
    assert.doesNotMatch(read("src/lib/forecast-timing.ts").replace(/^\/\/.*$/gm, ""), /"Forecast: |`Forecast: /);
  });
});
