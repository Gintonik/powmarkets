// docs/oracle.md §20.30: the real avalanche-canada entries of oracle/sources.yaml (ids 500-507): network, station (against
// the saved station list of the service), the 25 km and elevation rules, consent, host, hybrid settlement, the lock, the
// display entry. Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { loadDisplay } from "../../src/display.ts";
import { AVALANCHE_CANADA_MAX_ENTRIES, loadSources } from "../../src/sources.ts";
import { FILE_STATIONS, HOST, endpointOf, fixtureText } from "../helpers/avalanche-canada.ts";
import { ORACLE_ROOT } from "../helpers/paths.ts";
import { installOfflineFetch } from "../helpers/readers.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

/** source id -> the service's station id (resort in the comment). */
const WANT: Record<number, string> = {
  500: "110", // Lake Louise, Bosworth Lower
  501: "122", // Sunshine Village, Sunshine
  502: "165", // Revelstoke, Klotz
  503: "130", // Fernie, Morrissey High
  504: "75", // Red Mountain, Strawberry Pass
  505: "22", // Whitewater, Southridge
  506: "87", // Panorama, Little Dragon Snow
  507: "159", // Banff Norquay, East End of Rundle
};
const real = loadSources(join(ORACLE_ROOT, "sources.yaml"), join(ORACLE_ROOT, "sources.lock.json"));
const mine = [...real.values()].filter((e) => e.station?.network === "avalanche-canada");
const list = JSON.parse(fixtureText(FILE_STATIONS)) as {
  stationId: number;
  name: string;
  latitude: number;
  longitude: number;
  elevation: number;
  timezone: string;
}[];
const km = (a: number, b: number, c: number, d: number): number => {
  const r = (x: number) => (x * Math.PI) / 180;
  const h =
    Math.sin(r(c - a) / 2) ** 2 + Math.cos(r(a)) * Math.cos(r(c)) * Math.sin(r(d - b) / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.sqrt(h));
};

describe("§20.30 the real avalanche-canada entries", () => {
  it("exactly the 8 entries 500-507, within the cap of 10, one per station", () => {
    assert.deepEqual(
      mine.map((e) => e.id).sort((a, b) => a - b),
      Object.keys(WANT).map(Number),
    );
    assert.ok(mine.length <= AVALANCHE_CANADA_MAX_ENTRIES);
    assert.equal(new Set(mine.map((e) => e.station?.station_id)).size, mine.length);
  });
  for (const [idText, sid] of Object.entries(WANT)) {
    const id = Number(idText);
    it(`${idText}: station ${sid} of the service list, hybrid auto, consent, host, 25 km, band`, () => {
      const e = real.get(id);
      assert.ok(e, "entry loaded");
      const s = e.station;
      assert.ok(s);
      const row = list.find((x) => String(x.stationId) === sid);
      assert.ok(row, "station is in the saved list");
      assert.equal(s.network, "avalanche-canada");
      assert.equal(s.station_id, sid);
      assert.equal(s.name, row.name);
      assert.equal(s.lat, row.latitude);
      assert.equal(s.lon, row.longitude);
      assert.equal(s.elevation_m, row.elevation);
      assert.equal(e.tz, row.timezone);
      assert.equal(e.day.tz, row.timezone);
      assert.equal(e.day.ends_at, "08:00");
      assert.equal(e.metric, "DEPTH_GAIN");
      assert.equal(e.settlement, "auto");
      assert.equal(e.hand_fallback, true);
      assert.equal(e.depth_floor_mm, 10);
      assert.equal(e.status, "enabled");
      assert.equal(e.units, "cm");
      assert.deepEqual(e.parser, {
        engine: "avalanche-canada-hs@1",
        extract: { field: "snowHeight" },
      });
      assert.deepEqual(e.allowed_hosts, [HOST]);
      assert.equal(e.endpoint, endpointOf(sid));
      assert.equal(e.publisher, "Avalanche Canada");
      assert.ok(e.name.startsWith("Avalanche Canada "));
      assert.deepEqual(e.consent, {
        date: "2026-12-05",
        ref: "granted to the owner, 2026-12-05",
      });
      const d = km(e.resort_lat ?? 0, e.resort_lon ?? 0, s.lat, s.lon);
      assert.ok(d <= 25, `${d.toFixed(2)} km`);
      assert.ok(Math.abs(d - s.distance_km) <= 0.05, `${d.toFixed(2)} vs ${String(s.distance_km)}`);
      assert.ok(s.elevation_m >= (e.resort_base_m ?? 0) - 300);
      assert.ok(s.elevation_m <= (e.resort_top_m ?? 0) + 300);
      assert.match(
        e.notes ?? "",
        /station operated by (Parks Canada|BC Ministry of Transportation and Infrastructure|Kananaskis Country)/,
      );
    });
  }
  it("the lock covers each entry and the display file has an entry for each", () => {
    const display = loadDisplay(join(ORACLE_ROOT, "display.yaml"), {
      sources: new Set(real.keys()),
    });
    for (const id of Object.keys(WANT).map(Number))
      assert.ok(display.get(id), `display ${String(id)}`);
  });
});
