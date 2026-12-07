// The station is private until a market is Finalized; inches show a decimal unless exactly whole;
// a blocked buy offers the largest amount the pool takes.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { snowLabel } from "../../src/lib/units.ts";
import { maxBuy } from "../../src/lib/maxbet.ts";
import { buyPlan } from "../../src/lib/trade.ts";
import { buyImpactBps, IMPACT_BLOCK_BPS } from "../../src/lib/impact.ts";
import { neutralSettle } from "../../src/lib/settle-words.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");
const U = 1_000_000n;

describe("inches", () => {
  it("one decimal unless the amount is exactly whole", () => {
    assert.equal(snowLabel(253, "us"), "10.0 in");
    assert.equal(snowLabel(254, "us"), "10 in");
    assert.equal(snowLabel(300, "us"), "11.8 in");
    assert.equal(snowLabel(0, "us"), "0 in");
    assert.equal(snowLabel(508, "us"), "20 in");
  });
});

describe("max bet at this pool size", () => {
  const pool = { y: 20n * U, n: 20n * U, total_shares: 20n * U, fee_bps: 200, protocol_fee_share_bps: 2500 };
  it("the largest whole-cent buy at or under the 15% block; one cent more is blocked", () => {
    const mx = maxBuy(pool, "yes", pool.y, pool.n);
    assert.ok(mx !== null && mx > U && mx % 10_000n === 0n, String(mx));
    const at = buyPlan(pool, "yes", mx!, 100)!;
    assert.ok(buyImpactBps(at.quote, mx!, pool.y, pool.n) <= IMPACT_BLOCK_BPS);
    const over = buyPlan(pool, "yes", mx! + 10_000n, 100)!;
    assert.ok(buyImpactBps(over.quote, mx! + 10_000n, pool.y, pool.n) > IMPACT_BLOCK_BPS);
  });
  it("the panel shows it instead of a dead end", () => {
    const t = read("src/components/TradePanel.tsx");
    assert.match(t, /const mx = maxBuy\(pool, side, bought, other\);/);
    assert.match(t, /Max \{formatUsd\(mx, "floor"\)\} at this pool size\./);
  });
});

describe("station private until settled", () => {
  it("neutral words while open", () => {
    assert.equal(neutralSettle("station"), "Settled by an automatic snow station");
    assert.equal(neutralSettle(undefined), "Settled by an automatic snow station");
    assert.equal(neutralSettle("resort_report"), "Settled from the resort's snowfall report");
  });
  it("the market page and the rules panel use them; the rules text only when the API sends it", () => {
    const m = read("src/pages/m/index.tsx");
    // the page's top box: no settle line (cluttered), a small Rules link in the top row
    assert.doesNotMatch(m, /neutralSettle|className="settles/);
    assert.match(m, /<a\s+className="top-rules"\s+href="#rules"/);
    assert.match(read("src/components/RulesPanel.tsx"), /<details className="rules" id="rules">/);
    const r = read("src/components/RulesPanel.tsx");
    assert.match(r, /const text = ok \? m\.rules_text : null;/);
    assert.match(r, /<p className="muted">\{RULES_PRIVATE\}<\/p>/);
  });
});

describe("depth gain on the page, the method in the docs", () => {
  it("'35 cm needed' on the page as on the cards (fits beside the countdown), a small How it's measured link; no scale sentence anywhere", () => {
    const m = read("src/pages/m/index.tsx");
    assert.doesNotMatch(m, /depth gain needed/);
    assert.match(m, /methodHref=\{METHOD_HREF\}/);
    const g = read("src/components/GoalBar.tsx");
    assert.match(g, /<Link className="goal-method" href=\{p\.methodHref\}>\s*How it&apos;s measured\s*<\/Link>/);
    for (const f of ["src/docs/content.tsx", "src/pages/m/index.tsx", "src/components/GoalBar.tsx", "src/lib/settle-words.ts"])
      assert.doesNotMatch(read(f), /1\.7×|settles as it lands/, f);
  });
  it("the docs have a Methodology page: anchors, the floor, missing days, early YES", () => {
    const c = read("src/docs/content.tsx");
    assert.match(c, /slug: "methodology",/);
    for (const id of ["what", "days", "anchors", "daily", "total", "missing"]) assert.ok(c.includes(`id: "${id}",`), id);
    assert.match(c, /\{ title: "Protocol", pages: \[MARKETS, METHODOLOGY, SETTLEMENT, ARCHITECTURE\] \},/);
  });
});
