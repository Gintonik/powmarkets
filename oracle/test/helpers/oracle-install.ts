// A temporary fake repo + fake system root for testing scripts/devnet-oracle-system.sh (docs/oracle.md §19.5 with
// the §19.5 guardrails and the §19.7b rulings 15, 17 and 18) without sudo, systemd, the network, the real .env or
// the real keys/. Same approach as ./display-install.ts; the stubs are ../fixtures/install/oracle-stubs/ (each
// documents its knobs; _header.sh says which systemd 259 behaviours they reproduce).
//
// Copied in from the real repo: the script under test, scripts/devnet/lib.sh and the real units (the four oracle
// templates, the keeper's). Everything else is fake: a .env with a fake Helius key, THROWAWAY oracle keys made here
// (keys/oracle-1|2|3.json, deliberately not in index order: the installer must match them by public key), a
// config/devnet.json whose oracleSigners are those keys, an oracle tree whose oracle/src/keyd/*.ts and FILES.sha256
// are committed to a git repo (the release takes keyd from `git archive HEAD`, item 15), a temp HOME with a fake
// nvm Node 24, a temp TMPDIR, a stand-in for scripts/devnet-services-system.sh, and a POW_SYS_ROOT holding a dev
// server with the keeper (observation none), website, inbox and display recorder installed.
//
// ASSUMED interfaces (not named by the spec; see the report):
//   - chain reads (manual-source markets Created/Trading/Proposed/Disputed) go through
//     `node oracle/dist/oracle/src/admin/open-manual.js ...` (the build of open-manual.ts) run as the user (exit 0 none, 1 some, 2 error);
//   - the keeper's current observation mode is the `Environment=KEEPER_OBSERVATION_SOURCE=` line of the installed
//     pow-keeper.service (docs/services.md: rendered unit lines; keeper.env unchanged); no line = none;
//   - the keeper switch runs scripts/devnet-services-system.sh install --observation signers|none as the user.
import { spawnSync } from "node:child_process";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
} from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseCalls,
  walk,
  type StubCall,
} from "../../../services/common/test/helpers/fake-repo.ts";
import { REPO_ROOT } from "./paths.ts";
import { makeTmpDir, removeTmpDir, tmpBase } from "./tmp.ts";

export { type StubCall, walk };
export const SOURCE_ROOT = process.env.POW_TEST_SOURCE_ROOT ?? REPO_ROOT;
export const SCRIPT = "scripts/devnet-oracle-system.sh";
export const FAKE_API_KEY = "FAKEORACLEKEY7";
export const FAKE_RPC_URL = `https://devnet.helius-rpc.com/?api-key=${FAKE_API_KEY}`;
export const DOTENV_MARKER = "dotenv-must-never-ship";
export const RELEASE_LINE = (v: string) => `// release ${v}`;
export const INSTANCES = ["a", "b", "c"] as const;
export type Inst = (typeof INSTANCES)[number];
export const IDX: Record<Inst, number> = { a: 0, b: 1, c: 2 };
export const ORACLE_UNIT_FILES = [
  "pow-oracle-signer@.service",
  "pow-oracle-signer@.socket",
  "pow-oracle-key@.service",
  "pow-oracle-key@.socket",
] as const;
/** keys/<file> -> the instance whose key it holds (names deliberately out of index order). */
export const HAND_KEY_FILES: Record<string, Inst> = {
  "oracle-1.json": "c",
  "oracle-2.json": "a",
  "oracle-3.json": "b",
};
export const KEYD_FILES = ["errors.ts", "key.ts", "lock.ts", "main.ts", "report.ts", "series.ts"];

/** dist files reachable from dist/oracle/src/signer/main.js in the stub build (misc.sh npm run build). */
export const SIGNER_CLOSURE = [
  ...[
    "signer/main.js",
    "signer/settings.js",
    "signer/service.js",
    "signer/sign.js",
    "signer/ipc.js",
    "signer/keyd-client.js",
    "signer/chain.js",
    "signer/watcher.js",
    "signer/evidence.js",
    "fetch.js",
    "sources.js",
    "settle.js",
    "pins.js",
    "archive.js",
    "prune.js",
    "schedule.js",
    "days.js",
    "rules.js",
    "text.js",
    "tz.js",
    "series.js",
  ].map((f) => `oracle/dist/oracle/src/${f}`),
  ...["report.js", "ipc-envelope.js", "config.js", "idl.js"].map(
    (f) => `oracle/dist/services/common/src/${f}`,
  ),
];
/** Bare packages the closure imports (each must resolve inside the release). */
export const CLOSURE_PACKAGES = ["yaml", "@solana/web3.js", "@anchor-lang/core"];

// ---------------------------------------------------------------- throwaway keys

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58(buf: Uint8Array): string {
  let n = BigInt("0x" + (Buffer.from(buf).toString("hex") || "0"));
  let s = "";
  while (n > 0n) {
    s = B58[Number(n % 58n)]! + s;
    n /= 58n;
  }
  for (const b of buf) {
    if (b !== 0) break;
    s = "1" + s;
  }
  return s;
}

export interface TestKey {
  /** The Solana key file: JSON array of 64 integers (seed || public key). */
  json: string;
  secret: number[];
  pubHex: string;
  pubB58: string;
}
export function makeKey(): TestKey {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const secret = [...seed, ...pub];
  return {
    json: JSON.stringify(secret),
    secret,
    pubHex: Buffer.from(pub).toString("hex"),
    pubB58: base58(pub),
  };
}
/** Public key (hex) a key file really holds: derived from its seed, never read from bytes 32..63. */
export function derivedPubHex(secret: number[]): string {
  const der = Buffer.concat([
    Buffer.from("302e020100300506032b657004220420", "hex"),
    Buffer.from(secret.slice(0, 32)),
  ]);
  return Buffer.from(
    createPublicKey(createPrivateKey({ key: der, format: "der", type: "pkcs8" })).export({
      format: "der",
      type: "spki",
    }),
  )
    .subarray(-32)
    .toString("hex");
}

// ---------------------------------------------------------------- the fake world

const STUB_DIR = fileURLToPath(new URL("../fixtures/install/oracle-stubs/", import.meta.url));
const STUBS: Record<string, string> = {
  sudo: "sudo.sh",
  systemctl: "systemctl.sh",
  "systemd-run": "systemd-run.sh",
  nsenter: "nsenter.sh",
  curl: "curl.sh",
  busctl: "busctl.sh",
};
for (const n of [
  "npm",
  "install",
  "chown",
  "journalctl",
  "sleep",
  "ss",
  "stat",
  "find",
  "timeout",
  "bash",
  "systemd-sysusers",
  "systemd-tmpfiles",
  "getent",
  "id",
  "du",
  "shred",
  "timedatectl",
])
  STUBS[n] = "misc.sh";

export interface RunResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  output: string;
  calls: StubCall[];
  /** "host:port" connects made outside any sandbox. */
  outside: string[];
  /** strace lines (file syscalls of the whole process tree) when run with { trace: true }. */
  trace: string[];
  /** "<uid> <cwd> <argv>" of every run of the chain tool (open-manual.ts). */
  chainCalls: string[];
  /** "<cwd> <dep>" of every dependency install script that ran (npm without --ignore-scripts). */
  installScripts: string[];
}

export interface ChainMarket {
  market_id: string;
  status: "Created" | "Trading" | "Proposed" | "Disputed" | "Resolved" | "Finalized" | "Voided";
  source_id: number;
  settlement: "manual" | "auto" | "unknown";
}

export interface OracleRepo {
  root: string;
  home: string;
  tmp: string;
  sysRoot: string;
  stubBin: string;
  log: string;
  /** Throwaway oracle keys of instances a, b, c (config.oracleSigners order). */
  signers: Record<Inst, TestKey>;
  programIdHex: string;
  sys: {
    opt: string;
    optNew: string;
    optOld: string;
    etc: string;
    credstore: string;
    units: string;
    sysusers: string;
    tmpfiles: string;
    keeperEnv: string;
    keeperUnit: string;
    varLib: string;
    run: string;
  };
  write(rel: string, text: string, mode?: number): void;
  writeSys(abs: string, text: string, mode?: number): void;
  S(abs: string): string;
  /** git add -A && git commit in the fake repo. */
  commit(msg?: string): void;
  setChain(markets: ChainMarket[], error?: string | null): void;
  run(
    args: string[],
    extraEnv?: Record<string, string | undefined>,
    opts?: { trace?: boolean; timeoutMs?: number; cwd?: string },
  ): RunResult;
  /** Runs one stub directly (e.g. systemctl restart ...) in the same fake world. */
  stub(name: string, args: string[], extraEnv?: Record<string, string>): string;
}

function writeFile(path: string, text: string, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
  chmodSync(path, mode);
}
const randomKeyJson = () => JSON.stringify(Array.from(randomBytes(64)));
const sha256 = (t: string | Buffer) => createHash("sha256").update(t).digest("hex");

export function keydSource(name: string, release = "v1"): string {
  const imports: Record<string, string> = {
    "main.ts": 'import { createServer } from "node:net";\nimport { handle } from "./lock.ts";\n',
    "lock.ts": 'import { sign } from "./key.ts";\nimport { parse } from "./report.ts";\n',
    "key.ts": 'import { sign as edSign } from "node:crypto";\n',
    "report.ts": 'import { parseSeries } from "./series.ts";\n',
    "series.ts": 'import { createHash } from "node:crypto";\n',
    "errors.ts": "",
  };
  return `// keyd ${name} ${RELEASE_LINE(release)}\n${imports[name] ?? ""}export const x = 1;\n`;
}
export function filesSha256(files: Record<string, string>): string {
  return (
    Object.keys(files)
      .sort()
      .map((f) => `${sha256(files[f]!)}  ${f}`)
      .join("\n") + "\n"
  );
}

function fakeTree(
  w: (rel: string, text: string, mode?: number) => void,
  signers: Record<Inst, TestKey>,
  programId: Buffer,
): void {
  w(".gitignore", ".env\noracle/.env\nkeys/\nnode_modules/\ndist/\n");
  w(".env", `RPC_URL=${FAKE_RPC_URL}\nFAKE_DOTENV=${DOTENV_MARKER}\n`, 0o600);
  w("oracle/.env", `FAKE_DOTENV=${DOTENV_MARKER}-oracle\n`, 0o600);
  for (const k of ["relay", "keeper", "dev-wallet", "faucet-wallet", "powusd-mint-authority"])
    w(`keys/${k}.json`, randomKeyJson(), 0o600);
  for (const [f, i] of Object.entries(HAND_KEY_FILES)) w(`keys/${f}`, signers[i].json, 0o600);

  const keeper = makeKey();
  w(
    "config/devnet.json",
    JSON.stringify(
      {
        admin: makeKey().pubB58,
        cluster: "devnet",
        faucetWallet: makeKey().pubB58,
        keeper: keeper.pubB58,
        oracleSigners: INSTANCES.map((i) => signers[i].pubB58).join(","),
        oracleThreshold: "2",
        powusdMint: makeKey().pubB58,
        powusdMintAuthority: makeKey().pubB58,
        programId: base58(programId),
        relay: makeKey().pubB58,
      },
      null,
      2,
    ) + "\n",
  );
  w("target/idl/pow_markets.json", '{"address":"x","metadata":{"name":"pow_markets"}}\n');

  w(
    "oracle/package.json",
    JSON.stringify(
      {
        name: "@pow/oracle",
        private: true,
        type: "module",
        engines: { node: ">=24" },
        scripts: { build: "tsc -p tsconfig.build.json" },
        dependencies: { yaml: "2.9.1" },
        devDependencies: { typescript: "5.9.3", eslint: "9.39.5" },
      },
      null,
      2,
    ) + "\n",
  );
  w("oracle/package-lock.json", '{"name":"@pow/oracle","lockfileVersion":3,"packages":{}}\n');
  w(
    "services/package.json",
    JSON.stringify(
      {
        name: "pow-markets-services",
        private: true,
        type: "module",
        workspaces: ["common", "keeper", "faucet", "web", "relay"],
        devDependencies: { typescript: "5.9.3", "@types/node": "24.19.4" },
      },
      null,
      2,
    ) + "\n",
  );
  w(
    "services/package-lock.json",
    '{"name":"pow-markets-services","lockfileVersion":3,"packages":{}}\n',
  );
  for (const d of ["yaml", "typescript", "eslint"]) {
    w(`oracle/node_modules/${d}/package.json`, `{"name":"${d}","version":"1.0.0"}\n`);
    w(`oracle/node_modules/${d}/index.js`, "export default {};\n");
  }
  for (const ws of ["common", "keeper", "faucet", "web", "relay"])
    w(
      `services/${ws}/package.json`,
      JSON.stringify({
        name: `@pow/${ws}`,
        private: true,
        type: "module",
        ...(ws === "common"
          ? {
              dependencies: {
                "@anchor-lang/core": "1.1.2",
                "@solana/spl-token": "0.4.14",
                "@solana/web3.js": "1.98.4",
              },
            }
          : { dependencies: { "@pow/common": "*" } }),
      }) + "\n",
    );
  for (const d of ["@solana/web3.js", "@anchor-lang/core", "@solana/spl-token", "typescript"]) {
    w(`services/node_modules/${d}/package.json`, `{"name":"${d}","version":"1.0.0"}\n`);
    w(`services/node_modules/${d}/index.js`, "export default {};\n");
  }

  w("oracle/src/signer/main.ts", `${RELEASE_LINE("v1")}\nimport "./service.ts";\n`);
  for (const m of [
    "settings",
    "service",
    "sign",
    "ipc",
    "keyd-client",
    "chain",
    "watcher",
    "evidence",
  ])
    w(`oracle/src/signer/${m}.ts`, "export const x = 1;\n");
  const keyd: Record<string, string> = {};
  for (const f of KEYD_FILES) keyd[f] = keydSource(f);
  for (const [f, t] of Object.entries(keyd)) w(`oracle/src/keyd/${f}`, t);
  w("oracle/src/keyd/FILES.sha256", filesSha256(keyd));
  for (const m of ["fetch", "sources", "settle", "pins", "archive"])
    w(`oracle/src/${m}.ts`, "export const x = 1;\n");
  w("oracle/src/admin/settle-manual.ts", "// admin tool: must never ship\n");
  w(
    "oracle/src/admin/open-manual.ts",
    readFileSync(join(STUB_DIR, "open-manual.fake.txt"), "utf8"),
  );
  w("oracle/src/inbox/main.ts", "// inbox: must never ship\n");
  w("oracle/src/display-recorder-main.ts", "// display recorder: must never ship\n");
  w("oracle/sources.yaml", "sources: []\n");
  w("oracle/sources.lock.json", '{"version":1,"entries":{}}\n');
  w("oracle/test/unit/x.test.ts", "// test: must not ship\n");
  w("oracle/README.md", "# oracle\n");
  w("services/keeper/src/main.ts", "// keeper: must not ship\n");
  w("admin-records/devnet/markets/0.json", '{"kind":"pow.create-market/1"}\n');
}

// ---------------------------------------------------------------- load limits
// Each fake install spawns hundreds of stub processes. Only ONE installer test file may run at a time on the host,
// whatever --test-concurrency the runner uses: a lock file under the on-disk test base, taken when this helper is
// imported, held by the pid that wrote it (a dead holder's lock is taken over), released at exit.
// Run the oracle-system files with --test-concurrency=1 as well.
const LOCK = join(tmpBase(), "oracle-install.lock");
/**
 * Upper bound on waiting for another test process's install lock. The install suites hold the lock for their whole
 * run; a wait longer than this means a stranded or stuck holder, so fail fast (with its pid) instead of hanging.
 */
const LOCK_MAX_WAIT_MS = Number(process.env.POW_TEST_LOCK_WAIT_S ?? "900") * 1000;

function takeInstallLock(): void {
  const nap = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + LOCK_MAX_WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(LOCK, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let pid = 0;
      try {
        pid = Number(readFileSync(LOCK, "utf8"));
      } catch {
        /* being written or released */
      }
      let alive = false;
      if (pid > 0)
        try {
          process.kill(pid, 0);
          alive = true;
        } catch {
          alive = false;
        }
      if (pid > 0 && !alive) rmSync(LOCK, { force: true });
      else if (Date.now() > deadline)
        throw new Error(
          `install-test lock ${LOCK} still held by pid ${String(pid)} after ${String(LOCK_MAX_WAIT_MS / 1000)} s: a stranded or stuck test run? (POW_TEST_LOCK_WAIT_S raises the limit)`,
        );
      else Atomics.wait(nap, 0, 0, 2000);
    }
  }
  process.on("exit", () => {
    try {
      if (readFileSync(LOCK, "utf8") === String(process.pid)) rmSync(LOCK, { force: true });
    } catch {
      /* already gone */
    }
  });
}
takeInstallLock();

/** Every fake world made in this file; removed by disposeRepos() (call it in after()). */
const made: string[] = [];
export function disposeRepos(): void {
  for (const d of made.splice(0)) removeTmpDir(d);
}

export interface BuildOptions {
  /** Initial manual/auto markets on chain (default none). */
  chain?: ChainMarket[];
}

export function buildOracleRepo(opts: BuildOptions = {}): OracleRepo {
  const scriptSrc = join(SOURCE_ROOT, SCRIPT);
  if (!existsSync(scriptSrc)) {
    throw new Error(`${SCRIPT} does not exist yet (docs/oracle.md §19.5): nothing to test`);
  }
  const base = makeTmpDir("oracle-sys");
  made.push(base);
  const root = join(base, "repo");
  const home = join(base, "home");
  const tmp = join(base, "tmp");
  const sysRoot = join(base, "sys");
  const stubBin = join(base, "stub-bin");
  const log = join(base, "stub.log");
  for (const d of [root, home, tmp, sysRoot, stubBin]) mkdirSync(d, { recursive: true });
  writeFileSync(log, "");

  const w = (rel: string, text: string, mode = 0o644) => {
    writeFile(join(root, rel), text, mode);
  };
  w(SCRIPT, readFileSync(scriptSrc, "utf8"), 0o755);
  w("scripts/devnet/lib.sh", readFileSync(join(SOURCE_ROOT, "scripts/devnet/lib.sh"), "utf8"));
  w(
    "scripts/devnet-services-system.sh",
    readFileSync(join(STUB_DIR, "services-system.sh"), "utf8"),
    0o755,
  );
  for (const u of [...ORACLE_UNIT_FILES, "pow-keeper.service", "pow-faucet.service"]) {
    const p = join(SOURCE_ROOT, "services/systemd/system", u);
    if (existsSync(p)) w(`services/systemd/system/${u}`, readFileSync(p, "utf8"));
  }
  const signers = { a: makeKey(), b: makeKey(), c: makeKey() };
  const programId = randomBytes(32);
  fakeTree(w, signers, programId);
  chmodSync(join(root, "keys"), 0o700);
  const git = (...a: string[]) => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], {
      cwd: root,
      encoding: "utf8",
      env: gitSafeEnv(),
    });
    if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  };
  // A built oracle/dist as in the real checkout (gitignored), but STALE: not what the sources compile to now.
  {
    const pre = join(base, "prebuild-bin");
    mkdirSync(pre, { recursive: true });
    copyFileSync(join(STUB_DIR, "_header.sh"), join(pre, "_header.sh"));
    copyFileSync(join(STUB_DIR, "misc.sh"), join(pre, "npm"));
    chmodSync(join(pre, "npm"), 0o755);
    const b = spawnSync(join(pre, "npm"), ["run", "build"], {
      cwd: join(root, "oracle"),
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", STUB_LOG: `${log}.prebuild`, HOME: home },
    });
    rmSync(pre, { recursive: true, force: true });
    if (b.status !== 0) throw new Error(`prebuild: ${b.stderr}`);
    w("oracle/dist/oracle/src/signer/main.js", "// stale dist, never rebuilt\n");
  }
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "fake repo");

  const nodeDir = join(home, ".nvm/versions/node/v24.0.0");
  writeFile(
    join(nodeDir, "bin/node"),
    `#!/bin/sh\n# fake-node-binary\nexec ${JSON.stringify(process.execPath)} "$@"\n`,
    0o755,
  );
  writeFile(join(nodeDir, "lib/node_modules/npm/index.js"), "// npm\n");

  copyFileSync(join(STUB_DIR, "_header.sh"), join(stubBin, "_header.sh"));
  for (const [name, file] of Object.entries(STUBS)) {
    copyFileSync(join(STUB_DIR, file), join(stubBin, name));
    chmodSync(join(stubBin, name), 0o755);
  }

  const S = (abs: string) => join(sysRoot, abs);
  const sys = {
    opt: S("/opt/pow-oracle"),
    optNew: S("/opt/pow-oracle.new"),
    optOld: S("/opt/pow-oracle.old"),
    etc: S("/etc/pow-markets"),
    credstore: S("/etc/credstore"),
    units: S("/etc/systemd/system"),
    sysusers: S("/etc/sysusers.d"),
    tmpfiles: S("/etc/tmpfiles.d"),
    keeperEnv: S("/etc/pow-markets/keeper.env"),
    keeperUnit: S("/etc/systemd/system/pow-keeper.service"),
    varLib: S("/var/lib"),
    run: S("/run"),
  };
  // A dev server with the keeper (hand settlement: no signers), web, inbox and display recorder installed.
  writeFile(join(S("/opt/pow-markets"), "services/keeper/dist/main.js"), "// keeper release\n");
  writeFile(join(S("/opt/pow-web"), "services/web/dist/main.js"), "// web release\n");
  writeFile(join(S("/opt/pow-inbox"), "oracle/src/inbox/main.ts"), "// inbox release\n");
  writeFile(join(S("/opt/pow-display"), "oracle/dist/x.js"), "// display release\n");
  const keeperUnitSrc = join(SOURCE_ROOT, "services/systemd/system/pow-keeper.service");
  writeFile(
    sys.keeperUnit,
    existsSync(keeperUnitSrc)
      ? readFileSync(keeperUnitSrc, "utf8")
      : "[Service]\nDynamicUser=yes\nLoadCredential=keeper-key\n",
  );
  for (const u of [
    "pow-faucet.service",
    "pow-web.service",
    "pow-inbox.service",
    "pow-display-recorder.service",
  ])
    writeFile(join(sys.units, u), `# installed ${u}\n[Service]\nExecStart=/bin/true\n`);
  writeFile(join(sys.credstore, "keeper-key"), randomKeyJson(), 0o600);
  writeFile(join(sys.credstore, "relay-key"), "FAKE-RELAY-KEY-NOT-REAL\n", 0o600);
  writeFile(join(sys.credstore, "inbox-secret"), "Q".repeat(43) + "\n", 0o600);
  chmodSync(sys.credstore, 0o700);
  writeFile(sys.keeperEnv, `RPC_URL=${FAKE_RPC_URL}\nLOG_LEVEL=info\n`, 0o600);
  chmodSync(sys.etc, 0o700);
  mkdirSync(S("/root"), { recursive: true, mode: 0o700 });
  mkdirSync(S("/var/lib/private"), { recursive: true, mode: 0o700 });
  mkdirSync(S("/run"), { recursive: true });
  writeFileSync(
    `${log}.loaded`,
    readdirSync(sys.units)
      .map((f) => join(sys.units, f))
      .join("\n") + "\n",
  );

  const envFor = (extra: Record<string, string | undefined>) => {
    const merged: Record<string, string | undefined> = {
      PATH: [stubBin, join(nodeDir, "bin"), "/usr/bin", "/bin"].join(":"),
      HOME: home,
      TMPDIR: tmp,
      LANG: "C",
      LC_ALL: "C",
      USER: userInfo().username,
      LOGNAME: userInfo().username,
      POW_SYS_ROOT: sysRoot,
      POW_TEST_ALLOW_SYS_ROOT: "1",
      STUB_LOG: log,
      STUB_BIN: stubBin,
      STUB_NODE: process.execPath,
      ...extra,
    };
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(merged)) if (v !== undefined) env[k] = v;
    return env;
  };
  const lines = (p: string) =>
    existsSync(p)
      ? readFileSync(p, "utf8")
          .split("\n")
          .filter((l) => l !== "")
      : [];

  const repo: OracleRepo = {
    root,
    home,
    tmp,
    sysRoot,
    stubBin,
    log,
    signers,
    programIdHex: programId.toString("hex"),
    sys,
    S,
    write: w,
    writeSys(abs, text, mode = 0o644) {
      writeFile(S(abs), text, mode);
    },
    commit(msg = "change") {
      git("add", "-A");
      git("commit", "-q", "--allow-empty", "-m", msg);
    },
    setChain(markets, error = null) {
      writeFileSync(`${log}.chain.json`, JSON.stringify({ error, markets }));
    },
    run(args, extraEnv = {}, o = {}) {
      const before = readFileSync(log, "utf8").length;
      for (const s of [
        "findcount",
        "sleep10",
        "signalled",
        "mvfail",
        "outside",
        "chain-calls",
        "install-scripts",
        "strace",
      ])
        rmSync(`${log}.${s}`, { force: true });
      const env = envFor(extraEnv);
      const cmd = o.trace ? "strace" : "/bin/bash";
      const argv = o.trace
        ? [
            "-f",
            "-qq",
            "-e",
            "trace=%file",
            "-o",
            `${log}.strace`,
            "/bin/bash",
            join(root, SCRIPT),
            ...args,
          ]
        : [join(root, SCRIPT), ...args];
      const r = spawnSync(cmd, argv, {
        cwd: o.cwd ?? root,
        encoding: "utf8",
        timeout: o.timeoutMs ?? (o.trace ? 600_000 : 300_000),
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return {
        status: r.status,
        signal: r.signal,
        stdout: r.stdout,
        stderr: r.stderr,
        output: `${r.stdout}\n${r.stderr}`,
        calls: parseCalls(readFileSync(log, "utf8").slice(before)),
        outside: lines(`${log}.outside`),
        trace: lines(`${log}.strace`),
        chainCalls: lines(`${log}.chain-calls`),
        installScripts: lines(`${log}.install-scripts`),
      };
    },
    stub(name, args, extraEnv = {}) {
      const r = spawnSync(join(stubBin, name), args, {
        cwd: root,
        encoding: "utf8",
        env: envFor(extraEnv),
      });
      if (r.status !== 0 && name !== "systemctl")
        throw new Error(`${name} ${args.join(" ")}: ${r.stderr}`);
      return r.stdout;
    },
  };
  repo.setChain(opts.chain ?? []);
  return repo;
}

// ---------------------------------------------------------------- reading the fake world

/** State of an oracle unit per the systemctl stub, e.g. unitState(repo, "signer", "a"). */
export function unitState(
  repo: OracleRepo,
  kind: "signer" | "key" | "signersock" | "keysock",
  i: Inst,
): string {
  const p = `${repo.log}.state.${kind}_${i}`;
  return existsSync(p) ? readFileSync(p, "utf8").trim() : "inactive";
}
export function allOracleStates(repo: OracleRepo): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ["signer", "key", "signersock", "keysock"] as const)
    for (const i of INSTANCES) out[`${k}_${i}`] = unitState(repo, k, i);
  return out;
}
/** Groups created through systemd-sysusers. */
export function createdGroups(repo: OracleRepo): string[] {
  const p = `${repo.log}.groups`;
  return existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean) : [];
}
/** The intended owner ("user:group") of a path: the last install -o/-g, chown or tmpfiles line covering it. */
export function ownerOf(repo: OracleRepo, abs: string): string {
  const p = `${repo.log}.owners`;
  let owner = "root:root";
  if (!existsSync(p)) return owner;
  for (const l of readFileSync(p, "utf8").split("\n")) {
    const [path, who, rec] = l.split("\t");
    if (!path || !who) continue;
    const norm = path.replace(/\/+$/, "");
    if (norm === abs || (rec === "R" && abs.startsWith(norm + "/"))) owner = who;
  }
  return owner;
}
/** Writes a checker's health.json (as the running checker would), `ageMin` minutes old. */
export function writeHealth(
  repo: OracleRepo,
  i: Inst,
  over: Record<string, unknown> = {},
  ageMin = 0,
): void {
  const dir = repo.S(`/var/lib/private/pow-oracle-signer-${i}`);
  const body = {
    index: i,
    pubkey: repo.signers[i].pubB58,
    build: "stub-build",
    ok: true,
    sources_ok: 3,
    sources_failing: 0,
    last_scan_chain_s: String(Math.floor(Date.now() / 1000) - ageMin * 60),
    clock_skew_s: 2,
    markets: [
      {
        market_id: "7",
        status: "Trading",
        observation: {
          outcome: 1,
          value_mm: 412,
          observed_until: "1765177200",
          raw_data_hash: "e".repeat(64),
        },
        reason: null,
      },
    ],
    ...over,
  };
  writeFile(join(dir, "health.json"), JSON.stringify(body) + "\n", 0o600);
  const t = new Date(Date.now() - ageMin * 60_000);
  utimesSync(join(dir, "health.json"), t, t);
}

export function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of walk(dir)) {
    const st = lstatSync(e.abs);
    const mode = (st.mode & 0o7777).toString(8);
    let what = "";
    if (e.kind === "file") what = st.isSocket() ? "socket" : sha256(readFileSync(e.abs));
    else if (e.kind === "link") what = readlinkSync(e.abs);
    out[e.rel] = `${e.kind}:${mode}:${what}`;
  }
  return out;
}
export function ls(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

/**
 * The environment for a git child process that must act on the fake repo in its cwd, never on the real one: the
 * pre-commit hook exports GIT_DIR, GIT_INDEX_FILE and friends, and an inherited GIT_DIR makes `git commit` in a temp
 * directory commit into the repository being committed to.
 */
function gitSafeEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
}
