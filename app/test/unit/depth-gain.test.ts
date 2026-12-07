// Depth-gain markets (Alyeska 410, Kurodake 411; docs/oracle.md §20; settled by hand). Less text:
// cards and the featured slot show only the question; the station line is an (i) on cards and
// sits in "Settles from" on the market page; the rules section says "depth gain at station X".
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { displayResort, networkName, stationLabel } from "../../src/lib/station.ts";
import { snowSoFarText } from "../../src/lib/snow.ts";
import { windowParts, zoneName } from "../../src/client/time.ts";
import type { SnowSoFar } from "../../src/lib/api-types.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");

describe("station names", () => {
  it("the rules-v4 resort shows as the resort only", () => {
    assert.equal(displayResort("Kurodake (Sounkyo, 540 m, snow-depth station)"), "Kurodake");
    assert.equal(displayResort("Alyeska (Mt. Alyeska, 457 m, snow-depth station)"), "Alyeska");
    assert.equal(displayResort("Alta"), "Alta");
    assert.equal(displayResort("Zermatt (Valais)"), "Zermatt (Valais)");
  });
  it("station label and networks", () => {
    assert.equal(stationLabel({ name: "Sounkyo", network: "jma-amedas", elevation_m: 540 }), "Sounkyo (JMA AMeDAS, 540 m)");
    assert.equal(networkName("nrcs-snotel"), "NRCS SNOTEL");
    assert.equal(networkName("something-new"), "something-new");
    assert.equal(networkName("__proto__"), "__proto__");
  });
});

const base: SnowSoFar = {
  status: "feed_unavailable",
  window_total_mm: null,
  days_reported: 0,
  days_in_window: 2,
  latest: null,
  source_name: "JMA AMeDAS Sounkyo",
  usual_update_local: null,
  base_depth_mm: null,
  powscout: null,
  feed_generated_at: null,
  is_live: false,
  settles_by_hand: true,
} as unknown as SnowSoFar;
const ctx = { shortName: "Kurodake", sourceName: "JMA AMeDAS Sounkyo", tz: "Asia/Tokyo", hint: null, nowS: 2_000, reportValueMm: null, depth: true };

describe("snow so far for a station", () => {
  it("before the window: first reading at the window start", () => {
    const t = snowSoFarText(base, { ...ctx, nowS: 1_000, windowStart: 1_500 });
    assert.match(t.main, /^Window opens .*\. The first station reading is at the window start\.$/);
  });
  it("no feed yet (phase 1): no reading yet, never 'the resort'", () => {
    for (const status of ["feed_unavailable", "waiting_first_report"] as const) {
      const t = snowSoFarText({ ...base, status }, { ...ctx, windowStart: 1_500 });
      assert.equal(t.main, "No reading yet. The market settles from JMA AMeDAS Sounkyo.");
    }
  });
  it("reported: the summed depth gains, not final (never says by hand)", () => {
    const t = snowSoFarText({ ...base, status: "reported", window_total_mm: 120, days_reported: 1 }, { ...ctx, windowStart: 1_500 });
    assert.match(t.main, /^Depth gain so far: 12 cm · JMA AMeDAS Sounkyo\./);
    assert.match(t.main, /Not the final number\.$/);
    assert.doesNotMatch(t.main, /by hand/);
    assert.doesNotMatch(t.main, /checkers|resort/);
  });
  it("new-snow markets keep their wording", () => {
    const t = snowSoFarText(base, { ...ctx, depth: false, windowStart: 1_500 });
    assert.match(t.main, /^No report from the resort yet\./);
  });
});

describe("pages (source checks)", () => {
  it("cards and featured: the station line only as an (i), outside the link", () => {
    for (const f of ["src/components/MarketCards.tsx", "src/components/Featured.tsx"]) {
      const s = read(f);
      assert.match(s, /<Info label="Where it is measured">\{n\.stationNote\}<\/Info>/, f);
      // the link closes before the (i)
      const link = s.indexOf('className="stretch"');
      const close = s.indexOf("</Link>", link);
      assert.ok(link > 0 && close > 0 && close < s.indexOf("n.stationNote && (", link), f);
    }
  });
  it("market page: no station line in the top box (cluttered; it is in Rules); title without the station", () => {
    const s = read("src/pages/m/index.tsx");
    assert.doesNotMatch(s, /Settles at|"Station:"/);
    assert.match(s, /Will \{n\.name\} get/);
    assert.match(s, /depth: n\.depth,/);
  });
  it("the short station line, the same as the POW Map; the full name and ID in the tooltip and the (i)", async () => {
    const { stationShort, stationFull, stationBareName } = await import("../../src/lib/station.ts");
    const st = { name: "JMA AMeDAS Sounkyo 12471", network: "jma-amedas", elevation_m: 540 };
    assert.equal(stationShort(st, "metric"), "JMA Sounkyo, 540 m");
    assert.equal(stationShort(st, "us"), "JMA Sounkyo, 1,772 ft");
    assert.equal(stationFull(st), "JMA AMeDAS Sounkyo 12471 (JMA AMeDAS)");
    for (const [n, net, want] of [
      ["Mt. Alyeska SNOTEL 1103", "nrcs-snotel", "Mt. Alyeska"],
      ["SLF IMIS Weissfluhjoch (WFJ2)", "slf-imis", "Weissfluhjoch"],
      ["NWAC Crystal - Green Valley", "nwac", "Crystal - Green Valley"],
      ["Piz La Ila (61690SF)", "suedtirol-meteo", "Piz La Ila"],
      ["GeoSphere TAWES Windischgarsten", "geosphere-tawes", "Windischgarsten"],
      ["LWD Vorarlberg Zuers Hexenboden", "lwd-smet", "Zuers Hexenboden"],
    ] as const)
      assert.equal(stationBareName(n, net), want, n);
  });
  it("rules section says depth gain at station X", () => {
    assert.match(read("src/components/RulesPanel.tsx"), /depth gain at \{n\.station \? `station \$\{n\.station\}` : "an automatic snow station near the resort"\}/);
  });
});

describe("admin trades", () => {
  it("cards, featured and the market page show plain volume, no opening-price note", () => {
    // the market page has it back in the top row, after the state and "Closes in"
    const page = read("src/pages/m/index.tsx");
    assert.match(page, /\{m\.volume_usdc !== null && \(\s*<span className="top-vol mono">\s*· \{openedAtPct\(m\) != null \? `Opened at \$\{openedAtPct\(m\)\}%` : `\$\{volumeShort\(m\.volume_usdc\)\} traded`\}/);
    // in the top row, after "Closes in" and before Rules, and not only while open
    const top = page.slice(page.indexOf('<div className="card-top"'), page.indexOf('className="top-rules"'));
    assert.ok(top.indexOf("Closes in") > 0 && top.indexOf("Closes in") < top.indexOf("top-vol"));
    assert.doesNotMatch(top, /open && m\.volume_usdc/);
    assert.doesNotMatch(page, /opening_set_by_house|set by POW Markets/);
    for (const f of ["src/components/MarketCards.tsx", "src/components/Featured.tsx"]) {
      const s = read(f);
      assert.doesNotMatch(s, /opening_set_by_house|set by POW Markets/, f);
      assert.match(s, /\} traded/, f);
      assert.match(s, /openedAtPct\(m\) != null \? `Opened at \$\{openedAtPct\(m\)\}%`/, f);
    }
  });
});

describe("window wording and zone names", () => {
  // Kurodake: Dec 3 08:00 to Dec 5 08:00 JST; Alyeska: Dec 2 08:00 to Dec 5 08:00 AKST
  const kuro = { window_start: Date.UTC(2026, 11, 2, 23) / 1000, window_end: Date.UTC(2026, 11, 4, 23) / 1000 };
  const alyeska = { window_start: Date.UTC(2026, 11, 2, 17) / 1000, window_end: Date.UTC(2026, 11, 5, 17) / 1000 };
  it("depth gain: start and end with 08:00, friendly zone", () => {
    assert.deepEqual(windowParts(kuro, "Asia/Tokyo", true), { kind: "Depth gain", dates: "Thu, Dec 3 08:00 – Sat, Dec 5 08:00" });
    assert.equal(zoneName("Asia/Tokyo", kuro.window_end), "Japan time");
    assert.deepEqual(windowParts(alyeska, "America/Anchorage", true), {
      kind: "Depth gain",
      dates: "Wed, Dec 2 08:00 – Sat, Dec 5 08:00",
    });
    assert.equal(zoneName("America/Anchorage", alyeska.window_end), "Alaska time");
  });
  it("new snow keeps the measuring days", () => {
    const alta = { window_start: 1796367600, window_end: 1796626800 };
    assert.deepEqual(windowParts(alta, "America/Denver", false), { kind: "New snow", dates: "Fri, Dec 4 – Sun, Dec 6" });
    assert.equal(zoneName("America/Denver", alta.window_end), "Mountain time");
  });
  it("every source time zone has a friendly name", () => {
    const yaml = readFileSync(fileURLToPath(new URL("../../../oracle/sources.yaml", import.meta.url)), "utf8");
    for (const tz of new Set([...yaml.matchAll(/^\s+tz:\s*"([^"]+)"/gm)].map((x) => x[1]!)))
      assert.doesNotMatch(zoneName(tz, 1796626800), /GMT|UTC[+-]/, tz);
  });
});

