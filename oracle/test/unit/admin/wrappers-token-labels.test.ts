// SPEC §7.6: scripts/devnet-token-metadata.sh behaves like devnet-create-market.sh: refuses --yes (a person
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

const DEFAULT_SCRIPT = "devnet-token-metadata.sh";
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
  const root = makeTmpDir("admin-wrappers-labels");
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
    writeFileSync(join(d, o.js ?? "token-labels.js"), "");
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

describe(`scripts/${SCRIPT} (SPEC §7.6)`, () => {
  it("--yes is refused (exit 2) and the tool never runs; no subcommand is refused too", () => {
    const repo = fakeRepo({ dist: true });
    for (const args of [["market", "--id", "0", "--yes"], ["powusd", "--yes"], [], ["bogus"]]) {
      const r = repo.run(args);
      assert.equal(r.status, 2, `${args.join(" ")}\n${r.stderr}`);
      assert.equal(r.calls.length, 0, "node was run");
    }
  });
  it("a missing oracle/dist is refused with the build hint", () => {
    const r = fakeRepo({ dist: false }).run(["market", "--id", "0"]);
    assert.equal(r.status, 2);
    assert.ok(r.stderr.includes("npm run build"), r.stderr);
    assert.equal(r.calls.length, 0);
  });
  it("a non-devnet RPC_URL is refused by lib.sh before the tool runs", () => {
    for (const url of ["http://127.0.0.1:9", "https://rpc.example.com"]) {
      const r = fakeRepo({ dist: true, realLib: true, rpcUrl: url }).run(["powusd"]);
      assert.notEqual(r.status, 0, url);
      assert.equal(r.calls.length, 0, url);
    }
  });
  it("market: subcommand first, fixed devnet flags, the admin wallet as the key, operator flags last", () => {
    const r = fakeRepo({ dist: true }).run(["market", "--id", "0,1,2"]);
    assert.equal(r.status, 0, r.stderr);
    const argv = r.calls[0]!;
    assert.ok(argv[0]!.endsWith("oracle/dist/oracle/src/admin/token-labels.js"), argv[0]);
    assert.equal(argv[1], "market");
    assert.ok(valueOf(argv, "--config")?.endsWith("config/devnet.json"));
    assert.ok(valueOf(argv, "--idl")?.endsWith("target/idl/pow_markets.json"));
    assert.ok(valueOf(argv, "--records-dir")?.endsWith("admin-records/devnet"));
    assert.ok(isAbsolute(valueOf(argv, "--out-dir") ?? ""));
    assert.ok(valueOf(argv, "--out-dir")?.endsWith("app/public/brand/tokens"));
    assert.ok(isAbsolute(valueOf(argv, "--admin-key") ?? ""));
    assert.equal(argv.includes("--mint-authority-key"), false);
    assert.deepEqual(argv.slice(-2), ["--id", "0,1,2"]);
  });
  it("powusd: adds the powUSD mint-authority key; an explicit relative key becomes absolute", () => {
    const repo = fakeRepo({ dist: true });
    const r = repo.run(["powusd"]);
    assert.ok(valueOf(r.calls[0]!, "--mint-authority-key")?.endsWith("powusd-mint-authority.json"));
    const caller = join(repo.root, "work");
    mkdirSync(caller, { recursive: true });
    const r2 = repo.run(["powusd", "--mint-authority-key", "../k/m.json"], {}, caller);
    const v = valueOf(r2.calls[0]!, "--mint-authority-key");
    assert.equal(resolve(v ?? ""), join(repo.root, "k", "m.json"));
    assert.equal(r2.calls[0]!.filter((a) => a === "--mint-authority-key").length, 1);
  });
  it("a caller's --out-dir is used alone: no second fixed one is added", () => {
    const r = fakeRepo({ dist: true }).run(["market", "--id", "0", "--out-dir", "/somewhere/else"]);
    const argv = r.calls[0]!;
    assert.equal(argv.filter((a) => a === "--out-dir").length, 1);
    assert.equal(valueOf(argv, "--out-dir"), "/somewhere/else");
  });
  it("powusd --json-only passes no key flag", () => {
    const argv = fakeRepo({ dist: true }).run(["powusd", "--json-only"]).calls[0]!;
    assert.equal(argv[1], "powusd");
    assert.equal(argv.includes("--admin-key"), false);
    assert.equal(argv.includes("--mint-authority-key"), false);
  });
  it("create-market's wrapper adds --tokens-dir once, and not when the caller gave one", () => {
    const repo = fakeRepo({
      dist: true,
      script: "devnet-create-market.sh",
      js: "create-market.js",
    });
    const a = repo.run(["--resort", "X"]).calls[0]!;
    assert.equal(a.filter((x) => x === "--tokens-dir").length, 1);
    assert.ok(valueOf(a, "--tokens-dir")?.endsWith("app/public/brand/tokens"));
    const b = repo.run(["--tokens-dir", "/my/dir", "--resort", "X"]).calls[0]!;
    assert.equal(b.filter((x) => x === "--tokens-dir").length, 1);
    assert.equal(valueOf(b, "--tokens-dir"), "/my/dir");
  });
  it("--json-only opens no key: no key flag is passed at all", () => {
    const r = fakeRepo({ dist: true }).run(["market", "--id", "0", "--json-only"]);
    const argv = r.calls[0]!;
    assert.equal(argv.includes("--admin-key"), false);
    assert.equal(argv.includes("--mint-authority-key"), false);
  });
  it("the tool's exit code is the wrapper's exit code (0, 1, 2)", () => {
    const repo = fakeRepo({ dist: true });
    for (const code of ["0", "1", "2"])
      assert.equal(repo.run(["market", "--id", "0"], { NODE_EXIT: code }).status, Number(code));
  });
});
