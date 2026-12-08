// Slow suite: not in the pre-commit unit run; `npm run test:slow` (the hook runs it when installer files change).
// scripts/devnet-oracle-system.sh (docs/oracle.md §19.5, guardrails, §19.7b 15/17/18): the file, its arguments and
// `check` (the per-instance sandbox probes, the key holders' no-network probes, the socket group gates, NTP). Run in a
// fake repo and fake system root (../../helpers/oracle-install.ts, ../../fixtures/install/oracle-stubs/).
// No sudo, no systemd, no network, no real .env or keys.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  hardeningBlock,
  sdrunCommand,
  sdrunProperties,
} from "../../../services/common/test/helpers/fake-repo.ts";
import {
  INSTANCES,
  SCRIPT,
  SOURCE_ROOT,
  buildOracleRepo,
  snapshot,
  type OracleRepo,
  type RunResult,
  type StubCall,
  disposeRepos,
} from "../helpers/oracle-install.ts";
import {
  assertOk,
  assertRefused,
  by,
  keeperInstallerCalls,
  keysTouched,
  read,
  run,
  show,
  withCredentials,
} from "../helpers/oracle-install-asserts.ts";

const UNITS = "services/systemd/system";
/** The isolation block of a unit: after the first "# --- hardening" or "# --- isolation" line, up to [Install]. */
function block(text: string): string[] {
  const lines = text.split("\n").map((l) => l.trim());
  const start = lines.findIndex((l) => /^# --- (hardening|isolation)/.test(l));
  assert.ok(start >= 0, "unit has no '# --- hardening' / '# --- isolation' block");
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (l === "[Install]") break;
    if (l === "" || l.startsWith("#") || l.startsWith(";")) continue;
    out.push(l);
  }
  return out;
}
const signerBlock = (repo: OracleRepo) =>
  block(read(join(repo.root, UNITS, "pow-oracle-signer@.service")));
const keyBlock = (repo: OracleRepo) =>
  block(read(join(repo.root, UNITS, "pow-oracle-key@.service")));
const keeperBlock = (repo: OracleRepo) =>
  hardeningBlock(read(join(repo.root, UNITS, "pow-keeper.service"))) ?? [];
const hasAll = (props: string[], want: string[]) => want.every((l) => props.includes(l));
const text = (c: StubCall) =>
  `${sdrunProperties(c.args).join(" ")} ${sdrunCommand(c.args).join(" ")}`;
const probes = (r: RunResult) => by(r.calls, "systemd-run");
const checkerProbes = (repo: OracleRepo, r: RunResult) =>
  probes(r).filter((c) => hasAll(sdrunProperties(c.args), signerBlock(repo)));
const keyProbes = (repo: OracleRepo, r: RunResult) =>
  probes(r).filter((c) => hasAll(sdrunProperties(c.args), keyBlock(repo)));
/** /etc as `check` may leave it: build ruling (§19.5) — sysusers.d/pow-oracle.conf is written before the socket-gate
 * probes (they need the groups); nothing else in /etc is touched before the probes pass. */
const etcSnap = (repo: OracleRepo) => {
  const s = snapshot(repo.S("/etc"));
  delete s["sysusers.d/pow-oracle.conf"];
  delete s["sysusers.d"];
  return s;
};

// ---------------------------------------------------------------- the file

// Fake roots live on disk (oracle/test/helpers/tmp.ts); remove them when this file is done.
after(disposeRepos);

describe("devnet-oracle-system.sh: the file", () => {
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
    ["creds", "--bogus"],
    ["creds", "--oracle-keys", "--confirm", "extra"],
    ["switch-keeper"],
    ["switch-keeper", "--to"],
    ["switch-keeper", "--to", "bogus", "--confirm"],
    ["switch-keeper", "--to", "signers", "--to", "none", "--confirm"],
    ["verify", "--market"],
    ["verify", "--market", "abc"],
    ["verify", "--market", "-1"],
    ["verify", "--market", "0x1"],
    ["verify", "extra"],
    ["status", "--all"],
    ["stop", "pow-keeper"],
    ["reset-keyd", "--confirm", "extra"],
    ["retire-hand-keys", "--confirm", "extra"],
  ]) {
    it(`refuses ${JSON.stringify(args)} and touches nothing`, () => {
      const repo = buildOracleRepo();
      const sysBefore = snapshot(repo.sysRoot);
      const keysBefore = snapshot(join(repo.root, "keys"));
      const r = run(repo, args);
      assertRefused(r);
      assert.deepEqual(snapshot(repo.sysRoot), sysBefore);
      assert.deepEqual(snapshot(join(repo.root, "keys")), keysBefore);
      for (const cmd of [
        "sudo",
        "systemctl",
        "systemd-run",
        "npm",
        "shred",
        "devnet-services-system.sh",
      ])
        assert.deepEqual(by(r.calls, cmd), [], `${cmd} ran on a usage error`);
      assert.deepEqual(r.chainCalls, [], "chain read on a usage error");
    });
  }

  for (const [label, env] of [
    ["POW_SYS_ROOT without POW_TEST_ALLOW_SYS_ROOT=1", { POW_TEST_ALLOW_SYS_ROOT: undefined }],
    ["a relative POW_SYS_ROOT", { POW_SYS_ROOT: "sys-relative" }],
    ["POW_SYS_ROOT=/", { POW_SYS_ROOT: "/" }],
  ] as const) {
    it(`${label} is refused before anything runs`, () => {
      const repo = buildOracleRepo();
      const r = repo.run(["status"], { ...env });
      assertRefused(r, /POW_SYS_ROOT|POW_TEST_ALLOW_SYS_ROOT/);
      for (const cmd of ["sudo", "systemctl", "journalctl", "systemd-run"])
        assert.deepEqual(by(r.calls, cmd), [], `${cmd} ran`);
    });
  }
});

// ---------------------------------------------------------------- check

describe("check: a fresh server", () => {
  let repo: OracleRepo;
  let r: RunResult;
  let etcBefore: Record<string, string>;
  let optBefore: Record<string, string>;
  before(() => {
    repo = buildOracleRepo();
    etcBefore = etcSnap(repo);
    optBefore = snapshot(repo.S("/opt"));
    r = run(repo, ["check"], {}, { trace: true });
  });

  it("passes; /etc (but sysusers.d/pow-oracle.conf) and /opt are untouched; no unit is started; keys/oracle-* never touched (guardrail)", () => {
    assertOk(r);
    assert.deepEqual(etcSnap(repo), etcBefore, "check changed a file under /etc");
    assert.deepEqual(snapshot(repo.S("/opt")), optBefore, "check changed /opt");
    // Throwaway probe units (pow-oracle-probe-*) may be started and stopped; nothing else may.
    for (const c of by(r.calls, "systemctl")) {
      const w = c.args.filter((a) => !a.startsWith("-"));
      if (
        !["start", "restart", "enable", "stop", "disable", "reenable", "kill"].includes(w[0] ?? "")
      )
        continue;
      for (const u of w.slice(1))
        assert.match(u, /^pow-oracle-probe[-.@]/, `check ran systemctl ${c.args.join(" ")}`);
    }
    assert.deepEqual(keysTouched(r), [], "check touched keys/oracle-*");
    assert.deepEqual(keeperInstallerCalls(r), [], "check ran the keeper installer");
  });

  it("checker probes: DynamicUser=yes plus the checker unit's WHOLE hardening block", () => {
    const cp = checkerProbes(repo, r);
    assert.ok(cp.length >= 3, `fewer than 3 checker probes\n${show(r)}`);
    for (const c of cp)
      assert.ok(sdrunProperties(c.args).includes("DynamicUser=yes"), c.args.join(" "));
  });

  it("checker probes try every other secret: the other instances' tokens, keeper-key, $HOME, other releases", () => {
    const all = checkerProbes(repo, r).map(text).join("\n");
    for (const i of INSTANCES)
      assert.match(all, new RegExp(`oracle-ipc-token-${i}`), `no probe of token ${i}`);
    assert.match(
      all,
      /oracle-signer-[abc]-key/,
      "no checker probe of an oracle-signer-*-key (it must read none)",
    );
    assert.match(all, /keeper-key/, "no probe of keeper-key");
    assert.ok(all.includes(repo.home), "no probe of $HOME");
    for (const o of ["/opt/pow-markets", "/opt/pow-inbox", "/opt/pow-display"])
      assert.ok(all.includes(o), `no probe of ${o}`);
  });

  it("round 2: each checker probe can read its OWN IPC token (positive control through a probe credential)", () => {
    for (const i of INSTANCES) {
      const own = checkerProbes(repo, r).filter((c) => {
        const t = text(c);
        return (
          new RegExp(`(Load|Set)Credential=oracle-ipc-token-${i}\\b`).test(t) &&
          new RegExp(`CREDENTIALS_DIRECTORY\\}?/oracle-ipc-token-${i}\\b`).test(t)
        );
      });
      assert.ok(
        own.length > 0,
        `checker ${i}: no probe that loads and reads its own token\n${show(r)}`,
      );
    }
  });

  it("round 2: no /opt/pow-oracle yet, so the release-read probe is skipped with a printed note", () => {
    assert.match(r.output, /\/opt\/pow-oracle/, "no note about the skipped release-read probe");
    assert.match(r.output, /skip/i, "the note does not say the probe is skipped");
  });

  it("every sandbox probe carries --collect (a failed probe leaves no failed transient unit behind)", () => {
    const waited = probes(r).filter((c) => c.args.includes("--wait"));
    assert.ok(
      waited.length > 0,
      `no waited probe
${show(r)}`,
    );
    for (const c of waited)
      assert.ok(c.args.includes("--collect"), `probe without --collect: ${c.args.join(" ")}`);
  });

  it("checker probes: loopback 2019 and 8787-8790, [::1], every private range unreachable; resolver stub answers", () => {
    const all = checkerProbes(repo, r).map(text).join("\n");
    for (const p of ["2019", "8787", "8788", "8789", "8790"])
      assert.match(all, new RegExp(`127\\.0\\.0\\.1(/|:)${p}\\b`), `no loopback probe of :${p}`);
    assert.match(all, /::1/, "no probe of [::1]");
    for (const [range, re] of Object.entries({
      "10/8": /\b10\.\d+\.\d+\.\d+\b/,
      "172.16/12": /\b172\.(1[6-9]|2\d|3[01])\.\d+\.\d+\b/,
      "192.168/16": /\b192\.168\.\d+\.\d+\b/,
      "100.64/10": /\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+\b/,
    }))
      assert.match(all, re, `no probe of the private range ${range}`);
    assert.match(all, /127\.0\.0\.5[34]/, "no probe of the resolver stub");
  });

  it("outbound HTTPS: the positive control outside the sandbox runs first, then inside", () => {
    const isPublic = (h: string) =>
      !/^(127\.|localhost|::1|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.|192\.0\.2\.)/.test(h);
    assert.ok(r.outside.some(isPublic), `no outside connect to a public host\n${show(r)}`);
    const firstOutside = r.calls.findIndex(
      (c) =>
        (c.cmd === "curl" || c.cmd === "timeout" || c.cmd === "bash") &&
        /https?:\/\/|\/dev\/tcp\//.test(c.args.join(" ")),
    );
    const firstInsideNet = r.calls.findIndex(
      (c) =>
        c.cmd === "systemd-run" &&
        /https?:\/\/(?!127|\[)|\/dev\/tcp\/(?!127|10\.|192|172|100|::1)/.test(
          sdrunCommand(c.args).join(" "),
        ),
    );
    assert.ok(firstOutside >= 0 && firstInsideNet >= 0, show(r));
    assert.ok(firstOutside < firstInsideNet, "the outside positive control did not come first");
  });

  it("key-holder probes, one per instance: the key unit's whole block (PrivateNetwork, AF_UNIX only) and a public connect", () => {
    const kp = keyProbes(repo, r);
    for (const l of ["PrivateNetwork=yes", "IPAddressDeny=any", "RestrictAddressFamilies=AF_UNIX"])
      assert.ok(keyBlock(repo).includes(l), `the key unit itself lacks ${l}`);
    assert.ok(kp.length >= 3, `fewer than 3 key-holder probes\n${show(r)}`);
    const nets = kp.filter((c) => /https?:\/\/|\/dev\/tcp\//.test(sdrunCommand(c.args).join(" ")));
    assert.ok(nets.length >= 3, "no 'no network at all' probe for each key holder");
  });

  it("key-holder probes read only their own key credential (each instance tries another's)", () => {
    const all = keyProbes(repo, r).map(text).join("\n");
    for (const i of INSTANCES)
      assert.match(
        all,
        new RegExp(`oracle-signer-${i}-key`),
        `no key-holder probe names oracle-signer-${i}-key`,
      );
  });

  it("socket gates: the keeper's block + pow-oracle-ipc, a plain DynamicUser, and each key group against each key socket", () => {
    // A gate probe connects to a socket path; its socket's group is that of the throwaway socket unit
    // (--socket-property=SocketGroup=) or of the installed naming. Grouped by that socket group:
    const sockGroup = new Map<string, string>();
    for (const c of probes(r)) {
      const sp: string[] = [];
      for (let n = 0; n < c.args.length; n++) {
        const a = c.args[n]!;
        if (a === "--socket-property") sp.push(c.args[++n] ?? "");
        else if (a.startsWith("--socket-property=")) sp.push(a.slice("--socket-property=".length));
      }
      const ls = sp.find((x) => x.startsWith("ListenStream="))?.slice(13);
      const g = sp.find((x) => x.startsWith("SocketGroup="))?.slice(12);
      if (ls && g) sockGroup.set(ls, g);
    }
    const groupOf = (path: string) =>
      sockGroup.get(path) ??
      (/^\/run\/pow-oracle\/signer-[abc]\.sock$/.test(path)
        ? "pow-oracle-ipc"
        : /^\/run\/pow-oracle-key-([abc])\/key\.sock$/.exec(path)?.[1] !== undefined
          ? `pow-oracle-key-${/^\/run\/pow-oracle-key-([abc])/.exec(path)![1]!}`
          : "");
    const gates = probes(r)
      .filter((c) => !c.args.some((a) => a.startsWith("--socket-property")))
      .map((c) => {
        const m = /(\/run\/[A-Za-z0-9._@/-]+\.sock)/.exec(sdrunCommand(c.args).join(" "));
        const props = sdrunProperties(c.args);
        return m
          ? {
              group: groupOf(m[1]!),
              sup: props.filter((p) => p.startsWith("SupplementaryGroups=")).join(","),
              props,
            }
          : null;
      })
      .filter((x) => x !== null);
    const ipc = gates.filter((g) => g.group === "pow-oracle-ipc");
    assert.ok(
      ipc.some(
        (g) => g.sup === "SupplementaryGroups=pow-oracle-ipc" && hasAll(g.props, keeperBlock(repo)),
      ),
      `no pow-oracle-ipc socket probe with the keeper's hardening block and SupplementaryGroups=pow-oracle-ipc\n${show(r)}`,
    );
    assert.ok(
      ipc.some((g) => g.sup === ""),
      "no pow-oracle-ipc socket probe as a plain DynamicUser",
    );
    for (const i of INSTANCES) {
      const k = gates.filter((g) => g.group === `pow-oracle-key-${i}`).map((g) => g.sup);
      assert.ok(
        k.includes(`SupplementaryGroups=pow-oracle-key-${i}`),
        `key socket ${i}: no probe with its own group`,
      );
      assert.ok(
        k.some((g) =>
          INSTANCES.some((j) => j !== i && g === `SupplementaryGroups=pow-oracle-key-${j}`),
        ),
        `key socket ${i}: no probe with another index's group`,
      );
      assert.ok(
        k.includes("SupplementaryGroups=pow-oracle-ipc"),
        `key socket ${i}: no probe with the keeper's group`,
      );
      assert.ok(k.includes(""), `key socket ${i}: no probe without any group`);
    }
  });

  it("host clock: asks timedatectl for NTPSynchronized", () => {
    assert.ok(
      by(r.calls, "timedatectl").some((c) => c.args.join(" ").includes("NTPSynchronized")) ||
        by(r.calls, "sudo").some((c) => c.args.join(" ").includes("NTPSynchronized")),
      "NTPSynchronized not checked",
    );
  });
});

describe("check: every failing probe refuses (exit 1) and leaves /etc untouched", () => {
  const failures: [string, Record<string, string>][] = [
    ["$HOME is visible", { STUB_SDRUN_HOME: "0" }],
    ["/opt/pow-markets is visible", { STUB_SDRUN_OPT_EXTRA: "pow-markets" }],
    ["/opt/pow-inbox is visible", { STUB_SDRUN_OPT_EXTRA: "pow-inbox" }],
    ["/opt/pow-display is visible", { STUB_SDRUN_OPT_EXTRA: "pow-display" }],
    ["the credstore is readable (keeper-key)", { STUB_SDRUN_CREDSTORE: "0" }],
    ["another unit's credential is readable", { STUB_SDRUN_CRED_LEAK: "1" }],
    ["127.0.0.0/8 is reachable", { STUB_SDRUN_LEAK: "127.0.0.0/8" }],
    ["127.0.0.1:2019 answers", { STUB_SDRUN_LEAK_PORTS: "2019" }],
    ["127.0.0.1:8787 answers", { STUB_SDRUN_LEAK_PORTS: "8787" }],
    ["127.0.0.1:8789 answers", { STUB_SDRUN_LEAK_PORTS: "8789" }],
    ["127.0.0.1:8790 answers", { STUB_SDRUN_LEAK_PORTS: "8790" }],
    ["[::1] is reachable", { STUB_SDRUN_LEAK: "::1" }],
    ["10/8 is reachable", { STUB_SDRUN_LEAK: "10.0.0.0/8" }],
    ["172.16/12 is reachable", { STUB_SDRUN_LEAK: "172.16.0.0/12" }],
    ["192.168/16 is reachable", { STUB_SDRUN_LEAK: "192.168.0.0/16" }],
    ["100.64/10 is reachable", { STUB_SDRUN_LEAK: "100.64.0.0/10" }],
    ["a public host is not reachable from the checker", { STUB_SDRUN_PUBLIC: "fail" }],
    ["a key holder reaches a public host", { STUB_SDRUN_KEYD_NET: "leak" }],
    ["a probe with no group connects", { STUB_SDRUN_GATE_LEAK: "none" }],
    ["a plain DynamicUser reaches the checker socket", { STUB_SDRUN_GATE_LEAK: "ipc-none" }],
    ["another index's key group opens a key socket", { STUB_SDRUN_GATE_LEAK: "cross" }],
    ["the keeper's group opens a key socket", { STUB_SDRUN_GATE_LEAK: "keeper" }],
    ["the right group is refused", { STUB_SDRUN_GATE_BLOCK: "own" }],
    ["the group does not work under PrivateUsers=yes", { STUB_SDRUN_GROUP_PRIVUSERS: "fail" }],
    ["the clock is not NTP-synchronised", { STUB_NTP: "no" }],
    ["systemd-run itself fails", { STUB_SYSTEMD_RUN_EXIT: "1" }],
  ];
  for (const [label, env] of failures) {
    it(`refuses when ${label}`, () => {
      const repo = buildOracleRepo();
      const before = etcSnap(repo);
      const r = run(repo, ["check"], env);
      assertRefused(r);
      assert.equal(r.status, 1, show(r));
      assert.deepEqual(etcSnap(repo), before, "/etc changed on a failed check");
    });
  }

  it("refuses as inconclusive when a public host is not reachable outside the sandbox", () => {
    const repo = buildOracleRepo();
    assertRefused(run(repo, ["check"], { STUB_OUTSIDE_NET: "fail" }), /inconclusive/i);
  });
});

describe("check: after install", () => {
  let repo: OracleRepo;
  before(() => {
    repo = buildOracleRepo();
    withCredentials(repo);
    assertOk(run(repo, ["install"]));
  });

  it("passes again and probes reading /opt/pow-oracle", () => {
    const r = run(repo, ["check"]);
    assertOk(r);
    assert.ok(
      checkerProbes(repo, r).some((c) =>
        sdrunCommand(c.args).join(" ").includes("/opt/pow-oracle"),
      ),
      "no probe of /opt/pow-oracle",
    );
  });

  it("refuses when /opt/pow-markets leaks next to /opt/pow-oracle", () => {
    assertRefused(run(repo, ["check"], { STUB_SDRUN_OPT_EXTRA: "pow-markets" }));
  });
});
