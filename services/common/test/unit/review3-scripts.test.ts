// Review round 3 (services/REVIEW-3-DECISIONS.md F1–F11, F15, and round 3b G1–G14):
// scripts/devnet-services-system.sh
// and scripts/devnet-services.sh, run inside a temporary fake repo (helpers/fake-repo.ts) with
// POW_SYS_ROOT, a temp HOME/TMPDIR and recording stubs for sudo, systemctl, systemd-run, nsenter,
// curl, npm, install and chown. No sudo, no systemd, no network, no real .env or keys.
import { spawnSync } from "node:child_process";
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { Keypair } from "@solana/web3.js";
import {
  FAKE_KEY,
  FAKE_RPC_URL,
  KEY_ARRAY_RE,
  PUBLIC_DEVNET_RPC,
  SOURCE_ROOT,
  UNIT_NAMES,
  buildFakeRepo,
  hardeningBlock,
  sdrunCommand,
  sdrunProperties,
  sudoTarget,
  walk,
  type FakeRepo,
  type RunResult,
  type StubCall,
} from "../helpers/fake-repo.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const SYS = "devnet-services-system.sh";
const USER_SCRIPT = "devnet-services.sh";
const KEEPER_KEY2 = "FAKEKEYK2";
const KEEPER_RPC = `https://devnet.helius-rpc.com/?api-key=${KEEPER_KEY2}`;
const ORIGIN = "https://pow.markets";

// ---------------------------------------------------------------- helpers

function show(r: RunResult): string {
  const calls = r.calls.map((c) => `  ${c.cmd} ${c.args.join(" ")}`).join("\n");
  return `exit ${String(r.status)} signal ${String(r.signal)}\n--- output\n${r.output}\n--- calls\n${calls}`;
}

function assertOk(r: RunResult): void {
  assert.equal(r.signal, null, `timed out / killed\n${show(r)}`);
  assert.equal(r.status, 0, show(r));
}

function assertRefused(r: RunResult): void {
  assert.equal(r.signal, null, `timed out / killed (not a refusal)\n${show(r)}`);
  assert.ok(r.status !== null && r.status !== 0, `expected a non-zero exit\n${show(r)}`);
  // A deliberate refusal, not an accident: the script must never reach a real system path
  // (outside POW_SYS_ROOT) and fail there on permissions, nor hit a stub misuse.
  assert.ok(
    !/Permission denied|Operation not permitted|absolute path to a stubbed command|unprefixed system path/i.test(
      r.output,
    ),
    `failed on a real system path or a stub misuse, not a refusal\n${show(r)}`,
  );
}

const by = (calls: StubCall[], cmd: string) => calls.filter((c) => c.cmd === cmd);

const KEEPER_PID = "4242";
const FAUCET_PID = "4343";
/** G4 positive control: the node binary as seen inside the unit's own mount namespace. */
const NODE_IN_UNIT = "/opt/pow-markets/node/bin/node";

/** Seconds of a `sleep` call (0 when not a plain integer, optionally with an `s` suffix). */
function sleepSeconds(args: string[]): number {
  const m = /^(\d+)s?$/.exec(args[0] ?? "");
  return m ? Number(m[1]) : 0;
}

/** Properties a `systemctl show` call asks for (-p X, -pX, --property=X, -P X; comma lists). */
function showProps(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    let v: string | undefined;
    if (a === "-p" || a === "-P" || a === "--property") v = args[++i];
    else if (a.startsWith("--property=")) v = a.slice("--property=".length);
    else if (a.startsWith("-p") && a.length > 2) v = a.slice(2);
    if (v !== undefined) out.push(...v.split(","));
  }
  return out;
}

const showWantsValue = (args: string[]) => args.includes("--value") || args.includes("-P");

function isShowOf(c: StubCall, prop: string, unit: "keeper" | "faucet"): boolean {
  return (
    c.cmd === "systemctl" &&
    verb(c.args) === "show" &&
    showProps(c.args).includes(prop) &&
    unitsOf(c.args).has(unit)
  );
}

function sudoTargets(calls: StubCall[]): string[][] {
  return by(calls, "sudo").map(sudoTarget);
}

/** systemctl verb (first non-option argument, skipping option values). */
function verb(args: string[]): string {
  const withValue = new Set([
    "-p",
    "-P",
    "-n",
    "-t",
    "-H",
    "-M",
    "--property",
    "--lines",
    "--type",
  ]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (withValue.has(a)) i++;
    else if (!a.startsWith("-")) return a;
  }
  return "";
}

function unitsOf(args: string[]): Set<string> {
  const s = new Set<string>();
  for (const a of args) {
    const m = /^pow-(keeper|faucet)(\.service)?$/.exec(a);
    if (m) s.add(m[1]!);
  }
  return s;
}

/** Index of the first systemctl call with this verb that covers both units (cumulatively from i0). */
function systemctlIndex(calls: StubCall[], v: string, from = 0): number {
  const seen = new Set<string>();
  for (let i = from; i < calls.length; i++) {
    const c = calls[i]!;
    if (c.cmd !== "systemctl" || verb(c.args) !== v) continue;
    for (const u of unitsOf(c.args)) seen.add(u);
    if (seen.has("keeper") && seen.has("faucet")) return i;
  }
  return -1;
}

function modeArg(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-m" || a === "--mode") return args[i + 1];
    if (a.startsWith("--mode=")) return a.slice(7);
    if (/^-[A-Za-z]*m./.test(a) && !a.startsWith("--")) return a.slice(a.indexOf("m") + 1);
  }
  return undefined;
}

function optValue(args: string[], short: string, long: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === short || a === long) return args[i + 1];
    if (a.startsWith(`${long}=`)) return a.slice(long.length + 1);
    if (a.startsWith(short) && a.length > 2 && !a.startsWith("--")) return a.slice(2);
  }
  return undefined;
}

const normMode = (m: string | undefined) =>
  m === undefined ? undefined : m.replace(/^0+(?=\d)/, "");

function isDirInstall(args: string[]): boolean {
  return args.some((a) => a === "-d" || a === "--directory" || /^-[A-Za-z]*d[A-Za-z]*$/.test(a));
}

/** Non-option operands of an install call (option values removed). */
function installOperands(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (["-m", "-o", "-g", "--mode", "--owner", "--group", "-t", "-S"].includes(a)) i++;
    else if (!a.startsWith("-") || a === "-") out.push(a);
  }
  return out;
}

function parseEnvFile(path: string): Record<string, string> {
  const m: Record<string, string> = {};
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const l = raw.trim();
    if (l === "" || l.startsWith("#")) continue;
    const i = l.indexOf("=");
    assert.ok(i > 0, `bad env line in ${path}: ${l}`);
    m[l.slice(0, i)] = l.slice(i + 1);
  }
  return m;
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

function readable(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** Files under dir holding key material (a 64-number array or a fake API key). */
function keyMaterial(dir: string, needles: string[] = [FAKE_KEY]): string[] {
  return walk(dir)
    .filter((e) => e.kind === "file")
    .filter((e) => {
      const t = readable(e.abs);
      return t !== undefined && (KEY_ARRAY_RE.test(t) || needles.some((n) => t.includes(n)));
    })
    .map((e) => e.abs);
}

function assertNoLooseKeyMaterial(repo: FakeRepo, needles: string[] = [FAKE_KEY]): void {
  for (const f of keyMaterial(repo.sysRoot, needles)) {
    assert.equal(mode(f) & 0o077, 0, `${f} holds key material and is mode ${mode(f).toString(8)}`);
  }
}

function assertNoStagingLeft(repo: FakeRepo): void {
  const left = walk(repo.tmp).filter((e) => !e.rel.includes("/"));
  assert.deepEqual(
    left.map((e) => e.rel),
    [],
    `staging (mktemp -d under TMPDIR) not removed`,
  );
  assert.ok(!existsSync(repo.sys.optNew), `${repo.sys.optNew} left behind`);
}

/** No key value ever in argv (lib.sh's own getGenesisHash curl is the documented L6 exception). */
function assertKeyNotInArgv(calls: StubCall[], keys: string[]): void {
  for (const c of calls) {
    if (c.cmd === "curl" && c.args.some((a) => a.includes("getGenesisHash"))) continue;
    for (const k of keys) {
      assert.ok(
        !c.args.some((a) => a.includes(k)) && !c.cwd.includes(k),
        `key value ${k} in argv of ${c.cmd}: ${c.args.join(" ")}`,
      );
    }
  }
}

function unitText(repo: FakeRepo, name: string): string {
  return readFileSync(join(repo.root, "services/systemd/system", name), "utf8");
}

const ALLOW = [
  /^services\/package\.json$/,
  /^services\/package-lock\.json$/,
  /^services\/(common|keeper|faucet)\/package\.json$/,
  /^services\/(common|keeper|faucet)\/dist\//,
  /^services\/((common|keeper|faucet)\/)?node_modules\//,
  /^config\/devnet\.json$/,
  /^target\/idl\/pow_markets\.json$/,
  /^node\/bin\/node$/,
];

const fullEnv = [
  `RPC_URL=${FAKE_RPC_URL}`,
  `KEEPER_RPC_URL=${KEEPER_RPC}`,
  "FAUCET_TRUST_PROXY=1",
  `FAUCET_ALLOWED_ORIGIN=${ORIGIN}`,
];

// ---------------------------------------------------------------- healthy first install

describe("F1–F3, F4, F5, F7, F9, F10: a healthy first install", () => {
  let repo: FakeRepo;
  let r: RunResult;
  before(() => {
    repo = buildFakeRepo({ env: fullEnv });
    // Distinct MainPIDs (keeper 4242, faucet 4343) so the per-unit checks can be told apart.
    r = repo.run(SYS, ["install"], { STUB_SHOW_MAINPID_FAUCET: FAUCET_PID });
  });

  it("install exits 0 when every check is healthy and prints the POW_SYS_ROOT warning", () => {
    assertOk(r);
    assert.match(r.output, /POW_SYS_ROOT/, "no warning that POW_SYS_ROOT is set");
  });

  it("F11: every stubbed command is resolved via PATH and every system path is under POW_SYS_ROOT", () => {
    assert.ok(!r.stderr.includes("absolute path to a stubbed command"), r.stderr);
    assert.ok(!r.stderr.includes("unprefixed system path"), r.stderr);
    assert.ok(by(r.calls, "sudo").length > 0, "sudo was never called through PATH");
  });

  it("F1: only the single file bin/node is copied, to $OPT/node/bin/node", () => {
    const node = join(repo.sys.opt, "node/bin/node");
    assert.ok(existsSync(node), `${node} missing\n${show(r)}`);
    assert.equal(readFileSync(node, "utf8"), readFileSync(join(repo.nodeDir!, "bin/node"), "utf8"));
    assert.ok((mode(node) & 0o111) !== 0, "node not executable");
    assert.deepEqual(
      walk(join(repo.sys.opt, "node"))
        .filter((e) => e.kind !== "dir")
        .map((e) => e.rel),
      ["bin/node"],
    );
  });

  it("F2: the release holds the allowlist and nothing else (no src/, test/, devDeps, .env.local, *.sqlite, *.log, units)", () => {
    const files = walk(repo.sys.opt).filter((e) => e.kind !== "dir");
    const extra = files.filter((e) => !ALLOW.some((re) => re.test(e.rel))).map((e) => e.rel);
    assert.deepEqual(extra, [], "files outside the allowlist");
    const rels = new Set(files.map((e) => e.rel));
    for (const need of [
      "services/package.json",
      "services/package-lock.json",
      "services/common/package.json",
      "services/keeper/package.json",
      "services/faucet/package.json",
      "services/common/dist/common/src/main.js",
      "services/keeper/dist/keeper/src/main.js",
      "services/faucet/dist/faucet/src/main.js",
      "services/node_modules/prod-dep/index.js",
      "config/devnet.json",
      "target/idl/pow_markets.json",
      "node/bin/node",
    ]) {
      assert.ok(rels.has(need), `${need} missing from the release`);
    }
    for (const gone of [
      "services/node_modules/typescript/package.json",
      "services/.env.local",
      "services/faucet/faucet.sqlite",
      "services/keeper/keeper.log",
      "services/keeper/src/main.ts",
      "services/keeper/test/unit/x.test.ts",
    ]) {
      assert.ok(!rels.has(gone), `${gone} shipped`);
    }
  });

  it("F2: npm ci --omit=dev --ignore-scripts runs unprivileged in a 0700 staging dir under TMPDIR, never in the repo", () => {
    const ci = by(r.calls, "npm").filter((c) => c.args.includes("ci"));
    const prod = ci.filter((c) => c.args.includes("--omit=dev"));
    assert.equal(prod.length, 1, `npm ci --omit=dev calls: ${show(r)}`);
    const p = prod[0]!;
    assert.ok(p.args.includes("--ignore-scripts"), p.args.join(" "));
    assert.equal(basename(p.cwd), "services");
    assert.ok(
      p.cwd.startsWith(repo.tmp + "/"),
      `npm ci ran in ${p.cwd}, not in a mktemp -d staging dir`,
    );
    assert.ok(!p.cwd.startsWith(repo.root), "npm ci --omit=dev ran in the repo");
    assert.ok(!p.cwd.startsWith(repo.sysRoot), "npm ci ran in the root-owned release");
    assert.equal(readFileSync(`${repo.log}.staging-mode`, "utf8").trim(), "700");
    assert.ok(!sudoTargets(r.calls).some((t) => basename(t[0] ?? "") === "npm"), "npm run as root");
  });

  it("F2/F3: the staging dir and $OPT.new are gone after the install", () => {
    assertNoStagingLeft(repo);
  });

  it("F3: $OPT.new is created root 0700, chowned root:root; the final $OPT is 0755, not group/other-writable, world-readable", () => {
    const dirInstalls = by(r.calls, "install").filter(
      (c) => isDirInstall(c.args) && installOperands(c.args).includes(repo.sys.optNew),
    );
    assert.equal(dirInstalls.length, 1, show(r));
    const d = dirInstalls[0]!.args;
    assert.equal(normMode(modeArg(d)), "700");
    assert.equal(optValue(d, "-o", "--owner"), "root");
    assert.equal(optValue(d, "-g", "--group"), "root");
    assert.ok(
      by(r.calls, "chown").some(
        (c) =>
          c.args.includes("root:root") &&
          c.args.some((a) => a === repo.sys.optNew || a.startsWith(repo.sys.optNew + "/")),
      ),
      "no chown root:root of $OPT.new",
    );
    assert.equal(mode(repo.sys.opt), 0o755);
    for (const e of walk(repo.sys.opt)) {
      if (e.kind === "link") continue;
      const m = mode(e.abs);
      assert.equal(m & 0o022, 0, `${e.rel} is group/other-writable (${m.toString(8)})`);
      assert.ok((m & 0o004) !== 0, `${e.rel} is not world-readable (${m.toString(8)})`);
    }
  });

  it("F2/F3: the release holds no key material (no 64-number array, no API key)", () => {
    assert.deepEqual(keyMaterial(repo.sys.opt, [FAKE_KEY, KEEPER_KEY2]), []);
  });

  it("F4: install runs the sandbox probe for each unit with DynamicUser=yes and every hardening line as -p", () => {
    for (const name of UNIT_NAMES) {
      const block = hardeningBlock(unitText(repo, name));
      assert.ok(block && block.length > 0, `${name}: no '# --- hardening' block`);
      const want = [...block, "DynamicUser=yes"];
      const probes = by(r.calls, "systemd-run").filter((c) => {
        const props = new Set(sdrunProperties(c.args));
        return want.every((w) => props.has(w));
      });
      const cmds = probes.map((c) => sdrunCommand(c.args).join(" "));
      assert.ok(
        cmds.includes("test -r /etc/os-release"),
        `${name}: no positive control: ${show(r)}`,
      );
      assert.ok(cmds.includes(`test -e ${repo.home}`), `${name}: no negative probe: ${show(r)}`);
      for (const c of probes) {
        assert.ok(c.args.includes("--wait") && c.args.includes("--pipe"), c.args.join(" "));
      }
    }
    assert.ok(
      sudoTargets(r.calls).some((t) => t[0] === "systemd-run"),
      "systemd-run not run through sudo",
    );
  });

  it("F5: after start, each unit's MainPID mount namespace is checked: nsenter -t <pid> -m -- test -e $HOME", () => {
    const ns = sudoTargets(r.calls).filter((t) => t[0] === "nsenter");
    for (const pid of [KEEPER_PID, FAUCET_PID]) {
      const want = ["nsenter", "-t", pid, "-m", "--", "test", "-e", repo.home];
      const exact = ns.filter((t) => JSON.stringify(t) === JSON.stringify(want));
      assert.ok(exact.length >= 1, `no nsenter check for MainPID ${pid}: ${JSON.stringify(ns)}`);
    }
  });

  it("G2: every is-active call names exactly one unit, and each unit is checked", () => {
    const active = by(r.calls, "systemctl").filter((c) => verb(c.args) === "is-active");
    assert.ok(active.length >= 2, show(r));
    for (const c of active) {
      assert.equal(
        c.args.filter((a) => /^pow-(keeper|faucet)(\.service)?$/.test(a)).length,
        1,
        `is-active with several units (exit 0 when any is active): ${c.args.join(" ")}`,
      );
      assert.ok(c.args.includes("--quiet"), c.args.join(" "));
    }
    const units = new Set(active.flatMap((c) => [...unitsOf(c.args)]));
    assert.deepEqual([...units].sort(), ["faucet", "keeper"]);
  });

  it("G3: health holds on two polls separated by a sleep of at least 10 s; MainPID and NRestarts of each unit are read on both", () => {
    const start = systemctlIndex(r.calls, "restart");
    assert.ok(start >= 0, show(r));
    const gap = r.calls.findIndex(
      (c, i) => i > start && c.cmd === "sleep" && sleepSeconds(c.args) >= 10,
    );
    assert.ok(gap > start, `no sleep >= 10 s after the start\n${show(r)}`);
    const before = r.calls.slice(start + 1, gap);
    const after = r.calls.slice(gap + 1);
    for (const [label, part] of [
      ["before", before],
      ["after", after],
    ] as const) {
      for (const unit of ["keeper", "faucet"] as const) {
        for (const prop of ["MainPID", "NRestarts"]) {
          assert.ok(
            part.some((c) => isShowOf(c, prop, unit)),
            `${unit} ${prop} not read ${label} the 10 s sleep\n${show(r)}`,
          );
        }
        assert.ok(
          part.some((c) => verb(c.args) === "is-active" && unitsOf(c.args).has(unit)),
          `${unit} is-active not checked ${label} the 10 s sleep`,
        );
      }
      assert.ok(
        part.some((c) => c.cmd === "curl" && c.args.includes("http://127.0.0.1:8787/health")),
        `/health not polled ${label} the 10 s sleep`,
      );
    }
  });

  it("G4: per unit, the positive control nsenter -t <pid> -m -- test -e /opt/pow-markets/node/bin/node runs before the $HOME probe", () => {
    const t = sudoTargets(r.calls);
    for (const pid of [KEEPER_PID, FAUCET_PID]) {
      const pos = t.findIndex(
        (x) =>
          JSON.stringify(x) ===
          JSON.stringify(["nsenter", "-t", pid, "-m", "--", "test", "-e", NODE_IN_UNIT]),
      );
      const neg = t.findIndex(
        (x) =>
          JSON.stringify(x) ===
          JSON.stringify(["nsenter", "-t", pid, "-m", "--", "test", "-e", repo.home]),
      );
      assert.ok(pos >= 0, `no positive control for MainPID ${pid}\n${show(r)}`);
      assert.ok(neg > pos, `the $HOME probe for ${pid} is not after its positive control`);
    }
  });

  it("G4: per unit, sudo readlink /proc/<pid>/ns/mnt is compared with sudo readlink /proc/1/ns/mnt", () => {
    const links = sudoTargets(r.calls)
      .filter((x) => basename(x[0] ?? "") === "readlink")
      .map((x) => x.at(-1));
    for (const p of [
      `/proc/${KEEPER_PID}/ns/mnt`,
      `/proc/${FAUCET_PID}/ns/mnt`,
      "/proc/1/ns/mnt",
    ]) {
      assert.ok(links.includes(p), `no sudo readlink ${p}: ${JSON.stringify(links)}`);
    }
  });

  it("G4: per unit, systemctl show reads DropInPaths, ProtectHome, DynamicUser and PrivateUsers (with --value)", () => {
    const start = systemctlIndex(r.calls, "restart");
    const after = r.calls.slice(start + 1);
    for (const unit of ["keeper", "faucet"] as const) {
      for (const prop of ["DropInPaths", "ProtectHome", "DynamicUser", "PrivateUsers"]) {
        assert.ok(
          after.some((c) => isShowOf(c, prop, unit) && showWantsValue(c.args)),
          `${unit}: no systemctl show -p ${prop} --value\n${show(r)}`,
        );
      }
    }
  });

  it("G7: no sudo argv contains a path into the repo's key directory", () => {
    const keyDir = join(repo.root, "keys");
    for (const c of by(r.calls, "sudo")) {
      for (const a of c.args) {
        const abs = isAbsolute(a) ? a : resolve(c.cwd, a);
        assert.ok(
          abs !== keyDir && !abs.startsWith(keyDir + "/"),
          `sudo argv names the key directory: ${c.args.join(" ")}`,
        );
      }
    }
  });

  it("G11: the root copy is sudo cp -a --no-preserve=ownership <staging>/. $OPT.new/, after install -d and before the root scan and chmod 0755", () => {
    const t = sudoTargets(r.calls);
    const cp = t.findIndex(
      (x) => basename(x[0] ?? "") === "cp" && x.includes(repo.sys.optNew + "/"),
    );
    assert.ok(cp >= 0, `no sudo cp into ${repo.sys.optNew}/\n${show(r)}`);
    const c = t[cp]!;
    assert.deepEqual(c.slice(0, 3), ["cp", "-a", "--no-preserve=ownership"], c.join(" "));
    assert.equal(c.length, 5, c.join(" "));
    assert.ok(c[3]!.startsWith(repo.tmp + "/") && c[3]!.endsWith("/."), `source ${c[3]!}`);
    assert.equal(c[4], repo.sys.optNew + "/");
    const mk = t.findIndex(
      (x) => x[0] === "install" && isDirInstall(x) && installOperands(x).includes(repo.sys.optNew),
    );
    assert.ok(mk >= 0 && mk < cp, "$OPT.new not created (root 0700) before the copy");
    const scan = t.findIndex((x, i) => i > cp && x[0] === "find" && x[1] === repo.sys.optNew);
    assert.ok(scan > cp, "no root scan (sudo find $OPT.new) after the copy");
    const open = t.findIndex(
      (x) =>
        basename(x[0] ?? "") === "chmod" &&
        x.at(-1) === repo.sys.optNew &&
        x.some((a) => /^0?755$/.test(a)),
    );
    assert.ok(open > scan, "$OPT.new opened to 0755 before the root scan");
    for (let i = mk + 1; i < scan; i++) {
      const x = t[i]!;
      if (basename(x[0] ?? "") !== "chmod") continue;
      assert.ok(
        !x.some((a) => a === repo.sys.optNew || a.startsWith(repo.sys.optNew + "/")),
        `chmod of $OPT.new before the root scan: ${x.join(" ")}`,
      );
    }
  });

  it("F6: health = is-active --quiet for both units and the faucet /health with a 5 s timeout", () => {
    const active = by(r.calls, "systemctl").filter(
      (c) => verb(c.args) === "is-active" && c.args.includes("--quiet"),
    );
    const units = new Set(active.flatMap((c) => [...unitsOf(c.args)]));
    assert.ok(units.has("keeper") && units.has("faucet"), show(r));
    const health = by(r.calls, "curl").filter((c) =>
      c.args.includes("http://127.0.0.1:8787/health"),
    );
    assert.ok(health.length > 0, "no /health request");
    assert.ok(
      health.some((c) => {
        const i = c.args.indexOf("--max-time");
        return i >= 0 && c.args[i + 1] === "5";
      }),
      health.map((c) => c.args.join(" ")).join("\n"),
    );
  });

  it("F7: systemctl enable (both units) then restart (both units); never --now", () => {
    const en = systemctlIndex(r.calls, "enable");
    const rs = systemctlIndex(r.calls, "restart");
    const dr = r.calls.findIndex((c) => c.cmd === "systemctl" && verb(c.args) === "daemon-reload");
    assert.ok(en >= 0, `no enable of both units\n${show(r)}`);
    assert.ok(rs > en, `restart (${rs}) not after enable (${en})`);
    assert.ok(dr >= 0 && dr < rs, "daemon-reload not before restart");
    for (const c of by(r.calls, "systemctl"))
      assert.ok(!c.args.includes("--now"), c.args.join(" "));
  });

  it("F9: keeper.env = RPC_URL, KEEPER_RPC_URL, LOG_LEVEL=info; mode 600", () => {
    const p = join(repo.sys.etc, "keeper.env");
    assert.deepEqual(parseEnvFile(p), {
      RPC_URL: FAKE_RPC_URL,
      KEEPER_RPC_URL: KEEPER_RPC,
      LOG_LEVEL: "info",
    });
    assert.equal(mode(p), 0o600);
  });

  it("F9: faucet.env = public devnet RPC, LOG_LEVEL, FAUCET_TRUST_PROXY, FAUCET_ALLOWED_ORIGIN; never the Helius key; mode 600", () => {
    const p = join(repo.sys.etc, "faucet.env");
    assert.deepEqual(parseEnvFile(p), {
      RPC_URL: PUBLIC_DEVNET_RPC,
      LOG_LEVEL: "info",
      FAUCET_TRUST_PROXY: "1",
      FAUCET_ALLOWED_ORIGIN: ORIGIN,
    });
    const t = readFileSync(p, "utf8");
    for (const bad of ["helius", FAKE_KEY, KEEPER_KEY2, FAKE_RPC_URL, KEEPER_RPC]) {
      assert.ok(!t.includes(bad), `faucet.env contains ${bad}`);
    }
    assert.equal(mode(p), 0o600);
  });

  // F9 (amended): written to a fresh temp name <dir>/.<name>.new with install -m 600 -o root -g
  // root /dev/stdin, then `mv -f` onto the final name (the host's uutils install fails when a
  // /dev/stdin target already exists). The final file is never written any other way.
  it("F9: both env files are written with install -m 600 -o root -g root /dev/stdin <dir>/.<name>.new, then mv -f onto <file>", () => {
    for (const f of ["keeper.env", "faucet.env"]) {
      const target = join(repo.sys.etc, f);
      const tmpName = join(repo.sys.etc, `.${f}.new`);
      const installs = by(r.calls, "install");
      assert.deepEqual(
        installs.filter((c) => installOperands(c.args).at(-1) === target),
        [],
        `${f} written by install directly (must go through ${tmpName})`,
      );
      const w = installs.filter((c) => installOperands(c.args).at(-1) === tmpName);
      assert.ok(w.length >= 1, `${tmpName} not written by install\n${show(r)}`);
      for (const c of w) {
        assert.deepEqual(installOperands(c.args), ["/dev/stdin", tmpName]);
        assert.equal(normMode(modeArg(c.args)), "600");
        assert.equal(optValue(c.args, "-o", "--owner"), "root");
        assert.equal(optValue(c.args, "-g", "--group"), "root");
      }
      // Each temp file is moved onto the final name with mv -f, after it was written.
      const targets = sudoTargets(r.calls);
      const mv = targets.findIndex(
        (t) =>
          basename(t[0] ?? "") === "mv" &&
          JSON.stringify(t) === JSON.stringify(["mv", "-f", tmpName, target]),
      );
      assert.ok(mv >= 0, `no sudo mv -f ${tmpName} ${target}\n${show(r)}`);
      const wrote = targets.findIndex(
        (t) => t[0] === "install" && installOperands(t).at(-1) === tmpName,
      );
      assert.ok(wrote >= 0 && wrote < mv, `mv -f before the install of ${tmpName}`);
      assert.ok(!existsSync(tmpName), `${tmpName} left behind`);
    }
  });

  it("F2/F9: neither API key value appears in the argv of any command", () => {
    assertKeyNotInArgv(r.calls, [FAKE_KEY, KEEPER_KEY2]);
  });

  // F10 as amended by G7: root never opens a path in the key directory. Each key is copied from
  // the user's own descriptor: install -m 0400 -o root -g root /dev/stdin <credstore>/.<name>.new,
  // then sudo mv -f onto <credstore>/<name>.
  it("F10/G7: /etc/credstore is root 0700 and holds exactly the three keys, each installed -m 0400 -o root -g root /dev/stdin <credstore>/.<name>.new, then mv -f onto <name>", () => {
    assert.equal(mode(repo.sys.credstore), 0o700);
    const expected = new Map([
      [repo.keys.keeper.path, join(repo.sys.credstore, "keeper-key")],
      [repo.keys.mintAuthority.path, join(repo.sys.credstore, "mint-authority-key")],
      [repo.keys.faucetWallet.path, join(repo.sys.credstore, "faucet-wallet-key")],
    ]);
    const into = by(r.calls, "install").filter(
      (c) =>
        !isDirInstall(c.args) &&
        (installOperands(c.args).at(-1) ?? "").startsWith(repo.sys.credstore + "/"),
    );
    assert.equal(into.length, 3, into.map((c) => c.args.join(" ")).join("\n"));
    const tmpNames = new Set<string>();
    for (const c of into) {
      const ops = installOperands(c.args);
      assert.equal(ops.length, 2, c.args.join(" "));
      assert.equal(
        ops[0],
        "/dev/stdin",
        `key copied from a path, not /dev/stdin: ${c.args.join(" ")}`,
      );
      assert.equal(normMode(modeArg(c.args)), "400", c.args.join(" "));
      assert.equal(optValue(c.args, "-o", "--owner"), "root");
      assert.equal(optValue(c.args, "-g", "--group"), "root");
      tmpNames.add(ops[1]!);
    }
    assert.deepEqual(
      [...tmpNames].sort(),
      [...expected.values()].map((d) => join(dirname(d), `.${basename(d)}.new`)).sort(),
    );
    const targets = sudoTargets(r.calls);
    for (const dst of expected.values()) {
      const tmpName = join(dirname(dst), `.${basename(dst)}.new`);
      const wrote = targets.findIndex(
        (t) => t[0] === "install" && installOperands(t).at(-1) === tmpName,
      );
      const mv = targets.findIndex(
        (t) => JSON.stringify(t) === JSON.stringify(["mv", "-f", tmpName, dst]),
      );
      assert.ok(wrote >= 0, `no sudo install ... /dev/stdin ${tmpName}`);
      assert.ok(mv > wrote, `no sudo mv -f ${tmpName} ${dst} after the install\n${show(r)}`);
    }
    assert.deepEqual(
      walk(repo.sys.credstore).map((e) => e.rel),
      ["faucet-wallet-key", "keeper-key", "mint-authority-key"],
    );
    for (const [src, dst] of expected) {
      assert.equal(readFileSync(dst, "utf8"), readFileSync(src, "utf8"));
      assert.equal(mode(dst), 0o400);
    }
  });

  it("F10: dev-wallet and oracle keys are never copied or named", () => {
    const secrets = [repo.keys.devWallet, repo.keys.oracle].map((k) =>
      readFileSync(k.path, "utf8"),
    );
    for (const e of walk(repo.sysRoot).filter((x) => x.kind === "file")) {
      const t = readable(e.abs) ?? "";
      for (const s of secrets) assert.ok(!t.includes(s), `${e.rel} holds a dev-wallet/oracle key`);
    }
    for (const c of r.calls) {
      assert.ok(!c.args.some((a) => /dev-wallet|oracle-1/.test(a)), `${c.cmd} ${c.args.join(" ")}`);
    }
  });

  it("units are installed from services/systemd/system into /etc/systemd/system", () => {
    for (const u of UNIT_NAMES) {
      assert.equal(readFileSync(join(repo.sys.units, u), "utf8"), unitText(repo, u));
    }
  });

  it("no file under POW_SYS_ROOT holding key material is group/other-readable", () => {
    assertNoLooseKeyMaterial(repo, [FAKE_KEY, KEEPER_KEY2]);
  });
});

describe("F9: optional values absent from .env are absent from the env files", () => {
  let repo: FakeRepo;
  let r: RunResult;
  before(() => {
    repo = buildFakeRepo({ env: [`RPC_URL=${FAKE_RPC_URL}`] });
    r = repo.run(SYS, ["install"]);
  });

  it("keeper.env = RPC_URL and LOG_LEVEL only; faucet.env = public RPC and LOG_LEVEL only", () => {
    assertOk(r);
    assert.deepEqual(parseEnvFile(join(repo.sys.etc, "keeper.env")), {
      RPC_URL: FAKE_RPC_URL,
      LOG_LEVEL: "info",
    });
    assert.deepEqual(parseEnvFile(join(repo.sys.etc, "faucet.env")), {
      RPC_URL: PUBLIC_DEVNET_RPC,
      LOG_LEVEL: "info",
    });
  });

  it("F10: a 0400 source key is accepted", () => {
    const repo2 = buildFakeRepo();
    chmodSync(repo2.keys.mintAuthority.path, 0o400);
    assertOk(repo2.run(SYS, ["install"]));
    assert.ok(existsSync(join(repo2.sys.credstore, "mint-authority-key")));
  });
});

// ---------------------------------------------------------------- F1 refusals

describe("F1: the Node binary must be $HOME/.nvm/versions/node/v24.*/bin/node", () => {
  function assertNothingDone(repo: FakeRepo, r: RunResult): void {
    assertRefused(r);
    assert.deepEqual(
      walk(repo.sysRoot).map((e) => e.rel),
      [],
      "something was created under POW_SYS_ROOT",
    );
    assert.ok(
      !by(r.calls, "npm").some((c) => c.args.includes("--omit=dev")),
      "a release was staged before the refusal",
    );
    assertNoStagingLeft(repo);
  }

  it("F1: node not on PATH → refuses before anything is copied", () => {
    const repo = buildFakeRepo({ node: false });
    assertNothingDone(repo, repo.run(SYS, ["install"]));
  });

  for (const v of ["v22.11.0", "v20.18.0", "v240.1.0", "v2.4.0"]) {
    it(`F1: NODE_DIR $HOME/.nvm/versions/node/${v} → refuses`, () => {
      const repo = buildFakeRepo({ nodeVersion: v });
      assertNothingDone(repo, repo.run(SYS, ["install"]));
    });
  }

  it("F1: a Node 24 outside $HOME/.nvm (e.g. /some/dir/node-v24) → refuses", () => {
    const repo = buildFakeRepo({ node: join(makeTmpDir("r3-othernode"), "v24.0.0") });
    assertNothingDone(repo, repo.run(SYS, ["install"]));
  });

  it("F1: control — another v24.x under $HOME/.nvm installs", () => {
    const repo = buildFakeRepo({ nodeVersion: "v24.10.3" });
    assertOk(repo.run(SYS, ["install"]));
  });
});

// ---------------------------------------------------------------- F2 scan aborts

describe("F2: the staging scan aborts before any sudo, and leaves nothing behind", () => {
  const cases: [string, (repo: FakeRepo) => void, string[]?][] = [
    [
      "a renamed 64-number key array inside dist",
      (repo) => {
        writeFileSync(
          join(repo.root, "services/keeper/dist/keeper/src/data.txt"),
          JSON.stringify(Array.from(Keypair.generate().secretKey)),
        );
      },
    ],
    [
      "G9: a pretty-printed (one number per line) 64-number key array inside dist",
      (repo) => {
        writeFileSync(
          join(repo.root, "services/keeper/dist/keeper/src/pretty.json.txt"),
          JSON.stringify(Array.from(Keypair.generate().secretKey), null, 2) + "\n",
        );
      },
    ],
    [
      "G9: a 64-number key array wrapped over a few lines (CRLF) inside a .js in dist",
      (repo) => {
        const n = Array.from(Keypair.generate().secretKey);
        const rows = [0, 16, 32, 48].map((i) => n.slice(i, i + 16).join(", "));
        writeFileSync(
          join(repo.root, "services/faucet/dist/faucet/src/wrapped.js"),
          `export const k = [\r\n  ${rows.join(",\r\n  ")}\r\n];\r\n`,
        );
      },
    ],
    [
      "a file holding the RPC_URL API key value inside dist",
      (repo) => {
        writeFileSync(
          join(repo.root, "services/faucet/dist/faucet/src/leak.js"),
          `export const u = "${FAKE_RPC_URL}";\n`,
        );
      },
    ],
    [
      "a file holding the KEEPER_RPC_URL API key value inside dist",
      (repo) => {
        writeFileSync(
          join(repo.root, "services/common/dist/common/src/leak2.js"),
          `// ${KEEPER_KEY2}\n`,
        );
      },
      [`RPC_URL=${FAKE_RPC_URL}`, `KEEPER_RPC_URL=${KEEPER_RPC}`],
    ],
    [
      "a .npmrc inside dist",
      (repo) => {
        writeFileSync(join(repo.root, "services/common/dist/.npmrc"), "//registry/:_authToken=x\n");
      },
    ],
    [
      "a .env inside dist",
      (repo) => {
        writeFileSync(join(repo.root, "services/keeper/dist/.env"), "X=1\n");
      },
    ],
    [
      "a *.sqlite inside dist",
      (repo) => {
        writeFileSync(join(repo.root, "services/faucet/dist/faucet.sqlite"), "x");
      },
    ],
    [
      "a *.log inside dist",
      (repo) => {
        writeFileSync(join(repo.root, "services/keeper/dist/run.log"), "x");
      },
    ],
    [
      "an id.json inside dist",
      (repo) => {
        writeFileSync(join(repo.root, "services/keeper/dist/id.json"), "{}");
      },
    ],
    [
      "a *.pem inside dist",
      (repo) => {
        writeFileSync(join(repo.root, "services/keeper/dist/cert.pem"), "x");
      },
    ],
    [
      "a path containing /keys/ inside dist",
      (repo) => {
        mkdirSync(join(repo.root, "services/keeper/dist/keys"), { recursive: true });
        writeFileSync(join(repo.root, "services/keeper/dist/keys/readme.txt"), "x");
      },
    ],
    [
      "a test-ledger inside dist",
      (repo) => {
        mkdirSync(join(repo.root, "services/keeper/dist/test-ledger"), { recursive: true });
        writeFileSync(join(repo.root, "services/keeper/dist/test-ledger/genesis.bin"), "x");
      },
    ],
    [
      "more than 300 *keypair* name matches (pipefail / SIGPIPE regression)",
      (repo) => {
        const d = join(repo.root, "services/keeper/dist/keeper/src", "m".repeat(60));
        mkdirSync(d, { recursive: true });
        for (let i = 0; i < 400; i++) {
          writeFileSync(join(d, `${"x".repeat(150)}-keypair-${String(i)}.json`), "{}");
        }
      },
    ],
  ];

  for (const [what, plant, env] of cases) {
    it(`F2: ${what} → install aborts`, () => {
      const repo = buildFakeRepo(env ? { env } : {});
      plant(repo);
      const r = repo.run(SYS, ["install"]);
      assertRefused(r);
      assert.deepEqual(sudoTargets(r.calls), [], "sudo was used before the staging scan");
      assertNoStagingLeft(repo);
      assert.ok(!existsSync(repo.sys.opt), "a release was installed");
      assertNoLooseKeyMaterial(repo, [FAKE_KEY, KEEPER_KEY2]);
      assert.equal(systemctlIndex(r.calls, "restart"), -1, "services restarted after an abort");
    });
  }
});

// ---------------------------------------------------------------- F4 check

describe("F4: check = the sandbox probe", () => {
  it("F4: all probes as expected → check exits 0 and probes each unit with its full hardening block", () => {
    const repo = buildFakeRepo();
    const r = repo.run(SYS, ["check"]);
    assertOk(r);
    for (const name of UNIT_NAMES) {
      const block = hardeningBlock(unitText(repo, name));
      assert.ok(block && block.length > 0, `${name}: no '# --- hardening' block`);
      const want = [...block, "DynamicUser=yes"];
      const cmds = by(r.calls, "systemd-run")
        .filter((c) => {
          const props = new Set(sdrunProperties(c.args));
          return want.every((w) => props.has(w));
        })
        .map((c) => sdrunCommand(c.args).join(" "));
      assert.ok(cmds.includes("test -r /etc/os-release"), `${name}: ${show(r)}`);
      assert.ok(cmds.includes(`test -e ${repo.home}`), `${name}: ${show(r)}`);
    }
    for (const c of by(r.calls, "systemd-run")) {
      for (const f of ["--wait", "--pipe", "--quiet"])
        assert.ok(c.args.includes(f), c.args.join(" "));
    }
    // No keeper.env yet → no faucet keeper.env probe.
    assert.ok(
      !by(r.calls, "systemd-run").some((c) =>
        sdrunCommand(c.args).join(" ").endsWith("keeper.env"),
      ),
    );
  });

  const failing: [string, Record<string, string>][] = [
    ["home visible (negative probe exits 0)", { STUB_SDRUN_HOME: "0" }],
    ["negative probe exits 2 (not exactly 1)", { STUB_SDRUN_HOME: "2" }],
    ["positive control fails (exit 1)", { STUB_SDRUN_POSITIVE: "1" }],
    ["systemd-run fails to start (exit 1)", { STUB_SYSTEMD_RUN_EXIT: "1" }],
    ["systemd-run fails to start (exit 2)", { STUB_SYSTEMD_RUN_EXIT: "2" }],
    ["systemd-run not runnable (exit 127)", { STUB_SYSTEMD_RUN_EXIT: "127" }],
  ];
  for (const [what, env] of failing) {
    it(`F4: ${what} → check exits non-zero`, () => {
      const repo = buildFakeRepo();
      assertRefused(repo.run(SYS, ["check"], env));
    });
  }

  it("F4: stderr of a failed probe is not discarded", () => {
    const repo = buildFakeRepo();
    const r = repo.run(SYS, ["check"], { STUB_SYSTEMD_RUN_EXIT: "1" });
    assertRefused(r);
    assert.match(r.output, /STUB-SDRUN-STDERR/);
  });

  it("F4: with /etc/pow-markets/keeper.env present the faucet sandbox must not read it (exit exactly 1)", () => {
    const repo = buildFakeRepo();
    mkdirSync(repo.sys.etc, { recursive: true });
    writeFileSync(join(repo.sys.etc, "keeper.env"), "LOG_LEVEL=info\n", { mode: 0o600 });
    const r = repo.run(SYS, ["check"]);
    assertOk(r);
    const block = hardeningBlock(unitText(repo, "pow-faucet.service"));
    assert.ok(block && block.length > 0, "faucet: no '# --- hardening' block");
    const probe = by(r.calls, "systemd-run").filter(
      (c) =>
        /^test -r \S*keeper\.env$/.test(sdrunCommand(c.args).join(" ")) &&
        [...block, "DynamicUser=yes"].every((w) => sdrunProperties(c.args).includes(w)),
    );
    assert.equal(probe.length, 1, show(r));
    for (const code of ["0", "2"]) {
      assertRefused(repo.run(SYS, ["check"], { STUB_SDRUN_KEEPERENV: code }));
    }
  });

  it("F4: a failing probe during install stops it before the swap (no release, no start)", () => {
    const repo = buildFakeRepo();
    const r = repo.run(SYS, ["install"], { STUB_SDRUN_HOME: "0" });
    assertRefused(r);
    assert.ok(!existsSync(repo.sys.opt), "release swapped in despite a failed probe");
    assert.equal(systemctlIndex(r.calls, "restart"), -1);
    assert.equal(systemctlIndex(r.calls, "enable"), -1);
    assertNoStagingLeft(repo);
  });
});

// ---------------------------------------------------------------- F5 / F6 rollback

function bumpToV2(repo: FakeRepo): void {
  for (const pkg of ["common", "keeper", "faucet"]) {
    writeFileSync(join(repo.root, `services/${pkg}/dist/${pkg}/src/main.js`), "// release v2\n");
  }
  for (const u of UNIT_NAMES) {
    const p = join(repo.root, "services/systemd/system", u);
    writeFileSync(p, `# v2-marker\n${readFileSync(p, "utf8")}`);
  }
  repo.writeDotEnv(["RPC_URL=https://devnet.helius-rpc.com/?api-key=FAKEKEY456"]);
  mkdirSync(repo.sys.optFailed, { recursive: true });
  writeFileSync(join(repo.sys.optFailed, "stale-marker"), "old failed release\n");
}

interface V1 {
  units: Record<string, string>;
  env: Record<string, string>;
}

function snapshotV1(repo: FakeRepo): V1 {
  const units: Record<string, string> = {};
  for (const u of UNIT_NAMES) units[u] = readFileSync(join(repo.sys.units, u), "utf8");
  const env: Record<string, string> = {};
  for (const f of ["keeper.env", "faucet.env"])
    env[f] = readFileSync(join(repo.sys.etc, f), "utf8");
  return { units, env };
}

describe("F6: an upgrade that is healthy backs up the previous units and env files to prev/", () => {
  let repo: FakeRepo;
  let v1: V1;
  let r: RunResult;
  before(() => {
    repo = buildFakeRepo();
    assertOk(repo.run(SYS, ["install"]));
    v1 = snapshotV1(repo);
    bumpToV2(repo);
    r = repo.run(SYS, ["install"]);
  });

  it("exits 0 and serves the new release", () => {
    assertOk(r);
    assert.equal(
      readFileSync(join(repo.sys.opt, "services/keeper/dist/keeper/src/main.js"), "utf8"),
      "// release v2\n",
    );
  });

  it("prev/ is 0700 and holds the previous units and env files, and no key", () => {
    assert.equal(mode(repo.sys.prev), 0o700);
    const files = walk(repo.sys.prev).filter((e) => e.kind === "file");
    for (const [name, text] of [...Object.entries(v1.units), ...Object.entries(v1.env)]) {
      const f = files.find((e) => basename(e.rel) === name);
      assert.ok(f, `prev/ lacks ${name}: ${files.map((e) => e.rel).join(" ")}`);
      assert.equal(readFileSync(f.abs, "utf8"), text);
    }
    for (const f of files) {
      assert.ok(!KEY_ARRAY_RE.test(readFileSync(f.abs, "utf8")), `${f.rel} is a key`);
    }
    assertNoLooseKeyMaterial(repo, [FAKE_KEY, "FAKEKEY456"]);
  });
});

/**
 * Fault knobs that hold only while the new release (v2) is in $OPT (G6: after the rollback the
 * script re-checks health on the old release, which must then be healthy).
 */
function onV2(repo: FakeRepo, env: Record<string, string>): Record<string, string> {
  return {
    ...env,
    STUB_FAULT_WHEN_FILE: join(repo.sys.opt, "services/keeper/dist/keeper/src/main.js"),
    STUB_FAULT_WHEN_TEXT: "release v2",
  };
}

const releaseOf = (dir: string): string | undefined =>
  readable(join(dir, "services/keeper/dist/keeper/src/main.js"));

/** v1 installed, then a v2 install run with `env`. */
function upgrade(env: (repo: FakeRepo) => Record<string, string>): {
  repo: FakeRepo;
  v1: V1;
  r: RunResult;
} {
  const repo = buildFakeRepo();
  assertOk(repo.run(SYS, ["install"]));
  const v1 = snapshotV1(repo);
  bumpToV2(repo);
  const r = repo.run(SYS, ["install"], env(repo));
  return { repo, v1, r };
}

function assertEtcIsV1(repo: FakeRepo, v1: V1): void {
  for (const [u, text] of Object.entries(v1.units)) {
    assert.equal(readable(join(repo.sys.units, u)), text, `${u} not restored`);
  }
  for (const [f, text] of Object.entries(v1.env)) {
    assert.equal(readable(join(repo.sys.etc, f)), text, `${f} not restored`);
  }
}

function assertRolledBack(repo: FakeRepo, v1: V1, r: RunResult): void {
  assert.equal(r.signal, null, show(r));
  assert.equal(r.status, 1, show(r));
  assert.match(r.output, /rolled back/);
  assert.ok(!/rollback FAILED/.test(r.output), show(r));
  assert.equal(releaseOf(repo.sys.opt), "// release v1\n", "old release not restored");
  assert.equal(
    releaseOf(repo.sys.optFailed),
    "// release v2\n",
    "failed release not kept as .failed",
  );
  assert.ok(!existsSync(join(repo.sys.optFailed, "stale-marker")), "older .failed not replaced");
  assertEtcIsV1(repo, v1);
  // stop both → daemon-reload → restart, after the failed start.
  const start = systemctlIndex(r.calls, "restart");
  assert.ok(start >= 0, show(r));
  const stop = systemctlIndex(r.calls, "stop", start + 1);
  assert.ok(stop > start, `units not stopped after the failed start\n${show(r)}`);
  const reload = r.calls.findIndex(
    (c, i) => i > stop && c.cmd === "systemctl" && verb(c.args) === "daemon-reload",
  );
  assert.ok(reload > stop, "no daemon-reload after restoring");
  const again = systemctlIndex(r.calls, "restart", reload + 1);
  assert.ok(again > reload, "old release not restarted");
  // G6: the health check (G2–G4) runs again on the old release.
  const after = r.calls.slice(again + 1);
  for (const unit of ["keeper", "faucet"] as const) {
    assert.ok(
      after.some(
        (c) => c.cmd === "systemctl" && verb(c.args) === "is-active" && unitsOf(c.args).has(unit),
      ),
      `G6: ${unit} not health-checked after the rollback\n${show(r)}`,
    );
  }
  assert.ok(
    after.some((c) => c.cmd === "curl" && c.args.includes("http://127.0.0.1:8787/health")),
    "G6: /health not checked after the rollback",
  );
  assert.ok(
    after.some((c) => c.cmd === "sleep" && sleepSeconds(c.args) >= 10),
    "G6/G3: the old release's health is not checked on two polls 10 s apart",
  );
  assertNoStagingLeft(repo);
  assertNoLooseKeyMaterial(repo, [FAKE_KEY, "FAKEKEY456"]);
}

describe("F5/F6, G2–G4: an unhealthy upgrade is rolled back", () => {
  // Faults hold only while v2 is in $OPT (onV2), so the old release is healthy again (G6).
  const variants: [string, Record<string, string>][] = [
    ["/health answers ok:false", { STUB_HEALTH: '{"ok":false}' }],
    ["/health does not answer", { STUB_HEALTH: "", STUB_CURL_HEALTH_EXIT: "7" }],
    ["a unit is not active", { STUB_IS_ACTIVE: "3" }],
    ["F5: home visible in a unit's mount namespace (nsenter exit 0)", { STUB_NSENTER_EXIT: "0" }],
    ["F5: nsenter exit 2 (not exactly 1)", { STUB_NSENTER_EXIT: "2" }],
    ["G2: only the keeper is inactive", { STUB_IS_ACTIVE_KEEPER: "3" }],
    ["G2: only the faucet is inactive", { STUB_IS_ACTIVE_FAUCET: "3" }],
    [
      "G3: the keeper's NRestarts changes between the two polls",
      { STUB_SHOW_NRESTARTS_KEEPER: "0,1" },
    ],
    [
      "G3: the faucet's MainPID changes between the two polls",
      { STUB_SHOW_MAINPID_FAUCET: `${FAUCET_PID},5151` },
    ],
    [
      "G3: the faucet keeps restarting (NRestarts rises at every 10 s poll)",
      { STUB_SHOW_NRESTARTS_FAUCET: "0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20" },
    ],
    ["G4: the positive control (node visible in the unit) fails", { STUB_NSENTER_POSITIVE: "1" }],
    ["G4: the units share init's mount namespace", { STUB_NS_UNIT: "mnt:[4026531841]" }],
    [
      "G4: only the faucet shares init's mount namespace",
      { STUB_SHOW_MAINPID_FAUCET: FAUCET_PID, [`STUB_NS_PID_${FAUCET_PID}`]: "mnt:[4026531841]" },
    ],
    [
      "G4: the faucet has a drop-in",
      {
        STUB_SHOW_DROPINPATHS_FAUCET: "/etc/systemd/system/pow-faucet.service.d/override.conf",
      },
    ],
    [
      "G4: the keeper's effective ProtectHome is read-only",
      { STUB_SHOW_PROTECTHOME_KEEPER: "read-only" },
    ],
    ["G4: the faucet's effective DynamicUser is no", { STUB_SHOW_DYNAMICUSER_FAUCET: "no" }],
    ["G4: the keeper's effective PrivateUsers is no", { STUB_SHOW_PRIVATEUSERS_KEEPER: "no" }],
  ];
  for (const [what, env] of variants) {
    it(`F6: ${what} → old release, units and env restored; .failed kept; health re-checked; "rolled back"; exit 1`, () => {
      const { repo, v1, r } = upgrade((repo) => onV2(repo, env));
      assertRolledBack(repo, v1, r);
    });
  }

  it("G3: control — NRestarts and MainPID that stay the same across the two polls are healthy", () => {
    const { repo, r } = upgrade(() => ({
      STUB_SHOW_NRESTARTS_KEEPER: "2,2",
      STUB_SHOW_MAINPID_FAUCET: `${FAUCET_PID},${FAUCET_PID}`,
    }));
    assertOk(r);
    assert.equal(releaseOf(repo.sys.opt), "// release v2\n");
  });

  it("F6: first install unhealthy (no $OPT.old) → both units stopped and disabled, exit 1", () => {
    const repo = buildFakeRepo();
    const r = repo.run(SYS, ["install"], { STUB_HEALTH: '{"ok":false}' });
    assert.equal(r.signal, null, show(r));
    assert.equal(r.status, 1, show(r));
    const start = systemctlIndex(r.calls, "restart");
    assert.ok(start >= 0, show(r));
    assert.ok(systemctlIndex(r.calls, "stop", start + 1) > start, show(r));
    assert.ok(systemctlIndex(r.calls, "disable", start + 1) > start, show(r));
    assertNoStagingLeft(repo);
  });

  it("G2: first install with only the keeper inactive → stopped and disabled, exit 1", () => {
    const repo = buildFakeRepo();
    const r = repo.run(SYS, ["install"], { STUB_IS_ACTIVE_KEEPER: "3" });
    assert.equal(r.signal, null, show(r));
    assert.equal(r.status, 1, show(r));
    const start = systemctlIndex(r.calls, "restart");
    assert.ok(start >= 0, show(r));
    assert.ok(systemctlIndex(r.calls, "disable", start + 1) > start, show(r));
  });
});

// ---------------------------------------------------------------- G6 failed rollback

describe("G6: a rollback that fails says so and exits 3", () => {
  function assertRollbackFailed(repo: FakeRepo, r: RunResult): void {
    assert.equal(r.signal, null, show(r));
    assert.equal(r.status, 3, show(r));
    assert.match(r.output, /rollback FAILED/);
    assert.ok(
      !/rolled back/.test(r.output),
      `claims "rolled back" after a failed rollback\n${show(r)}`,
    );
    assertNoStagingLeft(repo);
  }

  it("G6: mv $OPT $OPT.failed fails → exit 3, 'rollback FAILED', the old release is not lost", () => {
    const { repo, r } = upgrade((repo) => ({
      ...onV2(repo, { STUB_HEALTH: '{"ok":false}' }),
      STUB_MV_FAIL_DEST: repo.sys.optFailed,
    }));
    assertRollbackFailed(repo, r);
    assert.match(r.output, /STUB-MV-FAIL/, "the failing step's error is not shown");
    assert.ok(
      releaseOf(repo.sys.opt) === "// release v1\n" ||
        releaseOf(repo.sys.optOld) === "// release v1\n",
      `the old release is gone (neither $OPT nor $OPT.old holds v1)\n${show(r)}`,
    );
  });

  it("G6: mv $OPT.old $OPT fails → exit 3, 'rollback FAILED', $OPT.old still holds the old release", () => {
    const { repo, r } = upgrade((repo) => ({
      ...onV2(repo, { STUB_HEALTH: '{"ok":false}' }),
      STUB_MV_FAIL_DEST: repo.sys.opt,
      // The first mv onto $OPT is the swap ($OPT.new → $OPT); fail the next one (the rollback's).
      STUB_MV_FAIL_SKIP: "1",
    }));
    assertRollbackFailed(repo, r);
    assert.ok(
      sudoTargets(r.calls).some(
        (t) => t[0] === "mv" && t.includes(repo.sys.optNew) && t.at(-1) === repo.sys.opt,
      ),
      `the swap ($OPT.new → $OPT) did not happen, so the rollback's mv was not the one failed\n${show(r)}`,
    );
    assert.ok(/STUB-MV-FAIL/.test(r.output), "the failing step's error is not shown");
    assert.equal(releaseOf(repo.sys.optOld), "// release v1\n", "$OPT.old lost");
  });

  it("G6: the old release is not healthy after the rollback → exit 3, 'rollback FAILED' with the unit states", () => {
    // Not gated on v2: the old release fails its health check too.
    const { repo, v1, r } = upgrade(() => ({ STUB_IS_ACTIVE_FAUCET: "3" }));
    assertRollbackFailed(repo, r);
    assert.equal(releaseOf(repo.sys.opt), "// release v1\n", "old release not put back");
    assertEtcIsV1(repo, v1);
    assert.match(r.output, /pow-keeper/, "unit states not printed");
    assert.match(r.output, /pow-faucet/, "unit states not printed");
  });
});

// ---------------------------------------------------------------- G5 interrupted installs

/** Every path under dir with kind, mode, mtime (ns) and file content. */
function snapshotTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of walk(dir)) {
    const st = lstatSync(e.abs, { bigint: true });
    const body = e.kind === "file" ? (readable(e.abs) ?? "<unreadable>") : "";
    out[e.rel] = `${e.kind} ${(st.mode & 0o7777n).toString(8)} ${st.mtimeNs.toString()} ${body}`;
  }
  return out;
}

describe("G5: an interrupted install never loses the old release", () => {
  for (const sig of ["TERM", "HUP"]) {
    it(`G5: SIG${sig} right after mv $OPT $OPT.old → $OPT holds the old release, /etc restored; a second run keeps it`, () => {
      const { repo, v1, r } = upgrade((repo) => ({
        STUB_SIGNAL_AFTER_CMD: "mv",
        STUB_SIGNAL_AFTER_ARG: repo.sys.optOld,
        STUB_SIGNAL: sig,
      }));
      assert.ok(r.status !== 0, `an interrupted install exited 0\n${show(r)}`);
      assert.ok(
        sudoTargets(r.calls).some((t) => t[0] === "mv" && t.at(-1) === repo.sys.optOld),
        `the signal point (mv $OPT $OPT.old) was never reached\n${show(r)}`,
      );
      assert.equal(releaseOf(repo.sys.opt), "// release v1\n", `$OPT does not hold v1\n${show(r)}`);
      assertEtcIsV1(repo, v1);
      assertNoStagingLeft(repo);
      // A second, normal run must not delete the old release.
      const r2 = repo.run(SYS, ["install"]);
      assertOk(r2);
      assert.equal(releaseOf(repo.sys.opt), "// release v2\n");
      assert.equal(
        releaseOf(repo.sys.optOld),
        "// release v1\n",
        "old release deleted by the second run",
      );
    });
  }

  it("G5: SIGTERM in phase etc (after keeper.env is written) → previous units and env files restored, daemon-reload, old release untouched", () => {
    const { repo, v1, r } = upgrade((repo) => ({
      STUB_SIGNAL_AFTER_CMD: "mv",
      STUB_SIGNAL_AFTER_ARG: join(repo.sys.etc, "keeper.env"),
    }));
    assert.ok(r.status !== 0, show(r));
    const t = sudoTargets(r.calls);
    const hit = t.findIndex((x) => x[0] === "mv" && x.at(-1) === join(repo.sys.etc, "keeper.env"));
    assert.ok(hit >= 0, `the signal point was never reached\n${show(r)}`);
    assertEtcIsV1(repo, v1);
    assert.equal(releaseOf(repo.sys.opt), "// release v1\n", "old release touched");
    const sigAt = r.calls.findIndex(
      (c) =>
        c.cmd === "sudo" &&
        sudoTarget(c)[0] === "mv" &&
        sudoTarget(c).at(-1) === join(repo.sys.etc, "keeper.env"),
    );
    assert.ok(
      r.calls.some(
        (c, i) => i > sigAt && c.cmd === "systemctl" && verb(c.args) === "daemon-reload",
      ),
      `no daemon-reload after restoring /etc\n${show(r)}`,
    );
    assertNoStagingLeft(repo);
  });

  it("G5: SIGTERM in phase etc on a first install → the new units and env files are removed again", () => {
    const repo = buildFakeRepo();
    const r = repo.run(SYS, ["install"], {
      STUB_SIGNAL_AFTER_CMD: "mv",
      STUB_SIGNAL_AFTER_ARG: join(repo.sys.etc, "keeper.env"),
    });
    assert.ok(r.status !== 0, show(r));
    for (const f of [
      join(repo.sys.etc, "keeper.env"),
      join(repo.sys.etc, "faucet.env"),
      ...UNIT_NAMES.map((u) => join(repo.sys.units, u)),
    ]) {
      assert.ok(!existsSync(f), `${f} left behind after an interrupted first install`);
    }
    assert.ok(!existsSync(repo.sys.opt), "release swapped in");
    assertNoStagingLeft(repo);
  });

  it("G5: SIGTERM in phase pre (right after the root copy) → $OPT.new and staging removed; $OPT and /etc unchanged; nothing stopped or started", () => {
    const repo = buildFakeRepo();
    assertOk(repo.run(SYS, ["install"]));
    bumpToV2(repo);
    const optBefore = snapshotTree(repo.sys.opt);
    const etcBefore = snapshotTree(join(repo.sysRoot, "etc"));
    const r = repo.run(SYS, ["install"], {
      STUB_SIGNAL_AFTER_CMD: "cp",
      STUB_SIGNAL_AFTER_ARG: repo.sys.optNew,
    });
    assert.ok(r.status !== 0, show(r));
    assert.ok(
      sudoTargets(r.calls).some((t) => basename(t[0] ?? "") === "cp"),
      `the signal point (sudo cp into $OPT.new) was never reached\n${show(r)}`,
    );
    assertNoStagingLeft(repo);
    assert.deepEqual(snapshotTree(repo.sys.opt), optBefore, "$OPT changed");
    assert.deepEqual(snapshotTree(join(repo.sysRoot, "etc")), etcBefore, "/etc changed");
    for (const v of ["stop", "restart", "enable", "disable", "daemon-reload"]) {
      assert.ok(
        !r.calls.some((c) => c.cmd === "systemctl" && verb(c.args) === v),
        `systemctl ${v} in phase pre\n${show(r)}`,
      );
    }
  });

  it("G5: $OPT missing and $OPT.old present → 'previous install was interrupted' with the mv hint; $OPT.old kept; nothing changed", () => {
    const repo = buildFakeRepo();
    assertOk(repo.run(SYS, ["install"]));
    renameSync(repo.sys.opt, repo.sys.optOld);
    bumpToV2(repo);
    const before = snapshotTree(repo.sysRoot);
    const r = repo.run(SYS, ["install"]);
    assertRefused(r);
    assert.match(r.output, /previous install was interrupted/);
    assert.ok(
      r.output.includes(`mv ${repo.sys.optOld} ${repo.sys.opt}`),
      `no hint 'mv ${repo.sys.optOld} ${repo.sys.opt}'\n${show(r)}`,
    );
    assert.equal(releaseOf(repo.sys.optOld), "// release v1\n", "$OPT.old touched");
    assert.deepEqual(snapshotTree(repo.sysRoot), before, "something under POW_SYS_ROOT changed");
    assert.deepEqual(
      sudoTargets(r.calls).filter(
        (t) => !["test", "stat", "ls", "realpath", "readlink"].includes(basename(t[0] ?? "")),
      ),
      [],
      "sudo used for anything but a read-only check",
    );
    assertNoStagingLeft(repo);
  });
});

// ---------------------------------------------------------------- F8 env validation

describe("F8: env values are validated before any env file is written", () => {
  const bad: [string, string[]][] = [
    [
      "RPC_URL with an embedded newline",
      [`RPC_URL=$'${FAKE_RPC_URL}\\nNODE_OPTIONS=--require=/tmp/evil.js'`],
    ],
    ["RPC_URL with a space", [`RPC_URL='${FAKE_RPC_URL} x'`]],
    ["RPC_URL with an &", [`RPC_URL='${FAKE_RPC_URL}&x=1'`]],
    ["RPC_URL with a quote", [`RPC_URL='${FAKE_RPC_URL}"'`]],
    [
      "KEEPER_RPC_URL with an embedded newline",
      [`RPC_URL=${FAKE_RPC_URL}`, `KEEPER_RPC_URL=$'${KEEPER_RPC}\\nLOG_LEVEL=debug'`],
    ],
    [
      "KEEPER_RPC_URL on a non-devnet host",
      [`RPC_URL=${FAKE_RPC_URL}`, "KEEPER_RPC_URL=https://rpc.example.com/?api-key=FAKEKEYK2"],
    ],
    [
      "KEEPER_RPC_URL over plain http",
      [`RPC_URL=${FAKE_RPC_URL}`, "KEEPER_RPC_URL=http://devnet.helius-rpc.com/?api-key=FAKEKEYK2"],
    ],
    ["FAUCET_TRUST_PROXY=2", [`RPC_URL=${FAKE_RPC_URL}`, "FAUCET_TRUST_PROXY=2"]],
    ["FAUCET_TRUST_PROXY=yes", [`RPC_URL=${FAKE_RPC_URL}`, "FAUCET_TRUST_PROXY=yes"]],
    [
      "FAUCET_TRUST_PROXY with a newline",
      [`RPC_URL=${FAKE_RPC_URL}`, "FAUCET_TRUST_PROXY=$'1\\nNODE_OPTIONS=x'"],
    ],
    [
      "FAUCET_ALLOWED_ORIGIN with a path",
      [`RPC_URL=${FAKE_RPC_URL}`, "FAUCET_ALLOWED_ORIGIN=https://pow.markets/x"],
    ],
    [
      "FAUCET_ALLOWED_ORIGIN javascript:",
      [`RPC_URL=${FAKE_RPC_URL}`, "FAUCET_ALLOWED_ORIGIN='javascript:alert(1)'"],
    ],
    [
      "FAUCET_ALLOWED_ORIGIN with a newline",
      [`RPC_URL=${FAKE_RPC_URL}`, "FAUCET_ALLOWED_ORIGIN=$'https://pow.markets\\nNODE_OPTIONS=x'"],
    ],
  ];
  for (const [what, env] of bad) {
    it(`F8: ${what} → refused, no env file written, nothing started`, () => {
      const repo = buildFakeRepo({ env });
      const r = repo.run(SYS, ["install"]);
      assertRefused(r);
      for (const f of ["keeper.env", "faucet.env"]) {
        assert.ok(!existsSync(join(repo.sys.etc, f)), `${f} written despite a bad value`);
      }
      assert.equal(systemctlIndex(r.calls, "restart"), -1);
      assertNoStagingLeft(repo);
    });
  }
});

// ---------------------------------------------------------------- F10 source checks

describe("F10: credstore source keys must be regular files, mode 600/400", () => {
  it("F10: a symlinked source key is refused", () => {
    const repo = buildFakeRepo();
    const real = join(makeTmpDir("r3-linked"), "keeper.json");
    writeFileSync(real, readFileSync(repo.keys.keeper.path), { mode: 0o600 });
    chmodSync(real, 0o600);
    rmSync(repo.keys.keeper.path);
    symlinkSync(real, repo.keys.keeper.path);
    const r = repo.run(SYS, ["install"]);
    assertRefused(r);
    assert.ok(!existsSync(join(repo.sys.credstore, "keeper-key")), "symlinked key copied");
    assert.equal(systemctlIndex(r.calls, "restart"), -1);
    assertNoLooseKeyMaterial(repo);
    assertNoStagingLeft(repo);
  });

  for (const m of [0o644, 0o640, 0o604]) {
    it(`F10: a mode ${m.toString(8)} source key is refused`, () => {
      const repo = buildFakeRepo();
      chmodSync(repo.keys.faucetWallet.path, m);
      const r = repo.run(SYS, ["install"]);
      assertRefused(r);
      assert.ok(!existsSync(join(repo.sys.credstore, "faucet-wallet-key")), "loose key copied");
      assert.equal(systemctlIndex(r.calls, "restart"), -1);
      assertNoLooseKeyMaterial(repo);
      assertNoStagingLeft(repo);
    });
  }

  const CRED_NAMES = ["keeper-key", "mint-authority-key", "faucet-wallet-key"];

  function assertNoKeyCopied(repo: FakeRepo, r: RunResult, names = CRED_NAMES): void {
    assertRefused(r);
    for (const n of names) {
      assert.ok(!existsSync(join(repo.sys.credstore, n)), `${n} copied\n${show(r)}`);
      assert.ok(!existsSync(join(repo.sys.credstore, `.${n}.new`)), `.${n}.new left behind`);
    }
    assert.equal(systemctlIndex(r.calls, "restart"), -1, "services restarted after a refusal");
    assertNoLooseKeyMaterial(repo);
    assertNoStagingLeft(repo);
  }

  it("G7: a symlinked key directory is refused right before the copy (no key copied, nothing started, /etc put back)", () => {
    const repo = buildFakeRepo();
    const elsewhere = join(makeTmpDir("r3-keysdir"), "keys");
    renameSync(join(repo.root, "keys"), elsewhere);
    symlinkSync(elsewhere, join(repo.root, "keys"));
    const r = repo.run(SYS, ["install"]);
    assertNoKeyCopied(repo, r);
    for (const f of [
      join(repo.sys.etc, "keeper.env"),
      join(repo.sys.etc, "faucet.env"),
      ...UNIT_NAMES.map((u) => join(repo.sys.units, u)),
    ]) {
      assert.ok(!existsSync(f), `${f} left behind after the refusal`);
    }
  });

  it("G7: a key file over 4096 bytes is refused at the open-descriptor check (nothing copied)", () => {
    const repo = buildFakeRepo();
    const k = readFileSync(repo.keys.keeper.path, "utf8");
    writeFileSync(repo.keys.keeper.path, k + " ".repeat(5000));
    chmodSync(repo.keys.keeper.path, 0o600);
    assertNoKeyCopied(repo, repo.run(SYS, ["install"]), ["keeper-key"]);
  });

  it("G7: control — a key file of exactly 4096 bytes is accepted", () => {
    const repo = buildFakeRepo();
    const k = readFileSync(repo.keys.keeper.path, "utf8");
    writeFileSync(repo.keys.keeper.path, k + " ".repeat(4096 - Buffer.byteLength(k)));
    chmodSync(repo.keys.keeper.path, 0o600);
    assertOk(repo.run(SYS, ["install"]));
    assert.equal(statSync(join(repo.sys.credstore, "keeper-key")).size, 4096);
  });
});

// ---------------------------------------------------------------- G14 probe before /etc

describe("G14: the sandbox probe runs before anything under /etc is written", () => {
  it("G14: a failing probe during an upgrade writes and changes nothing under $POW_SYS_ROOT/etc", () => {
    const repo = buildFakeRepo();
    assertOk(repo.run(SYS, ["install"]));
    bumpToV2(repo);
    const before = snapshotTree(join(repo.sysRoot, "etc"));
    const r = repo.run(SYS, ["install"], { STUB_SDRUN_HOME: "0" });
    assertRefused(r);
    assert.deepEqual(snapshotTree(join(repo.sysRoot, "etc")), before, "/etc written or changed");
    assert.equal(releaseOf(repo.sys.opt), "// release v1\n", "release swapped in");
    assert.equal(systemctlIndex(r.calls, "restart"), -1);
    assertNoStagingLeft(repo);
  });

  it("G14: a failing probe on a first install leaves no file under $POW_SYS_ROOT/etc", () => {
    const repo = buildFakeRepo();
    const r = repo.run(SYS, ["install"], { STUB_SDRUN_POSITIVE: "1" });
    assertRefused(r);
    assert.deepEqual(
      walk(join(repo.sysRoot, "etc"))
        .filter((e) => e.kind !== "dir")
        .map((e) => e.rel),
      [],
      "files written under /etc before the probe",
    );
    assertNoStagingLeft(repo);
  });
});

// ---------------------------------------------------------------- G8 test seam

describe("G8: POW_SYS_ROOT and HOME cannot come from .env; POW_SYS_ROOT needs POW_TEST_ALLOW_SYS_ROOT=1", () => {
  function assertNothingTouched(repo: FakeRepo, r: RunResult): void {
    assertRefused(r);
    assert.deepEqual(sudoTargets(r.calls), [], "sudo used before the refusal");
    assert.deepEqual(
      walk(repo.sysRoot).map((e) => e.rel),
      [],
      "something created under POW_SYS_ROOT",
    );
    assertNoStagingLeft(repo);
  }

  for (const sub of ["install", "check"]) {
    it(`G8: ${sub} with POW_SYS_ROOT but without POW_TEST_ALLOW_SYS_ROOT → refused`, () => {
      const repo = buildFakeRepo();
      const r = repo.run(SYS, [sub], { POW_TEST_ALLOW_SYS_ROOT: undefined });
      assertNothingTouched(repo, r);
      assert.match(r.output, /POW_TEST_ALLOW_SYS_ROOT/);
    });
  }

  it("G8: POW_TEST_ALLOW_SYS_ROOT=0 → refused", () => {
    const repo = buildFakeRepo();
    const r = repo.run(SYS, ["install"], { POW_TEST_ALLOW_SYS_ROOT: "0" });
    assertNothingTouched(repo, r);
    assert.match(r.output, /POW_TEST_ALLOW_SYS_ROOT/);
  });

  it("G8: POW_TEST_ALLOW_SYS_ROOT=1 set only in .env → refused", () => {
    const repo = buildFakeRepo({ env: [`RPC_URL=${FAKE_RPC_URL}`, "POW_TEST_ALLOW_SYS_ROOT=1"] });
    const r = repo.run(SYS, ["install"], { POW_TEST_ALLOW_SYS_ROOT: undefined });
    assertNothingTouched(repo, r);
    assert.match(r.output, /POW_TEST_ALLOW_SYS_ROOT/);
  });

  for (const sub of ["install", "check"]) {
    it(`G8: ${sub} with POW_SYS_ROOT changed by .env → refused (names POW_SYS_ROOT and .env); neither root is used`, () => {
      const other = makeTmpDir("r3-envroot");
      const repo = buildFakeRepo({ env: [`RPC_URL=${FAKE_RPC_URL}`, `POW_SYS_ROOT=${other}`] });
      const r = repo.run(SYS, [sub]);
      assertNothingTouched(repo, r);
      assert.deepEqual(
        walk(other).map((e) => e.rel),
        [],
        ".env's POW_SYS_ROOT was used",
      );
      assert.match(r.output, /POW_SYS_ROOT/);
      assert.match(r.output, /\.env/);
    });

    it(`G8: ${sub} with HOME changed by .env → refused (names HOME and .env)`, () => {
      const other = makeTmpDir("r3-envhome");
      const repo = buildFakeRepo({ env: [`RPC_URL=${FAKE_RPC_URL}`, `HOME=${other}`] });
      const r = repo.run(SYS, [sub]);
      assertNothingTouched(repo, r);
      assert.deepEqual(by(r.calls, "systemd-run"), [], "probes ran with the .env HOME");
      assert.match(r.output, /\bHOME\b/);
      assert.match(r.output, /\.env/);
    });
  }

  it("G8: control — POW_SYS_ROOT with POW_TEST_ALLOW_SYS_ROOT=1 in the environment is honoured (with the warning)", () => {
    const repo = buildFakeRepo();
    const r = repo.run(SYS, ["check"]);
    assertOk(r);
    assert.match(r.output, /POW_SYS_ROOT/);
  });

  it("G8: without POW_SYS_ROOT, HOME comes from getent passwd and must be a directory (static)", () => {
    const text = readFileSync(join(SOURCE_ROOT, "scripts/devnet-services-system.sh"), "utf8");
    assert.match(text, /getent\s+passwd\s+"?\$\(id -u\)"?/, 'no getent passwd "$(id -u)"');
    assert.match(text, /\[\s+-d\s+"\$HOME"\s+\]/, 'no [ -d "$HOME" ]');
  });
});

// ---------------------------------------------------------------- G12 name rule exceptions

describe("G12: *keypair* code files are not key material", () => {
  it("G12: *keypair*.mts and *keypair*.cts in dist do not abort the install and ship", () => {
    const repo = buildFakeRepo();
    const d = join(repo.root, "services/common/dist/common/src");
    writeFileSync(join(d, "load-keypair.mts"), "export {};\n");
    writeFileSync(join(d, "load-keypair.cts"), "export {};\n");
    writeFileSync(join(d, "load-keypair.mjs"), "export {};\n");
    assertOk(repo.run(SYS, ["install"]));
    for (const f of ["load-keypair.mts", "load-keypair.cts", "load-keypair.mjs"]) {
      assert.ok(
        existsSync(join(repo.sys.opt, "services/common/dist/common/src", f)),
        `${f} not shipped`,
      );
    }
  });

  it("G12: control — a *keypair*.json in dist still aborts before any sudo", () => {
    const repo = buildFakeRepo();
    writeFileSync(join(repo.root, "services/common/dist/common/src/load-keypair.json"), "{}");
    const r = repo.run(SYS, ["install"]);
    assertRefused(r);
    assert.deepEqual(sudoTargets(r.calls), []);
  });
});

// ---------------------------------------------------------------- G1 systemd-run stub fidelity

describe("G1: the systemd-run stub parses IP lists like systemd", () => {
  function sdrun(repo: FakeRepo, prop: string) {
    return spawnSync(
      join(repo.stubBin, "systemd-run"),
      ["--wait", "--pipe", "--quiet", "-p", prop, "--", "test", "-r", "/etc/os-release"],
      { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: repo.home, STUB_LOG: repo.log } },
    );
  }

  for (const [prop, word] of [
    ["IPAddressDeny=localhost link-local multicast", "localhost"],
    ["IPAddressDeny=link-local multicast", "link-local"],
    ["IPAddressAllow=127.0.0.53 localhost", "localhost"],
    ["IPAddressDeny=10.0.0.0/8 any", "any"],
  ] as const) {
    it(`G1: -p '${prop}' → exit 1, "Failed to parse IP address prefix '${word}'"`, () => {
      const r = sdrun(buildFakeRepo(), prop);
      assert.equal(r.status, 1, r.stderr);
      assert.ok(r.stderr.includes(`Failed to parse IP address prefix '${word}'`), r.stderr);
    });
  }

  for (const prop of [
    "IPAddressDeny=localhost",
    "IPAddressDeny=multicast",
    "IPAddressAllow=127.0.0.53 127.0.0.54",
  ]) {
    it(`G1: -p '${prop}' is accepted`, () => {
      const r = sdrun(buildFakeRepo(), prop);
      assert.equal(r.status, 0, r.stderr);
    });
  }
});

// ---------------------------------------------------------------- G9 static

describe("G9: static checks of the scan", () => {
  const text = readFileSync(join(SOURCE_ROOT, "scripts/devnet-services-system.sh"), "utf8");

  it("G9: the content scan uses grep -rlzE (a key array over several lines is one record)", () => {
    assert.match(text, /grep\s+-rlzE\b/);
    assert.ok(!/grep\s+-rlE\b/.test(text), "a line-based grep -rlE content scan is left");
  });

  it("G9: the symlink listing is read with mapfile -d '' from find -print0", () => {
    assert.match(text, /mapfile\s+-d\s+''/);
    assert.match(text, /-type\s+l\s+-print0/);
  });
});

// ---------------------------------------------------------------- status / stop

describe("status and stop", () => {
  it("status only displays: exit 0 even when systemctl status and /health fail", () => {
    const repo = buildFakeRepo();
    const r = repo.run(SYS, ["status"], {
      STUB_SYSTEMCTL_STATUS_EXIT: "3",
      STUB_HEALTH: "",
      STUB_CURL_HEALTH_EXIT: "7",
    });
    assertOk(r);
  });

  it("stop stops both units", () => {
    const repo = buildFakeRepo();
    const r = repo.run(SYS, ["stop"]);
    assertOk(r);
    assert.ok(systemctlIndex(r.calls, "stop") >= 0, show(r));
  });
});

// ---------------------------------------------------------------- static script checks

describe("F2/F7/F11: static checks of the install script", () => {
  const text = readFileSync(join(SOURCE_ROOT, "scripts/devnet-services-system.sh"), "utf8");

  it("F11: no hard-coded /home/pow", () => {
    assert.ok(!text.includes("/home/pow"), "hard-coded /home/pow");
  });

  it("F7: never enable --now", () => {
    assert.ok(!/enable\s+--now/.test(text));
  });

  it("F2: the name scan never pipes into grep -q (find ... -print -quit)", () => {
    assert.ok(!/\bfind\b[^\n]*\|\s*grep\s+-q/.test(text), "find | grep -q");
    assert.ok(/-print\s+-quit/.test(text), "no find ... -print -quit");
  });

  it("F4: probe stderr is not discarded (no 2>/dev/null on a systemd-run line)", () => {
    for (const line of text.split("\n")) {
      if (/systemd-run/.test(line)) assert.ok(!line.includes("2>/dev/null"), line);
    }
  });
});

// ---------------------------------------------------------------- F15 old user-unit script

describe("F15: scripts/devnet-services.sh user-unit subcommands refuse", () => {
  for (const sub of ["install", "start", "stop", "status"]) {
    it(`F15: devnet-services.sh ${sub} exits 1 with a pointer to devnet-services-system.sh and touches no unit`, () => {
      const repo = buildFakeRepo();
      const r = repo.run(USER_SCRIPT, [sub]);
      assert.equal(r.signal, null, show(r));
      assert.equal(r.status, 1, show(r));
      assert.match(r.output, /devnet-services-system\.sh/);
      assert.deepEqual(by(r.calls, "systemctl"), [], "systemctl called");
      assert.deepEqual(by(r.calls, "systemd-run"), [], "systemd-run called");
      assert.ok(!existsSync(join(repo.home, ".config/systemd")), "user units installed");
      assert.ok(!existsSync(join(repo.home, ".config/pow-markets")), "user env dir created");
    });
  }

  for (const sub of ["install", "start", "stop", "status"]) {
    it(`G13: devnet-services.sh ${sub} refuses before lib.sh is sourced: no curl, config/devnet.json and the key directory untouched`, () => {
      const repo = buildFakeRepo();
      const cfg = join(repo.root, "config/devnet.json");
      const cfgBefore = readFileSync(cfg, "utf8");
      chmodSync(join(repo.root, "keys"), 0o750);
      const r = repo.run(USER_SCRIPT, [sub]);
      assert.equal(r.signal, null, show(r));
      assert.equal(r.status, 1, show(r));
      assert.match(r.output, /devnet-services-system\.sh/);
      assert.deepEqual(by(r.calls, "curl"), [], "the devnet guard (lib.sh) ran");
      assert.equal(readFileSync(cfg, "utf8"), cfgBefore, "config/devnet.json rewritten (cfg_set)");
      assert.equal(mode(join(repo.root, "keys")), 0o750, "key directory chmod-ed (lib.sh)");
    });

    it(`G13: devnet-services.sh ${sub} refuses with the pointer even without a .env`, () => {
      const repo = buildFakeRepo();
      rmSync(join(repo.root, ".env"));
      const r = repo.run(USER_SCRIPT, [sub]);
      assert.equal(r.signal, null, show(r));
      assert.equal(r.status, 1, show(r));
      assert.match(r.output, /devnet-services-system\.sh/);
      assert.ok(!/\.env missing/.test(r.output), `lib.sh ran first\n${show(r)}`);
    });
  }

  it("F15: check still works and no longer reports the user env file", () => {
    const repo = buildFakeRepo();
    const r = repo.run(USER_SCRIPT, ["check"]);
    assertOk(r);
    assert.ok(!/services\.env|env file/.test(r.output), r.output);
  });

  it("F15: the POW_ALLOW_UNSANDBOXED probe is gone", () => {
    const text = readFileSync(join(SOURCE_ROOT, "scripts/devnet-services.sh"), "utf8");
    assert.ok(!text.includes("POW_ALLOW_UNSANDBOXED"));
  });
});

// ---------------------------------------------------------------- Round 3c (H1–H4)

const SYS_TEXT = () => readFileSync(join(SOURCE_ROOT, "scripts/devnet-services-system.sh"), "utf8");
/** H2: $OPT.INSTALL-BROKEN (root-written via sudo, in world-readable /opt, checked without sudo). */
const markerOf = (repo: FakeRepo) => `${repo.sys.opt}.INSTALL-BROKEN`;

describe("H1: a signal around the rollback never skips it", () => {
  const points: ["now" | "next-sudo", string][] = [
    ["now", "when"],
    ["next-sudo", "right after the first sudo command after"],
  ];
  for (const [at, when] of points)
    for (const sig of ["TERM", "HUP", "INT"]) {
      it(`H1: SIG${sig} sent ${when} "not healthy" is printed → the run still ends "rolled back" or "rollback FAILED", and $OPT holds the old release`, () => {
        const repo = buildFakeRepo();
        assertOk(repo.run(SYS, ["install"]));
        bumpToV2(repo);
        const r = repo.run(SYS, ["install"], onV2(repo, { STUB_HEALTH: '{"ok":false}' }), {
          signalOnStderr: { text: "not healthy", signal: sig, at },
        });
        assert.ok(existsSync(`${repo.log}.signalled-out`), `the signal was never sent\n${show(r)}`);
        assert.match(r.output, /rolled back|rollback FAILED/, show(r));
        assert.ok(r.status === 1 || r.status === 3, show(r));
        assert.equal(
          releaseOf(repo.sys.opt),
          "// release v1\n",
          `$OPT does not hold v1\n${show(r)}`,
        );
      });
    }

  it("H1: static — on the unhealthy path `trap '' INT TERM HUP` comes before PHASE=done", () => {
    const lines = SYS_TEXT().split("\n");
    const done = lines.findIndex((l) => /install done/.test(l));
    assert.ok(done >= 0, "no 'install done' line");
    const call = lines.findIndex((l, i) => i > done && /^\s*rollback\b/.test(l));
    assert.ok(call > done, "no rollback call on the unhealthy path of cmd_install");
    // The unhealthy path: after the healthy branch's return, up to the rollback call.
    const ret = lines.findIndex((l, i) => i > done && /^\s*return 0\b/.test(l));
    const seg = lines.slice(ret > done && ret < call ? ret + 1 : done + 1, call);
    const trapAt = seg.findIndex((l) => /^\s*trap\s+''\s+INT\s+TERM\s+HUP\s*$/.test(l));
    const phaseAt = seg.findIndex((l) => /^\s*PHASE=done\s*$/.test(l));
    assert.ok(trapAt >= 0, `no trap '' INT TERM HUP before the rollback:\n${seg.join("\n")}`);
    if (phaseAt >= 0)
      assert.ok(trapAt < phaseAt, `PHASE=done before trap '' INT TERM HUP:\n${seg.join("\n")}`);
  });
});

describe("H2: after a failed rollback the marker $OPT.INSTALL-BROKEN blocks install", () => {
  /** The marker is checked with a plain [ -e ]: the refusal runs no sudo at all (F2 rule kept). */
  function assertNoSudo(r: RunResult): void {
    assert.deepEqual(sudoTargets(r.calls), [], `sudo used before the refusal\n${show(r)}`);
  }

  it("H2: an exit 3 (mv $OPT $OPT.failed fails) writes the marker through sudo; a second install is refused ('a previous rollback failed', names the marker); $OPT.old and prev/ unchanged", () => {
    const { repo, r } = upgrade((repo) => ({
      ...onV2(repo, { STUB_HEALTH: '{"ok":false}' }),
      STUB_MV_FAIL_DEST: repo.sys.optFailed,
    }));
    assert.equal(r.status, 3, show(r));
    assert.ok(existsSync(markerOf(repo)), `no ${markerOf(repo)} after exit 3\n${show(r)}`);
    assert.ok(
      by(r.calls, "sudo").some((c) => c.args.some((a) => a === markerOf(repo))),
      "the marker was not written through sudo",
    );
    assert.equal(releaseOf(repo.sys.optOld), "// release v1\n", "precondition: v1 in $OPT.old");
    const optOld = snapshotTree(repo.sys.optOld);
    const prev = snapshotTree(repo.sys.prev);
    const all = snapshotTree(repo.sysRoot);
    const r2 = repo.run(SYS, ["install"]);
    assertRefused(r2);
    assert.match(r2.output, /a previous rollback failed/);
    assert.ok(r2.output.includes(markerOf(repo)), `the hint does not name the marker\n${show(r2)}`);
    assertNoSudo(r2);
    assert.deepEqual(snapshotTree(repo.sys.optOld), optOld, "$OPT.old changed");
    assert.deepEqual(snapshotTree(repo.sys.prev), prev, "prev/ changed");
    assert.deepEqual(snapshotTree(repo.sysRoot), all, "something under POW_SYS_ROOT changed");
    assert.ok(
      !by(r2.calls, "npm").some((c) => c.args.includes("--omit=dev")),
      "a release was staged",
    );
    assertNoStagingLeft(repo);
  });

  it("H2: an exit 3 because the old release is unhealthy also writes the marker, and install then refuses", () => {
    const { repo, r } = upgrade(() => ({ STUB_IS_ACTIVE_FAUCET: "3" }));
    assert.equal(r.status, 3, show(r));
    assert.ok(existsSync(markerOf(repo)), `no marker after exit 3\n${show(r)}`);
    const before = snapshotTree(repo.sysRoot);
    const r2 = repo.run(SYS, ["install"]);
    assertRefused(r2);
    assert.match(r2.output, /a previous rollback failed/);
    assertNoSudo(r2);
    assert.deepEqual(snapshotTree(repo.sysRoot), before);
  });

  it("H2: a failed /etc restore in the trap (phase etc) writes the marker", () => {
    const { repo, r } = upgrade((repo) => ({
      STUB_SIGNAL_AFTER_CMD: "mv",
      STUB_SIGNAL_AFTER_ARG: join(repo.sys.etc, "keeper.env"),
      // The first mv onto keeper.env (writing it) is the signal point; the restore's mv fails.
      STUB_MV_FAIL_DEST: join(repo.sys.etc, "keeper.env"),
      STUB_MV_FAIL_SKIP: "1",
    }));
    assert.ok(r.status !== 0, show(r));
    assert.match(r.output, /STUB-MV-FAIL/, `the restore's mv was never attempted\n${show(r)}`);
    assert.ok(existsSync(markerOf(repo)), `no marker after a failed /etc restore\n${show(r)}`);
    const r2 = repo.run(SYS, ["install"]);
    assertRefused(r2);
    assert.match(r2.output, /a previous rollback failed/);
  });

  it("H2: with the marker present, install refuses without writing anything; check still works", () => {
    const repo = buildFakeRepo();
    assertOk(repo.run(SYS, ["install"]));
    writeFileSync(markerOf(repo), "rollback failed\n", { mode: 0o600 });
    const before = snapshotTree(repo.sysRoot);
    const r = repo.run(SYS, ["install"]);
    assertRefused(r);
    assert.match(r.output, /a previous rollback failed/);
    assertNoSudo(r);
    assert.deepEqual(snapshotTree(repo.sysRoot), before);
    assertNoStagingLeft(repo);
    const c = repo.run(SYS, ["check"]);
    assertOk(c);
    assert.ok(by(c.calls, "systemd-run").length > 0, "check did not probe");
  });

  it("H2: control — a healthy install writes no marker; a successful rollback (exit 1) writes none", () => {
    const repo = buildFakeRepo();
    assertOk(repo.run(SYS, ["install"]));
    assert.ok(!existsSync(markerOf(repo)));
    bumpToV2(repo);
    const r = repo.run(SYS, ["install"], onV2(repo, { STUB_HEALTH: '{"ok":false}' }));
    assert.equal(r.status, 1, show(r));
    assert.ok(!existsSync(markerOf(repo)), "marker written after a successful rollback");
  });
});

describe("H3: the captured SYS and ORIG_HOME are read-only; .env cannot reassign them", () => {
  function assertNothingTouched(repo: FakeRepo, r: RunResult, other: string): void {
    assertRefused(r);
    assert.deepEqual(sudoTargets(r.calls), [], "sudo used before the refusal");
    assert.deepEqual(
      walk(repo.sysRoot).map((e) => e.rel),
      [],
      "something created under POW_SYS_ROOT",
    );
    assert.deepEqual(
      walk(other).map((e) => e.rel),
      [],
      ".env's root was used",
    );
    assertNoStagingLeft(repo);
  }

  for (const sub of ["install", "check"]) {
    it(`H3: ${sub} with .env setting both SYS= and POW_SYS_ROOT= to another dir → refused, nothing written`, () => {
      const other = makeTmpDir("r3-envsys");
      const repo = buildFakeRepo({
        env: [`RPC_URL=${FAKE_RPC_URL}`, `SYS=${other}`, `POW_SYS_ROOT=${other}`],
      });
      assertNothingTouched(repo, repo.run(SYS, [sub]), other);
    });

    it(`H3: ${sub} with .env setting both ORIG_HOME= and HOME= to another dir → refused, nothing written`, () => {
      const other = makeTmpDir("r3-envorighome");
      const repo = buildFakeRepo({
        env: [`RPC_URL=${FAKE_RPC_URL}`, `ORIG_HOME=${other}`, `HOME=${other}`],
      });
      const r = repo.run(SYS, [sub]);
      assertNothingTouched(repo, r, other);
      assert.deepEqual(by(r.calls, "systemd-run"), [], "probes ran with the .env HOME");
    });
  }

  it("H3: static — `readonly SYS ORIG_HOME` comes after the capture and before lib.sh is sourced", () => {
    const lines = SYS_TEXT().split("\n");
    const ro = lines.findIndex((l) => /^\s*readonly\s+(?=.*\bSYS\b)(?=.*\bORIG_HOME\b)/.test(l));
    const lib = lines.findIndex((l) => /^\s*\.\s+.*devnet\/lib\.sh/.test(l));
    const capSys = lines.findIndex((l) => /^\s*SYS=/.test(l));
    const capHome = lines.findIndex((l) => /^\s*ORIG_HOME=/.test(l));
    assert.ok(ro >= 0, "no readonly SYS ORIG_HOME");
    assert.ok(lib > ro, "readonly is not before lib.sh is sourced");
    assert.ok(
      capSys >= 0 && capSys < ro && capHome >= 0 && capHome < ro,
      "readonly before the capture",
    );
  });
});

describe("H4: every mv onto $OPT, $OPT.old or $OPT.failed uses -T", () => {
  /** Each `sudo mv ...` command in the script's code (not inside a quoted string or a comment). */
  function sudoMvCommands(text: string): string[] {
    const out: string[] = [];
    let sq = false;
    let dq = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (ch === "\\" && !sq) {
        i++;
        continue;
      }
      if (!dq && ch === "'") sq = !sq;
      else if (!sq && ch === '"') dq = !dq;
      else if (!sq && !dq && ch === "#" && (i === 0 || /\s/.test(text[i - 1]!))) {
        while (i < text.length && text[i] !== "\n") i++;
      } else if (
        !sq &&
        !dq &&
        text.startsWith("sudo mv", i) &&
        (i === 0 || /[\s;({&|]/.test(text[i - 1]!))
      ) {
        // The command runs to the first unquoted ; | & } or newline.
        let j = i;
        let q = "";
        for (; j < text.length; j++) {
          const c = text[j]!;
          if (q) {
            if (c === q) q = "";
          } else if (c === '"' || c === "'") q = c;
          else if (/[;|&}\n]/.test(c)) break;
        }
        out.push(text.slice(i, j).trim());
        i = j - 1;
      }
    }
    return out;
  }

  it("H4: static — each sudo mv whose destination is $OPT, $OPT.old or $OPT.failed has -T", () => {
    const cmds = sudoMvCommands(SYS_TEXT());
    const dests = new Set([
      '"$OPT"',
      '"$OPT.old"',
      '"$OPT.failed"',
      "$OPT",
      "$OPT.old",
      "$OPT.failed",
    ]);
    const onto = cmds.filter((c) => dests.has(c.split(/\s+/).at(-1) ?? ""));
    assert.ok(onto.length >= 4, `expected the swap and rollback moves, found:\n${onto.join("\n")}`);
    for (const c of onto) {
      const flags = c
        .split(/\s+/)
        .slice(2)
        .filter((w) => /^-[A-Za-z]+$/.test(w) || w === "--no-target-directory");
      assert.ok(
        flags.some((f) => f === "--no-target-directory" || f.includes("T")),
        `mv without -T: ${c}`,
      );
    }
  });
});
