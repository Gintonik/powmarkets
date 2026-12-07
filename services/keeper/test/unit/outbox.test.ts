// docs/services.md §2.4 dedupe store (outbox) + S4: SQLite KEEPER_DB, WAL, busy_timeout 5 s;
// alerts(subject, kind, state pending|sent, claimed_at, sent_at, payload, PK(subject, kind)).
// INSERT OR IGNORE a pending row → only the process whose insert (or reclaim of a pending row
// whose claimed_at is older than 10 min) succeeded calls notify → on success, sent. A failed
// notify stays pending and is retried next cycle; on restart pending rows are retried.
// At least once per (subject, kind); never lost by a restart; two keepers sharing one DB never
// both send.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ALERT_RECLAIM_MS, AlertOutbox } from "../../src/alerts.ts";
import type { Alert, Notifier } from "../../src/notifier.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";

const T = 1_800_000_000_000; // ms
const MIN = 60_000;

class Recorder implements Notifier {
  sent: Alert[] = [];
  failNext = 0;
  delayMs = 0;
  hang = false;
  async notify(a: Alert): Promise<void> {
    if (this.hang) return new Promise<void>(() => undefined);
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error("channel down");
    }
    this.sent.push(a);
  }
}

function dbPath(): string {
  return join(makeTmpDir("outbox"), "keeper.sqlite");
}

function alert(subject: string, kind: Alert["kind"] = "dispute_new") {
  return {
    subject,
    kind,
    market: subject,
    market_id: 3n,
    resort: "Cervinia",
    disputed_at: 1_800_000_000n,
    ruling_deadline: 1_800_604_800n,
    text: `alert ${kind} for ${subject}`,
  };
}

function claimedAt(path: string, subject: string): number | null {
  const db = new DatabaseSync(path);
  try {
    const r = db.prepare("SELECT claimed_at FROM alerts WHERE subject = ?").get(subject) as
      { claimed_at: number | null } | undefined;
    return r?.claimed_at ?? null;
  } finally {
    db.close();
  }
}

function rows(
  path: string,
): { subject: string; kind: string; state: string; sent_at: number | null }[] {
  const db = new DatabaseSync(path);
  try {
    return db
      .prepare("SELECT subject, kind, state, sent_at FROM alerts ORDER BY subject, kind")
      .all() as {
      subject: string;
      kind: string;
      state: string;
      sent_at: number | null;
    }[];
  } finally {
    db.close();
  }
}

describe("AlertOutbox schema", () => {
  it("creates the alerts table of §2.4 in WAL mode", () => {
    const p = dbPath();
    new AlertOutbox(p, { now: () => T }).close();
    const db = new DatabaseSync(p);
    const cols = (
      db.prepare("PRAGMA table_info(alerts)").all() as { name: string; pk: number }[]
    ).map((c) => [c.name, c.pk]);
    assert.deepEqual(cols.map((c) => c[0]).sort(), [
      "claimed_at",
      "kind",
      "payload",
      "sent_at",
      "state",
      "subject",
    ]);
    assert.deepEqual(
      cols.filter((c) => (c[1] as number) > 0).map((c) => c[0]),
      ["subject", "kind"],
    );
    assert.throws(() =>
      db
        .prepare("INSERT INTO alerts(subject, kind, state) VALUES ('x', 'dispute_new', 'bogus')")
        .run(),
    );
    const jm = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
    assert.equal(jm.journal_mode.toLowerCase(), "wal");
    db.close();
  });
});

describe("AlertOutbox delivery", () => {
  it("a new alert is sent once and recorded as sent", async () => {
    const p = dbPath();
    const ob = new AlertOutbox(p, { now: () => T });
    const n = new Recorder();
    assert.equal(await ob.deliver(alert("M1"), n), "sent");
    assert.equal(n.sent.length, 1);
    assert.equal(n.sent[0]!.kind, "dispute_new");
    assert.equal(n.sent[0]!.text, "alert dispute_new for M1");
    assert.deepEqual(
      rows(p).map((r) => [r.subject, r.kind, r.state]),
      [["M1", "dispute_new", "sent"]],
    );
    assert.notEqual(rows(p)[0]!.sent_at, null);
    ob.close();
  });

  it("the same (subject, kind) is never sent twice", async () => {
    const ob = new AlertOutbox(dbPath(), { now: () => T });
    const n = new Recorder();
    await ob.deliver(alert("M1"), n);
    assert.equal(await ob.deliver(alert("M1"), n), "already_sent");
    assert.equal(n.sent.length, 1);
    ob.close();
  });

  it("same subject, other kind → its own alert", async () => {
    const ob = new AlertOutbox(dbPath(), { now: () => T });
    const n = new Recorder();
    await ob.deliver(alert("M1", "dispute_new"), n);
    await ob.deliver(alert("M1", "dispute_day5"), n);
    assert.deepEqual(
      n.sent.map((a) => a.kind),
      ["dispute_new", "dispute_day5"],
    );
    ob.close();
  });

  it("dedupe survives a restart (new instance, same DB)", async () => {
    const p = dbPath();
    const n = new Recorder();
    const a = new AlertOutbox(p, { now: () => T });
    await a.deliver(alert("M1"), n);
    a.close();
    const b = new AlertOutbox(p, { now: () => T + MIN });
    assert.equal(await b.deliver(alert("M1"), n), "already_sent");
    assert.equal(await b.retryPending(n), 0);
    assert.equal(n.sent.length, 1);
    b.close();
  });

  it("two keepers sharing one DB, concurrently with a slow channel → exactly one notify", async () => {
    const p = dbPath();
    const n = new Recorder();
    n.delayMs = 100;
    const a = new AlertOutbox(p, { now: () => T });
    const b = new AlertOutbox(p, { now: () => T });
    const results = await Promise.all([
      a.deliver(alert("M2"), n),
      b.deliver(alert("M2"), n),
      a.deliver(alert("M2"), n),
    ]);
    assert.equal(n.sent.length, 1);
    assert.equal(results.filter((r) => r === "sent").length, 1);
    a.close();
    b.close();
  });

  it("a failed notify stays pending and is retried next cycle", async () => {
    const p = dbPath();
    let now = T;
    const ob = new AlertOutbox(p, { now: () => now });
    const n = new Recorder();
    n.failNext = 1;
    assert.equal(await ob.deliver(alert("M3"), n), "failed");
    assert.equal(
      claimedAt(p, "M3"),
      null,
      "a failed notify releases the claim (claimed_at = NULL)",
    );
    assert.equal(rows(p)[0]!.state, "pending");
    now += 2 * MIN; // next cycle, well within 10 min
    assert.equal(await ob.deliver(alert("M3"), n), "sent");
    assert.equal(n.sent.length, 1);
    assert.equal(rows(p)[0]!.state, "sent");
    ob.close();
  });

  it("a failed notify is retried by retryPending with the stored payload", async () => {
    const p = dbPath();
    let now = T;
    const ob = new AlertOutbox(p, { now: () => now });
    const n = new Recorder();
    n.failNext = 1;
    await ob.deliver(alert("M4", "dispute_day5"), n);
    now += 2 * MIN;
    assert.equal(await ob.retryPending(n), 1);
    assert.equal(n.sent[0]!.kind, "dispute_day5");
    assert.equal(n.sent[0]!.text, "alert dispute_day5 for M4");
    ob.close();
  });

  it("pending rows are retried after a restart (failed notify, then process restarts)", async () => {
    const p = dbPath();
    const n = new Recorder();
    n.failNext = 1;
    const a = new AlertOutbox(p, { now: () => T });
    await a.deliver(alert("M5"), n);
    a.close();
    const b = new AlertOutbox(p, { now: () => T + 2 * MIN });
    assert.equal(await b.retryPending(n), 1);
    assert.equal(n.sent.length, 1);
    assert.equal(rows(p)[0]!.state, "sent");
    b.close();
  });

  it("crash between claim and send: another keeper does not send while the claim is < 10 min old, and resends after", async () => {
    const p = dbPath();
    const crashed = new AlertOutbox(p, { now: () => T });
    const hanging = new Recorder();
    hanging.hang = true;
    void crashed.deliver(alert("M6"), hanging); // claims, then "dies" inside notify
    await new Promise((r) => setTimeout(r, 20));
    assert.notEqual(claimedAt(p, "M6"), null, "an in-flight claim has claimed_at set");
    assert.equal(rows(p)[0]!.state, "pending");

    let now = T + 9 * MIN;
    const other = new AlertOutbox(p, { now: () => now });
    const n = new Recorder();
    assert.equal(await other.deliver(alert("M6"), n), "claimed_elsewhere");
    assert.equal(await other.retryPending(n), 0);
    assert.equal(n.sent.length, 0);

    now = T + ALERT_RECLAIM_MS + 1_000;
    assert.equal(await other.retryPending(n), 1);
    assert.equal(n.sent.length, 1);
    assert.equal(rows(p)[0]!.state, "sent");
    other.close();
  });

  it("the reclaim age is 10 minutes", () => {
    assert.equal(ALERT_RECLAIM_MS, 600_000);
  });
});
