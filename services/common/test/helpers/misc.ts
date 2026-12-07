// Log capture, config files and chain helpers for tests.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  Transaction,
  sendAndConfirmTransaction,
  type Keypair,
  type TransactionInstruction,
  type VersionedTransaction,
} from "@solana/web3.js";
import { PROGRAM_ID } from "./env.ts";

// ---------------------------------------------------------------- logs

export interface CapturedLog {
  lines: string[];
  write: (line: string) => void;
  /** Parsed JSON lines. Throws if any line is not one JSON object (the spec requires JSON lines). */
  records(): Record<string, unknown>[];
  byMsg(msg: string): Record<string, unknown>[];
}

export function captureLog(): CapturedLog {
  const lines: string[] = [];
  const c: CapturedLog = {
    lines,
    write: (line: string) => {
      for (const l of line.split("\n")) if (l.trim() !== "") lines.push(l);
    },
    records: () =>
      lines.map((l) => {
        const v = JSON.parse(l) as unknown;
        if (typeof v !== "object" || v === null || Array.isArray(v))
          throw new Error(`log line is not a JSON object: ${l}`);
        return v as Record<string, unknown>;
      }),
    byMsg: (msg: string) => c.records().filter((r) => r.msg === msg),
  };
  return c;
}

// ---------------------------------------------------------------- config file

export interface ConfigFile {
  cluster: string;
  programId?: PublicKey;
  powusdMint: PublicKey;
  powusdMintAuthority: PublicKey;
  admin: PublicKey;
  oracleSigners: PublicKey[];
  oracleThreshold: number;
  /** Optional public key of the faucet wallet (docs/services.md §1). */
  faucetWallet?: PublicKey;
  /** Optional public key of the keeper fee payer (review-1 D14). */
  keeper?: PublicKey;
}

/** Same format as config/devnet.json (all values strings, signers comma-separated). */
export function configJson(c: ConfigFile): Record<string, string> {
  return {
    admin: c.admin.toBase58(),
    cluster: c.cluster,
    oracleSigners: c.oracleSigners.map((s) => s.toBase58()).join(","),
    oracleThreshold: String(c.oracleThreshold),
    powusdMint: c.powusdMint.toBase58(),
    powusdMintAuthority: c.powusdMintAuthority.toBase58(),
    programId: (c.programId ?? PROGRAM_ID).toBase58(),
    ...(c.faucetWallet ? { faucetWallet: c.faucetWallet.toBase58() } : {}),
    ...(c.keeper ? { keeper: c.keeper.toBase58() } : {}),
  };
}

export function writeConfigFile(dir: string, c: ConfigFile, name = "localnet.json"): string {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(configJson(c), null, 2));
  return path;
}

export function writeJson(dir: string, name: string, value: unknown): string {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(value, null, 2));
  return path;
}

// ---------------------------------------------------------------- chain

/** Thrown by `send` when the transaction was rejected; carries the program logs. */
export class TxFailed extends Error {
  readonly logs: string[];
  readonly err: unknown;
  constructor(message: string, logs: string[], err: unknown) {
    super(message);
    this.logs = logs;
    this.err = err;
  }
}

/**
 * Signs, sends (preflight on) and confirms by polling getSignatureStatuses, so tests never open a
 * WebSocket (a web3.js WebSocket keeps reconnecting after the validator is stopped).
 */
export async function send(
  connection: Connection,
  ixs: TransactionInstruction[],
  signers: Keypair[],
  computeUnits = 400_000,
): Promise<string> {
  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnits }),
    ...ixs,
  );
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = signers[0]!.publicKey;
  tx.sign(...signers);
  let sig: string;
  try {
    sig = await connection.sendRawTransaction(tx.serialize(), { preflightCommitment: "confirmed" });
  } catch (e) {
    const logs = (e as { logs?: string[] }).logs ?? [];
    throw new TxFailed(
      `${String(e instanceof Error ? e.message : e)}\n${logs.join("\n")}`,
      logs,
      e,
    );
  }
  for (;;) {
    const st = (await connection.getSignatureStatuses([sig])).value[0];
    if (st?.err) {
      const t = await connection.getTransaction(sig, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      const logs = t?.meta?.logMessages ?? [];
      throw new TxFailed(`transaction ${sig} failed: ${JSON.stringify(st.err)}`, logs, st.err);
    }
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized"))
      return sig;
    if ((await connection.getBlockHeight("confirmed")) > lastValidBlockHeight)
      throw new TxFailed(`transaction ${sig} expired`, [], null);
    await sleep(200);
  }
}

/** Legacy helper kept for callers that want web3's own confirmation. */
export const sendAndConfirm = sendAndConfirmTransaction;

/** Sends and returns the error (or null on success). */
export async function trySend(
  connection: Connection,
  ixs: TransactionInstruction[],
  signers: Keypair[],
): Promise<unknown> {
  try {
    await send(connection, ixs, signers);
    return null;
  } catch (e) {
    return e;
  }
}

export async function tokenBalance(
  connection: Connection,
  account: PublicKey,
): Promise<bigint | null> {
  const info = await connection.getAccountInfo(account, "confirmed");
  if (!info) return null;
  return info.data.readBigUInt64LE(64);
}

export async function lamports(connection: Connection, account: PublicKey): Promise<number> {
  return connection.getBalance(account, "confirmed");
}

export async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

export async function waitFor<T>(
  what: string,
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 60_000,
  stepMs = 250,
): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== null && v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(stepMs);
  }
}

/** Top-level instructions of a (legacy or v0) transaction as program id + data + account keys. */
export function decodeTxInstructions(
  tx: VersionedTransaction,
): { programId: PublicKey; data: Buffer; accounts: PublicKey[] }[] {
  const msg = tx.message;
  const keys = msg.staticAccountKeys;
  return msg.compiledInstructions.map((ix) => {
    const programId = keys[ix.programIdIndex];
    if (!programId)
      throw new Error("program id index out of range (lookup tables are not expected)");
    return {
      programId,
      data: Buffer.from(ix.data),
      accounts: ix.accountKeyIndexes.map((i) => {
        const k = keys[i];
        if (!k) throw new Error("account index out of range");
        return k;
      }),
    };
  });
}

/** Signers of a transaction: the first `numRequiredSignatures` static keys. */
export function txSigners(tx: VersionedTransaction): PublicKey[] {
  return tx.message.staticAccountKeys.slice(0, tx.message.header.numRequiredSignatures);
}

export function bigintReplacer(_k: string, v: unknown): unknown {
  return typeof v === "bigint" ? v.toString() : v;
}

/**
 * Teardown that always runs every step (e.g. stops the validator even when the service under test
 * was never created), then rethrows the first real failure.
 */
export async function safely(...steps: (() => unknown)[]): Promise<void> {
  let first: unknown = null;
  for (const step of steps) {
    try {
      await step();
    } catch (e) {
      first ??= e;
    }
  }
  if (first !== null) throw first instanceof Error ? first : new Error(JSON.stringify(first));
}
