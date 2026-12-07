// docs/oracle.md §20.3 (algorithm, ±120 min), §20.8 and §20.10 phase 2: oracle/src/depth.ts (pure)
// anchorValue(readings, anchorMs, maxHsMm) → {mm} | {none: "few" | "spread"} with the readings used;
// dayRise(startMm, endMm) → 0 when < 20, null (broken) when > 1000. Expected values are worked out
// here from the spec, never taken from the module. The module is loaded at call time so a missing
// export fails only the tests that use it.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ORACLE_SRC } from "../helpers/paths.ts";

type Reading = { at_ms: number; mm?: number; invalid?: string };
type Anchor = { mm: number } | { none: "few" | "spread" };
type DepthMod = {
  anchorValue: (readings: Reading[], anchorMs: number, maxHsMm: number) => Anchor;
  dayRise: (startMm: number, endMm: number) => number | null;
};
const mod = async (): Promise<DepthMod> =>
  (await import("../../src/depth.ts")) as unknown as DepthMod;

const MIN = 60_000;
const A = Date.UTC(2026, 11, 10, 17, 0, 0); // 2026-12-10 08:00 AKST
const MAX = 6000;
const at = (min: number, mm: number): Reading => ({ at_ms: A + min * MIN, mm });

/** The readings-used array of a result (the spec names no key: the one array-valued property). */
function used(r: Anchor): unknown[] | undefined {
  const arrays = Object.values(r as Record<string, unknown>).filter(Array.isArray);
  return arrays.length === 1 ? (arrays[0] as unknown[]) : undefined;
}
async function value(readings: Reading[], max = MAX): Promise<Anchor> {
  return (await mod()).anchorValue(readings, A, max);
}
async function mmOf(readings: Reading[], max = MAX): Promise<number> {
  const r = await value(readings, max);
  assert.ok("mm" in r, `expected a depth, got ${JSON.stringify(r)}`);
  return r.mm;
}
async function noneOf(readings: Reading[], max = MAX): Promise<string> {
  const r = await value(readings, max);
  assert.ok("none" in r, `expected no depth, got ${JSON.stringify(r)}`);
  return r.none;
}

describe("anchorValue: the ±120 min window (both ends included)", () => {
  it("readings at exactly a−120 min and a+120 min are used", async () => {
    // 3 readings: −120 (500), 0 (510), +120 (520) → lower median 510.
    assert.equal(await mmOf([at(-120, 500), at(0, 510), at(120, 520)]), 510);
  });
  it("one minute outside on either side is not used (n drops to 2 → few)", async () => {
    assert.equal(await noneOf([at(-121, 500), at(0, 510), at(120, 520)]), "few");
    assert.equal(await noneOf([at(-120, 500), at(0, 510), at(121, 520)]), "few");
  });
  it("one millisecond outside is not used", async () => {
    const r = [
      { at_ms: A - 120 * MIN - 1, mm: 500 },
      at(0, 510),
      { at_ms: A + 120 * MIN + 1, mm: 520 },
    ];
    assert.equal(await noneOf(r), "few");
  });
  it("readings far outside never move the value", async () => {
    const r = [at(-600, 9), at(-60, 700), at(0, 700), at(60, 710), at(600, 5000)];
    assert.equal(await mmOf(r), 700);
  });
  it("the readings used are exactly those inside the window", async () => {
    const r = await value([at(-121, 1), at(-120, 700), at(0, 700), at(120, 700), at(121, 1)]);
    const u = used(r);
    if (u !== undefined) assert.equal(u.length, 3);
  });
});

describe("anchorValue: lower median and validity (§20.3 item 2)", () => {
  it("odd n: the middle value", async () => {
    assert.equal(
      await mmOf([at(-60, 300), at(0, 310), at(60, 305), at(30, 302), at(-30, 308)]),
      305,
    );
  });
  it("even n: the lower of the two middle values", async () => {
    assert.equal(await mmOf([at(-60, 300), at(0, 310), at(60, 320), at(30, 330)]), 310);
  });
  it("unsorted input is sorted by value", async () => {
    assert.equal(await mmOf([at(60, 900), at(-60, 880), at(0, 890)]), 890);
  });
  it("all readings equal", async () => {
    const r = Array.from({ length: 25 }, (_, i) => at(-120 + i * 10, 1234));
    assert.equal(await mmOf(r), 1234);
  });
  it("n = 0, 1, 2 → none: few", async () => {
    assert.equal(await noneOf([]), "few");
    assert.equal(await noneOf([at(0, 500)]), "few");
    assert.equal(await noneOf([at(0, 500), at(60, 500)]), "few");
  });
  it("1 of 3 spikes: the median ignores it", async () => {
    assert.equal(await mmOf([at(-60, 500), at(0, 505), at(60, 2000)]), 505);
  });
  it("2 of 3 spread: none spread (only the median itself within 100 mm)", async () => {
    assert.equal(await noneOf([at(-60, 100), at(0, 500), at(60, 900)]), "spread");
  });
  it("|v − m| ≤ 100 is inclusive: 400, 500, 600 → 500 valid (all three within 100)", async () => {
    assert.equal(await mmOf([at(-60, 400), at(0, 500), at(60, 600)]), 500);
  });
  it("101 away fails: 399, 500, 601 → spread", async () => {
    assert.equal(await noneOf([at(-60, 399), at(0, 500), at(60, 601)]), "spread");
  });
  it("n = 4: ceil(4/2) = 2 within 100 of m is enough; 1 is not", async () => {
    // sorted 100, 500, 590, 2000 → m = 500; within: 500, 590 → 2 → valid.
    assert.equal(await mmOf([at(-60, 2000), at(0, 500), at(30, 590), at(60, 100)]), 500);
    // sorted 100, 500, 700, 2000 → m = 500; within: 500 only → spread.
    assert.equal(await noneOf([at(-60, 2000), at(0, 500), at(30, 700), at(60, 100)]), "spread");
  });
  it("heavy steady snowfall, 10 cm/h on a 10-min grid: 13 of 25 within 100 mm → valid 1000", async () => {
    const r = Array.from({ length: 25 }, (_, i) => {
      const t = -120 + i * 10;
      return at(t, 1000 + Math.floor((t * 100) / 60));
    });
    assert.equal(await mmOf(r), 1000);
  });
  it("snowfall a bit faster (13 cm/h): fewer than ceil(n/2) within 100 mm → spread", async () => {
    // within 100 mm: |t·130/60| ≤ 100 → |t| ≤ 46 → t = −40 … 40 → 9 of 25 < 13.
    const r = Array.from({ length: 25 }, (_, i) => {
      const t = -120 + i * 10;
      return at(t, 1000 + Math.floor((t * 130) / 60));
    });
    assert.equal(await noneOf(r), "spread");
  });
});

describe("anchorValue: ranges (§20.3 item 1)", () => {
  it("−50 … 0 mm count as 0", async () => {
    assert.equal(await mmOf([at(-60, -50), at(0, -1), at(60, 0)]), 0);
  });
  it("−51 is invalid (dropped): two left → few", async () => {
    assert.equal(await noneOf([at(-60, -51), at(0, 0), at(60, 0)]), "few");
  });
  it("max_hs_mm itself is valid; max_hs_mm + 1 is invalid (dropped)", async () => {
    assert.equal(await mmOf([at(-60, MAX), at(0, MAX), at(60, MAX)]), MAX);
    assert.equal(await noneOf([at(-60, MAX + 1), at(0, MAX), at(60, MAX)]), "few");
  });
  it("max_hs_mm is the given argument (4000 here)", async () => {
    assert.equal(await noneOf([at(-60, 4001), at(0, 4000), at(60, 4000)], 4000), "few");
  });
  it("readings without a value (missing or flagged) are ignored", async () => {
    const r: Reading[] = [
      { at_ms: A - 60 * MIN, invalid: "missing" },
      { at_ms: A - 30 * MIN, invalid: "flagged" },
      at(0, 700),
      at(30, 700),
      at(60, 710),
    ];
    assert.equal(await mmOf(r), 700);
    assert.equal(await noneOf(r.slice(0, 4)), "few");
  });
  it("results are integers (no averaging of the two middle values)", async () => {
    const v = await mmOf([at(-60, 501), at(0, 502), at(30, 503), at(60, 504)]);
    assert.equal(v, 502);
    assert.ok(Number.isInteger(v));
  });
});

describe("dayRise (§20.3 item 4, D46 20 mm floor, 1000 mm cap)", () => {
  for (const [start, end, rise] of [
    [1000, 1000, 0],
    [1000, 900, 0],
    [1000, 0, 0],
    [1000, 1001, 0],
    [1000, 1019, 0],
    [1000, 1020, 20],
    [1000, 1021, 21],
    [0, 1000, 1000],
    [5000, 6000, 1000],
    [0, 1001, null],
    [0, 6000, null],
    [820, 1180, 360],
    [1180, 1120, 0],
    [1120, 1310, 190],
  ] as const) {
    it(`dayRise(${start}, ${end}) = ${String(rise)}`, async () => {
      assert.equal((await mod()).dayRise(start, end), rise);
    });
  }
  it("the §20.3 worked example: anchors 820, 1180, 1120, 1310 sum to 550 mm", async () => {
    const { dayRise } = await mod();
    const anchors = [820, 1180, 1120, 1310];
    let sum = 0;
    for (let i = 1; i < anchors.length; i++) sum += dayRise(anchors[i - 1]!, anchors[i]!)!;
    assert.equal(sum, 550); // ≥ 500: a 50.0 cm market is YES; < 600: a 60.0 cm market is NO
  });
});

describe("static: depth.ts is pure", () => {
  it("imports nothing and reads no clock, env, files or network", () => {
    const raw = readFileSync(join(ORACLE_SRC, "depth.ts"), "utf8");
    const src = raw.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
    const specs = [
      ...src.matchAll(/(?:^|[\s;])import\s+(?!type\s)(?:[^'";]*?\sfrom\s*)?["']([^"']+)["']/g),
    ].map((m) => m[1]!);
    for (const s of specs) assert.ok(!s.startsWith("node:"), `depth.ts imports ${s}`);
    assert.doesNotMatch(src, /\bprocess\b|\bDate\.now\b|new\s+Date\s*\(\s*\)|\bfetch\s*\(/);
    assert.doesNotMatch(src, /\bMath\.random\b/);
  });
});
