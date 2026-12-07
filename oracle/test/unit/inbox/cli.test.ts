// docs/oracle.md §13 "Transitional mode" and §14.4 cli.ts:
//   inbox submit --relayed [--sender NAME] [--note TEXT] < report.txt
//   inbox link <storm_id> <resort> <market_id>
//   inbox list
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { runCli, type CliIo } from "../../../src/inbox/cli.ts";
import { openInboxStore } from "../../../src/inbox/store.ts";
import type { InboxAlert, Notifier } from "../../../src/inbox/notify.ts";
import {
  HOUR,
  NOW,
  edit,
  fullReport,
  heartbeat,
  pickFields,
  readingFields,
  report,
  utcMinute,
} from "../../helpers/powscout.ts";
import { ORACLE_ROOT, REGIONS_YAML } from "../../helpers/paths.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

class Rec implements Notifier {
  sent: InboxAlert[] = [];
  notify(alert: InboxAlert): Promise<void> {
    this.sent.push(alert);
    return Promise.resolve();
  }
}

function setup() {
  const db = join(makeTmpDir("inbox-cli"), "inbox.sqlite");
  const out: string[] = [];
  const err: string[] = [];
  const notifier = new Rec();
  const io = (stdin?: string, now = NOW): CliIo => ({
    env: { INBOX_DB: db, INBOX_REGIONS: REGIONS_YAML, INBOX_NOTIFIER: "log" },
    ...(stdin === undefined ? {} : { stdin }),
    now: () => now,
    notifier,
    out: (s) => out.push(s),
    err: (s) => err.push(s),
  });
  const rows = () => {
    const s = openInboxStore(db);
    try {
      return s.listSubmissions();
    } finally {
      s.close();
    }
  };
  return { db, out, err, notifier, io, rows, text: () => [...out, ...err].join("\n") };
}

describe("inbox submit --relayed", () => {
  it("parses stdin with the same parser and stores source = relayed, sender powscout", async () => {
    const c = setup();
    const code = await runCli(["submit", "--relayed", "--note", "test relay"], c.io(fullReport()));
    assert.equal(code, 0);
    assert.match(c.out.join("\n"), /received, id \d+, 3 blocks/);
    const rows = c.rows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.source, "relayed");
    assert.equal(rows[0]!.sender, "powscout");
    assert.equal(rows[0]!.status, "accepted");
    assert.equal(rows[0]!.body, fullReport());
    assert.equal(rows[0]!.received_at, NOW);
  });

  it("--sender and --note are recorded", async () => {
    const c = setup();
    const code = await runCli(
      ["submit", "--relayed", "--sender", "snowbot", "--note", "the operator"],
      c.io(report(pickFields())),
    );
    assert.equal(code, 0);
    const row = c.rows()[0]!;
    assert.equal(row.sender, "snowbot");
    assert.equal(row.note, "the operator");
  });

  it("relayed reports may be up to 48 h old", async () => {
    const c = setup();
    const text = report(edit(pickFields(), { run_time_utc: utcMinute(NOW - 48 * HOUR) }));
    assert.equal(await runCli(["submit", "--relayed", "--note", "test relay"], c.io(text)), 0);
    const older = report(edit(pickFields(), { run_time_utc: utcMinute(NOW - 48 * HOUR - 60_000) }));
    assert.equal(await runCli(["submit", "--relayed", "--note", "test relay"], c.io(older)), 1);
  });

  it("a rejected paste exits 1, lists errors by line and key, and is stored as rejected", async () => {
    const c = setup();
    const code = await runCli(
      ["submit", "--relayed", "--note", "test relay"],
      c.io(report(edit(pickFields(), { rank: "4" }))),
    );
    assert.equal(code, 1);
    assert.ok(c.text().includes("line 5, rank:"), c.text());
    const rows = c.rows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.status, "rejected");
    assert.equal(rows[0]!.source, "relayed");
  });

  it("sends the same notifications as the form (pick_new)", async () => {
    const c = setup();
    await runCli(["submit", "--relayed", "--note", "test relay"], c.io(report(pickFields())));
    assert.equal(c.notifier.sent.filter((a) => a.kind === "pick_new").length, 1);
  });

  it("submit without --relayed is a usage error (exit 2), nothing stored", async () => {
    const c = setup();
    assert.equal(await runCli(["submit"], c.io(fullReport())), 2);
    assert.equal(c.rows().length, 0);
  });

  it("a bad --sender is a usage error", async () => {
    const c = setup();
    assert.equal(
      await runCli(
        ["submit", "--relayed", "--note", "test relay", "--sender", "two words"],
        c.io(fullReport()),
      ),
      2,
    );
    assert.equal(
      await runCli(["submit", "--relayed", "--note", "test relay", "--sender"], c.io(fullReport())),
      2,
    );
  });

  it("an unknown command or option is a usage error", async () => {
    const c = setup();
    assert.equal(await runCli(["frobnicate"], c.io()), 2);
    assert.equal(
      await runCli(["submit", "--relayed", "--note", "test relay", "--force"], c.io(fullReport())),
      2,
    );
    assert.equal(await runCli([], c.io()), 2);
  });

  it("refuses without INBOX_DB (exit 2)", async () => {
    const c = setup();
    const io = { ...c.io(fullReport()), env: { INBOX_REGIONS: REGIONS_YAML } };
    assert.equal(await runCli(["submit", "--relayed", "--note", "test relay"], io), 2);
  });

  it("runs as a script: node src/inbox/cli.ts submit --relayed < report", () => {
    const db = join(makeTmpDir("inbox-cli-spawn"), "inbox.sqlite");
    const now = Date.now();
    const text = [
      heartbeat(now - HOUR),
      report(edit(readingFields(), { run_time_utc: utcMinute(now - HOUR) })),
    ].join("\n");
    const r = spawnSync(
      process.execPath,
      [join(ORACLE_ROOT, "src/inbox/cli.ts"), "submit", "--relayed", "--note", "test relay"],
      {
        input: text,
        env: {
          PATH: process.env["PATH"] ?? "",
          INBOX_DB: db,
          INBOX_REGIONS: REGIONS_YAML,
          INBOX_NOTIFIER: "log",
        },
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /received, id \d+, 1 blocks/);
    const s = openInboxStore(db);
    assert.equal(s.listSubmissions()[0]!.source, "relayed");
    s.close();
  });
});

// docs/oracle.md A.7 "`inbox link` checks the resort" (2026-12-02): link refuses (exit 1, nothing written)
// unless a stored PICK has exactly that storm_id and exactly that resort (byte-equal).
const STORM = "ALPS-20261203-a1";

/** Stores one relayed PICK for STORM (or `over`), each with its own run time so no two bodies are equal. */
let pickSeq = 0;
async function storePick(
  c: ReturnType<typeof setup>,
  resort: string,
  over: Record<string, string> = {},
): Promise<void> {
  const run = utcMinute(NOW - 4 * HOUR + ++pickSeq * 60_000);
  const text = report(edit(pickFields(), { run_time_utc: run, resort, ...over }));
  const code = await runCli(["submit", "--relayed", "--note", "test relay"], c.io(text));
  assert.equal(
    code,
    0,
    `fixture PICK for ${JSON.stringify(resort)} was not accepted:\n${c.text()}`,
  );
}

function refusal(storm: string, resort: string, listed: readonly string[]): string {
  const names = listed.length === 0 ? "none" : listed.map((n) => JSON.stringify(n)).join(", ");
  return `link refused: no PICK for storm ${storm} names resort ${JSON.stringify(resort)}; PICK resorts for this storm: ${names}`;
}

/** Every row of every table, to prove a refused link wrote nothing. */
function dbSnapshot(db: string): string {
  const d = new DatabaseSync(db, { readOnly: true });
  try {
    const tables = d
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((r) => String(r["name"]));
    const dump: Record<string, unknown[]> = {};
    for (const t of tables) dump[t] = d.prepare(`SELECT * FROM "${t}"`).all();
    return JSON.stringify(dump, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
  } finally {
    d.close();
  }
}

async function assertRefused(
  c: ReturnType<typeof setup>,
  storm: string,
  resort: string,
  listed: readonly string[],
): Promise<void> {
  const before = dbSnapshot(c.db);
  c.out.length = 0;
  c.err.length = 0;
  assert.equal(await runCli(["link", storm, resort, "42"], c.io()), 1, c.text());
  const want = refusal(storm, resort, listed);
  assert.ok(c.text().split("\n").includes(want), `expected the line\n${want}\ngot\n${c.text()}`);
  assert.equal(dbSnapshot(c.db), before, "a refused link must write nothing");
  const s = openInboxStore(c.db);
  try {
    assert.equal(s.marketFor(storm, resort), undefined);
  } finally {
    s.close();
  }
}

describe("inbox link", () => {
  it("records market_links(storm_id, resort) → market_id", async () => {
    const c = setup();
    await storePick(c, "Cervinia");
    assert.equal(await runCli(["link", STORM, "Cervinia", "42"], c.io()), 0, c.text());
    const s = openInboxStore(c.db);
    assert.equal(s.marketFor(STORM, "Cervinia"), 42n);
    s.close();
  });

  it("links readings sent before and after the link", async () => {
    const c = setup();
    await storePick(c, "Cervinia");
    await runCli(["submit", "--relayed", "--note", "test relay"], c.io(report(readingFields())));
    assert.equal(await runCli(["link", STORM, "Cervinia", "18446744073709551615"], c.io()), 0);
    await runCli(["submit", "--relayed", "--note", "test relay"], c.io(report(readingFields())));
    const s = openInboxStore(c.db);
    assert.equal(s.linkedBlocks(18_446_744_073_709_551_615n).length, 2);
    s.close();
  });

  it("a resort name with spaces is one argument", async () => {
    const c = setup();
    await storePick(c, "Kurodake (Daisetsuzan Sounkyo)");
    assert.equal(
      await runCli(["link", STORM, "Kurodake (Daisetsuzan Sounkyo)", "7"], c.io()),
      0,
      c.text(),
    );
    const s = openInboxStore(c.db);
    assert.equal(s.marketFor(STORM, "Kurodake (Daisetsuzan Sounkyo)"), 7n);
    s.close();
  });

  for (const [label, args] of [
    ["a non-numeric market id", ["ALPS-20261203-a1", "Cervinia", "abc"]],
    ["a negative market id", ["ALPS-20261203-a1", "Cervinia", "-1"]],
    ["a market id above u64", ["ALPS-20261203-a1", "Cervinia", "18446744073709551616"]],
    ["a decimal market id", ["ALPS-20261203-a1", "Cervinia", "4.2"]],
    ["a malformed storm id", ["ALPS-2026-a1", "Cervinia", "42"]],
    // §20.12: any well-formed code is accepted (see open-world.test.ts); a malformed code is not
    ["a storm id with a malformed code", ["P-20261203-a1", "Cervinia", "42"]],
    ["an empty resort", ["ALPS-20261203-a1", "", "42"]],
    ["a missing argument", ["ALPS-20261203-a1", "Cervinia"]],
  ] as const) {
    it(`refuses ${label} (exit 2, nothing linked)`, async () => {
      const c = setup();
      await storePick(c, "Cervinia");
      assert.equal(await runCli(["link", ...args], c.io()), 2);
      const s = openInboxStore(c.db);
      assert.equal(s.marketFor("ALPS-20261203-a1", "Cervinia"), undefined);
      s.close();
    });
  }

  it("relinking to another market id fails and keeps the first link", async () => {
    const c = setup();
    await storePick(c, "Cervinia");
    assert.equal(await runCli(["link", STORM, "Cervinia", "42"], c.io()), 0);
    assert.equal(await runCli(["link", STORM, "Cervinia", "42"], c.io()), 0);
    const before = dbSnapshot(c.db);
    assert.notEqual(await runCli(["link", STORM, "Cervinia", "43"], c.io()), 0);
    assert.equal(dbSnapshot(c.db), before);
    const s = openInboxStore(c.db);
    assert.equal(s.marketFor(STORM, "Cervinia"), 42n);
    s.close();
  });

  it("an exact match with a stored PICK links (exit 0)", async () => {
    const c = setup();
    await storePick(c, "Kurodake (Daisetsuzan Sounkyo)");
    assert.equal(
      await runCli(["link", STORM, "Kurodake (Daisetsuzan Sounkyo)", "42"], c.io()),
      0,
      c.text(),
    );
    const s = openInboxStore(c.db);
    assert.equal(s.marketFor(STORM, "Kurodake (Daisetsuzan Sounkyo)"), 42n);
    s.close();
  });

  it("a shortened resort name is refused with the exact message and nothing written", async () => {
    const c = setup();
    await storePick(c, "Kurodake (Daisetsuzan Sounkyo)");
    await assertRefused(c, STORM, "Kurodake", ["Kurodake (Daisetsuzan Sounkyo)"]);
  });

  for (const [label, given] of [
    ["lower case", "cervinia"],
    ["upper case", "CERVINIA"],
    ["a doubled inner space", "Kurodake  (Daisetsuzan Sounkyo)"],
    ["a missing inner space", "Kurodake(Daisetsuzan Sounkyo)"],
    ["a no-break space", "Kurodake (Daisetsuzan Sounkyo)"],
    ["a quote (shown JSON-quoted)", 'Cer"vinia'],
  ] as const) {
    it(`refuses a resort differing by ${label} (byte-equal only)`, async () => {
      const c = setup();
      await storePick(c, "Cervinia");
      await storePick(c, "Kurodake (Daisetsuzan Sounkyo)", { rank: "2" });
      await assertRefused(c, STORM, given, ["Cervinia", "Kurodake (Daisetsuzan Sounkyo)"]);
    });
  }

  for (const given of [" Cervinia", "Cervinia "])
    it(`${JSON.stringify(given)}: outer spaces stay a usage error (exit 2), checked before the PICK match`, async () => {
      const c = setup();
      await storePick(c, "Cervinia");
      assert.equal(await runCli(["link", STORM, given, "42"], c.io()), 2, c.text());
      assert.match(
        c.text(),
        /usage error: resort must be 1-64 code points, without leading or trailing space/,
      );
    });

  it("a storm with no PICK lists none", async () => {
    const c = setup();
    // A heartbeat creates the DB without any block, so "nothing written" is checked on a real file.
    assert.equal(
      await runCli(["submit", "--relayed", "--note", "test relay"], c.io(heartbeat(NOW - HOUR))),
      0,
      c.text(),
    );
    await assertRefused(c, STORM, "Cervinia", []);
  });

  it("a PICK for another storm does not count", async () => {
    const c = setup();
    await storePick(c, "Cervinia", { storm_id: "ALPS-20261203-a2" });
    await assertRefused(c, STORM, "Cervinia", []);
  });

  it("a MARKET_READING naming the resort does not count, only a PICK", async () => {
    const c = setup();
    const reading = report(edit(readingFields(), { resort: "Kurodake" }));
    assert.equal(await runCli(["submit", "--relayed", "--note", "test relay"], c.io(reading)), 0);
    await assertRefused(c, STORM, "Kurodake", []);
    await storePick(c, "Cervinia");
    await assertRefused(c, STORM, "Kurodake", ["Cervinia"]);
  });

  it("12 distinct PICK resorts: the first 10 seen are listed", async () => {
    const c = setup();
    // Reverse-alphabetical names so first-seen order differs from sorted order.
    const names = Array.from({ length: 12 }, (_, i) => `Resort ${String.fromCharCode(76 - i)}`);
    for (const [i, n] of names.entries()) await storePick(c, n, { rank: String((i % 3) + 1) });
    await assertRefused(c, STORM, "Resort", names.slice(0, 10));
  });

  it("a resort named by several PICKs is listed once, in first-seen order", async () => {
    const c = setup();
    await storePick(c, "Zermatt");
    await storePick(c, "Cervinia", { rank: "2" });
    await storePick(c, "Zermatt");
    await storePick(c, "Cervinia", { rank: "3" });
    await storePick(c, "Zermatt", { rank: "2" });
    await assertRefused(c, STORM, "zermatt", ["Zermatt", "Cervinia"]);
  });

  it("an exact PICK match still refuses a resort already linked to another market", async () => {
    const c = setup();
    await storePick(c, "Kurodake (Daisetsuzan Sounkyo)");
    assert.equal(await runCli(["link", STORM, "Kurodake (Daisetsuzan Sounkyo)", "42"], c.io()), 0);
    const before = dbSnapshot(c.db);
    assert.notEqual(
      await runCli(["link", STORM, "Kurodake (Daisetsuzan Sounkyo)", "43"], c.io()),
      0,
    );
    assert.equal(dbSnapshot(c.db), before);
    const s = openInboxStore(c.db);
    assert.equal(s.marketFor(STORM, "Kurodake (Daisetsuzan Sounkyo)"), 42n);
    s.close();
  });
});

describe("inbox list", () => {
  it("lists submissions with id, status and source", async () => {
    const c = setup();
    await runCli(["submit", "--relayed", "--note", "test relay"], c.io(fullReport()));
    await runCli(["submit", "--relayed", "--note", "test relay"], c.io("junk"));
    c.out.length = 0;
    assert.equal(await runCli(["list"], c.io()), 0);
    const text = c.out.join("\n");
    assert.match(text, /\b1\b.*accepted.*relayed|\b1\b.*relayed.*accepted/);
    assert.match(text, /\b2\b.*rejected.*relayed|\b2\b.*relayed.*rejected/);
  });
});
