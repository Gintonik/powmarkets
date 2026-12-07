// docs/oracle.md §14.4 "Project lead notifications" and Appendix A.6 (powscout_silent).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { submit, checkSilence, type IntakeDeps } from "../../../src/inbox/intake.ts";
import { LogNotifier, type InboxAlert, type Notifier } from "../../../src/inbox/notify.ts";
import { createLogger } from "../../../src/inbox/log.ts";
import { openInboxStore } from "../../../src/inbox/store.ts";
import {
  DAY,
  HOUR,
  NOW,
  REGIONS,
  afterFields,
  edit,
  heartbeat,
  pickFields,
  readingFields,
  report,
  utcMinute,
} from "../../helpers/powscout.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

class Rec implements Notifier {
  sent: InboxAlert[] = [];
  notify(alert: InboxAlert): Promise<void> {
    this.sent.push(alert);
    return Promise.resolve();
  }
  of(kind: InboxAlert["kind"]): InboxAlert[] {
    return this.sent.filter((a) => a.kind === kind);
  }
}

function setup(): { deps: IntakeDeps; n: Rec; clock: { t: number } } {
  const clock = { t: NOW };
  const n = new Rec();
  const store = openInboxStore(join(makeTmpDir("inbox-notify"), "inbox.sqlite"));
  return { deps: { store, regions: REGIONS, notifier: n, now: () => clock.t }, n, clock };
}

const send = (deps: IntakeDeps, body: string, source: "form" | "json" | "relayed" = "json") =>
  submit(deps, { sender: "powscout", source, form: source === "relayed" ? null : "report", body });

describe("submit", () => {
  it("returns id, status and block count, and stores the row", async () => {
    const { deps } = setup();
    const res = await send(deps, report(pickFields(), readingFields()));
    assert.equal(res.status, "accepted");
    assert.equal(res.blocks, 2);
    assert.deepEqual(res.errors, []);
    const row = deps.store.getSubmission(res.id)!;
    assert.equal(row.received_at, NOW);
    assert.equal(row.source, "json");
    deps.store.close();
  });

  it("relayed submissions get the 48 h run-time allowance, others 6 h", async () => {
    const { deps } = setup();
    const old = report(edit(pickFields(), { run_time_utc: utcMinute(NOW - 30 * HOUR) }));
    assert.equal((await send(deps, old, "json")).status, "rejected");
    assert.equal((await send(deps, old, "relayed")).status, "accepted");
    deps.store.close();
  });

  it("a rejected submission returns its errors", async () => {
    const { deps } = setup();
    const res = await send(deps, report(edit(pickFields(), { rank: "5" })));
    assert.equal(res.status, "rejected");
    assert.equal(res.blocks, 0);
    assert.ok(res.errors.some((e) => e.key === "rank" && e.line === 5));
    deps.store.close();
  });
});

describe("pick_new", () => {
  it("one alert per accepted PICK block, with storm, rank, resort, window, source and fair line", async () => {
    const { deps, n } = setup();
    const res = await send(
      deps,
      report(
        pickFields(),
        edit(pickFields(), { rank: "2", resort: "Champoluc" }),
        readingFields(),
        afterFields(),
      ),
    );
    const picks = n.of("pick_new");
    assert.equal(picks.length, 2);
    const a = picks.find((p) => p.rank === 1)!;
    assert.equal(a.submission_id, res.id);
    assert.equal(a.storm_id, "ALPS-20261203-a1");
    assert.equal(a.resort, "Cervinia");
    assert.equal(a.storm_window_utc, "2026-12-03T06:00Z/2026-12-05T06:00Z");
    assert.equal(a.settlement_source_url, "https://www.cervinia.it/en/snow-report");
    assert.equal(a.fair_line_cm, "45 cm");
    assert.ok(a.text.includes(JSON.stringify("Cervinia")), "untrusted text is quoted as data");
    assert.equal(picks.find((p) => p.rank === 2)!.resort, "Champoluc");
    deps.store.close();
  });

  it("readings, after-storm blocks and heartbeats raise no pick_new", async () => {
    const { deps, n } = setup();
    await send(deps, [report(readingFields(), afterFields()), heartbeat(NOW - HOUR)].join("\n"));
    assert.deepEqual(n.sent, []);
    deps.store.close();
  });

  it("the same pick sent again is not notified again", async () => {
    const { deps, n } = setup();
    await send(deps, report(pickFields()));
    await send(deps, report(pickFields()));
    assert.equal(n.of("pick_new").length, 1);
    deps.store.close();
  });

  it("a superseding pick with only other numbers changed is not notified", async () => {
    const { deps, n, clock } = setup();
    await send(deps, report(pickFields()));
    clock.t += HOUR;
    await send(
      deps,
      report(
        edit(pickFields(), {
          run_time_utc: utcMinute(clock.t),
          fair_line_cm: "50 cm",
          models_cm: "ICON-EU=70, IFS=66, GFS=50, GEM=48",
          settlement_source_url: "https://www.cervinia.it/en/snow-report?v=2",
        }),
      ),
    );
    assert.equal(n.of("pick_new").length, 1);
    deps.store.close();
  });

  it("a superseding pick with another resort is notified", async () => {
    const { deps, n, clock } = setup();
    await send(deps, report(pickFields()));
    clock.t += HOUR;
    await send(
      deps,
      report(edit(pickFields(), { run_time_utc: utcMinute(clock.t), resort: "Breuil" })),
    );
    const picks = n.of("pick_new");
    assert.equal(picks.length, 2);
    assert.equal(picks[1]!.resort, "Breuil");
    deps.store.close();
  });

  it("a superseding pick with another window is notified", async () => {
    const { deps, n, clock } = setup();
    await send(deps, report(pickFields()));
    clock.t += HOUR;
    await send(
      deps,
      report(
        edit(pickFields(), {
          run_time_utc: utcMinute(clock.t),
          storm_window_local: "2026-12-03T13:00+01:00/2026-12-05T07:00+01:00",
          storm_window_utc: "2026-12-03T12:00Z/2026-12-05T06:00Z",
        }),
      ),
    );
    assert.equal(n.of("pick_new").length, 2);
    deps.store.close();
  });

  it("a rejected submission raises no pick_new even if it holds valid PICK blocks", async () => {
    const { deps, n } = setup();
    await send(deps, report(pickFields(), edit(readingFields(), { settlement_period: "12h" })));
    assert.equal(n.of("pick_new").length, 0);
    assert.equal(n.of("inbox_rejected").length, 1);
    deps.store.close();
  });
});

describe("inbox_rejected", () => {
  const CANARY = "SECRETCANARY9X";

  it("carries the error count and the first 3 errors, never the body", async () => {
    const { deps, n } = setup();
    const body = report(
      edit(pickFields(), {
        rank: "9",
        country: "ita",
        // v0.9 (D32): freezing_level_m and wind are free text; two still-typed keys instead
        chance_20cm: "9999",
        rain_risk: "fast",
        resort: `${CANARY}${"r".repeat(70)}`,
        notes: `${CANARY} injected`,
      }),
    );
    const res = await send(deps, body);
    const rej = n.of("inbox_rejected");
    assert.equal(rej.length, 1);
    const a = rej[0]!;
    assert.equal(a.submission_id, res.id);
    assert.equal(a.error_count, res.errors.length);
    assert.ok(res.errors.length >= 5);
    assert.deepEqual(a.errors, res.errors.slice(0, 3));
    const all = JSON.stringify(a);
    assert.ok(!all.includes(CANARY), "the alert must not contain any part of the body");
    assert.ok(!all.includes("Southerly flow"), "the alert must not contain any part of the body");
    deps.store.close();
  });

  it("at most 10 per UTC day; the 11th is not sent; the next day sends again", async () => {
    const { deps, n, clock } = setup();
    clock.t = Date.parse("2026-12-01T00:00:00Z");
    for (let i = 0; i < 11; i++) {
      await send(deps, `junk ${i}`);
      clock.t += HOUR;
    }
    assert.equal(n.of("inbox_rejected").length, 10);
    assert.equal(
      deps.store.listSubmissions().length,
      11,
      "every rejected submission is still stored",
    );
    clock.t = Date.parse("2026-12-02T00:00:00Z");
    await send(deps, "junk next day");
    assert.equal(n.of("inbox_rejected").length, 11);
    deps.store.close();
  });
});

describe("powscout_silent (A.6)", () => {
  it("nothing ever received: no alert", async () => {
    const { deps, n, clock } = setup();
    clock.t = NOW + 5 * DAY;
    assert.equal(await checkSilence(deps), false);
    assert.deepEqual(n.sent, []);
    deps.store.close();
  });

  it("fires at 12 h after the last accepted report or heartbeat, once per UTC day", async () => {
    const { deps, n, clock } = setup();
    clock.t = Date.parse("2026-12-01T00:00:00Z");
    await send(deps, heartbeat(clock.t - HOUR));
    clock.t = Date.parse("2026-12-01T12:00:00Z") - 1;
    assert.equal(await checkSilence(deps), false);
    clock.t = Date.parse("2026-12-01T12:00:00Z");
    assert.equal(await checkSilence(deps), true);
    clock.t = Date.parse("2026-12-01T20:00:00Z");
    assert.equal(await checkSilence(deps), false, "once per day");
    clock.t = Date.parse("2026-12-02T01:00:00Z");
    assert.equal(await checkSilence(deps), true, "again the next UTC day");
    const s = n.of("powscout_silent");
    assert.equal(s.length, 2);
    assert.equal(s[0]!.last_seen, Date.parse("2026-12-01T00:00:00Z"));
    deps.store.close();
  });

  it("a report resets the silence timer", async () => {
    const { deps, clock } = setup();
    clock.t = Date.parse("2026-12-01T00:00:00Z");
    await send(deps, heartbeat(clock.t));
    clock.t = Date.parse("2026-12-01T10:00:00Z");
    await send(deps, report(edit(pickFields(), { run_time_utc: utcMinute(clock.t - HOUR) })));
    clock.t = Date.parse("2026-12-01T21:59:00Z");
    assert.equal(await checkSilence(deps), false);
    clock.t = Date.parse("2026-12-01T22:00:00Z");
    assert.equal(await checkSilence(deps), true);
    deps.store.close();
  });

  it("rejected submissions do not reset it", async () => {
    const { deps, clock } = setup();
    clock.t = Date.parse("2026-12-01T00:00:00Z");
    await send(deps, heartbeat(clock.t));
    clock.t = Date.parse("2026-12-01T11:00:00Z");
    await send(deps, "junk");
    clock.t = Date.parse("2026-12-01T12:00:00Z");
    assert.equal(await checkSilence(deps), true);
    deps.store.close();
  });

  it("relayed heartbeats count", async () => {
    const { deps, clock } = setup();
    clock.t = Date.parse("2026-12-01T00:00:00Z");
    await send(deps, heartbeat(clock.t));
    clock.t = Date.parse("2026-12-01T11:00:00Z");
    await send(deps, heartbeat(clock.t - HOUR), "relayed");
    clock.t = Date.parse("2026-12-01T12:00:00Z");
    assert.equal(await checkSilence(deps), false);
    deps.store.close();
  });
});

describe("LogNotifier", () => {
  it("writes one warn line `ALERT` with the alert fields at top level", async () => {
    const lines: string[] = [];
    const logger = createLogger({ level: "debug", write: (l) => lines.push(l) });
    await new LogNotifier(logger).notify({
      kind: "pick_new",
      subject: "s",
      text: 'new pick "Cervinia"',
      storm_id: "ALPS-20261203-a1",
      rank: 1,
    });
    assert.equal(lines.length, 1);
    const o = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.equal(o["level"], "warn");
    assert.equal(o["msg"], "ALERT");
    assert.equal(o["kind"], "pick_new");
    assert.equal(o["storm_id"], "ALPS-20261203-a1");
    assert.equal(o["rank"], 1);
  });
});
