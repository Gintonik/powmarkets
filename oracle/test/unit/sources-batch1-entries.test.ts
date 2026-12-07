// Real sources.yaml entries of entries batch 1: auto depth entries on readers that are already
// live, for resorts PowScout or storm watch named without an auto source. Each entry must load, sit within 25 km of
// its resort point and inside the base-300 .. top+300 band, be hybrid auto with hand fallback and pin its network's
// host. Real station bodies saved 2026-12-06 are read for the stations with fixtures (441, 467, 482, 483).
// The Japan group (460-468) is JMA AMeDAS; 462 and 464 are auto twins of the manual 304 and 305.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSources } from "../../src/sources.ts";
import { distanceKm } from "../../src/stations.ts";
import { jmaAmedasPoint, snotelHourlyCsv, swobBcTranDepth } from "../../src/depth-readers.ts";

const ORACLE = fileURLToPath(new URL("../../", import.meta.url));
const FIX = join(ORACLE, "test/fixtures/depth");
const sources = loadSources(join(ORACLE, "sources.yaml"), join(ORACLE, "sources.lock.json"));
/** The fields these checks read from a loaded entry (src/sources.ts SourceEntry, depth entries). */
interface DepthEntry {
  resort: string;
  station: {
    network: string;
    station_id: string;
    lat: number;
    lon: number;
    elevation_m: number;
    data_tz?: string;
  };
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
const entry = (id: number): DepthEntry => {
  const e = sources.get(id) as unknown as DepthEntry | undefined;
  assert.ok(e !== undefined, `source ${String(id)} exists`);
  return e;
};

const expected: Record<number, [string, string, string, string]> = {
  441: ["Jackson Hole", "nrcs-snotel", "689:WY:SNTL", "America/Denver"],
  442: ["Hogadon", "nrcs-snotel", "389:WY:SNTL", "America/Denver"],
  443: ["Magic Mountain (Idaho)", "nrcs-snotel", "610:ID:SNTL", "America/Boise"],
  450: ["Crans-Montana", "slf-imis", "VDS2", "Europe/Zurich"],
  451: ["Avoriaz", "slf-imis", "ILI2", "Europe/Paris"],
  452: ["Gitschberg Jochtal", "suedtirol-meteo", "66100SF", "Europe/Rome"],
  453: ["Speikboden", "suedtirol-meteo", "53200SF", "Europe/Rome"],
  481: ["Whistler Blackcomb", "bc-asws", "3A20P", "America/Vancouver"],
  482: ["Shames Mountain", "swob-bc-tran", "52401", "America/Vancouver"],
  483: ["Tomamu", "jma-amedas", "12691", "Asia/Tokyo"],
  484: ["Sapporo Teine", "jma-amedas", "14191", "Asia/Tokyo"],
  460: ["Hakuba Happo-one", "jma-amedas", "48141", "Asia/Tokyo"],
  461: ["Myoko Kogen (Akakura)", "jma-amedas", "48061", "Asia/Tokyo"],
  462: ["Nozawa Onsen", "jma-amedas", "48031", "Asia/Tokyo"],
  463: ["Shiga Kogen", "jma-amedas", "42121", "Asia/Tokyo"],
  464: ["Gala Yuzawa", "jma-amedas", "54841", "Asia/Tokyo"],
  465: ["Madarao Kogen", "jma-amedas", "48061", "Asia/Tokyo"],
  466: ["Appi Kogen", "jma-amedas", "33176", "Asia/Tokyo"],
  467: ["Hakkoda", "jma-amedas", "31482", "Asia/Tokyo"],
  468: ["Furano", "jma-amedas", "12626", "Asia/Tokyo"],
};

describe("entries batch 1 (441-443, 450-452, 460-468, 481-484)", () => {
  for (const [idText, [resort, network, stationId, tz]] of Object.entries(expected)) {
    const id = Number(idText);
    it(`source ${idText} (${resort}) follows the depth rules`, () => {
      const e = entry(id);
      assert.equal(e.resort, resort);
      assert.equal(e.station.network, network);
      assert.equal(e.station.station_id, stationId);
      assert.equal(e.metric, "DEPTH_GAIN");
      assert.equal(e.settlement, "auto");
      assert.equal(e.hand_fallback, true);
      assert.equal(e.tz, tz);
      const km = distanceKm(e.station.lat, e.station.lon, e.resort_lat, e.resort_lon);
      assert.ok(km <= 25, `${String(km)} km`);
      assert.ok(e.station.elevation_m >= e.resort_base_m - 300, "not below the band");
      assert.ok(e.station.elevation_m <= e.resort_top_m + 300, "not above the band");
      assert.equal(e.consent, undefined, "none of these networks needs a consent");
      assert.deepEqual(e.allowed_hosts, [new URL(e.endpoint).hostname]);
    });
  }
  it("SNOTEL entries read the NRCS fixed data time (Etc/GMT+8)", () => {
    for (const id of [441, 442, 443]) assert.equal(entry(id).station.data_tz, "Etc/GMT+8");
  });
  it("Teine shares its station with Sapporo Kokusai (480) only: the same JMA id, resort points 11 km apart", () => {
    const teine = entry(484);
    const kokusai = entry(480);
    assert.equal(teine.station.station_id, kokusai.station.station_id);
    const d = distanceKm(
      teine.resort_lat,
      teine.resort_lon,
      kokusai.resort_lat,
      kokusai.resort_lon,
    );
    assert.ok(d < 15, `${String(d)} km`);
    for (const [id, e] of sources) {
      if (id === 480 || id === 484 || e.status === "retired" || e.station === undefined) continue;
      assert.ok(
        !(e.station.network === "jma-amedas" && e.station.station_id === "14191"),
        `also in ${String(id)}`,
      );
    }
  });
  it("JMA stations shared by two entries: 48031 (304, 462), 54841 (305, 464), 48061 (461, 465) only", () => {
    const want: Record<string, number[]> = {
      "48031": [304, 462],
      "54841": [305, 464],
      "48061": [461, 465],
    };
    const got: Record<string, number[]> = {};
    for (const [id, e] of sources) {
      const sid = e.station?.station_id;
      if (e.status === "retired" || sid === undefined || !(sid in want)) continue;
      (got[sid] ??= []).push(id);
    }
    for (const k of Object.keys(got)) got[k]!.sort((a, b) => a - b);
    assert.deepEqual(got, want);
  });
});

describe("entries batch 1: real station bodies of 2026-12-06", () => {
  const at = (r: { readings: { at_ms: number; mm: number }[] }, iso: string): number | undefined =>
    r.readings.find((x) => x.at_ms === Date.parse(iso))?.mm;
  it("SNOTEL 689 Phillips Bench: 24 in at 08:00 MST (15:00Z) on 2026-12-05 (609 mm), a full week", () => {
    const text = readFileSync(join(FIX, "snotel-689/20261206-168h.csv"), "utf8");
    const p = snotelHourlyCsv(text, "Etc/GMT+8", { stationId: "689:WY:SNTL" });
    assert.equal(at(p, "2026-12-05T15:00:00Z"), 609);
    assert.ok(p.readings.length >= 168, String(p.readings.length));
  });
  it("JMA 12691 Ikutora: 22 cm at 08:00 JST on 2026-12-06 (220 mm), flag 0", () => {
    const p = jmaAmedasPoint(
      JSON.parse(readFileSync(join(FIX, "jma-12691/20261206_06.json"), "utf8")),
      {
        stationId: "12691",
      },
    );
    assert.equal(at(p, "2026-12-05T23:00:00Z"), 220);
    const p9 = jmaAmedasPoint(
      JSON.parse(readFileSync(join(FIX, "jma-12691/20261206_09.json"), "utf8")),
      {
        stationId: "12691",
      },
    );
    // 09:00-11:00 JST of 2026-12-06 (00Z-02Z): 22 cm each
    assert.deepEqual(
      p9.readings.map((r) => r.mm),
      [220, 220, 220],
    );
  });
  it("JMA 31482 Sukayu: 23 cm at 08:00 JST on 2026-12-06 (230 mm), 06:00-11:00 = 24, 23, 23, 23, 23, 22 cm", () => {
    const read = (b: string) =>
      jmaAmedasPoint(JSON.parse(readFileSync(join(FIX, `jma-31482/${b}.json`), "utf8")), {
        stationId: "31482",
      });
    const p6 = read("20261206_06");
    const p9 = read("20261206_09");
    assert.equal(at(p6, "2026-12-05T23:00:00Z"), 230);
    assert.deepEqual(
      [...p6.readings, ...p9.readings].map((r) => r.mm),
      [240, 230, 230, 230, 230, 220],
    );
  });
  it("bc-tran 52401 Shames: 21, 21, 22, 21, 21 cm at 14-18Z on 2026-12-05 (qa_summary 100)", () => {
    const got = [14, 15, 16, 17, 18].map((h) => {
      const xml = readFileSync(
        join(FIX, `swob-bc-tran/2026-12-05-${String(h)}00-bc-tran-52401-AUTO-swob.xml`),
        "utf8",
      );
      const p = swobBcTranDepth(xml, { stationId: "52401", hour: `20261205_${String(h)}` });
      return p.readings.map((r) => r.mm);
    });
    assert.deepEqual(got, [[210], [210], [220], [210], [210]]);
  });
});
