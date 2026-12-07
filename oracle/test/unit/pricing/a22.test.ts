// docs/pricing.md §11.14 A22 tests: the ensemble P is information only. A25 (2026-12-04) replaced A22's opening
// rule: the opening, the fair line, the fair-up lines, the fair_line_off guard and the clamp now use the four-model
// mean P (`p_mean_bps`); the A22 per-model blend `p_det_bps` is information only (A25 cases: a25.test.ts).
// `model_spread` (after `fair`) is carried in the attach / create-check block, printed in
// the summary and re-derived. learn's Brier (A22.4, replaced by A25.5) is tested in a19.test.ts and a25.test.ts.
//
// Assumptions where A22 leaves the form open: `model_spread.*.cm` = r1(snow_mm / 10) and min / max are taken on
// those cm values (ties -> the first model in the fixed order); `ratio` = r2(max cm / max(min cm, 1)); the
// summary prints cm with one decimal and the ratio with two (`x4.00`).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ENS_MODELS,
  H,
  alyeska,
  assertPricing,
  clamp,
  defaultEns,
  detSeries,
  jsonText,
  lineFromFile,
  makeEnv,
  marketRecord,
  pooled,
  pricingFile,
  refAttachBlock,
  refFairLines,
  refLineGrid,
  refModelSpread,
  refPricing,
  runCli,
  runPrice,
  weMs,
  wsMs,
  type DetModel,
  type DetSeries,
  type EnsModel,
  type EnsSeries,
  type Env,
  type PricingFile,
  type Scenario,
} from "../../helpers/pricing.ts";

type Obj = Record<string, unknown>;

/** The default Alyeska ensembles at a quarter of their snowfall: far drier than the deterministic models. */
function dryEns(): Record<EnsModel, EnsSeries> {
  const d = defaultEns();
  const out = {} as Record<EnsModel, EnsSeries>;
  for (const m of ENS_MODELS) {
    const s = d[m];
    out[m] = { members: s.members, snow: (j, i) => (s.snow(j, i) ?? 0) / 4 };
  }
  return out;
}
/** Deterministic snowfall per model (cm/h, exact binary fractions), mild. */
const det4 = (a: number, b: number, c: number, d: number): Record<DetModel, DetSeries> => ({
  ecmwf_ifs025: detSeries(a, 1, -0.5),
  gfs_seamless: detSeries(b, 1, -0.5),
  icon_seamless: detSeries(c, 1, -0.5),
  gem_seamless: detSeries(d, 1, -0.5),
});
const INCH = refLineGrid("in").lines.map((g) => g.line_mm);

interface Priced {
  e: Env;
  sc: Scenario;
  file: PricingFile;
  text: string;
  path: string;
  name: string;
  out: string[];
}
/** The tool's own pricing, checked against the independent reference (exit and the whole file). */
async function priced(sc: Scenario): Promise<Priced> {
  const e = makeEnv();
  const ref = await refPricing(sc, e.tableBytes);
  const r = await runPrice(e, sc);
  assert.equal(r.code, ref.exit, r.all);
  const p = pricingFile(e);
  assertPricing(p.json, ref.file);
  return { e, sc, file: p.json, text: p.text, path: p.path, name: p.name, out: r.out };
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
function record7(g: Priced, thresholdMm: number): { path: string; text: string; record: Obj } {
  mkdirSync(join(g.e.records, "markets"), { recursive: true });
  const path = join(g.e.records, "markets", "7.json");
  const record = marketRecord({
    id: 7,
    ws: wsMs(g.sc),
    we: weMs(g.sc),
    thresholdMm,
    openingBps: 5000,
    writtenAt: "2026-12-01T15:00:00.000Z",
  });
  const text = jsonText(record);
  writeFileSync(path, text);
  return { path, text, record };
}
const attach = (g: Priced) =>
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

describe("A22.1/A22.2 (A25.2/A25.3): a much drier ensemble does not move the opening", () => {
  it("the fair line follows the four-model mean P, differs from the ensemble's nearest_50, and is the same as with the default ensemble", async () => {
    const dry = await priced(alyeska({ ens: dryEns() }));
    const base = await priced(alyeska());
    const fairMean = refFairLines(INCH, (L) => [lineFromFile(dry.file, L).mean]);
    const fairEns = refFairLines(INCH, (L) => lineFromFile(dry.file, L).ens);
    assert.equal(dry.file.fair.line_mm, fairMean.fair_mm);
    assert.equal(dry.file.fair.line_mm, 190, "fixture: 8 in (A25: the mean P)");
    assert.notEqual(fairMean.fair_mm, fairEns.fair_mm, "fixture: the ensemble would say otherwise");
    const n50 = dry.file.line_scan[0]!.nearest_50_mm;
    assert.ok(n50 < dry.file.fair.line_mm, `ensemble nearest_50 ${n50.toString()} is lower`);
    // the opening numbers do not depend on the ensemble
    assert.deepEqual(dry.file.fair, base.file.fair);
    for (const L of [190, 215, 241, 266, 292]) {
      const a = dry.file.lines.find((l) => l.line_mm === L)!;
      const b = base.file.lines.find((l) => l.line_mm === L)!;
      assert.deepEqual(
        [a.opening_raw_bps, a.opening_bps, a.clamped, a.why],
        [b.opening_raw_bps, b.opening_bps, b.clamped, b.why],
        `line ${L.toString()}`,
      );
      assert.ok(a.p_ens_bps < b.p_ens_bps, `the ensemble P is recorded (lower) at ${L.toString()}`);
    }
  });
  it("opening_raw_bps = p_mean_bps and opening_bps = clamp(p_mean_bps) on every line (A25.2)", async () => {
    const g = await priced(alyeska({ ens: dryEns() }));
    for (const l of g.file.lines) {
      assert.equal(l.opening_raw_bps, l.p_mean_bps, `line ${l.line_mm.toString()}`);
      assert.equal(l.opening_bps, clamp(l.p_mean_bps));
      assert.equal(l.clamped, l.opening_bps !== l.p_mean_bps);
    }
  });
  it("fair_line_off and the fair-up clamp are judged on the mean P (A25.3; the ensemble P there is under 40% / 30%)", async () => {
    const g = await priced(alyeska({ ens: dryEns() }));
    const fair = g.file.lines.find((l) => l.why.includes("fair"))!;
    const pe = pooled(fair.ens);
    assert.ok(5n * pe.num < 2n * pe.den, "fixture: the ensemble P at the fair line is under 2/5");
    assert.equal(g.file.fair.p_raw_bps, fair.p_mean_bps);
    assert.ok(
      !g.file.blocks.some((b) => b.code === "fair_line_off"),
      JSON.stringify(g.file.blocks),
    );
    assert.equal(g.file.decision, "open");
    for (const l of g.file.lines.filter((x) => x.why.includes("fair_up"))) {
      assert.ok(l.p_ens_bps < 3000, `fixture: ensemble P under 30% at ${l.line_mm.toString()}`);
      assert.equal(l.clamped, l.p_mean_bps < 3000 || l.p_mean_bps > 7000);
      assert.equal(l.clamped, false, `mean P ${l.p_mean_bps.toString()} opens unclamped`);
    }
  });
});

describe("A22.2 (A25.3): create-check on the mean-P lines", () => {
  it("accepts the mean fair line at 5000 and a fair-up line at its mean opening; refuses the ensemble's line", async () => {
    const g = await priced(alyeska({ ens: dryEns() }));
    const a = await check(g, g.file.fair.line_mm, 5000);
    if (!a.ok) assert.fail(`fair line at 5000: ${a.reason}`);
    assert.equal(a.block["opening_rule"], "fair_50");
    const up = g.file.lines.find((l) => l.why.includes("fair_up"))!;
    const b = await check(g, up.line_mm, up.opening_bps);
    if (!b.ok)
      assert.fail(`fair-up ${up.line_mm.toString()} at ${up.opening_bps.toString()}: ${b.reason}`);
    assert.equal(b.block["opening_rule"], "model");
    // the ensemble's fair line and its nearest_50 are below the mean fair line: not openable
    const ensFair = refFairLines(INCH, (L) => lineFromFile(g.file, L).ens).fair_mm;
    for (const L of [ensFair, g.file.line_scan[0]!.nearest_50_mm]) {
      const c = await check(g, L, 5000);
      if (c.ok) assert.fail(`ensemble line ${L.toString()} at 5000: ok: true`);
      assert.ok(c.reason.includes("line is not the fair line or above it"), c.reason);
    }
  });
});

describe("A22.3: model_spread", () => {
  it("values (hand): ECMWF 18.0, GFS 36.0, ICON 27.0, GEM 9.0 cm -> min GEM 9.0, max GFS 36.0, ratio 4; placed right after fair", async () => {
    const g = await priced(alyeska());
    assert.deepEqual(g.file.model_spread, {
      min: { model: "gem_seamless", cm: 9 },
      max: { model: "gfs_seamless", cm: 36 },
      ratio: 4,
    });
    const keys = Object.keys(g.file);
    assert.equal(keys.indexOf("model_spread"), keys.indexOf("fair") + 1, JSON.stringify(keys));
    assert.deepEqual(Object.keys(g.file.model_spread), ["min", "max", "ratio"]);
  });
  it("a model at 0 cm: the ratio divides by 1 cm (GFS 36.0 cm / 1 = 36)", async () => {
    const g = await priced(alyeska({ det: det4(0.25, 0.5, 0.375, 0) }));
    assert.deepEqual(g.file.model_spread, {
      min: { model: "gem_seamless", cm: 0 },
      max: { model: "gfs_seamless", cm: 36 },
      ratio: 36,
    });
  });
  it("ties go to the first model in the fixed order (ECMWF = ICON lowest, GFS = GEM highest)", async () => {
    const g = await priced(alyeska({ det: det4(0.25, 0.5, 0.25, 0.5) }));
    assert.deepEqual(g.file.model_spread, {
      min: { model: "ecmwf_ifs025", cm: 18 },
      max: { model: "gfs_seamless", cm: 36 },
      ratio: 2,
    });
    // and the helper rule itself on one-decimal values with a non-trivial ratio
    assert.deepEqual(
      refModelSpread([
        { model: "a", snow_mm: 123.4 },
        { model: "b", snow_mm: 37.0 },
        { model: "c", snow_mm: 123.4 },
        { model: "d", snow_mm: 37.0 },
      ]),
      { min: { model: "b", cm: 3.7 }, max: { model: "a", cm: 12.3 }, ratio: 3.32 },
    );
  });
  it("carried in the attach block and the create-check block", async () => {
    const g = await priced(alyeska());
    const rec = record7(g, g.file.fair.line_mm);
    const r = await attach(g);
    assert.equal(r.code, 0, r.all);
    const block = (JSON.parse(readFileSync(rec.path, "utf8")) as { pricing: Obj }).pricing;
    assert.deepEqual(block["model_spread"], g.file.model_spread);
    assert.deepEqual(
      block,
      refAttachBlock(
        g.file,
        g.text,
        `pricing/${g.name}`,
        rec.record,
        block["attached_at"] as string,
      ),
    );
    const g2 = await priced(alyeska());
    const c = await check(g2, g2.file.fair.line_mm, 5000);
    if (!c.ok) assert.fail(c.reason);
    assert.deepEqual(c.block["model_spread"], g2.file.model_spread);
  });
  const edits: [string, (m: Obj) => void][] = [
    ["max.cm + 0.1", (m) => ((m["max"] as Obj)["cm"] = 36.1)],
    ["min model renamed", (m) => ((m["min"] as Obj)["model"] = "icon_seamless")],
    ["ratio 4.01", (m) => (m["ratio"] = 4.01)],
  ];
  for (const [what, edit] of edits)
    it(`an edited model_spread (${what}) refuses re-derivation in attach and create-check`, async () => {
      const g = await priced(alyeska());
      const j = JSON.parse(g.text) as Obj;
      edit(j["model_spread"] as Obj);
      writeFileSync(g.path, jsonText(j));
      const rec = record7(g, g.file.fair.line_mm);
      const r = await attach(g);
      assert.equal(r.code, 2, r.all);
      assert.ok(r.all.includes("pricing file does not re-derive: "), r.all);
      assert.equal(readFileSync(rec.path, "utf8"), rec.text);
      const c = await check(g, g.file.fair.line_mm, 5000);
      assert.equal(c.ok, false, what);
    });
  it("the summary prints `models range: <MIN> <cm> cm to <MAX> <cm> cm (x<ratio>)` before the fair line", async () => {
    const g = await priced(alyeska());
    const want = "models range: gem_seamless 9.0 cm to gfs_seamless 36.0 cm (x4.00)";
    const i = g.out.indexOf(want);
    assert.ok(i >= 0, `no "${want}":\n${g.out.join("\n")}`);
    const f = g.out.findIndex((l) => l.startsWith("Fair line: "));
    assert.ok(f < 0 || i < f, "printed with the forecast, before the fair line");
  });
});
