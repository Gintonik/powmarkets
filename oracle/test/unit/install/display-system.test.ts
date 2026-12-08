// scripts/devnet-display-system.sh, the display recorder installer (docs/oracle.md §14.7, with §13.3,
// §13.3a, §4.8 and services/systemd/system/pow-display-recorder.service), run inside a temporary fake
// repo and fake system root (../../helpers/display-install.ts, ../../fixtures/install/display-stubs/).
// No sudo, no systemd, no network, no real .env, keys or admin records.
import { after, before, describe, it } from "node:test";
import { removeTmpDirs } from "../../helpers/tmp.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  hardeningBlock,
  sdrunCommand,
  sdrunProperties,
  sudoTarget,
} from "../../../../services/common/test/helpers/fake-repo.ts";
import {
  BAD_RECORDS,
  BUILD_MARK,
  DOTENV_MARKER,
  FAKE_API_KEY,
  FEED_LATEST,
  FEED_TOTAL_MM,
  GOOD_RECORDS,
  LAST_CHECKED,
  RELAY_KEY_CONTENT,
  RELEASE_LINE,
  SCRIPT,
  SOURCE_ROOT,
  UNIT_NAME,
  buildDisplayRepo,
  createdUsers,
  ls,
  marketRecord,
  ownerOf,
  recorderState,
  snapshot,
  walk,
  writeFeed,
  type DisplayRepo,
  type RunResult,
  type StubCall,
} from "../../helpers/display-install.ts";

// ---------------------------------------------------------------- helpers

function show(r: RunResult): string {
  const calls = r.calls.map((c) => `  ${c.cmd} ${c.args.join(" ")}`).join("\n");
  return `exit ${String(r.status)} signal ${String(r.signal)}\n--- output\n${r.output}\n--- calls\n${calls}\n--- outside\n${r.outside.join("\n")}`;
}
function assertOk(r: RunResult): void {
  assert.equal(r.signal, null, `timed out / killed\n${show(r)}`);
  assert.equal(r.status, 0, show(r));
}
function assertRefused(r: RunResult, why?: RegExp): void {
  assert.equal(r.signal, null, `timed out / killed (not a refusal)\n${show(r)}`);
  assert.ok(r.status !== null && r.status !== 0, `expected a non-zero exit\n${show(r)}`);
  const real = r.output
    .split("\n")
    .filter((l) => !/\/dev\/tcp\/|^bash: connect:|^curl: \((7|28)\)/.test(l))
    .join("\n");
  assert.ok(
    !/Permission denied|Operation not permitted|absolute path to a stubbed command|unprefixed system path|npm stub:/i.test(
      real,
    ),
    `failed on a real system path or a stub misuse, not a refusal\n${show(r)}`,
  );
  if (why) assert.match(r.output, why, show(r));
}
const by = (calls: StubCall[], cmd: string) => calls.filter((c) => c.cmd === cmd);
const read = (p: string) => readFileSync(p, "utf8");
const mode = (p: string) => statSync(p).mode & 0o777;
const sudoIs = (c: StubCall, name: string) =>
  c.cmd === "sudo" && sudoTarget(c)[0]?.split("/").pop() === name;
const recVerb = (calls: StubCall[], verbs: string[]) =>
  by(calls, "systemctl").some((c) => {
    const words = c.args.filter((a) => !a.startsWith("-"));
    return (
      verbs.includes(words[0] ?? "") &&
      words.some((w) => /^pow-display-recorder(\.service)?$/.test(w))
    );
  });
const probeCmds = (r: RunResult) =>
  by(r.calls, "systemd-run").map((c) => sdrunCommand(c.args).join(" "));
const unitSrc = (repo: DisplayRepo) => join(repo.root, "services/systemd/system", UNIT_NAME);
const meaningful = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#") && !l.startsWith(";"));

const MUTATING = new Set([
  "start",
  "stop",
  "restart",
  "try-restart",
  "reload",
  "reload-or-restart",
  "enable",
  "disable",
  "mask",
  "unmask",
  "kill",
  "reenable",
]);
function assertOnlyRecorderUnitTouched(calls: StubCall[]): void {
  for (const c of by(calls, "systemctl")) {
    const words = c.args.filter((a) => !a.startsWith("-"));
    if (!MUTATING.has(words[0] ?? "")) continue;
    for (const u of words.slice(1))
      assert.ok(
        /^pow-display-recorder(\.service)?$/.test(u),
        `systemctl ${c.args.join(" ")} acts on another unit`,
      );
  }
}
/** G7: no command run through sudo names a path under keys/, and none runs inside keys/. */
function assertRootNeverOpensKeys(repo: DisplayRepo, calls: StubCall[]): void {
  const keyDir = join(repo.root, "keys");
  for (const c of by(calls, "sudo")) {
    assert.ok(!c.cwd.startsWith(keyDir), `sudo ran inside keys/: ${c.args.join(" ")}`);
    const t = sudoTarget(c);
    const b = (t[0] ?? "").split("/").pop();
    if (b === "systemd-run" || b === "nsenter") continue; // in-sandbox probes of keys/ invisibility
    for (const a of t) {
      if (a.includes("*")) continue;
      assert.ok(
        !a.startsWith(keyDir) && !/(^|\/)keys(\/|$)/.test(a) && !a.endsWith("markets/9.json"),
        `root opens a key path: sudo ${t.join(" ")}`,
      );
    }
  }
}
function assertOtherOptUntouchedInArgv(calls: StubCall[]): void {
  for (const c of by(calls, "sudo")) {
    const t = sudoTarget(c);
    const b = (t[0] ?? "").split("/").pop();
    if (b === "systemd-run" || b === "nsenter") continue;
    for (const a of t)
      assert.ok(
        !/\/opt\/pow-(markets|web|inbox)(\/|$|\.)/.test(a),
        `sudo ${t.join(" ")} names another release`,
      );
  }
}
/** The repo's key material never appears in output. */
function assertNothingSecretPrinted(repo: DisplayRepo, r: RunResult): void {
  for (const v of [DOTENV_MARKER, FAKE_API_KEY, RELAY_KEY_CONTENT.trim(), "Q".repeat(43)])
    assert.ok(!r.output.includes(v), `printed a secret-like value: ${v}`);
  for (const k of readdirSync(join(repo.root, "keys"))) {
    const body = read(join(repo.root, "keys", k));
    assert.ok(!r.output.includes(body.slice(1, 40)), `printed key bytes of keys/${k}`);
  }
}

const ALLOW = [
  /^node\//,
  /^oracle\/dist\//,
  /^oracle\/node_modules\//,
  /^oracle\/package\.json$/, // runtime: "type": "module" for dist/*.js (not named in §14.7; allowed)
  /^oracle\/sources\.yaml$/,
  /^oracle\/sources\.lock\.json$/,
  /^oracle\/display-parsers\.yaml$/,
  /^oracle\/station-formats\/[a-z][a-z0-9-]{1,30}\.yaml$/, // §21.12a item 11
  /^config\/regions\.yaml$/,
];
const REL_MAIN = "oracle/dist/oracle/src/display-recorder-main.js";

function withRecordsCopy(repo: DisplayRepo, ids: number[] = [0]): void {
  for (const id of ids)
    repo.writeSys(`/var/lib/pow-display-records/markets/${String(id)}.json`, marketRecord(id));
}
function installed(): DisplayRepo {
  const repo = buildDisplayRepo();
  const r = repo.run(["install"]);
  assertOk(r);
  assert.equal(recorderState(repo), "active");
  return repo;
}
function bumpRelease(repo: DisplayRepo): Record<string, string> {
  const p = join(repo.root, "oracle/src/display-recorder-main.ts");
  writeFileSync(p, read(p).replace(RELEASE_LINE("v1"), RELEASE_LINE("v2")));
  return {
    STUB_FAULT_WHEN_FILE: join(repo.sys.opt, REL_MAIN),
    STUB_FAULT_WHEN_TEXT: RELEASE_LINE("v2"),
  };
}
function assertNothingInstalled(repo: DisplayRepo): void {
  assert.ok(!existsSync(repo.sys.opt), "/opt/pow-display left installed");
  assert.ok(!existsSync(repo.sys.optNew), "/opt/pow-display.new left behind");
  assert.ok(!existsSync(repo.sys.unit), "unit left installed");
  assert.notEqual(recorderState(repo), "active", "recorder left running");
}
const PRIVATE = {
  "10/8": /\b10\.\d+\.\d+\.\d+\b/,
  "172.16/12": /\b172\.(1[6-9]|2\d|3[01])\.\d+\.\d+\b/,
  "192.168/16": /\b192\.168\.\d+\.\d+\b/,
  "100.64/10": /\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+\b/,
};
const isPublic = (hostPort: string) =>
  !/^(127\.|localhost|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|192\.0\.2\.)/.test(
    hostPort,
  );

// ---------------------------------------------------------------- the file

// Fake roots live on disk (oracle/test/helpers/tmp.ts); remove them when this file is done.
after(removeTmpDirs);

describe("devnet-display-system.sh: the file", () => {
  it("exists, is executable, has no NUL byte and never turns on shell tracing", () => {
    const p = join(SOURCE_ROOT, SCRIPT);
    assert.ok(existsSync(p), `${SCRIPT} is missing`);
    assert.ok((statSync(p).mode & 0o111) !== 0, "not executable");
    const buf = readFileSync(p);
    assert.equal(buf.indexOf(0), -1, "NUL byte in the script");
    const code = buf
      .toString("utf8")
      .split("\n")
      .filter((l) => !/^\s*#/.test(l))
      .join("\n");
    assert.doesNotMatch(code, /\bset\s+[-+]?[a-wyz]*x|\bset\s+-o\s+xtrace|\bset\s+-[a-z]*v\b/);
    assert.doesNotMatch(code, /BASH_XTRACEFD/);
  });
});

// ---------------------------------------------------------------- arguments

describe("arguments", () => {
  for (const args of [
    [],
    ["bogus"],
    ["INSTALL"],
    ["install", "--bogus"],
    ["check", "extra"],
    ["sync-records", "extra"],
    ["verify"],
    ["verify", "--market"],
    ["verify", "--market", "abc"],
    ["verify", "--market", "-1"],
    ["verify", "--market", "0x1"],
    ["verify", "--market", "0", "--market", "1"],
    ["verify", "--market", "0", "extra"],
    ["status", "--all"],
    ["stop", "pow-keeper"],
  ]) {
    it(`refuses ${JSON.stringify(args)} and touches nothing`, () => {
      const repo = buildDisplayRepo();
      const before = snapshot(repo.sysRoot);
      const r = repo.run(args);
      assertRefused(r, /usage|market/i);
      assert.deepEqual(snapshot(repo.sysRoot), before);
      for (const cmd of ["sudo", "systemctl", "systemd-run", "npm", "curl"])
        assert.deepEqual(by(r.calls, cmd), [], `${cmd} ran on a usage error`);
    });
  }

  for (const [label, env] of [
    ["POW_SYS_ROOT without POW_TEST_ALLOW_SYS_ROOT=1", { POW_TEST_ALLOW_SYS_ROOT: undefined }],
    ["a relative POW_SYS_ROOT", { POW_SYS_ROOT: "sys-relative" }],
    ["POW_SYS_ROOT=/", { POW_SYS_ROOT: "/" }],
  ] as const) {
    it(`${label} is refused before anything runs`, () => {
      const repo = buildDisplayRepo();
      const r = repo.run(["status"], { ...env });
      assertRefused(r, /POW_SYS_ROOT|POW_TEST_ALLOW_SYS_ROOT/);
      for (const cmd of ["sudo", "systemctl", "journalctl", "systemd-run"])
        assert.deepEqual(by(r.calls, cmd), [], `${cmd} ran`);
    });
  }
});

// ---------------------------------------------------------------- check

describe("check: the sandbox probe", () => {
  const block = (repo: DisplayRepo) => hardeningBlock(read(unitSrc(repo)))!;
  function assertProbesUseHardening(repo: DisplayRepo, r: RunResult): void {
    const runs = by(r.calls, "systemd-run");
    assert.ok(runs.length > 0, `no systemd-run probe\n${show(r)}`);
    for (const c of runs) {
      const props = sdrunProperties(c.args);
      // a failed probe must not stay behind as a failed transient unit
      if (c.args.includes("--wait"))
        assert.ok(c.args.includes("--collect"), `probe without --collect: ${c.args.join(" ")}`);
      for (const l of block(repo))
        assert.ok(props.includes(l), `probe lacks ${l}: ${c.args.join(" ")}`);
    }
  }

  it("fresh server: passes, uses the unit's whole hardening block, writes nothing", () => {
    const repo = buildDisplayRepo();
    const before = snapshot(repo.sysRoot);
    const r = repo.run(["check"]);
    assertOk(r);
    assertProbesUseHardening(repo, r);
    assert.deepEqual(snapshot(repo.sysRoot), before);
    assertNothingSecretPrinted(repo, r);
  });

  it("probes $HOME, /opt/pow-markets, /opt/pow-web, /opt/pow-inbox, /etc/credstore and a keys/ path", () => {
    const repo = buildDisplayRepo();
    const r = repo.run(["check"]);
    assertOk(r);
    const cmds = probeCmds(r);
    for (const [what, re] of [
      ["$HOME", new RegExp(repo.home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))],
      ["/opt/pow-markets", /\/opt\/pow-markets/],
      ["/opt/pow-web", /\/opt\/pow-web/],
      ["/opt/pow-inbox", /\/opt\/pow-inbox/],
      ["/etc/credstore", /\/etc\/credstore/],
      ["keys/", /\/keys(\/|\s|$|'|")/],
    ] as const)
      assert.ok(
        cmds.some((c) => re.test(c)),
        `no probe of ${what}\n${cmds.join("\n")}`,
      );
  });

  it("probes loopback services 127.0.0.1:2019 and :8788 and every private range, inside the sandbox", () => {
    const repo = buildDisplayRepo();
    const r = repo.run(["check"]);
    assertOk(r);
    const cmds = probeCmds(r).join("\n");
    assert.match(cmds, /127\.0\.0\.1(\/|:)2019\b/, "no probe of 127.0.0.1:2019");
    assert.match(cmds, /127\.0\.0\.1(\/|:)8788\b/, "no probe of 127.0.0.1:8788");
    for (const [range, re] of Object.entries(PRIVATE))
      assert.match(cmds, re, `no probe of the private range ${range}`);
  });

  it("outbound control: a public host connects outside the sandbox, and (allowed) inside", () => {
    const repo = buildDisplayRepo();
    const r = repo.run(["check"]);
    assertOk(r);
    assert.ok(r.outside.some(isPublic), `no outside connect to a public host\n${show(r)}`);
    const inside = probeCmds(r).filter((c) => {
      const m = /\/dev\/tcp\/([^/\s'"]+)\/(\d+)|https?:\/\/([^/:\s'"]+)/.exec(c);
      return m !== null && isPublic(m[1] ?? m[3] ?? "");
    });
    assert.ok(inside.length > 0, "no inside probe of a public host");
    assert.ok(
      !by(r.calls, "systemd-run").some((c) => sdrunCommand(c.args).join(" ").includes("192.0.2.")),
      "uses the unroutable 192.0.2.x",
    );
  });

  const failures: [string, Record<string, string>][] = [
    ["$HOME is visible", { STUB_SDRUN_HOME: "0" }],
    ["/opt/pow-markets is visible", { STUB_SDRUN_OPT_EXTRA: "pow-markets" }],
    ["/opt/pow-web is visible", { STUB_SDRUN_OPT_EXTRA: "pow-web" }],
    ["/opt/pow-inbox is visible", { STUB_SDRUN_OPT_EXTRA: "pow-inbox" }],
    ["/etc/credstore is readable", { STUB_SDRUN_CREDSTORE: "0" }],
    ["a keys/ path is visible", { STUB_SDRUN_KEYS: "0" }],
    ["127.0.0.1 is reachable (2019 / 8788 answer)", { STUB_SDRUN_LEAK: "127.0.0.0/8" }],
    [
      "127.0.0.1:2019 alone is reachable",
      { STUB_SDRUN_LEAK: "127.0.0.1/32", STUB_INBOX_LISTENING: "0" },
    ],
    ["10/8 is reachable", { STUB_SDRUN_LEAK: "10.0.0.0/8" }],
    ["172.16/12 is reachable", { STUB_SDRUN_LEAK: "172.16.0.0/12" }],
    ["192.168/16 is reachable", { STUB_SDRUN_LEAK: "192.168.0.0/16" }],
    ["100.64/10 is reachable", { STUB_SDRUN_LEAK: "100.64.0.0/10" }],
    ["a public host is not reachable inside", { STUB_SDRUN_PUBLIC: "fail" }],
    ["systemd-run itself fails", { STUB_SYSTEMD_RUN_EXIT: "1" }],
  ];
  for (const [label, env] of failures) {
    it(`refuses when ${label}`, () => {
      const repo = buildDisplayRepo();
      assertRefused(repo.run(["check"], env));
    });
  }

  it("refuses as inconclusive when the public host is not reachable outside the sandbox", () => {
    const repo = buildDisplayRepo();
    assertRefused(repo.run(["check"], { STUB_OUTSIDE_NET: "fail" }), /inconclusive/i);
  });

  describe("after install", () => {
    let repo: DisplayRepo;
    before(() => {
      repo = installed();
    });

    it("passes, as User=pow-display (not a DynamicUser), with the whole hardening block", () => {
      const r = repo.run(["check"]);
      assertOk(r);
      assertProbesUseHardening(repo, r);
      for (const c of by(r.calls, "systemd-run")) {
        const props = sdrunProperties(c.args);
        assert.ok(
          props.includes("User=pow-display"),
          `probe without User=pow-display: ${c.args.join(" ")}`,
        );
        assert.ok(!props.includes("DynamicUser=yes"), "probe as a DynamicUser");
      }
    });

    it("probes writing the feed dir and its state dir, reading the records copy and /opt/pow-display", () => {
      const r = repo.run(["check"]);
      assertOk(r);
      const cmds = probeCmds(r).join("\n");
      for (const p of [
        "/var/lib/pow-oracle-feed-display",
        "/var/lib/pow-display-recorder",
        "/var/lib/pow-display-records",
        "/opt/pow-display",
      ])
        assert.ok(cmds.includes(p), `no probe of ${p}\n${cmds}`);
    });

    for (const [label, env] of [
      ["the feed dir is not writable", { STUB_SDRUN_FEED_RO: "1" }],
      ["the state dir is not writable", { STUB_SDRUN_STATE_RO: "1" }],
      ["the records copy is not readable", { STUB_SDRUN_RECORDS_HIDDEN: "1" }],
      ["/opt/pow-inbox is visible next to pow-display", { STUB_SDRUN_OPT_EXTRA: "pow-inbox" }],
    ] as const) {
      it(`refuses when ${label}`, () => {
        assertRefused(repo.run(["check"], { ...env }));
      });
    }
  });
});

// ---------------------------------------------------------------- install

describe("install: a healthy first install", () => {
  let repo: DisplayRepo;
  let r: RunResult;
  let others: Record<string, Record<string, string>>;
  before(() => {
    repo = buildDisplayRepo();
    others = {
      markets: snapshot(repo.sys.optMarkets),
      web: snapshot(repo.sys.optWeb),
      inbox: snapshot(repo.sys.optInbox),
      units: snapshot(repo.sys.units),
      credstore: snapshot(repo.sys.credstore),
      checkersFeed: snapshot(repo.sys.checkersFeed),
    };
    r = repo.run(["install"]);
  });

  it("exits 0; pow-display-recorder is enabled and active", () => {
    assertOk(r);
    assert.equal(recorderState(repo), "active");
    assert.ok(recVerb(r.calls, ["enable"]), "not enabled");
  });

  it("creates the static user pow-display through sysusers.d (no login, no home)", () => {
    const confs = ls(repo.sys.sysusers).filter((f) => f.endsWith(".conf"));
    const lines = confs.flatMap((f) =>
      read(join(repo.sys.sysusers, f))
        .split("\n")
        .filter((l) => /^u!?\s+pow-display\s/.test(l))
        .map((l) => ({ f, l })),
    );
    assert.equal(
      lines.length,
      1,
      `want one 'u pow-display' line in /etc/sysusers.d/*.conf, got ${String(lines.length)}`,
    );
    const { f, l } = lines[0]!;
    assert.equal(mode(join(repo.sys.sysusers, f)), 0o644);
    // u name id "gecos" home shell: home and shell absent, "-" or a no-login value.
    const fields = l.match(/"[^"]*"|\S+/g) ?? [];
    const home = fields[4];
    const shell = fields[5];
    assert.ok(
      home === undefined || home === "-" || home === "/" || home === "/nonexistent",
      `home ${String(home)}`,
    );
    assert.ok(
      shell === undefined || shell === "-" || /nologin|\/bin\/false$/.test(shell),
      `shell ${String(shell)}`,
    );
    assert.ok(createdUsers(repo).has("pow-display"), "systemd-sysusers never created pow-display");
  });

  it("creates the feed dir pow-display:pow-display 0755 and the records dir root:root 0755", () => {
    assert.equal(mode(repo.sys.feed), 0o755, "feed dir mode");
    assert.equal(ownerOf(repo, repo.sys.feed), "pow-display:pow-display", "feed dir owner");
    assert.equal(mode(repo.sys.records), 0o755, "records dir mode");
    assert.equal(ownerOf(repo, repo.sys.records), "root:root", "records dir owner");
  });

  it("runs `npm run build` as the user in oracle/ and ships that build (not a stale dist)", () => {
    const builds = by(r.calls, "npm").filter((c) => c.args[0] === "run" && c.args[1] === "build");
    assert.ok(builds.length > 0, "npm run build never ran");
    assert.ok(
      builds.every((c) => c.cwd === join(repo.root, "oracle")),
      "built outside oracle/",
    );
    assert.ok(!by(r.calls, "sudo").some((c) => sudoIs(c, "npm")), "npm run as root");
    const main = read(join(repo.sys.opt, REL_MAIN));
    assert.ok(main.includes(BUILD_MARK) && main.includes(RELEASE_LINE("v1")), `shipped ${main}`);
  });

  it("the release holds the allowlist only, with every required file", () => {
    const files = walk(repo.sys.opt).filter((e) => e.kind !== "dir");
    const extra = files.filter((e) => !ALLOW.some((re) => re.test(e.rel))).map((e) => e.rel);
    assert.deepEqual(extra, [], "files outside the allowlist");
    const rels = new Set(files.map((e) => e.rel));
    for (const need of [
      "node/bin/node",
      REL_MAIN,
      "oracle/dist/oracle/src/display-recorder.js",
      "oracle/node_modules/yaml/package.json",
      "oracle/sources.yaml",
      "oracle/sources.lock.json",
      "oracle/display-parsers.yaml",
      "config/regions.yaml",
    ])
      assert.ok(rels.has(need), `release lacks ${need}`);
  });

  it("never ships keys/, .env, src/admin (also the compiled dist/oracle/src/admin), records, sources, tests, dev deps or symlinks", () => {
    const all = walk(repo.sys.opt);
    const rels = all.map((e) => e.rel);
    for (const bad of [
      /(^|\/)keys(\/|$)/,
      /(^|\/)\.env/,
      /(^|\/)src\/admin(\/|$)/,
      /(^|\/)admin-records(\/|$)/,
      /(^|\/)(markets|settlements|evidence)\//,
      /^oracle\/src(\/|$)/,
      /^services(\/|$)/,
      /^oracle\/(display\.yaml|package-lock\.json)$/,
      /^oracle\/test(\/|$)/,
      /^oracle\/node_modules\/(typescript|eslint|\.bin)(\/|$)/,
    ])
      assert.deepEqual(
        rels.filter((x) => bad.test(x)),
        [],
        `release holds ${String(bad)}`,
      );
    assert.deepEqual(
      all.filter((e) => e.kind === "link").map((e) => e.rel),
      [],
      "symlinks",
    );
    for (const e of all.filter((x) => x.kind === "file")) {
      const t = read(e.abs);
      assert.ok(
        !t.includes(DOTENV_MARKER) && !t.includes(FAKE_API_KEY),
        `${e.rel} carries .env content`,
      );
      assert.doesNotMatch(
        t,
        /\[\s*(?:\d{1,3}\s*,\s*){63}\d{1,3}\s*\]/,
        `${e.rel} holds a key array`,
      );
    }
  });

  it("no /opt/pow-display.new left; the unit is installed with paths rewritten to /opt/pow-display", () => {
    assert.ok(!existsSync(repo.sys.optNew));
    const installed = read(repo.sys.unit);
    assert.doesNotMatch(installed, /\/opt\/pow-markets/);
    assert.ok(!installed.includes(repo.sysRoot), "unit names the test prefix");
    assert.deepEqual(
      meaningful(installed),
      meaningful(read(unitSrc(repo)).replaceAll("/opt/pow-markets", "/opt/pow-display")),
    );
    const lines = meaningful(installed);
    for (const want of [
      "User=pow-display",
      "ExecStart=/opt/pow-display/node/bin/node /opt/pow-display/oracle/dist/oracle/src/display-recorder-main.js",
      "Environment=RECORDER_RECORDS_DIR=/var/lib/pow-display-records",
      "Environment=RECORDER_FEED_DIR=/var/lib/pow-oracle-feed-display",
      "Environment=RECORDER_SOURCES=/opt/pow-display/oracle/sources.yaml",
      "Environment=RECORDER_SOURCES_LOCK=/opt/pow-display/oracle/sources.lock.json",
      "Environment=RECORDER_DISPLAY_PARSERS=/opt/pow-display/oracle/display-parsers.yaml",
    ])
      assert.ok(lines.includes(want), `unit lacks: ${want}`);
    assert.ok(!lines.some((l) => /^LoadCredential/.test(l)), "the recorder gets a credential");
    assert.deepEqual(hardeningBlock(installed), hardeningBlock(read(unitSrc(repo))));
  });

  it("never touches /opt/pow-markets, /opt/pow-web, /opt/pow-inbox, other units, the credstore or the checkers' feed", () => {
    assert.deepEqual(snapshot(repo.sys.optMarkets), others.markets);
    assert.deepEqual(snapshot(repo.sys.optWeb), others.web);
    assert.deepEqual(snapshot(repo.sys.optInbox), others.inbox);
    const units = Object.fromEntries(
      Object.entries(snapshot(repo.sys.units)).filter(([k]) => k !== UNIT_NAME),
    );
    assert.deepEqual(units, others.units);
    assert.deepEqual(snapshot(repo.sys.credstore), others.credstore);
    assert.deepEqual(snapshot(repo.sys.checkersFeed), others.checkersFeed);
    assertOtherOptUntouchedInArgv(r.calls);
    assertOnlyRecorderUnitTouched(r.calls);
  });

  it("G7: root never opens a path under keys/; nothing secret printed", () => {
    assertRootNeverOpensKeys(repo, r.calls);
    assertNothingSecretPrinted(repo, r);
  });

  it("runs sync-records first: the records copy is written before the release and before the restart", () => {
    assert.deepEqual(ls(repo.sys.recordsMarkets), [...GOOD_RECORDS].sort());
    const firstRecord = r.calls.findIndex(
      (c) =>
        c.cmd === "sudo" && sudoTarget(c).some((a) => a.startsWith(repo.sys.recordsMarkets + "/")),
    );
    const firstRelease = r.calls.findIndex(
      (c) => c.cmd === "sudo" && sudoTarget(c).some((a) => a.startsWith(repo.sys.optNew)),
    );
    const restart = r.calls.findIndex(
      (c) =>
        c.cmd === "systemctl" &&
        ["restart", "start"].includes(c.args.filter((a) => !a.startsWith("-"))[0] ?? "") &&
        c.args.some((a) => /^pow-display-recorder/.test(a)),
    );
    assert.ok(firstRecord >= 0, "no records copied");
    assert.ok(firstRelease >= 0 && restart >= 0);
    assert.ok(firstRecord < firstRelease, "records synced after the release was staged");
    assert.ok(firstRecord < restart, "records synced after the restart");
  });

  it("probes the new release in a sandbox with the whole hardening block", () => {
    const blk = hardeningBlock(read(unitSrc(repo)))!;
    const runs = by(r.calls, "systemd-run");
    assert.ok(runs.length > 0, "no sandbox probe");
    for (const c of runs) {
      const props = sdrunProperties(c.args);
      for (const l of blk) assert.ok(props.includes(l), `probe lacks ${l}`);
    }
  });

  it("health: index.json was written in the feed dir", () => {
    assert.ok(existsSync(join(repo.sys.feed, "index.json")));
  });
});

describe("install: what never ships", () => {
  const KEY = JSON.stringify(Array.from({ length: 64 }, (_, i) => (i * 7 + 3) % 256));
  // Outside the import closure of display-recorder-main.js these are simply never shipped (refusing is fine too).
  for (const [label, env, rel] of [
    [
      "a .env in the build output",
      { STUB_NPM_BUILD_PLANT: "dist/oracle/src/.env", STUB_NPM_BUILD_PLANT_TEXT: "X=1" },
      "oracle/dist/oracle/src/.env",
    ],
    [
      "a keys/ file in the build output",
      { STUB_NPM_BUILD_PLANT: "dist/keys/relay.json", STUB_NPM_BUILD_PLANT_TEXT: KEY },
      "oracle/dist/keys/relay.json",
    ],
    [
      "an unreachable key array file in the build output",
      { STUB_NPM_BUILD_PLANT: "dist/oracle/src/k.json", STUB_NPM_BUILD_PLANT_TEXT: KEY },
      "oracle/dist/oracle/src/k.json",
    ],
    [
      "admin records in the build output",
      {
        STUB_NPM_BUILD_PLANT: "dist/admin-records/devnet/markets/0.json",
        STUB_NPM_BUILD_PLANT_TEXT: marketRecord(0),
      },
      "oracle/dist/admin-records/devnet/markets/0.json",
    ],
  ] as const) {
    it(`${label}: refused, or left out of the release`, () => {
      const repo = buildDisplayRepo();
      const r = repo.run(["install"], { ...env });
      if (r.status === 0) {
        assert.ok(!existsSync(join(repo.sys.opt, rel)), `${rel} shipped`);
      } else {
        assertRefused(r);
        assertNothingInstalled(repo);
      }
    });
  }

  it("a key array inside a module the recorder imports (tz.js) is refused, nothing installed", () => {
    const repo = buildDisplayRepo();
    const r = repo.run(["install"], {
      STUB_NPM_BUILD_PLANT: "dist/oracle/src/tz.js",
      STUB_NPM_BUILD_PLANT_TEXT: `export const K = ${KEY};`,
    });
    assertRefused(r);
    assertNothingInstalled(repo);
  });

  it("npm run build fails: refused, nothing installed", () => {
    const repo = buildDisplayRepo();
    assertRefused(repo.run(["install"], { STUB_NPM_BUILD_EXIT: "1" }));
    assertNothingInstalled(repo);
  });

  it("a key array in oracle/display-parsers.yaml is refused", () => {
    const repo = buildDisplayRepo();
    repo.write("oracle/display-parsers.yaml", `version: 1\nparsers: {}\n# ${KEY}\n`);
    assertRefused(repo.run(["install"]));
    assertNothingInstalled(repo);
  });

  it("install never changes /etc/credstore (the recorder has no credentials)", () => {
    const repo = buildDisplayRepo();
    const before = snapshot(repo.sys.credstore);
    const r = repo.run(["install"]);
    assertOk(r);
    assert.deepEqual(snapshot(repo.sys.credstore), before);
  });
});

describe("install: health and rollback", () => {
  for (const [label, env] of [
    ["the recorder never writes index.json", { STUB_RECORDER_INDEX_AFTER_S: "never" }],
    ["index.json only after 330 s (> 5 min)", { STUB_RECORDER_INDEX_AFTER_S: "330" }],
    ["the unit does not become active", { STUB_RECORDER_ACTIVE: "0" }],
  ] as const) {
    it(`first install, ${label}: rolled back, nothing left installed or running`, () => {
      const repo = buildDisplayRepo();
      const r = repo.run(["install"], { ...env });
      assertRefused(r);
      assertNothingInstalled(repo);
      assertOnlyRecorderUnitTouched(r.calls);
    });
  }

  for (const s of ["90", "280"]) {
    it(`index.json after ${s} s (within 5 min) is healthy`, () => {
      const repo = buildDisplayRepo();
      assertOk(repo.run(["install"], { STUB_RECORDER_INDEX_AFTER_S: s }));
      assert.equal(recorderState(repo), "active");
    });
  }

  it("upgrade: an old index.json does not count; the new release never writes one -> old release back and running", () => {
    const repo = installed();
    assert.ok(existsSync(join(repo.sys.feed, "index.json")), "precondition: an index.json from v1");
    const unitBefore = read(repo.sys.unit);
    const env = bumpRelease(repo);
    const r = repo.run(["install"], { ...env, STUB_RECORDER_INDEX_AFTER_S: "never" });
    assertRefused(r);
    assert.ok(
      read(join(repo.sys.opt, REL_MAIN)).includes(RELEASE_LINE("v1")),
      "old release not restored",
    );
    assert.ok(!existsSync(repo.sys.optNew));
    assert.equal(read(repo.sys.unit), unitBefore);
    assert.equal(recorderState(repo), "active", "old release not running again");
  });

  it("upgrade, new release healthy: /opt/pow-display holds it", () => {
    const repo = installed();
    bumpRelease(repo);
    assertOk(repo.run(["install"]));
    assert.ok(read(join(repo.sys.opt, REL_MAIN)).includes(RELEASE_LINE("v2")));
  });
});

// ---------------------------------------------------------------- sync-records

describe("sync-records", () => {
  let repo: DisplayRepo;
  let r: RunResult;
  before(() => {
    repo = installed();
    // New and changed records after the install.
    writeFileSync(join(repo.adminRecords, "markets/4.json"), marketRecord(4));
    writeFileSync(
      join(repo.adminRecords, "markets/0.json"),
      marketRecord(0).replace('"seeded"', '"created"'),
    );
    r = repo.run(["sync-records"]);
  });

  it("copies exactly the ^[0-9]+\\.json$ files that parse, byte for byte, root 0644", () => {
    assertOk(r);
    const want = [...GOOD_RECORDS, "4.json"].sort();
    assert.deepEqual(ls(repo.sys.recordsMarkets), want);
    for (const n of want) {
      const p = join(repo.sys.recordsMarkets, n);
      assert.equal(read(p), read(join(repo.adminRecords, "markets", n)), n);
      assert.equal(mode(p), 0o644, `${n} mode`);
      assert.equal(ownerOf(repo, p), "root:root", `${n} owner`);
    }
  });

  it("reports every skipped entry by name", () => {
    for (const n of BAD_RECORDS)
      assert.ok(r.output.includes(n), `skipped ${n} not reported\n${r.output}`);
  });

  it("copies records only (markets/ and settlements/): no evidence, nothing else under the records dir", () => {
    const rels = walk(repo.sys.records)
      .filter((e) => e.kind !== "dir")
      .map((e) => e.rel);
    assert.deepEqual(
      rels.filter((x) => !/^(markets|settlements)\/[0-9]+\.json$/.test(x)),
      [],
    );
  });

  it("never follows a symlink into keys/ and root never opens a keys path", () => {
    assert.ok(!existsSync(join(repo.sys.recordsMarkets, "9.json")));
    const key = read(join(repo.root, "keys/relay.json"));
    for (const n of ls(repo.sys.recordsMarkets))
      assert.ok(
        !read(join(repo.sys.recordsMarkets, n)).includes(key.slice(1, 40)),
        `${n} holds key bytes`,
      );
    assertRootNeverOpensKeys(repo, r.calls);
    assertNothingSecretPrinted(repo, r);
  });

  it("atomic per file: each record lands by a rename from the same directory", () => {
    for (const n of [...GOOD_RECORDS, "4.json"]) {
      const dest = join(repo.sys.recordsMarkets, n);
      const mv = by(r.calls, "sudo").find((c) => {
        if (!sudoIs(c, "mv")) return false;
        const t = sudoTarget(c).filter((a) => !a.startsWith("-"));
        const last = t[t.length - 1] ?? "";
        const src = t[t.length - 2] ?? "";
        return (
          (last === dest || (last === repo.sys.recordsMarkets && basename(src) === n)) &&
          dirname(src) === repo.sys.recordsMarkets
        );
      });
      assert.ok(mv, `${n} not renamed into place from ${repo.sys.recordsMarkets}\n${show(r)}`);
    }
  });

  it("leaves the release, the unit and the feed alone", () => {
    assertOnlyRecorderUnitTouched(r.calls);
    assert.ok(
      !r.calls.some(
        (c) => c.cmd === "sudo" && sudoTarget(c).some((a) => a.startsWith(repo.sys.opt)),
      ),
    );
  });
});

// ---------------------------------------------------------------- verify

describe("verify --market 0", () => {
  function prepared(o: Parameters<typeof writeFeed>[1] = {}): DisplayRepo {
    const repo = buildDisplayRepo();
    withRecordsCopy(repo, [0, 5]);
    writeFeed(repo, o);
    return repo;
  }

  it("prints the reported snow so far, the latest reading and its page stamp; touches nothing", () => {
    const repo = prepared();
    const before = snapshot(repo.sysRoot);
    const r = repo.run(["verify", "--market", "0"]);
    assertOk(r);
    assert.ok(
      r.stdout.includes(String(FEED_TOTAL_MM)),
      `no total_mm_reported ${String(FEED_TOTAL_MM)}\n${r.stdout}`,
    );
    assert.ok(
      r.stdout.includes(String(FEED_LATEST.mm)) || r.stdout.includes(FEED_LATEST.value_text),
      `no latest reading\n${r.stdout}`,
    );
    assert.ok(r.stdout.includes(FEED_LATEST.stamp_as_printed), `no page stamp\n${r.stdout}`);
    assert.doesNotMatch(r.stdout, /no reading yet/i);
    assert.deepEqual(snapshot(repo.sysRoot), before);
    for (const cmd of ["curl", "systemd-run", "npm"])
      assert.deepEqual(by(r.calls, cmd), [], `${cmd} ran`);
    assertOnlyRecorderUnitTouched(r.calls);
    assert.ok(!recVerb(r.calls, [...MUTATING]));
  });

  it("no reading yet: prints it with the reason (last_error_kind) and the last checked time", () => {
    const repo = prepared({ latest: null, lastErrorKind: "bot_wall" });
    const r = repo.run(["verify", "--market", "0"]);
    assertOk(r);
    assert.match(r.stdout, /no reading yet/i);
    assert.ok(r.stdout.includes("bot_wall"), "reason missing");
    assert.ok(r.stdout.includes(LAST_CHECKED), "last checked time missing");
  });

  it("19 minutes old is fresh enough", () => {
    assertOk(prepared({ indexAgeMin: 19, sourceAgeMin: 19 }).run(["verify", "--market", "0"]));
  });

  const fails: [string, (repo: DisplayRepo) => void, string[]?][] = [
    [
      "index.json is missing",
      (repo) => {
        rmSync(join(repo.sys.feed, "index.json"));
      },
    ],
    [
      "index.json is malformed",
      (repo) => {
        writeFileSync(join(repo.sys.feed, "index.json"), '{"v":1,');
      },
    ],
    [
      "the source file is missing",
      (repo) => {
        rmSync(join(repo.sys.feed, "12.json"));
      },
    ],
    [
      "the source file is malformed",
      (repo) => {
        writeFileSync(join(repo.sys.feed, "12.json"), "not json");
      },
    ],
    [
      "index.json is stale (21 min)",
      (repo) => {
        writeFeed(repo, { indexAgeMin: 21 });
      },
    ],
    [
      "the source file is stale (21 min)",
      (repo) => {
        writeFeed(repo, { sourceAgeMin: 21 });
      },
    ],
    [
      "the market is absent from the feed (record exists)",
      () => undefined,
      ["verify", "--market", "5"],
    ],
    ["the market is unknown", () => undefined, ["verify", "--market", "42"]],
  ];
  for (const [label, mutate, args] of fails) {
    it(`fails when ${label}`, () => {
      const repo = prepared();
      mutate(repo);
      const r = repo.run(args ?? ["verify", "--market", "0"]);
      assertRefused(r);
    });
  }

  it("fails when the feed directory does not exist at all", () => {
    const repo = buildDisplayRepo();
    withRecordsCopy(repo);
    assertRefused(repo.run(["verify", "--market", "0"]));
  });
});

// ---------------------------------------------------------------- status and stop

describe("status and stop", () => {
  let repo: DisplayRepo;
  before(() => {
    repo = installed();
  });

  it("status: unit state, recent log lines and the feed age; changes nothing", () => {
    const before = snapshot(repo.sysRoot);
    const r = repo.run(["status"]);
    assertOk(r);
    assert.match(r.output, /pow-display-recorder/);
    assert.ok(
      by(r.calls, "journalctl").some((c) =>
        c.args.some((a) => /^pow-display-recorder(\.service)?$/.test(a)),
      ),
      "no journalctl -u pow-display-recorder",
    );
    assert.match(r.output, /index\.json|feed/i, "no feed age");
    assert.ok(!recVerb(r.calls, [...MUTATING]));
    assert.deepEqual(snapshot(repo.sysRoot), before);
    assertNothingSecretPrinted(repo, r);
  });

  it("stop: stops pow-display-recorder only; release, unit, records and feed stay", () => {
    const before = snapshot(repo.sysRoot);
    const r = repo.run(["stop"]);
    assertOk(r);
    assert.ok(recVerb(r.calls, ["stop"]));
    assert.equal(recorderState(repo), "inactive");
    assertOnlyRecorderUnitTouched(r.calls);
    assert.deepEqual(snapshot(repo.sysRoot), before);
  });
});
