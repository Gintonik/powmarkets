// SQLite store of the inbox (docs/oracle.md §14.4): submissions, blocks, heartbeats, market_links,
// alerts (deduplicated like docs/services.md §2.4), plus the persisted nonce and rate-limit state.
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { InboxAlert, Notifier } from "./notify.ts";
import type { BlockType, ParseError, ParseResult } from "./powscout.ts";

export type SubmissionSource = "form" | "json" | "relayed";

export interface NewSubmission {
  sender: string;
  source: SubmissionSource;
  form: string | null;
  note: string | null;
  received_at: number;
  body: string;
  result: ParseResult;
}

export interface StoredSubmission {
  id: number;
  sender: string;
  source: SubmissionSource;
  form: string | null;
  note: string | null;
  received_at: number;
  body: string;
  sha256: string;
  status: "accepted" | "rejected";
  errors: ParseError[];
}

export interface StoredBlock {
  id: number;
  submission_id: number;
  report_index: number;
  block_index: number;
  line: number;
  type: BlockType;
  storm_id: string;
  rank: number | null;
  resort: string;
  run_time_utc: string;
  received_at: number;
  fields: Record<string, string>;
}

export interface StoredHeartbeat {
  id: number;
  submission_id: number;
  at: number;
  received_at: number;
}

export type DeliverResult = "sent" | "already_sent" | "failed";

export interface InboxStore {
  recordSubmission(s: NewSubmission): {
    id: number;
    status: "accepted" | "rejected";
    blocks: number;
  };
  getSubmission(id: number): StoredSubmission | undefined;
  listSubmissions(): StoredSubmission[];
  listBlocks(filter?: { submission_id?: number; storm_id?: string }): StoredBlock[];
  listHeartbeats(): StoredHeartbeat[];
  currentPick(storm_id: string, rank: number): StoredBlock | undefined;
  lastSeen(): number | undefined;
  linkMarket(storm_id: string, resort: string, market_id: bigint, now: number): void;
  marketFor(storm_id: string, resort: string): bigint | undefined;
  linkedBlocks(market_id: bigint): StoredBlock[];
  deliverAlert(alert: InboxAlert, notifier: Notifier, now: number): Promise<DeliverResult>;
  /** Alerts of one kind created in `[from, to)` (ms), sent or still pending: the per-day caps. */
  countAlerts(kind: string, from: number, to: number): number;
  /** Alerts whose notify has not succeeded yet, oldest first. */
  pendingAlerts(): InboxAlert[];
  /** Records the first service start; later calls keep the first. */
  markStarted(now: number): void;
  firstStartedAt(): number | undefined;
  /** The submission of this sender with this body hash received in `[from, to)`, if any. */
  findSubmission(
    sender: string,
    sha256: string,
    from: number,
    to: number,
  ): StoredSubmission | undefined;
  /** Marks a nonce as used; false when it was already used. Rows older than the expiry go. */
  consumeNonce(id: string, issued: number, now: number): boolean;
  /** Adds one to a fixed-window counter and returns the new count. */
  bumpCounter(kind: string, key: string, window: number): number;
  close(): void;
}

const U64_MAX = 18_446_744_073_709_551_615n;
const ALERT_RECLAIM_MS = 600_000;
const NONCE_KEEP_MS = 3 * 3_600_000;
const COUNTER_KEEP_WINDOWS = 48;
const IP_KEEP_WINDOWS = 1; // the current and the previous window

const SCHEMA = `
CREATE TABLE IF NOT EXISTS submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sender TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('form','json','relayed')),
  form TEXT,
  note TEXT,
  received_at INTEGER NOT NULL,
  body BLOB NOT NULL,
  sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('accepted','rejected')),
  errors TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS blocks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  submission_id INTEGER NOT NULL REFERENCES submissions(id),
  report_index INTEGER NOT NULL,
  block_index INTEGER NOT NULL,
  line INTEGER NOT NULL,
  type TEXT NOT NULL,
  storm_id TEXT NOT NULL,
  rank INTEGER,
  resort TEXT NOT NULL,
  run_time_utc TEXT NOT NULL,
  run_ms INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  fields TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS blocks_storm ON blocks(storm_id, type, rank);
CREATE INDEX IF NOT EXISTS blocks_submission ON blocks(submission_id);
CREATE TABLE IF NOT EXISTS heartbeats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  submission_id INTEGER NOT NULL REFERENCES submissions(id),
  line INTEGER NOT NULL,
  at INTEGER NOT NULL,
  received_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS market_links (
  storm_id TEXT NOT NULL,
  resort TEXT NOT NULL,
  market_id TEXT NOT NULL,
  linked_at INTEGER NOT NULL,
  PRIMARY KEY(storm_id, resort)
);
CREATE TABLE IF NOT EXISTS alerts (
  subject TEXT NOT NULL,
  kind TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','sent')),
  claimed_at INTEGER,
  sent_at INTEGER,
  created_at INTEGER,
  payload TEXT,
  PRIMARY KEY(subject, kind)
);
CREATE INDEX IF NOT EXISTS alerts_kind_created ON alerts(kind, created_at);
CREATE INDEX IF NOT EXISTS submissions_hash ON submissions(sender, sha256);
CREATE TABLE IF NOT EXISTS nonces_used (
  id TEXT PRIMARY KEY,
  issued INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS nonces_issued ON nonces_used(issued);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS counters (
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  win INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY(kind, key, win)
);
CREATE INDEX IF NOT EXISTS counters_win ON counters(kind, win);
`;

interface SubmissionRow {
  id: number;
  sender: string;
  source: SubmissionSource;
  form: string | null;
  note: string | null;
  received_at: number;
  body: Uint8Array;
  sha256: string;
  status: "accepted" | "rejected";
  errors: string;
}

interface BlockRow {
  id: number;
  submission_id: number;
  report_index: number;
  block_index: number;
  line: number;
  type: BlockType;
  storm_id: string;
  rank: number | null;
  resort: string;
  run_time_utc: string;
  received_at: number;
  fields: string;
}

const BLOCK_COLS =
  "b.id, b.submission_id, b.report_index, b.block_index, b.line, b.type, b.storm_id, b.rank, b.resort, b.run_time_utc, b.received_at, b.fields";

function toSubmission(r: SubmissionRow): StoredSubmission {
  return {
    id: r.id,
    sender: r.sender,
    source: r.source,
    form: r.form,
    note: r.note,
    received_at: r.received_at,
    body: Buffer.from(r.body).toString("utf8"),
    sha256: r.sha256,
    status: r.status,
    errors: JSON.parse(r.errors) as ParseError[],
  };
}

function toBlock(r: BlockRow): StoredBlock {
  return {
    id: r.id,
    submission_id: r.submission_id,
    report_index: r.report_index,
    block_index: r.block_index,
    line: r.line,
    type: r.type,
    storm_id: r.storm_id,
    rank: r.rank,
    resort: r.resort,
    run_time_utc: r.run_time_utc,
    received_at: r.received_at,
    fields: JSON.parse(r.fields) as Record<string, string>,
  };
}

/** `YYYY-MM-DDTHH:MM[:SS]Z` to ms (the parser has already validated the text). */
function runMs(v: string): number {
  return Date.parse(v);
}

export function openInboxStore(path: string): InboxStore {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
    try {
      // a new database file is private to its owner (R14); WAL side files inherit its mode
      closeSync(openSync(path, "wx", 0o600));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec(SCHEMA);

  const tx = <T>(fn: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      db.exec("COMMIT");
      return out;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  };

  const store: InboxStore = {
    recordSubmission(s) {
      const accepted = s.result.errors.length === 0;
      const bodyBytes = Buffer.from(s.body, "utf8");
      const sha256 = createHash("sha256").update(bodyBytes).digest("hex");
      return tx(() => {
        const ins = db
          .prepare(
            `INSERT INTO submissions(sender, source, form, note, received_at, body, sha256, status, errors)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            s.sender,
            s.source,
            s.form,
            s.note,
            s.received_at,
            bodyBytes,
            sha256,
            accepted ? "accepted" : "rejected",
            JSON.stringify(s.result.errors),
          );
        const id = Number(ins.lastInsertRowid);
        let blocks = 0;
        if (accepted) {
          const insBlock = db.prepare(
            `INSERT INTO blocks(submission_id, report_index, block_index, line, type, storm_id, rank,
               resort, run_time_utc, run_ms, received_at, fields)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );
          for (const [ri, rep] of s.result.reports.entries()) {
            for (const [bi, b] of rep.blocks.entries()) {
              const f = b.fields;
              const run = f["run_time_utc"] ?? "";
              insBlock.run(
                id,
                ri,
                bi,
                b.line,
                b.type,
                f["storm_id"] ?? "",
                b.type === "PICK" ? Number(f["rank"]) : null,
                f["resort"] ?? "",
                run,
                runMs(run),
                s.received_at,
                JSON.stringify(f),
              );
              blocks++;
            }
          }
          const insHb = db.prepare(
            "INSERT INTO heartbeats(submission_id, line, at, received_at) VALUES (?, ?, ?, ?)",
          );
          for (const h of s.result.heartbeats) insHb.run(id, h.line, h.at, s.received_at);
        }
        return { id, status: accepted ? ("accepted" as const) : ("rejected" as const), blocks };
      });
    },

    getSubmission(id) {
      const r = db.prepare("SELECT * FROM submissions WHERE id = ?").get(id) as
        SubmissionRow | undefined;
      return r ? toSubmission(r) : undefined;
    },

    listSubmissions() {
      const rows = db
        .prepare("SELECT * FROM submissions ORDER BY id")
        .all() as unknown as SubmissionRow[];
      return rows.map(toSubmission);
    },

    listBlocks(filter = {}) {
      const where: string[] = [];
      const args: (string | number)[] = [];
      if (filter.submission_id !== undefined) {
        where.push("b.submission_id = ?");
        args.push(filter.submission_id);
      }
      if (filter.storm_id !== undefined) {
        where.push("b.storm_id = ?");
        args.push(filter.storm_id);
      }
      const sql = `SELECT ${BLOCK_COLS} FROM blocks b ${
        where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""
      } ORDER BY b.id`;
      return (db.prepare(sql).all(...args) as unknown as BlockRow[]).map(toBlock);
    },

    listHeartbeats() {
      return db
        .prepare("SELECT id, submission_id, at, received_at FROM heartbeats ORDER BY id")
        .all() as unknown as StoredHeartbeat[];
    },

    currentPick(storm_id, rank) {
      const r = db
        .prepare(
          `SELECT ${BLOCK_COLS} FROM blocks b
           WHERE b.type = 'PICK' AND b.storm_id = ? AND b.rank = ?
           ORDER BY b.run_ms DESC, b.id DESC LIMIT 1`,
        )
        .get(storm_id, rank) as BlockRow | undefined;
      return r ? toBlock(r) : undefined;
    },

    lastSeen() {
      const r = db
        .prepare("SELECT MAX(received_at) AS t FROM submissions WHERE status = 'accepted'")
        .get() as { t: number | null } | undefined;
      return r?.t ?? undefined;
    },

    linkMarket(storm_id, resort, market_id, now) {
      if (market_id < 0n || market_id > U64_MAX) throw new Error("market_id is outside u64");
      const text = market_id.toString();
      tx(() => {
        const row = db
          .prepare("SELECT market_id FROM market_links WHERE storm_id = ? AND resort = ?")
          .get(storm_id, resort) as { market_id: string } | undefined;
        if (row === undefined) {
          db.prepare(
            "INSERT INTO market_links(storm_id, resort, market_id, linked_at) VALUES (?, ?, ?, ?)",
          ).run(storm_id, resort, text, now);
        } else if (row.market_id !== text) {
          throw new Error("(storm_id, resort) is already linked to another market");
        }
      });
    },

    marketFor(storm_id, resort) {
      const row = db
        .prepare("SELECT market_id FROM market_links WHERE storm_id = ? AND resort = ?")
        .get(storm_id, resort) as { market_id: string } | undefined;
      return row === undefined ? undefined : BigInt(row.market_id);
    },

    linkedBlocks(market_id) {
      const rows = db
        .prepare(
          `SELECT ${BLOCK_COLS} FROM blocks b
           JOIN market_links l ON l.storm_id = b.storm_id AND l.resort = b.resort
           WHERE l.market_id = ? AND b.type IN ('MARKET_READING', 'AFTER_STORM')
           ORDER BY b.id`,
        )
        .all(market_id.toString()) as unknown as BlockRow[];
      return rows.map(toBlock);
    },

    async deliverAlert(alert, notifier, now) {
      const { subject, ...rest } = alert;
      const ins = db
        .prepare(
          "INSERT OR IGNORE INTO alerts(subject, kind, state, claimed_at, created_at, payload) VALUES (?, ?, 'pending', ?, ?, ?)",
        )
        .run(subject, alert.kind, now, now, JSON.stringify(rest));
      if (Number(ins.changes) !== 1) {
        const row = db
          .prepare("SELECT state FROM alerts WHERE subject = ? AND kind = ?")
          .get(subject, alert.kind) as { state: string } | undefined;
        if (row?.state === "sent") return "already_sent";
        // pending: ours again only if the last notify failed (claim released) or the claim is stale
        const re = db
          .prepare(
            `UPDATE alerts SET claimed_at = ? WHERE subject = ? AND kind = ? AND state = 'pending'
             AND (claimed_at IS NULL OR claimed_at < ?)`,
          )
          .run(now, subject, alert.kind, now - ALERT_RECLAIM_MS);
        if (Number(re.changes) !== 1) return "already_sent";
      }
      try {
        await notifier.notify(alert);
      } catch {
        db.prepare(
          "UPDATE alerts SET claimed_at = NULL WHERE subject = ? AND kind = ? AND state = 'pending'",
        ).run(subject, alert.kind);
        return "failed";
      }
      db.prepare(
        "UPDATE alerts SET state = 'sent', sent_at = ? WHERE subject = ? AND kind = ?",
      ).run(now, subject, alert.kind);
      return "sent";
    },

    countAlerts(kind, from, to) {
      const r = db
        .prepare(
          "SELECT COUNT(*) AS n FROM alerts WHERE kind = ? AND created_at >= ? AND created_at < ?",
        )
        .get(kind, from, to) as { n: number };
      return r.n;
    },

    pendingAlerts() {
      const rows = db
        .prepare(
          "SELECT subject, payload FROM alerts WHERE state = 'pending' AND payload IS NOT NULL ORDER BY created_at, rowid",
        )
        .all() as unknown as { subject: string; payload: string }[];
      return rows.map((r) => ({ ...(JSON.parse(r.payload) as InboxAlert), subject: r.subject }));
    },

    markStarted(now) {
      db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('first_started_at', ?)").run(
        String(now),
      );
    },

    firstStartedAt() {
      const r = db.prepare("SELECT value FROM meta WHERE key = 'first_started_at'").get() as
        { value: string } | undefined;
      return r === undefined ? undefined : Number(r.value);
    },

    findSubmission(sender, sha256, from, to) {
      const r = db
        .prepare(
          "SELECT * FROM submissions WHERE sender = ? AND sha256 = ? AND received_at >= ? AND received_at < ? ORDER BY id LIMIT 1",
        )
        .get(sender, sha256, from, to) as SubmissionRow | undefined;
      return r ? toSubmission(r) : undefined;
    },

    consumeNonce(id, issued, now) {
      return tx(() => {
        db.prepare("DELETE FROM nonces_used WHERE issued < ?").run(now - NONCE_KEEP_MS);
        const r = db
          .prepare("INSERT OR IGNORE INTO nonces_used(id, issued) VALUES (?, ?)")
          .run(id, issued);
        return Number(r.changes) === 1;
      });
    },

    bumpCounter(kind, key, window) {
      return tx(() => {
        db.prepare("DELETE FROM counters WHERE kind = ? AND win < ?").run(
          kind,
          window - (kind === "ip_hour" ? IP_KEEP_WINDOWS : COUNTER_KEEP_WINDOWS),
        );
        const r = db
          .prepare(
            `INSERT INTO counters(kind, key, win, count) VALUES (?, ?, ?, 1)
             ON CONFLICT(kind, key, win) DO UPDATE SET count = count + 1 RETURNING count`,
          )
          .get(kind, key, window) as { count: number };
        return r.count;
      });
    },

    close() {
      db.close();
    },
  };
  return store;
}
