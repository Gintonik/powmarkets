// Transaction builders (docs/webapp.md §5.3–§5.7, W6, W7, W8). Each returns a flat instruction list:
//   [SetComputeUnitLimit if cuLimit], CreateIdempotent for each needed ATA not in existingAtas
//   (payer = feePayer, owner = user), the program instruction(s), then merge_set when mergeAmount > 0.
// Only pow_markets, ATA CreateIdempotent and Compute Budget instructions are ever emitted. Account lists follow
// the IDL order and flags. Slippage guards of 0 are refused (GuardError, shown as "Amount too small").
import {
  ComputeBudgetProgram,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type AccountMeta,
} from "@solana/web3.js";
import type { PowCoder } from "./coder.ts";
import {
  ATA_PROGRAM,
  COMPUTE_BUDGET_PROGRAM,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  ata,
  configPda,
  feeVaultPda,
  marketPdas,
} from "./pda.ts";
import type { Side } from "./trade.ts";

export interface TxCtx {
  programId: PublicKey;
  usdcMint: PublicKey;
  coder: PowCoder;
  feePayer: PublicKey;
  user: PublicKey;
  existingAtas: Set<string>;
  cuLimit?: number;
  /** Micro-lamports per compute unit. When set, every transaction carries SetComputeUnitLimit and SetComputeUnitPrice. */
  cuPrice?: number;
}

/** What the app always asks for: wallets tend to add their own compute-budget instructions when these are missing. */
export const APP_CU_LIMIT = 400_000;
/** Small on purpose: well under RELAY_MAX_CU_PRICE (default 100000 micro-lamports per unit). */
export const APP_CU_PRICE = 1_000;

/** The app's compute budget as ctx fields. */
export const APP_BUDGET = { cuLimit: APP_CU_LIMIT, cuPrice: APP_CU_PRICE } as const;

/** Exactly one SetComputeUnitLimit and one SetComputeUnitPrice, in front, replacing any others. */
export function withComputeBudget(c: Pick<TxCtx, "cuLimit" | "cuPrice">, ixs: TransactionInstruction[]): TransactionInstruction[] {
  const rest = ixs.filter((i) => !i.programId.equals(COMPUTE_BUDGET_PROGRAM));
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: c.cuLimit ?? APP_CU_LIMIT }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: c.cuPrice ?? APP_CU_PRICE }),
    ...rest,
  ];
}
export interface MarketRef {
  address: PublicKey;
  market_id: bigint;
}

/** A slippage guard (or amount) that would be 0 or not a u64: the UI shows "Amount too small". */
export class GuardError extends Error {
  readonly field: string;
  constructor(field: string) {
    super("Amount too small");
    this.name = "GuardError";
    this.field = field;
  }
}

const U64_MAX = 18_446_744_073_709_551_615n;
function guard(field: string, v: bigint): bigint {
  if (typeof v !== "bigint" || v <= 0n || v > U64_MAX) throw new GuardError(field);
  return v;
}

function u64le(v: bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, v, true);
  return b;
}
function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

interface Accts {
  user: PublicKey;
  config: PublicKey;
  market: PublicKey;
  yesMint: PublicKey;
  noMint: PublicKey;
  lpMint: PublicKey;
  vault: PublicKey;
  poolYes: PublicKey;
  poolNo: PublicKey;
  bondEscrow: PublicKey;
  feeVault: PublicKey;
  usdc: PublicKey;
  yes: PublicKey;
  no: PublicKey;
  lp: PublicKey;
}
function accts(c: TxCtx, m: MarketRef): Accts {
  const p = marketPdas(c.programId, m.address);
  return {
    user: c.user,
    config: configPda(c.programId),
    market: m.address,
    yesMint: p.yesMint,
    noMint: p.noMint,
    lpMint: p.lpMint,
    vault: p.vault,
    poolYes: p.poolYes,
    poolNo: p.poolNo,
    bondEscrow: p.bondEscrow,
    feeVault: feeVaultPda(c.programId),
    usdc: ata(c.user, c.usdcMint),
    yes: ata(c.user, p.yesMint),
    no: ata(c.user, p.noMint),
    lp: ata(c.user, p.lpMint),
  };
}

const meta = (pubkey: PublicKey, isSigner: boolean, isWritable: boolean): AccountMeta => ({
  pubkey,
  isSigner,
  isWritable,
});
const S = (k: PublicKey) => meta(k, true, false);
const W = (k: PublicKey) => meta(k, false, true);
const R = (k: PublicKey) => meta(k, false, false);

function programIx(
  c: TxCtx,
  name: string,
  keys: AccountMeta[],
  args: Uint8Array = new Uint8Array(0),
): TransactionInstruction {
  return new TransactionInstruction({
    programId: c.programId,
    keys,
    data: Buffer.from(concat(c.coder.instructionDiscriminator(name), args)),
  });
}

function createAtaIx(c: TxCtx, ataKey: PublicKey, mint: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: ATA_PROGRAM,
    keys: [
      meta(c.feePayer, true, true),
      meta(ataKey, false, true),
      R(c.user),
      R(mint),
      R(SYSTEM_PROGRAM),
      R(TOKEN_PROGRAM),
    ],
    data: Buffer.from([1]), // CreateIdempotent, never Create
  });
}

type Need = "usdc" | "yes" | "no" | "lp";
function prelude(c: TxCtx, a: Accts, need: Need[]): TransactionInstruction[] {
  const out: TransactionInstruction[] = [];
  if (c.cuLimit !== undefined)
    out.push(ComputeBudgetProgram.setComputeUnitLimit({ units: c.cuLimit }));
  if (c.cuPrice !== undefined)
    out.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: c.cuPrice }));
  const info: Record<Need, [PublicKey, PublicKey]> = {
    usdc: [a.usdc, c.usdcMint],
    yes: [a.yes, a.yesMint],
    no: [a.no, a.noMint],
    lp: [a.lp, a.lpMint],
  };
  for (const n of ["usdc", "yes", "no", "lp"] as const) {
    if (!need.includes(n)) continue;
    const [key, mint] = info[n];
    if (!c.existingAtas.has(key.toBase58())) out.push(createAtaIx(c, key, mint));
  }
  return out;
}

const sideByte = (s: Side): Uint8Array => Uint8Array.from([s === "yes" ? 0 : 1]);

function mergeIx(c: TxCtx, a: Accts, amount: bigint): TransactionInstruction {
  return programIx(
    c,
    "merge_set",
    [
      S(a.user),
      R(a.market),
      W(a.yesMint),
      W(a.noMint),
      W(a.vault),
      W(a.yes),
      W(a.no),
      W(a.usdc),
      R(TOKEN_PROGRAM),
    ],
    u64le(guard("merge", amount)),
  );
}

export function buildBuyIxs(
  c: TxCtx,
  m: MarketRef,
  side: Side,
  amountIn: bigint,
  minOut: bigint,
  mergeAmount: bigint,
): TransactionInstruction[] {
  const a = accts(c, m);
  const args = concat(sideByte(side), u64le(guard("amount_in", amountIn)), u64le(guard("min_out", minOut)));
  const need: Need[] = [side];
  if (mergeAmount > 0n) need.push("usdc", "yes", "no");
  const ixs = [
    ...prelude(c, a, need),
    programIx(
      c,
      "buy",
      [
        S(a.user),
        R(a.config),
        W(a.market),
        W(a.yesMint),
        W(a.noMint),
        W(a.vault),
        W(a.poolYes),
        W(a.poolNo),
        W(a.feeVault),
        W(a.usdc),
        W(side === "yes" ? a.yes : a.no),
        R(TOKEN_PROGRAM),
      ],
      args,
    ),
  ];
  if (mergeAmount > 0n) ixs.push(mergeIx(c, a, mergeAmount));
  return ixs;
}

export function buildSellIxs(
  c: TxCtx,
  m: MarketRef,
  side: Side,
  amountOut: bigint,
  maxIn: bigint,
): TransactionInstruction[] {
  const a = accts(c, m);
  const args = concat(sideByte(side), u64le(guard("amount_out", amountOut)), u64le(guard("max_in", maxIn)));
  return [
    ...prelude(c, a, ["usdc"]),
    programIx(
      c,
      "sell",
      [
        S(a.user),
        R(a.config),
        W(a.market),
        W(a.yesMint),
        W(a.noMint),
        W(a.vault),
        W(a.poolYes),
        W(a.poolNo),
        W(a.feeVault),
        W(a.usdc),
        W(side === "yes" ? a.yes : a.no),
        R(TOKEN_PROGRAM),
      ],
      args,
    ),
  ];
}

export function buildAddLiquidityIxs(
  c: TxCtx,
  m: MarketRef,
  amount: bigint,
  minShares: bigint,
  maxYesIn: bigint,
  maxNoIn: bigint,
): TransactionInstruction[] {
  const a = accts(c, m);
  const args = concat(
    u64le(guard("amount", amount)),
    u64le(guard("min_shares", minShares)),
    u64le(guard("max_yes_in", maxYesIn)),
    u64le(guard("max_no_in", maxNoIn)),
  );
  return [
    ...prelude(c, a, ["yes", "no", "lp"]),
    programIx(
      c,
      "add_liquidity",
      [
        S(a.user),
        R(a.config),
        W(a.market),
        W(a.yesMint),
        W(a.noMint),
        W(a.lpMint),
        W(a.vault),
        W(a.poolYes),
        W(a.poolNo),
        W(a.usdc),
        W(a.yes),
        W(a.no),
        W(a.lp),
        R(TOKEN_PROGRAM),
      ],
      args,
    ),
  ];
}

function removeLiquidityIx(
  c: TxCtx,
  a: Accts,
  shares: bigint,
  minYesOut: bigint,
  minNoOut: bigint,
  allowEmptySide = false,
): TransactionInstruction {
  // A claim may carry 0 on a side the pool pays nothing for, as long as the other side is guarded.
  const side = (field: string, v: bigint, other: bigint) =>
    allowEmptySide && v === 0n && other > 0n ? 0n : guard(field, v);
  return programIx(
    c,
    "remove_liquidity",
    [
      S(a.user),
      W(a.market),
      R(a.yesMint),
      R(a.noMint),
      W(a.lpMint),
      W(a.poolYes),
      W(a.poolNo),
      W(a.lp),
      W(a.yes),
      W(a.no),
      R(TOKEN_PROGRAM),
    ],
    concat(
      u64le(guard("shares", shares)),
      u64le(side("min_yes_out", minYesOut, minNoOut)),
      u64le(side("min_no_out", minNoOut, minYesOut)),
    ),
  );
}

export function buildRemoveLiquidityIxs(
  c: TxCtx,
  m: MarketRef,
  shares: bigint,
  minYesOut: bigint,
  minNoOut: bigint,
  mergeAmount: bigint,
): TransactionInstruction[] {
  const a = accts(c, m);
  const need: Need[] = ["yes", "no"];
  if (mergeAmount > 0n) need.push("usdc");
  const ixs = [...prelude(c, a, need), removeLiquidityIx(c, a, shares, minYesOut, minNoOut)];
  if (mergeAmount > 0n) ixs.push(mergeIx(c, a, mergeAmount));
  return ixs;
}

export function buildMergeIxs(c: TxCtx, m: MarketRef, amount: bigint): TransactionInstruction[] {
  const a = accts(c, m);
  return [...prelude(c, a, ["usdc", "yes", "no"]), mergeIx(c, a, amount)];
}

export function buildClaimIxs(
  c: TxCtx,
  m: MarketRef,
  h: { yes: bigint; no: bigint; lp: bigint },
  lpGuards: { minYesOut: bigint; minNoOut: bigint } | null,
): TransactionInstruction[] {
  const a = accts(c, m);
  const ixs = [...prelude(c, a, ["usdc", "yes", "no"])];
  let yes = h.yes;
  let no = h.no;
  if (h.lp > 0n) {
    if (!lpGuards) throw new GuardError("min_yes_out");
    ixs.push(removeLiquidityIx(c, a, h.lp, lpGuards.minYesOut, lpGuards.minNoOut, true));
    // Only what removing liquidity is guaranteed to return can be redeemed in the same transaction.
    yes += lpGuards.minYesOut;
    no += lpGuards.minNoOut;
  }
  ixs.push(
    programIx(
      c,
      "redeem",
      [
        S(a.user),
        R(a.market),
        W(a.yesMint),
        W(a.noMint),
        W(a.vault),
        W(a.yes),
        W(a.no),
        W(a.usdc),
        R(TOKEN_PROGRAM),
      ],
      concat(u64le(yes), u64le(no)),
    ),
  );
  return ixs;
}

export function buildDisputeIxs(c: TxCtx, m: MarketRef): TransactionInstruction[] {
  const a = accts(c, m);
  return [
    ...prelude(c, a, ["usdc"]),
    programIx(c, "dispute", [
      meta(a.user, true, true),
      R(a.config),
      W(a.market),
      W(a.bondEscrow),
      R(c.usdcMint),
      W(a.usdc),
      R(TOKEN_PROGRAM),
      R(SYSTEM_PROGRAM),
    ]),
  ];
}

const MAX_TX_BYTES = 1232;

function compile(c: TxCtx, ixs: TransactionInstruction[], blockhash: string): VersionedTransaction {
  const msg = new TransactionMessage({
    payerKey: c.feePayer,
    recentBlockhash: blockhash,
    instructions: ixs,
  });
  return new VersionedTransaction(msg.compileToV0Message());
}

const RELAY_MAX_IXS = 12;
const RELAY_MAX_POW_IXS = 6;

/**
 * Pack whole claim items, in order and greedily, into transactions of at most 1232 bytes, 12 instructions and
 * 6 pow_markets instructions (the relay's limits; no lookup tables). Inside one transaction an ATA is created at
 * most once, and the USDC ATA (when it is missing) exactly once, before its first use.
 */
export function packClaims(
  c: TxCtx,
  items: TransactionInstruction[][],
  recentBlockhash: string,
): VersionedTransaction[] {
  const usdcAta = ata(c.user, c.usdcMint);
  const usdcMissing = !c.existingAtas.has(usdcAta.toBase58());
  const isAta = (i: TransactionInstruction) => i.programId.equals(ATA_PROGRAM);
  const isCu = (i: TransactionInstruction) => i.programId.equals(COMPUTE_BUDGET_PROGRAM);
  const assemble = (group: TransactionInstruction[]): TransactionInstruction[] => {
    const a = assembleRaw(group);
    return c.cuPrice !== undefined ? withComputeBudget(c, a) : a;
  };
  const assembleRaw = (group: TransactionInstruction[]): TransactionInstruction[] => {
    const seen = new Set<string>();
    const out: TransactionInstruction[] = [];
    for (const i of group) {
      if (isAta(i)) {
        const k = i.keys[1]?.pubkey.toBase58() ?? "";
        if (seen.has(k)) continue;
        seen.add(k);
      }
      out.push(i);
    }
    if (!usdcMissing) return out;
    const isUsdcCreate = (i: TransactionInstruction) => isAta(i) && i.keys[1]?.pubkey.equals(usdcAta) === true;
    const create =
      out.find(isUsdcCreate) ??
      new TransactionInstruction({
        programId: ATA_PROGRAM,
        keys: [
          meta(c.feePayer, true, true),
          meta(usdcAta, false, true),
          R(c.user),
          R(c.usdcMint),
          R(SYSTEM_PROGRAM),
          R(TOKEN_PROGRAM),
        ],
        data: Buffer.from([1]),
      });
    const rest = out.filter((i) => i !== create);
    const lead = rest.filter(isCu);
    return [...lead, create, ...rest.filter((i) => !isCu(i))];
  };
  const fits = (group: TransactionInstruction[]): boolean => {
    const ixs = assemble(group);
    if (ixs.length > RELAY_MAX_IXS) return false;
    if (ixs.filter((i) => i.programId.equals(c.programId)).length > RELAY_MAX_POW_IXS) return false;
    try {
      return compile(c, ixs, recentBlockhash).serialize().length <= MAX_TX_BYTES;
    } catch {
      return false;
    }
  };
  const out: VersionedTransaction[] = [];
  let cur: TransactionInstruction[] = [];
  for (const item of items) {
    const next = [...cur, ...item];
    if (cur.length > 0 && !fits(next)) {
      out.push(compile(c, assemble(cur), recentBlockhash));
      cur = [...item];
    } else {
      cur = next;
    }
    if (!fits(cur)) throw new Error("A single claim does not fit in one transaction");
  }
  if (cur.length > 0) out.push(compile(c, assemble(cur), recentBlockhash));
  return out;
}

/** The only programs an app transaction may call. */
export function appPrograms(programId: PublicKey): PublicKey[] {
  return [programId, ATA_PROGRAM, COMPUTE_BUDGET_PROGRAM];
}

/** Wallet-change detection: byte-for-byte equality. */
export function messagesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Put merge_set(amount) in front of a builder's program instructions (auto-merge rule 3). Order: compute budget,
 * CreateIdempotent for every account either part needs (no duplicates), merge_set, then the rest. Amount 0 leaves ixs unchanged.
 */
export function prependMerge(
  c: TxCtx,
  m: MarketRef,
  amount: bigint,
  ixs: TransactionInstruction[],
): TransactionInstruction[] {
  if (amount <= 0n) return ixs;
  const isCu = (i: TransactionInstruction) => i.programId.equals(COMPUTE_BUDGET_PROGRAM);
  const isAta = (i: TransactionInstruction) => i.programId.equals(ATA_PROGRAM);
  const merge = buildMergeIxs(c, m, amount);
  const cuSeen = new Set<number>();
  const cu = [...ixs.filter(isCu), ...merge.filter(isCu)].filter((i) => {
    const kind = i.data[0] ?? -1;
    if (cuSeen.has(kind)) return false;
    cuSeen.add(kind);
    return true;
  });
  const seen = new Set<string>();
  const creates: TransactionInstruction[] = [];
  for (const i of [...merge.filter(isAta), ...ixs.filter(isAta)]) {
    const k = i.keys[1]?.pubkey.toBase58() ?? "";
    if (seen.has(k)) continue;
    seen.add(k);
    creates.push(i);
  }
  const mergeIx = merge.filter((i) => !isCu(i) && !isAta(i));
  const rest = ixs.filter((i) => !isCu(i) && !isAta(i));
  return [...cu, ...creates, ...mergeIx, ...rest];
}
