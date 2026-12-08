// Real sources.yaml entries of the SNOTEL batch (520-527, 529, 530; 528 Brian Head is not added, 2026-12-07): auto depth
// entries on the live nrcs-snotel reader (no reader change). Each entry must carry the same rules fields as the
// earlier SNOTEL entries (430, 443), load, sit within 25 km of its resort point and inside the base-300 .. top+300
// band, be hybrid auto with hand fallback and pin the NRCS host. Real hourly CSVs saved 2026-12-07
// (test/fixtures/depth/snotel-<n>/README.md) are read for each station.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSources } from "../../src/sources.ts";
import { distanceKm } from "../../src/stations.ts";
import { snotelHourlyCsv } from "../../src/depth-readers.ts";

const ORACLE = fileURLToPath(new URL("../../", import.meta.url));
const FIX = join(ORACLE, "test/fixtures/depth");
const sources = loadSources(join(ORACLE, "sources.yaml"), join(ORACLE, "sources.lock.json"));
interface DepthEntry {
  status: string;
  resort: string;
  station: {
    network: string;
    station_id: string;
    lat: number;
    lon: number;
    elevation_m: number;
    data_tz?: string;
    distance_km: number;
  };
  metric: string;
  settlement: string;
  hand_fallback: boolean;
  depth_floor_mm: number;
  units: string;
  tz: string;
  day: { tz: string; ends_at: string; label: string };
  max_daily_mm: number;
  max_hs_mm: number;
  publish_lag_min: number;
  parser: { engine: string; extract: { field: string } };
  resort_lat: number;
  resort_lon: number;
  resort_base_m: number;
  resort_top_m: number;
  consent?: { date: string };
  allowed_hosts: string[];
  endpoint: string;
}
const entry = (id: number): DepthEntry => {
  const e = sources.get(id) as unknown as DepthEntry | undefined;
  assert.ok(e !== undefined, `source ${String(id)} exists`);
  return e;
};

// id: [resort, station id, tz, readings in the fixture, 08:00 local reading of 2026-12-05 as ISO, mm,
//      POW Map resort name, resort lat, resort lon, base, top]
const expected: Record<
  number,
  [string, string, string, number, string, number, string, number, number, number, number]
> = {
  520: [
    "Palisades Tahoe",
    "784:CA:SNTL",
    "America/Los_Angeles",
    184,
    "2026-12-05T16:00:00Z",
    863,
    "Palisades Tahoe Olympic Valley",
    39.19191,
    -120.25513,
    1890,
    2665,
  ],
  521: [
    "Kirkwood",
    "1067:CA:SNTL",
    "America/Los_Angeles",
    184,
    "2026-12-05T16:00:00Z",
    711,
    "Kirkwood Mountain Resort",
    38.67586,
    -120.06496,
    2382,
    2884,
  ],
  522: [
    "Big Sky",
    "590:MT:SNTL",
    "America/Denver",
    180,
    "2026-12-05T15:00:00Z",
    406,
    "Big Sky Resort",
    45.28175,
    -111.41594,
    2078,
    3402,
  ],
  523: [
    "Taos",
    "1168:NM:SNTL",
    "America/Denver",
    184,
    "2026-12-05T15:00:00Z",
    431,
    "Taos Ski Valley",
    36.58053,
    -105.45101,
    2850,
    3602,
  ],
  524: [
    "Sugar Bowl",
    "428:CA:SNTL",
    "America/Los_Angeles",
    185,
    "2026-12-05T16:00:00Z",
    787,
    "Sugar Bowl Resort",
    39.29942,
    -120.3325,
    2108,
    2550,
  ],
  525: [
    "Mt Rose",
    "652:NV:SNTL",
    "America/Los_Angeles",
    185,
    "2026-12-05T16:00:00Z",
    965,
    "Mount Rose Ski Tahoe",
    39.31844,
    -119.88258,
    2419,
    2916,
  ],
  526: [
    "Arapahoe Basin",
    "505:CO:SNTL",
    "America/Denver",
    185,
    "2026-12-05T15:00:00Z",
    355,
    "Arapahoe Basin",
    39.6287,
    -105.87581,
    3289,
    3802,
  ],
  527: [
    "Steamboat",
    "457:CO:SNTL",
    "America/Denver",
    185,
    "2026-12-05T15:00:00Z",
    279,
    "Steamboat Ski Resort",
    40.45649,
    -106.76281,
    2102,
    3213,
  ],
  529: [
    "Bogus Basin",
    "978:ID:SNTL",
    "America/Boise",
    185,
    "2026-12-05T15:00:00Z",
    355,
    "Bogus Basin Mountain Recreation Area",
    43.76903,
    -116.09322,
    1758,
    2304,
  ],
  530: [
    "Grand Targhee",
    "1082:WY:SNTL",
    "America/Denver",
    185,
    "2026-12-05T15:00:00Z",
    965,
    "Grand Targhee Resort",
    43.78253,
    -110.94526,
    2318,
    2999,
  ],
};

describe("SNOTEL entries batch (520-527, 529, 530)", () => {
  for (const [idText, row] of Object.entries(expected)) {
    const [resort, stationId, tz, n, iso, mm, , rlat, rlon, base, top] = row;
    const id = Number(idText);
    it(`source ${idText} (${resort}) carries the SNOTEL rules and reads its real body`, () => {
      const e = entry(id);
      assert.equal(e.resort, resort);
      assert.equal(e.status, "enabled");
      assert.equal(e.station.network, "nrcs-snotel");
      assert.equal(e.station.station_id, stationId);
      assert.equal(e.station.data_tz, "Etc/GMT+8");
      assert.equal(e.metric, "DEPTH_GAIN");
      assert.equal(e.settlement, "auto");
      assert.equal(e.hand_fallback, true);
      assert.equal(e.depth_floor_mm, 10);
      assert.equal(e.units, "in");
      assert.equal(e.tz, tz);
      assert.equal(e.day.tz, tz);
      assert.equal(e.day.ends_at, "08:00");
      assert.equal(e.day.label, "end");
      assert.equal(e.max_daily_mm, 1000);
      assert.equal(e.max_hs_mm, 6000);
      assert.equal(e.publish_lag_min, 180);
      assert.equal(e.parser.engine, "snotel-hourly-depth@1");
      assert.equal(e.parser.extract.field, "SNWD");
      assert.deepEqual(e.allowed_hosts, ["wcc.sc.egov.usda.gov"]);
      assert.equal(new URL(e.endpoint).hostname, "wcc.sc.egov.usda.gov");
      assert.ok(e.endpoint.includes(`/${stationId}%7C`), "endpoint names the station");
      assert.ok(e.endpoint.endsWith("/-48,0/SNWD::value"), e.endpoint);
      assert.equal(e.consent, undefined);
      // the resort point and lifts of POW Map (resorts.geojson), as the earlier entries cite them
      assert.deepEqual(
        [e.resort_lat, e.resort_lon, e.resort_base_m, e.resort_top_m],
        [rlat, rlon, base, top],
      );
      const km = distanceKm(e.station.lat, e.station.lon, e.resort_lat, e.resort_lon);
      assert.ok(km <= 25, `${String(km)} km`);
      assert.equal(Math.round(km * 100) / 100, e.station.distance_km);
      assert.ok(e.station.elevation_m >= e.resort_base_m - 300, "not below the band");
      assert.ok(e.station.elevation_m <= e.resort_top_m + 300, "not above the band");
      const text = readFileSync(
        join(FIX, `snotel-${stationId.split(":")[0]!}/20261207-168h.csv`),
        "utf8",
      );
      const p = snotelHourlyCsv(text, "Etc/GMT+8", { stationId });
      assert.equal(p.readings.length, n);
      assert.equal(p.readings.find((r) => r.at_ms === Date.parse(iso))?.mm, mm);
    });
  }

  it("each of these stations is used by exactly one entry", () => {
    for (const [idText, row] of Object.entries(expected)) {
      const users = [...sources].filter(
        ([, e]) =>
          e.status !== "retired" &&
          (e as unknown as { station?: { station_id: string } }).station?.station_id === row[1],
      );
      assert.deepEqual(
        users.map(([id]) => id),
        [Number(idText)],
      );
    }
  });

  it("no entry has id 528 or uses SNOTEL 1154 (Brian Head: hourly depth spikes of 10 in, a 12-05 window of [36, 41, 35, 46] in)", () => {
    assert.equal(sources.has(528), false);
    for (const [, e] of sources)
      assert.notEqual(
        (e as unknown as { station?: { station_id: string } }).station?.station_id,
        "1154:UT:SNTL",
      );
  });
});
