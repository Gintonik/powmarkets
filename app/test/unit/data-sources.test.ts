// /docs/data-sources/. The networks live in
// lib/data-sources.ts; every number on the page is counted from oracle/sources.yaml (lib/data-stats.ts, generated at
// build time). These tests tie the page to the real station list.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { DATA_SOURCES, hiddenNetworks, shownDataSources, sourceFor, type DataSource } from "../../src/lib/data-sources.ts";
import { dataStats, type SourceEntry } from "../../src/lib/data-stats.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");
const sources: SourceEntry[] = YAML.parse(read("../oracle/sources.yaml")).sources;
const stations = sources.filter((s) => s.status === "enabled" && s.kind === "station");
const by = Object.fromEntries(DATA_SOURCES.map((s) => [s.id, s])) as Record<string, DataSource>;

describe("data sources: the list matches oracle/sources.yaml", () => {
  it("every enabled station is credited by a shown entry, unless its network is off", () => {
    const hidden = hiddenNetworks();
    // Météo-France: its official daily stations settle (211-213); only the new automatic reader is parked (2026-12-05)
    assert.equal(by.meteofrance?.status, "settling");
    for (const s of stations) {
      if (hidden.includes(s.station!.network!)) continue;
      assert.ok(sourceFor(s.station!.network!, s.publisher), `${s.station!.network} (${s.publisher}) has no credit on the site`);
    }
  });
  it('every "settling" entry has at least one enabled station', () => {
    for (const s of DATA_SOURCES.filter((x) => x.status === "settling"))
      assert.ok(stations.some((st) => sourceFor(st.station!.network!, st.publisher) === s), `${s.id} has no station`);
  });
  it("off: no reader yet (MET Norway, Meteocat, NYS Mesonet, …); Avalanche Canada is shown (reader landed 2026-12-05)", () => {
    assert.notEqual(by["avalanche-canada"]?.status, "off");
    assert.deepEqual(by["avalanche-canada"]?.match, [{ network: "avalanche-canada" }]);
    assert.match(by["avalanche-canada"]!.credit, /^Data: Avalanche Canada/);
    for (const id of ["met-norway", "meteocat", "nys-mesonet", "quebec-melccfp", "fmi", "shmu"])
      assert.equal(by[id]?.status, "off", id);
  });
  it("shown entries: a region, a plain 'what it measures', an https link, unique ids", () => {
    for (const s of shownDataSources()) {
      assert.ok(s.region, s.id);
      assert.ok(s.measures.length > 10 && s.measures.endsWith("."), s.id);
      assert.match(s.url, /^https:\/\//, s.id);
    }
    assert.equal(new Set(DATA_SOURCES.map((s) => s.id)).size, DATA_SOURCES.length);
  });
  it("credits as the licences and consents ask (docs/oracle.md §20, consent records)", () => {
    assert.equal(by.slf!.credit, "WSL Institute for Snow and Avalanche Research SLF.");
    assert.match(by.nwac!.credit, /Northwest Avalanche Center \(nwac\.us\)/);
    assert.match(by.geosphere!.credit, /GeoSphere Austria \(CC BY 4\.0\)/);
    assert.equal(by["lwd-vorarlberg"]!.credit, "Data: LWD Vorarlberg / lawinen.at.");
    assert.equal(by["lwd-salzburg"]!.credit, "Data: LWD Salzburg / lawinen.at.");
    assert.equal(by["lwd-ooe"]!.credit, "Data: LWD Oberösterreich / lawinen.at.");
    assert.match(by["lwd-bayern"]!.credit, /Lawinenwarndienst Bayern \(lawinenwarndienst\.bayern\.de\)/);
    assert.match(by.arpav!.credit, /ARPAV – Centro Valanghe di Arabba \(CC BY 4\.0\), https:\/\/www\.arpa\.veneto\.it\//);
    assert.match(by.eccc!.credit, /Open Government Licence – Canada/);
    // batch 1 (2026-12-06): Whistler (481) and Shames (482) settle, so both BC networks are credited by name
    assert.equal(
      by["bc-asws"]!.credit,
      "Data: BC Ministry of Environment and Parks, Automated Snow Weather Stations (ASWS). Contains information licensed under the Open Government Licence – British Columbia.",
    );
    assert.equal(
      by["bc-tran"]!.credit,
      "Data: Environment and Climate Change Canada (MSC Datamart SWOB) / BC Ministry of Transportation and Transit. Contains information licensed under the Open Government Licence – Canada.",
    );
    assert.equal(by["bc-asws"]!.status, "settling");
    assert.equal(by["bc-tran"]!.status, "settling");
  });
  it("batch 1 (2026-12-06): each new entry is credited by its network's line", () => {
    const want: [number[], string][] = [
      [[460, 461, 462, 463, 464, 465, 466, 467, 468, 483, 484], "jma"],
      [[450, 451], "slf"],
      [[452], "bolzano"],
      [[481], "bc-asws"],
      [[482], "bc-tran"],
    ];
    for (const [ids, credit] of want)
      for (const id of ids) {
        const s = stations.find((x) => (x as { id?: number }).id === id);
        assert.ok(s, `entry ${id} is an enabled station`);
        assert.equal(sourceFor(s.station!.network!, s.publisher)?.id, credit, `entry ${id}`);
      }
  });
});

describe("data sources: counted numbers", () => {
  it("a station that serves two resorts counts once; a network without a shown entry is not counted", () => {
    const fake: SourceEntry[] = [
      { status: "enabled", kind: "station", settlement: "auto", region: "Pacific NW", resort: "A", tz: "America/Los_Angeles", station: { network: "nrcs-snotel", station_id: "651", elevation_m: 1640 } },
      { status: "enabled", kind: "station", settlement: "auto", region: "Pacific NW", resort: "B", tz: "America/Los_Angeles", station: { network: "nrcs-snotel", station_id: "651", elevation_m: 1640 } },
      { status: "enabled", kind: "station", settlement: "manual", region: "Alps", resort: "C", tz: "Europe/Paris", station: { network: "no-such-network", station_id: "1", elevation_m: 1043 } },
      { status: "disabled", kind: "station", settlement: "auto", region: "Alps", resort: "D", tz: "Europe/Zurich", station: { network: "slf-imis", station_id: "X", elevation_m: 3000 } },
    ];
    const st = dataStats(fake);
    assert.equal(st.stations, 1);
    assert.equal(st.autoStations, 1);
    assert.equal(st.resorts, 2);
    assert.equal(st.providers, 1);
    assert.deepEqual(st.countryCodes, ["US"]);
    assert.deepEqual(st.elevationM, [1640, 1640]);
  });
  it("the real list today: every count is a real, distinct count", () => {
    const st = dataStats(sources);
    const credited = stations.filter((s) => sourceFor(s.station!.network!, s.publisher));
    assert.equal(st.stations, new Set(credited.map((s) => `${s.station!.network}:${s.station!.station_id}`)).size);
    assert.ok(st.autoStations <= st.stations);
    assert.equal(st.providers, Object.keys(st.byNetwork).length);
    assert.equal(Object.values(st.byNetwork).reduce((n, x) => n + x.stations, 0), st.stations);
    assert.ok(st.regions.length >= 5, st.regions.join(","));
  });
});

describe("data sources page", () => {
  const c = read("src/docs/content.tsx");
  it("numbers only from the generated counts, never typed in", () => {
    assert.match(c, /import \{ dataStats \} from "\.\.\/generated\/data-stats\.ts";/);
    for (const k of ["stations", "autoStations", "providers", "resorts", "countries"]) assert.match(c, new RegExp(`<b>\\{dataStats\\.${k}\\}</b>`), k);
    assert.match(read("package.json"), /node scripts\/gen-data-stats\.mjs --sources \.\.\/oracle\/sources\.yaml --out src\/generated\/data-stats\.ts/);
  });
  it("what we track, how we use it, networks by region, credits, forecasts; a link to the POW Map", () => {
    const page = c.slice(c.indexOf("const DATA_SOURCES_PAGE"), c.indexOf("const LEGAL_DRAFT"));
    const ids = [...page.matchAll(/^ {6}id: "([a-z-]+)",/gm)].map((m) => m[1]);
    assert.deepEqual(ids, ["what-we-track", "how-we-use-it", "networks", "credits", "forecasts"]);
    assert.match(page, /<a href=\{MAP_URL\} target="_blank" rel="noopener noreferrer">\s*POW Map\s*<\/a>/);
    assert.match(page, /at least 2 of 3 must agree/);
    assert.match(page, /never from a resort&apos;s snow report/);
    assert.match(page, /<T head=\{\["Network", "Credit"\]\} rows=\{shownDataSources\(\)\.map/);
  });
});
