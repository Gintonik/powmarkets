// The Solana libraries the admin tools need, taken from the services package so that exactly one
// copy of each is loaded (the services code, the test harness and these tools then share classes).
// The oracle package has no @solana dependency of its own (docs/oracle.md §18.2). A deployed build
// must either keep services/node_modules beside oracle/ or give oracle/ the same pinned packages.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type * as Web3 from "../../../services/node_modules/@solana/web3.js/lib/index.d.ts";
import type * as Spl from "../../../services/node_modules/@solana/spl-token/lib/types/index.d.ts";

/** The first directory above this file that holds services/package.json (from src/ or from dist/). */
function servicesPackageJson(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const candidate = join(dir, "services", "package.json");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir)
      throw new Error("the services package was not found above oracle/src/admin");
    dir = parent;
  }
}

const requireFromServices = createRequire(servicesPackageJson());

const web3 = requireFromServices("@solana/web3.js") as typeof Web3;
const spl = requireFromServices("@solana/spl-token") as typeof Spl;
const bnLib = requireFromServices("bn.js") as new (value: string, base?: number) => unknown;

export const PublicKey = web3.PublicKey;
export type PublicKey = Web3.PublicKey;
export const Keypair = web3.Keypair;
export type Keypair = Web3.Keypair;
export const Connection = web3.Connection;
export type Connection = Web3.Connection;
export const Transaction = web3.Transaction;
export const TransactionInstruction = web3.TransactionInstruction;
export type TransactionInstruction = Web3.TransactionInstruction;
export const SendTransactionError = web3.SendTransactionError;
export const ComputeBudgetProgram = web3.ComputeBudgetProgram;
export const SystemProgram = web3.SystemProgram;

export const TOKEN_PROGRAM_ID = spl.TOKEN_PROGRAM_ID;
export const ASSOCIATED_TOKEN_PROGRAM_ID = spl.ASSOCIATED_TOKEN_PROGRAM_ID;
export const getAssociatedTokenAddressSync = spl.getAssociatedTokenAddressSync;
export const createAssociatedTokenAccountIdempotentInstruction =
  spl.createAssociatedTokenAccountIdempotentInstruction;

/** A big number as the Anchor Borsh coder wants it for u64 / i64 arguments. */
export function bn(v: bigint): unknown {
  return new bnLib(v.toString(), 10);
}
