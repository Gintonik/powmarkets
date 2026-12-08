// SPEC §7.7: scripts/devnet-set-dispute-bond.sh behaves like devnet-create-market.sh: refuses --yes (a person
// types yes on devnet), refuses a missing oracle/dist, runs behind scripts/devnet/lib.sh, passes the fixed
// devnet flags and then the operator's flags. Run in a temp copy of the repo layout with a `node` stub on
// PATH; the real repo's .env, key files and network are never used.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const DEFAULT_SCRIPT = "devnet-set-dispute-bond.sh";
const SCRIPT = DEFAULT_SCRIPT;
const STUB_LIB = `# test stub of scripts/devnet/lib.sh (no .env, no network)
set -euo pipefail
REPO="$(cd "$(dirname "\${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO"
WALLET="keys/dev-wallet.json"
PROGRAM_KP="target/deploy/pow_markets-keypair.json"
CFG="config/devnet.json"
cfg_get() { echo ""; }
cfg_set() { :; }
new_key() { :; }
`;
const NODE_STUB = `#!/bin/sh
for a in "$@"; do printf '%s\\n' "$a" >> "$NODE_CALLS"; done
printf '%s\\n' "--END--" >> "$NODE_CALLS"
exit "\${NODE_EXIT:-0}"
`;

function fakeRepo(o: {
  dist: boolean;
  realLib?: boolean;
  rpcUrl?: string;
  script?: string;
  js?: string;
}) {
  const SCRIPT = o.script ?? DEFAULT_SCRIPT;
  const root = makeTmpDir("admin-wrappers-db");
  mkdirSync(join(root, "scripts", "devnet"), { recursive: true });
  const src = join(REPO_ROOT, "scripts", SCRIPT);
  assert.ok(existsSync(src), `scripts/${SCRIPT} exists`);
  copyFileSync(src, join(root, "scripts", SCRIPT));
  chmodSync(join(root, "scripts", SCRIPT), 0o755);
  if (o.realLib) {
    copyFileSync(
      join(REPO_ROOT, "scripts", "devnet", "lib.sh"),
      join(root, "scripts", "devnet", "lib.sh"),
    );
    writeFileSync(join(root, ".env"), `RPC_URL=${o.rpcUrl ?? "http://127.0.0.1:9"}\n`);
  } else {
    writeFileSync(join(root, "scripts", "devnet", "lib.sh"), STUB_LIB);
  }
  mkdirSync(join(root, "config"), { recursive: true });
  writeFileSync(join(root, "config", "devnet.json"), "{}\n");
  mkdirSync(join(root, "target", "idl"), { recursive: true });
  writeFileSync(join(root, "target", "idl", "pow_markets.json"), "{}");
  if (o.dist) {
    const d = join(root, "oracle", "dist", "oracle", "src", "admin");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, o.js ?? "set-dispute-bond.js"), "");
  } else {
    mkdirSync(join(root, "oracle"), { recursive: true });
  }
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "node"), NODE_STUB);
  chmodSync(join(bin, "node"), 0o755);
  return {
    root,
    run(args: string[], env: Record<string, string> = {}, cwd = root) {
      const callsPath = join(root, `node-calls-${Date.now()}-${Math.random()}.txt`);
      const r = spawnSync("bash", [join(root, "scripts", SCRIPT), ...args], {
        cwd,
        encoding: "utf8",
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, NODE_CALLS: callsPath, ...env },
        timeout: 30_000,
      });
      const calls: string[][] = [];
      if (existsSync(callsPath)) {
        let cur: string[] = [];
        for (const line of readFileSync(callsPath, "utf8").split("\n")) {
          if (line === "--END--") {
            calls.push(cur);
            cur = [];
          } else if (line !== "") cur.push(line);
        }
      }
      return { status: r.status, stderr: r.stderr, stdout: r.stdout, calls };
    },
  };
}
const valueOf = (argv: string[], flag: string): string | undefined => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
};

describe(`scripts/${SCRIPT}`, () => {
  it("--yes is refused (exit 2) and the tool never runs", () => {
    const r = fakeRepo({ dist: true }).run(["--amount", "50000000", "--yes"]);
    assert.equal(r.status, 2, r.stderr);
    assert.equal(r.calls.length, 0, "node was run");
  });
  it("a missing oracle/dist is refused with the build hint", () => {
    const r = fakeRepo({ dist: false }).run(["--amount", "50000000"]);
    assert.equal(r.status, 2);
    assert.ok(r.stderr.includes("npm run build"), r.stderr);
    assert.equal(r.calls.length, 0);
  });
  it("a non-devnet RPC_URL is refused by lib.sh before the tool runs", () => {
    for (const url of ["http://127.0.0.1:9", "https://rpc.example.com"]) {
      const r = fakeRepo({ dist: true, realLib: true, rpcUrl: url }).run(["--amount", "50000000"]);
      assert.notEqual(r.status, 0, url);
      assert.equal(r.calls.length, 0, url);
    }
  });
  it("runs the built tool with the fixed devnet flags, the admin wallet as key, operator flags last", () => {
    const r = fakeRepo({ dist: true }).run(["--amount", "50000000", "--dry-run"]);
    assert.equal(r.status, 0, r.stderr);
    const argv = r.calls[0]!;
    assert.ok(argv[0]!.endsWith("oracle/dist/oracle/src/admin/set-dispute-bond.js"), argv[0]);
    assert.ok(valueOf(argv, "--config")?.endsWith("config/devnet.json"));
    assert.ok(valueOf(argv, "--idl")?.endsWith("target/idl/pow_markets.json"));
    assert.ok(valueOf(argv, "--records-dir")?.endsWith("admin-records/devnet"));
    assert.ok(isAbsolute(valueOf(argv, "--admin-key") ?? ""));
    assert.equal(valueOf(argv, "--amount"), "50000000");
    assert.ok(argv.includes("--dry-run"));
    assert.equal(argv.includes("--yes"), false);
  });
  it("a relative --admin-key is made absolute from the caller's directory", () => {
    const repo = fakeRepo({ dist: true });
    const cwd = join(repo.root, "elsewhere");
    mkdirSync(cwd);
    const r = repo.run(["--amount", "50000000", "--admin-key", "k.json"], {}, cwd);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(valueOf(r.calls[0]!, "--admin-key"), resolve(cwd, "k.json"));
  });
  it("the tool's exit code is the wrapper's exit code", () => {
    for (const code of ["1", "2"]) {
      const r = fakeRepo({ dist: true }).run(["--amount", "50000000"], { NODE_EXIT: code });
      assert.equal(r.status, Number(code));
    }
  });
});
