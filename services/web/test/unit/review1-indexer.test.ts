// Regression tests for docs/webapp.md §13 rulings 4 and 5 (leaderboard indexer and hot routes).
// R4 drives createIndexer with an in-process fake Connection (no network, fast enough for 50k
// signatures); R5 goes through the HTTP server with the stub chain RPC.
//
// INVENTED / assumed names (contract to align):
// - IndexCycle.complete: boolean (ruling 4c "the cycle ends with complete = false").
// - indexer.leaderboard(seasonId) rows { owner, profit, powderMm } and indexer.seasons() (as implemented).
// - /api/leaderboard `wallet_row`: the ?wallet= row ({ wallet, rank, ... }) next to `rows`.
// - The daily budget log line has msg "index_budget".
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Keypair, PublicKey } from "@solana/web3.js";
import { createIndexer } from "../../src/indexer/indexer.ts";
import { loadConfig } from "../../../common/src/config.ts";
import { createLogger } from "../../../common/src/log.ts";
import { captureLog } from "../../../common/test/helpers/misc.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { pdas } from "../../../common/test/helpers/program.ts";
import type { MarketFields } from "../../../common/test/fixtures/builder.ts";
import {
  T0,
  TestClock,
  coder,
  configData,
  http,
  marketAccount,
  plainChain,
  startTestWeb,
  writeLocalConfig,
  ADMIN,
} from "../helpers/web.ts";
import {
  ix,
  marketKeys,
  parsedTx,
  party,
  partyTokens,
  marketTokens,
} from "../helpers/parsed-tx.ts";

const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const DAY = 86_400;
const SOUTH_END = BigInt(Date.UTC(2026, 9, 15) / 1000); // window_end in south-2026
const NORTH_END = BigInt(Date.UTC(2026, 10, 20) / 1000); // window_end in north-2026

// ---------------------------------------------------------------- fake finalized chain

class FakeConn {
  finalized = 1000;
  holdingsSlot = 900;
  sigs: { signature: string; slot: number; err: unknown }[] = [];
  private pos = new Map<string, number>();
  txs = new Map<string, unknown>();
  txFor: ((sig: string) => unknown) | null = null;
  holdings = new Map<string, { owner: PublicKey; amount: bigint }[]>();
  fetched: string[] = [];
  throwAtFetch = -1;
  addSig(signature: string, slot: number, err: unknown = null): void {
    this.pos.set(signature, this.sigs.length);
    this.sigs.push({ signature, slot, err });
  }
  getSlot(): Promise<number> {
    return Promise.resolve(this.finalized);
  }
  getSignaturesForAddress(
    _a: PublicKey,
    o: { before?: string; until?: string; limit?: number } = {},
  ): Promise<unknown[]> {
    let i = o.before !== undefined ? (this.pos.get(o.before) ?? 0) - 1 : this.sigs.length - 1;
    const stop = o.until !== undefined ? (this.pos.get(o.until) ?? -1) : -1;
    const out = [];
    for (; i > stop && out.length < (o.limit ?? 1000); i--) {
      const s = this.sigs[i]!;
      out.push({ ...s, memo: null, blockTime: 1_796_000_000, confirmationStatus: "finalized" });
    }
    return Promise.resolve(out);
  }
  getParsedTransaction(sig: string): Promise<unknown> {
    this.fetched.push(sig);
    if (this.fetched.length === this.throwAtFetch) return Promise.reject(new Error("fetch failed"));
    return Promise.resolve(this.txs.get(sig) ?? this.txFor?.(sig) ?? null);
  }
  getProgramAccounts(
    pid: PublicKey,
    cfg: { filters?: { memcmp?: { offset: number; bytes: string } }[] },
  ) {
    if (pid.toBase58() !== TOKEN)
      return Promise.resolve({ context: { slot: this.holdingsSlot }, value: [] });
    const mint = cfg.filters?.find((f) => f.memcmp?.offset === 0)?.memcmp?.bytes ?? "";
    const value = (this.holdings.get(mint) ?? []).map((h) => {
      const data = Buffer.alloc(165);
      new PublicKey(mint).toBuffer().copy(data, 0);
      h.owner.toBuffer().copy(data, 32);
      data.writeBigUInt64LE(h.amount, 64);
      data[108] = 1;
      return {
        pubkey: Keypair.generate().publicKey,
        account: {
          data,
          owner: new PublicKey(TOKEN),
          lamports: 2_039_280,
          executable: false,
          rentEpoch: 0,
        },
      };
    });
    return Promise.resolve({ context: { slot: this.holdingsSlot }, value });
  }
}

async function snapshotOf(markets: Partial<MarketFields>[], slot = 800, chainNow = T0) {
  const map = new Map<
    bigint,
    { address: PublicKey; account: Awaited<ReturnType<typeof marketAccount>> }
  >();
  for (const f of markets) {
    const id = f.marketId ?? 12n;
    map.set(id, { address: pdas.market(id)[0], account: await marketAccount(id, f) });
  }
  return {
    chainNow,
    slot,
    paused: false,
    config: coder.decodeConfig(await configData(false)),
    markets: map,
    fetchedAtMs: Number(chainNow) * 1000,
    finalizedSeenSlot: new Map(
      [...map].filter(([, v]) => v.account.status === "Finalized").map(([id]) => [id, slot]),
    ),
  };
}

function setup(
  conn: FakeConn,
  snap: () => unknown,
  clock = new TestClock(),
  reuse?: string,
  extraExcluded?: PublicKey[],
) {
  const dir = makeTmpDir("web-idx");
  const dbPath = reuse ?? join(dir, "index.sqlite");
  const log = captureLog();
  const indexer = createIndexer({
    connection: conn as never,
    config: {
      ...loadConfig(writeLocalConfig(dir)),
      ...(extraExcluded ? { excludedWallets: extraExcluded } : {}),
    },
    coder,
    dbPath,
    rps: 1000,
    now: clock.now,
    logger: createLogger({ level: "debug", write: log.write }),
    snapshot: snap as never,
  });
  const meta = (k: string): string | null => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const r = db.prepare("SELECT value FROM meta WHERE key = ?").get(k) as
        { value: string } | undefined;
      return r?.value ?? null;
    } finally {
      db.close();
    }
  };
  const txRow = (sig: string): { failed: number } | null => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      // node:sqlite rows have a null prototype; copy into a plain object for deepStrictEqual
      const row = db.prepare("SELECT failed FROM txs WHERE signature = ?").get(sig) as
        { failed: number } | undefined;
      return row === undefined ? null : { failed: row.failed };
    } finally {
      db.close();
    }
  };
  return { indexer, dbPath, log, clock, meta, txRow };
}

const sigName = (i: number) => `S${String(i).padStart(6, "0")}${"x".repeat(80)}`;

function buyTx(p: ReturnType<typeof party>, id: bigint, amount: bigint, slot: number): unknown {
  const m = marketKeys(id);
  return parsedTx({
    signer: p.owner,
    slot,
    ixs: [
      {
        program: "pow",
        name: "buy",
        args: { side: { Yes: {} }, amount_in: amount, min_out: 1n },
        accounts: ix.buy(p, m, "Yes"),
        inner: [
          { kind: "transfer", source: p.usdc, destination: m.vault, authority: p.owner, amount },
        ],
      },
    ],
    tokens: [...partyTokens(p, m), ...marketTokens(m)],
  });
}
function sellTx(p: ReturnType<typeof party>, id: bigint, amountOut: bigint, slot: number): unknown {
  const m = marketKeys(id);
  return parsedTx({
    signer: p.owner,
    slot,
    ixs: [
      {
        program: "pow",
        name: "sell",
        args: { side: { Yes: {} }, amount_out: amountOut, max_in: amountOut * 3n },
        accounts: ix.sell(p, m, "Yes", p.usdc),
        inner: [
          {
            kind: "transfer",
            source: m.vault,
            destination: p.usdc,
            authority: m.market,
            amount: amountOut,
          },
        ],
      },
    ],
    tokens: [...partyTokens(p, m), ...marketTokens(m)],
  });
}
function finalizeTx(id: bigint, slot: number): unknown {
  return parsedTx({
    signer: Keypair.generate().publicKey,
    slot,
    ixs: [{ program: "pow", name: "finalize", accounts: ix.finalize(marketKeys(id)), inner: [] }],
    tokens: [],
  });
}

// ---------------------------------------------------------------- R4 (a), (b)

describe("R4 (a): seasons are recomputed when their markets change, and rebuild keeps all seasons", () => {
  it("a market finalized after its season ended appears on that season's board; rebuild keeps both", async () => {
    const alice = party();
    const bob = party();
    const conn = new FakeConn();
    conn.addSig("BUY_A", 500);
    conn.txs.set("BUY_A", buyTx(alice, 7n, 10_000_000n, 500));
    conn.addSig("BUY_B", 510);
    conn.txs.set("BUY_B", buyTx(bob, 8n, 1_000_000n, 510));
    conn.holdings.set(pdas.yesMint(pdas.market(7n)[0])[0].toBase58(), [
      { owner: alice.owner, amount: 12_000_000n },
    ]);
    conn.holdings.set(pdas.yesMint(pdas.market(8n)[0])[0].toBase58(), [
      { owner: bob.owner, amount: 3_000_000n },
    ]);
    const snap = await snapshotOf([
      {
        marketId: 7n,
        status: "Finalized",
        outcome: "Yes",
        reportValueMm: 250,
        windowStart: SOUTH_END - 3n * 86_400n,
        windowEnd: SOUTH_END,
      },
      {
        marketId: 8n,
        status: "Finalized",
        outcome: "Yes",
        reportValueMm: 350,
        windowStart: NORTH_END - 3n * 86_400n,
        windowEnd: NORTH_END,
      },
    ]);
    const s = setup(conn, () => snap);
    try {
      await s.indexer.runCycle();
      await s.indexer.runCycle();
      const south = s.indexer.leaderboard("south-2026");
      const north = s.indexer.leaderboard("north-2026");
      assert.deepEqual(
        south.map((r) => [r.owner, r.profit]),
        [[alice.owner.toBase58(), 2_000_000n]],
        "south-2026 (ended before chain_now) still gets its finalized market",
      );
      assert.deepEqual(
        north.map((r) => [r.owner, r.profit]),
        [[bob.owner.toBase58(), 2_000_000n]],
      );
      await s.indexer.rebuild();
      await s.indexer.runCycle();
      assert.deepEqual(
        s.indexer.leaderboard("south-2026").map((r) => r.owner),
        [alice.owner.toBase58()],
      );
      assert.deepEqual(
        s.indexer.leaderboard("north-2026").map((r) => r.owner),
        [bob.owner.toBase58()],
      );
      assert.deepEqual([...s.indexer.seasons()].sort(), ["north-2026", "south-2026"]);
    } finally {
      s.indexer.close();
    }
  });
});

describe("R4 (b): a newer holdings snapshot replaces the old one only once indexed_through_slot ≥ its slot", () => {
  it("the market never drops off the board in between, and the swap happens afterwards", async () => {
    const alice = party();
    const conn = new FakeConn();
    conn.addSig("BUY_A", 500);
    conn.txs.set("BUY_A", buyTx(alice, 7n, 10_000_000n, 500));
    const yes = pdas.yesMint(pdas.market(7n)[0])[0].toBase58();
    conn.holdings.set(yes, [{ owner: alice.owner, amount: 12_000_000n }]);
    const snap = await snapshotOf([
      {
        marketId: 7n,
        status: "Finalized",
        outcome: "Yes",
        windowStart: NORTH_END - 3n * 86_400n,
        windowEnd: NORTH_END,
      },
    ]);
    const clock = new TestClock();
    const s = setup(conn, () => snap, clock);
    const board = () => s.indexer.leaderboard("north-2026").map((r) => [r.owner, r.profit]);
    try {
      await s.indexer.runCycle();
      await s.indexer.runCycle();
      assert.deepEqual(board(), [[alice.owner.toBase58(), 2_000_000n]]);
      // a fresh snapshot is due (> 10 min) and is taken at slot 2000, but the index is only at 1500
      clock.advanceSeconds(11 * 60);
      conn.holdingsSlot = 2000;
      conn.finalized = 1500;
      conn.holdings.set(yes, [{ owner: alice.owner, amount: 13_000_000n }]);
      await s.indexer.runCycle();
      assert.deepEqual(
        board(),
        [[alice.owner.toBase58(), 2_000_000n]],
        "old snapshot kept; market not dropped",
      );
      // the index catches up past 2000: the new snapshot is used
      conn.finalized = 2100;
      for (let i = 0; i < 3; i++) {
        clock.advanceSeconds(11 * 60);
        await s.indexer.runCycle();
        assert.equal(board().length, 1, "market stays listed every cycle");
      }
      assert.deepEqual(board(), [[alice.owner.toBase58(), 3_000_000n]]);
    } finally {
      s.indexer.close();
    }
  });
});

// ---------------------------------------------------------------- finished bets (2026-12-02)

describe("leaderboard: finished bets = settled markets plus positions sold off in full", () => {
  it("a fully sold position on a trading market counts (received − paid); open or partly sold ones don't, until they close", async () => {
    const alice = party();
    const bob = party();
    const carol = party();
    const conn = new FakeConn();
    conn.addSig("BUY_A", 500);
    conn.txs.set("BUY_A", buyTx(alice, 9n, 10_000_000n, 500));
    conn.addSig("BUY_B", 501);
    conn.txs.set("BUY_B", buyTx(bob, 9n, 5_000_000n, 501));
    conn.addSig("BUY_C", 502);
    conn.txs.set("BUY_C", buyTx(carol, 9n, 4_000_000n, 502));
    conn.addSig("SELL_A", 600);
    conn.txs.set("SELL_A", sellTx(alice, 9n, 12_000_000n, 600));
    conn.addSig("SELL_C", 601);
    conn.txs.set("SELL_C", sellTx(carol, 9n, 1_000_000n, 601));
    const yes = pdas.yesMint(pdas.market(9n)[0])[0].toBase58();
    conn.holdings.set(yes, [
      { owner: bob.owner, amount: 6_000_000n },
      { owner: carol.owner, amount: 3_000_000n },
    ]);
    const snap = await snapshotOf([
      {
        marketId: 9n,
        status: "Trading",
        windowStart: NORTH_END - 3n * 86_400n,
        windowEnd: NORTH_END,
      },
    ]);
    const clock = new TestClock();
    const s = setup(conn, () => snap, clock);
    const board = () =>
      s.indexer
        .leaderboard("north-2026")
        .map((r) => [r.owner, r.profit, r.bets, r.right, r.powderMm]);
    try {
      await s.indexer.runCycle();
      await s.indexer.runCycle();
      assert.deepEqual(board(), [[alice.owner.toBase58(), 2_000_000n, 1, 1, 0]]);
      // bob sells everything: he joins the board once the next snapshot (10 min) sees no shares left
      conn.addSig("SELL_B", 1100);
      conn.txs.set("SELL_B", sellTx(bob, 9n, 4_000_000n, 1100));
      conn.finalized = 1300;
      conn.holdingsSlot = 1200;
      conn.holdings.set(yes, [{ owner: carol.owner, amount: 3_000_000n }]);
      await s.indexer.runCycle();
      assert.equal(board().length, 1, "not before the next snapshot");
      clock.advanceSeconds(11 * 60);
      await s.indexer.runCycle();
      await s.indexer.runCycle();
      assert.deepEqual(
        board().sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
        [
          [alice.owner.toBase58(), 2_000_000n, 1, 1, 0],
          [bob.owner.toBase58(), -1_000_000n, 1, 0, 0],
        ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      );
    } finally {
      s.indexer.close();
    }
  });

  it("a snapshot taken while the market traded is never used to settle it; a fresh one after finalization is", async () => {
    const alice = party();
    const bob = party();
    const conn = new FakeConn();
    conn.addSig("BUY_A", 500);
    conn.txs.set("BUY_A", buyTx(alice, 9n, 10_000_000n, 500));
    conn.addSig("SELL_A", 600);
    conn.txs.set("SELL_A", sellTx(alice, 9n, 12_000_000n, 600));
    conn.addSig("BUY_B", 700);
    conn.txs.set("BUY_B", buyTx(bob, 9n, 5_000_000n, 700));
    const yes = pdas.yesMint(pdas.market(9n)[0])[0].toBase58();
    conn.holdings.set(yes, [{ owner: bob.owner, amount: 6_000_000n }]);
    const trading = await snapshotOf([
      {
        marketId: 9n,
        status: "Trading",
        windowStart: NORTH_END - 3n * 86_400n,
        windowEnd: NORTH_END,
      },
    ]);
    let snap = trading;
    const clock = new TestClock();
    const s = setup(conn, () => snap, clock);
    const board = () =>
      Object.fromEntries(s.indexer.leaderboard("north-2026").map((r) => [r.owner, r.profit]));
    try {
      await s.indexer.runCycle();
      await s.indexer.runCycle();
      assert.deepEqual(board(), { [alice.owner.toBase58()]: 2_000_000n });
      // finalized YES at slot 1400; the RPC still answers token accounts at slot 900 (before finalization)
      snap = await snapshotOf(
        [
          {
            marketId: 9n,
            status: "Finalized",
            outcome: "Yes",
            windowStart: NORTH_END - 3n * 86_400n,
            windowEnd: NORTH_END,
          },
        ],
        1400,
      );
      conn.finalized = 1500;
      await s.indexer.runCycle();
      assert.deepEqual(
        board(),
        { [alice.owner.toBase58()]: 2_000_000n },
        "bob is not settled from the trading-time snapshot; alice's finished sell stays",
      );
      // a snapshot after finalization arrives (taken right away: the old one is not a settlement snapshot)
      conn.holdingsSlot = 1450;
      await s.indexer.runCycle();
      await s.indexer.runCycle();
      assert.deepEqual(board(), {
        [alice.owner.toBase58()]: 2_000_000n,
        [bob.owner.toBase58()]: 1_000_000n,
      });
    } finally {
      s.indexer.close();
    }
  });

  it("an index made before this change keeps its settled snapshots (no drop after the upgrade or a restart)", async () => {
    const alice = party();
    const conn = new FakeConn();
    conn.addSig("BUY_A", 500);
    conn.txs.set("BUY_A", buyTx(alice, 7n, 10_000_000n, 500));
    conn.holdings.set(pdas.yesMint(pdas.market(7n)[0])[0].toBase58(), [
      { owner: alice.owner, amount: 12_000_000n },
    ]);
    const fields = [
      {
        marketId: 7n,
        status: "Finalized" as const,
        outcome: "Yes" as const,
        windowStart: NORTH_END - 3n * 86_400n,
        windowEnd: NORTH_END,
      },
    ];
    const snap = await snapshotOf(fields);
    const s = setup(conn, () => snap);
    await s.indexer.runCycle();
    await s.indexer.runCycle();
    s.indexer.close();
    // the old schema: the holdings meta tables without the column this change adds
    const db = new DatabaseSync(s.dbPath);
    const cols = (t: string) =>
      (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
    for (const t of ["holdings_meta", "holdings_next_meta"]) {
      const keep = cols(t)
        .filter((c) => c === "market_id" || c === "slot" || c === "taken_at")
        .join(", ");
      db.exec(
        `CREATE TABLE ${t}_old (market_id TEXT PRIMARY KEY, slot INTEGER NOT NULL, taken_at INTEGER NOT NULL)`,
      );
      db.exec(`INSERT INTO ${t}_old SELECT ${keep} FROM ${t}`);
      db.exec(`DROP TABLE ${t}`);
      db.exec(`ALTER TABLE ${t}_old RENAME TO ${t}`);
    }
    db.close();
    // restart: the poller sees the market Finalized again at a newer slot; the RPC still answers at 900
    const later = await snapshotOf(fields, 2000);
    const s2 = setup(conn, () => later, new TestClock(), s.dbPath);
    try {
      await s2.indexer.runCycle();
      assert.deepEqual(
        s2.indexer.leaderboard("north-2026").map((r) => [r.owner, r.profit]),
        [[alice.owner.toBase58(), 2_000_000n]],
      );
    } finally {
      s2.indexer.close();
    }
  });
});

// ---------------------------------------------------------------- R4 (c)

describe("R4 (c): a transaction on an unknown market is not stored and is retried", () => {
  it("complete = false, no txs row, cursor not advanced; stored once the market is known", async () => {
    const alice = party();
    const conn = new FakeConn();
    conn.addSig("UNK", 500);
    conn.txs.set("UNK", buyTx(alice, 9n, 1_000_000n, 500));
    let snap = await snapshotOf([{ marketId: 7n }]);
    const s = setup(conn, () => snap);
    try {
      const c1 = (await s.indexer.runCycle()) as unknown as Record<string, unknown>;
      assert.equal(
        c1.complete,
        false,
        JSON.stringify(c1, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)),
      );
      assert.equal(s.txRow("UNK"), null, "not stored");
      assert.notEqual(s.meta("cursor"), "UNK", "cursor not advanced past it");
      snap = await snapshotOf([{ marketId: 7n }, { marketId: 9n }]);
      const c2 = (await s.indexer.runCycle()) as unknown as Record<string, unknown>;
      assert.equal(c2.complete, true);
      assert.deepEqual(s.txRow("UNK"), { failed: 0 });
      assert.equal(s.meta("cursor"), "UNK");
      assert.equal(conn.fetched.filter((x) => x === "UNK").length, 2, "fetched again on the retry");
    } finally {
      s.indexer.close();
    }
  });
});

// ---------------------------------------------------------------- R4 (d)

describe("R4 (d): failed signatures, batches, per-cycle cap, daily budget", () => {
  it("signatures with err are stored as failed without getTransaction", async () => {
    const conn = new FakeConn();
    conn.addSig("OK1", 500);
    conn.addSig("ERR", 501, { InstructionError: [0, { Custom: 6000 }] });
    conn.addSig("OK2", 502);
    conn.txFor = () => finalizeTx(7n, 500);
    const snap = await snapshotOf([{ marketId: 7n }]);
    const s = setup(conn, () => snap);
    try {
      await s.indexer.runCycle();
      assert.ok(!conn.fetched.includes("ERR"), `fetched: ${conn.fetched.join(",")}`);
      assert.deepEqual(s.txRow("ERR"), { failed: 1 });
      assert.deepEqual(s.txRow("OK1"), { failed: 0 });
      assert.deepEqual(s.txRow("OK2"), { failed: 0 });
    } finally {
      s.indexer.close();
    }
  });

  it("50k signatures: ≤ 300 fetches per cycle, oldest first, cursor = newest stored", async () => {
    const conn = new FakeConn();
    for (let i = 0; i < 50_000; i++) conn.addSig(sigName(i), 1 + Math.floor(i / 10));
    const tx = finalizeTx(7n, 1);
    conn.txFor = () => tx;
    conn.finalized = 10_000;
    const snap = await snapshotOf([{ marketId: 7n }]);
    const s = setup(conn, () => snap);
    try {
      await s.indexer.runCycle();
      assert.ok(
        conn.fetched.length > 0 && conn.fetched.length <= 300,
        `cycle 1 fetched ${conn.fetched.length}`,
      );
      assert.deepEqual(
        conn.fetched,
        conn.sigs.slice(0, conn.fetched.length).map((x) => x.signature),
        "oldest first",
      );
      const n1 = conn.fetched.length;
      assert.equal(s.meta("cursor"), sigName(n1 - 1));
      await s.indexer.runCycle();
      assert.ok(conn.fetched.length - n1 <= 300, `cycle 2 fetched ${conn.fetched.length - n1}`);
      assert.equal(new Set(conn.fetched).size, conn.fetched.length, "no signature fetched twice");
      assert.deepEqual(
        conn.fetched,
        conn.sigs.slice(0, conn.fetched.length).map((x) => x.signature),
      );
    } finally {
      s.indexer.close();
    }
  });

  it("batches of ≤ 200 save the cursor: a failure at the 250th fetch keeps the first 200 committed", async () => {
    const conn = new FakeConn();
    for (let i = 0; i < 1_000; i++) conn.addSig(sigName(i), 1 + i);
    const tx = finalizeTx(7n, 1);
    conn.txFor = () => tx;
    conn.finalized = 5_000;
    conn.throwAtFetch = 250;
    const snap = await snapshotOf([{ marketId: 7n }]);
    const s = setup(conn, () => snap);
    try {
      await s.indexer.runCycle().catch(() => undefined);
      assert.equal(s.meta("cursor"), sigName(199), "cursor saved after the first batch of 200");
      const before = conn.fetched.length;
      conn.throwAtFetch = -1;
      await s.indexer.runCycle();
      const again = conn.fetched
        .slice(before)
        .filter((x) => conn.fetched.slice(0, before - 1).includes(x));
      assert.deepEqual(again, [], "nothing already stored is fetched again");
    } finally {
      s.indexer.close();
    }
  });

  it(
    "daily fetch budget 20 000: fetching pauses with an index_budget log, and resumes the next day",
    { timeout: 600_000 },
    async () => {
      const conn = new FakeConn();
      for (let i = 0; i < 50_000; i++) conn.addSig(sigName(i), 1 + Math.floor(i / 10));
      const tx = finalizeTx(7n, 1);
      conn.txFor = () => tx;
      conn.finalized = 10_000;
      const clock = new TestClock();
      const snap = await snapshotOf([{ marketId: 7n }]);
      const s = setup(conn, () => snap, clock);
      try {
        let last = -1;
        for (let c = 0; c < 90 && conn.fetched.length !== last; c++) {
          last = conn.fetched.length;
          clock.advanceSeconds(20);
          await s.indexer.runCycle();
        }
        const fetchedCount = (): number => conn.fetched.length;
        assert.equal(fetchedCount(), 20_000);
        assert.ok(s.log.byMsg("index_budget").length >= 1, "index_budget logged");
        clock.advanceSeconds(DAY);
        await s.indexer.runCycle();
        assert.ok(fetchedCount() > 20_000, "fetching resumes the next day");
      } finally {
        s.indexer.close();
      }
    },
  );
});

// ---------------------------------------------------------------- R5

describe("R5: /api/leaderboard top 100 plus the ?wallet= row; powder ranks on whole cm", () => {
  it("106 wallets: 100 rows, the asked wallet's own row with its rank; 30.5 cm and 30.9 cm tie", async () => {
    const end = T0 - 11n * 86_400n; // north-2026
    const chain = await plainChain(
      [
        {
          marketId: 40n,
          status: "Finalized",
          outcome: "Yes",
          reportOutcome: "Yes",
          reportValueMm: 305,
          windowStart: end - 3n * 86_400n,
          windowEnd: end,
        },
        {
          marketId: 41n,
          status: "Finalized",
          outcome: "Yes",
          reportOutcome: "Yes",
          reportValueMm: 309,
          windowStart: end - 3n * 86_400n,
          windowEnd: end,
        },
      ],
      { finalizedSlot: 312_345_700, holdingsSlot: 312_345_690, sigs: [], holdings: new Map() },
    );
    const holders = Array.from({ length: 105 }, () => Keypair.generate().publicKey);
    const b = Keypair.generate().publicKey;
    chain.holdings!.set(
      pdas.yesMint(pdas.market(40n)[0])[0].toBase58(),
      holders.map((owner, i) => ({ owner, amount: BigInt(i + 2) * 1_000_000n })),
    );
    chain.holdings!.set(pdas.yesMint(pdas.market(41n)[0])[0].toBase58(), [
      { owner: b, amount: 1_000_000n },
    ]);
    const t = await startTestWeb({ chain, env: { WEB_INDEXER: "1" } });
    try {
      await t.web.pollOnce();
      const idx = t.web.indexer;
      if (idx === null) assert.fail("indexer expected");
      await idx.runCycle();
      await idx.runCycle();
      const p = await http(
        t.port,
        "GET",
        `/api/leaderboard?board=profit&season=north-2026&wallet=${b.toBase58()}`,
      );
      assert.equal(p.status, 200, p.text);
      const rows = p.body.rows as { wallet: string; rank: number }[];
      assert.equal(rows.length, 100);
      assert.equal(rows[0]!.wallet, holders[104]!.toBase58());
      assert.equal(rows[0]!.rank, 1);
      const own = p.body.wallet_row as { wallet: string; rank: number } | null | undefined;
      assert.ok(own, `no wallet_row in ${p.text.slice(0, 300)}`);
      assert.equal(own.wallet, b.toBase58());
      assert.equal(own.rank, 106);
      const w = await http(t.port, "GET", "/api/leaderboard?board=powder&season=north-2026");
      assert.equal(w.status, 200, w.text);
      const prow = w.body.rows as { rank: number; powder_cm: number }[];
      assert.equal(prow.length, 100);
      for (const r of prow) {
        assert.equal(r.powder_cm, 30);
        assert.equal(r.rank, 1, "every 30 cm row shares rank 1 (30.5 and 30.9 cm display as 30)");
      }
      // profiles (2026-12-01): realized P&L, join date, season label; house wallets have no profile
      const pr = await http(t.port, "GET", `/api/wallets/${b.toBase58()}`);
      assert.equal(pr.status, 200, pr.text);
      assert.equal(pr.body.realized_usdc, "1000000");
      assert.equal(pr.body.joined_at, null);
      assert.equal((pr.body.season as { id: string }).id.length > 0, true);
      // each market carries its season (by window_end), so the profile can sum a live season P&L
      const pm = pr.body.markets as { market_id: string; season_id: string | null }[];
      assert.deepEqual(
        pm.map((x) => [x.market_id, x.season_id]),
        [["41", "north-2026"]],
      );
      const house = await http(t.port, "GET", `/api/wallets/${ADMIN.publicKey.toBase58()}`);
      assert.equal(house.status, 404, house.text);
    } finally {
      await t.close();
    }
  });
});

// ---------------------------------------------------------------- admin trades (2026-12-01)

describe("admin trades: the admin wallet (config) never counts as traded volume", () => {
  it("an admin trade that sets the opening price is left out of volumes()", async () => {
    const alice = party();
    const house = { ...party(), owner: ADMIN.publicKey };
    const conn = new FakeConn();
    conn.addSig("BUY_HOUSE", 500);
    conn.txs.set("BUY_HOUSE", buyTx(house, 7n, 285_000_000n, 500));
    conn.addSig("BUY_A", 510);
    conn.txs.set("BUY_A", buyTx(alice, 7n, 10_000_000n, 510));
    conn.addSig("BUY_B", 520);
    conn.txs.set("BUY_B", buyTx(alice, 8n, 1_000_000n, 520));
    const snap = await snapshotOf([{ marketId: 7n }, { marketId: 8n }]);
    const s = setup(conn, () => snap);
    try {
      await s.indexer.runCycle();
      const v = s.indexer.volumes();
      assert.equal(v.get(7n), 10_000_000n);
      assert.equal(v.get(8n), 1_000_000n);
      assert.ok(!("houseTraded" in s.indexer)); // not part of the API
      // the price history starts after the trade that set the opening price; none in market 8
      assert.equal(s.indexer.openingTradeAt(7n), 1_796_083_200);
      assert.equal(s.indexer.openingTradeAt(8n), null);
    } finally {
      s.indexer.close();
    }
  });
});

// ---------------------------------------------------------------- profiles (2026-12-01)

describe("profiles: join date per wallet", () => {
  it("joinedAt is the first indexed block time", async () => {
    const alice = party();
    const conn = new FakeConn();
    conn.addSig("BUY_A", 500);
    conn.txs.set("BUY_A", buyTx(alice, 7n, 10_000_000n, 500));
    const snap = await snapshotOf([{ marketId: 7n }]);
    const s = setup(conn, () => snap);
    try {
      await s.indexer.runCycle();
      await s.indexer.runCycle();
      assert.equal(s.indexer.joinedAt(alice.owner.toBase58()), 1_796_083_200); // the buy tx block time (fixture)
      assert.equal(s.indexer.joinedAt(party().owner.toBase58()), null);
      const w = s.indexer.wallet(alice.owner.toBase58(), snap);
      assert.equal(w.find((x) => x.marketId === 7n)?.paid, 10_000_000n);
    } finally {
      s.indexer.close();
    }
  });
});

describe("config.excludedWallets: off the lists, but their trades count as traded volume", () => {
  it("an unlisted wallet's trade counts in volumes() and is never taken for the opening trade", async () => {
    const alice = party();
    const unlisted = party();
    const conn = new FakeConn();
    conn.addSig("BUY_U", 500);
    conn.txs.set("BUY_U", buyTx(unlisted, 7n, 300_000_000n, 500));
    conn.addSig("BUY_A", 510);
    conn.txs.set("BUY_A", buyTx(alice, 7n, 10_000_000n, 510));
    const snap = await snapshotOf([{ marketId: 7n }]);
    const s = setup(conn, () => snap, new TestClock(), undefined, [unlisted.owner]);
    try {
      await s.indexer.runCycle();
      assert.equal(s.indexer.volumes().get(7n), 310_000_000n);
      assert.equal(s.indexer.openingTradeAt(7n), null);
    } finally {
      s.indexer.close();
    }
  });
});
