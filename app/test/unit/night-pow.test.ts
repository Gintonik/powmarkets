// Night pow restyle (chosen design, 2026-12-01): last-day labels, the featured market, card footers, the forecast
// mini chart data, Yes / No pills that open the bet sheet, the new-visitor steps and the phone sticky bar.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dateLabel, dayLabel, firstDayLabel, lastDayLabel, lastDayS } from "../../src/client/time.ts";
import { ensembleBands } from "../../src/client/snowview.ts";
import { pickFeatured } from "../../src/lib/featured.ts";
import { volumeShort } from "../../src/lib/money.ts";
import { snowShort } from "../../src/lib/units.ts";
import type { ForecastResponse, MarketSummary } from "../../src/lib/api-types.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");

// Alta, market 0 on devnet: window Fri Dec 4 00:00 to Mon Dec 7 00:00 America/Denver (days Dec 4, 5, 6).
const ALTA = { window_start: 1796367600, window_end: 1796626800 };

describe("last-day labels", () => {
  it("a midnight-ended window is 'by Sun Dec 6', not Mon Dec 7", () => {
    assert.equal(dayLabel(lastDayS(ALTA), "America/Denver"), "Sun, Dec 6");
    assert.equal(dayLabel(ALTA.window_end, "America/Denver"), "Mon, Dec 7");
  });
  it("a day that ends at 07:00 is labelled by its start date", () => {
    // Dec 4 07:00 MST to Dec 7 07:00 MST: last day is Dec 6.
    const w = { window_start: ALTA.window_start + 7 * 3600, window_end: ALTA.window_end + 7 * 3600 };
    assert.equal(dayLabel(lastDayS(w), "America/Denver"), "Sun, Dec 6");
  });
  it("across a DST change (23 h day) it stays on the last day", () => {
    // Europe/Zurich: 2027-03-28 is 23 h long. Window Mar 27 00:00 to Mar 29 00:00 CEST.
    const start = Date.UTC(2027, 2, 26, 23) / 1000;
    const end = Date.UTC(2027, 2, 28, 22) / 1000;
    assert.equal(dayLabel(lastDayS({ window_start: start, window_end: end }), "Europe/Zurich"), "Sun, Mar 28");
  });
  it("the server's own day dates win (days labelled by end date)", () => {
    // Depth-gain stations: days run 08:00 to 08:00 and carry the END date; window Dec 4 08:00 to Dec 5 08:00.
    const w = { window_start: ALTA.window_start + 8 * 3600, window_end: ALTA.window_start + 86_400 + 8 * 3600 };
    assert.equal(lastDayLabel({ ...w, last_day: "2026-12-05" }, "America/Denver"), "Sat, Dec 5");
    assert.equal(firstDayLabel({ ...w, first_day: "2026-12-05" }, "America/Denver"), "Sat, Dec 5");
    // without the server date: the estimate
    assert.equal(lastDayLabel(ALTA, "America/Denver"), "Sun, Dec 6");
    assert.equal(lastDayLabel({ ...ALTA, last_day: null }, "America/Denver"), "Sun, Dec 6");
    assert.equal(lastDayLabel({ ...ALTA, last_day: "garbage" }, "America/Denver"), "Sun, Dec 6");
    assert.equal(firstDayLabel(ALTA, "America/Denver"), "Fri, Dec 4");
  });
  it("dateLabel never shifts the date, in any viewer time zone", () => {
    assert.equal(dateLabel("2026-12-06"), "Sun, Dec 6");
    assert.equal(dateLabel("2026-12-06", { month: undefined, day: undefined }), "Sun");
    assert.equal(dateLabel("2026-13-40"), null);
    assert.equal(dateLabel("2026-02-30"), null);
    assert.equal(dateLabel("Dec 6"), null);
  });
  it("never before the window starts", () => {
    assert.equal(lastDayS({ window_start: 100, window_end: 200 }), 100);
  });
  it("every 'by <day>' label in the app uses lastDayS, never window_end", () => {
    for (const f of [
      "src/components/MarketCards.tsx",
      "src/components/Featured.tsx",
      "src/components/TradePanel.tsx",
      "src/components/ResultPanel.tsx",
      "src/pages/m/index.tsx",
      "src/pages/bets/index.tsx",
    ]) {
      const s = read(f);
      assert.doesNotMatch(s, /by \{dayLabel\(m\.window_end/, f);
      assert.doesNotMatch(s, /const when = dayLabel\(m\.window_end/, f);
    }
  });
});

const mk = (id: string, over: Partial<MarketSummary> = {}): MarketSummary =>
  ({ market_id: id, phase: "open", volume_usdc: "0", window_start: 0, window_end: 1000, rules_status: "ok", ...over }) as MarketSummary;

describe("featured market", () => {
  it("among markets measuring now (now 0, windows ending later): closing soonest, most traded as the tie-breaker", () => {
    // closing soonest wins over a busier market that closes later
    const ms = [mk("1", { volume_usdc: "999", window_end: 2000 }), mk("2", { volume_usdc: "5", window_end: 500 })];
    assert.equal(pickFeatured(ms, 0)?.market_id, "2");
    // same closing time: the most traded
    const tie = [mk("1", { volume_usdc: "5", window_end: 500 }), mk("2", { volume_usdc: "90", window_end: 500 }), mk("3", { volume_usdc: "999", window_end: 900 })];
    assert.equal(pickFeatured(tie, 0)?.market_id, "2");
    // same closing time and volume: the lower id, so the pick is stable
    assert.equal(pickFeatured([mk("7"), mk("4")], 0)?.market_id, "4");
  });
  it("open beats paused; paused only when nothing is open; none for an empty list", () => {
    assert.equal(pickFeatured([mk("1", { phase: "paused", volume_usdc: "999" }), mk("2")], 0)?.market_id, "2");
    assert.equal(pickFeatured([mk("1", { phase: "paused" })], 0)?.market_id, "1");
    assert.equal(pickFeatured([mk("1", { phase: "settled_yes" })], 0), null);
    assert.equal(pickFeatured([], 0), null);
  });
  it("never features a market whose rules don't check, even when it is the only one", () => {
    const ms = [mk("1", { volume_usdc: "999", window_end: 10, rules_status: "mismatch" }), mk("2", { volume_usdc: "1", rules_status: "ok" })];
    assert.equal(pickFeatured(ms, 0)?.market_id, "2");
    assert.equal(pickFeatured([mk("1", { rules_status: "mismatch" })], 0), null);
    assert.equal(pickFeatured([mk("1", { rules_status: "unknown_source" }), mk("2", { phase: "paused" })], 0)?.market_id, "2");
  });
  it("never features a new-snow report market over a depth-gain one in the same phase", () => {
    const depth = { kind: "station", tz: "UTC", place: null, region: null, units_hint: "metric", metric: "DEPTH_GAIN" } as MarketSummary["source"];
    const hn = { kind: "resort_report", tz: "UTC", place: null, region: null, units_hint: "us", metric: "HN_SUM" } as MarketSummary["source"];
    const alta = mk("0", { volume_usdc: "290000000", source: hn });
    const stevens = mk("3", { volume_usdc: "1", source: depth });
    assert.equal(pickFeatured([alta, stevens], 0)?.market_id, "3");
    // an open market still beats a paused one; with no depth-gain market open, the new-snow one is featured rather than none
    assert.equal(pickFeatured([alta, mk("4", { phase: "paused", source: depth })], 0)?.market_id, "0");
    assert.equal(pickFeatured([mk("0", { phase: "paused", source: hn }), mk("4", { phase: "paused", source: depth })], 0)?.market_id, "4");
  });
  it("a malformed volume does not crash the page", () => {
    assert.equal(pickFeatured([mk("1", { volume_usdc: "x1" }), mk("2", { volume_usdc: "5" })], 0)?.market_id, "2");
  });
  it("null volume counts as zero", () => {
    assert.equal(pickFeatured([mk("1", { volume_usdc: null }), mk("2", { volume_usdc: "1" })], 0)?.market_id, "2");
  });
});

describe("short money and snow", () => {
  it("volume", () => {
    assert.equal(volumeShort("70000000"), "$70");
    assert.equal(volumeShort("1250000000"), "$1.3k");
    assert.equal(volumeShort("2000000000"), "$2k");
    assert.equal(volumeShort("3400000000000"), "$3.4m");
    assert.equal(volumeShort("999949000000"), "$999.9k");
    assert.equal(volumeShort("999950000000"), "$1m");
    assert.equal(volumeShort("999000000"), "$999");
    assert.equal(volumeShort("999999"), "$0");
    assert.equal(volumeShort("nope"), "$0");
    assert.equal(volumeShort("-5"), "$0");
  });
  it("snow", () => {
    assert.equal(snowShort(150, "us"), "5.9\u00A0in"); // one decimal: the line never rounds to another value
    assert.equal(snowShort(150, "metric"), "15\u00A0cm");
    assert.equal(snowShort(155, null), "15.5\u00A0cm");
  });
});

describe("forecast mini chart data", () => {
  const fc = (runs: number[][], steps = [1, 2, 3]): ForecastResponse =>
    ({ status: "ok", fetched_at: 0, steps, ensemble: { cumulative_cm: runs, totals_cm: [], p10_cm: 0, p50_cm: 0, p90_cm: 0, clear_count: 0 } }) as ForecastResponse;
  it("the 8-in-10 band per step", () => {
    const runs = Array.from({ length: 11 }, (_, k) => [0, k, 2 * k]);
    const b = ensembleBands(fc(runs));
    assert.ok(b);
    assert.deepEqual(b.p10, [0, 1, 2]);
    assert.deepEqual(b.p90, [0, 9, 18]);
  });
  it("nothing usable: null (unavailable, too few runs, ragged, negative or not a number)", () => {
    const ok = [[0, 1, 2], [0, 1, 2], [0, 1, 2]];
    assert.equal(ensembleBands(null), null);
    assert.equal(ensembleBands({ ...fc(ok), status: "unavailable" }), null);
    assert.equal(ensembleBands(fc(ok.slice(0, 2))), null);
    assert.equal(ensembleBands(fc([[0, 1], [0, 1, 2], [0, 1, 2]])), null);
    assert.equal(ensembleBands(fc([[0, -1, 2], [0, 1, 2], [0, 1, 2]])), null);
    assert.equal(ensembleBands(fc([[0, Number.NaN, 2], [0, 1, 2], [0, 1, 2]])), null);
  });
});

describe("pages (source checks)", () => {
  it("pills open the bet sheet with the side picked", () => {
    const p = read("src/components/Pills.tsx");
    assert.match(p, /\/m\/\?id=\$\{m\.market_id\}&side=\$\{side\}#trade/);
    assert.match(read("src/components/TradePanel.tsx"), /className="trade" id="trade"/);
    // On the market page the pills pick the side in the sheet itself, on every tap, keeping the typed amount.
    const page = read("src/pages/m/index.tsx");
    assert.equal((page.match(/<YesNoPills m=\{m\} big onPick=\{pickSide\} \/>/g) ?? []).length, 2);
    assert.match(page, /setPick\(\(p\) => \(\{ side, n: \(p\?\.n \?\? 0\) \+ 1 \}\)\)/);
    assert.match(page, /key=\{`\$\{m\.market_id\}:\$\{app\.address \?\? ""\}`\}/);
    const tp = read("src/components/TradePanel.tsx");
    assert.match(tp, /setMode\("buy"\);\s*setSide\(pick\.side\);[\s\S]{0,120}\}, \[pick\?\.n\]\);/);
  });
  it("phone: sticky Yes / No bar on an open market", () => {
    assert.match(read("src/pages/m/index.tsx"), /\{open && n\.rulesOk && \(\s*<section className="sticky-bet" aria-label="Quick bet"/);
    assert.match(read("src/styles/night.css"), /\.sticky-bet\{display:block;position:fixed/);
  });
  it("one Get $100 button, in the header; the trade panel signs in; New here? keeps only its links", () => {
    const f = read("src/components/Featured.tsx");
    assert.match(f, /<b>New here\?<\/b> Bet on snow\.\{" "\}\s*<span className="onb-links">/);
    assert.doesNotMatch(f, /className="steps"|Place your first bet|Get \$100/);
    assert.match(read("src/components/TopBar.tsx"), /className="btn btn-cta" onClick=\{p\.onSignIn\}[^>]*>\s*\{p\.loading \? "Loading…" : "Get \$100"\}\s*</);
    const tp = read("src/components/TradePanel.tsx");
    assert.match(tp, /btn-cta" onClick=\{app\.openSignIn\}>\s*Sign in\s*</);
    assert.doesNotMatch(tp, /Get \$100|Free sign-in/);
    for (const x of ["src/components/ProfileCard.tsx", "src/components/ResultPanel.tsx", "src/client/chain.ts", "src/components/Layout.tsx"])
      assert.doesNotMatch(read(x).replace(/toast\("Get \$100 isn't working[^)]*\)/, ""), /Get \$100(?! added)/, x);
  });
  it("live data only: no sample markets in the home page", () => {
    const h = read("src/pages/index.tsx");
    assert.doesNotMatch(h, /Whistler|Zermatt|Niseko|sample/i);
    assert.match(h, /<NoMarkets \/>/);
  });
  it("the stylesheet is loaded last", () => {
    const a = read("src/pages/_app.tsx");
    assert.ok(a.indexOf('import "../styles/night.css"') > a.indexOf('import "../styles/app.css"'));
  });
});
