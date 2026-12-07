// Keeper integration helpers: key files, config, notifier recorder, S1 checks on captured
// transactions, and a child-process runner for "two keepers at once".
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Connection, Keypair, PublicKey, type VersionedTransaction } from "@solana/web3.js";
import assert from "node:assert/strict";
import type { Alert, Notifier } from "../../src/notifier.ts";
import { createKeeper, type CycleSummary, type Keeper } from "../../src/keeper.ts";
import { createCoder, loadIdl } from "../../../common/src/idl.ts";
import { loadConfig } from "../../../common/src/config.ts";
import { createLogger, type Logger } from "../../../common/src/log.ts";
import type { ObservationSource } from "../../src/observation.ts";
import { NoneObservationSource } from "../../src/observation.ts";
import type { ReportSigner } from "../../src/signers.ts";
import {
  ATA_PROGRAM_ID,
  COMPUTE_BUDGET_PROGRAM_ID,
  ED25519_PROGRAM_ID,
  IDL_PATH,
  PROGRAM_ID,
} from "../../../common/test/helpers/env.ts";
import {
  decodeTxInstructions,
  txSigners,
  writeConfigFile,
  type CapturedLog,
} from "../../../common/test/helpers/misc.ts";
import { idlJson } from "../../../common/test/helpers/program.ts";
import type { World } from "../../../common/test/fixtures/world.ts";

export class RecordingNotifier implements Notifier {
  readonly alerts: Alert[] = [];
  async notify(a: Alert): Promise<void> {
    this.alerts.push(a);
    await Promise.resolve();
  }
  of(kind: string, market?: PublicKey): Alert[] {
    return this.alerts.filter(
      (a) => a.kind === kind && (market === undefined || a.market === market.toBase58()),
    );
  }
}

/** Notifier for child processes: one JSON line per alert appended to a shared file. */
export class FileNotifier implements Notifier {
  readonly path: string;
  constructor(path: string) {
    this.path = path;
  }
  async notify(a: Alert): Promise<void> {
    appendFileSync(
      this.path,
      `${JSON.stringify({ kind: a.kind, market: a.market ?? null, pid: process.pid })}\n`,
    );
    await Promise.resolve();
  }
}

export function readFileAlerts(
  path: string,
): { kind: string; market: string | null; pid: number }[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as { kind: string; market: string | null; pid: number });
}

export function writeWorldConfig(dir: string, world: World, cluster = "localnet"): string {
  return writeConfigFile(dir, {
    cluster,
    powusdMint: world.usdcMint,
    powusdMintAuthority: world.usdcMintAuthority,
    admin: world.admin,
    oracleSigners: world.oracleSigners,
    oracleThreshold: world.threshold,
  });
}

export interface KeeperOpts {
  rpcUrl: string;
  configPath: string;
  payer: Keypair;
  dbPath: string;
  notifier?: Notifier;
  observationSource?: ObservationSource;
  signers?: ReportSigner[];
  logger?: Logger;
  log?: CapturedLog;
  now?: () => number;
  cuPriceMicroLamports?: number;
}

export function makeKeeper(o: KeeperOpts): Keeper {
  const config = loadConfig(o.configPath);
  return createKeeper({
    connection: new Connection(o.rpcUrl, "confirmed"),
    config,
    coder: createCoder(loadIdl(IDL_PATH, PROGRAM_ID)),
    payer: o.payer,
    notifier: o.notifier ?? new RecordingNotifier(),
    observationSource: o.observationSource ?? new NoneObservationSource(),
    signers: o.signers ?? [],
    dbPath: o.dbPath,
    logger: o.logger ?? createLogger({ level: "debug", write: o.log?.write ?? (() => undefined) }),
    now: o.now,
    cuPriceMicroLamports: o.cuPriceMicroLamports ?? 0,
  });
}

const KEEPER_IXS = ["finalize", "void_market", "void_stale_dispute", "propose_resolution"];

/** S1: only allowlisted instructions, signed only by the keeper key. Returns the pow ix names. */
export function assertKeeperTransaction(tx: VersionedTransaction, keeper: PublicKey): string[] {
  const signers = txSigners(tx);
  assert.deepEqual(
    signers.map((s) => s.toBase58()),
    [keeper.toBase58()],
    "S1: the keeper key is the only signer and the fee payer",
  );
  assert.equal(tx.message.addressTableLookups.length, 0, "no address lookup tables");
  const allowed = [PROGRAM_ID, ED25519_PROGRAM_ID, COMPUTE_BUDGET_PROGRAM_ID, ATA_PROGRAM_ID].map(
    (p) => p.toBase58(),
  );
  const names: string[] = [];
  for (const ix of decodeTxInstructions(tx)) {
    assert.ok(
      allowed.includes(ix.programId.toBase58()),
      `S1: program ${ix.programId.toBase58()} not allowed`,
    );
    if (ix.programId.equals(ATA_PROGRAM_ID))
      assert.deepEqual([...ix.data], [1], "ATA CreateIdempotent only");
    if (ix.programId.equals(PROGRAM_ID)) {
      const found = idlJson.instructions.find((i) =>
        Buffer.from(i.discriminator).equals(ix.data.subarray(0, 8)),
      );
      assert.ok(
        found && KEEPER_IXS.includes(found.name),
        `S1: pow instruction ${found?.name ?? "?"} not allowed`,
      );
      names.push(found.name);
    }
  }
  assert.equal(names.length, 1, "exactly one program instruction per transaction");
  return names;
}

/** Per-market summary of a cycle. */
export function resultsFor(summary: CycleSummary, market: PublicKey): string[] {
  return summary.actions
    .filter((a) => a.market === market.toBase58())
    .map((a) => `${a.action}:${a.result}`);
}

// ---------------------------------------------------------------- child processes

const here = fileURLToPath(new URL(".", import.meta.url));
export const CHILD_SCRIPT = join(here, "child-keeper.ts");

export interface ChildRun {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  summary: Record<string, unknown> | null;
}

/** Runs one keeper cycle in a separate Node process (see child-keeper.ts for the arguments). */
export function runChildKeeper(
  args: Record<string, string>,
  opts: { killWhenFileExists?: string } = {},
): Promise<ChildRun> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CHILD_SCRIPT, JSON.stringify(args)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    let timer: NodeJS.Timeout | undefined;
    if (opts.killWhenFileExists) {
      const marker = opts.killWhenFileExists;
      timer = setInterval(() => {
        if (existsSync(marker)) child.kill("SIGKILL");
      }, 20);
    }
    child.on("exit", (code, signal) => {
      if (timer) clearInterval(timer);
      let summary: Record<string, unknown> | null = null;
      const line = stdout.split("\n").find((l) => l.startsWith("SUMMARY "));
      if (line) summary = JSON.parse(line.slice("SUMMARY ".length)) as Record<string, unknown>;
      resolve({ code, signal, stdout, stderr, summary });
    });
  });
}
