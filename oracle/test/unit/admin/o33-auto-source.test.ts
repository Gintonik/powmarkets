// Milestone S, O33 / D41 (docs/oracle.md §19.3 "Amendments to §18", §19.4 O33, §19.7a item 3: O33 wins over
// §18.5): settle-manual refuses every market whose source entry is `settlement: auto` with `refused: auto_source`,
// before anything is signed. A `manual` source still settles (D38); the G1 market's source 7 is a manual fixture
// source since §19.7a. Same fixture sources, roles and fake chain as settle-manual.test.ts; the rules hash of each
// market is rebuilt here with rules.ts.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  planSettlement,
  type SettleChainState,
  type SettleInputs,
} from "../../../src/admin/settle-manual.ts";
import type { DayArg, SettleArgs, Unit } from "../../../src/admin/shared.ts";
import { buildRulesText, rulesHash } from "../../../src/rules.ts";
import { loadSources } from "../../../src/sources.ts";
import { loadConfig } from "../../../../services/common/src/config.ts";
import type { MarketAccount } from "../../../../services/common/src/types.ts";
import { pdas } from "../../../../services/common/test/helpers/program.ts";
import {
  G1,
  IDL_PATH,
  chainConfig,
  makeMarket,
  makeRoles,
  writeAdminConfig,
  writeAdminSources,
} from "../../helpers/admin.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const roles = makeRoles("o33-keys");
const dir = makeTmpDir("o33");
const files = writeAdminSources(dir);
const sources = loadSources(files.sources, files.lock);
const configPath = writeAdminConfig(dir, roles);
const config = loadConfig(configPath);
const ADDR = pdas.market(123n)[0];
const utc = (y: number, mo: number, d: number, h = 0): bigint =>
  BigInt(Date.UTC(y, mo - 1, d, h) / 1000);

function day(s: string): DayArg {
  const m = /^(\d{4}-\d{2}-\d{2})=(\d+(?:\.\d+)?)(mm|cm|m|in)$/.exec(s);
  assert.ok(m, s);
  return {
    date: m[1]!,
    typed: `${m[2]!}${m[3]!}`,
    value: m[2]!,
    unit: m[3] as Unit,
    sourceId: null,
  };
}
function args(days: string[]): SettleArgs {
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
function marketFor(sourceId: number, ws: bigint, we: bigint, threshold: number): MarketAccount {
  const e = sources.get(sourceId)!;
  assert.ok(e, `fixture source ${String(sourceId)}`);
  const text = buildRulesText({
    marketId: 123n,
    resort: e.resort,
    thresholdMm: threshold,
    windowStart: ws,
    windowEnd: we,
    tz: e.tz,
    sourceId,
    sourceName: e.name,
    sourceUrl: e.url,
    disputeWindowS: G1.disputeWindow,
    disputeBond: G1.disputeBond,
  });
  return makeMarket({
    market_id: 123n,
    source_id: sourceId,
    window_start: ws,
    window_end: we,
    threshold_mm: threshold,
    rules_hash: rulesHash(text),
    dispute_window: G1.disputeWindow,
    dispute_bond: G1.disputeBond,
    status: "Trading",
  });
}
const inputs = (days: string[]): SettleInputs => ({
  args: args(days),
  config,
  sources,
  localRecord: null,
});
const chain = (market: MarketAccount, now: bigint): SettleChainState => ({
  now,
  config: chainConfig(roles),
  marketAddress: ADDR,
  market,
});
function refusedAuto(r: ReturnType<typeof planSettlement>): void {
  assert.equal(r.kind, "refused", "an automatic-source market was planned for hand settlement");
  assert.ok(r.message.startsWith("refused: auto_source"), r.message);
}

describe("O33: settle-manual refuses markets on `settlement: auto` sources (refused: auto_source)", () => {
  it("source 1 (auto, enabled, cm) → refused: auto_source", () => {
    // Cervinia: day D (label end) = [D−1 08:00, D 08:00) Europe/Rome = 07:00Z in December.
    const m = marketFor(1, utc(2026, 12, 2, 7), utc(2026, 12, 4, 7), 300);
    refusedAuto(
      planSettlement(inputs(["2026-12-03=10cm", "2026-12-04=2cm"]), chain(m, utc(2026, 12, 5))),
    );
  });
  it("source 31 (auto, enabled, inches) → refused: auto_source", () => {
    const m = marketFor(31, utc(2026, 12, 3), utc(2026, 12, 5), 300);
    refusedAuto(
      planSettlement(inputs(["2026-12-03=1in", "2026-12-04=2in"]), chain(m, utc(2026, 12, 6))),
    );
  });
  it("source 20 (auto, retired) → refused too", () => {
    const m = marketFor(20, utc(2026, 12, 3, 7), utc(2026, 12, 5, 7), 300);
    refusedAuto(
      planSettlement(inputs(["2026-12-04=1cm", "2026-12-05=2cm"]), chain(m, utc(2026, 12, 6))),
    );
  });
  it("control: source 30 (manual) still settles (D38)", () => {
    const m = marketFor(30, utc(2026, 12, 3), utc(2026, 12, 5), 300);
    const r = planSettlement(
      inputs(["2026-12-03=100mm", "2026-12-04=250mm"]),
      chain(m, utc(2026, 12, 6)),
    );
    assert.equal(r.kind, "plan", r.kind === "refused" ? r.message : "");
  });
  it("control: the G1 market on source 7 (now a manual fixture source) still settles", () => {
    const m = makeMarket({
      market_id: 123n,
      source_id: 7,
      window_start: G1.windowStart,
      window_end: G1.windowEnd,
      threshold_mm: G1.thresholdMm,
      rules_hash: Buffer.from(G1.hash(), "hex"),
      dispute_window: G1.disputeWindow,
      dispute_bond: G1.disputeBond,
      status: "Trading",
    });
    const r = planSettlement(
      inputs(["2026-12-03=10cm", "2026-12-04=0cm", "2026-12-05=14.5cm"]),
      chain(m, G1.windowEnd + 3_600n),
    );
    assert.equal(r.kind, "plan", r.kind === "refused" ? r.message : "");
  });
});
