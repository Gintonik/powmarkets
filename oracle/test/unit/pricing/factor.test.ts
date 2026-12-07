// docs/pricing.md §11.4.4 and §11.10 tests 8 (factor part), 9 (PO9, no stacking) and 10 (lead): the
// factor chosen by `price` from a table, with hand-computed values, plus the region refusals of §11.7.
// Tables are the hand-checked fits of the test-8/9 histories (fit.test.ts checks them), and for the
// test-11 parity the reference fit of the real data/history.json.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  H,
  SRC,
  alyeska,
  assertPricing,
  assertRefused,
  detSeries,
  fakeNet,
  filesUnder,
  h8,
  h9,
  jsonText,
  makeEnv,
  priceArgv,
  pricingFile,
  r4,
  r6,
  realHistory,
  S1,
  history,
  row,
  refFit,
  refPricing,
  runCli,
  wsMs,
  type Env,
  type Factors,
  type History,
  type Scenario,
} from "../../helpers/pricing.ts";

const LN2 = 0.693147;
const cold = {
  ecmwf_ifs025: detSeries(0.5, 1, -3),
  gfs_seamless: detSeries(0.5, 1, -3),
  icon_seamless: detSeries(0.5, 1, -3),
  gem_seamless: detSeries(0.5, 1, -3),
};
const mild = {
  ecmwf_ifs025: detSeries(0.5, 1, -0.5),
  gfs_seamless: detSeries(0.5, 1, -0.5),
  icon_seamless: detSeries(0.5, 1, -0.5),
  gem_seamless: detSeries(0.5, 1, -0.5),
};
/** A 2-day Alyeska window (the test tables have n_days 2 only). */
const two = (o: Partial<Scenario> = {}): Scenario =>
  alyeska({ wsLocal: "2026-12-02 08:00", weLocal: "2026-12-04 08:00", det: cold, ...o });

async function factorRun(h: History, sc: Scenario, extra: string[] = [], region?: string) {
  const e = makeEnv(h);
  const argv = [
    ...priceArgv(e, sc),
    ...extra,
    ...(region === undefined ? [] : ["--region", region]),
  ];
  const ref = await refPricing(sc, e.tableBytes, region === undefined ? {} : { region });
  const r = await runCli(argv, { net: fakeNet(sc), nowMs: sc.nowMs });
  assert.equal(r.code, ref.exit, r.all);
  const j = pricingFile(e).json;
  assertPricing(j, ref.file);
  return j;
}
async function regionRefused(e: Env, sc: Scenario, region: string | null, frag: string) {
  const argv = [...priceArgv(e, sc), ...(region === null ? [] : ["--region", region])];
  const r = await runCli(argv, { net: fakeNet(sc), nowMs: sc.nowMs });
  const line = assertRefused(r, frag);
  assert.deepEqual(filesUnder(e.records), []);
  assert.equal(r.net.reqs.length, 0, "refused before any request");
  return line;
}

describe("helper self-check: the reference factor gives the hand values of tests 8–10", () => {
  const f = async (table: Factors, sc: Scenario, region?: string) =>
    (await refPricing(sc, Buffer.from(jsonText(table)), region === undefined ? {} : { region }))
      .file.factor;
  it("0.25993 / 0.173287 / 0 / 0.837553 / 0.442252", async () => {
    assert.equal((await f(refFit(h8()), two())).log_f, 0.25993);
    assert.equal((await f(refFit(h8()), two({ source: SRC[413]! }), "R1")).log_f, 0.173287);
    assert.equal((await f(refFit(h8()), two({ source: SRC[413]! }), "none")).log_f, 0);
    assert.equal((await f(refFit(h9()), two({ det: mild }))).log_f, 0.837553);
    const lead = two({ nowMs: wsMs(two()) - (11 * H + 59 * 60_000) });
    assert.equal((await f(refFit(h8()), lead)).log_f, 0.442252);
  });
});

describe("test 11 (end to end): research parity of the factor on the real table", () => {
  it("Alyeska, 3-day mild window: station+region, station n 18, f 0.85 (2 dp)", async () => {
    const j = await factorRun(realHistory(), alyeska());
    assert.equal(j.forecast.band, "mild");
    assert.equal(j.factor.how, "station+region");
    assert.equal(j.factor.region, "AK-coastal");
    assert.equal(j.factor.station_n, 18);
    assert.equal(Math.round(j.factor.f * 100) / 100, 0.85);
  });
  it("unknown station, --region none: cold 1.23, mild 0.83 (2 dp, history v2)", async () => {
    const s413 = SRC[413]!;
    const c = await factorRun(realHistory(), alyeska({ source: s413, det: cold }), [], "none");
    assert.equal(c.factor.how, "pooled");
    assert.equal(Math.round(c.factor.f * 100) / 100, 1.23);
    const m = await factorRun(realHistory(), alyeska({ source: s413, det: mild }), [], "none");
    assert.equal(Math.round(m.factor.f * 100) / 100, 0.83);
  });
});

describe("test 8: factor from the fit vector (n_days 2, cold)", () => {
  it("s1 (in the table, region R1): log_f = (3·ln2 + 15·0.173287)/18 = 0.259930, f 1.2968", async () => {
    const j = await factorRun(h8(), two());
    assert.deepEqual(j.factor, {
      region: "R1",
      region_from: "table",
      how: "station+region",
      station_n: 3,
      station_band_log: LN2,
      region_band_log: 0.173287,
      same_day: false,
      log_f: 0.25993,
      f: 1.2968,
    });
    assert.deepEqual(j.residuals, {
      from: "pooled",
      values: [0, 0, 0, 0, 0, 0, LN2, LN2, LN2, LN2, LN2],
    });
  });
  it("--region equal to the table's region is accepted", async () => {
    const j = await factorRun(h8(), two(), [], "R1");
    assert.equal(j.factor.region_from, "table");
    assert.equal(j.factor.log_f, 0.25993);
  });
  it("an unknown station with --region R1 → 0.173287 (region), with --region none → 0 (pooled)", async () => {
    const sc = two({ source: SRC[413]! });
    const a = await factorRun(h8(), sc, [], "R1");
    assert.deepEqual(a.factor, {
      region: "R1",
      region_from: "flag",
      how: "region",
      station_n: 0,
      station_band_log: null,
      region_band_log: 0.173287,
      same_day: false,
      log_f: 0.173287,
      f: r4(Math.exp(0.173287)),
    });
    const b = await factorRun(h8(), sc, [], "none");
    assert.deepEqual(b.factor, {
      region: "none",
      region_from: "flag",
      how: "pooled",
      station_n: 0,
      station_band_log: null,
      region_band_log: 0,
      same_day: false,
      log_f: 0,
      f: 1,
    });
    assert.equal(b.residuals.from, "pooled");
  });
});

describe("§11.7 region refusals", () => {
  it("--region differing from the table's region for this station", async () => {
    const e = makeEnv(h8());
    await regionRefused(
      e,
      two(),
      "R2",
      "--region R2 differs from the table's region R1 for this station",
    );
    await regionRefused(
      e,
      two(),
      "none",
      "--region none differs from the table's region R1 for this station",
    );
  });
  it("a station not in the table needs --region", async () => {
    const e = makeEnv(h8());
    await regionRefused(
      e,
      two({ source: SRC[413]! }),
      null,
      "--region is required for a station not in the table",
    );
  });
  it("an unknown region names the known ones", async () => {
    const e = makeEnv(h8());
    const line = await regionRefused(
      e,
      two({ source: SRC[413]! }),
      "R9",
      "unknown region R9 (known: ",
    );
    assert.ok(line.includes("R1") && line.includes("R2") && line.includes("none"), line);
  });
});

describe("§11.14 A5: lookups (regression)", () => {
  for (const name of ["constructor", "pooled", "__proto__", "prototype"])
    it(`--region ${name} → refused before any request`, async () => {
      const e = makeEnv(h8());
      await regionRefused(e, two({ source: SRC[413]! }), name, "");
    });
  it("a region known to the table without rows for the window's n_days → refused before any request", async () => {
    // h8 (2-day rows: R1, R2) plus one 3-day row of a third region R3
    const h = history([
      ...h8().rows,
      row({ key: "nrcs-snotel:791:WA:SNTL", region: "R3", start: "2024-02-01", n_days: 3 }),
    ]);
    const e = makeEnv(h);
    await regionRefused(
      e,
      two({ source: SRC[413]! }),
      "R3",
      "region R3 has no rows for 2-day windows",
    );
  });
  it("a station whose table region has no rows for the window's n_days → refused before any request", async () => {
    // s1 (source 410) is in the table with region R3, but R3 has 3-day rows only
    const h = history([
      ...h8().rows.filter((r) => r.key !== S1),
      row({ key: S1, region: "R3", start: "2024-02-01", n_days: 3 }),
    ]);
    const e = makeEnv(h);
    await regionRefused(e, two(), null, "region R3 has no rows for 2-day windows");
  });
});

describe("test 9 / PO9: no stacking (s1's rows mild, mild band adj = ln 2 ≠ 0)", () => {
  it("helper self-check: h9's table has adj mild 0.693147, adj cold 0, R1 shrunk 0.173287", () => {
    const t = refFit(h9()).tables["2"]!;
    assert.equal(t.band.mild!.adj_log, LN2);
    assert.equal(t.band.cold!.adj_log, 0);
    assert.equal(t.regions["R1"]!.shrunk_log, 0.173287);
    assert.deepEqual(t.stations["nrcs-snotel:1103:AK:SNTL"]!.bands, {
      mild: { n: 3, median_log: LN2 },
    });
  });
  it("log_f uses RB = shrunk + adj_mild once, and s1's mild median unadjusted → 0.837553", async () => {
    const j = await factorRun(h9(), two({ det: mild }));
    const RB = 0.866434; // r6(0.173287 + 0.693147)
    const want = r6((3 * LN2 + 15 * RB) / 18); // 0.837553
    assert.equal(want, 0.837553);
    assert.equal(j.forecast.band, "mild");
    assert.equal(j.factor.region_band_log, RB);
    assert.equal(j.factor.station_band_log, LN2);
    assert.equal(j.factor.station_n, 3);
    assert.equal(j.factor.how, "station+region");
    assert.equal(j.factor.log_f, want);
    const stacked = r6((3 * (LN2 + LN2) + 15 * RB) / 18);
    assert.notEqual(
      j.factor.log_f,
      stacked,
      "the band adjustment must not be added to the station term",
    );
    assert.equal(j.factor.f, r4(Math.exp(want)));
  });
  it("a cold forecast for s1 (no cold rows of s1) → region-band value only, how `region`", async () => {
    const j = await factorRun(h9(), two());
    assert.equal(j.factor.station_n, 0);
    assert.equal(j.factor.station_band_log, null);
    assert.equal(j.factor.how, "region");
    assert.equal(j.factor.log_f, 0.173287); // shrunk R1 + adj cold 0
  });
  it("an unknown station in R1 with a mild forecast → RB = 0.866434 (band added once)", async () => {
    const j = await factorRun(h9(), two({ det: mild, source: SRC[413]! }), [], "R1");
    assert.equal(j.factor.log_f, 0.866434);
    assert.equal(j.factor.how, "region");
  });
});

describe("test 10: lead (P3.3) — lead_h = r2((ws − run_at)/3600), the rounded value is used", () => {
  const at = (msBefore: number) => {
    const sc = two();
    return two({ nowMs: wsMs(sc) - msBefore });
  };
  it("lead 11:59 → 11.98 h: +0.182322, same_day true", async () => {
    const j = await factorRun(h8(), at(11 * H + 59 * 60_000));
    assert.equal(j.lead_h, 11.98);
    assert.equal(j.factor.same_day, true);
    assert.equal(j.factor.log_f, 0.442252); // r6(0.25993033… + 0.182322)
    assert.deepEqual(j.warnings, []);
  });
  it("lead 12:00 → none", async () => {
    const j = await factorRun(h8(), at(12 * H));
    assert.equal(j.lead_h, 12);
    assert.equal(j.factor.same_day, false);
    assert.equal(j.factor.log_f, 0.25993);
  });
  it("lead 11:59:59 rounds to 12.00 h → not same day (stored = used)", async () => {
    const j = await factorRun(h8(), at(12 * H - 1000));
    assert.equal(j.lead_h, 12);
    assert.equal(j.factor.same_day, false);
  });
  it("lead 60:01 → a warning (not a block); 60:00 → none", async () => {
    const a = await factorRun(h8(), at(60 * H + 60_000));
    assert.equal(a.lead_h, 60.02);
    assert.equal(a.warnings.length, 1);
    assert.match(a.warnings[0]!, /lead/);
    assert.equal(a.decision, "open");
    const b = await factorRun(h8(), at(60 * H));
    assert.deepEqual(b.warnings, []);
  });
  it("run_at is the wall clock floored to whole seconds", async () => {
    const sc = two({ nowMs: Date.UTC(2026, 11, 1, 14, 45, 7, 999) });
    const j = await factorRun(h8(), sc);
    assert.equal(j.run_at, "2026-12-01T14:45:07Z");
    assert.equal(j.lead_h, 26.25);
  });
});
