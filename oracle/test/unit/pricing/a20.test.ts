// docs/pricing.md §11.14 A20 tests: default opening 50/50 at the fair line. The station step grid
// (`units: in` → inch lines floor((2N − 1)·127/10) mm, N = 1..118; any other unit → 50·k mm, k = 1..60), the fair
// line (grid line whose exact pooled-ensemble P is nearest 1/2, ties → the lowest) and its 4 fair-up lines, the
// top-level `fair` object after `lines`, the `why` order, the blocks `fair_line_off` (exact P under 2/5 or over 3/5)
// and `fair_line_under_10cm` (fair line under 100 mm), create-check (fair line at 5000 → `fair_50`, fair-up line at
// its clamped opening → `model`, anything else refused), attach (`opening_rule` and the 1-point warning) and the
// price summary text. A19 is a separate change and is not tested here. Since A25 (2026-12-04) the P behind the fair
// line, the guard and the openings is the four-model mean P (`p_mean_bps`, earlier A22 `p_det_bps`, A20 `p_ens_bps`).
//
// Pure functions this file assumes (exported from tools/opening-odds/maths.ts or derive.ts; looked up in both):
//   lineGrid(units: "in" | "cm") → { grid: "inch" | "5cm"; lines: { line_mm: number; label: string }[] }
//   fairLines(gridMm: readonly number[], at: (lineMm: number) => readonly Parts[])
//     → { fair_mm: number; fair_up_mm: number[] }
//   fairBlocks(fairMm: number, ens: readonly Parts[]) → { code: string; text: string }[]   (only the A20 blocks)
// and BLOCK_CODES (derive.ts) listing the two new codes. Everything else goes through the CLI and create-check.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dayRise } from "../../../src/depth.ts";
import { snotelHourlyCsv } from "../../../src/depth-readers.ts";
import {
  DET_MODELS,
  ENS_MODELS,
  H,
  PRICING_FIXTURES,
  alyeska,
  defaultDet,
  detSeries,
  isAscii,
  jsonText,
  lineFromFile,
  makeEnv,
  marketRecord,
  pooled,
  pricingFile,
  refAttachBlock,
  runCli,
  runPrice,
  sounkyo,
  wsMs,
  weMs,
  writeSourcesText,
  type DetModel,
  type DetSeries,
  type EnsModel,
  type EnsSeries,
  type Env,
  type Parts,
  type PricingFile,
  type Rat,
  type Scenario,
} from "../../helpers/pricing.ts";

// ---------------------------------------------------------------- the assumed pure exports

type Block = { code: string; text: string };
interface GridOut {
  grid: "inch" | "5cm";
  lines: { line_mm: number; label: string }[];
}
type LineGrid = (units: "in" | "cm") => GridOut;
type FairLines = (
  gridMm: readonly number[],
  at: (lineMm: number) => readonly Parts[],
) => { fair_mm: number; fair_up_mm: number[] };
type FairBlocks = (fairMm: number, ens: readonly Parts[]) => Block[];

/** An export of maths.ts or derive.ts; a clear failure when neither has it (the feature is missing). */
async function toolFn<T>(name: string): Promise<T> {
  const maths = (await import("../../../tools/opening-odds/maths.ts")) as Record<string, unknown>;
  const derive = (await import("../../../tools/opening-odds/derive.ts")) as Record<string, unknown>;
  const f = maths[name] ?? derive[name];
  if (typeof f !== "function")
    assert.fail(`A20: tools/opening-odds/maths.ts or derive.ts does not export ${name}()`);
  return f as T;
}
const lineGrid = async (units: "in" | "cm"): Promise<GridOut> =>
  (await toolFn<LineGrid>("lineGrid"))(units);
const fairLines = async (
  grid: readonly number[],
  at: (l: number) => readonly Parts[],
): Promise<{ fair_mm: number; fair_up_mm: number[] }> =>
  (await toolFn<FairLines>("fairLines"))(grid, at);
const fairBlocks = async (fairMm: number, ens: readonly Parts[]): Promise<Block[]> =>
  (await toolFn<FairBlocks>("fairBlocks"))(fairMm, ens);

// ---------------------------------------------------------------- reference

/** "N inches or more": floor((2N − 1)·127/10) mm, integer arithmetic. */
const inchLine = (n: number): number => Math.floor(((2 * n - 1) * 127) / 10);
const INCH_GRID: readonly number[] = Array.from({ length: 118 }, (_, i) => inchLine(i + 1));
const CM_GRID: readonly number[] = Array.from({ length: 60 }, (_, i) => 50 * (i + 1));
/** `N in (X.X cm)`, X.X = the threshold mm / 10 (A20.1: 10 in -> "10 in (24.1 cm)"). */
const inchLabel = (n: number): string => `${n.toString()} in (${(inchLine(n) / 10).toFixed(1)} cm)`;
const WHY_ORDER = ["nearest_50", "point", "requested", "fair", "fair_up"];

/** |P − 1/2| as a rational; a < b exactly. */
const dist50 = (p: Rat): Rat => {
  const d = 2n * p.num - p.den;
  return { num: d < 0n ? -d : d, den: 2n * p.den };
};
const lt = (a: Rat, b: Rat): boolean => a.num * b.den < b.num * a.den;

interface RefFair {
  grid: "inch" | "5cm";
  gridMm: readonly number[];
  fairMm: number;
  upMm: number[];
  pRawBps: number;
}
/** The fair line of a pricing file, from its own stored members, residuals and log_f. */
function refFair(p: PricingFile, units: "in" | "cm"): RefFair {
  const gridMm = units === "in" ? INCH_GRID : CM_GRID;
  let best: { i: number; d: Rat } | null = null;
  gridMm.forEach((L, i) => {
    // §11.14 A25.3: the fair line follows the four-model mean P
    const d = dist50(pooled([lineFromFile(p, L).mean]));
    if (best === null || lt(d, best.d)) best = { i, d };
  });
  const i = (best as { i: number; d: Rat } | null)!.i;
  const fairMm = gridMm[i]!;
  return {
    grid: units === "in" ? "inch" : "5cm",
    gridMm,
    fairMm,
    upMm: gridMm.slice(i + 1, i + 5),
    pRawBps: lineFromFile(p, fairMm).p_mean_bps, // §11.14 A25.3
  };
}

/** One model whose pooled P at the line is hits/pairs. */
const one = (hits: number, pairs: number): Parts[] => [{ hits, pairs }];
/** A synthetic `at` over a grid: P per line index. */
const atFrom =
  (grid: readonly number[], ps: readonly Parts[][]) =>
  (L: number): readonly Parts[] => {
    const i = grid.indexOf(L);
    assert.ok(i >= 0, `helper: ${L.toString()} not on the grid`);
    return ps[i] ?? one(0, 10);
  };

// ---------------------------------------------------------------- environment and runs

type Want = {
  sourceId: number;
  windowStart: number;
  windowEnd: number;
  thresholdMm: number;
  openingPBps: number;
  nowMs: number;
};
interface Inp {
  pricingPath: string;
  recordsDir: string;
  sourcesPath?: string;
  tablePaths?: string[];
}
type CheckResult =
  | { ok: true; block: Record<string, unknown>; pricingSha256: string }
  | { ok: false; reason: string };
const check = async (inp: Inp, want: Want): Promise<CheckResult> =>
  await (
    (await import("../../../tools/opening-odds/create-check.ts")) as {
      checkPricingForCreate: (inp: Inp, want: Want) => CheckResult | Promise<CheckResult>;
    }
  ).checkPricingForCreate(inp, want);

interface Priced {
  e: Env;
  sc: Scenario;
  name: string;
  path: string;
  text: string;
  file: PricingFile;
  out: string[];
  inp: Inp;
}
/** The tool's own pricing of a scenario (exit 0 or 3 accepted; the caller checks the decision). */
async function priced(sc: Scenario, extra: string[] = []): Promise<Priced> {
  const e = makeEnv();
  const r = await runPrice(e, sc, extra);
  assert.ok(r.code === 0 || r.code === 3, `price exit ${r.code.toString()}\n${r.all}`);
  const p = pricingFile(e);
  return {
    e,
    sc,
    name: p.name,
    path: p.path,
    text: p.text,
    file: p.json,
    out: r.out,
    inp: {
      pricingPath: p.path,
      recordsDir: e.records,
      sourcesPath: e.sources,
      tablePaths: [e.table],
    },
  };
}
const want = (g: Priced, thresholdMm: number, openingPBps: number): Want => ({
  sourceId: g.sc.source.id,
  windowStart: wsMs(g.sc) / 1000,
  windowEnd: weMs(g.sc) / 1000,
  thresholdMm,
  openingPBps,
  nowMs: Date.parse(g.file.run_at) + H,
});
const fairOf = (g: Priced): Record<string, unknown> => {
  const f = (g.file as unknown as Record<string, unknown>)["fair"];
  assert.ok(f !== null && typeof f === "object", `the pricing file has no fair object`);
  return f as Record<string, unknown>;
};
function notOk(res: CheckResult, frag: string | null, what: string): void {
  if (res.ok) assert.fail(`${what}: ok: true, want ok: false`);
  assert.ok(isAscii(res.reason) && res.reason.length <= 200, res.reason);
  if (frag !== null) assert.ok(res.reason.includes(frag), `"${frag}" not in: ${res.reason}`);
}
function isOk(res: CheckResult, what: string): Record<string, unknown> {
  if (!res.ok) assert.fail(`${what}: ok: false (${res.reason})`);
  return res.block;
}
const NOT_FAIR = "line is not the fair line or above it";
const OUTSIDE = "the model price at this line is outside 30-70%";
/** The fixture sources.yaml with entry 410's `units: in` flipped to `units: cm`; returns its path. */
function unitsCmSources(g: Priced): string {
  const text = readFileSync(join(PRICING_FIXTURES, "sources.yaml"), "utf8");
  const at = text.indexOf("  - id: 410\n");
  const next = text.indexOf("  - id:", at + 1);
  const u = text.indexOf("    units: in\n", at);
  assert.ok(at >= 0 && u > at && u < next, "helper: entry 410 has units: in");
  const flipped = `${text.slice(0, u)}    units: cm\n${text.slice(u + "    units: in\n".length)}`;
  return writeSourcesText(join(g.e.dir, "cfgcm"), flipped);
}
const notBps = (n: number): string => `the opening price is not ${n.toString()} bps at this line`;

/** Rewrites the pricing file in canonical form after an edit (so only the edit is at fault). */
function editFile(g: Priced, edit: (p: Record<string, unknown>) => void): void {
  const j = JSON.parse(g.text) as Record<string, unknown>;
  edit(j);
  writeFileSync(g.path, jsonText(j));
}
/** Market record 7 for the pricing's window at a line and opening. */
function record7(
  g: Priced,
  thresholdMm: number,
  openingBps: number,
): { path: string; text: string; record: Record<string, unknown> } {
  mkdirSync(join(g.e.records, "markets"), { recursive: true });
  const path = join(g.e.records, "markets", "7.json");
  const record = marketRecord({
    id: 7,
    ws: wsMs(g.sc),
    we: weMs(g.sc),
    thresholdMm,
    openingBps,
    writtenAt: "2026-12-01T15:00:00.000Z",
  });
  const text = jsonText(record);
  writeFileSync(path, text);
  return { path, text, record };
}
async function attach(g: Priced, sources = g.e.sources) {
  return await runCli(
    [
      "attach",
      "--market",
      "7",
      "--pricing",
      g.path,
      "--records",
      g.e.records,
      "--table",
      g.e.table,
      "--sources",
      sources,
    ],
    { nowMs: Date.parse(g.file.run_at) + 1800_000 },
  );
}
const warns = (all: string): boolean => all.split("\n").some((l) => /warn/i.test(l));
/** The lines[] entry at `mm`; a clear failure when the tool did not write it. */
function lineIn(p: PricingFile, mm: number): PricingFile["lines"][number] {
  const l = p.lines.find((x) => x.line_mm === mm);
  if (l === undefined)
    assert.fail(
      `no line ${mm.toString()} in lines[] (${p.lines.map((x) => x.line_mm).join(", ")})`,
    );
  return l;
}
/** The `fair` object of a parsed pricing file; a clear failure when it is missing. */
function fairIn(p: Record<string, unknown>): Record<string, unknown> {
  const f = p["fair"];
  if (f === null || typeof f !== "object") assert.fail("the pricing file has no fair object");
  return f as Record<string, unknown>;
}

// Fixture facts (independently computed with the helpers' reference, checked again in each test):
// §11.14 A25: the fair line, fair-up lines and openings use the four-model mean P (p_mean_bps).
// Alyeska (units in): nearest_50 130 (ensemble, information), point 190; mean P: 165 (7 in) below the fair line,
// 190 → 50.00% (fair, 8 in, also point), fair-up 215 (41.11%), 241 (37.78%), 266 (34.44%), 292 (33.33%), none clamped.
// Alyeska wet (GFS 0.75 cm/h): fair 215 (9 in) at 53.33%, point 230.
// Sounkyo (units cm): nearest_50 100, point 150 = fair (48.00%); fair-up 200 (16.00% → 3000), 250, 300, 350 clamped.
/** Alyeska with a wetter GFS (F 270): point line 230, off both grids, not fair or fair-up (fair 215 at 53.33%). */
const alyeskaWet = (): Scenario => {
  const det = defaultDet();
  det.gfs_seamless = detSeries(0.75, 1, 0);
  return alyeska({ det });
};
/** Sounkyo at 7 cm/h in every model (F 3360): the median is above 300 cm. */
const sounkyoDeep = (): Scenario => {
  const det = {} as Record<DetModel, DetSeries>;
  for (const m of DET_MODELS) det[m] = detSeries(7, 7, -3);
  const members: Record<EnsModel, number> = {
    ecmwf_ifs025: 51,
    gfs025: 31,
    icon_seamless: 40,
    gem_global: 21,
  };
  const ens = {} as Record<EnsModel, EnsSeries>;
  for (const m of ENS_MODELS) ens[m] = { members: members[m], snow: (j) => 7 + j / 256 };
  return sounkyo({ det, ens });
};

/** ECMWF and GFS at `a` cm/h, ICON and GEM at `b` cm/h, all at `t` °C (exact binary fractions). */
function detPair(a: number, b: number, t = -0.5): Record<DetModel, DetSeries> {
  return {
    ecmwf_ifs025: detSeries(a, 1, t),
    gfs_seamless: detSeries(a, 1, t),
    icon_seamless: detSeries(b, 1, t),
    gem_seamless: detSeries(b, 1, t),
  };
}
/** Alyeska, F 101.3 mm (not small), mild: fair 4 in (88 mm) at 44.44% (A25 mean P) → only fair_line_under_10cm. */
const alyeskaUnder = (): Scenario => alyeska({ det: detPair(1 / 32, 1 / 4) });
/** Smaller (F 33.8 mm): fair 38 mm at 36.67% (A25 mean P) → small, fair_line_off, fair_line_under_10cm. */
const alyeskaBoth = (): Scenario => alyeska({ det: detPair(1 / 32, 1 / 16) });
/** Sounkyo at 5.625 cm/h everywhere: fair 3000 mm with P exactly 3/5 (allowed): no block, no fair-up. */
const sounkyoTop = (): Scenario => ({ ...sounkyoDeep(), det: detPair(5.625, 5.625, -3) });

// ---------------------------------------------------------------- A20.1 grid

describe("A20.1: the station step grid lineGrid(units)", () => {
  it("units in: 118 lines floor((2N-1)*127/10) mm, 1 in -> 12, 10 in -> 241, 118 in -> 2984; labels `N in (X.X cm)`, X.X = mm / 10", async () => {
    const g = await lineGrid("in");
    assert.equal(g.lines[9]!.label, "10 in (24.1 cm)");
    assert.equal(g.lines[0]!.label, "1 in (1.2 cm)");
    assert.equal(g.lines[117]!.label, "118 in (298.4 cm)");
    assert.equal(g.grid, "inch");
    assert.equal(g.lines.length, 118);
    assert.deepEqual(
      g.lines.map((l) => l.line_mm),
      INCH_GRID,
    );
    assert.equal(g.lines[0]!.line_mm, 12);
    assert.equal(g.lines[9]!.line_mm, 241);
    assert.equal(g.lines[117]!.line_mm, 2984);
    g.lines.forEach((l, i) => {
      assert.equal(l.label, inchLabel(i + 1));
    });
  });
  it("the integer inch form equals the float form floor((N - 0.5) * 25.4) for N = 1..118; never a whole-inch value", async () => {
    const g = await lineGrid("in");
    for (let n = 1; n <= 118; n++) {
      assert.equal(g.lines[n - 1]!.line_mm, Math.floor((n - 0.5) * 25.4), `N ${n.toString()}`);
      assert.equal(inchLine(n), Math.floor((n - 0.5) * 25.4), `reference, N ${n.toString()}`);
    }
  });
  it("units cm: 60 lines 50..3000 mm in 50 mm steps, labels `K cm`", async () => {
    const g = await lineGrid("cm");
    assert.equal(g.grid, "5cm");
    assert.deepEqual(
      g.lines.map((l) => l.line_mm),
      CM_GRID,
    );
    g.lines.forEach((l, i) => {
      assert.equal(l.label, `${(5 * (i + 1)).toString()} cm`);
    });
  });
  it("the grid follows units, not network: price uses the inch grid for Alyeska (in) and the cm grid for Sounkyo (cm)", async () => {
    // an `in` source on a network other than SNOTEL is refused by price (A10 network/units not supported),
    // so the units rule is pinned on the pure lineGrid above and by the grid kind each fixture source gets
    const a = await priced(alyeska());
    assert.equal(fairOf(a)["grid"], "inch");
    assert.ok(INCH_GRID.includes(fairOf(a)["line_mm"] as number));
    const s = await priced(sounkyo());
    assert.equal(fairOf(s)["grid"], "5cm");
    assert.ok(CM_GRID.includes(fairOf(s)["line_mm"] as number));
  });
  it("N-inch totals from k one- and two-inch days (k = 1..4), read by the oracle's SNOTEL reader and dayRise, are >= the N line; N-1 inch totals are below it", async () => {
    const g = await lineGrid("in");
    const lineOf = (n: number): number => g.lines[n - 1]!.line_mm;
    const day0 = Date.UTC(2026, 0, 1, 17); // 08:00 AKST (Etc/GMT+9)
    const row = (ms: number, inches: number): string => {
      const local = new Date(ms - 9 * H).toISOString();
      return `${local.slice(0, 10)} ${local.slice(11, 16)},${inches.toString()}`;
    };
    /** The settled total (mm) of a depth series in whole inches, one anchor per day. */
    const total = (depths: number[], floorMm: number): number => {
      const csv = ["Date,Snow Depth (in)", ...depths.map((d, i) => row(day0 + i * 24 * H, d))].join(
        "\n",
      );
      const mm = snotelHourlyCsv(csv, "Etc/GMT+9").readings.map((r) => r.mm);
      assert.equal(mm.length, depths.length);
      let sum = 0;
      for (let i = 1; i < mm.length; i++) sum += dayRise(mm[i - 1]!, mm[i]!, floorMm) ?? Number.NaN;
      return sum;
    };
    let checked = 0;
    for (let k = 1; k <= 4; k++)
      for (let mask = 0; mask < 1 << k; mask++) {
        const steps = Array.from({ length: k }, (_, i) => ((mask >> i) & 1) + 1);
        const n = steps.reduce((a, b) => a + b, 0);
        for (const start of [0, 1, 7, 33, 59, 100])
          for (const floorMm of [10, 20]) {
            const depths = [start];
            for (const s of steps) depths.push(depths[depths.length - 1]! + s);
            const t = total(depths, floorMm);
            assert.ok(
              t >= lineOf(n),
              `${n.toString()} in from ${JSON.stringify(depths)}: ${t.toString()} mm < line ${lineOf(n).toString()}`,
            );
            if (n + 1 <= 118)
              assert.ok(
                t < lineOf(n + 1),
                `${n.toString()} in (${t.toString()} mm) reaches the ${(n + 1).toString()} in line ${lineOf(n + 1).toString()}`,
              );
            checked++;
          }
      }
    assert.ok(checked > 300);
  });
});

// ---------------------------------------------------------------- A20.2 fair line (pure)

describe("A20.2: fairLines picks the grid line nearest P = 1/2 and the next 4", () => {
  it("nearest 1/2 by exact rationals (both candidates round to 5000 bps; the higher one is nearer)", async () => {
    const grid = [100, 200, 300, 400];
    // 200: 0.49996 (|d| 0.00004); 300: 0.50003 (|d| 0.00003)
    const r = await fairLines(
      grid,
      atFrom(grid, [one(70_000, 100_000), one(12_499, 25_000), one(50_003, 100_000), one(1, 10)]),
    );
    assert.equal(r.fair_mm, 300);
    assert.deepEqual(r.fair_up_mm, [400]);
  });
  it("equal-weight pooling per model (not summed hits)", async () => {
    const grid = [100, 200];
    // 100: (1/2 + 0/10)/2 = 1/4; 200: (0/2 + 3/10)/2 = 3/20 → 100 is nearer (summed hits would pick 200)
    const r = await fairLines(
      grid,
      atFrom(grid, [
        [
          { hits: 1, pairs: 2 },
          { hits: 0, pairs: 10 },
        ],
        [
          { hits: 0, pairs: 2 },
          { hits: 3, pairs: 10 },
        ],
      ]),
    );
    assert.equal(r.fair_mm, 100);
  });
  it("a tie of equal distance (P 3/5 and 2/5) → the lower line", async () => {
    const grid = [50, 100, 150, 200];
    const r = await fairLines(grid, atFrom(grid, [one(9, 10), one(6, 10), one(4, 10), one(1, 10)]));
    assert.equal(r.fair_mm, 100);
    assert.deepEqual(r.fair_up_mm, [150, 200]);
  });
  it("a flat run of equal P → the lowest line of the run", async () => {
    const grid = [50, 100, 150, 200, 250];
    const r = await fairLines(
      grid,
      atFrom(grid, [one(9, 10), one(11, 20), one(22, 40), one(55, 100), one(1, 10)]),
    );
    assert.equal(r.fair_mm, 100);
    assert.deepEqual(r.fair_up_mm, [150, 200, 250]);
  });
  it("fair-up = the next 4 grid lines; fewer at the top; none at the last line", async () => {
    const grid = CM_GRID;
    const ps = (fairIdx: number): Parts[][] =>
      grid.map((_, i) => (i < fairIdx ? one(9, 10) : i === fairIdx ? one(1, 2) : one(1, 10)));
    const mid = await fairLines(grid, atFrom(grid, ps(10)));
    assert.equal(mid.fair_mm, 550);
    assert.deepEqual(mid.fair_up_mm, [600, 650, 700, 750]);
    const near = await fairLines(grid, atFrom(grid, ps(57)));
    assert.equal(near.fair_mm, 2900);
    assert.deepEqual(near.fair_up_mm, [2950, 3000]);
    const last = await fairLines(grid, atFrom(grid, ps(59)));
    assert.equal(last.fair_mm, 3000);
    assert.deepEqual(last.fair_up_mm, []);
  });
  it("on the inch grid: a flat P above 1/2 → the lowest line (12); P falling but above 1/2 everywhere → the last line (2984), no fair-up", async () => {
    const r = await fairLines(
      INCH_GRID,
      atFrom(
        INCH_GRID,
        INCH_GRID.map(() => one(95, 100)),
      ),
    );
    // all equal: the lowest line wins the tie
    assert.equal(r.fair_mm, 12);
    const rising = await fairLines(
      INCH_GRID,
      atFrom(
        INCH_GRID,
        INCH_GRID.map((_, i) => one(1000 - i, 1000)),
      ),
    );
    assert.equal(rising.fair_mm, 2984);
    assert.deepEqual(rising.fair_up_mm, []);
  });
});

// ---------------------------------------------------------------- A20.3 blocks (pure)

/** Four models whose pooled P is (1/4)·Σ h/p (pairs not decimal-friendly: 153, 93, 45, 6015). */
const four = (h: [number, number, number, number]): Parts[] => [
  { hits: h[0], pairs: 153 },
  { hits: h[1], pairs: 93 },
  { hits: h[2], pairs: 45 },
  { hits: h[3], pairs: 6015 },
];
const codes = (bs: Block[]): string[] => bs.map((b) => b.code);
const assertTexts = (bs: Block[]): void => {
  for (const b of bs)
    assert.ok(isAscii(b.text) && b.text.length <= 200 && b.text.length > 0, b.text);
};

describe("A20.3: fair_line_off and fair_line_under_10cm", () => {
  it("fair_line_off at 39.99% and 60.01%; none at 40.00% and 60.00% (line 139)", async () => {
    const cases: [number, boolean][] = [
      [3999, true],
      [4000, false],
      [5000, false],
      [6000, false],
      [6001, true],
    ];
    for (const [h, off] of cases) {
      const bs = await fairBlocks(139, [
        { hits: h, pairs: 10_000 },
        { hits: h, pairs: 10_000 },
        { hits: h, pairs: 10_000 },
        { hits: h, pairs: 10_000 },
      ]);
      assertTexts(bs);
      assert.deepEqual(codes(bs), off ? ["fair_line_off"] : [], `P ${h.toString()}/10000`);
    }
  });
  it("exactly 2/5 and 3/5 with odd member counts pass; one hit less / more (still 4000 / 6000 bps) is off", async () => {
    // 1/3 + 1/3 + 7/15 + 7/15 = 8/5 → P = 2/5; 2/3 + 2/3 + 8/15 + 8/15 = 12/5 → P = 3/5
    assert.deepEqual(codes(await fairBlocks(139, four([51, 31, 21, 2807]))), []);
    assert.deepEqual(codes(await fairBlocks(139, four([102, 62, 24, 3208]))), []);
    // P = 2/5 − 1/24060 (bps 3999.59 → 4000) and 3/5 + 1/24060 (→ 6000): exact P decides
    const below = four([51, 31, 21, 2806]);
    const above = four([102, 62, 24, 3209]);
    const pr = (ps: Parts[]): number => {
      const p = pooled(ps);
      return Number((20_000n * p.num + p.den) / (2n * p.den));
    };
    assert.equal(pr(below), 4000, "helper: rounds to 4000 bps");
    assert.equal(pr(above), 6000, "helper: rounds to 6000 bps");
    assert.deepEqual(codes(await fairBlocks(139, below)), ["fair_line_off"]);
    assert.deepEqual(codes(await fairBlocks(139, above)), ["fair_line_off"]);
  });
  it("fair_line_under_10cm for 3 in (63 mm) and 4 in (88 mm); none for 5 in (114 mm) or 10 cm (100 mm)", async () => {
    const half = one(1, 2);
    for (const mm of [12, 38, 63, 88, 50, 99]) {
      const bs = await fairBlocks(mm, half);
      assertTexts(bs);
      assert.deepEqual(codes(bs), ["fair_line_under_10cm"], `${mm.toString()} mm`);
    }
    for (const mm of [100, 114, 139, 150])
      assert.deepEqual(codes(await fairBlocks(mm, half)), [], `${mm.toString()} mm`);
  });
  it("both at once, in the order fair_line_off, fair_line_under_10cm", async () => {
    const bs = await fairBlocks(63, one(9, 10));
    assertTexts(bs);
    assert.deepEqual(codes(bs), ["fair_line_off", "fair_line_under_10cm"]);
  });
  it("BLOCK_CODES (A11.3 known codes) includes both new codes", async () => {
    const d = (await import("../../../tools/opening-odds/derive.ts")) as {
      BLOCK_CODES: readonly string[];
    };
    assert.ok(d.BLOCK_CODES.includes("fair_line_off"), JSON.stringify(d.BLOCK_CODES));
    assert.ok(d.BLOCK_CODES.includes("fair_line_under_10cm"), JSON.stringify(d.BLOCK_CODES));
  });
});

// ---------------------------------------------------------------- A20.2 price: fair, lines, why

/** Every why list is in WHY_ORDER order without repeats. */
function assertWhyOrder(p: PricingFile): void {
  for (const l of p.lines) {
    const idx = l.why.map((w) => WHY_ORDER.indexOf(w));
    assert.ok(
      idx.every((x) => x >= 0),
      `unknown why at ${l.line_mm.toString()}: ${JSON.stringify(l.why)}`,
    );
    for (let k = 1; k < idx.length; k++)
      assert.ok(
        idx[k]! > idx[k - 1]!,
        `why order at ${l.line_mm.toString()}: ${JSON.stringify(l.why)}`,
      );
  }
}
/** lines[] = the union of nearest_50, point, requested, fair and fair-up, one entry each, numbers recomputed. */
function assertLines(p: PricingFile, f: RefFair, requested: number[]): void {
  const n50 = p.line_scan[0]!.nearest_50_mm;
  const point = p.lines.find((l) => l.why.includes("point"))?.line_mm;
  assert.ok(point !== undefined, "a point line");
  const all = [...new Set([n50, point, ...requested, f.fairMm, ...f.upMm])].sort((a, b) => a - b);
  assert.deepEqual(
    p.lines.map((l) => l.line_mm),
    all,
    "one entry per line, ascending",
  );
  for (const l of p.lines) {
    const why: string[] = [];
    if (l.line_mm === n50) why.push("nearest_50");
    if (l.line_mm === point) why.push("point");
    if (requested.includes(l.line_mm)) why.push("requested");
    if (l.line_mm === f.fairMm) why.push("fair");
    if (f.upMm.includes(l.line_mm)) why.push("fair_up");
    assert.deepEqual(l.why, why, `why at ${l.line_mm.toString()}`);
    assert.deepEqual(
      l,
      { line_mm: l.line_mm, why: l.why, ...lineFromFile(p, l.line_mm) },
      `numbers at ${l.line_mm.toString()}`,
    );
  }
  assertWhyOrder(p);
}

describe("A20.2: price writes the fair and fair-up lines and the fair object", () => {
  it("Alyeska (in): fair = the inch line nearest 1/2 (190 mm, 8 in), fair-up 215..292; `fair` after `lines`", async () => {
    const g = await priced(alyeska());
    const f = refFair(g.file, "in");
    assert.equal(f.fairMm, 190, "fixture: fair line");
    assert.deepEqual(f.upMm, [215, 241, 266, 292], "fixture: fair-up lines");
    const fair = fairOf(g);
    assert.deepEqual(Object.keys(fair), ["line_mm", "label", "grid", "p_raw_bps"]);
    assert.equal(fair["line_mm"], 190);
    assert.equal(fair["label"], "8 in (19.0 cm)");
    assert.equal(fair["grid"], "inch");
    assert.equal(fair["p_raw_bps"], f.pRawBps);
    assert.equal(fair["p_raw_bps"], 5000, "fixture: mean P at 190 mm (45/90)");
    // A20.4: every line keeps its model numbers (the stored opening is the model's, here 5000 by the fixture)
    assert.equal(lineIn(g.file, 190).opening_bps, 5000);
    assert.equal(lineIn(g.file, 190).opening_raw_bps, 5000);
    assert.equal(lineIn(g.file, 215).opening_bps, 4111);
    const keys = Object.keys(g.file);
    assert.equal(keys.indexOf("fair"), keys.indexOf("lines") + 1, JSON.stringify(keys));
    assert.equal(
      keys.indexOf("model_spread"),
      keys.indexOf("fair") + 1,
      "A22.3: model_spread after fair",
    );
    assertLines(g.file, f, []);
    // point 190 is also the fair line: one entry, why [point, fair]
    assert.deepEqual(lineIn(g.file, 190).why, ["point", "fair"]);
    assert.equal(g.file.decision, "open");
    assert.deepEqual(g.file.blocks, []);
  });
  it("Alyeska with --line-cm 20 and 14: requested lines join too, in why order", async () => {
    const g = await priced(alyeska(), ["--line-cm", "20", "--line-cm", "14"]);
    assertLines(g.file, refFair(g.file, "in"), [200, 140]);
  });
  it("Sounkyo (cm): point = fair = 150 mm is one entry [point, fair]; nearest_50 100 apart; OPEN", async () => {
    const g = await priced(sounkyo());
    const f = refFair(g.file, "cm");
    assert.equal(f.fairMm, 150, "fixture: fair line");
    const fair = fairOf(g);
    assert.deepEqual(fair, { line_mm: 150, label: "15 cm", grid: "5cm", p_raw_bps: f.pRawBps });
    assertLines(g.file, f, []);
    assert.deepEqual(lineIn(g.file, 100).why, ["nearest_50"]);
    assert.deepEqual(lineIn(g.file, 150).why, ["point", "fair"]);
    assert.equal(g.file.decision, "open");
  });
  it("Sounkyo with --line-cm 10 and 25: [nearest_50, requested] at 100, [requested, fair_up] at 250", async () => {
    const g = await priced(sounkyo(), ["--line-cm", "25", "--line-cm", "10"]);
    assertLines(g.file, refFair(g.file, "cm"), [250, 100]);
    assert.deepEqual(lineIn(g.file, 100).why, ["nearest_50", "requested"]);
    assert.deepEqual(lineIn(g.file, 250).why, ["requested", "fair_up"]);
  });
  it("a median above 300 cm: fair = 3000 mm, no fair-up lines, fair_line_off, DO NOT OPEN (exit 3)", async () => {
    const e = makeEnv();
    const sc = sounkyoDeep();
    const r = await runPrice(e, sc);
    assert.equal(r.code, 3, r.all);
    const p = pricingFile(e).json;
    const fair = (p as unknown as Record<string, unknown>)["fair"] as Record<string, unknown>;
    assert.equal(fair["line_mm"], 3000);
    assert.equal(fair["grid"], "5cm");
    assert.ok((fair["p_raw_bps"] as number) > 6000, String(fair["p_raw_bps"]));
    assert.ok(
      !p.lines.some((l) => l.why.includes("fair_up")),
      JSON.stringify(p.lines.map((l) => l.why)),
    );
    assert.deepEqual(
      p.blocks.map((b) => b.code),
      ["fair_line_off"],
    );
    assert.equal(p.decision, "do_not_open");
    assert.ok(
      r.out[0]!.startsWith("DO NOT OPEN: ") && r.out[0]!.includes("fair_line_off"),
      r.out[0],
    );
  });
});

describe("A20.3 end to end: the fair-line blocks from price", () => {
  it("small deterministic totals (F 101.3 mm): fair 88 mm at 44.44% → only fair_line_under_10cm, DO NOT OPEN", async () => {
    const e = makeEnv();
    const r = await runPrice(e, alyeskaUnder());
    assert.equal(r.code, 3, r.all);
    const p = pricingFile(e).json;
    assert.equal(fairIn(p as unknown as Record<string, unknown>)["line_mm"], 88);
    assert.equal(fairIn(p as unknown as Record<string, unknown>)["p_raw_bps"], 4444);
    assert.deepEqual(
      p.blocks.map((b) => b.code),
      ["fair_line_under_10cm"],
    );
    for (const b of p.blocks) assert.ok(isAscii(b.text) && b.text.length <= 200, b.text);
    assert.equal(p.decision, "do_not_open");
    assert.ok(r.out[0]!.startsWith("DO NOT OPEN: ") && r.out[0]!.includes("fair_line_under_10cm"));
  });
  it("smaller deterministic totals (F 33.8 mm): fair 38 mm at 36.67% → small, fair_line_off, fair_line_under_10cm", async () => {
    const e = makeEnv();
    const r = await runPrice(e, alyeskaBoth());
    assert.equal(r.code, 3, r.all);
    const p = pricingFile(e).json;
    assert.equal(fairIn(p as unknown as Record<string, unknown>)["line_mm"], 38);
    assert.equal(fairIn(p as unknown as Record<string, unknown>)["p_raw_bps"], 3667);
    assert.deepEqual(
      p.blocks.map((b) => b.code),
      ["small", "fair_line_off", "fair_line_under_10cm"],
    );
    assert.equal(p.decision, "do_not_open");
  });
  it("a median above the grid with P at 3000 mm exactly 3/5: fair = 3000, no fair-up, no block, OPEN", async () => {
    const e = makeEnv();
    const r = await runPrice(e, sounkyoTop());
    assert.equal(r.code, 0, r.all);
    const p = pricingFile(e).json;
    const fair = fairIn(p as unknown as Record<string, unknown>);
    assert.equal(fair["line_mm"], 3000);
    assert.equal(fair["p_raw_bps"], 6000);
    assert.ok(!p.lines.some((l) => l.why.includes("fair_up")));
    assert.deepEqual(p.blocks, []);
    assert.equal(p.decision, "open");
  });
});

// ---------------------------------------------------------------- A20.7 summary text

describe("A20.7: the price summary", () => {
  it("Fair line first with --threshold-mm <fair> --opening-p-bps 5000, then Bigger dump lines with each fair-up line", async () => {
    const g = await priced(alyeska());
    const fair = fairOf(g);
    const mm = fair["line_mm"] as number;
    const label = fair["label"] as string;
    const head = `Fair line: ${label} (${mm.toString()} mm): model `;
    const fi = g.out.findIndex((l) => l.startsWith(head));
    assert.ok(fi >= 0, `no "${head}..." line:\n${g.out.join("\n")}`);
    const fl = g.out[fi]!;
    assert.ok(fl.endsWith("% -> open at 50%"), fl);
    const pText = fl.slice(head.length, fl.length - "% -> open at 50%".length);
    assert.match(pText, /^\d{1,3}(\.\d{1,2})?$/, fl);
    assert.ok(Math.abs(Number(pText) - (fair["p_raw_bps"] as number) / 100) <= 0.5, fl);
    const inputs = `--threshold-mm ${mm.toString()} --opening-p-bps 5000`;
    const ii = g.out.findIndex((l) => l.includes(inputs));
    assert.ok(
      ii >= fi,
      `the fair-line inputs "${inputs}" after the Fair line line:\n${g.out.join("\n")}`,
    );
    const bi = g.out.findIndex((l) => l.startsWith("Bigger dump lines:"));
    assert.ok(bi > ii, `"Bigger dump lines:" after the fair line inputs:\n${g.out.join("\n")}`);
    const ups = g.file.lines.filter((l) => l.why.includes("fair_up"));
    assert.equal(ups.length, 4);
    assert.deepEqual(
      ups.map((u) => u.clamped),
      [false, false, false, false],
      "fixture: no fair-up line is clamped (A25: mean P)",
    );
    for (const u of ups) {
      const n = INCH_GRID.indexOf(u.line_mm) + 1;
      if (u.clamped) {
        // review follow-up: a clamped fair-up line is listed as not openable, without inputs
        const k = g.out.findIndex(
          (l, i) =>
            i > bi && l.includes(inchLabel(n)) && l.includes("(not openable: outside 30-70%)"),
        );
        assert.ok(
          k > bi,
          `no "${inchLabel(n)} ... (not openable: outside 30-70%)":\n${g.out.join("\n")}`,
        );
        assert.ok(
          !g.out.some((l) => l.includes(`--threshold-mm ${u.line_mm.toString()} `)),
          `inputs printed for clamped ${u.line_mm.toString()}`,
        );
        continue;
      }
      const inp = `--threshold-mm ${u.line_mm.toString()} --opening-p-bps ${u.opening_bps.toString()}`;
      const k = g.out.findIndex((l, i) => i > bi && l.includes(inp));
      assert.ok(k > bi, `no "${inp}" after Bigger dump lines:\n${g.out.join("\n")}`);
      // the label and model % are printed for the line (on the inputs line or the line before it)
      const near = `${g.out[k - 1] ?? ""}\n${g.out[k]!}`;
      assert.ok(near.includes(inchLabel(n)), `label ${inchLabel(n)} near:\n${near}`);
    }
  });
  it("Sounkyo: every fair-up line is clamped → each listed as not openable, without inputs", async () => {
    const g = await priced(sounkyo());
    const bi = g.out.findIndex((l) => l.startsWith("Bigger dump lines:"));
    assert.ok(bi >= 0, g.out.join("\n"));
    const ups = g.file.lines.filter((l) => l.why.includes("fair_up"));
    assert.deepEqual(
      ups.map((u) => [u.line_mm, u.clamped]),
      [
        [200, true],
        [250, true],
        [300, true],
        [350, true],
      ],
      "fixture",
    );
    for (const u of ups) {
      const label = `${(u.line_mm / 10).toString()} cm`;
      assert.ok(
        g.out.some(
          (l, i) => i > bi && l.includes(label) && l.includes("(not openable: outside 30-70%)"),
        ),
        `no "${label} ... (not openable: outside 30-70%)":\n${g.out.join("\n")}`,
      );
      assert.ok(!g.out.some((l) => l.includes(`--threshold-mm ${u.line_mm.toString()} `)));
    }
  });
  it("no fair-up lines (median above the grid, OPEN): Fair line with its inputs, no `Bigger dump lines:`", async () => {
    const g = await priced(sounkyoTop());
    assert.equal(g.file.decision, "open");
    const fl = g.out.find((l) => l.startsWith("Fair line: 300 cm (3000 mm): model "));
    assert.ok(fl?.endsWith("% -> open at 50%"), g.out.join("\n"));
    assert.ok(g.out.some((l) => l.includes("--threshold-mm 3000 --opening-p-bps 5000")));
    assert.ok(!g.out.some((l) => l.startsWith("Bigger dump lines:")), g.out.join("\n"));
  });
  for (const [what, sc, label, mm] of [
    ["fair_line_under_10cm (Alyeska, small deterministic totals)", alyeskaUnder, inchLabel(4), 88],
    ["fair_line_off (median above the grid)", sounkyoDeep, "300 cm", 3000],
  ] as const)
    it(`a DO NOT OPEN run (${what}): Fair line ... (not opened: blocked), no create-market inputs`, async () => {
      const g = await priced(sc());
      assert.equal(g.file.decision, "do_not_open");
      const head = `Fair line: ${label} (${mm.toString()} mm): model `;
      const fl = g.out.find((l) => l.startsWith(head));
      assert.ok(fl !== undefined, `no "${head}..." line:\n${g.out.join("\n")}`);
      assert.ok(fl.endsWith("% (not opened: blocked)"), fl);
      assert.ok(!fl.includes("open at 50%"), fl);
      assert.ok(
        !g.out.some((l) => l.includes("--threshold-mm") || l.includes("--opening-p-bps")),
        `create-market inputs printed in a blocked run:\n${g.out.join("\n")}`,
      );
    });
});

// ---------------------------------------------------------------- A20.5 create-check

describe("A20.5: create-check accepts only the fair line at 5000 or a non-clamped fair-up line at its opening", () => {
  it("the fair line at 5000 passes: opening_rule fair_50 (no --line-cm needed)", async () => {
    const g = await priced(alyeska());
    const b = isOk(await check(g.inp, want(g, 190, 5000)), "fair at 5000");
    assert.equal(b["opening_rule"], "fair_50");
    assert.equal(b["line_mm"], 190);
    assert.equal(b["opening_p_bps"], 5000);
  });
  it("the fair line at its model % (Alyeska wet: 215 at 5333) is refused: the opening price is not 5000 bps", async () => {
    // A25: Alyeska's own fair line has a mean P of exactly 5000, so the model-% case uses the wet fixture
    const w = await priced(alyeskaWet());
    assert.deepEqual([w.file.fair.line_mm, w.file.fair.p_raw_bps], [215, 5333], "fixture");
    notOk(await check(w.inp, want(w, 215, 5333)), notBps(5000), "fair at model %");
    isOk(await check(w.inp, want(w, 215, 5000)), "control: wet fair at 5000");
    const g = await priced(alyeska());
    notOk(await check(g.inp, want(g, 190, 4999)), notBps(5000), "fair at 4999");
  });
  it("a non-clamped fair-up line at its opening passes (model): 215 at 4111, 241 at 3778", async () => {
    const g = await priced(alyeska());
    assert.equal(lineIn(g.file, 215).opening_bps, 4111, "fixture");
    assert.equal(lineIn(g.file, 215).clamped, false, "fixture");
    const b = isOk(await check(g.inp, want(g, 215, 4111)), "fair-up 215");
    assert.equal(b["opening_rule"], "model");
    assert.equal(b["line_mm"], 215);
    assert.equal(b["opening_p_bps"], 4111);
    const c = isOk(await check(g.inp, want(g, 241, 3778)), "fair-up 241");
    assert.equal(c["opening_rule"], "model");
  });
  it("a clamped fair-up line cannot open (Sounkyo): 200 at its clamped 3000, its raw 1600 or 5000, and 250 at 3000 → the model price at this line is outside 30-70%", async () => {
    const g = await priced(sounkyo());
    const l = lineIn(g.file, 200);
    assert.deepEqual([l.opening_raw_bps, l.opening_bps, l.clamped], [1600, 3000, true], "fixture");
    assert.equal(lineIn(g.file, 250).clamped, true, "fixture");
    for (const o of [3000, 1600, 5000])
      notOk(await check(g.inp, want(g, 200, o)), OUTSIDE, `200 at ${o.toString()}`);
    notOk(await check(g.inp, want(g, 250, 3000)), OUTSIDE, "250 at 3000");
  });
  it("a fair-up line at 5000 or at its opening ±1 is refused: the opening price is not <its opening> bps", async () => {
    const g = await priced(alyeska());
    for (const o of [5000, 4110, 4112])
      notOk(await check(g.inp, want(g, 215, o)), notBps(4111), `fair-up 215 at ${o.toString()}`);
  });
  it("the fair line at 5001 or 4999 is refused: the opening price is not 5000 bps", async () => {
    const g = await priced(alyeska());
    for (const o of [5001, 4999])
      notOk(await check(g.inp, want(g, 190, o)), notBps(5000), `fair at ${o.toString()}`);
  });
  it("the same file checked against a sources.yaml whose entry 410 says units: cm is refused (create-check and attach)", async () => {
    const g = await priced(alyeska());
    const cm = unitsCmSources(g);
    notOk(await check({ ...g.inp, sourcesPath: cm }, want(g, 190, 5000)), null, "units cm");
    const rec = record7(g, 190, 5000);
    const r = await attach(g, cm);
    assert.equal(r.code, 2, r.all);
    assert.equal(readFileSync(rec.path, "utf8"), rec.text);
  });
  it("the nearest_50 line (130) that is not fair or fair-up is refused", async () => {
    const g = await priced(alyeska());
    const l = lineIn(g.file, 130);
    assert.deepEqual(l.why, ["nearest_50"], "fixture");
    notOk(await check(g.inp, want(g, 130, l.opening_bps)), NOT_FAIR, "nearest_50");
    notOk(await check(g.inp, want(g, 130, 5000)), NOT_FAIR, "nearest_50 at 5000");
  });
  it("a point line (230) that is not fair or fair-up is refused", async () => {
    const g = await priced(alyeskaWet());
    const l = lineIn(g.file, 230);
    assert.deepEqual(l.why, ["point"], "fixture");
    notOk(await check(g.inp, want(g, 230, l.opening_bps)), NOT_FAIR, "point");
  });
  it("a requested line (200) that is not fair or fair-up is refused", async () => {
    const g = await priced(alyeska(), ["--line-cm", "20"]);
    const l = lineIn(g.file, 200);
    assert.deepEqual(l.why, ["requested"], "fixture");
    notOk(await check(g.inp, want(g, 200, l.opening_bps)), NOT_FAIR, "requested");
    notOk(await check(g.inp, want(g, 200, 5000)), NOT_FAIR, "requested at 5000");
  });
  it("a grid line below the fair line (165, 7 in) and the 5th line above it (317) are refused", async () => {
    const g = await priced(alyeska());
    notOk(await check(g.inp, want(g, 165, 5000)), NOT_FAIR, "below at 5000");
    notOk(
      await check(g.inp, want(g, 165, lineFromFile(g.file, 165).opening_bps)),
      NOT_FAIR,
      "below at model",
    );
    notOk(
      await check(g.inp, want(g, 317, lineFromFile(g.file, 317).opening_bps)),
      NOT_FAIR,
      "5th above",
    );
  });
  it("Sounkyo: the fair line 150 mm at 5000 passes (fair_50)", async () => {
    const g = await priced(sounkyo());
    const b = isOk(await check(g.inp, want(g, 150, 5000)), "sounkyo fair");
    assert.equal(b["opening_rule"], "fair_50");
  });
});

// ---------------------------------------------------------------- A20.6 attach

describe("A20.6: attach opening_rule and the 1-point warning", () => {
  async function attached(
    g: Priced,
    thresholdMm: number,
    openingBps: number,
  ): Promise<{ block: Record<string, unknown>; warned: boolean; record: Record<string, unknown> }> {
    const rec = record7(g, thresholdMm, openingBps);
    const r = await attach(g);
    assert.equal(r.code, 0, r.all);
    const block = (
      JSON.parse(readFileSync(rec.path, "utf8")) as { pricing: Record<string, unknown> }
    ).pricing;
    assert.deepEqual(
      block,
      refAttachBlock(
        g.file,
        g.text,
        `pricing/${g.name}`,
        rec.record,
        block["attached_at"] as string,
      ),
      "the block is the reference attach block (with opening_rule)",
    );
    return { block, warned: warns(r.all), record: rec.record };
  }
  it("fair line at 5000: fair_50, no warning; at 5100 none; at 5101, 4899 and the model 5333 (wet): a warning", async () => {
    const a = await attached(await priced(alyeska()), 190, 5000);
    assert.equal(a.block["opening_rule"], "fair_50");
    assert.equal(a.warned, false);
    assert.equal((await attached(await priced(alyeska()), 190, 5100)).warned, false);
    for (const o of [5101, 4899]) {
      const x = await attached(await priced(alyeska()), 190, o);
      assert.equal(x.block["opening_rule"], "fair_50");
      assert.equal(x.warned, true, `opening ${o.toString()} at the fair line`);
    }
    // A25: Alyeska's fair line has a mean P of exactly 5000; the wet fixture's fair line 215 has 5333
    const w = await attached(await priced(alyeskaWet()), 215, 5333);
    assert.equal(w.block["opening_rule"], "fair_50");
    assert.equal(w.warned, true, "the model 5333 at the fair line");
  });
  it("fair-up line 215 at its opening 4111: model, no warning; at 4212 and 5000: a warning", async () => {
    const a = await attached(await priced(alyeska()), 215, 4111);
    assert.equal(a.block["opening_rule"], "model");
    assert.equal(a.warned, false);
    for (const o of [4212, 5000]) {
      const x = await attached(await priced(alyeska()), 215, o);
      assert.equal(x.block["opening_rule"], "model");
      assert.equal(x.warned, true, `opening ${o.toString()} at fair-up`);
    }
  });
  it("any other line (old market): other; the warning compares with that line's opening_bps", async () => {
    for (const mm of [130, 200, 139]) {
      const probe = await priced(alyeska(), ["--line-cm", "20"]);
      const open = lineFromFile(probe.file, mm).opening_bps;
      const a = await attached(probe, mm, open);
      assert.equal(a.block["opening_rule"], "other", `line ${mm.toString()}`);
      assert.equal(a.warned, false, `line ${mm.toString()} at its opening`);
      const far = await attached(await priced(alyeska(), ["--line-cm", "20"]), mm, open + 101);
      assert.equal(far.block["opening_rule"], "other");
      assert.equal(far.warned, true, `line ${mm.toString()} at its opening + 101`);
    }
  });
});

// ---------------------------------------------------------------- A20.2 schema / re-derivation

describe("A20.2: attach and create-check re-derive the fair object and tags", () => {
  const bad: [string, (p: Record<string, unknown>) => void][] = [
    ["fair missing", (p) => delete p["fair"]],
    [
      "two lines tagged fair (215 relabelled fair)",
      (p) => {
        const l = lineIn(p as unknown as PricingFile, 215);
        l.why = ["fair"];
      },
    ],
    ["fair.line_mm 215, not the line tagged fair", (p) => (fairIn(p)["line_mm"] = 215)],
    [
      "fair moved to the next grid line (fair.line_mm and the tags 190 <-> 215)",
      (p) => {
        fairIn(p)["line_mm"] = 215;
        fairIn(p)["label"] = "9 in (21.5 cm)";
        fairIn(p)["p_raw_bps"] = lineIn(p as unknown as PricingFile, 215).p_mean_bps;
        lineIn(p as unknown as PricingFile, 190).why = ["point", "fair_up"];
        lineIn(p as unknown as PricingFile, 215).why = ["fair"];
      },
    ],
    [
      "a fair_up line retagged fair (215), 190 kept as fair",
      (p) => {
        lineIn(p as unknown as PricingFile, 215).why = ["fair"];
      },
    ],
    [
      "fair.p_raw_bps off by one",
      (p) => {
        const f = fairIn(p) as Record<string, number>;
        f["p_raw_bps"] = f["p_raw_bps"]! + 1;
      },
    ],
    ["fair.grid 5cm", (p) => (fairIn(p)["grid"] = "5cm")],
    ["fair.label 7 in", (p) => (fairIn(p)["label"] = "7 in (17.8 cm)")],
    ["fair with an extra key", (p) => (fairIn(p)["x"] = 1)],
    [
      "the fair tag dropped from line 190",
      (p) => {
        const l = lineIn(p as unknown as PricingFile, 190);
        assert.ok(
          l.why.includes("fair"),
          `precondition: 190 is the fair line ${JSON.stringify(l.why)}`,
        );
        l.why = l.why.filter((w) => w !== "fair");
      },
    ],
    [
      "a fair_up line dropped (241)",
      (p) => {
        p["lines"] = (p["lines"] as { line_mm: number }[]).filter((x) => x.line_mm !== 241);
      },
    ],
  ];
  for (const [what, edit] of bad) {
    it(`attach refuses a file with ${what}; record untouched`, async () => {
      const g = await priced(alyeska());
      fairOf(g); // precondition: the tool wrote a fair object (else the edit tests nothing)
      editFile(g, edit);
      const rec = record7(g, 190, 5000);
      const r = await attach(g);
      assert.equal(r.code, 2, `exit ${r.code.toString()}, want 2\n${r.all}`);
      assert.ok(r.all.includes("refused:"), r.all);
      assert.equal(readFileSync(rec.path, "utf8"), rec.text);
    });
    it(`create-check refuses a file with ${what}`, async () => {
      const g = await priced(alyeska());
      fairOf(g); // precondition: the tool wrote a fair object (else the edit tests nothing)
      editFile(g, edit);
      notOk(await check(g.inp, want(g, 190, 5000)), null, what);
    });
  }
  it("control: the untouched file attaches and passes create-check", async () => {
    const g = await priced(alyeska());
    isOk(await check(g.inp, want(g, 190, 5000)), "untouched");
    record7(g, 190, 5000);
    const r = await attach(g);
    assert.equal(r.code, 0, r.all);
  });
});

describe("A20.3: attach and create-check re-derive the fair-line blocks", () => {
  const blocksOf = (p: Record<string, unknown>): { code: string; text: string }[] =>
    p["blocks"] as { code: string; text: string }[];
  // [what, scenario, its fair line (A25 mean P: alyeskaBoth 38 mm, alyeskaUnder 88 mm), edit]
  const cases: [string, () => Scenario, number, (p: Record<string, unknown>) => void][] = [
    [
      "fair_line_under_10cm removed (fair_line_off kept)",
      alyeskaBoth,
      38,
      (p) => {
        p["blocks"] = blocksOf(p).filter((b) => b.code !== "fair_line_under_10cm");
      },
    ],
    [
      "the two fair blocks reordered",
      alyeskaBoth,
      38,
      (p) => {
        p["blocks"] = [...blocksOf(p)].reverse();
      },
    ],
    [
      "the only block (fair_line_under_10cm) removed and decision open",
      alyeskaUnder,
      88,
      (p) => {
        p["blocks"] = [];
        p["decision"] = "open";
      },
    ],
  ];
  for (const [what, sc, fairMm, edit] of cases) {
    it(`attach refuses a file with ${what}; record untouched`, async () => {
      const g = await priced(sc());
      assert.ok(
        blocksOf(g.file as unknown as Record<string, unknown>).length > 0,
        "fixture: blocked",
      );
      editFile(g, edit);
      const rec = record7(g, fairMm, 5000);
      const r = await attach(g);
      assert.equal(r.code, 2, `exit ${r.code.toString()}, want 2\n${r.all}`);
      assert.ok(r.all.includes("refused:"), r.all);
      assert.equal(readFileSync(rec.path, "utf8"), rec.text);
    });
    it(`create-check refuses a file with ${what}`, async () => {
      const g = await priced(sc());
      editFile(g, edit);
      notOk(await check(g.inp, want(g, fairMm, 5000)), null, what);
    });
  }
});
