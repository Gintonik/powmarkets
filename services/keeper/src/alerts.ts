import type { DatabaseSync } from "node:sqlite";
import { openDb } from "../../common/src/db.ts";
import type { Alert, Notifier } from "./notifier.ts";

export const ALERT_RECLAIM_MS = 600_000 as const;

export type DeliverResult = "sent" | "already_sent" | "claimed_elsewhere" | "failed";

const BIGINT_FIELDS = ["market_id", "disputed_at", "ruling_deadline"] as const;

function encodePayload(alert: Alert): string {
  return JSON.stringify(alert, (_k, v: unknown) => (typeof v === "bigint" ? `${v}n` : v));
}

function decodePayload(text: string): Alert {
  const o = JSON.parse(text) as Record<string, unknown>;
  for (const f of BIGINT_FIELDS) {
    const v = o[f];
    if (typeof v === "string" && /^-?\d+n$/.test(v)) o[f] = BigInt(v.slice(0, -1));
  }
  return o as unknown as Alert;
}

/** Dedupe store of docs/services.md §2.4. Synchronous SQLite makes each claim atomic. */
export class AlertOutbox {
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  /** Keys notified in the current cycle (set by beginCycle); null = no per-cycle tracking. */
  #attempted: Set<string> | null = null;

  constructor(dbPath: string, opts: { now?: () => number } = {}) {
    this.#now = opts.now ?? Date.now;
    this.#db = openDb(dbPath);
    this.#db.exec(`CREATE TABLE IF NOT EXISTS alerts (
      subject TEXT NOT NULL,
      kind TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','sent')),
      claimed_at INTEGER,
      sent_at INTEGER,
      payload TEXT,
      PRIMARY KEY(subject, kind)
    )`);
  }

  /** Claim a pending row that is unclaimed or whose claim is older than the reclaim age. */
  #reclaim(subject: string, kind: string): boolean {
    const now = this.#now();
    const r = this.#db
      .prepare(
        `UPDATE alerts SET claimed_at = ? WHERE subject = ? AND kind = ? AND state = 'pending'
         AND (claimed_at IS NULL OR claimed_at < ?)`,
      )
      .run(now, subject, kind, now - ALERT_RECLAIM_MS);
    return Number(r.changes) === 1;
  }

  /** Starts a keeper cycle: each pending alert then gets at most one notify attempt (D13). */
  beginCycle(): void {
    this.#attempted = new Set();
  }

  async #send(subject: string, kind: string, alert: Alert, notifier: Notifier): Promise<boolean> {
    this.#attempted?.add(`${subject}\u0000${kind}`);
    try {
      await notifier.notify(alert);
    } catch {
      this.#db
        .prepare(
          "UPDATE alerts SET claimed_at = NULL WHERE subject = ? AND kind = ? AND state = 'pending'",
        )
        .run(subject, kind);
      return false;
    }
    this.#db
      .prepare("UPDATE alerts SET state = 'sent', sent_at = ? WHERE subject = ? AND kind = ?")
      .run(this.#now(), subject, kind);
    return true;
  }

  async deliver(alert: Alert & { subject: string }, notifier: Notifier): Promise<DeliverResult> {
    const { subject, ...rest } = alert;
    const plain: Alert = rest;
    const ins = this.#db
      .prepare(
        "INSERT OR IGNORE INTO alerts(subject, kind, state, claimed_at, payload) VALUES (?, ?, 'pending', ?, ?)",
      )
      .run(subject, alert.kind, this.#now(), encodePayload(plain));
    let owned = Number(ins.changes) === 1;
    if (!owned) {
      const row = this.#db
        .prepare("SELECT state FROM alerts WHERE subject = ? AND kind = ?")
        .get(subject, alert.kind) as { state: string } | undefined;
      if (row?.state === "sent") return "already_sent";
      if (this.#attempted?.has(`${subject}\u0000${alert.kind}`)) return "failed";
      owned = this.#reclaim(subject, alert.kind);
      if (!owned) return "claimed_elsewhere";
    }
    return (await this.#send(subject, alert.kind, plain, notifier)) ? "sent" : "failed";
  }

  /** Retries pending rows that are unclaimed or stale. Returns how many were sent. */
  async retryPending(notifier: Notifier): Promise<number> {
    const rows = this.#db
      .prepare("SELECT subject, kind, payload FROM alerts WHERE state = 'pending'")
      .all() as { subject: string; kind: string; payload: string | null }[];
    let sent = 0;
    for (const row of rows) {
      if (row.payload === null) continue;
      if (this.#attempted?.has(`${row.subject}\u0000${row.kind}`)) continue;
      if (!this.#reclaim(row.subject, row.kind)) continue;
      if (await this.#send(row.subject, row.kind, decodePayload(row.payload), notifier)) sent++;
    }
    return sent;
  }

  close(): void {
    this.#db.close();
  }
}
