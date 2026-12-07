// The declutter pass: help text lives in accessible (i) tooltips, the check sheet is short with a Details fold, the market
// page folds forecast / day by day / price / rules, and cards carry only the essentials.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");

describe("(i) tooltips are accessible", () => {
  const info = read("src/components/Info.tsx");
  it("is a real button with aria-describedby, role=tooltip, hover, focus and tap", () => {
    assert.match(info, /<button/);
    assert.match(info, /aria-describedby=\{open \? id : undefined\}/);
    assert.match(info, /role="tooltip"/);
    assert.match(info, /onMouseEnter/);
    assert.match(info, /onFocus/);
    assert.match(info, /onClick/);
  });
  it("Escape closes it", () => {
    assert.match(info, /e\.key === "Escape"/);
  });
});

describe("check sheet and trade box", () => {
  const trade = read("src/components/TradePanel.tsx");
  const review = trade.slice(trade.indexOf("function ReviewModal"));
  it("the sheet shows you pay, pays if, price moves; the rest is under Details", () => {
    const before = review.slice(0, review.indexOf("<summary>Details</summary>"));
    const visibleRows = (before.match(/<div className="row">/g) ?? []).length;
    assert.ok(visibleRows >= 3 && visibleRows <= 6, String(visibleRows));
    assert.ok(review.includes("<summary>Details</summary>"));
    assert.ok(review.includes("Minimum you get") && review.includes("Price impact") && review.includes("Fee (included)"));
  });
  it("impact warning and block stay visible", () => {
    assert.match(trade, /level === "warn"/);
    assert.match(trade, /level === "block"/);
  });
  it("explanations moved into Info", () => {
    assert.match(trade, /<Info>/);
  });
});

describe("market page and cards", () => {
  it("forecast, day by day and YES price are folds; rules stay a fold", () => {
    const m = read("src/pages/m/index.tsx");
    assert.equal((m.match(/<Fold\b/g) ?? []).length, 3);
    assert.match(read("src/components/RulesPanel.tsx"), /<details className="rules"/);
  });
  it("Fold is open on wide screens and closed on phones", () => {
    assert.match(read("src/components/Fold.tsx"), /min-width: 760px/);
  });
  it("cards drop the forecast line; the footer is back with volume and time left (Night pow, 2026-12-01)", () => {
    const c = read("src/components/MarketCards.tsx");
    const card = c.slice(c.indexOf("export function MarketCard("), c.indexOf("function resultTag"));
    assert.ok(!/className="fc"/.test(card));
    assert.match(card, /className="card-foot"/);
    assert.match(card, /volumeShort\(m\.volume_usdc\)/);
  });
  it("the type scale is tighter", () => {
    const css = read("src/styles/app.css");
    assert.match(css, /body\{font-size:14\.5px/);
  });
  it("screenshots are never committed", () => {
    assert.match(read(".gitignore"), /^screens\/$/m);
  });
});
