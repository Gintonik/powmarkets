// docs/oracle.md §18.3 "Wrappers", O20: scripts/devnet-create-market.sh and
// scripts/devnet-settle-manual.sh refuse `--yes` (on devnet a person always types yes), refuse a
// missing oracle/dist, run behind scripts/devnet/lib.sh (devnet guard), and pass the fixed devnet
// flags plus the operator's flags. Run in a temp copy of the repo layout with a `node` stub on PATH;
// the real repo's .env, keys/ and network are never used.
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

type Tool = "create-market" | "settle-manual";

function fakeRepo(o: { dist: boolean; realLib?: boolean; rpcUrl?: string }): {
  root: string;
  run(
    tool: Tool,
    args: string[],
    env?: Record<string, string>,
    cwd?: string,
  ): {
    status: number | null;
    stderr: string;
    stdout: string;
    calls: string[][];
    cwd: string;
  };
} {
  const root = makeTmpDir("admin-wrappers");
  mkdirSync(join(root, "scripts", "devnet"), { recursive: true });
  for (const t of ["create-market", "settle-manual"]) {
    const src = join(REPO_ROOT, "scripts", `devnet-${t}.sh`);
    assert.ok(existsSync(src), `scripts/devnet-${t}.sh exists`);
    copyFileSync(src, join(root, "scripts", `devnet-${t}.sh`));
    chmodSync(join(root, "scripts", `devnet-${t}.sh`), 0o755);
  }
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
    writeFileSync(join(d, "create-market.js"), "");
    writeFileSync(join(d, "settle-manual.js"), "");
  } else {
    mkdirSync(join(root, "oracle"), { recursive: true });
  }
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "node"), NODE_STUB);
  chmodSync(join(bin, "node"), 0o755);
  return {
    root,
    run(tool, args, env = {}, cwd = root) {
      const callsPath = join(root, `node-calls-${Date.now()}-${Math.random()}.txt`);
      const r = spawnSync("bash", [join(root, "scripts", `devnet-${tool}.sh`), ...args], {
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
      return { status: r.status, stderr: r.stderr, stdout: r.stdout, calls, cwd };
    },
  };
}

/** R14: the operator's flags with relative --evidence/--oracle-key/--fee-payer/--admin-key made absolute from cwd. */
function absolutized(flags: string[], cwd: string): string[] {
  return flags.map((f, i) =>
    i > 0 &&
    ["--evidence", "--oracle-key", "--fee-payer", "--admin-key"].includes(flags[i - 1]!) &&
    !f.startsWith("/")
      ? join(cwd, f)
      : f,
  );
}

/** The value following `flag` in argv. */
function valueOf(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}

const CREATE_FLAGS = [
  "--source",
  "7",
  "--resort",
  "Les Marécottes",
  "--window-start",
  "2026-12-03 07:00",
  "--window-end",
  "2026-12-06 07:00",
  "--threshold-mm",
  "250",
  "--market-id",
  "next",
  "--opening-p-bps",
  "5000",
  "--low-confidence",
  "false",
  "--seed",
  "100000000",
  "--dry-run",
];
const SETTLE_FLAGS = [
  "--market",
  "11111111111111111111111111111111",
  "--day",
  "2026-12-04=12.5cm",
  "--evidence",
  "saved/page one.html",
  "--oracle-key",
  "keys/oracle-1.json",
  "--oracle-key",
  "keys/oracle-2.json",
  "--fee-payer",
  "keys/keeper.json",
];

describe("scripts/devnet-{create-market,settle-manual}.sh (§18.3 wrappers)", () => {
  for (const tool of ["create-market", "settle-manual"] as const) {
    const flags = tool === "create-market" ? CREATE_FLAGS : SETTLE_FLAGS;
    it(`${tool}: --yes is refused and the tool never runs`, () => {
      const repo = fakeRepo({ dist: true });
      for (const args of [
        [...flags, "--yes"],
        ["--yes", ...flags],
        [...flags.filter((f) => f !== "--dry-run"), "--yes"],
      ]) {
        const r = repo.run(tool, args);
        assert.equal(r.status, 2, `R13: ${args.join(" ")}\n${r.stderr}`);
        assert.equal(r.calls.length, 0, "node was run");
      }
    });
    it(`${tool}: a missing oracle/dist is refused with the build hint`, () => {
      const r = fakeRepo({ dist: false }).run(tool, flags);
      assert.equal(r.status, 2, "R13: a wrapper refusal exits 2");
      assert.ok(
        `${r.stderr}${r.stdout}`.includes(
          "run: cd services && npm ci && cd ../oracle && npm ci && npm run build",
        ),
        r.stderr,
      );
      assert.equal(r.calls.length, 0);
    });
    it(`${tool}: a non-devnet RPC_URL is refused by lib.sh before the tool runs`, () => {
      for (const url of ["http://127.0.0.1:9", "https://api.mainnet-beta.solana.com"]) {
        const r = fakeRepo({ dist: true, realLib: true, rpcUrl: url }).run(tool, flags);
        assert.notEqual(r.status, 0, url);
        assert.ok(r.stderr.includes("devnet"), r.stderr);
        assert.equal(r.calls.length, 0, url);
      }
    });
    it(`${tool}: runs the built tool with the fixed devnet flags, then the operator's flags unchanged`, () => {
      const r = fakeRepo({ dist: true }).run(tool, flags);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.calls.length, 1);
      const argv = r.calls[0]!;
      assert.ok(argv[0]!.endsWith(`oracle/dist/oracle/src/admin/${tool}.js`), argv[0]);
      assert.ok(valueOf(argv, "--config")?.endsWith("config/devnet.json"), argv.join(" "));
      assert.ok(valueOf(argv, "--idl")?.endsWith("target/idl/pow_markets.json"), argv.join(" "));
      assert.ok(valueOf(argv, "--records-dir")?.endsWith("admin-records/devnet"), argv.join(" "));
      const tail = argv.slice(argv.length - flags.length);
      assert.deepEqual(
        tail,
        absolutized(flags, r.cwd),
        "operator flags passed last (spaces and UTF-8 kept; R14 path flags made absolute)",
      );
      if (tool === "create-market") {
        assert.ok(valueOf(argv, "--admin-key")?.endsWith("keys/dev-wallet.json"), argv.join(" "));
      } else {
        assert.equal(argv.filter((a) => a === "--admin-key").length, 0);
        assert.equal(argv.filter((a) => a === "--oracle-key").length, 2, "only the operator's two");
        assert.equal(argv.filter((a) => a === "--fee-payer").length, 1);
      }
    });
    if (tool === "settle-manual")
      it(`${tool}: R14 relative evidence and key paths are made absolute from the caller's directory`, () => {
        const repo = fakeRepo({ dist: true });
        const caller = join(repo.root, "work", "sub dir");
        mkdirSync(caller, { recursive: true });
        const args = [
          "--market",
          "11111111111111111111111111111111",
          "--day",
          "2026-12-04=12.5cm",
          "--evidence",
          "saved/page one.html",
          "--evidence",
          "/abs/already.csv",
          "--oracle-key",
          "../k/oracle-1.json",
          "--oracle-key",
          "k2.json",
          "--fee-payer",
          "./keeper.json",
        ];
        const r = repo.run(tool, args, {}, caller);
        assert.equal(r.status, 0, r.stderr);
        const argv = r.calls[0]!;
        const tail = argv.slice(argv.length - args.length);
        const abs = (v: string | undefined) => {
          assert.ok(v !== undefined && isAbsolute(v), `not absolute: ${String(v)}`);
          return resolve(v);
        };
        assert.equal(abs(valueOf(tail, "--evidence")), join(caller, "saved/page one.html"));
        assert.ok(tail.includes("/abs/already.csv"));
        assert.deepEqual(tail.filter((_, i) => tail[i - 1] === "--oracle-key").map(abs), [
          join(repo.root, "work", "k", "oracle-1.json"),
          join(caller, "k2.json"),
        ]);
        assert.equal(abs(valueOf(tail, "--fee-payer")), join(caller, "keeper.json"));
        assert.equal(valueOf(tail, "--day"), "2026-12-04=12.5cm");
      });
    it(`${tool}: the tool's exit code is the wrapper's exit code`, () => {
      const repo = fakeRepo({ dist: true });
      for (const code of ["1", "2"]) {
        const r = repo.run(tool, flags, { NODE_EXIT: code });
        assert.equal(r.status, Number(code));
      }
    });
  }
});
