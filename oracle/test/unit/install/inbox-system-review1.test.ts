// Regression tests for the installer review/audit (docs/oracle.md §14.6, "Review 1 additions
// (installer)"), for scripts/devnet-inbox-system.sh. Same fake repo and stubs as
// inbox-system.test.ts (../../helpers/inbox-install.ts, ../../fixtures/install/inbox-stubs/).
import { after, describe, it } from "node:test";
import { removeTmpDirs } from "../../helpers/tmp.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  sdrunCommand,
  sdrunProperties,
  sudoTarget,
} from "../../../../services/common/test/helpers/fake-repo.ts";
import {
  CRED_NAMES,
  RELEASE_LINE,
  SCRIPT,
  SOURCE_ROOT,
  buildInboxRepo,
  inboxState,
  snapshot,
  type InboxRepo,
  type RunResult,
  type StubCall,
} from "../../helpers/inbox-install.ts";

// ---------------------------------------------------------------- helpers

function show(r: RunResult): string {
  const calls = r.calls.map((c) => `  ${c.cmd} ${c.args.join(" ")}`).join("\n");
  return `exit ${String(r.status)} signal ${String(r.signal)}\n--- output\n${r.output}\n--- calls\n${calls}\n--- requests\n${r.requests.join("\n")}`;
}
function assertOk(r: RunResult): void {
  assert.equal(r.signal, null, `timed out / killed\n${show(r)}`);
  assert.equal(r.status, 0, show(r));
}
function assertRefused(r: RunResult, why?: RegExp): void {
  assert.equal(r.signal, null, `timed out / killed (not a refusal)\n${show(r)}`);
  assert.ok(r.status !== null && r.status !== 0, `expected a non-zero exit\n${show(r)}`);
  assert.ok(
    !/absolute path to a stubbed command|unprefixed system path/i.test(r.output),
    `failed on a real system path or a stub misuse, not a refusal\n${show(r)}`,
  );
  if (why) assert.match(r.output, why, show(r));
}
const by = (calls: StubCall[], cmd: string) => calls.filter((c) => c.cmd === cmd);
const read = (p: string) => readFileSync(p, "utf8");
const sha256hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const sudoIs = (c: StubCall, name: string) =>
  c.cmd === "sudo" && sudoTarget(c)[0]?.split("/").pop() === name;
const lastArg = (c: StubCall) => {
  const t = sudoTarget(c);
  return (t[t.length - 1] ?? "").replace(/\/$/, "");
};
const inboxVerb = (calls: StubCall[], verbs: string[]) =>
  by(calls, "systemctl").some((c) => {
    const words = c.args.filter((a) => !a.startsWith("-"));
    return verbs.includes(words[0] ?? "") && words.some((w) => /^pow-inbox(\.service)?$/.test(w));
  });
const probeCmds = (r: RunResult) => by(r.calls, "systemd-run").map((c) => sdrunCommand(c.args));

function withCreds(): InboxRepo {
  const repo = buildInboxRepo();
  assertOk(repo.run(["secrets"]));
  return repo;
}
function installed(): InboxRepo {
  const repo = withCreds();
  assertOk(repo.run(["install"]));
  assert.equal(inboxState(repo), "active");
  return repo;
}
function bumpRelease(repo: InboxRepo): Record<string, string> {
  const main = join(repo.root, "oracle/src/inbox/main.ts");
  writeFileSync(main, read(main).replace(RELEASE_LINE("v1"), RELEASE_LINE("v2")));
  return {
    STUB_FAULT_WHEN_FILE: join(repo.sys.opt, "oracle/src/inbox/main.ts"),
    STUB_FAULT_WHEN_TEXT: RELEASE_LINE("v2"),
  };
}
/** A failed first install left nothing behind. */
function assertNothingInstalled(repo: InboxRepo): void {
  assert.ok(!existsSync(repo.sys.opt), "/opt/pow-inbox left installed");
  assert.ok(!existsSync(repo.sys.optNew), "/opt/pow-inbox.new left behind");
  assert.ok(!existsSync(repo.sys.unit), "unit left installed");
  assert.notEqual(inboxState(repo), "active", "pow-inbox left running");
}
/** A failed upgrade put the v1 release back and it runs. */
function assertRolledBackToV1(repo: InboxRepo, unitBefore: string): void {
  assert.ok(
    read(join(repo.sys.opt, "oracle/src/inbox/main.ts")).includes(RELEASE_LINE("v1")),
    "/opt/pow-inbox does not hold the old release",
  );
  assert.ok(!existsSync(repo.sys.optNew), "/opt/pow-inbox.new left behind");
  assert.equal(read(repo.sys.unit), unitBefore, "unit not restored");
  assert.equal(inboxState(repo), "active", "old release not running again");
}
const credText = (repo: InboxRepo) =>
  Object.fromEntries(CRED_NAMES.map((n) => [n, read(join(repo.sys.credstore, n))]));

// ---------------------------------------------------------------- 1. check

// Fake roots live on disk (oracle/test/helpers/tmp.ts); remove them when this file is done.
after(removeTmpDirs);

describe("review 1 / check: `ls -A /opt` inside the sandbox", () => {
  const lsOpt = (r: RunResult) =>
    probeCmds(r).some((cmd) =>
      /(^|[^A-Za-z0-9_])ls(\s+-[A-Za-z]+)*\s+\/opt\/?(\s|'|"|;|$)/.test(cmd.join(" ")),
    );

  it("check lists /opt from inside the sandbox (before the first install)", () => {
    const repo = buildInboxRepo();
    const r = repo.run(["check"]);
    assertOk(r);
    assert.ok(lsOpt(r), `no 'ls -A /opt' probe\n${show(r)}`);
  });

  it("check lists /opt from inside the sandbox (after install: exactly pow-inbox)", () => {
    const repo = installed();
    const r = repo.run(["check"]);
    assertOk(r);
    assert.ok(lsOpt(r), `no 'ls -A /opt' probe\n${show(r)}`);
  });

  for (const extra of ["pow-markets.old", "pow-web", "pow-faucet", "pow-inbox.old"]) {
    it(`before the first install: /opt/${extra} visible in the sandbox is refused`, () => {
      const repo = buildInboxRepo();
      assertRefused(repo.run(["check"], { STUB_SDRUN_OPT_EXTRA: extra }));
    });
    it(`after install: /opt/${extra} visible next to pow-inbox is refused`, () => {
      const repo = installed();
      assertRefused(repo.run(["check"], { STUB_SDRUN_OPT_EXTRA: extra }));
    });
  }
});

describe("review 1 (amended for BPF) / check: no outbound connect inside, 1.1.1.1:443 control outside, loopback control", () => {
  const insideTo = (r: RunResult, hostPort: RegExp) =>
    probeCmds(r).some((cmd) => hostPort.test(cmd.join(" ")));

  it("passes by default (inside: the connect times out; outside: 1.1.1.1:443 connects; closed 127.0.0.1 port refused)", () => {
    const repo = buildInboxRepo();
    const r = repo.run(["check"]);
    assertOk(r);
    assert.ok(
      insideTo(r, /\/dev\/tcp\/1\.1\.1\.1\/443|https?:\/\/1\.1\.1\.1(:443)?(\/|\s|$)/),
      `no inside probe of 1.1.1.1:443\n${show(r)}`,
    );
    assert.ok(r.outside.includes("1.1.1.1:443"), `no outside control to 1.1.1.1:443\n${show(r)}`);
    const loop = probeCmds(r).some((cmd) => {
      const m = /\/dev\/tcp\/(127\.0\.0\.1|localhost)\/(\d+)/.exec(cmd.join(" "));
      return m !== null && m[2] !== "8788" && m[2] !== "2019";
    });
    assert.ok(loop, `no positive control on a closed 127.0.0.1 port\n${show(r)}`);
  });

  it("never uses the unroutable TEST-NET-1 address 192.0.2.1", () => {
    const repo = buildInboxRepo();
    const r = repo.run(["check"]);
    assert.ok(
      !r.calls.some((c) => c.args.some((a) => a.includes("192.0.2."))),
      `192.0.2.x probed\n${show(r)}`,
    );
  });

  for (const mode of ["timeout", "refused", "eperm", "noroute"]) {
    it(`inside, a connect that fails with '${mode}' passes`, () => {
      const repo = buildInboxRepo();
      assertOk(repo.run(["check"], { STUB_SDRUN_NET_MODE: mode }));
    });
  }

  it("inside, a connect that succeeds fails check", () => {
    const repo = buildInboxRepo();
    assertRefused(repo.run(["check"], { STUB_SDRUN_NET_MODE: "open" }));
  });

  it("outside, 1.1.1.1:443 not reachable: check refuses as inconclusive", () => {
    const repo = buildInboxRepo();
    assertRefused(repo.run(["check"], { STUB_OUTSIDE_NET: "fail" }), /inconclusive/i);
  });

  it("the loopback control failing (a closed 127.0.0.1 port does not give 'Connection refused') is refused", () => {
    const repo = buildInboxRepo();
    assertRefused(repo.run(["check"], { STUB_SDRUN_LOOPBACK: "eperm" }));
  });
});

describe("review 1 / check and install: Caddy's admin API on 127.0.0.1:2019", () => {
  it("check refuses while 127.0.0.1:2019 answers", () => {
    const repo = buildInboxRepo();
    assertRefused(repo.run(["check"], { STUB_CADDY_ADMIN: "1" }));
  });

  it("install refuses while 127.0.0.1:2019 answers, and installs nothing", () => {
    const repo = withCreds();
    const r = repo.run(["install"], { STUB_CADDY_ADMIN: "1" });
    assertRefused(r);
    assertNothingInstalled(repo);
  });
});

describe("review 1 / credential mode and owner", () => {
  for (const name of CRED_NAMES) {
    it(`check refuses when /etc/credstore/${name} is mode 0644`, () => {
      const repo = withCreds();
      chmodSync(join(repo.sys.credstore, name), 0o644);
      assertRefused(repo.run(["check"]));
    });
    it(`install refuses when /etc/credstore/${name} is mode 0640, installs nothing`, () => {
      const repo = withCreds();
      chmodSync(join(repo.sys.credstore, name), 0o640);
      const r = repo.run(["install"]);
      assertRefused(r);
      assertNothingInstalled(repo);
    });
    it(`check refuses when /etc/credstore/${name} is not owned by root`, () => {
      const repo = withCreds();
      assertRefused(repo.run(["check"], { STUB_STAT_NONROOT: name }));
    });
  }

  it("mode 0400 is accepted (check and install pass)", () => {
    const repo = withCreds();
    for (const n of CRED_NAMES) chmodSync(join(repo.sys.credstore, n), 0o400);
    assertOk(repo.run(["check"]));
    assertOk(repo.run(["install"]));
  });
});

describe("review 1 / check: unexpected credstore names are refused, not skipped", () => {
  for (const odd of ["bad name", ".hidden", "x$(id)", "a\tb"]) {
    it(`/etc/credstore/${JSON.stringify(odd)} makes check refuse`, () => {
      const repo = withCreds();
      repo.writeSys(`/etc/credstore/${odd}`, "something\n");
      assertRefused(repo.run(["check"]));
    });
  }
});

// ---------------------------------------------------------------- 2. health: the listener is MainPID

describe("review 1 / health: the 127.0.0.1:8788 listener must be pow-inbox's MainPID (ss -ltnpH)", () => {
  it("a healthy install asks ss for listening TCP sockets with processes (-l -t -n -p -H)", () => {
    const repo = withCreds();
    const r = repo.run(["install"]);
    assertOk(r);
    const ss = by(r.calls, "ss");
    assert.ok(ss.length > 0, `ss never called\n${show(r)}`);
    assert.ok(
      ss.some((c) => {
        const flags = c.args
          .filter((a) => /^-[A-Za-z]+$/.test(a))
          .join("")
          .replace(/-/g, "");
        return ["l", "t", "n", "p", "H"].every((f) => flags.includes(f));
      }),
      `no 'ss -ltnpH'\n${show(r)}`,
    );
  });

  it("first install, a squatter (another PID) holds 127.0.0.1:8788: refused and rolled back", () => {
    const repo = withCreds();
    const r = repo.run(["install"], { STUB_SS_PID: "7777" });
    assertRefused(r);
    assertNothingInstalled(repo);
  });

  it("upgrade, a squatter holds 127.0.0.1:8788 under the new release: rolled back to the old one", () => {
    const repo = installed();
    const unitBefore = read(repo.sys.unit);
    const env = bumpRelease(repo);
    const r = repo.run(["install"], { ...env, STUB_SS_PID: "7777" });
    assertRefused(r);
    assertRolledBackToV1(repo, unitBefore);
  });
});

// ---------------------------------------------------------------- 3. rotate

describe("review 1 / rotate", () => {
  it("shreds the old hand-off file before moving any new credential in", () => {
    const repo = withCreds();
    const r = repo.run(["rotate", "--confirm-rotate"]);
    assertOk(r);
    const shred = r.calls.findIndex(
      (c) => sudoIs(c, "shred") && sudoTarget(c).includes(repo.sys.handoff),
    );
    assert.ok(shred >= 0, `old hand-off file not shredded\n${show(r)}`);
    const firstMv = r.calls.findIndex(
      (c) => sudoIs(c, "mv") && lastArg(c).startsWith(repo.sys.credstore + "/"),
    );
    assert.ok(firstMv >= 0, "no credential moved in");
    assert.ok(shred < firstMv, "the hand-off file was shredded after the credentials moved");
  });

  for (const sig of ["TERM", "INT", "HUP"]) {
    it(`SIG${sig} during the credential moves leaves all three old or all three new, never mixed`, () => {
      const repo = withCreds();
      const old = credText(repo);
      const oldHandoff = read(repo.sys.handoff);
      const r = repo.run(["rotate", "--confirm-rotate"], { STUB_SIGNAL_ON_CRED_MV: sig });
      assert.equal(r.signal, null, show(r));
      assert.ok(
        existsSync(`${repo.log}.signalled`),
        "the signal was never sent (no mv into credstore)",
      );
      const now = credText(repo);
      const changed = CRED_NAMES.filter((n) => now[n] !== old[n]);
      assert.ok(
        changed.length === 0 || changed.length === 3,
        `half-old/half-new credentials after SIG${sig}: changed ${changed.join(", ")}\n${show(r)}`,
      );
      if (changed.length === 3) {
        const secret = now["inbox-secret"]!.trim();
        const hash = /^powscout ([0-9a-f]{64})/.exec(now["inbox-tokens"]!)?.[1];
        assert.ok(existsSync(repo.sys.handoff), "new credentials but no hand-off file");
        const h = read(repo.sys.handoff);
        assert.ok(
          h.includes(`https://pow.markets/in/${secret}/report`),
          "hand-off URL is not the new one",
        );
        const tok = [...h.matchAll(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g)]
          .map((m) => m[0])
          .find((t) => sha256hex(t) === hash);
        assert.ok(tok, "hand-off token does not match the new inbox-tokens");
      } else {
        assert.equal(read(repo.sys.handoff), oldHandoff, "old credentials but a changed hand-off");
      }
    });
  }

  it("installed but stopped: rotate does not start or restart pow-inbox", () => {
    const repo = installed();
    assertOk(repo.run(["stop"]));
    const r = repo.run(["rotate", "--confirm-rotate"]);
    assertOk(r);
    assert.ok(
      !inboxVerb(r.calls, ["start", "restart", "reload-or-restart", "enable"]),
      `pow-inbox started by rotate while it was stopped\n${show(r)}`,
    );
    assert.equal(inboxState(repo), "inactive");
  });

  it("refuses while the INSTALL-BROKEN marker exists; credentials and hand-off unchanged", () => {
    const repo = withCreds();
    writeFileSync(repo.sys.broken, "rollback failed at: test\n");
    const before = snapshot(repo.sysRoot);
    const r = repo.run(["rotate", "--confirm-rotate"]);
    assertRefused(r, /INSTALL-BROKEN/);
    assert.deepEqual(snapshot(repo.sysRoot), before);
  });
});

// ---------------------------------------------------------------- 4. install

describe("review 1 / install: root-side symlink scan, chown -h, find failures, POW_SYS_ROOT, unit source", () => {
  it("the root-side symlink scan of /opt/pow-inbox.new runs before any chown, and every chown uses -h", () => {
    const repo = withCreds();
    const r = repo.run(["install"]);
    assertOk(r);
    const scan = r.calls.findIndex((c) => {
      if (!sudoIs(c, "find")) return false;
      const t = sudoTarget(c);
      const i = t.indexOf("-type");
      return t.some((a) => a.startsWith(repo.sys.optNew)) && i >= 0 && t[i + 1] === "l";
    });
    assert.ok(scan >= 0, `no root-side 'find /opt/pow-inbox.new -type l'\n${show(r)}`);
    const chowns = r.calls.map((c, i) => ({ c, i })).filter(({ c }) => sudoIs(c, "chown"));
    assert.ok(chowns.length > 0, "no chown of the release");
    assert.ok(scan < chowns[0]!.i, "chown ran before the root-side symlink scan");
    for (const { c } of chowns) {
      const t = sudoTarget(c);
      assert.ok(
        t.some((a) => a === "-h" || a === "--no-dereference" || /^-[A-Za-z]*h[A-Za-z]*$/.test(a)),
        `chown without -h: ${t.join(" ")}`,
      );
    }
  });

  it("any one failing find (even with complete output) makes install fail and installs nothing", () => {
    const probe = withCreds();
    const healthy = probe.run(["install"]);
    assertOk(healthy);
    const k = by(healthy.calls, "find").length;
    assert.ok(k > 0, "install never runs find");
    const silent: number[] = [];
    for (let n = 1; n <= k; n++) {
      const repo = withCreds();
      const r = repo.run(["install"], { STUB_FIND_FAIL_N: String(n) });
      if (r.status === 0 || existsSync(repo.sys.opt) || inboxState(repo) === "active")
        silent.push(n);
    }
    assert.deepEqual(silent, [], `find call(s) whose failure went unnoticed (of ${k})`);
  });

  for (const [label, value, sub] of [
    ["relative", "sys-relative", "secrets"],
    ["/", "/", "status"],
    ["//", "//", "status"],
  ] as const) {
    it(`POW_SYS_ROOT=${JSON.stringify(value)} (${label}) is refused before anything runs`, () => {
      const repo = buildInboxRepo();
      const r = repo.run([sub], { POW_SYS_ROOT: value });
      assertRefused(r, /POW_SYS_ROOT/);
      for (const cmd of ["sudo", "systemctl", "systemd-run", "journalctl", "curl"]) {
        assert.deepEqual(by(r.calls, cmd), [], `${cmd} ran`);
      }
      assert.ok(
        !existsSync(join(repo.root, value)) || value.startsWith("/"),
        "wrote a relative tree",
      );
    });
  }

  it("refuses when the unit source still names /opt/pow-markets; installs nothing", () => {
    const repo = withCreds();
    const p = join(repo.root, "services/systemd/system/pow-inbox.service");
    writeFileSync(
      p,
      read(p).replace(
        /^ExecStart=.*$/m,
        "ExecStart=/opt/pow-markets/node/bin/node --max-old-space-size=192 /opt/pow-markets/oracle/src/inbox/main.ts",
      ),
    );
    const r = repo.run(["install"]);
    assertRefused(r, /pow-markets/);
    assertNothingInstalled(repo);
  });
});

// ---------------------------------------------------------------- 5. probes carry the properties

describe("review 1 / probes pass BindReadOnlyPaths and LoadCredential", () => {
  it("install's release probe binds /opt/pow-inbox.new read-only into the sandbox", () => {
    const repo = withCreds();
    const r = repo.run(["install"]);
    assertOk(r);
    const rel = by(r.calls, "systemd-run").filter((c) =>
      sdrunCommand(c.args).join(" ").includes("/opt/pow-inbox.new"),
    );
    assert.ok(rel.length > 0, "no probe of /opt/pow-inbox.new");
    for (const c of rel) {
      assert.ok(
        sdrunProperties(c.args).some((p) =>
          /^BindReadOnlyPaths=(.*\s)?-?\/opt\/pow-inbox\.new(\s|:|$)/.test(p),
        ),
        `release probe without BindReadOnlyPaths=/opt/pow-inbox.new: ${c.args.join(" ")}`,
      );
    }
  });

  it("check reads each credential through $CREDENTIALS_DIRECTORY with LoadCredential=<name>", () => {
    const repo = withCreds();
    const r = repo.run(["check"]);
    assertOk(r);
    for (const n of CRED_NAMES) {
      const hit = by(r.calls, "systemd-run").some((c) => {
        const cmd = sdrunCommand(c.args).join(" ");
        return (
          cmd.includes("CREDENTIALS_DIRECTORY") &&
          cmd.includes(n) &&
          sdrunProperties(c.args).some(
            (p) => p === `LoadCredential=${n}` || p.startsWith(`LoadCredential=${n}:`),
          )
        );
      });
      assert.ok(hit, `no credential probe of ${n} with LoadCredential=${n}`);
    }
  });
});

// ---------------------------------------------------------------- 6. gaps

describe("review 1 / health and rollback gaps", () => {
  it("first install, $HOME visible inside the running unit (nsenter): refused and rolled back", () => {
    const repo = withCreds();
    const r = repo.run(["install"], { STUB_NSENTER_HOME: "0" });
    assertRefused(r);
    assertNothingInstalled(repo);
  });

  for (const [label, env] of [
    ["MainPID changes between the two polls", { STUB_INBOX_MAINPID_SEQ: "5353,5454" }],
    ["NRestarts changes between the two polls", { STUB_INBOX_NRESTARTS_SEQ: "0,1" }],
  ] as const) {
    it(`first install, ${label}: refused and rolled back`, () => {
      const repo = withCreds();
      const r = repo.run(["install"], { ...env });
      assertRefused(r);
      assertNothingInstalled(repo);
    });
    it(`upgrade, ${label}: rolled back to the old release`, () => {
      const repo = installed();
      const unitBefore = read(repo.sys.unit);
      const r = repo.run(["install"], { ...bumpRelease(repo), ...env });
      assertRefused(r);
      assertRolledBackToV1(repo, unitBefore);
    });
  }

  it("upgrade, SIGTERM right after the old release moved to /opt/pow-inbox.old: rolled back", () => {
    const repo = installed();
    const unitBefore = read(repo.sys.unit);
    bumpRelease(repo);
    const r = repo.run(["install"], {
      STUB_SIGNAL_AFTER_CMD: "mv",
      STUB_SIGNAL_AFTER_ARG: repo.sys.optOld,
    });
    assert.ok(existsSync(`${repo.log}.signalled`), `signal never sent\n${show(r)}`);
    assertRefused(r);
    assertRolledBackToV1(repo, unitBefore);
  });

  it("first install, SIGTERM right after the swap: nothing left installed", () => {
    const repo = withCreds();
    const r = repo.run(["install"], {
      STUB_SIGNAL_AFTER_CMD: "mv",
      STUB_SIGNAL_AFTER_ARG: repo.sys.opt,
    });
    assert.ok(existsSync(`${repo.log}.signalled`), `signal never sent\n${show(r)}`);
    assertRefused(r);
    assertNothingInstalled(repo);
  });

  it("install refuses while the INSTALL-BROKEN marker exists and changes nothing", () => {
    const repo = installed();
    writeFileSync(repo.sys.broken, "rollback failed at: test\n");
    bumpRelease(repo);
    const before = snapshot(repo.sysRoot);
    const r = repo.run(["install"]);
    assertRefused(r, /INSTALL-BROKEN/);
    assert.deepEqual(snapshot(repo.sysRoot), before);
  });

  it("a leftover /opt/pow-inbox.old is refused (not silently deleted)", () => {
    const repo = installed();
    const oldMain = join(repo.sys.optOld, "oracle/src/inbox/main.ts");
    repo.writeSys("/opt/pow-inbox.old/oracle/src/inbox/main.ts", "// leftover\n", 0o644);
    bumpRelease(repo);
    const r = repo.run(["install"]);
    assertRefused(r, /pow-inbox\.old/);
    assert.equal(read(oldMain), "// leftover\n", "/opt/pow-inbox.old was changed");
    assert.ok(read(join(repo.sys.opt, "oracle/src/inbox/main.ts")).includes(RELEASE_LINE("v1")));
  });

  it("/opt/pow-inbox missing with /opt/pow-inbox.old present (interrupted earlier install) is refused", () => {
    const repo = withCreds();
    repo.writeSys("/opt/pow-inbox.old/oracle/src/inbox/main.ts", "// old\n", 0o644);
    const r = repo.run(["install"]);
    assertRefused(r, /pow-inbox\.old/);
    assert.ok(!existsSync(repo.sys.opt));
  });

  it("a failed rollback exits 3, writes the INSTALL-BROKEN marker, and the next install is refused", () => {
    const repo = installed();
    const env = bumpRelease(repo);
    const r = repo.run(["install"], {
      ...env,
      STUB_INBOX_ROOT_CODE: "502",
      STUB_MV_FAIL_DEST: repo.sys.optFailed,
    });
    assert.equal(r.status, 3, show(r));
    assert.ok(existsSync(repo.sys.broken), "no INSTALL-BROKEN marker");
    assert.ok((statSync(repo.sys.broken).mode & 0o002) === 0, "marker is world-writable");
    const r2 = repo.run(["install"]);
    assertRefused(r2, /INSTALL-BROKEN/);
  });
});

// ---------------------------------------------------------------- re-check: credstore listing (NUL bug)

describe("re-check / check probes every other credstore entry by name", () => {
  const credProbes = (r: RunResult) =>
    probeCmds(r)
      .map((cmd) => cmd.join(" "))
      .filter((cmd) => cmd.includes("/etc/credstore/"));
  const probedByName = (r: RunResult, name: string) =>
    credProbes(r).some((cmd) =>
      [" ", "'", '"', ";", ""].some((end) =>
        end === ""
          ? cmd.endsWith(`/etc/credstore/${name}`)
          : cmd.includes(`/etc/credstore/${name}${end}`),
      ),
    );

  it("relay-key readable inside the sandbox (inbox's own three allowed): check fails and names relay-key", () => {
    const repo = withCreds();
    const r = repo.run(["check"], { STUB_SDRUN_CREDSTORE_READABLE: "relay-key" });
    assertRefused(r, /relay-key/);
  });

  it("one of several other entries readable (zz-other, after relay-key): check fails and names it", () => {
    const repo = withCreds();
    repo.writeSys("/etc/credstore/zz-other", "x\n");
    const r = repo.run(["check"], { STUB_SDRUN_CREDSTORE_READABLE: "zz-other" });
    assertRefused(r, /zz-other/);
  });

  it("with relay-key and zz-other present, each is probed by its own name and check passes", () => {
    const repo = withCreds();
    repo.writeSys("/etc/credstore/zz-other", "x\n");
    const r = repo.run(["check"]);
    assertOk(r);
    for (const n of ["relay-key", "zz-other"]) {
      assert.ok(probedByName(r, n), `no probe of /etc/credstore/${n}\n${credProbes(r).join("\n")}`);
    }
  });

  it("with relay-key and x.hidden present: relay-key is probed by name and check refuses, naming x.hidden or probing it", () => {
    const repo = withCreds();
    repo.writeSys("/etc/credstore/x.hidden", "x\n");
    repo.writeSys("/etc/credstore/.hidden", "x\n");
    const r = repo.run(["check"]);
    assert.ok(
      probedByName(r, "relay-key"),
      `relay-key not probed by name\n${credProbes(r).join("\n")}`,
    );
    assert.ok(
      probedByName(r, "x.hidden") || /x\.hidden/.test(r.output),
      `x.hidden neither probed by name nor named\n${show(r)}`,
    );
    assertRefused(r, /\.hidden/);
  });
});

describe("re-check / the script file", () => {
  it("contains no NUL byte (bash drops it silently)", () => {
    const buf = readFileSync(join(SOURCE_ROOT, SCRIPT));
    const at = buf.indexOf(0);
    assert.equal(
      at,
      -1,
      `NUL byte at offset ${at} (line ${buf.subarray(0, at).toString().split("\n").length})`,
    );
  });
});
