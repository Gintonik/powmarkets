// PDA and ATA derivations (SPEC §7 seeds; classic SPL Token associated token accounts, docs/webapp.md §5.3).
import { PublicKey } from "@solana/web3.js";

export const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const SYSTEM_PROGRAM = new PublicKey("11111111111111111111111111111111");
export const COMPUTE_BUDGET_PROGRAM = new PublicKey("ComputeBudget111111111111111111111111111111");

const enc = new TextEncoder();
const find = (seeds: Uint8Array[], program: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync(seeds, program)[0];

export function configPda(programId: PublicKey): PublicKey {
  return find([enc.encode("config")], programId);
}

export function feeVaultPda(programId: PublicKey): PublicKey {
  return find([enc.encode("fees")], programId);
}

export function marketPda(programId: PublicKey, marketId: bigint): PublicKey {
  const id = new Uint8Array(8);
  new DataView(id.buffer).setBigUint64(0, marketId, true);
  return find([enc.encode("market"), id], programId);
}

export function marketPdas(
  programId: PublicKey,
  market: PublicKey,
): {
  yesMint: PublicKey;
  noMint: PublicKey;
  lpMint: PublicKey;
  vault: PublicKey;
  poolYes: PublicKey;
  poolNo: PublicKey;
  lpLocked: PublicKey;
  bondEscrow: PublicKey;
} {
  const s = (name: string): PublicKey => find([enc.encode(name), market.toBytes()], programId);
  return {
    yesMint: s("yes"),
    noMint: s("no"),
    lpMint: s("lp"),
    vault: s("vault"),
    poolYes: s("pool_yes"),
    poolNo: s("pool_no"),
    lpLocked: s("lp_locked"),
    bondEscrow: s("bond"),
  };
}

export function ata(owner: PublicKey, mint: PublicKey): PublicKey {
  return find([owner.toBytes(), TOKEN_PROGRAM.toBytes(), mint.toBytes()], ATA_PROGRAM);
}
