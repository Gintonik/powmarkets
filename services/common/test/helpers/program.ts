// Test-side, independent encoders for the pow_markets program, built only from the IDL and SPEC
// (§5.1 report, §5.1 ed25519 layout, §7 seeds). Service code is never imported here, so the
// harness and the golden checks work before the services exist, and they act as the reference
// the service encoders are compared against.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import anchor, { type Idl } from "@anchor-lang/core";

const { BorshCoder, BN } = anchor;
type BN = InstanceType<typeof BN>;
import {
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  type AccountMeta,
  type Keypair,
} from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { ed25519 } from "@noble/curves/ed25519";
import {
  BPF_UPGRADEABLE_LOADER_ID,
  ED25519_PROGRAM_ID,
  IDL_PATH,
  INSTRUCTIONS_SYSVAR_ID,
  PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "./env.ts";

export interface IdlJson {
  address: string;
  instructions: {
    name: string;
    discriminator: number[];
    accounts: { name: string; writable?: boolean; signer?: boolean; address?: string }[];
    args: unknown[];
  }[];
  accounts: { name: string; discriminator: number[] }[];
  errors: { code: number; name: string; msg?: string }[];
}

export function readIdlJson(path = IDL_PATH): IdlJson {
  return JSON.parse(readFileSync(path, "utf8")) as IdlJson;
}

export const idlJson: IdlJson = readIdlJson();
export const testCoder = new BorshCoder(idlJson as unknown as Idl);

export function ixDiscriminator(name: string): Buffer {
  const ix = idlJson.instructions.find((i) => i.name === name);
  if (!ix) throw new Error(`no instruction ${name} in IDL`);
  return Buffer.from(ix.discriminator);
}

export function accountDiscriminator(name: "Config" | "Market"): Buffer {
  const a = idlJson.accounts.find((x) => x.name === name);
  if (!a) throw new Error(`no account ${name} in IDL`);
  return Buffer.from(a.discriminator);
}

export function errorCode(name: string): number {
  const e = idlJson.errors.find((x) => x.name === name);
  if (!e) throw new Error(`no error ${name} in IDL`);
  return e.code;
}

export function idlAccounts(name: string): IdlJson["instructions"][number]["accounts"] {
  const ix = idlJson.instructions.find((i) => i.name === name);
  if (!ix) throw new Error(`no instruction ${name} in IDL`);
  return ix.accounts;
}

// ---------------------------------------------------------------- PDAs (SPEC §7)

function pda(seeds: (Buffer | Uint8Array)[], programId = PROGRAM_ID): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(seeds, programId);
}

export function u64le(v: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
}

export const pdas = {
  config: (pid = PROGRAM_ID) => pda([Buffer.from("config")], pid),
  feeVault: (pid = PROGRAM_ID) => pda([Buffer.from("fees")], pid),
  market: (id: bigint, pid = PROGRAM_ID) => pda([Buffer.from("market"), u64le(id)], pid),
  yesMint: (m: PublicKey, pid = PROGRAM_ID) => pda([Buffer.from("yes"), m.toBuffer()], pid),
  noMint: (m: PublicKey, pid = PROGRAM_ID) => pda([Buffer.from("no"), m.toBuffer()], pid),
  lpMint: (m: PublicKey, pid = PROGRAM_ID) => pda([Buffer.from("lp"), m.toBuffer()], pid),
  vault: (m: PublicKey, pid = PROGRAM_ID) => pda([Buffer.from("vault"), m.toBuffer()], pid),
  poolYes: (m: PublicKey, pid = PROGRAM_ID) => pda([Buffer.from("pool_yes"), m.toBuffer()], pid),
  poolNo: (m: PublicKey, pid = PROGRAM_ID) => pda([Buffer.from("pool_no"), m.toBuffer()], pid),
  lpLocked: (m: PublicKey, pid = PROGRAM_ID) => pda([Buffer.from("lp_locked"), m.toBuffer()], pid),
  bond: (m: PublicKey, pid = PROGRAM_ID) => pda([Buffer.from("bond"), m.toBuffer()], pid),
  programData: (pid = PROGRAM_ID) => pda([pid.toBuffer()], BPF_UPGRADEABLE_LOADER_ID),
};

export function ataOf(owner: PublicKey, mint: PublicKey): PublicKey {
  return getAssociatedTokenAddressSync(mint, owner, true);
}

export function sha256(data: string | Uint8Array): Buffer {
  return createHash("sha256").update(data).digest();
}

// ---------------------------------------------------------------- report (SPEC §5.1)

export const REPORT_LEN = 175;
export const DOMAIN_TAG = Buffer.from("POW_MARKETS_RPT1", "ascii");

export interface RefReport {
  programId?: PublicKey;
  market: PublicKey;
  marketId: bigint;
  sourceId: number;
  rulesHash: Uint8Array;
  outcome: number;
  valueMm: number;
  observedUntil: bigint;
  rawDataHash: Uint8Array;
  nonce: bigint;
}

/** Reference encoder, written offset by offset from the SPEC §5.1 table. */
export function refReportBytes(r: RefReport): Buffer {
  const b = Buffer.alloc(REPORT_LEN);
  DOMAIN_TAG.copy(b, 0); // 0..16
  (r.programId ?? PROGRAM_ID).toBuffer().copy(b, 16); // 16..48
  r.market.toBuffer().copy(b, 48); // 48..80
  b.writeBigUInt64LE(r.marketId, 80); // 80..88
  b.writeUInt16LE(r.sourceId, 88); // 88..90
  Buffer.from(r.rulesHash).copy(b, 90); // 90..122
  b.writeUInt8(r.outcome, 122); // 122
  b.writeUInt32LE(r.valueMm, 123); // 123..127
  b.writeBigInt64LE(r.observedUntil, 127); // 127..135
  Buffer.from(r.rawDataHash).copy(b, 135); // 135..167
  b.writeBigUInt64LE(r.nonce, 167); // 167..175
  return b;
}

// ---------------------------------------------------------------- ed25519 (SPEC §5.1, services §2.5)

export function signDetached(message: Uint8Array, signer: Keypair): Uint8Array {
  return ed25519.sign(message, signer.secretKey.slice(0, 32));
}

export function verifyDetached(sig: Uint8Array, message: Uint8Array, pubkey: PublicKey): boolean {
  return ed25519.verify(sig, message, pubkey.toBytes());
}

/**
 * Reference multi-signature ed25519 instruction: `[N][0]`, N × 14-byte records, then per signer
 * `pubkey ‖ signature`, then the message once. All instruction indexes 0xFFFF.
 */
export function refEd25519Data(
  entries: { publicKey: PublicKey; signature: Uint8Array }[],
  message: Uint8Array,
): Buffer {
  const n = entries.length;
  const headerLen = 2 + 14 * n;
  const msgOffset = headerLen + 96 * n;
  const b = Buffer.alloc(msgOffset + message.length);
  b.writeUInt8(n, 0);
  b.writeUInt8(0, 1);
  entries.forEach((e, i) => {
    const pk = headerLen + 96 * i;
    const sig = pk + 32;
    const r = 2 + 14 * i;
    b.writeUInt16LE(sig, r + 0); // signature_offset
    b.writeUInt16LE(0xffff, r + 2); // signature_instruction_index
    b.writeUInt16LE(pk, r + 4); // public_key_offset
    b.writeUInt16LE(0xffff, r + 6); // public_key_instruction_index
    b.writeUInt16LE(msgOffset, r + 8); // message_data_offset
    b.writeUInt16LE(message.length, r + 10); // message_data_size
    b.writeUInt16LE(0xffff, r + 12); // message_instruction_index
    e.publicKey.toBuffer().copy(b, pk);
    Buffer.from(e.signature).copy(b, sig);
  });
  Buffer.from(message).copy(b, msgOffset);
  return b;
}

export function refEd25519Ix(
  entries: { publicKey: PublicKey; signature: Uint8Array }[],
  message: Uint8Array,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: ED25519_PROGRAM_ID,
    keys: [],
    data: refEd25519Data(entries, message),
  });
}

// ---------------------------------------------------------------- instructions (test-side only)

function bn(v: bigint | number): BN {
  return new BN(v.toString());
}

function meta(pubkey: PublicKey, isSigner: boolean, isWritable: boolean): AccountMeta {
  return { pubkey, isSigner, isWritable };
}

export interface InitConfigArgs {
  feeBps: number;
  protocolFeeShareBps: number;
  oracleSigners: PublicKey[];
  threshold: number;
  disputeWindow: bigint;
  disputeBond: bigint;
}

export function ixInitConfig(admin: PublicKey, usdcMint: PublicKey, a: InitConfigArgs) {
  const data = testCoder.instruction.encode("init_config", {
    args: {
      fee_bps: a.feeBps,
      protocol_fee_share_bps: a.protocolFeeShareBps,
      oracle_signers: a.oracleSigners,
      threshold: a.threshold,
      dispute_window: bn(a.disputeWindow),
      dispute_bond: bn(a.disputeBond),
    },
  });
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      meta(admin, true, true),
      meta(pdas.config()[0], false, true),
      meta(pdas.feeVault()[0], false, true),
      meta(usdcMint, false, false),
      meta(PROGRAM_ID, false, false),
      meta(pdas.programData()[0], false, false),
      meta(TOKEN_PROGRAM_ID, false, false),
      meta(SystemProgram.programId, false, false),
    ],
    data,
  });
}

export interface CreateMarketArgs {
  marketId: bigint;
  resort: string;
  thresholdMm: number;
  windowStart: bigint;
  windowEnd: bigint;
  sourceId: number;
  rulesHash: Uint8Array;
  openingPBps: number;
  lowConfidence: boolean;
}

export function ixCreateMarket(admin: PublicKey, usdcMint: PublicKey, a: CreateMarketArgs) {
  const [market] = pdas.market(a.marketId);
  const data = testCoder.instruction.encode("create_market", {
    args: {
      market_id: bn(a.marketId),
      resort: a.resort,
      threshold_mm: a.thresholdMm,
      window_start: bn(a.windowStart),
      window_end: bn(a.windowEnd),
      source_id: a.sourceId,
      rules_hash: Array.from(a.rulesHash),
      metric: { HnSum: {} },
      opening_p_bps: a.openingPBps,
      low_confidence: a.lowConfidence,
    },
  });
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      meta(admin, true, true),
      meta(pdas.config()[0], false, true),
      meta(market, false, true),
      meta(pdas.yesMint(market)[0], false, true),
      meta(pdas.noMint(market)[0], false, true),
      meta(pdas.lpMint(market)[0], false, true),
      meta(pdas.vault(market)[0], false, true),
      meta(pdas.poolYes(market)[0], false, true),
      meta(pdas.poolNo(market)[0], false, true),
      meta(usdcMint, false, false),
      meta(TOKEN_PROGRAM_ID, false, false),
      meta(SystemProgram.programId, false, false),
    ],
    data,
  });
}

export function ixSeedLiquidity(
  admin: PublicKey,
  market: PublicKey,
  t: { adminUsdc: PublicKey; adminYes: PublicKey; adminNo: PublicKey; adminLp: PublicKey },
  amount: bigint,
) {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      meta(admin, true, true),
      meta(pdas.config()[0], false, false),
      meta(market, false, true),
      meta(pdas.yesMint(market)[0], false, true),
      meta(pdas.noMint(market)[0], false, true),
      meta(pdas.lpMint(market)[0], false, true),
      meta(pdas.vault(market)[0], false, true),
      meta(pdas.poolYes(market)[0], false, true),
      meta(pdas.poolNo(market)[0], false, true),
      meta(pdas.lpLocked(market)[0], false, true),
      meta(t.adminUsdc, false, true),
      meta(t.adminYes, false, true),
      meta(t.adminNo, false, true),
      meta(t.adminLp, false, true),
      meta(TOKEN_PROGRAM_ID, false, false),
      meta(SystemProgram.programId, false, false),
    ],
    data: testCoder.instruction.encode("seed_liquidity", { amount: bn(amount) }),
  });
}

export function ixProposeResolution(proposer: PublicKey, market: PublicKey, report: Uint8Array) {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      meta(proposer, true, false),
      meta(pdas.config()[0], false, false),
      meta(market, false, true),
      meta(INSTRUCTIONS_SYSVAR_ID, false, false),
    ],
    data: testCoder.instruction.encode("propose_resolution", { report: Array.from(report) }),
  });
}

export function ixDispute(
  disputer: PublicKey,
  market: PublicKey,
  usdcMint: PublicKey,
  disputerUsdc: PublicKey,
) {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      meta(disputer, true, true),
      meta(pdas.config()[0], false, false),
      meta(market, false, true),
      meta(pdas.bond(market)[0], false, true),
      meta(usdcMint, false, false),
      meta(disputerUsdc, false, true),
      meta(TOKEN_PROGRAM_ID, false, false),
      meta(SystemProgram.programId, false, false),
    ],
    data: testCoder.instruction.encode("dispute", {}),
  });
}

export function ixFinalize(market: PublicKey) {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [meta(market, false, true)],
    data: testCoder.instruction.encode("finalize", {}),
  });
}

export function ixVoidMarket(caller: PublicKey, market: PublicKey) {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [meta(caller, true, false), meta(market, false, true)],
    data: testCoder.instruction.encode("void_market", {}),
  });
}

/** v0.13: the proposed result stands and the bond goes to the fee vault (no disputer account). */
export function ixVoidStaleDispute(caller: PublicKey, market: PublicKey) {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      meta(caller, true, false),
      meta(pdas.config()[0], false, false),
      meta(market, false, true),
      meta(pdas.bond(market)[0], false, true),
      meta(pdas.feeVault()[0], false, true),
      meta(TOKEN_PROGRAM_ID, false, false),
    ],
    data: testCoder.instruction.encode("void_stale_dispute", {}),
  });
}

export function ixRedeem(
  user: PublicKey,
  market: PublicKey,
  t: { userYes: PublicKey; userNo: PublicKey; userUsdc: PublicKey },
  yes: bigint,
  no: bigint,
) {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      meta(user, true, false),
      meta(market, false, false),
      meta(pdas.yesMint(market)[0], false, true),
      meta(pdas.noMint(market)[0], false, true),
      meta(pdas.vault(market)[0], false, true),
      meta(t.userYes, false, true),
      meta(t.userNo, false, true),
      meta(t.userUsdc, false, true),
      meta(TOKEN_PROGRAM_ID, false, false),
    ],
    data: testCoder.instruction.encode("redeem", { yes_amount: bn(yes), no_amount: bn(no) }),
  });
}

export function ixMergeSet(
  user: PublicKey,
  market: PublicKey,
  t: { userYes: PublicKey; userNo: PublicKey; userUsdc: PublicKey },
  amount: bigint,
) {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      meta(user, true, false),
      meta(market, false, false),
      meta(pdas.yesMint(market)[0], false, true),
      meta(pdas.noMint(market)[0], false, true),
      meta(pdas.vault(market)[0], false, true),
      meta(t.userYes, false, true),
      meta(t.userNo, false, true),
      meta(t.userUsdc, false, true),
      meta(TOKEN_PROGRAM_ID, false, false),
    ],
    data: testCoder.instruction.encode("merge_set", { amount: bn(amount) }),
  });
}

export function ixRemoveLiquidity(
  user: PublicKey,
  market: PublicKey,
  t: { userLp: PublicKey; userYes: PublicKey; userNo: PublicKey },
  shares: bigint,
) {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      meta(user, true, false),
      meta(market, false, true),
      meta(pdas.yesMint(market)[0], false, false),
      meta(pdas.noMint(market)[0], false, false),
      meta(pdas.lpMint(market)[0], false, true),
      meta(pdas.poolYes(market)[0], false, true),
      meta(pdas.poolNo(market)[0], false, true),
      meta(t.userLp, false, true),
      meta(t.userYes, false, true),
      meta(t.userNo, false, true),
      meta(TOKEN_PROGRAM_ID, false, false),
    ],
    data: testCoder.instruction.encode("remove_liquidity", {
      shares: bn(shares),
      min_yes_out: bn(0),
      min_no_out: bn(0),
    }),
  });
}

/** Pure seed math of SPEC §3.3 (copy of `seed_reserves`), used to make seeded fixtures. */
export function seedReserves(amount: bigint, pBps: bigint): { y: bigint; n: bigint } {
  if (pBps >= 5_000n) return { y: (amount * (10_000n - pBps)) / pBps, n: amount };
  return { y: amount, n: (amount * pBps) / (10_000n - pBps) };
}
