// The allowlisted transaction builder (docs/services.md §2.1). Nothing else is built or encoded here.
import {
  ComputeBudgetProgram,
  PublicKey,
  TransactionInstruction,
  type AccountMeta,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import type { PowCoder } from "../../common/src/idl.ts";
import { buildEd25519Instruction } from "./ed25519.ts";
import { REPORT_LEN } from "./report.ts";

export const KEEPER_INSTRUCTIONS = [
  "finalize",
  "void_market",
  "void_stale_dispute",
  "propose_resolution",
] as const;

export interface TxContext {
  coder: PowCoder;
  payer: PublicKey;
  cuPriceMicroLamports?: number;
}

const INSTRUCTIONS_SYSVAR = new PublicKey("Sysvar1nstructions1111111111111111111111111");

function programIdOf(ctx: TxContext): PublicKey {
  return ctx.coder.programId;
}

function meta(pubkey: PublicKey, isSigner: boolean, isWritable: boolean): AccountMeta {
  return { pubkey, isSigner, isWritable };
}

function prefix(ctx: TxContext): TransactionInstruction[] {
  const p = ctx.cuPriceMicroLamports ?? 0;
  return p > 0 ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: p })] : [];
}

function configPda(programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("config")], programId)[0];
}

function feeVaultPda(programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("fees")], programId)[0];
}

function bondPda(programId: PublicKey, market: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("bond"), market.toBuffer()], programId)[0];
}

function ix(
  ctx: TxContext,
  name: (typeof KEEPER_INSTRUCTIONS)[number],
  keys: AccountMeta[],
  args: Record<string, unknown> = {},
): TransactionInstruction {
  return new TransactionInstruction({
    programId: programIdOf(ctx),
    keys,
    data: Buffer.from(ctx.coder.encodeInstruction(name, args)),
  });
}

export function buildFinalizeIxs(ctx: TxContext, market: PublicKey): TransactionInstruction[] {
  return [...prefix(ctx), ix(ctx, "finalize", [meta(market, false, true)])];
}

export function buildVoidMarketIxs(ctx: TxContext, market: PublicKey): TransactionInstruction[] {
  return [
    ...prefix(ctx),
    ix(ctx, "void_market", [meta(ctx.payer, true, false), meta(market, false, true)]),
  ];
}

/**
 * SPEC §7.5 (v0.13): the ruling timeout passed with no ruling, so the proposed result stands and the
 * bond goes to the treasury (fee vault). No disputer account and no ATA creation any more.
 */
export function buildVoidStaleDisputeIxs(
  ctx: TxContext,
  market: PublicKey,
): TransactionInstruction[] {
  const programId = programIdOf(ctx);
  return [
    ...prefix(ctx),
    ix(ctx, "void_stale_dispute", [
      meta(ctx.payer, true, false),
      meta(configPda(programId), false, false),
      meta(market, false, true),
      meta(bondPda(programId, market), false, true),
      meta(feeVaultPda(programId), false, true),
      meta(TOKEN_PROGRAM_ID, false, false),
    ]),
  ];
}

export function buildProposeIxs(
  ctx: TxContext,
  a: {
    market: PublicKey;
    report: Uint8Array;
    signatures: { publicKey: PublicKey; signature: Uint8Array }[];
  },
): TransactionInstruction[] {
  if (a.report.length !== REPORT_LEN) throw new Error("propose: report must be 175 bytes");
  const outcome = a.report[122];
  if (outcome !== 0 && outcome !== 1) throw new Error("propose: outcome must be YES or NO");
  const programId = programIdOf(ctx);
  return [
    ...prefix(ctx),
    buildEd25519Instruction(a.signatures, a.report),
    ix(
      ctx,
      "propose_resolution",
      [
        meta(ctx.payer, true, false),
        meta(configPda(programId), false, false),
        meta(a.market, false, true),
        meta(INSTRUCTIONS_SYSVAR, false, false),
      ],
      { report: Array.from(a.report) },
    ),
  ];
}
