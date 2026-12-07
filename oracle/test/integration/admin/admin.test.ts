// docs/oracle.md §18.7 integration, O20–O22, on a local validator (services harness): a preloaded
// Config (3 throwaway oracle keys, threshold 2, 10 s dispute window), a test powUSD mint without
// freeze authority and a temp sources.yaml + lock with the UTC-midnight manual source 30.
// create-market: guard first (FIFO key never opened), dry run sends nothing, refusals before any
// send, a seed failed by the proxy then resumed, re-run "already done". settle-manual: refusals with
// no signature, NO and early YES land as [ComputeBudget?][ed25519][propose_resolution], evidence and
// records check, re-runs "already settled", then the keeper finalizes. Over the whole run no report
// bytes, signatures or secret keys are printed and no non-RPC fetch is made. Localnet only.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCreateMarket } from "../../../src/admin/create-market.ts";
import { runSettleManual } from "../../../src/admin/settle-manual.ts";
import { buildRulesText } from "../../../src/rules.ts";
import { createCoder, loadIdl } from "../../../../services/common/src/idl.ts";
import type { MarketAccount } from "../../../../services/common/src/types.ts";
import { LAMPORTS_PER_SOL, NO_DATA_TIMEOUT } from "../../../../services/common/test/helpers/env.ts";
import {
  decodeTxInstructions,
  safely,
  send,
  txSigners,
} from "../../../../services/common/test/helpers/misc.ts";
import {
  idlAccounts,
  ixFinalize,
  pdas,
  sha256,
  testCoder,
} from "../../../../services/common/test/helpers/program.ts";
import {
  preflightFailure,
  sendTouches,
  startRpcProxy,
  type RpcProxy,
} from "../../../../services/common/test/helpers/rpc-proxy.ts";
import { genesisOnly, startStubRpc } from "../../../../services/common/test/helpers/rpc-stub.ts";
import {
  nowSeconds,
  startValidator,
  type TestValidator,
} from "../../../../services/common/test/helpers/validator.ts";
import { World, type MarketHandle } from "../../../../services/common/test/fixtures/world.ts";
import { makeKeeper } from "../../../../services/keeper/test/helpers/setup.ts";
import {
  ATA_PROGRAM_ID,
  COMPUTE_BUDGET_PROGRAM_ID,
  ED25519_PROGRAM_ID,
  GENESIS,
  IDL_PATH,
  PROGRAM_ID,
  allFilesText,
  assertNoneIn,
  encodings,
  makeRoles,
  powIxName,
  readJson,
  refusedLine,
  runTool,
  secretEncodings,
  sha256hex,
  spyCryptoSign,
  spyFs,
  TESTBERG_DISPLAY,
  writeAdminConfig,
  writeAdminDisplay,
  writeAdminRegions,
  writeAdminSources,
  writeFileIn,
  type PublicKey,
  type RunResult,
} from "../../helpers/admin.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

type SentTx = RpcProxy["sent"][number];

const DAY = 86_400n;
const THR = 300;
const TZ = "Africa/Abidjan";
const dateOf = (t: bigint) => new Date(Number(t) * 1000).toISOString().slice(0, 10);
const localOf = (t: bigint) => `${dateOf(t)} 00:00`;

describe("admin CLIs on localnet (§18.7)", () => {
  const roles = makeRoles("admin-int-keys");
  const dir = makeTmpDir("admin-int");
  const rec = join(dir, "records");
  const files = writeAdminSources(dir);
  const regions = writeAdminRegions(dir);
  const configPath = writeAdminConfig(dir, roles);
  // §18.4 selection limits (2026-12-02): source 30 has no resort_lat/lon, so its point comes from display.yaml
  const displayPath = writeAdminDisplay(dir, TESTBERG_DISPLAY);
  const coder = createCoder(loadIdl(IDL_PATH, PROGRAM_ID));
  const outputs: RunResult[] = [];
  const nonRpcFetches: string[] = [];
  const allowedPorts = new Set<string>();
  let v: TestValidator;
  let proxy: RpcProxy;
  let world: World;
  let t0: bigint;
  let W: bigint;
  const m: Record<string, MarketHandle> = {};
  let newId: bigint;
  let newWs: bigint;
  let newWe: bigint;
  const realFetch = globalThis.fetch;

  const rulesFor = (id: bigint, ws: bigint, we: bigint, tz = TZ) =>
    buildRulesText({
      marketId: id,
      resort: "Testberg",
      thresholdMm: THR,
      windowStart: ws,
      windowEnd: we,
      tz,
      sourceId: 30,
      sourceName: "Testberg daily snow report",
      sourceUrl: "https://example.org/testberg",
      disputeWindowS: 10n,
      disputeBond: 5_000_000n,
    });

  before(async () => {
    t0 = nowSeconds();
    W = t0 - (t0 % DAY); // last UTC midnight
    world = new World({
      t0,
      admin: roles.admin.keypair.publicKey,
      usdcMint: roles.usdcMint,
      usdcMintAuthority: roles.mintAuthority.keypair.publicKey,
      oracleSigners: roles.oracle.map((o) => o.keypair.publicKey),
      threshold: 2,
      disputeWindow: 10n,
      disputeBond: 5_000_000n,
    });
    world.addSystemAccount(roles.admin.keypair.publicKey, 10 * LAMPORTS_PER_SOL);
    world.addSystemAccount(roles.keeper.keypair.publicKey, 2 * LAMPORTS_PER_SOL);
    world.addUsdcAta(roles.admin.keypair.publicKey, 50_000_000n); // 50 powUSD
    const trading = (ws: bigint, we: bigint, status: "Trading" | "Created" = "Trading", tz = TZ) =>
      world.addMarket({
        status,
        windowStart: ws,
        windowEnd: we,
        thresholdMm: THR,
        sourceId: 30,
        rulesHash: sha256(rulesFor(BigInt(world.markets.length), ws, we, tz)),
      });
    m.no = trading(W - 2n * DAY, W); // id 0
    m.yes = trading(W - DAY, W + DAY); // id 1, early YES
    m.otherTz = trading(W - 2n * DAY, W, "Trading", "Europe/London"); // id 2
    m.created = trading(W - 3n * DAY, W - 2n * DAY, "Created"); // id 3
    m.late = trading(W - 5n * DAY, W - 4n * DAY); // id 4, past window_end + 72 h
    newId = BigInt(world.markets.length); // 5 = Config.next_market_id
    newWs = W + 2n * DAY;
    newWe = W + 4n * DAY;
    v = await startValidator({ accounts: await world.build(), t0, label: "admin-int" });
    proxy = await startRpcProxy(v.rpcPort);
    allowedPorts.add(String(proxy.port));
    globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.hostname !== "127.0.0.1" || !allowedPorts.has(url.port)) {
        nonRpcFetches.push(url.href);
        return Promise.reject(new Error(`test: non-RPC fetch to ${url.href}`));
      }
      return realFetch(input, init);
    };
  });

  after(() =>
    safely(
      () => {
        globalThis.fetch = realFetch;
      },
      () => proxy.close(),
      () => v.stop(),
    ),
  );

  async function market(address: PublicKey): Promise<MarketAccount | null> {
    const info = await v.connection.getAccountInfo(address, "confirmed");
    return info ? coder.decodeMarket(info.data) : null;
  }
  async function run(
    tool: "create" | "settle",
    argv: string[],
    o: { answers?: (string | null)[]; rpcUrl?: string } = {},
  ): Promise<{ r: RunResult; sent: SentTx[] }> {
    const before = proxy.sent.length;
    const r = await runTool(tool === "create" ? runCreateMarket : runSettleManual, argv, {
      real: true,
      rpcUrl: o.rpcUrl ?? proxy.url,
      answers: o.answers ?? ["yes"],
    });
    outputs.push(r);
    return { r, sent: proxy.sent.slice(before) };
  }
  const common = () => [
    "--config",
    configPath,
    "--idl",
    IDL_PATH,
    "--sources",
    files.sources,
    "--records-dir",
    rec,
  ];
  const createArgv = (over: Record<string, string> = {}, extra: string[] = []) => [
    ...common(),
    ...Object.entries({
      "--regions": regions,
      "--display": displayPath,
      // this suite deliberately creates another market on source 30 beside five open ones (same source,
      // same point, > 3 in the area): an owner exception, as the selection limits allow
      "--storm-id": "TESTLAND-20261203-testberg",
      "--owner-exception": "Integration test: repeats source 30 on purpose",
      "--admin-key": roles.admin.path,
      "--source": "30",
      "--resort": "Testberg",
      "--window-start": localOf(newWs),
      "--window-end": localOf(newWe),
      "--threshold-mm": String(THR),
      "--market-id": "next",
      "--opening-p-bps": "5000",
      "--low-confidence": "false",
      "--seed": "10000000",
      ...over,
    }).flat(),
    ...extra,
  ];
  const evidence = () => [
    writeFileIn(
      join(dir, "saved"),
      `page-${Date.now()}-${Math.random()}.html`,
      `<p>${Math.random()}</p>`,
    ),
  ];
  const settleArgv = (
    h: MarketHandle,
    days: string[],
    over: { keys?: string[]; feePayer?: string; config?: string } = {},
    extra: string[] = [],
  ) => [
    ...common().map((x) => (x === configPath && over.config ? over.config : x)),
    "--market",
    h.address.toBase58(),
    ...days.flatMap((d) => ["--day", d]),
    ...evidence().flatMap((p) => ["--evidence", p]),
    ...(over.keys ?? [roles.oracle[0]!.path, roles.oracle[1]!.path]).flatMap((k) => [
      "--oracle-key",
      k,
    ]),
    "--fee-payer",
    over.feePayer ?? roles.keeper.path,
    ...extra,
  ];
  const names = (tx: SentTx) =>
    decodeTxInstructions(tx.tx)
      .filter((i) => i.programId.equals(PROGRAM_ID))
      .map((i) => powIxName(i.data));
  const programs = (tx: SentTx) => decodeTxInstructions(tx.tx).map((i) => i.programId.toBase58());

  // -------------------------------------------------------------- cluster guard

  it("cluster guard: a stub RPC with the mainnet genesis → exit 2, the FIFO key is never opened", async () => {
    const stub = await startStubRpc(genesisOnly(GENESIS.mainnetBeta));
    allowedPorts.add(String(stub.port));
    const fifo = join(dir, "admin-fifo.json");
    assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
    const spy = spyFs();
    let res;
    try {
      res = await run("create", createArgv({ "--admin-key": fifo }), { rpcUrl: stub.url });
    } finally {
      spy.restore();
      await stub.close();
    }
    assert.equal(res.r.code, 2, res.r.all);
    assert.ok(refusedLine(res.r).includes("cluster"));
    assert.ok(!spy.touched.includes(fifo), "the key path was opened");
    assert.deepEqual(
      stub.calls.map((c) => c.method),
      ["getGenesisHash"],
    );
  });

  // -------------------------------------------------------------- create-market

  it("create --dry-run: exit 0, no transaction, nothing written", async () => {
    const { r, sent } = await run("create", createArgv({}, ["--dry-run"]), { answers: [] });
    assert.equal(r.code, 0, r.all);
    assert.equal(sent.length, 0);
    assert.equal(proxy.countCalls("sendTransaction"), 0);
    assert.equal(existsSync(rec), false);
    assert.ok(r.all.includes(rulesFor(newId, newWs, newWe).trimEnd()), "the rules text is printed");
  });

  it("create refusals before any send: wrong admin key, wrong market id, too little powUSD, paused", async () => {
    for (const [what, argv] of [
      ["wrong admin key", createArgv({ "--admin-key": roles.stranger.path })],
      ["wrong market id", createArgv({ "--market-id": String(newId + 4n) })],
      ["too little powUSD", createArgv({ "--seed": "60000000" })],
    ] as const) {
      const { r, sent } = await run("create", argv);
      assert.equal(r.code, 2, `${what}: ${r.all}`);
      refusedLine(r);
      assert.equal(sent.length, 0, what);
    }
    const setPaused = (paused: boolean) => {
      const ix = ixFinalize(m.no!.address);
      const accounts = idlAccounts("set_paused");
      ix.keys = [
        {
          pubkey: roles.admin.keypair.publicKey,
          isSigner: true,
          isWritable: accounts[0]?.writable ?? false,
        },
        { pubkey: pdas.config()[0], isSigner: false, isWritable: true },
      ];
      ix.data = Buffer.from(testCoder.instruction.encode("set_paused", { paused }));
      return send(v.connection, [ix], [roles.admin.keypair]);
    };
    await setPaused(true);
    try {
      const { r, sent } = await run("create", createArgv());
      assert.equal(r.code, 2, r.all);
      assert.equal(sent.length, 0);
    } finally {
      await setPaused(false);
    }
  });

  it("create with the seed send failed by the proxy: exit 1; the re-run sends the seed only", async () => {
    const lpLocked = pdas.lpLocked(pdas.market(newId)[0])[0].toBase58();
    const off = proxy.on("sendTransaction", (req) =>
      sendTouches(req, lpLocked) ? preflightFailure() : { action: "forward" },
    );
    let first;
    try {
      first = await run("create", createArgv());
    } finally {
      off();
    }
    assert.equal(first.r.code, 1, first.r.all);
    const created = await market(pdas.market(newId)[0]);
    assert.equal(created?.status, "Created");
    assert.equal(readJson(join(rec, "markets", `${newId}.json`))["state"], "created");

    const second = await run("create", createArgv());
    assert.equal(second.r.code, 0, second.r.all);
    assert.equal(second.sent.length, 1, "one transaction on resume");
    assert.ok(names(second.sent[0]!).includes("seed_liquidity"));
    assert.ok(!names(second.sent[0]!).includes("create_market"));
    const mk = await market(pdas.market(newId)[0]);
    assert.equal(mk?.status, "Trading");
    const text = rulesFor(newId, newWs, newWe);
    assert.ok(first.r.all.includes(text.trimEnd()), "the rules text was printed");
    assert.equal(
      Buffer.from(mk.rules_hash).toString("hex"),
      sha256hex(text),
      "rules_hash = SHA-256 of the printed text",
    );
    assert.equal(mk.window_start, newWs);
    assert.equal(mk.window_end, newWe);
    assert.equal(mk.threshold_mm, THR);
    assert.equal(mk.source_id, 30);
    assert.equal(mk.resort, "Testberg");
    assert.equal(mk.opening_p_bps, 5_000);
    const record = readJson(join(rec, "markets", `${newId}.json`));
    assert.equal(record["state"], "seeded");
    assert.equal(record["rules_text"], text);
    assert.equal(record["rules_hash"], sha256hex(text));
    for (const tx of [...first.sent, ...second.sent]) {
      assert.deepEqual(
        txSigners(tx.tx).map((k) => k.toBase58()),
        [roles.admin.keypair.publicKey.toBase58()],
      );
      for (const p of programs(tx))
        assert.ok(
          [PROGRAM_ID, ATA_PROGRAM_ID, COMPUTE_BUDGET_PROGRAM_ID].some((x) => x.toBase58() === p),
          `program ${p}`,
        );
    }
  });

  it("create re-run after seeding: exit 2 already done, no transaction", async () => {
    const { r, sent } = await run("create", createArgv());
    assert.equal(r.code, 2);
    assert.ok(refusedLine(r).startsWith("refused: already done (market "), refusedLine(r));
    assert.equal(sent.length, 0);
  });

  // -------------------------------------------------------------- settle-manual refusals

  it("settle refusals with no signature made and no transaction", async () => {
    const k4Config = writeAdminConfig(dir, roles, {
      name: "with-stranger.json",
      oracleSigners: [
        roles.oracle[0]!.keypair.publicKey,
        roles.oracle[1]!.keypair.publicKey,
        roles.stranger.keypair.publicKey,
      ],
    });
    const noDays = [`${dateOf(W - 2n * DAY)}=10mm`, `${dateOf(W - DAY)}=20mm`];
    const cases: [string, string[]][] = [
      [
        "key not in Config",
        settleArgv(m.no!, noDays, {
          keys: [roles.oracle[0]!.path, roles.stranger.path],
          config: k4Config,
        }),
      ],
      [
        "same key twice",
        settleArgv(m.no!, noDays, { keys: [roles.oracle[0]!.path, roles.oracle[0]!.path] }),
      ],
      [
        "fee payer is an oracle key",
        settleArgv(m.no!, noDays, { feePayer: roles.oracle[2]!.path }),
      ],
      ["market of another time zone", settleArgv(m.otherTz!, noDays)],
      ["Created", settleArgv(m.created!, [`${dateOf(W - 3n * DAY)}=1mm`])],
      ["past 72 h", settleArgv(m.late!, [`${dateOf(W - 5n * DAY)}=1mm`])],
    ];
    for (const [what, argv] of cases) {
      const signs = spyCryptoSign();
      let res;
      try {
        res = await run("settle", argv);
      } finally {
        signs.restore();
      }
      assert.equal(res.r.code, 2, `${what}: ${res.r.all}`);
      refusedLine(res.r);
      assert.equal(signs.count(), 0, `${what}: a signature was made`);
      assert.equal(res.sent.length, 0, what);
    }
    assert.ok(
      W - 4n * DAY + NO_DATA_TIMEOUT <= (await v.chainNow()),
      "fixture: m.late is past 72 h",
    );
  });

  // -------------------------------------------------------------- settle-manual lands

  const landed: SentTx[] = [];

  it("NO lands as exactly [ed25519][propose_resolution]; chain fields, evidence and record agree", async () => {
    const d1 = dateOf(W - 2n * DAY);
    const d2 = dateOf(W - DAY);
    const { r, sent } = await run("settle", settleArgv(m.no!, [`${d1}=10mm`, `${d2}=20mm`]));
    assert.equal(r.code, 0, r.all);
    assert.equal(sent.length, 1);
    landed.push(sent[0]!);
    assert.deepEqual(programs(sent[0]!), [ED25519_PROGRAM_ID.toBase58(), PROGRAM_ID.toBase58()]);
    assert.deepEqual(names(sent[0]!), ["propose_resolution"]);
    assert.deepEqual(
      txSigners(sent[0]!.tx).map((k) => k.toBase58()),
      [roles.keeper.keypair.publicKey.toBase58()],
    );
    const series = `POWOBS/1\nsource_id=30\nrules_hash=${Buffer.from(m.no!.fields.rulesHash).toString("hex")}\n${d1},10\n${d2},20\n`;
    const raw = sha256hex(series);
    const mk = await market(m.no!.address);
    assert.equal(mk?.status, "Proposed");
    assert.equal(mk.report_outcome, "No");
    assert.equal(mk.report_value_mm, 30);
    assert.equal(mk.report_observed_until, W);
    assert.equal(Buffer.from(mk.report_raw_data_hash).toString("hex"), raw);
    const record = readJson(join(rec, "settlements", "0.json"));
    assert.equal(record["state"], "landed");
    assert.equal(record["raw_data_hash"], raw);
    assert.equal(record["dispute_deadline"], String(mk.dispute_deadline));
    assert.equal(record["nonce"], String(mk.last_report_nonce));
    assert.ok(r.all.includes(sent[0]!.signature), "transaction signature printed");
    const ev = join(rec, "evidence", raw);
    assert.equal(sha256hex(readFileSync(join(ev, "series.txt"))), raw);
    assert.equal(
      sha256hex(readFileSync(join(ev, "rules.txt"))),
      Buffer.from(m.no!.fields.rulesHash).toString("hex"),
    );
    for (const e of record["evidence"] as { sha256: string; bytes: number }[]) {
      const copy = readFileSync(join(ev, "files", e.sha256));
      assert.equal(sha256hex(copy), e.sha256);
      assert.equal(copy.length, e.bytes);
    }
  });

  it("early YES with --cu-price 5 lands as [ComputeBudget][ed25519][propose_resolution]", async () => {
    const d1 = dateOf(W - DAY);
    const { r, sent } = await run(
      "settle",
      settleArgv(m.yes!, [`${d1}=300mm`], {}, ["--cu-price", "5"]),
    );
    assert.equal(r.code, 0, r.all);
    assert.equal(sent.length, 1);
    landed.push(sent[0]!);
    const ixs = decodeTxInstructions(sent[0]!.tx);
    assert.deepEqual(
      ixs.map((i) => i.programId.toBase58()),
      [COMPUTE_BUDGET_PROGRAM_ID.toBase58(), ED25519_PROGRAM_ID.toBase58(), PROGRAM_ID.toBase58()],
    );
    assert.equal(ixs[0]!.data[0], 3);
    assert.equal(ixs[0]!.data.readBigUInt64LE(1), 5n);
    const mk = await market(m.yes!.address);
    assert.equal(mk?.status, "Proposed");
    assert.equal(mk.report_outcome, "Yes");
    assert.equal(mk.report_value_mm, 300);
    assert.equal(mk.report_observed_until, W);
  });

  it("settle re-run: exit 2 already settled; a pending record becomes landed; no transaction", async () => {
    const d1 = dateOf(W - 2n * DAY);
    const d2 = dateOf(W - DAY);
    const again = await run("settle", settleArgv(m.no!, [`${d1}=10mm`, `${d2}=20mm`]));
    assert.equal(again.r.code, 2);
    assert.ok(refusedLine(again.r).startsWith("refused: already settled"));
    assert.equal(again.sent.length, 0);
    const p = join(rec, "settlements", "0.json");
    writeFileSync(
      p,
      JSON.stringify(
        { ...readJson(p), state: "pending", tx: null, dispute_deadline: null },
        null,
        2,
      ),
    );
    const third = await run("settle", settleArgv(m.no!, [`${d1}=10mm`, `${d2}=20mm`]));
    assert.equal(third.r.code, 2);
    assert.equal(third.sent.length, 0);
    const after = readJson(p);
    assert.equal(after["state"], "landed");
    assert.equal(
      after["dispute_deadline"],
      String((await market(m.no!.address))!.dispute_deadline),
    );
  });

  it("the keeper finalizes both after the dispute window with the proposed outcomes", async () => {
    const deadline = [(await market(m.no!.address))!, (await market(m.yes!.address))!]
      .map((x) => x.dispute_deadline)
      .reduce((a, b) => (a > b ? a : b));
    await v.waitForChainTime(deadline + 1n);
    const k = makeKeeper({
      rpcUrl: proxy.url,
      configPath,
      payer: roles.keeper.keypair,
      dbPath: join(dir, "keeper.sqlite"),
    });
    try {
      await k.runCycle();
    } finally {
      k.close();
    }
    const no = await market(m.no!.address);
    const yes = await market(m.yes!.address);
    assert.equal(no?.status, "Finalized");
    assert.equal(no.outcome, "No");
    assert.equal(yes?.status, "Finalized");
    assert.equal(yes.outcome, "Yes");
  });

  it("over the whole run: no report bytes, signatures or secret keys printed; no non-RPC fetch", () => {
    const text = outputs.map((o) => o.all).join("\n") + allFilesText(rec);
    for (const tx of landed) {
      const ed = decodeTxInstructions(tx.tx).find((i) => i.programId.equals(ED25519_PROGRAM_ID))!;
      const pow = decodeTxInstructions(tx.tx).find((i) => i.programId.equals(PROGRAM_ID))!;
      assertNoneIn(text, encodings(pow.data.subarray(8)), "report bytes");
      const n = ed.data[0]!;
      for (let i = 0; i < n; i++) {
        const off = ed.data.readUInt16LE(2 + 14 * i);
        assertNoneIn(text, encodings(ed.data.subarray(off, off + 64)), "oracle signature");
      }
    }
    for (const k of [...roles.oracle, roles.keeper, roles.admin, roles.stranger])
      assertNoneIn(text, secretEncodings(k.keypair), "secret key");
    assert.deepEqual(nonRpcFetches, []);
  });
});
