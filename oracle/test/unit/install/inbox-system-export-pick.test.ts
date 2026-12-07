// `scripts/devnet-inbox-system.sh export-pick --storm <id> [--run <utc>]` (docs/oracle.md §21.12a item 16): root
// copies the DB and WAL into a 0700 temp dir as `recent` does, runs oracle/src/inbox/export-pick.ts from
// /opt/pow-inbox on the copy, and writes ~/inbox-export/<storm_id>.json owned by the invoking user, mode 0600: an
// array of {submission_id, storm_id, rank, resort, run_time_utc, fields} for PICK blocks only, nothing else.
// Same fake repo, stubs and recording node as ./inbox-system-recent.test.ts. Written from the spec only.
import { after, before, describe, it } from "node:test";
import { removeTmpDirs } from "../../helpers/tmp.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, normalize, resolve } from "node:path";
import { pickFields } from "../../helpers/powscout.ts";
import {
  markerEntries,
  newMarkers,
  standardSubs,
  type Markers,
} from "../../helpers/inbox-recent.ts";
import {
  installedRecentRepo,
  livePaths,
  plantLive,
  runInbox,
  type Live,
  type RecentRun,
} from "../../helpers/inbox-recent-install.ts";
import { buildInboxRepo, ls, snapshot, type InboxRepo } from "../../helpers/inbox-install.ts";

const STORM = "ALPS-20261203-a1";
const KEYS = ["fields", "rank", "resort", "run_time_utc", "storm_id", "submission_id"];

function show(r: RecentRun): string {
  const calls = r.calls.map((c) => `  ${c.cmd} ${c.args.join(" ")}`).join("\n");
  const node = r.node.map((n) => `  ${n.argv0} (cwd ${n.cwd}) ${n.args.join(" ")}`).join("\n");
  return `exit ${String(r.status)}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}\n--- calls\n${calls}\n--- node\n${node}`;
}
const exportRuns = (r: RecentRun) =>
  r.node.filter((n) => n.args.some((a) => a.endsWith("oracle/src/inbox/export-pick.ts")));
function dbArg(r: RecentRun): string {
  const run = exportRuns(r).at(-1);
  assert.ok(run, `export-pick.ts never ran\n${show(r)}`);
  const i = run.args.indexOf("--db");
  assert.ok(i >= 0 && run.args[i + 1] !== undefined, `export-pick.ts ran without --db\n${show(r)}`);
  return resolve(run.cwd, run.args[i + 1]!);
}
const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
const liveHashes = (live: Live) =>
  Object.fromEntries(
    readdirSync(live.dir)
      .sort()
      .map((f) => [f, sha(join(live.dir, f))]),
  );
const outFile = (repo: InboxRepo, storm = STORM) =>
  join(repo.home, "inbox-export", `${storm}.json`);

// Fake roots live on disk (oracle/test/helpers/tmp.ts); remove them when this file is done.
after(removeTmpDirs);

describe("export-pick: pow-inbox not installed", () => {
  it("exit 2, node never runs, nothing written", () => {
    const repo = buildInboxRepo();
    const before = snapshot(repo.sysRoot);
    const r = runInbox(repo, null, ["export-pick", "--storm", STORM]);
    assert.equal(r.status, 2, show(r));
    assert.deepEqual(exportRuns(r), []);
    assert.deepEqual(snapshot(repo.sysRoot), before);
    assert.ok(!existsSync(outFile(repo)));
  });
});

describe("export-pick on a running inbox", () => {
  let repo: InboxRepo;
  let live: Live;
  let m: Markers;
  let hashes0: Record<string, string>;
  let hashes1: Record<string, string>;
  let tmp0: string[];
  let r: RecentRun;
  before(() => {
    repo = installedRecentRepo();
    m = newMarkers();
    live = plantLive(repo, standardSubs(m), "open", m);
    hashes0 = liveHashes(live);
    tmp0 = ls(repo.tmp);
    r = runInbox(repo, live, ["export-pick", "--storm", STORM]);
    hashes1 = liveHashes(live);
  });
  after(() => {
    live.close();
  });

  it("succeeds and runs the release's export-pick.ts from /opt/pow-inbox", () => {
    assert.equal(r.status, 0, show(r));
    const run = exportRuns(r).at(-1)!;
    assert.ok(
      run.args.some((a) => a === join(repo.sys.opt, "oracle/src/inbox/export-pick.ts")),
      show(r),
    );
  });
  it("on a temp copy (never a live file) in a 0700 dir that is gone afterwards", () => {
    const db = dbArg(r);
    assert.ok(
      !livePaths(repo)
        .map((p) => normalize(p))
        .includes(normalize(db)),
      `ran on a live file: ${db}`,
    );
    const run = exportRuns(r).at(-1)!;
    const seen = run.dirs.get(resolve(db, ".."));
    assert.ok(seen, `the copy's folder was not recorded\n${show(r)}`);
    assert.equal(seen.mode, "700");
    assert.ok(seen.entries.includes("inbox.sqlite"));
    assert.ok(!existsSync(db), "the copy was left behind");
    assert.deepEqual(ls(repo.tmp), tmp0, "$TMPDIR changed");
  });
  it("the live database and WAL are unchanged (-shm read marks aside)", () => {
    for (const f of ["inbox.sqlite", "inbox.sqlite-wal"]) assert.equal(hashes1[f], hashes0[f], f);
  });
  it("~/inbox-export/<storm>.json: a regular file owned by the invoking user, mode 0600, in a 0700 folder", () => {
    const f = outFile(repo);
    const st = statSync(f);
    assert.ok(st.isFile());
    assert.equal(st.mode & 0o777, 0o600);
    assert.equal(st.uid, process.getuid!());
    assert.equal(
      statSync(join(repo.home, "inbox-export")).mode & 0o077,
      0,
      "the folder is readable by others",
    );
    assert.deepEqual(
      readdirSync(join(repo.home, "inbox-export")),
      [`${STORM}.json`],
      "a temp file was left beside it",
    );
  });
  it("PICK blocks only, exactly the six keys, the stored fields; nothing else from the database", () => {
    const text = readFileSync(outFile(repo), "utf8");
    const xs = JSON.parse(text) as Record<string, unknown>[];
    assert.equal(xs.length, 1, text);
    assert.deepEqual(Object.keys(xs[0]!).sort(), KEYS);
    assert.equal(xs[0]!.storm_id, STORM);
    assert.deepEqual(xs[0]!.fields, Object.fromEntries(pickFields()));
    for (const [name, v] of markerEntries(m))
      assert.ok(!text.includes(v), `the ${name} marker is in the export`);
    for (const s of ["snowbot", "MARKET_READING", "AFTER_STORM", "settlement_value_now"])
      assert.ok(!text.includes(s), `${s} is in the export`);
    assert.ok(!r.stdout.includes(m.body), "the body marker was printed");
  });
});

describe("export-pick refusals", () => {
  let repo: InboxRepo;
  let live: Live;
  before(() => {
    repo = installedRecentRepo();
    live = plantLive(repo, standardSubs(newMarkers()), "closed");
  });
  after(() => {
    live.close();
  });
  for (const args of [
    [],
    ["--storm"],
    ["--storm", "../x"],
    ["--storm", STORM, "--run", "soon"],
    ["--storm", STORM, "extra"],
  ])
    it(`export-pick ${JSON.stringify(args)}: exit 2, nothing copied, export-pick.ts never runs`, () => {
      const r = runInbox(repo, live, ["export-pick", ...args]);
      assert.equal(r.status, 2, show(r));
      assert.equal(r.dbCopies, 0);
      assert.deepEqual(exportRuns(r), []);
    });
  it("a storm with no PICK: non-zero, no export file and no temp file left in ~/inbox-export", () => {
    const r = runInbox(repo, live, ["export-pick", "--storm", "ALPS-20991231-none"]);
    assert.ok(r.status !== 0 && r.status !== null, show(r));
    assert.ok(!existsSync(outFile(repo, "ALPS-20991231-none")));
    const dir = join(repo.home, "inbox-export");
    if (existsSync(dir))
      assert.deepEqual(
        readdirSync(dir).filter((f) => f.startsWith(".")),
        [],
      );
  });
});
