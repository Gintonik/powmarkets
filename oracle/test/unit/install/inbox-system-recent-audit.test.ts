// Audit regressions for `scripts/devnet-inbox-system.sh recent` (review of `recent`):
// MEDIUM 1, copy safety: the live inbox.sqlite / inbox.sqlite-wal must be regular files (no symlink,
//   no FIFO, no device) of at most 64 MiB each; anything else is refused (non-zero exit), the copy
//   stays bounded (no hang, no growth: the sudo stub runs every command under `ulimit -f` 128 MiB and
//   a FIFO reader is released after the run) and the temp dir is removed.
// MEDIUM 2, output escaping, end to end: a tampered live DB never puts raw control characters on the
//   terminal; recent.ts exiting 4 is treated like an inconsistent snapshot.
// Same fake repo, system root and stubs as inbox-system-recent.test.ts.
import { after, before, describe, it } from "node:test";
import { removeTmpDirs } from "../../helpers/tmp.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  openSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, normalize, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NOW } from "../../helpers/powscout.ts";
import {
  SECOND,
  assertRecent,
  assertTerminalSafe,
  expectedFromFile,
  fillerSubs,
  makeDb,
  makeTaintedDb,
  newMarkers,
  recentBlock,
  standardSubs,
  type Sub,
} from "../../helpers/inbox-recent.ts";
import {
  installedRecentRepo,
  plantLive,
  runRecent,
  type Live,
  type RecentRun,
} from "../../helpers/inbox-recent-install.ts";
import { ls, type InboxRepo } from "../../helpers/inbox-install.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const MiB = 1024 * 1024;
const CAP = 64 * MiB;

function show(r: RecentRun): string {
  const calls = r.calls.map((c) => `  ${c.cmd} ${c.args.join(" ")}`).join("\n");
  const node = r.node.map((n) => `  ${n.argv0} ${n.args.join(" ")}`).join("\n");
  return `exit ${String(r.status)} signal ${String(r.signal)}\n--- stdout\n${JSON.stringify(r.stdout)}\n--- stderr\n${r.stderr}\n--- calls\n${calls}\n--- node\n${node}`;
}

/** Top-level temp dirs named in any sudo/node argv during the run (the repo's own base excluded). */
function tempDirsNamed(repo: InboxRepo, r: RecentRun): string[] {
  const out = new Set<string>();
  const roots = [repo.tmp, "/tmp", "/var/tmp", tmpdir()];
  const consider = (p: string, cwd: string) => {
    for (const x of p.split(/[\s=]/)) {
      if (x === "") continue;
      const abs = isAbsolute(x) ? normalize(x) : resolve(cwd, x);
      for (const root of roots) {
        const rel = relative(root, abs);
        if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel))
          out.add(join(root, rel.split("/")[0]!));
      }
    }
  };
  for (const c of r.calls) for (const a of c.args) consider(a, c.cwd);
  for (const n of r.node) for (const a of n.args) consider(a, n.cwd);
  return [...out].filter(
    (d) => !`${repo.root}/`.startsWith(`${d}/`) && !d.startsWith(repo.sysRoot),
  );
}

function assertRefusedBounded(repo: InboxRepo, r: RecentRun, tmp0: string[]): void {
  assert.equal(r.signal, null, `the script hung (killed after the run timeout)\n${show(r)}`);
  assert.ok(r.status !== null && r.status !== 0, `not refused\n${show(r)}`);
  assert.doesNotMatch(r.output, /usage:/i, `a usage error, not a refusal of the file\n${show(r)}`);
  assert.ok(r.calls.length > 0, `nothing ran\n${show(r)}`);
  assert.doesNotMatch(
    r.output,
    /File size limit exceeded/i,
    `an unbounded copy ran into the stub's 128 MiB ulimit\n${show(r)}`,
  );
  assert.doesNotMatch(r.stdout, /^#\d+ /m, `submissions printed from an unsafe source\n${show(r)}`);
  for (const d of tempDirsNamed(repo, r))
    assert.ok(!existsSync(d), `temp dir ${d} left behind\n${show(r)}`);
  assert.deepEqual(ls(repo.tmp), tmp0, `$TMPDIR changed\n${show(r)}`);
}

/** Unblocks anything still reading the FIFO (a hung `cp` outliving the killed script). */
function releaseFifo(path: string): void {
  try {
    closeSync(openSync(path, constants.O_WRONLY | constants.O_NONBLOCK));
  } catch {
    // ENXIO: no reader left
  }
}

const SUBS = (): Sub[] => [...standardSubs(newMarkers()), ...fillerSubs(3, NOW + 600 * SECOND)];

// ---------------------------------------------------------------- MEDIUM 1: copy safety

// Fake roots live on disk (oracle/test/helpers/tmp.ts); remove them when this file is done.
after(removeTmpDirs);

describe("audit / recent: copy safety (regular files only, at most 64 MiB each)", () => {
  let repo: InboxRepo;
  let live: Live;
  before(() => {
    repo = installedRecentRepo();
  });
  after(() => {
    live.close();
  });

  /** A stopped inbox (inbox.sqlite only); `mutate` then plants the hostile entry. */
  function plant(mutate: (l: Live) => void): Live {
    live = plantLive(repo, SUBS(), "closed");
    mutate(live);
    return live;
  }

  it("inbox.sqlite-wal is a symlink to /dev/zero: refused, bounded, temp dir removed", () => {
    const l = plant((x) => {
      symlinkSync("/dev/zero", join(x.dir, "inbox.sqlite-wal"));
    });
    const tmp0 = ls(repo.tmp);
    const r = runRecent(repo, l, ["5"]);
    assertRefusedBounded(repo, r, tmp0);
  });

  it("inbox.sqlite-wal is a FIFO: refused without blocking, temp dir removed", () => {
    const wal = join(repo.sysRoot, "var/lib/private/pow-inbox/inbox.sqlite-wal");
    const l = plant(() => {
      execFileSync("mkfifo", ["-m", "600", wal]);
    });
    const tmp0 = ls(repo.tmp);
    let r: RecentRun;
    try {
      r = runRecent(repo, l, ["5"]);
    } finally {
      releaseFifo(wal);
    }
    assertRefusedBounded(repo, r, tmp0);
  });

  it("inbox.sqlite is a symlink to another file (another DB): refused, nothing of it printed, temp dir removed", () => {
    const other = join(repo.sysRoot, "root/other.sqlite");
    rmSync(other, { force: true });
    makeDb(other, [
      {
        sender: "OTHERDBMARK",
        source: "json",
        at: NOW,
        body: "x",
        result: { reports: [], heartbeats: [], errors: [] },
      },
    ]);
    const l = plant((x) => {
      rmSync(x.db);
      symlinkSync(other, x.db);
    });
    const tmp0 = ls(repo.tmp);
    const r = runRecent(repo, l, ["5"]);
    assertRefusedBounded(repo, r, tmp0);
    assert.ok(
      !r.output.includes("OTHERDBMARK"),
      `the link target was read and printed\n${show(r)}`,
    );
  });

  it("inbox.sqlite-wal is a symlink to a regular file: refused", () => {
    const target = join(repo.sysRoot, "root/wal-elsewhere");
    writeFileSync(target, "");
    const l = plant((x) => {
      symlinkSync(target, join(x.dir, "inbox.sqlite-wal"));
    });
    const tmp0 = ls(repo.tmp);
    const r = runRecent(repo, l, ["5"]);
    assertRefusedBounded(repo, r, tmp0);
  });

  it("inbox.sqlite-wal is a regular file of 64 MiB + 1 byte: refused, temp dir removed", () => {
    const l = plant((x) => {
      const wal = join(x.dir, "inbox.sqlite-wal");
      writeFileSync(wal, "");
      truncateSync(wal, CAP + 1); // sparse: no real disk or tmpfs use
    });
    const tmp0 = ls(repo.tmp);
    const r = runRecent(repo, l, ["5"]);
    assertRefusedBounded(repo, r, tmp0);
  });

  it("inbox.sqlite is a regular file of 64 MiB + 1 byte: refused, temp dir removed", () => {
    const l = plant((x) => {
      truncateSync(x.db, CAP + 1);
    });
    const tmp0 = ls(repo.tmp);
    const r = runRecent(repo, l, ["5"]);
    assertRefusedBounded(repo, r, tmp0);
  });

  it("boundary: a WAL of exactly 64 MiB (zeros, i.e. no valid frame) is not refused for size: exit 0, the view", () => {
    const l = plant((x) => {
      const wal = join(x.dir, "inbox.sqlite-wal");
      writeFileSync(wal, "");
      truncateSync(wal, CAP);
    });
    const tmp0 = ls(repo.tmp);
    const r = runRecent(repo, l, ["5"]);
    assert.equal(r.status, 0, show(r));
    const copy = join(makeTmpDir("recent-cap"), "inbox.sqlite");
    writeFileSync(copy, execFileSync("cat", [l.db]));
    assertRecent(recentBlock(r.stdout), expectedFromFile(copy, 5));
    for (const d of tempDirsNamed(repo, r)) assert.ok(!existsSync(d), `temp dir ${d} left`);
    assert.deepEqual(ls(repo.tmp), tmp0);
  });

  it("control: the same stopped inbox with plain files works (exit 0)", () => {
    const l = plant(() => {});
    const r = runRecent(repo, l, ["5"]);
    assert.equal(r.status, 0, show(r));
  });
});

// ---------------------------------------------------------------- MEDIUM 2: escaping, end to end

describe("audit / recent: a tampered live database never reaches the terminal raw", () => {
  let repo: InboxRepo;
  let live: Live;
  before(() => {
    repo = installedRecentRepo();
  });
  after(() => {
    live.close();
  });

  it("ESC/OSC/C1 in source, status, block type and non-numeric line/rank: exit 0 escaped, or refused as an inconsistent snapshot; never raw", () => {
    live = plantLive(repo, [], "closed");
    rmSync(live.db);
    makeTaintedDb(live.db);
    const tmp0 = ls(repo.tmp);
    const r = runRecent(repo, live, ["10"]);
    assert.equal(r.signal, null, show(r));
    assertTerminalSafe(r.stdout, "stdout");
    assertTerminalSafe(r.stderr.replace(/^.*WARNING: POW_SYS_ROOT=.*$/m, ""), "stderr");
    if (r.status !== 0) {
      assert.match(
        r.output,
        /inbox database snapshot inconsistent, try again/,
        `a non-zero exit must be the inconsistent-snapshot refusal\n${show(r)}`,
      );
    } else {
      assert.equal([...r.stdout.matchAll(/^#\d+ /gm)].length, 3, show(r));
    }
    for (const d of tempDirsNamed(repo, r)) assert.ok(!existsSync(d), `temp dir ${d} left`);
    assert.deepEqual(ls(repo.tmp), tmp0);
  });

  it("fixture sanity: the live tampered DB holds a raw ESC in submissions.source", () => {
    const db = new DatabaseSync(live.db, { readOnly: true });
    const v = (
      db.prepare("SELECT source FROM submissions WHERE id = 1").get() as { source: string }
    ).source;
    db.close();
    assert.ok(v.includes("\u001b"));
  });
  it("ESC/OSC/C1 only where no CHECK constraint applies (block type, line, rank, error lines): quick_check passes, so recent.ts itself must escape (exit 0) or exit 4 (refused as inconsistent); never raw", () => {
    const l = plantLive(repo, [], "closed");
    rmSync(l.db);
    makeTaintedDb(l.db, { checked: false });
    const qc = new DatabaseSync(l.db, { readOnly: true });
    const ok = (qc.prepare("PRAGMA quick_check").get() as Record<string, string>)["quick_check"];
    qc.close();
    assert.equal(ok, "ok", "fixture: quick_check must pass so the view reaches recent.ts");
    const tmp0 = ls(repo.tmp);
    const r = runRecent(repo, l, ["10"]);
    assert.equal(r.signal, null, show(r));
    assert.ok(
      r.node.some((n) => n.args.some((a) => a.endsWith("oracle/src/inbox/recent.ts"))),
      `recent.ts never ran\n${show(r)}`,
    );
    assertTerminalSafe(r.stdout, "stdout");
    assertTerminalSafe(r.stderr.replace(/^.*WARNING: POW_SYS_ROOT=.*$/m, ""), "stderr");
    if (r.status !== 0) {
      assert.match(
        r.output,
        /inbox database snapshot inconsistent, try again/,
        `a non-zero exit must be the inconsistent-snapshot refusal (recent.ts exit 4)\n${show(r)}`,
      );
    } else {
      assert.equal([...r.stdout.matchAll(/^#\d+ /gm)].length, 3, show(r));
    }
    for (const d of tempDirsNamed(repo, r)) assert.ok(!existsSync(d), `temp dir ${d} left`);
    assert.deepEqual(ls(repo.tmp), tmp0);
    l.close();
  });
});
