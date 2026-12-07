// solana-test-validator harness (docs/services.md §7): free ports, a temp ledger, the program
// loaded at its ID from target/deploy (read-only), `--account` preloads, and teardown that always
// runs (after() hooks plus a process-exit kill). Localnet only: the RPC URL is always 127.0.0.1.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Connection, PublicKey } from "@solana/web3.js";
import { CLOCK_SYSVAR_ID, PROGRAM_ID, PROGRAM_SO, SOLANA_BIN } from "./env.ts";
import { freePortRun } from "./ports.ts";
import { makeTmpDir } from "./tmp.ts";
import { writeAccountFiles, type AccountFixture } from "../fixtures/builder.ts";

export interface ValidatorOptions {
  accounts?: AccountFixture[];
  /** Load the program with `--upgradeable-program … <authority>` instead of `--bpf-program`. */
  upgradeAuthority?: PublicKey;
  /** Wall-clock time (unix s) the fixtures were built for; the chain clock must be within 30 s. */
  t0?: bigint;
  label?: string;
}

export interface TestValidator {
  rpcUrl: string;
  wsUrl: string;
  rpcPort: number;
  connection: Connection;
  dir: string;
  ledgerDir: string;
  chainNow(): Promise<bigint>;
  waitForChainTime(t: bigint, timeoutMs?: number): Promise<bigint>;
  stop(): Promise<void>;
}

const live = new Set<ChildProcess>();
process.on("exit", () => {
  for (const c of live) c.kill("SIGKILL");
});
// A killed test run must not leave a validator (and its ledger) behind: kill the children, then exit.
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(sig, () => {
    for (const c of live) c.kill("SIGKILL");
    process.exit(128);
  });

export async function readChainClock(connection: Connection): Promise<bigint> {
  const info = await connection.getAccountInfo(CLOCK_SYSVAR_ID, "confirmed");
  if (!info) throw new Error("no Clock sysvar");
  return info.data.readBigInt64LE(32);
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

async function startOnce(opts: ValidatorOptions): Promise<TestValidator> {
  const dir = makeTmpDir(opts.label ?? "validator");
  const ledgerDir = join(dir, "ledger");
  const acctDir = join(dir, "accounts");
  mkdirSync(acctDir);
  const base = await freePortRun(80);
  const rpcPort = base;
  const args = [
    "--reset",
    "--quiet",
    "--limit-ledger-size",
    "50000000",
    "--ledger",
    ledgerDir,
    "--bind-address",
    "127.0.0.1",
    "--rpc-port",
    String(rpcPort),
    "--faucet-port",
    String(base + 2),
    "--gossip-port",
    String(base + 3),
    "--dynamic-port-range",
    `${base + 10}-${base + 79}`,
  ];
  if (opts.upgradeAuthority) {
    args.push(
      "--upgradeable-program",
      PROGRAM_ID.toBase58(),
      PROGRAM_SO,
      opts.upgradeAuthority.toBase58(),
    );
  } else {
    args.push("--bpf-program", PROGRAM_ID.toBase58(), PROGRAM_SO);
  }
  for (const f of writeAccountFiles(acctDir, opts.accounts ?? [])) {
    args.push("--account", f.address, f.path);
  }
  const child = spawn(join(SOLANA_BIN, "solana-test-validator"), args, {
    cwd: dir,
    stdio: ["ignore", "pipe", "pipe"],
  });
  live.add(child);
  let output = "";
  child.stdout.on("data", (d: Buffer) => (output += d.toString()));
  child.stderr.on("data", (d: Buffer) => (output += d.toString()));
  const proc = { exited: false };
  const isExited = (): boolean => proc.exited;
  child.on("exit", () => {
    proc.exited = true;
    live.delete(child);
  });

  const rpcUrl = `http://127.0.0.1:${rpcPort}`;
  const wsUrl = `ws://127.0.0.1:${rpcPort + 1}`;
  const connection = new Connection(rpcUrl, { commitment: "confirmed", wsEndpoint: wsUrl });

  const stop = async (): Promise<void> => {
    if (isExited()) return;
    child.kill("SIGTERM");
    for (let i = 0; i < 50 && !isExited(); i++) await sleep(100);
    if (!isExited()) child.kill("SIGKILL");
    for (let i = 0; i < 50 && !isExited(); i++) await sleep(100);
  };

  const deadline = Date.now() + 90_000;
  for (;;) {
    if (proc.exited) {
      const log = existsSync(join(ledgerDir, "validator.log"))
        ? readFileSync(join(ledgerDir, "validator.log"), "utf8").slice(-3000)
        : "";
      throw new Error(`solana-test-validator exited early:\n${output}\n${log}`);
    }
    if (Date.now() > deadline) {
      await stop();
      throw new Error(`solana-test-validator did not become ready:\n${output}`);
    }
    try {
      const slot = await connection.getSlot("confirmed");
      if (slot > 0) {
        const prog = await connection.getAccountInfo(PROGRAM_ID, "confirmed");
        if (prog?.executable) break;
      }
    } catch {
      // not up yet
    }
    await sleep(250);
  }

  const v: TestValidator = {
    rpcUrl,
    wsUrl,
    rpcPort,
    connection,
    dir,
    ledgerDir,
    chainNow: () => readChainClock(connection),
    async waitForChainTime(t, timeoutMs = 120_000) {
      const end = Date.now() + timeoutMs;
      for (;;) {
        const now = await readChainClock(connection);
        if (now >= t) return now;
        if (Date.now() > end) throw new Error(`chain clock ${now} did not reach ${t}`);
        await sleep(500);
      }
    },
    stop,
  };

  if (opts.t0 !== undefined) {
    const chainNow = await v.chainNow();
    const drift = chainNow - opts.t0;
    if (drift > 30n || drift < -30n) {
      await stop();
      throw new Error(`|chain_now - T0| = ${drift} s > 30 s (chain ${chainNow}, T0 ${opts.t0})`);
    }
  }
  return v;
}

/** Starts a validator; retries on a port clash. */
export async function startValidator(opts: ValidatorOptions = {}): Promise<TestValidator> {
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await startOnce(opts);
    } catch (e) {
      last = e;
      if (e instanceof Error && e.message.startsWith("|chain_now")) throw e;
    }
  }
  throw last;
}

export function nowSeconds(): bigint {
  return BigInt(Math.floor(Date.now() / 1000));
}
