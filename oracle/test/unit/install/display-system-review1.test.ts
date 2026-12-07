// Regression tests for the display-recorder installer review (docs/oracle.md §14.7, "Review 1 additions
// (display-recorder installer)"), for scripts/devnet-display-system.sh. Fixtures follow the real formats:
// pins_by_market is keyed by market ADDRESS (oracle/src/feed.ts), /etc/credstore exists on the server with real
// entries and is hidden only by the unit's TemporaryFileSystem=/etc/credstore:ro.
import { after, describe, it } from "node:test";
import { removeTmpDirs } from "../../helpers/tmp.ts";
import assert from "node:assert/strict";
import {
  existsSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { sdrunCommand, sudoTarget } from "../../../../services/common/test/helpers/fake-repo.ts";
import {
  BAD_SETTLEMENTS,
  FEED_LATEST,
  FEED_TOTAL_MM,
  GOOD_RECORDS,
  GOOD_SETTLEMENTS,
  LAST_CHECKED,
  RECORDER_CLOSURE,
  RELEASE_LINE,
  SOURCE_ID,
  SOURCE_ROOT,
  UNIT_NAME,
  buildDisplayRepo,
  feedSource,
  ls,
  marketAddress,
  marketRecord,
  recorderState,
  setCredstoreHidden,
  settlementRecord,
  snapshot,
  walk,
  writeFeed,
  type DisplayRepo,
  type FeedOptions,
  type RunResult,
  type StubCall,
} from "../../helpers/display-install.ts";

// ---------------------------------------------------------------- helpers

function show(r: RunResult): string {
  const calls = r.calls.map((c) => `  ${c.cmd} ${c.args.join(" ")}`).join("\n");
  return `exit ${String(r.status)} signal ${String(r.signal)}\n--- output\n${r.output}\n--- calls\n${calls}`;
}
function assertOk(r: RunResult): void {
  assert.equal(r.signal, null, `timed out / killed\n${show(r)}`);
  assert.equal(r.status, 0, show(r));
}
function assertRefused(r: RunResult, why?: RegExp): void {
  assert.equal(r.signal, null, `timed out / killed (not a refusal)\n${show(r)}`);
  assert.ok(r.status !== null && r.status !== 0, `expected a non-zero exit\n${show(r)}`);
  assert.ok(
    !/absolute path to a stubbed command|unprefixed system path|npm stub:/i.test(r.output),
    `a stub misuse, not a refusal\n${show(r)}`,
  );
  if (why) assert.match(r.output, why, show(r));
}
const by = (calls: StubCall[], cmd: string) => calls.filter((c) => c.cmd === cmd);
const read = (p: string) => readFileSync(p, "utf8");
const probeCmds = (r: RunResult) =>
  by(r.calls, "systemd-run").map((c) => sdrunCommand(c.args).join(" "));
const REL_MAIN = "oracle/dist/oracle/src/display-recorder-main.js";
const recVerb = (calls: StubCall[], verbs: string[]) =>
  by(calls, "systemctl").some((c) => {
    const words = c.args.filter((a) => !a.startsWith("-"));
    return (
      verbs.includes(words[0] ?? "") &&
      words.some((w) => /^pow-display-recorder(\.service)?$/.test(w))
    );
  });

/** A repo whose unit hides /etc/credstore (as §14.7 requires), so the other checks can pass. */
function repoHidden(): DisplayRepo {
  const repo = buildDisplayRepo();
  setCredstoreHidden(repo, true);
  return repo;
}
function installed(): DisplayRepo {
  const repo = repoHidden();
  const r = repo.run(["install"]);
  assertOk(r);
  assert.equal(recorderState(repo), "active");
  return repo;
}
function assertNothingInstalled(repo: DisplayRepo): void {
  assert.ok(!existsSync(repo.sys.opt), "/opt/pow-display left installed");
  assert.ok(!existsSync(repo.sys.optNew), "/opt/pow-display.new left behind");
  assert.ok(!existsSync(repo.sys.unit), "unit left installed");
  assert.notEqual(recorderState(repo), "active", "recorder left running");
}
function bumpRelease(repo: DisplayRepo): Record<string, string> {
  const p = join(repo.root, "oracle/src/display-recorder-main.ts");
  writeFileSync(p, read(p).replace(RELEASE_LINE("v1"), RELEASE_LINE("v2")));
  return {
    STUB_FAULT_WHEN_FILE: join(repo.sys.opt, REL_MAIN),
    STUB_FAULT_WHEN_TEXT: RELEASE_LINE("v2"),
  };
}

// ---------------------------------------------------------------- 1. verify

// Fake roots live on disk (oracle/test/helpers/tmp.ts); remove them when this file is done.
after(removeTmpDirs);

describe("review 1 / verify --market 0 with the real feed shape (pins_by_market keyed by address)", () => {
  function prepared(o: FeedOptions = {}): DisplayRepo {
    const repo = buildDisplayRepo();
    for (const id of [0, 5])
      repo.writeSys(`/var/lib/pow-display-records/markets/${String(id)}.json`, marketRecord(id));
    writeFeed(repo, o);
    return repo;
  }

  it("the fixture is keyed like feed.ts: by the market address, with market_id as a string", () => {
    const src = feedSource() as { pins_by_market: Record<string, { market_id: string }> };
    assert.deepEqual(Object.keys(src.pins_by_market), [marketAddress(0)]);
    assert.equal(src.pins_by_market[marketAddress(0)]!.market_id, "0");
  });

  it("reported: finds market 0 by market_id and prints the total, the latest reading and its stamp", () => {
    const repo = prepared();
    const r = repo.run(["verify", "--market", "0"]);
    assertOk(r);
    assert.ok(r.stdout.includes(String(FEED_TOTAL_MM)), r.stdout);
    assert.ok(
      r.stdout.includes(String(FEED_LATEST.mm)) || r.stdout.includes(FEED_LATEST.value_text),
      r.stdout,
    );
    assert.ok(r.stdout.includes(FEED_LATEST.stamp_as_printed), r.stdout);
    assert.doesNotMatch(r.stdout, /no reading yet/i);
  });

  it("no reading yet: finds market 0 by market_id and prints the reason and the last checked time", () => {
    const repo = prepared({ latest: null, lastErrorKind: "bot_wall" });
    const r = repo.run(["verify", "--market", "0"]);
    assertOk(r);
    assert.match(r.stdout, /no reading yet/i);
    assert.ok(r.stdout.includes("bot_wall"), r.stdout);
    assert.ok(r.stdout.includes(LAST_CHECKED), r.stdout);
  });

  it("several markets on the source: market 7 is found by its market_id, not by position or key", () => {
    const repo = prepared({ markets: [3, 7, 0] });
    repo.writeSys("/var/lib/pow-display-records/markets/7.json", marketRecord(7));
    const r = repo.run(["verify", "--market", "7"]);
    assertOk(r);
    assert.ok(r.stdout.includes(String(FEED_TOTAL_MM)), r.stdout);
  });

  it("a market only in the records but not in pins_by_market is absent (fails)", () => {
    assertRefused(prepared({ markets: [3] }).run(["verify", "--market", "0"]));
  });

  it("a missing page stamp prints `none`", () => {
    const latest = { ...FEED_LATEST } as Record<string, unknown>;
    delete latest.stamp_as_printed;
    const r1 = prepared({ latest }).run(["verify", "--market", "0"]);
    assertOk(r1);
    assert.match(r1.stdout, /\bnone\b/);
    const r2 = prepared({ latest: { ...FEED_LATEST, stamp_as_printed: null } }).run([
      "verify",
      "--market",
      "0",
    ]);
    assertOk(r2);
    assert.match(r2.stdout, /\bnone\b/);
  });

  it("refuses a symlinked source file (lstat), even when it points at a valid feed file", () => {
    const repo = prepared();
    const f = join(repo.sys.feed, `${String(SOURCE_ID)}.json`);
    const real = join(repo.tmp, "elsewhere.json");
    writeFileSync(real, read(f));
    rmSync(f);
    symlinkSync(real, f);
    assertRefused(repo.run(["verify", "--market", "0"]));
  });

  it("refuses a symlinked index.json", () => {
    const repo = prepared();
    const f = join(repo.sys.feed, "index.json");
    const real = join(repo.tmp, "index.json");
    writeFileSync(real, read(f));
    rmSync(f);
    symlinkSync(real, f);
    assertRefused(repo.run(["verify", "--market", "0"]));
  });

  for (const odd of [
    "../12.json",
    "12.json.bak",
    ".12.json",
    "x.json",
    "12.json/",
    "/etc/passwd",
  ]) {
    it(`refuses an index entry naming ${JSON.stringify(odd)}`, () => {
      const repo = prepared();
      const p = join(repo.sys.feed, "index.json");
      const idx = JSON.parse(read(p)) as { sources: { file: string }[] };
      idx.sources[0]!.file = odd;
      writeFileSync(p, JSON.stringify(idx));
      writeFileSync(join(repo.sys.feed, "12.json.bak"), read(join(repo.sys.feed, "12.json")));
      writeFileSync(join(repo.sys.feed, ".12.json"), read(join(repo.sys.feed, "12.json")));
      writeFileSync(join(repo.sys.feed, "x.json"), read(join(repo.sys.feed, "12.json")));
      assertRefused(repo.run(["verify", "--market", "0"]));
    });
  }

  it("refuses a source file that is a directory", () => {
    const repo = prepared();
    const f = join(repo.sys.feed, `${String(SOURCE_ID)}.json`);
    rmSync(f);
    mkdirSync(f);
    assertRefused(repo.run(["verify", "--market", "0"]));
  });
});

// ---------------------------------------------------------------- 2. credstore hidden

describe("review 1 / /etc/credstore is hidden by the unit (TemporaryFileSystem=/etc/credstore:ro)", () => {
  it("the unit's hardening block has TemporaryFileSystem=/etc/credstore:ro", () => {
    const text = read(join(SOURCE_ROOT, "services/systemd/system", UNIT_NAME));
    const lines = text.split("\n").map((l) => l.trim());
    const start = lines.findIndex((l) => l.startsWith("# --- hardening"));
    const end = lines.indexOf("[Install]");
    assert.ok(start >= 0 && end > start);
    assert.ok(
      lines.slice(start, end).includes("TemporaryFileSystem=/etc/credstore:ro"),
      "TemporaryFileSystem=/etc/credstore:ro is not in the hardening block",
    );
  });

  it("check probes a REAL credstore entry by name (one that exists on the server)", () => {
    const repo = repoHidden();
    const r = repo.run(["check"]);
    assertOk(r);
    const real = ls(repo.sys.credstore);
    assert.ok(real.length > 0);
    assert.ok(
      probeCmds(r).some((c) => real.some((n) => c.includes(`/etc/credstore/${n}`))),
      `no probe of a real entry (${real.join(", ")})\n${probeCmds(r).join("\n")}`,
    );
  });

  it("check refuses when the unit does not hide /etc/credstore", () => {
    const repo = buildDisplayRepo();
    setCredstoreHidden(repo, false);
    assertRefused(repo.run(["check"]));
  });

  it("check refuses when a real entry is visible inside the sandbox", () => {
    const repo = repoHidden();
    assertRefused(repo.run(["check"], { STUB_SDRUN_CREDSTORE: "0" }));
  });

  it("install with a unit that does not hide /etc/credstore: refused, nothing installed", () => {
    const repo = buildDisplayRepo();
    setCredstoreHidden(repo, false);
    assertRefused(repo.run(["install"]));
    assertNothingInstalled(repo);
  });

  it("health asserts a real entry is invisible in the running unit (nsenter)", () => {
    const repo = repoHidden();
    const ok = repo.run(["install"]);
    assertOk(ok);
    const real = ls(repo.sys.credstore);
    const ns = by(ok.calls, "nsenter").map((c) => c.args.join(" "));
    assert.ok(
      ns.some((c) => real.some((n) => c.includes(`/etc/credstore/${n}`))),
      `health never probes a real credstore entry in the unit's namespace\n${ns.join("\n")}`,
    );
  });

  it("health: a real credstore entry visible in the running unit -> refused and rolled back", () => {
    const repo = repoHidden();
    const r = repo.run(["install"], { STUB_NSENTER_CREDSTORE_VISIBLE: "1" });
    assertRefused(r);
    assertNothingInstalled(repo);
  });
});

// ---------------------------------------------------------------- 3. sync-records

describe("review 1 / sync-records", () => {
  it("copies markets/ and settlements/ (<number>.json, right kind), skips and reports the rest", () => {
    const repo = installed();
    const r = repo.run(["sync-records"]);
    assertOk(r);
    assert.deepEqual(ls(repo.sys.recordsMarkets), [...GOOD_RECORDS].sort());
    const settled = join(repo.sys.records, "settlements");
    assert.deepEqual(ls(settled), [...GOOD_SETTLEMENTS].sort());
    for (const n of GOOD_SETTLEMENTS)
      assert.equal(read(join(settled, n)), read(join(repo.adminRecords, "settlements", n)));
    for (const n of BAD_SETTLEMENTS)
      assert.ok(r.output.includes(n), `skipped settlements/${n} not reported`);
    for (const n of ["11.json", "12.json"])
      assert.ok(r.output.includes(n), `skipped markets/${n} not reported`);
  });

  it("a record with the wrong kind and a 64-int key array are never copied", () => {
    const repo = installed();
    assertOk(repo.run(["sync-records"]));
    for (const n of ["11.json", "12.json"])
      assert.ok(!existsSync(join(repo.sys.recordsMarkets, n)), `markets/${n} copied`);
    for (const n of ["14.json", "15.json"])
      assert.ok(!existsSync(join(repo.sys.records, "settlements", n)), `settlements/${n} copied`);
    for (const e of walk(repo.sys.records).filter((x) => x.kind === "file"))
      assert.doesNotMatch(read(e.abs), /^\s*\[\s*(?:\d{1,3}\s*,\s*){63}\d{1,3}\s*\]\s*$/, e.rel);
  });

  it("never copies evidence", () => {
    const repo = installed();
    assertOk(repo.run(["sync-records"]));
    assert.ok(!existsSync(join(repo.sys.records, "evidence")));
    assert.deepEqual(
      walk(repo.sys.records)
        .filter((e) => e.kind !== "dir")
        .map((e) => e.rel)
        .filter((x) => !/^(markets|settlements)\/[0-9]+\.json$/.test(x)),
      [],
    );
  });

  it("removes the copies of records deleted from the repo (markets and settlements)", () => {
    const repo = installed();
    assertOk(repo.run(["sync-records"]));
    rmSync(join(repo.adminRecords, "markets/1.json"));
    rmSync(join(repo.adminRecords, "settlements/1.json"));
    const r = repo.run(["sync-records"]);
    assertOk(r);
    assert.ok(!existsSync(join(repo.sys.recordsMarkets, "1.json")), "markets/1.json copy kept");
    assert.ok(
      !existsSync(join(repo.sys.records, "settlements/1.json")),
      "settlements/1.json copy kept",
    );
    assert.ok(existsSync(join(repo.sys.recordsMarkets, "0.json")));
  });

  it("a symlinked settlements/ directory is not followed", () => {
    const repo = installed();
    rmSync(join(repo.adminRecords, "settlements"), { recursive: true });
    mkdirSync(join(repo.tmp, "elsewhere"), { recursive: true });
    writeFileSync(join(repo.tmp, "elsewhere/0.json"), settlementRecord(0));
    symlinkSync(join(repo.tmp, "elsewhere"), join(repo.adminRecords, "settlements"));
    repo.run(["sync-records"]);
    assert.ok(
      !existsSync(join(repo.sys.records, "settlements/0.json")),
      "followed a symlinked parent",
    );
  });

  for (const sub of ["sync-records", "install"]) {
    it(`${sub}: a missing admin-records/devnet/markets fails and prints the absolute path`, () => {
      const repo = repoHidden();
      rmSync(join(repo.adminRecords, "markets"), { recursive: true });
      const r = repo.run([sub]);
      assertRefused(r);
      assert.ok(
        r.output.includes(join(repo.root, "admin-records/devnet/markets")),
        `absolute path not printed\n${r.output}`,
      );
      if (sub === "install") assertNothingInstalled(repo);
    });
  }
});

// ---------------------------------------------------------------- 4. health timing

describe("review 1 / health: index.json written after the restart returned, within 5 minutes", () => {
  it("upgrade: the OLD process writing index.json while it is stopped does not pass; rolled back", () => {
    const repo = installed();
    const unitBefore = read(repo.sys.unit);
    const env = bumpRelease(repo);
    const r = repo.run(["install"], {
      ...env,
      STUB_RECORDER_STOP_WRITES: "1",
      STUB_RECORDER_INDEX_AFTER_S: "never",
    });
    assertRefused(r);
    assert.ok(
      read(join(repo.sys.opt, REL_MAIN)).includes(RELEASE_LINE("v1")),
      "old release not back",
    );
    assert.equal(read(repo.sys.unit), unitBefore);
    assert.equal(recorderState(repo), "active");
  });

  it("upgrade: an index.json written by the new process after the restart passes", () => {
    const repo = installed();
    const r = repo.run(["install"], { ...bumpRelease(repo), STUB_RECORDER_STOP_WRITES: "1" });
    assertOk(r);
    assert.ok(read(join(repo.sys.opt, REL_MAIN)).includes(RELEASE_LINE("v2")));
  });

  it("first install: index.json after 290 s passes; after 310 s fails (5 min)", () => {
    const a = repoHidden();
    assertOk(a.run(["install"], { STUB_RECORDER_INDEX_AFTER_S: "290" }));
    const b = repoHidden();
    assertRefused(b.run(["install"], { STUB_RECORDER_INDEX_AFTER_S: "310" }));
    assertNothingInstalled(b);
  });
});

// ---------------------------------------------------------------- 5. check: loopback ports and [::1]

describe("review 1 / check probes [::1] and loopback ports 8787, 8788, 8789, 8790, 2019", () => {
  it("every port is probed on 127.0.0.1, and [::1] is probed", () => {
    const repo = repoHidden();
    const r = repo.run(["check"]);
    assertOk(r);
    const cmds = probeCmds(r).join("\n");
    for (const port of ["8787", "8788", "8789", "8790", "2019"])
      assert.match(
        cmds,
        new RegExp(`127\\.0\\.0\\.1(/|:)${port}\\b`),
        `no probe of 127.0.0.1:${port}`,
      );
    assert.match(cmds, /\/dev\/tcp\/::1\/\d+|\[::1\]/, "no probe of [::1]");
  });

  for (const port of ["8787", "8788", "8789", "8790", "2019"]) {
    it(`refuses when loopback :${port} answers inside the sandbox`, () => {
      const repo = repoHidden();
      assertRefused(repo.run(["check"], { STUB_SDRUN_LEAK_PORTS: port }));
    });
  }

  it("refuses when [::1] is reachable", () => {
    const repo = repoHidden();
    assertRefused(repo.run(["check"], { STUB_SDRUN_LEAK: "::1" }));
  });
});

// ---------------------------------------------------------------- 6. an existing pow-display account

describe("review 1 / install: an existing pow-display account must be a system account", () => {
  for (const [label, acct] of [
    ["uid 1001", "1001:/:/usr/sbin/nologin"],
    ["uid 1000", "1000:/:/usr/sbin/nologin"],
    ["a login shell", "998:/:/bin/bash"],
    ["a home under /home", "998:/home/pow-display:/usr/sbin/nologin"],
  ] as const) {
    it(`${label}: refused, nothing installed`, () => {
      const repo = repoHidden();
      const r = repo.run(["install"], { STUB_POWDISPLAY_ACCOUNT: acct });
      assertRefused(r, /pow-display/);
      assertNothingInstalled(repo);
    });
  }

  it("an existing system account (uid 998, nologin, home /) is accepted", () => {
    const repo = repoHidden();
    assertOk(repo.run(["install"], { STUB_POWDISPLAY_ACCOUNT: "998:/:/usr/sbin/nologin" }));
  });
});

// ---------------------------------------------------------------- 7. the release is the import closure

describe("review 1 / the release ships only the modules display-recorder-main.js imports", () => {
  it("oracle/dist in the release is exactly the import closure (plus nothing from services/ or admin/inbox/settle/pins)", () => {
    const repo = installed();
    const dist = walk(repo.sys.opt)
      .filter((e) => e.kind !== "dir" && e.rel.startsWith("oracle/dist/"))
      .map((e) => e.rel)
      .sort();
    assert.deepEqual(dist, [...RECORDER_CLOSURE].sort());
    const all = walk(repo.sys.opt).map((e) => e.rel);
    for (const bad of [
      /(^|\/)services\//,
      /oracle\/src\/(admin|inbox)\//,
      /oracle\/src\/(settle|pins|series|display|units)\.js$/,
      /(^|\/)@solana(\/|$)/,
      /(^|\/)@anchor-lang(\/|$)/,
    ])
      assert.deepEqual(
        all.filter((x) => bad.test(x)),
        [],
        `release holds ${String(bad)}`,
      );
    assert.ok(
      existsSync(join(repo.sys.opt, "oracle/node_modules/yaml/package.json")),
      "yaml missing",
    );
  });
});

// ---------------------------------------------------------------- 8. status size warnings

describe("review 1 / status warns over 2 GiB state or 64 MiB feed", () => {
  const sparse = (path: string, bytes: number) => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "");
    truncateSync(path, bytes);
  };
  const sizeWarnings = (r: RunResult) =>
    r.output.split("\n").filter((l) => /warn/i.test(l) && !/POW_SYS_ROOT/.test(l));
  const GiB = 1024 ** 3;
  const MiB = 1024 ** 2;

  it("under both limits: no warning", () => {
    const repo = installed();
    sparse(join(repo.sys.stateDir, "state/archive.bin"), GiB);
    sparse(join(repo.sys.feed, "big.tmp"), 32 * MiB);
    const r = repo.run(["status"]);
    assertOk(r);
    assert.deepEqual(sizeWarnings(r), []);
  });

  it("state over 2 GiB: warns about the state directory", () => {
    const repo = installed();
    sparse(join(repo.sys.stateDir, "state/archive.bin"), 2 * GiB + MiB);
    const r = repo.run(["status"]);
    assert.ok(
      sizeWarnings(r).some((l) => /state/i.test(l)),
      r.output,
    );
  });

  it("feed over 64 MiB: warns about the feed directory", () => {
    const repo = installed();
    sparse(join(repo.sys.feed, "big.tmp"), 65 * MiB);
    const r = repo.run(["status"]);
    assert.ok(
      sizeWarnings(r).some((l) => /feed/i.test(l)),
      r.output,
    );
  });

  it("status changes nothing and stops nothing", () => {
    const repo = installed();
    const before = snapshot(repo.sysRoot);
    const r = repo.run(["status"]);
    assert.ok(!recVerb(r.calls, ["stop", "restart", "start", "disable"]));
    assert.deepEqual(snapshot(repo.sysRoot), before);
    assert.ok(!by(r.calls, "sudo").some((c) => ["rm", "mv"].includes(sudoTarget(c)[0] ?? "")));
  });
});

// ---------------------------------------------------------------- 9. re-check: MEDIUM fixes

describe("re-check / health: the old process's last index.json write never counts", () => {
  it("the old process writes index.json while it is stopped (stop returns at once) and the new release never writes: rolled back", () => {
    const repo = installed();
    const unitBefore = read(repo.sys.unit);
    const env = bumpRelease(repo);
    const r = repo.run(["install"], {
      ...env,
      STUB_RECORDER_STOP_WRITES: "quick",
      STUB_RECORDER_INDEX_AFTER_S: "never",
    });
    assertRefused(r);
    assert.ok(
      read(join(repo.sys.opt, REL_MAIN)).includes(RELEASE_LINE("v1")),
      "old release not back",
    );
    assert.equal(read(repo.sys.unit), unitBefore);
    assert.equal(recorderState(repo), "active");
  });

  it("the unit is stopped, and only then started (no restart that lets the old process write after the cutoff)", () => {
    const repo = repoHidden();
    const r = repo.run(["install"]);
    assertOk(r);
    const verbs = by(r.calls, "systemctl")
      .map((c) => c.args.filter((a) => !a.startsWith("-")))
      .filter((w) => w.some((x) => /^pow-display-recorder/.test(x)))
      .map((w) => w[0]);
    assert.ok(!verbs.includes("restart"), `restart used: ${verbs.join(" ")}`);
    assert.ok(
      verbs.indexOf("stop") >= 0 && verbs.indexOf("start") > verbs.indexOf("stop"),
      verbs.join(" "),
    );
  });
});

describe("re-check / verify opens the feed files once, safely", () => {
  function prepared(): DisplayRepo {
    const repo = buildDisplayRepo();
    repo.writeSys("/var/lib/pow-display-records/markets/0.json", marketRecord(0));
    writeFeed(repo);
    return repo;
  }

  it("a symlink in place of index.json is refused", () => {
    const repo = prepared();
    const f = join(repo.sys.feed, "index.json");
    const real = join(repo.tmp, "real-index.json");
    writeFileSync(real, read(f));
    rmSync(f);
    symlinkSync(real, f);
    assertRefused(repo.run(["verify", "--market", "0"]));
  });

  it("a FIFO in place of index.json is refused promptly (no hang)", () => {
    const repo = prepared();
    const f = join(repo.sys.feed, "index.json");
    rmSync(f);
    const mk = spawnSync("mkfifo", [f]);
    assert.equal(mk.status, 0, "mkfifo failed");
    const t0 = Date.now();
    const r = repo.run(["verify", "--market", "0"]);
    assertRefused(r);
    assert.ok(Date.now() - t0 < 15_000, "verify hung on a FIFO");
  });

  it("a feed file over 256 KiB is refused", () => {
    const repo = prepared();
    const f = join(repo.sys.feed, "index.json");
    writeFileSync(f, JSON.stringify({ pad: "x".repeat(300 * 1024) }));
    assertRefused(repo.run(["verify", "--market", "0"]));
  });
});

describe("re-check / verify never prints a raw control sequence from the feed", () => {
  it("an ANSI escape in the source name and the page stamp reaches stdout as '?', cut to 40 characters", () => {
    const repo = buildDisplayRepo();
    repo.writeSys("/var/lib/pow-display-records/markets/0.json", marketRecord(0));
    writeFeed(repo);
    const ESC = String.fromCharCode(27);
    const idxP = join(repo.sys.feed, "index.json");
    const idx = JSON.parse(read(idxP)) as { sources: { name: string }[] };
    idx.sources[0]!.name = `Alta${ESC}[31mRED${ESC}]0;title\u0007${"y".repeat(80)}`;
    writeFileSync(idxP, JSON.stringify(idx));
    const srcP = join(repo.sys.feed, `${String(SOURCE_ID)}.json`);
    const src = JSON.parse(read(srcP)) as { latest: { stamp_as_printed: string } };
    src.latest.stamp_as_printed = `Updated${ESC}[2J\u202eEVIL${"z".repeat(80)}`;
    writeFileSync(srcP, JSON.stringify(src));
    const r = repo.run(["verify", "--market", "0"]);
    assertOk(r);
    const raw = Array.from(r.stdout.matchAll(/[\s\S]/gu))
      .map((m) => m[0].codePointAt(0)!)
      .filter((c) => (c < 32 && c !== 10) || c === 127 || c === 0x202e);
    assert.deepEqual(raw, [], "a raw control char reached stdout");
    assert.ok(r.stdout.includes("Alta?[31mRED"), r.stdout);
    assert.ok(!r.stdout.includes("y".repeat(41)), "name not cut to 40 characters");
    assert.ok(!r.stdout.includes("z".repeat(41)), "stamp not cut to 40 characters");
  });
});
