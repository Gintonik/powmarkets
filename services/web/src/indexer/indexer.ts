// docs/webapp.md §4.2–§4.5 and §13 ruling 4/5: the leaderboard indexer. Finalized reads only;
// idempotent; rebuildable from scratch (W11). Work goes oldest first in batches of ≤ 200 with the
// cursor saved after each batch, ≤ 300 getTransaction per cycle and ≤ 20 000 per UTC day.
import { rmSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { PublicKey, type Connection } from "@solana/web3.js";
import type { PowConfig } from "../../../common/src/config.ts";
import { openDb } from "../../../common/src/db.ts";
import type { PowCoder } from "../../../common/src/idl.ts";
import { silentLogger, type Logger } from "../../../common/src/log.ts";
import type { ChainSnapshot } from "../snapshot.ts";
import { extractFlows, type Flow, type FlowKind } from "./parse.ts";
import {
  closedResults,
  marketResults,
  seasonOf,
  type FinalMarket,
  type Holding,
  type MarketResult,
} from "./ledger.ts";

const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const PAGE = 1000;
const BATCH = 200;
const FETCH_CAP = 300;
const DAILY_BUDGET = 20_000;
const HOLDINGS_PER_CYCLE = 10;
const HOLDINGS_MAX_AGE_S = 600;

export interface IndexerDeps {
  connection: Connection;
  config: PowConfig;
  coder: PowCoder;
  dbPath: string;
  rps?: number;
  now?: () => number;
  logger?: Logger;
  snapshot: () => ChainSnapshot | null;
}

export interface IndexCycle {
  finalizedSlot: number;
  newSignatures: number;
  stored: number;
  failed: number;
  unsupportedCpi: number;
  holdingsSnapshots: number;
  indexedThroughSlot: number;
  /** false when the cycle stopped early (cap, budget, unknown market, missing tx): retried next cycle */
  complete: boolean;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS txs (signature TEXT PRIMARY KEY, slot INTEGER NOT NULL, block_time INTEGER,
  failed INTEGER NOT NULL, unsupported_cpi INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS flows (signature TEXT NOT NULL, ix_index INTEGER NOT NULL, market_id TEXT NOT NULL,
  owner TEXT NOT NULL, kind TEXT NOT NULL, amount TEXT NOT NULL, ix TEXT NOT NULL, slot INTEGER NOT NULL,
  PRIMARY KEY (signature, ix_index, owner, kind));
CREATE INDEX IF NOT EXISTS flows_market ON flows(market_id, slot);
CREATE INDEX IF NOT EXISTS flows_owner ON flows(owner);
CREATE TABLE IF NOT EXISTS holdings (market_id TEXT NOT NULL, owner TEXT NOT NULL, yes TEXT NOT NULL,
  no TEXT NOT NULL, lp TEXT NOT NULL, slot INTEGER NOT NULL, PRIMARY KEY (market_id, owner));
CREATE TABLE IF NOT EXISTS holdings_meta (market_id TEXT PRIMARY KEY, slot INTEGER NOT NULL,
  taken_at INTEGER NOT NULL, final INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS holdings_next (market_id TEXT NOT NULL, owner TEXT NOT NULL, yes TEXT NOT NULL,
  no TEXT NOT NULL, lp TEXT NOT NULL, slot INTEGER NOT NULL, PRIMARY KEY (market_id, owner));
CREATE TABLE IF NOT EXISTS holdings_next_meta (market_id TEXT PRIMARY KEY, slot INTEGER NOT NULL,
  taken_at INTEGER NOT NULL, final INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS leaderboard (season TEXT NOT NULL, owner TEXT NOT NULL, profit TEXT NOT NULL,
  powder_mm INTEGER NOT NULL, bets INTEGER NOT NULL, right INTEGER NOT NULL, computed_at INTEGER NOT NULL,
  PRIMARY KEY (season, owner));
`;

export interface LeaderRow {
  owner: string;
  profit: bigint;
  powderMm: number;
  bets: number;
  right: number;
  computedAt: number;
}

interface Settled {
  key: string;
  fm: FinalMarket;
  results: MarketResult[];
}

/** Role wallets (admin, faucet, keeper, mint authority, relay, signers): never listed, and their trades never count
 *  as traded volume (the house may trade once to set a market's opening price, §4.5). */
export function roleWallets(config: PowConfig): Set<string> {
  const keys: (PublicKey | undefined)[] = [
    config.admin,
    config.faucetWallet,
    config.keeper,
    config.powusdMintAuthority,
    config.relay,
    ...config.oracleSigners,
  ];
  return new Set(keys.filter((k): k is PublicKey => k !== undefined).map((k) => k.toBase58()));
}

/** Wallets that are never listed (§4.5): the role wallets plus config.excludedWallets. The extra wallets trade like
 *  anyone, so their trades still count as traded volume; they are only kept off the leaderboard and profiles. */
export function excludedWallets(config: PowConfig): Set<string> {
  const out = roleWallets(config);
  for (const k of config.excludedWallets ?? []) out.add(k.toBase58());
  return out;
}

function finalMarket(id: bigint, s: ChainSnapshot): FinalMarket | null {
  const m = s.markets.get(id)?.account;
  if (!m || m.status !== "Finalized" || m.outcome === null) return null;
  return {
    marketId: id,
    outcome: m.outcome,
    y: m.y,
    n: m.n,
    totalShares: m.total_shares,
    reportValueMm: m.report_value_mm,
    thresholdMm: m.threshold_mm,
    windowEnd: Number(m.window_end),
  };
}

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export function createIndexer(deps: IndexerDeps) {
  const { connection, config, coder } = deps;
  const now = deps.now ?? Date.now;
  const logger = deps.logger ?? silentLogger;
  const gapMs = Math.ceil(1000 / (deps.rps ?? 5));
  const excluded = excludedWallets(config);
  const roles = roleWallets(config);
  let db: DatabaseSync = open();
  let running: Promise<IndexCycle> | null = null;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let lastFetchMs = 0;
  let budgetLoggedDay: string | null = null;

  // in-memory, per cycle (§13 ruling 5)
  let known = new Map<bigint, string>(); // market → state key, to find changed markets
  let settledCache = new Map<bigint, Settled>();
  let closedCache = new Map<bigint, { key: string; results: MarketResult[] }>();
  let volumesCache: Map<bigint, bigint> | null = null;
  let boardCache = new Map<string, LeaderRow[]>();
  let generation = 0;

  function open(): DatabaseSync {
    const d = openDb(deps.dbPath);
    // The index is rebuildable from chain: WAL + NORMAL keeps per-transaction commits cheap.
    d.exec("PRAGMA synchronous = NORMAL");
    d.exec(SCHEMA);
    // Indexes made before finished bets (2026-12-02) only ever snapshotted Finalized markets: their rows are
    // settlement snapshots, hence DEFAULT 1.
    for (const t of ["holdings_meta", "holdings_next_meta"]) {
      const cols = d.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[];
      if (!cols.some((c) => c.name === "final"))
        d.exec(`ALTER TABLE ${t} ADD COLUMN final INTEGER NOT NULL DEFAULT 1`);
    }
    return d;
  }

  const getMeta = (k: string): string | null =>
    (db.prepare("SELECT value FROM meta WHERE key = ?").get(k) as { value: string } | undefined)
      ?.value ?? null;
  const setMeta = (k: string, v: string): void => {
    db.prepare(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(k, v);
  };
  function tx<T>(f: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const r = f();
      db.exec("COMMIT");
      return r;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  const through = (): number => Number(getMeta("indexed_through_slot") ?? "0");

  function flowsOf(marketId: bigint, maxSlot: number): Flow[] {
    const rows = db
      .prepare(
        "SELECT signature, ix_index, owner, kind, amount, ix, slot FROM flows WHERE market_id = ? AND slot <= ?",
      )
      .all(marketId.toString(), maxSlot) as {
      signature: string;
      ix_index: number;
      owner: string;
      kind: string;
      amount: string;
      ix: string;
      slot: number;
    }[];
    return rows.map((r) => ({
      signature: r.signature,
      ixIndex: r.ix_index,
      marketId,
      owner: r.owner,
      kind: r.kind as FlowKind,
      amount: BigInt(r.amount),
      ix: r.ix,
      slot: r.slot,
    }));
  }

  function holdingsSlot(marketId: bigint): number | null {
    return holdingsMeta(marketId)?.slot ?? null;
  }
  /** The live snapshot's slot and whether it was taken after the market finalized (a settlement snapshot). */
  function holdingsMeta(marketId: bigint): { slot: number; final: boolean } | null {
    const m = db
      .prepare("SELECT slot, final FROM holdings_meta WHERE market_id = ?")
      .get(marketId.toString()) as { slot: number; final: number } | undefined;
    return m ? { slot: m.slot, final: m.final === 1 } : null;
  }
  /** Whether a settlement snapshot exists, live or staged. */
  function hasFinalSnapshot(marketId: bigint): boolean {
    const id = marketId.toString();
    return (
      db
        .prepare(
          "SELECT 1 AS x FROM holdings_meta WHERE market_id = ? AND final = 1 UNION ALL SELECT 1 AS x FROM holdings_next_meta WHERE market_id = ? AND final = 1",
        )
        .get(id, id) !== undefined
    );
  }

  function holdingsOf(marketId: bigint): Holding[] {
    const rows = db
      .prepare("SELECT owner, yes, no, lp FROM holdings WHERE market_id = ?")
      .all(marketId.toString()) as { owner: string; yes: string; no: string; lp: string }[];
    return rows.map((r) => ({
      owner: r.owner,
      yes: BigInt(r.yes),
      no: BigInt(r.no),
      lp: BigInt(r.lp),
    }));
  }

  /**
   * Settled results of one market (null unless a settlement snapshot exists and the flows are indexed to it).
   * A snapshot taken while the market still traded is never used here.
   */
  function settled(id: bigint, s: ChainSnapshot): Settled | null {
    const fm = finalMarket(id, s);
    const hm = holdingsMeta(id);
    if (!fm || hm === null || !hm.final || through() < hm.slot) return null;
    const hs = hm.slot;
    const key = `${hs}|${fm.outcome}`;
    const c = settledCache.get(id);
    if (c?.key === key) return c;
    const r = {
      key,
      fm,
      results: marketResults(flowsOf(id, hs), holdingsOf(id), hs, fm, excluded),
    };
    settledCache.set(id, r);
    return r;
  }

  /** Positions sold off in full on a market without settled results yet (finished bets). */
  function closed(id: bigint): MarketResult[] {
    const hs = holdingsSlot(id);
    if (hs === null || through() < hs) return [];
    const key = `${hs}`;
    const c = closedCache.get(id);
    if (c?.key === key) return c.results;
    const results = closedResults(flowsOf(id, hs), holdingsOf(id), hs, id, excluded);
    closedCache.set(id, { key, results });
    return results;
  }

  /** Finished bets of one market: settled results, else the positions already sold off in full. */
  function finished(id: bigint, s: ChainSnapshot): MarketResult[] {
    return settled(id, s)?.results ?? closed(id);
  }

  function recomputeSeason(seasonId: string, s: ChainSnapshot): void {
    const acc = new Map<string, LeaderRow>();
    const t = Math.floor(now() / 1000);
    for (const [id, { account }] of s.markets) {
      if (seasonOf(Number(account.window_end)).id !== seasonId) continue;
      for (const x of finished(id, s)) {
        const row = acc.get(x.owner) ?? {
          owner: x.owner,
          profit: 0n,
          powderMm: 0,
          bets: 0,
          right: 0,
          computedAt: t,
        };
        row.profit += x.profit;
        row.powderMm += x.powderMm;
        row.bets += 1;
        if (x.profit > 0n) row.right += 1;
        acc.set(x.owner, row);
      }
    }
    tx(() => {
      db.prepare("DELETE FROM leaderboard WHERE season = ?").run(seasonId);
      const ins = db.prepare(
        "INSERT INTO leaderboard (season, owner, profit, powder_mm, bets, right, computed_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      for (const r of acc.values())
        ins.run(seasonId, r.owner, r.profit.toString(), r.powderMm, r.bets, r.right, t);
    });
    boardCache.set(seasonId, [...acc.values()]);
  }

  async function snapshotHoldings(
    id: bigint,
    market: PublicKey,
    minSlot: number,
    finalized: boolean,
  ): Promise<boolean> {
    const mints = ["yes", "no", "lp"].map(
      (seed) =>
        PublicKey.findProgramAddressSync(
          [Buffer.from(seed), market.toBuffer()],
          config.programId,
        )[0],
    );
    const per = new Map<string, Holding>();
    let slot = Number.MAX_SAFE_INTEGER;
    for (const [i, mint] of mints.entries()) {
      const res = (await connection.getProgramAccounts(TOKEN_PROGRAM, {
        commitment: "finalized",
        withContext: true,
        filters: [{ dataSize: 165 }, { memcmp: { offset: 0, bytes: mint.toBase58() } }],
      })) as unknown as { context: { slot: number }; value: { account: { data: Buffer } }[] };
      slot = Math.min(slot, res.context.slot);
      for (const a of res.value) {
        const data = a.account.data;
        const owner = new PublicKey(data.subarray(32, 64));
        if (owner.equals(market)) continue;
        const amount = data.readBigUInt64LE(64);
        const k = owner.toBase58();
        const h = per.get(k) ?? { owner: k, yes: 0n, no: 0n, lp: 0n };
        if (i === 0) h.yes += amount;
        else if (i === 1) h.no += amount;
        else h.lp += amount;
        per.set(k, h);
      }
    }
    if (slot < minSlot) return false; // older than the finalization we saw: retry next cycle
    // §13 ruling 4b: staged; it replaces the live snapshot once indexed_through_slot ≥ slot.
    tx(() => {
      db.prepare("DELETE FROM holdings_next WHERE market_id = ?").run(id.toString());
      const ins = db.prepare(
        "INSERT INTO holdings_next (market_id, owner, yes, no, lp, slot) VALUES (?, ?, ?, ?, ?, ?)",
      );
      for (const h of per.values())
        if (h.yes + h.no + h.lp > 0n)
          ins.run(id.toString(), h.owner, h.yes.toString(), h.no.toString(), h.lp.toString(), slot);
      db.prepare(
        "INSERT INTO holdings_next_meta (market_id, slot, taken_at, final) VALUES (?, ?, ?, ?) ON CONFLICT(market_id) DO UPDATE SET slot = excluded.slot, taken_at = excluded.taken_at, final = excluded.final",
      ).run(id.toString(), slot, Math.floor(now() / 1000), finalized ? 1 : 0);
    });
    return true;
  }

  /** Promotes staged snapshots whose slot the index has reached. */
  function swapHoldings(): void {
    const ready = db
      .prepare("SELECT market_id, slot, taken_at, final FROM holdings_next_meta WHERE slot <= ?")
      .all(through()) as { market_id: string; slot: number; taken_at: number; final: number }[];
    for (const r of ready)
      tx(() => {
        db.prepare("DELETE FROM holdings WHERE market_id = ?").run(r.market_id);
        db.prepare(
          "INSERT INTO holdings SELECT market_id, owner, yes, no, lp, slot FROM holdings_next WHERE market_id = ?",
        ).run(r.market_id);
        db.prepare(
          "INSERT INTO holdings_meta (market_id, slot, taken_at, final) VALUES (?, ?, ?, ?) ON CONFLICT(market_id) DO UPDATE SET slot = excluded.slot, taken_at = excluded.taken_at, final = excluded.final",
        ).run(r.market_id, r.slot, r.taken_at, r.final);
        db.prepare("DELETE FROM holdings_next WHERE market_id = ?").run(r.market_id);
        db.prepare("DELETE FROM holdings_next_meta WHERE market_id = ?").run(r.market_id);
      });
  }

  function lastTakenAt(id: bigint): number | null {
    const r = db
      .prepare(
        "SELECT MAX(taken_at) AS t FROM (SELECT taken_at FROM holdings_meta WHERE market_id = ? UNION ALL SELECT taken_at FROM holdings_next_meta WHERE market_id = ?)",
      )
      .get(id.toString(), id.toString()) as { t: number | null };
    return r.t;
  }

  // ---- daily fetch budget (persisted, per UTC day)
  function budgetLeft(): number {
    const day = utcDay(now());
    if (getMeta("budget_day") !== day) return DAILY_BUDGET;
    return DAILY_BUDGET - Number(getMeta("budget_used") ?? "0");
  }
  function spendBudget(): void {
    const day = utcDay(now());
    const used = getMeta("budget_day") === day ? Number(getMeta("budget_used") ?? "0") : 0;
    tx(() => {
      setMeta("budget_day", day);
      setMeta("budget_used", String(used + 1));
    });
  }

  async function cycle(): Promise<IndexCycle> {
    const s = deps.snapshot();
    const out: IndexCycle = {
      finalizedSlot: 0,
      newSignatures: 0,
      stored: 0,
      failed: 0,
      unsupportedCpi: 0,
      holdingsSnapshots: 0,
      indexedThroughSlot: through(),
      complete: false,
    };
    if (!s) return out; // market ids come from the chain snapshot
    const byAddress = new Map(
      [...s.markets.entries()].map(([id, m]) => [m.address.toBase58(), id]),
    );
    const marketIdOf = (m: PublicKey): bigint | null => byAddress.get(m.toBase58()) ?? null;
    const changed = new Set<bigint>();

    const F = await connection.getSlot("finalized");
    out.finalizedSlot = F;
    const cursor = getMeta("cursor");
    const sigs: { signature: string; slot: number; err: unknown }[] = [];
    let before: string | undefined;
    for (;;) {
      const page = await connection.getSignaturesForAddress(
        config.programId,
        { limit: PAGE, ...(before ? { before } : {}), ...(cursor ? { until: cursor } : {}) },
        "finalized",
      );
      for (const p of page) sigs.push({ signature: p.signature, slot: p.slot, err: p.err });
      if (page.length < PAGE) break;
      before = page[page.length - 1]?.signature;
      if (stopped) return out;
    }
    sigs.reverse(); // oldest first
    out.newSignatures = sigs.length;

    const has = db.prepare("SELECT 1 AS x FROM txs WHERE signature = ?");
    const insTx = db.prepare(
      "INSERT OR IGNORE INTO txs (signature, slot, block_time, failed, unsupported_cpi) VALUES (?, ?, ?, ?, ?)",
    );
    const insFlow = db.prepare(
      "INSERT OR IGNORE INTO flows (signature, ix_index, market_id, owner, kind, amount, ix, slot) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    let fetches = 0;
    let halted = false;
    let lastDone: { signature: string; slot: number } | null = null;
    const saveCursor = (): void => {
      if (!lastDone) return;
      const d = lastDone;
      tx(() => {
        setMeta("cursor", d.signature);
        setMeta("indexed_through_slot", String(Math.max(through(), d.slot - 1)));
      });
    };

    for (let b = 0; b < sigs.length && !halted; b += BATCH) {
      for (const sig of sigs.slice(b, b + BATCH)) {
        if (stopped) return out;
        if (has.get(sig.signature)) {
          lastDone = sig;
          continue;
        }
        if (sig.err !== null && sig.err !== undefined) {
          // §13 ruling 4d: a failed signature is stored without getTransaction.
          insTx.run(sig.signature, sig.slot, null, 1, 0);
          out.stored++;
          out.failed++;
          lastDone = sig;
          continue;
        }
        if (fetches >= FETCH_CAP) {
          halted = true;
          break;
        }
        if (budgetLeft() <= 0) {
          const day = utcDay(now());
          if (budgetLoggedDay !== day) {
            budgetLoggedDay = day;
            logger.warn("index_budget", { day, budget: DAILY_BUDGET });
          }
          halted = true;
          break;
        }
        const wait = lastFetchMs + gapMs - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        lastFetchMs = Date.now();
        fetches++;
        spendBudget();
        const t = await connection.getParsedTransaction(sig.signature, {
          commitment: "finalized",
          maxSupportedTransactionVersion: 0,
        });
        if (!t) {
          halted = true;
          break;
        }
        const r = extractFlows(t, sig.signature, {
          programId: config.programId,
          usdcMint: config.powusdMint,
          coder,
          marketIdOf,
        });
        if (r.unknownMarket) {
          // §13 ruling 4c: never stored; retried once the market is known.
          logger.warn("index_unknown_market", { signature: sig.signature });
          halted = true;
          break;
        }
        if (r.unsupportedCpi) logger.warn("index_unsupported_cpi", { signature: sig.signature });
        tx(() => {
          insTx.run(
            sig.signature,
            t.slot,
            t.blockTime ?? null,
            r.failed ? 1 : 0,
            r.unsupportedCpi ? 1 : 0,
          );
          for (const f of r.flows) {
            insFlow.run(
              f.signature,
              f.ixIndex,
              f.marketId.toString(),
              f.owner,
              f.kind,
              f.amount.toString(),
              f.ix,
              f.slot,
            );
            changed.add(f.marketId);
          }
        });
        out.stored++;
        if (r.failed) out.failed++;
        if (r.unsupportedCpi) out.unsupportedCpi++;
        lastDone = sig;
      }
      saveCursor(); // after every batch (and on an early stop)
    }
    if (!halted) {
      const newest = sigs[sigs.length - 1];
      tx(() => {
        if (newest) setMeta("cursor", newest.signature);
        setMeta("indexed_through_slot", String(Math.max(through(), F)));
      });
      out.complete = true;
    }
    out.indexedThroughSlot = through();
    if (changed.size > 0) {
      volumesCache = null;
    }

    // holdings snapshots of every market that can hold positions (finished bets need the trading ones too):
    // a Finalized market without a settlement snapshot first, then missing ones, then the oldest; ≤ 10 per cycle
    const nowS = Math.floor(now() / 1000);
    const due: { id: bigint; takenAt: number }[] = [];
    for (const [id, { account }] of s.markets) {
      if (account.status === "Created") continue;
      const t = lastTakenAt(id);
      if (account.status === "Finalized" && !hasFinalSnapshot(id)) due.push({ id, takenAt: -2 });
      else if (t === null || nowS - t >= HOLDINGS_MAX_AGE_S) due.push({ id, takenAt: t ?? -1 });
    }
    due.sort((a, b) => a.takenAt - b.takenAt);
    for (const d of due.slice(0, HOLDINGS_PER_CYCLE)) {
      if (stopped) return out;
      const m = s.markets.get(d.id);
      if (!m) continue;
      try {
        const fin = m.account.status === "Finalized";
        if (
          await snapshotHoldings(
            d.id,
            m.address,
            fin ? (s.finalizedSeenSlot.get(d.id) ?? 0) : 0,
            fin,
          )
        )
          out.holdingsSnapshots++;
      } catch (e) {
        logger.warn("holdings_snapshot_failed", {
          market_id: d.id,
          error: e instanceof Error ? e.name : "error",
        });
      }
    }
    swapHoldings();

    // §13 ruling 4a: recompute every season with a changed market (settled, or with finished bets)
    const seasons = new Set<string>();
    for (const [id, { account }] of s.markets) {
      if (account.status === "Created") continue;
      const hm = holdingsMeta(id);
      const key = `${account.status}|${hm?.slot ?? "-"}|${hm?.final ?? "-"}|${hm !== null && through() >= hm.slot}|${account.outcome ?? "-"}`;
      if (changed.has(id) || known.get(id) !== key) {
        known.set(id, key);
        settledCache.delete(id);
        closedCache.delete(id);
        seasons.add(seasonOf(Number(account.window_end)).id);
      }
    }
    for (const season of seasons) recomputeSeason(season, s);
    generation++;
    return out;
  }

  function runCycle(): Promise<IndexCycle> {
    running ??= cycle().finally(() => {
      running = null;
    });
    return running;
  }

  function resetCaches(): void {
    known = new Map();
    settledCache = new Map();
    closedCache = new Map();
    volumesCache = null;
    boardCache = new Map();
  }

  return {
    runCycle,
    async rebuild(): Promise<void> {
      if (running) await running.catch(() => undefined);
      db.close();
      for (const ext of ["", "-wal", "-shm"]) rmSync(deps.dbPath + ext, { force: true });
      db = open();
      resetCaches(); // every season is recomputed by the next cycle
      await runCycle();
    },
    start(intervalS: number): void {
      stopped = false;
      const tick = (): void => {
        timer = setTimeout(() => {
          runCycle()
            .catch((e: unknown) => {
              logger.warn("index_cycle_failed", { error: e instanceof Error ? e.name : "error" });
            })
            .finally(() => {
              if (!stopped) tick();
            });
        }, intervalS * 1000);
      };
      tick();
    },
    async stop(): Promise<void> {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      if (running) await running.catch(() => undefined);
    },
    close(): void {
      db.close();
    },

    // ---- reads for the API (§4.7), served from per-cycle caches
    /** Increments after every cycle; lets callers cache derived JSON. */
    generation: (): number => generation,
    indexedThroughSlot: (): number | null => {
      const v = getMeta("indexed_through_slot");
      return v === null ? null : Number(v);
    },
    leaderboard(season: string): LeaderRow[] {
      const c = boardCache.get(season);
      if (c) return c;
      const rows = db
        .prepare(
          "SELECT owner, profit, powder_mm, bets, right, computed_at FROM leaderboard WHERE season = ?",
        )
        .all(season) as {
        owner: string;
        profit: string;
        powder_mm: number;
        bets: number;
        right: number;
        computed_at: number;
      }[];
      const out = rows.map((r) => ({
        owner: r.owner,
        profit: BigInt(r.profit),
        powderMm: r.powder_mm,
        bets: r.bets,
        right: r.right,
        computedAt: r.computed_at,
      }));
      boardCache.set(season, out);
      return out;
    },
    seasons(): string[] {
      return (
        db.prepare("SELECT DISTINCT season FROM leaderboard").all() as { season: string }[]
      ).map((r) => r.season);
    },
    /** Σ volume flows per market (micro-USDC), cached until new flows arrive. Trades by the role
     *  wallets (admin, faucet, keeper, relay, signers: config/devnet.json) never count: the house
     *  may trade once to set a market's opening price (§4.5). */
    volumes(): Map<bigint, bigint> {
      if (volumesCache) return volumesCache;
      const out = new Map<bigint, bigint>();
      for (const r of db
        .prepare("SELECT market_id, owner, amount FROM flows WHERE kind = 'volume'")
        .all() as { market_id: string; owner: string; amount: string }[]) {
        if (roles.has(r.owner)) continue;
        const id = BigInt(r.market_id);
        out.set(id, (out.get(id) ?? 0n) + BigInt(r.amount));
      }
      volumesCache = out;
      return out;
    },
    /** Block time (unix s) of the last role-wallet trade in a market before anyone else traded there: the trade that
     *  set its opening price (§4.5), or null. Same role wallets as volumes(); the price history starts after it. */
    openingTradeAt(marketId: bigint): number | null {
      let at: number | null = null;
      for (const r of db
        .prepare(
          `SELECT f.owner, t.block_time AS t FROM flows f JOIN txs t ON t.signature = f.signature
           WHERE f.market_id = ? AND f.kind = 'volume' ORDER BY f.slot, f.ix_index`,
        )
        .all(marketId.toString()) as { owner: string; t: number | null }[]) {
        if (!roles.has(r.owner)) break;
        if (r.t !== null) at = Math.max(at ?? 0, r.t);
      }
      return at;
    },
    /** Unix seconds of the wallet's first indexed trade or claim (block time), or null. */
    joinedAt(owner: string): number | null {
      const r = db
        .prepare(
          "SELECT MIN(t.block_time) AS t FROM flows f JOIN txs t ON t.signature = f.signature WHERE f.owner = ?",
        )
        .get(owner) as { t: number | null } | undefined;
      return r?.t ?? null;
    },
    /** Per market of one wallet: paid/received, and the settled result when known. */
    wallet(owner: string, s: ChainSnapshot | null) {
      const rows = db
        .prepare("SELECT market_id, kind, amount FROM flows WHERE owner = ?")
        .all(owner) as { market_id: string; kind: string; amount: string }[];
      const per = new Map<bigint, { paid: bigint; received: bigint }>();
      for (const r of rows) {
        const id = BigInt(r.market_id);
        const e = per.get(id) ?? { paid: 0n, received: 0n };
        if (r.kind === "paid") e.paid += BigInt(r.amount);
        if (r.kind === "received") e.received += BigInt(r.amount);
        per.set(id, e);
      }
      for (const r of db.prepare("SELECT market_id FROM holdings WHERE owner = ?").all(owner) as {
        market_id: string;
      }[]) {
        const id = BigInt(r.market_id);
        if (!per.has(id)) per.set(id, { paid: 0n, received: 0n });
      }
      return [...per.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([id, e]) => {
          const r = s ? settled(id, s) : null;
          const mine = r?.results.find((x) => x.owner === owner) ?? null;
          return {
            marketId: id,
            paid: e.paid,
            received: e.received,
            settled: r !== null,
            profit: r ? (mine?.profit ?? e.received - e.paid) : null,
            heldYes: r ? (mine?.heldYes ?? false) : null,
          };
        });
    },
  };
}

export type Indexer = ReturnType<typeof createIndexer>;
