// docs/oracle.md section 18.10 localnet settlement rehearsal, v2 part (A1-A9). A fresh solana-test-validator
// (services harness, `--account` preloads, throwaway keys, test powUSD mint, 3 oracle keys, threshold 2,
// dispute window 60 s). The REAL tools run as subprocesses (create-market, settle-manual, admin-resolve)
// with a temp config, temp sources.yaml copy and temp admin records. Time comes from preloaded Market
// accounts (windows long past) and from one real window that ends about 3 minutes after the start; no
// clock manipulation, no program change. The tools get `--yes` here: they allow it on localnet only
// (the wrapper script refuses `--yes` from its caller). Localnet only; nothing touches config/devnet.json,
// keys/ or .env. Results: a PASS/FAIL table (and REHEARSE_RESULT_FILE as JSON when set).
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSources } from "../../src/sources.ts";
import { buildRulesText } from "../../src/rules.ts";
import { rulesInputFor } from "../../src/rules-input.ts";
import {
  Keypair,
  createAssociatedTokenAccountIdempotentInstruction,
} from "../../src/admin/solana.ts";
import { createCoder, loadIdl } from "../../../services/common/src/idl.ts";
import type { MarketAccount } from "../../../services/common/src/types.ts";
import { LAMPORTS_PER_SOL } from "../../../services/common/test/helpers/env.ts";
import {
  bigintReplacer,
  captureLog,
  decodeTxInstructions,
  safely,
  send,
  tokenBalance,
} from "../../../services/common/test/helpers/misc.ts";
import { writeKeypair } from "../../../services/common/test/helpers/keys.ts";
import {
  ataOf,
  ixDispute,
  ixRedeem,
  pdas,
  sha256,
} from "../../../services/common/test/helpers/program.ts";
import { startRpcProxy, type RpcProxy } from "../../../services/common/test/helpers/rpc-proxy.ts";
import {
  nowSeconds,
  startValidator,
  type TestValidator,
} from "../../../services/common/test/helpers/validator.ts";
import { World, type MarketHandle } from "../../../services/common/test/fixtures/world.ts";
import { makeKeeper, resultsFor } from "../../../services/keeper/test/helpers/setup.ts";
import { ix as relayIx, marketKeys } from "../../../services/relay/test/helpers/tx.ts";
import { quoteBuySplit } from "../../../services/relay/test/helpers/ref-amm.ts";
import {
  ED25519_PROGRAM_ID,
  IDL_PATH,
  PROGRAM_ID,
  TESTBERG_DISPLAY,
  allFilesText,
  assertNoneIn,
  encodings,
  makeRoles,
  readJson,
  secretEncodings,
  writeAdminConfig,
  writeAdminDisplay,
  writeAdminRegions,
  writeFileIn,
} from "../helpers/admin.ts";
import { depthDoc, depthEntry, writeDepthSources } from "../helpers/depth.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const ORACLE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DAY = 86_400n;
const HOUR = 3_600n;
const THR = 300;
const SEED = 500_000_000n; // 500 powUSD
const BOND = 5_000_000n;
// manual DEPTH_GAIN test source (nrcs-snotel, inches), rules v4. The rehearsal moves its tz and day.tz to
// Pacific/Gambier (UTC-9 all year, = its data_tz Etc/GMT+9): America/Anchorage has a DST fold/gap
// near 01:00-02:59 local, where a day.ends_at taken from "now + lead" is rightly refused by the loader.
const DEPTH = 40;
const DEPTH_TZ = "Pacific/Gambier";
const THR_D = 250;
const SOURCE = 30; // manual HN_SUM test source (mm), made to end its days at HH:MM of the window end

const dateOf = (t: bigint): string => new Date(Number(t) * 1000).toISOString().slice(0, 10);
const localOf = (t: bigint, tz = "UTC"): string => {
  const p: Record<string, string> = {};
  for (const x of new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(Number(t) * 1000))
    p[x.type] = x.value;
  return `${p["year"]}-${p["month"]}-${p["day"]} ${p["hour"]}:${p["minute"]}`;
};

// ---------------------------------------------------------------- result table

type Result = "PASS" | "FAIL" | "SKIPPED" | "NOT RUN";
interface Row {
  step: string;
  what: string;
  result: Result;
  detail: string;
}
const STEPS: [string, string][] = [
  ["A1", "create-market dry run + real, seed 500 -> Trading, record seeded"],
  ["A2", "two wallets buy YES and NO; balances and pool move"],
  ["A3", "settle-manual (2 oracle keys, evidence), NO -> Proposed, record landed"],
  ["A4", "no dispute: keeper finalizes after 60 s -> Finalized NO"],
  ["A5", "redeem: NO holder 1.000000 per share, YES holder 0"],
  ["A6", "settle YES, third wallet disputes, admin-resolve NO -> Finalized NO"],
  ["A7", "VOID (window ended 73 h ago): keeper voids; redeem 0.5 per share"],
  ["A8", "stale dispute (7 d + 1 s): void_stale_dispute, bond returned"],
  ["A9", "leak scan: no report bytes, signatures or secret keys"],
  ["B1", "DEPTH_GAIN source: create-market dry run prints rules v4"],
  ["B2", "depth twin: two wallets buy; depth-anchors on saved SNOTEL files gives 3 valid anchors"],
  ["B3", "anchors not covering a+120: depth-anchors says incomplete, settle-manual refuses"],
  ["B4", "settle-manual --anchor (printed values) -> Proposed NO; chain hash = sha256 of POWOBS/3"],
  ["B5", "keeper finalizes the depth market; redeem exact balances"],
];
const rows = new Map<string, Row>(
  STEPS.map(([step, what]) => [step, { step, what, result: "NOT RUN", detail: "" }]),
);

async function step(id: string, fn: () => string | Promise<string>): Promise<void> {
  const row = rows.get(id)!;
  try {
    row.detail = await fn();
    row.result = "PASS";
  } catch (e) {
    row.result = "FAIL";
    row.detail = (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 200);
    throw e;
  }
}

function printTable(): string {
  const lines = ["", "STEP  RESULT   WHAT [DETAIL]"];
  for (const r of rows.values())
    lines.push(
      `${r.step.padEnd(5)} ${r.result.padEnd(8)} ${r.what}${r.detail ? `  [${r.detail}]` : ""}`,
    );
  const ok = [...rows.values()].every((r) => r.result === "PASS");
  lines.push(`OVERALL: ${ok ? "PASS" : "FAIL"}`, "");
  return lines.join("\n");
}

// ---------------------------------------------------------------- the rehearsal

describe("localnet settlement rehearsal (18.10, v2 + depth)", () => {
  const roles = makeRoles("rehearse-keys");
  const dir = makeTmpDir("rehearse");
  const work = join(dir, "work");
  mkdirSync(work);
  const rec = join(work, "records");
  const configPath = writeAdminConfig(work, roles);
  const regions = writeAdminRegions(work);
  // §18.4 selection limits (2026-12-02): source 30 has no resort_lat/lon; its point comes from display.yaml
  const displayPath = writeAdminDisplay(work, TESTBERG_DISPLAY);
  const wallet = (n: string): Keypair => writeKeypair(roles.dir, n).keypair;
  const buyerYes = wallet("buyer-yes");
  const buyerNo = wallet("buyer-no");
  const disputer = wallet("disputer");
  const coder = createCoder(loadIdl(IDL_PATH, PROGRAM_ID));
  const outputs: string[] = [];
  const keeperLog = captureLog();
  const started = Date.now();
  let v: TestValidator;
  let proxy: RpcProxy;
  let world: World;
  let sources = "";
  let t0: bigint;
  let we: bigint; // end of the real window
  let ws: bigint;
  let voidM: MarketHandle;
  let staleM: MarketHandle;
  let twinNo: MarketHandle; // preloaded twin, window ends in about 3 min (A2-A5)
  let twinYes: MarketHandle; // preloaded twin for A6
  let idNew = 0n; // created by the tool (A1)
  let id1 = 0n;
  let id2 = 0n;
  let twinDepth: MarketHandle; // preloaded DEPTH_GAIN twin (B2-B5)
  let rulesForDepth: (id: bigint, s: bigint, e: bigint) => string = () => "";
  let rulesFor: (id: bigint, s: bigint, e: bigint) => string = () => "";
  const bought: Record<string, bigint> = {};
  const allKeys = [
    ...roles.oracle.map((o) => o.keypair),
    roles.admin.keypair,
    roles.keeper.keypair,
    roles.stranger.keypair,
    buyerYes,
    buyerNo,
    disputer,
  ];

  async function market(address: { toBase58(): string }): Promise<MarketAccount> {
    const info = await v.connection.getAccountInfo(address as never, "confirmed");
    if (!info) throw new Error(`no account ${address.toBase58()}`);
    return coder.decodeMarket(info.data);
  }
  const addr = (id: bigint) => pdas.market(id)[0];
  const bal = async (a: Parameters<typeof tokenBalance>[1]): Promise<bigint> =>
    (await tokenBalance(v.connection, a)) ?? 0n;
  const usdc = (k: { publicKey: Keypair["publicKey"] }) => ataOf(k.publicKey, roles.usdcMint);

  /** Runs a real tool as a subprocess against the proxy in front of the validator. */
  function tool(name: string, argv: string[]): Promise<{ code: number; out: string }> {
    return new Promise((res, rej) => {
      const child = spawn(
        process.execPath,
        [join(ORACLE_DIR, "src/admin", `${name}.ts`), ...argv],
        {
          cwd: ORACLE_DIR,
          env: { PATH: process.env["PATH"] ?? "", HOME: dir, RPC_URL: proxy.url },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let out = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr.on("data", (d: Buffer) => (out += d.toString()));
      child.on("error", rej);
      child.on("exit", (code) => {
        outputs.push(`$ ${name}\n${out}`);
        res({ code: code ?? -1, out });
      });
    });
  }
  const common = (): string[] => [
    "--config",
    configPath,
    "--idl",
    IDL_PATH,
    "--sources",
    sources,
    "--records-dir",
    rec,
  ];
  const createArgv = (extra: string[], cws: bigint, cwe: bigint): string[] => [
    ...common(),
    "--regions",
    regions,
    "--display",
    displayPath,
    "--admin-key",
    roles.admin.path,
    "--source",
    String(SOURCE),
    "--resort",
    "Testberg",
    "--window-start",
    localOf(cws),
    "--window-end",
    localOf(cwe),
    "--threshold-mm",
    String(THR),
    "--market-id",
    "next",
    "--opening-p-bps",
    "5000",
    "--low-confidence",
    "false",
    "--seed",
    SEED.toString(),
    "--storm-id",
    `TESTLAND-${dateOf(cwe).replaceAll("-", "")}-a`,
    "--owner-exception",
    "rehearsal: the preloaded twins count as open markets",
    ...extra,
  ];
  const settleArgv = (id: bigint, days: string[], last: string[] = ["--yes"]): string[] => [
    ...common(),
    "--market",
    addr(id).toBase58(),
    ...days.flatMap((d) => ["--day", d]),
    "--evidence",
    writeFileIn(join(work, "saved"), `page-${id}.html`, `<p>saved page for market ${id}</p>`),
    "--oracle-key",
    roles.oracle[0]!.path,
    "--oracle-key",
    roles.oracle[1]!.path,
    "--fee-payer",
    roles.keeper.path,
    ...last,
  ];
  // ---- depth (B) helpers: saved SNOTEL-shaped files, the header block copied from the real sample
  const SNOTEL_SAMPLE = join(ORACLE_DIR, "test/fixtures/depth/snotel-1103/20261201T124912Z.body");
  const LEVELS_IN = [20, 24, 26]; // snow depth in inches at anchors a_0, a_1, a_2
  const aMs = (k: number): number => Number(we - BigInt(2 - k) * DAY) * 1000;
  const aLocal = (k: number): string => localOf(BigInt(aMs(k) / 1000), DEPTH_TZ);
  const stampOf = (ms: number): string =>
    `${new Date(ms).toISOString().replace(/[-:]/g, "").slice(0, 15)}Z`;
  const AKST_MS = 9 * 3_600_000; // the station logs UTC-9 (data_tz Etc/GMT+9 = DEPTH_TZ's offset), never DST
  function snotelCsv(fromMs: number, toMs: number): string {
    const sample = readFileSync(SNOTEL_SAMPLE, "utf8").split(/\r?\n/);
    const h = sample.indexOf("Date,Snow Depth (in)");
    assert.ok(h > 0, "sample header");
    const lines = sample.slice(0, h + 1);
    for (let t = fromMs; t <= toMs; t += 3_600_000) {
      let level: number | null = null;
      for (const [k, lv] of LEVELS_IN.entries())
        if (Math.abs(t - aMs(k)) <= 3 * 3_600_000) level = lv;
      if (level === null) {
        const k = aMs(1) > t ? 0 : 1;
        const f = (t - aMs(k)) / (aMs(k + 1) - aMs(k));
        level = Math.round((LEVELS_IN[k]! + f * (LEVELS_IN[k + 1]! - LEVELS_IN[k]!)) * 10) / 10;
      }
      lines.push(`${new Date(t - AKST_MS).toISOString().slice(0, 16).replace("T", " ")},${level}`);
    }
    return `${lines.join("\n")}\n`;
  }
  const H3 = 3 * 3_600_000;
  const depthFiles = (dirName: string, snaps: [number, number, number][]): string[] =>
    snaps.map(([captureMs, from, to]) =>
      writeFileIn(join(work, "saved", dirName), `${stampOf(captureMs)}.body`, snotelCsv(from, to)),
    );
  let depthOk: string[] = [];
  let depthAnchorArgs: string[] = [];
  const depthSettleArgv = (anchors: string[], evidence: string[], last: string[]): string[] => [
    ...common(),
    "--market",
    twinDepth.address.toBase58(),
    ...anchors.flatMap((a) => ["--anchor", a]),
    ...evidence.flatMap((p) => ["--evidence", p]),
    "--oracle-key",
    roles.oracle[0]!.path,
    "--oracle-key",
    roles.oracle[1]!.path,
    "--fee-payer",
    roles.keeper.path,
    ...last,
  ];
  const anchorsCmd = (files: string[]): string[] => [
    "--source",
    String(DEPTH),
    "--sources",
    sources,
    "--evidence",
    ...files,
    ...[0, 1, 2].flatMap((k) => ["--at", aLocal(k)]),
  ];
  const keeperCycle = async () => {
    const k = makeKeeper({
      rpcUrl: proxy.url,
      configPath,
      payer: roles.keeper.keypair,
      dbPath: join(work, `keeper-${Date.now()}.sqlite`),
      log: keeperLog,
    });
    try {
      return await k.runCycle();
    } finally {
      k.close();
    }
  };
  async function buy(who: Keypair, id: bigint, side: "yes" | "no", amount: bigint) {
    const m = await market(addr(id));
    const [sideRes, otherRes] = side === "yes" ? [m.y, m.n] : [m.n, m.y];
    const q = quoteBuySplit(
      amount,
      sideRes,
      otherRes,
      BigInt(m.fee_bps),
      BigInt(m.protocol_fee_share_bps),
    );
    assert.ok(q, "reference quote");
    const mk = marketKeys(id);
    const outMint = side === "yes" ? mk.yesMint : mk.noMint;
    const ixs = [
      createAssociatedTokenAccountIdempotentInstruction(
        who.publicKey,
        ataOf(who.publicKey, mk.yesMint),
        who.publicKey,
        mk.yesMint,
      ),
      createAssociatedTokenAccountIdempotentInstruction(
        who.publicKey,
        ataOf(who.publicKey, mk.noMint),
        who.publicKey,
        mk.noMint,
      ),
      relayIx.buy(who.publicKey, mk, side, amount, q.out, { replace: { user_usdc: usdc(who) } }),
    ];
    const before = await bal(usdc(who));
    const feeBefore = await bal(pdas.feeVault()[0]);
    await send(v.connection, ixs, [who]);
    const after = await market(addr(id));
    assert.equal(before - (await bal(usdc(who))), amount, "powUSD spent");
    assert.equal(await bal(ataOf(who.publicKey, outMint)), q.out, "outcome tokens received");
    assert.equal((await bal(pdas.feeVault()[0])) - feeBefore, q.protocol_fee, "protocol fee");
    const [ny, nn] =
      side === "yes"
        ? [q.new_reserve_bought, q.new_reserve_other]
        : [q.new_reserve_other, q.new_reserve_bought];
    assert.equal(after.y, ny, "pool YES reserve");
    assert.equal(after.n, nn, "pool NO reserve");
    return q.out;
  }
  async function redeem(who: Keypair, id: bigint, yes: bigint, no: bigint): Promise<bigint> {
    const mk = marketKeys(id);
    const before = await bal(usdc(who));
    await send(
      v.connection,
      [
        ixRedeem(
          who.publicKey,
          mk.address,
          {
            userYes: ataOf(who.publicKey, mk.yesMint),
            userNo: ataOf(who.publicKey, mk.noMint),
            userUsdc: usdc(who),
          },
          yes,
          no,
        ),
      ],
      [who],
    );
    return (await bal(usdc(who))) - before;
  }
  const mustHave = (what: string, ok: boolean): void => {
    if (!ok) throw new Error(`prerequisite missing: ${what}`);
  };

  before(async () => {
    t0 = nowSeconds();
    // The twins: Trading, window ends on a whole minute about 3 minutes from now. create-market refuses a
    // window that has already started, so A1 creates a future market and the settlement steps use twins.
    we = ((t0 + BigInt(process.env["REHEARSE_LEAD_S"] ?? "170") + 59n) / 60n) * 60n;
    ws = we - 2n * DAY;

    // temp sources.yaml (admin fixture + the DEPTH_GAIN entries): the measuring days of source 30 end at
    // HH:MM UTC of `we` (source 30: day.tz UTC, tz Africa/Abidjan, no DST), those of source 40 at the same
    // instant's HH:MM in DEPTH_TZ (UTC-9 all year, no DST)
    const doc = depthDoc();
    const day30 = depthEntry(doc, SOURCE)["day"] as Record<string, unknown>;
    day30["ends_at"] = new Date(Number(we) * 1000).toISOString().slice(11, 16);
    const entry40 = depthEntry(doc, DEPTH);
    entry40["tz"] = DEPTH_TZ;
    const day40 = entry40["day"] as Record<string, unknown>;
    day40["tz"] = DEPTH_TZ;
    day40["ends_at"] = localOf(we, DEPTH_TZ).slice(11, 16);
    assert.equal(
      (entry40["station"] as Record<string, unknown>)["data_tz"],
      "Etc/GMT+9",
      "the SNOTEL-shaped evidence is written in UTC-9 (AKST_MS), the same offset as DEPTH_TZ",
    );
    const base = writeDepthSources(work, doc);
    sources = base.sources;
    const entry = loadSources(base.sources, base.lock).get(SOURCE)!;
    const entryD = loadSources(base.sources, base.lock).get(DEPTH)!;
    rulesForDepth = (id, s, e) =>
      buildRulesText(
        rulesInputFor({
          marketId: id,
          entry: entryD,
          backup: null,
          thresholdMm: THR_D,
          windowStart: s,
          windowEnd: e,
          disputeWindow: 60n,
          disputeBond: BOND,
        }),
      );
    rulesFor = (id, s, e) =>
      buildRulesText(
        rulesInputFor({
          marketId: id,
          entry,
          backup: null,
          thresholdMm: THR,
          windowStart: s,
          windowEnd: e,
          disputeWindow: 60n,
          disputeBond: BOND,
        }),
      );

    world = new World({
      t0,
      admin: roles.admin.keypair.publicKey,
      usdcMint: roles.usdcMint,
      usdcMintAuthority: roles.mintAuthority.keypair.publicKey,
      oracleSigners: roles.oracle.map((o) => o.keypair.publicKey),
      threshold: 2,
      disputeWindow: 60n,
      disputeBond: BOND,
    });
    world.addSystemAccount(roles.admin.keypair.publicKey, 10 * LAMPORTS_PER_SOL);
    world.addSystemAccount(roles.keeper.keypair.publicKey, 5 * LAMPORTS_PER_SOL);
    for (const w of [buyerYes, buyerNo, disputer]) {
      world.addSystemAccount(w.publicKey, 2 * LAMPORTS_PER_SOL);
      world.addUsdcAta(w.publicKey, 100_000_000n);
    }
    world.addUsdcAta(roles.admin.keypair.publicKey, 2_000_000_000n);
    // A7: Trading, window ended 73 h ago (past window_end + 72 h): the keeper voids it.
    voidM = world.addMarket({
      status: "Trading",
      windowStart: t0 - 73n * HOUR - 2n * DAY,
      windowEnd: t0 - 73n * HOUR,
      thresholdMm: THR,
      sourceId: SOURCE,
      openingPBps: 5000,
      rulesHash: sha256("rehearsal void market"),
    });
    // A8: Disputed, disputed_at = 7 days + 1 s before the start (older than the ruling timeout).
    const disputedAt = t0 - 7n * DAY - 1n;
    const windowEnd = t0 - 8n * DAY;
    staleM = world.addMarket({
      status: "Disputed",
      windowStart: windowEnd - 2n * DAY,
      windowEnd,
      thresholdMm: THR,
      sourceId: SOURCE,
      rulesHash: sha256("rehearsal stale dispute"),
      report: { outcome: "No", valueMm: 50, observedUntil: windowEnd },
      disputeDeadline: disputedAt + 30n,
      disputedAt,
      disputer: Keypair.generate().publicKey,
    });
    const twin = (): MarketHandle =>
      world.addMarket({
        status: "Trading",
        windowStart: ws,
        windowEnd: we,
        resort: "Testberg",
        thresholdMm: THR,
        sourceId: SOURCE,
        openingPBps: 5000,
        seedAmount: SEED,
        rulesHash: sha256(rulesFor(BigInt(world.markets.length), ws, we)),
      });
    twinNo = twin();
    twinYes = twin();
    twinDepth = world.addMarket({
      status: "Trading",
      windowStart: ws,
      windowEnd: we,
      resort: "Alyeska",
      thresholdMm: THR_D,
      sourceId: DEPTH,
      openingPBps: 5000,
      seedAmount: SEED,
      rulesHash: sha256(rulesForDepth(BigInt(world.markets.length), ws, we)),
    });
    id1 = twinNo.id;
    id2 = twinYes.id;
    idNew = BigInt(world.markets.length);

    v = await startValidator({ accounts: await world.build(), t0, label: "rehearse" });
    proxy = await startRpcProxy(v.rpcPort);
    assert.equal(new URL(v.rpcUrl).hostname, "127.0.0.1");
  });

  after(async () => {
    console.log(printTable());
    const file = process.env["REHEARSE_RESULT_FILE"];
    if (file)
      writeFileSync(
        file,
        JSON.stringify({
          seconds: Math.round((Date.now() - started) / 1000),
          rows: [...rows.values()],
        }),
      );
    await safely(
      () => proxy.close(),
      () => v.stop(),
    );
  });

  it("A7 VOID: keeper voids a market 73 h past its window; redeem pays 0.5 per share", () =>
    step("A7", async () => {
      const s = await keeperCycle();
      assert.equal(
        resultsFor(s, voidM.address).filter((x) => x.startsWith("void_market")).length,
        1,
        JSON.stringify(s.actions, bigintReplacer),
      );
      const m = await market(voidM.address);
      assert.equal(m.status, "Finalized");
      assert.equal(m.outcome, "Void");
      const h = voidM.holder;
      // holder owns 10_000_000 YES and 10_000_000 NO (opening 50 %, 10 powUSD of extra sets)
      const hy = await bal(voidM.holderYes);
      const hn = await bal(voidM.holderNo);
      assert.equal(hy, 10_000_000n);
      assert.equal(hn, 10_000_000n);
      assert.equal(await redeem(h, voidM.id, 1_000_000n, 0n), 500_000n, "1 YES share");
      assert.equal(await redeem(h, voidM.id, 0n, 1_000_000n), 500_000n, "1 NO share");
      assert.equal(
        await redeem(h, voidM.id, hy - 1_000_000n, hn - 1_000_000n),
        9_000_000n,
        "the rest",
      );
      assert.equal(await bal(voidM.holderYes), 0n);
      assert.equal(await bal(voidM.holderNo), 0n);
      return "500000 base units per YES share and per NO share";
    }));

  it("A8 stale dispute: void_stale_dispute, bond returned", () =>
    step("A8", async () => {
      // the keeper cycle of A7 normally did it already; run again to catch a retry
      let m = await market(staleM.address);
      if (m.status === "Disputed") {
        await keeperCycle();
        m = await market(staleM.address);
      }
      assert.equal(m.status, "Finalized");
      assert.equal(m.outcome, "Void");
      assert.equal(await bal(staleM.disputerUsdc), BOND, "bond back to the disputer");
      assert.equal(await bal(staleM.bondEscrow), 0n, "escrow empty");
      assert.ok(
        keeperLog.lines.some((l) => l.includes("void_stale_dispute")),
        "keeper acted",
      );
      return `VOID; ${BOND} base units back to the disputer`;
    }));

  it("A1 create-market dry run, then real", () =>
    step("A1", async () => {
      // a window that starts at the next measuring-day boundary (about 3 min from now) and lasts one day
      const cws = we;
      const cwe = we + DAY;
      const sentBefore = proxy.sent.length;
      const dry = await tool("create-market", createArgv(["--dry-run"], cws, cwe));
      assert.equal(dry.code, 0, dry.out);
      assert.equal(proxy.sent.length, sentBefore, "dry run sent a transaction");
      assert.equal(existsSync(rec), false, "dry run wrote a record");
      const real = await tool("create-market", createArgv(["--yes"], cws, cwe));
      assert.equal(real.code, 0, real.out);
      const m = await market(addr(idNew));
      assert.equal(m.status, "Trading");
      assert.equal(m.window_end, cwe);
      assert.equal(m.y, SEED);
      assert.equal(m.n, SEED);
      assert.equal(
        Buffer.from(m.rules_hash).toString("hex"),
        sha256(rulesFor(idNew, cws, cwe)).toString("hex"),
        "rules_hash equals the test's own rules text (so the preloaded twins are consistent)",
      );
      const r = readJson(join(rec, "markets", `${idNew}.json`));
      assert.equal(r["state"], "seeded");
      return `market ${idNew} Trading (future window, the twins carry the 3-minute window), record seeded`;
    }));

  it("A2 two wallets buy YES and NO", () =>
    step("A2", async () => {
      bought["yes"] = await buy(buyerYes, id1, "yes", 20_000_000n);
      bought["no"] = await buy(buyerNo, id1, "no", 30_000_000n);
      return `YES wallet +${bought["yes"]} YES, NO wallet +${bought["no"]} NO (base units)`;
    }));

  it("B1 create-market dry run on a DEPTH_GAIN source", () =>
    step("B1", async () => {
      const cws = we;
      const cwe = we + DAY;
      const sentBefore = proxy.sent.length;
      const nextId = idNew + 1n;
      const r = await tool("create-market", [
        ...common(),
        "--regions",
        regions,
        "--display",
        displayPath,
        "--admin-key",
        roles.admin.path,
        "--source",
        String(DEPTH),
        "--resort",
        "Alyeska",
        "--window-start",
        localOf(cws, DEPTH_TZ),
        "--window-end",
        localOf(cwe, DEPTH_TZ),
        "--threshold-mm",
        String(THR_D),
        "--market-id",
        "next",
        "--opening-p-bps",
        "5000",
        "--low-confidence",
        "false",
        "--seed",
        SEED.toString(),
        "--storm-id",
        `TESTLAND-${dateOf(cwe).replaceAll("-", "")}-d`,
        "--owner-exception",
        "rehearsal: the preloaded twins count as open markets",
        "--dry-run",
      ]);
      assert.equal(r.code, 0, r.out);
      assert.ok(r.out.includes("pow.markets rules v4"), "rules v4 printed");
      assert.ok(
        r.out.includes(rulesForDepth(nextId, cws, cwe).trimEnd()),
        `the printed rules text equals the own v4 text for market ${nextId}`,
      );
      assert.equal(proxy.sent.length, sentBefore, "dry run sent a transaction");
      return "rules v4 printed and equal to buildRulesText(rulesInputFor(...)); nothing sent";
    }));

  it("B2 buys on the depth twin; depth-anchors on saved files", () =>
    step("B2", async () => {
      bought["dyes"] = await buy(buyerYes, twinDepth.id, "yes", 15_000_000n);
      bought["dno"] = await buy(buyerNo, twinDepth.id, "no", 25_000_000n);
      // snapshot 1 (captured a_1 + 3 h) covers a_0 and a_1; snapshot 2 (captured a_2 + 3 h) covers a_1 and a_2
      depthOk = depthFiles("depth-ok", [
        [aMs(1) + H3, aMs(0) - H3, aMs(1) + H3],
        [aMs(2) + H3, aMs(1) - H3, aMs(2) + H3],
      ]);
      const r = await tool("depth-anchors", anchorsCmd(depthOk));
      assert.equal(r.code, 0, r.out);
      const want = [508, 609, 660]; // 20 in, 24 in, 26 in, each rounded down to whole mm
      depthAnchorArgs = [];
      for (const [k, mm] of want.entries()) {
        const at = aLocal(k);
        const m = new RegExp(
          String.raw`anchor ${at}[^]*?lower median: (\d+) mm\n\s+valid: yes -> --anchor "${at}"=(\S+)`,
        ).exec(r.out);
        assert.ok(
          m,
          `anchor ${at} valid:
${r.out}`,
        );
        assert.equal(Number(m[1]), mm, `anchor ${at} lower median`);
        assert.equal(m[2], `${LEVELS_IN[k]}in`);
        depthAnchorArgs.push(`${at}=${m[2]}`);
      }
      assert.ok(!r.out.includes("revision:"), "no revision between the snapshots");
      return `3 valid anchors 508/609/660 mm from 2 snapshots; YES wallet +${bought["dyes"]}, NO wallet +${bought["dno"]}`;
    }));

  it("A3 settle-manual NO with two oracle keys", () =>
    step("A3", async () => {
      await v.waitForChainTime(we + 1n, 400_000);
      const d1 = dateOf(ws);
      const d2 = dateOf(ws + DAY);
      const days = [`${d1}=10mm`, `${d2}=20mm`];
      const dry = await tool("settle-manual", settleArgv(id1, days, ["--dry-run"]));
      assert.equal(dry.code, 0, dry.out);
      const r = await tool("settle-manual", settleArgv(id1, days));
      assert.equal(r.code, 0, r.out);
      const m = await market(addr(id1));
      assert.equal(m.status, "Proposed");
      assert.equal(m.report_outcome, "No");
      assert.equal(m.report_value_mm, 30);
      assert.equal(m.report_observed_until, we);
      const rec1 = readJson(join(rec, "settlements", `${id1}.json`));
      assert.equal(rec1["state"], "landed");
      assert.equal(rec1["raw_data_hash"], Buffer.from(m.report_raw_data_hash).toString("hex"));
      return "Proposed NO, value 30 mm, record landed";
    }));

  it("B3 anchors not covering a+120: incomplete, settle-manual refuses", () =>
    step("B3", async () => {
      // one snapshot captured 30 min after a_2: it cannot reach a_2 + 120 min
      const inc = depthFiles("depth-inc", [[aMs(2) + 1_800_000, aMs(0) - H3, aMs(2) + 1_800_000]]);
      const r = await tool("depth-anchors", anchorsCmd(inc));
      assert.equal(r.code, 0, r.out);
      assert.ok(/valid: no, incomplete/.test(r.out), r.out);
      const sentBefore = proxy.sent.length;
      const s = await tool(
        "settle-manual",
        depthSettleArgv(depthAnchorArgs.slice(0, 2), inc, ["--yes"]),
      );
      assert.equal(s.code, 2, s.out);
      assert.ok(/refused:.*every anchor/.test(s.out), s.out);
      assert.equal(proxy.sent.length, sentBefore, "a transaction was sent");
      assert.equal((await market(twinDepth.address)).status, "Trading");
      return "a_2 incomplete; settle-manual with a_0, a_1 refused (NO needs every anchor)";
    }));

  it("B4 settle-manual --anchor with the printed values", () =>
    step("B4", async () => {
      mustHave("B2", rows.get("B2")!.result === "PASS");
      const r = await tool("settle-manual", depthSettleArgv(depthAnchorArgs, depthOk, ["--yes"]));
      assert.equal(r.code, 0, r.out);
      const m = await market(twinDepth.address);
      assert.equal(m.status, "Proposed");
      assert.equal(m.report_outcome, "No");
      assert.equal(m.report_value_mm, 152);
      assert.equal(m.report_observed_until, we);
      const d1 = localOf(BigInt(aMs(1) / 1000), DEPTH_TZ).slice(0, 10);
      const d2 = localOf(BigInt(aMs(2) / 1000), DEPTH_TZ).slice(0, 10);
      const rh = Buffer.from(twinDepth.fields.rulesHash).toString("hex");
      const series = `POWOBS/3
source_id=${DEPTH}
rules_hash=${rh}
${d1},101,${DEPTH},508,609
${d2},51,${DEPTH},609,660
`;
      assert.equal(
        Buffer.from(m.report_raw_data_hash).toString("hex"),
        sha256(series).toString("hex"),
        "raw_data_hash = sha256 of the expected POWOBS/3 text",
      );
      const rec1 = readJson(join(rec, "settlements", `${twinDepth.id}.json`));
      assert.equal(rec1["state"], "landed");
      return "Proposed NO, 152 mm (101 + 51), raw_data_hash = sha256(POWOBS/3 text)";
    }));

  it("A6 settle YES, dispute, admin-resolve NO", () =>
    step("A6", async () => {
      const r = await tool("settle-manual", settleArgv(id2, [`${dateOf(ws)}=300mm`]));
      assert.equal(r.code, 0, r.out);
      let m = await market(addr(id2));
      assert.equal(m.status, "Proposed");
      assert.equal(m.report_outcome, "Yes");
      const bondBefore = await bal(usdc(disputer));
      const feeBefore = await bal(pdas.feeVault()[0]);
      await send(
        v.connection,
        [ixDispute(disputer.publicKey, addr(id2), roles.usdcMint, usdc(disputer))],
        [disputer],
      );
      m = await market(addr(id2));
      assert.equal(m.status, "Disputed");
      assert.equal(bondBefore - (await bal(usdc(disputer))), BOND, "bond taken");
      const evid = writeFileIn(join(work, "saved"), "ruling-evidence.txt", "owner ruling evidence");
      const args = [
        ...common(),
        "--market",
        addr(id2).toBase58(),
        "--outcome",
        "no",
        "--reason",
        "rehearsal: the saved page shows no qualifying snow",
        "--evidence",
        evid,
        "--admin-key",
        roles.admin.path,
      ];
      const dry = await tool("admin-resolve", [...args, "--dry-run"]);
      assert.equal(dry.code, 0, dry.out);
      assert.equal((await market(addr(id2))).status, "Disputed", "dry run changed the market");
      const real = await tool("admin-resolve", [...args, "--yes"]);
      assert.equal(real.code, 0, real.out);
      m = await market(addr(id2));
      assert.equal(m.status, "Finalized");
      assert.equal(m.outcome, "No");
      assert.equal(
        await bal(usdc(disputer)),
        bondBefore,
        "bond returned (ruling differs from the proposal)",
      );
      assert.equal(await bal(pdas.feeVault()[0]), feeBefore, "treasury unchanged");
      const ruling = readJson(join(rec, "rulings", `${id2}.json`));
      assert.equal(ruling["kind"], "pow.admin-resolve/1");
      assert.equal(ruling["state"], "landed");
      assert.equal(ruling["market_id"], String(id2));
      return "Finalized NO; bond returned to the disputer; ruling record landed";
    }));

  it("A4 no dispute: the keeper finalizes", () =>
    step("A4", async () => {
      mustHave("A3", rows.get("A3")!.result === "PASS");
      const m0 = await market(addr(id1));
      const md = await market(twinDepth.address);
      const deadline =
        md.status === "Proposed" && md.dispute_deadline > m0.dispute_deadline
          ? md.dispute_deadline
          : m0.dispute_deadline;
      await v.waitForChainTime(deadline + 1n, 300_000);
      const s = await keeperCycle();
      assert.ok(
        resultsFor(s, addr(id1)).some((x) => x.startsWith("finalize")),
        JSON.stringify(s.actions, bigintReplacer),
      );
      const m = await market(addr(id1));
      assert.equal(m.status, "Finalized");
      assert.equal(m.outcome, "No");
      if (md.status === "Proposed")
        assert.ok(
          resultsFor(s, twinDepth.address).some((x) => x.startsWith("finalize")),
          "the depth market was finalized in the same cycle",
        );
      return "Finalized NO";
    }));

  it("A5 redeem: NO holder 1 per share, YES holder 0", () =>
    step("A5", async () => {
      mustHave("A4", rows.get("A4")!.result === "PASS");
      const mk = marketKeys(id1);
      const noBal = await bal(ataOf(buyerNo.publicKey, mk.noMint));
      const yesBal = await bal(ataOf(buyerYes.publicKey, mk.yesMint));
      assert.equal(noBal, bought["no"]);
      assert.equal(yesBal, bought["yes"]);
      assert.equal(
        await redeem(buyerNo, id1, 0n, noBal),
        noBal,
        "NO holder: 1_000_000 base units per share",
      );
      assert.equal(await bal(ataOf(buyerNo.publicKey, mk.noMint)), 0n);
      assert.equal(await redeem(buyerYes, id1, yesBal, 0n), 0n, "YES holder gets nothing");
      assert.equal(await bal(ataOf(buyerYes.publicKey, mk.yesMint)), 0n);
      return `NO holder +${noBal} (1.000000 per share), YES holder +0`;
    }));

  it("B5 depth market finalized; redeem exact balances", () =>
    step("B5", async () => {
      mustHave("B4", rows.get("B4")!.result === "PASS");
      const m = await market(twinDepth.address);
      assert.equal(m.status, "Finalized");
      assert.equal(m.outcome, "No");
      const mk = marketKeys(twinDepth.id);
      const noBal = await bal(ataOf(buyerNo.publicKey, mk.noMint));
      const yesBal = await bal(ataOf(buyerYes.publicKey, mk.yesMint));
      assert.equal(noBal, bought["dno"]);
      assert.equal(yesBal, bought["dyes"]);
      assert.equal(await redeem(buyerNo, twinDepth.id, 0n, noBal), noBal, "NO holder 1:1");
      assert.equal(await redeem(buyerYes, twinDepth.id, yesBal, 0n), 0n, "YES holder 0");
      return `NO holder +${noBal} (1.000000 per share), YES holder +0`;
    }));

  it("A9 leak scan", () =>
    step("A9", () => {
      const text = outputs.join("\n") + keeperLog.lines.join("\n") + allFilesText(work);
      let txs = 0;
      for (const t of proxy.sent) {
        const ixs = decodeTxInstructions(t.tx);
        const ed = ixs.find((i) => i.programId.equals(ED25519_PROGRAM_ID));
        const pow = ixs.find((i) => i.programId.equals(PROGRAM_ID));
        if (!ed || !pow) continue;
        txs++;
        assertNoneIn(text, encodings(pow.data.subarray(8)), "report bytes");
        for (let i = 0; i < ed.data[0]!; i++) {
          const off = ed.data.readUInt16LE(2 + 14 * i);
          assertNoneIn(text, encodings(ed.data.subarray(off, off + 64)), "oracle signature");
        }
      }
      assert.ok(txs >= 2, `expected the proposals to be captured, saw ${txs}`);
      for (const k of allKeys) assertNoneIn(text, secretEncodings(k), "secret key");
      return `clean (${txs} proposals, ${outputs.length} tool runs, ${keeperLog.lines.length} log lines)`;
    }));
});
