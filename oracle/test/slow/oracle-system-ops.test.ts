// Slow suite (about 35 min): not in the pre-commit unit run; run with `npm run test:slow` before merging installer
// changes (docs/oracle.md section 19.5).
// scripts/devnet-oracle-system.sh (docs/oracle.md §19.5 and its guardrails; §19.7b 17): reset-keyd, switch-keeper,
// status, verify (every listed assertion, incl. LimitCORE and PrivateNetwork) and stop (keeper to none first, only
// when it is on signers). Also the guardrail that check, creds (tokens), install, status, verify, reset-keyd and stop
// never open, list or move keys/oracle-* and never run the keeper installer.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  INSTANCES,
  buildOracleRepo,
  snapshot,
  unitState,
  writeHealth,
  type ChainMarket,
  type OracleRepo,
  type RunResult,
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
  sudoBase,
  tokens,
  withCredentials,
} from "../helpers/oracle-install-asserts.ts";
import { sudoTarget } from "../../../services/common/test/helpers/fake-repo.ts";

const OPEN_STATES = ["Created", "Trading", "Proposed", "Disputed"] as const;
const manual = (status: ChainMarket["status"]): ChainMarket => ({
  market_id: "3",
  status,
  source_id: 12,
  settlement: "manual",
});
function installed(): OracleRepo {
  const repo = buildOracleRepo();
  withCredentials(repo);
  assertOk(run(repo, ["install"]));
  return repo;
}
const rmHandKeys = (repo: OracleRepo) => {
  for (const f of readdirSync(join(repo.root, "keys")))
    if (/^oracle-/.test(f)) rmSync(join(repo.root, "keys", f));
};
const keeperMode = (repo: OracleRepo) =>
  /^Environment=KEEPER_OBSERVATION_SOURCE=(.*)$/m.exec(read(repo.sys.keeperUnit))?.[1] ?? "none";
/** The keeper as `install --observation signers` leaves it (docs/services.md): rendered unit lines. */
const setKeeperSigners = (repo: OracleRepo) =>
  repo.stub("../repo/scripts/devnet-services-system.sh", ["install", "--observation", "signers"], {
    STUB_SKIP_OK: "1",
  });
const SWITCH_OK = "/run/pow-oracle/switch-keeper.ok";
/**
 * Audit ruling (+ the dev's interface): `--to none` (and `stop`) run the keeper installer once with
 * `install --observation none --unit-only`, which only re-renders the keeper unit (KEEPER_OBSERVATION_SOURCE=none),
 * reloads and restarts the keeper: no build. The rendered unit is the repo unit (an explicit
 * `Environment=KEEPER_OBSERVATION_SOURCE=none` line is allowed), with none of the signers lines.
 */
function assertKeeperRenderedNone(repo: OracleRepo, r: RunResult): void {
  const k = keeperInstallerCalls(r);
  assert.equal(k.length, 1, `expected one keeper installer run\n${show(r)}`);
  assert.deepEqual(
    [...k[0]!.args].sort(),
    ["--observation", "--unit-only", "install", "none"].sort(),
    `keeper installer args: ${k[0]!.args.join(" ")}`,
  );
  assert.deepEqual(by(r.calls, "npm"), [], "--to none rebuilt something");
  const unit = read(repo.sys.keeperUnit);
  assert.equal(keeperMode(repo), "none");
  assert.doesNotMatch(unit, /pow-oracle-ipc|oracle-ipc-token-|KEEPER_SIGNERS|KEEPER_SIGNER_TOKENS/);
  const strip = (t: string) =>
    t
      .split("\n")
      .filter((l) => !/^Environment="?KEEPER_OBSERVATION_SOURCE=none"?$/.test(l.trim()))
      .join("\n");
  assert.equal(
    strip(unit),
    strip(read(join(repo.root, "services/systemd/system/pow-keeper.service"))),
  );
  const w = by(r.calls, "systemctl").map((c) => c.args.filter((a) => !a.startsWith("-")));
  const reload = w.findIndex((x) => x[0] === "daemon-reload");
  const restart = w.findIndex(
    (x) =>
      ["restart", "try-restart", "reload-or-restart"].includes(x[0] ?? "") &&
      x.some((u) => /^pow-keeper(\.service)?$/.test(u)),
  );
  assert.ok(reload >= 0 && restart > reload, `no daemon-reload then keeper restart\n${show(r)}`);
}
/** Temporarily edits an installed file (a unit) and restores it. */
function withEdit(p: string, edit: (t: string) => string, fn: () => void): void {
  const orig = read(p);
  writeFileSync(p, edit(orig));
  try {
    fn();
  } finally {
    writeFileSync(p, orig);
  }
}
const dropLine = (re: RegExp) => (t: string) =>
  t
    .split("\n")
    .filter((l) => !re.test(l))
    .join("\n");
const addToService = (line: string) => (t: string) =>
  t.replace(/^\[Service\]$/m, `[Service]\n${line}`);

// ---------------------------------------------------------------- reset-keyd

// Fake roots live on disk (oracle/test/helpers/tmp.ts); remove them when this file is done.
after(disposeRepos);

describe("reset-keyd", () => {
  it("without --confirm: refused, nothing stopped or moved", () => {
    const repo = installed();
    const before = snapshot(repo.S("/var/lib/private"));
    const r = run(repo, ["reset-keyd"]);
    assertRefused(r);
    assert.deepEqual(snapshot(repo.S("/var/lib/private")), before);
    for (const i of INSTANCES) assert.equal(unitState(repo, "key", i), "active");
  });

  describe("--confirm", () => {
    let repo: OracleRepo;
    let r: RunResult;
    const mark = (i: string) => `SQLite format 3\0SIGNED YES market 7 by ${i}\n`;
    before(() => {
      repo = installed();
      for (const i of INSTANCES) {
        writeFileSync(repo.S(`/var/lib/private/pow-oracle-key-${i}/sign.sqlite`), mark(i));
        writeFileSync(
          repo.S(`/var/lib/private/pow-oracle-key-${i}-hwm/hwm.json`),
          `{"seq":5,"who":"${i}"}\n`,
        );
      }
      r = run(repo, ["reset-keyd", "--confirm"], {}, { trace: true });
    });

    it("stops the three key holders, then starts them again", () => {
      assertOk(r);
      for (const i of INSTANCES) {
        const w = by(r.calls, "systemctl").map((c) => c.args.filter((a) => !a.startsWith("-")));
        const stop = w.findIndex(
          (x) =>
            x[0] === "stop" &&
            x.some((u) => u === `pow-oracle-key@${i}.service` || u === `pow-oracle-key@${i}`),
        );
        const start = w.findIndex(
          (x, n) =>
            n > stop &&
            ["start", "restart"].includes(x[0] ?? "") &&
            x.some((u) => u.startsWith(`pow-oracle-key@${i}`)),
        );
        assert.ok(
          stop >= 0 && start > stop,
          `key holder ${i} not stopped then started\n${show(r)}`,
        );
        assert.equal(unitState(repo, "key", i), "active");
      }
    });

    it("moves both state directories aside to …restored-<UTC time>, contents intact; never deletes", () => {
      const names = readdirSync(repo.S("/var/lib/private"));
      for (const i of INSTANCES) {
        const sign = names.filter(
          (n) =>
            n.startsWith(`pow-oracle-key-${i}`) &&
            !n.startsWith(`pow-oracle-key-${i}-hwm`) &&
            /restored-.*\d/.test(n),
        );
        const hwm = names.filter(
          (n) => n.startsWith(`pow-oracle-key-${i}-hwm`) && /restored-.*\d/.test(n),
        );
        assert.equal(sign.length, 1, `sign state of ${i} not moved aside: ${names.join(" ")}`);
        assert.equal(hwm.length, 1, `hwm of ${i} not moved aside: ${names.join(" ")}`);
        assert.equal(
          readFileSync(repo.S(`/var/lib/private/${sign[0]!}/sign.sqlite`), "utf8"),
          mark(i),
        );
        assert.match(
          read(repo.S(`/var/lib/private/${hwm[0]!}/hwm.json`)),
          new RegExp(`"who":"${i}"`),
        );
      }
      for (const c of by(r.calls, "sudo"))
        if (["rm", "shred", "unlink", "rmdir"].includes(sudoBase(c)))
          assert.ok(
            !sudoTarget(c).some((a) => a.includes("pow-oracle-key-")),
            `deleted key-holder state: sudo ${sudoTarget(c).join(" ")}`,
          );
    });

    it("the key holders start fresh (new state), checkers untouched, keys/oracle-* and the keeper never touched", () => {
      for (const i of INSTANCES)
        assert.doesNotMatch(
          read(repo.S(`/var/lib/private/pow-oracle-key-${i}/sign.sqlite`)),
          /SIGNED YES/,
        );
      assert.deepEqual(keysTouched(r), []);
      assert.deepEqual(keeperInstallerCalls(r), []);
    });

    it("a second reset at once keeps BOTH earlier copies (no name collision, nothing overwritten)", () => {
      assertOk(run(repo, ["reset-keyd", "--confirm"]));
      const names = readdirSync(repo.S("/var/lib/private")).filter((n) => /restored-/.test(n));
      assert.equal(names.length, 12, `expected 12 moved-aside dirs: ${names.join(" ")}`);
    });
  });
});

// ---------------------------------------------------------------- switch-keeper

describe("switch-keeper --to signers --confirm: preconditions (O33)", () => {
  let repo: OracleRepo;
  before(() => {
    repo = installed();
  });
  // The health wait before the switch may run its whole budget (60 polls x 5 s) before refusing: allow 15 min.
  const attempt = (env: Record<string, string> = {}) =>
    run(repo, ["switch-keeper", "--to", "signers", "--confirm"], env, { timeoutMs: 900_000 });
  const refusedNoSwitch = (env: Record<string, string> = {}) => {
    const r = attempt(env);
    assertRefused(r);
    assert.deepEqual(keeperInstallerCalls(r), [], "the keeper installer ran on a refusal");
    assert.equal(keeperMode(repo), "none");
    return r;
  };

  it("refused while any keys/oracle-*.json exists", () => {
    refusedNoSwitch();
  });
  it("(hand keys gone from here on) refused without --confirm", () => {
    rmHandKeys(repo);
    const r = run(repo, ["switch-keeper", "--to", "signers"]);
    assertRefused(r);
    assert.deepEqual(keeperInstallerCalls(r), []);
  });
  for (const s of OPEN_STATES) {
    it(`refused while a market on a manual source is ${s}`, () => {
      repo.setChain([manual(s)]);
      try {
        const r = refusedNoSwitch();
        assert.ok(r.chainCalls.length > 0, "no chain read");
      } finally {
        repo.setChain([]);
      }
    });
  }
  it("refused when the chain cannot be read", () => {
    repo.setChain([], "rpc down");
    try {
      refusedNoSwitch();
    } finally {
      repo.setChain([]);
    }
  });
  it("refused while checker b is not running", () => {
    repo.stub("systemctl", ["stop", "pow-oracle-signer@b.service"]);
    try {
      refusedNoSwitch();
    } finally {
      repo.stub("systemctl", ["start", "pow-oracle-signer@b.service"]);
    }
  });
  it("refused while checker c's health.json is 20 min old", () => {
    writeHealth(repo, "c", {}, 20);
    try {
      refusedNoSwitch();
    } finally {
      writeHealth(repo, "c");
    }
  });
  it("refused while verify fails (a drop-in on checker a)", () => {
    const d = join(repo.sys.units, "pow-oracle-signer@a.service.d");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "override.conf"), "[Service]\nEnvironment=X=1\n");
    try {
      refusedNoSwitch();
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  for (const [label, rel, render] of [
    [
      "a sibling checkout ~/pow-markets/keys/oracle-1.json (compact)",
      "pow-markets/keys/oracle-1.json",
      (k: number[]) => JSON.stringify(k),
    ],
    [
      "a pretty-printed copy in ~/old/backup.json",
      "old/backup.json",
      (k: number[]) => JSON.stringify(k, null, 2),
    ],
  ] as const) {
    it(`audit: refused while an oracle key copy exists anywhere under $HOME: ${label}`, () => {
      const p = join(repo.home, rel);
      mkdirSync(join(p, ".."), { recursive: true });
      writeFileSync(p, render(repo.signers.a.secret), { mode: 0o600 });
      try {
        const r = refusedNoSwitch();
        assert.ok(r.output.includes(p), `the copy is not named\n${show(r)}`);
      } finally {
        rmSync(p, { force: true });
      }
    });
  }

  it("all hold: runs `devnet-services-system.sh install --observation signers` once, as the user", () => {
    // A key that is no oracle signer's, in $HOME, does not block the switch.
    writeFileSync(
      join(repo.home, "wallet.json"),
      JSON.stringify(Array.from({ length: 64 }, (_, i) => (i * 11 + 5) % 256)),
      { mode: 0o600 },
    );
    const r = attempt();
    assertOk(r);
    const calls = keeperInstallerCalls(r);
    assert.equal(calls.length, 1, show(r));
    assert.deepEqual(
      calls[0]!.args.filter((a) => a !== "--observation=signers"),
      calls[0]!.args.includes("--observation=signers")
        ? ["install"]
        : ["install", "--observation", "signers"],
    );
    assert.equal(keeperMode(repo), "signers");
    // Audit ruling: switch-keeper wrote the root-owned one-shot file; the keeper installer used and deleted it.
    assert.ok(
      existsSync(`${repo.log}.switch-ok`),
      "no switch-keeper.ok was there when the keeper installer ran",
    );
    assert.ok(!existsSync(repo.S(SWITCH_OK)), "switch-keeper.ok left behind");
  });

  it("round 2: --to none --confirm is allowed even while a manual market is Trading (the way back)", () => {
    repo.setChain([manual("Trading")]);
    try {
      setKeeperSigners(repo);
      const r = run(repo, ["switch-keeper", "--to", "none", "--confirm"]);
      assertOk(r);
      assertKeeperRenderedNone(repo, r);
    } finally {
      repo.setChain([]);
    }
  });

  it("audit: --to none --confirm only re-renders and restarts the keeper; works with keys/keeper.json missing", () => {
    setKeeperSigners(repo);
    const kk = join(repo.root, "keys/keeper.json");
    const saved = readFileSync(kk);
    rmSync(kk);
    try {
      const r = run(repo, ["switch-keeper", "--to", "none", "--confirm"]);
      assertOk(r);
      assertKeeperRenderedNone(repo, r);
    } finally {
      writeFileSync(kk, saved, { mode: 0o600 });
    }
  });

  it("audit: --to none fails when the keeper does not restart", () => {
    setKeeperSigners(repo);
    const r = run(repo, ["switch-keeper", "--to", "none", "--confirm"], {
      STUB_KEEPER_RESTART_EXIT: "1",
    });
    assertRefused(r);
    assert.equal(
      keeperMode(repo),
      "signers",
      "the old (signers) unit is not back after a failed restart",
    );
    repo.stub("../repo/scripts/devnet-services-system.sh", ["install", "--observation", "none"]);
  });

  it("--to none without --confirm: refused", () => {
    const r = run(repo, ["switch-keeper", "--to", "none"]);
    assertRefused(r);
    assert.deepEqual(keeperInstallerCalls(r), []);
  });

  it("the keeper installer failing makes switch-keeper fail", () => {
    const r = attempt({ STUB_SERVICES_EXIT: "1" });
    assertRefused(r);
  });
});

// ---------------------------------------------------------------- switch-keeper --keep-hand-keys (§20.15)

// docs/oracle.md §20.15 cutover on devnet while the owner keeps the hand fallback: `switch-keeper --to signers
// --keep-hand-keys --confirm` is accepted only on devnet (or localnet), printed (and recorded), and the hand key files
// stay; hybrid and auto markets never block it (open-manual counts only manual sources: unit test open-manual.test.ts).
describe("switch-keeper --to signers --keep-hand-keys --confirm (§20.15, devnet only)", () => {
  let repo: OracleRepo;
  before(() => {
    repo = installed();
  });
  const handFiles = () => readdirSync(join(repo.root, "keys")).filter((f) => /^oracle-/.test(f));
  const attempt = (args: string[], env: Record<string, string> = {}) =>
    run(repo, ["switch-keeper", ...args], env, { timeoutMs: 900_000, trace: true });

  it("(fixture) the hand key files exist", () => {
    assert.ok(handFiles().length > 0);
  });
  it("without --confirm: refused, no switch", () => {
    const r = attempt(["--to", "signers", "--keep-hand-keys"]);
    assertRefused(r);
    assert.deepEqual(keeperInstallerCalls(r), []);
    assert.equal(keeperMode(repo), "none");
  });
  it("--to none --keep-hand-keys: refused (the flag is only for the switch to signers)", () => {
    const r = attempt(["--to", "none", "--keep-hand-keys", "--confirm"]);
    assertRefused(r);
    assert.deepEqual(keeperInstallerCalls(r), []);
  });
  it("a config whose cluster is not devnet/localnet: refused, no switch", () => {
    withEdit(
      join(repo.root, "config/devnet.json"),
      (t) => t.replace(/"cluster":\s*"devnet"/, '"cluster": "mainnet-beta"'),
      () => {
        const r = attempt(["--to", "signers", "--keep-hand-keys", "--confirm"]);
        assertRefused(r);
        assert.deepEqual(keeperInstallerCalls(r), []);
        assert.equal(keeperMode(repo), "none");
      },
    );
  });
  it("review: a stray copy of an oracle key OUTSIDE keys/ (in $HOME) still refuses, and is named", () => {
    const p = join(repo.home, "old", "backup.json");
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, JSON.stringify(repo.signers.a.secret), { mode: 0o600 });
    try {
      const r = attempt(["--to", "signers", "--keep-hand-keys", "--confirm"]);
      assertRefused(r);
      assert.ok(r.output.includes(p), `the copy is not named\n${show(r)}`);
      assert.deepEqual(keeperInstallerCalls(r), []);
      assert.equal(keeperMode(repo), "none");
    } finally {
      rmSync(p, { force: true });
    }
  });
  it("an open market on an AUTO source does not block it", () => {
    repo.setChain([{ market_id: "7", status: "Trading", source_id: 12, settlement: "auto" }]);
    try {
      const r = attempt(["--to", "signers", "--keep-hand-keys", "--confirm"]);
      assertOk(r);
      assert.match(r.output, /--keep-hand-keys/, "the flag is printed");
      assert.equal(keeperInstallerCalls(r).length, 1, show(r));
      assert.equal(keeperMode(repo), "signers");
      assert.ok(handFiles().length > 0, "the hand key files stay");
      // review: the switch with --keep-hand-keys leaves a DURABLE record (not only under /run or a temp dir)
      const durable: string[] = [];
      const walk = (d: string): void => {
        if (!existsSync(d)) return;
        for (const n of readdirSync(d, { withFileTypes: true })) {
          const q = join(d, n.name);
          if (n.isDirectory()) {
            if (/^(run|tmp|keys|node_modules|\.git)$/.test(n.name)) continue;
            walk(q);
          } else if (n.isFile()) {
            let t = "";
            try {
              t = readFileSync(q, "latin1").slice(0, 65536);
            } catch {
              continue;
            }
            if (
              /keep[_-]hand[_-]keys/.test(t) &&
              !q.endsWith(".sh") &&
              !q.endsWith(".ts") &&
              !q.endsWith(".md")
            )
              durable.push(q);
          }
        }
      };
      for (const root of [repo.sysRoot, repo.home]) walk(root);
      assert.ok(durable.length > 0, `no durable --keep-hand-keys record found\n${show(r)}`);
      assert.deepEqual(
        keysTouched(r).filter((l) => /\bopen(at)?\(/.test(l) && !/O_DIRECTORY/.test(l)),
        [],
        "the hand key files are named, never opened",
      );
    } finally {
      repo.setChain([]);
    }
  });
  it("an open market on a MANUAL source does not block it: it is printed as staying on hand settlement and recorded", () => {
    run(repo, ["switch-keeper", "--to", "none", "--confirm"]);
    repo.setChain([manual("Trading"), { ...manual("Proposed"), market_id: "5" }]);
    try {
      const r = attempt(["--to", "signers", "--keep-hand-keys", "--confirm"]);
      assertOk(r);
      assert.match(r.output, /hand settlement/);
      assert.match(r.output, /market 3 is Trading/);
      assert.match(r.output, /market 5 is Proposed/);
      assert.equal(keeperInstallerCalls(r).length, 1, show(r));
      assert.equal(keeperMode(repo), "signers");
      assert.ok(handFiles().length > 0, "the hand key files stay");
      const log = read(join(repo.sys.etc, "keep-hand-keys.log"));
      assert.match(log, /open_manual_markets=3,5/);
      for (const k of ["a", "b", "c"] as const)
        assert.ok(!log.includes(repo.signers[k].secret.join(",")), "key material in the log");
    } finally {
      repo.setChain([]);
    }
  });
  it("an open market on an UNKNOWN source still refuses with the flag, keeper unchanged", () => {
    run(repo, ["switch-keeper", "--to", "none", "--confirm"]);
    repo.setChain([{ ...manual("Trading"), settlement: "unknown", source_id: 999 }]);
    try {
      const r = attempt(["--to", "signers", "--keep-hand-keys", "--confirm"]);
      assertRefused(r);
      assert.match(r.output, /unknown source/);
      assert.deepEqual(keeperInstallerCalls(r), []);
      assert.equal(keeperMode(repo), "none");
    } finally {
      repo.setChain([]);
    }
  });
  it("a chain-read failure still refuses with the flag (fails closed)", () => {
    run(repo, ["switch-keeper", "--to", "none", "--confirm"]);
    repo.setChain([], "rpc down");
    try {
      const r = attempt(["--to", "signers", "--keep-hand-keys", "--confirm"]);
      assertRefused(r);
      assert.deepEqual(keeperInstallerCalls(r), []);
      assert.equal(keeperMode(repo), "none");
    } finally {
      repo.setChain([]);
    }
  });
  it("a mainnet-beta config still refuses with the flag while a manual market is open", () => {
    run(repo, ["switch-keeper", "--to", "none", "--confirm"]);
    repo.setChain([manual("Trading")]);
    try {
      withEdit(
        join(repo.root, "config/devnet.json"),
        (t) => t.replace(/"cluster":\s*"devnet"/, '"cluster": "mainnet-beta"'),
        () => {
          const r = attempt(["--to", "signers", "--keep-hand-keys", "--confirm"]);
          assertRefused(r);
          assert.match(r.output, /cluster must be devnet|devnet or localnet/);
          assert.deepEqual(keeperInstallerCalls(r), []);
        },
      );
    } finally {
      repo.setChain([]);
    }
  });
});

// ---------------------------------------------------------------- status

describe("status", () => {
  let repo: OracleRepo;
  before(() => {
    repo = installed();
  });

  it("shows unit and socket states, NRestarts and each health.json; changes nothing; redacts key-shaped log lines", () => {
    const sysBefore = snapshot(repo.S("/etc"));
    const leak = `leaked ${"ab".repeat(64)} and ${JSON.stringify(Array.from({ length: 64 }, (_, i) => i))}`;
    const r = run(repo, ["status"], { STUB_JOURNAL_LEAK: leak }, { trace: true });
    assertOk(r);
    for (const i of INSTANCES) {
      assert.ok(r.output.includes(`pow-oracle-signer@${i}`), `no state of checker ${i}`);
      assert.ok(r.output.includes(`pow-oracle-key@${i}`), `no state of key holder ${i}`);
    }
    assert.match(r.output, /NRestarts|restarts/i);
    assert.match(r.output, /sources/i, "no sources ok/failing from health.json");
    assert.match(r.output, /skew/i, "no clock skew from health.json");
    assert.deepEqual(snapshot(repo.S("/etc")), sysBefore);
    for (const c of by(r.calls, "systemctl")) {
      const w = c.args.filter((a) => !a.startsWith("-"));
      assert.ok(
        !["start", "stop", "restart", "enable", "disable"].includes(w[0] ?? ""),
        `status ran systemctl ${w.join(" ")}`,
      );
    }
    assert.deepEqual(keysTouched(r), []);
    assert.deepEqual(keeperInstallerCalls(r), []);
  });
});

// ---------------------------------------------------------------- verify

describe("verify", () => {
  let repo: OracleRepo;
  before(() => {
    repo = installed();
  });
  const fails = (env: Record<string, string> = {}) => {
    const r = run(repo, ["verify"], env);
    assertRefused(r);
    return r;
  };
  const unit = (n: string) => join(repo.sys.units, n);

  it("a clean install passes; read-only; keys/oracle-* and the keeper never touched", () => {
    const before = snapshot(repo.S("/etc"));
    const r = run(repo, ["verify"], {}, { trace: true });
    assertOk(r);
    assert.deepEqual(snapshot(repo.S("/etc")), before);
    assert.deepEqual(keysTouched(r), []);
    assert.deepEqual(keeperInstallerCalls(r), []);
    for (const c of by(r.calls, "systemctl")) {
      const w = c.args.filter((a) => !a.startsWith("-"));
      assert.ok(
        !["start", "stop", "restart", "enable", "disable"].includes(w[0] ?? ""),
        `verify ran systemctl ${w.join(" ")}`,
      );
    }
  });

  it("asserts mount namespaces against PID 1 and the other signer's credential path via nsenter", () => {
    const r = run(repo, ["verify"]);
    assertOk(r);
    assert.ok(
      by(r.calls, "sudo").some(
        (c) => sudoBase(c) === "readlink" && sudoTarget(c).includes("/proc/1/ns/mnt"),
      ),
      "PID 1's namespace not read",
    );
    assert.ok(
      by(r.calls, "nsenter").some((c) =>
        /\/run\/credentials\/pow-oracle-signer@b\.service/.test(c.args.join(" ")),
      ),
      "signer b's credential path not probed from inside signer a",
    );
  });

  it("fails when a service shares PID 1's mount namespace", () => {
    fails({ STUB_NS_SAME: "1" });
  });
  it("fails when signer b's credential path exists inside signer a", () => {
    fails({ STUB_NSENTER_OTHER_CRED: "1" });
  });
  it("fails when a MainPID is not stable (crash loop)", () => {
    fails({ STUB_MAINPID_FLAP_key_b: "1" });
  });

  for (const [label, leak] of [
    ["a 128-hex string", "sig " + "cd".repeat(64)],
    ["a 64-integer array", JSON.stringify(Array.from({ length: 64 }, (_, i) => (i * 3) % 256))],
  ] as const) {
    it(`fails when the journal of the four units holds ${label}, and does not print it`, () => {
      const r = fails({ STUB_JOURNAL_LEAK: leak });
      assert.ok(!r.output.includes(leak), "verify printed the leaked value");
    });
  }
  it("fails when the journal holds an IPC token, and does not print it", () => {
    const t = tokens(repo)[1]!;
    const r = fails({ STUB_JOURNAL_LEAK: `token=${t}` });
    assert.ok(!r.output.includes(t));
  });

  it("fails when a unit has a drop-in", () => {
    const d = join(repo.sys.units, "pow-oracle-key@c.service.d");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "x.conf"), "[Service]\nLimitCORE=infinity\n");
    try {
      fails();
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  for (const [file, label, edit] of [
    ["pow-oracle-key@.service", "LimitCORE=0 (key holder, item 17)", dropLine(/^LimitCORE=/)],
    ["pow-oracle-signer@.service", "LimitCORE=0 (checker, item 17)", dropLine(/^LimitCORE=/)],
    ["pow-oracle-key@.service", "PrivateNetwork=yes (key holder)", dropLine(/^PrivateNetwork=/)],
    ["pow-oracle-key@.service", "PrivateUsers=yes (key holder)", dropLine(/^PrivateUsers=/)],
    ["pow-oracle-signer@.service", "DynamicUser=yes (checker)", dropLine(/^DynamicUser=/)],
    ["pow-oracle-key@.service", "DynamicUser=yes (key holder)", dropLine(/^DynamicUser=/)],
    ["pow-oracle-signer@.service", "ProtectClock=yes (checker)", dropLine(/^ProtectClock=/)],
    ["pow-oracle-key@.service", "ProtectClock=yes (key holder)", dropLine(/^ProtectClock=/)],
  ] as const) {
    it(`fails without ${label}`, () => {
      withEdit(unit(file), edit, () => fails());
    });
  }

  for (const [file, label, line] of [
    ["pow-oracle-signer@.service", "a checker names keeper-key", "LoadCredential=keeper-key"],
    [
      "pow-oracle-signer@.service",
      "a checker names its key credential",
      "LoadCredential=oracle-signer-%i-key",
    ],
    [
      "pow-oracle-key@.service",
      "a key holder names an IPC token",
      "LoadCredential=oracle-ipc-token-%i",
    ],
    [
      "pow-keeper.service",
      "the keeper names oracle-signer-a-key",
      "LoadCredential=oracle-signer-a-key",
    ],
  ] as const) {
    it(`fails when ${label} (systemctl show prints LoadCredential=[unprintable] on systemd 259)`, () => {
      const reload = () => {
        repo.stub("systemctl", ["daemon-reload"]);
        if (file !== "pow-keeper.service")
          repo.stub("systemctl", ["restart", file.replace("@.", "@a.")]);
      };
      withEdit(unit(file), addToService(line), () => {
        reload();
        fails();
      });
      reload();
      writeHealth(repo, "a");
    });
  }

  it("fails when a service is not active", () => {
    repo.stub("systemctl", ["stop", "pow-oracle-signer@c.service"]);
    try {
      fails();
    } finally {
      repo.stub("systemctl", ["start", "pow-oracle-signer@c.service"]);
    }
  });

  it("fails when a checker socket is 0666", () => {
    const s = repo.S("/run/pow-oracle/signer-a.sock");
    chmodSync(s, 0o666);
    try {
      fails();
    } finally {
      chmodSync(s, 0o660);
    }
  });
  it("fails when a checker socket's group is not pow-oracle-ipc", () => {
    const s = repo.S("/run/pow-oracle/signer-b.sock");
    appendFileSync(`${repo.log}.owners`, `${s}\troot:root\t\n`);
    try {
      fails();
    } finally {
      appendFileSync(`${repo.log}.owners`, `${s}\troot:pow-oracle-ipc\t\n`);
    }
  });
  it("fails when /run/pow-oracle is 0755", () => {
    const d = repo.S("/run/pow-oracle");
    chmodSync(d, 0o755);
    try {
      fails();
    } finally {
      chmodSync(d, 0o750);
    }
  });

  for (const [label, over, age] of [
    ["health.json of b names another public key", "pk", 0],
    ["health.json of c has clock_skew_s 301", "skew", 0],
    ["health.json of a is 16 min old", "", 16],
  ] as const) {
    it(`fails when ${label}`, () => {
      const i = label.includes(" of b ") ? "b" : label.includes(" of c ") ? "c" : "a";
      const o =
        over === "pk"
          ? { pubkey: repo.signers.a.pubB58 }
          : over === "skew"
            ? { clock_skew_s: 301 }
            : {};
      writeHealth(repo, i, o, age);
      try {
        fails();
      } finally {
        writeHealth(repo, i);
      }
    });
  }
  it("passes with health.json 14 min old and clock_skew_s 300", () => {
    writeHealth(repo, "a", { clock_skew_s: 300 }, 14);
    try {
      assertOk(run(repo, ["verify"]));
    } finally {
      writeHealth(repo, "a");
    }
  });

  // Build ruling: an optional /etc/pow-markets/backup-paths (one path per line); verify fails if it names the key
  // state directories or a parent of them; absent = no backups configured (printed).
  describe("the backup list (/etc/pow-markets/backup-paths)", () => {
    const bp = () => join(repo.sys.etc, "backup-paths");
    const withList = (text: string, fn: () => void) => {
      writeFileSync(bp(), text, { mode: 0o600 });
      try {
        fn();
      } finally {
        rmSync(bp(), { force: true });
      }
    };
    it("absent: passes and says no backups are configured", () => {
      rmSync(bp(), { force: true });
      const r = run(repo, ["verify"]);
      assertOk(r);
      assert.match(r.output, /backup/i);
    });
    it("naming other paths only: passes", () => {
      withList(
        "/var/lib/pow-display-records\n/etc/pow-markets\n/var/lib/private/pow-oracle-signer-a\n",
        () => {
          assertOk(run(repo, ["verify"]));
        },
      );
    });
    for (const p of [
      "/var/lib/private/pow-oracle-key-a",
      "/var/lib/private/pow-oracle-key-b-hwm",
      "/var/lib/private/pow-oracle-key-c/sign.sqlite",
      "/var/lib/private/pow-oracle-key-a-hwm/hwm.json",
      "/var/lib/pow-oracle-key-a",
      "/var/lib/private",
      "/var/lib",
      "/var",
      "/",
    ]) {
      it(`naming ${p}: fails`, () => {
        withList(`/etc/pow-markets\n${p}\n`, () => fails());
      });
    }
  });

  // ---- rounds 7 and 8 (behaviour through cmd_verify, the stubs model systemd 259.9). Every refusal names its reason.
  describe("rounds 7 and 8: optional units, runtime credentials, foreign users of our keys", () => {
    const REC = "pow-display-recorder.service";
    const KEEPER = "pow-keeper.service";
    const recState = () => `${repo.log}.state.other.${REC}`;
    const keeperState = () => `${repo.log}.state.other.${KEEPER}`;
    const recUnit = () => join(repo.sys.units, REC);
    const failsWith = (env: Record<string, string>, re: RegExp): void => {
      const r = fails(env);
      assert.match(r.output, re, `refused for another reason:\n${r.output.slice(-1500)}`);
    };
    /** Runs `fn` with the recorder's unit file removed (not installed), or replaced by `text`, then restores it. */
    const withRecorder = (text: string | null, fn: () => void): void => {
      const had = existsSync(recUnit()) ? readFileSync(recUnit()) : null;
      if (text === null) rmSync(recUnit(), { force: true });
      else writeFileSync(recUnit(), text);
      try {
        fn();
      } finally {
        rmSync(recState(), { force: true });
        if (had === null) rmSync(recUnit(), { force: true });
        else writeFileSync(recUnit(), had);
      }
    };
    const SERVICE_TEXT = "[Service]\nExecStart=/bin/true\n";
    const credDir = (unit: string) => repo.S(`/run/credentials/${unit}`);
    /** Adds one file to a unit's runtime credential directory for the length of `fn`. */
    const withRuntimeFile = (unit: string, name: string, fn: () => void): void => {
      const f = join(credDir(unit), name);
      writeFileSync(f, "x");
      try {
        fn();
      } finally {
        rmSync(f, { force: true });
      }
    };

    it("the recorder not installed and inactive (not-found, inactive) is skipped: the install passes", () => {
      withRecorder(null, () => {
        assertOk(run(repo, ["verify"]));
      });
    });
    it("the recorder not-found but ACTIVE fails (a unit systemd cannot load is running)", () => {
      withRecorder(null, () => {
        writeFileSync(recState(), "active");
        const r = fails();
        assert.match(
          r.output,
          /pow-display-recorder\.service: systemd cannot load it \(not-found\) but it is active/,
        );
      });
    });
    it("`systemctl show` failing for pow-keeper fails (empty output is not a skip)", () => {
      failsWith(
        { STUB_SHOW_FAIL: KEEPER },
        /pow-keeper\.service: systemctl show gave no LoadState/,
      );
    });
    it("the keeper with LoadState bad-setting fails", () => {
      failsWith(
        { STUB_LOADSTATE_keeper: "bad-setting" },
        /pow-keeper\.service: LoadState is bad-setting/,
      );
    });
    it("the keeper masked fails", () => {
      failsWith({ STUB_LOADSTATE_keeper: "masked" }, /pow-keeper\.service: LoadState is masked/);
    });
    it("the keeper whose `systemctl cat` fails fails", () => {
      failsWith({ STUB_CAT_FAIL: KEEPER }, /pow-keeper\.service: systemctl cat failed/);
    });
    it("a checker whose `systemctl cat` fails ends in `verify FAILED` with that reason (no silent exit under set -e)", () => {
      const r = fails({ STUB_CAT_FAIL: "pow-oracle-signer@a.service" });
      assert.match(r.output, /pow-oracle-signer@a\.service: systemctl cat failed/);
      assert.match(r.output, /verify FAILED/);
      const k = fails({ STUB_CAT_FAIL: "pow-oracle-key@b.service" });
      assert.match(k.output, /pow-oracle-key@b\.service: systemctl cat failed/);
      assert.match(k.output, /verify FAILED/);
    });
    it("an installed but INACTIVE recorder passes (LoadUnit, not GetUnit, which fails for an inactive unit)", () => {
      withRecorder(SERVICE_TEXT, () => {
        writeFileSync(recState(), "inactive");
        assertOk(run(repo, ["verify"]));
      });
    });
    it("an installed ACTIVE recorder with a credential in its runtime directory that its unit does not name fails", () => {
      const dir = credDir(REC);
      withRecorder(SERVICE_TEXT, () => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "oracle-signer-a-key"), "x");
        try {
          const r = fails();
          assert.match(
            r.output,
            /pow-display-recorder\.service: its running process holds credentials its unit does not name: oracle-signer-a-key/,
          );
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });
    });
    it("a checker whose runtime credential directory holds a name its rendered unit does not (a removed drop-in) fails", () => {
      withRuntimeFile("pow-oracle-signer@a.service", "keeper-key", () => {
        const r = fails();
        assert.match(
          r.output,
          /pow-oracle-signer@a\.service: its running process holds credentials its unit does not name: keeper-key/,
        );
      });
    });
    it("a dot-name (`.k`) in the runtime directory fails (ls without -A would not show it)", () => {
      withRuntimeFile("pow-oracle-signer@a.service", ".k", () => {
        const r = fails();
        assert.match(r.output, /holds credentials its unit does not name: \.k/);
      });
    });
    it("a runtime credential name with a space fails", () => {
      withRuntimeFile("pow-oracle-signer@a.service", "a b", () => {
        const r = fails();
        assert.match(
          r.output,
          /pow-oracle-signer@a\.service: a runtime credential has a name outside \[A-Za-z0-9_\.-\]/,
        );
      });
    });
    it("a DEACTIVATING keeper with an extra runtime credential fails (not only `active` is checked)", () => {
      const dir = credDir(KEEPER);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "keeper-key"), "x");
      writeFileSync(join(dir, "extra"), "x");
      writeFileSync(keeperState(), "deactivating");
      try {
        const r = fails();
        assert.match(
          r.output,
          /pow-keeper\.service: its running process holds credentials its unit does not name: extra/,
        );
      } finally {
        rmSync(keeperState(), { force: true });
        rmSync(dir, { recursive: true, force: true });
      }
    });
    it("a checker whose runtime directory lacks a credential its unit names fails, pointing at the credstore", () => {
      const f = repo.S("/run/credentials/pow-oracle-key@b.service/oracle-signer-b-key");
      const keep = readFileSync(f);
      rmSync(f);
      try {
        const r = fails();
        assert.match(
          r.output,
          /pow-oracle-key@b\.service: its running process lacks credentials its unit names: oracle-signer-b-key \(is the file in \/etc\/credstore\?/,
        );
        assert.doesNotMatch(r.output, /lacks credentials[^\n]*a removed drop-in/);
      } finally {
        writeFileSync(f, keep);
      }
    });
    it("a failed listing of a runtime credential directory fails", () => {
      failsWith(
        { STUB_CRED_LS_FAIL: "1" },
        /pow-oracle-signer@a\.service: its runtime credentials cannot be listed/,
      );
    });

    // the scan of the other units on the host: a configuration check against setup mistakes, not a defence against root
    const foreign = (entry: string, re: RegExp): void => {
      failsWith({ STUB_EXTRA_UNITS: entry }, re);
    };
    it("an unrelated ACTIVE unit that loads meteofrance-apikey fails", () => {
      foreign(
        "other.service|||load:meteofrance-apikey",
        /a unit outside this system loads one of its credentials: other\.service \(meteofrance-apikey\)/,
      );
    });
    it("an unrelated unit that loads an oracle token, an oracle key or keeper-key fails", () => {
      for (const id of ["oracle-ipc-token-b", "oracle-signer-c-key", "keeper-key"])
        foreign(`other.service|||load:${id}`, new RegExp(`other\\.service \\(${id}\\)`));
    });
    it("an ACTIVE unit described `[systemd-run] ...` holding meteofrance-apikey fails (a transient unit has no file)", () => {
      foreign(
        "run-p7.service|[systemd-run] probe|active|load:meteofrance-apikey",
        /run-p7\.service \(meteofrance-apikey\)/,
      );
    });
    it("a path into the credstore at our ids fails: x:/etc/credstore/meteofrance-apikey", () => {
      foreign(
        "x.service|||load:x:/etc/credstore/meteofrance-apikey",
        /x\.service \(path \/etc\/credstore\/meteofrance-apikey\)/,
      );
    });
    it("a bare /etc/credstore directory path fails: x:/etc/credstore", () => {
      foreign("x.service|||load:x:/etc/credstore", /x\.service \(path \/etc\/credstore\)/);
    });
    it("an ImportCredential glob that matches our ids fails: meteofrance-*", () => {
      foreign("x.service|||import:meteofrance-*", /x\.service \(ImportCredential meteofrance-\*\)/);
    });
    it("an ImportCredentialEx glob that matches our ids fails: oracle-*", () => {
      foreign("x.service|||importex:oracle-*", /x\.service \(ImportCredentialEx oracle-\*\)/);
    });
    it("a .mount unit with keeper-key fails (every loaded unit type is read)", () => {
      foreign("data.mount|||load:keeper-key", /data\.mount \(keeper-key\)/);
    });
    it("an unrelated unit with some other credential, or an unrelated glob, passes", () => {
      assertOk(
        run(repo, ["verify"], {
          STUB_EXTRA_UNITS: "other.service|||load:its-own-secret,glob.service|||import:other-*",
        }),
      );
    });
    // ---- round 9
    const r9ok = (extra: string): void => {
      assertOk(run(repo, ["verify"], { STUB_EXTRA_UNITS: extra }));
    };
    it("r9: an INACTIVE unit (a timer or socket starts it later) that names the key fails", () => {
      foreign(
        "foo.service||inactive|load:meteofrance-apikey",
        /foo\.service \(meteofrance-apikey\)/,
      );
    });
    it("r9: a FAILED `[systemd-run]` unit that names the key fails (every ActiveState is scanned)", () => {
      foreign(
        "run-p9.service|[systemd-run] y|failed|load:meteofrance-apikey",
        /run-p9\.service \(meteofrance-apikey\)/,
      );
    });
    it("r9: a non-absolute LoadCredential path is a credential NAME looked up in the stores: (MF_KEY, meteofrance-apikey) fails", () => {
      foreign(
        "x.service|||load:MF_KEY:meteofrance-apikey",
        /x\.service \(path meteofrance-apikey\)/,
      );
    });
    it("r9: a path with `..` segments that resolves into the store fails", () => {
      foreign(
        "x.service|||load:x:/etc/foo/../credstore/./keeper-key",
        /x\.service \(path \/etc\/foo\/\.\.\/credstore\/\.\/keeper-key\)/,
      );
    });
    it("r9: a path into /usr/lib/credstore, /run/credstore or /run/credentials fails", () => {
      for (const root of ["/usr/lib/credstore", "/run/credstore", "/run/credentials/foo.service"])
        foreign(
          `x.service|||load:x:${root}/anything`,
          new RegExp(`x\\.service \\(path ${root.replace(/\//g, "\\/")}\\/anything\\)`),
        );
    });
    it("r9: a path that is a PARENT of a credential store fails (/etc)", () => {
      foreign(
        "x.service|||load:x:/etc",
        /x\.service \(path \/etc \(a parent of \/etc\/credstore\)\)/,
      );
    });
    it("r9: a LoadCredentialEncrypted of our id, or of a path into the encrypted store, fails", () => {
      foreign("y.service|||loadenc:meteofrance-apikey", /y\.service \(meteofrance-apikey\)/);
      foreign(
        "y.service|||loadenc:z:/etc/credstore.encrypted/z",
        /y\.service \(path \/etc\/credstore\.encrypted\/z\)/,
      );
    });
    it("r9: other paths pass: a sibling of the store, an unrelated file", () => {
      r9ok("x.service|||load:y:/etc/credstore-other/y,z.service|||load:z:/var/lib/z");
    });
    it("r9: ImportCredential globs `*`, `?eeper-key` and `[jk]eeper-key` match keeper-key and fail; `keeper` matches nothing", () => {
      for (const g of ["*", "?eeper-key", "[jk]eeper-key"])
        foreign(
          `x.service|||import:${g}`,
          new RegExp(`x\\.service \\(ImportCredential ${g.replace(/[*?[\]]/g, "\\$&")}\\)`),
        );
      r9ok("x.service|||import:keeper");
    });
    it("r9: the foreign scan fails closed in its OWN words: an unreadable unit list, an unreadable property", () => {
      failsWith(
        { STUB_LISTUNITS_FAIL: "1" },
        /a unit outside this system loads one of its credentials: \(the unit list could not be read\)/,
      );
      failsWith(
        { STUB_PROP_FAIL_UNIT: "x.service", STUB_EXTRA_UNITS: "x.service|||load:y" },
        /a unit outside this system loads one of its credentials: x\.service \(LoadCredential could not be read\)/,
      );
    });
    it("r9: one of our credentials in the runtime directory of a unit outside the system fails (names only)", () => {
      const dir = credDir("bar.service");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "meteofrance-apikey"), "x");
      try {
        failsWith(
          {},
          /a unit outside this system holds one of its credentials at runtime: bar\.service \(runtime credential meteofrance-apikey\)/,
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
    it("r9: a foreign runtime directory with a credential of its own passes", () => {
      const dir = credDir("bar.service");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "its-own-secret"), "x");
      try {
        assertOk(run(repo, ["verify"]));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
    it("r9: an ACTIVE recorder that names no credential, whose existing runtime directory cannot be listed, fails", () => {
      withRecorder(SERVICE_TEXT, () => {
        mkdirSync(credDir(REC), { recursive: true });
        try {
          failsWith(
            { STUB_CRED_LS_FAIL: "1" },
            /pow-display-recorder\.service: its runtime credentials cannot be listed/,
          );
        } finally {
          rmSync(credDir(REC), { recursive: true, force: true });
        }
      });
    });
    it("r9: an ACTIVATING keeper with no runtime directory says so with its SubState, not `check /etc/credstore`", () => {
      writeFileSync(keeperState(), "activating");
      try {
        const r = fails();
        assert.match(
          r.output,
          /pow-keeper\.service: its runtime credential directory does not exist \(ActiveState activating, SubState auto-restart\)/,
        );
        assert.doesNotMatch(r.output, /pow-keeper\.service: [^\n]*is the file in \/etc\/credstore/);
      } finally {
        rmSync(keeperState(), { force: true });
      }
    });
    it("r9: an ACTIVE checker whose runtime directory is gone says it lacks its credential, with the states", () => {
      const dir = credDir("pow-oracle-key@b.service");
      const f = join(dir, "oracle-signer-b-key");
      const keep = readFileSync(f);
      rmSync(dir, { recursive: true });
      try {
        failsWith(
          {},
          /pow-oracle-key@b\.service: its running process lacks credentials its unit names: oracle-signer-b-key \(ActiveState active, SubState running; its runtime directory does not exist/,
        );
      } finally {
        mkdirSync(dir, { recursive: true });
        writeFileSync(f, keep);
      }
    });
    it("busctl unavailable fails (fail closed)", () => {
      failsWith({ STUB_BUSCTL_FAIL: "1" }, /busctl failed|could not be read/);
    });
    it("an indented, spaced `ImportCredential = x` line in an installed unit is refused (the normalised text is checked)", () => {
      const f = unit("pow-oracle-signer@.service");
      withEdit(f, addToService("  ImportCredential = foo"), () => {
        repo.stub("systemctl", ["daemon-reload"]);
        const r = fails();
        assert.match(
          r.output,
          /has an ImportCredential=, LoadCredentialEncrypted=, SetCredential=/,
        );
      });
      repo.stub("systemctl", ["daemon-reload"]);
      repo.stub("systemctl", ["restart", "pow-oracle-signer@a.service"]);
      writeHealth(repo, "a");
    });
  });

  it("verify --market 7 prints each signer's cached observation (display only)", () => {
    const r = run(repo, ["verify", "--market", "7"]);
    assertOk(r);
    assert.equal(
      (r.output.match(/412/g) ?? []).length >= 3,
      true,
      `observation of market 7 not printed for a, b and c\n${show(r)}`,
    );
  });
});

// ---------------------------------------------------------------- stop

describe("stop", () => {
  it("keeper on none: does NOT run the keeper installer; stops the checkers, the key holders and their sockets", () => {
    const repo = installed();
    const r = run(repo, ["stop"], {}, { trace: true });
    assertOk(r);
    assert.deepEqual(keeperInstallerCalls(r), []);
    for (const i of INSTANCES) {
      assert.notEqual(unitState(repo, "signer", i), "active", `checker ${i} still running`);
      assert.notEqual(
        unitState(repo, "signersock", i),
        "active",
        `checker socket ${i} still listening`,
      );
      assert.notEqual(unitState(repo, "key", i), "active", `key holder ${i} still running`);
      assert.notEqual(unitState(repo, "keysock", i), "active", `key socket ${i} still listening`);
    }
    assert.deepEqual(keysTouched(r), []);
  });

  it("keeper on signers: switches it to none FIRST (and says so), then stops", () => {
    const repo = installed();
    setKeeperSigners(repo);
    assert.equal(keeperMode(repo), "signers");
    const r = run(repo, ["stop"]);
    assertOk(r);
    assertKeeperRenderedNone(repo, r);
    const ki = r.calls.findIndex(
      (c) =>
        c.cmd === "systemctl" &&
        /restart/.test(c.args.join(" ")) &&
        c.args.some((a) => /^pow-keeper/.test(a)),
    );
    const firstStop = r.calls.findIndex(
      (c) =>
        c.cmd === "systemctl" &&
        c.args.some((a) => a === "stop") &&
        c.args.some((a) => a.startsWith("pow-oracle-")),
    );
    assert.ok(firstStop > ki, "an oracle unit was stopped before the keeper was switched to none");
    assert.match(r.output, /keeper/i);
    assert.equal(keeperMode(repo), "none");
    for (const i of INSTANCES) {
      assert.notEqual(unitState(repo, "signer", i), "active");
      assert.notEqual(unitState(repo, "key", i), "active");
    }
  });

  it("audit: keeper on signers and the switch to none FAILS: still stops every checker and key holder, exits 1 with the reason", () => {
    const repo = installed();
    setKeeperSigners(repo);
    const r = run(repo, ["stop"], { STUB_KEEPER_RESTART_EXIT: "1" });
    assertRefused(r, /keeper/i);
    assert.equal(r.status, 1, show(r));
    for (const i of INSTANCES)
      for (const k of ["signer", "key", "signersock", "keysock"] as const)
        assert.notEqual(
          unitState(repo, k, i),
          "active",
          `${k} ${i} still running after a failed switch`,
        );
  });
});

// ---------------------------------------------------------------- guardrails

describe("guardrail: only creds --oracle-keys --confirm touches keys/oracle-*; nothing else runs the keeper installer", () => {
  let repo: OracleRepo;
  let keeperUnit: string;
  before(() => {
    repo = buildOracleRepo();
  });
  const steps: [string, string[]][] = [
    ["check", ["check"]],
    ["creds (tokens)", ["creds"]],
  ];
  for (const [label, args] of steps) {
    it(label, () => {
      keeperUnit = read(repo.sys.keeperUnit);
      const r = run(repo, args, {}, { trace: true });
      assertOk(r);
      assert.deepEqual(keysTouched(r), [], `${label} touched keys/oracle-*`);
      assert.deepEqual(keeperInstallerCalls(r), []);
      assert.equal(read(repo.sys.keeperUnit), keeperUnit);
    });
  }
  it("install, status, verify, reset-keyd --confirm, stop", () => {
    assertOk(run(repo, ["creds", "--oracle-keys", "--confirm"]));
    const env = read(repo.sys.keeperEnv);
    keeperUnit = read(repo.sys.keeperUnit);
    for (const args of [
      ["install"],
      ["status"],
      ["verify"],
      ["reset-keyd", "--confirm"],
      ["stop"],
    ]) {
      const r = run(repo, args, {}, { trace: true });
      assertOk(r);
      assert.deepEqual(keysTouched(r), [], `${args.join(" ")} touched keys/oracle-*`);
      assert.deepEqual(keeperInstallerCalls(r), [], `${args.join(" ")} ran the keeper installer`);
      assert.equal(
        read(repo.sys.keeperUnit),
        keeperUnit,
        `${args.join(" ")} changed the keeper unit`,
      );
      assert.equal(read(repo.sys.keeperEnv), env, `${args.join(" ")} changed the keeper env`);
    }
  });
});
