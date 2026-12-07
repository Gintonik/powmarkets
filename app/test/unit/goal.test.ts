// The goal bar: two numbers on top ("4 cm fallen" / "15 cm needed", or "Starts …" before
// the window), one thick bar filling to the line (capped, "reached ✓" once there), the forecasts as one quiet line.
// It replaces the snow bar and the hero's Likely / Range tiles everywhere. No median and no "likely" anywhere on the
// site: the hero's mini chart draws the models' own lines, not a middle run.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { forecastList, goalFill, goalReached } from "../../src/lib/goal.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");

describe("goal bar math", () => {
  it("fills from 0 to the line, capped at the line", () => {
    assert.equal(goalFill(40, 150), 40 / 150);
    assert.equal(goalFill(null, 150), 0);
    assert.equal(goalFill(0, 150), 0);
    assert.equal(goalFill(200, 150), 1);
    assert.equal(goalReached(150, 150), true);
    assert.equal(goalReached(149, 150), false);
    assert.equal(goalReached(null, 150), false);
  });
  it("forecasts: every model with a total, smallest first; none dropped, none picked", () => {
    assert.deepEqual(
      forecastList([
        { model: "GFS", total_cm: 23 },
        { model: "ECMWF", total_cm: 12 },
        { model: "GEM", total_cm: 20 },
        { model: "ICON", total_cm: 18 },
        { model: "X", total_cm: null },
      ]).map((x) => x.model),
      ["ECMWF", "ICON", "GEM", "GFS"],
    );
    assert.deepEqual(forecastList(undefined), []);
  });
});

describe("where it shows", () => {
  const g = read("src/components/GoalBar.tsx");
  it("the bar: fallen (white) and needed (Glacier) in mono, no ticks or axis, forecasts as a quiet line", () => {
    assert.match(g, /<b className="mono">\{snowLabel\(so, hint\)\}<\/b> \{p\.soFarWord\}/);
    assert.match(g, /\{reached \? "reached ✓" : \(p\.needWord \?\? "needed"\)\}/);
    assert.match(g, /Starts \{dayLabel\(p\.startsAtS[\s\S]*?<span className="goal-tz"> \{zoneName\(p\.tz, p\.startsAtS\)\}<\/span>/);
    // before the window: a live countdown, no number, an outlined empty track, the start time below
    assert.match(g, /Starts in <b className="mono">\{fmtLeft\(p\.startsAtS - p\.nowS\)\}<\/b>/);
    assert.match(g, /"Starts now"/);
    assert.match(g, /className=\{`goal-track\$\{started \? "" : " goal-track-wait"\}`\}/);
    assert.match(g, /<div className="goal-when">\s*Starts \{dayLabel/);
    assert.match(g, /const fill = started \? goalFill\(p\.soFarMm, thresholdMm\) : 0;/);
    assert.match(read("src/styles/pow.css"), /\.goal-track\.goal-track-wait\{[^}]*background:transparent[^}]*border:1\.5px dashed/);
    assert.match(g, /<span className="goal-fc-k">Forecasts <\/span>/);
    assert.match(g, /\$\{x\.model\}\\u00A0\$\{numOnly\(snowLabel\(Math\.round\(x\.cm \* 10\), hint\)\)\}/);
    assert.match(g, /\{` \$\{snowUnit\(hint\)\}`\}/);
    assert.doesNotMatch(g, /tick|axis|dashed/i);
  });
  it("home hero, market cards and the market page use it; the old bar, stake and tiles are gone", () => {
    const f = read("src/components/Featured.tsx");
    const c = read("src/components/MarketCards.tsx");
    const m = read("src/pages/m/index.tsx");
    for (const x of [f, c, m]) {
      assert.match(x, /<GoalBar\s/);
      assert.doesNotMatch(x, /<SnowBar|<StakeSVG|feat-models/);
    }
    assert.doesNotMatch(f, /Likely|>Range<|p50_cm|p10_cm|p90_cm/);
  });
  it("no median and no 'likely' in anything the site shows", () => {
    const walk = (dir: string): string[] =>
      readdirSync(APP + dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`]));
    for (const f of [...walk("src/components"), ...walk("src/pages")].filter((x) => x.endsWith(".tsx"))) {
      const s = read(f);
      assert.doesNotMatch(s, /\blikely\b|median|middle run|models' middle|\.p50\b|p50_cm|blend_cm/i, f);
    }
    assert.doesNotMatch(read("src/components/ForecastMini.tsx"), /className="med"/);
  });
});

describe("unknown and provisional so far", () => {
  const g = read("src/components/GoalBar.tsx");
  it("no number until the feed has one: Measuring…, never 0", () => {
    assert.match(g, /!known \? \(\s*<span className="goal-so goal-measuring">Measuring…<\/span>/);
    const v = read("src/client/snowview.ts");
    assert.match(v, /\(s\.status === "reported" \|\| s\.status === "feed_stale"\) && s\.window_total_mm !== null\) return s\.window_total_mm;/);
  });
  it("depth gain still counting: 'fallen so far' with the explanation in the (i), no tag", () => {
    assert.match(g, /\{p\.provisional && p\.soFarWord === "fallen" && " so far"\}/);
    assert.match(g, /const PROVISIONAL = "Counts until the day's morning reading locks it";/);
    assert.match(g, /<Info label="About this number">\{PROVISIONAL\}\.<\/Info>/);
    assert.doesNotMatch(g, /className="goal-prov"|>\s*provisional\s*</);
    for (const f of ["src/components/Featured.tsx", "src/components/MarketCards.tsx", "src/pages/m/index.tsx"])
      assert.match(read(f), /provisional=\{provisionalOf\(m\)\}/, f);
  });
});

describe("phone: nothing wraps", () => {
  const css = read("src/styles/pow.css");
  it("one line each: the numbers row and the forecasts line (sized to fit, unit once at the end)", () => {
    // each side on one line; when both don't fit, the right side goes under, right-aligned (never spill)
    // one line, never the staggered second line; a narrow bar steps the type down
    assert.match(css, /\.goal-head\{display:flex;flex-wrap:nowrap;white-space:nowrap;/);
    assert.match(css, /\.goal-starts b\.mono\{color:#EAF2F8\}/);
    assert.match(css, /@container \(max-width:300px\)\{\.goal \.goal-head\{gap:4px\}\.goal \.goal-head b\.mono\{font-size:14px\}\}/);
    assert.match(css, /\.goal-head>\.goal-need\{margin-left:auto\}/);
    assert.match(css, /\.goal-fc\{[^}]*white-space:nowrap;overflow:hidden;text-overflow:ellipsis\}/);
    assert.match(css, /\.goal\{[^}]*container-type:inline-size\}/);
    assert.match(css, /@media \(max-width:480px\)\{[\s\S]*?\.goal-tz,\.goal-fc-k\{display:none\}/);
  });
  it("no 'Forecast moved' (the models' blend) on the market page", () => {
    assert.doesNotMatch(read("src/pages/m/index.tsx"), /Forecast moved|moved_24h_cm/);
  });
  it("Docs in the top nav (desktop and tablet); never in the phone's bottom bar", () => {
    assert.match(read("src/components/TopBar.tsx"), /<Link href="\/docs\/" className=\{p\.on === "docs" \? "on" : ""\}[^>]*>\s*Docs\s*<\/Link>/);
    assert.doesNotMatch(read("src/components/Layout.tsx").slice(0, 2000), /href: "\/docs\/"/);
  });
  it("the window line: one line wide, two set lines on a phone; the source name and the footer tagline on one line", () => {
    const w = read("src/components/WindowLine.tsx");
    assert.match(w, /<span className="win-wide">/);
    assert.match(w, /<span className="win-narrow">/);
    // no window line on the featured card or the market page's top box;
    // the exact times are in Rules
    for (const f of ["src/pages/m/index.tsx", "src/components/Featured.tsx"]) assert.doesNotMatch(read(f), /<WindowLine/, f);
    assert.match(css, /\.settles a\{display:inline-block;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap\}/);
    assert.match(css, /\.foot-brand span\{font-size:11px;white-space:nowrap\}/);
    assert.match(read("src/components/GoalBar.tsx"), /Reports usually come in around \{d\.usualUpdate\}\s*<span className="goal-tz">/);
  });
  it("desktop cards: the question on one line too, sized to fit, so a row never has a gap", () => {
    assert.match(css, /@media \(min-width:1101px\)\{\s*\.card-t\{container-type:inline-size;min-width:0;white-space:nowrap\}\s*\.card-t>a \.q\{font-size:clamp\(14px,calc\(\(100cqw - var\(--qi,0px\)\) \/ \(var\(--qn\) \* \.56\)\),var\(--fs-lg\)\)\}/);
    // the question span itself: night.css balances `.card .q`, which would wrap it again
    assert.match(css, /\n\.card-t>a \.q\{white-space:nowrap\}/);
  });
  it("the market question on one line on a phone, sized from its length", () => {
    assert.match(read("src/components/MarketCards.tsx"), /<div className="card-t" style=\{questionFit\(m, n\.hint, n\.tz, !!n\.stationNote\)\}>/);
    assert.match(read("src/components/Featured.tsx"), /<h2 className="feat-q" style=\{questionFit\(m, n\.hint, n\.tz, !!n\.stationNote\)\}>/);
    assert.match(css, /\.card-t>a \.q\{font-size:clamp\(13px,calc\(\(100cqw - var\(--qi,0px\)\) \/ \(var\(--qn\) \* \.5\)\),18px\)\}/);
  });
  it("the market page question in two set lines on a phone; the top row on one line with the volume", () => {
    const m = read("src/pages/m/index.tsx");
    assert.match(m, /<h1 style=\{headFit\}>\s*<span className="h1-a">Will \{n\.name\} get<\/span>\{" "\}\s*<span className="h1-b">/);
    const phone = css.slice(css.indexOf("/* Phone: the market page's top row"));
    for (const rule of [
      ".mk-hero .card-top{flex-wrap:nowrap!important;min-width:0;gap:6px!important}",
      ".mk-hero .card-top>.region{display:none}",
      ".mk-hero .card-top .left-a{display:none}",
      ".mk-hero .card-top .left-b{display:inline}",
      ".mk-hero .card-top>.left,.mk-hero .card-top>.top-vol{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}",
      ".mk-hero .card-top>.left,.mk-hero .card-top>.top-vol,.mk-hero .card-top>.top-rules{font-size:11px}",
      ".mk-hero .card-top{gap:4px!important}",
    ])
      assert.ok(phone.slice(0, 1200).includes(rule), rule);
    assert.match(css, /\.mk-hero \.card-top \.left-b\{display:none\}/);
    // "Closes in 4d 5h" on a wide screen, "4d 5h left" on a phone
    assert.match(m, /<span className="left-a">Closes in <\/span>\s*<span>\{left === null \? "…" : fmtLeft\(left\)\}<\/span>\s*<span className="left-b"> left<\/span>/);
    // the featured card's bar row fits beside its countdown on a phone too
    assert.match(css, /@media \(max-width:480px\)\{\.goal-hero \.goal-head\{gap:2px 4px\}\.goal-hero \.goal-head b\.mono\{font-size:15px\}\}/);
    assert.match(css, /\.mk-hero \.card-top>\.state\{flex:none;max-width:100%;overflow:visible;white-space:normal\}/);
  });
});
