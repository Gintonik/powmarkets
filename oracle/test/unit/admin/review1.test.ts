// Review and security audit 1 of the admin CLIs (docs/oracle.md §18, O20–O22): one regression test
// per finding. R1 double report, R2 --yes on devnet, R3 key material as evidence, R4 dry run
// writes nothing, R5 evidence copies from the hashed bytes, R6 O_EXCL|O_NOFOLLOW temp files and
// 0700 record dirs, R7 resume compares every market parameter, R8 resume uses the market's own
// dispute window and bond, R9 records refreshed from chain, R10 unreadable local record, R11
// missing middle day named, R12 dry run prints the instruction list. (R13–R15: wrappers.test.ts.)
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { planCreateMarket, runCreateMarket } from "../../../src/admin/create-market.ts";
import { planSettlement, runSettleManual } from "../../../src/admin/settle-manual.ts";
import { writeJsonAtomic, type CreateArgs } from "../../../src/admin/shared.ts";
import type { Region } from "../../../src/inbox/regions.ts";
import { loadSources } from "../../../src/sources.ts";
import { loadConfig } from "../../../../services/common/src/config.ts";
import { createCoder, loadIdl } from "../../../../services/common/src/idl.ts";
import type { MarketAccount } from "../../../../services/common/src/types.ts";
import { INSTRUCTIONS_SYSVAR_ID } from "../../../../services/common/test/helpers/env.ts";
import { ataOf, pdas } from "../../../../services/common/test/helpers/program.ts";
import {
  FakeChain,
  G1,
  GENESIS,
  IDL_PATH,
  PROGRAM_ID,
  assertNoneIn,
  chainConfig,
  makeMarket,
  makeRoles,
  readJson,
  refusedLine,
  runTool,
  secretEncodings,
  sha256hex,
  spyCryptoSign,
  writeAdminConfig,
  writeAdminDisplay,
  writeAdminRegions,
  writeAdminSources,
  writeFileIn,
} from "../../helpers/admin.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";
import { writeAutoAdminSources } from "../../helpers/auto-sources.ts";

const roles = makeRoles("admin-r1-keys");
const ADMIN = roles.admin.keypair.publicKey;
const ADDR = pdas.market(123n)[0];
const WS = G1.windowStart;
const WE = G1.windowEnd;
const NOW = WE + 3_600n;
const DAY = 86_400n;
const D1 = "2026-12-03";
const D2 = "2026-12-04";
const D3 = "2026-12-05";
const G1_HASH = Buffer.from(G1.hash(), "hex");
const NO_DAYS = [`${D1}=10cm`, `${D2}=0cm`, `${D3}=14.5cm`];
const NO_SERIES = `POWOBS/1\nsource_id=7\nrules_hash=${G1.hash()}\n${D1},100\n${D2},0\n${D3},145\n`;
const NO_RAW = sha256hex(NO_SERIES);
const noStack = (all: string) => {
  assert.ok(!/\n\s+at .+\(.+:\d+:\d+\)/.test(all), all);
};

// ---------------------------------------------------------------- settle-manual environment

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
interface SEnv {
  dir: string;
  rec: string;
  ev: string[];
  chain: FakeChain;
  argv: (extra?: string[], over?: Record<string, string | string[]>) => string[];
}
function senv(o: { cluster?: string } = {}): SEnv {
  const d = makeTmpDir("admin-r1-settle");
  const f = writeAdminSources(d);
  const cfg = writeAdminConfig(d, roles, o.cluster ? { cluster: o.cluster, name: "c.json" } : {});
  const rec = join(d, "records");
  const ev = [
    writeFileIn(join(d, "saved"), "page-1.html", "<html>Neuschnee 10 cm</html>"),
    writeFileIn(join(d, "saved"), "data.csv", "date,hns\n2026-12-03,10\n"),
  ];
  const c = new FakeChain(chainConfig(roles), NOW);
  c.putMarket(g1Market(), ADDR);
  c.sol.set(roles.keeper.keypair.publicKey.toBase58(), 1_000_000_000n);
  const base: Record<string, string | string[]> = {
    "--config": cfg,
    "--idl": IDL_PATH,
    "--sources": f.sources,
    "--records-dir": rec,
    "--market": ADDR.toBase58(),
    "--day": NO_DAYS,
    "--evidence": ev,
    "--oracle-key": [roles.oracle[0]!.path, roles.oracle[1]!.path],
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
const settlementPath = (e: SEnv) => join(e.rec, "settlements", "123.json");
async function settle(
  e: SEnv,
  argv: string[],
  answers: (string | null)[] = ["yes"],
  genesis?: string,
) {
  const signs = spyCryptoSign();
  try {
    const r = await runTool(runSettleManual, argv, {
      chain: e.chain,
      answers,
      ...(genesis ? { genesis } : {}),
    });
    return { r, signed: signs.count() };
  } finally {
    signs.restore();
  }
}

// ---------------------------------------------------------------- create-market environment

const REGIONS: Region[] = [
  { name: "Alps", code: "ALPS", season: { from: "11-01", to: "04-30" } },
  { name: "Testland", code: "TESTLAND" },
];
interface CEnv {
  dir: string;
  rec: string;
  chain: FakeChain;
  argv: (extra?: string[], over?: Record<string, string>) => string[];
}
function cenv(o: { cluster?: string } = {}): CEnv {
  const d = makeTmpDir("admin-r1-create");
  // rule (§20.14 note): a new market needs an auto source; these runs are about the tool itself
  const f = writeAutoAdminSources(d);
  const regions = writeAdminRegions(d);
  const cfg = writeAdminConfig(d, roles, o.cluster ? { cluster: o.cluster, name: "c.json" } : {});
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
    chain: c,
    argv: (extra = [], over = {}) => [
      ...Object.entries({ ...flags, ...over }).flatMap(([k, v]) => [k, v]),
      ...extra,
    ],
  };
}
const recordPath = (e: CEnv) => join(e.rec, "markets", "123.json");
/** The G1 market 123 as create-market would have created it (status Created, not seeded). */
function createdG1(over: Partial<MarketAccount> = {}): MarketAccount {
  return g1Market({
    resort: "Zermatt",
    opening_p_bps: 5_000,
    low_confidence: false,
    status: "Created",
    y: 0n,
    n: 0n,
    total_shares: 0n,
    ...over,
  });
}

// ---------------------------------------------------------------- R1 double report

describe("R1 double report (L-2, O22): a pending record blocks every re-run while tx 1 can land", () => {
  it("the pending record stores the tx signature and lastValidBlockHeight before the send", async () => {
    const e = senv();
    let atSend: Record<string, unknown> | null = null;
    e.chain.beforeSend = () => {
      atSend = readJson(settlementPath(e));
    };
    const { r } = await settle(e, e.argv());
    assert.equal(r.code, 0, r.all);
    const rec = atSend as Record<string, unknown> | null;
    assert.ok(rec, "record present at send time");
    assert.equal(rec["state"], "pending");
    assert.equal(rec["tx"], e.chain.sends[0]!.signature);
    assert.equal(rec["last_valid_block_height"], String(e.chain.lastValid));
  });
  it("confirm read fails, tx 1 still in flight: a re-run with other --day values is refused, nothing signed; after tx 1 lands still refused", async () => {
    const e = senv();
    e.chain.confirmFails = () => "lands-later";
    const first = await settle(e, e.argv());
    assert.equal(first.r.code, 1, first.r.all);
    assert.equal(readJson(settlementPath(e))["state"], "pending");
    assert.equal(e.chain.getMarket(ADDR).status, "Trading", "tx 1 has not landed yet");
    e.chain.confirmFails = null;
    e.chain.height = e.chain.lastValid; // ≤ lastValidBlockHeight: tx 1 can still land
    const yesDays = [`${D1}=10cm`, `${D2}=15cm`];
    const again = await settle(e, e.argv([], { "--day": yesDays }));
    assert.equal(again.r.code, 2, again.r.all);
    refusedLine(again.r);
    assert.equal(again.signed, 0, "a second report was signed");
    assert.equal(e.chain.sends.length, 1, "a second transaction was sent");
    e.chain.landInFlight();
    const third = await settle(e, e.argv([], { "--day": yesDays }));
    assert.equal(third.r.code, 2, third.r.all);
    assert.equal(third.signed, 0);
    assert.equal(e.chain.sends.length, 1);
  });
  it("the same --day values are refused too while tx 1 is unknown and its blockhash still valid", async () => {
    const e = senv();
    e.chain.confirmFails = () => "lands-later";
    assert.equal((await settle(e, e.argv())).r.code, 1);
    e.chain.confirmFails = null;
    const again = await settle(e, e.argv());
    assert.equal(again.r.code, 2, again.r.all);
    assert.equal(again.signed, 0);
    assert.equal(e.chain.sends.length, 1);
  });
});

// ---------------------------------------------------------------- R2 --yes on devnet

describe("R2: the tools refuse --yes when config.cluster is devnet", () => {
  it("create-market: exit 2, nothing sent, no prompt", async () => {
    const e = cenv({ cluster: "devnet" });
    const r = await runTool(runCreateMarket, e.argv(["--yes"]), {
      chain: e.chain,
      genesis: GENESIS.devnet,
      isTTY: false,
    });
    assert.equal(r.code, 2, r.all);
    refusedLine(r);
    assert.equal(e.chain.sends.length, 0);
    assert.equal(r.prompts, 0);
  });
  it("settle-manual: exit 2, nothing signed or sent", async () => {
    const e = senv({ cluster: "devnet" });
    const signs = spyCryptoSign();
    let r;
    try {
      r = await runTool(runSettleManual, e.argv(["--yes"]), {
        chain: e.chain,
        genesis: GENESIS.devnet,
        isTTY: false,
      });
    } finally {
      signs.restore();
    }
    assert.equal(r.code, 2, r.all);
    refusedLine(r);
    assert.equal(signs.count(), 0);
    assert.equal(e.chain.sends.length, 0);
  });
});

// ---------------------------------------------------------------- R3 key material as evidence

describe("R3: evidence is never key material (exit 2, nothing written or signed)", () => {
  const refused = async (paths: (e: SEnv) => string[]) => {
    const e = senv();
    const x = await settle(e, e.argv([], { "--evidence": paths(e) }));
    assert.equal(x.r.code, 2, x.r.all);
    refusedLine(x.r);
    assert.equal(x.signed, 0);
    assert.equal(e.chain.sends.length, 0);
    assert.equal(existsSync(e.rec), false, "records dir written");
    assertNoneIn(
      x.r.all,
      [...roles.oracle, roles.keeper].flatMap((k) => secretEncodings(k.keypair)),
      "secret key",
    );
  };
  it("a file under a keys/ directory", async () => {
    await refused((e) => [writeFileIn(join(e.dir, "keys"), "notes.html", "<p>not a key</p>")]);
  });
  it("a symlink resolving into a keys/ directory", async () => {
    await refused((e) => {
      const target = writeFileIn(join(e.dir, "keys"), "page.html", "<p>x</p>");
      const link = join(e.dir, "saved", "innocent.html");
      symlinkSync(target, link);
      return [link];
    });
  });
  it("the --oracle-key file itself, and a symlink to it", async () => {
    await refused(() => [roles.oracle[0]!.path]);
    await refused((e) => {
      const link = join(e.dir, "saved", "page.html.lnk");
      symlinkSync(roles.oracle[1]!.path, link);
      return [link];
    });
  });
  it("the --fee-payer file", async () => {
    await refused(() => [roles.keeper.path]);
  });
  it("any file that parses as a JSON array of 64 integers (a key copy elsewhere)", async () => {
    await refused((e) => [
      writeFileIn(join(e.dir, "saved"), "backup.json", readFileSync(roles.stranger.path)),
    ]);
    await refused((e) => [
      writeFileIn(
        join(e.dir, "saved"),
        "spaced.txt",
        ` [ ${Array.from({ length: 64 }, (_, i) => i).join(" , ")} ]\n`,
      ),
    ]);
  });
});

// ---------------------------------------------------------------- R4 dry run writes nothing

describe("R4: --dry-run writes nothing, not even the pending → landed update", () => {
  it("settle-manual: a pending record whose report landed is left byte- and mtime-identical", async () => {
    const e = senv();
    const p = settlementPath(e);
    e.chain.confirmFails = () => "lands-now";
    assert.equal((await settle(e, e.argv())).r.code, 1);
    e.chain.confirmFails = null;
    assert.equal(readJson(p)["state"], "pending");
    assert.equal(e.chain.getMarket(ADDR).status, "Proposed");
    const text = readFileSync(p, "utf8");
    utimesSync(p, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    const before = statSync(p).mtimeMs;
    const r = await runTool(runSettleManual, e.argv(["--dry-run"]), {
      chain: e.chain,
      isTTY: false,
    });
    assert.ok(r.code === 0 || r.code === 2, r.all);
    assert.equal(readFileSync(p, "utf8"), text);
    assert.equal(statSync(p).mtimeMs, before);
  });
});

// ---------------------------------------------------------------- R5 evidence copies

describe("R5: evidence copies are the hashed bytes, written atomically", () => {
  it("a file changed between hashing and copying is stored as the bytes that were hashed", async () => {
    const e = senv();
    const original = readFileSync(e.ev[0]!);
    const r = await runTool(runSettleManual, e.argv(), {
      chain: e.chain,
      answers: ["yes"],
      onPrompt: () => {
        writeFileSync(e.ev[0]!, "<html>EDITED AFTER HASHING</html>");
      },
    });
    assert.equal(r.code, 0, r.all);
    const h = sha256hex(original);
    const copy = readFileSync(join(e.rec, "evidence", NO_RAW, "files", h));
    assert.ok(copy.equals(original), "the stored copy is not the hashed bytes");
    const rec = readJson(settlementPath(e));
    assert.equal((rec["evidence"] as { sha256: string }[])[0]!.sha256, h);
  });
  it("an existing files/<sha> with other content is re-hashed and replaced", async () => {
    const e = senv();
    const h = sha256hex(readFileSync(e.ev[0]!));
    const planted = writeFileIn(join(e.rec, "evidence", NO_RAW, "files"), h, "tampered");
    const r = await runTool(runSettleManual, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r.code, 0, r.all);
    assert.equal(sha256hex(readFileSync(planted)), h);
  });
});

// ---------------------------------------------------------------- R6 temp files and modes

describe("R6: O_EXCL|O_NOFOLLOW temp files; record directories 0700", () => {
  it("writeJsonAtomic refuses a planted symlink at its temp path and leaves the target alone", () => {
    const dir = makeTmpDir("admin-r1-tmp");
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "keep");
    const tmp = join(dir, `.r.json.tmp-${String(process.pid)}`);
    symlinkSync(victim, tmp);
    assert.throws(() => {
      writeJsonAtomic(join(dir, "r.json"), { a: "1" });
    });
    assert.equal(readFileSync(victim, "utf8"), "keep");
    assert.ok(lstatSync(tmp).isSymbolicLink(), "the planted link was replaced");
    assert.equal(existsSync(join(dir, "r.json")), false);
  });
  const mode = (p: string) => statSync(p).mode & 0o777;
  it("settle-manual: records, settlements and evidence directories are 0700", async () => {
    const e = senv();
    const r = await runTool(runSettleManual, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r.code, 0, r.all);
    for (const d of [
      e.rec,
      join(e.rec, "settlements"),
      join(e.rec, "evidence"),
      join(e.rec, "evidence", NO_RAW),
      join(e.rec, "evidence", NO_RAW, "files"),
    ])
      assert.equal(mode(d).toString(8), "700", d);
  });
  it("create-market: records and markets directories are 0700", async () => {
    const e = cenv();
    const r = await runTool(runCreateMarket, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r.code, 0, r.all);
    for (const d of [e.rec, join(e.rec, "markets")]) assert.equal(mode(d).toString(8), "700", d);
  });
});

// ---------------------------------------------------------------- R7, R8 resume

describe("R7/R8: a resume matches every on-chain parameter and uses the market's own dispute terms", () => {
  const dir = makeTmpDir("admin-r1-plan");
  const files = writeAdminSources(dir);
  const sources = loadSources(files.sources, files.lock);
  const config = loadConfig(writeAdminConfig(dir, roles));
  const coder = createCoder(loadIdl(IDL_PATH, PROGRAM_ID));
  const args = (over: Partial<CreateArgs> = {}): CreateArgs => ({
    config: "c",
    idl: IDL_PATH,
    sources: files.sources,
    recordsDir: "rec",
    cuPrice: 0,
    dryRun: false,
    yes: false,
    adminKey: roles.admin.path,
    source: 7,
    backup: null,
    resort: "Zermatt",
    windowStart: G1.windowStartLocal,
    windowEnd: G1.windowEndLocal,
    thresholdMm: 250,
    marketId: "next",
    openingPBps: 5_000,
    lowConfidence: false,
    seed: 100_000_000n,
    regions: "r",
    // §18.4 selection limits (2026-12-01): --storm-id is required.
    stormId: "ALPS-20261203-zermatt",
    ownerException: null,
    ...over,
  });
  const plan = (m: MarketAccount, cfgOver = {}) =>
    planCreateMarket(
      { args: args(), config, coder, sources, regions: REGIONS, adminPubkey: ADMIN },
      {
        programExecutable: true,
        now: WS - DAY,
        config: chainConfig(roles, { next_market_id: 124n, ...cfgOver }),
        markets: [{ address: ADDR, account: m }],
        adminPowusd: 100_000_000n,
        adminLamports: 1_000_000_000n,
      },
    );
  it("R7 planner: a Created market with another resort display name is not resumed", () => {
    const r = plan(createdG1({ resort: "Zermatt Matterhorn" }));
    assert.equal(r.kind, "refused");
  });
  it("R7 run: a resort mismatch is refused before seed_liquidity is sent", async () => {
    const e = cenv();
    e.chain.cfg = chainConfig(roles, { next_market_id: 124n });
    e.chain.putMarket(createdG1({ resort: "Zermatt Matterhorn" }), ADDR);
    const r = await runTool(runCreateMarket, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r.code, 2, r.all);
    refusedLine(r);
    assert.equal(e.chain.sends.length, 0);
  });
  it("R8 run: the record and summary use the market's dispute window and bond", async () => {
    const e = cenv();
    e.chain.cfg = chainConfig(roles, {
      next_market_id: 124n,
      dispute_window: 7_200n,
      dispute_bond: 6_000_000n,
    });
    e.chain.putMarket(createdG1(), ADDR);
    const r = await runTool(runCreateMarket, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(
      e.chain.sends.map((s) => s.names),
      [["seed_liquidity"]],
    );
    const rec = readJson(recordPath(e));
    assert.deepEqual(rec["config"], {
      admin: ADMIN.toBase58(),
      dispute_window: "43200",
      dispute_bond: "5000000",
    });
    assert.ok(r.all.includes("43200"), "summary shows the market's dispute window");
    assert.ok(!r.all.includes("7200 "), "summary shows the current Config's window");
  });
});

// ---------------------------------------------------------------- R9 refresh from chain

describe("R9: records are refreshed from chain on resume and on 'already done'", () => {
  it("a record left at created while the seed landed is fixed to seeded by the re-run", async () => {
    const e = cenv();
    e.chain.confirmFails = (names) => (names.includes("seed_liquidity") ? "lands-now" : null);
    const first = await runTool(runCreateMarket, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(first.code, 1, first.all);
    assert.equal(e.chain.getMarket(ADDR).status, "Trading", "the seed landed");
    assert.equal(readJson(recordPath(e))["state"], "created");
    e.chain.confirmFails = null;
    const again = await runTool(runCreateMarket, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(again.code, 2, again.all);
    assert.ok(refusedLine(again).includes("already done"));
    const rec = readJson(recordPath(e));
    assert.equal(rec["state"], "seeded");
    assert.equal(
      (rec["txs"] as Record<string, unknown>)["create_market"],
      e.chain.sends[0]!.signature,
    );
    assert.equal(e.chain.sends.length, 2);
  });
});

// ---------------------------------------------------------------- R10 unreadable local record

describe("R10: an unreadable or corrupt local record → refused: local record unreadable", () => {
  it("settle-manual: corrupt JSON, exit 2, no stack trace, nothing signed", async () => {
    const e = senv();
    writeFileIn(join(e.rec, "settlements"), "123.json", "{not json");
    const x = await settle(e, e.argv());
    assert.equal(x.r.code, 2, x.r.all);
    assert.ok(refusedLine(x.r).includes("local record unreadable"), refusedLine(x.r));
    noStack(x.r.all);
    assert.equal(x.signed, 0);
  });
  it("settle-manual: a record without read permission, exit 2", async () => {
    const e = senv();
    const p = writeFileIn(join(e.rec, "settlements"), "123.json", "{}");
    chmodSync(p, 0o000);
    const x = await settle(e, e.argv());
    chmodSync(p, 0o600);
    assert.equal(x.r.code, 2, x.r.all);
    assert.ok(refusedLine(x.r).includes("local record unreadable"));
    noStack(x.r.all);
  });
  it("create-market: corrupt JSON, exit 2, nothing sent", async () => {
    const e = cenv();
    writeFileIn(join(e.rec, "markets"), "123.json", "[1, 2");
    const r = await runTool(runCreateMarket, e.argv(), { chain: e.chain, answers: ["yes"] });
    assert.equal(r.code, 2, r.all);
    assert.ok(refusedLine(r).includes("local record unreadable"), refusedLine(r));
    noStack(r.all);
    assert.equal(e.chain.sends.length, 0);
  });
});

// ---------------------------------------------------------------- R11 missing middle day

describe("R11: a missing middle day is refused naming the missing dates", () => {
  const dir = makeTmpDir("admin-r1-days");
  const files = writeAdminSources(dir);
  const sources = loadSources(files.sources, files.lock);
  const config = loadConfig(writeAdminConfig(dir, roles));
  it("d_1 and d_3 given (sum reaches the threshold): the message names d_2", () => {
    const mk = (s: string) => {
      const [date, rest] = s.split("=") as [string, string];
      return {
        date,
        typed: rest,
        value: rest.replace("cm", ""),
        unit: "cm" as const,
        sourceId: null,
      };
    };
    const r = planSettlement(
      {
        args: {
          config: "c",
          idl: IDL_PATH,
          sources: files.sources,
          recordsDir: "rec",
          cuPrice: 0,
          dryRun: false,
          yes: false,
          market: ADDR.toBase58(),
          days: [mk(`${D1}=10cm`), mk(`${D3}=20cm`)],
          evidence: ["e"],
          oracleKeys: ["a", "b"],
          feePayer: "f",
        },
        config,
        sources,
        localRecord: null,
      },
      { now: NOW, config: chainConfig(roles), marketAddress: ADDR, market: g1Market() },
    );
    assert.equal(r.kind, "refused");
    assert.ok(r.message.includes(D2), r.message);
  });
});

// ---------------------------------------------------------------- R12 dry run instruction list

describe("R12: --dry-run prints the instruction list (names and accounts), never keys or signatures", () => {
  it("create-market", async () => {
    const e = cenv();
    const r = await runTool(runCreateMarket, e.argv(["--dry-run"]), {
      chain: e.chain,
      isTTY: false,
    });
    assert.equal(r.code, 0, r.all);
    for (const s of [
      "create_market",
      "seed_liquidity",
      pdas.config()[0].toBase58(),
      ADDR.toBase58(),
      pdas.yesMint(ADDR)[0].toBase58(),
      pdas.vault(ADDR)[0].toBase58(),
      pdas.lpLocked(ADDR)[0].toBase58(),
      ataOf(ADMIN, roles.usdcMint).toBase58(),
      ataOf(ADMIN, pdas.lpMint(ADDR)[0]).toBase58(),
    ])
      assert.ok(r.all.includes(s), `dry run does not list ${s}`);
    assertNoneIn(r.all, secretEncodings(roles.admin.keypair), "admin secret");
  });
  it("settle-manual", async () => {
    const e = senv();
    const r = await runTool(runSettleManual, e.argv(["--dry-run"]), {
      chain: e.chain,
      isTTY: false,
    });
    assert.equal(r.code, 0, r.all);
    for (const s of [
      "propose_resolution",
      pdas.config()[0].toBase58(),
      INSTRUCTIONS_SYSVAR_ID.toBase58(),
    ])
      assert.ok(r.all.includes(s), `dry run does not list ${s}`);
    assert.ok(/ed25519/i.test(r.all), "the ed25519 instruction is listed");
    assertNoneIn(
      r.all,
      [...roles.oracle, roles.keeper].flatMap((k) => secretEncodings(k.keypair)),
      "secret key",
    );
  });
});
