// docs/pricing.md §11.3.3, §11.4.10, §11.14 A4 and §11.10 test 17: `learn` adds every settled,
// never-disputed, landed YES/NO market past its dispute deadline (with F ≥ 100) to the history, refits,
// prints the diff and FLAGs any region moved by more than 20 %. PO12 (learning), PO3 (writes only the
// outputs). Since A4 learn re-derives each market from its pricing file, so the records here are made by
// the tool's own `price` and `attach` (offline, synthetic bodies); the expected history is built by hand
// from the spec and its expected fit by the independent reference refFit.
// A19: the settled result comes from the Market account on chain (injected reader, oracle/test/helpers/
// pricing-chain.ts); a settle-manual record is only a cross-check, so the eligibility table below is decided by
// the chain (status, outcome, dispute, value, observed_until) and by agreement of the record when there is one.
// The detailed A19 cases are in a19.test.ts.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CHAIN_FLAGS,
  FakeChain,
  agreeing,
  chainFields,
  chainRecord,
  disputed,
  putMarket,
  sec,
  yesReport,
  type MarketFields,
} from "../../helpers/pricing-chain.ts";
import {
  H,
  S1,
  alyeska,
  assertRefused,
  defaultDet,
  fakeNet,
  filesUnder,
  history,
  instantMs,
  isoSec,
  jsonText,
  localText,
  makeEnv,
  marketRecord,
  norm,
  priceArgv,
  pricingName,
  refFit,
  row,
  runCli,
  sha256hex,
  ymd,
  type DetModel,
  type DetSeries,
  type Env,
  type History,
  type HistoryRow,
  type RunResult,
} from "../../helpers/pricing.ts";

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const RULES = "cd".repeat(32);
const MANUAL = "manual: priced by research/pricing/price_now.py";
const TZ = "America/Anchorage";
const DAY = 86_400_000;

type Det = Record<DetModel, DetSeries>;
const firstHour = (cm: number, precip = 1, temp = -0.5): Det => {
  const s: DetSeries = { snow: (i) => (i === 0 ? cm : 0), precip: () => precip, temp: () => temp };
  return { ecmwf_ifs025: s, gfs_seamless: s, icon_seamless: s, gem_seamless: s };
};
const noPrecip = (): Det => {
  const s: DetSeries = { snow: () => 0.5, precip: () => 0, temp: () => 1 };
  return { ecmwf_ifs025: s, gfs_seamless: s, icon_seamless: s, gem_seamless: s };
};

interface Market {
  id: number;
  /** window start = 2026-11-03 08:00 AKST + k days (3-day windows, distinct per market) */
  k: number;
  det?: Det;
  /** chain field overrides (default: finalized, undisputed NO of 120 mm); null = no account */
  chain?: ((b: Built) => Partial<MarketFields>) | null;
  /** overrides of an agreeing settle-manual record; absent = no record (an automatic settlement) */
  settle?: Record<string, unknown>;
  /** top-level overrides of the market record (written before attach) */
  record?: Record<string, unknown>;
  /** edits after attach */
  after?: (m: Built) => void;
  /** no attach (no `pricing` block) */
  noBlock?: boolean;
}
interface Built {
  id: number;
  ws: number;
  we: number;
  recordPath: string;
  pricingPath: string;
  record: Record<string, unknown>;
}
/** 08:00 local (AKST; all windows after the 2026-11-01 DST end) on 2026-11-03 + k days. */
const wsOf = (k: number) => instantMs(`${ymd(Date.UTC(2026, 10, 3) + k * DAY)} 08:00`, TZ);
const startOf = (k: number) => localText(wsOf(k), TZ).slice(0, 10);

interface Setup {
  e: Env;
  out: string;
  h: History;
  built: Map<number, Built>;
  chain: FakeChain;
}
/** Prices (tool), records and attaches (tool) every market, puts its Market account on the fake chain and
 * writes its settle-manual record if the market has one. */
async function setup(h: History, markets: Market[]): Promise<Setup> {
  const e = makeEnv(h);
  mkdirSync(join(e.records, "markets"), { recursive: true });
  mkdirSync(join(e.records, "settlements"), { recursive: true });
  const built = new Map<number, Built>();
  const chain = new FakeChain();
  for (const m of markets) {
    const ws = wsOf(m.k);
    const we = ws + 3 * DAY;
    const now = ws - 26 * H - 15 * 60_000;
    const sc = alyeska({
      wsLocal: localText(ws, TZ),
      weLocal: localText(we, TZ),
      nowMs: now,
      det: m.det ?? defaultDet(),
    });
    const pr = await runCli(priceArgv(e, sc), { net: fakeNet(sc), nowMs: now });
    assert.ok(pr.code === 0 || pr.code === 3, `price ${m.id}:\n${pr.all}`);
    const pricingPath = join(
      e.records,
      "pricing",
      pricingName(410, ws, we, Math.floor(now / 1000) * 1000),
    );
    assert.ok(existsSync(pricingPath), pricingPath);
    const record = {
      ...chainRecord(
        marketRecord({
          id: m.id,
          ws,
          we,
          wsLocal: localText(ws, TZ),
          weLocal: localText(we, TZ),
          writtenAt: isoSec(now + 600_000).replace("Z", ".000Z"),
          rulesHash: RULES,
        }),
      ),
      ...m.record,
    };
    const recordPath = join(e.records, "markets", `${m.id}.json`);
    writeFileSync(recordPath, jsonText(record));
    if (m.noBlock !== true) {
      const ar = await runCli(
        [
          "attach",
          "--market",
          String(m.id),
          "--pricing",
          pricingPath,
          "--records",
          e.records,
          "--table",
          e.table,
        ],
        { nowMs: now + 700_000 },
      );
      assert.equal(ar.code, 0, `attach ${m.id}:\n${ar.all}`);
    }
    const b: Built = { id: m.id, ws, we, recordPath, pricingPath, record };
    built.set(m.id, b);
    if (m.chain !== null) {
      const f: MarketFields = chainFields({ id: m.id, ws, we }, m.chain?.(b) ?? {});
      await putMarket(chain, record["market"] as string, f);
      if (m.settle !== undefined)
        writeFileSync(
          join(e.records, "settlements", `${m.id}.json`),
          jsonText(agreeing(record, f, m.settle)),
        );
    }
    m.after?.(b);
  }
  const out = join(e.dir, "out");
  mkdirSync(out);
  return { e, out, h, built, chain };
}
const learn = (
  s: Setup,
  extra: string[] = [],
  out = s.out,
  hist = s.e.history,
  table = s.e.table,
) =>
  runCli(
    [
      "learn",
      "--records",
      s.e.records,
      "--history",
      hist,
      "--table",
      table,
      "--out-dir",
      out,
      ...CHAIN_FLAGS,
      ...extra,
    ],
    { nowMs: NOW, chain: s.chain.copy() },
  );
/** The market row learn builds (§11.4.10 step 3): F 225.0 and band mild for the default forecast. */
const mrow = (id: number, k: number, obs: number, o: Partial<HistoryRow> = {}): HistoryRow =>
  row({
    origin: `market:${id}`,
    key: S1,
    region: "Coast",
    start: startOf(k),
    n_days: 3,
    band: "mild",
    fc_mean_mm: 225,
    obs_mm: obs,
    ...o,
  });
/** 20 `Bulk` rows (x = 0), 1 `Coast` row for S1 (x = 0); a manual row; a stale market row in `Gone`. */
function baseHistory(): History {
  const rows: HistoryRow[] = [];
  for (let d = 1; d <= 20; d++)
    rows.push(
      row({
        key: "nrcs-snotel:518:CA:SNTL",
        region: "Bulk",
        start: `2024-01-${String(d).padStart(2, "0")}`,
        n_days: 3,
      }),
    );
  rows.push(row({ key: S1, region: "Coast", start: "2024-02-01", n_days: 3 }));
  rows.push(
    row({
      origin: "market:1",
      key: "nrcs-snotel:954:AK:SNTL",
      region: "Man",
      start: "2026-11-02",
      n_days: 3,
      band: "mild",
      fc_mean_mm: 248.8,
      obs_mm: 300,
      note: MANUAL,
    }),
  );
  rows.push(
    row({
      origin: "market:1099",
      key: "nrcs-snotel:909:WA:SNTL",
      region: "Gone",
      start: "2026-10-01",
      n_days: 3,
      obs_mm: 50,
    }),
  );
  return history(rows);
}
const kept = (h: History) =>
  h.rows.filter((r) => r.origin === "research" || r.note?.startsWith("manual:") === true);

const NOT_FINAL = "not finalized";
const REC = "the settlement record differs from the chain: ";
const CHAIN = "the chain market differs from the record: ";
const VOID = "void (resolves 50/50: each YES and NO share pays 50¢)";
const atEnd = (b: Built): bigint => sec(b.we);
const ELIGIBILITY: Market[] = [
  { id: 1010, k: 0 }, // auto-settled (no settlement record): learned from the chain, NO 120
  {
    id: 1011,
    k: 1,
    chain: (b) => ({ ...yesReport(250, atEnd(b)), status: "Proposed", outcome: null }),
  },
  {
    id: 1012,
    k: 2,
    chain: (b) => ({
      ...yesReport(250, atEnd(b)),
      ...disputed(b),
      status: "Disputed",
      outcome: null,
    }),
  },
  { id: 1013, k: 3, settle: { tx: null } }, // A19.3: `tx` is no longer checked → learned (hand)
  { id: 1014, k: 4, settle: { dispute_deadline: null } }, // nor the deadline → learned (hand)
  { id: 1015, k: 5, chain: (b) => disputed(b) }, // upheld dispute without a record
  { id: 1016, k: 6, chain: (b) => disputed(b), settle: {} }, // upheld dispute + agreeing record: still skipped
  { id: 1017, k: 7, settle: { dispute: { by: "x" } } }, // an extra key no longer excludes → learned
  { id: 1018, k: 8, chain: (b) => yesReport(300, atEnd(b)) },
  { id: 1019, k: 9, chain: (b) => yesReport(250, sec(b.ws) + 2n * 86_400n) }, // early YES: partial
  { id: 1020, k: 10, det: firstHour(9.99) }, // F 99.9
  { id: 1021, k: 11, settle: { rules_hash: "ef".repeat(32) } },
  {
    id: 1022, // no-data void
    k: 12,
    chain: () => ({
      outcome: "Void",
      reportOutcome: null,
      reportValueMm: 0,
      reportObservedUntil: 0n,
    }),
  },
  { id: 1023, k: 13, chain: (b) => yesReport(4001, atEnd(b)) },
  { id: 1024, k: 14, chain: (b) => ({ marketId: BigInt(b.id + 1) }) },
  { id: 1025, k: 15, chain: null }, // no account on chain
  { id: 1026, k: 16, record: { cluster: "localnet" } },
  { id: 1027, k: 17, settle: { value_mm: 12.5 } },
  { id: 1028, k: 18, chain: () => ({ thresholdMm: 250 }) },
  { id: 1029, k: 19, noBlock: true }, // no pricing block: not a candidate
  // §11.14 A4
  {
    id: 1030,
    k: 20,
    after: (b) => {
      const r = JSON.parse(readFileSync(b.recordPath, "utf8")) as { pricing: { F_mm: number } };
      r.pricing.F_mm = 300;
      writeFileSync(b.recordPath, jsonText(r));
    },
  },
  { id: 1031, k: 21, chain: (b) => yesReport(120, atEnd(b)) }, // YES but value < threshold
  { id: 1032, k: 22, chain: (b) => ({ reportObservedUntil: sec(b.ws) + 86_400n }) }, // early NO
  { id: 1033, k: 23, det: noPrecip() }, // band null
  { id: 1034, k: 24, settle: { market: "SomeOtherMarket1111111111111111111111111111" } },
  { id: 1035, k: 25, settle: { cluster: "localnet" } },
  { id: 1036, k: 26, chain: () => ({ rulesHash: Buffer.from("ef".repeat(32), "hex") }) },
  {
    id: 1037,
    k: 27,
    after: (b) => {
      writeFileSync(b.pricingPath, `${readFileSync(b.pricingPath, "utf8")}\n`);
    },
  },
  { id: 1038, k: 28, chain: () => ({ reportValueMm: 300 }) }, // NO but value ≥ threshold
];
/** Skipped markets and a fragment of the printed reason (a RegExp where the spec names none). */
const SKIPPED: Record<number, string | RegExp> = {
  1011: NOT_FINAL,
  1012: NOT_FINAL,
  1015: "disputed; value not ruled on",
  1016: "disputed; value not ruled on",
  1020: /./,
  1021: `${REC}rules_hash`,
  1022: VOID,
  1023: /value/i,
  1024: `${CHAIN}market_id`,
  1025: "no market account on chain",
  1026: "market record is for another cluster",
  1027: `${REC}value_mm`,
  1028: `${CHAIN}threshold_mm`,
  1030: /./,
  1031: /value/i,
  1032: "observed_until outside the window",
  1033: /./,
  1034: `${REC}market`,
  1035: `${REC}cluster`,
  1036: `${CHAIN}rules_hash`,
  1037: /./,
  1038: /value/i,
};
/** Learned: 1010 (auto, NO 120), 1013/1014/1017 (hand, NO 120), 1018 (YES 300), 1019 (early YES). */
const LEARNED = [1010, 1013, 1014, 1017, 1018, 1019];
const want = (h: History): History =>
  history(
    [
      ...kept(h),
      ...[1010, 1013, 1014, 1017].map((id) => mrow(id, id - 1010, 120)),
      mrow(1018, 8, 300),
      mrow(1019, 9, 250, { partial: true }),
    ],
    2,
    ymd(NOW),
  );
let shared: Promise<Setup> | null = null;
/** The eligibility records are built once (read-only for the tests that use them). */
const eligibility = (): Promise<Setup> => (shared ??= setup(baseHistory(), ELIGIBILITY));
const freshOut = (s: Setup, name: string): string => {
  const d = join(s.e.dir, name);
  mkdirSync(d);
  return d;
};

describe("test 17 + §11.14 A4: learn — eligibility (PO12)", () => {
  it("only the markets the chain settles (and any record agrees with) become rows; early YES partial", async () => {
    const s = await eligibility();
    const out = freshOut(s, "o-rows");
    const r = await learn(s, [], out);
    assert.equal(r.code, 0, r.all);
    assert.equal(readFileSync(join(out, "history.json"), "utf8"), jsonText(want(s.h)));
    const f: unknown = JSON.parse(readFileSync(join(out, "factors.json"), "utf8"));
    assert.deepEqual(f, norm(refFit(want(s.h))));
  });
  it("every skipped market is printed with its reason; `dropped market 1099`", async () => {
    const s = await eligibility();
    const r = await learn(s, [], freshOut(s, "o-skips"));
    assert.equal(r.code, 0, r.all);
    const missing = Object.entries(SKIPPED)
      .filter(
        ([id, why]) =>
          !r.all
            .split("\n")
            .some(
              (l) =>
                new RegExp(`\\b${id}\\b`).test(l) &&
                (typeof why === "string" ? l.includes(why) : why.test(l)),
            ),
      )
      .map(([id, why]) => `${id}: ${String(why)}`);
    assert.deepEqual(missing, [], r.all);
    assert.ok(r.all.includes("dropped market 1099"), r.all);
  });
  it("A4: a region that disappears (`Gone`, only in the dropped market row) is FLAGged", async () => {
    const s = await eligibility();
    const r = await learn(s, [], freshOut(s, "o-gone"));
    assert.ok(
      r.all.split("\n").some((l) => l.includes("FLAG") && l.includes("Gone")),
      r.all,
    );
  });
  it("A4: `rows added` lists only ids not already in the input history", async () => {
    const s = await eligibility();
    const out1 = freshOut(s, "o-first");
    const r1 = await learn(s, [], out1);
    assert.equal(r1.code, 0, r1.all);
    const added1 = r1.all
      .split("\n")
      .filter((l) => /rows added/i.test(l))
      .join("\n");
    for (const id of LEARNED) assert.ok(added1.includes(String(id)), r1.all);
    // second run on the first run's outputs: nothing is new
    const r2 = await learn(
      s,
      [],
      freshOut(s, "o-second"),
      join(out1, "history.json"),
      join(out1, "factors.json"),
    );
    assert.equal(r2.code, 0, r2.all);
    const added2 = r2.all
      .split("\n")
      .filter((l) => /rows added/i.test(l))
      .join("\n");
    for (const id of LEARNED) assert.ok(!added2.includes(String(id)), r2.all);
  });
  it("version + 1, fitted_on = the injected UTC date; one row per market id", async () => {
    const s = await eligibility();
    const out = freshOut(s, "o-version");
    assert.equal((await learn(s, [], out)).code, 0);
    const h = JSON.parse(readFileSync(join(out, "history.json"), "utf8")) as History;
    assert.equal(h.version, 2);
    assert.equal(h.fitted_on, "2026-12-20");
    const ids = h.rows.filter((x) => x.origin.startsWith("market:")).map((x) => x.origin);
    assert.equal(ids.length, new Set(ids).size);
  });
  it("the hand-added `manual:` row for market 1 is kept unchanged", async () => {
    const s = await eligibility();
    const out = freshOut(s, "o-manual");
    assert.equal((await learn(s, [], out)).code, 0);
    const h = JSON.parse(readFileSync(join(out, "history.json"), "utf8")) as History;
    assert.deepEqual(
      h.rows.filter((x) => x.origin === "market:1"),
      baseHistory().rows.filter((x) => x.origin === "market:1"),
    );
  });
  it("rerun → same output bytes", async () => {
    const s = await eligibility();
    const a = freshOut(s, "o-a");
    const b = freshOut(s, "o-b");
    assert.equal((await learn(s, [], a)).code, 0);
    assert.equal((await learn(s, [], b)).code, 0);
    for (const f of ["history.json", "factors.json"])
      assert.equal(readFileSync(join(b, f), "utf8"), readFileSync(join(a, f), "utf8"), f);
  });
  it("PO12/PO3: inputs and records never overwritten; only the two outputs written", async () => {
    const s = await eligibility();
    const snap = () =>
      Object.fromEntries(
        [...filesUnder(s.e.records).map((f) => join(s.e.records, f)), s.e.history, s.e.table].map(
          (f) => [f, sha256hex(readFileSync(f))],
        ),
      );
    const before = snap();
    const out = freshOut(s, "o-po12");
    assert.equal((await learn(s, [], out)).code, 0);
    assert.deepEqual(snap(), before);
    assert.deepEqual(filesUnder(out), ["factors.json", "history.json"]);
  });
  it("--dry-run prints the diff and writes nothing", async () => {
    const s = await eligibility();
    const out = freshOut(s, "o-dry");
    const r = await learn(s, ["--dry-run"], out);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(filesUnder(out), []);
    assert.ok(r.out.length > 0);
  });
  it("prints the count of learned markets and their Brier score", async () => {
    const s = await eligibility();
    const r = await learn(s, [], freshOut(s, "o-brier"));
    assert.ok(/brier/i.test(r.all), r.all);
  });
});

describe("test 17: learn — market 1 both hand-added and attached", () => {
  it("a `pricing` block on market 1 as well → refused `market 1 is both hand-added and attached`", async () => {
    const s = await setup(baseHistory(), [{ id: 1, k: 40 }]);
    assertRefused(await learn(s), "market 1 is both hand-added and attached");
    assert.deepEqual(filesUnder(s.out), []);
  });
});

describe("test 17: learn — FLAG for a region move > 20 %", () => {
  /** 20 Bulk rows and one Coast row, all x = 0: Coast exp(shrunk) = 1.00. */
  const flatHistory = (): History =>
    history(baseHistory().rows.filter((r) => r.origin === "research"));
  /** Two YES markets with F 190 and obs y: Coast = [0, y', y'] → shrunk = ln((y+10)/200)/6. */
  const two = (obs: number): Market[] =>
    [2001, 2002].map((id, i) => ({
      id,
      k: 50 + i,
      det: firstHour(19),
      chain: (b: Built) => yesReport(obs, sec(b.we)),
    }));
  const flagLines = (r: RunResult) => r.all.split("\n").filter((l) => l.includes("FLAG"));
  it("Coast 1.00 → 1.21 (obs 616: ln 3.13 / 6 = 0.190172) → FLAG naming the region", async () => {
    const s = await setup(flatHistory(), two(616));
    const r = await learn(s);
    assert.equal(r.code, 0, r.all);
    const f = JSON.parse(readFileSync(join(s.out, "factors.json"), "utf8")) as ReturnType<
      typeof refFit
    >;
    assert.equal(f.tables["3"]!.regions["Coast"]!.shrunk_log, 0.190172);
    const fl = flagLines(r);
    assert.ok(
      fl.some((l) => l.includes("Coast")),
      r.all,
    );
    assert.ok(!fl.some((l) => l.includes("Bulk")), r.all);
  });
  it("Coast 1.00 → 1.20 (obs 586: ln 2.98 / 6 = 0.181987) → no FLAG", async () => {
    const s = await setup(flatHistory(), two(586));
    const r = await learn(s);
    assert.equal(r.code, 0, r.all);
    const f = JSON.parse(readFileSync(join(s.out, "factors.json"), "utf8")) as ReturnType<
      typeof refFit
    >;
    assert.equal(f.tables["3"]!.regions["Coast"]!.shrunk_log, 0.181987);
    assert.deepEqual(flagLines(r), []);
  });
});

describe("test 17: learn — refusals", () => {
  it("--table that is not the fit of --history → refused", async () => {
    const s = await setup(baseHistory(), []);
    const other = history(baseHistory().rows.filter((r) => r.region !== "Man"));
    writeFileSync(s.e.table, jsonText(refFit(other)));
    assertRefused(await learn(s), "the table is not the fit of this history");
    assert.deepEqual(filesUnder(s.out), []);
  });
  it("outputs equal to inputs → refused; an existing output → refused", async () => {
    const s = await setup(baseHistory(), []);
    const inDir = join(s.e.dir, "tbl");
    const r = await learn(s, [], inDir);
    assert.equal(r.code, 2, r.all);
    assert.ok(/output would overwrite an input|already exists/.test(r.all), r.all);
    assert.equal(readFileSync(s.e.history, "utf8"), jsonText(s.h));
    writeFileSync(join(s.out, "factors.json"), "{}\n");
    assertRefused(await learn(s), `output ${join(s.out, "factors.json")} already exists`);
    assert.equal(existsSync(join(s.out, "history.json")), false);
  });
  it("A10: --out-dir must be an existing directory", async () => {
    const s = await setup(baseHistory(), []);
    assertRefused(
      await learn(s, [], join(s.e.dir, "nope")),
      "--out-dir must be an existing directory",
    );
  });
  it("a history with a 201-character note or a TAB in a note → `the history is malformed`", async () => {
    for (const note of ["m".repeat(201), "manual:\tx"]) {
      const h = baseHistory();
      const bad = { ...h, rows: h.rows.map((r) => (r.origin === "market:1" ? { ...r, note } : r)) };
      const s = await setup(h, []);
      writeFileSync(s.e.history, jsonText(bad));
      assertRefused(await learn(s), "the history is malformed");
    }
  });
  it("flags: missing --out-dir, unknown flag → refused", async () => {
    const s = await setup(baseHistory(), []);
    assertRefused(
      await runCli(
        [
          "learn",
          "--records",
          s.e.records,
          "--history",
          s.e.history,
          "--table",
          s.e.table,
          ...CHAIN_FLAGS,
        ],
        { nowMs: NOW, chain: s.chain.copy() },
      ),
      "missing required flag --out-dir",
    );
    assertRefused(await learn(s, ["--now", "1"]), "unknown flag --now");
  });
});
