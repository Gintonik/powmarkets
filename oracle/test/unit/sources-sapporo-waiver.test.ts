// Source 480: JMA AMeDAS Koganeyu 14191 for Sapporo Kokusai. The station (230 m) is 90 m below the elevation band
// (base 620 - 300 = 320 m); the owner waived that one rule on 2026-12-05 (placement_waiver, rules [elevation],
// docs/oracle.md §20.12). Tests: the real entry loads with the waiver and nothing wider, the same entry is refused
// without it or with a distance-only waiver, and a real 2026-12-05 sample gives the 08:00 JST anchor.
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

const dir = makeTmpDir("sources-sapporo");
const real = (
  parseYaml(readFileSync(join(ORACLE_ROOT, "sources.yaml"), "utf8")) as { sources: Obj[] }
).sources.find((e) => e["id"] === 480)!;

function docWith(f: (e: Obj) => void): Doc {
  const d = depthDoc();
  const e = structuredClone(real);
  f(e);
  d.sources.push(e);
  return d;
}
function load(doc: Doc) {
  const f = writeDepthSources(dir, doc, lockFor(doc));
  return loadSources(f.sources, f.lock);
}

describe("source 480 Koganeyu / Sapporo Kokusai", () => {
  it("the real entry is a hybrid JMA entry with an elevation-only owner waiver", () => {
    assert.equal(real["settlement"], "auto");
    assert.equal(real["hand_fallback"], true);
    assert.deepEqual(real["placement_waiver"], {
      by: "owner",
      date: "2026-12-05",
      reason: (real["placement_waiver"] as Obj)["reason"],
      rules: ["elevation"],
    });
    const st = real["station"] as Obj;
    assert.equal(st["station_id"], "14191");
    assert.equal(st["elevation_m"], 230);
    assert.ok((real["notes"] as string).includes("90 m below the elevation band"));
    assert.ok((real["notes"] as string).includes("waived by the owner on 2026-12-05"));
    assert.ok((real["notes"] as string).includes("Jozankei valley gauge"));
  });
  it("loads with the waiver", () => {
    const all = load(docWith(() => undefined));
    assert.equal(all.get(480)?.station?.elevation_m, 230);
  });
  it("is refused without the waiver (elevation band)", () => {
    assert.throws(
      () =>
        load(
          docWith((e) => {
            delete e["placement_waiver"];
          }),
        ),
      /placement_waiver for elevation/,
    );
  });
  it("is refused with a distance-only waiver: the waiver is scoped to elevation", () => {
    assert.throws(
      () =>
        load(
          docWith((e) => {
            (e["placement_waiver"] as Obj)["rules"] = ["distance"];
          }),
        ),
      /placement_waiver for elevation/,
    );
  });
  it("real 2026-12-05 sample: anchor 08:00 JST (23:00Z 12-04) from the 06:00..10:00 JST readings", () => {
    const dirF = join(FIXTURES, "depth", "jma-14191");
    const rs = [
      ...(
        jmaAmedasPoint(readFileSync(join(dirF, "20261205_06.json"), "utf8")) as unknown as {
          readings: Parameters<typeof anchorValue>[0];
        }
      ).readings,
      ...(
        jmaAmedasPoint(readFileSync(join(dirF, "20261205_09.json"), "utf8")) as unknown as {
          readings: Parameters<typeof anchorValue>[0];
        }
      ).readings,
    ];
    const a = anchorValue(rs, Date.UTC(2026, 11, 4, 23), 4000);
    assert.ok("mm" in a, JSON.stringify(a));
    assert.equal(a.mm, 350);
  });
});
