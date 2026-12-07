// docs/webapp.md §3.2: the chain snapshot shared by every market route, plus price points.
import type { DatabaseSync } from "node:sqlite";
import { PublicKey, type Connection } from "@solana/web3.js";
import bs58 from "bs58";
import type { PowConfig } from "../../common/src/config.ts";
import type { PowCoder } from "../../common/src/idl.ts";
import { silentLogger, type Logger } from "../../common/src/log.ts";
import type { ConfigAccount, MarketAccount } from "../../common/src/types.ts";

export const CLOCK_SYSVAR = new PublicKey("SysvarC1ock11111111111111111111111111111111");
const STALE_MS = 60_000;
const POINT_GAP_S = 60;

export interface ChainSnapshot {
  chainNow: bigint;
  slot: number;
  paused: boolean;
  config: ConfigAccount;
  markets: Map<bigint, { address: PublicKey; account: MarketAccount }>;
  fetchedAtMs: number;
  /** First snapshot slot at which each market was seen Finalized (for holdings snapshots, §4.5). */
  finalizedSeenSlot: Map<bigint, number>;
}

/** ≤ 1 point per market per 60 s; the last change in a minute wins (replaces the last point). */
export function shouldRecordPricePoint(
  last: { t: number; y: bigint; n: bigint } | null,
  next: { t: number; y: bigint; n: bigint },
): "insert" | "replace" | "skip" {
  if (last === null) return "insert";
  if (last.y === next.y && last.n === next.n) return "skip";
  return next.t - last.t < POINT_GAP_S ? "replace" : "insert";
}

export function configPda(programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("config")], programId)[0];
}

export function priceYesBps(y: bigint, n: bigint): number | null {
  return y + n === 0n ? null : Number((n * 10_000n) / (y + n));
}

export function initPriceTables(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS price_points (
    market_id TEXT NOT NULL,
    t INTEGER NOT NULL,
    y TEXT NOT NULL,
    n TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS price_points_market ON price_points(market_id, t);`);
}

/** Stored points of one market, oldest first, as [t, price_yes_bps]. */
/**
 * Stored points of one market, oldest first, as [t, price_yes_bps], evenly thinned in SQL to at most
 * `max` points (the first and the last always kept).
 */
export function pricePoints(db: DatabaseSync, marketId: bigint, max = 499): [number, number][] {
  const k = Math.max(2, max);
  const rows = db
    .prepare(
      `WITH p AS (
         SELECT t, y, n, ROW_NUMBER() OVER (ORDER BY t, rowid) - 1 AS i, COUNT(*) OVER () AS c
         FROM price_points WHERE market_id = ?)
       SELECT t, y, n FROM p
       WHERE c <= ? OR i = c - 1 OR i = 0
          OR (i * (? - 2)) / (c - 1) <> ((i - 1) * (? - 2)) / (c - 1)
       ORDER BY i`,
    )
    .all(marketId.toString(), k, k, k) as { t: number; y: string; n: string }[];
  const out: [number, number][] = [];
  for (const r of rows) {
    const p = priceYesBps(BigInt(r.y), BigInt(r.n));
    if (p !== null) out.push([r.t, p]);
  }
  return out;
}

/** The first stored price of a market polled after unix second `t`, or null. */
export function firstPriceAfter(db: DatabaseSync, marketId: bigint, t: number): number | null {
  const r = db
    .prepare(
      "SELECT y, n FROM price_points WHERE market_id = ? AND t > ? ORDER BY t, rowid LIMIT 1",
    )
    .get(marketId.toString(), t) as { y: string; n: string } | undefined;
  return r ? priceYesBps(BigInt(r.y), BigInt(r.n)) : null;
}

/**
 * The price history the site draws, from `t0` (when the market was first seen). It starts at the seed price; or, when a
 * role-wallet trade set the opening price (`opening`), at that price, without the points before it
 * (the chart opens where the market opened, no jump, no gap).
 */
export function priceHistory(
  points: [number, number][],
  t0: number,
  seedBps: number,
  opening: { at: number; bps: number } | null,
): [number, number][] {
  if (!opening) return [[t0, seedBps], ...points];
  return [[t0, opening.bps], ...points.filter(([t]) => t > opening.at)];
}

export function createSnapshotPoller(deps: {
  connection: Connection;
  config: PowConfig;
  coder: PowCoder;
  db: DatabaseSync;
  now?: () => number;
  logger?: Logger;
}) {
  const { connection, config, coder, db } = deps;
  const now = deps.now ?? Date.now;
  const logger = deps.logger ?? silentLogger;
  const cfgAddr = configPda(config.programId);
  const marketDisc = bs58.encode(coder.accountDiscriminator("Market"));
  const badAccounts = new Set<string>();
  const finalizedSeenSlot = new Map<bigint, number>();
  let snap: ChainSnapshot | null = null;
  initPriceTables(db);

  const lastPoint = db.prepare(
    "SELECT rowid AS id, t, y, n FROM price_points WHERE market_id = ? ORDER BY t DESC, rowid DESC LIMIT 1",
  );
  const insertPoint = db.prepare(
    "INSERT INTO price_points (market_id, t, y, n) VALUES (?, ?, ?, ?)",
  );
  const replacePoint = db.prepare("UPDATE price_points SET y = ?, n = ? WHERE rowid = ?");

  function recordPrice(id: bigint, t: number, y: bigint, n: bigint): void {
    if (y + n === 0n) return;
    const row = lastPoint.get(id.toString()) as
      { id: number; t: number; y: string; n: string } | undefined;
    const last = row ? { t: row.t, y: BigInt(row.y), n: BigInt(row.n) } : null;
    const what = shouldRecordPricePoint(last, { t, y, n });
    if (what === "insert") insertPoint.run(id.toString(), t, y.toString(), n.toString());
    else if (what === "replace" && row) replacePoint.run(y.toString(), n.toString(), row.id);
  }

  async function pollOnce(): Promise<ChainSnapshot> {
    const accounts = await connection.getProgramAccounts(config.programId, {
      commitment: "confirmed",
      filters: [{ memcmp: { offset: 0, bytes: marketDisc } }],
    });
    const multi = await connection.getMultipleAccountsInfoAndContext([cfgAddr, CLOCK_SYSVAR], {
      commitment: "confirmed",
    });
    const [cfgInfo, clockInfo] = multi.value;
    if (!cfgInfo || !clockInfo || clockInfo.data.length < 40)
      throw new Error("config or clock account missing");
    const cfgAccount = coder.decodeConfig(cfgInfo.data);
    const chainNow = clockInfo.data.readBigInt64LE(32);
    const slot = multi.context.slot;

    const markets = new Map<bigint, { address: PublicKey; account: MarketAccount }>();
    for (const a of accounts) {
      try {
        const account = coder.decodeMarket(a.account.data);
        markets.set(account.market_id, { address: a.pubkey, account });
      } catch {
        const k = a.pubkey.toBase58();
        if (!badAccounts.has(k)) {
          badAccounts.add(k);
          logger.warn("market_decode_failed", { address: k });
        }
      }
    }
    const t = Number(chainNow);
    db.exec("BEGIN");
    try {
      for (const [id, { account }] of markets) {
        recordPrice(id, t, account.y, account.n);
        if (account.status === "Finalized" && !finalizedSeenSlot.has(id))
          finalizedSeenSlot.set(id, slot);
      }
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    snap = {
      chainNow,
      slot,
      paused: cfgAccount.paused,
      config: cfgAccount,
      markets,
      fetchedAtMs: now(),
      finalizedSeenSlot,
    };
    return snap;
  }

  return {
    pollOnce,
    current: (): ChainSnapshot | null => snap,
    isStale: (): boolean => snap === null || now() - snap.fetchedAtMs > STALE_MS,
  };
}

export type SnapshotPoller = ReturnType<typeof createSnapshotPoller>;
