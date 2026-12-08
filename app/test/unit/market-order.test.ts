// The home page's order, "measuring first": the grid and the featured card share it.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { MarketSummary } from "../../src/lib/api-types.ts";
import { measuringFirst, sortMeasuringFirst, windowStage } from "../../src/lib/market-order.ts";
import { pickFeatured } from "../../src/lib/featured.ts";

const read = (p: string) => readFileSync(join(import.meta.dirname, "../..", p), "utf8");

// The open markets as /api/markets listed them, chain_now 1796659976 (2026-12-07): only Revelstoke's window had started.
const NOW = 1796659976;
const depth = { kind: "station", tz: "UTC", place: null, region: null, units_hint: "metric", metric: "DEPTH_GAIN" } as MarketSummary["source"];
const mk = (id: string, resort: string, start: number, end: number, vol: string, over: Partial<MarketSummary> = {}): MarketSummary =>
  ({ market_id: id, resort, phase: "open", rules_status: "ok", source: depth, window_start: start, window_end: end, volume_usdc: vol, ...over }) as MarketSummary;
const LIVE = [
  mk("3", "Stevens Pass", 1796745600, 1796918400, "270000000"),
  mk("4", "Crystal Mountain", 1796745600, 1796918400, "386000000"),
  mk("5", "Hinterstoder", 1796799600, 1797058800, "50000000"),
  mk("6", "Verbier", 1796713200, 1797058800, "0"),
  mk("7", "Revelstoke", 1796655600, 1797001200, "0"),
  mk("8", "Willamette Pass", 1796918400, 1797177600, "0"),
  mk("9", "Lech Zürs", 1796799600, 1797058800, "50000000"),
];
const names = (ms: readonly MarketSummary[]) => ms.map((m) => m.resort);

describe("home order: measuring first", () => {
  it("the live list: Revelstoke (measuring), then by start; same start: most traded, then id", () => {
    assert.deepEqual(names(sortMeasuringFirst(LIVE, NOW)), [
      "Revelstoke",
      "Verbier",
      "Crystal Mountain",
      "Stevens Pass",
      "Hinterstoder",
      "Lech Zürs",
      "Willamette Pass",
    ]);
    assert.deepEqual(names(LIVE).slice(0, 2), ["Stevens Pass", "Crystal Mountain"], "a copy: the input keeps its order");
  });
  it("the featured card: Revelstoke now, no longer Stevens / Crystal (they close first but start Dec 8)", () => {
    assert.equal(pickFeatured(LIVE, NOW)?.resort, "Revelstoke");
    // once Verbier has started, Revelstoke still finishes first; once Stevens and Crystal start, they finish first
    assert.equal(pickFeatured(LIVE, 1796713200)?.resort, "Revelstoke");
    assert.equal(pickFeatured(LIVE, 1796745600)?.resort, "Crystal Mountain");
  });
  it("the window: start inclusive, end exclusive", () => {
    const m = mk("1", "A", 100, 200, "0");
    assert.equal(windowStage(m, 99), 1);
    assert.equal(windowStage(m, 100), 0);
    assert.equal(windowStage(m, 199), 0);
    assert.equal(windowStage(m, 200), 2);
  });
  it("measuring markets by window_end, the busier first on a tie, then the lower id", () => {
    const a = mk("2", "A", 0, 500, "5");
    const b = mk("1", "B", 0, 900, "999");
    const c = mk("10", "C", 0, 500, "90");
    const d = mk("9", "D", 0, 500, "90");
    assert.deepEqual(names(sortMeasuringFirst([a, b, c, d], 10)), ["D", "C", "A", "B"]);
    assert.equal(measuringFirst(a, a, 10), 0);
  });
  it("a window that is over (still open, waiting for its result) goes after the ones not started", () => {
    const over = mk("1", "Over", 0, 50, "999");
    const later = mk("2", "Later", 300, 400, "0");
    const now = mk("3", "Now", 0, 500, "0");
    assert.deepEqual(names(sortMeasuringFirst([over, later, now], 100)), ["Now", "Later", "Over"]);
  });
  it("bad or missing volume counts as none", () => {
    const x = mk("1", "X", 0, 500, "x1");
    const n = mk("2", "N", 0, 500, "0", { volume_usdc: null });
    const y = mk("3", "Y", 0, 500, "1");
    assert.deepEqual(names(sortMeasuringFirst([x, n, y], 10)), ["Y", "X", "N"]);
  });
  it("the featured card keeps its filters: open before paused, depth gain before new snow, rules ok", () => {
    const paused = mk("7", "Revelstoke", 1796655600, 1797001200, "0", { phase: "paused" });
    assert.equal(pickFeatured([paused, LIVE[0]!], NOW)?.resort, "Stevens Pass");
    const hn = { ...depth, kind: "resort_report", metric: "HN_SUM" } as MarketSummary["source"];
    assert.equal(pickFeatured([mk("7", "Revelstoke", 1796655600, 1797001200, "0", { source: hn }), LIVE[0]!], NOW)?.resort, "Stevens Pass");
    assert.equal(pickFeatured([mk("7", "Revelstoke", 1796655600, 1797001200, "0", { rules_status: "mismatch" }), LIVE[0]!], NOW)?.resort, "Stevens Pass");
  });
  it("the grid uses the same order at chain time; the settled list is left alone", () => {
    const p = read("src/pages/index.tsx");
    assert.match(p, /sortMeasuringFirst\(all\.filter\(\(m\) => m\.phase === "open" \|\| m\.phase === "paused"\), now\)/);
    assert.match(p, /pickFeatured\(open, now\)/);
    assert.match(p, /const done = useMemo\(\(\) => all\.filter\(\(m\) => m\.phase !== "open"/);
  });
});
