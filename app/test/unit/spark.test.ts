// The home featured card: a YES-price sparkline from open to
// now with the current price and the change today, then the compact snow-so-far bar; $ traded and the window line
// stay as the left column's footer.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sparkModel } from "../../src/lib/spark.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");
const H = 3_600;
const NOW = 1_796_200_000;

describe("sparkline", () => {
  it("+5¢ today: against the last price at or before 24 h ago", () => {
    const m = sparkModel([[NOW - 50 * H, 5_000], [NOW - 30 * H, 5_000], [NOW - 2 * H, 5_400]], NOW, 5_500);
    assert.ok(m);
    assert.deepEqual(m.change, { cents: 5, since: "today" });
    assert.equal(m.startBps, 5_000);
    assert.equal(m.nowBps, 5_500);
    assert.equal(m.dot.x, 100);
    assert.ok(m.line.startsWith("M0 ") && m.area.endsWith("Z"));
  });
  it("younger than a day: the change is since open; a fall is negative", () => {
    const m = sparkModel([[NOW - 5 * H, 5_000]], NOW, 4_700);
    assert.deepEqual(m?.change, { cents: -3, since: "since open" });
  });
  it("no history: nothing to draw; future points are ignored", () => {
    assert.equal(sparkModel([], NOW, 5_000), null);
    assert.equal(sparkModel([[NOW + 10, 5_000]], NOW, 5_000), null);
  });
  it("a flat price still gets a 10¢-tall box (no division by zero), inside 0..100¢", () => {
    const m = sparkModel([[NOW - 2 * H, 9_900]], NOW, 9_900);
    assert.ok(m && Number.isFinite(m.dot.y) && m.dot.y >= 0 && m.dot.y <= 100);
  });
});

describe("featured card", () => {
  const f = read("src/components/Featured.tsx");
  it("the buttons, the brief goal bar, one footer line; no price row (it repeated the Yes button)", () => {
    const pills = f.indexOf("<YesNoPills m={m} big />");
    const bar = f.indexOf("<GoalBar");
    const meta = f.indexOf('className="feat-meta"');
    assert.ok(pills > 0 && pills < bar && bar < meta);
    assert.doesNotMatch(f, /<PriceSpark/);
    assert.match(f, /<GoalBar[\s\S]*?size="hero"\s+brief[\s\S]*?\/>/);
  });
  it("the price label and the change chip; green / red only for the price move", () => {
    const s = read("src/components/PriceSpark.tsx");
    assert.match(s, /\{formatCents\(model\.nowBps, true\)\}/);
    assert.match(s, /className=\{`spark-chg \$\{model\.change\.cents > 0 \? "up" : model\.change\.cents < 0 \? "dn" : ""\}`\}/);
    assert.match(s, /\{model\.change\.since\}/);
  });
});
