// A temporary fake repo + fake system root for testing scripts/devnet-inbox-system.sh (docs/oracle.md
// §14.6) without sudo, systemd, the network, the real .env or the real keys/. Same approach as
// services/web/test/helpers/install-repo.ts (devnet-web-system.sh) and
// services/common/test/helpers/fake-repo.ts (devnet-services-system.sh).
//
// Copied in from the real repo: the script under test, scripts/devnet/lib.sh and the real units.
// Everything else is fake: a .env with a fake Helius key, an oracle tree (inbox, admin, sources),
// throwaway keys of random bytes, a temp HOME with a fake nvm Node 24, a temp TMPDIR, and a
// POW_SYS_ROOT holding what a dev server with the keeper/faucet and website installed looks like
// (/opt/pow-markets, /opt/pow-web, their units, /etc/credstore/relay-key, /root).
//
// Stubs (oracle/test/fixtures/install/inbox-stubs/) come first on PATH and record their argv:
// sudo (runs unprivileged; refuses unprefixed system paths), systemctl, systemd-run, nsenter, curl,
// npm, install, chown, journalctl, sleep, ss, stat, find, timeout, bash. Their knobs are documented in each stub.
//
// The script's view of the system: every system path is "$POW_SYS_ROOT$path", including
// /etc/credstore, /opt/pow-inbox{,.new}, /etc/systemd/system and /root/pow-inbox-handoff.txt.
// Paths named inside units and probes (systemd-run, nsenter) are the real ones (/opt/pow-inbox).
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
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
import { makeTmpDir } from "./tmp.ts";

export { type StubCall };
export const SOURCE_ROOT = process.env.POW_TEST_SOURCE_ROOT ?? REPO_ROOT;
export const SCRIPT = "scripts/devnet-inbox-system.sh";
export const FAKE_API_KEY = "FAKEINBOXKEY9";
export const FAKE_RPC_URL = `https://devnet.helius-rpc.com/?api-key=${FAKE_API_KEY}`;
export const DOTENV_MARKER = "dotenv-must-never-ship";
export const RELAY_KEY_CONTENT = "FAKE-RELAY-KEY-NOT-REAL\n";
export const CRED_NAMES = ["inbox-secret", "inbox-tokens", "inbox-nonce-key"] as const;
export type CredName = (typeof CRED_NAMES)[number];

const STUB_DIR = fileURLToPath(new URL("../fixtures/install/inbox-stubs/", import.meta.url));
const STUBS: Record<string, string> = {
  sudo: "sudo.sh",
  systemctl: "systemctl.sh",
  "systemd-run": "systemd-run.sh",
  nsenter: "nsenter.sh",
  curl: "curl.sh",
  npm: "misc.sh",
  install: "misc.sh",
  chown: "misc.sh",
  journalctl: "misc.sh",
  sleep: "misc.sh",
  ss: "misc.sh",
  stat: "misc.sh",
  find: "misc.sh",
  timeout: "misc.sh",
  bash: "misc.sh",
};

export interface RunResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  output: string;
  calls: StubCall[];
  /** "METHOD URL" lines curl was asked for during this run. */
  requests: string[];
  /** "host:port" connects made OUTSIDE any sandbox (timeout/bash /dev/tcp, curl to 1.1.1.1). */
  outside: string[];
}

export interface InboxRepo {
  root: string;
  home: string;
  tmp: string;
  sysRoot: string;
  stubBin: string;
  nodeDir: string;
  log: string;
  sys: {
    opt: string;
    optNew: string;
    optOld: string;
    optFailed: string;
    broken: string;
    optMarkets: string;
    optWeb: string;
    credstore: string;
    units: string;
    unit: string;
    rootHome: string;
    handoff: string;
  };
  /** Writes a file in the fake repo. */
  write(rel: string, text: string, mode?: number): void;
  /** Writes a file under POW_SYS_ROOT (abs = the real system path, e.g. /etc/credstore/x). */
  writeSys(abs: string, text: string, mode?: number): void;
  run(args: string[], extraEnv?: Record<string, string | undefined>): RunResult;
}

function writeFile(path: string, text: string, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
  chmodSync(path, mode);
}

/** A throwaway "key": 64 random bytes as a JSON array (never a real key). */
const fakeKeyJson = () => JSON.stringify(Array.from(randomBytes(64)));

/** Release marker line of oracle/src/inbox/main.ts in the fake repo. */
export const RELEASE_LINE = (v: string) => `// release ${v}`;

function fakeTree(w: (rel: string, text: string, mode?: number) => void): void {
  w(".env", `RPC_URL=${FAKE_RPC_URL}\nFAKE_DOTENV=${DOTENV_MARKER}\n`, 0o600);
  w("oracle/.env", `FAKE_DOTENV=${DOTENV_MARKER}-oracle\n`, 0o600);
  for (const k of ["relay", "keeper", "oracle-1", "dev-wallet", "faucet-wallet"])
    w(`keys/${k}.json`, fakeKeyJson(), 0o600);

  w(
    "oracle/package.json",
    JSON.stringify(
      {
        name: "@pow/oracle",
        private: true,
        type: "module",
        engines: { node: ">=24" },
        scripts: { start: "node src/inbox/main.ts" },
        dependencies: { yaml: "2.9.1" },
        devDependencies: { typescript: "5.9.3", eslint: "9.39.5" },
      },
      null,
      2,
    ) + "\n",
  );
  w("oracle/package-lock.json", '{"name":"@pow/oracle","lockfileVersion":3,"packages":{}}\n');
  w("oracle/node_modules/yaml/package.json", '{"name":"yaml","version":"2.9.1"}\n');
  w("oracle/node_modules/yaml/index.js", "export default {};\n");
  w("oracle/node_modules/typescript/package.json", '{"name":"typescript","version":"5.9.3"}\n');
  w("oracle/node_modules/eslint/package.json", '{"name":"eslint","version":"9.39.5"}\n');
  w("oracle/node_modules/.bin/tsc", "#!/bin/sh\nexit 0\n", 0o755);

  w(
    "oracle/src/inbox/main.ts",
    `${RELEASE_LINE("v1")}\nimport { start } from "./server.ts";\nstart();\n`,
  );
  for (const m of ["server", "store", "powscout", "regions", "nonce", "ratelimit", "notify"])
    w(`oracle/src/inbox/${m}.ts`, `export const ${m} = 1;\nexport function start() {}\n`);
  w("oracle/src/inbox/cli.ts", 'import "./store.ts";\n');
  w("oracle/src/admin/settle-manual.ts", "// admin tool: must never ship with the inbox\n");
  w("oracle/src/admin/create-market.ts", "// admin tool: must never ship with the inbox\n");
  w("oracle/src/settle.ts", "// settlement: must never ship with the inbox\n");
  w("oracle/src/rules.ts", "export const rules = 1;\n");
  w("oracle/sources.yaml", "sources: []\n");
  w("oracle/sources.lock.json", '{"version":1,"entries":{}}\n');
  w("oracle/display.yaml", "entries: []\n");
  w("oracle/README.md", "# oracle\n");
  w("oracle/test/unit/inbox/server.test.ts", "// test: must not ship\n");
  w("oracle/scripts/lock-sources.ts", "// script: must not ship\n");

  w("config/regions.yaml", "regions:\n  - name: Alps\n    code: ALPS\n");
  w("config/devnet.json", "{}\n");
  w("services/package.json", '{"name":"pow-markets-services","private":true}\n');
  w("services/keeper/src/main.ts", "// keeper: must not ship with the inbox\n");
  w("services/web/dist/services/web/src/main.js", "// web: must not ship with the inbox\n");
  w("services/node_modules/yaml/package.json", '{"name":"yaml","version":"2.9.1"}\n');
  w("app/out/index.html", "<!DOCTYPE html><html><body>pow</body></html>\n");
}

export function buildInboxRepo(): InboxRepo {
  const scriptSrc = join(SOURCE_ROOT, SCRIPT);
  if (!existsSync(scriptSrc)) {
    throw new Error(`${SCRIPT} does not exist yet (docs/oracle.md §14.6): nothing to test`);
  }
  const base = makeTmpDir("inbox-sys");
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
  for (const u of [
    "pow-inbox.service",
    "pow-keeper.service",
    "pow-faucet.service",
    "pow-web.service",
    "pow-relay.service",
  ]) {
    const p = join(SOURCE_ROOT, "services/systemd/system", u);
    if (existsSync(p)) w(`services/systemd/system/${u}`, readFileSync(p, "utf8"));
  }
  fakeTree(w);
  chmodSync(join(root, "keys"), 0o700);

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
    opt: S("/opt/pow-inbox"),
    optNew: S("/opt/pow-inbox.new"),
    optOld: S("/opt/pow-inbox.old"),
    optFailed: S("/opt/pow-inbox.failed"),
    broken: S("/opt/pow-inbox.INSTALL-BROKEN"),
    optMarkets: S("/opt/pow-markets"),
    optWeb: S("/opt/pow-web"),
    credstore: S("/etc/credstore"),
    units: S("/etc/systemd/system"),
    unit: S("/etc/systemd/system/pow-inbox.service"),
    rootHome: S("/root"),
    handoff: S("/root/pow-inbox-handoff.txt"),
  };
  // A dev server with the keeper/faucet and the website already installed.
  writeFile(join(sys.optMarkets, "oracle/src/inbox/main.ts"), "// the old in-repo copy\n");
  writeFile(join(sys.optMarkets, "services/keeper/dist/main.js"), "// keeper release\n");
  writeFile(join(sys.optWeb, "services/web/dist/main.js"), "// web release\n");
  for (const u of ["pow-keeper.service", "pow-faucet.service", "pow-web.service"])
    writeFile(join(sys.units, u), `# installed ${u}\n[Service]\nExecStart=/bin/true\n`);
  writeFile(join(sys.credstore, "relay-key"), RELAY_KEY_CONTENT, 0o600);
  chmodSync(sys.credstore, 0o700);
  mkdirSync(sys.rootHome, { recursive: true });
  chmodSync(sys.rootHome, 0o700);
  mkdirSync(S("/var/lib"), { recursive: true });

  const repo: InboxRepo = {
    root,
    home,
    tmp,
    sysRoot,
    stubBin,
    nodeDir,
    log,
    sys,
    write: w,
    writeSys(abs, text, mode = 0o600) {
      writeFile(S(abs), text, mode);
    },
    run(args, extraEnv = {}) {
      const before = readFileSync(log, "utf8").length;
      for (const s of ["requests", "findcount", "sleep10", "signalled", "mvfail", "outside"])
        rmSync(`${log}.${s}`, { force: true });
      // Built from scratch: no BASH_ENV, SHELLOPTS, BASH_XTRACEFD or PS4 (no debug tracing).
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
        ...extraEnv,
      };
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(merged)) if (v !== undefined) env[k] = v;
      const r = spawnSync("/bin/bash", [join(root, SCRIPT), ...args], {
        cwd: root,
        encoding: "utf8",
        timeout: 90_000,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const reqPath = `${log}.requests`;
      return {
        status: r.status,
        signal: r.signal,
        stdout: r.stdout,
        stderr: r.stderr,
        output: `${r.stdout}\n${r.stderr}`,
        calls: parseCalls(readFileSync(log, "utf8").slice(before)),
        requests: existsSync(reqPath)
          ? readFileSync(reqPath, "utf8")
              .split("\n")
              .filter((l) => l !== "")
          : [],
        outside: existsSync(`${log}.outside`)
          ? readFileSync(`${log}.outside`, "utf8")
              .split("\n")
              .filter((l) => l !== "")
          : [],
      };
    },
  };
  return repo;
}

/** The pow-inbox state the systemctl stub tracks ("active" / "inactive"). */
export function inboxState(repo: InboxRepo): string {
  const p = `${repo.log}.inbox-state`;
  return existsSync(p) ? readFileSync(p, "utf8").trim() : "inactive";
}

/** kind, mode and content hash of every path under dir (to prove a tree was not touched). */
export function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of walk(dir)) {
    const st = lstatSync(e.abs);
    const mode = (st.mode & 0o7777).toString(8);
    let what = "";
    if (e.kind === "file") what = createHash("sha256").update(readFileSync(e.abs)).digest("hex");
    else if (e.kind === "link") what = readlinkSync(e.abs);
    out[e.rel] = `${e.kind}:${mode}:${what}`;
  }
  return out;
}

/** Names directly in a directory ([] when it does not exist). */
export function ls(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

export { walk };
