// docs/oracle.md §13 (stored verbatim, sha256, supersede), §14.4 (store.ts tables),
// Appendix A.7 (market_links, superseding), services.md §2.4 (alert dedup on (subject, kind)).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { parsePowscout } from "../../../src/inbox/powscout.ts";
import { openInboxStore, type InboxStore } from "../../../src/inbox/store.ts";
import type { InboxAlert, Notifier } from "../../../src/inbox/notify.ts";
import {
  HOUR,
  NOW,
  afterFields,
  ctx,
  edit,
  fullReport,
  heartbeat,
  pickFields,
  readingFields,
  report,
  utcMinute,
} from "../../helpers/powscout.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

function fresh(): { store: InboxStore; path: string } {
  const path = join(makeTmpDir("inbox-store"), "inbox.sqlite");
  return { store: openInboxStore(path), path };
}

function record(
  store: InboxStore,
  body: string,
  opts: { at?: number; source?: "form" | "json" | "relayed"; sender?: string } = {},
) {
  const at = opts.at ?? NOW;
  const source = opts.source ?? "json";
  const result = parsePowscout(body, ctx({ now: at, relayed: source === "relayed" }));
  return store.recordSubmission({
    sender: opts.sender ?? "powscout",
    source,
    form: source === "relayed" ? null : "report",
    note: null,
    received_at: at,
    body,
    result,
  });
}

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

describe("submissions", () => {
  it("stores an accepted submission verbatim with its sha256", () => {
    const { store } = fresh();
    const body = `chat first\r\n${fullReport().replace(/\n/g, "\r\n")}\r\nthanks!`;
    const res = record(store, body, { source: "form", sender: "snowbot" });
    assert.equal(res.status, "accepted");
    assert.equal(res.blocks, 3);
    const row = store.getSubmission(res.id);
    assert.ok(row);
    assert.equal(row.id, res.id);
    assert.equal(row.sender, "snowbot");
    assert.equal(row.source, "form");
    assert.equal(row.form, "report");
    assert.equal(row.received_at, NOW);
    assert.equal(row.body, body, "body is stored byte for byte (CRLF kept)");
    assert.equal(row.sha256, sha256(body));
    assert.match(row.sha256, /^[0-9a-f]{64}$/);
    assert.equal(row.status, "accepted");
    assert.deepEqual(row.errors, []);
    store.close();
  });

  it("stores a rejected submission's raw text and errors, and nothing else", () => {
    const { store } = fresh();
    const body = report(edit(pickFields(), { rank: "7" }), readingFields()) + "\n" + heartbeat(NOW);
    const res = record(store, body);
    assert.equal(res.status, "rejected");
    assert.equal(res.blocks, 0);
    const row = store.getSubmission(res.id)!;
    assert.equal(row.status, "rejected");
    assert.equal(row.body, body);
    assert.equal(row.sha256, sha256(body));
    assert.ok(
      row.errors.some((e) => e.key === "rank" && e.line === 5),
      JSON.stringify(row.errors),
    );
    assert.deepEqual(store.listBlocks({ submission_id: res.id }), []);
    assert.deepEqual(store.listHeartbeats(), []);
    store.close();
  });

  it("gives increasing ids and lists submissions in id order", () => {
    const { store } = fresh();
    const a = record(store, report(pickFields()));
    const b = record(store, "garbage");
    const c = record(store, heartbeat(NOW - HOUR));
    assert.ok(a.id < b.id && b.id < c.id);
    assert.deepEqual(
      store.listSubmissions().map((s) => [s.id, s.status]),
      [
        [a.id, "accepted"],
        [b.id, "rejected"],
        [c.id, "accepted"],
      ],
    );
    store.close();
  });

  it("records the source form | json | relayed", () => {
    const { store } = fresh();
    for (const source of ["form", "json", "relayed"] as const) {
      const res = record(store, report(pickFields()), { source });
      assert.equal(store.getSubmission(res.id)!.source, source);
    }
    store.close();
  });

  it("keeps a note for relayed submissions", () => {
    const { store } = fresh();
    const body = report(pickFields());
    const res = store.recordSubmission({
      sender: "powscout",
      source: "relayed",
      form: null,
      note: "the operator",
      received_at: NOW,
      body,
      result: parsePowscout(body, ctx({ relayed: true })),
    });
    assert.equal(store.getSubmission(res.id)!.note, "the operator");
    store.close();
  });

  it("returns undefined for an unknown id", () => {
    const { store } = fresh();
    assert.equal(store.getSubmission(999), undefined);
    store.close();
  });

  it("survives close and reopen", () => {
    const { store, path } = fresh();
    const res = record(store, fullReport());
    store.close();
    const again = openInboxStore(path);
    assert.equal(again.getSubmission(res.id)!.body, fullReport());
    assert.equal(again.listBlocks().length, 3);
    again.close();
  });
});

describe("blocks and heartbeats", () => {
  it("stores every block of every report with its parsed key fields", () => {
    const { store } = fresh();
    const res = record(
      store,
      [report(pickFields(), readingFields()), report(afterFields())].join("\n"),
    );
    const blocks = store.listBlocks({ submission_id: res.id });
    assert.equal(blocks.length, 3);
    const [p, m, a] = blocks;
    assert.equal(p!.type, "PICK");
    assert.equal(p!.storm_id, "ALPS-20261203-a1");
    assert.equal(p!.rank, 1);
    assert.equal(p!.resort, "Cervinia");
    assert.equal(p!.run_time_utc, "2026-12-01T04:00Z");
    assert.equal(p!.received_at, NOW);
    assert.equal(p!.report_index, 0);
    assert.equal(p!.block_index, 0);
    assert.equal(p!.line, 2);
    assert.deepEqual({ ...p!.fields }, Object.fromEntries(pickFields()));
    assert.equal(m!.type, "MARKET_READING");
    assert.equal(m!.rank, null);
    assert.equal(m!.block_index, 1);
    assert.equal(a!.type, "AFTER_STORM");
    assert.equal(a!.storm_id, "ALPS-20261128-b2");
    assert.equal(a!.report_index, 1);
    assert.equal(a!.block_index, 0);
    assert.deepEqual(
      store.listBlocks({ storm_id: "ALPS-20261128-b2" }).map((b) => b.id),
      [a!.id],
    );
    store.close();
  });

  it("stores heartbeats with their time", () => {
    const { store } = fresh();
    const res = record(store, [heartbeat(NOW - 2 * HOUR), heartbeat(NOW - HOUR, "-")].join("\n"));
    assert.equal(res.status, "accepted");
    assert.equal(res.blocks, 0);
    assert.deepEqual(
      store.listHeartbeats().map((h) => [h.submission_id, h.at, h.received_at]),
      [
        [res.id, NOW - 2 * HOUR, NOW],
        [res.id, NOW - HOUR, NOW],
      ],
    );
    store.close();
  });

  it("lastSeen is the receipt time of the latest accepted submission", () => {
    const { store } = fresh();
    assert.equal(store.lastSeen(), undefined);
    record(store, heartbeat(NOW - HOUR), { at: NOW });
    record(store, report(pickFields()), { at: NOW + HOUR });
    record(store, "rejected junk", { at: NOW + 2 * HOUR });
    assert.equal(store.lastSeen(), NOW + HOUR);
    store.close();
  });
});

describe("superseding by (storm_id, rank) (A.7)", () => {
  const pickAt = (run: number, changes: Record<string, string | null> = {}) =>
    report(edit(pickFields(), { run_time_utc: utcMinute(run), ...changes }));

  it("a newer PICK for the same (storm_id, rank) supersedes; all are kept", () => {
    const { store } = fresh();
    record(store, pickAt(NOW - 4 * HOUR), { at: NOW });
    const second = record(store, pickAt(NOW, { resort: "Breuil" }), { at: NOW + 1000 });
    const cur = store.currentPick("ALPS-20261203-a1", 1);
    assert.ok(cur);
    assert.equal(cur.submission_id, second.id);
    assert.equal(cur.resort, "Breuil");
    assert.equal(store.listBlocks({ storm_id: "ALPS-20261203-a1" }).length, 2);
    store.close();
  });

  it("equal run times: the later received wins", () => {
    const { store } = fresh();
    record(store, pickAt(NOW - HOUR), { at: NOW });
    const later = record(store, pickAt(NOW - HOUR, { resort: "Breuil" }), { at: NOW + 1000 });
    assert.equal(store.currentPick("ALPS-20261203-a1", 1)!.submission_id, later.id);
    store.close();
  });

  it("an older run received later (e.g. a late relay) does not supersede", () => {
    const { store } = fresh();
    const newer = record(store, pickAt(NOW - HOUR), { at: NOW });
    record(store, pickAt(NOW - 20 * HOUR, { resort: "Breuil" }), {
      at: NOW + 1000,
      source: "relayed",
    });
    assert.equal(store.currentPick("ALPS-20261203-a1", 1)!.submission_id, newer.id);
    store.close();
  });

  it("ranks are independent", () => {
    const { store } = fresh();
    record(store, report(pickFields(), edit(pickFields(), { rank: "2", resort: "Champoluc" })));
    assert.equal(store.currentPick("ALPS-20261203-a1", 1)!.resort, "Cervinia");
    assert.equal(store.currentPick("ALPS-20261203-a1", 2)!.resort, "Champoluc");
    assert.equal(store.currentPick("ALPS-20261203-a1", 3), undefined);
    store.close();
  });

  it("rejected submissions never become the current pick", () => {
    const { store } = fresh();
    const ok = record(store, pickAt(NOW - HOUR));
    record(store, pickAt(NOW, { resort: "Breuil", country: "ZZ" }), { at: NOW + 1000 });
    assert.equal(store.currentPick("ALPS-20261203-a1", 1)!.submission_id, ok.id);
    store.close();
  });

  it("other storms are unaffected", () => {
    const { store } = fresh();
    record(store, report(pickFields()));
    assert.equal(store.currentPick("ALPS-20261204-a1", 1), undefined);
    store.close();
  });
});

describe("market_links (A.7)", () => {
  const STORM = "ALPS-20261203-a1";

  it("links (storm_id, resort) to an on-chain market id", () => {
    const { store } = fresh();
    store.linkMarket(STORM, "Cervinia", 42n, NOW);
    assert.equal(store.marketFor(STORM, "Cervinia"), 42n);
    assert.equal(store.marketFor(STORM, "Breuil"), undefined);
    assert.equal(store.marketFor("ALPS-20261203-a2", "Cervinia"), undefined);
    store.close();
  });

  it("keeps u64 market ids exactly (0 and u64::MAX)", () => {
    const { store } = fresh();
    store.linkMarket(STORM, "A", 0n, NOW);
    store.linkMarket(STORM, "B", 18_446_744_073_709_551_615n, NOW);
    assert.equal(store.marketFor(STORM, "A"), 0n);
    assert.equal(store.marketFor(STORM, "B"), 18_446_744_073_709_551_615n);
    store.close();
  });

  it("refuses market ids outside u64", () => {
    const { store } = fresh();
    assert.throws(() => {
      store.linkMarket(STORM, "A", -1n, NOW);
    });
    assert.throws(() => {
      store.linkMarket(STORM, "A", 18_446_744_073_709_551_616n, NOW);
    });
    assert.equal(store.marketFor(STORM, "A"), undefined);
    store.close();
  });

  it("linking the same triple again is a no-op; a different market id is refused", () => {
    const { store } = fresh();
    store.linkMarket(STORM, "Cervinia", 42n, NOW);
    store.linkMarket(STORM, "Cervinia", 42n, NOW + 1);
    assert.throws(() => {
      store.linkMarket(STORM, "Cervinia", 43n, NOW + 2);
    });
    assert.equal(store.marketFor(STORM, "Cervinia"), 42n);
    store.close();
  });

  it("readings and after-storm blocks are linked by (storm_id, resort); picks and others are not", () => {
    const { store } = fresh();
    store.linkMarket(STORM, "Cervinia", 42n, NOW);
    record(
      store,
      report(
        pickFields(),
        readingFields(),
        edit(readingFields(), { resort: "Breuil" }),
        edit(afterFields(), { storm_id: STORM }),
        afterFields(),
      ),
    );
    const linked = store.linkedBlocks(42n);
    assert.deepEqual(
      linked.map((b) => [b.type, b.storm_id, b.resort]),
      [
        ["MARKET_READING", STORM, "Cervinia"],
        ["AFTER_STORM", STORM, "Cervinia"],
      ],
    );
    assert.deepEqual(store.linkedBlocks(7n), []);
    store.close();
  });

  it("blocks received before the link are linked once it exists", () => {
    const { store } = fresh();
    record(store, report(readingFields()));
    assert.deepEqual(store.linkedBlocks(42n), []);
    store.linkMarket(STORM, "Cervinia", 42n, NOW);
    assert.equal(store.linkedBlocks(42n).length, 1);
    store.close();
  });

  it("a resort changing rank leaves its link unchanged", () => {
    const { store } = fresh();
    record(store, report(pickFields()));
    store.linkMarket(STORM, "Cervinia", 42n, NOW);
    record(
      store,
      report(
        edit(pickFields(), { run_time_utc: utcMinute(NOW), resort: "Breuil" }),
        edit(pickFields(), { run_time_utc: utcMinute(NOW), rank: "2" }),
      ),
      { at: NOW + 1000 },
    );
    assert.equal(store.currentPick(STORM, 2)!.resort, "Cervinia");
    assert.equal(store.marketFor(STORM, "Cervinia"), 42n);
    store.close();
  });
});

class Rec implements Notifier {
  sent: InboxAlert[] = [];
  fail = false;
  notify(alert: InboxAlert): Promise<void> {
    if (this.fail) return Promise.reject(new Error("notifier down"));
    this.sent.push(alert);
    return Promise.resolve();
  }
}

describe("alerts: at most once per (subject, kind) (services.md §2.4)", () => {
  const alert = (subject: string, kind: InboxAlert["kind"] = "pick_new"): InboxAlert => ({
    kind,
    subject,
    text: `alert ${subject}`,
  });

  it("sends once, then reports already_sent", async () => {
    const { store } = fresh();
    const n = new Rec();
    assert.equal(await store.deliverAlert(alert("s1"), n, NOW), "sent");
    assert.equal(await store.deliverAlert(alert("s1"), n, NOW + 1), "already_sent");
    assert.equal(n.sent.length, 1);
    store.close();
  });

  it("the same subject with another kind is a different alert", async () => {
    const { store } = fresh();
    const n = new Rec();
    assert.equal(await store.deliverAlert(alert("s1", "pick_new"), n, NOW), "sent");
    assert.equal(await store.deliverAlert(alert("s1", "inbox_rejected"), n, NOW), "sent");
    assert.equal(n.sent.length, 2);
    store.close();
  });

  it("a failed notify is not recorded as sent and is retried on the next delivery", async () => {
    const { store } = fresh();
    const n = new Rec();
    n.fail = true;
    assert.equal(await store.deliverAlert(alert("s2"), n, NOW), "failed");
    n.fail = false;
    assert.equal(await store.deliverAlert(alert("s2"), n, NOW + 1), "sent");
    assert.equal(n.sent.length, 1);
    store.close();
  });

  it("dedup survives a reopen", async () => {
    const { store, path } = fresh();
    const n = new Rec();
    await store.deliverAlert(alert("s3"), n, NOW);
    store.close();
    const again = openInboxStore(path);
    assert.equal(await again.deliverAlert(alert("s3"), n, NOW + 1), "already_sent");
    assert.equal(n.sent.length, 1);
    again.close();
  });
});
