// docs/oracle.md §21.12a item 16: oracle/src/inbox/export-pick.ts, run on a COPY of the inbox database:
// `--db <path> --storm <id> [--run <utc>]` prints an array of {submission_id, storm_id, rank, resort, run_time_utc,
// fields} for PICK blocks only, and nothing else from the database. Driven as a process (as the installer runs it).
// Inputs: helpers/inbox-recent.ts standardSubs (a full report = PICK + MARKET_READING + AFTER_STORM for storm
// ALPS-20261203-a1, a rejected rank-7 PICK, a heartbeat, a hand-built rank-2 PICK of another storm; every body holds
// the body/token/secret/nonce markers). Written from the spec only.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parsePowscout } from "../../../src/inbox/powscout.ts";
import { openInboxStore } from "../../../src/inbox/store.ts";
import { NOW, RUN, ctx, edit, pickFields, report } from "../../helpers/powscout.ts";
import {
  makeDb,
  markerEntries,
  newMarkers,
  standardSubs,
  type Markers,
} from "../../helpers/inbox-recent.ts";
import { ORACLE_ROOT } from "../../helpers/paths.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const SCRIPT = join(ORACLE_ROOT, "src/inbox/export-pick.ts");
const STORM = "ALPS-20261203-a1";
const KEYS = ["fields", "rank", "resort", "run_time_utc", "storm_id", "submission_id"];

function run(args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", cwd: ORACLE_ROOT });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
function standardDb(): { db: string; m: Markers } {
  const m = newMarkers();
  const db = join(makeTmpDir("export-pick"), "inbox.sqlite");
  makeDb(db, standardSubs(m), m);
  return { db, m };
}
type Entry = Record<string, unknown>;
const parse = (out: string): Entry[] => {
  const v = JSON.parse(out) as unknown;
  assert.ok(Array.isArray(v), `not an array: ${out}`);
  return v as Entry[];
};

describe("export-pick.ts: PICK blocks only, exactly the listed keys", () => {
  it("one PICK for the storm (not its MARKET_READING or AFTER_STORM): the six keys, the stored fields", () => {
    const { db } = standardDb();
    const r = run(["--db", db, "--storm", STORM]);
    assert.equal(r.code, 0, r.err);
    const xs = parse(r.out);
    assert.equal(xs.length, 1, r.out);
    const x = xs[0]!;
    assert.deepEqual(Object.keys(x).sort(), KEYS);
    assert.equal(x.storm_id, STORM);
    assert.equal(Number(x.rank), 1);
    assert.equal(x.resort, "Cervinia");
    assert.equal(x.run_time_utc, RUN);
    assert.equal(typeof x.submission_id, "number");
    const want = Object.fromEntries(pickFields());
    assert.deepEqual(x.fields, want);
  });
  it("nothing else from the database: no markers, senders, other block types, heartbeats or rejected blocks", () => {
    const { db, m } = standardDb();
    const r = run(["--db", db, "--storm", STORM]);
    assert.equal(r.code, 0, r.err);
    for (const [name, v] of markerEntries(m))
      assert.ok(!r.out.includes(v), `the ${name} marker is in the export`);
    for (const s of [
      "snowbot",
      "MARKET_READING",
      "AFTER_STORM",
      "settlement_value_now",
      "after_storm_total_cm",
      "chat line",
      '"rank": "7"',
      "Val d'Isère",
    ])
      assert.ok(!r.out.includes(s), `${s} is in the export`);
  });
  it("only that storm: the rank-2 PICK of ALPS-2026-12-01 is exported for its own storm only", () => {
    const { db } = standardDb();
    const xs = parse(run(["--db", db, "--storm", "ALPS-2026-12-01"]).out);
    assert.deepEqual(
      xs.map((x) => [x.storm_id, Number(x.rank), x.resort]),
      [["ALPS-2026-12-01", 2, "Val d'Isère"]],
    );
  });
  it("two PICKs of one storm and run (ranks 1 and 2) are both exported, oldest first", () => {
    const db = join(makeTmpDir("export-pick"), "inbox.sqlite");
    const store = openInboxStore(db);
    for (const [i, rank, resort] of [
      [0, "1", "Cervinia"],
      [1, "2", "Champoluc"],
    ] as const) {
      const text = report(edit(pickFields(), { rank, resort }));
      const result = parsePowscout(text, ctx());
      assert.deepEqual(result.errors, [], `fixture rank ${rank}`);
      store.recordSubmission({
        sender: "powscout",
        source: "json",
        form: "report",
        note: null,
        received_at: NOW + i * 1000,
        body: text,
        result,
      });
    }
    store.close();
    const xs = parse(run(["--db", db, "--storm", STORM]).out);
    assert.deepEqual(
      xs.map((x) => [Number(x.rank), x.resort]),
      [
        [1, "Cervinia"],
        [2, "Champoluc"],
      ],
    );
  });
});

describe("export-pick.ts: --run", () => {
  function twoRuns(): string {
    const db = join(makeTmpDir("export-pick"), "inbox.sqlite");
    const store = openInboxStore(db);
    for (const [i, run_] of [
      [0, "2026-12-01T04:00Z"],
      [1, "2026-12-01T06:00Z"],
    ] as const) {
      const text = report(edit(pickFields(), { run_time_utc: run_ }));
      const result = parsePowscout(text, ctx());
      assert.deepEqual(result.errors, [], `fixture run ${run_}`);
      store.recordSubmission({
        sender: "powscout",
        source: "json",
        form: "report",
        note: null,
        received_at: NOW + i * 1000,
        body: text,
        result,
      });
    }
    store.close();
    return db;
  }
  it("without --run: both runs", () => {
    const xs = parse(run(["--db", twoRuns(), "--storm", STORM]).out);
    assert.deepEqual(
      xs.map((x) => x.run_time_utc),
      ["2026-12-01T04:00Z", "2026-12-01T06:00Z"],
    );
  });
  it("--run naming the PICK's run time selects that run only", () => {
    // The PICK's run_time_utc is YYYY-MM-DDTHH:MMZ (A.3); station-setup's --run uses the same text. Either that text
    // or the same instant with seconds must select it.
    const db = twoRuns();
    const tries = ["2026-12-01T06:00Z", "2026-12-01T06:00:00Z"].map((v) =>
      run(["--db", db, "--storm", STORM, "--run", v]),
    );
    const okRuns = tries.filter((t) => t.code === 0);
    assert.ok(
      okRuns.length > 0,
      `no spelling of the run time selected the PICK:\n${tries.map((t) => `${String(t.code)} ${t.err}`).join("\n")}`,
    );
    for (const t of okRuns)
      assert.deepEqual(
        parse(t.out).map((x) => x.run_time_utc),
        ["2026-12-01T06:00Z"],
      );
  });
});

describe("export-pick.ts: refusals and read-only", () => {
  it("a storm with no PICK → non-zero, no JSON on stdout", () => {
    const { db } = standardDb();
    const r = run(["--db", db, "--storm", "ALPS-20991231-none"]);
    assert.notEqual(r.code, 0);
    assert.equal(r.out.trim(), "");
  });
  for (const args of [
    ["--storm", STORM],
    ["--db"],
    ["--db", "x", "--storm", "../etc/passwd"],
    ["--db", "x", "--storm", STORM, "--run", "yesterday"],
    ["--db", "x", "--storm", STORM, "--extra", "1"],
  ])
    it(`bad arguments ${JSON.stringify(args)} → non-zero`, () => {
      assert.notEqual(run(args).code, 0);
    });
  it("a missing --db file → non-zero and the file is not created", () => {
    const dir = makeTmpDir("export-pick");
    const db = join(dir, "inbox.sqlite");
    assert.notEqual(run(["--db", db, "--storm", STORM]).code, 0);
    assert.ok(!existsSync(db));
    assert.deepEqual(readdirSync(dir), []);
  });
  it("the database file is unchanged by an export", () => {
    const { db } = standardDb();
    const h = () => createHash("sha256").update(readFileSync(db)).digest("hex");
    const before = h();
    assert.equal(run(["--db", db, "--storm", STORM]).code, 0);
    assert.equal(h(), before);
  });
});
