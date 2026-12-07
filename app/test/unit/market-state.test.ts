// One state system: the same labels and colours on pow.markets and on the
// POW Map (pow-map src/markets.ts and src/style.css mirror lib/market-state.ts). These strings are pinned here.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { marketState, STATE_NAME, STATE_TONE, TONE_COLOR, leftShort, type MarketStateInput } from "../../src/lib/market-state.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");
const base: MarketStateInput = { phase: "open", window_start: 1000, window_end: 9000, threshold_mm: 400, report: null, soFarMm: null };
const at = (over: Partial<MarketStateInput>, now: number) => marketState({ ...base, ...over }, now);

describe("market states: labels", () => {
  // the state only: times and amounts live in the bar row
  it("open, counting, paused, closed", () => {
    assert.deepEqual(at({}, 500), { key: "open", tone: "blue", label: "Open", closed: false });
    assert.equal(at({ soFarMm: 120 }, 2000).label, "Counting");
    assert.equal(at({}, 2000).label, "Counting");
    assert.deepEqual(at({ phase: "paused" }, 2000), { key: "paused", tone: "slate", label: "Trading paused", closed: false });
    assert.deepEqual(at({}, 9000), { key: "closed", tone: "amber", label: "Closed", closed: true });
    assert.equal(at({ phase: "waiting" }, 2000).label, "Closed");
    assert.equal(at({ phase: "opening" }, 500).label, "Opening soon");
  });
  it("result posted, challenged, settled, called off", () => {
    assert.equal(at({ phase: "result_in", report: { outcome: "Yes", dispute_deadline: 9000 + 6000 } }, 9000).label, "Result: YES");
    assert.equal(at({ phase: "result_in", report: { outcome: "No", dispute_deadline: 100 } }, 9000).label, "Result: NO");
    assert.equal(at({ phase: "result_in", report: null }, 9000).label, "Result posted");
    assert.equal(at({ phase: "challenged" }, 9000).label, "Challenged");
    assert.deepEqual(at({ phase: "settled_yes" }, 9000), { key: "settled_yes", tone: "green", label: "Settled YES", closed: true });
    assert.deepEqual(at({ phase: "settled_no" }, 9000), { key: "settled_no", tone: "orange", label: "Settled NO", closed: true });
    assert.deepEqual(at({ phase: "called_off" }, 9000), { key: "called_off", tone: "grey", label: "Resolves 50/50", closed: true });
    assert.equal(leftShort(90_000), "1d 1h");
  });
  it("names and tones, pinned (the map mirrors these)", () => {
    assert.deepEqual(STATE_NAME, {
      opening: "Opening soon", open: "Open", counting: "Counting", paused: "Trading paused", closed: "Closed",
      result: "Result posted", challenged: "Challenged", settled_yes: "Settled YES", settled_no: "Settled NO", called_off: "Resolves 50/50",
    });
    assert.deepEqual(STATE_TONE, {
      opening: "blue", open: "blue", counting: "blue", paused: "slate", closed: "amber", result: "amber", challenged: "amber",
      settled_yes: "green", settled_no: "orange", called_off: "grey",
    });
  });
});

describe("market states: colours", () => {
  const lum = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  it("pinned, and the CSS uses the same values", () => {
    assert.deepEqual(TONE_COLOR, { blue: "#63b3f4", slate: "#b4c0cd", amber: "#f8cb63", green: "#3fb886", orange: "#ffb47e", grey: "#8b9aab" });
    const css = read("src/styles/pow.css");
    for (const [tone, hex] of Object.entries(TONE_COLOR)) assert.match(css, new RegExp(`\\.state-${tone}\\{--st:${hex};`), tone);
  });
  it("readable on navy, and spread in lightness where hues could be confused", () => {
    const navy = lum("#10243b");
    for (const [tone, hex] of Object.entries(TONE_COLOR)) assert.ok((lum(hex) + 0.05) / (navy + 0.05) >= 4.5, `${tone} contrast`);
    assert.ok(lum(TONE_COLOR.orange) - lum(TONE_COLOR.green) > 0.1, "Settled NO lighter than Settled YES");
    assert.ok(lum(TONE_COLOR.slate) - lum(TONE_COLOR.grey) > 0.1, "Paused lighter than Called off");
    assert.ok(lum(TONE_COLOR.amber) - lum(TONE_COLOR.blue) > 0.1, "Closed lighter than Open");
  });
});

describe("market states: used everywhere a state shows", () => {
  it("open cards, finished cards, featured, market page, My bets, docs", () => {
    const cards = read("src/components/MarketCards.tsx");
    assert.match(cards, /<div className="card-state">\s*<StateChip s=\{stateOf\(m, /);
    assert.match(cards, /<StateChip s=\{stateOf\(m, now \?\? Math\.floor\(Date\.now\(\) \/ 1000\)\)\} \/>/);
    assert.doesNotMatch(cards, /function resultTag/);
    assert.match(read("src/components/Featured.tsx"), /<StateChip s=\{stateOf\(m, /);
    assert.match(read("src/pages/m/index.tsx"), /<StateChip s=\{stateOf\(m, clockS\)\} \/>/);
    assert.match(read("src/pages/bets/index.tsx"), /<StateChip s=\{stateOf\(m, /);
    assert.equal([...read("src/docs/content.tsx").matchAll(/<StateDot k="/g)].length, 9);
  });
});
