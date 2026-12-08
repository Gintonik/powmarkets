// docs/oracle.md §20.15 devnet hybrid settlement and the §20.14 rule, admin tools:
//  - create-market accepts pure-auto and hybrid (hand_fallback) sources; a pure-manual source needs --owner-exception
//    (recorded as manual_source; exact text "refused: source <id> is settled by hand only; new markets must be
//    settleable by the checkers; the owner may approve an exception with --owner-exception
//    "<reason>""); a hand_fallback source is refused when config.cluster is mainnet-beta.
//  - settle-manual still refuses a pure-auto source (O33); for a hybrid source it proposes only with
//    --fallback "<approval, quoted>" (1-200 characters, not blank), recorded as `fallback: {reason}`; it reads
//    the market status first and refuses unless `Trading`; it refuses a hand_fallback source on mainnet-beta.
// Source 40 (SNOTEL-like, America/Anchorage, in) made hybrid with helpers/auto-sources.ts; the §20.3 worked example.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { runCreateMarket } from "../../../src/admin/create-market.ts";
import { runSettleManual } from "../../../src/admin/settle-manual.ts";
import * as rulesModule from "../../../src/rules.ts";
import { buildRulesText, rulesHash, type RulesInput } from "../../../src/rules.ts";
import type { MarketAccount } from "../../../../services/common/src/types.ts";
import { ataOf, pdas } from "../../../../services/common/test/helpers/program.ts";
import {
  FakeChain,
  GENESIS,
  IDL_PATH,
  chainConfig,
  makeMarket,
  makeRoles,
  readJson,
  refusedLine,
  runTool,
  writeAdminConfig,
  writeAdminDisplay,
  writeAdminRegions,
  writeFileIn,
  type RunResult,
} from "../../helpers/admin.ts";
import { D40, DEPTH_ID, depthDoc, writeDepthSources, type Doc } from "../../helpers/depth.ts";
import { autoDoc, hybridDoc } from "../../helpers/auto-sources.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const roles = makeRoles("admin-hybrid-keys");
const ADMIN = roles.admin.keypair.publicKey;
const DAY = 86_400n;
const OK_TEXT = "Approved 2026-12-05: checkers down, settle by hand";
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const depthResort = (
  rulesModule as unknown as { depthResort: (r: string, s: string, e: number) => string }
).depthResort;

type Kind = "manual" | "auto" | "hybrid";
const docFor = (k: Kind): Doc =>
  k === "manual"
    ? depthDoc()
    : k === "auto"
      ? autoDoc(depthDoc(), [DEPTH_ID])
      : hybridDoc(depthDoc(), [DEPTH_ID]);
const MAINNET = { cluster: "mainnet-beta", name: "mainnet-beta.json" };
const mainnetRun = { genesis: GENESIS.mainnetBeta, rpcUrl: "https://api.mainnet-beta.solana.com" };

// ------------------------------------------------------------------------------------------------ create-market

function createEnv(k: Kind, cfgOver: Parameters<typeof writeAdminConfig>[2] = {}) {
  const d = makeTmpDir("admin-hybrid-create");
  const f = writeDepthSources(d, docFor(k));
  const rec = join(d, "records");
  const c = new FakeChain(chainConfig(roles), D40.windowStart - DAY);
  c.tokens.set(ataOf(ADMIN, roles.usdcMint).toBase58(), 100_000_000n);
  c.sol.set(ADMIN.toBase58(), 1_000_000_000n);
  const argv = [
    "--config",
    writeAdminConfig(d, roles, cfgOver),
    "--idl",
    IDL_PATH,
    "--sources",
    f.sources,
    "--records-dir",
    rec,
    "--regions",
    writeAdminRegions(d),
    "--display",
    writeAdminDisplay(d),
    "--admin-key",
    roles.admin.path,
    "--source",
    String(DEPTH_ID),
    "--resort",
    "Alyeska",
    "--window-start",
    D40.windowStartLocal,
    "--window-end",
    D40.windowEndLocal,
    "--threshold-mm",
    "250",
    "--market-id",
    "next",
    "--opening-p-bps",
    "5000",
    "--low-confidence",
    "false",
    "--seed",
    "100000000",
    "--storm-id",
    "TESTLAND-20261210-alyeska",
  ];
  return {
    chain: c,
    record: () => readJson(join(rec, "markets", "123.json")),
    run: (extra: string[] = [], o: Parameters<typeof runTool>[2] = {}) =>
      runTool(runCreateMarket, [...argv, ...extra], { chain: c, answers: ["yes"], ...o }),
  };
}

describe("§20.15 create-market: pure-auto and hybrid sources are accepted; pure manual needs --owner-exception", () => {
  for (const k of ["auto", "hybrid"] as const)
    it(`${k} source 40: created without --owner-exception, rules text = the v4 golden`, async () => {
      const e = createEnv(k);
      const r = await e.run();
      assert.equal(r.code, 0, r.all);
      assert.ok(!r.all.includes("settled by hand only"), r.all);
      assert.equal(
        e.record()["rules_sha256"] ?? hex(e.chain.getMarket(pdas.market(123n)[0]).rules_hash),
        D40.hashStands(),
      );
    });
  it("pure manual source 40: exit 2 with the exact §20.14 text, nothing sent", async () => {
    const e = createEnv("manual");
    const r = await e.run();
    assert.equal(r.code, 2, r.all);
    const want =
      `refused: source ${DEPTH_ID} is settled by hand only; new markets must be settleable by the checkers` +
      `
the owner may approve an exception with --owner-exception "<reason>"`;
    assert.ok(r.all.includes(want), `exact text missing:\n${r.all}`);
    assert.equal(e.chain.sends.length, 0);
  });
  it("pure manual with --owner-exception: created, overrode [manual_source]", async () => {
    const e = createEnv("manual");
    const r = await e.run(["--owner-exception", "Owner: one more hand market"]);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual((e.record()["owner_exception"] as { overrode: string[] }).overrode, [
      "manual_source",
    ]);
  });
});

describe("§20.15 create-market: no hybrid markets on mainnet-beta", () => {
  // The spec asks for a refusal, not a text: today the admin config loader refuses any mainnet-beta config before the
  // source is looked at (stronger), so the hand_fallback-specific refusal cannot be reached through a config file.
  it("a hand_fallback source with a mainnet-beta config: exit 2, nothing sent, no record", async () => {
    const e = createEnv("hybrid", MAINNET);
    const r = await e.run([], mainnetRun);
    assert.equal(r.code, 2, r.all);
    assert.ok(refusedLine(r).length > 0, r.all);
    assert.equal(e.chain.sends.length, 0);
    assert.throws(() => e.record());
  });
});

// ------------------------------------------------------------------------------------------------ settle-manual

const ID = 123n;
const ADDR = pdas.market(ID)[0];
const NOW = D40.windowEnd + 3_600n;
const A = [
  "2026-12-10 08:00=820mm",
  "2026-12-11 08:00=1180mm",
  "2026-12-12 08:00=1120mm",
  "2026-12-13 08:00=1310mm",
];
function v4Text(threshold: number): string {
  const input: RulesInput & { depth: { dayBoundary: string } } = {
    marketId: ID,
    resort: depthResort("Alyeska", "NRCS SNOTEL Example Mid", 457),
    thresholdMm: threshold,
    windowStart: D40.windowStart,
    windowEnd: D40.windowEnd,
    tz: "America/Anchorage",
    sourceId: DEPTH_ID,
    sourceName: "NRCS SNOTEL Example Mid (AK), hourly snow depth SNWD",
    sourceUrl: "https://wcc.sc.egov.usda.gov/nwcc/site/9999",
    disputeWindowS: 43_200n,
    disputeBond: 5_000_000n,
    depth: { dayBoundary: "08:00" },
  };
  return buildRulesText(input);
}
const market = (threshold = 600, over: Partial<MarketAccount> = {}): MarketAccount =>
  makeMarket({
    market_id: ID,
    source_id: DEPTH_ID,
    window_start: D40.windowStart,
    window_end: D40.windowEnd,
    threshold_mm: threshold,
    rules_hash: rulesHash(v4Text(threshold)),
    dispute_window: 43_200n,
    dispute_bond: 5_000_000n,
    status: "Trading",
    ...over,
  });

function settleEnv(
  k: Kind,
  m: MarketAccount = market(),
  cfgOver: Parameters<typeof writeAdminConfig>[2] = {},
) {
  const d = makeTmpDir("admin-hybrid-settle");
  const f = writeDepthSources(d, docFor(k));
  const rec = join(d, "records");
  const ev = writeFileIn(
    join(d, "saved"),
    "20261213T180000Z_snotel.csv",
    "# saved\nDate,Snow Depth (in)\n",
  );
  const c = new FakeChain(chainConfig(roles), NOW);
  c.putMarket(m, ADDR);
  c.sol.set(roles.keeper.keypair.publicKey.toBase58(), 1_000_000_000n);
  const base = [
    "--config",
    writeAdminConfig(d, roles, cfgOver),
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
    ...A.flatMap((x) => ["--anchor", x]),
  ];
  return {
    chain: c,
    record: () => readJson(join(rec, "settlements", `${ID}.json`)),
    run: (extra: string[] = [], o: Parameters<typeof runTool>[2] = {}): Promise<RunResult> =>
      runTool(runSettleManual, [...base, ...extra], { chain: c, answers: ["yes"], ...o }),
  };
}
function refusedNothingSent(e: ReturnType<typeof settleEnv>, r: RunResult, frag?: RegExp): void {
  assert.equal(r.code, 2, r.all);
  if (frag !== undefined) assert.match(refusedLine(r), frag);
  assert.equal(e.chain.sends.length, 0, "nothing sent");
}

describe("§20.15 settle-manual on a hybrid source", () => {
  it("without --fallback: exit 2, nothing sent (the message names --fallback)", async () => {
    const e = settleEnv("hybrid");
    refusedNothingSent(e, await e.run(), /--fallback/);
  });
  it("with --fallback: the worked example lands (NO, 550 mm, POWOBS/3) and the record holds fallback {reason}", async () => {
    const e = settleEnv("hybrid");
    const r = await e.run(["--fallback", OK_TEXT]);
    assert.equal(r.code, 0, r.all);
    assert.equal(e.chain.sends.length, 1);
    const m = e.chain.getMarket(ADDR);
    assert.equal(m.status, "Proposed");
    assert.equal(m.report_value_mm, 550);
    const text =
      `POWOBS/3\nsource_id=40\nrules_hash=${hex(rulesHash(v4Text(600)))}\n` +
      "2026-12-11,360,40,820,1180\n2026-12-12,0,40,1180,1120\n2026-12-13,190,40,1120,1310\n";
    assert.equal(hex(m.report_raw_data_hash), sha(text));
    assert.deepEqual(e.record()["fallback"], { reason: OK_TEXT });
  });
  for (const [label, v] of [
    ["empty", ""],
    ["blank", "   "],
    ["201 characters", "x".repeat(201)],
  ] as const)
    it(`--fallback ${label}: exit 2, nothing sent`, async () => {
      const e = settleEnv("hybrid");
      refusedNothingSent(e, await e.run(["--fallback", v]));
    });
  it("--fallback of exactly 200 characters is accepted", async () => {
    const e = settleEnv("hybrid");
    const r = await e.run(["--fallback", "y".repeat(200)]);
    assert.equal(r.code, 0, r.all);
  });
  for (const status of ["Proposed", "Disputed", "Finalized", "Created"] as const)
    it(`market ${status} (the checkers or someone else came first): refused, nothing sent`, async () => {
      const e = settleEnv("hybrid", market(600, { status }));
      refusedNothingSent(e, await e.run(["--fallback", OK_TEXT]));
    });
  // as for create-market: the config loader refuses mainnet-beta first (the spec asks only for the refusal)
  it("a mainnet-beta config: refused for a hand_fallback source, nothing sent", async () => {
    const e = settleEnv("hybrid", market(), MAINNET);
    const r = await e.run(["--fallback", OK_TEXT], mainnetRun);
    refusedNothingSent(e, r);
  });
});

describe("§20.15 settle-manual: pure auto still refused (O33), manual unchanged, --fallback only for hybrids", () => {
  it("pure auto source: refused even with --fallback, nothing sent", async () => {
    const e = settleEnv("auto");
    refusedNothingSent(e, await e.run(["--fallback", OK_TEXT]), /auto/);
  });
  it("pure manual source: lands without --fallback; the record has no fallback", async () => {
    const e = settleEnv("manual");
    const r = await e.run();
    assert.equal(r.code, 0, r.all);
    assert.equal(e.record()["fallback"], undefined);
  });
  it("pure manual source with --fallback: refused (the flag is only for a hand_fallback source)", async () => {
    const e = settleEnv("manual");
    refusedNothingSent(e, await e.run(["--fallback", OK_TEXT]));
  });
});
