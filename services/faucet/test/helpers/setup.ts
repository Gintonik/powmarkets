// Faucet integration helpers: a server against a local validator (through the RPC proxy), the
// claims table reader, and transaction inspection for the SOL top-up rules (S5b).
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  type VersionedTransaction,
} from "@solana/web3.js";
import { createServer, type FaucetServer } from "../../src/server.ts";
import { loadConfig } from "../../../common/src/config.ts";
import { createLogger } from "../../../common/src/log.ts";
import {
  ATA_PROGRAM_ID,
  COMPUTE_BUDGET_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "../../../common/test/helpers/env.ts";
import { ataOf } from "../../../common/test/helpers/program.ts";
import {
  decodeTxInstructions,
  txSigners,
  writeConfigFile,
  type CapturedLog,
} from "../../../common/test/helpers/misc.ts";
import { TestClock } from "./client.ts";

export interface FaucetKeys {
  admin: Keypair;
  mintAuthority: Keypair;
  faucetWallet: Keypair;
  mint: PublicKey;
}

export function writeFaucetConfig(
  dir: string,
  k: FaucetKeys,
  cluster = "localnet",
  name = "faucet-config.json",
  faucetWallet?: PublicKey,
): string {
  return writeConfigFile(
    dir,
    {
      cluster,
      powusdMint: k.mint,
      powusdMintAuthority: k.mintAuthority.publicKey,
      admin: k.admin.publicKey,
      oracleSigners: [Keypair.generate().publicKey],
      oracleThreshold: 1,
      ...(faucetWallet ? { faucetWallet } : {}),
    },
    name,
  );
}

export interface TestFaucet {
  server: FaucetServer;
  port: number;
  dbPath: string;
  clock: TestClock;
}

let n = 0;
export async function startTestFaucet(o: {
  rpcUrl: string;
  dir: string;
  configPath: string;
  mintAuthority: Keypair;
  faucetWallet: Keypair;
  dbPath?: string;
  clock?: TestClock;
  trustProxy?: boolean;
  confirmTimeoutMs?: number;
  log?: CapturedLog;
}): Promise<TestFaucet> {
  const dbPath = o.dbPath ?? join(o.dir, `faucet-${n++}.sqlite`);
  const clock = o.clock ?? new TestClock();
  const server = createServer({
    connection: new Connection(o.rpcUrl, "confirmed"),
    cluster: "localnet",
    config: loadConfig(o.configPath),
    mintAuthority: o.mintAuthority,
    faucetWallet: o.faucetWallet,
    dbPath,
    now: clock.now,
    trustProxy: o.trustProxy ?? true,
    logger: createLogger({ level: "debug", write: o.log?.write ?? (() => undefined) }),
    confirmTimeoutMs: o.confirmTimeoutMs ?? 30_000,
    sweepIntervalMs: 0,
  });
  const port = await server.listen(0);
  return { server, port, dbPath, clock };
}

export interface ClaimRow {
  id: number;
  wallet: string;
  ip: string;
  created_at: number;
  status: string;
  signature: string | null;
  last_valid_block_height: number | null;
  sol_sent_lamports: number;
  error: string | null;
}

export function claimRows(dbPath: string): ClaimRow[] {
  const db = new DatabaseSync(dbPath);
  try {
    return db.prepare("SELECT * FROM claims ORDER BY id").all() as unknown as ClaimRow[];
  } finally {
    db.close();
  }
}

export function rowsFor(dbPath: string, wallet: PublicKey): ClaimRow[] {
  return claimRows(dbPath).filter((r) => r.wallet === wallet.toBase58());
}

/**
 * The claim transaction must be exactly: CreateIdempotent(payer = faucet wallet, ATA(wallet, mint),
 * owner = wallet), MintToChecked(100_000_000, 6, authority = mint authority), and, only on a top-up,
 * SystemProgram.transfer(faucet wallet → wallet, 50_000_000). Compute Budget instructions are
 * ignored. Signers: faucet wallet (fee payer) and mint authority. Returns the top-up amount.
 */
export function assertClaimTransaction(
  tx: VersionedTransaction,
  k: { faucetWallet: PublicKey; mintAuthority: PublicKey; mint: PublicKey },
  wallet: PublicKey,
): number {
  const signers = txSigners(tx).map((s) => s.toBase58());
  assert.deepEqual(
    signers,
    [k.faucetWallet.toBase58(), k.mintAuthority.toBase58()],
    "fee payer = faucet wallet; second signer = mint authority",
  );
  const keys = tx.message.staticAccountKeys;
  const maIndex = keys.findIndex((x) => x.equals(k.mintAuthority));
  assert.equal(
    tx.message.isAccountWritable(maIndex),
    false,
    "the mint authority is never writable (pays nothing)",
  );
  assert.equal(tx.message.isAccountWritable(0), true, "fee payer (index 0) is a writable signer");
  const all = decodeTxInstructions(tx);
  const firstOther = all.findIndex((i) => !i.programId.equals(COMPUTE_BUDGET_PROGRAM_ID));
  assert.ok(
    all.slice(firstOther).every((i) => !i.programId.equals(COMPUTE_BUDGET_PROGRAM_ID)),
    "Compute Budget instructions may only come first",
  );
  const ixs = all.slice(firstOther);
  assert.ok(ixs.length === 2 || ixs.length === 3, `unexpected instruction count ${ixs.length}`);
  const [create, mintTo, transfer] = ixs;
  const ata = ataOf(wallet, k.mint);
  assert.ok(create!.programId.equals(ATA_PROGRAM_ID), "first: ATA program");
  assert.deepEqual([...create!.data], [1], "CreateIdempotent");
  assert.equal(
    create!.accounts[0]!.toBase58(),
    k.faucetWallet.toBase58(),
    "ATA rent payer = faucet wallet",
  );
  assert.equal(create!.accounts[1]!.toBase58(), ata.toBase58());
  assert.equal(create!.accounts[2]!.toBase58(), wallet.toBase58());
  assert.equal(create!.accounts[3]!.toBase58(), k.mint.toBase58());
  assert.ok(mintTo!.programId.equals(TOKEN_PROGRAM_ID), "second: SPL Token");
  assert.equal(mintTo!.data[0], 14, "MintToChecked");
  assert.equal(mintTo!.data.readBigUInt64LE(1), 100_000_000n);
  assert.equal(mintTo!.data[9], 6, "decimals 6");
  assert.equal(mintTo!.accounts[0]!.toBase58(), k.mint.toBase58());
  assert.equal(mintTo!.accounts[1]!.toBase58(), ata.toBase58());
  assert.equal(mintTo!.accounts[2]!.toBase58(), k.mintAuthority.toBase58());
  if (!transfer) return 0;
  assert.ok(transfer.programId.equals(SystemProgram.programId), "third: System program");
  assert.equal(transfer.data.readUInt32LE(0), 2, "Transfer");
  assert.equal(transfer.data.readBigUInt64LE(4), 50_000_000n);
  assert.equal(transfer.accounts[0]!.toBase58(), k.faucetWallet.toBase58());
  assert.equal(transfer.accounts[1]!.toBase58(), wallet.toBase58());
  return 50_000_000;
}

let ipCounter = 0;
/** A fresh documentation-range IPv4 address per call (for XFF with FAUCET_TRUST_PROXY). */
export function freshIp(): string {
  ipCounter++;
  return `203.0.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
}
