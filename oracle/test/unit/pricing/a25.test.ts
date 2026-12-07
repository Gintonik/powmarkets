// docs/pricing.md §11.14 A25 tests: opening odds from the four-model mean. Each line gains `mean` (after `det`):
// `{ model: "mean", hits, pairs, bps }` with hits = hitsAt(logF, residuals, [F_mm], line), pairs = the residual
// count, bps rounded half up once; and `p_mean_bps` (after `p_det_bps`). The opening, the fair line, the fair-up
// lines, the fair_line_off guard and the clamp use the mean P; `p_det_bps` (the A22 per-model blend) and `p_ens_bps`
// stay as information. `line_scan` gains `{ set: "mean", model: "mean", … }` after the pooled det entry; the
// summary prints `<line>: ensemble <x>% / models <y>% / mean <z>% → opening <z>%`; learn's Brier and learned
// probability use `p_mean_bps` when the block has it, else `p_det_bps` (an A22 block); a pre-A25 file no longer
// re-derives. Written from the spec only; pricing files come from the tool's own `price`, the expected values from
// the independent reference (oracle/test/helpers/pricing.ts, updated to A25).
//
// Assumptions where A25 leaves the form open:
//   - the summary keeps the earlier `<cm> cm: …` line form (price.test.ts) and its `(clamped from …)` suffix;
//   - the attach block's `at_threshold` is the recomputed line (so it gains `mean` and `p_mean_bps`); the block's
//     `lines[]` summary is not required to gain `p_mean_bps` (A25.4 names only the pricing file);
//   - "an A22 block" = a block whose `at_threshold` has no `p_mean_bps`, attached to a file the A22 tool made
//     (fair line, openings and blocks on the blend, no `mean`, no `p_mean_bps`, no mean `line_scan` entry). A25.5
//     says learn uses its `p_det_bps`, so such a market is expected to be learned (see the report: A4 has learn
//     re-derive every pricing file, and A25.6 says an A22 file no longer re-derives).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  H,
  S1,
  alyeska,
  assertPricing,
  clamp,
  detSeries,
  fakeNet,
  history,
  instantMs,
  jsonText,
  lineFromFile,
  localText,
  makeEnv,
  marketRecord,
  maths,
  pooled,
  priceArgv,
  pricingFile,
  pricingName,
  refFairBlocks,
  refFairLines,
  refHits,
  refLineGrid,
  refPricing,
  refScan,
  rhuBps,
  row,
  runCli,
  runPrice,
  sha256hex,
  wsMs,
  weMs,
  ymd,
  type DetModel,
  type DetSeries,
  type Env,
  type History,
  type HistoryRow,
  type Line,
  type PricingFile,
  type RunResult,
  type Scenario,
} from "../../helpers/pricing.ts";
import {
  CHAIN_FLAGS,
  CHAIN_RULES,
  FakeChain,
  chainFields,
  chainRecord,
  putMarket,
  runWithChain,
  sec,
  yesReport,
} from "../../helpers/pricing-chain.ts";

type Obj = Record<string, unknown>;

// ---------------------------------------------------------------- fixtures

const INCH = refLineGrid("in");
const INCH_MM = INCH.lines.map((g) => g.line_mm);
const labelOf = (mm: number): string => INCH.lines.find((g) => g.line_mm === mm)!.label;

/** Deterministic snowfall per model (cm/h, exact binary fractions), mild. */
const det4 = (a: number, b: number, c: number, d: number): Record<DetModel, DetSeries> => ({
  ecmwf_ifs025: detSeries(a, 1, -0.5),
  gfs_seamless: detSeries(b, 1, -0.5),
  icon_seamless: detSeries(c, 1, -0.5),
  gem_seamless: detSeries(d, 1, -0.5),
});
/**
 * The models disagree strongly: ECMWF 9 cm, GFS 72 cm, ICON 18 cm, GEM 9 cm over the 3-day window (F 27 cm,
 * model_spread x8). Reference (real table): the mean P puts the fair line at 9 in (215 mm, 53.33%), the A22 blend
 * at 6 in (139 mm, 45.00%); at 215 the blend is 32.50% (under 2/5); at the fair-up 266 the blend is 25.83%
 * (clamped under A22), the mean 40.00%.
 */
const disagree = (): Scenario => alyeska({ det: det4(0.125, 1, 0.25, 0.125) });
const MEAN_FAIR: number = 215;
const BLEND_FAIR: number = 139;

interface Priced {
  e: Env;
  sc: Scenario;
  file: PricingFile;
  text: string;
  path: string;
  name: string;
  out: string[];
}
/** The tool's own pricing (exit 0 or 3), not yet compared with the reference. */
async function pricedRaw(sc: Scenario, extra: string[] = [], e: Env = makeEnv()): Promise<Priced> {
  const r = await runPrice(e, sc, extra);
  assert.ok(r.code === 0 || r.code === 3, `price exit ${r.code.toString()}\n${r.all}`);
  const p = pricingFile(e);
  return { e, sc, file: p.json, text: p.text, path: p.path, name: p.name, out: r.out };
}
/** The tool's own pricing, checked against the independent A25 reference (exit and the whole file). */
async function priced(sc: Scenario, extra: string[] = [], lineCms: number[] = []): Promise<Priced> {
  const e = makeEnv();
  const ref = await refPricing(sc, e.tableBytes, { lineCms });
  const r = await runPrice(e, sc, extra);
  assert.equal(r.code, ref.exit, r.all);
  const p = pricingFile(e);
  assertPricing(p.json, ref.file);
  return { e, sc, file: p.json, text: p.text, path: p.path, name: p.name, out: r.out };
}
/** The lines[] entry at `mm`; a clear failure when the tool did not write it. */
function lineIn(p: PricingFile, mm: number): Line {
  const l = p.lines.find((x) => x.line_mm === mm);
  if (l === undefined)
    assert.fail(
      `no line ${mm.toString()} in lines[] (${p.lines.map((x) => x.line_mm).join(", ")})`,
    );
  return l;
}
/** The `mean` part of a stored line; a clear failure when the tool did not write one. */
function meanOf(l: Line): Line["mean"] {
  const m = (l as unknown as Obj)["mean"];
  if (m === null || typeof m !== "object")
    assert.fail(`line ${l.line_mm.toString()} has no mean part: ${JSON.stringify(Object.keys(l))}`);
  return m as Line["mean"];
}

type CheckResult = { ok: true; block: Obj; pricingSha256: string } | { ok: false; reason: string };
async function check(g: Priced, thresholdMm: number, openingPBps: number): Promise<CheckResult> {
  const mod = (await import("../../../tools/opening-odds/create-check.ts")) as unknown as {
    checkPricingForCreate: (i: Obj, w: Obj) => CheckResult | Promise<CheckResult>;
  };
  return await mod.checkPricingForCreate(
    {
      pricingPath: g.path,
      recordsDir: g.e.records,
      sourcesPath: g.e.sources,
      tablePaths: [g.e.table],
    },
    {
      sourceId: g.sc.source.id,
      windowStart: wsMs(g.sc) / 1000,
      windowEnd: weMs(g.sc) / 1000,
      thresholdMm,
      openingPBps,
      nowMs: Date.parse(g.file.run_at) + H,
    },
  );
}
function isOk(res: CheckResult, what: string): Obj {
  if (!res.ok) assert.fail(`${what}: ok: false (${res.reason})`);
  return res.block;
}
function notOk(res: CheckResult, frag: string | null, what: string): void {
  if (res.ok) assert.fail(`${what}: ok: true, want ok: false`);
  if (frag !== null)
    assert.ok(res.reason.includes(frag), `${what}: "${frag}" not in: ${res.reason}`);
}
const NOT_FAIR = "line is not the fair line or above it";
const notBps = (n: number): string => `the opening price is not ${n.toString()} bps at this line`;

function record7(g: Priced, thresholdMm: number, openingBps = 5000) {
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
const attach = (g: Priced): Promise<RunResult> =>
  runCli(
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
      g.e.sources,
    ],
    { nowMs: Date.parse(g.file.run_at) + 1800_000 },
  );
/** Rewrites the pricing file in canonical form after an edit (so only the edit is at fault). */
function editFile(g: Priced, edit: (p: Obj) => void): void {
  const j = JSON.parse(g.text) as Obj;
  edit(j);
  writeFileSync(g.path, jsonText(j));
}

// ---------------------------------------------------------------- the A22 form of a file (A25.5, A25.6)

const A20_BLOCKS = new Set(["fair_line_off", "fair_line_under_10cm"]);
/**
 * The pricing file the A22 tool made for the same run: no `mean` / `p_mean_bps` / mean line_scan entry; the
 * opening, the fair line, the fair-up lines and the fair blocks on the per-model blend (A22.1/A22.2). Built from
 * the file's own stored numbers with the reference; the caller checks that the A22 fair blocks are empty (their
 * texts are not specified).
 */
function toA22(p: PricingFile): { file: Obj; fairMm: number; fairBlocks: number } {
  const src = JSON.parse(JSON.stringify(p)) as Obj;
  const units = p.fair.grid === "inch" ? "in" : "cm";
  const grid = refLineGrid(units);
  const f = refFairLines(
    grid.lines.map((g) => g.line_mm),
    (L) => lineFromFile(p, L).det,
  );
  const n50 = p.line_scan[0]!.nearest_50_mm;
  const point = p.lines.find((l) => l.why.includes("point"))!.line_mm;
  const req = p.requested_mm ?? [];
  const all = [...new Set([n50, point, ...req, f.fair_mm, ...f.fair_up_mm])].sort((a, b) => a - b);
  const a22Line = (L: number): Obj => {
    const x = lineFromFile(p, L);
    const why: string[] = [];
    if (L === n50) why.push("nearest_50");
    if (L === point) why.push("point");
    if (req.includes(L)) why.push("requested");
    if (L === f.fair_mm) why.push("fair");
    if (f.fair_up_mm.includes(L)) why.push("fair_up");
    const open = clamp(x.p_det_bps);
    return {
      line_mm: L,
      why,
      ens: x.ens,
      det: x.det,
      p_ens_bps: x.p_ens_bps,
      p_det_bps: x.p_det_bps,
      opening_raw_bps: x.p_det_bps,
      opening_bps: open,
      clamped: open !== x.p_det_bps,
    };
  };
  src["lines"] = all.map(a22Line);
  src["fair"] = {
    line_mm: f.fair_mm,
    label: grid.lines.find((g) => g.line_mm === f.fair_mm)!.label,
    grid: p.fair.grid,
    p_raw_bps: lineFromFile(p, f.fair_mm).p_det_bps,
  };
  src["line_scan"] = p.line_scan.filter((s) => (s.set as string) !== "mean");
  const fb = refFairBlocks(f.fair_mm, "", lineFromFile(p, f.fair_mm).det);
  const blocks = [...p.blocks.filter((b) => !A20_BLOCKS.has(b.code)), ...fb];
  src["blocks"] = blocks;
  src["decision"] = blocks.length === 0 ? "open" : "do_not_open";
  return { file: src, fairMm: f.fair_mm, fairBlocks: fb.length };
}

// ================================================================ A25.1 the mean part

describe("A25.1: every line's `mean` part", () => {
  for (const [what, sc] of [
    ["default Alyeska", alyeska],
    ["models that disagree strongly", disagree],
  ] as const)
    it(`${what}: mean = { model "mean", hits = hitsAt(logF, residuals, [F_mm], line), pairs = #residuals, bps rounded half up once }`, async () => {
      // --line-cm 1, 25 and 300 add lines at both ends and off the grid
      const g = await priced(
        sc(),
        ["--line-cm", "1", "--line-cm", "25", "--line-cm", "300"],
        [1, 25, 300],
      );
      const m = await maths();
      const logF = g.file.factor.log_f;
      const res = g.file.residuals.values;
      const F = g.file.forecast.F_mm;
      assert.ok(g.file.lines.length >= 7, "fixture: many lines");
      for (const l of g.file.lines) {
        const at = `line ${l.line_mm.toString()}`;
        const mean = meanOf(l);
        assert.deepEqual(Object.keys(mean), ["model", "hits", "pairs", "bps"], at);
        const hits = m.hitsAt(logF, res, [F], l.line_mm);
        assert.equal(
          hits,
          refHits(logF, res, [F], l.line_mm),
          `helper agrees with hitsAt at ${at}`,
        );
        assert.deepEqual(
          mean,
          { model: "mean", hits, pairs: res.length, bps: rhuBps(BigInt(hits), BigInt(res.length)) },
          at,
        );
        assert.equal(l.p_mean_bps, mean.bps, `p_mean_bps = its bps at ${at}`);
      }
    });
  it("key order: `mean` right after `det`, `p_mean_bps` right after `p_det_bps`", async () => {
    const g = await pricedRaw(alyeska());
    for (const l of g.file.lines) {
      const k = Object.keys(l);
      assert.equal(k.indexOf("mean"), k.indexOf("det") + 1, JSON.stringify(k));
      assert.equal(k.indexOf("p_mean_bps"), k.indexOf("p_det_bps") + 1, JSON.stringify(k));
    }
  });
  it("the mean P is not the blend: on the disagreeing fixture p_mean_bps differs from p_det_bps on every listed line", async () => {
    const g = await priced(disagree());
    for (const l of g.file.lines)
      assert.notEqual(l.p_mean_bps, l.p_det_bps, `line ${l.line_mm.toString()}`);
  });
});

// ================================================================ A25.2 opening = p_mean_bps

describe("A25.2: the opening probability is p_mean_bps", () => {
  for (const [what, sc] of [
    ["default Alyeska", alyeska],
    ["models that disagree strongly", disagree],
  ] as const)
    it(`${what}: opening_raw_bps = p_mean_bps, opening_bps = clamp(p_mean_bps), clamped accordingly; p_det_bps and p_ens_bps kept`, async () => {
      const g = await priced(sc(), ["--line-cm", "1", "--line-cm", "300"], [1, 300]);
      let clampedSeen = 0;
      for (const l of g.file.lines) {
        const at = `line ${l.line_mm.toString()}`;
        assert.equal(l.opening_raw_bps, l.p_mean_bps, at);
        assert.equal(l.opening_bps, clamp(l.p_mean_bps), at);
        assert.equal(l.clamped, l.opening_bps !== l.p_mean_bps, at);
        if (l.clamped) clampedSeen++;
        // the A22 blend and the ensemble stay, as information: the reference's values
        const x = lineFromFile(g.file, l.line_mm);
        assert.deepEqual([l.p_det_bps, l.p_ens_bps], [x.p_det_bps, x.p_ens_bps], at);
      }
      assert.ok(clampedSeen >= 2, "fixture: 10 mm and 3000 mm are clamped");
    });
});

// ================================================================ A25.3 fair line on the mean P

describe("A25.3: the fair line, fair_line_off and the fair-up clamp on the mean P", () => {
  it("models that disagree: the fair line follows the mean P (9 in, 215 mm) and is higher than the A22 blend's (6 in, 139 mm)", async () => {
    const g = await priced(disagree());
    const mean = refFairLines(INCH_MM, (L) => [lineFromFile(g.file, L).mean]);
    const blend = refFairLines(INCH_MM, (L) => lineFromFile(g.file, L).det);
    assert.equal(mean.fair_mm, MEAN_FAIR, "fixture: mean fair line");
    assert.equal(blend.fair_mm, BLEND_FAIR, "fixture: A22 blend fair line");
    assert.ok(mean.fair_mm > blend.fair_mm);
    assert.deepEqual(g.file.fair, {
      line_mm: MEAN_FAIR,
      label: labelOf(MEAN_FAIR),
      grid: "inch",
      p_raw_bps: lineIn(g.file, MEAN_FAIR).p_mean_bps,
    });
    assert.equal(g.file.fair.p_raw_bps, 5333, "fixture: 48/90");
    assert.deepEqual(lineIn(g.file, MEAN_FAIR).why, ["fair"]);
    assert.deepEqual(
      g.file.lines.filter((l) => l.why.includes("fair_up")).map((l) => l.line_mm),
      mean.fair_up_mm,
    );
    // the blend's fair line is not tagged fair (it is not even listed unless it is another kind of line)
    const b = g.file.lines.find((l) => l.line_mm === BLEND_FAIR);
    assert.ok(b === undefined || !b.why.includes("fair"), JSON.stringify(b?.why));
  });
  it("default Alyeska: the fair line is the mean's 8 in (190 mm, 50.00%), not the A22 blend's 7 in (165 mm)", async () => {
    const g = await priced(alyeska());
    assert.equal(refFairLines(INCH_MM, (L) => lineFromFile(g.file, L).det).fair_mm, 165, "fixture");
    assert.deepEqual(
      [g.file.fair.line_mm, g.file.fair.label, g.file.fair.p_raw_bps],
      [190, "8 in (19.0 cm)", 5000],
    );
  });
  it("fair_line_off is judged on the mean P: the blend at the fair line is 32.50% (under 2/5), no block, OPEN", async () => {
    const g = await priced(disagree());
    const fair = lineIn(g.file, MEAN_FAIR);
    const pd = pooled(fair.det);
    assert.ok(5n * pd.num < 2n * pd.den, "fixture: the blend at the fair line is under 2/5");
    assert.equal(fair.p_det_bps, 3250, "fixture");
    assert.deepEqual(
      refFairBlocks(MEAN_FAIR, labelOf(MEAN_FAIR), fair.det).map((b) => b.code),
      ["fair_line_off"],
      "helper: the A22 rule would block",
    );
    assert.ok(
      !g.file.blocks.some((b) => b.code === "fair_line_off"),
      JSON.stringify(g.file.blocks),
    );
    assert.deepEqual(g.file.blocks, []);
    assert.equal(g.file.decision, "open");
  });
  it("the fair-up clamp is judged on the mean P: 266 mm is 40.00% (mean) though the blend there is 25.83%", async () => {
    const g = await priced(disagree());
    const l = lineIn(g.file, 266);
    assert.deepEqual(l.why, ["fair_up"]);
    assert.equal(l.p_det_bps, 2583, "fixture: the blend would clamp");
    assert.deepEqual(
      [l.p_mean_bps, l.opening_raw_bps, l.opening_bps, l.clamped],
      [4000, 4000, 4000, false],
    );
    for (const u of g.file.lines.filter((x) => x.why.includes("fair_up")))
      assert.equal(
        u.clamped,
        u.p_mean_bps < 3000 || u.p_mean_bps > 7000,
        `line ${u.line_mm.toString()}`,
      );
  });
  it("the price summary's fair line shows the mean P: `Fair line: 9 in (21.5 cm) (215 mm): model 53.33% -> open at 50%`", async () => {
    const g = await priced(disagree());
    const fl = g.out.find((l) => l.startsWith("Fair line: "));
    assert.ok(fl !== undefined, g.out.join("\n"));
    assert.ok(fl.startsWith(`Fair line: ${labelOf(MEAN_FAIR)} (215 mm): model `), fl);
    assert.ok(fl.endsWith("% -> open at 50%"), fl);
    const p = Number(
      fl.slice(
        `Fair line: ${labelOf(MEAN_FAIR)} (215 mm): model `.length,
        -"% -> open at 50%".length,
      ),
    );
    assert.ok(Math.abs(p - 53.33) <= 0.5, fl);
  });
});

describe("A25.3: create-check on the mean-P lines", () => {
  it("accepts the mean fair line at 5000 (fair_50)", async () => {
    const g = await priced(disagree());
    const b = isOk(await check(g, MEAN_FAIR, 5000), "mean fair line at 5000");
    assert.equal(b["opening_rule"], "fair_50");
  });
  it("accepts a fair-up line at its mean opening (model): 266 at 4000, 241 at 4333", async () => {
    const g = await priced(disagree());
    assert.equal(lineIn(g.file, 241).opening_bps, 4333, "fixture");
    for (const [L, o] of [
      [266, 4000],
      [241, 4333],
    ] as const) {
      const b = isOk(await check(g, L, o), `fair-up ${L.toString()} at ${o.toString()}`);
      assert.equal(b["opening_rule"], "model");
    }
  });
  it("refuses a fair-up line at its A22 blend price (266 at 2583 and at the A22 clamp 3000)", async () => {
    const g = await priced(disagree());
    for (const o of [2583, 3000])
      notOk(await check(g, 266, o), notBps(4000), `266 at ${o.toString()}`);
  });
  it("refuses the A22 blend's fair line (139 mm) at 5000 and at its opening, and the blend's fair-up lines 165 and 190 below the mean fair line", async () => {
    const g = await priced(disagree());
    notOk(await check(g, BLEND_FAIR, 5000), NOT_FAIR, "blend fair line at 5000");
    notOk(
      await check(g, BLEND_FAIR, lineFromFile(g.file, BLEND_FAIR).opening_bps),
      NOT_FAIR,
      "blend fair line at its mean opening",
    );
    for (const L of [165, 190])
      notOk(
        await check(g, L, clamp(lineFromFile(g.file, L).p_det_bps)),
        NOT_FAIR,
        `A22 fair-up ${L.toString()}`,
      );
  });
});

// ================================================================ A25.4 line_scan and the summary

describe("A25.4: line_scan's mean entry", () => {
  it("{ set mean, model mean, nearest_50_mm, band_25_35_mm } right after the pooled det entry; the scan of the mean part", async () => {
    const g = await priced(disagree());
    const s = g.file.line_scan;
    assert.equal(s.length, 11);
    assert.deepEqual(
      s.slice(0, 3).map((x) => [x.set, x.model]),
      [
        ["ens", "pooled"],
        ["det", "pooled"],
        ["mean", "mean"],
      ],
    );
    assert.deepEqual(Object.keys(s[2]!), ["set", "model", "nearest_50_mm", "band_25_35_mm"]);
    const want = refScan((L) => [lineFromFile(g.file, L).mean]);
    assert.deepEqual(s[2], { set: "mean", model: "mean", ...want });
    assert.equal(want.nearest_50_mm, 230, "fixture: the mean's 10 mm line nearest 1/2");
    const detScan = refScan((L) => lineFromFile(g.file, L).det);
    assert.notEqual(
      detScan.nearest_50_mm,
      want.nearest_50_mm,
      "fixture: differs from the blend's scan",
    );
    // the per-model entries are unchanged and follow
    assert.deepEqual(
      s.slice(3).map((x) => x.set),
      ["ens", "ens", "ens", "ens", "det", "det", "det", "det"],
    );
  });
});

describe("A25.4: the summary line per line", () => {
  const pct = (bps: number) => `${(bps / 100).toFixed(2)}%`;
  it("`<cm> cm: ensemble <x>% / models <y>% / mean <z>% → opening <z>%` for every line, clamped lines with (clamped from <z>%)", async () => {
    const g = await priced(disagree(), ["--line-cm", "1"], [1]);
    let clampedSeen = false;
    for (const l of g.file.lines) {
      const want =
        `${(l.line_mm / 10).toString()} cm: ensemble ${pct(l.p_ens_bps)} / models ${pct(l.p_det_bps)} / mean ` +
        `${pct(l.p_mean_bps)} → opening ${pct(l.opening_bps)}` +
        (l.clamped ? ` (clamped from ${pct(l.p_mean_bps)})` : "");
      if (l.clamped) clampedSeen = true;
      assert.ok(g.out.includes(want), `missing line: ${want}\n${g.out.join("\n")}`);
    }
    assert.ok(clampedSeen, "fixture: the 1 cm line is clamped");
    // the 9 in fair line: mean 53.33%, the blend 32.50%
    assert.ok(
      g.out.includes("21.5 cm: ensemble 26.63% / models 32.50% / mean 53.33% → opening 53.33%"),
      g.out.join("\n"),
    );
  });
});

// ================================================================ re-derivation (A25.4, A25.6)

describe("A25: attach and create-check refuse an edited `mean`, `p_mean_bps` or mean line_scan entry", () => {
  const firstLine = (p: Obj): Obj => (p["lines"] as Obj[])[0]!;
  const fairLine = (p: Obj): Obj =>
    (p["lines"] as Obj[]).find((l) => (l["why"] as string[]).includes("fair"))!;
  const edits: [string, (p: Obj) => void][] = [
    [
      "mean.hits + 1",
      (p) =>
        ((fairLine(p)["mean"] as Obj)["hits"] =
          ((fairLine(p)["mean"] as Obj)["hits"] as number) + 1),
    ],
    [
      "mean.pairs + 1",
      (p) =>
        ((firstLine(p)["mean"] as Obj)["pairs"] =
          ((firstLine(p)["mean"] as Obj)["pairs"] as number) + 1),
    ],
    [
      "mean.bps + 1",
      (p) =>
        ((fairLine(p)["mean"] as Obj)["bps"] = ((fairLine(p)["mean"] as Obj)["bps"] as number) + 1),
    ],
    ["mean.model renamed", (p) => ((firstLine(p)["mean"] as Obj)["model"] = "pooled")],
    ["mean removed from a line", (p) => delete firstLine(p)["mean"]],
    ["mean with an extra key", (p) => ((firstLine(p)["mean"] as Obj)["x"] = 1)],
    [
      "p_mean_bps + 1",
      (p) => (fairLine(p)["p_mean_bps"] = (fairLine(p)["p_mean_bps"] as number) + 1),
    ],
    ["p_mean_bps set to p_det_bps", (p) => (fairLine(p)["p_mean_bps"] = fairLine(p)["p_det_bps"])],
    ["p_mean_bps removed from a line", (p) => delete firstLine(p)["p_mean_bps"]],
    [
      "the mean line_scan entry's nearest_50_mm + 10",
      (p) => {
        const s = (p["line_scan"] as Obj[])[2]!;
        s["nearest_50_mm"] = (s["nearest_50_mm"] as number) + 10;
      },
    ],
    [
      "the mean line_scan entry removed",
      (p) => (p["line_scan"] = (p["line_scan"] as Obj[]).filter((s) => s["set"] !== "mean")),
    ],
  ];
  for (const [what, edit] of edits) {
    it(`${what}: attach exit 2 (record untouched), create-check ok: false`, async () => {
      const g = await pricedRaw(disagree());
      meanOf(g.file.lines[0]!); // precondition: the tool wrote the mean part (else the edit tests nothing)
      editFile(g, edit);
      const rec = record7(g, MEAN_FAIR);
      const r = await attach(g);
      assert.equal(r.code, 2, `exit ${r.code.toString()}, want 2\n${r.all}`);
      assert.ok(r.all.includes("refused:"), r.all);
      assert.equal(readFileSync(rec.path, "utf8"), rec.text);
      notOk(await check(g, MEAN_FAIR, 5000), null, what);
    });
  }
  it("control: the untouched file attaches (at_threshold carries mean and p_mean_bps) and passes create-check", async () => {
    const g = await pricedRaw(disagree());
    isOk(await check(g, MEAN_FAIR, 5000), "untouched");
    const rec = record7(g, MEAN_FAIR);
    const r = await attach(g);
    assert.equal(r.code, 0, r.all);
    const block = (JSON.parse(readFileSync(rec.path, "utf8")) as { pricing: Obj }).pricing;
    const atT = block["at_threshold"] as Obj;
    const want = lineFromFile(g.file, MEAN_FAIR);
    assert.deepEqual(atT["mean"], want.mean);
    assert.equal(atT["p_mean_bps"], want.p_mean_bps);
    assert.equal(atT["opening_raw_bps"], want.p_mean_bps);
  });
});

/** Deletes `mean` and `p_mean_bps` from lines[1] (a non-first line): the A25 and the earlier form mixed. */
function mixForms(p: Obj): void {
  const l = (p["lines"] as Obj[])[1]!;
  assert.ok("mean" in l && "p_mean_bps" in l, "precondition: lines[1] is in the A25 form");
  delete l["mean"];
  delete l["p_mean_bps"];
}
const MIXED = "lines mix the A25 form (mean) and the earlier form";
const HALF_MEAN = "has only one of mean and p_mean_bps";
const MADE_BEFORE = "it was made before A25 (no mean)";

describe("A25.4/A25.6: mixed and half-mean lines are refused", () => {
  it("mean and p_mean_bps deleted from one non-first line: attach exit 2 and create-check ok: false, naming the mix", async () => {
    const g = await pricedRaw(disagree());
    assert.ok(g.file.lines.length >= 3, "fixture: several lines");
    editFile(g, mixForms);
    const rec = record7(g, MEAN_FAIR);
    const r = await attach(g);
    assert.equal(r.code, 2, `exit ${r.code.toString()}, want 2\n${r.all}`);
    assert.ok(r.all.includes("refused:") && r.all.includes(MIXED), r.all);
    assert.equal(readFileSync(rec.path, "utf8"), rec.text);
    notOk(await check(g, MEAN_FAIR, 5000), MIXED, "mixed forms");
  });
  it("only p_mean_bps deleted from one line: refused, naming `only one of mean and p_mean_bps`", async () => {
    const g = await pricedRaw(disagree());
    editFile(g, (p) => {
      const l = (p["lines"] as Obj[])[1]!;
      assert.ok("mean" in l && "p_mean_bps" in l, "precondition: lines[1] is in the A25 form");
      delete l["p_mean_bps"];
    });
    const rec = record7(g, MEAN_FAIR);
    const r = await attach(g);
    assert.equal(r.code, 2, `exit ${r.code.toString()}, want 2\n${r.all}`);
    assert.ok(r.all.includes("refused:") && r.all.includes(HALF_MEAN), r.all);
    assert.equal(readFileSync(rec.path, "utf8"), rec.text);
    notOk(await check(g, MEAN_FAIR, 5000), HALF_MEAN, "half mean");
  });
});

describe("A25.6: a pricing file made before A25 no longer re-derives", () => {
  it("the A22 form of a file (blend openings, no mean parts) is refused by attach and create-check at its A22 fair line, naming `made before A25`", async () => {
    const g = await pricedRaw(disagree());
    const a22 = toA22(g.file);
    assert.equal(a22.fairMm, BLEND_FAIR, "fixture");
    writeFileSync(g.path, jsonText(a22.file));
    const rec = record7(g, BLEND_FAIR);
    const r = await attach(g);
    assert.equal(r.code, 2, `exit ${r.code.toString()}, want 2\n${r.all}`);
    assert.ok(r.all.includes("refused:"), r.all);
    assert.ok(r.all.includes(MADE_BEFORE), r.all);
    assert.equal(readFileSync(rec.path, "utf8"), rec.text);
    notOk(await check(g, BLEND_FAIR, 5000), MADE_BEFORE, "A22 file, A22 fair line");
  });
});

// ================================================================ A25.5 learn

const LEARN_NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const TZ = "America/Anchorage";
const DAY = 86_400_000;
const wsOf = (k: number): number => instantMs(`${ymd(Date.UTC(2026, 10, 3) + k * DAY)} 08:00`, TZ);
/**
 * 3-day history: 20 Bulk rows at x = +ln 1.5 (obs 440 / fc 290) and x = −ln 1.5 (obs 190 / fc 290), ten each, and
 * one S1 (Coast) row at x = 0: log_f 0 and residuals {−ln 1.5 ×10, 0, +ln 1.5 ×10}, so the mean P at the record's
 * 200 mm line is 11/21 (5238) while the blend is 1/2 (5000). No market rows (learn refuses a vanished market).
 */
function learnHistory(): History {
  const rows: HistoryRow[] = [];
  for (let d = 1; d <= 20; d++)
    rows.push(
      row({
        key: "nrcs-snotel:518:CA:SNTL",
        region: "Bulk",
        start: `2024-01-${String(d).padStart(2, "0")}`,
        n_days: 3,
        fc_mean_mm: 290,
        obs_mm: d % 2 === 0 ? 440 : 190,
      }),
    );
  rows.push(row({ key: S1, region: "Coast", start: "2024-02-01", n_days: 3 }));
  return history(rows);
}
interface LearnMarket {
  id: number;
  recordPath: string;
  atThreshold: Obj;
  outcome: 0 | 1;
}
/** price → attach (the tool's own) for a 3-day window starting 2026-11-03 + k days; the market on chain. */
async function learnMarket(
  e: Env,
  chain: FakeChain,
  id: number,
  k: number,
  yes: boolean,
  asA22: boolean,
  /** edits the attached pricing file (canonical rewrite; the block's pricing_sha256 follows) */
  editPricing?: (p: Obj) => void,
): Promise<LearnMarket> {
  const ws = wsOf(k);
  const we = ws + 3 * DAY;
  const now = ws - 26 * H - 15 * 60_000;
  const sc = alyeska({ wsLocal: localText(ws, TZ), weLocal: localText(we, TZ), nowMs: now });
  const pr = await runCli(priceArgv(e, sc), { net: fakeNet(sc), nowMs: now, ledger: e.ledger });
  assert.ok(pr.code === 0 || pr.code === 3, `helper: price ${id.toString()}:\n${pr.all}`);
  const name = pricingName(410, ws, we, Math.floor(now / 1000) * 1000);
  const pricingPath = join(e.records, "pricing", name);
  const pricingText = readFileSync(pricingPath, "utf8");
  const record = chainRecord(
    marketRecord({
      id,
      ws,
      we,
      wsLocal: localText(ws, TZ),
      weLocal: localText(we, TZ),
      writtenAt: `${new Date(now + 600_000).toISOString().slice(0, 19)}.000Z`,
      rulesHash: CHAIN_RULES,
    }),
  );
  const recordPath = join(e.records, "markets", `${id.toString()}.json`);
  writeFileSync(recordPath, jsonText(record));
  const ar = await runCli(
    [
      "attach",
      "--market",
      String(id),
      "--pricing",
      pricingPath,
      "--records",
      e.records,
      "--table",
      e.table,
      "--sources",
      e.sources,
    ],
    { nowMs: now + 700_000 },
  );
  assert.equal(ar.code, 0, `helper: attach ${id.toString()}:\n${ar.all}`);
  if (asA22) {
    // what the A22 tool wrote for this run: its pricing file and its attach block (same run, same name)
    const p = JSON.parse(pricingText) as PricingFile;
    const a22 = toA22(p);
    assert.equal(a22.fairBlocks, 0, "fixture: no A22 fair block (their texts are not specified)");
    const a22Text = jsonText(a22.file);
    writeFileSync(pricingPath, a22Text);
    const rec = JSON.parse(readFileSync(recordPath, "utf8")) as Obj;
    const block = rec["pricing"] as Obj;
    const x = lineFromFile(p, 200);
    const open = clamp(x.p_det_bps);
    block["pricing_sha256"] = sha256hex(a22Text);
    const lineKeys = Object.keys((block["lines"] as Obj[])[0]!).filter((k2) => k2 !== "p_mean_bps");
    block["lines"] = (a22.file["lines"] as Obj[]).map((l) =>
      Object.fromEntries(lineKeys.map((k2) => [k2, l[k2]])),
    );
    block["at_threshold"] = {
      line_mm: 200,
      ens: x.ens,
      det: x.det,
      p_ens_bps: x.p_ens_bps,
      p_det_bps: x.p_det_bps,
      opening_raw_bps: x.p_det_bps,
      opening_bps: open,
      clamped: open !== x.p_det_bps,
    };
    block["decision"] = a22.file["decision"];
    block["blocks"] = a22.file["blocks"];
    writeFileSync(recordPath, jsonText(rec));
  }
  if (editPricing !== undefined) {
    const j = JSON.parse(readFileSync(pricingPath, "utf8")) as Obj;
    editPricing(j);
    const text = jsonText(j);
    writeFileSync(pricingPath, text);
    const rec = JSON.parse(readFileSync(recordPath, "utf8")) as Obj;
    (rec["pricing"] as Obj)["pricing_sha256"] = sha256hex(text);
    writeFileSync(recordPath, jsonText(rec));
  }
  const b = { id, ws, we };
  const f = chainFields(b, yes ? yesReport(250, sec(we)) : {});
  await putMarket(chain, record["market"] as string, f);
  const atThreshold = (
    JSON.parse(readFileSync(recordPath, "utf8")) as { pricing: { at_threshold: Obj } }
  ).pricing.at_threshold;
  return { id, recordPath, atThreshold, outcome: yes ? 1 : 0 };
}

describe("A25.5: learn's Brier and learned probability use the line's opening model", () => {
  it("p_mean_bps for a block that has it, p_det_bps for an A22 block; history rows unchanged", async () => {
    const e = makeEnv(learnHistory());
    mkdirSync(join(e.records, "markets"), { recursive: true });
    const chain = new FakeChain();
    const a25 = await learnMarket(e, chain, 2501, 0, false, false);
    const a22 = await learnMarket(e, chain, 2502, 4, true, true);
    // fixture: the A25 block has p_mean_bps (5238) different from its p_det_bps (5000); the A22 block has none
    assert.deepEqual(
      [a25.atThreshold["p_mean_bps"], a25.atThreshold["p_det_bps"]],
      [5238, 5000],
      "fixture",
    );
    assert.equal("p_mean_bps" in a22.atThreshold, false);
    assert.equal(a22.atThreshold["p_det_bps"], 5000);
    const out = join(e.dir, "out");
    mkdirSync(out);
    const r = await runWithChain(
      [
        "learn",
        "--records",
        e.records,
        "--history",
        e.history,
        "--table",
        e.table,
        "--sources",
        e.sources,
        "--out-dir",
        out,
        ...CHAIN_FLAGS,
      ],
      chain,
      LEARN_NOW,
    );
    assert.equal(r.code, 0, r.all);
    const h = JSON.parse(readFileSync(join(out, "history.json"), "utf8")) as History;
    const origins = h.rows.filter((x) => x.origin.startsWith("market:")).map((x) => x.origin);
    assert.deepEqual(
      origins.sort(),
      ["market:2501", "market:2502"],
      `both markets learned:\n${r.all}`,
    );
    for (const x of h.rows.filter((y) => y.origin.startsWith("market:")))
      assert.deepEqual(Object.keys(x), [
        "origin",
        "key",
        "region",
        "start",
        "n_days",
        "band",
        "fc_mean_mm",
        "obs_mm",
        "partial",
      ]);
    const p = (m: LearnMarket, key: string) => (m.atThreshold[key] as number) / 10_000;
    const brier = (pa: number, pb: number) =>
      (((pa - a25.outcome) ** 2 + (pb - a22.outcome) ** 2) / 2).toFixed(4);
    const want = brier(p(a25, "p_mean_bps"), p(a22, "p_det_bps"));
    const line = r.all.split("\n").find((l) => /brier/i.test(l));
    assert.ok(line !== undefined, r.all);
    assert.ok(line.includes(want), `want ${want} in: ${line}`);
    for (const other of [
      brier(p(a25, "p_det_bps"), p(a22, "p_det_bps")),
      brier(p(a25, "p_ens_bps"), p(a22, "p_ens_bps")),
      brier(0.3, 0.3),
    ])
      if (other !== want) assert.ok(!line.includes(other), `${other} in: ${line}`);
  });
  it("a market whose pricing file mixes the A25 and the earlier form is skipped by learn, naming the mix", async () => {
    const e = makeEnv(learnHistory());
    mkdirSync(join(e.records, "markets"), { recursive: true });
    const chain = new FakeChain();
    await learnMarket(e, chain, 2501, 0, false, false);
    await learnMarket(e, chain, 2503, 4, true, false, mixForms);
    const out = join(e.dir, "out");
    mkdirSync(out);
    const r = await runWithChain(
      [
        "learn",
        "--records",
        e.records,
        "--history",
        e.history,
        "--table",
        e.table,
        "--sources",
        e.sources,
        "--out-dir",
        out,
        ...CHAIN_FLAGS,
      ],
      chain,
      LEARN_NOW,
    );
    assert.equal(r.code, 0, r.all);
    const h = JSON.parse(readFileSync(join(out, "history.json"), "utf8")) as History;
    assert.deepEqual(
      h.rows.filter((x) => x.origin.startsWith("market:")).map((x) => x.origin),
      ["market:2501"],
      `only the untouched market is learned:\n${r.all}`,
    );
    assert.ok(
      r.all.split("\n").some((l) => l.includes("2503") && l.includes(MIXED)),
      `no skip line for 2503 naming the mix:\n${r.all}`,
    );
  });
});
