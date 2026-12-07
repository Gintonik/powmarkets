// scripts/devnet-web-system.sh (docs/webapp.md §1.1–1.4, docs/relay.md §1/§7/§13, docs/oracle.md
// §14.5; the F/G/H rules of services/REVIEW-3-DECISIONS.md), run inside a temporary fake repo
// (../helpers/install-repo.ts) with POW_SYS_ROOT, a temp HOME/TMPDIR and recording stubs for sudo,
// systemctl, systemd-run, nsenter, curl, npm, install, journalctl, caddy, apt-get and gpg. No sudo, no
// systemd, no network, no real .env or keys.
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  copyFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import {
  hardeningBlock,
  sdrunCommand,
  sdrunProperties,
  sudoTarget,
  walk,
} from "../../../common/test/helpers/fake-repo.ts";
import {
  ACME,
  APT_CADDYFILE,
  FAKE_KEY,
  FAKE_RPC_URL,
  PUBLIC_DEVNET_RPC,
  RELAY_PID,
  RELAY_UID,
  SOURCE_ROOT,
  UNIT_NAMES,
  WEB_PID,
  WEB_UID,
  buildFakeRepo,
  inboxState,
  type FakeRepo,
  type RunResult,
  type StubCall,
} from "../helpers/install-repo.ts";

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
    !/Permission denied|Operation not permitted|absolute path to a stubbed command|unprefixed system path|unknown probe|unknown command|resolved via PATH/i.test(
      r.output,
    ),
    `failed on a real system path or a stub misuse, not a refusal\n${show(r)}`,
  );
  if (why) assert.match(r.output, why, show(r));
}

const by = (calls: StubCall[], cmd: string) => calls.filter((c) => c.cmd === cmd);
const sudoTargets = (calls: StubCall[]) => by(calls, "sudo").map(sudoTarget);
const idx = (calls: StubCall[], pred: (c: StubCall) => boolean, from = 0) => {
  for (let i = from; i < calls.length; i++) if (pred(calls[i]!)) return i;
  return -1;
};
const lastIdx = (calls: StubCall[], pred: (c: StubCall) => boolean) => {
  for (let i = calls.length - 1; i >= 0; i--) if (pred(calls[i]!)) return i;
  return -1;
};
const mode = (p: string) => statSync(p).mode & 0o777;
const read = (p: string) => readFileSync(p, "utf8");
const isSudo = (c: StubCall, ...words: string[]) =>
  c.cmd === "sudo" && words.every((w, i) => sudoTarget(c)[i] === w);
const systemctl = (c: StubCall, verb: string) => c.cmd === "systemctl" && c.args.includes(verb);

function parseEnvFile(path: string): Record<string, string> {
  const m: Record<string, string> = {};
  for (const l of read(path).split("\n")) {
    if (l.trim() === "") continue;
    const i = l.indexOf("=");
    assert.ok(i > 0, `bad env line in ${path}: ${l}`);
    m[l.slice(0, i)] = l.slice(i + 1);
  }
  return m;
}

/** No sudo argv ever names the key directory or a key file (G7). */
function assertNoKeyPathInSudo(repo: FakeRepo, calls: StubCall[]): void {
  const keyDir = join(repo.root, "keys");
  // A path argument into the key directory (the scan's `-path */keys/*` glob is not a path).
  const isKeyPath = (a: string) =>
    !a.includes("*") &&
    (a.startsWith(keyDir) || /(^|\/)keys(\/|$)/.test(a) || a.endsWith("relay.json"));
  for (const c of by(calls, "sudo")) {
    for (const a of c.args) {
      assert.ok(!isKeyPath(a), `sudo argv names a key path: ${c.args.join(" ")}`);
    }
  }
  assert.ok(!by(calls, "sudo").some((c) => c.cwd.startsWith(join(repo.root, "keys"))));
}

/** The API key never appears in any argv (lib.sh's own getGenesisHash curl is the L6 exception). */
function assertApiKeyNotInArgv(calls: StubCall[]): void {
  for (const c of calls) {
    if (c.cmd === "curl" && c.args.some((a) => a.includes("getGenesisHash"))) continue;
    assert.ok(
      !c.args.some((a) => a.includes(FAKE_KEY)),
      `API key in argv of ${c.cmd}: ${c.args.join(" ")}`,
    );
  }
}

function assertNothingInstalled(repo: FakeRepo): void {
  for (const p of [
    repo.sys.opt,
    repo.sys.optNew,
    join(repo.sys.etc, "web.env"),
    join(repo.sys.credstore, "relay-key"),
    join(repo.sys.units, "pow-web.service"),
  ]) {
    assert.ok(!existsSync(p), `${p} was written`);
  }
  assert.equal(
    read(join(repo.sys.caddy, "Caddyfile")),
    APT_CADDYFILE,
    "/etc/caddy/Caddyfile changed",
  );
}

/** The release allowlist (F2 + docs/webapp.md §1.2 + the project lead's decision 1). */
const ALLOW = [
  /^services\/package(-lock)?\.json$/,
  /^services\/(common|keeper|faucet|web|relay)\/package\.json$/,
  /^services\/(common|web|relay)\/dist\//,
  /^services\/node_modules\//,
  /^services\/web\/data\/(blocked-words|hidden-markets)\.txt$/,
  /^services\/caddy\/Caddyfile$/,
  /^config\/(devnet|web-devnet)\.json$/,
  /^config\/regions\.yaml$/,
  /^target\/idl\/pow_markets\.json$/,
  /^app\/out\//,
  /^app\/out-meta\/csp\.caddy$/,
  /^oracle\/(sources\.yaml|sources\.lock\.json|display\.yaml)$/,
  /^node\/bin\/node$/,
];

/** Writes a new release marker into the fake dist (for upgrade tests). */
function bumpRelease(repo: FakeRepo, v: string): void {
  const p = join(repo.root, "services/web/dist/services/web/src/main.js");
  writeFileSync(p, read(p).replace(/^\/\/ release v\d+/m, `// release ${v}`));
}
const RELEASE_MARK = (repo: FakeRepo) => ({
  STUB_FAULT_WHEN_FILE: join(repo.sys.opt, "services/web/dist/services/web/src/main.js"),
  STUB_FAULT_WHEN_TEXT: "release v2",
});

// ---------------------------------------------------------------- healthy first install

describe("install: a healthy first install", () => {
  let repo: FakeRepo;
  let r: RunResult;
  before(() => {
    repo = buildFakeRepo();
    r = repo.run(["install"]);
  });

  it("exits 0, prints the POW_SYS_ROOT warning, and every system path is under POW_SYS_ROOT", () => {
    assertOk(r);
    assert.match(r.output, /POW_SYS_ROOT/);
    assert.ok(by(r.calls, "sudo").length > 0);
  });

  it("the release holds the allowlist and nothing else (no src, tests, keeper dist, inbox, app source, .env, sqlite)", () => {
    const files = walk(repo.sys.opt).filter((e) => e.kind !== "dir");
    const extra = files.filter((e) => !ALLOW.some((re) => re.test(e.rel))).map((e) => e.rel);
    assert.deepEqual(extra, [], "files outside the allowlist");
    const rels = new Set(files.map((e) => e.rel));
    for (const need of [
      "services/web/dist/services/web/src/main.js",
      "services/web/dist/services/web/src/oracle.js",
      "services/relay/dist/relay/src/main.js",
      "services/common/dist/common/src/log.js",
      "services/web/dist/services/common/src/log.js",
      "services/web/dist/oracle/src/rules.js",
      "services/web/dist/oracle/src/days.js",
      "services/web/dist/services/faucet/src/ip.js",
      "services/node_modules/yaml/package.json",
      "services/web/data/blocked-words.txt",
      "services/web/data/hidden-markets.txt",
      "services/caddy/Caddyfile",
      "config/devnet.json",
      "config/web-devnet.json",
      "config/regions.yaml",
      "target/idl/pow_markets.json",
      "app/out/index.html",
      "app/out/m/index.html",
      "app/out-meta/csp.caddy",
      "oracle/sources.yaml",
      "oracle/sources.lock.json",
      "oracle/display.yaml",
      "node/bin/node",
    ]) {
      assert.ok(rels.has(need), `${need} missing from the release`);
    }
    for (const gone of [
      "services/keeper/dist/keeper/src/main.js",
      "services/web/src/main.ts",
      "services/.env.local",
      "services/web/web.sqlite",
      "oracle/src/inbox/main.ts",
      "oracle/src/rules.ts",
      "app/src/page.tsx",
      "app/out-meta/notes.txt",
    ]) {
      assert.ok(!rels.has(gone), `${gone} shipped`);
    }
  });

  it("only the single node binary is copied, executable", () => {
    const node = join(repo.sys.opt, "node/bin/node");
    assert.equal(read(node), read(join(repo.nodeDir, "bin/node")));
    assert.ok((mode(node) & 0o111) !== 0);
    assert.deepEqual(
      walk(join(repo.sys.opt, "node"))
        .filter((e) => e.kind !== "dir")
        .map((e) => e.rel),
      ["bin/node"],
    );
  });

  it("the release Caddyfile serves /opt/pow-web/app (never /opt/pow-markets) and is what /etc/caddy/Caddyfile now holds (0644)", () => {
    const rel = read(join(repo.sys.opt, "services/caddy/Caddyfile"));
    assert.match(rel, /root \* \/opt\/pow-web\/app\/out\n/);
    assert.match(rel, /import \/opt\/pow-web\/app\/out-meta\/csp\.caddy\n/);
    assert.ok(!rel.includes("/opt/pow-markets"), "release Caddyfile names /opt/pow-markets");
    const etc = join(repo.sys.caddy, "Caddyfile");
    assert.equal(read(etc), rel);
    assert.equal(mode(etc), 0o644);
    // Apart from the two paths, it is the reviewed services/caddy/Caddyfile.
    assert.equal(
      rel,
      read(join(SOURCE_ROOT, "services/caddy/Caddyfile")).replaceAll(
        "/opt/pow-markets/app/",
        "/opt/pow-web/app/",
      ),
    );
  });

  it("npm ci --omit=dev --ignore-scripts runs unprivileged in a 0700 staging dir under TMPDIR", () => {
    const ci = by(r.calls, "npm").filter((c) => c.args.includes("--omit=dev"));
    assert.equal(ci.length, 1, show(r));
    assert.ok(ci[0]!.args.includes("--ignore-scripts"));
    assert.ok(ci[0]!.cwd.startsWith(repo.tmp + "/"), ci[0]!.cwd);
    assert.equal(basename(ci[0]!.cwd), "services");
    assert.equal(read(`${repo.log}.staging-mode`).trim(), "700");
    assert.ok(!sudoTargets(r.calls).some((t) => t[0] === "npm"), "npm run as root");
  });

  it("staging and $OPT.new are gone; $OPT is 0755, nothing group/other-writable, everything world-readable", () => {
    assert.deepEqual(
      walk(repo.tmp)
        .filter((e) => !e.rel.includes("/"))
        .map((e) => e.rel),
      [],
    );
    assert.ok(!existsSync(repo.sys.optNew));
    assert.equal(mode(repo.sys.opt), 0o755);
    for (const e of walk(repo.sys.opt)) {
      if (e.kind === "link") continue;
      const m = mode(e.abs);
      assert.equal(m & 0o022, 0, `${e.rel} is group/other-writable`);
      assert.ok((m & 0o004) !== 0, `${e.rel} is not world-readable`);
    }
  });

  it("$OPT.new is created root 0700 and the copy keeps it root-owned (cp -a --no-preserve=ownership, chown root:root)", () => {
    const mk = sudoTargets(r.calls).find(
      (t) => t[0] === "install" && t.includes("-d") && t.at(-1) === repo.sys.optNew,
    );
    assert.ok(mk, show(r));
    assert.equal(mk[mk.indexOf("-m") + 1], "0700");
    assert.ok(
      sudoTargets(r.calls).some((t) => t[0] === "cp" && t.includes("--no-preserve=ownership")),
    );
    assert.ok(sudoTargets(r.calls).some((t) => t[0] === "chown" && t.includes("root:root")));
  });

  it("web.env (0600) holds the Helius RPC_URL, WEB_ORIGIN=https://pow.markets, WEB_TRUST_PROXY=1", () => {
    const p = join(repo.sys.etc, "web.env");
    assert.equal(mode(p), 0o600);
    const e = parseEnvFile(p);
    assert.equal(e.RPC_URL, FAKE_RPC_URL);
    assert.equal(e.WEB_ORIGIN, "https://pow.markets");
    assert.equal(e.WEB_TRUST_PROXY, "1");
    assert.equal(e.LOG_LEVEL, "info");
  });

  it("relay.env (0600) has the public devnet RPC, RELAY_TRUST_PROXY=1 and every docs/relay.md §7 limit at its default; no Helius", () => {
    const p = join(repo.sys.etc, "relay.env");
    assert.equal(mode(p), 0o600);
    const t = read(p);
    assert.ok(!/helius/i.test(t) && !t.includes(FAKE_KEY), t);
    assert.deepEqual(parseEnvFile(p), {
      RELAY_RPC_URL: PUBLIC_DEVNET_RPC,
      RELAY_TRUST_PROXY: "1",
      LOG_LEVEL: "info",
      RELAY_MAX_CU_PRICE: "100000",
      RELAY_MAX_SLIPPAGE_BPS: "500",
      RELAY_MIN_LAMPORTS: "50000000",
      RELAY_DAILY_CAP_LAMPORTS: "2000000000",
      RELAY_WALLET_TX_PER_DAY: "300",
      RELAY_WALLET_ATA_PER_DAY: "10",
      RELAY_IP_TX_PER_DAY: "1000",
      RELAY_IP_ATA_PER_DAY: "30",
    });
  });

  it("env files are written via install -m 600 from stdin to a fresh temp name, then moved (F9)", () => {
    for (const n of ["web.env", "relay.env", "caddy.env"]) {
      const tmp = join(repo.sys.etc, `.${n}.new`);
      const i = idx(r.calls, (c) => isSudo(c, "install") && sudoTarget(c).at(-1) === tmp);
      assert.ok(i >= 0, `${n}: no install to ${tmp}`);
      const t = sudoTarget(r.calls[i]!);
      assert.equal(t[t.indexOf("-m") + 1], "600");
      assert.ok(t.includes("/dev/stdin"));
      assert.ok(
        idx(r.calls, (c) => isSudo(c, "mv") && sudoTarget(c).at(-1) === join(repo.sys.etc, n), i) >
          i,
      );
    }
    assert.deepEqual(parseEnvFile(join(repo.sys.etc, "caddy.env")), { POW_ACME_EMAIL: ACME });
  });

  it("the relay key is copied 0400 to /etc/credstore/relay-key through the user's fd; no other key is copied", () => {
    const p = join(repo.sys.credstore, "relay-key");
    assert.equal(mode(p), 0o400);
    assert.equal(read(p), read(repo.keys.relay.path));
    assert.deepEqual(
      walk(repo.sys.credstore).map((e) => e.rel),
      ["relay-key"],
    );
    assertNoKeyPathInSudo(repo, r.calls);
  });

  it("no API key value in any argv", () => {
    assertApiKeyNotInArgv(r.calls);
  });

  it("the units are installed 0644, byte-identical to services/systemd/system; the feed dir exists 0755", () => {
    for (const u of UNIT_NAMES) {
      const p = join(repo.sys.units, u);
      assert.equal(mode(p), 0o644);
      assert.equal(read(p), read(join(SOURCE_ROOT, "services/systemd/system", u)));
    }
    assert.equal(mode(repo.sys.feed), 0o755);
  });

  it("the Caddy drop-in loads caddy.env and creates /run/caddy 0750 for the admin socket, nothing else", () => {
    const t = read(join(repo.sys.dropin, "pow-markets.conf"));
    assert.match(t, /^\[Service\]\n/m);
    assert.deepEqual(
      t.split("\n").filter((l) => /^[A-Za-z]+=/.test(l)),
      [
        "EnvironmentFile=/etc/pow-markets/caddy.env",
        "RuntimeDirectory=caddy",
        "RuntimeDirectoryMode=0750",
      ],
      t,
    );
  });

  it("the installed Caddyfile's admin API is the unix socket, never loopback TCP", () => {
    const t = read(join(repo.sys.caddy, "Caddyfile"));
    const admin = t
      .split("\n")
      .filter((l) => /^\s*admin\s/.test(l))
      .map((l) => l.trim());
    assert.deepEqual(admin, ["admin unix//run/caddy/admin.sock"]);
    assert.ok(!t.includes("2019") && !/admin\s+(localhost|127\.|\[?::1)/.test(t), t);
  });

  it("first install over the apt Caddyfile (no admin line): Caddy is restarted, not reloaded", () => {
    const caddy = by(r.calls, "systemctl").filter((c) => c.args.includes("caddy.service"));
    assert.ok(
      caddy.some((c) => c.args.includes("restart")),
      show(r),
    );
    assert.ok(!caddy.some((c) => c.args.includes("reload-or-restart")), show(r));
  });

  it("F4: the sandbox probe (DynamicUser + each unit's hardening block) runs before /etc is backed up", () => {
    for (const name of UNIT_NAMES) {
      const block = hardeningBlock(read(join(repo.root, "services/systemd/system", name)))!;
      const want = [...block, "DynamicUser=yes"];
      const probes = by(r.calls, "systemd-run").filter((c) => {
        const props = new Set(sdrunProperties(c.args));
        return want.every((w) => props.has(w));
      });
      const cmds = probes.map((c) => sdrunCommand(c.args).join(" "));
      assert.ok(cmds.includes("test -r /etc/os-release"), `${name}: no positive control`);
      assert.ok(cmds.includes(`test -e ${repo.home}`), `${name}: no $HOME probe`);
    }
    const probe = idx(r.calls, (c) => c.cmd === "systemd-run");
    const backup = idx(
      r.calls,
      (c) => isSudo(c, "install") && sudoTarget(c).at(-1) === repo.sys.prev,
    );
    assert.ok(probe >= 0 && backup > probe, `probe at ${probe}, backup at ${backup}`);
  });

  it("order: units restart and are healthy BEFORE caddy validate, validate (as the user, e-mail via env) BEFORE the Caddyfile is installed, then reload, then the port-80 check", () => {
    const restart = lastIdx(
      r.calls,
      (c) => systemctl(c, "restart") && c.args.includes("pow-web.service"),
    );
    const health = idx(
      r.calls,
      (c) => c.cmd === "curl" && c.args.includes("http://127.0.0.1:8790/health"),
      restart,
    );
    const validate = idx(r.calls, (c) => c.cmd === "caddy" && c.args[0] === "validate");
    const caddyfile = idx(
      r.calls,
      (c) =>
        isSudo(c, "install") && sudoTarget(c).at(-1) === join(repo.sys.caddy, ".Caddyfile.new"),
    );
    const reload = idx(r.calls, (c) => systemctl(c, "restart") && c.args.includes("caddy.service"));
    const port80 = idx(
      r.calls,
      (c) => c.cmd === "curl" && c.args.includes("http://127.0.0.1/"),
      reload,
    );
    assert.ok(restart >= 0 && health > restart, show(r));
    assert.ok(validate > health, "caddy validate before the units were healthy");
    assert.ok(caddyfile > validate, "Caddyfile installed before caddy validate");
    assert.ok(reload > caddyfile && port80 > reload, show(r));
    const v = r.calls[validate]!;
    assert.deepEqual(v.args, [
      "validate",
      "--adapter",
      "caddyfile",
      "--config",
      join(repo.sys.opt, "services/caddy/Caddyfile"),
    ]);
    assert.ok(
      !sudoTargets(r.calls).some((t) => basename(t[0] ?? "") === "caddy"),
      "caddy run as root",
    );
    assert.equal(by(r.calls, "caddy-via-path").length, 0, "caddy looked up on PATH");
    assert.equal(read(`${repo.log}.caddy-email`), ACME);
  });

  it("G2–G4: health checks each unit alone (is-active), its MainPID namespace, drop-ins and effective sandbox", () => {
    for (const c of by(r.calls, "systemctl").filter((x) => x.args.includes("is-active"))) {
      assert.equal(c.args.filter((a) => a.endsWith(".service")).length, 1, c.args.join(" "));
    }
    const t = sudoTargets(r.calls);
    for (const pid of [WEB_PID, RELAY_PID]) {
      const pos = t.findIndex(
        (x) => x.join(" ") === `nsenter -t ${pid} -m -- test -e /opt/pow-web/node/bin/node`,
      );
      const neg = t.findIndex(
        (x) => x.join(" ") === `nsenter -t ${pid} -m -- test -e ${repo.home}`,
      );
      assert.ok(pos >= 0 && neg > pos, `nsenter checks for ${pid}\n${show(r)}`);
    }
    for (const u of UNIT_NAMES) {
      for (const p of [
        "DropInPaths",
        "ProtectHome",
        "DynamicUser",
        "PrivateUsers",
        "MainPID",
        "NRestarts",
      ]) {
        assert.ok(
          by(r.calls, "systemctl").some(
            (c) => c.args.includes("show") && c.args.includes(p) && c.args.includes(u),
          ),
          `${u}: no systemctl show -p ${p}`,
        );
      }
    }
    assert.ok(
      by(r.calls, "sleep").some((c) => Number(c.args[0]) >= 10),
      "no 10 s gap between polls (G3)",
    );
  });

  it("F7: enable, then restart (never enable --now)", () => {
    const en = idx(r.calls, (c) => systemctl(c, "enable") && c.args.includes("pow-relay.service"));
    const rs = idx(r.calls, (c) => systemctl(c, "restart") && c.args.includes("pow-relay.service"));
    assert.ok(en >= 0 && rs > en);
    assert.ok(!by(r.calls, "systemctl").some((c) => c.args.includes("--now")));
  });

  it("a second install over the first is an upgrade: the old release is kept in $OPT.old and the result is healthy", () => {
    bumpRelease(repo, "v2");
    const r2 = repo.run(["install"]);
    assertOk(r2);
    assert.match(
      read(join(repo.sys.opt, "services/web/dist/services/web/src/main.js")),
      /release v2/,
    );
    assert.match(
      read(join(repo.sys.optOld, "services/web/dist/services/web/src/main.js")),
      /release v1/,
    );
    // prev-web/ now holds the first install's files (devnet-services-system.sh's prev/ is not touched).
    assert.ok(existsSync(join(repo.sys.prev, "web.env")));
    assert.ok(existsSync(join(repo.sys.prev, "Caddyfile")));
    assert.ok(!existsSync(join(repo.sys.etc, "prev")));
    // Same admin line and drop-in as the running Caddy: a plain reload, no restart.
    const caddy = by(r2.calls, "systemctl").filter((c) => c.args.includes("caddy.service"));
    assert.ok(
      caddy.some((c) => c.args.includes("reload-or-restart")),
      show(r2),
    );
    assert.ok(!caddy.some((c) => c.args.includes("restart")), show(r2));
  });

  it("upgrade from a Caddyfile with `admin localhost:2019`: restart forward; on a failed Caddy check, the old file is restored and Caddy restarted again", () => {
    const etc = join(repo.sys.caddy, "Caddyfile");
    const old = read(etc).replace(
      /^\s*admin unix\/\/run\/caddy\/admin\.sock$/m,
      "\tadmin localhost:2019",
    );
    assert.match(old, /admin localhost:2019/);
    writeFileSync(etc, old);
    bumpRelease(repo, "v3");
    const ok = repo.run(["install"]);
    assertOk(ok);
    let caddy = by(ok.calls, "systemctl").filter((c) => c.args.includes("caddy.service"));
    assert.ok(
      caddy.some((c) => c.args.includes("restart")),
      show(ok),
    );
    assert.ok(!caddy.some((c) => c.args.includes("reload-or-restart")), show(ok));

    writeFileSync(etc, old);
    bumpRelease(repo, "v4");
    const bad = repo.run(["install"], { STUB_PORT80_CODE: "502" });
    assert.equal(bad.status, 1, show(bad));
    assert.match(bad.output, /rolled back/);
    assert.equal(read(etc), old, "the old Caddyfile was not restored");
    caddy = by(bad.calls, "systemctl").filter((c) => c.args.includes("caddy.service"));
    assert.equal(caddy.filter((c) => c.args.includes("restart")).length, 2, show(bad));
    assert.ok(!caddy.some((c) => c.args.includes("reload-or-restart")), show(bad));
  });
});

// ---------------------------------------------------------------- refusals (nothing changed)

describe("install refuses before changing anything", () => {
  const cases: [string, (repo: FakeRepo) => void, RegExp, Record<string, string>?][] = [
    [
      "keys/relay.json missing",
      (repo) => {
        rmSync(repo.keys.relay.path);
      },
      /relay\.json missing/,
    ],
    [
      "the relay key is the keeper key",
      (repo) => {
        copyFileSync(repo.keys.keeper.path, repo.keys.relay.path);
      },
      /keeper key/,
    ],
    [
      "the relay key is an oracle signer key",
      (repo) => {
        copyFileSync(repo.keys.oracle1.path, repo.keys.relay.path);
      },
      /oracleSigners key/,
    ],
    [
      "the relay key is the admin key",
      (repo) => {
        copyFileSync(repo.keys.devWallet.path, repo.keys.relay.path);
      },
      /admin key/,
    ],
    [
      "config.relay names a different key",
      (repo) => {
        const p = join(repo.root, "config/devnet.json");
        const j = JSON.parse(read(p)) as Record<string, unknown>;
        j.relay = repo.keys.keeper.keypair.publicKey.toBase58();
        writeFileSync(p, JSON.stringify(j));
      },
      /config\/devnet\.json relay/,
    ],
    [
      "keys/relay.json is mode 644",
      (repo) => {
        chmodSync(repo.keys.relay.path, 0o644);
      },
      /mode 600 or 400/,
    ],
    [
      "keys/relay.json is a symlink",
      (repo) => {
        rmSync(repo.keys.relay.path);
        symlinkSync(repo.keys.keeper.path, repo.keys.relay.path);
      },
      /symlink/,
    ],
    [
      "keys/relay.json is not a keypair (public half does not match)",
      (repo) => {
        const a = JSON.parse(read(repo.keys.relay.path)) as number[];
        a[40] = (a[40]! + 1) % 256;
        writeFileSync(repo.keys.relay.path, JSON.stringify(a));
      },
      /not a valid Solana keypair/,
    ],
    [
      "caddy is not installed",
      (repo) => {
        rmSync(repo.sys.caddyBin);
      },
      /caddy is not installed/,
    ],
    ["caddy is older than 2.8", () => {}, /older than 2\.8/, { STUB_CADDY_VERSION: "v2.7.6 h1:x" }],
    [
      "no ACME e-mail",
      (repo) => {
        repo.writeDotEnv([`RPC_URL=${FAKE_RPC_URL}`]);
      },
      /no ACME e-mail/,
    ],
    [
      "an ACME e-mail with a newline-free but bad shape",
      (repo) => {
        repo.writeDotEnv([`RPC_URL=${FAKE_RPC_URL}`, "POW_ACME_EMAIL='a b@x'"]);
      },
      /not a plain address/,
    ],
    [
      "a relay limit that is not a number",
      (repo) => {
        repo.writeDotEnv([
          `RPC_URL=${FAKE_RPC_URL}`,
          `POW_ACME_EMAIL=${ACME}`,
          "RELAY_IP_TX_PER_DAY=1e9",
        ]);
      },
      /RELAY_IP_TX_PER_DAY/,
    ],
    [
      "an RPC_URL with a stray character",
      (repo) => {
        repo.writeDotEnv([`RPC_URL='${FAKE_RPC_URL}&x=\`y\`'`, `POW_ACME_EMAIL=${ACME}`]);
      },
      /RPC_URL in \.env/,
    ],
    [
      "the oracle module pow-web imports is missing (import check)",
      (repo) => {
        rmSync(join(repo.root, "services/web/dist/oracle/src/rules.js"));
      },
      /would not load from the release/,
    ],
    [
      "TypeScript source (an oracle .ts) inside pow-web's dist",
      (repo) => {
        writeFileSync(
          join(repo.root, "services/web/dist/oracle/src/rules.ts"),
          "export const r = 1;\n",
        );
      },
      /TypeScript source in the release/,
    ],
    [
      "pow-web would import the oracle inbox",
      (repo) => {
        writeFileSync(
          join(repo.root, "services/web/dist/services/web/src/oracle.js"),
          'export const x = await import("../../../oracle/src/inbox/main.js");\n',
        );
      },
      /would not load from the release/,
    ],
    [
      "a dist import leaves the release",
      (repo) => {
        writeFileSync(
          join(repo.root, "services/relay/dist/relay/src/main.js"),
          'import "../../../../../keys/x.js";\n',
        );
      },
      /would not load from the release/,
    ],
    [
      "a bare package the release does not install",
      (repo) => {
        writeFileSync(
          join(repo.root, "services/relay/dist/relay/src/main.js"),
          'import "left-pad";\n',
        );
      },
      /would not load from the release/,
    ],
    [
      "the built app is missing",
      (repo) => {
        rmSync(join(repo.root, "app/out/index.html"));
      },
      /app\/out\/index\.html/,
    ],
    [
      "the oracle sources.yaml is missing",
      (repo) => {
        rmSync(join(repo.root, "oracle/sources.yaml"));
      },
      /oracle\/sources\.yaml/,
    ],
    [
      "a pretty-printed key array in a dist file",
      (repo) => {
        writeFileSync(
          join(repo.root, "services/web/dist/services/web/src/k.js"),
          `export default [\n${Array.from({ length: 64 }, (_, i) => `  ${(i * 7) % 256}`).join(",\n")}\n];\n`,
        );
      },
      /64-number key array/,
    ],
    [
      "a key array with a non-zero byte under app/out",
      (repo) => {
        writeFileSync(
          join(repo.root, "app/out/_next/static/chunks/k.js"),
          `x=[${[...Array<string>(63).fill("0"), "9"].join(",")}];\n`,
        );
      },
      /64-number key array/,
    ],
    [
      "the Helius host under app/out",
      (repo) => {
        writeFileSync(join(repo.root, "app/out/x.js"), 'fetch("https://devnet.helius-rpc.com/")\n');
      },
      /Helius host/,
    ],
    [
      "the API key in a dist file",
      (repo) => {
        writeFileSync(
          join(repo.root, "services/web/dist/services/web/src/c.js"),
          `const k = "${FAKE_KEY}";\n`,
        );
      },
      /RPC API key/,
    ],
    [
      "a key-named file in app/out",
      (repo) => {
        writeFileSync(join(repo.root, "app/out/id.json"), "[]\n");
      },
      /key-like file/,
    ],
    [
      "a symlink leaving the release",
      (repo) => {
        symlinkSync(repo.keys.relay.path, join(repo.root, "app/out/link.json"));
      },
      /symlink leaving the release/,
    ],
  ];

  for (const [name, setup, why, env] of cases) {
    it(name, () => {
      const repo = buildFakeRepo();
      setup(repo);
      const r = repo.run(["install"], env ?? {});
      assertRefused(r, why);
      assertNothingInstalled(repo);
      assertNoKeyPathInSudo(repo, r.calls);
      assert.deepEqual(
        walk(repo.tmp)
          .filter((e) => !e.rel.includes("/"))
          .map((e) => e.rel),
        [],
        "staging left",
      );
    });
  }

  it("preflight refusals run no sudo at all (relay key, caddy, e-mail, missing files)", () => {
    for (const setup of [
      (repo: FakeRepo) => {
        rmSync(repo.keys.relay.path);
      },
      (repo: FakeRepo) => {
        repo.writeDotEnv([`RPC_URL=${FAKE_RPC_URL}`]);
      },
      (repo: FakeRepo) => {
        rmSync(join(repo.root, "oracle/display.yaml"));
      },
    ]) {
      const repo = buildFakeRepo();
      setup(repo);
      const r = repo.run(["install"]);
      assertRefused(r);
      assert.equal(by(r.calls, "sudo").length, 0, show(r));
    }
  });

  it("the sandbox probe failing refuses before /etc is touched (G14)", () => {
    const repo = buildFakeRepo();
    const r = repo.run(["install"], { STUB_SDRUN_HOME: "0" });
    assertRefused(r, /sandbox check failed/);
    assert.ok(!existsSync(join(repo.sys.etc, "web.env")));
    assert.ok(!existsSync(repo.sys.prev));
    assert.equal(read(join(repo.sys.caddy, "Caddyfile")), APT_CADDYFILE);
    assert.ok(!existsSync(repo.sys.opt) && !existsSync(repo.sys.optNew));
  });

  it("--acme-email overrides .env, and an unknown option is a usage error", () => {
    const repo = buildFakeRepo();
    const r = repo.run(["install", "--acme-email", "other@example.org"]);
    assertOk(r);
    assert.deepEqual(parseEnvFile(join(repo.sys.etc, "caddy.env")), {
      POW_ACME_EMAIL: "other@example.org",
    });
    assertRefused(repo.run(["install", "--now"]), /usage/);
    assertRefused(repo.run(["build", "--acme-email", "x@y.z"]), /usage/);
  });

  it("G8/H3: POW_SYS_ROOT without POW_TEST_ALLOW_SYS_ROOT, or set by .env, is refused", () => {
    const repo = buildFakeRepo();
    assertRefused(
      repo.run(["install"], { POW_TEST_ALLOW_SYS_ROOT: undefined }),
      /POW_TEST_ALLOW_SYS_ROOT/,
    );
    repo.writeDotEnv([
      `RPC_URL=${FAKE_RPC_URL}`,
      `POW_ACME_EMAIL=${ACME}`,
      "SYS=/tmp/x",
      "POW_SYS_ROOT=/tmp/x",
    ]);
    const r = repo.run(["install"]);
    assert.ok(r.status !== 0, show(r));
    assertNothingInstalled(repo);
  });

  it("H2: the INSTALL-BROKEN marker refuses install without any sudo; G5: an interrupted install ($OPT missing, $OPT.old present) refuses", () => {
    const repo = buildFakeRepo();
    mkdirSync(join(repo.sysRoot, "opt"), { recursive: true });
    writeFileSync(repo.sys.broken, "x\n");
    let r = repo.run(["install"]);
    assertRefused(r, /previous rollback failed/);
    assert.equal(by(r.calls, "sudo").length, 0);
    rmSync(repo.sys.broken);
    mkdirSync(repo.sys.optOld, { recursive: true });
    r = repo.run(["install"]);
    assertRefused(r, /previous install was interrupted/);
    assert.equal(by(r.calls, "sudo").length, 0);
    assert.ok(existsSync(repo.sys.optOld));
  });
});

// ---------------------------------------------------------------- rollback

describe("install rolls back when unhealthy or interrupted", () => {
  it("first install, pow-web unhealthy: units stopped + disabled, /etc restored, Caddy untouched, exit 1", () => {
    const repo = buildFakeRepo();
    const r = repo.run(["install"], { STUB_WEB_HEALTH_CODE: "503" });
    assert.equal(r.status, 1, show(r));
    assert.match(r.output, /first install not healthy/);
    assert.ok(
      by(r.calls, "systemctl").some(
        (c) => c.args.includes("disable") && c.args.includes("pow-web.service"),
      ),
    );
    for (const f of ["web.env", "relay.env", "caddy.env"])
      assert.ok(!existsSync(join(repo.sys.etc, f)), f);
    assert.ok(!existsSync(join(repo.sys.units, "pow-web.service")));
    assert.equal(read(join(repo.sys.caddy, "Caddyfile")), APT_CADDYFILE);
    assert.ok(
      !by(r.calls, "caddy").some((c) => c.args[0] === "validate"),
      "validated after unhealthy units",
    );
    assert.ok(
      !by(r.calls, "systemctl").some((c) => c.args.includes("reload-or-restart")),
      "Caddy reloaded",
    );
    assert.ok(
      !by(r.calls, "systemctl").some(
        (c) => c.args.includes("restart") && c.args.includes("caddy.service"),
      ),
      "Caddy restarted",
    );
  });

  it("first install, caddy validate refuses: rolled back, the apt Caddyfile stays, exit 1", () => {
    const repo = buildFakeRepo();
    const r = repo.run(["install"], { STUB_CADDY_VALIDATE_EXIT: "1" });
    assert.equal(r.status, 1, show(r));
    assert.match(r.output, /caddy validate refused/);
    assert.equal(read(join(repo.sys.caddy, "Caddyfile")), APT_CADDYFILE);
    assert.ok(!existsSync(join(repo.sys.dropin, "pow-markets.conf")));
  });

  it("first install, Caddy does not serve the new config: the apt Caddyfile is put back and Caddy restarted again", () => {
    const repo = buildFakeRepo();
    const r = repo.run(["install"], { STUB_PORT80_CODE: "200" });
    assert.equal(r.status, 1, show(r));
    assert.match(r.output, /Caddy not healthy/);
    assert.equal(read(join(repo.sys.caddy, "Caddyfile")), APT_CADDYFILE);
    assert.ok(!existsSync(join(repo.sys.dropin, "pow-markets.conf")));
    const caddy = by(r.calls, "systemctl").filter((c) => c.args.includes("caddy.service"));
    assert.equal(
      caddy.filter((c) => c.args.includes("restart")).length,
      2,
      "restart with the new config (admin address changes), then with the restored one",
    );
    assert.ok(!caddy.some((c) => c.args.includes("reload-or-restart")), show(r));
  });

  it("G2: only pow-relay inactive rolls back", () => {
    const repo = buildFakeRepo();
    const r = repo.run(["install"], { STUB_IS_ACTIVE_RELAY: "3" });
    assert.equal(r.status, 1, show(r));
    assert.match(r.output, /pow-relay\.service is not active/);
  });

  it("the relay answering only 'below RELAY_MIN_LAMPORTS' (not funded yet) is healthy, with a funding note", () => {
    const repo = buildFakeRepo();
    const r = repo.run(["install"], {
      STUB_RELAY_HEALTH_CODE: "503",
      STUB_RELAY_HEALTH_BODY: '{"ok":false,"reason":"fee payer below RELAY_MIN_LAMPORTS"}',
    });
    assertOk(r);
    assert.match(r.output, /below RELAY_MIN_LAMPORTS: fund it/);
  });

  it("the relay answering 503 'rpc unavailable' is unhealthy", () => {
    const repo = buildFakeRepo();
    const r = repo.run(["install"], {
      STUB_RELAY_HEALTH_CODE: "503",
      STUB_RELAY_HEALTH_BODY: '{"ok":false,"reason":"rpc unavailable"}',
    });
    assert.equal(r.status, 1, show(r));
  });

  describe("upgrade", () => {
    let repo: FakeRepo;
    before(() => {
      repo = buildFakeRepo();
      assertOk(repo.run(["install"]));
      bumpRelease(repo, "v2");
    });

    it("G3: NRestarts of pow-relay changing between the polls rolls back to the old release (exit 1)", () => {
      const r = repo.run(["install"], { ...RELEASE_MARK(repo), STUB_SHOW_NRESTARTS_RELAY: "0,1" });
      assert.equal(r.status, 1, show(r));
      assert.match(r.output, /restarted between the polls/);
      assert.match(r.output, /rolled back/);
      assert.match(
        read(join(repo.sys.opt, "services/web/dist/services/web/src/main.js")),
        /release v1/,
      );
      assert.match(
        read(join(repo.sys.optFailed, "services/web/dist/services/web/src/main.js")),
        /release v2/,
      );
    });

    it("Caddy unhealthy after the upgrade: release, units, env and Caddyfile go back; Caddy reloaded on the old Caddyfile", () => {
      const caddyBefore = read(join(repo.sys.caddy, "Caddyfile"));
      writeFileSync(
        join(repo.root, "services/caddy/Caddyfile"),
        read(join(repo.root, "services/caddy/Caddyfile")) + "\n# v2\n",
      );
      const r = repo.run(["install"], { ...RELEASE_MARK(repo), STUB_PORT80_CODE: "502" });
      assert.equal(r.status, 1, show(r));
      assert.match(r.output, /rolled back/);
      assert.equal(read(join(repo.sys.caddy, "Caddyfile")), caddyBefore);
      assert.match(
        read(join(repo.sys.opt, "services/web/dist/services/web/src/main.js")),
        /release v1/,
      );
      assert.equal(
        by(r.calls, "systemctl").filter((c) => c.args.includes("reload-or-restart")).length,
        2,
      );
    });

    it("G5: TERM right after mv $OPT $OPT.old: the trap rolls back and $OPT holds the old release", () => {
      const r = repo.run(["install"], {
        STUB_SIGNAL_AFTER_CMD: "mv",
        STUB_SIGNAL_AFTER_ARG: repo.sys.optOld,
      });
      assert.ok(r.status !== 0, show(r));
      assert.match(r.output, /interrupted/);
      assert.match(
        read(join(repo.sys.opt, "services/web/dist/services/web/src/main.js")),
        /release v1/,
      );
      const again = repo.run(["install"], RELEASE_MARK(repo));
      assertOk(again);
    });

    it("G6/H2: a failing mv to $OPT.failed gives exit 3, 'rollback FAILED', the marker; the next install is refused", () => {
      bumpRelease(repo, "v3");
      const r = repo.run(["install"], {
        STUB_WEB_HEALTH_CODE: "503",
        STUB_MV_FAIL_DEST: repo.sys.optFailed,
      });
      assert.equal(r.status, 3, show(r));
      assert.match(r.output, /rollback FAILED/);
      assert.ok(existsSync(repo.sys.broken));
      const old = read(join(repo.sys.optOld, "services/web/dist/services/web/src/main.js"));
      const r2 = repo.run(["install"]);
      assertRefused(r2, /previous rollback failed/);
      assert.equal(read(join(repo.sys.optOld, "services/web/dist/services/web/src/main.js")), old);
    });
  });
});

// ---------------------------------------------------------------- check

describe("check", () => {
  it("probes both units (positive control, home folder) and exits 0", () => {
    const repo = buildFakeRepo();
    const r = repo.run(["check"]);
    assertOk(r);
    const cmds = by(r.calls, "systemd-run").map((c) => sdrunCommand(c.args).join(" "));
    assert.equal(cmds.filter((c) => c === "test -r /etc/os-release").length, 2);
    assert.equal(cmds.filter((c) => c === `test -e ${repo.home}`).length, 2);
  });

  it("after an install it also proves pow-web cannot read the relay key and pow-relay cannot read web.env", () => {
    const repo = buildFakeRepo();
    assertOk(repo.run(["install"]));
    const r = repo.run(["check"]);
    assertOk(r);
    const cmds = by(r.calls, "systemd-run").map((c) => sdrunCommand(c.args).join(" "));
    assert.ok(cmds.includes("test -r /etc/credstore/relay-key"));
    assert.ok(cmds.includes("test -r /etc/pow-markets/web.env"));
    assertRefused(repo.run(["check"], { STUB_SDRUN_CRED: "0" }), /sandbox check FAILED/);
  });

  it("exits non-zero when the probe cannot start", () => {
    const repo = buildFakeRepo();
    assertRefused(repo.run(["check"], { STUB_SYSTEMD_RUN_EXIT: "1" }), /sandbox check FAILED/);
  });
});

// ---------------------------------------------------------------- verify

describe("verify", () => {
  let repo: FakeRepo;
  before(() => {
    repo = buildFakeRepo();
    assertOk(repo.run(["install"]));
  });
  const setInbox = (s: "active" | "inactive") => {
    writeFileSync(`${repo.log}.inbox-state`, s);
  };

  it("passes on a healthy install; stops the running inbox for the scrub and starts it again", () => {
    setInbox("active");
    const r = repo.run(["verify"]);
    assertOk(r);
    for (const k of ["(a)", "(b)", "(c)", "(e)", "(f)", "(g)"])
      assert.ok(r.stdout.includes(`verify ok: ${k}`), `${k}\n${show(r)}`);
    const stop = idx(r.calls, (c) => systemctl(c, "stop") && c.args.includes("pow-inbox.service"));
    const start = idx(
      r.calls,
      (c) => systemctl(c, "start") && c.args.includes("pow-inbox.service"),
      stop,
    );
    assert.ok(stop >= 0 && start > stop, show(r));
    assert.equal(inboxState(repo), "active");
  });

  it("(c) POSTs every inbox spelling raw (--path-as-is) to this server's Caddy, while the inbox is stopped", () => {
    setInbox("active");
    const r = repo.run(["verify"]);
    const stop = idx(r.calls, (c) => systemctl(c, "stop") && c.args.includes("pow-inbox.service"));
    const start = idx(
      r.calls,
      (c) => systemctl(c, "start") && c.args.includes("pow-inbox.service"),
      stop,
    );
    const posts = by(r.calls.slice(stop, start), "curl").filter((c) => c.args.includes("POST"));
    const paths = posts.map((c) => c.args.at(-1)!.replace("https://pow.markets", ""));
    const tok = /^\/in\/([0-9a-f]{32})\/report$/.exec(paths[0] ?? "")?.[1];
    assert.ok(tok, `first POST is not /in/<random>/report: ${paths.join(" ")}`);
    assert.deepEqual(paths, [
      `/in/${tok}/report`,
      `//in/${tok}`,
      `/In/${tok}`,
      `/%69%6E/${tok}`,
      `/%49n/${tok}`,
      `/i%4E/${tok}`,
      `/I%6e/${tok}`,
      `/./in/${tok}`,
      `/x/../in/${tok}`,
    ]);
    for (const c of posts) {
      assert.ok(c.args.includes("--path-as-is"), c.args.join(" "));
      assert.ok(c.args.includes("pow.markets:443:127.0.0.1"), c.args.join(" "));
    }
    const j = by(r.calls, "journalctl").find((c) => c.args.includes("caddy.service"));
    assert.ok(j && j.args.includes("--since"), show(r));
  });

  it("(c) fails when the token or a raw inbox path reaches Caddy's log, or when the control line is missing; the inbox is still restored", () => {
    for (const [mode, why] of [
      ["leak", /random inbox token appears/],
      ["unredacted", /unredacted inbox path/],
      ["empty", /control request .* is not in Caddy's log/],
      ["swallow", /lookalike control .* is not in Caddy's log/],
    ] as const) {
      setInbox("active");
      const r = repo.run(["verify"], { STUB_JOURNAL_MODE: mode });
      assert.equal(r.status, 1, `${mode}\n${show(r)}`);
      assert.match(r.output, why);
      assert.equal(inboxState(repo), "active", `${mode}: inbox not restored`);
    }
  });

  it("(d) inbox up/down differences are warnings, not failures; an inbox that was not running is left alone", () => {
    setInbox("active");
    let r = repo.run(["verify"]);
    assertOk(r);
    assert.match(r.output, /verify WARNING: \(d\) \/in\/x differs/);
    setInbox("inactive");
    r = repo.run(["verify"]);
    assertOk(r);
    assert.match(r.output, /pow-inbox is not running/);
    assert.ok(
      !by(r.calls, "systemctl").some(
        (c) =>
          (c.args.includes("stop") || c.args.includes("start")) &&
          c.args.includes("pow-inbox.service"),
      ),
    );
    assert.equal(inboxState(repo), "inactive");
  });

  it("(d) /in/x must still be a 404 with the inbox down", () => {
    setInbox("inactive");
    const r = repo.run(["verify"], { STUB_INBOX_DOWN_CODE: "502" });
    assert.equal(r.status, 1, show(r));
    assert.match(r.output, /\(d\) \/in\/x with the inbox down/);
  });

  it("(a) fails without the CSP header; (b) fails when /api/relay/health is public", () => {
    setInbox("inactive");
    let r = repo.run(["verify"], { STUB_SITE_CSP: "" });
    assert.equal(r.status, 1, show(r));
    assert.match(r.output, /verify FAILED: \(a\)/);
    r = repo.run(["verify"], { STUB_PUBLIC_RELAY_HEALTH_CODE: "200" });
    assert.equal(r.status, 1, show(r));
    assert.match(r.output, /verify FAILED: \(b\) \/api\/relay\/health/);
  });

  it("(e) probes run as each service's own uid with its hardening block; a readable relay key fails", () => {
    setInbox("inactive");
    let r = repo.run(["verify"]);
    const asWeb = by(r.calls, "systemd-run").filter((c) =>
      sdrunProperties(c.args).includes(`User=${WEB_UID}`),
    );
    const asRelay = by(r.calls, "systemd-run").filter((c) =>
      sdrunProperties(c.args).includes(`User=${RELAY_UID}`),
    );
    assert.deepEqual(
      asWeb.map((c) => sdrunCommand(c.args).join(" ")),
      ["test -r /etc/os-release", "test -r /etc/credstore/relay-key", "test -r /var/lib/pow-relay"],
    );
    assert.deepEqual(
      asRelay.map((c) => sdrunCommand(c.args).join(" ")),
      ["test -r /etc/os-release", "test -r /var/lib/pow-web", "test -r /etc/pow-markets/web.env"],
    );
    const block = hardeningBlock(read(join(repo.root, "services/systemd/system/pow-web.service")))!;
    for (const c of asWeb) {
      const props = new Set(sdrunProperties(c.args));
      assert.ok(
        block.every((b) => props.has(b)),
        "web probe without the hardening block",
      );
      assert.ok(!props.has("DynamicUser=yes"));
    }
    r = repo.run(["verify"], { STUB_SDRUN_CRED: "0" });
    assert.equal(r.status, 1, show(r));
    assert.match(r.output, /verify FAILED: \(e\)/);
  });

  it("(f) a key array planted in the installed release fails the secret scan", () => {
    setInbox("inactive");
    const p = join(repo.sys.opt, "services/web/dist/services/web/src/planted.js");
    writeFileSync(p, `x=[${Array.from({ length: 64 }, (_, i) => String(i + 1)).join(",")}]\n`);
    const r = repo.run(["verify"]);
    rmSync(p);
    assert.equal(r.status, 1, show(r));
    assert.match(r.output, /verify FAILED: \(f\)/);
  });

  it("(g) checks that loopback TCP 2019 (IPv4 and IPv6) refuses and the admin socket is caddy's, in a closed directory", () => {
    setInbox("inactive");
    const r = repo.run(["verify"]);
    assertOk(r);
    const urls = by(r.calls, "curl").map((c) => c.args.at(-1));
    assert.ok(urls.includes("http://127.0.0.1:2019/config/"), show(r));
    assert.ok(urls.includes("http://[::1]:2019/config/"), show(r));
    assert.match(r.stdout, /verify ok: \(g\) http:\/\/127\.0\.0\.1:2019\/config\/ refuses/);
    assert.match(r.stdout, /verify ok: \(g\) http:\/\/\[::1\]:2019\/config\/ refuses/);
    assert.match(r.stdout, /verify ok: \(g\) \/run\/caddy\/admin\.sock is caddy's socket/);
    const stats = sudoTargets(r.calls)
      .filter((t) => t[0] === "stat")
      .map((t) => t.at(-1));
    assert.ok(stats.includes(join(repo.sysRoot, "run/caddy/admin.sock")), show(r));
    assert.ok(stats.includes(join(repo.sysRoot, "run/caddy")), show(r));
  });

  for (const [name, env] of [
    ["an admin API answering on loopback TCP", { STUB_ADMIN_TCP_EXIT: "0" }],
    ["a loopback TCP probe that times out instead of refusing", { STUB_ADMIN_TCP_EXIT: "28" }],
    ["no admin socket", { STUB_SOCK_STAT: "" }],
    ["a socket owned by root", { STUB_SOCK_STAT: "root|755|socket" }],
    ["a regular file instead of a socket", { STUB_SOCK_STAT: "caddy|600|regular file" }],
    ["/run/caddy open to others", { STUB_RUNDIR_STAT: "caddy|755|directory" }],
    ["/run/caddy owned by root", { STUB_RUNDIR_STAT: "root|750|directory" }],
  ] as const) {
    it(`(g) fails on ${name}`, () => {
      setInbox("inactive");
      const r = repo.run(["verify"], env);
      assert.equal(r.status, 1, show(r));
      assert.match(r.output, /verify FAILED: \(g\)/);
    });
  }
});

// ---------------------------------------------------------------- build

describe("build", () => {
  it("--require-privy refuses while the Privy placeholder is set, before any npm", () => {
    const repo = buildFakeRepo();
    const r = repo.run(["build", "--require-privy"]);
    assertRefused(r, /Privy placeholder/);
    assert.equal(by(r.calls, "npm").length, 0);
  });

  it("builds as the user: app npm ci --ignore-scripts + npm run build, services npm ci + tsc for common, web, relay; no sudo", () => {
    const repo = buildFakeRepo();
    const web = join(repo.root, "config/web-devnet.json");
    writeFileSync(web, read(web).replace("PRIVY_APP_ID_PLACEHOLDER", "cl_real_app_id"));
    const r = repo.run(["build", "--require-privy"]);
    assertOk(r);
    assert.equal(by(r.calls, "sudo").length, 0);
    const npm = by(r.calls, "npm").map((c) => `${basename(c.cwd)}: ${c.args.join(" ")}`);
    assert.deepEqual(npm, ["app: ci --ignore-scripts", "app: run build", "services: ci"]);
    assert.deepEqual(read(`${repo.log}.tsc`).trim().split("\n"), [
      "tsc -p common/tsconfig.build.json",
      "tsc -p web/tsconfig.build.json",
      "tsc -p relay/tsconfig.build.json",
    ]);
  });
});

// ---------------------------------------------------------------- install-caddy

describe("install-caddy", () => {
  it("adds Caddy's repo with the checked signing key, pins 2.10.*, installs, and checks the version", () => {
    const repo = buildFakeRepo({ caddy: false });
    const r = repo.run(["install-caddy"]);
    assertOk(r);
    assert.ok(existsSync(repo.sys.caddyBin), "apt did not put caddy under POW_SYS_ROOT");
    assert.equal(by(r.calls, "caddy-via-path").length, 0, "caddy looked up on PATH");
    const list = read(join(repo.sysRoot, "etc/apt/sources.list.d/caddy-stable.list"));
    assert.equal(
      list,
      "deb [signed-by=/usr/share/keyrings/caddy-stable-archive-keyring.gpg] https://dl.cloudsmith.io/public/caddy/stable/deb/debian any-version main\n",
    );
    assert.equal(
      read(join(repo.sysRoot, "etc/apt/preferences.d/caddy-pow-markets")),
      "Package: caddy\nPin: version 2.10.*\nPin-Priority: 1001\n",
    );
    assert.ok(
      existsSync(join(repo.sysRoot, "usr/share/keyrings/caddy-stable-archive-keyring.gpg")),
    );
    const gpgShow = idx(r.calls, (c) => c.cmd === "gpg" && c.args.includes("--show-keys"));
    const apt = idx(r.calls, (c) => c.cmd === "apt-get" && c.args.includes("install"));
    assert.ok(gpgShow >= 0 && apt > gpgShow, show(r));
    assert.ok(
      by(r.calls, "curl").some((c) =>
        c.args.includes("https://dl.cloudsmith.io/public/caddy/stable/gpg.key"),
      ),
    );
  });

  it("refuses a signing key with another fingerprint (no apt-get)", () => {
    const repo = buildFakeRepo({ caddy: false });
    const r = repo.run(["install-caddy"], {
      STUB_GPG_FPR: "0000000000000000000000000000000000000000",
    });
    assertRefused(r, /fingerprint/);
    assert.equal(by(r.calls, "apt-get").length, 0);
  });

  it("an installed 2.10 is left alone; another series is refused; apt landing on a version < 2.8 refuses", () => {
    let repo = buildFakeRepo();
    let r = repo.run(["install-caddy"]);
    assertOk(r);
    assert.equal(by(r.calls, "apt-get").length, 0);
    r = repo.run(["install-caddy"], { STUB_CADDY_VERSION: "v2.11.9 h1:x" });
    assertRefused(r, /not the 2\.10 series/);
    repo = buildFakeRepo({ caddy: false });
    r = repo.run(["install-caddy"], { STUB_CADDY_VERSION: "v2.7.6 h1:x" });
    assertRefused(r, /not the 2\.10 series|older than 2\.8/);
  });
});

// ---------------------------------------------------------------- static

describe("static checks of scripts/devnet-web-system.sh", () => {
  const text = read(join(SOURCE_ROOT, "scripts/devnet-web-system.sh"));

  it("H4: every mv onto $OPT, $OPT.old or $OPT.failed uses -T", () => {
    const moves = text
      .split("\n")
      .filter((l) => /sudo mv\b/.test(l) && /"\$OPT(\.old|\.failed)?"/.test(l));
    assert.ok(moves.length >= 4, moves.join("\n"));
    for (const l of moves) assert.match(l, /sudo mv -T /, l);
  });

  it("F11: no hard-coded /home path; the release is /opt/pow-web, separate from /opt/pow-markets", () => {
    assert.ok(!text.replace(/^\s*#.*$/gm, "").includes("/home"));
    assert.match(text, /^OPT_REAL="\/opt\/pow-web"/m);
    assert.ok(!/^OPT=.*pow-markets/m.test(text));
  });

  it("does not touch the keeper/faucet script's prev/ or units", () => {
    assert.match(text, /^PREV="\$ETC\/prev-web"/m);
    assert.ok(!/pow-(keeper|faucet)\.service/.test(text.replace(/^#.*$/gm, "")));
  });

  it("never runs caddy, npm or node through sudo", () => {
    for (const l of text.split("\n")) {
      assert.ok(!/sudo\s+(-\S+\s+)*(caddy|npm|node|npx)\b/.test(l), l);
    }
  });
});
