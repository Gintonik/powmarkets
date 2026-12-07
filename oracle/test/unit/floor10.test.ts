// docs/oracle.md §20.17 rules v4.1: the 10 mm daily floor for NEW depth markets (`depth_floor_mm: 10`, frozen; absent
// = 20 = v4). depth.ts, the rules text (the floor sentence; same version label), the loader, the checker pins/observe and
// POWOBS/3 (`floor_mm=10` right after rules_hash; absent = 20) take the entry's floor; v4 (20 mm) is byte-unchanged.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dayRise } from "../../src/depth.ts";
import { buildRulesText, rulesHash, type RulesInput } from "../../src/rules.ts";
import { observe } from "../../src/settle.ts";
import { loadSources } from "../../src/sources.ts";
import { parseSeries } from "../../src/keyd/series.ts";
import { lockFor, writeDepthSources, type Doc, type Obj } from "../helpers/depth.ts";
import {
  AUTO_JMA,
  DAY,
  HOUR,
  RULES_HEX,
  autoDoc,
  burst,
  checkerRound,
  freshChecker,
  lookup,
  loadAuto,
  powobs3,
  steps,
  utc,
  v4Spec,
} from "../helpers/depth-auto.ts";
import { GOLDEN } from "../helpers/paths.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const dir = makeTmpDir("floor10");

describe("§20.17 dayRise with the entry's floor", () => {
  const cases: [number, 10 | 20 | undefined, number][] = [
    [15, 10, 15],
    [15, 20, 0],
    [15, undefined, 0],
    [9, 10, 0],
    [10, 10, 10],
    [19, 20, 0],
    [20, 20, 20],
    [1000, 10, 1000],
  ];
  for (const [rise, floor, want] of cases)
    it(`a ${rise} mm rise with floor ${String(floor ?? "default (20)")} counts ${want}`, () => {
      assert.equal(
        floor === undefined ? dayRise(500, 500 + rise) : dayRise(500, 500 + rise, floor),
        want,
      );
    });
  it("a fall is 0 and > 1000 mm is broken (null) with floor 10 too", () => {
    assert.equal(dayRise(500, 400, 10), 0);
    assert.equal(dayRise(0, 1001, 10), null);
  });
});

describe("§20.17 rules text: the floor is bound by rules_hash; absent = v4 byte-identical", () => {
  const g3 = (): RulesInput => ({
    marketId: 124n,
    resort: "Zermatt (Example depth station XYZ, 3100 m, snow-depth station)",
    thresholdMm: 250,
    windowStart: 1796281200n,
    windowEnd: 1796540400n,
    tz: "Europe/Zurich",
    sourceId: 400,
    sourceName: "Example depth station XYZ, snow depth",
    sourceUrl: "https://example.org/xyz.csv",
    disputeWindowS: 43200n,
    disputeBond: 5000000n,
    depth: { dayBoundary: "08:00" },
  });
  const golden = readFileSync(join(GOLDEN, "rules", "g3-v4.txt"), "utf8");
  it("absent: byte-identical to the committed G3 golden", () => {
    assert.equal(buildRulesText(g3()), golden);
  });
  it("floor 20 given explicitly: the same bytes", () => {
    assert.equal(buildRulesText({ ...g3(), floorMm: 20 }), golden);
  });
  it("floor 10: only the floor sentence differs, and the hash differs", () => {
    const t10 = buildRulesText({ ...g3(), floorMm: 10 });
    assert.notEqual(t10, golden);
    assert.notEqual(
      Buffer.from(rulesHash(t10)).toString("hex"),
      Buffer.from(rulesHash(golden)).toString("hex"),
    );
    assert.equal(t10, golden.replace("rose by less than 20 mm", "rose by less than 10 mm"));
    assert.ok(t10.startsWith("pow.markets rules v4\n"), "the version label stays v4");
  });
  it("floor 15 is refused; a floor on a v2/v3 text is refused", () => {
    assert.throws(() => buildRulesText({ ...g3(), floorMm: 15 as never }));
    const v2 = g3();
    delete v2.depth;
    assert.throws(() => buildRulesText({ ...v2, floorMm: 10 }));
  });
});

describe("§20.17 loader: depth_floor_mm 10 | 20, only on DEPTH_GAIN, frozen", () => {
  const withFloor = (id: number, v: unknown): Doc => {
    const d = autoDoc();
    (d.sources.find((e) => e["id"] === id) as Obj)["depth_floor_mm"] = v;
    return d;
  };
  const load = (d: Doc, lock = lockFor(d)) => {
    const f = writeDepthSources(dir, d, lock);
    return loadSources(f.sources, f.lock);
  };
  it("10 and 20 load on the auto JMA entry", () => {
    assert.equal(load(withFloor(AUTO_JMA, 10)).get(AUTO_JMA)?.depth_floor_mm, 10);
    assert.equal(load(withFloor(AUTO_JMA, 20)).get(AUTO_JMA)?.depth_floor_mm, 20);
  });
  for (const v of [15, 0, "10", null])
    it(`depth_floor_mm ${JSON.stringify(v)} is refused`, () => {
      assert.throws(() => load(withFloor(AUTO_JMA, v)), /depth_floor_mm/);
    });
  it("on an HN_SUM entry (fixture 1) it is refused", () => {
    assert.throws(() => load(withFloor(1, 10)), /depth_floor_mm/);
  });
  it("frozen: adding it under the old lock is refused", () => {
    const old = lockFor(autoDoc());
    assert.throws(() => load(withFloor(AUTO_JMA, 10), old));
  });
});

describe("§20.17 checkers: pins and POWOBS/3 with floor 10", () => {
  const doc = autoDoc();
  (doc.sources.find((e) => e["id"] === AUTO_JMA) as Obj)["depth_floor_mm"] = 10;
  const SRC = loadAuto(doc).sources.get(AUTO_JMA)!;
  const A = [0, 1, 2].map((i) => utc(2026, 12, 9, 23) + i * DAY);
  const t = steps([
    [0, 50],
    [A[1]! - 3 * HOUR, 51], // + 10 mm: counts with floor 10
    [A[2]! - 3 * HOUR, 52], // + 10 mm
  ]);
  const c = freshChecker("floor10-pins");
  for (const a of A) checkerRound(c, SRC, burst(a), { truth: t });
  it("day pins count 10 mm rises", () => {
    assert.equal(c.pins.get(AUTO_JMA, "2026-12-11")?.mm, 10);
    assert.equal(c.pins.get(AUTO_JMA, "2026-12-12")?.mm, 10);
  });
  it("observe: NO at 21 mm with 20 mm, POWOBS/3 with floor_mm=10 right after rules_hash", () => {
    const o = observe(v4Spec(SRC, A[0]!, A[2]!, 21), lookup(c.pins), A[2]! + 6 * HOUR).observation!;
    assert.equal(o.outcome, 1);
    assert.equal(o.value_mm, 20);
    assert.equal(
      o.series_text,
      `POWOBS/3\nsource_id=${AUTO_JMA}\nrules_hash=${RULES_HEX}\nfloor_mm=10\n2026-12-11,10,${AUTO_JMA},500,510\n2026-12-12,10,${AUTO_JMA},510,520\n`,
    );
  });
  it("the same bodies on the 20 mm entry: 0 and 0, no floor_mm line (v4 unchanged)", () => {
    const v4 = loadAuto().sources.get(AUTO_JMA)!;
    const c20 = freshChecker("floor20-pins");
    for (const a of A) checkerRound(c20, v4, burst(a), { truth: t });
    const o = observe(
      v4Spec(v4, A[0]!, A[2]!, 21),
      lookup(c20.pins),
      A[2]! + 6 * HOUR,
    ).observation!;
    assert.equal(o.value_mm, 0);
    assert.ok(!o.series_text.includes("floor_mm"));
  });
});

describe("§20.17 key holder parseSeries: floor_mm=10 accepted and re-verified; anything else refused", () => {
  const S = 511;
  const withFloor = (line: string, days: string[]) =>
    `POWOBS/3\nsource_id=${S}\nrules_hash=${RULES_HEX}\n${line}${days.map((d) => `${d}\n`).join("")}`;
  it("floor_mm=10 with a 15 mm day counted 15: accepted, sum 15", () => {
    const v = parseSeries(withFloor("floor_mm=10\n", [`2026-12-11,15,${S},500,515`])) as {
      sumMm: number;
    } | null;
    assert.ok(v);
    assert.equal(v.sumMm, 15);
  });
  it("floor_mm=10 with a 15 mm day counted 0: refused (re-verified with 10)", () => {
    assert.equal(parseSeries(withFloor("floor_mm=10\n", [`2026-12-11,0,${S},500,515`])), null);
  });
  it("floor_mm=10 with a 9 mm day counted 0: accepted; counted 9: refused", () => {
    assert.ok(parseSeries(withFloor("floor_mm=10\n", [`2026-12-11,0,${S},500,509`])));
    assert.equal(parseSeries(withFloor("floor_mm=10\n", [`2026-12-11,9,${S},500,509`])), null);
  });
  it("no floor line (20 mm): a 15 mm day must be 0", () => {
    assert.ok(parseSeries(powobs3(S, RULES_HEX, [["2026-12-11", 0, S, 500, 515]])));
    assert.equal(parseSeries(powobs3(S, RULES_HEX, [["2026-12-11", 15, S, 500, 515]])), null);
  });
  for (const bad of [
    "floor_mm=20\n",
    "floor_mm=5\n",
    "floor_mm=010\n",
    "floor_mm= 10\n",
    "floor_mm=10 \n",
  ])
    it(`${JSON.stringify(bad.trim())} is refused`, () => {
      assert.equal(parseSeries(withFloor(bad, [`2026-12-11,15,${S},500,515`])), null);
    });
  it("a misplaced floor_mm=10 (before rules_hash, or after a day line) is refused", () => {
    assert.equal(
      parseSeries(
        `POWOBS/3\nsource_id=${S}\nfloor_mm=10\nrules_hash=${RULES_HEX}\n2026-12-11,15,${S},500,515\n`,
      ),
      null,
    );
    assert.equal(
      parseSeries(
        `POWOBS/3\nsource_id=${S}\nrules_hash=${RULES_HEX}\n2026-12-11,15,${S},500,515\nfloor_mm=10\n`,
      ),
      null,
    );
  });
  it("floor_mm=10 in a POWOBS/2 series is refused", () => {
    assert.equal(
      parseSeries(
        `POWOBS/2\nsource_id=${S}\nrules_hash=${RULES_HEX}\nfloor_mm=10\n2026-12-11,15,${S}\n`,
      ),
      null,
    );
  });
});
