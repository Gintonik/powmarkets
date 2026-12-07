// Real sources.yaml entries 490-497 for the Alps storm of 2026-12-09 (Lech Zuers, Hinterstoder, Dachstein West):
// LWD SMET (consent network, docs/oracle.md section 20.23) and GeoSphere TAWES (section 20.20) depth stations.
// Each entry must load, sit within 25 km of its resort point and the base-300 .. top+300 band, carry the
// phone consent where the network needs it, and be the only live entry on its station.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSources } from "../../src/sources.ts";
import { distanceKm } from "../../src/stations.ts";

const ORACLE = fileURLToPath(new URL("../../", import.meta.url));
const sources = loadSources(join(ORACLE, "sources.yaml"), join(ORACLE, "sources.lock.json"));
/** The fields these checks read from a loaded entry (src/sources.ts SourceEntry, depth entries). */
interface DepthEntry {
  station: { network: string; station_id: string; lat: number; lon: number; elevation_m: number };
  metric: string;
  settlement: string;
  hand_fallback: boolean;
  tz: string;
  resort_lat: number;
  resort_lon: number;
  resort_base_m: number;
  resort_top_m: number;
  consent?: { date: string };
  allowed_hosts: string[];
  endpoint: string;
}

const IDS = [490, 491, 492, 493, 494, 495, 496, 497];
const expected: Record<number, [string, string]> = {
  490: ["lwd-smet", "ZURS1"],
  491: ["lwd-smet", "LANG1"],
  492: ["geosphere-tawes", "11308"],
  493: ["lwd-smet", "HOES1"],
  494: ["geosphere-tawes", "11355"],
  495: ["lwd-smet", "TOGO2"],
  496: ["lwd-smet", "ZWOE1"],
  497: ["geosphere-tawes", "11369"],
};

describe("Alps storm entries 490-497", () => {
  for (const id of IDS) {
    it(`source ${String(id)} follows the depth rules`, () => {
      const e = sources.get(id) as unknown as DepthEntry | undefined;
      assert.ok(e !== undefined, "exists");
      assert.equal(e.station.network, expected[id]![0]);
      assert.equal(e.station.station_id, expected[id]![1]);
      assert.equal(e.metric, "DEPTH_GAIN");
      assert.equal(e.settlement, "auto");
      assert.equal(e.hand_fallback, true);
      assert.equal(e.tz, "Europe/Vienna");
      const km = distanceKm(e.station.lat, e.station.lon, e.resort_lat, e.resort_lon);
      assert.ok(km <= 25, `${String(km)} km`);
      assert.ok(e.station.elevation_m >= e.resort_base_m - 300);
      assert.ok(e.station.elevation_m <= e.resort_top_m + 300);
      if (e.station.network === "lwd-smet") {
        assert.equal(e.consent?.date, "2026-12-04");
        assert.deepEqual(e.allowed_hosts, [new URL(e.endpoint).hostname]);
      } else {
        assert.equal(e.consent, undefined);
        assert.deepEqual(e.allowed_hosts, [new URL(e.endpoint).hostname]);
      }
    });
  }
  it("no station is used by two live entries", () => {
    const seen = new Map<string, number>();
    for (const [id, e] of sources) {
      if (e.status === "retired" || e.station === undefined) continue;
      if (e.station.network !== "lwd-smet" && e.station.network !== "geosphere-tawes") continue;
      const k = `${e.station.network}:${e.station.station_id}`;
      assert.equal(seen.get(k), undefined, `${k} in ${String(id)} and ${String(seen.get(k))}`);
      seen.set(k, id);
    }
  });
  it("Hinterstoder and Dachstein West markets are 15..150 km apart, Lech is not near either", () => {
    const pt = (id: number): DepthEntry => sources.get(id) as unknown as DepthEntry;
    const d = (a: number, b: number) =>
      distanceKm(pt(a).resort_lat, pt(a).resort_lon, pt(b).resort_lat, pt(b).resort_lon);
    assert.ok(d(493, 495) > 15 && d(493, 495) < 150);
    assert.ok(d(490, 493) > 150 && d(490, 495) > 150);
  });
});
