// scripts/devnet-services-system.sh install --observation none|signers (docs/services.md §5, milestone S; called
// only by devnet-oracle-system.sh switch-keeper, docs/oracle.md §19.5). Run in the same fake repo as
// review3-scripts.test.ts (helpers/fake-repo.ts). No sudo, no systemd, no network, no real .env or keys.
//
// Spec: `none` (the default, and a plain `install`) is unchanged. `signers` renders the keeper unit with these lines
// added right after `LoadCredential=keeper-key` (a rendered unit, never a drop-in): SupplementaryGroups=pow-oracle-ipc,
// LoadCredential=oracle-ipc-token-a|b|c, and Environment= lines KEEPER_OBSERVATION_SOURCE=signers,
// KEEPER_SIGNERS=a=/run/pow-oracle/signer-a.sock,b=…,c=…, KEEPER_SIGNER_TOKENS=a=%d/oracle-ipc-token-a,b=…,c=….
// keeper.env is unchanged; the unit names no oracle-signer-* credential. The preflight refuses unless
// KEEPER_ORACLE_KEYPAIRS is unset, the three token credentials exist, sysusers.d/pow-oracle.conf exists and the
// checker socket unit is installed.
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  FAKE_RPC_URL,
  SOURCE_ROOT,
  buildFakeRepo,
  type FakeRepo,
  type RunResult,
} from "../helpers/fake-repo.ts";

const SYS = "devnet-services-system.sh";
const KEEPER = "pow-keeper.service";
const show = (r: RunResult) =>
  `exit ${String(r.status)}\n--- output\n${r.output}\n--- calls\n${r.calls.map((c) => `  ${c.cmd} ${c.args.join(" ")}`).join("\n")}`;
function assertOk(r: RunResult): void {
  assert.equal(r.signal, null, show(r));
  assert.equal(r.status, 0, show(r));
}
function assertRefused(r: RunResult): void {
  assert.equal(r.signal, null, show(r));
  assert.ok(r.status !== null && r.status !== 0, `expected a refusal\n${show(r)}`);
  assert.doesNotMatch(
    r.output,
    /absolute path to a stubbed command|unprefixed system path/,
    show(r),
  );
}
const read = (p: string) => readFileSync(p, "utf8");
const srcUnit = () => read(join(SOURCE_ROOT, "services/systemd/system", KEEPER));
const unitOf = (repo: FakeRepo) => read(join(repo.sys.units, KEEPER));
const unq = (l: string) => l.replace(/^Environment="(.*)"$/, "Environment=$1");

const ADDED = [
  "SupplementaryGroups=pow-oracle-ipc",
  "LoadCredential=oracle-ipc-token-a",
  "LoadCredential=oracle-ipc-token-b",
  "LoadCredential=oracle-ipc-token-c",
  "Environment=KEEPER_OBSERVATION_SOURCE=signers",
  "Environment=KEEPER_SIGNERS=a=/run/pow-oracle/signer-a.sock,b=/run/pow-oracle/signer-b.sock,c=/run/pow-oracle/signer-c.sock",
  "Environment=KEEPER_SIGNER_TOKENS=a=%d/oracle-ipc-token-a,b=%d/oracle-ipc-token-b,c=%d/oracle-ipc-token-c",
];

/** The oracle side that `signers` needs: tokens, sysusers.d/pow-oracle.conf, the checker socket unit. */
function oracleReady(repo: FakeRepo, skip: "" | "token" | "sysusers" | "socket" = ""): void {
  mkdirSync(repo.sys.credstore, { recursive: true, mode: 0o700 });
  for (const i of ["a", "b", "c"])
    if (!(skip === "token" && i === "b"))
      writeFileSync(join(repo.sys.credstore, `oracle-ipc-token-${i}`), `${"0f".repeat(32)}\n`, {
        mode: 0o400,
      });
  if (skip !== "sysusers") {
    mkdirSync(join(repo.sysRoot, "etc/sysusers.d"), { recursive: true });
    writeFileSync(join(repo.sysRoot, "etc/sysusers.d/pow-oracle.conf"), "g pow-oracle-ipc -\n");
  }
  if (skip !== "socket") {
    mkdirSync(repo.sys.units, { recursive: true });
    writeFileSync(
      join(repo.sys.units, "pow-oracle-signer@.socket"),
      read(join(SOURCE_ROOT, "services/systemd/system/pow-oracle-signer@.socket")),
    );
  }
}
const fullEnv = [`RPC_URL=${FAKE_RPC_URL}`];
/**
 * Audit ruling: `--observation signers` needs a root-owned one-shot /run/pow-oracle/switch-keeper.ok, younger than
 * 10 minutes, naming the current release; only devnet-oracle-system.sh switch-keeper writes it.
 * SWITCH_OK_CONTENT is the content switch-keeper writes (see the note in the report: format taken from the writer).
 */
const SWITCH_OK = "run/pow-oracle/switch-keeper.ok";
/** What switch-keeper writes: `release=<git HEAD>` (scripts/devnet-oracle-system.sh, the writer). */
const SWITCH_OK_CONTENT = (repo: FakeRepo): string => `release=${gitHead(repo)}\n`;
function gitHead(repo: FakeRepo): string {
  const r = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: repo.root,
    encoding: "utf8",
    env: gitSafeEnv(),
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}
/**
 * The fake repo as the real checkout is for this rule: a git repo (the release is git HEAD), and a `stat` that, like a
 * real host, reports files under POW_SYS_ROOT as root-owned (the test user cannot chown; anything sudo writes there is
 * root's). STUB_STAT_OWNER=<uid:gid> overrides that owner (a file not written by root).
 */
function fakeRepo(): FakeRepo {
  const repo = buildFakeRepo({ env: fullEnv });
  for (const a of [
    ["init", "-q", "-b", "main"],
    ["add", "-A"],
    ["commit", "-q", "-m", "fake"],
  ]) {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], {
      cwd: repo.root,
      encoding: "utf8",
      env: gitSafeEnv(),
    });
    assert.equal(r.status, 0, r.stderr);
  }
  writeFileSync(
    join(repo.stubBin, "stat"),
    `#!/bin/bash
sys=0; for a in "$@"; do case "$a" in "$POW_SYS_ROOT"/*) [ -n "$POW_SYS_ROOT" ] && sys=1 ;; esac; done
[ "$sys" = 1 ] || exec /usr/bin/stat "$@"
own="\${STUB_STAT_OWNER:-0:0}"; u="\${own%%:*}"; g="\${own#*:}"
out=()
while [ $# -gt 0 ]; do
  case "$1" in
    -c|--format|--printf) f="$2"; f="\${f//%u/$u}"; f="\${f//%g/$g}"
      [ "$u" = 0 ] && f="\${f//%U/root}"; [ "$g" = 0 ] && f="\${f//%G/root}"
      out+=("$1" "$f"); shift 2 ;;
    *) out+=("$1"); shift ;;
  esac
done
exec /usr/bin/stat "\${out[@]}"
`,
    { mode: 0o755 },
  );
  return repo;
}
function writeSwitchOk(repo: FakeRepo, ageMin = 0): string {
  const p = join(repo.sysRoot, SWITCH_OK);
  mkdirSync(join(repo.sysRoot, "run/pow-oracle"), { recursive: true });
  writeFileSync(p, SWITCH_OK_CONTENT(repo), { mode: 0o600 });
  const t = new Date(Date.now() - ageMin * 60_000);
  utimesSync(p, t, t);
  return p;
}
const noDropIns = (repo: FakeRepo) =>
  readdirSync(repo.sys.units).filter((f) => f.startsWith("pow-keeper") && f.endsWith(".d"));
const keeperEnv = (repo: FakeRepo) => read(join(repo.sys.etc, "keeper.env"));

describe("devnet-services-system.sh install --observation", () => {
  it("default (plain install) and --observation none: the keeper unit is the repo unit, byte for byte", () => {
    const repo = fakeRepo();
    assertOk(repo.run(SYS, ["install"]));
    assert.equal(unitOf(repo), srcUnit());
    const repo2 = fakeRepo();
    assertOk(repo2.run(SYS, ["install", "--observation", "none"]));
    assert.equal(unitOf(repo2), srcUnit());
    assert.equal(keeperEnv(repo2), keeperEnv(repo));
  });

  it("signers: exactly the seven lines, right after LoadCredential=keeper-key; no drop-in; keeper.env unchanged", () => {
    const plain = fakeRepo();
    assertOk(plain.run(SYS, ["install"]));
    const repo = fakeRepo();
    oracleReady(repo);
    writeSwitchOk(repo);
    const r = repo.run(SYS, ["install", "--observation", "signers"]);
    assertOk(r);
    const got = unitOf(repo).split("\n");
    const src = srcUnit().split("\n");
    const at = src.findIndex((l) => l.trim() === "LoadCredential=keeper-key");
    assert.ok(at >= 0, "the repo keeper unit has no LoadCredential=keeper-key line");
    assert.deepEqual(
      got.slice(0, at + 1),
      src.slice(0, at + 1),
      "lines before the insertion changed",
    );
    const added = got.slice(at + 1, at + 1 + ADDED.length).map((l) => unq(l.trim()));
    assert.deepEqual(
      [...added].sort(),
      [...ADDED].sort(),
      `inserted lines differ\n${got.join("\n")}`,
    );
    assert.deepEqual(
      got.slice(at + 1 + ADDED.length),
      src.slice(at + 1),
      "lines after the insertion changed",
    );
    assert.doesNotMatch(
      unitOf(repo),
      /oracle-signer-/,
      "the keeper unit names an oracle-signer-* credential",
    );
    assert.deepEqual(noDropIns(repo), [], "a drop-in was written");
    assert.equal(keeperEnv(repo), keeperEnv(plain), "keeper.env changed");
    assert.doesNotMatch(keeperEnv(repo), /KEEPER_(OBSERVATION_SOURCE|SIGNERS|SIGNER_TOKENS)/);
    assert.equal(
      read(join(repo.sys.units, "pow-faucet.service")),
      read(join(SOURCE_ROOT, "services/systemd/system/pow-faucet.service")),
    );
  });

  it("signers, then none: back to the repo unit byte for byte", () => {
    const repo = fakeRepo();
    oracleReady(repo);
    writeSwitchOk(repo);
    assertOk(repo.run(SYS, ["install", "--observation", "signers"]));
    assertOk(repo.run(SYS, ["install", "--observation", "none"]));
    assert.equal(unitOf(repo), srcUnit());
  });

  for (const [label, skip] of [
    ["a token credential is missing", "token"],
    ["sysusers.d/pow-oracle.conf is missing", "sysusers"],
    ["the checker socket unit is not installed", "socket"],
  ] as const) {
    it(`signers refuses when ${label}; nothing installed`, () => {
      const repo = fakeRepo();
      oracleReady(repo, skip);
      writeSwitchOk(repo);
      assertRefused(repo.run(SYS, ["install", "--observation", "signers"]));
      assert.ok(
        !existsSync(join(repo.sys.units, KEEPER)),
        "the keeper unit was written on a refusal",
      );
      assert.ok(!existsSync(repo.sys.opt), "a release was installed on a refusal");
    });
  }

  it("signers refuses when KEEPER_ORACLE_KEYPAIRS is set; an installed keeper unit is left as it was", () => {
    const repo = fakeRepo();
    assertOk(repo.run(SYS, ["install"]));
    oracleReady(repo);
    repo.writeDotEnv([...fullEnv, "KEEPER_ORACLE_KEYPAIRS=keys/oracle-1.json,keys/oracle-2.json"]);
    writeSwitchOk(repo);
    assertRefused(repo.run(SYS, ["install", "--observation", "signers"]));
    assert.equal(unitOf(repo), srcUnit());
  });

  for (const args of [
    ["install", "--observation"],
    ["install", "--observation", "bogus"],
    ["install", "--observation", "SIGNERS"],
  ]) {
    it(`refuses ${JSON.stringify(args)} before anything is written`, () => {
      const repo = fakeRepo();
      oracleReady(repo);
      assertRefused(repo.run(SYS, args));
      assert.ok(!existsSync(join(repo.sys.units, KEEPER)));
    });
  }

  it("the token credentials are only named, never read or printed", () => {
    const repo = fakeRepo();
    oracleReady(repo);
    writeSwitchOk(repo);
    const r = repo.run(SYS, ["install", "--observation", "signers"]);
    assertOk(r);
    assert.ok(!r.output.includes("0f".repeat(32)), "a token was printed");
    assert.ok(
      !existsSync(join(repo.sys.etc, "keeper.env")) || !keeperEnv(repo).includes("0f".repeat(32)),
    );
  });

  // ---------------------------------------------------------------- audit: the one-shot switch-keeper.ok
  it("audit: signers called directly, WITHOUT /run/pow-oracle/switch-keeper.ok: refused, keeper unit untouched", () => {
    const repo = fakeRepo();
    assertOk(repo.run(SYS, ["install"]));
    oracleReady(repo);
    assertRefused(repo.run(SYS, ["install", "--observation", "signers"]));
    assert.equal(unitOf(repo), srcUnit());
  });

  it("audit: a switch-keeper.ok older than 10 minutes is refused (and the unit is untouched)", () => {
    const repo = fakeRepo();
    assertOk(repo.run(SYS, ["install"]));
    oracleReady(repo);
    writeSwitchOk(repo, 11);
    assertRefused(repo.run(SYS, ["install", "--observation", "signers"]));
    assert.equal(unitOf(repo), srcUnit());
  });

  it("audit: with a fresh one it proceeds and deletes the file (one-shot: a second signers run is refused)", () => {
    const repo = fakeRepo();
    oracleReady(repo);
    const ok = writeSwitchOk(repo);
    assertOk(repo.run(SYS, ["install", "--observation", "signers"]));
    assert.ok(!existsSync(ok), "switch-keeper.ok not deleted on use");
    assert.match(unitOf(repo), /^Environment="?KEEPER_OBSERVATION_SOURCE=signers"?$/m);
    assertRefused(repo.run(SYS, ["install", "--observation", "signers"]));
  });

  it("audit: a plain install (no --observation) keeps the installed signers mode, and needs no one-shot file", () => {
    const repo = fakeRepo();
    oracleReady(repo);
    writeSwitchOk(repo);
    assertOk(repo.run(SYS, ["install", "--observation", "signers"]));
    const signersUnit = unitOf(repo);
    assertOk(repo.run(SYS, ["install"]));
    assert.equal(
      unitOf(repo),
      signersUnit,
      "a plain install changed the keeper's observation mode",
    );
  });

  it("audit: a plain install on a keeper in mode none stays none", () => {
    const repo = fakeRepo();
    assertOk(repo.run(SYS, ["install"]));
    assertOk(repo.run(SYS, ["install"]));
    assert.equal(unitOf(repo), srcUnit());
  });

  it("audit: a switch-keeper.ok naming another release is refused", () => {
    const repo = fakeRepo();
    oracleReady(repo);
    const ok = writeSwitchOk(repo);
    writeFileSync(ok, `release=${"0".repeat(40)}\n`, { mode: 0o600 });
    assertRefused(repo.run(SYS, ["install", "--observation", "signers"]));
    assert.ok(!existsSync(join(repo.sys.units, KEEPER)));
  });

  it("audit: a switch-keeper.ok not owned by root (anyone could have written it) is refused", () => {
    const repo = fakeRepo();
    oracleReady(repo);
    writeSwitchOk(repo);
    assertRefused(
      repo.run(SYS, ["install", "--observation", "signers"], { STUB_STAT_OWNER: "1000:1000" }),
    );
    assert.ok(!existsSync(join(repo.sys.units, KEEPER)));
  });

  it("audit: a switch-keeper.ok that is not 0600 is refused", () => {
    const repo = fakeRepo();
    oracleReady(repo);
    const ok = writeSwitchOk(repo);
    chmodSync(ok, 0o644);
    assertRefused(repo.run(SYS, ["install", "--observation", "signers"]));
    assert.ok(!existsSync(join(repo.sys.units, KEEPER)));
  });

  it("audit: the one-shot file is deleted on read even when it is refused", () => {
    const repo = fakeRepo();
    oracleReady(repo);
    const ok = writeSwitchOk(repo, 11);
    assertRefused(repo.run(SYS, ["install", "--observation", "signers"]));
    assert.ok(!existsSync(ok), "a refused switch-keeper.ok was left in place");
  });

  // ---------------------------------------------------------------- --observation none --unit-only (the way back)
  function onSigners(): FakeRepo {
    const repo = fakeRepo();
    oracleReady(repo);
    writeSwitchOk(repo);
    assertOk(repo.run(SYS, ["install", "--observation", "signers"]));
    return repo;
  }
  const unitOnly = ["install", "--observation", "none", "--unit-only"];

  it("--unit-only: re-renders only the keeper unit for none (no signers lines), reloads and restarts it; no build", () => {
    const repo = onSigners();
    const opt = readdirSync(repo.sys.opt).sort();
    const faucet = read(join(repo.sys.units, "pow-faucet.service"));
    const env = keeperEnv(repo);
    repo.clearCalls();
    const r = repo.run(SYS, unitOnly);
    assertOk(r);
    const strip = (t: string) =>
      t
        .split("\n")
        .filter((l) => !/^Environment="?KEEPER_OBSERVATION_SOURCE=none"?$/.test(l.trim()))
        .join("\n");
    assert.equal(strip(unitOf(repo)), strip(srcUnit()));
    assert.doesNotMatch(unitOf(repo), /pow-oracle-ipc|oracle-ipc-token-|KEEPER_SIGNERS/);
    assert.equal(
      read(join(repo.sys.units, "pow-faucet.service")),
      faucet,
      "the faucet unit changed",
    );
    assert.equal(keeperEnv(repo), env, "keeper.env changed");
    assert.deepEqual(readdirSync(repo.sys.opt).sort(), opt);
    assert.deepEqual(
      r.calls.filter((c) => c.cmd === "npm"),
      [],
      "--unit-only built something",
    );
    const sc = r.calls
      .filter((c) => c.cmd === "systemctl")
      .map((c) => c.args.filter((a) => !a.startsWith("-")));
    const reload = sc.findIndex((x) => x[0] === "daemon-reload");
    const restart = sc.findIndex(
      (x) => x[0] === "restart" && x.some((u) => /^pow-keeper(\.service)?$/.test(u)),
    );
    assert.ok(reload >= 0 && restart > reload, `no daemon-reload then keeper restart\n${show(r)}`);
    assert.ok(
      !sc.some(
        (x) =>
          ["restart", "start", "stop"].includes(x[0] ?? "") && x.some((u) => /pow-faucet/.test(u)),
      ),
      "--unit-only touched the faucet",
    );
    assert.deepEqual(noDropIns(repo), []);
  });

  it("--unit-only works with keys/keeper.json missing and needs no switch-keeper.ok", () => {
    const repo = onSigners();
    rmSync(repo.keys.keeper.path);
    assertOk(repo.run(SYS, unitOnly));
    assert.doesNotMatch(unitOf(repo), /KEEPER_OBSERVATION_SOURCE=signers/);
  });

  it("--unit-only: the keeper does not stay up -> the old (signers) unit is back, exit non-zero", () => {
    const repo = onSigners();
    const before = unitOf(repo);
    const r = repo.run(SYS, unitOnly, { STUB_IS_ACTIVE_KEEPER: "3" });
    assertRefused(r);
    assert.equal(unitOf(repo), before, "the old keeper unit was not restored");
  });
});

/**
 * The environment for a git child process that must act on the fake repo in its cwd, never on the real one: the
 * pre-commit hook exports GIT_DIR, GIT_INDEX_FILE and friends, and an inherited GIT_DIR makes `git commit` in a temp
 * directory commit into the repository being committed to.
 */
function gitSafeEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
}
