// docs/oracle.md §18.5, §18.6, O20, O22, SPEC §5.1, §5.2, §6.1, §6.3, services.md §2.5: the
// settle-manual tool. planSettlement (pure, steps 5–11 in order, at their boundaries: YES = the
// earliest prefix reaching the threshold, NO = every day), golden report bytes, and
// runSettleManual with an injected fake chain: nonce rule, signers from Config, evidence written
// before the send, records, idempotency, and no report bytes, signatures or keys in any output.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  planSettlement,
  runSettleManual,
  settlementReport,
  type SettleChainState,
  type SettleInputs,
  type SettlePlan,
} from "../../../src/admin/settle-manual.ts";
import type { DayArg, Refusal, SettleArgs, Unit } from "../../../src/admin/shared.ts";
import { buildRulesText, rulesHash } from "../../../src/rules.ts";
import { loadSources } from "../../../src/sources.ts";
import { loadConfig } from "../../../../services/common/src/config.ts";
import type { MarketAccount } from "../../../../services/common/src/types.ts";
import {
  pdas,
  refReportBytes,
  verifyDetached,
} from "../../../../services/common/test/helpers/program.ts";
import { INSTRUCTIONS_SYSVAR_ID } from "../../../../services/common/test/helpers/env.ts";
import {
  ADMIN_GOLDEN,
  COMPUTE_BUDGET_PROGRAM_ID,
  ED25519_PROGRAM_ID,
  FakeChain,
  G1,
  GENESIS,
  IDL_PATH,
  MIB,
  PROGRAM_ID,
  allFilesText,
  assertAllowedIxs,
  assertNoneIn,
  chainConfig,
  encodings,
  hex,
  makeMarket,
  makeRoles,
  readJson,
  refusedLine,
  runTool,
  secretEncodings,
  sha256hex,
  spyCryptoSign,
  spyFs,
  writeAdminConfig,
  writeAdminSources,
  writeFileIn,
  zerDayEnd,
  type Ix,
} from "../../helpers/admin.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const roles = makeRoles("admin-settle-keys");
const dir = makeTmpDir("admin-settle");
const files = writeAdminSources(dir);
const sources = loadSources(files.sources, files.lock);
const configPath = writeAdminConfig(dir, roles);
const config = loadConfig(configPath);
const ADDR = pdas.market(123n)[0];
const WS = G1.windowStart;
const WE = G1.windowEnd;
const NOW = WE + 3_600n; // 1796540400
const D1 = "2026-12-03";
const D2 = "2026-12-04";
const D3 = "2026-12-05";
const G1_HASH = Buffer.from(G1.hash(), "hex");
const G2_HASH = Buffer.from(G1.hashV3(), "hex");
const utc = (y: number, mo: number, d: number, h = 0) => BigInt(Date.UTC(y, mo - 1, d, h) / 1000);

/** `YYYY-MM-DD=<value><unit>[@id]` → DayArg (test-side parser, independent of parseSettleArgs). */
function day(s: string): DayArg {
  const m = /^(\d{4}-\d{2}-\d{2})=(\d+(?:\.\d+)?)(mm|cm|m|in)(?:@(\d+))?$/.exec(s);
  assert.ok(m, s);
  return {
    date: m[1]!,
    typed: `${m[2]!}${m[3]!}`,
    value: m[2]!,
    unit: m[3] as Unit,
    sourceId: m[4] === undefined ? null : Number(m[4]),
  };
}
function sargs(days: string[]): SettleArgs {
  return {
    config: configPath,
    idl: IDL_PATH,
    sources: files.sources,
    recordsDir: join(dir, "records-unused"),
    cuPrice: 0,
    dryRun: false,
    yes: false,
    market: ADDR.toBase58(),
    days: days.map(day),
    evidence: ["page.html"],
    oracleKeys: [roles.oracle[0]!.path, roles.oracle[1]!.path],
    feePayer: roles.keeper.path,
  };
}
function g1Market(over: Partial<MarketAccount> = {}): MarketAccount {
  return makeMarket({
    market_id: 123n,
    source_id: 7,
    window_start: WS,
    window_end: WE,
    threshold_mm: G1.thresholdMm,
    rules_hash: G1_HASH,
    dispute_window: G1.disputeWindow,
    dispute_bond: G1.disputeBond,
    status: "Trading",
    ...over,
  });
}
function inputs(days: string[], over: Partial<SettleInputs> = {}): SettleInputs {
  return { args: sargs(days), config, sources, localRecord: null, ...over };
}
function chain(over: Partial<SettleChainState> = {}): SettleChainState {
  return { now: NOW, config: chainConfig(roles), marketAddress: ADDR, market: g1Market(), ...over };
}
function planned(r: SettlePlan | Refusal): SettlePlan {
  assert.equal(r.kind, "plan", r.kind === "refused" ? r.message : "");
  return r;
}
function refused(r: SettlePlan | Refusal, check: string, frag?: string): Refusal {
  assert.equal(r.kind, "refused", `expected a ${check} refusal, got a plan`);
  const x = r;
  assert.equal(x.check, check, x.message);
  assert.ok(x.message.startsWith("refused:"), x.message);
  if (frag !== undefined) assert.ok(x.message.includes(frag), `"${frag}" not in: ${x.message}`);
  return x;
}
/** A market for another fixture source, with the rules hash rebuilt by rules.ts. */
function marketFor(
  sourceId: number,
  o: { id: bigint; ws: bigint; we: bigint; threshold: number; tz?: string },
): MarketAccount {
  const e = sources.get(sourceId)!;
  const text = buildRulesText({
    marketId: o.id,
    resort: e.resort,
    thresholdMm: o.threshold,
    windowStart: o.ws,
    windowEnd: o.we,
    tz: o.tz ?? e.tz,
    sourceId,
    sourceName: e.name,
    sourceUrl: e.url,
    disputeWindowS: G1.disputeWindow,
    disputeBond: G1.disputeBond,
  });
  return makeMarket({
    market_id: o.id,
    source_id: sourceId,
    window_start: o.ws,
    window_end: o.we,
    threshold_mm: o.threshold,
    rules_hash: rulesHash(text),
    dispute_window: G1.disputeWindow,
    dispute_bond: G1.disputeBond,
    status: "Trading",
  });
}
const powobs1 = () => readFileSync(join(ADMIN_GOLDEN, "powobs1.txt"), "utf8");
const powobs2 = () => readFileSync(join(ADMIN_GOLDEN, "powobs2.txt"), "utf8");

// ---------------------------------------------------------------- outcome (§18.5 step 10, O22)

describe("planSettlement: YES = earliest prefix reaching the threshold, NO = every day", () => {
  it("YES on the last day: series = the POWOBS/1 golden, raw_data_hash = its sha256", () => {
    const p = planned(planSettlement(inputs([`${D1}=12.5cm`, `${D2}=0cm`, `${D3}=14cm`]), chain()));
    assert.equal(p.outcome, "YES");
    assert.equal(p.valueMm, 265);
    assert.equal(p.observedUntil, WE);
    assert.equal(p.rulesVersion, "v2");
    assert.equal(p.rulesText, G1.text());
    assert.equal(hex(p.rulesHash), G1.hash());
    assert.equal(p.seriesText, powobs1());
    assert.equal(hex(p.rawDataHash), sha256hex(powobs1()));
    assert.deepEqual(p.days, [
      { day: D1, typed: "12.5cm", mm: 125, sourceId: 7 },
      { day: D2, typed: "0cm", mm: 0, sourceId: 7 },
      { day: D3, typed: "14cm", mm: 140, sourceId: 7 },
    ]);
    assert.equal(p.marketId, 123n);
    assert.ok(p.market.equals(ADDR));
  });
  it("days may be given in any order; the plan sorts them by date", () => {
    const p = planned(planSettlement(inputs([`${D3}=14cm`, `${D1}=12.5cm`, `${D2}=0cm`]), chain()));
    assert.equal(p.seriesText, powobs1());
  });
  it("NO: every day given, sum below the threshold; observed_until = window_end", () => {
    const p = planned(planSettlement(inputs([`${D1}=10cm`, `${D2}=0cm`, `${D3}=14.5cm`]), chain()));
    assert.equal(p.outcome, "NO");
    assert.equal(p.valueMm, 245);
    assert.equal(p.observedUntil, WE);
    assert.equal(
      p.seriesText,
      `POWOBS/1\nsource_id=7\nrules_hash=${G1.hash()}\n${D1},100\n${D2},0\n${D3},145\n`,
    );
    assert.equal(hex(p.rawDataHash), sha256hex(p.seriesText));
  });
  it("boundary: sum = threshold − 1 over every day is NO", () => {
    const p = planned(planSettlement(inputs([`${D1}=24.9cm`, `${D2}=0cm`, `${D3}=0cm`]), chain()));
    assert.equal(p.outcome, "NO");
    assert.equal(p.valueMm, 249);
  });
  it("boundary: the first day alone equal to the threshold is YES with k = 1", () => {
    const p = planned(planSettlement(inputs([`${D1}=25cm`]), chain()));
    assert.equal(p.outcome, "YES");
    assert.equal(p.valueMm, 250);
    assert.equal(p.observedUntil, zerDayEnd(D1));
    assert.equal(p.seriesText, `POWOBS/1\nsource_id=7\nrules_hash=${G1.hash()}\n${D1},250\n`);
  });
  it("YES with k = 2: observed_until = end of d_2", () => {
    const p = planned(planSettlement(inputs([`${D1}=10cm`, `${D2}=15cm`]), chain()));
    assert.equal(p.outcome, "YES");
    assert.equal(p.valueMm, 250);
    assert.equal(p.observedUntil, zerDayEnd(D2));
  });
  it("an extra later day after YES is reached is refused, naming d_k", () => {
    refused(
      planSettlement(inputs([`${D1}=10cm`, `${D2}=15cm`, `${D3}=1cm`]), chain()),
      "outcome",
      `refused: YES is reached on ${D2}`,
    );
    refused(
      planSettlement(inputs([`${D1}=30cm`, `${D2}=1cm`]), chain()),
      "outcome",
      `refused: YES is reached on ${D1}`,
    );
  });
  it("a missing middle day is refused (YES needs exactly d_1..d_k)", () => {
    refused(planSettlement(inputs([`${D1}=10cm`, `${D3}=20cm`]), chain()), "outcome");
  });
  it("a later day alone reaching the threshold is refused (d_1 missing)", () => {
    refused(planSettlement(inputs([`${D2}=30cm`]), chain()), "outcome");
  });
  it("NO with a missing day is refused, naming the missing dates", () => {
    const r = refused(
      planSettlement(inputs([`${D1}=1cm`, `${D2}=1cm`]), chain()),
      "outcome",
      "refused: NO needs every day; missing",
    );
    assert.ok(r.message.includes(D3), r.message);
    const r2 = refused(planSettlement(inputs([`${D2}=1cm`]), chain()), "outcome");
    assert.ok(r2.message.includes(D1) && r2.message.includes(D3), r2.message);
  });
  it("observed_until ≤ now: a YES day ending exactly now is fine, one second later is refused", () => {
    planned(planSettlement(inputs([`${D1}=10cm`, `${D2}=15cm`]), chain({ now: zerDayEnd(D2) })));
    const r = refused(
      planSettlement(inputs([`${D1}=10cm`, `${D2}=15cm`]), chain({ now: zerDayEnd(D2) - 1n })),
      "outcome",
      "has not ended yet",
    );
    assert.ok(r.message.includes(D2), r.message);
  });
  it("NO before window_end is refused (the last day has not ended)", () => {
    refused(
      planSettlement(inputs([`${D1}=1cm`, `${D2}=1cm`, `${D3}=1cm`]), chain({ now: WE - 1n })),
      "outcome",
      "has not ended yet",
    );
  });
  it("early YES while the window is still running is allowed", () => {
    const p = planned(planSettlement(inputs([`${D1}=30cm`]), chain({ now: zerDayEnd(D1) + 60n })));
    assert.equal(p.outcome, "YES");
    assert.equal(p.observedUntil, zerDayEnd(D1));
  });
});

// ---------------------------------------------------------------- days (step 9)

describe("planSettlement step 9: days, units, bounds", () => {
  it("a date outside the window is refused", () => {
    refused(
      planSettlement(inputs([`2026-12-02=1cm`, `${D1}=30cm`]), chain()),
      "days",
      "2026-12-02",
    );
    refused(
      planSettlement(inputs([`${D1}=1cm`, `${D2}=1cm`, `${D3}=1cm`, `2026-12-06=1cm`]), chain()),
      "days",
      "2026-12-06",
    );
  });
  it("a duplicate date is refused", () => {
    refused(
      planSettlement(inputs([`${D1}=1cm`, `${D1}=1cm`, `${D2}=1cm`, `${D3}=1cm`]), chain()),
      "days",
      D1,
    );
  });
  it("a unit other than the entry's units is refused", () => {
    refused(planSettlement(inputs([`${D1}=300mm`]), chain()), "days");
    refused(planSettlement(inputs([`${D1}=3in`]), chain()), "days");
  });
  it("max_daily_mm: 200 cm (2000 mm) accepted, 200.1 cm (2001 mm) refused", () => {
    planned(planSettlement(inputs([`${D1}=200cm`]), chain()));
    refused(planSettlement(inputs([`${D1}=200.1cm`]), chain()), "days");
  });
  // §19.7a item 3: hand settlement runs only on manual sources; 32 is the manual twin of the inch source 31.
  const inch = marketFor(32, {
    id: 124n,
    ws: utc(2026, 12, 3),
    we: utc(2026, 12, 6),
    threshold: 100,
  });
  const inchChain = () => chain({ marketAddress: pdas.market(124n)[0], market: inch });
  const inchArgs = (days: string[]) => ({
    ...inputs(days),
    args: { ...sargs(days), market: pdas.market(124n)[0].toBase58() },
  });
  it("inches round down once per day: 3 × 0.07 in = 3 mm, not floor(5.334)", () => {
    const p = planned(
      planSettlement(inchArgs([`${D1}=0.07in`, `${D2}=0.07in`, `${D3}=0.07in`]), inchChain()),
    );
    assert.equal(p.outcome, "NO");
    assert.equal(p.valueMm, 3);
    assert.deepEqual(
      p.days.map((d) => d.mm),
      [1, 1, 1],
    );
  });
  it("max_daily_mm 500: 19.72 in (500 mm) accepted, 19.73 in (501 mm) refused", () => {
    planned(planSettlement(inchArgs([`${D1}=19.72in`]), inchChain()));
    refused(planSettlement(inchArgs([`${D1}=19.73in`]), inchChain()), "days");
  });
  it("@source_id on a v2 market is refused", () => {
    refused(planSettlement(inputs([`${D1}=30cm@8`]), chain()), "days");
  });
});

// ---------------------------------------------------------------- rules rebuild (step 8)

describe("planSettlement step 8: rules rebuild and match (§4.6)", () => {
  it("v3 (backup) match: POWOBS/2 with each day's source; the POWOBS/2 golden", () => {
    const p = planned(
      planSettlement(
        inputs([`${D1}=12.5cm`, `${D2}=5cm@8`, `${D3}=14cm@7`]),
        chain({ market: g1Market({ rules_hash: G2_HASH }) }),
      ),
    );
    assert.equal(p.rulesVersion, "v3");
    assert.equal(p.rulesText, G1.textV3());
    assert.equal(p.outcome, "YES");
    assert.equal(p.valueMm, 315);
    assert.equal(p.seriesText, powobs2());
    assert.equal(hex(p.rawDataHash), sha256hex(powobs2()));
    assert.deepEqual(
      p.days.map((d) => d.sourceId),
      [7, 8, 7],
    );
  });
  it("v3: an @source_id other than the primary and its backup is refused", () => {
    refused(
      planSettlement(
        inputs([`${D1}=30cm@9`]),
        chain({ market: g1Market({ rules_hash: G2_HASH }) }),
      ),
      "days",
    );
  });
  it("a rules hash matching neither candidate is refused: rules mismatch", () => {
    refused(
      planSettlement(
        inputs([`${D1}=30cm`]),
        chain({ market: g1Market({ rules_hash: new Uint8Array(32).fill(9) }) }),
      ),
      "rules",
      "refused: rules mismatch",
    );
  });
  it("a market built for another time zone does not match", () => {
    const m = marketFor(30, {
      id: 123n,
      ws: utc(2026, 12, 3),
      we: utc(2026, 12, 5),
      threshold: 300,
      tz: "Europe/London",
    });
    refused(planSettlement(inputs([`${D1}=1mm`, `${D2}=1mm`]), chain({ market: m })), "rules");
  });
  it("an unknown source id is refused", () => {
    refused(
      planSettlement(inputs([`${D1}=30cm`]), chain({ market: g1Market({ source_id: 99 }) })),
      "rules",
    );
  });
  it("a recording source is refused", () => {
    refused(
      planSettlement(inputs([`${D1}=30cm`]), chain({ market: g1Market({ source_id: 12 }) })),
      "rules",
    );
  });
  it("a retired source still settles (21: the manual twin of the retired auto source 20)", () => {
    const m = marketFor(21, {
      id: 123n,
      ws: utc(2026, 12, 3, 7),
      we: utc(2026, 12, 5, 7),
      threshold: 300,
    });
    const p = planned(planSettlement(inputs([`${D2}=1cm`, `${D3}=2cm`]), chain({ market: m })));
    assert.equal(p.outcome, "NO");
    assert.equal(p.valueMm, 30);
  });
  it("a manual source (D38) settles", () => {
    const m = marketFor(30, {
      id: 123n,
      ws: utc(2026, 12, 3),
      we: utc(2026, 12, 5),
      threshold: 300,
    });
    const p = planned(planSettlement(inputs([`${D1}=100mm`, `${D2}=250mm`]), chain({ market: m })));
    assert.equal(p.outcome, "YES");
    assert.equal(p.valueMm, 350);
    assert.equal(p.observedUntil, utc(2026, 12, 5));
  });
});

// ---------------------------------------------------------------- market, status, deadline

describe("planSettlement steps 5–7: market, status, 72 h limit", () => {
  const ok = [`${D1}=10cm`, `${D2}=0cm`, `${D3}=14.5cm`];
  it("5: no market account is refused", () => {
    refused(planSettlement(inputs(ok), chain({ market: null })), "market");
  });
  it("5: a market whose market_id does not derive its address is refused", () => {
    refused(planSettlement(inputs(ok), chain({ market: g1Market({ market_id: 124n }) })), "market");
  });
  it("6: Created → not seeded", () => {
    refused(
      planSettlement(inputs(ok), chain({ market: g1Market({ status: "Created" }) })),
      "status",
      "refused: not seeded",
    );
  });
  for (const status of ["Proposed", "Disputed", "Finalized"] as const) {
    it(`6: ${status} with our own hash in a local record → already settled`, () => {
      const h = new Uint8Array(32).fill(3);
      const r = planSettlement(
        inputs(ok, {
          localRecord: { state: "pending", raw_data_hash: hex(h) },
        }),
        chain({ market: g1Market({ status, report_raw_data_hash: h }) }),
      );
      refused(r, "status", "refused: already settled");
    });
    it(`6: ${status} with another hash → another proposal`, () => {
      const r = planSettlement(
        inputs(ok, {
          localRecord: {
            state: "landed",
            raw_data_hash: "00".repeat(32),
          },
        }),
        chain({ market: g1Market({ status, report_raw_data_hash: new Uint8Array(32).fill(4) }) }),
      );
      refused(r, "status", "refused: market already has another proposal");
    });
  }
  it("7: now = window_end + 259_199 accepted; + 259_200 refused with the exact message", () => {
    planned(planSettlement(inputs(ok), chain({ now: WE + 259_199n })));
    const r = refused(planSettlement(inputs(ok), chain({ now: WE + 259_200n })), "deadline");
    assert.equal(
      r.message,
      "refused: past the 72 h limit; only void_market works (the keeper does it)",
    );
  });
});

describe("planSettlement: the first failing step wins (§18.5 order)", () => {
  const bad = new Uint8Array(32).fill(9);
  it("5 before 6", () => {
    refused(
      planSettlement(
        inputs([`${D1}=30cm`]),
        chain({ market: g1Market({ market_id: 124n, status: "Created" }) }),
      ),
      "market",
    );
  });
  it("6 before 7", () => {
    refused(
      planSettlement(
        inputs([`${D1}=30cm`]),
        chain({ now: WE + 300_000n, market: g1Market({ status: "Created" }) }),
      ),
      "status",
    );
  });
  it("7 before 8", () => {
    refused(
      planSettlement(
        inputs([`${D1}=30cm`]),
        chain({ now: WE + 300_000n, market: g1Market({ rules_hash: bad }) }),
      ),
      "deadline",
    );
  });
  it("8 before 9", () => {
    refused(
      planSettlement(inputs([`2026-12-09=1cm`]), chain({ market: g1Market({ rules_hash: bad }) })),
      "rules",
    );
  });
  it("9 before 10", () => {
    refused(planSettlement(inputs([`${D1}=1cm`, `${D1}=2cm`]), chain()), "days");
  });
});

// ---------------------------------------------------------------- golden report bytes (SPEC §5.1)

describe("settlementReport: golden 175 bytes", () => {
  it("fixed input → committed hex = refReportBytes = sha256sum", () => {
    const p = planned(planSettlement(inputs([`${D1}=12.5cm`, `${D2}=0cm`, `${D3}=14cm`]), chain()));
    const bytes = settlementReport(p, PROGRAM_ID, NOW);
    assert.equal(bytes.length, 175);
    const ref = refReportBytes({
      market: ADDR,
      marketId: 123n,
      sourceId: 7,
      rulesHash: G1_HASH,
      outcome: 0,
      valueMm: 265,
      observedUntil: WE,
      rawDataHash: Buffer.from(sha256hex(powobs1()), "hex"),
      nonce: NOW,
    });
    assert.equal(hex(bytes), ref.toString("hex"));
    const golden = readFileSync(join(ADMIN_GOLDEN, "report-g1-yes.hex"), "utf8").trim();
    assert.equal(hex(bytes), golden);
    const goldenSha = readFileSync(join(ADMIN_GOLDEN, "report-g1-yes.sha256"), "utf8").slice(0, 64);
    assert.equal(sha256hex(bytes), goldenSha);
  });
  it("NO → outcome byte 1; the nonce is placed little-endian at 167", () => {
    const p = planned(planSettlement(inputs([`${D1}=10cm`, `${D2}=0cm`, `${D3}=14.5cm`]), chain()));
    const b = Buffer.from(settlementReport(p, PROGRAM_ID, 0x0102030405060708n));
    assert.equal(b[122], 1);
    assert.equal(b.readUInt32LE(123), 245);
    assert.equal(b.readBigInt64LE(127), WE);
    assert.equal(b.readBigUInt64LE(167), 0x0102030405060708n);
  });
});

// ---------------------------------------------------------------- runSettleManual (injected I/O)

interface Env {
  dir: string;
  rec: string;
  ev: string[];
  chain: FakeChain;
  argv: (extra?: string[], over?: Record<string, string | string[]>) => string[];
}
const NO_DAYS = [`${D1}=10cm`, `${D2}=0cm`, `${D3}=14.5cm`];
function env(
  o: { market?: MarketAccount; configOver?: Parameters<typeof writeAdminConfig>[2] } = {},
): Env {
  const d = makeTmpDir("admin-settle-run");
  const f = writeAdminSources(d);
  const cfg = writeAdminConfig(d, roles, o.configOver ?? {});
  const rec = join(d, "records");
  const ev = [
    writeFileIn(join(d, "saved"), "page-1.html", "<html>Neuschnee 10 cm</html>"),
    writeFileIn(join(d, "saved"), "data.csv", "date,hns\n2026-12-03,10\n"),
  ];
  const c = new FakeChain(chainConfig(roles), NOW);
  c.putMarket(o.market ?? g1Market(), ADDR);
  c.sol.set(roles.keeper.keypair.publicKey.toBase58(), 1_000_000_000n);
  c.sol.set(roles.admin.keypair.publicKey.toBase58(), 1_000_000_000n);
  const base: Record<string, string | string[]> = {
    "--config": cfg,
    "--idl": IDL_PATH,
    "--sources": f.sources,
    "--records-dir": rec,
    "--market": ADDR.toBase58(),
    "--day": NO_DAYS,
    "--evidence": ev,
    "--oracle-key": [roles.oracle[1]!.path, roles.oracle[0]!.path],
    "--fee-payer": roles.keeper.path,
  };
  return {
    dir: d,
    rec,
    ev,
    chain: c,
    argv: (extra = [], over = {}) =>
      Object.entries({ ...base, ...over })
        .flatMap(([k, v]) => (Array.isArray(v) ? v.flatMap((x) => [k, x]) : [k, v]))
        .concat(extra),
  };
}
const settlementPath = (e: Env) => join(e.rec, "settlements", "123.json");

/** Splits a captured propose transaction: ed25519 entries, the message, the report in propose. */
function proposal(ixs: Ix[]): {
  entries: { pubkey: string; sig: Buffer }[];
  message: Buffer;
  report: Buffer;
  propose: Ix;
} {
  const ed = ixs.find((i) => i.programId.equals(ED25519_PROGRAM_ID));
  const propose = ixs.find((i) => i.programId.equals(PROGRAM_ID));
  assert.ok(ed && propose);
  const d = Buffer.from(ed.data);
  const n = d[0]!;
  const entries: { pubkey: string; sig: Buffer }[] = [];
  let message = Buffer.alloc(0);
  for (let i = 0; i < n; i++) {
    const r = 2 + 14 * i;
    const sigOff = d.readUInt16LE(r);
    const pkOff = d.readUInt16LE(r + 4);
    const msgOff = d.readUInt16LE(r + 8);
    const msgLen = d.readUInt16LE(r + 10);
    assert.equal(d.readUInt16LE(r + 2), 0xffff);
    assert.equal(d.readUInt16LE(r + 6), 0xffff);
    assert.equal(d.readUInt16LE(r + 12), 0xffff);
    assert.equal(msgLen, 175);
    const pk = d.subarray(pkOff, pkOff + 32);
    const known = [...roles.oracle, roles.keeper, roles.admin, roles.stranger].find((o) =>
      o.keypair.publicKey.toBuffer().equals(pk),
    );
    entries.push({
      pubkey: known ? known.keypair.publicKey.toBase58() : `unknown:${pk.toString("hex")}`,
      sig: d.subarray(sigOff, sigOff + 64),
    });
    message = d.subarray(msgOff, msgOff + msgLen);
  }
  return { entries, message, report: Buffer.from(propose.data.subarray(8)), propose };
}

describe("runSettleManual: a NO settlement end to end (§18.5 steps 15–20, O20, O22)", () => {
  it("one transaction [ed25519][propose_resolution], two signatures in Config order, fee payer only signer", async () => {
    const e = env();
    const signs = spyCryptoSign();
    let r;
    try {
      r = await runTool(runSettleManual, e.argv(), { chain: e.chain, answers: ["yes"] });
    } finally {
      signs.restore();
    }
    assert.equal(r.code, 0, r.all);
    assert.equal(e.chain.sends.length, 1);
    const tx = e.chain.sends[0]!;
    assert.deepEqual(assertAllowedIxs(tx.ixs), ["propose_resolution"]);
    assert.deepEqual(
      tx.ixs.map((i) => i.programId.toBase58()),
      [ED25519_PROGRAM_ID.toBase58(), PROGRAM_ID.toBase58()],
    );
    assert.deepEqual(tx.signers, [roles.keeper.keypair.publicKey.toBase58()]);
    const p = proposal(tx.ixs);
    assert.deepEqual(
      p.entries.map((x) => x.pubkey),
      [
        roles.oracle[0]!.keypair.publicKey.toBase58(),
        roles.oracle[1]!.keypair.publicKey.toBase58(),
      ],
      "Config order, even though the flags named oracle-2 first",
    );
    assert.ok(p.message.equals(p.report), "the ed25519 message is the proposed report");
    for (const [i, x] of p.entries.entries())
      assert.ok(
        verifyDetached(x.sig, p.report, roles.oracle[i]!.keypair.publicKey),
        `signature ${i}`,
      );
    const keys = p.propose.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]);
    assert.deepEqual(keys, [
      [roles.keeper.keypair.publicKey.toBase58(), true, false],
      [pdas.config()[0].toBase58(), false, false],
      [ADDR.toBase58(), false, true],
      [INSTRUCTIONS_SYSVAR_ID.toBase58(), false, false],
    ]);
    const series = `POWOBS/1\nsource_id=7\nrules_hash=${G1.hash()}\n${D1},100\n${D2},0\n${D3},145\n`;
    assert.equal(
      p.report.toString("hex"),
      refReportBytes({
        market: ADDR,
        marketId: 123n,
        sourceId: 7,
        rulesHash: G1_HASH,
        outcome: 1,
        valueMm: 245,
        observedUntil: WE,
        rawDataHash: Buffer.from(sha256hex(series), "hex"),
        nonce: NOW,
      }).toString("hex"),
    );
    const m = e.chain.getMarket(ADDR);
    assert.equal(m.status, "Proposed");
    assert.ok(r.all.includes(tx.signature), "the transaction signature is printed");
  });
  it("records: pending before the send with the evidence directory, landed after (§18.6)", async () => {
    const e = env();
    let atSend: Record<string, unknown> | null = null;
    let evidenceOk = false;
    e.chain.beforeSend = () => {
      atSend = readJson(settlementPath(e));
      const raw = atSend["raw_data_hash"] as string;
      const evDir = join(e.rec, "evidence", raw);
      evidenceOk =
        sha256hex(readFileSync(join(evDir, "series.txt"))) === raw &&
        sha256hex(readFileSync(join(evDir, "rules.txt"))) === G1.hash() &&
        e.ev.every((p) => {
          const h = sha256hex(readFileSync(p));
          return readFileSync(join(evDir, "files", h)).equals(readFileSync(p));
        }) &&
        existsSync(join(evDir, "manifest.json"));
    };
    const r = await runTool(runSettleManual, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r.code, 0, r.all);
    assert.ok(atSend, "the record existed at send time");
    assert.equal((atSend as Record<string, unknown>)["state"], "pending");
    // R1: the pending record carries the signature and lastValidBlockHeight before transmit.
    assert.equal((atSend as Record<string, unknown>)["tx"], e.chain.sends[0]!.signature);
    assert.equal(
      (atSend as Record<string, unknown>)["last_valid_block_height"],
      String(e.chain.lastValid),
    );
    assert.ok(evidenceOk, "the evidence directory was complete before the send (O22)");

    const text = readFileSync(settlementPath(e), "utf8");
    assert.ok(text.startsWith('{\n  "'), "2-space indent");
    const rec = JSON.parse(text) as Record<string, unknown>;
    const series = `POWOBS/1\nsource_id=7\nrules_hash=${G1.hash()}\n${D1},100\n${D2},0\n${D3},145\n`;
    const raw = sha256hex(series);
    assert.equal(rec["kind"], "pow.settle-manual/1");
    assert.equal(rec["cluster"], "localnet");
    assert.equal(rec["program_id"], PROGRAM_ID.toBase58());
    assert.equal(rec["market"], ADDR.toBase58());
    assert.equal(rec["market_id"], "123");
    assert.equal(rec["state"], "landed");
    assert.equal(rec["rules_version"], "v2");
    assert.equal(rec["rules_hash"], G1.hash());
    assert.equal(rec["outcome"], "NO");
    assert.equal(rec["threshold_mm"], 250);
    assert.equal(rec["value_mm"], 245);
    assert.equal(rec["observed_until"], String(WE));
    assert.equal(rec["nonce"], String(NOW));
    assert.deepEqual(rec["days"], [
      { day: D1, typed: "10cm", mm: 100, source_id: 7 },
      { day: D2, typed: "0cm", mm: 0, source_id: 7 },
      { day: D3, typed: "14.5cm", mm: 145, source_id: 7 },
    ]);
    assert.equal(rec["series_text"], series);
    assert.equal(rec["raw_data_hash"], raw);
    assert.deepEqual(
      rec["evidence"],
      e.ev.map((p) => ({
        name: basename(p),
        sha256: sha256hex(readFileSync(p)),
        bytes: readFileSync(p).length,
      })),
    );
    assert.deepEqual(rec["signers"], [
      roles.oracle[0]!.keypair.publicKey.toBase58(),
      roles.oracle[1]!.keypair.publicKey.toBase58(),
    ]);
    assert.equal(rec["fee_payer"], roles.keeper.keypair.publicKey.toBase58());
    assert.equal(rec["tx"], e.chain.sends[0]!.signature);
    assert.equal(rec["dispute_deadline"], String(NOW + G1.disputeWindow));
    assert.ok(!Number.isNaN(Date.parse(rec["written_at"] as string)));

    const evDir = join(e.rec, "evidence", raw);
    assert.equal(readFileSync(join(evDir, "series.txt"), "utf8"), series);
    assert.equal(readFileSync(join(evDir, "rules.txt"), "utf8"), G1.text());
    const manifest = readJson(join(evDir, "manifest.json")) as { files: Record<string, unknown>[] };
    assert.deepEqual(
      manifest.files,
      e.ev.map((p) => ({
        name: basename(p),
        sha256: sha256hex(readFileSync(p)),
        bytes: readFileSync(p).length,
      })),
    );
  });
  it("L-2: no report bytes, signature or key material in any output or file (O20)", async () => {
    const e = env();
    const r = await runTool(runSettleManual, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r.code, 0, r.all);
    const p = proposal(e.chain.sends[0]!.ixs);
    const text = `${r.all}\n${allFilesText(e.rec)}`;
    assertNoneIn(text, encodings(p.report), "report bytes");
    for (const x of p.entries) assertNoneIn(text, encodings(x.sig), "oracle signature");
    for (const k of [...roles.oracle, roles.keeper, roles.admin])
      assertNoneIn(text, secretEncodings(k.keypair), "secret key");
  });
  it("--cu-price > 0 prepends exactly one Compute Budget instruction", async () => {
    const e = env();
    const r = await runTool(runSettleManual, e.argv(["--cu-price", "7"]), {
      chain: e.chain,
      answers: ["yes"],
    });
    assert.equal(r.code, 0, r.all);
    const ixs = e.chain.sends[0]!.ixs;
    assert.deepEqual(
      ixs.map((i) => i.programId.toBase58()),
      [COMPUTE_BUDGET_PROGRAM_ID.toBase58(), ED25519_PROGRAM_ID.toBase58(), PROGRAM_ID.toBase58()],
    );
    assert.equal(ixs[0]!.data[0], 3, "SetComputeUnitPrice");
    assert.equal(Buffer.from(ixs[0]!.data).readBigUInt64LE(1), 7n);
  });
  it("a v3 market proposes the POWOBS/2 series", async () => {
    const e = env({ market: g1Market({ rules_hash: G2_HASH }) });
    const r = await runTool(
      runSettleManual,
      e.argv([], { "--day": [`${D1}=12.5cm`, `${D2}=5cm@8`, `${D3}=14cm`] }),
      { chain: e.chain, answers: ["yes"] },
    );
    assert.equal(r.code, 0, r.all);
    const p = proposal(e.chain.sends[0]!.ixs);
    assert.equal(p.report[122], 0);
    assert.equal(p.report.subarray(135, 167).toString("hex"), sha256hex(powobs2()));
    assert.equal(readJson(settlementPath(e))["rules_version"], "v3");
  });
});

describe("runSettleManual: nonce rule (services.md §2.5, step 17)", () => {
  it("the nonce is the Clock re-read after the typed yes, not the first read", async () => {
    const e = env();
    e.chain.clockQueue = [NOW, NOW + 30n];
    const r = await runTool(runSettleManual, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r.code, 0, r.all);
    const p = proposal(e.chain.sends[0]!.ixs);
    assert.equal(p.report.readBigUInt64LE(167), NOW + 30n);
    assert.equal(readJson(settlementPath(e))["nonce"], String(NOW + 30n));
  });
  it("nonce = last_report_nonce + 1 when that is above now", async () => {
    const e = env({ market: g1Market({ last_report_nonce: NOW + 100n }) });
    const r = await runTool(runSettleManual, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r.code, 0, r.all);
    assert.equal(proposal(e.chain.sends[0]!.ixs).report.readBigUInt64LE(167), NOW + 101n);
  });
  it("a market that left Trading between the summary and the yes: exit 2, nothing signed or sent", async () => {
    const e = env();
    e.chain.afterMarketRead = (_a, n) => {
      if (n === 1) e.chain.getMarket(ADDR).status = "Proposed";
    };
    const signs = spyCryptoSign();
    let r;
    try {
      r = await runTool(runSettleManual, e.argv(), { chain: e.chain, answers: ["yes"] });
    } finally {
      signs.restore();
    }
    assert.equal(r.code, 2, r.all);
    assert.equal(e.chain.sends.length, 0);
    assert.equal(signs.count(), 0);
  });
  it("last_report_nonce changed before the yes: exit 2, nothing sent", async () => {
    const e = env();
    e.chain.afterMarketRead = (_a, n) => {
      if (n === 1) e.chain.getMarket(ADDR).last_report_nonce = 5n;
    };
    const r = await runTool(runSettleManual, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r.code, 2, r.all);
    assert.equal(e.chain.sends.length, 0);
  });
  it("the 72 h limit passing at the re-read: exit 2, nothing sent", async () => {
    const e = env();
    e.chain.clockQueue = [NOW, WE + 259_200n];
    const r = await runTool(runSettleManual, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r.code, 2, r.all);
    assert.equal(e.chain.sends.length, 0);
  });
});

describe("runSettleManual: dry run, prompt, idempotency", () => {
  it("--dry-run prints the summary, signs nothing, sends nothing, writes nothing", async () => {
    const e = env();
    const signs = spyCryptoSign();
    let r;
    try {
      r = await runTool(runSettleManual, e.argv(["--dry-run"]), { chain: e.chain, isTTY: false });
    } finally {
      signs.restore();
    }
    assert.equal(r.code, 0, r.all);
    assert.equal(signs.count(), 0, "no signature made");
    assert.equal(e.chain.sends.length, 0);
    assert.equal(r.prompts, 0);
    assert.equal(existsSync(e.rec), false);
    const series = `POWOBS/1\nsource_id=7\nrules_hash=${G1.hash()}\n${D1},100\n${D2},0\n${D3},145\n`;
    assert.ok(r.all.includes(sha256hex(series)), "raw_data_hash printed");
    for (const p of e.ev) assert.ok(r.all.includes(sha256hex(readFileSync(p))), "evidence sha256");
    for (const o of roles.oracle.slice(0, 2))
      assert.ok(r.all.includes(o.keypair.publicKey.toBase58()));
    assert.ok(r.all.includes(roles.keeper.keypair.publicKey.toBase58()), "fee payer printed");
  });
  for (const answer of ["no", "YES", "yes ", "", null]) {
    it(`answer ${JSON.stringify(answer)}: exit 1, nothing signed, sent or written`, async () => {
      const e = env();
      const signs = spyCryptoSign();
      let r;
      try {
        r = await runTool(runSettleManual, e.argv(), { chain: e.chain, answers: [answer] });
      } finally {
        signs.restore();
      }
      assert.equal(r.code, 1);
      assert.ok(r.all.includes("cancelled, nothing sent"));
      assert.equal(signs.count(), 0);
      assert.equal(e.chain.sends.length, 0);
      assert.equal(existsSync(settlementPath(e)), false);
    });
  }
  it("a re-run after landing sends nothing: exit 2 already settled", async () => {
    const e = env();
    assert.equal(
      (await runTool(runSettleManual, e.argv(), { chain: e.chain, answers: ["yes"] })).code,
      0,
    );
    const r = await runTool(runSettleManual, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r.code, 2);
    assert.ok(refusedLine(r).startsWith("refused: already settled"), refusedLine(r));
    assert.equal(e.chain.sends.length, 1);
  });
  it("a pending local record whose hash is on chain becomes landed (exit 2, nothing sent)", async () => {
    const e = env();
    assert.equal(
      (await runTool(runSettleManual, e.argv(), { chain: e.chain, answers: ["yes"] })).code,
      0,
    );
    const p = settlementPath(e);
    const rec = readJson(p);
    writeFileSync(
      p,
      JSON.stringify({ ...rec, state: "pending", tx: null, dispute_deadline: null }, null, 2),
    );
    const r = await runTool(runSettleManual, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r.code, 2);
    const after = readJson(p);
    assert.equal(after["state"], "landed");
    assert.equal(after["dispute_deadline"], String(e.chain.getMarket(ADDR).dispute_deadline));
    assert.equal(e.chain.sends.length, 1);
  });
  it("another proposal on chain: exit 2, nothing signed", async () => {
    const e = env({
      market: g1Market({ status: "Proposed", report_raw_data_hash: new Uint8Array(32).fill(1) }),
    });
    const r = await runTool(runSettleManual, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r.code, 2);
    assert.equal(refusedLine(r), "refused: market already has another proposal");
  });
  it("a failed send: exit 1 with the IDL error name; the record stays pending", async () => {
    const e = env();
    e.chain.failSend = () => "UnknownSigner";
    const r = await runTool(runSettleManual, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r.code, 1);
    assert.ok(r.all.includes("UnknownSigner"));
    assert.equal(e.chain.sends.length, 1, "one attempt");
    assert.equal(readJson(settlementPath(e))["state"], "pending");
  });
  it("no terminal and no --yes: exit 2 before anything", async () => {
    const e = env();
    const r = await runTool(runSettleManual, e.argv(), { chain: e.chain, isTTY: false });
    assert.equal(r.code, 2);
    assert.equal(r.fetchCalls.length, 0);
    assert.equal(r.chainCreated, false);
  });
});

describe("runSettleManual: cluster guard and keys (§18.3, §18.5 step 13)", () => {
  it("mainnet genesis: exit 2, no oracle key or fee payer file touched, nothing signed", async () => {
    const e = env();
    const spy = spyFs();
    const signs = spyCryptoSign();
    let r;
    try {
      r = await runTool(runSettleManual, e.argv(), {
        chain: e.chain,
        genesis: GENESIS.mainnetBeta,
      });
    } finally {
      spy.restore();
      signs.restore();
    }
    assert.equal(r.code, 2);
    for (const p of [roles.oracle[0]!.path, roles.oracle[1]!.path, roles.keeper.path])
      assert.ok(!spy.touched.includes(p), `${p} was touched`);
    assert.equal(signs.count(), 0);
    assert.equal(r.chainCreated, false);
  });

  const keyCase = async (
    over: Record<string, string | string[]>,
    o: {
      cfg?: Partial<ReturnType<typeof chainConfig>>;
      configOver?: Parameters<typeof writeAdminConfig>[2];
      lamports?: bigint;
    } = {},
  ) => {
    const e = env({ configOver: o.configOver ?? {} });
    if (o.cfg) e.chain.cfg = chainConfig(roles, o.cfg);
    if (o.lamports !== undefined)
      e.chain.sol.set(roles.keeper.keypair.publicKey.toBase58(), o.lamports);
    const signs = spyCryptoSign();
    let r;
    try {
      r = await runTool(runSettleManual, e.argv([], over), { chain: e.chain, answers: ["yes"] });
    } finally {
      signs.restore();
    }
    return { r, e, signed: signs.count() };
  };
  const refusedNoSig = (x: Awaited<ReturnType<typeof keyCase>>) => {
    assert.equal(x.r.code, 2, x.r.all);
    refusedLine(x.r);
    assert.equal(x.signed, 0, "no signature made");
    assert.equal(x.e.chain.sends.length, 0);
    assertNoneIn(
      x.r.all,
      roles.oracle.flatMap((o) => secretEncodings(o.keypair)),
      "oracle secret",
    );
  };
  const O = (i: number) => roles.oracle[i]!.path;

  it("a key in neither config: refused", async () => {
    refusedNoSig(await keyCase({ "--oracle-key": [O(0), roles.stranger.path] }));
  });
  it("a key in config.oracleSigners but not in Config.oracle_signers on chain: refused", async () => {
    refusedNoSig(
      await keyCase(
        { "--oracle-key": [O(0), roles.stranger.path] },
        {
          configOver: {
            oracleSigners: [
              roles.oracle[0]!.keypair.publicKey,
              roles.oracle[1]!.keypair.publicKey,
              roles.stranger.keypair.publicKey,
            ],
          },
        },
      ),
    );
  });
  it("a key listed on chain beyond oracle_signer_count: refused", async () => {
    refusedNoSig(
      await keyCase({ "--oracle-key": [O(0), O(2)] }, { cfg: { oracle_signer_count: 2 } }),
    );
  });
  it("the same key twice (same path, or a copy): refused", async () => {
    refusedNoSig(await keyCase({ "--oracle-key": [O(0), O(0)] }));
    const copy = join(makeTmpDir("admin-copy"), "copy.json");
    writeFileSync(copy, readFileSync(O(0)), { mode: 0o600 });
    chmodSync(copy, 0o600);
    refusedNoSig(await keyCase({ "--oracle-key": [O(0), copy] }));
  });
  it("Config.threshold other than 2: refused", async () => {
    refusedNoSig(await keyCase({}, { cfg: { threshold: 3 } }));
  });
  it("a fee payer that is an oracle key: refused", async () => {
    refusedNoSig(await keyCase({ "--fee-payer": O(2) }));
  });
  it("a fee payer that is neither config.keeper nor config.admin: refused", async () => {
    refusedNoSig(await keyCase({ "--fee-payer": roles.stranger.path }));
    refusedNoSig(await keyCase({ "--fee-payer": roles.mintAuthority.path }));
  });
  it("the admin as fee payer is accepted", async () => {
    const x = await keyCase({ "--fee-payer": roles.admin.path });
    assert.equal(x.r.code, 0, x.r.all);
    assert.deepEqual(x.e.chain.sends[0]!.signers, [roles.admin.keypair.publicKey.toBase58()]);
  });
  it("fee payer SOL: 0.01 accepted, one lamport less refused", async () => {
    assert.equal((await keyCase({}, { lamports: 10_000_000n })).r.code, 0);
    refusedNoSig(await keyCase({}, { lamports: 9_999_999n }));
  });
  it("an oracle key file with mode 0644: refused without printing it", async () => {
    const loose = join(makeTmpDir("admin-loose"), "oracle-loose.json");
    writeFileSync(loose, readFileSync(O(1)));
    chmodSync(loose, 0o644);
    refusedNoSig(await keyCase({ "--oracle-key": [O(0), loose] }));
  });
});

describe("runSettleManual: evidence (§18.5 step 12)", () => {
  const evCase = async (
    paths: (e: Env) => string[],
    extraOver: Record<string, string | string[]> = {},
  ) => {
    const e = env();
    const signs = spyCryptoSign();
    let r;
    try {
      r = await runTool(runSettleManual, e.argv([], { "--evidence": paths(e), ...extraOver }), {
        chain: e.chain,
        answers: ["yes"],
      });
    } finally {
      signs.restore();
    }
    return { r, e, signed: signs.count() };
  };
  it("a missing file, a directory and two files with the same content are refused", async () => {
    for (const paths of [
      (e: Env) => [join(e.dir, "nope.html")],
      (e: Env) => [join(e.dir, "saved")],
      (e: Env) => [e.ev[0]!, writeFileIn(join(e.dir, "dup"), "same.html", readFileSync(e.ev[0]!))],
    ]) {
      const x = await evCase(paths);
      assert.equal(x.r.code, 2, x.r.all);
      refusedLine(x.r);
      assert.equal(x.signed, 0);
      assert.equal(x.e.chain.sends.length, 0);
    }
  });
  it("exactly 20 MiB accepted, one byte more refused", async () => {
    const big = (e: Env, size: number) => {
      const p = writeFileIn(join(e.dir, "big"), `f${size}.bin`, "x");
      truncateSync(p, size);
      return [p];
    };
    assert.equal((await evCase((e) => big(e, 20 * MIB))).r.code, 0);
    assert.equal((await evCase((e) => big(e, 20 * MIB + 1))).r.code, 2);
  });
  it("evidence is checked before the keys (step 12 before 13)", async () => {
    const x = await evCase((e) => [join(e.dir, "nope.html")], {
      "--oracle-key": [roles.stranger.path, roles.oracle[0]!.path],
    });
    assert.equal(x.r.code, 2);
    const line = refusedLine(x.r);
    assert.ok(line.includes("nope.html") || /evidence/i.test(line), line);
  });
});

describe("the CLI entry (node src/admin/settle-manual.ts)", () => {
  const entry = join(import.meta.dirname, "../../../src/admin/settle-manual.ts");
  it("no flags at all: exit 2 with a refused: line", () => {
    const r = spawnSync(process.execPath, [entry], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "" },
      timeout: 30_000,
    });
    assert.equal(r.status, 2, r.stderr + r.stdout);
    assert.ok(`${r.stdout}\n${r.stderr}`.split("\n").some((l) => l.startsWith("refused:")));
  });
});
