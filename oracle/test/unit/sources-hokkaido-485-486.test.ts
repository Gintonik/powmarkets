// Sources 485 and 486: JMA AMeDAS Kutchan 16217 (Niseko Grand Hirafu) and Kimobetsu 16286 (Rusutsu) for the Hokkaido
// storm of 2026-12-07..10. Both stations sit inside the placement band and within 25 km, so neither entry carries a
// placement_waiver. Tests: the real entries are hybrid JMA entries without a waiver, load as they are, and a real
// 2026-12-05 sample of each gives the 08:00 JST anchor.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { loadSources } from "../../src/sources.ts";
import { jmaAmedasPoint } from "../../src/depth-readers.ts";
import { anchorValue } from "../../src/depth.ts";
import { depthDoc, lockFor, writeDepthSources, type Doc, type Obj } from "../helpers/depth.ts";
import { FIXTURES, ORACLE_ROOT } from "../helpers/paths.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const dir = makeTmpDir("sources-hokkaido-485-486");
const all = (
  parseYaml(readFileSync(join(ORACLE_ROOT, "sources.yaml"), "utf8")) as { sources: Obj[] }
).sources;
const real = (id: number): Obj => all.find((e) => e["id"] === id)!;

function load(doc: Doc) {
  const f = writeDepthSources(dir, doc, lockFor(doc));
  return loadSources(f.sources, f.lock);
}

type Readings = Parameters<typeof anchorValue>[0];
function anchor(sid: string): ReturnType<typeof anchorValue> {
  const dirF = join(FIXTURES, "depth", `jma-${sid}`);
  const rs: Readings = ["20261205_06.json", "20261205_09.json"].flatMap(
    (f) =>
      (
        jmaAmedasPoint(readFileSync(join(dirF, f), "utf8")) as unknown as {
          readings: Readings;
        }
      ).readings,
  );
  // 08:00 JST on 2026-12-05 is 23:00Z on 12-04
  return anchorValue(rs, Date.UTC(2026, 11, 4, 23), 4000);
}

const CASES = [
  { id: 485, sid: "16217", elev: 176, resort: "Niseko Grand Hirafu", mm: 210 },
  { id: 486, sid: "16286", elev: 264, resort: "Rusutsu", mm: 360 },
];

for (const c of CASES) {
  describe(`source ${c.id} JMA AMeDAS ${c.sid} / ${c.resort}`, () => {
    const e = real(c.id);
    it("is a hybrid JMA entry with no placement waiver", () => {
      assert.equal(e["settlement"], "auto");
      assert.equal(e["hand_fallback"], true);
      assert.equal(e["depth_floor_mm"], 10);
      assert.equal(e["placement_waiver"], undefined);
      assert.equal(e["resort"], c.resort);
      assert.equal((e["day"] as Obj)["ends_at"], "08:00");
      assert.equal((e["day"] as Obj)["tz"], "Asia/Tokyo");
      assert.equal(e["publish_lag_min"], 150);
      const st = e["station"] as Obj;
      assert.equal(st["station_id"], c.sid);
      assert.equal(st["elevation_m"], c.elev);
      assert.ok((st["distance_km"] as number) < 25);
      assert.equal(
        e["endpoint"],
        `https://www.jma.go.jp/bosai/amedas/data/point/${c.sid}/YYYYMMDD_HH.json`,
      );
    });
    it("loads as it is, with no waiver", () => {
      const doc = depthDoc();
      doc.sources.push(structuredClone(e));
      assert.equal(load(doc).get(c.id)?.station?.elevation_m, c.elev);
    });
    it("real 2026-12-05 sample: anchor 08:00 JST from the 06:00..10:00 JST readings", () => {
      const a = anchor(c.sid);
      assert.ok("mm" in a, JSON.stringify(a));
      assert.equal(a.mm, c.mm);
    });
  });
}

describe("sources 485 and 486 together", () => {
  it("use two different stations", () => {
    const ids = [485, 486].map((i) => (real(i)["station"] as Obj)["station_id"]);
    assert.equal(new Set(ids).size, 2);
  });
});
