// docs/oracle.md §18.3–§18.4, §18.6, O20, O21, SPEC §6.2, §7.1: the create-market tool.
// planCreateMarket (pure, steps 4–13 in order, each at its boundary) and runCreateMarket with an
// injected fake chain: dry run never sends, typed `yes`, cluster guard before any key file, keys
// never printed, idempotency (already done / resume seed only), records, read-back.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkCreateInputs,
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
import type { MarketAccount } from "../../../../services/common/src/types.ts";
import { ataOf, pdas } from "../../../../services/common/test/helpers/program.ts";
import {
  ADMIN_FIXTURES,
  ALLOWED_POW_IXS,
  FakeChain,
  G1,
  GENESIS,
  IDL_PATH,
  PROGRAM_ID,
  allFilesText,
  assertAllowedIxs,
  assertNoneIn,
  chainConfig,
  makeMarket,
  makeRoles,
  readJson,
  refusedLine,
  runTool,
  secretEncodings,
  spyFs,
  writeAdminConfig,
  writeAdminDisplay,
  writeAdminRegions,
  writeAdminSources,
  type PublicKey,
} from "../../helpers/admin.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";
import { writeAutoAdminSources } from "../../helpers/auto-sources.ts";

const roles = makeRoles("admin-create-keys");
const dir = makeTmpDir("admin-create");
const files = writeAdminSources(dir);
const sources = loadSources(files.sources, files.lock);
const configPath = writeAdminConfig(dir, roles);
const config = loadConfig(configPath);
const coder = createCoder(loadIdl(IDL_PATH, PROGRAM_ID));
const ADMIN = roles.admin.keypair.publicKey;
const STRANGER = roles.stranger.keypair.publicKey;
const REGIONS: Region[] = [
  { name: "Alps", code: "ALPS", season: { from: "11-01", to: "04-30" } },
  { name: "Rockies", code: "ROCKIES", season: { from: "11-01", to: "04-30" } },
  { name: "Testland", code: "TESTLAND" },
];
const WS = G1.windowStart;
const WE = G1.windowEnd;
const DAY = 86_400n;
/** §20.12a: a chain time 2 days before a local window start (±14 h for the zone), so that a
 * window of ≤ 2 days ends ≤ 5 days after it and starts after it. */
const near = (localStart: string): bigint =>
  BigInt(Date.parse(`${localStart.replace(" ", "T")}:00Z`) / 1000) - 2n * DAY;
const utc = (y: number, mo: number, d: number, h = 0) => BigInt(Date.UTC(y, mo - 1, d, h) / 1000);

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
    source: 7,
    backup: null,
    resort: "Zermatt",
    windowStart: G1.windowStartLocal,
    windowEnd: G1.windowEndLocal,
    thresholdMm: G1.thresholdMm,
    marketId: "next",
    openingPBps: 5_000,
    lowConfidence: false,
    seed: 100_000_000n,
    regions: join(ADMIN_FIXTURES, "regions.yaml"),
    // §18.4 selection limits (2026-12-01): --storm-id is required.
    stormId: "ALPS-20261203-zermatt",
    ownerException: null,
    ...over,
  };
}
function inputs(a: Partial<CreateArgs> = {}, over: Partial<CreateInputs> = {}): CreateInputs {
  return {
    args: args(a),
    config,
    coder,
    sources,
    regions: REGIONS,
    adminPubkey: ADMIN,
    ...over,
  };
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
function refused(r: CreatePlan | Refusal, check: string, frag?: string): Refusal {
  assert.equal(r.kind, "refused", `expected a ${check} refusal, got a plan`);
  const x = r;
  assert.equal(x.check, check, x.message);
  assert.ok(x.message.startsWith("refused:"), x.message);
  if (frag !== undefined) assert.ok(x.message.includes(frag), `"${frag}" not in: ${x.message}`);
  return x;
}
/** An existing market as the chain scan returns it. */
function existing(over: Partial<MarketAccount>): { address: PublicKey; account: MarketAccount } {
  const account = makeMarket({
    market_id: 50n,
    resort: "Zermatt", // R7: a resume matches the input --resort too
    source_id: 7,
    window_start: WS,
    window_end: WE,
    threshold_mm: G1.thresholdMm,
    opening_p_bps: 5_000,
    low_confidence: false,
    rules_hash: Buffer.from(G1.hash(), "hex"),
    dispute_window: G1.disputeWindow,
    dispute_bond: G1.disputeBond,
    status: "Trading",
    ...over,
  });
  return { address: pdas.market(account.market_id)[0], account };
}

// ---------------------------------------------------------------- planner: happy paths

describe("planCreateMarket: plans (O21)", () => {
  it("G1: market 123 (next), v2 rules text = the committed golden, hash = its sha256sum", () => {
    const p = planned(planCreateMarket(inputs(), chain()));
    assert.equal(p.action, "create");
    assert.equal(p.marketId, 123n);
    assert.ok(p.market.equals(pdas.market(123n)[0]));
    assert.equal(p.windowStart, WS);
    assert.equal(p.windowEnd, WE);
    assert.deepEqual(
      p.days.map((d) => d.date),
      ["2026-12-03", "2026-12-04", "2026-12-05"],
    );
    assert.equal(p.rulesVersion, "v2");
    assert.equal(p.settlement, "manual"); // §19.7a item 3: the G1 source is a manual fixture source
    assert.equal(p.rulesText, G1.textStands());
    assert.equal(Buffer.from(p.rulesHash).toString("hex"), G1.hashStands());
    assert.deepEqual(p.warnings, []);
  });
  it("G2: --backup 8 gives the v3 golden", () => {
    const p = planned(planCreateMarket(inputs({ backup: 8 }), chain()));
    assert.equal(p.rulesVersion, "v3");
    assert.equal(p.rulesText, G1.textV3Stands());
    assert.equal(Buffer.from(p.rulesHash).toString("hex"), G1.hashV3Stands());
  });
  it("the rules text uses the on-chain dispute window and bond, not a local value", () => {
    const p = planned(
      planCreateMarket(
        inputs(),
        chain({ config: chainConfig(roles, { dispute_window: 7_200n, dispute_bond: 6_000_000n }) }),
      ),
    );
    assert.ok(p.rulesText.includes("within 7200 seconds by posting 6000000 USDC base units"));
  });
  it("the rules text uses the entry's resort text (§4.6), never the --resort display name", () => {
    const p = planned(planCreateMarket(inputs({ resort: "Zermatt Matterhorn" }), chain()));
    assert.equal(p.rulesText, G1.textStands());
  });
  it("a manual source (D38) is accepted and reported as manual", () => {
    const p = planned(
      planCreateMarket(
        inputs({
          source: 30,
          resort: "Testberg",
          windowStart: "2026-12-04 00:00",
          windowEnd: "2026-12-06 00:00",
        }),
        chain(),
      ),
    );
    assert.equal(p.settlement, "manual");
    assert.equal(p.windowStart, utc(2026, 12, 4));
    assert.equal(p.windowEnd, utc(2026, 12, 6));
    assert.ok(p.rulesText.includes("question: Will Testberg get at least 25.0 cm"));
    assert.ok(p.rulesText.includes("(Africa/Abidjan)?"));
  });
  it("a given market id equal to Config.next_market_id is accepted", () => {
    assert.equal(planned(planCreateMarket(inputs({ marketId: 123n }), chain())).marketId, 123n);
  });
});

// ---------------------------------------------------------------- step 4: source

describe("planCreateMarket step 4: the source entry", () => {
  it("an unknown source id is refused", () => {
    refused(planCreateMarket(inputs({ source: 99 }), chain()), "source", "99");
  });
  it("a recording source is refused", () => {
    refused(planCreateMarket(inputs({ source: 12 }), chain()), "source", "12");
  });
  it("a retired source is refused", () => {
    refused(planCreateMarket(inputs({ source: 20 }), chain()), "source", "20");
  });
  it("--backup different from the entry's backup_id is refused", () => {
    refused(planCreateMarket(inputs({ backup: 1 }), chain()), "source");
  });
  it("--backup on an entry without backup_id is refused", () => {
    refused(
      planCreateMarket(
        inputs({
          source: 1,
          backup: 8,
          windowStart: "2026-12-03 08:00",
          windowEnd: "2026-12-06 08:00",
        }),
        chain(),
      ),
      "source",
    );
  });
  it("a backup_id in the entry without --backup is allowed (v2)", () => {
    assert.equal(planned(planCreateMarket(inputs(), chain())).rulesVersion, "v2");
  });
});

// ---------------------------------------------------------------- step 5: region and season

// §20.12 supersedes D31: a season is a warning only (printed), and a region outside regions.yaml is
// an open label. The warning text is `warning: region <name> is outside its usual season (<from>–<to>)`.
describe("planCreateMarket step 5: region and season (§20.12: warnings only, was the D31 refusal)", () => {
  const SEASON = (name: string, from: string, to: string) =>
    `warning: region ${name} is outside its usual season (${from}–${to})`;
  const seasonWarnings = (p: CreatePlan) =>
    p.warnings.filter((w) => w.includes("outside its usual season"));
  const cervinia = (start: string, end: string) =>
    inputs({ source: 1, resort: "Cervinia", windowStart: start, windowEnd: end });
  it("Alps 04-30 (UTC date of window_start) is in season: no season warning", () => {
    const p = planned(
      planCreateMarket(
        cervinia("2027-04-30 08:00", "2027-05-01 08:00"),
        chain({ now: near("2027-04-30 08:00") }),
      ),
    );
    assert.deepEqual(seasonWarnings(p), []);
  });
  it("Alps 05-01 is planned, with the exact season warning", () => {
    const p = planned(
      planCreateMarket(
        cervinia("2027-05-01 08:00", "2027-05-02 08:00"),
        chain({ now: near("2027-05-01 08:00") }),
      ),
    );
    assert.deepEqual(seasonWarnings(p), [SEASON("Alps", "11-01", "04-30")]);
  });
  it("Alps 11-01 has no season warning, 10-31 is planned with it", () => {
    assert.deepEqual(
      seasonWarnings(
        planned(
          planCreateMarket(
            cervinia("2026-11-01 08:00", "2026-11-02 08:00"),
            chain({ now: near("2026-11-01 08:00") }),
          ),
        ),
      ),
      [],
    );
    assert.deepEqual(
      seasonWarnings(
        planned(
          planCreateMarket(
            cervinia("2026-10-31 08:00", "2026-11-01 08:00"),
            chain({ now: near("2026-10-31 08:00") }),
          ),
        ),
      ),
      [SEASON("Alps", "11-01", "04-30")],
    );
  });
  const testland = (season: Region["season"]): Region[] => [
    { name: "Testland", code: "TESTLAND", ...(season ? { season } : {}) },
  ];
  const inch = (start: string, end: string, regions: Region[]) =>
    inputs({ source: 31, resort: "Inchville", windowStart: start, windowEnd: end }, { regions });
  it("a one-day season: that day has no season warning, the days around it warn", () => {
    const one = testland({ from: "12-04", to: "12-04" });
    assert.deepEqual(
      seasonWarnings(
        planned(planCreateMarket(inch("2026-12-04 00:00", "2026-12-05 00:00", one), chain())),
      ),
      [],
    );
    assert.deepEqual(
      seasonWarnings(
        planned(
          planCreateMarket(
            inch("2026-12-03 00:00", "2026-12-04 00:00", one),
            chain({ now: near("2026-12-03 00:00") }),
          ),
        ),
      ),
      [SEASON("Testland", "12-04", "12-04")],
    );
    assert.deepEqual(
      seasonWarnings(
        planned(planCreateMarket(inch("2026-12-05 00:00", "2026-12-06 00:00", one), chain())),
      ),
      [SEASON("Testland", "12-04", "12-04")],
    );
  });
  it("a region without season never warns (London BST: 01:00 local = 00:00 UTC)", () => {
    const p = planned(
      planCreateMarket(
        inch("2027-07-15 01:00", "2027-07-16 01:00", testland(undefined)),
        chain({ now: near("2027-07-15 01:00") }),
      ),
    );
    assert.deepEqual(seasonWarnings(p), []);
  });
  it("§20.12: a region missing from regions.yaml is an open label: planned, no season warning", () => {
    const p = planned(
      planCreateMarket(inputs({}, { regions: REGIONS.filter((r) => r.name !== "Alps") }), chain()),
    );
    assert.deepEqual(seasonWarnings(p), []);
    assert.equal(p.rulesText, G1.textStands(), "the rules text does not change (§20.12)");
  });
});

// ---------------------------------------------------------------- step 6: window

describe("planCreateMarket step 6: window (O7, SPEC §6.4 item 10)", () => {
  // §20.12a (corrected 2026-12-03): the 5-day trading length is a guideline: a warning, never a refusal.
  it("7 days (604_800 s) are accepted without --owner-exception, with the 5-day guideline warning", () => {
    const p = planned(planCreateMarket(inputs({ windowEnd: "2026-12-10 07:00" }), chain()));
    assert.equal(p.windowEnd - p.windowStart, 604_800n);
    assert.equal(p.days.length, 7);
    const w = p.warnings.filter((x) =>
      x.startsWith("warning: market would trade for more than 5 days (window_end - now = "),
    );
    assert.equal(w.length, 1, p.warnings.join("\n"));
    assert.match(w[0]!, / s > 432000\); guideline only$/);
  });
  it("8 days are refused", () => {
    refused(planCreateMarket(inputs({ windowEnd: "2026-12-11 07:00" }), chain()), "window");
  });
  it("7 days and one minute (604_860 s; the smallest step above 604_800 the flags allow) are refused", () => {
    refused(planCreateMarket(inputs({ windowEnd: "2026-12-10 07:01" }), chain()), "window");
  });
  it("a start one minute off a measuring-day boundary is refused", () => {
    refused(planCreateMarket(inputs({ windowStart: "2026-12-03 07:01" }), chain()), "window");
    refused(planCreateMarket(inputs({ windowStart: "2026-12-03 06:59" }), chain()), "window");
  });
  it("an end one minute off a measuring-day boundary is refused", () => {
    refused(planCreateMarket(inputs({ windowEnd: "2026-12-06 06:59" }), chain()), "window");
    refused(planCreateMarket(inputs({ windowEnd: "2026-12-06 07:01" }), chain()), "window");
  });
  it("start == end and start > end are refused", () => {
    refused(planCreateMarket(inputs({ windowEnd: G1.windowStartLocal }), chain()), "window");
    refused(
      planCreateMarket(
        inputs({ windowStart: G1.windowEndLocal, windowEnd: G1.windowStartLocal }),
        chain({ now: 0n }),
      ),
      "window",
    );
  });
  it("a one-day window is accepted", () => {
    assert.equal(
      planned(planCreateMarket(inputs({ windowEnd: "2026-12-04 07:00" }), chain())).days.length,
      1,
    );
  });
  it("local times are read in the entry's tz (Europe/Zurich), not UTC", () => {
    refused(
      planCreateMarket(
        inputs({ windowStart: "2026-12-03 06:00", windowEnd: "2026-12-06 06:00" }),
        chain(),
      ),
      "window",
    );
  });
  it("a local time in a DST fold (occurs twice) is refused", () => {
    refused(
      planCreateMarket(
        inputs(
          {
            source: 31,
            resort: "Inchville",
            windowStart: "2026-10-25 01:30",
            windowEnd: "2026-10-27 00:00",
          },
          { regions: [{ name: "Testland", code: "TESTLAND" }] },
        ),
        chain({ now: 0n }),
      ),
      "window",
    );
  });
  it("a local time in a DST gap (does not exist) is refused", () => {
    refused(
      planCreateMarket(
        inputs(
          {
            source: 31,
            resort: "Inchville",
            windowStart: "2027-03-28 01:30",
            windowEnd: "2027-03-30 00:00",
          },
          { regions: [{ name: "Testland", code: "TESTLAND" }] },
        ),
        chain({ now: 0n }),
      ),
      "window",
    );
  });
});

// ---------------------------------------------------------------- step 7: parameters

describe("planCreateMarket step 7: threshold, opening price, resort, seed", () => {
  const rich = () => chain({ adminPowusd: 3_000_000_000n });
  for (const [t, ok] of [
    [0, false],
    [1, true],
    [4_294_967_295, true],
    [4_294_967_296, false],
  ] as const) {
    it(`threshold_mm ${t} ${ok ? "accepted" : "refused"}`, () => {
      const r = planCreateMarket(inputs({ thresholdMm: t }), chain());
      if (ok) planned(r);
      else refused(r, "params");
    });
  }
  for (const [p, ok] of [
    [2_999, false],
    [3_000, true],
    [5_000, true],
    [7_000, true],
    [7_001, false],
    [0, false],
    [10_000, false],
  ] as const) {
    it(`opening_p_bps ${p} ${ok ? "accepted" : "refused"}`, () => {
      const r = planCreateMarket(inputs({ openingPBps: p }), chain());
      if (ok) planned(r);
      else refused(r, "params");
    });
  }
  for (const [s, ok] of [
    [0n, false],
    [1_000n, false],
    [1_001n, true],
    [2_000_000_000n, true],
    [2_000_000_001n, false],
  ] as const) {
    it(`seed ${s} ${ok ? "accepted" : "refused"}`, () => {
      const r = planCreateMarket(inputs({ seed: s }), rich());
      if (ok) planned(r);
      else refused(r, "params");
    });
  }
  it("resort of 32 UTF-8 bytes accepted, 33 refused (bytes, not characters)", () => {
    planned(planCreateMarket(inputs({ resort: "é".repeat(16) }), chain()));
    planned(planCreateMarket(inputs({ resort: "a".repeat(32) }), chain()));
    refused(planCreateMarket(inputs({ resort: `${"é".repeat(16)}a` }), chain()), "params");
    refused(planCreateMarket(inputs({ resort: "a".repeat(33) }), chain()), "params");
  });
  for (const bad of [
    "",
    "Zer\nmatt",
    "Zer\tmatt",
    "Zer\u0000matt",
    "Zer​matt",
    "Zer‮matt",
    "﻿Zermatt",
  ]) {
    it(`resort ${JSON.stringify(bad)} refused (empty, control or format character)`, () => {
      refused(planCreateMarket(inputs({ resort: bad }), chain()), "params");
    });
  }
});

// ---------------------------------------------------------------- steps 8–13

describe("planCreateMarket steps 8–13", () => {
  it("8: an admin key other than config.admin is refused", () => {
    refused(planCreateMarket(inputs({}, { adminPubkey: STRANGER }), chain()), "admin-key");
  });
  it("9: a program account that is not executable is refused", () => {
    refused(planCreateMarket(inputs(), chain({ programExecutable: false })), "program");
  });
  it("10: Config.admin different from the admin key is refused", () => {
    refused(
      planCreateMarket(inputs(), chain({ config: chainConfig(roles, { admin: STRANGER }) })),
      "chain",
    );
  });
  it("10: a paused Config is refused", () => {
    refused(
      planCreateMarket(inputs(), chain({ config: chainConfig(roles, { paused: true }) })),
      "chain",
    );
  });
  it("10: Config.usdc_mint different from config.powusdMint is refused", () => {
    refused(
      planCreateMarket(inputs(), chain({ config: chainConfig(roles, { usdc_mint: STRANGER }) })),
      "chain",
    );
  });
  it("10: window_start > now: now = window_start − 1 accepted, now = window_start refused", () => {
    planned(planCreateMarket(inputs(), chain({ now: WS - 1n })));
    refused(planCreateMarket(inputs(), chain({ now: WS })), "chain");
    refused(planCreateMarket(inputs(), chain({ now: WS + 3_600n })), "chain");
  });
  // §20.12a: the 72 h lead warning is dropped; step 10 only WARNS when a market
  // would trade for more than 5 days (window_end - now > 432_000 s): a guideline, no refusal, no owner exception.
  it("10: window_end - now = 432_000 s is accepted, with no lead-time warning", () => {
    const p = planned(planCreateMarket(inputs(), chain({ now: WE - 432_000n })));
    assert.deepEqual(p.warnings, []);
  });
  it("10: window_end - now = 432_001 s is planned with exactly the guideline warning", () => {
    const p = planned(planCreateMarket(inputs(), chain({ now: WE - 432_001n })));
    assert.deepEqual(p.warnings, [
      "warning: market would trade for more than 5 days (window_end - now = 432001 s > 432000); guideline only",
    ]);
  });
  it("10: the warning carries the real n (window_start 30 days away); still planned", () => {
    const now = WS - 30n * DAY;
    const p = planned(planCreateMarket(inputs(), chain({ now })));
    assert.ok(
      p.warnings.includes(
        `warning: market would trade for more than 5 days (window_end - now = ${String(WE - now)} s > 432000); guideline only`,
      ),
      p.warnings.join("\n"),
    );
  });
  it("10: --owner-exception changes nothing about it (still the same warning; nothing to override)", () => {
    const p = planned(
      planCreateMarket(
        inputs({ ownerException: "Owner approved: long lead for a big storm" }),
        chain({ now: WE - 432_001n }),
      ),
    );
    assert.equal(
      p.warnings.filter((x) =>
        x.startsWith("warning: market would trade for more than 5 days (window_end - now = "),
      ).length,
      1,
    );
  });
  it("10: the old 72 h lead warning is gone (one-day window, window_start 72 h + 1 s away)", () => {
    const p = planned(
      planCreateMarket(inputs({ windowEnd: "2026-12-04 07:00" }), chain({ now: WS - 259_201n })),
    );
    assert.ok(p.windowEnd - (WS - 259_201n) <= 432_000n, "guard: within the 5-day cap");
    assert.deepEqual(p.warnings, []);
  });
  it("11: a given market id other than Config.next_market_id is refused", () => {
    refused(planCreateMarket(inputs({ marketId: 124n }), chain()), "market-id");
    refused(planCreateMarket(inputs({ marketId: 122n }), chain()), "market-id");
  });
  it("11: an overlapping market of the same source is refused (not 'already done')", () => {
    const r = refused(
      planCreateMarket(
        inputs(),
        chain({ markets: [existing({ window_start: WS - DAY, window_end: WS + DAY })] }),
      ),
      "market-id",
    );
    assert.ok(!r.message.includes("already done"), r.message);
  });
  it("11: a market of the same source ending at window_start or starting at window_end is fine", () => {
    planned(
      planCreateMarket(
        inputs(),
        chain({
          markets: [
            existing({ window_start: WS - 3n * DAY, window_end: WS }),
            existing({ market_id: 51n, window_start: WE, window_end: WE + DAY }),
          ],
        }),
      ),
    );
  });
  it("11: the same window on another source is fine", () => {
    planned(planCreateMarket(inputs(), chain({ markets: [existing({ source_id: 1 })] })));
  });
  it("11: the same creation in status Created resumes the seed (next resolves to it)", () => {
    const m = existing({ market_id: 123n, status: "Created", y: 0n, n: 0n, total_shares: 0n });
    const cfg = chainConfig(roles, { next_market_id: 124n });
    for (const marketId of ["next", 123n] as const) {
      const p = planned(
        planCreateMarket(inputs({ marketId }), chain({ config: cfg, markets: [m] })),
      );
      assert.equal(p.action, "resume-seed");
      assert.equal(p.marketId, 123n);
      assert.ok(p.market.equals(m.address));
    }
  });
  for (const status of ["Trading", "Proposed", "Disputed", "Finalized"] as const) {
    it(`11: the same creation in status ${status} is refused as already done`, () => {
      const m = existing({ market_id: 123n, status });
      const cfg = chainConfig(roles, { next_market_id: 124n });
      const r = refused(
        planCreateMarket(inputs(), chain({ config: cfg, markets: [m] })),
        "market-id",
      );
      assert.equal(
        r.message,
        `refused: already done (market ${m.address.toBase58()}, status ${status})`,
      );
    });
  }
  it("11: a Created market differing in opening price is an overlap, not a resume", () => {
    const m = existing({ market_id: 123n, status: "Created", opening_p_bps: 6_000 });
    const cfg = chainConfig(roles, { next_market_id: 124n });
    const r = refused(
      planCreateMarket(inputs(), chain({ config: cfg, markets: [m] })),
      "market-id",
    );
    assert.ok(!r.message.includes("already done"));
  });
  it("12: a rules.ts validation error (dispute_window 0 on chain) is a refusal", () => {
    refused(
      planCreateMarket(inputs(), chain({ config: chainConfig(roles, { dispute_window: 0n }) })),
      "rules",
    );
  });
  it("13: powUSD: seed − 1 refused with the plain message, exactly seed accepted", () => {
    const r = refused(planCreateMarket(inputs(), chain({ adminPowusd: 99_999_999n })), "funds");
    assert.ok(r.message.includes("the admin holds"), r.message);
    assert.ok(r.message.includes("mint first (runbook step 3)"), r.message);
    planned(planCreateMarket(inputs(), chain({ adminPowusd: 100_000_000n })));
  });
  it("13: a missing admin powUSD ATA is refused", () => {
    refused(planCreateMarket(inputs(), chain({ adminPowusd: null })), "funds");
  });
  it("13: admin SOL 0.1 accepted, one lamport less refused", () => {
    planned(planCreateMarket(inputs(), chain({ adminLamports: 100_000_000n })));
    refused(planCreateMarket(inputs(), chain({ adminLamports: 99_999_999n })), "funds");
  });
});

describe("planCreateMarket: the first failing step wins (§18.4 order)", () => {
  const cases: [
    string,
    Partial<CreateArgs>,
    Partial<CreateInputs>,
    Partial<CreateChainState>,
    string,
  ][] = [
    ["4 before 7", { source: 99, seed: 5n }, {}, {}, "source"],
    [
      // §20.12: step 5 never refuses; an off-season window with a bad --resort refuses at step 7
      "5 (off-season, a warning only) does not stop step 7",
      { source: 1, resort: "", windowStart: "2027-05-01 08:00", windowEnd: "2027-05-02 08:00" },
      {},
      { now: 0n },
      "params",
    ],
    ["6 before 7", { windowEnd: "2026-12-06 07:01", openingPBps: 1 }, {}, {}, "window"],
    ["7 before 8", { thresholdMm: 0 }, { adminPubkey: STRANGER }, {}, "params"],
    ["8 before 9", {}, { adminPubkey: STRANGER }, { programExecutable: false }, "admin-key"],
    ["9 before 10", {}, {}, { programExecutable: false, now: WS }, "program"],
    ["10 before 11", { marketId: 999n }, {}, { now: WS }, "chain"],
    [
      "11 before 12",
      { marketId: 999n },
      {},
      { config: chainConfig(roles, { dispute_window: 0n }) },
      "market-id",
    ],
    [
      "12 before 13",
      {},
      {},
      { config: chainConfig(roles, { dispute_window: 0n }), adminPowusd: null },
      "rules",
    ],
  ];
  for (const [name, a, i, c, check] of cases) {
    it(name, () => {
      refused(planCreateMarket(inputs(a, i), chain(c)), check);
    });
  }
});

describe("checkCreateInputs (steps 4–7 without keys or chain)", () => {
  const base = () => ({ args: args(), config, sources, regions: REGIONS });
  it("returns the window instants", () => {
    const r = checkCreateInputs(base());
    if (r.kind !== "ok") assert.fail(r.message);
    assert.equal(r.windowStart, WS);
    assert.equal(r.windowEnd, WE);
  });
  for (const [a, check] of [
    [{ source: 12 }, "source"],
    [{ windowEnd: "2026-12-11 07:00" }, "window"],
    [{ seed: 1_000n }, "params"],
  ] as [Partial<CreateArgs>, string][]) {
    it(`refuses ${check} like the planner`, () => {
      const r = checkCreateInputs({ ...base(), args: args(a) });
      if (r.kind !== "refused") assert.fail("expected a refusal");
      assert.equal(r.check, check);
    });
  }
});

// ---------------------------------------------------------------- runCreateMarket (injected I/O)

interface Env {
  dir: string;
  rec: string;
  regions: string;
  sources: string;
  config: string;
  chain: FakeChain;
  argv: (extra?: string[], over?: Record<string, string>) => string[];
}
/** Display point of fixture source 1 (Cervinia, a resort report without resort_lat/lon). */
const CERVINIA_DISPLAY = { 1: { lat: 45.9336, lon: 7.6294, region: "Alps", name: "Cervinia" } };
function env(o: { now?: bigint; configOver?: Parameters<typeof writeAdminConfig>[2] } = {}): Env {
  const d = makeTmpDir("admin-create-run");
  // rule (§20.14 note): new markets need an auto source; these tests are about the run itself,
  // so source 7 and its backup 8 are their auto twins (same id, name, url: the rules text and G1 are unchanged)
  const f = writeAutoAdminSources(d);
  const regions = writeAdminRegions(d);
  const cfg = writeAdminConfig(d, roles, o.configOver ?? {});
  const rec = join(d, "records");
  const c = new FakeChain(chainConfig(roles), o.now ?? WS - DAY);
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
    "--source": "7",
    "--resort": "Zermatt",
    "--window-start": G1.windowStartLocal,
    "--window-end": G1.windowEndLocal,
    "--threshold-mm": "250",
    "--market-id": "next",
    "--opening-p-bps": "5000",
    "--low-confidence": "false",
    "--seed": "100000000",
    "--storm-id": "ALPS-20261203-zermatt",
  };
  return {
    dir: d,
    rec,
    regions,
    sources: f.sources,
    config: cfg,
    chain: c,
    argv: (extra = [], over = {}) => [
      ...Object.entries({ ...flags, ...over }).flatMap(([k, v]) => [k, v]),
      ...extra,
    ],
  };
}
const recordPath = (e: Env, id = 123n) => join(e.rec, "markets", `${id}.json`);

describe("runCreateMarket: dry run, prompt, sends (§18.3, O20)", () => {
  it("--dry-run prints rules text, hash and summary, sends nothing, writes nothing, never prompts", async () => {
    const e = env();
    const r = await runTool(runCreateMarket, e.argv(["--dry-run"]), {
      chain: e.chain,
      isTTY: false,
    });
    assert.equal(r.code, 0, r.all);
    assert.equal(e.chain.sends.length, 0);
    assert.equal(r.prompts, 0);
    assert.equal(existsSync(e.rec), false, "no records dir");
    for (const line of G1.textStands().trimEnd().split("\n"))
      assert.ok(r.out.includes(line) || r.all.includes(line), line);
    assert.ok(r.all.includes(G1.hashStands()), "rules SHA-256 printed");
    assert.ok(r.all.includes(pdas.market(123n)[0].toBase58()), "market address printed");
    assert.ok(r.all.includes("Zermatt"), "display name printed");
    assert.ok(!r.all.includes("refused:"));
  });
  it("typed yes: create_market alone, then [ATA×3][seed_liquidity], both paid by the admin", async () => {
    const e = env();
    let recordAtSeed: Record<string, unknown> | null = null;
    e.chain.beforeSend = (tx) => {
      if (tx.names.includes("seed_liquidity")) recordAtSeed = readJson(recordPath(e));
    };
    const r = await runTool(runCreateMarket, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r.code, 0, r.all);
    assert.equal(r.prompts, 1);
    assert.equal(e.chain.sends.length, 2);
    const [c, s] = e.chain.sends;
    assert.deepEqual(c!.names, ["create_market"]);
    assert.deepEqual(assertAllowedIxs(c!.ixs), ["create_market"]);
    assert.deepEqual(c!.signers, [ADMIN.toBase58()]);
    assert.deepEqual(s!.names, ["seed_liquidity"]);
    assert.deepEqual(assertAllowedIxs(s!.ixs), ["seed_liquidity"]);
    assert.deepEqual(s!.signers, [ADMIN.toBase58()]);
    assert.equal(s!.ixs.filter((ix) => !ix.programId.equals(PROGRAM_ID)).length >= 3, true);
    assert.ok(recordAtSeed, "the created record exists before the seed is sent");
    const rs = recordAtSeed as Record<string, unknown>;
    assert.equal(rs["state"], "created");
    assert.equal((rs["txs"] as Record<string, unknown>)["create_market"], c!.signature);
    const m = e.chain.getMarket(pdas.market(123n)[0]);
    assert.equal(m.status, "Trading");
    assert.equal(Buffer.from(m.rules_hash).toString("hex"), G1.hashStands());
  });
  it("the seeded record has every §18.6 field", async () => {
    const e = env();
    const r = await runTool(runCreateMarket, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r.code, 0, r.all);
    const text = readFileSync(recordPath(e), "utf8");
    const rec = JSON.parse(text) as Record<string, unknown>;
    assert.ok(text.startsWith('{\n  "'), "2-space indent");
    assert.equal(rec["kind"], "pow.create-market/1");
    assert.equal(rec["cluster"], "localnet");
    assert.equal(rec["program_id"], PROGRAM_ID.toBase58());
    assert.equal(rec["market"], pdas.market(123n)[0].toBase58());
    assert.equal(rec["market_id"], "123");
    assert.equal(rec["state"], "seeded");
    assert.deepEqual(rec["inputs"], {
      source_id: 7,
      backup_source_id: null,
      resort: "Zermatt",
      tz: "Europe/Zurich",
      window_start_local: G1.windowStartLocal,
      window_end_local: G1.windowEndLocal,
      window_start: String(WS),
      window_end: String(WE),
      threshold_mm: 250,
      opening_p_bps: 5000,
      low_confidence: false,
      seed: "100000000",
      storm_id: "ALPS-20261203-zermatt", // §18.4 selection limits
    });
    assert.deepEqual(rec["config"], {
      admin: ADMIN.toBase58(),
      dispute_window: "43200",
      dispute_bond: "5000000",
    });
    assert.equal(rec["rules_version"], "v2");
    assert.equal(rec["rules_text"], G1.textStands());
    assert.equal(rec["rules_hash"], G1.hashStands());
    assert.deepEqual(rec["txs"], {
      create_market: e.chain.sends[0]!.signature,
      seed_liquidity: e.chain.sends[1]!.signature,
    });
    assert.equal(typeof rec["written_at"], "string");
    assert.ok(!Number.isNaN(Date.parse(rec["written_at"] as string)));
  });
  it("--backup 8 records backup_source_id 8 and rules v3", async () => {
    const e = env();
    const r = await runTool(runCreateMarket, e.argv(["--backup", "8"]), {
      chain: e.chain,
      answers: ["yes"],
    });
    assert.equal(r.code, 0, r.all);
    const rec = readJson(recordPath(e));
    assert.equal((rec["inputs"] as Record<string, unknown>)["backup_source_id"], 8);
    assert.equal(rec["rules_version"], "v3");
    assert.equal(rec["rules_hash"], G1.hashV3Stands());
  });
  for (const answer of ["no", "YES", "yes ", " yes", "y", "", "yes please", null]) {
    it(`answer ${JSON.stringify(answer)} cancels: exit 1, nothing sent or written`, async () => {
      const e = env();
      const r = await runTool(runCreateMarket, e.argv(), { chain: e.chain, answers: [answer] });
      assert.equal(r.code, 1, r.all);
      assert.ok(r.all.includes("cancelled, nothing sent"), r.all);
      assert.equal(e.chain.sends.length, 0);
      assert.equal(existsSync(recordPath(e)), false);
    });
  }
  it("--yes without a terminal skips the prompt (localnet)", async () => {
    const e = env();
    const r = await runTool(runCreateMarket, e.argv(["--yes"]), { chain: e.chain, isTTY: false });
    assert.equal(r.code, 0, r.all);
    assert.equal(r.prompts, 0);
    assert.equal(e.chain.sends.length, 2);
  });
  it("no terminal and no --yes: exit 2 before config, guard or chain", async () => {
    const e = env();
    const r = await runTool(runCreateMarket, e.argv(), { chain: e.chain, isTTY: false });
    assert.equal(r.code, 2);
    refusedLine(r);
    assert.equal(r.fetchCalls.length, 0);
    assert.equal(r.chainCreated, false);
    assert.equal(r.prompts, 0);
  });
  it("--yes with --dry-run: exit 2, nothing sent", async () => {
    const e = env();
    const r = await runTool(runCreateMarket, e.argv(["--yes", "--dry-run"]), { chain: e.chain });
    assert.equal(r.code, 2);
    refusedLine(r);
    assert.equal(e.chain.sends.length, 0);
  });
  it("every refusal is one refused: line and exit 2 (a window of 8 days)", async () => {
    const e = env();
    const r = await runTool(runCreateMarket, e.argv([], { "--window-end": "2026-12-11 07:00" }), {
      chain: e.chain,
    });
    assert.equal(r.code, 2);
    assert.ok(refusedLine(r).startsWith("refused:"), refusedLine(r));
    assert.equal([...r.out, ...r.err].filter((l) => l.startsWith("refused:")).length, 1);
    assert.equal(e.chain.sends.length, 0);
  });
  it("§20.12: off-season is no refusal: the run prints the exact season warning line and creates the market", async () => {
    const e = env({ now: near("2027-05-01 08:00") });
    const r = await runTool(
      runCreateMarket,
      e.argv([], {
        "--source": "1",
        "--resort": "Cervinia",
        "--window-start": "2027-05-01 08:00",
        "--window-end": "2027-05-02 08:00",
        // S: source 1 has no resort_lat/lon; its resort point comes from display.yaml
        "--display": writeAdminDisplay(e.dir, CERVINIA_DISPLAY),
      }),
      { chain: e.chain, answers: ["yes"] },
    );
    assert.equal(r.code, 0, r.all);
    assert.ok(
      [...r.out, ...r.err].includes(
        "warning: region Alps is outside its usual season (11-01–04-30)",
      ),
      r.all,
    );
    assert.equal([...r.out, ...r.err].filter((l) => l.startsWith("refused:")).length, 0);
    assert.equal(e.chain.sends.length, 2);
  });
  it("§20.12: --dry-run off-season prints the season warning too, sends nothing", async () => {
    const e = env({ now: near("2027-05-01 08:00") });
    const r = await runTool(
      runCreateMarket,
      e.argv(["--dry-run"], {
        "--source": "1",
        "--resort": "Cervinia",
        "--window-start": "2027-05-01 08:00",
        "--window-end": "2027-05-02 08:00",
        // S: source 1 has no resort_lat/lon; its resort point comes from display.yaml
        "--display": writeAdminDisplay(e.dir, CERVINIA_DISPLAY),
      }),
      { chain: e.chain, isTTY: false },
    );
    assert.equal(r.code, 0, r.all);
    assert.ok(
      r.all.includes("warning: region Alps is outside its usual season (11-01–04-30)"),
      r.all,
    );
    assert.equal(e.chain.sends.length, 0);
  });
});

describe("runCreateMarket: cluster guard first, keys from explicit paths only (§18.3, O20)", () => {
  for (const [name, genesis] of [
    ["mainnet-beta", GENESIS.mainnetBeta],
    ["testnet", GENESIS.testnet],
    ["devnet with a localnet config", GENESIS.devnet],
  ] as const) {
    it(`${name} genesis: exit 2, no key file touched, no chain built`, async () => {
      const e = env();
      const spy = spyFs();
      let r;
      try {
        r = await runTool(runCreateMarket, e.argv(), { chain: e.chain, genesis, answers: ["yes"] });
      } finally {
        spy.restore();
      }
      assert.equal(r.code, 2);
      assert.ok(refusedLine(r).includes("cluster"), refusedLine(r));
      assert.ok(!spy.touched.includes(roles.admin.path), "the admin key was touched");
      assert.equal(r.chainCreated, false);
      assert.equal(e.chain.sends.length, 0);
    });
  }
  it("a devnet config against a local chain is refused", async () => {
    const e = env({ configOver: { cluster: "devnet", name: "devnet.json" } });
    const r = await runTool(runCreateMarket, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r.code, 2);
    assert.equal(e.chain.sends.length, 0);
  });
  it("a non-local hostname with an unknown genesis is refused", async () => {
    const e = env();
    const r = await runTool(runCreateMarket, e.argv(), {
      chain: e.chain,
      rpcUrl: "https://rpc.example.com",
      answers: ["yes"],
    });
    assert.equal(r.code, 2);
    assert.equal(r.chainCreated, false);
  });
  it("no RPC_URL is refused", async () => {
    const e = env();
    const r = await runTool(runCreateMarket, e.argv(), {
      chain: e.chain,
      rpcUrl: null,
      answers: ["yes"],
    });
    assert.equal(r.code, 2);
    assert.equal(e.chain.sends.length, 0);
  });
  it("a FIFO key path with a refused guard: exit 2 without blocking", async () => {
    const e = env();
    const fifo = join(e.dir, "admin-fifo.json");
    const mk = spawnSync("mkfifo", [fifo]);
    assert.equal(mk.status, 0, "mkfifo");
    const r = await runTool(runCreateMarket, e.argv([], { "--admin-key": fifo }), {
      chain: e.chain,
      genesis: GENESIS.mainnetBeta,
    });
    assert.equal(r.code, 2);
    assert.ok(refusedLine(r).includes("cluster"));
  });
  it("in a full dry run the guard's getGenesisHash comes before any access to the key file", async () => {
    const e = env();
    const events: string[] = [];
    const spy = spyFs(events);
    let r;
    try {
      r = await runTool(runCreateMarket, e.argv(["--dry-run"]), { chain: e.chain, events });
    } finally {
      spy.restore();
    }
    assert.equal(r.code, 0, r.all);
    const guard = events.indexOf("fetch:getGenesisHash");
    const key = events.findIndex((x) => x === `fs:${roles.admin.path}`);
    assert.ok(guard >= 0, "guard ran");
    assert.ok(key > guard, `key file accessed at ${key}, guard at ${guard}`);
  });
  // §20.12: step 5 no longer refuses; the earliest input refusal before the key is step 6 (window).
  it("a refusal at step 6 happens before the admin key is opened (step 8)", async () => {
    const e = env();
    const spy = spyFs();
    let r;
    try {
      r = await runTool(runCreateMarket, e.argv([], { "--window-end": "2026-12-11 07:00" }), {
        chain: e.chain,
      });
    } finally {
      spy.restore();
    }
    assert.equal(r.code, 2);
    assert.ok(!spy.touched.includes(roles.admin.path));
  });
  it("services §1.2 key rules: mode 0644, a directory, a missing file → exit 2, no send", async () => {
    const e = env();
    const loose = join(e.dir, "loose.json");
    writeFileSync(loose, readFileSync(roles.admin.path));
    chmodSync(loose, 0o644);
    const asDir = join(e.dir, "key-dir");
    mkdirSync(asDir);
    for (const p of [loose, asDir, join(e.dir, "missing.json")]) {
      const r = await runTool(runCreateMarket, e.argv([], { "--admin-key": p }), {
        chain: e.chain,
        answers: ["yes"],
      });
      assert.equal(r.code, 2, p);
      refusedLine(r);
      assertNoneIn(r.all, secretEncodings(roles.admin.keypair), "admin secret key");
    }
    assert.equal(e.chain.sends.length, 0);
  });
  it("a valid key that is not config.admin is refused", async () => {
    const e = env();
    const r = await runTool(runCreateMarket, e.argv([], { "--admin-key": roles.stranger.path }), {
      chain: e.chain,
      answers: ["yes"],
    });
    assert.equal(r.code, 2);
    assert.equal(e.chain.sends.length, 0);
  });
  it("no key material in any output or record of a full run; RPC path and query never printed", async () => {
    const e = env();
    const r = await runTool(runCreateMarket, e.argv(), {
      chain: e.chain,
      answers: ["yes"],
      rpcUrl: "http://127.0.0.1:8899/s3cretpath?api-key=K3YVALUE123",
    });
    assert.equal(r.code, 0, r.all);
    const text = r.all + allFilesText(e.rec);
    for (const k of [roles.admin, ...roles.oracle, roles.keeper])
      assertNoneIn(text, secretEncodings(k.keypair), "secret key");
    assert.ok(!r.all.includes("s3cretpath"));
    assert.ok(!r.all.includes("K3YVALUE123"));
  });
});

describe("runCreateMarket: inputs that fail to load (steps 2, 3, 9)", () => {
  it("a missing lock, sources or regions file → exit 2", async () => {
    const overs: Record<string, string>[] = [
      { "--sources": "/nonexistent/sources.yaml" },
      { "--regions": "/nonexistent/regions.yaml" },
    ];
    for (const over of overs) {
      const e = env();
      const r = await runTool(runCreateMarket, e.argv([], over), {
        chain: e.chain,
        answers: ["yes"],
      });
      assert.equal(r.code, 2, JSON.stringify(over));
      refusedLine(r);
    }
    const e = env();
    const noLock = makeTmpDir("admin-nolock");
    writeFileSync(join(noLock, "sources.yaml"), readFileSync(e.sources));
    const r = await runTool(
      runCreateMarket,
      e.argv([], { "--sources": join(noLock, "sources.yaml") }),
      {
        chain: e.chain,
        answers: ["yes"],
      },
    );
    assert.equal(r.code, 2);
  });
  it("a missing config file → exit 2", async () => {
    const e = env();
    const r = await runTool(runCreateMarket, e.argv([], { "--config": "/nonexistent.json" }), {
      chain: e.chain,
    });
    assert.equal(r.code, 2);
  });
  it("an IDL whose address is not programId → exit 2", async () => {
    const e = env();
    const idl = JSON.parse(readFileSync(IDL_PATH, "utf8")) as Record<string, unknown>;
    idl["address"] = roles.stranger.keypair.publicKey.toBase58();
    const p = join(e.dir, "other-idl.json");
    writeFileSync(p, JSON.stringify(idl));
    const r = await runTool(runCreateMarket, e.argv([], { "--idl": p }), {
      chain: e.chain,
      answers: ["yes"],
    });
    assert.equal(r.code, 2);
    assert.equal(e.chain.sends.length, 0);
  });
  it("a program account that is not executable → exit 2", async () => {
    const e = env();
    e.chain.executable = false;
    const r = await runTool(runCreateMarket, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r.code, 2);
    assert.equal(e.chain.sends.length, 0);
  });
});

describe("runCreateMarket: idempotency and failures (§18.3, §18.4 steps 11, 16–18, O22)", () => {
  it("a re-run of a done creation sends nothing: exit 2 already done", async () => {
    const e = env();
    assert.equal(
      (await runTool(runCreateMarket, e.argv(), { chain: e.chain, answers: ["yes"] })).code,
      0,
    );
    const r = await runTool(runCreateMarket, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r.code, 2);
    assert.ok(refusedLine(r).startsWith("refused: already done (market "), refusedLine(r));
    assert.equal(e.chain.sends.length, 2, "no third transaction");
  });
  it("a failed create send: exit 1, the IDL error name printed, no seed, no record", async () => {
    const e = env();
    e.chain.failSend = (names) => (names.includes("create_market") ? "MarketIdMismatch" : null);
    const r = await runTool(runCreateMarket, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r.code, 1);
    assert.ok(r.all.includes("MarketIdMismatch"), r.all);
    assert.equal(e.chain.sends.length, 1, "one attempt, no retry");
    assert.equal(existsSync(recordPath(e)), false);
  });
  it("a failed seed send: exit 1, record created; the re-run sends the seed only", async () => {
    const e = env();
    e.chain.failSend = (names) => (names.includes("seed_liquidity") ? "InsufficientFunds" : null);
    const r1 = await runTool(runCreateMarket, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r1.code, 1);
    assert.ok(r1.all.includes("InsufficientFunds"));
    assert.equal(readJson(recordPath(e))["state"], "created");
    assert.equal(e.chain.getMarket(pdas.market(123n)[0]).status, "Created");
    e.chain.failSend = null;
    const before = e.chain.sends.length;
    const r2 = await runTool(runCreateMarket, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r2.code, 0, r2.all);
    const sent = e.chain.sends.slice(before);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0]!.names, ["seed_liquidity"]);
    assert.ok(!sent.some((t) => t.names.includes("create_market")));
    const rec = readJson(recordPath(e));
    assert.equal(rec["state"], "seeded");
    assert.equal((rec["txs"] as Record<string, unknown>)["seed_liquidity"], sent[0]!.signature);
  });
  it("a read-back mismatch after the seed: exit 1 with a loud mismatch line", async () => {
    const e = env();
    e.chain.afterSend = (tx) => {
      if (tx.names.includes("seed_liquidity"))
        e.chain.getMarket(pdas.market(123n)[0]).rules_hash = new Uint8Array(32).fill(7);
    };
    const r = await runTool(runCreateMarket, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r.code, 1);
    assert.ok(/mismatch/i.test(r.all), r.all);
  });
  it("O20: every transaction sent uses only the allowed programs and instructions", async () => {
    const e = env();
    const r = await runTool(runCreateMarket, e.argv(["--cu-price", "5"]), {
      chain: e.chain,
      answers: ["yes"],
    });
    assert.equal(r.code, 0, r.all);
    for (const tx of e.chain.sends)
      for (const n of assertAllowedIxs(tx.ixs)) assert.ok(ALLOWED_POW_IXS.includes(n));
  });
});

describe("the CLI entry (node src/admin/create-market.ts)", () => {
  const entry = join(import.meta.dirname, "../../../src/admin/create-market.ts");
  it("an unknown flag exits 2 with one refused: line", () => {
    const r = spawnSync(process.execPath, [entry, "--bogus"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "" },
      timeout: 30_000,
    });
    assert.equal(r.status, 2, r.stderr + r.stdout);
    assert.ok(`${r.stdout}\n${r.stderr}`.split("\n").some((l) => l.startsWith("refused:")));
  });
  it("without a terminal and without --yes it exits 2 before anything else", () => {
    const e = env();
    const r = spawnSync(process.execPath, [entry, ...e.argv()], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "" },
      input: "yes\n",
      timeout: 30_000,
    });
    assert.equal(r.status, 2, r.stderr + r.stdout);
  });
});

describe("runCreateMarket: token labels after the seed (SPEC §7.6)", () => {
  const labelMints = () => {
    const m = pdas.market(123n)[0];
    return [pdas.yesMint(m)[0], pdas.noMint(m)[0], pdas.lpMint(m)[0]];
  };
  it("with --tokens-dir: a third transaction with the three label instructions, then the JSON files and the record", async () => {
    const e = env();
    const tokens = join(e.dir, "tokens");
    const r = await runTool(runCreateMarket, e.argv(["--tokens-dir", tokens]), {
      chain: e.chain,
      answers: ["yes"],
    });
    assert.equal(r.code, 0, r.all);
    assert.equal(e.chain.sends.length, 3);
    const t = e.chain.sends[2]!;
    assert.deepEqual(
      t.names.filter((n) => n === "set_market_token_metadata"),
      ["set_market_token_metadata", "set_market_token_metadata", "set_market_token_metadata"],
    );
    assert.deepEqual(t.signers, [ADMIN.toBase58()]);
    for (const mint of labelMints()) {
      const j = readJson(join(tokens, `${mint.toBase58()}.json`));
      assert.ok(String(j["name"]).startsWith("Zermatt "));
      assert.ok(String(j["description"]).includes("Devnet test token, no real value."));
    }
    const rec = readJson(recordPath(e));
    assert.equal((rec["token_labels"] as Record<string, unknown>)["state"], "sent");
    assert.equal((rec["token_labels"] as Record<string, unknown>)["tx"], t.signature);
  });
  it("a failing label transaction leaves the market open and prints the retry command", async () => {
    const e = env();
    e.chain.failSend = (names) =>
      names.includes("set_market_token_metadata") ? "InvalidTokenMetadata" : null;
    const r = await runTool(runCreateMarket, e.argv(["--tokens-dir", join(e.dir, "tokens")]), {
      chain: e.chain,
      answers: ["yes"],
    });
    assert.equal(r.code, 1);
    assert.equal(e.chain.getMarket(pdas.market(123n)[0]).status, "Trading");
    assert.ok(r.all.includes("oracle/dist/oracle/src/admin/token-labels.js market --id 123"));
    assert.equal(
      (readJson(recordPath(e))["token_labels"] as Record<string, unknown>)["state"],
      "failed",
    );
  });
  it("--dry-run with --tokens-dir shows 'transaction 3 (labels)' with the names, symbols and URIs and writes nothing", async () => {
    const e = env();
    const tokens = join(e.dir, "tokens-dry");
    const r = await runTool(runCreateMarket, e.argv(["--dry-run", "--tokens-dir", tokens]), {
      chain: e.chain,
      isTTY: false,
    });
    assert.equal(r.code, 0, r.all);
    assert.ok(r.all.includes("transaction 3 (labels)"));
    for (const side of ["YES", "NO", "LP"]) {
      assert.ok(
        r.all.includes(`"Zermatt ${side} · 25.5cm Dec 6"`) ||
          r.all.includes(`"Zermatt ${side} · 25cm Dec 6"`),
        side,
      );
      assert.ok(r.all.includes(`POW-${side}`));
    }
    for (const mint of labelMints())
      assert.ok(r.all.includes(`https://pow.markets/brand/tokens/${mint.toBase58()}.json`));
    assert.ok(r.all.includes("compute budget (compute unit limit)"));
    assert.equal(e.chain.sends.length, 0);
    assert.equal(existsSync(tokens), false);
  });
  it("the labels screen of create-market shows the maximum priority fee of transaction 3", async () => {
    const e = env();
    const r = await runTool(
      runCreateMarket,
      e.argv(["--dry-run", "--cu-price", "1000000", "--tokens-dir", join(e.dir, "t-fee")]),
      { chain: e.chain, isTTY: false },
    );
    assert.equal(r.code, 0, r.all);
    assert.ok(r.all.includes("compute-unit limit: 400000"));
    assert.ok(r.all.includes("maximum priority fee: 0.0004 SOL (400000 lamports) per transaction"));
  });
  it("a failed label transaction writes no JSON file", async () => {
    const e = env();
    const tokens = join(e.dir, "tokens-fail");
    e.chain.failSend = (names) =>
      names.includes("set_market_token_metadata") ? "InvalidTokenMetadata" : null;
    const r = await runTool(runCreateMarket, e.argv(["--tokens-dir", tokens]), {
      chain: e.chain,
      answers: ["yes"],
    });
    assert.equal(r.code, 1);
    assert.equal(existsSync(tokens), false);
  });
  it("--dry-run without --tokens-dir says the labels are skipped", async () => {
    const e = env();
    const r = await runTool(runCreateMarket, e.argv(["--dry-run"]), {
      chain: e.chain,
      isTTY: false,
    });
    assert.ok(r.all.includes("transaction 3 (labels): skipped"));
  });
  it("the create and seed transactions are byte-identical with and without --tokens-dir", async () => {
    const shape = (tx: {
      ixs: {
        programId: PublicKey;
        keys: { pubkey: PublicKey; isSigner: boolean; isWritable: boolean }[];
        data: Uint8Array;
      }[];
      signers: string[];
    }) =>
      JSON.stringify({
        signers: tx.signers,
        ixs: tx.ixs.map((ix) => ({
          p: ix.programId.toBase58(),
          k: ix.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]),
          d: Buffer.from(ix.data).toString("hex"),
        })),
      });
    const a = env();
    const b = env();
    const ra = await runTool(runCreateMarket, a.argv(), { chain: a.chain, answers: ["yes"] });
    const rb = await runTool(runCreateMarket, b.argv(["--tokens-dir", join(b.dir, "t")]), {
      chain: b.chain,
      answers: ["yes"],
    });
    assert.equal(ra.code, 0, ra.all);
    assert.equal(rb.code, 0, rb.all);
    assert.equal(a.chain.sends.length, 2);
    assert.equal(b.chain.sends.length, 3);
    assert.equal(shape(b.chain.sends[0]!), shape(a.chain.sends[0]!));
    assert.equal(shape(b.chain.sends[1]!), shape(a.chain.sends[1]!));
  });
  it("without --tokens-dir the create and seed transactions are unchanged and a hint is printed", async () => {
    const e = env();
    const r = await runTool(runCreateMarket, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r.code, 0, r.all);
    assert.equal(e.chain.sends.length, 2);
    assert.ok(r.all.includes("oracle/dist/oracle/src/admin/token-labels.js market --id 123"));
  });
});
