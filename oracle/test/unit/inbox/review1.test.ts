// Regression tests for review + security audit 1 of the PowScout inbox (items R1–R15).
// Spec: docs/oracle.md §13, §14.5, A.1 and A.6 as amended after that review.
import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { POWSCOUT_KEYS, parsePowscout } from "../../../src/inbox/powscout.ts";
import { checkSilence, retryPending, submit, type IntakeDeps } from "../../../src/inbox/intake.ts";
import type { InboxAlert, Notifier } from "../../../src/inbox/notify.ts";
import { openInboxStore } from "../../../src/inbox/store.ts";
import { createLogger } from "../../../src/inbox/log.ts";
import { runCli, type CliIo } from "../../../src/inbox/cli.ts";
import { startInbox } from "../../../src/inbox/main.ts";
import {
  DAY,
  HOUR,
  MINUTE,
  NOW,
  ORIGIN,
  REGIONS,
  assertErrorAt,
  assertErrorAtOneOf,
  assertOk,
  assertRejected,
  ctx,
  edit,
  filler,
  fullReport,
  heartbeat,
  lineOf,
  pickFields,
  readingFields,
  report,
  utcMinute,
  type Fields,
} from "../../helpers/powscout.ts";
import {
  FlakyNotifier,
  RecordingNotifier,
  acceptedId,
  getNonce,
  postForm,
  postJson,
  rawHalfClosed,
  request,
  sha256hex,
  startTestServer,
  submitForm,
  type StartOpts,
  type TestServer,
} from "../../helpers/http.ts";
import { ORACLE_ROOT, REGIONS_YAML, REPO_ROOT } from "../../helpers/paths.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const parse = (text: string, over: Parameters<typeof ctx>[0] = {}) =>
  parsePowscout(text, ctx(over));

async function start(t: TestContext, o: StartOpts = {}): Promise<TestServer> {
  const ts = await startTestServer(o);
  t.after(() => ts.close());
  return ts;
}

class Rec implements Notifier {
  sent: InboxAlert[] = [];
  fail = false;
  notify(alert: InboxAlert): Promise<void> {
    if (this.fail) return Promise.reject(new Error("notifier down"));
    this.sent.push(alert);
    return Promise.resolve();
  }
  of(kind: string): InboxAlert[] {
    return this.sent.filter((a) => a.kind === kind);
  }
}

function intake(): { deps: IntakeDeps; n: Rec; clock: { t: number }; logs: string[]; db: string } {
  const clock = { t: NOW };
  const n = new Rec();
  const logs: string[] = [];
  const db = join(makeTmpDir("inbox-r1"), "inbox.sqlite");
  const deps: IntakeDeps = {
    store: openInboxStore(db),
    regions: REGIONS,
    notifier: n,
    now: () => clock.t,
    logger: createLogger({ level: "debug", write: (l) => logs.push(l) }),
  };
  return { deps, n, clock, logs, db };
}

const send = (deps: IntakeDeps, body: string, source: "form" | "json" | "relayed" = "form") =>
  submit(deps, {
    sender: "powscout",
    source,
    form: source === "relayed" ? null : "report",
    note: source === "relayed" ? "test relay" : null,
    body,
  });

// ---------------------------------------------------------------------------------------------
describe("R1 Referrer-Policy: same-origin", () => {
  it("the form page sends Referrer-Policy: same-origin", async (t) => {
    const ts = await start(t);
    const r = await request({ port: ts.port, path: ts.path() });
    assert.equal(r.status, 200);
    assert.equal(r.headers["referrer-policy"], "same-origin");
  });

  it("404 and error responses send it too", async (t) => {
    const ts = await start(t);
    assert.equal(
      (await request({ port: ts.port, path: "/nope" })).headers["referrer-policy"],
      "same-origin",
    );
    const f = await postJson(ts, { token: "x", report: "y" });
    assert.equal(f.headers["referrer-policy"], "same-origin");
  });

  it("Origin: null is still refused with 403", async (t) => {
    const ts = await start(t);
    const r = await postJson(
      ts,
      { token: ts.token, report: fullReport() },
      { headers: { Origin: "null" } },
    );
    assert.equal(r.status, 403);
    assert.equal(ts.store.listSubmissions().length, 0);
  });
});

// ---------------------------------------------------------------------------------------------
describe("R2 the 32 KiB limit applies to the decoded report", () => {
  const padded = (bytes: number) => {
    const rep = fullReport();
    const text = filler(bytes - Buffer.byteLength(rep) - 1) + "\n" + rep;
    assert.equal(Buffer.byteLength(text), bytes);
    return text;
  };

  it("a form-encoded report of about 30 KiB is accepted", async (t) => {
    const ts = await start(t);
    const text = padded(30 * 1024);
    const r = await submitForm(ts, text);
    assert.equal(r.status, 200, r.body.slice(0, 300));
    assert.equal(ts.store.getSubmission(acceptedId(r).id)!.body, text);
  });

  it("a form-encoded report of exactly 32768 decoded bytes is accepted", async (t) => {
    const ts = await start(t);
    const r = await submitForm(ts, padded(32 * 1024));
    assert.equal(r.status, 200, r.body.slice(0, 300));
  });

  it("a form-encoded report of 32769 decoded bytes is stored rejected and notified (422)", async (t) => {
    const ts = await start(t);
    const text = padded(32 * 1024 + 1);
    const r = await submitForm(ts, text);
    assert.equal(r.status, 422);
    const rows = ts.store.listSubmissions();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.status, "rejected");
    assert.equal(rows[0]!.body, text);
    assert.ok(
      rows[0]!.errors.some((e) => e.line === 0 && e.key === null),
      JSON.stringify(rows[0]!.errors),
    );
    assert.equal(ts.notifier.of("inbox_rejected").length, 1);
  });

  it("a JSON report of 32769 decoded bytes is stored rejected (422)", async (t) => {
    const ts = await start(t);
    const r = await postJson(ts, { token: ts.token, report: padded(32 * 1024 + 1) });
    assert.equal(r.status, 422);
    assert.equal(ts.store.listSubmissions()[0]!.status, "rejected");
    assert.equal(ts.notifier.of("inbox_rejected").length, 1);
  });
});

// ---------------------------------------------------------------------------------------------
describe("R3 near-miss POWSCOUT lines, report count, repeated (storm_id, rank)", () => {
  for (const line of [
    "POWSCOUT REPORT V2",
    "POWSCOUT REPORT v5",
    "powscout report v2",
    "POWSCOUT 2026-12-01T07:00Z-no picks",
    "POWSCOUT 2026-12-01T07:00Z — no pick",
    "POWSCOUT 2026-12-01T07:00 — no picks",
    "POWSCOUT  2026-12-01T07:00Z — no picks",
  ]) {
    it(`${JSON.stringify(line)} outside a report is an error on its line`, () => {
      assertErrorAt(parse([fullReport(), line].join("\n")), lineOf(fullReport(), "END") + 1, null);
      assertErrorAt(parse([line, fullReport()].join("\n")), 1, null);
    });
  }

  // v0.9 (D32): only lines matching ^POWSCOUT\s+(REPORT\b|\d{4}-) (case-insensitive) are near
  // misses; other lines starting with PowScout are chat noise.
  for (const line of ["PowScout here, today's report:", "  POWSCOUT"]) {
    it(`${JSON.stringify(line)} outside a report is chat noise since v0.9`, () => {
      assertOk(parse([fullReport(), line].join("\n")));
      assertOk(parse([line, fullReport()].join("\n")));
    });
  }

  it("ordinary chat that mentions PowScout later in the line is still noise", () => {
    assertOk(parse(["Thanks PowScout!", fullReport()].join("\n")));
  });

  it("4 reports are accepted, 5 are refused", () => {
    const one = () => report(readingFields());
    assertOk(parse(Array.from({ length: 4 }, one).join("\n")));
    assertRejected(parse(Array.from({ length: 5 }, one).join("\n")));
  });

  it("two PICK blocks with the same (storm_id, rank) in one report are refused", () => {
    const text = report(pickFields(), edit(pickFields(), { resort: "Breuil" }));
    assertErrorAtOneOf(parse(text), null, ["storm_id", "rank"]);
  });

  it("... also across two reports of the same submission", () => {
    const text = [report(pickFields()), report(edit(pickFields(), { resort: "Breuil" }))].join(
      "\n",
    );
    assertErrorAtOneOf(parse(text), null, ["storm_id", "rank"]);
  });

  it("the same rank for another storm, or another rank for the same storm, is fine", () => {
    assertOk(
      parse(
        report(
          pickFields(),
          edit(pickFields(), { storm_id: "ALPS-20261203-a2" }),
          edit(pickFields(), { rank: "2", resort: "Champoluc" }),
        ),
      ),
    );
  });
});

// ---------------------------------------------------------------------------------------------
describe("R4 a late PICK never notifies", () => {
  it("an older run received later (not the current pick) raises no pick_new", async () => {
    const { deps, n } = intake();
    await send(deps, report(pickFields()));
    assert.equal(n.of("pick_new").length, 1);
    const late = report(
      edit(pickFields(), { run_time_utc: utcMinute(NOW - 20 * HOUR), resort: "Breuil" }),
    );
    const res = await send(deps, late, "relayed");
    assert.equal(res.status, "accepted");
    assert.equal(deps.store.currentPick("ALPS-20261203-a1", 1)!.resort, "Cervinia");
    assert.equal(n.of("pick_new").length, 1);
    deps.store.close();
  });
});

// ---------------------------------------------------------------------------------------------
describe("R5 powscout_silent measured from the first start when nothing was received", () => {
  const T0 = Date.parse("2026-12-01T00:00:00Z");

  it("markStarted keeps the first start time, across a reopen", () => {
    const { deps, db } = intake();
    assert.equal(deps.store.firstStartedAt(), undefined);
    deps.store.markStarted(T0);
    deps.store.markStarted(T0 + 5 * HOUR);
    assert.equal(deps.store.firstStartedAt(), T0);
    deps.store.close();
    const again = openInboxStore(db);
    again.markStarted(T0 + DAY);
    assert.equal(again.firstStartedAt(), T0);
    again.close();
  });

  it("12 h after the first start with nothing received: one alert per UTC day", async () => {
    const { deps, n, clock } = intake();
    deps.store.markStarted(T0);
    clock.t = T0 + 12 * HOUR - 1;
    assert.equal(await checkSilence(deps), false);
    clock.t = T0 + 12 * HOUR;
    assert.equal(await checkSilence(deps), true);
    clock.t = T0 + 20 * HOUR;
    assert.equal(await checkSilence(deps), false);
    clock.t = T0 + DAY + HOUR;
    assert.equal(await checkSilence(deps), true);
    assert.equal(n.of("powscout_silent").length, 2);
    deps.store.close();
  });

  it("startInbox records the first start in the DB, and a restart keeps it", async () => {
    const s = mainSetup();
    const a = await startInbox(s.env, { ...s.overrides, now: () => T0 });
    await a.close();
    const b = await startInbox(s.env, { ...s.overrides, now: () => T0 + 5 * HOUR });
    await b.close();
    const store = openInboxStore(s.env["INBOX_DB"]!);
    assert.equal(store.firstStartedAt(), T0);
    store.close();
  });
});

// ---------------------------------------------------------------------------------------------
describe("R6 failed notifications are logged and retried; pending counts toward the cap", () => {
  it("a failed notify is logged at error level without body or token, then retried until sent", async () => {
    const { deps, n, logs } = intake();
    n.fail = true;
    const canary = "BODYCANARYR6";
    const res = await send(deps, report(edit(pickFields(), { notes: canary })));
    assert.equal(res.status, "accepted");
    const errs = logs
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((o) => o["level"] === "error");
    assert.ok(errs.length >= 1, `expected an error log line, got ${logs.join("\n")}`);
    assert.ok(!logs.join("\n").includes(canary), "logs must not contain the body");
    assert.equal(await retryPending(deps), 0, "still failing: nothing sent");
    n.fail = false;
    assert.equal(await retryPending(deps), 1);
    assert.equal(n.of("pick_new").length, 1);
    assert.equal(await retryPending(deps), 0);
    deps.store.close();
  });

  it("pending inbox_rejected alerts count toward the 10/day cap", async () => {
    const { deps, n, clock } = intake();
    n.fail = true;
    clock.t = Date.parse("2026-12-01T00:00:00Z");
    for (let i = 0; i < 11; i++) {
      await send(deps, `junk ${i}`);
      clock.t += MINUTE;
    }
    n.fail = false;
    await retryPending(deps);
    await retryPending(deps);
    assert.equal(n.of("inbox_rejected").length, 10);
    deps.store.close();
  });

  it("the periodic timer of startInbox retries a failed alert", async (t) => {
    const s = mainSetup();
    const flaky = new FlakyNotifier(1);
    const srv = await startInbox(s.env, {
      ...s.overrides,
      notifier: flaky,
      silenceCheckIntervalMs: 50,
    });
    t.after(() => srv.close());
    const r = await request({
      port: srv.port,
      method: "POST",
      path: `/in/${s.secret}/report`,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: s.token, report: report(pickFields()) }),
    });
    assert.equal(r.status, 200);
    const deadline = Date.now() + 5_000;
    while (flaky.sent.length === 0 && Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, 25));
    }
    assert.equal(flaky.sent.filter((a) => a.kind === "pick_new").length, 1);
    assert.ok(flaky.calls >= 2);
  });
});

// ---------------------------------------------------------------------------------------------
describe("R7 + R14 CLI", () => {
  function cli() {
    const db = join(makeTmpDir("inbox-r1-cli"), "inbox.sqlite");
    const out: string[] = [];
    const io = (stdin?: string | Uint8Array): CliIo => ({
      env: { INBOX_DB: db, INBOX_REGIONS: REGIONS_YAML, INBOX_NOTIFIER: "log" },
      ...(stdin === undefined ? {} : { stdin }),
      now: () => NOW,
      notifier: new RecordingNotifier(),
      out: (s) => out.push(s),
      err: (s) => out.push(s),
    });
    const count = () => {
      if (!existsSync(db)) return 0;
      const s = openInboxStore(db);
      try {
        return s.listSubmissions().length;
      } finally {
        s.close();
      }
    };
    return { db, out, io, count };
  }
  const SUBMIT = ["submit", "--relayed", "--note", "the operator"];

  it("invalid UTF-8 on stdin is a usage error; nothing is stored", async () => {
    const c = cli();
    const bytes = Buffer.concat([
      Buffer.from(fullReport() + "\n", "utf8"),
      Buffer.from([0xff, 0xfe, 0x41]),
    ]);
    assert.equal(await runCli(SUBMIT, c.io(bytes)), 2);
    assert.equal(c.count(), 0);
  });

  it("a valid UTF-8 byte stdin is accepted", async () => {
    const c = cli();
    assert.equal(await runCli(SUBMIT, c.io(Buffer.from(fullReport(), "utf8"))), 0);
  });

  it("invalid UTF-8 on the real stdin is refused too (script)", () => {
    const db = join(makeTmpDir("inbox-r1-cli-spawn"), "inbox.sqlite");
    const r = spawnSync(process.execPath, [join(ORACLE_ROOT, "src/inbox/cli.ts"), ...SUBMIT], {
      input: Buffer.from([0x50, 0x4f, 0xff, 0x0a]),
      env: { PATH: process.env["PATH"] ?? "", INBOX_DB: db, INBOX_REGIONS: REGIONS_YAML },
      timeout: 30_000,
    });
    assert.equal(r.status, 2, `${String(r.stdout)}\n${String(r.stderr)}`);
  });

  it("--note is required for submit --relayed", async () => {
    const c = cli();
    assert.equal(await runCli(["submit", "--relayed"], c.io(fullReport())), 2);
    assert.equal(
      await runCli(["submit", "--relayed", "--sender", "snowbot"], c.io(fullReport())),
      2,
    );
    assert.equal(c.count(), 0);
  });

  for (const resort of [" Cervinia", "Cervinia ", "\tCervinia"]) {
    it(`link refuses a resort with leading or trailing space ${JSON.stringify(resort)}`, async () => {
      const c = cli();
      assert.equal(await runCli(["link", "ALPS-20261203-a1", resort, "42"], c.io()), 2);
    });
  }

  it("link counts the resort length in code points (64 accepted, 65 refused)", async () => {
    const c = cli();
    const peak = "\u{1F3D4}"; // one code point, two UTF-16 units
    // A.7 (2026-12-02): link needs a stored PICK naming exactly this resort.
    const pick = report(edit(pickFields(), { resort: peak.repeat(64) }));
    assert.equal(await runCli(SUBMIT, c.io(pick)), 0, c.out.join("\n"));
    assert.equal(
      await runCli(["link", "ALPS-20261203-a1", peak.repeat(64), "1"], c.io()),
      0,
      c.out.join("\n"),
    );
    assert.equal(await runCli(["link", "ALPS-20261203-a2", peak.repeat(65), "2"], c.io()), 2);
  });

  it(
    "link reports a database error as a database error, not as 'already linked'",
    { skip: process.getuid?.() === 0 && "root ignores file modes" },
    async () => {
      const c = cli();
      // A.7 (2026-12-02): both links need a stored PICK, so the second fails only on the write.
      assert.equal(await runCli(SUBMIT, c.io(report(pickFields()))), 0, c.out.join("\n"));
      const breuil = edit(pickFields(), {
        storm_id: "ALPS-20261203-a2",
        resort: "Breuil",
        run_time_utc: utcMinute(NOW - 3 * HOUR),
      });
      assert.equal(await runCli(SUBMIT, c.io(report(breuil))), 0, c.out.join("\n"));
      assert.equal(await runCli(["link", "ALPS-20261203-a1", "Cervinia", "42"], c.io()), 0);
      chmodSync(c.db, 0o400);
      c.out.length = 0;
      const code = await runCli(["link", "ALPS-20261203-a2", "Breuil", "43"], c.io());
      assert.equal(code, 2, c.out.join("\n"));
      assert.ok(!/already linked/i.test(c.out.join("\n")), c.out.join("\n"));
      chmodSync(c.db, 0o600);
    },
  );

  it("R14: a new DB file created by submit has mode 0600", async () => {
    const c = cli();
    assert.equal(await runCli(SUBMIT, c.io(fullReport())), 0);
    assert.equal(statSync(c.db).mode & 0o777, 0o600);
  });

  it("R14: a new DB file created by link has mode 0600", async () => {
    const c = cli();
    // A.7 (2026-12-02): on a fresh DB there is no PICK, so link refuses (exit 1); the file it
    // opened to look for one must still be 0600.
    assert.equal(await runCli(["link", "ALPS-20261203-a1", "Cervinia", "42"], c.io()), 1);
    assert.ok(existsSync(c.db), "link did not create the DB file");
    assert.equal(statSync(c.db).mode & 0o777, 0o600);
    // And a link that succeeds after a PICK leaves the mode at 0600.
    assert.equal(await runCli(SUBMIT, c.io(report(pickFields()))), 0, c.out.join("\n"));
    assert.equal(await runCli(["link", "ALPS-20261203-a1", "Cervinia", "42"], c.io()), 0);
    assert.equal(statSync(c.db).mode & 0o777, 0o600);
  });
});

// ---------------------------------------------------------------------------------------------
describe("R8 parser strictness", () => {
  for (const tz of ["Etc/GMT-1", "Etc/UTC", "UTC", "GMT", "Etc/GMT"]) {
    it(`resort_timezone ${tz} is refused (Area/City only)`, () => {
      const text = report(edit(pickFields(), { resort_timezone: tz }));
      assertErrorAt(parse(text), lineOf(text, "resort_timezone: "), "resort_timezone");
    });
  }

  it("settlement_value_now's local offset must be the zone's offset when resort_timezone is given", () => {
    const ok = report(edit(readingFields(), { resort_timezone: "Europe/Rome" }));
    assertOk(parse(ok));
    const bad = report(
      edit(readingFields(), {
        resort_timezone: "Europe/Rome",
        settlement_value_now: "12 cm @ 2026-12-01T05:30+02:00 | 2026-12-01T03:30Z",
      }),
    );
    assertErrorAtOneOf(parse(bad), null, ["settlement_value_now", "resort_timezone"]);
  });

  it("... also in a PICK", () => {
    const bad = report(
      edit(pickFields(), {
        settlement_value_now: "0 cm @ 2026-12-01T03:30+00:00 | 2026-12-01T03:30Z",
      }),
    );
    assertErrorAtOneOf(parse(bad), null, ["settlement_value_now", "resort_timezone"]);
  });

  describe("heartbeat freshness follows the run_time_utc rule", () => {
    it("exactly now and exactly 6 h old are accepted", () => {
      assertOk(parse(heartbeat(NOW)));
      assertOk(parse(heartbeat(NOW - 6 * HOUR)));
    });
    it("1 minute in the future is refused", () => {
      const r = parse(["hi", heartbeat(NOW + MINUTE)].join("\n"));
      assertRejected(r);
      assert.ok(
        r.errors.some((e) => e.line === 2),
        JSON.stringify(r.errors),
      );
    });
    it("6 h 1 min old is refused", () => {
      assertRejected(parse(heartbeat(NOW - 6 * HOUR - MINUTE)));
    });
    it("relayed: 48 h old accepted, 48 h 1 min refused, future refused", () => {
      assertOk(parse(heartbeat(NOW - 48 * HOUR), { relayed: true }));
      assertRejected(parse(heartbeat(NOW - 48 * HOUR - MINUTE), { relayed: true }));
      assertRejected(parse(heartbeat(NOW + MINUTE), { relayed: true }));
    });
  });

  for (const [name, ch] of [
    ["RLO (bidi override)", "‮"],
    ["LRI (bidi isolate)", "⁦"],
    ["zero-width space", "​"],
    ["zero-width joiner", "‍"],
    ["BOM / ZWNBSP", "﻿"],
    ["soft hyphen", "­"],
    ["line separator U+2028", " "],
    ["paragraph separator U+2029", " "],
    ["NBSP", " "],
  ] as const) {
    it(`a value containing ${name} is refused at that line and key`, () => {
      const text = report(edit(pickFields(), { notes: `calm${ch}evening` }));
      assertErrorAt(parse(text), lineOf(text, "notes: "), "notes");
    });
    it(`a trailing ${name} is not trimmed away`, () => {
      const text = report(edit(pickFields(), { resort: `Cervinia${ch}` }));
      assertErrorAt(parse(text), lineOf(text, "resort: "), "resort");
    });
  }
});

// ---------------------------------------------------------------------------------------------
describe("R9 no input text echoed: keys only if they are Appendix A keys", () => {
  const known = new Set(POWSCOUT_KEYS);
  const BAD: string[] = [
    report(edit(pickFields(), { zzcanarykey: "x" })),
    ["POWSCOUT REPORT v2", "type: PICK", "Zzcanary: 1", "END"].join("\n"),
    ["POWSCOUT REPORT v2", "type: PICK", "zz-canary: 1", "END"].join("\n"),
    ["POWSCOUT REPORT v2", "zzcanary: PICK", "END"].join("\n"),
    report(edit(pickFields(), { rank: "zzcanary" })),
  ];

  for (const [i, text] of BAD.entries()) {
    it(`every error key is null or an A.4 key, and no message echoes input (#${i + 1})`, () => {
      const r = parse(text);
      assertRejected(r);
      for (const e of r.errors) {
        assert.ok(e.key === null || known.has(e.key), `key ${String(e.key)} echoed`);
        assert.ok(!/zz-?canary/i.test(e.message), e.message);
      }
    });
  }

  it("the rejected page, the JSON errors and the alert never echo unknown keys or values", async (t) => {
    const ts = await start(t);
    const text = [
      "POWSCOUT REPORT v2",
      "type: PICK",
      "qqcanarykey: QQVALUECANARY",
      "<b>QQLINECANARY</b>",
      "rank: QQRANKCANARY",
      "END",
    ].join("\n");
    const page = await submitForm(ts, text);
    assert.equal(page.status, 422);
    const json = await postJson(ts, { token: ts.token, report: text });
    assert.equal(json.status, 422);
    const alerts = JSON.stringify(ts.notifier.of("inbox_rejected"));
    for (const [where, s] of [
      ["page", page.body],
      ["json", json.body],
      ["alert", alerts],
    ] as const) {
      assert.ok(!/QQ\w*CANARY|qqcanarykey/i.test(s), `${where} echoes input: ${s.slice(0, 400)}`);
    }
    assert.ok(page.body.includes("line 3"), "line numbers are still listed");
  });
});

// ---------------------------------------------------------------------------------------------
describe("R10 fields view and request errors", () => {
  for (const [name, ch] of [
    ["TAB", "\t"],
    ["NBSP", " "],
    ["U+2028", " "],
  ] as const) {
    it(`a field value ending in ${name} is an error, not trimmed away`, async (t) => {
      const ts = await start(t);
      const nonce = await getNonce(ts);
      const fields = Object.fromEntries(edit(pickFields(), { resort: `Cervinia${ch}` }));
      const r = await postForm(ts, { token: ts.token, nonce, ...fields });
      assert.ok(r.status === 400 || r.status === 422, `status ${r.status}`);
      assert.ok(ts.store.listSubmissions().every((s) => s.status === "rejected"));
      assert.deepEqual(ts.store.listBlocks(), []);
    });
  }

  it("a form with both `report` and individual fields is a 400, nothing stored", async (t) => {
    const ts = await start(t);
    const nonce = await getNonce(ts);
    const r = await postForm(ts, {
      token: ts.token,
      nonce,
      report: fullReport(),
      type: "PICK",
      rank: "1",
    });
    assert.equal(r.status, 400);
    assert.equal(ts.store.listSubmissions().length, 0);
  });

  it("a request stream that ends early answers 400, not 413", async (t) => {
    const ts = await start(t);
    const status = await rawHalfClosed(
      ts.port,
      `POST ${ts.path()} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n` +
        `Content-Length: 1000\r\n\r\n{"token":"${ts.token}","report":"POWS`,
    );
    assert.equal(status, 400);
    assert.equal(ts.store.listSubmissions().length, 0);
  });
});

// ---------------------------------------------------------------------------------------------
describe("R11 rate-limit store", () => {
  it("IPv6 clients are grouped by /64", async (t) => {
    const ts = await start(t);
    const xff = (v: string) => ({ "X-Forwarded-For": v });
    for (let i = 0; i < 60; i++) {
      const ip = `2001:db8:1:2:${((i * 7919) % 65536).toString(16)}:${i.toString(16)}:0:1`;
      assert.equal(
        (await request({ port: ts.port, path: ts.path(), headers: xff(ip) })).status,
        200,
        `#${i + 1}`,
      );
    }
    for (const same of ["2001:db8:1:2::ffff", "2001:0db8:0001:0002:0000:0000:0000:0009"]) {
      assert.equal(
        (await request({ port: ts.port, path: ts.path(), headers: xff(same) })).status,
        429,
        same,
      );
    }
    assert.equal(
      (await request({ port: ts.port, path: ts.path(), headers: xff("2001:db8:1:3::1") })).status,
      200,
    );
  });

  it(
    "~20k distinct IPs: no ip_hour row older than 2 windows remains, and cost per request stays flat",
    { timeout: 600_000 },
    async (t) => {
      const ts = await start(t);
      const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
      t.after(() => {
        agent.destroy();
      });
      const h0 = Date.parse("2026-12-01T10:00:00Z");
      ts.clock.t = h0;
      const N = 20_000;
      const times: number[] = [];
      for (let i = 0; i < N; i++) {
        if (i === N / 2) ts.clock.t = h0 + 2 * HOUR;
        const ip = `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
        const t0 = performance.now();
        const r = await request({
          port: ts.port,
          path: "/nope",
          headers: { "X-Forwarded-For": ip },
          agent,
        });
        times.push(performance.now() - t0);
        assert.equal(r.status, 404, `request ${i}`);
      }
      const db = new DatabaseSync(ts.dbPath, { readOnly: true });
      const cur = Math.floor(ts.clock.t / HOUR);
      const row = db
        .prepare("SELECT count(*) AS n FROM counters WHERE kind = 'ip_hour' AND win < ?")
        .get(cur - 1) as { n: number };
      db.close();
      assert.equal(row.n, 0, "ip_hour rows older than the previous window must be pruned");
      const avg = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
      const first = avg(times.slice(0, 1000));
      const last = avg(times.slice(-1000));
      assert.ok(
        last <= first * 5 + 2,
        `first 1k avg ${first.toFixed(3)} ms, last 1k avg ${last.toFixed(3)} ms`,
      );
    },
  );
});

// ---------------------------------------------------------------------------------------------
describe("R12 pick_new cap: 50 per UTC day, then one pick_cap_reached per day", () => {
  const picks = (from: number, n: number, run: number): Fields[] =>
    Array.from({ length: n }, (_, i) =>
      edit(pickFields(), { storm_id: `ALPS-20261203-p${from + i}`, run_time_utc: utcMinute(run) }),
    );
  /** Valid submissions: 2 reports × 12 blocks each, under the 32 KiB decoded limit (A.1). */
  const bodies = (blocks: Fields[]): string[] => {
    const out: string[] = [];
    for (let i = 0; i < blocks.length; i += 24) {
      const chunk = blocks.slice(i, i + 24);
      const reps: string[] = [];
      for (let j = 0; j < chunk.length; j += 12) reps.push(report(...chunk.slice(j, j + 12)));
      out.push(reps.join("\n"));
    }
    return out;
  };

  it("caps at 50, alerts the cap once, and resets the next UTC day", async () => {
    const { deps, n, clock } = intake();
    for (const b of bodies(picks(0, 55, clock.t - HOUR)))
      assert.equal((await send(deps, b)).status, "accepted");
    assert.equal(n.of("pick_new").length, 50);
    assert.equal(n.of("pick_cap_reached").length, 1);
    for (const b of bodies(picks(100, 5, clock.t - HOUR))) await send(deps, b);
    assert.equal(n.of("pick_new").length, 50);
    assert.equal(n.of("pick_cap_reached").length, 1);
    clock.t = Date.parse("2026-12-02T01:00:00Z");
    for (const b of bodies(picks(200, 5, clock.t - HOUR)))
      assert.equal((await send(deps, b)).status, "accepted");
    assert.equal(n.of("pick_new").length, 55);
    assert.equal(n.of("pick_cap_reached").length, 1);
    deps.store.close();
  });
});

// ---------------------------------------------------------------------------------------------
describe("R13 JSON dedupe by (sender, sha256, UTC day)", () => {
  const idOf = (body: string) => (JSON.parse(body) as { id: number }).id;

  it("the same JSON body twice is stored once; the second response returns the first id", async (t) => {
    const ts = await start(t);
    const a = await postJson(ts, { token: ts.token, report: fullReport() });
    const b = await postJson(ts, { token: ts.token, report: fullReport() });
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(idOf(b.body), idOf(a.body));
    assert.equal(ts.store.listSubmissions().length, 1);
    assert.equal(ts.notifier.of("pick_new").length, 1);
  });

  it("another sender, or the next UTC day, is a new submission", async (t) => {
    const ts = await start(t);
    const body = heartbeat(NOW - HOUR);
    const a = idOf((await postJson(ts, { token: ts.token, report: body })).body);
    const b = idOf((await postJson(ts, { token: ts.token2, report: body })).body);
    assert.notEqual(a, b);
    ts.clock.t = Date.parse("2026-12-02T00:00:00Z");
    const c = idOf((await postJson(ts, { token: ts.token, report: body })).body);
    assert.notEqual(c, a);
    assert.equal(ts.store.listSubmissions().length, 3);
  });
});

// ---------------------------------------------------------------------------------------------
describe("R15 pow-inbox.service network and resource lockdown", () => {
  const unitPath = join(REPO_ROOT, "services/systemd/system/pow-inbox.service");
  const values = (key: string): string[] =>
    readFileSync(unitPath, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith(`${key}=`))
      .map((l) => l.slice(key.length + 1).trim());

  it("allows only 127.0.0.1/32, never `localhost`", () => {
    assert.deepEqual(values("IPAddressDeny"), ["any"]);
    assert.deepEqual(values("IPAddressAllow"), ["127.0.0.1/32"]);
  });
  it("RestrictAddressFamilies=AF_INET only", () => {
    assert.deepEqual(values("RestrictAddressFamilies"), ["AF_INET"]);
  });
  it("may bind only tcp:8788", () => {
    assert.deepEqual(values("SocketBindAllow"), ["tcp:8788"]);
    assert.deepEqual(values("SocketBindDeny"), ["any"]);
  });
  it("has MemoryMax and TasksMax", () => {
    assert.equal(values("MemoryMax").length, 1);
    assert.ok(values("MemoryMax")[0]!.length > 0);
    assert.equal(values("TasksMax").length, 1);
    assert.ok(values("TasksMax")[0]!.length > 0);
  });
});

// ---------------------------------------------------------------------------------------------
function mainSetup() {
  const dir = makeTmpDir("inbox-r1-main");
  const secret = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString("base64url");
  const token = Buffer.from(Array.from({ length: 32 }, (_, i) => 200 - i)).toString("base64url");
  const nonceKey = Buffer.from(Array.from({ length: 32 }, (_, i) => 100 + i)).toString("base64url");
  const write = (name: string, content: string) => {
    const p = join(dir, name);
    writeFile0600(p, content);
    return p;
  };
  const env: Record<string, string | undefined> = {
    INBOX_HOST: "127.0.0.1",
    INBOX_PORT: "0",
    INBOX_ORIGIN: ORIGIN,
    INBOX_DB: join(dir, "inbox.sqlite"),
    INBOX_SECRET_FILE: write("secret", `${secret}\n`),
    INBOX_TOKENS_FILE: write("tokens", `powscout ${sha256hex(token)}\n`),
    INBOX_NONCE_KEY_FILE: write("nonce", `${nonceKey}\n`),
    INBOX_REGIONS: REGIONS_YAML,
    INBOX_NOTIFIER: "log",
  };
  return {
    env,
    secret,
    token,
    overrides: {
      logger: createLogger({ level: "debug", write: () => undefined }),
      notifier: new RecordingNotifier() as Notifier,
      now: () => NOW,
      silenceCheckIntervalMs: 0,
    },
  };
}

function writeFile0600(p: string, content: string): void {
  writeFileSync(p, content, { mode: 0o600 });
  chmodSync(p, 0o600);
}
