// docs/webapp.md §4.4 (W11): flows of one finalized transaction. Pure: no I/O, input not mutated.
import anchor from "@anchor-lang/core";
import { PublicKey, type ParsedTransactionWithMeta } from "@solana/web3.js";
import bs58 from "bs58";
import type { PowCoder } from "../../../common/src/idl.ts";

export type FlowKind = "paid" | "received" | "yes_redeemed" | "volume";

export interface Flow {
  signature: string;
  slot: number;
  ixIndex: number;
  marketId: bigint;
  owner: string;
  kind: FlowKind;
  amount: bigint;
  ix: string;
}

export interface ParseCtx {
  programId: PublicKey;
  usdcMint: PublicKey;
  coder: PowCoder;
  marketIdOf: (market: PublicKey) => bigint | null;
}

const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

/** Every instruction of the IDL (names only; discriminators always come from the coder). */
const IX_NAMES = [
  "add_liquidity",
  "admin_resolve",
  "buy",
  "create_market",
  "dispute",
  "finalize",
  "init_config",
  "merge_set",
  "mint_set",
  "propose_resolution",
  "redeem",
  "remove_liquidity",
  "seed_liquidity",
  "sell",
  "set_paused",
  "void_market",
  "void_stale_dispute",
  "withdraw_treasury",
] as const;

interface CoderInfo {
  byDisc: Map<string, string>;
  /** Byte offset of `amount_in` (buy) / `amount_out` (sell), checked through the coder. */
  amountOffset: { buy: number; sell: number };
}
const coderInfo = new WeakMap<PowCoder, CoderInfo>();

function u64At(data: Uint8Array, off: number): bigint | null {
  if (data.length < off + 8) return null;
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).readBigUInt64LE(off);
}

/** Finds where the coder puts a u64 argument, by encoding a marker value through it. */
function offsetOf(coder: PowCoder, name: "buy" | "sell", arg: string, other: string): number {
  const marker = 0x0102030405060708n;
  const data = coder.encodeInstruction(name, {
    side: { Yes: {} },
    [arg]: new anchor.BN(marker.toString()),
    [other]: new anchor.BN(1),
  });
  for (let off = 8; off + 8 <= data.length; off++) if (u64At(data, off) === marker) return off;
  throw new Error(`cannot locate ${name}.${arg} in the IDL encoding`);
}

function infoFor(coder: PowCoder): CoderInfo {
  let info = coderInfo.get(coder);
  if (!info) {
    const byDisc = new Map<string, string>();
    for (const n of IX_NAMES) {
      try {
        byDisc.set(Buffer.from(coder.instructionDiscriminator(n)).toString("hex"), n);
      } catch {
        /* not in this IDL */
      }
    }
    info = {
      byDisc,
      amountOffset: {
        buy: offsetOf(coder, "buy", "amount_in", "min_out"),
        sell: offsetOf(coder, "sell", "amount_out", "max_in"),
      },
    };
    coderInfo.set(coder, info);
  }
  return info;
}

const pdaCache = new Map<string, { vault: string; bond: string; yesMint: string }>();
const feeVaultCache = new Map<string, string>();

function marketPdas(programId: PublicKey, market: PublicKey) {
  const k = `${programId.toBase58()}:${market.toBase58()}`;
  let v = pdaCache.get(k);
  if (!v) {
    const p = (seed: string) =>
      PublicKey.findProgramAddressSync(
        [Buffer.from(seed), market.toBuffer()],
        programId,
      )[0].toBase58();
    v = { vault: p("vault"), bond: p("bond"), yesMint: p("yes") };
    pdaCache.set(k, v);
  }
  return v;
}
function feeVaultOf(programId: PublicKey): string {
  const k = programId.toBase58();
  let v = feeVaultCache.get(k);
  if (v === undefined) {
    v = PublicKey.findProgramAddressSync([Buffer.from("fees")], programId)[0].toBase58();
    feeVaultCache.set(k, v);
  }
  return v;
}

const str = (k: unknown): string =>
  k instanceof PublicKey ? k.toBase58() : typeof k === "string" ? k : String(k);

interface SplMove {
  type: string;
  source?: string;
  destination?: string;
  account?: string;
  mint?: string;
  amount: bigint;
}

function splMove(ix: unknown): SplMove | null {
  const i = ix as { programId?: unknown; parsed?: unknown };
  if (i.parsed === undefined || str(i.programId) !== TOKEN_PROGRAM) return null;
  const p: unknown = i.parsed;
  if (typeof p !== "object" || p === null) return null;
  const { type, info: rawInfo } = p as { type?: unknown; info?: unknown };
  if (typeof type !== "string" || typeof rawInfo !== "object" || rawInfo === null) return null;
  const info = rawInfo as Record<string, unknown>;
  const raw =
    typeof info.amount === "string"
      ? info.amount
      : (info.tokenAmount as { amount?: unknown } | undefined)?.amount;
  if (typeof raw !== "string" || !/^[0-9]+$/.test(raw)) return null;
  const out: SplMove = { type, amount: BigInt(raw) };
  if (typeof info.source === "string") out.source = info.source;
  if (typeof info.destination === "string") out.destination = info.destination;
  if (typeof info.account === "string") out.account = info.account;
  if (typeof info.mint === "string") out.mint = info.mint;
  return out;
}

/** Flows of one transaction (§4.4). Failed → no flows; pow_markets only via CPI → unsupported. */
export interface ExtractResult {
  failed: boolean;
  unsupportedCpi: boolean;
  /** A pow_markets instruction names a market that `marketIdOf` does not know (§13 ruling 4c). */
  unknownMarket: boolean;
  flows: Flow[];
}

/** Instructions without a `market` account. */
const NO_MARKET = new Set(["init_config", "set_paused", "withdraw_treasury"]);

export function extractFlows(
  tx: ParsedTransactionWithMeta,
  signature: string,
  ctx: ParseCtx,
): ExtractResult {
  const meta = tx.meta;
  if (!meta || meta.err !== null)
    return { failed: true, unsupportedCpi: false, unknownMarket: false, flows: [] };
  const program = ctx.programId.toBase58();
  const usdc = ctx.usdcMint.toBase58();
  const top = tx.transaction.message.instructions;
  const inners = new Map<number, unknown[]>();
  for (const g of meta.innerInstructions ?? []) inners.set(g.index, g.instructions);

  // pow_markets reached only through CPI: the whole transaction is unsupported.
  for (const [index, list] of inners) {
    const parent = top[index];
    if (parent && str(parent.programId) === program) continue;
    if (list.some((x) => str((x as { programId?: unknown }).programId) === program))
      return { failed: false, unsupportedCpi: true, unknownMarket: false, flows: [] };
  }

  // token account → (mint, owner) from pre ∪ post balances.
  const keys = tx.transaction.message.accountKeys.map((k) => str(k.pubkey));
  const tokens = new Map<string, { mint: string; owner: string | null }>();
  for (const b of [...(meta.preTokenBalances ?? []), ...(meta.postTokenBalances ?? [])]) {
    const acct = keys[b.accountIndex];
    if (acct !== undefined) tokens.set(acct, { mint: b.mint, owner: b.owner ?? null });
  }

  const info = infoFor(ctx.coder);
  const feeVault = feeVaultOf(ctx.programId);
  const sums = new Map<string, Flow>();
  const add = (
    base: Omit<Flow, "owner" | "kind" | "amount">,
    owner: string,
    kind: FlowKind,
    amount: bigint,
  ) => {
    const k = `${base.ixIndex}|${owner}|${kind}`;
    const f = sums.get(k);
    if (f) f.amount += amount;
    else sums.set(k, { ...base, owner, kind, amount });
  };

  const seen = { unknownMarket: false };
  top.forEach((ix, ixIndex) => {
    if (str(ix.programId) !== program || !("data" in ix)) return;
    const data = bs58.decode(ix.data);
    const name = info.byDisc.get(Buffer.from(data.subarray(0, 8)).toString("hex"));
    if (name === undefined) return;
    let market: PublicKey | null = null;
    let marketId: bigint | null = null;
    for (const a of ix.accounts) {
      const pk = a instanceof PublicKey ? a : new PublicKey(str(a));
      const id = ctx.marketIdOf(pk);
      if (id !== null) {
        market = pk;
        marketId = id;
        break;
      }
    }
    if (market === null || marketId === null) {
      if (!NO_MARKET.has(name)) seen.unknownMarket = true;
      return;
    }
    const { vault, bond, yesMint } = marketPdas(ctx.programId, market);
    const ours = new Set([vault, feeVault, bond]);
    const base = { signature, slot: tx.slot, ixIndex, marketId, ix: name };

    for (const inner of inners.get(ixIndex) ?? []) {
      const mv = splMove(inner);
      if (!mv) continue;
      if (
        (mv.type === "transfer" || mv.type === "transferChecked") &&
        mv.source &&
        mv.destination
      ) {
        const mint = mv.mint ?? tokens.get(mv.source)?.mint ?? tokens.get(mv.destination)?.mint;
        if (mint !== usdc) continue;
        const fromOurs = ours.has(mv.source);
        const toOurs = ours.has(mv.destination);
        if (!fromOurs && toOurs) {
          const owner = tokens.get(mv.source)?.owner;
          if (owner) add(base, owner, "paid", mv.amount);
        } else if ((mv.source === vault || mv.source === bond) && !toOurs) {
          const owner = tokens.get(mv.destination)?.owner;
          if (owner) add(base, owner, "received", mv.amount);
        }
      } else if (
        name === "redeem" &&
        (mv.type === "burn" || mv.type === "burnChecked") &&
        mv.account &&
        (mv.mint ?? tokens.get(mv.account)?.mint) === yesMint
      ) {
        const owner = tokens.get(mv.account)?.owner;
        if (owner && mv.amount > 0n) add(base, owner, "yes_redeemed", mv.amount);
      }
    }

    if (name === "buy" || name === "sell") {
      const amount = u64At(data, info.amountOffset[name]);
      const signer = ix.accounts[0];
      if (amount !== null && signer !== undefined) add(base, str(signer), "volume", amount);
    }
  });

  if (seen.unknownMarket)
    return { failed: false, unsupportedCpi: false, unknownMarket: true, flows: [] };
  return { failed: false, unsupportedCpi: false, unknownMarket: false, flows: [...sums.values()] };
}
