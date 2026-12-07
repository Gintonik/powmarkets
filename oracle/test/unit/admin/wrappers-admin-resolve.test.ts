// docs/oracle.md §18.8a + §18.3 "Wrappers": scripts/devnet-admin-resolve.sh behaves like
// devnet-create-market.sh: refuses --yes (a person types yes on devnet), refuses a missing oracle/dist,
// runs behind scripts/devnet/lib.sh, passes the fixed devnet flags and then the operator's flags with a
// relative --admin-key made absolute from the caller's directory. Run in a temp copy of the repo
// layout with a `node` stub on PATH; the real repo's .env, keys/ and network are never used.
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

const SCRIPT = "devnet-admin-resolve.sh";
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

function fakeRepo(o: { dist: boolean; realLib?: boolean; rpcUrl?: string }) {
  const root = makeTmpDir("admin-wrappers-resolve");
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
  mkdirSync(join(root, "keys"), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, "keys", "dev-wallet.json"), "[]", { mode: 0o600 });
  mkdirSync(join(root, "target", "idl"), { recursive: true });
  writeFileSync(join(root, "target", "idl", "pow_markets.json"), "{}");
  if (o.dist) {
    const d = join(root, "oracle", "dist", "oracle", "src", "admin");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "admin-resolve.js"), "");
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
const FLAGS = [
  "--market",
  "11111111111111111111111111111111",
  "--outcome",
  "void",
  "--reason",
  "Sensor buried, no reading — owner rules VOID",
  "--admin-key",
  "/abs/admin.json",
  "--dry-run",
];

describe(`scripts/${SCRIPT} (§18.8a, §18.3 wrappers)`, () => {
  it("--yes is refused (exit 2) anywhere in the arguments and the tool never runs", () => {
    const repo = fakeRepo({ dist: true });
    for (const args of [
      [...FLAGS, "--yes"],
      ["--yes", ...FLAGS],
      ["--market", "11111111111111111111111111111111", "--outcome", "no", "--yes"],
    ]) {
      const r = repo.run(args);
      assert.equal(r.status, 2, `${args.join(" ")}\n${r.stderr}`);
      assert.equal(r.calls.length, 0, "node was run");
    }
  });
  it("a missing oracle/dist is refused with the build hint", () => {
    const r = fakeRepo({ dist: false }).run(FLAGS);
    assert.equal(r.status, 2);
    assert.ok(
      `${r.stderr}${r.stdout}`.includes(
        "run: cd services && npm ci && cd ../oracle && npm ci && npm run build",
      ),
      r.stderr,
    );
    assert.equal(r.calls.length, 0);
  });
  it("a non-devnet RPC_URL is refused by lib.sh before the tool runs", () => {
    for (const url of ["http://127.0.0.1:9", "https://api.mainnet-beta.solana.com"]) {
      const r = fakeRepo({ dist: true, realLib: true, rpcUrl: url }).run(FLAGS);
      assert.notEqual(r.status, 0, url);
      assert.ok(r.stderr.includes("devnet"), r.stderr);
      assert.equal(r.calls.length, 0, url);
    }
  });
  it("runs the built tool with the fixed devnet flags, then the operator's flags unchanged", () => {
    const r = fakeRepo({ dist: true }).run(FLAGS);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.calls.length, 1);
    const argv = r.calls[0]!;
    assert.ok(argv[0]!.endsWith("oracle/dist/oracle/src/admin/admin-resolve.js"), argv[0]);
    assert.ok(valueOf(argv, "--config")?.endsWith("config/devnet.json"), argv.join(" "));
    assert.ok(valueOf(argv, "--idl")?.endsWith("target/idl/pow_markets.json"), argv.join(" "));
    assert.ok(valueOf(argv, "--records-dir")?.endsWith("admin-records/devnet"), argv.join(" "));
    assert.deepEqual(argv.slice(argv.length - FLAGS.length), FLAGS, "operator flags last");
  });
  it("relative --evidence paths are made absolute from the caller's directory", () => {
    const repo = fakeRepo({ dist: true });
    const caller = join(repo.root, "work", "saved");
    mkdirSync(caller, { recursive: true });
    const args = [
      "--market",
      "11111111111111111111111111111111",
      "--outcome",
      "no",
      "--reason",
      "misread",
      "--evidence",
      "station one.csv",
      "--evidence",
      "../page.html",
      "--admin-key",
      "/abs/admin.json",
    ];
    const r = repo.run(args, {}, caller);
    assert.equal(r.status, 0, r.stderr);
    const tail = r.calls[0]!.slice(r.calls[0]!.length - args.length);
    const ev = tail.filter((_, i) => tail[i - 1] === "--evidence");
    assert.deepEqual(
      ev.map((v) => (isAbsolute(v) ? resolve(v) : v)),
      [join(caller, "station one.csv"), join(repo.root, "work", "page.html")],
    );
  });
  it("a relative --admin-key is made absolute from the caller's directory; an absolute one is kept", () => {
    const repo = fakeRepo({ dist: true });
    const caller = join(repo.root, "work", "sub dir");
    mkdirSync(caller, { recursive: true });
    const args = [
      "--market",
      "11111111111111111111111111111111",
      "--outcome",
      "no",
      "--reason",
      "x",
      "--admin-key",
      "../k/admin.json",
    ];
    const r = repo.run(args, {}, caller);
    assert.equal(r.status, 0, r.stderr);
    const tail = r.calls[0]!.slice(r.calls[0]!.length - args.length);
    const v = valueOf(tail, "--admin-key");
    assert.ok(v !== undefined && isAbsolute(v), `not absolute: ${String(v)}`);
    assert.equal(resolve(v), join(repo.root, "work", "k", "admin.json"));
    const abs = [
      "--market",
      "11111111111111111111111111111111",
      "--outcome",
      "no",
      "--reason",
      "x",
      "--admin-key",
      "/abs/admin.json",
    ];
    const r2 = repo.run(abs, {}, caller);
    assert.equal(r2.status, 0, r2.stderr);
    assert.deepEqual(r2.calls[0]!.slice(r2.calls[0]!.length - abs.length), abs);
  });
  it("the tool's exit code is the wrapper's exit code (0, 1, 2)", () => {
    const repo = fakeRepo({ dist: true });
    for (const code of ["0", "1", "2"]) {
      assert.equal(repo.run(FLAGS, { NODE_EXIT: code }).status, Number(code));
    }
  });
});
