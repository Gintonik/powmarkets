// docs/oracle.md §20.10 phase 2 (supersedes the phase-1 "refused: depth settlement is phase 2" test):
// settle-manual on a DEPTH_GAIN (rules v4) market. `--anchor "YYYY-MM-DD HH:MM"=<value><unit>` (local,
// repeatable) replaces `--day`; days d_i from windowDays, anchors a_0 … a_N; each day's rise from two
// consecutive anchors (20 mm floor; > 1000 mm refused); YES needs exactly a_0 … a_k for the smallest k
// reaching the threshold, NO needs all a_0 … a_N; series POWOBS/3 (§20.3 item 8) and raw_data_hash =
// its sha256; the rules rebuild offers exactly one v4 candidate for a DEPTH_GAIN entry (O40);
// `--day` on v4 and `--anchor` on v2/v3 are refused. Run end to end with the fake chain (the report
// lands on the market) so the tests do not depend on the planner's argument shapes. Fixture sources:
// 40 (Alyeska-like, America/Anchorage, in) and 42 (JMA-like, Asia/Tokyo, cm).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { runSettleManual } from "../../../src/admin/settle-manual.ts";
import * as rulesModule from "../../../src/rules.ts";
import { buildRulesText, rulesHash, type RulesInput } from "../../../src/rules.ts";
import type { MarketAccount } from "../../../../services/common/src/types.ts";
import { pdas } from "../../../../services/common/test/helpers/program.ts";
import {
  FakeChain,
  G1,
  IDL_PATH,
  chainConfig,
  makeMarket,
  makeRoles,
  readJson,
  refusedLine,
  runTool,
  writeAdminConfig,
  writeFileIn,
  type RunResult,
} from "../../helpers/admin.ts";
import {
  D40,
  depthDoc,
  depthEntry,
  utahDoc,
  writeDepthSources,
  type Doc,
} from "../../helpers/depth.ts";
import { FIXTURES } from "../../helpers/paths.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const depthResort = (
  rulesModule as unknown as { depthResort: (r: string, s: string, e: number) => string }
).depthResort;
const roles = makeRoles("admin-settle-v4-keys");
const ID = 123n;
const ADDR = pdas.market(ID)[0];
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

interface Src {
  id: number;
  ws: bigint;
  we: bigint;
  tz: string;
  resort: () => string;
  name: string;
  url: string;
  a: (d: number) => bigint;
}
/** Source 40: 2026-12-10 08:00 → 2026-12-13 08:00 AKST (UTC−9); anchors at 17:00Z. */
const S40: Src = {
  id: 40,
  ws: D40.windowStart,
  we: D40.windowEnd,
  tz: "America/Anchorage",
  resort: () => depthResort("Alyeska", "NRCS SNOTEL Example Mid", 457),
  name: "NRCS SNOTEL Example Mid (AK), hourly snow depth SNWD",
  url: "https://wcc.sc.egov.usda.gov/nwcc/site/9999",
  a: (d: number) => BigInt(Date.UTC(2026, 11, d, 17) / 1000),
};
/** Source 42: 2026-12-10 08:00 → 2026-12-12 08:00 JST (UTC+9); anchors at 23:00Z the day before. */
const S42: Src = {
  id: 42,
  ws: BigInt(Date.UTC(2026, 11, 9, 23) / 1000),
  we: BigInt(Date.UTC(2026, 11, 11, 23) / 1000),
  tz: "Asia/Tokyo",
  resort: () => depthResort("Kurodake", "JMA AMeDAS Example 99999", 640),
  name: "JMA AMeDAS Example (99999), hourly snow depth",
  url: "https://www.jma.go.jp/bosai/amedas/#amdno=99999",
  a: (d: number) => BigInt(Date.UTC(2026, 11, d - 1, 23) / 1000),
};

function v4Text(s: Src, threshold: number): string {
  const input: RulesInput & { depth: { dayBoundary: string } } = {
    marketId: ID,
    resort: s.resort(),
    thresholdMm: threshold,
    windowStart: s.ws,
    windowEnd: s.we,
    tz: s.tz,
    sourceId: s.id,
    sourceName: s.name,
    sourceUrl: s.url,
    disputeWindowS: 43_200n,
    disputeBond: 5_000_000n,
    depth: { dayBoundary: "08:00" },
  };
  return buildRulesText(input);
}
function market(s: Src, threshold: number, over: Partial<MarketAccount> = {}): MarketAccount {
  return makeMarket({
    market_id: ID,
    source_id: s.id,
    window_start: s.ws,
    window_end: s.we,
    threshold_mm: threshold,
    rules_hash: rulesHash(v4Text(s, threshold)),
    dispute_window: 43_200n,
    dispute_bond: 5_000_000n,
    status: "Trading",
    ...over,
  });
}

interface Env {
  rec: string;
  chain: FakeChain;
  run: (flags: string[]) => Promise<RunResult>;
}
function env(m: MarketAccount, now: bigint, doc: Doc = depthDoc()): Env {
  const d = makeTmpDir("admin-settle-v4");
  const f = writeDepthSources(d, doc);
  const cfg = writeAdminConfig(d, roles);
  const rec = join(d, "records");
  const ev = writeFileIn(
    join(d, "saved"),
    "20261213T180000Z.body",
    "# saved station body\nDate,Snow Depth (in)\n2026-12-13 08:00,52\n",
  );
  const c = new FakeChain(chainConfig(roles), now);
  c.putMarket(m, ADDR);
  c.sol.set(roles.keeper.keypair.publicKey.toBase58(), 1_000_000_000n);
  const base = [
    "--config",
    cfg,
    "--idl",
    IDL_PATH,
    "--sources",
    f.sources,
    "--records-dir",
    rec,
    "--market",
    ADDR.toBase58(),
    "--evidence",
    ev,
    "--oracle-key",
    roles.oracle[1]!.path,
    "--oracle-key",
    roles.oracle[0]!.path,
    "--fee-payer",
    roles.keeper.path,
  ];
  return {
    rec,
    chain: c,
    run: (flags) => runTool(runSettleManual, [...base, ...flags], { chain: c, answers: ["yes"] }),
  };
}
const anchorFlags = (xs: string[]) => xs.flatMap((x) => ["--anchor", x]);
const series = (sourceId: number, hash: string, lines: string[]) =>
  `POWOBS/3\nsource_id=${sourceId}\nrules_hash=${hash}\n${lines.map((l) => `${l}\n`).join("")}`;

/** Exit 0, one proposal landed; returns the market and the settlement record. */
function landed(e: Env, r: RunResult) {
  assert.equal(r.code, 0, r.all);
  assert.equal(e.chain.sends.length, 1);
  const m = e.chain.getMarket(ADDR);
  assert.equal(m.status, "Proposed");
  const rec = readJson(join(e.rec, "settlements", `${ID}.json`));
  return { m, rec };
}
function refusedRun(e: Env, r: RunResult, frag?: string): string {
  assert.equal(r.code, 2, r.all);
  const line = refusedLine(r);
  if (frag !== undefined) assert.ok(line.includes(frag), `"${frag}" not in: ${line}`);
  assert.equal(e.chain.sends.length, 0, "nothing sent");
  return line;
}

describe("v4 rules for the fixtures", () => {
  it("source 40 at 250 mm hashes to the create-market golden (create-depth-v4)", () => {
    assert.equal(hex(rulesHash(v4Text(S40, 250))), D40.hash());
    assert.equal(v4Text(S40, 250), D40.text());
  });
});

// ---------------------------------------------------------------- the §20.3 worked example on 40

describe("settle-manual v4 on source 40 (Alyeska-like): the §20.3 worked example", () => {
  const NOW = S40.we + 3_600n;
  const A = [
    "2026-12-10 08:00=820mm",
    "2026-12-11 08:00=1180mm",
    "2026-12-12 08:00=1120mm",
    "2026-12-13 08:00=1310mm",
  ];
  it("threshold 600 mm: NO with all four anchors, 550 mm, observed_until = window_end, POWOBS/3", async () => {
    const e = env(market(S40, 600), NOW);
    const { m, rec } = landed(e, await e.run(anchorFlags(A)));
    const h = hex(rulesHash(v4Text(S40, 600)));
    const text = series(40, h, [
      "2026-12-11,360,40,820,1180",
      "2026-12-12,0,40,1180,1120",
      "2026-12-13,190,40,1120,1310",
    ]);
    assert.equal(m.report_outcome, "No");
    assert.equal(m.report_value_mm, 550);
    assert.equal(m.report_observed_until, S40.we);
    assert.equal(hex(m.report_raw_data_hash), sha(text));
    assert.equal(rec["series_text"], text);
    assert.equal(rec["raw_data_hash"], sha(text));
    assert.equal(rec["rules_version"], "v4");
    assert.equal(rec["outcome"], "NO");
  });
  it("threshold 500 mm: YES at the day-3 boundary (needs all four anchors), 550 mm", async () => {
    const e = env(market(S40, 500), NOW);
    const { m } = landed(e, await e.run(anchorFlags(A)));
    assert.equal(m.report_outcome, "Yes");
    assert.equal(m.report_value_mm, 550);
    assert.equal(m.report_observed_until, S40.a(13));
  });
  it("threshold 250 mm: YES on day 1 with exactly a_0, a_1: 360 mm, one POWOBS/3 line", async () => {
    const e = env(market(S40, 250), NOW);
    const { m, rec } = landed(e, await e.run(anchorFlags(A.slice(0, 2))));
    const text = series(40, D40.hash(), ["2026-12-11,360,40,820,1180"]);
    assert.equal(m.report_outcome, "Yes");
    assert.equal(m.report_value_mm, 360);
    assert.equal(m.report_observed_until, S40.a(11));
    assert.equal(hex(m.report_raw_data_hash), sha(text));
    assert.equal(rec["series_text"], text);
  });
  it("threshold 250 mm with more anchors than a_0, a_1 is refused (YES needs exactly a_0..a_k)", async () => {
    const e = env(market(S40, 250), NOW);
    refusedRun(e, await e.run(anchorFlags(A)));
  });
  it("threshold 600 mm with a_3 missing is refused (NO needs every anchor)", async () => {
    const e = env(market(S40, 600), NOW);
    refusedRun(e, await e.run(anchorFlags(A.slice(0, 3))));
  });
  it("threshold 600 mm with a_0 missing is refused", async () => {
    const e = env(market(S40, 600), NOW);
    refusedRun(e, await e.run(anchorFlags(A.slice(1))));
  });
  it("a single anchor is refused (no day can be formed)", async () => {
    const e = env(market(S40, 250), NOW);
    refusedRun(e, await e.run(anchorFlags(A.slice(0, 1))));
  });
});

describe("settle-manual v4: rises (20 mm floor, 1000 mm cap) and anchors", () => {
  const NOW = S40.we + 3_600n;
  const four = (v: number[]) =>
    anchorFlags(v.map((x, i) => `2026-12-${String(10 + i)} 08:00=${x}mm`));
  it("rises of 19, 21 and 20 mm count as 0, 21 and 20 (NO, 41 mm)", async () => {
    const e = env(market(S40, 600), NOW);
    const { m, rec } = landed(e, await e.run(four([1000, 1019, 1040, 1060])));
    assert.equal(m.report_value_mm, 41);
    assert.equal(
      rec["series_text"],
      series(40, hex(rulesHash(v4Text(S40, 600))), [
        "2026-12-11,0,40,1000,1019",
        "2026-12-12,21,40,1019,1040",
        "2026-12-13,20,40,1040,1060",
      ]),
    );
  });
  it("falls never subtract: 1500, 900, 900, 950 → 0 + 0 + 50 = 50", async () => {
    const e = env(market(S40, 600), NOW);
    const { m } = landed(e, await e.run(four([1500, 900, 900, 950])));
    assert.equal(m.report_value_mm, 50);
  });
  it("a rise of exactly 1000 mm counts (YES at 250 on day 1)", async () => {
    const e = env(market(S40, 250), NOW);
    const { m } = landed(
      e,
      await e.run(anchorFlags(["2026-12-10 08:00=100mm", "2026-12-11 08:00=1100mm"])),
    );
    assert.equal(m.report_value_mm, 1000);
  });
  it("a rise of 1001 mm is refused (broken day)", async () => {
    const e = env(market(S40, 600), NOW);
    refusedRun(e, await e.run(four([100, 1101, 1101, 1101])));
  });
  it("an anchor that is not a day boundary (07:00) is refused", async () => {
    const e = env(market(S40, 600), NOW);
    refusedRun(
      e,
      await e.run(
        anchorFlags([
          "2026-12-10 07:00=820mm",
          "2026-12-11 08:00=1180mm",
          "2026-12-12 08:00=1120mm",
          "2026-12-13 08:00=1310mm",
        ]),
      ),
    );
  });
  it("an anchor outside the window (2026-12-14 08:00) is refused", async () => {
    const e = env(market(S40, 600), NOW);
    refusedRun(
      e,
      await e.run([...four([820, 1180, 1120, 1310]), "--anchor", "2026-12-14 08:00=1400mm"]),
    );
  });
  it("the same anchor twice is refused", async () => {
    const e = env(market(S40, 600), NOW);
    refusedRun(
      e,
      await e.run([...four([820, 1180, 1120, 1310]), "--anchor", "2026-12-13 08:00=1310mm"]),
    );
  });
  for (const bad of [
    "2026-12-10 08:00",
    "2026-12-10 08:00=",
    "2026-12-10 08:00=820",
    "2026-12-10 08:00=820ft",
    "2026-12-10=820mm",
    "2026-12-10 8:00=820mm",
    "2026-12-10 08:00=-5mm",
  ]) {
    it(`a malformed --anchor ${JSON.stringify(bad)} is refused`, async () => {
      const e = env(market(S40, 600), NOW);
      const r = await e.run([
        "--anchor",
        bad,
        ...anchorFlags([
          "2026-12-11 08:00=1180mm",
          "2026-12-12 08:00=1120mm",
          "2026-12-13 08:00=1310mm",
        ]),
      ]);
      assert.equal(r.code, 2, r.all);
      assert.equal(e.chain.sends.length, 0);
    });
  }
  it("YES on a day that has not ended yet is refused (now before a_1)", async () => {
    const e = env(market(S40, 250), S40.a(11) - 1n);
    refusedRun(e, await e.run(anchorFlags(["2026-12-10 08:00=820mm", "2026-12-11 08:00=1180mm"])));
  });
});

describe("settle-manual v4 on source 42 (JMA-like, two JST days, cm)", () => {
  const NOW = S42.we + 3_600n;
  it("NO at 600 mm: 120 → 145 → 144 cm = 1200 → 1450 → 1440 mm, rises 250 + 0", async () => {
    const e = env(market(S42, 600), NOW);
    const { m, rec } = landed(
      e,
      await e.run(
        anchorFlags(["2026-12-10 08:00=120cm", "2026-12-11 08:00=145cm", "2026-12-12 08:00=144cm"]),
      ),
    );
    assert.equal(m.report_outcome, "No");
    assert.equal(m.report_value_mm, 250);
    assert.equal(m.report_observed_until, S42.we);
    assert.equal(
      rec["series_text"],
      series(42, hex(rulesHash(v4Text(S42, 600))), [
        "2026-12-11,250,42,1200,1450",
        "2026-12-12,0,42,1450,1440",
      ]),
    );
  });
  it("YES at 200 mm on day 1 (anchors 2026-12-10 and 2026-12-11 08:00 JST, in mm)", async () => {
    const e = env(market(S42, 200), NOW);
    const { m } = landed(
      e,
      await e.run(anchorFlags(["2026-12-10 08:00=1200mm", "2026-12-11 08:00=1450mm"])),
    );
    assert.equal(m.report_outcome, "Yes");
    assert.equal(m.report_value_mm, 250);
    assert.equal(m.report_observed_until, S42.a(11)); // 2026-12-10T23:00Z
  });
});

describe("settle-manual v4: flags and rules matching (O40)", () => {
  const NOW = S40.we + 3_600n;
  it("--day on a v4 market is refused", async () => {
    const e = env(market(S40, 250), NOW);
    refusedRun(e, await e.run(["--day", "2026-12-11=36cm"]));
  });
  it("--day mixed with --anchor on a v4 market is refused", async () => {
    const e = env(market(S40, 250), NOW);
    refusedRun(
      e,
      await e.run([
        ...anchorFlags(["2026-12-10 08:00=820mm", "2026-12-11 08:00=1180mm"]),
        "--day",
        "2026-12-11=36cm",
      ]),
    );
  });
  it("--anchor on a v2 market (G1, HN_SUM source 7) is refused", async () => {
    const g1 = makeMarket({
      market_id: ID,
      source_id: 7,
      window_start: G1.windowStart,
      window_end: G1.windowEnd,
      threshold_mm: G1.thresholdMm,
      rules_hash: Buffer.from(G1.hash(), "hex"),
      dispute_window: G1.disputeWindow,
      dispute_bond: G1.disputeBond,
      status: "Trading",
    });
    const e = env(g1, G1.windowEnd + 3_600n);
    refusedRun(e, await e.run(anchorFlags(["2026-12-03 07:00=100mm", "2026-12-04 07:00=400mm"])));
  });
  it("--anchor on a v3 market (G2, source 7 with backup 8) is refused", async () => {
    const g2 = makeMarket({
      market_id: ID,
      source_id: 7,
      window_start: G1.windowStart,
      window_end: G1.windowEnd,
      threshold_mm: G1.thresholdMm,
      rules_hash: Buffer.from(G1.hashV3(), "hex"),
      dispute_window: G1.disputeWindow,
      dispute_bond: G1.disputeBond,
      status: "Trading",
    });
    const e = env(g2, G1.windowEnd + 3_600n);
    refusedRun(e, await e.run(anchorFlags(["2026-12-03 07:00=100mm", "2026-12-04 07:00=400mm"])));
  });
  it("a rules hash matching no v4 candidate is refused: rules mismatch", async () => {
    const e = env(market(S40, 250, { rules_hash: new Uint8Array(32).fill(9) }), NOW);
    refusedRun(
      e,
      await e.run(anchorFlags(["2026-12-10 08:00=820mm", "2026-12-11 08:00=1180mm"])),
      "refused: rules mismatch",
    );
  });
  it("a v2-style text on a DEPTH_GAIN source never matches (only the v4 candidate is offered)", async () => {
    const v2 = buildRulesText({
      marketId: ID,
      resort: S40.resort(),
      thresholdMm: 250,
      windowStart: S40.ws,
      windowEnd: S40.we,
      tz: S40.tz,
      sourceId: 40,
      sourceName: S40.name,
      sourceUrl: S40.url,
      disputeWindowS: 43_200n,
      disputeBond: 5_000_000n,
    });
    const e = env(market(S40, 250, { rules_hash: rulesHash(v2) }), NOW);
    refusedRun(e, await e.run(anchorFlags(["2026-12-10 08:00=820mm", "2026-12-11 08:00=1180mm"])));
  });
  it("a v4 hash built for another dayBoundary (07:00) does not match", async () => {
    const other = buildRulesText({
      marketId: ID,
      resort: S40.resort(),
      thresholdMm: 250,
      windowStart: S40.ws - 3_600n,
      windowEnd: S40.we - 3_600n,
      tz: S40.tz,
      sourceId: 40,
      sourceName: S40.name,
      sourceUrl: S40.url,
      disputeWindowS: 43_200n,
      disputeBond: 5_000_000n,
      depth: { dayBoundary: "07:00" },
    });
    const e = env(market(S40, 250, { rules_hash: rulesHash(other) }), NOW);
    refusedRun(e, await e.run(anchorFlags(["2026-12-10 08:00=820mm", "2026-12-11 08:00=1180mm"])));
  });
  it("evidence on a real saved body is accepted (the SNOTEL sample)", async () => {
    const e = env(market(S40, 250), NOW);
    const r = await e.run([
      "--evidence",
      join(FIXTURES, "depth", "snotel-1103", "20261201T124912Z.body"),
      ...anchorFlags(["2026-12-10 08:00=820mm", "2026-12-11 08:00=1180mm"]),
    ]);
    landed(e, r);
  });
});

// ---------------------------------------------------------------- §21.12a item 13 (data_tz)

/** Source 44 (Utah-like): 2026-12-10 08:00 → 2026-12-12 08:00 America/Denver (MST, UTC−7); anchors at 15:00Z. */
const S44: Src = {
  id: 44,
  ws: BigInt(Date.UTC(2026, 11, 10, 15) / 1000),
  we: BigInt(Date.UTC(2026, 11, 12, 15) / 1000),
  tz: "America/Denver",
  resort: () => depthResort("Snowbird", "NRCS SNOTEL Example Snowbird", 2804),
  name: "NRCS SNOTEL Example Snowbird (UT), hourly snow depth SNWD",
  url: "https://wcc.sc.egov.usda.gov/nwcc/site?sitenum=766",
  a: (d: number) => BigInt(Date.UTC(2026, 11, d, 15) / 1000),
};

describe("§21.12a item 13: settle-manual and station.data_tz", () => {
  it("Utah-like 44 (tz America/Denver, data_tz Etc/GMT+8): anchors stay 08:00 MST (15:00Z); YES at 250 on day 1", async () => {
    const e = env(market(S44, 250), S44.we + 3_600n, utahDoc());
    const { m, rec } = landed(
      e,
      await e.run(anchorFlags(["2026-12-10 08:00=820mm", "2026-12-11 08:00=1180mm"])),
    );
    assert.equal(m.report_outcome, "Yes");
    assert.equal(m.report_value_mm, 360);
    // the day boundary is local time of `tz`, never of the station's data zone (UTC−8 would give 16:00Z)
    assert.equal(m.report_observed_until, S44.a(11));
    assert.equal(
      rec["series_text"],
      series(44, hex(rulesHash(v4Text(S44, 250))), ["2026-12-11,360,44,820,1180"]),
    );
  });
  it("an nrcs-snotel DEPTH_GAIN entry without station.data_tz is refused (no zone derived from tz)", async () => {
    const doc = depthDoc();
    Reflect.deleteProperty(depthEntry(doc, 40)["station"] as object, "data_tz");
    const e = env(market(S40, 250), S40.we + 3_600n, doc);
    const r = await e.run(anchorFlags(["2026-12-10 08:00=820mm", "2026-12-11 08:00=1180mm"]));
    assert.notEqual(r.code, 0, r.all);
    assert.match(r.all, /data_tz/);
    assert.equal(e.chain.sends.length, 0, "nothing sent");
  });
});
