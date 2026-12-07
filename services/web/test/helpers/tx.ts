// Raw transactions for the /api/rpc program filter (docs/webapp.md §3.6, W3). Unsigned (zero
// signatures): the proxy checks programs, sizes and lookup tables, never signatures.
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferInstruction,
} from "@solana/spl-token";
import { PROGRAM_ID } from "../../../common/test/helpers/env.ts";
import { USDC_MINT } from "./web.ts";

export const USER = Keypair.generate();
const BLOCKHASH = "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi";

export function powIx(extraData = 0): TransactionInstruction {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [{ pubkey: USER.publicKey, isSigner: true, isWritable: true }],
    data: Buffer.alloc(16 + extraData, 1),
  });
}
export function ataIx(): TransactionInstruction {
  const ata = PublicKey.findProgramAddressSync(
    [
      USER.publicKey.toBuffer(),
      new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA").toBuffer(),
      USDC_MINT.toBuffer(),
    ],
    new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"),
  )[0];
  return createAssociatedTokenAccountIdempotentInstruction(
    USER.publicKey,
    ata,
    USER.publicKey,
    USDC_MINT,
  );
}
export function cuIx(): TransactionInstruction {
  return ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 });
}
export function systemIx(): TransactionInstruction {
  return SystemProgram.transfer({
    fromPubkey: USER.publicKey,
    toPubkey: Keypair.generate().publicKey,
    lamports: 1,
  });
}
export function tokenIx(): TransactionInstruction {
  return createTransferInstruction(
    Keypair.generate().publicKey,
    Keypair.generate().publicKey,
    USER.publicKey,
    1n,
  );
}

export function legacyTx(ixs: TransactionInstruction[]): string {
  const tx = new Transaction();
  tx.add(...ixs);
  tx.recentBlockhash = BLOCKHASH;
  tx.feePayer = USER.publicKey;
  return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
}

export function v0Tx(ixs: TransactionInstruction[], lookup?: PublicKey[]): string {
  const tables = lookup
    ? [
        new AddressLookupTableAccount({
          key: Keypair.generate().publicKey,
          state: {
            deactivationSlot: BigInt("18446744073709551615"),
            lastExtendedSlot: 0,
            lastExtendedSlotStartIndex: 0,
            addresses: lookup,
          },
        }),
      ]
    : [];
  const msg = new TransactionMessage({
    payerKey: USER.publicKey,
    recentBlockhash: BLOCKHASH,
    instructions: ixs,
  }).compileToV0Message(tables);
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64");
}

/** base64 of a legacy message only (for getFeeForMessage). */
export function messageB64(ixs: TransactionInstruction[]): string {
  const tx = new Transaction();
  tx.add(...ixs);
  tx.recentBlockhash = BLOCKHASH;
  tx.feePayer = USER.publicKey;
  return tx.serializeMessage().toString("base64");
}
