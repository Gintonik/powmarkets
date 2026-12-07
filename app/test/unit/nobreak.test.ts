// No orphaned numbers: a snow amount never splits
// from its unit, "by Sat, Dec 5?" stays together, countdowns and "Window opens Dec 4" never break, at every width.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { snowLabel, snowShort } from "../../src/lib/units.ts";
import { fmtLeft, nb } from "../../src/client/time.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");
const NBSP = " ";

describe("never split", () => {
  it("number and unit (cm and in)", () => {
    assert.equal(snowLabel(250, "metric"), `25${NBSP}cm`);
    assert.equal(snowLabel(250, "us"), `9.8${NBSP}in`);
    assert.equal(snowShort(155, null), `15.5${NBSP}cm`);
    assert.doesNotMatch(snowLabel(1234, "us") + snowLabel(5, "metric"), / /);
  });
  it("countdowns", () => {
    assert.equal(fmtLeft(4 * 86_400 + 19 * 3_600), `4d${NBSP}19h`);
    assert.equal(fmtLeft(3 * 3_600 + 5 * 60), `3h${NBSP}05m`);
    assert.equal(nb("Sat, Dec 5"), `Sat,${NBSP}Dec${NBSP}5`);
  });
  it("every market title: the amount and 'by <date>?' are each one unbreakable piece", () => {
    for (const f of ["src/pages/m/index.tsx", "src/pages/u/index.tsx", "src/components/MarketCards.tsx", "src/components/Featured.tsx"]) {
      const s = read(f);
      assert.doesNotMatch(s, /\}<\/span> by \{lastDayLabel|\)\} by \{lastDayLabel/, f);
      assert.match(s, /<span className="nw">by \{lastDayLabel\(m, n\.tz\)\}/, f);
    }
    assert.match(read("src/styles/pow.css"), /\.q-amt,\.nw\{white-space:nowrap\}/);
  });
  it("'Window opens Dec 4' keeps its date together", () => {
    assert.match(read("src/lib/snow.ts"), /Window opens \$\{nb\(dayWithWeekday\(ctx\.windowStart, ctx\.tz\)\)\}/);
  });
});

describe("ranges keep one unit", () => {
});

describe("the goal bar header", () => {
  it("fallen and needed each stay on one line, no separator character", () => {
    const b = read("src/components/GoalBar.tsx");
    assert.match(b, /<span className="goal-so">\s*<span className="nw">/);
    assert.match(b, /<span className="goal-need nw">/);
    assert.doesNotMatch(b, /· <b className="mono">/);
    assert.match(read("src/styles/pow.css"), /\.goal-fc-i\{white-space:nowrap\}/);
  });
});

describe("hero title", () => {
  it("'Trade the storm' ends with the POW flake, like the wordmark", () => {
    assert.match(read("src/pages/index.tsx"), /<h1 className="home-h">\s*\{TAGLINE\}\s*<Flake className="home-flake" \/>\s*<\/h1>/);
    assert.match(read("src/styles/pow.css"), /\.home-flake\{/);
  });
});
