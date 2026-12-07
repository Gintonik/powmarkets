// docs/pricing.md §11.4.7 and §11.10 tests 14a and 14b: the pure anchor rule (anchorValue) and the
// two station readers (snotelHourlyCsv, jmaAmedasPoint) of station.ts; PO15 via the shared vector file
// test/fixtures/pricing/anchor-vectors.json (hand-computed, see each vector's note), now also run on the
// settlement modules oracle/src/depth.ts and depth-readers.ts (§20.10 phase 2), and their readers compared
// with the tool's on the recorded real bodies. The tool must use depth.ts's anchorValue (§11.1 follow-up).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  anchorValue as depthAnchor,
  type AnchorResult as DepthResult,
} from "../../../src/depth.ts";
import {
  jmaAmedasPoint as depthJma,
  snotelHourlyCsv as depthSnotel,
} from "../../../src/depth-readers.ts";
import {
  PRICING_FIXTURES,
  REAL,
  TOOL_DIR,
  refAnchor,
  station,
  type AnchorResult,
  type Reading,
} from "../../helpers/pricing.ts";

interface Vector {
  name: string;
  note: string;
  readings: Reading[];
  a: number;
  max_hs_mm: number;
  expect: AnchorResult;
}
const VECTORS = (
  JSON.parse(readFileSync(join(PRICING_FIXTURES, "anchor-vectors.json"), "utf8")) as {
    vectors: Vector[];
  }
).vectors;
const A = Date.UTC(2026, 10, 30, 17); // 08:00 AKST
const M = 60_000;
/**
 * depth.ts's anchorValue on our reading shape: readings with mm null are left out (it takes integer mm
 * only); `none` → why, `used.length` → n_valid.
 */
function depthRun(readings: readonly Reading[], aMs: number, maxHs: number): AnchorResult {
  const r: DepthResult = depthAnchor(
    readings.filter((x) => x.mm !== null).map((x) => ({ at_ms: x.at, mm: x.mm! })),
    aMs,
    maxHs,
  );
  return "mm" in r ? { mm: r.mm, n_valid: r.used.length } : { why: r.none, n_valid: r.used.length };
}
/** The valid readings as at → mm (a reader may omit an invalid reading or give it mm null). */
const valid = (rs: readonly Reading[]): [number, number][] =>
  rs.filter((r) => r.mm !== null).map((r) => [r.at, r.mm!]);
const hasNoValueAt = (rs: readonly Reading[], at: number) =>
  rs.every((r) => r.at !== at || r.mm === null);

describe("helper self-check: the reference anchor rule agrees with the hand vectors", () => {
  it("every vector of anchor-vectors.json", () => {
    assert.ok(VECTORS.length >= 15);
    for (const v of VECTORS)
      assert.deepEqual(refAnchor(v.readings, v.a, v.max_hs_mm), v.expect, v.name);
  });
});

describe("test 14b / PO15: shared anchor vectors (anchor-vectors.json)", () => {
  it("the tool's anchorValue gives every expected {mm | why, n_valid}", async () => {
    const s = await station();
    for (const v of VECTORS)
      assert.deepEqual(
        { ...s.anchorValue(v.readings, v.a, v.max_hs_mm) },
        v.expect,
        `${v.name}: ${v.note}`,
      );
  });
  it("oracle/src/depth.ts anchorValue gives every expected {mm | why, n_valid}", () => {
    for (const v of VECTORS)
      assert.deepEqual(depthRun(v.readings, v.a, v.max_hs_mm), v.expect, `${v.name}: ${v.note}`);
  });
  it("the tool's anchorValue agrees with depth.ts on every vector", async () => {
    const s = await station();
    for (const v of VECTORS)
      assert.deepEqual(
        { ...s.anchorValue(v.readings, v.a, v.max_hs_mm) },
        depthRun(v.readings, v.a, v.max_hs_mm),
        v.name,
      );
  });
  it("the tool's anchorValue agrees with depth.ts on 2000 random integer reading sets", async () => {
    const s = await station();
    let seed = 20261201;
    const rnd = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed % n;
    };
    for (let k = 0; k < 2000; k++) {
      const maxHs = 200 + rnd(5000);
      const rs: Reading[] = Array.from({ length: rnd(9) }, () => ({
        at: A + (rnd(301) - 150) * M,
        mm: rnd(10) === 0 ? null : rnd(maxHs + 200) - 100,
      }));
      assert.deepEqual(
        { ...s.anchorValue(rs, A, maxHs) },
        depthRun(rs, A, maxHs),
        JSON.stringify({ rs, maxHs }),
      );
    }
  });
});

describe("test 14a: anchor rule (§20.3 items 1–2)", () => {
  const at = (min: number, mm: number | null): Reading => ({ at: A + min * M, mm });
  it("odd n → middle; even n → lower median", async () => {
    const s = await station();
    assert.deepEqual(
      s.anchorValue([at(-120, 30), at(-60, 10), at(0, 20), at(60, 40), at(120, 1000)], A, 6000),
      { mm: 30, n_valid: 5 },
    );
    assert.deepEqual(
      s.anchorValue([at(-60, 130), at(0, 100), at(60, 120), at(120, 110)], A, 6000),
      {
        mm: 110,
        n_valid: 4,
      },
    );
  });
  it("n = 2 → few; 1 of 3 spikes passes; 2 of 3 → spread", async () => {
    const s = await station();
    assert.deepEqual(s.anchorValue([at(0, 500), at(60, 505)], A, 6000), { why: "few", n_valid: 2 });
    assert.deepEqual(s.anchorValue([at(-60, 500), at(0, 900), at(60, 505)], A, 6000), {
      mm: 505,
      n_valid: 3,
    });
    assert.deepEqual(s.anchorValue([at(-60, 500), at(0, 700), at(60, 900)], A, 6000), {
      why: "spread",
      n_valid: 3,
    });
  });
  it("a ± 120 min included, one minute outside excluded", async () => {
    const s = await station();
    assert.deepEqual(s.anchorValue([at(-120, 800), at(0, 810), at(120, 820)], A, 6000), {
      mm: 810,
      n_valid: 3,
    });
    assert.deepEqual(s.anchorValue([at(-121, 800), at(0, 810), at(121, 820)], A, 6000), {
      why: "few",
      n_valid: 1,
    });
  });
  it("−50 → 0, −51 invalid; max_hs_mm valid, +1 invalid; null not valid", async () => {
    const s = await station();
    assert.deepEqual(s.anchorValue([at(-60, -50), at(0, 0), at(60, -1)], A, 6000), {
      mm: 0,
      n_valid: 3,
    });
    assert.deepEqual(s.anchorValue([at(-60, -51), at(0, 0), at(60, 5)], A, 6000), {
      why: "few",
      n_valid: 2,
    });
    assert.deepEqual(s.anchorValue([at(-60, 4000), at(0, 4000), at(60, 3990)], A, 4000), {
      mm: 4000,
      n_valid: 3,
    });
    assert.deepEqual(s.anchorValue([at(-60, 4001), at(0, 4000), at(60, 3990)], A, 4000), {
      why: "few",
      n_valid: 2,
    });
    assert.deepEqual(
      s.anchorValue([at(-60, null), at(0, 300), at(60, 310), at(90, 305)], A, 4000),
      {
        mm: 305,
        n_valid: 3,
      },
    );
  });
});

const CSV_HEAD = "#comment\n# another\nDate,Snow Depth (in)\n";
const CSV_HEAD_CM = "#comment\n# another\nDate,Snow Depth (cm)\n";
const ak = (local: string) => Date.parse(`${local.replace(" ", "T")}:00Z`) + 9 * 3_600_000;

describe("test 14a: snotelHourlyCsv(text, units, standardOffsetMin)", () => {
  it("1 in → 25 mm; −0.1 in → −3 mm (→ 0 by the anchor rule); empty → missing", async () => {
    const s = await station();
    const rs = s.snotelHourlyCsv(
      `${CSV_HEAD}2026-12-01 06:00,1\n2026-12-01 07:00,-0.1\n2026-12-01 08:00,\n2026-12-01 09:00,3.5\n2026-12-01 10:00,0.125\n`,
      "in",
      -540,
    );
    assert.deepEqual(valid(rs), [
      [ak("2026-12-01 06:00"), 25],
      [ak("2026-12-01 07:00"), -3],
      [ak("2026-12-01 09:00"), 88],
      [ak("2026-12-01 10:00"), 3],
    ]);
    assert.ok(hasNoValueAt(rs, ak("2026-12-01 08:00")));
    const a = ak("2026-12-01 08:00");
    assert.deepEqual(s.anchorValue(rs, a, 6000), { mm: 3, n_valid: 4 }); // 0, 3, 25, 88 → lower median 3
  });
  it("units cm: value × 10, floored once (exact decimal)", async () => {
    const s = await station();
    const rs = s.snotelHourlyCsv(
      `${CSV_HEAD_CM}2026-12-01 06:00,12.3\n2026-12-01 07:00,-0.55\n2026-12-01 08:00,4.35\n`,
      "cm",
      -540,
    );
    assert.deepEqual(
      valid(rs).map((x) => x[1]),
      [123, -6, 43],
    );
  });
  it("AK 2026-12-01 08:00 → 17:00Z, and 2026-07-01 08:00 → 17:00Z (standard time, no DST)", async () => {
    const s = await station();
    const rs = s.snotelHourlyCsv(
      `${CSV_HEAD}2026-07-01 08:00,10\n2026-12-01 08:00,11\n`,
      "in",
      -540,
    );
    assert.deepEqual(
      valid(rs).map((x) => new Date(x[0]).toISOString()),
      ["2026-07-01T17:00:00.000Z", "2026-12-01T17:00:00.000Z"],
    );
  });
  it("comment lines and blank lines are skipped", async () => {
    const s = await station();
    const rs = s.snotelHourlyCsv(
      `#a\n\nDate,Snow Depth (in)\n2026-12-01 06:00,1\n\n#late comment\n2026-12-01 07:00,2\n`,
      "in",
      -540,
    );
    assert.equal(valid(rs).length, 2);
  });
  const rejects: [string, string][] = [
    [
      "a header without SNWD (or snow depth)",
      "#x\nDate,Air Temperature Observed (degF)\n2026-12-01 06:00,1\n",
    ],
    ["a header with three columns", "Date,SNWD,TOBS\n2026-12-01 06:00,1,2\n"],
    ["descending times", `${CSV_HEAD}2026-12-01 07:00,1\n2026-12-01 06:00,1\n`],
    ["a repeated time", `${CSV_HEAD}2026-12-01 07:00,1\n2026-12-01 07:00,1\n`],
    ["an off-hour time", `${CSV_HEAD}2026-12-01 06:00,1\n2026-12-01 06:30,1\n`],
    ["a decimal comma value 1,5", `${CSV_HEAD}2026-12-01 06:00,1,5\n`],
    ["four decimals", `${CSV_HEAD}2026-12-01 06:00,1.2345\n`],
    ["six digits", `${CSV_HEAD}2026-12-01 06:00,123456\n`],
    ["a non-number", `${CSV_HEAD}2026-12-01 06:00,abc\n`],
    ["a bad date", `${CSV_HEAD}2026-13-01 06:00,1\n`],
    ["a date without time", `${CSV_HEAD}2026-12-01,1\n`],
    ["no header at all", "#only comments\n"],
  ];
  for (const [what, text] of rejects)
    it(`rejects the whole body: ${what}`, async () => {
      const s = await station();
      assert.throws(() => s.snotelHourlyCsv(text, "in", -540));
    });
  it("A8: header `SNWD` accepted; `Snow Depth (<u>)` only for the source's units; else `unexpected header`", async () => {
    const s = await station();
    const row = "2026-12-01 06:00,1\n";
    assert.equal(valid(s.snotelHourlyCsv(`Date,SNWD\n${row}`, "in", -540)).length, 1);
    assert.equal(valid(s.snotelHourlyCsv(`Date,SNWD\n${row}`, "cm", -540)).length, 1);
    assert.equal(valid(s.snotelHourlyCsv(`Date,Snow Depth (cm)\n${row}`, "cm", -540)).length, 1);
    for (const [head, units] of [
      ["Date,Snow Depth (cm)", "in"],
      ["Date,Snow Depth (in)", "cm"],
      ["Date,Snow Depth (in) SNWD", "in"],
      ["Date,Snow Depth (mm)", "in"],
      ["Date,snow depth (in)", "in"],
    ] as const)
      assert.throws(
        () => s.snotelHourlyCsv(`${head}\n${row}`, units, -540),
        /unexpected header/,
        `${head} on ${units}`,
      );
  });
  it("the recorded real NRCS body (header `Date,Snow Depth (in)`) parses: every row, in inches", async () => {
    // §11.14 A8: the header may be `SNWD` or `Snow Depth (<units>)`. Recorded real body:
    // the real Report Generator CSV (fixtures/pricing/real/snotel-1103-hourly.csv, fetched 2026-12-01)
    const s = await station();
    const text = readFileSync(join(REAL, "snotel-1103-hourly.csv"), "utf8");
    const rows = text
      .split("\n")
      .filter((l) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2},/.test(l))
      .map((l) => l.split(","));
    const rs = s.snotelHourlyCsv(text, "in", -540);
    assert.equal(rs.length, rows.length);
    assert.deepEqual(rs[0], { at: ak(rows[0]![0]!), mm: Math.floor(Number(rows[0]![1]) * 25.4) });
    const last = rows[rows.length - 1]!;
    assert.deepEqual(rs[rs.length - 1], {
      at: ak(last[0]!),
      mm: Math.floor(Number(last[1]) * 25.4),
    });
  });
});

describe("test 14a: jmaAmedasPoint(json)", () => {
  const key = (hhmm: string) => `20261201${hhmm}00`;
  const jst = (hh: number, mi = 0) => Date.UTC(2026, 10, 30, 15 + hh, mi); // JST = UTC+9
  it("[12, 0] → 120 mm at the JST hour; [12, 1] and [null, 0] invalid; 10-minute keys ignored", async () => {
    const s = await station();
    const rs = s.jmaAmedasPoint({
      [key("0600")]: { snow: [12, 0] },
      [key("0610")]: { snow: [99, 0] },
      [key("0700")]: { snow: [12, 1] },
      [key("0800")]: { snow: [null, 0] },
      [key("0810")]: { snow: [77, 0] },
      [key("0900")]: { precipitation1h: [0.5, 0] },
      [key("1000")]: { snow: [12.5, 0] },
    });
    assert.deepEqual(valid(rs), [
      [jst(6), 120],
      [jst(10), 125],
    ]);
    for (const t of [jst(7), jst(8), jst(9), jst(6, 10), jst(8, 10)])
      assert.ok(hasNoValueAt(rs, t));
  });
  const rejects: [string, unknown][] = [
    ['snow: "12"', { [key("0600")]: { snow: "12" } }],
    ["snow: [12] (one element)", { [key("0600")]: { snow: [12] } }],
    ["snow: [12, 0, 0]", { [key("0600")]: { snow: [12, 0, 0] } }],
    ['snow: ["12", 0]', { [key("0600")]: { snow: ["12", 0] } }],
    ["snow: null", { [key("0600")]: { snow: null } }],
    ["a key that is not YYYYMMDDHHmmss", { "2026120106": { snow: [12, 0] } }],
    ["an array body", [{ snow: [12, 0] }]],
    ["a string body", "nope"],
  ];
  for (const [what, body] of rejects)
    it(`rejects the whole body: ${what}`, async () => {
      const s = await station();
      assert.throws(() => s.jmaAmedasPoint(body));
    });
  it("the recorded real 06 and 09 blocks of 2026-12-01 (Sounkyo): 06..11 JST, 120 mm", async () => {
    const s = await station();
    const b06: unknown = JSON.parse(
      readFileSync(join(REAL, "jma-12471-20261201_06.json.body"), "utf8"),
    );
    const b09: unknown = JSON.parse(
      readFileSync(join(REAL, "jma-12471-20261201_09.json.body"), "utf8"),
    );
    const rs = [...s.jmaAmedasPoint(b06), ...s.jmaAmedasPoint(b09)];
    const v = valid(rs);
    assert.deepEqual(
      v.slice(0, 3),
      [6, 7, 8].map((h) => [jst(h), 120]),
    );
    assert.ok(v.length >= 3 && v.length <= 6);
    const a = Date.UTC(2026, 10, 30, 23); // 2026-12-01 08:00 JST
    const r = s.anchorValue(rs, a, 4000);
    assert.deepEqual(r, refAnchor(rs, a, 4000));
  });
});

describe("§11.1 follow-up: readers parity with oracle/src/depth-readers.ts on the recorded real bodies", () => {
  it("SNOTEL 1103 CSV: the same (time, mm) readings", async () => {
    const s = await station();
    const text = readFileSync(join(REAL, "snotel-1103-hourly.csv"), "utf8");
    const theirs = depthSnotel(text, "Etc/GMT+9", { stationId: "1103:AK:SNTL" }).readings;
    const ours = valid(s.snotelHourlyCsv(text, "in", -540));
    assert.ok(theirs.length > 300);
    assert.deepEqual(
      ours,
      theirs.map((r) => [r.at_ms, r.mm]),
    );
  });
  it("SNOTEL 1103 CSV: the same anchor at every 08:00 AKST of the file", async () => {
    const s = await station();
    const text = readFileSync(join(REAL, "snotel-1103-hourly.csv"), "utf8");
    const theirs = depthSnotel(text, "Etc/GMT+9", { stationId: "1103:AK:SNTL" }).readings;
    const ours = s.snotelHourlyCsv(text, "in", -540);
    let n = 0;
    for (let a = Date.UTC(2026, 10, 17, 17); a <= Date.UTC(2026, 10, 30, 17); a += 86_400_000, n++)
      assert.deepEqual(
        { ...s.anchorValue(ours, a, 6000) },
        depthRun(
          theirs.map((r) => ({ at: r.at_ms, mm: r.mm })),
          a,
          6000,
        ),
        new Date(a).toISOString(),
      );
    assert.equal(n, 14);
  });
  for (const hh of ["06", "09"])
    it(`JMA 12471 block 20261201_${hh}: the same (time, mm) readings`, async () => {
      const s = await station();
      const json: unknown = JSON.parse(
        readFileSync(join(REAL, `jma-12471-20261201_${hh}.json.body`), "utf8"),
      );
      const theirs = depthJma(json, { stationId: "12471" }).readings;
      assert.ok(theirs.length >= 3);
      assert.deepEqual(
        valid(s.jmaAmedasPoint(json)),
        theirs.map((r) => [r.at_ms, r.mm]),
      );
    });
  it("JMA 12471, both blocks merged: the same anchor at 2026-12-01 08:00 JST", async () => {
    const s = await station();
    const blocks = ["06", "09"].map((hh): unknown =>
      JSON.parse(readFileSync(join(REAL, `jma-12471-20261201_${hh}.json.body`), "utf8")),
    );
    const ours = blocks.flatMap((b) => s.jmaAmedasPoint(b));
    const theirs = blocks.flatMap((b) => depthJma(b, { stationId: "12471" }).readings);
    const a = Date.UTC(2026, 10, 30, 23);
    assert.deepEqual(
      { ...s.anchorValue(ours, a, 4000) },
      depthRun(
        theirs.map((r) => ({ at: r.at_ms, mm: r.mm })),
        a,
        4000,
      ),
    );
  });
});

describe("§11.1 follow-up: one anchor rule (PO15)", () => {
  it("tools/opening-odds/station.ts imports anchorValue from oracle/src/depth.ts and has no copy", () => {
    const text = readFileSync(join(TOOL_DIR, "station.ts"), "utf8");
    assert.match(
      text,
      /import\s*(?:type\s+)?\{[^}]*\banchorValue\b[^}]*\}\s*from\s*["']\.\.\/\.\.\/src\/depth\.ts["']/,
      "station.ts must import anchorValue from ../../src/depth.ts",
    );
    assert.doesNotMatch(
      text,
      /function\s+anchorValue\b/,
      "station.ts still has its own anchor rule",
    );
  });
});
