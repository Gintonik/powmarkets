// Retention and the archive quota (docs/oracle.md §3.5 "Retention" D23, §4.8, O17). A body is deleted only when
// every market it is linked to is confirmed final by a fresh chain read in this run; any failed or unknown read,
// a failed market scan, a remembered market missing from the scan or a pinned market the scan does not return
// aborts the run with zero deletes. Ages use the run's minimum chain time, never wall time. Each delete is
// re-checked inside the archive's write transaction against every row of every source. Fetch rows, pins,
// revisions, series and alerts are never touched: only the raw body files go.
import { chmodSync, closeSync, existsSync, openSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { bodyPath } from "./archive.ts";
import type { Archive, FetchRow } from "./archive.ts";
import { NO_DATA_TIMEOUT_MS } from "./schedule.ts";

export const UNLINKED_KEEP_MS = 1_209_600_000; // 14 d
export const FINAL_KEEP_MS = 2_592_000_000; // 30 d
export const LINK_MARGIN_S = 345_600n; // 96 h

export type MarketStatus = "Created" | "Trading" | "Proposed" | "Disputed" | "Finalized";
const STATUSES: ReadonlySet<string> = new Set<MarketStatus>([
  "Created",
  "Trading",
  "Proposed",
  "Disputed",
  "Finalized",
]);

export interface MarketInfo {
  market: string;
  source_id: number;
  backup_id: number | null;
  window_start: bigint;
  window_end: bigint;
}
export type StatusRead =
  { ok: true; status: string; chain_now: bigint; dispute_deadline: bigint | null } | { ok: false };
export interface PruneDeps {
  archive: Archive;
  stateDir: string;
  signerIndex: number;
  sourceIds: readonly number[];
  now: () => number; // wall time: used for alert dates only
  scanMarkets: () => Promise<MarketInfo[] | null>;
  readClock: () => Promise<bigint>; // a fresh chain Clock read (unix s)
  readStatus: (market: string) => Promise<StatusRead>;
  pinMarkets: () => readonly string[]; // markets that own pins or series rows (e.g. PinStore.seriesMarkets)
  quotaBytes?: number;
}
export interface PruneReport {
  aborted:
    | null
    | "scan_failed"
    | "chain_read_failed"
    | "status_unknown"
    | "market_missing"
    | "pin_markets_failed"
    | "unscanned_market";
  deleted: string[];
  bytes_before: number;
  bytes_after: number;
  alerts: { kind: "archive_quota" | "prune_market_missing"; subject: string }[];
}

function openDb(stateDir: string): DatabaseSync {
  const p = join(stateDir, "prune.sqlite");
  closeSync(openSync(p, "a", 0o600));
  chmodSync(p, 0o600);
  const db = new DatabaseSync(p, { timeout: 10_000 });
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS final_seen (market TEXT PRIMARY KEY, at_ms INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS bodies_deleted (sha256 TEXT PRIMARY KEY, at_ms INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS seen_markets (market TEXT PRIMARY KEY, first_seen_ms INTEGER NOT NULL);
  `);
  for (const ext of ["-wal", "-shm"]) if (existsSync(p + ext)) chmodSync(p + ext, 0o600);
  return db;
}

function lookup(stateDir: string, sql: string, key: string): number | null {
  if (!existsSync(join(stateDir, "prune.sqlite"))) return null;
  const db = openDb(stateDir);
  try {
    const r = db.prepare(sql).get(key);
    return r === undefined ? null : (r["at_ms"] as number);
  } finally {
    db.close();
  }
}

export function finalSeenAt(stateDir: string, market: string): number | null {
  return lookup(stateDir, "SELECT at_ms FROM final_seen WHERE market = ?", market);
}
export function bodyDeletedAt(stateDir: string, sha256: string): number | null {
  return lookup(stateDir, "SELECT at_ms FROM bodies_deleted WHERE sha256 = ?", sha256);
}

const NO_DATA_TIMEOUT_S = BigInt(NO_DATA_TIMEOUT_MS / 1000);

/** Final at chain time `tSec`: Finalized; Proposed past its dispute deadline; Created/Trading past window_end + 72 h. */
function isFinal(
  r: { status: string; dispute_deadline: bigint | null },
  m: MarketInfo,
  tSec: bigint,
): boolean {
  switch (r.status) {
    case "Finalized":
      return true;
    case "Proposed":
      return r.dispute_deadline !== null && tSec >= r.dispute_deadline;
    case "Created":
    case "Trading":
      return tSec >= m.window_end + NO_DATA_TIMEOUT_S;
    default:
      return false; // Disputed
  }
}

function linked(row: FetchRow, m: MarketInfo): boolean {
  if (row.source_id !== m.source_id && row.source_id !== m.backup_id) return false;
  const lo = Number(m.window_start - LINK_MARGIN_S) * 1000;
  const hi = Number(m.window_end + LINK_MARGIN_S) * 1000;
  return row.fetched_at_ms >= lo && row.fetched_at_ms <= hi;
}

const bySha = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);

export async function runPrune(deps: PruneDeps): Promise<PruneReport> {
  if (typeof (deps as { pinMarkets?: unknown }).pinMarkets !== "function")
    throw new Error("runPrune: pinMarkets is required");
  const { archive, stateDir } = deps;
  const rows = deps.sourceIds.flatMap((id) => archive.listFetches(id));
  const sizeOf = (sha: string): number | null => {
    const p = bodyPath(stateDir, sha);
    return existsSync(p) ? statSync(p).size : null;
  };
  const stored = (): number => {
    let total = 0;
    for (const sha of new Set(rows.map((r) => r.body_sha256))) total += sizeOf(sha) ?? 0;
    return total;
  };
  const report: PruneReport = {
    aborted: null,
    deleted: [],
    bytes_before: stored(),
    bytes_after: 0,
    alerts: [],
  };
  const finish = (aborted: PruneReport["aborted"]): PruneReport => {
    report.aborted = aborted;
    report.bytes_after = stored();
    return report;
  };

  const markets = await deps.scanMarkets();
  if (markets === null) return finish("scan_failed");

  const db = openDb(stateDir);
  try {
    // Remember every market ever scanned (a later scan that drops one aborts the run).
    db.exec("BEGIN IMMEDIATE");
    for (const m of markets)
      db.prepare("INSERT OR IGNORE INTO seen_markets (market, first_seen_ms) VALUES (?, ?)").run(
        m.market,
        deps.now(),
      );
    db.exec("COMMIT");

    // Chain time of the run: the minimum of the Clock read and every status read.
    let clockSec: bigint;
    try {
      clockSec = await deps.readClock();
    } catch {
      return finish("chain_read_failed");
    }
    const reads = new Map<string, Extract<StatusRead, { ok: true }>>();
    for (const m of markets) {
      let r: StatusRead;
      try {
        r = await deps.readStatus(m.market);
      } catch {
        return finish("chain_read_failed");
      }
      if (!r.ok) return finish("chain_read_failed");
      reads.set(m.market, r);
    }
    for (const r of reads.values()) if (!STATUSES.has(r.status)) return finish("status_unknown");
    let tSec = clockSec;
    for (const r of reads.values()) if (r.chain_now < tSec) tSec = r.chain_now;
    const tMs = Number(tSec) * 1000;

    // Markets that were final more than 30 days ago (in an earlier run) may leave the scan.
    const gone = (market: string): boolean => {
      const s = db.prepare("SELECT at_ms FROM final_seen WHERE market = ?").get(market);
      return s !== undefined && (s["at_ms"] as number) + FINAL_KEEP_MS <= tMs;
    };
    const scanned = new Set(markets.map((m) => m.market));
    const missing = db
      .prepare("SELECT market FROM seen_markets ORDER BY market")
      .all()
      .map((r) => r["market"] as string)
      .filter((m) => !scanned.has(m) && !gone(m));
    if (missing.length > 0) {
      for (const m of missing)
        report.alerts.push({
          kind: "prune_market_missing",
          subject: `prune_market_missing:${deps.signerIndex}:${m}`,
        });
      return finish("market_missing");
    }
    let pinned: readonly string[];
    try {
      pinned = deps.pinMarkets();
    } catch {
      return finish("pin_markets_failed");
    }
    for (const m of pinned) if (!scanned.has(m) && !gone(m)) return finish("unscanned_market");

    // final_seen_at: the run's chain time at the first run that saw the market final; stored once.
    const finals = new Set<string>();
    const seen = new Map<string, number>();
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const m of markets) {
        const r = reads.get(m.market);
        if (r === undefined || !isFinal(r, m, tSec)) continue;
        finals.add(m.market);
        db.prepare("INSERT OR IGNORE INTO final_seen (market, at_ms) VALUES (?, ?)").run(
          m.market,
          tMs,
        );
      }
      for (const m of markets) {
        const s = db.prepare("SELECT at_ms FROM final_seen WHERE market = ?").get(m.market);
        if (s !== undefined) seen.set(m.market, s["at_ms"] as number);
      }
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }

    const linkedTo = (row: FetchRow): MarketInfo[] => markets.filter((m) => linked(row, m));
    // D23 for one row (any source): unlinked after 14 days; linked only when every market is final + 30 days.
    const rowAllows = (row: FetchRow): boolean => {
      const ms = linkedTo(row);
      if (ms.length === 0) return row.fetched_at_ms + UNLINKED_KEEP_MS <= tMs;
      return ms.every((m) => {
        const s = seen.get(m.market);
        return finals.has(m.market) && s !== undefined && s + FINAL_KEEP_MS <= tMs;
      });
    };

    const remove = (sha: string, allow: (rs: FetchRow[]) => boolean): boolean => {
      if (!archive.deleteBody(sha, tMs, allow)) return false;
      db.prepare("INSERT OR REPLACE INTO bodies_deleted (sha256, at_ms) VALUES (?, ?)").run(
        sha,
        tMs,
      );
      report.deleted.push(sha);
      return true;
    };

    // Present bodies named by the scanned sources' rows.
    const byBody = new Map<string, FetchRow[]>();
    for (const row of rows) {
      const list = byBody.get(row.body_sha256) ?? [];
      list.push(row);
      byBody.set(row.body_sha256, list);
    }
    const present = [...byBody.keys()].filter((sha) => sizeOf(sha) !== null).sort(bySha);
    const alive = new Set(present);
    for (const sha of present) if (remove(sha, (rs) => rs.every(rowAllows))) alive.delete(sha);

    // Quota (D23 amendment): only bodies all of whose rows are unlinked go early, oldest first.
    const quota = deps.quotaBytes;
    const total = (): number => [...alive].reduce((s, sha) => s + (sizeOf(sha) ?? 0), 0);
    if (quota !== undefined && total() > quota) {
      const date = new Date(deps.now()).toISOString().slice(0, 10);
      report.alerts.push({
        kind: "archive_quota",
        subject: `archive_quota:${deps.signerIndex}:${date}`,
      });
      const newest = (sha: string): number =>
        Math.max(...(byBody.get(sha) ?? []).map((r) => r.fetched_at_ms));
      const candidates = [...alive]
        .filter((sha) => (byBody.get(sha) ?? []).every((r) => linkedTo(r).length === 0))
        .sort((x, y) => newest(x) - newest(y) || bySha(x, y));
      for (const sha of candidates) {
        if (total() <= quota) break;
        if (remove(sha, (rs) => rs.every((r) => linkedTo(r).length === 0))) alive.delete(sha);
      }
    }
  } finally {
    db.close();
  }
  return finish(null);
}
