// docs/oracle.md §21.12a item 13 (2026-12-02): SNOTEL data time zone from NRCS metadata, never guessed.
// - `sources.yaml` DEPTH_GAIN entries on `nrcs-snotel` require `station.data_tz` (`Etc/GMT±n`), checked by the
//   loader and covered by the lock; 410 is `Etc/GMT+9` (NRCS −9.0).
// - `depth-readers.ts snotelHourlyCsv` reads rows in that zone; there is no fallback to a zone derived from `tz`.
// Fixtures: the admin fixture plus fixtures/admin/depth-sources.yaml (40: Alaska-like, data_tz Etc/GMT+9) and
// fixtures/admin/depth-sources-utah.yaml (44: tz America/Denver, data_tz Etc/GMT+8). Written from the spec only.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { snotelHourlyCsv } from "../../src/depth-readers.ts";
import { loadSources } from "../../src/sources.ts";
import {
  DEPTH_ID,
  UTAH_ID,
  depthDoc,
  depthEntry,
  fixedLocal,
  lockFor,
  utahDoc,
  writeDepthSources,
  type Doc,
  type Lock,
  type Obj,
} from "../helpers/depth.ts";
import { FIXTURES, ORACLE_ROOT } from "../helpers/paths.ts";
import { snotelCsv } from "../helpers/stations.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const dir = makeTmpDir("sources-data-tz");
const station = (d: Doc, id: number) => depthEntry(d, id)["station"] as Obj;

function load(doc: Doc, lock: Lock = lockFor(doc)) {
  const f = writeDepthSources(dir, doc, lock);
  return loadSources(f.sources, f.lock);
}
function refused(doc: Doc, frags: (string | RegExp)[], lock: Lock = lockFor(doc)): void {
  const f = writeDepthSources(dir, doc, lock);
  assert.throws(
    () => loadSources(f.sources, f.lock),
    (e: unknown) => {
      assert.ok(e instanceof Error, String(e));
      assert.ok(e.message.startsWith("config: "), `not a config refusal: ${e.message}`);
      for (const fr of frags)
        assert.ok(
          typeof fr === "string" ? e.message.includes(fr) : fr.test(e.message),
          `message should contain ${String(fr)}: ${e.message}`,
        );
      return true;
    },
  );
}
const dataTz = (e: unknown): unknown => ((e as Obj)["station"] as Obj)["data_tz"];

describe("§21.12a item 13: the loader requires station.data_tz on nrcs-snotel DEPTH_GAIN entries", () => {
  it("fixture 40 (Alaska-like) loads with data_tz Etc/GMT+9", () => {
    assert.equal(dataTz(load(depthDoc()).get(DEPTH_ID)), "Etc/GMT+9");
  });
  it("fixture 44 (Utah-like) loads with tz America/Denver and data_tz Etc/GMT+8", () => {
    const e = load(utahDoc()).get(UTAH_ID)!;
    assert.ok(e, "entry 44 loaded");
    assert.equal(e.tz, "America/Denver");
    assert.equal(dataTz(e), "Etc/GMT+8");
  });
  for (const id of [DEPTH_ID, UTAH_ID])
    it(`entry ${String(id)} without data_tz is refused, naming the source and data_tz (no zone from tz)`, () => {
      const d = utahDoc();
      Reflect.deleteProperty(station(d, id), "data_tz");
      refused(d, [new RegExp(`source ${String(id)}\\b`), "data_tz"]);
    });
  for (const v of [
    "America/Anchorage",
    "America/Denver",
    "UTC-9",
    "GMT+9",
    "Etc/GMT+9:30",
    "Etc/GMT+9.5",
    "Etc/GMT+13",
    "Etc/GMT-15",
    "etc/gmt+9",
    " Etc/GMT+9",
    "Etc/GMT+9 ",
    "",
    "UTC",
    "Etc/UTC",
    -9,
    null,
  ] as const)
    it(`data_tz ${JSON.stringify(v)} is refused`, () => {
      const d = depthDoc();
      station(d, DEPTH_ID)["data_tz"] = v;
      refused(d, ["data_tz"]);
    });
  for (const v of ["Etc/GMT+12", "Etc/GMT-14", "Etc/GMT+0", "Etc/GMT+7"])
    it(`data_tz ${v} (inside NRCS −12..+14) is accepted`, () => {
      const d = depthDoc();
      station(d, DEPTH_ID)["data_tz"] = v;
      assert.equal(dataTz(load(d).get(DEPTH_ID)), v);
    });
  it("the lock covers data_tz: changing it under the old lock is refused (O13)", () => {
    const d = depthDoc();
    const lock = lockFor(d);
    station(d, DEPTH_ID)["data_tz"] = "Etc/GMT+8";
    refused(d, [/source 40\b/], lock);
  });
  it("the real sources.yaml: 410 (Mt. Alyeska) has data_tz Etc/GMT+9 and tz America/Anchorage", () => {
    const real = loadSources(
      join(ORACLE_ROOT, "sources.yaml"),
      join(ORACLE_ROOT, "sources.lock.json"),
    );
    const e = real.get(410)!;
    assert.ok(e, "410 loaded");
    assert.equal(e.tz, "America/Anchorage");
    assert.equal(dataTz(e), "Etc/GMT+9");
  });
  it("every enabled nrcs-snotel DEPTH_GAIN entry of the real sources.yaml has an Etc/GMT±n data_tz", () => {
    const real = loadSources(
      join(ORACLE_ROOT, "sources.yaml"),
      join(ORACLE_ROOT, "sources.lock.json"),
    );
    for (const [id, e] of real) {
      const x = e as unknown as Obj;
      if (x["metric"] !== "DEPTH_GAIN" || e.station?.network !== "nrcs-snotel") continue;
      assert.match(String(dataTz(e)), /^Etc\/GMT[+-]\d{1,2}$/, `source ${String(id)}`);
    }
  });
});

describe("§21.12a item 13: snotelHourlyCsv reads rows in data_tz", () => {
  const HEAD = "# NRCS sample\n#\nDate,Snow Depth (in)\n";
  it("Etc/GMT+8: 2026-12-01 00:00 → 08:00Z (a Utah station, although Denver standard time is UTC−7)", () => {
    const r = snotelHourlyCsv(`${HEAD}2026-12-01 00:00,30\n2026-12-01 01:00,31\n`, "Etc/GMT+8");
    assert.deepEqual(
      r.readings.map((x) => [x.at_ms, x.mm]),
      [
        [Date.UTC(2026, 11, 1, 8), 762],
        [Date.UTC(2026, 11, 1, 9), 787],
      ],
    );
  });
  it("Etc/GMT+8 in July too: 2026-07-01 08:00 → 16:00Z (fixed, no daylight saving)", () => {
    const r = snotelHourlyCsv(`${HEAD}2026-07-01 08:00,0\n`, "Etc/GMT+8");
    assert.deepEqual(
      r.readings.map((x) => x.at_ms),
      [Date.UTC(2026, 6, 1, 16)],
    );
  });
  it("a station check against SNOTEL 766 passes on a 766 body read in Etc/GMT+8", () => {
    const at = Date.UTC(2026, 11, 1, 15);
    const body = snotelCsv("766", "Snowbird, UT", [{ date: fixedLocal(at, -8), inches: 40 }]);
    const r = snotelHourlyCsv(body, "Etc/GMT+8", { stationId: "766:UT:SNTL" });
    assert.deepEqual(
      r.readings.map((x) => [x.at_ms, x.mm]),
      [[at, 1016]],
    );
  });
  it("no zone (empty data_tz) is an error, never a guess", () => {
    assert.throws(() => snotelHourlyCsv(`${HEAD}2026-12-01 00:00,30\n`, ""));
  });
});

describe("§21.12a item 13: existing 410 results are unchanged (Alaska −9)", () => {
  const SNOTEL_1 = readFileSync(
    join(FIXTURES, "depth", "snotel-1103", "20261201T124912Z.body"),
    "utf8",
  );
  const akst = (mo: number, d: number, h: number) => Date.UTC(2026, mo - 1, d, h + 9);
  it("the real 1103 sample read with Etc/GMT+9: 52 readings 11-29 00:00 … 12-01 03:00 AKST, the known values", () => {
    const r = snotelHourlyCsv(SNOTEL_1, "Etc/GMT+9", { stationId: "1103:AK:SNTL" });
    const t = r.readings.map((x) => x.at_ms);
    assert.equal(r.readings.length, 52);
    assert.equal(Math.min(...t), akst(11, 29, 0));
    assert.equal(Math.max(...t), akst(12, 1, 3));
    const at = (ms: number) => r.readings.filter((x) => x.at_ms === ms).map((x) => x.mm);
    assert.deepEqual(at(akst(11, 29, 0)), [660]);
    assert.deepEqual(at(akst(11, 29, 3)), [635]);
    assert.deepEqual(at(akst(11, 30, 8)), [609]);
    assert.deepEqual(at(akst(11, 30, 20)), [635]);
  });
});

describe("§21.12a item 13: the rules text of the live market 1 (source 410) does not change", () => {
  // Computed on main d49a1e9 (before data_tz): rulesInputFor(410, market_id 1, 250 mm, 2026-12-02 08:00 →
  // 2026-12-05 08:00 America/Anchorage = 17:00Z, dispute 43200 s / 5000000) → buildRulesText → rulesHash.
  const MAIN_HASH = "34a77c37ab5a48866b607caedde716d487a9d4c70a58c93f2a14eb52a12d54f8";
  it("rulesHash from the real sources.yaml with data_tz equals the main hash; the text names no Etc/GMT zone", async () => {
    const { rulesInputFor } = await import("../../src/rules-input.ts");
    const { buildRulesText, rulesHash } = await import("../../src/rules.ts");
    const real = loadSources(
      join(ORACLE_ROOT, "sources.yaml"),
      join(ORACLE_ROOT, "sources.lock.json"),
    );
    const e = real.get(410)!;
    assert.ok(e, "410 loaded");
    const text = buildRulesText(
      rulesInputFor({
        marketId: 1n,
        entry: e,
        backup: null,
        thresholdMm: 250,
        windowStart: BigInt(Date.UTC(2026, 11, 2, 17) / 1000),
        windowEnd: BigInt(Date.UTC(2026, 11, 5, 17) / 1000),
        disputeWindow: 43_200n,
        disputeBond: 5_000_000n,
        disputeRule: "void", // the live market carries the old dispute line
      }),
    );
    assert.equal(Buffer.from(rulesHash(text)).toString("hex"), MAIN_HASH);
    assert.doesNotMatch(text, /Etc\/GMT|data_tz/);
  });
});
