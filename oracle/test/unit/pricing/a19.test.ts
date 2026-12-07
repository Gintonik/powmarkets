// docs/pricing.md A19: `learn` reads the settled result from the Market account on chain, for every market,
// through an injected reader on ToolIo; a settle-manual record, when there is one, is a cross-check.
// Written from the spec only. The records are made by the tool's own `price` and `attach` (offline, synthetic
// bodies, as learn.test.ts); the Market accounts are encoded with the REAL IDL encoder
// (services/common/test/fixtures/builder.ts `encodeMarket`, Anchor BorshCoder over target/idl/pow_markets.json)
// and checked to decode with `createCoder(loadIdl(idl, programId)).decodeMarket` (helper self-check).
//
// THE CONTRACT (A19.1, A19.4; see oracle/test/helpers/pricing-chain.ts):
//   learn  --records <dir> --history <path> --table <path>... --out-dir <dir> --config <admin config>
//          --idl <idl> [--sources <path>] [--dry-run]          (--config and --idl required, single)
//   ToolIo gains two optional members, injected by tests; when absent (the CLI) learn builds them from RPC_URL:
//     assertCluster?: (configCluster: string) => Promise<void>
//         production: assertAllowedCluster({ rpcUrl: process.env.RPC_URL, configCluster }); rejects to refuse.
//         learn calls it once, with config.cluster, before the first readMarkets.
//     readMarkets?: (addresses: string[]) => Promise<({ owner: string; data: Uint8Array } | null)[]>
//         addresses and owner are base58; the result is index-aligned with `addresses`; null = no account.
//         production: Connection.getMultipleAccountsInfo (<= 100 per call) at "finalized".
//   A rejection of either hook refuses the run: exit 2, a `refused:` line, nothing written.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";
import {
  H,
  S1,
  TOOL_DIR,
  alyeska,
  assertRefused,
  defaultDet,
  fakeNet,
  filesUnder,
  history,
  instantMs,
  jsonText,
  localText,
  makeEnv,
  marketRecord,
  norm,
  priceArgv,
  pricingName,
  refFit,
  row,
  runCli,
  ymd,
  type Env,
  type History,
  type HistoryRow,
  type RunResult,
} from "../../helpers/pricing.ts";
import {
  CHAIN_FLAGS,
  CHAIN_RAW,
  CHAIN_RULES as RULES,
  DEVNET_CONFIG,
  DISPUTER,
  FakeChain,
  IDL_PATH,
  MARKET_ACCOUNT_LEN,
  PROGRAM_ID,
  PublicKey,
  TOKEN_PROGRAM_ID,
  accountDiscriminator,
  agreeing,
  chainFields,
  chainRecord,
  disputed,
  pdaOf,
  putMarket,
  runWithChain as runChain,
  sec,
  type ChainAccount,
  type MarketFields,
} from "../../helpers/pricing-chain.ts";
import { createCoder, loadIdl } from "../../../../services/common/src/idl.ts";
import { RefusalError } from "../../../../services/common/src/refusal.ts";
import { encodeMarket } from "../../../../services/common/test/fixtures/builder.ts";

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const TZ = "America/Anchorage";
const DAY = 86_400_000;
const DAY_S = 86_400n;
const VOID_REASON = "void (resolves 50/50: each YES and NO share pays 50¢)";
const NOT_OURS = "not this program's market account";
const DIFFERS = "the chain market differs from the record: ";
const REC_DIFFERS = "the settlement record differs from the chain: ";
const OUTSIDE = "observed_until outside the window";
const runWithChain = (argv: string[], chain: FakeChain): Promise<RunResult> =>
  runChain(argv, chain, NOW);
type ChainRun = RunResult;

interface Built {
  id: number;
  k: number;
  ws: number;
  we: number;
  /** the record's `market` address */
  address: string;
  record: Record<string, unknown>;
  recordPath: string;
  pricingPath: string;
  /** the fields encoded on chain (null: no account) */
  fields: MarketFields | null;
}

// ---------------------------------------------------------------- records (tool's own price + attach)

interface Market {
  id: number;
  /** window start = 2026-11-03 08:00 AKST + k days (3-day windows, distinct per market) */
  k: number;
  /** chain field overrides; null = no account at the record's address */
  chain?: ((b: Built) => Partial<MarketFields>) | null;
  /** raw account override (owner and/or data) */
  account?: (b: Built, bytes: Uint8Array) => ChainAccount;
  /** top-level overrides of the market record, written before attach */
  record?: (id: number) => Record<string, unknown>;
  /** settle-manual record; absent = none (an automatic settlement leaves none) */
  settle?: (b: Built, f: MarketFields) => Record<string, unknown>;
  /** no attach (no `pricing` block) */
  noBlock?: boolean;
  /** edits the record file after attach (before the chain account is placed) */
  edit?: (b: Built) => void;
}
const wsOf = (k: number): number => instantMs(`${ymd(Date.UTC(2026, 10, 3) + k * DAY)} 08:00`, TZ);
const startOf = (k: number): string => localText(wsOf(k), TZ).slice(0, 10);

interface Setup {
  e: Env;
  h: History;
  chain: FakeChain;
  built: Map<number, Built>;
}
async function setup(h: History, markets: Market[]): Promise<Setup> {
  const e = makeEnv(h);
  mkdirSync(join(e.records, "markets"), { recursive: true });
  mkdirSync(join(e.records, "settlements"), { recursive: true });
  const chain = new FakeChain();
  const built = new Map<number, Built>();
  for (const m of markets) {
    const ws = wsOf(m.k);
    const we = ws + 3 * DAY;
    const now = ws - 26 * H - 15 * 60_000;
    const sc = alyeska({
      wsLocal: localText(ws, TZ),
      weLocal: localText(we, TZ),
      nowMs: now,
      det: defaultDet(),
    });
    const pr = await runCli(priceArgv(e, sc), { net: fakeNet(sc), nowMs: now });
    assert.ok(pr.code === 0 || pr.code === 3, `helper: price ${m.id.toString()}:\n${pr.all}`);
    const pricingPath = join(
      e.records,
      "pricing",
      pricingName(410, ws, we, Math.floor(now / 1000) * 1000),
    );
    assert.ok(existsSync(pricingPath), pricingPath);
    const record: Record<string, unknown> = {
      ...chainRecord(
        marketRecord({
          id: m.id,
          ws,
          we,
          wsLocal: localText(ws, TZ),
          weLocal: localText(we, TZ),
          writtenAt: `${new Date(now + 600_000).toISOString().slice(0, 19)}.000Z`,
          rulesHash: RULES,
        }),
      ),
      ...(m.record?.(m.id) ?? {}),
    };
    const recordPath = join(e.records, "markets", `${m.id.toString()}.json`);
    writeFileSync(recordPath, jsonText(record));
    if (m.noBlock !== true) {
      const ar = await runCli(
        [
          "attach",
          "--market",
          String(m.id),
          "--pricing",
          pricingPath,
          "--records",
          e.records,
          "--table",
          e.table,
          "--sources",
          e.sources,
        ],
        { nowMs: now + 700_000 },
      );
      assert.equal(ar.code, 0, `helper: attach ${m.id.toString()}:\n${ar.all}`);
    }
    const address = record["market"] as string;
    const b: Built = {
      id: m.id,
      k: m.k,
      ws,
      we,
      address,
      record: JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown>,
      recordPath,
      pricingPath,
      fields: null,
    };
    if (m.edit !== undefined) {
      m.edit(b);
      b.record = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown>;
    }
    if (m.chain !== null) {
      const f = chainFields(b, m.chain?.(b) ?? {});
      b.fields = f;
      const bytes = await putMarket(chain, address, f);
      if (m.account !== undefined) chain.accounts.set(address, m.account(b, bytes));
      if (m.settle !== undefined)
        writeFileSync(
          join(e.records, "settlements", `${m.id.toString()}.json`),
          jsonText(m.settle(b, f)),
        );
    }
    built.set(m.id, b);
  }
  return { e, h, chain, built };
}

const outDir = (s: Setup, name: string): string => {
  const d = join(s.e.dir, name);
  mkdirSync(d);
  return d;
};
const learnArgv = (s: Setup, out: string, extra: string[] = []): string[] => [
  "learn",
  "--records",
  s.e.records,
  "--history",
  s.e.history,
  "--table",
  s.e.table,
  "--sources",
  s.e.sources,
  "--out-dir",
  out,
  ...CHAIN_FLAGS,
  ...extra,
];

/** 20 `Bulk` rows and one `Coast` row for S1 (all x = 0); no market rows. */
function baseHistory(): History {
  const rows: HistoryRow[] = [];
  for (let d = 1; d <= 20; d++)
    rows.push(
      row({
        key: "nrcs-snotel:518:CA:SNTL",
        region: "Bulk",
        start: `2024-01-${String(d).padStart(2, "0")}`,
        n_days: 3,
      }),
    );
  rows.push(row({ key: S1, region: "Coast", start: "2024-02-01", n_days: 3 }));
  return history(rows);
}
/** The market row learn builds: F 225.0 and band mild for the default forecast (as learn.test.ts). */
const mrow = (id: number, k: number, obs: number, partial: boolean): HistoryRow =>
  row({
    origin: `market:${id.toString()}`,
    key: S1,
    region: "Coast",
    start: startOf(k),
    n_days: 3,
    band: "mild",
    fc_mean_mm: 225,
    obs_mm: obs,
    partial,
  });

// ---------------------------------------------------------------- the main scenario

const plus = (b: { ws: number }, s: bigint): bigint => sec(b.ws) + s;
const yes = (value: number, until: (b: Built) => bigint) => (b: Built) => ({
  outcome: "Yes" as const,
  reportOutcome: "Yes" as const,
  reportValueMm: value,
  reportObservedUntil: until(b),
});
const atEnd = (b: Built): bigint => sec(b.we);

/** Learned: id → [obs, partial, counted]. */
const LEARNED: Record<number, [number, boolean, "auto" | "hand"]> = {
  1901: [120, false, "auto"],
  1902: [250, true, "auto"],
  1903: [300, false, "auto"],
  1904: [150, false, "hand"],
  1906: [0, false, "auto"],
  1907: [4000, false, "auto"],
  1908: [200, true, "auto"],
};
/** Skipped: id → the reason (a fragment of the printed line), or a RegExp where the spec names none. */
const SKIPPED: Record<number, string | RegExp> = {
  1920: VOID_REASON,
  1921: VOID_REASON,
  1922: "overturned by ruling",
  1923: "disputed; value not ruled on",
  1924: "not finalized",
  1925: NOT_OURS,
  1926: NOT_OURS,
  1927: `${DIFFERS}rules_hash`,
  1928: `${DIFFERS}market_id`,
  1929: `${DIFFERS}threshold_mm`,
  1930: `${DIFFERS}window_start`,
  1931: `${DIFFERS}window_end`,
  1932: `${DIFFERS}source_id`,
  1933: /value/i,
  1934: /value/i,
  1935: /value/i,
  1936: OUTSIDE,
  1937: OUTSIDE,
  1938: OUTSIDE,
  1939: "market record is for another cluster",
  1940: "no market account on chain",
  1941: `${REC_DIFFERS}value_mm`,
  1942: `${REC_DIFFERS}raw_data_hash`,
  1943: `${REC_DIFFERS}state`,
  1944: NOT_OURS,
  1945: "not finalized",
  1946: "disputed; value not ruled on",
  1947: `${REC_DIFFERS}outcome`,
  // review 2026-12-03: a disputed market is never learned, whatever records exist
  1905: "disputed; value not ruled on",
  1948: "disputed; value not ruled on",
  1949: `${REC_DIFFERS}kind`,
  1951: `${REC_DIFFERS}market_id`,
  1952: `${REC_DIFFERS}observed_until`,
  1961: /./, // the record's market_id differs from its file id (reason not named by the spec)
};
/** A file id over 2^64 - 1 (A19.1): skipped unread, never a crash. */
const BIG_ID = "18446744073709551616";

const MARKETS: Market[] = [
  // ---- learned
  { id: 1901, k: 0 }, // auto NO 120 over the whole window
  { id: 1902, k: 1, chain: yes(250, (b) => plus(b, 2n * DAY_S)) }, // early YES: partial
  { id: 1903, k: 2, chain: yes(300, atEnd) }, // YES reached on the last day: the full total
  {
    id: 1904,
    k: 3,
    chain: () => ({ reportValueMm: 150 }),
    settle: (b, f) => agreeing(b.record, f), // undisputed, agreeing record: hand
  },
  {
    id: 1905,
    k: 4,
    chain: (b) => ({ ...yes(260, atEnd)(b), ...disputed(b) }), // upheld dispute ...
    settle: (b, f) => agreeing(b.record, f), // ... with an agreeing record: still skipped (A19.2)
  },
  { id: 1906, k: 5, chain: () => ({ reportValueMm: 0 }) }, // boundary: NO of 0 mm
  { id: 1907, k: 6, chain: yes(4000, atEnd) }, // boundary: 4000 mm (the history bound)
  { id: 1908, k: 7, chain: yes(200, (b) => plus(b, 1n)) }, // value = threshold; observed 1 s into the window
  // ---- skipped
  {
    id: 1920, // no-data void: void_market, no report
    k: 10,
    chain: () => ({
      outcome: "Void",
      reportOutcome: null,
      reportValueMm: 0,
      reportObservedUntil: 0n,
      proposedAt: 0n,
      disputeDeadline: 0n,
      lastReportNonce: 0n,
    }),
  },
  {
    id: 1921, // stale-dispute void: report fields, disputer and disputed_at stay
    k: 11,
    chain: (b) => ({ ...yes(250, atEnd)(b), ...disputed(b), outcome: "Void" }),
  },
  {
    id: 1922, // a proposed YES overturned to NO by the admin's ruling
    k: 12,
    chain: (b) => ({ ...yes(250, atEnd)(b), ...disputed(b), outcome: "No" }),
  },
  { id: 1923, k: 13, chain: (b) => ({ ...yes(260, atEnd)(b), ...disputed(b) }) }, // upheld, no record
  {
    id: 1924, // proposed, not yet finalized
    k: 14,
    chain: (b) => ({ ...yes(250, atEnd)(b), status: "Proposed", outcome: null }),
  },
  {
    id: 1925,
    k: 15,
    account: (_b, data) => ({ owner: TOKEN_PROGRAM_ID.toBase58(), data }),
  },
  {
    id: 1926, // the record's address is another market's PDA; the account there says market 1926
    k: 16,
    record: (id) => ({ market: pdaOf(id + 100_000) }),
  },
  { id: 1927, k: 17, chain: () => ({ rulesHash: Buffer.from("ef".repeat(32), "hex") }) },
  { id: 1928, k: 18, chain: (b) => ({ marketId: BigInt(b.id + 1) }) },
  { id: 1929, k: 19, chain: () => ({ thresholdMm: 250 }) },
  { id: 1930, k: 20, chain: (b) => ({ windowStart: sec(b.ws) - 1n }) },
  {
    id: 1931,
    k: 21,
    chain: (b) => ({ windowEnd: sec(b.we) + 1n, reportObservedUntil: sec(b.we) }),
  },
  { id: 1932, k: 22, chain: () => ({ sourceId: 411 }) },
  { id: 1933, k: 23, chain: yes(150, atEnd) }, // YES below the threshold
  { id: 1934, k: 24, chain: () => ({ reportValueMm: 200 }) }, // NO at the threshold
  { id: 1935, k: 25, chain: yes(4001, atEnd) }, // over the 0..4000 bound
  { id: 1936, k: 26, chain: yes(250, (b) => sec(b.we) + 1n) }, // YES observed after the window end
  { id: 1937, k: 27, chain: (b) => ({ reportObservedUntil: sec(b.we) - 1n }) }, // NO observed early
  { id: 1938, k: 28, chain: yes(250, (b) => sec(b.ws)) }, // YES observed_until = window_start
  { id: 1939, k: 29, record: () => ({ cluster: "localnet" }) },
  { id: 1940, k: 30, chain: null }, // no account at the address
  { id: 1941, k: 31, settle: (b, f) => agreeing(b.record, f, { value_mm: 121 }) },
  { id: 1942, k: 32, settle: (b, f) => agreeing(b.record, f, { raw_data_hash: "22".repeat(32) }) },
  { id: 1943, k: 33, settle: (b, f) => agreeing(b.record, f, { state: "pending" }) },
  {
    id: 1944, // program-owned, but not a Market (a Config discriminator)
    k: 34,
    account: () => ({
      owner: PROGRAM_ID.toBase58(),
      data: Uint8Array.from(
        Buffer.concat([accountDiscriminator("Config"), Buffer.alloc(MARKET_ACCOUNT_LEN - 8)]),
      ),
    }),
  },
  {
    id: 1945, // disputed, not yet ruled
    k: 35,
    chain: (b) => ({ ...yes(250, atEnd)(b), ...disputed(b), status: "Disputed", outcome: null }),
  },
  { id: 1946, k: 36, chain: () => ({ disputer: DISPUTER }) }, // a disputer key with disputed_at 0
  { id: 1947, k: 37, settle: (b, f) => agreeing(b.record, f, { outcome: "YES" }) },
  {
    id: 1948, // auto-settled upheld dispute; a settle-manual record forged afterwards that agrees
    k: 38,
    chain: (b) => disputed(b),
    settle: (b, f) => agreeing(b.record, f, { written_at: "2026-12-15T00:00:00.000Z" }),
  },
  { id: 1949, k: 39, settle: (b, f) => agreeing(b.record, f, { kind: "pow.settle-auto/1" }) },
  { id: 1950, k: 40, noBlock: true }, // no pricing block: not a candidate
  { id: 1951, k: 41, settle: (b, f) => agreeing(b.record, f, { market_id: "1952" }) },
  {
    id: 1952,
    k: 42,
    settle: (b, f) =>
      agreeing(b.record, f, { observed_until: (f.reportObservedUntil - 1n).toString() }),
  },
  {
    id: 1961, // the record says market_id 1962 in 1961.json (the account at PDA(1961) exists)
    k: 43,
    edit: (b) => {
      const r = JSON.parse(readFileSync(b.recordPath, "utf8")) as Record<string, unknown>;
      writeFileSync(b.recordPath, jsonText({ ...r, market_id: "1962" }));
    },
  },
];
/** Records that must be skipped unread (A19.1): another cluster, market not the PDA, id mismatch. */
const UNREAD = [1926, 1939, 1961];

let shared: Promise<Setup> | null = null;
/** The main scenario, plus `<BIG_ID>.json`: 1901's priced record renumbered, pointing at a real account. */
async function mainSetup(): Promise<Setup> {
  const s = await setup(baseHistory(), MARKETS);
  const b = s.built.get(1901)!;
  const r = JSON.parse(readFileSync(b.recordPath, "utf8")) as Record<string, unknown>;
  writeFileSync(
    join(s.e.records, "markets", `${BIG_ID}.json`),
    jsonText({ ...r, market_id: BIG_ID, market: pdaOf(1960) }),
  );
  await putMarket(s.chain, pdaOf(1960), chainFields({ id: 1960, ws: b.ws, we: b.we }));
  return s;
}
const main = (): Promise<Setup> => (shared ??= mainSetup());

const want = (s: Setup): History =>
  history(
    [
      ...s.h.rows,
      ...Object.entries(LEARNED).map(([id, [obs, partial]]) =>
        mrow(Number(id), s.built.get(Number(id))!.k, obs, partial),
      ),
    ],
    2,
    ymd(NOW),
  );
const lineWith = (r: ChainRun, id: number, reason: string | RegExp): boolean =>
  r.all
    .split("\n")
    .some(
      (l) =>
        new RegExp(`\\b${id.toString()}\\b`).test(l) &&
        (typeof reason === "string" ? l.includes(reason) : reason.test(l)),
    );
/** The count printed next to `word` (`<n> auto` or `auto: <n>` / `auto <n>`) on the summary line. */
function counted(r: ChainRun, word: "auto" | "hand"): number | null {
  for (const l of r.all.split("\n")) {
    const m = new RegExp(`(\\d+)\\s+${word}\\b|\\b${word}\\W{0,3}(\\d+)`).exec(l);
    if (m !== null && /\bauto\b/.test(l) && /\bhand\b/.test(l)) return Number(m[1] ?? m[2]);
  }
  return null;
}

describe("A19 helper self-check: Market bytes from the real IDL encoder", () => {
  it("the encoded account decodes with createCoder(loadIdl(idl, programId)).decodeMarket", async () => {
    const coder = createCoder(loadIdl(IDL_PATH, PROGRAM_ID));
    const b = { id: 77, ws: wsOf(0), we: wsOf(0) + 3 * DAY };
    const f = chainFields(b, { ...disputed(b), outcome: "Yes", reportOutcome: "Yes" });
    const m = coder.decodeMarket(Uint8Array.from(await encodeMarket(f)));
    assert.equal(m.market_id, 77n);
    assert.equal(m.threshold_mm, 200);
    assert.equal(m.window_start, sec(b.ws));
    assert.equal(m.window_end, sec(b.we));
    assert.equal(m.source_id, 410);
    assert.equal(Buffer.from(m.rules_hash).toString("hex"), RULES);
    assert.equal(m.metric, "HnSum");
    assert.equal(m.status, "Finalized");
    assert.equal(m.outcome, "Yes");
    assert.equal(m.report_outcome, "Yes");
    assert.equal(m.disputer.toBase58(), DISPUTER.toBase58());
    assert.equal(Buffer.from(m.report_raw_data_hash).toString("hex"), CHAIN_RAW);
  });
  it("the devnet config's programId is the IDL address and the PDA helper uses it", () => {
    const cfg = JSON.parse(readFileSync(DEVNET_CONFIG, "utf8")) as {
      programId: string;
      cluster: string;
    };
    assert.equal(cfg.programId, PROGRAM_ID.toBase58());
    assert.equal(cfg.cluster, "devnet");
    const [want] = PublicKey.findProgramAddressSync(
      [Buffer.from("market"), Buffer.from([7, 0, 0, 0, 0, 0, 0, 0])],
      PROGRAM_ID,
    );
    assert.equal(pdaOf(7), want.toBase58());
  });
});

describe("A19.2/A19.5: learn takes obs and partial from the Market account", () => {
  it("only the markets that pass every chain check become rows; obs and partial from the account", async () => {
    const s = await main();
    const out = outDir(s, "o-rows");
    const r = await runWithChain(learnArgv(s, out), s.chain.copy());
    assert.equal(r.code, 0, r.all);
    assert.equal(readFileSync(join(out, "history.json"), "utf8"), jsonText(want(s)));
    const f: unknown = JSON.parse(readFileSync(join(out, "factors.json"), "utf8"));
    assert.deepEqual(f, norm(refFit(want(s))));
  });
  it("an auto-settled market (no settlement record) is learned: NO 120 full window", async () => {
    const s = await main();
    assert.equal(existsSync(join(s.e.records, "settlements", "1901.json")), false);
    const out = outDir(s, "o-auto");
    const r = await runWithChain(learnArgv(s, out), s.chain.copy());
    assert.equal(r.code, 0, r.all);
    const h = JSON.parse(readFileSync(join(out, "history.json"), "utf8")) as History;
    assert.deepEqual(
      h.rows.find((x) => x.origin === "market:1901"),
      mrow(1901, 0, 120, false),
    );
  });
  it("a YES observed before the window end → partial: true; at the window end → partial: false", async () => {
    const s = await main();
    const out = outDir(s, "o-partial");
    const r = await runWithChain(learnArgv(s, out), s.chain.copy());
    assert.equal(r.code, 0, r.all);
    const h = JSON.parse(readFileSync(join(out, "history.json"), "utf8")) as History;
    const by = (id: number) => h.rows.find((x) => x.origin === `market:${id.toString()}`);
    assert.equal(by(1902)?.partial, true, "early YES");
    assert.equal(by(1902)?.obs_mm, 250);
    assert.equal(by(1903)?.partial, false, "YES at the window end");
    assert.equal(by(1903)?.obs_mm, 300);
    assert.equal(by(1908)?.partial, true, "YES observed 1 s into the window");
  });
  it("every skipped market is printed with its reason", async () => {
    const s = await main();
    const r = await runWithChain(learnArgv(s, outDir(s, "o-skips")), s.chain.copy());
    assert.equal(r.code, 0, r.all);
    const missing = Object.entries(SKIPPED)
      .filter(([id, why]) => !lineWith(r, Number(id), why))
      .map(([id, why]) => `${id}: ${String(why)}`);
    assert.deepEqual(missing, [], r.all);
  });
  it("the summary counts learned rows as auto (no record) and hand (an agreeing record), each once", async () => {
    const s = await main();
    const out = outDir(s, "o-summary");
    const r = await runWithChain(learnArgv(s, out), s.chain.copy());
    assert.equal(r.code, 0, r.all);
    const n = (w: "auto" | "hand") => Object.values(LEARNED).filter((x) => x[2] === w).length;
    assert.equal(counted(r, "auto"), n("auto"), r.all);
    assert.equal(counted(r, "hand"), n("hand"), r.all);
    const h = JSON.parse(readFileSync(join(out, "history.json"), "utf8")) as History;
    const ids = h.rows.filter((x) => x.origin.startsWith("market:")).map((x) => x.origin);
    assert.deepEqual(
      ids.slice().sort(),
      Object.keys(LEARNED)
        .map((id) => `market:${id}`)
        .sort(),
    );
  });
  it("the learned probability is the block's p_mean_bps (A25.5), not p_det_bps, p_ens_bps or the chain's opening_p_bps (Brier)", async () => {
    const s = await main();
    const r = await runWithChain(learnArgv(s, outDir(s, "o-brier")), s.chain.copy());
    assert.equal(r.code, 0, r.all);
    const ids = Object.keys(LEARNED).map(Number);
    const brier = (p: (id: number) => number) =>
      ids.reduce((a, id) => {
        const f = s.built.get(id)!.fields!;
        return a + (p(id) / 10_000 - (f.outcome === "Yes" ? 1 : 0)) ** 2;
      }, 0) / ids.length;
    const at = (id: number) =>
      (
        JSON.parse(readFileSync(s.built.get(id)!.recordPath, "utf8")) as {
          pricing: { at_threshold: { p_ens_bps: number; p_det_bps: number; p_mean_bps: number } };
        }
      ).pricing.at_threshold;
    const line = r.all.split("\n").find((l) => /brier/i.test(l));
    assert.ok(line !== undefined, r.all);
    // §11.14 A25.5: the opening model's P (the four-model mean; these blocks were attached under A25)
    for (const id of ids)
      assert.equal(
        typeof at(id).p_mean_bps,
        "number",
        `market ${id.toString()}: block has p_mean_bps`,
      );
    const want = brier((id) => at(id).p_mean_bps).toFixed(4);
    assert.ok(line.includes(want), `want ${want} in: ${line}`);
    for (const other of [
      brier((id) => at(id).p_det_bps).toFixed(4),
      brier((id) => at(id).p_ens_bps).toFixed(4),
      brier(() => 3000).toFixed(4),
    ])
      if (other !== want) assert.ok(!line.includes(other), line);
  });
});

describe("A19.1: reading the chain", () => {
  it("the cluster check runs once with config.cluster before the first read; every priced address is read", async () => {
    const s = await main();
    const chain = s.chain.copy();
    const r = await runWithChain(learnArgv(s, outDir(s, "o-order")), chain);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(chain.clusterCalls, ["devnet"]);
    assert.equal(chain.events[0], "cluster", chain.events.join(","));
    assert.ok(chain.reads.length >= 1, "readMarkets was never called");
    for (const call of chain.reads)
      assert.ok(call.length <= 100, `a read of ${call.length.toString()}`);
    const read = new Set(chain.reads.flat());
    for (const b of s.built.values())
      if (b.id !== 1950 && !UNREAD.includes(b.id))
        assert.ok(read.has(b.address), `market ${b.id.toString()} not read`);
  });
  it("records of another cluster, with a market that is not the PDA, an id mismatch or an id over 2^64-1 are skipped unread", async () => {
    const s = await main();
    const chain = s.chain.copy();
    const r = await runWithChain(learnArgv(s, outDir(s, "o-unread")), chain);
    assert.equal(r.code, 0, r.all);
    const read = new Set(chain.reads.flat());
    for (const id of UNREAD) {
      const b = s.built.get(id)!;
      assert.ok(!read.has(b.address), `market ${id.toString()} was read`);
      assert.ok(lineWith(r, id, SKIPPED[id]!), `no skip line for ${id.toString()}:\n${r.all}`);
    }
    assert.ok(!read.has(pdaOf(1962)), "PDA of the record's market_id 1962 was read");
    assert.ok(!read.has(pdaOf(1960)), `the ${BIG_ID}.json record was read`);
    assert.ok(
      r.all.split("\n").some((l) => l.includes(BIG_ID)),
      `no skip line for ${BIG_ID}:\n${r.all}`,
    );
  });
  it("a localnet config is refused (exit 2): nothing read, nothing written", async () => {
    const s = await main();
    const cfg = JSON.parse(readFileSync(DEVNET_CONFIG, "utf8")) as Record<string, unknown>;
    const local = join(s.e.dir, "localnet.json");
    writeFileSync(local, jsonText({ ...cfg, cluster: "localnet" }));
    const out = outDir(s, "o-localnet");
    const argv = learnArgv(s, out);
    argv[argv.indexOf("--config") + 1] = local;
    const chain = s.chain.copy();
    const r = await runWithChain(argv, chain);
    assertRefused(r, "");
    assert.deepEqual(chain.reads, [], "read with a localnet config");
    assert.deepEqual(filesUnder(out), []);
  });
  it("a reader reply of the wrong length refuses the run and writes nothing", async () => {
    const s = await main();
    const chain = s.chain.copy();
    chain.mapReply = (reply) => reply.slice(0, -1);
    const out = outDir(s, "o-short");
    const r = await runWithChain(learnArgv(s, out), chain);
    assert.ok(chain.reads.length >= 1, `the reader was never called:\n${r.all}`);
    assertRefused(r, "");
    assert.deepEqual(filesUnder(out), []);
  });
  it("--dry-run reads the chain too and writes nothing", async () => {
    const s = await main();
    const chain = s.chain.copy();
    const out = outDir(s, "o-dry");
    const r = await runWithChain(learnArgv(s, out, ["--dry-run"]), chain);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(chain.clusterCalls, ["devnet"]);
    assert.ok(chain.reads.length >= 1, "a dry run must read the chain");
    assert.deepEqual(filesUnder(out), []);
    assert.ok(lineWith(r, 1922, "overturned by ruling"), r.all);
  });
  it("a reader error refuses the whole run (exit 2) and writes nothing", async () => {
    const s = await main();
    const chain = s.chain.copy();
    chain.failRead = new Error("503 Service Unavailable: getMultipleAccountsInfo");
    const out = outDir(s, "o-rpcfail");
    const r = await runWithChain(learnArgv(s, out), chain);
    assert.ok(
      chain.reads.length >= 1,
      `the reader was never called:
${r.all}`,
    );
    assert.equal(r.code, 2, r.all);
    assert.ok(
      [...r.out, ...r.err].some((l) => l.startsWith("refused:")),
      r.all,
    );
    assert.deepEqual(filesUnder(out), []);
  });
  it("a failing cluster check refuses the run (exit 2), reads nothing and writes nothing", async () => {
    const s = await main();
    const chain = s.chain.copy();
    chain.failCluster = new RefusalError(
      "cluster_guard",
      "cluster guard refused: config cluster does not match detected cluster localnet",
    );
    const out = outDir(s, "o-clusterfail");
    const r = await runWithChain(learnArgv(s, out), chain);
    assertRefused(r, "cluster guard refused");
    assert.deepEqual(chain.reads, [], "read after a failed cluster check");
    assert.deepEqual(filesUnder(out), []);
  });
  it("--config and --idl are required", async () => {
    const s = await main();
    const argv = learnArgv(s, outDir(s, "o-flags"));
    const drop = (flag: string) => {
      const i = argv.indexOf(flag);
      return [...argv.slice(0, i), ...argv.slice(i + 2)];
    };
    assertRefused(await runWithChain(drop("--config"), s.chain.copy()), "--config");
    assertRefused(await runWithChain(drop("--idl"), s.chain.copy()), "--idl");
  });
  it("an IDL whose address is not config.programId refuses the run and writes nothing", async () => {
    const s = await main();
    const cfg = JSON.parse(readFileSync(DEVNET_CONFIG, "utf8")) as Record<string, unknown>;
    const other = join(s.e.dir, "other-program.json");
    writeFileSync(other, jsonText({ ...cfg, programId: TOKEN_PROGRAM_ID.toBase58() }));
    const out = outDir(s, "o-idl");
    const argv = learnArgv(s, out);
    argv[argv.indexOf("--config") + 1] = other;
    const r = await runWithChain(argv, s.chain.copy());
    assertRefused(r, "IDL address does not match programId");
    assert.deepEqual(filesUnder(out), []);
  });
  it("the CLI without RPC_URL refuses (exit 2) and writes nothing", async () => {
    const s = await main();
    const out = outDir(s, "o-norpc");
    const env: Record<string, string> = {};
    for (const k of ["PATH", "HOME", "POW_TEST_TMP_BASE"]) {
      const v = process.env[k];
      if (v !== undefined) env[k] = v;
    }
    const r = await new Promise<{ code: number | null; stderr: string; stdout: string }>(
      (done, fail) => {
        const p = spawn(process.execPath, [join(TOOL_DIR, "cli.ts"), ...learnArgv(s, out)], {
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        p.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
        p.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
        const t = setTimeout(() => {
          p.kill("SIGKILL");
          fail(new Error("cli did not exit within 60 s"));
        }, 60_000);
        p.on("close", (code) => {
          clearTimeout(t);
          done({ code, stdout, stderr });
        });
      },
    );
    assert.equal(r.code, 2, `${r.stdout}\n${r.stderr}`);
    assert.ok(/refused:.*RPC_URL/.test(r.stderr), r.stderr);
    assert.deepEqual(filesUnder(out), []);
  });
});

describe("A19.1: a learned market that vanished; batches of at most 100", () => {
  /** One priced market 1970 already learned in the input history (`market:1970`). */
  const learnedBefore = (): History => history([...baseHistory().rows, mrow(1970, 0, 120, false)]);
  for (const [what, m] of [
    ["now null", { id: 1970, k: 0, chain: null }],
    [
      "now not this program's (another owner)",
      {
        id: 1970,
        k: 0,
        account: (_b: Built, data: Uint8Array) => ({ owner: TOKEN_PROGRAM_ID.toBase58(), data }),
      },
    ],
  ] as [string, Market][]) {
    it(`a market learned before and ${what} → refused \`a learned market vanished from the chain: 1970\``, async () => {
      const s = await setup(learnedBefore(), [m]);
      const out = outDir(s, "o-vanished");
      const chain = s.chain.copy();
      const r = await runWithChain(learnArgv(s, out), chain);
      assertRefused(r, "a learned market vanished from the chain: 1970");
      assert.deepEqual(filesUnder(out), []);
    });
  }
  it("helper self-check: the same market still on chain is learned again", async () => {
    const s = await setup(learnedBefore(), [{ id: 1970, k: 0 }]);
    const out = outDir(s, "o-still");
    const r = await runWithChain(learnArgv(s, out), s.chain.copy());
    assert.equal(r.code, 0, r.all);
  });
  it("105 priced markets → every address read, in calls of at most 100", async () => {
    // one market priced and attached by the tool; 104 more records are copies of it under other ids
    // (cheap: the read comes before any per-market check, and each copy is a priced record)
    const s = await setup(baseHistory(), [{ id: 2000, k: 0 }]);
    const b = s.built.get(2000)!;
    const r0 = JSON.parse(readFileSync(b.recordPath, "utf8")) as Record<string, unknown>;
    const ids = Array.from({ length: 105 }, (_, i) => 2000 + i);
    for (const id of ids.slice(1)) {
      writeFileSync(
        join(s.e.records, "markets", `${id.toString()}.json`),
        jsonText({ ...r0, market_id: String(id), market: pdaOf(id) }),
      );
      await putMarket(s.chain, pdaOf(id), chainFields({ id, ws: b.ws, we: b.we }));
    }
    const chain = s.chain.copy();
    const r = await runWithChain(learnArgv(s, outDir(s, "o-batch"), ["--dry-run"]), chain);
    assert.ok(chain.reads.length >= 2, `${chain.reads.length.toString()} read calls\n${r.all}`);
    for (const call of chain.reads)
      assert.ok(call.length <= 100, `a read of ${call.length.toString()}`);
    const read = new Set(chain.reads.flat());
    const missing = ids.filter((id) => !read.has(pdaOf(id)));
    assert.deepEqual(missing, [], r.all);
  });
});

describe("A19.1: the production reader never prints the RPC response body or URL", () => {
  it("an HTTP 500 from the RPC method getMultipleAccounts (local stub RPC) → exit 2; stderr has no body, host or path", async () => {
    const s = await main();
    const out = outDir(s, "o-scrub");
    const MARK = "SECRET-BODY-MARKER-7f3a";
    const PATH_TOKEN = "path-token-91c2";
    const methods: string[] = [];
    const server = createServer((rq, rs) => {
      let body = "";
      rq.on("data", (c: Buffer) => (body += c.toString("utf8")));
      rq.on("end", () => {
        let method = "?";
        try {
          method = String((JSON.parse(body) as { method?: unknown }).method);
        } catch {
          method = "unparsable";
        }
        methods.push(method);
        if (method === "getGenesisHash") {
          rs.writeHead(200, { "content-type": "application/json" });
          rs.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
            }),
          );
          return;
        }
        rs.writeHead(500, { "content-type": "text/plain" });
        rs.end(`${MARK} internal details`);
      });
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const port = (server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port.toString()}/${PATH_TOKEN}`;
    try {
      const env: Record<string, string> = { RPC_URL: url };
      for (const k of ["PATH", "HOME", "POW_TEST_TMP_BASE"]) {
        const v = process.env[k];
        if (v !== undefined) env[k] = v;
      }
      const r = await new Promise<{ code: number | null; stderr: string; stdout: string }>(
        (done, fail) => {
          const p = spawn(process.execPath, [join(TOOL_DIR, "cli.ts"), ...learnArgv(s, out)], {
            env,
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stdout = "";
          let stderr = "";
          p.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
          p.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
          const t = setTimeout(() => {
            p.kill("SIGKILL");
            fail(new Error("cli did not exit within 60 s"));
          }, 60_000);
          p.on("close", (code) => {
            clearTimeout(t);
            done({ code, stdout, stderr });
          });
        },
      );
      const all = `${r.stdout}\n${r.stderr}`;
      assert.ok(
        methods.includes("getMultipleAccounts"), // the JSON-RPC method of Connection.getMultipleAccountsInfo
        `RPC methods called: ${methods.join(",")}\n${all}`,
      );
      assert.equal(r.code, 2, all);
      for (const secret of [MARK, PATH_TOKEN, "127.0.0.1", String(port)])
        assert.ok(!all.includes(secret), `output contains ${secret}:\n${all}`);
      assert.deepEqual(filesUnder(out), []);
    } finally {
      await new Promise<void>((ok) =>
        server.close(() => {
          ok();
        }),
      );
    }
  });
});

// ---------------------------------------------------------------- A19.4 static

/** Source text without block and line comments (strings kept). */
const code = (path: string): string =>
  readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
function imports(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:import|export)\s[^;]*?from\s*["']([^"']+)["']/g))
    out.push(m[1]!);
  for (const m of text.matchAll(/import\s*["']([^"']+)["']/g)) out.push(m[1]!);
  for (const m of text.matchAll(/import\s*\(\s*["']([^"']+)["']\s*\)/g)) out.push(m[1]!);
  return out;
}
const under = (p: string, root: string) => p === root || p.startsWith(root + sep);
/** Repo-local transitive closure of `entry` (relative imports only), as repo-relative paths. */
function closure(entry: string, repo = REPO_ROOT): { files: string[]; bare: [string, string][] } {
  const seen = new Set<string>();
  const bare: [string, string][] = [];
  const queue = [entry];
  while (queue.length > 0) {
    const f = queue.shift()!;
    if (seen.has(f) || !existsSync(f)) continue;
    seen.add(f);
    for (const spec of imports(code(f))) {
      if (!spec.startsWith(".")) bare.push([relative(repo, f), spec]);
      else queue.push(resolve(dirname(f), spec));
    }
  }
  return { files: [...seen].map((f) => relative(repo, f).split(sep).join("/")).sort(), bare };
}
const ALLOWED_COMMON = ["config.ts", "idl.ts", "cluster.ts", "solana.ts", "types.ts"].map(
  (f) => `services/common/src/${f}`,
);
/** A19.4 violations in the closure of `entry`. */
function a19Violations(entry: string, toolDir: string, repo = REPO_ROOT): string[] {
  const bad: string[] = [];
  const { files } = closure(entry, repo);
  for (const f of files) {
    if (f === "services/common/src/keys.ts") bad.push(`closure has ${f}`);
    if (/(^|\/)keys\//.test(f)) bad.push(`closure has ${f} (under keys/)`);
    if (/(^|\/)[^/]*(keyd|signer|inbox)[^/]*(\/|$)/.test(f)) bad.push(`closure has ${f}`);
  }
  // the tool's own files reach services/** only through the five allowed common modules
  for (const f of files.filter((x) => under(join(repo, x), toolDir))) {
    for (const spec of imports(code(join(repo, f)))) {
      if (!spec.startsWith(".")) continue;
      const t = relative(repo, resolve(dirname(join(repo, f)), spec))
        .split(sep)
        .join("/");
      if (t.startsWith("services/") && !ALLOWED_COMMON.includes(t))
        bad.push(`${f} imports ${t} (only ${ALLOWED_COMMON.join(", ")})`);
    }
  }
  return bad;
}
const FORBIDDEN_REFS = [
  "Keypair",
  "AnchorProvider",
  "Wallet",
  "NodeWallet",
  "sendTransaction",
  "signTransaction",
];
function toolFiles(dir: string): string[] {
  const out: string[] = [];
  for (const n of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, n.name);
    if (n.isDirectory()) out.push(...toolFiles(p));
    else if (/\.(ts|mts|cts|js|mjs|cjs)$/.test(n.name)) out.push(p);
  }
  return out.sort();
}
function refViolations(dir: string): string[] {
  const bad: string[] = [];
  for (const f of toolFiles(dir)) {
    const t = code(f);
    for (const w of FORBIDDEN_REFS)
      if (new RegExp(`\\b${w}\\b`).test(t)) bad.push(`${relative(dir, f)} references ${w}`);
  }
  return bad;
}

describe("A19.4 static: learn's import closure is keyless; create-check's is unchanged", () => {
  it("helper self-check: planted keys.ts, keys/, keyd, signer, inbox, an extra services module and a Keypair are caught", () => {
    const repo = makeTmpDir("a19-closure");
    const tool = join(repo, "oracle", "tools", "opening-odds");
    const w = (p: string, t: string) => {
      mkdirSync(dirname(join(repo, p)), { recursive: true });
      writeFileSync(join(repo, p), t);
    };
    w(
      "oracle/tools/opening-odds/learn.ts",
      'import { a } from "./mid.ts";\nimport { c } from "../../../services/common/src/config.ts";\n' +
        'import { m } from "../../../services/common/src/misc.ts";\n// Keypair in a comment is fine\n',
    );
    w(
      "oracle/tools/opening-odds/mid.ts",
      'import { k } from "../../../services/common/src/keys.ts";\nimport { s } from "../../src/signer/x.ts";\n' +
        'import { d } from "../../src/keyd/y.ts";\nimport { i } from "../../src/inbox/z.ts";\n' +
        'import { f } from "../../../keys/devnet.ts";\nconst kp = Keypair.generate();\n',
    );
    for (const p of [
      "services/common/src/config.ts",
      "services/common/src/misc.ts",
      "services/common/src/keys.ts",
      "oracle/src/signer/x.ts",
      "oracle/src/keyd/y.ts",
      "oracle/src/inbox/z.ts",
      "keys/devnet.ts",
    ])
      w(p, "export const x = 1;\n");
    const v = a19Violations(join(tool, "learn.ts"), tool, repo).join("\n");
    for (const want of [
      "services/common/src/keys.ts",
      "keys/devnet.ts",
      "oracle/src/signer/x.ts",
      "oracle/src/keyd/y.ts",
      "oracle/src/inbox/z.ts",
      "services/common/src/misc.ts",
    ])
      assert.ok(v.includes(want), `${want} not caught:\n${v}`);
    assert.ok(!v.includes("services/common/src/config.ts imports"), v);
    const r = refViolations(tool).join("\n");
    assert.ok(r.includes("mid.ts references Keypair"), r);
    assert.ok(!r.includes("learn.ts references Keypair"), r);
  });
  it("learn.ts reaches services/common (the chain read is wired) only through the allowed modules", () => {
    const { files } = closure(join(TOOL_DIR, "learn.ts"));
    assert.ok(
      files.some((f) => ALLOWED_COMMON.includes(f)),
      `learn.ts's closure reaches none of ${ALLOWED_COMMON.join(", ")}:\n${files.join("\n")}`,
    );
    assert.deepEqual(a19Violations(join(TOOL_DIR, "learn.ts"), TOOL_DIR), []);
  });
  it("cli.ts (where the production reader is built) obeys the same closure rule", () => {
    assert.deepEqual(a19Violations(join(TOOL_DIR, "cli.ts"), TOOL_DIR), []);
  });
  it("no tool file references Keypair, AnchorProvider, Wallet, NodeWallet, sendTransaction, signTransaction", () => {
    assert.deepEqual(refViolations(TOOL_DIR), []);
  });
  it("the production reader uses getMultipleAccountsInfo at finalized commitment", () => {
    const texts = toolFiles(TOOL_DIR).map((f) => code(f));
    assert.ok(
      texts.some((t) => t.includes("getMultipleAccountsInfo") && /["']finalized["']/.test(t)),
      'no tool file calls getMultipleAccountsInfo with "finalized"',
    );
  });
  it("create-check.ts's closure is unchanged: no services/** and no @solana/*", () => {
    const entry = join(TOOL_DIR, "create-check.ts");
    assert.ok(existsSync(entry), "create-check.ts is missing");
    const { files, bare } = closure(entry);
    assert.deepEqual(
      files.filter((f) => f.startsWith("services/")),
      [],
    );
    assert.deepEqual(
      bare.filter(([, s]) => s.startsWith("@solana/") || s.startsWith("@anchor-lang/")),
      [],
    );
  });
});
