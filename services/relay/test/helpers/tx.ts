// Builder of test transactions for the fee relay (docs/relay.md §10). Everything here is built from
// the spec only: account orders and flags from the IDL (target/idl/pow_markets.json), PDAs from
// SPEC §7, guards from docs/webapp.md §5.2 computed with the test-side reference AMM, and the two
// ways a wallet signs as non-fee-payer from docs/webapp.md §2.3 (embedded: signMessage over the
// serialized message + addSignature; external: the wallet's own signTransaction / partialSign).
// No relay source is imported here.
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type AccountMeta,
} from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import anchor from "@anchor-lang/core";
import { ed25519 } from "@noble/curves/ed25519";
import { createCoder, loadIdl, type PowCoder } from "../../../common/src/idl.ts";
import type { MarketAccount } from "../../../common/src/types.ts";
import {
  ATA_PROGRAM_ID,
  IDL_PATH,
  PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "../../../common/test/helpers/env.ts";
import { idlAccounts, pdas, testCoder } from "../../../common/test/helpers/program.ts";
import {
  encodeConfig,
  encodeMarket,
  rentExempt,
  type MarketFields,
} from "../../../common/test/fixtures/builder.ts";
import * as amm from "./ref-amm.ts";

const { BN } = anchor;

// ---------------------------------------------------------------- actors and constants

export const TOKEN_2022_PROGRAM_ID = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLZ6qYGz9F8VKRqSJD");
export const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
export const ED25519_PROGRAM_ID = new PublicKey("Ed25519SigVerify111111111111111111111111111");
export const BPF_LOADER_UPGRADEABLE = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
export const ALT_PROGRAM_ID = new PublicKey("AddressLookupTab1e1111111111111111111111111");

/** The relay's own key (fee payer). Throwaway, generated per test process. */
export const RELAY = Keypair.generate();
/** A user signing like a Privy embedded wallet (signMessage + addSignature). */
export const EMBEDDED = Keypair.generate();
/** A user signing like an external Wallet Standard wallet (signTransaction / partialSign). */
export const EXTERNAL = Keypair.generate();
/** Somebody else (proceeds must never go to them). */
export const OTHER = Keypair.generate();

export const ADMIN = Keypair.generate();
export const MINT_AUTHORITY = Keypair.generate();
export const FAUCET_WALLET = Keypair.generate();
export const KEEPER = Keypair.generate();
export const ORACLE1 = Keypair.generate();
export const ORACLE2 = Keypair.generate();
export const ROLE_KEYS: Keypair[] = [
  ADMIN,
  MINT_AUTHORITY,
  FAUCET_WALLET,
  KEEPER,
  ORACLE1,
  ORACLE2,
];

/** Fixed (seeded) so the shared wallet-mods vectors are reproducible. */
export const USDC_MINT = Keypair.fromSeed(new Uint8Array(32).fill(0x55)).publicKey;
export const CONFIG_PDA = pdas.config()[0];
export const FEE_VAULT = pdas.feeVault()[0];
export const BLOCKHASH = "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi";
export const OTHER_BLOCKHASH = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
export const RENT_165 = rentExempt(165);
export const U64_MAX = (1n << 64n) - 1n;

export const coder: PowCoder = createCoder(loadIdl(IDL_PATH, PROGRAM_ID));

// ---------------------------------------------------------------- markets

export const MARKET_A_ID = 7n;
export const MARKET_B_ID = 8n;
/** Not in the chain fixture (never created). */
export const MARKET_GHOST_ID = 99n;

export interface MarketKeys {
  id: bigint;
  address: PublicKey;
  yesMint: PublicKey;
  noMint: PublicKey;
  lpMint: PublicKey;
  vault: PublicKey;
  poolYes: PublicKey;
  poolNo: PublicKey;
  lpLocked: PublicKey;
  bond: PublicKey;
}

export function marketKeys(id: bigint): MarketKeys {
  const address = pdas.market(id)[0];
  return {
    id,
    address,
    yesMint: pdas.yesMint(address)[0],
    noMint: pdas.noMint(address)[0],
    lpMint: pdas.lpMint(address)[0],
    vault: pdas.vault(address)[0],
    poolYes: pdas.poolYes(address)[0],
    poolNo: pdas.poolNo(address)[0],
    lpLocked: pdas.lpLocked(address)[0],
    bond: pdas.bond(address)[0],
  };
}

export const MA = marketKeys(MARKET_A_ID);
export const MB = marketKeys(MARKET_B_ID);
export const MGHOST = marketKeys(MARKET_GHOST_ID);

export const T0 = 1_796_083_200n; // 2026-12-01T00:00:00Z

export function marketFields(id: bigint, over: Partial<MarketFields> = {}): MarketFields {
  return {
    marketId: id,
    resort: "Alta",
    thresholdMm: 300,
    windowStart: T0 + 86_400n,
    windowEnd: T0 + 4n * 86_400n,
    sourceId: 7,
    rulesHash: new Uint8Array(32),
    openingPBps: 4600,
    lowConfidence: false,
    feeBps: 200,
    protocolFeeShareBps: 2500,
    disputeWindow: 43_200n,
    disputeBond: 5_000_000n,
    status: "Trading",
    y: 1_000_000_000n,
    n: 852_000_000n,
    totalShares: 1_000_000_000n,
    outcome: null,
    reportOutcome: null,
    reportValueMm: 0,
    reportObservedUntil: 0n,
    reportRawDataHash: new Uint8Array(32),
    lastReportNonce: 0n,
    proposedAt: 0n,
    disputeDeadline: 0n,
    disputer: PublicKey.default,
    disputedAt: 0n,
    bumps: {
      bump: pdas.market(id)[1],
      yesMint: pdas.yesMint(pdas.market(id)[0])[1],
      noMint: pdas.noMint(pdas.market(id)[0])[1],
      lpMint: pdas.lpMint(pdas.market(id)[0])[1],
      vault: pdas.vault(pdas.market(id)[0])[1],
      poolYes: pdas.poolYes(pdas.market(id)[0])[1],
      poolNo: pdas.poolNo(pdas.market(id)[0])[1],
      bondEscrow: pdas.bond(pdas.market(id)[0])[1],
    },
    ...over,
  };
}

/** Market A: trading, y > n. Market B: proposed (for dispute), y < n, other fee numbers. */
export const FIELDS_A = marketFields(MARKET_A_ID);
export const FIELDS_B = marketFields(MARKET_B_ID, {
  status: "Proposed",
  y: 700_000_000n,
  n: 1_300_000_000n,
  totalShares: 950_000_000n,
  feeBps: 300,
  protocolFeeShareBps: 1000,
  reportOutcome: "Yes",
  proposedAt: T0,
  disputeDeadline: T0 + 43_200n,
});

export async function marketData(f: MarketFields): Promise<Buffer> {
  return encodeMarket(f);
}

export async function configData(): Promise<Buffer> {
  return encodeConfig({
    admin: ADMIN.publicKey,
    usdcMint: USDC_MINT,
    feeBps: 200,
    protocolFeeShareBps: 2500,
    oracleSigners: [ORACLE1.publicKey, ORACLE2.publicKey],
    threshold: 2,
    disputeWindow: 43_200n,
    disputeBond: 5_000_000n,
    paused: false,
    nextMarketId: 100n,
    bump: pdas.config()[1],
    feeVaultBump: pdas.feeVault()[1],
  });
}

/** Decoded markets keyed by base58 address, as CheckContext.markets expects. */
export async function marketsMap(
  fields: MarketFields[] = [FIELDS_A, FIELDS_B],
): Promise<Map<string, MarketAccount>> {
  const m = new Map<string, MarketAccount>();
  for (const f of fields)
    m.set(pdas.market(f.marketId)[0].toBase58(), coder.decodeMarket(await encodeMarket(f)));
  return m;
}

// ---------------------------------------------------------------- check context

export interface TestCheckContext {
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

export async function checkContext(
  over: Partial<TestCheckContext> = {},
): Promise<TestCheckContext> {
  return {
    relay: RELAY.publicKey,
    programId: PROGRAM_ID,
    usdcMint: USDC_MINT,
    feeVault: FEE_VAULT,
    roleKeys: ROLE_KEYS.map((k) => k.publicKey),
    coder,
    markets: await marketsMap(),
    maxCuPrice: 5_000,
    maxSlippageBps: 500,
    ...over,
  };
}

// ---------------------------------------------------------------- token accounts

export function ata(owner: PublicKey, mint: PublicKey): PublicKey {
  return getAssociatedTokenAddressSync(mint, owner, true);
}

export type Side = "yes" | "no";

export function sideMint(m: MarketKeys, side: Side): PublicKey {
  return side === "yes" ? m.yesMint : m.noMint;
}

// ---------------------------------------------------------------- pow_markets instructions

/** The spec-correct account for every IDL account name (docs/relay.md §4 table). */
export function specAccounts(
  user: PublicKey,
  m: MarketKeys,
  side: Side = "yes",
): Record<string, PublicKey> {
  return {
    user,
    disputer: user,
    config: CONFIG_PDA,
    market: m.address,
    yes_mint: m.yesMint,
    no_mint: m.noMint,
    lp_mint: m.lpMint,
    vault: m.vault,
    pool_yes: m.poolYes,
    pool_no: m.poolNo,
    fee_vault: FEE_VAULT,
    bond_escrow: m.bond,
    usdc_mint: USDC_MINT,
    user_usdc: ata(user, USDC_MINT),
    disputer_usdc: ata(user, USDC_MINT),
    user_yes: ata(user, m.yesMint),
    user_no: ata(user, m.noMint),
    user_lp: ata(user, m.lpMint),
    user_outcome: ata(user, sideMint(m, side)),
    token_program: TOKEN_PROGRAM_ID,
    system_program: SYSTEM_PROGRAM_ID,
  };
}

function bnArgs(args: Record<string, unknown>): Record<string, unknown> {
  const conv = (v: unknown): unknown => {
    if (typeof v === "bigint") return new BN(v.toString());
    if (v === "yes") return { Yes: {} };
    if (v === "no") return { No: {} };
    if (v instanceof PublicKey || Array.isArray(v) || v === null || typeof v !== "object") return v;
    return bnArgs(v as Record<string, unknown>);
  };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) out[k] = conv(v);
  return out;
}

export interface PowIxOpts {
  /** Replace named accounts (keeps the IDL flags of the slot). */
  replace?: Record<string, PublicKey>;
  /** Override the signer/writable flags of named slots. */
  flags?: Record<string, { isSigner?: boolean; isWritable?: boolean }>;
  /** Extra metas appended after the IDL accounts. */
  extra?: AccountMeta[];
  /** Drop the last n IDL accounts. */
  dropLast?: number;
  /** Raw data instead of the encoded args. */
  data?: Buffer;
}

/** Any pow_markets instruction, accounts in IDL order with IDL flags, args through the IDL coder. */
export function powIx(
  name: string,
  args: Record<string, unknown>,
  accounts: Record<string, PublicKey>,
  o: PowIxOpts = {},
): TransactionInstruction {
  const list = idlAccounts(name);
  let keys: AccountMeta[] = list.map((a) => {
    const pk =
      o.replace?.[a.name] ?? accounts[a.name] ?? (a.address ? new PublicKey(a.address) : null);
    if (!pk) throw new Error(`no account for ${name}.${a.name}`);
    const f = o.flags?.[a.name] ?? {};
    return {
      pubkey: pk,
      isSigner: f.isSigner ?? a.signer === true,
      isWritable: f.isWritable ?? a.writable === true,
    };
  });
  if (o.dropLast) keys = keys.slice(0, keys.length - o.dropLast);
  if (o.extra) keys = keys.concat(o.extra);
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys,
    data: o.data ?? testCoder.instruction.encode(name, bnArgs(args)),
  });
}

export const ix = {
  mintSet: (u: PublicKey, m: MarketKeys, amount: bigint, o?: PowIxOpts) =>
    powIx("mint_set", { amount }, specAccounts(u, m), o),
  mergeSet: (u: PublicKey, m: MarketKeys, amount: bigint, o?: PowIxOpts) =>
    powIx("merge_set", { amount }, specAccounts(u, m), o),
  buy: (u: PublicKey, m: MarketKeys, side: Side, amountIn: bigint, minOut: bigint, o?: PowIxOpts) =>
    powIx("buy", { side, amount_in: amountIn, min_out: minOut }, specAccounts(u, m, side), o),
  sell: (
    u: PublicKey,
    m: MarketKeys,
    side: Side,
    amountOut: bigint,
    maxIn: bigint,
    o?: PowIxOpts,
  ) => powIx("sell", { side, amount_out: amountOut, max_in: maxIn }, specAccounts(u, m, side), o),
  addLiquidity: (
    u: PublicKey,
    m: MarketKeys,
    amount: bigint,
    minShares: bigint,
    maxYesIn: bigint,
    maxNoIn: bigint,
    o?: PowIxOpts,
  ) =>
    powIx(
      "add_liquidity",
      { amount, min_shares: minShares, max_yes_in: maxYesIn, max_no_in: maxNoIn },
      specAccounts(u, m),
      o,
    ),
  removeLiquidity: (
    u: PublicKey,
    m: MarketKeys,
    shares: bigint,
    minYesOut: bigint,
    minNoOut: bigint,
    o?: PowIxOpts,
  ) =>
    powIx(
      "remove_liquidity",
      { shares, min_yes_out: minYesOut, min_no_out: minNoOut },
      specAccounts(u, m),
      o,
    ),
  redeem: (u: PublicKey, m: MarketKeys, yes: bigint, no: bigint, o?: PowIxOpts) =>
    powIx("redeem", { yes_amount: yes, no_amount: no }, specAccounts(u, m), o),
  dispute: (u: PublicKey, m: MarketKeys, o?: PowIxOpts) =>
    powIx("dispute", {}, specAccounts(u, m), o),
};

/** CreateIdempotent exactly as docs/webapp.md §5.3 (payer = relay when the relay is on). */
export function ataCreate(
  payer: PublicKey,
  owner: PublicKey,
  mint: PublicKey,
  o: { ata?: PublicKey; tokenProgram?: PublicKey; data?: Buffer; extra?: AccountMeta[] } = {},
): TransactionInstruction {
  const tp = o.tokenProgram ?? TOKEN_PROGRAM_ID;
  const i = createAssociatedTokenAccountIdempotentInstruction(
    payer,
    o.ata ?? getAssociatedTokenAddressSync(mint, owner, true, tp),
    owner,
    mint,
    tp,
  );
  if (o.data) i.data = o.data;
  if (o.extra) i.keys.push(...o.extra);
  return i;
}

// ---------------------------------------------------------------- Lighthouse (ruling 30)

/** Lighthouse program; discriminators are the 1-byte values generated in lighthouse-sdk 3.0.0. */
export const LIGHTHOUSE_PROGRAM_ID = new PublicKey("L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95");
export const SPL_ACCOUNT_COMPRESSION_ID = new PublicKey(
  "cmtDvXumGCrqC1Age74AVPhSRVXJMd8PJS91L8KbNCK",
);
export const LH = {
  MemoryWrite: 0,
  MemoryClose: 1,
  AssertAccountData: 2,
  AssertAccountDataMulti: 3,
  AssertAccountDelta: 4,
  AssertAccountInfo: 5,
  AssertAccountInfoMulti: 6,
  AssertMintAccount: 7,
  AssertMintAccountMulti: 8,
  AssertTokenAccount: 9,
  AssertTokenAccountMulti: 10,
  AssertStakeAccount: 11,
  AssertStakeAccountMulti: 12,
  AssertUpgradeableLoaderAccount: 13,
  AssertUpgradeableLoaderAccountMulti: 14,
  AssertSysvarClock: 15,
  AssertMerkleTreeAccount: 16,
  AssertBubblegumTreeConfigAccount: 17,
} as const;
/** The assert discriminators ruling 30 allows (2–15); 16/17 are not on its list. */
export const LH_ALLOWED = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];

const u64le = (v: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
};
const ro = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: false });

export const lh = {
  raw: (data: number[] | Buffer, keys: AccountMeta[] = []) =>
    new TransactionInstruction({ programId: LIGHTHOUSE_PROGRAM_ID, keys, data: Buffer.from(data) }),
  /** AssertAccountInfoMulti [KnownOwner == System, DataLength == 0]: Phantom's "System-owned, no data". */
  systemOwnedNoData: (target: PublicKey) =>
    lh.raw(
      Buffer.concat([
        Buffer.from([LH.AssertAccountInfoMulti, 0, 2, 3, 0, 0, 1]),
        u64le(0n),
        Buffer.from([0]),
      ]),
      [ro(target)],
    ),
  /** AssertAccountInfo Lamports >= value. */
  lamportsAtLeast: (target: PublicKey, value: bigint) =>
    lh.raw(
      Buffer.concat([Buffer.from([LH.AssertAccountInfo, 0, 0]), u64le(value), Buffer.from([4])]),
      [ro(target)],
    ),
  /** AssertTokenAccount Owner == owner. */
  tokenOwner: (target: PublicKey, owner: PublicKey) =>
    lh.raw(
      Buffer.concat([
        Buffer.from([LH.AssertTokenAccount, 0, 1]),
        owner.toBuffer(),
        Buffer.from([0]),
      ]),
      [ro(target)],
    ),
  /** AssertSysvarClock Slot <= value (no accounts). */
  slotAtMost: (value: bigint) =>
    lh.raw(
      Buffer.concat([Buffer.from([LH.AssertSysvarClock, 0, 0]), u64le(value), Buffer.from([5])]),
    ),
  /** AssertMintAccount Supply >= value. */
  mintSupplyAtLeast: (mint: PublicKey, value: bigint) =>
    lh.raw(
      Buffer.concat([Buffer.from([LH.AssertMintAccount, 0, 1]), u64le(value), Buffer.from([4])]),
      [ro(mint)],
    ),
  /** AssertMerkleTreeAccount VerifyLeaf (16; not an allowed assert under ruling 30). */
  merkleVerifyLeaf: (tree: PublicKey, root: PublicKey) => {
    const idx = Buffer.alloc(4);
    return lh.raw(
      Buffer.concat([Buffer.from([LH.AssertMerkleTreeAccount, 0, 0]), idx, Buffer.alloc(32, 7)]),
      [ro(tree), ro(root), ro(SPL_ACCOUNT_COMPRESSION_ID)],
    );
  },
  /** Lighthouse memory PDA: ["memory", payer, memoryId]. */
  memoryPda: (payer: PublicKey, memoryId = 0) =>
    PublicKey.findProgramAddressSync(
      [Buffer.from("memory"), payer.toBuffer(), Buffer.from([memoryId])],
      LIGHTHOUSE_PROGRAM_ID,
    ),
  /** MemoryWrite (0), real layout: [programId, systemProgram, payer (w, s), memory (w), sourceAccount]. */
  memoryWrite: (payer: PublicKey, source: PublicKey) => {
    const [memory, bump] = lh.memoryPda(payer);
    // memoryId 0, bump, writeOffset LEB128(0), WriteType::AccountData { offset: 0u16, dataLength: 8u16 }
    return lh.raw(Buffer.from([LH.MemoryWrite, 0, bump, 0, 0, 0, 0, 8, 0]), [
      ro(LIGHTHOUSE_PROGRAM_ID),
      ro(SYSTEM_PROGRAM_ID),
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: memory, isSigner: false, isWritable: true },
      ro(source),
    ]);
  },
  /** MemoryClose (1), real layout: [programId, payer (w, s), memory (w)]. */
  memoryClose: (payer: PublicKey) => {
    const [memory, bump] = lh.memoryPda(payer);
    return lh.raw(Buffer.from([LH.MemoryClose, 0, bump]), [
      ro(LIGHTHOUSE_PROGRAM_ID),
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: memory, isSigner: false, isWritable: true },
    ]);
  },
  /** Any discriminator with minimal bytes, naming `keys`. */
  disc: (d: number, keys: AccountMeta[] = []) => lh.raw([d, 0], keys),
};

export const cu = {
  limit: (units: number) => ComputeBudgetProgram.setComputeUnitLimit({ units }),
  price: (microLamports: number | bigint) =>
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports }),
  heap: (bytes: number) => ComputeBudgetProgram.requestHeapFrame({ bytes }),
  /** SetLoadedAccountsDataSizeLimit (discriminator 4, u32 LE). */
  loadedAccounts: (bytes: number) => {
    const d = Buffer.alloc(5);
    d.writeUInt8(4, 0);
    d.writeUInt32LE(bytes, 1);
    return new TransactionInstruction({
      programId: ComputeBudgetProgram.programId,
      keys: [],
      data: d,
    });
  },
};

// ---------------------------------------------------------------- guards (docs/webapp.md §5.2)

export const BPS = 10_000n;
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

export interface Pool {
  y: bigint;
  n: bigint;
  totalShares: bigint;
  feeBps: bigint;
  shareBps: bigint;
}

export function poolOf(f: MarketFields): Pool {
  return {
    y: f.y,
    n: f.n,
    totalShares: f.totalShares,
    feeBps: BigInt(f.feeBps),
    shareBps: BigInt(f.protocolFeeShareBps),
  };
}

export const POOL_A = poolOf(FIELDS_A);
export const POOL_B = poolOf(FIELDS_B);

function sideReserves(p: Pool, side: Side): [bigint, bigint] {
  return side === "yes" ? [p.y, p.n] : [p.n, p.y];
}

export function quoteBuy(p: Pool, side: Side, amountIn: bigint): amm.BuySplit | null {
  const [s, o] = sideReserves(p, side);
  return amm.quoteBuySplit(amountIn, s, o, p.feeBps, p.shareBps);
}
export function quoteSell(p: Pool, side: Side, amountOut: bigint): amm.SellSplit | null {
  const [s, o] = sideReserves(p, side);
  return amm.quoteSellSplit(amountOut, s, o, p.feeBps, p.shareBps);
}
export function quoteAdd(p: Pool, amount: bigint) {
  return amm.quoteAddLiquidity(amount, p.y, p.n, p.totalShares);
}
export function quoteRemove(p: Pool, shares: bigint) {
  return amm.quoteRemoveLiquidity(shares, p.y, p.n, p.totalShares);
}

/** The relay's bounds (docs/relay.md §4) for tolerance T in bps. */
export const bound = {
  buyMinOut: (out: bigint, t: number) => {
    const b = (out * (BPS - BigInt(t))) / BPS;
    return b < 1n ? 1n : b;
  },
  sellMaxIn: (tokensIn: bigint, t: number) => ceilDiv(tokensIn * (BPS + BigInt(t)), BPS),
  /**
   * docs/relay.md §13 ruling 1: max_in ≤ ceil(t⁺ · (10_000 + T) / 10_000) with
   * t⁺ = quote_sell_split(r + 1).tokens_in, or quote_sell_split(r).tokens_in when r + 1 is None.
   * null when quote_sell_split(r) itself is None.
   */
  sell: (p: Pool, side: Side, r: bigint, t: number): bigint | null => {
    const q = quoteSell(p, side, r);
    if (!q) return null;
    const next = quoteSell(p, side, r + 1n);
    const tPlus = next ? next.tokens_in : q.tokens_in;
    return ceilDiv(tPlus * (BPS + BigInt(t)), BPS);
  },
  addMinShares: (shares: bigint, t: number) => {
    const b = (shares * (BPS - BigInt(t))) / BPS;
    return b < 1n ? 1n : b;
  },
  addMaxIn: (add: bigint, t: number) => ceilDiv(add * (BPS + BigInt(t)), BPS),
  removeMinOut: (out: bigint, t: number) => (out * (BPS - BigInt(t))) / BPS,
};

/** App plans (docs/webapp.md §5.2), slip in bps (10..500, default 100). */
export const plan = {
  buy(p: Pool, side: Side, amountIn: bigint, slip = 100) {
    const q = quoteBuy(p, side, amountIn);
    if (!q) throw new Error("buy quote null");
    let minOut = (q.out * (BPS - BigInt(slip))) / BPS;
    if (minOut < 1n) minOut = 1n;
    return { q, minOut };
  },
  /** Sell `shares`: largest r with tokens_in(r) ≤ shares; max_in = min(balance, ceil(shares·(1+slip))). */
  sell(p: Pool, side: Side, shares: bigint, balance: bigint, slip = 100) {
    const [, other] = sideReserves(p, side);
    let lo = 1n;
    let hi = other - 1n;
    let best: bigint | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) / 2n;
      const q = quoteSell(p, side, mid);
      if (q && q.tokens_in <= shares) {
        best = mid;
        lo = mid + 1n;
      } else hi = mid - 1n;
    }
    if (best === null) throw new Error("sell plan null");
    const q = quoteSell(p, side, best)!;
    const want = ceilDiv(shares * (BPS + BigInt(slip)), BPS);
    return { amountOut: best, q, maxIn: want < balance ? want : balance };
  },
  add(p: Pool, amount: bigint, slip = 100) {
    const q = quoteAdd(p, amount);
    if (!q) throw new Error("add quote null");
    let minShares = (q.shares * (BPS - BigInt(slip))) / BPS;
    if (minShares < 1n) minShares = 1n;
    const cap = (v: bigint) => {
      const c = ceilDiv(v * (BPS + BigInt(slip)), BPS);
      return c < amount ? c : amount;
    };
    return { q, minShares, maxYesIn: cap(q.add_yes), maxNoIn: cap(q.add_no) };
  },
  remove(p: Pool, shares: bigint, slip = 100) {
    const q = quoteRemove(p, shares);
    if (!q) throw new Error("remove quote null");
    return {
      q,
      minYesOut: (q.yes_out * (BPS - BigInt(slip))) / BPS,
      minNoOut: (q.no_out * (BPS - BigInt(slip))) / BPS,
    };
  },
};

// ---------------------------------------------------------------- app flows (docs/webapp.md §5)

export interface FlowOpts {
  /** Fee payer (and ATA payer): the relay when the relay is on. */
  payer?: PublicKey;
  /** ATAs (base58) that already exist; every other needed ATA gets a CreateIdempotent. */
  existing?: Set<string>;
  cuLimit?: number;
}

function creates(user: PublicKey, mints: PublicKey[], o: FlowOpts): TransactionInstruction[] {
  const payer = o.payer ?? RELAY.publicKey;
  return mints
    .filter((mint) => !(o.existing ?? new Set()).has(ata(user, mint).toBase58()))
    .map((mint) => ataCreate(payer, user, mint));
}

function withCu(ixs: TransactionInstruction[], o: FlowOpts): TransactionInstruction[] {
  return o.cuLimit ? [cu.limit(o.cuLimit), ...ixs] : ixs;
}

/** Every ATA of `user` for markets A and B and USDC (to mark all as existing). */
export function allAtas(user: PublicKey): Set<string> {
  const s = new Set<string>([ata(user, USDC_MINT).toBase58()]);
  for (const m of [MA, MB])
    for (const mint of [m.yesMint, m.noMint, m.lpMint]) s.add(ata(user, mint).toBase58());
  return s;
}

export const flow = {
  buy(
    user: PublicKey,
    m: MarketKeys,
    p: Pool,
    side: Side,
    amountIn: bigint,
    o: FlowOpts = {},
    slip = 100,
    merge = 0n,
  ) {
    const { minOut } = plan.buy(p, side, amountIn, slip);
    const list = [
      ...creates(user, [sideMint(m, side)], o),
      ix.buy(user, m, side, amountIn, minOut),
    ];
    if (merge > 0n) list.push(ix.mergeSet(user, m, merge));
    return withCu(list, o);
  },
  sell(
    user: PublicKey,
    m: MarketKeys,
    p: Pool,
    side: Side,
    shares: bigint,
    balance: bigint,
    o: FlowOpts = {},
    slip = 100,
  ) {
    const s = plan.sell(p, side, shares, balance, slip);
    return withCu(
      [...creates(user, [USDC_MINT], o), ix.sell(user, m, side, s.amountOut, s.maxIn)],
      o,
    );
  },
  mintSet(user: PublicKey, m: MarketKeys, amount: bigint, o: FlowOpts = {}) {
    return withCu(
      [...creates(user, [USDC_MINT, m.yesMint, m.noMint], o), ix.mintSet(user, m, amount)],
      o,
    );
  },
  mergeSet(user: PublicKey, m: MarketKeys, amount: bigint, o: FlowOpts = {}) {
    return withCu(
      [...creates(user, [USDC_MINT, m.yesMint, m.noMint], o), ix.mergeSet(user, m, amount)],
      o,
    );
  },
  addLiquidity(
    user: PublicKey,
    m: MarketKeys,
    p: Pool,
    amount: bigint,
    o: FlowOpts = {},
    slip = 100,
  ) {
    const a = plan.add(p, amount, slip);
    return withCu(
      [
        ...creates(user, [m.yesMint, m.noMint, m.lpMint], o),
        ix.addLiquidity(user, m, amount, a.minShares, a.maxYesIn, a.maxNoIn),
      ],
      o,
    );
  },
  removeLiquidity(
    user: PublicKey,
    m: MarketKeys,
    p: Pool,
    shares: bigint,
    o: FlowOpts = {},
    slip = 100,
    merge = 0n,
  ) {
    const r = plan.remove(p, shares, slip);
    const list = [
      ...creates(user, [m.yesMint, m.noMint], o),
      ix.removeLiquidity(user, m, shares, r.minYesOut, r.minNoOut),
    ];
    if (merge > 0n) list.push(ix.mergeSet(user, m, merge));
    return withCu(list, o);
  },
  redeem(user: PublicKey, m: MarketKeys, yes: bigint, no: bigint, o: FlowOpts = {}) {
    return withCu(
      [...creates(user, [m.yesMint, m.noMint, USDC_MINT], o), ix.redeem(user, m, yes, no)],
      o,
    );
  },
  /** Claim (§5.5): creates, remove_liquidity(all LP) if any, then redeem(all yes, all no). */
  claim(
    user: PublicKey,
    m: MarketKeys,
    p: Pool,
    h: { yes: bigint; no: bigint; lp: bigint },
    o: FlowOpts = {},
  ) {
    const list = [...creates(user, [m.yesMint, m.noMint, USDC_MINT], o)];
    if (h.lp > 0n) {
      const r = plan.remove(p, h.lp);
      list.push(ix.removeLiquidity(user, m, h.lp, r.minYesOut, r.minNoOut));
    }
    list.push(ix.redeem(user, m, h.yes, h.no));
    return withCu(list, o);
  },
  dispute(user: PublicKey, m: MarketKeys, o: FlowOpts = {}) {
    return withCu([...creates(user, [USDC_MINT], o), ix.dispute(user, m)], o);
  },
};

// ---------------------------------------------------------------- assembling and signing

export type Version = "legacy" | 0;

export function message(
  ixs: TransactionInstruction[],
  o: { payer?: PublicKey; blockhash?: string; version?: Version } = {},
) {
  const tm = new TransactionMessage({
    payerKey: o.payer ?? RELAY.publicKey,
    recentBlockhash: o.blockhash ?? BLOCKHASH,
    instructions: ixs,
  });
  return (o.version ?? "legacy") === "legacy"
    ? tm.compileToLegacyMessage()
    : tm.compileToV0Message();
}

export function unsigned(
  ixs: TransactionInstruction[],
  o: { payer?: PublicKey; blockhash?: string; version?: Version } = {},
): VersionedTransaction {
  return new VersionedTransaction(message(ixs, o));
}

export function signDetached(msg: Uint8Array, kp: Keypair): Uint8Array {
  return ed25519.sign(msg, kp.secretKey.slice(0, 32));
}

/** Embedded wallet (Privy): signMessage over the serialized message, then addSignature. */
export function signEmbedded(tx: VersionedTransaction, user: Keypair): VersionedTransaction {
  tx.addSignature(user.publicKey, signDetached(tx.message.serialize(), user));
  return tx;
}

/** External wallet: its own signTransaction on the versioned transaction (partial signing). */
export function signExternal(tx: VersionedTransaction, user: Keypair): VersionedTransaction {
  tx.sign([user]);
  return tx;
}

export type Signer = "embedded" | "external";

export function signAs(
  kind: Signer,
  tx: VersionedTransaction,
  user: Keypair,
): VersionedTransaction {
  return kind === "embedded" ? signEmbedded(tx, user) : signExternal(tx, user);
}

/** Build, sign as the user (relay slot left as 64 zero bytes) and return the transaction. */
export function userSigned(
  ixs: TransactionInstruction[],
  user: Keypair,
  o: { payer?: PublicKey; blockhash?: string; version?: Version; signer?: Signer } = {},
): VersionedTransaction {
  return signAs(o.signer ?? "external", unsigned(ixs, o), user);
}

export function b64(tx: VersionedTransaction | Uint8Array): string {
  return Buffer.from(tx instanceof VersionedTransaction ? tx.serialize() : tx).toString("base64");
}

/** Re-sign after mutating `tx.message` in place (the user signs whatever bytes we produce). */
export function resign(tx: VersionedTransaction, user: Keypair): VersionedTransaction {
  const fresh = new VersionedTransaction(tx.message);
  return signEmbedded(fresh, user);
}

// ---------------------------------------------------------------- refusals

export interface Refusal {
  status: number;
  error: string;
  reason?: string;
  retry_after_s?: number;
}

export function isRefusal(x: unknown): x is Refusal {
  return (
    typeof x === "object" &&
    x !== null &&
    !(x instanceof VersionedTransaction) &&
    typeof (x as { error?: unknown }).error === "string" &&
    typeof (x as { status?: unknown }).status === "number"
  );
}

export { ATA_PROGRAM_ID, PROGRAM_ID, SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID };
