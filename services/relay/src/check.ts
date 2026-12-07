// docs/relay.md §3 steps 3–7 and §4, plus the pure parts of steps 10–11. Pure: no I/O, chain data
// (Config values, markets) is passed in. The relay key never appears here (only its public key).
import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  VersionedTransaction,
  type MessageCompiledInstruction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import anchor from "@anchor-lang/core";
import type { PowCoder } from "../../common/src/idl.ts";
import type { MarketAccount } from "../../common/src/types.ts";
import {
  BPS,
  U64_MAX,
  quoteAddLiquidity,
  quoteBuySplit,
  quoteRemoveLiquidity,
  quoteSellSplit,
} from "./amm.ts";

const { BN } = anchor;

export type RelayRefusal = {
  status: 400 | 429 | 503;
  error: string;
  reason?: string;
  retry_after_s?: number;
};

export interface CheckContext {
  relay: PublicKey;
  programId: PublicKey;
  usdcMint: PublicKey;
  feeVault: PublicKey;
  roleKeys: PublicKey[];
  coder: PowCoder;
  markets: Map<string, MarketAccount>;
  maxCuPrice: number;
  maxSlippageBps: number;
}

export interface CheckedTx {
  tx: VersionedTransaction;
  user: PublicKey;
  ixNames: string[];
  ataCreatesByRelay: { ata: PublicKey; owner: PublicKey; mint: PublicKey }[];
  cuLimit: number;
  cuPrice: number;
}

/** Serialized size limit of a Solana transaction (packet data size). */
export const MAX_TX_BYTES = 1232;
/** App instructions (pow_markets, ATA, Compute Budget) per transaction. */
export const MAX_INSTRUCTIONS = 12;
/** §13 ruling 30: Lighthouse asserts per transaction, and the total instruction cap. */
export const MAX_LIGHTHOUSE_INSTRUCTIONS = 8;
export const MAX_TOTAL_INSTRUCTIONS = 20;
export const MAX_PROGRAM_INSTRUCTIONS = 6;
/** §13 ruling 30: the highest SetComputeUnitLimit accepted (the runtime maximum; /info reports it). */
export const MAX_CU_LIMIT = 1_400_000;
/** Lighthouse (wallet guard assertions) and its allowed assert discriminators (§13 ruling 30). */
export const LIGHTHOUSE_PROGRAM_ID = new PublicKey("L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95");
/** §13 ruling 34: the Lighthouse programdata account the reviewed build lives in. */
export const LIGHTHOUSE_PROGRAMDATA = new PublicKey("CJ5WEjifs4d77pEA9DpewppByFjHcAkNv3YYSuSoDk7c");
export const BPF_UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const LIGHTHOUSE_ASSERT_MIN = 2;
const LIGHTHOUSE_ASSERT_MAX = 15;
const DEFAULT_CU_PER_IX = 200_000;
const MAX_DEFAULT_CU = 1_400_000;
const CU_SET_LIMIT = 2;
const CU_SET_PRICE = 3;
const ATA_CREATE_IDEMPOTENT = 1;
const ATA_ACCOUNTS = 6;

// ---------------------------------------------------------------- allowed pow_markets layouts

type ArgType = "u64" | "side";

/**
 * The eight user instructions of §4, with the IDL's account order (SPEC §7.1–§7.5) and argument
 * layout. `verifyIdlLayout` checks this table against the loaded IDL at start, and every
 * instruction's data is re-encoded through the IDL coder, so the IDL stays the authority.
 */
export const ALLOWED_POW_IXS: Record<string, { accounts: string[]; args: [string, ArgType][] }> = {
  mint_set: {
    accounts: [
      "user",
      "config",
      "market",
      "yes_mint",
      "no_mint",
      "vault",
      "user_usdc",
      "user_yes",
      "user_no",
      "token_program",
    ],
    args: [["amount", "u64"]],
  },
  merge_set: {
    accounts: [
      "user",
      "market",
      "yes_mint",
      "no_mint",
      "vault",
      "user_yes",
      "user_no",
      "user_usdc",
      "token_program",
    ],
    args: [["amount", "u64"]],
  },
  buy: {
    accounts: [
      "user",
      "config",
      "market",
      "yes_mint",
      "no_mint",
      "vault",
      "pool_yes",
      "pool_no",
      "fee_vault",
      "user_usdc",
      "user_outcome",
      "token_program",
    ],
    args: [
      ["side", "side"],
      ["amount_in", "u64"],
      ["min_out", "u64"],
    ],
  },
  sell: {
    accounts: [
      "user",
      "config",
      "market",
      "yes_mint",
      "no_mint",
      "vault",
      "pool_yes",
      "pool_no",
      "fee_vault",
      "user_usdc",
      "user_outcome",
      "token_program",
    ],
    args: [
      ["side", "side"],
      ["amount_out", "u64"],
      ["max_in", "u64"],
    ],
  },
  add_liquidity: {
    accounts: [
      "user",
      "config",
      "market",
      "yes_mint",
      "no_mint",
      "lp_mint",
      "vault",
      "pool_yes",
      "pool_no",
      "user_usdc",
      "user_yes",
      "user_no",
      "user_lp",
      "token_program",
    ],
    args: [
      ["amount", "u64"],
      ["min_shares", "u64"],
      ["max_yes_in", "u64"],
      ["max_no_in", "u64"],
    ],
  },
  remove_liquidity: {
    accounts: [
      "user",
      "market",
      "yes_mint",
      "no_mint",
      "lp_mint",
      "pool_yes",
      "pool_no",
      "user_lp",
      "user_yes",
      "user_no",
      "token_program",
    ],
    args: [
      ["shares", "u64"],
      ["min_yes_out", "u64"],
      ["min_no_out", "u64"],
    ],
  },
  redeem: {
    accounts: [
      "user",
      "market",
      "yes_mint",
      "no_mint",
      "vault",
      "user_yes",
      "user_no",
      "user_usdc",
      "token_program",
    ],
    args: [
      ["yes_amount", "u64"],
      ["no_amount", "u64"],
    ],
  },
  dispute: {
    accounts: [
      "disputer",
      "config",
      "market",
      "bond_escrow",
      "usdc_mint",
      "disputer_usdc",
      "token_program",
      "system_program",
    ],
    args: [],
  },
};

/** Anchor's instruction discriminator: sha256("global:" + name)[0..8] (§13 ruling 20). */
export function anchorDiscriminator(name: string): Buffer {
  return createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);
}

/** The IDL's writable accounts of each allowed instruction (checked by verifyIdlLayout). */
export const POW_WRITABLE: Record<string, string[]> = {
  mint_set: ["yes_mint", "no_mint", "vault", "user_usdc", "user_yes", "user_no"],
  merge_set: ["yes_mint", "no_mint", "vault", "user_yes", "user_no", "user_usdc"],
  buy: [
    "market",
    "yes_mint",
    "no_mint",
    "vault",
    "pool_yes",
    "pool_no",
    "fee_vault",
    "user_usdc",
    "user_outcome",
  ],
  sell: [
    "market",
    "yes_mint",
    "no_mint",
    "vault",
    "pool_yes",
    "pool_no",
    "fee_vault",
    "user_usdc",
    "user_outcome",
  ],
  add_liquidity: [
    "market",
    "yes_mint",
    "no_mint",
    "lp_mint",
    "vault",
    "pool_yes",
    "pool_no",
    "user_usdc",
    "user_yes",
    "user_no",
    "user_lp",
  ],
  remove_liquidity: ["market", "lp_mint", "pool_yes", "pool_no", "user_lp", "user_yes", "user_no"],
  redeem: ["yes_mint", "no_mint", "vault", "user_yes", "user_no", "user_usdc"],
  dispute: ["disputer", "market", "bond_escrow", "disputer_usdc"],
};

/**
 * Checks ALLOWED_POW_IXS against a loaded IDL (account names in order, argument names and
 * types, Side = [Yes, No]; §13 ruling 20: each allowed discriminator is
 * sha256("global:" + name)[0..8] and no two IDL instructions share a discriminator). Returns a
 * description of the first difference, or null.
 */
export function verifyIdlLayout(idl: unknown): string | null {
  const raw = idl as {
    instructions?: {
      name: string;
      discriminator?: number[];
      accounts?: { name: string; writable?: boolean }[];
      args?: { name: string; type: unknown }[];
    }[];
    types?: { name: string; type?: { kind?: string; variants?: { name: string }[] } }[];
  };
  for (const [name, layout] of Object.entries(ALLOWED_POW_IXS)) {
    const i = raw.instructions?.find((x) => x.name === name);
    if (!i) return `IDL has no instruction ${name}`;
    if (!Buffer.from(i.discriminator ?? []).equals(anchorDiscriminator(name)))
      return `IDL discriminator of ${name} is not sha256("global:${name}")[0..8]`;
    const accts = (i.accounts ?? []).map((a) => a.name);
    if (JSON.stringify(accts) !== JSON.stringify(layout.accounts))
      return `IDL accounts of ${name} differ from the relay's table`;
    const writable = (i.accounts ?? []).filter((a) => a.writable === true).map((a) => a.name);
    if (JSON.stringify(writable) !== JSON.stringify(POW_WRITABLE[name] ?? []))
      return `IDL writable accounts of ${name} differ from the relay's table`;
    const args = i.args ?? [];
    if (args.length !== layout.args.length) return `IDL arguments of ${name} differ`;
    for (const [k, [argName, t]] of layout.args.entries()) {
      const a = args[k];
      const want = t === "u64" ? "u64" : JSON.stringify({ defined: { name: "Side" } });
      const got = typeof a?.type === "string" ? a.type : JSON.stringify(a?.type);
      if (a?.name !== argName || got !== want) return `IDL argument ${name}.${argName} differs`;
    }
  }
  const discs = (raw.instructions ?? []).map((x) =>
    Buffer.from(x.discriminator ?? []).toString("hex"),
  );
  if (new Set(discs).size !== discs.length) return "IDL instruction discriminators are not unique";
  const side = raw.types?.find((x) => x.name === "Side");
  const variants = side?.type?.variants?.map((v) => v.name);
  if (JSON.stringify(variants) !== JSON.stringify(["Yes", "No"]))
    return "IDL Side enum is not [Yes, No]";
  return null;
}

/** True when any top-level instruction is a Lighthouse instruction. */
export function hasLighthouse(tx: VersionedTransaction): boolean {
  try {
    const keys = tx.message.staticAccountKeys;
    return tx.message.compiledInstructions.some(
      (ci) => keys[ci.programIdIndex]?.equals(LIGHTHOUSE_PROGRAM_ID) === true,
    );
  } catch {
    return false;
  }
}

/**
 * §13 ruling 34: the Lighthouse program must be the reviewed build: owned by the upgradeable
 * loader, pointing at LIGHTHOUSE_PROGRAMDATA, whose deploy slot (u32 tag 3, then u64 slot) equals
 * `deploySlot`. Returns null when it is, else a short description of what differs.
 */
export function lighthouseMismatch(
  program: { owner: PublicKey; data: Uint8Array } | null | undefined,
  programData: { owner: PublicKey; data: Uint8Array } | null | undefined,
  deploySlot: number,
): string | null {
  if (!program) return "program account missing";
  if (!program.owner.equals(BPF_UPGRADEABLE_LOADER)) return "program not owned by the loader";
  const p = Buffer.from(program.data);
  if (p.length < 36 || p.readUInt32LE(0) !== 2) return "program account is not a Program";
  if (!new PublicKey(p.subarray(4, 36)).equals(LIGHTHOUSE_PROGRAMDATA))
    return "program points at other programdata";
  if (!programData) return "programdata missing";
  if (!programData.owner.equals(BPF_UPGRADEABLE_LOADER))
    return "programdata not owned by the loader";
  const d = Buffer.from(programData.data);
  if (d.length < 12 || d.readUInt32LE(0) !== 3) return "programdata account is not ProgramData";
  const slot = d.readBigUInt64LE(4);
  if (slot !== BigInt(deploySlot)) return `deploy slot ${slot.toString()}`;
  return null;
}

// ---------------------------------------------------------------- refusals

const invalid = (reason: string): RelayRefusal => ({
  status: 400,
  error: "invalid_transaction",
  reason,
});
const notAllowed = (reason: string): RelayRefusal => ({
  status: 400,
  error: "not_allowed",
  reason,
});
const badRequest = (reason: string): RelayRefusal => ({
  status: 400,
  error: "bad_request",
  reason,
});

export function isRefusal(x: unknown): x is RelayRefusal {
  return (
    typeof x === "object" &&
    x !== null &&
    !(x instanceof VersionedTransaction) &&
    typeof (x as { error?: unknown }).error === "string" &&
    typeof (x as { status?: unknown }).status === "number"
  );
}

// ---------------------------------------------------------------- step 3

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Strict, canonical standard base64 (step 1 and §13 ruling 12). */
export function isBase64(s: string): boolean {
  return BASE64.test(s) && Buffer.from(s, "base64").toString("base64") === s;
}

function hasDuplicateKeys(keys: PublicKey[]): boolean {
  return new Set(keys.map((k) => k.toBase58())).size !== keys.length;
}

/** Step 3: a canonical legacy or v0 transaction, ≤ 1232 bytes, no lookup tables. */
export function decodeSubmitted(base64: string): VersionedTransaction | RelayRefusal {
  if (!isBase64(base64)) return badRequest("base64");
  const raw = Buffer.from(base64, "base64");
  if (raw.length === 0 || raw.length > MAX_TX_BYTES) return invalid("decode");
  let tx: VersionedTransaction;
  let ser: Buffer;
  try {
    tx = VersionedTransaction.deserialize(raw);
    ser = Buffer.from(tx.serialize());
  } catch {
    return invalid("decode");
  }
  if (ser.length < raw.length && raw.subarray(0, ser.length).equals(ser))
    return badRequest("trailing_bytes");
  if (!ser.equals(raw)) return invalid("decode");
  try {
    if (tx.message.addressTableLookups.length > 0) return invalid("lookup_tables");
    if (hasDuplicateKeys(tx.message.staticAccountKeys)) return invalid("decode");
  } catch {
    return invalid("decode");
  }
  return tx;
}

// ---------------------------------------------------------------- steps 4–5

function ed25519Verify(sig: Uint8Array, msg: Uint8Array, pub: Uint8Array): boolean {
  try {
    const key = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(pub).toString("base64url") },
      format: "jwk",
    });
    return cryptoVerify(null, msg, key, sig);
  } catch {
    return false;
  }
}

/**
 * The verdict of the last checkSigners call per transaction object, reused only while the
 * message and both signature slots are byte-identical and the context is the same (the server
 * calls it before the chain reads and checkStatic calls it again; ed25519 is verified once).
 */
const signerMemo = new WeakMap<
  VersionedTransaction,
  { bytes: Buffer; who: string; verdict: PublicKey | RelayRefusal }
>();

function signerFingerprint(tx: VersionedTransaction): Buffer | null {
  try {
    return Buffer.concat([
      Buffer.from(tx.message.serialize()),
      ...tx.signatures.map((x) => Buffer.from(x)),
    ]);
  } catch {
    return null;
  }
}

/**
 * Steps 4 and 5 only (signers and signatures). Returns the user U, or the refusal. Used by the
 * server before any chain read; `checkStatic` runs it again as its first part.
 */
export function checkSigners(
  tx: VersionedTransaction,
  ctx: Pick<CheckContext, "relay" | "roleKeys">,
): PublicKey | RelayRefusal {
  const bytes = signerFingerprint(tx);
  const who = [ctx.relay, ...ctx.roleKeys].map((k) => k.toBase58()).join(",");
  const m = signerMemo.get(tx);
  if (bytes && m?.bytes.equals(bytes) && m.who === who) return m.verdict;
  const verdict = checkSignersUncached(tx, ctx);
  if (bytes) signerMemo.set(tx, { bytes, who, verdict });
  return verdict;
}

function checkSignersUncached(
  tx: VersionedTransaction,
  ctx: Pick<CheckContext, "relay" | "roleKeys">,
): PublicKey | RelayRefusal {
  let msgBytes: Uint8Array;
  try {
    const msg = tx.message;
    if (msg.addressTableLookups.length > 0) return invalid("lookup_tables");
    const keys = msg.staticAccountKeys;
    const h = msg.header;
    // Step 4
    if (h.numRequiredSignatures !== 2 || tx.signatures.length !== 2 || keys.length < 2)
      return invalid("signers");
    const feePayer = keys[0];
    const user = keys[1];
    if (!feePayer || !user) return invalid("signers");
    // the fee payer must be a writable signer: index 0 < numRequiredSignatures − numReadonlySigned
    if (!feePayer.equals(ctx.relay) || h.numReadonlySignedAccounts > 1) return invalid("signers");
    if (user.equals(ctx.relay) || !PublicKey.isOnCurve(user.toBytes())) return invalid("signers");
    if (ctx.roleKeys.some((r) => r.equals(user))) return invalid("signers");
    if (hasDuplicateKeys(keys)) return invalid("decode");
    if (h.numReadonlyUnsignedAccounts > keys.length - h.numRequiredSignatures)
      return invalid("decode");
    msgBytes = msg.serialize();
    // Step 5
    const sig0 = tx.signatures[0];
    const sig1 = tx.signatures[1];
    if (!sig0 || sig0.length !== 64 || !sig0.every((b) => b === 0)) return invalid("signature");
    if (!sig1 || sig1.length !== 64 || !ed25519Verify(sig1, msgBytes, user.toBytes()))
      return invalid("signature");
    return user;
  } catch {
    return invalid("decode");
  }
}

// ---------------------------------------------------------------- pow_markets decoding

interface DiscInfo {
  byDisc: Map<string, string>;
}
const discCache = new WeakMap<PowCoder, DiscInfo>();

function discInfo(coder: PowCoder): DiscInfo {
  let d = discCache.get(coder);
  if (!d) {
    const byDisc = new Map<string, string>();
    for (const name of Object.keys(ALLOWED_POW_IXS)) {
      try {
        byDisc.set(Buffer.from(coder.instructionDiscriminator(name)).toString("hex"), name);
      } catch {
        // not in this IDL: never allowed
      }
    }
    d = { byDisc };
    discCache.set(coder, d);
  }
  return d;
}

function powName(coder: PowCoder, data: Uint8Array): string | null {
  if (data.length < 8) return null;
  return discInfo(coder).byDisc.get(Buffer.from(data.subarray(0, 8)).toString("hex")) ?? null;
}

type Args = Record<string, bigint | "yes" | "no">;

/** Decodes the arguments by the table, then requires the IDL coder to give back the exact bytes. */
function decodeArgs(name: string, data: Uint8Array, coder: PowCoder): Args | null {
  const layout = ALLOWED_POW_IXS[name];
  if (!layout) return null;
  const buf = Buffer.from(data);
  const out: Args = {};
  const enc: Record<string, unknown> = {};
  let off = 8;
  for (const [argName, t] of layout.args) {
    if (t === "u64") {
      if (buf.length < off + 8) return null;
      const v = buf.readBigUInt64LE(off);
      off += 8;
      out[argName] = v;
      enc[argName] = new BN(v.toString());
    } else {
      if (buf.length < off + 1) return null;
      const b = buf[off];
      off += 1;
      if (b !== 0 && b !== 1) return null;
      out[argName] = b === 0 ? "yes" : "no";
      enc[argName] = b === 0 ? { Yes: {} } : { No: {} };
    }
  }
  if (off !== buf.length) return null;
  try {
    if (!Buffer.from(coder.encodeInstruction(name, enc)).equals(buf)) return null;
  } catch {
    return null;
  }
  return out;
}

// ---------------------------------------------------------------- PDAs and ATAs

const pdaCache = new Map<string, PublicKey>();

function pda(programId: PublicKey, seed: string, extra?: Buffer): PublicKey {
  const k = `${programId.toBase58()}|${seed}|${extra ? extra.toString("hex") : ""}`;
  let v = pdaCache.get(k);
  if (!v) {
    const seeds: Uint8Array[] = [Buffer.from(seed)];
    if (extra) seeds.push(extra);
    v = PublicKey.findProgramAddressSync(seeds, programId)[0];
    if (pdaCache.size > 10_000) pdaCache.clear();
    pdaCache.set(k, v);
  }
  return v;
}

function marketPda(programId: PublicKey, marketId: bigint): PublicKey {
  const id = Buffer.alloc(8);
  id.writeBigUInt64LE(marketId);
  return pda(programId, "market", id);
}

function marketChild(programId: PublicKey, seed: string, market: PublicKey): PublicKey {
  return pda(programId, seed, market.toBuffer());
}

function userAta(owner: PublicKey, mint: PublicKey): PublicKey {
  return getAssociatedTokenAddressSync(mint, owner, false, TOKEN_PROGRAM_ID);
}

// ---------------------------------------------------------------- marketsReferenced

function marketKeyOf(
  ci: MessageCompiledInstruction,
  keys: PublicKey[],
  coder: PowCoder,
): PublicKey | null {
  const name = powName(coder, ci.data);
  if (!name) return null;
  const pos = ALLOWED_POW_IXS[name]?.accounts.indexOf("market") ?? -1;
  if (pos < 0) return null;
  const idx = ci.accountKeyIndexes[pos];
  return idx === undefined ? null : (keys[idx] ?? null);
}

/** Every market named by an allowed pow_markets instruction, once each. */
export function marketsReferenced(
  tx: VersionedTransaction,
  ctx: Pick<CheckContext, "programId" | "coder">,
): PublicKey[] {
  const out = new Map<string, PublicKey>();
  try {
    const keys = tx.message.staticAccountKeys;
    for (const ci of tx.message.compiledInstructions) {
      const pid = keys[ci.programIdIndex];
      if (!pid?.equals(ctx.programId)) continue;
      const m = marketKeyOf(ci, keys, ctx.coder);
      if (m) out.set(m.toBase58(), m);
    }
  } catch {
    return [];
  }
  return [...out.values()];
}

// ---------------------------------------------------------------- step 6 per instruction

const floorBound = (v: bigint, t: bigint): bigint => (v * (BPS - t)) / BPS;
const ceilBound = (v: bigint, t: bigint): bigint => (v * (BPS + t) + BPS - 1n) / BPS;

function arg(a: Args, name: string): bigint {
  const v = a[name];
  return typeof v === "bigint" ? v : 0n;
}

/** A market's reserves as one instruction sees them (§13 ruling 19: chained in tx order). */
interface Reserves {
  y: bigint;
  n: bigint;
  total_shares: bigint;
}

/**
 * §4 guards and argument rules on reserves `m` (fee numbers from the market `mk`). Returns the
 * failed rule, or the reserves the instruction leaves (unchanged for non-pool instructions).
 */
function argumentRule(
  name: string,
  a: Args,
  mk: MarketAccount,
  m: Reserves,
  t: bigint,
): string | Reserves {
  const yes = a.side === "yes";
  const f = BigInt(mk.fee_bps);
  const s = BigInt(mk.protocol_fee_share_bps);
  const sideRes = (): [bigint, bigint] => (yes ? [m.y, m.n] : [m.n, m.y]);
  const after = (side: bigint, other: bigint): Reserves =>
    yes ? { ...m, y: side, n: other } : { ...m, y: other, n: side };
  switch (name) {
    case "mint_set":
    case "merge_set":
      return arg(a, "amount") > 0n ? m : "zero_amount";
    case "redeem":
      return arg(a, "yes_amount") > 0n || arg(a, "no_amount") > 0n ? m : "zero_amount";
    case "dispute":
      return m;
    case "buy": {
      const amountIn = arg(a, "amount_in");
      if (amountIn === 0n) return "zero_amount";
      const [sr, or] = sideRes();
      const q = quoteBuySplit(amountIn, sr, or, f, s);
      if (!q) return "no_quote";
      const minOut = arg(a, "min_out");
      if (minOut < 1n || minOut < floorBound(q.out, t)) return "guard_min_out";
      return after(q.new_reserve_bought, q.new_reserve_other);
    }
    case "sell": {
      const r = arg(a, "amount_out");
      if (r === 0n) return "zero_amount";
      const [sr, or] = sideRes();
      const q = quoteSellSplit(r, sr, or, f, s);
      if (!q) return "no_quote";
      // §13 ruling 1: t⁺ = tokens_in(r + 1), or tokens_in(r) when r + 1 has no quote
      const next = r < U64_MAX ? quoteSellSplit(r + 1n, sr, or, f, s) : null;
      const tPlus = next ? next.tokens_in : q.tokens_in;
      if (arg(a, "max_in") > ceilBound(tPlus, t)) return "guard_max_in";
      return after(q.new_reserve_sold, q.new_reserve_other);
    }
    case "add_liquidity": {
      const amount = arg(a, "amount");
      if (amount === 0n) return "zero_amount";
      const q = quoteAddLiquidity(amount, m.y, m.n, m.total_shares);
      if (!q) return "no_quote";
      const fs = floorBound(q.shares, t);
      const minShares = fs < 1n ? 1n : fs;
      if (arg(a, "min_shares") < minShares) return "guard_min_shares";
      if (arg(a, "max_yes_in") > ceilBound(q.add_yes, t)) return "guard_max_yes_in";
      if (arg(a, "max_no_in") > ceilBound(q.add_no, t)) return "guard_max_no_in";
      return { y: m.y + q.add_yes, n: m.n + q.add_no, total_shares: m.total_shares + q.shares };
    }
    case "remove_liquidity": {
      const shares = arg(a, "shares");
      if (shares === 0n) return "zero_amount";
      const q = quoteRemoveLiquidity(shares, m.y, m.n, m.total_shares);
      if (!q) return "no_quote";
      if (arg(a, "min_yes_out") < floorBound(q.yes_out, t)) return "guard_min_yes_out";
      if (arg(a, "min_no_out") < floorBound(q.no_out, t)) return "guard_min_no_out";
      return { y: m.y - q.yes_out, n: m.n - q.no_out, total_shares: m.total_shares - shares };
    }
    default:
      return "instruction_not_allowed";
  }
}

function checkPow(
  i: number,
  ci: MessageCompiledInstruction,
  keys: PublicKey[],
  user: PublicKey,
  ctx: CheckContext,
  reserves: Map<string, Reserves>,
): string | RelayRefusal {
  const name = powName(ctx.coder, ci.data);
  const layout = name ? ALLOWED_POW_IXS[name] : undefined;
  if (!name || !layout) return notAllowed(`ix ${i}: instruction_not_allowed`);
  if (ci.accountKeyIndexes.length !== layout.accounts.length)
    return notAllowed(`ix ${i}: account_count`);
  const args = decodeArgs(name, ci.data, ctx.coder);
  if (!args) return notAllowed(`ix ${i}: data`);

  const pid = ctx.programId;
  let market: PublicKey | null = null;
  let marketData: MarketAccount | null = null;
  for (const [k, slot] of layout.accounts.entries()) {
    const idx = ci.accountKeyIndexes[k];
    const key = idx === undefined ? undefined : keys[idx];
    if (!key) return notAllowed(`ix ${i}: account_index`);
    if (slot === "market") {
      const m = ctx.markets.get(key.toBase58());
      if (!m) return { status: 400, error: "unknown_market", reason: `ix ${i}: market` };
      if (!marketPda(pid, m.market_id).equals(key)) return notAllowed(`ix ${i}: market`);
      market = key;
      marketData = m;
      continue;
    }
    let want: PublicKey | null;
    const child = (seed: string): PublicKey | null =>
      market ? marketChild(pid, seed, market) : null;
    switch (slot) {
      case "user":
      case "disputer":
        want = user;
        break;
      case "config":
        want = pda(pid, "config");
        break;
      case "yes_mint":
        want = child("yes");
        break;
      case "no_mint":
        want = child("no");
        break;
      case "lp_mint":
        want = child("lp");
        break;
      case "vault":
      case "pool_yes":
      case "pool_no":
        want = child(slot);
        break;
      case "bond_escrow":
        want = child("bond");
        break;
      case "fee_vault":
        want = ctx.feeVault;
        break;
      case "usdc_mint":
        want = ctx.usdcMint;
        break;
      case "user_usdc":
      case "disputer_usdc":
        want = userAta(user, ctx.usdcMint);
        break;
      case "user_yes": {
        const mint = child("yes");
        want = mint ? userAta(user, mint) : null;
        break;
      }
      case "user_no": {
        const mint = child("no");
        want = mint ? userAta(user, mint) : null;
        break;
      }
      case "user_lp": {
        const mint = child("lp");
        want = mint ? userAta(user, mint) : null;
        break;
      }
      case "user_outcome": {
        const mint = child(args.side === "yes" ? "yes" : "no");
        want = mint ? userAta(user, mint) : null;
        break;
      }
      case "token_program":
        want = TOKEN_PROGRAM_ID;
        break;
      case "system_program":
        want = SystemProgram.programId;
        break;
      default:
        want = null; // an account the relay does not know: fail closed
    }
    if (!want?.equals(key)) {
      const rule = slot === "user" || slot === "disputer" ? "signer_not_user" : slot;
      return notAllowed(`ix ${i}: ${rule}`);
    }
  }
  if (!marketData || !market) return notAllowed(`ix ${i}: market`);
  const mk = market.toBase58();
  const current = reserves.get(mk) ?? {
    y: marketData.y,
    n: marketData.n,
    total_shares: marketData.total_shares,
  };
  const r = argumentRule(name, args, marketData, current, BigInt(ctx.maxSlippageBps));
  if (typeof r === "string") return notAllowed(`ix ${i}: ${r}`);
  reserves.set(mk, r);
  return name;
}

// ---------------------------------------------------------------- steps 4–7

/** Steps 4–7 (pure). The markets named by the transaction must already be in ctx.markets. */
export function checkStatic(tx: VersionedTransaction, ctx: CheckContext): CheckedTx | RelayRefusal {
  const signers = checkSigners(tx, ctx);
  if (!(signers instanceof PublicKey)) return signers;
  const user = signers;
  try {
    return checkInstructions(tx, ctx, user);
  } catch {
    return invalid("decode");
  }
}

function checkInstructions(
  tx: VersionedTransaction,
  ctx: CheckContext,
  user: PublicKey,
): CheckedTx | RelayRefusal {
  const keys = tx.message.staticAccountKeys;
  const ixs = tx.message.compiledInstructions;

  // Step 6: indexes, counts
  for (const [i, ci] of ixs.entries()) {
    if (ci.programIdIndex >= keys.length || ci.accountKeyIndexes.some((x) => x >= keys.length))
      return notAllowed(`ix ${i}: account_index`);
  }
  const isLighthouse = (ci: MessageCompiledInstruction): boolean =>
    keys[ci.programIdIndex]?.equals(LIGHTHOUSE_PROGRAM_ID) === true;
  const lighthouseCount = ixs.filter(isLighthouse).length;
  if (ixs.length > MAX_TOTAL_INSTRUCTIONS || ixs.length - lighthouseCount > MAX_INSTRUCTIONS)
    return notAllowed("too_many_instructions");
  if (lighthouseCount > MAX_LIGHTHOUSE_INSTRUCTIONS)
    return notAllowed("too_many_lighthouse_instructions");
  const isProgram = (ci: MessageCompiledInstruction): boolean =>
    keys[ci.programIdIndex]?.equals(ctx.programId) === true;
  if (ixs.filter(isProgram).length > MAX_PROGRAM_INSTRUCTIONS)
    return notAllowed("too_many_program_instructions");

  // Mints a relay- or user-paid CreateIdempotent may create: USDC and the mints of named markets.
  // §13 ruling 3: every named market must have been read (owned by the program, decodes).
  const allowedMints = new Set<string>([ctx.usdcMint.toBase58()]);
  for (const m of marketsReferenced(tx, ctx)) {
    const data = ctx.markets.get(m.toBase58());
    if (!data) return { status: 400, error: "unknown_market", reason: "market" };
    if (!marketPda(ctx.programId, data.market_id).equals(m)) continue;
    for (const seed of ["yes", "no", "lp"])
      allowedMints.add(marketChild(ctx.programId, seed, m).toBase58());
  }

  const ixNames: string[] = [];
  const reserves = new Map<string, Reserves>();
  const ataSeen = new Set<string>();
  const ataCreatesByRelay: CheckedTx["ataCreatesByRelay"] = [];
  let cuLimit: number | null = null;
  let cuPrice: bigint | null = null;
  let nonCb = 0;
  // Message indexes an app instruction needs writable (§13 ruling 30: Lighthouse may not add any).
  const needWritable = new Set<number>([0]);

  for (const [i, ci] of ixs.entries()) {
    const program = keys[ci.programIdIndex];
    if (!program) return notAllowed(`ix ${i}: account_index`);
    if (program.equals(ctx.programId)) {
      nonCb++;
      const r = checkPow(i, ci, keys, user, ctx, reserves);
      if (typeof r !== "string") return r;
      ixNames.push(r);
      const slots = ALLOWED_POW_IXS[r]?.accounts ?? [];
      const writable = POW_WRITABLE[r] ?? [];
      for (const [k, slot] of slots.entries()) {
        const idx = ci.accountKeyIndexes[k];
        if (idx !== undefined && writable.includes(slot)) needWritable.add(idx);
      }
    } else if (program.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
      nonCb++;
      const d = ci.data;
      if (d.length !== 1 || d[0] !== ATA_CREATE_IDEMPOTENT)
        return notAllowed(`ix ${i}: ata_instruction_not_allowed`);
      if (ci.accountKeyIndexes.length !== ATA_ACCOUNTS) return notAllowed(`ix ${i}: ata_accounts`);
      const [payer, ata, owner, mint, sys, tokenProgram] = ci.accountKeyIndexes.map((x) => keys[x]);
      if (!payer || !ata || !owner || !mint || !sys || !tokenProgram)
        return notAllowed(`ix ${i}: account_index`);
      const relayPays = payer.equals(ctx.relay);
      if (!relayPays && !payer.equals(user)) return notAllowed(`ix ${i}: ata_payer`);
      if (!owner.equals(user)) return notAllowed(`ix ${i}: ata_owner`);
      if (!sys.equals(SystemProgram.programId)) return notAllowed(`ix ${i}: ata_system_program`);
      if (!tokenProgram.equals(TOKEN_PROGRAM_ID)) return notAllowed(`ix ${i}: ata_token_program`);
      if (!allowedMints.has(mint.toBase58())) return notAllowed(`ix ${i}: ata_mint`);
      if (!userAta(user, mint).equals(ata)) return notAllowed(`ix ${i}: ata_address`);
      if (ataSeen.has(ata.toBase58())) return notAllowed(`ix ${i}: duplicate_ata_create`);
      ataSeen.add(ata.toBase58());
      if (relayPays) ataCreatesByRelay.push({ ata, owner, mint });
      for (const k of [0, 1]) {
        const idx = ci.accountKeyIndexes[k];
        if (idx !== undefined) needWritable.add(idx);
      }
    } else if (program.equals(ComputeBudgetProgram.programId)) {
      if (ci.accountKeyIndexes.length !== 0) return notAllowed(`ix ${i}: compute_budget_accounts`);
      const d = Buffer.from(ci.data);
      if (d.length === 5 && d[0] === CU_SET_LIMIT) {
        if (cuLimit !== null) return notAllowed(`ix ${i}: duplicate_cu_limit`);
        cuLimit = d.readUInt32LE(1);
        if (cuLimit > MAX_CU_LIMIT) return notAllowed(`ix ${i}: cu_limit_too_high`);
      } else if (d.length === 9 && d[0] === CU_SET_PRICE) {
        if (cuPrice !== null) return notAllowed(`ix ${i}: duplicate_cu_price`);
        cuPrice = d.readBigUInt64LE(1);
        if (cuPrice > BigInt(ctx.maxCuPrice)) return notAllowed(`ix ${i}: cu_price_too_high`);
      } else return notAllowed(`ix ${i}: compute_budget_not_allowed`);
    } else if (program.equals(LIGHTHOUSE_PROGRAM_ID)) {
      // §13 ruling 30: wallet guard assertions; their accounts are checked after this loop
      nonCb++;
      const d = ci.data[0];
      if (d === undefined || d < LIGHTHOUSE_ASSERT_MIN || d > LIGHTHOUSE_ASSERT_MAX)
        return notAllowed(`ix ${i}: lighthouse_instruction_not_allowed`);
    } else return notAllowed(`ix ${i}: program_not_allowed`);
  }
  // §13 ruling 30: a Lighthouse assert may name accounts other instructions use (fee payer and
  // user included) in the role they already have, and new accounts only read-only (no new signer
  // is possible: exactly two signatures are required).
  const h = tx.message.header;
  const isWritable = (k: number): boolean =>
    k < h.numRequiredSignatures
      ? k < h.numRequiredSignatures - h.numReadonlySignedAccounts
      : k < keys.length - h.numReadonlyUnsignedAccounts;
  for (const [i, ci] of ixs.entries()) {
    if (!isLighthouse(ci)) continue;
    for (const idx of ci.accountKeyIndexes)
      if (isWritable(idx) && !needWritable.has(idx))
        return notAllowed(`ix ${i}: lighthouse_writable_account`);
  }
  // Every account's message flags match what our own instructions require: nothing is writable
  // that no app instruction writes (a wallet cannot upgrade, e.g., the Config PDA or the user).
  for (let k = 0; k < keys.length; k++)
    if (isWritable(k) && !needWritable.has(k)) return notAllowed("writable_account");
  // §13 ruling 2
  if (ixNames.length === 0) return notAllowed("no_program_instruction");

  // Step 7: the relay (index 0) only as fee payer and as payer of an ATA CreateIdempotent.
  for (const ci of ixs) {
    if (isLighthouse(ci)) continue; // read-only asserts may name the fee payer (ruling 30)
    const isAta = keys[ci.programIdIndex]?.equals(ASSOCIATED_TOKEN_PROGRAM_ID) === true;
    for (const [j, idx] of ci.accountKeyIndexes.entries())
      if ((idx === 0 || keys[idx]?.equals(ctx.relay) === true) && !(isAta && j === 0))
        return notAllowed("payer_use");
    if (ci.programIdIndex === 0) return notAllowed("payer_use");
  }

  return {
    tx,
    user,
    ixNames,
    ataCreatesByRelay,
    cuLimit: cuLimit ?? Math.min(DEFAULT_CU_PER_IX * nonCb, MAX_DEFAULT_CU),
    cuPrice: Number(cuPrice ?? 0n),
  };
}

// ---------------------------------------------------------------- steps 10–11 (pure parts)

function rentFor(c: CheckedTx, rentLamports: number, missingAtas: number): number {
  return rentLamports * Math.max(0, Math.min(missingAtas, c.ataCreatesByRelay.length));
}

/** §13 rulings 9 and 15: getFeeForMessage (incl. the priority fee) + rent × relay-paid creates. */
export function maxCostLamports(
  c: CheckedTx,
  feeLamports: number,
  rentLamports: number,
  missingAtas: number,
): number {
  // §13 ruling 15: every relay-paid create counts, whether or not the ATA exists right now.
  return feeLamports + rentLamports * Math.max(c.ataCreatesByRelay.length, missingAtas);
}

/** Step 11: err == null, units ≤ the CU limit (when reported), relay loss ≤ fee + rent × missing. */
export function simulationOk(
  sim: {
    err: unknown;
    unitsConsumed?: number;
    relayLamportsBefore: number;
    relayLamportsAfter: number;
  },
  c: CheckedTx,
  feeLamports: number,
  rentLamports: number,
  missingAtas: number,
): boolean {
  if (sim.err !== null && sim.err !== undefined) return false;
  if (sim.unitsConsumed !== undefined && sim.unitsConsumed > c.cuLimit) return false;
  const spent = sim.relayLamportsBefore - sim.relayLamportsAfter;
  return spent <= feeLamports + rentFor(c, rentLamports, missingAtas);
}
