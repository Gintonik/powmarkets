// SPEC §7.6 (v0.10): the token-label admin tool. Name, symbol and URI builders, the off-chain JSON,
// the hand-built Metaplex instructions (bytes compared with an independent layout), the label
// instruction (PDAs, account order, writability), and the tool run in-process with a fake chain:
// --json-only needs no key, a dry run sends nothing, the typed yes, the cluster guard first.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createCoder, loadIdl } from "../../../../services/common/src/idl.ts";
import { pdas, testCoder } from "../../../../services/common/test/helpers/program.ts";
import {
  TOKEN_METADATA_PROGRAM_ID,
  buildLabelIxs,
  buildPowusdJson,
  buildSymbol,
  buildTokenJson,
  buildTokenName,
  buildUri,
  closeDate,
  labelTxIxs,
  metadataPda,
  metaplexCreateV3Ix,
  metaplexUpdateV2Ix,
  planMarketLabels,
  retryCommand,
  writeTokenJson,
  feeLines,
  validateUri,
  runTokenLabels,
  type LabelChain,
  type LabelIo,
} from "../../../src/admin/token-labels.ts";
import { marketPda } from "../../../src/admin/shared.ts";
import { PublicKey, SystemProgram } from "../../../src/admin/solana.ts";
import {
  G1,
  IDL_PATH,
  LOCAL_GENESIS,
  LOCAL_RPC,
  PROGRAM_ID,
  chainConfig,
  genesisFetch,
  makeMarket,
  makeRoles,
  writeAdminConfig,
  writeAdminSources,
} from "../../helpers/admin.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const bytes = (s: string): number => Buffer.byteLength(s, "utf8");
const coder = createCoder(loadIdl(IDL_PATH, PROGRAM_ID));

describe("token names (SPEC §7.6 naming convention)", () => {
  it("the spec example", () => {
    assert.equal(buildTokenName("Kurodake", "YES", 200, "Dec 5"), "Kurodake YES · 20cm Dec 5");
    assert.equal(buildTokenName("Kurodake", "NO", 200, "Dec 5"), "Kurodake NO · 20cm Dec 5");
    assert.equal(buildTokenName("Kurodake", "LP", 200, "Dec 5"), "Kurodake LP · 20cm Dec 5");
  });
  it("a threshold that is not a whole number of cm keeps one decimal", () => {
    assert.equal(buildTokenName("Zermatt", "YES", 255, "Jan 12"), "Zermatt YES · 25.5cm Jan 12");
  });
  it("exactly 32 bytes keeps the date; 33 drops it", () => {
    // " YES · 20cm Dec 5" is 18 bytes ("·" is 2), so a 14-byte resort gives exactly 32.
    const r14 = "A".repeat(14);
    const n32 = buildTokenName(r14, "YES", 200, "Dec 5");
    assert.equal(bytes(n32), 32);
    assert.equal(n32, `${r14} YES · 20cm Dec 5`);
    const r15 = "A".repeat(15);
    assert.equal(buildTokenName(r15, "YES", 200, "Dec 5"), `${r15} YES · 20cm`);
  });
  it("exactly 32 bytes without the date keeps the whole resort; 21 bytes is cut to 20", () => {
    // " YES · 20cm" is 12 bytes: a 20-byte resort gives exactly 32 with the date already dropped.
    const r20 = "B".repeat(20);
    assert.equal(buildTokenName(r20, "YES", 200, "Dec 5"), `${r20} YES · 20cm`);
    assert.equal(bytes(buildTokenName(r20, "YES", 200, "Dec 5")), 32);
    assert.equal(buildTokenName("B".repeat(21), "YES", 200, "Dec 5"), `${r20} YES · 20cm`);
  });
  it("a long resort is shortened after the date is dropped", () => {
    assert.equal(
      buildTokenName("Hakuba Happo-one Resort", "YES", 200, "Dec 5"),
      "Hakuba Happo-one Res YES · 20cm",
    );
  });
  it("never cuts inside a multibyte character and never exceeds 32 bytes", () => {
    for (const resort of [
      "Zürs am Arlberg Ünique Pässe",
      "雪山温泉スキー場リゾートホテル",
      "Ä".repeat(30),
    ]) {
      for (const side of ["YES", "NO", "LP"] as const) {
        const name = buildTokenName(resort, side, 200, "Dec 5");
        assert.ok(bytes(name) <= 32, `${name} is ${bytes(name).toString()} bytes`);
        assert.ok(!name.includes("�"));
        assert.ok(name.endsWith(` ${side} · 20cm`) || name.endsWith(` ${side} · 20cm Dec 5`));
        const head = name.slice(0, name.indexOf(` ${side} ·`));
        assert.ok(resort.startsWith(head), `${head} is a prefix of ${resort}`);
      }
    }
  });
  it("a short multibyte resort that fits keeps the date", () => {
    assert.equal(buildTokenName("Zürs", "YES", 200, "Dec 5"), "Zürs YES · 20cm Dec 5");
  });
  it("closeDate is the local calendar date in the time zone", () => {
    // 2026-12-05 23:30 UTC is already Dec 6 in Tokyo and still Dec 5 in Denver
    const t = BigInt(Date.UTC(2026, 11, 5, 23, 30) / 1000);
    assert.equal(closeDate(t, "UTC"), "Dec 5");
    assert.equal(closeDate(t, "Asia/Tokyo"), "Dec 6");
    assert.equal(closeDate(t, "America/Denver"), "Dec 5");
    assert.equal(closeDate(BigInt(Date.UTC(2026, 8, 1, 12) / 1000), "UTC"), "Sep 1");
  });
  it("the label date is the last day of the window: the local date of window_end - 1 s", () => {
    const m = (endUtc: number) => ({
      market_id: 1n,
      resort: "Kurodake",
      threshold_mm: 200,
      window_end: BigInt(endUtc / 1000),
    });
    // a window ending at 00:00 on Dec 7 local shows Dec 6
    const utcMidnight = Date.UTC(2026, 11, 7);
    assert.equal(
      planMarketLabels(coder.programId, m(utcMidnight), "UTC")[0]!.name,
      "Kurodake YES · 20cm Dec 6",
    );
    const zurichMidnight = Date.UTC(2026, 11, 6, 23); // 00:00 Dec 7 CET
    assert.equal(
      planMarketLabels(coder.programId, m(zurichMidnight), "Europe/Zurich")[0]!.name,
      "Kurodake YES · 20cm Dec 6",
    );
    // one second later the window has a Dec 7 day
    assert.equal(
      planMarketLabels(coder.programId, m(utcMidnight + 1000), "UTC")[0]!.name,
      "Kurodake YES · 20cm Dec 7",
    );
    // a window ending at 07:00 local keeps that day
    assert.equal(
      planMarketLabels(coder.programId, m(Date.UTC(2026, 11, 6, 6)), "Europe/Zurich")[0]!.name,
      "Kurodake YES · 20cm Dec 6",
    );
  });
  it("symbols and URIs", () => {
    assert.equal(buildSymbol("YES"), "POW-YES");
    assert.equal(buildSymbol("NO"), "POW-NO");
    assert.equal(buildSymbol("LP"), "POW-LP");
    const mint = pdas.yesMint(pdas.market(7n)[0])[0];
    assert.equal(buildUri(mint), `https://pow.markets/brand/tokens/${mint.toBase58()}.json`);
  });
});

describe("planMarketLabels and the JSON (SPEC §7.6 Off-chain JSON)", () => {
  const market = makeMarket({
    market_id: G1.marketId,
    resort: "Kurodake",
    threshold_mm: 200,
    window_start: G1.windowStart,
    window_end: G1.windowEnd,
  });
  const labels = planMarketLabels(coder.programId, market, "Europe/Zurich");
  it("three labels with the market's own mint PDAs", () => {
    const m = marketPda(coder.programId, G1.marketId);
    assert.deepEqual(
      labels.map((l) => l.side),
      ["YES", "NO", "LP"],
    );
    const seeds = ["yes", "no", "lp"];
    labels.forEach((l, i) => {
      const expect = PublicKey.findProgramAddressSync(
        [Buffer.from(seeds[i] as string), m.toBytes()],
        coder.programId,
      )[0];
      assert.ok(l.mint.equals(expect));
      assert.ok(l.metadata.equals(metadataPda(l.mint)));
      assert.equal(l.uri, `https://pow.markets/brand/tokens/${l.mint.toBase58()}.json`);
    });
    assert.deepEqual(
      labels.map((l) => l.name),
      ["Kurodake YES · 20cm Dec 6", "Kurodake NO · 20cm Dec 6", "Kurodake LP · 20cm Dec 6"],
    );
    assert.deepEqual(
      labels.map((l) => l.symbol),
      ["POW-YES", "POW-NO", "POW-LP"],
    );
  });
  it("the metadata PDA is derived under the Metaplex program", () => {
    const mint = (labels[0] as (typeof labels)[number]).mint;
    const expect = PublicKey.findProgramAddressSync(
      [Buffer.from("metadata"), TOKEN_METADATA_PROGRAM_ID.toBytes(), mint.toBytes()],
      TOKEN_METADATA_PROGRAM_ID,
    )[0];
    assert.ok(metadataPda(mint).equals(expect));
    assert.equal(
      TOKEN_METADATA_PROGRAM_ID.toBase58(),
      "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s",
    );
  });
  it("the JSON has the spec keys, strings only, and the devnet note", () => {
    const yes = buildTokenJson(labels[0]!, market, "Europe/Zurich");
    assert.deepEqual(Object.keys(yes), [
      "name",
      "symbol",
      "description",
      "image",
      "external_url",
      "attributes",
    ]);
    assert.equal(yes.name, labels[0]!.name);
    assert.equal(yes.symbol, "POW-YES");
    assert.equal(yes.image, "https://pow.markets/brand/tokens/yes.png");
    assert.equal(yes.external_url, `https://pow.markets/m/?id=${G1.marketId.toString()}`);
    assert.deepEqual(yes.attributes, [
      { trait_type: "Market id", value: "123" },
      { trait_type: "Resort", value: "Kurodake" },
      { trait_type: "Side", value: "YES" },
    ]);
    assert.ok(
      yes.description.startsWith(
        "YES share in pow.markets market #123: Will Kurodake get at least 20 cm of new snow between 2026-12-03 07:00 and 2026-12-06 07:00 (Europe/Zurich)?",
      ),
    );
    assert.ok(yes.description.includes("Pays 1 powUSD if YES."));
    assert.ok(yes.description.endsWith("Devnet test token, no real value."));
    const no = buildTokenJson(labels[1]!, market, "Europe/Zurich");
    assert.equal(no.image, "https://pow.markets/brand/tokens/no.png");
    assert.ok(no.description.includes("Pays 1 powUSD if NO."));
    const lp = buildTokenJson(labels[2]!, market, "Europe/Zurich");
    assert.equal(lp.image, "https://pow.markets/brand/tokens/lp.png");
    assert.ok(lp.description.endsWith("Devnet test token, no real value."));
    for (const j of [yes, no, lp])
      for (const a of j.attributes ?? []) assert.equal(typeof a.value, "string");
  });
  it("the powUSD JSON has no attributes", () => {
    const j = buildPowusdJson();
    assert.equal(j.name, "powUSD");
    assert.equal(j.symbol, "powUSD");
    assert.equal(j.image, "https://pow.markets/brand/tokens/powusd.png");
    assert.equal(j.external_url, "https://pow.markets/");
    assert.ok(!("attributes" in j));
    assert.ok(j.description.includes("Devnet test token, no real value"));
  });
});

describe("Metaplex instruction bytes (same layout as programs/pow_markets/tests/integration/common.rs)", () => {
  const mint = pdas.yesMint(pdas.market(1n)[0])[0];
  const auth = PublicKey.unique();
  const payer = PublicKey.unique();
  const U = "https://pow.markets/brand/tokens/powusd.json";
  // independent expectation, written out from the Rust helper's layout
  const create =
    "21" +
    "06000000706f7755534406000000706f775553442c00000068747470733a2f2f706f772e6d61726b6574732f6272616e642f746f6b656e732f706f777573642e6a736f6e" +
    "00000000000100";
  const update =
    "0f01" +
    "06000000706f7755534406000000706f775553442c00000068747470733a2f2f706f772e6d61726b6574732f6272616e642f746f6b656e732f706f777573642e6a736f6e" +
    "00000000000000" +
    "0101";
  it("CreateMetadataAccountV3: byte 33, DataV2, is_mutable true, collection_details None", () => {
    const ix = metaplexCreateV3Ix({
      mint,
      mintAuthority: auth,
      payer,
      updateAuthority: auth,
      name: "powUSD",
      symbol: "powUSD",
      uri: U,
    });
    assert.equal(Buffer.from(ix.data).toString("hex"), create.replace(/^21/, "21"));
    assert.ok(ix.programId.equals(TOKEN_METADATA_PROGRAM_ID));
    assert.deepEqual(
      ix.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]),
      [
        [metadataPda(mint).toBase58(), false, true],
        [mint.toBase58(), false, false],
        [auth.toBase58(), true, false],
        [payer.toBase58(), true, true],
        [auth.toBase58(), true, false],
        [SystemProgram.programId.toBase58(), false, false],
      ],
    );
  });
  it("UpdateMetadataAccountV2: byte 15, Some(DataV2), None, None, Some(true)", () => {
    const ix = metaplexUpdateV2Ix({
      mint,
      updateAuthority: auth,
      name: "powUSD",
      symbol: "powUSD",
      uri: U,
    });
    assert.equal(Buffer.from(ix.data).toString("hex"), update);
    assert.deepEqual(
      ix.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]),
      [
        [metadataPda(mint).toBase58(), false, true],
        [auth.toBase58(), true, false],
      ],
    );
  });
  it("refuses text over the Metaplex limits", () => {
    const base = { mint, mintAuthority: auth, payer, updateAuthority: auth, symbol: "x", uri: U };
    assert.throws(() => metaplexCreateV3Ix({ ...base, name: "n".repeat(33) }));
    assert.throws(() => metaplexCreateV3Ix({ ...base, name: "" }));
    assert.throws(() => metaplexCreateV3Ix({ ...base, name: "n", symbol: "s".repeat(11) }));
  });
});

describe("the label instruction", () => {
  const market = makeMarket({
    market_id: 5n,
    resort: "Kurodake",
    threshold_mm: 200,
    window_end: G1.windowEnd,
  });
  const labels = planMarketLabels(coder.programId, market, "Europe/Zurich");
  const admin = PublicKey.unique();
  const ixs = buildLabelIxs(coder, { admin, marketId: 5n, labels });
  it("three instructions, accounts in the SPEC order with the right writability", () => {
    assert.equal(ixs.length, 3);
    const m = marketPda(coder.programId, 5n);
    const config = pdas.config()[0];
    ixs.forEach((ix, i) => {
      const l = labels[i]!;
      assert.ok(ix.programId.equals(coder.programId));
      assert.deepEqual(
        ix.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]),
        [
          [admin.toBase58(), true, true],
          [config.toBase58(), false, false],
          [m.toBase58(), false, false],
          [l.mint.toBase58(), false, false],
          [metadataPda(l.mint).toBase58(), false, true],
          [TOKEN_METADATA_PROGRAM_ID.toBase58(), false, false],
          [SystemProgram.programId.toBase58(), false, false],
        ],
      );
    });
  });
  it("data decodes to the kind, name, symbol and uri", () => {
    ixs.forEach((ix, i) => {
      const d = testCoder.instruction.decode(Buffer.from(ix.data)) as unknown as {
        name: string;
        data: { args: Record<string, unknown> };
      } | null;
      assert.equal(d?.name, "set_market_token_metadata");
      const a = d.data.args;
      assert.deepEqual(Object.keys(a["kind"] as object), [["Yes", "No", "Lp"][i]]);
      assert.equal(a["name"], labels[i]!.name);
      assert.equal(a["symbol"], labels[i]!.symbol);
      assert.equal(a["uri"], labels[i]!.uri);
    });
  });
  it("the whole transaction is a compute limit, the optional priority fee and the three instructions", () => {
    const tx = labelTxIxs(coder, { admin, marketId: 5n, labels, cuPrice: 0 });
    assert.equal(tx.length, 4);
    assert.equal(tx[0]!.programId.toBase58(), "ComputeBudget111111111111111111111111111111");
    assert.equal(tx[0]!.data[0], 2); // SetComputeUnitLimit
    assert.equal(tx[0]!.data.readUInt32LE(1), 400_000);
    assert.equal(labelTxIxs(coder, { admin, marketId: 5n, labels, cuPrice: 1000 }).length, 5);
  });
});

// ---------------------------------------------------------------- the tool, in process

describe("runTokenLabels with a fake chain", () => {
  const roles = makeRoles("token-labels-keys");
  const dir = makeTmpDir("token-labels");
  const files = writeAdminSources(dir);
  const configPath = writeAdminConfig(dir, roles);
  const market = makeMarket({
    market_id: G1.marketId,
    resort: "Kurodake",
    threshold_mm: 200,
    window_start: G1.windowStart,
    window_end: G1.windowEnd,
    source_id: 7,
  });
  const cfg = chainConfig(roles);

  interface Fake {
    chain: LabelChain;
    sends: { n: number; signers: string[]; first: number }[];
    calls: string[];
  }
  function fake(
    opts: {
      lamports?: bigint;
      failSend?: boolean;
      /** Zero-based indexes of the sends that fail. */
      failSendAt?: number[];
      extraMarkets?: bigint[];
      /** Markets served under their PDA, replacing market 123's fields. */
      overrides?: Partial<typeof market>[];
    } = {},
  ): Fake {
    const sends: Fake["sends"] = [];
    const calls: string[] = [];
    const served = new Map<string, typeof market>();
    for (const id of [G1.marketId, ...(opts.extraMarkets ?? [])])
      served.set(marketPda(coder.programId, id).toBase58(), { ...market, market_id: id });
    for (const o of opts.overrides ?? [])
      served.set(marketPda(coder.programId, o.market_id ?? 0n).toBase58(), { ...market, ...o });
    const chain = {
      programExecutable: () => Promise.resolve(true),
      config: () => Promise.resolve(cfg),
      market: (a: PublicKey) => {
        calls.push("market");
        const m = served.get(a.toBase58());
        return Promise.resolve(m === undefined ? null : { ...m });
      },
      lamports: () => Promise.resolve(opts.lamports ?? 5_000_000_000n),
      account: () => Promise.resolve(null),
      send: (ixs: { data: Uint8Array }[], signers: { publicKey: PublicKey }[]) => {
        const idx = sends.length;
        sends.push({
          n: ixs.length,
          signers: signers.map((s) => s.publicKey.toBase58()),
          first: ixs[0]?.data[0] ?? -1,
        });
        if (opts.failSend === true || opts.failSendAt?.includes(idx) === true)
          return Promise.reject(new Error("boom"));
        return Promise.resolve(`SIG${(idx + 1).toString()}`);
      },
    } as unknown as LabelChain;
    return { chain, sends, calls };
  }
  async function run(argv: string[], f: Fake, answers: (string | null)[] = []) {
    const out: string[] = [];
    const err: string[] = [];
    let prompts = 0;
    const events: string[] = [];
    const io: LabelIo = {
      argv,
      env: { RPC_URL: LOCAL_RPC },
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
      prompt: {
        isTTY: true,
        readLine: () => {
          prompts += 1;
          return Promise.resolve(answers.shift() ?? null);
        },
      },
      fetch: genesisFetch(LOCAL_GENESIS, events),
      labelChain: () => f.chain,
      wallNowMs: () => Date.UTC(2026, 11, 1),
    };
    const code = await runTokenLabels(io);
    return { code, out, err, all: [...out, ...err].join("\n"), prompts };
  }
  const base = (out: string, rec: string) => [
    "--config",
    configPath,
    "--idl",
    IDL_PATH,
    "--sources",
    files.sources,
    "--records-dir",
    rec,
    "--out-dir",
    out,
  ];
  const mintsOf = () => planMarketLabels(coder.programId, market, "Europe/Zurich");

  it("--json-only writes the three files, opens no key and sends nothing", async () => {
    const out = join(dir, "json-only");
    const f = fake();
    const r = await run(
      ["market", "--id", "123", "--json-only", ...base(out, join(dir, "rec1"))],
      f,
    );
    assert.equal(r.code, 0, r.all);
    assert.equal(f.sends.length, 0);
    for (const l of mintsOf()) {
      const p = join(out, `${l.mint.toBase58()}.json`);
      assert.ok(existsSync(p), p);
      const j = JSON.parse(readFileSync(p, "utf8")) as { name: string };
      assert.equal(j.name, l.name);
    }
    assert.ok(!existsSync(join(dir, "rec1")));
  });
  it("a dry run prints the texts and sends and writes nothing", async () => {
    const out = join(dir, "dry");
    const f = fake();
    const r = await run(["market", "--id", "123", "--dry-run", ...base(out, join(dir, "rec2"))], f);
    assert.equal(r.code, 0, r.all);
    assert.ok(r.all.includes("Kurodake YES · 20cm Dec 6"));
    assert.ok(r.all.includes("set_market_token_metadata (LP)"));
    assert.equal(f.sends.length, 0);
    assert.ok(!existsSync(out));
  });
  it("a missing market refuses", async () => {
    const r = await run(
      ["market", "--id", "999", "--json-only", ...base(join(dir, "x"), join(dir, "r"))],
      fake(),
    );
    assert.equal(r.code, 2);
    assert.ok(r.err.join("\n").includes("market 999 does not exist"));
  });
  it("a market whose source is not in sources.yaml (no time zone) refuses and writes nothing", async () => {
    const out = join(dir, "nosrc");
    const r = await run(
      ["market", "--id", "123", "--json-only", ...base(out, join(dir, "r2"))],
      fake({ overrides: [{ market_id: G1.marketId, source_id: 4242 }] }),
    );
    assert.equal(r.code, 2);
    assert.ok(r.err.join("\n").includes("source 4242 is not in sources.yaml"));
    assert.ok(!existsSync(out));
  });
  it("an on-chain resort with control, bidi or format characters is refused (exit 2), nothing written", async () => {
    for (const resort of ["Kuro\u001bdake", "Kuro\u202edake", "Kuro\u200bdake"]) {
      const out = join(dir, "badresort");
      const f = fake({ overrides: [{ market_id: G1.marketId, resort }] });
      const r = await run(
        ["market", "--id", "123", "--json-only", ...base(out, join(dir, "rbr"))],
        f,
      );
      assert.equal(r.code, 2, JSON.stringify(resort));
      assert.ok(r.err.join("\n").includes("control, format or direction"));
      assert.ok(!existsSync(out));
      assert.ok(!existsSync(join(dir, "rbr")));
    }
  });
  it("the screen prints the resort JSON-quoted", async () => {
    const r = await run(
      ["market", "--id", "123", "--dry-run", ...base(join(dir, "q"), join(dir, "rq"))],
      fake(),
    );
    assert.ok(r.out.join("\n").includes('market 123 ("Kurodake", status'));
  });
  it("the confirmation screen shows the compute-unit limit, price and maximum priority fee", async () => {
    const r = await run(
      [
        "market",
        "--id",
        "123,124",
        "--dry-run",
        "--cu-price",
        "1000000",
        ...base(join(dir, "fee"), join(dir, "rfee")),
      ],
      fake({ extraMarkets: [124n] }),
    );
    assert.equal(r.code, 0, r.all);
    assert.ok(
      r.out.includes(
        "compute-unit limit: 400000 per transaction; compute-unit price: 1000000 micro-lamports",
      ),
    );
    assert.ok(
      r.all.includes(
        "maximum priority fee: 0.0004 SOL (400000 lamports) per transaction; 0.0008 SOL for 2 transactions",
      ),
    );
  });
  it("the JSON files are written only after the transaction succeeds", async () => {
    const out = join(dir, "after-send");
    const f = fake({ failSend: true });
    const r = await run(
      ["market", "--id", "123", ...base(out, join(dir, "rec-as")), "--admin-key", roles.admin.path],
      f,
      ["yes"],
    );
    assert.equal(r.code, 1);
    assert.ok(!existsSync(out), "no file after a failed send");
    const ok = await run(
      [
        "market",
        "--id",
        "123",
        ...base(out, join(dir, "rec-as2")),
        "--admin-key",
        roles.admin.path,
      ],
      fake(),
      ["yes"],
    );
    assert.equal(ok.code, 0, ok.all);
    assert.ok(existsSync(join(out, `${mintsOf()[0]!.mint.toBase58()}.json`)));
  });
  it("a wrong first word and a missing --id are refused", async () => {
    assert.equal((await run(["bogus"], fake())).code, 2);
    assert.equal((await run(["market", ...base(dir, dir)], fake())).code, 2);
  });
  it("--yes on devnet is refused by the tool itself, before any read", async () => {
    const f = fake();
    const devnetConfig = writeAdminConfig(dir, roles, { cluster: "devnet", name: "devnet2.json" });
    const r = await run(
      [
        "market",
        "--id",
        "123",
        "--yes",
        ...base(join(dir, "yy"), join(dir, "ryy")).map((a) =>
          a === configPath ? devnetConfig : a,
        ),
        "--admin-key",
        roles.admin.path,
      ],
      f,
    );
    assert.equal(r.code, 2);
    assert.ok(r.err.join("\n").includes("--yes is not allowed on devnet"));
    assert.equal(f.calls.length, 0);
    assert.equal(f.sends.length, 0);
  });
  it("a non-devnet RPC genesis is refused before anything is read", async () => {
    const f = fake();
    const out: string[] = [];
    const devnetConfig = writeAdminConfig(dir, roles, { cluster: "devnet", name: "devnet.json" });
    const io: LabelIo = {
      argv: [
        "market",
        "--id",
        "123",
        "--json-only",
        ...base(join(dir, "y"), join(dir, "ry")).map((a) => (a === configPath ? devnetConfig : a)),
      ],
      env: { RPC_URL: LOCAL_RPC },
      stdout: (l) => out.push(l),
      stderr: (l) => out.push(l),
      prompt: { isTTY: true, readLine: () => Promise.resolve(null) },
      fetch: genesisFetch(LOCAL_GENESIS, []),
      labelChain: () => f.chain,
    };
    assert.equal(await runTokenLabels(io), 2);
    assert.equal(f.calls.length, 0);
  });
  it("sends one transaction signed by the admin after the typed yes, and records it", async () => {
    const out = join(dir, "send");
    const rec = join(dir, "rec3");
    const f = fake();
    const r = await run(
      ["market", "--id", "123", ...base(out, rec), "--admin-key", roles.admin.path],
      f,
      ["yes"],
    );
    assert.equal(r.code, 0, r.all);
    assert.equal(r.prompts, 1);
    assert.equal(f.sends.length, 1);
    assert.equal(f.sends[0]!.n, 4);
    assert.deepEqual(f.sends[0]!.signers, [roles.admin.keypair.publicKey.toBase58()]);
    const record = JSON.parse(readFileSync(join(rec, "token-labels", "123.json"), "utf8")) as {
      state: string;
      tx: string;
    };
    assert.equal(record.state, "sent");
    assert.equal(record.tx, "SIG1");
    assert.ok(existsSync(join(out, `${mintsOf()[0]!.mint.toBase58()}.json`)));
  });
  it("anything but yes cancels; nothing is sent or written", async () => {
    const out = join(dir, "cancel");
    const f = fake();
    const r = await run(
      ["market", "--id", "123", ...base(out, join(dir, "rec4")), "--admin-key", roles.admin.path],
      f,
      ["y"],
    );
    assert.equal(r.code, 1);
    assert.equal(f.sends.length, 0);
    assert.ok(!existsSync(out));
  });
  it("a failed send exits 1 and prints the retry command", async () => {
    const f = fake({ failSend: true });
    const r = await run(
      [
        "market",
        "--id",
        "123",
        ...base(join(dir, "fail"), join(dir, "rec5")),
        "--admin-key",
        roles.admin.path,
      ],
      f,
      ["yes"],
    );
    assert.equal(r.code, 1);
    assert.ok(
      r.err.join("\n").includes("oracle/dist/oracle/src/admin/token-labels.js market --id 123"),
    );
  });
  it("the wrong admin key is refused", async () => {
    const f = fake();
    const r = await run(
      [
        "market",
        "--id",
        "123",
        ...base(join(dir, "wk"), join(dir, "rec6")),
        "--admin-key",
        roles.stranger.path,
      ],
      f,
      ["yes"],
    );
    assert.equal(r.code, 2);
    assert.equal(f.sends.length, 0);
  });
  it("too little SOL is refused", async () => {
    const f = fake({ lamports: 1n });
    const r = await run(
      [
        "market",
        "--id",
        "123",
        ...base(join(dir, "lo"), join(dir, "rec7")),
        "--admin-key",
        roles.admin.path,
      ],
      f,
      ["yes"],
    );
    assert.equal(r.code, 2);
    assert.equal(f.sends.length, 0);
  });
  const SPL = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
  /** A fake chain whose powUSD mint is controlled by `authority` and whose label exists or not. */
  function powusdFake(o: { authority?: PublicKey; labelExists?: boolean }): Fake {
    const f = fake();
    const mintData = Buffer.alloc(82);
    mintData.writeUInt32LE(1, 0);
    (o.authority ?? roles.mintAuthority.keypair.publicKey).toBuffer().copy(mintData, 4);
    (f.chain as unknown as { account: (a: PublicKey) => Promise<unknown> }).account = (a) =>
      Promise.resolve(
        a.equals(roles.usdcMint)
          ? { owner: SPL, data: mintData }
          : o.labelExists === true
            ? { owner: TOKEN_METADATA_PROGRAM_ID, data: Buffer.alloc(10) }
            : null,
      );
    return f;
  }
  const powusdArgs = (tag: string, extra: string[]) => [
    "powusd",
    "--config",
    configPath,
    "--idl",
    IDL_PATH,
    "--records-dir",
    join(dir, `rp-${tag}`),
    "--out-dir",
    join(dir, `pu-${tag}`),
    ...extra,
  ];
  const keyFlags = (admin = roles.admin.path, auth = roles.mintAuthority.path) => [
    "--admin-key",
    admin,
    "--mint-authority-key",
    auth,
  ];
  const readRec = (path: string) =>
    JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;

  it("powusd: dry run states create, then update, and signs nothing", async () => {
    const f1 = powusdFake({});
    const r1 = await run(powusdArgs("d1", ["--dry-run"]), f1);
    assert.equal(r1.code, 0, r1.all);
    assert.ok(r1.all.includes("absent: will be created"));
    const f2 = powusdFake({ labelExists: true });
    const r2 = await run(powusdArgs("d2", ["--dry-run"]), f2);
    assert.ok(r2.all.includes("exists: will be updated"));
    assert.equal(f1.sends.length + f2.sends.length, 0);
  });
  it("powusd --json-only writes powusd.json, opens no key, reads no chain and sends nothing", async () => {
    const f = powusdFake({});
    const r = await run(powusdArgs("j", ["--json-only"]), f);
    assert.equal(r.code, 0, r.all);
    assert.equal(f.sends.length, 0);
    assert.equal(readRec(join(dir, "pu-j", "powusd.json"))["name"], "powUSD");
    assert.ok(!existsSync(join(dir, "rp-j")));
    assert.equal((await run(powusdArgs("j2", ["--json-only", "--dry-run"]), f)).code, 2);
  });
  it("powusd create: one transaction signed by the admin and the mint authority, powusd.json, record", async () => {
    const f = powusdFake({});
    const r = await run(powusdArgs("c", keyFlags()), f, ["yes"]);
    assert.equal(r.code, 0, r.all);
    assert.equal(f.sends.length, 1);
    assert.deepEqual(f.sends[0]!.signers, [
      roles.admin.keypair.publicKey.toBase58(),
      roles.mintAuthority.keypair.publicKey.toBase58(),
    ]);
    assert.equal(f.sends[0]!.first, 33, "CreateMetadataAccountV3");
    assert.equal(readRec(join(dir, "pu-c", "powusd.json"))["name"], "powUSD");
    assert.equal(readRec(join(dir, "rp-c", "token-labels", "powusd.json"))["action"], "create");
  });
  it("powusd update path: an existing label is updated with UpdateMetadataAccountV2", async () => {
    const f = powusdFake({ labelExists: true });
    const r = await run(powusdArgs("u", keyFlags()), f, ["yes"]);
    assert.equal(r.code, 0, r.all);
    assert.equal(f.sends.length, 1);
    assert.equal(f.sends[0]!.first, 15, "UpdateMetadataAccountV2");
    assert.equal(readRec(join(dir, "rp-u", "token-labels", "powusd.json"))["action"], "update");
  });
  it("powusd with the wrong mint-authority key is refused and sends nothing", async () => {
    const f = powusdFake({});
    const r = await run(powusdArgs("w", keyFlags(roles.admin.path, roles.stranger.path)), f, [
      "yes",
    ]);
    assert.equal(r.code, 2);
    assert.ok(r.err.join("\n").includes("powusdMintAuthority"));
    assert.equal(f.sends.length, 0);
    assert.ok(!existsSync(join(dir, "pu-w")));
  });
  it("powusd when the on-chain mint authority differs from config is refused before any key", async () => {
    const f = powusdFake({ authority: roles.stranger.keypair.publicKey });
    const r = await run(powusdArgs("m", keyFlags()), f, ["yes"]);
    assert.equal(r.code, 2);
    assert.ok(r.err.join("\n").includes("mint authority of the powUSD mint"));
    assert.equal(f.sends.length, 0);
    assert.equal(r.prompts, 0);
  });
  it("a multi-id run goes on after a failure, reports each id, prints one retry for all failed ids and exits 1", async () => {
    const f = fake({ extraMarkets: [124n, 125n, 126n], failSendAt: [1, 2] });
    const r = await run(
      [
        "market",
        "--id",
        "123,124,125,126",
        ...base(join(dir, "multi"), join(dir, "rec-m")),
        "--admin-key",
        roles.admin.path,
      ],
      f,
      ["yes"],
    );
    assert.equal(r.code, 1);
    assert.equal(f.sends.length, 4, "every market was tried");
    const e = r.err.join("\n");
    assert.ok(e.includes("labels of market 124 failed"));
    assert.ok(e.includes("labels of market 125 failed"));
    assert.ok(e.includes("oracle/dist/oracle/src/admin/token-labels.js market --id 124,125"));
    assert.ok(!e.includes("market 123 failed") && !e.includes("market 126 failed"));
    assert.ok(r.out.join("\n").includes("labels of market 123 sent"));
    assert.ok(r.out.join("\n").includes("labels of market 126 sent"));
    const states: [string, string][] = [
      ["123", "sent"],
      ["124", "failed"],
      ["125", "failed"],
      ["126", "sent"],
    ];
    for (const [id, state] of states)
      assert.equal(readRec(join(dir, "rec-m", "token-labels", `${id}.json`))["state"], state);
  });
});

describe("writeTokenJson folder modes", () => {
  it("a new folder is 0755 and the file 0644; an existing 0700 folder stays 0700", () => {
    const base = makeTmpDir("token-json-modes");
    const fresh = join(base, "new", "tokens");
    const p = writeTokenJson(fresh, "a", buildPowusdJson());
    assert.equal(statSync(fresh).mode & 0o777, 0o755);
    assert.equal(statSync(p).mode & 0o777, 0o644);
    const priv = join(base, "private");
    mkdirSync(priv, { mode: 0o700 });
    chmodSync(priv, 0o700);
    writeTokenJson(priv, "b", buildPowusdJson());
    assert.equal(statSync(priv).mode & 0o777, 0o700);
  });
});

describe("feeLines", () => {
  it("computes the maximum priority fee from the limit and the price", () => {
    const l = feeLines(1_000_000, 2).join("\n");
    assert.ok(l.includes("compute-unit limit: 400000"));
    assert.ok(l.includes("0.0004 SOL (400000 lamports) per transaction"));
    assert.ok(l.includes("0.0008 SOL for 2 transactions"));
    assert.ok(feeLines(0, 1).join("\n").includes("0 SOL (0 lamports)"));
  });
});

describe("retryCommand", () => {
  it("names the devnet wrapper on devnet and the tool itself elsewhere, listing every id", () => {
    assert.equal(
      retryCommand([1n, 2n], "devnet"),
      "scripts/devnet-token-metadata.sh market --id 1,2",
    );
    assert.ok(
      retryCommand([3n], "localnet").startsWith(
        "node oracle/dist/oracle/src/admin/token-labels.js market --id 3",
      ),
    );
  });
});

describe("uri validation (SPEC §7.6 check 2)", () => {
  const P = "https://pow.markets/brand/tokens/";
  it("accepts <mint>.json and powusd.json; refuses everything else", () => {
    validateUri(`${P}powusd.json`);
    validateUri(`${P}GXJMPrqbh9sUAwRL7avUmufecCXppseAQiChcyGckaZn.json`);
    for (const bad of [
      P,
      `${P}a..b.json`,
      `${P}a/b.json`,
      `${P}a b.json`,
      `${P}a?x=1`,
      `${P}é.json`,
      "https://pow.markets.example.com/x.json",
    ])
      assert.throws(() => {
        validateUri(bad);
      }, bad);
  });
  it("the label builder refuses a bad uri before any instruction exists", () => {
    const l = planMarketLabels(coder.programId, makeMarket({ market_id: 5n }), "UTC");
    assert.throws(() =>
      buildLabelIxs(coder, {
        admin: PublicKey.unique(),
        marketId: 5n,
        labels: [{ ...l[0]!, uri: `${P}a..b` }],
      }),
    );
  });
});
