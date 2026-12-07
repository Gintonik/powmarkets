// The market page's Forecast panel.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (f: string) => readFileSync(join(import.meta.dirname, "../..", f), "utf8");

describe("forecast panel", () => {
  it("'closes Thu 08:00' under the axis at the window end, not inside the plot; the last day's label gives way", () => {
    const c = read("src/components/Charts.tsx");
    assert.match(
      c,
      // with the resort's zone: a US player looking at an Austrian market sees "Austrian time" (bug hunt 2026-12-07)
      /const closesText = `closes \$\{dayLabel\(m\.window_end, n\.tz, \{ month: undefined, day: undefined \}\)\} \$\{clock24\(m\.window_end, n\.tz\)\} \$\{zoneName\(n\.tz, m\.window_end\)\}`;/,
    );
    assert.match(c, /<text x=\{x\(1\)\} y=\{Ht - 10\} textAnchor="end">\s*\{closesText\}/);
    // any day name the "closes … Austrian time" label would touch gives way, not only the last one
    assert.match(c, /\{d < days && !dayHidden\(d\) && \(/);
    assert.match(c, /const dayHidden = \(d: number\) => x\(1\) - closesW < x\(\(d \+ 0\.5\) \/ days\) \+ \(dayText\(d\)\.length \* 6\.6\) \/ 2 \+ 8 && dayW > 0;/);
    assert.doesNotMatch(c, /y=\{Ht - B - 6\}[^>]*>\s*closes/);
    // the right-hand totals never drop onto the axis row
    assert.match(c, /cur\.y = Math\.min\(cur\.y, Ht - B, below \? below\.y - 13 : Infinity\);/);
  });
  it("'8 of 51 forecasts reach 24.1 cm' on the header, quiet, no pill", () => {
    const p = read("src/pages/m/index.tsx");
    assert.match(
      p,
      /<span className="fold-note">\s*\{fc\.ensemble\.clear_count\} of \{fc\.ensemble\.totals_cm\.length\} forecasts reach/,
    );
    assert.doesNotMatch(p, /clear-chip/);
    assert.match(read("src/styles/pow.css"), /\.fold-note\{[^}]*font-weight:400;[^}]*\}/);
  });
});
