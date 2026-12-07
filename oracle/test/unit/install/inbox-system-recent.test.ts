// `scripts/devnet-inbox-system.sh recent [N]` (docs/oracle.md §14.6, 2026-12-01): a read-only view of the
// last N submissions (default 10, 1–50). As root it copies inbox.sqlite and inbox.sqlite-wal (never
// -shm) from pow-inbox's state directory (/var/lib/private/pow-inbox behind /var/lib/pow-inbox) into a
// fresh `mktemp -d` (0700), runs `node oracle/src/inbox/recent.ts --db <copy> --limit N` from
// /opt/pow-inbox, removes the copy on exit (trap), retries the copy up to 3 times while PRAGMA
// quick_check is not `ok`, then fails with `inbox database snapshot inconsistent, try again`.
// Exit 2 when pow-inbox is not installed or N is invalid.
//
// Fake repo + fake system root + stubs: ../../helpers/inbox-install.ts; real inbox sources, the live
// state directory and a recording node: ../../helpers/inbox-recent-install.ts.
import { after, before, describe, it } from "node:test";
import { removeTmpDirs } from "../../helpers/tmp.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NOW } from "../../helpers/powscout.ts";
import {
  SECOND,
  assertRecent,
  expected,
  expectedFromFile,
  fillerSubs,
  hostileSubs,
  markerEntries,
  newMarkers,
  recentBlock,
  standardSubs,
  type Markers,
} from "../../helpers/inbox-recent.ts";
import {
  installedRecentRepo,
  livePaths,
  plantLive,
  runRecent,
  sudoArgv,
  type Live,
  type RecentRun,
} from "../../helpers/inbox-recent-install.ts";
import {
  SOURCE_ROOT,
  buildInboxRepo,
  inboxState,
  ls,
  snapshot,
  walk,
  type InboxRepo,
} from "../../helpers/inbox-install.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

// ---------------------------------------------------------------- helpers

function show(r: RecentRun): string {
  const calls = r.calls.map((c) => `  ${c.cmd} ${c.args.join(" ")}`).join("\n");
  const node = r.node.map((n) => `  ${n.argv0} (cwd ${n.cwd}) ${n.args.join(" ")}`).join("\n");
  return `exit ${String(r.status)} signal ${String(r.signal)} db copies ${String(r.dbCopies)}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}\n--- calls\n${calls}\n--- node\n${node}`;
}

const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");

/** The recent.ts runs (argv names oracle/src/inbox/recent.ts). */
const recentRuns = (r: RecentRun) =>
  r.node.filter((n) => n.args.some((a) => a.endsWith("oracle/src/inbox/recent.ts")));

function optionValue(args: string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name) return args[i + 1];
    if (args[i]!.startsWith(`${name}=`)) return args[i]!.slice(name.length + 1);
  }
  return undefined;
}

/** The --db copy recent.ts was given (absolute). */
function dbArg(r: RecentRun): string {
  const runs = recentRuns(r);
  assert.ok(runs.length > 0, `recent.ts never ran\n${show(r)}`);
  const run = runs[runs.length - 1]!;
  const v = optionValue(run.args, "--db");
  assert.ok(v !== undefined, `recent.ts ran without --db\n${show(r)}`);
  return resolve(run.cwd, v);
}

const TMP_ROOTS = (repo: InboxRepo) => [repo.tmp, "/tmp", "/var/tmp", tmpdir()];

/** Top-level temp dirs named by any sudo argv or node argv during the run. */
function tempDirsNamed(repo: InboxRepo, r: RecentRun): string[] {
  const out = new Set<string>();
  const consider = (p: string, cwd: string) => {
    for (const x of p.split(/[\s=]/)) {
      if (x === "") continue;
      const abs = isAbsolute(x) ? normalize(x) : resolve(cwd, x);
      for (const root of TMP_ROOTS(repo)) {
        const rel = relative(root, abs);
        if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel))
          out.add(join(root, rel.split("/")[0]!));
      }
    }
  };
  for (const c of r.calls) for (const a of c.args) consider(a, c.cwd);
  for (const n of r.node) for (const a of n.args) consider(a, n.cwd);
  // the fake repo's own base dir (repo, sys root, stub log) is not a temp dir of the script
  return [...out].filter(
    (d) => !`${repo.root}/`.startsWith(`${d}/`) && !d.startsWith(repo.sysRoot),
  );
}

/** No temp dir of the run is left behind, and $TMPDIR holds what it held before. */
function assertNoTempLeft(repo: InboxRepo, r: RecentRun, tmpBefore: string[]): void {
  for (const d of tempDirsNamed(repo, r))
    assert.ok(!existsSync(d), `temp dir ${d} left behind\n${show(r)}`);
  assert.deepEqual(ls(repo.tmp), tmpBefore, `$TMPDIR changed\n${show(r)}`);
}

const WRITERS = new Set([
  "node",
  "sqlite3",
  "rm",
  "mv",
  "chmod",
  "chown",
  "chgrp",
  "truncate",
  "touch",
  "tee",
  "ln",
  "shred",
  "sed",
  "perl",
  "python3",
  "python",
  "install",
  "cp",
  "dd",
  "rsync",
  "setfacl",
  "chattr",
]);

/** No command could have written a live file: sqlite/node never name it, it is never a copy's target. */
function assertLiveNeverWritten(repo: InboxRepo, r: RecentRun): void {
  const live = new Set(livePaths(repo));
  const isLive = (a: string) => live.has(normalize(a.replace(/^(if|of)=/, "")));
  for (const c of r.calls.filter((x) => x.cmd === "sudo")) {
    const t = sudoArgv(c.args);
    const b = basename(t[0] ?? "");
    if (!WRITERS.has(b)) continue;
    if (["cp", "install", "rsync"].includes(b)) {
      const ti = t.indexOf("-t");
      const td = t.find((a) => a.startsWith("--target-directory="));
      const target =
        ti >= 0
          ? (t[ti + 1] ?? "")
          : td !== undefined
            ? td.split("=")[1]!
            : (t[t.length - 1] ?? "");
      assert.ok(!isLive(target), `sudo ${t.join(" ")} writes a live file`);
      for (const d of [
        join(repo.sysRoot, "var/lib/pow-inbox"),
        join(repo.sysRoot, "var/lib/private/pow-inbox"),
      ])
        assert.notEqual(
          normalize(target).replace(/\/$/, ""),
          d,
          `sudo ${t.join(" ")} copies into the live dir`,
        );
      continue;
    }
    if (b === "dd") {
      assert.ok(
        !t.some((a) => a.startsWith("of=") && isLive(a)),
        `sudo ${t.join(" ")} writes a live file`,
      );
      continue;
    }
    assert.ok(!t.slice(1).some(isLive), `sudo ${t.join(" ")} names a live database file`);
  }
  for (const n of r.node) {
    assert.ok(!n.args.some(isLive), `node ran on a live database file: ${n.args.join(" ")}`);
  }
}

interface LiveSnap {
  entries: string[];
  hashes: Record<string, string>;
}
function liveSnap(live: Live): LiveSnap {
  const entries = readdirSync(live.dir).sort();
  const hashes: Record<string, string> = {};
  for (const e of entries) hashes[e] = sha(join(live.dir, e));
  return { entries, hashes };
}

const MUTATING = [
  "start",
  "stop",
  "restart",
  "try-restart",
  "reload",
  "reload-or-restart",
  "enable",
  "disable",
  "kill",
  "mask",
];
function assertNoUnitChange(r: RecentRun): void {
  for (const c of r.calls.filter((x) => x.cmd === "systemctl")) {
    const w = c.args.filter((a) => !a.startsWith("-"));
    assert.ok(!MUTATING.includes(w[0] ?? ""), `recent ran systemctl ${c.args.join(" ")}`);
  }
}

// ---------------------------------------------------------------- not installed / invalid N

// Fake roots live on disk (oracle/test/helpers/tmp.ts); remove them when this file is done.
after(removeTmpDirs);

describe("recent: pow-inbox not installed", () => {
  for (const args of [[], ["5"]]) {
    it(`recent ${args.join(" ")}: exit 2, nothing copied, node never runs, the system root unchanged`, () => {
      const repo = buildInboxRepo();
      const before = snapshot(repo.sysRoot);
      const tmpBefore = ls(repo.tmp);
      const r = runRecent(repo, null, args);
      assert.equal(r.status, 2, show(r));
      assert.deepEqual(r.node, [], "node ran");
      assert.equal(r.dbCopies, 0);
      assert.deepEqual(snapshot(repo.sysRoot), before, "the system root changed");
      assert.deepEqual(ls(repo.tmp), tmpBefore, "$TMPDIR changed");
      assertNoUnitChange(r);
    });
  }
});

describe("recent: invalid N (installed, live database present)", () => {
  let repo: InboxRepo;
  let live: Live;
  before(() => {
    repo = installedRecentRepo();
    live = plantLive(repo, standardSubs(newMarkers()), "open");
  });
  after(() => {
    live.close();
  });

  for (const n of ["0", "51", "abc", "-1", "1.5", "", "5abc", "1e1", "99999999999999999999"]) {
    it(`recent ${JSON.stringify(n)}: exit 2, nothing copied, recent.ts never runs`, () => {
      const snap = liveSnap(live);
      const tmpBefore = ls(repo.tmp);
      const r = runRecent(repo, live, [n]);
      assert.equal(r.status, 2, show(r));
      assert.equal(r.dbCopies, 0, `the database was copied\n${show(r)}`);
      assert.deepEqual(recentRuns(r), [], "recent.ts ran");
      assert.doesNotMatch(r.stdout, /^#\d+ /m);
      assert.deepEqual(liveSnap(live), snap);
      assert.deepEqual(ls(repo.tmp), tmpBefore);
    });
  }

  it("recent 5 extra: refused (non-zero), nothing copied", () => {
    const r = runRecent(repo, live, ["5", "extra"]);
    assert.ok(r.status !== 0 && r.status !== null, show(r));
    assert.equal(r.dbCopies, 0);
    assert.deepEqual(recentRuns(r), []);
  });
});

// ---------------------------------------------------------------- the happy path on a running inbox

describe("recent: a running inbox (inbox.sqlite + -wal + -shm, newest rows only in the WAL)", () => {
  let repo: InboxRepo;
  let live: Live;
  let m: Markers;
  let snap0: LiveSnap;
  let snap1: LiveSnap;
  let tmp0: string[];
  let r: RecentRun;
  before(() => {
    repo = installedRecentRepo();
    m = newMarkers();
    live = plantLive(
      repo,
      [
        ...standardSubs(m),
        ...hostileSubs(NOW + 300 * SECOND),
        ...fillerSubs(12, NOW + 600 * SECOND),
      ],
      "open",
      m,
    );
    snap0 = liveSnap(live);
    tmp0 = ls(repo.tmp);
    r = runRecent(repo, live, []);
    // right after the run: later reads through our own open store move its read marks in -shm
    snap1 = liveSnap(live);
  });
  after(() => {
    live.close();
  });

  it("fixture: the live dir holds inbox.sqlite, -wal and -shm, behind the /var/lib/pow-inbox link", () => {
    assert.deepEqual(snap0.entries, ["inbox.sqlite", "inbox.sqlite-shm", "inbox.sqlite-wal"]);
    assert.ok(lstatSync(live.link).isSymbolicLink());
    assert.equal(readlinkSync(live.link), "private/pow-inbox");
    assert.equal(lstatSync(dirname(live.dir)).mode & 0o777, 0o700);
    assert.equal(lstatSync(live.dir).mode & 0o777, 0o700);
  });

  it("fixture: the main file alone lacks the newest submissions (they are only in the WAL)", () => {
    const d = makeTmpDir("recent-mainonly");
    writeFileSync(join(d, "inbox.sqlite"), readFileSync(live.db));
    const db = new DatabaseSync(join(d, "inbox.sqlite"));
    let n = 0;
    try {
      n = (db.prepare("SELECT COUNT(*) AS n FROM submissions").get() as { n: number }).n;
    } catch {
      n = 0;
    }
    db.close();
    assert.ok(n < 19, `main file holds ${String(n)} of 19 submissions`);
  });

  it("recent (no N): exit 0, the 10 newest in the §14.6 format, newest first (the WAL was copied)", () => {
    assert.equal(r.status, 0, show(r));
    assert.equal(r.signal, null);
    assertRecent(recentFromStdout(r), expected(live.store!, 10), "recent");
  });

  it("recent.ts runs from /opt/pow-inbox with the release's node, --limit 10 and --db inside a fresh 0700 temp dir", () => {
    const runs = recentRuns(r);
    assert.equal(runs.length, 1, show(r));
    const run = runs[0]!;
    const script = run.args.find((a) => a.endsWith("oracle/src/inbox/recent.ts"))!;
    assert.equal(
      resolve(run.cwd, script),
      join(repo.sys.opt, "oracle/src/inbox/recent.ts"),
      "recent.ts not from the release",
    );
    assert.equal(
      run.argv0,
      join(repo.sys.opt, "node/bin/node"),
      "not the release's node (root has no other node)",
    );
    assert.equal(optionValue(run.args, "--limit"), "10");
    const db = dbArg(r);
    const dir = dirname(db);
    assert.ok(
      TMP_ROOTS(repo).some((t) => dir.startsWith(`${t}/`)),
      `--db ${db} is not in a temp dir`,
    );
    assert.ok(!dir.startsWith(repo.sysRoot) && dir !== live.dir, "--db is not a copy");
    if (dirname(dir) === repo.tmp)
      assert.ok(!tmp0.includes(basename(dir)), "temp dir existed before the run");
    assert.equal(
      run.dirs.get(dir)?.mode,
      "700",
      `temp dir mode ${String(run.dirs.get(dir)?.mode)}\n${show(r)}`,
    );
  });

  it("copies inbox.sqlite and inbox.sqlite-wal as root, never inbox.sqlite-shm", () => {
    assert.ok(r.dbCopies >= 1, `no sudo cp/install/cat/dd of the live inbox.sqlite\n${show(r)}`);
    const sudoArgs = r.calls.filter((c) => c.cmd === "sudo").flatMap((c) => sudoArgv(c.args));
    assert.ok(
      sudoArgs.some((a) => a.endsWith("inbox.sqlite-wal")),
      `-wal not copied as root\n${show(r)}`,
    );
    assert.ok(!sudoArgs.some((a) => a.includes("inbox.sqlite-shm")), `-shm named\n${show(r)}`);
    assert.ok(
      !sudoArgs.some((a) => /\*/.test(a) && /var\/lib\/(private\/)?pow-inbox/.test(a)),
      `a glob over the state dir (would take -shm)\n${show(r)}`,
    );
    const dir = dirname(dbArg(r));
    const first = r.node.find((n) => n.dirs.has(dir));
    assert.ok(first, "no node run saw the temp dir");
    const entries = first.dirs.get(dir)!.entries;
    assert.ok(
      !entries.some((e) => e.endsWith("-shm")),
      `the temp dir held ${entries.join(", ")} before any sqlite open`,
    );
    assert.ok(
      entries.some((e) => e.endsWith("-wal")),
      `no -wal copy in the temp dir: ${entries.join(", ")}`,
    );
  });

  it("never writes to the live database: files byte-identical, no new files, no writer names them", () => {
    assert.deepEqual(snap1, snap0);
    assertLiveNeverWritten(repo, r);
  });

  it("removes the temp dir on exit", () => {
    assertNoTempLeft(repo, r, tmp0);
    assert.ok(!existsSync(dirname(dbArg(r))));
  });

  it("changes no unit and leaves pow-inbox as it was", () => {
    assertNoUnitChange(r);
    assert.equal(inboxState(repo), "active");
  });

  it("never prints the body, the token, the form secret or a nonce; none in any argv", () => {
    for (const [what, v] of markerEntries(m)) {
      assert.ok(!r.output.includes(v), `${what} printed\n${show(r)}`);
      for (const c of r.calls)
        assert.ok(!c.args.some((a) => a.includes(v)), `${what} in argv of ${c.cmd}`);
      for (const n of r.node) assert.ok(!n.args.some((a) => a.includes(v)), `${what} in node argv`);
    }
    for (const n of ["inbox-secret", "inbox-nonce-key"]) {
      const v = readFileSync(join(repo.sys.credstore, n), "utf8").trim();
      assert.ok(!r.output.includes(v), `${n} printed`);
    }
  });

  it("hostile senders, keys, messages, storm_ids and resorts come out JSON-quoted and escaped (recent 50)", () => {
    const r2 = runRecent(repo, live, ["50"]);
    assert.equal(r2.status, 0, show(r2));
    assertRecent(recentFromStdout(r2), expected(live.store!, 50), "recent 50");
    for (const c of ["\u001b", "\u202e", "\r", "\u2028", "\u2029"])
      assert.ok(!r2.stdout.includes(c), `raw U+${c.charCodeAt(0).toString(16)} on stdout`);
  });

  for (const n of [1, 3, 50]) {
    it(`recent ${String(n)}: the ${String(n)} newest (--limit ${String(n)})`, () => {
      const r2 = runRecent(repo, live, [String(n)]);
      assert.equal(r2.status, 0, show(r2));
      assertRecent(recentFromStdout(r2), expected(live.store!, n), `recent ${String(n)}`);
      assert.equal(optionValue(recentRuns(r2)[0]!.args, "--limit"), String(n));
    });
  }
});

/** The recent.ts lines of the script's stdout (other lines, e.g. a header, may surround them). */
const recentFromStdout = (r: RecentRun) => recentBlock(r.stdout);

// ---------------------------------------------------------------- pow-inbox stopped

describe("recent: pow-inbox stopped (inbox.sqlite only, no -wal or -shm)", () => {
  it("exit 0 and the same view (a missing -wal is not an error)", () => {
    const repo = installedRecentRepo();
    const live = plantLive(repo, standardSubs(newMarkers()), "closed");
    const snap = liveSnap(live);
    assert.deepEqual(snap.entries, ["inbox.sqlite"], "fixture");
    const tmp0 = ls(repo.tmp);
    const r = runRecent(repo, live, ["5"]);
    const after = liveSnap(live);
    assert.deepEqual(after.entries, ["inbox.sqlite"], "a -wal/-shm appeared in the live dir");
    assert.deepEqual(after, snap);
    assert.equal(r.status, 0, show(r));
    // the expected view is read from a copy: opening the live file would itself write to it
    const copy = join(makeTmpDir("recent-stopped"), "inbox.sqlite");
    writeFileSync(copy, readFileSync(live.db));
    assertRecent(recentFromStdout(r), expectedFromFile(copy, 5));
    assertNoTempLeft(repo, r, tmp0);
  });
});

// ---------------------------------------------------------------- quick_check and retries

describe("recent: PRAGMA quick_check on the copy, retried up to 3 times", () => {
  let repo: InboxRepo;
  let live: Live;
  before(() => {
    repo = installedRecentRepo();
    live = plantLive(
      repo,
      [...standardSubs(newMarkers()), ...fillerSubs(30, NOW + 600 * SECOND)],
      "checkpoint",
    );
  });
  after(() => {
    live.close();
  });

  it("fixture: a corrupted copy fails quick_check, the live file passes", () => {
    const d = makeTmpDir("recent-qc");
    const good = new DatabaseSync(live.db);
    assert.equal(
      (good.prepare("PRAGMA quick_check").get() as Record<string, string>)["quick_check"],
      "ok",
    );
    good.close();
    const buf = readFileSync(live.db);
    assert.ok(buf.length > 4096 * 4, "fixture too small to corrupt");
    buf.fill(0xa5, 4096);
    writeFileSync(join(d, "inbox.sqlite"), buf);
    let ok = false;
    try {
      const bad = new DatabaseSync(join(d, "inbox.sqlite"));
      ok =
        (bad.prepare("PRAGMA quick_check").get() as Record<string, string>)["quick_check"] === "ok";
      bad.close();
    } catch {
      ok = false;
    }
    assert.equal(ok, false);
  });

  for (const bad of [1, 2]) {
    it(`the first ${String(bad)} cop${bad === 1 ? "y is" : "ies are"} inconsistent: retried, exit 0, the right view, ${String(bad + 1)} copies, no temp dir left`, () => {
      const snap = liveSnap(live);
      const tmp0 = ls(repo.tmp);
      const r = runRecent(repo, live, ["10"], { STUB_DB_CORRUPT_COPIES: String(bad) });
      const snapAfter = liveSnap(live);
      assert.ok(
        r.dbCopies >= 1,
        `the stub never saw a sudo cp/install/cat/dd of the live inbox.sqlite\n${show(r)}`,
      );
      assert.equal(r.status, 0, show(r));
      assert.equal(r.dbCopies, bad + 1, show(r));
      assertRecent(recentFromStdout(r), expected(live.store!, 10));
      assert.doesNotMatch(r.output, /snapshot inconsistent/);
      assert.deepEqual(snapAfter, snap);
      assertLiveNeverWritten(repo, r);
      assertNoTempLeft(repo, r, tmp0);
    });
  }

  it("every copy inconsistent: fails with `inbox database snapshot inconsistent, try again` after 3 retries, nothing printed, no temp dir left", () => {
    const snap = liveSnap(live);
    const tmp0 = ls(repo.tmp);
    const r = runRecent(repo, live, ["10"], { STUB_DB_CORRUPT_COPIES: "99" });
    assert.ok(
      r.dbCopies >= 1,
      `the stub never saw a sudo cp/install/cat/dd of the live inbox.sqlite\n${show(r)}`,
    );
    assert.ok(r.status !== 0 && r.status !== null, show(r));
    assert.match(r.output, /inbox database snapshot inconsistent, try again/, show(r));
    assert.ok(
      r.dbCopies >= 3 && r.dbCopies <= 4,
      `copies: ${String(r.dbCopies)} (want the first + up to 3 retries)\n${show(r)}`,
    );
    assert.doesNotMatch(r.stdout, /^#\d+ /m, "printed submissions from an inconsistent copy");
    assert.deepEqual(liveSnap(live), snap);
    assertLiveNeverWritten(repo, r);
    assertNoTempLeft(repo, r, tmp0);
  });
});

// ---------------------------------------------------------------- the trap

describe("recent: the temp dir goes even when something fails (trap)", () => {
  let repo: InboxRepo;
  let live: Live;
  before(() => {
    repo = installedRecentRepo();
    live = plantLive(repo, standardSubs(newMarkers()), "open");
  });
  after(() => {
    live.close();
  });

  it("recent.ts exits 3: non-zero exit, temp dir removed, live files untouched", () => {
    const snap = liveSnap(live);
    const tmp0 = ls(repo.tmp);
    writeFileSync(`${repo.log}.node-exit`, "3");
    let r: RecentRun;
    try {
      r = runRecent(repo, live, ["5"]);
    } finally {
      rmControl(repo);
    }
    assert.ok(r.status !== 0 && r.status !== null, show(r));
    assert.ok(recentRuns(r).length >= 1, show(r));
    assert.ok(!existsSync(dirname(dbArg(r))), `temp dir ${dirname(dbArg(r))} left\n${show(r)}`);
    assertNoTempLeft(repo, r, tmp0);
    assert.deepEqual(liveSnap(live), snap);
  });

  it("SIGTERM while recent.ts runs: the script stops, temp dir removed, live files untouched", () => {
    const snap = liveSnap(live);
    const tmp0 = ls(repo.tmp);
    writeFileSync(`${repo.log}.node-signal`, "TERM");
    let r: RecentRun;
    try {
      r = runRecent(repo, live, ["5"]);
    } finally {
      rmControl(repo);
    }
    assert.ok(r.status !== 0 || r.signal !== null, `the script ignored SIGTERM\n${show(r)}`);
    assert.ok(recentRuns(r).length >= 1, show(r));
    assert.ok(
      !existsSync(dirname(dbArg(r))),
      `temp dir ${dirname(dbArg(r))} left after SIGTERM\n${show(r)}`,
    );
    assertNoTempLeft(repo, r, tmp0);
    assert.deepEqual(liveSnap(live), snap);
  });
});

function rmControl(repo: InboxRepo): void {
  for (const s of ["node-exit", "node-signal"]) rmSync(`${repo.log}.${s}`, { force: true });
}

// ---------------------------------------------------------------- the release

describe("recent: recent.ts ships in the release", () => {
  it("install copies oracle/src/inbox/recent.ts (allowlist oracle/src/inbox/**) unchanged into /opt/pow-inbox", () => {
    const src = join(SOURCE_ROOT, "oracle/src/inbox/recent.ts");
    assert.ok(existsSync(src), "oracle/src/inbox/recent.ts does not exist yet (§14.6 `recent`)");
    const repo = installedRecentRepo();
    const shipped = join(repo.sys.opt, "oracle/src/inbox/recent.ts");
    assert.ok(existsSync(shipped), "recent.ts missing from the release");
    assert.equal(readFileSync(shipped, "utf8"), readFileSync(src, "utf8"));
    const rels = walk(repo.sys.opt).map((e) => e.rel);
    assert.ok(!rels.some((x) => /^oracle\/test(\/|$)/.test(x)), "tests shipped");
  });
});
