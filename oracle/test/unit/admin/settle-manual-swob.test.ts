// docs/oracle.md §20.11 ("Where it is used: … settle-manual") with §20.10 phase 2: settle-manual --anchor on an
// eccc-swob DEPTH_GAIN (rules v4) market. Anchors are local times of the source's `tz` (America/Toronto; the day
// boundary 08:00 EST = 13:00Z), never of station.data_tz (Etc/GMT+0, the file times); values as printed by
// depth-anchors; rises with the 20 mm floor; series POWOBS/3; evidence = the saved SWOB-ML files. Run end to end
// with the fake chain, as settle-manual-depth.test.ts does. Source 46: fixtures/admin/depth-sources-swob.yaml.
// Written from the spec only.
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
  IDL_PATH,
  chainConfig,
  makeMarket,
  makeRoles,
  readJson,
  refusedLine,
  runTool,
  writeAdminConfig,
  type RunResult,
} from "../../helpers/admin.ts";
import { SWOB_ID, depthEntry, swobDoc, writeDepthSources, type Doc } from "../../helpers/depth.ts";
import { SWOB_DIR, realName } from "../../helpers/swob.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const depthResort = (
  rulesModule as unknown as { depthResort: (r: string, s: string, e: number) => string }
).depthResort;
const roles = makeRoles("admin-settle-swob-keys");
const ID = 124n;
const ADDR = pdas.market(ID)[0];
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

/** 2026-12-10 08:00 → 2026-12-12 08:00 America/Toronto (EST, UTC−5): anchors at 13:00Z. */
const WS = BigInt(Date.UTC(2026, 11, 10, 13) / 1000);
const WE = BigInt(Date.UTC(2026, 11, 12, 13) / 1000);
const a = (d: number) => BigInt(Date.UTC(2026, 11, d, 13) / 1000);

function v4Text(threshold: number): string {
  const input: RulesInput & { depth: { dayBoundary: string } } = {
    marketId: ID,
    resort: depthResort("Le Massif", "Charlevoix (MRC)", 722),
    thresholdMm: threshold,
    windowStart: WS,
    windowEnd: WE,
    tz: "America/Toronto",
    sourceId: SWOB_ID,
    sourceName: "MSC SWOB-ML Example CWIS (QC), hourly snow depth",
    sourceUrl: "https://dd.weather.gc.ca/today/observations/swob-ml/",
    disputeWindowS: 43_200n,
    disputeBond: 5_000_000n,
    depth: { dayBoundary: "08:00" },
  };
  return buildRulesText(input);
}
function market(threshold: number): MarketAccount {
  return makeMarket({
    market_id: ID,
    source_id: SWOB_ID,
    window_start: WS,
    window_end: WE,
    threshold_mm: threshold,
    rules_hash: rulesHash(v4Text(threshold)),
    dispute_window: 43_200n,
    dispute_bond: 5_000_000n,
    status: "Trading",
  });
}

interface Env {
  rec: string;
  chain: FakeChain;
  run: (flags: string[]) => Promise<RunResult>;
}
function env(m: MarketAccount, now: bigint, doc: Doc = swobDoc()): Env {
  const d = makeTmpDir("admin-settle-swob");
  const f = writeDepthSources(d, doc);
  const cfg = writeAdminConfig(d, roles);
  const rec = join(d, "records");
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
    // the saved evidence: a real SWOB-ML file of the station
    "--evidence",
    join(SWOB_DIR, realName(8)),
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
const series = (hash: string, lines: string[]) =>
  `POWOBS/3\nsource_id=${String(SWOB_ID)}\nrules_hash=${hash}\n${lines.map((l) => `${l}\n`).join("")}`;
function landed(e: Env, r: RunResult) {
  assert.equal(r.code, 0, r.all);
  assert.equal(e.chain.sends.length, 1);
  const m = e.chain.getMarket(ADDR);
  assert.equal(m.status, "Proposed");
  const rec = readJson(join(e.rec, "settlements", `${String(ID)}.json`));
  return { m, rec };
}
function refusedRun(e: Env, r: RunResult): string {
  assert.equal(r.code, 2, r.all);
  const line = refusedLine(r);
  assert.equal(e.chain.sends.length, 0, "nothing sent");
  return line;
}

const NOW = WE + 3_600n;
const A = ["2026-12-10 08:00=15cm", "2026-12-11 08:00=40cm", "2026-12-12 08:00=41cm"];

describe("settle-manual v4 on an eccc-swob source (46, CWIS, America/Toronto, cm)", () => {
  it("NO at 300 mm: 150 → 400 → 410 mm, rises 250 + 0 (10 < 20 floor) = 250; observed_until = window_end; POWOBS/3", async () => {
    const e = env(market(300), NOW);
    const { m, rec } = landed(e, await e.run(anchorFlags(A)));
    const text = series(hex(rulesHash(v4Text(300))), [
      "2026-12-11,250,46,150,400",
      "2026-12-12,0,46,400,410",
    ]);
    assert.equal(m.report_outcome, "No");
    assert.equal(m.report_value_mm, 250);
    assert.equal(m.report_observed_until, WE);
    assert.equal(rec["series_text"], text);
    assert.equal(hex(m.report_raw_data_hash), sha(text));
    assert.equal(rec["rules_version"], "v4");
  });
  it("YES at 200 mm on day 1 with exactly a_0, a_1; observed_until = 2026-12-11 08:00 EST = 13:00Z (tz, not data_tz)", async () => {
    const e = env(market(200), NOW);
    const { m, rec } = landed(e, await e.run(anchorFlags(A.slice(0, 2))));
    assert.equal(m.report_outcome, "Yes");
    assert.equal(m.report_value_mm, 250);
    assert.equal(m.report_observed_until, a(11));
    assert.equal(
      rec["series_text"],
      series(hex(rulesHash(v4Text(200))), ["2026-12-11,250,46,150,400"]),
    );
  });
  it("anchors in mm work the same (150mm = 15 cm)", async () => {
    const e = env(market(200), NOW);
    const { m } = landed(
      e,
      await e.run(anchorFlags(["2026-12-10 08:00=150mm", "2026-12-11 08:00=400mm"])),
    );
    assert.equal(m.report_value_mm, 250);
  });
  it("an anchor at a UTC-looking time (13:00, the boundary in data_tz) is refused: anchors are local to tz", async () => {
    const e = env(market(300), NOW);
    refusedRun(
      e,
      await e.run(
        anchorFlags(["2026-12-10 13:00=15cm", "2026-12-11 13:00=40cm", "2026-12-12 13:00=41cm"]),
      ),
    );
  });
  it("NO with a_2 missing is refused", async () => {
    const e = env(market(300), NOW);
    refusedRun(e, await e.run(anchorFlags(A.slice(0, 2))));
  });
  it("--day on the eccc-swob v4 market is refused", async () => {
    const e = env(market(200), NOW);
    refusedRun(e, await e.run(["--day", "2026-12-11=25cm"]));
  });
  it("an eccc-swob entry without station.data_tz is refused before anything is sent", async () => {
    const doc = swobDoc();
    Reflect.deleteProperty(depthEntry(doc, SWOB_ID)["station"] as object, "data_tz");
    const e = env(market(200), NOW, doc);
    const r = await e.run(anchorFlags(A.slice(0, 2)));
    assert.notEqual(r.code, 0, r.all);
    assert.match(r.all, /data_tz/);
    assert.equal(e.chain.sends.length, 0);
  });
  it("an eccc-swob entry without station.msc_id is refused before anything is sent", async () => {
    const doc = swobDoc();
    Reflect.deleteProperty(depthEntry(doc, SWOB_ID)["station"] as object, "msc_id");
    const e = env(market(200), NOW, doc);
    const r = await e.run(anchorFlags(A.slice(0, 2)));
    assert.notEqual(r.code, 0, r.all);
    assert.match(r.all, /msc_id/);
    assert.equal(e.chain.sends.length, 0);
  });
});
