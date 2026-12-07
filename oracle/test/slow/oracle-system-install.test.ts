// Slow suite: not in the pre-commit unit run; `npm run test:slow` (the hook runs it when installer files change).
// scripts/devnet-oracle-system.sh install (docs/oracle.md §19.5; §19.7b 15: the key holder runs from SOURCE, staged
// from `git archive HEAD` and checked against the committed oracle/src/keyd/FILES.sha256, release deps with
// `npm ci --ignore-scripts`; 17: LimitCORE=0; 18: EnvironmentFile /etc/pow-markets/oracle-signer-%i.env): the
// allowlist, env files, sysusers/tmpfiles, units, health (two polls, timestamp after stop), rollback, G5.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { sudoTarget } from "../../../services/common/test/helpers/fake-repo.ts";
import {
  CLOSURE_PACKAGES,
  IDX,
  INSTANCES,
  KEYD_FILES,
  ORACLE_UNIT_FILES,
  RELEASE_LINE,
  SIGNER_CLOSURE,
  FAKE_RPC_URL,
  DOTENV_MARKER,
  allOracleStates,
  buildOracleRepo,
  createdGroups,
  filesSha256,
  keydSource,
  ownerOf,
  snapshot,
  walk,
  type OracleRepo,
  type RunResult,
  disposeRepos,
} from "../helpers/oracle-install.ts";
import {
  assertNothingInstalled,
  assertOk,
  assertRefused,
  by,
  keeperInstallerCalls,
  keysTouched,
  mode,
  read,
  run,
  show,
  sudoBase,
  withCredentials,
} from "../helpers/oracle-install-asserts.ts";

const MAIN = "oracle/dist/oracle/src/signer/main.js";
const KEYD_DIR = "oracle/src/keyd";
const ALLOW = [
  /^node\//,
  /^oracle\/package\.json$/,
  /^services\/package\.json$/,
  /(^|\/)node_modules\//,
  /^oracle\/dist\/(oracle|services)\/.+\.js$/,
  /^oracle\/src\/keyd\/[a-z-]+\.ts$/,
  /^oracle\/src\/keyd\/FILES\.sha256$/,
  /^oracle\/sources\.yaml$/,
  /^oracle\/sources\.lock\.json$/,
  /^config\/devnet\.json$/,
  /^target\/idl\/pow_markets\.json$/,
];
const svc = (k: "signer" | "key", i: string) => `pow-oracle-${k}@${i}.service`;
const sock = (k: "signer" | "key", i: string) => `pow-oracle-${k}@${i}.socket`;
function envOf(p: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const l of read(p).split("\n")) {
    if (l.trim() === "" || l.startsWith("#")) continue;
    const i = l.indexOf("=");
    assert.ok(i > 0, `bad env line in ${p}: ${l}`);
    m.set(l.slice(0, i), l.slice(i + 1));
  }
  return m;
}
const ready = (): OracleRepo => {
  const repo = buildOracleRepo();
  withCredentials(repo);
  return repo;
};
const allActive = (repo: OracleRepo) => {
  Object.entries(allOracleStates(repo)).forEach(([k, v]) => {
    assert.equal(v, "active", `${k} is ${v}`);
  });
};
const sysctlWords = (r: RunResult) =>
  by(r.calls, "systemctl").map((c) => c.args.filter((a) => !a.startsWith("-")));
function bumpRelease(repo: OracleRepo): Record<string, string> {
  const p = join(repo.root, "oracle/src/signer/main.ts");
  writeFileSync(p, read(p).replace(RELEASE_LINE("v1"), RELEASE_LINE("v2")));
  repo.commit("v2");
  return {
    STUB_FAULT_WHEN_FILE: join(repo.sys.opt, MAIN),
    STUB_FAULT_WHEN_TEXT: RELEASE_LINE("v2"),
  };
}

// ---------------------------------------------------------------- preconditions

// Fake roots live on disk (oracle/test/helpers/tmp.ts); remove them when this file is done.
after(disposeRepos);

describe("install: refuses unless the six credentials exist", () => {
  it("no credentials at all", () => {
    const repo = buildOracleRepo();
    assertRefused(run(repo, ["install"]));
    assertNothingInstalled(repo);
  });
  it("tokens only (no oracle-signer-*-key)", () => {
    const repo = buildOracleRepo();
    assertOk(run(repo, ["creds"]));
    assertRefused(run(repo, ["install"]));
    assertNothingInstalled(repo);
  });
  it("one token missing", () => {
    const repo = ready();
    rmSync(join(repo.sys.credstore, "oracle-ipc-token-c"));
    assertRefused(run(repo, ["install"]));
    assertNothingInstalled(repo);
  });
});

// ---------------------------------------------------------------- a healthy first install

describe("install: a healthy first install", () => {
  let repo: OracleRepo;
  let r: RunResult;
  let credBefore: Record<string, string>;
  let keeperUnit: string;
  let keeperEnv: string;
  let otherOpt: Record<string, Record<string, string>>;
  before(() => {
    repo = ready();
    credBefore = snapshot(repo.sys.credstore);
    keeperUnit = read(repo.sys.keeperUnit);
    keeperEnv = read(repo.sys.keeperEnv);
    otherOpt = Object.fromEntries(
      ["pow-markets", "pow-web", "pow-inbox", "pow-display"].map((o) => [
        o,
        snapshot(repo.S(`/opt/${o}`)),
      ]),
    );
    // as real npm 7+, the staging npm ci also installs typescript as a peer dependency (@solana/codecs under
    // @solana/spl-token, 2026-12-04 cutover refusal): the installer must drop it, so nothing below finds it shipped
    r = run(repo, ["install"], { STUB_NPM_PEER_TYPESCRIPT: "1" }, { trace: true });
  });

  it("exits 0; all six services and six sockets active, sockets enabled", () => {
    assertOk(r);
    allActive(repo);
    for (const i of INSTANCES)
      for (const k of ["signersock", "keysock"])
        assert.ok(existsSync(`${repo.log}.enabled.${k}_${i}`), `${k}_${i} not enabled`);
  });

  it("builds as the user in oracle/ (npm run build, not through sudo) and ships THAT build", () => {
    const builds = by(r.calls, "npm").filter((c) => c.args[0] === "run" && c.args[1] === "build");
    assert.ok(
      builds.some((c) => c.cwd === join(repo.root, "oracle")),
      "npm run build not run in oracle/",
    );
    assert.ok(!by(r.calls, "sudo").some((c) => sudoBase(c) === "npm"), "npm through sudo");
    assert.match(read(join(repo.sys.opt, MAIN)), /built by npm run build from: \/\/ release v1/);
  });

  it("release dependencies: npm ci --ignore-scripts; no dependency install script ever ran in the release", () => {
    const prod = by(r.calls, "npm").filter(
      (c) =>
        ["ci", "install", "i"].includes(c.args[0] ?? "") &&
        c.args.some((a) => /--omit=dev|--production|--only=prod/.test(a)),
    );
    assert.ok(prod.length > 0, `no production dependency install\n${show(r)}`);
    // Round 2: the build-time `npm ci` (dev dependencies, in the repo) uses --ignore-scripts too.
    for (const c of by(r.calls, "npm").filter((x) =>
      ["ci", "install", "i"].includes(x.args[0] ?? ""),
    ))
      assert.ok(
        c.args.includes("--ignore-scripts"),
        `npm ${c.args.join(" ")} (cwd ${c.cwd}) without --ignore-scripts`,
      );
    assert.deepEqual(r.installScripts, [], "a dependency install script ran (build or release)");
    for (const c of prod)
      assert.ok(
        c.args.includes("--ignore-scripts"),
        `npm ${c.args.join(" ")} without --ignore-scripts`,
      );
  });

  it("the release holds the allowlist only, with every required file", () => {
    const files = walk(repo.sys.opt).filter((e) => e.kind !== "dir");
    for (const e of files)
      assert.ok(
        ALLOW.some((re) => re.test(e.rel)),
        `not allowed in the release: ${e.rel}`,
      );
    for (const f of [
      "node/bin/node",
      ...SIGNER_CLOSURE,
      ...KEYD_FILES.map((k) => `${KEYD_DIR}/${k}`),
      "oracle/sources.yaml",
      "oracle/sources.lock.json",
      "config/devnet.json",
      "target/idl/pow_markets.json",
    ])
      assert.ok(existsSync(join(repo.sys.opt, f)), `${f} missing from the release`);
  });

  it("only the modules signer/main.js really imports: no admin, inbox, display recorder, keeper or dist keyd", () => {
    const dist = walk(join(repo.sys.opt, "oracle/dist"))
      .filter((e) => e.kind !== "dir" && !e.rel.includes("node_modules"))
      .map((e) => `oracle/dist/${e.rel}`)
      .sort();
    assert.deepEqual(dist, [...SIGNER_CLOSURE].sort());
  });

  it("never ships keys/, .env, records, tests, sources of anything but keyd, dev dependencies, or a symlink out", () => {
    for (const e of walk(repo.sys.opt)) {
      assert.ok(
        !/(^|\/)(keys|admin-records|test)(\/|$)|(^|\/)\.env$/.test(e.rel),
        `shipped ${e.rel}`,
      );
      assert.ok(
        !/(^|\/)node_modules\/(typescript|eslint)(\/|$)/.test(e.rel),
        `dev dependency shipped: ${e.rel}`,
      );
      if (e.rel.endsWith(".ts"))
        assert.match(e.rel, /^oracle\/src\/keyd\//, `source shipped: ${e.rel}`);
      if (e.kind === "file") {
        const t = readFileSync(e.abs);
        assert.ok(!t.includes(DOTENV_MARKER), `${e.rel} holds the .env`);
      }
      if (e.kind === "link") {
        const target = resolve(dirname(e.abs), readlinkSync(e.abs));
        assert.ok(
          !relative(repo.sys.opt, target).startsWith(".."),
          `${e.rel} links out of the release`,
        );
      }
    }
  });

  it("every bare package the closure imports resolves inside the release", () => {
    for (const pkg of CLOSURE_PACKAGES) {
      const importers = SIGNER_CLOSURE.filter((f) =>
        read(join(repo.sys.opt, f)).includes(`from "${pkg}"`),
      );
      assert.ok(importers.length > 0, `no closure module imports ${pkg} (stub build changed?)`);
      for (const f of importers) {
        let d = dirname(join(repo.sys.opt, f));
        let found = false;
        while (d.startsWith(repo.sys.opt)) {
          if (existsSync(join(d, "node_modules", pkg, "package.json"))) {
            found = true;
            break;
          }
          d = dirname(d);
        }
        assert.ok(found, `${pkg} does not resolve from ${f} inside the release`);
      }
    }
  });

  it("the key holder's files are the committed (HEAD) sources, .ts only, and its ExecStart path exists", () => {
    const dir = join(repo.sys.opt, KEYD_DIR);
    for (const f of readdirSync(dir))
      assert.ok(/\.ts$|^FILES\.sha256$/.test(f), `keyd release holds ${f}`);
    for (const f of KEYD_FILES)
      assert.equal(read(join(dir, f)), keydSource(f), `${f} differs from HEAD`);
    assert.ok(!existsSync(join(dir, "node_modules")), "node_modules next to keyd");
    const exec =
      /^ExecStart=(.*)$/m.exec(read(join(repo.sys.units, "pow-oracle-key@.service")))?.[1] ?? "";
    for (const w of exec.split(/\s+/).filter((x) => x.startsWith("/opt/pow-oracle/")))
      assert.ok(existsSync(repo.S(w)), `ExecStart path ${w} not in the release`);
  });

  it("the release is root-owned and was copied to /opt/pow-oracle.new first; no .new left", () => {
    assert.ok(!existsSync(repo.sys.optNew));
    assert.equal(ownerOf(repo, repo.sys.opt), "root:root");
    assert.ok(
      by(r.calls, "sudo").some(
        (c) => sudoBase(c) === "mv" && sudoTarget(c).includes(repo.sys.optNew),
      ),
      "no swap from /opt/pow-oracle.new",
    );
  });

  it("checker env files (item 18): oracle-signer-a|b|c.env with RPC_URL from .env, the index, LOG_LEVEL=info; root 0600", () => {
    for (const i of INSTANCES) {
      const p = join(repo.sys.etc, `oracle-signer-${i}.env`);
      const e = envOf(p);
      assert.equal(e.get("RPC_URL"), FAKE_RPC_URL);
      assert.equal(e.get("ORACLE_SIGNER_INDEX"), String(IDX[i]));
      assert.equal(e.get("LOG_LEVEL"), "info");
      for (const k of e.keys())
        assert.ok(!/KEYPAIR|^KEYD_|TOKEN|SECRET/.test(k), `oracle-signer-${i}.env names ${k}`);
      for (const v of e.values())
        assert.ok(
          !/^\s*\[\s*\d/.test(v) &&
            !/^[0-9a-f]{128}$/i.test(v) &&
            !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(v),
          `key-shaped value in oracle-signer-${i}.env`,
        );
      assert.equal(mode(p), 0o600);
      assert.equal(ownerOf(repo, p), "root:root");
    }
  });

  it("key-holder env files: exactly KEYD_INDEX, KEYD_PUBKEY_HEX, KEYD_PROGRAM_ID_HEX, KEYD_CLUSTER from the config", () => {
    for (const i of INSTANCES) {
      const p = join(repo.sys.etc, `oracle-key-${i}.env`);
      const e = envOf(p);
      assert.deepEqual([...e.keys()].sort(), [
        "KEYD_CLUSTER",
        "KEYD_INDEX",
        "KEYD_PROGRAM_ID_HEX",
        "KEYD_PUBKEY_HEX",
      ]);
      assert.equal(e.get("KEYD_INDEX"), String(IDX[i]));
      assert.equal(e.get("KEYD_PUBKEY_HEX"), repo.signers[i].pubHex);
      assert.equal(e.get("KEYD_PROGRAM_ID_HEX"), repo.programIdHex);
      assert.equal(e.get("KEYD_CLUSTER"), "devnet");
      assert.equal(mode(p), 0o600);
    }
  });

  it("env files land atomically: a temp name in /etc/pow-markets, then mv", () => {
    for (const n of INSTANCES.flatMap((i) => [`oracle-signer-${i}.env`, `oracle-key-${i}.env`])) {
      const dest = join(repo.sys.etc, n);
      const mv = by(r.calls, "sudo").find(
        (c) => sudoBase(c) === "mv" && sudoTarget(c).at(-1) === dest,
      );
      assert.ok(mv, `${n} not renamed into place`);
      assert.ok(
        (sudoTarget(mv).at(-2) ?? "").startsWith(repo.sys.etc + "/"),
        `${n} renamed from elsewhere`,
      );
    }
  });

  it("sysusers.d/pow-oracle.conf: the groups pow-oracle-ipc and pow-oracle-key-a|b|c, created", () => {
    const t = read(join(repo.sys.sysusers, "pow-oracle.conf"));
    for (const g of [
      "pow-oracle-ipc",
      "pow-oracle-key-a",
      "pow-oracle-key-b",
      "pow-oracle-key-c",
    ]) {
      assert.match(t, new RegExp(`^g\\s+${g}(\\s|$)`, "m"), `no group line for ${g}`);
      assert.ok(createdGroups(repo).includes(g), `${g} not created`);
    }
  });

  it("tmpfiles.d/pow-oracle.conf: /run/pow-oracle and /run/pow-oracle-key-<i>, 0750 root:<group>, applied", () => {
    const lines = read(join(repo.sys.tmpfiles, "pow-oracle.conf"))
      .split("\n")
      .map((l) => l.trim().split(/\s+/).join(" "))
      .filter((l) => l !== "" && !l.startsWith("#"));
    const want = [
      "d /run/pow-oracle 0750 root pow-oracle-ipc -",
      ...INSTANCES.map((i) => `d /run/pow-oracle-key-${i} 0750 root pow-oracle-key-${i} -`),
    ];
    for (const w of want) assert.ok(lines.includes(w), `tmpfiles line missing: ${w}`);
    for (const [d, g] of [
      ["/run/pow-oracle", "pow-oracle-ipc"],
      ...INSTANCES.map((i) => [`/run/pow-oracle-key-${i}`, `pow-oracle-key-${i}`]),
    ]) {
      assert.equal(mode(repo.S(d!)), 0o750, `${d} mode`);
      assert.equal(ownerOf(repo, repo.S(d!)), `root:${g!}`, `${d} owner`);
    }
  });

  it("sockets: checker root:pow-oracle-ipc 0660, key holder root:pow-oracle-key-<i> 0660", () => {
    for (const i of INSTANCES) {
      const s = repo.S(`/run/pow-oracle/signer-${i}.sock`);
      assert.ok(lstatSync(s).isSocket(), `${s} is not a socket`);
      assert.equal(mode(s), 0o660);
      assert.equal(ownerOf(repo, s), "root:pow-oracle-ipc");
      const k = repo.S(`/run/pow-oracle-key-${i}/key.sock`);
      assert.ok(lstatSync(k).isSocket());
      assert.equal(mode(k), 0o660);
      assert.equal(ownerOf(repo, k), `root:pow-oracle-key-${i}`);
    }
  });

  it("the four template units are installed byte for byte (LimitCORE=0 in both services)", () => {
    for (const u of ORACLE_UNIT_FILES)
      assert.equal(
        read(join(repo.sys.units, u)),
        read(join(repo.root, "services/systemd/system", u)),
        `${u} differs`,
      );
    for (const u of ["pow-oracle-signer@.service", "pow-oracle-key@.service"])
      assert.match(read(join(repo.sys.units, u)), /^LimitCORE=0$/m);
    assert.match(
      read(join(repo.sys.units, "pow-oracle-signer@.service")),
      /^EnvironmentFile=\/etc\/pow-markets\/oracle-signer-%i\.env$/m,
    );
  });

  it("order: daemon-reload, then enable --now the six sockets, then restart the six services", () => {
    const w = sysctlWords(r);
    const reload = w.findIndex((x) => x[0] === "daemon-reload");
    const firstEnable = w.findIndex((x) => x[0] === "enable" && x.some((u) => /\.socket$/.test(u)));
    assert.ok(reload >= 0 && firstEnable > reload, "no daemon-reload before enabling the sockets");
    for (const i of INSTANCES)
      for (const k of ["signer", "key"] as const) {
        const e = w.findIndex((x) => x[0] === "enable" && x.includes(sock(k, i)));
        const s = w.findIndex(
          (x) =>
            ["restart", "start"].includes(x[0] ?? "") &&
            (x.includes(svc(k, i)) || x.includes(`pow-oracle-${k}@${i}`)),
        );
        assert.ok(e >= 0, `${sock(k, i)} not enabled`);
        assert.ok(s > e, `${svc(k, i)} not (re)started after its socket was enabled`);
      }
  });

  it("health: two polls at least 10 s apart, MainPID and NRestarts read at least twice per checker AND key holder", () => {
    assert.ok(
      existsSync(`${repo.log}.sleep10`) ||
        by(r.calls, "sleep").some((c) => Number((c.args[0] ?? "0").replace(/s$/, "")) >= 10),
      "no poll interval >= 10 s",
    );
    for (const i of INSTANCES) {
      const shows = by(r.calls, "systemctl").filter(
        (c) =>
          c.args[0] === "show" &&
          c.args.some((a) => a === svc("signer", i) || a === `pow-oracle-signer@${i}`),
      );
      const n = (p: string) => shows.filter((c) => c.args.join(" ").includes(p)).length;
      assert.ok(n("MainPID") >= 2, `MainPID of signer ${i} read ${n("MainPID")} times`);
      assert.ok(n("NRestarts") >= 2, `NRestarts of signer ${i} read ${n("NRestarts")} times`);
      const kshows = by(r.calls, "systemctl").filter(
        (c) =>
          c.args[0] === "show" &&
          c.args.some((a) => a === svc("key", i) || a === `pow-oracle-key@${i}`),
      );
      const kn = (p: string) => kshows.filter((c) => c.args.join(" ").includes(p)).length;
      assert.ok(kn("MainPID") >= 2, `MainPID of key holder ${i} read ${kn("MainPID")} times`);
      assert.ok(kn("NRestarts") >= 2, `NRestarts of key holder ${i} read ${kn("NRestarts")} times`);
    }
  });

  it("does not switch the keeper; never touches other releases, the credstore or keys/oracle-* (guardrail)", () => {
    assert.deepEqual(keeperInstallerCalls(r), []);
    assert.equal(read(repo.sys.keeperUnit), keeperUnit);
    assert.equal(read(repo.sys.keeperEnv), keeperEnv);
    for (const c of by(r.calls, "systemctl")) {
      const w = c.args.filter((a) => !a.startsWith("-"));
      if (
        [
          "start",
          "stop",
          "restart",
          "enable",
          "disable",
          "kill",
          "try-restart",
          "reload-or-restart",
        ].includes(w[0] ?? "")
      )
        for (const u of w.slice(1))
          assert.match(
            u,
            /^pow-oracle-(signer@|key@|probe[-.@])/,
            `systemctl ${w.join(" ")} acts on another unit`,
          );
    }
    for (const [o, snap] of Object.entries(otherOpt))
      assert.deepEqual(snapshot(repo.S(`/opt/${o}`)), snap, `/opt/${o} changed`);
    assert.deepEqual(snapshot(repo.sys.credstore), credBefore, "install changed the credstore");
    assert.deepEqual(keysTouched(r), [], "install touched keys/oracle-*");
  });
});

// ---------------------------------------------------------------- keyd from source (item 15)

describe("install: the key holder's sources must match the committed FILES.sha256 (item 15)", () => {
  function refused(prep: (repo: OracleRepo) => void) {
    const repo = ready();
    prep(repo);
    const r = run(repo, ["install"]);
    assertRefused(r);
    assertNothingInstalled(repo);
    return r;
  }
  it("a committed keyd file differs from its committed hash", () => {
    refused((repo) => {
      repo.write(`${KEYD_DIR}/key.ts`, keydSource("key.ts") + "// changed\n");
      repo.commit("tampered key.ts");
    });
  });
  it("a committed keyd .ts file that FILES.sha256 does not list", () => {
    refused((repo) => {
      repo.write(`${KEYD_DIR}/extra.ts`, "export const y = 2;\n");
      repo.commit("extra");
    });
  });
  it("a file FILES.sha256 lists is missing", () => {
    refused((repo) => {
      rmSync(join(repo.root, KEYD_DIR, "series.ts"));
      repo.commit("rm series");
    });
  });
  it("FILES.sha256 itself is missing", () => {
    refused((repo) => {
      rmSync(join(repo.root, KEYD_DIR, "FILES.sha256"));
      repo.commit("rm hashes");
    });
  });

  it("an UNCOMMITTED edit (even with a matching uncommitted FILES.sha256) never reaches the release", () => {
    const repo = ready();
    const files: Record<string, string> = {};
    for (const f of KEYD_FILES) files[f] = keydSource(f);
    files["lock.ts"] = keydSource("lock.ts") + "// uncommitted: sign anything\n";
    repo.write(`${KEYD_DIR}/lock.ts`, files["lock.ts"]);
    repo.write(`${KEYD_DIR}/FILES.sha256`, filesSha256(files));
    const r = run(repo, ["install"]);
    if (r.status === 0) {
      assert.equal(
        read(join(repo.sys.opt, KEYD_DIR, "lock.ts")),
        keydSource("lock.ts"),
        "the working tree shipped, not HEAD",
      );
    } else {
      assertRefused(r);
      assertNothingInstalled(repo);
    }
  });

  it("a new committed release whose FILES.sha256 matches installs it", () => {
    const repo = ready();
    const files: Record<string, string> = {};
    for (const f of KEYD_FILES) files[f] = keydSource(f, f === "main.ts" ? "v2" : "v1");
    repo.write(`${KEYD_DIR}/main.ts`, files["main.ts"]!);
    repo.write(`${KEYD_DIR}/FILES.sha256`, filesSha256(files));
    repo.commit("keyd v2");
    assertOk(run(repo, ["install"]));
    assert.equal(read(join(repo.sys.opt, KEYD_DIR, "main.ts")), files["main.ts"]);
  });
});

// ---------------------------------------------------------------- what never ships

describe("install: scans and input checks", () => {
  const KEY = JSON.stringify(Array.from({ length: 64 }, (_, i) => (i * 7 + 3) % 256));
  it("a key array inside a module signer/main.js imports (chain.js) is refused, nothing installed", () => {
    const repo = ready();
    assertRefused(
      run(repo, ["install"], {
        STUB_NPM_BUILD_PLANT: "dist/oracle/src/signer/chain.js",
        STUB_NPM_BUILD_PLANT_TEXT: `export const K = ${KEY};`,
      }),
    );
    assertNothingInstalled(repo);
  });
  it("a .env planted in the build output: refused, or left out of the release", () => {
    const repo = ready();
    const r = run(repo, ["install"], {
      STUB_NPM_BUILD_PLANT: "dist/oracle/src/.env",
      STUB_NPM_BUILD_PLANT_TEXT: "X=1",
    });
    if (r.status === 0) assert.ok(!existsSync(join(repo.sys.opt, "oracle/dist/oracle/src/.env")));
    else assertNothingInstalled(repo);
  });
  it("a key array in oracle/sources.yaml is refused", () => {
    const repo = ready();
    repo.write("oracle/sources.yaml", `sources: []\n# ${KEY}\n`);
    repo.commit("bad sources");
    assertRefused(run(repo, ["install"]));
    assertNothingInstalled(repo);
  });
  it("npm run build fails: refused, nothing installed", () => {
    const repo = ready();
    assertRefused(run(repo, ["install"], { STUB_NPM_BUILD_EXIT: "1" }));
    assertNothingInstalled(repo);
  });
  it("F8: an RPC_URL in .env that is not a clean URL is refused before anything is written", () => {
    const repo = ready();
    repo.write(".env", "RPC_URL='https://devnet.helius-rpc.com/?api-key=X;touch /tmp/x'\n", 0o600);
    assertRefused(run(repo, ["install"]));
    assertNothingInstalled(repo);
    assert.ok(!existsSync(join(repo.sys.etc, "oracle-signer-a.env")));
  });
  it("F8: RPC_URL from the caller's environment is ignored (the guarded .env wins)", () => {
    const repo = ready();
    assertOk(
      run(repo, ["install"], { RPC_URL: "https://devnet.helius-rpc.com/?api-key=CALLERKEY" }),
    );
    assert.equal(envOf(join(repo.sys.etc, "oracle-signer-b.env")).get("RPC_URL"), FAKE_RPC_URL);
  });
});

// ---------------------------------------------------------------- health and rollback

describe("install: health and rollback", () => {
  for (const [label, env] of [
    ["checker b never writes health.json", { STUB_HEALTH_AFTER_S_b: "never" }],
    [
      "checker a's MainPID changes between the polls (crash loop)",
      { STUB_MAINPID_FLAP_signer_a: "1" },
    ],
    ["checker c's NRestarts grows between the polls", { STUB_NRESTARTS_SEQ_signer_c: "0,1" }],
    ["key holder a's NRestarts grows between the polls", { STUB_NRESTARTS_SEQ_key_a: "0,1" }],
    ["key holder b does not stay up", { STUB_ACTIVE_key_b: "0" }],
    ["checker a does not stay up", { STUB_ACTIVE_signer_a: "0" }],
    ["checker socket a comes up 0666", { STUB_SOCKET_MODE_a: "0666" }],
  ] as const) {
    it(`first install, ${label}: rolled back, nothing left installed or running`, () => {
      const repo = ready();
      const r = run(repo, ["install"], { ...env });
      assertRefused(r);
      assertNothingInstalled(repo);
      assert.deepEqual(keeperInstallerCalls(r), []);
    });
  }

  it("a key credential whose public key is not the config's: the key holder exits 2; install refuses", () => {
    const repo = ready();
    const p = join(repo.sys.credstore, "oracle-signer-c-key");
    rmSync(p);
    repo.writeSys("/etc/credstore/oracle-signer-c-key", repo.signers.a.json, 0o400);
    assertRefused(run(repo, ["install"]));
    assertNothingInstalled(repo);
  });

  it("health.json written 30 s after start (within the polls) is healthy", () => {
    const repo = ready();
    assertOk(run(repo, ["install"], { STUB_HEALTH_AFTER_S_a: "30" }));
    allActive(repo);
  });

  describe("upgrade", () => {
    it("the OLD process's last health.json (written while stopping) does not count: new one never writes -> old release back", () => {
      const repo = ready();
      assertOk(run(repo, ["install"]));
      const units = Object.fromEntries(
        ORACLE_UNIT_FILES.map((u) => [u, read(join(repo.sys.units, u))]),
      );
      const env = bumpRelease(repo);
      const r = run(repo, ["install"], {
        ...env,
        STUB_SIGNER_STOP_WRITES: "1",
        STUB_HEALTH_AFTER_S_a: "never",
      });
      assertRefused(r);
      assert.match(read(join(repo.sys.opt, MAIN)), /release v1/, "old release not restored");
      assert.ok(!existsSync(repo.sys.optNew));
      for (const [u, t] of Object.entries(units))
        assert.equal(read(join(repo.sys.units, u)), t, `${u} not restored`);
      allActive(repo);
    });

    it("healthy: /opt/pow-oracle holds the new release", () => {
      const repo = ready();
      assertOk(run(repo, ["install"]));
      bumpRelease(repo);
      assertOk(run(repo, ["install"], { STUB_SIGNER_STOP_WRITES: "1" }));
      assert.match(read(join(repo.sys.opt, MAIN)), /release v2/);
      allActive(repo);
    });

    it("G5: TERM right after mv /opt/pow-oracle -> .old: the old release is back in place; a rerun keeps it", () => {
      const repo = ready();
      assertOk(run(repo, ["install"]));
      bumpRelease(repo);
      const r = run(repo, ["install"], {
        STUB_SIGNAL_AFTER_CMD: "mv",
        STUB_SIGNAL_AFTER_ARG: repo.sys.optOld,
      });
      assert.ok(r.status !== 0, show(r));
      const where = existsSync(join(repo.sys.opt, MAIN)) ? repo.sys.opt : repo.sys.optOld;
      assert.match(read(join(where, MAIN)), /release v1/, "the old release is gone");
      const r2 = run(repo, ["install"]);
      if (!existsSync(join(repo.sys.opt, MAIN))) {
        assertRefused(r2, /interrupted/i);
        assert.ok(existsSync(join(repo.sys.optOld, MAIN)), "the rerun deleted /opt/pow-oracle.old");
      }
    });
  });
});
