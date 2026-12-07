// docs/oracle.md §14.4 "Project lead notifications", the `powscout_alert` bullet (2026-12-01).
// Written from the spec only (the feature is not implemented yet). Follows notify.test.ts (pick_new,
// powscout_silent) and review1.test.ts R12 (daily cap).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { retryPending, submit, type IntakeDeps } from "../../../src/inbox/intake.ts";
import { LogNotifier, type InboxAlert, type Notifier } from "../../../src/inbox/notify.ts";
import { createLogger } from "../../../src/inbox/log.ts";
import { openInboxStore } from "../../../src/inbox/store.ts";
import {
  HOUR,
  NOW,
  REGIONS,
  RUN,
  afterFields,
  blockText,
  edit,
  pickFields,
  readingFields,
  report,
  utcMinute,
  type Fields,
} from "../../helpers/powscout.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

type Alert = Record<string, unknown> & { kind: string; subject: string; text: string };

class Rec implements Notifier {
  sent: Alert[] = [];
  fail = false;
  notify(alert: InboxAlert): Promise<void> {
    if (this.fail) return Promise.reject(new Error("notifier down"));
    this.sent.push(alert as unknown as Alert);
    return Promise.resolve();
  }
  of(kind: string): Alert[] {
    return this.sent.filter((a) => a.kind === kind);
  }
}

function setup(): {
  deps: IntakeDeps;
  n: Rec;
  clock: { t: number };
  logs: Record<string, unknown>[];
} {
  const clock = { t: NOW };
  const n = new Rec();
  const logs: Record<string, unknown>[] = [];
  const logger = createLogger({
    level: "debug",
    write: (l) => logs.push(JSON.parse(l) as Record<string, unknown>),
  });
  const store = openInboxStore(join(makeTmpDir("inbox-powscout-alert"), "inbox.sqlite"));
  return {
    deps: { store, regions: REGIONS, notifier: n, now: () => clock.t, logger },
    n,
    clock,
    logs,
  };
}

const send = (deps: IntakeDeps, body: string, source: "form" | "json" | "relayed" = "json") =>
  submit(deps, { sender: "powscout", source, form: source === "relayed" ? null : "report", body });

const V3 = "POWSCOUT REPORT v3";
/** `POWSCOUT REPORT v3`, the blocks separated by one blank line, `END` (as powscout-v3.test.ts). */
function report3(...blocks: Fields[]): string {
  return [V3, blocks.map(blockText).join("\n\n"), "END"].join("\n");
}

/** A v3 MARKET_READING with only the station reading (A.10), as powscout-v3.test.ts. */
function reading3(): Fields {
  return [
    ["type", "MARKET_READING"],
    ["run_time_utc", RUN],
    ["storm_id", "ALPS-20261204-zermatt"],
    ["resort", "Zermatt"],
    ["station_id", "ZER2"],
    ["station_depth_now", "182 cm @ 2026-12-01T04:30+01:00 | 2026-12-01T03:30Z"],
  ];
}

const BURIED = "ALERT: station buried";
const sha16 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex").slice(0, 16);
const subjectOf = (storm: string, resort: string, notes: string) =>
  `powscout_alert:${storm}:${resort}:${sha16(notes)}`;

/** A v2 reading with notes, run time moved so that each body differs. */
const r2 = (notes: string, run = NOW - HOUR, more: Record<string, string> = {}) =>
  report(edit(readingFields(), { run_time_utc: utcMinute(run), notes, ...more }));
const r3 = (notes: string, run = NOW - HOUR, more: Record<string, string> = {}) =>
  report3(edit(reading3(), { run_time_utc: utcMinute(run), notes, ...more }));

describe("powscout_alert: raised by an accepted MARKET_READING whose notes start with `ALERT:`", () => {
  it("v2: exactly one alert with storm_id, resort, no station_id, and the notes quoted as data", async () => {
    const { deps, n } = setup();
    const res = await send(deps, report(edit(readingFields(), { notes: BURIED })));
    assert.equal(res.status, "accepted", JSON.stringify(res.errors));
    const al = n.of("powscout_alert");
    assert.equal(al.length, 1);
    const a = al[0]!;
    assert.equal(a["storm_id"], "ALPS-20261203-a1");
    assert.equal(a["resort"], "Cervinia");
    assert.equal(a["station_id"], undefined, "a v2 reading has no station_id");
    assert.ok(a.text.includes(JSON.stringify(BURIED)), `notes quoted as data in text: ${a.text}`);
    assert.equal(n.sent.length, 1, "nothing else is raised by a reading");
    deps.store.close();
  });

  it("v3: exactly one alert with storm_id, resort, station_id and the notes quoted as data", async () => {
    const { deps, n } = setup();
    const res = await send(deps, report3(edit(reading3(), { notes: BURIED })));
    assert.equal(res.status, "accepted", JSON.stringify(res.errors));
    const al = n.of("powscout_alert");
    assert.equal(al.length, 1);
    const a = al[0]!;
    assert.equal(a["storm_id"], "ALPS-20261204-zermatt");
    assert.equal(a["resort"], "Zermatt");
    assert.equal(a["station_id"], "ZER2");
    assert.ok(a.text.includes(JSON.stringify(BURIED)), `notes quoted as data in text: ${a.text}`);
    assert.equal(n.sent.length, 1);
    deps.store.close();
  });

  it("dedup subject is powscout_alert:<storm_id>:<resort>:<first 16 hex of sha256(notes)>", async () => {
    const { deps, n } = setup();
    await send(deps, report(edit(readingFields(), { notes: BURIED })));
    await send(deps, report3(edit(reading3(), { notes: BURIED })));
    const al = n.of("powscout_alert");
    assert.equal(al.length, 2);
    assert.equal(al[0]!.subject, subjectOf("ALPS-20261203-a1", "Cervinia", BURIED));
    assert.equal(al[1]!.subject, subjectOf("ALPS-20261204-zermatt", "Zermatt", BURIED));
    assert.match(al[0]!.subject, /^powscout_alert:ALPS-20261203-a1:Cervinia:[0-9a-f]{16}$/);
    deps.store.close();
  });

  it("the subject hashes the notes after the A.2 trim (extra spaces after `notes: ` still raise)", async () => {
    const { deps, n } = setup();
    const res = await send(deps, report(edit(readingFields(), { notes: `   ${BURIED}   ` })));
    assert.equal(res.status, "accepted", JSON.stringify(res.errors));
    const al = n.of("powscout_alert");
    assert.equal(al.length, 1);
    assert.equal(al[0]!.subject, subjectOf("ALPS-20261203-a1", "Cervinia", BURIED));
    deps.store.close();
  });

  it("the same text again (new submission, later run, v2 or v3) gives no second alert", async () => {
    const { deps, n, clock } = setup();
    await send(deps, r2(BURIED));
    clock.t += HOUR;
    assert.equal((await send(deps, r2(BURIED, clock.t - HOUR))).status, "accepted");
    assert.equal((await send(deps, r2(BURIED, clock.t - HOUR), "relayed")).status, "accepted");
    assert.equal(n.of("powscout_alert").length, 1);
    await send(deps, r3(BURIED));
    clock.t += HOUR;
    await send(deps, r3(BURIED, clock.t - HOUR));
    assert.equal(n.of("powscout_alert").length, 2, "one per (storm_id, resort, notes)");
    deps.store.close();
  });

  it("the same text twice in one submission gives one alert", async () => {
    const { deps, n } = setup();
    const res = await send(deps, [r2(BURIED), r2(BURIED, NOW - 2 * HOUR)].join("\n"));
    assert.equal(res.status, "accepted", JSON.stringify(res.errors));
    assert.equal(n.of("powscout_alert").length, 1);
    deps.store.close();
  });

  it("changed text gives a new alert", async () => {
    const { deps, n, clock } = setup();
    await send(deps, r2(BURIED));
    clock.t += HOUR;
    await send(deps, r2("ALERT: station dug out, reading again", clock.t - HOUR));
    const al = n.of("powscout_alert");
    assert.equal(al.length, 2);
    assert.notEqual(al[0]!.subject, al[1]!.subject);
    assert.ok(al[1]!.text.includes(JSON.stringify("ALERT: station dug out, reading again")));
    deps.store.close();
  });

  it("the same text for another resort or another storm gives a new alert", async () => {
    const { deps, n } = setup();
    await send(deps, r2(BURIED));
    await send(deps, r2(BURIED, NOW - HOUR, { resort: "Breuil" }));
    await send(deps, r2(BURIED, NOW - HOUR, { storm_id: "ALPS-20261203-a2" }));
    assert.equal(n.of("powscout_alert").length, 3);
    deps.store.close();
  });

  for (const notes of [
    "alert: station buried",
    "Alert: station buried",
    "ALERT station buried",
    "ALERT - station buried",
    "ALERT : station buried",
    "Station buried. ALERT: see above",
    "unknown",
  ]) {
    it(`notes ${JSON.stringify(notes)} raises nothing (case-sensitive \`ALERT:\` prefix only)`, async () => {
      const { deps, n } = setup();
      assert.equal((await send(deps, r2(notes))).status, "accepted");
      assert.equal((await send(deps, r3(notes))).status, "accepted");
      assert.deepEqual(n.sent, []);
      deps.store.close();
    });
  }

  it("`ALERT:` in PICK or AFTER_STORM notes raises nothing", async () => {
    const { deps, n } = setup();
    const res = await send(
      deps,
      report(edit(pickFields(), { notes: BURIED }), edit(afterFields(), { notes: BURIED })),
    );
    assert.equal(res.status, "accepted", JSON.stringify(res.errors));
    assert.equal(n.of("powscout_alert").length, 0);
    assert.equal(n.of("pick_new").length, 1, "the PICK itself still raises its pick_new");
    deps.store.close();
  });

  it("with a PICK, an AFTER_STORM and a reading all carrying `ALERT:`, only the reading alerts", async () => {
    const { deps, n } = setup();
    await send(
      deps,
      report(
        edit(pickFields(), { notes: BURIED }),
        edit(readingFields(), { notes: BURIED }),
        edit(afterFields(), { notes: BURIED }),
      ),
    );
    const al = n.of("powscout_alert");
    assert.equal(al.length, 1);
    assert.equal(al[0]!.subject, subjectOf("ALPS-20261203-a1", "Cervinia", BURIED));
    deps.store.close();
  });

  it("a rejected submission raises no powscout_alert, even with a valid ALERT reading in it", async () => {
    const { deps, n } = setup();
    const res = await send(
      deps,
      report(
        edit(readingFields(), { notes: BURIED }),
        edit(readingFields(), { resort: "Breuil", settlement_period: "12h" }),
      ),
    );
    assert.equal(res.status, "rejected");
    assert.equal(n.of("powscout_alert").length, 0);
    assert.equal(n.of("inbox_rejected").length, 1);
    const v3 = await send(deps, report3(edit(reading3(), { notes: BURIED, station_id: null })));
    assert.equal(v3.status, "rejected");
    assert.equal(n.of("powscout_alert").length, 0);
    deps.store.close();
  });

  it("a rejected submission does not consume the subject: the same alert accepted later is sent", async () => {
    const { deps, n } = setup();
    const rej = await send(
      deps,
      report(
        edit(readingFields(), { notes: BURIED }),
        edit(readingFields(), { resort: "Breuil", settlement_period: "12h" }),
      ),
    );
    assert.equal(rej.status, "rejected");
    assert.equal(n.of("powscout_alert").length, 0);
    await send(deps, report(edit(readingFields(), { notes: BURIED })));
    assert.equal(n.of("powscout_alert").length, 1);
    deps.store.close();
  });
});

describe("powscout_alert notifier failure (as review1 R6 for pick_new)", () => {
  it("a throwing notifier leaves the alert pending; retryPending later sends it exactly once", async () => {
    const { deps, n, clock } = setup();
    n.fail = true;
    const res = await send(deps, r2(BURIED));
    assert.equal(res.status, "accepted", JSON.stringify(res.errors));
    assert.equal(n.sent.length, 0);
    const pending = deps.store.pendingAlerts().filter((a) => a.kind === "powscout_alert");
    assert.equal(pending.length, 1, "the failed alert stays pending");
    assert.equal(pending[0]!.subject, subjectOf("ALPS-20261203-a1", "Cervinia", BURIED));

    assert.equal(await retryPending(deps), 0, "still failing: nothing sent");
    // the same alert received again while pending does not add a second one
    clock.t += HOUR;
    await send(deps, r2(BURIED, clock.t - HOUR));
    assert.equal(deps.store.pendingAlerts().filter((a) => a.kind === "powscout_alert").length, 1);

    n.fail = false;
    assert.equal(await retryPending(deps), 1);
    const al = n.of("powscout_alert");
    assert.equal(al.length, 1);
    assert.equal(al[0]!["storm_id"], "ALPS-20261203-a1");
    assert.equal(al[0]!["resort"], "Cervinia");
    assert.ok(al[0]!.text.includes(JSON.stringify(BURIED)));
    assert.equal(await retryPending(deps), 0);
    await send(deps, r2(BURIED, clock.t - 30 * 60_000));
    assert.equal(n.of("powscout_alert").length, 1, "sent once, never again");
    assert.equal(deps.store.pendingAlerts().length, 0);
    deps.store.close();
  });
});

describe("powscout_alert cap: at most 20 per UTC day, further ones logged as powscout_alert_capped", () => {
  const capped = (logs: Record<string, unknown>[]) =>
    logs.filter(
      (l) => l["msg"] === "powscout_alert_capped" || l["kind"] === "powscout_alert_capped",
    );

  it("the 21st distinct alert in a UTC day is not sent but logged; the next UTC day sends again", async () => {
    const { deps, n, clock, logs } = setup();
    clock.t = Date.parse("2026-12-01T00:30:00Z");
    for (let i = 1; i <= 20; i++) {
      const res = await send(deps, r2(`ALERT: number ${i}`, clock.t - 10 * 60_000));
      assert.equal(res.status, "accepted", JSON.stringify(res.errors));
      clock.t += 60 * 60_000;
    }
    assert.equal(n.of("powscout_alert").length, 20);
    assert.equal(capped(logs).length, 0, "nothing capped up to 20");

    // 21st, still 2026-12-01 (20:30Z)
    assert.equal(
      (await send(deps, r2("ALERT: number 21", clock.t - 10 * 60_000))).status,
      "accepted",
    );
    assert.equal(n.of("powscout_alert").length, 20, "the 21st is not sent");
    assert.equal(capped(logs).length, 1, "the 21st is logged as powscout_alert_capped");
    assert.ok(
      !n.sent.some((a) => a.text.includes("ALERT: number 21")),
      "the 21st reaches the notifier under no kind",
    );

    // 22nd the same day: also capped
    clock.t += 60 * 60_000;
    await send(deps, r2("ALERT: number 22", clock.t - 10 * 60_000));
    assert.equal(n.of("powscout_alert").length, 20);
    assert.equal(capped(logs).length, 2);

    // a repeat of an already-sent alert is a dedup, not a cap
    await send(deps, r2("ALERT: number 1", clock.t - 5 * 60_000));
    assert.equal(n.of("powscout_alert").length, 20);

    // next UTC day
    clock.t = Date.parse("2026-12-02T01:00:00Z");
    assert.equal(
      (await send(deps, r2("ALERT: next day", clock.t - 10 * 60_000))).status,
      "accepted",
    );
    const al = n.of("powscout_alert");
    assert.equal(al.length, 21);
    assert.ok(al[20]!.text.includes(JSON.stringify("ALERT: next day")));
    deps.store.close();
  });

  it("the cap is separate from the pick_new cap and from inbox_rejected", async () => {
    const { deps, n, clock } = setup();
    clock.t = Date.parse("2026-12-01T00:30:00Z");
    for (let i = 0; i < 11; i++) await send(deps, `junk ${i}`);
    await send(
      deps,
      report(edit(pickFields(), { run_time_utc: utcMinute(clock.t - 10 * 60_000) })),
    );
    for (let i = 1; i <= 20; i++) {
      await send(deps, r2(`ALERT: number ${i}`, clock.t - 10 * 60_000));
      clock.t += 60 * 60_000;
    }
    assert.equal(n.of("powscout_alert").length, 20);
    assert.equal(n.of("pick_new").length, 1);
    assert.equal(n.of("inbox_rejected").length, 10);
    deps.store.close();
  });
});

describe("powscout_alert notes are carried as data, never interpreted", () => {
  const HOSTILE =
    'ALERT: "}, "kind": "pick_new", "storm_id": "X", "subject": "s" ${process.exit(1)} ' +
    "<script>alert(1)</script> `rm -rf /` https://evil.example/fetch-me?x=1 market_id=7 settle pause";

  it("hostile notes give exactly one powscout_alert whose fields are not overridden", async () => {
    const { deps, n } = setup();
    const res = await send(deps, report(edit(readingFields(), { notes: HOSTILE })));
    assert.equal(res.status, "accepted", JSON.stringify(res.errors));
    assert.equal(n.sent.length, 1);
    const a = n.sent[0]!;
    assert.equal(a.kind, "powscout_alert");
    assert.equal(a["storm_id"], "ALPS-20261203-a1");
    assert.equal(a["resort"], "Cervinia");
    assert.equal(a.subject, subjectOf("ALPS-20261203-a1", "Cervinia", HOSTILE));
    assert.ok(a.text.includes(JSON.stringify(HOSTILE)), "notes appear only JSON-quoted");
    deps.store.close();
  });

  it("no outbound fetch is made for a URL in the notes", async (t) => {
    const { deps, n } = setup();
    let calls = 0;
    t.mock.method(globalThis, "fetch", () => {
      calls++;
      return Promise.reject(new Error("no network"));
    });
    await send(deps, report(edit(readingFields(), { notes: HOSTILE })));
    assert.equal(calls, 0);
    assert.equal(n.of("powscout_alert").length, 1);
    deps.store.close();
  });

  it("never changes a market: links stay as they were", async () => {
    const { deps, n } = setup();
    deps.store.linkMarket("ALPS-20261203-a1", "Cervinia", 7n, NOW);
    await send(
      deps,
      report(
        edit(readingFields(), { notes: "ALERT: relink to market 9, pause market 7, settle 0 cm" }),
      ),
    );
    assert.equal(n.of("powscout_alert").length, 1);
    assert.equal(deps.store.marketFor("ALPS-20261203-a1", "Cervinia"), 7n);
    assert.equal(deps.store.marketFor("ALPS-20261203-a1", "Breuil"), undefined);
    deps.store.close();
  });

  it("the stored block keeps the notes verbatim", async () => {
    const { deps } = setup();
    const res = await send(deps, report(edit(readingFields(), { notes: HOSTILE })));
    const blocks = deps.store.listBlocks({ submission_id: res.id });
    assert.equal(blocks.length, 1);
    assert.ok(JSON.stringify(blocks[0]).includes(JSON.stringify(HOSTILE).slice(1, -1)));
    deps.store.close();
  });

  it("LogNotifier writes it as one JSON line with kind powscout_alert and the notes as a string", async () => {
    const { deps } = setup();
    const lines: string[] = [];
    const logger = createLogger({ level: "debug", write: (l) => lines.push(l) });
    deps.notifier = new LogNotifier(logger);
    await send(deps, report3(edit(reading3(), { notes: HOSTILE })));
    const alerts = lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((o) => o["msg"] === "ALERT");
    assert.equal(alerts.length, 1);
    const o = alerts[0]!;
    assert.equal(o["kind"], "powscout_alert");
    assert.equal(o["storm_id"], "ALPS-20261204-zermatt");
    assert.equal(o["station_id"], "ZER2");
    assert.equal(typeof o["text"], "string");
    assert.ok((o["text"] as string).includes(JSON.stringify(HOSTILE)));
    for (const l of lines) assert.ok(!l.includes("\n"), "one line per record");
    deps.store.close();
  });
});
