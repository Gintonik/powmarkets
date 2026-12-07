// docs/pricing.md §11.14 A15 regression tests: one-day (24 h) windows. history.json v3 has n_days 1..4;
// fit emits table "1"; price prices a 1-day window with table "1"; 0- and 5-day windows are refused;
// attach and learn accept 1-day pricing files; PO8 for v3. Parity numbers for table "1" were computed
// independently (Python statistics.median on data/history.json v3, 2026-12-03) and are checked here
// against both the tool's fit and the reference refFit.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DATA_FACTORS,
  DATA_HISTORY,
  H,
  S1,
  SRC,
  alyeska,
  assertPricing,
  assertRefused,
  detSeries,
  fakeNet,
  filesUnder,
  fitModule,
  h8,
  history,
  instantMs,
  isoSec,
  jsonText,
  localText,
  makeEnv,
  marketRecord,
  norm,
  priceArgv,
  pricingFile,
  pricingName,
  realHistory,
  refFit,
  refPricing,
  row,
  runCli,
  windowHours,
  wsMs,
  weMs,
  type Factors,
  type History,
  type HistoryRow,
  type Scenario,
} from "../../helpers/pricing.ts";
import { CHAIN_FLAGS, chainRecord, mirrorChain } from "../../helpers/pricing-chain.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const e2 = (x: number) => Math.round(Math.exp(x) * 100) / 100;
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
/** A 1-day Alyeska window: 2026-12-02 08:00 → 2026-12-03 08:00 AKST. */
const oneDay = (o: Partial<Scenario> = {}): Scenario =>
  alyeska({ wsLocal: "2026-12-02 08:00", weLocal: "2026-12-03 08:00", ...o });

describe('A15: history v3 and table "1" (research parity, computed independently)', () => {
  it("helper self-check: data/history.json is v3 with 1539 rows, 304 of them 1-day", () => {
    const h = realHistory();
    assert.equal(h.version, 3);
    assert.equal(h.fitted_on, "2026-12-03");
    assert.equal(h.rows.length, 1539);
    assert.equal(h.rows.filter((r) => r.n_days === 1).length, 304);
  });
  it('helper self-check: the reference fit gives the independent numbers for table "1"', () => {
    const t = refFit(realHistory()).tables["1"]!;
    assert.equal(t.n, 304);
    assert.equal(e2(t.pooled_log), 1.1); // 1.0971
    assert.equal(e2(t.band.cold!.adj_log), 1.18); // 1.1803
    assert.equal(e2(t.band.mild!.adj_log), 0.78); // 0.7808
    assert.equal(e2(t.band.warm!.adj_log), 0.37); // 0.3737
    assert.equal(e2(t.regions["AK-coastal"]!.shrunk_log), 0.89); // 0.8916, n 71
    assert.equal(e2(t.regions["Hokkaido"]!.shrunk_log), 1.24); // 1.2401, n 4
  });
  it('fit emits table "1" with those numbers, equal to the reference fit', async () => {
    const f = norm((await fitModule()).fit(realHistory())) as Factors;
    assert.deepEqual(Object.keys(f.tables), ["1", "2", "3", "4"]);
    const t = f.tables["1"]!;
    assert.equal(t.n, 304);
    assert.equal(e2(t.pooled_log), 1.1);
    assert.equal(e2(t.band.cold!.adj_log), 1.18);
    assert.equal(e2(t.band.mild!.adj_log), 0.78);
    assert.equal(e2(t.regions["AK-coastal"]!.shrunk_log), 0.89);
    assert.equal(e2(t.regions["Hokkaido"]!.shrunk_log), 1.24);
    assert.deepEqual(f, norm(refFit(realHistory())));
  });
  it("PO8 for v3: data/factors.json deep-equals the reference fit of data/history.json", () => {
    assert.ok(existsSync(DATA_FACTORS));
    const factors = JSON.parse(readFileSync(DATA_FACTORS, "utf8")) as Factors;
    assert.equal(factors.version, 3, "factors.json is refitted from history v3");
    assert.deepEqual(
      factors,
      norm(refFit(JSON.parse(readFileSync(DATA_HISTORY, "utf8")) as History)),
    );
  });
});

describe("A15: the history validator and fit accept n_days 1, refuse 0 and 5", () => {
  const asDays = (n: number) => {
    const h = h8();
    return { ...h, rows: h.rows.map((r) => ({ ...r, n_days: n })) };
  };
  it('n_days 1 → fit writes table "1" (the test-8 vector with 1-day rows)', async () => {
    const d = makeTmpDir("a15-fit");
    const hist = join(d, "history.json");
    writeFileSync(hist, jsonText(asDays(1)));
    const out = join(d, "factors.json");
    const r = await runCli(["fit", "--history", hist, "--out", out]);
    assert.equal(r.code, 0, r.all);
    const f = JSON.parse(readFileSync(out, "utf8")) as Factors;
    assert.deepEqual(Object.keys(f.tables), ["1"]);
    assert.equal(f.tables["1"]!.regions["R1"]!.shrunk_log, 0.173287);
    assert.deepEqual(f, norm(refFit(asDays(1))));
  });
  for (const n of [0, 5])
    it(`n_days ${n} → refused \`the history is malformed\``, async () => {
      const d = makeTmpDir("a15-fit");
      const hist = join(d, "history.json");
      writeFileSync(hist, jsonText(asDays(n)));
      const out = join(d, "factors.json");
      assertRefused(
        await runCli(["fit", "--history", hist, "--out", out]),
        "the history is malformed",
      );
      assert.equal(existsSync(out), false);
    });
});

describe('A15: price prices a 1-day window with table "1"', () => {
  it('helper self-check: 24 window hours, table "1" in the reference table', () => {
    const sc = oneDay();
    assert.equal(windowHours(wsMs(sc), weMs(sc)).length, 24);
    assert.ok(refFit(realHistory()).tables["1"] !== undefined);
  });
  it('Alyeska 1-day: n_days 1, n_days_table "1", every value as the reference', async () => {
    const e = makeEnv();
    const sc = oneDay();
    const ref = await refPricing(sc, e.tableBytes);
    const r = await runCli(priceArgv(e, sc), { net: fakeNet(sc), nowMs: sc.nowMs });
    assert.equal(r.code, ref.exit, r.all);
    const j = pricingFile(e).json;
    assertPricing(j, ref.file);
    assert.equal(j.window.n_days, 1);
    assert.equal(j.table.n_days_table, "1");
    assert.equal(j.window.end, String(Date.UTC(2026, 11, 3, 17) / 1000));
  });
  it('unknown station, --region none, 1-day: f cold 1.295, mild 0.8566 (pooled × band, table "1")', async () => {
    // exp(r6(r6(pooled) + r6(adj))) from the independent computation: 1.2950 / 0.8566
    for (const [det, f] of [
      [cold, 1.295],
      [mild, 0.8566],
    ] as const) {
      const e = makeEnv();
      const sc = oneDay({ source: SRC[413]!, det });
      const r = await runCli([...priceArgv(e, sc), "--region", "none"], {
        net: fakeNet(sc),
        nowMs: sc.nowMs,
      });
      assert.ok(r.code === 0 || r.code === 3, r.all);
      const j = pricingFile(e).json;
      assert.equal(j.factor.how, "pooled");
      assert.equal(j.factor.f, f);
    }
  });
  it("a 1-day forecast under 10 cm is still blocked `small` (unchanged rule)", async () => {
    const e = makeEnv();
    const sc = oneDay({
      det: {
        ecmwf_ifs025: detSeries(0.4, 1, -3),
        gfs_seamless: detSeries(0.4, 1, -3),
        icon_seamless: detSeries(0.4, 1, -3),
        gem_seamless: detSeries(0.4, 1, -3),
      },
    }); // 24 × 0.4 cm = 96 mm
    const ref = await refPricing(sc, e.tableBytes);
    const r = await runCli(priceArgv(e, sc), { net: fakeNet(sc), nowMs: sc.nowMs });
    assert.equal(r.code, 3, r.all);
    assertPricing(pricingFile(e).json, ref.file);
    // §11.14 A25.3: on the mean P (all four models equal) its fair line is 5 in (114 mm): only `small` blocks
    assert.deepEqual(
      pricingFile(e).json.blocks.map((b) => b.code),
      ["small"],
    );
  });
  for (const [what, end] of [
    ["0-day (end = start)", "2026-12-02 08:00"],
    ["5-day", "2026-12-07 08:00"],
  ] as const)
    it(`a ${what} window → refused before any request`, async () => {
      const e = makeEnv();
      const sc = oneDay({ weLocal: end });
      const r = await runCli(priceArgv(e, sc), { net: fakeNet(sc), nowMs: sc.nowMs });
      assertRefused(r, "");
      assert.equal(r.net.reqs.length, 0);
      assert.deepEqual(filesUnder(e.records), []);
    });
});

// ---------------------------------------------------------------- attach and learn

const DAY = 86_400_000;
const TZ = "America/Anchorage";
const LEARN_NOW = Date.UTC(2026, 11, 20, 12);
const RULES = "cd".repeat(32);
/** 20 `Bulk` rows and one `Coast` row for S1, all 1-day. */
function flat1(): History {
  const rows: HistoryRow[] = [];
  // A25 (fixture change): the 20 Bulk rows are x = +ln 1.5 (obs 440 / fc 290) and x = -ln 1.5 (obs 190 / fc 290),
  // ten each, so the pooled median is 0 (log_f 0) and the residuals are {-ln 1.5 x10, 0, +ln 1.5 x10}: the mean P
  // is not a 0/1 step (with zero residuals every line ties at |P - 1/2| = 1/2 and the fair line would be 12 mm).
  for (let d = 1; d <= 20; d++)
    rows.push(
      row({
        key: "nrcs-snotel:518:CA:SNTL",
        region: "Bulk",
        start: `2024-01-${String(d).padStart(2, "0")}`,
        n_days: 1,
        fc_mean_mm: 290,
        obs_mm: d % 2 === 0 ? 440 : 190,
      }),
    );
  rows.push(row({ key: S1, region: "Coast", start: "2024-02-01", n_days: 1 }));
  return history(rows);
}

describe("A15: a 1-day pricing file attaches and is learned", () => {
  it("price → attach → settle → learn: one row with n_days 1", async () => {
    const e = makeEnv(flat1());
    for (const d of ["markets", "settlements"]) mkdirSync(join(e.records, d), { recursive: true });
    const ws = instantMs("2026-11-10 08:00", TZ);
    const we = ws + DAY;
    const now = ws - 26 * H;
    // §11.14 A25: the opening follows the four-model mean. ECMWF and GFS at 0.5 cm/h (120 mm), ICON and
    // GEM at 1 cm/h (240 mm) over 24 h: F 18.0 cm, T −0.5 (mild); with flat1's residuals {−ln 1.5, 0, +ln 1.5}
    // the adjusted totals are 116.7 (10), 180 (1) and 275 mm (10): P = 11/21 from 117 to 180 mm and 10/21 to
    // 275 mm (a tie, the lower line wins), so the fair line is 6 in (139 mm) at 52.38%, no block, OPEN.
    const sc = alyeska({
      wsLocal: localText(ws, TZ),
      weLocal: localText(we, TZ),
      nowMs: now,
      det: {
        ecmwf_ifs025: detSeries(0.5, 1, -0.5),
        gfs_seamless: detSeries(0.5, 1, -0.5),
        icon_seamless: detSeries(1, 1, -0.5),
        gem_seamless: detSeries(1, 1, -0.5),
      },
    });
    const pr = await runCli(priceArgv(e, sc), { net: fakeNet(sc), nowMs: now });
    assert.equal(pr.code, 0, pr.all);
    assert.deepEqual(
      (await refPricing(sc, e.tableBytes)).file.fair.line_mm,
      139,
      "helper: fair line 6 in (an OPEN run)",
    );
    const pricingPath = join(
      e.records,
      "pricing",
      pricingName(410, ws, we, Math.floor(now / 1000) * 1000),
    );
    assert.equal(
      (JSON.parse(readFileSync(pricingPath, "utf8")) as { window: { n_days: number } }).window
        .n_days,
      1,
    );
    // A19: the record points at the market's PDA on devnet (learn reads the result from the chain)
    const record = chainRecord(
      marketRecord({
        id: 4001,
        ws,
        we,
        wsLocal: localText(ws, TZ),
        weLocal: localText(we, TZ),
        writtenAt: isoSec(now + 600_000).replace("Z", ".000Z"),
        rulesHash: RULES,
      }),
    );
    writeFileSync(join(e.records, "markets", "4001.json"), jsonText(record));
    const ar = await runCli(
      [
        "attach",
        "--market",
        "4001",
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
    assert.equal(ar.code, 0, ar.all);
    const block = (
      JSON.parse(readFileSync(join(e.records, "markets", "4001.json"), "utf8")) as {
        pricing: { n_days: number; F_mm: number; band: string };
      }
    ).pricing;
    assert.equal(block.n_days, 1);
    writeFileSync(
      join(e.records, "settlements", "4001.json"),
      jsonText({
        kind: "pow.settle-manual/1",
        cluster: record["cluster"],
        program_id: record["program_id"],
        market: record["market"],
        market_id: "4001",
        state: "landed",
        rules_version: "v4",
        rules_hash: RULES,
        outcome: "YES",
        threshold_mm: 200,
        value_mm: 260,
        observed_until: String(we / 1000),
        nonce: "1",
        days: [],
        series_text: "",
        raw_data_hash: "00".repeat(32),
        evidence: [],
        signers: ["SignerA", "SignerB"],
        fee_payer: "Keeper",
        tx: "SigSettle",
        dispute_deadline: String(LEARN_NOW / 1000 - 3600),
        written_at: "2026-12-10T00:00:00.000Z",
      }),
    );
    const out = join(e.dir, "out");
    mkdirSync(out);
    const r = await runCli(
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
      // A19: the chain mirrors the settle-manual record (settled by hand, the record agreeing)
      { nowMs: LEARN_NOW, chain: await mirrorChain(e.records) },
    );
    assert.equal(r.code, 0, r.all);
    const h = JSON.parse(readFileSync(join(out, "history.json"), "utf8")) as History;
    const want = row({
      origin: "market:4001",
      key: S1,
      region: "Coast",
      start: "2026-11-10",
      n_days: 1,
      band: block.band as HistoryRow["band"],
      fc_mean_mm: block.F_mm,
      obs_mm: 260,
    });
    assert.deepEqual(
      h.rows.filter((x) => x.origin === "market:4001"),
      [want],
    );
    const f: unknown = JSON.parse(readFileSync(join(out, "factors.json"), "utf8"));
    assert.deepEqual(f, norm(refFit(h)));
  });
});
