// docs/oracle.md §20.10 phase 1 + §18.4: create-market on a DEPTH_GAIN source (fixture entry 40,
// an Alaska SNOTEL-like station, America/Anchorage, days end 08:00 local, inches). Step 12 builds
// rules v4 with resort = depthResort(entry.resort, station.name, station.elevation_m) and
// depth.dayBoundary = day.ends_at; window ends must be day boundaries (O7); --backup refused; the
// summary says "metric: daily depth rise (v4)". The expected text is the hand-written golden
// test/golden/admin/create-depth-v4.txt (sha256sum in .sha256), independent of rules.ts.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  planCreateMarket,
  runCreateMarket,
  type CreateChainState,
  type CreateInputs,
  type CreatePlan,
} from "../../../src/admin/create-market.ts";
import type { CreateArgs, Refusal } from "../../../src/admin/shared.ts";
import type { Region } from "../../../src/inbox/regions.ts";
import { loadSources } from "../../../src/sources.ts";
import { loadConfig } from "../../../../services/common/src/config.ts";
import { createCoder, loadIdl } from "../../../../services/common/src/idl.ts";
import { ataOf, pdas } from "../../../../services/common/test/helpers/program.ts";
import {
  ADMIN_FIXTURES,
  FakeChain,
  G1,
  IDL_PATH,
  PROGRAM_ID,
  chainConfig,
  makeRoles,
  runTool,
  writeAdminConfig,
  writeAdminDisplay,
  writeAdminRegions,
  writeAdminSources,
} from "../../helpers/admin.ts";
import { D40, DEPTH_ID, depthDoc, writeDepthSources } from "../../helpers/depth.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";
import { autoDoc, writeAutoAdminSources } from "../../helpers/auto-sources.ts";

const roles = makeRoles("admin-create-depth-keys");
const dir = makeTmpDir("admin-create-depth");
const files = writeDepthSources(dir);
const sources = loadSources(files.sources, files.lock);
const configPath = writeAdminConfig(dir, roles);
const config = loadConfig(configPath);
const coder = createCoder(loadIdl(IDL_PATH, PROGRAM_ID));
const ADMIN = roles.admin.keypair.publicKey;
const REGIONS: Region[] = [
  { name: "Alps", code: "ALPS", season: { from: "11-01", to: "04-30" } },
  { name: "Rockies", code: "ROCKIES", season: { from: "11-01", to: "04-30" } },
  { name: "Testland", code: "TESTLAND" },
];
const WS = D40.windowStart;
const WE = D40.windowEnd;
const DAY = 86_400n;
const SUMMARY = "metric: daily depth rise (v4)";

function args(over: Partial<CreateArgs> = {}): CreateArgs {
  return {
    config: configPath,
    idl: IDL_PATH,
    sources: files.sources,
    recordsDir: join(dir, "records-unused"),
    cuPrice: 0,
    dryRun: false,
    yes: false,
    adminKey: roles.admin.path,
    source: DEPTH_ID,
    backup: null,
    resort: "Alyeska",
    windowStart: D40.windowStartLocal,
    windowEnd: D40.windowEndLocal,
    thresholdMm: D40.thresholdMm,
    marketId: "next",
    openingPBps: 5_000,
    lowConfidence: false,
    seed: 100_000_000n,
    regions: join(ADMIN_FIXTURES, "regions.yaml"),
    // §18.4 selection limits (2026-12-01): --storm-id is required.
    stormId: "TESTLAND-20261210-alyeska",
    ownerException: null,
    ...over,
  };
}
function inputs(a: Partial<CreateArgs> = {}): CreateInputs {
  return { args: args(a), config, coder, sources, regions: REGIONS, adminPubkey: ADMIN };
}
function chain(over: Partial<CreateChainState> = {}): CreateChainState {
  return {
    programExecutable: true,
    now: WS - DAY,
    config: chainConfig(roles),
    markets: [],
    adminPowusd: 100_000_000n,
    adminLamports: 1_000_000_000n,
    ...over,
  };
}
function planned(r: CreatePlan | Refusal): CreatePlan {
  assert.equal(r.kind, "plan", r.kind === "refused" ? r.message : "");
  return r;
}
function refused(r: CreatePlan | Refusal, check?: string, frag?: string): Refusal {
  assert.equal(r.kind, "refused", `expected a refusal, got a plan`);
  const x = r;
  if (check !== undefined) assert.equal(x.check, check, x.message);
  assert.ok(x.message.startsWith("refused:"), x.message);
  if (frag !== undefined) assert.ok(x.message.includes(frag), `"${frag}" not in: ${x.message}`);
  return x;
}
const local = (y: number, mo: number, d: number, h = 8, mi = 0) =>
  `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")} ${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}`;

describe("the create-depth golden (hand-written from §20.2)", () => {
  it("its .sha256 is the sha256sum of its bytes; 16 lines; rules v4; the Anchorage 08:00 metric", () => {
    const text = D40.text();
    assert.equal(createHash("sha256").update(text, "utf8").digest("hex"), D40.hash());
    assert.equal(
      createHash("sha256").update(D40.textStands(), "utf8").digest("hex"),
      D40.hashStands(),
    );
    assert.equal(D40.hash(), "c77c006bf04f609c589bd9928acb9d2c1cb87ecef93588bf10666129d14b4844");
    const ls = text.slice(0, -1).split("\n");
    assert.equal(ls.length, 16);
    assert.equal(ls[0], "pow.markets rules v4");
    assert.ok(
      ls[2]!.startsWith(
        "question: Will Alyeska (NRCS SNOTEL Example Mid, 457 m, snow-depth station) get at least 25.0 cm of new snow between 2026-12-10 08:00 and 2026-12-13 08:00 (America/Anchorage), counted as",
      ),
    );
    assert.ok(ls[5]!.startsWith("metric: daily depth rise: each day runs from 08:00 local time"));
    assert.ok(
      ls[5]!.includes("counted as zero if the depth did not rise or rose by less than 20 mm"),
    );
    assert.equal(ls[8], "window_utc: 2026-12-10T17:00:00Z to 2026-12-13T17:00:00Z");
  });
});

describe("planCreateMarket on a DEPTH_GAIN source (§20.10)", () => {
  it("plans rules v4 = the golden; hash = its sha256sum; manual settlement", () => {
    const p = planned(planCreateMarket(inputs(), chain()));
    assert.equal(p.action, "create");
    assert.equal(p.marketId, 123n);
    assert.ok(p.market.equals(pdas.market(123n)[0]));
    assert.equal(p.windowStart, WS);
    assert.equal(p.windowEnd, WE);
    assert.equal(p.rulesVersion, "v4");
    assert.equal(p.settlement, "manual");
    assert.equal(p.rulesText, D40.textStands());
    assert.equal(Buffer.from(p.rulesHash).toString("hex"), D40.hashStands());
  });
  it("three days, labelled by their end date (day.label end)", () => {
    const p = planned(planCreateMarket(inputs(), chain()));
    assert.deepEqual(
      p.days.map((d) => d.date),
      ["2026-12-11", "2026-12-12", "2026-12-13"],
    );
  });
  it("the resort is depthResort(entry.resort, station.name, elevation), never --resort", () => {
    const p = planned(planCreateMarket(inputs({ resort: "Alyeska Resort" }), chain()));
    assert.ok(p.rulesText.includes(`question: Will ${D40.resort} get at least`));
    assert.ok(!p.rulesText.includes("Alyeska Resort"));
    assert.equal(p.rulesText, D40.textStands());
  });
  it("the rules text uses the on-chain dispute window and bond", () => {
    const p = planned(
      planCreateMarket(
        inputs(),
        chain({ config: chainConfig(roles, { dispute_window: 7_200n, dispute_bond: 6_000_000n }) }),
      ),
    );
    assert.equal(p.rulesVersion, "v4");
    assert.ok(p.rulesText.includes("within 7200 seconds by posting 6000000 USDC base units"));
  });
  it("a one-day window and a seven-day window (604800 s; §20.12a: a guideline warning, no refusal) are accepted", () => {
    planned(planCreateMarket(inputs({ windowEnd: local(2026, 12, 11) }), chain()));
    const p = planned(planCreateMarket(inputs({ windowEnd: local(2026, 12, 17) }), chain()));
    assert.ok(
      p.warnings.some(
        (w) =>
          w.startsWith("warning: market would trade for more than 5 days") &&
          w.endsWith("; guideline only"),
      ),
      p.warnings.join("\n"),
    );
    assert.equal(p.windowEnd - p.windowStart, 604_800n);
    assert.equal(p.days.length, 7);
  });
  it("across spring-forward (Anchorage 2027-03-14) the boundary stays 08:00 local", () => {
    const p = planned(
      planCreateMarket(
        inputs({ windowStart: local(2027, 3, 13), windowEnd: local(2027, 3, 15) }),
        chain({ now: BigInt(Date.UTC(2027, 2, 12) / 1000) }),
      ),
    );
    assert.equal(p.windowStart, BigInt(Date.UTC(2027, 2, 13, 17) / 1000)); // AKST
    assert.equal(p.windowEnd, BigInt(Date.UTC(2027, 2, 15, 16) / 1000)); // AKDT
    assert.equal(p.rulesVersion, "v4");
    assert.ok(p.rulesText.includes("each day runs from 08:00 local time to 08:00 the next day"));
  });
  it("an HN_SUM source still plans v2 = G1 (unchanged)", () => {
    const f = writeAdminSources(makeTmpDir("admin-create-depth-g1"));
    const p = planned(
      planCreateMarket(
        {
          ...inputs({
            source: 7,
            resort: "Zermatt",
            sources: f.sources,
            windowStart: G1.windowStartLocal,
            windowEnd: G1.windowEndLocal,
            stormId: "ALPS-20261203-zermatt",
          }),
          sources: loadSources(f.sources, f.lock),
        },
        chain({ now: G1.windowStart - DAY }),
      ),
    );
    assert.equal(p.rulesVersion, "v2");
    assert.equal(p.rulesText, G1.textStands());
  });
});

describe("planCreateMarket DEPTH_GAIN refusals (§20.10, O7)", () => {
  for (const [label, over] of [
    ["start 07:59", { windowStart: local(2026, 12, 10, 7, 59) }],
    ["start 08:01", { windowStart: local(2026, 12, 10, 8, 1) }],
    ["start 00:00 (midnight, not the 08:00 boundary)", { windowStart: local(2026, 12, 10, 0) }],
    ["end 07:59", { windowEnd: local(2026, 12, 13, 7, 59) }],
    ["end 08:01", { windowEnd: local(2026, 12, 13, 8, 1) }],
    [
      "end 17:00 (the UTC time of the boundary, typed as local)",
      { windowEnd: local(2026, 12, 13, 17) },
    ],
    ["eight days (> 604800 s)", { windowEnd: local(2026, 12, 18) }],
    ["end == start", { windowEnd: D40.windowStartLocal }],
  ] as const) {
    it(`a window off the day boundaries is refused: ${label}`, () => {
      refused(planCreateMarket(inputs(over), chain()), "window");
    });
  }
  for (const b of [8, 7, DEPTH_ID, 41]) {
    it(`--backup ${b} is refused`, () => {
      refused(planCreateMarket(inputs({ backup: b }), chain()));
    });
  }
  it("a window already running is refused (unchanged step 10)", () => {
    refused(planCreateMarket(inputs(), chain({ now: WS })));
  });
});

// ---------------------------------------------------------------- runCreateMarket summary

function env() {
  const d = makeTmpDir("admin-create-depth-run");
  // rule (§20.14 note): new markets need an auto source; these tests are about something else,
  // so the sources they create on are their auto twins (same id, name, url: rules text and goldens unchanged)
  const f = writeDepthSources(d, autoDoc(depthDoc(), [DEPTH_ID]));
  const regions = writeAdminRegions(d);
  const cfg = writeAdminConfig(d, roles);
  const rec = join(d, "records");
  const c = new FakeChain(chainConfig(roles), WS - DAY);
  c.tokens.set(ataOf(ADMIN, roles.usdcMint).toBase58(), 100_000_000n);
  c.sol.set(ADMIN.toBase58(), 1_000_000_000n);
  const flags: Record<string, string> = {
    "--config": cfg,
    "--idl": IDL_PATH,
    "--sources": f.sources,
    "--records-dir": rec,
    "--regions": regions,
    "--display": writeAdminDisplay(d),
    "--admin-key": roles.admin.path,
    "--source": String(DEPTH_ID),
    "--resort": "Alyeska",
    "--window-start": D40.windowStartLocal,
    "--window-end": D40.windowEndLocal,
    "--threshold-mm": "250",
    "--market-id": "next",
    "--opening-p-bps": "5000",
    "--low-confidence": "false",
    "--seed": "100000000",
    "--storm-id": "TESTLAND-20261210-alyeska",
  };
  return {
    chain: c,
    rec,
    argv: (extra: string[] = [], over: Record<string, string> = {}) => [
      ...Object.entries({ ...flags, ...over }).flatMap(([k, v]) => [k, v]),
      ...extra,
    ],
  };
}

describe("runCreateMarket --dry-run on a DEPTH_GAIN source (§20.10 summary)", () => {
  it(`prints the v4 rules text, its hash and "${SUMMARY}"; sends nothing`, async () => {
    const e = env();
    const r = await runTool(runCreateMarket, e.argv(["--dry-run"]), {
      chain: e.chain,
      isTTY: false,
    });
    assert.equal(r.code, 0, r.all);
    assert.equal(e.chain.sends.length, 0);
    for (const line of D40.textStands().trimEnd().split("\n"))
      assert.ok(r.all.includes(line), line);
    assert.ok(r.all.includes(D40.hashStands()), "rules SHA-256 printed");
    assert.ok(r.all.includes(SUMMARY), `summary line "${SUMMARY}" missing:\n${r.all}`);
    assert.ok(!r.all.includes("refused:"));
  });
  it("--backup 8 is refused at exit 2, nothing sent", async () => {
    const e = env();
    const r = await runTool(runCreateMarket, e.argv(["--dry-run", "--backup", "8"]), {
      chain: e.chain,
      isTTY: false,
    });
    assert.equal(r.code, 2, r.all);
    assert.ok(r.all.includes("refused:"), r.all);
    assert.equal(e.chain.sends.length, 0);
  });
  it(`an HN_SUM (G1) dry run does not print "${SUMMARY}"`, async () => {
    const d = makeTmpDir("admin-create-depth-run-g1");
    const f = writeAutoAdminSources(d);
    const e = env();
    const c = new FakeChain(chainConfig(roles), G1.windowStart - DAY);
    c.tokens.set(ataOf(ADMIN, roles.usdcMint).toBase58(), 100_000_000n);
    c.sol.set(ADMIN.toBase58(), 1_000_000_000n);
    const r = await runTool(
      runCreateMarket,
      e.argv(["--dry-run"], {
        "--sources": f.sources,
        "--source": "7",
        "--resort": "Zermatt",
        "--window-start": G1.windowStartLocal,
        "--window-end": G1.windowEndLocal,
        "--storm-id": "ALPS-20261203-zermatt",
      }),
      { chain: c, isTTY: false },
    );
    assert.equal(r.code, 0, r.all);
    assert.ok(r.all.includes(G1.hashStands()));
    assert.ok(!r.all.includes("daily depth rise"), r.all);
  });
});
